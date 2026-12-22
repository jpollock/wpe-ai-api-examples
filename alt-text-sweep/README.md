# Alt text sweep

Images with no alt text are an accessibility gap, and nobody has time to write alt text for a whole media library. This example finds the images that have none, suggests alt text for each, and holds every suggestion for a person to approve.

## wp-admin plugin

The plugin adds **Media > Accessibility**. It shows how many images have no alt text, a **Make suggestions** button and a review table. Each row has the image, an editable alt text box, **Accept** and **Skip**. **Approve all** accepts every row as it is shown, including your edits.

### Before you start

- A WP Engine site with AI turned on, on WordPress 6.9 or later and PHP 8.1 or later.
- A user who can upload files (Administrator, Editor or Author). An Author sees and approves only their own images.

There is no API key to set up. The plugin uses the site's own WordPress connection to WP Engine AI, the same one the platform plugin already holds. If that connection or the platform's request helper is missing, the page shows a notice and no button.

### Install

1. Download `alt-text-sweep.zip` from the [latest release](https://github.com/jpollock/wpe-ai-api-examples/releases/latest).
2. In wp-admin, go to **Plugins > Add New Plugin > Upload Plugin**, choose the zip and select **Install Now**.
3. Activate **Alt Text Sweep**, then open **Media > Accessibility**.

For developers: copy the `wp-plugin/` folder into `wp-content/plugins/` and rename it `alt-text-sweep`.

### How it works

1. **Make suggestions** asks for alt text for up to 5 images per request and keeps going while images are left, until you press **Stop**. It takes every image that has no alt text and isn't already waiting for review or skipped. You can't pick images, only press **Stop**. After about 10 seconds a request starts no new images, so a slow day makes fewer than 5 and the next request picks up the rest.
2. Each suggestion is stored as pending on the image. The image's alt text stays empty at this point.
3. You accept, edit or skip each row. Accept saves exactly the text in the box. Skip drops the suggestion and the image is not suggested for again. Skip is permanent in the page. To let an image be suggested for again, run `wp post meta delete <id> _alt_text_sweep_skipped` on the site.
4. If you replace an image's file after a suggestion was made, the suggestion no longer describes it. Accepting it drops it instead of saving it.
5. If someone writes alt text on an image after its suggestion was made, the suggestion is dropped from the queue and the person's text is kept. Accepting a row that has alt text by then saves nothing and says why.

The count at the top of the page is every image with no alt text. That includes images with a suggestion waiting for review and images you skipped, so the number falls when alt text is saved on an image, whether you accepted a suggestion or someone wrote it elsewhere. Skipping doesn't lower it. Accepting or skipping a row lowers the pending count, and skipping raises the skipped count.

Nothing is saved as alt text until a person approves it. SVG files, missing files and files over 20 MiB are skipped with the reason, and no request is made for them.

### Credits

Each image costs about 0.003 credits, estimated from the published rate card for the default model. The API's response doesn't carry a credit count, so check the account's usage page for real figures.

### Abilities

Two abilities are registered for tools that call a site's abilities. Both need the `upload_files` capability.

| Ability | Input | Output |
|---|---|---|
| `alt-text-sweep/audit` | `limit` 1 to 20 | `total_images`, `missing_alt`, `pending`, `skipped`, `examples` (id and title) |
| `alt-text-sweep/queue-suggestions` | `limit` 1 to 5, `dry_run` | `queued`, `skipped` (id and reason), `remaining` |

`missing_alt` counts every image with no alt text. `pending` is how many of those have a suggestion waiting for review, and `skipped` is how many were skipped and have none waiting, so `missing_alt` minus `pending` minus `skipped` is what a queue run can still pick up. Both abilities return their output as a bare object, with no wrapper. A `limit` outside the range is refused with `ability_invalid_input`, not rounded.

`queue-suggestions` makes up to 5 suggestions per call, and stops starting new images after about 10 seconds, so one call finishes well inside the platform's wait for an ability (about 20 seconds). Call it again while `remaining` is above 0. Images the caller can't edit come back in `skipped` with the reason `not allowed`, and nothing is requested for them. With `dry_run` true it checks the files and reports how many it would queue. It makes no request, spends no credits and stores nothing, so `remaining` doesn't fall between dry runs.

### Running with recording-to-post

If alt-text-sweep and recording-to-post are both active, whichever plugin loads first provides the shared request helper in `includes/wpengine-site.php`. The two copies are identical, so either one serves both.

### Running with campaign-page

The hero image the campaign-page plugin saves has no alt text stored on the attachment (the image block in the page carries the page title as its alt). If both plugins are active, alt-text-sweep counts those hero images and suggests alt text for them like any other image.

### Tests

```
php alt-text-sweep/wp-plugin/test/run.php
```

The tests use small stand-ins for the WordPress functions they touch. They need no WordPress install.

## Script or CLI

The CLI is for an agency that looks after many sites. It reports how many images have no alt text on each site you can reach, and asks each site to queue suggestions for review. It makes no suggestions itself: each site makes its own, through its own copy of the plugin, and nothing becomes alt text until a person approves it in **Media > Accessibility**.

### What you need

- Node 22 or later. There is nothing to install.
- A WP Engine account with the sites you want to check.
- The alt-text-sweep plugin (above) installed and active on each of those sites.
- Your own WordPress account connected to each site (see below).

There is no API key. You sign in with your WP Engine account.

### Sign in

Run the CLI commands from `alt-text-sweep/cli/`.

```
node alt-sweep.mjs login
```

This opens your browser to sign in with your WP Engine account and prints the same link in the terminal in case the browser doesn't open. `node alt-sweep.mjs logout` signs you out. If the sign-in can no longer be renewed, a command stops with `Run: node alt-sweep.mjs login`.

### Connect your WordPress account on each site

Each operator connects their own WordPress account on each site. There is no agency-wide connection. A site you haven't connected is listed with its connect link:

```
alpineoutfitters.example     not connected: https://alpineoutfitters.example/wp-admin/...
```

Open the link while logged in to that site's wp-admin and confirm **Connect WordPress user**. At the end of the report the CLI prints `open their connect links to include them`. The other sites are still checked. A site without the plugin shows `plugin not installed (install alt-text-sweep on this site)`.

### Check your setup

From `alt-text-sweep/cli/`, after you sign in:

```
node check.mjs
```

It lists each site your sign-in reaches and whether it's ready, needs HTTPS turned on first, or isn't connected for you. Like the CLI, it leaves out the sites that aren't ready, so it fails only when none is ready, or when you can reach more than 5 sites and need `--site` or `--all`. It only reads, spends no credits and never opens a browser. It doesn't check that AI is turned on for a site or that the plugin is installed; `--report` shows both.

### Run it

From `alt-text-sweep/cli/`:

```
node alt-sweep.mjs --report
node alt-sweep.mjs --queue
node alt-sweep.mjs --queue --site summitderm.example
node alt-sweep.mjs --queue --all
```

- `--report` prints one line per site: `12 missing (2 pending review, 1 skipped)`. The first number is every image with no alt text, as the audit counts it. The numbers in brackets say how many of those already have a suggestion waiting in **Media > Accessibility** and how many were skipped, so the number doesn't fall until alt text is saved on those images.
- `--queue` asks each site to make suggestions for up to 5 images at a time and repeats until none are left. A line reads `12 missing (2 pending review, 1 skipped) → queued for review (9 queued)`. Open **Media > Accessibility** on the site to approve them.
- More than 5 sites need `--all`. `--site <name>` runs one site, named by display name or by host. At most 4 sites run at a time.
- The CLI starts ability runs at least 2 seconds apart, which keeps it inside the platform's rate limit for each user and client, so a large sweep takes a while. If the platform still answers `rate_limited` (or HTTP 429), the CLI waits once, for up to 60 seconds, and repeats that call one time. If it is refused again, that site's line reads `rate_limited: ...` and the other sites carry on.
- The platform waits about 20 seconds for an ability and then answers `ambiguous_outcome` ("outcome is uncertain"): the site may or may not have stored the suggestions. The plugin stops starting images after about 10 seconds, so this is rare. When it happens the CLI doesn't count on that call. It asks the site again and uses the next answer's `remaining`. The line then reads `12 missing (2 pending review, 1 skipped) → queued for review (some calls timed out; re-checked)`: the queued count after a timed-out call isn't known, so it isn't printed. If two calls in a row time out, or 4 in all on one site, the CLI stops that site and says so on its line, and the other sites carry on. Open **Media > Accessibility** on that site to see what was stored.
- If a site's request fails, its line shows the error and the other sites carry on. If a site's number of images left stops falling, the CLI stops that site and says so.

A site that answers `site_requires_https` can't be included until HTTPS is turned on for it. Its line says so, it is counted in `N sites not included`, and it doesn't make the run fail.

If two registrations on your account share one host, each line and the `--site` message use the site's display name instead of the host, so you can tell them apart and pick one with `--site "<display name>"`.

The exit code is 0 when the run finished (sites left out, whether not connected or needing HTTPS, are fine), 1 for any other failure, and 2 when you need to sign in.

### Credits

Each site spends credits on its own credential, the same as when you press **Make suggestions** in its wp-admin. Your sign-in spends none. The abilities on each site are the ones listed under Abilities above.

### Where your sign-in is kept

The CLI keeps its sign-in in `~/.ai-api-examples/`, or in the folder named by `AI_API_EXAMPLES_HOME`. The folder is private to you (permissions 0700) and each file in it is 0600. The CLI warns if a file there can be read by others, and names the `chmod 600` fix. The folder is separate from any other tool's, and the CLI never prints a token.

Two optional settings choose how the CLI registers with WP Engine sign-in. Most people need neither: `AI_API_EXAMPLES_CLIENT_ID` uses a client you registered, and `AI_API_EXAMPLES_CLIENT_METADATA_URL` points at a client metadata document. A `client-config.json` in the folder with a `client_id` does the same as the first.

### Where the code comes from

`cli/signin.mjs`, `cli/mcp.mjs` and part of `cli/alt-sweep.mjs` are lifted, not imported, from the unpublished `wpe-ai-sample` repository at commit `ab1fea0` (`packages/client/auth.ts`, `store.ts`, `lock.ts`, `config.ts`, `mcp.ts` and `apps/cli/wpe-sample.ts`), with TypeScript and the MCP SDK removed. They don't depend on that repository and don't get its later changes.

### Tests

```
node --test "alt-text-sweep/cli/test/*.test.mjs"
```

The tests use a fake sign-in server on your own machine and a fake platform. They reach no network and need no account.
