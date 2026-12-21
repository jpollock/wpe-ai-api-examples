<?php
// The WP-Cron chain (chain.php): state, one step per event, failure, retry, the single draft.

const T_STATE = '_rtp_state';

/** An attachment with a real mp3 file. */
function t_recording( int $id = 5, string $ext = 'mp3' ): void {
	$GLOBALS['stub_posts'][ $id ] = array( 'file' => t_file( 'audio-bytes', $ext ), 'mime' => 'audio/mpeg', 'title' => 'Interview' );
}

/** Request functions answering the four endpoints, with a call log. $fail names a path that errors. */
function t_deps( array &$log, ?string $fail = null ): array {
	$ok = function ( string $path, array $body ) use ( &$log, $fail ) {
		$log[] = $path;
		if ( $path === $fail ) {
			return new WP_Error( 'aiex_site_http_500', 'WP Engine AI API returned HTTP 500: boom' );
		}
		switch ( $path ) {
			case '/v1/audio/transcriptions':
				return array( 'status' => 200, 'body' => array( 'text' => "Hello.\n\nThe transcript.", 'model' => 'm' ) );
			case '/v1/content/summarize':
				return array( 'status' => 200, 'body' => array( 'headline' => 'The Headline', 'summary' => 'The summary \\ with a backslash.', 'key_points' => array( 'One', 'Two' ), 'model' => 'm' ) );
			case '/v1/content/suggest-taxonomy':
				return array(
					'status' => 200,
					'body'   => array(
						'categories' => array( array( 'name' => 'News', 'confidence' => 0.9 ), array( 'name' => 'Ghost', 'confidence' => 0.5 ) ),
						'tags'       => array( array( 'name' => 'trails', 'confidence' => 0.9, 'source' => 'approved' ), array( 'name' => 'fresh tag', 'confidence' => 0.7, 'source' => 'new' ) ),
						'model'      => 'm',
					),
				);
			case '/v1/audio/speech':
				return array( 'status' => 200, 'body' => 'RIFFwavbytes', 'content_type' => 'audio/wav' );
		}
		return new WP_Error( 'unexpected', $path );
	};
	return array( 'request' => $ok, 'request_raw' => $ok );
}

function t_site_terms(): void {
	$GLOBALS['stub_terms']['category'] = array( array( 3, 'News' ), array( 1, 'Uncategorized' ) );
	$GLOBALS['stub_terms']['post_tag'] = array( array( 12, 'trails' ) );
}

function t_state( int $id = 5 ): array {
	return get_post_meta( $id, T_STATE, true );
}

/** Run every event that is scheduled, in order, until none are left. */
function t_drain( array $deps ): int {
	$n = 0;
	while ( $GLOBALS['stub_cron'] && $n < 20 ) {
		$ev                    = array_shift( $GLOBALS['stub_cron'] );
		$GLOBALS['stub_cron']  = array_values( $GLOBALS['stub_cron'] );
		rtp_run_step( $ev['args'][0], $deps );
		++$n;
	}
	return $n;
}

function t_drafts(): array {
	return array_filter( $GLOBALS['stub_posts'], fn( $p ) => ( $p['post_type'] ?? '' ) === 'post' );
}

// ---- Starting and moving -------------------------------------------------------------------

t( 'start stores queued with the starting user and schedules the first event', function () {
	t_recording();
	$now = fn() => 1234;
	rtp_start( 5, 42, $now );
	t_same( array( 'step' => 'queued', 'user_id' => 42, 'started_at' => 1234 ), t_state() );
	t_same( array( array( 'hook' => 'rtp_run_step', 'args' => array( 5 ) ) ), $GLOBALS['stub_cron'] );
} );

t( 'each event does one step and schedules exactly the next', function () {
	t_recording();
	t_site_terms();
	$log  = array();
	$deps = t_deps( $log );
	rtp_start( 5, 42 );
	$expect = array(
		array( 'summarizing', '/v1/audio/transcriptions' ),
		array( 'tagging', '/v1/content/summarize' ),
		array( 'speaking', '/v1/content/suggest-taxonomy' ),
		array( 'drafting', '/v1/audio/speech' ),
		array( 'done', null ),
	);
	foreach ( $expect as $i => $row ) {
		t_same( 1, count( $GLOBALS['stub_cron'] ), 'one event queued before step ' . $i );
		array_shift( $GLOBALS['stub_cron'] );
		$before = count( $log );
		rtp_run_step( 5, $deps );
		t_same( $row[0], t_state()['step'], 'step after run ' . $i );
		t_same( $row[1] ? 1 : 0, count( $log ) - $before, 'requests in run ' . $i );
		t_same( 'done' === $row[0] ? 0 : 1, count( $GLOBALS['stub_cron'] ), 'events after run ' . $i );
	}
} );

t( 'the whole chain reaches done in five events', function () {
	t_recording();
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_same( 5, t_drain( t_deps( $log ) ) );
	t_same( 'done', t_state()['step'] );
	t_same( array( '/v1/audio/transcriptions', '/v1/content/summarize', '/v1/content/suggest-taxonomy', '/v1/audio/speech' ), $log );
} );

t( 'start does nothing for an attachment that already has state', function () {
	t_recording();
	t_true( rtp_start( 5, 42 ), 'first start' );
	$GLOBALS['stub_cron'] = array();
	t_same( false, rtp_start( 5, 43 ), 'second start' );
	t_same( 42, t_state()['user_id'], 'user kept' );
	t_same( array(), $GLOBALS['stub_cron'], 'events' );
} );

// ---- Failure and Retry ---------------------------------------------------------------------

t( 'a failure stores failed_step and the error and schedules nothing more', function () {
	t_recording();
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log, '/v1/content/summarize' ) );
	$s = t_state();
	t_same( 'failed', $s['step'] );
	t_same( 'summarizing', $s['failed_step'] );
	t_true( str_contains( $s['error'], 'HTTP 500' ), 'error' );
	t_same( 42, $s['user_id'] );
	t_same( array(), $GLOBALS['stub_cron'], 'events' );
	t_same( 2, count( $log ), 'no further requests' );
} );

t( 'Retry resumes from the failed step, not from the start', function () {
	t_recording();
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log, '/v1/content/summarize' ) );
	$log = array();
	t_true( rtp_retry( 5 ), 'retry accepted' );
	t_same( 'summarizing', t_state()['step'] );
	t_true( ! isset( t_state()['error'] ), 'error cleared' );
	t_same( 1, count( $GLOBALS['stub_cron'] ), 'one event' );
	t_drain( t_deps( $log ) );
	t_same( array( '/v1/content/summarize', '/v1/content/suggest-taxonomy', '/v1/audio/speech' ), $log );
	t_same( 'done', t_state()['step'] );
} );

t( 'Retry does nothing unless the state is failed', function () {
	t_recording();
	rtp_start( 5, 42 );
	$GLOBALS['stub_cron'] = array();
	t_same( false, rtp_retry( 5 ) );
	t_same( array(), $GLOBALS['stub_cron'] );
	t_same( false, rtp_retry( 99 ), 'no state at all' );
} );

t( 'a refused format fails the first step with the convert hint and no request', function () {
	t_recording( 5, 'aac' );
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	t_same( 'failed', t_state()['step'] );
	t_same( 'transcribing', t_state()['failed_step'] );
	t_true( str_contains( t_state()['error'], 'Convert to MP3, WAV, OGG, WebM or FLAC' ) );
	t_same( array(), $log );
} );

// ---- The draft -----------------------------------------------------------------------------

t( 'done holds exactly one draft with summary, tags, transcript and the attached audio', function () {
	t_recording();
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	$drafts = t_drafts();
	t_same( 1, count( $drafts ), 'one draft' );
	$id    = array_key_first( $drafts );
	$post  = $drafts[ $id ];
	t_same( $id, t_state()['draft_id'], 'draft_id in state' );
	t_same( 'draft', $post['post_status'] );
	t_same( 'The Headline', $post['post_title'] );
	t_same( 'The summary \\ with a backslash.', $post['post_excerpt'] );
	$content = $GLOBALS['stub_posts'][ $id ]['post_content'];
	t_true( str_contains( $content, 'The summary \\ with a backslash.' ), 'summary, backslash kept' );
	t_true( str_contains( $content, '<!-- wp:details -->' ) && str_contains( $content, 'The transcript.' ), 'transcript in details' );
	t_true( str_contains( $content, '<li>One</li>' ), 'key points' );
	t_same( array( 12, 'fresh tag' ), $GLOBALS['stub_assigned'][ $id ]['post_tag'], 'tags' );
	t_same( array( 3 ), $GLOBALS['stub_assigned'][ $id ]['category'], 'existing categories only' );
	t_same( 1, count( $GLOBALS['stub_uploads'] ), 'one upload' );
	t_same( 'RIFFwavbytes', $GLOBALS['stub_uploads'][0]['bytes'] );
	$audio = array_filter( $GLOBALS['stub_posts'], fn( $p ) => ! empty( $p['attachment'] ) && 'audio/wav' === ( $p['post_mime_type'] ?? '' ) );
	t_same( 1, count( $audio ), 'one audio attachment' );
	$aid = array_key_first( $audio );
	t_same( 42, $audio[ $aid ]['post_author'], 'audio author is the stored user' );
	t_same( $id, $audio[ $aid ]['post_parent'], 'audio parent is the draft' );
	t_true( str_contains( $content, '<!-- wp:audio {"id":' . $aid . '} -->' ), 'audio block links the attachment' );
} );

t( 'speech reads the summary aloud', function () {
	t_recording();
	t_site_terms();
	$log   = array();
	$seen  = array();
	$deps  = t_deps( $log );
	$inner = $deps['request_raw'];
	$deps['request_raw'] = function ( string $path, array $body ) use ( $inner, &$seen ) {
		$seen[] = $body;
		return $inner( $path, $body );
	};
	rtp_start( 5, 42 );
	t_drain( $deps );
	t_same( 'The summary \\ with a backslash.', $seen[0]['input'] );
} );

t( 'the draft author is the stored starting user, and the cron path never checks capabilities', function () {
	t_recording();
	t_site_terms();
	$GLOBALS['stub_can'] = static fn( $cap, $id ) => false;
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	t_same( 0, $GLOBALS['stub_can_calls'], 'current_user_can calls' );
	t_same( 'done', t_state()['step'] );
	t_same( 42, array_values( t_drafts() )[0]['post_author'], 'author is not get_current_user_id()' );
} );

// ---- Idempotency ---------------------------------------------------------------------------

t( 'running a step for a done attachment does nothing', function () {
	t_recording();
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	$deps = t_deps( $log );
	t_drain( $deps );
	$state = t_state();
	$posts = count( $GLOBALS['stub_posts'] );
	$log   = array();
	rtp_run_step( 5, $deps );
	t_same( $state, t_state(), 'state' );
	t_same( array(), $log, 'requests' );
	t_same( $posts, count( $GLOBALS['stub_posts'] ), 'posts' );
	t_same( array(), $GLOBALS['stub_cron'], 'events' );
} );

t( 'running the make-draft step twice creates one draft', function () {
	t_recording();
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	// Put the state back as a crash after the draft was inserted would leave it.
	$state         = t_state();
	$state['step'] = 'drafting';
	unset( $state['draft_id'] );
	$data               = get_post_meta( 5, '_rtp_data', true );
	t_true( isset( $data['draft_id'] ), 'the draft id was saved as soon as the draft existed' );
	update_post_meta( 5, T_STATE, $state );
	rtp_run_step( 5, t_deps( $log ) );
	t_same( 1, count( t_drafts() ), 'still one draft' );
	t_same( 'done', t_state()['step'] );
	$audio = array_filter( $GLOBALS['stub_posts'], fn( $p ) => ! empty( $p['attachment'] ) );
	t_same( 1, count( $audio ), 'still one audio attachment' );
} );

// ---- Stalled steps -------------------------------------------------------------------------

t( 'a step is stamped before its request, and stale only after RTP_STALE_SECONDS', function () {
	t_recording();
	$clock = 1000;
	$now   = function () use ( &$clock ) { return $clock; };
	rtp_start( 5, 42, $now );
	t_same( 1000, t_state()['started_at'] );
	t_same( '', rtp_stalled_step( t_state(), $now ), 'fresh' );
	$clock = 1000 + RTP_STALE_SECONDS;
	t_same( '', rtp_stalled_step( t_state(), $now ), 'at the limit' );
	$clock = 1001 + RTP_STALE_SECONDS;
	t_same( 'transcribing', rtp_stalled_step( t_state(), $now ), 'queued stalls as transcribing' );
	t_same( '', rtp_stalled_step( array( 'step' => 'done', 'started_at' => 1 ), $now ), 'done never stalls' );
	t_same( '', rtp_stalled_step( array( 'step' => 'failed', 'started_at' => 1 ), $now ), 'failed is not stalled' );
} );

t( 'a step that died mid-request is stalled, and Retry resumes from it', function () {
	t_recording();
	t_site_terms();
	$clock = 5000;
	$now   = function () use ( &$clock ) { return $clock; };
	$log   = array();
	$deps  = t_deps( $log ) + array( 'now' => $now );
	rtp_start( 5, 42, $now );
	// Transcribe and summarize run; the tagging request never returns (the process died).
	rtp_run_step( 5, $deps );
	rtp_run_step( 5, $deps );
	$dead            = $deps;
	$dead['request'] = function ( string $path, array $body ) { throw new RuntimeException( 'process died' ); };
	try {
		rtp_run_step( 5, $dead );
	} catch ( RuntimeException $e ) {
		// The state was written before the request and nothing recorded a failure.
	}
	t_same( 'tagging', t_state()['step'] );
	t_same( 5000, t_state()['started_at'] );
	$GLOBALS['stub_cron'] = array();
	t_same( false, rtp_retry( 5, $now ), 'not stale yet' );
	$clock = 5001 + RTP_STALE_SECONDS;
	t_same( 'tagging', rtp_stalled_step( t_state(), $now ) );
	t_true( rtp_retry( 5, $now ), 'retry accepted once stale' );
	t_same( 'tagging', t_state()['step'], 'resumes from the stalled step' );
	t_same( $clock, t_state()['started_at'], 'restamped' );
	t_same( 1, count( $GLOBALS['stub_cron'] ), 'one event' );
	$log = array();
	t_drain( $deps );
	t_same( array( '/v1/content/suggest-taxonomy', '/v1/audio/speech' ), $log );
	t_same( 'done', t_state()['step'] );
} );

t( 'Retry does nothing for a fresh in-progress step', function () {
	t_recording();
	$now = fn() => 100;
	rtp_start( 5, 42, $now );
	$GLOBALS['stub_cron'] = array();
	t_same( false, rtp_retry( 5, $now ) );
	t_same( array(), $GLOBALS['stub_cron'] );
} );

t( 'an attachment with no state is left alone', function () {
	t_recording();
	$log = array();
	rtp_run_step( 5, t_deps( $log ) );
	t_same( array(), $log );
	t_same( '', get_post_meta( 5, T_STATE, true ) );
} );

// ---- Which recordings are offered the action, and refusals at the entry ---------------------

/** The row actions for one attachment, as a list of the keys added. */
function t_row_actions( int $id ): array {
	return array_keys( rtp_row_actions( array(), (object) array( 'ID' => $id ) ) );
}

t( 'the row action is offered for each supported extension and for no other audio', function () {
	foreach ( array( 'mp3', 'wav', 'ogg', 'webm', 'flac', 'm4a' ) as $ext ) {
		t_recording( 5, $ext );
		t_same( array( 'rtp_start' ), t_row_actions( 5 ), $ext );
	}
	t_recording( 5, 'aac' );
	t_same( array(), t_row_actions( 5 ), 'aac is not offered' );
} );

t( 'the plugin\'s own speech files are marked when made, and are not offered the action', function () {
	t_recording( 5 );
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	$audio = array_keys( array_filter( $GLOBALS['stub_posts'], fn( $p ) => ! empty( $p['attachment'] ) ) );
	t_same( 1, count( $audio ) );
	t_same( 1, (int) get_post_meta( $audio[0], '_rtp_generated_speech', true ), 'marked with a prefixed meta' );
	$GLOBALS['stub_posts'][ $audio[0] ]['mime'] = 'audio/wav';
	$GLOBALS['stub_posts'][ $audio[0] ]['file'] = t_file( 'RIFF', 'wav' );
	t_same( array(), t_row_actions( $audio[0] ), 'a marked wav gets no action' );
} );

t( 'reaching the start entry with an unsupported file refuses at once: no success notice, nothing scheduled', function () {
	t_recording( 5, 'aac' );
	t_same( 'format', rtp_start_request( 5, true ) );
	t_same( array(), $GLOBALS['stub_cron'], 'nothing scheduled' );
	t_same( array(), rtp_get_state( 5 ), 'no state written' );
	$messages = rtp_notice_messages();
	t_same( 'notice-error', $messages['format'][0] );
	t_true( str_contains( $messages['format'][1], 'Convert to MP3, WAV, OGG, WebM or FLAC' ) );
	t_true( 'notice-success' !== $messages['format'][0], 'never the green notice' );
} );

t( 'the start entry refuses a file over the size limit and a marked speech file too', function () {
	$path = t_file( '', 'mp3' );
	$fh   = fopen( $path, 'r+' );
	ftruncate( $fh, RTP_MAX_BYTES + 1 );
	fclose( $fh );
	$GLOBALS['stub_posts'][ 5 ] = array( 'file' => $path, 'mime' => 'audio/mpeg', 'title' => 'Big' );
	t_same( 'size', rtp_start_request( 5, true ) );
	t_recording( 6, 'wav' );
	update_post_meta( 6, '_rtp_generated_speech', 1 );
	t_same( 'generated', rtp_start_request( 6, true ) );
	t_same( array(), $GLOBALS['stub_cron'] );
} );

t( 'a supported recording starts as before', function () {
	t_recording( 5 );
	t_same( 'queued', rtp_start_request( 5, true ) );
	t_same( 1, count( $GLOBALS['stub_cron'] ) );
	t_recording( 6 );
	t_same( 'unavailable', rtp_start_request( 6, false ) );
} );

t( 'the start entry refuses a recording over 15 minutes, read from its metadata', function () {
	t_recording( 5 );
	$GLOBALS['stub_attachment_meta'][5] = array( 'length' => RTP_MAX_SECONDS + 1 );
	t_same( 'length', rtp_start_request( 5, true ) );
	t_same( array(), $GLOBALS['stub_cron'], 'nothing scheduled' );
	t_same( array(), t_row_actions( 5 ), 'not offered the action' );
	$messages = rtp_notice_messages();
	t_same( array( 'notice-error', 'This recording is over 15 minutes. Use a shorter file.' ), $messages['length'] );
	$GLOBALS['stub_attachment_meta'][5] = array( 'length' => RTP_MAX_SECONDS );
	t_same( 'queued', rtp_start_request( 5, true ), 'exactly 15 minutes starts' );
	t_recording( 6 );
	t_same( 'queued', rtp_start_request( 6, true ), 'no metadata: only the size cap applies' );
} );

t( 'the transcribe step refuses a recording over 15 minutes as refused, with no request and no Retry', function () {
	t_recording( 5 );
	rtp_start( 5, 42 );
	$GLOBALS['stub_attachment_meta'][5] = array( 'length' => RTP_MAX_SECONDS + 60 );
	$log = array();
	t_drain( t_deps( $log ) );
	t_same( array(), $log, 'no request' );
	t_same( 'failed', t_state()['step'] );
	t_same( true, t_state()['refused'] );
	t_same( 'This recording is over 15 minutes. Use a shorter file.', t_state()['error'] );
} );

t( 'by default every step sends its request with the 55 s step timeout', function () {
	$requests = rtp_step_requests();
	$requests['request']( '/v1/audio/transcriptions', array() );
	$requests['request_raw']( '/v1/audio/speech', array() );
	t_same( 2, count( $GLOBALS['stub_http'] ) );
	t_same( RTP_STEP_TIMEOUT, $GLOBALS['stub_http'][0][1]['timeout'], 'JSON steps' );
	t_same( RTP_STEP_TIMEOUT, $GLOBALS['stub_http'][1][1]['timeout'], 'speech' );
} );

t( 'a whole run with no injected requests sends every step through the helpers with the 55 s timeout', function () {
	t_recording( 5 );
	t_site_terms();
	$log    = array();
	$answer = t_deps( $log )['request'];
	$GLOBALS['stub_http_reply'] = fn( $url ) => $answer( (string) parse_url( $url, PHP_URL_PATH ), array() );
	rtp_start( 5, 42 );
	t_drain( array() );
	t_same( 'done', t_state()['step'] );
	$paths = array_map( fn( $call ) => parse_url( $call[0], PHP_URL_PATH ), $GLOBALS['stub_http'] );
	t_same( array( '/v1/audio/transcriptions', '/v1/content/summarize', '/v1/content/suggest-taxonomy', '/v1/audio/speech' ), $paths );
	foreach ( $GLOBALS['stub_http'] as $call ) {
		t_same( RTP_STEP_TIMEOUT, $call[1]['timeout'], parse_url( $call[0], PHP_URL_PATH ) );
	}
} );

t( 'the length is read from metadata of any type, and a part second counts as a whole one', function () {
	$cases = array(
		array( array( 'length' => '901' ), 901 ),
		array( array( 'length' => 900.2 ), 901 ),
		array( array( 'length' => 900 ), 900 ),
		array( array( 'length' => 0 ), null ),
		array( array( 'length' => -1 ), null ),
		array( array( 'length' => 'abc' ), null ),
		array( array(), null ),
		array( false, null ),
	);
	foreach ( $cases as $i => [ $meta, $expected ] ) {
		$GLOBALS['stub_attachment_meta'][5] = $meta;
		t_same( $expected, rtp_audio_seconds( 5 ), 'case ' . $i );
	}
} );

t( 'a format or size refusal is marked refused, shows no Retry, and Retry does nothing', function () {
	t_recording( 5, 'aac' );
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	t_same( true, t_state()['refused'] );
	ob_start();
	rtp_media_column( 'rtp_status', 5 );
	$html = ob_get_clean();
	t_true( str_contains( $html, 'Convert to MP3' ), 'the message shows' );
	t_true( ! str_contains( $html, 'Retry' ), 'no Retry link' );
	$GLOBALS['stub_cron'] = array();
	t_same( false, rtp_retry( 5 ) );
	t_same( array(), $GLOBALS['stub_cron'] );
} );

t( 'another failure still shows Retry', function () {
	t_recording( 5 );
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log, '/v1/content/summarize' ) );
	t_same( 'failed', t_state()['step'] );
	t_true( empty( t_state()['refused'] ) );
	ob_start();
	rtp_media_column( 'rtp_status', 5 );
	t_true( str_contains( ob_get_clean(), 'Retry' ) );
} );

t( 'the speech attachment gets attachment metadata, loaded from core when it is not loaded', function () {
	t_recording( 5 );
	t_site_terms();
	$log = array();
	rtp_start( 5, 42 );
	t_drain( t_deps( $log ) );
	$audio = array_keys( array_filter( $GLOBALS['stub_posts'], fn( $p ) => ! empty( $p['attachment'] ) ) );
	t_same( 2, count( $GLOBALS['stub_meta_calls'] ), 'generate, then update' );
	t_same( array( 'generate', $audio[0], '/uploads/recording-5-summary.wav' ), $GLOBALS['stub_meta_calls'][0] );
	t_same( 'update', $GLOBALS['stub_meta_calls'][1][0] );
	t_same( $audio[0], $GLOBALS['stub_meta_calls'][1][1] );
	t_same( 19, $GLOBALS['stub_meta_calls'][1][2]['length'] );
	$src = file_get_contents( dirname( __DIR__ ) . '/includes/chain.php' );
	t_true( str_contains( $src, "wp-admin/includes/image.php" ) && str_contains( $src, "wp-admin/includes/media.php" ), 'requires both core files for cron' );
} );
