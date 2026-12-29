import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { startRunner } from "../dist/runner/runner.js";
import { Fenced } from "../dist/store/index.js";
import { fakeClock, fauxLoops, observed, queue, recorder, stores } from "./runner-support.mjs";

const timing = { leaseMs: 60_000, stopMarginMs: 5_000, renewEveryMs: 10_000, lateMarginMs: 1_000 };
const start = 1_000_000;

// Tick the interval independently of the lease clock. Only the latter can fire a deadline.
async function fixture(t) {
  const clock = fakeClock(start);
  const { server, runners: [raw] } = await stores({ time: clock.now });
  await queue(server, "run-1");
  const trace = [];
  const released = Promise.withResolvers();
  const note = (step) => trace.push([clock.now() - start, step]);
  const store = {
    ...observed(raw, recorder()),
    runAttempts: {
      ...raw.runAttempts,
      async lapsed() { note("lapse"); },
    },
  };
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: start });
  const tick = async () => {
    t.mock.timers.tick(timing.renewEveryMs);
    await nextTurn();
  };
  const run = (options) => {
    const runner = startRunner({
      store, clock, name: "runner-a", live: false, loops: 1, ...timing, ...options,
      onEvent(event) {
        if (event.type === "claim-revived") note(`revived ${event.lateMs}`);
        if (event.type === "claim-lost") note(`lost ${event.why}`);
        if (event.type === "released") { note("released"); released.resolve(); }
      },
    });
    t.after(() => runner.kill());
    return runner;
  };
  return { clock, store, trace, note, tick, run, released };
}

test("a refusal crosses one revival and retries on the new lease, whose own deadline still fires", { timeout: 20_000 }, async (t) => {
  const { clock, store, trace, note, tick, run } = await fixture(t);
  const started = Promise.withResolvers();
  const blocked = Promise.withResolvers();
  const refusal = Promise.withResolvers();
  const end = Promise.withResolvers();
  const leases = [];
  let busy = true;
  store.renewMany = async ([claim], { revive, deadlineMs }) => {
    note(revive ? `revive ${deadlineMs}` : "renew");
    if (busy) {
      busy = false;
      return [{ kind: "busy" }];
    }
    const kept = { ...claim, kind: "renewed", until: clock.now() + timing.leaseMs };
    leases.push(kept);
    return [kept];
  };
  store.take = async (claim, id) => {
    note(`take ${id} on lease ${leases.indexOf(claim) + 1}`);
    if (claim === leases[0]) {
      blocked.resolve();
      await refusal.promise;
      throw new Fenced(claim.runId, claim.epoch);
    }
  };
  const runner = run({
    createLoop(deps) {
      deps.signal.addEventListener("abort", () => note("abort"));
      return {
        start(claim) { started.resolve({ claim, deps }); return end.promise; },
        async stop(reason) { note(`stop ${reason.kind}`); },
      };
    },
  });
  const { claim, deps } = await started.promise;
  await deps.delivered;
  await tick();
  assert.equal(runner.held()[0], claim);
  clock.advance(5_000);
  await tick();
  assert.equal(runner.held()[0], leases[0]);
  const pending = deps.refuse(1, "closed");
  await blocked.promise;
  busy = true;
  clock.advance(85_000);
  refusal.resolve();
  await tick(); // The regular renewal is suppressed while reviving.
  assert.equal(runner.held()[0], leases[0]);
  clock.advance(250);
  await pending;
  assert.equal(runner.held()[0], leases[1]);
  clock.advance(54_999);
  assert.equal(deps.stillHolds(), true);
  clock.advance(1);
  assert.equal(deps.stillHolds(), false);
  end.resolve({ state: "interrupted" });
  await runner.close();
  assert.deepEqual(trace, [
    [0, "renew"], [5_000, "renew"], [5_000, "take 1 on lease 1"],
    [90_000, "revive 55000"], [90_250, "revive 54750"], [90_250, "revived 30000"],
    [90_250, "take 1 on lease 2"], [145_250, "lost not-renewed"],
    [145_250, "lapse"], [145_250, "stop claim-lost"], [145_250, "abort"],
  ]);
});

for (const outcome of ["refusal", "deadline", "success"]) {
  test(`a renewal fenced during a final commit waits for ${outcome} without counting a revival`, { timeout: 20_000 }, async (t) => {
    const { clock, store, trace, note, tick, run, released } = await fixture(t);
    const sent = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const journal = store.journal;
    store.journal = (claim) => new Proxy(journal(claim), {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (...args) => {
          note("commit");
          sent.resolve();
          await reply.promise;
          if (outcome !== "success") throw new Fenced(claim.runId, claim.epoch);
          return value.apply(target, args);
        };
      },
    });
    store.renewMany = async ([claim], { revive }) => {
      note(revive ? "unexpected revive" : "fenced");
      return [new Fenced(claim.runId, claim.epoch)];
    };
    const release = store.release;
    store.release = async (...args) => {
      note("release");
      return release(...args);
    };
    const { createLoop, loops } = fauxLoops({ turns: 0 });
    const runner = run({ createLoop });
    await sent.promise;
    await tick();
    await tick();
    assert.deepEqual(trace, [[0, "commit"], [0, "fenced"]]);
    clock.advance(outcome === "deadline" ? 85_000 : 100);
    if (outcome === "deadline") assert.equal(loops[0].deps.signal.aborted, true);
    reply.resolve();
    if (outcome === "success") await released.promise;
    await nextTurn();
    await runner.close();
    const at = clock.now() - start;
    assert.deepEqual(trace, [
      [0, "commit"], [0, "fenced"],
      ...(outcome === "success" ? [[at, "release"], [at, "released"]] : [[at, "lost fenced"], [at, "lapse"]]),
    ]);
  });
}

test("a runner ending a failed loop renews during census and stops before release", { timeout: 20_000 }, async (t) => {
  const { store, trace, note, tick, run } = await fixture(t);
  const counting = Promise.withResolvers();
  const counted = Promise.withResolvers();
  const releasing = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  store.renewMany = async () => {
    note("renew");
    return [{ kind: "busy" }];
  };
  const release = store.release;
  store.release = async (...args) => {
    note("release");
    releasing.resolve();
    await proceed.promise;
    return release(...args);
  };
  const runner = run({
    createLoop: () => ({
      async start() { throw new Error("loop failed"); },
      async stop() {},
    }),
    census() {
      note("census");
      counting.resolve();
      return counted.promise;
    },
  });
  await counting.promise;
  await tick();
  counted.resolve(undefined);
  await releasing.promise;
  await tick();
  proceed.resolve();
  await runner.close();
  assert.deepEqual(trace, [[0, "census"], [0, "renew"], [0, "release"], [0, "released"]]);
});
