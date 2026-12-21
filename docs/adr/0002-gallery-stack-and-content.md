# 0002. Gallery stack and content format

## Status
Accepted (agreed by the maintainer, 2026-12-18)

## Date
2026-12-18

## Context
The gallery is the Showroom from the design: one page that lists the possibilities, with a page per possibility. It is built from the approved mock. Staff read it on the deck host. The design's decision 1 chose a static build on the deck host. Decision 2 keeps the demos scripted and checked against the code.

## Decision
- A plain Node build with no framework and no runtime dependencies. `gallery/build.mjs` writes `gallery/dist/possibilities.html`.
- Content is one JSON file per possibility (`gallery/content/possibilities/<id>.json`) plus `gallery/content/shared.json`. Shared holds `CRED`, `PLACES`, `PLACE_SUB`, `CAPS`, `WHO`, `AGENT`, `GROUP`, `STATUS_DEF` and `REPO_DIR`. Field names are the mock's `UC` names, so porting is mechanical.
- Output is one self-contained HTML file: inline CSS and JS, fonts from Google Fonts as in the mock (Familjen Grotesk, Atkinson Hyperlegible, JetBrains Mono).
- Code blocks are inlined from the repo at build time. Where a possibility has no example folder yet, the page shows the mock's code, and every inlined illustrative block carries the label "Illustrative: not yet in the repo". The repo card shows "Not published yet" while `repoUrl` is null in `shared.json`.
- Demos stay scripted (design decision). `runs` ties a scripted terminal frame to a real file and flags (ADR 0004).
- Published to the deck host (a WordPress site that renders HTML decks) with frontmatter `format: slides` and `topic: wpe-platform`. Slides decks render in a full-viewport iframe, and decks of 140-250 KB have published to production (2026-11-19 note). Publishing needs the maintainer's OK in the session.

### Place and credential labels
These IDs, folders and labels are binding wording. Pages, READMEs and tests use them exactly.

| Place ID | Folder | Label |
|---|---|---|
| `admin` | `wp-plugin/` | wp-admin plugin (PHP) |
| `editor` | `block-editor/` | Block editor plugin (JS) |
| `script` | `cli/` | Script or CLI |
| `node` | `server/` | Node or headless app |
| `bot` | `slack-bot/` | Slack or Teams bot |

| Credential ID | Label |
|---|---|
| `site` | WordPress connection (site token) |
| `signin` | Person's sign-in (sign-in token) |
| `key` | API key |

The technical terms in brackets appear only on the possibility page.

### Possibility JSON
```json
{
  "id": "tester",
  "repoDir": "chatbot-tester",
  "title": "…", "short": "…", "say": "…",
  "who": ["agency", "dev"],
  "places": ["script"],
  "creds": ["key"],
  "credBy": { "script": ["key"] },
  "caps": ["kb", "agents", "chat"],
  "status": "Buildable",
  "walls": [["Ask 10", "…"]],
  "ifAsk": ["question", "answer"],
  "agentic": [["agent", "how"]],
  "code": { "script": "chatbot-tester/cli/chatbot-tester.mjs" },
  "illustrative": { "script": "…mock code as plain text…" },
  "demo": [{ "surface": "term", "title": "optional", "cap": "html", "beats": ["html"],
             "runs": "chatbot-tester/cli/chatbot-tester.mjs --site --compare" }]
}
```
- `code[place]` is a repo-relative path. When it is absent, `illustrative[place]` is required.
- `runs` is required on every `term` frame whose first beat starts a command (`$ node …`). It holds the file path, then each flag the frame uses.
- `status` is one of `Buildable`, `Exists`, `Needs a check`.

### `gallery/lib/content.mjs`
- `loadContent(dir = new URL('../content/', import.meta.url)) -> { shared, possibilities: Possibility[] }`, sorted in mock order: alt, gaps, tester, recording, slack, brain, campaign.
- `validate(content) -> string[]`: an empty array means valid. Each message names the file and the field.

### `gallery/lib/render.mjs`
- `inlineCode(possibility, repoRoot) -> { [place]: { text: string, illustrative: boolean, path?: string } }`
- `toPageData(content, repoRoot) -> object`: the JSON embedded in the page.
- `embedJSON(data) -> string`: safe inside `<script type="application/json">`. It escapes `<` as `\u003c`, and also U+2028 and U+2029.

## Consequences
- Example code containing `</script>`, `<`, `&` or backticks must show verbatim and not break the page. A build test covers it.
- A page of 140-250 KB is expected. The build can warn above that range.
- The gallery needs network access for fonts. Offline, it falls back to system fonts.
- Scripted demos can drift from the code. ADR 0004's checks catch the file and flag part of that drift, not the output.
- The gallery has dev dependencies only for browser tests. Building needs none.

## Alternatives considered
- A static-site framework (Astro, Eleventy). Rejected: one page, no routing, and a framework adds dependencies for no gain.
- Hand-edited HTML. Rejected: the code blocks would drift from the files they show.
- Live demos against the API. Rejected for the gallery (design decision): a page that makes API calls needs credentials and can show things that fail.
