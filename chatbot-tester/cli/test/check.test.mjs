import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks, formatReport, exitCode } from '../check.mjs';
import { OPTIONS } from '../chatbot-tester.mjs';
import { ApiError } from '../wpengine.mjs';

const KEY = 'sk-test-123';
const dir = mkdtempSync(join(tmpdir(), 'check-'));
const questions = join(dir, 'q.json');
const instructions = join(dir, 'i.txt');
writeFileSync(questions, JSON.stringify([{ question: 'Do you ship?', expect: 'Yes' }, { question: 'Open Sundays?', expect: 'No' }]));
writeFileSync(instructions, 'Be brief.');
const files = ['--questions', questions, '--instructions', instructions];

const collection = (id, url, updated_at = '2026-12-01T00:00:00Z') => ({ id, updated_at, metadata: { site: { url } } });
const deps = (over = {}) => ({
  env: { AI_API_KEY: KEY },
  nodeVersion: '22.11.0',
  listCollections: async () => ({ collections: [collection('kb1', 'https://summitderm.example/')] }),
  ...over,
});
const real = (over = {}) => deps({ listCollections: async () => ({ collections: [collection('kb1', 'https://example.com/')] }), ...over });
const texts = (lines) => lines.map((l) => `${l.ok ? 'OK' : 'Fix'}|${l.text}`);
const fix = (lines) => lines.filter((l) => !l.ok).map((l) => l.text);

test('Node 20.11.0 fails, 22.0.0 passes', async () => {
  const old = await runChecks(['--site', 'example.com', ...files], real({ nodeVersion: '20.11.0' }));
  assert.equal(old[0].ok, false);
  assert.equal(old[0].text, 'Node 20.11.0 is too old. Install Node 22 or later.');
  const ok = await runChecks(['--site', 'example.com', ...files], real({ nodeVersion: '22.0.0' }));
  assert.deepEqual(ok[0], { ok: true, text: 'Node 22.0.0' });
});

test('an empty or missing AI_API_KEY is one Fix line naming --env-file=.env, and no API call is made', async () => {
  const never = async () => { throw new Error('the API was called'); };
  for (const env of [{}, { AI_API_KEY: '' }, { AI_API_KEY: '   ' }]) {
    const lines = await runChecks(['--site', 'example.com', ...files], real({ env, listCollections: never }));
    assert.deepEqual(fix(lines), ["AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env."]);
  }
});

test('a 401 and a 403 give the refused line; a 500 and a fetch TypeError give the could-not-reach line; no line contains the key', async () => {
  const fails = (e) => real({ listCollections: async () => { throw e; } });
  for (const status of [401, 403]) {
    const lines = await runChecks(['--site', 'example.com', ...files], fails(new ApiError(status, '/kb/collections', `GET failed ${KEY}`)));
    assert.deepEqual(fix(lines), ['The API refused AI_API_KEY. Check it against the User Portal (AI → Gateways & API → API Keys). It needs Full access.']);
  }
  const five = await runChecks(['--site', 'example.com', ...files], fails(new ApiError(500, '/kb/collections', `boom ${KEY}`)));
  assert.deepEqual(fix(five), ["Couldn't reach the AI API (500). Try again in a minute."]);
  const net = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
  const down = await runChecks(['--site', 'example.com', ...files], fails(net));
  assert.deepEqual(fix(down), ["Couldn't reach the AI API (ENOTFOUND). Try again in a minute."]);
  for (const lines of [five, down]) assert.ok(!formatReport(lines).includes(KEY));
});

test('--site https://Example.COM/blog matches an example.com collection', async () => {
  const lines = await runChecks(['--site', 'https://Example.COM/blog', ...files], real());
  assert.ok(texts(lines).includes('OK|The API accepts AI_API_KEY.'));
  assert.ok(texts(lines).includes('OK|example.com has a knowledge base.'));
});

test('two matching collections name the most recently updated id; none gives the no-knowledge-base Fix', async () => {
  const two = real({ listCollections: async () => ({ collections: [
    collection('old', 'https://example.com/', '2026-11-01T00:00:00Z'),
    collection('new', 'https://example.com', '2026-12-10T00:00:00Z'),
    { id: 'agency', updated_at: '2026-12-11T00:00:00Z', metadata: {} },
  ] }) });
  const lines = await runChecks(['--site', 'example.com', ...files], two);
  assert.ok(texts(lines).includes('OK|example.com has 2 knowledge bases. The script uses the one updated most recently (new).'));
  const none = await runChecks(['--site', 'example.net', ...files], real());
  assert.deepEqual(fix(none), ['example.net has no knowledge base. Turn the knowledge base on for that site, or check the address.']);
});

test('alpineoutfitters.example gives the fictional Fix and is not looked up', async () => {
  let looked = 0;
  const lines = await runChecks(['--site', 'alpineoutfitters.example', ...files], real({ listCollections: async () => { looked++; return { collections: [] }; } }));
  assert.ok(fix(lines).includes('alpineoutfitters.example is a fictional site from the example files. Use one of your own sites.'));
  assert.ok(!texts(lines).some((t) => t.includes('knowledge base')));
  assert.ok(looked <= 1); // the key check may list collections; the fictional site is never matched against them
});

test('no --site is a Fix line that says --site <your site>', async () => {
  const lines = await runChecks([...files], real());
  assert.ok(fix(lines).includes('Say which site to test: --site <your site>.'));
});

test('the questions file must parse and hold at least one question; the instructions file must be readable', async () => {
  const ok = await runChecks(['--site', 'example.com', ...files], real());
  assert.ok(texts(ok).includes('OK|Questions: 2 in q.json.'));
  assert.ok(texts(ok).includes('OK|Instructions: i.txt.'));
  const empty = join(dir, 'empty.json');
  writeFileSync(empty, '[]');
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{not json');
  const missing = join(dir, 'nope.txt');
  const e = await runChecks(['--site', 'example.com', '--questions', empty, '--instructions', missing], real());
  assert.ok(fix(e).includes('empty.json has no questions.'));
  assert.ok(fix(e).some((t) => t.startsWith(`Can't read the instructions at ${missing}: `)));
  const b = await runChecks(['--site', 'example.com', '--questions', bad, '--instructions', instructions], real());
  assert.ok(fix(b).some((t) => t.startsWith(`Can't read the questions at ${bad}: `)));
});

test('a key failure skips the knowledge base lookup but the file checks still run', async () => {
  const lines = await runChecks(['--site', 'example.com', ...files], real({ env: {} }));
  assert.ok(!texts(lines).some((t) => t.includes('knowledge base')));
  assert.ok(texts(lines).includes('OK|Questions: 2 in q.json.'));
});

test('check accepts every option in OPTIONS, and exitCode and formatReport follow the lines', async () => {
  assert.deepEqual(Object.keys(OPTIONS).sort(), ['compare', 'instructions', 'questions', 'site']);
  const lines = await runChecks(['--site', 'example.com', '--compare', 'last', ...files], real());
  assert.equal(exitCode(lines), 0);
  assert.equal(exitCode([...lines, { ok: false, text: 'x' }]), 1);
  const report = formatReport([{ ok: true, text: 'a' }, { ok: false, text: 'b' }]).split('\n');
  assert.deepEqual(report, ['OK   a', 'Fix: b', 'Not checked: that the key has Full access (only a write proves it).']);
});
