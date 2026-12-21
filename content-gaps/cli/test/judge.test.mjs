import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVerdict, judgeAnswer } from '../judge.mjs';

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; delete process.env.AI_API_KEY; });

test('parseVerdict maps each of the three verdicts', () => {
  for (const verdict of ['answered', 'partial', 'gap']) {
    assert.deepEqual(parseVerdict(JSON.stringify({ verdict, reason: 'Because.' })), { verdict, reason: 'Because.' });
  }
});

test('parseVerdict keeps the suggested page', () => {
  const raw = JSON.stringify({ verdict: 'gap', reason: 'Nothing on it.', suggested_page: { title: 'Gift cards', outline: ['Where to buy', 7] } });
  assert.deepEqual(parseVerdict(raw), { verdict: 'gap', reason: 'Nothing on it.', page: { title: 'Gift cards', outline: ['Where to buy', '7'] } });
});

test('parseVerdict reads JSON out of a fenced block and surrounding text', () => {
  const fenced = 'Here you go:\n```json\n{"verdict": "partial", "reason": "No price."}\n```\nDone.';
  assert.deepEqual(parseVerdict(fenced), { verdict: 'partial', reason: 'No price.' });
  assert.equal(parseVerdict('Sure. {"verdict":"gap","reason":"x"} ok').verdict, 'gap');
});

test("an unknown or unparseable reply falls back to partial, Couldn't classify", () => {
  const fallback = { verdict: 'partial', reason: "Couldn't classify" };
  assert.deepEqual(parseVerdict('{"verdict":"maybe","reason":"x"}'), fallback);
  assert.deepEqual(parseVerdict('no json here'), fallback);
  assert.deepEqual(parseVerdict(''), fallback);
});

test('judgeAnswer asks the judge model and parses its reply', async () => {
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body) });
    const content = '{"verdict":"gap","reason":"Not on the site."}';
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
  };
  const out = await judgeAnswer({ site: 'summitderm.example', question: 'Do you sell gift cards?', answer: "I couldn't find that.", searches: ['gift cards'] });
  assert.deepEqual(out, { verdict: 'gap', reason: 'Not on the site.' });
  assert.equal(bodies[0].url, 'https://api.ai.wpengine.com/v1/chat/completions');
  assert.equal(bodies[0].body.model, 'anthropic/claude-sonnet-5-5');
  assert.match(bodies[0].body.messages[1].content, /Do you sell gift cards\?/);
});

test('judgeAnswer falls back instead of throwing when the call fails', async () => {
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  const quiet = console.error; console.error = () => {};
  try {
    const out = await judgeAnswer({ site: 's.example', question: 'q', answer: 'a', searches: [] });
    assert.deepEqual(out, { verdict: 'partial', reason: "Couldn't classify" });
  } finally { console.error = quiet; }
});
