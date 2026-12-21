// Sign-in for the alt-text CLI (ADR 0006): MCP OAuth discovery, the registration order, PKCE sign-in on an
// ephemeral loopback port, the token store, and a cross-process refresh lock.
//
// Lifted, not imported, from the unpublished wpe-ai-sample repository (wpe-ai-sample, commit ab1fea0):
//   packages/client/auth.ts, store.ts, lock.ts, config.ts
// with TypeScript and the MCP SDK removed. Discovery is written here over fetch. Nothing is imported from the
// sample, and the sample is frozen: later fixes there do not reach this file.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** The named scopes, exactly (ADR 0006). Changing them is an ADR change. */
export const SCOPE = 'urn:wpengine:ai:wordpress:rw offline_access';

const DEFAULT_GATEWAY = 'https://api.ai.wpengine.com';
const REQUEST_TIMEOUT_MS = 10_000;     // each request to identity; well under the 30 s stale-lock threshold
const LOGIN_TIMEOUT_MS = 5 * 60_000;   // how long login waits for the browser to come back
const REFRESH_AHEAD_MS = 15_000;       // refresh when the token expires within this window
const LOCK_STALE_MS = 30_000;          // a refresh lock older than this is stale
const BREAK_STALE_MS = 2_000;          // a .break file this old was left by a crash
const CALLBACK_PATH = '/callback';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (u) => String(u).replace(/\/+$/, '');
const b64url = (b) => b.toString('base64url');

/** A fresh sign-in is needed. One error, one message (ADR 0006). */
export class SignInRequired extends Error {
  constructor() {
    super('Sign-in is needed: you are not signed in, or WP Engine can no longer renew the session.');
    this.name = 'SignInRequired';
  }
}

/** What a token request throws when identity answers with an error status. */
class TokenHttpError extends Error {
  constructor(status, error, description) {
    super(`token endpoint answered ${status}${error ? ` ${error}` : ''}${description ? `: ${description}` : ''}`);
    this.name = 'TokenHttpError';
    this.status = status;
    this.error = error ?? null;
  }
}

// ---- configuration ----------------------------------------------------------------------------

let gatewayOverride = null;
/** Tests only: point discovery and the MCP endpoint at a fake. Call with no argument to restore. */
export function setGateway(url) { gatewayOverride = url ? strip(url) : null; }
/** The MCP endpoint: the only place the sign-in token is sent. */
export const mcpUrl = () => checkSecure(`${gatewayOverride ?? DEFAULT_GATEWAY}/v1/mcp`, 'the MCP endpoint');

/** The store paths. The environment is read at call time, so tests can set it after import. */
export function paths() {
  const home = process.env.AI_API_EXAMPLES_HOME || join(homedir(), '.ai-api-examples');
  return {
    home,
    tokens: join(home, 'tokens.json'),
    clients: join(home, 'client.json'),
    clientConfig: join(home, 'client-config.json'),
    lock: join(home, 'refresh.lock'),
  };
}

function ensureHome() {
  const { home } = paths();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  return home;
}

// Write to a temp file at 0600, then rename into place.
function writePrivate(path, data) {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

// Warn (stderr), once per file per process, when group or others can read a store file.
const warned = new Set();
function warnIfLoose(path) {
  if (warned.has(path) || !existsSync(path)) return;
  if ((statSync(path).mode & 0o077) === 0) return;
  warned.add(path);
  console.warn(`warning: ${path} is readable by group or others; run: chmod 600 ${path}`);
}

function readText(path) {
  try {
    const text = readFileSync(path, 'utf8');
    warnIfLoose(path);
    return text;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

// ---- network ----------------------------------------------------------------------------------

/** Tokens only travel over https, or to a loopback address (the tests' fake identity). */
function checkSecure(url, what) {
  const u = new URL(url);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error(`${what} ${url} is not https`);
  return url;
}

/** fetch with the 10 s limit. A failure to get any answer is reported as a plain message naming the host. */
async function timedFetch(url, init = {}) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (e) {
    const cause = e?.cause;
    const why = cause?.message || cause?.code || e?.message || String(e);
    const err = new Error(`could not reach ${new URL(url).host}: ${why}`);
    err.code = cause?.code ?? e?.code;
    err.cause = cause ?? e;
    throw err;
  }
}

// ---- discovery --------------------------------------------------------------------------------

const discovered = new Map();

/**
 * The authorization server for the MCP endpoint: its protected-resource metadata (RFC 9728) names the
 * issuer, whose metadata (RFC 8414) gives the endpoints. Cached per process, per MCP URL.
 */
export function discover() {
  const resource = mcpUrl();
  let p = discovered.get(resource);
  if (!p) {
    p = discoverNow(resource);
    discovered.set(resource, p);
    p.catch(() => discovered.delete(resource)); // a failed discovery is tried again next time
  }
  return p;
}

/** The first of these URLs that answers 200 with a JSON object. 4xx moves on to the next; 5xx and no answer throw. */
async function firstMetadata(urls) {
  for (const url of urls) {
    const res = await timedFetch(url, { headers: { accept: 'application/json' } });
    if (res.status >= 500) throw new Error(`${new URL(url).host} answered ${res.status} for its metadata`);
    if (!res.ok) { await res.body?.cancel().catch(() => {}); continue; }
    const body = await res.json().catch(() => null);
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  }
  return null;
}

/** Protected-resource metadata locations, RFC 9728: path-inserted first, then the root. */
function resourceMetadataUrls(resource) {
  const u = new URL(resource);
  const path = u.pathname.replace(/\/+$/, '');
  const root = `${u.origin}/.well-known/oauth-protected-resource`;
  return path ? [`${root}${path}`, root] : [root];
}

/** Authorization-server metadata locations, RFC 8414 (and OIDC discovery as its fallback): path-inserted first, then root. */
function serverMetadataUrls(issuer) {
  const u = new URL(issuer);
  const path = u.pathname.replace(/\/+$/, '');
  if (!path) return [`${u.origin}/.well-known/oauth-authorization-server`, `${u.origin}/.well-known/openid-configuration`];
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    `${u.origin}${path}/.well-known/openid-configuration`,
  ];
}

async function discoverNow(resource) {
  const prm = await firstMetadata(resourceMetadataUrls(resource));
  if (!prm) throw new Error(`no protected-resource metadata found for ${resource}`);
  // Tokens are never requested for a different resource.
  if (typeof prm.resource !== 'string' || strip(prm.resource) !== strip(resource)) {
    throw new Error(`protected-resource metadata is for ${prm.resource}, not ${resource}`);
  }
  const asUrl = Array.isArray(prm.authorization_servers) ? prm.authorization_servers[0] : undefined;
  if (typeof asUrl !== 'string' || !asUrl) throw new Error(`${resource} names no authorization server`);
  checkSecure(asUrl, 'the authorization server');
  const as = await firstMetadata(serverMetadataUrls(asUrl));
  if (!as) throw new Error(`no authorization server metadata found for ${asUrl}`);
  // RFC 8414 3.3: the metadata must name the issuer we asked about, or tokens could go to the wrong server.
  if (typeof as.issuer !== 'string' || strip(as.issuer) !== strip(asUrl)) {
    throw new Error(`authorization server metadata names issuer ${as.issuer}, expected ${asUrl}`);
  }
  if (!Array.isArray(as.code_challenge_methods_supported) || !as.code_challenge_methods_supported.includes('S256')) {
    throw new Error(`${as.issuer} does not advertise PKCE S256`);
  }
  return {
    issuer: as.issuer,
    authorization_endpoint: checkSecure(String(as.authorization_endpoint), 'the authorization endpoint'),
    token_endpoint: checkSecure(String(as.token_endpoint), 'the token endpoint'),
    registration_endpoint: as.registration_endpoint ? checkSecure(String(as.registration_endpoint), 'the registration endpoint') : undefined,
    cimd: as.client_id_metadata_document_supported === true,
    resource: prm.resource,
  };
}

// ---- registration order -----------------------------------------------------------------------

/** A configured pre-registered client for this issuer, or why there is none. */
function preregistered(issuer) {
  const env = process.env.AI_API_EXAMPLES_CLIENT_ID?.trim();
  if (env) return { clientId: env, source: 'AI_API_EXAMPLES_CLIENT_ID' };
  const file = paths().clientConfig;
  const text = readText(file);
  if (text === null) return null;
  let cfg;
  try { cfg = JSON.parse(text); } catch { throw new Error(`${file} is not valid JSON`); }
  if (typeof cfg?.client_id !== 'string' || !cfg.client_id) throw new Error(`${file} needs a client_id`);
  const method = cfg.token_endpoint_auth_method ?? 'none';
  if (method !== 'none') throw new Error(`${file}: token_endpoint_auth_method ${method} is not supported; this is a public client ("none")`);
  if (cfg.issuer && strip(cfg.issuer) !== strip(issuer)) return { skipped: `${file} is for ${cfg.issuer}, not ${issuer}` };
  return { clientId: cfg.client_id, source: file };
}

/**
 * Which client to sign in as, first match wins (ADR 0006): a pre-registered client
 * (AI_API_EXAMPLES_CLIENT_ID or client-config.json), then a Client ID Metadata Document only when identity
 * advertises it and AI_API_EXAMPLES_CLIENT_METADATA_URL is set, otherwise dynamic client registration.
 */
export function chooseRegistration(meta) {
  const pre = preregistered(meta.issuer);
  if (pre && 'clientId' in pre) {
    return { kind: 'preregistered', clientId: pre.clientId, why: `sign-in: using the pre-registered client from ${pre.source}.` };
  }
  const note = pre ? ` (${pre.skipped})` : '';
  const metadataUrl = process.env.AI_API_EXAMPLES_CLIENT_METADATA_URL?.trim();
  if (meta.cimd && metadataUrl) {
    return {
      kind: 'cimd', clientId: metadataUrl,
      why: `sign-in: using a Client ID Metadata Document (${metadataUrl}): ${meta.issuer} advertises it and AI_API_EXAMPLES_CLIENT_METADATA_URL is set${note}.`,
    };
  }
  const reason = meta.cimd
    ? `${meta.issuer} advertises client ID metadata documents, but AI_API_EXAMPLES_CLIENT_METADATA_URL is not set`
    : metadataUrl
      ? `AI_API_EXAMPLES_CLIENT_METADATA_URL is set, but ${meta.issuer} does not advertise client ID metadata documents`
      : `no pre-registered client is configured and ${meta.issuer} does not advertise client ID metadata documents`;
  return { kind: 'dcr', why: `sign-in: using dynamic client registration: ${reason}${note}.` };
}

// ---- client registrations, keyed by issuer ------------------------------------------------------

function readClients() {
  const p = paths().clients;
  const text = readText(p);
  if (text === null) return {};
  try {
    const m = JSON.parse(text);
    if (typeof m === 'object' && m !== null && !Array.isArray(m)) return m;
  } catch { /* fall through */ }
  console.warn(`warning: ${p} is corrupt; treating it as no saved registrations (signing in registers again)`);
  return {};
}

/** Call only under withLock: a read-modify-write of the shared file. */
function saveClient(issuer, info) {
  ensureHome();
  writePrivate(paths().clients, JSON.stringify({ ...readClients(), [issuer]: info }, null, 2));
}

/**
 * The client to sign in as: the saved one when it still matches the choice, else a new one. Nothing is
 * saved here: the saved client is what refresh uses, so it changes only together with the tokens after a
 * successful sign-in.
 */
async function ensureClient(meta, choice, redirect) {
  if (choice.kind !== 'dcr') return { client_id: choice.clientId, kind: choice.kind };
  const saved = readClients()[meta.issuer];
  if (saved?.kind === 'dcr' && saved.client_id) return saved; // logout keeps the registration; reuse it
  if (!meta.registration_endpoint) {
    throw new Error(`${meta.issuer} offers no registration endpoint; configure a pre-registered client (client-config.json or AI_API_EXAMPLES_CLIENT_ID)`);
  }
  // A loopback redirect on this run's port. Identity treats loopback ports as interchangeable (RFC 8252 7.3),
  // so the one registration serves every later port.
  const res = await timedFetch(meta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      client_name: 'AI API Examples',
      application_type: 'native',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.client_id !== 'string') {
    throw new Error(`client registration failed: ${res.status}${body.error ? ` ${body.error}` : ''}${body.error_description ? `: ${body.error_description}` : ''}`);
  }
  return { client_id: body.client_id, kind: 'dcr', redirect_uris: [redirect], registered_at: new Date().toISOString() };
}

// ---- authorization ----------------------------------------------------------------------------

/** The authorization request: PKCE S256, the named scopes exactly, and the MCP endpoint as resource (RFC 8707). */
export function buildAuthorizationUrl(meta, client, verifier, redirect, state) {
  const url = new URL(meta.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', client.client_id);
  url.searchParams.set('redirect_uri', redirect);
  url.searchParams.set('scope', SCOPE);
  url.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('resource', meta.resource);
  return url;
}

/**
 * A one-shot 127.0.0.1 server on an ephemeral port that receives the authorization redirect. It takes only
 * /callback, refuses a callback whose state does not match (and keeps waiting), and reports an error answer
 * with its description.
 */
async function startCallbackServer(state, timeoutMs) {
  let settle;
  const result = new Promise((r) => { settle = r; });
  const page = (res, status, text) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(text);
  };
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (u.pathname !== CALLBACK_PATH) return page(res, 404, 'Not found.');
    // A request without our state is not the answer to our request: refuse it and keep waiting.
    if (u.searchParams.get('state') !== state) return page(res, 400, 'This sign-in link does not match. Start again from the terminal.');
    const error = u.searchParams.get('error');
    if (error) {
      const desc = u.searchParams.get('error_description');
      page(res, 400, 'Sign-in did not complete. Return to the terminal for details.');
      return settle({ error: new Error(`sign-in was refused: ${error}${desc ? `: ${desc}` : ''}`) });
    }
    const code = u.searchParams.get('code');
    if (!code) return page(res, 400, 'The sign-in answer had no code. Start again from the terminal.');
    page(res, 200, 'Signed in. You can close this tab and return to the terminal.');
    settle({ code });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const timer = setTimeout(() => settle({ error: new Error(`sign-in timed out after ${Math.round(timeoutMs / 1000)} s`) }), timeoutMs);
  return {
    redirect: `http://127.0.0.1:${server.address().port}${CALLBACK_PATH}`,
    code: async () => { const r = await result; if (r.error) throw r.error; return r.code; },
    close: () => {
      clearTimeout(timer);
      settle({ error: new Error('sign-in was abandoned') });
      server.close();
      server.closeAllConnections();
    },
  };
}

async function postToken(meta, params) {
  const res = await timedFetch(meta.token_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ ...params, resource: meta.resource }),
  });
  return { res, body: await res.json().catch(() => ({})) };
}

function claims(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); } catch { return {}; }
}
const emailOf = (token) => (typeof claims(token).email === 'string' ? claims(token).email : '');

/**
 * Sign in in the browser. Starts a 127.0.0.1 server on an ephemeral port, chooses the client by the
 * registration order, opens the authorization endpoint (PKCE S256, the named scopes), exchanges the code,
 * saves the client and the tokens keyed by issuer, then says on stderr which registration path was used.
 * Times out after 5 minutes. Fails without a refresh token.
 */
export async function login({ openBrowser, timeoutMs = LOGIN_TIMEOUT_MS } = {}) {
  discovered.delete(mcpUrl()); // sign-in always reads the current metadata
  const meta = await discover();
  const choice = chooseRegistration(meta);
  const verifier = b64url(randomBytes(32));
  const state = b64url(randomBytes(16));
  const cb = await startCallbackServer(state, timeoutMs);
  try {
    const client = await ensureClient(meta, choice, cb.redirect);
    const url = buildAuthorizationUrl(meta, client, verifier, cb.redirect, state);
    process.stderr.write(`Opening the browser to sign in. If it does not open, visit:\n${url}\n`);
    const answer = cb.code();
    answer.catch(() => {}); // observed below; this stops an early rejection being reported as unhandled
    await openBrowser?.(url.toString());
    const code = await answer;

    const { res, body } = await postToken(meta, {
      grant_type: 'authorization_code', code, redirect_uri: cb.redirect, client_id: client.client_id, code_verifier: verifier,
    });
    if (!res.ok) throw new Error(`identity refused the sign-in code: ${res.status}${body.error ? ` ${body.error}` : ''}${body.error_description ? `: ${body.error_description}` : ''}`);
    if (typeof body.access_token !== 'string' || !Number.isFinite(body.expires_in)) throw new Error("identity's token response had no access_token or expires_in");
    if (typeof body.refresh_token !== 'string') throw new Error('identity issued no refresh token (offline_access was not granted)');

    // The client and the tokens it was issued to change together, under the lock, only now.
    await withLock(async () => {
      saveClient(meta.issuer, client);
      saveTokens(meta.issuer, { access_token: body.access_token, refresh_token: body.refresh_token, expires_at: Date.now() + body.expires_in * 1000 });
    });
    process.stderr.write(`${choice.why}\n`);
    return { email: emailOf(body.access_token) };
  } finally {
    cb.close();
  }
}

// ---- token store ------------------------------------------------------------------------------
// tokens.json holds a JSON map: issuer URL -> { access_token, refresh_token, expires_at, refreshObtainedAt }.
// Writes are temp file + rename (0600), so a reader never sees a half-written file.

/** The map, or null (with a warning) when the file is corrupt. */
function readMap() {
  const p = paths().tokens;
  const text = readText(p);
  if (text === null) return {};
  try {
    const m = JSON.parse(text);
    if (typeof m === 'object' && m !== null && !Array.isArray(m)) return m;
  } catch { /* fall through */ }
  console.warn(`warning: ${p} is corrupt; treating it as no saved sign-in (signing in again replaces it)`);
  return null;
}

const isTokens = (t) => typeof t === 'object' && t !== null && typeof t.access_token === 'string'
  && typeof t.refresh_token === 'string' && typeof t.expires_at === 'number' && Number.isFinite(t.expires_at)
  && typeof t.refreshObtainedAt === 'string';

export function readTokens(issuer) {
  const m = readMap();
  if (!m || m[issuer] === undefined) return null;
  if (isTokens(m[issuer])) return m[issuer];
  console.warn(`warning: the saved sign-in for ${issuer} in ${paths().tokens} is incomplete; treating it as no saved sign-in`);
  return null;
}

/** Save tokens for an issuer. refreshObtainedAt is recorded on every save. */
export function saveTokens(issuer, t) {
  ensureHome();
  const m = readMap() ?? {};
  m[issuer] = { ...t, refreshObtainedAt: t.refreshObtainedAt ?? new Date().toISOString() };
  writePrivate(paths().tokens, JSON.stringify(m, null, 2));
}

function clearTokens(issuer) {
  const m = readMap();
  if (m && m[issuer] === undefined) return;
  ensureHome();
  const rest = { ...(m ?? {}) };
  delete rest[issuer];
  writePrivate(paths().tokens, JSON.stringify(rest, null, 2));
}

const tokenIssuers = () => Object.keys(readMap() ?? {});

// ---- the cross-process lock ---------------------------------------------------------------------
// An exclusive lock file created with O_EXCL. It holds {pid, at, id}, so a holder only ever removes its own
// lock. A lock is stale, and is broken, when its holder process no longer exists or it is older than staleMs.
// Breaking is serialised under `${lock}.break`.

const POLL_MS = 5;

function alive(pid) {
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// What a waiter sees at the lock path: one file, its inode, age and holder, read through one fd so they all
// describe the same file. Throws ENOENT if the path is empty.
function inspect(path) {
  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    const text = readFileSync(fd, 'utf8');
    let pid;
    try {
      const p = JSON.parse(text).pid;
      if (Number.isInteger(p) && p > 0) pid = p;
    } catch { /* being written, or not JSON: age decides */ }
    return { ino: st.ino, text, ageMs: Date.now() - st.mtimeMs, pid };
  } finally { closeSync(fd); }
}

const stale = (l, staleMs) => l.ageMs > staleMs || (l.pid !== undefined && !alive(l.pid));

// Break a stale lock. Breakers take turns under an O_EXCL `${lock}.break` file, and the holder of it
// re-checks the file at the path and removes it only if it is the same stale file (inode and content).
// Returns without breaking if another breaker is at work.
function breakStale(lock, staleMs) {
  const brk = `${lock}.break`;
  try {
    closeSync(openSync(brk, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    try { if (Date.now() - statSync(brk).mtimeMs > BREAK_STALE_MS) unlinkSync(brk); } catch { /* gone */ }
    return;
  }
  try {
    let seen;
    try { seen = inspect(lock); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (!stale(seen, staleMs)) return;
    // Move it aside, then make sure what we moved is the file we judged; if not (an old but live holder
    // released and someone took the lock in between), put it back.
    const aside = `${lock}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
    try { renameSync(lock, aside); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    try {
      if (statSync(aside).ino !== seen.ino || readFileSync(aside, 'utf8') !== seen.text) {
        try { linkSync(aside, lock); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
    } finally { try { unlinkSync(aside); } catch { /* already gone */ } }
  } finally { try { unlinkSync(brk); } catch { /* already gone */ } }
}

/** Hold the cross-process refresh lock (refresh.lock in the store) around fn. */
export async function withLock(fn, staleMs = LOCK_STALE_MS) {
  ensureHome(); // the lock's directory must exist before we wait on it
  const lock = paths().lock;
  const id = randomBytes(8).toString('hex');
  let mine = '';
  for (;;) {
    try {
      mine = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), id });
      const fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try { writeSync(fd, mine); } finally { closeSync(fd); }
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (stale(inspect(lock), staleMs)) breakStale(lock, staleMs);
      } catch (e2) { if (e2.code !== 'ENOENT') throw e2; continue; } // released meanwhile: try again
      await sleep(POLL_MS);
    }
  }
  try { return await fn(); } finally {
    // Only remove the lock if it is still ours.
    try { if (readFileSync(lock, 'utf8') === mine) unlinkSync(lock); } catch { /* gone or not ours */ }
  }
}

// ---- sign-out ---------------------------------------------------------------------------------

/**
 * Sign out: delete this issuer's tokens under the lock (so a refresh in flight cannot save new tokens after
 * we delete them) and keep the registration. When the issuer cannot be discovered (no network), clear the
 * tokens of every issuer in the store instead.
 */
export async function logout() {
  let issuer;
  try {
    ({ issuer } = await discover());
  } catch (e) {
    process.stderr.write(`Could not reach WP Engine to find the current sign-in service (${e.message}). Signing out of every saved sign-in.\n`);
    await withLock(async () => { for (const i of tokenIssuers()) clearTokens(i); });
    return;
  }
  await withLock(async () => { clearTokens(issuer); });
}

// ---- freshness --------------------------------------------------------------------------------

function jwtExpMs(token) {
  const exp = claims(token).exp;
  return typeof exp === 'number' ? exp * 1000 : NaN;
}

/** When the server will stop accepting the token: the earlier of expires_at and the JWT's own exp. */
const expiryOf = (t) => Math.min(t.expires_at, jwtExpMs(t.access_token) || Infinity);

/** True when the token expires within the refresh-ahead window (15 s). */
export const needsRefresh = (t, nowMs = Date.now()) => expiryOf(t) - nowMs < REFRESH_AHEAD_MS;

// Errors raised before the request reached identity. Anything later (a reset socket, a timeout) may come
// after identity already rotated the token, and a retry would then be refused.
const PRE_CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** Safe to retry once: a 5xx answer, or a failure to connect at all. */
function isRetryable(e) {
  if (e instanceof TokenHttpError) return e.status >= 500;
  return PRE_CONNECT_CODES.has(e?.code) || PRE_CONNECT_CODES.has(e?.cause?.code);
}

async function retryOnce(attempt, delayMs) {
  try { return await attempt(); } catch (e) { if (!isRetryable(e)) throw e; }
  await sleep(delayMs);
  return attempt();
}

/** POST a refresh grant with the issuer's own client_id. */
function refreshGrant(meta) {
  return async (refreshToken) => {
    const client = readClients()[meta.issuer];
    if (!client?.client_id) throw new SignInRequired(); // tokens without the registration they were issued to
    const { res, body } = await postToken(meta, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: client.client_id });
    if (!res.ok) throw new TokenHttpError(res.status, body.error ?? null, body.error_description ?? null);
    return body;
  };
}

async function refreshLocked(issuer, seen, refresh, opts) {
  return withLock(async () => {
    // Re-read under the lock: another process may have refreshed while we waited.
    const cur = readTokens(issuer);
    if (cur && (!needsRefresh(cur) || (cur.access_token !== seen.access_token && cur.expires_at > Date.now()))) {
      return cur.access_token;
    }
    if (!cur?.refresh_token) throw new SignInRequired(); // e.g. logout ran while we waited
    let r;
    try {
      // invalid_grant is never retried: the refresh token has rotated or expired, and reuse is refused.
      r = await retryOnce(() => refresh(cur.refresh_token), opts.retryDelayMs ?? 1000);
    } catch (e) {
      if (e instanceof TokenHttpError && e.error === 'invalid_grant') throw new SignInRequired();
      throw e;
    }
    if (typeof r?.access_token !== 'string' || !Number.isFinite(r.expires_in)) throw new Error("identity's token response had no access_token or expires_in");
    // The rotated refresh token is saved before the lock is released. Keep the old one only when the response has none.
    saveTokens(issuer, {
      access_token: r.access_token,
      refresh_token: typeof r.refresh_token === 'string' ? r.refresh_token : cur.refresh_token,
      expires_at: Date.now() + r.expires_in * 1000,
    });
    return r.access_token;
  });
}

const flights = new Map();

/**
 * A usable access token for /v1/mcp, refreshed first if it expires within 15 s. Callers in this process
 * share one refresh; other processes wait on the lock and reuse what it saved. Throws SignInRequired when a
 * fresh sign-in is needed.
 */
export async function accessToken(opts = {}) {
  const meta = await discover();
  const issuer = meta.issuer;
  const seen = readTokens(issuer);
  if (seen && !needsRefresh(seen)) return seen.access_token;
  if (!seen?.refresh_token) throw new SignInRequired();
  let flight = flights.get(issuer);
  if (!flight) {
    flight = refreshLocked(issuer, seen, refreshGrant(meta), opts).finally(() => flights.delete(issuer));
    flights.set(issuer, flight);
  }
  return flight;
}
