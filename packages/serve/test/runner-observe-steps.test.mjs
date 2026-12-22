// First-step lines belong to the claim. A new pass binds a new log, but
// the model's clock and the steps already reported survive a restart.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

after(closeOpenSessions);
const tool = { name: "lookup", description: "Look up", inputSchema: { type: "object" }, replay: "never", call: async () => ({ text: "found" }) };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, usd: 0 };

function cli(at, opens) {
  return {
    id: "cli", check: () => [],
    async open(spec, io) {
      const sent = (await io.writer.read()).some((row) => row.kind === "sent");
      let turn;
      async function ask(side, error) {
        const ticket = await io.models.beforeRequest({ model: "m", side });
        assert.ok(ticket);
        if (!error) io.models.began(ticket);
        await io.models.afterRequest(usage, ticket, { end: "answered", usd: 0, ...(error ? { label: "error" } : {}) });
        // A late token from a turn the provider already ended is ignored.
        io.models.began(ticket);
      }
      return {
        state: sent ? "idle" : "new",
        async send() {
          await io.writer.append([{ kind: "sent", data: null }]);
          turn = (async () => {
            at(10);
            await ask(false, true);
            at(20);
            await ask(true, false);
            const call = { callId: "first", tool: "lookup", args: {} };
            at(30);
            await io.gate({ ...call, callId: "nested", nested: true });
            at(40);
            await io.gate(call);
            at(50);
            io.onEvent({ type: "tool_start", name: call.tool, callId: call.callId, args: {} });
            try {
              await spec.tools.find((item) => item.name === "lookup").call({}, { callId: call.callId, signal: io.signal });
            } catch (error) {
              if (!opens) throw error;
              assert.match(error.message, /restart/);
              await (await opens.mock.calls[0].result).close(ctx);
              return { status: "interrupted" };
            }
            io.onEvent({ type: "tool_end", callId: call.callId, name: call.tool, isError: false, result: "found" });
            await io.keepCalls("other", [], 0);
            at(65);
            await io.keepCalls(call.callId, [], 0);
            at(70);
            await ask(true, false);
            at(80);
            await ask(false, false);
            at(90);
            await ask(false, false);
            io.onEvent({ type: "text", delta: "Answer." });
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        turnEnd: () => turn, async recover() {}, async settleOpenTurn() {},
        async interrupt() {}, async close() {},
      };
    },
  };
}

async function drive(t, { pi, restart } = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const lines = [], events = [], requests = [], writes = [], wakes = [], patches = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  const journal = () => {
    const j = store.journal(claim);
    const commit = j.commit.bind(j);
    const stage = j.stage.bind(j);
    j.stage = (patch) => {
      if (patch.run || patch.take) patches.push(patch);
      return stage(patch);
    };
    j.commit = (batches, ...rest) => {
      for (const { type, value } of batches.flat()) {
        if (type === "submission") writes.push([type, value.requestId, value.status]);
        if (type === "entry") writes.push([value.kind, ...(value.kind === KINDS.end ? [value.data] : [])]);
      }
      return commit(batches, ...rest);
    };
    return j;
  };
  let time = 0;
  let pass = 0;
  const at = (ms) => { time = (pass - 1) * 100 + ms; };
  const opens = restart && t.mock.method(Harness, "open");
  const hooks = {
    async beforeIntent() {},
    async beforeResult() {
      at(60);
      if (restart) throw new Error("restart");
    },
  };
  const spec = piAdapterSpec({ script: [{ say: "Answer." }], tools: {}, hooks }, { requests, price: () => 0.125 });
  const options = {
    restartLimit: 2, now: () => T0 + time, tracing: Promise.resolve(undefined),
    get log() {
      const binding = pass + 1;
      return (line) => {
        if (line.includes("event=step")) lines.push([binding, line]);
      };
    },
  };
  const make = createAdapterLoop((claim, run) => {
    pass++;
    at(0);
    events.push(["pass", lines.length]);
    const base = pi ? spec(claim, run) : {
      adapter: cli(at, opens), record: "loop", hooks, input: "Job.", gate: () => "allow",
      session: { key: "root", label: "root", system: [], tools: [tool], context: "fresh" },
      runCap: { capUsd: () => undefined, modelOf() {} },
    };
    return { ...base, endPatch: async () => ({ costUsd: requests.length * 0.125 }) };
  }, options);
  const loop = make({
    journal, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((s) => s),
    modelAsked() { events.push(["asked", lines.length]); },
  });
  t.mock.method(performance, "now", () => time);
  t.mock.getter(performance, "timeOrigin", () => T0);
  const end = await loop.start(claim);
  const { state, costUsd } = await store.runs.get("run-1");
  assert.equal(end.state, "ended");
  assert.equal(state, "ended");
  assert.equal(patches.length, 1);
  assert.deepEqual(writes.at(-1), [KINDS.end, { state, costUsd }]);
  return { lines, events, writes, wakes, patches, state, costUsd };
}

const step = (name, at = 0, ms = 0, binding = 1) => [
  binding, `at=${new Date(T0 + at).toISOString()} event=step run=run-1 step=loop.${name} ms=${ms}`,
];
const start = [step("spec"), step("user_message")];
const cliStart = [
  ...start, step("model.request", 10),
  step("gate.intent", 40), step("gate.wrap_up", 40), step("gate.spec", 40), step("gate", 40),
  step("tool.checkpoint", 50, 10), step("tool.flush", 50),
];

test("adapter steps rebind the log after a fault and keep the first request time", async (t) => {
  const { events, lines } = await drive(t, { restart: true });
  assert.deepEqual(events, [["pass", 0], ["asked", 3], ["pass", 9]]);
  assert.deepEqual(lines, [
    ...cliStart, step("tool.calls", 165, 0, 2), step("model.first_token", 180, 170, 2), step("model.response", 180, 170, 2),
  ]);
});

test("adapter steps exclude provider errors, late tokens, nested gates and side requests", async (t) => {
  const { events, lines, wakes } = await drive(t);
  assert.deepEqual(events, [["pass", 0], ["asked", 3]]);
  assert.deepEqual(lines, [
    ...cliStart, step("tool.before_result", 60, 10), step("tool.calls", 65), step("tool.result", 80, 20),
    step("model.first_token", 80, 70), step("model.response", 80, 70),
  ]);
  assert.deepEqual(wakes, [{ runId: "run-1", what: "answered" }]);
});

test("adapter steps report Pi's first request, token and answer once", async (t) => {
  const { events, lines, costUsd } = await drive(t, { pi: true });
  assert.deepEqual(events, [["pass", 0], ["asked", 3]]);
  assert.deepEqual(lines, [...start, step("model.request"), step("model.first_token"), step("model.response")]);
  assert.equal(costUsd, 0.125);
});
