// A computer whose next stretch was refused, asked whether it goes on (compute-cost.ts ComputeGoesOn): what it ran is
// booked, its next stretch held, and a later refusal pauses the run again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { computeMeter } from "../dist/compute-cost.js";

const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0" };
const FIGURES = { cpus: 1, memoryMb: 1024, gpuType: null, gpuCount: null, diskGb: null };
const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

async function metered() {
  const booked = [];
  const pauses = [];
  let room = true;
  let clock = 0;
  let beat;
  const admit = async ({ hold, holdUsd }) => {
    if (!hold) return void (holdUsd > 0 && booked.push(holdUsd));
    if (!room) throw Object.assign(new Error("no room"), { code: "spend_cap_reached", forGood: false });
  };
  const meter = computeMeter({ env: PRICES, ledger: { paid: { admit, settle: async () => {} }, pause: async (_, goesOn) => void pauses.push(goesOn), judges: () => true }, now: () => clock, every: (tick) => ((beat = tick), () => {}), log: () => {} });
  void meter.start("daytona", "one", FIGURES);
  await turn();
  const ends = async (seconds, hasRoom) => {
    clock += seconds * 1000;
    room = hasRoom;
    beat();
    await turn();
  };
  return { booked, pauses, meter, ends, runs: (seconds) => void (clock += seconds * 1000), makesRoom: () => void (room = true) };
}

test("once it holds again, a later refusal of the same computer pauses the run again, and its time is booked without a gap", async () => {
  const one = await metered();
  await one.ends(10, false);
  await one.ends(10, false);
  assert.equal(one.pauses.length, 1, "one pause while it holds nothing");
  one.runs(10);
  one.makesRoom();
  assert.equal(await one.pauses[0](), true);
  await one.ends(10, false);
  assert.equal(one.pauses.length, 2, "refused after it held: paused again");
  assert.ok(Math.abs(one.booked.reduce((sum, usd) => sum + usd, 0) - 0.004) < 1e-12, `40 s at 0.0001: ${one.booked}`);
});

test("refused again, it answers with that refusal and pauses nothing itself", async () => {
  const one = await metered();
  await one.ends(10, false);
  assert.equal((await one.pauses[0]()).refuse, "no room");
  assert.equal(one.pauses.length, 1);
});

test("a computer let go has nothing to hold", async () => {
  const one = await metered();
  await one.ends(10, false);
  await one.meter.stop("daytona", "one");
  assert.equal(await one.pauses[0](), true);
});
