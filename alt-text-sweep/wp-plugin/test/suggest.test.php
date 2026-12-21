<?php
// One image to one alt-text suggestion (suggest.php), and the shared site helper (wpengine-site.php).

// RF1: files that are never sent.
t( 'a missing file is skipped with its reason and no request is made', function () {
	$called = false;
	$res    = alt_text_sweep_suggest( '/no/such/file.jpg', 'image/jpeg', 'Title', function () use ( &$called ) {
		$called = true;
		return array();
	} );
	t_same( 'skipped', $res['status'] );
	t_same( 'file missing', $res['reason'] );
	t_same( false, $called, 'request made' );
} );

t( 'an SVG is skipped with its reason and no request is made', function () {
	$path   = t_file( '<svg></svg>', 'svg' );
	$called = false;
	$res    = alt_text_sweep_suggest( $path, 'image/svg+xml', 'Logo', function () use ( &$called ) {
		$called = true;
		return array();
	} );
	t_same( 'skipped', $res['status'] );
	t_same( 'SVG not supported', $res['reason'] );
	t_same( false, $called, 'request made' );
} );

t( 'a file over 20 MiB is skipped with its reason', function () {
	t_same( 'file over 20 MiB', alt_text_sweep_skip_reason( __FILE__, 'image/jpeg', 20 * 1024 * 1024 + 1 ) );
	t_same( null, alt_text_sweep_skip_reason( __FILE__, 'image/jpeg', 20 * 1024 * 1024 ), 'exactly 20 MiB is allowed' );
} );

// The request body.
t( 'the request body is base64 image, mime_type and context set to the title', function () {
	$bytes = "\xFF\xD8\xFFfake-jpeg-bytes";
	$path  = t_file( $bytes );
	$sent  = null;
	alt_text_sweep_suggest( $path, 'image/jpeg', 'Cedar porch at dusk', function ( array $body ) use ( &$sent ) {
		$sent = $body;
		return array( 'status' => 200, 'body' => array( 'alt_text' => 'A porch.', 'model' => 'm' ) );
	} );
	t_same( array( 'image', 'mime_type', 'context' ), array_keys( $sent ) );
	t_same( base64_encode( $bytes ), $sent['image'] );
	t_same( 'image/jpeg', $sent['mime_type'] );
	t_same( 'Cedar porch at dusk', $sent['context'] );
} );

// Responses.
t( 'a 200 response gives the alt text and the model', function () {
	$path = t_file( 'x' );
	$res  = alt_text_sweep_suggest( $path, 'image/png', 'T', fn() => array(
		'status' => 200,
		'body'   => array( 'alt_text' => ' A red barn. ', 'title' => 't', 'caption' => 'c', 'description' => 'd', 'model' => 'model-x' ),
	) );
	t_same( 'ok', $res['status'] );
	t_same( 'A red barn.', $res['text'] );
	t_same( 'model-x', $res['model'] );
} );

t( 'a non-200 response gives a named error', function () {
	$path = t_file( 'x' );
	$res  = alt_text_sweep_suggest( $path, 'image/png', 'T', fn() => array( 'status' => 429, 'body' => array( 'error' => 'slow down' ) ) );
	t_same( 'error', $res['status'] );
	t_same( 'alt_text_sweep_http_429', $res['code'] );
	t_true( str_contains( $res['message'], '429' ), 'message names the status' );
} );

t( 'a WP_Error from the request function becomes a named error', function () {
	$path = t_file( 'x' );
	$res  = alt_text_sweep_suggest( $path, 'image/png', 'T', fn() => new WP_Error( 'aiex_site_http_401', 'nope' ) );
	t_same( 'error', $res['status'] );
	t_same( 'aiex_site_http_401', $res['code'] );
	t_same( 'nope', $res['message'] );
} );

t( 'a 200 response with no alt text is an error', function () {
	$path = t_file( 'x' );
	$res  = alt_text_sweep_suggest( $path, 'image/png', 'T', fn() => array( 'status' => 200, 'body' => array( 'alt_text' => '  ' ) ) );
	t_same( 'error', $res['status'] );
	t_same( 'alt_text_sweep_empty', $res['code'] );
} );

// The shared helper (byte-identical in recording-to-post).
$GLOBALS['stub_http'] = array();
if ( ! function_exists( 'wpe_auth_api_request' ) ) {
	function wpe_auth_api_request( $url, $args = array() ) {
		$GLOBALS['stub_http'][] = array( $url, $args );
		return ( $GLOBALS['stub_http_reply'] )();
	}
	function wpe_auth_api_request_raw( $url, $args = array() ) {
		$GLOBALS['stub_http'][] = array( $url, $args );
		return ( $GLOBALS['stub_http_reply'] )();
	}
	function wpe_auth_is_connected() {
		return $GLOBALS['stub_connected'];
	}
}

t( 'aiex_site_post sends JSON to the API with an explicit timeout', function () {
	$GLOBALS['stub_http']       = array();
	$GLOBALS['stub_http_reply'] = fn() => array( 'status' => 200, 'body' => array( 'ok' => 1 ) );
	$res                        = aiex_site_post( '/v1/images/alt-text', array( 'a' => 1 ) );
	t_same( array( 'status' => 200, 'body' => array( 'ok' => 1 ) ), $res );
	[ $url, $args ] = $GLOBALS['stub_http'][0];
	t_same( 'https://api.ai.wpengine.com/v1/images/alt-text', $url );
	t_same( 'POST', $args['method'] );
	t_same( AIEX_SITE_TIMEOUT, $args['timeout'] );
	t_true( AIEX_SITE_TIMEOUT > 5, 'longer than the WordPress default' );
	t_same( '{"a":1}', $args['body'] );
} );

t( 'aiex_site_post and aiex_site_post_raw take an optional timeout, and default to AIEX_SITE_TIMEOUT', function () {
	$GLOBALS['stub_http']       = array();
	$GLOBALS['stub_http_reply'] = fn() => array( 'status' => 200, 'body' => array(), 'content_type' => 'audio/wav' );
	aiex_site_post( '/v1/x', array(), 55 );
	aiex_site_post_raw( '/v1/x', array(), 55 );
	aiex_site_post_raw( '/v1/x', array() );
	t_same( 55, $GLOBALS['stub_http'][0][1]['timeout'], 'JSON with a timeout' );
	t_same( 55, $GLOBALS['stub_http'][1][1]['timeout'], 'raw with a timeout' );
	t_same( AIEX_SITE_TIMEOUT, $GLOBALS['stub_http'][2][1]['timeout'], 'raw default' );
	t_same( 30, AIEX_SITE_TIMEOUT, 'the default is unchanged' );
} );

t( 'aiex_site_post turns a non-2xx answer into a WP_Error naming status and message', function () {
	$GLOBALS['stub_http_reply'] = fn() => array( 'status' => 403, 'body' => array( 'error' => array( 'message' => 'Forbidden here' ) ) );
	$res                        = aiex_site_post( '/v1/images/alt-text', array() );
	t_true( is_wp_error( $res ) );
	t_same( 'aiex_site_http_403', $res->get_error_code() );
	t_true( str_contains( $res->get_error_message(), '403' ) && str_contains( $res->get_error_message(), 'Forbidden here' ) );
} );

t( 'aiex_site_post_raw returns the raw body and content type, and names a JSON error', function () {
	$GLOBALS['stub_http_reply'] = fn() => array( 'status' => 200, 'body' => 'RIFFxxxx', 'content_type' => 'audio/wav' );
	t_same( array( 'status' => 200, 'body' => 'RIFFxxxx', 'content_type' => 'audio/wav' ), aiex_site_post_raw( '/v1/audio/speech', array() ) );
	$GLOBALS['stub_http_reply'] = fn() => array( 'status' => 500, 'body' => '{"message":"boom"}', 'content_type' => 'application/json' );
	$res                        = aiex_site_post_raw( '/v1/audio/speech', array() );
	t_same( 'aiex_site_http_500', $res->get_error_code() );
	t_true( str_contains( $res->get_error_message(), 'boom' ) );
} );

t( 'an error message never carries a bearer token', function () {
	$GLOBALS['stub_http_reply'] = fn() => array( 'status' => 401, 'body' => array( 'error' => 'bad Bearer abc.def.ghi token' ) );
	$res                        = aiex_site_post( '/v1/x', array() );
	t_true( ! str_contains( $res->get_error_message(), 'abc.def.ghi' ) );
} );

t( 'aiex_site_available needs the helpers and a connection', function () {
	$GLOBALS['stub_connected'] = true;
	t_same( true, aiex_site_available() );
	$GLOBALS['stub_connected'] = false;
	t_same( false, aiex_site_available() );
} );

t( 'a second load of wpengine-site.php declares nothing and does not fatal', function () {
	require dirname( __DIR__ ) . '/includes/wpengine-site.php';
	t_true( function_exists( 'aiex_site_post' ) );
} );
