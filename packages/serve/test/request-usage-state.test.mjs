import assert from "node:assert/strict";
import { test } from "node:test";
import { moveRequestUsage, usageRead } from "../dist/timeline/request-usage.js";
import { REQUEST_COST, REQUEST_COST_LATE, REQUEST_COST_PENDING, REQUEST_ENDED, REQUEST_STARTED, TOOL_COST, TOOL_STARTED, runMetricsOf, timelineOf } from "../dist/timeline/index.js";
import { assistant, custom } from "./timeline-lib-support.mjs";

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

const start = (data = {}) => custom(REQUEST_STARTED, data);
const end = (data) => custom(REQUEST_ENDED, data);
const answer = (usd, input = 0) => assistant([], 0, { usage: { input, output: 1, cost: { total: usd } } });
const pending = () => custom(REQUEST_COST_PENDING, {});
const late = (usd, input) => custom(REQUEST_COST_LATE, { usd, usage: { input, output: 2 } });
const usage = (entries, options) => timelineOf(entries, options).findLast((row) => row.kind === "usage")?.usage;
const unknown = (requests, known, unpriced = 1) => ({ usd: null, requests, so_far_usd: known, unpriced });

test("request-cost state and journal event table", () => {
  const bound = { usd: 0.08, requests: 1, so_far_usd: 0, unpriced: 1, upper_bound: true };
  const states = [
    ["open", [start()], undefined, unknown(1, 0)],
    ["free", [start(), end({ free: true })], { usd: 0, requests: 1 }, { usd: 0, requests: 1 }],
    ["bounded", [start(), end({ atMostUsd: 0.08 })], bound, bound],
    ["stopped", [start(), end({ usd: 0.03 })], { usd: 0.03, requests: 1 }, { usd: 0.03, requests: 1 }],
    ["pending", [start(), answer(undefined), pending()], unknown(1, 0), unknown(1, 0)],
    ["legacy", [answer(0.02)], { usd: 0.02, requests: 1 }, { usd: 0.02, requests: 1 }],
  ];
  for (const [state, entries, estimated, settled] of states) {
    assert.deepEqual(usage(entries), estimated, `${state} + estimate`);
    assert.deepEqual(usage(entries, { turnCut: true }), settled, `${state} + turn cut`);
    assert.deepEqual(usage(entries, { settled: true }), settled, `${state} + settled`);
    const hold = custom(TOOL_STARTED, { call: "x", heldUsd: 0.04 });
    assert.deepEqual(usage([...entries, hold]), estimated, `${state} + paid hold in estimate`);
    assert.deepEqual(usage([...entries, hold], { settled: true }), unknown(1, settled.so_far_usd ?? settled.usd ?? 0, (settled.unpriced ?? 0) + 1), `${state} + cut paid hold`);
    const charge = custom(TOOL_COST, { call: "x", usd: 0 });
    assert.deepEqual(usage([...entries, hold, charge], { settled: true }), settled, `${state} + zero paid charge`);
    assert.deepEqual(usage([...entries, start({ capRefused: true }), assistant([], 0, { stopReason: "error" })], { settled: true }), settled, `${state} + refused request`);
  }
  // Each column is a state above. Check the amount, count, unpriced count and bound bit after each journal event.
  const transitions = [
    ["start", start(), [[null, 2, 2], [null, 2, 1], [null, 2, 2], [null, 2, 1], [null, 2, 2], [null, 2, 1]]],
    ["end", end({ usd: 0.01 }), [[0.01, 1, 0], [0.01, 1, 0], [0.01, 1, 0], [0.01, 1, 0], [null, 1, 1], [0.02, 1, 0]]],
    ["answer", answer(0.02), [[0.02, 1, 0], [0, 1, 0], [0.02, 1, 0], [0.02, 1, 0], [null, 2, 1], [0.04, 2, 0]]],
    ["pending", pending(), [[null, 1, 1], [0, 1, 0], [0.08, 1, 1, true], [0.03, 1, 0], [null, 1, 1], [0.02, 1, 0]]],
    ["late", late(0.04, 7), [[null, 1, 1], [0.04, 1, 0], [0.12, 1, 1, true], [0.07, 1, 0], [0.04, 1, 0], [0.06, 1, 0]]],
  ];
  for (const [name, event, expected] of transitions) {
    for (const [index, [state, entries]] of states.entries()) {
      const cost = usage([...entries, event], { settled: true });
      const [usd, requests, unpriced, upperBound = false] = expected[index];
      assert.deepEqual([cost.usd, cost.requests, cost.unpriced ?? 0, cost.upper_bound ?? false], [usd, requests, unpriced, upperBound], `${state} + ${name}`);
    }
  }
});

test("pending prices keep the original order of answers missing tokens", () => {
  const entries = [start(), answer(undefined), pending(), start(), answer(undefined, 3), pending()];
  assert.deepEqual(usage(entries), unknown(2, 0, 2));
  assert.deepEqual(usage([...entries, late(0.01, 7)]), unknown(2, 0.01));
  const settled = [...entries, late(0.01, 7), late(0.02, 17)];
  assert.deepEqual(usage(settled), { usd: 0.03, requests: 2 });
  const { input, output, unmetered } = runMetricsOf(settled);
  assert.deepEqual({ input, output, unmetered }, { input: 10, output: 3, unmetered: 0 });
});

test("a side charge after two starts leaves the newest generation open", () => {
  const entries = [start(), start(), start({ request: "compaction" }), custom(REQUEST_COST, { usd: 0.01 }), answer(0.02)];
  assert.deepEqual(usage(entries), { usd: 0.03, requests: 3 });
  assert.deepEqual(usage(entries, { settled: true }), unknown(3, 0.03));
});
