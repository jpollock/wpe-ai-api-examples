// Sign-in tests (ADR 0006). They run against a fake identity server on 127.0.0.1 and a temporary store, and
// port the verified cases of the unpublished wpe-ai-sample (ab1fea0): store permissions, refresh 15 s before expiry,
// two processes making one refresh under the lock, and a refused refresh asking for sign-in.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SCOPE, SignInRequired, accessToken, login, logout, mcpUrl, paths, readTokens, saveTokens, setGateway, withLock,
} from '../signin.mjs';

const SIGNIN_URL = pathToFileURL(join(import.meta.dirname, '..', 'signin.mjs')).href;
const mode = (p) => statSync(p).mode & 0o777;
const jwt = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const inSeconds = (s) => Math.floor(Date.now() / 1000) + s;

/** A fake identity: discovery, registration, authorization (via the test's opener) and a rotating token endpoint. */
async function fakeIdentity(opts = {}) {
  const f = {
    requests: [], registrations: 0, refreshes: 0, invalidGrants: 0, refreshToken: 'rt-0', counter: 0,
    cimd: false, s3: true, refreshStatus: null, refreshDelayMs: 0, noRefreshInResponse: false, issuedExpiresIn: 3600,
    ...opts,
  };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    f.requests.push(`${req.method} ${url.pathname}`);
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const base = f.base;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (url.pathname === '/.well-known/oauth-protected-resource/v1/mcp' && !f.rootOnly) {
      return json(200, { resource: f.resource ?? `${base}/v1/mcp`, authorization_servers: [f.issuer ?? base] });
    }
    if (url.pathname === '/.well-known/oauth-protected-resource' && f.rootOnly) {
      return json(200, { resource: `${base}/v1/mcp`, authorization_servers: [base] });
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json(200, {
        issuer: f.issuerClaim ?? base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`,
        code_challenge_methods_supported: f.s3 ? ['S256'] : ['plain'],
        ...(f.cimd ? { client_id_metadata_document_supported: true } : {}),
      });
    }
    if (url.pathname === '/register' && req.method === 'POST') {
      f.registrations++;
      f.registerBody = JSON.parse(raw);
      return json(201, { client_id: `dcr-client-${f.registrations}` });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const p = new URLSearchParams(raw);
      f.lastToken = Object.fromEntries(p);
      if (p.get('grant_type') === 'authorization_code') {
        const challenge = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
        if (challenge !== f.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE mismatch' });
        f.refreshToken = 'rt-1';
        return json(200, { access_token: jwt({ exp: inSeconds(f.issuedExpiresIn), email: 'operator@agency.example' }), refresh_token: 'rt-1', expires_in: f.issuedExpiresIn });
      }
      f.refreshes++;
      if (f.refreshDelayMs) await new Promise((r) => setTimeout(r, f.refreshDelayMs));
      if (f.refreshStatus) return json(f.refreshStatus.status, f.refreshStatus.body);
      if (p.get('refresh_token') !== f.refreshToken) { f.invalidGrants++; return json(400, { error: 'invalid_grant' }); }
      f.counter++;
      const next = `rt-r${f.counter}`;
      f.refreshToken = next;
      return json(200, {
        access_token: jwt({ exp: inSeconds(3600), n: f.counter }), expires_in: 3600,
        ...(f.noRefreshInResponse ? {} : { refresh_token: next }),
      });
    }
    json(404, { error: 'not_found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  f.base = `http://127.0.0.1:${server.address().port}`;
  f.close = () => new Promise((r) => { server.close(r); server.closeAllConnections(); });
  return f;
}

/** The browser stand-in: reads the authorization URL and calls the CLI's callback, like identity's redirect would. */
function browser(idp, answer = {}) {
  return async (authUrl) => {
    const u = new URL(authUrl);
    idp.authUrl = u;
    idp.challenge = u.searchParams.get('code_challenge');
    const cb = new URL(u.searchParams.get('redirect_uri'));
    const state = answer.state ?? u.searchParams.get('state');
    if (answer.wrongStateFirst) await fetch(`${cb}?code=bad&state=wrong`).then((r) => { idp.wrongStateStatus = r.status; });
    for (const [k, v] of Object.entries(answer.params ?? { code: 'the-code' })) cb.searchParams.set(k, v);
    cb.searchParams.set('state', state);
    fetch(cb).then((r) => r.text()).catch(() => {});
  };
}

/** Capture stderr writes and console.warn while fn runs. */
async function captured(fn) {
  const lines = [];
  const w = process.stderr.write, warn = console.warn;
  process.stderr.write = (s) => { lines.push(String(s)); return true; };
  console.warn = (...a) => { lines.push(a.join(' ')); };
  try { return { result: await fn(), stderr: lines.join('') }; } finally { process.stderr.write = w; console.warn = warn; }
}

let home, idp;
const saved = {};
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'ai-api-examples-signin-'));
  for (const k of ['AI_API_EXAMPLES_HOME', 'AI_API_EXAMPLES_CLIENT_ID', 'AI_API_EXAMPLES_CLIENT_METADATA_URL']) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.AI_API_EXAMPLES_HOME = join(home, 'store');
  idp = await fakeIdentity();
  setGateway(idp.base);
});
afterEach(async () => {
  setGateway();
  await idp.close();
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  rmSync(home, { recursive: true, force: true });
});

/** Sign in against the fake so the store, the registration and the discovery cache are real. */
async function signedIn() {
  await captured(() => login({ openBrowser: browser(idp) }));
  return idp.base;
}
const withTokens = (t) => saveTokens(idp.base, { refresh_token: idp.refreshToken, ...t });

// ---- sign-in and the store ----

test('login: PKCE S256, the exact scope, the MCP resource, a loopback redirect, and tokens saved', async () => {
  const { result, stderr } = await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(result.email, 'operator@agency.example');
  const q = idp.authUrl.searchParams;
  assert.equal(q.get('scope'), 'urn:wpengine:ai:wordpress:rw offline_access');
  assert.equal(SCOPE, 'urn:wpengine:ai:wordpress:rw offline_access');
  assert.equal(q.get('code_challenge_method'), 'S256');
  assert.equal(q.get('resource'), `${idp.base}/v1/mcp`);
  assert.equal(q.get('response_type'), 'code');
  assert.match(q.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(idp.lastToken.resource, `${idp.base}/v1/mcp`);
  assert.equal(readTokens(idp.base).refresh_token, 'rt-1');
  assert.match(stderr, /visit:\n/); // the URL is on stderr
  assert.match(stderr, /sign-in: using dynamic client registration/);
});

test('login: never prints the code, the verifier or a token', async () => {
  const { stderr } = await captured(() => login({ openBrowser: browser(idp) }));
  const tokens = readTokens(idp.base);
  for (const secret of [tokens.access_token, tokens.refresh_token, 'the-code', idp.lastToken.code_verifier]) {
    assert.equal(stderr.includes(secret), false);
  }
});

test('store permissions: folder 0700, every file 0600, no temp files left', async () => {
  await signedIn();
  const p = paths();
  assert.equal(mode(p.home), 0o700);
  assert.equal(mode(p.tokens), 0o600);
  assert.equal(mode(p.clients), 0o600);
  assert.equal(existsSync(p.lock), false);
  const { readdirSync } = await import('node:fs');
  assert.deepEqual(readdirSync(p.home).filter((f) => f.endsWith('.tmp')), []);
});

test('store permissions: an existing folder is set to 0700 on every write', async () => {
  mkdirSync(paths().home, { recursive: true, mode: 0o755 });
  chmodSync(paths().home, 0o755);
  saveTokens('https://issuer.example', { access_token: 'a', refresh_token: 'r', expires_at: Date.now() + 1e6 });
  assert.equal(mode(paths().home), 0o700);
  assert.equal(mode(paths().tokens), 0o600);
});

test('a store file readable by group or others gets a warning naming the chmod fix', async () => {
  await signedIn();
  chmodSync(paths().tokens, 0o644);
  const { stderr } = await captured(() => accessToken());
  assert.match(stderr, new RegExp(`warning: .*tokens\\.json is readable by group or others; run: chmod 600 .*tokens\\.json`));
});

test('a corrupt tokens.json reads as no sign-in, with a warning', async () => {
  await signedIn();
  writeFileSync(paths().tokens, '{nope', { mode: 0o600 });
  const { result, stderr } = await captured(() => accessToken().then(() => 'token', (e) => e));
  assert.ok(result instanceof SignInRequired);
  assert.match(stderr, /tokens\.json is corrupt/);
});

test('AI_API_EXAMPLES_HOME overrides the default folder', () => {
  assert.equal(paths().home, join(home, 'store'));
  delete process.env.AI_API_EXAMPLES_HOME;
  assert.match(paths().home, /\.ai-api-examples$/);
});

// ---- the callback ----

test('a callback with the wrong state is refused and login keeps waiting for the right one', async () => {
  await captured(() => login({ openBrowser: browser(idp, { wrongStateFirst: true }) }));
  assert.equal(idp.wrongStateStatus, 400);
  assert.ok(readTokens(idp.base));
});

test('an error on the callback is reported with its description and nothing is saved', async () => {
  const { result } = await captured(() => login({ openBrowser: browser(idp, { params: { error: 'access_denied', error_description: 'no thanks' } }) }).then(() => 'ok', (e) => e));
  assert.match(result.message, /sign-in was refused: access_denied: no thanks/);
  assert.equal(readTokens(idp.base), null);
  assert.equal(existsSync(paths().clients), false);
});

test('sign-in that nobody finishes times out and frees the port', async () => {
  const { result } = await captured(() => login({ openBrowser: () => {}, timeoutMs: 40 }).then(() => 'ok', (e) => e));
  assert.match(result.message, /timed out/);
});

test('login fails when identity issues no refresh token', async () => {
  // A second fake whose code exchange returns no refresh token.
  const bare = createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const json = (b) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    const base = `http://127.0.0.1:${bare.address().port}`;
    if (u.pathname.startsWith('/.well-known/oauth-protected-resource')) return json({ resource: `${base}/v1/mcp`, authorization_servers: [base] });
    if (u.pathname === '/.well-known/oauth-authorization-server') return json({ issuer: base, authorization_endpoint: `${base}/a`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`, code_challenge_methods_supported: ['S256'] });
    if (u.pathname === '/register') return json({ client_id: 'c' });
    json({ access_token: jwt({ exp: inSeconds(3600) }), expires_in: 3600 });
  });
  await new Promise((r) => bare.listen(0, '127.0.0.1', r));
  setGateway(`http://127.0.0.1:${bare.address().port}`);
  try {
    const { result } = await captured(() => login({ openBrowser: browser({}) }).then(() => 'ok', (e) => e));
    assert.match(result.message, /no refresh token/);
  } finally { bare.closeAllConnections(); bare.close(); setGateway(idp.base); }
});

// ---- discovery ----

test('discovery tries the path-inserted well-known first, then the root', async () => {
  await idp.close();
  idp = await fakeIdentity({ rootOnly: true });
  setGateway(idp.base);
  await captured(() => login({ openBrowser: browser(idp) }));
  const prm = idp.requests.filter((r) => r.includes('oauth-protected-resource')).map((r) => r.split(' ')[1]);
  assert.deepEqual(prm.slice(0, 2), ['/.well-known/oauth-protected-resource/v1/mcp', '/.well-known/oauth-protected-resource']);
});

test('discovery fails when the resource is not the MCP endpoint asked about', async () => {
  idp.resource = 'https://other.example/v1/mcp';
  const { result } = await captured(() => login({ openBrowser: browser(idp) }).then(() => 'ok', (e) => e));
  assert.match(result.message, /protected-resource metadata is for https:\/\/other\.example\/v1\/mcp/);
});

test('discovery fails when the issuer in the metadata is not the one asked for', async () => {
  idp.issuerClaim = 'https://impostor.example';
  const { result } = await captured(() => login({ openBrowser: browser(idp) }).then(() => 'ok', (e) => e));
  assert.match(result.message, /names issuer https:\/\/impostor\.example/);
});

test('discovery fails when the issuer does not advertise PKCE S256', async () => {
  idp.s3 = false;
  const { result } = await captured(() => login({ openBrowser: browser(idp) }).then(() => 'ok', (e) => e));
  assert.match(result.message, /does not advertise PKCE S256/);
});

test('the token destination must be https, or loopback (M-7)', () => {
  try {
    setGateway('http://gateway.example');
    assert.throws(() => mcpUrl(), /is not https/);
    setGateway('http://127.0.0.1:9');
    assert.equal(mcpUrl(), 'http://127.0.0.1:9/v1/mcp');
    setGateway('https://gateway.example');
    assert.equal(mcpUrl(), 'https://gateway.example/v1/mcp');
  } finally { setGateway(idp.base); }
});

test('mcpUrl is the platform endpoint by default and no identity host is written in the code', () => {
  setGateway();
  assert.equal(mcpUrl(), 'https://api.ai.wpengine.com/v1/mcp');
  const src = readFileSync(join(import.meta.dirname, '..', 'signin.mjs'), 'utf8');
  const hosts = [...src.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(hosts)].filter((h) => h !== 'api.ai.wpengine.com' && h !== '127.0.0.1'), []);
});

// ---- the registration order ----

test('a pre-registered client from the environment wins, and is a public client', async () => {
  process.env.AI_API_EXAMPLES_CLIENT_ID = 'preset-client';
  const { stderr } = await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(idp.registrations, 0);
  assert.equal(idp.authUrl.searchParams.get('client_id'), 'preset-client');
  assert.match(stderr, /pre-registered client from AI_API_EXAMPLES_CLIENT_ID/);
});

test('client-config.json is used only when its issuer matches the discovered one', async () => {
  mkdirSync(paths().home, { recursive: true, mode: 0o700 });
  writeFileSync(paths().clientConfig, JSON.stringify({ client_id: 'file-client', issuer: 'https://elsewhere.example' }), { mode: 0o600 });
  const first = await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(idp.registrations, 1, 'a config for another issuer is skipped');
  assert.match(first.stderr, /elsewhere\.example/);
  writeFileSync(paths().clientConfig, JSON.stringify({ client_id: 'file-client', issuer: idp.base }), { mode: 0o600 });
  await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(idp.authUrl.searchParams.get('client_id'), 'file-client');
  writeFileSync(paths().clientConfig, JSON.stringify({ client_id: 'x', token_endpoint_auth_method: 'client_secret_basic' }), { mode: 0o600 });
  const { result } = await captured(() => login({ openBrowser: browser(idp) }).then(() => 'ok', (e) => e));
  assert.match(result.message, /public client/);
});

test('a Client ID Metadata Document is used only when advertised and the URL is set', async () => {
  idp.cimd = true;
  const noUrl = await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(idp.registrations, 1);
  assert.match(noUrl.stderr, /AI_API_EXAMPLES_CLIENT_METADATA_URL is not set/);
  process.env.AI_API_EXAMPLES_CLIENT_METADATA_URL = 'https://client.example/metadata.json';
  const withUrl = await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(idp.authUrl.searchParams.get('client_id'), 'https://client.example/metadata.json');
  assert.match(withUrl.stderr, /Client ID Metadata Document/);
});

test('dynamic registration is a native public client with a loopback redirect, saved and reused', async () => {
  await signedIn();
  assert.equal(idp.registerBody.application_type, 'native');
  assert.equal(idp.registerBody.token_endpoint_auth_method, 'none');
  assert.match(idp.registerBody.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  await logout();
  await captured(() => login({ openBrowser: browser(idp) }));
  assert.equal(idp.registrations, 1, 'the registration survives logout and is reused');
});

// ---- refresh ----

test('refresh: a token expiring in 20 s is used as is; one expiring in 10 s is refreshed (15 s window)', async () => {
  await signedIn();
  const t = readTokens(idp.base);
  saveTokens(idp.base, { ...t, access_token: jwt({ exp: inSeconds(20) }), expires_at: Date.now() + 20_000 });
  assert.equal(await accessToken(), jwt({ exp: inSeconds(20) }));
  assert.equal(idp.refreshes, 0);
  saveTokens(idp.base, { ...t, access_token: jwt({ exp: inSeconds(10) }), expires_at: Date.now() + 10_000 });
  const fresh = await accessToken();
  assert.equal(idp.refreshes, 1);
  assert.notEqual(fresh, jwt({ exp: inSeconds(10) }));
});

test('refresh: expiry is the earlier of expires_at and the JWT exp', async () => {
  await signedIn();
  const t = readTokens(idp.base);
  saveTokens(idp.base, { ...t, access_token: jwt({ exp: inSeconds(5) }), expires_at: Date.now() + 3_600_000 });
  await accessToken();
  assert.equal(idp.refreshes, 1);
});

test('refresh: the rotated refresh token is saved, and the old one kept only when the response has none', async () => {
  await signedIn();
  const t = readTokens(idp.base);
  saveTokens(idp.base, { ...t, expires_at: Date.now() - 1 });
  await accessToken();
  assert.equal(readTokens(idp.base).refresh_token, 'rt-r1');
  assert.equal(idp.lastToken.client_id, 'dcr-client-1');
  idp.noRefreshInResponse = true;
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  await accessToken();
  assert.equal(readTokens(idp.base).refresh_token, 'rt-r1');
  assert.equal(idp.invalidGrants, 0);
});

test('refresh: callers in one process share one refresh', async () => {
  await signedIn();
  idp.refreshDelayMs = 50;
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  const tokens = await Promise.all(Array.from({ length: 20 }, () => accessToken()));
  assert.equal(idp.refreshes, 1);
  assert.equal(new Set(tokens).size, 1);
});

test('refresh: a refused refresh (invalid_grant) asks for sign-in and is not retried', async () => {
  await signedIn();
  idp.refreshToken = 'someone-else';
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  const err = await accessToken({ retryDelayMs: 1 }).then(() => null, (e) => e);
  assert.ok(err instanceof SignInRequired);
  assert.equal(idp.refreshes, 1);
  assert.match(err.message, /Sign-in is needed/);
});

test('refresh: no saved sign-in asks for sign-in', async () => {
  await captured(() => login({ openBrowser: browser(idp) }));
  await logout();
  await assert.rejects(accessToken(), SignInRequired);
});

test('refresh: a 5xx from identity is retried once after the delay; a 400 other than invalid_grant is not', async () => {
  await signedIn();
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  idp.refreshStatus = { status: 503, body: { error: 'temporarily_unavailable' } };
  const err = await accessToken({ retryDelayMs: 1 }).then(() => null, (e) => e);
  assert.match(err.message, /503/);
  assert.equal(idp.refreshes, 2);
  idp.refreshes = 0;
  idp.refreshStatus = { status: 400, body: { error: 'invalid_client' } };
  const err2 = await accessToken({ retryDelayMs: 1 }).then(() => null, (e) => e);
  assert.match(err2.message, /invalid_client/);
  assert.equal(idp.refreshes, 1);
  assert.equal(err2 instanceof SignInRequired, false);
});

test('refresh: tokens without a saved registration ask for sign-in', async () => {
  await signedIn();
  rmSync(paths().clients);
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  await assert.rejects(accessToken(), SignInRequired);
});

test('two processes with an expired token make exactly one refresh under the lock', async () => {
  await signedIn();
  idp.refreshDelayMs = 150;
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  const script = `import(${JSON.stringify(SIGNIN_URL)}).then(async (m) => { m.setGateway(process.env.GW); process.stdout.write(await m.accessToken()); })`
    + `.catch((e) => { process.stderr.write(e.name + ': ' + e.message); process.exit(1); });`;
  const run = () => new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', script], { env: { ...process.env, GW: idp.base, AI_API_EXAMPLES_HOME: paths().home }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => (out += d)); c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => resolve({ code, out, err }));
  });
  const [a, b] = await Promise.all([run(), run()]);
  assert.deepEqual([a.code, b.code], [0, 0], `${a.err} ${b.err}`);
  assert.equal(idp.refreshes, 1);
  assert.equal(idp.invalidGrants, 0);
  assert.equal(a.out, b.out);
  assert.equal(readTokens(idp.base).access_token, a.out);
});

// ---- the lock ----

const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);

test('lock: holds {pid, at, id} at 0600 only while the work runs', async () => {
  let seen;
  await withLock(async () => { seen = JSON.parse(readFileSync(paths().lock, 'utf8')); assert.equal(mode(paths().lock), 0o600); });
  assert.equal(seen.pid, process.pid);
  assert.equal(typeof seen.at, 'string');
  assert.equal(typeof seen.id, 'string');
  assert.equal(existsSync(paths().lock), false);
});

test('lock: two holders never overlap', async () => {
  let inside = 0, max = 0;
  const work = async () => { inside++; max = Math.max(max, inside); await new Promise((r) => setTimeout(r, 20)); inside--; };
  await Promise.all([withLock(work), withLock(work), withLock(work)]);
  assert.equal(max, 1);
});

test('lock: a lock held by a dead process is broken', async () => {
  mkdirSync(paths().home, { recursive: true, mode: 0o700 });
  writeFileSync(paths().lock, JSON.stringify({ pid: deadPid(), at: new Date().toISOString(), id: 'x' }), { mode: 0o600 });
  let ran = false;
  await withLock(async () => { ran = true; });
  assert.ok(ran);
  assert.equal(existsSync(`${paths().lock}.break`), false);
});

test('lock: a lock older than the stale age is broken even when its holder is alive', async () => {
  mkdirSync(paths().home, { recursive: true, mode: 0o700 });
  writeFileSync(paths().lock, JSON.stringify({ pid: process.ppid, at: new Date().toISOString(), id: 'x' }), { mode: 0o600 });
  const old = new Date(Date.now() - 31_000);
  utimesSync(paths().lock, old, old);
  let ran = false;
  await withLock(async () => { ran = true; });
  assert.ok(ran);
});

test('lock: a young lock held by a live process is waited for', async () => {
  mkdirSync(paths().home, { recursive: true, mode: 0o700 });
  writeFileSync(paths().lock, JSON.stringify({ pid: process.ppid, at: new Date().toISOString(), id: 'x' }), { mode: 0o600 });
  const started = Date.now();
  setTimeout(() => rmSync(paths().lock), 80);
  await withLock(async () => {});
  assert.ok(Date.now() - started >= 70);
});

test('lock: a refresh.lock.break left by a crash is cleared once it is old', async () => {
  mkdirSync(paths().home, { recursive: true, mode: 0o700 });
  writeFileSync(paths().lock, JSON.stringify({ pid: deadPid(), at: new Date().toISOString(), id: 'x' }), { mode: 0o600 });
  writeFileSync(`${paths().lock}.break`, '', { mode: 0o600 });
  const old = new Date(Date.now() - 5_000);
  utimesSync(`${paths().lock}.break`, old, old);
  await withLock(async () => {});
  assert.equal(existsSync(`${paths().lock}.break`), false);
});

// ---- logout ----

test('logout deletes the issuer tokens, keeps the registration, and waits for the lock', async () => {
  await signedIn();
  let releasedAt = 0, finishedAt = 0;
  const holder = withLock(async () => { await new Promise((r) => setTimeout(r, 100)); releasedAt = Date.now(); });
  await new Promise((r) => setTimeout(r, 20));
  await logout().then(() => { finishedAt = Date.now(); });
  await holder;
  assert.ok(finishedAt >= releasedAt, 'logout ran under the lock');
  assert.equal(readTokens(idp.base), null);
  assert.ok(JSON.parse(readFileSync(paths().clients, 'utf8'))[idp.base]);
});

test('logout without a network clears the tokens of every issuer in the store', async () => {
  saveTokens('https://one.example', { access_token: 'a', refresh_token: 'b', expires_at: Date.now() + 1e6 });
  saveTokens('https://two.example', { access_token: 'a', refresh_token: 'b', expires_at: Date.now() + 1e6 });
  setGateway('http://127.0.0.1:9'); // nothing listens there
  const { stderr } = await captured(() => logout());
  assert.deepEqual(JSON.parse(readFileSync(paths().tokens, 'utf8')), {});
  assert.match(stderr, /Could not reach/);
});

test('a refresh and a logout never leave tokens behind: logout waits, then the refresh finds nothing', async () => {
  await signedIn();
  idp.refreshDelayMs = 80;
  saveTokens(idp.base, { ...readTokens(idp.base), expires_at: Date.now() - 1 });
  const refreshing = accessToken().then(() => 'token', (e) => e);
  await new Promise((r) => setTimeout(r, 20));
  await logout();
  await refreshing;
  assert.equal(readTokens(idp.base), null);
});
