<?php
/**
 * Test runner for the alt-text-sweep plugin. Plain PHP, no WordPress, no PHPUnit (ADR 0007).
 *
 * Defines tiny stand-ins for the few WordPress functions the tested code touches, loads the
 * pure files, runs every test/*.test.php and exits non-zero if any case fails.
 *
 * Run from anywhere: php alt-text-sweep/wp-plugin/test/run.php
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

function sanitize_text_field( $s ) {
	$s = strip_tags( (string) $s );
	$s = preg_replace( '/[\r\n\t ]+/', ' ', $s );
	return trim( $s );
}

// Post meta, in memory. Keyed by post id then meta key.
$GLOBALS['stub_meta'] = array();

function get_post_meta( $id, $key, $single = false ) {
	return $GLOBALS['stub_meta'][ $id ][ $key ] ?? '';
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

// Like core, update_post_meta() unslashes what it is given.
function update_post_meta( $id, $key, $value ) {
	$GLOBALS['stub_meta'][ $id ][ $key ] = wp_unslash( $value );
	return true;
}

function delete_post_meta( $id, $key ) {
	if ( ! isset( $GLOBALS['stub_meta'][ $id ][ $key ] ) ) {
		return false;
	}
	unset( $GLOBALS['stub_meta'][ $id ][ $key ] );
	return true;
}

// Posts: id => array( file, mime, title ).
$GLOBALS['stub_posts'] = array();

function get_attached_file( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['file'] ?? false;
}

function get_post_mime_type( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['mime'] ?? false;
}

function get_the_title( $id ) {
	return $GLOBALS['stub_posts'][ $id ]['title'] ?? '';
}

// Capabilities: a callable ( $cap, $id ) => bool that a test can replace.
$GLOBALS['stub_can'] = static fn( $cap, $id ) => true;

function current_user_can( $cap, $id = null ) {
	return (bool) ( $GLOBALS['stub_can'] )( $cap, $id );
}

// WP_Query over $GLOBALS['stub_images'] (a list of ids), reading the stubbed post meta. It understands
// the meta_query shapes the plugin builds (key with EXISTS, NOT EXISTS or =, and nested relations) and meta_key.
$GLOBALS['stub_images'] = array();

class WP_Query {
	public $posts       = array();
	public $found_posts = 0;

	public function __construct( $args = array() ) {
		$hits = array();
		foreach ( $GLOBALS['stub_images'] as $id ) {
			$ok = true;
			if ( isset( $args['meta_key'] ) ) {
				$ok = isset( $GLOBALS['stub_meta'][ $id ][ $args['meta_key'] ] );
			}
			if ( $ok && isset( $args['meta_query'] ) ) {
				$ok = self::matches( $args['meta_query'], $id );
			}
			if ( $ok ) {
				$hits[] = $id;
			}
		}
		$this->found_posts = count( $hits );
		$this->posts       = array_slice( $hits, 0, (int) ( $args['posts_per_page'] ?? 10 ) );
	}

	private static function matches( array $q, int $id ): bool {
		if ( isset( $q['key'] ) ) {
			$has = isset( $GLOBALS['stub_meta'][ $id ][ $q['key'] ] );
			if ( 'NOT EXISTS' === $q['compare'] ) {
				return ! $has;
			}
			if ( 'EXISTS' === $q['compare'] ) {
				return $has;
			}
			return $has && (string) $GLOBALS['stub_meta'][ $id ][ $q['key'] ] === (string) $q['value'];
		}
		$or = 'OR' === ( $q['relation'] ?? 'AND' );
		foreach ( $q as $k => $clause ) {
			if ( 'relation' === $k ) {
				continue;
			}
			$m = self::matches( $clause, $id );
			if ( $or && $m ) {
				return true;
			}
			if ( ! $or && ! $m ) {
				return false;
			}
		}
		return ! $or;
	}
}

function get_current_user_id() {
	return 1;
}

// ---- Code under test -----------------------------------------------------------------------

$plugin = dirname( __DIR__ ) . '/includes/';
require $plugin . 'wpengine-site.php';
require $plugin . 'suggest.php';
require $plugin . 'queue.php';
require $plugin . 'abilities.php';
require $plugin . 'admin-page.php';

// ---- Tiny harness --------------------------------------------------------------------------

$GLOBALS['t_pass']   = 0;
$GLOBALS['t_fail']   = 0;
$GLOBALS['t_prefix'] = '';

/** Reset the stand-ins between cases. */
function t_reset(): void {
	$GLOBALS['stub_meta']  = array();
	$GLOBALS['stub_posts'] = array();
	$GLOBALS['stub_images'] = array();
	$GLOBALS['stub_can']   = static fn( $cap, $id ) => true;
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
function t_file( string $bytes, string $ext = 'jpg' ): string {
	$path = tempnam( sys_get_temp_dir(), 'ats' ) . '.' . $ext;
	file_put_contents( $path, $bytes );
	return $path;
}

foreach ( glob( __DIR__ . '/*.test.php' ) as $file ) {
	$GLOBALS['t_prefix'] = basename( $file, '.test.php' ) . ': ';
	require $file;
}

echo "\n" . $GLOBALS['t_pass'] . ' passed, ' . $GLOBALS['t_fail'] . " failed\n";
exit( $GLOBALS['t_fail'] > 0 ? 1 : 0 );
