import assert from "node:assert/strict";
import { test } from "node:test";
import { T0 } from "./store-helpers.mjs";
import { gpuDeadline, gpuDecision } from "../dist/gpu-room.js";
const iso = (at) => new Date(at).toISOString();

test("a single shared room pays for all concurrent GPUs and the release window", () => {
  assert.equal(gpuDeadline(T0, 250000, ["2384"]), T0 + 54000);
  assert.ok(gpuDeadline(T0, 250000, ["4994"]) <= T0);
  assert.ok(gpuDeadline(T0, 250000, Array(8).fill("4994")) <= T0);
  assert.equal(gpuDeadline(T0, 250000, ["2000", "2000"], "1000"), T0);
  assert.equal(gpuDeadline(T0, 254999, ["5000"]), T0);
  assert.equal(gpuDeadline(T0, 255000, ["5000"]), T0 + 1000);
  for (const rate of ["0", "1.1.1", "1e-2", "-1", 0, null, undefined, NaN, Infinity, -1, 0.5]) {
    assert.throws(() => gpuDeadline(T0, 250000, ["2384", rate]));
  }
});

function reading(request, cash = 250000, rate = "2384") {
  return { status: "ok", room_revision: request.usage_sequence, valid_until: iso(T0 + 3600000),
    available_rated_micros: cash, rates: [{ class: "h100", rated_micros_per_second: rate }],
    other_runs_rated_micros_per_second: "0" };
}

test("submicro class prices and sibling runs divide once before flooring", () => {
  const limits = { now: T0, observedAt: T0, sequence: 7, complete: true, validUntil: T0 + 15000, cap: null };
  const request = { usage_sequence: 7, resources: [{ class: "h100", state: "starting" }] };
  const decide = (room, changes) => gpuDecision(request, room, { ...limits, ...changes });
  const quoted = reading(request, 250372, "2384.5");
  assert.equal(decide(quoted).at, T0 + 54000);
  const standard = reading(request, 1000000);
  assert.equal(decide(standard).at, T0 + 369000);
  assert.equal(decide({ ...standard, other_runs_rated_micros_per_second: "2384" }).at, T0 + 159000);
  assert.equal(decide(standard, { cap: 500000, guard: 300000 }).at, T0 + 75000);
  assert.equal(decide({ ...standard, rates: [] }).action, "refuse_step");
});
