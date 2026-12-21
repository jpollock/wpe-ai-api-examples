import test from 'node:test';
import assert from 'node:assert/strict';
import {
  api, ApiError, UserError, findKnowledgeBase, normaliseHost, ask, createBot,
  ensureCollection, indexDocuments, openSession, turn, closeSession, explain,
} from '../wpengine.mjs';

const KEY = 'planted-key-0123456789abcdef';
const realFetch = globalThis.fetch;
let calls;

function stub(handler) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body, headers: init.headers });
    const r = await handler(String(url), init);
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? null);
    return { ok: (r.status ?? 200) < 400, status: r.status ?? 200, text: async () => text };
  };
}

test.beforeEach(() => { process.env.AI_API_KEY = KEY; });
test.afterEach(() => { globalThis.fetch = realFetch; });

const collection = (id, host, updated_at) => ({ id, updated_at, metadata: { site: { url: `https://${host}/` } } });

test('normaliseHost takes a bare host or a URL', () => {
  assert.equal(normaliseHost('alpineoutfitters.example'), 'alpineoutfitters.example');
  assert.equal(normaliseHost('https://alpineoutfitters.example/shop?x=1'), 'alpineoutfitters.example');
  assert.equal(normaliseHost('HTTP://Alpineoutfitters.Example'), 'alpineoutfitters.example');
});

test('api sends the key as a bearer token to the v1 base', async () => {
  stub(() => ({ body: { ok: true } }));
  assert.deepEqual(await api('GET', '/models'), { ok: true });
  assert.equal(calls[0].url, 'https://api.ai.wpengine.com/v1/models');
  assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
});

test('a missing key is a UserError that says what to do', async () => {
  delete process.env.AI_API_KEY;
  stub(() => ({ body: {} }));
  await assert.rejects(api('GET', '/models'), (e) => e instanceof UserError
    && e.message === 'Set AI_API_KEY in .env (copy .env.example). It needs Full access.');
  assert.equal(calls.length, 0);
});

test('api throws ApiError with status and path, and never echoes the key', async () => {
  stub(() => ({ status: 500, body: `boom ${KEY} boom` }));
  await assert.rejects(api('GET', '/x'), (e) => {
    assert.ok(e instanceof ApiError);
    assert.equal(e.status, 500);
    assert.equal(e.path, '/x');
    assert.ok(!e.message.includes(KEY));
    assert.ok(!String(e.stack).includes(KEY));
    return true;
  });
});

test('findKnowledgeBase returns the most recently updated match and counts the others', async () => {
  stub(() => ({ body: { collections: [
    collection('old', 'alpineoutfitters.example', '2026-01-01T00:00:00Z'),
    collection('other-site', 'someone-else.example', '2026-12-01T00:00:00Z'),
    collection('new', 'alpineoutfitters.example', '2026-06-01T00:00:00Z'),
  ] } }));
  const kb = await findKnowledgeBase('https://alpineoutfitters.example/');
  assert.deepEqual(kb, { id: 'new', url: 'https://alpineoutfitters.example/', updatedAt: '2026-06-01T00:00:00Z', others: 1 });
});

test('findKnowledgeBase accepts a bare host', async () => {
  stub(() => ({ body: { collections: [collection('one', 'alpineoutfitters.example', '2026-01-01T00:00:00Z')] } }));
  assert.equal((await findKnowledgeBase('alpineoutfitters.example')).others, 0);
});

test('no match is a UserError with the exact message', async () => {
  stub(() => ({ body: { collections: [collection('x', 'someone-else.example', '2026-01-01T00:00:00Z')] } }));
  await assert.rejects(findKnowledgeBase('alpineoutfitters.example'), (e) => e instanceof UserError
    && e.message === 'No knowledge base found for https://alpineoutfitters.example. Turn the knowledge base on for that site, or check the URL.');
});

test('401 and 403 are a UserError with no key in it', async () => {
  for (const status of [401, 403]) {
    stub(() => ({ status, body: `denied ${KEY}` }));
    await assert.rejects(findKnowledgeBase('alpineoutfitters.example'), (e) => {
      assert.ok(e instanceof UserError);
      assert.equal(e.message, 'The API key was refused. Check AI_API_KEY in .env (it needs Full access).');
      assert.ok(!e.message.includes(KEY));
      return true;
    });
  }
});

test('ask reads credits from the session usage, not from turn usage', async () => {
  let reads = 0;
  stub((url, init) => {
    const m = init.method ?? 'GET';
    if (m === 'POST' && url.endsWith('/sessions')) return { body: { id: 's1' } };
    if (m === 'POST' && url.endsWith('/sessions/s1/events')) return { body: { data: [{ id: 'u1', type: 'user.message' }] } };
    if (m === 'GET' && url.includes('/sessions/s1/events')) return { body: { data: [
      { type: 'agent.tool_use', content: [{ input: { query: 'returns' } }] },
      { type: 'agent.message', content: [{ text: 'Thirty days.' }] },
      { type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }], usage: { credits_nano: 999e9 } },
    ] } };
    if (m === 'GET' && url.endsWith('/sessions/s1')) return { body: { usage: { credits_nano: ++reads === 1 ? 0 : 2.5e9 } } };
    if (m === 'DELETE') return { body: null };
    throw new Error(`unexpected ${m} ${url}`);
  });
  const r = await ask({ id: 'bot1' }, 'Returns?', { pollMs: 1 });
  assert.equal(r.answer, 'Thirty days.');
  assert.deepEqual(r.searches, ['returns']);
  assert.equal(r.credits, 2.5);
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/sessions/s1')), 'session is deleted');
});

// ---- wave 2: collections, bulk index, multi-turn sessions (ADR 0003 Amendment 1) ----
// Shapes follow the 2026-12-18 probe, with made-up ids and *.example hosts.
const json = (body, status = 200) => ({ status, body });
const route = (table) => (url, init) => {
  const m = init.method ?? 'GET';
  for (const [key, fn] of Object.entries(table)) {
    const [method, frag] = key.split(' ');
    if (method === m && (frag.endsWith('$') ? url.endsWith(frag.slice(0, -1)) : url.includes(frag))) return fn(url, init);
  }
  throw new Error(`unexpected ${m} ${url}`);
};
const text = (t, citations) => ({ type: 'text', text: t, ...(citations && { citations }) });
const msg = (id, t, citations) => ({ id, type: 'agent.message', content: [text(t, citations)] });
const idle = (id, stop_reason = 'end_turn') => ({ id, type: 'session.status_idle', content: [{ stop_reason }], usage: { credits_nano: 1229400 } });
const toolUse = (id, name, tuid, query = 'q') => ({ id, type: 'agent.tool_use', content: [{ type: 'tool_use', id: tuid, name, input: { query }, extra_content: null }] });
const toolResult = (id, tuid, body) => ({ id, type: 'user.tool_result', content: [{ type: 'tool_result', tool_use_id: tuid, content: body }] });
const hits = (...h) => JSON.stringify({ citations: h.map(([id, title, uri]) => ({ id, title, uri, type: 'kb', snippets: ['..'], score: 0.9 })) });

test('turn polls only events after the user.message it sent, and ignores earlier turns', async () => {
  // The full list holds turn 1 (text and idle); only the after_id list holds turn 2.
  const turn1 = [{ id: 'u1', type: 'user.message' }, msg('a1', 'Turn one answer.'), idle('i1')];
  const turn2 = [msg('a2', 'Turn two answer.'), idle('i2')];
  stub(route({
    'GET /sessions/s1$': () => json({ usage: { credits_nano: 1e9 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u2', type: 'user.message' }] }),
    'GET /sessions/s1/events': (url) => json({ data: url.includes('after_id=u2') ? turn2 : [...turn1, { id: 'u2', type: 'user.message' }, ...turn2] }),
  }));
  const r = await turn('s1', 'Second?', { pollMs: 1 });
  assert.equal(r.answer, 'Turn two answer.');
  const ev = calls.find((c) => c.url.includes('/events?'));
  assert.ok(ev.url.includes('after_id=u2') && ev.url.includes('limit=100'), ev.url);
});

test('turn keeps polling while the filtered list has no idle event', async () => {
  let n = 0;
  stub(route({
    'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u2' }] }),
    'GET /sessions/s1/events': () => json({ data: ++n < 3 ? [{ id: 'r', type: 'session.status_running' }] : [msg('a', 'Done.'), idle('i')] }),
  }));
  assert.equal((await turn('s1', 'Hi', { pollMs: 1 })).answer, 'Done.');
  assert.equal(n, 3);
});

test('turn returns citations when present and [] when absent', async () => {
  const run = async (events) => {
    stub(route({
      'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
      'POST /sessions/s1/events': () => json({ data: [{ id: 'u' }] }),
      'GET /sessions/s1/events': () => json({ data: events }),
    }));
    return turn('s1', 'Hi', { pollMs: 1 });
  };
  const withCites = await run([msg('a', 'Yes.', [{ type: 'knowledge_base', document_uri: 'docs/brand-guide.md', document_title: 'Brand guide' }]), idle('i')]);
  assert.deepEqual(withCites.citations, [{ title: 'Brand guide', uri: 'docs/brand-guide.md' }]);
  assert.deepEqual((await run([msg('a', 'Yes.'), idle('i')])).citations, []);
});

test('sources pair tool_use with tool_result by tool_use_id and read the collection from the tool name', async () => {
  stub(route({
    'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u' }] }),
    'GET /sessions/s1/events': () => json({ data: [
      toolUse('e1', 'search_knowledge_base_col_agency1', 'tu_a'),
      toolUse('e2', 'search_knowledge_base_col_site1', 'tu_b'),
      // results arrive out of order and with a duplicate hit
      toolResult('e3', 'tu_b', hits(['d3', 'Pricing', 'https://shop.example/pricing/'], ['d3', 'Pricing', 'https://shop.example/pricing/'])),
      toolResult('e4', 'tu_a', [{ type: 'text', text: hits(['d1', 'Brand guide', 'docs/brand-guide.md'], ['d2', 'Runbook', 'file:///agency/runbook.md']) }]),
      msg('a', 'Answer with no citations.'),
      idle('i'),
    ] }),
  }));
  const r = await turn('s1', 'Hi', { pollMs: 1 });
  assert.deepEqual(r.citations, []);
  assert.deepEqual(r.sources, [
    { collectionId: 'col_site1', title: 'Pricing', uri: 'https://shop.example/pricing/' },
    { collectionId: 'col_agency1', title: 'Brand guide', uri: 'docs/brand-guide.md' },
    { collectionId: 'col_agency1', title: 'Runbook', uri: 'file:///agency/runbook.md' },
  ]);
});

test('a tool_result with no matching tool_use, or unparseable content, adds no sources and does not fail', async () => {
  stub(route({
    'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u' }] }),
    'GET /sessions/s1/events': () => json({ data: [
      toolResult('e1', 'tu_orphan', hits(['d1', 'Orphan', 'x'])),
      toolUse('e2', 'search_knowledge_base_col_a', 'tu_a'),
      toolResult('e3', 'tu_a', '{"citations":[{"id":"d1","title":"Cut off'),
      toolUse('e4', 'some_other_tool', 'tu_c'),
      toolResult('e5', 'tu_c', hits(['d2', 'Not a search', 'y'])),
      msg('a', 'Fine.'), idle('i'),
    ] }),
  }));
  const r = await turn('s1', 'Hi', { pollMs: 1 });
  assert.deepEqual(r.sources, []);
  assert.equal(r.answer, 'Fine.');
});

test('a session.error or a non end_turn stop reason throws a named error', async () => {
  const run = (events) => {
    stub(route({
      'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
      'POST /sessions/s1/events': () => json({ data: [{ id: 'u' }] }),
      'GET /sessions/s1/events': () => json({ data: events }),
    }));
    return turn('s1', 'Hi', { pollMs: 1 });
  };
  await assert.rejects(run([{ id: 'x', type: 'session.error' }]), (e) => e.name === 'SessionError' && /error/i.test(e.message));
  await assert.rejects(run([idle('i', 'client_tool_use')]), (e) => e.name === 'SessionError' && e.message.includes('client_tool_use'));
});

test('turn gives up after 90 tries with an error naming the wait', async () => {
  stub(route({
    'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u' }] }),
    'GET /sessions/s1/events': () => json({ data: [] }),
  }));
  await assert.rejects(turn('s1', 'Hi', { pollMs: 0 }), /No answer after 0 seconds/);
  assert.equal(calls.filter((c) => c.url.includes('/events?')).length, 90);
});

test('turn credits are the session usage after minus before, in credits', async () => {
  let reads = 0;
  stub(route({
    'GET /sessions/s1$': () => json({ usage: { credits_nano: ++reads === 1 ? 1.27e9 : 2.6e9 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u' }] }),
    'GET /sessions/s1/events': () => json({ data: [msg('a', 'Hi.'), idle('i')] }),
  }));
  const r = await turn('s1', 'Hi', { pollMs: 1 });
  assert.ok(Math.abs(r.credits - 1.33) < 1e-9, String(r.credits));
  assert.equal(typeof r.seconds, 'number');
  assert.equal(r.seconds, Math.round(r.seconds * 10) / 10);
});

test('session calls keep ask()\'s old behaviour: a refused key is an ApiError that explain() turns into the refused-key message', async () => {
  stub(() => json('no', 403));
  await assert.rejects(turn('s1', 'Hi', { pollMs: 1 }), (e) => e instanceof ApiError && e.status === 403 && explain(e).message.startsWith('The API key was refused'));
});

test('openSession and closeSession call the session endpoints', async () => {
  stub(route({ 'POST /sessions$': () => json({ id: 's9', status: 'idle' }), 'DELETE /sessions/s9': () => json(null) }));
  assert.deepEqual(await openSession('bot1'), { id: 's9' });
  assert.deepEqual(JSON.parse(calls[0].body), { agent: 'bot1' });
  assert.equal(await closeSession('s9'), undefined);
});

test('ask returns citations and sources as well, and still deletes the session', async () => {
  let reads = 0;
  stub(route({
    'POST /sessions$': () => json({ id: 's1' }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u1' }] }),
    'GET /sessions/s1/events': () => json({ data: [
      toolUse('e1', 'search_knowledge_base_col_a', 'tu_a', 'returns'),
      toolResult('e2', 'tu_a', hits(['d1', 'Returns', 'https://shop.example/returns/'])),
      msg('a', 'Thirty days.', [{ document_uri: 'https://shop.example/returns/', document_title: 'Returns' }]), idle('i'),
    ] }),
    'GET /sessions/s1$': () => json({ usage: { credits_nano: ++reads === 1 ? 0 : 2.5e9 } }),
    'DELETE /sessions/s1': () => json(null),
  }));
  const r = await ask({ id: 'bot1' }, 'Returns?', { pollMs: 1 });
  assert.deepEqual(r.searches, ['returns']);
  assert.deepEqual(r.citations, [{ title: 'Returns', uri: 'https://shop.example/returns/' }]);
  assert.deepEqual(r.sources, [{ collectionId: 'col_a', title: 'Returns', uri: 'https://shop.example/returns/' }]);
  assert.equal(r.credits, 2.5);
  assert.ok(calls.some((c) => c.method === 'DELETE'));
});

test('ask closes the session when the turn fails', async () => {
  stub(route({
    'POST /sessions$': () => json({ id: 's1' }),
    'GET /sessions/s1$': () => json({ usage: { credits_nano: 0 } }),
    'POST /sessions/s1/events': () => json({ data: [{ id: 'u1' }] }),
    'GET /sessions/s1/events': () => json({ data: [{ id: 'x', type: 'session.error' }] }),
    'DELETE /sessions/s1': () => json(null),
  }));
  await assert.rejects(ask({ id: 'b' }, 'Q?', { pollMs: 1 }), { name: 'SessionError' });
  assert.ok(calls.some((c) => c.method === 'DELETE'));
});

test('createBot gives one knowledge_base tool per collection id, and still takes a found knowledge base', async () => {
  stub(() => json({ id: 'bot1' }));
  await createBot('anthropic/claude-x', 'Be brief.', { collectionIds: ['c1', 'c2'] });
  assert.deepEqual(JSON.parse(calls[0].body).tools, [
    { type: 'knowledge_base', collection_id: 'c1' }, { type: 'knowledge_base', collection_id: 'c2' },
  ]);
  await createBot('anthropic/claude-x', 'Be brief.', { id: 'kb9' });
  assert.deepEqual(JSON.parse(calls[1].body).tools, [{ type: 'knowledge_base', collection_id: 'kb9' }]);
});

test('indexDocuments sends 250 docs as 3 requests (100, 100, 50) and merges per-item results in order', async () => {
  const docs = Array.from({ length: 250 }, (_, i) => ({ id: `d${i}`, title: `T${i}`, uri: `docs/${i}.md`, content: 'x' }));
  stub(route({ 'POST /kb/collections/c1/documents/bulk': (url, init) => json({
    items: JSON.parse(init.body).documents.map((d) => (d.id === 'd150'
      ? { id: d.id, status: 400, error: 'content is required' }
      : { id: d.id, result: d.id === 'd1' ? 'updated' : 'created', status: d.id === 'd1' ? 200 : 201 })),
  }) }));
  const out = await indexDocuments('c1', docs);
  assert.deepEqual(calls.map((c) => JSON.parse(c.body).documents.length), [100, 100, 50]);
  assert.equal(out.length, 250);
  assert.deepEqual(out.map((r) => r.id), docs.map((d) => d.id));
  assert.deepEqual(out[1], { id: 'd1', result: 'updated', status: 200 });
  assert.deepEqual(out[150], { id: 'd150', result: undefined, status: 400, error: 'content is required' });
  assert.equal(out.filter((r) => r.status >= 400).length, 1);
});

test('indexDocuments with no documents makes no request', async () => {
  stub(() => json({}));
  assert.deepEqual(await indexDocuments('c1', []), []);
  assert.equal(calls.length, 0);
});

test('ensureCollection returns an existing collection by exact name and creates otherwise', async () => {
  stub(route({ 'GET /kb/collections': () => json({ collections: [{ id: 'c1', name: 'clients-acme' }, { id: 'c2', name: 'Clients-Acme' }] }) }));
  assert.deepEqual(await ensureCollection('Clients-Acme'), { id: 'c2', name: 'Clients-Acme', created: false });
  assert.equal(calls.length, 1);

  stub(route({
    'GET /kb/collections': () => json({ collections: [{ id: 'c1', name: 'other' }] }),
    'POST /kb/collections': () => json({ id: 'c3', name: 'brain' }, 201),
  }));
  assert.deepEqual(await ensureCollection('brain'), { id: 'c3', name: 'brain', created: true });
  assert.deepEqual(JSON.parse(calls[1].body), { name: 'brain' });
});

test('ensureCollection handles a 409 race by listing again', async () => {
  let lists = 0;
  stub(route({
    'GET /kb/collections': () => json({ collections: ++lists === 1 ? [] : [{ id: 'c7', name: 'brain' }] }),
    'POST /kb/collections': () => json({ error: { type: 'conflict_error', code: 409 } }, 409),
  }));
  assert.deepEqual(await ensureCollection('brain'), { id: 'c7', name: 'brain', created: false });
  assert.equal(lists, 2);
});

test('ensureCollection and indexDocuments give the refused-key message on 401 and 403', async () => {
  for (const status of [401, 403]) {
    stub(() => json(`denied ${KEY}`, status));
    for (const fn of [() => ensureCollection('x'), () => indexDocuments('c1', [{ id: 'a', content: 'b' }])]) {
      await assert.rejects(fn(), (e) => e instanceof UserError && e.message.startsWith('The API key was refused') && !e.message.includes(KEY));
    }
  }
});
