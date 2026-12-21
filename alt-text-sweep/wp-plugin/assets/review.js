/**
 * Alt Text Sweep: drives suggestion batches and the review table on Media > Accessibility.
 *
 * Plain JS, no build step. Model text and editor text only ever go into the page through
 * textContent, value or setAttribute, never by building HTML strings.
 *
 * Expects window.altTextSweep = { ajaxUrl, nonce }, set by wp_localize_script.
 */
( function () {
	'use strict';

	var cfg = window.altTextSweep;
	if ( ! cfg ) {
		return;
	}

	var makeButton = document.getElementById( 'alt-text-sweep-make' );
	var stopButton = document.getElementById( 'alt-text-sweep-stop' );
	var approveAllButton = document.getElementById( 'alt-text-sweep-approve-all' );
	var statusEl = document.getElementById( 'alt-text-sweep-status' );
	var missingEl = document.getElementById( 'alt-text-sweep-missing' );
	var table = document.getElementById( 'alt-text-sweep-table' );
	var emptyEl = document.getElementById( 'alt-text-sweep-empty' );
	var tbody = table ? table.querySelector( 'tbody' ) : null;
	var APPROVE_ALL_CHUNK = 50;
	var stopped = false;

	function setStatus( text ) {
		statusEl.textContent = text;
	}

	/** POST to admin-ajax with the nonce. Resolves to the parsed JSON body. */
	function post( action, fields ) {
		var body = new URLSearchParams();
		body.set( 'action', action );
		body.set( 'nonce', cfg.nonce );
		Object.keys( fields || {} ).forEach( function ( key ) {
			body.set( key, fields[ key ] );
		} );
		return fetch( cfg.ajaxUrl, { method: 'POST', credentials: 'same-origin', body: body } ).then( function ( res ) {
			return res.json().catch( function () {
				return { success: false, data: { message: 'The server sent an unexpected answer (HTTP ' + res.status + ').' } };
			} );
		} );
	}

	function errorText( json ) {
		return json && json.data && json.data.message ? json.data.message : 'The request failed.';
	}

	function button( label, action, primary ) {
		var b = document.createElement( 'button' );
		b.type = 'button';
		b.className = primary ? 'button button-primary' : 'button';
		b.setAttribute( 'data-action', action );
		b.textContent = label;
		return b;
	}

	/** Build one table row from { id, title, thumb, text }. */
	function buildRow( item ) {
		var tr = document.createElement( 'tr' );
		tr.setAttribute( 'data-id', String( item.id ) );

		var thumbCell = document.createElement( 'td' );
		thumbCell.className = 'alt-text-sweep-thumb';
		if ( item.thumb ) {
			var img = document.createElement( 'img' );
			img.src = item.thumb;
			img.alt = '';
			img.width = 60;
			img.height = 60;
			thumbCell.appendChild( img );
		}

		var titleCell = document.createElement( 'td' );
		titleCell.textContent = item.title;

		var textCell = document.createElement( 'td' );
		var input = document.createElement( 'input' );
		input.type = 'text';
		input.className = 'large-text alt-text-sweep-text';
		input.value = item.text;
		input.setAttribute( 'aria-label', 'Alt text for ' + item.title );
		textCell.appendChild( input );

		var actions = document.createElement( 'td' );
		actions.className = 'alt-text-sweep-actions';
		actions.appendChild( button( 'Accept', 'accept', true ) );
		actions.appendChild( document.createTextNode( ' ' ) );
		actions.appendChild( button( 'Skip', 'skip', false ) );

		tr.appendChild( thumbCell );
		tr.appendChild( titleCell );
		tr.appendChild( textCell );
		tr.appendChild( actions );
		return tr;
	}

	function rows() {
		return tbody ? Array.prototype.slice.call( tbody.querySelectorAll( 'tr' ) ) : [];
	}

	function rowById( id ) {
		return tbody ? tbody.querySelector( 'tr[data-id="' + String( Number( id ) ) + '"]' ) : null;
	}

	/** Show or hide the table, the empty message and Approve all, to match the rows. */
	function refreshQueue() {
		var any = rows().length > 0;
		table.hidden = ! any;
		emptyEl.hidden = any;
		approveAllButton.hidden = ! any;
	}

	function removeRow( id ) {
		var row = rowById( id );
		if ( row ) {
			row.remove();
		}
		refreshQueue();
	}

	function reasonText( reason ) {
		var map = {
			'stale': 'the image changed since the suggestion was made, so it was dropped',
			'no pending suggestion': 'it was already handled',
			'not allowed': 'you can not edit this image',
			'empty': 'the alt text was empty',
			'has alt text': 'it already has alt text, so the suggestion was dropped'
		};
		return map[ reason ] || reason;
	}

	// ---- Make suggestions: batches of up to 5, repeated while remaining > 0 -------------------

	function runBatch( totals ) {
		if ( stopped ) {
			return finish( totals, 'Stopped.' );
		}
		return post( 'alt_text_sweep_suggest' ).then( function ( json ) {
			if ( ! json.success ) {
				return finish( totals, errorText( json ) );
			}
			var d = json.data;
			totals.queued += d.queued;
			// A row that is not allowed comes back in every batch, so count each image once.
			d.skipped.forEach( function ( item ) {
				if ( ! totals.skippedSeen[ item.id ] ) {
					totals.skippedSeen[ item.id ] = true;
					totals.skipped += 1;
				}
			} );
			( d.items || [] ).forEach( function ( item ) {
				if ( ! rowById( item.id ) ) {
					tbody.appendChild( buildRow( item ) );
				}
			} );
			refreshQueue();
			if ( typeof d.missing === 'number' ) {
				missingEl.textContent = String( d.missing );
			}
			setStatus( totals.queued + ' suggested so far, ' + d.remaining + ' still to go.' );
			if ( d.error ) {
				return finish( totals, d.error );
			}
			// No progress at all in a call means nothing more can be done now.
			if ( d.remaining > 0 && ( d.queued > 0 || d.skipped.length > 0 ) ) {
				return runBatch( totals );
			}
			return finish( totals, d.remaining > 0 ? 'Stopped: nothing more could be suggested.' : 'Done.' );
		} ).catch( function () {
			return finish( totals, 'The request failed. Check your connection and try again.' );
		} );
	}

	function finish( totals, note ) {
		makeButton.disabled = false;
		stopButton.hidden = true;
		setStatus( note + ' ' + totals.queued + ' suggested, ' + totals.skipped + ' skipped.' );
	}

	if ( makeButton ) {
		makeButton.addEventListener( 'click', function () {
			stopped = false;
			makeButton.disabled = true;
			stopButton.hidden = false;
			setStatus( 'Making suggestions...' );
			runBatch( { queued: 0, skipped: 0, skippedSeen: {} } );
		} );
		stopButton.addEventListener( 'click', function () {
			stopped = true;
			setStatus( 'Stopping after the current batch...' );
		} );
	}

	// ---- Accept and Skip, one row ---------------------------------------------------------------

	if ( tbody ) {
		tbody.addEventListener( 'click', function ( event ) {
			var target = event.target;
			if ( ! ( target instanceof HTMLElement ) || ! target.matches( 'button[data-action]' ) ) {
				return;
			}
			var row = target.closest( 'tr' );
			var id = row.getAttribute( 'data-id' );
			var action = target.getAttribute( 'data-action' );
			var buttons = row.querySelectorAll( 'button' );
			buttons.forEach( function ( b ) {
				b.disabled = true;
			} );

			var request = 'accept' === action
				? post( 'alt_text_sweep_approve', { id: id, text: row.querySelector( 'input' ).value } )
				: post( 'alt_text_sweep_skip', { id: id } );

			request.then( function ( json ) {
				if ( ! json.success ) {
					setStatus( errorText( json ) );
					buttons.forEach( function ( b ) {
						b.disabled = false;
					} );
					return;
				}
				if ( json.data.ok ) {
					setStatus( 'accept' === action ? 'Saved as alt text.' : 'Skipped.' );
					removeRow( id );
				} else if ( 'not allowed' === json.data.reason || 'empty' === json.data.reason ) {
					setStatus( 'Not saved: ' + reasonText( json.data.reason ) + '.' );
					buttons.forEach( function ( b ) {
						b.disabled = false;
					} );
				} else {
					setStatus( 'Not saved: ' + reasonText( json.data.reason ) + '.' );
					removeRow( id );
				}
			} ).catch( function () {
				setStatus( 'The request failed. Check your connection and try again.' );
				buttons.forEach( function ( b ) {
					b.disabled = false;
				} );
			} );
		} );
	}

	// ---- Approve all: every row as shown, in chunks ---------------------------------------------

	function approveChunk( list, totals ) {
		if ( ! list.length ) {
			approveAllButton.disabled = false;
			setStatus( totals.approved + ' saved as alt text' + ( totals.left ? ', ' + totals.left + ' left in the queue.' : '.' ) );
			return Promise.resolve();
		}
		var chunk = list.slice( 0, APPROVE_ALL_CHUNK );
		var items = chunk.map( function ( row ) {
			return { id: Number( row.getAttribute( 'data-id' ) ), text: row.querySelector( 'input' ).value };
		} );
		return post( 'alt_text_sweep_approve_all', { items: JSON.stringify( items ) } ).then( function ( json ) {
			if ( ! json.success ) {
				approveAllButton.disabled = false;
				setStatus( errorText( json ) );
				return;
			}
			json.data.results.forEach( function ( r ) {
				if ( r.ok ) {
					totals.approved += 1;
					removeRow( r.id );
				} else if ( 'not allowed' === r.reason || 'empty' === r.reason ) {
					totals.left += 1;
				} else {
					removeRow( r.id );
				}
			} );
			return approveChunk( list.slice( APPROVE_ALL_CHUNK ), totals );
		} ).catch( function () {
			approveAllButton.disabled = false;
			setStatus( 'The request failed. Check your connection and try again.' );
		} );
	}

	if ( approveAllButton ) {
		approveAllButton.addEventListener( 'click', function () {
			approveAllButton.disabled = true;
			setStatus( 'Saving...' );
			approveChunk( rows(), { approved: 0, left: 0 } );
		} );
	}
}() );
