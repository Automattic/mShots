// mock this module because it disallows screen-shooting localhost; paths
// under /denied/ stand in for blacklisted hosts
jest.mock("../lib/blacklist.js", () => ({
  loadConfig() {},
  allowHost(url, callback) {
    if (url.includes("/broken/")) throw new Error("lookup failed");
    callback(url.includes("/denied/") ? 2 : 0);
  },
}));

// these tests are for the default mode
delete process.env.MSHOTS_BLOCK_NON_GET;
const snapshot = require("../lib/snapshot.js");
const tmp = require("tmp");
const fs = require("fs");
const express = require("express");
const sharp = require("sharp");

// snapshot.test.js uses port 3000 and Jest runs test files in parallel
const PORT = 3001;
const BASE = `http://localhost:${PORT}`;

const WORKER = `
	fetch('/sink/worker-post', { method: 'POST', body: 'x' }).catch(() => {});
`;

const SPECULATION = (name) => JSON.stringify({
	prefetch: [{ urls: [`/sink/prefetch-${name}`, `http://127.0.0.1:${PORT}/sink/prefetch-other-${name}`], eagerness: "immediate" }],
	prerender: [{ urls: [`/sink/prerender-${name}`], eagerness: "immediate" }],
});

const PAGES = {
	// fetch() and sendBeacon() from the page
	"/page-post.html": `<script>
		fetch('/sink/fetch-post', { method: 'POST', body: 'x' }).catch(() => {});
		navigator.sendBeacon('/sink/beacon', 'x');
	</script>`,
	// HEAD and OPTIONS without a body (as CORS preflights send) are allowed
	"/head-options.html": `<script>
		fetch('/sink/head', { method: 'HEAD' }).catch(() => {});
		fetch('/sink/options', { method: 'OPTIONS' }).catch(() => {});
	</script>`,
	// OPTIONS is allowed for CORS preflights, but not with a body
	"/options.html": `<script>
		fetch('/sink/options', { method: 'OPTIONS', body: 'x' }).catch(() => {});
	</script>`,
	// from new windows, and a service worker one registers
	"/popup.html": `<a id="a" href="/popup-target.html" target="_blank">x</a>
		<form id="f" action="/popup-target.html" target="_blank"></form>
		<form id="p" method="POST" action="/popup-target.html" target="_blank"><input name="u" value="x"></form>
		<script>
		window.open('/popup-target.html');
		document.getElementById('a').click();
		document.getElementById('f').submit();
		document.getElementById('p').submit();
	</script>`,
	"/popup-target.html": `<script>
		fetch('/sink/popup-post', { method: 'POST', body: 'x' }).catch(() => {});
		navigator.serviceWorker.register('/sw.js').catch(() => {});
	</script>`,
	// a named window opened by a link, then scripted with a javascript: link
	"/popup-script.html": `<a id="a" target="w" href="about:blank">a</a>
		<a id="b" target="w" href="javascript:opener.fromNewWindow = 1; void 0">b</a>
		<a id="c" target="_blank" rel="noopener" href="/popup-target.html">c</a>
		<script>
		document.getElementById('a').click();
		document.getElementById('c').click();
		setTimeout(() => {
			document.getElementById('b').click();
			setTimeout(() => fetch('/sink/popup-script?' + typeof fromNewWindow), 300);
		}, 300);
	</script>`,
	// from a shared worker
	"/shared-worker.html": `<script>
		new SharedWorker('/worker.js');
	</script>`,
	// from a dedicated worker
	"/worker-post.html": `<script>
		new Worker('/worker.js');
	</script>`,
	// a request sent while the page closes still goes through the blacklist
	"/unload-denied.html": `<script>
		addEventListener('pagehide', () => fetch('/denied/pagehide', { keepalive: true }));
	</script>`,
	// asks for other pages to be loaded ahead of time, in each way a page can
	"/speculation.html": `<script type="speculationrules">${SPECULATION("static")}</script>
		<script>
		const s = document.createElement('script');
		s.type = 'speculationrules';
		s.textContent = '${SPECULATION("dynamic")}';
		document.head.appendChild(s);
		</script>`,
	// allowed requests that are redirected somewhere that isn't allowed
	"/challenge-redirect.html": `<script>
		fetch('/cdn-cgi/challenge-platform/h/b/redirect-other', { method: 'POST', body: 'x' }).catch(() => {});
		fetch('/cdn-cgi/challenge-platform/h/b/redirect-same', { method: 'POST', body: 'x' }).catch(() => {});
	</script>`,
	// the same, from inside other elements
	"/speculation-nested.html": `<script>
		const rules = () => {
			const s = document.createElement('script');
			s.type = 'speculationrules';
			s.textContent = '${SPECULATION("nested")}';
			return s;
		};
		const wrapper = document.createElement('div');
		wrapper.appendChild(rules());
		document.body.appendChild(wrapper);
		const host = document.createElement('div');
		document.body.appendChild(host);
		host.attachShadow({ mode: 'closed' }).appendChild(rules());
		</script>`,
	// the same, after changing the globals and prototypes a page can change
	"/speculation-clobbered.html": `<script>
		const remove = Element.prototype.remove;
		Element.prototype.remove = function() {};
		Element.prototype.getAttribute = function() { return ''; };
		Element.prototype.querySelectorAll = function() { return []; };
		NodeList.prototype.item = function() { return null; };
		Object.defineProperty(MutationRecord.prototype, 'addedNodes', { get() { return []; } });
		String.prototype.trim = function() { return ''; };
		window.HTMLScriptElement = function() {};
		window.Element = function() {};
		const s = document.createElement('script');
		s.type = 'speculationrules';
		s.textContent = '${SPECULATION("clobbered")}';
		document.head.appendChild(s);
		</script>`,
	// the same, from a shadow root the parser attaches
	"/speculation-declarative.html": `<div><template shadowrootmode="open">
		<script type="speculationrules">${SPECULATION("declarative")}</script>
		</template></div>`,
	// the same, from a shadow root inside another one
	"/speculation-declarative-nested.html": `<div><template shadowrootmode="open"><p><template shadowrootmode="open">
		<script type="speculationrules">${SPECULATION("declarative-nested")}</script>
		</template></p></template></div>`,
	// asks for a page to be rendered ahead of time, from markup scripts can't see
	"/prerender.html": `<div><template shadowrootmode="closed">
		<script type="speculationrules">{"prerender":[{"urls":["/prerendered.html"],"eagerness":"immediate"}]}</script>
		</template></div>`,
	"/prerendered.html": `<script>fetch('/sink/prerendered-ran');</script>`,
	// more verification requests than any bot check needs
	"/challenge-many.html": `<script>
		for (let i = 0; i < 30; i++) {
			fetch('/cdn-cgi/challenge-platform/h/b/many', { method: 'POST', body: 'x' }).catch(() => {});
		}
	</script>`,
	// verification requests sent while the page goes to the next one
	"/challenge-unload.html": `<script>
		addEventListener('pagehide', () => {
			for (let i = 0; i < 3; i++) navigator.sendBeacon('/cdn-cgi/challenge-platform/h/b/unload', 'x');
		});
		setTimeout(() => location.href = '/iframe-content.html', 100);
	</script>`,
	// a page with no root element, which the page's size can't be read from
	"/no-root.html": `<script>document.documentElement.remove();</script>`,
	// goes to, and loads, URLs with a user name and password in them
	"/credentials.html": `<iframe src="http://admin:right@localhost:${PORT}/secret?iframe"></iframe>
		<img src="http://admin:right@localhost:${PORT}/secret?img">
		<script>setTimeout(() => location.href = 'http://admin:right@localhost:${PORT}/secret?navigation', 100);</script>`,
	// many requests that are blocked
	"/many-blocked.html": `<script>
		for (let i = 0; i < 300; i++) fetch('/sink/many-blocked', { method: 'POST', body: 'x' }).catch(() => {});
	</script>`,
	// the same, then a form submission
	"/many-blocked-then-form.html": `<form id="f" method="POST" action="/sink/form"></form><script>
		for (let i = 0; i < 300; i++) fetch('/sink/many-blocked', { method: 'POST', body: 'x' }).catch(() => {});
		setTimeout(() => document.getElementById('f').submit(), 300);
	</script>`,
	// leaves a cookie, stored data and a cached response behind, then reports what it found
	"/state.html": `<script>
		const found = [document.cookie, localStorage.getItem('seen')].filter(Boolean);
		document.cookie = 'seen=1; max-age=3600';
		localStorage.setItem('seen', '1');
		fetch('/sink/state?' + found.join(','));
	</script>`,
	// a request whose check fails
	"/broken.html": `<script>fetch('/broken/in-page').catch(() => {});</script>`,
	// a request sent while the page closes, whose check fails
	"/unload-broken.html": `<script>
		addEventListener('pagehide', () => fetch('/broken/pagehide', { keepalive: true }));
	</script>`,
	// reports whether dedicated workers, nested and module ones included, see WebSocket
	"/worker-apis.html": `<script>
		new Worker('/worker-apis.js');
		new Worker('/worker-apis.js?module', { type: 'module' });
		new Worker('/worker-apis.js?nest');
	</script>`,
	// bot-check verification requests are allowed
	"/challenge.html": `<script>
		for (const path of [
			'/cdn-cgi/challenge-platform/h/b/flow',
			'/_Incapsula_Resource?SWKMTFSR=1',
			'/abc123/xhr/api/v2/collector',
			'/.well-known/vercel/security/request-challenge',
		]) {
			fetch(path, { method: 'POST', body: 'x' }).catch(() => {});
		}
		fetch('/sink/fetch-post', { method: 'POST', body: 'x' }).catch(() => {});
		// only POST, only the exact paths, and only on the frame's own origin
		fetch('/cdn-cgi/challenge-platform/h/b/put', { method: 'PUT', body: 'x' }).catch(() => {});
		fetch('/_Incapsula_Resource_x', { method: 'POST', body: 'x' }).catch(() => {});
		fetch('/abc123/xhr/api/v2/collector-x', { method: 'POST', body: 'x' }).catch(() => {});
		fetch('http://127.0.0.1:${PORT}/cdn-cgi/challenge-platform/h/b/cross-origin', { method: 'POST', mode: 'no-cors', body: 'x' }).catch(() => {});
	</script>`,
	// only the page's own origin can POST to a challenge path, not a frame from another one
	"/challenge-iframe.html": `<iframe src="http://127.0.0.1:${PORT}/challenge-iframe-content.html"></iframe>
		<iframe srcdoc="<script>fetch('/cdn-cgi/challenge-platform/h/b/srcdoc', { method: 'POST', body: 'x' })</script>"></iframe>`,
	"/challenge-iframe-content.html": `<script>
		fetch('/cdn-cgi/challenge-platform/h/b/iframe', { method: 'POST', body: 'x' }).catch(() => {});
		new Worker(URL.createObjectURL(new Blob([
			"fetch(self.location.origin + '/cdn-cgi/challenge-platform/h/b/iframe-worker', { method: 'POST', body: 'x' })"
		])));
		fetch('http://localhost:${PORT}/cdn-cgi/challenge-platform/h/b/iframe-cross-origin', { method: 'POST', mode: 'no-cors', body: 'x' }).catch(() => {});
	</script>`,
	// a cross-origin iframe still loads
	"/iframe.html": `<iframe src="http://127.0.0.1:${PORT}/iframe-content.html"></iframe>`,
	"/iframe-content.html": `<script>
		const seen = ['WebSocketStream', 'WebTransport', 'RTCPeerConnection', 'SharedWorker']
			.filter((name) => typeof window[name] !== 'undefined');
		if ('serviceWorker' in navigator) seen.push('serviceWorker');
		if (open() !== null) seen.push('open');
		new WebSocket('ws://' + location.host + '/sink/ws-iframe').onclose = () => fetch('/sink/iframe-ran?' + seen.join(','));
	</script>`,
	// beacons sent while the page closes
	"/unload-beacon.html": `<script>
		addEventListener('pagehide', () => navigator.sendBeacon('/sink/pagehide-beacon', 'x'));
		addEventListener('visibilitychange', () => navigator.sendBeacon('/sink/visibility-beacon', 'x'));
	</script>`,
	// reports which of the removed APIs a page and an about:blank iframe still see,
	// and whether their WebSocket connects
	"/apis.html": `<script>
		const ifr = document.createElement('iframe');
		document.body.appendChild(ifr);
		const seen = {};
		for (const [where, w] of [['top', window], ['iframe', ifr.contentWindow]]) {
		for (const name of ['WebSocketStream', 'WebTransport', 'RTCPeerConnection', 'SharedWorker']) {
			if (typeof w[name] !== 'undefined') seen[where + '.' + name] = 1;
		}
		seen[where + '.WebSocket never closed'] = 1;
		const socket = new w.WebSocket('/sink/ws-' + where);
		if (!socket.url.startsWith('ws://')) seen[where + '.WebSocket url'] = 1;
		socket.onopen = () => seen[where + '.WebSocket opened'] = 1;
		socket.onerror = (event) => {
			if (event.target !== socket || event.currentTarget !== socket) seen[where + '.WebSocket event target'] = 1;
			throw new Error('thrown by a handler');
		};
		socket.onclose = () => delete seen[where + '.WebSocket never closed'];
		if ('serviceWorker' in w.navigator) seen[where + '.serviceWorker'] = 1;
		if (w.open() !== null) seen[where + '.open'] = 1;
		if (w.document.open('about:blank', '_blank', '') !== null) seen[where + '.document.open'] = 1;
		}
		setTimeout(() => fetch('/sink/apis?' + Object.keys(seen).join(',')), 300);
	</script>`,
	// a form that submits itself as soon as the page loads
	// the same, submitted while the page is still being parsed
	"/autosubmit-now.html": `<style>html, body { margin: 0; background: rgb(0, 0, 255); }</style>
		<form id="f" method="POST" action="/sink/form"><input name="u" value="x"></form>
		<script>document.getElementById('f').submit();</script>
		<p>rest of the page</p>`,
	"/autosubmit.html": `<style>html, body { margin: 0; background: rgb(0, 0, 255); }</style>
		<form id="f" method="POST" action="/sink/form"><input name="u" value="x"></form>
		<script>setTimeout(() => document.getElementById('f').submit(), 100);</script>`,
};

// an SVG opened as a document, which can run scripts and submit forms
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:h="http://www.w3.org/1999/xhtml" width="200" height="100">
	<foreignObject width="200" height="100">
		<h:form id="f" method="POST" action="/sink/svg-form"><h:input name="u" value="x"/></h:form>
	</foreignObject>
	<script>
		fetch('/sink/svg-fetch-post', { method: 'POST', mode: 'no-cors', body: 'x' }).catch(() => {});
		navigator.sendBeacon('/sink/svg-beacon', 'x');
		setTimeout(() => document.getElementById('f').submit(), 100);
	</script>
</svg>`;

let received = [];
const app = express();
let authorized = [];
app.use((req, res, next) => {
  received.push(`${req.method} ${req.originalUrl}`);
  if (req.headers.authorization) authorized.push(req.originalUrl);
  next();
});
app.get("/secret", (req, res) => res.status(401).set("WWW-Authenticate", 'Basic realm="x"').send("no"));
app.get("/document.svg", (req, res) => res.type("image/svg+xml").send(SVG));
app.get("/worker-apis.js", (req, res) => res.type("text/javascript").send(`
	if (location.search === '?nest') new Worker('/worker-apis.js?nested');
	new WebSocket('ws://' + location.host + '/sink/ws-worker').onclose = () =>
		fetch('/sink/worker-apis' + location.search + '?' + typeof WebSocketStream + ',' + typeof WebTransport);
`));
app.get("/worker.js", (req, res) => res.type("text/javascript").send(WORKER));
// an error page that submits a form as soon as it loads
app.get("/autosubmit-403.html", (req, res) => res.status(403).type("text/html").send(
	`<form id="f" method="POST" action="/sink/form"></form><script>document.getElementById('f').submit();</script>`));
app.get("/speculation-header.html", (req, res) => res.set("Speculation-Rules", '"/speculation-rules.json"').type("text/html").send("<p>x</p>"));
app.get("/speculation-rules.json", (req, res) => res.type("application/speculationrules+json").send(SPECULATION("header")));
app.get("/sw.js", (req, res) => res.type("text/javascript").send(
  "fetch('/sink/sw-post', { method: 'POST', body: 'x' }).catch(() => {});"));
for (const [path, body] of Object.entries(PAGES)) {
  app.get(path, (req, res) => res.type("text/html").send(`<html><body>${body}</body></html>`));
}
app.all("/cdn-cgi/challenge-platform/h/b/redirect-:where", (req, res) => res.redirect(307,
	("other" === req.params.where ? `http://127.0.0.1:${PORT}` : "") + "/sink/redirected-" + req.params.where));
app.all(["/cdn-cgi/*path", "/_Incapsula_Resource", "/abc123/*path", "/.well-known/*path"], (req, res) => res.send("ok"));
app.all("/sink/*path", (req, res) => res.send("ok"));

let browser;
let staticServer;
let tempFile;
let mockSend;

beforeAll(async () => {
	staticServer = app.listen(PORT);
	staticServer.on("upgrade", (req, socket) => {
		received.push(`WS ${req.url}`);
		socket.destroy();
	});
	browser = await snapshot.init_browser();
});

afterAll(async () => {
	staticServer.close();
	await browser.close();
});

beforeEach(() => {
	received = [];
	authorized = [];
	tempFile = tmp.fileSync().name;
	mockSend = jest.spyOn(process, "send");
});

afterEach(() => {
	fs.unlinkSync(tempFile);
	mockSend.mockRestore();
});

async function snap(path, extra = {}) {
	const result = await new Promise((resolve) => {
		mockSend.mockImplementationOnce(resolve);
		snapshot.add_to_queue({ url: BASE + path, file: tempFile, width: 1280, height: 720, ...extra });
	});
	// let anything sent late (e.g. while pages close) reach the server
	await new Promise((r) => setTimeout(r, 500));
	return result;
}

const nonGets = () => received.filter((r) => !r.startsWith("GET ") && !r.startsWith("HEAD "));

test.each([
	"/page-post.html",
	"/options.html",
	"/popup.html",
	"/shared-worker.html",
	"/worker-post.html",
	"/unload-beacon.html",
	"/document.svg",
])("no non-GET request from %s reaches the server", async (path) => {
	const result = await snap(path);
	expect(result.payload.status).toEqual(0);
	expect(nonGets()).toEqual([]);
}, 15000);

test.each(["/speculation.html", "/speculation-nested.html", "/speculation-header.html", "/speculation-clobbered.html", "/speculation-declarative.html", "/speculation-declarative-nested.html"])("%s doesn't get other pages loaded ahead of time", async (path) => {
	const result = await snap(path);
	expect(result.payload.status).toEqual(0);
	expect(received.filter((r) => r.includes("/sink/") || r.includes("rules.json"))).toEqual([]);
}, 15000);

test("an allowed request isn't followed to a URL that is not allowed", async () => {
	await snap("/challenge-redirect.html");
	expect(nonGets().sort()).toEqual([
		"POST /cdn-cgi/challenge-platform/h/b/redirect-other",
		"POST /cdn-cgi/challenge-platform/h/b/redirect-same",
	]);
}, 15000);

test("an error page that submits a form is still saved as an error", async () => {
	const result = await snap("/autosubmit-403.html");
	expect(result.payload.status).not.toEqual(0);
	expect(nonGets()).toEqual([]);
	expect(fs.readFileSync(tempFile).equals(fs.readFileSync("public_html/icons/403.jpg"))).toBe(true);
}, 15000);

test("nothing a page stores is there for the next snapshot", async () => {
	await snap("/state.html");
	await snap("/state.html");
	expect(received.filter((r) => r.startsWith("GET /sink/state"))).toEqual(["GET /sink/state?", "GET /sink/state?"]);
}, 20000);

test("a page is never rendered ahead of time", async () => {
	await snap("/prerender.html");
	expect(received.filter((r) => r.includes("/sink/"))).toEqual([]);
}, 15000);

test("new windows don't load anything", async () => {
	await snap("/popup.html");
	expect(received).not.toContain("GET /popup-target.html");
	expect(received).not.toContain("GET /popup-target.html?");
}, 15000);

test("a snapshot that fails part way is reported, and its context is closed", async () => {
	const result = await snap("/no-root.html", { screenWidth: 1000, screenHeight: 600 });
	expect(result.payload.status).not.toEqual(0);
	expect(fs.readFileSync(tempFile).equals(fs.readFileSync("public_html/icons/404.jpg"))).toBe(true);
	expect(browser.browserContexts().length).toEqual(1);
	expect((await snap("/iframe.html")).payload.status).toEqual(0);
}, 20000);

test("user names and passwords in URLs are never used", async () => {
	const logStart = fs.statSync("logs/mshots.log").size;
	const direct = await new Promise((resolve) => {
		mockSend.mockImplementationOnce(resolve);
		snapshot.add_to_queue({ url: `http://admin:right@localhost:${PORT}/secret?direct`, file: tempFile, width: 1280, height: 720 });
	});
	expect(direct.payload.status).not.toEqual(0);
	await snap("/credentials.html");
	expect(authorized).toEqual([]);
	expect(received.filter((r) => r.includes("/secret?") && !r.endsWith("?direct"))).toEqual([]);
	expect(fs.readFileSync("logs/mshots.log").subarray(logStart).toString("utf8")).not.toContain("admin:right");
}, 20000);

test("only so many lines are logged about single requests", async () => {
	const logStart = fs.statSync("logs/mshots.log").size;
	await snap("/many-blocked.html");
	const lines = fs.readFileSync("logs/mshots.log").subarray(logStart).toString("utf8").split("\n")
		.filter((line) => line.includes("snapshot=" + BASE + "/many-blocked.html"));
	expect(lines.find((line) => line.includes("NON_GET_SUMMARY"))).toMatch(/total=300 /);
	expect(lines.length).toBeLessThan(110);
}, 15000);

test("warnings aren't crowded out by other lines about single requests", async () => {
	const logStart = fs.statSync("logs/mshots.log").size;
	await snap("/many-blocked-then-form.html");
	const lines = fs.readFileSync("logs/mshots.log").subarray(logStart).toString("utf8").split("\n")
		.filter((line) => line.includes("snapshot=" + BASE + "/many-blocked-then-form.html"));
	expect(lines.filter((line) => line.includes("NON_GET_NAVIGATION (blocked)"))).toHaveLength(1);
}, 15000);

test("init_browser starts one browser, however often it is called", async () => {
	const [first, second] = await Promise.all([snapshot.init_browser(), snapshot.init_browser()]);
	expect(first).toBe(browser);
	expect(second).toBe(browser);
});

test("HEAD and OPTIONS requests without a body are allowed", async () => {
	await snap("/head-options.html");
	expect(received).toContain("HEAD /sink/head");
	expect(received).toContain("OPTIONS /sink/options");
}, 15000);

test("bot-check vendor hosts are allowed for POST over HTTPS only", () => {
	const allowed = (method, url) => snapshot.is_allowed_non_get(method, url, null);
	for (const url of [
		"https://1c5c1ecf7303.62a439d0.ap-southeast-2.token.awswaf.com/abc/verify",
		"https://1c5c1ecf7303.62a439d0.ap-southeast-2.token.awswaf.com/1c5c1ecf7303/224464cb1328/8662bb3826ff/mp_verify",
		"https://1c5c1ecf7303.62a439d0.ap-southeast-2.captcha.awswaf.com/abc/verify",
		"https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/flow",
		"https://api-js.datadome.co/js/",
		"https://collector-pxabc123.px-cloud.net/api/v2/collector",
	]) {
		expect(allowed("POST", url)).toBe(true);
		expect(allowed("PUT", url)).toBe(false);
		expect(allowed("POST", url.replace("https:", "http:"))).toBe(false);
		expect(allowed("POST", url.replace(/^(https:\/\/[^/]+)/, "$1:8443"))).toBe(false);
	}
	for (const url of [
		"https://awswaf.com.example.com/verify",
		"https://token.awswaf.com.example.com/verify",
		"https://challenges.cloudflare.com.example.com/",
		"https://api-js.datadome.co.example.com/js/",
		"https://collector-pxabc123.px-cloud.net.example.com/api/v2/collector",
		"https://1c5c1ecf7303.62a439d0.ap-southeast-2.token.awswaf.com/other",
		"https://1c5c1ecf7303.62a439d0.ap-southeast-2.token.awswaf.com/abc/verify/other",
		"https://challenges.cloudflare.com/other",
		"https://api-js.datadome.co/other",
		"https://collector-pxabc123.px-cloud.net/other",
	]) {
		expect(allowed("POST", url)).toBe(false);
	}
	// a vendor's host follows the vendor's rule, whichever origin sends the request
	const vendor = "http://challenges.cloudflare.com:8080";
	expect(snapshot.is_allowed_non_get("POST", vendor + "/cdn-cgi/challenge-platform/h/g/flow", vendor)).toBe(false);
});

test("a host is only sent so many verification requests per snapshot", async () => {
	await snap("/challenge-many.html");
	expect(nonGets().length).toEqual(20);
}, 15000);

test("verification requests sent while a page closes are sent, and counted once", async () => {
	const logStart = fs.statSync("logs/mshots.log").size;
	await snap("/challenge-unload.html");
	expect(nonGets()).toEqual(Array(3).fill("POST /cdn-cgi/challenge-platform/h/b/unload"));
	const summary = fs.readFileSync("logs/mshots.log").subarray(logStart).toString("utf8").split("\n")
		.find((line) => line.includes(`NON_GET_SUMMARY`) && line.includes("challenge-unload.html"));
	expect(summary).toMatch(/total=3 /);
}, 15000);

test("all hosts together are only sent so many verification requests per snapshot", () => {
	const stats = snapshot.new_non_get_stats();
	let allowed = 0;
	for (let i = 0; i < 60; i++) {
		const url = `https://h${i}.token.awswaf.com/abc/verify`;
		if (!snapshot.should_block_non_get(false, "POST", url, null, stats)) allowed++;
	}
	expect(allowed).toEqual(40);
});

test("requests over one limit don't count towards the other", () => {
	const stats = snapshot.new_non_get_stats();
	const send = (host, n) => {
		let allowed = 0;
		for (let i = 0; i < n; i++) {
			if (!snapshot.should_block_non_get(false, "POST", `https://${host}.token.awswaf.com/abc/verify`, null, stats)) allowed++;
		}
		return allowed;
	};
	expect(send("a", 41)).toEqual(20);
	expect(send("b", 20)).toEqual(20);
	expect(send("c", 5)).toEqual(0);
	expect(stats.allowed.get("c.token.awswaf.com")).toBeUndefined();
});

test("a new window can't run script or hand APIs back to the page", async () => {
	await snap("/popup-script.html");
	expect(received).toContain("GET /sink/popup-script?undefined");
	expect(received).not.toContain("GET /popup-target.html");
}, 15000);

test("requests sent while the page closes go through the blacklist", async () => {
	await snap("/unload-denied.html");
	expect(received.filter((r) => r.includes("/denied/"))).toEqual([]);
}, 15000);

test("bot-check verification requests are allowed", async () => {
	await snap("/challenge.html");
	expect(nonGets().sort()).toEqual([
		"POST /.well-known/vercel/security/request-challenge",
		"POST /_Incapsula_Resource?SWKMTFSR=1",
		"POST /abc123/xhr/api/v2/collector",
		"POST /cdn-cgi/challenge-platform/h/b/flow",
	]);
}, 15000);

test("bot-check requests are checked against the origin that sent them",  async () => {
	await snap("/challenge-iframe.html");
	expect(nonGets().sort()).toEqual([
		"POST /cdn-cgi/challenge-platform/h/b/srcdoc",
	]);
}, 15000);

test.each(["/broken.html", "/unload-broken.html"])("a request from %s whose check fails is not sent, and later snapshots still work", async (path) => {
	expect((await snap(path)).payload.status).toEqual(0);
	expect(received.filter((r) => r.includes("/broken/"))).toEqual([]);
	const result = await snap("/iframe.html");
	expect(result.payload.status).toEqual(0);
	expect(received).toContain("GET /sink/iframe-ran?");
}, 20000);

test("cross-origin iframes still load, with the same APIs as the page", async () => {
	await snap("/iframe.html");
	expect(received).toContain("GET /sink/iframe-ran?");
	expect(received.filter((r) => r.startsWith("WS "))).toEqual([]);
}, 15000);

test("dedicated workers don't get WebSocketStream or WebTransport, and their WebSocket never connects", async () => {
	await snap("/worker-apis.html");
	const reports = received.filter((r) => r.startsWith("GET /sink/worker-apis")).sort();
	expect(reports).toEqual([
		"GET /sink/worker-apis?module?undefined,undefined",
		"GET /sink/worker-apis?nest?undefined,undefined",
		"GET /sink/worker-apis?nested?undefined,undefined",
		"GET /sink/worker-apis?undefined,undefined",
	]);
	expect(received.filter((r) => r.startsWith("WS "))).toEqual([]);
}, 15000);

test("pages and their iframes get none of the APIs that bypass request interception", async () => {
	await snap("/apis.html");
	expect(received).toContain("GET /sink/apis?");
	expect(received.filter((r) => r.startsWith("WS "))).toEqual([]);
}, 15000);

test.each(["/autosubmit.html", "/autosubmit-now.html"])("%s keeps its own content in the screenshot", async (path) => {
	const result = await snap(path, { format: "png" });
	expect(result.payload.status).toEqual(0);
	expect(nonGets()).toEqual([]);
	const { data } = await sharp(tempFile).extract({ left: 0, top: 0, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true });
	expect([data[0], data[1], data[2]]).toEqual([0, 0, 255]);
}, 15000);
