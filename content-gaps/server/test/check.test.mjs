import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks, formatReport, exitCode } from '../check.mjs';

const KEY = 'sk-test-123';
const dir = mkdtempSync(join(tmpdir(), 'check-'));
const handoff = join(dir, 'handoff-2026-12.json');
writeFileSync(handoff, JSON.stringify({ items: [] }));

const collection = (id, url) => ({ id, updated_at: '2026-12-01T00:00:00Z', metadata: { site: { url } } });
const deps = (over = {}) => ({
  env: { AI_API_KEY: KEY, SITE_URL: 'https://example.com' },
  nodeVersion: '22.11.0',
  listCollections: async () => ({ collections: [collection('kb1', 'https://example.com/')] }),
  portFree: async () => true,
  ...over,
});
const texts = (lines) => lines.map((l) => `${l.ok ? 'OK' : 'Fix'}|${l.text}`);
const fix = (lines) => lines.filter((l) => !l.ok).map((l) => l.text);
const err = (status) => Object.assign(new Error(`failed ${KEY}`), { status });

test('a ready setup is all OK, on port 4400 by default, with no handoff line when HANDOFF_FILE is unset', async () => {
  let asked;
  const lines = await runChecks([], deps({ portFree: async (p) => { asked = p; return true; } }));
  assert.deepEqual(texts(lines), [
    'OK|Node 22.11.0',
    'OK|The API accepts AI_API_KEY.',
    'OK|example.com has a knowledge base.',
    'OK|Port 4400 is free.',
  ]);
  assert.equal(asked, 4400);
  assert.equal(exitCode(lines), 0);
});

test('SITE_URL missing is a Fix', async () => {
  const lines = await runChecks([], deps({ env: { AI_API_KEY: KEY } }));
  assert.deepEqual(fix(lines), ["Set SITE_URL in .env to the site you're answering for."]);
});

test('the site lines follow the shared wording', async () => {
  const none = await runChecks([], deps({ env: { AI_API_KEY: KEY, SITE_URL: 'example.net' } }));
  assert.deepEqual(fix(none), ['example.net has no knowledge base. Turn the knowledge base on for that site, or check the address.']);
  const fictional = await runChecks([], deps({ env: { AI_API_KEY: KEY, SITE_URL: 'https://summitderm.example' } }));
  assert.deepEqual(fix(fictional), ['summitderm.example is a fictional site from the example files. Use one of your own sites.']);
});

test('PORT in use is a Fix naming the port', async () => {
  const lines = await runChecks([], deps({ env: { AI_API_KEY: KEY, SITE_URL: 'https://example.com', PORT: '5000' }, portFree: async () => false }));
  assert.deepEqual(fix(lines), ["Port 5000 is in use. Stop what's using it or set PORT in .env."]);
});

test('HANDOFF_FILE: readable is OK, unreadable or not JSON is a Fix', async () => {
  const env = (file) => ({ AI_API_KEY: KEY, SITE_URL: 'https://example.com', HANDOFF_FILE: file });
  const ok = await runChecks([], deps({ env: env(handoff) }));
  assert.ok(texts(ok).includes('OK|Handoff file: handoff-2026-12.json.'));
  const missing = join(dir, 'nope.json');
  const m = await runChecks([], deps({ env: env(missing) }));
  assert.ok(fix(m).some((t) => t.startsWith(`Can't read HANDOFF_FILE at ${missing}: `)));
  const bad = join(dir, 'bad.json');
  writeFileSync(bad, '{');
  const b = await runChecks([], deps({ env: env(bad) }));
  assert.deepEqual(fix(b), [`Can't read HANDOFF_FILE at ${bad}: it isn't valid JSON.`]);
});

test('key lines match the shared wording, no line holds the key, and the footer is last', async () => {
  const none = await runChecks([], deps({ env: { SITE_URL: 'https://example.com' } }));
  assert.deepEqual(fix(none), ["AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env."]);
  const refused = await runChecks([], deps({ listCollections: async () => { throw err(403); } }));
  assert.deepEqual(fix(refused), ['The API refused AI_API_KEY. Check it against the User Portal (AI → Gateways & API → API Keys). It needs Full access.']);
  const down = await runChecks([], deps({ listCollections: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); } }));
  assert.deepEqual(fix(down), ["Couldn't reach the AI API (ECONNRESET). Try again in a minute."]);
  const five = await runChecks([], deps({ listCollections: async () => { throw err(500); } }));
  assert.deepEqual(fix(five), ["Couldn't reach the AI API (500). Try again in a minute."]);
  assert.ok(!formatReport(five).includes(KEY));
  assert.match(formatReport(five), /\nNot checked: that the key has Full access \(only a write proves it\)\.$/);
});
