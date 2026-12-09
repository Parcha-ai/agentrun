import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { liveWorld, RUN, SCRIPT } from "./live-support.mjs";

const deps = { serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) };

test("the served timeline shows a refused tool that never ran", { timeout: 40_000 }, async (t) => {
  const { server, run, ended, tools } = await liveWorld(t);
  await run(SCRIPT, { deny: true });
  await ended("ended");
  assert.equal(tools.ran.read, 0, "the denied tool never executes");
  const rows = await servedTimelineRows(deps, server, RUN, BACKGROUND_CONTEXT);
  const visible = rows.filter((row) => row.kind === "final_answer" || (row.kind === "tool_result" && row.tool_name === "read"));
  assert.deepEqual(visible.map((row) => row.kind), ["tool_result", "final_answer"], "one refusal before the answer");
  const [result, answer] = visible;
  assert.equal(result.refused, true);
  assert.match(result.summary, /^Refused:/);
  assert.equal(answer.text, "done");
});
