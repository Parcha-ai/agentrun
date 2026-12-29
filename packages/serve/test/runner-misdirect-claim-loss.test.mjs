// A child that acknowledges a receipt's report on another receipt. A claim that lost the run, its ledger's row still in
// memory, gets the claim's loss for it, as a commit would, and logs nothing. On the run's own claim, a report misdirected
// onto a priced receipt is still refused with one log line and nothing changed. Real ledgers, real store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { queued, storeOn } from "./store-helpers.mjs";

const runId = "run-1";
const A = "source-receipt";
const C = "other-receipt";
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const outcome = async (pending) => {
  try {
    return { value: await pending };
  } catch (error) {
    return { thrown: String(error?.message ?? error) };
  }
};

/** Source A awaiting its report at its hold of 2, and C held 2: priced (its ceiling 2) or awaiting at its hold. */
async function setup(t, priced) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const ledger = runnerLedger(store, claim, 40, (line) => logs.push(line));
  const both = ledger.over(paid);
  await both.admit({ id: A, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "fal", reported: true });
  await both.settle(A, null, { awaitingCharge: { key: A } });
  await both.admit({ id: C, name: "fal fal-ai/flux/schnell", basis: "quote", holdUsd: 2, chargedBy: "fal" });
  await both.settle(C, 2, priced ? { awaitingCharge: { key: C, unitUsd: 2 / 764, ceilingUsd: 2 } } : { awaitingCharge: { key: C } });
  // A settle's write lands after it returns: wait for it, so the claim's release and the snapshots follow it.
  await ledger.spentUsd();
  // A child that acknowledges A's report on C and answers 1.5.
  const misdirect = () => ledger.over({ ...paid, amend: async (_, price) => { await price(undefined, C); return 1.5; } }).amend(A, () => 1.5);
  return { store, claim, logs, ledger, misdirect };
}

for (const [what, priced] of [["a priced receipt", true], ["an unknown receipt", false]]) test(`a superseded claim that misdirects onto ${what} gets the claim's loss and logs nothing`, async (t) => {
  const { store, claim, logs, misdirect } = await setup(t, priced);
  await store.release(claim, { cut: "drain" });
  const next = await store.claim(runId, "successor", { leaseMs: 60_000 });
  near(await runnerLedger(store, next, 40).spentUsd(), 4, "the next claim holds the ledger");
  const before = await store.settings.get(runnerLedgerKey(runId));

  const got = await outcome(misdirect());

  assert.match(got.thrown ?? "", /is no longer the run's, so nothing was written|written by another claim/, JSON.stringify(got));
  assert.deepEqual(logs, [], "no charge_misdirected or mismatch line");
  assert.deepEqual(await store.settings.get(runnerLedgerKey(runId)), before, "nothing written");
});

test("on the run's own claim, a report misdirected onto a priced receipt is refused once, logged once, nothing changed", async (t) => {
  const { store, logs, ledger, misdirect } = await setup(t, true);
  const before = await store.settings.get(runnerLedgerKey(runId));

  const got = await outcome(misdirect());

  assert.deepEqual(got, { value: undefined });
  assert.equal(logs.filter((line) => line.includes("event=charge_misdirected")).length, 1);
  assert.deepEqual(await store.settings.get(runnerLedgerKey(runId)), before, "the ledger's row is unchanged");
  near(await ledger.spentUsd(), 4, "A at its hold and C at its charge");
});
