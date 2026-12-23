// B2c: a claim lost mid-turn ends the session through the adapter, on pi through the adapter loop (runner/adapter-loop.ts).
// On a claim loss (the runner's self-stop at the renew deadline, or a renew refused as Fenced once another runner took the
// claim) the loop ends its session with the adapter's interrupt() and then close(), once each and in that order; nothing
// of the lost claim's epoch reaches the store after the loss; and the run can be claimed again. This is the path a CLI
// adapter's kill rides once the CLI adapters run on this loop (E): interrupt() is where the adapter stops its process.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { fakeClock, nextOrder, observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { suiteTools } = await import("../dist/runner/conformance/harness.js");

// A lease no stall of a loaded machine runs out: the claim is lost only where a case loses it, at the claim deadline the
// test moves (fakeClock, the runner's own clock for its deadline) or by the store's clock jumping past it. The renew
// tick is short, so a renew answered Fenced comes within one; only the lease is long.
const TIMING = { ...STEADY_LEASE, renewEveryMs: 100, pollMs: 20, commandPollMs: 20 };
/** The claim deadline, from the claim: its lease less the stop margin (RunnerOptions.stopMarginMs). */
const DEADLINE_MS = TIMING.leaseMs - TIMING.stopMarginMs;
const WAIT_MS = 10_000;
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** A runner on run-1 whose pi session is mid-turn in the slow tool, with its session's interrupt and close spied on. */
async function midTurn(t, timing = {}) {
  const opened = await stores({ runners: 1 });
  const record = recorder();
  await queue(opened.server, "run-1");
  const { tools, letSlowGo, slowStarted } = suiteTools();
  const calls = [];
  const stops = [];
  const base = piAdapterSpec({ script: [{ call: "slow" }, { say: "done" }], tools, hooks: quiet });
  const spec = async (claim, run) => {
    const given = await base(claim, run);
    const open = given.adapter.open;
    const adapter = {
      ...given.adapter,
      open: async (sessionSpec, io) => {
        const session = await open(sessionSpec, io);
        const interrupt = session.interrupt.bind(session);
        const close = session.close.bind(session);
        session.interrupt = async () => (calls.push({ call: "interrupt", epoch: claim.epoch, order: nextOrder() }), interrupt());
        session.close = async () => (calls.push({ call: "close", epoch: claim.epoch, order: nextOrder() }), close());
        return session;
      },
    };
    return { ...given, adapter };
  };
  const inner = createAdapterLoop(spec);
  // `hold()`: the loop's journal commits wait from here until the returned release, so a case orders the store's answer
  // to the runner (a renew answered Fenced) before pi's next commit meets the fence itself.
  const held = { gate: undefined };
  const hold = () => {
    let release;
    held.gate = new Promise((resolve) => (release = resolve));
    return () => {
      held.gate = undefined;
      release();
    };
  };
  // The loop's stop as the runner tells it, in the order things happened, with the stop's own promise: it returns once
  // the loop's run has finished (its session closed, no write in flight), so a test waits on that, never on the clock.
  const createLoop = (deps) => {
    const loop = inner(deps);
    return {
      ...loop,
      stop: (reason) => {
        const order = nextOrder();
        const done = loop.stop(reason);
        const each = { kind: reason.kind, order, returned: false };
        done.then(() => (each.returned = true), () => (each.returned = true));
        stops.push(each);
        return done;
      },
    };
  };
  const runner = startRunner({ store: observed(opened.runners[0], record), createLoop: commitsHeldBy(held, createLoop), name: "runner-a", ...TIMING, ...timing });
  t.after(async () => {
    letSlowGo();
    await runner.close();
  });
  await slowStarted;
  return { ...opened, record, runner, calls, stops, letSlowGo, hold };
}

/** `createLoop` with its journal's commits held while `held.gate` is set (midTurn's hold), then sent on as they were. */
function commitsHeldBy(held, createLoop) {
  return (deps) =>
    createLoop({
      ...deps,
      journal: (claim) => {
        const journal = deps.journal(claim);
        return new Proxy(journal, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (key !== "commit" || typeof value !== "function") return typeof value === "function" ? value.bind(target) : value;
            return async (...args) => {
              if (held.gate) await held.gate;
              return value.apply(target, args);
            };
          },
        });
      },
    });
}

/** The runner's own events, in order: its stop of the loop for the lost claim, then that stop's return (the loop's run
 * finished). The bound only caps a wait on those events; nothing here reads the clock. */
async function stoppedForTheLoss(world, what) {
  const stop = await until(() => world.stops.find((each) => each.kind === "claim-lost"), what, WAIT_MS);
  await until(() => stop.returned, "the loop's stop returned: its run finished", WAIT_MS);
}

/** The checks both losses share: interrupt then close, once each, for epoch 1; no epoch 1 commit after the stop. */
function endedThroughTheAdapter({ calls, stops, record }) {
  const stop = stops.find((each) => each.kind === "claim-lost");
  assert.ok(stop, `the runner stopped the loop for its lost claim: ${JSON.stringify(stops)}`);
  const epochOne = calls.filter((call) => call.epoch === 1);
  assert.deepEqual(epochOne.map((call) => call.call), ["interrupt", "close"], "the session ended with interrupt() then close(), once each");
  assert.ok(epochOne[0].order > stop.order, "interrupt() came after the loss");
  assert.deepEqual(record.commits.filter((commit) => commit.epoch === 1 && commit.startedOrder > stop.order), [], "no commit of epoch 1 started after the loss lands");
}

test("pi through the adapter: a claim lost at the renew deadline mid-turn ends the session with interrupt then close, writes nothing after, and the run is claimed again", async (t) => {
  const clock = fakeClock();
  const world = await midTurn(t, { clock });
  // Every renew fails from here (the store busy): no answer of the store's loses the claim. The loss is the runner's own,
  // at its deadline on the clock the test moves; pi's own timers run as they always do.
  world.record.blockRenew.add("runner-a");
  clock.advance(DEADLINE_MS - 1);
  assert.deepEqual(world.stops, [], "not stopped before its deadline");
  clock.advance(1);
  await stoppedForTheLoss(world, "the runner stops the loop at its renew deadline");
  endedThroughTheAdapter(world);
  // Reclaimable: with renews working again, and the store's clock past the lost claim's until, the run is claimed at a
  // new epoch and ends there.
  world.record.blockRenew.delete("runner-a");
  world.clock.skewMs = TIMING.leaseMs * 2;
  world.letSlowGo();
  const row = await until(async () => {
    const now = await world.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run claimed again and ended", 15_000);
  assert.ok(row.epoch >= 2, `claimed again at a new epoch (${row.epoch})`);
});

test("pi through the adapter: a claim fenced mid-turn (another runner took it) ends the session with interrupt then close, and writes nothing after", async (t) => {
  // The runner claims at its start and polls no more: the jumped clock must not let it claim the run again itself.
  const world = await midTurn(t, { pollMs: 60_000 });
  // pi's commits wait until the runner has had the store's answer, so the loss is the runner's (the next renew answered
  // Fenced, within one short renew tick), never pi's own commit meeting the fence first; the lease is long, so no
  // deadline is reached on the way.
  const letCommitsGo = world.hold();
  world.clock.skewMs = TIMING.leaseMs * 2;
  const taken = await world.server.claim("run-1", "runner-z", { leaseMs: 60_000 });
  assert.equal(taken?.epoch, 2, "the other runner's claim: the run was claimable");
  await until(() => world.stops.find((each) => each.kind === "claim-lost"), "the runner stops the loop on the Fenced renew", WAIT_MS);
  letCommitsGo();
  await stoppedForTheLoss(world, "the runner stops the loop for the fenced claim");
  endedThroughTheAdapter(world);
});

// Once a run has paused, a claim settles the turn its record leaves open, as the one an Esc stopped. A turn that failed on
// its own, its claim lost before its end was written, leaves the same record but for its reason: its failure is told.
for (const [cut, ends] of [["its model's failure", "failed"], ["a client's stop", "ended"]]) {
  test(`a paused pi run's first turn ended by ${cut}, the claim lost before its end was written: the next claim leaves the run ${ends}`, async (t) => {
    const opened = await stores({ runners: 1 });
    const record = recorder();
    // No renew until another runner has the run: one sent before the lease's end and read after it would keep the claim.
    record.blockRenew.add("runner-a");
    await queue(opened.server, "run-1");
    const requests = [];
    const asked = Promise.withResolvers();
    const over = Promise.withResolvers();
    const refused = () => new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }), { status: 401, headers: { "content-type": "application/json" } });
    const stalled = (signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
    const fetch = async (_url, init = {}) => {
      requests.push(init.body);
      asked.resolve();
      return ends === "failed" ? refused() : stalled(init.signal);
    };
    const base = piAdapterSpec({ script: [], tools: suiteTools().tools, hooks: quiet }, { fetch });
    const spec = async (claim, run) => {
      const given = await base(claim, run);
      const attached = { held: () => claim.epoch === 1, used: () => {}, pausedOnce: claim.epoch > 1 };
      if (claim.epoch > 1) return { ...given, attached };
      const open = given.adapter.open;
      return {
        ...given,
        attached,
        adapter: {
          ...given.adapter,
          open: async (sessionSpec, io) => {
            const session = await open(sessionSpec, io);
            const turnEnd = session.turnEnd.bind(session);
            // The turn is over on pi's record, and the loop never hears it: its claim is lost first.
            session.turnEnd = async () => {
              over.resolve(await turnEnd());
              return new Promise(() => {});
            };
            if (ends === "ended") void asked.promise.then(() => session.interrupt());
            return session;
          },
        },
      };
    };
    const runner = startRunner({ store: observed(opened.runners[0], record), createLoop: createAdapterLoop(spec), name: "runner-a", ...TIMING });
    t.after(() => runner.close());
    assert.equal((await over.promise).status, ends === "failed" ? "failed" : "interrupted");
    // Another runner takes the run, then is lost too: the first runner, fenced, claims it again. None is given when the
    // first runner's own write met the lapsed lease before that, and it has claimed the run again already.
    opened.clock.skewMs = TIMING.leaseMs * 2;
    const taken = await opened.server.claim("run-1", "runner-z", { leaseMs: TIMING.leaseMs });
    record.blockRenew.delete("runner-a");
    if (taken) opened.clock.skewMs = TIMING.leaseMs * 4;
    const row = await until(async () => {
      const now = await opened.server.runs.get("run-1");
      return now.runner === null && (now.state === "ended" || now.state === "failed") && now;
    }, "the run claimed again and ended", 15_000);
    assert.ok(row.epoch >= 2, `claimed again at a new epoch (${row.epoch})`);
    assert.equal(row.state, ends, JSON.stringify(row));
    assert.equal(requests.length, 1, "nothing sent to the model again");
  });
}
