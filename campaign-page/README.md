# Campaign page

A marketer describes a campaign in a few lines and gets one draft page: a title, the copy and a generated hero image. A person reads the draft, edits it and sends it for approval, like any other page. Nothing is published.

There are two ways in, and each folder works on its own:

- `block-editor/` adds a **Campaign brief** block. Type the brief into the block and it makes the draft.
- `wp-plugin/` adds **Pages > New campaign page** in wp-admin, a form with one box for the brief.

Both use the WordPress AI Client on the site's own WP Engine connection. There is no API key to set up.

## Before you start

- A WP Engine site with AI turned on, on WordPress 7.1 or later and PHP 8.1 or later. The AI Client's WP Engine provider comes from the platform.
- A user who can edit pages (Administrator or Editor).

If the AI Client is missing, the plugin shows a notice ("This plugin runs on WP Engine sites with AI turned on") and makes nothing.

## Install

1. Download `campaign-page-block.zip` (block editor) or `campaign-page.zip` (wp-admin), or both, from the [latest release](https://github.com/jpollock/wpe-ai-api-examples/releases/latest).
2. In wp-admin, go to **Plugins > Add New Plugin > Upload Plugin**, choose a zip and select **Install Now**. Repeat for the second zip if you want both.
3. Activate the plugin on the Plugins screen.
4. Block editor: add the **Campaign brief** block to a page or post, type the brief and choose **Make a draft page**. wp-admin: open **Pages > New campaign page**.

For developers: copy `block-editor/` or `wp-plugin/` (or both) into `wp-content/plugins/`. Name the block-editor folder `campaign-page-block` and the wp-admin folder `campaign-page`. WordPress needs a different folder name for each, so both can be active together.

The block makes a separate draft page. The page you put the block into is only a workspace: the editor saves it as its own draft when you insert the block, and it shows nothing on the site. Discard it (move it to the Trash) when the new draft is made. Pages and posts that hold the block render nothing on the front end.

Both plugins can be active at the same time. Each folder holds the same `campaign-draft.php`, which declares its functions only once, so the two don't clash. They read one Brand notes setting.

## What the browser sends

Only the brief, and only to the site's own server:

- In the block editor, the block calls `POST campaign-page/v1/draft` on the same site through `wp.apiFetch`, with `{ "brief": "..." }`. WordPress adds the REST nonce.
- In wp-admin, the form posts the brief and a nonce to `admin-post.php` on the same site.

The browser never sees a key or a token, and never calls the AI API.

## What the server calls

One request makes the whole draft, text first and then the image:

1. `wp_ai_client_prompt()` then `generate_text_result()` writes the title, the copy and a one-sentence picture description.
2. `wp_ai_client_prompt()` then `generate_image_result()` makes the hero image from that description.
3. The image is saved in the Media Library (owned by the person who asked, attached to the draft) and put first in the page, as an image block. The copy follows. The copy arrives as one Classic block, so choose **Convert to blocks** in the editor to turn it into paragraph and heading blocks before you edit it.

If the AI Client can't make the image, the plugin tries once more with `POST /v1/images/generations`, using the same image model. That second try runs only when the alt-text-sweep or recording-to-post plugin is also active, because it uses their shared site request helper (`aiex_site_post`). If the second try fails or isn't there, the draft is still made without an image, with the notice "Hero image not generated: <reason>".

The copy goes through `wp_kses_post` before it is saved. The brief and the Brand notes are plain text. A brief over 1000 characters is refused, from the block and from the admin screen alike. Brand notes over 2000 characters are cut.

## Credits per draft

The API's responses don't carry a credit count, so this is an estimate from the published rate card:

| Part | Estimate |
|---|---|
| Hero image (lite image model) | about 0.03 credits |
| Text (Flash-class model, a short page) | about 0.01 to 0.02 credits |

That is about 0.05 credits for a draft. Check the account's usage page for real figures.

## Change the models

The AI Client is given a model preference for each call, because with no preference it can pick a much dearer model. The two ids are constants at the top of `campaign-draft.php`:

```php
define( 'CAMPAIGN_PAGE_TEXT_MODEL', 'google/gemini-3.8-flash' );
define( 'CAMPAIGN_PAGE_IMAGE_MODEL', 'google/gemini-3.1-flash-lite-image' );
```

Change the id in `campaign-draft.php`, then copy the file over the other folder's copy so the two stay identical.

Copy each id exactly as the WP Engine provider lists it on your site, in the form `provider/model`. To print the list, run this with WP-CLI on the site:

```
wp eval '$c = \WordPress\AiClient\AiClient::defaultRegistry()->getProviderClassName( "wpengine" ); foreach ( $c::modelMetadataDirectory()->listModelMetadata() as $m ) { echo $m->getId(), "\n"; }'
```

A misspelt or retired id doesn't stop the draft: the AI Client falls back to its default model for that call, which costs more. After you change an id, check it against the site's model list, and check the account's usage page after the first draft. The plugin doesn't record which model served a draft. The image id is also the one the second image try sends.

## The hero image and alt text

The hero image is saved in the Media Library with no alt text on the attachment. The image block in the page carries the page title as its alt text. If the alt-text-sweep plugin is also active, it counts these hero images and suggests alt text for them like any other image.

## Brand notes

**Settings > Campaign page** has a **Brand notes** box: voice, words to use and words to avoid. It is sent with every brief. Only users who can manage options can change it, and both plugins read the same saved text.

## Drafts only, and Send for approval

The plugin only ever makes a draft page. After a draft is made, **Send for approval** moves it to WordPress's Pending Review status and does nothing else: no email and no custom status. It works only on a draft page that this plugin made, and only for a user who can edit that page. An editor then reviews and publishes it the usual way.

## On a brand's own server

These plugins run inside WordPress on a WP Engine site. On a brand's own non-WP-Engine server the AI Client's WP Engine provider isn't there, so the same tool needs an API key held on that server. A personal sign-in has no role there: each person can't sign in with their own WP Engine account.

## Tests

Run both from the repository root:

```
php campaign-page/block-editor/test/run.php
php campaign-page/wp-plugin/test/run.php
```

The tests are plain PHP with small stand-ins for the WordPress functions the logic touches. They need no WordPress install.
