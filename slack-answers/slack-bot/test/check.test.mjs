import test from 'node:test';
import assert from 'node:assert/strict';
import { runChecks, formatReport, exitCode } from '../check.mjs';
import { ApiError } from '../wpengine.mjs';

const KEY = 'sk-test-123';
// Short enough that the repo's token guard doesn't read them as real tokens.
const BOT = 'xoxb-12345';
const APP = 'xapp-12345';
const collection = (id, url) => ({ id, updated_at: '2026-12-01T00:00:00Z', metadata: { site: { url } } });
const env = (over = {}) => ({ AI_API_KEY: KEY, SITE_URL: 'https://example.com', SLACK_BOT_TOKEN: BOT, SLACK_APP_TOKEN: APP, ...over });
const deps = (over = {}) => ({
  env: env(),
  nodeVersion: '22.11.0',
  listCollections: async () => ({ collections: [collection('kb1', 'https://example.com/')] }),
  slackAuthTest: async () => ({ ok: true, team: 'Test Team' }),
  ...over,
});
const texts = (lines) => lines.map((l) => `${l.ok ? 'OK' : 'Fix'}|${l.text}`);
const fix = (lines) => lines.filter((l) => !l.ok).map((l) => l.text);

test('a ready setup is all OK', async () => {
  let token;
  const lines = await runChecks([], deps({ slackAuthTest: async (t) => { token = t; return { ok: true, team: 'Test Team' }; } }));
  assert.deepEqual(texts(lines), [
    'OK|Node 22.11.0',
    'OK|The API accepts AI_API_KEY.',
    'OK|example.com has a knowledge base.',
    'OK|SLACK_APP_TOKEN looks right.',
    'OK|Slack accepts the bot token (Test Team).',
  ]);
  assert.equal(token, BOT);
  assert.equal(exitCode(lines), 0);
});

test('SITE_URL missing is a Fix; set, it gets the shared site line', async () => {
  const missing = await runChecks([], deps({ env: env({ SITE_URL: '' }) }));
  assert.deepEqual(fix(missing), ['Set SITE_URL in .env to the site the bot answers from.']);
  const fictional = await runChecks([], deps({ env: env({ SITE_URL: 'summitderm.example' }) }));
  assert.deepEqual(fix(fictional), ['summitderm.example is a fictional site from the example files. Use one of your own sites.']);
  const none = await runChecks([], deps({ env: env({ SITE_URL: 'example.net' }) }));
  assert.deepEqual(fix(none), ['example.net has no knowledge base. Turn the knowledge base on for that site, or check the address.']);
});

test('token shapes: the app token must start xapp-, the bot token xoxb-', async () => {
  const app = await runChecks([], deps({ env: env({ SLACK_APP_TOKEN: 'xoxb-12345' }) }));
  assert.deepEqual(fix(app), ["SLACK_APP_TOKEN should start with xapp-. It's the App-Level Token from Basic Information."]);
  const unset = await runChecks([], deps({ env: env({ SLACK_APP_TOKEN: undefined }) }));
  assert.deepEqual(fix(unset), ["SLACK_APP_TOKEN should start with xapp-. It's the App-Level Token from Basic Information."]);
});

test('a malformed bot token is a Fix and auth.test is not called', async () => {
  let called = false;
  const lines = await runChecks([], deps({ env: env({ SLACK_BOT_TOKEN: 'xapp-12345' }), slackAuthTest: async () => { called = true; return { ok: true }; } }));
  assert.deepEqual(fix(lines), ["SLACK_BOT_TOKEN should start with xoxb-. It's the Bot User OAuth Token from OAuth & Permissions."]);
  assert.equal(called, false);
});

test('Slack refusing the bot token is a Fix with its error code', async () => {
  const lines = await runChecks([], deps({ slackAuthTest: async () => ({ ok: false, error: 'invalid_auth' }) }));
  assert.deepEqual(fix(lines), ['Slack refused the bot token (invalid_auth). Reinstall the app and copy the token again.']);
});

test('no line holds the key or either token', async () => {
  const bad = await runChecks([], deps({
    listCollections: async () => { throw new ApiError(500, '/kb/collections', KEY); },
    slackAuthTest: async () => ({ ok: false, error: 'invalid_auth' }),
  }));
  const report = formatReport(bad);
  for (const secret of [KEY, BOT, APP]) assert.ok(!report.includes(secret), secret);
  assert.ok(fix(bad).includes("Couldn't reach the AI API (500). Try again in a minute."));
  assert.match(report, /\nNot checked: that the key has Full access \(only a write proves it\)\.$/);
});

test('key missing is the shared Fix and skips the site lookup', async () => {
  const lines = await runChecks([], deps({ env: env({ AI_API_KEY: '' }) }));
  assert.deepEqual(fix(lines), ["AI_API_KEY isn't set. Create a key in the WP Engine User Portal under AI → Gateways & API → API Keys, put it in .env (copy .env.example), and run with node --env-file=.env."]);
  assert.ok(!texts(lines).some((t) => t.includes('knowledge base')));
});
