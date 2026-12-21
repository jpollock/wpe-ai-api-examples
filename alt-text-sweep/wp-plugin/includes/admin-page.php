<?php
/**
 * Media > Accessibility: the missing count, Make suggestions, and the review queue.
 *
 * Browser-facing entry points here: the page itself and four admin-ajax actions. The page changes
 * nothing; it issues the nonce that each action then checks. Every action checks, in this order:
 * the nonce (check_ajax_referer), upload_files, and edit_post for each attachment it touches.
 */

defined( 'ABSPATH' ) || exit;

const ALT_TEXT_SWEEP_NONCE_ACTION = 'alt_text_sweep';

// Most rows one Approve all request will take.
const ALT_TEXT_SWEEP_APPROVE_ALL_MAX = 50;

/** What the page needs and lacks, or an empty string when it can run. */
function alt_text_sweep_unavailable_reason(): string {
	if ( aiex_site_available() ) {
		return '';
	}
	$missing = array();
	foreach ( array( 'wpe_auth_api_request', 'wpe_auth_api_request_raw', 'wpe_auth_is_connected' ) as $fn ) {
		if ( ! function_exists( $fn ) ) {
			$missing[] = $fn . '()';
		}
	}
	if ( $missing ) {
		return 'This plugin runs on WP Engine sites with AI turned on. Missing on this site: ' . implode( ', ', $missing ) . '.';
	}
	return 'This site is not connected to WP Engine AI, so suggestions can not be made.';
}

function alt_text_sweep_admin_menu(): void {
	add_submenu_page(
		'upload.php',
		'Accessibility',
		'Accessibility',
		'upload_files',
		'alt-text-sweep',
		'alt_text_sweep_render_page'
	);
}

/** Notice on the Plugins screen when the platform helper is missing. */
function alt_text_sweep_admin_notices(): void {
	$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	if ( ! $screen || 'plugins' !== $screen->id || ! current_user_can( 'upload_files' ) ) {
		return;
	}
	$reason = alt_text_sweep_unavailable_reason();
	if ( '' !== $reason ) {
		echo '<div class="notice notice-warning"><p><strong>Alt Text Sweep:</strong> ' . esc_html( $reason ) . '</p></div>';
	}
}

/** Load review.js on the Accessibility screen only. */
function alt_text_sweep_enqueue( string $hook ): void {
	if ( 'media_page_alt-text-sweep' !== $hook || ! current_user_can( 'upload_files' ) ) {
		return;
	}
	wp_enqueue_script( 'alt-text-sweep-review', plugins_url( 'assets/review.js', ALT_TEXT_SWEEP_FILE ), array(), ALT_TEXT_SWEEP_VERSION, true );
	wp_localize_script(
		'alt-text-sweep-review',
		'altTextSweep',
		array(
			'ajaxUrl' => admin_url( 'admin-ajax.php' ),
			'nonce'   => wp_create_nonce( ALT_TEXT_SWEEP_NONCE_ACTION ),
		)
	);
}

/** One pending row as plain data, or null when it is gone or the user can't edit it. */
function alt_text_sweep_row_data( int $id ): ?array {
	$pending = alt_text_sweep_get_pending( $id );
	if ( null === $pending || ! current_user_can( 'edit_post', $id ) ) {
		return null;
	}
	return array(
		'id'    => $id,
		'title' => get_the_title( $id ),
		'thumb' => (string) wp_get_attachment_image_url( $id, 'thumbnail' ),
		'text'  => (string) $pending['text'],
		'model' => (string) ( $pending['model'] ?? '' ),
	);
}

/** wp-admin's .button { display: inline-block } beats the browser's [hidden] rule, so the plugin screen restores it. */
function alt_text_sweep_hidden_css(): string {
	return '.alt-text-sweep-wrap [hidden]{display:none !important}';
}

function alt_text_sweep_render_row( array $row ): void {
	?>
	<tr data-id="<?php echo esc_attr( (string) $row['id'] ); ?>">
		<td class="alt-text-sweep-thumb"><?php if ( '' !== $row['thumb'] ) : ?><img src="<?php echo esc_url( $row['thumb'] ); ?>" alt="" width="60" height="60" /><?php endif; ?></td>
		<td><?php echo esc_html( $row['title'] ); ?></td>
		<td><input type="text" class="large-text alt-text-sweep-text" value="<?php echo esc_attr( $row['text'] ); ?>" aria-label="<?php echo esc_attr( 'Alt text for ' . $row['title'] ); ?>" /></td>
		<td class="alt-text-sweep-actions">
			<button type="button" class="button button-primary" data-action="accept">Accept</button>
			<button type="button" class="button" data-action="skip">Skip</button>
		</td>
	</tr>
	<?php
}

function alt_text_sweep_render_page(): void {
	if ( ! current_user_can( 'upload_files' ) ) {
		wp_die( esc_html( 'You do not have permission to use this page.' ), '', array( 'response' => 403 ) );
	}
	$reason  = alt_text_sweep_unavailable_reason();
	$missing = alt_text_sweep_count_missing();
	$rows    = array_filter( array_map( 'alt_text_sweep_row_data', alt_text_sweep_pending_ids() ) );
	?>
	<style><?php echo esc_html( alt_text_sweep_hidden_css() ); ?></style>
	<div class="wrap alt-text-sweep-wrap">
		<h1>Accessibility</h1>

		<?php if ( '' !== $reason ) : ?>
			<div class="notice notice-warning inline"><p><?php echo esc_html( $reason ); ?></p></div>
		<?php endif; ?>

		<p>
			<strong id="alt-text-sweep-missing"><?php echo esc_html( (string) $missing ); ?></strong>
			images have no alt text. Suggestions are held here until you accept them. Nothing is saved as alt text until you do.
		</p>

		<?php if ( '' === $reason ) : ?>
			<p>
				<button type="button" class="button button-primary" id="alt-text-sweep-make">Make suggestions</button>
				<button type="button" class="button" id="alt-text-sweep-stop" hidden>Stop</button>
			</p>
		<?php endif; ?>
		<p id="alt-text-sweep-status" role="status" aria-live="polite"></p>

		<h2>Review queue</h2>
		<p id="alt-text-sweep-empty" <?php echo $rows ? 'hidden' : ''; ?>>No suggestions waiting for review.</p>
		<table class="wp-list-table widefat striped" id="alt-text-sweep-table" <?php echo $rows ? '' : 'hidden'; ?>>
			<thead>
				<tr>
					<th scope="col">Image</th>
					<th scope="col">Title</th>
					<th scope="col">Suggested alt text (edit before accepting)</th>
					<th scope="col">Actions</th>
				</tr>
			</thead>
			<tbody>
				<?php foreach ( $rows as $row ) : ?>
					<?php alt_text_sweep_render_row( $row ); ?>
				<?php endforeach; ?>
			</tbody>
		</table>
		<p><button type="button" class="button" id="alt-text-sweep-approve-all" <?php echo $rows ? '' : 'hidden'; ?>>Approve all</button></p>
	</div>
	<?php
}

// ---- admin-ajax actions ----------------------------------------------------------------------

/** Nonce, then the site-wide capability. Ends the request on failure. Per-attachment checks follow in the core functions. */
function alt_text_sweep_ajax_guard(): void {
	check_ajax_referer( ALT_TEXT_SWEEP_NONCE_ACTION, 'nonce' );
	if ( ! current_user_can( 'upload_files' ) ) {
		wp_send_json_error( array( 'message' => 'You do not have permission to do this.' ), 403 );
	}
}

/** Make up to 5 suggestions. */
function alt_text_sweep_ajax_suggest(): void {
	alt_text_sweep_ajax_guard();
	if ( ! aiex_site_available() ) {
		wp_send_json_error( array( 'message' => alt_text_sweep_unavailable_reason() ) );
	}
	$res   = alt_text_sweep_make_batch(
		alt_text_sweep_candidate_ids(),
		ALT_TEXT_SWEEP_BATCH_MAX,
		false,
		'alt_text_sweep_live_request',
		static function (): float {
			return microtime( true );
		}
	);
	$items = array_values( array_filter( array_map( 'alt_text_sweep_row_data', $res['queued_ids'] ) ) );
	wp_send_json_success(
		array(
			'queued'    => $res['queued'],
			'skipped'   => $res['skipped'],
			'remaining' => $res['remaining'],
			'items'     => $items,
			'missing'   => alt_text_sweep_count_missing(),
			'error'     => isset( $res['error'] ) ? $res['error']['message'] : '',
		)
	);
}

/** Accept one row, with the text as the editor left it. */
function alt_text_sweep_ajax_approve(): void {
	alt_text_sweep_ajax_guard();
	$id   = isset( $_POST['id'] ) ? absint( $_POST['id'] ) : 0; // phpcs:ignore WordPress.Security.NonceVerification.Missing -- checked in the guard.
	$text = isset( $_POST['text'] ) ? (string) wp_unslash( $_POST['text'] ) : null; // phpcs:ignore WordPress.Security.NonceVerification.Missing, WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- sanitised in alt_text_sweep_approve().
	wp_send_json_success( array( 'id' => $id ) + alt_text_sweep_approve( $id, $text ) );
}

/** Skip one row. */
function alt_text_sweep_ajax_skip(): void {
	alt_text_sweep_ajax_guard();
	$id = isset( $_POST['id'] ) ? absint( $_POST['id'] ) : 0; // phpcs:ignore WordPress.Security.NonceVerification.Missing -- checked in the guard.
	wp_send_json_success( array( 'id' => $id ) + alt_text_sweep_skip( $id ) );
}

/** Approve every row the browser sends, each as the editor saw it. */
function alt_text_sweep_ajax_approve_all(): void {
	alt_text_sweep_ajax_guard();
	$raw   = isset( $_POST['items'] ) ? (string) wp_unslash( $_POST['items'] ) : '[]'; // phpcs:ignore WordPress.Security.NonceVerification.Missing, WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- decoded and sanitised below.
	$items = json_decode( $raw, true );
	if ( ! is_array( $items ) ) {
		wp_send_json_error( array( 'message' => 'Nothing to approve.' ), 400 );
	}
	$clean = array();
	foreach ( array_slice( $items, 0, ALT_TEXT_SWEEP_APPROVE_ALL_MAX ) as $item ) {
		if ( is_array( $item ) && isset( $item['id'], $item['text'] ) ) {
			$clean[] = array( 'id' => absint( $item['id'] ), 'text' => (string) $item['text'] );
		}
	}
	wp_send_json_success( alt_text_sweep_approve_all( $clean ) );
}
