# Agency brain

An agency keeps its own notes for each client: brand guides, runbooks, statements of work. This tool loads those documents for one client into a collection of their own, then answers questions from that collection and the client's site knowledge base together.

`index` reads the Markdown, text and HTML files in a folder and adds them to a collection named `<client>-agency`. `ask` makes a temporary bot that can search both that collection and the client's site, answers, and prints where the answer came from, labelled `(agency)` or `(site)`. The temporary bot and its session are deleted when the question is answered. If you stop it with Ctrl+C (or it is told to stop), it deletes the bot before it exits, and a second Ctrl+C exits at once. If it is killed with kill -9, a bot can be left behind: delete it in the WP Engine portal.

## What you need

- A WP Engine account with AI turned on.
- For each client, a site on that account with its knowledge base on. Without one, the brain still answers from your documents and says so.
- An API key with **Full access**. Put it in `.env` as `AI_API_KEY`. In the WP Engine User Portal, go to **AI → Gateways & API → API Keys**, select **Create API Key**, choose the **Account** key type and **Full access**, and copy the key. It's shown only once.
- Node 22 or later. There is nothing to install.

## Check your setup

Run the check before the first run. It only reads: it changes nothing and spends no credits.

```
cd agency-brain/cli
cp .env.example .env        # then paste your key after AI_API_KEY=
node --env-file=.env check.mjs --client summitderm
```

It reads the clients file the way the script does (see below) and checks each client's site, or only the one you name with `--client`. Each line is `OK`, or `Fix:` with what to do. It can't tell whether the key has Full access; only a write shows that.

## Run it

From the same folder:

```
node --env-file=.env agency-brain.mjs index --client summitderm ./docs.example
node --env-file=.env agency-brain.mjs ask --client summitderm "What tone do we use on their blog?"
```

`index` takes the folder to read, including its subfolders. It reads Markdown (`.md`), text (`.txt`) and HTML (`.html`) files and skips anything else, saying how many it skipped. HTML is turned into plain text first. A file that the API rejects is listed by name with the API's reason, and the rest still index. Running `index` again on the same folder replaces each document, so editing a file and re-running is how you update it. After the `Indexed N documents` line it says how many were new, updated or unchanged, for example `0 new, 1 updated, 2 unchanged` on a re-run. Removing a file from the folder does not remove it from the collection.

When it finishes it waits until search can find what you just added, which takes a few seconds, and prints `Ready.`. Then `ask` works straight away.

`ask` prints the answer, then a `From:` line for each page it cited. Some answers cite nothing even when they searched, so then it prints a `Searched:` line with the top page from each collection instead.

## Which site is which client

The brain needs each client's site address to find its knowledge base. It reads a small JSON file that maps the client name, in lower case, to the site:

```
{ "summitderm": "https://summitderm.example" }
```

By default that is `clients.json` beside the script. If there is none, it uses `clients.example.json` and says so. Copy the example to `clients.json` and replace each URL with the client's real site address, the site whose knowledge base is turned on. The `.example` addresses in the example file have no knowledge base, so with them `ask` answers from your documents only. Git ignores `clients.json`. Use `--clients <file>` to read a file somewhere else.

Client names are lower-cased, so `SummitDerm` and `summitderm` are the same client. If a site has more than one knowledge base, the brain uses the most recently updated one and tells you the id it picked.

## Forgetting a client

The collection for each client stays on your account until you delete it. To remove it:

```
node --env-file=.env agency-brain.mjs --forget --client summitderm
```

It deletes the `summitderm-agency` collection and says so. If there is none, it says that and exits normally. The client's site knowledge base is never changed.

## Settings

| Variable | Folder | What it is |
|---|---|---|
| `AI_API_KEY` | `cli/` | Your WP Engine AI API key, with Full access. |

## What it costs

Each question costs about 1.5 credits: the bot's answer and its searches of both collections. The script prints the credits and seconds for the question it just asked. Indexing and forgetting cost no credits.

## Code lifted from

The unpublished agency console's `examples/chatbot-test/wpengine.mjs` at commit `ac3044d`, through the helper in `chatbot-tester/cli/wpengine.mjs`. This folder carries a byte-identical copy of that helper, which now also has the collection, bulk index and citation functions. The index, ask and forget commands are new.
