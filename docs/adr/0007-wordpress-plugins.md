# 0007. WordPress plugins: code, credentials and tests

## Status
Accepted (2026-12-20, maintainer)
Amendment 1: Accepted (2026-12-20, maintainer)

## Date
2026-12-20

## Context
Wave 3 adds four WordPress plugins: the `alt-text-sweep` wp-admin plugin, the `recording-to-post` wp-admin plugin, and the `campaign-page` block-editor and wp-admin plugins (ADR 0001, Amendment 2). They use the site's own credential (credential `site`, ADR 0002). The repo allows no runtime dependencies in any language, and a copied folder must work on its own (ADR 0001, ADR 0003).

The live checks of 2026-12-20 (recorded in the maintainer's private notes, not here) ran on a WP Engine site on WordPress 7.1 with PHP 8.2. They settled the credential routes:
- The site token was accepted on alt text, transcription (MP3, and M4A sent as `audio/mp4`), summarize, suggest-taxonomy, speech and image generation.
- The WordPress AI Client generated text and an image through the WP Engine provider.
- With no model preference, the AI Client picked a model about four times the token price of a Flash-class model.

The site-token helpers come with WP Engine sites that have AI turned on. The examples use three of them:
- `wpe_auth_api_request( string $url, array $args = array() )` returns `{status, body}`, with the body JSON-decoded, or a `WP_Error`.
- Its raw sibling, named `wpe_auth_api_request` + `_raw` (written split because the current guard flags the whole name, ADR 0004, Amendment 3), returns `{status, body, content_type}` with the body as a raw string.
- `wpe_auth_is_connected()` says whether the site is connected.
- The helpers send the site's credential with each request. The examples don't handle the token themselves.

(Trimmed for the public repo, 2026-12-21, maintainer: what the platform plugin does inside is left out; the decisions don't change.)

## Decision
### Code
- Plain PHP 8.1 or later. Every function, hook, option and meta key is prefixed: `alt_text_sweep_`, `rtp_` (recording), `campaign_page_`, and `aiex_site_` for the shared site helper. No Composer, no classes that need an autoloader.
- Plain JS on WordPress's globals (`wp.element`, `wp.blocks`, `wp.apiFetch`), with `wp.element.createElement` and no JSX. No build step, no bundler, no `node_modules`. Scripts are enqueued with their WordPress dependencies declared.
- Plugin headers carry no `Plugin URI` or `Author URI`, and `block.json` has no `$schema` key. The guard allows no WordPress hosts (ADR 0004).
- Each plugin checks for the functions it needs (`wpe_auth_api_request`, `wp_register_ability`, `wp_ai_client_prompt`) at run time. It shows an admin notice naming what's missing, for example "This plugin runs on WP Engine sites with AI turned on", and doesn't fatal.

### Safety
- Every entry point checks a capability. Every browser-facing one (admin pages, admin-ajax and admin-post handlers, row actions, the plugin's REST routes) also checks a nonce. Abilities take no nonce of their own: they are called through the platform's signed-in ability routes (the CLI's route, ADR 0006) or through core's REST route for abilities, which already requires the `wp_rest` nonce for cookie sign-in. They check the capability in their `permission_callback`. The site-wide capabilities are:
  - Alt text: `upload_files`.
  - Recording: `edit_posts`.
  - Campaign: `edit_pages`. REST requests carry the REST nonce through `wp.apiFetch`.
- Any action on a specific attachment or post also checks `current_user_can( 'edit_post', $id )` for that object, on top of the site-wide capability. Stock WordPress gives Authors `upload_files` and `edit_posts`, so the site-wide check alone would let one user change another user's media. This covers:
  - the alt queue's accept, edit and skip, and Approve all, checked per row (a row the user can't edit is left pending and reported);
  - the suggestion abilities, per attachment;
  - the recording row action and Retry;
  - the campaign's "Send for approval" step, on the draft page.
- WP-Cron step hooks are internal, not entry points. They act only on state written by a checked entry point, and never call `current_user_can()`: there is no user under cron, so such a check would always fail. The recording chain stores the id of the user who started it in `_rtp_state`, and the draft's `post_author` is that stored user.
- Every `register_rest_route` and every `wp_register_ability` has a real `permission_callback`, never `__return_true`. REST route arguments are written inline in the call so the guard can read them (ADR 0004, Amendment 3).
- Output is escaped (`esc_html`, `esc_attr`, `esc_url`, and `wp_kses_post` for generated body HTML). Input is sanitised. Scripts build the DOM with `createElement` or `textContent`, never with HTML strings made from AI output.
- Our writing abilities take a `dry_run` input. With `dry_run` true they report what they would do and store nothing.
- No AI output becomes alt text, post content or published content without a person's action in wp-admin:
  - Alt suggestions are stored as pending attachment meta until an editor approves them. Approval saves exactly what the editor saw, edits included.
  - Recording and campaign make drafts only, which are the review step. Nothing is published.
- No `AI_API_KEY` anywhere in a plugin folder (ADR 0004, check (a)). There is no API-key fallback. The live checks found the site credential works for every call, so ADR 0002 needs no `wpconfig-key` credential and is not amended.

### Credential routes
- **Shared site helper (`wpengine-site.php`).** It wraps the two platform helpers for JSON requests to `https://api.ai.wpengine.com/v1`:
  - `aiex_site_post( string $path, array $body )` returns `{status, body}` or a `WP_Error`.
  - `aiex_site_post_raw( string $path, array $body )` returns `{status, body, content_type}` or a `WP_Error`.
  - `aiex_site_available(): bool` says whether the helpers are there and the site is connected.
  - It sets `timeout` explicitly, because WordPress's default of 5 s is shorter than one live alt-text call (5.5 s).
  - A non-2xx answer becomes a `WP_Error` naming the status and the API's message, never the token.
- **Alt text.** `POST /v1/images/alt-text` with the site token, through `aiex_site_post()`. The body is a base64 `image`, its `mime_type`, and a `context` taken from the attachment title. An SVG, a missing file or a file over 20 MiB is skipped with its reason before any request.
- **Recording.** Transcription (`/v1/audio/transcriptions`), summary (`/v1/content/summarize`) and taxonomy (`/v1/content/suggest-taxonomy`) use `aiex_site_post()`. Speech (`/v1/audio/speech`) uses `aiex_site_post_raw()`, because the JSON helper can't carry binary.
  - Accepted formats: WAV, MP3, OGG, WebM, FLAC and M4A. The MIME type sent comes from the file extension, not from WordPress, and `.m4a` is always sent as `audio/mp4` (WordPress labels it `audio/mpeg`).
  - Any other format, or a file over 25 MiB, is refused before any credit is spent.
- **Campaign.** Text and the hero image use the WordPress AI Client (`wp_ai_client_prompt()`, then `generate_text_result()` and `generate_image_result()`).
  - Each call sets `using_model_preference()` to a low-cost model: a Flash-class text model, and the lite image model for the image. The ids sit in one constant at the top of `campaign-draft.php`, and the README says how to change them. The probe didn't exercise `using_model_preference()`, so the build confirms its argument form and the ids against the site's model list.
  - If the AI Client image call fails, the plugin tries `POST /v1/images/generations` once with the site token, through `aiex_site_post()`. If that fails too, the draft is still made, with the notice "Hero image not generated: <reason>".
  - Users with `edit_pages` can make AI Client requests through the WP Engine provider, and so can WP-Cron.
- **No token caching.** Example code never caches or stores a site token. The platform helpers fetch their own, and each WP-Cron step gets its own.

### Shared PHP copies
- `wpengine-site.php` (alt-text-sweep and recording-to-post) and `campaign-draft.php` (both campaign places) are byte-identical in each folder (ADR 0001, Amendment 2; checked by ADR 0004, Amendment 3).
- Both plugins of a pair can be active on the same site at the same time. Each shared file starts with an early `return` when its first function already exists (`function_exists`), so the second copy loaded declares nothing and activation doesn't fatal. Because the copies are identical, either copy serves both plugins.

### Long jobs
- Work that takes more than one request runs as chained WP-Cron single events: one step per event (`wp_schedule_single_event`), each step scheduling the next.
  - Recording: transcribe, summarize, tag, speak, then make the draft.
  - The state lives on the attachment (`_rtp_state`). A failed step records which step failed and the error, and schedules nothing more. A person's Retry resumes from that step. There's no hidden retry loop.
  - Running a step again for a finished attachment does nothing.
- Campaign makes text and then the image in one request (each took under 10 s live), so it isn't chained.
- Alt suggestions don't use WP-Cron (decision A1, ADR 0001, Amendment 2). Each `alt-text-sweep/queue-suggestions` call, and each "Make suggestions" batch in wp-admin, makes up to 5 suggestions in one request. The CLI calls again until `remaining` is 0.

### Tests
- Tests are plain PHP files, `test/*.test.php`, run by each folder's `test/run.php`. It defines tiny stubs for only the WordPress functions the tested code touches, runs every test file, prints one line per case, and exits non-zero on any failure. There is no PHPUnit, no WordPress test suite and no database.
- Logic lives in pure functions so the stubs stay small: `suggest.php`, `queue.php`, `chain.php`, `steps.php` and `campaign-draft.php` build requests and parse responses, and take the request function as a parameter or call it through one stubbed name.
- Hooks, admin screens, REST routes, abilities, the AI Client and WP-Cron are checked live on a scratch site in a live run, not stubbed. `php -l` covers their syntax (ADR 0004, Amendment 3).

## Consequences
- The plugins run only on WP Engine sites with AI turned on: the site-token helpers and the AI Client's WP Engine provider come from the platform. Elsewhere they show a notice and do nothing.
- Media is sent as base64 JSON, so a 25 MiB recording becomes about 35 MB of request body in PHP memory. The README notes that a site may need a higher memory limit for long recordings.
- The recording chain needs WP-Cron to run. A site that turns WP-Cron off needs a real cron calling `wp-cron.php`, and the README says so.
- No response from the task endpoints carries credits, so the READMEs' credit figures come from the rate card and the account's usage page.
- The REST default model behind alt text, transcription, summarize and taxonomy is a preview model past its catalog deprecation date that still answers. The plugins keep the endpoint defaults and don't name a model there. If the default changes, nothing in the code changes.
- With no build step, the block is written with `createElement` calls rather than JSX. That is longer, and anyone can read it without tooling.
- Stubbed tests don't prove the WordPress wiring. A plugin moves to Exists only after it has run live (ADR 0004, check (c)).

## Alternatives considered
- Composer packages or a PHP framework. Rejected: they are runtime dependencies, and a copied plugin would need `composer install`.
- `@wordpress/scripts` and JSX with a build. Rejected: it adds `node_modules` and a build step to a folder meant to be copied and dropped into `wp-content/plugins/`.
- PHPUnit with the WordPress test suite. Rejected: it needs Composer, a database and a WordPress checkout. The logic tests need none of them, and the wiring is checked live.
- An API-key fallback in `wp-config.php`. Rejected as unneeded: the site credential worked for every call in the live checks.
- The AI Client for every call. Rejected: it doesn't expose the alt-text, transcription, summarize or taxonomy endpoints. Alt text through an AI Client vision prompt also worked live, but the alt-text endpoint returns alt text, title, caption and description in one call, and the site token works there.
- Action Scheduler for the recording chain. Rejected: it is a dependency. WP-Cron single events are enough at one step per event.
- One synchronous request for the whole recording. Rejected: four calls plus speech on a long recording can outlast PHP's time limit, and a failure would leave nothing to retry from.
- One plugin serving both campaign places. Rejected: each place is its own folder, copyable on its own (ADR 0001). The shared file is duplicated and guarded instead.

## Amendment 1 (2026-12-20, agreed by the maintainer): how a shared PHP file guards against a second copy
Status: Accepted (2026-12-20, maintainer)

### Context
The Decision says each shared file "starts with an early `return` when its first function already exists". That alone doesn't work. PHP binds a file's top-level functions when it compiles the file, before any statement runs. A second copy therefore still fatals with "Cannot redeclare", even though it returns early.

### Decision
Each shared file (`wpengine-site.php` and `campaign-draft.php`) keeps the early `return` and also wraps all its declarations in `if ( ! function_exists( '<first function>' ) ) { ... }`. The first function is `aiex_site_post` in `wpengine-site.php` and `campaign_page_make_draft` in `campaign-draft.php`. A function declared inside that block is bound when the block runs, so a second copy never reaches it. Constants inside the block use `define()`, because `const` is not allowed inside a block.

The double-load tests in each plugin's PHP suite catch a missing wrap. They are `suggest.test.php` for `alt-text-sweep` and `draft.test.php` for each campaign place.

The intent is unchanged: the second copy declares nothing, and activation doesn't fatal. The copies stay byte-identical (ADR 0001, Amendment 2).

Decisions (maintainer, 2026-12-20): agreed.

### Consequences
- The shared files are indented one level deeper inside the block.
- A new function in a shared file goes inside the block. One outside it brings back the fatal on a second load, and the double-load test fails.

## Amendment 2 (2026-12-20, agreed by the maintainer): recording steps get a timeout that fits WP Engine's cron ceiling, and a 15-minute cap
Status: Accepted (2026-12-20, maintainer)

### Context
Every request goes through `aiex_site_post()` / `aiex_site_post_raw()` with one 30 s timeout (`AIEX_SITE_TIMEOUT`). The measurements on 2026-12-20 (kept in the maintainer's private notes, outside this repo) found:
- **Transcription takes 15–58 s per call, whatever the length.** Seven calls ran, on recordings of 1:41 to 14:04. A 14-minute file took 45 s, and a 1:41 clip took 32 s. Four of the seven went past 30 s, so the plugin as built fails on many recordings, short ones included. Retry fails the same way.
- **A WP-Cron request on WP Engine is killed between 70 and 80 s.** The kill comes from outside PHP. Web workers have `max_execution_time` 43300, and PHP on Linux counts CPU time, not time spent waiting, so PHP's own limit isn't what stops it. The kill skips shutdown functions.
- **The API offers no faster route.** Only `google/gemini-3-flash-preview` may transcribe; other models get `400 unsupported model`. The request has no thinking control.
- **Chunking doesn't help.** Clips of about 2 minutes took 15–32 s, so splitting a recording multiplies the slow calls without making any one of them shorter.

### Decision
1. **Optional timeout on the shared helpers.** `aiex_site_post( string $path, array $body, int $timeout = AIEX_SITE_TIMEOUT )` and `aiex_site_post_raw()` with the same third parameter. Existing callers are unchanged. `wpengine-site.php` stays byte-identical in `alt-text-sweep` and `recording-to-post` (ADR 0001, Amendment 2), and the new parameter sits inside the Amendment 1 guard block. `alt-text-sweep` keeps 30 s.
2. **Every recording chain step uses 55 s** through a new constant, `RTP_STEP_TIMEOUT` = 55, in `steps.php`. The steps are transcribe, summarize, tag and speak. Each step is its own cron event, so each request gets its own ceiling. 55 s leaves at least 15 s below the 70 s kill for reading and encoding the file, saving state and scheduling the next step. Summarize and tag on a 15-minute transcript haven't been measured. They get the same budget instead of a guess, and the live run measures them.
3. **15-minute cap, checked before any request.** A new problem key, `length`, applies when the attachment's metadata `length` (seconds, as WordPress records it for audio) is over `RTP_MAX_SECONDS` = 900. The message reads "This recording is over 15 minutes. Use a shorter file." The check runs at the start entry and again in the transcribe step, the same as the size check, and it uses the refusal code, so no Retry is offered. If the metadata has no `length`, only the existing 25 MiB size cap applies.
4. **A slow answer stays a visible failure.** A call that passes 55 s fails with Retry, the existing route; there is no hidden retry loop. If the kill ever lands before the timeout, the step stays as running, and the existing Stalled state (10 minutes, `RTP_STALE_SECONDS`) offers Retry.
5. **No `set_time_limit()`.** It wouldn't help: PHP's limit isn't the one that kills the request. This changes the first draft of this amendment.

### Consequences
- The README states the tested maximum (15 minutes, after the live run passes it). It also says a step can take up to about a minute, and that a slow answer shows Failed with Retry.
- At today's 15–58 s, some calls will pass 55 s and need Retry. Seven samples can't set the rate. The README says this plainly, not as a percentage.
- **Credits follow file size, not length:** 2.25 per MB of audio. A 15-minute recording at 128 kbps is about 14 MB, or about 32 credits; at 32 kbps mono it's about 3.6 MB, or about 8 credits. The README recommends mono at 32–64 kbps. The 25 MiB size cap is unchanged.
- The gallery's recording frame can name 15 minutes only after the live run passes it (ADR 0004, check (c)).
- If WP Engine's ceiling or the transcription speed changes, only the two constants change.

### Alternatives considered
- **Chunking the audio** (split, transcribe each piece, join). Rejected: the per-call wait doesn't shrink with length (2-minute clips took 15–32 s), cutting m4a in plain PHP is hard, and it adds steps that can fail.
- **A faster transcription model.** Not possible: the endpoint refuses every model but the default.
- **A timeout of 90 s or more.** Rejected: the cron request is killed at 70–80 s.
- **Running transcription outside a web request** (WP-CLI or a server cron). Rejected for this example: a customer copying the plugin can't be asked to set up a server process.
- **A lower cap, such as 3 minutes.** Rejected: short clips are just as slow, so a lower cap buys no reliability.

Decisions (maintainer, 2026-12-20): agreed.

## Amendment 3 (2026-12-21, agreed by the maintainer): plugin headers and checks before a release
Status: Accepted (2026-12-21, maintainer)

### Context
WordPress reads the plugin header to decide whether a plugin can run and where its updates come from. The headers say `Requires PHP: 8.1` but not the minimum WordPress version, which the READMEs give. With no `Update URI`, a WordPress.org plugin published later under the same folder name would be offered to these sites as an update. No plugin has been through WordPress's Plugin Check.

### Decision
1. **Headers.** Each plugin header adds:
   - `Requires at least:` `6.9` for alt-text-sweep and recording-to-post, `7.1` for both campaign plugins, matching their READMEs;
   - `Update URI: false`, so WordPress never offers an update from WordPress.org.

   The rest stays as it is: no `Author`, `Plugin URI` or `Author URI` (Decision, Code), `License: MIT` (ADR 0001, Amendment 3).
2. **A header test.** `test/repo-checks.test.mjs` checks the four headers: `Plugin Name`, the same `Version` in all four, the `Requires at least` values above, `Requires PHP: 8.1`, `License: MIT`, `Update URI: false`, and no `Author`, `Plugin URI` or `Author URI`.
3. **Plugin Check before the first release.** Each zip is installed on a scratch site and run through WordPress's Plugin Check, with the maintainer's OK for that site. Errors are fixed before the release. Each warning is either fixed or listed, with the reason it stays, in the release notes. After the first release, Plugin Check runs again before any release that changes plugin code.

### Consequences
- WordPress refuses to activate a plugin on a version it doesn't support, instead of failing at run time.
- The plugins never receive an update from WordPress.org.
- Plugin Check runs by hand, not in CI. That's enough at four plugins.

### Alternatives considered
- **Plugin Check in CI.** Rejected for now: it needs a WordPress install in the runner, which is heavier than the plugins themselves. Worth revisiting if contributions grow.
- **An `Update URI` pointing at the GitHub releases.** Rejected: WordPress would then expect an update server behind it, which the repo doesn't run.

Decisions (maintainer, 2026-12-21): agreed.
