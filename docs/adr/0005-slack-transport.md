# 0005. Slack transport: Socket Mode, no SDK

## Status
Accepted (2026-12-18, maintainer)

## Date
2026-12-18

## Context
`slack-answers/slack-bot/` answers questions in Slack from one site's knowledge base, and keeps follow-ups in a thread in context. Staff run it on their own machine. The repo allows no runtime dependencies (ADR 0001), and each place folder must run with Node alone once copied (ADR 0003). Slack offers two ways to receive events: an HTTP endpoint that Slack calls (the Events API), or a WebSocket that the app opens itself (Socket Mode). The AI API holds context per session, and the helper's `turn()` waits for one turn at a time (ADR 0003, Amendment 1).

## Decision
### Connection
- Socket Mode. At start, the bot calls `apps.connections.open` on Slack's Web API (`slack.com/api/…`) with the app-level token (`SLACK_APP_TOKEN`, scope `connections:write`). It opens the returned URL with Node's global `WebSocket`. Node 22 has it built in.
- The bot acknowledges every envelope by sending back its `envelope_id` before doing any work. Answers take seconds, and Slack redelivers envelopes that aren't acknowledged quickly.
- When Slack sends a `disconnect` envelope, or the socket closes without one, the bot calls `apps.connections.open` again and opens a new socket. The agent and the open sessions are kept, because the process is still running.

### Events and replies
- The bot handles `app_mention` events and direct messages (`message` events in an `im` channel). It ignores its own messages (its user id comes from `auth.test` at start), any event with a `bot_id`, and message subtypes such as edits and joins.
- It replies with `chat.postMessage`, using the bot token (`SLACK_BOT_TOKEN`), in the thread: `thread_ts` is the event's `thread_ts`, or its `ts` when the message starts a thread.
- A refused Slack token stops the bot with one line naming which token to fix. It never prints a token.

### Agent and sessions
- One agent per bot process, made at start with `createBot` on the knowledge base that `findKnowledgeBase(SITE_URL)` finds. One bot serves one site.
- One AI API session per Slack thread, keyed by `thread_ts` and held in memory. The first message in a thread opens it (`openSession`), and later messages in that thread reuse it through `turn()`.
- Messages in one thread are answered one at a time, in order, because `turn()` tracks a single turn per session. Different threads run independently.

### Exit
- On SIGINT, SIGTERM and SIGHUP the bot closes the socket, deletes every open session (`closeSession`) and deletes the agent, then exits. A failed delete is reported, and doesn't hide the first error.

### Not used
- No Slack SDK, no public URL, no signing secret, and no persistence across restarts.
- The app is created from `manifest.example.json`, with the minimum bot scopes `app_mentions:read`, `chat:write` and `im:history`, the `app_mention` and `message.im` events, and Socket Mode on.

## Consequences
- Threads don't survive a restart. After a restart, a follow-up in an old thread opens a new session without the earlier turns.
- In a channel, each follow-up in a thread mentions the bot. Without the `channels:history` scope the bot sees only mentions there, which keeps it out of channel traffic. In a direct message, every message reaches it.
- One bot is one site. A second site needs a second process with its own `SITE_URL` (and, in practice, its own Slack app).
- The bot must stay running on a machine with outbound internet access. Nothing reaches it from outside, so it needs no hosting, tunnel or firewall change.
- Sessions stay open until the process exits, so each thread's history (and its context) grows for as long as the bot runs. Credits are charged per turn.
- If an acknowledgement is lost, Slack may redeliver an envelope and the bot may answer twice. This is accepted for an example.
- The Slack client code (`slack.mjs`) is a few small functions written against Slack's documented Web API and Socket Mode envelopes. A Slack protocol change is fixed there, not by upgrading a package.

## Alternatives considered
- Slack's Bolt SDK. Rejected: it is a runtime dependency, which the repo doesn't allow (ADR 0001), and a copied folder would need `npm install`.
- The Events API over HTTP. Rejected: Slack must reach a public URL, which means hosting or a tunnel plus request signing, for a bot staff run on a laptop.
- Saving the thread-to-session map to a file so threads survive restarts. Rejected: sessions left behind by a crash would keep existing on the account, and the example would carry state files. A restart losing context is easy to explain.
- One session per message. Rejected: follow-ups in a thread would lose context, which is the point of the bot.
