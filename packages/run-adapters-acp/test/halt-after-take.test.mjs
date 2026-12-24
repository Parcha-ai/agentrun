// A halt that keeps the agent's session first, and never waits on the write for longer than its limit.
import assert from "node:assert/strict";
import { test } from "node:test";
import { haltAfterTake } from "../dist/harness.js";

const steps = (over = {}) => {
  const done = [];
  const said = [];
  return { done, said, take: () => (done.push("take"), true), end: () => done.push("end"), write: async () => done.push("write"), halt: () => done.push("halt"), ms: 50, log: (message, fields) => said.push([message, fields?.error]), ...over };
};

test("the session is taken, the agent ended, the take written, then the drive halted", async () => {
  const at = steps();
  await haltAfterTake(at);
  assert.deepEqual([at.done, at.said], [["take", "end", "write", "halt"], []]);
});

test("a write that never settles still halts within the limit, and says so", { timeout: 5_000 }, async () => {
  const at = steps({ write: () => new Promise(() => {}) });
  const began = Date.now();
  await haltAfterTake(at);
  assert.ok(Date.now() - began >= 45, "it waited for the limit");
  assert.deepEqual(at.done, ["take", "end", "halt"]);
  assert.match(at.said[0][1], /did not end within 50 ms/);
});

test("a write or a take that fails still halts", async () => {
  for (const over of [{ write: async () => { throw new Error("the store is down"); } }, { take: () => { throw new Error("unreadable"); } }]) {
    const at = steps(over);
    await haltAfterTake(at);
    assert.equal(at.done.at(-1), "halt");
    assert.equal(at.said.length, 1);
  }
});
