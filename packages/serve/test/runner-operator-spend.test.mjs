import assert from "node:assert/strict";
import { test } from "node:test";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { jevAllowance, jevAllowanceKey } from "../dist/runner/jev-allowance.js";
import { learningEndOfRun } from "../dist/runner/learning-end.js";
import { paidPartsOverStore } from "../dist/store-view.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

async function run(t) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "first");
  return { store, claim, reserve: jevAllowance(store, claim, {}, () => {}) };
}

test("a settlement retries a lost compare-and-set without recording either claim twice", async t => {
  const { store, claim, reserve } = await run(t);
  const previous = await reserve(0.01);
  await store.release(claim);
  const next = await store.claim(claim.runId, "second");
  const writes = [];
  const settings = { ...store.settings, async replaceIf(...args) {
    // Let the reservation land, then settle the older claim between the new answer’s read and write.
    if (writes.length === 1) await previous(0.01, true);
    const won = await store.settings.replaceIf(...args);
    writes.push(won);
    return won;
  } };
  const settle = await jevAllowance({ settings }, next, {}, () => {})(0.02);
  await settle(0.02, true);
  assert.deepEqual(writes, [true, false, true]);
  const row = await store.settings.get(jevAllowanceKey(claim.runId));
  assert.equal(row.spent, 30_000);
  assert.deepEqual(row.pending, {});
  assert.deepEqual(Object.values(row.decisions).map(d => [d.calls, d.usd]), [[1, 0.01], [1, 0.02]]);
});

for (const busy of ["none", "settings", "attempts"]) test(`the learning step includes a billable decision once and excludes one admitted after the job end (busy=${busy})`, async t => {
  const { store, claim, reserve } = await run(t);
  store.settings.bindOperatorJev(claim);
  await (await reserve(0.02))(0.02, true);
  const journal = store.journal(claim);
  const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry("runner.request", { turn: 1, model: "reader", heldUsd: 0.5 }),
    await entry("runner.turn", { turn: 1, usd: 0.5, bookedUsd: 0.5, rule: "answered" }),
    await entry("agentrun.end-of-run.job", { end: { state: "ended", outcome: "completed" }, endedAt: T0 }),
  ], BACKGROUND_CONTEXT);
  await (await reserve(0.04))(0.04, true);
  const { StoreBusy } = await import("../dist/store/store.js");
  if (busy === "attempts") t.mock.method(store.runAttempts, "forRun").mock.mockImplementationOnce(async () => { throw new StoreBusy("attempts"); });
  if (busy === "settings") {
    const get = store.settings.get.bind(store.settings);
    let failed = false;
    t.mock.method(store.settings, "get", async key => {
      if (!failed && key === jevAllowanceKey(claim.runId)) { failed = true; throw new StoreBusy("settings"); }
      return get(key);
    });
  }
  const step = learningEndOfRun({ learning: { seed: "a".repeat(40), section: "", noWorkflows: true } }, { store, env: {} });
  const result = await step({ runId: claim.runId, claim, agentId: "agent-1", outcome: "completed", signal: t.signal, endedAt: T0 }).catch(() => undefined);
  assert.ok(result?.also, "pricing must recover before the end writes the proposal");
  const proposal = result.also.find(row => row.table === "learning_proposals").row.proposal;
  assert.equal(proposal.job_cost_usd, 0.52);
  assert.equal(proposal.look_back_usd, 0);
});

test("an unpriced non-billable decision keeps the absorbed amount unknown", async t => {
  const { store, claim, reserve } = await run(t);
  await (await reserve(0.01))(0.01, false);
  await (await reserve(0.01))(null, false);
  await store.runs.update(claim, { state: "ended", costUsd: 0.5 });
  assert.equal((await paidPartsOverStore(store, claim.runId)).absorbed_usd, null);
});
