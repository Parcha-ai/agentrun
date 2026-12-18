import assert from "node:assert/strict";
import { test } from "node:test";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { call, scenario } from "./tool-admission-support.mjs";

for (const close of ["release", "settle"]) {
  test("reclaim keeps a keyed hold separate from a priced receipt with a ceiling and limits until " + close, async t => {
    const { store, reclaim } = await scenario(t);
    const ledger = epoch => runnerLedger(store, { runId: call.run_id, runner: "runner", epoch }, 1, undefined, () => 2);
    const first = ledger(call.claim_epoch);
    const fee = { name: "media", basis: "quote", chargedBy: "fal", holdUsd: 0.125 };
    const limits = { limitUsd: 0.125, unitLimit: 25 };
    const receipt = { key: "priced", unitUsd: 0.005, ceilingUsd: 0.125, ...limits };
    const booking = first.over(undefined, new Map([["keyed", 40000]]));
    await booking.admit({ ...fee, id: "keyed" });
    await booking.admit({ ...fee, id: "unkeyed" });
    await booking.rememberCharge("keyed", { ...receipt, key: "keyed-receipt" });
    await booking.rememberCharge("unkeyed", receipt);
    assert.equal(await first.spentUsd(), 0.29);

    const next = ledger(await reclaim());
    assert.equal(await next.spentUsd(), 0.29);
    const row = await store.settings.get(runnerLedgerKey(call.run_id));
    assert.deepEqual(Object.keys(row.open), ["keyed"]);
    assert.equal(row.open.keyed.admittedUsd, 0.125);
    assert.equal(row.open.keyed.usd, 40000);
    assert.deepEqual(Object.keys(row.awaiting), ["priced"]);
    assert.equal(row.settled, 250000);
    const child = { amend: (key, price) => price(undefined, key) };
    const paid = next.over(child);
    const seen = [];
    assert.equal(await paid.amend("priced", (unit, _, ceiling, evidence, bounds) => {
      seen.push({ unit, ceiling, bounds });
      return 0.05;
    }), 0.05);
    assert.deepEqual(seen, [{ unit: 0.005, ceiling: 0.125, bounds: limits }]);
    assert.equal(await next.spentUsd(), 0.14);

    const last = ledger(await reclaim());
    assert.equal(await last.spentUsd(), 0.14);
    assert.equal(await last.over(child).amend("priced", () => 0), undefined);
    if (close === "release") {
      await last.releaseUnusedTool("keyed");
      await last.releaseUnusedTool("keyed");
      assert.equal(await last.spentUsd(), 0.1);
    } else {
      // The external rating survives even when the provider actual differs.
      await last.over(undefined).settle("keyed", 0.01);
      await last.releaseUnusedTool("keyed");
      assert.equal(await last.spentUsd(), 0.14);
    }
  });
}
