<?php
/**
 * Campaign page: one short brief in, one draft page with a hero image out.
 *
 * The text and the image both come from the WordPress AI Client, which uses the site's own
 * WP Engine credential. This file never reads, stores or prints a credential.
 *
 * This file is byte-identical in block-editor/ and wp-plugin/ (ADR 0007). Both plugins can be
 * active at once: whichever loads first declares everything, and the second copy returns here.
 *
 * - campaign_page_build_prompt( $brief, $brand_notes )  the text prompt.
 * - campaign_page_parse( $text )                         TITLE, BODY and IMAGE parts, with defaults.
 * - campaign_page_make_draft( $brief, $fallback, $ai )   the draft page, or a WP_Error.
 * - campaign_page_send_for_approval( $id )               a draft this plugin made becomes Pending Review.
 */

defined( 'ABSPATH' ) || exit;

// A second copy of this file declares nothing. The declarations sit inside the block below because
// PHP binds top-level functions when a file is compiled, before this return could run.
if ( function_exists( 'campaign_page_make_draft' ) ) {
	return;
}

if ( ! function_exists( 'campaign_page_make_draft' ) ) {

	// Model ids. To use other models, change these two lines (see the README, "Change the models").
	// Text: a Flash-class model. Image: the lite image model. Each is passed to the AI Client as a
	// preference, because with no preference the client can pick a much dearer model.
	define( 'CAMPAIGN_PAGE_TEXT_MODEL', 'google/gemini-3.8-flash' );
	define( 'CAMPAIGN_PAGE_IMAGE_MODEL', 'google/gemini-3.1-flash-lite-image' );

	// Longest brief and brand notes, in characters. Longer input is cut.
	define( 'CAMPAIGN_PAGE_MAX_BRIEF', 1000 );
	define( 'CAMPAIGN_PAGE_MAX_NOTES', 2000 );

	// Option and meta names.
	define( 'CAMPAIGN_PAGE_NOTES_OPTION', 'campaign_page_brand_notes' );
	define( 'CAMPAIGN_PAGE_MADE_META', '_campaign_page_made' );
	define( 'CAMPAIGN_PAGE_NOTICE_META', '_campaign_page_notice' );

	// Defaults for parts the model leaves out.
	define( 'CAMPAIGN_PAGE_DEFAULT_TITLE', 'Campaign page' );

	// ---- Input -----------------------------------------------------------------------------

	/** Plain text, tags removed, cut to $max characters. */
	function campaign_page_clean( $text, int $max ): string {
		$text = sanitize_textarea_field( is_string( $text ) ? $text : '' );
		if ( function_exists( 'mb_substr' ) ) {
			return trim( mb_substr( $text, 0, $max ) );
		}
		return trim( substr( $text, 0, $max ) );
	}

	/** REST validate_callback: a non-empty string within the cap. */
	function campaign_page_valid_brief( $value ): bool {
		if ( ! is_string( $value ) || '' === trim( $value ) ) {
			return false;
		}
		$length = function_exists( 'mb_strlen' ) ? mb_strlen( $value ) : strlen( $value );
		return $length <= CAMPAIGN_PAGE_MAX_BRIEF;
	}

	/** REST sanitize_callback for the brief. */
	function campaign_page_clean_brief( $value ): string {
		return campaign_page_clean( $value, CAMPAIGN_PAGE_MAX_BRIEF );
	}

	/** Sanitise callback for the Brand notes option. */
	function campaign_page_clean_notes( $value ): string {
		return campaign_page_clean( $value, CAMPAIGN_PAGE_MAX_NOTES );
	}

	/** The saved Brand notes, or an empty string. */
	function campaign_page_brand_notes(): string {
		return campaign_page_clean_notes( get_option( CAMPAIGN_PAGE_NOTES_OPTION, '' ) );
	}

	// ---- Prompt and parsing ----------------------------------------------------------------

	function campaign_page_build_prompt( string $brief, string $brand_notes ): string {
		$brief       = campaign_page_clean( $brief, CAMPAIGN_PAGE_MAX_BRIEF );
		$brand_notes = campaign_page_clean( $brand_notes, CAMPAIGN_PAGE_MAX_NOTES );

		$prompt = "You write the first draft of one web page for a marketing campaign.\n\n"
			. "Campaign brief:\n" . $brief . "\n\n";
		if ( '' !== $brand_notes ) {
			$prompt .= "Brand notes (follow these):\n" . $brand_notes . "\n\n";
		}
		$prompt .= "Reply in exactly this format. Each label starts a line.\n"
			. "TITLE: a page title of at most 70 characters, plain text\n"
			. "BODY:\n"
			. "the page copy as simple HTML: short paragraphs in <p>, subheadings in <h2>, and a <ul> list if it helps. No <html>, <body>, <h1> or images.\n"
			. "IMAGE: one sentence describing a hero image that fits the copy. The image has no text, logos or faces.\n";
		return $prompt;
	}

	/**
	 * Split the model's reply into title, body HTML and image prompt. Missing parts get defaults.
	 *
	 * @return array{title: string, body_html: string, image_prompt: string}
	 */
	function campaign_page_parse( string $text ): array {
		$text = trim( preg_replace( '/^[ \t]*```[a-z]*[ \t]*$/im', '', $text ) );
		$part = array();

		$pieces = preg_split( '/^[ \t]*\**(TITLE|BODY|IMAGE)\**[ \t]*:\**[ \t]*/im', $text, -1, PREG_SPLIT_DELIM_CAPTURE );
		if ( is_array( $pieces ) && count( $pieces ) > 1 ) {
			// $pieces is: text before the first label, then label, text, label, text, ...
			for ( $i = 1; $i + 1 < count( $pieces ); $i += 2 ) {
				$label = strtolower( $pieces[ $i ] );
				if ( ! isset( $part[ $label ] ) ) {
					$part[ $label ] = trim( $pieces[ $i + 1 ] );
				}
			}
		} else {
			$part['body'] = $text;
		}

		$title = sanitize_text_field( $part['title'] ?? '' );
		if ( '' === $title ) {
			$title = CAMPAIGN_PAGE_DEFAULT_TITLE;
		}

		$image = sanitize_text_field( $part['image'] ?? '' );
		if ( '' === $image ) {
			$image = 'A hero image for a web page titled "' . $title . '". No text, logos or faces.';
		}

		return array(
			'title'        => $title,
			'body_html'    => wp_kses_post( $part['body'] ?? '' ),
			'image_prompt' => $image,
		);
	}

	// ---- The AI Client, behind two small functions ------------------------------------------

	/** One place for the model preference, so a change to the AI Client's argument form is one edit. */
	function campaign_page_prefer_model( $builder, string $model ) {
		return $builder->using_model_preference( $model );
	}

	/** A short, plain reason from an error, safe to show. */
	function campaign_page_reason( $error ): string {
		$message = is_wp_error( $error ) ? $error->get_error_message() : (string) $error;
		$message = sanitize_text_field( $message );
		if ( '' === $message ) {
			$message = 'unknown error';
		}
		return function_exists( 'mb_substr' ) ? mb_substr( $message, 0, 200 ) : substr( $message, 0, 200 );
	}

	/** Text from the AI Client. Returns the reply or a WP_Error. */
	function campaign_page_ai_text( string $prompt ) {
		if ( ! function_exists( 'wp_ai_client_prompt' ) ) {
			return new WP_Error( 'campaign_page_no_ai_client', 'The WordPress AI Client is not available on this site.' );
		}
		try {
			// WP Engine AI 1 [chat]: writes the campaign page from the brief
			// WP Engine AI: the request leaves here (this site's WP Engine connection).
			$builder = campaign_page_prefer_model( wp_ai_client_prompt( $prompt ), CAMPAIGN_PAGE_TEXT_MODEL );
			$result  = $builder->generate_text_result();
			if ( is_wp_error( $result ) ) {
				return $result;
			}
			return (string) $result->toText();
		} catch ( Throwable $e ) {
			return new WP_Error( 'campaign_page_ai_text', $e->getMessage() );
		}
	}

	/** An image from the AI Client. Returns array( bytes, mime ) or a WP_Error. */
	function campaign_page_ai_image( string $prompt ) {
		if ( ! function_exists( 'wp_ai_client_prompt' ) ) {
			return new WP_Error( 'campaign_page_no_ai_client', 'The WordPress AI Client is not available on this site.' );
		}
		try {
			// WP Engine AI 2 [image]: makes the page's hero image
			// WP Engine AI: the request leaves here (this site's WP Engine connection).
			$builder = campaign_page_prefer_model( wp_ai_client_prompt( $prompt ), CAMPAIGN_PAGE_IMAGE_MODEL );
			$result  = $builder->generate_image_result();
			if ( is_wp_error( $result ) ) {
				return $result;
			}
			$file = $result->toImageFile();
			if ( ! $file->isInline() ) {
				return new WP_Error( 'campaign_page_image_remote', 'The image came back as a link, not as image data.' );
			}
			return array(
				'bytes' => (string) base64_decode( (string) $file->getBase64Data(), true ),
				'mime'  => (string) $file->getMimeType(),
			);
		} catch ( Throwable $e ) {
			return new WP_Error( 'campaign_page_ai_image', $e->getMessage() );
		}
	}

	// ---- Image handling --------------------------------------------------------------------

	/** File extension and MIME type from the first bytes, or null when it is not a supported image. */
	function campaign_page_image_type( string $bytes ): ?array {
		if ( 0 === strncmp( $bytes, "\x89PNG\r\n\x1a\n", 8 ) ) {
			return array( 'png', 'image/png' );
		}
		if ( 0 === strncmp( $bytes, "\xFF\xD8\xFF", 3 ) ) {
			return array( 'jpg', 'image/jpeg' );
		}
		if ( 0 === strncmp( $bytes, 'RIFF', 4 ) && 'WEBP' === substr( $bytes, 8, 4 ) ) {
			return array( 'webp', 'image/webp' );
		}
		if ( 0 === strncmp( $bytes, 'GIF8', 4 ) ) {
			return array( 'gif', 'image/gif' );
		}
		return null;
	}

	/**
	 * The hero image bytes: the AI Client first, then one try through $fallback_post when there is one.
	 *
	 * @param callable      $image_fn      Returns array( bytes, mime ) or a WP_Error.
	 * @param callable|null $fallback_post aiex_site_post()-shaped: ( $path, $body ) => array( status, body ) or WP_Error.
	 * @return string|WP_Error Image bytes, or an error whose message is the reason.
	 */
	function campaign_page_get_image( string $prompt, callable $image_fn, ?callable $fallback_post ) {
		$first = $image_fn( $prompt );
		if ( ! is_wp_error( $first ) && is_array( $first ) && is_string( $first['bytes'] ?? null ) && null !== campaign_page_image_type( $first['bytes'] ) ) {
			return $first['bytes'];
		}
		$reason = is_wp_error( $first ) ? campaign_page_reason( $first ) : 'the AI Client returned no usable image';

		if ( null === $fallback_post ) {
			return new WP_Error( 'campaign_page_no_image', $reason );
		}

		// WP Engine AI 3 [image]: if no image came back and the alt text or recording plugin is also active, asks the image endpoint directly through the site's connection
		$res = $fallback_post(
			'/v1/images/generations',
			array(
				'model'  => CAMPAIGN_PAGE_IMAGE_MODEL,
				'prompt' => $prompt,
				'size'   => '1024x1024',
			)
		);
		if ( is_wp_error( $res ) ) {
			return new WP_Error( 'campaign_page_no_image', $reason . '; the second try failed: ' . campaign_page_reason( $res ) );
		}
		$b64   = is_array( $res ) && is_array( $res['body'] ?? null ) ? ( $res['body']['data'][0]['b64_json'] ?? '' ) : '';
		$bytes = is_string( $b64 ) && '' !== $b64 ? base64_decode( $b64, true ) : false;
		if ( false === $bytes || null === campaign_page_image_type( $bytes ) ) {
			return new WP_Error( 'campaign_page_no_image', $reason . '; the second try returned no usable image' );
		}
		return $bytes;
	}

	/**
	 * Save image bytes to the media library, owned by the current user and attached to the draft.
	 *
	 * @return string|WP_Error The image block markup, or an error.
	 */
	function campaign_page_sideload( int $page_id, string $bytes, string $title ) {
		$type = campaign_page_image_type( $bytes );
		if ( null === $type ) {
			return new WP_Error( 'campaign_page_bad_image', 'the image is not a PNG, JPEG, WebP or GIF' );
		}
		list( $ext, $mime ) = $type;

		$name   = 'campaign-page-' . gmdate( 'Ymd-His' ) . '-' . bin2hex( random_bytes( 4 ) ) . '.' . $ext;
		$upload = wp_upload_bits( $name, null, $bytes );
		if ( ! is_array( $upload ) || ! empty( $upload['error'] ) ) {
			return new WP_Error( 'campaign_page_upload', is_array( $upload ) ? (string) $upload['error'] : 'the upload failed' );
		}

		$attachment = wp_insert_attachment(
			wp_slash(
				array(
					'post_mime_type' => $mime,
					'post_title'     => $title,
					'post_content'   => '',
					'post_status'    => 'inherit',
					'post_author'    => get_current_user_id(),
				)
			),
			$upload['file'],
			$page_id,
			true
		);
		if ( is_wp_error( $attachment ) ) {
			return $attachment;
		}

		if ( ! function_exists( 'wp_generate_attachment_metadata' ) ) {
			require_once ABSPATH . 'wp-admin/includes/image.php';
		}
		wp_update_attachment_metadata( $attachment, wp_generate_attachment_metadata( $attachment, $upload['file'] ) );

		return '<!-- wp:image {"id":' . (int) $attachment . ',"sizeSlug":"full","linkDestination":"none"} -->' . "\n"
			. '<figure class="wp-block-image size-full"><img src="' . esc_url( wp_get_attachment_url( $attachment ) ) . '" alt="' . esc_attr( $title ) . '" class="wp-image-' . (int) $attachment . '"/></figure>' . "\n"
			. '<!-- /wp:image -->';
	}

	// ---- The draft -------------------------------------------------------------------------

	/**
	 * Make one draft page from a brief: text, then the hero image, in this one call.
	 *
	 * Callers check the capability (and, in a browser, the nonce) before calling this.
	 *
	 * @param string        $brief         What the campaign is about.
	 * @param callable|null $fallback_post Request function for the image fallback, shaped like aiex_site_post(). Null means no fallback.
	 * @param array         $ai            Optional 'text' and 'image' callables, for tests. Defaults call the AI Client.
	 * @return array{id: int, notice: string}|WP_Error
	 */
	function campaign_page_make_draft( string $brief, ?callable $fallback_post = null, array $ai = array() ) {
		$brief = campaign_page_clean( $brief, CAMPAIGN_PAGE_MAX_BRIEF );
		if ( '' === $brief ) {
			return new WP_Error( 'campaign_page_empty_brief', 'Describe the campaign first.' );
		}
		$text_fn  = $ai['text'] ?? 'campaign_page_ai_text';
		$image_fn = $ai['image'] ?? 'campaign_page_ai_image';

		$text = $text_fn( campaign_page_build_prompt( $brief, campaign_page_brand_notes() ) );
		if ( is_wp_error( $text ) ) {
			return $text;
		}
		$parsed = campaign_page_parse( (string) $text );

		$id = wp_insert_post(
			wp_slash(
				array(
					'post_type'    => 'page',
					'post_status'  => 'draft',
					'post_title'   => $parsed['title'],
					'post_content' => $parsed['body_html'],
					'post_author'  => get_current_user_id(),
				)
			),
			true
		);
		if ( is_wp_error( $id ) ) {
			return $id;
		}
		update_post_meta( $id, CAMPAIGN_PAGE_MADE_META, '1' );

		$notice = '';
		$bytes  = campaign_page_get_image( $parsed['image_prompt'], $image_fn, $fallback_post );
		$block  = is_wp_error( $bytes ) ? $bytes : campaign_page_sideload( (int) $id, $bytes, $parsed['title'] );
		if ( is_wp_error( $block ) ) {
			$notice = 'Hero image not generated: ' . campaign_page_reason( $block );
			update_post_meta( $id, CAMPAIGN_PAGE_NOTICE_META, wp_slash( $notice ) );
		} else {
			wp_update_post(
				wp_slash(
					array(
						'ID'           => $id,
						'post_status'  => 'draft',
						'post_content' => $block . "\n\n" . $parsed['body_html'],
					)
				),
				true
			);
		}

		return array(
			'id'     => (int) $id,
			'notice' => $notice,
		);
	}

	/**
	 * Send for approval: a draft page this plugin made becomes Pending Review. Nothing else changes.
	 *
	 * Callers check edit_pages and the nonce. This checks the page itself: it must exist, be a page
	 * this plugin made, still be a draft, and be editable by the current user.
	 *
	 * @return true|WP_Error
	 */
	function campaign_page_send_for_approval( int $id ) {
		$page = $id > 0 ? get_post( $id ) : null;
		if ( ! $page || 'page' !== $page->post_type ) {
			return new WP_Error( 'campaign_page_not_found', 'That page was not found.' );
		}
		if ( ! current_user_can( 'edit_post', $id ) ) {
			return new WP_Error( 'campaign_page_forbidden', 'You can not edit that page.' );
		}
		if ( '1' !== (string) get_post_meta( $id, CAMPAIGN_PAGE_MADE_META, true ) ) {
			return new WP_Error( 'campaign_page_not_ours', 'This plugin did not make that page, so it will not change it.' );
		}
		if ( 'draft' !== $page->post_status ) {
			return new WP_Error( 'campaign_page_not_draft', 'Only a draft can be sent for approval.' );
		}
		$result = wp_update_post(
			array(
				'ID'          => $id,
				'post_status' => 'pending',
			),
			true
		);
		return is_wp_error( $result ) ? $result : true;
	}

	// ---- Brand notes setting and the missing-AI-Client notice --------------------------------

	/** Register the Brand notes option once, even when both campaign plugins are active. */
	function campaign_page_register_settings(): void {
		if ( function_exists( 'get_registered_settings' ) && isset( get_registered_settings()[ CAMPAIGN_PAGE_NOTES_OPTION ] ) ) {
			return;
		}
		register_setting(
			'campaign_page',
			CAMPAIGN_PAGE_NOTES_OPTION,
			array(
				'type'              => 'string',
				'default'           => '',
				'show_in_rest'      => false,
				'sanitize_callback' => 'campaign_page_clean_notes',
			)
		);
	}

	/** Settings > Campaign page. Only users who can manage options see it. */
	function campaign_page_add_settings_page(): void {
		add_options_page( 'Campaign page', 'Campaign page', 'manage_options', 'campaign-page-settings', 'campaign_page_render_settings_page' );
	}

	function campaign_page_render_settings_page(): void {
		if ( ! current_user_can( 'manage_options' ) ) {
			return;
		}
		echo '<div class="wrap"><h1>Campaign page</h1>';
		echo '<form method="post" action="options.php">';
		settings_fields( 'campaign_page' );
		echo '<table class="form-table" role="presentation"><tr><th scope="row"><label for="campaign-page-notes">Brand notes</label></th><td>';
		echo '<textarea id="campaign-page-notes" name="' . esc_attr( CAMPAIGN_PAGE_NOTES_OPTION ) . '" rows="6" class="large-text" maxlength="' . (int) CAMPAIGN_PAGE_MAX_NOTES . '">' . esc_textarea( campaign_page_brand_notes() ) . '</textarea>';
		echo '<p class="description">Voice, words to use and words to avoid. Sent with every brief, up to ' . (int) CAMPAIGN_PAGE_MAX_NOTES . ' characters.</p>';
		echo '</td></tr></table>';
		submit_button();
		echo '</form></div>';
	}

	/** What the plugin needs and lacks, or an empty string when it can run. */
	function campaign_page_unavailable_reason(): string {
		if ( function_exists( 'wp_ai_client_prompt' ) ) {
			return '';
		}
		return 'This plugin runs on WP Engine sites with AI turned on. Missing on this site: wp_ai_client_prompt().';
	}

	/** Notice on the Plugins and Pages screens when the AI Client is missing. */
	function campaign_page_admin_notices(): void {
		$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
		if ( ! $screen || ! in_array( $screen->id, array( 'plugins', 'edit-page', 'pages_page_campaign-page-new' ), true ) || ! current_user_can( 'edit_pages' ) ) {
			return;
		}
		$reason = campaign_page_unavailable_reason();
		if ( '' !== $reason ) {
			echo '<div class="notice notice-warning"><p><strong>Campaign page:</strong> ' . esc_html( $reason ) . '</p></div>';
		}
	}
}
