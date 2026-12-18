import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { asOwner, serve } from "./support.mjs";
import { agentWithRevision } from "./store-helpers.mjs";
import { fundedResume, pauseForBalance, requiredId } from "../dist/balance.js";
import { releasePending } from "../dist/balance-release.js";
import { STEADY_LEASE, fauxLoops, stores, until } from "./runner-support.mjs";
import { evidence, publishModelCost } from "./turn-evidence.mjs";

const scope = { source: "sample", kind: "session", id: "one", version: "1" };
const id = "run-1";
const path = "/runs/" + id;
const key = { "idempotency-key": "funded" };
const turn = { expected_turn_id: "first" };

async function setup(t, releaseResource = async () => undefined, observedThrough) {
  const host = {
    releaseResource,
    verifyBalanceStop: async () => ({ ok: true, revision: 9 }),
    verifyFundedResume: async () => ({ ok: true, revision: 10 }),
  };
  const server = await serve(t, { runner: false, balanceHost: host });
  const { api, store } = server;
  await agentWithRevision(store);
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "Count." }, title: "First", place: { mode: "runner" }, max_cost_usd: 8,
    host_scope: scope, turn_id: "first", turn_rates: { "*": 1 }, features: { turn_budget_v1: true },
  } });
  await evidence(store, id, 21, observedThrough);
  const pause = (stop_id = "stop", headers) => api("POST", path + "/pause", { ...turn, stop_id }, headers);
  const resume = (pause_id, headers = key) => api("POST", path + "/resume", { ...turn, pause_id }, headers);
  return { api, store, pause, resume, host, server };
}

async function claimed(t) {
  const fixture = await setup(t);
  return { ...fixture, claim: await fixture.store.claim(id, "runner", { leaseMs: 30000 }) };
}

test("only verified host controls mutate the run", async t => {
  const { pause, resume, store, host, server } = await setup(t);
  const made = await asOwner(server)("POST", "/settings/api-keys", { name: "faux" });
  assert.equal(made.status, 201);
  for (const headers of [{ ...key, authorization: `Bearer ${made.body.api_key}` }, { ...key, "agentrun-caller": "person" }]) {
    assert.equal((await pause("s", headers)).status, 403);
    assert.equal((await resume("p", headers)).status, 403);
  }
  for (const reason of ["unknown", "scope_mismatch"]) {
    host.verifyBalanceStop = async () => ({ ok: false, reason });
    const result = await pause();
    assert.equal(result.status, 409);
    assert.equal(result.body.error.code, "balance_stop_unverified");
    assert.equal(result.body.error.details.reason, reason);
  }
  for (const verify of [async () => { throw new Error("lost"); }, () => new Promise(() => {})]) {
    host.verifyBalanceStop = verify;
    assert.equal((await pause()).status, 503);
  }
  assert.deepEqual(await store.commands(id, 0), []);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 21);
});

test("duplicate stop and funded resume replay their receipts and retain input, session and spend", async t => {
  const { api, store, pause, resume, host } = await setup(t);
  const original = await store.runs.launch(id);
  const identity = { hostScope: scope, runId: id, turnId: "first", stopId: "stop" };
  host.verifyBalanceStop = async value => {
    assert.deepEqual(value, identity);
    return { ok: true, revision: 9 };
  };
  const first = await pause();
  assert.equal(first.status, 202, JSON.stringify(first.body));
  const pauseId = first.body.pause_id;
  assert.ok(pauseId);
  host.verifyBalanceStop = () => assert.fail("replay must precede verification");
  assert.deepEqual((await pause()).body, first.body);
  assert.equal(await store.claim(id, "runner", { leaseMs: 30000 }), null);
  const read = (await api("GET", path)).body;
  assert.equal(read.status, "input_required");
  assert.equal(read.pending.kind, "balance");
  assert.equal(read.pause_id, pauseId);
  assert.equal((await resume("stale")).status, 409);
  host.verifyFundedResume = async () => ({ ok: false, reason: "still_empty" });
  const empty = await resume(pauseId);
  assert.equal(empty.status, 409);
  assert.equal(empty.body.error.details.reason, "still_empty");
  host.verifyFundedResume = async value => {
    assert.deepEqual(value, { ...identity, stopRevision: 9 });
    return { ok: true, revision: 10 };
  };
  const [a, b] = await Promise.all([resume(pauseId), resume(pauseId)]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.deepEqual(a.body, b.body);
  assert.equal(a.body.resumed, true);
  assert.deepEqual(a.body.turn_budget, { turn_id: "first", baseline_sequence: 0, usage_sequence: 22,
    turn_spent_micros: 5_000_000, guard_remaining_micros: 995_000_000, cap_remaining_micros: 3_000_000 });
  host.verifyFundedResume = () => assert.fail("a replay never verifies again");
  assert.deepEqual((await resume(pauseId)).body, a.body);
  assert.equal((await api("PATCH", path, { ...turn, max_cost_micros: 9_000_000 }, key)).status, 409);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 22);
  assert.deepEqual(await store.runs.launch(id), original);
  assert.deepEqual((await store.commands(id, 0)).map(c => c.kind), ["balance_pause", "balance_resume"]);
  assert.ok(await store.claim(id, "runner", { leaseMs: 30000 }));
});

test("a newer stop or cancellation racing verification wins", async t => {
  const { pause, resume, store, host, server } = await setup(t);
  const first = (await pause()).body.pause_id;
  assert.equal((await pause("equal")).status, 409);
  host.verifyFundedResume = async () => ({ ok: true, revision: 9 });
  assert.equal((await resume(first)).status, 409);
  const verification = Promise.withResolvers();
  const entered = Promise.withResolvers();
  host.verifyFundedResume = async () => { entered.resolve(); return verification.promise; };
  assert.ok(first);
  const stale = resume(first);
  await entered.promise;
  host.verifyBalanceStop = async () => ({ ok: true, revision: 12 });
  const latest = await pause("newer");
  assert.equal(latest.status, 202);
  verification.resolve({ ok: true, revision: 11 });
  assert.equal((await stale).status, 409);
  host.verifyBalanceStop = async () => ({ ok: true, revision: 11 });
  assert.equal((await pause("stale")).status, 409);
  await store.command(id, { kind: "steer", body: { text: "later" } });
  assert.equal(await store.claim(id, "runner", { leaseMs: 30000 }), null);
  await store.command(id, { kind: "cancel" });
  host.verifyFundedResume = async () => ({ ok: true, revision: 13 });
  assert.equal((await resume(latest.body.pause_id)).status, 409);
  assert.ok(await store.claim(id, "runner", { leaseMs: 30000 }));
  assert.equal((await store.usageSnapshots.head(id)).sequence, 21);
});

async function crashFixture(features) {
  const { turnScope } = await import("../dist/store/mutation-receipt.js");
  const { server: store, runners: [reaper], clock } = await stores();
  const body = { host_scope: scope, turn_id: "first", turn_rates: { "*": 1 }, features: { live_usage_v1: true, turn_budget_v1: true } };
  if (features) {
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body });
    await evidence(store, id, 5);
  }
  return {
    store, reaper, clock,
    pause: async () => ({ body: await pauseForBalance(store, { verifyBalanceStop: async () => ({ ok: true, revision: 1 }) },
      { runId: id, turnId: "first", stopId: "stop" }) }),
    recover: async runId => {
      clock.skewMs += 60001;
      await reaper.balance.recover(runId);
      await reaper.balance.recover(runId);
    },
    resume: pauseId => fundedResume(store, { verifyFundedResume: async () => ({ ok: true, revision: 2 }) },
      id, "first", pauseId, { scope: turnScope(id), key: "fund", fingerprint: "fund", lifetimeMs: null }, () => store.runs.get(id)),
  };
}

test("a third lost runner during a balance stop still ends the turn without opening a loop", async t => {
  const { startRunner } = await import("../dist/runner/runner.js");
  const { store, reaper, clock, pause, recover, resume } = await crashFixture(true);
  for (const name of ["first", "second", "third"]) {
    if (name !== "first") clock.skewMs += 60001;
    assert.ok(await store.claim(id, name, { leaseMs: 60000 }));
  }
  const stop = await pause();
  await recover(id);
  assert.equal((await resume(stop.body.pause_id)).status, 200);
  const loops = fauxLoops(), events = [];
  const runner = startRunner({ store: reaper, createLoop: loops.createLoop, name: "fourth", live: false,
    ...STEADY_LEASE, pollMs: 25, commandPollMs: 20, onEvent: e => events.push(e) });
  t.after(() => runner.close());
  const end = await until(async () => {
    const row = await store.runs.get(id);
    return row.runner === null && ["failed", "ended"].includes(row.state) && row;
  }, "the turn ended");
  assert.equal(end.state, "failed");
  assert.deepEqual(events.filter(e => e.type === "lost-too-often").map(e => e.lost), [3]);
  assert.equal(loops.loops.length, 0);
});

for (const mode of ["drain with balance pause", "drain with unpriced tool", "unpriced drain", "pause between requests", "drain without features",
  "crash with balance pause", "crash without stop", "crash without features"]) {
  test("attempt billing after " + mode, async t => {
    const { usageJournalSample, runUsageOverStore } = await import("../dist/run-usage.js");
    const crash = mode.startsWith("crash");
    const protectedRun = !mode.endsWith("without features");
    const { store, pause, resume, recover } = crash ? await crashFixture(protectedRun) : await setup(t);
    const interrupted = mode !== "pause between requests";
    const runId = protectedRun ? id : "unprotected";
    if (!protectedRun) await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {} });
    const first = await store.claim(runId, "one", { leaseMs: 60000 });
    const original = store.journal(first);
    const conversation = await original.mintId();
    const entry = async (journal, kind, data, conversationId = conversation) =>
      ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
    const request = async (journal, turn, cut) => [
      await entry(journal, "runner.request", { turn, model: "m", heldUsd: 1 }),
      await entry(journal, "runner.turn", { turn, ...(cut && mode === "unpriced drain" ? { usd: null } : { usd: 1, bookedUsd: 1 }), ...(cut && { cut: true }) }),
    ];
    await commitWrites(original, [
      { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
      await entry(original, "agentrun.session.key", { key: "harness", conversation }, 1),
      ...await request(original, 1, interrupted),
    ], BACKGROUND_CONTEXT);
    const stop = protectedRun && mode !== "crash without stop" && await pause();
    if (crash) await recover(runId);
    else await store.release(first, { state: "running", ...(interrupted && { cut: "drain" }) });
    if (stop) {
      assert.equal((await store.runs.get(runId)).state, "parked");
      assert.equal(await store.claim(runId, "two", { leaseMs: 60000 }), null);
      assert.equal((await resume(stop.body.pause_id)).status, 200);
      assert.equal((await store.usageSnapshots.head(runId)).turnId, "first");
    }
    const next = await store.claim(runId, "two", { leaseMs: 60000 });
    const journal = store.journal(next);
    const { knownLinesOverStore, runCostOverStore, billableOfRead } = await import("../dist/store-view.js");
    const retry = await request(journal, 2, false);
    const paid = mode === "drain with unpriced tool" && await journal.mintId();
    if (paid) retry.push({ type: "conversation", value: { id: paid } },
      await entry(journal, "agentrun.session.key", { key: "paid-tools", conversation: paid }, 1),
      await entry(journal, "runner.request", { turn: 1, model: "paid:search", paid: true, heldUsd: 0.5 }, paid),
      await entry(journal, "runner.turn", { turn: 1, usd: null, cut: true }, paid));
    await commitWrites(journal, retry, BACKGROUND_CONTEXT);
    await store.runs.update(next, { state: "ended", costUsd: 2 });
    if (paid) return assert.deepEqual(await knownLinesOverStore(store, runId), { usd: 2, billable_usd: 1 });
    const usage = await runUsageOverStore(store, runId);
    assert.equal(usage.lines.filter(l => l.billable).reduce((sum, l) => sum + l.usd, 0), interrupted ? 1 : 2);
    if (mode === "unpriced drain") {
      assert.equal((await usageJournalSample(store, runId)).complete, false);
      assert.equal(usage.infra_usd, null);
      return;
    }
    assert.equal(usage.infra_usd, interrupted ? 1 : 0);
    if (protectedRun) {
      const sample = await usageJournalSample(store, runId);
      assert.equal(sample.lines.every(l => l.turnId === "first"), true);
      if (mode === "drain with balance pause") {
        const { ratedTurn } = await import("../dist/turn-budget.js");
        assert.equal(ratedTurn({ ...sample, turnId: "first" }).runMicros, 2000000);
        assert.equal(sample.lines.find(l => !l.billable).absorbed, "funding_drain");
        const { all, absorbed_usd } = await runCostOverStore(store, runId, 2);
        assert.equal(billableOfRead(all.usd, all.usd, absorbed_usd).billable_usd, 1);
      }
      assert.equal(sample.lines.filter(l => l.billable).reduce((sum, l) => sum + l.providerMicros, 0),
        interrupted ? 1000000 : 2000000);
    }
    const attempts = await store.runAttempts.forRun(runId);
    if (mode === "drain without features") assert.equal(usage.lines.some(l => l.absorbed), false);
    if (crash) {
      assert.equal(next.from, "running");
      assert.equal(next.selfCloses, 0);
      assert.deepEqual(attempts.map(a => [a.turn, a.attempt, a.cause]), [[1, 1, null], [1, 2, stop ? "lease_lapse" : "crash"]]);
      assert.equal(attempts[0].cut, stop ? "lease_lapse" : null);
      assert.equal(next.lost.runner, "one");
    } else assert.deepEqual(attempts.map(a => [a.turn, a.attempt, a.cut]), interrupted
      ? [[1, 1, "drain"], [1, 2, null]] : [[1, 1, null], [2, 1, null]]);
  });
}

test("an independent park with a release and no drain starts a fresh turn", async t => {
  const { store } = await setup(t);
  const claim = await store.claim(id, "first", { leaseMs: 30000 });
  await store.command(id, { kind: "resource_release", body: { release_id: "deadline", resources: [] } });
  await store.release(claim, { state: "parked" });
  await store.command(id, { kind: "resume", body: {} });
  assert.equal((await store.claim(id, "next", { leaseMs: 30000 })).turn, 2);
});

test("funding clears only the balance park, leaving independent budget and session intact", async t => {
  const { api, store, pause, resume, claim } = await claimed(t);
  const journal = store.journal(claim);
  const marker = await journal.mintId();
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: marker, conversationId: 1, kind: "agentrun.budget",
      data: { pending: { kind: "budget", limit: "user", cap_usd: 8, spent_usd: 5, needs_usd: 4, least_cap_usd: 9 },
        words: "Raise the cap to at least $9.00." } } }], BACKGROUND_CONTEXT);
  const stop = await pause();
  await store.release(claim, { state: "parked" });
  const pauseId = stop.body.pause_id;
  assert.ok(pauseId);
  assert.equal((await resume(pauseId, {})).status, 400);
  const delegated = (await api("GET", path, undefined, { "agentrun-caller": "someone" })).body;
  assert.deepEqual(delegated.pending, { kind: "balance" });
  assert.equal(delegated.pause_id, undefined);
  const response = await resume(pauseId);
  assert.equal(response.status, 200);
  assert.equal(response.body.resumed, false);
  assert.equal(await store.claim(id, "runner", { leaseMs: 30000 }), null);
  const read = (await api("GET", path)).body;
  assert.equal(read.pending.kind, "budget");
  assert.equal(read.pending.cap_micros, 8000000);
  assert.equal(read.pending.spent_micros, 5000000);
  assert.equal(read.pause_id, undefined);
  const raise = await api("PATCH", path, { ...turn, max_cost_micros: 9_000_000 }, { "idempotency-key": "increase" });
  assert.equal(raise.status, 200);
  const queued = (await api("GET", path)).body;
  assert.equal(queued.state, "working");
  assert.equal(queued.pending, null);
});

test("the server starts release on receipt, with no funded resume until closure", async t => {
  const requested = Promise.withResolvers();
  const { store, pause, resume } = await setup(t, async value => { requested.resolve(value); });
  await store.computerIntervals.opened({ runId: id, provider: "sample", providerId: "unit", startedAt: Date.now(),
    kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: "fast", gpuCount: 1, diskGb: null });
  const stop = await pause();
  assert.equal(stop.status, 202);
  const { runId, turnId, pauseId, resource } = await requested.promise;
  assert.equal(runId, id);
  assert.equal(turnId, "first");
  assert.equal(pauseId, stop.body.pause_id);
  assert.equal(resource.id, "unit");
  const pending = await resume(pauseId);
  assert.equal(pending.status, 409);
  assert.equal(pending.body.error.code, "release_pending");
  assert.equal(pending.body.error.retryable, true);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 21);
  await releasePending(store, async () => ({ resource, billingStoppedAt: Date.now() }));
  assert.equal((await resume(pauseId)).status, 200);
  assert.equal((await store.usageSnapshots.head(id)).sequence, 22);
});

test("resume requires the computer observation to cover provider closure even without a pending marker", async t => {
  const now = Date.now();
  const { store, pause, resume } = await setup(t, undefined, new Date(now - 1000).toISOString());
  await store.computerIntervals.opened({ runId: id, provider: "sample", providerId: "unit", startedAt: now - 2000,
    kind: "sandbox", cpus: 2, memoryMb: 1536, gpuType: "fast", gpuCount: 1, diskGb: null });
  const stop = await pause();
  await releasePending(store, async ({ resource }) => ({ resource, billingStoppedAt: now }));
  assert.equal(await store.usageSnapshots.pendingTime(id, "compute_time"), undefined);
  const result = await resume(stop.body.pause_id);
  assert.equal(result.status, 503);
  assert.equal(result.headers.get("retry-after"), "1");
  assert.equal((await store.usageSnapshots.head(id)).sequence, 21);
  assert.equal((await store.commands(id, 0)).some(c => c.kind === "balance_resume"), false);
});

test("a resume for a different pause cannot clear the active stop in run reads", async t => {
  const { api, store, pause, claim } = await claimed(t);
  const { pause_id } = (await pause()).body;
  const unrelated = await store.command(id, { kind: "balance_resume", body: { pause_id: "other", turn_id: "first" } });
  await store.take(claim, unrelated.id);
  await store.release(claim, { state: "running" });
  const read = (await api("GET", path)).body;
  assert.equal(read.pause_id, pause_id);
  assert.deepEqual(read.pending, { kind: "balance" });
  assert.equal(await store.claim(id, "next", { leaseMs: 30000 }), null);
});

test("a queued steer at end preserves a concurrent stop and its live receipt", async t => {
  const { store, pause, resume, host, claim } = await claimed(t);
  await store.command(id, { kind: "steer", body: { text: "later" } });
  const both = Promise.withResolvers();
  let seen = 0;
  host.verifyBalanceStop = async () => { if (++seen === 2) both.resolve(); await both.promise; return { ok: true, revision: 9 }; };
  const [a, b] = await Promise.all([pause(), pause()]);
  assert.equal(a.status, 202);
  assert.deepEqual(a.body, b.body);
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  const [steer, stop] = await store.commands(id, 0);
  assert.equal(steer.takenAt, null);
  assert.equal(stop.refused, null);
  assert.equal(await store.claim(id, "next", { leaseMs: 30000 }), null);
  assert.deepEqual((await pause()).body, a.body);
  assert.equal((await resume(a.body.pause_id)).status, 200);
  assert.ok(await store.claim(id, "next", { leaseMs: 30000 }));
});

test("a stop refused by a final commit cannot replay as active", async t => {
  const { store, pause, claim } = await claimed(t);
  assert.equal((await pause()).status, 202);
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  assert.equal((await pause()).status, 409);
});

for (const cancel of [false, true]) test(`a browser opened after a stop is captured at ${cancel ? "cancel" : "end"}`, async t => {
  const { store, pause, claim } = await claimed(t);
  assert.equal((await pause()).status, 202);
  const journal = store.journal(claim);
  const startedAt = Date.now();
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.browser_session_open",
      data: { tag: "late", provider: "sample", opened_at: startedAt } } },
  ], BACKGROUND_CONTEXT);
  if (cancel) await store.command(id, { kind: "cancel" });
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  const resource = { kind: "browser", id: "late", provider: "sample", startedAt };
  await releasePending(store);
  assert.deepEqual((await store.balance.pending()).flatMap(r => r.pause.resources), [resource]);
  await releasePending(store, async () => ({ resource, billingStoppedAt: Date.now() }));
  assert.deepEqual(await store.balance.pending(), []);
  assert.equal((await pause()).status, 409);
});

test("the balance controls describe their optional bodies and successful replies", async () => {
  const { openapiDocument } = await import("../dist/openapi.js");
  const { paths } = openapiDocument(() => undefined);
  for (const [verb, field] of [["pause", "stop_id"], ["resume", "pause_id"]]) {
    const operation = paths["/runs/{run_id}/" + verb].post;
    assert.ok(operation.requestBody);
    assert.notEqual(operation.requestBody.required, true);
    const schema = operation.requestBody.content["application/json"].schema;
    const { default: Ajv } = await import("ajv/dist/2020.js");
    const validate = new Ajv().compile(schema);
    assert.equal(validate({}), true);
    assert.equal(validate({ ...turn, [field]: "ok" }), true);
    for (const invalid of [turn, { [field]: "missing turn" }, { extra: "unexpected" }, { ...turn, [field]: "ok", extra: true }]) {
      assert.equal(validate(invalid), false);
    }
    const control = schema.oneOf.find(option => option.required.includes(field));
    assert.deepEqual(control.required, ["expected_turn_id", field]);
    for (const name of control.required) assert.equal(control.properties[name].maxLength, 512);
    for (const option of schema.oneOf) assert.equal(option.additionalProperties, false);
    assert.ok(operation.responses[200]);
    if (verb === "pause") assert.ok(operation.responses[202]);
    else assert.ok(operation.responses[200].content["application/json"].schema.oneOf.some(s => s.properties?.resumed));
  }
});

test("a funded resume reports no available room from expired usage", async t => {
  const { api, pause, resume } = await setup(t, undefined, "2001-01-01T00:00:00.000Z");
  const stop = await pause();
  const read = (await api("GET", path)).body;
  assert.equal(read.turn_budget.guard_remaining_micros, 0);
  const result = await resume(stop.body.pause_id);
  assert.equal(result.status, 200);
  assert.equal(result.body.turn_budget.guard_remaining_micros, 0);
  assert.equal(result.body.turn_budget.cap_remaining_micros, 0);
  assert.equal(result.body.turn_budget.turn_spent_micros, 5_000_000);
});

test("the Run schema describes the optional pause ID for trusted reads", async t => {
  const { api } = await setup(t);
  const run = (await api("GET", "/openapi.json")).body.components.schemas.Run;
  assert.equal(run.properties.pause_id?.type, "string");
  assert.ok(!run.required.includes("pause_id"));
});

test("balance identifiers count Unicode characters and reject unpaired surrogates", async t => {
  const { pause, store } = await setup(t);
  const face = "\u{1f642}";
  for (const value of [face.repeat(512), "a".repeat(511) + face]) {
    assert.equal(requiredId(value, "pause_id"), value);
  }
  for (const value of [face.repeat(513), "\ud800", "x\udfff"]) {
    const invalid = await pause(value);
    assert.equal(invalid.status, 422);
    assert.equal(invalid.body.error.code, "input_invalid");
  }
  assert.equal((await pause(face.repeat(512))).status, 202);
  assert.equal((await store.commands(id, 0))[0].body.stop_id, face.repeat(512));
});

for (const order of ["reopen first", "resume first", "overlap", "queued steer", "no pause"]) test("feedback after a person stops a run: " + order, async t => {
  const { api, store, host, pause, resume } = await setup(t);
  const pauseId = order === "no pause" ? undefined : (await pause()).body.pause_id;
  const take = name => store.claim(id, name, { leaseMs: 30000 });
  await store.command(id, { kind: "stop" });
  const stopping = await take("stopping");
  if (order === "queued steer") await store.command(id, { kind: "steer", body: { text: "Again." } });
  await store.runs.update(stopping, { state: "stopped", outcome: "stopped", summary: "Stopped." });
  const { endedAt, epoch } = await store.runs.get(id);
  const feedback = { round: "correction" };
  const reopen = () => store.runs.reopen(id, { kind: "steer", body: { text: "Again.", feedback } },
    { endedAt, feedbackEpoch: epoch });
  const verifying = Promise.withResolvers();
  const verdict = Promise.withResolvers();
  host.verifyFundedResume = async () => { verifying.resolve(); return verdict.promise; };
  if (order === "resume first") {
    verdict.resolve({ ok: true, revision: 10 });
    assert.equal((await resume(pauseId)).status, 409);
  }
  const concurrent = order === "overlap" ? resume(pauseId) : undefined;
  if (concurrent) assert.equal(await Promise.race([verifying.promise, concurrent]), undefined);
  if (order !== "queued steer") await reopen();
  const steer = (await store.commands(id, 0)).filter(c => c.kind === "steer");
  assert.deepEqual(steer.map(c => c.body.text), ["Again."]);
  if (order !== "queued steer") assert.deepEqual(steer[0].body.feedback, feedback);
  if (order === "no pause") {
    assert.equal((await store.runs.get(id)).state, "running");
  } else {
    assert.ok(pauseId);
    assert.equal((await store.runs.get(id)).state, "parked");
    assert.equal((await api("GET", path)).body.pause_id, pauseId);
    assert.equal(await take("before-funding"), null);
    const funded = concurrent ?? resume(pauseId);
    assert.equal(await Promise.race([verifying.promise, funded]), undefined);
    verdict.resolve({ ok: true, revision: 10 });
    assert.equal((await funded).status, 200);
    assert.equal((await store.commands(id, 0)).filter(c => c.kind === "balance_resume").length, 1);
  }
  const attempts = await Promise.all([take("first"), take("second")]);
  assert.equal(attempts.filter(Boolean).length, 1);
});

async function certifyEnd(store, revision) {
  const { epoch, endedAt } = await store.runs.get(id);
  assert.equal(await store.usageSnapshots.recordSource({ runId: id, turnId: "first", claimEpoch: epoch,
    source: "journal", revision, observedThrough: "2100-01-01T00:00:00.000Z", complete: true,
    lines: [], unmatched: [] }), "stored");
  return { completed: epoch + "." + endedAt, endedAt };
}

test("a certified follow-up waits for funding without restarting the completed turn", async t => {
  const { api, store, pause, resume, host } = await setup(t);
  const pauseId = (await pause()).body.pause_id;
  await store.command(id, { kind: "stop" });
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  // Completion wins just before the runner takes the stop.
  await store.runs.update(claim, { state: "ended", summary: "Complete." });
  const { completed, endedAt } = await certifyEnd(store, 22);
  const follow = () => api("POST", path + "/messages", { ...turn, expect_mode: "follow_up",
    follow_up_after: completed, content: "Another." }, { "idempotency-key": "another" });
  const blocked = await follow();
  assert.equal(blocked.status, 503, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.retryable, true);
  assert.match(blocked.body.error.message, /balance pause/);
  assert.equal((await api("GET", path)).body.pause_id, pauseId);
  host.verifyFundedResume = async () => ({ ok: false, reason: "still_empty" });
  assert.equal((await resume(pauseId)).status, 409);
  assert.equal((await follow()).status, 503);
  host.verifyFundedResume = async () => ({ ok: true, revision: 10 });
  const funded = await resume(pauseId);
  assert.equal(funded.status, 200, JSON.stringify(funded.body));
  assert.deepEqual([funded.body.resumed, funded.body.status, funded.body.state], [false, "completed", "idle"]);
  assert.equal((await store.runs.get(id)).endedAt, endedAt);
  assert.equal((await api("GET", path)).body.pause_id, undefined);
  const take = () => store.claim(id, "next", { leaseMs: 30000 });
  assert.equal(await take(), null);
  await publishModelCost(store, id, null);
  const unknown = await follow();
  assert.equal(unknown.status, 409);
  assert.equal(unknown.body.error.details.reason, "fal_cost_unknown");
  assert.equal(unknown.body.error.retryable, false);
  await publishModelCost(store, id, 100);
  const accepted = await follow();
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.deepEqual((await follow()).body, accepted.body);
  assert.ok(await take());
  assert.equal(await take(), null);
});

for (const next of [9, 10]) test("a new turn can start balance revisions at " + next, async t => {
  const { api, store, host, pause, resume } = await setup(t);
  const prior = await pause();
  assert.equal((await resume(prior.body.pause_id)).status, 200);
  const claim = await store.claim(id, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  const result = await api("POST", path + "/messages", { ...turn, expect_mode: "follow_up",
    follow_up_after: (await certifyEnd(store, 23)).completed, content: "Again." }, { "idempotency-key": "follow" });
  assert.equal(result.status, 202, JSON.stringify(result.body));
  const expected_turn_id = result.body.turn_budget.turn_id;
  host.verifyBalanceStop = async () => ({ ok: true, revision: next });
  assert.equal((await pause("stale-turn")).status, 409);
  const stop = stop_id => api("POST", path + "/pause", { expected_turn_id, stop_id });
  const current = await stop("current");
  assert.equal(current.status, 202, JSON.stringify(current.body));
  for (const revision of [next, next - 1]) {
    host.verifyBalanceStop = host.verifyFundedResume = async () => ({ ok: true, revision });
    assert.equal((await stop("different")).status, 409);
    assert.equal((await api("POST", path + "/resume", { expected_turn_id, pause_id: current.body.pause_id },
      { "idempotency-key": "check" })).status, 409);
  }
  assert.equal(await store.claim(id, "next", { leaseMs: 30000 }), null);
});
