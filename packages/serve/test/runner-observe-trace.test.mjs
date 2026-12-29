// Drive the adapter's real pass loop. The two promises below let a spec
// beat tracing initialization and let a claim finish before its trace.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Harness } from "@earendil-works/pi-durable";
import { CONTENT_FILTERED } from "@parcha/agentrun-kernel";
import { watchCommandsAt } from "../dist/store/command-wake.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { LoopStop } from "../dist/runner/loop/loop-stop.js";
import { heldRedactor } from "../dist/runner/redact.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

after(closeOpenSessions);
const runId = "run-1";
const agent = { id: "a", name: "private" };
const tool = { name: "lookup", description: "Look up", inputSchema: { type: "object" }, replay: "never", call: async () => ({ text: "found" }) };

function cli(events, opens, failed) {
  return {
    id: "cli", check: () => [],
    async open(spec, io) {
      const sent = (await io.writer.read()).some((row) => row.kind === "sent");
      let turn;
      return {
        state: sent ? "idle" : "new",
        async send() {
          await io.writer.append([{ kind: "sent", data: null }]);
          turn = (async () => {
            // Both the trace (content on) and the CLI record read the delta.
            io.onEvent({ type: "text", get delta() { events.push("read"); return "Answer."; } });
            if (opens && !sent) {
              const call = { callId: "call-1", tool: "lookup", args: { q: "x" } };
              await io.gate(call);
              io.onEvent({ type: "tool_start", callId: call.callId, name: call.tool, args: call.args });
              try {
                await spec.tools.find((t) => t.name === call.tool).call(call.args, { callId: call.callId, signal: io.signal });
              } catch (cause) {
                events.push(["fault", cause.message]);
                // Let the closed harness win the race against the turn.
                await (await opens.mock.calls[0].result).close(ctx);
                return { status: "interrupted" };
              }
            }
            const result = failed ? { status: "failed", error: typeof failed === "string" ? failed : "broken" } : { status: "completed" };
            io.onEvent({ type: "turn_end", ...result });
            return result;
          })();
        },
        turnEnd: () => turn, async recover() {}, async settleOpenTurn() {},
        async interrupt() {}, async close() {},
      };
    },
  };
}

async function drive(t, { pending, restart, pi, content = true, failed, reject, blocked, unavailable } = {}) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "owner", { leaseMs: 60_000 });
  const writes = [], wakes = [], ticks = [], events = [], requests = [];
  t.after(watchCommandsAt(store.where, (event) => wakes.push(event)));
  const stages = [];
  function journalOf() {
    const journal = store.journal(claim);
    stages.push(t.mock.method(journal, "stage"));
    const commit = journal.commit.bind(journal);
    journal.commit = (batches, ...rest) => {
      for (const { type, value } of batches.flat()) {
        if (type === "submission") writes.push([type, value.requestId, value.status]);
        if (type === "entry") writes.push([value.kind, ...(value.kind === KINDS.end ? [value.data] : [])]);
      }
      return commit(batches, ...rest);
    };
    return journal;
  }

  const ready = Promise.withResolvers();
  const ending = Promise.withResolvers();
  const release = Promise.withResolvers();
  const error = new Error("export failed");
  const tracing = {
    content,
    open({ startedAt, redact }) {
      events.push(["open", startedAt, redact("private")]);
      return {
        known(info) { events.push(["known", info]); },
        event(event) { events.push(event); },
        request(model, route) {
          events.push(["request", model, route]);
          return (usage, end) => events.push(["usage", usage, end]);
        },
        async end(code) {
          events.push(["end", code]);
          ending.resolve();
          if (reject && !code) throw error;
          if (blocked) await release.promise;
        },
      };
    },
  };
  const subscribed = t.mock.method(ready.promise, "then");
  const moves = t.mock.method(LoopStop.prototype, "move");
  const opens = restart && t.mock.method(Harness, "open");
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => { throw new Error("restart"); } };
  const spec = piAdapterSpec({ script: [{ say: "Answer." }], tools: {}, hooks }, { requests, price: () => 0.125 });
  let pass = 0;
  const make = createAdapterLoop((claim, run) => {
    const system = ["Pass " + ++pass];
    const base = pi ? spec(claim, run) : {
      adapter: cli(events, opens, failed), record: "loop", hooks, input: "Job.", gate: () => "allow",
      session: { key: "root", label: "root", system, tools: [tool], context: "fresh" },
      runCap: { capUsd: () => undefined, modelOf() {} },
    };
    // Resolve the spec first. Its await continuation gets the first
    // microtask. An unnecessary second await lets the marker overtake it.
    return { then(resolve) {
      events.push("spec");
      resolve({ ...base, endPatch: async () => ({ costUsd: requests.length * 0.125 }), trace: { agent, caller: "private" } });
      queueMicrotask(() => {
        events.push("marker");
        if (pending) ready.resolve(tracing);
      });
    } };
  }, { tracing: ready.promise, restartLimit: 2, now: () => { ticks.push(T0 + ticks.length + 1); return ticks.at(-1); } });
  assert.equal(subscribed.mock.callCount(), 0);
  const loop = make({
    journal: journalOf, signal: new AbortController().signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((s) => s.replaceAll("private", "[cut]")),
  });
  assert.equal(subscribed.mock.callCount(), 1);
  if (unavailable) ready.reject(error);
  else if (!pending) ready.resolve(tracing);
  const clock = t.mock.method(Date, "now", () => T0 - 1, { times: 1 });
  const start = loop.start(claim);
  clock.mock.restore();
  assert.strictEqual(moves.mock.calls[0].arguments[0].settled, start);
  const settled = start.then(
    (end) => events.push(["settled", end.state]),
    (e) => { assert.strictEqual(e, error); events.push("rejected"); },
  );
  if (blocked) {
    await Promise.race([ending.promise, settled]);
    events.push("release");
    release.resolve();
  }
  await settled;
  const { state, costUsd } = await store.runs.get(runId);
  const patches = stages.flatMap((stage) => stage.mock.calls).map(({ arguments: [patch] }) => patch).filter((patch) => patch.run || patch.take);
  const trace = { events, writes, patches, wakes, ticks, state, costUsd };
  return trace;
}

const open = ["open", T0 - 1, "[cut]"];
const known = (harness) => ["known", { runId, agent: { id: "a", name: "[cut]" }, caller: "[cut]", harness }];
const instructions = (text) => ({ type: "instructions", parts: [text] });
const text = { type: "text", delta: "Answer." };
const turn = { type: "turn_end", status: "completed" };
const end = ["end", undefined];
const done = ["settled", "ended"];

for (const pending of [false, true]) {
  test("adapter trace " + (pending ? "pending" : "ready"), async (t) => {
    const { events, ticks, wakes, patches } = await drive(t, { pending });
    const opening = [open, known("cli"), instructions("Pass 1")];
    assert.deepEqual(events, [
      "spec", ...(pending ? ["marker", ...opening] : [...opening, "marker"]),
      "read", text, "read", turn, { type: "input", text: "Job." }, end, done,
    ]);
    assert.deepEqual(ticks, [T0 + 1, T0 + 2, T0 + 3]);
    assert.deepEqual(wakes, [{ runId, what: "answered" }]);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].take, undefined);
  });
}

test("adapter trace restart opens once and announces both passes", async (t) => {
  const { events, writes } = await drive(t, { restart: true });
  assert.deepEqual(events.filter((e) => e === "spec" || e === "marker" ||
    e.type === "instructions" || Array.isArray(e)), [
    "spec", open, known("cli"), instructions("Pass 1"), "marker",
    ["fault", "the kernel faulted on lookup (call-1) before its result: restart"],
    "spec", known("cli"), instructions("Pass 2"), "marker", end, done,
  ]);
  assert.deepEqual(events.find((e) => e.type === "tool_start"),
    { type: "tool_start", callId: "call-1", name: "lookup", args: '{"q":"x"}' });
  assert.equal(writes.filter(([kind]) => kind === KINDS.callStart).length, 1);
});

test("adapter trace content off and unavailable tracing", async (t) => {
  const { events } = await drive(t, { content: false });
  assert.deepEqual(events, ["spec", open, known("cli"), "marker", { type: "other" }, "read", turn, end, done]);
  assert.deepEqual((await drive(t, { unavailable: true })).events, ["spec", "marker", "read", done]);
});

test("adapter trace Pi pairs its model span with the booked request", async (t) => {
  const { events, writes, costUsd } = await drive(t, { pi: true });
  assert.deepEqual(events, [
    "spec", open, known("pi"), instructions("Follow the script."), "marker",
    { type: "input", text: "Follow the script." }, ["request", "claude-sonnet-5-5", undefined],
    ["usage", { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, usd: 0.125, estimated: true }, { end: "answered", usd: 0.125 }],
    text, { type: "text_end" }, turn, end, done,
  ]);
  assert.deepEqual(writes.filter(([kind]) => kind === "submission"),
    [["submission", "agentrun:input", "placed"], ["submission", "agentrun:input", "done"]]);
  assert.equal(costUsd, 0.125);
});

test("adapter trace reports a failed end with its own code", async (t) => {
  assert.deepEqual((await drive(t, { failed: true })).events.slice(-2), [["end", "run-failed"], ["settled", "failed"]]);
});

// The provider's content filter stopping the answer is the run's `moderated` end, not a failure of the run's own: an
// alert on failing runs tells the two apart only by the span's error.type.
test("adapter trace ends a content-filtered run moderated", async (t) => {
  assert.deepEqual((await drive(t, { failed: CONTENT_FILTERED })).events.slice(-2), [["end", "moderated"], ["settled", "failed"]]);
});

test("adapter trace retries a rejected end before propagating the same error", async (t) => {
  assert.deepEqual((await drive(t, { reject: true })).events.slice(-3), [end, ["end", "run-error"], "rejected"]);
});

test("adapter trace blocks settlement until the end resolves", async (t) => {
  assert.deepEqual((await drive(t, { blocked: true })).events.slice(-3), [end, "release", done]);
});
