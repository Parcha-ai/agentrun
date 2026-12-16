// piTool on a stop: a host call told to stop keeps its own answer while it settles inside HOST_CALL_STOP_MS, and one that
// ignores its stop past that is answered as let go with no tool_end, so the run's end closes the call as interrupted, not
// failed. piTool's execute is called as pi's tool task calls it, on a mocked clock. Pure: no pi loop, no model, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOST_CALL_STOP_MS, LET_GO_TEXT } from "@parcha/agentrun-kernel";

const { piTool } = await import("../dist/runner/adapters/pi.js");

/** One call of a tool that answers only when the test says, through piTool, stopped once it is out: the tool's `answer`,
 *  the pending result, and the events piTool told the host. */
async function stoppedCall(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const stop = new AbortController();
  let answer;
  let out;
  const called = new Promise((resolve) => { out = resolve; });
  const tool = { name: "charge", description: "Charge the card.", inputSchema: { type: "object" }, replay: "unsafe", call: () => (out(), new Promise((resolve) => { answer = resolve; })) };
  const io = { onEvent: (event) => void events.push(event), signal: stop.signal };
  const api = { callId: "call-1", agent: async () => ({ model: undefined }), models: { getModel: () => undefined }, output: () => {} };
  const result = piTool(tool, io).execute({}, api, {});
  await called;
  stop.abort();
  return { answer: (value) => answer(value), result, events };
}

test("piTool: a call that ignores its stop is answered as let go at HOST_CALL_STOP_MS, with no tool_end", async (t) => {
  const { result, events } = await stoppedCall(t);
  t.mock.timers.tick(HOST_CALL_STOP_MS);
  const answered = await result;
  assert.deepEqual([answered.output[0].text, answered.isError], [LET_GO_TEXT, true]);
  assert.deepEqual(events.map((event) => event.type), ["tool_start"], "no tool_end: the call has no outcome");
});

test("piTool: a call that answers inside HOST_CALL_STOP_MS after its stop keeps its own answer and its tool_end", async (t) => {
  const { answer, result, events } = await stoppedCall(t);
  t.mock.timers.tick(HOST_CALL_STOP_MS - 1);
  answer({ text: "charged $5" });
  const answered = await result;
  assert.equal(answered.output[0].text, "charged $5");
  assert.deepEqual(events.map((event) => [event.type, event.isError ?? false]), [["tool_start", false], ["tool_end", false]]);
});
