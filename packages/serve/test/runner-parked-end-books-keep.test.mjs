// A run that ends while parked books what its park's held keep ran (workspace/park-keep.ts), up to the keep's end or the
// run's end, whichever is earlier, once (the keep's ref): its end's cost holds it, so a cancelled parked run never reports
// a held keep and nothing real. A claim that ends a parked run with no loop (the runner's endRetried: its kept computer
// pinned to another runner, or a stop that failed to apply before) runs no computer claim, so the runner books it there,
// on the run's paid-tools session, before the end is written (RunnerOptions.keptAtEnd).
import assert from "node:assert/strict";
import { test } from "node:test";
import { sendCommand } from "../dist/runner/commands.js";
import { startRunner } from "../dist/runner/runner.js";
import { KEEP_MS, writeKept } from "../dist/workspace/computer-kept.js";
import { fauxLoops, queue, release, stores, until } from "./runner-support.mjs";

const parkKeep = await import("../dist/workspace/park-keep.js");

/** $0.00001 a vCPU-second and $0.000002 a GiB-second on e2b: 2 vCPUs and 4 GiB cost $0.000028 a second. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.000002" };

/** run-1 parked by runner-a, its desktop kept `keptMs` ago (its row pinned to runner-b, held), then stopped: runner-a's
 *  next claim of it only ends it (endRetried), with no loop. */
async function stoppedWhileParked(t, keptMs) {
  // The store's clock stands still (a fake one): the keep's booked time is read on it, to the ms.
  const opened = await stores({ runners: 1, time: () => 1_800_000_000_000 });
  const [store] = opened.runners;
  await queue(opened.server, "run-1");
  const parking = startRunner({ store, createLoop: fauxLoops({ park: true }).createLoop, name: "runner-a", pollMs: 20 });
  await until(async () => (await opened.server.runs.get("run-1"))?.state === "parked", "run-1 parked");
  await parking.close();
  const now = await opened.server.sealedKeys.clock();
  const stamped = now - keptMs;
  await opened.server.computerIntervals.opened({ runId: "run-1", provider: "e2b", providerId: "c1", kind: "desktop", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 4096, diskGb: null, startedAt: stamped - 60_000 });
  await opened.server.computerIntervals.kept("e2b", "c1");
  await writeKept(opened.server.settings, "run-1", { provider: "e2b", kind: "desktop", id: "c1", name: "c1", epoch: 1, until: stamped + KEEP_MS, runner: "runner-b", incarnation: "inc-b", heldUsd: 0.0168 });
  await sendCommand(opened.server, "run-1", { kind: "stop" });
  const logged = [];
  const ending = startRunner({ store, createLoop: fauxLoops().createLoop, name: "runner-a", pollMs: 20, ...(parkKeep.keptAtEnd ? { keptAtEnd: parkKeep.keptAtEnd({ store, env: PRICES, log: (line) => void logged.push(line) }) } : {}) });
  t.after(async () => {
    await ending.close();
    await release(opened);
  });
  await until(async () => (await opened.server.runs.get("run-1"))?.state === "stopped", "run-1 stopped");
  return { opened, logged };
}

test("a parked run stopped by a claim that only ends it books its held keep's time up to now, before its end: its cost holds it, and the keep's interval says it is booked", async (t) => {
  const { opened, logged } = await stoppedWhileParked(t, 240_000);
  const run = await opened.server.runs.get("run-1");
  // 240 s of 2 vCPUs at $0.00001 is $0.0048; of 4 GiB at $0.000002, $0.00192.
  assert.ok(Math.abs((run.costUsd ?? 0) - 0.00672) < 1e-9, `the end's cost holds the kept time: ${run.costUsd}; ${logged.join("\n")}`);
  assert.equal((await opened.server.computerIntervals.forRun("run-1"))[0].bookedMs, 240_000);
});

test("a parked run stopped past its keep's end books the keep up to its end, never past it", async (t) => {
  const { opened } = await stoppedWhileParked(t, KEEP_MS + 300_000);
  const run = await opened.server.runs.get("run-1");
  // 600 s at $0.000028 a second is $0.0168.
  assert.ok(Math.abs((run.costUsd ?? 0) - 0.0168) < 1e-9, `the end's cost holds the keep up to its end: ${run.costUsd}`);
  assert.equal((await opened.server.computerIntervals.forRun("run-1"))[0].bookedMs, KEEP_MS);
});
