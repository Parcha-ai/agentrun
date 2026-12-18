// A run held to its turn's guard with no cap of its own learns nothing outside its claim until its learning room is read:
// no keyed check's replay and no audit's shadow start, so nothing spends the run's own key with no bound. A capped run
// and a run with the turn switch off are as before.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withAudit } from "../dist/runner/audit.js";
import { keyedCapOf } from "../dist/runner/promotion.js";

const GUARDED = { features: { turn_budget_v1: true } };
/** A store that records each thing read of it and refuses it, so a start that reads nothing is seen to read nothing. */
function refusing() {
  const touched = [];
  const store = new Proxy({}, { get(_, key) { touched.push(String(key)); throw new Error(`store.${String(key)} read`); } });
  return { store, touched };
}
const launchOf = (extra) => ({ input: { content: "Start." }, harness: "pi", learning: { settings: {} }, ...extra });

test("a learning run held to its turn's guard with no cap starts no audit shadow at its end: nothing read, nothing started; a capped run and one with the switch off go on to the audit as before", async () => {
  const endOf = async (launch) => {
    const { store, touched } = refusing();
    const lines = [];
    const step = withAudit(undefined, { store, agentId: "a", revisionId: "r", context: {}, shown: async () => ({ text: "" }), log: (line) => lines.push(line), launch, redact: (text) => text });
    await step({ runId: "run-1" });
    return { touched, lines };
  };
  const guarded = await endOf(launchOf(GUARDED));
  assert.deepEqual(guarded.touched, [], "no journal read, no shadow made, no key spent");
  assert.deepEqual(guarded.lines, []);
  const capped = await endOf(launchOf({ ...GUARDED, maxCostUsd: 5 }));
  assert.ok(capped.touched.length > 0, "a capped run goes on to read its journal for the audit");
  const off = await endOf(launchOf({}));
  assert.ok(off.touched.length > 0, "with the switch off, as on main");
});

test("a learning run held to its turn's guard with no cap starts no keyed replay (learning_bound), its store never read; a capped run reads its room, and an uncapped run with the switch off gets no cap, as on main", async () => {
  const capOf = (launch) => {
    const { store, touched } = refusing();
    return { cap: keyedCapOf({ store, runId: "run-1", launch }, 2), touched };
  };
  const guarded = capOf(launchOf(GUARDED));
  assert.equal(await guarded.cap, null);
  assert.deepEqual(guarded.touched, []);
  const capped = capOf(launchOf({ ...GUARDED, maxCostUsd: 5 }));
  await assert.rejects(capped.cap, /store\./);
  assert.ok(capped.touched.length > 0, "a capped run reads what its learning bound leaves");
  const off = capOf(launchOf({}));
  assert.equal(await off.cap, undefined);
  assert.deepEqual(off.touched, []);
});
