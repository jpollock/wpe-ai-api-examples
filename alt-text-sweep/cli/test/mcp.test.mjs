// MCP transport and allowlist tests (ADR 0006). A fake fetch stands in for the platform; nothing reaches the network.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { ABILITY_GAP_MS, McpToolError, MIN_GAP_MS, RATE_LIMITED_DEFAULT_WAIT_S, _configure, _reset, call } from '../mcp.mjs';
import { SignInRequired } from '../signin.mjs';

/** A fake /v1/mcp. `handlers` can change how tools/call is answered; every request is recorded. */
function fakeMcp({ sse = false, version = '2025-06-18', sessionId = 'sess-1', onCall } = {}) {
  const f = { requests: [], tokenCalls: 0, calls: 0, now: 0, sleeps: [] };
  const rpc = (id, result) => JSON.stringify({ jsonrpc: '2.0', id, result });
  f.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    f.requests.push({ url, headers: init.headers, body });
    if (body.method === 'initialize') {
      return new Response(rpc(body.id, { protocolVersion: version, capabilities: {}, serverInfo: { name: 'fake' } }), {
        headers: { 'content-type': 'application/json', 'mcp-session-id': sessionId },
      });
    }
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    f.calls++;
    const custom = onCall?.(body, f);
    if (custom) return custom;
    const result = { content: [{ type: 'text', text: JSON.stringify({ total_images: 9, missing_alt: 3, examples: [] }) }] };
    if (sse) {
      return new Response(`event: ping\ndata: {"jsonrpc":"2.0","method":"ping"}\n\nevent: message\ndata: ${rpc(body.id, result)}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(rpc(body.id, result), { headers: { 'content-type': 'application/json' } });
  };
  return f;
}

let f;
beforeEach(() => { _reset(); });
afterEach(() => { _reset(); });
function install(fake, extra = {}) {
  f = fake;
  _configure({
    fetch: fake.fetch,
    token: async () => { fake.tokenCalls++; return 'test-token'; },
    // The clock moves when the wait ends, as a real one would, so a call sent just before the wait is stamped before it.
    sleep: async (ms) => { fake.sleeps.push(ms); await new Promise((r) => setTimeout(r, 1)); fake.now += ms; },
    now: () => fake.now,
    ...extra,
  });
}
const audit = (site = 'site_a') => ({ site_id: site, ability_name: 'alt-text-sweep/audit', input: { limit: 1 } });

// ---- the allowlist ----

test('run_site_ability with wp-engine-ai/replace-content throws tool_not_allowed before any request', async () => {
  install(fakeMcp());
  const err = await call('run_site_ability', { site_id: 's', ability_name: 'wp-engine-ai/replace-content', input: {} }).then(() => null, (e) => e);
  assert.ok(err instanceof McpToolError);
  assert.equal(err.code, 'tool_not_allowed');
  assert.equal(f.requests.length, 0);
  assert.equal(f.tokenCalls, 0, 'a refused tool does not even ask for a token');
});

test('alt-text-sweep/audit and alt-text-sweep/queue-suggestions are allowed', async () => {
  install(fakeMcp());
  assert.deepEqual(await call('run_site_ability', audit()), { total_images: 9, missing_alt: 3, examples: [] });
  await call('run_site_ability', { site_id: 's', ability_name: 'alt-text-sweep/queue-suggestions', input: { limit: 5, dry_run: false } });
  assert.equal(f.calls, 2);
});

test('similar ability names are not allowed: the match is exact', async () => {
  install(fakeMcp());
  for (const name of ['alt-text-sweep/audit2', 'alt-text-sweep/', 'Alt-Text-Sweep/audit', 'alt-text-sweep/audit ', 'x/alt-text-sweep/audit', undefined]) {
    const err = await call('run_site_ability', { site_id: 's', ability_name: name }).then(() => null, (e) => e);
    assert.equal(err?.code, 'tool_not_allowed', String(name));
  }
  assert.equal(f.requests.length, 0);
});

test('only the listing tools and the two abilities are allowed; everything else is refused', async () => {
  install(fakeMcp());
  for (const tool of ['wpe_delete_site', 'search_abilities', 'environment_bash', 'get_site_knowledge_base', 'fetch_knowledge_base_document', 'wpe_list_sites', '']) {
    const err = await call(tool, {}).then(() => null, (e) => e);
    assert.equal(err?.code, 'tool_not_allowed', tool);
  }
  assert.equal(f.requests.length, 0);
});

test('list_site_abilities is allowed only with detail "compact"', async () => {
  install(fakeMcp());
  for (const args of [{ site_id: 's' }, { site_id: 's', detail: 'full' }]) {
    assert.equal((await call('list_site_abilities', args).then(() => null, (e) => e))?.code, 'tool_not_allowed');
  }
  assert.equal(f.requests.length, 0);
  await call('list_site_abilities', { site_id: 's', detail: 'compact' });
  await call('list_accounts', {});
  await call('list_account_sites', { account_id: 'a', limit: 100, offset: 0 });
  assert.equal(f.calls, 3);
});

// ---- the transport ----

test('initialize, then initialized, then tools/call; the session and protocol version ride on later requests', async () => {
  install(fakeMcp({ version: '2025-03-26' }));
  await call('run_site_ability', audit());
  assert.deepEqual(f.requests.map((r) => r.body.method), ['initialize', 'notifications/initialized', 'tools/call']);
  const [init, ack, tool] = f.requests;
  assert.equal(init.headers['mcp-session-id'], undefined);
  assert.equal(init.headers['mcp-protocol-version'], undefined);
  for (const r of [ack, tool]) {
    assert.equal(r.headers['mcp-session-id'], 'sess-1');
    assert.equal(r.headers['mcp-protocol-version'], '2025-03-26', 'the version the server answered with');
  }
  assert.equal(tool.headers.authorization, 'Bearer test-token');
  assert.match(tool.headers.accept, /application\/json/);
  assert.match(tool.headers.accept, /text\/event-stream/);
  assert.deepEqual(tool.body.params, { name: 'run_site_ability', arguments: audit() });
  assert.equal(tool.url, 'https://api.ai.wpengine.com/v1/mcp');
});

test('initialize happens once per process, even for calls that start together', async () => {
  install(fakeMcp(), { minGapMs: 0 });
  await Promise.all([call('list_accounts', {}), call('list_accounts', {}), call('list_accounts', {})]);
  await call('list_accounts', {});
  assert.equal(f.requests.filter((r) => r.body.method === 'initialize').length, 1);
  assert.equal(f.requests.filter((r) => r.body.method === 'notifications/initialized').length, 1);
});

test('a server-sent-events answer is read, skipping events that are not the answer', async () => {
  install(fakeMcp({ sse: true }));
  assert.equal((await call('run_site_ability', audit())).missing_alt, 3);
});

test('structuredContent is preferred over the text block', async () => {
  install(fakeMcp({ onCall: (b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { structuredContent: { missing_alt: 7 }, content: [{ type: 'text', text: '{"missing_alt":1}' }] } }), { headers: { 'content-type': 'application/json' } }) }));
  assert.equal((await call('run_site_ability', audit())).missing_alt, 7);
});

test('a tool error becomes McpToolError with the server code and the connect link', async () => {
  install(fakeMcp({ onCall: (b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'not_personally_connected', message: 'Connect your account', connect_url: 'https://site-a.example/wp-admin/connect' } }) }] } }), { headers: { 'content-type': 'application/json' } }) }));
  const err = await call('list_site_abilities', { site_id: 's', detail: 'compact' }).then(() => null, (e) => e);
  assert.ok(err instanceof McpToolError);
  assert.equal(err.code, 'not_personally_connected');
  assert.equal(err.connectUrl, 'https://site-a.example/wp-admin/connect');
  assert.equal(err.message, 'Connect your account');
});

test('a plain-text tool error keeps its text and gets a generic code', async () => {
  install(fakeMcp({ onCall: (b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result: { isError: true, content: [{ type: 'text', text: 'boom' }] } }), { headers: { 'content-type': 'application/json' } }) }));
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(err.code, 'tool_error');
  assert.equal(err.message, 'boom');
});

test('HTTP 401 is a refused sign-in with the fix, and is not retried', async () => {
  install(fakeMcp({ onCall: () => new Response('no', { status: 401 }) }));
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(err.code, 'unauthorized');
  assert.match(err.message, /alt-sweep login/);
  assert.equal(f.calls, 1);
});

test('HTTP 404 (the server forgot the session) initialises again once and repeats the call', async () => {
  let first = true;
  install(fakeMcp({ onCall: (b) => { if (first) { first = false; return new Response('gone', { status: 404 }); } } }));
  assert.equal((await call('run_site_ability', audit())).missing_alt, 3);
  assert.equal(f.requests.filter((r) => r.body.method === 'initialize').length, 2);
  assert.equal(f.calls, 2);
});

test('a 404 that keeps coming is not retried more than once', async () => {
  install(fakeMcp({ onCall: () => new Response('gone', { status: 404 }) }));
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(err.code, 'http_error');
  assert.equal(f.calls, 2);
});

test('HTTP 429 waits for Retry-After once, then the call goes through', async () => {
  let n = 0;
  install(fakeMcp({ onCall: () => (n++ === 0 ? new Response('slow', { status: 429, headers: { 'retry-after': '7' } }) : undefined) }), { minGapMs: 0 });
  assert.equal((await call('list_accounts', {})).missing_alt, 3);
  assert.deepEqual(f.sleeps, [7000]);
  assert.equal(f.calls, 2);
});

test('HTTP 429 twice fails that call', async () => {
  install(fakeMcp({ onCall: () => new Response('slow', { status: 429, headers: { 'retry-after': '1' } }) }), { minGapMs: 0 });
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(err.code, 'rate_limited');
  assert.equal(f.calls, 2);
  assert.deepEqual(f.sleeps, [1000]);
});

test('calls start at least 600 ms apart', async () => {
  const starts = [];
  install(fakeMcp({ onCall: (b, fake) => { starts.push(fake.now); } }));
  await call('list_accounts', {});
  await call('list_accounts', {});
  await call('list_accounts', {});
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 600);
  assert.ok(starts[2] - starts[1] >= 600);
});

test('concurrent calls are spaced too', async () => {
  const starts = [];
  install(fakeMcp({ onCall: (b, fake) => { starts.push(fake.now); } }));
  await Promise.all([call('list_accounts', {}), call('list_accounts', {}), call('list_accounts', {})]);
  assert.ok(starts[1] - starts[0] >= 600 && starts[2] - starts[1] >= 600);
});

test('a needed sign-in surfaces from the token source and no request is sent', async () => {
  install(fakeMcp(), { token: async () => { throw new SignInRequired(); } });
  await assert.rejects(call('list_accounts', {}), SignInRequired);
  assert.equal(f.requests.length, 0);
});

test('a connection that fails is reported with the host, not a stack', async () => {
  install(fakeMcp(), { fetch: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } }); } });
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(err.code, 'unreachable');
  assert.match(err.message, /api\.ai\.wpengine\.com/);
});

test('the token never appears in an error message', async () => {
  install(fakeMcp({ onCall: () => new Response('nope', { status: 500 }) }));
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(String(err.message).includes('test-token'), false);
});

// ---- ADR 0006, Amendment 1: ability runs and the platform's rate limit ----

const run = (site = 'site_a') => ['run_site_ability', audit(site)];
const rateLimited = (extra = {}) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'rate_limited', message: 'ability execution rate limit exceeded', ...extra } }) }] });
const toolResult = (result) => (b) => new Response(JSON.stringify({ jsonrpc: '2.0', id: b.id, result }), { headers: { 'content-type': 'application/json' } });

test('run_site_ability calls start at least 2,000 ms apart, and the constants are exported', async () => {
  const starts = [];
  install(fakeMcp({ onCall: (b, fake) => { starts.push(fake.now); } }));
  await call(...run());
  await call(...run('site_b'));
  await call(...run('site_c'));
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 2000);
  assert.ok(starts[2] - starts[1] >= 2000);
  assert.equal(ABILITY_GAP_MS, 2000);
  assert.equal(MIN_GAP_MS, 600);
});

test('concurrent run_site_ability calls are spaced 2,000 ms apart too', async () => {
  const starts = [];
  install(fakeMcp({ onCall: (b, fake) => { starts.push(fake.now); } }));
  await Promise.all([call(...run('a')), call(...run('b')), call(...run('c'))]);
  assert.ok(starts[1] - starts[0] >= 2000 && starts[2] - starts[1] >= 2000);
});

test('a tool other than run_site_ability is still spaced 600 ms apart', async () => {
  const starts = [];
  install(fakeMcp({ onCall: (b, fake) => { starts.push(fake.now); } }), { abilityGapMs: 2000 });
  await call('list_accounts', {});
  await call('list_accounts', {});
  await call('list_account_sites', { account_id: 'a' });
  assert.ok(starts[1] - starts[0] >= 600 && starts[1] - starts[0] < 2000);
  assert.ok(starts[2] - starts[1] >= 600 && starts[2] - starts[1] < 2000);
});

test('a rate_limited tool error waits, then the call is repeated once and succeeds', async () => {
  let n = 0;
  install(fakeMcp({ onCall: (b) => (n++ === 0 ? toolResult(rateLimited())(b) : undefined) }), { minGapMs: 0, abilityGapMs: 0 });
  assert.equal((await call(...run())).missing_alt, 3);
  assert.equal(f.calls, 2);
  assert.deepEqual(f.sleeps, [RATE_LIMITED_DEFAULT_WAIT_S * 1000]);
});

test('a rate_limited error with a retry hint waits for the hint', async () => {
  let n = 0;
  install(fakeMcp({ onCall: (b) => (n++ === 0 ? toolResult(rateLimited({ retry_after_seconds: 12 }))(b) : undefined) }), { minGapMs: 0, abilityGapMs: 0 });
  await call(...run());
  assert.deepEqual(f.sleeps, [12000]);
});

test('an oversized retry hint on rate_limited is capped at 60 s', async () => {
  let n = 0;
  install(fakeMcp({ onCall: (b) => (n++ === 0 ? toolResult(rateLimited({ retry_after_seconds: 3600 }))(b) : undefined) }), { minGapMs: 0, abilityGapMs: 0 });
  await call(...run());
  assert.deepEqual(f.sleeps, [60000]);
});

test('rate_limited twice fails that call with code rate_limited, and the next call still works', async () => {
  let n = 0;
  install(fakeMcp({ onCall: (b) => (n++ < 2 ? toolResult(rateLimited())(b) : undefined) }), { minGapMs: 0, abilityGapMs: 0 });
  const err = await call(...run('site_a')).then(() => null, (e) => e);
  assert.ok(err instanceof McpToolError);
  assert.equal(err.code, 'rate_limited');
  assert.equal(f.calls, 2);
  assert.equal((await call(...run('site_b'))).missing_alt, 3);
  assert.equal(f.calls, 3);
});

test('a rate_limited error from another tool is not retried', async () => {
  install(fakeMcp({ onCall: toolResult(rateLimited()) }), { minGapMs: 0, abilityGapMs: 0 });
  const err = await call('list_accounts', {}).then(() => null, (e) => e);
  assert.equal(err.code, 'rate_limited');
  assert.equal(f.calls, 1);
  assert.deepEqual(f.sleeps, []);
});

test('an oversized HTTP 429 Retry-After is capped at 60 s', async () => {
  let n = 0;
  install(fakeMcp({ onCall: () => (n++ === 0 ? new Response('slow', { status: 429, headers: { 'retry-after': '86400' } }) : undefined) }), { minGapMs: 0, abilityGapMs: 0 });
  await call(...run());
  assert.deepEqual(f.sleeps, [60000]);
});
