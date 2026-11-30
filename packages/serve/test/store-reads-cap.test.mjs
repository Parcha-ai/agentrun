// A run's spend over the one store (store-reads/cap.ts): the cap reads a run's entries from A and runs the one computation
// (cap.ts spentFrom) over them, the same it ran over a settled run's own database. The money is unchanged: the A read must
// feed spentFrom the same entries, so the spend matches spentFrom over those entries, and a priced run reads its cost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const { spentOverStore } = await import("../dist/store-reads/cap.js");
const { spentFrom } = await import("../dist/cap.js");
const { runEntries } = await import("../dist/store-reads/journal.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const answer = (id, total) => ({ id, conversationId: ROOT, kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop", content: [], usage: { cost: { total } }, timestamp: 0 }] });

async function journalWith(store, writes, runId = "run-1", launch) {
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, launch ? { body: launch } : undefined);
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

test("only an admitted external model run reads its native platform spend without a gateway model booking", async (t) => {
  const { spendOverStore } = await import("../dist/store-reads/cap.js");
  const { viewOverStore } = await import("../dist/store-view.js");
  for (const admitted of [false, true]) {
    const { store } = await storeOn(t);
    const grant = {
      version: 1, model_payment: "external_provider", binding_id: "11111111-1111-4111-8111-111111111111", generation: 1,
      agentId: "agent-1", runId: "run-1", revision: "rev-1", sourceId: "a".repeat(64), snapshot: "b".repeat(64),
      runtime: "cursor", fingerprint: "c".repeat(64), model: "native-model",
    };
    const entry = (id, conversationId, kind, data) => ({ type: "entry", value: { id, conversationId, kind, data } });
    await journalWith(store, [
      { type: "conversation", value: { id: ROOT } }, { type: "conversation", value: { id: 9 } },
      entry(2, ROOT, "agentrun.message", { role: "model", text: "Searching." }),
      entry(3, ROOT, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
      entry(4, 9, "runner.request", { turn: 1, paid: true, model: "paid:search", charged_by: "parallel" }),
      entry(5, 9, "runner.turn", { turn: 1, usd: 0.03, bookedUsd: 0.03, rule: "answered" }),
    ], "run-1", { input: {}, title: "t", place: { mode: "runner" }, harness: "cursor", ...(admitted ? { harness_credential: grant } : {}) });
    const expected = admitted ? 0.03 : null;
    assert.equal(await spentOverStore(store, "run-1", context), expected);
    assert.equal((await spendOverStore(store, "run-1", context)).usd, expected);
    const view = await viewOverStore(store, "run-1", { origin: "", serverSecrets: () => [] });
    assert.equal(view.cost.model_payment, admitted ? "external_provider" : undefined);
    assert.equal(view.cost.platform_usd, admitted ? 0.03 : undefined);
    assert.equal(view.cost.platform_billable_usd, admitted ? 0.03 : undefined);
  }
});
