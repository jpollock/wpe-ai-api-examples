# AGENTS.md

Rules for coding agents working in this repo.

## ADR before code
- Every file you create must be named in the file map of `docs/adr/0001-repo-layout.md`. Don't copy the map here; read it there.
- If a task needs a file outside the map, stop. Propose a new ADR or an amendment and wait for the maintainer to agree it. No after-the-fact ratification.
- Checks are defined in `docs/adr/0004-checks.md`. Adding an allowed host needs an amendment.

## Nothing real in the repo
- No account IDs, customer names or real site URLs. Fictional sites only: `summitderm.example`, `cedarvale.example`, `alpineoutfitters.example`.
- The maintainer's scratch sites (named outside the repo) never appear in any file. Neither do people's names, private mirrors or internal sites (ADR 0001, Amendment 3).
- Friction logs and run evidence with real values live outside the repo.
- `test/guards.test.mjs` fails on real values. It names the file and the rule, never the value. Don't weaken it.

## Secrets
- The key is `AI_API_KEY`. It needs Full access.
- Never print a key or token. Never commit `.env`. Commit `.env.example` only.
- Errors name the fix in one line. No stack traces, no key.

## Outbound actions
- No repo creation, push or publishing without the maintainer's OK in the session. Local commits are fine.
- Live API runs use the maintainer's key and scratch sites only, after the maintainer's OK for that run.
- Commit messages and branch names are public (ADR 0001, Amendment 3): no real values, people's names or internal names. The guards scan commit messages after the public snapshot.

## Wording
- Say "API key". Never use the older two-word name for it.
- Credential labels, exactly: **WordPress connection**, **Person's sign-in**, **API key**. The terms "site token" and "sign-in token" appear only on the possibility page.
- Place labels, exactly (ADR 0002): wp-admin plugin (PHP), Block editor plugin (JS), Script or CLI, Node or headless app, Slack or Teams bot.
- Place folders: `wp-plugin/`, `block-editor/`, `cli/`, `server/`, `slack-bot/`.

## Code
- Node 22+, ES modules, `node:test`, no runtime dependencies. Only `gallery/` has dev dependencies.
- Each example folder keeps its own copy of shared helpers (ADR 0003). Don't import across folders.
- `npm test` must pass before every commit.

## Browsers
- Headless only. Never open a visible window: the maintainer may be dictating while agents work.
