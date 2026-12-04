// EXPERIMENTAL (runner/pty-events.ts): a PTY pane's events: model requests, sandbox tool calls, and the turn they make.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PtyEvents } from "../dist/runner/pty-events.js";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a turn is busy from the first request or call and idle once none has run for the idle time; overlapping and back-to-back ones are one turn", async () => {
  let now = 1_000;
  const events = new PtyEvents(40, () => now);
  const seen = [];
  const off = events.on((event) => seen.push(event));
  assert.deepEqual(events.turn(), { t: "turn", state: "idle", at: 1_000 });

  const model = events.modelStart();
  now = 1_100;
  events.modelFirst(model);
  const tool = events.toolStart("c1", "sandbox.bash");
  now = 1_300;
  events.modelEnd(model, "answered");
  now = 1_500;
  tool(true);
  tool(false);
  await wait(10);
  const next = events.modelStart();
  now = 1_900;
  events.modelEnd(next, "answered");
  assert.equal(events.turn().state, "busy");
  await wait(80);

  assert.deepEqual(seen, [
    { t: "turn", state: "busy", at: 1_000 },
    { t: "model", id: 1, phase: "start", at: 1_000 },
    { t: "model", id: 1, phase: "first", ms: 100, at: 1_100 },
    { t: "tool", id: "c1", name: "sandbox.bash", phase: "start", at: 1_100 },
    { t: "model", id: 1, phase: "end", ms: 300, end: "answered", at: 1_300 },
    { t: "tool", id: "c1", name: "sandbox.bash", phase: "end", ms: 400, ok: true, at: 1_500 },
    { t: "model", id: 2, phase: "start", at: 1_500 },
    { t: "model", id: 2, phase: "end", ms: 400, end: "answered", at: 1_900 },
    { t: "turn", state: "idle", ms: 900, at: 1_900 },
  ], "one turn, its end told once; a call's end told once");

  off();
  events.modelEnd(events.modelStart(), "refused");
  assert.equal(seen.length, 9, "a listener off hears nothing more");
  events.close();
});
