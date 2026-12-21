<?php
/**
 * Abilities alt-text-sweep/audit and alt-text-sweep/queue-suggestions.
 *
 * Registered on wp_abilities_api_init. Abilities take no nonce of their own: they are called through
 * the platform's signed-in ability routes or core's REST route for abilities, which carry their own
 * authentication. Each one checks upload_files in its permission_callback (ADR 0007), and
 * queue-suggestions also checks edit_post for each attachment.
 */

defined( 'ABSPATH' ) || exit;

/** Core requires every ability to name a registered category. */
function alt_text_sweep_register_ability_category(): void {
	if ( ! function_exists( 'wp_register_ability_category' ) ) {
		return;
	}
	wp_register_ability_category(
		'alt-text-sweep',
		array(
			'label'       => 'Alt Text Sweep',
			'description' => 'Find images with no alt text and queue suggested alt text for a person to approve.',
		)
	);
}

/** Both abilities need the site-wide upload_files capability. */
function alt_text_sweep_ability_permission( $input = null ): bool {
	return current_user_can( 'upload_files' );
}

function alt_text_sweep_register_abilities(): void {
	if ( ! function_exists( 'wp_register_ability' ) ) {
		return;
	}

	wp_register_ability(
		'alt-text-sweep/audit',
		array(
			'label'               => 'Audit images for missing alt text',
			'description'         => 'Counts image attachments and those with no alt text, with how many of those are pending review or skipped, and a few examples. Read-only.',
			'category'            => 'alt-text-sweep',
			'input_schema'        => array(
				'type'       => 'object',
				'properties' => array(
					'limit' => array(
						'type'    => 'integer',
						'minimum' => 1,
						'maximum' => 20,
						'default' => 5,
					),
				),
			),
			'output_schema'       => array(
				'type'       => 'object',
				'properties' => array(
					'total_images' => array( 'type' => 'integer' ),
					'missing_alt'  => array( 'type' => 'integer' ),
					'pending'      => array( 'type' => 'integer' ),
					'skipped'      => array( 'type' => 'integer' ),
					'examples'     => array(
						'type'  => 'array',
						'items' => array(
							'type'       => 'object',
							'properties' => array(
								'id'    => array( 'type' => 'integer' ),
								'title' => array( 'type' => 'string' ),
							),
						),
					),
				),
			),
			'execute_callback'    => 'alt_text_sweep_ability_audit',
			'permission_callback' => 'alt_text_sweep_ability_permission',
			'meta'                => array(
				'show_in_rest' => true,
				'annotations'  => array( 'readonly' => true, 'destructive' => false, 'idempotent' => true ),
			),
		)
	);

	wp_register_ability(
		'alt-text-sweep/queue-suggestions',
		array(
			'label'               => 'Queue suggested alt text',
			'description'         => 'Suggests alt text for up to 5 images that have none and stores each as pending. Nothing is saved as alt text until a person approves it in wp-admin. Call again while remaining is above 0. With dry_run true it reports what it would queue and stores nothing.',
			'category'            => 'alt-text-sweep',
			'input_schema'        => array(
				'type'       => 'object',
				'properties' => array(
					'limit'   => array(
						'type'    => 'integer',
						'minimum' => 1,
						'maximum' => 5,
						'default' => 5,
					),
					'dry_run' => array(
						'type'    => 'boolean',
						'default' => false,
					),
				),
			),
			'output_schema'       => array(
				'type'       => 'object',
				'properties' => array(
					'queued'    => array( 'type' => 'integer' ),
					'skipped'   => array(
						'type'  => 'array',
						'items' => array(
							'type'       => 'object',
							'properties' => array(
								'id'     => array( 'type' => 'integer' ),
								'reason' => array( 'type' => 'string' ),
							),
						),
					),
					'remaining' => array( 'type' => 'integer' ),
				),
			),
			'execute_callback'    => 'alt_text_sweep_ability_queue',
			'permission_callback' => 'alt_text_sweep_ability_permission',
			'meta'                => array(
				'show_in_rest' => true,
				'annotations'  => array( 'readonly' => false, 'destructive' => false, 'idempotent' => false ),
			),
		)
	);
}

/** @return array|WP_Error */
function alt_text_sweep_ability_audit( $input = null ) {
	$limit    = max( 1, min( 20, (int) ( is_array( $input ) && isset( $input['limit'] ) ? $input['limit'] : 5 ) ) );
	$examples = array();
	foreach ( alt_text_sweep_missing_ids( $limit ) as $id ) {
		if ( current_user_can( 'edit_post', $id ) ) {
			$examples[] = array( 'id' => $id, 'title' => get_the_title( $id ) );
		}
	}
	return array(
		'total_images' => alt_text_sweep_count_images(),
		'missing_alt'  => alt_text_sweep_count_missing(),
		'pending'      => alt_text_sweep_count_pending(),
		'skipped'      => alt_text_sweep_count_skipped(),
		'examples'     => $examples,
	);
}

/** @return array|WP_Error */
function alt_text_sweep_ability_queue( $input = null ) {
	$limit   = alt_text_sweep_clamp_limit( (int) ( is_array( $input ) && isset( $input['limit'] ) ? $input['limit'] : ALT_TEXT_SWEEP_BATCH_MAX ) );
	$dry_run = is_array( $input ) && ! empty( $input['dry_run'] );

	if ( ! $dry_run && ! aiex_site_available() ) {
		return new WP_Error( 'alt_text_sweep_unavailable', 'This site is not connected to WP Engine AI.' );
	}

	$res = alt_text_sweep_make_batch(
		alt_text_sweep_candidate_ids(),
		$limit,
		$dry_run,
		'alt_text_sweep_live_request',
		static function (): float {
			return microtime( true );
		}
	);

	// Nothing done and a request failed: report the failure, so a caller looping on remaining stops.
	if ( isset( $res['error'] ) && 0 === $res['queued'] ) {
		return new WP_Error( $res['error']['code'], $res['error']['message'] );
	}
	return array(
		'queued'    => $res['queued'],
		'skipped'   => $res['skipped'],
		'remaining' => $res['remaining'],
	);
}
