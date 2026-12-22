# Slack answers

Staff ask questions in Slack and get answers from the company site's knowledge base. Each Slack thread is one conversation, so a follow-up like "and on Sundays?" keeps its context.

The bot runs on your own computer. It connects out to Slack (Socket Mode), so it needs no public address, hosting or tunnel. It makes one agent that can search the site's knowledge base, and one API session for each Slack thread. Each reply is the answer, then `From: <page title> · <address>` for each page the answer cited. Some answers cite nothing even when they searched. Then the reply ends with `Related: <title> · <address>`, the top page the search found.

## What you need

- A WP Engine account with AI turned on, and a site on it with the knowledge base on.
- An API key with **Full access**. Put it in `.env` as `AI_API_KEY`. In the WP Engine User Portal, go to **AI → Gateways & API → API Keys**, select **Create API Key**, choose the **Account** key type and **Full access**, and copy the key. It's shown only once.
- A Slack workspace where you can add an app. If your company workspace doesn't allow that, create a free test workspace at https://slack.com/get-started.
- Node 22 or later. There is nothing to install.

## Set up the Slack app

1. Go to https://api.slack.com/apps, select **Create New App**, then **From a manifest**. Pick your workspace and paste in `slack-bot/manifest.example.json`. It asks for the least it needs: the bot scopes `app_mentions:read`, `chat:write` and `im:history`, the `app_mention` and `message.im` events, Socket Mode on, and the Messages tab in the app's Home so people can message it directly. Change the display name if you like.
2. Under **Basic Information**, find **App-Level Tokens**, select **Generate Token and Scopes**, give it the `connections:write` scope, and copy the token. This is `SLACK_APP_TOKEN`.
3. Under **Install App**, select **Install to Workspace**. Then, under **OAuth & Permissions**, copy the **Bot User OAuth Token**. This is `SLACK_BOT_TOKEN`.

Both tokens are secret. Keep them in `.env`, which Git ignores, and never paste them into a chat or a file you share.

## Check your setup

Run the check before you start the bot. It only reads: it changes nothing and spends no credits.

```
cd slack-answers/slack-bot
cp .env.example .env        # then fill in the four settings
node --env-file=.env check.mjs
```

It checks the API key, the site's knowledge base and the shape of both Slack tokens, and asks Slack whether it accepts the bot token (`auth.test`, which changes nothing). Each line is `OK`, or `Fix:` with what to do. It can't tell whether the key has Full access; only a write shows that.

## Run it

From the same folder:

```
node --env-file=.env bot.mjs
```

It checks the Slack tokens and the API key, finds the site's knowledge base, and prints `Listening.` If a token or the key is refused, it says which setting to fix and exits with code 1. If the site has more than one knowledge base, it uses the most recently updated one and says which.

In Slack:

- In a channel, invite the bot (`/invite @Site answers`), then mention it with your question: `@Site answers do you ship to Canada?` It replies in a thread.
- To follow up in a channel thread, mention the bot again in that thread. The bot has no permission to read channel history, so it only sees messages that mention it. That keeps it out of the rest of the channel.
- Direct message it from the app's Messages tab. Every message reaches it, so you don't need to mention it. Keep going in the thread it started, or start a new thread for a new topic.

Messages in one thread are answered one at a time, in order. Different threads are answered side by side.

If a question fails (the API is down or the answer times out), the bot says "Sorry, I couldn't answer that just now." in the thread, prints the reason in its console, and keeps running.

## Stopping and restarting

Threads are held in memory. Stop the bot with Ctrl+C (or kill it, or close the terminal): it closes the connection, deletes every session and its agent, then exits. A second Ctrl+C exits at once. If it is killed with kill -9, sessions and the agent can be left behind: delete them in the WP Engine portal.

After a restart, every thread starts again. A follow-up in an old thread works, but the bot has forgotten the earlier turns. Sessions stay open while the bot runs, so a long thread's context grows, and each turn costs credits.

The bot answers from one site. For a second site, run a second copy with its own `SITE_URL` and its own Slack app.

## Run it on a server

The bot only makes outgoing connections, to Slack (Socket Mode) and to the API, so the machine it runs on needs no public address and no open port. Any always-on machine with Node 22 or later can run it. It has no packages to install and writes no files.

Whatever keeps it running has to:

- **Start it again if it stops.** If the connection to Slack drops, the bot reconnects by itself. It exits on its own only when a token or the key is refused (exit code 1), and restarting won't fix that: correct the setting it names.
- **Stop it with SIGTERM, and wait for it.** On SIGTERM it deletes its sessions and its agent, then exits with code 143. A forced stop (SIGKILL, or `kill -9`) leaves them behind, to delete in the WP Engine portal.
- **Pass the settings.** The four settings in `.env.example` can come from a `.env` file or from the environment. Without a `.env` file, start it with `node bot.mjs`.

Threads are held in memory, so a restart forgets them (see Stopping and restarting).

With Docker, from `slack-answers/slack-bot`, after `node --env-file=.env check.mjs` passes:

```
docker run -d --name site-answers --init --restart unless-stopped --stop-timeout 30 \
  --env-file .env -v "$PWD":/app:ro -w /app node:22-alpine node bot.mjs
```

- `docker logs -f site-answers` shows `Listening.` once it's connected.
- `docker stop site-answers` sends SIGTERM and gives the bot up to 30 seconds to delete its sessions and agent.
- Docker reads `.env` as it is: no quotes around the values.

## Settings

| Variable | Folder | What it is |
|---|---|---|
| `AI_API_KEY` | `slack-bot/` | Your WP Engine AI API key, with Full access. |
| `SITE_URL` | `slack-bot/` | The site the bot answers from, for example `https://summitderm.example`. |
| `SLACK_BOT_TOKEN` | `slack-bot/` | The Slack app's Bot User OAuth Token. This is a secret. |
| `SLACK_APP_TOKEN` | `slack-bot/` | The Slack app-level token with the `connections:write` scope. This is a secret. |

## What it costs

Each question costs about 1.25 credits: the answer and its searches. The bot prints the credits and seconds for each answered question in its console, not in Slack. A long thread costs more per turn as it grows.

## How it talks to Slack

`slack.mjs` is a few small functions over Slack's Web API and Socket Mode, with no Slack library: it asks `apps.connections.open` for a WebSocket address and opens it with Node's built-in `WebSocket`. It acknowledges every event before working on it, reconnects when Slack asks it to or the connection drops, and replies with `chat.postMessage`. If Slack redelivers an event whose acknowledgement was lost, the bot may answer twice. The reasoning is in `docs/adr/0005-slack-transport.md`.
