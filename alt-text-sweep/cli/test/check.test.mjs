import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runChecks, formatReport, exitCode, hasSavedSignIn } from '../check.mjs';
import { OPTIONS } from '../alt-sweep.mjs';
import { SignInRequired } from '../signin.mjs';

const site = (id, url, extra = {}) => ({ site_id: id, site_url: url, display_name: url, status: 'active', requires_https: false, ...extra });
const SITES = [
  site('s1', 'https://example.com', { wp_connection_status: 'connected' }),
  site('s2', 'http://example.net', { requires_https: true }),
  site('s3', 'https://example.org'),
  site('s4', 'https://cedarvale.example', { wp_connection_status: 'connection_pending' }),
];
// A fake MCP call that records the tools it was asked for.
function fakeCall(sites = SITES, { accounts = [{ account_id: 'a1' }], failAccount } = {}) {
  const tools = [];
  const call = async (tool, args) => {
    tools.push(tool);
    if (tool === 'list_accounts') return { accounts };
    if (tool === 'list_account_sites') {
      if (args.account_id === failAccount) throw new Error('upstream timed out');
      return { sites: args.account_id === 'a1' ? sites : [], pagination: { limit: 100, offset: 0, total: args.account_id === 'a1' ? sites.length : 0 } };
    }
    throw new Error(`unexpected tool ${tool}`);
  };
  return { call, tools };
}
const deps = (over = {}) => ({ nodeVersion: '22.11.0', hasSavedSignIn: () => true, call: fakeCall().call, ...over });
const texts = (lines) => lines.map((l) => `${l.ok ? 'OK' : 'Fix'}|${l.text}`);
const SIGN_IN = "You're not signed in. Run node alt-sweep.mjs login to sign in in your browser.";

test('no saved sign-in is one Fix and no MCP call is made', async () => {
  const { call, tools } = fakeCall();
  const lines = await runChecks([], deps({ hasSavedSignIn: () => false, call }));
  assert.deepEqual(texts(lines), ['OK|Node 22.11.0', `Fix|${SIGN_IN}`]);
  assert.deepEqual(tools, []);
});

test('a sign-in that can no longer be renewed gives the same Fix', async () => {
  const lines = await runChecks([], deps({ call: async () => { throw new SignInRequired(); } }));
  assert.deepEqual(texts(lines), ['OK|Node 22.11.0', `Fix|${SIGN_IN}`]);
});

test('check.mjs never imports the browser sign-in', () => {
  const src = readFileSync(new URL('../check.mjs', import.meta.url), 'utf8');
  const imports = src.split('\n').filter((l) => /^import /.test(l)).join('\n');
  assert.doesNotMatch(imports, /\blogin\b|openBrowser|signIn/);
});

test('each site gets its state; sites that are not ready are left out, as the CLI leaves them out', async () => {
  const lines = await runChecks([], deps());
  assert.deepEqual(texts(lines), [
    'OK|Node 22.11.0',
    'OK|You can reach 4 sites. 1 is ready.',
    'OK|example.com is ready.',
    'OK|example.net is left out: it needs HTTPS turned on first.',
    'OK|example.org is left out: it isn\'t connected for you. Open https://example.org/wp-admin and connect your WordPress account to include it.',
    'OK|cedarvale.example is left out: it reports "connection_pending". Open the site\'s connection page in the WP Engine AI settings.',
  ]);
  assert.equal(exitCode(lines), 0);
});

test('no ready site is a Fix', async () => {
  const lines = await runChecks([], deps({ call: fakeCall(SITES.slice(1)).call }));
  assert.ok(texts(lines).includes("Fix|None of your 3 sites is ready. Connect your WordPress account on a site, or turn on HTTPS, to include it."));
  assert.equal(exitCode(lines), 1);
});

test('more than 5 sites without --site or --all is a Fix, as the CLI stops there; --all makes it OK', async () => {
  const many = ['https://a.example', 'https://b.example', 'https://c.example', 'https://d.example', 'https://e.example', 'https://f.example']
    .map((url, i) => site(`m${i}`, url, { wp_connection_status: 'connected' }));
  const lines = await runChecks(['--report'], deps({ call: fakeCall(many).call }));
  assert.ok(texts(lines).includes('Fix|You can reach 6 sites. Run with --site <name> for one site, or --all for every site.'));
  const all = await runChecks(['--report', '--all'], deps({ call: fakeCall(many).call }));
  assert.equal(exitCode(all), 0);
});

test('--site on a site that is not ready is a Fix', async () => {
  const https = await runChecks(['--site', 'example.net'], deps());
  assert.deepEqual(texts(https).slice(2), ['Fix|example.net needs HTTPS turned on first.']);
  const unconnected = await runChecks(['--site', 'example.org'], deps());
  assert.deepEqual(texts(unconnected).slice(2), ["Fix|example.org isn't connected for you. Open https://example.org/wp-admin and connect your WordPress account."]);
});

test('only list_accounts and list_account_sites are called', async () => {
  const { call, tools } = fakeCall();
  await runChecks([], deps({ call }));
  assert.deepEqual([...new Set(tools)].sort(), ['list_account_sites', 'list_accounts']);
});

test('zero sites is a Fix', async () => {
  const lines = await runChecks([], deps({ call: fakeCall([]).call }));
  assert.deepEqual(texts(lines).slice(1), ['Fix|Your sign-in reaches no sites. Check you signed in with the right account.']);
});

test('an account that cannot be listed is a Fix, and the other sites are still checked', async () => {
  const { call } = fakeCall(SITES.slice(0, 1), { accounts: [{ account_id: 'a1' }, { account_id: 'a2' }], failAccount: 'a2' });
  const lines = await runChecks([], deps({ call }));
  assert.ok(texts(lines).includes('Fix|An account could not be fully listed: upstream timed out.'));
  assert.ok(texts(lines).includes('OK|example.com is ready.'));
});

test('--site checks one site with the CLI matching; an unknown name is a Fix with the CLI message', async () => {
  const one = await runChecks(['--queue', '--site', 'example.com'], deps());
  assert.deepEqual(texts(one).slice(1), ['OK|You can reach 4 sites. 1 is ready.', 'OK|example.com is ready.']);
  assert.equal(exitCode(one), 0);
  const none = await runChecks(['--site', 'nowhere.test'], deps());
  assert.ok(texts(none).some((t) => t.startsWith('Fix|No site matches "nowhere.test".')));
});

test('every option the CLI takes is accepted', async () => {
  assert.deepEqual(Object.keys(OPTIONS).sort(), ['all', 'help', 'queue', 'report', 'site']);
  await runChecks(['--report', '--all'], deps());
});

test('the footer names what the check cannot see', () => {
  assert.equal(formatReport([{ ok: true, text: 'a' }]),
    'OK   a\nNot checked: that AI is turned on for each site, or that the plugin is installed. alt-sweep.mjs --report shows both.');
});

test('hasSavedSignIn reads the token file without network: none, broken, empty, and a saved refresh token', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'alt-home-')), 'tokens.json');
  assert.equal(hasSavedSignIn(file), false);
  writeFileSync(file, '{');
  assert.equal(hasSavedSignIn(file), false);
  writeFileSync(file, JSON.stringify({ 'https://issuer.example': { access_token: 'a', refresh_token: '' } }));
  assert.equal(hasSavedSignIn(file), false);
  writeFileSync(file, JSON.stringify({ 'https://issuer.example': { access_token: 'a', refresh_token: 'r', expires_at: 1 } }));
  assert.equal(hasSavedSignIn(file), true);
});
