import assert from "node:assert/strict";
import { after, test } from "node:test";
import { turnPolicy } from "../dist/runner/turn-limits.js";
import { capRun, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";

after(closeOpenSessions);

test("the adapter never restores the guard as a lifetime limit on a fresh turn", async t => {
  const { row, sent } = await capRun(t, {
    script: [{ say: "done" }],
    cap: turnPolicy({ features: { turn_budget_v1: true } }, {}),
    runCap: {
      modelOf: () => SONNET, capUsd: () => undefined,
      turnBudget: async () => ({ guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 1000, earlierHeldUsd: 0 }),
    },
  });
  assert.equal(row.state, "ended", row.summary);
  assert.equal(sent.length, 1);
});

test("a guarded run that learns counts the keyed replays its end started at each later admission, as a capped one does: a step reopened on the same turn never spends the room the replays hold", async t => {
  const { spentBesideOf } = await import("../dist/runner/learning-end.js");
  // Its end started one keyed replay, still running, on what the guard left then ($999.99 of it, at its cap).
  const settings = new Map([["learning_work:run-1", { children: [{ run: "replay-1", kind: "replay", at: 1, keyed: true }] }]]);
  const store = {
    settings: { get: async key => settings.get(key) },
    runs: {
      get: async id => (id === "replay-1" ? { id, state: "running", costUsd: null } : undefined),
      launch: async () => ({ body: { maxCostUsd: 999.99 } }),
    },
  };
  const turn = { guardUsd: 1000, spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 };
  const run = async launch => {
    const beside = spentBesideOf(launch, store, "run-1");
    return capRun(t, {
      script: [{ say: "done" }],
      cap: turnPolicy(launch, {}),
      runCap: { modelOf: () => SONNET, capUsd: () => undefined, turnBudget: async () => turn, ...(beside ? { beside } : {}) },
    });
  };
  // Its revision's learning, its turn's guard, no cap: the replay's hold leaves the reopened step a cent, too little for it.
  const learns = { features: { live_usage_v1: true, turn_budget_v1: true }, turnRates: { "*": 1 }, learning: { seed: null, section: "" } };
  const guarded = await run(learns);
  assert.equal(guarded.sent.length, 0, "the step the replay's hold leaves no room for is never sent");
  assert.notEqual(guarded.row.state, "ended", guarded.row.summary);
  // A guarded run that does not learn starts no children and reads none: its step goes out on the whole guard.
  assert.equal(spentBesideOf({ features: learns.features }, store, "run-1"), undefined);
  // A run that learns bound by neither a cap nor a guard reads none either, as before: its gates have nothing to judge.
  assert.equal(spentBesideOf({ learning: learns.learning }, store, "run-1"), undefined);
  const plain = await run({ features: learns.features });
  assert.equal(plain.row.state, "ended", plain.row.summary);
  assert.equal(plain.sent.length, 1);
});
