// A run held to a turn budget with no cap of its own stops at its turn's guard ($1,000): a pause no raise lifts, apart
// from a capped run's raise. A logical turn is the usage head's turn: only a certified follow-up over a complete end cut
// starts the next one, with a fresh guard, while an explicit cap counts every turn. No real key, no network: a follow-up
// brings a dummy key of the run's own, as a run held to a turn budget must.
import assert from "node:assert/strict";
import { test } from "node:test";
import { serve, withEnv } from "./support.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { cpu, evidence } from "./turn-evidence.mjs";

const { MODEL_PROVIDER } = await import("../dist/model.js");

const scope = { source: "example", kind: "session", id: "scope-42", version: "1" };
const id = "run-1";
const key = { "idempotency-key": "raise" };

async function protectedRun(t, capUsd) {
  const { api, store } = await serve(t, { runner: false });
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, ...(capUsd !== undefined ? { max_cost_usd: capUsd } : {}),
    host_scope: scope, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  await evidence(store, id, 19);
  return { api, store, claim };
}

test("a run with no cap held to its turn's guard has no raise: 422, nothing written", async (t) => {
  const { api, store } = await protectedRun(t, undefined);
  const before = await store.usageSnapshots.head(id);
  const refused = await api("PATCH", "/runs/" + id, { expected_turn_id: "one", max_cost_micros: 8_000_000 }, key);
  assert.equal(refused.status, 422, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body.error), /max_cost_micros/);
  assert.match(refused.body.error.fields?.[0]?.message ?? refused.body.error.message, /no explicit cap to raise/);
  assert.deepEqual(await store.usageSnapshots.head(id), before);
  assert.deepEqual(await store.commands(id, 0), []);
});

test("a capped protected run's raise is taken on the same turn: the guard and the cap stay apart", async (t) => {
  const { api } = await protectedRun(t, 5);
  const raised = await api("PATCH", "/runs/" + id, { expected_turn_id: "one", max_cost_micros: 8_000_000 }, key);
  assert.equal(raised.status, 200, JSON.stringify(raised.body));
  assert.equal(raised.body.turn_budget.turn_id, "one");
  assert.equal(raised.body.turn_budget.guard_remaining_micros, 995_000_000);
  assert.equal(raised.body.turn_budget.cap_remaining_micros, 3_000_000);
});

test("a balance stop and its resume keep the turn and its spend", async (t) => {
  const { store, claim } = await protectedRun(t, undefined);
  const data = { pause_id: "stop", turn_id: "one" };
  const pause = await store.command(id, { kind: "balance_pause", body: data });
  await store.take(claim, pause.id);
  const resume = await store.command(id, { kind: "balance_resume", body: data });
  await store.take(claim, resume.id);
  const head = await store.usageSnapshots.head(id);
  assert.equal(head.turnId, "one");
  assert.equal((await store.runs.turnBudget(claim)).spentUsd, 5);
});

test("a late correction to an earlier turn's line counts once against the cap and never against the next turn's guard", async (t) => {
  // A server with a model gateway; the run's gateway model is one its follow-up's own key spends.
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9", AGENT_MODEL_API_KEY: `not-a-secret-${"server-key"}` });
  const { api, store } = await serve(t, { runner: false });
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, max_cost_usd: 8, model: { provider: MODEL_PROVIDER, modelId: "claude-sonnet-5-5" },
    host_scope: scope, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  const claim = await store.claim(id, "runner", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "ended", summary: "First answer." });
  const { epoch, endedAt } = await store.runs.get(id);
  // Turn one spent $5 of compute; its end cut is complete.
  const first = await evidence(store, id, 23);
  const follow = { content: "Continue.", expect_mode: "follow_up", follow_up_after: `${epoch}.${endedAt}`, expected_turn_id: "one", model_key: `not-a-secret-${"next-turn-key"}` };
  const next = await api("POST", `/runs/${id}/messages`, follow, { "idempotency-key": "next" });
  assert.equal(next.status, 202, JSON.stringify(next.body));
  const turnId = next.body.turn_budget.turn_id;
  assert.notEqual(turnId, "one");
  assert.equal(next.body.turn_budget.guard_remaining_micros, 1_000_000_000, "a fresh guard");
  assert.equal(next.body.turn_budget.cap_remaining_micros, 3_000_000, "the cap counts turn one's $5");
  // Turn one's compute is corrected to $6 after turn two began, beside turn two's own $0.25.
  const { epoch: claimEpoch } = await store.runs.get(id);
  assert.equal(await store.usageSnapshots.recordTimeSample({ runId: id, turnId, source: "compute_time", claimEpoch,
    revision: 25, complete: true, observedThrough: first.observedThrough,
    lines: [cpu("one", 6_000_000), cpu(turnId, 250_000)] }), "stored");
  const read = (await api("GET", `/runs/${id}`)).body.turn_budget;
  assert.equal(read.turn_id, turnId);
  assert.equal(read.turn_spent_micros, 250_000, "the correction is turn one's, not this turn's");
  assert.equal(read.guard_remaining_micros, 1_000_000_000 - 250_000);
  // The cap counts the corrected line once: $8 − $6 − $0.25, never $8 − $0.25 (dropped) nor $8 − $11.25 (twice).
  assert.equal(read.cap_remaining_micros, 8_000_000 - 6_000_000 - 250_000);
});

for (const cap of [0.3, 0.5]) test("a lost routed answer keeps the full reservation without reporting zero spend, cap " + cap, async t => {
  const { api, store, claim } = await protectedRun(t, cap);
  const sample = { runId: id, turnId: "one", claimEpoch: claim.epoch, observedThrough: "2100-01-01T00:00:00.000Z" };
  await store.usageSnapshots.recordTimeSample({ ...sample, revision: 20, source: "compute_time", complete: true, lines: [] });
  const lost = { sourceLineId: "routed", turnId: "one", meter: "tokens", provider: "openai", providerMicros: null,
    model: "example", attempt: 1, billable: true, unit: "request", quantity: "1", basis: "unpriced" };
  assert.equal(await store.usageSnapshots.recordSource({ ...sample, revision: 21, source: "journal", complete: false,
    lines: [lost], unmatched: [], admissionJournal: { lines: [], reserved: 300000, overlap: { routed: 300000 } } }), "stored");
  const { protectedLedger } = await import("../dist/runner/runner-ledger.js");
  const ledger = protectedLedger(store, claim, { turnRates: { "*": 1 }, maxCostUsd: cap });
  await assert.rejects(ledger.over().admit({ id: "over", name: "tool", basis: "estimate", holdUsd: 0.21 }), { name: "UsageCutUnavailable" });
  const { body } = await api("GET", "/runs/" + id);
  assert.doesNotMatch(JSON.stringify(body), /spend_cap_reached|suggested_cap_usd|raise the cap/i);
  assert.equal(body.turn_budget.turn_spent_micros, null);
  assert.equal(body.turn_budget.cap_remaining_micros, cap === 0.3 ? 0 : 200000);
  assert.equal(body.turn_budget.guard_remaining_micros, 999700000);
});
