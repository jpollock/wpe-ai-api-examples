<?php
/**
 * Plugin Name: Alt Text Sweep
 * Description: Suggests alt text for images that have none and lets a person approve each suggestion in wp-admin, under Media, Accessibility. Runs on WP Engine sites with AI turned on.
 * Version: 0.1.0
 * Requires at least: 6.9
 * Requires PHP: 8.1
 * License: MIT
 * Update URI: false
 * Text Domain: alt-text-sweep
 */

defined( 'ABSPATH' ) || exit;

const ALT_TEXT_SWEEP_VERSION = '0.1.0';
const ALT_TEXT_SWEEP_FILE    = __FILE__;

require_once __DIR__ . '/includes/wpengine-site.php';
require_once __DIR__ . '/includes/suggest.php';
require_once __DIR__ . '/includes/queue.php';
require_once __DIR__ . '/includes/abilities.php';
require_once __DIR__ . '/includes/admin-page.php';

add_action( 'wp_abilities_api_categories_init', 'alt_text_sweep_register_ability_category' );
add_action( 'wp_abilities_api_init', 'alt_text_sweep_register_abilities' );

add_action( 'admin_menu', 'alt_text_sweep_admin_menu' );
add_action( 'admin_notices', 'alt_text_sweep_admin_notices' );
add_action( 'admin_enqueue_scripts', 'alt_text_sweep_enqueue' );

// Logged-in users only. There is no nopriv action.
add_action( 'wp_ajax_alt_text_sweep_suggest', 'alt_text_sweep_ajax_suggest' );
add_action( 'wp_ajax_alt_text_sweep_approve', 'alt_text_sweep_ajax_approve' );
add_action( 'wp_ajax_alt_text_sweep_skip', 'alt_text_sweep_ajax_skip' );
add_action( 'wp_ajax_alt_text_sweep_approve_all', 'alt_text_sweep_ajax_approve_all' );
