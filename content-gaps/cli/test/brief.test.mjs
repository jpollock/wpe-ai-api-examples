import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBrief, toHandoff, mergeHandoff, UNCHECKED } from '../brief.mjs';
import { interruptHandler, liveBots, main, otherMatchesNote, removeBot } from '../content-gaps.mjs';

const SCRIPT = fileURLToPath(new URL('../content-gaps.mjs', import.meta.url));
const page = { title: 'Gift cards', outline: ['Where to buy', 'How to redeem'] };
const items = [
  { site: 'summitderm.example', question: 'How long is recovery?', verdict: 'partial', reason: 'No timeline.' },
  { site: 'summitderm.example', question: 'Do you sell gift cards?', verdict: 'gap', reason: 'Not covered.', page },
  { site: 'summitderm.example', question: 'Do you take walk-ins?', verdict: 'answered', reason: 'Yes.' },
  { site: 'cedarvale.example', question: 'Is parking free?', verdict: 'answered', reason: 'Yes.' },
];

test('buildBrief puts "Not covered" before "Partly covered"', () => {
  const md = buildBrief(items, '2026-12');
  assert.match(md, /December 2026/);
  assert.ok(md.indexOf('Not covered') > -1 && md.indexOf('Not covered') < md.indexOf('Partly covered'));
  assert.match(md, /\*\*Page to write:\*\* Gift cards/);
  assert.match(md, /- Where to buy/);
  assert.match(md, /cedarvale\.example[\s\S]*Every question was answered/);
});

test("buildBrief counts questions it couldn't check separately", () => {
  const md = buildBrief([...items, { site: 'cedarvale.example', question: 'x?', verdict: 'partial', reason: UNCHECKED }], '2026-12');
  assert.match(md, /1 couldn't be checked/);
  assert.doesNotMatch(md, /### x\?/);
  assert.doesNotMatch(md, /####? x\?/);
});

test('a site with no checked questions is not reported as fully answered', () => {
  const md = buildBrief([{ site: 'cedarvale.example', question: 'x?', verdict: 'partial', reason: UNCHECKED }], '2026-12');
  assert.doesNotMatch(md, /Every question was answered/);
});

test('toHandoff holds only gap items, with a stable id', () => {
  const out = toHandoff(items, new Date('2026-12-01T00:00:00Z'));
  assert.equal(out.sentAt, '2026-12-01T00:00:00.000Z');
  assert.equal(out.items.length, 1);
  const [one] = out.items;
  assert.equal(one.question, 'Do you sell gift cards?');
  assert.equal(one.site, 'summitderm.example');
  assert.equal(one.verdict, 'gap');
  assert.deepEqual(one.suggestedPage, page);
  assert.match(one.id, /^q-[0-9a-f]{10}$/);
  assert.equal(toHandoff(items).items[0].id, one.id);
});

test('mergeHandoff keeps questions the owner already answered', () => {
  const next = toHandoff(items);
  const before = { items: [{ ...next.items[0], answer: { title: 'Gift cards', body: 'Yes.', answeredAt: 'then' } }] };
  const merged = mergeHandoff(before, toHandoff(items));
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].answer.body, 'Yes.');
});

test('--month 2026-13 exits 1 with a plain message', () => {
  const run = spawnSync(process.execPath, [SCRIPT, '--month', '2026-13'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Use --month YYYY-MM, e\.g\. 2026-12\./);
});

test('a missing --month gets the same message', () => {
  const run = spawnSync(process.execPath, [SCRIPT], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Use --month YYYY-MM, e\.g\. 2026-12\./);
});

// ---- a whole run against a stubbed API ----
const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; delete process.env.AI_API_KEY; });

test('a run covers every site the key can see, writes both files and cleans up', async () => {
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const dir = mkdtempSync(join(tmpdir(), 'gaps-'));
  const qfile = join(dir, 'q.json');
  writeFileSync(qfile, JSON.stringify(['Do you sell gift cards?', 'Do you take walk-ins?']));
  const calls = [];
  let n = 0;
  const lastQuestion = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const method = init.method ?? 'GET';
    calls.push(`${method} ${path.split('?')[0]}`);
    const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body ?? null) });
    if (path === '/kb/collections') {
      return reply({ collections: [
        { id: 'old', updated_at: '2026-01-01', metadata: { site: { url: 'https://summitderm.example/' } } },
        { id: 'kb-summit', updated_at: '2026-12-01', metadata: { site: { url: 'https://summitderm.example/' } } },
        { id: 'kb-cedar', updated_at: '2026-11-01', metadata: { site: { url: 'https://cedarvale.example/' } } },
        { id: 'nosite', updated_at: '2026-11-01', metadata: {} },
      ] });
    }
    if (path === '/agents' && method === 'POST') return reply({ id: `bot-${++n}` });
    if (path === '/sessions' && method === 'POST') return reply({ id: `s-${++n}` });
    if (/^\/sessions\/[^/]+\/events$/.test(path) && method === 'POST') {
      lastQuestion.set(path.split('/')[2], JSON.parse(init.body).events[0].content[0].text);
      return reply({ data: [{ id: 'u1', type: 'user.message' }] });
    }
    if (/^\/sessions\/[^/]+\/events/.test(path)) {
      return reply({ data: [{ type: 'agent.message', content: [{ text: 'Answer.' }] }, { type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] }] });
    }
    if (/^\/sessions\/[^/]+$/.test(path) && method === 'GET') return reply({ usage: { credits_nano: 1e9 } });
    if (path === '/chat/completions') {
      const text = JSON.parse(init.body).messages[1].content;
      const gap = /gift cards/.test(text);
      return reply({ choices: [{ message: { content: JSON.stringify(gap
        ? { verdict: 'gap', reason: 'Not covered.', suggested_page: { title: 'Gift cards', outline: ['Where to buy'] } }
        : { verdict: 'answered', reason: 'Yes.' }) } }] });
    }
    if (method === 'DELETE') return reply(null);
    throw new Error(`unexpected ${method} ${path}`);
  };
  const quiet = console.log; const lines = []; console.log = (...a) => lines.push(a.join(' '));
  try {
    await main(['--month', '2026-12', '--questions', qfile], { cwd: dir, pollMs: 1 });
  } finally { console.log = quiet; }
  try {
    const md = readFileSync(join(dir, 'gaps-2026-12.md'), 'utf8');
    assert.match(md, /summitderm\.example/);
    assert.match(md, /cedarvale\.example/);
    assert.match(md, /Do you sell gift cards\?/);
    const handoff = JSON.parse(readFileSync(join(dir, 'handoff-2026-12.json'), 'utf8'));
    assert.equal(handoff.items.length, 2); // one gap per site
    assert.ok(handoff.items.every((i) => i.verdict === 'gap'));
    assert.equal(calls.filter((c) => c === 'POST /agents').length, 2);
    assert.equal(calls.filter((c) => c.startsWith('DELETE /agents')).length, 2);
    assert.equal(calls.filter((c) => c === 'POST /sessions').length, 4);
    assert.equal(calls.filter((c) => c.startsWith('DELETE /sessions')).length, 4);
    assert.ok(lines.includes('summitderm.example: Note: 1 other knowledge base matches this URL. Using the most recently updated one (id kb-summit).'));
    assert.ok(!lines.some((l) => l.startsWith('cedarvale.example: Note')));
    assert.ok(lines.some((l) => /vary between runs/.test(l) && /estimate/.test(l)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.ok(!existsSync(dir));
});

// ---- Review Focus 3: a missing key and a refused key ----

const REFUSED = 'The API key was refused. Check AI_API_KEY in .env (it needs Full access).';

async function quietly(run) {
  const log = console.log; const error = console.error;
  console.log = () => {}; console.error = () => {};
  try { return await run(); } finally { console.log = log; console.error = error; }
}

async function questionsFile() {
  const dir = mkdtempSync(join(tmpdir(), 'gaps-'));
  const file = join(dir, 'q.json');
  writeFileSync(file, JSON.stringify(['Do you sell gift cards?']));
  return { dir, file };
}

test('a missing key says what to do', async () => {
  const { dir, file } = await questionsFile();
  try {
    globalThis.fetch = async () => { throw new Error('no call expected'); };
    await assert.rejects(quietly(() => main(['--month', '2026-12', '--questions', file], { cwd: dir })), /Set AI_API_KEY in \.env/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a refused key (401 or 403) names the fix, with and without --site', async () => {
  const { dir, file } = await questionsFile();
  try {
    for (const status of [401, 403]) {
      process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
      globalThis.fetch = async () => ({ ok: false, status, text: async () => '{"error":"nope"}' });
      for (const extra of [[], ['--site', 'summitderm.example']]) {
        await assert.rejects(quietly(() => main(['--month', '2026-12', '--questions', file, ...extra], { cwd: dir })), (e) => e.message === REFUSED);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a --site with no knowledge base is a plain message', async () => {
  const { dir, file } = await questionsFile();
  try {
    process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ collections: [] }) });
    await assert.rejects(quietly(() => main(['--month', '2026-12', '--questions', file, '--site', 'nothere.example'], { cwd: dir })), /No knowledge base found for https:\/\/nothere\.example/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the stale-collection note uses the singular and the plural', () => {
  assert.equal(otherMatchesNote(1, 'kb-1'), 'Note: 1 other knowledge base matches this URL. Using the most recently updated one (id kb-1).');
  assert.equal(otherMatchesNote(3, 'kb-1'), 'Note: 3 other knowledge bases match this URL. Using the most recently updated one (id kb-1).');
});

test('--site also names the collection used when others match', async () => {
  const { dir, file } = await questionsFile();
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const site = (id, updated_at) => ({ id, updated_at, metadata: { site: { url: 'https://summitderm.example/' } } });
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const method = init.method ?? 'GET';
    const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body ?? null) });
    if (path === '/kb/collections') return reply({ collections: [site('a', '2026-01-01'), site('b', '2026-12-01'), site('c', '2026-06-01')] });
    if (path === '/agents' && method === 'POST') return reply({ id: 'bot-1' });
    if (path === '/sessions' && method === 'POST') return reply({ id: 's-1' });
    if (/\/events$/.test(path) && method === 'POST') return reply({ data: [{ id: 'u1', type: 'user.message' }] });
    if (/\/events/.test(path)) return reply({ data: [{ type: 'agent.message', content: [{ text: 'A.' }] }, { type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] }] });
    if (/^\/sessions\/s-1$/.test(path) && method === 'GET') return reply({ usage: { credits_nano: 1 } });
    if (path === '/chat/completions') return reply({ choices: [{ message: { content: '{"verdict":"answered","reason":"Yes."}' } }] });
    if (method === 'DELETE') return reply(null);
    throw new Error(`unexpected ${method} ${path}`);
  };
  const lines = [];
  try {
    await quietly(async () => {
      const log = console.log; console.log = (...a) => lines.push(a.join(' '));
      try { await main(['--month', '2026-12', '--questions', file, '--site', 'summitderm.example'], { cwd: dir, pollMs: 1 }); } finally { console.log = log; }
    });
    assert.ok(lines.includes('summitderm.example: Note: 2 other knowledge bases match this URL. Using the most recently updated one (id b).'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('with no cwd given, the files are written next to the script and ignored by git', async () => {
  const { dir, file } = await questionsFile();
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const here = fileURLToPath(new URL('..', import.meta.url));
  const written = [join(here, 'gaps-2099-01.md'), join(here, 'handoff-2099-01.json')];
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const method = init.method ?? 'GET';
    const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body ?? null) });
    if (path === '/kb/collections') return reply({ collections: [{ id: 'a', updated_at: '2026-12-01', metadata: { site: { url: 'https://summitderm.example/' } } }] });
    if (path === '/agents' && method === 'POST') return reply({ id: 'bot-1' });
    if (path === '/sessions' && method === 'POST') return reply({ id: 's-1' });
    if (/\/events$/.test(path) && method === 'POST') return reply({ data: [{ id: 'u1', type: 'user.message' }] });
    if (/\/events/.test(path)) return reply({ data: [{ type: 'agent.message', content: [{ text: 'A.' }] }, { type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] }] });
    if (/^\/sessions\/s-1$/.test(path) && method === 'GET') return reply({ usage: { credits_nano: 1 } });
    if (path === '/chat/completions') return reply({ choices: [{ message: { content: '{"verdict":"answered","reason":"Yes."}' } }] });
    if (method === 'DELETE') return reply(null);
    throw new Error(`unexpected ${method} ${path}`);
  };
  const lines = [];
  try {
    await quietly(async () => {
      const log = console.log; console.log = (...a) => lines.push(a.join(' '));
      try { await main(['--month', '2099-01', '--questions', file], { pollMs: 1 }); } finally { console.log = log; }
    });
    for (const f of written) assert.ok(existsSync(f), `${f} was not written`);
    assert.ok(lines.some((l) => l.includes(here.replace(/\/$/, ''))), 'it prints the folder it wrote to');
    const ignored = spawnSync('git', ['check-ignore', ...written, resolve(here, '../gaps-2026-12.md'), resolve(here, '../../gaps-2026-12.md'), resolve(here, '../../handoff-2026-12.json')], { encoding: 'utf8' });
    assert.equal(ignored.stdout.trim().split('\n').length, 5);
  } finally {
    for (const f of written) rmSync(f, { force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the default run across many sites ----

function accountOf(count) {
  const state = { live: 0, peak: 0, created: 0, id: 0 };
  const collections = Array.from({ length: count }, (_, i) => ({ id: `kb-${i}`, updated_at: '2026-12-01', metadata: { site: { url: 'https://' + `site${i}.example` } } }));
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const method = init.method ?? 'GET';
    const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body ?? null) });
    if (path === '/kb/collections') return reply({ collections });
    if (path === '/agents' && method === 'POST') { state.created++; state.peak = Math.max(state.peak, ++state.live); return reply({ id: `bot-${++state.id}` }); }
    if (/^\/agents\//.test(path) && method === 'DELETE') { state.live--; return reply(null); }
    if (path === '/sessions' && method === 'POST') return reply({ id: `s-${++state.id}` });
    if (/\/events$/.test(path) && method === 'POST') return reply({ data: [{ id: 'u1', type: 'user.message' }] });
    if (/\/events/.test(path)) return reply({ data: [{ type: 'agent.message', content: [{ text: 'A.' }] }, { type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] }] });
    if (/^\/sessions\/[^/]+$/.test(path) && method === 'GET') return reply({ usage: { credits_nano: 1 } });
    if (path === '/chat/completions') return reply({ choices: [{ message: { content: '{"verdict":"answered","reason":"Yes."}' } }] });
    if (method === 'DELETE') return reply(null);
    throw new Error(`unexpected ${method} ${path}`);
  };
  return state;
}

test('more than 5 sites and no --site or --all: it stops with exit code 2 before creating anything', async () => {
  const { dir, file } = await questionsFile();
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const state = accountOf(6);
  try {
    await assert.rejects(quietly(() => main(['--month', '2026-12', '--questions', file], { cwd: dir, pollMs: 1 })), (e) => {
      assert.equal(e.exitCode, 2);
      assert.match(e.message, /can see 6 sites/);
      assert.match(e.message, /--site <host>/);
      assert.match(e.message, /--all/);
      return true;
    });
    assert.equal(state.created, 0);
    assert.ok(!existsSync(join(dir, 'gaps-2026-12.md')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the stop exits the script with code 2 and the message', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gaps-'));
  try {
    const preload = join(dir, 'fake.mjs');
    const collections = Array.from({ length: 6 }, (_, i) => ({ id: `kb-${i}`, updated_at: '2026-12-01', metadata: { site: { url: 'https://' + `site${i}.example` } } }));
    writeFileSync(preload, `globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => ${JSON.stringify(JSON.stringify({ collections }))} });`);
    const run = spawnSync(process.execPath, ['--import', preload, SCRIPT, '--month', '2026-12'], { encoding: 'utf8', env: { PATH: process.env.PATH, AI_API_KEY: 'planted-key-0123456789abcdef' } });
    assert.equal(run.status, 2);
    assert.match(run.stderr, /can see 6 sites.*--all/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('--all runs every site, at most 4 at a time', async () => {
  const { dir, file } = await questionsFile();
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const state = accountOf(9);
  try {
    await quietly(() => main(['--month', '2026-12', '--questions', file, '--all'], { cwd: dir, pollMs: 1 }));
    assert.equal(state.created, 9);
    assert.equal(state.live, 0);
    assert.equal(state.peak, 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('5 sites need no --all', async () => {
  const { dir, file } = await questionsFile();
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const state = accountOf(5);
  try {
    await quietly(() => main(['--month', '2026-12', '--questions', file], { cwd: dir, pollMs: 1 }));
    assert.equal(state.created, 5);
    assert.ok(state.peak <= 4);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- cleanup when the run is interrupted or a delete fails ----

function captureWarnings() {
  const lines = [];
  const warn = console.warn; const err = console.error;
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  return { lines, restore: () => { console.warn = warn; console.error = err; } };
}

test.afterEach(() => { liveBots.clear(); });

test('Ctrl+C deletes the temporary agents once, then exits 130; a second Ctrl+C exits at once', async () => {
  const removed = []; const exits = [];
  const handler = interruptHandler({ bots: new Set([{ id: 'a' }, { id: 'b' }]), remove: async (b) => { removed.push(b.id); }, exit: (c) => exits.push(c) });
  const quiet = captureWarnings();
  try {
    await handler('SIGINT');
    assert.deepEqual(removed.sort(), ['a', 'b']);
    assert.deepEqual(exits, [130]);
    await handler('SIGINT');
    assert.deepEqual(exits, [130, 130]);
    assert.equal(removed.length, 2);
  } finally { quiet.restore(); }
});

test('a kill (SIGTERM) cleans up and exits 143', async () => {
  const exits = []; const removed = [];
  const handler = interruptHandler({ bots: new Set([{ id: 'a' }]), remove: async (b) => { removed.push(b.id); }, exit: (c) => exits.push(c) });
  const quiet = captureWarnings();
  try { await handler('SIGTERM'); } finally { quiet.restore(); }
  assert.deepEqual(removed, ['a']);
  assert.deepEqual(exits, [143]);
});

test('a failed delete is a warning that names the agent, and does not throw', async () => {
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => 'boom' });
  const bot = { id: 'bot-9' };
  liveBots.add(bot);
  const quiet = captureWarnings();
  try { await removeBot(bot); } finally { quiet.restore(); }
  assert.ok(quiet.lines.some((l) => /Could not delete the temporary agent bot-9/.test(l) && /portal/.test(l)));
  assert.ok(!liveBots.has(bot));
});

test('a failed delete does not hide the error that came first', async () => {
  const { dir, file } = await questionsFile();
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const method = init.method ?? 'GET';
    const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body ?? null) });
    if (path === '/kb/collections') return reply({ collections: [{ id: 'kb', updated_at: '1', metadata: { site: { url: 'https://summitderm.example/' } } }] });
    if (path === '/agents' && method === 'POST') return reply({ id: 'bot-1' });
    if (/^\/agents\//.test(path) && method === 'DELETE') return reply({}, 500);
    if (path === '/sessions' && method === 'POST') return reply({}, 401); // the key is refused mid-run
    throw new Error(`unexpected ${method} ${path}`);
  };
  const quiet = captureWarnings();
  const log = console.log; console.log = () => {};
  try {
    await assert.rejects(main(['--month', '2026-12', '--questions', file, '--site', 'summitderm.example'], { cwd: dir, pollMs: 1 }), (e) => e.status === 401 && /POST \/sessions failed: 401/.test(e.message));
  } finally { console.log = log; quiet.restore(); rmSync(dir, { recursive: true, force: true }); }
  assert.equal(quiet.lines.filter((l) => /Could not delete the temporary agent bot-1/.test(l)).length, 1);
  assert.equal(liveBots.size, 0);
});
