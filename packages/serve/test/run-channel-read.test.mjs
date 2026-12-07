// A frame that comes in many chunks: the channel gathers it once it is whole, so the bytes it copies stay about the
// frame's size, never the frame's size times its chunks (a copy of all that came before at each chunk). And however the
// chunks split the frames, heads included, each message reads whole and in order.
import assert from "node:assert/strict";
import { Duplex } from "node:stream";
import { test } from "node:test";

const { Channel, ChannelBroken } = await import("../dist/runner/run-channel.js");

const MiB = 1024 * 1024;

/** The bytes a channel writes for `posts` (each [to, method, args]), as its socket gets them. */
function framesOf(posts) {
  const written = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      written.push(chunk);
      done();
    },
  });
  const sender = new Channel(socket);
  for (const [to, method, args] of posts) sender.post(to, method, args);
  sender.close();
  return Buffer.concat(written);
}

/** A channel whose socket's chunks the test hands it (`feed`), and what its "sink" target was posted. */
function receiver(options) {
  const socket = new Duplex({
    read() {},
    write(_chunk, _encoding, done) {
      done();
    },
  });
  const closed = [];
  const channel = new Channel(socket, { ...options, onClose: (why) => closed.push(why) });
  const got = [];
  channel.expose("sink", (method, args) => void got.push({ method, args }));
  return { channel, got, closed, feed: (chunk) => socket.emit("data", chunk) };
}

/** `bytes` cut into chunks of `size` (the last one shorter). */
function chunked(bytes, size) {
  const chunks = [];
  for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, Math.min(at + size, bytes.length)));
  return chunks;
}

/** The bytes Buffer.concat makes while `run` runs. */
function concatBytes(run) {
  const concat = Buffer.concat;
  let bytes = 0;
  Buffer.concat = function (list, length) {
    const out = concat.call(this, list, length);
    bytes += out.length;
    return out;
  };
  try {
    run();
  } finally {
    Buffer.concat = concat;
  }
  return bytes;
}

test("a frame of 8 MiB read in 64 KiB chunks copies about its own size, not its size times its chunks", (t) => {
  const payload = Buffer.alloc(8 * MiB);
  for (let i = 0; i < payload.length; i += 4096) payload[i] = i % 251;
  const frame = framesOf([["sink", "put", [payload]]]);
  const { got, closed, feed } = receiver();
  const chunks = chunked(frame, 64 * 1024);
  const started = performance.now();
  const copied = concatBytes(() => {
    for (const chunk of chunks) feed(chunk);
  });
  t.diagnostic(`frame ${frame.length} bytes in ${chunks.length} chunks: ${copied} bytes copied, ${(performance.now() - started).toFixed(1)} ms`);
  assert.deepEqual(closed, []);
  assert.equal(got.length, 1);
  assert.ok(Buffer.from(got[0].args[0]).equals(payload), "the frame reads whole");
  // One gathering copy of the frame; a copy of all before at each chunk is about chunks/2 times the frame.
  assert.ok(copied <= 2 * frame.length, `copied ${copied} bytes for a frame of ${frame.length}`);
});

test("frames split at every kind of point, heads across chunks included, each read whole and in order", () => {
  const posts = [];
  for (let i = 0; i < 40; i++) posts.push(["sink", `m${i}`, [i % 13 === 0 ? "x".repeat(70_000 + i) : { i, words: "y".repeat(i * 13) }]]);
  const bytes = framesOf(posts);
  // Sizes that put a cut inside a head (1, 2, 3 bytes), at its end, inside a body, and many frames in one chunk.
  for (const sizes of [[1], [2], [3], [5], [7, 1, 2], [4096], [65_537], [bytes.length]]) {
    const { got, closed, feed } = receiver();
    let at = 0;
    for (let k = 0; at < bytes.length; k++) {
      const size = sizes[k % sizes.length];
      feed(bytes.subarray(at, Math.min(at + size, bytes.length)));
      at += size;
    }
    assert.deepEqual(closed, [], `sizes ${sizes}`);
    assert.deepEqual(got.map((g) => g.method), posts.map((p) => p[1]), `sizes ${sizes}`);
    assert.deepEqual(got.map((g) => g.args), posts.map((p) => p[2]), `sizes ${sizes}`);
  }
});

test("a head that says a frame past the channel's cap closes it, though the head came in pieces", () => {
  const { got, closed, feed } = receiver({ maxFrame: 1024 });
  const head = Buffer.alloc(4);
  head.writeUInt32BE(1025);
  feed(head.subarray(0, 1));
  feed(head.subarray(1, 3));
  assert.deepEqual(closed, []);
  feed(head.subarray(3));
  assert.equal(closed.length, 1);
  assert.ok(closed[0] instanceof ChannelBroken, String(closed[0]));
  assert.match(closed[0].message, /a frame of 1025 bytes is past the channel's 1024/);
  assert.equal(got.length, 0);
});
