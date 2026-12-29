// A test's endings (fixtures/endings.mjs): the last given first, each awaited, every one run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endAll, endsWith } from "./fixtures/endings.mjs";

test("a test's endings run the last given first, each awaited before the next", async (t) => {
  const ran = [];
  await t.test("a session in a folder", (inner) => {
    endsWith(inner, () => ran.push("folder removed"));
    endsWith(inner, async () => {
      ran.push("session stopping");
      await new Promise((resolve) => setTimeout(resolve, 20));
      ran.push("session stopped");
    });
  });
  assert.deepEqual(ran, ["session stopping", "session stopped", "folder removed"]);
});

test("an ending that throws keeps none of the others from running, and still fails the test", async () => {
  const ran = [];
  const failed = new Error("the folder is in use");
  await assert.rejects(endAll([() => ran.push("first given"), () => { throw failed; }, () => ran.push("last given")]), (error) => error === failed);
  assert.deepEqual(ran, ["last given", "first given"]);
});

test("every ending that threw is told", async () => {
  await assert.rejects(endAll([() => { throw new Error("one"); }, async () => { throw new Error("two"); }]), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors.map((each) => each.message), ["two", "one"]);
    assert.match(error.message, /two; one/);
    return true;
  });
});

test("an ending that never ends is told by its own words, and keeps none of the others from running", async () => {
  const ran = [];
  await assert.rejects(endAll([() => ran.push("folder removed"), () => new Promise(() => ran.push("session stopping"))], { limitMs: 50 }), /not done after 50 ms: .*session stopping/);
  assert.deepEqual(ran, ["session stopping", "folder removed"]);
});
