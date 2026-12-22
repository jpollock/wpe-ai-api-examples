// MCP over fetch for the alt-text CLI (ADR 0006): JSON-RPC to the WP Engine AI API's /v1/mcp (Streamable HTTP),
// with an allowlist of the tools this CLI may call.
//
// Lifted, not imported, from the unpublished wpe-ai-sample repository (wpe-ai-sample, commit ab1fea0):
//   packages/client/mcp.ts (the allowlist, the error mapping, the pacing, the 401 and 429 handling)
// with TypeScript and the MCP SDK removed. The SDK's client and transport are rewritten here over fetch.
// Nothing is imported from the sample, and the sample is frozen.
import { accessToken, mcpUrl } from './signin.mjs';

const CLIENT_INFO = { name: 'ai-api-examples', version: '0.0.0' };
const PROTOCOL_VERSION = '2025-06-18';  // what we ask for; the server's answer is what we use
export const MIN_GAP_MS = 600;          // calls start at least this far apart per process (100 a minute)
export const ABILITY_GAP_MS = 2000;     // run_site_ability starts at least this far apart (ADR 0006 Amendment 1)
const CALL_TIMEOUT_MS = 90_000;         // one tools/call, including a site making its suggestions
const DEFAULT_RETRY_AFTER_S = 10;       // a 429 without a usable Retry-After
export const RATE_LIMITED_DEFAULT_WAIT_S = 60;  // a rate_limited tool error without a retry hint: the platform's window is one minute
const MAX_WAIT_S = 60;                  // no rate-limit wait is longer than this, whatever the server asks for

/** The two abilities this CLI may run (ADR 0006), exactly. */
export const ALLOWED_ABILITIES = ['alt-text-sweep/audit', 'alt-text-sweep/queue-suggestions'];

export class McpToolError extends Error {
  constructor(tool, code, message, connectUrl) {
    super(message);
    this.name = 'McpToolError';
    this.tool = tool;
    this.code = code;
    if (connectUrl) this.connectUrl = connectUrl;
  }
}

// ---- allowlist --------------------------------------------------------------------------------

/** Checked before any request. Anything else throws McpToolError with code tool_not_allowed. */
function checkAllowed(tool, args) {
  const deny = (why) => { throw new McpToolError(tool, 'tool_not_allowed', `${tool} is not allowed: ${why}`); };
  switch (tool) {
    case 'list_accounts':
    case 'list_account_sites':
      return;
    case 'list_site_abilities':
      if (args?.detail !== 'compact') deny('list_site_abilities is allowed only with detail: "compact"');
      return;
    case 'run_site_ability':
      if (!ALLOWED_ABILITIES.includes(args?.ability_name)) deny(`run_site_ability is allowed only for ${ALLOWED_ABILITIES.join(' and ')}`);
      return;
    default:
      deny('it is not on the allowlist (list_accounts, list_account_sites, list_site_abilities, run_site_ability)');
  }
}

// ---- dependencies the tests replace -------------------------------------------------------------

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const real = () => ({
  fetch: (...a) => globalThis.fetch(...a),
  token: () => accessToken(),
  sleep: realSleep,
  now: () => Date.now(),
  minGapMs: MIN_GAP_MS,
  abilityGapMs: ABILITY_GAP_MS,
});
let deps = real();

// One session per process; every caller shares it.
let session; // { id?: string, version: string }
let starting; // the initialize in flight
let nextId = 1;
let lastStart = -Infinity;
let lastAbilityStart = -Infinity;
let tail = Promise.resolve();

/** Tests only: replace fetch, the token source, sleep, the clock or the call spacing. */
export function _configure(overrides) { deps = { ...deps, ...overrides }; }
/** Tests only: forget the session and the pacer, and restore the real dependencies. */
export function _reset() { deps = real(); session = undefined; starting = undefined; nextId = 1; lastStart = -Infinity; lastAbilityStart = -Infinity; tail = Promise.resolve(); }

// ---- transport --------------------------------------------------------------------------------

/** The JSON-RPC message answering `id` from a JSON or an SSE body. */
async function readAnswer(res, id) {
  const type = res.headers.get('content-type') ?? '';
  const text = await res.text();
  const pick = (m) => (Array.isArray(m) ? m.find((x) => x?.id === id) : m?.id === id ? m : undefined);
  if (type.includes('text/event-stream')) {
    // An event is the lines up to a blank line; its data: lines joined are one JSON message.
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
      if (!data) continue;
      try { const m = pick(JSON.parse(data)); if (m) return m; } catch { /* not JSON: keep reading */ }
    }
    throw new McpToolError('http', 'unexpected_response', 'The MCP endpoint answered with a stream that had no answer to the request');
  }
  try {
    const m = pick(JSON.parse(text));
    if (m) return m;
  } catch { /* fall through */ }
  throw new McpToolError('http', 'unexpected_response', 'The MCP endpoint answered with something that is not a JSON-RPC response');
}

async function post(message, { withSession = true, signal } = {}) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${await deps.token()}`,
  };
  if (withSession && session) {
    headers['mcp-protocol-version'] = session.version;
    if (session.id) headers['mcp-session-id'] = session.id;
  }
  try {
    // WP Engine AI: the request leaves here (your sign-in).
    return await deps.fetch(mcpUrl(), { method: 'POST', headers, body: JSON.stringify(message), signal: signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS) });
  } catch (e) {
    const why = e?.cause?.message || e?.cause?.code || e?.message || String(e);
    throw new McpToolError('http', 'unreachable', `could not reach ${new URL(mcpUrl()).host}: ${why}`);
  }
}

const unauthorized = () => new McpToolError('http', 'unauthorized', 'The MCP endpoint refused the sign-in token (HTTP 401). Run: alt-sweep login');

async function initialize() {
  const id = nextId++;
  const res = await post({
    jsonrpc: '2.0', id, method: 'initialize',
    params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO },
  }, { withSession: false });
  if (res.status === 401) { await res.body?.cancel().catch(() => {}); throw unauthorized(); }
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new McpToolError('initialize', 'http_error', `The MCP endpoint answered ${res.status} to initialize`); }
  const answer = await readAnswer(res, id);
  if (answer.error) throw new McpToolError('initialize', 'rpc_error', String(answer.error.message ?? 'initialize failed'));
  const next = {
    id: res.headers.get('mcp-session-id') || undefined,
    // The protocol version the server answers with is the one used from here on.
    version: typeof answer.result?.protocolVersion === 'string' ? answer.result.protocolVersion : PROTOCOL_VERSION,
  };
  session = next;
  const ack = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  await ack.body?.cancel().catch(() => {});
  if (ack.status === 401) throw unauthorized();
}

/** Initialize once per process; callers that arrive during it wait for it. */
function ensureSession() {
  if (session) return Promise.resolve();
  starting ??= initialize().finally(() => { starting = undefined; });
  return starting;
}

/**
 * Space call starts at least minGapMs apart, in arrival order, with a timer and never a busy loop.
 * run_site_ability starts are also at least abilityGapMs apart from each other (ADR 0006, Amendment 1).
 */
function pace(tool) {
  const ability = tool === 'run_site_ability';
  const turn = tail.then(async () => {
    const wait = Math.max(lastStart + deps.minGapMs, ability ? lastAbilityStart + deps.abilityGapMs : -Infinity) - deps.now();
    if (wait > 0) await deps.sleep(wait);
    lastStart = deps.now();
    if (ability) lastAbilityStart = lastStart;
  });
  tail = turn.catch(() => {});
  return turn;
}

/** Parse a tool result into its body; a tool error becomes McpToolError (code, message, connect_url). */
function bodyOf(tool, r) {
  const text = (r?.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
  let body = r?.structuredContent;
  if (body === undefined) { try { body = JSON.parse(text); } catch { body = text; } }
  if (r?.isError) {
    const code = body?.error?.code ?? body?.code ?? 'tool_error';
    const msg = body?.error?.message ?? body?.message ?? (typeof body === 'string' ? body : JSON.stringify(body));
    const err = new McpToolError(tool, String(code), String(msg), body?.error?.connect_url ?? body?.connect_url);
    const hint = Number(body?.error?.retry_after_seconds ?? body?.error?.retry_after ?? body?.retry_after_seconds ?? body?.retry_after);
    if (Number.isFinite(hint) && hint >= 0) err.retryAfterS = hint;
    throw err;
  }
  return body;
}

/** Seconds to wait for a rate limit, never more than MAX_WAIT_S. */
const cappedWaitS = (s) => Math.min(s, MAX_WAIT_S);

/**
 * One tools/call POST. Reconnects once when the server no longer knows the session (404), waits once on a 429,
 * and waits once on a rate_limited tool error from run_site_ability (the platform's ability-run limit).
 */
async function send(tool, args) {
  let reinitialised = false, waited = false;
  for (;;) {
    await ensureSession();
    await pace(tool);
    const id = nextId++;
    const res = await post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: tool, arguments: args } });
    if (res.status === 401) { await res.body?.cancel().catch(() => {}); throw unauthorized(); } // never retried in a loop
    if (res.status === 404 && session?.id && !reinitialised) {
      await res.body?.cancel().catch(() => {});
      reinitialised = true;
      session = undefined;
      continue;
    }
    if (res.status === 429) {
      await res.body?.cancel().catch(() => {});
      const header = res.headers.get('retry-after');
      const s = header !== null && header !== '' && Number.isFinite(Number(header)) && Number(header) >= 0 ? Number(header) : DEFAULT_RETRY_AFTER_S;
      if (waited) throw new McpToolError(tool, 'rate_limited', 'Still rate limited after waiting for Retry-After once.');
      waited = true;
      await deps.sleep(cappedWaitS(s) * 1000);
      continue;
    }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new McpToolError(tool, 'http_error', `The MCP endpoint answered ${res.status}`); }
    const answer = await readAnswer(res, id);
    if (answer.error) throw new McpToolError(tool, 'rpc_error', String(answer.error.message ?? 'JSON-RPC error'));
    try {
      return bodyOf(tool, answer.result);
    } catch (e) {
      if (!(e instanceof McpToolError) || e.code !== 'rate_limited' || tool !== 'run_site_ability' || waited) throw e;
      waited = true;
      await deps.sleep(cappedWaitS(e.retryAfterS ?? RATE_LIMITED_DEFAULT_WAIT_S) * 1000);
    }
  }
}

/**
 * Call one allowlisted MCP tool and return its body. Checked against the allowlist before anything else, so a
 * refused tool never reaches the network or asks for a token. A tool error throws McpToolError with the
 * server's code and its connect_url, if any (as connectUrl). A needed sign-in throws SignInRequired.
 */
export async function call(tool, args = {}) {
  checkAllowed(tool, args);
  return send(tool, args);
}
