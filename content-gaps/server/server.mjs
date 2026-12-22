// Teach your website: the owner answers the questions the site couldn't, by voice or by typing.
//
//   node --env-file=.env server.mjs        then open http://127.0.0.1:4400
//
// The answers go into a temporary "Owner's answers" collection that this app creates and deletes when you
// stop it. The site's own knowledge base is only read. Set HANDOFF_FILE to the handoff-YYYY-MM.json from
// the monthly run to see its open questions and record the answers in it.
//
// Lifted from the unpublished agency console's examples/teach-your-site/server.mjs and server/handoff.mjs at ac3044d.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const API = 'https://api.ai.wpengine.com/v1';
const BOT_MODEL = 'anthropic/claude-haiku-5-5';
const WRITER_MODEL = 'anthropic/claude-sonnet-5-5';
const POLL_MS = 1000;
const REFUSED = 'The API key was refused. Check AI_API_KEY in .env (it needs Full access).';
const MAX_BODY = 25 * 1024 * 1024; // a few minutes of recorded speech

const INSTRUCTIONS = `You are the assistant on a website. Reply in one or two short sentences, in the visitor's language.
Before every reply, search BOTH knowledge bases: the website, and the owner's answers.
Use only what they say. The owner's answers win if the two disagree.
If neither one answers the question, start your reply with UNKNOWN: and then tell the visitor you don't know yet, but you've asked the team.`;

const WRITER = `You write short web pages for a business website, using only what the owner said. Never add a fact, price or policy. If the owner said little, write little.
If what they said doesn't answer the question, reply with just the word UNCLEAR. Otherwise, reply in exactly this form:
TITLE: one to three plain words, like "Gift cards"
BODY: two or three short, friendly sentences for a web page, not a reply to one person`;

const PUBLIC = new URL('./public/', import.meta.url);
const TYPES = { html: 'text/html', css: 'text/css', js: 'text/javascript' };

// ---- The WP Engine AI API ----------------------------------------------------------------------

function makeApi(fetchImpl) {
  return async (method, path, body) => {
    const key = process.env.AI_API_KEY;
    if (!key) throw new Error('Set AI_API_KEY in .env (copy .env.example). It needs Full access.');
    // WP Engine AI: the request leaves here (API key).
    const res = await fetchImpl(API + path, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) throw new Error(REFUSED); // the most common setup problem: say the fix
    if (!res.ok) throw new Error(String(`${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`).split(key).join('[key]'));
    return text ? JSON.parse(text) : null;
  };
}

const hostOf = (site) => {
  const text = String(site).trim();
  return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).host.toLowerCase();
};

// The site's own knowledge base. A site can have leftovers from an earlier setup, so take the newest.
async function findKnowledgeBase(api, siteUrl) {
  if (!siteUrl) throw new Error("Set SITE_URL in .env to the site you're answering for.");
  const host = hostOf(siteUrl);
  const { collections } = await api('GET', '/kb/collections');
  const hostOfCollection = (c) => { try { return hostOf(c.metadata.site.url); } catch { return null; } };
  const matches = collections
    .filter((c) => hostOfCollection(c) === host)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  const [found] = matches;
  if (!found) throw new Error(`No knowledge base found for https://${host}. Turn it on for that site, or check SITE_URL.`);
  if (matches.length > 1) console.log(otherMatchesNote(matches.length - 1, found.id));
  return found;
}

export function otherMatchesNote(others, id) {
  const matches = others === 1 ? '1 other knowledge base matches' : `${others} other knowledge bases match`;
  return `Note: ${matches} this URL. Using the most recently updated one (id ${id}).`;
}

// Ask the bot one question and wait for its answer.
async function askBot(api, bot, question) {
  // WP Engine AI 4 [agents]: opens a conversation and asks the visitor's question
  const session = await api('POST', '/sessions', { agent: bot.id });
  try {
    await api('POST', `/sessions/${session.id}/events`, {
      events: [{ type: 'user.message', content: [{ type: 'text', text: question }] }],
    });
    for (let tries = 0; tries < 90; tries++) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      const { data: events } = await api('GET', `/sessions/${session.id}/events?limit=100`);
      if (events.some((e) => e.type === 'session.error')) throw new Error('The bot hit an error. Try again.');
      if (!events.some((e) => e.type === 'session.status_idle')) continue;
      return events.filter((e) => e.type === 'agent.message').flatMap((e) => e.content).map((part) => part.text ?? '').join('\n').trim();
    }
    throw new Error('The bot took too long to answer. Try again.');
  } finally {
    await api('DELETE', `/sessions/${session.id}`);
  }
}

// ---- The handoff file from the monthly run -----------------------------------------------------

const warned = new Set();

function readHandoff(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  try { return JSON.parse(text); } catch {
    if (!warned.has(file)) console.warn(`Ignoring ${file}: it isn't valid JSON.`);
    warned.add(file);
    return null;
  }
}

function recordAnswer(file, id, answer, now = new Date()) {
  const handoff = readHandoff(file);
  const item = handoff?.items.find((i) => i.id === id);
  if (!item) throw new Error(`unknown question ${id}`);
  item.answer = { title: answer.title, body: answer.body, answeredAt: now.toISOString() };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(handoff, null, 2));
  renameSync(`${file}.tmp`, file);
}

// ---- The server ---------------------------------------------------------------------------------

let running = null; // what stopServer cleans up

export async function startServer({ port = 4400, host = '127.0.0.1', fetchImpl = globalThis.fetch } = {}) {
  const api = makeApi(fetchImpl);
  const siteUrl = process.env.SITE_URL;
  // WP Engine AI 1 [kb]: finds the knowledge base WP Engine keeps for this site
  const siteKb = await findKnowledgeBase(api, siteUrl);
  // WP Engine AI 2 [collections]: makes a separate collection for the owner's answers
  const created = await api('POST', '/kb/collections', { name: `Owner's answers ${Date.now()}` });
  const ownerKb = created.collection ?? created;
  let bot = null;
  let server = null;
  try {
    // WP Engine AI 3 [agents]: makes a chatbot that searches both
    bot = await api('POST', '/agents', {
      name: `teach-your-site-${Date.now()}`,
      model: BOT_MODEL,
      system_prompt: INSTRUCTIONS,
      tools: [ownerKb, siteKb].map((kb) => ({ type: 'knowledge_base', collection_id: kb.id })),
    });

  const searchOwner = async (query) => (await api('POST', `/kb/collections/${ownerKb.id}/search`, { query })).citations ?? [];
  async function until(done) {
    for (let tries = 0; tries < 40; tries++) {
      if (await done()) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('The answer is taking longer than usual to save.');
  }

  const actions = {
    async ask({ question }) {
      const answer = await askBot(api, bot, question);
      const unknown = /^\W*UNKNOWN\W*/i;
      return { answer: answer.replace(unknown, ''), known: !unknown.test(answer) };
    },
    async transcribe(audio) {
      // WP Engine AI 5 [speech]: turns the owner's spoken answer into text
      const { text } = await api('POST', '/audio/transcriptions', { audio: audio.toString('base64'), mime_type: 'audio/wav' });
      return { text };
    },
    async draft({ question, answer }) {
      // WP Engine AI 6 [chat]: writes the owner's answer up as a short page
      const { choices } = await api('POST', '/chat/completions', {
        model: WRITER_MODEL,
        max_tokens: 2000,
        messages: [{ role: 'system', content: WRITER }, { role: 'user', content: `A visitor asked: ${question}\nThe owner said: ${answer}` }],
      });
      const reply = choices[0].message.content?.trim() ?? '';
      const part = (name) => reply.match(new RegExp(`${name}:\\s*([\\s\\S]*?)(?=\\n(?:TITLE|BODY|IMAGE):|$)`))?.[1].trim() ?? '';
      const [title, body] = [part('TITLE'), part('BODY')];
      return title && body ? { title, body } : { unclear: true };
    },
    // The owner's answer goes into the temporary collection only.
    async teach({ question, title, body, questionId }) {
      const id = `answer-${Date.now()}`;
      // WP Engine AI 7 [collections]: adds the page to the owner's collection, so the chatbot finds it next time
      await api('POST', `/kb/collections/${ownerKb.id}/documents`, { id, title, type: 'page', content: `${title}\n\nQuestion: ${question}\n\n${body}` });
      await until(async () => (await searchOwner(title)).some((hit) => hit.id === id));
      const file = process.env.HANDOFF_FILE;
      if (file && questionId) recordAnswer(file, questionId, { title, body });
      return { ok: true };
    },
  };

  // The agency's questions for this site that the owner hasn't answered yet.
  const openQuestions = () => {
    const mine = hostOf(siteUrl);
    const sent = process.env.HANDOFF_FILE ? readHandoff(process.env.HANDOFF_FILE) : null;
    return (sent?.items ?? [])
      .filter((i) => !i.answer && (!i.site || hostOf(i.site) === mine))
      .map(({ id, question }) => ({ id, question }));
  };

  server = http.createServer(async (req, res) => {
    const send = (status, type, body) => res.writeHead(status, { 'Content-Type': type }).end(body);
    try {
      const { port: bound } = server.address();
      const origins = [`http://127.0.0.1:${bound}`, `http://localhost:${bound}`];
      // Only a page on this computer may talk to the app: a web page elsewhere cannot spend your credits.
      if (!origins.some((o) => o.slice(7) === req.headers.host)) return send(403, 'text/plain', 'Not allowed');
      const { pathname } = new URL(req.url, origins[0]);
      if (req.method === 'POST') {
        if (!origins.includes(req.headers.origin)) return send(403, 'text/plain', 'Not allowed');
        const name = pathname.replace('/api/', '');
        const action = Object.hasOwn(actions, name) ? actions[name] : null;
        if (!action) return send(404, 'text/plain', 'Not found');
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY) return send(413, 'application/json', JSON.stringify({ error: 'That recording is too long.' }));
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        const result = await action(action === actions.transcribe ? raw : JSON.parse(raw.toString() || '{}'));
        return send(200, 'application/json', JSON.stringify(result));
      }
      if (pathname === '/api/open') return send(200, 'application/json', JSON.stringify({ items: openQuestions() }));
      const file = { '/': 'index.html', '/app.css': 'app.css', '/app.js': 'app.js' }[pathname];
      if (!file) return send(404, 'text/plain', 'Not found');
      send(200, `${TYPES[file.split('.').pop()]}; charset=utf-8`, await readFile(new URL(file, PUBLIC), 'utf8'));
    } catch (error) {
      console.error(error.message);
      send(500, 'application/json', JSON.stringify({ error: error.message }));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  } catch (error) {
    // Nothing may outlive a failed start: delete what was created, then pass the error on.
    await cleanUp(api, bot, ownerKb);
    throw error;
  }
  running = { server, api, bot, ownerKb };
  return server;
}

// Stop listening and delete the temporary bot and "Owner's answers" collection.
export async function stopServer(server) {
  const state = running;
  running = null;
  if (server?.listening) {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
  if (state) await cleanUp(state.api, state.bot, state.ownerKb);
}

// Delete the temporary bot and collection. A failed delete is named, so it can be removed by hand.
async function cleanUp(api, bot, ownerKb) {
  const jobs = [['collection', ownerKb?.id, `/kb/collections/${ownerKb?.id}`], ['bot', bot?.id, `/agents/${bot?.id}`]].filter(([, id]) => id);
  const results = await Promise.allSettled(jobs.map(([, , path]) => api('DELETE', path)));
  results.forEach((r, i) => {
    if (r.status === 'rejected') console.warn(`Could not delete the temporary ${jobs[i][0]} ${jobs[i][1]}: ${r.reason?.message ?? r.reason}. Delete it in the WP Engine portal.`);
  });
}

// Clean up once on Ctrl+C, a kill or a closed terminal window, then exit. A second signal exits at once.
export function installShutdown(server, { proc = process, exit = (code) => process.exit(code) } = {}) {
  let stopping = false;
  const handle = async () => {
    if (stopping) return exit(0);
    stopping = true;
    console.log('\nCleaning up...');
    try { await stopServer(server); } finally { exit(0); }
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) proc.on(signal, handle);
  return handle;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startServer({ port: Number(process.env.PORT || 4400) }).then((server) => {
    console.log(`Ready: http://127.0.0.1:${server.address().port}\nPress Ctrl+C to stop and clean up.`);
    installShutdown(server);
  }).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
