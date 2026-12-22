// Check your setup before the first run. It only reads: no writes, no model calls, no credits.
//
//   node --env-file=.env check.mjs [--client <name>] [--clients <file>]
//
// It takes the same options as agency-brain.mjs, prints one line per item, and exits 1 if anything needs fixing.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ApiError, api, normaliseHost } from './wpengine.mjs';
import { OPTIONS } from './agency-brain.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOT_CHECKED = 'that the key has Full access (only a write proves it).';

const ok = (text) => ({ ok: true, text });
const fix = (text) => ({ ok: false, text });

export const formatReport = (lines) =>
  [...lines.map((l) => (l.ok ? `OK   ${l.text}` : `Fix: ${l.text}`)), `Not checked: ${NOT_CHECKED}`].join('\n');

export const exitCode = (lines) => (lines.every((l) => l.ok) ? 0 : 1);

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

// What the script will find for this host, matched the way findKnowledgeBase matches.
function siteLine(host, collections) {
  const hostOf = (c) => { try { return normaliseHost(c.metadata.site.url); } catch { return null; } };
  const matches = collections.filter((c) => hostOf(c) === host)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  if (!matches.length) return fix(`${host} has no knowledge base. Turn the knowledge base on for that site, or check the address.`);
  if (matches.length === 1) return ok(`${host} has a knowledge base.`);
  return ok(`${host} has ${matches.length} knowledge bases. The script uses the one updated most recently (${matches[0].id}).`);
}

// The clients file, chosen the way the script chooses it: --clients, else clients.json, else clients.example.json.
function readClients(option, here, readFile, exists) {
  const file = option || (exists(join(here, 'clients.json')) ? join(here, 'clients.json') : join(here, 'clients.example.json'));
  let clients;
  try {
    clients = JSON.parse(readFile(file, 'utf8'));
  } catch (error) {
    return { file, line: fix(`Can't read the clients at ${file}: ${error.message}`) };
  }
  if (!clients || typeof clients !== 'object' || Array.isArray(clients)) {
    return { file, line: fix(`Can't read the clients at ${file}: it needs an object like { "summitderm": "https://summitderm.example" }.`) };
  }
  const byName = new Map(Object.entries(clients).map(([name, url]) => [name.trim().toLowerCase(), url]));
  return { file, byName, line: ok(`Clients: ${byName.size} in ${basename(file)}.`) };
}

export async function runChecks(argv, {
  env = process.env,
  nodeVersion = process.versions.node,
  here = HERE,
  listCollections = () => api('GET', '/kb/collections'),
  readFile = readFileSync,
  exists = existsSync,
} = {}) {
  const { values } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const lines = [nodeLine(nodeVersion)];
  const key = await keyCheck(env, listCollections);
  lines.push(key.line);
  const clients = readClients(values.clients, here, readFile, exists);
  lines.push(clients.line);
  if (!clients.byName) return lines;
  const wanted = values.client?.trim().toLowerCase();
  if (wanted && !clients.byName.has(wanted)) {
    lines.push(fix(`No client called "${values.client.trim()}" in ${basename(clients.file)}.`));
    return lines;
  }
  for (const [name, url] of clients.byName) {
    if (wanted && name !== wanted) continue;
    let host;
    try { host = normaliseHost(url); } catch { lines.push(fix(`${name} in ${basename(clients.file)} has no usable site address.`)); continue; }
    if (host.endsWith('.example')) lines.push(fix(`${host} is a fictional site from the example files. Use one of your own sites.`));
    else if (key.collections) lines.push(siteLine(host, key.collections));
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
