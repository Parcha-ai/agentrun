import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ClaimLost, startRunner } from "../dist/runner/runner.js";
import { Fenced } from "../dist/store/index.js";
import { fakeClock, fauxLoops, observed, queue, recorder, stores } from "./runner-support.mjs";

// The transition table is expressed at the runner's boundary. Every row starts with a live claim.
// A take that loses its fence probes both whether the runner tried the write and how it handled the refusal.
const cases = [
  ["stop arriving during begin-end", ["read", "self close", "ending", "stop arrives", "flush", "release:retry", "released", "handed-back"]],
  ["loss during seal", ["self close", "flush", "commit fenced", "release:retry", "released", "handed-back"]],
  ["repeated stop while keeping the computer", ["stop:1", "stop:2", "command:3", "stop:shutdown", "abort", "flush", "release:none", "released", "handed-back"]],
  ["late fence after land", ["landed", "take fenced", "flush", "release:none", "released"]],
  ["silent close", ["stop:shutdown", "abort", "kill", "closed"]],
  ["loss then teardown", ["take fenced", "claim-lost", "lapse", "stop:claim-lost", "abort", "teardown"]],
];

for (const [scenario, expected] of cases) {
  test(scenario, { timeout: 20_000 }, async (t) => {
    const clock = fakeClock(1_000_000);
    const { server, runners: [raw] } = await stores({ time: clock.now });
    await queue(server, "run-1");
    const trace = [];
    const started = Promise.withResolvers();
    const end = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const flushing = Promise.withResolvers();
    const flushed = Promise.withResolvers();
    const released = Promise.withResolvers();
    let rows = [];
    let lapse;
    let marked; // The close's write of its drain: real I/O, which the test's clock doesn't wait for.
    const store = {
      ...observed(raw, recorder()),
      renewMany: async () => [{ kind: "busy" }],
      commands: async () => rows,
      commandsOf: async () => new Map(),
      async take() {
        trace.push("take fenced");
        throw new Fenced("run-1", 1);
      },
      runAttempts: {
        ...raw.runAttempts,
        lapsed(id, epoch) {
          trace.push("lapse");
          lapse = raw.runAttempts.lapsed(id, epoch);
          return lapse;
        },
        drained(claims) {
          marked = raw.runAttempts.drained(claims);
          return marked;
        },
      },
      async flush() {
        trace.push("flush");
        flushing.resolve();
        await flushed.promise;
        await raw.flush();
      },
      async release(claim, options) {
        trace.push(`release:${options.cut ?? "none"}`);
        return raw.release(claim, options);
      },
    };
    const row = (id, kind) => ({ id, kind, takenAt: null });
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: clock.now() });
    const runner = startRunner({
      store, clock, name: "runner-a", loops: 1, live: false,
      cleanupMs: 1_000, leaseMs: 60_000, stopMarginMs: 5_000, renewEveryMs: 10_000,
      createLoop(deps) {
        deps.signal.addEventListener("abort", () => trace.push("abort"));
        return {
          start(claim) {
            started.resolve({ claim, deps });
            return end.promise;
          },
          keepsComputer: (reason) => reason.kind === "command",
          async stop(reason) { trace.push(`stop:${reason.commandId ?? reason.kind}`); },
          async command(command) {
            trace.push(`command:${command.id}`);
            return { later: true };
          },
          killNow() { trace.push("kill"); },
        };
      },
      onEvent({ type, step }) {
        if (["error", "claim-lost", "released", "handed-back"].includes(type)) trace.push(type === "error" ? step : type);
        if (type === "released") released.resolve();
      },
    });
    t.after(() => runner.kill());
    const { claim, deps } = await started.promise;
    await deps.delivered;
    const interrupted = { state: "interrupted" };
    const refuse = () => deps.refuse(1, "late");
    let closing;
    let result = interrupted;
    switch (scenario) {
      case "stop arriving during begin-end": {
        // The read was sent while live. Its answer reaches finish while it waits for that delivery.
        store.commands = () => {
          trace.push("read");
          reading.resolve();
          return answer.promise;
        };
        const delivery = deps.deliverNow();
        await reading.promise;
        end.resolve(interrupted);
        await nextTurn();
        assert.deepEqual(runner.held(), []);
        trace.push("ending", "stop arrives");
        answer.resolve([row(1, "stop")]);
        await delivery;
        break;
      }
      case "loss during seal": {
        // A write sent before seal answers Fenced during the flush. No new refusal may be written.
        store.journal = () => ({ commit: () => { reading.resolve(); return answer.promise; } });
        const write = deps.journal(claim).commit([]);
        await reading.promise;
        end.resolve(interrupted);
        await flushing.promise;
        await refuse();
        trace.push("commit fenced");
        answer.reject(new Fenced("run-1", 1));
        await assert.rejects(write, Fenced);
        break;
      }
      case "repeated stop while keeping the computer":
        rows = [row(1, "stop"), row(2, "stop"), row(3, "raise")];
        await deps.deliverNow();
        await deps.deliverNow(); // Rereading the same rows must not tell the loop twice.
        closing = runner.close();
        await nextTurn();
        break;
      case "late fence after land":
        result = await fauxLoops({ turns: 0 }).createLoop(deps).start(claim);
        trace.push("landed");
        await refuse(); // Landed but not yet sealed.
        break;
      case "silent close":
        closing = runner.close();
        await nextTurn();
        t.mock.timers.tick(55_000);
        await closing;
        trace.push("closed");
        assert.equal(deps.claimLost(), false);
        break;
      case "loss then teardown":
        await refuse();
        await lapse;
        assert.equal(deps.claimLost(), true);
        trace.push("teardown");
        break;
    }
    flushed.resolve();
    end.resolve(result);
    if (scenario === "silent close" || scenario === "loss then teardown") {
      await nextTurn();
      assert.equal(deps.stillHolds(), false);
      await assert.rejects(deps.journal(claim).commit([]), ClaimLost);
    } else {
      await released.promise;
    }
    await closing;
    await marked;
    const attempts = await server.runAttempts.forRun("run-1");
    const cut = scenario === "loss then teardown" ? "lease_lapse" : scenario === "silent close" ? "drain" : expected.includes("release:retry") ? "retry" : null;
    assert.deepEqual(attempts.map((a) => [a.epoch, a.cut]), [[1, cut]]);
    assert.deepEqual(trace, expected);
  });
}
