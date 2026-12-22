# WP Engine AI API examples

Working example code for the WP Engine AI API ([developer docs](https://developers.wpengine.com/)), one folder per thing you can build. Each folder stands on its own: copy it into your project, follow its README, and it runs against the live API.

The examples use fictional sites only (`summitderm.example`, `cedarvale.example`, `alpineoutfitters.example`).

## What's here

**Start here:** [`chatbot-tester/`](chatbot-tester/) needs the least setup: one API key and one site with its knowledge base on. Every folder with a Node script has a `check.mjs` that checks your setup before the first run. It only reads and spends no credits.

| Folder | What it does | Where it runs | Setup |
|---|---|---|---|
| [`chatbot-tester/`](chatbot-tester/) | Tests a chatbot's answers before a client sees them: runs a set of standard questions on each chatbot model, scores the answers and shows what changed since the last run. | Script or CLI | API key, one site with its knowledge base on |
| [`content-gaps/`](content-gaps/) | Finds the questions a site's content can't answer, ranks them in a monthly brief, and gives the site owner a page to answer them by voice or typing. | Script or CLI, Node app | API key, sites with their knowledge base on |
| [`agency-brain/`](agency-brain/) | Indexes an agency's own runbooks and brand guides into a collection beside each client's site knowledge, then answers from both. | Script or CLI | API key, client sites with their knowledge base on, your documents |
| [`slack-answers/`](slack-answers/) | Answers questions in Slack from a site's knowledge base, with the source page. Each thread is one conversation. | Slack bot | API key, one site with its knowledge base on, a Slack app |
| [`alt-text-sweep/`](alt-text-sweep/) | Suggests alt text for every image that lacks it, for an editor to review and approve in bulk. Runs in wp-admin, or across many sites from a CLI. | wp-admin plugin (PHP), Script or CLI | Plugin on each site with AI turned on; the CLI also needs your sign-in and your WordPress account connected on each site |
| [`recording-to-post/`](recording-to-post/) | Turns an audio recording of up to 15 minutes into a draft post with a summary, tags, the transcript and a spoken summary. | wp-admin plugin (PHP) | Plugin on a site with AI turned on |
| [`campaign-page/`](campaign-page/) | Drafts an on-brand campaign page and its hero image from a short brief, ready for approval. | Block editor plugin (JS), wp-admin plugin (PHP) | Plugin on a site with AI turned on, WordPress 7.1 or later |

Inside each folder there is one subfolder per place the code runs: `wp-plugin/`, `block-editor/`, `cli/`, `server/` or `slack-bot/`.

The WordPress plugins install from wp-admin: download their zips from the [latest release](https://github.com/jpollock/wpe-ai-api-examples/releases/latest) and upload them at **Plugins > Add New Plugin > Upload Plugin**.

## Running them for real

- **WordPress plugins** run inside WordPress, so there's nothing else to host.
- **Scripts and CLIs** run on your computer. The [chatbot tester](chatbot-tester/README.md#run-it-on-a-schedule) and the [content gaps monthly run](content-gaps/README.md#run-it-every-month) also show how to run them on a schedule with cron.
- **The Slack bot** runs on any always-on machine with Node 22: it needs no public address. See [Run it on a server](slack-answers/README.md#run-it-on-a-server).
- **The content gaps owner page** stays on your own computer: it has no sign-in, and anyone who can open it can spend your credits.


## Credentials

Each place uses one credential, and the folder's README says which:

- **API key:** for scripts, CLIs, servers and bots. Create one in the WP Engine User Portal under **AI → Gateways & API → API Keys**. The examples read it from `AI_API_KEY`.
- **WordPress connection:** for WordPress plugins on a WP Engine site with AI turned on. The plugin uses the site's own connection, so there's no key to set up.
- **Person's sign-in:** for a CLI that acts on sites as a person (the alt-text sweep CLI). It signs in through the browser.

## Gallery

`gallery/` builds one HTML page that walks through each example: what it does, where it runs, what it needs, and a short demo. Run `npm run build` in `gallery/`, then open `gallery/dist/possibilities.html`.

## Run the tests

Needs Node 22 or later, and PHP 8 for the WordPress plugin tests. The root tests need no install step.

```
npm test
```

The gallery's browser tests run separately: in `gallery/`, run `npm install`, then `npm run test:browser`.

## Decisions

Design decisions are recorded as ADRs in [`docs/adr/`](docs/adr/). Read them before changing the layout or the checks.

## License

[MIT](LICENSE)
