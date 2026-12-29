// A Render computer's time is booked on its run's ledger like any priced computer's: Render's create answers the size of
// its plan (render.ts resourcesOf; render-provider.test.mjs), its descriptor says it does (sized), and the operator's
// AGENTRUN_COMPUTE_USD_PER_{VCPU,GIB}_SECOND_RENDER price that size. Each stretch it ran is one owed step per resource,
// named compute:render:<id>:<resource>@<from>-<to>, and nothing of it is said unbooked. A regression guard: Render time
// is not left unbilled.
import assert from "node:assert/strict";
import { test } from "node:test";

const { computeMeter, computeRate } = await import("../dist/compute-cost.js");

/** The rates a production server sets for Render (USD per vCPU-second, per GiB-second). */
const RENDER_PRICES = { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_RENDER: "0.0000333333333334", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_RENDER: "0.0000052777777778" };
/** Render's default plan, 2c-4g, as its create answers it. */
const PLAN = { cpus: 2, memoryMb: 4096, gpuType: null, gpuCount: null, diskGb: null };

function ledgerOf() {
  const admitted = [];
  const settled = [];
  const ledger = {
    paid: { admit: async (request) => void admitted.push(request), settle: async (id, usd, options) => void settled.push({ id, usd, ...(options ?? {}) }), spentUsd: () => 0, heldUsd: () => 0 },
    pause: async () => {},
    judges: () => true,
  };
  return { ledger, admitted, settled };
}

test("Render is priced by its operator's rates: neither unmetered nor unpriced", () => {
  assert.equal(computeRate("render", "vcpu", null, RENDER_PRICES), 0.0000333333333334);
  assert.equal(computeRate("render", "memory", null, RENDER_PRICES), 0.0000052777777778);
  assert.equal(computeRate("render", "vcpu", null, {}), null, "with no rate set, its time is unpriced, never $0");
});

test("a Render computer's minute is booked on its run's ledger, owed, one step per resource, at the operator's rates", async () => {
  const run = ledgerOf();
  const lines = [];
  let clock = 1_000_000;
  const meter = computeMeter({ env: RENDER_PRICES, ledger: run.ledger, now: () => clock, every: () => () => {}, log: (line) => lines.push(line) });
  meter.start("render", "srv-render1", PLAN);
  await new Promise((resolve) => setTimeout(resolve, 20));
  clock += 60_000;
  await meter.stop("render", "srv-render1");

  const booked = run.admitted.filter((one) => one.tool === "compute" && !one.hold);
  assert.deepEqual(booked.map((one) => one.tag).sort(), ["memory", "vcpu"]);
  for (const one of booked) assert.match(one.ref, new RegExp(`^compute:render:srv-render1:${one.tag}@\\d+-\\d+$`));
  assert.ok(booked.every((one) => one.owed === true), "booked owed: Render is owed it once the sandbox is made");
  const usd = (tag) => run.settled.find((one) => one.id === booked.find((b) => b.tag === tag).id)?.usd;
  assert.ok(Math.abs(usd("vcpu") - 2 * 60 * 0.0000333333333334) < 1e-12, `two vCPUs for 60 s: ${usd("vcpu")}`);
  assert.ok(Math.abs(usd("memory") - 4 * 60 * 0.0000052777777778) < 1e-12, `4 GiB for 60 s: ${usd("memory")}`);
  assert.deepEqual(lines.filter((line) => line.includes("compute_spend_unbooked")), [], "nothing said unbooked");
});
