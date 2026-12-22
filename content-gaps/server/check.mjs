// Check your setup before you start the server. It only reads: no writes, no model calls, no credits.
//
//   node --env-file=.env check.mjs
//
// It reads the same settings as server.mjs (AI_API_KEY, SITE_URL, PORT, HANDOFF_FILE), prints one line per
// item, and exits 1 if anything needs fixing.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://api.ai.wpengine.com/v1';
const NOT_CHECKED = 'that the key has Full access (only a write proves it).';

const ok = (text) => ({ ok: true, text });
const fix = (text) => ({ ok: false, text });

export const formatReport = (lines) =>
  [...lines.map((l) => (l.ok ? `OK   ${l.text}` : `Fix: ${l.text}`)), `Not checked: ${NOT_CHECKED}`].join('\n');

export const exitCode = (lines) => (lines.every((l) => l.ok) ? 0 : 1);

const hostOf = (site) => {
  const text = String(site).trim();
  return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).host.toLowerCase();
};

// The one API call: list the knowledge bases. A failed call throws an error carrying the HTTP status only.
async function listCollections(env) {
  // WP Engine AI: the request leaves here (API key).
  const res = await fetch(`${API}/kb/collections`, { headers: { Authorization: `Bearer ${env.AI_API_KEY}` } });
  if (!res.ok) throw Object.assign(new Error(`GET /kb/collections failed: ${res.status}`), { status: res.status });
  return res.json();
}

function portFree(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

function nodeLine(version) {
  return Number(String(version).split('.')[0]) >= 22 ? ok(`Node ${version}`) : fix(`Node ${version} is too old. Install Node 22 or later.`);
}

// One call tests the key and returns the knowledge bases. Returns { line, collections }.
async function keyCheck(env, list) {
  if (!String(env.AI_API_KEY ?? '').trim()) {
    return { line: fix("AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env.") };
  }
  try {
    const { collections } = await list();
    return { line: ok('The API accepts AI_API_KEY.'), collections: Array.isArray(collections) ? collections : [] };
  } catch (error) {
    if (error?.status === 401 || error?.status === 403) {
      return { line: fix('The API refused AI_API_KEY. Check it against the User Portal (AI → Gateways & API → API Keys). It needs Full access.') };
    }
    const why = error?.status ?? error?.cause?.code ?? error?.code ?? error?.name ?? 'error';
    return { line: fix(`Couldn't reach the AI API (${why}). Try again in a minute.`) };
  }
}

// What the server will find for SITE_URL, matched the way server.mjs matches.
function siteLine(host, collections) {
  const hostOfCollection = (c) => { try { return hostOf(c.metadata.site.url); } catch { return null; } };
  const matches = collections.filter((c) => hostOfCollection(c) === host)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  if (!matches.length) return fix(`${host} has no knowledge base. Turn the knowledge base on for that site, or check the address.`);
  if (matches.length === 1) return ok(`${host} has a knowledge base.`);
  return ok(`${host} has ${matches.length} knowledge bases. The server uses the one updated most recently (${matches[0].id}).`);
}

function handoffLine(file, readFile) {
  let text;
  try {
    text = readFile(file, 'utf8');
  } catch (error) {
    return fix(`Can't read HANDOFF_FILE at ${file}: ${error.message}`);
  }
  try {
    JSON.parse(text);
  } catch {
    return fix(`Can't read HANDOFF_FILE at ${file}: it isn't valid JSON.`);
  }
  return ok(`Handoff file: ${basename(file)}.`);
}

export async function runChecks(argv, {
  env = process.env,
  nodeVersion = process.versions.node,
  listCollections: list = () => listCollections(env),
  portFree: isFree = portFree,
  readFile = readFileSync,
} = {}) {
  const lines = [nodeLine(nodeVersion)];
  const key = await keyCheck(env, list);
  lines.push(key.line);
  if (!env.SITE_URL) {
    lines.push(fix("Set SITE_URL in .env to the site you're answering for."));
  } else {
    const host = hostOf(env.SITE_URL);
    if (host.endsWith('.example')) lines.push(fix(`${host} is a fictional site from the example files. Use one of your own sites.`));
    else if (key.collections) lines.push(siteLine(host, key.collections));
  }
  const port = Number(env.PORT || 4400);
  lines.push((await isFree(port)) ? ok(`Port ${port} is free.`) : fix(`Port ${port} is in use. Stop what's using it or set PORT in .env.`));
  if (env.HANDOFF_FILE) lines.push(handoffLine(env.HANDOFF_FILE, readFile));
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
