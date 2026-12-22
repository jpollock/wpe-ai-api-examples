# Chatbot tester

Before a chatbot goes live, the agency runs the client's own questions through it, gets a score per model, and after any change sees exactly which answers got better or worse.

The script builds a temporary stand-in for the chatbot on each of three models, with the same instructions and the site's knowledge base. It asks every question, has a fourth model grade each answer against the expected one, and writes a scorecard. With `--compare last` it also lists what changed since the previous run, per model. The temporary agents and sessions are deleted when the run ends. If you stop it with Ctrl+C (or it is told to stop), it deletes the temporary agents before it exits, and a second Ctrl+C exits at once. If it is killed with kill -9, an agent can be left behind: delete it in the WP Engine portal.

## What you need

- A WP Engine account with AI turned on.
- A site on that account with its knowledge base on.
- An API key with **Full access**. Put it in `.env` as `AI_API_KEY`. In the WP Engine User Portal, go to **AI → Gateways & API → API Keys**, select **Create API Key**, choose the **Account** key type and **Full access**, and copy the key. It's shown only once.
- Node 22 or later. There is nothing to install.

## Check your setup

Run the check before the first run. It only reads: it changes nothing and spends no credits.

```
cd chatbot-tester/cli
cp .env.example .env        # then paste your key after AI_API_KEY=
node --env-file=.env check.mjs --site alpineoutfitters.example
```

It takes the same options as the script and prints one line per item: `OK`, or `Fix:` with what to do. Use your own site in place of the example. It can't tell whether the key has Full access; only a write shows that.

## Run it

From the same folder:

```
node --env-file=.env chatbot-tester.mjs --site alpineoutfitters.example
```

`--site` takes a bare host or a URL. Use your own site in place of the example. The questions come from `questions.example.json` (each has an `expect` answer) and the chatbot's instructions from `instructions.example.txt`. The example questions are for an outdoor gear store, so on another site most will fail. Replace them with questions that site's visitors ask. Point at your own files with `--questions` and `--instructions`. If the correct answer is "The site doesn't say", the chatbot passes only by admitting it doesn't know.

Each run is saved as `cli/runs/<host>/<timestamp>.json`, next to `cli/runs/<host>/scorecard.html` with every answer. These files stay on your machine.

After the client edits a page, run it again and compare:

```
node --env-file=.env chatbot-tester.mjs --site alpineoutfitters.example --compare last
```

It prints the questions that got fixed and the ones that got worse, for each model, then any questions added or removed since the last run. The first time there is nothing to compare, and it says so.

## Run it on a schedule

To catch a change in the chatbot's answers between client reviews, run it on a schedule. With cron, for example every Monday at 06:00:

```
0 6 * * 1 cd /path/to/chatbot-tester/cli && /path/to/node --env-file=.env chatbot-tester.mjs --site alpineoutfitters.example >> "$HOME/chatbot-tester.log" 2>&1
```

- cron starts with almost no `PATH`, so give the full path to `node`. `command -v node` prints it.
- Run `node --env-file=.env check.mjs --site <your site>` by hand first: it checks the same settings and spends no credits.
- Each run adds a file under `cli/runs/<host>/`, updates the scorecard, and costs credits as below.

## What it costs

In a test run, answering the 6 example questions on the 3 example models cost about 35 credits. The grader, a fourth model, grades every answer and costs extra; the API doesn't report the credits for its calls. More questions, or longer answers, cost more.

## Which knowledge base it tests

The script finds the site's knowledge base by its URL. If more than one knowledge base matches, it uses the most recently updated one and tells you the id it picked. Check that this is the one you meant, especially on a site that has been set up more than once.

## Code lifted from

The unpublished agency console's `examples/chatbot-test/` at commit `ac3044d`: `wpengine.mjs` and the model, grading and scorecard code from `4-test.mjs`. Changes: the site comes from `--site`, the run is saved and compared, errors for the person running it are plain messages, and the key never appears in an error.
