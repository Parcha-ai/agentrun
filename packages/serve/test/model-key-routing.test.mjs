import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPortFor } from "@parcha/agentrun-kernel";
import { runCap } from "@parcha/agentrun-kernel/kernel/cap";
import { absorbedProviders } from "../dist/absorbed.js";
import { launchAllowancesOf } from "../dist/run-limits.js";
import { turnAdmission } from "../dist/runner/turn-limits.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { withEnv } from "./support.mjs";
import { openToolSession } from "./tool-admission-support.mjs";
import { evidence } from "./turn-evidence.mjs";

const model = { id: "example", api: "anthropic-messages", chargedBy: "openai", outputCeiling: 1000,
  price: { input: 20, output: 20, cacheRead: 0, cacheWrite: 0 } };
const ask = { key: "first", label: "example", model: model.id, turn: 1, maxTurns: null,
  spentUsd: 0, inFlight: [], inputTokensMax: 1000, outputTokensAsked: 1000, outputTokensLeast: 1000 };

async function session(t, protectedTurn) {
  const { store } = await storeOn(t);
  const runId = "run-1";
  const launch = { maxCostUsd: 1, limits: { otherUsd: 0.13, timeUsd: 0.87, rates: { openai: 1, azure: 3 }, allowances: [] },
    ...(protectedTurn && { features: { turn_budget_v1: true }, turnRates: { "*": 1, "azure/tokens": 3 } }) };
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, max_cost_usd: 1,
    host_scope: { source: "example", kind: "session", id: "scope", version: "1" }, turn_id: "one",
    ...(protectedTurn && { features: launch.features, turn_rates: launch.turnRates }),
  } });
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  if (protectedTurn) {
    await evidence(store, runId, 4);
    await store.usageSnapshots.recordTimeSample({ runId, turnId: "one", source: "compute_time", claimEpoch: claim.epoch,
      revision: 5, observedThrough: "2100-01-01T00:00:00.000Z", complete: true, lines: [] });
  }
  const { sessions, close } = await openToolSession(store, runId, claim.epoch);
  t.after(close);
  const policy = { ...launchAllowancesOf(launch, new Set(), () => true), ...turnAdmission(launch, store, claim) };
  const cap = judged => runCap({ ...policy, sessions, capUsd: () => launch.maxCostUsd, modelOf: () => model, judged });
  const port = await modelPortFor(await sessions.open(ask.key), { ...policy, key: ask.key, beforeRequest: cap().before });
  return { cap, sessions, models: port.models };
}

for (const protectedTurn of [false, true]) for (const [servedHost, fits] of [
  [undefined, false], ["unmapped.example", false], ["api.openai.com", true], ["demo.openai.azure.com", false],
]) test(`lost model request on a $0.13 key, host ${servedHost}, protected ${protectedTurn}`, async t => {
  const { cap, sessions, models } = await session(t, protectedTurn);
  const ticket = await models.beforeRequest(ask);
  await models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null, servedHost }, ticket,
    { end: "lost", label: "gateway_timeout" });
  const records = await sessions.read(ask.key);
  const turn = records.find(r => r.kind === "runner.turn").data;
  assert.equal(turn.bookedUsd, 0.04);
  assert.equal(turn.rule, "lost:gateway_timeout");
  // Rebuild the cap from the persisted request and answer. The run still has room in every case.
  const next = await cap(request => {
    assert.equal(request.keySpentUsd, fits ? 0.04 : 0.12);
    assert.equal(request.spentUsd, servedHost === "demo.openai.azure.com" ? 0.12 : 0.04);
  }).before({ ...ask, key: "second" });
  if (fits) assert.equal(next.holdUsd, 0.04);
  else assert.match(next.refuse, /model requests/);
});

// The model port as serve opens it: its servedBy is the launch's (launchAllowancesOf), the one its cap is given too.
for (const absorbed of [true, false]) test(`a request admitted against a provider the server ${absorbed ? "absorbs" : "does not absorb"}, answered by an openai deployment: its live booking and its reservation`, async t => {
  withEnv(t, absorbed ? { AGENTRUN_ABSORBED_PROVIDERS: "sponsored" } : {}, ["AGENTRUN_ABSORBED_PROVIDERS"]);
  const limits = { otherUsd: 10, timeUsd: 0, rates: { openai: 2, sponsored: 1 }, allowances: [] };
  const policy = launchAllowancesOf({ limits });
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Start." }, title: "First", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner", { leaseMs: 60_000 });
  const { sessions, close } = await openToolSession(store, "run-1", claim.epoch);
  t.after(close);
  const names = absorbedProviders(process.env);
  const cap = runCap({ ...policy, sessions, capUsd: () => 10, modelOf: () => ({ ...model, chargedBy: "sponsored" }), absorbs: by => names.has(by) });
  const settled = [];
  const booking = await modelPortFor(await sessions.open(ask.key), { ...policy, key: ask.key, beforeRequest: async request => ({
    ...await cap.before(request), reservation: { id: "r1", settle: async (usd, by) => void settled.push([usd, by]) },
  }) });
  const ticket = await booking.models.beforeRequest(ask);
  await booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 3, servedHost: "api.openai.com" }, ticket);
  assert.equal(booking.spentUsd(), 3, "what the request cost");
  assert.equal(booking.capSpentUsd(), absorbed ? 3 : 6, absorbed ? "at the admitted provider's rate" : "at openai's rate");
  assert.deepEqual(settled, [[3, absorbed ? "sponsored" : "openai"]]);
});
