const dns = require("dns");
const fs = require("fs");
const blacklist = require("../lib/blacklist.js");

const SUCCESS = 0;
const HOST_NO_DNS = 1;
const HOST_BLACKLISTED = 2;
const HOST_IP_BLACKLISTED = 3;

// An answer for one record family: an array of addresses, null for "no records of this
// type" (NODATA), or a DNS error code such as dns.SERVFAIL.
function answer(result) {
  return (_, callback) => {
    if (Array.isArray(result)) {
      return callback(null, result);
    }
    const err = new Error(`query failed: ${result || dns.NODATA}`);
    err.code = result || dns.NODATA;
    callback(err);
  };
}

function mockDns(v4, v6) {
  return {
    resolve4: jest.spyOn(dns.Resolver.prototype, "resolve4").mockImplementation(answer(v4)),
    resolve6: jest.spyOn(dns.Resolver.prototype, "resolve6").mockImplementation(answer(v6)),
  };
}

function allowHost(url) {
  return new Promise((resolve) => blacklist.allowHost(url, resolve));
}

function loadConfig(module = blacklist) {
  return new Promise((resolve) => module.loadConfig(resolve));
}

function mockConfigFile(content) {
  return jest.spyOn(fs, "readFile").mockImplementation((_, callback) => {
    if (content instanceof Error) {
      return callback(content);
    }
    callback(null, Buffer.from(content));
  });
}

function loadConfigFrom(content, module = blacklist) {
  mockConfigFile(content);
  return loadConfig(module);
}

beforeAll(async () => {
  // The shipped config must parse cleanly
  expect(await loadConfig()).toBeNull();
});

afterEach(() => jest.restoreAllMocks());

describe("allowAddress", () => {
  test.each([
    "0.0.0.0",
    "0.1.2.3",
    "10.0.0.1",
    "100.64.0.1",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "192.88.99.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "[::1]",
    "::127.0.0.1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:a9fe:a9fe",
    "::ffff:0:127.0.0.1",
    "64:ff9b::7f00:1",
    "64:ff9b::7f00:1%eth0",
    "64:ff9b::127.0.0.1%eth0",
    "64:ff9b:0:0:0:0:127.0.0.1%eth0",
    "64:ff9b::10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b:1::1",
    "2001:0:4136:e378:8000:63bf:80ff:fffe",
    "2001:2::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "3fff::1",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fe80::1%eth0",
    "ff02::1",
    "not-an-ip",
    "",
  ])("rejects %s", (address) => {
    expect(blacklist.allowAddress(address)).toEqual(HOST_IP_BLACKLISTED);
  });

  test.each([
    "8.8.8.8",
    "192.0.78.9",
    "2001:4860:4860::8888",
    "2606:4700:4700::1111",
    "::ffff:8.8.8.8",
    "64:ff9b::808:808",
    "64:ff9b::8.8.8.8",
  ])("allows %s", (address) => {
    expect(blacklist.allowAddress(address)).toEqual(SUCCESS);
  });
});

describe("allowHost", () => {
  test("rejects literal loopback addresses in any notation", async () => {
    for (const url of [
      "http://127.0.0.1:7777/",
      "http://127.0.0.1.:7777/",
      "http://127.1:7777/",
      "http://0x7f.1:7777/",
      "http://2130706433:7777/",
      "http://0.0.0.0:7777/",
      "http://[::1]:7777/",
      "http://[::ffff:127.0.0.1]:7777/",
      "http://[64:ff9b::7f00:1]:7777/",
    ]) {
      expect([url, await allowHost(url)]).toEqual([url, HOST_IP_BLACKLISTED]);
    }
  });

  test("rejects localhost names without a DNS lookup", async () => {
    const dnsMock = mockDns(["8.8.8.8"], null);
    for (const url of [
      "http://localhost:7777/",
      "http://localhost.:7777/",
      "http://LOCALHOST:7777/",
      "http://foo.localhost:7777/",
      "http://foo.LocalHost.:7777/",
    ]) {
      expect([url, await allowHost(url)]).toEqual([url, HOST_BLACKLISTED]);
    }
    expect(dnsMock.resolve4).not.toHaveBeenCalled();
    expect(dnsMock.resolve6).not.toHaveBeenCalled();
  });

  test("allows a host with only public addresses", async () => {
    mockDns(["8.8.8.8"], ["2001:4860:4860::8888"]);
    expect(await allowHost("http://example.com/")).toEqual(SUCCESS);
  });

  test("allows a host with no AAAA records", async () => {
    mockDns(["8.8.8.8"], null);
    expect(await allowHost("http://example.com/")).toEqual(SUCCESS);
  });

  test("allows an IPv6-only host", async () => {
    mockDns(null, ["2001:4860:4860::8888"]);
    expect(await allowHost("http://example.com/")).toEqual(SUCCESS);
  });

  test("rejects a host whose AAAA record is loopback", async () => {
    mockDns(["8.8.8.8"], ["::1"]);
    expect(await allowHost("http://example.com/")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("rejects a host with only a private AAAA record", async () => {
    mockDns(null, ["fd00::1"]);
    expect(await allowHost("http://example.com/")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("rejects a host whose AAAA record is NAT64 for a private address", async () => {
    mockDns(["8.8.8.8"], ["64:ff9b::a00:1"]);
    expect(await allowHost("http://example.com/")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("allows a host whose AAAA record is NAT64 for a public address", async () => {
    mockDns(["8.8.8.8"], ["64:ff9b::808:808"]);
    expect(await allowHost("http://example.com/")).toEqual(SUCCESS);
  });

  test("rejects a host that resolves to 0.0.0.0", async () => {
    mockDns(["0.0.0.0"], null);
    expect(await allowHost("http://example.com/")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("rejects a host when a later A record is private", async () => {
    mockDns(["8.8.8.8", "1.1.1.1", "10.0.0.1"], null);
    expect(await allowHost("http://example.com/")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("reports a host with no A or AAAA records", async () => {
    mockDns(null, null);
    expect(await allowHost("http://example.com/")).toEqual(HOST_NO_DNS);
  });

  test("reports a host that does not exist", async () => {
    mockDns(dns.NOTFOUND, dns.NOTFOUND);
    expect(await allowHost("http://example.com/")).toEqual(HOST_NO_DNS);
  });

  test.each([
    ["AAAA fails", ["8.8.8.8"], dns.SERVFAIL],
    ["AAAA times out", ["8.8.8.8"], dns.TIMEOUT],
    ["A fails", dns.SERVFAIL, ["2001:4860:4860::8888"]],
    ["A is refused", dns.REFUSED, ["2001:4860:4860::8888"]],
    ["AAAA is NXDOMAIN but A answers", ["8.8.8.8"], dns.NOTFOUND],
    ["A is NXDOMAIN but AAAA answers", dns.NOTFOUND, ["2001:4860:4860::8888"]],
  ])("rejects a host when the lookup is incomplete (%s)", async (_, v4, v6) => {
    mockDns(v4, v6);
    expect(await allowHost("http://example.com/")).toEqual(HOST_NO_DNS);
  });

  test("applies the configured hostname blacklist in any case and with a trailing dot", async () => {
    const dnsMock = mockDns(["8.8.8.8"], null);
    for (const url of [
      "http://pixel.wp.com/",
      "http://pixel.wp.com./",
      "http://PIXEL.WP.com/",
      "https://Pixel.Wp.Com.:443/x.gif",
    ]) {
      expect([url, await allowHost(url)]).toEqual([url, HOST_BLACKLISTED]);
    }
    expect(dnsMock.resolve4).not.toHaveBeenCalled();
  });
});

describe("configured rules", () => {
  const config = [
    "# comment",
    "",
    "8.8.4.4",
    "93.184.0.0/16",
    "2606:4700::1111",
    "2a00:1450::/32",
    "Blocked.Example.",
  ].join("\n");

  beforeEach(async () => {
    expect(await loadConfigFrom(config)).toBeNull();
    jest.restoreAllMocks();
  });

  afterAll(() => loadConfig());

  test.each([
    "8.8.4.4",
    "::ffff:8.8.4.4",
    "64:ff9b::8.8.4.4",
    "93.184.216.34",
    "::ffff:93.184.216.34",
    "2606:4700::1111",
    "2a00:1450:4001::1",
  ])("rejects configured address %s", (address) => {
    expect(blacklist.allowAddress(address)).toEqual(HOST_IP_BLACKLISTED);
  });

  test.each(["8.8.8.8", "93.185.0.1", "2606:4700::1001", "2a01:1450::1"])(
    "allows unconfigured address %s",
    (address) => {
      expect(blacklist.allowAddress(address)).toEqual(SUCCESS);
    }
  );

  test("rejects a host resolving to a configured address", async () => {
    mockDns(["1.1.1.1", "93.184.216.34"], null);
    expect(await allowHost("http://example.com/")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("normalises configured hostnames", async () => {
    mockDns(["8.8.8.8"], null);
    expect(await allowHost("http://blocked.example/")).toEqual(HOST_BLACKLISTED);
    expect(await allowHost("http://BLOCKED.example./")).toEqual(HOST_BLACKLISTED);
    expect(await allowHost("http://not-blocked.example/")).toEqual(SUCCESS);
  });

  test.each(["10.0.0.1", "127.0.0.1", "169.254.169.254", "::1", "fd00::1", "64:ff9b::a9fe:a9fe"])(
    "always blocks special-purpose address %s, whatever the config lists",
    (address) => {
      expect(blacklist.allowAddress(address)).toEqual(HOST_IP_BLACKLISTED);
    }
  );

  test("applies a configured NAT64 subnet to NAT64 addresses", async () => {
    expect(await loadConfigFrom("64:ff9b::/96\n")).toBeNull();
    expect(blacklist.allowAddress("64:ff9b::808:808")).toEqual(HOST_IP_BLACKLISTED);
    expect(blacklist.allowAddress("8.8.8.8")).toEqual(SUCCESS);
  });

  test("applies a configured NAT64 address before unpacking it", async () => {
    expect(await loadConfigFrom("64:ff9b::101:101\n")).toBeNull();
    expect(blacklist.allowAddress("64:ff9b::101:101")).toEqual(HOST_IP_BLACKLISTED);
    expect(blacklist.allowAddress("64:ff9b::808:808")).toEqual(SUCCESS);
    expect(blacklist.allowAddress("1.1.1.1")).toEqual(SUCCESS);
  });

  test("a valid reload replaces the previous rules", async () => {
    expect(await loadConfigFrom("1.1.1.1\n")).toBeNull();
    expect(blacklist.allowAddress("1.1.1.1")).toEqual(HOST_IP_BLACKLISTED);
    expect(blacklist.allowAddress("8.8.4.4")).toEqual(SUCCESS);
  });

  test.each([
    "1.2.3.4/",
    "1.2.3.4/abc",
    "1.2.3.4/24foo",
    "1.2.3.4/24/8",
    "1.2.3.4/33",
    "1.2.3.4/-1",
    "2001:db8::/129",
    "blocked.example/path",
    "two words",
  ])("a reload containing %p is rejected and the previous rules stay", async (line) => {
    const err = await loadConfigFrom(`1.1.1.1\n${line}\n`);
    expect(err).toBeInstanceOf(Error);
    expect(blacklist.allowAddress("8.8.4.4")).toEqual(HOST_IP_BLACKLISTED);
    expect(blacklist.allowAddress("1.1.1.1")).toEqual(SUCCESS);
  });

  test("an unreadable file on reload keeps the previous rules", async () => {
    const err = await loadConfigFrom(new Error("ENOENT"));
    expect(err).toBeInstanceOf(Error);
    expect(blacklist.allowAddress("8.8.4.4")).toEqual(HOST_IP_BLACKLISTED);
  });

  test("fails closed before the config has loaded", async () => {
    let fresh;
    jest.isolateModules(() => {
      fresh = require("../lib/blacklist.js");
    });
    const dnsMock = mockDns(["8.8.8.8"], null);
    expect(fresh.allowAddress("8.8.8.8")).toEqual(HOST_IP_BLACKLISTED);
    expect(await new Promise((resolve) => fresh.allowHost("http://example.com/", resolve))).toEqual(
      HOST_BLACKLISTED
    );
    expect(dnsMock.resolve4).not.toHaveBeenCalled();
  });

  test("the first load skips invalid entries and applies the rest", async () => {
    let fresh;
    jest.isolateModules(() => {
      fresh = require("../lib/blacklist.js");
    });
    const err = await loadConfigFrom("1.1.1.1\n1.2.3.4/33\n9.9.9.0/24\n", fresh);
    expect(err).toBeInstanceOf(Error);
    expect(fresh.allowAddress("1.1.1.1")).toEqual(HOST_IP_BLACKLISTED);
    expect(fresh.allowAddress("9.9.9.9")).toEqual(HOST_IP_BLACKLISTED);
    expect(fresh.allowAddress("1.2.3.4")).toEqual(SUCCESS);
  });
});
