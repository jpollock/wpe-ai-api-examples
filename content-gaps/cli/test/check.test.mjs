import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks, formatReport, exitCode } from '../check.mjs';
import { OPTIONS } from '../content-gaps.mjs';
import { ApiError } from '../wpengine.mjs';

const KEY = 'sk-test-123';
const dir = mkdtempSync(join(tmpdir(), 'check-'));
const questions = join(dir, 'q.json');
writeFileSync(questions, JSON.stringify(['Do you sell gift cards?', { question: 'Open Sundays?' }, { nope: 1 }]));
const q = ['--questions', questions];

const collection = (id, url, updated_at = '2026-12-01T00:00:00Z') => ({ id, updated_at, metadata: { site: { url } } });
const deps = (collections, over = {}) => ({
  env: { AI_API_KEY: KEY },
  nodeVersion: '22.11.0',
  listCollections: async () => ({ collections }),
  ...over,
});
const texts = (lines) => lines.map((l) => `${l.ok ? 'OK' : 'Fix'}|${l.text}`);
const fix = (lines) => lines.filter((l) => !l.ok).map((l) => l.text);

// Six distinct hosts: example.com plus reserved .test names, given bare as normaliseHost accepts.
const six = ['https://example.com/', 'b.test', 'c.test', 'd.test', 'e.test', 'f.test'].map((h, i) => collection(`kb${i}`, h));

test('with no --site, it counts the sites with a knowledge base', async () => {
  const lines = await runChecks([...q], deps(six.slice(0, 3)));
  assert.ok(texts(lines).includes('OK|The key sees 3 sites with a knowledge base.'));
  assert.equal(exitCode(lines), 0);
});

test('two collections for one host count as one site', async () => {
  const lines = await runChecks([...q], deps([...six.slice(0, 2), collection('dup', 'https://example.com')]));
  assert.ok(texts(lines).includes('OK|The key sees 2 sites with a knowledge base.'));
});

test('more than 5 sites without --all is a Fix; --all makes it OK', async () => {
  const lines = await runChecks([...q], deps(six));
  assert.ok(fix(lines).includes("That's more than 5 sites. Run with --site <host> for one site, or --all for every site."));
  const all = await runChecks([...q, '--all'], deps(six));
  assert.ok(texts(all).includes('OK|The key sees 6 sites with a knowledge base.'));
  assert.equal(exitCode(all), 0);
});

test('no site with a knowledge base is a Fix', async () => {
  const lines = await runChecks([...q], deps([]));
  assert.ok(fix(lines).includes('The key sees no site with a knowledge base. Turn the knowledge base on for a site, and check the key.'));
});

test('each --site is checked, fictional ones are not looked up', async () => {
  const lines = await runChecks([...q, '--site', 'https://Example.COM/x', '--site', 'example.net', '--site', 'summitderm.example'], deps(six.slice(0, 1)));
  assert.ok(texts(lines).includes('OK|example.com has a knowledge base.'));
  assert.ok(fix(lines).includes('example.net has no knowledge base. Turn the knowledge base on for that site, or check the address.'));
  assert.ok(fix(lines).includes('summitderm.example is a fictional site from the example files. Use one of your own sites.'));
  assert.ok(!texts(lines).some((t) => t.startsWith('OK|The key sees')));
});

test('the questions file counts the questions the script will use', async () => {
  const lines = await runChecks([...q, '--site', 'example.com'], deps(six));
  assert.ok(texts(lines).includes('OK|Questions: 2 in q.json.'));
  const empty = join(dir, 'empty.json');
  writeFileSync(empty, '[{"nope":1}]');
  const e = await runChecks(['--questions', empty, '--site', 'example.com'], deps(six));
  assert.ok(fix(e).includes('empty.json has no questions.'));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{');
  const b = await runChecks(['--questions', bad, '--site', 'example.com'], deps(six));
  assert.ok(fix(b).some((t) => t.startsWith(`Can't read the questions at ${bad}: `)));
});

test('key lines match the shared wording, and a key failure skips the site lines', async () => {
  const none = await runChecks([...q], deps(six, { env: { AI_API_KEY: '' } }));
  assert.deepEqual(fix(none), ["AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env."]);
  const refused = await runChecks([...q], deps(six, { listCollections: async () => { throw new ApiError(401, '/kb/collections', KEY); } }));
  assert.deepEqual(fix(refused), ['The API refused AI_API_KEY. Check it against the User Portal (AI → Gateways & API → API Keys). It needs Full access.']);
  const down = await runChecks([...q], deps(six, { listCollections: async () => { throw new ApiError(502, '/kb/collections', KEY); } }));
  assert.deepEqual(fix(down), ["Couldn't reach the AI API (502). Try again in a minute."]);
  assert.ok(!formatReport(down).includes(KEY));
});

test('--month is accepted and ignored; options come from the script', async () => {
  assert.deepEqual(Object.keys(OPTIONS).sort(), ['all', 'month', 'questions', 'site']);
  const lines = await runChecks([...q, '--month', '2026-12', '--site', 'example.com'], deps(six));
  assert.equal(exitCode(lines), 0);
  assert.match(formatReport(lines), /\nNot checked: that the key has Full access \(only a write proves it\)\.$/);
});
