# Content gaps

Every month the agency sees which questions each client's site can't answer. The site owner closes the gaps by answering in a page on the agency's computer, by voice or typing, and the bot uses their answers straight away.

A monthly script asks each site the questions its visitors ask, through a temporary bot that can only search that site's knowledge base. A second model decides whether the site really answered, because knowledge base search always returns something. The script writes a brief that ranks what is missing, and a handoff file with the questions the site can't answer at all. A small page, the owner page, shows the owner those questions and takes their answers by voice or by typing.

## What you need

- A WP Engine account with AI turned on.
- Sites on that account with the knowledge base on.
- An API key with **Full access**. Put it in `.env` as `AI_API_KEY`. In the WP Engine User Portal, go to **AI → Gateways & API → API Keys**, select **Create API Key**, choose the **Account** key type and **Full access**, and copy the key. It's shown only once.
- Node 22 or later. There is nothing to install.

## Check your setup

Each folder has a check that only reads: it changes nothing and spends no credits. Run it before the first run.

```
cd content-gaps/cli
cp .env.example .env        # then paste your key after AI_API_KEY=
node --env-file=.env check.mjs
```

Then, from there, the server folder:

```
cd ../server
cp .env.example .env        # AI_API_KEY, SITE_URL, and HANDOFF_FILE
node --env-file=.env check.mjs
```

The CLI check takes the same options as `content-gaps.mjs`. The server check reads the same settings as `server.mjs` and checks that the port is free. Each prints one line per item: `OK`, or `Fix:` with what to do. Neither can tell whether the key has Full access; only a write shows that.

## The monthly run

From `content-gaps/cli`:

```
node --env-file=.env content-gaps.mjs --month 2026-12
```

With no `--site`, it covers every site with a knowledge base that your key can see. When one site has several, it uses the most recently updated one and says which. If your key can see more than 5 such sites, it prints the count and stops (exit code 2): pass `--site <host>` for one site, or `--all` to run them all. It checks at most 4 sites at a time. To cover only some sites, repeat `--site summitderm.example --site cedarvale.example`. Each takes a bare host or a URL. The questions come from `questions.example.json`, a list of visitor questions that it asks every site. The example questions are for an outdoor gear store, so on an unrelated site every question will show as a gap. Replace them with questions that site's visitors ask. Point at your own list with `--questions`.

It writes two files next to the script, in `content-gaps/cli/`, whatever folder you run it from, and prints that folder. Git ignores them:

- `gaps-2026-12.md`, the brief: for each site, what is "Not covered", then what is "Partly covered", with a page to write or improve for each.
- `handoff-2026-12.json`, the questions the site can't answer at all, for the owner page.

A model judges each answer, so the counts vary between runs and are estimates. The temporary bots and sessions are deleted when the run ends. If you stop it with Ctrl+C (or it is told to stop), it deletes the temporary bots before it exits, and a second Ctrl+C exits at once. If it is killed with kill -9, a bot can be left behind: delete it in the WP Engine portal.

### Run it every month

With cron, for example at 07:00 on the first of each month:

```
0 7 1 * * cd /path/to/content-gaps/cli && /path/to/node --env-file=.env content-gaps.mjs --month $(date +\%Y-\%m) --all >> "$HOME/content-gaps.log" 2>&1
```

- cron starts with almost no `PATH`, so give the full path to `node`. `command -v node` prints it.
- In a crontab, `%` starts a new line unless it's written `\%`, as above.
- Unattended, pass `--all` or one `--site` for each site. Without them, more than 5 sites stops the run with exit code 2.
- Run `node --env-file=.env check.mjs` by hand first: it checks the same settings and spends no credits.


## The owner page

The owner page shows the open questions and takes the owner's answer by voice or by typing. It turns the answer into a short page, the owner approves it, and the bot uses it.

From `content-gaps/server`:

```
node --env-file=.env server.mjs
```

Then open http://127.0.0.1:4400. If another program is using port 4400, start it with `PORT=4411 node --env-file=.env server.mjs` and open http://127.0.0.1:4411 instead. Set `HANDOFF_FILE` to the `handoff-2026-12.json` the monthly run wrote. The page then lists that site's open questions and records each answer in the file. Without `HANDOFF_FILE` it still runs, with nothing waiting in the queue. The "Check the bot" box under the phone asks the bot a visitor's question, so you can see it use the answer.

The answers go into a temporary knowledge base, "Owner's answers", that is deleted when you stop the page with Ctrl+C, when it is told to stop, or when you close the terminal window. The site's own knowledge base is only read. Anything the owner should keep has to be added to the site itself.

If the page crashes or is killed with kill -9, an 'Owner's answers' knowledge base can be left behind. Delete it in the WP Engine portal.

Keep this app on your own computer. Anyone who can open it can spend your credits. It has no sign-in, so don't put it on a server.

## Settings

| Variable | Folder | What it is |
|---|---|---|
| `SITE_URL` | `server/` | The site the owner is answering for, for example `https://summitderm.example`. |
| `HANDOFF_FILE` | `server/` | Path to the handoff file from the monthly run. Optional. |

## What it costs

Each question costs credits for the bot's answer and for the judge. A run of 6 questions on a few sites is small, and a run across many sites with many questions is not, so try `--site` with the example questions first. The owner page spends credits when the owner answers and when you check the bot.

## Code lifted from

The unpublished agency console's `examples/gap-finder.mjs`, `server/judge.ts`, `server/brief.ts`, `server/handoff.mjs` and `examples/teach-your-site/` at commit `ac3044d`. Changes: the script covers every site the key can see and takes `--month`, the judge, brief and handoff are plain `.mjs`, each folder carries its own copy of the helpers, the questions are new, and errors for the person running it are plain messages. The owner page keeps the phone screens and drops the demo's website view, photos and read-aloud.
