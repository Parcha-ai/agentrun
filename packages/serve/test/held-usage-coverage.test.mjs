import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { liveUsageOverStore } from "../dist/run-usage.js";
import { usageDelivery } from "../dist/usage-coverage.js";

const host_scope = { source: "example", kind: "held_computer", id: "opaque", version: "01" };
const features = { live_usage_v1: true };

// A logical turn belongs to the held run. No journal producer will re-cut it
// when the two independent interval producers report far apart.
for (const first of ["browser_time", "compute_time"]) {
  test("late interval evidence still closes a held run once, " + first + " first", async t => {
    const { store, clock } = await storeOn(t);
    await agentWithRevision(store);
    const runId = "desktop";
    await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
      host_scope, features, hold: { agent: false, minutes: 5 }, held_usage_digest: "a".repeat(64),
    } });
    const usage = store.usageSnapshots;
    const { turnId } = await usage.head(runId);
    const notices = [];
    const delivery = usageDelivery(store, async notice => notices.push(notice.sequence));
    await delivery.scan(clock.now);
    assert.deepEqual(notices, [0]);
    const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
    await store.runs.update(claim, { state: "ended", costUsd: 0 });
    const run = await store.runs.get(runId);
    const read = () => liveUsageOverStore(store, runId, clock.now);
    const record = async (source, revision) => {
      const lines = source === "browser_time" ? [] : [{
        turnId, sourceLineId: "cpu", provider: "sample", attempt: null, unit: "vcpu_second", resource: "vcpu",
        quantity: "20", unheldQuantity: "20", providerMicros: 2000, billable: true, openComputers: 0, basis: "estimate",
      }];
      assert.equal(await usage.recordTimeSample({ turnId, runId, source, revision, claimEpoch: run.epoch,
        complete: true, observedThrough: new Date(clock.now).toISOString(), lines }), "stored");
      await delivery.scan(clock.now);
    };
    await record(first, 1);
    assert.equal((await read()).final, false);
    clock.now += 20000;
    await record(first === "browser_time" ? "compute_time" : "browser_time", 2);
    const final = await read();
    assert.equal(final.final, true);
    assert.equal(final.observed_through, new Date(run.endedAt).toISOString());
    clock.now += 60000;
    await delivery.scan(clock.now);
    assert.deepEqual(await read(), final);
    assert.deepEqual(notices, [0, 1, 2]);
  });
}

test("the scope kind alone cannot exempt a run from journal or adapter evidence", async t => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const runId = "ordinary";
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { host_scope, features } });
  const read = await liveUsageOverStore(store, runId, clock.now);
  assert.deepEqual(read.missing_sources, ["journal", "tools", "gateway", "compute_time", "browser_time"]);
  assert.deepEqual(read.coverage, []);
  assert.equal(read.complete, false);
});
