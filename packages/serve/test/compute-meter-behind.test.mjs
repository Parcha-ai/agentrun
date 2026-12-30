// A computer held from before now (ComputeMeter.start's `since`): its first stretch ends that much sooner, so the cap is
// asked again before more of its time has run than its hold was taken for; every later stretch is a whole one.
import assert from "node:assert/strict";
import { test } from "node:test";

const { computeMeter, COMPUTE_STRETCH_S } = await import("../dist/compute-cost.js");

const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.00005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
const STRETCH = COMPUTE_STRETCH_S * 1000;
const settled = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A meter whose clock and timers the test moves together, and what it booked. */
function moved() {
  let clock = 1_000_000;
  const timers = new Set();
  const booked = [];
  const every = (tick, ms) => {
    const timer = { tick, ms, next: clock + ms };
    timers.add(timer);
    return () => void timers.delete(timer);
  };
  const paid = { admit: async () => ({}), settle: async () => {} };
  const meter = computeMeter({ env: PRICES, ledger: { paid }, now: () => clock, every, booked: async (provider, id, ms) => void booked.push([clock - 1_000_000, ms]), log: () => {} });
  const pass = async (ms) => {
    const to = clock + ms;
    for (;;) {
      const due = [...timers].filter((timer) => timer.next <= to).sort((a, b) => a.next - b.next)[0];
      if (!due) break;
      clock = due.next;
      due.next += due.ms;
      due.tick();
      await settled();
    }
    clock = to;
  };
  return { meter, booked, timers, pass, now: () => clock };
}

for (const [behind, first] of [[0, STRETCH], [120_000, STRETCH - 120_000], [STRETCH, 1], [STRETCH + 60_000, 1]]) {
  test(`held from ${behind / 1000} s before: its first stretch ends after ${first} ms, and the next ones are whole`, async () => {
    const on = moved();
    await on.meter.start("daytona", "sb-1", FIGURES, undefined, on.now() - behind);
    await on.pass(first + 2 * STRETCH);
    assert.deepEqual(on.booked, [[first, behind + first], [first + STRETCH, STRETCH], [first + 2 * STRETCH, STRETCH]]);
    await on.meter.stopAll();
    assert.equal(on.timers.size, 0, "a stop leaves no timer");
  });
}

test("held from before and let go in its first stretch: no timer is left, and its time is booked once", async () => {
  const on = moved();
  await on.meter.start("daytona", "sb-1", FIGURES, undefined, on.now() - 120_000);
  await on.pass(60_000);
  await on.meter.stop("daytona", "sb-1");
  assert.equal(on.timers.size, 0);
  await on.pass(2 * STRETCH);
  assert.deepEqual(on.booked.map(([, ms]) => ms), [180_000]);
});
