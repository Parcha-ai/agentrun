// Computer and browser time under a run's per-provider allowances (limits.allowances), on the run's one cap (kernel/cap
// runCap's `allowances`): a stretch of a provider's time draws that provider's allowance first, then the run's pool (the
// cap less every allowance: time_usd + other_usd, one pool). Time that neither covers is refused before the computer is
// made (compute-cost.ts before), or, for a computer already running, its next stretch is refused and the run winds down
// (paused in the cap's words), exactly as reaching the cap does. One provider's allowance never pays another's time. A
// run with no allowances is the cap alone. No key, no network: the real kernel cap over a memory session store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as kernelCap from "@parcha/agentrun-kernel/kernel/cap";

const { computeMeter, ComputeRefused, COMPUTE_STRETCH_S } = await import("../dist/compute-cost.js");
const { browserSpend } = await import("../dist/browser-cost.js");

/** Daytona's vCPU and memory priced: a 2 vCPU, 4 GiB computer costs $0.00004 a second, $0.012 a 300 s stretch. */
const PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_DAYTONA: "0.000005", AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_RENDER: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_RENDER: "0.000005" };
const FIGURES = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };
const STRETCH = 0.012;
const TOL = 1e-9;
const T0 = Date.UTC(2026, 11, 1, 20, 0, 0);
const BROWSERBASE = { usdPerHour: 0.12, minimumS: 60 };
const allowance = (provider, usd) => ({ provider, usd });

/** The run's one cap over a fresh memory store, its paid steps on the paid-tools session: `capUsd` and `allowances`, read
 *  at each check (`state`, so a test raises them in place); "none" builds it with no allowances option, as a run before
 *  them. `spent`: what the run booked before (one owed step each, charged by `by`, "" for none). */
async function ledgerWith({ capUsd, allowances, spent = [] }) {
  const store = memorySessionStore();
  const writer = await store.open(kernelCap.TOOL_SESSION);
  const state = { capUsd, allowances };
  const rc = kernelCap.runCap({ sessions: store, capUsd: () => state.capUsd, modelOf: () => undefined, ...(allowances === "none" ? {} : { allowances: () => state.allowances }) });
  const paid = await rc.tools(writer);
  let n = 0;
  for (const { usd, by } of spent) {
    const id = `earlier#${(n += 1)}`;
    await paid.admit({ id, name: "what the run spent before", holdUsd: usd, basis: "the test's", owed: true, ...(by ? { chargedBy: by } : {}) });
    await paid.settle(id, usd);
  }
  return { paid, state, store };
}

/** A compute meter on `paid`, its clock and its stretch timer in the test's hands: `tick()` runs every computer's next
 *  stretch now. `paused`: each refusal the run was paused with. */
function meterOn(paid) {
  let clock = T0;
  const ticks = [];
  const paused = [];
  const meter = computeMeter({ env: PRICES, ledger: { paid, pause: async (refusal) => void paused.push(refusal), judges: () => true }, now: () => clock, every: (tick) => (ticks.push(tick), () => {}), log: () => {} });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return {
    meter,
    paused,
    advance: (s) => void (clock += s * 1000),
    tick: async () => {
      for (const tick of ticks) tick();
      await settle();
      await settle();
    },
    settle,
  };
}

/** A computer made and running: held before its create, started, its first stretch held. */
async function running(m, provider, id = "sb-1") {
  const ahead = await m.meter.before(provider, FIGURES);
  m.meter.start(provider, id, FIGURES, ahead);
  await m.settle();
}

test("the stretch the rules are told in: a 2 vCPU, 4 GiB Daytona computer is $0.012 a stretch", () => {
  assert.equal(COMPUTE_STRETCH_S, 300);
  assert.ok(Math.abs(300 * (2 * 0.00001 + 4 * 0.000005) - STRETCH) < TOL);
});

test("a Daytona allowance pays Daytona time: with no pool, the computer is made, its stretches held and booked, and nothing pauses", async () => {
  const { paid } = await ledgerWith({ capUsd: 0.05, allowances: [allowance("daytona", 0.05)] });
  const m = meterOn(paid);
  await running(m, "daytona");
  assert.ok(Math.abs(paid.heldUsd() - STRETCH) < TOL, `one stretch held: ${paid.heldUsd()}`);
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.deepEqual(m.paused, [], "nothing paused");
  assert.ok(Math.abs(paid.spentUsd() - STRETCH) < TOL, `the stretch it ran is booked: ${paid.spentUsd()}`);
  assert.ok(Math.abs(paid.heldUsd() - STRETCH) < TOL, `the next stretch is held: ${paid.heldUsd()}`);
});

test("over its allowance, Daytona time spills into the pool: a $0.01 allowance and a $0.05 pool hold a $0.012 stretch", async () => {
  const { paid } = await ledgerWith({ capUsd: 0.06, allowances: [allowance("daytona", 0.01)] });
  const m = meterOn(paid);
  await running(m, "daytona");
  assert.ok(Math.abs(paid.heldUsd() - STRETCH) < TOL, `held past the allowance, from the pool: ${paid.heldUsd()}`);
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.deepEqual(m.paused, [], "nothing paused while allowance and pool cover it");
});

test("a Render allowance does not pay Daytona time: with no pool, a Daytona computer is refused before it is made, in the cap's words, and nothing is held", async () => {
  const { paid } = await ledgerWith({ capUsd: 1, allowances: [allowance("render", 1)] });
  const m = meterOn(paid);
  await assert.rejects(m.meter.before("daytona", FIGURES), (error) => {
    assert.ok(error instanceof ComputeRefused, `refused as compute: ${error}`);
    assert.match(String(error.message), /spend_cap_reached/);
    return true;
  });
  assert.equal(paid.heldUsd(), 0, "nothing held for it");
  // The Render allowance still pays Render's own time.
  const ahead = await m.meter.before("render", FIGURES);
  assert.ok(ahead, "a Render computer is held from Render's allowance");
  assert.ok(Math.abs(paid.heldUsd() - STRETCH) < TOL, `Render's stretch held: ${paid.heldUsd()}`);
});

test("a running Daytona computer whose allowance and the pool are spent winds the run down: its next stretch is refused and the run is paused once, for room, in the cap's words; openai's allowance pays none of it", async () => {
  // Daytona $0.02 (spent), pool $0.01 (spent by a charge naming no provider), openai $5 (untouched): the cap is $5.03 with
  // $4.97 left, all of it openai's.
  const { paid } = await ledgerWith({ capUsd: 5.03, allowances: [allowance("daytona", 0.02), allowance("openai", 5)], spent: [{ usd: 0.02, by: "daytona" }, { usd: 0.01, by: "" }] });
  const m = meterOn(paid);
  // Made while it had room is not the case here: its create's hold is refused at once.
  await assert.rejects(m.meter.before("daytona", FIGURES), ComputeRefused);
  // One already made (its first stretch owed, never refused) runs on until its next stretch, which is refused.
  m.meter.start("daytona", "sb-made", FIGURES);
  await m.settle();
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.equal(m.paused.length, 1, `paused once: ${JSON.stringify(m.paused)}`);
  assert.equal(m.paused[0].code, "spend_cap_reached");
  assert.equal(m.paused[0].forGood, false, "for room: a raise lets it go on");
  assert.match(m.paused[0].refuse, /spend_cap_reached/);
  // A second stretch refused while still paused pauses nothing more.
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.equal(m.paused.length, 1, "paused once until a hold is taken again");
});

test("a raise of the spent allowance lets the wound-down computer's time be held again", async () => {
  const { paid, state } = await ledgerWith({ capUsd: 5.03, allowances: [allowance("daytona", 0.02), allowance("openai", 5)], spent: [{ usd: 0.02, by: "daytona" }, { usd: 0.01, by: "" }] });
  const m = meterOn(paid);
  m.meter.start("daytona", "sb-made", FIGURES);
  await m.settle();
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.equal(m.paused.length, 1, "wound down");
  const before = paid.heldUsd();
  // Daytona's allowance raised by $0.10: the cap moves with it.
  state.allowances = [allowance("daytona", 0.12), allowance("openai", 5)];
  state.capUsd = 5.13;
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.ok(paid.heldUsd() > before + STRETCH - TOL, `its next stretch is held after the raise: ${paid.heldUsd()}`);
  assert.equal(m.paused.length, 1, "nothing more paused");
});

test("two Daytona computers asked at once can't both hold the last of its allowance: the second is refused, though Render's allowance has room", async () => {
  // Daytona $0.02, Render $1, no pool: one $0.012 stretch fits Daytona's, two don't.
  const { paid } = await ledgerWith({ capUsd: 1.02, allowances: [allowance("daytona", 0.02), allowance("render", 1)] });
  const m = meterOn(paid);
  const answers = await Promise.allSettled([m.meter.before("daytona", FIGURES), m.meter.before("daytona", FIGURES)]);
  assert.equal(answers.filter((a) => a.status === "fulfilled").length, 1, JSON.stringify(answers.map((a) => a.status)));
  const refused = answers.find((a) => a.status === "rejected");
  assert.ok(refused.reason instanceof ComputeRefused, String(refused.reason));
  assert.ok(Math.abs(paid.heldUsd() - STRETCH) < TOL, `one stretch held: ${paid.heldUsd()}`);
});

/** A browser session's first charge (3 s, owed) on `spend`, then its reserve asked (browser-cost.ts). */
async function firstCharge(spend) {
  let listener;
  spend.watch({ observeCommits: (observer) => ((listener = (publication) => observer.advance(publication)), { detach: () => {} }) });
  const entries = [];
  await spend.onCharge({ conversationId: 1, tag: "ar-new", provider: "browserbase", at: new Date(T0).toISOString(), seconds: 3, usd: (3 * 0.12) / 3600, final: false, state: "priced" }, { appendEntry: async (_, entry) => void entries.push(entry) });
  listener({ seq: 1, changes: entries.map((value) => ({ type: "entry", value })) });
  await spend.ledgerIdle();
}

test("a Browserbase allowance pays browser time: with no pool, a new session's reserve is held and nothing pauses", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const { paid } = await ledgerWith({ capUsd: 0.05, allowances: [allowance("browserbase", 0.05)] });
  const paused = [];
  await firstCharge(browserSpend("browserbase", BROWSERBASE, 180, async () => {}, () => {}, { paid, pause: async (refusal) => void paused.push(refusal) }));
  assert.deepEqual(paused, []);
  assert.ok(paid.heldUsd() > 0, `its reserve is held: ${paid.heldUsd()}`);
});

test("browser time a Daytona allowance can't pay: with no pool, a new session's reserve is refused and the run is paused once, in the cap's words; nothing is held", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const { paid } = await ledgerWith({ capUsd: 1, allowances: [allowance("daytona", 1)] });
  const logs = [];
  const paused = [];
  await firstCharge(browserSpend("browserbase", BROWSERBASE, 180, async () => {}, (line) => logs.push(line), { paid, pause: async (refusal) => void paused.push(refusal) }));
  assert.equal(paused.length, 1, `paused once: ${JSON.stringify(paused)}`);
  assert.equal(paused[0].code, "spend_cap_reached");
  assert.match(paused[0].refuse, /spend_cap_reached/);
  assert.equal(paid.heldUsd(), 0, "no reserve held");
  assert.equal(logs.filter((line) => line.includes("event=browser_reserve_refused")).length, 1, JSON.stringify(logs));
});

for (const shape of ["none", "empty"]) {
  test(`a run with no allowances (${shape === "none" ? "no allowances option" : "an empty list"}) is the cap alone: the cases above that an allowance refuses all fit`, async (t) => {
    const allowances = shape === "none" ? "none" : [];
    // A Daytona computer under a $1 cap.
    const one = await ledgerWith({ capUsd: 1, allowances });
    const m1 = meterOn(one.paid);
    await running(m1, "daytona");
    assert.ok(Math.abs(one.paid.heldUsd() - STRETCH) < TOL);
    // $0.03 spent of $5.03: its next stretch is held, nothing paused.
    const two = await ledgerWith({ capUsd: 5.03, allowances, spent: [{ usd: 0.02, by: "daytona" }, { usd: 0.01, by: "" }] });
    const m2 = meterOn(two.paid);
    await running(m2, "daytona");
    m2.advance(COMPUTE_STRETCH_S);
    await m2.tick();
    assert.deepEqual(m2.paused, []);
    // Two Daytona computers at once under $1.02.
    const three = await ledgerWith({ capUsd: 1.02, allowances });
    const m3 = meterOn(three.paid);
    const answers = await Promise.allSettled([m3.meter.before("daytona", FIGURES), m3.meter.before("daytona", FIGURES)]);
    assert.deepEqual(answers.map((a) => a.status), ["fulfilled", "fulfilled"]);
    // A browser reserve under $1.
    t.mock.timers.enable({ apis: ["Date"], now: T0 });
    const four = await ledgerWith({ capUsd: 1, allowances });
    const paused = [];
    await firstCharge(browserSpend("browserbase", BROWSERBASE, 180, async () => {}, () => {}, { paid: four.paid, pause: async (refusal) => void paused.push(refusal) }));
    assert.deepEqual(paused, []);
    assert.ok(four.paid.heldUsd() > 0);
  });
}

test("a run with no allowances still winds down at its cap, word for word: a $0.02 cap fully spent refuses the next stretch and pauses once", async () => {
  const { paid } = await ledgerWith({ capUsd: 0.02, allowances: "none", spent: [{ usd: 0.02, by: "daytona" }] });
  const m = meterOn(paid);
  m.meter.start("daytona", "sb-made", FIGURES);
  await m.settle();
  m.advance(COMPUTE_STRETCH_S);
  await m.tick();
  assert.equal(m.paused.length, 1);
  assert.equal(m.paused[0].code, "spend_cap_reached");
  assert.equal(m.paused[0].forGood, false);
});
