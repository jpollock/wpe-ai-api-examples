<?php
/**
 * Request helper for the WP Engine AI API, using the site's own WordPress connection.
 *
 * Wraps the platform's request helpers, which send the site's credential. This file never reads,
 * stores or prints a credential.
 *
 * This file is byte-identical in alt-text-sweep and recording-to-post (ADR 0007). Both plugins can
 * be active at once: whichever loads first declares the helpers, and the second copy returns here.
 *
 * - aiex_site_post( $path, $body )     JSON in, JSON out: array( status, body ) or WP_Error.
 * - aiex_site_post_raw( $path, $body ) JSON in, raw bytes out: array( status, body, content_type ) or WP_Error.
 * - aiex_site_available()              true when the platform helpers exist and the site is connected.
 */

defined( 'ABSPATH' ) || exit;

// A second copy of this file declares nothing. The declarations sit inside the block below because
// PHP binds top-level functions when a file is compiled, before this return could run.
if ( function_exists( 'aiex_site_post' ) ) {
	return;
}

if ( ! function_exists( 'aiex_site_post' ) ) {

	// Where requests go.
	define( 'AIEX_SITE_API_BASE', 'https://api.ai.wpengine.com' );

	// Seconds to wait for one request, unless the caller passes its own. WordPress's default is 5,
	// and one live alt-text call took 5.5.
	define( 'AIEX_SITE_TIMEOUT', 30 );

	/**
	 * Say whether the platform helpers are present and the site is connected.
	 */
	function aiex_site_available(): bool {
		return function_exists( 'wpe_auth_api_request' )
			&& function_exists( 'wpe_auth_api_request_raw' )
			&& function_exists( 'wpe_auth_is_connected' )
			&& (bool) wpe_auth_is_connected();
	}

	/**
	 * POST a JSON body and decode the JSON answer.
	 *
	 * @param string $path    API path such as /v1/images/alt-text.
	 * @param array  $body    Request body.
	 * @param int    $timeout Seconds to wait for the answer.
	 * @return array|WP_Error array( 'status' => int, 'body' => decoded JSON ) or an error naming status and message.
	 */
	function aiex_site_post( string $path, array $body, int $timeout = AIEX_SITE_TIMEOUT ) {
		if ( ! function_exists( 'wpe_auth_api_request' ) ) {
			return new WP_Error( 'aiex_site_missing', 'The WP Engine request helper is not available on this site.' );
		}
		// WP Engine AI: the request leaves here (this site's WP Engine connection).
		return aiex_site_finish( wpe_auth_api_request( aiex_site_url( $path ), aiex_site_args( $body, $timeout ) ), false );
	}

	/**
	 * POST a JSON body and return the raw answer, for binary responses such as audio.
	 *
	 * @param string $path    API path such as /v1/audio/speech.
	 * @param array  $body    Request body.
	 * @param int    $timeout Seconds to wait for the answer.
	 * @return array|WP_Error array( 'status' => int, 'body' => string, 'content_type' => string ) or an error.
	 */
	function aiex_site_post_raw( string $path, array $body, int $timeout = AIEX_SITE_TIMEOUT ) {
		if ( ! function_exists( 'wpe_auth_api_request_raw' ) ) {
			return new WP_Error( 'aiex_site_missing', 'The WP Engine request helper is not available on this site.' );
		}
		// WP Engine AI: the request leaves here (this site's WP Engine connection).
		return aiex_site_finish( wpe_auth_api_request_raw( aiex_site_url( $path ), aiex_site_args( $body, $timeout ) ), true );
	}

	/** Full URL for an API path. */
	function aiex_site_url( string $path ): string {
		return rtrim( AIEX_SITE_API_BASE, '/' ) . '/' . ltrim( $path, '/' );
	}

	/** Request arguments, with the timeout set explicitly. */
	function aiex_site_args( array $body, int $timeout = AIEX_SITE_TIMEOUT ): array {
		return array(
			'method'  => 'POST',
			'timeout' => $timeout,
			'headers' => array( 'Content-Type' => 'application/json' ),
			'body'    => wp_json_encode( $body ),
		);
	}

	/**
	 * Turn a platform helper answer into the documented shape, or a WP_Error for a non-2xx answer.
	 *
	 * @param mixed $res The platform helper's return value.
	 * @param bool  $raw Whether the body is a raw string.
	 * @return array|WP_Error
	 */
	function aiex_site_finish( $res, bool $raw ) {
		if ( is_wp_error( $res ) ) {
			return new WP_Error( $res->get_error_code(), aiex_site_clean( $res->get_error_message() ) );
		}
		$status = (int) ( $res['status'] ?? 0 );
		if ( $status < 200 || $status > 299 ) {
			$detail = aiex_site_message( $res['body'] ?? null );
			return new WP_Error(
				'aiex_site_http_' . $status,
				'WP Engine AI API returned HTTP ' . $status . ( '' !== $detail ? ': ' . $detail : '' )
			);
		}
		$out = array(
			'status' => $status,
			'body'   => $res['body'] ?? ( $raw ? '' : array() ),
		);
		if ( $raw ) {
			$out['content_type'] = (string) ( $res['content_type'] ?? '' );
		}
		return $out;
	}

	/** The API's message from an error body (array or JSON string), cleaned and shortened. */
	function aiex_site_message( $body ): string {
		if ( is_string( $body ) ) {
			$decoded = json_decode( $body, true );
			$body    = is_array( $decoded ) ? $decoded : $body;
		}
		if ( is_array( $body ) ) {
			$error = $body['error'] ?? null;
			if ( is_array( $error ) ) {
				$error = $error['message'] ?? null;
			}
			foreach ( array( $error, $body['message'] ?? null, $body['detail'] ?? null ) as $candidate ) {
				if ( is_string( $candidate ) && '' !== trim( $candidate ) ) {
					return aiex_site_clean( $candidate );
				}
			}
			return '';
		}
		return is_string( $body ) ? aiex_site_clean( $body ) : '';
	}

	/** Strip anything shaped like a bearer token or JWT, and cut long text. */
	function aiex_site_clean( string $text ): string {
		$text = preg_replace( '/Bearer\s+\S+/i', 'Bearer [removed]', $text );
		$text = preg_replace( '/eyJ[\w-]+\.[\w-]+\.[\w-]+/', '[removed]', $text );
		$text = trim( preg_replace( '/\s+/', ' ', (string) $text ) );
		return strlen( $text ) > 200 ? substr( $text, 0, 200 ) . '...' : $text;
	}
}
