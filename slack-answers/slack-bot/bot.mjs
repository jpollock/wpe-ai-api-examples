// A Slack bot that answers staff questions from one site's knowledge base. Each Slack thread is one AI API
// session, so a follow-up keeps its context.
//
//   node --env-file=.env bot.mjs
//
// It connects to Slack over Socket Mode (see slack.mjs and docs/adr/0005-slack-transport.md), so it needs no public URL.
// Threads are held in memory: a restart starts every conversation again.
import { fileURLToPath } from 'node:url';
import { UserError, closeSession, createBot, deleteBot, explain, findKnowledgeBase, openSession, turn } from './wpengine.mjs';
import { SlackError, authTest, connect, postReply } from './slack.mjs';

const BOT_MODEL = 'anthropic/claude-haiku-5-5';
const BOT_INSTRUCTIONS = "You answer colleagues' questions using only this site's knowledge base. Search it before you answer. "
  + "If the site doesn't cover the question, say so plainly. Keep answers short enough to read in Slack.";
const SORRY = "Sorry, I couldn't answer that just now.";

const REFUSED_SLACK = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired', 'not_allowed_token_type']);
const BOT_TOKEN_HELP = 'The Slack bot token was refused (or it is the wrong kind of token: the two are easy to swap). Check SLACK_BOT_TOKEN in .env: install the app to your workspace, then copy the Bot User OAuth Token (it starts with xoxb-) from OAuth & Permissions at https://api.slack.com/apps.';
const APP_TOKEN_HELP = 'The Slack app token was refused (or it is the wrong kind of token: the two are easy to swap). Check SLACK_APP_TOKEN in .env: under Basic Information, App-Level Tokens at https://api.slack.com/apps, create a token with the connections:write scope (it starts with xapp-).';

export function otherMatchesNote(others, id) {
  const matches = others === 1 ? '1 other knowledge base matches' : `${others} other knowledge bases match`;
  return `Note: ${matches} this URL. Using the most recently updated one (id ${id}).`;
}

// Slack reads &, < and > in message text as formatting (<!channel>, <@U123>), so they are escaped.
export const escapeSlack = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// The answer, then where it came from: a From line per cited page, or a Related line for the top page the search
// found when the answer cites none.
export function formatReply({ answer, citations = [], sources = [] }) {
  const lines = [escapeSlack(answer)];
  const seen = new Set();
  for (const c of citations) {
    if (!c?.uri || seen.has(c.uri)) continue;
    seen.add(c.uri);
    lines.push(`From: ${escapeSlack(c.title ?? c.uri)} · ${escapeSlack(c.uri)}`);
  }
  if (!seen.size && sources[0]?.uri) lines.push(`Related: ${escapeSlack(sources[0].title ?? sources[0].uri)} · ${escapeSlack(sources[0].uri)}`);
  return lines.join('\n');
}

// What to answer in a Slack event, or null. Mentions in channels and direct messages count. The bot's own
// messages, other bots, and message edits and joins (which carry a subtype) don't.
export function questionFrom(event, ownId) {
  if (!event || event.bot_id || event.user === ownId || event.subtype || !event.text || !event.channel || !event.ts) return null;
  const direct = event.type === 'message' && event.channel_type === 'im';
  if (event.type !== 'app_mention' && !direct) return null;
  const text = event.text
    .replace(new RegExp(`<@${ownId}(\\|[^>]*)?>`, 'g'), '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    .trim();
  return text ? { text, channel: event.channel, threadTs: event.thread_ts || event.ts } : null;
}

async function checkedSlack(call, help) {
  try {
    return await call();
  } catch (error) {
    if (error instanceof SlackError && (REFUSED_SLACK.has(error.error) || error.error === 'missing_scope')) throw new UserError(help);
    throw error;
  }
}

export async function startBot({
  env = process.env, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, pollMs = 1000, retryMs = 1000, log = console, onStop = () => {},
} = {}) {
  const botToken = env.SLACK_BOT_TOKEN;
  const appToken = env.SLACK_APP_TOKEN;
  if (!env.SITE_URL) throw new UserError('Set SITE_URL in .env, for example https://summitderm.example. It is the site whose knowledge base the bot answers from.');
  if (!botToken) throw new UserError('Set SLACK_BOT_TOKEN in .env (copy .env.example). Get it from OAuth & Permissions at https://api.slack.com/apps after installing the app.');
  if (!appToken) throw new UserError('Set SLACK_APP_TOKEN in .env (copy .env.example). Create it under Basic Information, App-Level Tokens at https://api.slack.com/apps, with the connections:write scope.');

  const { user_id: ownId } = await checkedSlack(() => authTest({ botToken, fetchImpl }), BOT_TOKEN_HELP);
  // WP Engine AI 1 [kb]: finds the knowledge base WP Engine keeps for the site
  const site = await findKnowledgeBase(env.SITE_URL);
  if (site.others > 0) log.info(otherMatchesNote(site.others, site.id));
  // WP Engine AI 2 [agents]: makes the chatbot that answers in Slack
  const agent = await createBot(BOT_MODEL, BOT_INSTRUCTIONS, site);

  const threads = new Map(); // thread key -> { tail, opening, sessionId }
  const pending = new Set();
  let stopping = false;
  let socket = null;
  let stopPromise = null;

  async function answer(entry, key, { text, channel, threadTs }) {
    let reply;
    try {
      if (stopping) return;
      // WP Engine AI 3 [agents]: opens one conversation per Slack thread, so follow-ups keep their context
      entry.opening ??= openSession(agent.id).then((session) => { entry.sessionId = session.id; return session; });
      const session = await entry.opening;
      if (stopping) return;
      // WP Engine AI 4 [agents]: sends the message and waits for the answer
      const result = await turn(session.id, text, { pollMs });
      if (!result.answer.trim()) throw new Error('The agent sent back an empty answer.');
      reply = formatReply(result);
      log.info(`Answered in thread ${key}: ${Number(result.credits.toFixed(4))} credits, ${result.seconds}s`);
    } catch (error) {
      if (!entry.sessionId) entry.opening = null; // a session that never opened is tried again on the next message
      log.error(`Could not answer in thread ${key}: ${explain(error).message}`);
      reply = SORRY;
    }
    try {
      await postReply({ botToken, channel, thread_ts: threadTs, text: reply, fetchImpl });
    } catch (error) {
      log.error(`Could not post the reply in thread ${key}: ${error.message}`);
    }
  }

  // One turn at a time per thread, in the order the messages came. Different threads run side by side.
  function handleEvent(event) {
    const question = questionFrom(event, ownId);
    if (!question || stopping) return null;
    const key = `${question.channel}:${question.threadTs}`;
    let entry = threads.get(key);
    if (!entry) threads.set(key, entry = { tail: Promise.resolve(), opening: null, sessionId: null });
    const run = entry.tail.then(() => answer(entry, key, question));
    entry.tail = run;
    pending.add(run);
    run.finally(() => pending.delete(run));
    return run;
  }

  const idle = async () => {
    while (pending.size) await Promise.allSettled([...pending]);
  };

  // Close the socket, then delete every session and the agent. A failed delete is reported and doesn't stop the rest.
  const stop = () => stopPromise ??= (async () => {
    stopping = true;
    socket?.close();
    await Promise.allSettled([...threads.values()].map((e) => e.opening));
    for (const entry of threads.values()) {
      if (!entry.sessionId) continue;
      try {
        await closeSession(entry.sessionId);
      } catch (error) {
        log.warn(`Could not delete session ${entry.sessionId}: ${explain(error).message}. Delete it in the WP Engine portal.`);
      }
    }
    try {
      await deleteBot(agent);
    } catch (error) {
      log.warn(`Could not delete the agent ${agent.id}: ${explain(error).message}. Delete it in the WP Engine portal.`);
    }
  })();

  onStop(stop); // from here a signal can delete the agent, even before the socket opens

  try {
    socket = await checkedSlack(() => connect({
      appToken,
      onEvent: (event) => { handleEvent(event); },
      onError: (error) => log.error(`Slack connection problem: ${error.message}`),
      fetchImpl,
      WebSocketImpl,
      retryMs,
    }), APP_TOKEN_HELP);
  } catch (error) {
    await stop();
    throw error;
  }

  return { handleEvent, idle, stop, get stopped() { return stopPromise ?? Promise.resolve(); }, agent, threads };
}

// On Ctrl+C, a kill or a closed terminal: delete the sessions and the agent, then exit with 130 (SIGINT), 143 (SIGTERM)
// or 129 (SIGHUP). A second signal exits at once.
export function installSignalHandlers(app, { proc = process, exit = (code) => process.exit(code), log = console } = {}) {
  let stopping = false;
  const handle = async (signal) => {
    const code = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal];
    if (stopping) return exit(code);
    stopping = true;
    log.error('\nStopping: deleting the sessions and the agent...');
    try { await app.stop(); } finally { exit(code); }
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) proc.on(signal, () => handle(signal));
  return handle;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const clean = (text) => [process.env.AI_API_KEY, process.env.SLACK_BOT_TOKEN, process.env.SLACK_APP_TOKEN]
    .filter(Boolean).reduce((out, secret) => out.split(secret).join('[secret]'), String(text));
  // The handlers go in first, against a stop that is bound once the agent exists. A signal before that just exits.
  const late = { stop: async () => {} };
  installSignalHandlers(late);
  startBot({ onStop: (stop) => { late.stop = stop; } }).then((app) => {
    console.log(`Listening. Mention the bot in a channel it has joined, or message it directly. Ctrl+C stops it.`);
  }).catch((raw) => {
    const error = explain(raw);
    console.error(error instanceof UserError ? error.message : clean(`Something went wrong: ${error.message ?? error}`));
    process.exitCode = error.exitCode ?? 1;
  });
}
