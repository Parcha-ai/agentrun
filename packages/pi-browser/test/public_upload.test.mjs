// The public-host guard's write: one PUT of a caller's bytes to a public host, https only and following no redirect. The
// hop is checked as publicFetch checks it (public_fetch.test.mjs) and dialled at the address checked: the network is a
// table here, no socket.
import assert from "node:assert/strict";
import test from "node:test";
import { BrowserFailureError, publicUpload } from "../dist/index.js";

const PUBLIC = "93.184.216.34";
const PRIVATE = "10.0.0.5"; // key-gate: denylist an address the guard must refuse
const LINK_LOCAL = "169.254.169.254"; // key-gate: denylist the metadata address the guard must refuse
/** Every byte value once, 0 to 255: a body no text encoding leaves intact. */
const BINARY = Uint8Array.from({ length: 256 }, (_, i) => i);

/** A table network: names resolve from `names` (a public address by default), each URL answers from `answers`, else 200.
 *  `dialled` lists every URL a request was made for, `asked` each request's init. */
function network({ names = {}, answers = {} } = {}) {
  const dialled = [];
  const asked = [];
  return {
    dialled,
    asked,
    lookup: async (host) => names[host] ?? [PUBLIC],
    fetchImpl: async (url, init) => {
      dialled.push(url.href);
      asked.push(init);
      const answer = answers[url.href];
      return answer ? answer() : new Response(null, { status: 200 });
    },
  };
}

const refused = (pattern) => (error) => error instanceof BrowserFailureError && error.failure.code === "refused" && pattern.test(error.message);

test("the bytes go out once as a PUT, byte for byte, with no type unless one is given, and the answer is the status and URL", async () => {
  const net = network();
  assert.deepEqual(await publicUpload("https://storage.example/up?sig=1", BINARY, net), { url: "https://storage.example/up?sig=1", status: 200 });
  assert.deepEqual(net.dialled, ["https://storage.example/up?sig=1"]);
  const [init] = net.asked;
  assert.equal(init.method, "PUT");
  assert.deepEqual([...new Uint8Array(init.body)], [...BINARY]);
  assert.equal(init.redirect, "manual", "a redirect is the guard's to refuse, never the fetch's to follow");
  const headers = new Headers(init.headers);
  assert.equal(headers.get("content-type"), null, "no type is sent unless the caller names one");
  assert.equal(headers.get("user-agent"), "pi-browser");
  assert.ok(init.dispatcher, "dialled through the pinned lookup");

  const typed = network();
  await publicUpload("https://storage.example/up", BINARY, { ...typed, contentType: "audio/wav", userAgent: "AgentRun" });
  assert.equal(new Headers(typed.asked[0].headers).get("content-type"), "audio/wav");
  assert.equal(new Headers(typed.asked[0].headers).get("user-agent"), "AgentRun");
});

test("a host's error status comes back as it answered, for the caller to refuse", async () => {
  const net = network({ answers: { "https://storage.example/up": () => new Response("expired", { status: 403 }) } });
  assert.deepEqual(await publicUpload("https://storage.example/up", BINARY, net), { url: "https://storage.example/up", status: 403 });
});

test("http, a user name or password, a port other than 80 or 443 and a private host are refused, nothing dialled", async () => {
  for (const [url, names, pattern] of [
    ["http://storage.example/up", {}, /^refused: http: is not https$/],
    ["https://user:pass@storage.example/up", {}, /^refused: the URL holds a user name or password$/],
    ["https://storage.example:8443/up", {}, /^refused: port 8443 is not 80 or 443$/],
    ["https://inside.example/up", { "inside.example": [PRIVATE] }, /^refused: inside\.example is not a public host$/],
    ["https://meta.example/up", { "meta.example": [PUBLIC, LINK_LOCAL] }, /^refused: meta\.example is not a public host$/],
    ["https://storage.localhost/up", {}, /^refused: storage\.localhost is not a public host$/],
  ]) {
    const net = network({ names });
    await assert.rejects(publicUpload(url, BINARY, net), refused(pattern), url);
    assert.deepEqual(net.dialled, [], `${url} was never dialled`);
  }
});

test("a redirect is refused and its target never dialled: the bytes go to the URL given or nowhere", async () => {
  const net = network({ answers: { "https://storage.example/up": () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/up" } }) } });
  await assert.rejects(publicUpload("https://storage.example/up", BINARY, net), refused(/^refused: a redirect, and this upload follows none$/));
  assert.deepEqual(net.dialled, ["https://storage.example/up"]);
});

test("the signal ends the upload: an aborted one is never dialled", async () => {
  const net = network();
  const stop = new AbortController();
  stop.abort(new Error("stopped"));
  await assert.rejects(publicUpload("https://storage.example/up", BINARY, { ...net, signal: stop.signal }), /stopped/);
  assert.deepEqual(net.dialled, []);
});
