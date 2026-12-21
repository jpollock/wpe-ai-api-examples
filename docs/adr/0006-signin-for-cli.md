# 0006. Sign-in for the alt-text CLI: MCP OAuth, lifted from wpe-ai-sample

## Status
Accepted (2026-12-20, maintainer)
Amendment 1: Accepted (2026-12-20, maintainer)

## Date
2026-12-20

## Context
`alt-text-sweep/cli/` is the agency place for alt text. An operator runs it across the sites they can reach, on their own sign-in (credential `signin`, ADR 0002). It reports missing alt text per site and asks each site to queue suggestions for review. ADR 0003 left this open: wave 3 gets its own ADR before any code, deciding whether to lift the token store and refresh code from `wpe-ai-sample` at `ab1fea0`, and how the lift is recorded. This ADR settles that item.

The unpublished `wpe-ai-sample` (frozen, design decision) has a verified sign-in: discovery, a registration order, PKCE on a loopback port, a token store and a cross-process refresh lock (its ADR 0003 and Amendment 1). It is TypeScript run through `tsx`, and it uses the MCP SDK for discovery and transport. This repo allows no runtime dependencies, and a copied folder must run with Node alone (ADR 0001, ADR 0003).

Two platform facts shape the design:
- Ability tools need the operator's own WordPress account connected to each site.
- Sign-in tokens are accepted on `/v1/mcp` and refused on the REST routes, so the CLI can't call `/v1/images/alt-text` itself.

## Decision
### Lifted, not imported
- `signin.mjs` and `mcp.mjs` are zero-dependency ES modules ported from the sample's `packages/client/auth.ts`, `store.ts`, `lock.ts`, `config.ts` and `mcp.ts`, and the opener and exit codes in `apps/cli/wpe-sample.ts`, at `ab1fea0`. Nothing is imported from the sample, and the sample stays frozen. No change is made there.
- Each lifted file starts with a comment naming `wpe-ai-sample`, `ab1fea0` and the source files. The README's lifted-code note says the same (ADR 0003, Consequences).
- Kept, because they are part of what makes the sample's sign-in safe:
  - a pre-registered client in `client-config.json` is used only when its `issuer`, if given, matches the discovered issuer;
  - an `error` on the sign-in callback is reported with its description, and sign-in stops;
  - an existing store folder is set to 0700 on every write, and a store file readable by group or others gets a warning naming the `chmod` fix;
  - `logout` without network (discovery fails) clears the tokens of every issuer in the store;
  - tokens are never printed, logged or put in an error message;
  - the browser opener, including `BROWSER`, is spawned without a shell, with the URL as a single argument.
- Dropped:
  - TypeScript and `tsx`;
  - the MCP SDK: discovery and the transport are rewritten on `fetch` (below);
  - the web app's sign-in return page (`doneUrl`);
  - the run log, the API key and env-file paths;
  - the signed-out marker and the four fresh-sign-in causes, which served the sample's run records. Here a needed sign-in is one error, `SignInRequired`, with one message.

### `signin.mjs`
Exports: `login({ openBrowser, timeoutMs? }) -> Promise<{ email }>`, `logout() -> Promise<void>`, `accessToken() -> Promise<string>`, and `SignInRequired`.

- **Discovery.** The MCP endpoint is `https://api.ai.wpengine.com/v1/mcp`. Its protected-resource metadata (RFC 9728) names the issuer, and the issuer's metadata (RFC 8414) gives the endpoints. Without the SDK, the well-known paths are tried in the order the RFCs give: the path-inserted form first, then the root form. The protected-resource metadata's `resource` must equal the MCP endpoint asked about, or discovery fails: tokens are never requested for a different resource. The issuer in the authorization-server metadata must equal the one asked for, and the issuer must advertise PKCE `S256`. No identity host is written in the code: it comes from the metadata at run time.
- **Registration order** (as in the sample, first match wins):
  1. A pre-registered client: `AI_API_EXAMPLES_CLIENT_ID`, or `client-config.json` in the store. It is a public client only (`token_endpoint_auth_method: none`).
  2. A Client ID Metadata Document (CIMD), only when the issuer advertises it and `AI_API_EXAMPLES_CLIENT_METADATA_URL` is set.
  3. Dynamic client registration (DCR): a native public client with a loopback redirect. The registration is saved per issuer and reused, because loopback ports are interchangeable (RFC 8252 7.3).

  After sign-in, one line on stderr says which path was used and why.
- **Sign-in.** PKCE `S256` and a random `state`, with a one-shot server on `127.0.0.1` on an ephemeral port that takes `/callback` and refuses a callback whose `state` doesn't match. The resource indicator (RFC 8707) is the MCP endpoint. Scope, exactly: `urn:wpengine:ai:wordpress:rw offline_access`. Sign-in fails without a refresh token. The browser is opened with the platform opener, or `BROWSER` when set, and the URL is also printed on stderr. Sign-in times out after 5 minutes.
- **Token store.** `~/.ai-api-examples/`, overridden by `AI_API_EXAMPLES_HOME` (tests use a temporary one).
  - The folder is 0700 and every file 0600. Writes go to a temp file and are renamed into place.
  - `tokens.json` maps each issuer to `{ access_token, refresh_token, expires_at, refreshObtainedAt }`. `client.json` holds saved registrations per issuer.
  - A corrupt file reads as empty, with a warning.
  - The store is shared by every run of this CLI. It is separate from the sample's store.
- **Refresh.**
  - `accessToken()` refreshes when the access token expires within 15 s. Expiry is the earlier of `expires_at` and the JWT `exp`.
  - Callers in one process share one refresh. Across processes, an `O_EXCL` lock file (`refresh.lock`, holding `{pid, at, id}`) lets one refresh at a time. Whoever takes it re-reads the store first and uses a token another process already saved.
  - A lock is stale when its process is dead or it is older than 30 s. Breakers take turns under `refresh.lock.break`.
  - One retry, after 1 s, only when the request never reached identity or identity answered 5xx. Each request to identity times out after 10 s.
  - Refresh tokens rotate: identity issues a new refresh token on refresh and refuses a reused one with `invalid_grant`. That is why only one refresh may be in flight. The lock holder saves the new access token and the returned refresh token to the store before it releases the lock, and keeps the old refresh token only when the response has none.
  - `invalid_grant` throws `SignInRequired`.
- **Sign-out.** `logout()` deletes the issuer's tokens under the lock and keeps the registration.

### `mcp.mjs`
Exports: `call(tool, args) -> Promise<any>` and `McpToolError { tool, code, message, connectUrl? }`.

- MCP JSON-RPC over `fetch` to `https://api.ai.wpengine.com/v1/mcp` (Streamable HTTP).
  - It sends `initialize` and `notifications/initialized` once per process, keeps the `Mcp-Session-Id` the server returns, then sends `tools/call`.
  - It accepts `application/json` and `text/event-stream`, and reads either a JSON body or the SSE `data:` line that answers its request id.
  - It uses the protocol version the server answers with in `initialize`, and sends it as the `MCP-Protocol-Version` header on every request after `initialize`.
  - If the server no longer knows the session (HTTP 404), it initialises again once.
- Every request asks `accessToken()` for a token first and sends it as the bearer. An HTTP 401 is reported as a refused sign-in, with the fix `alt-sweep login`. It is never retried in a loop.
- Calls are spaced at least 600 ms apart per process, the sample's default of 100 a minute. A 429 waits for `Retry-After` once, then fails that call.
- A tool error becomes `McpToolError`, with the server's code (for example `not_personally_connected` or `needs_reconnect`) and its `connect_url`, if any, as `connectUrl`.
- **Allowlist**, checked before any request. Anything else throws `McpToolError` with code `tool_not_allowed`:
  - `list_accounts`, for the account ids that `list_account_sites` needs;
  - `list_account_sites`;
  - `list_site_abilities`, only with `detail: "compact"`;
  - `run_site_ability`, only when `ability_name` is exactly `alt-text-sweep/audit` or `alt-text-sweep/queue-suggestions`.

### `alt-sweep.mjs`
- Commands: `login`, `logout`, `--report`, and `--queue [--site <name>] [--all]`.
- The CLI finds the plugin on each site by asking for its abilities by name in the compact listing. A site without them is reported as `plugin not installed`. A site where the operator hasn't connected their account is reported with its connect link. One bad site never stops the sweep.
- `--queue` calls `alt-text-sweep/queue-suggestions` on each site until it answers `remaining: 0` (decision A1, ADR 0001, Amendment 2). Each call makes up to 5 suggestions and stores them as pending, never as alt text. There is no cron.
- Exit codes, as in the sample: 0 done (skipped sites allowed), 1 any other failure, 2 sign-in needed, with the line `Run: node alt-sweep.mjs login`.

### Tests
`signin.test.mjs` ports the sample's verified cases: store permissions, refresh 15 s before expiry, two processes making one refresh under the lock, and a refused refresh asking for sign-in. It runs against a fake identity server on `127.0.0.1` and a temporary store. `mcp.test.mjs` uses a fake `fetch`. Nothing in `npm test` reaches the network.

## Consequences
- Each operator connects their own WordPress account on each site before the CLI can use it. There is no agency-level connection. The README says so, and the CLI prints each unconnected site's connect link.
- The CLI never calls the REST API and needs no API key. Sign-in tokens are refused on REST routes, so the site makes its own suggestions through its own abilities, with its own credential (ADR 0007). Credits are spent by each site's account, not the operator's.
- The plugin must already be installed on each site. Installing it across a fleet is outside this example.
- The lifted code doesn't get later fixes from the sample, which is frozen anyway. A change at WP Engine identity is fixed here.
- Discovery and the MCP transport are now this repo's code, a few small functions, not an SDK. An MCP protocol change is fixed in `mcp.mjs`.
- Signing in here doesn't sign in the sample app, and the other way round: the stores are separate folders.
- The refresh token's lifetime is identity's. After a long gap the CLI asks for `login` again.

## Alternatives considered
- Import `wpe-ai-sample`'s packages. Rejected: it is frozen, written in TypeScript with `tsx`, and depends on the MCP SDK. A copied folder would need `npm install` (ADR 0003).
- Use the MCP SDK in this folder. Rejected: it is a runtime dependency, which the repo doesn't allow (ADR 0001).
- An API key for the CLI. Rejected: the possibility is an operator working across sites on their own sign-in, and the alt-text work belongs to each site's own credential.
- Keep tokens in the OS keychain. Rejected: it needs a native module or per-OS commands. A 0700 folder with 0600 files is what the sample verified.
- Keep the sample's four fresh-sign-in causes. Rejected: they existed for its run records. The CLI only needs to say "sign in again".

## Amendment 1 (2026-12-20, agreed by the maintainer): platform rate limit for ability runs
Status: Accepted (2026-12-20, maintainer)

### Context
The Decision says "Calls are spaced at least 600 ms apart per process, the sample's default of 100 a minute. A 429 waits for `Retry-After` once, then fails that call." That is above the platform's limit for running abilities.

The platform limits ability runs for each (user, client) pair and for each user, in fixed one-minute windows. The limits aren't in the public docs. Ability listings don't share this budget.

An over-limit `run_site_ability` call doesn't come back as HTTP 429. It comes back as a tool result with `isError` set and error code `rate_limited`, in the shape `{"error":{"code":"rate_limited","message":"..."}}`. The error carries no retry hint.

### Decision
- `run_site_ability` calls are spaced at least 2,000 ms apart per process, which keeps a sweep within the per-client limit. Every other tool keeps the 600 ms spacing.
- A `rate_limited` tool error from `run_site_ability` is handled like a 429: the CLI waits once, repeats that call once, and if the call is refused again it fails that call. The sweep carries on with the next site. The wait is the error's retry hint when it carries one, otherwise a named default. Either way it is at most 60 s.
- The HTTP 429 path stays as written. Its `Retry-After` wait is capped at 60 s too.

The original lines above stay as written. This amendment replaces their numbers for `run_site_ability` and adds the `rate_limited` case.

Decisions (maintainer, 2026-12-20): agreed.

### Consequences
- A sweep of many sites runs slower: about 2 s per ability run, where it was 0.6 s.
- Four sites at a time still share one per-process spacing, so concurrency doesn't raise the rate.
- The platform's limit is per user and client, not per process. A second CLI process, or another client of the same user, spends from the same budget. The single wait and retry handles that case. It doesn't prevent it.
- If the platform changes its limits, the constants in `mcp.mjs` change with them.
