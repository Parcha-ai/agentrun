// One real adapter claim. The CLI can hold a refresh across a command,
// a pass change or the start of the run's end. No wall clock drives it.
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

async function drive(t, mode) {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "owner", { leaseMs: 60_000 });
  const marks = [], writes = [], patches = [], wakes = [], requests = [];
  const say = (what) => marks.push(what);
  const abort = new AbortController();
  const started = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const opens = t.mock.method(Harness, "open");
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
        if (type === "entry") {
          const detail = value.kind === "agentrun.phase" ? value.data.summary : value.kind === KINDS.end ? value.data : undefined;
          writes.push([value.kind, detail]);
        }
      }
      return commit(batches, ...rest);
    };
    return j;
  };
  const tracing = Promise.resolve({
    open: () => ({ known() {}, event() {}, request: () => () => {}, async end() {} }),
  });
  let seq = 0;
  const command = (kind) => loop.command({ id: ++seq, kind, runId: claim.runId, body: { content: "Next" }, createdAt: T0 });
  let first, steering, admission;
  // The first session's callback asks the current catalog about a tool.
  const probe = () => first({ type: "tool_start", name: "probe", callId: "old", args: {} });
  function binding(n) {
    let count = 0;
    return {
      tools: [], unconnected: [], priceOf() {}, effectOf() {},
      leftOut: mode === "steer" ? ["server-" + n] : [],
      catalogOf(name) { if (name === "probe") say("catalog " + n); },
      async fresh() {
        say("fresh " + n);
        if (n === 1 && ++count === 1 && ["command", "steer", "admission"].includes(mode)) {
          started.resolve();
          await resume.promise;
          say("resumed " + n);
        }
        return [];
      },
      release(...args) {
        say("release " + n + "/" + args.length);
        if (first) probe();
      },
    };
  }

  async function ask(io) {
    const ticket = await io.models.beforeRequest({ model: "m" });
    say("request");
    await io.models.afterRequest(usage, ticket, { end: "answered", usd: 0 });
  }
  async function play(n, io, spec) {
    if (mode === "abort") {
      abort.abort();
      say("aborted");
      probe();
      return { status: "interrupted" };
    }
    // A second command dirties the same pass while the first refresh waits.
    if (mode === "command") {
      await command("approve");
      const pending = ask(io);
      await started.promise;
      await command("deny");
      resume.resolve();
      await pending;
      await ask(io);
      await ask(io);
    }
    if (mode === "admission") {
      await command("approve");
      // beforeRelease will resume the refresh with admission already closed.
      admission = io.models.beforeRequest({ model: "m", get noted() { say("note"); return false; } })
        .then(() => "admitted", (error) => error.message);
      await started.promise;
    }
    if (mode === "unbound" || mode === "steer") {
      if (n === 1) {
        if (mode === "steer") {
          steering = command("steer");
          await started.promise;
        } else {
          await command("approve");
        }
        // Steer reads its own binding. Only a bound model request consumes the dirty flag.
        await ask(io);
        const call = { callId: "first", tool: "lookup", args: {} };
        await io.gate(call);
        io.onEvent({ type: "tool_start", name: call.tool, callId: call.callId, args: {} });
        try {
          await spec.tools.find((item) => item.name === "lookup").call({}, { callId: call.callId, signal: io.signal });
        } catch (error) {
          assert.match(error.message, /restart/);
          await (await opens.mock.calls[0].result).close(ctx);
          return { status: "interrupted" };
        }
      } else {
        probe();
        if (steering) {
          resume.resolve();
          say((await steering).later);
        }
        await ask(io);
      }
    }
    io.onEvent({ type: "text", delta: "Answer." });
    io.onEvent({ type: "turn_end", status: "completed" });
    return { status: "completed" };
  }

  function cli(n) {
    return {
      id: "cli", check: () => [],
      async open(spec, io) {
        say("open " + n);
        first ??= io.onEvent;
        if (mode === "abort") {
          const harness = await opens.mock.calls[0].result;
          const close = harness.close.bind(harness);
          t.mock.method(harness, "close", async (context) => {
            await close(context);
            say("harness closed");
          });
        }
        if (mode === "failed") throw new Error("open refused");
        const sent = (await io.writer.read()).some((row) => row.kind === "sent");
        let turn;
        return {
          state: sent ? "idle" : "new",
          async send() {
            await io.writer.append([{ kind: "sent", data: null }]);
            turn = play(n, io, spec);
          },
          turnEnd: () => turn, async recover() {}, async settleOpenTurn() {},
          async interrupt() {},
          async close() { say("closing " + n); await Promise.resolve(); say("closed " + n); },
        };
      },
    };
  }
  const hooks = { async beforeIntent() { say("intent"); }, async beforeResult() { throw new Error("restart"); } };
  const pi = piAdapterSpec({ script: [{ say: "Answer." }], tools: {}, hooks }, { requests, price: () => 0.125 });
  let pass = 0;
  const make = createAdapterLoop((claim, run) => {
    const n = ++pass;
    const base = mode === "pi" ? pi(claim, run) : {
      adapter: cli(n), record: "loop", hooks, input: "Job.", gate: () => "allow",
      session: { key: "root", label: "root", system: [], tools: [tool], context: "fresh" },
      runCap: { capUsd: () => undefined, modelOf() {} },
    };
    return {
      ...base,
      get mcp() { say("bind " + n); return n === 1 && mode === "unbound" ? undefined : binding(n); },
      modelKey: { async fresh() { say("key " + n); }, everHeld: () => true },
      lifecycle: {
        onConversation: [], beforeResume: [],
        beforeRelease: [() => { say("ending"); if (mode === "admission") resume.resolve(); }],
      },
      endPatch: async () => ({ costUsd: requests.length * 0.125 }),
      async release() { say("spec " + n); if (first) probe(); },
    };
  }, { tracing, restartLimit: 2, now: () => T0 });
  const loop = make({
    journal, signal: abort.signal, delivered: Promise.resolve(),
    flush: () => store.flush(), redact: heldRedactor((s) => s),
  });
  const start = loop.start(claim);
  if (mode === "failed") await assert.rejects(start, { message: "open refused" });
  const end = mode === "failed" ? undefined : (await start).state;
  if (admission) say(await admission);
  const { state, costUsd } = await store.runs.get(claim.runId);
  return { marks, end, writes, patches, wakes, state, costUsd };
}

const open = ["bind 1", "open 1"];
const release = (n) => ["release " + n + "/0", "catalog " + n, "spec " + n];
const close = (n) => ["closing " + n, "closed " + n, ...release(n)];
const cases = {
  command: [
    ...open, "key 1", "fresh 1", "key 1", "resumed 1", "request", "fresh 1", "request", "request",
    "ending", ...close(1),
  ],
  steer: [
    ...open, "key 1", "fresh 1", "fresh 1", "request", "intent", ...close(1),
    "bind 2", "open 2", "catalog 2", "resumed 1",
    "the message hands the credential of a server this claim left out: it runs as the run's next turn, which lists its tools",
    "request", "ending", ...close(2),
  ],
  unbound: [
    ...open, "key 1", "request", "intent", "closing 1", "closed 1", "spec 1",
    "bind 2", "open 2", "catalog 2", "fresh 2", "request", "ending", ...close(2),
  ],
  admission: [
    ...open, "key 1", "fresh 1", "ending", "resumed 1", ...close(1),
    "the run ended before the request could be sent",
  ],
  abort: [
    ...open, "release 1/0", "catalog 1", "aborted", "catalog 1", "ending",
    "closing 1", "closed 1", "harness closed", ...release(1),
  ],
  failed: [...open, "ending", ...release(1)],
  pi: ["bind 1", "ending", "release 1/0", "spec 1"],
};

for (const [mode, expected] of Object.entries(cases)) {
  test("claim MCP " + mode, async (t) => {
    const { marks, end, state, costUsd, writes, wakes, patches } = await drive(t, mode);
    assert.deepEqual(marks, expected);
    if (mode === "steer") {
      const phases = writes.filter(([kind]) => kind === "agentrun.phase");
      assert.match(phases.at(-1)[1], /server-1 was handed/);
    }
    if (mode === "abort" || mode === "failed") {
      assert.equal(end, mode === "abort" ? "interrupted" : undefined);
      assert.deepEqual([state, costUsd, patches, wakes], ["running", null, [], []]);
      assert.ok(!writes.some(([kind]) => kind === KINDS.end));
      return;
    }
    assert.deepEqual([end, state, costUsd], ["ended", "ended", mode === "pi" ? 0.125 : 0]);
    assert.deepEqual(writes.at(-1), [KINDS.end, { state, costUsd }]);
    assert.deepEqual(wakes, [{ runId: "run-1", what: "answered" }]);
    assert.deepEqual(patches.map((p) => p.run), [{ state, summary: null, costUsd, costUpperBound: false }]);
    if (mode === "pi") {
      assert.deepEqual(writes.filter(([kind]) => kind === "submission"), [
        ["submission", "agentrun:input", "placed"], ["submission", "agentrun:input", "done"],
      ]);
    }
  });
}
