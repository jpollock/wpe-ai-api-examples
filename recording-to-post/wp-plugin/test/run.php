<?php
/**
 * Test runner for the recording-to-post plugin. Plain PHP, no WordPress, no PHPUnit (ADR 0007).
 *
 * Defines tiny stand-ins for the few WordPress functions the tested code touches, loads the
 * pure files, runs every test/*.test.php and exits non-zero if any case fails.
 *
 * Run from anywhere: php recording-to-post/wp-plugin/test/run.php
 */

define( 'ABSPATH', __DIR__ . '/' );

// ---- WordPress stand-ins -------------------------------------------------------------------

class WP_Error {
	private $code;
	private $message;
	public function __construct( $code = '', $message = '' ) {
		$this->code    = $code;
		$this->message = $message;
	}
	public function get_error_code() {
		return $this->code;
	}
	public function get_error_message() {
		return $this->message;
	}
}

function is_wp_error( $thing ) {
	return $thing instanceof WP_Error;
}

function wp_json_encode( $data ) {
	return json_encode( $data );
}

function esc_html( $s ) {
	return htmlspecialchars( (string) $s, ENT_QUOTES, 'UTF-8' );
}

// WordPress core's wp_strip_all_tags(), as in wp-includes/formatting.php.
function wp_strip_all_tags( $text, $remove_breaks = false ) {
	$text = preg_replace( '@<(script|style)[^>]*?>.*?</\\1>@si', '', (string) $text );
	$text = strip_tags( $text );
	if ( $remove_breaks ) {
		$text = preg_replace( '/[\r\n\t ]+/', ' ', $text );
	}
	return trim( $text );
}
function esc_url( $s ) {
	return htmlspecialchars( (string) $s, ENT_QUOTES, 'UTF-8' );
}

function wp_slash( $value ) {
	if ( is_array( $value ) ) {
		return array_map( 'wp_slash', $value );
	}
	return is_string( $value ) ? addslashes( $value ) : $value;
}

function wp_unslash( $value ) {
	if ( is_array( $value ) ) {
		return array_map( 'wp_unslash', $value );
	}
	return is_string( $value ) ? stripslashes( $value ) : $value;
}

// Post meta, in memory. Keyed by post id then meta key.
$GLOBALS['stub_meta'] = array();

function get_post_meta( $id, $key, $single = false ) {
	return $GLOBALS['stub_meta'][ $id ][ $key ] ?? '';
}

// Like core, update_post_meta() unslashes what it is given.
function update_post_meta( $id, $key, $value ) {
	$GLOBALS['stub_meta'][ $id ][ $key ] = wp_unslash( $value );
	return true;
}

// Posts: id => array( post_title, post_content, post_excerpt, post_status, post_author, post_parent, post_type ...).
$GLOBALS['stub_posts'] = array();
$GLOBALS['stub_next_id'] = 1000;

function get_attached_file( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['file'] ?? false;
}

function get_post_mime_type( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['mime'] ?? false;
}

function get_the_title( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['title'] ?? '';
}

// Like core, wp_insert_post() and wp_insert_attachment() unslash their data.
function wp_insert_post( $data, $wp_error = false ) {
	$id                           = ++$GLOBALS['stub_next_id'];
	$GLOBALS['stub_posts'][ $id ] = wp_unslash( $data ) + array( 'inserted' => true );
	return $id;
}

function wp_update_post( $data, $wp_error = false ) {
	$id = $data['ID'];
	$GLOBALS['stub_posts'][ $id ] = wp_unslash( $data ) + $GLOBALS['stub_posts'][ $id ];
	return $id;
}

function wp_insert_attachment( $data, $file = false, $parent = 0 ) {
	$id                           = ++$GLOBALS['stub_next_id'];
	$GLOBALS['stub_posts'][ $id ] = wp_unslash( $data ) + array( 'file' => $file, 'post_parent' => $parent, 'attachment' => true );
	return $id;
}

function wp_get_attachment_url( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['url'] ?? 'https://site.example/wp-content/uploads/' . basename( (string) ( $GLOBALS['stub_posts'][ $id ]['file'] ?? 'x' ) );
}

// Uploads: a call log, and a result a test can replace.
$GLOBALS['stub_uploads'] = array();

function wp_upload_bits( $name, $deprecated, $bits ) {
	$GLOBALS['stub_uploads'][] = array( 'name' => $name, 'bytes' => $bits );
	return array(
		'file'  => '/uploads/' . $name,
		'url'   => 'https://site.example/wp-content/uploads/' . $name,
		'type'  => 'audio/wav',
		'error' => false,
	);
}

// Terms: taxonomy => array of array( term_id, name ).
$GLOBALS['stub_terms']    = array();
$GLOBALS['stub_assigned'] = array();

function get_terms( $args ) {
	$out = array();
	foreach ( $GLOBALS['stub_terms'][ $args['taxonomy'] ] ?? array() as $row ) {
		$out[] = (object) array( 'term_id' => $row[0], 'name' => $row[1] );
	}
	return $out;
}

function get_term_by( $field, $value, $taxonomy ) {
	foreach ( $GLOBALS['stub_terms'][ $taxonomy ] ?? array() as $row ) {
		if ( 0 === strcasecmp( $row[1], (string) $value ) ) {
			return (object) array( 'term_id' => $row[0], 'name' => $row[1] );
		}
	}
	return false;
}

function wp_set_post_terms( $id, $terms, $taxonomy ) {
	$GLOBALS['stub_assigned'][ $id ][ $taxonomy ] = $terms;
	return $terms;
}

// WP-Cron: a log of scheduled events.
$GLOBALS['stub_cron'] = array();

function wp_schedule_single_event( $when, $hook, $args = array() ) {
	$GLOBALS['stub_cron'][] = array( 'hook' => $hook, 'args' => $args );
	return true;
}

// Capabilities: a callable ( $cap, $id ) => bool that a test can replace. Counts calls so a test
// can prove the cron path never asks.
$GLOBALS['stub_can']       = static fn( $cap, $id ) => true;
$GLOBALS['stub_can_calls'] = 0;

function current_user_can( $cap, $id = null ) {
	++$GLOBALS['stub_can_calls'];
	return (bool) ( $GLOBALS['stub_can'] )( $cap, $id );
}

function get_current_user_id() {
	return 7;
}

function esc_attr( $s ) {
	return htmlspecialchars( (string) $s, ENT_QUOTES, 'UTF-8' );
}

function admin_url( $path = '' ) {
	return 'https://site.example/wp-admin/' . $path;
}

function wp_nonce_url( $url, $action ) {
	return $url . '&_wpnonce=n';
}

function get_edit_post_link( $id ) {
	return 'https://site.example/wp-admin/post.php?post=' . (int) $id . '&action=edit';
}

// Attachment metadata: a call log. Under WP-Cron these live in files WordPress has not loaded.
$GLOBALS['stub_meta_calls'] = array();

function wp_read_audio_metadata( $file ) {
	return array();
}

function wp_generate_attachment_metadata( $id, $file ) {
	$GLOBALS['stub_meta_calls'][] = array( 'generate', $id, $file );
	return array( 'filesize' => 12, 'mime_type' => 'audio/wav', 'length' => 19 );
}

function wp_update_attachment_metadata( $id, $data ) {
	$GLOBALS['stub_meta_calls'][] = array( 'update', $id, $data );
	return true;
}

// Stored attachment metadata, by id. A test sets 'length' (seconds) to try the 15-minute cap.
$GLOBALS['stub_attachment_meta'] = array();

function wp_get_attachment_metadata( $id ) {
	return $GLOBALS['stub_attachment_meta'][ $id ] ?? false;
}

// The platform request helpers: a call log and a reply (given the URL), so the default step requests
// can be checked.
$GLOBALS['stub_http']       = array();
$GLOBALS['stub_http_reply'] = static fn() => array( 'status' => 200, 'body' => array() );

function wpe_auth_api_request( $url, $args = array() ) {
	$GLOBALS['stub_http'][] = array( $url, $args );
	return ( $GLOBALS['stub_http_reply'] )( $url );
}

function wpe_auth_api_request_raw( $url, $args = array() ) {
	$GLOBALS['stub_http'][] = array( $url, $args );
	return ( $GLOBALS['stub_http_reply'] )( $url );
}

// ---- Code under test -----------------------------------------------------------------------

$plugin = dirname( __DIR__ ) . '/includes/';
require $plugin . 'wpengine-site.php';
require $plugin . 'steps.php';
require $plugin . 'chain.php';
require $plugin . 'admin.php';

// ---- Tiny harness --------------------------------------------------------------------------

$GLOBALS['t_pass']   = 0;
$GLOBALS['t_fail']   = 0;
$GLOBALS['t_prefix'] = '';

/** Reset the stand-ins between cases. */
function t_reset(): void {
	$GLOBALS['stub_meta']      = array();
	$GLOBALS['stub_posts']     = array();
	$GLOBALS['stub_next_id']   = 1000;
	$GLOBALS['stub_uploads']   = array();
	$GLOBALS['stub_terms']     = array();
	$GLOBALS['stub_assigned']  = array();
	$GLOBALS['stub_cron']      = array();
	$GLOBALS['stub_meta_calls'] = array();
	$GLOBALS['stub_attachment_meta'] = array();
	$GLOBALS['stub_http']       = array();
	$GLOBALS['stub_can']       = static fn( $cap, $id ) => true;
	$GLOBALS['stub_can_calls'] = 0;
}

/** Run one case. A thrown exception or failed assertion counts as a failure. */
function t( string $name, callable $fn ): void {
	t_reset();
	try {
		$fn();
		++$GLOBALS['t_pass'];
		echo 'ok   ' . $GLOBALS['t_prefix'] . $name . "\n";
	} catch ( Throwable $e ) {
		++$GLOBALS['t_fail'];
		echo 'FAIL ' . $GLOBALS['t_prefix'] . $name . ' -- ' . $e->getMessage() . "\n";
	}
}

function t_same( $expected, $actual, string $what = '' ): void {
	if ( $expected !== $actual ) {
		throw new RuntimeException( ( $what ? $what . ': ' : '' ) . 'expected ' . var_export( $expected, true ) . ', got ' . var_export( $actual, true ) );
	}
}

function t_true( $actual, string $what = '' ): void {
	t_same( true, (bool) $actual, $what );
}

/** Write a temp file and return its path. The caller need not clean up: the OS temp dir does. */
function t_file( string $bytes, string $ext = 'mp3' ): string {
	$path = tempnam( sys_get_temp_dir(), 'rtp' ) . '.' . $ext;
	file_put_contents( $path, $bytes );
	return $path;
}

foreach ( glob( __DIR__ . '/*.test.php' ) as $file ) {
	$GLOBALS['t_prefix'] = basename( $file, '.test.php' ) . ': ';
	require $file;
}

echo "\n" . $GLOBALS['t_pass'] . ' passed, ' . $GLOBALS['t_fail'] . " failed\n";
exit( $GLOBALS['t_fail'] > 0 ? 1 : 0 );
