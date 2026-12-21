<?php
// Pending suggestions: make a batch, store, approve, skip, stale check (queue.php).

const T_META = '_alt_text_sweep_suggestion';

/** Register attachment $id with a real temp file. */
function t_attachment( int $id, string $bytes = 'image-bytes', string $mime = 'image/jpeg', string $title = 'Pic' ): string {
	$path                         = t_file( $bytes, 'jpg' );
	$GLOBALS['stub_posts'][ $id ] = array( 'file' => $path, 'mime' => $mime, 'title' => $title );
	return $path;
}

/** A request function that always gives alt text and counts calls. $time advances per call. */
function t_ok_request( int &$calls, float &$time, float $step = 0.0 ): callable {
	return function ( array $body ) use ( &$calls, &$time, $step ) {
		++$calls;
		$time += $step;
		return array( 'status' => 200, 'body' => array( 'alt_text' => 'Suggestion ' . $calls, 'model' => 'm' ) );
	};
}

function t_pending( int $id, string $text, string $path ): void {
	update_post_meta( $id, T_META, array( 'text' => $text, 'model' => 'm', 'made_at' => '2026-12-20T10:00:00+00:00', 'image_hash' => alt_text_sweep_image_hash( $path ) ) );
}

// ---- Making a batch ------------------------------------------------------------------------

t( 'a batch stores pending suggestions as text, model, made_at and image_hash', function () {
	$path  = t_attachment( 11 );
	$calls = 0;
	$time  = 0.0;
	$res   = alt_text_sweep_make_batch( array( 11 ), 5, false, t_ok_request( $calls, $time ), fn() => $time );
	t_same( 1, $res['queued'] );
	t_same( 0, $res['remaining'] );
	$meta = get_post_meta( 11, T_META, true );
	t_same( array( 'text', 'model', 'made_at', 'image_hash' ), array_keys( $meta ) );
	t_same( 'Suggestion 1', $meta['text'] );
	t_same( alt_text_sweep_image_hash( $path ), $meta['image_hash'] );
	t_true( '' === get_post_meta( 11, '_wp_attachment_image_alt', true ), 'nothing saved as alt text' );
} );

t( 'dry_run stores nothing, makes no request, and counts what it would queue', function () {
	t_attachment( 11 );
	t_attachment( 12 );
	$calls = 0;
	$time  = 0.0;
	$res   = alt_text_sweep_make_batch( array( 11, 12 ), 5, true, t_ok_request( $calls, $time ), fn() => $time );
	t_same( 2, $res['queued'] );
	t_same( 0, $calls, 'requests' );
	t_same( array(), $GLOBALS['stub_meta'], 'meta written' );
} );

t( 'the limit caps the batch and the rest is remaining', function () {
	foreach ( array( 1, 2, 3, 4, 5, 6, 7 ) as $id ) {
		t_attachment( $id );
	}
	$calls = 0;
	$time  = 0.0;
	$res   = alt_text_sweep_make_batch( array( 1, 2, 3, 4, 5, 6, 7 ), 5, false, t_ok_request( $calls, $time ), fn() => $time );
	t_same( 5, $res['queued'] );
	t_same( 2, $res['remaining'] );
	t_same( 5, $calls );
} );

t( 'the limit is held to 1 through 5', function () {
	t_same( 5, alt_text_sweep_clamp_limit( 99 ) );
	t_same( 1, alt_text_sweep_clamp_limit( 0 ) );
	t_same( 3, alt_text_sweep_clamp_limit( 3 ) );
} );

t( 'past the time budget it stops starting images and counts the rest as remaining', function () {
	foreach ( array( 1, 2, 3, 4, 5 ) as $id ) {
		t_attachment( $id );
	}
	$calls = 0;
	$time  = 0.0;
	// Each request takes 10 s. Budget is 20 s: images 1 and 2 start, image 3 sees 20 s spent.
	$res = alt_text_sweep_make_batch( array( 1, 2, 3, 4, 5 ), 5, false, t_ok_request( $calls, $time, 10.0 ), function () use ( &$time ) { return $time; }, 20.0 );
	t_same( 2, $res['queued'] );
	t_same( 3, $res['remaining'] );
	t_same( 2, $calls );
	t_same( 10.0, alt_text_sweep_time_budget(), 'one call stays well inside the platform wait of about 20 s' );
} );

t( 'the first image is always started, even with a zero budget', function () {
	t_attachment( 1 );
	t_attachment( 2 );
	$calls = 0;
	$time  = 0.0;
	$res   = alt_text_sweep_make_batch( array( 1, 2 ), 5, false, t_ok_request( $calls, $time, 1.0 ), function () use ( &$time ) { return $time; }, 0.0 );
	t_same( 1, $res['queued'] );
	t_same( 1, $res['remaining'] );
} );

t( 'an attachment the user cannot edit is skipped as not allowed and nothing is requested', function () {
	t_attachment( 1 );
	t_attachment( 2 );
	$GLOBALS['stub_can'] = static fn( $cap, $id ) => 'edit_post' !== $cap || 1 !== $id;
	$calls               = 0;
	$time                = 0.0;
	$res                 = alt_text_sweep_make_batch( array( 1, 2 ), 5, false, t_ok_request( $calls, $time ), fn() => $time );
	t_same( array( array( 'id' => 1, 'reason' => 'not allowed' ) ), $res['skipped'] );
	t_same( 1, $res['queued'] );
	t_same( 1, $calls );
	t_same( '', get_post_meta( 1, T_META, true ), 'no pending for the row it cannot edit' );
	t_same( 0, $res['remaining'], 'not-allowed rows are not left to loop on' );
} );

t( 'a file that cannot be sent is skipped with its reason and marked so it does not come back', function () {
	$GLOBALS['stub_posts'][5] = array( 'file' => '/no/such.jpg', 'mime' => 'image/jpeg', 'title' => 'Gone' );
	t_attachment( 6, '<svg/>', 'image/svg+xml' );
	$calls = 0;
	$time  = 0.0;
	$res   = alt_text_sweep_make_batch( array( 5, 6 ), 5, false, t_ok_request( $calls, $time ), fn() => $time );
	t_same( array( array( 'id' => 5, 'reason' => 'file missing' ), array( 'id' => 6, 'reason' => 'SVG not supported' ) ), $res['skipped'] );
	t_same( 0, $res['queued'] );
	t_same( 0, $calls );
	t_same( 'file missing', get_post_meta( 5, ALT_TEXT_SWEEP_SKIP_META, true ) );
} );

t( 'a failed request stops the batch, keeps what was queued, and reports the error', function () {
	t_attachment( 1 );
	t_attachment( 2 );
	t_attachment( 3 );
	$n   = 0;
	$res = alt_text_sweep_make_batch( array( 1, 2, 3 ), 5, false, function () use ( &$n ) {
		++$n;
		return 2 === $n ? array( 'status' => 500, 'body' => array( 'error' => 'down' ) ) : array( 'status' => 200, 'body' => array( 'alt_text' => 'ok', 'model' => 'm' ) );
	}, fn() => 0.0 );
	t_same( 1, $res['queued'] );
	t_same( 2, $res['remaining'], 'the failed image and the one after' );
	t_same( 'alt_text_sweep_http_500', $res['error']['code'] );
} );

// ---- Approve -------------------------------------------------------------------------------

t( 'approval saves the editor\'s edited text, not the original suggestion', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Original suggestion', $path );
	$res = alt_text_sweep_approve( 11, '  Edited by <b>the</b> editor ' );
	t_same( true, $res['ok'] );
	t_same( 'Edited by the editor', get_post_meta( 11, '_wp_attachment_image_alt', true ) );
	t_same( '', get_post_meta( 11, T_META, true ), 'pending cleared' );
} );

t( 'approving with no edit saves the suggestion', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Original suggestion', $path );
	t_same( true, alt_text_sweep_approve( 11, null )['ok'] );
	t_same( 'Original suggestion', get_post_meta( 11, '_wp_attachment_image_alt', true ) );
} );

t( 'approving twice writes once and clears the pending meta (RF5)', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'First', $path );
	t_same( true, alt_text_sweep_approve( 11, 'First' )['ok'] );
	update_post_meta( 11, '_wp_attachment_image_alt', 'Changed later by hand' );
	$second = alt_text_sweep_approve( 11, 'Second try' );
	t_same( false, $second['ok'] );
	t_same( 'no pending suggestion', $second['reason'] );
	t_same( 'Changed later by hand', get_post_meta( 11, '_wp_attachment_image_alt', true ), 'second approve wrote nothing' );
	t_same( '', get_post_meta( 11, T_META, true ) );
} );

t( 'a suggestion whose image_hash no longer matches the file is dropped as stale', function () {
	$path = t_attachment( 11, 'old pixels' );
	t_pending( 11, 'About the old picture', $path );
	file_put_contents( $path, 'new pixels' );
	$res = alt_text_sweep_approve( 11, 'About the old picture' );
	t_same( false, $res['ok'] );
	t_same( 'stale', $res['reason'] );
	t_same( '', get_post_meta( 11, '_wp_attachment_image_alt', true ), 'nothing saved' );
	t_same( '', get_post_meta( 11, T_META, true ), 'stale suggestion dropped' );
} );

t( 'approval needs edit_post on that attachment and leaves it pending otherwise', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Mine', $path );
	$asked               = null;
	$GLOBALS['stub_can'] = function ( $cap, $id ) use ( &$asked ) {
		$asked = array( $cap, $id );
		return false;
	};
	$res = alt_text_sweep_approve( 11, 'x' );
	t_same( 'not allowed', $res['reason'] );
	t_same( array( 'edit_post', 11 ), $asked );
	t_true( is_array( get_post_meta( 11, T_META, true ) ), 'still pending' );
	t_same( '', get_post_meta( 11, '_wp_attachment_image_alt', true ) );
} );

t( 'approve refuses when alt text was added since the suggestion, writes nothing and clears the pending meta (I-1)', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Suggestion', $path );
	update_post_meta( 11, '_wp_attachment_image_alt', 'Written by a person' );
	$res = alt_text_sweep_approve( 11, 'Suggestion' );
	t_same( false, $res['ok'] );
	t_same( 'has alt text', $res['reason'] );
	t_same( 'Written by a person', get_post_meta( 11, '_wp_attachment_image_alt', true ), 'human text kept' );
	t_same( '', get_post_meta( 11, T_META, true ), 'pending meta cleared' );
} );

t( 'approve all keeps alt text a person added and still saves the other rows (I-1)', function () {
	$p1 = t_attachment( 1 );
	$p2 = t_attachment( 2 );
	t_pending( 1, 'one', $p1 );
	t_pending( 2, 'two', $p2 );
	update_post_meta( 1, '_wp_attachment_image_alt', 'Human one' );
	$res = alt_text_sweep_approve_all( array( array( 'id' => 1, 'text' => 'one' ), array( 'id' => 2, 'text' => 'two' ) ) );
	t_same( 1, $res['approved'] );
	t_same( 'has alt text', $res['results'][0]['reason'] );
	t_same( 'Human one', get_post_meta( 1, '_wp_attachment_image_alt', true ) );
	t_same( 'two', get_post_meta( 2, '_wp_attachment_image_alt', true ) );
} );

t( 'the queue lists only pending rows that still have no alt text (I-1)', function () {
	$GLOBALS['stub_images'] = array( 1, 2, 3 );
	foreach ( array( 1, 2, 3 ) as $id ) {
		t_pending( $id, 't' . $id, t_attachment( $id ) );
	}
	update_post_meta( 2, '_wp_attachment_image_alt', 'Human two' );
	t_same( array( 1, 3 ), alt_text_sweep_pending_ids() );
	t_same( 2, alt_text_sweep_count_pending(), 'the table matches the count' );
	$GLOBALS['stub_images'] = array();
} );

t( 'approving empty text leaves the suggestion pending', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Mine', $path );
	$res = alt_text_sweep_approve( 11, '   ' );
	t_same( 'empty', $res['reason'] );
	t_true( is_array( get_post_meta( 11, T_META, true ) ) );
} );

// ---- Skip and approve all ------------------------------------------------------------------

t( 'skip clears the pending suggestion, saves no alt text and marks it so it is not suggested again', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Mine', $path );
	t_same( true, alt_text_sweep_skip( 11 )['ok'] );
	t_same( '', get_post_meta( 11, T_META, true ) );
	t_same( '', get_post_meta( 11, '_wp_attachment_image_alt', true ) );
	t_same( 'skipped by editor', get_post_meta( 11, ALT_TEXT_SWEEP_SKIP_META, true ) );
} );

t( 'skip needs edit_post on that attachment', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Mine', $path );
	$GLOBALS['stub_can'] = static fn( $cap, $id ) => false;
	t_same( 'not allowed', alt_text_sweep_skip( 11 )['reason'] );
	t_true( is_array( get_post_meta( 11, T_META, true ) ) );
} );

t( 'approve all saves each row as shown, leaves rows the user cannot edit pending, and reports each', function () {
	$p1 = t_attachment( 1 );
	$p2 = t_attachment( 2 );
	$p3 = t_attachment( 3 );
	t_pending( 1, 'one', $p1 );
	t_pending( 2, 'two', $p2 );
	t_pending( 3, 'three', $p3 );
	$GLOBALS['stub_can'] = static fn( $cap, $id ) => 2 !== $id;
	$res                 = alt_text_sweep_approve_all( array(
		array( 'id' => 1, 'text' => 'one edited' ),
		array( 'id' => 2, 'text' => 'two' ),
		array( 'id' => 3, 'text' => 'three' ),
	) );
	t_same( 2, $res['approved'] );
	t_same( 'one edited', get_post_meta( 1, '_wp_attachment_image_alt', true ) );
	t_same( 'three', get_post_meta( 3, '_wp_attachment_image_alt', true ) );
	t_same( '', get_post_meta( 2, '_wp_attachment_image_alt', true ) );
	t_true( is_array( get_post_meta( 2, T_META, true ) ), 'row 2 still pending' );
	t_same( 'not allowed', $res['results'][1]['reason'] );
	t_same( array( 1, 2, 3 ), array_map( fn( $r ) => $r['id'], $res['results'] ) );
} );

// ---- Backslashes survive core's unslash in update_post_meta() --------------------------------

t( 'approved text with a backslash is saved unchanged', function () {
	$path = t_attachment( 11 );
	t_pending( 11, 'Original', $path );
	t_same( true, alt_text_sweep_approve( 11, 'Scan of C:\\Photos\\a.jpg' )['ok'] );
	t_same( 'Scan of C:\\Photos\\a.jpg', get_post_meta( 11, '_wp_attachment_image_alt', true ) );
} );

t( 'a stored suggestion containing a backslash is read back unchanged', function () {
	t_attachment( 11 );
	$calls = 0;
	$time  = 0.0;
	$req   = fn() => array( 'status' => 200, 'body' => array( 'alt_text' => 'A sign reading C:\\Photos', 'model' => 'm' ) );
	alt_text_sweep_make_batch( array( 11 ), 5, false, $req, function () use ( &$time ) { return $time; } );
	t_same( 'A sign reading C:\\Photos', get_post_meta( 11, T_META, true )['text'] );
} );

t( 'the audit counts all images without alt, and how many of them are pending review or skipped', function () {
	$GLOBALS['stub_images'] = array( 1, 2, 3, 4, 5, 6 );
	$GLOBALS['stub_meta'][1]['_wp_attachment_image_alt'] = 'has alt';
	$GLOBALS['stub_meta'][3][ ALT_TEXT_SWEEP_META ]      = array( 'text' => 'x' );
	$GLOBALS['stub_meta'][4][ ALT_TEXT_SWEEP_META ]      = array( 'text' => 'y' );
	$GLOBALS['stub_meta'][5][ ALT_TEXT_SWEEP_SKIP_META ] = 'skipped by editor';
	$audit = alt_text_sweep_ability_audit( array( 'limit' => 5 ) );
	t_same( 6, $audit['total_images'] );
	t_same( 5, $audit['missing_alt'], 'missing_alt stays the count of every image without alt' );
	t_same( 2, $audit['pending'] );
	t_same( 1, $audit['skipped'] );
	t_same( array( 2, 6 ), alt_text_sweep_candidate_ids(), 'the queue can still pick up the rest: missing minus pending minus skipped' );
} );

t( 'an image with alt text is not counted as pending or skipped', function () {
	$GLOBALS['stub_images'] = array( 1 );
	$GLOBALS['stub_meta'][1]['_wp_attachment_image_alt'] = 'has alt';
	$GLOBALS['stub_meta'][1][ ALT_TEXT_SWEEP_SKIP_META ] = 'skipped by editor';
	$audit = alt_text_sweep_ability_audit( array() );
	t_same( 0, $audit['missing_alt'] );
	t_same( 0, $audit['pending'] );
	t_same( 0, $audit['skipped'] );
} );

t( 'the audit output schema names pending and skipped', function () {
	t_true( false !== strpos( file_get_contents( dirname( __DIR__ ) . '/includes/abilities.php' ), "'pending'" ), 'schema lists pending' );
} );

t( 'the screen has a [hidden] rule that wins over wp-admin button styles, scoped to the plugin page', function () {
	$css = alt_text_sweep_hidden_css();
	t_true( false !== strpos( $css, '[hidden]' ), 'targets the hidden attribute' );
	t_true( false !== strpos( $css, 'display:none !important' ), 'beats .button { display: inline-block }' );
	t_true( 0 === strpos( $css, '.alt-text-sweep-wrap ' ), 'scoped to the plugin screen, not all of wp-admin' );
} );
