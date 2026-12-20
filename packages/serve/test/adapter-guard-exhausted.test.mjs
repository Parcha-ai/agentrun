// A run held to a turn budget with no cap of its own, at its turn's guard: the adapter parks it in the guard's words with
// no raise offered (limit "guard"), and sends nothing. A raise can't lift it (turnPolicy.checkRaise), unlike a cap's.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { turnPolicy } from "../dist/runner/turn-limits.js";
import { budgetOf } from "../dist/run-view.js";
import { privateBudget } from "../dist/turn-limits.js";
import { capRun, rootEntries, SONNET } from "./adapter-pi-cap-support.mjs";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";

after(closeOpenSessions);

test("at its turn's guard, a run with no cap parks with limit guard, no raise offered, nothing sent", async (t) => {
  const policy = turnPolicy({ features: { turn_budget_v1: true } }, {});
  const { row, sent, store } = await capRun(t, {
    script: [{ say: "never sent" }],
    cap: policy,
    runCap: {
      modelOf: () => SONNET, capUsd: () => undefined,
      turnBudget: async () => ({ guardUsd: 1000, spentUsd: 1000, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 }),
    },
  });
  assert.equal(sent.length, 0, "nothing reached the provider");
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.equal(row.summary, "This step exceeds the available budget.");
  const [budget, ...more] = await rootEntries(store, "agentrun.budget");
  assert.equal(more.length, 0, "one budget entry");
  assert.equal(budget?.pending?.kind, "budget");
  assert.equal(budget?.pending?.limit, "guard");
  // What a reader is shown (the run view, and the host's private budget): no raise is offered at the guard.
  const shown = budgetOf([{ kind: "agentrun.budget", data: budget }], { meta: {}, rows: [] });
  assert.equal(shown.limit, "guard");
  assert.equal(shown.suggested_cap_usd, undefined, "no raise offered");
  assert.ok(!("suggested_cap_micros" in privateBudget(shown).pending), "no raise offered to the host");
  assert.equal(budget?.words, "This step exceeds the available budget.");
  // No raise lifts the guard, whatever the amount.
  for (const usd of [1000, 1000.01, 5000]) assert.ok(policy.checkRaise({ capUsd: 1000 }, usd).refused, String(usd));
  // Not even an amount under the guard that a cap's raise would take: the guard is no cap.
  assert.ok(policy.checkRaise({ capUsd: 500 }, 800).refused);
});

test("the same refusal under an explicit cap below the guard parks with limit user and offers a raise", async (t) => {
  const policy = turnPolicy({ features: { turn_budget_v1: true }, maxCostUsd: 5 }, { maxCostUsd: 10 });
  const { row, store } = await capRun(t, {
    script: [{ say: "never sent" }],
    cap: policy,
    runCap: {
      modelOf: () => SONNET, capUsd: () => 5,
      turnBudget: async () => ({ guardUsd: 1000, spentUsd: 5, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0 }),
    },
  });
  assert.equal(row.state, "parked", JSON.stringify(row));
  const [budget] = await rootEntries(store, "agentrun.budget");
  const shown = budgetOf([{ kind: "agentrun.budget", data: budget }], { meta: {}, rows: [] });
  assert.equal(shown.limit, "user");
  assert.ok(shown.suggested_cap_usd > 5, JSON.stringify(shown));
  assert.ok(policy.checkRaise({ capUsd: 5 }, 7).raised);
});
