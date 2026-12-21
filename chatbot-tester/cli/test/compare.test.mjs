import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRuns } from '../compare.mjs';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interruptHandler, liveBots, main, otherMatchesNote, removeBot } from '../chatbot-tester.mjs';

const run = (site, rows) => ({
  site,
  at: '2026-12-18T10:00:00.000Z',
  models: [...new Set(rows.map((r) => r[1]))],
  results: rows.map(([question, model, passed]) => ({ question, model, passed })),
});

test('no earlier run: says so and lists nothing', () => {
  const out = compareRuns(null, run('summitderm.example', [['Q1', 'a', true]]));
  assert.equal(out.message, 'No earlier run for summitderm.example. This run is saved for next time.');
  assert.deepEqual(out.changes, []);
  assert.deepEqual(out.added, []);
  assert.deepEqual(out.removed, []);
});

test('fail to pass is fixed, pass to fail is worse, unchanged is left out', () => {
  const before = run('s.example', [['Q1', 'a', false], ['Q2', 'a', true], ['Q3', 'a', true], ['Q4', 'a', false]]);
  const after = run('s.example', [['Q1', 'a', true], ['Q2', 'a', false], ['Q3', 'a', true], ['Q4', 'a', false]]);
  const out = compareRuns(before, after);
  assert.equal(out.message, undefined);
  assert.deepEqual(out.changes, [
    { question: 'Q1', model: 'a', change: 'fixed' },
    { question: 'Q2', model: 'a', change: 'worse' },
  ]);
});

test('changes are per model', () => {
  const before = run('s.example', [['Q1', 'a', false], ['Q1', 'b', true]]);
  const after = run('s.example', [['Q1', 'a', true], ['Q1', 'b', false]]);
  assert.deepEqual(compareRuns(before, after).changes, [
    { question: 'Q1', model: 'a', change: 'fixed' },
    { question: 'Q1', model: 'b', change: 'worse' },
  ]);
});

test('questions only in one run are added or removed', () => {
  const before = run('s.example', [['Old', 'a', true], ['Both', 'a', true]]);
  const after = run('s.example', [['Both', 'a', true], ['New', 'a', false]]);
  const out = compareRuns(before, after);
  assert.deepEqual(out.added, ['New']);
  assert.deepEqual(out.removed, ['Old']);
  assert.deepEqual(out.changes, []);
});

test('models in only one run are ignored', () => {
  const before = run('s.example', [['Q1', 'a', true], ['Q1', 'gone', true]]);
  const after = run('s.example', [['Q1', 'a', true], ['Q1', 'fresh', false]]);
  const out = compareRuns(before, after);
  assert.deepEqual(out.changes, []);
  assert.deepEqual(out.added, []);
  assert.deepEqual(out.removed, []);
});

test('one other knowledge base uses the singular', () => {
  assert.equal(otherMatchesNote(1, 'kb_1'), 'Note: 1 other knowledge base matches this URL. Using the most recently updated one (id kb_1).');
});

test('several other knowledge bases use the plural', () => {
  assert.equal(otherMatchesNote(2, 'kb_1'), 'Note: 2 other knowledge bases match this URL. Using the most recently updated one (id kb_1).');
});

// ---- cleanup when the run is interrupted or a delete fails ----

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; delete process.env.AI_API_KEY; liveBots.clear(); });

function captureWarnings() {
  const lines = [];
  const warn = console.warn; const err = console.error;
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  return { lines, restore: () => { console.warn = warn; console.error = err; } };
}

test('Ctrl+C deletes the temporary agents once, then exits 130; a second Ctrl+C exits at once', async () => {
  const removed = []; const exits = [];
  const bots = new Set([{ id: 'a' }, { id: 'b' }]);
  const handler = interruptHandler({ bots, remove: async (b) => { removed.push(b.id); }, exit: (c) => exits.push(c) });
  const quiet = captureWarnings();
  try {
    await handler('SIGINT');
    assert.deepEqual(removed.sort(), ['a', 'b']);
    assert.deepEqual(exits, [130]);
    await handler('SIGINT');
    assert.deepEqual(exits, [130, 130]);
    assert.equal(removed.length, 2); // no second cleanup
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
  process.env.AI_API_KEY = 'planted-key-0123456789abcdef';
  const dir = mkdtempSync(join(tmpdir(), 'tester-'));
  const q = join(dir, 'q.json'); const i = join(dir, 'i.txt');
  writeFileSync(q, JSON.stringify([{ question: 'Do you ship?', expect: 'Yes' }]));
  writeFileSync(i, 'Be helpful.');
  let n = 0;
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const method = init.method ?? 'GET';
    const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body ?? null) });
    if (path === '/kb/collections') return reply({ collections: [{ id: 'kb', updated_at: '1', metadata: { site: { url: 'https://alpineoutfitters.example/' } } }] });
    if (path === '/agents' && method === 'POST') return reply({ id: `bot-${++n}` });
    if (/^\/agents\//.test(path) && method === 'DELETE') return reply({}, 500);
    if (path === '/sessions' && method === 'POST') return reply({ id: 's' });
    if (/\/events$/.test(path) && method === 'POST') return reply({ data: [{ id: 'u1', type: 'user.message' }] });
    if (/\/events/.test(path)) return reply({ data: [{ type: 'agent.message', content: [{ text: 'Yes.' }] }, { type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] }] });
    if (/^\/sessions\/s$/.test(path) && method === 'GET') return reply({ usage: { credits_nano: 1 } });
    if (path === '/chat/completions') return reply({}, 500); // the grader fails first
    if (method === 'DELETE') return reply(null);
    throw new Error(`unexpected ${method} ${path}`);
  };
  const quiet = captureWarnings();
  const log = console.log; console.log = () => {};
  try {
    await assert.rejects(main(['--site', 'alpineoutfitters.example', '--questions', q, '--instructions', i]), /\/chat\/completions failed: 500/);
  } finally { console.log = log; quiet.restore(); rmSync(dir, { recursive: true, force: true }); }
  assert.equal(quiet.lines.filter((l) => /Could not delete the temporary agent/.test(l)).length, 3);
  assert.equal(liveBots.size, 0);
});
