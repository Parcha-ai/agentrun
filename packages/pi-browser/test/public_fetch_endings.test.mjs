// How a reply's connection ended, as the readers see it, on a real loopback socket: a chunked reply cut once its
// connection ended fails as a read to make again whatever undici names its parser's error; a reply with nothing but its
// connection's close to end it, reset before its host closed it, is kept and marked on a page; and the hop's dispatcher
// keeps that ending per socket, dials only the address its name was checked at, and adds no listeners per request.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { fetch as undiciFetch, errors as undiciErrors } from "undici";
import { BrowserFailureError, publicDownload, publicFetch, publicHead } from "../dist/index.js";
import { endingOf, hopDispatcher } from "../dist/core/public-fetch.js";

const PUBLIC = "93.184.216.34";
const PAGE_URL = "http://public.example/page";
const BODY = Buffer.alloc(64 * 1024, "a");

const unread = (pattern) => (error) => error instanceof BrowserFailureError && error.failure.code === "command_failed" && error.failure.retryable === true && pattern.test(error.message);
const fin = (socket) => socket.end();
const reset = (socket) => socket.resetAndDestroy();
/** A reset once the reader has taken `n` bytes of body. A reset any sooner can drop bytes still on their way, so a row
 *  that counts what came waits for it to be read. */
const resetAfter = (n) => (socket, reader) => reader.read(n).then(() => socket.resetAndDestroy());

/** A raw HTTP/1.1 server: each connection's first request is answered by `serve(socket, n, reader)`, `n` the
 *  connection's number from 1. `reader.read(n)` settles once the reader has taken n bytes of body, `reader.ended()` once
 *  it has read the body to its end. Its connections are destroyed when the test ends. The readers reach it through
 *  `fetchImpl`, as from a public host whose name was checked. */
async function rawServer(t, serve) {
  const sockets = new Set();
  let n = 0;
  let taken = 0;
  let ended = false;
  const waiting = new Set();
  const settle = () => { for (const wait of waiting) if (wait()) waiting.delete(wait); };
  const when = (ready) => new Promise((resolve) => {
    const wait = () => ready() && (resolve(), true);
    if (!wait()) waiting.add(wait);
  });
  const reader = { read: (bytes) => when(() => taken >= bytes), ended: () => when(() => ended) };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    const mine = (n += 1);
    socket.once("data", () => serve(socket, mine, reader));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const port = server.address().port;
  const fetchImpl = async (url, init) => {
    const res = await undiciFetch(`http://127.0.0.1:${port}${new URL(url).pathname}`, init);
    if (!res.body) return res;
    const body = res.body.pipeThrough(new TransformStream({
      transform(chunk, controller) { taken += chunk.byteLength; settle(); controller.enqueue(chunk); },
      flush() { ended = true; settle(); },
    }));
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  return { port, lookup: async () => [PUBLIC], fetchImpl };
}

const head = (lines) => `HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n${lines.map((line) => `${line}\r\n`).join("")}\r\n`;
/** A 200 whose `headers` and `bytes` are written, then its connection ended by `end(socket, reader)`. */
const replying = (headers, bytes, end) => (socket, n, reader) => {
  socket.write(head(headers));
  socket.write(bytes, () => setImmediate(() => end(socket, reader)));
};

const READERS = [["publicFetch", publicFetch], ["publicDownload", publicDownload], ["publicHead", publicHead]];
const noun = (name) => (name === "publicFetch" ? "page" : "file");

test("a chunked reply that says connection: close and is cut, mid-chunk or mid-size-line, by its host's close or a reset, fails as a read to make again from every reader", async (t) => {
  const chunk = (bytes) => Buffer.concat([Buffer.from(`${bytes.length.toString(16)}\r\n`), bytes, Buffer.from("\r\n")]);
  const CUTS = {
    "mid-chunk": Buffer.concat([Buffer.from("10000\r\n"), BODY.subarray(0, 30_000)]),
    "mid-size-line": Buffer.concat([chunk(BODY.subarray(0, 4096)), Buffer.from("10")]),
  };
  for (const [where, bytes] of Object.entries(CUTS)) {
    for (const [how, end] of [["closed", fin], ["reset", reset]]) {
      for (const [name, read] of READERS) {
        const host = await rawServer(t, replying(["transfer-encoding: chunked", "connection: close"], bytes, end));
        await assert.rejects(read(PAGE_URL, host), unread(new RegExp(`^the ${noun(name)} ended before its last chunk$`)), `${name} ${where} ${how}`);
      }
    }
  }
});

test("a chunked reply that breaks the protocol while its connection is still open is thrown as it came: a reply that broke, not one cut short", async (t) => {
  for (const [name, read] of READERS) {
    const host = await rawServer(t, (socket) => socket.write(head(["transfer-encoding: chunked", "connection: close"]) + "zz\r\nxx\r\n"));
    await assert.rejects(read(PAGE_URL, host), (error) => !(error instanceof BrowserFailureError) && error.cause instanceof undiciErrors.HTTPParserError, name);
  }
});

test("a reply with nothing but its connection's close to end it: closed by its host it is whole and unmarked; reset before that close, a page keeps what came and says reset, a file is answered as it came", async (t) => {
  const half = BODY.subarray(0, BODY.length >> 1);
  const CASES = [
    // [what, bytes, end, a page's reset]
    ["whole, closed", BODY, fin, false],
    ["whole, closed, then reset", BODY, (socket, reader) => { socket.end(); reader.ended().then(() => socket.resetAndDestroy()); }, false],
    ["half, reset", half, resetAfter(half.length), true],
    // A host that resets every connection after a whole page: HTTP/1.1 can't tell it from a short one, so it is marked.
    ["whole, reset", BODY, resetAfter(BODY.length), true],
  ];
  for (const [what, bytes, end, marked] of CASES) {
    for (const cut of [false, true]) {
      const page = await publicFetch(PAGE_URL, { ...(await rawServer(t, replying([], bytes, end))), cut });
      assert.equal(page.body.length, bytes.length, `${what}, cut ${cut}: what came is kept`);
      assert.equal(page.reset, marked ? true : undefined, `${what}, cut ${cut}`);
      assert.equal(page.cut, undefined, `${what}, cut ${cut}: never the cap's cut`);
    }
    for (const [name, read] of READERS.slice(1)) {
      const file = await read(PAGE_URL, await rawServer(t, replying([], bytes, end)));
      assert.equal(file.bytes.length, bytes.length, `${name} ${what}`);
      assert.equal("reset" in file, false, `${name} ${what}: a file says nothing of it`);
    }
  }
  // A coding's own end says a body is whole: a gzip reply with no length, whole, then reset with no close, is unmarked.
  const gz = gzipSync(BODY);
  const coded = await publicFetch(PAGE_URL, await rawServer(t, replying(["content-encoding: gzip"], gz, resetAfter(BODY.length))));
  assert.equal(coded.body.length, BODY.length, "gzip, whole, reset");
  assert.equal(coded.reset, undefined, "gzip, whole, reset: its coding ended it");
  // A length, chunking or a coding ends a reply on its own: a reset after it marks nothing.
  const chunked = Buffer.from(`${BODY.length.toString(16)}\r\n${BODY.toString("latin1")}\r\n0\r\n\r\n`, "latin1");
  for (const [what, headers, bytes] of [["a length", [`content-length: ${BODY.length}`], BODY], ["chunked", ["transfer-encoding: chunked"], chunked]]) {
    const page = await publicFetch(PAGE_URL, await rawServer(t, replying(headers, bytes, resetAfter(BODY.length))));
    assert.equal(page.body.length, BODY.length, what);
    assert.equal(page.reset, undefined, what);
  }
});

test("a hop's ending is its socket's own: a reply on a second socket, closed by its host, is unmarked after a first socket was reset", async (t) => {
  // Two requests on one hop's dispatcher, one connection at a time: the first reply's connection is reset, the second's
  // closed by its host.
  const host = await rawServer(t, (socket, n) => replying([], BODY, n === 1 ? reset : fin)(socket));
  const hop = hopDispatcher("127.0.0.1");
  t.after(() => hop.agent.close());
  const endings = [];
  for (let i = 0; i < 2; i++) {
    const res = await undiciFetch(`http://127.0.0.1:${host.port}/page`, { dispatcher: hop.agent });
    const ending = hop.reply();
    await res.arrayBuffer();
    endings.push({ ...ending });
  }
  assert.deepEqual(endings.map(({ reset: was }) => was), [true, false], JSON.stringify(endings));
  assert.equal(endings[1].ended, true, "the second socket's host closed it");
});

test("a socket kept alive for many requests holds one pair of the hop's listeners, and they come off when it closes", async (t) => {
  const host = await rawServer(t, function answer(socket) {
    socket.write(`${head([`content-length: ${BODY.length}`])}`);
    socket.write(BODY);
    socket.once("data", () => answer(socket));
  });
  const sockets = [];
  const hop = hopDispatcher("127.0.0.1", (socket) => sockets.push(socket));
  const counts = [];
  for (let i = 0; i < 20; i++) {
    await (await undiciFetch(`http://127.0.0.1:${host.port}/page`, { dispatcher: hop.agent })).arrayBuffer();
    counts.push([sockets[0].listenerCount("end"), sockets[0].listenerCount("error")]);
  }
  assert.equal(sockets.length, 1, "kept alive: one socket for every request");
  assert.deepEqual(new Set(counts.map(String)).size, 1, `flat across 20 requests: ${JSON.stringify(counts)}`);
  // The hop's own pair (endingOf's `end` and `error`), there while the socket is open and gone once it closes.
  const ours = () => [sockets[0].listeners("end").some((fn) => fn.name === "end"), sockets[0].listeners("error").some((fn) => fn.name === "error")];
  assert.deepEqual(ours(), [true, true], "the hop's pair is on the open socket");
  const closed = new Promise((resolve) => sockets[0].once("close", resolve));
  await hop.agent.close();
  await closed;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ours(), [false, false], "and off once it closed");
});

test("a hop dials only the address its name was checked at: the name is never resolved again at the dial, whatever it would resolve to now", async (t) => {
  // rebind.example is never resolved here: a name under .example resolves nowhere, so a dial that asked any resolver for
  // it would fail. The pinned lookup answers the checked address (loopback, standing in for it), and the request reaches
  // it under the name it was made for.
  const seen = [];
  const server = net.createServer((socket) => socket.once("data", (request) => {
    seen.push(request.toString("latin1").split("\r\n").find((line) => /^host:/i.test(line)));
    socket.end("HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok");
  }));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const hop = hopDispatcher("127.0.0.1");
  t.after(() => hop.agent.close());
  const res = await undiciFetch(`http://rebind.example:${port}/${randomUUID()}`, { dispatcher: hop.agent });
  assert.equal(await res.text(), "ok");
  assert.deepEqual(seen, [`host: rebind.example:${port}`], "the request reached the checked address under its own name");
});

test("a socket's ending: a reset counts only before its host's close; one after it ends nothing the reply carried", () => {
  const ECONNRESET = () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
  const before = new net.Socket();
  const first = endingOf(before);
  before.emit("error", ECONNRESET());
  before.emit("end");
  assert.deepEqual(first, { ended: true, reset: true }, "reset, then closed");
  const after = new net.Socket();
  const second = endingOf(after);
  after.emit("end");
  after.emit("error", ECONNRESET());
  assert.deepEqual(second, { ended: true, reset: false }, "closed, then reset");
  const other = new net.Socket();
  const third = endingOf(other);
  other.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
  assert.deepEqual(third, { ended: false, reset: false }, "another error is no reset");
  for (const socket of [before, after, other]) socket.destroy();
});
