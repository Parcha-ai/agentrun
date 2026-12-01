// A park's one decision about the run's computer (workspace/park-keep.ts parkKeep), over every cause and every answer the
// run's budgets give for the keep: a park for money keeps nothing and asks for no hold; any other park keeps the computer
// only where its hold fits, or where there is nothing to hold (no cap); a park with no computer it keeps keeps nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { keepsComputer, parkKeep } from "../dist/workspace/park-keep.js";

const KEEPS = { fits: "kept-held", short: "ended-short", unheld: "kept-unheld", nothing: "nothing" };
const MONEY = { fits: "ended-money", short: "ended-money", unheld: "ended-money", nothing: "nothing" };
const TABLE = { approval: KEEPS, answer: KEEPS, workflow: KEEPS, cap: MONEY, refusal: MONEY };

test("cause x (hold fits | hold short | no cap | nothing to keep) -> the park's keep, the hold asked only where the computer would be kept", async () => {
  for (const [cause, row] of Object.entries(TABLE)) {
    for (const [fit, expected] of Object.entries(row)) {
      let asked = 0;
      const keep = await parkKeep(cause, fit !== "nothing", async () => ((asked += 1), fit));
      assert.equal(keep, expected, `${cause} x ${fit}`);
      assert.equal(asked, expected === "nothing" || expected === "ended-money" ? 0 : 1, `${cause} x ${fit}: the hold asked ${asked} time(s)`);
    }
  }
});

test("only a kept decision keeps the computer", () => {
  assert.deepEqual(["kept-held", "kept-unheld", "ended-money", "ended-short", "nothing"].map(keepsComputer), [true, true, false, false, false]);
});

test("two paths booking the same held keep (its once-only ref) book its money once and move its interval's booked time once", async () => {
  const { keptAtEnd } = await import("../dist/workspace/park-keep.js");
  const { KEEP_MS } = await import("../dist/workspace/computer-kept.js");
  // A ledger that books each ref once, as the run's records do: a ref booked already answers `booked` and opens no step.
  const refs = new Set();
  const charged = [];
  const open = new Map();
  const paid = {
    async admit(request) {
      if (request.ref !== undefined && refs.has(request.ref)) return { booked: true };
      open.set(request.id, request.ref);
      return {};
    },
    async settle(id, usd) {
      const ref = open.get(id);
      open.delete(id);
      if (ref !== undefined) refs.add(ref);
      charged.push(usd);
      return usd;
    },
  };
  const until = 1_800_000_000_000;
  const kept = { provider: "e2b", kind: "desktop", id: "c1", name: "c1", epoch: 1, until, heldUsd: 0.0168 };
  const moved = [];
  const store = {
    settings: { get: async () => kept },
    computerIntervals: {
      forRun: async () => [{ runId: "run-1", provider: "e2b", providerId: "c1", kind: "desktop", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 4096, diskGb: null, startedAt: until - KEEP_MS - 60_000, endedAt: until - KEEP_MS + 240_000, kept: true, bookedMs: 0 }],
      booked: async (provider, id, ms) => void moved.push([provider, id, ms]),
    },
    sealedKeys: { clock: async () => until },
  };
  const book = keptAtEnd({ store, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_E2B: "0.00001", AGENTRUN_COMPUTE_USD_PER_GIB_SECOND_E2B: "0.000002" }, log: () => {} });
  // The claim that took the keep back, then the claim that ended the run: each books it up to its computer's end.
  await (await book("run-1"))(paid);
  await (await book("run-1"))(paid);
  // 240 s of 2 vCPUs at $0.00001 ($0.0048) and of 4 GiB at $0.000002 ($0.00192), each once.
  assert.equal(charged.length, 2, `its two resources booked once: ${JSON.stringify(charged)}`);
  assert.ok(Math.abs(charged.reduce((sum, usd) => sum + usd, 0) - 0.00672) < 1e-9, `its money booked once: ${JSON.stringify(charged)}`);
  assert.deepEqual(moved, [["e2b", "c1", 240_000]], "its interval's booked time moved once");
});
