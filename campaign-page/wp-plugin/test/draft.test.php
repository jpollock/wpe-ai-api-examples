<?php
// campaign-draft.php: prompt, parsing, the draft with its hero image, the fallback, and Send for approval.

const T_PNG  = "\x89PNG\r\n\x1a\n-pixels-";
const T_JPEG = "\xFF\xD8\xFF\xE0-pixels-";

$GLOBALS['t_text'] = "TITLE: Get out on the water\nBODY:\n<p>Twenty percent off every kayak.</p>\n<p>Ends April 30.</p>\nIMAGE: A bright kayak on a calm lake at sunrise";

/** AI Client stand-ins with a call log. $image is bytes, a WP_Error, or null for the default PNG. */
function t_ai( array &$log, $text = null, $image = null ): array {
	return array(
		'text'  => function ( string $prompt ) use ( &$log, $text ) {
			$log[] = array( 'text', $prompt );
			return $text ?? $GLOBALS['t_text'];
		},
		'image' => function ( string $prompt ) use ( &$log, $image ) {
			$log[] = array( 'image', $prompt );
			if ( is_wp_error( $image ) ) {
				return $image;
			}
			return array( 'bytes' => $image ?? T_PNG, 'mime' => 'image/png' );
		},
	);
}

/** A fallback request function: answers like aiex_site_post() for /v1/images/generations. */
function t_fallback( array &$log, $result = null ): callable {
	return function ( string $path, array $body ) use ( &$log, $result ) {
		$log[] = array( $path, $body );
		return $result ?? array( 'status' => 200, 'body' => array( 'data' => array( array( 'b64_json' => base64_encode( T_PNG ) ) ) ) );
	};
}

function t_attachment(): array {
	foreach ( $GLOBALS['stub_db'] as $row ) {
		if ( 'attachment' === $row['post_type'] ) {
			return $row;
		}
	}
	return array();
}

/** A page this plugin made, as a draft. */
function t_made_page( string $status = 'draft', bool $marked = true, string $type = 'page' ): int {
	$id = wp_insert_post( array( 'post_type' => $type, 'post_status' => $status, 'post_title' => 'T' ) );
	if ( $marked ) {
		update_post_meta( $id, CAMPAIGN_PAGE_MADE_META, '1' );
	}
	return $id;
}

// ---- prompt --------------------------------------------------------------------------------

t( 'the prompt carries the brief and the brand notes', function () {
	$p = campaign_page_build_prompt( 'Spring paddle sale, 20% off kayaks', 'Friendly, plain words. Never say cheap.' );
	t_true( false !== strpos( $p, 'Spring paddle sale, 20% off kayaks' ), 'brief' );
	t_true( false !== strpos( $p, 'Friendly, plain words. Never say cheap.' ), 'brand notes' );
	foreach ( array( 'TITLE:', 'BODY:', 'IMAGE:' ) as $part ) {
		t_true( false !== strpos( $p, $part ), $part );
	}
} );

t( 'with no brand notes the prompt leaves the notes section out', function () {
	$p = campaign_page_build_prompt( 'A brief', '' );
	t_true( false === stripos( $p, 'brand notes' ), 'no heading' );
} );

t( 'the brief and the notes are sanitised and capped in the prompt', function () {
	$p = campaign_page_build_prompt( '<b>Sale</b>' . str_repeat( 'Q', CAMPAIGN_PAGE_MAX_BRIEF + 500 ), '<i>Warm</i>' . str_repeat( 'Z', CAMPAIGN_PAGE_MAX_NOTES + 500 ) );
	t_true( false === strpos( $p, '<b>' ) && false === strpos( $p, '<i>' ), 'tags stripped' );
	t_true( substr_count( $p, 'Q' ) <= CAMPAIGN_PAGE_MAX_BRIEF, 'brief cap' );
	t_true( substr_count( $p, 'Z' ) <= CAMPAIGN_PAGE_MAX_NOTES, 'notes cap' );
} );

// ---- parsing -------------------------------------------------------------------------------

t( 'parse reads TITLE, BODY and IMAGE', function () {
	$r = campaign_page_parse( $GLOBALS['t_text'] );
	t_same( 'Get out on the water', $r['title'] );
	t_same( "<p>Twenty percent off every kayak.</p>\n<p>Ends April 30.</p>", $r['body_html'] );
	t_same( 'A bright kayak on a calm lake at sunrise', $r['image_prompt'] );
} );

t( 'parse gives a default image prompt when IMAGE is missing', function () {
	$r = campaign_page_parse( "TITLE: Spring sale\nBODY:\n<p>Hello</p>" );
	t_same( 'Spring sale', $r['title'] );
	t_true( false !== strpos( $r['image_prompt'], 'Spring sale' ), 'default prompt names the title' );
	t_true( '' !== $r['image_prompt'] );
} );

t( 'parse gives a default title when TITLE is missing', function () {
	$r = campaign_page_parse( "BODY:\n<p>Hello</p>\nIMAGE: a lake" );
	t_same( 'Campaign page', $r['title'] );
	t_same( '<p>Hello</p>', $r['body_html'] );
	t_same( 'a lake', $r['image_prompt'] );
} );

t( 'parse treats text with no markers as the body', function () {
	$r = campaign_page_parse( '<p>Just a paragraph.</p>' );
	t_same( '<p>Just a paragraph.</p>', $r['body_html'] );
	t_same( 'Campaign page', $r['title'] );
} );

t( 'parse of empty text does not fail', function () {
	$r = campaign_page_parse( '' );
	t_same( 'Campaign page', $r['title'] );
	t_same( '', $r['body_html'] );
	t_true( '' !== $r['image_prompt'] );
} );

t( 'parse accepts lower-case markers and markers after other text', function () {
	$r = campaign_page_parse( "Here you go.\ntitle: Low\nbody: <p>x</p>\nimage: y" );
	t_same( 'Low', $r['title'] );
	t_same( '<p>x</p>', $r['body_html'] );
	t_same( 'y', $r['image_prompt'] );
} );

t( 'body HTML goes through wp_kses_post and the title is plain text', function () {
	$r = campaign_page_parse( "TITLE: <b>Big</b> sale\nBODY:\n<p onclick=\"x()\">Hi</p><script>alert(1)</script>\nIMAGE: a lake" );
	t_same( 'Big sale', $r['title'] );
	t_true( false === strpos( $r['body_html'], 'script' ), 'script removed' );
	t_true( false === strpos( $r['body_html'], 'onclick' ), 'handler removed' );
	t_true( false !== strpos( $r['body_html'], '<p>Hi</p>' ), 'paragraph kept' );
} );

// ---- brief input ---------------------------------------------------------------------------

t( 'a brief must be a non-empty string within the cap', function () {
	t_true( campaign_page_valid_brief( 'Spring sale' ), 'ok' );
	t_true( campaign_page_valid_brief( str_repeat( 'a', CAMPAIGN_PAGE_MAX_BRIEF ) ), 'at the cap' );
	t_same( false, campaign_page_valid_brief( '' ), 'empty' );
	t_same( false, campaign_page_valid_brief( "  \n " ), 'blank' );
	t_same( false, campaign_page_valid_brief( str_repeat( 'a', CAMPAIGN_PAGE_MAX_BRIEF + 1 ) ), 'over the cap' );
	t_same( false, campaign_page_valid_brief( array( 'x' ) ), 'not a string' );
} );

t( 'the brief sanitiser strips tags and trims', function () {
	t_same( 'Sale ends soon', campaign_page_clean_brief( "  <b>Sale</b> ends soon \n" ) );
} );

// ---- the draft -----------------------------------------------------------------------------

t( 'the AI Client path makes one draft page with the image block first', function () {
	$log = array();
	$r   = campaign_page_make_draft( 'Spring paddle sale', null, t_ai( $log ) );
	t_true( is_array( $r ), 'result' );
	t_same( '', $r['notice'], 'no notice' );
	$page = get_post( $r['id'] );
	t_same( 'page', $page->post_type );
	t_same( 'draft', $page->post_status );
	t_same( 'Get out on the water', $page->post_title );
	t_same( 7, (int) $page->post_author, 'author' );
	$att = t_attachment();
	t_same( $r['id'], (int) $att['post_parent'], 'attachment parent' );
	t_same( 7, (int) $att['post_author'], 'attachment author' );
	t_same( 'image/png', $att['post_mime_type'] );
	t_true( 0 === strpos( $page->post_content, '<!-- wp:image' ), 'image block first' );
	t_true( false !== strpos( $page->post_content, 'wp-image-' . $att['ID'] ), 'block names the attachment' );
	$img = strpos( $page->post_content, '<!-- /wp:image -->' );
	$body = strpos( $page->post_content, '<p>Twenty percent' );
	t_true( false !== $img && false !== $body && $img < $body, 'body follows the image' );
	t_same( array( 'text', 'image' ), array_column( $log, 0 ), 'text, then image' );
	t_same( 'A bright kayak on a calm lake at sunrise', $log[1][1], 'image prompt comes from the IMAGE part' );
} );

t( 'the upload has a prefixed name and the extension from the image type', function () {
	$log = array();
	campaign_page_make_draft( 'A', null, t_ai( $log ) );
	t_same( 1, count( $GLOBALS['stub_uploads'] ) );
	t_true( 1 === preg_match( '/^campaign-page-[a-z0-9-]+\.png$/', $GLOBALS['stub_uploads'][0] ), $GLOBALS['stub_uploads'][0] );

	t_reset();
	$log = array();
	campaign_page_make_draft( 'A', null, t_ai( $log, null, T_JPEG ) );
	t_true( 1 === preg_match( '/\.jpg$/', $GLOBALS['stub_uploads'][0] ), 'jpeg: ' . $GLOBALS['stub_uploads'][0] );
} );

t( 'the AI title is not saved as alt text on the media item', function () {
	$log = array();
	campaign_page_make_draft( 'A', null, t_ai( $log ) );
	$att = t_attachment();
	t_same( '', get_post_meta( $att['ID'], '_wp_attachment_image_alt', true ), 'no alt meta' );
	t_same( array(), $GLOBALS['stub_meta'][ $att['ID'] ] ?? array(), 'no meta at all on the attachment' );
} );

t( 'the page is marked as made by this plugin', function () {
	$log = array();
	$r   = campaign_page_make_draft( 'A', null, t_ai( $log ) );
	t_same( '1', get_post_meta( $r['id'], CAMPAIGN_PAGE_MADE_META, true ) );
} );

t( 'brand notes from the option reach the text prompt', function () {
	$GLOBALS['stub_options']['campaign_page_brand_notes'] = 'Always warm. Never shout.';
	$log = array();
	campaign_page_make_draft( 'A brief', null, t_ai( $log ) );
	t_true( false !== strpos( $log[0][1], 'Always warm. Never shout.' ) );
	t_true( false !== strpos( $log[0][1], 'A brief' ) );
} );

t( 'backslashes in the generated text survive the insert', function () {
	$log = array();
	$r   = campaign_page_make_draft( 'A', null, t_ai( $log, "TITLE: A\\B\nBODY:\n<p>C:\\temp</p>\nIMAGE: x" ) );
	$page = get_post( $r['id'] );
	t_same( 'A\\B', $page->post_title );
	t_true( false !== strpos( $page->post_content, '<p>C:\\temp</p>' ), 'body' );
} );

t( 'the AI Client image fails, the fallback succeeds, and there is no notice', function () {
	$log = $fb = array();
	$r   = campaign_page_make_draft( 'A', t_fallback( $fb ), t_ai( $log, null, new WP_Error( 'x', 'no image model' ) ) );
	t_same( '', $r['notice'] );
	t_same( 1, count( $fb ), 'fallback called once' );
	t_same( '/v1/images/generations', $fb[0][0] );
	t_same( CAMPAIGN_PAGE_IMAGE_MODEL, $fb[0][1]['model'] );
	t_same( 'A bright kayak on a calm lake at sunrise', $fb[0][1]['prompt'] );
	t_true( 0 === strpos( get_post( $r['id'] )->post_content, '<!-- wp:image' ), 'image first' );
	t_same( 'draft', get_post( $r['id'] )->post_status );
} );

t( 'the fallback is not called when the AI Client image works', function () {
	$log = $fb = array();
	campaign_page_make_draft( 'A', t_fallback( $fb ), t_ai( $log ) );
	t_same( 0, count( $fb ) );
} );

t( 'both image routes fail: the draft is still made, with the notice', function () {
	$log = $fb = array();
	$r   = campaign_page_make_draft( 'A', t_fallback( $fb, new WP_Error( 'aiex_site_http_500', 'HTTP 500: boom' ) ), t_ai( $log, null, new WP_Error( 'x', 'no image model' ) ) );
	t_true( is_array( $r ), 'draft made' );
	t_true( 0 === strpos( $r['notice'], 'Hero image not generated: ' ), $r['notice'] );
	t_true( false !== strpos( $r['notice'], 'boom' ), 'names the reason' );
	$page = get_post( $r['id'] );
	t_same( 'draft', $page->post_status );
	t_true( false === strpos( $page->post_content, 'wp:image' ), 'no image block' );
	t_true( false !== strpos( $page->post_content, '<p>Twenty percent' ), 'body kept' );
	t_same( array(), t_attachment(), 'no attachment' );
} );

t( 'with no fallback an image failure still makes the draft, with the notice', function () {
	$log = array();
	$r   = campaign_page_make_draft( 'A', null, t_ai( $log, null, new WP_Error( 'x', 'no image model' ) ) );
	t_same( 'Hero image not generated: no image model', $r['notice'] );
	t_same( 'draft', get_post( $r['id'] )->post_status );
} );

t( 'a fallback answer without image data counts as a failure', function () {
	$log = $fb = array();
	$r   = campaign_page_make_draft( 'A', t_fallback( $fb, array( 'status' => 200, 'body' => array( 'data' => array() ) ) ), t_ai( $log, null, new WP_Error( 'x', 'e' ) ) );
	t_true( 0 === strpos( $r['notice'], 'Hero image not generated: ' ) );
	t_same( 'draft', get_post( $r['id'] )->post_status );
} );

t( 'image bytes that are not a supported image give the notice', function () {
	$log = array();
	$r   = campaign_page_make_draft( 'A', null, t_ai( $log, null, 'not an image' ) );
	t_true( 0 === strpos( $r['notice'], 'Hero image not generated: ' ), $r['notice'] );
	t_same( array(), t_attachment() );
} );

t( 'the notice is kept on the draft', function () {
	$log = array();
	$r   = campaign_page_make_draft( 'A', null, t_ai( $log, null, new WP_Error( 'x', 'no image model' ) ) );
	t_same( 'Hero image not generated: no image model', get_post_meta( $r['id'], CAMPAIGN_PAGE_NOTICE_META, true ) );
} );

t( 'a text failure makes no page and returns the error', function () {
	$log = array();
	$ai  = t_ai( $log );
	$ai['text'] = static fn( string $p ) => new WP_Error( 'x', 'text model down' );
	$r = campaign_page_make_draft( 'A', null, $ai );
	t_true( is_wp_error( $r ), 'error' );
	t_same( array(), $GLOBALS['stub_db'], 'nothing inserted' );
} );

t( 'an empty brief is refused before any AI call', function () {
	$log = array();
	$r   = campaign_page_make_draft( "  \n", null, t_ai( $log ) );
	t_true( is_wp_error( $r ) );
	t_same( array(), $log );
} );

t( 'nothing is ever published: every write is a draft', function () {
	$log = $fb = array();
	campaign_page_make_draft( 'A', t_fallback( $fb ), t_ai( $log, null, new WP_Error( 'x', 'e' ) ) );
	campaign_page_make_draft( 'B', null, t_ai( $log, "TITLE: T\nBODY:\n<p>b</p>\nIMAGE: i\npost_status: publish" ) );
	t_true( count( $GLOBALS['stub_log'] ) >= 2 );
	foreach ( $GLOBALS['stub_log'] as $entry ) {
		t_same( 'draft', $entry[2], $entry[0] . ' ' . $entry[1] );
	}
} );

t( 'without the AI Client the real callers return an error and do not fatal', function () {
	t_true( ! function_exists( 'wp_ai_client_prompt' ), 'the runner does not define it' );
	t_true( is_wp_error( campaign_page_ai_text( 'x' ) ), 'text' );
	t_true( is_wp_error( campaign_page_ai_image( 'x' ) ), 'image' );
	$r = campaign_page_make_draft( 'A' );
	t_true( is_wp_error( $r ), 'make_draft with defaults' );
} );

t( 'the model ids are constants, and the image id is the proven one', function () {
	t_same( 'google/gemini-3.1-flash-lite-image', CAMPAIGN_PAGE_IMAGE_MODEL );
	t_true( 1 === preg_match( '#^google/gemini-[0-9.]+-flash$#', CAMPAIGN_PAGE_TEXT_MODEL ), CAMPAIGN_PAGE_TEXT_MODEL );
} );

// ---- Send for approval ---------------------------------------------------------------------

t( 'Send for approval moves a draft this plugin made to pending, and does nothing else', function () {
	$id  = t_made_page();
	$before = $GLOBALS['stub_db'][ $id ];
	t_same( true, campaign_page_send_for_approval( $id ) );
	$after = $GLOBALS['stub_db'][ $id ];
	t_same( 'pending', $after['post_status'] );
	unset( $before['post_status'], $after['post_status'] );
	t_same( $before, $after, 'nothing else changed' );
} );

t( 'Send for approval refuses a page that is not a draft', function () {
	foreach ( array( 'pending', 'publish', 'private', 'trash' ) as $status ) {
		$id = t_made_page( $status );
		t_true( is_wp_error( campaign_page_send_for_approval( $id ) ), $status );
		t_same( $status, $GLOBALS['stub_db'][ $id ]['post_status'], $status . ' unchanged' );
	}
} );

t( 'Send for approval refuses a page this plugin did not make', function () {
	$id = t_made_page( 'draft', false );
	t_true( is_wp_error( campaign_page_send_for_approval( $id ) ) );
	t_same( 'draft', $GLOBALS['stub_db'][ $id ]['post_status'] );
} );

t( 'Send for approval refuses a post that is not a page, and a missing page', function () {
	$id = t_made_page( 'draft', true, 'post' );
	t_true( is_wp_error( campaign_page_send_for_approval( $id ) ), 'a post' );
	t_true( is_wp_error( campaign_page_send_for_approval( 99999 ) ), 'missing' );
} );

t( 'Send for approval checks edit_post on that page', function () {
	$id = t_made_page();
	$GLOBALS['stub_can'] = static fn( $cap, $pid ) => 'edit_post' !== $cap || $pid !== $id;
	t_true( is_wp_error( campaign_page_send_for_approval( $id ) ) );
	t_same( 'draft', $GLOBALS['stub_db'][ $id ]['post_status'] );
} );

// ---- shared file ---------------------------------------------------------------------------

t( 'loading campaign-draft.php a second time does not fatal or redefine anything', function () {
	$file = dirname( __DIR__ ) . '/campaign-draft.php';
	$before = get_defined_functions()['user'];
	$r1 = include $file;
	$r2 = include $file;
	t_same( null, $r1, 'the early return, not a full load' );
	t_same( null, $r2, 'again' );
	t_same( $before, get_defined_functions()['user'], 'no new functions' );
	t_true( function_exists( 'campaign_page_make_draft' ) );
} );

t( 'a second copy loads in a fresh process after the first, with no fatal', function () {
	$file = dirname( __DIR__ ) . '/campaign-draft.php';
	$code = 'define("ABSPATH","/"); require ' . var_export( $file, true ) . '; require ' . var_export( $file, true ) . '; echo "loaded";';
	$out  = array();
	exec( escapeshellarg( PHP_BINARY ) . ' -r ' . escapeshellarg( $code ) . ' 2>&1', $out, $status );
	t_same( 0, $status, implode( "\n", $out ) );
	t_same( 'loaded', implode( '', $out ) );
} );
