import assert from "node:assert/strict";
import { test } from "node:test";

const { moveWorkflowTask, workflowTaskState } = await import("../dist/runner/workflow-task-state.js");

const move = (...events) => events.reduce(moveWorkflowTask, workflowTaskState());

test("workflow task state keeps a failed handover distinct from absence and preserves the first stop", () => {
  const first = { kind: "command", commandId: 7, cancel: false };
  const state = move(
    { type: "stop", reason: first },
    { type: "stop", reason: { kind: "shutdown" } },
    { type: "pause_requested" },
    { type: "handover", action: "pause" },
    { type: "attempt", action: "pause", result: "failed" },
  );
  assert.deepEqual(state.stop, first);
  assert.deepEqual(state.handovers, { pause: "failed" });
  assert.equal(state.pause, "requested");
});

test("cancel and pause handovers can overlap, a taken pause remains visible, and impossible answers are refused", () => {
  const paused = move(
    { type: "pause_requested" },
    { type: "handover", action: "pause" },
    { type: "handover", action: "cancel" },
    { type: "pause_taken" },
    { type: "attempt", action: "cancel", result: "answered" },
    { type: "failed", stage: "harness_close" },
  );
  assert.deepEqual(paused, { pause: "taken", handovers: { pause: "answered", cancel: "answered" }, failures: ["harness_close"] });
  assert.throws(() => moveWorkflowTask(workflowTaskState(), { type: "attempt", action: "cancel", result: "answered" }), /needs its handover/);
  assert.throws(() => moveWorkflowTask(workflowTaskState(), { type: "pause_taken" }), /after it was requested/);
});
