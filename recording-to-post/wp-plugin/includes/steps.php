<?php
/**
 * The four API steps of the recording chain, as pure functions.
 *
 * Each step builds a request body, sends it through a request function it is given, and parses
 * the answer. Nothing here touches WordPress state, so the tests need only a request stub.
 *
 * A request function is callable( string $api_path, array $body ): array|WP_Error, such as
 * aiex_site_post() for JSON answers or aiex_site_post_raw() for the speech audio.
 */

defined( 'ABSPATH' ) || exit;

// Largest recording sent. Media goes as base64 JSON, so this is about 35 MB of request body.
const RTP_MAX_BYTES = 26214400; // 25 MiB.

// Longest text read aloud, in characters.
const RTP_SPEECH_MAX_CHARS = 600;

// Longest recording sent, in seconds (ADR 0007, Amendment 2). Read from the attachment metadata.
const RTP_MAX_SECONDS = 900; // 15 minutes.

// Seconds each step waits for its answer (ADR 0007, Amendment 2). Transcription took 15-58 s live,
// whatever the length, and WP Engine stops a WP-Cron request at 70-80 s. 55 leaves at least 15 s
// for the step's own work.
const RTP_STEP_TIMEOUT = 55;

/** MIME type to send for a file, from its extension, or null when the format is not accepted. */
function rtp_audio_mime( string $path ): ?string {
	$map = array(
		'mp3'  => 'audio/mpeg',
		'wav'  => 'audio/wav',
		'ogg'  => 'audio/ogg',
		'webm' => 'audio/webm',
		'flac' => 'audio/flac',
		'm4a'  => 'audio/mp4',
	);
	return $map[ strtolower( pathinfo( $path, PATHINFO_EXTENSION ) ) ] ?? null;
}

/**
 * What stops a file being sent: 'missing', 'format', 'size' or 'length', or '' when it can be sent.
 *
 * @param ?int $seconds The recording's length from its metadata, or null when it isn't known.
 */
function rtp_audio_problem( string $path, ?int $seconds = null ): string {
	if ( '' === $path || ! is_readable( $path ) ) {
		return 'missing';
	}
	if ( null === rtp_audio_mime( $path ) ) {
		return 'format';
	}
	if ( filesize( $path ) > RTP_MAX_BYTES ) {
		return 'size';
	}
	return null !== $seconds && $seconds > RTP_MAX_SECONDS ? 'length' : '';
}

// The message for each problem, shown in the status column and in the notice at the start entry.
const RTP_PROBLEMS = array(
	'missing' => 'The audio file is missing or can not be read.',
	'format'  => 'This audio format is not supported. Convert to MP3, WAV, OGG, WebM or FLAC.',
	'size'    => 'This recording is over 25 MiB. Use a shorter file or a smaller encoding.',
	'length'  => 'This recording is over 15 minutes. Use a shorter file.',
);

/** Why a file can't be sent, or null when it can. Runs before any request. */
function rtp_check_audio( string $path, ?int $seconds = null ): ?string {
	$problem = rtp_audio_problem( $path, $seconds );
	return '' === $problem ? null : RTP_PROBLEMS[ $problem ];
}

/** Turn a request function answer into its decoded body, or a WP_Error. */
function rtp_body( $res ) {
	if ( is_wp_error( $res ) ) {
		return $res;
	}
	return $res['body'] ?? array();
}

/**
 * Transcribe a recording.
 *
 * @param ?int $seconds The recording's length from its metadata, or null when it isn't known.
 * @return array|WP_Error array( 'text' => string, 'model' => string )
 */
function rtp_transcribe( string $path, callable $request, ?int $seconds = null ) {
	$problem = rtp_audio_problem( $path, $seconds );
	if ( '' !== $problem ) {
		// A format, size or length refusal can't succeed on a second try, so it has its own code (no Retry).
		return new WP_Error( 'missing' === $problem ? 'rtp_audio' : 'rtp_refused', RTP_PROBLEMS[ $problem ] );
	}
	$bytes = file_get_contents( $path );
	if ( false === $bytes ) {
		return new WP_Error( 'rtp_audio', 'The audio file can not be read.' );
	}
	// Keep only the base64 copy: the raw bytes are released as soon as they are encoded.
	$audio = base64_encode( $bytes );
	unset( $bytes );
	$mime = rtp_audio_mime( $path );
	// WP Engine AI 1 [speech]: turns the recording into a transcript
	$body = rtp_body( $request( '/v1/audio/transcriptions', array( 'audio' => $audio, 'mime_type' => $mime ) ) );
	unset( $audio );
	if ( is_wp_error( $body ) ) {
		return $body;
	}
	$text = is_array( $body ) ? trim( (string) ( $body['text'] ?? '' ) ) : '';
	if ( '' === $text ) {
		return new WP_Error( 'rtp_transcript', 'The transcription came back empty.' );
	}
	return array( 'text' => $text, 'model' => (string) ( $body['model'] ?? '' ) );
}

/**
 * Summarize a transcript.
 *
 * @return array|WP_Error headline, summary, key_points (list of strings) and model.
 */
function rtp_summarize( string $transcript, callable $request ) {
	// WP Engine AI 2 [chat]: summarises the transcript into a draft post
	$body = rtp_body( $request( '/v1/content/summarize', array( 'content' => $transcript ) ) );
	if ( is_wp_error( $body ) ) {
		return $body;
	}
	$headline = is_array( $body ) ? trim( (string) ( $body['headline'] ?? '' ) ) : '';
	$summary  = is_array( $body ) ? trim( (string) ( $body['summary'] ?? '' ) ) : '';
	if ( '' === $headline || '' === $summary ) {
		return new WP_Error( 'rtp_summary', 'The summary came back without a headline or text.' );
	}
	$points = array();
	foreach ( (array) ( $body['key_points'] ?? array() ) as $point ) {
		if ( is_string( $point ) && '' !== trim( $point ) ) {
			$points[] = trim( $point );
		}
	}
	return array(
		'headline'   => $headline,
		'summary'    => $summary,
		'key_points' => $points,
		'model'      => (string) ( $body['model'] ?? '' ),
	);
}

/**
 * Ask for categories and tags, offering the site's own names.
 *
 * @param string[] $category_names Category names that exist on the site.
 * @param string[] $tag_names      Tag names that exist on the site.
 * @return array|WP_Error array( 'categories' => string[], 'tags' => string[] ), best first.
 */
function rtp_suggest( string $transcript, array $category_names, array $tag_names, callable $request ) {
	// WP Engine AI 3 [chat]: picks categories and tags from the ones the site already has
	$body = rtp_body(
		$request(
			'/v1/content/suggest-taxonomy',
			array(
				'content'       => $transcript,
				'categories'    => array_values( $category_names ),
				'approved_tags' => array_values( $tag_names ),
			)
		)
	);
	if ( is_wp_error( $body ) ) {
		return $body;
	}
	$names = static function ( $rows ): array {
		$rows = is_array( $rows ) ? $rows : array();
		usort( $rows, static fn( $a, $b ) => ( $b['confidence'] ?? 0 ) <=> ( $a['confidence'] ?? 0 ) );
		$out = array();
		foreach ( $rows as $row ) {
			$name = is_array( $row ) ? trim( (string) ( $row['name'] ?? '' ) ) : '';
			if ( '' !== $name ) {
				$out[] = $name;
			}
		}
		return $out;
	};
	return array(
		'categories' => $names( $body['categories'] ?? array() ),
		'tags'       => $names( $body['tags'] ?? array() ),
	);
}

/**
 * Map suggested names onto the site.
 *
 * Tags that exist become term IDs and new tags stay names. Categories are used only when they
 * already exist: a category the site doesn't have is dropped, never created.
 *
 * @param array $suggested  Output of rtp_suggest().
 * @param array $site_tags  Existing tags, lower-cased name => term id.
 * @param array $site_cats  Existing categories, lower-cased name => term id.
 * @return array array( 'tags' => (int|string)[], 'categories' => int[] )
 */
function rtp_map_taxonomy( array $suggested, array $site_tags, array $site_cats ): array {
	$tags = array();
	foreach ( $suggested['tags'] ?? array() as $name ) {
		$key    = strtolower( $name );
		$tags[] = isset( $site_tags[ $key ] ) ? (int) $site_tags[ $key ] : $name;
	}
	$cats = array();
	foreach ( $suggested['categories'] ?? array() as $name ) {
		$key = strtolower( $name );
		if ( isset( $site_cats[ $key ] ) ) {
			$cats[] = (int) $site_cats[ $key ];
		}
	}
	return array(
		'tags'       => array_values( array_unique( $tags, SORT_REGULAR ) ),
		'categories' => array_values( array_unique( $cats ) ),
	);
}

/** The text read aloud: the summary, cut at a word boundary when it is long. */
function rtp_speech_text( array $summary ): string {
	$text = trim( (string) ( $summary['summary'] ?? '' ) );
	if ( strlen( $text ) <= RTP_SPEECH_MAX_CHARS ) {
		return $text;
	}
	$cut   = substr( $text, 0, RTP_SPEECH_MAX_CHARS );
	$space = strrpos( $cut, ' ' );
	return rtrim( false === $space ? $cut : substr( $cut, 0, $space ), " ,;:" );
}

/**
 * Turn text into speech. Pass a request function that returns the raw body.
 *
 * @return array|WP_Error array( 'audio' => binary string )
 */
function rtp_speak( string $text, callable $request_raw ) {
	// WP Engine AI 4 [speech]: reads the summary aloud, as audio for the post
	$res = $request_raw( '/v1/audio/speech', array( 'input' => $text, 'response_format' => 'wav' ) );
	if ( is_wp_error( $res ) ) {
		return $res;
	}
	$type = strtolower( (string) ( $res['content_type'] ?? '' ) );
	$body = $res['body'] ?? '';
	if ( 0 !== strpos( $type, 'audio/' ) || ! is_string( $body ) || '' === $body ) {
		return new WP_Error( 'rtp_speech', 'The speech step did not return audio.' );
	}
	return array( 'audio' => $body );
}

/** Split text into escaped paragraph blocks. */
function rtp_paragraphs( string $text ): string {
	$out = '';
	foreach ( preg_split( '/\R{2,}/', trim( $text ) ) as $para ) {
		$para = trim( $para );
		if ( '' !== $para ) {
			$out .= '<!-- wp:paragraph --><p>' . esc_html( $para ) . "</p><!-- /wp:paragraph -->\n\n";
		}
	}
	return $out;
}

/**
 * Map a summary onto a post: headline to title, summary to excerpt, and a body of the summary,
 * the key points, the transcript in a details block and, when there is one, the audio.
 *
 * @param array      $summary    Output of rtp_summarize().
 * @param array|null $audio      array( 'id' => int, 'url' => string ) of the speech attachment.
 * @return array array( 'title', 'excerpt', 'content' )
 */
function rtp_map_summary( array $summary, string $transcript, ?array $audio ): array {
	$content = rtp_paragraphs( (string) $summary['summary'] );

	if ( ! empty( $summary['key_points'] ) ) {
		$items = '';
		foreach ( $summary['key_points'] as $point ) {
			$items .= '<!-- wp:list-item --><li>' . esc_html( $point ) . "</li><!-- /wp:list-item -->\n";
		}
		$content .= "<!-- wp:list -->\n<ul class=\"wp-block-list\">\n" . $items . "</ul>\n<!-- /wp:list -->\n\n";
	}

	$content .= "<!-- wp:details -->\n<details class=\"wp-block-details\"><summary>Transcript</summary>\n"
		. rtp_paragraphs( $transcript )
		. "</details>\n<!-- /wp:details -->\n";

	if ( null !== $audio ) {
		$content .= "\n<!-- wp:audio {\"id\":" . (int) $audio['id'] . "} -->\n"
			. '<figure class="wp-block-audio"><audio controls src="' . esc_url( $audio['url'] ) . "\"></audio></figure>\n"
			. "<!-- /wp:audio -->\n";
	}

	return array(
		'title'   => wp_strip_all_tags( (string) $summary['headline'], true ),
		'excerpt' => wp_strip_all_tags( (string) $summary['summary'], true ),
		'content' => $content,
	);
}
