import assert from "node:assert/strict";
import { test } from "node:test";
import { moveRequestUsage, usageRead } from "../dist/timeline/request-usage.js";

const idle = { kind: "idle" };
const open = { kind: "open" };
const ended = { kind: "ended", price: { kind: "bounded", usd: 0.02 } };

test("the latest request has one state and every named state accepts every row event", () => {
  const states = [
    [idle, ["open", "ended", "idle"]],
    [open, ["open", "ended", "open"]],
    [ended, ["open", "ended", "idle"]],
  ];
  const events = [
    { kind: "start" },
    { kind: "end", price: { kind: "exact", usd: 0.01 } },
    { kind: "answer" },
  ];
  for (const [state, expected] of states) {
    for (const [at, event] of events.entries()) assert.equal(moveRequestUsage(state, event).kind, expected[at], `${state.kind} + ${event.kind}`);
  }
  assert.deepEqual(moveRequestUsage(open, events[1]), { kind: "ended", price: { kind: "exact", usd: 0.01 } });
});

test("the request reducer refuses unnamed states and events", () => {
  assert.throws(() => moveRequestUsage({ kind: "other" }, { kind: "start" }), /unknown request usage state: other/);
  assert.throws(() => moveRequestUsage(idle, { kind: "other" }), /unknown request usage event: other/);
});

test("estimated, turn-cut and settled reads are values", () => {
  assert.deepEqual(usageRead(false, false), { kind: "estimate" });
  assert.deepEqual(usageRead(false, true), { kind: "turn_cut" });
  assert.deepEqual(usageRead(true, false), { kind: "settled" });
  assert.deepEqual(usageRead(true, true), { kind: "settled" });
});
