// The public-host guard from the package's root: every hop's port, name and addresses are checked before it is dialled,
// and the caller's signal bounds every hop, its name lookup included. The network is a table here: no socket.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import http from "node:http";
import test from "node:test";
import net from "node:net";
import zlib, { brotliCompressSync, deflateRawSync, deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { fetch as undiciFetch } from "undici";
import { BrowserFailureError, isPrivateAddress, pinnedLookup, PUBLIC_MAX_BYTES, publicCheck, publicDownload, publicFetch, publicHead, readPage } from "../dist/index.js";

const PUBLIC = "93.184.216.34";
const PAGE = '<html><head><title>Public</title></head><body><p>Hello.</p><a href="/next">Next</a></body></html>';

/** A table network: names resolve from `names` (a public address by default), and each URL answers from `answers`.
 *  `dialled` lists every URL a request was made for. */
function network({ names = {}, answers = {}, onDial = () => undefined } = {}) {
  const dialled = [];
  const looked = [];
  return {
    dialled,
    looked,
    lookup: async (host) => { looked.push(host); return names[host] ?? [PUBLIC]; },
    fetchImpl: async (url) => {
      dialled.push(url.href);
      onDial(url.href);
      const answer = answers[url.href];
      return answer ? answer() : new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } });
    },
  };
}

const refused = (pattern) => (error) => error instanceof BrowserFailureError && error.failure.code === "refused" && pattern.test(error.message);

test("ports: only 80 and 443, on the first hop and on every redirect, refused like a private host and never dialled", async () => {
  const first = network();
  await assert.rejects(publicFetch("http://public.example:8080/", first), refused(/^refused: port 8080 is not 80 or 443$/));
  assert.deepEqual(first.dialled, []);
  const redirect = network({ answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location: "https://public.example:8443/admin" } }) } });
  await assert.rejects(publicFetch("http://public.example/go", redirect), refused(/^refused: port 8443 is not 80 or 443$/));
  assert.deepEqual(redirect.dialled, ["http://public.example/go"], "the redirect's hop is never dialled");
  for (const url of ["http://public.example/", "http://public.example:80/", "https://public.example:443/", "http://public.example:443/", "https://public.example:80/"]) {
    const net = network();
    assert.equal((await publicFetch(url, net)).status, 200, url);
    assert.equal(net.dialled.length, 1, url);
  }
});

test("the signal bounds every hop's name lookup: a resolver that stalls ends at the deadline, on the first hop and on a redirect's", { timeout: 15_000 }, async (t) => {
  // A resolver that answers a minute late. Its timer holds the process up as a real lookup does; the deadline's own
  // timer is unref'd and holds nothing.
  const timers = [];
  t.after(() => timers.forEach(clearTimeout));
  const stalled = () => new Promise((resolve) => timers.push(setTimeout(() => resolve([PUBLIC]), 60_000)));
  const first = network();
  const started = Date.now();
  await assert.rejects(publicFetch("http://slow.example/", { ...first, lookup: stalled, signal: AbortSignal.timeout(100) }), { name: "TimeoutError" });
  assert.ok(Date.now() - started < 5_000, "it ends at the deadline, not when the resolver answers");
  assert.deepEqual(first.dialled, []);
  const hop = network({ answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location: "http://slow.example/" } }) } });
  const lookup = (host) => (host === "slow.example" ? stalled() : hop.lookup(host));
  await assert.rejects(publicFetch("http://public.example/go", { ...hop, lookup, signal: AbortSignal.timeout(300) }), { name: "TimeoutError" });
  assert.deepEqual(hop.dialled, ["http://public.example/go"]);
  // A signal aborted before the call asks no resolver and dials nothing.
  const before = network();
  await assert.rejects(publicFetch("http://public.example/", { ...before, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual([before.looked, before.dialled], [[], []]);
});

/** A chain of `n` redirects, /0 to /n, whose last hop answers the page. */
const chain = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`http://public.example/${i}`, () => new Response(null, { status: 302, headers: { location: `/${i + 1}` } })]));

test("redirects: five are followed, a sixth is refused at the cap before it is dialled", async () => {
  const five = network({ answers: chain(5) });
  const answer = await publicFetch("http://public.example/0", five);
  assert.deepEqual([answer.url, answer.status], ["http://public.example/5", 200]);
  assert.equal(five.dialled.length, 6);
  const six = network({ answers: chain(6) });
  await assert.rejects(publicFetch("http://public.example/0", six), refused(/^refused: too many redirects$/));
  assert.deepEqual(six.dialled, [0, 1, 2, 3, 4, 5].map((i) => `http://public.example/${i}`), "the sixth redirect's target is never dialled");
});

test("beforeRedirect is asked with each redirect's target once its checks pass, before it is dialled, never with the first hop; what it throws ends the fetch there, unsent, as thrown, and the signal bounds it", async () => {
  const asked = [];
  const two = network({ answers: chain(2) });
  const answer = await publicFetch("http://public.example/0", { ...two, beforeRedirect: (url) => void asked.push(url) });
  assert.deepEqual([answer.url, answer.status], ["http://public.example/2", 200]);
  assert.deepEqual(asked, ["http://public.example/1", "http://public.example/2"]);
  const stopped = network({ answers: chain(2) });
  const refusal = new Error("not that host");
  await assert.rejects(publicFetch("http://public.example/0", { ...stopped, beforeRedirect: async (url) => { if (url.endsWith("/2")) throw refusal; } }), (error) => error === refusal);
  assert.deepEqual(stopped.dialled, ["http://public.example/0", "http://public.example/1"], "the refused target is never dialled");
  // A target the guard refuses itself is never asked about: its refusal comes first.
  const inside = network({ names: { "inside.example": ["10.1.2.3"] }, answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location: "http://inside.example/" } }) } });
  const seen = [];
  await assert.rejects(publicFetch("http://public.example/go", { ...inside, beforeRedirect: (url) => void seen.push(url) }), refused(/^refused: inside\.example is not a public host$/));
  assert.deepEqual(seen, []);
  // One that never answers ends at the caller's signal, and the target is never dialled.
  const stalled = network({ answers: chain(1) });
  await assert.rejects(publicFetch("http://public.example/0", { ...stalled, beforeRedirect: () => new Promise(() => undefined), signal: AbortSignal.timeout(200) }), { name: "TimeoutError" });
  assert.deepEqual(stalled.dialled, ["http://public.example/0"]);
  // publicDownload follows the same hops.
  const download = network({ answers: chain(1) });
  await assert.rejects(publicDownload("http://public.example/0", { ...download, beforeRedirect: () => { throw refusal; } }), (error) => error === refusal);
  assert.deepEqual(download.dialled, ["http://public.example/0"]);
});

test("a redirect to file:, data: or ftp: is refused, never followed", async () => {
  for (const location of ["file:///etc/passwd", "data:text/html,<h1>hi</h1>", "ftp://public.example/"]) {
    const net = network({ answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location } }) } });
    await assert.rejects(publicFetch("http://public.example/go", net), refused(/^refused: a redirect left http\(s\)$/), location);
    assert.deepEqual([net.looked, net.dialled], [["public.example"], ["http://public.example/go"]], location);
  }
});

/** `url` holding `username` and `password`: built in code, as a URL sets them. */
const withUserinfo = (url, username, password) => Object.assign(new URL(url), { username, password }).href;
/** URLs holding a user name, a password or both, on the same host and on another. */
const WITH_USERINFO = [withUserinfo("http://public.example/next", "alice", "s3cr3t-pw"), "https://alice@public.example/next", ["http", "://:s3cr3t-pw@public.example/next"].join(""), "//alice:s3cr3t-pw@other.example/next"];
/** `pattern`'s refusal, which names neither the user name nor the password, in its message or its failure. */
/** A read that failed on its way, to be made again (public-fetch.ts unreadError): no refusal. */
const unread = (pattern) => (error) => error instanceof BrowserFailureError && error.failure.code === "command_failed" && error.failure.retryable === true && pattern.test(error.message);
const refusedClean = (pattern) => (error) => refused(pattern)(error) && !/alice|s3cr3t/.test(`${error.message} ${JSON.stringify(error.failure)}`);

test("a redirect to a URL holding a user name or password is refused by the guard itself, before that hop is resolved or dialled, and never names them", async () => {
  // The network's fetch is the table's, not undici's: undici's own refusal of such a URL never runs here.
  for (const location of WITH_USERINFO) {
    for (const [name, call] of [["publicFetch", publicFetch], ["publicDownload", publicDownload]]) {
      const net = network({ answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location } }) } });
      await assert.rejects(call("http://public.example/go", net), refusedClean(/^refused: a redirect to a URL holding a user name or password$/), `${name} ${location}`);
      assert.deepEqual([net.looked, net.dialled], [["public.example"], ["http://public.example/go"]], `${name} ${location}`);
    }
  }
  // At any hop of a chain: the third redirect's.
  const deep = network({ answers: { ...chain(2), "http://public.example/2": () => new Response(null, { status: 302, headers: { location: WITH_USERINFO[0] } }) } });
  await assert.rejects(publicFetch("http://public.example/0", deep), refusedClean(/^refused: a redirect to a URL holding a user name or password$/));
  assert.deepEqual(deep.dialled, [0, 1, 2].map((i) => `http://public.example/${i}`));
});

test("a first URL holding a user name or password is refused the same way, with nothing resolved or dialled", async () => {
  for (const url of WITH_USERINFO.map((u) => (u.startsWith("//") ? `https:${u}` : u))) {
    for (const [name, call] of [["publicFetch", publicFetch], ["publicDownload", publicDownload], ["publicCheck", publicCheck]]) {
      const net = network();
      await assert.rejects(call(url, net), refusedClean(/^refused: the URL holds a user name or password$/), `${name} ${url}`);
      assert.deepEqual([net.looked, net.dialled], [[], []], `${name} ${url}`);
    }
  }
});

test("a redirect with no user name or password is still followed, an @ in its path or query included", async () => {
  for (const location of ["https://other.example/next", "/users/@alice?to=a@b.example", "http://other.example/@s3cr3t"]) {
    const net = network({ answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location } }) } });
    const answer = await publicFetch("http://public.example/go", net);
    const landed = new URL(location, "http://public.example/go").href;
    assert.deepEqual([answer.url, answer.status, net.dialled], [landed, 200, ["http://public.example/go", landed]], location);
  }
});

test("a hop aborted after its checks is never dialled: the signal is checked again before connecting", async () => {
  const controller = new AbortController();
  // The first hop's answer aborts the call and redirects to an address that needs no lookup.
  const net = network({ answers: { "http://public.example/go": () => (controller.abort(), new Response(null, { status: 302, headers: { location: `http://${PUBLIC}/next` } })) } });
  await assert.rejects(publicFetch("http://public.example/go", { ...net, signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(net.dialled, ["http://public.example/go"], "the redirect's address was never dialled");
});

test("a name with a public and a private address is refused and never dialled, wherever the private one is", async () => {
  for (const private_ of ["10.0.0.5", "127.0.0.1", "169.254.169.254", "::1"]) {
    for (const addresses of [[private_, PUBLIC], [PUBLIC, private_]]) {
      const net = network({ names: { "mixed.example": addresses } });
      await assert.rejects(publicFetch("http://mixed.example/", net), refused(/^refused: mixed\.example is not a public host$/), addresses.join(","));
      assert.deepEqual(net.dialled, [], addresses.join(","));
    }
  }
  // On a redirect's hop too.
  const hop = network({ names: { "mixed.example": [PUBLIC, "192.168.1.1"] }, answers: { "http://public.example/go": () => new Response(null, { status: 302, headers: { location: "http://mixed.example/" } }) } });
  await assert.rejects(publicFetch("http://public.example/go", hop), refused(/mixed\.example is not a public host/));
  assert.deepEqual(hop.dialled, ["http://public.example/go"]);
});

test("a first URL that is not http(s) is refused before any lookup or dial", async () => {
  for (const url of ["file:///etc/hosts", "ftp://public.example/", "data:text/html,<h1>hi</h1>", "gopher://public.example/"]) {
    const net = network();
    await assert.rejects(publicFetch(url, net), refused(/^refused: [a-z]+: is not http\(s\)$/), url);
    assert.deepEqual([net.looked, net.dialled], [[], []], url);
  }
});

test("maxBytes is a whole number of bytes above 0, checked before any lookup; a custom cap refuses a larger page", async () => {
  for (const maxBytes of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1.5]) {
    const net = network();
    await assert.rejects(publicFetch("http://public.example/", { ...net, maxBytes }), RangeError, String(maxBytes));
    assert.deepEqual([net.looked, net.dialled], [[], []], String(maxBytes));
  }
  await assert.rejects(publicFetch("http://public.example/", { ...network(), maxBytes: 10 }), refused(/^refused: the page is over 10 bytes$/));
  assert.equal((await publicFetch("http://public.example/", { ...network(), maxBytes: PAGE.length })).status, 200);
});

const RANGES = [
  ["64:ff9b::/96", "64:ff9b::a00:1"],
  ["64:ff9b:1::/48", "64:ff9b:1:ffff::1"],
  ["198.18.0.0/15", "198.19.255.254"],
  ["240.0.0.0/4", "240.0.0.1"],
  ["192.0.0.0/24", "192.0.0.170"],
  ["fec0::/10", "fec0::1"],
];

test("the special-purpose ranges are private: each refused by isPrivateAddress and by publicFetch before it is dialled", async () => {
  for (const [range, ip] of RANGES) {
    assert.equal(isPrivateAddress(ip), true, `${range}: ${ip}`);
    const net = network({ names: { "inside.example": [ip] } });
    await assert.rejects(publicFetch("http://inside.example/", net), refused(/inside\.example is not a public host/), range);
    assert.deepEqual(net.dialled, [], range);
  }
  assert.equal(isPrivateAddress("64:ff9b::8.8.8.8"), true, "NAT64 written with its IPv4 tail");
  assert.equal(isPrivateAddress("255.255.255.255"), true);
  for (const ip of ["198.17.255.255", "198.20.0.1", "192.0.1.1", "223.255.255.254", "2001:4860:4860::8888", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  assert.equal(isPrivateAddress("fe80::1%eth0"), true, "a scoped address is refused");
  // 6to4 (2002::/16) is judged by the IPv4 address it carries: metadata, loopback and private ones are private; a public one is not.
  for (const ip of ["2002:a9fe:a9fe::", "2002:a9fe:a9fe::1", "2002:7f00:1::", "2002:a00:1::", "2002:c0a8:101::"]) assert.equal(isPrivateAddress(ip), true, `6to4 ${ip}`); // key-gate: denylist refused 6to4 targets
  assert.equal(isPrivateAddress("2002:808:808::"), false, "6to4 of a public address");
  // Teredo (2001::/32) hides the IPv4 address a relay delivers to in its last 32 bits: the prefix is refused whole.
  for (const ip of ["2001::", "2001:0:4136:e378:8000:63bf:80ff:fffe", "2001:0:ffff:ffff:ffff:ffff:ffff:ffff"]) assert.equal(isPrivateAddress(ip), true, `Teredo ${ip}`); // key-gate: denylist refused Teredo targets
  assert.equal(isPrivateAddress("2001:1::1"), false, "outside 2001::/32");
  assert.equal(isPrivateAddress("2001:4860:4860::8888"), false, "a public 2001: address");
});

test("readPage gives the title, the text and each absolute http(s) link once", async () => {
  const page = await readPage(PAGE, "http://public.example/");
  assert.deepEqual([page.title, page.links], ["Public", ["http://public.example/next"]]);
  assert.match(page.text, /Hello\./);
});

// The guard against the owner's own network, on a real loopback socket and through the web tools' backup: these cases
// were the coding agent's (its HTTP backup was publicFetch and readPage), and the guard they hold is publicFetch's.
const listen = (handler) => new Promise((resolve) => { const server = http.createServer(handler); server.listen(0, "127.0.0.1", () => resolve(server)); });
/** Counts only this test's own requests: they carry a per-run marker path, which a stray client never asks for (this
 *  host's prober sends `GET /` to every new loopback port). */
async function markedServer(t, body, type) {
  const marker = `/${randomUUID()}`;
  const counted = { hits: 0 };
  const server = await listen((req, res) => { if (req.url === marker) counted.hits += 1; res.writeHead(200, { "content-type": type }).end(body); });
  t.after(() => server.close());
  const port = server.address().port;
  // A foreign request first, as a stray makes it: it is not counted.
  await (await undiciFetch(`http://127.0.0.1:${port}/`, { headers: { "user-agent": "Go-http-client/1.1" } })).text();
  assert.equal(counted.hits, 0, "a foreign request is not counted");
  return { port, marker, counted,
    /** The control: a request for the marker path is counted, so a zero means nothing of this test's reached it. */
    control: async () => { await (await undiciFetch(`http://127.0.0.1:${port}${marker}`)).text(); assert.equal(counted.hits, 1, "the counter counts this test's own request"); } };
}

test("the owner's own network is refused and never contacted: loopback by address and by name, a private range, the metadata address, a .local name", async (t) => {
  const { port, marker, counted, control } = await markedServer(t, "<h1>secret</h1>", "text/html");
  const urls = [`http://127.0.0.1:${port}${marker}`, `http://localhost:${port}${marker}`, `http://[::1]:${port}${marker}`, "http://10.0.0.5/", "http://169.254.169.254/latest/meta-data/", "http://printer.local/"];
  for (const url of urls) await assert.rejects(publicFetch(url), (error) => error instanceof BrowserFailureError && /not a public host|refused/.test(error.message), url);
  assert.equal(counted.hits, 0, "the loopback server was never contacted");
  await control();
});

test("a public host's redirect to a private address is refused at that hop, and a plain page reads as markdown", async () => {
  const lookup = async (host) => (host === "evil.example" ? ["93.184.216.34"] : host === "public.example" ? ["93.184.216.34"] : ["10.1.2.3"]);
  const answers = {
    "http://evil.example/": () => new Response(null, { status: 302, headers: { location: "http://internal.example/admin" } }),
    "http://public.example/": () => new Response("<html><body><article><h1>Hello</h1><p>World</p></article></body></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    "http://public.example/blob": () => new Response("xx", { status: 200, headers: { "content-type": "application/octet-stream" } }),
    "http://public.example/missing": () => new Response("no", { status: 404, headers: { "content-type": "text/plain" } }),
  };
  const asked = [];
  const dispatchers = [];
  const fetchImpl = async (url, init) => { asked.push(String(url)); dispatchers.push(init.dispatcher); return answers[String(url)]?.() ?? new Response("?", { status: 500 }); };
  await assert.rejects(publicFetch("http://evil.example/", { lookup, fetchImpl }), /internal\.example is not a public host/);
  assert.deepEqual(asked, ["http://evil.example/"], "the private hop was never requested");
  const page = await publicFetch("http://public.example/", { lookup, fetchImpl });
  assert.match((await readPage(page.body, page.url)).text, /# Hello[\s\S]*World/);
  assert.ok(dispatchers.at(-1), "each request goes through a dispatcher that dials the address that was checked");
  await assert.rejects(publicFetch("http://public.example/blob", { lookup, fetchImpl }), /not text/);
  assert.deepEqual(await publicFetch("http://public.example/missing", { lookup, fetchImpl }), { url: "http://public.example/missing", status: 404, contentType: "text/plain", body: null });
});

test("a feed is text: an atom, rss or ld+json reply is read as it came, and a binary type is still refused", async () => {
  const ATOM = '<?xml version="1.0" encoding="UTF-8"?>\n<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>v1.2.0</title></entry></feed>';
  const RSS = '<?xml version="1.0"?>\n<rss version="2.0"><channel><item><title>Release 3</title></item></channel></rss>';
  const LD = '{"@context":"https://schema.org","@type":"SoftwareApplication","name":"agentrun"}';
  const answers = {
    "https://feeds.example/releases.atom": () => new Response(ATOM, { status: 200, headers: { "content-type": "application/atom+xml; charset=utf-8" } }),
    "https://feeds.example/rss": () => new Response(RSS, { status: 200, headers: { "content-type": "application/rss+xml" } }),
    "https://feeds.example/ld": () => new Response(LD, { status: 200, headers: { "content-type": "application/ld+json" } }),
    "https://feeds.example/blob": () => new Response("xx", { status: 200, headers: { "content-type": "application/octet-stream" } }),
    "https://feeds.example/zip": () => new Response("PK", { status: 200, headers: { "content-type": "application/zip" } }),
  };
  const options = { lookup: async () => ["93.184.216.34"], fetchImpl: async (url) => answers[String(url)]() };
  for (const [path, body, contentType] of [["releases.atom", ATOM, "application/atom+xml; charset=utf-8"], ["rss", RSS, "application/rss+xml"], ["ld", LD, "application/ld+json"]]) {
    assert.deepEqual(await publicFetch(`https://feeds.example/${path}`, options), { url: `https://feeds.example/${path}`, status: 200, contentType, body }, path);
  }
  await assert.rejects(publicFetch("https://feeds.example/blob", options), /refused: application\/octet-stream is not text/);
  await assert.rejects(publicFetch("https://feeds.example/zip", options), /refused: application\/zip is not text/);
});

test("a hostname that resolves to the owner's loopback is never dialled, and a pinned lookup answers the checked address whatever it is asked", async (t) => {
  const { port, marker, counted, control } = await markedServer(t, "secret", "text/plain");
  const resolved = [];
  const lookup = async (host) => { resolved.push(host); return ["127.0.0.1"]; };
  // On the loopback server's own port: the port is refused before the name is looked up.
  await assert.rejects(publicFetch(`http://rebind.example:${port}${marker}`, { lookup }), /refused: port \d+ is not 80 or 443/);
  assert.deepEqual(resolved, [], "not looked up: its port is refused first");
  // On port 80: the name is looked up once, at the check, and its loopback answer refused.
  await assert.rejects(publicFetch(`http://rebind.example${marker}`, { lookup }), /rebind\.example is not a public host/);
  assert.deepEqual(resolved, ["rebind.example"], "resolved once, at the check");
  assert.equal(counted.hits, 0, "the loopback server was never dialled");
  await control();
  const answer = (options) => new Promise((resolve) => pinnedLookup("93.184.216.34")("anything.example", options, (...args) => resolve(args)));
  assert.deepEqual(await answer({}), [null, "93.184.216.34", 4]);
  assert.deepEqual(await answer({ all: true }), [null, [{ address: "93.184.216.34", family: 4 }]]);
});

test("a page larger than the limit is cut off while it is read, not after", async () => {
  let pulled = 0;
  const body = new ReadableStream({ pull(controller) { pulled += 1; controller.enqueue(new Uint8Array(1024 * 1024)); }, cancel() {} });
  await assert.rejects(publicFetch("http://big.example/", { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } }) }), /over 5 MiB/);
  assert.ok(pulled <= 8, `only a few MiB were read before the refusal (${pulled})`);
});

test("with cut, a page larger than the limit answers its first bytes, says cut, and the rest is never read", async () => {
  let pulled = 0;
  const mib = new TextEncoder().encode("x".repeat(1024 * 1024));
  const body = new ReadableStream({ pull(controller) { pulled += 1; controller.enqueue(mib); }, cancel() {} });
  const answer = await publicFetch("http://big.example/", { lookup: async () => [PUBLIC], fetchImpl: async () => new Response(body, { status: 200, headers: { "content-type": "text/plain" } }), cut: true });
  assert.equal(answer.status, 200);
  assert.equal(answer.cut, true);
  assert.equal(answer.body, "x".repeat(5 * 1024 * 1024));
  assert.ok(pulled <= 7, `the body was read to the cap and stopped (${pulled} MiB pulled)`);
});

test("with cut, a page at or under the limit is read whole and says no cut; a split character at the cut is dropped", async () => {
  const net = network({ answers: { "http://public.example/euro": () => new Response("ab€€", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }) } });
  const whole = await publicFetch("http://public.example/euro", { ...net, maxBytes: 8, cut: true });
  assert.deepEqual([whole.body, whole.cut], ["ab€€", undefined]);
  // Two bytes and the first two of the second euro's three: the split character is not the page's.
  const split = await publicFetch("http://public.example/euro", { ...net, maxBytes: 7, cut: true });
  assert.deepEqual([split.body, split.cut], ["ab€", true]);
  // Without cut the same page is refused, as before.
  await assert.rejects(publicFetch("http://public.example/euro", { ...net, maxBytes: 7 }), refused(/^refused: the page is over 7 bytes$/));
});

test("cut is publicFetch's alone: publicDownload still refuses a file over its cap", async () => {
  const net = network({ answers: { "http://public.example/file.txt": () => new Response("x".repeat(64), { status: 200, headers: { "content-type": "text/plain" } }) } });
  await assert.rejects(publicDownload("http://public.example/file.txt", { ...net, maxBytes: 32, cut: true }), refused(/^refused: the file is over 32 bytes$/));
});

test("a reply the fetch does not read (not text, an error status, a redirect) never leaves the call waiting on its connection", async (t) => {
  // The guard refuses loopback, so the request is sent to the fixture server through the very dispatcher the fetch built.
  const replies = { "/doc.pdf": [200, { "content-type": "application/pdf" }], "/gone": [404, { "content-type": "text/plain" }], "/moved": [302, { location: "/doc.pdf" }] };
  // Only requests under this test's per-run marker are answered and recorded: a stray client reaching the port gets a 404.
  const marker = `/${randomUUID()}`;
  const served = [];
  const server = await listen((req, res) => {
    const own = req.url.startsWith(`${marker}/`) ? replies[req.url.slice(marker.length)] : undefined;
    if (!own) { res.writeHead(404).end(); return; }
    served.push(req.url.slice(marker.length));
    const [status, headers] = own;
    res.writeHead(status, headers);
    res.write("x".repeat(64 * 1024));
    // The body is never finished: a client that does not cancel it waits on this connection for as long as it is open.
    t.after(() => res.destroy());
  });
  t.after(() => server.close());
  // A foreign request first, as a stray makes it: answered 404 and not recorded.
  await (await undiciFetch(`http://127.0.0.1:${server.address().port}/`, { headers: { "user-agent": "Go-http-client/1.1" } })).text();
  assert.deepEqual(served, [], "a foreign request is not recorded");
  const options = { lookup: async () => ["93.184.216.34"], fetchImpl: (url, init) => undiciFetch(`http://127.0.0.1:${server.address().port}${marker}${new URL(url).pathname}`, init) };
  // Each call's answer or refusal (the fixture's own reply, not a connection failure), or that it was still waiting at the bound.
  const outcome = (promise) => Promise.race([promise.then((answer) => `answered ${answer.status}`, (error) => error.message), new Promise((resolve) => setTimeout(() => resolve("still waiting"), 3000).unref())]);
  assert.deepEqual(
    { pdf: await outcome(publicFetch("http://docs.example/doc.pdf", options)), gone: await outcome(publicFetch("http://docs.example/gone", options)), moved: await outcome(publicFetch("http://docs.example/moved", options)) },
    { pdf: "refused: application/pdf is not text", gone: "answered 404", moved: "refused: application/pdf is not text" },
  );
  assert.deepEqual(served, ["/doc.pdf", "/gone", "/moved", "/doc.pdf"], "the redirect was followed to the PDF");
});

test("private, loopback, link-local and v4-mapped addresses are private; ordinary ones are not", () => {
  for (const ip of ["127.0.0.1", "10.0.0.1", "172.16.5.5", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "not an address"]) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["93.184.216.34", "8.8.8.8", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) assert.equal(isPrivateAddress(ip), false, ip);
});

// A trailing dot names the same host (an absolute name): a local name is refused with one or more as without any. The
// host parser turns %2E and the ideographic full stop into dots, so those trail too.
test("a local name with one or more trailing dots is refused before any lookup, by the check and the fetch", async () => {
  for (const url of ["http://localhost./", "http://app.localhost./", "http://printer.local./", "http://metadata.internal./", "http://localhost../", "http://printer.local../", "http://localhost.../", "http://localhost%2E%2E%2E/", "http://localhost。。/"]) {
    const checked = network();
    const fetched = network();
    await assert.rejects(publicCheck(url, { lookup: checked.lookup }), refused(/^refused: \S+ is not a public host$/), url);
    await assert.rejects(publicFetch(url, fetched), refused(/^refused: \S+ is not a public host$/), url);
    assert.deepEqual([checked.looked, fetched.looked, fetched.dialled], [[], [], []], `${url}: nothing looked up or dialled`);
  }
});

test("publicCheck refuses exactly the first hops publicFetch refuses, in the same words, and dials nothing", async () => {
  const PRIVATE = "10.0.0.5"; // key-gate: denylist the private address a name resolves to, which the check must refuse
  const names = { "private.example": [PRIVATE], "mixed.example": [PUBLIC, "127.0.0.1"], "none.example": [] };
  const urls = [
    "http://public.example/", "https://public.example:443/x", "http://public.example:8080/", "ftp://public.example/", "file:///etc/passwd",
    "http://localhost/", "http://app.localhost/", "http://printer.local/", "http://metadata.internal/",
    "http://private.example/", "http://mixed.example/", "http://none.example/", "http://127.0.0.1/", "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/", // key-gate: denylist the metadata address the check must refuse
    "http://[::ffff:10.0.0.1]/", // key-gate: denylist a private address mapped into v6, which the check must refuse
    // Loopback written as one number, in hex, in octal and as v4-mapped v6 hex: WHATWG reads each as the address it is.
    "http://2130706433/", "http://0x7f.0.0.1/", "http://0177.0.0.1/", "http://[::ffff:7f00:1]/",
    "http://localhost./", "http://metadata.internal./",
  ];
  for (const url of urls) {
    const fetched = network({ names });
    const checked = network({ names });
    const fetchWords = await publicFetch(url, fetched).then(() => "passed", (error) => error.message);
    // A name that resolves to no address is no refusal: it fails as a read to make again (unread), and is still not dialled.
    const failed = url === "http://none.example/" ? unread(/^none\.example resolved to no address$/) : refused(/^refused: /);
    const checkWords = await publicCheck(url, { lookup: checked.lookup }).then(() => "passed", (error) => (assert.ok(failed(error), `${url}: ${url.includes("none") ? "unread" : "a refusal"}`), error.message));
    assert.equal(checkWords, fetchWords, url);
    assert.deepEqual(checked.dialled, [], `${url}: the check dials nothing`);
    assert.deepEqual(checked.looked, fetched.looked, `${url}: the same names looked up`);
  }
  // A v6 zone id is no URL to WHATWG: the check and the fetch both throw the parser's error, with nothing looked up.
  const zoned = "http://[fe80::1%25eth0]/"; // key-gate: denylist a link-local address with a zone id, which no URL may name
  const zonedFetch = network();
  const zonedCheck = network();
  const fetchError = await publicFetch(zoned, zonedFetch).then(() => "passed", (error) => error.message);
  assert.equal(await publicCheck(zoned, { lookup: zonedCheck.lookup }).then(() => "passed", (error) => error.message), fetchError);
  assert.notEqual(fetchError, "passed");
  assert.deepEqual([zonedFetch.looked, zonedFetch.dialled, zonedCheck.looked], [[], [], []]);
  // A signal stopped before the check asks no resolver.
  const stopped = network();
  await assert.rejects(publicCheck("http://public.example/", { lookup: stopped.lookup, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.deepEqual(stopped.looked, []);
});

test("with cut, a whole U+FFFD the page holds at the cut is kept: only a character the cut splits is left out", async () => {
  // a, b, U+FFFD (three bytes), z: five bytes end on the whole U+FFFD.
  const net = network({ answers: { "http://public.example/fffd": () => new Response("ab\uFFFDz", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } }) } });
  const answer = await publicFetch("http://public.example/fffd", { ...net, maxBytes: 5, cut: true });
  assert.deepEqual([answer.body, answer.cut], ["ab\uFFFD", true]);
});

test("a body refused for its size is never joined: nothing read is copied before the refusal", async (t) => {
  const concat = Buffer.concat;
  let joined = 0;
  t.after(() => { Buffer.concat = concat; });
  Buffer.concat = (...args) => { joined += 1; return concat(...args); };
  const body = () => new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(1024)); } });
  const net = network({ answers: { "http://public.example/big.txt": () => new Response(body(), { status: 200, headers: { "content-type": "text/plain" } }) } });
  await assert.rejects(publicDownload("http://public.example/big.txt", { ...net, maxBytes: 4096 }), refused(/^refused: the file is over 4096 bytes$/));
  await assert.rejects(publicFetch("http://public.example/big.txt", { ...net, maxBytes: 4096 }), refused(/^refused: the page is over 4096 bytes$/));
  assert.equal(joined, 0);
});

test("every hop sends the User-Agent asked, a redirect's as the first's, and pi-browser when none is asked", async () => {
  const sent = [];
  const answers = { "https://public.example/go": () => new Response(null, { status: 302, headers: { location: "https://public.example/page" } }) };
  const net = network({ answers });
  const fetchImpl = (url, init) => (sent.push([url.href, init.headers["user-agent"]]), net.fetchImpl(url, init));
  await publicFetch("https://public.example/go", { lookup: net.lookup, fetchImpl, userAgent: "AgentRun/1.2.3 (+https://example.org/agentrun)" });
  await publicDownload("https://public.example/go", { lookup: net.lookup, fetchImpl, userAgent: "AgentRun/1.2.3 (+https://example.org/agentrun)" });
  await publicFetch("https://public.example/page", { lookup: net.lookup, fetchImpl });
  assert.deepEqual(sent, [
    ["https://public.example/go", "AgentRun/1.2.3 (+https://example.org/agentrun)"],
    ["https://public.example/page", "AgentRun/1.2.3 (+https://example.org/agentrun)"],
    ["https://public.example/go", "AgentRun/1.2.3 (+https://example.org/agentrun)"],
    ["https://public.example/page", "AgentRun/1.2.3 (+https://example.org/agentrun)"],
    ["https://public.example/page", "pi-browser"],
  ]);
});

/** A page that hands over `sent` under the headers given: a fetch that does not hold a body to its content-length (as
 *  this table network's does not), so what the guard reads is exactly `sent`. */
const served = (sent, headers) => network({ answers: { [PUBLIC_PAGE]: () => new Response(sent, { status: 200, headers: { "content-type": "text/html", ...headers } }) } });
const PUBLIC_PAGE = "http://public.example/page";

test("a page that ends short of the length its host stated fails as a read to make again, not as the page, with cut and without", async () => {
  const cutShort = PAGE.slice(0, 40);
  for (const options of [{}, { cut: true }]) {
    await assert.rejects(publicFetch(PUBLIC_PAGE, { ...served(cutShort, { "content-length": String(PAGE.length) }), ...options }), unread(new RegExp(`^the page ended at 40 of the ${PAGE.length} bytes its host stated$`)), JSON.stringify(options));
  }
});

test("a page held to no stated length reads as before: none stated, an encoded body's, the length it states exactly, and one cut by its own cap", async () => {
  const read = async (sent, headers, options = {}) => publicFetch(PUBLIC_PAGE, { ...served(sent, headers), ...options });
  assert.equal((await read(PAGE, {})).body.includes("Hello."), true, "no content-length");
  // An encoded body's content-length counts the bytes on the wire, not the ones read: it is not held to it.
  assert.equal((await read(PAGE, { "content-encoding": "gzip", "content-length": String(PAGE.length * 2) })).status, 200, "an encoded body");
  assert.equal((await read(PAGE, { "content-length": String(PAGE.length) })).body.includes("Hello."), true, "the length it states");
  // With cut and a cap under the stated length: the rest is left unread by the reader, never short.
  const capped = await read(PAGE, { "content-length": String(PAGE.length) }, { cut: true, maxBytes: 40 });
  assert.equal(capped.cut, true);
  // Without cut, a page over the cap is refused at the cap, as before, whatever its stated length.
  await assert.rejects(read(PAGE, { "content-length": String(PAGE.length) }, { maxBytes: 40 }), refused(/^refused: the page is over 40 bytes$/));
});

/** A fixture server, reached through undici's own fetch (the guard refuses loopback, so the request goes there with the
 *  dispatcher the guard built), whose `/page` sends `headers`, `body` (40 bytes by default), then ends its connection by
 *  `close`. */
async function dropping(t, headers, close, body = "x".repeat(40)) {
  const marker = `/${randomUUID()}`;
  const server = await listen((req, res) => {
    if (req.url !== `${marker}/page`) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "text/html", ...headers });
    res.write(body);
    setImmediate(() => close(res.socket));
  });
  t.after(() => server.close());
  return { lookup: async () => [PUBLIC], fetchImpl: (url, init) => undiciFetch(`http://127.0.0.1:${server.address().port}${marker}${new URL(url).pathname}`, init) };
}
// A connection ended by its FIN (end, destroy: undici's UND_ERR_SOCKET on a kept-alive one) or by a TCP reset (ECONNRESET).
const closed = (socket) => socket.end();
const destroyed = (socket) => socket.destroy();
const reset = (socket) => socket.resetAndDestroy();
/** A gzip page cut at its 60th byte, and its whole length on the wire. */
const GZ = gzipSync(Buffer.from(`<html><body>${"word ".repeat(4000)}</body></html>`));
const GZ_CUT = GZ.subarray(0, 60);

test("a page whose connection drops before the content-length it was sent with, read by undici's own fetch, fails as the same read to make again, in our words: closed, destroyed or reset, kept alive or not, encoded or not", async (t) => {
  const cases = [
    // undici's length mismatch: the reply's end is its connection's.
    ["connection: close, closed", { "content-length": "100", connection: "close" }, closed, "100"],
    // undici's socket error (a FIN) or the reset itself, once the headers came, with a content-length: short of it.
    ["kept alive, closed", { "content-length": "100" }, closed, "100"],
    ["kept alive, destroyed", { "content-length": "100" }, destroyed, "100"],
    ["kept alive, reset", { "content-length": "100" }, reset, "100"],
    // An encoded reply's content-length counts the wire's bytes: the wire was short of it all the same.
    ["gzip, kept alive, closed", { "content-encoding": "gzip", "content-length": String(GZ.length) }, closed, String(GZ.length), GZ_CUT],
    ["gzip, kept alive, reset", { "content-encoding": "gzip", "content-length": String(GZ.length) }, reset, String(GZ.length), GZ_CUT],
    ["gzip, connection: close, closed", { "content-encoding": "gzip", "content-length": String(GZ.length), connection: "close" }, closed, String(GZ.length), GZ_CUT],
  ];
  for (const [what, headers, close, stated, body] of cases) {
    for (const cut of [false, true]) {
      await assert.rejects(publicFetch(PUBLIC_PAGE, { ...(await dropping(t, headers, close, body)), cut }), unread(new RegExp(`^the page ended short of the ${stated} bytes its host stated$`)), `${what}, cut ${cut}`);
    }
  }
});

test("a body read that fails with undici's words but another cause keeps its own error, a content-length stated or not: the code decides, never the message", async () => {
  // A "terminated" whose cause is not a dropped connection (an abort here): never taken for a short page.
  const failing = (headers) => network({ answers: { [PUBLIC_PAGE]: () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("terminated", { cause: Object.assign(new Error("aborted"), { code: "UND_ERR_ABORTED" }) })); } }), { status: 200, headers: { "content-type": "text/html", ...headers } }) } });
  for (const headers of [{ "content-length": "100" }, {}]) {
    for (const cut of [false, true]) {
      await assert.rejects(publicFetch(PUBLIC_PAGE, { ...failing(headers), cut }), (error) => !(error instanceof BrowserFailureError) && error.message === "terminated" && error.cause?.code === "UND_ERR_ABORTED", `${JSON.stringify(headers)}, cut ${cut}`);
    }
  }
});

/** A raw HTTP/1.1 server whose `/page` answers 200 with `headers` (a header given a list sent once per value), then `body`,
 *  then ends its connection by `close`. A reply with no content-length or transfer-encoding is delimited by that close.
 *  `dials` counts the connections made to it. Its connections are destroyed when the test ends. */
async function rawServed(t, headers, body, close) {
  const marker = `/${randomUUID()}`;
  const dials = { count: 0 };
  const sockets = new Set();
  const server = net.createServer((socket) => {
    dials.count += 1;
    sockets.add(socket);
    // A reader that stops reading resets the connection under a write still flushing: not this server's failure.
    socket.on("error", () => undefined);
    socket.once("data", (request) => {
      if (!request.toString("latin1").startsWith(`GET ${marker}/page `)) { socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"); return; }
      socket.write(`HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n${Object.entries(headers).flatMap(([name, value]) => [value].flat().map((one) => `${name}: ${one}\r\n`)).join("")}\r\n`);
      socket.write(body, () => setImmediate(() => close(socket)));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // A body its reader stopped reading (a head's cut, a refusal at the cap) may never finish flushing: its connection goes.
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { dials, lookup: async () => [PUBLIC], fetchImpl: (url, init) => undiciFetch(`http://127.0.0.1:${server.address().port}${marker}${new URL(url).pathname}`, init) };
}
/** A page of 20026 characters, and its bytes under each coding undici's fetch decodes: deflate both zlib-wrapped and raw. */
const LONG_PAGE = `<html><body>${"word ".repeat(4000)}</body></html>`;
const ENCODED = [
  ["gzip", "gzip", gzipSync(LONG_PAGE)],
  ["x-gzip", "x-gzip", gzipSync(LONG_PAGE)],
  ["br", "br", brotliCompressSync(LONG_PAGE)],
  ["deflate (zlib-wrapped)", "deflate", deflateSync(LONG_PAGE)],
  ["deflate (raw)", "deflate", deflateRawSync(LONG_PAGE)],
  ["zstd", "zstd", zstdCompressSync(LONG_PAGE)],
];
const CLOSE_DELIMITED = { connection: "close" };
/** Runs `work` with the strict decoders publicFetch makes (each made with no flush option; undici's own lenient ones name
 *  theirs) kept in `made`, each with the options it was made with (`madeWith`). */
async function strictDecoders(work) {
  const made = [];
  const kept = {};
  // zlib's own are read-only but configurable: each is redefined, then put back as it was.
  for (const name of ["createGunzip", "createBrotliDecompress", "createInflate", "createInflateRaw", "createZstdDecompress"]) {
    kept[name] = Object.getOwnPropertyDescriptor(zlib, name);
    Object.defineProperty(zlib, name, { ...kept[name], value: (options) => { const decoder = kept[name].value(options); if (options?.flush === undefined) made.push(Object.assign(decoder, { madeWith: options })); return decoder; } });
  }
  try { return await work(made); } finally { for (const [name, descriptor] of Object.entries(kept)) Object.defineProperty(zlib, name, descriptor); }
}

test("an encoded page with no content-length whose connection closes before its coding's end fails as a read to make again, dialled once: every coding undici decodes, closed or reset, with cut and without", async (t) => {
  for (const [what, coding, encoded] of ENCODED) {
    for (const [ended, close, sent] of [["closed halfway", closed, encoded.subarray(0, encoded.length >> 1)], ["reset halfway", reset, encoded.subarray(0, encoded.length >> 1)], ["closed one byte short", closed, encoded.subarray(0, encoded.length - 1)]]) {
      for (const cut of [false, true]) {
        const served = await rawServed(t, { "content-encoding": coding, ...CLOSE_DELIMITED }, sent, close);
        await assert.rejects(publicFetch(PUBLIC_PAGE, { ...served, cut }), unread(new RegExp(`^the page ended before its ${coding} stream did$`)), `${what}, ${ended}, cut ${cut}`);
        // A classification, not a retry: the page is dialled once.
        assert.equal(served.dials.count, 1, `${what}, ${ended}, cut ${cut}: dials`);
      }
    }
  }
});

test("a whole encoded page with no content-length reads whole, each coding, and its strict decoder is closed once it ends", async (t) => {
  for (const [what, coding, encoded] of ENCODED) {
    await strictDecoders(async (made) => {
      const answer = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": coding, ...CLOSE_DELIMITED }, encoded, closed));
      assert.equal(answer.body, LONG_PAGE, what);
      assert.equal(made.length, 1, `${what}: one strict decoder`);
      assert.equal(made[0].destroyed, true, `${what}: closed`);
      // zstd's window held to undici's own limit: no more set aside for a frame than undici's decoder would.
      if (coding === "zstd") assert.equal(made[0].madeWith?.params?.[zlib.constants.ZSTD_d_windowLogMax], 23, `${what}: window`);
    });
  }
});

test("a page cut by its own cap leaves the rest unread and its strict decoder closed: no work after the cut", async (t) => {
  // The connection held open, its reply never ended: the cap's cut, not the reply's end, closes the decoder.
  const held = () => undefined;
  await strictDecoders(async (made) => {
    const answer = await publicFetch(PUBLIC_PAGE, { ...(await rawServed(t, { "content-encoding": "gzip", ...CLOSE_DELIMITED }, gzipSync(LONG_PAGE), held)), cut: true, maxBytes: 1000 });
    assert.equal(answer.cut, true);
    assert.equal(answer.body.length <= 1000, true);
    assert.equal(made.length, 1);
    assert.equal(made[0].destroyed, true);
  });
});

test("a page that reached its cap before its connection was reset answers cut: each coding", async (t) => {
  // Far more than the cap on the wire, the connection held open until the reader has cut the page and let it go, then
  // reset: the reset always comes after the cut, which stays the answer.
  const page = `<html><body>${randomBytes(192 * 1024).toString("base64")}</body></html>`;
  const resetAfterTheCut = (socket) => {
    if (socket.destroyed) return;
    if (socket.readableEnded) socket.resetAndDestroy();
    else socket.once("end", () => socket.resetAndDestroy());
  };
  for (const [what, coding, encode] of [["gzip", "gzip", gzipSync], ["br", "br", brotliCompressSync], ["deflate", "deflate", deflateSync], ["zstd", "zstd", zstdCompressSync]]) {
    const answer = await publicFetch(PUBLIC_PAGE, { ...(await rawServed(t, { "content-encoding": coding, ...CLOSE_DELIMITED }, encode(page), resetAfterTheCut)), cut: true, maxBytes: 1000 });
    assert.equal(answer.cut, true, what);
    assert.equal(answer.body, page.slice(0, 1000), what);
  }
});

test("an encoded page not delimited by its connection's close, or naming more than one coding, or none, reads as before", async (t) => {
  const gz = gzipSync(LONG_PAGE);
  const half = gz.subarray(0, gz.length >> 1);
  // A content-length: the 6628 rule's. Stated as the cut's own length, the wire is whole and the gzip is not: undici's
  // lenient read, the page cut short, as before.
  const stated = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", "content-length": String(half.length), ...CLOSE_DELIMITED }, half, closed));
  assert.equal(stated.body.length < LONG_PAGE.length, true, "content-length");
  // Chunked, cut mid-chunk: its chunks' end never came, so it fails as a read to make again (readFailure's chunked rule),
  // whatever its coding.
  const chunked = Buffer.concat([Buffer.from(`${gz.length.toString(16)}\r\n`), half]);
  await assert.rejects(publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", "transfer-encoding": "chunked", ...CLOSE_DELIMITED }, chunked, closed)), unread(/^the page ended before its last chunk$/), "chunked");
  // Chunked, its chunks whole and their last one sent, the gzip in them cut: the chunks are its end, not the connection's
  // close. undici's lenient read, the page cut short, as before.
  const whole = Buffer.from(`${half.length.toString(16)}\r\n${half.toString("latin1")}\r\n0\r\n\r\n`, "latin1");
  const framed = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", "transfer-encoding": "chunked", ...CLOSE_DELIMITED }, whole, closed));
  assert.equal(framed.body.length < LONG_PAGE.length, true, "chunked, its chunks whole");
  // Two codings (gzip, then br over it): undici's lenient read, as before.
  const twice = brotliCompressSync(gz);
  const both = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip, br", ...CLOSE_DELIMITED }, twice.subarray(0, twice.length >> 1), closed));
  assert.equal(both.body.length < LONG_PAGE.length, true, "two codings");
  // gzip named on two header lines: two codings (gzip twice), read as undici reads them, whole or cut.
  const gzTwice = gzipSync(gz);
  const twiceWhole = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": ["gzip", "gzip"], ...CLOSE_DELIMITED }, gzTwice, closed));
  assert.equal(twiceWhole.body, LONG_PAGE, "gzip on two lines, whole");
  const twiceCut = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": ["gzip", "gzip"], ...CLOSE_DELIMITED }, gzTwice.subarray(0, gzTwice.length >> 1), closed));
  assert.equal(twiceCut.body.length < LONG_PAGE.length, true, "gzip on two lines, cut");
  // No coding: no end of its own to hold it to.
  const plain = await publicFetch(PUBLIC_PAGE, await rawServed(t, CLOSE_DELIMITED, LONG_PAGE.slice(0, 1000), closed));
  assert.equal(plain.body, LONG_PAGE.slice(0, 1000), "identity");
  // No body byte at all: an empty page, as before.
  const empty = await publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", ...CLOSE_DELIMITED }, Buffer.alloc(0), closed));
  assert.equal(empty.body, "", "empty");
});

test("an encoded page with no content-length whose bytes are not its coding's keeps undici's own error: only a cut maps", async (t) => {
  await assert.rejects(publicFetch(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", ...CLOSE_DELIMITED }, Buffer.from("not gzip at all, the whole of it"), closed)), (error) => !(error instanceof BrowserFailureError) && error.cause?.code === "Z_DATA_ERROR");
});

test("a body read that fails in the words of a cut coding but with another cause keeps its own error: the cause's class decides, never its words", async () => {
  const words = new Error("the gzip stream ended before its end");
  const failing = network({ answers: { [PUBLIC_PAGE]: () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("terminated", { cause: Object.assign(words, { coding: "gzip" }) })); } }), { status: 200, headers: { "content-type": "text/html", "content-encoding": "gzip" } }) } });
  // Every reader: a download's and a head's body is held to its coding's end as a page's is (READERS, below).
  for (const [reader, , read] of READERS) {
    await assert.rejects(read(PUBLIC_PAGE, failing), (error) => !(error instanceof BrowserFailureError) && error.cause === words, reader);
  }
});

// Every guarded read, one answer for a cut body ---------------------------------------------------------------------------

/** Each reader that reads a body: publicFetch (with `cut` and without), publicDownload and publicHead, with the noun its
 *  answer names the body by. */
const READERS = [
  ["publicFetch", "page", (url, options) => publicFetch(url, options)],
  ["publicFetch cut", "page", (url, options) => publicFetch(url, { ...options, cut: true })],
  ["publicDownload", "file", (url, options) => publicDownload(url, options)],
  ["publicHead", "file", (url, options) => publicHead(url, options)],
];
const MIB_BYTES = 1024 * 1024;
/** The bytes a reader answered: a page's text or a file's bytes, as a string. */
const readOf = (answer) => (typeof answer.body === "string" ? answer.body : Buffer.from(answer.bytes).toString("latin1"));

test("a chunked body whose connection drops before its last chunk fails as a read to make again, in our words, from every reader: closed, destroyed or reset, plain or gzip", async (t) => {
  // Node's server sends a body with no content-length chunked: its last chunk, never sent here, is its end.
  for (const [reader, noun, read] of READERS) {
    for (const [what, headers, body] of [["plain", {}, "x".repeat(40)], ["gzip", { "content-encoding": "gzip" }, GZ_CUT]]) {
      for (const [ended, close] of [["closed", closed], ["destroyed", destroyed], ["reset", reset]]) {
        await assert.rejects(read(PUBLIC_PAGE, await dropping(t, headers, close, body)), unread(new RegExp(`^the ${noun} ended before its last chunk$`)), `${reader}, ${what}, ${ended}`);
      }
    }
  }
});

test("a chunked body that undici's parser ends before its last chunk (HPE_INVALID_EOF_STATE) fails as the same read to make again, whatever the error's words", async () => {
  const eof = (message) => network({ answers: { [PUBLIC_PAGE]: () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError(message, { cause: Object.assign(new Error("Invalid EOF state"), { code: "HPE_INVALID_EOF_STATE" }) })); } }), { status: 200, headers: { "content-type": "text/html", "transfer-encoding": "chunked" } }) } });
  for (const [reader, noun, read] of READERS) {
    for (const message of ["terminated", "anything else"]) {
      await assert.rejects(read(PUBLIC_PAGE, eof(message)), unread(new RegExp(`^the ${noun} ended before its last chunk$`)), `${reader}, ${message}`);
    }
  }
});

test("a download or a head whose connection drops before its stated content-length fails as a read to make again, as a page does: closed, destroyed or reset, encoded or not", async (t) => {
  const cases = [
    ["connection: close, closed", { "content-length": "100", connection: "close" }, closed, "100"],
    ["kept alive, closed", { "content-length": "100" }, closed, "100"],
    ["kept alive, destroyed", { "content-length": "100" }, destroyed, "100"],
    ["kept alive, reset", { "content-length": "100" }, reset, "100"],
    ["gzip, kept alive, closed", { "content-encoding": "gzip", "content-length": String(GZ.length) }, closed, String(GZ.length), GZ_CUT],
    ["gzip, kept alive, reset", { "content-encoding": "gzip", "content-length": String(GZ.length) }, reset, String(GZ.length), GZ_CUT],
  ];
  for (const [reader, , read] of READERS.filter(([name]) => name === "publicDownload" || name === "publicHead")) {
    for (const [what, headers, close, stated, body] of cases) {
      await assert.rejects(read(PUBLIC_PAGE, await dropping(t, headers, close, body)), unread(new RegExp(`^the file ended short of the ${stated} bytes its host stated$`)), `${reader}, ${what}`);
    }
  }
});

test("a download or a head of an encoded file with no content-length whose connection closes before its coding's end fails as a read to make again, dialled once: every coding, closed or reset", async (t) => {
  for (const [reader, , read] of READERS.filter(([name]) => name === "publicDownload" || name === "publicHead")) {
    for (const [what, coding, encoded] of ENCODED) {
      for (const [ended, close, sent] of [["closed halfway", closed, encoded.subarray(0, encoded.length >> 1)], ["reset halfway", reset, encoded.subarray(0, encoded.length >> 1)], ["closed one byte short", closed, encoded.subarray(0, encoded.length - 1)]]) {
        const served = await rawServed(t, { "content-encoding": coding, ...CLOSE_DELIMITED }, sent, close);
        await assert.rejects(read(PUBLIC_PAGE, served), unread(new RegExp(`^the file ended before its ${coding} stream did$`)), `${reader}, ${what}, ${ended}`);
        assert.equal(served.dials.count, 1, `${reader}, ${what}, ${ended}: dials`);
      }
    }
  }
});

test("a whole body reads whole from every reader: chunked, plain or gzip, and an encoded one with no content-length, each coding", async (t) => {
  const chunked = async (body, headers) => {
    const marker = `/${randomUUID()}`;
    const server = await listen((req, res) => {
      if (req.url !== `${marker}/page`) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "text/html", ...headers });
      res.end(body);
    });
    t.after(() => server.close());
    return { lookup: async () => [PUBLIC], fetchImpl: (url, init) => undiciFetch(`http://127.0.0.1:${server.address().port}${marker}${new URL(url).pathname}`, init) };
  };
  for (const [reader, , read] of READERS) {
    assert.equal(readOf(await read(PUBLIC_PAGE, await chunked(LONG_PAGE, {}))), LONG_PAGE, `${reader}, chunked`);
    assert.equal(readOf(await read(PUBLIC_PAGE, await chunked(gzipSync(LONG_PAGE), { "content-encoding": "gzip" }))), LONG_PAGE, `${reader}, chunked gzip`);
    for (const [what, coding, encoded] of ENCODED) {
      assert.equal(readOf(await read(PUBLIC_PAGE, await rawServed(t, { "content-encoding": coding, ...CLOSE_DELIMITED }, encoded, closed))), LONG_PAGE, `${reader}, ${what}`);
    }
  }
});

test("a head's own cut of a whole encoded file is the file's head, never a cut body: each coding, with no content-length and with one, closed after it", async (t) => {
  const head = 1000;
  for (const [what, coding, encoded] of ENCODED) {
    for (const [framing, headers] of [["no content-length", CLOSE_DELIMITED], ["content-length", { "content-length": String(encoded.length) }]]) {
      const answer = await publicHead(PUBLIC_PAGE, { ...(await rawServed(t, { "content-encoding": coding, ...headers }, encoded, closed)), maxBytes: head });
      assert.equal(answer.cut, true, `${what}, ${framing}: cut`);
      assert.equal(readOf(answer), LONG_PAGE.slice(0, head), `${what}, ${framing}: its first ${head} bytes`);
    }
  }
});

test("a fast host's 40 MiB gzip file: a head reads its first bytes and stops, a download over the cap is refused, neither taken for a cut body", { timeout: 60_000 }, async (t) => {
  // Bytes that do not compress, so the wire carries all 40 MiB, sent at once.
  const file = Buffer.alloc(40 * MIB_BYTES);
  for (let at = 0; at < file.length; at += 4) file.writeUInt32LE((Math.imul(at, 2654435761) ^ 0x9e3779b9) >>> 0, at);
  const encoded = gzipSync(file, { level: 1 });
  for (const [framing, headers] of [["no content-length", CLOSE_DELIMITED], ["content-length", { "content-length": String(encoded.length) }]]) {
    const answer = await publicHead(PUBLIC_PAGE, { ...(await rawServed(t, { "content-encoding": "gzip", ...headers }, encoded, closed)), maxBytes: 2 * MIB_BYTES });
    assert.equal(answer.cut, true, `${framing}: cut`);
    assert.ok(Buffer.from(answer.bytes).equals(file.subarray(0, 2 * MIB_BYTES)), `${framing}: its first 2 MiB`);
    await assert.rejects(publicDownload(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", ...headers }, encoded, closed)), refused(/^refused: the file is over 5 MiB$/), `${framing}: download`);
  }
});

test("a body read that fails with undici's words but another cause keeps its own error from every reader, chunked or not: the code decides, never the message", async () => {
  const failing = (headers) => network({ answers: { [PUBLIC_PAGE]: () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_ABORTED" }) })); } }), { status: 200, headers: { "content-type": "text/html", ...headers } }) } });
  for (const [reader, , read] of READERS) {
    for (const headers of [{ "transfer-encoding": "chunked" }, { "content-length": "100" }, {}]) {
      await assert.rejects(read(PUBLIC_PAGE, failing(headers)), (error) => !(error instanceof BrowserFailureError) && error.message === "terminated" && error.cause?.code === "UND_ERR_ABORTED", `${reader}, ${JSON.stringify(headers)}`);
    }
  }
});

test("a body with no content-length or transfer-encoding ends where its connection closes, closed or reset, from every reader: nothing to hold it to", async (t) => {
  // HTTP/1.1 gives such a reply no end of its own: its cut is its end, as in any client. Pinned so a change is seen.
  for (const [reader, , read] of READERS) {
    for (const [ended, close] of [["closed", closed], ["reset", reset]]) {
      assert.equal(readOf(await read(PUBLIC_PAGE, await rawServed(t, CLOSE_DELIMITED, LONG_PAGE.slice(0, 500), close))), LONG_PAGE.slice(0, 500), `${reader}, ${ended}`);
    }
  }
});

test("a body with no stated length whose connection drops before it ends fails as a read to make again, from every reader, whatever the error's words: the code decides", async () => {
  // undici fails such a read with a dropped connection when the reader is behind its socket; a stated length or a chunked body keep their own words.
  const dropped = (code, message) => network({ answers: { [PUBLIC_PAGE]: () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError(message, { cause: Object.assign(new Error("closed"), { code }) })); } }), { status: 200, headers: { "content-type": "text/html" } }) } });
  for (const [reader, noun, read] of READERS) {
    for (const code of ["UND_ERR_SOCKET", "ECONNRESET"]) {
      for (const message of ["terminated", "anything else"]) {
        await assert.rejects(read(PUBLIC_PAGE, dropped(code, message)), unread(new RegExp(`^the ${noun}'s connection was cut before the ${noun} ended$`)), `${reader}, ${code}, ${message}`);
      }
    }
  }
});

test("a large encoded body with no content-length whose connection is reset after its last byte, read behind its socket, fails as a read to make again from every reader", { timeout: 60_000 }, async (t) => {
  // 4 MiB of incompressible text, gzip, close-delimited: the reset lands while the reader still holds bytes unread, and the read is cut
  // either as a dropped connection or as a coding that never ended; both are a read to make again.
  const page = `<html><body>${randomBytes(3 * MIB_BYTES).toString("base64")}</body></html>`;
  const gz = gzipSync(page);
  for (const [reader, noun, read] of READERS) {
    const words = new RegExp(`^the ${noun}(?:'s connection was cut before the ${noun} ended| ended before its gzip stream did)$`);
    await assert.rejects(read(PUBLIC_PAGE, await rawServed(t, { "content-encoding": "gzip", ...CLOSE_DELIMITED }, gz, reset)), unread(words), reader);
  }
});

/** Reads `/page` in a child process, through `read` (publicFetch, publicDownload, publicHead or publicUpload), from a raw server in that child that
 *  sends a 200 with `headers` and `body` (given on the child's stdin), then ends its connection by `how` (end, a FIN, or resetAndDestroy, a reset).
 *  Answers the child's exit code (killed at a 60 s deadline), its stderr, and what the read answered: `ok` with the length read (null for an
 *  upload, whose answer's body is not read) and the status, or `failed` with the failure's code and retryable flag (or the error's name). */
function readInChild(read, headers, body, how) {
  const dist = new URL("../dist/index.js", import.meta.url).href;
  const code = `
    import net from "node:net";
    import { createRequire } from "node:module";
    const { fetch: undiciFetch } = createRequire(new URL(${JSON.stringify(new URL("../package.json", import.meta.url).href)}))("undici");
    const { ${read} } = await import(${JSON.stringify(dist)});
    const parts = [];
    for await (const part of process.stdin) parts.push(part);
    const body = Buffer.concat(parts);
    const server = net.createServer((socket) => socket.on("error", () => undefined).once("data", () => {
      socket.write("HTTP/1.1 200 OK\\r\\ncontent-type: text/html\\r\\n" + ${JSON.stringify(Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join(""))} + "\\r\\n");
      socket.write(body, () => (${JSON.stringify(how)} === "reset" ? socket.resetAndDestroy() : socket.end()));
    }));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const fetchImpl = (url, init) => undiciFetch("http://127.0.0.1:" + server.address().port + "/page", init);
    let answer;
    try {
      const options = { lookup: async () => ["93.184.216.34"], fetchImpl };
      const got = ${JSON.stringify(read)} === "publicUpload" ? await ${read}("https://public.example/page", new Uint8Array([1, 2, 3]), options) : await ${read}("http://public.example/page", options);
      answer = { ok: true, length: (got.body ?? got.bytes)?.length ?? null, status: got.status };
    } catch (error) {
      answer = { ok: false, code: error.failure?.code ?? error.name, retryable: error.failure?.retryable ?? null };
    }
    server.close();
    process.stdout.write(JSON.stringify(answer));
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
    child.stdin.end(body);
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    // A child that never ends is killed at the deadline and reported as such, with what it wrote.
    const deadline = setTimeout(() => { err += "\n[killed at the 60 s deadline]"; child.kill("SIGKILL"); }, 60_000);
    child.on("close", (exit) => { clearTimeout(deadline); resolve({ exit, err, answer: out ? JSON.parse(out) : null }); });
  });
}
/** A page of incompressible text, and its gzip bytes: read in more than one chunk. */
const BULK_PAGE = `<html><body>${randomBytes(768 * 1024).toString("base64")}</body></html>`;
const BULK_GZ = gzipSync(BULK_PAGE);

test("the fetch path keeps its process running and answers the read: publicFetch, publicDownload, publicHead and publicUpload, the connection closed or reset", async () => {
  for (const [read, headers, body, whole] of [
    ["publicFetch", { "content-encoding": "gzip", connection: "close" }, BULK_GZ, BULK_PAGE.length],
    ["publicFetch", { connection: "close" }, Buffer.from(BULK_PAGE), BULK_PAGE.length],
    ["publicDownload", { "content-encoding": "gzip", connection: "close" }, BULK_GZ, BULK_PAGE.length],
    ["publicDownload", { connection: "close" }, Buffer.from(BULK_PAGE), BULK_PAGE.length],
    ["publicHead", { "content-encoding": "gzip", connection: "close" }, BULK_GZ, BULK_PAGE.length],
    ["publicHead", { connection: "close" }, Buffer.from(BULK_PAGE), BULK_PAGE.length],
    ["publicUpload", { "content-encoding": "gzip", connection: "close" }, BULK_GZ, null],
    ["publicUpload", { connection: "close" }, Buffer.from(BULK_PAGE), null],
  ]) {
    // Closed after the last byte: the whole page, the process alive.
    const closed = await readInChild(read, headers, body, "end");
    assert.equal(closed.exit, 0, `${read} ${JSON.stringify(headers)} closed: ${closed.err.slice(0, 300)}`);
    assert.deepEqual(closed.answer, { ok: true, length: whole, status: 200 }, `${read} ${JSON.stringify(headers)} closed`);
    // Reset after the last byte: a reset may drop what was still on its way. The process lives, and the read is the page
    // or, for an encoded page publicFetch reads, a read to make again; never anything else.
    const reset = await readInChild(read, headers, body, "reset");
    assert.equal(reset.exit, 0, `${read} ${JSON.stringify(headers)} reset: ${reset.err.slice(0, 300)}`);
    assert.equal(reset.answer.ok ? reset.answer.length === null || reset.answer.length <= whole : reset.answer.code === "command_failed" && reset.answer.retryable === true, true, `${read} ${JSON.stringify(headers)} reset: ${JSON.stringify(reset.answer)}`);
  }
});

test("a reply no reader takes is held back on the wire: what waits unread stays bounded", async (t) => {
  // A server with far more to send than the cap, and a fetch whose body is left unread for a while: undici holds the reply back while
  // its body waits, then the reader takes what came and refuses it over its cap.
  const maxBytes = 64 * 1024;
  const block = Buffer.alloc(64 * 1024, 0x61);
  let written;
  const done = new Promise((resolve) => { written = resolve; });
  const server = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("close", () => written(socket.bytesWritten));
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\n");
      let left = 1024;
      const pump = () => { while (left > 0 && !socket.destroyed) { left -= 1; if (!socket.write(block)) { socket.once("drain", pump); return; } } if (left === 0) socket.end(); };
      pump();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const fetchImpl = async (url, init) => {
    const res = await undiciFetch(`http://127.0.0.1:${server.address().port}/page`, init);
    await new Promise((resolve) => setTimeout(resolve, 500));
    return res;
  };
  await assert.rejects(publicFetch(PUBLIC_PAGE, { lookup: async () => [PUBLIC], fetchImpl, maxBytes }), refused(/^refused: the page is over 65536 bytes$/));
  const sent = await done;
  // What the body's own buffer and the loopback's socket buffers held; never all the server had to send.
  assert.equal(sent < 16 * 1024 * 1024, true, `sent ${sent}`);
});

test("a page over its cap from a fast host reads as its first bytes, cut, or a file over it is refused: each framing, encoded or not", async (t) => {
  // The host sends the whole reply at once, faster than the reader takes it; the read is held to the default cap.
  const page = `<html><body>${randomBytes(3 * PUBLIC_MAX_BYTES).toString("base64")}</body></html>`;
  const gz = gzipSync(page);
  const chunked = (bytes) => Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from("\r\n0\r\n\r\n")]);
  for (const [name, headers, body] of [
    ["gzip, its length stated", { "content-encoding": "gzip", "content-length": gz.length, connection: "close" }, gz],
    ["gzip, chunked", { "content-encoding": "gzip", "transfer-encoding": "chunked", connection: "close" }, chunked(gz)],
    ["gzip, ended by its connection", { "content-encoding": "gzip", ...CLOSE_DELIMITED }, gz],
    ["plain, its length stated", { "content-length": Buffer.byteLength(page), connection: "close" }, Buffer.from(page)],
    ["plain, ended by its connection", CLOSE_DELIMITED, Buffer.from(page)],
  ]) {
    const answer = await publicFetch(PUBLIC_PAGE, { ...(await rawServed(t, headers, body, (socket) => socket.end())), cut: true });
    assert.equal(answer.cut, true, name);
    assert.equal(answer.body.length, PUBLIC_MAX_BYTES, name);
    assert.equal(answer.body === page.slice(0, PUBLIC_MAX_BYTES), true, `${name}: the page's first bytes`);
    // publicHead: the file's first bytes, cut. publicDownload: the file refused over its cap.
    const head = await publicHead(PUBLIC_PAGE, await rawServed(t, headers, body, (socket) => socket.end()));
    assert.equal(head.cut, true, `publicHead, ${name}`);
    assert.equal(Buffer.from(head.bytes).equals(Buffer.from(page).subarray(0, PUBLIC_MAX_BYTES)), true, `publicHead, ${name}: the file's first bytes`);
    await assert.rejects(publicDownload(PUBLIC_PAGE, await rawServed(t, headers, body, (socket) => socket.end())), refused(/^refused: the file is over 5 MiB$/), `publicDownload, ${name}`);
  }
});

// A zstd frame's window ------------------------------------------------------------------------------------------------

/** LONG_PAGE (20026 bytes) zstd-encoded as a stream, its frame declaring a window of 2^`log` bytes whatever the page's
 *  size: a stream's frame states no content size, so its window is not shrunk to it. */
const zstdWindowed = (log) => new Promise((resolve, reject) => {
  const out = [];
  const encoder = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_windowLog]: log } });
  encoder.on("data", (bytes) => out.push(bytes)).on("end", () => resolve(Buffer.concat(out))).on("error", reject);
  encoder.end(LONG_PAGE);
});
/** `encoded` under each framing: its length stated, chunked, and delimited by its connection's close. */
const zstdFramings = (encoded) => [
  ["content-length", { "content-encoding": "zstd", "content-length": String(encoded.length), connection: "close" }, encoded],
  ["chunked", { "content-encoding": "zstd", "transfer-encoding": "chunked", connection: "close" }, Buffer.concat([Buffer.from(`${encoded.length.toString(16)}\r\n`), encoded, Buffer.from("\r\n0\r\n\r\n")])],
  ["no content-length", { "content-encoding": "zstd", ...CLOSE_DELIMITED }, encoded],
];
/** A refusal that is not retryable, and not undici's raw TypeError. */
const refusedOnce = (pattern) => (error) => refused(pattern)(error) && error.failure.retryable !== true && !(error instanceof TypeError);

test("a zstd body whose frame declares a window over 8 MiB is refused, never retried, from every reader and framing, however small the body", async (t) => {
  const encoded = await zstdWindowed(24);
  assert.equal(encoded.length < 20_000, true, `a small body: ${encoded.length} bytes`);
  for (const [reader, noun, read] of READERS) {
    for (const [framing, headers, body] of zstdFramings(encoded)) {
      await assert.rejects(read(PUBLIC_PAGE, await rawServed(t, headers, body, closed)), refusedOnce(new RegExp(`^refused: the ${noun}'s zstd window is over 8 MiB$`)), `${reader}, ${framing}`);
    }
  }
});

test("a zstd body whose frame declares a window of exactly 8 MiB reads whole from every reader and framing, as an ordinary zstd body does", async (t) => {
  for (const [what, encoded] of [["a window of 2^23", await zstdWindowed(23)], ["zstd's own window", zstdCompressSync(LONG_PAGE)]]) {
    for (const [reader, , read] of READERS) {
      for (const [framing, headers, body] of zstdFramings(encoded)) {
        assert.equal(readOf(await read(PUBLIC_PAGE, await rawServed(t, headers, body, closed))), LONG_PAGE, `${what}, ${reader}, ${framing}`);
      }
    }
  }
});

test("a zstd window is refused by its decoder's code alone: its words with another code keep their error, its code with other words is refused", async () => {
  const failing = (cause) => network({ answers: { [PUBLIC_PAGE]: () => new Response(new ReadableStream({ pull(controller) { controller.error(new TypeError("terminated", { cause })); } }), { status: 200, headers: { "content-type": "text/html", "content-encoding": "zstd" } }) } });
  for (const [reader, noun, read] of READERS) {
    const words = Object.assign(new Error("Frame requires too much memory for decoding (windowTooLarge)"), { code: "ZSTD_error_corruption_detected" });
    await assert.rejects(read(PUBLIC_PAGE, failing(words)), (error) => error instanceof TypeError && error.cause === words, `${reader}: the words alone`);
    const code = Object.assign(new Error("a decoder's own words"), { code: "ZSTD_error_frameParameter_windowTooLarge" });
    await assert.rejects(read(PUBLIC_PAGE, failing(code)), refusedOnce(new RegExp(`^refused: the ${noun}'s zstd window is over 8 MiB$`)), `${reader}: the code alone`);
  }
});
