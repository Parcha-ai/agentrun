// A runner's close applies a stop or cancel a person sent before it that no delivery had handed on yet (the command poll's
// tick had not come): that run ends stopped, its row taken, before close resolves, and the next start never resumes it.
// A run with no such row is still stopped for a shutdown and released running, for the next runner. The command poll is
// set far past the case, so only the close can read the rows: ordered by events, never by time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sendCommand } from "../dist/runner/commands.js";
import { runnerStopBy, startRunner } from "../dist/runner/runner.js";
import * as plan from "../dist/chatgpt-plan.js";
import { commandRow, fauxLoops, queue, stores, until } from "./runner-support.mjs";

const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 5_000, pollMs: 20, commandPollMs: 600_000 };

for (const kind of ["cancel", "stop"]) {
  test(`a ${kind} sent before a runner's close, never delivered, ends its run at the close: stopped, its row taken; the run beside it with none is released running`, async (t) => {
    const { server, runners: [store] } = await stores({ runners: 1 });
    // Long enough that neither run ends on its own before the close.
    const faux = fauxLoops({ turns: 1_000, turnMs: 20 });
    const runner = startRunner({ store, createLoop: faux.createLoop, name: "runner-a", ...TIMING });
    t.after(() => runner.close());
    await queue(server, "run-1");
    await queue(server, "run-2");
    await until(() => faux.loops.length === 2, "both runs claimed");
    const row = await sendCommand(server, "run-1", { kind });
    await runner.close();
    const ended = await server.runs.get("run-1");
    assert.deepEqual([ended.state, ended.runner], ["stopped", null], `run-1 ended at the close: ${JSON.stringify(ended)}`);
    assert.notEqual((await commandRow(server, "run-1", row.id)).takenAt, null, "its row is taken");
    const loopOf = (runId) => faux.loops.find((loop) => loop.claim.runId === runId);
    assert.deepEqual(loopOf("run-1").stopCalls.map((call) => [call.kind, call.commandId, call.cancel ?? false]), [["command", row.id, kind === "cancel"]], "stopped by its row, never for a shutdown");
    const released = await server.runs.get("run-2");
    assert.deepEqual([released.state, released.runner], ["running", null], `run-2 released for the next runner: ${JSON.stringify(released)}`);
    assert.deepEqual(loopOf("run-2").stopCalls.map((call) => call.kind), ["shutdown"]);
  });
}

test("a close's read of the stop rows and its loops' stop share one window (runnerStopBy): a stalled read and a loop that never stops end the close at that window, never later", async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  // A loop that ignores its stop and keeps committing, beside a read that never answers.
  const faux = fauxLoops({ stubborn: true, turnMs: 20 });
  t.after(() => faux.loops.forEach((loop) => (loop.halted = true)));
  // The close's read stalls, not the claim's own read of the run's rows (a queued run's claim reads them too).
  let stall = false;
  const stalled = new Proxy(store, {
    get(target, prop) {
      if (prop === "commandsOf") return (...args) => (stall ? new Promise(() => {}) : target.commandsOf(...args));
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // No computer provider here: no cleanup bound to wait out (cleanupMs 0), so the window is the release's margin (2 s,
  // shorter than the default's 5 s) and the stop's (5 s), longer than the lease less its margin (3 s).
  const window = { leaseMs: 6_000, stopMarginMs: 3_000, renewEveryMs: 1_000, cleanupMs: 0, releaseMarginMs: 2_000 };
  const bound = runnerStopBy(0, 0, window.leaseMs, window.stopMarginMs, window.cleanupMs, window.releaseMarginMs);
  assert.equal(bound, 5_000);
  const runner = startRunner({ store: stalled, createLoop: faux.createLoop, name: "runner-a", ...TIMING, ...window });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => faux.loops.length === 1, "the run claimed");
  stall = true;
  const startedAt = Date.now();
  await runner.close();
  const took = Date.now() - startedAt;
  // runnerStopBy's window (no drain here): 5 s, the read's 3 s inside it, never 3 s + 5 s.
  assert.ok(took >= bound - 100 && took < bound + 2_000, `the close took the one window: ${took} ms`);
});

// What a runner's caller stops when told (loopsStopping: a ChatGPT renewal) is served at most RUNNER_RENEWALS_SERVED_MS
// from the close's start, or to the drain's end if that comes first, and what it then waits for ends by the `by` it is
// handed: so a renewal sent near the end of a long drain (the CLI's 30 s) is never in flight past a shipped grace.
test("a close with a drain longer than RUNNER_RENEWALS_SERVED_MS tells its caller that long after it begins, not at the drain's end, with an end at most the close's window from then", async (t) => {
  const { RUNNER_RENEWALS_SERVED_MS } = await import("../dist/runner/runner.js");
  const { server, runners: [store] } = await stores({ runners: 1 });
  // A run that goes on through the whole drain.
  const faux = fauxLoops({ turns: 1_000, turnMs: 20 });
  t.after(() => faux.loops.forEach((loop) => (loop.halted = true)));
  const runner = startRunner({ store, createLoop: faux.createLoop, name: "runner-a", ...TIMING, drainMs: 10_000 });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => faux.loops.length === 1, "the run claimed");
  const told = [];
  const startedAt = Date.now();
  await runner.close((by) => told.push({ at: Date.now() - startedAt, by }));
  assert.equal(told.length, 1, `told once: ${JSON.stringify(told)}`);
  assert.ok(told[0].at >= 3_900 && told[0].at < 5_000, `told RUNNER_RENEWALS_SERVED_MS (${RUNNER_RENEWALS_SERVED_MS} ms) in, not at the drain's end (10 s): ${told[0].at} ms`);
  assert.ok(told[0].by - (startedAt + told[0].at) <= TIMING.leaseMs - TIMING.stopMarginMs + 50, `handed the window from then: ${told[0].by - startedAt} ms`);
});

test("a close with no drain tells its caller once its loops are told to stop, after its read of the stop rows, and hands it a whole window from then: a renewal sent while the read stalled gets its full wait, and the tell is never later than RUNNER_RENEWALS_SERVED_MS", async (t) => {
  const { RUNNER_RENEWALS_SERVED_MS } = await import("../dist/runner/runner.js");
  const { server, runners: [store] } = await stores({ runners: 1 });
  const faux = fauxLoops({ turns: 1_000, turnMs: 20 });
  t.after(() => faux.loops.forEach((loop) => (loop.halted = true)));
  let stall = false;
  const stalled = new Proxy(store, {
    get(target, prop) {
      if (prop === "commandsOf") return (...args) => (stall ? new Promise(() => {}) : target.commandsOf(...args));
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const window = { leaseMs: 8_000, stopMarginMs: 3_000, renewEveryMs: 1_000 };
  const runner = startRunner({ store: stalled, createLoop: faux.createLoop, name: "runner-a", ...TIMING, ...window });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => faux.loops.length === 1, "the run claimed");
  stall = true;
  const told = [];
  const startedAt = Date.now();
  await runner.close((by) => told.push({ at: Date.now() - startedAt, by, stops: faux.loops[0].stopCalls.map((call) => call.kind) }));
  assert.equal(told.length, 1, `told once: ${JSON.stringify(told)}`);
  // After the loops are told to stop: a live loop's renewal is served while the read waits.
  assert.deepEqual(told[0].stops, ["shutdown"], "told once the loop was told to stop");
  // The read stalls its whole bound (3 s here): a renewal a run sent meanwhile is handed a whole window from the tell, not
  // the rest of the one the read began (2 s), and the tell is still inside RUNNER_RENEWALS_SERVED_MS, so its end is too.
  const stopWindow = window.leaseMs - window.stopMarginMs;
  assert.ok(told[0].at >= 2_900 && told[0].at <= RUNNER_RENEWALS_SERVED_MS + 100, `told after the stalled read, inside RUNNER_RENEWALS_SERVED_MS: ${told[0].at} ms`);
  assert.ok(told[0].by - (startedAt + told[0].at) >= stopWindow - 50, `handed a whole window from the tell: ${told[0].by - startedAt - told[0].at} ms of ${stopWindow}`);
  assert.ok(told[0].by - startedAt <= RUNNER_RENEWALS_SERVED_MS + stopWindow + 100, `and never past RUNNER_RENEWALS_SERVED_MS and a window: ${told[0].by - startedAt} ms`);
  // What the wrappers drain renewals for from there: the window's rest, never past it, never over RENEWAL_DRAIN_MS.
  const now = Date.now();
  assert.ok(plan.renewalDrainFor(now + 5_000) <= 5_000 && plan.renewalDrainFor(now + 5_000) > 4_900, "a window shorter than RENEWAL_DRAIN_MS bounds the drain");
  assert.equal(plan.renewalDrainFor(now + 600_000), plan.RENEWAL_DRAIN_MS, "a longer window leaves RENEWAL_DRAIN_MS");
  assert.equal(plan.renewalDrainFor(now - 1_000), 0, "a window already over leaves none");
  assert.equal(plan.renewalDrainFor(undefined), plan.RENEWAL_DRAIN_MS, "no window (a close already made) leaves RENEWAL_DRAIN_MS");
  // The 29 s every shipped grace holds is the renewal's own worst case after its last send, not the lease's window by
  // chance: a longer refresh or write deadline must raise the bound (and the window that drains it), or this fails.
  const { RUNNER_RENEWAL_BOUND_MS, RUNNER_LEASE_MS, RUNNER_STOP_MARGIN_MS } = await import("../dist/runner/runner.js");
  assert.equal(RUNNER_RENEWAL_BOUND_MS, RUNNER_RENEWALS_SERVED_MS + plan.RENEWAL_DRAIN_MS, "the bound: renewals served, then one renewal's whole drain");
  assert.ok(plan.RENEWAL_DRAIN_MS <= RUNNER_LEASE_MS - RUNNER_STOP_MARGIN_MS, "the window a close hands holds a renewal's whole drain");
});

test("a loop a stop row stops, still going at the end of the close's window, has its signal aborted before the close gives up its claim: nothing of it outlives the close", async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  // A loop whose stop() only notes the row (as the learning loop's did), and whose work ends only on its signal.
  const seen = { stops: [], aborted: null };
  // The claim's first delivery (deps.delivered): the stop is sent only once it is done. Sent as soon as the run's row
  // names the runner, the stop could land before the claim's read of a queued run's rows, and the claim then ends the
  // run with no loop at all (a stop wins over a queued run's first input): no stop() ever, and a close with nothing to do.
  let firstDelivery;
  const createLoop = (deps) => {
    firstDelivery = deps.delivered;
    return {
      start: () => new Promise((resolve) => deps.signal.addEventListener("abort", () => ((seen.aborted = Date.now()), resolve({ state: "interrupted" })), { once: true })),
      command: async () => ({ taken: true }),
      stop: async (reason) => void seen.stops.push(reason.kind),
    };
  };
  // No computer provider here (cleanupMs 0) and a 1 s release margin: the close's window is the lease less its margin
  // (5 s), not the default cleanup bound and margins (38 s).
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING, leaseMs: 8_000, stopMarginMs: 3_000, cleanupMs: 0, releaseMarginMs: 1_000 });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => firstDelivery !== undefined, "the run claimed, its loop made");
  await firstDelivery;
  await sendCommand(server, "run-1", { kind: "stop" });
  const startedAt = Date.now();
  await runner.close();
  assert.deepEqual(seen.stops, ["command"], "stopped by its row, never for a shutdown");
  assert.ok(seen.aborted !== null && seen.aborted - startedAt >= 4_900, `its signal was kept whole for its end, then aborted at the window's end: ${seen.aborted === null ? "never" : seen.aborted - startedAt} ms`);
});

test("at the end of the close's window, a loop still going is told to kill its processes now (Loop.killNow); one that ended in its stop is not", async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  // run-hung never ends on its stop (a stopped process); run-quick ends as soon as it is told to stop.
  const kills = [];
  const made = [];
  const delivered = [];
  const createLoop = (deps) => {
    delivered.push(deps.delivered);
    let runId;
    let end;
    // Its signal's abort (a shutdown's stop aborts it) ends neither: a run's process ends only when it exits.
    const ended = new Promise((resolve) => (end = resolve));
    return {
      start: (claim) => {
        runId = claim.runId;
        made.push(runId);
        return ended;
      },
      command: async () => ({ taken: true }),
      stop: async () => {
        if (runId === "run-quick") end({ state: "interrupted" });
      },
      killNow: () => void kills.push({ runId, at: Date.now() }),
    };
  };
  // No computer provider (cleanupMs 0), a 1 s release margin: the window is the lease less its margin, 5 s.
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING, leaseMs: 8_000, stopMarginMs: 3_000, cleanupMs: 0, releaseMarginMs: 1_000 });
  t.after(() => runner.close());
  await queue(server, "run-hung");
  await queue(server, "run-quick");
  await until(() => made.length === 2, "both runs claimed");
  await Promise.all(delivered);
  const startedAt = Date.now();
  await runner.close();
  assert.deepEqual(kills.map((kill) => kill.runId), ["run-hung"], `only the loop still going was killed: ${JSON.stringify(kills)}`);
  assert.ok(kills[0].at - startedAt >= 4_500, `killed at the window's end, not before: ${kills[0].at - startedAt} ms`);
});

test("a close whose read of the stop rows never answers is bounded by the stop margin: the run is stopped for a shutdown and released, its cancel left for the next claim", async (t) => {
  const { server, runners: [store] } = await stores({ runners: 1 });
  const faux = fauxLoops({ turns: 1_000, turnMs: 20 });
  // The store answers every read but the close's one (the command poll never ticks here): that one never answers. The
  // claim's own first delivery (its read of the run's rows, store.commands) is told as it returns: the cancel is sent
  // only after it, so that read can never find the cancel and stop the run itself. On a loaded machine it could, and the
  // run ended stopped before the close read anything.
  let delivered = () => {};
  const firstDelivery = new Promise((resolve) => (delivered = resolve));
  // The close's read stalls, not the claim's own read of the run's rows (a queued run's claim reads them too).
  let stall = false;
  const stalled = new Proxy(store, {
    get(target, prop) {
      if (prop === "commandsOf") return (...args) => (stall ? new Promise(() => {}) : target.commandsOf(...args));
      if (prop === "commands") return (...args) => target.commands(...args).finally(() => delivered());
      // The row is meant to reach the runner only through its poll and the close's read: a write's wake would hand it on.
      if (prop === "watchCommands") return () => () => {};
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const events = [];
  const runner = startRunner({ store: stalled, createLoop: faux.createLoop, name: "runner-a", ...TIMING, stopMarginMs: 1_000, onEvent: (event) => events.push(event) });
  t.after(() => runner.close());
  await queue(server, "run-1");
  await until(() => faux.loops.length === 1, "the run claimed");
  stall = true;
  await firstDelivery;
  // One turn more: the runner's own continuation of that read (its cursor moved past what it found) has run.
  await new Promise((resolve) => setImmediate(resolve));
  const row = await sendCommand(server, "run-1", { kind: "cancel" });
  const startedAt = Date.now();
  await runner.close();
  assert.ok(Date.now() - startedAt < 10_000, `the close resolved within its bounds: ${Date.now() - startedAt} ms`);
  const released = await server.runs.get("run-1");
  assert.deepEqual([released.state, released.runner], ["running", null], `released for the next runner: ${JSON.stringify(released)}`);
  assert.equal((await commandRow(server, "run-1", row.id)).takenAt, null, "its cancel is left untaken for the next claim");
  assert.deepEqual(faux.loops[0].stopCalls.map((call) => call.kind), ["shutdown"]);
  assert.ok(events.some((event) => event.type === "error" && event.step === "commands" && /took longer than 1000 ms/.test(event.message)), `the close said why: ${JSON.stringify(events.filter((event) => event.type === "error"))}`);
});

// A run its ChatGPT renewal hands back in a close (LoopDeps.handBack: PlanStopping in the drain) is handed no more rows,
// and the close reads none for it: a person's stop or cancel sent before it, that no delivery had handed on yet, is read
// by the hand-back itself, so the run ends on it at this close rather than resuming on the next start to end there.
for (const kind of ["cancel", "stop"]) {
  test(`a run handed back in a close (LoopDeps.handBack) ends on a ${kind} sent before it that no delivery handed on: stopped by its row, never for a shutdown, its row taken`, async (t) => {
    const { server, runners: [store] } = await stores({ runners: 1 });
    const faux = fauxLoops({ turns: 1_000, turnMs: 20 });
    // Rows reach the runner only through its reads (no write's wake hands one on); the claim's first read is told.
    let delivered = () => {};
    const firstDelivery = new Promise((resolve) => (delivered = resolve));
    const quiet = new Proxy(store, {
      get(target, prop) {
        if (prop === "commands") return (...args) => target.commands(...args).finally(() => delivered());
        if (prop === "watchCommands") return () => () => {};
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const runner = startRunner({ store: quiet, createLoop: faux.createLoop, name: "runner-a", ...TIMING, drainMs: 10_000 });
    t.after(() => runner.close());
    await queue(server, "run-1");
    await until(() => faux.loops.length === 1, "the run claimed");
    await firstDelivery;
    // One turn more: the runner's own continuation of that read has run.
    await new Promise((resolve) => setImmediate(resolve));
    const row = await sendCommand(server, "run-1", { kind });
    const closing = runner.close();
    // In the drain, a renewal the run needs is refused as the runner stops: its plan reader hands the run back.
    await faux.loops[0].deps.handBack();
    assert.deepEqual(faux.loops[0].stopCalls.map((call) => [call.kind, call.commandId, call.cancel ?? false]), [["command", row.id, kind === "cancel"]], "stopped by its row, never for a shutdown");
    await closing;
    const ended = await server.runs.get("run-1");
    assert.deepEqual([ended.state, ended.runner], ["stopped", null], `ended at the close: ${JSON.stringify(ended)}`);
    assert.notEqual((await commandRow(server, "run-1", row.id)).takenAt, null, "its row is taken");
  });
}

test("a runner refuses a release margin that is not a finite number of ms, 0 or more: close()'s window would have no end to keep for the cut's booking", async () => {
  const { runners: [store] } = await stores({ runners: 1 });
  for (const releaseMarginMs of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
    assert.throws(() => startRunner({ store, createLoop: () => assert.fail("no loop"), name: "runner-a", ...TIMING, releaseMarginMs }), RangeError, `refused: ${releaseMarginMs}`);
  }
});
