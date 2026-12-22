import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks, formatReport, exitCode } from '../check.mjs';
import { OPTIONS } from '../agency-brain.mjs';
import { ApiError } from '../wpengine.mjs';

const KEY = 'sk-test-123';
const collection = (id, url) => ({ id, updated_at: '2026-12-01T00:00:00Z', metadata: { site: { url } } });
const folder = (files) => {
  const d = mkdtempSync(join(tmpdir(), 'brain-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(d, name), typeof body === 'string' ? body : JSON.stringify(body));
  return d;
};
const mine = folder({ 'clients.json': { Acme: 'https://example.com', beta: 'example.net', demo: 'https://summitderm.example' } });
const deps = (over = {}) => ({
  env: { AI_API_KEY: KEY },
  nodeVersion: '22.11.0',
  here: mine,
  listCollections: async () => ({ collections: [collection('kb1', 'https://example.com/'), { id: 'acme-agency', updated_at: '2026-12-02', metadata: {} }, { id: 'no-meta' }] }),
  ...over,
});
const texts = (lines) => lines.map((l) => `${l.ok ? 'OK' : 'Fix'}|${l.text}`);
const fix = (lines) => lines.filter((l) => !l.ok).map((l) => l.text);

test('clients.json beside the script is read, and each client gets its site line', async () => {
  const lines = await runChecks([], deps());
  assert.deepEqual(texts(lines), [
    'OK|Node 22.11.0',
    'OK|The API accepts AI_API_KEY.',
    'OK|Clients: 3 in clients.json.',
    'OK|example.com has a knowledge base.',
    'Fix|example.net has no knowledge base. Turn the knowledge base on for that site, or check the address.',
    'Fix|summitderm.example is a fictional site from the example files. Use one of your own sites.',
  ]);
});

test('collections with no site URL in their metadata are ignored without a crash', async () => {
  const lines = await runChecks(['--client', 'acme'], deps());
  assert.ok(texts(lines).includes('OK|example.com has a knowledge base.'));
});

test('with no clients.json it falls back to clients.example.json, as the script does', async () => {
  const d = folder({ 'clients.example.json': { summitderm: 'https://summitderm.example' } });
  const lines = await runChecks([], deps({ here: d }));
  assert.ok(texts(lines).includes('OK|Clients: 1 in clients.example.json.'));
  assert.ok(fix(lines).includes('summitderm.example is a fictional site from the example files. Use one of your own sites.'));
});

test('--clients wins, and an unreadable or wrong-shaped file is a Fix', async () => {
  const d = folder({ 'other.json': { x: 'example.com' }, 'list.json': ['example.com'] });
  const chosen = await runChecks(['--clients', join(d, 'other.json')], deps());
  assert.ok(texts(chosen).includes('OK|Clients: 1 in other.json.'));
  const missing = join(d, 'nope.json');
  const m = await runChecks(['--clients', missing], deps());
  assert.ok(fix(m).some((t) => t.startsWith(`Can't read the clients at ${missing}: `)));
  const list = await runChecks(['--clients', join(d, 'list.json')], deps());
  assert.ok(fix(list).includes(`Can't read the clients at ${join(d, 'list.json')}: it needs an object like { "summitderm": "https://summitderm.example" }.`));
});

test('--client checks only that client, case-insensitively; an unknown name is a Fix', async () => {
  const one = await runChecks(['--client', 'ACME'], deps());
  assert.equal(texts(one).filter((t) => t.includes('knowledge base') || t.includes('fictional')).length, 1);
  assert.equal(exitCode(one), 0);
  const unknown = await runChecks(['--client', 'zed'], deps());
  assert.ok(fix(unknown).includes('No client called "zed" in clients.json.'));
});

test('positionals and every option the script takes are accepted', async () => {
  assert.deepEqual(Object.keys(OPTIONS).sort(), ['client', 'clients', 'forget']);
  const lines = await runChecks(['ask', '--client', 'acme', 'What tone?'], deps());
  assert.equal(exitCode(lines), 0);
  await runChecks(['--forget', '--client', 'acme'], deps());
  await runChecks(['index', '--client', 'acme', './docs.example'], deps());
});

test('key lines match the shared wording, and a key failure skips the site lines', async () => {
  const none = await runChecks([], deps({ env: {} }));
  assert.ok(fix(none).includes("AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env."));
  assert.ok(!texts(none).some((t) => t.includes('has a knowledge base') || t.includes('has no knowledge base')));
  const down = await runChecks([], deps({ listCollections: async () => { throw new ApiError(503, '/kb/collections', KEY); } }));
  assert.ok(fix(down).includes("Couldn't reach the AI API (503). Try again in a minute."));
  assert.ok(!formatReport(down).includes(KEY));
});
