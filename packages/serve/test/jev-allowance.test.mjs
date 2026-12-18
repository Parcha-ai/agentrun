import assert from "node:assert/strict";
import { test } from "node:test";
import { jevAllowance } from "../dist/runner/jev-allowance.js";
import { storeOn } from "./store-helpers.mjs";

const setting = "AGENTRUN_JEV_OPERATOR_RUN_USD";

for (const [value, micros] of [[undefined, 500000], ["0.10", 100000], ["0.000123", 123], ["0.0001231", 124]]) {
  test(`operator Jev ceiling ${value ?? "unset"} admits exactly ${micros} microdollars`, async t => {
    const { store } = await storeOn(t);
    await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
    await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
    const claim = await store.claim("run", "runner");
    const reserve = jevAllowance(store, claim, value === undefined ? {} : { [setting]: value }, () => {});
    await reserve((micros - 2) / 1e6);
    await reserve(0.000002);
    await assert.rejects(reserve(0.000001), { code: "operator_jev_ceiling" });
    assert.equal((await store.settings.get("runner-jev.run")).spent, micros);
  });
}

test("only reservations that can still settle make the operator ceiling retryable", async t => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent", name: "Reader" }, { id: "rev", kind: "agentic", body: { instructions: "Read.", tools: [] } });
  await store.runs.create({ id: "run", agentId: "agent", revisionId: "rev" });
  const claim = await store.claim("run", "runner");
  const reserve = jevAllowance(store, claim, {}, () => {});
  const settle = await reserve(0.25);
  const unknown = await reserve(0.25);
  const refused = (book, retryable) => assert.rejects(book(0.01), { code: "operator_jev_ceiling", retryable });
  await settle(0.25);
  await refused(reserve, true);
  // The settled quarter stays spent even if the live call returns its entire hold.
  await assert.rejects(reserve(0.250001), { code: "operator_jev_ceiling", retryable: false });
  await unknown(null);
  await refused(reserve, false);
  await store.release(claim);
  await refused(jevAllowance(store, await store.claim("run", "next"), {}, () => {}), false);
  assert.equal((await store.settings.get("runner-jev.run")).spent, 500000);
});
