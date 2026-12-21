import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { UserError } from '../wpengine.mjs';
import { startBot, formatReply, installSignalHandlers } from '../bot.mjs';

// ---- fakes ----
// One fake fetch serves both Slack (slack.com) and the AI API (api.ai.wpengine.com). `world.log` records the order of
// everything that happens, so tests can say "this came before that".

class FakeWebSocket {
  static instances = [];
  static log = null;
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.closed = false;
    this.listeners = {};
    FakeWebSocket.instances.push(this);
    FakeWebSocket.log?.push('socket open');
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  send(data) {
    this.sent.push(JSON.parse(data));
    FakeWebSocket.log?.push(`ack ${JSON.parse(data).envelope_id}`);
  }
  close() { this.closed = true; this.emit('close', {}); }
  emit(type, event) { for (const fn of this.listeners[type] ?? []) fn(event); }
  deliver(envelope) { this.emit('message', { data: JSON.stringify(envelope) }); }
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const events = (id, event) => ({ envelope_id: id, type: 'events_api', payload: { event } });
const mention = (over = {}) => ({ type: 'app_mention', user: 'U1', channel: 'C1', ts: '100.1', text: '<@UBOT> What are your hours?', ...over });
const direct = (over = {}) => ({ type: 'message', channel_type: 'im', user: 'U1', channel: 'D1', ts: '200.1', text: 'Do you sell gift cards?', ...over });
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

function makeWorld(options = {}) {
  const world = {
    log: [],
    posts: [],
    sent: [], // texts sent to the AI API
    deletedSessions: [],
    deletedAgents: [],
    sessions: new Map(), // id -> { events: [], turns: 0 }
    slackAuth: 'ok', // 'ok' | 'bad'
    appToken: 'ok',
    keyRefused: false,
    collections: [{ id: 'kb_1', updated_at: '2026-12-01T00:00:00Z', metadata: { site: { url: 'https://summitderm.example' } } }],
    // (question, turnNo) -> { text, citations?, hits?, fail? }
    reply: (question, turnNo) => ({ text: `Answer ${turnNo} to: ${question}` }),
    holdFirstSend: null, // a promise the first send waits for
    failSendWith: null, // status for POST .../events
    failPostWith: null, // Slack chat.postMessage error code
    ...options,
  };
  let sessionNo = 0;
  let eventNo = 0;
  let held = false;

  world.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const body = init.body ? JSON.parse(init.body) : null;

    if (u.host === 'slack.com') {
      const name = u.pathname.replace('/api/', '');
      if (name === 'auth.test') return json(world.slackAuth === 'ok' ? { ok: true, user_id: 'UBOT' } : { ok: false, error: world.slackAuth === 'swapped' ? 'not_allowed_token_type' : 'invalid_auth' });
      if (name === 'apps.connections.open') {
        world.log.push('slack connections.open');
        return json(world.appToken === 'ok' ? { ok: true, url: 'wss://wss.example/link' } : { ok: false, error: world.appToken === 'swapped' ? 'not_allowed_token_type' : 'invalid_auth' });
      }
      if (name === 'chat.postMessage') {
        if (world.failPostWith) return json({ ok: false, error: world.failPostWith });
        world.posts.push(body);
        world.log.push(`post ${body.text.slice(0, 20)}`);
        return json({ ok: true });
      }
      throw new Error(`unexpected Slack call ${name}`);
    }

    assert.equal(u.host, 'api.ai.wpengine.com');
    const path = u.pathname.replace('/v1', '');
    world.log.push(`ai ${method} ${path}`);
    if (world.keyRefused) return json({ error: 'nope' }, 401);
    if (method === 'GET' && path === '/kb/collections') return json({ collections: world.collections });
    if (method === 'POST' && path === '/agents') return json({ id: 'agent_1' });
    if (method === 'DELETE' && path.startsWith('/agents/')) { world.deletedAgents.push(path.split('/')[2]); return json(null, 204); }
    if (method === 'POST' && path === '/sessions') {
      const id = `sess_${++sessionNo}`;
      world.sessions.set(id, { events: [], turns: 0 });
      return json({ id });
    }
    const m = /^\/sessions\/([^/]+)(\/events)?$/.exec(path);
    if (m) {
      const session = world.sessions.get(m[1]);
      if (method === 'DELETE') { world.deletedSessions.push(m[1]); return json(null, 204); }
      if (method === 'GET' && !m[2]) return json({ usage: { credits_nano: session.turns * 2e9 } });
      if (method === 'POST') {
        const text = body.events[0].content[0].text;
        world.sent.push(text);
        if (world.holdFirstSend && !held) { held = true; await world.holdFirstSend; }
        if (world.failSendWith) return json({ error: 'boom' }, world.failSendWith);
        session.turns += 1;
        const userId = `evt_${++eventNo}`;
        session.events.push({ id: userId, type: 'user.message' });
        const r = world.reply(text, session.turns);
        if (r.hits) {
          session.events.push({ id: `evt_${++eventNo}`, type: 'agent.tool_use', content: [{ type: 'tool_use', id: `t${eventNo}`, name: 'search_knowledge_base_kb_1', input: { query: text } }] });
          session.events.push({ id: `evt_${++eventNo}`, type: 'user.tool_result', content: [{ type: 'tool_result', tool_use_id: `t${eventNo - 1}`, content: JSON.stringify({ citations: r.hits }) }] });
        }
        if (r.fail) session.events.push({ id: `evt_${++eventNo}`, type: 'session.error' });
        else {
          session.events.push({ id: `evt_${++eventNo}`, type: 'agent.message', content: [{ type: 'text', text: r.text, citations: (r.citations ?? []).map((c) => ({ document_title: c.title, document_uri: c.uri })) }] });
          session.events.push({ id: `evt_${++eventNo}`, type: 'session.status_idle', content: [{ stop_reason: 'end_turn' }] });
        }
        return json({ data: [{ id: userId }] });
      }
      if (method === 'GET' && m[2]) {
        const after = u.searchParams.get('after_id');
        const at = session.events.findIndex((e) => e.id === after);
        return json({ data: session.events.slice(at + 1) });
      }
    }
    throw new Error(`unexpected AI call ${method} ${path}`);
  };
  return world;
}

let realFetch;
let world;
let logged;
const log = { info: (m) => logged.info.push(m), warn: (m) => logged.warn.push(m), error: (m) => logged.error.push(m) };
const baseEnv = { SITE_URL: 'https://summitderm.example', SLACK_BOT_TOKEN: 'test-bot-token', SLACK_APP_TOKEN: 'test-app-token' };

beforeEach(() => {
  realFetch = globalThis.fetch;
  process.env.AI_API_KEY = 'test-ai-key';
  logged = { info: [], warn: [], error: [] };
  FakeWebSocket.instances = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
  FakeWebSocket.log = null;
  delete process.env.AI_API_KEY;
});

async function launch(options = {}, startOptions = {}) {
  world = makeWorld(options);
  globalThis.fetch = world.fetch;
  FakeWebSocket.log = world.log;
  const app = await startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, retryMs: 1, log, ...startOptions });
  const socket = () => FakeWebSocket.instances.at(-1);
  world.log.length = 0;
  return { app, socket };
}

// ---- sessions per thread ----

test('a mention opens a session for its thread, a follow-up reuses it, another thread gets its own', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('e1', mention()));
  await app.idle();
  socket().deliver(events('e2', mention({ ts: '100.2', thread_ts: '100.1', text: '<@UBOT> And on Sundays?' })));
  await app.idle();
  socket().deliver(events('e3', mention({ ts: '300.1', channel: 'C2' })));
  await app.idle();

  assert.equal(world.sessions.size, 2, 'two threads, two sessions');
  assert.equal(world.log.filter((l) => l === 'ai POST /sessions').length, 2);
  assert.deepEqual(world.posts.map((p) => p.thread_ts), ['100.1', '100.1', '300.1']);
  assert.deepEqual(world.posts.map((p) => p.channel), ['C1', 'C1', 'C2']);
  assert.equal(world.posts[0].text, 'Answer 1 to: What are your hours?', 'the bot mention is stripped from the question');
  // Review focus 2: the follow-up's reply is turn 2's answer only, not turn 1's text again.
  assert.equal(world.posts[1].text, 'Answer 2 to: And on Sundays?');
  assert.ok(!world.posts[1].text.includes('Answer 1'));
});

test('a direct message is answered in a thread keyed by its own ts', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('e1', direct()));
  await app.idle();
  assert.equal(world.posts.length, 1);
  assert.equal(world.posts[0].channel, 'D1');
  assert.equal(world.posts[0].thread_ts, '200.1');
  assert.equal(world.sent[0], 'Do you sell gift cards?');
});

test('a direct message inside a thread keeps that thread, and a mention elsewhere in the text stays', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('e1', direct({ ts: '200.1' })));
  socket().deliver(events('e2', direct({ ts: '200.2', thread_ts: '200.1', text: 'ask <@U9> too' })));
  await app.idle();
  assert.equal(world.sessions.size, 1);
  assert.equal(world.sent[1], 'ask <@U9> too');
});

// ---- acknowledgement ----

test('each envelope is acknowledged before any work starts', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('env-1', mention()));
  assert.deepEqual(socket().sent, [{ envelope_id: 'env-1' }], 'acked synchronously');
  await app.idle();
  const ack = world.log.indexOf('ack env-1');
  const firstAi = world.log.findIndex((l) => l.startsWith('ai '));
  assert.ok(ack >= 0 && firstAi > ack, `ack (${ack}) must come before the API call (${firstAi})`);
});

test('an envelope with nothing to answer is still acknowledged', async () => {
  const { socket } = await launch();
  socket().deliver({ envelope_id: 'env-x', type: 'events_api', payload: { event: { type: 'reaction_added' } } });
  assert.deepEqual(socket().sent, [{ envelope_id: 'env-x' }]);
});

// ---- reply text ----

test('the reply is the answer plus a From line for each citation, once per page', async () => {
  const { app, socket } = await launch({
    reply: () => ({
      text: 'We are open nine to five.',
      citations: [{ title: 'Hours', uri: 'https://summitderm.example/hours' }, { title: 'Hours again', uri: 'https://summitderm.example/hours' }, { title: 'Contact', uri: 'https://summitderm.example/contact' }],
      hits: [{ title: 'Ignored when cited', uri: 'https://summitderm.example/other' }],
    }),
  });
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.equal(world.posts[0].text, 'We are open nine to five.\nFrom: Hours · https://summitderm.example/hours\nFrom: Contact · https://summitderm.example/contact');
});

test('with no citation the reply names the top site page as Related', async () => {
  const { app, socket } = await launch({
    reply: () => ({ text: 'Mostly weekdays.', hits: [{ title: 'Hours', uri: 'https://summitderm.example/hours' }, { title: 'Contact', uri: 'https://summitderm.example/contact' }] }),
  });
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.equal(world.posts[0].text, 'Mostly weekdays.\nRelated: Hours · https://summitderm.example/hours');
});

test('with neither citation nor source the reply is the answer alone', () => {
  assert.equal(formatReply({ answer: 'Just this.', citations: [], sources: [] }), 'Just this.');
});

// ---- who the bot listens to ----

test('the bot ignores its own messages, bot messages, edits and channel chatter', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('a', direct({ user: 'UBOT' })));
  socket().deliver(events('b', direct({ bot_id: 'B123', user: undefined })));
  socket().deliver(events('c', mention({ user: 'UBOT' })));
  socket().deliver(events('d', mention({ bot_id: 'B123' })));
  socket().deliver(events('e', direct({ subtype: 'message_changed' })));
  socket().deliver(events('f', { type: 'message', channel_type: 'channel', user: 'U1', channel: 'C1', ts: '9.1', text: 'no mention here' }));
  await app.idle();
  assert.equal(world.sessions.size, 0);
  assert.equal(world.posts.length, 0);
  assert.equal(socket().sent.length, 6, 'all six were acknowledged');
});

// ---- failures ----

test('a failed turn posts an apology, logs the reason, and the next event is still answered', async () => {
  let n = 0;
  const { app, socket } = await launch({ reply: (q, turnNo) => (++n === 1 ? { fail: true } : { text: `Answer ${turnNo}` }) });
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.equal(world.posts[0].text, "Sorry, I couldn't answer that just now.");
  assert.ok(logged.error.some((m) => /session hit an error/.test(m)), logged.error.join('|'));
  socket().deliver(events('e2', mention({ ts: '100.2', thread_ts: '100.1' })));
  await app.idle();
  assert.equal(world.posts[1].text, 'Answer 2');
});

test('an API error on a turn is explained in the log and apologised for', async () => {
  const { app, socket } = await launch({ failSendWith: 500 });
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.equal(world.posts[0].text, "Sorry, I couldn't answer that just now.");
  assert.ok(logged.error.some((m) => /500/.test(m)));
  assert.ok(!logged.error.join('').includes('test-ai-key'));
});

test('a refused API key mid-run is explained as a refused key', async () => {
  const { app, socket } = await launch();
  world.keyRefused = true;
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.equal(world.posts[0].text, "Sorry, I couldn't answer that just now.");
  assert.ok(logged.error.some((m) => /API key was refused/.test(m)));
});

test('if Slack will not take the apology the bot logs it and carries on', async () => {
  const { app, socket } = await launch({ failSendWith: 500, failPostWith: 'channel_not_found' });
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.ok(logged.error.some((m) => /channel_not_found/.test(m)));
  socket().deliver(events('e2', mention({ ts: '1.2' })));
  await app.idle();
});

// ---- order within a thread ----

test('two quick messages in one thread run one turn after the other', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { app, socket } = await launch({ holdFirstSend: gate });
  socket().deliver(events('e1', mention({ text: '<@UBOT> first' })));
  socket().deliver(events('e2', mention({ ts: '100.2', thread_ts: '100.1', text: '<@UBOT> second' })));
  await tick(30);
  assert.deepEqual(world.sent, ['first'], 'the second waits while the first is in flight');
  release();
  await app.idle();
  assert.deepEqual(world.sent, ['first', 'second']);
  assert.deepEqual(world.posts.map((p) => p.text), ['Answer 1 to: first', 'Answer 2 to: second']);
  assert.equal(world.sessions.size, 1);
});

test('threads do not wait for each other', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { app, socket } = await launch({ holdFirstSend: gate });
  socket().deliver(events('e1', mention({ text: '<@UBOT> slow' })));
  socket().deliver(events('e2', mention({ ts: '500.1', text: '<@UBOT> quick' })));
  await tick(30);
  assert.ok(world.sent.includes('quick'));
  release();
  await app.idle();
});

// ---- credits ----

test('credits and seconds for each answered question are logged to the console, not posted', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('e1', mention()));
  await app.idle();
  assert.ok(logged.info.some((m) => /2 credits/.test(m) && /\d+(\.\d)?s/.test(m)), logged.info.join('|'));
  assert.ok(!/credits/.test(world.posts[0].text));
});

// ---- reconnecting ----

test('a disconnect envelope opens a new socket, keeps the sessions, and keeps answering', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('e1', mention()));
  await app.idle();
  const first = socket();
  first.deliver({ type: 'disconnect', reason: 'refresh_requested', envelope_id: 'bye' });
  await tick();
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.ok(first.closed);
  socket().deliver(events('e2', mention({ ts: '100.2', thread_ts: '100.1' })));
  await app.idle();
  assert.equal(world.sessions.size, 1, 'same session after the reconnect');
  assert.equal(world.posts.at(-1).text, 'Answer 2 to: What are your hours?');
});

test('an unexpected close reconnects', async () => {
  await launch();
  FakeWebSocket.instances[0].emit('close', {});
  await tick(30);
  assert.equal(FakeWebSocket.instances.length, 2);
});

test('the socket address is never logged', async () => {
  const { app, socket } = await launch();
  socket().deliver({ type: 'disconnect', envelope_id: 'x' });
  await tick();
  await app.idle();
  const everything = [...logged.info, ...logged.warn, ...logged.error].join('\n');
  assert.ok(!everything.includes('wss.example'));
});

// ---- shutdown ----

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`${signal} closes the socket and deletes every session and the agent`, async () => {
    const { app, socket } = await launch();
    socket().deliver(events('e1', mention()));
    socket().deliver(events('e2', mention({ ts: '300.1' })));
    await app.idle();
    const proc = new EventEmitter();
    const exits = [];
    installSignalHandlers(app, { proc, exit: (c) => exits.push(c), log });
    assert.ok(['SIGINT', 'SIGTERM', 'SIGHUP'].every((s) => proc.listenerCount(s) === 1));
    const socketUsed = socket();
    proc.emit(signal);
    await app.stopped;
    assert.deepEqual(world.deletedSessions.sort(), ['sess_1', 'sess_2']);
    assert.deepEqual(world.deletedAgents, ['agent_1']);
    assert.ok(socketUsed.closed);
    assert.deepEqual(exits, [code]);
  });
}

test('a signal while a thread is still opening its session does not leave that session behind', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { app, socket } = await launch({ holdFirstSend: gate });
  socket().deliver(events('e1', mention()));
  await tick(20); // the session is open, the turn is waiting
  const proc = new EventEmitter();
  installSignalHandlers(app, { proc, exit: () => {}, log });
  proc.emit('SIGINT');
  release();
  await app.stopped;
  assert.deepEqual(world.deletedSessions, ['sess_1']);
});

test('a failed delete is reported and the rest are still deleted', async () => {
  const { app, socket } = await launch();
  socket().deliver(events('e1', mention()));
  socket().deliver(events('e2', mention({ ts: '300.1' })));
  await app.idle();
  const inner = globalThis.fetch;
  globalThis.fetch = async (url, init) => (init?.method === 'DELETE' && String(url).includes('sess_1') ? json({ error: 'x' }, 500) : inner(url, init));
  await app.stop();
  assert.deepEqual(world.deletedSessions, ['sess_2']);
  assert.deepEqual(world.deletedAgents, ['agent_1']);
  assert.ok(logged.warn.some((m) => m.includes('sess_1')));
});

// ---- startup ----

test('a refused API key stops startup and names the setting', async () => {
  world = makeWorld({ keyRefused: true });
  globalThis.fetch = world.fetch;
  await assert.rejects(
    startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, log }),
    (e) => e instanceof UserError && /AI_API_KEY/.test(e.message) && /Full access/.test(e.message),
  );
  assert.equal(FakeWebSocket.instances.length, 0);
});

test('a refused Slack bot token stops startup and says where to get it', async () => {
  world = makeWorld({ slackAuth: 'bad' });
  globalThis.fetch = world.fetch;
  await assert.rejects(
    startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, log }),
    (e) => e instanceof UserError && /SLACK_BOT_TOKEN/.test(e.message) && /OAuth & Permissions/.test(e.message) && !e.message.includes('test-bot-token'),
  );
  assert.ok(!world.log.some((l) => l.includes('POST /agents')), 'no agent made');
});

test('a refused Slack app token stops startup, names the fix, and deletes the agent it made', async () => {
  world = makeWorld({ appToken: 'bad' });
  globalThis.fetch = world.fetch;
  await assert.rejects(
    startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, log }),
    (e) => e instanceof UserError && /SLACK_APP_TOKEN/.test(e.message) && /connections:write/.test(e.message) && !e.message.includes('test-app-token'),
  );
  assert.deepEqual(world.deletedAgents, ['agent_1']);
});

test('a swapped bot token (wrong token type from auth.test) names SLACK_BOT_TOKEN', async () => {
  world = makeWorld({ slackAuth: 'swapped' });
  globalThis.fetch = world.fetch;
  await assert.rejects(
    startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, log }),
    (e) => e instanceof UserError && /SLACK_BOT_TOKEN/.test(e.message) && /xoxb-/.test(e.message),
  );
});

test('a swapped app token (wrong token type from apps.connections.open) names SLACK_APP_TOKEN', async () => {
  world = makeWorld({ appToken: 'swapped' });
  globalThis.fetch = world.fetch;
  await assert.rejects(
    startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, log }),
    (e) => e instanceof UserError && /SLACK_APP_TOKEN/.test(e.message) && /xapp-/.test(e.message) && /connections:write/.test(e.message),
  );
  assert.deepEqual(world.deletedAgents, ['agent_1']);
});

test('missing settings are named', async () => {
  for (const name of ['SITE_URL', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN']) {
    const env = { ...baseEnv, [name]: '' };
    await assert.rejects(startBot({ env, log }), (e) => e instanceof UserError && e.message.includes(name));
  }
});

test('a site with no knowledge base stops startup with the fix', async () => {
  world = makeWorld({ collections: [] });
  globalThis.fetch = world.fetch;
  await assert.rejects(
    startBot({ env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, log }),
    (e) => e instanceof UserError && /No knowledge base found/.test(e.message),
  );
});

test('with several knowledge bases for the site, the one used is named', async () => {
  const site = { site: { url: 'https://summitderm.example' } };
  const { app } = await launch({ collections: [
    { id: 'kb_old', updated_at: '2026-01-01T00:00:00Z', metadata: site },
    { id: 'kb_new', updated_at: '2026-12-01T00:00:00Z', metadata: site },
  ] });
  assert.ok(logged.info.some((m) => m === 'Note: 1 other knowledge base matches this URL. Using the most recently updated one (id kb_new).'), logged.info.join('|'));
  await app.stop();
});

// ---- final review fixes ----

test('Slack control characters in an answer, title and uri are escaped so the reply pings nobody', async () => {
  const { app, socket } = await launch({
    reply: () => ({ text: 'Hi <!channel> and <@U123> & co', citations: [{ title: 'A <b> page', uri: 'https://summitderm.example/a?x=1&y=2' }] }),
  });
  socket().deliver(events('e1', mention()));
  await app.idle();
  const text = world.posts[0].text;
  assert.ok(text.startsWith('Hi &lt;!channel&gt; and &lt;@U123&gt; &amp; co'), text);
  assert.ok(text.includes('From: A &lt;b&gt; page · https://summitderm.example/a?x=1&amp;y=2'), text);
  assert.ok(!/<[!@]/.test(text));
  assert.equal(formatReply({ answer: '<!here>', sources: [{ title: 'T<', uri: 'u&' }] }), '&lt;!here&gt;\nRelated: T&lt; · u&amp;');
});

test('a signal after the agent exists but before the socket opens deletes the agent and exits with the signal code', async () => {
  world = makeWorld();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const inner = world.fetch;
  globalThis.fetch = world.fetch = async (url, init) => {
    if (new URL(url).pathname === '/api/apps.connections.open') { world.log.push('holding connections.open'); await gate; }
    return inner(url, init);
  };
  FakeWebSocket.log = world.log;
  const proc = new EventEmitter();
  const exits = [];
  const holder = { stop: async () => {} };
  installSignalHandlers(holder, { proc, exit: (c) => exits.push(c), log });
  const starting = startBot({
    env: baseEnv, fetchImpl: world.fetch, WebSocketImpl: FakeWebSocket, pollMs: 0, retryMs: 1, log,
    onStop: (stop) => { holder.stop = stop; },
  });
  while (!world.log.includes('holding connections.open')) await tick(1);
  assert.ok(world.log.includes('ai POST /agents'), 'the agent exists');
  proc.emit('SIGTERM');
  await tick(20);
  release();
  await starting.catch(() => {});
  assert.deepEqual(world.deletedAgents, ['agent_1']);
  assert.deepEqual(exits, [143]);
});

test('a signal before the agent exists just exits', async () => {
  const proc = new EventEmitter();
  const exits = [];
  installSignalHandlers({ stop: async () => {} }, { proc, exit: (c) => exits.push(c), log });
  proc.emit('SIGINT');
  await tick(5);
  assert.deepEqual(exits, [130]);
});
