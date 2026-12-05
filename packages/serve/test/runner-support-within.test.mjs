// `within`, the bounded wait the runner tests name their waits with: a wait that outlasts its bound fails naming what it
// waited for, a wait that ends first gives its own value or error, and either way no timer is left behind.
import assert from "node:assert/strict";
import { test } from "node:test";
import { within } from "./runner-support.mjs";

const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;

test("a wait past its bound fails naming what it waited for, and leaves no timer", async () => {
  const before = timers();
  const started = Date.now();
  await assert.rejects(within(new Promise(() => {}), "the thing that never came", 50), { message: "not within 50 ms: the thing that never came" });
  assert.ok(Date.now() - started >= 45, "it waited its bound first");
  assert.equal(timers(), before, "no timer left");
});

test("a wait that ends first gives its value, and its timer goes with it", async () => {
  const before = timers();
  assert.equal(await within(Promise.resolve(7), "seven", 60_000), 7);
  assert.equal(timers(), before, "the 60 s timer is cleared, not left to hold the process");
});

test("a wait that fails first gives its own error, not the bound's, and its timer goes with it", async () => {
  const before = timers();
  const own = new Error("its own failure");
  await assert.rejects(within(Promise.reject(own), "a failing wait", 60_000), (error) => error === own);
  assert.equal(timers(), before, "the 60 s timer is cleared");
});
