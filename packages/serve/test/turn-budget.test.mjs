import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { endedBuilds } from "../dist/ended-builds.js";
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

async function launch(store, features = {}, extra = {}) {
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, {
    body: {
      input: { content: "Start." }, title: "First", place: { mode: "runner" },
      host_scope: scope, turn_id: "one", max_cost_usd: 8, turn_rates: { "*": 1 }, features: { turn_budget_v1: true, ...features }, ...extra,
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

for (const [who, end, status] of [
  ["its model login stopped", { state: "stopped", outcome: "stopped", summary: "model_login_plan_limit: a limit of the plan is reached." }, 202],
  ["a person stopped", { state: "stopped", outcome: "stopped", summary: "Stopped" }, 409],
  ["that failed", { state: "failed", outcome: null, summary: "model_login_forbidden: refused." }, 409],
]) test(`a certified follow-up on a turn ${who} answers ${status}`, async (t) => {
  const { api, store } = await serve(t, { runner: false });
  const claim = await launch(store, {}, { model_access: { kind: "host_login", provider: "claude", connection_id: "conn", generation: 1 } });
  const journal = store.journal(claim);
  const user = { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: "Start.", timestamp: Date.now() }] };
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: user }], BACKGROUND_CONTEXT);
  await store.runs.update(claim, end);
  const { epoch, endedAt } = await store.runs.get(id);
  await evidence(store, id, 23);
  const view = (await api("GET", "/runs/" + id)).body;
  const named = who.startsWith("its model login");
  assert.equal(view.completed_turn, named ? epoch + "." + endedAt : undefined);
  assert.equal(view.pending?.reason, named ? "model_login_plan_limit" : undefined);
  const sent = await api("POST", "/runs/" + id + "/messages", { ...input, follow_up_after: epoch + "." + endedAt }, request.headers);
  assert.equal(sent.status, status, JSON.stringify(sent.body));
  if (status !== 202) return;
  assert.notEqual(sent.body.turn_budget.turn_id, "one");
  assert.equal(sent.body.turn_budget.baseline_sequence, 23);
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

const fal = {
  sourceLineId: "fal", turnId: "one", meter: "tools", model: null, provider: "fal", charged_by: "fal",
  unit: "call", basis: "unpriced", attempt: 1, billable: true, on_model_key: true, quantity: "1", providerMicros: null,
};

async function journal(store, line, revision) {
  const { epoch } = await store.runs.get(id);
  assert.equal(await store.usageSnapshots.recordSource({
    runId: id, turnId: "one", claimEpoch: epoch, source: "journal", revision,
    observedThrough: "2100-01-01T00:00:00.000Z", complete: line.providerMicros !== null, lines: [line], unmatched: [],
  }), "stored");
}

for (const prior of [false, true]) test(`an ended run with an unknown fal cost on its model key stays readable (${prior ? "earlier sample" : "first sample"})`, async t => {
  const { api, store } = await serve(t, { runner: false });
  await finish(store);
  if (prior) await evidence(store, id, 5);
  const sequence = prior ? 6 : 1;
  await journal(store, fal, sequence);
  const before = await store.usageSnapshots.cut(id, sequence);
  assert.equal(before.complete, false);
  const answer = await api("GET", "/runs/" + id);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.host_scope, scope);
  assert.equal(answer.body.poll_after_ms, 0);
  assert.equal(answer.body.turn_budget, undefined);
  assert.deepEqual(answer.body.turn_budget_unavailable, { reason: "fal_cost_unknown", turn_id: "one", usage_sequence: sequence });
  assert.deepEqual(await store.usageSnapshots.cut(id, sequence), before);
  const delegated = await api("GET", "/runs/" + id, undefined, { "agentrun-caller": "reader" });
  assert.equal(delegated.status, 200);
  assert.equal(delegated.body.host_scope, undefined);
  assert.equal(delegated.body.turn_budget_unavailable, undefined);
});

test("an unknown fal cost prevents a follow-up until the journal measures it, then counts exactly once", async t => {
  const { api, store } = await serve(t, { runner: false });
  const end = await finish(store);
  await evidence(store, id, 5);
  await journal(store, fal, 6);
  const before = await store.runs.get(id);
  const body = { ...input, follow_up_after: end.epoch + "." + end.endedAt };
  const send = () => api("POST", "/runs/" + id + "/messages", body, request.headers);
  const refusal = await send();
  assert.equal(refusal.status, 409, JSON.stringify(refusal.body));
  assert.equal(refusal.body.error.code, "not_continuable");
  assert.equal(refusal.body.error.details.reason, "fal_cost_unknown");
  assert.equal(refusal.body.error.retryable, false);
  assert.match(refusal.body.error.message, /start a new run/i);
  assert.deepEqual(await store.runs.get(id), before);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 6);
  assert.deepEqual(await store.commands(id, 0), []);
  await journal(store, { ...fal, providerMicros: 420_000, basis: "reported" }, 7);
  const read = await api("GET", "/runs/" + id);
  assert.equal(read.body.turn_budget_unavailable, undefined);
  assert.equal(read.body.turn_budget.turn_spent_micros, 5_420_000);
  const accepted = await send();
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal(accepted.body.turn_budget.cap_remaining_micros, 2_580_000);
  assert.deepEqual((await send()).body, accepted.body);
  assert.equal((await store.commands(id, 0)).length, 1);
});

test("an unknown fal cost leaves a live read on its usual retry path", async t => {
  const { api, store } = await serve(t, { runner: false });
  await launch(store);
  await journal(store, fal, 1);
  const answer = await api("GET", "/runs/" + id);
  assert.equal(answer.status, 503);
  assert.equal(answer.body.turn_budget_unavailable, undefined);
});

test("the host's read of a run that ended a while ago takes a place to be built in, and waits for none when asked not to", async t => {
  const { api, store } = await serve(t, { runner: false });
  await finish(store);
  await evidence(store, id, 5);
  const { places } = endedBuilds;
  t.after(() => { endedBuilds.places = places; t.mock.timers.reset(); });
  endedBuilds.places = 0;
  const read = () => api("GET", "/runs/" + id, undefined, { prefer: "wait=0" });
  assert.equal((await read()).status, 200, "it ended just now");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 11 * 60_000 });
  const refused = await read();
  assert.deepEqual([refused.status, refused.body.error?.details], [503, { reason: "reads_full" }]);
  endedBuilds.places = places;
  const answer = await read();
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.ok(answer.body.turn_budget);
});

for (const fields of [{ on_model_key: undefined }, { charged_by: "other", provider: "other" }, { meter: "tokens" }]) {
  test(`an unrelated unknown cost keeps its retryable response (${Object.keys(fields)[0]})`, async t => {
    const { api, store } = await serve(t, { runner: false });
    const end = await finish(store);
    await journal(store, { ...fal, ...fields }, 1);
    const read = await api("GET", "/runs/" + id);
    assert.equal(read.status, 503);
    const body = { ...input, follow_up_after: end.epoch + "." + end.endedAt };
    const response = await api("POST", "/runs/" + id + "/messages", body, request.headers);
    assert.equal(response.status, 503);
    assert.equal(response.body.error.retryable, true);
  });
}

test("a measurement racing the unavailable budget response requires a fresh read", async t => {
  const { openStore } = await import("../dist/store/index.js");
  let server;
  const { api, store } = await serve(t, { runner: false,
    openStore: async options => (server = await openStore(options)),
  });
  await finish(store);
  await journal(store, fal, 1);
  const cut = server.usageSnapshots.cut;
  const pin = t.mock.method(server.usageSnapshots, "cut", async (...args) => {
    const prior = await cut(...args);
    await journal(store, { ...fal, providerMicros: 0, basis: "reported" }, 2);
    return prior;
  });
  const path = "/runs/" + id;
  const raced = await api("GET", path);
  pin.mock.restore();
  assert.equal(raced.status, 503);
  const known = await api("GET", path);
  assert.equal(known.body.turn_budget_unavailable, undefined);
  assert.equal(known.body.turn_budget.turn_spent_micros, 0);
});

test("only a matching fal receipt measures an unresolved call, once", async t => {
  const { usageJournalSample } = await import("../dist/run-usage.js");
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const { store } = await storeOn(t);
  const claim = await launch(store);
  const log = store.journal(claim);
  const paid = await log.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await log.mintId(), conversationId, kind, data } });
  const charge = (key, usd) => entry(paid, "runner.charge", { turn: 1, key, usd });
  await commitWrites(log, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: paid } },
    await entry(1, "agentrun.session.key", { key: "paid-tools", conversation: paid }),
    await entry(paid, "runner.request", { turn: 1, heldUsd: 1, model: "paid:fal", paid: true, charged_by: "fal", tool: "fal", on_model_key: true }),
    await entry(paid, "runner.turn", { turn: 1, usd: null, awaitingCharge: { key: "receipt" } }),
    await charge("wrong", 0.99),
  ], BACKGROUND_CONTEXT);
  const sample = async () => {
    const observation = await usageJournalSample(store, id);
    assert.equal(await store.usageSnapshots.recordSource(observation), "stored");
    return store.usageSnapshots.cut(id, observation.revision);
  };
  const unknown = await sample();
  assert.equal(unknown.lines[0].providerMicros, null);
  assert.equal(unknown.complete, false);
  assert.equal(unknown.falCostUnknown, true);
  await commitWrites(log, [await charge("receipt", 0.42), await charge("receipt", 0.84)], BACKGROUND_CONTEXT);
  const known = await sample();
  assert.equal(known.falCostUnknown, undefined);
  assert.deepEqual(known.lines.map(line => line.providerMicros), [420_000]);
});

test("a different missing measurement does not retain the old fal reason", async t => {
  const { api, store } = await serve(t, { runner: false });
  const end = await finish(store);
  await journal(store, fal, 1);
  await journal(store, { ...fal, provider: "other", charged_by: "other" }, 2);
  const cut = await store.usageSnapshots.cut(id, 2);
  assert.equal(cut.complete, false);
  assert.equal(cut.falCostUnknown, undefined);
  const body = { ...input, follow_up_after: end.epoch + "." + end.endedAt };
  const response = await api("POST", "/runs/" + id + "/messages", body, request.headers);
  assert.equal(response.status, 503);
  assert.equal(response.body.error.retryable, true);
});

test("repeating the same missing fal measurement at the end keeps the sequence stable", async t => {
  const { store } = await storeOn(t);
  const claim = await launch(store, { live_usage_v1: true });
  await store.runs.update(claim, { state: "ended", summary: "Answer." });
  await journal(store, fal, 1);
  const result = await store.usageSnapshots.recordSource({
    runId: id, turnId: "one", claimEpoch: (await store.runs.get(id)).epoch, source: "journal", revision: 2,
    observedThrough: "2100-01-01T00:00:01.000Z", complete: false, lines: [fal], unmatched: [],
  });
  assert.equal(result, "duplicate");
  assert.equal((await store.usageSnapshots.head(id)).sequence, 1);
});

for (const fields of [{ billable: false }, { absorbed: "cut_unpriced" }]) {
  test(`a fal line excluded from the budget has no missing-cost refusal (${Object.keys(fields)[0]})`, async t => {
    const { api, store } = await serve(t, { runner: false });
    await finish(store);
    await journal(store, { ...fal, ...fields }, 1);
    const read = await api("GET", "/runs/" + id);
    assert.equal(read.status, 200);
    assert.equal(read.body.turn_budget_unavailable, undefined);
    assert.equal(read.body.turn_budget.guard_remaining_micros, 0);
  });
}

test("a stamped turn rates discounts and unknown providers independently of the public split", () => {
  const stamped = { ...cut, turnBudgetV1: true, turnRates: { a: 0.5, high: 3 } };
  const split = { rates: { a: 1, b: 1 } };
  const { turn_budget } = turnBudget(stamped, 8, split);
  assert.equal(turn_budget.turn_spent_micros, 62_500);
  assert.equal(turn_budget.guard_remaining_micros, 1_000_000_000 - 62_500 - 30_000);
  assert.equal(turn_budget.cap_remaining_micros, 8_000_000 - 1_250_000 - 2_500 - 62_500 - 30_000);
  assert.throws(() => turnBudget({ ...stamped, turnRates: undefined }, 8, split), /usage/i);
});

test("a private turn rate uses meter, provider, default, then highest, including pending work", () => {
  const card = { a: 1.5, "a/tokens": 2, "a/tools": 0.5, "a/compute": 3, "a/browser": 4, "*": 5, high: 6 };
  const stamped = { ...cut, turnBudgetV1: true, turnRates: card };
  for (const [provider, meter, rate] of [
    ["a", "tokens", 2], ["a", "tools", 0.5], ["a", "compute_time", 3], ["a", "browser_time", 4],
    ["high", "tools", 6], ["other", "tokens", 5], [null, "tokens", 5],
  ]) {
    const line = { provider, meter, turnId: "two", providerMicros: 10_000, billable: true };
    const ask = { ...line, reservedProviderMicros: 5_000 };
    const result = turnBudget({ ...stamped, lines: [line], unmatched: [ask] }, 1).turn_budget;
    assert.equal(result.turn_spent_micros, rate * 10_000);
    assert.equal(result.cap_remaining_micros, 1_000_000 - rate * 15_000);
  }
  const line = { provider: "a", meter: "browser_time", turnId: "two", providerMicros: 10_000, billable: true };
  const reduced = { a: 1.5, "a/tokens": 2 };
  assert.equal(turnBudget({ ...stamped, turnRates: reduced, lines: [line], unmatched: [] }, 1).turn_budget.turn_spent_micros, 15_000);
});
