// An answer too large to cross the run's channel as one is held by the runner and pulled by the run's process in pieces
// (big-reads.ts). The runner treats the process as untrusted: a pull outside the answer's bytes or past a piece is
// refused, an answer is let go once its last piece is pulled, when no piece was asked for in its idle time, or when the
// run's channel ends. A run, and a runner for all its runs, hold at most their caps of them at once: a read past either
// waits for room, and one still without room fails as ReadsBusy, a refusal of that read, never of the run for good.
import assert from "node:assert/strict";
import { serialize } from "node:v8";
import { test } from "node:test";

const { heldReads, pieceOf, readRoom, readWhole, ReadsBusy, READ_PIECE_BYTES } = await import("../dist/runner/big-reads.js");
const { FrameTooLarge } = await import("../dist/runner/run-channel.js");

const FRAME = 64 * 1024;

test("a held answer is read whole from its pieces, each crossing as only its own bytes, and let go after its last", async () => {
  const value = { items: [{ data: { pad: "q".repeat(5 * FRAME) } }], next: 7 };
  const held = heldReads(FRAME);
  const standIn = await held.hold(serialize(value));
  assert.equal(standIn.piece, FRAME / 4);
  const sizes = [];
  const pull = standIn.pull;
  const counted = { ...standIn, pull: async (offset, length) => {
    const piece = await pull(offset, length);
    sizes.push(serialize(piece).length);
    return piece;
  } };
  assert.deepEqual(await readWhole(counted), value);
  assert.ok(sizes.every((size) => size <= FRAME / 4 + 64), `a piece serializes as no more than its own bytes: ${sizes}`);
  await assert.rejects(pull(0, 1), /let go before this piece/, "let go once its last piece was pulled");
});

test("a pull outside the answer, or longer than a piece, is refused, and the answer is still held", async () => {
  const held = heldReads(FRAME);
  const standIn = await held.hold(serialize("x".repeat(FRAME)));
  for (const [offset, length] of [[-1, 10], [0, 0], [0, standIn.piece + 1], [standIn.size, 1], [standIn.size - 1, 2], [0.5, 1], ["0", 1]]) {
    await assert.rejects(standIn.pull(offset, length), RangeError, `${offset}/${length}`);
  }
  assert.equal((await standIn.pull(0, 4)).length, 4);
  held.close();
});

test("an answer is let go when no piece was asked for in its idle time, and when the run's channel ends", async () => {
  const idle = heldReads(FRAME, { idleMs: 20 });
  const waited = await idle.hold(serialize("y".repeat(FRAME)));
  await new Promise((resolve) => setTimeout(resolve, 60));
  await assert.rejects(waited.pull(0, 1), /let go/);

  const closing = heldReads(FRAME);
  const open = await closing.hold(serialize("z".repeat(FRAME)));
  closing.close();
  await assert.rejects(open.pull(0, 1), /let go/);
  await assert.rejects(closing.hold(serialize("after")), FrameTooLarge, "nothing is held once the channel ended");
});

test("one answer past what a read may carry is refused in words naming its size, as every read of it would be", async () => {
  const held = heldReads(FRAME, { max: 3 * FRAME, runner: readRoom(8 * FRAME) });
  await assert.rejects(held.hold(new Uint8Array(3 * FRAME + 1)), (error) => error instanceof FrameTooLarge && error.message === `one record of ${3 * FRAME + 1} bytes is larger than the ${3 * FRAME} a read may carry`);
  held.close();
});

/** Every piece of `standIn` pulled, in order: its process reading it whole. */
const pulledWhole = async (standIn) => {
  for (let at = 0; at < standIn.size; at += standIn.piece) await standIn.pull(at, Math.min(standIn.piece, standIn.size - at));
};

test("a read past what the run may hold at once waits for room, and is held once an earlier answer is pulled whole", async () => {
  const runner = readRoom(8 * FRAME);
  const held = heldReads(FRAME, { max: 3 * FRAME, runner });
  const first = await held.hold(new Uint8Array(2 * FRAME));
  let second;
  const waiting = held.hold(new Uint8Array(2 * FRAME)).then((standIn) => (second = standIn));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(second, undefined, "no room yet: the read waits, it is not refused");
  assert.equal(runner.held, 2 * FRAME);
  await pulledWhole(first);
  await waiting;
  assert.equal(second.size, 2 * FRAME, "held once the first was let go");
  assert.equal(runner.held, 2 * FRAME);
  await pulledWhole(second);
  assert.equal(runner.held, 0, "every answer let go, the runner's room with it");
  held.close();
});

test("a read past what the runner may hold for all its runs waits for another run's answer to be let go", async () => {
  const runner = readRoom(3 * FRAME);
  const one = heldReads(FRAME, { runner });
  const two = heldReads(FRAME, { runner });
  const first = await one.hold(new Uint8Array(2 * FRAME));
  let second;
  const waiting = two.hold(new Uint8Array(2 * FRAME)).then((standIn) => (second = standIn));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(second, undefined, "the other run's read waits for the runner's room");
  await pulledWhole(first);
  await waiting;
  assert.equal(second.size, 2 * FRAME);
  one.close();
  two.close();
  assert.equal(runner.held, 0, "a run's channel ending lets its answers go from the runner's room too");
  await assert.rejects(one.hold(new Uint8Array(FRAME)), FrameTooLarge, "and holds nothing more");
});

test("reads asked at once take their room one at a time: two that fit only one after the other never both hold", async () => {
  const runner = readRoom(8 * FRAME);
  const held = heldReads(FRAME, { max: 3 * FRAME, runner });
  const got = [];
  const both = [held.hold(new Uint8Array(2 * FRAME)), held.hold(new Uint8Array(2 * FRAME))].map((asked) => asked.then((standIn) => (got.push(standIn), standIn)));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(got.length, 1, "the second waits for the room the first took");
  assert.equal(runner.held, 2 * FRAME);
  await pulledWhole(got[0]);
  await Promise.all(both);
  assert.equal(got.length, 2);
  assert.equal(runner.held, 2 * FRAME, "the second holds once the first was let go, never both at once");
  held.close();
  assert.equal(runner.held, 0);
});

test("the answers waiting for room are bounded as the held ones are: past the runner's room in waiting bytes, a read is refused at once", async () => {
  const runner = readRoom(4 * FRAME);
  const full = heldReads(FRAME, { runner });
  const first = await full.hold(new Uint8Array(4 * FRAME));
  const two = heldReads(FRAME, { runner });
  const waiting = two.hold(new Uint8Array(3 * FRAME));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(runner.waited, 3 * FRAME, "one read waits, its bytes counted");
  const three = heldReads(FRAME, { runner });
  await assert.rejects(three.hold(new Uint8Array(2 * FRAME)), (error) => error instanceof ReadsBusy && error.message === `a read of ${2 * FRAME} bytes found no room among the answers not yet pulled (the run's 0 of 268435456 bytes, the runner's ${4 * FRAME} of ${4 * FRAME}), and ${3 * FRAME} bytes already wait for it; read it again`);
  await pulledWhole(first);
  assert.equal((await waiting).size, 3 * FRAME, "the waiting read holds once there is room");
  assert.equal(runner.waited, 0);
  for (const one of [full, two, three]) one.close();
  assert.equal(runner.held, 0);
});

test("a read with no room within its wait fails as ReadsBusy naming what is held, never FrameTooLarge, and what is held stays readable", async () => {
  const runner = readRoom(8 * FRAME);
  const held = heldReads(FRAME, { max: 3 * FRAME, roomMs: 40, runner });
  const first = await held.hold(new Uint8Array(2 * FRAME));
  await assert.rejects(held.hold(new Uint8Array(2 * FRAME)), (error) => error instanceof ReadsBusy && !(error instanceof FrameTooLarge) && error.message === `a read of ${2 * FRAME} bytes found no room in 0.04 s among the answers not yet pulled (the run's ${2 * FRAME} of ${3 * FRAME} bytes, the runner's ${2 * FRAME} of ${8 * FRAME}); read it again`);
  await pulledWhole(first);
  assert.equal((await held.hold(new Uint8Array(2 * FRAME))).size, 2 * FRAME, "room again once it was pulled");
  held.close();
  // A read waiting when its run's channel ends is refused at once, as the channel ended.
  const closing = heldReads(FRAME, { max: 3 * FRAME, runner });
  await closing.hold(new Uint8Array(2 * FRAME));
  const waiting = closing.hold(new Uint8Array(2 * FRAME));
  closing.close();
  await assert.rejects(waiting, /channel ended/);
  assert.equal(runner.held, 0);
});

test("a piece is a quarter of the frame, at most READ_PIECE_BYTES; an answer that is no stand-in is read as it is", async () => {
  assert.equal(pieceOf(FRAME), FRAME / 4);
  assert.equal(pieceOf(32 * 1024 * 1024), READ_PIECE_BYTES);
  assert.deepEqual(await readWhole({ items: [], next: undefined }), { items: [], next: undefined });
  assert.equal(await readWhole(undefined), undefined);
});

test("an answer's bound is never under what it serializes to, so one within a page is never measured to cross", async () => {
  const { sizedData } = await import("../dist/runner/run-child-host.js");
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const text = () => Array.from({ length: Math.floor(next() * 300) }, () => String.fromCodePoint([0x61, 0xe9, 0x4e2d, 0x1f600][Math.floor(next() * 4)])).join("");
  const make = (depth) => {
    const pick = Math.floor(next() * (depth > 3 ? 5 : 8));
    if (pick === 0) return text();
    if (pick === 1) return next() * 1e12;
    if (pick === 2) return Math.floor(next() * 100);
    if (pick === 3) return next() < 0.5 ? null : true;
    if (pick === 4) return undefined;
    if (pick === 5) return Array.from({ length: Math.floor(next() * 6) }, () => make(depth + 1));
    if (pick === 6) return new Uint8Array(new ArrayBuffer(64), 8, Math.floor(next() * 40));
    return Object.fromEntries(Array.from({ length: Math.floor(next() * 6) }, (_, i) => [`${text().slice(0, 8)}${i}`, make(depth + 1)]));
  };
  for (let i = 0; i < 400; i++) {
    const value = { items: [make(0), make(0)], next: i, at: new Date(0), why: new Error(text()) };
    const { data, bound } = sizedData(value);
    const bytes = serialize(data).length;
    assert.ok(bound >= bytes, `bound ${bound} under ${bytes} serialized, value ${i}`);
  }
});

test("a turn whose commit is past the channel's frame (several full-size images) fails as TurnTooLarge, naming its bytes and the frame, and the channel goes on", async (t) => {
  const { duplexPair } = await import("node:stream");
  const { Channel, TurnTooLarge } = await import("../dist/runner/run-channel.js");
  const { registerRunErrors } = await import("../dist/runner/run-errors.js");
  const { commitWithin } = await import("../dist/runner/big-reads.js");
  registerRunErrors();
  const [a, b] = duplexPair();
  const runner = new Channel(a, { maxFrame: FRAME });
  const child = new Channel(b, { maxFrame: FRAME });
  t.after(() => (runner.close(), child.close()));
  const commits = [];
  runner.expose("journal", (method, args) => (commits.push(method), { result: { ok: true }, seqs: [] }));
  // One turn's tool results, each an image near the cap a model is handed (scaled to the frame): 9 of them.
  const image = "i".repeat(Math.floor(FRAME / 8));
  const turn = [Array.from({ length: 9 }, (_, i) => ({ type: "entry", value: { id: 10 + i, conversationId: 1, kind: "message", data: { role: "toolResult", toolCallId: `call-${i}`, content: [{ type: "image", mimeType: "image/png", data: image }] } } }))];
  await assert.rejects(commitWithin(() => child.call("journal", "commit", [turn])), (error) => error instanceof TurnTooLarge && /^turn result too large \(\d+ bytes, frame 65536\)$/.test(error.message), "named, with its bytes and the frame");
  assert.deepEqual(commits, [], "nothing of it reached the runner");
  // One image less than the frame holds commits.
  assert.deepEqual(await commitWithin(() => child.call("journal", "commit", [[turn[0][0]]])), { result: { ok: true }, seqs: [] });
  assert.equal(runner.closed, false);
});

test("the claim's start answers a refused turn's TurnTooLarge, or a read refused for room's ReadsBusy, whether the loop then ends interrupted or throws; any other end stands", async () => {
  const { TurnTooLarge } = await import("../dist/runner/run-channel.js");
  const { startAnswer } = await import("../dist/runner/big-reads.js");
  const tooLarge = new TurnTooLarge("turn result too large (37748811 bytes, frame 33554432)");
  const failed = new Error("Session failed after a storage error; close and reopen it");
  // A tool task's commit refused: the Session closed, the loop ends interrupted.
  await assert.rejects(startAnswer(Promise.resolve({ state: "interrupted" }), () => tooLarge), (error) => error === tooLarge);
  // A reply's commit refused: the loop throws in the Session's words.
  await assert.rejects(startAnswer(Promise.reject(failed), () => tooLarge), (error) => error === tooLarge);
  // Nothing refused: the loop's end, or its throw, as it was.
  assert.deepEqual(await startAnswer(Promise.resolve({ state: "interrupted" }), () => undefined), { state: "interrupted" });
  await assert.rejects(startAnswer(Promise.reject(failed), () => undefined), (error) => error === failed);
  // An end the loop wrote (a later pass's own Session) stands.
  const ended = { state: "failed", error: { code: "x", message: "its own words" } };
  assert.equal(await startAnswer(Promise.resolve(ended), () => tooLarge), ended);
  assert.deepEqual(await startAnswer(Promise.resolve({ state: "ended" }), () => tooLarge), { state: "ended" });
  // A read refused for room is answered the same way: the runner bounds its claims again (runner.ts READS_BUSY_TRIES).
  const busy = new ReadsBusy("a read of 1 bytes found no room");
  await assert.rejects(startAnswer(Promise.reject(failed), () => busy), (error) => error === busy);
  await assert.rejects(startAnswer(Promise.resolve({ state: "interrupted" }), () => busy), (error) => error === busy);
  assert.equal(await startAnswer(Promise.resolve(ended), () => busy), ended);
});
