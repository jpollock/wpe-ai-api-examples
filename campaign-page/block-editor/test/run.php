<?php
/**
 * Test runner for the campaign-page plugin. Plain PHP, no WordPress, no PHPUnit (ADR 0007).
 *
 * Defines tiny stand-ins for the few WordPress functions the tested code touches, loads the
 * shared file, runs every test/*.test.php and exits non-zero if any case fails.
 *
 * Run from anywhere: php campaign-page/block-editor/test/run.php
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

function sanitize_text_field( $s ) {
	$s = strip_tags( (string) $s );
	$s = preg_replace( '/[\r\n\t ]+/', ' ', $s );
	return trim( $s );
}

// Like core: strips tags, keeps line breaks, trims.
function sanitize_textarea_field( $s ) {
	$s = strip_tags( (string) $s );
	$s = preg_replace( '/[ \t]+/', ' ', $s );
	return trim( $s );
}

// A small stand-in for core's post filter: drops script and style elements and on* attributes.
function wp_kses_post( $s ) {
	$s = preg_replace( '#<(script|style)\b[^>]*>.*?</\1>#is', '', (string) $s );
	$s = preg_replace( '/\son[a-z]+\s*=\s*("[^"]*"|\'[^\']*\')/i', '', $s );
	return $s;
}

function esc_url( $s ) {
	return htmlspecialchars( (string) $s, ENT_QUOTES );
}

function esc_attr( $s ) {
	return htmlspecialchars( (string) $s, ENT_QUOTES );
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

// Post meta, in memory. Keyed by post id then meta key. Like core, update_post_meta() unslashes.
$GLOBALS['stub_meta'] = array();

function get_post_meta( $id, $key, $single = false ) {
	return $GLOBALS['stub_meta'][ $id ][ $key ] ?? '';
}

function update_post_meta( $id, $key, $value ) {
	$GLOBALS['stub_meta'][ $id ][ $key ] = wp_unslash( $value );
	return true;
}

// Options, in memory.
$GLOBALS['stub_options'] = array();

function get_option( $name, $default = false ) {
	return $GLOBALS['stub_options'][ $name ] ?? $default;
}

// Posts and attachments, in memory. Like core, wp_insert_post() and wp_update_post() unslash.
$GLOBALS['stub_db']   = array();
$GLOBALS['stub_next'] = 100;
$GLOBALS['stub_log']  = array(); // every insert and update, in order: array( kind, id, status )

function wp_insert_post( $data, $wp_error = false ) {
	$data = wp_unslash( $data );
	$id   = ++$GLOBALS['stub_next'];
	$row  = array_merge( array( 'post_status' => 'draft', 'post_type' => 'post', 'post_content' => '', 'post_title' => '', 'post_author' => 0 ), $data );

	$row['ID']                 = $id;
	$GLOBALS['stub_db'][ $id ] = $row;
	$GLOBALS['stub_log'][]     = array( 'insert', $id, $row['post_status'] );
	return $id;
}

function wp_update_post( $data, $wp_error = false ) {
	$data = wp_unslash( $data );
	$id   = (int) $data['ID'];
	if ( ! isset( $GLOBALS['stub_db'][ $id ] ) ) {
		return $wp_error ? new WP_Error( 'invalid_post', 'Invalid post ID.' ) : 0;
	}
	$GLOBALS['stub_db'][ $id ] = array_merge( $GLOBALS['stub_db'][ $id ], $data );
	$GLOBALS['stub_log'][]     = array( 'update', $id, $GLOBALS['stub_db'][ $id ]['post_status'] );
	return $id;
}

function get_post( $id ) {
	return isset( $GLOBALS['stub_db'][ $id ] ) ? (object) $GLOBALS['stub_db'][ $id ] : null;
}

function get_edit_post_link( $id, $context = 'display' ) {
	return 'https://site.example/wp-admin/post.php?post=' . (int) $id . '&action=edit';
}

// Media: files go to the temp dir. The name given is kept for assertions.
$GLOBALS['stub_uploads'] = array();

function wp_upload_bits( $name, $deprecated, $bytes ) {
	$GLOBALS['stub_uploads'][] = $name;
	$path                      = sys_get_temp_dir() . '/' . uniqid( 'cp', true ) . '-' . $name;
	file_put_contents( $path, $bytes );
	return array( 'file' => $path, 'url' => 'https://site.example/uploads/' . $name, 'type' => '', 'error' => false );
}

function wp_insert_attachment( $args, $file = false, $parent = 0, $wp_error = false ) {
	$args = wp_unslash( $args );
	$id   = ++$GLOBALS['stub_next'];

	$GLOBALS['stub_db'][ $id ] = array_merge( $args, array( 'ID' => $id, 'post_type' => 'attachment', 'post_parent' => $parent, 'file' => $file ) );
	return $id;
}

function wp_get_attachment_url( $id ) {
	return 'https://site.example/uploads/' . basename( (string) ( $GLOBALS['stub_db'][ $id ]['file'] ?? '' ) );
}

function wp_generate_attachment_metadata( $id, $file ) {
	return array( 'file' => basename( $file ) );
}

function wp_update_attachment_metadata( $id, $data ) {
	return true;
}

// Users and capabilities: a callable ( $cap, $id ) => bool that a test can replace.
$GLOBALS['stub_user'] = 7;
$GLOBALS['stub_can']  = static fn( $cap, $id ) => true;

function get_current_user_id() {
	return $GLOBALS['stub_user'];
}

function current_user_can( $cap, $id = null ) {
	return (bool) ( $GLOBALS['stub_can'] )( $cap, $id );
}

// ---- Code under test -----------------------------------------------------------------------

require dirname( __DIR__ ) . '/campaign-draft.php';

// ---- Tiny harness --------------------------------------------------------------------------

$GLOBALS['t_pass']   = 0;
$GLOBALS['t_fail']   = 0;
$GLOBALS['t_prefix'] = '';

/** Reset the stand-ins between cases. */
function t_reset(): void {
	$GLOBALS['stub_meta']    = array();
	$GLOBALS['stub_options'] = array();
	$GLOBALS['stub_db']      = array();
	$GLOBALS['stub_log']     = array();
	$GLOBALS['stub_uploads'] = array();
	$GLOBALS['stub_user']    = 7;
	$GLOBALS['stub_can']     = static fn( $cap, $id ) => true;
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

foreach ( glob( __DIR__ . '/*.test.php' ) as $file ) {
	$GLOBALS['t_prefix'] = basename( $file, '.test.php' ) . ': ';
	require $file;
}

echo "\n" . $GLOBALS['t_pass'] . ' passed, ' . $GLOBALS['t_fail'] . " failed\n";
exit( $GLOBALS['t_fail'] > 0 ? 1 : 0 );
