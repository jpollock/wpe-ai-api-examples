// Check your setup before the first run. It only reads: no writes, no model calls, no credits.
//
//   node --env-file=.env check.mjs [--site <your site>]... [--all] [--questions <file>]
//
// It takes the same options as content-gaps.mjs, prints one line per item, and exits 1 if anything needs fixing.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { ApiError, api, normaliseHost } from './wpengine.mjs';
import { OPTIONS } from './content-gaps.mjs';

const NOT_CHECKED = 'that the key has Full access (only a write proves it).';
const MAX_SITES_WITHOUT_ALL = 5;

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

const hostOf = (c) => { try { return normaliseHost(c.metadata.site.url); } catch { return null; } };

// What the script will find for this host, matched the way findKnowledgeBase matches.
function siteLine(host, collections) {
  const matches = collections.filter((c) => hostOf(c) === host)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  if (!matches.length) return fix(`${host} has no knowledge base. Turn the knowledge base on for that site, or check the address.`);
  if (matches.length === 1) return ok(`${host} has a knowledge base.`);
  return ok(`${host} has ${matches.length} knowledge bases. The script uses the one updated most recently (${matches[0].id}).`);
}

// With no --site the script covers every site the key can see, so count them the way it does.
function everySiteLines(collections, all) {
  const hosts = new Set(collections.map(hostOf).filter(Boolean));
  if (!hosts.size) return [fix('The key sees no site with a knowledge base. Turn the knowledge base on for a site, and check the key.')];
  if (hosts.size > MAX_SITES_WITHOUT_ALL && !all) {
    return [fix("That's more than 5 sites. Run with --site <host> for one site, or --all for every site.")];
  }
  return [ok(`The key sees ${hosts.size} sites with a knowledge base.`)];
}

// Count the questions the script will use: strings, or objects with a question.
function questionsLine(file, readFile) {
  let list;
  try {
    list = JSON.parse(readFile(file, 'utf8'));
  } catch (error) {
    return fix(`Can't read the questions at ${file}: ${error.message}`);
  }
  const n = (Array.isArray(list) ? list : []).map((q) => (typeof q === 'string' ? q : q?.question))
    .filter((q) => typeof q === 'string' && q.trim()).length;
  return n ? ok(`Questions: ${n} in ${basename(file)}.`) : fix(`${basename(file)} has no questions.`);
}

export async function runChecks(argv, {
  env = process.env,
  nodeVersion = process.versions.node,
  listCollections = () => api('GET', '/kb/collections'),
  readFile = readFileSync,
} = {}) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  const lines = [nodeLine(nodeVersion)];
  const key = await keyCheck(env, listCollections);
  lines.push(key.line);
  if (values.site.length) {
    for (const site of values.site) {
      const host = normaliseHost(site);
      if (host.endsWith('.example')) lines.push(fix(`${host} is a fictional site from the example files. Use one of your own sites.`));
      else if (key.collections) lines.push(siteLine(host, key.collections));
    }
  } else if (key.collections) {
    lines.push(...everySiteLines(key.collections, values.all));
  }
  lines.push(questionsLine(values.questions, readFile));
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
