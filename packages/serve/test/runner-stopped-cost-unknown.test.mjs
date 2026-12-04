// A request lost (booking.ts rule `lost`) has no price of its own (usd null): its bookedUsd is the host's hold, counted for
// the cap but never a known charge. As a cost the run's reads unknown (its known part kept), as an answer with no price
// already did (#2386); a request that provably never left (rule `nothing`, $0) stays a known zero. A request our side
// stopped part way (rule `stopped`: a person's cancel or stop, the cap) is billed at its booked figure, what streamed at
// its price, or at its hold as the most it can have cost (`atMost`): the provider bills what it was streaming and never
// reports it, so unknown would bill it $0.
import assert from "node:assert/strict";
import { test } from "node:test";

const { bookedSpend } = await import("../dist/runner/metrics.js");
const { sessionSpendOf } = await import("@parcha/agentrun-kernel");

const e = (conversationId, id, kind, data) => ({ conversationId, id, kind, data });
const root = [e(1, 1, "agentrun.session.key", { key: "harness", conversation: 7 })];
const answered = [e(7, 2, "runner.request", { turn: 1, model: "m" }), e(7, 3, "runner.turn", { turn: 1, usd: 0.01, bookedUsd: 0.01, rule: "answered" })];

for (const [rule, extra] of [["lost", {}], ["lost:cut", {}]]) {
  test(`a request booked ${rule} at an estimate reads the run's cost unknown, its known part kept`, () => {
    const entries = [...root, ...answered, e(7, 4, "runner.request", { turn: 2, model: "m" }), e(7, 5, "runner.turn", { turn: 2, usd: null, bookedUsd: 0.05, rule, ...extra })];
    const read = bookedSpend(entries, "model");
    assert.equal(read.usd, null, `unknown, never the estimate as a charge: ${JSON.stringify(read)}`);
    assert.equal(read.known, 0.01);
    assert.equal(read.unpriced, 1);
    const spend = sessionSpendOf(entries.filter((r) => r.conversationId === 7).map((r) => ({ kind: r.kind, data: r.data })));
    assert.deepEqual(spend.cost, { usd: null, soFarUsd: 0.01, unpriced: 1 });
  });
}

test("a request that never left (rule nothing, $0) is a known zero", () => {
  const entries = [...root, ...answered, e(7, 4, "runner.request", { turn: 2, model: "m" }), e(7, 5, "runner.turn", { turn: 2, usd: null, bookedUsd: 0, rule: "nothing:status" })];
  assert.equal(bookedSpend(entries, "model").usd, 0.01);
});

test("a request our side stopped part way costs its booked figure, what streamed at its price: a known charge, the run's cost known", () => {
  const entries = [...root, ...answered, e(7, 4, "runner.request", { turn: 2, model: "m" }), e(7, 5, "runner.turn", { turn: 2, usd: null, bookedUsd: 0.03, rule: "stopped", streamed: true, stopped: true, heldUsd: 0.03, estimated: true })];
  const read = bookedSpend(entries, "model");
  assert.deepEqual({ usd: read.usd, known: read.known, unpriced: read.unpriced, atMost: read.atMost }, { usd: 0.04, known: 0.04, unpriced: 0, atMost: 0 });
  assert.equal(read.priced.estimated, 1, "its figure is an estimate");
  const spend = sessionSpendOf(entries.filter((r) => r.conversationId === 7).map((r) => ({ kind: r.kind, data: r.data })));
  assert.deepEqual(spend.cost, { usd: 0.04, soFarUsd: 0.04, unpriced: 0 });
});

test("a request stopped part way and booked at its hold is that figure, the most it can have cost (an upper bound), never unknown", () => {
  const entries = [...root, ...answered, e(7, 4, "runner.request", { turn: 2, model: "m", heldUsd: 0.05 }), e(7, 5, "runner.turn", { turn: 2, usd: null, bookedUsd: 0.05, rule: "stopped", atMost: true })];
  const read = bookedSpend(entries, "model");
  assert.deepEqual({ usd: Math.round(read.usd * 1e8) / 1e8, known: read.known, bounded: read.bounded, atMost: read.atMost, unpriced: read.unpriced }, { usd: 0.06, known: 0.01, bounded: 0.05, atMost: 1, unpriced: 0 });
});

test("a request stopped part way with nothing held and no figure stays a cost unknown: no one priced it", () => {
  const entries = [...root, ...answered, e(7, 4, "runner.request", { turn: 2, model: "m" }), e(7, 5, "runner.turn", { turn: 2, usd: null, bookedUsd: null, rule: "stopped" })];
  assert.equal(bookedSpend(entries, "model").usd, null);
});

test("a stop booked before its figure was marked (no `streamed`, no `atMost`) stays a cost unknown, as it read when written: its figure may be its hold, never known spend", () => {
  const entries = [...root, ...answered, e(7, 4, "runner.request", { turn: 2, model: "m", heldUsd: 0.05 }), e(7, 5, "runner.turn", { turn: 2, usd: null, bookedUsd: 0.05, rule: "stopped" })];
  const read = bookedSpend(entries, "model");
  assert.deepEqual([read.usd, read.known, read.unpriced, read.stopped], [null, 0.01, 1, undefined], JSON.stringify(read));
  const spend = sessionSpendOf(entries.filter((r) => r.conversationId === 7).map((r) => ({ kind: r.kind, data: r.data })));
  assert.deepEqual(spend.cost, { usd: null, soFarUsd: 0.01, unpriced: 1 });
});

// The usage row from a pi run's entries alone (timelineOf): a stopped request's end mark names what it was booked at
// (`usd`, below its hold; `atMostUsd`, at it), and that figure is its cost, its end before or after pi's aborted entry, or
// with no entry at all (stopped before anything streamed); with neither, it stays unknown.
const { timelineOf, REQUEST_STARTED, REQUEST_ENDED } = await import("../dist/timeline/index.js");
const { assistant, custom, user } = await import("./timeline-lib-support.mjs");
const usageRow = (entries, settled = true) => timelineOf(entries, { settled }).find((row) => row.kind === "usage")?.usage;
const started = () => custom(REQUEST_STARTED, {});
const paidAnswer = () => assistant([{ type: "text", text: "done" }], 0, { usage: { input: 10, output: 5, cost: { total: 0.01 } } });
const abortedAnswer = () => assistant([{ type: "text", text: "half" }], 0, { stopReason: "aborted", usage: { input: 10, output: 0, cost: {} } });

test("a stopped request's end mark prices it on the usage row: its figure is its cost, its end before or after pi's aborted entry or with none", () => {
  const stoppedEnd = () => custom(REQUEST_ENDED, { usd: 0.04 });
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), abortedAnswer(), stoppedEnd()]), { usd: 0.05, requests: 2 }, "end after the entry");
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), stoppedEnd(), abortedAnswer()]), { usd: 0.05, requests: 2 }, "end before the entry");
  assert.deepEqual(usageRow([user("go"), started(), stoppedEnd(), started(), paidAnswer()]), { usd: 0.05, requests: 2 }, "no entry, the next request after it");
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), stoppedEnd()]), { usd: 0.05, requests: 2 }, "no entry, settled");
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), abortedAnswer(), custom(REQUEST_ENDED, {})]), { usd: null, requests: 2, so_far_usd: 0.01, unpriced: 1 }, "no figure: unknown");
});

test("a stopped request booked at its hold prices it on the usage row as at most that hold, its end before or after pi's aborted entry", () => {
  const heldEnd = () => custom(REQUEST_ENDED, { atMostUsd: 0.25 });
  const bound = { usd: 0.26, requests: 2, so_far_usd: 0.01, unpriced: 1, upper_bound: true };
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), abortedAnswer(), heldEnd()]), bound, "end after the entry");
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), heldEnd(), abortedAnswer()]), bound, "end before the entry");
  assert.deepEqual(usageRow([user("go"), started(), paidAnswer(), started(), heldEnd()]), bound, "no entry");
});
