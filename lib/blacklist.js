
'use strict';

const _dns    = require( 'dns' );
const _net    = require( 'net' );
const _fs     = require( 'fs' );
const _log4js = require( 'log4js' );
const logger  = _log4js.getLogger( 'blacklog' );

const SUCCESS             = 0;
const HOST_NO_DNS         = 1;
const HOST_BLACKLISTED    = 2;
const HOST_IP_BLACKLISTED = 3;
const HOST_INVALIDSCHEMA  = 4;
const HOST_INVALID        = 5;

_log4js.configure( {
	appenders: {
		"app": {
			'type'      : 'file',
			'filename'  : 'logs/blacklist.log',
			'maxLogSize': 10485760,
			'numBackups': 10,
			},
		},
		"categories": {
			"default": { "appenders": [ "app" ], "level": "DEBUG" }
		}
	});

_log4js.PatternLayout = '%d{HH:mm:ss,SSS} p m';

const CONFIG_FILE = 'config/blacklist.dat';

// These DNS lookups only gate the request, whereas Chromium resolves the name again itself
// The timeout is only a starting value: after a few answers c-ares waits 5x the average latency
// instead (250ms at least, doubling per try), so slow first lookups need the extra tries
const DNS_TIMEOUT_MS = 3000;
const DNS_TRIES      = 5;
const resolver       = new _dns.Resolver( { timeout: DNS_TIMEOUT_MS, tries: DNS_TRIES } );

// Special-purpose ranges (RFC 6890 and successors) that a public website never uses. These are
// built in and always enforced, so a deployment with an old or customised config/blacklist.dat
// doesn't lose them after migratuing awau from ip.isPrivate(); the config file entries add to them
// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) are matched against the IPv4 rules by BlockList
const reserved = new _net.BlockList();
[
	[ '0.0.0.0', 8 ],         // "this network"
	[ '10.0.0.0', 8 ],        // private
	[ '100.64.0.0', 10 ],     // shared address space / carrier-grade NAT
	[ '127.0.0.0', 8 ],       // loopback
	[ '169.254.0.0', 16 ],    // link-local, incl. cloud metadata
	[ '172.16.0.0', 12 ],     // private
	[ '192.0.0.0', 24 ],      // IETF protocol assignments
	[ '192.0.2.0', 24 ],      // documentation
	[ '192.88.99.0', 24 ],    // 6to4 relay anycast (deprecated)
	[ '192.168.0.0', 16 ],    // private
	[ '198.18.0.0', 15 ],     // benchmarking
	[ '198.51.100.0', 24 ],   // documentation
	[ '203.0.113.0', 24 ],    // documentation
	[ '224.0.0.0', 4 ],       // multicast
	[ '240.0.0.0', 4 ],       // reserved and limited broadcast
].forEach( ( [ net, prefix ] ) => reserved.addSubnet( net, prefix, 'ipv4' ) );
[
	[ '::', 96 ],             // unspecified, loopback and IPv4-compatible
	[ '::ffff:0:0:0', 96 ],   // SIIT IPv4-translated (RFC 2765)
	[ '64:ff9b:1::', 48 ],    // local-use NAT64 (RFC 8215); the embedded IPv4 position is operator-defined
	[ '100::', 64 ],          // discard-only
	[ '2001::', 23 ],         // IETF protocol assignments, incl. Teredo and benchmarking
	[ '2001:db8::', 32 ],     // documentation
	[ '2002::', 16 ],         // 6to4, embeds an arbitrary IPv4 address
	[ '3fff::', 20 ],         // documentation (RFC 9637)
	[ 'fc00::', 7 ],          // unique local
	[ 'fe80::', 10 ],         // link-local
	[ 'fec0::', 10 ],         // site-local (deprecated)
	[ 'ff00::', 8 ],          // multicast
].forEach( ( [ net, prefix ] ) => reserved.addSubnet( net, prefix, 'ipv6' ) );

// Well-known NAT64 prefix (RFC 6052): the last 32 bits are the IPv4 destination, so judge
// that address against the rules instead of the prefix. Blocking the whole prefix would
// refuse every IPv4-only site on an IPv6-only host behind DNS64.
const nat64 = new _net.BlockList();
nat64.addSubnet( '64:ff9b::', 96, 'ipv6' );

var configured = new _net.BlockList();
var hostnames  = [];
var loaded     = false;

function normalizeHostname( hostname ) {
	return hostname.toLowerCase().replace( /\.$/, '' );
}

// Expands an IPv6 address (already validated by net.isIP) into its eight 16-bit groups.
function ipv6Groups( address ) {
	address = address.split( '%' )[0];
	let dotted = address.match( /^(.*:)(\d+\.\d+\.\d+\.\d+)$/ );
	if ( dotted ) {
		let o = dotted[2].split( '.' ).map( Number );
		address = dotted[1] + ( ( o[0] << 8 ) | o[1] ).toString( 16 ) + ':' + ( ( o[2] << 8 ) | o[3] ).toString( 16 );
	}
	let [ head, tail ] = address.split( '::' );
	let left  = head ? head.split( ':' ) : [];
	let right = ( undefined !== tail && tail ) ? tail.split( ':' ) : [];
	let fill  = undefined === tail ? [] : new Array( 8 - left.length - right.length ).fill( '0' );
	return left.concat( fill, right ).map( ( group ) => parseInt( group, 16 ) );
}

// Parses the blacklist file. Invalid lines are reported rather than thrown, so a typo can't
// take the worker down from inside the readFile callback.
function parseConfig( text ) {
	let result = {
		configured: new _net.BlockList(),
		hostnames : [],
		errors    : [],
	};

	text.split( '\n' ).forEach( function( line, index ) {
		line = line.trim();
		if ( '' == line || line.match( /^#/ ) ) {
			return;
		}
		let fail = ( message ) => result.errors.push( { line: index + 1, text: line, message } );

		let parts  = line.split( '/' );
		let family = _net.isIP( parts[0] );

		if ( ! family ) {
			if ( parts.length > 1 || /\s/.test( line ) ) {
				return fail( 'not an IP address, CIDR subnet or hostname' );
			}
			result.hostnames.push( normalizeHostname( line ) );
			return;
		}

		let type = `ipv${family}`;
		if ( 1 === parts.length ) {
			result.configured.addAddress( parts[0], type );
			return;
		}
		if ( 2 !== parts.length || ! /^\d+$/.test( parts[1] ) ) {
			return fail( 'invalid CIDR prefix' );
		}
		let prefix = Number( parts[1] );
		if ( prefix > ( 4 === family ? 32 : 128 ) ) {
			return fail( 'CIDR prefix out of range' );
		}
		result.configured.addSubnet( parts[0], prefix, type );
	});

	return result;
}

// Loads config/blacklist.dat. On the first load, valid entries are applied and invalid ones
// are logged and skipped. On a reload, any invalid entry (or an unreadable file) rejects the
// whole reload and the last good rules stay in force.
// callback( err ): err is null when the file was applied cleanly.
function loadConfig( callback ) {
	let done = ( err ) => {
		if ( callback ) {
			callback( err );
		}
	};

	_fs.readFile( CONFIG_FILE, ( err, data ) => {
		if ( err ) {
			logger.error( `${process.pid}: failed to load the blacklist: ${err}` );
			if ( ! loaded ) {
				process.exit( 0 );
			}
			logger.error( `${process.pid}: keeping the previous blacklist rules` );
			return done( err );
		}

		let parsed = parseConfig( data.toString() );
		parsed.errors.forEach( ( e ) => {
			logger.error( `${process.pid}: ${CONFIG_FILE} line ${e.line}: ${e.message}: ${e.text}` );
		});

		if ( parsed.errors.length && loaded ) {
			logger.error( `${process.pid}: blacklist reload rejected, keeping the previous rules` );
			return done( new Error( `${parsed.errors.length} invalid entries in ${CONFIG_FILE}; reload rejected` ) );
		}

		configured = parsed.configured;
		hostnames  = parsed.hostnames;
		loaded     = true;

		if ( parsed.errors.length ) {
			return done( new Error( `${parsed.errors.length} invalid entries in ${CONFIG_FILE} were skipped` ) );
		}
		done( null );
	});
}

function allowAddress( address ) {
	// Drop URL brackets and any IPv6 zone ID (fe80::1%eth0); neither changes the address
	address = String( address ).replace( /^\[(.*)\]$/, '$1' ).replace( /%.*$/, '' );
	let family = _net.isIP( address );
	if ( ! family ) {
		return HOST_IP_BLACKLISTED;
	}
	// Fail closed until the configured rules have been loaded
	if ( ! loaded ) {
		return HOST_IP_BLACKLISTED;
	}
	let type = `ipv${family}`;
	if ( reserved.check( address, type ) ) {
		return HOST_IP_BLACKLISTED;
	}
	// Configured rules see the address as given, so explicit NAT64 entries still apply
	if ( configured.check( address, type ) ) {
		logger.debug( `${process.pid}: IP blacklist match ${address}` );
		return HOST_IP_BLACKLISTED;
	}
	if ( 6 === family && nat64.check( address, type ) ) {
		let groups = ipv6Groups( address );
		return allowAddress( [ groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff ].join( '.' ) );
	}
	return SUCCESS;
}

// Resolves A and AAAA records. A family with no records is fine; any other failure
// (SERVFAIL, timeout, refused...) fails the whole lookup, because Chromium resolves the
// name independently and could connect to an address we never got to check.
// callback( err, addresses )
function resolveAll( hostname, callback ) {
	let pending   = 2;
	let failure   = null;
	let addresses = [];
	let done = ( err, records ) => {
		if ( err ) {
			// NODATA is the only answer meaning "no records of this type". NXDOMAIN applies to the
			// whole name (RFC 2308), so NXDOMAIN alongside records for the other family is
			// inconsistent and fails the lookup like any other error.
			if ( _dns.NODATA !== err.code ) {
				failure = failure || err;
			}
		} else if ( records ) {
			addresses = addresses.concat( records );
		}
		if ( 0 === --pending ) {
			callback( failure, failure ? [] : addresses );
		}
	};
	resolver.resolve4( hostname, done );
	resolver.resolve6( hostname, done );
}

function allowHost( hostname, callback ) {
	let parsedUrl;
	try {
		parsedUrl = new URL( hostname );
	} catch ( err ) {
		console.error( err );
		return callback( HOST_INVALID );
	}

	if ( ! parsedUrl.hostname || ! parsedUrl.protocol ) {
		return callback( ( ! parsedUrl.host ? HOST_INVALID : HOST_INVALIDSCHEMA ) );
	}

	// Fail closed until the configured rules have been loaded
	if ( ! loaded ) {
		return callback( HOST_BLACKLISTED );
	}

	let host = normalizeHostname( parsedUrl.hostname.replace( /^\[(.*)\]$/, '$1' ) );

	// localhost and *.localhost resolve to loopback without performing DNS lookups
	if ( host.match( /(^|\.)localhost$/ ) ) {
		return callback( HOST_BLACKLISTED );
	}

	if ( hostnames.includes( host ) ) {
		if ( 'pixel.wp.com' != host ) {
			logger.debug( `${process.pid}: hostname match ${host}` );
		}
		return callback( HOST_BLACKLISTED );
	}

	if ( _net.isIP( host ) ) {
		return callback( allowAddress( host ) );
	}

	resolveAll( host, ( err, addresses ) => {
		if ( err ) {
			logger.debug( `${process.pid}: DNS lookup failed for ${host}: ${err.code || err}` );
			return callback( HOST_NO_DNS );
		}
		if ( 0 === addresses.length ) {
			return callback( HOST_NO_DNS );
		}
		let disallow = SUCCESS;
		addresses.some( function( address ) {
			disallow = allowAddress( address );
			return SUCCESS !== disallow;
		});
		return callback( disallow );
	});
}

const exported = {
	loadConfig,
	allowHost,
	allowAddress,
}

module.exports = exported;
