// The small part of Slack this bot needs: Socket Mode to receive events, chat.postMessage to reply.
// No Slack library. Written against Slack's documented Web API and Socket Mode envelopes (ADR 0005).

const SLACK_API = 'https://slack.com/api/';

// Slack answered ok:false. `error` is Slack's own code, for example "invalid_auth". It never holds a token.
export class SlackError extends Error {
  constructor(method, error) {
    super(`Slack ${method} failed: ${error}`);
    this.name = 'SlackError';
    this.method = method;
    this.error = error;
  }
}

async function slackCall(method, token, body, fetchImpl) {
  const res = await fetchImpl(SLACK_API + method, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': body ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data;
  try {
    data = await res.json();
  } catch {
    throw new SlackError(method, `HTTP ${res.status}`);
  }
  if (!data?.ok) throw new SlackError(method, data?.error ?? `HTTP ${res.status}`);
  return data;
}

// Who the bot token belongs to. `user_id` is the bot's own user id.
export const authTest = ({ botToken, fetchImpl = globalThis.fetch }) => slackCall('auth.test', botToken, null, fetchImpl);

// Reply in a thread. `thread_ts` is the parent message's timestamp.
export const postReply = ({ botToken, channel, thread_ts, text, fetchImpl = globalThis.fetch }) =>
  slackCall('chat.postMessage', botToken, { channel, thread_ts, text }, fetchImpl);

// Open a Socket Mode connection and hand each event to onEvent(event, envelope).
// Each envelope is acknowledged before onEvent runs. When Slack says "disconnect", or the socket closes
// on its own, it opens a new one. The socket address carries a ticket, so it is never logged.
// Resolves once the first address is obtained, so a refused app token rejects here with a SlackError.
export async function connect({
  appToken, onEvent, onError = () => {}, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, retryMs = 1000,
}) {
  let current = null;
  let closed = false;
  let delay = retryMs;
  let retryTimer = null;

  const open = async () => {
    const { url } = await slackCall('apps.connections.open', appToken, null, fetchImpl);
    if (closed) return;
    const sock = new WebSocketImpl(url);
    current = sock;
    sock.addEventListener('open', () => { delay = retryMs; });
    sock.addEventListener('message', (message) => receive(sock, message));
    sock.addEventListener('close', () => { if (sock === current && !closed) retry(); });
    sock.addEventListener('error', () => {}); // a failed socket also closes, and the close reconnects
  };

  const retry = () => {
    current = null;
    retryTimer = setTimeout(async () => {
      try {
        await open();
      } catch (error) {
        onError(error);
        if (!closed) retry();
      }
    }, delay);
    delay = Math.min(delay * 2, 30000);
  };

  const receive = (sock, message) => {
    if (sock !== current) return;
    let envelope;
    try {
      envelope = JSON.parse(typeof message.data === 'string' ? message.data : String(message.data));
    } catch {
      return;
    }
    if (envelope.envelope_id) sock.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
    if (envelope.type === 'disconnect') {
      current = null;
      try { sock.close(); } catch { /* already closed */ }
      retryNow();
    } else if (envelope.type === 'events_api' && envelope.payload?.event) {
      try {
        Promise.resolve(onEvent(envelope.payload.event, envelope)).catch(onError);
      } catch (error) {
        onError(error);
      }
    }
  };

  const retryNow = () => {
    open().catch((error) => {
      onError(error);
      if (!closed) retry();
    });
  };

  await open();
  return {
    close() {
      closed = true;
      clearTimeout(retryTimer);
      const sock = current;
      current = null;
      try { sock?.close(); } catch { /* already closed */ }
    },
  };
}
