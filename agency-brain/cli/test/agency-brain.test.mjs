import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { interruptHandler, liveBots, liveSessions, main, otherMatchesNote } from '../agency-brain.mjs';

const KEY = 'planted-key-0123456789abcdef';
const realFetch = globalThis.fetch;
const realLog = console.log;
const realWarn = console.warn;
const sha = (text) => createHash('sha256').update(text).digest('hex');

let calls;
let out;
let tmp;
test.beforeEach(() => {
  process.env.AI_API_KEY = KEY;
  tmp = mkdtempSync(join(tmpdir(), 'brain-'));
  out = [];
  console.log = (...a) => out.push(a.join(' '));
  console.warn = (...a) => out.push(a.join(' '));
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  console.log = realLog;
  console.warn = realWarn;
  rmSync(tmp, { recursive: true, force: true });
  liveBots.clear();
  liveSessions.clear();
});

const write = (rel, content) => {
  const file = join(tmp, 'docs', rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content);
};
const docsDir = () => join(tmp, 'docs');
const here = () => {
  mkdirSync(join(tmp, 'here'), { recursive: true });
  return join(tmp, 'here');
};
const opts = (extra = {}) => ({ pollMs: 1, readyEveryMs: 1, readyUpToMs: 20, here: here(), ...extra });

// A small fake of the AI API. `state` holds what the test wants it to say.
function fakeApi(state = {}) {
  calls = [];
  state.collections ??= [];
  state.bulk = [];
  state.searchHits ??= (id) => [{ id, title: 't', uri: 'u' }];
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const path = String(url).replace('https://api.ai.wpengine.com/v1', '');
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    const reply = (b, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(b ?? null) });
    if (method === 'GET' && path === '/kb/collections') return reply({ collections: state.collections });
    if (method === 'POST' && path === '/kb/collections') {
      const made = { id: `col_${body.name}`, name: body.name, metadata: {}, updated_at: '2026-12-18' };
      state.collections.push(made);
      return reply(made);
    }
    let m;
    if (method === 'POST' && (m = /^\/kb\/collections\/([^/]+)\/documents\/bulk$/.exec(path))) {
      const refused = state.bulkStatus?.(body.documents);
      if (refused) return reply({ error: 'nope' }, refused);
      state.bulk.push(...body.documents);
      return reply({ items: body.documents.map((d) => (state.reject?.(d)
        ? { id: d.id, status: 422, error: state.reject(d) }
        : { id: d.id, status: 200, result: state.results?.[d.uri] ?? 'created' })) });
    }
    if (method === 'POST' && (m = /^\/kb\/collections\/([^/]+)\/search$/.exec(path))) {
      const ids = state.bulk.map((d) => d.id);
      return reply({ citations: state.searchLag-- > 0 ? [] : state.searchHits(ids[0]) });
    }
    if (method === 'DELETE' && (m = /^\/kb\/collections\/([^/]+)$/.exec(path))) {
      state.collections = state.collections.filter((c) => c.id !== m[1]);
      return reply(null);
    }
    if (method === 'POST' && path === '/agents') return reply({ id: 'bot1' });
    if (method === 'DELETE' && path === '/agents/bot1') return reply(null);
    if (method === 'POST' && path === '/sessions') return reply({ id: 's1' });
    if (method === 'DELETE' && path === '/sessions/s1') return reply(null);
    if (method === 'GET' && path === '/sessions/s1') return reply({ usage: { credits_nano: state.afterTurn ? 3.5e9 : 0 } });
    if (method === 'POST' && path === '/sessions/s1/events') { state.afterTurn = true; return reply({ data: [{ id: 'u1' }] }); }
    if (method === 'GET' && path.startsWith('/sessions/s1/events')) {
      await state.onEvents?.();
      return reply({ data: state.events });
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  state.searchLag ??= 0;
  return state;
}

const msg = (t, citations) => ({ id: 'a', type: 'agent.message', content: [{ type: 'text', text: t, ...(citations && { citations }) }] });
const idle = { id: 'i', type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] };
const hits = (...h) => JSON.stringify({ citations: h.map(([id, title, uri]) => ({ id, title, uri })) });
const searched = (n, collection, ...h) => [
  { id: `u${n}`, type: 'agent.tool_use', content: [{ type: 'tool_use', id: `tu${n}`, name: `search_knowledge_base_${collection}`, input: { query: 'q' } }] },
  { id: `r${n}`, type: 'user.tool_result', content: [{ type: 'tool_result', tool_use_id: `tu${n}`, content: hits(...h) }] },
];
const cite = (title, uri) => ({ type: 'knowledge_base', document_title: title, document_uri: uri });

const AGENCY = { id: 'col_summitderm-agency', name: 'summitderm-agency', metadata: {}, updated_at: '2026-12-18' };
const SITE = { id: 'col_site', name: 'site', metadata: { site: { url: 'https://summitderm.example/' } }, updated_at: '2026-12-17' };
const clientsFile = (extra = {}) => writeFileSync(join(here(), 'clients.json'), JSON.stringify({ summitderm: 'https://summitderm.example', ...extra }));

// ---- index ----

test('index reads only .md, .txt and .html, strips HTML, and counts the rest', async () => {
  write('brand-guide.md', '# Brand guide\n\nWarm and plain-spoken.');
  write('notes.txt', 'Plain notes.');
  write('page.html', '<html><head><title>Launch &amp; plan</title><style>p{color:red}</style></head><body><script>alert(1)</script><p>Hello&nbsp;<b>team</b> &lt;3 &quot;us&quot;</p></body></html>');
  write('logo.png', 'binary');
  write('sub/deep.md', 'No heading here.');
  const api = fakeApi();
  const code = await main(['index', '--client', 'SummitDerm', docsDir()], opts());
  assert.equal(code, 0);
  const byUri = Object.fromEntries(api.bulk.map((d) => [d.uri, d]));
  assert.deepEqual(Object.keys(byUri).sort(), ['brand-guide.md', 'notes.txt', 'page.html', 'sub/deep.md']);
  assert.equal(byUri['brand-guide.md'].title, 'Brand guide');
  assert.equal(byUri['notes.txt'].title, 'notes.txt');
  assert.equal(byUri['sub/deep.md'].title, 'deep.md');
  assert.equal(byUri['page.html'].title, 'Launch & plan');
  const html = byUri['page.html'].content;
  assert.ok(html.includes('Hello') && html.includes('team') && html.includes('<3') && html.includes('"us"'), html);
  assert.ok(!/<|alert|color:red/.test(html.replace('<3', '')), html);
  assert.ok(out.includes('Indexed 4 documents into summitderm-agency'), out.join('\n'));
  assert.ok(out.some((l) => /1 file skipped/.test(l)), out.join('\n'));
});

test('the collection is named <client>-agency, lower-cased', async () => {
  write('a.md', '# A');
  fakeApi();
  await main(['index', '--client', 'SummitDerm', docsDir()], opts());
  const made = calls.find((c) => c.method === 'POST' && c.path === '/kb/collections');
  assert.equal(made.body.name, 'summitderm-agency');
});

test('document ids are sha256 of the relative path, the same on a second run, and never contain /', async () => {
  write('sub/deep.md', '# Deep');
  write('top.md', '# Top');
  const first = fakeApi();
  await main(['index', '--client', 'summitderm', docsDir()], opts());
  const ids1 = first.bulk.map((d) => d.id).sort();
  const second = fakeApi({ collections: first.collections });
  await main(['index', '--client', 'summitderm', docsDir()], opts());
  assert.deepEqual(second.bulk.map((d) => d.id).sort(), ids1);
  assert.deepEqual(ids1, [sha('sub/deep.md'), sha('top.md')].sort());
  assert.ok(ids1.every((id) => !id.includes('/')));
});

test('a rejected file is named with the API error while the others index', async () => {
  write('good.md', '# Good');
  write('bad.md', '# Bad');
  const api = fakeApi({ reject: (d) => (d.uri === 'bad.md' ? 'content is too large' : null) });
  const code = await main(['index', '--client', 'summitderm', docsDir()], opts());
  assert.equal(code, 0);
  assert.ok(out.some((l) => l.includes('bad.md') && l.includes('content is too large')), out.join('\n'));
  assert.ok(out.includes('Indexed 1 documents into summitderm-agency') || out.includes('Indexed 1 document into summitderm-agency'), out.join('\n'));
  assert.ok(out.some((l) => /1 failed/.test(l)), out.join('\n'));
  assert.equal(api.bulk.length, 2);
});

test('a whole batch the API rejects is retried one document at a time and everything indexes', async () => {
  for (const n of ['a', 'b', 'c']) write(`${n}.md`, `# ${n}`);
  const api = fakeApi({ bulkStatus: (docs) => (docs.length > 1 ? 413 : 0) });
  assert.equal(await main(['index', '--client', 'summitderm', docsDir()], opts()), 0);
  assert.ok(!out.some((l) => l.startsWith('Failed:')), out.join('\n'));
  assert.ok(out.includes('Indexed 3 documents into summitderm-agency'), out.join('\n'));
  assert.ok(out.includes('3 new'), out.join('\n'));
  assert.equal(api.bulk.length, 3);
});

test('a document that still fails alone is named with the API error and the rest index', async () => {
  for (const n of ['a', 'b', 'c']) write(`${n}.md`, `# ${n}`);
  const bad = sha('b.md');
  const api = fakeApi({ bulkStatus: (docs) => (docs.length > 1 || docs[0].id === bad ? 413 : 0) });
  assert.equal(await main(['index', '--client', 'summitderm', docsDir()], opts()), 0);
  const failed = out.filter((l) => l.startsWith('Failed:'));
  assert.equal(failed.length, 1, out.join('\n'));
  assert.ok(failed[0].includes('b.md') && failed[0].includes('413'), failed[0]);
  assert.ok(out.includes('Indexed 2 documents into summitderm-agency'), out.join('\n'));
  assert.ok(out.some((l) => /1 failed/.test(l)));
  assert.equal(api.bulk.length, 2);
});

test('a refused key in the middle of a retry stops the run with the refused-key message', async () => {
  write('a.md', '# a');
  write('b.md', '# b');
  fakeApi({ bulkStatus: (docs) => (docs.length > 1 ? 500 : 401) });
  await assert.rejects(main(['index', '--client', 'summitderm', docsDir()], opts()), (e) => e.name === 'UserError' && /API key was refused/.test(e.message));
  assert.ok(!out.some((l) => l.startsWith('Failed:')), out.join('\n'));
});

test('a later batch the API rejects does not undo the earlier one', async () => {
  for (let i = 0; i < 201; i++) write(`d${String(i).padStart(3, '0')}.md`, `# ${i}`);
  let batches = 0;
  fakeApi({ bulkStatus: (docs) => (docs.length > 1 && ++batches === 2 ? 503 : 0) });
  assert.equal(await main(['index', '--client', 'summitderm', docsDir()], opts()), 0);
  assert.ok(!out.some((l) => l.startsWith('Failed:')), out.join('\n'));
  assert.ok(out.includes('Indexed 201 documents into summitderm-agency'), out.join('\n'));
});

test('the first run says how many documents are new', async () => {
  write('a.md', '# A');
  write('b.md', '# B');
  fakeApi();
  await main(['index', '--client', 'summitderm', docsDir()], opts());
  assert.ok(out.includes('Indexed 2 documents into summitderm-agency'));
  assert.ok(out.includes('2 new'), out.join('\n'));
});

test('a re-run says how many were replaced or already current', async () => {
  write('a.md', '# A');
  write('b.md', '# B');
  write('c.md', '# C');
  fakeApi({ results: { 'a.md': 'updated', 'b.md': 'unchanged', 'c.md': 'unchanged' } });
  await main(['index', '--client', 'summitderm', docsDir()], opts());
  assert.ok(out.includes('Indexed 3 documents into summitderm-agency'));
  assert.ok(out.includes('0 new, 1 updated, 2 unchanged'), out.join('\n'));
});

test('index exits 1 when no document indexed', async () => {
  write('only.md', '# Only');
  fakeApi({ reject: () => 'nope' });
  assert.equal(await main(['index', '--client', 'summitderm', docsDir()], opts()), 1);
  fakeApi();
  assert.equal(await main(['index', '--client', 'summitderm', join(tmp, 'empty-nothing')], opts()).catch((e) => e.name), 'UserError');
});

test('after indexing it waits until search finds a document, then says Ready.', async () => {
  write('a.md', '# Alpha');
  const api = fakeApi({ searchLag: 2 });
  await main(['index', '--client', 'summitderm', docsDir()], opts());
  assert.equal(calls.filter((c) => c.path.endsWith('/search')).length, 3);
  assert.ok(api && out.includes('Ready.'), out.join('\n'));
  assert.equal(calls.find((c) => c.path.endsWith('/search')).body.query, 'Alpha');
});

test('if search never finds the document it says so and still succeeds', async () => {
  write('a.md', '# Alpha');
  fakeApi({ searchLag: 1e9 });
  assert.equal(await main(['index', '--client', 'summitderm', docsDir()], opts()), 0);
  assert.ok(!out.includes('Ready.'));
  assert.ok(out.some((l) => /not searchable yet/i.test(l)), out.join('\n'));
});

// ---- ask ----

const askState = (extra = {}) => fakeApi({ collections: [AGENCY, SITE], ...extra });

test('ask makes one bot over both collections, prints the answer and labelled From: lines, and deletes the bot', async () => {
  clientsFile();
  askState({ events: [
    ...searched(1, AGENCY.id, ['d1', 'Brand guide', 'brand-guide.md']),
    ...searched(2, SITE.id, ['d2', 'About us', 'https://summitderm.example/about/']),
    msg('Warm and plain-spoken.', [cite('Brand guide', 'brand-guide.md'), cite('About us', 'https://summitderm.example/about/')]),
    idle,
  ] });
  const code = await main(['ask', '--client', 'SummitDerm', 'What tone do we use on their blog?'], opts());
  assert.equal(code, 0);
  const bots = calls.filter((c) => c.method === 'POST' && c.path === '/agents');
  assert.equal(bots.length, 1);
  assert.deepEqual(bots[0].body.tools.map((t) => t.collection_id).sort(), [AGENCY.id, SITE.id].sort());
  assert.ok(out.includes('Warm and plain-spoken.'));
  assert.ok(out.includes('From: Brand guide - brand-guide.md (agency)'), out.join('\n'));
  assert.ok(out.includes('From: About us - https://summitderm.example/about/ (site)'), out.join('\n'));
  assert.ok(out.some((l) => /3\.5 credits/.test(l) && /s\b/.test(l)), out.join('\n'));
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/agents/bot1'));
  assert.equal(liveBots.size, 0);
  assert.ok(!out.join('\n').includes(KEY));
});

test('with no citations it prints Searched: with the top source per collection, labelled', async () => {
  clientsFile();
  askState({ events: [
    ...searched(1, AGENCY.id, ['d1', 'Runbook', 'runbook.md'], ['d3', 'SOW', 'sow.md']),
    ...searched(2, SITE.id, ['d2', 'Pricing', 'https://summitderm.example/pricing/']),
    msg('Here is what I found.'),
    idle,
  ] });
  await main(['ask', '--client', 'summitderm', 'Who is on call?'], opts());
  assert.ok(!out.some((l) => l.startsWith('From:')));
  assert.ok(out.includes('Searched: Runbook - runbook.md (agency)'), out.join('\n'));
  assert.ok(out.includes('Searched: Pricing - https://summitderm.example/pricing/ (site)'), out.join('\n'));
  assert.ok(!out.some((l) => l.includes('SOW')));
});

test('a client with no agency collection gets "Run index first" and no bot', async () => {
  clientsFile();
  fakeApi({ collections: [SITE] });
  await assert.rejects(main(['ask', '--client', 'summitderm', 'Hi?'], opts()), (e) => e.name === 'UserError'
    && e.message === 'No agency documents for summitderm. Run index first.');
  assert.ok(!calls.some((c) => c.path === '/agents'));
});

test('a client missing from the clients file is named with the file and the known clients', async () => {
  clientsFile({ cedarvale: 'https://cedarvale.example' });
  fakeApi({ collections: [{ ...AGENCY, id: 'col_x', name: 'nobody-agency' }, SITE] });
  await assert.rejects(main(['ask', '--client', 'nobody', 'Hi?'], opts()), (e) => e.name === 'UserError'
    && /nobody/.test(e.message) && /clients\.json/.test(e.message) && /summitderm, cedarvale/.test(e.message));
});

test('a site with no knowledge base is named, with the fix, and the answer uses agency documents only', async () => {
  clientsFile();
  fakeApi({ collections: [AGENCY], events: [...searched(1, AGENCY.id, ['d1', 'Brand guide', 'brand-guide.md']), msg('Warm.', [cite('Brand guide', 'brand-guide.md')]), idle] });
  assert.equal(await main(['ask', '--client', 'summitderm', 'Tone?'], opts()), 0);
  const note = out.find((l) => l.includes('summitderm.example') && /knowledge base/i.test(l));
  assert.ok(note && /Turn on the knowledge base/i.test(note) && /agency documents only/i.test(note), out.join('\n'));
  const bot = calls.find((c) => c.path === '/agents');
  assert.deepEqual(bot.body.tools.map((t) => t.collection_id), [AGENCY.id]);
  assert.ok(out.includes('From: Brand guide - brand-guide.md (agency)'));
});

test('several knowledge bases for the site print the ask-10 note naming the one used', async () => {
  clientsFile();
  const older = { ...SITE, id: 'col_old', updated_at: '2026-01-01' };
  askState({ collections: [AGENCY, older, SITE], events: [msg('Yes.'), idle] });
  await main(['ask', '--client', 'summitderm', 'Q?'], opts());
  assert.ok(out.includes(otherMatchesNote(1, SITE.id)), out.join('\n'));
  assert.equal(otherMatchesNote(1, 'x'), 'Note: 1 other knowledge base matches this URL. Using the most recently updated one (id x).');
  const bot = calls.find((c) => c.path === '/agents');
  assert.ok(bot.body.tools.some((t) => t.collection_id === SITE.id));
});

test('--clients picks the file; a missing default falls back to clients.example.json with a note', async () => {
  const dir = here();
  writeFileSync(join(dir, 'clients.example.json'), JSON.stringify({ summitderm: 'https://summitderm.example' }));
  askState({ events: [msg('Yes.'), idle] });
  await main(['ask', '--client', 'summitderm', 'Q?'], opts());
  assert.ok(out.some((l) => /clients\.json/.test(l) && /clients\.example\.json/.test(l)), out.join('\n'));

  out.length = 0;
  const custom = join(tmp, 'mine.json');
  writeFileSync(custom, JSON.stringify({ summitderm: 'https://summitderm.example' }));
  askState({ events: [msg('Yes.'), idle] });
  await main(['ask', '--client', 'summitderm', '--clients', custom, 'Q?'], opts());
  assert.ok(!out.some((l) => /clients\.example\.json/.test(l)), out.join('\n'));
});

test('Ctrl+C during an ask deletes the temporary bot and exits 130', async () => {
  clientsFile();
  const exits = [];
  const stop = interruptHandler({ exit: (c) => exits.push(c) });
  const origError = console.error;
  console.error = () => {};
  let seen;
  askState({
    events: [msg('Yes.'), idle],
    onEvents: async () => { seen = liveBots.size; await stop('SIGINT'); },
  });
  try {
    await main(['ask', '--client', 'summitderm', 'Q?'], opts());
  } finally {
    console.error = origError;
  }
  assert.equal(seen, 1);
  assert.deepEqual(exits, [130]);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/agents/bot1'));
});

test('Ctrl+C during an ask closes the open session as well as the temporary bot', async () => {
  clientsFile();
  const exits = [];
  const stop = interruptHandler({ exit: (c) => exits.push(c) });
  const origError = console.error;
  console.error = () => {};
  askState({
    events: [msg('Yes.'), idle],
    onEvents: async () => { await stop('SIGINT'); },
  });
  try {
    await main(['ask', '--client', 'summitderm', 'Q?'], opts());
  } finally {
    console.error = origError;
  }
  const order = calls.filter((c) => c.method === 'DELETE').map((c) => c.path);
  assert.ok(order.indexOf('/sessions/s1') !== -1, order.join(' '));
  assert.ok(order.indexOf('/sessions/s1') < order.indexOf('/agents/bot1'), 'the session closes before its agent is deleted');
  assert.equal(order.filter((p) => p === '/sessions/s1').length, 1, 'closed once');
  assert.deepEqual(exits, [130]);
});

test('SIGTERM exits 143', async () => {
  const exits = [];
  const origError = console.error;
  console.error = () => {};
  fakeApi();
  liveBots.add({ id: 'bot1' });
  await interruptHandler({ exit: (c) => exits.push(c) })('SIGTERM');
  console.error = origError;
  assert.deepEqual(exits, [143]);
});

// ---- forget ----

test('--forget deletes the client collection and says what it deleted', async () => {
  const api = fakeApi({ collections: [AGENCY, SITE] });
  assert.equal(await main(['--forget', '--client', 'SummitDerm'], opts()), 0);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === `/kb/collections/${AGENCY.id}`));
  assert.deepEqual(api.collections.map((c) => c.id), [SITE.id]);
  assert.ok(out.includes('Deleted summitderm-agency.'), out.join('\n'));
});

test('--forget with nothing to delete says so and exits 0', async () => {
  fakeApi({ collections: [SITE] });
  assert.equal(await main(['--forget', '--client', 'summitderm'], opts()), 0);
  assert.ok(!calls.some((c) => c.method === 'DELETE'));
  assert.ok(out.includes('Nothing to delete: there is no summitderm-agency collection.'), out.join('\n'));
});

test('usage errors are plain messages', async () => {
  fakeApi();
  await assert.rejects(main(['index', docsDir()], opts()), /--client/);
  await assert.rejects(main(['dance', '--client', 'x'], opts()), /index|ask/);
  await assert.rejects(main(['ask', '--client', 'x'], opts()), /question/);
});
