
'use strict';

const _puppeteer         = require( 'puppeteer' );
const _fs                = require( 'fs' );
const _path              = require( 'path' );
const _blacklist         = require( './blacklist' );
const _twitter           = require( './twitter' );
const { DEFAULT_FORMAT } = require( './constants' );

const o_log4js  = require( 'log4js' );
const logger    = o_log4js.getLogger( 'flog' );

const LOAD_TIMEOUT        = 40;
const REDIRECT_LIMIT      =  4;

const SUCCESS             = 0;
const HOST_NO_DNS         = 1;
const HOST_BLACKLISTED    = 2;
const HOST_IP_BLACKLISTED = 3;
const HOST_INVALIDSCHEMA  = 4;
const HOST_INVALID        = 5;
const GENERAL_ERROR       = 6;

const EXIT_UNRESPONSIVE   = 4;
const EXIT_ERROR_LIMIT    = 5;

// Guard against pages using mshots to submit forms (e.g. login attempts) or
// otherwise send data to third-party sites. A screenshot only needs GETs.
// MSHOTS_BLOCK_NON_GET controls blocking:
//   unset / all / 1 / true / yes - block all non-GET requests (default)
//   strict                       - block all non-GET requests, with no exceptions
//   navigation                   - only block non-GET navigations (form submits)
//   none / 0 / false / no        - log only
// HEAD and OPTIONS (CORS preflights) are ignored, unless an OPTIONS request
// has a body.
// The same rules apply browser-wide, so popups, shared and service workers,
// and beacons sent while a page closes are covered too. Independently of this
// setting, pages never get service workers, shared workers or
// WebSocket/WebSocketStream/WebTransport/WebRTC.
const BLOCK_NONE          = 'none';
const BLOCK_NAVIGATION    = 'navigation';
const BLOCK_ALL           = 'all';
const BLOCK_STRICT        = 'strict';
const IGNORED_METHODS     = [ 'GET', 'HEAD', 'OPTIONS' ];
// Warn when a single host receives this many non-GET requests during one
// snapshot. Ad header bidding normally stays well below this.
const NON_GET_HOST_WARN   = 10;
// The most bot-check requests one host, and all hosts together, are sent
// during one snapshot.
const NON_GET_ALLOWED_MAX       = 20;
const NON_GET_ALLOWED_TOTAL_MAX = 40;
// Some sites only show their content after a bot-check script POSTs to its
// verification endpoint, so these POST subresource requests are allowed.
// The vendors' own hosts and paths, over HTTPS on the default port:
const NON_GET_ALLOWED_HOSTS = [
	// AWS WAF challenge and CAPTCHA
	[ /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(token|captcha)\.awswaf\.com$/, /^(\/[a-z0-9]+)+\/(mp_)?verify$/ ],
	// Cloudflare Turnstile
	[ /^challenges\.cloudflare\.com$/, /^\/cdn-cgi\/challenge-platform\// ],
	// DataDome
	[ /^api-js\.datadome\.co$/, /^\/js\/?$/ ],
	// HUMAN (PerimeterX)
	[ /^collector-[a-z0-9]+\.px-cloud\.net$/, /^\/api\/v\d+\/collector(\/|$)/ ],
];
// Paths the vendors serve from the site itself. Only the snapshot page's own
// origin can send these, and only to itself:
const NON_GET_ALLOWED_PATHS = [
	/^\/cdn-cgi\/challenge-platform\//,                  // Cloudflare challenge
	/^\/_Incapsula_Resource$/,                           // Imperva
	/^\/[A-Za-z0-9]+\/xhr\/api\/v\d+\/collector(\/|$)/,  // HUMAN (PerimeterX), first-party
	/^\/\.well-known\/vercel\/security\//,               // Vercel challenge
];

o_log4js.configure( {
	appenders: {
		"app": {
			'type'      : 'file',
			'filename'  : 'logs/mshots.log',
			'maxLogSize': 10485760,
			'numBackups': 10,
			'category'  : 'flog',
			},
		},
		"categories": {
			"default": { "appenders": [ "app" ], "level": "DEBUG" }
		}
	});

o_log4js.PatternLayout = '%d{HH:mm:ss,SSS} p m';

const BLOCK_NON_GET = parse_block_mode( process.env.MSHOTS_BLOCK_NON_GET );

function parse_block_mode( value ) {
	const v = String( value || '' ).trim().toLowerCase();
	if ( [ '0', 'false', 'no', 'none' ].includes( v ) ) {
		return BLOCK_NONE;
	}
	if ( BLOCK_NAVIGATION === v ) {
		return BLOCK_NAVIGATION;
	}
	if ( [ '', '1', 'true', 'yes', 'all' ].includes( v ) ) {
		return BLOCK_ALL;
	}
	if ( BLOCK_STRICT === v ) {
		return BLOCK_STRICT;
	}
	logger.error( process.pid + ': unknown MSHOTS_BLOCK_NON_GET value "' + value + '", blocking all non-GET requests' );
	return BLOCK_ALL;
}

// Drop the query string: it is long and often carries visitor data. Other
// schemes, such as data: and blob:, are logged by scheme only.
function strip_query( url ) {
	try {
		const u = new URL( url );
		if ( 'http:' !== u.protocol && 'https:' !== u.protocol ) {
			return u.protocol;
		}
		return u.origin + u.pathname;
	} catch ( e ) {
		return url;
	}
}

// Whether a URL carries a user name or password
function has_credentials( url ) {
	try {
		const u = new URL( url );
		return '' !== u.username || '' !== u.password;
	} catch ( e ) {
		return false;
	}
}

// The URL as it can be logged, without a user name or password
function loggable_url( url ) {
	if ( ! has_credentials( url ) ) {
		return url;
	}
	const u = new URL( url );
	u.username = u.password = '';
	return u.href;
}

function url_host( url ) {
	try {
		const u = new URL( url );
		return u.host || u.protocol;
	} catch ( e ) {
		return '(invalid)';
	}
}

var site_queue         = [];
var running            = true;
var downloading        = false;
var reload_config      = false;
var time_downloading   = 0;
var browser            = null;
var browser_init       = null;
var default_UA         = '';
var current_snapshot   = '';
var current_non_get    = null;
// Requests the page's handler already counted and checked, by request id
var page_checked_ids   = new Set();
// Some requests, such as some beacons, have no network events: they reach the
// page's handler without an initiator and the backstop without a network id.
// Those are matched by method and URL instead.
var page_checked_other = new Map();
// Changes when the above are cleared for the next snapshot
var page_checked_epoch = 0;

function page_checked_key( is_navigation, method, url ) {
	return ( is_navigation ? 'navigation ' : '' ) + method + ' ' + url.split( '#' )[0];
}

// request.id is the request's network id. Puppeteer marks it internal, but has
// no public equivalent; the mode and limit tests fail if it changes.
function mark_page_checked( request ) {
	if ( undefined === request.initiator() ) {
		const key = page_checked_key( request.isNavigationRequest(), request.method(), request.url() );
		page_checked_other.set( key, ( page_checked_other.get( key ) || 0 ) + 1 );
	} else {
		page_checked_ids.add( request.id );
	}
}

function take_page_checked_other( is_navigation, method, url ) {
	const key   = page_checked_key( is_navigation, method, url );
	const count = page_checked_other.get( key ) || 0;
	if ( 0 === count ) {
		return false;
	}
	if ( 1 === count ) {
		page_checked_other.delete( key );
	} else {
		page_checked_other.set( key, count - 1 );
	}
	return true;
}

function new_non_get_stats( snapshot = '' ) {
	return { snapshot, total: 0, blocked: 0, methods: new Map(), hosts: new Map(), allowed: new Map(), allowed_total: 0,
		limited: new Set(), logged: new_log_counts() };
}

// Lines about single requests are kept to this many per snapshot, counted
// separately for warnings and for the rest; the summary has the totals.
// Requests after a snapshot finished share one count, reset as the next
// one starts.
const REQUEST_LOG_MAX = 100;
var late_log = new_log_counts();

function new_log_counts() {
	return { warn: 0, other: 0 };
}

function log_request( stats, level, ...args ) {
	const counts = stats ? stats.logged : late_log;
	const kind   = 'warn' === level ? 'warn' : 'other';
	const count  = ++counts[ kind ];
	if ( count <= REQUEST_LOG_MAX ) {
		logger[ level ]( ...args );
	} else if ( REQUEST_LOG_MAX + 1 === count ) {
		logger.warn( process.pid + ': REQUEST_LOG_LIMIT: further ' + ( 'warn' === kind ? 'warnings' : 'lines' ) +
			' about single requests dropped, ' + ( stats ? 'snapshot=' + stats.snapshot : 'after a snapshot finished' ) );
	}
}

// Counts a non-GET request, warning once when a host reaches NON_GET_HOST_WARN.
function count_non_get( stats, method, host ) {
	const host_count = ( stats.hosts.get( host ) || 0 ) + 1;
	stats.hosts.set( host, host_count );
	stats.methods.set( method, ( stats.methods.get( method ) || 0 ) + 1 );
	stats.total++;
	if ( NON_GET_HOST_WARN === host_count ) {
		log_request( stats, 'warn', process.pid + ': NON_GET_FLOOD: ' + host + ' was sent ' + host_count +
			' non-GET requests (blocked or not), snapshot=' + current_snapshot );
	}
}

function is_ignored_method( method, has_body ) {
	return IGNORED_METHODS.includes( method ) && ! ( 'OPTIONS' === method && has_body );
}

function origin_of( url ) {
	try {
		const origin = new URL( url ).origin;
		return 'null' === origin ? null : origin;
	} catch ( e ) {
		return null;
	}
}

// The browser sets the Origin header on every non-GET request to the origin
// that sent it, whether that is a frame, an about:srcdoc iframe or a worker.
function request_origin( headers ) {
	const name = Object.keys( headers ).find( key => 'origin' === key.toLowerCase() );
	return name ? origin_of( headers[ name ] ) : null;
}

// The origin that sent a request, if it is the snapshot page's own origin.
// Frames from other origins don't count.
function page_request_origin( page, request ) {
	const origin = request_origin( request.headers() );
	return null !== origin && origin === origin_of( page.mainFrame().url() ) ? origin : null;
}

// initiator_origin is the origin that sent the request, when that is also the
// origin of the page being snapshotted, and null otherwise
function is_allowed_non_get( method, url, initiator_origin ) {
	if ( 'POST' !== method ) {
		return false;
	}
	try {
		const u = new URL( url );
		const vendor = NON_GET_ALLOWED_HOSTS.find( ( [ host ] ) => host.test( u.hostname ) );
		if ( vendor ) {
			return 'https:' === u.protocol && '' === u.port && vendor[1].test( u.pathname );
		}
		return null !== initiator_origin && u.origin === initiator_origin &&
			NON_GET_ALLOWED_PATHS.some( pattern => pattern.test( u.pathname ) );
	} catch ( e ) {
		return false;
	}
}

// stats is the snapshot the request belongs to, or null once it has finished
function should_block_non_get( is_navigation, method, url, initiator_origin, stats ) {
	if ( is_navigation ) {
		return BLOCK_NONE !== BLOCK_NON_GET;
	}
	if ( BLOCK_NONE === BLOCK_NON_GET || BLOCK_NAVIGATION === BLOCK_NON_GET ) {
		return false;
	}
	if ( BLOCK_STRICT === BLOCK_NON_GET || ! is_allowed_non_get( method, url, initiator_origin ) || ! stats ) {
		return true;
	}
	// Only requests that are let through count towards either limit
	const host  = url_host( url );
	const count = stats.allowed.get( host ) || 0;
	const limit = NON_GET_ALLOWED_MAX <= count ? host : ( NON_GET_ALLOWED_TOTAL_MAX <= stats.allowed_total ? '' : null );
	if ( null !== limit ) {
		if ( ! stats.limited.has( limit ) ) {
			stats.limited.add( limit );
			log_request( stats, 'warn', process.pid + ': NON_GET_LIMIT: ' + ( limit || 'all hosts' ) + ' reached ' +
				( limit ? NON_GET_ALLOWED_MAX : NON_GET_ALLOWED_TOTAL_MAX ) + ' allowed requests, snapshot=' + current_snapshot );
		}
		return true;
	}
	stats.allowed.set( host, count + 1 );
	stats.allowed_total++;
	return false;
}

// Windows opened by a page, by target id, which is also their main frame's id.
var opened_windows = new Set();

// Which snapshot each frame belongs to: the one running when the frame was
// first seen. A request that arrives after its page closed is then not
// counted for the next snapshot.
var frame_snapshots = new Map();
const FRAME_SNAPSHOTS_MAX = 1000;

function request_owner( frame_id ) {
	if ( frame_id ) {
		let known = frame_snapshots.get( frame_id );
		if ( ! known ) {
			if ( FRAME_SNAPSHOTS_MAX <= frame_snapshots.size ) {
				frame_snapshots.delete( frame_snapshots.keys().next().value );
			}
			known = { stats: current_non_get, snapshot: current_snapshot };
			frame_snapshots.set( frame_id, known );
		}
		if ( known.stats !== current_non_get ) {
			return { stats: null, snapshot: known.snapshot.replace( / \(finished\)$/, '' ) + ' (finished)' };
		}
	}
	return { stats: current_non_get, snapshot: current_snapshot };
}

// Page-level request interception only sees the page's own frames and
// dedicated workers. Requests from new windows, shared and service workers,
// and beacons sent while a page closes reach the network without it. A
// browser level Fetch session sees all of them; it runs after the page's
// handler, so it only has to handle what the page let through.
async function enable_browser_request_backstop( launched ) {
	const session = await launched.target().createCDPSession();
	session.on( 'Fetch.requestPaused', event => {
		try {
			check_paused_request( session, event );
		} catch ( e ) {
			// Never leave a request paused
			logger.error( process.pid + ': failed to check a request: ' + e.toString() );
			session.send( 'Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' } ).catch( () => {} );
		}
	});
	// A window opened by a page has an opener; the snapshot's own page doesn't.
	// Puppeteer doesn't report a new page until it has a URL, so listen here.
	session.on( 'Target.targetCreated', ( { targetInfo } ) => {
		if ( 'page' === targetInfo.type && targetInfo.openerId ) {
			opened_windows.add( targetInfo.targetId );
			session.send( 'Target.closeTarget', { targetId: targetInfo.targetId } ).catch( () => {} );
		}
	});
	session.on( 'Target.targetDestroyed', ( { targetId } ) => {
		opened_windows.delete( targetId );
	});
	await session.send( 'Target.setDiscoverTargets', { discover: true } );
	await session.send( 'Fetch.enable', { patterns: [
		{ urlPattern: '*' },
		{ urlPattern: '*', resourceType: 'Document', requestStage: 'Response' },
	] } );
}

function check_paused_request( session, event ) {
	const { request, requestId, networkId, frameId, resourceType } = event;
	const is_navigation = 'Document' === resourceType;
	const proceed = () => session.send( 'Fetch.continueRequest', { requestId } ).catch( () => {} );
	const fail = errorReason => session.send( 'Fetch.failRequest', { requestId, errorReason } ).catch( () => {} );

	if ( undefined !== event.responseStatusCode || event.responseErrorReason ) {
		// A document's response: drop the header that lists pages to load ahead
		const headers = event.responseHeaders || [];
		const kept    = headers.filter( header => 'speculation-rules' !== header.name.toLowerCase() );
		if ( kept.length !== headers.length ) {
			session.send( 'Fetch.continueResponse', { requestId, responseCode: event.responseStatusCode, responseHeaders: kept } ).
				catch( e => {
					// Don't leave it paused
					logger.error( process.pid + ': failed to continue a response: ' + e.toString() );
					fail( 'Failed' );
				} );
		} else {
			proceed();
		}
		return;
	}
	const owner = request_owner( frameId );

	if ( has_credentials( request.url ) ) {
		log_request( owner.stats, 'debug', process.pid + ': CREDENTIALS_BLOCKED:', request.method, strip_query( request.url ),
			'type=' + resourceType, 'snapshot=' + owner.snapshot );
		fail( 'AccessDenied' );
		return;
	}
	if ( networkId && page_checked_ids.delete( networkId ) ) {
		// The page's handler already counted and checked it
		proceed();
		return;
	}

	const is_non_get = ! is_ignored_method( request.method, request.hasPostData );
	// New windows stay empty, even before they close
	if ( opened_windows.has( frameId ) ) {
		if ( is_non_get && owner.stats ) {
			count_non_get( owner.stats, request.method, url_host( request.url ) );
			owner.stats.blocked++;
		}
		log_request( owner.stats, 'warn', process.pid + ': NEW_WINDOW_BLOCKED:', request.method, strip_query( request.url ),
			'snapshot=' + owner.snapshot );
		fail( 'Aborted' );
		return;
	}
	// Without a network id, the page's handler is matched by method and URL
	if ( ! networkId && take_page_checked_other( is_navigation, request.method, request.url ) ) {
		proceed();
		return;
	}
	if ( is_non_get && should_block_non_get( is_navigation, request.method, request.url, null, owner.stats ) ) {
		if ( owner.stats ) {
			count_non_get( owner.stats, request.method, url_host( request.url ) );
			owner.stats.blocked++;
		}
		// Mostly beacons from a closing page, so only navigations are worth a warning
		log_request( owner.stats, is_navigation ? 'warn' : 'debug', process.pid + ': NON_GET_BACKSTOP (blocked):', request.method,
			strip_query( request.url ), 'type=' + resourceType, 'snapshot=' + owner.snapshot );
		fail( is_navigation ? 'Aborted' : 'BlockedByClient' );
		return;
	}
	if ( is_non_get ) {
		if ( owner.stats ) {
			count_non_get( owner.stats, request.method, url_host( request.url ) );
		} else {
			// e.g. a beacon from a closing page, after the summary was logged
			log_request( null, 'info', process.pid + ': NON_GET_AFTER_SNAPSHOT:', request.method, strip_query( request.url ),
				'type=' + resourceType, 'snapshot=' + owner.snapshot );
		}
	}
	_blacklist.allowHost( request.url, result => {
		try {
			if ( SUCCESS === result ) {
				proceed();
			} else {
				log_request( owner.stats, 'debug', process.pid + ': blacklisted outside the page (' + result + '):', request.method,
					strip_query( request.url ), 'type=' + resourceType );
				fail( 'AccessDenied' );
			}
		} catch ( e ) {
			logger.error( process.pid + ': failed to check a request: ' + e.toString() );
			fail( 'Failed' );
		}
	});
}

// A WebSocket that never connects: it fails the way a refused connection does.
// Runs inside pages and workers, so it can't use anything from this file.
function install_websocket( scope, base_url ) {
	const TYPES    = [ 'open', 'message', 'error', 'close' ];
	const handlers = new WeakMap();
	class WebSocket extends scope.EventTarget {
		static CONNECTING = 0;
		static OPEN       = 1;
		static CLOSING    = 2;
		static CLOSED     = 3;
		constructor( url ) {
			super();
			if ( 0 === arguments.length ) {
				throw new TypeError( "Failed to construct 'WebSocket': 1 argument required, but only 0 present." );
			}
			this.url = new URL( url, base_url() ).href.replace( /^http/, 'ws' );
			this.readyState = 0;
			this.protocol = this.extensions = '';
			this.binaryType = 'blob';
			this.bufferedAmount = 0;
			handlers.set( this, {} );
			for ( const type of TYPES ) {
				this.addEventListener( type, event => {
					const handler = handlers.get( this )[ type ];
					if ( 'function' === typeof handler ) {
						handler.call( this, event );
					}
				} );
			}
			scope.setTimeout( () => {
				this.readyState = 3;
				this.dispatchEvent( new scope.Event( 'error' ) );
				this.dispatchEvent( new scope.CloseEvent( 'close', { code: 1006 } ) );
			}, 0 );
		}
		send() {
			if ( 0 === this.readyState ) {
				throw new scope.DOMException( "Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError' );
			}
		}
		close() {
			this.readyState = 3;
		}
	}
	for ( const type of TYPES ) {
		Object.defineProperty( WebSocket.prototype, 'on' + type, {
			get() { return handlers.get( this )[ type ] || null; },
			set( handler ) { handlers.get( this )[ type ] = handler; },
			enumerable: true,
			configurable: true,
		} );
	}
	for ( const [ state, value ] of Object.entries( { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 } ) ) {
		WebSocket.prototype[ state ] = value;
	}
	Object.defineProperty( scope, 'WebSocket', { value: WebSocket, writable: true, configurable: true } );
}

// Runs in every frame before the page's own scripts. Removes APIs whose traffic
// request interception can't see. Deleting (rather than stubbing) makes
// feature checks like `'serviceWorker' in navigator` fail cleanly.
// WebSocket is rarely checked for before it is used, so pages get one that
// never connects and fails the way a refused connection does.
// window.open() returns null, as it does when a popup is blocked, so a page
// can't reach those APIs through a new window either.
function remove_uninterceptable_apis( install_websocket ) {
	try { delete Navigator.prototype.serviceWorker; } catch ( e ) {}
	for ( const name of [ 'WebSocket', 'WebSocketStream', 'WebTransport', 'RTCPeerConnection', 'webkitRTCPeerConnection', 'SharedWorker' ] ) {
		try { delete window[ name ]; } catch ( e ) {}
	}
	install_websocket( window, () => document.baseURI );
	window.open = function() { return null; };
	// Pages loaded ahead of time (prefetch, prerender) aren't seen by request
	// interception either, so drop the scripts that ask for them where they
	// can be seen. Prerendering is also turned off when the browser starts.
	// Everything used below is looked up now, before the page's own scripts
	// run, so later changes to these globals and prototypes don't affect it.
	const apply       = Reflect.apply;
	const get_of      = ( proto, name ) => Object.getOwnPropertyDescriptor( proto, name ).get;
	const node_type   = get_of( Node.prototype, 'nodeType' );
	const local_name  = get_of( Element.prototype, 'localName' );
	const namespace   = get_of( Element.prototype, 'namespaceURI' );
	const first_child = get_of( Element.prototype, 'firstElementChild' );
	const shadow_root = get_of( Element.prototype, 'shadowRoot' );
	const get_attr    = Element.prototype.getAttribute;
	const remove      = Element.prototype.remove;
	const query_all   = Element.prototype.querySelectorAll;
	const query_root  = DocumentFragment.prototype.querySelectorAll;
	const list_length = get_of( NodeList.prototype, 'length' );
	const list_item   = NodeList.prototype.item;
	const rec_type    = get_of( MutationRecord.prototype, 'type' );
	const rec_target  = get_of( MutationRecord.prototype, 'target' );
	const rec_added   = get_of( MutationRecord.prototype, 'addedNodes' );
	const trim        = String.prototype.trim;
	const lower       = String.prototype.toLowerCase;
	const observe     = MutationObserver.prototype.observe;
	const HTML_NS     = 'http://www.w3.org/1999/xhtml';
	const each = ( list, callback ) => {
		for ( let i = 0, n = apply( list_length, list, [] ); i < n; i++ ) {
			callback( apply( list_item, list, [ i ] ) );
		}
	};
	const is_element = node => 1 === apply( node_type, node, [] );
	const drop_speculation_rules = node => {
		if ( is_element( node ) && 'script' === apply( local_name, node, [] ) && HTML_NS === apply( namespace, node, [] ) &&
			'speculationrules' === apply( lower, apply( trim, apply( get_attr, node, [ 'type' ] ) || '', [] ), [] ) ) {
			apply( remove, node, [] );
		}
	};
	const observed = { __proto__: null, childList: true, subtree: true, attributes: true, attributeFilter: [ 'type' ] };
	// Shadow roots the parser attaches don't go through attachShadow(), so
	// look for open ones on added elements too.
	const watch_root = root => {
		apply( observe, observer, [ root, observed ] );
		each( apply( query_root, root, [ 'script' ] ), drop_speculation_rules );
		each( apply( query_root, root, [ '*' ] ), watch_shadow );
	};
	const watch_shadow = element => {
		const root = apply( shadow_root, element, [] );
		if ( root ) {
			watch_root( root );
		}
	};
	// Only looks at what changed: the element whose type changed, or the
	// added nodes and the scripts inside them.
	const observer = new MutationObserver( records => {
		for ( let i = 0; i < records.length; i++ ) {
			const record = records[ i ];
			if ( 'attributes' === apply( rec_type, record, [] ) ) {
				drop_speculation_rules( apply( rec_target, record, [] ) );
			}
			each( apply( rec_added, record, [] ), node => {
				if ( is_element( node ) ) {
					drop_speculation_rules( node );
					watch_shadow( node );
					if ( apply( first_child, node, [] ) ) {
						each( apply( query_all, node, [ 'script' ] ), drop_speculation_rules );
						each( apply( query_all, node, [ '*' ] ), watch_shadow );
					}
				}
			} );
		}
	} );
	apply( observe, observer, [ document, observed ] );
	const attach_shadow = Element.prototype.attachShadow;
	Element.prototype.attachShadow = function() {
		const root = apply( attach_shadow, this, arguments );
		apply( observe, observer, [ root, observed ] );
		return root;
	};
	// With three arguments this is window.open()
	const document_open = Document.prototype.open;
	Document.prototype.open = function() {
		return 2 < arguments.length ? null : apply( document_open, this, arguments );
	};
}

const PAGE_API_REMOVAL = '(' + remove_uninterceptable_apis + ')(' + install_websocket + ')';

// Dedicated workers don't run evaluateOnNewDocument scripts, so remove the
// same APIs from them here. Some are added to the worker after this runs, so
// define them as undefined rather than only deleting them.
// A worker that can't be set up is closed before its own script runs.
const WORKER_API_REMOVAL = "try { for ( const name of [ 'WebSocketStream', 'WebTransport' ] ) { delete self[ name ]; Object.defineProperty( self, name, { value: undefined } ); }" +
	' (' + install_websocket + ')( self, () => self.location.href ); } catch ( e ) { self.close(); throw e; }';

// Starts the browser once, however many callers ask for it. `browser` is only
// set once the browser is fully set up, so a snapshot can't use it early.
function init_browser() {
	if ( null === browser_init ) {
		browser_init = launch_browser();
	}
	return browser_init;
}

async function launch_browser() {
	const args = process.env.MSHOTS_CONTAINERIZED ? [ '--no-sandbox' ] : [];
	const launched = await _puppeteer.launch( {
		timeout: 30000,
		headless: 'shell',
		// Keeps the popup blocker on where the browser has one
		ignoreDefaultArgs: [ '--disable-popup-blocking' ],
		args: [
			...args,
			'--incognito',
			// Links, forms and window.open() can't open new windows
			'--block-new-web-contents',
			// Pages aren't rendered ahead of time
			'--disable-features=Prerender2'
		]
	} ).
		catch( e => {
			logger.error( process.pid + ': Failed to launch the browser: ' + e.toString() );
			process.exit( EXIT_UNRESPONSIVE );
		});

	await enable_browser_request_backstop( launched );

	launched.on( 'targetcreated', target => {
		// Its requests go through the backstop, so only log it.
		if ( 'service_worker' === target.type() ) {
			logger.warn( process.pid + ': SERVICE_WORKER_STARTED: ' + strip_query( target.url() ) +
				' snapshot=' + current_snapshot );
		}
	});

	default_UA = await launched.userAgent();
	browser = launched;
	return browser;
}

function take_snapshot( p_uri, p_filename, p_width, p_height, screen_width, screen_height, scale_factor, format = DEFAULT_FORMAT, color_scheme = 'light' ) {
	let m_uri = p_uri;
	if ( ! m_uri.match( /^([a-z][a-z0-9+\-.]*):/i ) ) {
		m_uri = 'http://' + m_uri;
	}

	let parsedUri;
	try {
		parsedUri = new URL( m_uri );
	} catch ( err ) {
		parsedUri = null;
		console.error( err );
	}

	const with_credentials = has_credentials( m_uri );
	if ( ! parsedUri || ! parsedUri.host || ! parsedUri.protocol || with_credentials ) {
		saveAs( 404, p_filename );
		time_downloading = 0;
		downloading = false;
		logger.error( process.pid + ': Invalid URL: ' + loggable_url( p_uri ) + '. Saved as 404 and continued with queue.' );
		process.send({
			replytype: 'queue-del',
			workerid: process.pid,
			payload: {
				status: ( ( ! parsedUri || ! parsedUri.host || with_credentials ) ? HOST_INVALID : HOST_INVALIDSCHEMA ),
				url   : p_uri,
				file  : p_filename,
			}
		});
		return;
	}

	let redirect_uri   = m_uri;
	let redirect_count = 0;
	let block_all_code = 0;
	let error_code     = -1;
	let page_loaded    = false;
	let has_document   = false;
	let main_status    = 0;
	let kept_document  = false;
	let setup_failed   = false;

	const non_get = new_non_get_stats( strip_query( m_uri ) );

	// Logs the summary and stops counting requests towards it
	let tracking_ended = false;
	function end_non_get_tracking() {
		if ( tracking_ended ) {
			return;
		}
		tracking_ended = true;
		if ( 0 < non_get.total ) {
			const methods = [ ...non_get.methods ].map( ( [ m, c ] ) => m + '=' + c ).join( ' ' );
			const top = [ ...non_get.hosts ].sort( ( a, b ) => b[1] - a[1] ).slice( 0, 5 )
				.map( ( [ h, c ] ) => h + ':' + c ).join( ',' );
			logger.info( process.pid + ': NON_GET_SUMMARY: total=' + non_get.total + ' ' + methods +
				' blocked=' + non_get.blocked + ' hosts=' + non_get.hosts.size + ' top=' + top + ' snapshot=' + current_snapshot );
		}
		// Pages can still send requests while they close, after the summary.
		// Keep naming this snapshot in those log lines, but mark them as late.
		current_snapshot = current_snapshot + ' (finished)';
		current_non_get  = null;
	}

	// Logged without its query string, like the request URLs
	current_snapshot = strip_query( m_uri );
	current_non_get  = non_get;
	late_log         = new_log_counts();

	(async() => {
		if ( null === browser ) {
			await init_browser();
		}
		// Each snapshot gets its own context, so cookies, storage and workers
		// from one page are gone before the next.
		const context = await browser.createBrowserContext();
		try {
			const page = await context.newPage();
			page_checked_ids.clear();
			page_checked_other.clear();
			const epoch = ++page_checked_epoch;

			await page.setUserAgent( default_UA + ' WP.com mShots' );
			await page.setCacheEnabled( false );
			await page.setRequestInterception( true );
			await page.evaluateOnNewDocument( PAGE_API_REMOVAL );
			// Puppeteer emits this before it lets the worker start, and the command
			// goes out first, so it runs before the worker's own script.
			page.on( 'workercreated', worker => {
				worker.client.send( 'Runtime.evaluate', { expression: WORKER_API_REMOVAL } ).
					then( result => {
						if ( result.exceptionDetails ) {
							throw new Error( result.exceptionDetails.text );
						}
					} ).
					catch( e => {
						// A worker that has already gone needs nothing more
						if ( 'TargetCloseError' === e.name ) {
							return;
						}
						// Otherwise stop it, block the page's requests and fail the snapshot
						logger.error( process.pid + ': closing a worker that could not be set up: ' + e.toString() );
						setup_failed   = true;
						block_all_code = GENERAL_ERROR;
						worker.close().catch( () => {} );
					} );
			});

			page.setViewport( { width: p_width, height: p_height, deviceScaleFactor: scale_factor } );
			// Each call replaces the previously emulated features, so they must all be set at once
			await page.emulateMediaFeatures( [
				{ name: 'prefers-color-scheme', value: color_scheme },
				{ name: 'prefers-reduced-motion', value: 'reduce' },
			] );

			const check_page_request = request => {
				if ( 0 < block_all_code ) {
					request.abort( 'accessdenied' ).catch( () => {} );
					return;
				}
				if ( has_credentials( request.url() ) ) {
					log_request( non_get, 'debug', process.pid + ': CREDENTIALS_BLOCKED:', request.method(), strip_query( request.url() ),
						'snapshot=' + current_snapshot );
					request.abort( 'accessdenied' ).catch( () => {} );
					return;
				}
				const method = request.method();
				if ( ! is_ignored_method( method, request.hasPostData() ) ) {
					count_non_get( non_get, method, url_host( request.url() ) );

					if ( request.isNavigationRequest() ) {
						// A form submitted as a page/frame navigation: its result gets
						// rendered into the screenshot, so always log it in full.
						const blocked = should_block_non_get( true, method, request.url(), null );
						const frame   = ( request.frame() === page.mainFrame() ) ? 'main' : 'sub';
						log_request( non_get, 'warn', process.pid + ': NON_GET_NAVIGATION' + ( blocked ? ' (blocked)' : '' ) + ':', method,
							strip_query( request.url() ), 'frame=' + frame, 'snapshot=' + current_snapshot );
						if ( blocked ) {
							non_get.blocked++;
							// Cancelling a navigation that starts while the page is
							// still loading means its load event never fires.
							if ( 'main' === frame && has_document ) {
								kept_document = true;
							}
							// 'aborted' cancels the navigation and leaves the current
							// page in place; other reasons replace it with an error page.
							request.abort( 'aborted' ).catch( () => {} );
							return;
						}
					} else if ( should_block_non_get( false, method, request.url(), page_request_origin( page, request ), non_get ) ) {
						non_get.blocked++;
						log_request( non_get, 'debug', process.pid + ': NON_GET_BLOCKED:', method, strip_query( request.url() ),
							'type=' + request.resourceType(), 'snapshot=' + current_snapshot );
						request.abort( 'blockedbyclient' ).catch( () => {} );
						return;
					} else if ( BLOCK_ALL === BLOCK_NON_GET ) {
						log_request( non_get, 'debug', process.pid + ': NON_GET_ALLOWED:', method, strip_query( request.url() ),
							'type=' + request.resourceType(), 'snapshot=' + current_snapshot );
					}
				}
				_blacklist.allowHost( request.url(), guarded( request, function( result ) {
					if ( SUCCESS === result ) {
						// A check that ends after the next snapshot started isn't
						// carried over to it
						if ( epoch === page_checked_epoch ) {
							mark_page_checked( request );
						}
						// Headless Chromium doesn't send this client hint itself, so pages that pick their theme on the server can see it too
						if ( 'dark' === color_scheme && request.isNavigationRequest() ) {
							request.continue( { headers: { ...request.headers(), 'sec-ch-prefers-color-scheme': '"dark"' } } ).catch( () => {} );
						} else {
							request.continue().catch( () => {} );
						}
					} else {
						let reason = 'ACCESS DENIED';
						let abortReason = 'failed';
						switch ( result )  {
						case HOST_NO_DNS:
							reason = 'HOST_NO_DNS';
							abortReason = 'namenotresolved';
							break;
						case HOST_BLACKLISTED:
							reason = 'HOST_BLACKLISTED';
							abortReason = 'accessdenied';
							break;
						case HOST_IP_BLACKLISTED:
							reason = 'HOST_IP_BLACKLISTED';
							abortReason = 'accessdenied';
							break;
						case HOST_INVALIDSCHEMA:
							reason = 'HOST_INVALIDSCHEMA';
							break;
						case HOST_INVALID:
							reason = 'HOST_INVALID';
							break;
						}
						if ( ! request.url().match( /^(data:|https?:\/\/pixel.wp.com\/)/ ) ) {
							log_request( non_get, 'debug', process.pid + ': ' + reason + ':', request.method(), request.url() );
						}
						request.abort( abortReason ).catch( () => {} );
					}
				} ) );
			};

			// Never leave a request paused when checking it fails
			const guarded = ( request, check ) => ( ...args ) => {
				try {
					check( ...args );
				} catch ( e ) {
					logger.error( process.pid + ': failed to check a request: ' + e.toString() );
					request.abort( 'failed' ).catch( () => {} );
				}
			};
			await page.on( 'request', request => guarded( request, check_page_request )( request ) );

			await page.on( 'response', response => {
				const status = response.status();
				const url    = response.request().url();

				if ( response.request().isNavigationRequest() && response.frame() === page.mainFrame() ) {
					has_document = response.ok();
					main_status  = status;
				}

				if ( url == redirect_uri && ( 301 == status || 302 == status || 307 == status || 308 == status ) ) {
					redirect_count++;
					redirect_uri = response.headers().location;
					if ( redirect_count > REDIRECT_LIMIT ) {
						logger.error( process.pid + ': redirect limit for ' + p_uri + ' reached at ', redirect_uri );
						block_all_code = GENERAL_ERROR;
					}
				}
			});

			await page.on( 'load', () => {
				logger.debug( process.pid + ': loaded: ' + page.url() );
				page_loaded = true;
			});

			await page.on( 'requestfailed', request => {
				if ( 'document' == request.resourceType() && request.response() ) {
					const content_type = request.response().headers()['content-type'];
					logger.debug( process.pid + ': failed request for content type = ' + content_type );
					block_all_code = GENERAL_ERROR;
					error_code = 415; // Unsupported Media Type
					saveAsUnsupportedContent( p_filename, content_type );
				}
			});

			if ( _twitter.isTweetEmbed( m_uri ) ) {
				const success = await _twitter.takeTweetScreenshot( {
					page,
					logger,
					makeDirIfRequired,
					url: m_uri,
					filename: p_filename,
				} );

				await context.close().catch( () => {} );

				if ( success ) {
					logger.debug( process.pid + ': snapped: ' + p_uri );
				}

				let pages = await browser.pages();
				pages.forEach( function( p ) {
					p.close().catch( () => {} );
				});

				end_non_get_tracking();
				process.send({
					replytype: 'queue-del',
					workerid: process.pid,
					payload: {
						status: success && ! setup_failed ? SUCCESS : GENERAL_ERROR,
						url   : p_uri,
						file  : p_filename,
					}
				});

				time_downloading = 0;
				downloading = false;
				return;
			}

			const response = await page.goto( m_uri, { waitUntil: 'networkidle2' } ).
				catch( e => {
					logger.error( process.pid + ': Failed to load ' + m_uri + ': ' + e.toString() );
					if ( -1 !== e.toString().indexOf( 'ERR_ACCESS_DENIED' ) ) {
						error_code = 403;
					} else if ( -1 !== e.toString().indexOf( 'Error: Navigation Timeout Exceeded' ) ) {
						error_code = 0;
					}
				});

			if ( ! setup_failed && ( response && response.ok() || page_loaded || kept_document ) ) {
				await new Promise( r => setTimeout( r, 2000 ) );
				// A worker can fail to be set up during the wait too
				if ( setup_failed ) {
					throw new Error( 'a worker could not be set up' );
				}
				makeDirIfRequired( _path.dirname( p_filename ) );

				// Backwards compatibility requires we continue to allow
				// screenshots longer than the target.
				//
				// However, as we support longer pages guessing the wrong
				// length becomes uglier and more wasteful, so we'd like
				// to limit the clip length to the screen size.
				//
				// Prior to an actual `/mshots/v2/` bump we can compromise by
				// limiting to the document height only on requests that have
				// specified the new screen_width/screen_height parameter.
				let documentWidth = Number.MAX_SAFE_INTEGER;
				let documentHeight = Number.MAX_SAFE_INTEGER;
				if ( screen_width !== p_width || screen_height !== p_height ) {
					var documentSize = await page.evaluate(
						() => ( { documentWidth: document.documentElement.scrollWidth, documentHeight: document.documentElement.scrollHeight } ) );
					documentHeight = documentSize.documentHeight;
					documentWidth = documentSize.documentWidth;
				}

				const snapshotHeight = screen_height
					? Math.min( screen_height, documentHeight )
					: p_height;

				const snapshotWidth = screen_width
					? Math.min( screen_width, documentWidth )
					: p_width;

				const config = { path: p_filename, fullPage: false, type: format, clip: {
					x: 0,
					y: 0,
					width: snapshotWidth,
					height: snapshotHeight
				} }

				if ( format === DEFAULT_FORMAT ) {
					config.quality = 90;
				}

				await page.screenshot( config );

				await context.close().catch( () => {} );
				logger.debug( process.pid + ': snapped: ' + p_uri );

				let pages = await browser.pages();
				pages.forEach( function( p ) {
					p.close().catch( () => {} );
				});

				end_non_get_tracking();
				process.send({
					replytype: 'queue-del',
					workerid: process.pid,
					payload: {
						status: SUCCESS,
						url   : p_uri,
						file  : p_filename,
					}
				});

				time_downloading = 0;
				downloading = false;
				return;
			}

			await context.close().catch( () => {} );
			let pages = await browser.pages();
			pages.forEach( function( p ) {
				p.close().catch( () => {} );
			});

			let status = ( response ? response.status() : error_code );
			// The page's own status, when a cancelled form submission hid it
			if ( ! response && -1 === error_code && 400 <= main_status ) {
				status = main_status;
			}

			switch ( status ) {
				case 0:
					saveAs( 404, p_filename );
					logger.error( process.pid + ': Timed out loading ' + p_uri + '. Saved as 404.' );
					break;
				case 401:
					saveAs( 401, p_filename );
					logger.error( process.pid + ': Failed to load ' + p_uri + '. Authentication required.' );
					break;
				case 403:
					saveAs( 403, p_filename );
					logger.error( process.pid + ': Failed to load ' + p_uri + '. Access denied.' );
					break;
				case 415:
					logger.error( process.pid + ': Failed to load ' + p_uri + '. Unsupported content.' );
					break;
				case 400:
				case 404:
				case 500:
				default:
					saveAs( 404, p_filename );
					logger.error( process.pid + ': Failed to load ' + p_uri + '. Saved as 404.' );
					break;
			}

			end_non_get_tracking();
			process.send({
				replytype: 'queue-del',
				workerid: process.pid,
				payload: {
					status: ( 0 < block_all_code ? block_all_code : GENERAL_ERROR ),
					url   : p_uri,
					file  : p_filename,
				}
			});

			time_downloading = 0;
			downloading = false;
		} catch ( e ) {
			logger.error( process.pid + ': failed to snapshot ' + loggable_url( p_uri ) + ': ' + e.toString() + '. Saved as 404.' );
			await context.close().catch( () => {} );
			end_non_get_tracking();
			// As other failures are, so it is retried later rather than on every request
			saveAs( 404, p_filename );
			process.send({
				replytype: 'queue-del',
				workerid: process.pid,
				payload: {
					status: GENERAL_ERROR,
					url   : p_uri,
					file  : p_filename,
				}
			});
			time_downloading = 0;
			downloading = false;
		}
	})();
}

function makeDirIfRequired( dirname ) {
	if ( ! _fs.existsSync( dirname ) ) {
		let p = dirname.split('/');
		for ( var i = 1; i < p.length; i++) {
			let part_path = p.slice( 0, i + 1 ).join('/');
			if ( ! _fs.existsSync( part_path ) ) {
				_fs.mkdirSync( part_path )
			}
		}
	}
}

function saveAs( httpCode, filename ) {
	try {
		if ( 0 == filename.length ) {
			return;
		}

		if ( _fs.existsSync( filename ) ) {
			_fs.unlinkSync( filename );
		} else {
			makeDirIfRequired( _path.dirname( filename ) );
		}

		_fs.copyFileSync( './public_html/icons/' + httpCode + '.jpg' , filename );

		let now_sec = new Date().getTime() / 1000;
		// Set the last access time to be 1 hour less than a
		// full day, so it can get re-requested in an hour.
		let actime = now_sec - 82800;

		_fs.utimes( filename, actime, actime, () => { ; } );
	}
	catch ( Exception ) {
		logger.error( process.pid + ': exception in function saveAs( ' +
			httpCode + ', ' + filename + ' ): ' + Exception.toString() );
	}
}

function saveAsUnsupportedContent( filename, content_type ) {
	try {
		if ( 0 == filename.length ) {
			return;
		}

		makeDirIfRequired( _path.dirname( filename ) );

		if ( -1 !== content_type.indexOf( "video/" ) ) {
			if ( _fs.existsSync( filename ) ) {
				_fs.unlinkSync( filename );
			}
			_fs.copyFileSync( './public_html/icons/video.jpg' , filename );
		} else if ( content_type.includes( "audio/" ) ) {
			if ( _fs.existsSync( filename ) ) {
				_fs.unlinkSync( filename );
			}
			_fs.copyFileSync( './public_html/icons/audio.jpg' , filename );
		} else if ( content_type.includes( "application/x-rar-compressed" ) ||
					content_type.includes( "application/x-tar" ) ||
					content_type.includes( "application/x-gtar" ) ||
					content_type.includes( "application/zip" ) ) {
			if ( _fs.existsSync( filename ) ) {
				_fs.unlinkSync( filename );
			}
			_fs.copyFileSync( './public_html/icons/archive.jpg' , filename );
		} else {
			if ( _fs.existsSync( filename ) ) {
				_fs.unlinkSync( filename );
			}
			_fs.copyFileSync( './public_html/icons/document.jpg' , filename );
		};
	}
	catch ( Exception ) {
		logger.error( process.pid + ': exception in function unsupportedContent( ' +
			filename + ', ' + content_type + ' ): ' + Exception.toString() );
	}

}

function check_site_queue() {
	if ( false === downloading ) {
		if ( reload_config ) {
			reload_config = false;
			_blacklist.loadConfig( ( err ) => {
				if ( err ) {
					logger.error( process.pid + ': blacklist reload: ' + err.message );
				} else {
					logger.debug( process.pid + ': blacklist file reloaded' );
				}
			});
		}
		if ( site_queue.length > 0 ) {
			downloading = true;
			logger.debug( process.pid + ': site queue size = ' + site_queue.length );

			var s_details = site_queue[0];
			site_queue.shift();
			logger.debug( process.pid + ': snapping: ' + loggable_url( s_details.url ) );
			take_snapshot(
				s_details.url,
				s_details.file,
				s_details.width,
				s_details.height,
				s_details.screenWidth,
				s_details.screenHeight,
				s_details.scaleFactor,
				s_details.format,
				s_details.colorScheme
			);
		}
	}
}

function shutdown() {
	running = false;
}

function reload_all_config() {
	logger.trace( 'reload_config set to true' );
	reload_config = true;
}

function add_to_queue( siteObject ) {
	site_queue.push( siteObject );
}

function process_events() {
	if ( ! running ) {
		process.exit( 0 );
	}

	if ( downloading ) {
		time_downloading++;
		if ( time_downloading >= LOAD_TIMEOUT ) {
			logger.error( process.pid + ': load timed out. Forcing exit.' );
			process.exit( EXIT_UNRESPONSIVE );
		}
	} else {
		time_downloading = 0;
		check_site_queue();
	}
}
setInterval( process_events, 1000 ).unref();

_blacklist.loadConfig( ( err ) => {
	if ( err ) {
		logger.error( process.pid + ': blacklist load: ' + err.message );
	} else {
		logger.debug( process.pid + ': blacklist file loaded' );
	}
});

const exported = {
	add_to_queue,
	shutdown,
	reload_all_config,
	init_browser,
	// for tests
	is_allowed_non_get,
	should_block_non_get,
	new_non_get_stats,
}

module.exports = exported;
