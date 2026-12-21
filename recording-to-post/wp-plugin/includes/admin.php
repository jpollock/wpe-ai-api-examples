<?php
/**
 * Media library: the "Create post from recording" row action, a status column, and the notices.
 *
 * Browser-facing entry points here: two admin-post actions, rtp_start and rtp_retry. The links
 * carry a nonce for the one attachment. Each handler checks, in this order: the nonce
 * (check_admin_referer), edit_posts, and edit_post for that attachment. Only then does it store
 * the starting user in _rtp_state and schedule the first event.
 *
 * The column and the row action only render links. They change nothing.
 */

defined( 'ABSPATH' ) || exit;

/** What the plugin needs and lacks, or an empty string when it can run. */
function rtp_unavailable_reason(): string {
	if ( aiex_site_available() ) {
		return '';
	}
	$missing = array();
	foreach ( array( 'wpe_auth_api_request', 'wpe_auth_api_request_raw', 'wpe_auth_is_connected' ) as $fn ) {
		if ( ! function_exists( $fn ) ) {
			$missing[] = $fn . '()';
		}
	}
	if ( $missing ) {
		return 'This plugin runs on WP Engine sites with AI turned on. Missing on this site: ' . implode( ', ', $missing ) . '.';
	}
	return 'This site is not connected to WP Engine AI, so posts can not be made from recordings.';
}

/** Notice on the Plugins and Media screens when the platform helper is missing. */
function rtp_admin_notices(): void {
	$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	if ( ! $screen || ! in_array( $screen->id, array( 'plugins', 'upload' ), true ) || ! current_user_can( 'edit_posts' ) ) {
		return;
	}
	$reason = rtp_unavailable_reason();
	if ( '' !== $reason ) {
		echo '<div class="notice notice-warning"><p><strong>Recording to Post:</strong> ' . esc_html( $reason ) . '</p></div>';
	}

	// The result of a row action, passed back in the redirect. Only known keys are shown.
	$messages = rtp_notice_messages();
	$key = isset( $_GET['rtp_notice'] ) ? sanitize_key( wp_unslash( $_GET['rtp_notice'] ) ) : '';
	if ( isset( $messages[ $key ] ) ) {
		echo '<div class="notice ' . esc_attr( $messages[ $key ][0] ) . ' is-dismissible"><p>' . esc_html( $messages[ $key ][1] ) . '</p></div>';
	}
}

/** The notices a row action can end in: class and text, by key. */
function rtp_notice_messages(): array {
	return array(
		'queued'      => array( 'notice-success', 'Making a draft from the recording. Refresh in a minute to see its status.' ),
		'unavailable' => array( 'notice-error', 'The WP Engine AI connection is not available, so nothing was started.' ),
		'noaction'    => array( 'notice-warning', 'Nothing to start: this recording already has a status.' ),
		'format'      => array( 'notice-error', RTP_PROBLEMS['format'] ),
		'size'        => array( 'notice-error', RTP_PROBLEMS['size'] ),
		'length'      => array( 'notice-error', RTP_PROBLEMS['length'] ),
		'missing'     => array( 'notice-error', RTP_PROBLEMS['missing'] ),
		'generated'   => array( 'notice-error', 'This is the spoken summary the plugin made, not a recording, so no post is made from it.' ),
	);
}

/** Is the "Create post from recording" action offered for this attachment? Supported audio only, never the plugin's own speech. */
function rtp_is_startable_recording( int $id ): bool {
	return 0 === strpos( (string) get_post_mime_type( $id ), 'audio/' ) && '' === rtp_refusal( $id );
}

/** A link to one of the two admin-post actions, with the per-attachment nonce. */
function rtp_action_url( string $action, int $id ): string {
	return wp_nonce_url( admin_url( 'admin-post.php?action=' . $action . '&attachment_id=' . $id ), $action . '_' . $id );
}

/** Row action on audio attachments that have no status yet. */
function rtp_row_actions( array $actions, $post ): array {
	if ( ! $post || ! rtp_is_startable_recording( (int) $post->ID ) ) {
		return $actions;
	}
	if ( ! current_user_can( 'edit_posts' ) || ! current_user_can( 'edit_post', $post->ID ) ) {
		return $actions;
	}
	if ( '' !== ( rtp_get_state( $post->ID )['step'] ?? '' ) ) {
		return $actions;
	}
	$actions['rtp_start'] = '<a href="' . esc_url( rtp_action_url( 'rtp_start', $post->ID ) ) . '">Create post from recording</a>';
	return $actions;
}

function rtp_media_columns( array $columns ): array {
	$columns['rtp_status'] = 'Recording to post';
	return $columns;
}

/** The status column: the step, Retry when failed, and the draft when done. */
function rtp_media_column( string $column, int $id ): void {
	if ( 'rtp_status' !== $column || 0 !== strpos( (string) get_post_mime_type( $id ), 'audio/' ) ) {
		return;
	}
	$state = rtp_get_state( $id );
	$step  = (string) ( $state['step'] ?? '' );
	if ( '' === $step ) {
		return;
	}
	$labels = array(
		'queued'       => 'Queued',
		'transcribing' => 'Transcribing',
		'summarizing'  => 'Summarizing',
		'tagging'      => 'Suggesting tags',
		'speaking'     => 'Making audio',
		'drafting'     => 'Making the draft',
		'done'         => 'Done',
		'failed'       => 'Failed',
	);
	$stalled = rtp_stalled_step( $state );
	echo esc_html( '' !== $stalled ? 'Stalled' : ( $labels[ $step ] ?? $step ) );

	if ( '' !== $stalled ) {
		echo '<br />' . esc_html( (string) ( $labels[ $stalled ] ?? '' ) ) . ' did not finish.';
		if ( current_user_can( 'edit_posts' ) && current_user_can( 'edit_post', $id ) ) {
			echo '<br /><a href="' . esc_url( rtp_action_url( 'rtp_retry', $id ) ) . '">Retry</a>';
		}
	}
	if ( 'failed' === $step ) {
		echo '<br />' . esc_html( (string) ( $labels[ $state['failed_step'] ?? '' ] ?? '' ) );
		if ( ! empty( $state['error'] ) ) {
			echo ': ' . esc_html( (string) $state['error'] );
		}
		if ( empty( $state['refused'] ) && current_user_can( 'edit_posts' ) && current_user_can( 'edit_post', $id ) ) {
			echo '<br /><a href="' . esc_url( rtp_action_url( 'rtp_retry', $id ) ) . '">Retry</a>';
		}
	}
	if ( 'done' === $step && ! empty( $state['draft_id'] ) && current_user_can( 'edit_post', (int) $state['draft_id'] ) ) {
		echo '<br /><a href="' . esc_url( get_edit_post_link( (int) $state['draft_id'] ) ) . '">Edit the draft</a>';
	}
}

/**
 * The shared guard for both admin-post actions. Returns the attachment id, or dies.
 * Order: nonce, edit_posts, edit_post for this attachment.
 */
function rtp_entry_guard( string $action ): int {
	$id = isset( $_REQUEST['attachment_id'] ) ? absint( wp_unslash( $_REQUEST['attachment_id'] ) ) : 0;
	check_admin_referer( $action . '_' . $id );
	if ( ! current_user_can( 'edit_posts' ) || ! $id || ! current_user_can( 'edit_post', $id ) ) {
		wp_die( esc_html( 'You do not have permission to do this.' ), '', array( 'response' => 403 ) );
	}
	return $id;
}

function rtp_redirect( string $notice ): void {
	wp_safe_redirect( add_query_arg( 'rtp_notice', $notice, admin_url( 'upload.php' ) ) );
	exit;
}

/**
 * What starting a recording comes to, as a notice key. A file that can't be sent is refused here, at
 * the click: no state is written and nothing is scheduled. Call only after rtp_entry_guard().
 */
function rtp_start_request( int $id, bool $available ): string {
	$refusal = rtp_refusal( $id );
	if ( '' !== $refusal ) {
		return $refusal;
	}
	if ( ! $available ) {
		return 'unavailable';
	}
	return rtp_start( $id, get_current_user_id() ) ? 'queued' : 'noaction';
}

/** admin-post: Create post from recording. */
function rtp_handle_start(): void {
	$id = rtp_entry_guard( 'rtp_start' );
	rtp_redirect( rtp_start_request( $id, aiex_site_available() ) );
}

/** admin-post: Retry a failed recording. */
function rtp_handle_retry(): void {
	$id = rtp_entry_guard( 'rtp_retry' );
	if ( ! aiex_site_available() ) {
		rtp_redirect( 'unavailable' );
	}
	rtp_redirect( rtp_retry( $id ) ? 'queued' : 'noaction' );
}
