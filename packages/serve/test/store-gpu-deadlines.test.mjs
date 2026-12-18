import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";
import { raw } from "./store-target.mjs";
import { gpuDeadline, gpuDecision } from "../dist/gpu-room.js";
import { gpuGuard, watchGpuDeadlines } from "../dist/gpu-deadline.js";
import { releasePending, releaseStart } from "../dist/balance-release.js";
import { sameResource } from "../dist/store/balance-control.js";
import { intervalWrites } from "../dist/workspace/computer-intervals.js";
import { sampleTime } from "../dist/usage-sampler.js";
import { liveUsageOverStore } from "../dist/run-usage.js";
import { computePriceEnvOf } from "../dist/compute-cost.js";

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

async function setup(t, { count = 1, cap = 10, at = T0 } = {}) {
  const fixture = await storeOn(t, { clock: { now: at } });
  const { store, clock, file } = fixture;
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" },
    { body: { host_scope: scope, features: { live_usage_v1: true, turn_budget_v1: true }, max_cost_usd: cap } });
  const claim = await store.claim(runId, "runner-a", { leaseMs: 3600000 });
  const { turnId } = await store.usageSnapshots.head(runId);
  const open = async (providerId, gpuCount = 1, gpuType = "h100") => store.computerIntervals.opened({
    runId, provider: "example", providerId, startedAt: clock.now, kind: "sandbox",
    gpuType, gpuCount, cpus: 2, memoryMb: 1024, diskGb: null,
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
  return { ...fixture, tx, claim, turnId, timer, open, observe, watch, commands, host };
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
  const { tx, store, clock, observe, host } = await setup(t);
  const { request } = await store.gpuDeadlines.reconcile(runId, releaseStart());
  const prior = JSON.parse((await tx.get("SELECT value FROM settings WHERE key = ?", "gpu-deadline." + runId)).value);
  const saved = { ...prior, state: "released", at: T0, sequence: request.usage_sequence, id: "release", revision: 5 };
  await tx.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify(saved), "gpu-deadline." + runId);
  clock.now += 1000;
  await store.computerIntervals.ended("example", "gpu-0", clock.now);
  await observe(["browser_time", "compute_time"]);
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
  await observe();
  assert.deepEqual(await store.runs.claimable(), []);
  const changed = (await store.gpuDeadlines.reconcile(runId, releaseStart())).request;
  await store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, { request: changed, room: reading(changed) });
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
    resource: { ...resource, id: "gpu-other" }, billingStoppedAt: clock.now,
  }), timer);
  assert.equal((await store.computerIntervals.forRun(runId))[0].endedAt, null);
  assert.deepEqual(await store.runs.claimable(), []);
  await releasePending(store, async ({ resource }) => ({
    resource: { ...resource, startedAt: T0 - 1 }, billingStoppedAt: clock.now,
  }), timer);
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
  const cpu = await store.claim(runId, "cpu", { leaseMs: 30000 });
  await observe();
  await store.release(cpu, { wakeAt: clock.now });
  await store.runs.wake(runId);
  assert.deepEqual(await store.runs.claimable(), [runId]);
});

test("the guarded provider sees no call for a refused, unpriced or unavailable start", async t => {
  const { store, watch, host, claim, timer, commands } = await setup(t, { count: 0 });
  const calls = [];
  const vendor = { create: async (...args) => { calls.push(args); return { ok: true, value: { id: "made" } }; } };
  const missing = gpuGuard(vendor, {}, claim, "example");
  assert.equal((await missing.create({ gpu: { type: "h100", count: 1 } }, { requestId: "none" })).ok, false);
  const provider = gpuGuard(vendor, store, claim, "example");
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

test("restart preserves the deadline and backs off when the store clock lags", async t => {
  const { store, watch, clock, timer, commands } = await setup(t);
  await (await watch()).stop();
  const delays = [];
  const skew = { ...timer, now: () => T0 + 60000, setTimeout: (_, ms) => delays.push(ms) };
  await (await watchGpuDeadlines(store, undefined, skew)).stop();
  assert.equal(delays[0], 250);
  clock.now += 53000;
  const recovery = await watchGpuDeadlines(store, undefined, timer);
  t.after(() => recovery.stop());
  assert.deepEqual(await commands(), []);
  await timer.advance(1000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

for (const replace of [false, true]) test("late success is released once after " + (replace ? "a replacement claim" : "abort"), async t => {
  const { store, claim, host, watch, timer, open, commands, clock, observe, tx } = await setup(t, { count: 0 });
  host.readRoom = async request => reading(request, 255000, "5000");
  const watcher = await watch();
  const guarded = gpuGuard({ async create(_, { signal }) {
    await timer.advance(1000);
    assert.ok(signal.aborted);
    await store.release(claim, { wakeAt: clock.now });
    if (replace) {
      await store.runs.wake(runId);
      await observe();
      await watcher.refresh(runId);
      assert.ok(await store.claim(runId, "replacement", { leaseMs: 30000 }));
    }
    return { ok: true, value: { id: "late" } };
  } }, store, claim, "example");
  const result = await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "first" });
  await open(result.value.id);
  await watcher.refresh(runId);
  await watcher.refresh(runId);
  assert.deepEqual(await commands(), ["resource_release", "resource_release"]);
  const row = await tx.get("SELECT value FROM settings WHERE key = ?", "gpu-deadline." + runId);
  assert.equal(JSON.parse(row.value).state, "released");
  const calls = [];
  await releasePending(store, async ({ resource }) => {
    calls.push(resource.id);
    return { resource, billingStoppedAt: clock.now };
  }, timer);
  assert.deepEqual(calls, ["late"]);
  assert.equal((await store.computerIntervals.forRun(runId))[0].endedAt, clock.now);
});

for (const ended of [false, true]) test("a missing interval cannot hide a paid GPU at " + (ended ? "run end" : "expiry"), async t => {
  const { store, claim, watch, clock, timer, commands, host, observe } = await setup(t, { count: 0 });
  const watcher = await watch();
  const provider = gpuGuard({ create: async () => ({ ok: true, value: { id: "paid" } }) }, store, claim, "example");
  const result = await provider.create({ gpu: { type: "h100", count: 1 } }, { requestId: "request" });
  const warnings = [];
  const writes = intervalWrites({ computerIntervals: { async opened() { throw new Error("write failed"); } } },
    line => warnings.push(line), timer.now);
  await writes.opened("example", result.value.id, runId, "sandbox", { gpuType: "h100", gpuCount: 1 });
  assert.match(warnings[0], /write failed/);
  assert.deepEqual(await store.computerIntervals.forRun(runId), []);
  await watcher.stop();
  const purge = () => store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
  if (ended) {
    await store.runs.update(claim, { state: "ended", costUsd: 0 });
    await assert.rejects(purge(), { name: "UsageNotFinal" });
    // Even a final usage cut cannot release the provider handle.
    await observe(["journal"]);
    await assert.rejects(purge(), /pending provider releases/);
  } else {
    await observe();
    host.readRoom = async request => reading(request, 1000000);
  }
  await watch();
  if (!ended) {
    await timer.advance(53999);
    assert.deepEqual(await commands(), []);
    await timer.advance(1);
    await store.release(claim);
  }
  assert.deepEqual(await commands(), ["resource_release"]);
  const calls = [];
  const release = async ({ resource }) => {
    calls.push(resource);
    if (calls.length > 1) return { resource, billingStoppedAt: clock.now };
  };
  await releasePending(store, release, timer);
  if (ended) await assert.rejects(purge(), /pending provider releases/);
  await releasePending(store, release, timer);
  await releasePending(store, release, timer);
  assert.deepEqual(calls, Array(2).fill({ provider: "example", id: "paid", kind: "h100", startedAt: T0 }));
  if (ended) await purge();
});

for (const closed of [false, true]) test("a recorded " + (closed ? "closed" : "open") + " interval takes precedence over the create", async t => {
  const { store, claim, clock, timer, open, watch } = await setup(t, { count: 0 });
  await watch();
  const provider = gpuGuard({ create: async () => ({ ok: true, value: { id: "paid" } }) }, store, claim, "example");
  const result = await provider.create({ gpu: { type: "h100", count: 1 } }, { requestId: "request" });
  clock.now += 500;
  await open(result.value.id);
  if (closed) await store.computerIntervals.ended("example", result.value.id, clock.now);
  await timer.advance(53500);
  const calls = [];
  await releasePending(store, async ({ resource }) => {
    calls.push(resource);
    return { resource, billingStoppedAt: clock.now };
  }, timer);
  assert.deepEqual(calls, closed ? [] : [{ provider: "example", id: "paid", kind: "h100", startedAt: T0 + 500 }]);
});

test("GPU classes share the provider key while browser and ordinary computer generations remain distinct", () => {
  const device = { provider: "example", id: "one", kind: "h100", startedAt: T0 };
  const later = { ...device, kind: "H100", startedAt: T0 + 1 };
  assert.ok(sameResource(device, later));
  assert.ok(!sameResource(device, { ...later, id: "two" }));
  assert.ok(!sameResource(device, { ...later, provider: "other" }));
  for (const kind of ["browser", "sandbox", "desktop", "phone", null]) {
    assert.ok(!sameResource(device, { ...later, kind }));
    assert.ok(!sameResource({ ...device, kind }, { ...later, kind }));
  }
});

for (const confirmed of [false, true]) test("late GPU interval after fallback capture " +
  (confirmed ? "after confirmation" : "before confirmation") + " leaves one release and permits purge", async t => {
  const { store, claim, clock, timer, open, watch, commands, observe } = await setup(t, { count: 0 });
  const watcher = await watch();
  const provider = gpuGuard({ create: async () => ({ ok: true, value: { id: "paid" } }) }, store, claim, "example");
  const result = await provider.create({ gpu: { type: "h100", count: 1 } }, { requestId: "request" });
  await timer.advance(54000);
  const stopped = clock.now;
  const calls = [];
  const release = async ({ resource }) => {
    calls.push(resource.id);
    return { resource: { ...resource, startedAt: clock.now }, billingStoppedAt: stopped };
  };
  await store.release(claim);
  if (confirmed) await releasePending(store, release, timer);
  clock.now += 500;
  await open(result.value.id);
  await watcher.refresh(runId);
  assert.deepEqual(await commands(), ["resource_release"]);
  await releasePending(store, release, timer);
  await releasePending(store, release, timer);
  assert.deepEqual(calls, ["paid"]);
  assert.deepEqual(await store.balance.pending(), []);
  const [interval] = await store.computerIntervals.forRun(runId);
  assert.equal(interval.startedAt, T0);
  assert.equal(interval.endedAt, stopped);
  await store.command(runId, { kind: "cancel" });
  const final = await store.claim(runId, "cancel", { leaseMs: 60000 });
  await store.runs.update(final, { state: "ended", costUsd: 0 });
  await observe();
  await store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
});

test("a surviving GPU keeps the shared deadline when a peer closes", async t => {
  const { store, watch, host, timer, commands } = await setup(t, { count: 2 });
  host.readRoom = async request => reading(request, 1000000);
  const watcher = await watch();
  await store.computerIntervals.ended("example", "gpu-0", T0);
  await watcher.refresh(runId);
  await timer.advance(158999);
  assert.deepEqual(await commands(), []);
  await timer.advance(1);
  assert.deepEqual(await commands(), ["resource_release"]);
});

for (const handoff of [false, true]) test(handoff ? "claim fencing releases an unsettled start" : "peer closure keeps an unsettled start in the quote", async t => {
  const { store, claim, commands, observe } = await setup(t, { count: 2 });
  const check = (owner, requestId, request) => store.gpuDeadlines.reconcile(runId, releaseStart(), undefined,
    request && { request, room: reading(request, 1000000) },
    requestId && { epoch: owner.epoch, provider: "example", requestId, type: "h100", count: 1 });
  const first = await check(claim, "first");
  assert.ok((await check(claim, "first", first.request)).allowed);
  await store.computerIntervals.ended("example", "gpu-0", T0);
  if (handoff) {
    await store.computerIntervals.ended("example", "gpu-1", T0);
    await store.release(claim);
    assert.ok(await store.claim(runId, "next", { leaseMs: 30000 }));
    await check();
    assert.deepEqual(await commands(), ["resource_release"]);
  } else {
    await observe();
    await check();
    const { request } = await check(claim, "second");
    assert.deepEqual(request.resources.map(r => r.resource_id), ["gpu-1", "first", "second"]);
    assert.ok(!(await check(claim, "second", request)).allowed);
  }
});

for (const cause of ["abort", "expiry"]) test("pre-dispatch " + cause + " frees the committed candidate", async t => {
  const { store, claim, watch, timer, commands, host } = await setup(t, { count: 0 });
  let calls = 0;
  const provider = gpuGuard({ async create() { calls++; return { ok: false, error: { code: "denied" } }; } }, store, claim, "example");
  await watch();
  const start = signal => provider.create({ gpu: { type: "h100", count: 1 } }, { requestId: "attempt", signal });
  const abort = new AbortController();
  const now = timer.now;
  host.readRoom = async request => {
    if (cause === "abort") abort.abort();
    else timer.now = () => T0 + 54000;
    return reading(request);
  };
  assert.equal((await start(abort.signal)).error.code, "refused");
  assert.equal(calls, 0);
  timer.now = now;
  host.readRoom = async request => reading(request);
  assert.equal((await start()).error.code, "denied");
  assert.equal(calls, 1);
  await timer.advance(54000);
  assert.deepEqual(await commands(), []);
});

test("a definite refusal frees admission but an ambiguous timeout holds it", async t => {
  const { store, claim, watch, timer, commands, observe } = await setup(t, { count: 0 });
  let calls = 0;
  const provider = gpuGuard({ create: async () => ({ ok: false, error: { code: ++calls <= 2 ? "refused" : "timeout" } }) }, store, claim, "example");
  await watch();
  const start = () => provider.create({ gpu: { type: "h100", count: 1 } }, { requestId: "attempt" });
  await start();
  await start();
  assert.equal(calls, 2);
  await timer.advance(54000);
  assert.deepEqual(await commands(), []);
  await observe();
  await start();
  await start();
  assert.equal(calls, 3);
});

for (const [mode, ended] of [
  ["final", true], ["unpriced", false], ["missing initial cut", true], ["no cuts", true],
  ["missing initial cut", false], ["no cuts", false],
]) test("verified release for " + mode + (ended ? " before purge" : " while running"), async t => {
  const { store, watch, claim, commands, timer, open, tx, observe } = await setup(t, { count: 0 });
  await open("unknown", mode === "unpriced" ? null : 1);
  if (ended) {
    // The release samples the closed interval again, even at zero duration.
    const { withEnv } = await import("./support.mjs");
    withEnv(t, {
      AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_EXAMPLE: "0.0001",
      AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_EXAMPLE: "0.00002",
      AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_EXAMPLE_H100: "0.002384",
    });
    await store.runs.update(claim, { state: "ended", costUsd: 0 });
    await observe(["journal"]);
  }
  if (mode === "no cuts") await tx.run("DELETE FROM usage_cuts WHERE run_id = ?", runId);
  if (mode === "missing initial cut") await tx.run("DELETE FROM usage_cuts WHERE run_id = ? AND sequence = 0", runId);
  if (ended) {
    await assert.rejects(store.runs.purge(runId, { meters: null, spend: { usd: 0 } }), /pending provider releases/);
  }
  await watch();
  assert.deepEqual(await commands(), ["resource_release"]);
  if (!ended) await store.release(claim);
  await releasePending(store, async ({ resource }) => ({ resource, billingStoppedAt: T0 }), timer);
  assert.equal((await store.computerIntervals.forRun(runId))[0].endedAt, T0);
  if (ended) {
    assert.equal((await store.runs.get(runId)).state, "ended");
    await store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
    assert.equal((await store.runs.get(runId)).purgedAt, T0);
  }
});

test("GPU admission fences the claim, lease and stop, and counts every device", async t => {
  const { store, tx, claim, clock, open } = await setup(t, { count: 0 });
  await open("pair", 2);
  const check = (epoch, update) => store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, update,
    { epoch, provider: "example", requestId: "new", type: "h100", count: 1 });
  const { request } = await check(claim.epoch);
  assert.equal(request.resources.length, 3);
  const update = { request, room: reading(request, 1000000) };
  assert.equal((await check(claim.epoch + 1)).request, undefined);
  await tx.run("UPDATE runs SET claimed_until = ? WHERE id = ?", clock.now, runId);
  assert.equal((await check(claim.epoch)).request, undefined);
  await tx.run("UPDATE runs SET claimed_until = ? WHERE id = ?", claim.until, runId);
  await tx.run("INSERT INTO commands (run_id, kind, body, created_at) VALUES (?, 'stop', '{}', ?)", runId, T0);
  assert.ok(!(await check(claim.epoch, update)).allowed);
});

for (const [count, type, id = "returned"] of [[2, "h100"], [1, "b300"], [1, "H100"], [1, "h100", "unrelated"]]) {
  test("arrival matches " + count + " " + type + " " + id, async t => {
    const { store, claim, watch, open, host, timer, commands } = await setup(t, { count: 0 });
    const watcher = await watch();
    const provider = gpuGuard({ create: async () => ({ ok: true, value: { id: "returned" } }) }, store, claim, "example");
    assert.equal((await provider.create({ gpu: { type: "h100", count: 1 } }, { requestId: "start" })).ok, true);
    await open(id, count, type);
    host.readRoom = async () => ({ status: "unavailable" });
    await watcher.refresh(runId);
    await timer.advance(2000);
    assert.deepEqual(await commands(), type === "H100" ? [] : ["resource_release"]);
  });
}

test("an unexpected extra GPU cannot delay a nearer deadline", async t => {
  const { host, open, watch, timer, commands } = await setup(t);
  host.readRoom = async request => reading(request, 255000, "5000");
  const watcher = await watch();
  await open("extra");
  await watcher.refresh(runId);
  await timer.advance(1000);
  assert.deepEqual(await commands(), ["resource_release"]);
});

const { context, cases } = JSON.parse(readFileSync(new URL("./fixtures/gpu_room_v1.json", import.meta.url), "utf8"));
assert.equal(Object.keys(cases).length, 20);
assert.equal(context.W_seconds, 50);
for (const [name, { given = {}, request, reading: room, expect }] of Object.entries(cases)) test(name, async t => {
  const observedAt = Date.parse(context.as_of), now = Date.parse(given.now ?? context.as_of);
  const prior = given.persisted;
  const result = gpuDecision(request, room, { now, observedAt, sequence: request.usage_sequence,
    complete: given.cut_complete ?? true, validUntil: observedAt + 15000,
    cap: given.cap_remaining_micros, guard: given.guard_remaining_micros,
    previous: prior && { revision: prior.room_revision, sequence: prior.usage_sequence, at: observedAt + 1000 * prior.deadline_seconds } });
  const deadline_seconds = result.at === undefined ? undefined : (result.at - observedAt) / 1000;
  const actual = prior ? { deadline_seconds, changed: result.changed,
    ...(result.action === "release" ? { action: "interrupt_and_release_now, no balance stop" } : {}) }
    : { deadline_seconds, decision: result.action, ...(result.action === "allow" ? { deadline_at_offset_seconds: (result.at - now) / 1000 } : {}) };
  const { note, ...expected } = expect;
  assert.equal(JSON.stringify(actual), JSON.stringify(expected));
  if (!prior) return;
  const { store, clock, observe, commands, open } = await setup(t, { count: 0, at: observedAt });
  await open("gpu-0", 1, "H100");
  await observe(["journal", "tools"]);
  const apply = async reading => {
    const check = update => store.gpuDeadlines.reconcile(runId, releaseStart(), undefined, update);
    const { request } = await check();
    return request ? check({ request, room: reading }) : check();
  };
  const first = await apply(cases.own_h100_alone.reading);
  assert.equal(first.alarm.at, observedAt + prior.deadline_seconds * 1000);
  await observe(["journal"], given.cut_complete ?? true);
  clock.now = now;
  const after = await apply(room);
  if (expect.action) assert.deepEqual(await commands(), ["resource_release"]);
  else assert.equal(after.alarm.at, observedAt + expect.deadline_seconds * 1000);
});


test("a release between admission commit and return prevents provider dispatch", async t => {
  const { store, claim, watch, observe, host, commands } = await setup(t, { count: 0 });
  const watcher = await watch();
  const reconcile = store.gpuDeadlines.reconcile;
  store.gpuDeadlines.reconcile = async (...args) => {
    const result = await reconcile(...args);
    if (result.allowed) {
      await observe();
      host.readRoom = async request => reading(request, 0);
      await watcher.refresh(runId);
    }
    return result;
  };
  let sends = 0;
  const guarded = gpuGuard({ async create() { sends++; return { ok: false, error: { code: "denied" } }; } }, store, claim, "example");
  const result = await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "race" });
  assert.deepEqual(await commands(), ["resource_release"]);
  assert.equal(sends, 0);
  assert.equal(result.error.code, "refused");
});

test("a GPU that ended before the first scan frees the next admission", async t => {
  const { store, claim, watch, open, clock, timer, commands, observe: observeFresh } = await setup(t, { count: 0 });
  const watcher = await watch();
  let sends = 0;
  const provider = gpuGuard({ async create() {
    return ++sends === 1 ? { ok: true, value: { id: "short" } } : { ok: false, error: { code: "denied" } };
  } }, store, claim, "example");
  const start = requestId => provider.create({ gpu: { type: "h100", count: 1 } }, { requestId });
  await start("first");
  await open("short");
  await store.computerIntervals.ended("example", "short", clock.now);
  await watcher.refresh(runId);
  await observeFresh();
  await start("next");
  assert.equal(sends, 2);
  await timer.advance(54000);
  assert.deepEqual(await commands(), []);
});

for (const [provider, type, match] of [
  ["lambda", "H100-SXM", true], ["lambda", "H100-PCIe", true],
  ["example", "H100-SXM", false], ["lambda", "H100-other", false],
]) test("a requested H100 and a delivered " + type + " from " + provider, async t => {
  const { store, claim, watch, host, timer, commands } = await setup(t, { count: 0 });
  if (provider === "lambda") host.readRoom = async request => lambdaQuote(request);
  const watcher = await watch();
  const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: "made" } }) }, store, claim, provider);
  assert.ok((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "start" })).ok);
  await store.computerIntervals.opened({ provider, providerId: "made", runId, startedAt: T0, kind: "sandbox",
    gpuType: type, gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null });
  host.readRoom = async () => ({ status: "unavailable" });
  await watcher.refresh(runId);
  await timer.advance(2000);
  assert.deepEqual(await commands(), match ? [] : ["resource_release"]);
});

for (const answer of ["fresh", "same", "older", "unavailable", "stalled", "superseded"]) test("combined room refresh: " + answer, async t => {
  const { store, claim, watch, clock, host, observe, tx } = await setup(t);
  const deadline = async () => JSON.parse((await tx.get("SELECT value FROM settings WHERE key = ?", "gpu-deadline." + runId)).value).at;
  const requests = [];
  // One dollar per minute, a ten-dollar allowance. The release window is 50 seconds.
  const quote = (request, revision, micros) => ({ ...reading(request, micros, "16666.666666666666"), room_revision: revision });
  host.readRoom = async request => {
    if (request.resources.length === 1) return quote(request, 8, 10_000_000);
    requests.push(request);
    if (request.refresh_after_revision == null) return quote(request, 8, 10_000_000);
    if (answer === "superseded") { await observe(); return quote(request, 9, 5_000_000); }
    if (answer === "stalled") return new Promise(() => {});
    if (answer === "unavailable") return { status: "unavailable" };
    return answer === "fresh" ? quote(request, 9, 5_000_000) : quote(request, answer === "older" ? 7 : 8, 10_000_000);
  };
  const watcher = await watch();
  const original = await deadline();
  assert.equal(original, T0 + 550000);
  clock.now += 300000;
  await observe();
  await watcher.refresh(runId);
  assert.equal(await deadline(), original);
  let sends = 0;
  const guarded = gpuGuard({ async create() { sends++; return { ok: true, value: { id: "second" } }; } }, store, claim, "example");
  const start = () => guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "new" });
  // Keep the event loop alive while the host ignores cancellation.
  const timeout = setTimeout(() => assert.fail("refresh did not return"), 10000);
  const result = await start().finally(() => clearTimeout(timeout));
  assert.deepEqual(requests.map(r => r.refresh_after_revision), [undefined, 8]);
  assert.deepEqual(requests[1].resources, requests[0].resources);
  assert.equal(requests[1].resources.length, 2);
  if (answer !== "fresh") {
    assert.equal(sends, 0);
    assert.equal(result.error.code, "refused");
    assert.match(result.error.message, /retry/i);
    assert.equal(await deadline(), original);
    host.readRoom = async request => quote(request, 9, 5_000_000);
    assert.ok((await start()).ok, "a new quote may retry the unsent start");
  }
  assert.equal(sends, 1);
  const stop = await deadline();
  assert.equal(stop, T0 + 400000);
  const spentUsd = 5 + 2 * ((stop - clock.now) / 1000 + 50) / 60;
  assert.ok(spentUsd <= 10);
});

test("two concurrent starts cannot both consume one room revision", async t => {
  const { store, claim, host, watch } = await setup(t);
  const together = Promise.withResolvers();
  let reads = 0, sends = 0;
  host.readRoom = async request => {
    if (request.refresh_after_revision === undefined) return reading(request);
    if (++reads === 2) together.resolve();
    await together.promise;
    return { ...reading(request, 250000), room_revision: request.refresh_after_revision + 1 };
  };
  await watch();
  const guarded = gpuGuard({ async create() { sends++; return { ok: true, value: { id: "made" } }; } }, store, claim, "example");
  const results = await Promise.all(["left", "right"].map(requestId =>
    guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId })));
  assert.equal(reads, 2);
  assert.equal(sends, 1);
  assert.equal(results.filter(r => r.ok).length, 1);
});

test("deadline recovery requires release support even without a new GPU host", async t => {
  const { serve, startServe, scratch, FAUX } = await import("./support.mjs");
  const fresh = await serve(t, { runner: false });
  assert.equal(await fresh.store.gpuDeadlines.recovering(), false);
  const { store, watch, clock, commands } = await setup(t);
  await (await watch()).stop();
  clock.now += 55000;
  await assert.rejects(startServe({ data: await scratch(t), port: 0, faux: FAUX, openStore: async () => new Proxy(store, {
    get(target, key) {
      if (key === "close") return async () => {};
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) }).then(server => server.close()), /GPU deadlines require confirmed provider release/);
  await watch();
  assert.deepEqual(await commands(), ["resource_release"]);
});

test("a complete observation during boot may shorten but never extend the deadline", async t => {
  const { store, claim, host, watch, observe, tx, open } = await setup(t, { count: 0 });
  const watcher = await watch();
  const deadline = async () => JSON.parse((await tx.get("SELECT value FROM settings WHERE key = ?", "gpu-deadline." + runId)).value).at;
  const boot = Promise.withResolvers(), started = Promise.withResolvers();
  const guarded = gpuGuard({ create: () => { started.resolve(); return boot.promise; } }, store, claim, "example");
  const create = guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "boot" });
  await started.promise;
  const initial = await deadline();
  const revise = async cash => {
    host.readRoom = async request => reading(request, cash);
    await observe();
    await watcher.refresh(runId);
    return deadline();
  };
  assert.equal(await revise(500000), initial);
  assert.ok(await revise(200000) < initial);
  boot.resolve({ ok: true, value: { id: "made" } });
  assert.equal((await create).ok, true);
  await open("made");
  assert.ok(await revise(500000) > initial);
});

function lambdaQuote(request) {
  return { ...reading(request, 400090, "1000"), other_runs_rated_micros_per_second: "1000",
    rates: [["h100", "1000"], ["h100-sxm", "3000.875"], ["h100-pcie", "2000"]]
      .map(([name, rate]) => ({ class: name, rated_micros_per_second: rate })) };
}

function gpuPrices(gpuType, rate) {
  return [{ resource: "vcpu", gpuType: null, perSecond: 2, rate: 0 },
    { resource: "memory", gpuType: null, perSecond: 1, rate: 0 },
    ...(rate === undefined ? [] : [{ resource: "gpu", gpuType, perSecond: 1, rate: Number(rate) }])];
}

test("an alias reserves the highest variant in whole micros and refuses at the deadline", () => {
  const request = { usage_sequence: 7, resources: [{ provider: "lambda", class: "h100", state: "starting" }] };
  const cut = { now: T0, observedAt: T0, sequence: 7, complete: true, validUntil: T0 + 15000, cap: null };
  const quote = lambdaQuote(request);
  // 100 funded seconds at 3000.875 plus sibling burn, including 50 seconds for release.
  assert.deepEqual(gpuDecision(request, quote, cut), { action: "allow", at: T0 + 50000, holdMicros: 300087, changed: true });
  const edge = gpuDecision(request, { ...quote, available_rated_micros: 200044 }, cut);
  assert.equal(edge.at, T0);
  assert.equal(edge.action, "refuse_step");
});

for (const missing of ["h100-sxm", "h100-pcie"]) test("no dispatch when the alias lacks " + missing, async t => {
  const { store, claim, host, watch } = await setup(t, { count: 0 });
  host.readRoom = async request => {
    const quote = lambdaQuote(request);
    quote.rates = quote.rates.filter(rate => rate.class !== missing);
    return quote;
  };
  await watch();
  let calls = 0;
  const guarded = gpuGuard({ create: async () => { calls++; return { ok: true, value: { id: "made" } }; } }, store, claim, "lambda");
  const result = await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "alias" });
  assert.equal(calls, 0);
  assert.equal(result.error.code, "refused");
});

for (const [type, rate] of [["H100-SXM", "0.003000875"], ["H100-PCIe", "0.002"], ["H100-other", "0.005"], ["H100-unpriced", undefined]]) {
  test("a generic Lambda hold covers delivery of " + type, async t => {
    const { store, claim, host, clock, watch, tx, commands, observe, timer } = await setup(t, { count: 0 });
    host.readRoom = async request => lambdaQuote(request);
    const watcher = await watch();
    const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: "private-machine" } }) }, store, claim, "lambda");
    const result = await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "alias" });
    assert.ok(result.ok);
    const deadline = async () => JSON.parse((await tx.get("SELECT value FROM settings WHERE key = ?", "gpu-deadline." + runId)).value).at;
    const at = await deadline();
    // 100 funded seconds, including 50 seconds to release. The other run uses 1000/s.
    assert.equal(at, T0 + 50000);
    assert.ok(((at - T0) / 1000 + 50) * (3000.875 + 1000) <= 400090);
    const providerId = result.value.id;
    const warning = t.mock.method(console, "warn", () => {});
    const unexpected = type === "H100-other" || rate === undefined;
    await store.computerIntervals.opened({ provider: "lambda", providerId, runId, startedAt: T0,
      kind: "sandbox", gpuType: type, gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null });
    assert.deepEqual(await commands(), unexpected ? ["resource_release"] : []);
    const prices = gpuPrices(type, rate);
    await store.computerIntervals.custody(claim, "lambda", providerId, T0, undefined, prices);
    clock.now += 2000;
    await observe();
    host.readRoom = async request => ({ ...reading(request, 1000000), rates: [{ class: type, rated_micros_per_second: "1000" }] });
    await watcher.refresh(runId);
    assert.deepEqual(await commands(), unexpected ? ["resource_release"] : []);
    if (unexpected) {
      assert.match(warning.mock.calls.flatMap(call => call.arguments).join(" "), /unexpected GPU variant/i);
      const resource = (await store.commands(runId, 0))[0].body.resources.find(r => r.id === providerId);
      assert.equal(resource.unexpected_variant, true);
      assert.equal(resource.admitted_hold_micros, 300087);
    } else assert.equal(await deadline(), at);
    const env = { [computePriceEnvOf("gpu", "lambda", type)]: rate,
      AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_LAMBDA: "0", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_LAMBDA: "0" };
    const read = async () => {
      await sampleTime(store, runId, () => clock.now, env, claim.epoch);
      const usage = await liveUsageOverStore(store, runId, clock.now, true);
      if (rate === undefined) {
        assert.ok(usage.missing_sources.includes("compute_time"));
        assert.equal(usage.complete, false);
        assert.equal(usage.final, false);
      }
      return usage.lines.find(l => l.resource === "gpu");
    };
    const line = await read();
    assert.equal(line.provider_micros, rate === undefined ? null : Math.round(Number(rate) * 2000000));
    assert.equal(line.unexpected_variant, unexpected || undefined);
    assert.equal(typeof line.delivery_key, unexpected ? "string" : "undefined");
    assert.equal(line.admitted_hold_micros, unexpected ? 300087 : undefined);
    assert.ok(!JSON.stringify(line).includes(providerId));
    assert.deepEqual(await read(), line);
    if (rate === undefined) {
      const { readTurnLimits } = await import("../dist/store/turn-limits.js");
      await assert.rejects(readTurnLimits(tx, runId), { name: "UsageCutUnavailable" });
      const provider = { create: t.mock.fn(assert.fail) };
      const retry = gpuGuard(provider, store, claim, "lambda");
      assert.equal((await retry.create({ gpu: { type: "h100", count: 1 } }, { requestId: "retry" })).ok, false);
      assert.equal(provider.create.mock.callCount(), 0);
      await store.computerIntervals.custody(claim, "lambda", providerId, T0, clock.now, prices);
      await store.release(claim);
      await releasePending(store, async ({ resource }) => ({ resource, billingStoppedAt: clock.now }), timer);
      await store.command(runId, { kind: "cancel" });
      const end = await store.claim(runId, "cancel", { leaseMs: 60000 });
      await store.runs.update(end, { state: "ended", costUsd: 0 });
      await sampleTime(store, runId, () => clock.now, env);
      await observe(["gateway", "tools", "journal"]);
      const closed = await liveUsageOverStore(store, runId, clock.now, true);
      assert.deepEqual(closed.missing_sources, ["compute_time"]);
      assert.equal(closed.final, false);
      assert.equal(closed.lines.find(l => l.unexpected_variant)?.admitted_hold_micros, 300087);
      await assert.rejects(store.usageSnapshots.checkPurge([runId]), { name: "UsageNotFinal" });
    }
  });
}

for (const [confirmed, type] of [[false, "H100-other"], [true, "H100-other"], [true, "H100-PCIe"]]) {
  test(`late Lambda interval for ${type} ${confirmed ? "after" : "before"} confirmation keeps its admission evidence`, async t => {
    const { store, claim, clock, timer, host, watch, commands } = await setup(t, { count: 0 });
    host.readRoom = async request => lambdaQuote(request);
    await watch();
    const providerId = "late-private";
    const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: providerId } }) }, store, claim, "lambda");
    assert.ok((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "alias" })).ok);
    const prices = gpuPrices(type, 0.002);
    await store.computerIntervals.custody(claim, "lambda", providerId, T0, undefined, prices);
    await timer.advance(50000);
    const stopped = clock.now;
    await store.computerIntervals.custody(claim, "lambda", providerId, T0, stopped, prices);
    await store.release(claim);
    let calls = 0;
    const release = () => releasePending(store, async ({ resource }) => {
      calls++;
      return { resource, billingStoppedAt: stopped };
    }, timer);
    if (confirmed) await release();
    clock.now += 500;
    const warning = t.mock.method(console, "warn", () => {});
    await store.computerIntervals.opened({ provider: "lambda", providerId, runId, startedAt: clock.now,
      kind: "sandbox", gpuType: type, gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null });
    await release();
    assert.deepEqual(await commands(), ["resource_release"]);
    assert.equal(calls, 1);
    const unexpected = type === "H100-other";
    const resource = (await store.commands(runId, 0))[0].body.resources[0];
    assert.equal(resource.closedAt, stopped);
    const env = { [computePriceEnvOf("gpu", "lambda", type)]: "0.002",
      AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_LAMBDA: "0", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_LAMBDA: "0" };
    await sampleTime(store, runId, () => clock.now, env);
    const line = (await liveUsageOverStore(store, runId, clock.now, true)).lines.find(l => l.resource === "gpu");
    assert.equal(line.provider_micros, 100000);
    for (const record of [line, resource]) {
      assert.equal(record.admitted_hold_micros, unexpected ? 300087 : undefined);
      assert.equal(record.unexpected_variant, unexpected || undefined);
    }
    assert.equal(/unexpected GPU variant/i.test(warning.mock.calls.flatMap(c => c.arguments).join(" ")), unexpected);
    assert.ok(!JSON.stringify(line).includes(providerId));
  });
}

test("without protected usage the provider receives an alias request unchanged", async t => {
  const { store } = await storeOn(t, { clock: { now: T0 } });
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {} });
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const spec = { gpu: { type: "h100", count: 1 } }, context = { requestId: "alias" };
  const result = { ok: true, value: { id: "original" } };
  const provider = { create: t.mock.fn(async () => result) };
  assert.equal(await gpuGuard(provider, store, claim, "lambda").create(spec, context), result);
  const image = { image: "daytona-gpu" };
  assert.equal(await gpuGuard(provider, store, claim, "daytona").create(image, context), result);
  assert.deepEqual(provider.create.mock.calls.map(call => call.arguments), [[spec, context], [image, context]]);
  assert.equal(await gpuGuard(provider, store, claim, "daytona").create({ image: "DAYTONA-GPU" }, context), result);
  assert.equal(await store.gpuDeadlines.recovering(), false);
  assert.deepEqual(await store.commands(runId, 0), []);
});

for (const late of [false, true]) test("a missing alias hold requires review on " + (late ? "late" : "immediate") + " delivery", async t => {
  const { turnBudget } = await import("../dist/turn-budget.js");
  const { store, claim, clock, timer, host, watch, observe, tx } = await setup(t, { count: 0 });
  host.readRoom = async request => lambdaQuote(request);
  await watch();
  const providerId = "missing-hold";
  const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: providerId } }) }, store, claim, "lambda");
  assert.ok((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "alias" })).ok);
  const key = "gpu-deadline." + runId;
  const saved = JSON.parse((await tx.get("SELECT value FROM settings WHERE key = ?", key)).value);
  assert.equal(saved.candidate.holdMicros, 300087);
  delete saved.candidate.holdMicros;
  await tx.run("UPDATE settings SET value = ? WHERE key = ?", JSON.stringify(saved), key);
  const errors = t.mock.method(console, "error", () => {});
  const gpuType = "H100-other";
  const prices = gpuPrices(gpuType, 0.002);
  await store.computerIntervals.custody(claim, "lambda", providerId, T0, undefined, prices);
  const open = () => store.computerIntervals.opened({ provider: "lambda", providerId, runId, startedAt: clock.now,
    kind: "sandbox", gpuType, gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null });
  if (!late) await open();
  await timer.advance(50000);
  await store.computerIntervals.custody(claim, "lambda", providerId, T0, clock.now, prices);
  await store.release(claim);
  let deletes = 0;
  await releasePending(store, async ({ resource }) => {
    deletes++;
    return { resource, billingStoppedAt: clock.now };
  }, timer);
  if (late) await open();
  assert.equal(deletes, 1);
  const resource = (await store.commands(runId, 0))[0].body.resources[0];
  assert.equal(resource.closedAt, clock.now);
  const [interval] = await store.computerIntervals.forRun(runId);
  assert.equal(interval.gpuType, gpuType);
  assert.equal(interval.gpuCount, 1);
  await store.command(runId, { kind: "cancel" });
  const final = await store.claim(runId, "cancel", { leaseMs: 60000 });
  await store.runs.update(final, { state: "ended", costUsd: 0 });
  const env = { [computePriceEnvOf("gpu", "lambda", gpuType)]: "0.002",
    AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_LAMBDA: "0", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_LAMBDA: "0" };
  await sampleTime(store, runId, () => clock.now, env);
  await observe(["gateway", "tools", "journal"]);
  const usage = await liveUsageOverStore(store, runId, clock.now, true);
  const line = usage.lines.find(l => l.resource === "gpu");
  assert.equal(line.provider_micros, 100000);
  for (const evidence of [resource, line]) {
    assert.equal(evidence.unexpected_variant, true);
    assert.equal(Object.hasOwn(evidence, "admitted_hold_micros"), false);
  }
  assert.match(errors.mock.calls.flatMap(c => c.arguments).join(" "), /missing.*hold/i);
  const { cut } = await store.usageSnapshots.latest(runId, clock.now);
  const { turn_budget } = turnBudget(cut, 10);
  assert.equal(turn_budget.turn_spent_micros, 100000);
  assert.equal(turn_budget.cap_remaining_micros, 0);
  assert.equal(usage.complete, false);
  assert.equal(usage.final, false);
  assert.deepEqual(usage.missing_sources, ["compute_time"]);
  assert.deepEqual(await store.runs.timeSources(), []);
  assert.ok((await store.usageSnapshots.page("")).some(row => row.run_id === runId));
  await assert.rejects(store.usageSnapshots.checkPurge([runId]), { name: "UsageNotFinal", missingSources: ["compute_time"] });
});

test("a second alias shares the earlier deadline when computing its own hold", async t => {
  const { store, claim, host, clock, watch, observe } = await setup(t, { count: 0 });
  host.readRoom = async request => ({ ...lambdaQuote(request),
    available_rated_micros: request.resources.length === 1 ? 400090 : 5000000 });
  await watch();
  const start = async (id, gpuType) => {
    const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id } }) }, store, claim, "lambda");
    assert.ok((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: id })).ok);
    await store.computerIntervals.opened({ provider: "lambda", providerId: id, runId, startedAt: clock.now,
      kind: "sandbox", gpuType, gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null });
  };
  await start("first", "h100-sxm");
  clock.now += 10000;
  await observe();
  await start("second", "unexpected");
  const [release] = await store.commands(runId, 0);
  const second = release.body.resources.find(r => r.id === "second");
  assert.equal(second.admitted_hold_micros, 270078); // floor(90 seconds at 3000.875)
});

test("a protected GPU snapshot needs an explicit GPU request before dispatch", async t => {
  const { store, claim } = await setup(t, { count: 0 });
  const provider = { create: t.mock.fn(async () => ({ ok: true, value: { id: "made" } })) };
  const guarded = gpuGuard(provider, store, claim, "daytona");
  for (const image of ["daytona-gpu", "DaYtOnA-GPU", "agentrun-archil-gpu-h100-0123456789ab"]) {
    const answer = await guarded.create({ image }, { requestId: image });
    assert.equal(answer.error?.code, "refused");
    assert.match(answer.error.message, /model and count/);
  }
  assert.equal(provider.create.mock.callCount(), 0);
  assert.ok((await guarded.create({ image: "default" }, { requestId: "cpu" })).ok);
  for (const image of ["xdaytona-gpu", "daytona-gpu-2", " daytona-gpu"]) {
    assert.ok((await guarded.create({ image }, { requestId: image })).ok);
  }
});

for (const gpuType of ["H100-other", null, "H100-SXM"]) test(`a closed ${gpuType} retains evidence after failed inspection`, async t => {
  const { store, claim: first, host, watch, clock, observe } = await setup(t, { count: 0 });
  host.readRoom = async request => lambdaQuote(request);
  const watcher = await watch();
  const provider = "lambda", providerId = "short-lived";
  const { startRunner } = await import("../dist/runner/runner.js");
  const { fauxLoops, STEADY_LEASE, until } = await import("./runner-support.mjs");
  const { createLoop, loops } = fauxLoops({ turns: 1000 });
  await store.release(first);
  const opening = (await store.usageSnapshots.head(runId)).sequence;
  const runner = startRunner({ store, createLoop, name: "next", pollMs: 10, commandPollMs: 10, now: () => clock.now, ...STEADY_LEASE });
  t.after(() => runner.close());
  const claim = await until(() => loops[0]?.claim, "claimed");
  await until(async () => (await store.usageSnapshots.head(runId)).sequence >= opening + 2, "opening time samples");
  const guarded = gpuGuard({ create: async () => ({ ok: true, value: { id: providerId } }) }, store, claim, provider);
  assert.ok((await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "alias" })).ok);
  const inspect = t.mock.method(store.gpuDeadlines, "reconcile", async () => { throw new Error("interrupted"); });
  await store.computerIntervals.opened({ provider, providerId, runId, startedAt: T0,
    kind: "sandbox", gpuType, gpuCount: 1, cpus: 2, memoryMb: 1024, diskGb: null });
  assert.equal(inspect.mock.callCount(), 1);
  inspect.mock.restore();
  const prices = gpuPrices(gpuType, 0.002);
  await store.computerIntervals.custody(claim, provider, providerId, T0, undefined, prices);
  clock.now += 1000;
  await store.computerIntervals.custody(claim, provider, providerId, T0, clock.now, prices);
  await store.computerIntervals.ended(provider, providerId, clock.now);
  await watcher.refresh(runId);
  assert.deepEqual(await store.balance.pending(), []);
  const commands = await store.commands(runId, 0);
  if (gpuType === "H100-SXM") return assert.deepEqual(commands, []);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].takenAt, clock.now);
  const [resource] = commands[0].body.resources;
  assert.equal(resource.closedAt, clock.now);
  assert.equal(resource.unexpected_variant, true);
  assert.equal(resource.admitted_hold_micros, 300087);
  const steer = await store.command(runId, { kind: "steer", body: { text: "Continue." } });
  await until(async () => (await store.commands(runId, steer.id - 1))[0]?.takenAt != null, "next turn");
  assert.deepEqual(loops[0].stopCalls, []);
  assert.equal(loops[0].deps.signal.aborted, false);
  assert.equal((await store.runs.get(runId)).state, "running");
  await store.command(runId, { kind: "stop" });
  await until(async () => (await store.runs.get(runId)).runner === null, "stopped");
  await observe(["gateway", "tools", "journal"]);
  const usage = await liveUsageOverStore(store, runId, clock.now, true);
  assert.equal(usage.final, gpuType !== null);
  const lines = usage.lines.filter(line => line.unexpected_variant);
  assert.equal(lines.length, 1);
  assert.match(lines[0].delivery_key, /^[a-f0-9]{64}$/);
  const { publishModelCost } = await import("./turn-evidence.mjs");
  const cut = await publishModelCost(store, runId, null, iso(clock.now));
  assert.equal(cut.falCostUnknown, true);
  const delivery = cut.lines.filter(line => line.unexpected_variant);
  assert.deepEqual(delivery.map(line => [line.delivery_key, line.admitted_hold_micros]), [[lines[0].delivery_key, 300087]]);
});

test("two attempts share one unexpected GPU delivery limit", async () => {
  const { computeTime } = await import("../dist/usage-time.js");
  const provider = "lambda", providerId = "private-machine";
  const row = { provider, providerId, startedAt: 0, endedAt: 300000, gpuType: "other", gpuCount: 1,
    cpus: 2, memoryMb: 1024, diskGb: null };
  const sample = () => computeTime({ through: 300000, activeEpoch: null,
    env: { [computePriceEnvOf("gpu", provider, "other")]: "0.002384" },
    attempts: [1, 2].map(epoch => ({ epoch, claimedAt: (epoch - 1) * 150000, attempt: epoch })),
    turns: [{ afterEpoch: 0, turnId: "a" }, { afterEpoch: 1, turnId: "b" }],
    holds: [{ provider, providerId, epoch: 1, from: 0, to: 300000, prices: gpuPrices("other", 0.002384) }],
    exceptions: [{ provider, id: providerId, startedAt: 0, unexpected_variant: true, admitted_hold_micros: 300087 }],
  }, [row]).lines.filter(l => l.resource === "gpu");
  const lines = sample();
  assert.deepEqual(lines.map(l => l.providerMicros), [357600, 357600]);
  assert.deepEqual(lines, sample());
  assert.notEqual(lines[0].sourceLineId, lines[1].sourceLineId);
  for (const line of lines) assert.match(line.delivery_key, /^[a-f0-9]{64}$/);
  assert.deepEqual([...new Map(lines.map(l => [l.delivery_key, l.admitted_hold_micros])).values()], [300087]);
});

test("failed preparation with unconfirmed deletion retains the handle through expiry", async t => {
  const { store, claim, timer, clock, watch } = await setup(t, { count: 0 });
  await watch();
  const failure = { ok: false, error: { code: "refused", message: "setup failed", cleanupPendingId: "left" } };
  const guarded = gpuGuard({ create: async () => failure }, store, claim, "example");
  assert.equal(await guarded.create({ gpu: { type: "h100", count: 1 } }, { requestId: "start" }), failure);
  assert.ok(await store.gpuDeadlines.recovering());
  await timer.advance(54000);
  await store.release(claim);
  const released = [];
  await releasePending(store, async ({ resource }) => {
    released.push(resource.id);
    return { resource, billingStoppedAt: clock.now };
  }, timer);
  assert.deepEqual(released, ["left"]);
  assert.deepEqual(await store.balance.pending(), []);
});

test("a GPU deadline still releases during runner drain", { timeout: 120000 }, async t => {
  const { startServe, scratch, FAUX } = await import("./support.mjs");
  const { store, clock, watch } = await setup(t);
  await (await watch()).stop();
  const drain = Promise.withResolvers(), released = Promise.withResolvers();
  const server = await startServe({ data: await scratch(t), port: 0, faux: FAUX, openStore: async () => store,
    balanceHost: { async releaseResource({ resource }) { released.resolve(resource.id); return { resource, billingStoppedAt: clock.now }; } } });
  // Expire only when close waits on the drain, never during unrelated shutdown work.
  const closing = server.close({ then(done) { clock.now += 55000; return drain.promise.then(done); } });
  try { assert.equal(await Promise.race([released.promise, closing]), "gpu-0"); }
  finally { drain.resolve(); await closing; }
});
