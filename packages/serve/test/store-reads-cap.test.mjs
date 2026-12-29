// A run's spend over the one store (store-reads/cap.ts): the cap reads a run's entries from A and runs the one computation
// (cap.ts spentFrom) over them, the same it ran over a settled run's own database. The money is unchanged: the A read must
// feed spentFrom the same entries, so the spend matches spentFrom over those entries, and a priced run reads its cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { spendOverStore, spentOverStore } = await import("../dist/store-reads/cap.js");
const { purgeRun } = await import("../dist/agent-delete.js");
const { spentFrom } = await import("../dist/cap.js");
const { runEntries, runTimeline } = await import("../dist/store-reads/journal.js");
const { REQUEST_REFUSED, REQUEST_STARTED } = await import("../dist/timeline/index.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const answer = (id, total) => ({ id, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [], usage: { cost: { total } }, timestamp: 0 }] });

async function journalWith(store, writes, runId = "run-1") {
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" });
  const journal = store.journal(await store.claim(runId, "runner-a", { leaseMs: 60_000 }));
  await commitWrites(journal, writes, context);
}

test("spentOverStore reads a priced run's cost from A, the same spentFrom reads from the entries", async (t) => {
  const { store } = await storeOn(t);
  await journalWith(store, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: answer(2, 0.4) }, { type: "entry", value: answer(3, 0.1) }]);
  const viaA = await spentOverStore(store, "run-1", context);
  // The same answer over spentFrom directly: the A read changes nothing but where the entries come from.
  assert.equal(viaA, spentFrom(await runEntries(store, "run-1", context)), "A read feeds the one computation");
  assert.equal(viaA, 0.5, "the two answers' cost");
});

test("a run with no journal spends 0", async (t) => {
  const { store } = await storeOn(t);
  assert.equal(await spentOverStore(store, "none", context), 0);
});

test("a marked request whose priced error resembles a cap refusal keeps its spend live and after purge", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-current", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("run-current", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: 2, conversationId: ROOT, kind: REQUEST_STARTED, data: {} } },
    { type: "entry", value: { id: 3, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "spend_cap_reached: the provider used these words for a sent request", content: [], usage: { cost: { total: 0.02 } }, timestamp: 0 }] } },
  ], context);

  const spend = await spentOverStore(store, "run-current", context);
  assert.equal(spend, 0.02, "the normal start mark says this request was sent");
  await store.runs.update(claim, { state: "ended", costUsd: spend });
  await purgeRun({
    store,
    madeFrom: async () => [],
    forgetCopies: async () => {},
    forgetRun: async () => {}, forgetLeftMark: async () => {},
    kept: async (runId) => ({ meters: null, spend: await spendOverStore(store, runId, context), learning: null }),
    turnOver: async () => false,
    waitMs: 0,
    pollMs: 1,
  }, "run-current");
  assert.equal(await spentOverStore(store, "run-current", context), 0.02, "the purge tombstone keeps the same spend");
});

test("a current cap-refused marker costs nothing without refusal words", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-refused", agentId: "agent-1", revisionId: "rev-1" });
  const journal = store.journal(await store.claim("run-refused", "runner-a", { leaseMs: 60_000 }));
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: 2, conversationId: ROOT, kind: REQUEST_STARTED, data: { capRefused: true } } },
    { type: "entry", value: { id: 3, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "the request was not sent", content: [], usage: { cost: { total: 0.02 } }, timestamp: 0 }] } },
  ], context);
  assert.equal(await spentOverStore(store, "run-refused", context), 0, "the marker, not the words, says nothing was sent");
});

test("an interrupted cap-refused marker cannot take a later normal request's priced error", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-interrupted-refusal", agentId: "agent-1", revisionId: "rev-1" });
  const journal = store.journal(await store.claim("run-interrupted-refusal", "runner-a", { leaseMs: 60_000 }));
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: 2, conversationId: ROOT, kind: REQUEST_STARTED, data: { capRefused: true } } },
    { type: "entry", value: { id: 3, conversationId: ROOT, kind: REQUEST_STARTED, data: {} } },
    { type: "entry", value: { id: 4, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "the provider refused the sent request", content: [], usage: { cost: { total: 0.02 } }, timestamp: 0 }] } },
  ], context);
  assert.equal(await spentOverStore(store, "run-interrupted-refusal", context), 0.02, "the normal start abandons the interrupted refusal marker");
});

test("an older crash-cut request followed by an unmarked refusal stays unknown live and after purge", async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-legacy", agentId: "agent-1", revisionId: "rev-1" });
  const claim = await store.claim("run-legacy", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: 2, conversationId: ROOT, kind: REQUEST_STARTED, data: {} } },
    { type: "entry", value: { id: 3, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [], usage: { cost: { total: 0.001 } }, timestamp: 0 }] } },
    { type: "entry", value: { id: 4, conversationId: ROOT, kind: REQUEST_STARTED, data: {} } },
    { type: "entry", value: { id: 5, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "spend_cap_reached: the next model request was not sent. It could cost up to $1.000000, and with $0.001000 spent the run would pass its cap of $1: the run is out of budget.", content: [], usage: { cost: { total: 0 } }, timestamp: 0 }] } },
  ], context);
  assert.equal(await spentOverStore(store, "run-legacy", context), null, "the refusal answers no request, so the crash cut stays unknown");
  await store.runs.update(claim, { state: "ended", costUsd: null });
  await purgeRun({
    store,
    madeFrom: async () => [],
    forgetCopies: async () => {},
    forgetRun: async () => {}, forgetLeftMark: async () => {},
    kept: async (runId) => ({ meters: null, spend: await spendOverStore(store, runId, context), learning: null }),
    turnOver: async () => false,
    waitMs: 0,
    pollMs: 1,
  }, "run-legacy");
  assert.equal(await spentOverStore(store, "run-legacy", context), null, "the purge tombstone keeps the unknown spend");
});

const oldSpendOpening = "spend_cap_reached: the next model request was not sent. This is the provider's message.";

test("a current refusal consumes an archived cancellation mark before the next priced answer", () => {
  const refusal = answer(2, 0);
  Object.assign(refusal.model[0], {
    stopReason: "error", errorMessage: "The request was declined.", agentrunRequestOutcome: { kind: "refused", category: "cap" },
  });
  assert.equal(spentFrom([
    { id: 1, conversationId: ROOT, kind: REQUEST_REFUSED },
    refusal,
    { id: 3, conversationId: ROOT, kind: REQUEST_STARTED, data: { heldUsd: 0.05 } },
    answer(4, 0.02),
  ]), 0.02);
});

const pricedProviderErrors = [
  { name: "old proxy body", errorMessage: '400 {"error":{"type":"agentrun_proxy","code":"spend_cap_reached","message":"Not sent: fixture message"}}', liveUsd: 0.02 },
  { name: "old spend opening and settled hold", errorMessage: oldSpendOpening, liveUsd: 0.02, evidence: "settled" },
  { name: "old spend opening and unproven hold", errorMessage: oldSpendOpening, liveUsd: 0.05 },
  { name: "old spend opening and another request's same-turn booking", errorMessage: oldSpendOpening, liveUsd: 0.05, evidence: "other" },
  { name: "old spend opening and a matched zero booking still pending", errorMessage: oldSpendOpening, liveUsd: 0.05, evidence: "pending" },
  { name: "old spend opening and a pending hold when the run exits", errorMessage: oldSpendOpening, liveUsd: 0.05, evidence: "exit" },
];
for (const { name, errorMessage, liveUsd, evidence } of pricedProviderErrors) {
  test(`a current priced provider error with ${name} keeps its Timeline failure and the evidenced spend`, async (t) => {
    const { store, file } = await storeOn(t);
    await agentWithRevision(store);
    const runId = "run-provider-error";
    await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" });
    const claim = await store.claim(runId, "runner-a", { leaseMs: 60_000 });
    const journal = store.journal(claim);
    const booking = 2;
    const otherBooking = 3;
    const turn = 1;
    const providerIds = { "request-id": "first-request" };
    const otherIds = { "request-id": "different-request" };
    const pending = evidence === "pending" || evidence === "exit";
    const terminal = answer(15, 0.02);
    Object.assign(terminal.model[0], {
      stopReason: "error",
      errorMessage,
      agentrunRequestOutcome: { kind: "answer" },
    });
    await commitWrites(journal, [
      { type: "conversation", value: { id: ROOT } },
      ...(evidence ? [
        { type: "conversation", value: { id: booking } },
        { type: "entry", value: { id: 4, conversationId: ROOT, kind: "agentrun.session.key", data: { key: "root", conversation: booking } } },
        { type: "entry", value: { id: 5, conversationId: booking, kind: "runner.request", data: { turn, heldUsd: 0.05, ...(pending ? { pending: true } : {}) } } },
      ] : []),
      { type: "entry", value: { id: 6, conversationId: ROOT, kind: REQUEST_STARTED, data: { heldUsd: 0.05 } } },
      ...(evidence ? [
        { type: "entry", value: { id: 7, conversationId: booking, kind: "runner.response", data: { turn, providerIds } } },
      ] : []),
      ...(evidence === "settled" || pending ? [
        { type: "entry", value: { id: 8, conversationId: booking, kind: "runner.turn", data: pending
          ? { turn, providerIds, usd: 0, bookedUsd: 0, rule: "pending" }
          : { turn, providerIds, usd: 0.02, bookedUsd: 0.02 } } },
      ] : []),
      ...(evidence === "other" ? [
        { type: "conversation", value: { id: otherBooking } },
        { type: "entry", value: { id: 9, conversationId: ROOT, kind: "agentrun.session.key", data: { key: "child", conversation: otherBooking } } },
        { type: "entry", value: { id: 10, conversationId: otherBooking, kind: "runner.request", data: { turn, heldUsd: 0.03 } } },
        { type: "entry", value: { id: 11, conversationId: otherBooking, kind: "runner.response", data: { turn, providerIds: otherIds } } },
        { type: "entry", value: { id: 12, conversationId: otherBooking, kind: "runner.turn", data: { turn, providerIds: otherIds, usd: 0.02, bookedUsd: 0.02 } } },
      ] : []),
      { type: "entry", value: terminal },
      ...(evidence === "exit" ? [
        { type: "entry", value: { id: 16, conversationId: ROOT, kind: "agentrun.end", data: { outcome: "failed" } } },
      ] : []),
    ], context);

    const { store: reader } = await storeOn(t, { file, role: "runner" });
    const entries = evidence ? await runEntries(reader, runId, context) : [];
    const rootRecords = entries.filter((entry) => entry.conversationId === booking);
    if (evidence === "settled") {
      const settlement = sessionSpendOf(rootRecords);
      assert.deepEqual({
        hold: settlement.held.get(turn),
        open: settlement.turns.filter((id) => !settlement.answered.has(id)),
        charges: settlement.figures,
        chargedUsd: settlement.chargedUsd,
        spentUsd: settlement.spentUsd,
      }, { hold: 0.05, open: [], charges: [{ turn, usd: 0.02 }], chargedUsd: 0.02, spentUsd: 0.02 });
    }
    if (evidence === "other") {
      const other = entries.find((entry) => entry.conversationId === otherBooking && entry.kind === "runner.turn")?.data;
      assert.deepEqual(other, { turn, providerIds: otherIds, usd: 0.02, bookedUsd: 0.02 });
      const root = sessionSpendOf(rootRecords);
      assert.deepEqual([root.answered.size, root.spentUsd], [0, 0.05]);
    }
    if (pending) {
      assert.deepEqual(rootRecords.map((entry) => entry.data), [
        { turn, heldUsd: 0.05, pending: true },
        { turn, providerIds },
        { turn, providerIds, usd: 0, bookedUsd: 0, rule: "pending" },
      ]);
    }
    const timeline = await runTimeline(reader, runId, context, { settled: true });
    const usage = timeline.find((row) => row.kind === "usage")?.usage;
    const errors = timeline.filter((row) => row.kind === "error" && row.summary.startsWith("Model request failed")).length;
    const live = await spentOverStore(reader, runId, context);
    await store.runs.update(claim, { state: "ended", costUsd: live });
    await purgeRun({
      store,
      madeFrom: async () => [],
      forgetCopies: async () => {},
      forgetRun: async () => {}, forgetLeftMark: async () => {},
      kept: async (id) => ({ meters: null, spend: await spendOverStore(reader, id, context), learning: null }),
      turnOver: async () => false,
      waitMs: 0,
      pollMs: 1,
    }, runId);
    assert.deepEqual({ usage, errors, live, purged: await spentOverStore(reader, runId, context) }, {
      usage: { usd: 0.02, requests: 1 }, errors: 1, live: liveUsd, purged: liveUsd,
    });
  });
}
