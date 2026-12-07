import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { momentOverStore, viewOverStore } from "../dist/store-view.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

test("a cap refusal recorded only as a failed turn still waits for a raise after reopening the store", async (t) => {
  const words = "Raise the cap to continue.";
  const cases = [
    { id: "refused", error: `spend_cap_reached (out of budget): ${words}`, status: "input_required", state: "waiting", paused: true },
    { id: "ordinary", error: "Ordinary failure", status: "working", state: "idle", paused: false },
  ];
  const { store, file, clock } = await storeOn(t);
  await agentWithRevision(store);
  for (const { id, error } of cases) {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, place: { mode: "runner" } } });
    const claim = await store.claim(id, "runner-1", { leaseMs: 60_000 });
    assert.ok(claim);
    const journal = store.journal(claim);
    const entry = async (kind, fields) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, ...fields } });
    await commitWrites(journal, [
      { type: "conversation", value: { id: 1 } },
      await entry("pi.user", { model: [{ role: "user", content: "Go.", timestamp: T0 }] }),
      await entry("agentrun.turn.start", { data: { at: T0 } }),
      await entry("agentrun.turn.end", { data: { status: "failed", error } }),
    ], BACKGROUND_CONTEXT);
    await store.release(claim, { state: "parked" });
  }
  await store.close();

  const { store: reopened } = await storeOn(t, { file, clock });
  const deps = { origin: "https://run.test", serverSecrets: () => [] };
  try {
    for (const { id, status, state, paused } of cases) {
      const view = await viewOverStore(reopened, id, deps);
      assert.deepEqual([view.status, view.state, view.pending], [status, state, null], id);
      const moment = await momentOverStore(reopened, id, deps);
      assert.equal(moment.paused, paused, id);
      assert.equal(moment.pausedWords, paused ? words : undefined, id);
      assert.equal(moment.awaitingAnswer, paused, id);
      assert.equal(moment.waitsOnPerson, paused, id);
    }
  } finally {
    await reopened.close();
  }
});
