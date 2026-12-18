import assert from "node:assert/strict";
import { test } from "node:test";
import { serve } from "./support.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { evidence } from "./turn-evidence.mjs";

const scope = { source: "example", kind: "session", id: "scope-42", version: "1" };
const id = "run-1";
const path = "/runs/" + id;
const body = { expected_turn_id: "one", max_cost_micros: 8_000_000 };
const key = { "idempotency-key": "raise" };

async function setup(t) {
  const { api, store } = await serve(t, { runner: false });
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, max_cost_usd: 5,
    host_scope: scope, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  const first = await evidence(store, id, 19);
  const send = (input = body, headers = key) => api("PATCH", path, input, headers);
  return { api, store, claim, first, send };
}

test("only sampled computer time covers a booked meter stretch", async t => {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { store, claim } = await setup(t);
  const read = () => store.runs.turnBudget(claim);
  const { compute } = await read();
  assert.deepEqual([compute.turn, compute.run], [5000000, 5000000]);
  const paid = runnerLedger(store, claim, 10, undefined, undefined, read).over();
  const book = async (id, from, to) => {
    await paid.admit({ id, name: "time", holdUsd: 2, basis: "actual", owed: true, tag: "vcpu", ref: `compute:example:one:vcpu@${from}-${to}` });
    await paid.settle(id, 2);
  };
  await book("a", compute.through - 1000, compute.through);
  await paid.admit({ id: "fits", name: "job", holdUsd: 5, basis: "quote" });
  await paid.settle("fits", 0);
  await book("b", compute.through, compute.through + 1000);
  await assert.rejects(paid.admit({ id: "over", name: "job", holdUsd: 4, basis: "quote" }), e => e.figures?.spentUsd === 7);
});

test("a raise keeps spend, changes the head once and replays across concurrent requests", async (t) => {
  const { api, store, claim, first, send } = await setup(t);
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(a.body, b.body);
  assert.deepEqual(a.body.turn_budget, { turn_id: "one", baseline_sequence: 0, usage_sequence: 20,
    turn_spent_micros: 5_000_000, guard_remaining_micros: 995_000_000, cap_remaining_micros: 3_000_000 });
  assert.equal((await store.commands(id, 0)).length, 1);
  assert.deepEqual(await store.usageSnapshots.cut(id, 20), { ...first, sequence: 20 });
  assert.equal((await send({ ...body, max_cost_micros: 9_000_000 })).status, 409);
  assert.equal((await api("POST", path + "/messages", { content: "Next", expected_turn_id: "one",
    expect_mode: "follow_up", follow_up_after: "3.42" }, key)).status, 409);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 20);
  assert.equal((await store.runs.turnBudget(claim)).spentUsd, 5);
});

test("stale, missing and over-guard raises cannot change the head", async (t) => {
  const { store, send } = await setup(t);
  assert.equal((await send({ ...body, expected_turn_id: "zero" })).status, 409);
  assert.equal((await send({ ...body, max_cost_micros: 1_000_000_001 })).status, 422);
  assert.equal((await send({ ...body, max_cost_usd: 8 })).status, 422);
  assert.equal((await send({ max_cost_usd: 8 })).status, 422);
  assert.equal((await send(body, {})).status, 400);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 19);
  assert.deepEqual(await store.commands(id, 0), []);
});

test("a committed balance stop survives a raise and a queued resume", async (t) => {
  const { store, send, claim } = await setup(t);
  const read = () => store.runs.turnBudget(claim);
  const data = { pause_id: "stop", turn_id: "one" };
  assert.equal((await read()).spentUsd, 5);
  const pause = await store.command(id, { kind: "balance_pause", body: data });
  await assert.rejects(read());
  assert.equal((await send()).status, 200);
  await store.take(claim, pause.id);
  await assert.rejects(read());
  const resume = await store.command(id, { kind: "balance_resume", body: data });
  await assert.rejects(read());
  await store.take(claim, resume.id);
  assert.equal((await read()).spentUsd, 5);
});

import { storeOn } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";
import { readTurnLimits } from "../dist/store/turn-limits.js";

test("pre-send room follows applied raises, independent stops and unmatched holds", async (t) => {
  const { store, file } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Start." }, title: "First", place: { mode: "runner" }, max_cost_usd: 5,
    host_scope: scope, turn_id: "one", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  const cut = await evidence(store, id, 19);
  const tx = await raw(file);
  t.after(() => tx.close());
  const read = () => readTurnLimits(tx, id);
  assert.deepEqual(await read(), { turnId: "one", usageSequence: 19, capRemainingMicros: 0,
    guardRemainingMicros: 995_000_000, complete: true, validUntil: cut.validUntil, stopped: false });
  const raise = await store.command(id, { kind: "raise", body: { capUsd: 8 } }, {
    turnRaise: { expectedTurnId: "one", epoch: claim.epoch, state: "running",
      key: { scope: "turn." + id, key: "raise", lifetimeMs: null, fingerprint: "a" },
      acknowledge: () => ({ status: 200, body: {} }) },
  });
  assert.equal((await read()).capRemainingMicros, 0);
  await store.take(claim, raise.id);
  assert.equal((await read()).capRemainingMicros, 3_000_000);
  await store.usageSnapshots.recordSource({ source: "tools", runId: id, revision: 21, claimEpoch: claim.epoch,
    turnId: "one", lines: [], complete: true, observedThrough: cut.observedThrough,
    unmatched: [{ turnId: "one", callId: "hold", meter: "tool", provider: "example", reservedProviderMicros: 150_000 }] });
  assert.equal((await read()).capRemainingMicros, 2_850_000);
  assert.equal((await read()).guardRemainingMicros, 994_850_000);
  await store.command(id, { kind: "balance_pause", body: { pause_id: "p", turn_id: "one" } });
  assert.equal((await read()).stopped, true);
});
