import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { referenceSubject } from "./conformance-reference.mjs";
import { INPUT, liveWorld, RUN, SCRIPT } from "./live-support.mjs";

const deps = { serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) };

async function timeline(t, subject) {
  const { server, run, ended } = await liveWorld(t);
  await run(SCRIPT, subject ? { subject } : {});
  await ended("ended");
  return servedTimelineRows(deps, server, RUN, BACKGROUND_CONTEXT);
}

test("the served CLI and Pi timelines show the same call, successful result and answer in order", { timeout: 40_000 }, async (t) => {
  const cli = await timeline(t, referenceSubject);
  const pi = await timeline(t);
  const visible = (rows) => rows.filter((row) => row.tool_name === "read" || row.kind === "final_answer");
  const input = pi.filter((row) => row.kind === "user_message");
  assert.deepEqual(input.map((row) => row.text), [INPUT], "one input for the Pi run");
  assert.ok(pi.indexOf(input[0]) < pi.indexOf(visible(pi)[0]), "the input precedes the call");
  for (const rows of [cli, pi]) {
    const call = visible(rows);
    assert.deepEqual(call.map((row) => [row.kind, row.tool_name, row.tool_status, row.text]), [
      ["tool_use", "read", null, null],
      ["tool_result", "read", "success", null],
      ["final_answer", null, null, "done"],
    ]);
    assert.ok(call[0].tool_use_id, "the call has an identity");
    assert.equal(call[1].tool_use_id, call[0].tool_use_id, "the result names the same call");
  }
});
