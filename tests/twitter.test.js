const { EventEmitter } = require("events");
const twitter = require("../lib/twitter.js");

const TWEET_URL = "https://platform.twitter.com/embed/index.html?id=1";
const TWEET_INFO_URL = "https://cdn.syndication.twimg.com/tweet-result?id=1";

let nextRequestId = 0;
// Requests without network events have their interception id as their id
const fakeRequest = (url, { uninstrumented = false } = {}) => {
	const id = `${++nextRequestId}`;
	return { url: () => url, id, _interceptionId: uninstrumented ? id : `interception-job-${id}` };
};

// Just enough of a puppeteer Page for takeTweetScreenshot()
function fakePage(afterTweetInfo) {
	const page = new EventEmitter();
	page.goto = async () => {
		page.emit("response", { request: () => fakeRequest(TWEET_INFO_URL) });
		afterTweetInfo(page);
		return { ok: () => true };
	};
	page.$$ = async () => [{ screenshot: async () => {} }];
	return page;
}

async function takeScreenshot(page) {
	return twitter.takeTweetScreenshot({
		page,
		url: TWEET_URL,
		filename: "/tmp/tweet.jpg",
		logger: { error() {}, debug() {} },
		makeDirIfRequired() {},
	});
}

test("takeTweetScreenshot doesn't wait for requests that failed", async () => {
	const page = fakePage((page) => {
		const request = fakeRequest("https://example.com/analytics");
		page.emit("request", request);
		page.emit("requestfailed", request);
	});
	const start = Date.now();
	expect(await takeScreenshot(page)).toBe(true);
	// well under the 15s timeout
	expect(Date.now() - start).toBeLessThan(5000);
}, 20000);

test.each([
	["with ids", () => fakeRequest("https://example.com/image.png")],
	["without ids", () => ({ url: () => "https://example.com/image.png" })],
])("takeTweetScreenshot waits for requests that get a response (%s)", async (_, makeRequest) => {
	let responseAt = Infinity;
	let screenshotAt = 0;
	const page = fakePage((page) => {
		const request = makeRequest();
		page.emit("request", request);
		setTimeout(() => {
			responseAt = Date.now();
			page.emit("response", { request: () => request });
		}, 2000);
	});
	page.$$ = async () => [{ screenshot: async () => { screenshotAt = Date.now(); } }];
	expect(await takeScreenshot(page)).toBe(true);
	expect(screenshotAt).toBeGreaterThanOrEqual(responseAt);
}, 20000);

test("takeTweetScreenshot waits for every request to a URL, even if another one failed after its response", async () => {
	let secondResponseAt = Infinity;
	let screenshotAt = 0;
	const page = fakePage((page) => {
		const first = fakeRequest("https://example.com/image.png");
		const second = fakeRequest("https://example.com/image.png");
		page.emit("request", first);
		page.emit("request", second);
		// the first request's body fails after its response arrived
		page.emit("response", { request: () => first });
		page.emit("requestfailed", first);
		setTimeout(() => {
			secondResponseAt = Date.now();
			page.emit("response", { request: () => second });
		}, 3000);
	});
	page.$$ = async () => [{ screenshot: async () => { screenshotAt = Date.now(); } }];
	expect(await takeScreenshot(page)).toBe(true);
	expect(screenshotAt).toBeGreaterThanOrEqual(secondResponseAt);
}, 20000);

test("takeTweetScreenshot waits for a request that starts after the others finished", async () => {
	let lateResponseAt = Infinity;
	let screenshotAt = 0;
	const page = fakePage((page) => {
		const failed = fakeRequest("https://example.com/analytics");
		page.emit("request", failed);
		page.emit("requestfailed", failed);
		// starts during the wait after the last request finished
		setTimeout(() => {
			const late = fakeRequest("https://example.com/late.png");
			page.emit("request", late);
			setTimeout(() => {
				lateResponseAt = Date.now();
				page.emit("response", { request: () => late });
			}, 1000);
		}, 500);
	});
	page.$$ = async () => [{ screenshot: async () => { screenshotAt = Date.now(); } }];
	expect(await takeScreenshot(page)).toBe(true);
	expect(screenshotAt).toBeGreaterThanOrEqual(lateResponseAt);
}, 20000);

test("takeTweetScreenshot doesn't wait forever for a second tweet info request", async () => {
	const page = fakePage((page) => {
		setTimeout(() => {
			const again = fakeRequest(TWEET_INFO_URL);
			page.emit("request", again);
			setTimeout(() => page.emit("response", { request: () => again }), 300);
		}, 500);
	});
	const start = Date.now();
	expect(await takeScreenshot(page)).toBe(true);
	// well under the 15s timeout
	expect(Date.now() - start).toBeLessThan(5000);
}, 20000);

test("takeTweetScreenshot doesn't wait for requests that never get network events", async () => {
	const page = fakePage((page) => {
		page.emit("request", fakeRequest("https://example.com/beacon", { uninstrumented: true }));
	});
	const start = Date.now();
	expect(await takeScreenshot(page)).toBe(true);
	// well under the 15s timeout
	expect(Date.now() - start).toBeLessThan(5000);
}, 20000);

test("takeTweetScreenshot counts a request as done when it finishes without a response", async () => {
	const page = fakePage((page) => {
		const request = fakeRequest("https://example.com/image.png");
		page.emit("request", request);
		page.emit("requestfinished", request);
	});
	const start = Date.now();
	expect(await takeScreenshot(page)).toBe(true);
	expect(Date.now() - start).toBeLessThan(5000);
}, 20000);
