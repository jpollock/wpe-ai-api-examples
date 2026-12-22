<?php
/**
 * Pending alt-text suggestions: make a batch, store, approve, skip, stale check.
 *
 * The first half is the core. It touches WordPress only through post meta, current_user_can,
 * get_attached_file, get_post_mime_type, get_the_title and sanitize_text_field, and takes the
 * request function and the clock as parameters, so the tests run without WordPress.
 *
 * The second half builds the WP_Query lookups. The live check covers those (ADR 0007).
 */

defined( 'ABSPATH' ) || exit;

// Pending suggestion: array( text, model, made_at, image_hash ).
const ALT_TEXT_SWEEP_META = '_alt_text_sweep_suggestion';

// Why an image won't be suggested for again: a reason string. Never set by dry_run.
const ALT_TEXT_SWEEP_SKIP_META = '_alt_text_sweep_skipped';

// Most suggestions in one call.
const ALT_TEXT_SWEEP_BATCH_MAX = 5;

// Seconds after which a call starts no new images. It does not cut off a request already running,
// so a call can last the budget plus one request timeout. One live request takes about 5.5 s. The
// platform waits about 20 s for an ability before it answers "outcome uncertain", so the budget is
// 10 s: one call finishes well inside that wait. The caller asks again while remaining is above 0.
const ALT_TEXT_SWEEP_TIME_BUDGET = 10.0;

function alt_text_sweep_time_budget(): float {
	return ALT_TEXT_SWEEP_TIME_BUDGET;
}

/** Hold a requested batch size to 1 through 5. */
function alt_text_sweep_clamp_limit( int $limit ): int {
	return max( 1, min( ALT_TEXT_SWEEP_BATCH_MAX, $limit ) );
}

/**
 * Fingerprint of the file as it is now. Stored with a suggestion and compared again on approval.
 * Empty when the file can't be read.
 */
function alt_text_sweep_image_hash( string $path ): string {
	$hash = is_file( $path ) ? md5_file( $path ) : false;
	return false === $hash ? '' : $hash;
}

/** The pending suggestion for an attachment, or null. */
function alt_text_sweep_get_pending( int $id ): ?array {
	$meta = get_post_meta( $id, ALT_TEXT_SWEEP_META, true );
	return is_array( $meta ) && isset( $meta['text'] ) ? $meta : null;
}

/**
 * Make up to $limit suggestions from the candidate ids, in order.
 *
 * @param int[]    $candidates Attachment ids that lack alt text and have nothing pending, oldest first.
 * @param int      $limit      Most suggestions to make now (held to 1 through 5).
 * @param bool     $dry_run    True: check files and permissions, make no request, store nothing.
 * @param callable $request    Takes the request body, returns array( status, body ) or WP_Error.
 * @param callable $clock      Returns the time in seconds.
 * @param float    $budget     Seconds after which no new image is started.
 * @return array array( queued, skipped => [ array( id, reason ) ], remaining, queued_ids, error? )
 */
function alt_text_sweep_make_batch( array $candidates, int $limit, bool $dry_run, callable $request, callable $clock, float $budget = ALT_TEXT_SWEEP_TIME_BUDGET ): array {
	$limit     = alt_text_sweep_clamp_limit( $limit );
	$start     = $clock();
	$queued    = array();
	$skipped   = array();
	$remaining = 0;
	$error     = null;
	$started   = 0;

	foreach ( $candidates as $id ) {
		$id = (int) $id;

		// Rows the user can't edit are reported, never requested, and not left to loop on.
		if ( ! current_user_can( 'edit_post', $id ) ) {
			$skipped[] = array( 'id' => $id, 'reason' => 'not allowed' );
			continue;
		}

		// Out of room: a full batch, a failed request, or no time left. Count it for the next call.
		$spent = $started > 0 && ( $clock() - $start ) >= $budget;
		if ( null !== $error || count( $queued ) >= $limit || ( ! $dry_run && $spent ) ) {
			++$remaining;
			continue;
		}

		$path   = (string) get_attached_file( $id );
		$mime   = (string) get_post_mime_type( $id );
		$title  = (string) get_the_title( $id );
		$reason = alt_text_sweep_skip_reason( $path, $mime );
		if ( null !== $reason ) {
			$skipped[] = array( 'id' => $id, 'reason' => $reason );
			if ( ! $dry_run ) {
				update_post_meta( $id, ALT_TEXT_SWEEP_SKIP_META, $reason );
			}
			continue;
		}

		if ( $dry_run ) {
			$queued[] = $id;
			continue;
		}

		++$started;
		$hash   = alt_text_sweep_image_hash( $path );
		$result = alt_text_sweep_suggest( $path, $mime, $title, $request );
		if ( 'ok' === $result['status'] ) {
			// update_post_meta() unslashes its value, so pass it slashed, as core does.
			update_post_meta(
				$id,
				ALT_TEXT_SWEEP_META,
				wp_slash(
					array(
						'text'       => $result['text'],
						'model'      => $result['model'],
						'made_at'    => gmdate( 'c' ),
						'image_hash' => $hash,
					)
				)
			);
			$queued[] = $id;
		} elseif ( 'skipped' === $result['status'] ) {
			$skipped[] = array( 'id' => $id, 'reason' => $result['reason'] );
			update_post_meta( $id, ALT_TEXT_SWEEP_SKIP_META, $result['reason'] );
		} else {
			$error = array( 'code' => $result['code'], 'message' => $result['message'] );
			++$remaining;
		}
	}

	$out = array(
		'queued'     => count( $queued ),
		'skipped'    => $skipped,
		'remaining'  => $remaining,
		'queued_ids' => $queued,
	);
	if ( null !== $error ) {
		$out['error'] = $error;
	}
	return $out;
}

/**
 * Save an approved suggestion as the attachment's alt text.
 *
 * Saves $text when given (the editor's edit), otherwise the stored suggestion. Claims the pending
 * meta first, so a second approval finds nothing and writes nothing (RF5).
 *
 * @return array array( ok => true, text ) or array( ok => false, reason ).
 */
function alt_text_sweep_approve( int $id, ?string $text ): array {
	if ( ! current_user_can( 'edit_post', $id ) ) {
		return array( 'ok' => false, 'reason' => 'not allowed' );
	}
	$pending = alt_text_sweep_get_pending( $id );
	if ( null === $pending ) {
		return array( 'ok' => false, 'reason' => 'no pending suggestion' );
	}

	// Someone wrote alt text after the suggestion was queued. Keep theirs and drop the suggestion.
	if ( '' !== (string) get_post_meta( $id, '_wp_attachment_image_alt', true ) ) {
		delete_post_meta( $id, ALT_TEXT_SWEEP_META );
		return array( 'ok' => false, 'reason' => 'has alt text' );
	}

	$current = alt_text_sweep_image_hash( (string) get_attached_file( $id ) );
	if ( '' === $current || ! hash_equals( (string) ( $pending['image_hash'] ?? '' ), $current ) ) {
		delete_post_meta( $id, ALT_TEXT_SWEEP_META );
		return array( 'ok' => false, 'reason' => 'stale' );
	}

	$final = sanitize_text_field( null === $text ? (string) $pending['text'] : $text );
	if ( '' === $final ) {
		return array( 'ok' => false, 'reason' => 'empty' );
	}

	if ( ! delete_post_meta( $id, ALT_TEXT_SWEEP_META ) ) {
		return array( 'ok' => false, 'reason' => 'no pending suggestion' );
	}
	update_post_meta( $id, '_wp_attachment_image_alt', wp_slash( $final ) );
	return array( 'ok' => true, 'text' => $final );
}

/**
 * Drop a pending suggestion without saving alt text, and remember it so the image isn't suggested again.
 *
 * @return array array( ok => true ) or array( ok => false, reason ).
 */
function alt_text_sweep_skip( int $id ): array {
	if ( ! current_user_can( 'edit_post', $id ) ) {
		return array( 'ok' => false, 'reason' => 'not allowed' );
	}
	delete_post_meta( $id, ALT_TEXT_SWEEP_META );
	update_post_meta( $id, ALT_TEXT_SWEEP_SKIP_META, 'skipped by editor' );
	return array( 'ok' => true );
}

/**
 * Approve rows exactly as the editor saw them.
 *
 * @param array $items List of array( id, text ). Each row is checked on its own.
 * @return array array( approved => int, results => [ array( id, ok, reason? ) ] )
 */
function alt_text_sweep_approve_all( array $items ): array {
	$approved = 0;
	$results  = array();
	foreach ( $items as $item ) {
		$id  = (int) ( $item['id'] ?? 0 );
		$res = alt_text_sweep_approve( $id, isset( $item['text'] ) ? (string) $item['text'] : null );
		if ( $res['ok'] ) {
			++$approved;
		}
		$results[] = array( 'id' => $id ) + $res;
	}
	return array( 'approved' => $approved, 'results' => $results );
}

// ---- WordPress lookups (checked live, not by the stubbed tests) ------------------------------

/** Query arguments that limit attachments to ones the current user can edit. */
function alt_text_sweep_scope_args(): array {
	return current_user_can( 'edit_others_posts' ) ? array() : array( 'author' => get_current_user_id() );
}

/** WP_Query arguments for image attachments with no alt text. $unqueued also leaves out pending and skipped ones. */
function alt_text_sweep_missing_args( bool $unqueued, int $per_page ): array {
	$meta = array(
		'relation' => 'AND',
		array(
			'relation' => 'OR',
			array( 'key' => '_wp_attachment_image_alt', 'compare' => 'NOT EXISTS' ),
			array( 'key' => '_wp_attachment_image_alt', 'value' => '', 'compare' => '=' ),
		),
	);
	if ( $unqueued ) {
		$meta[] = array( 'key' => ALT_TEXT_SWEEP_META, 'compare' => 'NOT EXISTS' );
		$meta[] = array( 'key' => ALT_TEXT_SWEEP_SKIP_META, 'compare' => 'NOT EXISTS' );
	}
	return array(
		'post_type'      => 'attachment',
		'post_status'    => 'inherit',
		'post_mime_type' => 'image',
		'orderby'        => 'ID',
		'order'          => 'ASC',
		'fields'         => 'ids',
		'posts_per_page' => $per_page,
		'meta_query'     => $meta, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_query
	) + alt_text_sweep_scope_args();
}

/** Ids to suggest for next: missing alt text, nothing pending, not skipped. */
function alt_text_sweep_candidate_ids( int $max = 2000 ): array {
	$q = new WP_Query( alt_text_sweep_missing_args( true, $max ) + array( 'no_found_rows' => true ) );
	return array_map( 'intval', $q->posts );
}

/** Count of image attachments with no alt text, pending or not. */
function alt_text_sweep_count_missing(): int {
	$q = new WP_Query( alt_text_sweep_missing_args( false, 1 ) );
	return (int) $q->found_posts;
}

/** Count of image attachments with no alt text that have a suggestion waiting for review. */
function alt_text_sweep_count_pending(): int {
	$args = alt_text_sweep_missing_args( false, 1 );
	$args['meta_query'][] = array( 'key' => ALT_TEXT_SWEEP_META, 'compare' => 'EXISTS' );
	return (int) ( new WP_Query( $args ) )->found_posts;
}

/** Count of image attachments with no alt text that were skipped and have no suggestion waiting. */
function alt_text_sweep_count_skipped(): int {
	$args = alt_text_sweep_missing_args( false, 1 );
	$args['meta_query'][] = array( 'key' => ALT_TEXT_SWEEP_SKIP_META, 'compare' => 'EXISTS' );
	$args['meta_query'][] = array( 'key' => ALT_TEXT_SWEEP_META, 'compare' => 'NOT EXISTS' );
	return (int) ( new WP_Query( $args ) )->found_posts;
}

/** Count of image attachments in scope. */
function alt_text_sweep_count_images(): int {
	$q = new WP_Query(
		array(
			'post_type'      => 'attachment',
			'post_status'    => 'inherit',
			'post_mime_type' => 'image',
			'fields'         => 'ids',
			'posts_per_page' => 1,
		) + alt_text_sweep_scope_args()
	);
	return (int) $q->found_posts;
}

/** Up to $max image ids with no alt text, for the audit's examples. */
function alt_text_sweep_missing_ids( int $max ): array {
	$q = new WP_Query( alt_text_sweep_missing_args( false, $max ) + array( 'no_found_rows' => true ) );
	return array_map( 'intval', $q->posts );
}

/** Ids with a pending suggestion and still no alt text, oldest first. */
function alt_text_sweep_pending_ids( int $max = 200 ): array {
	$q = new WP_Query(
		array(
			'post_type'      => 'attachment',
			'post_status'    => 'inherit',
			'orderby'        => 'ID',
			'order'          => 'ASC',
			'fields'         => 'ids',
			'posts_per_page' => $max,
			'no_found_rows'  => true,
			'meta_key'       => ALT_TEXT_SWEEP_META, // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_key
			'meta_query'     => array( // phpcs:ignore WordPress.DB.SlowDBQuery.slow_db_query_meta_query
				'relation' => 'OR',
				array( 'key' => '_wp_attachment_image_alt', 'compare' => 'NOT EXISTS' ),
				array( 'key' => '_wp_attachment_image_alt', 'value' => '', 'compare' => '=' ),
			),
		) + alt_text_sweep_scope_args()
	);
	return array_map( 'intval', $q->posts );
}

/** The request function used live: the shared site helper. */
function alt_text_sweep_live_request( array $body ) {
	// WP Engine AI 1 [image]: looks at the image and writes alt text for it, from the image and its title; you write no prompt
	return aiex_site_post( '/v1/images/alt-text', $body );
}
