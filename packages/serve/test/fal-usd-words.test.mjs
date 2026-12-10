// What a fal job's `usd` is (GRE-5919): fal's price for the job. Whoever runs the model gateway bills the run for it and
// can bill more (a hosted server adds its margin), so the tool's description says so, on both routes. Words only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { falDescription } from "../dist/fal-gateway.js";
import { usageLinesOf } from "../dist/run-usage.js";

test("the tool's description says usd is fal's price for the job and the run's bill can be higher, on both routes", () => {
  for (const route of ["gateway", "direct"]) {
    assert.match(falDescription(["fal-ai/flux/schnell"], route), /\(usd: fal's price for the job; the run's bill for it can be higher where the server adds a margin\. result: fal's answer\)/, route);
  }
});

test("one gateway fal job is one call on serve's usage line", () => {
  // The submit is the job's one paid step; its price read, status polls and result read are not booked. The hosted
  // ledger's line is parcha-backend's (one call per job since Parcha-ai/parcha#13616); this pins serve's own.
  let id = 0;
  const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
  const entries = [
    e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
    e(9, "runner.request", { turn: 1, model: "paid:fal fal-ai/flux/schnell", paid: true, charged_by: "fal", tool: "fal", on_model_key: true }),
    e(9, "runner.turn", { turn: 1, usd: 0.009, bookedUsd: 0.009, rule: "answered" }),
  ];
  const [line] = usageLinesOf(entries, { model: { provider: "agent-model", modelId: "gpt-5-mini" } }).lines.filter((one) => one.meter === "tools");
  assert.deepEqual({ provider: line.provider, quantity: line.quantity, unit: line.unit, usd: line.usd }, { provider: "fal", quantity: 1, unit: "call", usd: 0.009 });
});
