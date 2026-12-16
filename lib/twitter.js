
'use strict';

const _path = require( 'path' );

// time in milliseconds to wait after the last response before taking the screenshot
const WAIT_AFTER_RESPONSE = 1000;
const LOOP_SLEEP_TIME = 500;

// maximum waiting time in milliseconds for requests to finish
const TIMEOUT = 15000;

const sleep = timeInMs => new Promise( resolve => setTimeout( resolve, timeInMs ) );

const isTweetEmbed = url => url.startsWith( 'https://platform.twitter.com/embed/index.html?' );

const snapTweet = async ( { page, filename, logger, makeDirIfRequired } ) => {
    const elements = await page.$$( 'xpath/.//*[@id="app"]//article' );
    if ( elements.length < 1 ) {
        logger.error( `${process.pid}: xpath selector returned no elements` );
        return false;
    }
    makeDirIfRequired( _path.dirname( filename ) );
    await elements[0].screenshot( { path: filename, type: 'jpeg', quality: 90 } );
    return true;
};

const takeTweetScreenshot = async ( { page, url, filename, logger, makeDirIfRequired } ) => {
    let isTweetInfoLoaded = false;
    let lastResponseTime = Date.now();
    // Tracked by object, since several requests can share a URL
    const activeRequests = new Set();

    await page.on( 'request', request => {
        // Requests without network events, such as some beacons, never get a
        // response or a failure event, so they can't be waited for. Puppeteer
        // gives them their interception id as their id.
        const hasNetworkEvents = ! ( request.id && request.id === request._interceptionId );
        if ( isTweetInfoLoaded && hasNetworkEvents ) {
            activeRequests.add( request );
        }
    } );

    const requestFinished = request => {
        if ( activeRequests.delete( request ) ) {
            lastResponseTime = Date.now();
        }
    };

    await page.on( 'response', response => {
        const request = response.request();
        // Later tweet info requests are tracked like any other
        requestFinished( request );
        if ( request.url().startsWith( 'https://cdn.syndication.twimg.com/tweet' ) ) {
            isTweetInfoLoaded = true;
            lastResponseTime = Date.now();
        }
    } );

    // Requests that fail or are aborted (e.g. non-GET requests) never get a
    // response. A request can also fail after its response, which is harmless
    // now that each request is removed only once.
    await page.on( 'requestfailed', request => {
        requestFinished( request );
    } );

    // Chrome can finish a request without a response event (crbug.com/883475)
    await page.on( 'requestfinished', request => {
        requestFinished( request );
    } );

    const startTime = Date.now();
    let success = false;

    const response = await page.goto( url )
        .catch( e => {
            logger.error( process.pid + ': Failed to load ' + url + ': ' + e.toString() );
        } );

    if ( ! response ) {
        return false;
    }

    await ( async () => {
        while ( true ) {
            if ( isTweetInfoLoaded && activeRequests.size === 0 ) {
                const currentLastResponseTime = lastResponseTime;
                const waitingTime = currentLastResponseTime + WAIT_AFTER_RESPONSE - Date.now();

                if ( waitingTime > 0 ) {
                    await sleep( waitingTime );
                }

                // A request can start during the wait without changing lastResponseTime
                if ( currentLastResponseTime === lastResponseTime && activeRequests.size === 0 ) {
                    success = await snapTweet( { page, filename, logger, makeDirIfRequired } );
                    return;
                }
            }

            if ( Date.now() - startTime >= TIMEOUT ) {
                logger.error( `${process.pid}: Timed out waiting for requests to finish: ${url}` );
                success = false;
                return;
            }

            await sleep( LOOP_SLEEP_TIME );
        }
    } )();

    return success;
};

const exported = {
    isTweetEmbed,
    takeTweetScreenshot,
};

module.exports = exported;
