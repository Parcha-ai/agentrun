// A sandbox already made when the terminal joins. Its meter uses the claim's real ledger and a
// controlled clock. Advance only while the shell executes, so the end accounts for that interval alone.
import assert from "node:assert/strict";
import { computeMeter } from "../../dist/compute-cost.js";
import { runFolder } from "../../dist/workspace/index.js";
import { streamingSandbox } from "./streaming-sandbox.mjs";

export function meteredShell() {
  let now = Date.now(), paid, meter;
  const figures = { cpus: 1, memoryMb: null, gpuType: null, gpuCount: null, diskGb: null };
  const commands = [], open = new Set();
  const computerForClaim = async (launch, store, { compute }) => {
    paid = compute.ledger.paid;
    // Track every successful admission, including a zero-dollar step that heldUsd would miss.
    const ledger = { ...compute.ledger, paid: {
      async admit(request, source) {
        const answer = await paid.admit(request, source);
        if (!answer?.booked) open.add(request.id);
        return answer;
      },
      async settle(id, ...args) {
        const answer = await paid.settle(id, ...args);
        open.delete(id);
        return answer;
      },
    } };
    meter = computeMeter({ ledger, runId: launch.runId, env: { AGENTRUN_COMPUTE_USD_PER_VCPU_SECOND_DAYTONA: "0.01" }, now: () => now, every: () => () => {} });
    meter.start("daytona", "box", figures);
    const box = streamingSandbox(runFolder(data, launch.agentId, launch.runId));
    const overrides = box.computer.computer.overrides;
    const start = overrides["process.start"];
    overrides["process.start"] = (args) => {
      commands.push(args.argv);
      now += 2000;
      return start(args);
    };
    return { ...box, ending: () => meter.ending(), settle: () => meter.stopAll() };
  };
  let data;
  return {
    at(folder) { data = folder; return computerForClaim; },
    async settled(store, id) {
      for (let i = 0; i < 600 && (await store.runs.get(id)).runner !== null; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      const run = await store.runs.get(id);
      assert.equal(run.runner, null);
      assert.equal(commands.length, 1);
      assert.equal(open.size, 0, "every admitted charge settled");
      assert.equal(paid.heldUsd(), 0);
      assert.equal(paid.spentUsd(), 0.02);
      assert.equal(run.costUsd, 0.02);
    },
  };
}
