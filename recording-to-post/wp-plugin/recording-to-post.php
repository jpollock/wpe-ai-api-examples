<?php
/**
 * Plugin Name: Recording to Post
 * Description: Turns an audio attachment into a draft post with a summary, suggested tags, the transcript and a spoken version. Runs on WP Engine sites with AI turned on.
 * Version: 0.1.0
 * Requires at least: 6.9
 * Requires PHP: 8.1
 * License: MIT
 * Update URI: false
 * Text Domain: recording-to-post
 */

defined( 'ABSPATH' ) || exit;

const RTP_VERSION = '0.1.0';
const RTP_FILE    = __FILE__;

require_once __DIR__ . '/includes/wpengine-site.php';
require_once __DIR__ . '/includes/steps.php';
require_once __DIR__ . '/includes/chain.php';
require_once __DIR__ . '/includes/admin.php';

// The chain's step hook. Internal: it acts only on state an entry point already wrote.
add_action( RTP_HOOK, 'rtp_run_step' );

add_action( 'admin_notices', 'rtp_admin_notices' );
add_filter( 'media_row_actions', 'rtp_row_actions', 10, 2 );
add_filter( 'manage_media_columns', 'rtp_media_columns' );
add_action( 'manage_media_custom_column', 'rtp_media_column', 10, 2 );

// Logged-in users only. There is no nopriv action.
add_action( 'admin_post_rtp_start', 'rtp_handle_start' );
add_action( 'admin_post_rtp_retry', 'rtp_handle_retry' );
