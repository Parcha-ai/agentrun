// A run's compute meter once its end begins (ComputeMeter.ending): a stretch's next hold asked before the end began and
// answered after it never pauses the run, and a hold it is given then is let go.
import assert from "node:assert/strict";
import { test } from "node:test";

const { computeMeter, COMPUTE_STRETCH_S } = await import("../dist/compute-cost.js");

const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.0001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.00005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** A meter on a ledger whose next stretch's hold (a hold not owed) is answered only when the test says. */
function meterWithHeldAnswer() {
  const asked = [];
  const settles = [];
  const paused = [];
  const ticks = [];
  let clock = 1_000_000;
  const paid = {
    admit: (request) => {
      if (!request.hold || request.owed) return Promise.resolve({});
      let answer;
      const answered = new Promise((resolve, reject) => (answer = { resolve, reject }));
      asked.push({ id: request.id, answer });
      return answered;
    },
    settle: async (id, usd, options) => void settles.push({ id, usd, givenBack: options?.givenBack === true }),
  };
  const meter = computeMeter({ env: PRICES, ledger: { paid, pause: async (refusal) => void paused.push(refusal), judges: () => true }, now: () => clock, every: (tick) => (ticks.push(tick), () => {}), log: () => {} });
  return { meter, asked, settles, paused, ticks, pass: (ms) => void (clock += ms) };
}

/** The computer started, a stretch passed and its tick under way, waiting on its next hold's answer. */
async function tickWaitingOnItsNextHold(on) {
  on.meter.start("daytona", "sb-1", FIGURES);
  await settled();
  on.pass(COMPUTE_STRETCH_S * 1000);
  for (const tick of on.ticks) tick();
  for (let i = 0; i < 20 && on.asked.length === 0; i += 1) await settled();
  assert.equal(on.asked.length, 1, "the tick asked for the next stretch's hold");
}

test("a next stretch refused after the run's end began never pauses the run: the tick asked before ending, its refusal answered after", async () => {
  const on = meterWithHeldAnswer();
  await tickWaitingOnItsNextHold(on);
  on.meter.ending();
  on.asked[0].answer.reject(Object.assign(new Error("the run's budget has no room for daytona's next stretch"), { code: "spend_cap_reached" }));
  await on.meter.stopAll();
  assert.deepEqual(on.paused, [], "an ending run is never paused");
});

test("a next stretch held after the run's end began is given back once, at $0, and pauses nothing", async () => {
  const on = meterWithHeldAnswer();
  await tickWaitingOnItsNextHold(on);
  on.meter.ending();
  on.asked[0].answer.resolve({});
  await on.meter.stopAll();
  assert.deepEqual(on.paused, []);
  const late = on.asked[0].id;
  assert.deepEqual(on.settles.filter((one) => one.id === late), [{ id: late, usd: 0, givenBack: true }], "the late hold is given back once, at $0");
});
