// A pane's one activity clock (runner/activity-clock.ts) and the sandbox it keeps (codex-attach.ts sharedBox): the sandbox
// is let go only once nothing has worked for its idle time, so a model turn or a command never loses it midway; a TUI
// attached with nothing running keeps the pane, not the sandbox.
import assert from "node:assert/strict";
import { test } from "node:test";
import { activityClock } from "../dist/runner/activity-clock.js";
import { sharedBox } from "../dist/runner/codex-attach.js";

const IDLE_MS = 150;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function counted(clock) {
  const made = { count: 0, released: 0 };
  const box = sharedBox(async () => {
    made.count += 1;
    return { client: {}, codex: "/fake/codex", release: async () => void (made.released += 1) };
  }, IDLE_MS, clock);
  return { box, made };
}

test("a model request in flight past the sandbox's idle time keeps the sandbox: it goes only once the request ends and nothing works for that time", async () => {
  const clock = activityClock();
  const { box, made } = counted(clock);
  await box.get(() => {});
  // A model turn: no request in the sandbox, only the model's, for three idle times.
  clock.work.start();
  await sleep(IDLE_MS * 3);
  assert.equal(made.released, 0, "not let go while the model request runs");
  clock.work.end(Date.now());
  await sleep(IDLE_MS / 2);
  assert.equal(made.released, 0, "its idle time counts from the request's end");
  await sleep(IDLE_MS * 2);
  assert.equal(made.released, 1, "let go once nothing worked for its idle time");
});

test("work that starts while the sandbox's timer runs stops it; work that overlaps holds the sandbox until the last of it ends", async () => {
  const clock = activityClock();
  const { box, made } = counted(clock);
  await box.get(() => {});
  await sleep(IDLE_MS / 2);
  clock.work.start();
  clock.work.start();
  await sleep(IDLE_MS * 2);
  clock.work.end(Date.now());
  await sleep(IDLE_MS * 2);
  assert.equal(made.released, 0, "one of two still runs");
  clock.work.end(Date.now());
  await sleep(IDLE_MS * 2);
  assert.equal(made.released, 1);
});

test("a TUI attached with nothing running keeps the pane in use but not the sandbox", async () => {
  const clock = activityClock();
  const { box, made } = counted(clock);
  await box.get(() => {});
  clock.attach.start();
  await sleep(IDLE_MS * 2);
  assert.equal(made.released, 1, "the sandbox goes: nothing worked");
  assert.equal(clock.unusedFor(Date.now()), 0, "the pane stays in use while the TUI is attached");
  clock.attach.end(Date.now());
  await sleep(20);
  assert.ok(clock.unusedFor(Date.now()) >= 10, "unused once it went");
});

test("the clock's counts: an end with nothing started counts nothing, and a use's end moves the pane's last use", () => {
  const clock = activityClock(1_000);
  clock.work.end(5_000);
  assert.equal(clock.busy(), false);
  assert.equal(clock.unusedFor(6_000), 5_000, "a stray end is no use");
  clock.work.start();
  assert.equal(clock.busy(), true);
  assert.equal(clock.unusedFor(9_000), 0);
  clock.work.end(7_000);
  assert.equal(clock.unusedFor(9_000), 2_000);
  clock.touched(8_500);
  assert.equal(clock.unusedFor(9_000), 500);
});
