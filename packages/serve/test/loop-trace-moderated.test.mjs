// The loops beside the adapter loop (workflow, SDK, native) end a claim's trace through endingTrace: a run the provider's
// content filter stopped ends it `moderated`, the run's served error code, so an alert on failing runs can leave it out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CONTENT_FILTERED } from "@parcha/agentrun-kernel";
import { endingTrace } from "../dist/runner/loop-trace.js";

async function endCode(end) {
  const codes = [];
  await endingTrace(() => ({ end: async (code) => void codes.push(code) }), Promise.resolve(end));
  return codes;
}
const failed = (message) => ({ state: "failed", error: { code: "run-failed", message } });

test("a content-filtered end ends the trace moderated, in each harness's words for the stop", async () => {
  for (const message of [`codex: ${CONTENT_FILTERED}`, CONTENT_FILTERED, "Response incomplete: content_filter"]) {
    assert.deepEqual(await endCode(failed(message)), ["moderated"], message);
  }
});

test("any other failure keeps its own code, and an end that did not fail has none", async () => {
  assert.deepEqual(await endCode(failed("codex: the model request failed")), ["run-failed"]);
  assert.deepEqual(await endCode({ state: "ended" }), [undefined]);
});
