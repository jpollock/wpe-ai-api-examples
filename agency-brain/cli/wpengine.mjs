// The few WP Engine AI API calls this example uses.
// Lifted from the unpublished agency console's examples/chatbot-test/wpengine.mjs at ac3044d.

const API = 'https://api.ai.wpengine.com/v1';

export const KEY_HELP = 'Set AI_API_KEY in .env (copy .env.example). It needs Full access.';
export const REFUSED = 'The API key was refused. Check AI_API_KEY in .env (it needs Full access).';

// A problem the person running the script can fix. The script prints the message only.
export class UserError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserError';
  }
}

// A session ended in a way that is not an answer: an error event, or a stop that needs a client tool.
export class SessionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SessionError';
  }
}

export class ApiError extends Error {
  constructor(status, path, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.path = path;
  }
}

const redact = (text) => {
  const key = process.env.AI_API_KEY;
  return key ? String(text).split(key).join('[key]') : String(text);
};

export async function api(method, path, body) {
  const key = process.env.AI_API_KEY;
  if (!key) throw new UserError(KEY_HELP);
  // WP Engine AI: the request leaves here (API key).
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, path, redact(`${method} ${path} failed: ${res.status} ${text.slice(0, 300)}`));
  return text ? JSON.parse(text) : null;
}

// A refused key is the most common setup problem, so say what to do about it.
export function explain(error) {
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return new UserError(REFUSED);
  return error;
}

// Accept a bare host or a URL and keep only the host.
export function normaliseHost(site) {
  const text = String(site).trim();
  return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).host.toLowerCase();
}

// Send one message to a model. No website involved.
export async function chat(model, instructions, message) {
  const { choices } = await api('POST', '/chat/completions', {
    model,
    max_tokens: 2000, // some models think before they reply, and that counts too
    messages: [
      { role: 'system', content: instructions },
      { role: 'user', content: message },
    ],
  });
  const reply = choices[0].message.content?.trim();
  if (!reply) throw new Error(`${model} sent back an empty reply. Try again.`);
  return reply;
}

// Find a site's knowledge base: the searchable copy of what it has published.
export async function findKnowledgeBase(siteUrl) {
  const host = normaliseHost(siteUrl);
  let collections;
  try {
    ({ collections } = await api('GET', '/kb/collections'));
  } catch (error) {
    throw explain(error);
  }
  const hostOf = (c) => {
    try { return normaliseHost(c.metadata.site.url); } catch { return null; }
  };
  // A site can have leftovers from an earlier setup, so take the one updated most recently.
  const matches = collections
    .filter((c) => hostOf(c) === host)
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  if (!matches.length) {
    throw new UserError(`No knowledge base found for https://${host}. Turn the knowledge base on for that site, or check the URL.`);
  }
  const [found] = matches;
  return { id: found.id, url: found.metadata.site.url, updatedAt: found.updated_at, others: matches.length - 1 };
}

// Make a bot: a model, its instructions, and what it can search.
// The third argument is a knowledge base from findKnowledgeBase ({ id }) or { collectionIds: [...] }.
export function createBot(model, instructions, knowledgeBase) {
  const ids = knowledgeBase.collectionIds ?? [knowledgeBase.id];
  return api('POST', '/agents', {
    name: `chatbot-test-${model.split('/')[1]}-${Date.now()}`,
    model,
    system_prompt: instructions,
    tools: ids.map((collection_id) => ({ type: 'knowledge_base', collection_id })),
  });
}

export const deleteBot = (bot) => api('DELETE', `/agents/${bot.id}`);

// api() with a refused key turned into the message that says what to do.
async function call(method, path, body) {
  try {
    return await api(method, path, body);
  } catch (error) {
    throw explain(error);
  }
}

// Find a collection by exact name (the API trims names and compares case-sensitively), or make it.
export async function ensureCollection(name) {
  const find = async () => (await call('GET', '/kb/collections')).collections.find((c) => c.name === name);
  const existing = await find();
  if (existing) return { id: existing.id, name: existing.name, created: false };
  try {
    const made = await call('POST', '/kb/collections', { name });
    return { id: made.id, name: made.name, created: true };
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    const raced = await find(); // someone else made it between our list and our create
    if (!raced) throw error;
    return { id: raced.id, name: raced.name, created: false };
  }
}

// Add or replace documents, 100 to a request. A batch answers 200 even when items fail,
// so each item's own status is reported: { id, result, status, error? }. Nothing throws for a bad item.
export async function indexDocuments(collectionId, docs) {
  const out = [];
  for (let i = 0; i < docs.length; i += 100) {
    const batch = docs.slice(i, i + 100);
    const { items = [] } = (await call('POST', `/kb/collections/${collectionId}/documents/bulk`, { documents: batch })) ?? {};
    batch.forEach((doc, n) => {
      const item = items[n]?.id === doc.id ? items[n] : items.find((it) => it.id === doc.id);
      if (!item) return out.push({ id: doc.id, result: undefined, status: 0, error: 'no result came back for this document' });
      const row = { id: doc.id, result: item.result, status: item.status };
      if (item.error !== undefined) row.error = item.error;
      out.push(row);
    });
  }
  return out;
}

// The session functions throw ApiError as ask() always did; callers pass it through explain() if they want the refused-key message.
export async function openSession(agentId) {
  const { id } = await api('POST', '/sessions', { agent: agentId });
  return { id };
}

export async function closeSession(sessionId) {
  await api('DELETE', `/sessions/${sessionId}`);
}

// Parse what one search returned. Anything unexpected means no hits, never a failure.
function parseHits(content) {
  try {
    const raw = Array.isArray(content) ? content.map((b) => b?.text ?? '').join('') : content;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(parsed?.citations) ? parsed.citations : [];
  } catch {
    return [];
  }
}

// Which collection each answer drew on: pair every search tool_use with its tool_result by tool_use_id.
function readSources(events) {
  const searches = new Map(); // tool_use id -> collection id
  for (const event of events) {
    if (event.type !== 'agent.tool_use') continue;
    for (const block of event.content ?? []) {
      const match = /^search_knowledge_base_(.+)$/.exec(block.name ?? '');
      if (match && block.id) searches.set(block.id, match[1]);
    }
  }
  const sources = [];
  const seen = new Set();
  for (const event of events) {
    if (event.type !== 'user.tool_result') continue;
    for (const block of event.content ?? []) {
      const collectionId = searches.get(block.tool_use_id);
      if (!collectionId) continue;
      for (const hit of parseHits(block.content)) {
        const key = JSON.stringify([collectionId, hit.title, hit.uri]);
        if (seen.has(key)) continue;
        seen.add(key);
        sources.push({ collectionId, title: hit.title, uri: hit.uri });
      }
    }
  }
  return sources;
}

// Send one message and wait for that turn only: events after our own user.message, not the whole session.
export async function turn(sessionId, text, { pollMs = 1000 } = {}) {
  const before = (await api('GET', `/sessions/${sessionId}`)).usage.credits_nano;
  const started = Date.now();
  const sent = await api('POST', `/sessions/${sessionId}/events`, {
    events: [{ type: 'user.message', content: [{ type: 'text', text }] }],
  });
  const sentId = sent?.data?.[0]?.id;
  if (!sentId) throw new SessionError('The API did not say which event was sent, so the reply cannot be found.');

  for (let tries = 0; tries < 90; tries++) {
    if (pollMs > 0) await new Promise((resolve) => setTimeout(resolve, pollMs));
    const { data: events } = await api('GET', `/sessions/${sessionId}/events?after_id=${encodeURIComponent(sentId)}&limit=100`);
    if (events.some((e) => e.type === 'session.error')) throw new SessionError(`The session hit an error on: ${text}`);
    const done = events.find((e) => e.type === 'session.status_idle');
    if (!done) continue;
    const reason = done.content?.[0]?.stop_reason;
    if (reason !== 'end_turn') throw new SessionError(`The session stopped without an answer (stop reason: ${reason ?? 'none'}) on: ${text}`);

    const seconds = Math.round((Date.now() - started) / 100) / 10;
    const after = (await api('GET', `/sessions/${sessionId}`)).usage.credits_nano;
    const parts = events.filter((e) => e.type === 'agent.message').flatMap((e) => e.content ?? []);
    return {
      answer: parts.map((part) => part.text ?? '').join('\n').trim(),
      citations: parts.flatMap((part) => part.citations ?? []).map((c) => ({ title: c.document_title, uri: c.document_uri })),
      sources: readSources(events),
      searches: events.filter((e) => e.type === 'agent.tool_use').flatMap((e) => e.content ?? []).map((b) => b.input?.query).filter(Boolean),
      credits: (after - before) / 1e9, // what this turn added: the model, its searches and the agent turn
      seconds,
    };
  }
  throw new SessionError(`No answer after ${Math.round((90 * pollMs) / 1000)} seconds: ${text}`);
}

// Ask a bot one question in a fresh session and wait for its answer.
export async function ask(bot, question, { pollMs = 1000 } = {}) {
  const session = await openSession(bot.id);
  try {
    return await turn(session.id, question, { pollMs });
  } finally {
    await closeSession(session.id);
  }
}
