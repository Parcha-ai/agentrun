import assert from "node:assert/strict";

// Use the same observation boundary for every producer. The fixture clock
// is ahead of the HTTP server, so no assertion depends on execution speed.
const defaultObservation = "2100-01-01T00:00:00.000Z";

export function cpu(turnId, providerMicros) {
  return { sourceLineId: "cpu", turnId, provider: "example", unit: "vcpu_second", quantity: "2",
    providerMicros, attempt: 1, billable: true, resource: "vcpu", basis: "estimate" };
}

export async function evidence(store, runId, count, observedThrough = defaultObservation) {
  const usage = store.usageSnapshots;
  const { epoch: claimEpoch } = await store.runs.get(runId);
  const { turnId } = await usage.head(runId);
  const sources = ["browser_time", "tools", "journal", "gateway"];
  for (let revision = 1; revision <= count; revision++) {
    const source = sources[revision - 1] ?? "compute_time";
    const sample = { runId, turnId, claimEpoch, revision, source, observedThrough, complete: true,
      lines: source === "compute_time" ? [cpu(turnId, 5_000_000)] : [] };
    const result = source === "browser_time" || source === "compute_time"
      ? await usage.recordTimeSample(sample)
      : await usage.recordSource({ ...sample, unmatched: [] });
    assert.equal(result, "stored");
  }
  return usage.cut(runId, count);
}

export async function publishModelCost(store, runId, providerMicros, observedThrough = defaultObservation) {
  const usage = store.usageSnapshots;
  const { epoch: claimEpoch } = await store.runs.get(runId);
  const { turnId, sequence } = await usage.head(runId);
  const complete = providerMicros !== null;
  const lines = [{ sourceLineId: "fal", turnId, meter: "tools", model: null, provider: "fal", charged_by: "fal",
    unit: "call", attempt: 1, billable: true, on_model_key: true, quantity: "1", providerMicros,
    basis: complete ? "reported" : "unpriced" }];
  assert.equal(await usage.recordSource({ source: "journal", runId, turnId, claimEpoch, revision: sequence + 1,
    observedThrough, complete, lines, unmatched: [], ...(complete && { journalThrough: { model: { through: 1, rated: providerMicros } } }),
  }), "stored");
  return usage.cut(runId, sequence + 1);
}
