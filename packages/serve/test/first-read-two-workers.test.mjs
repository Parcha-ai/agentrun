// The first-read worker pools (first-read-pool.ts): a read goes to the pool with the fewest reads in flight, a second
// worker is made only when every worker is busy, and never more than FIRST_READ_WORKERS. In its own file, so this
// process has made no first-read worker before it. Every value is synthetic.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

const { FIRST_READ_CHARS, FIRST_READ_WORKERS, countOffLoop, firstReadWorkers } = await import("../dist/first-read-pool.js");

/** A text of about `chars` characters, different for each call, with no held value in it. */
const longText = (chars) => `${randomBytes(6).toString("hex")} ${"the widget order shipped on time and was counted. ".repeat(Math.ceil(chars / 50))}`;

test("reads one at a time share one worker; reads at once spread over FIRST_READ_WORKERS workers, never more", async () => {
  assert.equal(FIRST_READ_WORKERS, 2);
  assert.equal(firstReadWorkers(), 0);
  for (let i = 0; i < 3; i++) await countOffLoop(longText(FIRST_READ_CHARS));
  assert.equal(firstReadWorkers(), 1, "a read alone finds the worker free and makes none");
  const counted = await Promise.all(Array.from({ length: 5 }, () => countOffLoop(longText(2 * FIRST_READ_CHARS))));
  assert.equal(firstReadWorkers(), FIRST_READ_WORKERS, "reads at once made the second worker, and no more");
  for (const count of counted) assert.deepEqual(count, { cuts: [], blocked: false });
});
