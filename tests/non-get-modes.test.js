// mock this module because it disallows screen-shooting localhost
jest.mock("../lib/blacklist.js", () => ({
	loadConfig() {},
	allowHost(_, callback) {
		callback(0);
	},
}));

const tmp = require("tmp");
const fs = require("fs");
const express = require("express");

// snapshot.test.js and non-get-blocking.test.js use ports 3000 and 3001
const PORT = 3002;
const BASE = `http://localhost:${PORT}`;

// two non-GET subresource requests and a beacon (with fragments), a
// verification request, a POST form that
// tries to open a new window (never sent, as new windows can't open), then a
// non-GET navigation. The pagehide beacon is only sent when that navigation
// goes ahead; this page's beacon doesn't get out while it is closed
const PAGE = `<html><body>
	<form id="f" method="POST" action="/sink/form"><input name="u" value="x"></form>
	<form id="w" method="POST" action="/sink/new-window" target="_blank"><input name="u" value="x"></form>
	<script>
		fetch('/sink/fetch-post', { method: 'POST', body: 'x' }).catch(() => {});
		fetch('/sink/fetch-post#fragment', { method: 'POST', body: 'x' }).catch(() => {});
		fetch('/cdn-cgi/challenge-platform/h/b/flow', { method: 'POST', body: 'x' }).catch(() => {});
		navigator.sendBeacon('/sink/beacon#fragment', 'x');
		document.getElementById('w').submit();
		addEventListener('pagehide', () => navigator.sendBeacon('/sink/pagehide-beacon#fragment', 'x'));
		setTimeout(() => document.getElementById('f').submit(), 200);
	</script>
</body></html>`;

let received = [];
const app = express();
app.use((req, res, next) => {
	received.push(`${req.method} ${req.originalUrl}`);
	next();
});
app.get("/page-:mode.html", (req, res) => res.type("text/html").send(PAGE));
// a page whose closing beacon is redirected after a delay, and a page with no non-GET requests
app.get("/late-first.html", (req, res) => res.type("text/html").send(
	"<script>addEventListener('pagehide', () => navigator.sendBeacon('/slow-redirect', 'x'));</script>"));
app.get("/late-second.html", (req, res) => res.type("text/html").send("<p>quiet</p>"));
app.all("/slow-redirect", (req, res) => setTimeout(() => res.redirect(307, "/sink/late"), 1500));
app.all(["/sink/*path", "/cdn-cgi/*path"], (req, res) => res.send("ok"));

let staticServer;

beforeAll(() => {
	staticServer = app.listen(PORT);
});

afterAll(() => {
	staticServer.close();
});

const nonGets = () => received.filter((r) => !r.startsWith("GET ") && !r.startsWith("HEAD ")).sort();

// MSHOTS_BLOCK_NON_GET is read when lib/snapshot.js loads, so load a fresh copy for each value
describe.each([
	[ "navigation", [ "POST /cdn-cgi/challenge-platform/h/b/flow", "POST /sink/beacon", "POST /sink/fetch-post", "POST /sink/fetch-post" ] ],
	[ "NONE", [ "POST /cdn-cgi/challenge-platform/h/b/flow", "POST /sink/beacon", "POST /sink/fetch-post", "POST /sink/fetch-post", "POST /sink/form", "POST /sink/pagehide-beacon" ] ],
	[ "0", [ "POST /cdn-cgi/challenge-platform/h/b/flow", "POST /sink/beacon", "POST /sink/fetch-post", "POST /sink/fetch-post", "POST /sink/form", "POST /sink/pagehide-beacon" ] ],
	[ "all", [ "POST /cdn-cgi/challenge-platform/h/b/flow" ] ],
	[ "unexpected", [ "POST /cdn-cgi/challenge-platform/h/b/flow" ] ],
	[ "strict", [] ],
])("MSHOTS_BLOCK_NON_GET=%s", (mode, expected) => {
	let snapshot;
	let browser;
	let tempFile;
	let mockSend;

	beforeAll(async () => {
		process.env.MSHOTS_BLOCK_NON_GET = mode;
		jest.isolateModules(() => {
			snapshot = require("../lib/snapshot.js");
		});
		delete process.env.MSHOTS_BLOCK_NON_GET;
		browser = await snapshot.init_browser();
	});

	afterAll(async () => {
		await browser.close();
	});

	beforeEach(() => {
		received = [];
		tempFile = tmp.fileSync().name;
		mockSend = jest.spyOn(process, "send");
	});

	afterEach(() => {
		fs.unlinkSync(tempFile);
		mockSend.mockRestore();
	});

	test(`lets through ${expected.length ? expected.join(" and ") : "no non-GET requests"}`, async () => {
		const logStart = fs.existsSync("logs/mshots.log") ? fs.statSync("logs/mshots.log").size : 0;
		await new Promise((resolve) => {
			mockSend.mockImplementationOnce(resolve);
			snapshot.add_to_queue({ url: `${BASE}/page-${mode}.html`, file: tempFile, width: 1280, height: 720 });
		});
		await new Promise((r) => setTimeout(r, 500));
		expect(nonGets()).toEqual(expected);

		// each non-GET request is logged once, in the summary or as a late request
		const lines = fs.readFileSync("logs/mshots.log").subarray(logStart).toString("utf8").split("\n")
			.filter((line) => line.includes(`snapshot=${BASE}/page-${mode}.html`));
		const summary = lines.find((line) => line.includes("NON_GET_SUMMARY"));
		const late = lines.filter((line) => line.endsWith("(finished)"));
		expect(Number(summary.match(/total=(\d+)/)[1]) + late.length).toEqual(expected.includes("POST /sink/pagehide-beacon") ? 6 : 5);
	}, 15000);

	(mode === "NONE" ? test : test.skip)("leaves no request from a closing page to the next snapshot", async () => {
		const logStart = fs.existsSync("logs/mshots.log") ? fs.statSync("logs/mshots.log").size : 0;
		await new Promise((resolve) => {
			mockSend.mockImplementationOnce(() => {}).mockImplementationOnce(resolve);
			snapshot.add_to_queue({ url: `${BASE}/late-first.html`, file: tempFile, width: 1280, height: 720 });
			snapshot.add_to_queue({ url: `${BASE}/late-second.html`, file: tempFile, width: 1280, height: 720 });
		});
		await new Promise((r) => setTimeout(r, 1000));
		expect(nonGets()).toEqual([]);

		const lines = fs.readFileSync("logs/mshots.log").subarray(logStart).toString("utf8").split("\n")
			.filter((line) => line.includes("NON_GET_"));
		expect(lines.filter((line) => line.includes("late-second.html"))).toEqual([]);
	}, 20000);
});
