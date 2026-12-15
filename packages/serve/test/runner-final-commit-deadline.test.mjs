import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { startRunner } from "../dist/runner/runner.js";
import { isFenced } from "../dist/runner/store-port.js";
import { fakeClock, fauxLoops, observed, queue, recorder, stores, within } from "./runner-support.mjs";

// A renewal can see the end's epoch bump before the commit caller sees its reply. The same fence
// can also mean another runner won. Hold the actual store reply in both cases, including a rejection.
const timing = { leaseMs: 60_000, stopMarginMs: 5_000, renewEveryMs: 25, pollMs: 20 };

async function pendingEnd(t, { takeover = false } = {}) {
  const clock = fakeClock(1_000_000);
  const { server, runners: [raw], clock: storeClock } = await stores({ time: clock.now });
  const record = recorder();
  const base = observed(raw, record);
  const finalReply = Promise.withResolvers();
  const decided = Promise.withResolvers();
  const renewal = Promise.withResolvers();
  const released = Promise.withResolvers();
  const lapsed = Promise.withResolvers();
  const losses = [];
  const lapses = [];
  const renewals = [];
  const store = {
    ...base,
    runAttempts: {
      ...raw.runAttempts,
      lapsed(runId, epoch) {
        lapses.push([runId, epoch]);
        const written = raw.runAttempts.lapsed(runId, epoch);
        lapsed.resolve(written);
        return written;
      },
    },
    journal(claim) {
      return new Proxy(base.journal(claim), {
        get(target, key) {
          const value = Reflect.get(target, key, target);
          if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
          return async (...args) => {
            // The zero-turn loop's only write is its end. Move just the store's clock to allow
            // a takeover before that write, leaving the first runner's deadline untouched.
            if (takeover) {
              storeClock.skewMs += timing.leaseMs + 1;
              await server.claim(claim.runId, "runner-b", { leaseMs: timing.leaseMs });
            }
            try {
              const result = await value.apply(target, args);
              decided.resolve(result.stored);
              return result;
            } catch (error) {
              decided.resolve(isFenced(error) ? "fenced" : error);
              throw error;
            } finally {
              await finalReply.promise;
            }
          };
        },
      });
    },
    async renewMany(claims, options) {
      renewals.push(options.revive ? "revive" : "renew");
      const results = await base.renewMany(claims, options);
      renewal.resolve(results.map((result) => result.kind));
      return results;
    },
  };
  await queue(server, "run-1");
  const { createLoop, loops } = fauxLoops({ turns: 0 });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const runner = startRunner({
    store, createLoop, name: "runner-a", clock, ...timing,
    onEvent(event) {
      if (event.type === "claim-lost") losses.push(event.why);
      if (event.type === "released") released.resolve(event);
    },
  });
  t.after(async () => {
    finalReply.resolve();
    await runner.close();
  });

  assert.equal(await within(decided.promise, "the store decided the final write"), takeover ? "fenced" : 1);
  const row = await server.runs.get("run-1");
  assert.deepEqual([row.state, row.runner, row.epoch], takeover ? ["running", "runner-b", 2] : ["ended", null, 2]);
  t.mock.timers.tick(timing.renewEveryMs);
  assert.deepEqual(await within(renewal.promise, "renewal while the final reply is held"), ["fenced"]);
  await nextTurn();
  assert.deepEqual(losses, [], "the commit still has the remainder of the lease to confirm its end");
  assert.deepEqual(lapses, []);
  assert.deepEqual(loops[0].stopCalls, []);
  assert.equal(loops[0].deps.signal.aborted, false);
  t.mock.timers.tick(timing.renewEveryMs);
  assert.deepEqual(renewals, ["renew"], "the fenced claim awaits the final reply without sending again");
  return { clock, server, record, finalReply, released, lapsed, losses, lapses, renewals, loop: loops[0] };
}

test("a fenced renewal awaiting the final write's reply cannot revive at a late deadline", async (t) => {
  const { clock, losses, renewals } = await pendingEnd(t);
  clock.advance(timing.leaseMs + 30_000);
  assert.deepEqual(losses, ["fenced"], "the existing deadline stops the claim");
  assert.deepEqual(renewals, ["renew"]);
});

test("a final reply confirming the end before the deadline makes the fenced renewal harmless", async (t) => {
  const { clock, record, finalReply, released, losses, lapses, renewals, loop } = await pendingEnd(t);
  clock.advance(timing.leaseMs - timing.stopMarginMs - 1);
  finalReply.resolve();
  const event = await within(released.promise, "release after the final reply");
  assert.deepEqual([event.runId, event.epoch, event.end], ["run-1", 1, "ended"]);
  clock.advance(1);
  assert.deepEqual(record.ops, ["ended run-1", "flush", "release run-1"]);
  assert.deepEqual(losses, []);
  assert.deepEqual(lapses, []);
  assert.deepEqual(loop.stopCalls, []);
  assert.equal(loop.deps.signal.aborted, false);
  assert.deepEqual(renewals, ["renew"]);
});

test("a refused final write loses the claim once and leaves the successor running", async (t) => {
  const { server, record, finalReply, lapsed, losses, lapses, loop } = await pendingEnd(t, { takeover: true });
  finalReply.resolve();
  await within(lapsed.promise, "the runner recorded its lease lapse");
  await nextTurn();
  assert.deepEqual(losses, ["fenced"]);
  assert.deepEqual(lapses, [["run-1", 1]]);
  assert.deepEqual(loop.stopCalls.map((call) => call.kind), ["claim-lost"]);
  assert.equal(loop.deps.signal.aborted, true);
  assert.deepEqual(record.calls.filter((call) => call.op !== "commands").map((call) => call.op), ["renew"]);
  const attempts = await server.runAttempts.forRun("run-1");
  assert.deepEqual(attempts.map(({ runner, cause, cut }) => [runner, cause, cut]), [
    ["runner-a", null, "lease_lapse"],
    ["runner-b", "lease_lapse", null],
  ]);
  const row = await server.runs.get("run-1");
  assert.deepEqual([row.state, row.runner, row.epoch], ["running", "runner-b", 2]);
});
