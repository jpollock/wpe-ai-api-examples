<?php
/**
 * Plugin Name: Campaign Page (wp-admin)
 * Description: Adds Pages, New campaign page. Describe a campaign in a few lines and get a draft page with a hero image, made by the WordPress AI Client. Runs on WP Engine sites with AI turned on.
 * Version: 0.1.0
 * Requires at least: 7.1
 * Requires PHP: 8.1
 * License: MIT
 * Update URI: false
 * Text Domain: campaign-page
 */

defined( 'ABSPATH' ) || exit;

const CAMPAIGN_PAGE_ADMIN_VERSION = '0.1.0';
const CAMPAIGN_PAGE_ADMIN_FILE    = __FILE__;

require_once __DIR__ . '/campaign-draft.php';

/**
 * The image fallback: aiex_site_post() when the alt-text or recording plugin is active, else none.
 * Evaluated when a request runs, so plugin load order does not matter.
 */
function campaign_page_admin_fallback(): ?callable {
	return function_exists( 'aiex_site_post' ) ? 'aiex_site_post' : null;
}

function campaign_page_admin_menu(): void {
	add_pages_page( 'New campaign page', 'New campaign page', 'edit_pages', 'campaign-page-new', 'campaign_page_render_form' );
}

/** The URL of the Pages > New campaign page screen, with optional result flags. */
function campaign_page_screen_url( array $args = array() ): string {
	return add_query_arg( array_merge( array( 'page' => 'campaign-page-new' ), $args ), admin_url( 'edit.php?post_type=page' ) );
}

/**
 * The screen: the form, and after a draft the link, any notice and Send for approval.
 *
 * Reading the result: ?cp_draft=<id> shows that draft's link when the user can edit it and this
 * plugin made it. ?cp_sent=<id> confirms the approval. ?cp_error=1 shows the stored message.
 */
function campaign_page_render_form(): void {
	if ( ! current_user_can( 'edit_pages' ) ) {
		wp_die( esc_html__( 'You do not have permission to make pages.', 'campaign-page' ), '', array( 'response' => 403 ) );
	}

	echo '<div class="wrap"><h1>New campaign page</h1>';

	$reason = campaign_page_unavailable_reason();
	if ( '' !== $reason ) {
		echo '<div class="notice notice-warning"><p>' . esc_html( $reason ) . '</p></div></div>';
		return;
	}

	$error_key = 'campaign_page_error_' . get_current_user_id();
	if ( isset( $_GET['cp_error'] ) ) {
		$message = get_transient( $error_key );
		delete_transient( $error_key );
		if ( is_string( $message ) && '' !== $message ) {
			echo '<div class="notice notice-error"><p>' . esc_html( $message ) . '</p></div>';
		}
	}

	$draft_id = isset( $_GET['cp_draft'] ) ? absint( wp_unslash( $_GET['cp_draft'] ) ) : 0;
	$sent_id  = isset( $_GET['cp_sent'] ) ? absint( wp_unslash( $_GET['cp_sent'] ) ) : 0;
	$shown_id = $sent_id ? $sent_id : $draft_id;
	if ( $shown_id && current_user_can( 'edit_post', $shown_id ) && '1' === (string) get_post_meta( $shown_id, CAMPAIGN_PAGE_MADE_META, true ) ) {
		$status = get_post_status( $shown_id );
		echo '<div class="notice notice-success"><p>';
		echo ( $sent_id ? 'Sent for approval. The page is now Pending Review. ' : 'The draft page is ready. Nothing is published. ' );
		echo '<a href="' . esc_url( get_edit_post_link( $shown_id, 'raw' ) ) . '">Open the page</a></p></div>';

		$notice = (string) get_post_meta( $shown_id, CAMPAIGN_PAGE_NOTICE_META, true );
		if ( '' !== $notice ) {
			echo '<div class="notice notice-warning"><p>' . esc_html( $notice ) . '</p></div>';
		}
		if ( 'draft' === $status ) {
			echo '<form method="post" action="' . esc_url( admin_url( 'admin-post.php' ) ) . '">';
			echo '<input type="hidden" name="action" value="campaign_page_approve" />';
			echo '<input type="hidden" name="page_id" value="' . (int) $shown_id . '" />';
			wp_nonce_field( 'campaign_page_approve_' . $shown_id, 'campaign_page_nonce' );
			submit_button( 'Send for approval', 'secondary', 'submit', false );
			echo '</form>';
		}
	}

	echo '<form method="post" action="' . esc_url( admin_url( 'admin-post.php' ) ) . '">';
	echo '<input type="hidden" name="action" value="campaign_page_make" />';
	wp_nonce_field( 'campaign_page_make', 'campaign_page_nonce' );
	echo '<table class="form-table" role="presentation"><tr><th scope="row"><label for="campaign-page-brief">What is the campaign about?</label></th><td>';
	echo '<textarea id="campaign-page-brief" name="brief" rows="5" class="large-text" maxlength="' . (int) CAMPAIGN_PAGE_MAX_BRIEF . '" required></textarea>';
	echo '<p class="description">A few lines is enough. Only this text is sent. It makes a draft page with a hero image. Making it takes up to half a minute.</p>';
	echo '</td></tr></table>';
	submit_button( 'Make a draft page' );
	echo '</form></div>';
}

/** admin-post: make the draft. Order of checks: nonce, edit_pages, then the brief. */
function campaign_page_handle_make(): void {
	check_admin_referer( 'campaign_page_make', 'campaign_page_nonce' );
	if ( ! current_user_can( 'edit_pages' ) ) {
		wp_die( esc_html__( 'You do not have permission to make pages.', 'campaign-page' ), '', array( 'response' => 403 ) );
	}

	$raw = isset( $_POST['brief'] ) ? wp_unslash( $_POST['brief'] ) : '';
	if ( ! campaign_page_valid_brief( $raw ) ) {
		set_transient( 'campaign_page_error_' . get_current_user_id(), 'Write a short brief first, up to ' . CAMPAIGN_PAGE_MAX_BRIEF . ' characters.', 60 );
		wp_safe_redirect( campaign_page_screen_url( array( 'cp_error' => 1 ) ) );
		exit;
	}

	if ( function_exists( 'set_time_limit' ) ) {
		set_time_limit( 120 );
	}
	$result = campaign_page_make_draft( campaign_page_clean_brief( $raw ), campaign_page_admin_fallback() );
	if ( is_wp_error( $result ) ) {
		set_transient( 'campaign_page_error_' . get_current_user_id(), 'The page could not be made: ' . campaign_page_reason( $result ), 60 );
		wp_safe_redirect( campaign_page_screen_url( array( 'cp_error' => 1 ) ) );
		exit;
	}
	wp_safe_redirect( campaign_page_screen_url( array( 'cp_draft' => $result['id'] ) ) );
	exit;
}

/** admin-post: Send for approval. Order of checks: nonce for that page, edit_pages, then edit_post inside. */
function campaign_page_handle_approve(): void {
	$id = isset( $_POST['page_id'] ) ? absint( wp_unslash( $_POST['page_id'] ) ) : 0;
	check_admin_referer( 'campaign_page_approve_' . $id, 'campaign_page_nonce' );
	if ( ! current_user_can( 'edit_pages' ) ) {
		wp_die( esc_html__( 'You do not have permission to change pages.', 'campaign-page' ), '', array( 'response' => 403 ) );
	}

	$result = campaign_page_send_for_approval( $id );
	if ( is_wp_error( $result ) ) {
		set_transient( 'campaign_page_error_' . get_current_user_id(), $result->get_error_message(), 60 );
		wp_safe_redirect( campaign_page_screen_url( array( 'cp_error' => 1 ) ) );
		exit;
	}
	wp_safe_redirect( campaign_page_screen_url( array( 'cp_sent' => $id ) ) );
	exit;
}

add_action( 'admin_menu', 'campaign_page_admin_menu' );
add_action( 'admin_init', 'campaign_page_register_settings' );
add_action( 'admin_menu', 'campaign_page_add_settings_page' );
add_action( 'admin_notices', 'campaign_page_admin_notices' );

// Logged-in users only. There is no nopriv action.
add_action( 'admin_post_campaign_page_make', 'campaign_page_handle_make' );
add_action( 'admin_post_campaign_page_approve', 'campaign_page_handle_approve' );
