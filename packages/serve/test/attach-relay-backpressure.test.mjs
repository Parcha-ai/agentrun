// The attach relay's byte limits (computer-attach.ts joinSockets): two sockets joined frame by frame, where one side
// writes as fast as its socket takes frames and the other side does not read. The relay's queue toward the side that
// does not read stays bounded (the relay stops reading the writer instead), every byte arrives in order once the reader
// reads again, and a writer the pause does not stop is closed with 1008 on both sides, the relay saying so once. A close
// the server starts on a paused relayed socket reaches the other side at once, and a socket whose peer does not read
// holds at most one unsent ping.
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";

const { attachSocketOf, closeAttach, joinSockets } = await import("../dist/computer-attach.js");

const MIB = 1024 * 1024;
/** The most the relay may hold toward one side: chosen here, not read from the module. */
const RELAY_MEMORY_LIMIT = 16 * MIB;
const FRAME_BYTES = 64 * 1024;
/** What the first test's writer offers: far past what the kernel's socket buffers on a loopback path hold (a runner's
 *  can take tens of MiB), so the writer is held by the relay's pause and not only by a full kernel buffer. */
const TOTAL = 512 * MIB;
const FRAME_TEXT = "y".repeat(FRAME_BYTES);
/** Frame number `n`: its number, then a letter of its own repeated, so a frame lost, repeated, reordered or cut differs. */
const frame = (n) => {
  const head = `${String(n).padStart(10, "0")}:`;
  return head + String.fromCharCode(97 + (n % 26)).repeat(FRAME_BYTES - head.length);
};

/** A loopback WebSocket server and one client of it: the client and the server's side of that socket. */
async function socketPair(t) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: MIB, perMessageDeflate: false });
  await once(wss, "listening");
  const accepted = once(wss, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${wss.address().port}`, { maxPayload: MIB, perMessageDeflate: false });
  await once(client, "open");
  const [server] = await accepted;
  t.after(() => {
    client.terminate();
    server.terminate();
    wss.close();
  });
  return { client, server };
}

/** writer ↔ [relay: near | far] ↔ reader, the relay's two sockets joined. */
async function relayed(t, limits) {
  const left = await socketPair(t);
  const right = await socketPair(t);
  const relay = { near: left.server, far: right.client };
  joinSockets(relay.near, relay.far, undefined, limits);
  return { writer: left.client, reader: right.server, relay };
}

/** Writes numbered frames (frame(n), from `first`) to `writer` while its own socket takes them (under 1 MiB of its own
 *  queue), until `total` bytes are sent or no frame went for `stallMs`; samples `queue()` after each step and keeps its
 *  largest. */
async function pump(writer, total, queue, stallMs = 1_500, first = 0) {
  let sent = 0;
  let n = first;
  let most = 0;
  let progressed = Date.now();
  while (sent < total && Date.now() - progressed < stallMs && writer.readyState === WebSocket.OPEN) {
    if (writer.bufferedAmount < MIB) {
      writer.send(frame(n++));
      sent += FRAME_BYTES;
      progressed = Date.now();
    } else {
      await sleep(5);
    }
    most = Math.max(most, queue());
    if (sent % (16 * FRAME_BYTES) === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  return { sent, most, next: n };
}

test("a writer that keeps writing to a relayed socket whose reader stopped reading is held on its own socket: the relay's queue toward the reader stays under 16 MiB, and once the reader reads again every byte arrives, in order, the sockets open", { timeout: 120_000 }, async (t) => {
  const { writer, reader, relay } = await relayed(t);

  // An interactive exchange first: small frames each way pass at once.
  const toReader = once(reader, "message");
  writer.send("ls -la");
  assert.equal(String((await toReader)[0]), "ls -la");
  const toWriter = once(writer, "message");
  reader.send("total 0");
  assert.equal(String((await toWriter)[0]), "total 0");

  // The reader stops reading its socket; the writer writes as fast as its socket takes it.
  let received = 0;
  let expected = 0;
  let wrong;
  reader.on("message", (data) => {
    received += data.length;
    if (wrong === undefined && String(data) !== frame(expected)) wrong = `frame ${expected} arrived as ${String(data).slice(0, 11)}… (${data.length} bytes)`;
    expected += 1;
  });
  reader.pause();
  let paused = false;
  const { sent, most, next } = await pump(writer, TOTAL, () => ((paused ||= relay.near.isPaused), relay.far.bufferedAmount));
  assert.ok(most <= RELAY_MEMORY_LIMIT, `the relay held ${(most / MIB).toFixed(1)} MiB toward a reader that does not read (at most ${RELAY_MEMORY_LIMIT / MIB} MiB); the writer had sent ${(sent / MIB).toFixed(1)} MiB`);
  assert.ok(paused, "the relay stopped reading the writer");
  assert.ok(sent < TOTAL, `the writer was held before it sent all ${TOTAL / MIB} MiB (it sent ${(sent / MIB).toFixed(1)} MiB)`);

  // The reader reads again: everything the writer sent arrives, and the writer then finishes the rest.
  reader.resume();
  const rest = await pump(writer, TOTAL - sent, () => relay.far.bufferedAmount, 10_000, next);
  const deadline = Date.now() + 30_000;
  while (received < sent + rest.sent && Date.now() < deadline) await sleep(20);
  assert.equal(received, TOTAL, "every byte the writer sent arrived");
  assert.equal(wrong, undefined, "each frame arrived whole, once, in order");
  assert.equal(expected, TOTAL / FRAME_BYTES, "as many frames arrived as were sent");
  assert.ok(rest.most <= RELAY_MEMORY_LIMIT, `the relay held ${(rest.most / MIB).toFixed(1)} MiB during the steady transfer`);
  assert.equal(writer.readyState, WebSocket.OPEN);
  assert.equal(reader.readyState, WebSocket.OPEN);
});

test("a relay whose pause does not stop the writer closes both sides with 1008 once one side's queue passes its cap, and says which side did not read, once", { timeout: 30_000 }, async (t) => {
  const told = [];
  const capBytes = 2 * MIB;
  const { writer, reader, relay } = await relayed(t, { highWaterBytes: 256 * 1024, lowWaterBytes: 64 * 1024, capBytes, onOverflow: (side, queued) => told.push({ side, queued }) });
  // A writer the pause does not reach, as one whose frames were already read when the queue grew.
  relay.near.pause = () => undefined;
  reader.pause();
  const writerClosed = once(writer, "close");
  await pump(writer, 256 * MIB, () => relay.far.bufferedAmount);
  const [code, reason] = await writerClosed;
  assert.equal(code, 1008);
  assert.match(String(reason), /the relay held more than 2 MiB for a side that does not read/);
  assert.equal(told.length, 1, "told once");
  assert.equal(told[0].side, 1, "the far side (the reader) did not read");
  assert.ok(told[0].queued > capBytes && told[0].queued <= capBytes + 2 * MIB, `queued ${told[0].queued} bytes when it closed`);
  assert.ok(relay.far.readyState === WebSocket.CLOSING || relay.far.readyState === WebSocket.CLOSED, "the reader's side is closed too");
});

test("a relayed socket the server closes while the relay has it paused (a removed or moved computer) closes the other side at once with the same code, and its own close completes without waiting out ws's close timeout", { timeout: 30_000 }, async (t) => {
  const { writer, reader, relay } = await relayed(t);
  reader.pause();
  await pump(writer, TOTAL, () => relay.far.bufferedAmount);
  assert.equal(relay.near.isPaused, true, "the relay stopped reading the writer");
  const writerClosed = once(writer, "close");
  const started = Date.now();
  closeAttach(relay.near, 4401, "desk-1 was removed from this server's console");
  assert.ok(relay.far.readyState === WebSocket.CLOSING || relay.far.readyState === WebSocket.CLOSED, "the runner's side is closed at once, not after the box's side ends");
  const [code] = await writerClosed;
  assert.equal(code, 4401);
  await once(relay.near, "close");
  assert.ok(Date.now() - started < 5_000, `the paused side's close completed in ${Date.now() - started} ms, not ws's 30 s close timeout`);
});

test("an attach socket whose peer does not read holds at most one unsent ping: a beat with one still queued sends none, and pings go again once the peer reads", { timeout: 30_000 }, async (t) => {
  const { client, server } = await socketPair(t);
  const side = attachSocketOf(server, { heartbeatMs: 20, idleMs: 60_000 });
  let pings = 0;
  const ping = server.ping.bind(server);
  server.ping = (...args) => (pings++, ping(...args));
  client.pause();
  while (server.bufferedAmount < 4 * MIB) {
    side.send(FRAME_TEXT);
    await new Promise((resolve) => setImmediate(resolve));
  }
  pings = 0;
  await sleep(600);
  assert.ok(pings <= 1, `${pings} pings were queued behind frames the peer does not read (at most one)`);
  client.resume();
  const deadline = Date.now() + 10_000;
  while (server.bufferedAmount > 0 && Date.now() < deadline) await sleep(20);
  const before = pings;
  await sleep(300);
  assert.ok(pings > before + 2, `pings go again once the peer reads (${pings - before} in 300 ms)`);
});
