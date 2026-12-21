/*
 * The "Campaign brief" block, plain JavaScript on WordPress's globals: no JSX, no build step.
 *
 * The browser sends only the brief, to this plugin's own REST route. wp.apiFetch adds the REST
 * nonce. The route calls the AI Client on the server, so no key or token reaches the browser.
 * Everything shown is set as text or element children, never as HTML.
 */
( function ( wp ) {
	var el = wp.element.createElement;
	var useState = wp.element.useState;
	var Button = wp.components.Button;
	var TextareaControl = wp.components.TextareaControl;
	var Spinner = wp.components.Spinner;
	var useBlockProps = wp.blockEditor.useBlockProps;
	var __ = wp.i18n.__;

	var MAX_BRIEF = 1000;

	function Edit( props ) {
		var brief = props.attributes.brief;
		var state = useState( { step: 'idle' } );
		var view = state[ 0 ];
		var setView = state[ 1 ];

		function makeDraft() {
			setView( { step: 'working' } );
			wp.apiFetch( {
				path: '/campaign-page/v1/draft',
				method: 'POST',
				data: { brief: brief },
			} ).then(
				function ( draft ) {
					setView( { step: 'done', draft: draft } );
				},
				function ( error ) {
					setView( { step: 'error', message: ( error && error.message ) || __( 'Something went wrong.', 'campaign-page' ) } );
				}
			);
		}

		function sendForApproval() {
			var draft = view.draft;
			setView( { step: 'sending', draft: draft } );
			wp.apiFetch( {
				path: '/campaign-page/v1/approve',
				method: 'POST',
				data: { id: draft.id },
			} ).then(
				function () {
					setView( { step: 'sent', draft: draft } );
				},
				function ( error ) {
					setView( { step: 'done', draft: draft, approvalError: ( error && error.message ) || __( 'Could not send the page for approval.', 'campaign-page' ) } );
				}
			);
		}

		var children = [
			el( TextareaControl, {
				key: 'brief',
				label: __( 'What is the campaign about?', 'campaign-page' ),
				help: __( 'A few lines is enough. Only this text is sent.', 'campaign-page' ),
				value: brief,
				maxLength: MAX_BRIEF,
				rows: 4,
				disabled: view.step === 'working',
				onChange: function ( value ) {
					props.setAttributes( { brief: value } );
				},
			} ),
			el(
				Button,
				{
					key: 'make',
					variant: 'primary',
					onClick: makeDraft,
					disabled: view.step === 'working' || brief.trim() === '',
				},
				__( 'Make a draft page', 'campaign-page' )
			),
		];

		if ( view.step === 'working' ) {
			children.push(
				el( 'p', { key: 'working' }, el( Spinner, null ), ' ', __( 'Writing the page and making the hero image. This can take up to half a minute.', 'campaign-page' ) )
			);
		}

		if ( view.step === 'error' ) {
			children.push( el( 'p', { key: 'error', role: 'alert' }, view.message ) );
		}

		if ( view.draft ) {
			children.push(
				el(
					'p',
					{ key: 'link' },
					el( 'a', { href: view.draft.edit_link, target: '_blank', rel: 'noopener' }, __( 'Open the draft page', 'campaign-page' ) ),
					' ',
					__( '(it is a draft: nothing is published)', 'campaign-page' )
				)
			);
			if ( view.draft.notice ) {
				children.push( el( 'p', { key: 'notice', role: 'status' }, view.draft.notice ) );
			}
			if ( view.step === 'sent' ) {
				children.push( el( 'p', { key: 'sent', role: 'status' }, __( 'Sent for approval. The page is now Pending Review.', 'campaign-page' ) ) );
			} else {
				if ( view.approvalError ) {
					children.push( el( 'p', { key: 'approvalError', role: 'alert' }, view.approvalError ) );
				}
				children.push(
					el(
						Button,
						{ key: 'approve', variant: 'secondary', onClick: sendForApproval, disabled: view.step === 'sending' },
						__( 'Send for approval', 'campaign-page' )
					)
				);
			}
		}

		return el( 'div', useBlockProps(), children );
	}

	wp.blocks.registerBlockType( 'campaign-page/brief', {
		edit: Edit,
		save: function () {
			return null;
		},
	} );
} )( window.wp );
