import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { startRunner } from "../dist/runner/runner.js";
import { createReleaseWindow } from "../dist/runner/loop/release.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { stopGrace } from "../dist/runner/process-close.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { observed, queue, recorder, stores } from "./runner-support.mjs";

const start = 1_000_000;
const id = "run-1";
const options = { timeout: 20_000 };

// Separate the interval from store I/O. A tick observes the runner's current lease
// without racing a real renewal against the end of the test.
async function fixture(t, { blockClaim = false, commandsOf = async () => new Map() } = {}) {
  const { server, runners: [raw] } = await stores({ time: () => start });
  await queue(server, id);
  const trace = [];
  const note = (what) => trace.push([Date.now() - start, what]);
  const claiming = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const started = Promise.withResolvers();
  const end = Promise.withResolvers();
  const writes = [];
  const base = observed(raw, recorder());
  let rows = [];
  let wake;
  /** The close's write of its drain: real I/O, which the test's clock doesn't wait for. */
  let marked;
  /** The claim the runner's loop started on. */
  let claimed;
  const store = {
    ...base,
    runs: {
      ...base.runs,
      async claimMany(...args) {
        note("claim");
        claiming.resolve();
        if (blockClaim) await answer.promise;
        return base.runs.claimMany(...args);
      },
      update(...args) {
        const write = base.runs.update(...args);
        writes.push(write);
        return write;
      },
    },
    runners: {
      async put() {},
      async renew() { return true; },
      async remove() { note("remove presence"); },
    },
    runAttempts: {
      ...raw.runAttempts,
      async lapsed() { note("lapse"); },
      drained(claims) {
        marked = raw.runAttempts.drained(claims);
        return marked;
      },
    },
    watchCommands(listener) { wake = listener; return () => note("unwatch"); },
    commands: async () => rows,
    commandsOf,
    async renewMany(claims) {
      note("renew");
      return claims.map((claim) => ({ ...claim, kind: "renewed", until: Date.now() + 4_000 }));
    },
    async flush() { note("flush"); await base.flush(); },
    async release(claim, patch) {
      note(`release ${patch?.cut ?? patch?.state ?? "give back"}`);
      return base.release(claim, patch);
    },
  };
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: start });
  const runner = startRunner({
    store, name: "runner-a", loops: 2, live: false, random: () => 0,
    clock: { now: () => Date.now(), setTimeout, clearTimeout },
    pollMs: 20_000, commandPollMs: 20_000, leaseMs: 4_000, stopMarginMs: 1_000,
    renewEveryMs: 1_000, drainMs: 2_000, cleanupMs: 6_500, releaseMarginMs: 500,
    createLoop(deps) {
      deps.signal.addEventListener("abort", () => note("abort"));
      return {
        start(claim) { note("start"); claimed = claim; started.resolve(deps); return end.promise; },
        keepsComputer: (reason) => reason.kind === "command",
        async stop(reason) { note(`stop ${reason.kind}`); },
        async command(row) { note(`owner ${row.id}`); return { later: true }; },
        killNow() { note("kill loop"); },
      };
    },
    onEvent(event) {
      if (event.type === "drained") note(`drained ${event.held}/${event.left}`);
      if (event.type === "released") note(`released ${event.end}`);
      if (event.type === "handed-back") note(`back ${event.cause}`);
      if (event.type === "claim-lost" || event.type === "error") note(event.type);
    },
  });
  t.after(() => runner.kill());
  await claiming.promise;
  const deps = blockClaim ? undefined : await started.promise;
  await deps?.delivered;
  await turn();
  const close = () => runner.close((by) => note(`stop by ${by - start}`)).then(() => note("closed"));
  const tick = async (ms) => { t.mock.timers.tick(ms); await turn(); };
  const attempts = async () => { await marked; return (await server.runAttempts.forRun(id)).map((a) => [a.epoch, a.cut]); };
  const send = (...kinds) => {
    rows = kinds.map((kind, i) => ({ kind, id: i + 1, takenAt: null }));
    wake({ runId: id, what: "written" });
  };
  return { server, runner, trace, deps, claim: () => claimed, tick, close, end, answer, wake, attempts, send, writes };
}

test("intake closes before drain, owner commands continue and a repeat close returns immediately", options, async (t) => {
  const { server, runner, trace, close, tick, wake, send, end, attempts } = await fixture(t);
  const closing = close();
  await runner.close(() => assert.fail("second caller told"));
  await queue(server, "run-2");
  wake({ runId: "run-2", what: "queued" });
  send("stop", "steer");
  await turn();
  await tick(500);
  assert.deepEqual(trace, [[0, "claim"], [0, "start"], [0, "stop command"], [0, "owner 2"]]);
  end.resolve({ state: "parked", again: true });
  await closing;
  assert.deepEqual(trace.slice(4), [
    [500, "flush"], [500, "release parked"], [500, "released parked"],
    [500, "drained 1/0"], [500, "stop by 3500"], [500, "unwatch"], [500, "remove presence"], [500, "closed"],
  ]);
  assert.deepEqual(await attempts(), [[1, null]]);
  assert.equal((await server.runs.get("run-2")).epoch, 0);
});

test("a claim already in flight is given back once before close returns", options, async (t) => {
  const { close, answer, trace, server, attempts } = await fixture(t, { blockClaim: true });
  const closing = close();
  await turn();
  assert.deepEqual(trace, [[0, "claim"], [0, "stop by 3000"]]);
  answer.resolve();
  await closing;
  assert.deepEqual(trace.slice(2), [[0, "release give back"], [0, "back give_back"], [0, "unwatch"], [0, "remove presence"], [0, "closed"]]);
  assert.equal((await server.runs.get(id)).runner, null);
  assert.deepEqual(await attempts(), [[1, null]]);
});

test("a turn still running after the drain books one shutdown cut and releases once", options, async (t) => {
  const { close, tick, trace, attempts, send, end } = await fixture(t);
  const closing = close();
  await tick(1_000);
  await tick(1_000);
  send("steer");
  await turn();
  end.resolve({ state: "interrupted" });
  await closing;
  assert.deepEqual(trace, [
    [0, "claim"], [0, "start"], [1_000, "renew"], [2_000, "renew"],
    [2_000, "drained 1/1"], [2_000, "stop shutdown"], [2_000, "abort"], [2_000, "stop by 5000"],
    [2_000, "flush"], [2_000, "release drain"], [2_000, "released interrupted"], [2_000, "back drain"],
    [2_000, "unwatch"], [2_000, "remove presence"], [2_000, "closed"],
  ]);
  assert.deepEqual(await attempts(), [[1, "drain"]]);
});

test("a slow release keeps renewing until the original close bound and invalidates silently", options, async (t) => {
  const { close, tick, deps, trace, attempts, end } = await fixture(t);
  // The close's monotonic clock, kept on the test's own time.
  t.mock.method(performance, "now", () => Date.now());
  const closing = close();
  await tick(1_000);
  await tick(1_000);
  // The cleanup and its margin run from close, with one more second reserved for booking the cut.
  assert.equal(deps.releaseBy(), start + 7_000);
  // The claim's ledger flush waits until the close's end, the second reserved for the cut's booking included.
  assert.equal(deps.stopLeftMs(), 8_000 - 2_000);
  for (let i = 0; i < 5; i++) await tick(1_000);
  await tick(999);
  assert.equal(deps.stillHolds(), true);
  await tick(1);
  await closing;
  assert.equal(deps.stillHolds(), false);
  assert.equal(deps.claimLost(), false);
  end.resolve({ state: "interrupted" });
  await turn();
  assert.deepEqual(trace, [
    [0, "claim"], [0, "start"], [1_000, "renew"], [2_000, "renew"],
    [2_000, "drained 1/1"], [2_000, "stop shutdown"], [2_000, "abort"], [2_000, "stop by 5000"],
    [3_000, "renew"], [4_000, "renew"], [5_000, "renew"], [6_000, "renew"], [7_000, "renew"],
    [8_000, "renew"], [8_000, "kill loop"], [8_000, "unwatch"], [8_000, "remove presence"], [8_000, "closed"],
  ]);
  // The release never landed, so the drain written as the close began is what the claim says.
  assert.deepEqual(await attempts(), [[1, "drain"]]);
});

// The close reads its runs' ends (closingEnds) after the stop's window is fixed (beginStop) and before it waits for the
// loops: a wall clock stepped while that read is in flight (an NTP step, back or forward) leaves the window where it was
// fixed, on the monotonic clock the claims' ledger flush reads too (ProcessClose.stopLeftMs). The runner gives up its
// claims at that one instant, as an unstepped close does: never the step later while a release that ended at it hands
// back, nor at once while a release is still flushing toward it.
for (const [stepMs, words] of [[-60_000, "back 60 s"], [0, "not at all"], [8_000, "forward 8 s"]]) {
  test(`a wall clock stepped ${words} while the close reads its runs' ends gives up the claim at the window's end the flush shares`, options, async (t) => {
    const asked = Promise.withResolvers();
    const held = Promise.withResolvers();
    // Only the close's read is held: the runner reads its runs' commands before the close too.
    let closing;
    const { close, tick, deps, trace, end } = await fixture(t, {
      async commandsOf() {
        if (closing) { asked.resolve(); await held.promise; }
        return new Map();
      },
    });
    // The timers' clock, which no wall-clock step moves: the close's monotonic clock follows it.
    const ticks = Date.now.bind(Date);
    t.mock.method(performance, "now", () => ticks());
    closing = close();
    await tick(1_000);
    await tick(1_000);
    await asked.promise;
    t.mock.method(Date, "now", () => ticks() + stepMs);
    held.resolve();
    await turn();
    assert.equal(deps.stopLeftMs(), 6_000, "the window's end the claims' flush reads did not move with the step");
    for (let i = 0; i < 5; i++) await tick(1_000);
    await tick(999);
    assert.equal(deps.stillHolds(), true, "still held 1 ms before the window's end");
    assert.equal(trace.some(([, what]) => what === "closed"), false, "the close did not end before the window's end");
    await tick(1);
    for (let i = 0; i < 20 && !trace.some(([, what]) => what === "closed"); i++) await turn();
    assert.ok(trace.some(([, what]) => what === "closed"), "the close ended at the window's end");
    await closing;
    assert.equal(deps.stillHolds(), false);
    end.resolve({ state: "interrupted" });
  });
}

// A loop's release under way as its runner closes (loop/release.ts): its tool host's release never answers, so it is cut
// at the close's release cut (LoopDeps.releaseBy, its reserve before the window's end), and the cut's booking (each
// host's releaseCut) and record (KINDS.releaseCut) land after it, while the claim is still held. A wall clock stepped
// while the close reads its runs' ends moves neither that cut nor the runner's wait for the window's end, so the cut is
// booked and written before the runner gives up the claim and kills what is left: back (never the step later, past the
// runner's kill), forward (never early), or not at all (the same instant as the fixed cut).
for (const [stepMs, words] of [[-8_000, "back 8 s"], [0, "not at all"], [2_000, "forward 2 s"]]) {
  test(`a release under way, cut by the close, is booked and written before the runner's wait ends (wall clock stepped ${words} as the close reads its runs' ends)`, options, async (t) => {
    const asked = Promise.withResolvers();
    const held = Promise.withResolvers();
    let closing;
    const { server, claim, close, tick, deps, trace, end } = await fixture(t, {
      async commandsOf() {
        if (closing) { asked.resolve(); await held.promise; }
        return new Map();
      },
    });
    const ticks = Date.now.bind(Date);
    t.mock.method(performance, "now", () => ticks());
    closing = close();
    await tick(1_000);
    await tick(1_000);
    await asked.promise;
    // A paid step of the claim held at 0.5 on the run's ledger, whose cost the tool host knows as 0.3 once its cut books it.
    const ledger = runnerLedger(server, claim(), 40);
    const paid = ledger.over(undefined);
    await paid.admit({ id: "S", name: "browser time", basis: "estimate", holdUsd: 0.5 });
    // The loop's release, begun before the step: its one tool host's release never answers; its cut's booking does.
    const cuts = [];
    const booked = [];
    const releasing = createReleaseWindow(deps, {
      gate: undefined, settled: undefined, parked: undefined, clearParked() {}, hostReleased: false,
      specNow: { lifecycle: { beforeRelease: [() => new Promise(() => {})], releaseCut: [async () => {
        // Booked as a tool host's cut books (tools.ts releaseCut: its charge, then the ledger idle before it returns).
        await paid.settle("S", 0.3);
        assert.equal(await ledger.flush(5_000), true, "the cut's booking written");
        booked.push(ticks() - start);
      }] } },
    }).hooksFor({ commit: async (change) => change({ appendEntry: (_, entry) => void cuts.push([ticks() - start, entry.kind]) }) })();
    t.mock.method(Date, "now", () => ticks() + stepMs);
    held.resolve();
    await turn();
    // The close's release cut: the cleanup and its margin from the close's start (7 000), a second before its end.
    for (let i = 0; i < 4; i++) await tick(1_000);
    await tick(999);
    assert.deepEqual(cuts, [], "not cut before the close's release cut");
    await tick(1);
    // The booking's write is real store I/O: waited for on the process's real clock (a hang guard; the mocked clocks stand).
    const guard = process.hrtime.bigint() + 10_000_000_000n;
    while (cuts.length === 0 && process.hrtime.bigint() < guard) await turn();
    assert.deepEqual(booked, [7_000], "the cut's booking ran at the close's release cut");
    assert.deepEqual(cuts, [[7_000, KINDS.releaseCut]], "and the cut was written then");
    assert.equal(deps.stillHolds(), true, "while the claim is still held");
    assert.equal(trace.some(([, what]) => what === "closed"), false, "before the runner's wait for the window's end ended");
    await tick(1_000);
    for (let i = 0; i < 20 && !trace.some(([, what]) => what === "closed"); i++) await turn();
    // (The trace's times read the stepped wall clock: the close ended at the window's end on the timers' clock.)
    assert.ok(trace.some(([, what]) => what === "closed"), "the close ended at the window's end, after the cut");
    await closing;
    await releasing;
    // What the run's next claim counts for the step: the 0.3 the cut booked, never its 0.5 hold.
    assert.equal(await runnerLedger(server, claim(), 40).spentUsd(), 0.3, "the step booked at what it cost, not at its hold");
    end.resolve({ state: "interrupted" });
  });
}

// A lost create's recovery under way as its runner closes, deaf to its signal and bounded far past the close's window
// (recoveriesDone): the close waits for it no later than that window's end, read off the close's monotonic clock as its
// wait for its loops is. A wall clock stepped back while the close reads its runs' ends never keeps the claim held and
// renewed past that end, after the run's processes are killed; forward or not at all, the close ends there too.
for (const [stepMs, words] of [[-8_000, "back 8 s"], [0, "not at all"], [2_000, "forward 2 s"]]) {
  test(`a recovery that never ends, with the wall clock stepped ${words} while the close reads its runs' ends, gives the claim up at the window's end`, options, async (t) => {
    const { recoverCreate } = await import("@parcha/agentrun-computer");
    const asked = Promise.withResolvers();
    const held = Promise.withResolvers();
    let closing;
    const { close, tick, deps, trace, end } = await fixture(t, {
      async commandsOf() {
        if (closing) { asked.resolve(); await held.promise; }
        return new Map();
      },
    });
    const ticks = Date.now.bind(Date);
    t.mock.method(performance, "now", () => ticks());
    // Its search answers only once the test is over, whatever its signal says: the recovery outlives the close's window.
    const answer = Promise.withResolvers();
    const recovering = recoverCreate("browser", () => answer.promise, async () => ({ ok: true, value: undefined }), async () => {}, 600_000).catch(() => {});
    t.after(async () => { answer.resolve({ ok: true, value: [] }); await recovering; });
    closing = close();
    await tick(1_000);
    await tick(1_000);
    await asked.promise;
    t.mock.method(Date, "now", () => ticks() + stepMs);
    held.resolve();
    await turn();
    for (let i = 0; i < 5; i++) await tick(1_000);
    await tick(999);
    assert.equal(deps.stillHolds(), true, "still held 1 ms before the window's end");
    await tick(1);
    // Mocked timers run one due now only on a tick: tick(0) runs the close's last waits, never anything later.
    for (let i = 0; i < 20 && !trace.some(([, what]) => what === "closed"); i++) await tick(0);
    const at = (what) => trace.findIndex(([, one]) => one === what);
    assert.ok(at("closed") >= 0, `the close ended at the window's end, the recovery still under way: ${JSON.stringify(trace.slice(-6))}`);
    assert.equal(deps.stillHolds(), false, "its claim given up");
    assert.ok(at("kill loop") < at("unwatch") && at("unwatch") < at("closed"), "the run's processes killed, then its timers stopped and the close ended");
    assert.equal(trace.slice(at("kill loop")).filter(([, what]) => what === "renew").length, 0, "no renewal after the kill");
    await closing;
    end.resolve({ state: "interrupted" });
  });
}

test("kill stops timers without a graceful write even if the loop answers later", options, async (t) => {
  const { runner, server, trace, attempts, tick, end, writes, deps } = await fixture(t);
  const before = await server.runs.get(id);
  runner.kill();
  assert.equal(deps.stillHolds(), false);
  end.resolve({ state: "interrupted" });
  await tick(25_000);
  await runner.close();
  await Promise.all(writes);
  assert.deepEqual(await server.runs.get(id), before);
  assert.equal(writes.length, 0);
  assert.deepEqual(await attempts(), [[1, null]]);
  assert.deepEqual(trace, [[0, "claim"], [0, "start"], [0, "unwatch"]]);
});

test("a stop's grace: held longer by a release that still gets further, ended at its own time by one that says nothing, and never held past the close's window, known before or after", async () => {
  const took = async (grace) => {
    const began = Date.now();
    await grace.over;
    grace.clear();
    return Date.now() - began;
  };
  const plain = took(stopGrace(Date.now() + 200, Infinity));
  const held = stopGrace(Date.now() + 200, Infinity);
  held.hold(300);
  held.hold(300);
  const inWindow = stopGrace(Date.now() + 200, Date.now() + 400);
  inWindow.hold(60_000);
  const closing = stopGrace(Date.now() + 200, Infinity);
  closing.hold(60_000);
  closing.cut(Date.now() + 300);
  closing.hold(60_000);
  // A close whose window ends after the grace, and a hold after it: the window still ends it.
  const later = stopGrace(Date.now() + 200, Infinity);
  later.cut(Date.now() + 500);
  later.hold(60_000);
  const [a, b, c, d, e] = await Promise.all([plain, took(held), took(inWindow), took(closing), took(later)]);
  assert.ok(a >= 190 && a < 700, `alone: ${a}`);
  assert.ok(b >= 790, `held: ${b}`);
  for (const [name, ms, at] of [["window known", c, 390], ["cut after a hold", d, 290], ["cut before a hold", e, 490]]) assert.ok(ms >= at && ms < 5_000, `${name}: ${ms}`);
});
