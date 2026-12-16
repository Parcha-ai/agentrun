import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";
import { gpuDeadline, gpuDecision } from "../dist/gpu-room.js";
import { gpuGuard, watchGpuDeadlines } from "../dist/gpu-deadline.js";
import { releasePending, releaseStart } from "../dist/balance-release.js";

const runId = "run-1";
const scope = { source: "example", kind: "session", id: "one", version: "1" };
const iso = (at) => new Date(at).toISOString();

test("a single shared room pays for all concurrent GPUs and the release window", () => {
  assert.equal(gpuDeadline(T0, 250000, ["2384"]), T0 + 54000);
  assert.ok(gpuDeadline(T0, 250000, ["4994"]) <= T0);
  assert.ok(gpuDeadline(T0, 250000, Array(8).fill("4994")) <= T0);
  assert.equal(gpuDeadline(T0, 250000, ["2000", "2000"], "1000"), T0);
  assert.equal(gpuDeadline(T0, 254999, ["5000"]), T0);
  assert.equal(gpuDeadline(T0, 255000, ["5000"]), T0 + 1000);
  for (const rate of ["0", "1.1.1", "1e-2", "-1", 0, null, undefined, NaN, Infinity, -1, 0.5]) {
    assert.throws(() => gpuDeadline(T0, 250000, ["2384", rate]));
  }
});

function reading(request, cash = 250000, rate = "2384") {
  return { status: "ok", room_revision: request.usage_sequence, valid_until: iso(T0 + 3600000),
    available_rated_micros: cash, rates: [{ class: "h100", rated_micros_per_second: rate }],
    other_runs_rated_micros_per_second: "0" };
}

async function setup(t, { count = 1, cap = 10 } = {}) {
  const fixture = await storeOn(t);
  const { store, clock, file } = fixture;
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" },
    { body: { host_scope: scope, features: { live_usage_v1: true, turn_budget_v1: true }, max_cost_usd: cap } });
  const claim = await store.claim(runId, "runner-a", { leaseMs: 3600000 });
  const { turnId } = await store.usageSnapshots.head(runId);
  const open = async (providerId) => store.computerIntervals.opened({
    runId, provider: "example", providerId, startedAt: clock.now, kind: "sandbox",
    gpuType: "h100", gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null,
  });
  for (let i = 0; i < count; i++) await open("gpu-" + i);
  const observe = async (sources = ["browser_time", "compute_time", "journal", "gateway", "tools"], complete = true) => {
    for (const source of sources) {
      const head = await store.usageSnapshots.head(runId);
      const sample = { runId, turnId, claimEpoch: (await store.runs.get(runId)).epoch, revision: head.sequence + 1,
        observedThrough: iso(clock.now), complete, source, lines: [] };
      assert.equal(await (source.endsWith("_time") ? store.usageSnapshots.recordTimeSample(sample)
        : store.usageSnapshots.recordSource({ ...sample, unmatched: [] })), "stored");
    }
  };
  await observe();
  const tx = await raw(file);
  t.after(() => tx.close());
  const commands = async () => (await tx.all("SELECT kind FROM commands WHERE run_id = ? ORDER BY id", runId)).map(r => r.kind);
  const timer = fakeClock(clock);
  const host = { subscribe() {}, readRoom: async request => reading(request) };
  const watch = async (target = store) => {
    const watcher = await watchGpuDeadlines(target, host, timer);
    t.after(() => watcher.stop());
    return watcher;
  };
  return { ...fixture, claim, turnId, timer, open, observe, watch, commands, host };
}

function fakeClock(clock) {
  let next = 0;
  const pending = new Map();
  return {
    now: () => clock.now, monotonic: () => clock.now - T0, processId: "test-clock",
    setTimeout(fn, delay) { pending.set(++next, { fn, when: clock.now + delay }); return next; },
    clearTimeout(key) { pending.delete(key); },
    async advance(ms) {
      clock.now += ms;
      for (const [key, { fn, when }] of [...pending]) if (when <= clock.now && pending.delete(key)) await fn();
    },
  };
}

test("a delayed observation spends elapsed seconds and a local release has no funding authority", async t => {
  const { clock, timer, watch, commands } = await setup(t, { count: 2 });
  clock.now += 1000;
  await watch();
  await timer.advance(999);
  assert.deepEqual(await commands(), []);
  await timer.advance(1);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("a complete new cut can move a deadline, a stale producer and an incomplete cut cannot", async t => {
  const { watch, observe, timer, commands, host } = await setup(t);
  const observer = await watch();
  await timer.advance(5000);
  await observe();
  await observer.refresh(runId);
  await timer.advance(16000);
  await observe(["compute_time"]);
  host.readRoom = async request => ({ ...reading(request, 1000000, "1000"), room_revision: 99 });
  await observer.refresh(runId);
  await observe(["journal"], false);
  await observer.refresh(runId);
  await timer.advance(33000);
  assert.deepEqual(await commands(), []);
  await timer.advance(5000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("restart after expiry releases exactly once despite duplicate watchers and a later roomy reading", async t => {
  const { file, watch, clock, commands, observe } = await setup(t);
  await (await watch()).stop();
  clock.now += 55000;
  await observe();
  const other = await storeOn(t, { file, clock, role: "runner" });
  await Promise.all([watch(), watch(other.store)]);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("a superseded host read cannot move a deadline, and the explicit cap wins over cash", async t => {
  const { store, observe, clock, host } = await setup(t, { cap: 0.25 });
  const read = () => store.gpuDeadlines.reconcile(runId, releaseStart());
  const apply = (request, room) => store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, { request, room });
  const { request } = await read();
  const room = { ...await host.readRoom(request), available_rated_micros: 9000000 };
  const { alarm } = await apply(request, room);
  assert.equal(alarm.at, T0 + 54000);
  clock.now += 5000;
  await observe();
  const second = (await read()).request;
  const other = { ...await host.readRoom(second), available_rated_micros: 9000000 };
  assert.deepEqual((await apply(request, room)).alarm, alarm);
  for (const wrong of [{ claim_epoch: 9 }, { turn_id: "old" }, { host_scope: { ...scope, id: "wrong" } },
    { resources: [{ ...second.resources[0], generation: T0 - 1 }] }]) {
    assert.deepEqual((await apply({ ...second, ...wrong }, other)).alarm, alarm);
  }
  for (const change of [{ room_revision: 1 }, { valid_until: iso(clock.now) }, { rates: [] }]) {
    assert.deepEqual((await apply(second, { ...other, ...change })).alarm, alarm);
  }
  const later = (await apply(second, other)).alarm;
  assert.equal(later.at, T0 + 59000);
  assert.notEqual(later.id, alarm.id);
  assert.deepEqual((await apply(second, { ...other, available_rated_micros: 0 })).alarm, later);
});

test("a timer for a deleted computer cannot release a replacement or a successor claim", async t => {
  const { store, open, clock, observe, commands, host, claim } = await setup(t);
  const { request } = await store.gpuDeadlines.reconcile(runId, releaseStart());
  const { alarm } = await store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, { request, room: await host.readRoom(request) });
  clock.now += 54000;
  await store.computerIntervals.ended("example", "gpu-0", clock.now);
  await open("replacement");
  await observe();
  assert.deepEqual(await store.gpuDeadlines.reconcile(runId, releaseStart(), alarm.id), {});
  assert.deepEqual(await commands(), []);
  const second = (await store.gpuDeadlines.reconcile(runId, releaseStart())).request;
  assert.equal(second.resources[0].resource_id, "replacement");
  const replacement = (await store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, {
    request: second, room: await host.readRoom(second),
  })).alarm;
  await store.release(claim);
  const successor = await store.claim(runId, "runner-b", { leaseMs: 30000 });
  assert.ok(successor.epoch > request.claim_epoch);
  clock.now += 54000;
  assert.deepEqual(await store.gpuDeadlines.reconcile(runId, releaseStart(), replacement.id), {});
  assert.deepEqual(await commands(), []);
});

test("a local stop outlives cleanup until a fresh deadline, and that permission expires", async t => {
  const { file, store, clock, observe, host } = await setup(t);
  const tx = await raw(file);
  t.after(() => tx.close());
  const { request } = await store.gpuDeadlines.reconcile(runId, releaseStart());
  const prior = JSON.parse((await tx.get("SELECT value FROM settings WHERE key = ?", "gpu-deadline." + runId)).value);
  const saved = { ...prior, state: "released", at: T0, sequence: request.usage_sequence, id: "release", revision: 5 };
  await tx.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify(saved), "gpu-deadline." + runId);
  clock.now += 1000;
  await store.computerIntervals.ended("example", "gpu-0", clock.now);
  await tx.run("UPDATE runs SET state = 'parked', runner = NULL, claimed_until = NULL, wake_at = ? WHERE id = ?", T0, runId);
  assert.deepEqual(await store.runs.claimable(), []);
  assert.equal((await store.gpuDeadlines.reconcile(runId, releaseStart())).request, undefined);
  await observe();
  const fresh = (await store.gpuDeadlines.reconcile(runId, releaseStart())).request;
  assert.equal(fresh.resources[0].state, "starting");
  const room = await host.readRoom(fresh);
  await store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, { request: fresh, room: { ...room, available_rated_micros: 0 } });
  assert.deepEqual(await store.runs.claimable(), []);
  await store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, { request: fresh, room });
  assert.deepEqual(await store.runs.claimable(), [runId]);
  clock.now += 15000;
  assert.deepEqual(await store.runs.claimable(), []);
  await tx.run("INSERT INTO commands (run_id, kind, body, created_at) VALUES (?, 'cancel', '{}', ?)", runId, clock.now);
  assert.deepEqual(await store.runs.claimable(), [runId]);
});

test("a due cut parks the claim and only confirmed closure plus a new funded cut permits another claim", async t => {
  const { store, claim, watch, commands, observe, clock, timer, host } = await setup(t);
  host.readRoom = async request => reading(request, 250000, "4994");
  const observer = await watch();
  assert.deepEqual(await commands(), ["resource_release"]);
  const [entry] = await store.commands(runId, 0);
  assert.equal(entry.body.stop_id, undefined);
  assert.equal(entry.body.revision, undefined);
  assert.equal(entry.body.resources[0].id, "gpu-0");
  await store.release(claim, { wakeAt: clock.now });
  assert.equal((await store.runs.get(runId)).state, "parked");
  await store.runs.wake(runId);
  clock.now += 1000;
  await releasePending(store, async ({ resource }) => ({
    resource: { ...resource, startedAt: T0 - 1 }, billingStoppedAt: clock.now,
  }), timer);
  assert.equal((await store.computerIntervals.forRun(runId))[0].endedAt, null);
  assert.deepEqual(await store.runs.claimable(), []);
  await releasePending(store, async ({ resource }) => ({ resource, billingStoppedAt: clock.now }), timer);
  assert.equal((await store.computerIntervals.forRun(runId))[0].endedAt, clock.now);
  assert.equal((await store.commands(runId, 0))[0].body.finished, true);
  assert.deepEqual(await store.runs.claimable(), []);
  await observe();
  await observer.refresh(runId);
  assert.deepEqual(await store.runs.claimable(), []);
  host.readRoom = async request => reading(request, 500000, "4994");
  await observe();
  await observer.refresh(runId);
  assert.deepEqual(await store.runs.claimable(), [runId]);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("the guarded provider sees no call for a refused, unpriced or unavailable start", async t => {
  const { store, watch, host, claim, timer, commands } = await setup(t, { count: 0 });
  const calls = [];
  const provider = gpuGuard({ create: async (...args) => { calls.push(args); return { ok: true, value: { id: "made" } }; } }, store, claim, "example");
  const start = (type = "h100", count = 1) => provider.create({ gpu: { type, count } }, { requestId: "candidate" });
  assert.equal((await start()).ok, false);
  await watch();
  for (const status of ["unavailable", "unpriced"]) {
    host.readRoom = async () => ({ status, classes: ["h100"] });
    assert.equal((await start()).ok, false);
  }
  host.readRoom = async request => ({ ...reading(request), rates: [{ class: "b300", rated_micros_per_second: "4994" }] });
  assert.equal((await start("b300")).ok, false);
  assert.equal((await start("b300", 8)).ok, false);
  host.readRoom = async request => ({ ...reading(request), other_runs_rated_micros_per_second: "3000" });
  assert.equal((await start()).ok, false);
  assert.equal(calls.length, 0);
  host.readRoom = async request => reading(request);
  assert.equal((await start()).ok, true);
  assert.equal(calls.length, 1);
  assert.equal((await start()).ok, false);
  assert.equal(calls.length, 1);
  await store.computerIntervals.opened({ provider: "example", providerId: "made", runId, kind: "sandbox",
    gpuType: "h100", gpuCount: 1, cpus: null, memoryMb: null, diskGb: null, startedAt: T0 });
  await timer.advance(5000);
  await timer.advance(49000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("submicro class prices and sibling runs divide once before flooring", () => {
  const limits = { now: T0, observedAt: T0, sequence: 7, complete: true, validUntil: T0 + 15000, cap: null };
  const request = { usage_sequence: 7, resources: [{ class: "h100", state: "starting" }] };
  const decide = (room, changes) => gpuDecision(request, room, { ...limits, ...changes });
  const quoted = reading(request, 250372, "2384.5");
  assert.equal(decide(quoted).at, T0 + 54000);
  const standard = reading(request, 1000000);
  assert.equal(decide(standard).at, T0 + 369000);
  assert.equal(decide({ ...standard, other_runs_rated_micros_per_second: "2384" }).at, T0 + 159000);
  assert.equal(decide(standard, { cap: 500000, guard: 300000 }).at, T0 + 75000);
  assert.equal(decide({ ...standard, rates: [] }).action, "refuse_step");
});

test("a newer room reading can tighten or extend on the same cut but a stale revision cannot", async t => {
  const { watch, host, timer, commands } = await setup(t);
  const watcher = await watch();
  let value = 1000000;
  let revision = 6;
  host.readRoom = async request => ({ ...reading(request, value), room_revision: revision });
  await watcher.refresh(runId);
  value = 0;
  await watcher.refresh(runId);
  assert.deepEqual(await commands(), []);
  revision = 7;
  await watcher.refresh(runId);
  assert.deepEqual(await commands(), ["resource_release"]);
  await timer.advance(370000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("a create with a short positive deadline must still release when its interval lands before the next scan", async t => {
  const { store, claim, host, watch, timer, commands, open } = await setup(t, { count: 0 });
  host.readRoom = async request => reading(request, 255000, "5000");
  await watch();
  const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: "short-lived" } }) }, store, claim, "example");
  assert.equal((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "short" })).ok, true);
  await open("short-lived");
  await timer.advance(1000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("an unrelated arrival cannot inherit a candidate's long deadline", async t => {
  const { store, claim, watch, open, host, commands, timer } = await setup(t, { count: 0 });
  const watcher = await watch();
  const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: "created" } }) }, store, claim, "example");
  assert.equal((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "start" })).ok, true);
  await open("unrelated");
  host.readRoom = async () => ({ status: "unavailable" });
  await watcher.refresh(runId);
  await timer.advance(2000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("a tighter cut interrupts a pending GPU create before its interval appears", async t => {
  const { store, host, claim, watch, commands, observe, clock } = await setup(t, { count: 0 });
  let notify;
  host.subscribe = refresh => { notify = refresh; };
  await watch();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const guarded = gpuGuard({ create: async (_, context) => { started.resolve(context.signal); return finish.promise; } },
    store, claim, "example");
  const result = guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "pending" });
  const signal = await started.promise;
  try {
    await observe();
    host.readRoom = async request => {
      assert.equal(request.resources[0].state, "starting");
      return reading(request, 0);
    };
    await notify(runId);
    assert.deepEqual(await commands(), ["resource_release"]);
    assert.equal(signal.aborted, true);
  } finally {
    finish.resolve({ ok: false, error: { code: "aborted", message: "Stopped" } });
    await result;
  }
  await store.release(claim, { wakeAt: clock.now });
  await store.runs.wake(runId);
  assert.deepEqual(await store.runs.claimable(), []);
  await observe();
  host.readRoom = async request => reading(request);
  await notify(runId);
  assert.deepEqual(await store.runs.claimable(), [runId]);
});

test("restart without a room adapter keeps the original release instant", async t => {
  const { store, watch, clock, timer, commands } = await setup(t);
  await (await watch()).stop();
  clock.now += 53000;
  const recovery = await watchGpuDeadlines(store, undefined, timer);
  t.after(() => recovery.stop());
  assert.deepEqual(await commands(), []);
  await timer.advance(1000);
  assert.deepEqual(await commands(), ["resource_release"]);
});
