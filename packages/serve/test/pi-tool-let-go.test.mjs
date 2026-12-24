// piTool when a host call is told to stop: a call that settles inside HOST_CALL_STOP_MS keeps its own answer. One that
// ignores its stop past that is answered as let go. Let go while the session stops its turn, it gets no tool_end, so the
// stopped turn's end closes it as interrupted, not failed. Let go while the turn goes on (a script's deadline cut a nested
// call), it ends with a tool_end in the let-go words, so its record closes. piTool's execute is called as pi's tool task
// calls it, on a mocked clock: alone, and as a pi session installs it, where interrupt() and settleOpenTurn() mark the
// session stopping and the next send() clears it. Pure: no pi loop, no model, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOST_CALL_STOP_MS, LET_GO_TEXT } from "@parcha/agentrun-kernel";

const { piTool } = await import("../dist/runner/adapters/pi.js");

/** One call of a tool that answers only when the test says, through piTool (call id `callId`, the session stopping its
 *  turn or not), its signal aborted once it is out: the tool's `answer`, the pending result, and the events piTool told
 *  the host. */
async function stoppedCall(t, { stopping, callId = "call-1" }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const events = [];
  const stop = new AbortController();
  let answer;
  let out;
  const called = new Promise((resolve) => { out = resolve; });
  const tool = { name: "charge", description: "Charge the card.", inputSchema: { type: "object" }, replay: "unsafe", call: () => (out(), new Promise((resolve) => { answer = resolve; })) };
  const io = { onEvent: (event) => void events.push(event), signal: new AbortController().signal };
  const api = { callId, agent: async () => ({ model: undefined }), models: { getModel: () => undefined }, output: () => {} };
  const result = piTool(tool, io, undefined, undefined, undefined, undefined, undefined, undefined, () => stopping).execute({}, api, { abortSignal: stop.signal });
  await called;
  stop.abort();
  return { answer: (value) => answer(value), result, events };
}

test("piTool: a call that ignores the session's stop is answered as let go at HOST_CALL_STOP_MS, with no tool_end", async (t) => {
  const { result, events } = await stoppedCall(t, { stopping: true });
  t.mock.timers.tick(HOST_CALL_STOP_MS);
  const answered = await result;
  assert.deepEqual([answered.output[0].text, answered.isError], [LET_GO_TEXT, true]);
  assert.deepEqual(events.map((event) => event.type), ["tool_start"], "no tool_end: the stopped turn's end closes the call");
});

test("piTool: a nested call let go while its turn goes on ends with a tool_end in the let-go words", async (t) => {
  const { result, events } = await stoppedCall(t, { stopping: false, callId: "call-1/k1" });
  t.mock.timers.tick(HOST_CALL_STOP_MS);
  const answered = await result;
  assert.deepEqual([answered.output[0].text, answered.isError], [LET_GO_TEXT, true]);
  assert.deepEqual(events.map((event) => [event.type, event.isError ?? false, event.result ?? null]), [["tool_start", false, null], ["tool_end", true, LET_GO_TEXT]], "its record closes");
});

test("piTool: a call that answers inside HOST_CALL_STOP_MS after its stop keeps its own answer and its tool_end", async (t) => {
  const { answer, result, events } = await stoppedCall(t, { stopping: true });
  t.mock.timers.tick(HOST_CALL_STOP_MS - 1);
  answer({ text: "charged $5" });
  const answered = await result;
  assert.equal(answered.output[0].text, "charged $5");
  assert.deepEqual(events.map((event) => [event.type, event.isError ?? false]), [["tool_start", false], ["tool_end", false]]);
});

/** A pi session over a stand-in harness (adapter-pi-session-state.test.mjs's shape: nothing placed, every stop at once),
 *  its one host tool a call that answers only when the test says: the session, the events it told the host, and `call()`,
 *  which runs that tool as pi's task runs it, its signal aborted by `stop()`. */
async function sessionWithCall(t) {
  const { piAdapter } = await import("../dist/runner/adapters/pi.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const installed = [];
  const root = { id: 1, configure: async () => {}, entries: async () => ({ items: [] }), submit: async () => { throw new Error("nothing is sent here"); }, abort: async () => {} };
  const harness = { root: async () => root, conversation: async () => undefined, commit: async (read) => read({ submissionByRequest: () => undefined, entry: async () => undefined }), submission: async () => undefined, inspect: async () => ({ submissions: [] }), waitForIdle: async () => {} };
  const adapter = piAdapter({ run: { harness, registry: { install: (extension) => void installed.push(extension) }, setModels() {} }, redact: heldRedactor((text) => text), model: "claude-sonnet-5-5", provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => "not-a-secret" } });
  let out;
  const called = new Promise((resolve) => { out = resolve; });
  const charge = { name: "charge", description: "Charge the card.", inputSchema: { type: "object" }, replay: "never", call: () => (out(), new Promise(() => {})) };
  const events = [];
  const session = await adapter.open({ key: "root", label: "root", system: [], tools: [charge], context: "fresh" }, { signal: new AbortController().signal, models: {}, onEvent: (event) => void events.push(event) });
  t.after(() => session.close());
  const tool = installed.flatMap((extension) => extension.tools ?? []).find((one) => one.name === "charge");
  assert.ok(tool, "the session installed its host tool");
  const stop = new AbortController();
  const api = { callId: "call-1", agent: async () => ({ model: undefined }), models: { getModel: () => undefined }, output: () => {} };
  return { session, events, call: () => tool.execute({}, api, { abortSignal: stop.signal }), called, stop: () => stop.abort() };
}

for (const how of ["interrupt", "settleOpenTurn"]) {
  test(`pi session: a call its ${how}() stops and lets go at HOST_CALL_STOP_MS gets no tool_end`, async (t) => {
    const { session, events, call, called, stop } = await sessionWithCall(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const result = call();
    await called;
    await session[how]();
    stop();
    t.mock.timers.tick(HOST_CALL_STOP_MS);
    assert.equal((await result).output[0].text, LET_GO_TEXT);
    assert.deepEqual(events.filter((event) => event.callId === "call-1").map((event) => event.type), ["tool_start"], "the stopped turn closes the call");
  });
}

test("pi session: a call let go while the session is not stopping ends with a tool_end in the let-go words", async (t) => {
  const { events, call, called, stop } = await sessionWithCall(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = call();
  await called;
  stop();
  t.mock.timers.tick(HOST_CALL_STOP_MS);
  assert.equal((await result).output[0].text, LET_GO_TEXT);
  assert.deepEqual(events.filter((event) => event.callId === "call-1").map((event) => [event.type, event.isError ?? false]), [["tool_start", false], ["tool_end", true]]);
});

test("pi session: after a stop, the next send() starts a turn whose let-go call ends with a tool_end in the let-go words", async (t) => {
  const { session, events, call, called, stop } = await sessionWithCall(t);
  await session.interrupt();
  await assert.rejects(session.send("go on"), /nothing is sent here/);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = call();
  await called;
  stop();
  t.mock.timers.tick(HOST_CALL_STOP_MS);
  assert.equal((await result).output[0].text, LET_GO_TEXT);
  assert.deepEqual(events.filter((event) => event.callId === "call-1").map((event) => [event.type, event.isError ?? false]), [["tool_start", false], ["tool_end", true]]);
});
