// The end repair's mark and its runner's repairs, on their own (runner/end-repair.ts, store/end-repair-mark.ts):
//   - the mark is written in the end's own commit (RunPatch.endRepair), at the ended row's epoch, so no reader sees the
//     end without it; a fenced end writes neither;
//   - a later end's repair takes over from an earlier one still waiting, and an earlier one never removes or overwrites a
//     later end's mark;
//   - the repair keeps one deadline (endRepairMs): a step past it is never made;
//   - stop() lets go of a mark's write that stalls, so the runner's close is never held;
//   - a gone runner's pending repair (a restart runs under a new name) is taken up by another runner's sweep, never a
//     live runner's, and its metrics, which only the gone loop could read, are given up and said.
// The repairs here read metrics only (their cost read is the journal's, which run-end-repair.test.mjs covers end to end),
// over a store of the settings and Runs.repairEnd the repair calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn } from "./store-helpers.mjs";

const { endRepairs, endRepairPending } = await import("../dist/runner/end-repair.js");
const { END_PATCH_MS, endRepairMs } = await import("../dist/runner/loop.js");
const { endRepairKey } = await import("../dist/store/end-repair-mark.js");

const KEY = endRepairKey("run-1");
const never = () => new Promise(() => {});

/** A clock the case moves: its timers fire only when it says. */
function movedClock(start = 1_000_000) {
  let now = start;
  let next = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++next;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id),
    /** Moves the clock on by `ms`, firing every timer due by then. */
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now || !timers.has(id)) continue;
        timers.delete(id);
        timer.fn();
      }
    },
    /** Jumps the clock without firing anything (time spent elsewhere). */
    jump(ms) {
      now += ms;
    },
    waiting: () => timers.size,
  };
}

/** The settings a repair writes, in memory, compare-and-set by JSON text as the store's are; `stall` holds every call. */
function memorySettings() {
  const rows = new Map();
  const text = (value) => JSON.stringify(value ?? null);
  const gate = { stall: false };
  const held = async () => {
    if (gate.stall) await never();
  };
  return {
    gate,
    rows,
    get: async (key) => (await held(), rows.has(key) ? JSON.parse(rows.get(key)) : undefined),
    put: async (key, value) => void (await held(), rows.set(key, text(value))),
    putIfAbsent: async (key, value) => {
      await held();
      if (!rows.has(key)) rows.set(key, text(value));
      return JSON.parse(rows.get(key));
    },
    replaceIf: async (key, was, value) => {
      await held();
      if (rows.get(key) !== text(was)) return false;
      rows.set(key, text(value));
      return true;
    },
    removeIf: async (key, was) => {
      await held();
      if (rows.get(key) !== text(was)) return false;
      rows.delete(key);
      return true;
    },
    remove: async (key) => void (await held(), rows.delete(key)),
    all: async ({ prefix }) => [...rows].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value: JSON.parse(value), updatedAt: 0 })),
  };
}

/** A store of the repair's own calls: `ended`, the epoch the run is ended at (repairEnd answers undefined at another). */
function repairStore(ended = { epoch: 2 }) {
  const settings = memorySettings();
  const wrote = [];
  return {
    settings,
    wrote,
    ended,
    store: {
      settings,
      journal: () => assert.fail("the cost is not read here"),
      runs: {
        repairEnd: async (runId, epoch, patch) => {
          if (epoch !== ended.epoch) return undefined;
          wrote.push({ runId, epoch, patch });
          return { cost: false, metrics: patch.metrics !== undefined };
        },
      },
    },
  };
}

/** Lets every promise the repair has in hand settle. */
const settled = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** The mark a store's end commit writes (RunPatch.endRepair): epoch, runner, what is unknown, from `since`. */
const endMark = (epoch, since = 1) => ({ epoch, state: "pending", runner: "runner-a", cost: false, metrics: true, since, until: since + endRepairMs(), tries: 0 });

test("the end's commit writes its repair's mark at the ended row's epoch; a fenced end writes neither", async (t) => {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "claude-agent" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi" }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const endRepair = { runner: "runner-a", cost: true, metrics: true, forMs: 120_000 };
  // A patch that does not end the run writes none.
  await store.runs.update(claim, { summary: "working", endRepair });
  assert.equal(await store.settings.get(KEY), undefined, "no mark beside a patch that ends nothing");
  // A fenced end writes nothing at all.
  await assert.rejects(store.runs.update({ ...claim, epoch: claim.epoch + 7 }, { state: "ended", costUsd: null, metrics: null, endRepair }));
  assert.equal(await store.settings.get(KEY), undefined, "a fenced end writes no mark");
  const row = await store.runs.update(claim, { state: "ended", summary: "done", costUsd: null, metrics: null, endRepair });
  const mark = await store.settings.get(KEY);
  assert.equal(mark?.state, "pending", `the mark is in the end's commit: ${JSON.stringify(mark)}`);
  assert.deepEqual([mark.epoch, mark.runner, mark.cost, mark.metrics, mark.tries, mark.until - mark.since], [row.epoch, "runner-a", true, true, 0, 120_000]);
  assert.equal(await endRepairPending(store.settings, row, mark.since + 1), true, "a reader of the ended run waits for it at once");
});

test("a later end's repair takes over from an earlier one still waiting, which never writes or removes the later mark", async () => {
  const clock = movedClock();
  const { store, settings, wrote, ended } = repairStore({ epoch: 2 });
  const lines = [];
  const repairs = endRepairs({ store, runner: "runner-a", delaysMs: [1_000, 1_000], timer: clock, now: clock.now, log: (line) => lines.push(line) });
  const metricsRead = async () => ({ path: "agent" });
  settings.rows.set(KEY, JSON.stringify(endMark(2)));
  repairs.start({ runId: "run-1", epoch: 2 }, { cost: false, metrics: true, metricsRead });
  await settled();
  assert.equal(JSON.parse(settings.rows.get(KEY)).epoch, 2, "the first end's repair holds its mark");
  // The run is reopened and ends again, late again, before the first repair's pause: its end writes its own mark.
  ended.epoch = 4;
  settings.rows.set(KEY, JSON.stringify(endMark(4, 2)));
  repairs.start({ runId: "run-1", epoch: 4 }, { cost: false, metrics: true, metricsRead });
  await settled();
  clock.advance(1_000);
  await settled();
  await repairs.idle();
  assert.deepEqual(wrote.map((one) => one.epoch), [4], "the later end is repaired, the earlier never written");
  assert.equal(settings.rows.has(KEY), false, "its mark removed once repaired");
  assert.ok(lines.some((line) => /event=end_repair .*state=repaired/.test(line)), JSON.stringify(lines));
});

test("an earlier end's repair whose mark a later end took stops there, leaving the later mark", async () => {
  const clock = movedClock();
  const { store, settings, wrote, ended } = repairStore({ epoch: 2 });
  const repairs = endRepairs({ store, runner: "runner-a", delaysMs: [1_000], timer: clock, now: clock.now, log: () => {} });
  settings.rows.set(KEY, JSON.stringify(endMark(2)));
  repairs.start({ runId: "run-1", epoch: 2 }, { cost: false, metrics: true, metricsRead: async () => ({ path: "agent" }) });
  await settled();
  // A later end (of another runner) writes its mark; this runner never hears of it.
  ended.epoch = 4;
  const later = { ...endMark(4, 2), runner: "runner-b" };
  settings.rows.set(KEY, JSON.stringify(later));
  clock.advance(1_000);
  await settled();
  await repairs.idle();
  assert.deepEqual(wrote, [], "the earlier end is not the run's any more: nothing written");
  assert.deepEqual(JSON.parse(settings.rows.get(KEY)), later, "the later end's mark is left as it was");
});

test("a repair keeps one deadline: past endRepairMs, no read is made, and it gives up", async () => {
  assert.equal(endRepairMs([1_000, 2_000]), 3_000 + 4 * END_PATCH_MS, "each try counts its reads' bound and its write's");
  const clock = movedClock();
  const { store, settings } = repairStore({ epoch: 2 });
  const lines = [];
  let reads = 0;
  const repairs = endRepairs({ store, runner: "runner-a", delaysMs: [1_000, 1_000], timer: clock, now: clock.now, log: (line) => lines.push(line) });
  repairs.start({ runId: "run-1", epoch: 2 }, { cost: false, metrics: true, metricsRead: async () => (reads++, never()) });
  await settled();
  // Its first try's read is cut at its bound.
  clock.advance(1_000);
  await settled();
  clock.advance(END_PATCH_MS);
  await settled();
  assert.equal(reads, 1);
  // Time goes past its deadline while it pauses (a process stopped, a clock moved on): its next try is never made.
  clock.jump(endRepairMs([1_000, 1_000]));
  clock.advance(1_000);
  await settled();
  await repairs.idle();
  assert.equal(reads, 1, "no read past its deadline");
  const mark = JSON.parse(settings.rows.get(KEY));
  assert.equal(mark.state, "gave_up", JSON.stringify(mark));
  assert.ok(lines.some((line) => /event=end_repair .*state=gave_up .*tries=1/.test(line)), JSON.stringify(lines));
});

test("stop() lets go of a mark's write that stalls: the runner's close is never held by a repair", async () => {
  const clock = movedClock();
  const { store, settings } = repairStore({ epoch: 2 });
  const repairs = endRepairs({ store, runner: "runner-a", delaysMs: [1_000], timer: clock, now: clock.now, log: () => {} });
  settings.gate.stall = true;
  repairs.start({ runId: "run-1", epoch: 2 }, { cost: false, metrics: true, metricsRead: async () => ({ path: "agent" }) });
  await settled();
  repairs.stop();
  const idle = await Promise.race([repairs.idle().then(() => "idle"), new Promise((resolve) => setTimeout(() => resolve("held"), 2_000))]);
  assert.equal(idle, "idle", "the repair let go at the stop");
});

test("a gone runner's pending repair is taken up by another runner's sweep, never while it is there; its metrics are given up, said", async () => {
  const clock = movedClock();
  const { store, settings, wrote } = repairStore({ epoch: 2 });
  // Who is there (Runners.live): runner-a, whose end wrote the mark, until its word stops.
  const there = new Set(["runner-a", "runner-b"]);
  store.runners = { live: async () => [...there].map((runner) => ({ runner })) };
  settings.rows.set(KEY, JSON.stringify(endMark(2)));
  const lines = [];
  const repairs = endRepairs({ store, runner: "runner-b", delaysMs: [1_000], timer: clock, now: clock.now, sweepMs: 30_000, sweepTimer: clock, log: (line) => lines.push(line) });
  await repairs.resume();
  await settled();
  assert.equal(JSON.parse(settings.rows.get(KEY)).runner, "runner-a", "a live runner's repair is left to it at the start");
  clock.advance(30_000);
  await settled();
  assert.equal(JSON.parse(settings.rows.get(KEY)).runner, "runner-a", "and at a sweep while it is there");
  // runner-a is gone (a restart under a new name, or a crash): the next sweep takes its repair up.
  there.delete("runner-a");
  clock.advance(30_000);
  await settled();
  await repairs.idle();
  const mark = JSON.parse(settings.rows.get(KEY));
  assert.deepEqual([mark.state, mark.runner], ["gave_up", "runner-b"], `taken up, and given up for its metrics: ${JSON.stringify(mark)}`);
  assert.match(mark.reason, /runner was gone/);
  assert.deepEqual(wrote, [], "nothing it could read: nothing written");
  assert.ok(lines.some((line) => /event=end_repair .*state=gave_up .*left=metrics .*reason=.*gone/.test(line)), JSON.stringify(lines));
  repairs.stop();
});

test("a sweep never takes this runner's own pending mark of a run it still holds: the end gets its full repair from start(), its metrics read", async () => {
  const clock = movedClock();
  const { store, settings, wrote } = repairStore({ epoch: 2 });
  store.runners = { live: async () => [{ runner: "runner-b" }] };
  // The journal still stalls: the cost is read again and again, never answered.
  store.journal = () => {
    throw new Error("the store stalls");
  };
  // The runs this runner holds, an end it is handing to start() included (runner.ts runs, handing).
  const holding = new Set();
  const repairs = endRepairs({ store, runner: "runner-b", delaysMs: [1_000, 1_000], timer: clock, now: clock.now, sweepMs: 30_000, sweepTimer: clock, holds: (runId) => holding.has(runId), log: () => {} });
  await repairs.resume();
  await settled();
  // This runner's end commits its mark; a sweep comes before the runner hands the end's repair to start().
  holding.add("run-1");
  settings.rows.set(KEY, JSON.stringify({ ...endMark(2), runner: "runner-b", cost: true }));
  clock.advance(30_000);
  await settled();
  holding.delete("run-1");
  repairs.start({ runId: "run-1", epoch: 2 }, { cost: true, metrics: true, metricsRead: async () => ({ path: "agent" }) });
  await settled();
  clock.advance(1_000);
  await settled();
  assert.deepEqual(wrote.map((one) => one.patch.metrics), [{ path: "agent" }], "the end's own repair read its metrics");
  repairs.stop();
  await repairs.idle();
});

test("a start whose read of the marks failed takes its last process's pending repairs at a later sweep: never left pending under its own name", async () => {
  const clock = movedClock();
  const { store, settings } = repairStore({ epoch: 2 });
  store.runners = { live: async () => [{ runner: "runner-a" }] };
  // The last process of runner-a (the same name, as --name or AGENTRUN_RUNNER_NAME gives) left its mark pending.
  settings.rows.set(KEY, JSON.stringify(endMark(2)));
  // The store does not answer the start's read; it does from then on.
  const all = settings.all;
  let reads = 0;
  settings.all = async (query) => {
    if (reads++ === 0) throw new Error("the store stalls");
    return all(query);
  };
  const lines = [];
  const repairs = endRepairs({ store, runner: "runner-a", delaysMs: [1_000], timer: clock, now: clock.now, sweepMs: 30_000, sweepTimer: clock, holds: () => false, log: (line) => lines.push(line) });
  await repairs.resume();
  await settled();
  assert.equal(JSON.parse(settings.rows.get(KEY)).state, "pending", "the start read nothing");
  clock.advance(30_000);
  await settled();
  await repairs.idle();
  const mark = JSON.parse(settings.rows.get(KEY));
  assert.equal(mark.state, "gave_up", `taken up at the sweep, its metrics given up: ${JSON.stringify(mark)}`);
  assert.match(mark.reason, /restarted/);
  assert.ok(lines.some((line) => /could not be read at its start/.test(line)), JSON.stringify(lines));
  repairs.stop();
});
