// A run's end waits for its census (RunnerOptions.census, up to censusMs) before it writes, and its claim is renewed
// while it waits: a census slower than the lease still lands the end, so a failed run reads failed, never unfinished and
// claimed again. Renewal stops once the end write has landed: no renew races the release of a run already ended. A
// claim that only ends its run (endRetried, a run stopped before it started) is renewed the same way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sendCommand } from "../dist/runner/commands.js";
import { startRunner } from "../dist/runner/runner.js";
import { leaseTicks, pauseAt } from "./runner-lease-ticks.mjs";
import { fauxLoops, queue, stores, until } from "./runner-support.mjs";

/** A loop that throws at its start: the runner ends the run failed itself (endRun), census first. */
const failingLoop = () => ({
  start: async () => {
    throw new Error("the loop failed");
  },
  command: async () => ({ refused: "not in this test" }),
  stop: async () => {},
});

/** Hold the census for three leases, then pause cleanup and release while the server reads the final row and more renew
 *  ticks fire. A stop sent before the runner starts takes the path that only ends the run (endRetried). */
async function slowCensusEnd(t, { stopFirst = false, createLoop = failingLoop } = {}) {
  const lease = leaseTicks(t, "run-1");
  const opened = await stores({ runners: 1, time: lease.options.clock.now });
  await queue(opened.server, "run-1");
  if (stopFirst) await sendCommand(opened.server, "run-1", { kind: "stop" });
  const store = lease.watch(opened.runners[0]);
  const census = pauseAt(t, "the end started its census");
  // End cleanup reads the browser wait state after the final write, before flush and release.
  const cleanup = pauseAt(t, "the runner started end cleanup");
  const browserWaitText = store.settings.browserWaitText.bind(store.settings);
  store.settings.browserWaitText = async (runId) => {
    await cleanup.wait();
    return browserWaitText(runId);
  };
  const releasing = pauseAt(t, "the runner reached release");
  const release = store.release.bind(store);
  store.release = async (claim, options) => {
    await releasing.wait();
    return release(claim, options);
  };
  const events = [];
  const runner = startRunner({
    store, createLoop, name: "runner-a", census: census.wait, censusMs: 5_000, onEvent: (event) => events.push(event),
    ...lease.options, leaseMs: 400, stopMarginMs: 100, pollMs: 20, commandPollMs: 50,
  });
  t.after(() => runner.close());
  await census.during(() => lease.advance(12));
  await cleanup.during(async () => {
    const run = await opened.server.runs.get("run-1");
    assert.ok(["failed", "stopped", "ended"].includes(run?.state), "the run's end landed");
    await lease.advance(3, { afterEnd: true });
  });
  await releasing.during(() => lease.advance(3, { afterEnd: true }));
  await until(() => events.some((event) => event.runId === "run-1" && event.type === "released"), "the run was released");
  return { opened, events, lease };
}

for (const [name, stopFirst, state] of [["a failed run's end", false, "failed"], ["the end of a run stopped before it started (a claim that only ends it)", true, "stopped"]]) {
  test(`a census slower than the lease still lands ${name}: the claim is renewed while the end waits for it`, { timeout: 20_000 }, async (t) => {
    const { opened, events } = await slowCensusEnd(t, { stopFirst });
    const fenced = events.filter((event) => event.runId === "run-1" && event.type === "error" && /fenced/.test(event.step));
    assert.deepEqual(fenced.map((event) => event.step), [], "no write of the end was fenced");
    const run = await opened.server.runs.get("run-1");
    assert.equal(run.state, state, JSON.stringify(run));
  });
}

// The loop's own end (its end commit, which waits for the census beside it while the loop still holds its claim), the
// runner's end of a failed run, and the end of a claim that only ends its run.
const ENDS = [
  ["a run's own end (its loop's end commit)", { createLoop: () => fauxLoops({ turns: 1, turnMs: 10 }).createLoop }],
  ["a failed run's end", {}],
  ["the end of a run stopped before it started", { stopFirst: true }],
];
for (const [name, options] of ENDS) {
  test(`once ${name} lands, its claim is renewed no more`, { timeout: 20_000 }, async (t) => {
    const { lease } = await slowCensusEnd(t, { ...options, ...(options.createLoop ? { createLoop: options.createLoop() } : {}) });
    await lease.advance(4, { afterEnd: true });
  });
}
