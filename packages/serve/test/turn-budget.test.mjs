import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createIdempotency } from "../dist/idempotency.js";
import { agentWithRevision, queued, storeOn } from "./store-helpers.mjs";
import { message } from "../dist/runs-over-store.js";
import { serve } from "./support.mjs";
import { turnBudget } from "../dist/turn-budget.js";

const keys = () => createIdempotency({
  idempotency: new Map(),
  fingerprintOf: (value) => createHash("sha256").update(value).digest("hex"),
});
const id = "run-1";
const request = { headers: { "idempotency-key": "next" } };
const input = { content: "Continue.", expect_mode: "follow_up", follow_up_after: "2.123", expected_turn_id: "one" };

test("protected commands replay before checking the current turn, beyond the ordinary message window", async (t) => {
  const { store, clock, file } = await storeOn(t);
  await queued(store);
  const answer = { status: 202, body: { message_id: "m", turn_budget: { turn_id: "two", usage_sequence: 24 } } };
  const key = keys();
  await key.keyedMessage(store, request, id, input, true, async (slot) => {
    await store.command(id, { kind: "steer", body: { text: input.content } }, { receipt: { ...slot, answer } });
    return answer;
  }, "message");
  clock.now += 90 * 86_400_000;
  await store.close();
  const next = await storeOn(t, { file, clock });
  const retry = (action, body = input) => keys().keyedMessage(next.store, request, id, body, true,
    () => assert.fail("a replay cannot touch the current turn"), action);
  assert.deepEqual(await retry("message"), { ...answer, headers: { "idempotent-replayed": "true" } });
  for (const action of ["resume", "raise"]) await assert.rejects(retry(action), { code: "idempotency_mismatch" });
  await assert.rejects(retry("message", { ...input, content: "Changed" }), { code: "idempotency_mismatch" });
  assert.equal((await next.store.commands(id, 0)).length, 1);
});


const scope = { source: "example", kind: "session", id: "scope-42", version: "1" };
const command = { kind: "steer", body: { message_id: "m", text: "Go on." } };
const receipt = {
  scope: "turn.run-1", key: "k", lifetimeMs: null, fingerprint: "test",
  answer: { status: 202, body: { message_id: "m", mode: "follow_up" } },
};

async function launch(store) {
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, {
    body: {
      input: { content: "Start." }, title: "First", place: { mode: "runner" },
      host_scope: scope, turn_id: "one", max_cost_usd: 8, features: { turn_budget_v1: true },
    },
  });
  return store.claim(id, "runner", { leaseMs: 30_000 });
}

async function finish(store) {
  const claim = await launch(store);
  await store.runs.update(claim, { state: "ended", summary: "First answer." });
  const { epoch, endedAt } = await store.runs.get(id);
  return { epoch, endedAt };
}

test("protected reopen requires a matching logical turn even with a matching completed turn", async (t) => {
  const { store } = await storeOn(t);
  const end = await finish(store);
  const before = await store.runs.get(id);
  await assert.rejects(store.runs.reopen(id, command, { ...end, receipt, turn: { expectedTurnId: "old", acknowledge: () => assert.fail() } }), (error) => error.constructor.name === "TurnConflict");
  assert.deepEqual(await store.runs.get(id), before);
  assert.deepEqual(await store.commands(id, 0), []);
  assert.equal(await store.mutationReceipt(receipt), undefined);
});

test("an ordinary message cannot reopen protected work", async (t) => {
  const { store } = await storeOn(t);
  await finish(store);
  await assert.rejects(message(store, { id, agentId: "agent-1", kind: "agentic", terminal: true,
    terminalKind: "completed" }, "Again."), { status: 409 });
  assert.equal((await store.runs.get(id)).state, "ended");
  assert.deepEqual(await store.commands(id, 0), []);
});

test("a missing end cut is retryable and leaves no command, receipt or state change", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const end = await finish(store);
  const path = "/runs/" + id + "/messages";
  const body = { ...input, follow_up_after: end.epoch + "." + end.endedAt };
  const before = await store.runs.get(id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await api("POST", path, body, request.headers);
    assert.equal(response.status, 503, JSON.stringify(response.body));
    assert.equal(response.body.error.retryable, true);
  }
  assert.deepEqual(await store.runs.get(id), before);
  assert.deepEqual(await store.commands(id, 0), []);
});

test("a message already waiting when a person stops keeps the same logical turn through a reclaim", async (t) => {
  const { store, clock } = await storeOn(t);
  const claim = await launch(store);
  const first = await store.usageSnapshots.head(id);
  const waiting = await store.command(id, command);
  await store.runs.update(claim, { state: "stopped", outcome: "stopped" });
  assert.equal((await store.runs.get(id)).state, "running");
  const next = await store.claim(id, "next", { leaseMs: 5000 });
  assert.equal((await store.commands(id, 0))[0].takenAt, null);
  await store.take(next, waiting.id);
  clock.now += 6000;
  const reclaimed = await store.claim(id, "third", { leaseMs: 5000 });
  assert.ok(reclaimed.epoch > next.epoch);
  const after = await store.usageSnapshots.head(id);
  assert.equal(after.turnId, first.turnId);
  assert.equal(after.baselineSequence, 0);
});


const cut = {
  runId: id, hostScope: scope, turnId: "two", sequence: 25, baselineSequence: 23, complete: true,
  lines: [
    { turnId: "one", providerMicros: 2_500_000, billable: true, charged_by: "a" },
    { turnId: "two", providerMicros: 125_000, billable: true, charged_by: "a", on_model_key: true },
    { turnId: "two", providerMicros: 600_000, billable: false },
    { turnId: "two", providerMicros: null, billable: false, absorbed: "create_race" },
  ],
  unmatched: [
    { turnId: "one", reservedProviderMicros: 5_000, charged_by: "a" },
    { turnId: "two", reservedProviderMicros: 10_000, charged_by: "b" },
  ],
};

test("the run cap counts prior turns and pending bounds once, while the guard counts this turn only", () => {
  const limits = { rates: { a: 2, b: 3 } };
  const expected = {
    turn_id: "two", baseline_sequence: 23, usage_sequence: 25, turn_spent_micros: 250_000,
    guard_remaining_micros: 999_720_000, cap_remaining_micros: 2_710_000,
  };
  assert.deepEqual(turnBudget(cut, 8, limits), { host_scope: scope, turn_budget: expected });
  const corrected = { ...cut, lines: [{ ...cut.lines[0], providerMicros: 2_600_000 }, ...cut.lines.slice(1)] };
  assert.deepEqual(turnBudget(corrected, 8, limits).turn_budget, { ...expected, cap_remaining_micros: 2_510_000 });
  assert.deepEqual(turnBudget(cut, undefined, limits).turn_budget, { ...expected, cap_remaining_micros: null });
  assert.deepEqual(turnBudget({ ...cut, complete: false }, 8, limits).turn_budget, {
    ...expected, guard_remaining_micros: 0, cap_remaining_micros: 0,
  });
  assert.throws(() => turnBudget({ ...cut, unmatched: [{ turnId: "two", reservedProviderMicros: null }] }, 8, limits));
});

test("exact decimal rates do not cost an extra micro at equality", () => {
  const lines = [{ turnId: "two", providerMicros: 100, billable: true, charged_by: "a" }];
  const result = turnBudget({ ...cut, lines, unmatched: [] }, 1, { rates: { a: 1.1 } }).turn_budget;
  assert.equal(result.cap_remaining_micros, 999_890);
  assert.equal(result.guard_remaining_micros, 999_999_890);
});

test("a legacy launch rejects turn fields before resolve_only can fence a key", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, {
    body: { input: { content: "Start." }, title: "First", place: { mode: "runner" } },
  });
  const path = "/runs/" + id + "/messages";
  for (const body of [{ ...input, resolve_only: true }, input]) {
    const result = await api("POST", path, body, request.headers);
    assert.equal(result.status, 422, JSON.stringify(result.body));
  }
  assert.deepEqual(await store.commands(id, 0), []);
});

import { cpu, evidence } from "./turn-evidence.mjs";

test("a certified follow-up advances one baseline and replays after new usage", async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const end = await finish(store);
  const usage = store.usageSnapshots;
  const first = await evidence(store, id, 23);
  const path = "/runs/" + id;
  const read = async () => (await api("GET", path)).body;
  const body = { ...input, follow_up_after: end.epoch + "." + end.endedAt };
  const send = (data = body, headers = request.headers) => api("POST", path + "/messages", data, headers);
  assert.equal((await read()).turn_budget?.turn_id, "one");
  const [a, b] = await Promise.all([send(), send()]);
  assert.equal(a.status, 202, JSON.stringify(a.body));
  assert.deepEqual(a.body, b.body);
  const turnId = a.body.turn_budget.turn_id;
  assert.notEqual(turnId, "one");
  assert.deepEqual(a.body.turn_budget, { turn_id: turnId, baseline_sequence: 23, usage_sequence: 24,
    turn_spent_micros: 0, guard_remaining_micros: 1_000_000_000, cap_remaining_micros: 3_000_000 });
  assert.deepEqual(a.body.host_scope, scope);
  assert.deepEqual((await read()).turn_budget, a.body.turn_budget);
  assert.deepEqual(await usage.cut(id, 23), first);
  assert.equal((await store.runs.launch(id)).body.turn_id, "one");
  const { epoch } = await store.runs.get(id);
  assert.equal(await usage.recordTimeSample({ runId: id, turnId, source: "compute_time", claimEpoch: epoch,
    revision: 25, complete: true, observedThrough: first.observedThrough,
    lines: [cpu("one", 5_000_000), cpu(turnId, 250_000)] }), "stored");
  assert.equal((await read()).turn_budget.turn_spent_micros, 250_000);
  assert.deepEqual((await send()).body, a.body);
  assert.equal((await send({ ...body, content: "Other." })).status, 409);
  assert.equal((await send(body, { "idempotency-key": "late" })).status, 409);
  assert.equal((await store.commands(id, 0)).length, 1);
});

test("a fault in the receipt rolls back the cut, command and reopen", async (t) => {
  const { store } = await storeOn(t);
  const end = await finish(store);
  await evidence(store, id, 23);
  const before = await store.usageSnapshots.head(id);
  await assert.rejects(store.runs.reopen(id, command, { ...end, receipt, turn: {
    expectedTurnId: "one", acknowledge() { throw new Error("receipt fault"); },
  } }), /receipt fault/);
  assert.deepEqual(await store.usageSnapshots.head(id), before);
  assert.equal((await store.runs.get(id)).state, "ended");
  assert.deepEqual(await store.commands(id, 0), []);
  assert.equal(await store.mutationReceipt(receipt), undefined);
});

test("two store connections cannot consume the same end cut twice", async (t) => {
  const { store, file, clock } = await storeOn(t);
  const end = await finish(store);
  await evidence(store, id, 23);
  const other = (await storeOn(t, { file, clock, role: "runner" })).store;
  const reopen = (connection, key) => connection.runs.reopen(id, command, {
    ...end, receipt: { ...receipt, key },
    turn: { expectedTurnId: "one", acknowledge: (cut) => ({ status: 202, body: turnBudget(cut, 8) }) },
  });
  const results = await Promise.allSettled([reopen(store, "a"), reopen(other, "b")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.find(r => r.status === "rejected").reason.constructor.name, "TurnConflict");
  const records = await Promise.all(["a", "b"].map(key => store.mutationReceipt({ ...receipt, key })));
  assert.equal(records.filter(Boolean).length, 1);
  const head = await store.usageSnapshots.head(id);
  assert.equal(head.sequence, 24);
  assert.equal(records.find(Boolean).answer.body.turn_budget.turn_id, head.turnId);
  assert.equal((await store.commands(id, 0)).length, 1);
});

test("a scoped read retries if usage advances between reading its head and returning its budget", async t => {
  const { openStore } = await import("../dist/store/index.js");
  let server;
  const { api, store } = await serve(t, { runner: false,
    openStore: async options => (server = await openStore(options)),
  });
  const { epoch } = await finish(store);
  const usage = store.usageSnapshots;
  const first = await evidence(store, id, 5);
  const cut = server.usageSnapshots.cut;
  const pin = t.mock.method(server.usageSnapshots, "cut", async (...args) => {
    const pinned = await cut(...args);
    assert.equal(await usage.recordTimeSample({ runId: id, turnId: "one", source: "compute_time",
      claimEpoch: epoch, revision: 6, complete: true, observedThrough: first.observedThrough,
      lines: [cpu("one", 6_000_000)] }), "stored");
    return pinned;
  });
  const result = await api("GET", "/runs/" + id);
  assert.equal(pin.mock.callCount(), 1);
  pin.mock.restore();
  assert.equal(result.status, 503);
  assert.equal(result.body.error.retryable, true);
  assert.equal(result.body.turn_budget, undefined);
  const retry = await api("GET", "/runs/" + id);
  assert.equal(retry.status, 200);
  assert.equal(retry.body.turn_budget.usage_sequence, 6);
  assert.equal(retry.body.turn_budget.turn_spent_micros, 6_000_000);
});
