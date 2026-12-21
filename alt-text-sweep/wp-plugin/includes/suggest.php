<?php
/**
 * One image to one alt-text suggestion. Pure: no WordPress calls except is_wp_error().
 *
 * The caller passes the request function, so tests need no network and no WordPress.
 */

defined( 'ABSPATH' ) || exit;

// Largest file we send. Anything bigger is skipped before a request is made.
const ALT_TEXT_SWEEP_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Why this file can't be sent, or null when it can.
 *
 * @param string   $path  File path.
 * @param string   $mime  MIME type WordPress holds for it.
 * @param int|null $bytes File size, when the caller already knows it.
 */
function alt_text_sweep_skip_reason( string $path, string $mime, ?int $bytes = null ): ?string {
	if ( 'image/svg+xml' === strtolower( $mime ) || 'svg' === strtolower( pathinfo( $path, PATHINFO_EXTENSION ) ) ) {
		return 'SVG not supported';
	}
	if ( null === $bytes ) {
		if ( ! is_file( $path ) || ! is_readable( $path ) ) {
			return 'file missing';
		}
		$bytes = (int) filesize( $path );
	}
	if ( $bytes > ALT_TEXT_SWEEP_MAX_BYTES ) {
		return 'file over 20 MiB';
	}
	return null;
}

/**
 * Request body for POST /v1/images/alt-text.
 *
 * @param string $bytes Raw file bytes.
 * @param string $mime  MIME type.
 * @param string $title Attachment title, sent as context.
 */
function alt_text_sweep_request_body( string $bytes, string $mime, string $title ): array {
	return array(
		'image'     => base64_encode( $bytes ),
		'mime_type' => $mime,
		'context'   => $title,
	);
}

/**
 * Ask for a suggestion for one file.
 *
 * @param string   $path    File path.
 * @param string   $mime    MIME type.
 * @param string   $title   Attachment title.
 * @param callable $request Takes the body array, returns array( status, body ) or WP_Error.
 * @return array One of:
 *   array( 'status' => 'ok', 'text' => string, 'model' => string )
 *   array( 'status' => 'skipped', 'reason' => string )
 *   array( 'status' => 'error', 'code' => string, 'message' => string )
 */
function alt_text_sweep_suggest( string $path, string $mime, string $title, callable $request ): array {
	$reason = alt_text_sweep_skip_reason( $path, $mime );
	if ( null !== $reason ) {
		return array( 'status' => 'skipped', 'reason' => $reason );
	}
	$bytes = file_get_contents( $path );
	if ( false === $bytes ) {
		return array( 'status' => 'skipped', 'reason' => 'file missing' );
	}

	$res = $request( alt_text_sweep_request_body( $bytes, $mime, $title ) );

	if ( is_wp_error( $res ) ) {
		return array( 'status' => 'error', 'code' => (string) $res->get_error_code(), 'message' => $res->get_error_message() );
	}
	$status = (int) ( $res['status'] ?? 0 );
	if ( 200 !== $status ) {
		return array( 'status' => 'error', 'code' => 'alt_text_sweep_http_' . $status, 'message' => 'Alt text request failed with HTTP ' . $status . '.' );
	}
	$text = is_array( $res['body'] ?? null ) ? trim( (string) ( $res['body']['alt_text'] ?? '' ) ) : '';
	if ( '' === $text ) {
		return array( 'status' => 'error', 'code' => 'alt_text_sweep_empty', 'message' => 'The API returned no alt text.' );
	}
	return array(
		'status' => 'ok',
		'text'   => $text,
		'model'  => (string) ( $res['body']['model'] ?? '' ),
	);
}
