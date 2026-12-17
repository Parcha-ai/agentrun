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
  const body = { host_scope: call.host_scope, turn_id: call.turn_id, ...(enabled ? { features: { tool_admission_v1: true, ...(live ? { live_usage_v1: true, turn_budget_v1: true } : {}) } } : {}) };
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
