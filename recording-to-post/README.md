# Recording to post

An editor picks an audio recording in the Media Library and gets a draft post: a summary, suggested tags, the full transcript and a spoken version of the summary. The work runs in the background, one step at a time, using the site's own connection to WP Engine AI.

## wp-admin plugin

The plugin adds a **Create post from recording** row action on supported audio files in **Media > Library** (list view) and a **Recording to post** status column. The action isn't shown on other audio formats, or on the spoken-summary files this plugin makes itself.

### Before you start

- A WP Engine site with AI turned on, on WordPress 6.9 or later and PHP 8.1 or later.
- A user who can edit posts (Administrator, Editor or Author) and can edit the recording. An Author sees the action only on their own recordings.

There is no API key to set up. The plugin uses the site's own WordPress connection to WP Engine AI, the same one the platform plugin already holds. If that connection or the platform's request helper is missing, the plugin shows a notice ("This plugin runs on WP Engine sites with AI turned on") and no row action works.

### Install

1. Download `recording-to-post.zip` from the [latest release](https://github.com/jpollock/wpe-ai-api-examples/releases/latest).
2. In wp-admin, go to **Plugins > Add New Plugin > Upload Plugin**, choose the zip and select **Install Now**.
3. Activate **Recording to Post**.
4. Open **Media > Library**, switch to list view and choose **Create post from recording** under an audio file.

For developers: copy the `wp-plugin/` folder into `wp-content/plugins/` and rename it `recording-to-post`.

### Formats and size

MP3, WAV, OGG, WebM, FLAC and M4A are accepted. The plugin picks the audio type from the file extension, so an `.m4a` file is sent as `audio/mp4` even though WordPress labels it `audio/mpeg`. The row action is offered only for those formats. Recordings over 15 minutes, by the length WordPress records for the file, aren't offered the action either. If an unsupported, oversized or too-long file is started anyway (for example from a copied link), the plugin refuses at once with "Convert to MP3, WAV, OGG, WebM or FLAC" (or the 25 MiB or 15-minute message), shows no success notice and starts nothing. No request is made and no credits are spent. A refusal is final, so the status column shows no **Retry** for it.

### The steps

Each step is one WP-Cron event, and each schedules the next:

1. **Transcribe** the recording.
2. **Summarize** the transcript into a headline, a summary and key points.
3. **Suggest tags and categories** from the transcript, offering the names that already exist on the site.
4. **Speak** the summary, saved as a WAV file in the Media Library, with its length and format recorded.
5. **Make the draft.**

The draft gets the headline as its title and the summary as its excerpt. Its body is the summary, the key points as a list, the transcript inside a collapsed **Transcript** block, and the audio. The transcription service returns the transcript without paragraph breaks, so the Transcript block holds it as one long paragraph. The audio file attached to the draft is the spoken summary, not your recording. The recording stays in the Media Library as it was and isn't attached to the draft or linked from it. Tags that already exist are reused and new ones are added. Only categories that already exist are used, and no category is ever created. The draft's author is the person who started it.

The status column shows the current step. If a step fails, the column shows which one and why, with a **Retry** link that resumes from that step. Nothing retries on its own. A step that has been running for more than 10 minutes without finishing shows **Stalled**, with the step that didn't finish and a **Retry** link that resumes from it. A finished recording links to its draft and can't be started again.

### Credits

The API's responses don't carry a credit count, so these are estimates from the published rate card for the default models. Check the account's usage page for real figures.

| Step | Estimate |
|---|---|
| Transcription | 2.25 credits per MB of audio: about 0.04 for a 9-second clip; for 15 minutes, about 8 at 32 kbps mono or about 32 at 128 kbps |
| Summary | about 0.005 credits |
| Tags | about 0.005 credits |
| Speech | about 0.001 credits |

### Drafts only

The plugin only ever makes a draft. Nothing is published. An editor reads the draft, edits it and publishes it, or doesn't.

### WP-Cron

The steps run on WP-Cron, so WP-Cron must run. A site that turns it off (`DISABLE_WP_CRON`) needs a real cron job that calls `wp-cron.php`, for example every minute: `* * * * * curl -s https://your-site.example/wp-cron.php?doing_wp_cron > /dev/null`. Without it the status column stays on **Queued**.

### Long recordings and memory

The plugin accepts recordings up to 15 minutes. It reads the length from the attachment metadata WordPress records for the file; a file without a recorded length is held only to the 25 MiB limit. The longest recording run through the plugin on a live site was 14½ minutes. Every step finished first time, the slowest (tags) in about 54 seconds, and a 15½-minute file was refused before any request.

Each step waits up to 55 seconds for its answer, because WP Engine stops a WP-Cron request after about 70 seconds. In tests, transcription took between 15 and 58 seconds a call, and the time didn't follow the length of the recording. So a slow answer can pass 55 seconds, on a short recording as well as a long one. The step then shows **Failed**, with **Retry**. A retry can get through, because the time varies from call to call. If a step is stopped before it can record the failure, it shows **Stalled** after 10 minutes, with **Retry**.

Credits follow the size of the file, not its length, so record or export mono at 32–64 kbps for speech.

The file is read, base64-encoded and JSON-encoded before it is sent, so peak PHP memory is several times the size of the file. A site may need a higher memory limit for long files (the plugin accepts files up to 25 MiB).

### With Alt Text Sweep

If the Alt Text Sweep plugin is active too, both plugins carry an identical copy of the shared request helper (`includes/wpengine-site.php`). Whichever loads first serves both.

### Tests

```
php recording-to-post/wp-plugin/test/run.php
```

Run it from the repository root.

The tests are plain PHP with small stand-ins for the WordPress functions the logic touches. They need no WordPress, database or Composer.
