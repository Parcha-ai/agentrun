import assert from "node:assert/strict";
import { test } from "node:test";
import { browserTime, computeTime } from "../dist/usage-time.js";
import { BROWSER_CHARGED, BROWSER_SESSION_OPEN, unheldTag } from "../dist/browser-cost.js";
import { BROWSER_SESSION_ENDED } from "../dist/browser-sessions.js";

const env = {
  AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0.0001",
  AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_SAMPLE: "0.00002",
  AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: "0.002384",
  AGENTRUN_BROWSER_USD_PER_HOUR_SAMPLE: "0.36",
};
const prices = [
  { resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.0001 },
  { resource: "memory", gpuType: null, perSecond: 1.5, rate: 0.00002 },
  { resource: "gpu", gpuType: "fast", perSecond: 1, rate: 0.002384 },
];
const history = {
  activeEpoch: 1,
  holds: [{ provider: "sample", providerId: "test", from: 0, to: 5000, epoch: 1, prices }],
  through: 5000, env, turns: [{ turnId: "a", afterEpoch: 0 }],
  attempts: [{ epoch: 1, attempt: 1, claimedAt: 0, journalFrom: 1, from: "queued" }],
};
const open = {
  runId: "example", provider: "sample", providerId: "test", startedAt: 0, endedAt: null,
  cpus: 2, memoryMb: 1536, gpuType: "fast", gpuCount: 1, diskGb: null, bookedMs: 0,
};
const resources = (lines) => lines.map(line =>
  [line.resource, line.unit, line.quantity, line.providerMicros, line.unheldQuantity, line.openComputers]);

test("the first sample prices open CPU, memory and GPU through five seconds, before settlement", () => {
  const sample = computeTime(history, [open]);
  assert.equal(sample.complete, true);
  assert.deepEqual(resources(sample.lines), [
    ["vcpu", "vcpu_second", "10", 1000, "0", 1],
    ["memory", "gib_second", "7.5", 150, "0", 1],
    ["gpu", "gpu_second", "5", 11920, "0", 1],
  ]);
  const next = computeTime({ ...history, through: 7500 }, [open]);
  assert.deepEqual(resources(next.lines)[0], ["vcpu", "vcpu_second", "15", 1500, "5", 1]);
  assert.equal(sample.lines[0].sourceLineId, next.lines[0].sourceLineId);
  const closed = computeTime({ ...history, through: 22000 }, [{ ...open, endedAt: 7500 }]);
  assert.deepEqual(resources(closed.lines)[0], ["vcpu", "vcpu_second", "15", 1500, "5", 0]);
});

test("a second computer that was never reached costs nothing once it is gone, and the sample is whole; any other with no meter stays incomplete", () => {
  const reading = { ...history, holds: [], through: 9000 };
  const second = { ...open, kind: "offload", gpuType: null, gpuCount: null, endedAt: 5000, connectedAt: null };
  const gone = computeTime(reading, [second]);
  assert.equal(gone.complete, true);
  assert.deepEqual(resources(gone.lines), [
    ["vcpu", "vcpu_second", "10", 0, "10", 0],
    ["memory", "gib_second", "7.5", 0, "7.5", 0],
  ]);
  const others = {
    "still open": { ...second, endedAt: null },
    "reached": { ...second, connectedAt: 1000 },
    "a build that did not keep it": { ...second, connectedAt: undefined },
    "time booked": { ...second, bookedMs: 1 },
    "the run's own computer": { ...second, kind: "sandbox" },
  };
  for (const [name, row] of Object.entries(others)) assert.equal(computeTime(reading, [row]).complete, false, name);
  const beside = computeTime({ ...history, through: 9000 }, [{ ...open, gpuType: null, gpuCount: null, endedAt: 5000 }, { ...second, providerId: "second" }]);
  assert.equal(beside.complete, true);
  assert.deepEqual(resources(beside.lines)[0], ["vcpu", "vcpu_second", "20", 1000, "10", 0]);
});

test("an attachment without saved prices stays incomplete across a settings change", () => {
  const closed = { ...open, endedAt: 5000 };
  for (const rate of ["0.0003", "0"]) {
    const reading = { ...history, env: { ...env, AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: rate,
      AGENTRUN_COMPUTE_USD_PER_GPU_SECOND_SAMPLE_FAST: rate } };
    const missing = computeTime({ ...reading, holds: [{ ...history.holds[0], prices: undefined }] }, [closed]);
    assert.equal(missing.complete, false);
    assert.deepEqual(resources(missing.lines)[0], ["vcpu", "vcpu_second", "10", null, "0", 0]);
    assert.equal(missing.lines[2].providerMicros, null);
    const recorded = computeTime(reading, [closed]);
    assert.equal(recorded.complete, true);
    assert.deepEqual(recorded.lines.map(line => line.providerMicros), [1000, 150, 11920]);
  }
});

test("claims and logical turns have independent identities across restart", () => {
  const turns = [...history.turns, { turnId: "b", afterEpoch: 3 }];
  const attempts = [...history.attempts,
    { epoch: 3, attempt: 2, claimedAt: 2000, journalFrom: 5 },
    { epoch: 5, attempt: 1, claimedAt: 4000, journalFrom: 9 },
  ];
  const sample = computeTime({ ...history, attempts, turns }, [open]);
  const cpu = sample.lines.filter(one => one.resource === "vcpu");
  assert.deepEqual(cpu.map(one => [one.turnId, one.attempt, one.quantity, one.openComputers]), [
    ["a", 1, "4", 0], ["a", 2, "4", 0], ["b", 1, "2", 1],
  ]);
  assert.equal(new Set(cpu.map(one => one.sourceLineId)).size, 3);
});

test("zero work is complete, a missing figure stays unknown, and fractions round only at the group", () => {
  assert.deepEqual(computeTime({ ...history, holds: [] }, []), { complete: true, lines: [] });
  const gap = computeTime(history, [{ ...open, cpus: null }]);
  assert.equal(gap.complete, false);
  assert.equal(gap.lines[0].providerMicros, null);
  assert.equal(gap.lines[0].quantity, null);
  const rows = [1, 2, 3].map(n => ({ ...open, providerId: String(n), cpus: 1, startedAt: 4998 }));
  const holds = rows.map(row => ({ ...history.holds[0], providerId: row.providerId, from: row.startedAt }));
  assert.equal(computeTime({ ...history, holds }, rows).lines[0].providerMicros, 1);
});

const browser = { id: 1, kind: BROWSER_SESSION_OPEN, data: { tag: "session", provider: "sample", opened_at: 1000 } };
const charge = { id: 2, kind: BROWSER_CHARGED, data: {
  tag: "session", tool: "browser", charged_by: "sample", seconds: 3, usd: 0.0003,
} };

test("the live browser estimate covers only the uncharged tail and closes at release", () => {
  const active = browserTime(history, [browser, charge]);
  assert.equal(active.complete, true);
  assert.equal(active.lines[0].quantity, "4");
  assert.equal(active.lines[0].providerMicros, 400);
  const end = { id: 3, kind: BROWSER_SESSION_ENDED, data: {
    tag: "session", provider: "sample", started_at: new Date(1000).toISOString(), ended_at: new Date(4000).toISOString(),
  } };
  const closed = browserTime({ ...history, through: 12000 }, [browser, charge, end]);
  assert.equal(closed.lines[0].quantity, "3");
  assert.equal(closed.lines[0].providerMicros, 300);
  assert.equal(active.lines[0].sourceLineId, closed.lines[0].sourceLineId);
  assert.equal(browserTime(history, [{ ...browser, data: { tag: "session", provider: "sample" } }]).complete, false);
  const race = browserTime(history, [{ ...charge, data: { ...charge.data, tag: unheldTag("other") } }]);
  assert.equal(race.lines[0].absorbed, "create_race");
  assert.equal(race.lines[0].billable, false);
});

import { runnerLedger } from "../dist/runner/runner-ledger.js";

const handoff = { ...history, through: 20000,
  attempts: [...history.attempts, { epoch: 3, attempt: 2, claimedAt: 10000, journalFrom: 5 }],
  turns: [...history.turns, { turnId: "b", afterEpoch: 1 }],
};
const paid = { ...charge, data: { ...charge.data, seconds: 9, usd: 0.0009 } };

for (const cap of [undefined, 1]) test(`the browser tail draws on the ${cap ? "run cap" : "new turn guard"} before settlement`, async () => {
  const live = browserTime(handoff, [browser, paid]);
  const usage = ratedTurn({ turnId: "b", lines: live.lines, unmatched: [] });
  let row;
  const settings = { get: async () => row, putIfAbsent: async (_, value) => (row ??= value),
    replaceIf: async (_, old, value) => row === old && Boolean(row = value) };
  const ledger = runnerLedger({ settings, commands: async () => [] }, { runId: "r", epoch: 3 },
    cap, undefined, undefined, async () => ({ turnId: "b", spentUsd: usage.turnMicros / 1e6,
      earlierUsd: usage.earlierMicros / 1e6, heldUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 })).over(undefined);
  const admit = holdUsd => ledger.admit({ id: "next", name: "job", basis: "quote", holdUsd });
  const room = cap ? 0.9981 : 999.999;
  await assert.rejects(admit(room + 0.000001), { name: "CapRefusal" });
  await admit(room);
  assert.equal(usage.runMicros, 1900);
  if (cap === undefined) assert.equal(usage.turnMicros, 1000);
});

test("browser estimates span the handoff until journal entries assign the final charges", () => {
  const split = entries => browserTime(handoff, [browser, ...entries]).lines.map(l =>
    [l.turnId, l.attempt, l.quantity, l.providerMicros]);
  const expected = [["a", 1, "9", 900], ["b", 2, "10", 1000]];
  for (const entries of [[], [charge], [paid]]) assert.deepEqual(split(entries), expected);
  const minimum = { ...browser, data: { ...browser.data, price: { usdPerHour: 0.36, minimumS: 20 } } };
  const estimate = browserTime(handoff, [minimum, charge]);
  assert.equal(estimate.lines.reduce((total, line) => total + line.providerMicros, 0), 2000);
  const end = { id: 6, kind: BROWSER_SESSION_ENDED, data: { tag: "session", provider: "sample",
    started_at: new Date(1000).toISOString(), ended_at: new Date(20000).toISOString() } };
  const last = { id: 5, kind: BROWSER_CHARGED, data: { ...charge.data, seconds: 10, usd: 0.001 } };
  assert.deepEqual(split([paid, last, end]), expected);
  assert.deepEqual(split([{ ...paid, id: 5 }, { ...last, id: 6 }, { ...end, id: 7 }]), [["b", 2, "19", 1900]]);
});

import { sampleTime, startTimeSampler } from "../dist/usage-sampler.js";

function driver() {
  const samples = [];
  const events = new Map();
  let epoch = 1, sequence = 0, now = 0, race = false;
  const clock = {
    now: () => now,
    setTimeout(fn, ms) { events.set(now + ms, fn); return now + ms; },
    clearTimeout(handle) { events.delete(handle); },
    async advance(to) {
      while (events.size && Math.min(...events.keys()) <= to) {
        now = Math.min(...events.keys());
        const fn = events.get(now);
        events.delete(now);
        await fn();
      }
      now = to;
    },
  };
  const store = {
    runs: {
      get: async () => ({ epoch }),
      launch: async () => ({ body: { features: { live_usage_v1: true } } }),
    },
    runAttempts: { forRun: async () => history.attempts },
    computerIntervals: { forRun: async () => [{ ...open, endedAt: epoch === 1 ? null : now }] },
    snapshot: fn => fn(store),
    usageSnapshots: {
      computeHolds: async () => history.holds,
      prepareBrowser: async () => {}, pendingTime: async () => undefined, browserEntries: async () => [browser],
      head: async () => ({ turnId: "a", sequence }),
      turns: async () => history.turns,
      async recordTimeSample(sample) {
        if (race) { sequence++; race = false; now++; return "stale"; }
        assert.equal(sample.revision, sequence + 1);
        assert.equal(sample.claimEpoch, epoch);
        sequence++;
        samples.push(sample);
        return "stored";
      },
    },
  };
  return { clock, samples, store, release() { epoch++; }, race() { race = true; } };
}

test("a claim samples both sources immediately, every five seconds, and under the new epoch at release", async () => {
  const d = driver();
  await d.clock.advance(1000);
  const sampler = await startTimeSampler(d.store, { runId: "example", epoch: 1 }, d.clock, env, assert.fail);
  assert.equal(d.samples.length, 2);
  await d.clock.advance(5999);
  assert.equal(d.samples.length, 2);
  await d.clock.advance(11000);
  assert.deepEqual(d.samples.map(s => s.revision), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(d.samples.slice(-2).map(s => s.source), ["compute_time", "browser_time"]);
  assert.equal(d.samples[4].lines[0].quantity, "22");
  assert.equal(d.samples[5].lines[0].quantity, "10");
  d.release();
  await sampler.finish();
  assert.equal(d.samples[6].claimEpoch, 2);
  assert.equal(d.samples[6].lines[0].openComputers, 0);
  await d.clock.advance(40000);
  assert.equal(d.samples.length, 8);
});

test("a superseded predecessor forces a new observation, a lost producer publishes nothing", async () => {
  const d = driver();
  await d.clock.advance(5000);
  d.race();
  await sampleTime(d.store, "example", d.clock.now, env, 1);
  assert.equal(d.samples[0].revision, 2);
  assert.equal(d.samples[0].observedThrough, new Date(5001).toISOString());
  assert.equal(d.samples[0].lines[0].quantity, "10.002");
  d.release();
  await sampleTime(d.store, "example", d.clock.now, env, 1);
  assert.equal(d.samples.length, 2);
});

test("a scope without pinned live usage never starts a sampler", async () => {
  const d = driver();
  d.store.runs.launch = async () => ({ body: { host_scope: {} } });
  const sampler = await startTimeSampler(d.store, { runId: "example", epoch: 1 }, d.clock, env, assert.fail);
  await d.clock.advance(60000);
  await sampler?.finish();
  assert.equal(d.samples.length, 0);
});

test("a source read taking 15 seconds cannot publish a fresh complete sample", async () => {
  const d = driver();
  await d.clock.advance(5000);
  d.store.computerIntervals.forRun = async () => {
    await d.clock.advance(20000);
    return [open];
  };
  await sampleTime(d.store, "example", d.clock.now, env, 1);
  assert.equal(d.samples[0].complete, false);
  assert.equal(d.samples[0].observedThrough, new Date(5000).toISOString());
  assert.equal(d.samples[1].observedThrough, new Date(20000).toISOString());
});

test("a new runner keeps sampling parked resources without claiming the run", async () => {
  const d = driver();
  d.store.runs.timeSources = async () => [{ runId: "example", epoch: 1 }];
  const { watchReleasedTime } = await import("../dist/usage-sampler.js");
  const stop = watchReleasedTime(d.store, d.clock, env, assert.fail);
  await d.clock.advance(10000);
  assert.deepEqual(d.samples.filter(s => s.source === "compute_time").map(s => s.lines[0].quantity), ["10", "20"]);
  d.release();
  await d.clock.advance(15000);
  assert.equal(d.samples.length, 4);
  stop();
  await d.clock.advance(30000);
  assert.equal(d.samples.length, 4);
});

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";

test("a parked browser and computer stay discoverable with escaped launch text, until each closes", async t => {
  const { withEnv } = await import("./support.mjs");
  withEnv(t, env);
  const { store, file, clock } = await storeOn(t);
  const runId = "example";
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start.\u0000\ud800" }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" },
    features: { live_usage_v1: true },
  } });
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  const journal = store.journal(claim);
  const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry(BROWSER_SESSION_OPEN, { ...browser.data, opened_at: clock.now }),
  ], BACKGROUND_CONTEXT);
  assert.deepEqual(await store.runs.timeSources(), []);
  await store.release(claim, { state: "parked" });
  await store.close();
  const other = (await storeOn(t, { clock, file })).store;
  const epoch = (await other.runs.get(runId)).epoch;
  assert.deepEqual(await other.runs.timeSources(), [{ runId, epoch }]);
  await other.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: clock.now });
  await other.command(runId, { kind: "steer", body: { content: "Continue." } });
  const continued = await other.claim(runId, "next", { leaseMs: 30000 });
  const next = other.journal(continued);
  await commitWrites(next, [{ type: "entry", value: { id: await next.mintId(), conversationId: 1,
    kind: BROWSER_SESSION_ENDED, data: { tag: "session", provider: "sample", ended_at: new Date(clock.now).toISOString() } } }], BACKGROUND_CONTEXT);
  assert.equal((await other.usageSnapshots.head(runId)).sequence, 2);
  await other.release(continued, { state: "parked" });
  assert.equal((await other.runs.timeSources()).length, 1);
  await other.computerIntervals.ended("sample", "test", clock.now);
  assert.equal((await other.usageSnapshots.head(runId)).sequence, 4);
  assert.deepEqual(await other.runs.timeSources(), []);
});

test("cumulative readings replace open time in the real store and fence the old runner", async t => {
  const { store, file, clock } = await storeOn(t);
  const runId = "example";
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" },
    features: { live_usage_v1: true },
  } });
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: clock.now });
  await store.computerIntervals.custody(claim, "sample", "test", clock.now, undefined, prices);
  const now = () => clock.now;
  const usage = store.usageSnapshots;
  clock.now += 5000;
  await sampleTime(store, runId, now, env, claim.epoch);
  const { cut, missing } = await usage.latest(runId, clock.now);
  assert.equal(cut.sequence, 2);
  assert.deepEqual(missing.sort(), ["gateway", "journal", "tools"]);
  assert.equal(cut.lines.find(l => l.resource === "vcpu").quantity, "10");
  assert.equal(cut.lines.find(l => l.resource === "gpu").providerMicros, 11920);
  await store.computerIntervals.custody(claim, "sample", "test", clock.now - 5000, clock.now, prices);
  await store.release(claim, { state: "parked" });
  clock.now += 5000;
  await sampleTime(store, runId, now, env, claim.epoch);
  assert.equal((await usage.head(runId)).sequence, 2);
  const next = (await storeOn(t, { clock, file, role: "runner" })).store;
  await sampleTime(next, runId, now, env);
  const parked = await usage.cut(runId, 4);
  assert.equal(parked.lines.length, cut.lines.length);
  assert.equal(parked.lines.find(l => l.resource === "vcpu").quantity, "20");
  assert.equal(parked.lines.find(l => l.resource === "gpu").providerMicros, 23840);
  assert.equal(parked.lines[0].turnId, cut.turnId);
  await next.computerIntervals.ended("sample", "test", clock.now);
  assert.equal((await usage.head(runId)).sequence, 6);
  clock.now += 5000;
  await sampleTime(next, runId, now, env);
  const released = await usage.cut(runId, 8);
  assert.equal(released.lines.find(l => l.resource === "vcpu").quantity, "20");
  assert.equal(released.lines.find(l => l.resource === "vcpu").open_computers, 0);
  assert.deepEqual(await usage.cut(runId, 2), cut);
});

test("two producers proposing one source revision reread after a competing commit", async () => {
  const d = driver();
  await d.clock.advance(5000);
  const usage = d.store.usageSnapshots;
  const save = usage.recordTimeSample;
  let race = true;
  usage.recordTimeSample = async sample => {
    if (race) {
      race = false;
      await save({ ...sample, lines: [] });
      await d.clock.advance(6000);
      throw new Error("Usage source revision conflict.");
    }
    return save(sample);
  };
  await sampleTime(d.store, "example", d.clock.now, env, 1);
  assert.equal(d.samples[1].revision, 2);
  assert.equal(d.samples[1].lines[0].quantity, "12");
  assert.equal(d.samples[2].source, "browser_time");
  usage.recordTimeSample = async () => { throw new Error("write failed"); };
  await assert.rejects(sampleTime(d.store, "example", d.clock.now, env, 1), /write failed/);
});

import { fakeClock, fauxLoops, STEADY_LEASE, stores } from "./runner-support.mjs";
import { startRunner } from "../dist/runner/runner.js";

for (const state of ["parked", "ended"]) {
  test("the runner publishes both sources again after the transition to " + state, async t => {
    const clock = fakeClock(1_800_000_000_000);
    const { server, runners: [store] } = await stores({ time: clock.now });
    const runId = "time-run";
    await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
      title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
      host_scope: { source: "sample", kind: "session", id: "one", version: "1" },
      features: { live_usage_v1: true },
    } });
    const samples = [];
    const finished = Promise.withResolvers();
    const save = store.usageSnapshots.recordTimeSample;
    store.usageSnapshots.recordTimeSample = async sample => {
      const result = await save(sample);
      if (result === "stored") samples.push(sample);
      if (samples.length === 4) finished.resolve();
      return result;
    };
    const { createLoop, loops } = fauxLoops({ turns: 0, park: state === "parked" });
    const runner = startRunner({ store, createLoop, clock, ...STEADY_LEASE, name: "sampler" });
    t.after(() => runner.close());
    await finished.promise;
    const final = await server.runs.get(runId);
    assert.equal(final.state, state);
    assert.notEqual(final.epoch, loops[0].claim.epoch);
    assert.deepEqual(samples.map(s => [s.source, s.claimEpoch]), [
      ["compute_time", loops[0].claim.epoch], ["browser_time", loops[0].claim.epoch],
      ["compute_time", final.epoch], ["browser_time", final.epoch],
    ]);
  });
}

test("a released-resource poll runs on its own timer, independently of claim deadlines, until close", async t => {
  const { runners: [store] } = await stores();
  const clock = fakeClock();
  const releasedTimeTimer = fakeClock();
  let polls = 0;
  store.runs.timeSources = async () => { polls++; return []; };
  const { createLoop } = fauxLoops();
  const runner = startRunner({ store, createLoop, clock, releasedTimeTimer, ...STEADY_LEASE, name: "poller" });
  t.after(() => runner.close());
  clock.advance(5000);
  releasedTimeTimer.advance(4999);
  assert.equal(polls, 0);
  releasedTimeTimer.advance(1);
  assert.equal(polls, 1);
  await runner.close();
  releasedTimeTimer.advance(5000);
  assert.equal(polls, 1);
});

async function measuring(t, leaseMs = 30000) {
  const { store, file, clock } = await storeOn(t);
  const runId = open.runId;
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  const claim = await store.claim(runId, "runner", { leaseMs });
  const journal = store.journal(claim);
  const entry = async (kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  return { store, file, clock, runId, claim, journal, entry };
}

for (const source of ["browser_time", "compute_time"]) test(`a failed final ${source} write is retried after restart`, async t => {
  const { store, clock, runId, file, claim, journal, entry } = await measuring(t);
  const browserRun = source === "browser_time";
  if (browserRun) await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, await entry(BROWSER_SESSION_OPEN, { ...browser.data, opened_at: clock.now }),
  ], BACKGROUND_CONTEXT);
  else {
    await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: clock.now });
    await store.computerIntervals.custody(claim, "sample", "test", clock.now, undefined, prices);
  }
  clock.now += 5000;
  const save = store.usageSnapshots.recordTimeSample;
  store.usageSnapshots.recordTimeSample = async sample => {
    if (sample.source === source) throw new Error("sample failed");
    return save(sample);
  };
  if (browserRun) await commitWrites(journal, [await entry(BROWSER_SESSION_ENDED,
    { tag: "session", provider: "sample", ended_at: new Date(clock.now).toISOString() })], BACKGROUND_CONTEXT);
  else {
    await store.computerIntervals.custody(claim, "sample", "test", clock.now - 5000, clock.now, prices);
    await store.computerIntervals.ended("sample", "test", clock.now);
  }
  await store.release(claim, { state: "parked" });
  await store.close();
  const next = (await storeOn(t, { clock, file })).store;
  const epoch = (await next.runs.get(runId)).epoch;
  assert.deepEqual(await next.runs.timeSources(), [{ runId, epoch }]);
  clock.now += 5000;
  await sampleTime(next, runId, () => clock.now, env, epoch);
  const { cut } = await next.usageSnapshots.latest(runId, clock.now);
  assert.equal(cut.lines.find(l => browserRun ? l.meter === source : l.resource === "vcpu").quantity, browserRun ? "5" : "10");
  assert.deepEqual(await next.runs.timeSources(), []);
});

test("browser sampling never decodes unrelated root output", async t => {
  const { store, clock, runId, claim, journal, entry } = await measuring(t);
  const unrelated = await entry("output", { text: "unrelated-root-output" });
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, unrelated, await entry(BROWSER_CHARGED, charge.data)], BACKGROUND_CONTEXT);
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (text, ...args) => {
    if (String(text).includes("unrelated-root-output")) assert.fail("decoded unrelated output");
    return parse(text, ...args);
  });
  await sampleTime(store, runId, () => clock.now, env, claim.epoch);
  const { cut } = await store.usageSnapshots.latest(runId, clock.now);
  assert.equal(cut.lines.find(l => l.meter === "browser_time").providerMicros, 300);
});

test("an older observation cannot clear the retry of a second concurrent close", async t => {
  const { withEnv } = await import("./support.mjs");
  withEnv(t, env);
  const { store, clock, runId, claim } = await measuring(t);
  for (const providerId of ["one", "two"]) {
    await store.computerIntervals.opened({ ...open, providerId, kind: "sandbox", startedAt: clock.now });
    await store.computerIntervals.custody(claim, "sample", providerId, clock.now, undefined, prices);
  }
  clock.now += 5000;
  for (const providerId of ["one", "two"]) {
    await store.computerIntervals.custody(claim, "sample", providerId, clock.now - 5000, clock.now, prices);
  }
  const usage = store.usageSnapshots, save = usage.recordTimeSample;
  let second = false;
  usage.recordTimeSample = async (sample, token) => {
    if (sample.source === "compute_time") {
      if (second) throw new Error("second write failed");
      second = true;
      await store.computerIntervals.ended("sample", "two", clock.now);
    }
    return save(sample, token);
  };
  await store.computerIntervals.ended("sample", "one", clock.now);
  usage.recordTimeSample = save;
  await store.release(claim, { state: "parked" });
  assert.equal((await store.runs.timeSources()).length, 1);
  await sampleTime(store, runId, () => clock.now, env);
  assert.deepEqual(await store.runs.timeSources(), []);
  const { cut } = await usage.latest(runId, clock.now);
  assert.equal(cut.lines.find(l => l.resource === "vcpu").open_computers, 0);
});

for (const seconds of [3, 4]) test(`an open browser blocks final usage and a new turn with ${seconds} seconds already charged`, async t => {
  const { liveUsageOverStore } = await import("../dist/run-usage.js");
  const { consumeUsageEndCut } = await import("../dist/store/usage-snapshots.js");
  const { raw } = await import("./store-target.mjs");
  const { store, file, clock, runId, claim } = await measuring(t);
  const start = clock.now;
  clock.now += 4000;
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  const end = await store.runs.get(runId);
  const usage = store.usageSnapshots;
  const { turnId } = await usage.head(runId);
  const sample = { runId, turnId, claimEpoch: end.epoch, observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [] };
  let revision = 0;
  for (const source of ["compute_time", "tools", "gateway", "journal"]) {
    const part = { ...sample, source, revision: ++revision };
    if (source === "compute_time") await usage.recordTimeSample(part);
    else await usage.recordSource({ ...part, unmatched: [] });
  }
  const entries = [
    { ...browser, data: { ...browser.data, opened_at: start } },
    { ...charge, data: { ...charge.data, seconds, usd: seconds / 10000 } },
  ];
  const observe = () => usage.recordTimeSample({ ...sample, source: "browser_time", revision: ++revision,
    ...browserTime({ ...history, through: clock.now, turns: [{ turnId, afterEpoch: 0 }] }, entries) });
  await observe();
  await assert.rejects(usage.checkPurge([runId]), { name: "UsageNotFinal", missingSources: ["browser_time"] });
  const live = await liveUsageOverStore(store, runId, clock.now);
  assert.equal(live.complete, true);
  assert.equal(live.lines[0].provider_micros, 400);
  assert.equal(live.final, false);
  assert.notEqual((await usage.latest(runId, clock.now)).closed, true, "keep polling until browser release");
  const tx = await raw(file);
  t.after(() => tx.close());
  const request = { runId, turnId, completedTurn: end.epoch + "." + end.endedAt, nextTurnId: "next" };
  await assert.rejects(consumeUsageEndCut(tx, request), { name: "UsageCutUnavailable" });
  entries.push({ id: 3, kind: BROWSER_SESSION_ENDED, data: { tag: "session", ended_at: sample.observedThrough } });
  await observe();
  await usage.checkPurge([runId]);
  assert.equal((await liveUsageOverStore(store, runId, clock.now)).final, true);
  assert.equal((await consumeUsageEndCut(tx, request)).baselineSequence, revision);
});

for (const action of ["kill", "close"]) test(`runner ${action} cancels a hung loop's sampling timer`, async t => {
  const { REAL_TIMER } = await import("../dist/runner/loop.js");
  const { until } = await import("./runner-support.mjs");
  const clock = fakeClock();
  const { server, runners: [store] } = await stores({ time: clock.now });
  await server.runs.create({ id: "held", agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Sample", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  const timers = new Set();
  const { setTimeout, clearTimeout } = REAL_TIMER;
  t.mock.method(REAL_TIMER, "setTimeout", (fn, ms) => ms === 5000 ? (timers.add(fn), fn) : setTimeout(fn, ms));
  t.mock.method(REAL_TIMER, "clearTimeout", handle => { if (!timers.delete(handle)) clearTimeout(handle); });
  const createLoop = () => ({ start: () => new Promise(() => {}), async stop() {}, async command() {} });
  const runner = startRunner({ store, createLoop, clock, now: clock.now, releasedTimeTimer: fakeClock(), name: "sampler",
    drainMs: 0, cleanupMs: 0, releaseMarginMs: 0, leaseMs: 500, stopMarginMs: 100, renewEveryMs: 200 });
  t.after(() => runner.kill());
  await until(() => timers.size && store.usageSnapshots.head("held").then(head => head.sequence >= 2), "first sample");
  await runner[action]();
  assert.equal(timers.size, 0);
});

test("a shutdown during the first sample cannot arm another timer", async () => {
  const d = driver();
  const shutdown = new AbortController();
  const save = d.store.usageSnapshots.recordTimeSample;
  d.store.usageSnapshots.recordTimeSample = sample => {
    if (sample.source === "browser_time") shutdown.abort();
    return save(sample);
  };
  const sampler = await startTimeSampler(d.store, { runId: "example", epoch: 1 }, d.clock, env, assert.fail, shutdown.signal);
  await d.clock.advance(5000);
  await sampler?.finish();
  assert.equal(d.samples.length, 2);
});

test("a claim holds both vCPUs before its first booking, then only the idle gap is unheld", async t => {
  const { computeMeter } = await import("../dist/compute-cost.js");
  const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
  const { store, clock, runId, claim } = await measuring(t);
  const now = () => clock.now;
  const writes = intervalWrites(store, assert.fail, now, claim);
  const figures = { cpus: 2, memoryMb: 1024, diskGb: null, gpuType: null, gpuCount: null };
  const ledger = { paid: { admit: async () => {}, settle: async () => {} } };
  const meter = computeMeter({ env, runId, now, ledger, booked: writes.booked, custody: writes.custody,
    every: (_, ms) => { assert.equal(ms, 300000); return () => {}; } });
  await writes.opened("sample", "test", runId, "sandbox", figures);
  await meter.start("sample", "test", figures);
  const cpu = async () => {
    await sampleTime(store, runId, now, env);
    const { cut, missing } = await store.usageSnapshots.latest(runId, now());
    assert.ok(!missing.includes("compute_time"));
    const line = cut.lines.find(l => l.resource === "vcpu");
    return [line.quantity, line.unheldQuantity, line.open_computers];
  };
  clock.now += 5000;
  assert.equal((await store.computerIntervals.forRun(runId))[0].bookedMs, 0);
  assert.deepEqual(await cpu(), ["10", "0", 1]);
  await meter.stopAll();
  assert.equal((await store.computerIntervals.forRun(runId))[0].bookedMs, 5000);
  assert.deepEqual(await cpu(), ["10", "0", 1]);
  await writes.kept("sample", "test");
  await store.release(claim, { state: "parked" });
  clock.now += 2500;
  assert.deepEqual(await cpu(), ["15", "5", 1]);
  await writes.ended("sample", "test");
  clock.now += 5000;
  assert.deepEqual(await cpu(), ["15", "5", 0]);
});

test("a booking, park, resume and release retain the settled CPU totals", async t => {
  const { computeMeter } = await import("../dist/compute-cost.js");
  const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
  const { store, runId, claim, clock } = await measuring(t, 360000);
  const now = () => clock.now;
  const figures = { cpus: 2, memoryMb: 1024, diskGb: null, gpuType: null, gpuCount: null };
  const ledger = { paid: { admit: async () => {}, settle: async () => {} } };
  const start = async owner => {
    const writes = intervalWrites(store, assert.fail, now, owner);
    let tick;
    const meter = computeMeter({ env, runId, now, ledger, booked: writes.booked, custody: writes.custody,
      every: fn => { tick = fn; return () => {}; } });
    await meter.start("sample", "test", figures);
    return { meter, writes, tick };
  };
  const cpu = async () => {
    await sampleTime(store, runId, now, env);
    const { cut, missing } = await store.usageSnapshots.latest(runId, now());
    assert.ok(!missing.includes("compute_time"));
    return cut.lines.filter(l => l.resource === "vcpu").reduce((sum, l) => [
      sum[0] + Number(l.quantity), sum[1] + Number(l.unheldQuantity), sum[2] + l.open_computers,
    ], [0, 0, 0]);
  };
  await intervalWrites(store, assert.fail, now, claim).opened("sample", "test", runId, "sandbox", figures);
  const first = await start(claim);
  clock.now += 300000;
  const atBoundary = await cpu();
  first.tick();
  const { until } = await import("./runner-support.mjs");
  await until(async () => (await store.computerIntervals.forRun(runId))[0].bookedMs === 300000, "first booking");
  const booked = await cpu();
  await first.meter.stopAll();
  await first.writes.kept("sample", "test");
  await store.release(claim, { state: "parked" });
  clock.now += 10000;
  const gap = await cpu();
  await store.command(runId, { kind: "approve", body: { approval: "resume" } });
  const again = await store.claim(runId, "next", { leaseMs: 30000 });
  const second = await start(again);
  clock.now += 10000;
  const resumed = await cpu();
  await second.meter.stopAll();
  const stopped = await cpu();
  await second.writes.ended("sample", "test");
  clock.now += 5000;
  const released = await cpu();
  assert.deepEqual(stopped, [640, 20, 1]);
  assert.deepEqual(released, [640, 20, 0]);
  assert.deepEqual(booked, [600, 0, 1]);
  assert.deepEqual(gap, [620, 20, 1]);
  assert.deepEqual(atBoundary, booked);
  assert.deepEqual(resumed, stopped);
});

test("a resumed meter attachment with a letter-leading hex key survives the custody scan", async t => {
  const { createHash } = await import("node:crypto");
  const { store, clock, runId, claim } = await measuring(t);
  const provider = "sample", providerId = "test";
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: clock.now });
  await store.computerIntervals.custody(claim, provider, providerId, clock.now);
  clock.now += 4000;
  await store.computerIntervals.custody(claim, provider, providerId, clock.now - 4000, clock.now);
  await store.release(claim, { state: "parked" });
  clock.now += 1000;
  await store.command(runId, { kind: "approve", body: { approval: "resume" } });
  const next = await store.claim(runId, "next", { leaseMs: 30000 });
  const resumed = { provider, providerId, epoch: next.epoch, from: clock.now };
  assert.match(createHash("sha256").update(JSON.stringify(resumed)).digest("hex"), /^[a-f]/);
  await store.computerIntervals.custody(next, provider, providerId, clock.now);
  const holds = await store.usageSnapshots.computeHolds(runId);
  assert.deepEqual(holds.find(h => h.epoch === next.epoch), resumed);
});

test("no evidence or a lost claim cannot certify an ordinary computer as idle or still held", async t => {
  const { store, clock, runId, claim } = await measuring(t);
  const from = clock.now;
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: from });
  const missing = async () => {
    await sampleTime(store, runId, () => clock.now, env);
    return (await store.usageSnapshots.latest(runId, clock.now)).missing.includes("compute_time");
  };
  clock.now += 5000;
  assert.equal(await missing(), true);
  await store.computerIntervals.custody(claim, "sample", "test", from, undefined, prices);
  assert.equal(await missing(), false);
  clock.now += 30000;
  assert.equal(await missing(), true);
  await store.computerIntervals.custody(claim, "sample", "late", clock.now);
  assert.equal((await store.usageSnapshots.computeHolds(runId)).length, 1, "expired claim cannot start another meter");
});

for (const failed of [false, true]) test(failed
  ? "a failed custody start cannot turn the creating claim into idle time"
  : "a resumed meter cannot fill missing custody for the creating claim", async t => {
  const { store, clock, runId, claim } = await measuring(t);
  const intervals = store.computerIntervals;
  const from = clock.now;
  await intervals.opened({ ...open, kind: "sandbox", startedAt: from });
  if (failed) {
    const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
    const logs = [];
    t.mock.method(intervals, "custody", async () => { throw new Error("write unavailable"); }, { times: 1 });
    const writes = intervalWrites(store, line => logs.push(line), () => clock.now, claim);
    await writes.custody("sample", "test", from);
    assert.match(logs[0], /custody.*write unavailable/);
  }
  clock.now += 10000;
  if (failed) await intervals.custody(claim, "sample", "test", from, clock.now);
  await intervals.kept("sample", "test");
  await store.release(claim, { state: "parked" });
  clock.now += 2000;
  await store.command(runId, { kind: "approve", body: { approval: "resume" } });
  const next = await store.claim(runId, "next", { leaseMs: 30000 });
  await intervals.custody(next, "sample", "test", clock.now);
  assert.deepEqual((await store.usageSnapshots.computeHolds(runId)).map(h => h.epoch), [next.epoch]);
  clock.now += 8000;
  await sampleTime(store, runId, () => clock.now, env);
  const { cut, missing } = await store.usageSnapshots.latest(runId, clock.now);
  const cpu = cut.lines.filter(line => line.resource === "vcpu");
  assert.equal(cpu.reduce((total, line) => total + Number(line.quantity), 0), 40);
  assert.ok(missing.includes("compute_time"));
  for (const line of cpu) assert.equal(line.unheldQuantity, null);
});

test("a later creator needs custody even when a kept computer can skip a middle claim", () => {
  const attempts = [...history.attempts, { epoch: 2, attempt: 2, claimedAt: 2000 }, { epoch: 3, attempt: 3, claimedAt: 4000 }];
  const first = { ...history.holds[0], to: 1000 };
  const resumed = { ...first, epoch: 3, from: 4000, to: 5000 };
  const evidence = { ...history, attempts, holds: [first, resumed] };
  const kept = computeTime(evidence, [open]);
  assert.equal(kept.complete, true);
  assert.equal(kept.lines.filter(l => l.resource === "vcpu").reduce((n, l) => n + Number(l.unheldQuantity), 0), 6);
  const later = { ...open, startedAt: 2000 };
  assert.equal(computeTime({ ...evidence, holds: [resumed] }, [later]).complete, false);
  assert.equal(computeTime({ ...evidence, holds: [{ ...first, epoch: 2, from: 2000, to: 3000 }, resumed] }, [later]).complete, true);
});

test("custody from another provider with the same computer ID cannot prove a hold", () => {
  const holds = [{ ...history.holds[0], provider: "other" }];
  assert.equal(computeTime({ ...history, holds }, [open]).complete, false);
});

test("overlapping custody cannot certify a complete sample", () => {
  const holds = [{ ...history.holds[0], to: 4000 }, { ...history.holds[0], from: 3000 }];
  assert.equal(computeTime({ ...history, holds }, [open]).complete, false);
});

test("provider close bounds custody even if the meter stops later", () => {
  const sample = computeTime(history, [{ ...open, endedAt: 4000 }]);
  assert.equal(sample.complete, true);
  assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", "8", 800, "0", 0]);
});

test("a launch without live usage records no custody", async t => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: open.runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
  } });
  const claim = await store.claim(open.runId, "runner", { leaseMs: 30000 });
  await store.computerIntervals.custody(claim, "sample", "test", clock.now);
  assert.deepEqual(await store.usageSnapshots.computeHolds(open.runId), []);
});

test("a second stop cannot rewrite closed custody", async t => {
  const { store, clock, runId, claim } = await measuring(t);
  const from = clock.now;
  await store.computerIntervals.custody(claim, "sample", "test", from);
  await store.computerIntervals.custody(claim, "sample", "test", from, from + 1000);
  await store.computerIntervals.custody(claim, "sample", "test", from, from + 2000);
  assert.deepEqual((await store.usageSnapshots.computeHolds(runId)).map(h => h.to), [from + 1000]);
});

test("purge retains custody until final usage and removes it with the run content", async t => {
  const { store, clock, runId, claim } = await measuring(t);
  const usage = store.usageSnapshots;
  const from = clock.now;
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: from });
  await store.computerIntervals.custody(claim, "sample", "test", from, undefined, prices);
  clock.now += 5000;
  await store.computerIntervals.custody(claim, "sample", "test", from, clock.now, prices);
  await store.computerIntervals.ended("sample", "test", clock.now);
  await store.runs.update(claim, { state: "ended", summary: "Done." });
  const { epoch } = await store.runs.get(runId);
  const purge = () => store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
  await assert.rejects(purge(), { name: "UsageNotFinal" });
  assert.equal((await usage.computeHolds(runId)).length, 1);
  await sampleTime(store, runId, () => clock.now, env, epoch);
  for (const source of ["tools", "gateway", "journal"]) {
    const { turnId, sequence } = await usage.head(runId);
    await usage.recordSource({ runId, turnId, source, claimEpoch: epoch, revision: sequence + 1, complete: true,
      observedThrough: new Date(clock.now).toISOString(), unmatched: [], lines: [] });
  }
  await purge();
  assert.deepEqual(await usage.computeHolds(runId), []);
});

test("an open computer with no price is incomplete even at the instant of creation", () => {
  const sample = computeTime({ ...history, through: 0, holds: [], env: {} }, [open]);
  assert.equal(sample.complete, false);
  assert.deepEqual(sample.lines.map(line => [line.quantity, line.providerMicros]), [["0", null], ["0", null], ["0", null]]);
});

test("a claimed computer that closes at creation costs zero without custody or prices", () => {
  const sample = computeTime({ ...history, holds: [], activeEpoch: null, env: {} }, [{ ...open, endedAt: 0 }]);
  assert.equal(sample.complete, true);
  assert.deepEqual(sample.lines.map(line => [line.quantity, line.providerMicros]), [["0", 0], ["0", 0], ["0", 0]]);
});

test("missing custody on a claimed computer stays incomplete after provider close", () => {
  const sample = computeTime({ ...history, holds: [], activeEpoch: null }, [{ ...open, endedAt: 5000 }]);
  assert.equal(sample.complete, false);
  assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", "10", null, null, 0]);
});

test("a standalone computer has no claim, so its entire interval stays unheld", () => {
  const row = { ...open, gpuType: null, gpuCount: null };
  for (const [through, endedAt, quantity, count] of [
    [5000, null, "10", 1], [8000, null, "16", 1], [10000, 10000, "20", 0], [60000, 10000, "20", 0],
  ]) {
    const sample = computeTime({ ...history, attempts: [], holds: [], activeEpoch: null, through }, [{ ...row, endedAt }]);
    assert.equal(sample.complete, true);
    assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", quantity, Number(quantity) * 100, quantity, count]);
  }
});

test("a paid three-second browser minimum stays open through run end and settles once on provider release", () => {
  const entries = [{ ...browser, data: { ...browser.data, opened_at: 0 } }, charge];
  for (const [through, quantity, providerMicros, openCount] of [
    [2000, "3", 300, 1], [3000, "3", 300, 1], [5000, "5", 500, 0], [60000, "5", 500, 0],
  ]) {
    if (through === 5000) entries.push({ id: 3, kind: BROWSER_SESSION_ENDED, data: {
      tag: "session", provider: "sample", started_at: new Date(0).toISOString(), ended_at: new Date(through).toISOString(),
    } });
    const sample = browserTime({ ...history, through }, entries);
    assert.equal(sample.complete, true);
    assert.equal(sample.openBrowsers ?? 0, openCount);
    assert.deepEqual(sample.lines.map(l => [l.quantity, l.providerMicros]), [[quantity, providerMicros]]);
  }
});

import { ratedTurn } from "../dist/turn-budget.js";

function cpuSpend(lines) {
  return ratedTurn({ turnId: "a", unmatched: [], lines: lines.filter(l => l.resource === "vcpu") }).runMicros;
}

test("the cap covers a run-created computer even while all its time is unheld", () => {
  const holds = [{ ...history.holds[0], to: 0 }];
  const sample = computeTime({ ...history, holds, through: 10000 }, [open]);
  assert.equal(sample.complete, true);
  assert.deepEqual(resources(sample.lines)[0], ["vcpu", "vcpu_second", "20", 2000, "20", 1]);
  assert.equal(cpuSpend(sample.lines), 2000);
});

test("free local computers remain priced at zero without size evidence", () => {
  const unknown = { ...open, cpus: null, memoryMb: null, gpuType: null, gpuCount: null };
  const free = computeTime({ ...history, holds: [] }, [{ ...unknown, provider: "docker" }]);
  assert.equal(free.complete, true);
  assert.deepEqual(free.lines.map(line => [line.quantity, line.providerMicros, line.openComputers]),
    [[null, 0, 1], [null, 0, 1]]);
  assert.equal(cpuSpend(free.lines), 0);
  assert.equal(computeTime(history, [unknown]).complete, false);
});

test("a custody record without its interval cannot certify zero spend", async t => {
  const { store, clock, runId, claim } = await measuring(t);
  await store.computerIntervals.custody(claim, "sample", "test", clock.now);
  clock.now += 5000;
  await sampleTime(store, runId, () => clock.now, env);
  const { missing } = await store.usageSnapshots.latest(runId, clock.now);
  assert.ok(missing.includes("compute_time"));
  assert.equal(computeTime(history, [{ ...open, providerId: "other" }]).complete, false);
});

test("each meter attachment keeps its prices through the park and on later reads", async t => {
  const { computeMeter } = await import("../dist/compute-cost.js");
  const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
  const { store, runId, claim, clock } = await measuring(t);
  const now = () => clock.now;
  const figures = { cpus: 2, memoryMb: 1024, diskGb: null, gpuType: null, gpuCount: null };
  const attach = async (owner, prices) => {
    const writes = intervalWrites(store, assert.fail, now, owner);
    const ledger = { paid: { admit: async () => {}, settle: async () => {} } };
    const meter = computeMeter({ env: prices, runId, now, ledger, booked: writes.booked, custody: writes.custody,
      every: () => () => {} });
    await meter.start("sample", "test", figures);
    clock.now += 5000;
    await meter.stopAll();
  };
  const writes = intervalWrites(store, assert.fail, now, claim);
  await writes.opened("sample", "test", runId, "sandbox", figures);
  await attach(claim, env);
  await writes.kept("sample", "test");
  await store.release(claim, { state: "parked" });
  clock.now += 5000;
  await store.command(runId, { kind: "approve", body: { approval: "resume" } });
  const next = await store.claim(runId, "next", { leaseMs: 30000 });
  await attach(next, { ...env, AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0.0002" });
  await writes.ended("sample", "test");
  for (const rate of ["0.001", "0.00001"]) {
    await sampleTime(store, runId, now, { ...env, AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: rate });
    const { cut, missing } = await store.usageSnapshots.latest(runId, now());
    assert.ok(!missing.includes("compute_time"));
    const cpu = cut.lines.filter(l => l.resource === "vcpu");
    assert.equal(cpu.reduce((n, l) => n + Number(l.unheldQuantity), 0), 10);
    // 20 vCPU seconds at the original rate, then 10 at the second rate.
    assert.equal(cpuSpend(cpu), 4000);
  }
});

test("a stalled first sample cannot block the final journal commit", async t => {
  const { until } = await import("./runner-support.mjs");
  const clock = fakeClock(1_800_000_000_000);
  const { server, runners: [store] } = await stores({ time: clock.now });
  const id = "slow-sample";
  await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  const blocked = Promise.withResolvers();
  const head = store.usageSnapshots.head;
  let waiting = false;
  store.usageSnapshots.head = async run => {
    waiting = true;
    await blocked.promise;
    return head(run);
  };
  const { createLoop } = fauxLoops({ turns: 0 });
  const runner = startRunner({ store, createLoop, clock, ...STEADY_LEASE, name: "sampler" });
  t.after(async () => { blocked.resolve(); await runner.close(); });
  await until(async () => waiting && (await server.runs.get(id)).state === "ended", "end while sample is outstanding");
});

for (const kept of [false, true]) test("queued cancellation samples " + (kept ? "the kept computer" : "an empty run before purge"), async t => {
  const { until } = await import("./runner-support.mjs");
  const { liveUsageOverStore } = await import("../dist/run-usage.js");
  const clock = fakeClock(1_800_000_000_000);
  const { server, runners: [store] } = await stores({ time: clock.now });
  const runId = open.runId;
  await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Measure", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  if (kept) {
    const claim = await server.claim(runId, "first", { leaseMs: 30000 });
    const from = clock.now();
    await server.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: from });
    await server.computerIntervals.custody(claim, "sample", "test", from, undefined, prices);
    clock.advance(5000);
    await server.computerIntervals.custody(claim, "sample", "test", from, clock.now(), prices);
    await server.computerIntervals.kept("sample", "test");
    await server.runs.update(claim, { state: "ended", summary: "Done." });
    await server.runs.reopen(runId, { kind: "steer", body: { text: "Again." } });
  }
  await server.command(runId, { kind: "cancel" });
  const samples = [];
  const record = store.usageSnapshots.recordTimeSample;
  store.usageSnapshots.recordTimeSample = async (sample, token) => {
    const result = await record(sample, token);
    if (result === "stored") samples.push(sample);
    return result;
  };
  const runner = startRunner({ store, createLoop: assert.fail, clock, now: clock.now, ...STEADY_LEASE, name: "end-only", usageEnv: env });
  t.after(() => runner.close());
  const ended = await until(async () => {
    const row = await server.runs.get(runId);
    return row.endedAt !== null && row;
  }, "queued cancellation");
  await runner.close();
  assert.deepEqual(samples.slice(0, 2).map(s => s.source), ["compute_time", "browser_time"]);
  assert.ok(samples[0].claimEpoch < ended.epoch);
  if (kept) {
    assert.equal(cpuSpend(samples[0].lines), 1000);
    assert.equal(samples[0].lines[0].openComputers, 1);
    return;
  }
  assert.ok(samples.every(s => s.complete && !s.lines.length));
  const usage = server.usageSnapshots;
  for (const source of ["tools", "gateway", "journal"]) {
    const { turnId, sequence } = await usage.head(runId);
    await usage.recordSource({ runId, turnId, source, claimEpoch: ended.epoch, revision: sequence + 1, complete: true,
      observedThrough: new Date(clock.now()).toISOString(), unmatched: [], lines: [] });
  }
  assert.equal((await liveUsageOverStore(server, runId, clock.now())).final, true);
  await server.runs.purge(runId, { meters: null, spend: { usd: 0 } });
});

test("the watcher samples an open browser after a parked lease expires", async t => {
  const { watchReleasedTime } = await import("../dist/usage-sampler.js");
  const { store, clock, runId, claim, journal, entry } = await measuring(t, 3000);
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry(BROWSER_SESSION_OPEN, { ...browser.data, opened_at: clock.now }),
  ], BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "parked" });
  assert.deepEqual(await store.runs.timeSources(), []);
  clock.now += 5000;
  assert.deepEqual(await store.runs.timeSources(), [{ runId, epoch: claim.epoch }]);
  const timer = fakeClock();
  const stop = watchReleasedTime(store, { ...timer, now: () => clock.now }, env, assert.fail);
  t.after(stop);
  timer.advance(5000);
  const { until } = await import("./runner-support.mjs");
  await until(async () => (await store.usageSnapshots.head(runId)).sequence >= 2, "browser observation");
  const { cut } = await store.usageSnapshots.latest(runId, clock.now);
  assert.equal(cut.openBrowsers, 1);
  assert.equal(cut.lines.find(l => l.meter === "browser_time").providerMicros, 500);
  await store.command(runId, { kind: "steer", body: { content: "Continue." } });
  const next = await store.claim(runId, "next", { leaseMs: 30000 });
  const writer = store.journal(next);
  await commitWrites(writer, [{ type: "entry", value: { id: await writer.mintId(), conversationId: 1,
    kind: BROWSER_SESSION_ENDED, data: { tag: "session", provider: "sample", ended_at: new Date(clock.now).toISOString() } } }], BACKGROUND_CONTEXT);
  await sampleTime(store, runId, () => clock.now, env, next.epoch);
  const head = await store.usageSnapshots.head(runId);
  await sampleTime(store, runId, () => clock.now, env, claim.epoch);
  assert.equal((await store.usageSnapshots.head(runId)).sequence, head.sequence);
  assert.ok(!(await store.usageSnapshots.cut(runId, head.sequence)).openBrowsers);
});


test("the claim sampler uses the meter pricing environment", async t => {
  const { withEnv } = await import("./support.mjs");
  const { until } = await import("./runner-support.mjs");
  withEnv(t, { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_SAMPLE: "0" });
  const clock = fakeClock(1_800_000_000_000);
  const { server, runners: [store] } = await stores({ time: clock.now });
  const runId = open.runId;
  await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Meter", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  const claim = await server.claim(runId, "first", { leaseMs: 30000 });
  const from = clock.now();
  await server.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: from });
  await server.computerIntervals.custody(claim, "sample", "test", from, undefined, prices);
  clock.advance(5000);
  await server.computerIntervals.custody(claim, "sample", "test", from, clock.now(), prices);
  await server.release(claim, { state: "parked", wakeAt: clock.now() });
  const { createLoop } = fauxLoops({ turns: 0 });
  const runner = startRunner({ store, createLoop, clock, now: clock.now, ...STEADY_LEASE, name: "worker", usageEnv: env });
  t.after(() => runner.close());
  const usage = server.usageSnapshots;
  await until(async () => (await usage.head(runId)).sequence >= 2, "meter sample");
  const { cut } = await usage.latest(runId, clock.now());
  assert.equal(cpuSpend(cut.lines), 1000);
});

for (const path of ["release", "lease revival"]) test("browser opening price survives " + path, async t => {
  const { withEnv } = await import("./support.mjs");
  const { browserSpend } = await import("../dist/browser-cost.js");
  const free = { AGENTRUN_BROWSER_USD_PER_HOUR_SAMPLE: "0" };
  withEnv(t, free);
  const { store, clock, runId, claim, journal, entry } = await measuring(t, 10000);
  t.mock.method(Date, "now", () => clock.now);
  const meter = browserSpend("sample", { usdPerHour: 0.36, minimumS: 10 }, 60, assert.fail);
  await meter.opening({ tag: "session", conversationId: 1, commit: write => write({
    async appendEntry(_, { kind, data }) {
      await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, await entry(kind, data)], BACKGROUND_CONTEXT);
      clock.now = data.opened_at + 5000;
    },
  }) });
  if (path === "release") {
    await commitWrites(journal, [await entry(BROWSER_SESSION_ENDED,
      { tag: "session", provider: "sample", ended_at: new Date(clock.now).toISOString() })], BACKGROUND_CONTEXT);
  } else {
    await store.runs.update(claim, { state: "parked" });
    clock.now += 60000;
    const [discovered] = await store.runs.timeSources();
    const [revived] = await store.renewMany([claim], { leaseMs: 30000, revive: true });
    assert.equal(revived.epoch, discovered.epoch);
    await sampleTime(store, runId, () => clock.now, free, discovered.epoch);
  }
  const { cut, missing } = await store.usageSnapshots.latest(runId, clock.now);
  assert.ok(!missing.includes("browser_time"));
  const line = cut.lines.find(l => l.meter === "browser_time");
  assert.equal(line.providerMicros, path === "release" ? 1000 : 6500);
});

test("the stored attachment price survives escaped launch text and different sampler settings", async t => {
  const { store, clock } = await storeOn(t);
  const { runId } = open;
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Meter", input: { content: "Escaped \u0000\ud800" }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: clock.now });
  await store.computerIntervals.custody(claim, "sample", "test", clock.now, undefined, [
    { resource: "vcpu", gpuType: null, perSecond: 2, rate: 0.0003 },
    { resource: "memory", gpuType: null, perSecond: 1.5, rate: 0.00002 },
    { resource: "gpu", gpuType: "fast", perSecond: 1, rate: 0.002384 },
  ]);
  assert.equal((await store.usageSnapshots.computeHolds(runId)).length, 1);
  clock.now += 5000;
  await sampleTime(store, runId, () => clock.now, env, claim.epoch);
  const { cut } = await store.usageSnapshots.latest(runId, clock.now);
  assert.equal(cpuSpend(cut.lines), 3000);
});

for (const cap of [0.05, undefined]) test("later computer time remains outside the last observation: " + cap, async t => {
  const { runnerLedger } = await import("../dist/runner/runner-ledger.js");
  const { store, clock } = await storeOn(t);
  const { runId } = open;
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Cost", input: { content: "Start." }, place: { mode: "runner" }, max_cost_usd: cap,
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" },
    turn_rates: { "*": 1 }, features: { live_usage_v1: true, turn_budget_v1: true },
  } });
  const claim = await store.claim(runId, "runner", { leaseMs: 60000 });
  const start = clock.now;
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: start });
  await store.computerIntervals.custody(claim, "sample", "test", start, undefined, prices);
  const ledger = runnerLedger(store, claim, cap, undefined, undefined, () => store.runs.turnBudget(claim)).over(undefined);
  const book = async (id, ref) => {
    await ledger.admit({ id, name: "computer time", basis: "measured", holdUsd: 0.01307, owed: true, ref, tag: "meter" });
    await ledger.settle(id, 0.01307);
  };
  clock.now += 5000;
  await book("first");
  clock.now += 5000;
  await sampleTime(store, runId, () => clock.now, env, claim.epoch);
  for (const source of ["journal", "tools", "gateway"]) {
    const { turnId, sequence } = await store.usageSnapshots.head(runId);
    await store.usageSnapshots.recordSource({ runId, turnId, source, claimEpoch: claim.epoch, revision: sequence + 1,
      observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [], unmatched: [] });
  }
  clock.now += 5000;
  await book("later", "compute:sample:test:meter@" + (start + 10000) + "-" + clock.now);
  await assert.rejects(ledger.admit({ id: "job", name: "job", basis: "quote", holdUsd: (cap ?? 1000) - 0.03 }),
    error => error.figures?.spentUsd === 0.03921);
  assert.equal((await store.runs.turnBudget(claim)).compute.through, start + 10000);
});

test("a time lookup stall after release cannot hold the caller, even without live usage", { timeout: 6000 }, async t => {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: open.runId, agentId: "agent-1", revisionId: "rev-1" });
  await store.computerIntervals.opened({ ...open, kind: "sandbox", startedAt: clock.now });
  const read = t.mock.method(store.usageSnapshots, "head", () => new Promise(() => {}));
  await store.computerIntervals.ended(open.provider, open.providerId, clock.now + 1000);
  assert.equal(read.mock.callCount(), 1);
});

async function queuedMeter() {
  const clock = fakeClock(1_800_000_000_000);
  const { server, runners: [store] } = await stores({ time: clock.now });
  const runId = open.runId;
  await server.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    title: "Meter", input: { content: "Start." }, place: { mode: "runner" },
    host_scope: { source: "sample", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } });
  return { clock, server, store, runId };
}

for (const cancel of [false, true]) test("a finishing observation cannot block " +
  (cancel ? "closing after a queued cancellation" : "the next claim"), { timeout: 20000 }, async t => {
  const { until } = await import("./runner-support.mjs");
  const { clock, server, store, runId } = await queuedMeter();
  if (cancel) await server.command(runId, { kind: "cancel" });
  let calls = 0;
  const record = store.usageSnapshots.recordTimeSample;
  store.usageSnapshots.recordTimeSample = (...args) => ++calls > 2 ? new Promise(() => {}) : record(...args);
  const { createLoop, loops } = fauxLoops({ turns: 0, park: true });
  const runner = startRunner({ store, createLoop: cancel ? assert.fail : createLoop, clock, now: clock.now,
    ...STEADY_LEASE, name: "bounded", usageEnv: env });
  t.after(() => runner.kill());
  await until(async () => calls > 2, "finishing observation", 10000);
  if (!cancel) {
    await until(async () => (await server.runs.get(runId)).state === "parked", "parked", 10000);
    await server.command(runId, { kind: "steer", body: { content: "Again." } });
    await until(async () => { clock.advance(1000); return loops.length >= 2; }, "another claim", 8000);
  }
  await runner.close();
});

test("the runner released-time watcher uses its settings for older browser records", async t => {
  const { withEnv } = await import("./support.mjs");
  const { until } = await import("./runner-support.mjs");
  withEnv(t, { AGENTRUN_BROWSER_USD_PER_HOUR_SAMPLE: "0" });
  const { clock, server, store, runId } = await queuedMeter();
  const claim = await server.claim(runId, "first", { leaseMs: 30000 });
  const journal = server.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }, { type: "entry", value: {
    ...browser, id: await journal.mintId(), conversationId: 1, data: { ...browser.data, opened_at: clock.now() },
  } }], BACKGROUND_CONTEXT);
  await server.release(claim, { state: "parked" });
  const timer = fakeClock(clock.now());
  const runner = startRunner({ store, createLoop: assert.fail, clock, now: clock.now, ...STEADY_LEASE,
    name: "watcher", usageEnv: env, releasedTimeTimer: timer });
  t.after(() => runner.close());
  clock.advance(5000);
  timer.advance(5000);
  await until(async () => (await server.usageSnapshots.head(runId)).sequence >= 2, "browser observation");
  const { cut } = await server.usageSnapshots.latest(runId, clock.now());
  assert.equal(cut.lines.find(l => l.meter === "browser_time").providerMicros, 500);
});

for (const live of [false, true]) test(live ? "a rejected custody stop still books and drops once" : "a metered stop without live usage writes no custody", async t => {
  const { computeMeter } = await import("../dist/compute-cost.js");
  const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const runId = "meter";
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: live ? {
    host_scope: { source: "example", kind: "session", id: "one", version: "1" }, features: { live_usage_v1: true },
  } : {} });
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  const writes = intervalWrites(store, assert.fail, () => clock.now, claim);
  const events = [], logs = [];
  const meter = computeMeter({ env, runId, now: () => clock.now, log: line => logs.push(line),
    ledger: { paid: { admit: async () => {}, settle: async (_, usd) => events.push(usd) } },
    async custody(provider, id, from, to, prices) {
      if (to === undefined) return writes.custody(provider, id, from, to, prices);
      events.push("stop");
      throw new Error("write unavailable");
    },
  });
  await meter.start("sample", "one", { cpus: 2, memoryMb: null, diskGb: null, gpuType: null, gpuCount: null });
  clock.now += 5000;
  assert.equal((await store.usageSnapshots.computeHolds(runId)).length, Number(live));
  await meter.stopAll();
  await meter.stopAll();
  assert.deepEqual(events, live ? ["stop", 0.001, 0] : [0.001, 0]);
  if (live) assert.match(logs.join(" "), /sample.*one.*write unavailable/);
});

for (const priced of [true, false]) test(`custody keeps disk price evidence without booking an unknown size (priced=${priced})`, async t => {
  const { computeMeter } = await import("../dist/compute-cost.js");
  const { intervalWrites } = await import("../dist/workspace/computer-intervals.js");
  const { store, runId, claim, clock } = await measuring(t);
  const now = () => clock.now;
  const writes = intervalWrites(store, assert.fail, now, claim);
  const settings = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_AGENT37: "0.0001",
    AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_AGENT37: "0.00002",
    ...(priced && { AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_AGENT37: "0.25" }) };
  const figures = { cpus: 2, memoryMb: 1536, diskGb: null, gpuType: null, gpuCount: null };
  const booked = [], reserved = [];
  const paid = { admit: async step => { if (step.hold) reserved.push(step.holdUsd); },
    settle: async (_, usd) => { if (usd) booked.push(Math.round(usd * 1e6)); } };
  const meter = computeMeter({ env: settings, runId, now, ledger: { paid }, booked: writes.booked,
    custody: writes.custody, every: () => () => {} });
  await writes.opened("agent37", "test", runId, "sandbox", figures);
  await meter.start("agent37", "test", figures);
  delete settings.AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_AGENT37;
  clock.now += 5000;
  await meter.stopAll();
  await writes.ended("agent37", "test");
  const [hold] = await store.usageSnapshots.computeHolds(runId);
  assert.equal(hold.to, now());
  assert.equal(hold.prices.find(p => p.resource === "disk")?.rate, priced ? 0.25 : undefined);
  assert.deepEqual(reserved, [0.069]);
  assert.deepEqual(booked.sort((a, b) => a - b), [150, 1000]);
  await sampleTime(store, runId, now, priced ? {} : { AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_AGENT37: "1" });
  assert.equal((await store.usageSnapshots.latest(runId, now())).missing.includes("compute_time"), priced);
});

test("a provider billing disk needs its size as well as CPU and memory", () => {
  const read = (provider, diskGb, end = 5000, priced = true) => {
    const recorded = prices.slice(0, 2);
    if (priced) recorded.push({ resource: "disk", gpuType: null, rate: 0.08, perSecond: (diskGb ?? 0) / (730 * 3600) });
    const holds = [{ ...history.holds[0], provider, to: end, prices: recorded }];
    return computeTime({ ...history, holds }, [{ ...open, provider, gpuType: null, gpuCount: null, diskGb, endedAt: end }]);
  };
  const missing = read("agent37", null);
  assert.deepEqual(missing.lines.map(line => [line.resource, line.providerMicros]), [["vcpu", 1000], ["memory", 150]]);
  assert.equal(missing.complete, false);
  const unpriced = read("agent37", null, 5000, false);
  assert.equal(unpriced.complete, true);
  assert.deepEqual(unpriced.lines.map(line => line.providerMicros), [1000, 150]);
  const known = read("agent37", 100);
  assert.equal(known.complete, true);
  assert.deepEqual(known.lines.map(line => line.providerMicros), [1000, 150, 15]);
  const other = read("sample", null);
  assert.equal(other.complete, true);
  assert.deepEqual(other.lines.map(line => line.providerMicros), [1000, 150]);
  const closed = read("agent37", null, 0);
  assert.equal(closed.complete, true);
  assert.deepEqual(closed.lines.map(line => line.providerMicros), [0, 0]);
});

test("missing disk size on a standalone computer matters only with a configured disk price", () => {
  const row = { ...open, provider: "agent37", gpuType: null, gpuCount: null, endedAt: 5000 };
  for (const priced of [false, true]) {
    const settings = {
      AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_AGENT37: "0.0001",
      AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_AGENT37: "0.00002",
      ...(priced && { AGENTRUN_COMPUTE_USD_PER_DISK_GB_MONTH_AGENT37: "0.08" }),
    };
    const result = computeTime({ ...history, holds: [], attempts: [], activeEpoch: null, env: settings }, [row]);
    assert.equal(result.complete, !priced);
    assert.deepEqual(result.lines.map(line => line.providerMicros), [1000, 150]);
  }
});

// When only the first opening observation precedes the end, compute must retry on its own.
for (const [beforeEnd, failures] of [[2, [3]], [2, [4]], [2, [3, 5]], [1, [3]]]) test(
  beforeEnd === 1 ? "an empty run retries compute alone when the browser observation covers the end"
    : "an empty run retries failed final time writes " + failures.join(", "), async t => {
  const { until } = await import("./runner-support.mjs");
  const { watchReleasedTime } = await import("../dist/usage-sampler.js");
  const { liveUsageOverStore } = await import("../dist/run-usage.js");
  const { server, store, clock, runId } = await queuedMeter();
  await server.command(runId, { kind: "cancel" });
  const save = store.usageSnapshots.recordTimeSample;
  let writes = 0;
  store.usageSnapshots.recordTimeSample = async (...args) => {
    const n = ++writes;
    if (failures.includes(n)) throw new Error("time write failed");
    const result = await save(...args);
    if (n === beforeEnd) clock.advance(10);
    return result;
  };
  const runner = startRunner({ store, createLoop: assert.fail, clock, now: clock.now, ...STEADY_LEASE, name: "finish" });
  t.after(() => runner.close());
  await until(async () => writes >= failures[0], "final observation");
  await runner.close();
  const { epoch: claimEpoch } = await server.runs.get(runId);
  const usage = server.usageSnapshots;
  for (const source of ["tools", "gateway", "journal"]) {
    const { turnId, sequence } = await usage.head(runId);
    await usage.recordSource({ runId, turnId, source, claimEpoch, revision: sequence + 1, complete: true,
      observedThrough: new Date(clock.now()).toISOString(), unmatched: [], lines: [] });
  }
  let tick;
  const stop = watchReleasedTime(store, { now: clock.now, setTimeout(fn) { tick = fn; }, clearTimeout() {} }, env,
    error => assert.equal(error.message, "time write failed"));
  t.after(stop);
  for (const _ of failures) {
    assert.equal((await liveUsageOverStore(server, runId, clock.now())).final, false);
    assert.deepEqual(await server.runs.timeSources(), [{ runId, epoch: claimEpoch }]);
    await tick();
  }
  assert.deepEqual(await server.runs.timeSources(), []);
  assert.equal((await liveUsageOverStore(server, runId, clock.now())).final, true);
  const { cut } = await usage.latest(runId, clock.now());
  assert.deepEqual(cut.lines, []);
  await server.runs.purge(runId, { meters: null, spend: { usd: 0 } });
});
