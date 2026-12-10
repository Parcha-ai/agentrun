import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { parkOf, runCap } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { momentOverStore, viewOverStore } from "../dist/store-view.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

test("a failed turn waits for a raise only from its structured dollar stop, with old word-only rows kept compatible", async (t) => {
  const words = "Raise the cap to continue.";
  const fallback = "The run's spend cap refused a request; raise the cap to continue.";
  const capUsd = 0.01;
  const model = { id: "test-model", api: "openai-completions", outputCeiling: 2000 };
  const request = { key: "run", model: model.id, inputTokensMax: 100, spentUsd: 0, inFlight: [] };
  const refusal = (price) => runCap({ sessions: memorySessionStore(), capUsd: () => capUsd, modelOf: () => ({ ...model, price }) }).before(request);
  const [room, missingPrice] = await Promise.all([refusal({ input: 0, output: 100 }), refusal(null)]);
  for (const [verdict, forGood, outcome] of [[room, false, "parked"], [missingPrice, true, "failed"]]) {
    assert.deepEqual([verdict.code, verdict.limit, verdict.forGood], ["spend_cap_reached", "usd", forGood]);
    assert.equal(parkOf({ ...verdict, message: verdict.refuse }, capUsd).outcome, outcome);
  }
  const stopOf = ({ code: kind, limit, forGood }) => ({ kind, limit, forGood });
  const cases = [
    { id: "legacy", error: `spend_cap_reached (out of budget): ${words}`, status: "input_required", state: "waiting", paused: true, said: words },
    { id: "structured-usd", error: "Ordinary failure", stop: { ...stopOf(room), ...room.figures }, status: "input_required", state: "waiting", paused: true, said: fallback },
    { id: "missing-figures", error: room.refuse, stop: stopOf(room), status: "working", state: "idle", paused: false },
    { id: "missing-price", error: missingPrice.refuse, stop: stopOf(missingPrice), status: "working", state: "idle", paused: false },
    { id: "explicit-none", error: `spend_cap_reached (out of budget): ${words}`, stop: null, status: "working", state: "idle", paused: false },
    { id: "request-limit", error: `spend_cap_reached (out of budget): ${words}`, stop: { kind: "spend_cap_reached", limit: "requests", forGood: true }, status: "working", state: "idle", paused: false },
    { id: "missing-for-good", error: `spend_cap_reached (out of budget): ${words}`, stop: { kind: "spend_cap_reached", limit: "usd" }, status: "working", state: "idle", paused: false },
    { id: "bad-for-good", error: `spend_cap_reached (out of budget): ${words}`, stop: { kind: "spend_cap_reached", limit: "usd", forGood: "false" }, status: "working", state: "idle", paused: false },
  ];
  const { store, file, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (const { id, error, ...one } of cases) {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, max_cost_usd: capUsd, place: { mode: "runner" } } });
    const claim = await store.claim(id, "runner-1", { leaseMs: 60_000 });
    assert.ok(claim);
    const journal = store.journal(claim);
    const entry = async (kind, fields) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, ...fields } });
    await commitWrites(journal, [
      { type: "conversation", value: { id: 1 } },
      await entry("pi.user", { model: [{ role: "user", content: "Go.", timestamp: T0 }] }),
      await entry("agentrun.turn.start", { data: { at: T0 } }),
      await entry("agentrun.turn.end", { data: { status: "failed", error, ...("stop" in one ? { stop: one.stop } : {}) } }),
    ], BACKGROUND_CONTEXT);
    await store.release(claim, { state: "parked" });
  }
  await store.close();

  const { store: reopened } = await storeOn(t, { file, clock });
  const deps = { origin: "https://run.test", serverSecrets: () => [] };
  try {
    for (const { id, status, state, paused, said } of cases) await t.test(id, async () => {
      const view = await viewOverStore(reopened, id, deps);
      assert.deepEqual([view.status, view.state, view.pending], [status, state, null], id);
      const moment = await momentOverStore(reopened, id, deps);
      assert.equal(moment.paused, paused, id);
      assert.equal(moment.pausedWords, said, id);
      assert.equal(moment.awaitingAnswer, paused, id);
      assert.equal(moment.waitsOnPerson, paused, id);
    });
  } finally {
    await reopened.close();
  }
});
