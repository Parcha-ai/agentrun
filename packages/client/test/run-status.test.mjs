import assert from "node:assert/strict";
import { test } from "node:test";
import { graphFinished } from "../dist/run-status.js";

test("a workflow graph is finished by every terminal status or an end time, and by nothing else", () => {
  const ended = "2026-12-10T00:00:00.000Z";
  const rows = [
    ["queued", false],
    ["working", false],
    ["paused", false],
    ["input_required", false],
    ["completed", true],
    ["failed", true],
    ["cancelled", true],
    ["stopped", true],
    ["escalated", true],
  ];
  for (const [status, finished] of rows) {
    assert.equal(graphFinished(status, null), finished, `${status} with no end`);
    assert.equal(graphFinished(status, ended), true, `${status} with an end`);
  }
});
