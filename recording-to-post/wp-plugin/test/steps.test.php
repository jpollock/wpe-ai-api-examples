<?php
// Request builders and response parsers (steps.php). Pure: the request function is injected.

/** A request function that records the calls it gets and answers with $answer. */
function t_recorder( array &$calls, $answer ): callable {
	return function ( string $path, array $body ) use ( &$calls, $answer ) {
		$calls[] = array( 'path' => $path, 'body' => $body );
		return $answer;
	};
}

// ---- Formats and size ----------------------------------------------------------------------

t( 'the MIME type sent comes from the extension', function () {
	t_same( 'audio/mpeg', rtp_audio_mime( '/x/a.mp3' ) );
	t_same( 'audio/wav', rtp_audio_mime( '/x/a.WAV' ) );
	t_same( 'audio/ogg', rtp_audio_mime( '/x/a.ogg' ) );
	t_same( 'audio/webm', rtp_audio_mime( '/x/a.webm' ) );
	t_same( 'audio/flac', rtp_audio_mime( '/x/a.flac' ) );
	t_same( null, rtp_audio_mime( '/x/a.aac' ) );
	t_same( null, rtp_audio_mime( '/x/noext' ) );
} );

t( 'an m4a is accepted and sent as audio/mp4, whatever WordPress calls it', function () {
	$path                        = t_file( 'audio-bytes', 'm4a' );
	$GLOBALS['stub_posts'][5]    = array( 'file' => $path, 'mime' => 'audio/mpeg' );
	$calls                       = array();
	$res                         = rtp_transcribe( $path, t_recorder( $calls, array( 'status' => 200, 'body' => array( 'text' => 'Hello there', 'model' => 'm' ) ) ) );
	t_same( array( 'text' => 'Hello there', 'model' => 'm' ), $res );
	t_same( 1, count( $calls ) );
	t_same( '/v1/audio/transcriptions', $calls[0]['path'] );
	t_same( 'audio/mp4', $calls[0]['body']['mime_type'] );
	t_same( base64_encode( 'audio-bytes' ), $calls[0]['body']['audio'] );
} );

t( 'the raw bytes are released once encoded, so the request does not hold them as well (I-2)', function () {
	$size = 6 * 1024 * 1024;
	$path = t_file( str_repeat( 'a', $size ), 'mp3' );
	$held = null;
	$base = memory_get_usage();
	$spy  = function ( string $p, array $body ) use ( &$held, $base ) {
		$held = memory_get_usage() - $base;
		return array( 'status' => 200, 'body' => array( 'text' => 'a', 'model' => 'm' ) );
	};
	rtp_transcribe( $path, $spy );
	// base64 is 4/3 of the file. Holding the raw bytes as well would add another full copy.
	t_true( $held < (int) ( $size * 1.6 ), 'held ' . $held . ' bytes for a ' . $size . ' byte file' );
} );

t( 'an mp3 is sent as audio/mpeg', function () {
	$path  = t_file( 'x', 'mp3' );
	$calls = array();
	rtp_transcribe( $path, t_recorder( $calls, array( 'status' => 200, 'body' => array( 'text' => 'a', 'model' => 'm' ) ) ) );
	t_same( 'audio/mpeg', $calls[0]['body']['mime_type'] );
} );

t( 'an unsupported format is refused before any request, with the convert hint', function () {
	foreach ( array( 'aac', 'wma', 'txt' ) as $ext ) {
		$path  = t_file( 'x', $ext );
		$calls = array();
		$res   = rtp_transcribe( $path, t_recorder( $calls, array( 'status' => 200, 'body' => array() ) ) );
		t_true( is_wp_error( $res ), $ext . ' refused' );
		t_true( str_contains( $res->get_error_message(), 'Convert to MP3, WAV, OGG, WebM or FLAC' ), $ext . ' message' );
		t_same( 0, count( $calls ), $ext . ' requests' );
	}
} );

t( 'a file over 25 MiB is refused before any request', function () {
	$path = t_file( '', 'mp3' );
	$fh   = fopen( $path, 'r+' );
	ftruncate( $fh, RTP_MAX_BYTES + 1 );
	fclose( $fh );
	$calls = array();
	$res   = rtp_transcribe( $path, t_recorder( $calls, array( 'status' => 200, 'body' => array() ) ) );
	t_true( is_wp_error( $res ) );
	t_true( str_contains( $res->get_error_message(), '25 MiB' ), 'message' );
	t_same( 0, count( $calls ), 'requests' );
	t_same( null, rtp_check_audio( t_file( 'small', 'mp3' ) ), 'a small file passes' );
} );

t( 'exactly 25 MiB passes the size check', function () {
	$path = t_file( '', 'wav' );
	$fh   = fopen( $path, 'r+' );
	ftruncate( $fh, RTP_MAX_BYTES );
	fclose( $fh );
	t_same( null, rtp_check_audio( $path ) );
} );

t( 'a recording over 15 minutes is refused before any request, with its own code so no Retry', function () {
	$path  = t_file( 'x', 'mp3' );
	$calls = array();
	$res   = rtp_transcribe( $path, t_recorder( $calls, array( 'status' => 200, 'body' => array( 'text' => 't' ) ) ), RTP_MAX_SECONDS + 1 );
	t_true( is_wp_error( $res ) );
	t_same( 'rtp_refused', $res->get_error_code() );
	t_same( 'This recording is over 15 minutes. Use a shorter file.', $res->get_error_message() );
	t_same( 0, count( $calls ), 'requests' );
	t_same( 'length', rtp_audio_problem( $path, RTP_MAX_SECONDS + 1 ) );
	t_same( '', rtp_audio_problem( $path, RTP_MAX_SECONDS ), 'exactly 15 minutes passes' );
	t_same( '', rtp_audio_problem( $path, null ), 'no known length: only the size cap applies' );
	t_same( null, rtp_check_audio( $path, RTP_MAX_SECONDS ) );
} );

t( 'the cap is 15 minutes and each step waits 55 s, under the 70 s cron ceiling', function () {
	t_same( 900, RTP_MAX_SECONDS );
	t_same( 55, RTP_STEP_TIMEOUT );
	t_true( RTP_STEP_TIMEOUT + 15 <= 70, 'at least 15 s left for the step\'s own work' );
} );

t( 'a missing file is refused before any request', function () {
	$calls = array();
	$res   = rtp_transcribe( '/nonexistent/a.mp3', t_recorder( $calls, array( 'status' => 200, 'body' => array() ) ) );
	t_true( is_wp_error( $res ) );
	t_same( 0, count( $calls ) );
} );

t( 'a request error or an answer with no text is returned as an error', function () {
	$path  = t_file( 'x', 'mp3' );
	$calls = array();
	t_true( is_wp_error( rtp_transcribe( $path, t_recorder( $calls, new WP_Error( 'aiex_site_http_500', 'boom' ) ) ) ), 'error passes through' );
	t_true( is_wp_error( rtp_transcribe( $path, t_recorder( $calls, array( 'status' => 200, 'body' => array( 'model' => 'm' ) ) ) ) ), 'no text' );
} );

// ---- Summary -------------------------------------------------------------------------------

function t_summary(): array {
	return array(
		'headline'           => 'Why we started with trails',
		'summary'            => 'The founder explains the first product.',
		'seo_description'    => 'seo',
		'social_description' => 'social',
		'key_points'         => array( 'Trails first', 'Tents later' ),
		'model'              => 'm',
	);
}

t( 'summarize sends the transcript as content and keeps the confirmed fields', function () {
	$calls = array();
	$res   = rtp_summarize( 'the transcript', t_recorder( $calls, array( 'status' => 200, 'body' => t_summary() ) ) );
	t_same( '/v1/content/summarize', $calls[0]['path'] );
	t_same( array( 'content' => 'the transcript' ), $calls[0]['body'] );
	t_same( 'Why we started with trails', $res['headline'] );
	t_same( array( 'Trails first', 'Tents later' ), $res['key_points'] );
} );

t( 'a summary with no headline or summary is an error', function () {
	$calls = array();
	t_true( is_wp_error( rtp_summarize( 't', t_recorder( $calls, array( 'status' => 200, 'body' => array( 'key_points' => array() ) ) ) ) ) );
} );

t( 'the summary maps to title, excerpt and a body with summary, points, transcript and audio, in that order', function () {
	$post = rtp_map_summary( t_summary(), "First line.\n\nSecond paragraph.", array( 'id' => 55, 'url' => 'https://site.example/a.wav' ) );
	t_same( 'Why we started with trails', $post['title'] );
	t_same( 'The founder explains the first product.', $post['excerpt'] );
	$c = $post['content'];
	$p = array(
		strpos( $c, 'The founder explains the first product.' ),
		strpos( $c, '<!-- wp:list -->' ),
		strpos( $c, '<!-- wp:details -->' ),
		strpos( $c, '<!-- wp:audio {"id":55} -->' ),
	);
	t_true( ! in_array( false, $p, true ), 'all parts present' );
	$sorted = $p;
	sort( $sorted );
	t_same( $sorted, $p, 'order' );
	t_true( str_contains( $c, '<li>Trails first</li>' ), 'key point' );
	t_true( str_contains( $c, '<summary>Transcript</summary>' ), 'details summary' );
	t_true( str_contains( $c, '<p>First line.</p>' ) && str_contains( $c, '<p>Second paragraph.</p>' ), 'transcript paragraphs' );
	t_true( str_contains( $c, 'src="https://site.example/a.wav"' ), 'audio src' );
} );

t( 'model text is escaped in the body, and the audio block is left out when there is no audio', function () {
	$sum              = t_summary();
	$sum['summary']   = 'Uses <script>alert(1)</script> & more';
	$sum['key_points'] = array( '<img src=x onerror=1>' );
	$post             = rtp_map_summary( $sum, '<b>bold</b>', null );
	t_true( ! str_contains( $post['content'], '<script>' ), 'script' );
	t_true( ! str_contains( $post['content'], '<img' ), 'img' );
	t_true( ! str_contains( $post['content'], '<b>' ), 'transcript tags' );
	t_true( str_contains( $post['content'], '&lt;script&gt;' ), 'escaped' );
	t_true( ! str_contains( $post['content'], 'wp:audio' ), 'no audio block' );
} );

t( 'title and excerpt drop script and style contents, not just their tags (Plugin Check)', function () {
	$sum             = t_summary();
	$sum['headline'] = '<script>alert(1)</script>Why we started';
	$sum['summary']  = "<style>p{}</style>The founder\n explains.";
	$post            = rtp_map_summary( $sum, 'x', null );
	t_same( 'Why we started', $post['title'] );
	t_same( 'The founder explains.', $post['excerpt'] );
} );

// ---- Taxonomy ------------------------------------------------------------------------------

t( 'suggest-taxonomy sends the site category and tag names and returns names with confidences', function () {
	$calls = array();
	$body  = array(
		'categories' => array( array( 'name' => 'News', 'confidence' => 0.9 ) ),
		'tags'       => array( array( 'name' => 'trails', 'confidence' => 0.8, 'source' => 'approved' ) ),
		'model'      => 'm',
	);
	$res   = rtp_suggest( 'text', array( 'News', 'Events' ), array( 'trails' ), t_recorder( $calls, array( 'status' => 200, 'body' => $body ) ) );
	t_same( '/v1/content/suggest-taxonomy', $calls[0]['path'] );
	t_same( array( 'content' => 'text', 'categories' => array( 'News', 'Events' ), 'approved_tags' => array( 'trails' ) ), $calls[0]['body'] );
	t_same( array( 'News' ), $res['categories'] );
	t_same( array( 'trails' ), $res['tags'] );
} );

t( 'taxonomy maps existing tags to term IDs and new tags to names', function () {
	$map = rtp_map_taxonomy(
		array( 'categories' => array(), 'tags' => array( 'Trails', 'origin story', 'founders' ) ),
		array( 'trails' => 12, 'founders' => 14 ),
		array()
	);
	t_same( array( 12, 'origin story', 14 ), $map['tags'] );
} );

t( 'taxonomy uses existing categories only and drops the rest', function () {
	$map = rtp_map_taxonomy(
		array( 'categories' => array( 'news', 'Brand New', 'Events' ), 'tags' => array() ),
		array(),
		array( 'news' => 3, 'events' => 4 )
	);
	t_same( array( 3, 4 ), $map['categories'] );
} );

// ---- Speech --------------------------------------------------------------------------------

t( 'speech sends the text as wav and returns the bytes', function () {
	$calls = array();
	$res   = rtp_speak( 'Read this.', t_recorder( $calls, array( 'status' => 200, 'body' => 'RIFFxxxx', 'content_type' => 'audio/wav' ) ) );
	t_same( '/v1/audio/speech', $calls[0]['path'] );
	t_same( array( 'input' => 'Read this.', 'response_format' => 'wav' ), $calls[0]['body'] );
	t_same( 'RIFFxxxx', $res['audio'] );
} );

t( 'speech that does not come back as audio, or comes back empty, is an error', function () {
	$calls = array();
	t_true( is_wp_error( rtp_speak( 'x', t_recorder( $calls, array( 'status' => 200, 'body' => '{"a":1}', 'content_type' => 'application/json' ) ) ) ), 'json' );
	t_true( is_wp_error( rtp_speak( 'x', t_recorder( $calls, array( 'status' => 200, 'body' => '', 'content_type' => 'audio/wav' ) ) ) ), 'empty' );
	t_true( is_wp_error( rtp_speak( 'x', t_recorder( $calls, new WP_Error( 'aiex_site_http_500', 'boom' ) ) ) ), 'error' );
} );

t( 'the text read aloud is the summary, cut at a word boundary when long', function () {
	t_same( 'Short summary.', rtp_speech_text( array( 'summary' => 'Short summary.' ) ) );
	$long = trim( str_repeat( 'word ', 400 ) );
	$out  = rtp_speech_text( array( 'summary' => $long ) );
	t_true( strlen( $out ) <= RTP_SPEECH_MAX_CHARS, 'length' );
	t_true( str_ends_with( $out, 'word' ), 'boundary' );
} );
