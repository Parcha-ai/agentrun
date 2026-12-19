import assert from "node:assert/strict";
import { test } from "node:test";
import { modelPortFor } from "@parcha/agentrun-kernel";
import { runCap } from "@parcha/agentrun-kernel/kernel/cap";
import { launchAllowancesOf } from "../dist/run-limits.js";
import { turnAdmission } from "../dist/runner/turn-limits.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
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
