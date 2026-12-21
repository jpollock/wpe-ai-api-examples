import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { installShutdown, startServer, stopServer } from '../server.mjs';
import { toHandoff } from '../../cli/brief.mjs'; // tests only: the runtime folders stay separate (ADR 0003)

const API = 'https://api.ai.wpengine.com/v1';
const KEY = 'planted-key-0123456789abcdef';

// A fake WP Engine AI API. It records every call and keeps the documents it is sent.
function fakeApi() {
  const calls = [];
  const docs = [];
  const fetchImpl = async (url, init = {}) => {
    const path = String(url).replace(API, '');
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const reply = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify(data ?? null) });
    if (path === '/kb/collections' && method === 'GET') {
      return reply({ collections: [{ id: 'kb-site', updated_at: '2026-12-01', metadata: { site: { url: 'https://summitderm.example/' } } }] });
    }
    if (path === '/kb/collections' && method === 'POST') return reply({ collection: { id: 'kb-temp' } });
    if (path === '/agents' && method === 'POST') return reply({ id: 'bot-1' });
    if (path === '/kb/collections/kb-temp/documents' && method === 'POST') { docs.push(body); return reply({}); }
    if (path === '/kb/collections/kb-temp/search') return reply({ citations: docs.map((d) => ({ id: d.id })) });
    if (path === '/sessions' && method === 'POST') return reply({ id: 's-1' });
    if (/^\/sessions\/s-1\/events$/.test(path) && method === 'POST') return reply({});
    if (/^\/sessions\/s-1\/events/.test(path)) return reply({ data: [{ type: 'agent.message', content: [{ text: 'We take Medicare.' }] }, { type: 'session.status_idle' }] });
    if (path === '/sessions/s-1' && method === 'GET') return reply({ usage: { credits_nano: 1e9 } });
    if (path === '/chat/completions') return reply({ choices: [{ message: { content: 'TITLE: Medicare\nBODY: We accept Medicare Part B for patch testing.\nIMAGE: x' } }] });
    if (method === 'DELETE') return reply(null);
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { calls, docs, fetchImpl };
}

async function up(extraEnv = {}) {
  process.env.AI_API_KEY = KEY;
  process.env.SITE_URL = 'https://summitderm.example';
  delete process.env.HANDOFF_FILE;
  Object.assign(process.env, extraEnv);
  const fake = fakeApi();
  const server = await startServer({ port: 0, fetchImpl: fake.fetchImpl });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const post = (action, body, headers = {}) => fetch(`${origin}/api/${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, ...headers }, body: JSON.stringify(body),
  });
  return { fake, server, origin, post };
}

test.afterEach(() => { delete process.env.AI_API_KEY; delete process.env.SITE_URL; delete process.env.HANDOFF_FILE; });

test('it listens on 127.0.0.1 only', async () => {
  const { server } = await up();
  try {
    assert.equal(server.address().address, '127.0.0.1');
    assert.notEqual(server.address().address, '0.0.0.0');
  } finally { await stopServer(server); }
});

test('on start it creates the temporary "Owner\'s answers" collection', async () => {
  const { fake, server } = await up();
  try {
    const made = fake.calls.find((c) => c.method === 'POST' && c.path === '/kb/collections');
    assert.ok(made);
    assert.match(made.body.name, /Owner's answers/);
  } finally { await stopServer(server); }
});

test("the owner's answer goes to the temporary collection, never the site's", async () => {
  const { fake, server, post } = await up();
  try {
    const res = await post('teach', { question: 'Do you take Medicare?', title: 'Medicare', body: 'Yes, Part B.' });
    assert.equal(res.status, 200);
    const writes = fake.calls.filter((c) => c.method === 'POST' && /\/documents$/.test(c.path));
    assert.deepEqual(writes.map((w) => w.path), ['/kb/collections/kb-temp/documents']);
    assert.ok(!fake.calls.some((c) => c.path.includes('kb-site') && c.method !== 'GET'));
    assert.match(fake.docs[0].content, /Yes, Part B\./);
  } finally { await stopServer(server); }
});

test('an answer to a question from the agency is recorded in HANDOFF_FILE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  const file = join(dir, 'handoff.json');
  writeFileSync(file, JSON.stringify({ sentAt: 'x', items: [
    { id: 'q-1', site: 'summitderm.example', question: 'Do you take Medicare?', verdict: 'gap', reason: 'r' },
    { id: 'q-2', site: 'cedarvale.example', question: 'Is parking free?', verdict: 'gap', reason: 'r' },
  ] }));
  const { server, origin, post } = await up({ HANDOFF_FILE: file });
  try {
    const open = await (await fetch(`${origin}/api/open`)).json();
    assert.deepEqual(open.items, [{ id: 'q-1', question: 'Do you take Medicare?' }]); // only this site's
    await post('teach', { question: 'Do you take Medicare?', title: 'Medicare', body: 'Yes, Part B.', questionId: 'q-1' });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.items[0].answer.body, 'Yes, Part B.');
    assert.equal(saved.items[1].answer, undefined);
    assert.deepEqual((await (await fetch(`${origin}/api/open`)).json()).items, []);
  } finally { await stopServer(server); rmSync(dir, { recursive: true, force: true }); }
});

test('the bot answers from the site and the temporary collection', async () => {
  const { fake, server, post } = await up();
  try {
    const agent = fake.calls.find((c) => c.method === 'POST' && c.path === '/agents');
    assert.deepEqual(agent.body.tools.map((t) => t.collection_id).sort(), ['kb-site', 'kb-temp']);
    const out = await (await post('ask', { question: 'Medicare?' })).json();
    assert.deepEqual(out, { answer: 'We take Medicare.', known: true });
  } finally { await stopServer(server); }
});

test('a request from another origin cannot spend credits', async () => {
  const { fake, server, post } = await up();
  try {
    const before = fake.calls.length;
    const res = await post('ask', { question: 'x' }, { Origin: 'http://other.example' });
    assert.equal(res.status, 403);
    assert.equal(fake.calls.length, before);
  } finally { await stopServer(server); }
});

test('the page serves, and its confirmation never says the site changed', async () => {
  const { server, origin } = await up();
  try {
    const html = await (await fetch(origin)).text();
    assert.match(html, /Teach your website/);
    const js = await (await fetch(`${origin}/app.js`)).text();
    assert.match(js, /Saved\. The bot will use this answer\./);
    assert.doesNotMatch(js + html, /published|knowledge base|your site knows/i);
  } finally { await stopServer(server); }
});

test('stopping deletes the temporary collection and the bot', async () => {
  const { fake, server } = await up();
  await stopServer(server);
  const deletes = fake.calls.filter((c) => c.method === 'DELETE').map((c) => c.path).sort();
  assert.deepEqual(deletes, ['/agents/bot-1', '/kb/collections/kb-temp']);
  assert.ok(!fake.calls.some((c) => c.method === 'DELETE' && c.path.includes('kb-site')));
});

test('a failed listen deletes the temporary collection and bot, and the error propagates', async () => {
  const first = await up();
  try {
    const { port } = first.server.address();
    const second = fakeApi();
    await assert.rejects(startServer({ port, fetchImpl: second.fetchImpl }), (e) => e.code === 'EADDRINUSE');
    const deletes = second.calls.filter((c) => c.method === 'DELETE').map((c) => c.path).sort();
    assert.deepEqual(deletes, ['/agents/bot-1', '/kb/collections/kb-temp']);
  } finally { await stopServer(first.server); }
});

test('a failed delete on stop is named, not swallowed', async () => {
  process.env.AI_API_KEY = KEY;
  process.env.SITE_URL = 'https://summitderm.example';
  const fake = fakeApi();
  const server = await startServer({ port: 0, fetchImpl: async (url, init = {}) => {
    if ((init.method ?? 'GET') === 'DELETE' && String(url).endsWith('/kb/collections/kb-temp')) return { ok: false, status: 500, text: async () => 'nope' };
    return fake.fetchImpl(url, init);
  } });
  const warnings = [];
  const warn = console.warn; console.warn = (m) => warnings.push(m);
  try { await stopServer(server); } finally { console.warn = warn; }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /collection kb-temp/);
});

test("the CLI's handoff file round-trips through the server", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-'));
  const file = join(dir, 'handoff-2026-12.json');
  const found = [
    { site: 'summitderm.example', question: 'Do you take Medicare?', verdict: 'gap', reason: 'Not covered.', page: { title: 'Medicare', outline: ['a'] } },
    { site: 'summitderm.example', question: 'Is parking free?', verdict: 'answered', reason: 'Yes.' },
    { site: 'cedarvale.example', question: 'Do you sell gift cards?', verdict: 'gap', reason: 'Not covered.' },
  ];
  const handoff = toHandoff(found);
  writeFileSync(file, JSON.stringify(handoff, null, 2));
  const { server, origin, post } = await up({ HANDOFF_FILE: file });
  try {
    const open = (await (await fetch(`${origin}/api/open`)).json()).items;
    assert.deepEqual(open, [{ id: handoff.items[0].id, question: 'Do you take Medicare?' }]);
    await post('teach', { question: open[0].question, title: 'Medicare', body: 'Yes, Part B.', questionId: open[0].id });
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.items[0].answer.body, 'Yes, Part B.');
    assert.equal(saved.items[0].suggestedPage.title, 'Medicare');
    assert.equal(saved.items[1].answer, undefined);
    assert.deepEqual((await (await fetch(`${origin}/api/open`)).json()).items, []);
  } finally { await stopServer(server); rmSync(dir, { recursive: true, force: true }); }
});

test('a bad Host header is rejected like a bad Origin', async () => {
  const { server, origin } = await up();
  try {
    const { request } = await import('node:http');
    const status = await new Promise((resolve, reject) => {
      const req = request(origin + '/', { headers: { Host: 'other.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
      req.on('error', reject); req.end();
    });
    assert.equal(status, 403);
  } finally { await stopServer(server); }
});

test('an unknown or inherited action name is a 404', async () => {
  const { fake, server, post } = await up();
  try {
    const before = fake.calls.length;
    assert.equal((await post('nope', {})).status, 404);
    assert.equal((await post('constructor', {})).status, 404);
    assert.equal((await post('toString', {})).status, 404);
    assert.equal(fake.calls.length, before);
  } finally { await stopServer(server); }
});

// ---- Review Focus 3: a missing key, a refused key and a site with no knowledge base ----

test('a missing key says what to do, and creates nothing', async () => {
  const fake = fakeApi();
  delete process.env.AI_API_KEY;
  process.env.SITE_URL = 'https://summitderm.example';
  await assert.rejects(startServer({ port: 0, fetchImpl: fake.fetchImpl }), /Set AI_API_KEY in \.env/);
  assert.equal(fake.calls.length, 0);
});

test('a refused key (401 or 403) names the fix and never shows the key', async () => {
  for (const status of [401, 403]) {
    process.env.AI_API_KEY = KEY;
    process.env.SITE_URL = 'https://summitderm.example';
    const fetchImpl = async () => ({ ok: false, status, text: async () => `{"error":"bad key ${KEY}"}` });
    await assert.rejects(startServer({ port: 0, fetchImpl }), (error) => {
      assert.equal(error.message, 'The API key was refused. Check AI_API_KEY in .env (it needs Full access).');
      assert.ok(!error.message.includes(KEY));
      return true;
    });
  }
});

test('a site with no knowledge base is a plain message, and nothing is created', async () => {
  const fake = fakeApi();
  process.env.AI_API_KEY = KEY;
  process.env.SITE_URL = 'https://nothere.example';
  await assert.rejects(startServer({ port: 0, fetchImpl: fake.fetchImpl }), /No knowledge base found for https:\/\/nothere\.example/);
  assert.ok(!fake.calls.some((c) => c.method === 'POST'));
});

test('when other knowledge bases match the site, the page says which one it uses', async () => {
  const fake = fakeApi();
  const wrapped = async (url, init = {}) => {
    if (String(url).endsWith('/kb/collections') && (init.method ?? 'GET') === 'GET') {
      const old = (id) => ({ id, updated_at: '2026-01-01', metadata: { site: { url: 'https://summitderm.example/' } } });
      return { ok: true, status: 200, text: async () => JSON.stringify({ collections: [old('old-1'), { id: 'kb-site', updated_at: '2026-12-01', metadata: { site: { url: 'https://summitderm.example/' } } }, old('old-2')] }) };
    }
    return fake.fetchImpl(url, init);
  };
  process.env.AI_API_KEY = KEY;
  process.env.SITE_URL = 'https://summitderm.example';
  const lines = [];
  const log = console.log; console.log = (...a) => lines.push(a.join(' '));
  let server;
  try { server = await startServer({ port: 0, fetchImpl: wrapped }); } finally { console.log = log; }
  try {
    assert.ok(lines.includes('Note: 2 other knowledge bases match this URL. Using the most recently updated one (id kb-site).'));
  } finally { await stopServer(server); }
});

test('with one matching knowledge base there is no note', async () => {
  const lines = [];
  const log = console.log; console.log = (...a) => lines.push(a.join(' '));
  let up_;
  try { up_ = await up(); } finally { console.log = log; }
  try { assert.ok(!lines.some((l) => l.startsWith('Note:'))); } finally { await stopServer(up_.server); }
});

// ---- cleanup when the process is told to stop ----

test('Ctrl+C, a kill and a closed terminal all clean up once, then exit', async () => {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    const { fake, server } = await up();
    const proc = new EventEmitter();
    const exits = [];
    const handle = installShutdown(server, { proc, exit: (c) => exits.push(c) });
    assert.equal(proc.listenerCount(signal), 1, `${signal} has a handler`);
    const quiet = console.log; console.log = () => {};
    try {
      await handle(signal);
      await handle(signal); // a second signal exits at once, with no second cleanup
    } finally { console.log = quiet; }
    assert.deepEqual(exits, [0, 0]);
    assert.equal(fake.calls.filter((c) => c.method === 'DELETE' && c.path === '/kb/collections/kb-temp').length, 1);
    assert.equal(fake.calls.filter((c) => c.method === 'DELETE' && c.path === '/agents/bot-1').length, 1);
  }
});

test('the shutdown still exits when a delete fails, and names what is left behind', async () => {
  process.env.AI_API_KEY = KEY;
  process.env.SITE_URL = 'https://summitderm.example';
  const fake = fakeApi();
  const failing = async (url, init = {}) => ((init.method ?? 'GET') === 'DELETE' && String(url).includes('/agents/')
    ? { ok: false, status: 500, text: async () => 'boom' } : fake.fetchImpl(url, init));
  const server = await startServer({ port: 0, fetchImpl: failing });
  const exits = [];
  const handle = installShutdown(server, { proc: new EventEmitter(), exit: (c) => exits.push(c) });
  const lines = [];
  const warn = console.warn; const log = console.log;
  console.warn = (...a) => lines.push(a.join(' ')); console.log = () => {};
  try { await handle(); } finally { console.warn = warn; console.log = log; }
  assert.deepEqual(exits, [0]);
  assert.ok(lines.some((l) => /Could not delete the temporary bot bot-1/.test(l)));
  assert.ok(fake.calls.some((c) => c.method === 'DELETE' && c.path === '/kb/collections/kb-temp'));
});
