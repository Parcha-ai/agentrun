import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { callsOf, journalRecords, messagesOf } from "../dist/runner/journal-reader.js";
import { liveWorld, RUN } from "./live-support.mjs";

const deps = { serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}) };

test("a served Pi timeline shows the journal's calls in order and the model's words", { timeout: 40_000 }, async (t) => {
  const { server, run, ended } = await liveWorld(t);
  await run([{ call: "read" }, { call: "effect" }, { say: "done" }]);
  await ended("ended");
  const records = await journalRecords(server.readJournal(RUN), ctx);
  const calls = callsOf(records);
  assert.deepEqual(calls.map((call) => call.tool), ["read", "effect"], "the fixture records both calls");
  const rows = await servedTimelineRows(deps, server, RUN, ctx);
  const tools = rows.filter((row) => row.kind === "tool_use" || row.kind === "tool_result");
  assert.deepEqual(tools.map((row) => [row.kind, row.tool_use_id, row.tool_name]), calls.flatMap((call) => [
    ["tool_use", call.callId, call.tool], ["tool_result", call.callId, call.tool],
  ]), "every journal call appears before its result, in order");
  const said = messagesOf(records).filter((message) => message.role === "model").map((message) => message.text).filter(Boolean);
  assert.deepEqual(said, ["done"], "the fixture records the model's answer");
  const answered = rows.filter((row) => row.kind === "text_block" || row.kind === "final_answer").map((row) => row.text).filter(Boolean);
  assert.deepEqual(answered, said, "the timeline shows the model's words");
});
