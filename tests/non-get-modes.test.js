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

// one non-GET subresource request, then a non-GET navigation
const PAGE = `<html><body>
	<form id="f" method="POST" action="/sink/form"><input name="u" value="x"></form>
	<script>
		fetch('/sink/fetch-post', { method: 'POST', body: 'x' }).catch(() => {});
		setTimeout(() => document.getElementById('f').submit(), 200);
	</script>
</body></html>`;

let received = [];
const app = express();
app.use((req, res, next) => {
	received.push(`${req.method} ${req.originalUrl}`);
	next();
});
app.get("/page.html", (req, res) => res.type("text/html").send(PAGE));
app.all("/sink/*path", (req, res) => res.send("ok"));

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
	[ "navigation", [ "POST /sink/fetch-post" ] ],
	[ "NONE", [ "POST /sink/fetch-post", "POST /sink/form" ] ],
	[ "0", [ "POST /sink/fetch-post", "POST /sink/form" ] ],
	[ "all", [] ],
	[ "unexpected", [] ],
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
		await new Promise((resolve) => {
			mockSend.mockImplementationOnce(resolve);
			snapshot.add_to_queue({ url: BASE + "/page.html", file: tempFile, width: 1280, height: 720 });
		});
		await new Promise((r) => setTimeout(r, 500));
		expect(nonGets()).toEqual(expected);
	}, 15000);
});
