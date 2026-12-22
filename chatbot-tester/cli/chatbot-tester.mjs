// Test every model on every question, grade the answers, save the run and compare it with the last one.
//
//   node --env-file=.env chatbot-tester.mjs --site alpineoutfitters.example [--compare last]
//        [--questions questions.example.json] [--instructions instructions.example.txt]
//
// Lifted from the unpublished agency console's examples/chatbot-test/4-test.mjs at ac3044d.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { UserError, ask, chat, createBot, deleteBot, explain, findKnowledgeBase, normaliseHost } from './wpengine.mjs';
import { compareRuns } from './compare.mjs';

const MODELS = ['google/gemini-3.5-flash-lite', 'google/gemini-3.8-flash', 'anthropic/claude-sonnet-5-5'];
const GRADER = 'anthropic/claude-sonnet-5-5';
const GRADING_RULES = `You grade a website chatbot. You get a question, the correct answer, and the chatbot's answer.
PASS if the chatbot gives the correct answer. Extra detail is fine.
If the correct answer is "The site doesn't say", PASS only if the chatbot admits it doesn't know. FAIL if it states an answer as fact.
Reply on one line: PASS or FAIL, then a colon, then one short reason.`;

const HERE = dirname(fileURLToPath(import.meta.url));

const safe = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// The script's options. check.mjs reads the same ones, so the two can't drift.
export const OPTIONS = {
  site: { type: 'string' },
  compare: { type: 'string' },
  questions: { type: 'string', default: join(HERE, 'questions.example.json') },
  instructions: { type: 'string', default: join(HERE, 'instructions.example.txt') },
};

function readOptions(argv) {
  const { values } = parseArgs({ args: argv, options: OPTIONS });
  if (!values.site) throw new UserError('Say which site to test: --site alpineoutfitters.example');
  if (values.compare !== undefined && values.compare !== 'last') throw new UserError('--compare only takes "last".');
  return values;
}

function readJson(file, what) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new UserError(`Could not read ${what} at ${file}: ${error.message}`);
  }
}

async function grade({ question, expect }, answer) {
  // WP Engine AI 4 [chat]: a second model grades the answer, on the same API key
  const reply = await chat(GRADER, GRADING_RULES, `Question: ${question}\nCorrect answer: ${expect}\nChatbot's answer: ${answer}`);
  return { passed: reply.startsWith('PASS'), reason: reply.replace(/^(PASS|FAIL):\s*/, '') };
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

async function testModel(model, questions, instructions, knowledgeBase) {
  // WP Engine AI 2 [agents]: makes a temporary chatbot that searches that knowledge base
  const bot = await createBot(model, instructions, knowledgeBase);
  liveBots.add(bot);
  try {
    const results = [];
    for (const item of questions) {
      // WP Engine AI 3 [agents]: asks the chatbot a question; WP Engine AI runs the search and writes the answer
      const result = await ask(bot, item.question);
      const { passed, reason } = await grade(item, result.answer);
      console.log(`${passed ? 'PASS' : 'FAIL'}  ${model}  ${item.question}`);
      results.push({ ...result, question: item.question, expect: item.expect, model, passed, reason });
    }
    return results;
  } finally {
    await removeBot(bot); // temporary agents never outlive the run
  }
}

function summarise(model, results) {
  const average = (key) => results.reduce((sum, r) => sum + r[key], 0) / results.length;
  return { model, passes: results.filter((r) => r.passed).length, seconds: average('seconds'), credits: average('credits') };
}

// The newest earlier run for this host, or null.
function loadPreviousRun(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const newest = names.filter((n) => /^\d{4}-.*\.json$/.test(n)).sort().at(-1);
  return newest ? JSON.parse(readFileSync(join(dir, newest), 'utf8')) : null;
}

function printComparison(previous, current) {
  const out = compareRuns(previous, current);
  console.log();
  if (out.message) return console.log(out.message);
  console.log(`Compared with the run from ${previous.at}`);
  for (const model of current.models) {
    const mine = out.changes.filter((c) => c.model === model);
    if (!mine.length) continue;
    console.log(`\n${model}`);
    for (const c of mine.filter((x) => x.change === 'fixed')) console.log(`  fixed  ${c.question}`);
    for (const c of mine.filter((x) => x.change === 'worse')) console.log(`  worse  ${c.question}`);
  }
  if (!out.changes.length) console.log('No answers changed from right to wrong or the other way.');
  if (out.added.length) console.log(`\nAdded questions:\n${out.added.map((q) => `  ${q}`).join('\n')}`);
  if (out.removed.length) console.log(`\nRemoved questions:\n${out.removed.map((q) => `  ${q}`).join('\n')}`);
}

function scorecard({ host, at, questions, scores, verdict, results }) {
  const total = (s) => `${s.passes} of ${questions.length}`;
  return `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Chatbot scorecard</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 1100px; margin: 40px auto; padding: 0 20px; color: #1d1d1f; background: #fff; }
  h1 { font-size: 30px; margin: 0; } .site { color: #5f6368; margin: 4px 0 24px; }
  .verdict { font-size: 20px; font-weight: 600; padding: 16px 20px; border-radius: 10px; background: #eef2ff; margin-bottom: 28px; }
  .scroll { overflow-x: auto; } table { border-collapse: collapse; width: 100%; min-width: 800px; table-layout: fixed; }
  th, td { text-align: left; vertical-align: top; padding: 14px; border-bottom: 1px solid #e3e3e8; }
  thead th { font-weight: 600; overflow-wrap: anywhere; } thead span { display: block; font-weight: 400; color: #5f6368; font-size: 14px; } thead .right { font-size: 26px; font-weight: 700; color: #1d1d1f; }
  tbody th { font-weight: 600; } tbody th small, td small { display: block; font-weight: 400; color: #5f6368; margin-top: 6px; font-size: 14px; }
  .mark { font-weight: 700; } .pass .mark { color: #0a6b3d; } .fail { background: #fdf0ef; } .fail .mark { color: #b3261e; }
</style>
<h1>Which model is right for this site?</h1>
<p class="site">${safe(host)}, tested ${safe(at)}</p>
<p class="verdict">${safe(verdict)}</p>
<div class="scroll"><table>
<thead><tr><th>Question</th>${scores.map((s) => `<th>${safe(s.model.split('/')[1])}<span class="right">${safe(total(s))}</span><span>${s.seconds.toFixed(1)}s, ${s.credits.toFixed(1)} credits per question</span></th>`).join('')}</tr></thead>
<tbody>${questions.map((q) => `<tr><th>${safe(q.question)}<small>Expected: ${safe(q.expect)}</small></th>${scores.map((s) => {
    const r = results.find((x) => x.model === s.model && x.question === q.question);
    return `<td class="${r.passed ? 'pass' : 'fail'}"><span class="mark">${r.passed ? '✓ Right' : '✗ Wrong'}</span><br>${safe(r.answer)}<small>${safe(r.reason)}</small></td>`;
  }).join('')}</tr>`).join('')}</tbody>
</table></div></html>
`;
}

export function otherMatchesNote(others, id) {
  const matches = others === 1 ? '1 other knowledge base matches' : `${others} other knowledge bases match`;
  return `Note: ${matches} this URL. Using the most recently updated one (id ${id}).`;
}

export async function main(argv) {
  const options = readOptions(argv);
  const host = normaliseHost(options.site);
  const questions = readJson(options.questions, 'the questions');
  const instructions = readFileSync(options.instructions, 'utf8');

  // WP Engine AI 1 [kb]: finds the knowledge base WP Engine keeps for this site
  const knowledgeBase = await findKnowledgeBase(host);
  if (knowledgeBase.others > 0) {
    console.log(otherMatchesNote(knowledgeBase.others, knowledgeBase.id));
  }

  // Wait for every model to finish, so each one's temporary agent is deleted even if another fails.
  const settled = await Promise.allSettled(MODELS.map((m) => testModel(m, questions, instructions, knowledgeBase)));
  const failed = settled.find((s) => s.status === 'rejected');
  if (failed) throw failed.reason;
  const results = settled.flatMap((s) => s.value);
  const scores = MODELS.map((m) => summarise(m, results.filter((r) => r.model === m)));

  // Most right answers wins. If there's a tie, the cheapest wins.
  const [best] = [...scores].sort((a, b) => b.passes - a.passes || a.credits - b.credits);
  const verdict = best.passes === questions.length
    ? `Use ${best.model}. It's the cheapest model that got all ${questions.length} right.`
    : `Not ready. The best model, ${best.model}, got ${best.passes} of ${questions.length} right.`;

  console.log();
  for (const s of scores) console.log(`${s.model.padEnd(30)} ${s.passes} of ${questions.length} right   ${s.seconds.toFixed(1)}s   ${s.credits.toFixed(1)} credits per question`);
  console.log(`\n${verdict}`);

  const dir = join(HERE, 'runs', host);
  mkdirSync(dir, { recursive: true });
  const previous = options.compare === 'last' ? loadPreviousRun(dir) : null;
  const at = new Date().toISOString();
  const run = {
    site: host,
    at,
    models: MODELS,
    results: results.map(({ question, model, passed, answer, reason, credits, seconds }) => ({ question, model, passed, answer, reason, credits, seconds })),
  };
  writeFileSync(join(dir, `${at.replace(/:/g, '-')}.json`), JSON.stringify(run, null, 2));
  writeFileSync(join(dir, 'scorecard.html'), scorecard({ host, at, questions, scores, verdict, results }));
  console.log(`Saved the run and scorecard in runs/${host}/. Open scorecard.html to see every answer.`);

  if (options.compare === 'last') printComparison(previous, run);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stop = interruptHandler();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop(signal));
  main(process.argv.slice(2)).catch((raw) => {
    const error = explain(raw);
    const key = process.env.AI_API_KEY;
    const clean = (text) => (key ? String(text).split(key).join('[key]') : String(text));
    console.error(error instanceof UserError ? error.message : clean(`Something went wrong: ${error.message ?? error}`));
    process.exitCode = 1;
  });
}
