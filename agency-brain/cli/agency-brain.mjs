// An agency's own documents for a client, searched alongside the client's site knowledge base.
//
//   node --env-file=.env agency-brain.mjs index --client summitderm ./docs.example
//   node --env-file=.env agency-brain.mjs ask --client summitderm "What tone do we use on their blog?"
//   node --env-file=.env agency-brain.mjs --forget --client summitderm
//
// `index` reads the .md, .txt and .html files under a folder into a collection named <client>-agency.
// `ask` makes a temporary bot that searches that collection and the client's site, answers, and deletes the bot.
// `--clients <file>` says which site each client is: a JSON object like { "summitderm": "https://summitderm.example" }.
// It defaults to clients.json beside this script, then clients.example.json.
// This file uses other files in cli/: wpengine.mjs holds the API calls.
// Lifted from the helper in chatbot-tester/cli/wpengine.mjs.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ApiError, UserError, api, closeSession, createBot, deleteBot, ensureCollection, explain, findKnowledgeBase, indexDocuments, openSession, turn } from './wpengine.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const READ = new Set(['.md', '.txt', '.html']);
const BOT_MODEL = 'anthropic/claude-haiku-5-5';
const BOT_INSTRUCTIONS = "You answer questions for a web agency about one of its clients. Search both knowledge bases before you answer: "
  + "the client's website, and the agency's own documents about the client. Use only what they say. "
  + "If neither covers the question, say so plainly. Keep answers under 100 words.";

// ---- documents ----

const ENTITIES = { nbsp: ' ', lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
function decode(text) {
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&(nbsp|lt|gt|quot|apos);/g, (_, name) => ENTITIES[name])
    .replace(/&amp;/g, '&'); // last, so "&amp;lt;" stays "&lt;"
}

export function htmlTitle(html) {
  const found = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return found ? decode(found[1]).replace(/\s+/g, ' ').trim() : '';
}

export function htmlToText(html) {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|title)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|header|footer|blockquote)\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return decode(stripped).split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).filter(Boolean).join('\n');
}

export function markdownTitle(text) {
  const found = /^#{1,6}[ \t]+(.+?)[ \t#]*$/m.exec(text);
  return found ? found[1].trim() : '';
}

// Every file under `root` as a relative path with "/" separators. Hidden files and folders are left out.
function walk(root, dir = root) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(root, full));
    else found.push(relative(root, full).split(sep).join('/'));
  }
  return found;
}

// The id is a hash of the relative path: the API rejects ids with "/", and the same file gets the same id on every run.
export const documentId = (relPath) => createHash('sha256').update(relPath).digest('hex');

export function readDocuments(folder) {
  let isDir = false;
  try { isDir = statSync(folder).isDirectory(); } catch { /* reported below */ }
  if (!isDir) throw new UserError(`${folder} is not a folder. Pass the folder that holds the client's documents.`);
  const docs = [];
  const unreadable = [];
  let skipped = 0;
  for (const rel of walk(folder)) {
    const ext = extname(rel).toLowerCase();
    if (!READ.has(ext)) { skipped++; continue; }
    let raw;
    try { raw = readFileSync(join(folder, rel), 'utf8'); } catch (error) { unreadable.push({ name: rel, error: error.message }); continue; }
    const title = (ext === '.md' ? markdownTitle(raw) : ext === '.html' ? htmlTitle(raw) : '') || basename(rel);
    docs.push({ id: documentId(rel), content: ext === '.html' ? htmlToText(raw) : raw, title, uri: rel });
  }
  return { docs, unreadable, skipped };
}

// ---- clients ----

export function readClients(clientsOption, here) {
  let file = clientsOption;
  if (!file) {
    file = join(here, 'clients.json');
    if (!existsSync(file)) {
      const example = join(here, 'clients.example.json');
      console.log(`No clients.json beside the script, so using clients.example.json (${example}). Copy it to clients.json and list your own clients.`);
      file = example;
    }
  }
  let clients;
  try {
    clients = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UserError(`Could not read the clients file at ${file}: ${error.message}`);
  }
  if (!clients || typeof clients !== 'object' || Array.isArray(clients)) {
    throw new UserError(`${file} needs an object like { "summitderm": "https://summitderm.example" }.`);
  }
  const byName = new Map(Object.entries(clients).map(([name, url]) => [name.trim().toLowerCase(), url]));
  return { file, byName };
}

// The collection name. The API compares names case-sensitively, so the client name is lower-cased here.
const collectionName = (client) => `${client}-agency`;

// ---- the same helpers as content gaps ----

export function otherMatchesNote(others, id) {
  const matches = others === 1 ? '1 other knowledge base matches' : `${others} other knowledge bases match`;
  return `Note: ${matches} this URL. Using the most recently updated one (id ${id}).`;
}

// The temporary agents that exist right now, so an interrupt can delete them.
export const liveBots = new Set();
export const liveSessions = new Set();

// Delete one temporary agent. A failed delete is named as a warning and never hides the error that came first.
export async function removeBot(bot) {
  liveBots.delete(bot);
  try {
    await deleteBot(bot);
  } catch (error) {
    console.warn(`Could not delete the temporary agent ${bot.id}: ${error?.message ?? error}. Delete it in the WP Engine portal.`);
  }
}

// Close one open session. A failed close is named as a warning, like a failed agent delete.
export async function removeSession(sessionId) {
  if (!liveSessions.delete(sessionId)) return; // already closed
  try {
    await closeSession(sessionId);
  } catch (error) {
    console.warn(`Could not delete the session ${sessionId}: ${error?.message ?? error}. Delete it in the WP Engine portal.`);
  }
}

// On Ctrl+C or a kill, close the open sessions and delete the temporary agents once, then exit with 130 (SIGINT), 143 (SIGTERM) or 129 (SIGHUP).
// A second signal exits at once.
export function interruptHandler({ exit = (code) => process.exit(code), bots = liveBots, sessions = liveSessions, remove = removeBot, removeOne = removeSession } = {}) {
  let stopping = false;
  return async (signal) => {
    const code = { SIGTERM: 143, SIGHUP: 129 }[signal] ?? 130;
    if (stopping) return exit(code);
    stopping = true;
    console.error('\nStopping: deleting the temporary agents...');
    await Promise.allSettled([...sessions].map((id) => removeOne(id)));
    await Promise.allSettled([...bots].map((bot) => remove(bot)));
    exit(code);
  };
}

// ---- subcommands ----

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The API's error text for one failed item, as a string.
const errorText = (error) => (typeof error === 'string' ? error : error?.message ?? JSON.stringify(error ?? 'rejected'));

async function findCollection(name) {
  let collections;
  try {
    ({ collections } = await api('GET', '/kb/collections'));
  } catch (error) {
    throw explain(error);
  }
  return collections.find((c) => c.name === name);
}

// Search lags indexing by a few seconds, so wait until one indexed document comes back before `ask` can use it.
async function waitUntilSearchable(collectionId, doc, { readyEveryMs, readyUpToMs }) {
  const found = async () => {
    try {
      const { citations = [] } = (await api('POST', `/kb/collections/${collectionId}/search`, { query: doc.title })) ?? {};
      return citations.some((hit) => hit.id === doc.id);
    } catch {
      return false;
    }
  };
  for (let waited = 0; ; waited += readyEveryMs) {
    if (await found()) return true;
    if (waited + readyEveryMs > readyUpToMs) return false;
    await sleep(readyEveryMs);
  }
}

// Index in batches of 100. If the API turns a whole batch away (too large, a server error), try that batch's documents
// one at a time, and name each one that still fails. A refused key (401/403) is not retried: it stops the run.
async function indexInBatches(collectionId, docs, failures) {
  const results = [];
  for (let i = 0; i < docs.length; i += 100) {
    const batch = docs.slice(i, i + 100);
    try {
      // WP Engine AI 2 [collections]: indexes the documents into it, ready to search
      results.push(...await indexDocuments(collectionId, batch));
    } catch (error) {
      if (!(error instanceof ApiError) || error.status === 401 || error.status === 403) throw error;
      for (const doc of batch) {
        try {
          results.push(...await indexDocuments(collectionId, [doc]));
        } catch (single) {
          if (!(single instanceof ApiError) || single.status === 401 || single.status === 403) throw single;
          failures.push({ name: doc.uri, error: single.message });
        }
      }
    }
  }
  return results;
}

async function indexCommand(client, folder, timing) {
  if (!folder) throw new UserError('Pass the folder to index: index --client <name> <folder>.');
  const { docs, unreadable, skipped } = readDocuments(folder);
  if (!docs.length && !unreadable.length) {
    throw new UserError(`No .md, .txt or .html files in ${folder}.`);
  }
  const name = collectionName(client);
  // WP Engine AI 1 [collections]: keeps one collection for this client's own documents
  const collection = docs.length ? await ensureCollection(name) : null;
  const failures = unreadable.map((u) => ({ name: u.name, error: u.error }));
  const results = collection ? await indexInBatches(collection.id, docs, failures) : [];
  const byId = new Map(docs.map((d) => [d.id, d]));
  const indexed = [];
  const tally = { created: 0, updated: 0, unchanged: 0 };
  for (const r of results) {
    const doc = byId.get(r.id);
    if (r.status >= 200 && r.status < 300 && r.error === undefined) {
      indexed.push(doc);
      if (r.result in tally) tally[r.result]++;
    }
    else failures.push({ name: doc.uri, error: errorText(r.error ?? `status ${r.status}`) });
  }
  for (const f of failures) console.log(`Failed: ${f.name}: ${f.error}`);
  console.log(`Indexed ${indexed.length} ${indexed.length === 1 ? 'document' : 'documents'} into ${name}`);
  if (indexed.length) {
    // A re-run replaces documents by id, so say how many were new, replaced or already current.
    console.log(tally.updated || tally.unchanged
      ? `${tally.created} new, ${tally.updated} updated, ${tally.unchanged} unchanged`
      : `${tally.created} new`);
  }
  if (failures.length) console.log(`${failures.length} failed.`);
  if (skipped) console.log(`${skipped} ${skipped === 1 ? 'file skipped' : 'files skipped'} (only .md, .txt and .html are read).`);
  if (!indexed.length) return 1;
  console.log((await waitUntilSearchable(collection.id, indexed[0], timing))
    ? 'Ready.'
    : 'Not searchable yet. Search can take a few more seconds: wait a moment before you ask.');
  return 0;
}

async function forgetCommand(client) {
  const name = collectionName(client);
  const collection = await findCollection(name);
  if (!collection) {
    console.log(`Nothing to delete: there is no ${name} collection.`);
    return 0;
  }
  try {
    await api('DELETE', `/kb/collections/${collection.id}`);
  } catch (error) {
    throw explain(error);
  }
  console.log(`Deleted ${name}.`);
  return 0;
}

const describe = (hit) => (hit.title && hit.title !== hit.uri ? `${hit.title} - ${hit.uri}` : hit.uri ?? hit.title);

async function askCommand(client, question, { clients, here, pollMs }) {
  if (!question) throw new UserError('Pass the question: ask --client <name> "<question>".');
  const name = collectionName(client);
  const agency = await findCollection(name);
  if (!agency) throw new UserError(`No agency documents for ${client}. Run index first.`);

  const { file, byName } = readClients(clients, here);
  const siteUrl = byName.get(client);
  if (!siteUrl) throw new UserError(`${client} is not in ${file}. Clients there: ${[...byName.keys()].join(', ') || 'none'}.`);

  let site = null;
  try {
    // WP Engine AI 3 [kb]: finds the knowledge base WP Engine keeps for the client's site
    site = await findKnowledgeBase(siteUrl);
  } catch (error) {
    if (!(error instanceof UserError) || !error.message.startsWith('No knowledge base found')) throw error;
    console.log(`Note: ${siteUrl} has no knowledge base, so this answer uses the agency documents only. Turn on the knowledge base for that site to add its own pages.`);
  }
  if (site?.others > 0) console.log(otherMatchesNote(site.others, site.id));

  const collectionIds = site ? [agency.id, site.id] : [agency.id];
  // WP Engine AI 4 [agents]: makes an assistant that searches both
  const bot = await createBot(BOT_MODEL, BOT_INSTRUCTIONS, { collectionIds });
  liveBots.add(bot);
  let reply;
  let sessionId = null;
  try {
    sessionId = (await openSession(bot.id)).id;
    liveSessions.add(sessionId);
    // WP Engine AI 5 [agents]: asks the question in a conversation; WP Engine AI searches, answers and cites
    reply = await turn(sessionId, question, { pollMs });
  } catch (error) {
    throw explain(error);
  } finally {
    if (sessionId) await removeSession(sessionId);
    await removeBot(bot); // temporary agents never outlive the run
  }

  const label = (collectionId) => (collectionId === agency.id ? 'agency' : 'site');
  console.log(reply.answer);
  console.log();
  if (reply.citations.length) {
    for (const c of reply.citations) {
      const source = reply.sources.find((s) => s.uri === c.uri);
      console.log(`From: ${describe(c)}${source ? ` (${label(source.collectionId)})` : ''}`);
    }
  } else {
    const top = collectionIds.map((id) => reply.sources.find((s) => s.collectionId === id)).filter(Boolean);
    if (!top.length) console.log('Searched: no pages came back.');
    for (const s of top) console.log(`Searched: ${describe(s)} (${label(s.collectionId)})`);
  }
  console.log(`${reply.seconds.toFixed(1)}s, ${reply.credits.toFixed(1)} credits`);
  return 0;
}

// The script's options. check.mjs reads the same ones, so the two can't drift.
export const OPTIONS = {
  client: { type: 'string' },
  clients: { type: 'string' },
  forget: { type: 'boolean', default: false },
};

// Returns the exit code. A problem the person running it can fix is thrown as a UserError.
export async function main(argv, { here = HERE, pollMs = 1000, readyEveryMs = 2000, readyUpToMs = 60000 } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  const client = values.client?.trim().toLowerCase();
  const [command, ...rest] = positionals;
  if (!values.forget && !['index', 'ask'].includes(command)) {
    throw new UserError('Use index --client <name> <folder>, ask --client <name> "<question>", or --forget --client <name>.');
  }
  if (!client) throw new UserError('Pass --client <name>, for example --client summitderm.');
  if (values.forget) return forgetCommand(client);
  if (command === 'index') return indexCommand(client, rest[0], { readyEveryMs, readyUpToMs });
  return askCommand(client, rest.join(' ').trim(), { clients: values.clients, here, pollMs });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stop = interruptHandler();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => stop(signal));
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((raw) => {
    const error = explain(raw);
    const key = process.env.AI_API_KEY;
    const clean = (text) => (key ? String(text).split(key).join('[key]') : String(text));
    console.error(error instanceof UserError ? error.message : clean(`Something went wrong: ${error.message ?? error}`));
    process.exitCode = error.exitCode ?? 1;
  });
}
