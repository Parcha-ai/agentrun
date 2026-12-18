import assert from "node:assert/strict";
import { test } from "node:test";
import { pricedOf } from "../dist/compute-cost.js";
import { UsageCutUnavailable } from "../dist/store/usage-snapshots.js";
import { sampleTime } from "../dist/usage-sampler.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

const machine = { provider: "sample", kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: "fast", gpuCount: 1, diskGb: null };
const prices = {
  AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0.0001",
  AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_SAMPLE: "0.00002",
  AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: "0.002384",
};

async function attached(t, { budget = true, count = 1, settings = prices } = {}) {
  const { store, clock } = await storeOn(t);
  const runId = "sampled";
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Sample", input: { content: "Measure." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, turn_id: "first",
    features: { live_usage_v1: true, ...(budget && { turn_budget_v1: true }) },
    ...(budget && { turn_rates: { "*": 1 } }),
  } });
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const rates = pricedOf(machine.provider, machine, settings)
    .map(({ resource, gpuType, perSecond, rate }) => ({ resource, gpuType, perSecond, rate }));
  for (let i = 0; i < count; i++) {
    const providerId = String(i);
    await store.computerIntervals.opened({ ...machine, runId, providerId, startedAt: clock.now });
    await store.computerIntervals.custody(claim, machine.provider, providerId, clock.now, undefined, rates);
  }

  return {
    budget: () => store.runs.turnBudget(claim),
    async sample(ms, observer = prices) {
      clock.now += ms;
      await sampleTime(store, runId, () => clock.now, observer, claim.epoch);
      const usage = store.usageSnapshots;
      for (const source of ["journal", "tools", "gateway"]) {
        const { turnId, sequence } = await usage.head(runId);
        await usage.recordSource({ runId, turnId, claimEpoch: claim.epoch, revision: sequence + 1, source,
          observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [], unmatched: [] });
      }
      const { cut } = await usage.latest(runId, clock.now);
      const lines = cut.lines.filter(line => line.meter === "compute_time" && line.billable);
      return { complete: cut.complete, micros: Object.fromEntries(lines.map(line => [line.resource, line.providerMicros])) };
    },
  };
}

test("a turn budget rounds each fractional resource up and replaces the previous sample", async t => {
  const run = await attached(t);
  // One millisecond costs 0.2, 0.03 and 2.384 micros respectively.
  assert.deepEqual(await run.sample(1), { complete: true, micros: { vcpu: 1, memory: 1, gpu: 3 } });
  assert.equal((await run.budget()).spentUsd, 0.000005);
  // At five seconds all three costs are exact. A new observer cannot reprice the attachment.
  assert.deepEqual(await run.sample(4999, {}), { complete: true, micros: { vcpu: 1000, memory: 150, gpu: 11920 } });
  assert.equal((await run.budget()).spentUsd, 0.01307);
});

test("two attachments contributing to the same line round once after summing", async t => {
  const run = await attached(t, { count: 2 });
  assert.deepEqual(await run.sample(1), { complete: true, micros: { vcpu: 1, memory: 1, gpu: 5 } });
  assert.equal((await run.budget()).spentUsd, 0.000007);
});

test("live sampling without a turn budget keeps nearest-micro rounding", async t => {
  const run = await attached(t, { budget: false });
  assert.deepEqual(await run.sample(1), { complete: true, micros: { vcpu: 0, memory: 0, gpu: 2 } });
});

for (const gpu of [undefined, "unreadable"]) {
  test(`a ${gpu ? "malformed" : "missing"} attachment price stays unknown even when the observer has a price`, async t => {
    const run = await attached(t, { settings: { ...prices, AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: gpu } });
    assert.deepEqual(await run.sample(5000), { complete: false, micros: { vcpu: 1000, memory: 150, gpu: null } });
    await assert.rejects(run.budget(), UsageCutUnavailable);
  });
}
