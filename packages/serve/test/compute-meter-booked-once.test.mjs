// A computer's stretch is booked once by its ref (compute:<provider>:<id>:<resource>@<from>-<to>), whoever books it: a
// second booking of the same stretch (another meter on the same run's ledger, a claim taken again) lands no money and
// moves no booked time (compute-cost.ts book, options.booked), so later stretches are measured from the time that ran.
import assert from "node:assert/strict";
import { test } from "node:test";

const { computeMeter, COMPUTE_STRETCH_S } = await import("../dist/compute-cost.js");

const ENV = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.0005" };
const FIGURES = { cpus: 2, memoryMb: 3072, gpuType: null, gpuCount: null, diskGb: null };

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A ledger with no cap that books each ref once: a ref booked already is answered `booked`, as the run's paid steps do.
 *  `failOnce`: the first step of that resource (its tag) is not written. */
function onceLedger({ failOnce } = {}) {
  const refs = new Set();
  let failed = false;
  const booked = [];
  return {
    booked,
    ledger: {
      paid: {
        admit: async (request) => {
          if (request.tag === failOnce && !failed) {
            failed = true;
            throw new Error("the ledger could not be written");
          }
          if (request.ref !== undefined) {
            if (refs.has(request.ref)) return { id: request.id, heldUsd: 0, booked: true };
            refs.add(request.ref);
          }
          return { id: request.id, heldUsd: request.holdUsd };
        },
        settle: async (id, usd) => void booked.push([id, usd]),
      },
      pause: async () => {},
    },
  };
}

test("the same stretch booked from two paths moves the computer's booked time once", async () => {
  let at = 1_000_000;
  const ticks = [];
  const clock = { now: () => at, every: (tick) => (ticks.push(tick), () => {}) };
  const { ledger } = onceLedger();
  const moved = [];
  const meterOf = () => computeMeter({ env: ENV, ledger, now: clock.now, every: clock.every, log: () => {}, booked: async (provider, id, ms) => void moved.push([provider, id, ms]) });
  const first = meterOf();
  const second = meterOf();
  first.start("daytona", "sb-1", FIGURES);
  second.start("daytona", "sb-1", FIGURES);
  await settle();
  at += COMPUTE_STRETCH_S * 1000;
  await first.stop("daytona", "sb-1");
  await second.stop("daytona", "sb-1");
  assert.deepEqual(moved, [["daytona", "sb-1", COMPUTE_STRETCH_S * 1000]], `its booked time moved once: ${JSON.stringify(moved)}`);
});

test("a stretch one path booked in part (a resource's step not written) moves its booked time once the other path books the rest", async () => {
  let at = 1_000_000;
  const clock = { now: () => at, every: () => () => {} };
  const { ledger } = onceLedger({ failOnce: "memory" });
  const moved = [];
  const meterOf = () => computeMeter({ env: ENV, ledger, now: clock.now, every: clock.every, log: () => {}, booked: async (provider, id, ms) => void moved.push([provider, id, ms]) });
  const first = meterOf();
  const second = meterOf();
  first.start("daytona", "sb-2", FIGURES);
  second.start("daytona", "sb-2", FIGURES);
  await settle();
  at += COMPUTE_STRETCH_S * 1000;
  await first.stop("daytona", "sb-2");
  assert.deepEqual(moved, [], "its memory step not written: no time moved");
  await second.stop("daytona", "sb-2");
  assert.deepEqual(moved, [["daytona", "sb-2", COMPUTE_STRETCH_S * 1000]], `moved once the rest landed: ${JSON.stringify(moved)}`);
});
