import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { liveWorld, RUN, until } from "./live-support.mjs";

const deps = { serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) };

test("the first timeline read during a slow tool shows one open call, followed by its stored result", { timeout: 40_000 }, async (t) => {
  const { server, run, ended, tools } = await liveWorld(t);
  const timeline = () => servedTimelineRows(deps, server, RUN, BACKGROUND_CONTEXT);
  await run([{ call: "slow" }, { say: "done" }], { live: { tickMs: 100 } });
  let callId;
  try {
    await tools.slowStarted;
    const held = await until(async () => {
      const [row] = await server.live.read([RUN]);
      return row?.state?.tools?.find((tool) => tool.name === "slow");
    }, "run_live holds the slow tool");
    callId = held.callId;
    assert.ok(callId, "the in-flight call has an identity");
    const open = (await timeline()).filter((row) => row.tool_name === "slow");
    assert.deepEqual(open.map((row) => [row.kind, row.tool_use_id]), [["tool_use", callId]], "one open call on the first read");
  } finally {
    tools.letSlowGo();
  }
  await ended("ended");
  assert.deepEqual(await server.live.read([RUN]), [], "the terminal run has no held row");
  const settled = (await timeline()).filter((row) => row.tool_name === "slow");
  assert.deepEqual(settled.map((row) => [row.kind, row.tool_use_id]), [["tool_use", callId], ["tool_result", callId]], "one call, then its result");
  assert.equal(settled[1].tool_result_preview, "slow done");
  assert.equal(settled[1].tool_status, "success");
});
