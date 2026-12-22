// Ask each site the questions its visitors ask, find what it can't answer, and write the month's brief.
//
//   node --env-file=.env content-gaps.mjs --month 2026-12 [--questions questions.example.json] [--site summitderm.example]... [--all]
//
// With no --site it covers every site with a knowledge base that the API key can see. If that is more than
// 5 sites, it stops and asks for --site <host> (one site) or --all (every site), so a big account isn't a surprise.
// Lifted from the unpublished agency console's examples/gap-finder.mjs at ac3044d.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { UserError, api, ask, createBot, deleteBot, explain, findKnowledgeBase, normaliseHost } from './wpengine.mjs';
import { judgeAnswer } from './judge.mjs';
import { UNCHECKED, buildBrief, mergeHandoff, toHandoff } from './brief.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_SITES_WITHOUT_ALL = 5;
const AT_A_TIME = 4;
const BOT_MODEL = 'anthropic/claude-haiku-5-5';
const BOT_INSTRUCTIONS = "You answer visitors' questions using only this site's knowledge base. Search it before you answer. "
  + "If the site doesn't cover the question, say so plainly. Keep answers under 80 words.";

// The script's options. check.mjs reads the same ones, so the two can't drift.
export const OPTIONS = {
  month: { type: 'string' },
  questions: { type: 'string', default: join(HERE, 'questions.example.json') },
  site: { type: 'string', multiple: true, default: [] },
  all: { type: 'boolean', default: false },
};

function readOptions(argv) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(values.month ?? '')) throw new UserError('Use --month YYYY-MM, e.g. 2026-12.');
  return values;
}

function readQuestions(file) {
  let list;
  try {
    list = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UserError(`Could not read the questions at ${file}: ${error.message}`);
  }
  const questions = (Array.isArray(list) ? list : []).map((q) => (typeof q === 'string' ? q : q?.question)).filter((q) => typeof q === 'string' && q.trim());
  if (!questions.length) throw new UserError(`${file} needs a list of questions, like ["Do you sell gift cards?"].`);
  return questions;
}

export function otherMatchesNote(others, id) {
  const matches = others === 1 ? '1 other knowledge base matches' : `${others} other knowledge bases match`;
  return `Note: ${matches} this URL. Using the most recently updated one (id ${id}).`;
}

// Every site the key can see, as { host, id, others }. One host can have several collections: take the newest.
async function everySite() {
  let collections;
  try {
    ({ collections } = await api('GET', '/kb/collections'));
  } catch (error) {
    throw explain(error);
  }
  const newest = new Map();
  const counts = new Map();
  for (const c of collections) {
    let host;
    try { host = normaliseHost(c.metadata.site.url); } catch { continue; }
    counts.set(host, (counts.get(host) ?? 0) + 1);
    const held = newest.get(host);
    if (!held || String(c.updated_at).localeCompare(String(held.updated_at)) > 0) newest.set(host, c);
  }
  if (!newest.size) throw new UserError('This API key can see no site with a knowledge base. Turn the knowledge base on for a site, and check the key.');
  return [...newest].map(([host, c]) => ({ host, id: c.id, others: counts.get(host) - 1 }));
}

// Run the jobs with at most `limit` going at once. Like Promise.allSettled, every job finishes and none is skipped.
async function allSettledLimited(jobs, limit) {
  const settled = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      try { settled[i] = { status: 'fulfilled', value: await jobs[i]() }; } catch (reason) { settled[i] = { status: 'rejected', reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return settled;
}

// The temporary agents that exist right now, so an interrupt can delete them.
export const liveBots = new Set();

// Delete one temporary agent. A failed delete is named as a warning and never hides the error that came first.
export async function removeBot(bot) {
  liveBots.delete(bot);
  try {
    await deleteBot(bot);
  } catch (error) {
    console.warn(`Could not delete the temporary agent ${bot.id}: ${error?.message ?? error}. Delete it in the WP Engine portal.`);
  }
}

// On Ctrl+C or a kill, delete the temporary agents once, then exit with 130 (SIGINT) or 143 (SIGTERM).
// A second signal exits at once.
export function interruptHandler({ exit = (code) => process.exit(code), bots = liveBots, remove = removeBot } = {}) {
  let stopping = false;
  return async (signal) => {
    const code = signal === 'SIGTERM' ? 143 : 130;
    if (stopping) return exit(code);
    stopping = true;
    console.error('\nStopping: deleting the temporary agents...');
    await Promise.allSettled([...bots].map((bot) => remove(bot)));
    exit(code);
  };
}

async function checkSite(site, questions) {
  // WP Engine AI 2 [agents]: makes a temporary chatbot for the site
  const bot = await createBot(BOT_MODEL, BOT_INSTRUCTIONS, site);
  liveBots.add(bot);
  try {
    const items = [];
    for (const question of questions) {
      let item;
      try {
        // WP Engine AI 3 [agents]: asks a visitor's question; WP Engine AI searches the site and answers
        const { answer, searches } = await ask(bot, question, site.ask);
        // WP Engine AI 4 [chat]: another model judges whether the site's content covered the question
        item = { site: site.host, question, ...(await judgeAnswer({ site: site.host, question, answer, searches })) };
      } catch (error) {
        if (error?.name === 'ApiError' && (error.status === 401 || error.status === 403)) throw error;
        item = { site: site.host, question, verdict: 'partial', reason: UNCHECKED };
      }
      console.log(`${item.verdict.toUpperCase().padEnd(8)} ${site.host}  ${question}`);
      items.push(item);
    }
    return items;
  } finally {
    await removeBot(bot); // temporary agents never outlive the run
  }
}

// Output goes next to this script, whatever folder it was run from, where .gitignore covers it.
export async function main(argv, { cwd = HERE, pollMs = 1000 } = {}) {
  const options = readOptions(argv);
  const questions = readQuestions(options.questions);

  // WP Engine AI 1 [kb]: finds the knowledge base for each site, or every one this key can see
  const sites = options.site.length
    ? await Promise.all(options.site.map(async (s) => ({ host: normaliseHost(s), ...(await findKnowledgeBase(s)) })))
    : await everySite();
  if (!options.site.length && !options.all && sites.length > MAX_SITES_WITHOUT_ALL) {
    const stop = new UserError(`This API key can see ${sites.length} sites with a knowledge base. Pass --site <host> to check one site, or --all to run them all.`);
    stop.exitCode = 2;
    throw stop;
  }
  const ids = new Map();
  for (const s of sites) ids.set(s.host, s);
  const unique = [...ids.values()].map((s) => ({ ...s, ask: { pollMs } }));

  for (const s of unique) if (s.others > 0) console.log(`${s.host}: ${otherMatchesNote(s.others, s.id)}`);
  console.log(`Asking ${questions.length} questions on ${unique.length} site${unique.length === 1 ? '' : 's'}...`);
  // At most 4 sites at a time. Wait for every site to finish, so each one's temporary agent is deleted even if another fails.
  const settled = await allSettledLimited(unique.map((s) => () => checkSite(s, questions)), AT_A_TIME);
  const items = [];
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') return items.push(...result.value);
    console.error(`Skipped ${unique[i].host}: ${explain(result.reason).message}`);
  });
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed && !items.length) throw failed.reason;

  const { month } = options;
  const handoffFile = join(cwd, `handoff-${month}.json`);
  let previous = null;
  if (existsSync(handoffFile)) {
    try { previous = JSON.parse(readFileSync(handoffFile, 'utf8')); } catch { /* an unreadable old file is replaced */ }
  }
  writeFileSync(join(cwd, `gaps-${month}.md`), buildBrief(items, month));
  writeFileSync(handoffFile, JSON.stringify(mergeHandoff(previous, toHandoff(items)), null, 2));

  console.log();
  for (const host of unique.map((s) => s.host)) {
    const open = items.filter((i) => i.site === host && i.verdict === 'gap' && i.reason !== UNCHECKED).length;
    console.log(`${host}  ${open} not answered`);
  }
  console.log(`\nWrote gaps-${month}.md and handoff-${month}.json in ${cwd}.`);
  console.log('Gap counts vary between runs: treat them as estimates.');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stop = interruptHandler();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));
  main(process.argv.slice(2)).catch((raw) => {
    const error = explain(raw);
    const key = process.env.AI_API_KEY;
    const clean = (text) => (key ? String(text).split(key).join('[key]') : String(text));
    console.error(error instanceof UserError ? error.message : clean(`Something went wrong: ${error.message ?? error}`));
    process.exitCode = error.exitCode ?? 1;
  });
}
