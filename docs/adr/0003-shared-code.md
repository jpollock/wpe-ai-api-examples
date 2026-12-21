# 0003. Shared code: none between folders, and with wpe-ai-sample

## Status
Accepted (agreed by the maintainer, 2026-12-18)
Amendment 1: Accepted (2026-12-18, maintainer)

## Date
2026-12-18

## Context
Staff will copy one example folder into their own project. A folder that imports from a sibling or a root package can't be copied. The unpublished `wpe-ai-sample` has a token store and sign-in code (`packages/*` at `ab1fea0`) that later waves may want. Decision 4 freezes `wpe-ai-sample` and lets this repo reuse its parts.

## Decision
- Each place folder is self-contained: its own `wpengine.mjs`, zero dependencies, no imports from another folder. `chatbot-tester/cli/` and `content-gaps/cli/` each carry a copy of the helpers. The duplication is deliberate.
- The helper contract is the same in every copy (`<id>/cli/wpengine.mjs`):
  - `api(method, path, body?) -> Promise<any>`: base `https://api.ai.wpengine.com/v1`, bearer `process.env.AI_API_KEY`. Throws `ApiError {status, path, message}`. The message never includes the key.
  - `findKnowledgeBase(siteUrl) -> Promise<{ id, url, updatedAt, others: number }>`: normalises the host, picks the most recently updated match, reports `others`. Throws `UserError` when nothing matches.
  - `createBot`, `deleteBot`, `ask`, `chat`: same contracts as the agency console's `examples/chatbot-test/wpengine.mjs` at `ac3044d`.
  - `UserError`: caught at the top of each script. It prints `message` only and exits 1.
- `content-gaps/server/` is a separate place folder. It is self-contained too and does not import from `content-gaps/cli/`. `startServer` is described in ADR 0001.
- Wave 1 uses an API key only, so nothing is copied from `wpe-ai-sample`.
- Wave 3 (the alt-text CLI and sign-in) gets its own ADR before any code. It decides whether to lift the token store and refresh code from `wpe-ai-sample` at `ab1fea0`, and how that lift is recorded.
- `wpe-ai-sample` stays frozen (design decision). No change is made there for this repo.

## Consequences
- A fix to a helper is made in each copy. A test in each copy covers the same contract, so drift shows up as a failing test.
- A copied folder runs with Node alone.
- The two wave 1 copies of `wpengine.mjs` can differ over time. If that becomes a cost, a later ADR can add a sync check. This ADR does not.
- Code lifted from the agency console is recorded in the folder's README with its commit.

## Alternatives considered
- A shared `packages/` folder imported by each example. Rejected: a staff member copying one folder would get a broken import.
- A published npm package. Rejected: it adds a dependency and a release process for about 100 lines.
- Depend on `wpe-ai-sample`. Rejected: it is frozen, its main is ahead of its private mirror, and it carries an unagreed writes proposal.

## Amendment 1 (2026-12-18, agreed by the maintainer): wave 2 helper contract
Status: Accepted (2026-12-18, maintainer)

Wave 2 needs knowledge base writes (`agency-brain`) and several turns in one session (`slack-answers`). The live probe of 2026-12-18 (recorded in the maintainer's private notes, not here) settled the API shapes below. Wave 2 uses an API key only, so nothing is copied from `wpe-ai-sample`.

### Where the copies live
The helper contract applies to every `wpengine.mjs` in a place folder (`<id>/<place>/wpengine.mjs`), not only `<id>/cli/`. Wave 2 adds `agency-brain/cli/` and `slack-answers/slack-bot/` (ADR 0001, Amendment 1).

### Byte-identical copies
Every copy is byte-identical. A change is made once and copied to every folder. This replaces the Consequences line saying the copies can differ over time and that this ADR adds no sync check: the repo check now covers every `*/*/wpengine.mjs` it finds, not just the two wave 1 paths (ADR 0004, Amendment 2).

### Additions to the contract
- `ensureCollection(name) -> Promise<{ id, name, created: boolean }>`: lists `GET /kb/collections` and reuses a collection whose name matches exactly. Otherwise it creates one with `POST /kb/collections {name}`. The API trims names and compares them case-sensitively, and a duplicate create returns 409 `conflict_error`, so callers normalise names themselves (the brain lower-cases client names).
- `indexDocuments(collectionId, docs) -> Promise<Array<{ id, result, status, error? }>>`: `docs` is `[{ id, content, title?, uri?, type? }]`. It posts to `POST /kb/collections/{id}/documents/bulk` in batches of 100 and returns one result per document, in order. A batch answers HTTP 200 even when items fail, so the helper reads each item's `status` and never treats the 200 as success for every item. `result` is `created`, `updated` or `unchanged`. A document id must not contain `/`: the API rejects such an item with status 400, and callers use ids without it (the brain uses a hash of the file path). Re-posting the same id replaces the document.
- `openSession(agentId) -> Promise<{ id }>`: `POST /sessions {agent}`.
- `turn(sessionId, text, { pollMs = 1000 } = {}) -> Promise<{ answer, citations, sources, credits, seconds }>`: sends one `user.message` and waits for that turn only.
  - It records the `user.message` event id from the send response, then polls `GET /sessions/{id}/events?after_id=<that id>&limit=100`.
  - It finishes when that filtered list holds a `session.status_idle` event, and fails on a `session.error` event. These agents have no client tools, so an idle whose `stop_reason` isn't `end_turn` is also a failure that names the reason.
  - `answer` joins the text of the `agent.message` events in that filtered list only.
  - `seconds` is the elapsed wall-clock time from just before the send to the poll that sees the idle event, excluding the credits read, rounded to one decimal.
  - `credits` is what this turn added: the session's `usage.credits_nano` from `GET /sessions/{id}` after the turn, minus the value read before the send, divided by 1e9. The `usage` on the idle event is a smaller, partial figure and is not used.
  - Polling stops after 90 tries with an error naming the wait.
- `closeSession(sessionId) -> Promise<void>`: `DELETE /sessions/{id}`.
- `citations: [{ title, uri }]` comes from the `citations` on `agent.message` text blocks (`document_title`, `document_uri`), returned as given. It is often absent even when a search ran, so an empty array doesn't mean the answer had no source. A citation carries no collection id.
- `sources: [{ collectionId, title, uri }]` comes from `agent.tool_use` events named `search_knowledge_base_<collection_id>`, each paired with a `user.tool_result`. The pairing key: a tool_result content block (`type`, `content`, `tool_use_id`) belongs to the tool_use whose content block (`id`, `name`, `type`, `input`, `extra_content`) has an `id` equal to its `tool_use_id`. The tool name gives `collectionId`, and the result's hits give `title` and `uri`. A tool_result with no matching tool_use, or with content that doesn't parse, adds no sources and doesn't fail the turn. Duplicates are dropped, and order follows the hits. The hit shape inside the result content (`{"citations":[{id, title, uri, …}]}`) is inferred from truncated probe output; the build confirms it from a real response. This is the only way to tell which collection an answer drew on.
- `ask(bot, question)` is built from `openSession`, `turn` and `closeSession` (the session is closed in a `finally`). It keeps `searches` and also returns `citations` and `sources`.
- `createBot(model, instructions, knowledgeBase)` also accepts `{ collectionIds: string[] }` as its third argument, giving one `knowledge_base` tool per collection id. A knowledge base from `findKnowledgeBase` (`{ id }`) works as before.

### The wave 1 wait
The wave 1 `ask()` waits for any `session.status_idle` in the full event list and reads every `agent.message` in it. That is only correct for one turn per session, which is how wave 1 uses it. On a second turn, the first turn's idle is already in the list, so it would return at once with the earlier text. `turn()` exists to fix this, and `ask()` moves onto it.

### Consequences
- Because the copies are byte-identical, the one helper test (`chatbot-tester/cli/test/wpengine.test.mjs`) covers them all. It adds cases for turn detection with an event list that already holds an earlier turn, per-item failures inside a 200 bulk response, and an answer with no citations but with sources.
- The new functions are written in this repo, not lifted. The README lift note for the agency console code stays as it is.
