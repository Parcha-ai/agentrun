import fixture from "./fixtures/tool-admission.json" with { type: "json" };
import { storeOn } from "./store-helpers.mjs";

export const { cases, context } = fixture;
export const request = (name) => cases[name].request.body;
export const response = (name) => cases[name].response.body;
export const call = request("equality");
export const read = async () => ({
  turnId: call.turn_id, usageSequence: 7, capRemainingMicros: null, guardRemainingMicros: 1_000_000_000,
  complete: true, stopped: false, validUntil: "2026-01-01T00:00:30Z",
});

export async function scenario(t, enabled = true, live = false) {
  const clock = { now: Date.parse(context.as_of) - 120_002 };
  const { store, file } = await storeOn(t, { clock });
  const body = { host_scope: call.host_scope, turn_id: call.turn_id, ...(enabled && live && { turn_rates: { "*": 1 } }), ...(enabled ? { features: { tool_admission_v1: true, ...(live ? { live_usage_v1: true, turn_budget_v1: true } : {}) } } : {}) };
  await store.runs.createInline({
    agent: { id: "agent", name: "Example", ref: "example:program:42" },
    revision: { id: "revision", version: "1", kind: "agentic", body: { instructions: "Render." }, skills: {} },
    run: { id: call.run_id }, launch: { body },
  });
  const claim = () => store.claim(call.run_id, "runner", { leaseMs: 60_000 });
  const reclaim = async () => {
    clock.now += 60_001;
    return (await claim()).epoch;
  };
  await claim();
  await reclaim();
  await reclaim();
  const restart = async () => (await storeOn(t, { file, clock, role: "runner" })).store.toolAdmissions;
  return { store, file, clock, journal: store.toolAdmissions, reclaim, restart };
}

export async function openToolSession(store, runId, epoch, runner) {
  const { BACKGROUND_CONTEXT: ctx } = await import("@earendil-works/chord/context");
  const { createRegistry, Harness } = await import("@earendil-works/pi-durable");
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const { journalSessions } = await import("../dist/runner/sessions.js");
  const { runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
  const claim = { runId, runner: runner ?? "runner", epoch };
  const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
  const sessions = journalSessions(harness, ctx, runner ? { claim, flush: () => store.flush() } : store);
  const paid = await runCap({ sessions, capUsd: () => 1, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  return { sessions, paid, harness, close: () => harness.close(ctx) };
}

export async function finishUsage(store, clock, epoch, costUsd) {
  const { liveUsageOverStore, usageJournalSample } = await import("../dist/run-usage.js");
  const { run_id: runId, turn_id: turnId } = call;
  await store.runs.update({ runId, runner: "runner", epoch }, { state: "ended", costUsd });
  const usage = store.usageSnapshots;
  const base = { runId, turnId, claimEpoch: (await store.runs.get(runId)).epoch, complete: true,
    observedThrough: new Date(clock.now).toISOString() };
  await usage.recordTimeSample({ ...base, source: "compute_time", revision: 1, lines: [] });
  await usage.recordTimeSample({ ...base, source: "browser_time", revision: 2, lines: [] });
  for (const source of ["tools", "gateway"]) {
    await usage.reportCoverage(source, { ...base, hostScope: call.host_scope, revision: 1, coveredIds: [], unmatched: [] });
  }
  await usage.recordSource(await usageJournalSample(store, runId, clock.now));
  return liveUsageOverStore(store, runId, clock.now, true);
}
