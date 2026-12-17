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
