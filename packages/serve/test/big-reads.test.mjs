// An answer too large to cross the run's channel as one is held by the runner and pulled by the run's process in pieces
// (big-reads.ts). The runner treats the process as untrusted: a pull outside the answer's bytes or past a piece is
// refused, an answer is let go once its last piece is pulled, when no piece was asked for in its idle time, or when the
// run's channel ends, and a run holds at most its cap of them at once.
import assert from "node:assert/strict";
import { serialize } from "node:v8";
import { test } from "node:test";

const { heldReads, pieceOf, readWhole, READ_PIECE_BYTES } = await import("../dist/runner/big-reads.js");
const { FrameTooLarge } = await import("../dist/runner/run-channel.js");

const FRAME = 64 * 1024;

test("a held answer is read whole from its pieces, each a copy of only its own bytes, and let go after its last", async () => {
  const value = { items: [{ data: { pad: "q".repeat(5 * FRAME) } }], next: 7 };
  const held = heldReads(FRAME);
  const standIn = held.hold(serialize(value));
  assert.equal(standIn.piece, FRAME / 4);
  const sizes = [];
  const pull = standIn.pull;
  const counted = { ...standIn, pull: async (offset, length) => {
    const piece = await pull(offset, length);
    sizes.push(piece.buffer.byteLength);
    return piece;
  } };
  assert.deepEqual(await readWhole(counted), value);
  assert.ok(sizes.every((size) => size <= FRAME / 4), `a piece carries no more than its own bytes: ${sizes}`);
  await assert.rejects(pull(0, 1), /let go before this piece/, "let go once its last piece was pulled");
});

test("a pull outside the answer, or longer than a piece, is refused, and the answer is still held", async () => {
  const held = heldReads(FRAME);
  const standIn = held.hold(serialize("x".repeat(FRAME)));
  for (const [offset, length] of [[-1, 10], [0, 0], [0, standIn.piece + 1], [standIn.size, 1], [standIn.size - 1, 2], [0.5, 1], ["0", 1]]) {
    await assert.rejects(standIn.pull(offset, length), RangeError, `${offset}/${length}`);
  }
  assert.equal((await standIn.pull(0, 4)).length, 4);
  held.close();
});

test("an answer is let go when no piece was asked for in its idle time, and when the run's channel ends", async () => {
  const idle = heldReads(FRAME, { idleMs: 20 });
  const waited = idle.hold(serialize("y".repeat(FRAME)));
  await new Promise((resolve) => setTimeout(resolve, 60));
  await assert.rejects(waited.pull(0, 1), /let go/);

  const closing = heldReads(FRAME);
  const open = closing.hold(serialize("z".repeat(FRAME)));
  closing.close();
  await assert.rejects(open.pull(0, 1), /let go/);
  assert.throws(() => closing.hold(serialize("after")), FrameTooLarge, "nothing is held once the channel ended");
});

test("one answer past what a read may carry, or past what the run may hold at once, is refused in words", () => {
  const held = heldReads(FRAME, { max: 3 * FRAME });
  assert.throws(() => held.hold(new Uint8Array(3 * FRAME + 1)), (error) => error instanceof FrameTooLarge && error.message === `one record of ${3 * FRAME + 1} bytes is larger than the ${3 * FRAME} a read may carry`);
  held.hold(new Uint8Array(2 * FRAME));
  assert.throws(() => held.hold(new Uint8Array(2 * FRAME)), (error) => error instanceof FrameTooLarge && /past what the run's process may hold in pieces at once \(131072 of 196608 held\)/.test(error.message));
  held.close();
  const after = heldReads(FRAME, { max: 3 * FRAME });
  after.hold(new Uint8Array(2 * FRAME));
  after.close();
});

test("a piece is a quarter of the frame, at most READ_PIECE_BYTES; an answer that is no stand-in is read as it is", async () => {
  assert.equal(pieceOf(FRAME), FRAME / 4);
  assert.equal(pieceOf(32 * 1024 * 1024), READ_PIECE_BYTES);
  assert.deepEqual(await readWhole({ items: [], next: undefined }), { items: [], next: undefined });
  assert.equal(await readWhole(undefined), undefined);
});
