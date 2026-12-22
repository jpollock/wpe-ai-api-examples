// Check your setup before you start the bot. It only reads: no writes, no model calls, no credits.
//
//   node --env-file=.env check.mjs
//
// It reads the same settings as bot.mjs (AI_API_KEY, SITE_URL, SLACK_BOT_TOKEN, SLACK_APP_TOKEN), prints one
// line per item, and exits 1 if anything needs fixing. The only Slack call is auth.test, which changes nothing.
import { fileURLToPath } from 'node:url';
import { ApiError, api, normaliseHost } from './wpengine.mjs';
import { SlackError, authTest } from './slack.mjs';

const NOT_CHECKED = 'that the key has Full access (only a write proves it).';

const ok = (text) => ({ ok: true, text });
const fix = (text) => ({ ok: false, text });

export const formatReport = (lines) =>
  [...lines.map((l) => (l.ok ? `OK   ${l.text}` : `Fix: ${l.text}`)), `Not checked: ${NOT_CHECKED}`].join('\n');

export const exitCode = (lines) => (lines.every((l) => l.ok) ? 0 : 1);

// Slack's auth.test, reduced to what the check reports. Slack's error codes never hold a token.
async function slackAuthTest(token) {
  try {
    const data = await authTest({ botToken: token });
    return { ok: true, team: data.team };
  } catch (error) {
    return { ok: false, error: error instanceof SlackError ? error.error : (error?.cause?.code ?? error?.name ?? 'error') };
  }
}

function nodeLine(version) {
  return Number(String(version).split('.')[0]) >= 22 ? ok(`Node ${version}`) : fix(`Node ${version} is too old. Install Node 22 or later.`);
}

// One call tests the key and returns the knowledge bases. Returns { line, collections }.
async function keyCheck(env, listCollections) {
  if (!String(env.AI_API_KEY ?? '').trim()) {
    return { line: fix("AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env.") };
  }
  try {
    const { collections } = await listCollections();
    return { line: ok('The API accepts AI_API_KEY.'), collections: Array.isArray(collections) ? collections : [] };
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
      return { line: fix('The API refused AI_API_KEY. Check it against the User Portal (AI → Gateways & API → API Keys). It needs Full access.') };
    }
    const why = error instanceof ApiError ? error.status : (error?.cause?.code ?? error?.code ?? error?.name ?? 'error');
    return { line: fix(`Couldn't reach the AI API (${why}). Try again in a minute.`) };
  }
}

// What the bot will find for SITE_URL, matched the way findKnowledgeBase matches.
function siteLine(host, collections) {
  const hostOf = (c) => { try { return normaliseHost(c.metadata.site.url); } catch { return null; } };
  const matches = collections.filter((c) => hostOf(c) === host)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  if (!matches.length) return fix(`${host} has no knowledge base. Turn the knowledge base on for that site, or check the address.`);
  if (matches.length === 1) return ok(`${host} has a knowledge base.`);
  return ok(`${host} has ${matches.length} knowledge bases. The bot uses the one updated most recently (${matches[0].id}).`);
}

export async function runChecks(argv, {
  env = process.env,
  nodeVersion = process.versions.node,
  listCollections = () => api('GET', '/kb/collections'),
  slackAuthTest: authCheck = slackAuthTest,
} = {}) {
  const lines = [nodeLine(nodeVersion)];
  const key = await keyCheck(env, listCollections);
  lines.push(key.line);
  if (!env.SITE_URL) {
    lines.push(fix('Set SITE_URL in .env to the site the bot answers from.'));
  } else {
    const host = normaliseHost(env.SITE_URL);
    if (host.endsWith('.example')) lines.push(fix(`${host} is a fictional site from the example files. Use one of your own sites.`));
    else if (key.collections) lines.push(siteLine(host, key.collections));
  }
  lines.push(String(env.SLACK_APP_TOKEN ?? '').startsWith('xapp-')
    ? ok('SLACK_APP_TOKEN looks right.')
    : fix("SLACK_APP_TOKEN should start with xapp-. It's the App-Level Token from Basic Information."));
  const bot = String(env.SLACK_BOT_TOKEN ?? '');
  if (!bot.startsWith('xoxb-')) {
    lines.push(fix("SLACK_BOT_TOKEN should start with xoxb-. It's the Bot User OAuth Token from OAuth & Permissions."));
  } else {
    const auth = await authCheck(bot);
    lines.push(auth.ok
      ? ok(`Slack accepts the bot token (${auth.team}).`)
      : fix(`Slack refused the bot token (${auth.error}). Reinstall the app and copy the token again.`));
  }
  return lines;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runChecks(process.argv.slice(2)).then((lines) => {
    console.log(formatReport(lines));
    process.exitCode = exitCode(lines);
  }, (error) => {
    console.log(`Fix: ${error.message}`);
    process.exitCode = 1;
  });
}
