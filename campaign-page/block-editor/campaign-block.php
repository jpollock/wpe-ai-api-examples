<?php
/**
 * Plugin Name: Campaign Page (block editor)
 * Description: A "Campaign brief" block. Describe a campaign in a few lines and get a draft page with a hero image, made by the WordPress AI Client. Runs on WP Engine sites with AI turned on.
 * Version: 0.1.0
 * Requires at least: 7.1
 * Requires PHP: 8.1
 * License: MIT
 * Update URI: false
 * Text Domain: campaign-page
 */

defined( 'ABSPATH' ) || exit;

const CAMPAIGN_PAGE_BLOCK_VERSION = '0.1.0';
const CAMPAIGN_PAGE_BLOCK_FILE    = __FILE__;

require_once __DIR__ . '/campaign-draft.php';

/**
 * The image fallback: aiex_site_post() when the alt-text or recording plugin is active, else none.
 * Evaluated when a request runs, so plugin load order does not matter.
 */
function campaign_page_block_fallback(): ?callable {
	return function_exists( 'aiex_site_post' ) ? 'aiex_site_post' : null;
}

/** Permission for both routes: the site-wide capability. The REST nonce is checked by core for cookie sign-in. */
function campaign_page_rest_can_edit(): bool {
	return current_user_can( 'edit_pages' );
}

/** POST campaign-page/v1/draft: make one draft page from the brief. */
function campaign_page_rest_draft( WP_REST_Request $request ) {
	if ( function_exists( 'set_time_limit' ) ) {
		set_time_limit( 120 );
	}
	$result = campaign_page_make_draft( (string) $request->get_param( 'brief' ), campaign_page_block_fallback() );
	if ( is_wp_error( $result ) ) {
		return new WP_Error( $result->get_error_code(), $result->get_error_message(), array( 'status' => 502 ) );
	}
	$out = array(
		'id'        => $result['id'],
		'edit_link' => (string) get_edit_post_link( $result['id'], 'raw' ),
	);
	if ( '' !== $result['notice'] ) {
		$out['notice'] = $result['notice'];
	}
	return rest_ensure_response( $out );
}

/** POST campaign-page/v1/approve: Send for approval. The page itself is checked inside. */
function campaign_page_rest_approve( WP_REST_Request $request ) {
	$id     = (int) $request->get_param( 'id' );
	$result = campaign_page_send_for_approval( $id );
	if ( is_wp_error( $result ) ) {
		return new WP_Error( $result->get_error_code(), $result->get_error_message(), array( 'status' => 403 ) );
	}
	return rest_ensure_response(
		array(
			'id'     => $id,
			'status' => 'pending',
		)
	);
}

function campaign_page_register_routes(): void {
	register_rest_route(
		'campaign-page/v1',
		'/draft',
		array(
			'methods'             => 'POST',
			'callback'            => 'campaign_page_rest_draft',
			'permission_callback' => 'campaign_page_rest_can_edit',
			'args'                => array(
				'brief' => array(
					'type'              => 'string',
					'required'          => true,
					'sanitize_callback' => 'campaign_page_clean_brief',
					'validate_callback' => 'campaign_page_valid_brief',
				),
			),
		)
	);
	register_rest_route(
		'campaign-page/v1',
		'/approve',
		array(
			'methods'             => 'POST',
			'callback'            => 'campaign_page_rest_approve',
			'permission_callback' => 'campaign_page_rest_can_edit',
			'args'                => array(
				'id' => array(
					'type'              => 'integer',
					'required'          => true,
					'sanitize_callback' => 'absint',
					'validate_callback' => 'campaign_page_valid_page_id',
				),
			),
		)
	);
}

function campaign_page_valid_page_id( $value ): bool {
	return is_numeric( $value ) && (int) $value > 0;
}

/** Register the script with its WordPress dependencies, then the block that names it. */
function campaign_page_register_block(): void {
	wp_register_script(
		'campaign-page-brief-block',
		plugins_url( 'block.js', __FILE__ ),
		array( 'wp-blocks', 'wp-element', 'wp-block-editor', 'wp-components', 'wp-api-fetch', 'wp-i18n' ),
		CAMPAIGN_PAGE_BLOCK_VERSION,
		true
	);
	register_block_type( __DIR__ . '/block.json' );
}

add_action( 'init', 'campaign_page_register_block' );
add_action( 'rest_api_init', 'campaign_page_register_routes' );
add_action( 'admin_init', 'campaign_page_register_settings' );
add_action( 'admin_menu', 'campaign_page_add_settings_page' );
add_action( 'admin_notices', 'campaign_page_admin_notices' );
