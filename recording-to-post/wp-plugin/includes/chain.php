<?php
/**
 * The WP-Cron chain: transcribe, summarize, tag, speak, then make the draft.
 *
 * State lives on the attachment as `_rtp_state`:
 *   step     queued | transcribing | summarizing | tagging | speaking | drafting | done | failed
 *   user_id  who started the chain (the draft's author)
 *   started_at  Unix time the step was queued or began; a step older than RTP_STALE_SECONDS is stalled
 *   failed_step, error   set when step is failed
 *   draft_id             set when step is done
 * `step` is the step the next event runs (or is running). Work in progress that later steps need
 * (transcript, summary, tags, the speech file) is kept in `_rtp_data`.
 *
 * One step per wp_schedule_single_event, each scheduling the next. A failed step schedules
 * nothing: a person's Retry resumes it. There is no retry loop.
 *
 * The hook below is internal. It acts only on state written by an entry point that already checked
 * the nonce and the capabilities (see admin.php), and it never calls current_user_can(): there is
 * no signed-in user under WP-Cron.
 */

defined( 'ABSPATH' ) || exit;

const RTP_HOOK       = 'rtp_run_step';
const RTP_STATE_META = '_rtp_state';
const RTP_DATA_META  = '_rtp_data';

// Set on the speech file this plugin makes, so the plugin never offers to turn its own audio into a post.
const RTP_GENERATED_META = '_rtp_generated_speech';

// A step that has been queued or running this long without finishing is stalled (the process
// died before it could record a failure), and a person may Retry it.
const RTP_STALE_SECONDS = 600;

// Which step follows which.
const RTP_NEXT = array(
	'transcribing' => 'summarizing',
	'summarizing'  => 'tagging',
	'tagging'      => 'speaking',
	'speaking'     => 'drafting',
	'drafting'     => 'done',
);

/** The stored state, or an empty array. */
function rtp_get_state( int $id ): array {
	$state = get_post_meta( $id, RTP_STATE_META, true );
	return is_array( $state ) ? $state : array();
}

function rtp_set_state( int $id, array $state ): void {
	// update_post_meta() unslashes its value, so pass it slashed, as core does.
	update_post_meta( $id, RTP_STATE_META, wp_slash( $state ) );
}

function rtp_get_data( int $id ): array {
	$data = get_post_meta( $id, RTP_DATA_META, true );
	return is_array( $data ) ? $data : array();
}

function rtp_set_data( int $id, array $data ): void {
	update_post_meta( $id, RTP_DATA_META, wp_slash( $data ) );
}

/** Current Unix time. Callers that need a fixed clock pass their own callable instead. */
function rtp_now(): int {
	return time();
}

/**
 * The step a stalled chain would resume from, or '' when the chain is not stalled.
 *
 * @param callable|null $now Returns the Unix time. Defaults to rtp_now().
 */
function rtp_stalled_step( array $state, ?callable $now = null ): string {
	$step = (string) ( $state['step'] ?? '' );
	if ( 'queued' === $step ) {
		$step = 'transcribing';
	}
	if ( ! isset( RTP_NEXT[ $step ] ) || ! isset( $state['started_at'] ) ) {
		return '';
	}
	$clock = $now ?? 'rtp_now';
	return ( $clock() - (int) $state['started_at'] ) > RTP_STALE_SECONDS ? $step : '';
}

function rtp_schedule( int $id ): void {
	wp_schedule_single_event( time(), RTP_HOOK, array( $id ) );
}

/**
 * Queue the chain, unless this attachment already has state. Call only from an entry point that has checked the nonce, edit_posts and
 * edit_post for this attachment.
 */
function rtp_start( int $id, int $user_id, ?callable $now = null ): bool {
	if ( '' !== ( rtp_get_state( $id )['step'] ?? '' ) ) {
		return false; // Already started: a failed one is resumed with Retry, a done one is left alone.
	}
	rtp_set_data( $id, array() );
	rtp_set_state( $id, array( 'step' => 'queued', 'user_id' => $user_id, 'started_at' => ( $now ?? 'rtp_now' )() ) );
	rtp_schedule( $id );
	return true;
}

/**
 * Resume a failed or stalled chain from the step that failed or stalled. Same caller rule as rtp_start().
 *
 * @return bool True when it was queued; false when there is nothing to retry.
 */
function rtp_retry( int $id, ?callable $now = null ): bool {
	$state = rtp_get_state( $id );
	if ( ! empty( $state['refused'] ) ) {
		return false; // A refused format or size fails the same way again.
	}
	$step  = 'failed' === ( $state['step'] ?? '' ) ? (string) ( $state['failed_step'] ?? '' ) : rtp_stalled_step( $state, $now );
	if ( ! isset( RTP_NEXT[ $step ] ) ) {
		return false;
	}
	rtp_set_state( $id, array( 'step' => $step, 'user_id' => (int) ( $state['user_id'] ?? 0 ), 'started_at' => ( $now ?? 'rtp_now' )() ) );
	rtp_schedule( $id );
	return true;
}

/** Record a failure and stop. */
function rtp_fail( int $id, array $state, string $step, WP_Error $error ): void {
	rtp_set_state(
		$id,
		array(
			'step'        => 'failed',
			'failed_step' => $step,
			'error'       => $error->get_error_message(),
			'user_id'     => (int) ( $state['user_id'] ?? 0 ),
			// A refused format, size or length, which Retry can't fix.
			'refused'     => 'rtp_refused' === $error->get_error_code(),
		)
	);
}

/**
 * Why a recording can't be started: 'generated' (the plugin's own speech file), 'missing', 'format',
 * 'size' or 'length'. Empty when it can be.
 */
function rtp_refusal( int $id ): string {
	if ( get_post_meta( $id, RTP_GENERATED_META, true ) ) {
		return 'generated';
	}
	return rtp_audio_problem( (string) get_attached_file( $id ), rtp_audio_seconds( $id ) );
}

/**
 * A recording's length in whole seconds, as WordPress recorded it in the attachment metadata, or null.
 * A part second counts as a whole one, so 900.2 seconds is over the 15-minute cap.
 */
function rtp_audio_seconds( int $id ): ?int {
	$meta = wp_get_attachment_metadata( $id );
	if ( ! is_array( $meta ) || ! isset( $meta['length'] ) || ! is_numeric( $meta['length'] ) ) {
		return null;
	}
	$seconds = (int) ceil( (float) $meta['length'] );
	return $seconds > 0 ? $seconds : null;
}

/**
 * The request functions the steps use by default: the shared helpers with the step timeout
 * (ADR 0007, Amendment 2).
 *
 * @return array{request: callable, request_raw: callable}
 */
function rtp_step_requests(): array {
	return array(
		'request'     => static fn( string $path, array $body ) => aiex_site_post( $path, $body, RTP_STEP_TIMEOUT ),
		'request_raw' => static fn( string $path, array $body ) => aiex_site_post_raw( $path, $body, RTP_STEP_TIMEOUT ),
	);
}

/** Existing terms of a taxonomy: array( 'names' => string[], 'ids' => lower-cased name => id ). */
function rtp_site_terms( string $taxonomy ): array {
	$terms = get_terms( array( 'taxonomy' => $taxonomy, 'hide_empty' => false, 'number' => 500 ) );
	$out   = array( 'names' => array(), 'ids' => array() );
	if ( is_wp_error( $terms ) || ! is_array( $terms ) ) {
		return $out;
	}
	foreach ( $terms as $term ) {
		$out['names'][]                         = $term->name;
		$out['ids'][ strtolower( $term->name ) ] = (int) $term->term_id;
	}
	return $out;
}

/**
 * Run the step the stored state names. Does nothing for a done, failed or missing state.
 *
 * @param array $deps Optional 'request' and 'request_raw' callables, for tests.
 */
function rtp_run_step( int $id, array $deps = array() ): void {
	$state = rtp_get_state( $id );
	$step  = $state['step'] ?? '';
	if ( 'queued' === $step ) {
		$step = 'transcribing';
	}
	if ( ! isset( RTP_NEXT[ $step ] ) ) {
		return; // No state, done, failed or unknown: nothing to do.
	}
	$now = $deps['now'] ?? 'rtp_now';
	// Stamp the step before the request, so a run that dies leaves a time to judge it stalled by.
	$state = array( 'step' => $step, 'user_id' => (int) ( $state['user_id'] ?? 0 ), 'started_at' => $now() );
	rtp_set_state( $id, $state );

	$defaults    = rtp_step_requests();
	$request     = $deps['request'] ?? $defaults['request'];
	$request_raw = $deps['request_raw'] ?? $defaults['request_raw'];
	$data        = rtp_get_data( $id );

	switch ( $step ) {
		case 'transcribing':
			$res = rtp_transcribe( (string) get_attached_file( $id ), $request, rtp_audio_seconds( $id ) );
			if ( ! is_wp_error( $res ) ) {
				$data['transcript'] = $res['text'];
			}
			break;

		case 'summarizing':
			$res = rtp_summarize( (string) ( $data['transcript'] ?? '' ), $request );
			if ( ! is_wp_error( $res ) ) {
				$data['summary'] = $res;
			}
			break;

		case 'tagging':
			$cats = rtp_site_terms( 'category' );
			$tags = rtp_site_terms( 'post_tag' );
			$res  = rtp_suggest( (string) ( $data['transcript'] ?? '' ), $cats['names'], $tags['names'], $request );
			if ( ! is_wp_error( $res ) ) {
				$data['taxonomy'] = rtp_map_taxonomy( $res, $tags['ids'], $cats['ids'] );
			}
			break;

		case 'speaking':
			$res = rtp_speak( rtp_speech_text( (array) ( $data['summary'] ?? array() ) ), $request_raw );
			if ( ! is_wp_error( $res ) ) {
				$res = rtp_save_audio( $id, $res['audio'] );
			}
			if ( ! is_wp_error( $res ) ) {
				$data['audio'] = $res;
			}
			break;

		default: // drafting
			$res = rtp_make_draft( $id, $state, $data );
			break;
	}

	if ( is_wp_error( $res ) ) {
		rtp_fail( $id, $state, $step, $res );
		return;
	}

	$next = RTP_NEXT[ $step ];
	if ( 'drafting' !== $step ) {
		rtp_set_data( $id, $data );
	}
	if ( 'done' === $next ) {
		rtp_set_state( $id, array( 'step' => 'done', 'user_id' => (int) ( $state['user_id'] ?? 0 ), 'draft_id' => $res ) );
		return;
	}
	rtp_set_state( $id, array( 'step' => $next, 'user_id' => (int) ( $state['user_id'] ?? 0 ), 'started_at' => $now() ) );
	rtp_schedule( $id );
}

/**
 * Give an attachment its metadata (size, format, length). This runs under WP-Cron, where the core
 * files that define these functions have not been loaded.
 */
function rtp_attachment_metadata( int $attachment_id, string $file ): void {
	if ( ! function_exists( 'wp_generate_attachment_metadata' ) ) {
		require_once ABSPATH . 'wp-admin/includes/image.php';
	}
	if ( ! function_exists( 'wp_read_audio_metadata' ) ) {
		require_once ABSPATH . 'wp-admin/includes/media.php';
	}
	wp_update_attachment_metadata( $attachment_id, wp_generate_attachment_metadata( $attachment_id, $file ) );
}

/** Save the speech bytes into the uploads folder. */
function rtp_save_audio( int $id, string $bytes ) {
	$saved = wp_upload_bits( 'recording-' . $id . '-summary.wav', null, $bytes );
	if ( ! is_array( $saved ) || ! empty( $saved['error'] ) ) {
		return new WP_Error( 'rtp_upload', 'The audio could not be saved: ' . ( is_array( $saved ) ? (string) $saved['error'] : 'upload failed' ) );
	}
	return array( 'file' => (string) $saved['file'], 'url' => (string) $saved['url'] );
}

/**
 * Make the draft, once. The draft id is saved the moment the draft exists, and the audio
 * attachment id the moment it exists, so a second run finishes the job without duplicating either.
 *
 * @return int|WP_Error The draft id.
 */
function rtp_make_draft( int $id, array $state, array $data ) {
	$summary    = (array) ( $data['summary'] ?? array() );
	$transcript = (string) ( $data['transcript'] ?? '' );
	if ( empty( $summary ) ) {
		return new WP_Error( 'rtp_draft', 'There is no summary to make a draft from.' );
	}

	$draft_id = (int) ( $data['draft_id'] ?? 0 );
	if ( 0 === $draft_id ) {
		$post     = rtp_map_summary( $summary, $transcript, null );
		$draft_id = wp_insert_post(
			wp_slash(
				array(
					'post_type'    => 'post',
					'post_status'  => 'draft',
					'post_author'  => (int) ( $state['user_id'] ?? 0 ),
					'post_title'   => '' !== $post['title'] ? $post['title'] : get_the_title( $id ),
					'post_excerpt' => $post['excerpt'],
					'post_content' => $post['content'],
				)
			),
			true
		);
		if ( is_wp_error( $draft_id ) ) {
			return $draft_id;
		}
		$draft_id         = (int) $draft_id;
		$data['draft_id'] = $draft_id;
		rtp_set_data( $id, $data );
	}

	$audio = null;
	if ( ! empty( $data['audio'] ) ) {
		if ( empty( $data['audio_id'] ) ) {
			$audio_id = wp_insert_attachment(
				wp_slash(
					array(
						'post_mime_type' => 'audio/wav',
						'post_title'     => '' !== $summary['headline'] ? $summary['headline'] . ' (audio)' : 'Audio summary',
						'post_status'    => 'inherit',
						'post_author'    => (int) ( $state['user_id'] ?? 0 ),
						'guid'           => $data['audio']['url'],
					)
				),
				$data['audio']['file'],
				$draft_id
			);
			if ( is_wp_error( $audio_id ) || ! $audio_id ) {
				return new WP_Error( 'rtp_audio_attach', 'The audio could not be attached to the draft.' );
			}
			$data['audio_id'] = (int) $audio_id;
			update_post_meta( (int) $audio_id, RTP_GENERATED_META, 1 );
			rtp_attachment_metadata( (int) $audio_id, (string) $data['audio']['file'] );
			rtp_set_data( $id, $data );
		}
		$audio = array( 'id' => (int) $data['audio_id'], 'url' => (string) wp_get_attachment_url( (int) $data['audio_id'] ) );
	}

	$post = rtp_map_summary( $summary, $transcript, $audio );
	wp_update_post( wp_slash( array( 'ID' => $draft_id, 'post_content' => $post['content'] ) ) );

	$taxonomy = (array) ( $data['taxonomy'] ?? array() );
	if ( ! empty( $taxonomy['tags'] ) ) {
		wp_set_post_terms( $draft_id, $taxonomy['tags'], 'post_tag' );
	}
	if ( ! empty( $taxonomy['categories'] ) ) {
		wp_set_post_terms( $draft_id, $taxonomy['categories'], 'category' );
	}
	return $draft_id;
}
