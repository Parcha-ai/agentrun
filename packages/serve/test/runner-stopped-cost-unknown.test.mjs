// A request lost (booking.ts rule `lost`) has no price of its own (usd null): its bookedUsd is the host's hold, counted for
// the cap but never a known charge. As a cost the run's reads unknown (its known part kept), as an answer with no price
// already did (#2386); a request that provably never left (rule `nothing`, $0) stays a known zero. A request our side
// stopped part way (rule `stopped`: a person's cancel or stop, the cap) is billed at its booked figure, what streamed at
// its price, or at its hold as the most it can have cost (`atMost`): the provider bills what it was streaming and never
// reports it, so unknown would bill it $0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { modelPortFor, sessionSpendOf } from "@parcha/agentrun-kernel";
import { spentFrom } from "../dist/cap.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { bookedSpend } from "../dist/runner/metrics.js";
import { startRunner } from "../dist/runner/runner.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { timelineOf, REQUEST_STARTED, REQUEST_ENDED } from "../dist/timeline/index.js";
import { STEADY, SONNET, quiet, specCap } from "./adapter-pi-cap-support.mjs";
import { piAdapterSpec, closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { queue, stores, until } from "./runner-support.mjs";
import { queued, storeOn } from "./store-helpers.mjs";
import { assistant, custom, user } from "./timeline-lib-support.mjs";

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

// The model port can price an interrupted answer even when no byte count
// came back. A later reader needs the stop marker independently of how the
// price was found. A person's stop and the next request are both billable.
async function writeModels(store, claim, write, key = "harness") {
  const harness = await Harness.open(store.journal(claim), { registry: createRegistry(), models: createModels() }, context);
  try {
    const writer = await journalSessions(harness, context, store).open(key);
    const { models } = await modelPortFor(writer, {
      key: writer.key, beforeRequest: () => ({ holdUsd: 1, stoppedUsd: tokens => tokens / 10 }),
    });
    await write(async (usage, end) => {
      const ticket = await models.beforeRequest({ model: "m" });
      if (usage.providerIds) await models.responded(usage.providerIds, ticket);
      await models.afterRequest({ input: 0, output: 0, cacheRead: 0, ...usage }, ticket, end);
    });
    await writer.sync();
  } finally {
    await harness.close(context);
  }
}

async function ordinaryStop(t, firstUsage, { streamedTokens = 4, drain = false } = {}) {
  const { store } = await storeOn(t);
  const id = "run-1";
  await queued(store, id);
  let claim = await store.claim(id, "runner", { leaseMs: 60000 });
  const answer = send => send({ usd: 1 }, { end: "answered", usd: 1 });
  await writeModels(store, claim, async send => {
    await send(firstUsage, { end: "stopped", streamedTokens });
    if (!drain) await answer(send);
  });
  if (drain) {
    await store.release(claim, { state: "running", cut: "drain" });
    claim = await store.claim(id, "successor", { leaseMs: 60000 });
    assert.equal(claim.attempt, 2);
    await writeModels(store, claim, answer);
  }
  await store.runs.update(claim, { state: "ended" });
  const entries = await journalEntries(store.readJournal(id), context);
  const turns = entries.filter(e => e.kind === "runner.turn").map(e => e.data);
  return { turns, usage: await runUsageOverStore(store, id) };
}

test("a priced stop persists its marker without borrowing the unmetered stop's hold", async t => {
  const { turns: [stop, answer] } = await ordinaryStop(t, { usd: 0.4 });
  assert.equal(stop.rule, "stopped");
  assert.equal(stop.usd, 0.4);
  assert.equal(stop.bookedUsd, 0.4);
  assert.equal(stop.streamed, true);
  assert.equal(stop.heldUsd, undefined);
  assert.equal(stop.stopped, true);
  assert.equal(answer.rule, "answered");
  assert.equal(answer.stopped, undefined);
});

for (const [name, first] of [
  ["priced", { usd: 0.4 }],
  ["unmetered", { usd: null, stoppedAfterBytes: 4 }],
]) test(`a person's ${name} stop and the next answer stay billable without a retry`, async t => {
  const { usage, turns: [stop] } = await ordinaryStop(t, first);
  if (first.usd === null) {
    assert.equal(stop.heldUsd, 0.4);
    assert.equal(stop.stopped, true);
  }
  assert.equal(usage.total.usd, 1.4);
  assert.equal(usage.infra_usd, 0);
  assert.deepEqual(usage.lines.map(l => [l.billable, l.requests, l.usd, l.stopped_requests, l.stopped_usd]),
    [[true, 2, 1.4, 1, 0.4]]);
});

test("an ordinary drain after a priced stop keeps both attempts billable", async t => {
  const { usage } = await ordinaryStop(t, { usd: 0.4 }, { drain: true });
  assert.deepEqual(usage.lines.map(l => [l.attempt, l.billable, l.usd]), [[1, true, 0.4], [2, true, 1]]);
  assert.equal(usage.total.usd, 1.4);
  assert.equal(usage.infra_usd, 0);
});

for (const [name, streamedTokens, usd, mark] of [
  ["priced at zero", 0, 0, "streamed"],
  ["limited by the hold", 12, 1, "atMost"],
]) test(`a stop ${name} keeps its price marker alongside the stop marker`, async t => {
  const { turns: [stop] } = await ordinaryStop(t, { usd }, { streamedTokens });
  assert.equal(stop.bookedUsd, usd);
  assert.equal(stop[mark], true);
  assert.equal(stop.stopped, true);
});

test("a priced stop cannot replace an unresolved legacy hold even when the response ids match", async t => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner", { leaseMs: 60000 });
  const providerIds = { "request-id": "first" };
  await writeModels(store, claim, send => send({ usd: 0.4, providerIds }, { end: "stopped", streamedTokens: 4 }), "root");
  const entries = await journalEntries(store.readJournal("run-1"), context);
  const [key, request, response, receipt] = entries;
  assert.deepEqual(entries.map(e => e.kind), ["agentrun.session.key", "runner.request", "runner.response", "runner.turn"]);
  const terminal = { kind: "pi.assistant", conversationId: key.conversationId, model: [{
    role: "assistant", stopReason: "error", content: [], timestamp: 0, usage: { cost: { total: 0.4 } },
    errorMessage: "spend_cap_reached: the next model request was not sent. This is the provider's message.",
    agentrunRequestOutcome: { kind: "answer" },
  }] };
  // Recreate the old, unidentified start between the booking and its response.
  const start = { conversationId: key.conversationId, kind: REQUEST_STARTED, data: { heldUsd: 1 } };
  const spend = turn => spentFrom([key, request, start, response, { ...receipt, data: turn }, terminal]
    .map((entry, index) => ({ ...entry, id: index + 1 })));
  assert.equal(spend({ turn: receipt.data.turn, usd: 0.4, bookedUsd: 0.4, providerIds }), 0.4);
  assert.equal(spend({ ...receipt.data, stopped: true }), 1);
  assert.equal(spend(receipt.data), 1);
});

test("after reclaim a priced stop is excluded from the typical answer cost", async t => {
  const { server, runners: [store] } = await stores();
  const id = "run-1";
  await queue(server, id);
  const first = await store.claim(id, "first", { leaseMs: 60000 });
  await writeModels(store, first, send => send({ usd: 0.4 }, { end: "stopped", streamedTokens: 4 }), "root");
  await store.release(first, { state: "running", cut: "drain" });
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: {}, hooks: quiet });
  // With $0.10 left, the next request gets a wrap-up note. Only a completed
  // answer in the sample can turn that first budget reminder into a wind-down.
  const capUsd = 0.5;
  const createLoop = createAdapterLoop((claim, run) => ({
    ...spec(claim, run), cap: specCap(capUsd), runCap: { capUsd: () => capUsd, modelOf: () => SONNET },
  }));
  const runner = startRunner({ store, createLoop, name: "next", ...STEADY });
  t.after(async () => { await runner.close(); await closeOpenSessions(); });
  await until(async () => (await server.runs.get(id)).state === "ended", "the successor answers", 30000);
  const entries = await journalEntries(server.readJournal(id), context);
  const notes = entries.filter(e => e.kind === "agentrun.cap_wrapup");
  assert.deepEqual(notes.map(n => n.data.nonePriced), [true]);
});
