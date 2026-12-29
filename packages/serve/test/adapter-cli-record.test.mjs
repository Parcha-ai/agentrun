// A CLI harness through the adapter loop keeps the run's visible record the way the kernel reads every harness's: the
// loop writes the person's input, each call's start (after the gate allowed it, before the call runs) and its end, and
// what the model said, as journal entries the one reader reads (runner/journal-reader.ts). A call a crash or a fault
// left with a start and no end is ended interrupted when the session opens again. A call its gate refuses (a deny, or a
// person's deny of its ask once its turn resumes) is on the record too, as pi writes one: its start and its end refused in
// the gate's words, the words the model is handed. Here the CLI is a scripted stand-in
// that calls its tools through the host's gate, as every CLI adapter's tool bridge does.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until, within } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { callsOf, journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { runViewOverStore } = await import("../dist/store-view.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { CONTINUE_WORDS, deniedText } = await import("../dist/runner/loop-contract.js");
const { deniedText: setToDenyText, STOPPED_WHILE_WAITING } = await import("../dist/refusal-words.js");
/** A lease no stall of a loaded machine outlasts: no case here is about the lease. On a short one (600 ms) a stall of the
 *  box while the call ran let the claim lapse unrenewed, the runner took the run back, and the reopened session ended the
 *  cut call interrupted, never done. */
const STEADY = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };

/** A CLI stand-in: each turn says "Looking.", calls `tool` through the gate, then says what the tool answered. Like a
 *  CLI it keeps its own resume log (a record that its turn was sent): a session opened again after a fault finds the
 *  turn done, as a CLI that answered its cut-off call "interrupted" does, and sends nothing again. */
function standInCli(tool) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      return {
        get state() { return state; },
        // `state` stays as open found it (the contract's SessionState), as a CLI adapter's does: a turn in flight is
        // known by turnEnd(), never by reading state after send().
        async send() {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          // As the Claude Agent adapter does: idle from the moment its turn is sent.
          state = "idle";
          turn = (async () => {
            io.onEvent({ type: "text", delta: "Looking." });
            const call = { callId: "call-1", tool, args: { q: "x" } };
            const answer = io.gate ? await io.gate(call) : "allow";
            if (answer !== "allow") throw new Error("not allowed");
            io.onEvent({ type: "tool_start", callId: call.callId, name: tool, args: call.args });
            const host = spec.tools.find((each) => each.name === tool);
            const result = await host.call(call.args, { callId: call.callId, signal: io.signal });
            io.onEvent({ type: "tool_end", callId: call.callId, name: tool, isError: Boolean(result.isError), result: result.text });
            io.onEvent({ type: "text", delta: `It said ${result.text}.` });
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
}

test("a CLI run's record: the person's input, the call's start and end around it, and what the model said", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const ran = [];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async (args) => { ran.push(args); return { text: "found" }; } };
  const createLoop = createAdapterLoop(() => ({
    adapter: standInCli("lookup"),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 5_000);
  assert.deepEqual(ran, [{ q: "x" }]);
  const records = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  const calls = callsOf(records);
  assert.deepEqual(calls.map((call) => [call.callId, call.tool, call.status, call.replaySafe]), [["call-1", "lookup", "done", false]]);
  const messages = messagesOf(records);
  assert.deepEqual(messages.map((message) => [message.role, message.text]), [["person", "Find it."], ["model", "Looking."], ["model", "It said found."]]);
  assert.ok(messages[1].entry < calls[0].startEntry && calls[0].endEntry < messages[2].entry, "in the order they happened");
  assert.deepEqual(records.entries.filter((entry) => entry.kind === KINDS.turnEnd).map((entry) => entry.data.stop), [null], "a current ordinary turn carries an explicit non-stop");
});

test("a call a fault cut off after it ran ends interrupted when the session opens again, and never runs twice", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const ran = [];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async (args) => { ran.push(args); return { text: "found" }; } };
  let faults = 0;
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => { if (faults++ === 0) throw new Error("a fault after the call ran"); } };
  const createLoop = createAdapterLoop(() => ({
    adapter: standInCli("lookup"),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks,
    gate: () => "allow",
  }), { restartLimit: 3 });
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 10_000);
  assert.equal(row.state, "ended");
  assert.deepEqual(ran, [{ q: "x" }], "ran once");
  const records = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.deepEqual(callsOf(records).map((call) => [call.callId, call.status]), [["call-1", "interrupted"]]);
});

test("a call's end whose commit the store could not answer, and that landed, is the call's one end: never a second, interrupted, written beside it (Unanswered is outcome unknown)", async (t) => {
  const { Unanswered } = await import("../dist/store/index.js");
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const ran = [];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async (args) => { ran.push(args); return { text: "found" }; } };
  const inner = createAdapterLoop(() => ({
    adapter: standInCli("lookup"),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  // The store's commit of the call's end lands, and its answer is lost: the connection went silent after the COMMIT was sent.
  let lost = 0;
  const endsDone = (batches) => batches.some((batch) => batch.some((write) => write.type === "entry" && write.value.kind === KINDS.callEnd && write.value.data.status === "done"));
  const createLoop = (deps) =>
    inner({
      ...deps,
      journal: (claim) =>
        new Proxy(deps.journal(claim), {
          get(target, property) {
            const value = Reflect.get(target, property, target);
            if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
            return async (batches, receive, ...rest) => {
              if (endsDone(batches) && lost++ === 0) {
                // The write lands but `receive` (the callback a returned commit calls for each batch) is never called: a
                // real unanswered commit throws before it runs, so the loop gets no success signal.
                await value.call(target, batches, () => {}, ...rest);
                throw new Unanswered("its commit", 10_000);
              }
              return value.call(target, batches, receive, ...rest);
            };
          },
        }),
    });
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 10_000);
  assert.equal(lost, 1, "the end's answer was lost once");
  const records = await recordAt(opened.server, row);
  const ends = records.entries.filter((entry) => entry.kind === KINDS.callEnd && entry.data.callId === "call-1");
  assert.deepEqual(ends.map((entry) => entry.data.status), ["done"], "the call has the one end that landed");
  assert.deepEqual(ran, [{ q: "x" }], "ran once");
});

/** A CLI stand-in whose tool bridge hands the model a refused call's words as its error result, as every CLI adapter's
 *  bridge does (run-adapters' toolBridge): its turn calls `tool` as call-1 through the gate; a deny is the call's result,
 *  never run; a park holds the call until the session closes. Its resume log keeps that the turn was sent: a session opened
 *  again finds it open and recovers it, issuing call-1 again under its id, as a CLI resumes the turn its call parked. */
function refusingCli(tool, said) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "open_turn" : "new";
      let turn;
      const closing = new AbortController();
      const run = () => (async () => {
        const call = { callId: "call-1", tool, args: { q: "x" } };
        const answer = io.gate ? await io.gate(call) : "allow";
        if (answer !== "allow" && !("deny" in answer)) {
          await new Promise((resolve) => closing.signal.addEventListener("abort", resolve, { once: true }));
          return { status: "aborted" };
        }
        const result = answer === "allow" ? await spec.tools.find((each) => each.name === tool).call(call.args, { callId: call.callId, signal: io.signal }) : { text: answer.deny, isError: true };
        said.push(result);
        io.onEvent({ type: "text", delta: `It said ${result.text}` });
        io.onEvent({ type: "turn_end", status: "completed" });
        return { status: "completed" };
      })();
      return {
        get state() { return state; },
        async send() {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "idle";
          turn = run();
        },
        async recover() {
          state = "idle";
          turn = run();
        },
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() { closing.abort(); },
      };
    },
  };
}

/** The run's record as a reader reads it with the run at `row`. */
const recordAt = (server, row) => journalRecords(server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);

/** A CLI run of `refusingCli` on `tool`, its spec's gate `gate`: its row once it rests at `state`, its record and what the
 *  model was handed. `meanwhile(server, row)`: what the test does once the run parks at `row` (answers its ask), before it
 *  rests again. */
async function refusedRun(t, { gate, state = "ended", meanwhile }) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const ran = [];
  const said = [];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async (args) => { ran.push(args); return { text: "found" }; } };
  const createLoop = createAdapterLoop(() => ({
    adapter: refusingCli("lookup", said),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate,
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const rested = (want) => until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === want && now.runner === null && now;
  }, `the run ${want} and released`, 10_000);
  if (meanwhile) await meanwhile(opened.server, await rested("parked"));
  const records = await recordAt(opened.server, await rested(state));
  return { ran, said, records };
}

/** The refused call's start and end as the record holds them: its call, its status and its output, in one commit's order. */
function refusedCall(records) {
  const ends = records.entries.filter((entry) => entry.kind === KINDS.callEnd);
  return { calls: callsOf(records).map((call) => [call.callId, call.tool, call.status]), outputs: ends.map((entry) => entry.data.output) };
}

for (const [how, decision, words] of [
  ["a deny set on its tool", "deny", setToDenyText("lookup")],
  ["a deny in the gate's own words (no one can approve its ask)", { deny: "Permission denied: lookup needs the owner's approval, and no one can give it." }, "Permission denied: lookup needs the owner's approval, and no one can give it."],
]) {
  test(`a CLI call its gate refuses, by ${how}, is on the record: its start and its end refused in the gate's words, which the model is handed, and it never runs (#2137)`, async (t) => {
    const { ran, said, records } = await refusedRun(t, { gate: () => decision });
    assert.deepEqual(ran, [], "never run");
    assert.deepEqual(said, [{ text: words, isError: true }], "the model is handed the refusal");
    assert.deepEqual(refusedCall(records), { calls: [["call-1", "lookup", "refused"]], outputs: [words] });
  });
}

test("a CLI call parked on its ask and denied with a note is on the record when its turn resumes: refused in the deny's words, never run (#2137)", async (t) => {
  const { ran, said, records } = await refusedRun(t, {
    gate: () => "ask",
    meanwhile: (server) => sendCommand(server, "run-1", { kind: "deny", body: { approval: "call-1", note: "not today" } }),
  });
  const words = deniedText("lookup", "not today");
  assert.deepEqual(ran, [], "never run");
  assert.deepEqual(said, [{ text: words, isError: true }], "the model is handed the deny");
  assert.deepEqual(refusedCall(records), { calls: [["call-1", "lookup", "refused"]], outputs: [words] });
});

/** The call starts on the record, in order: each one's call id and whether it was written parked. */
const startsOf = (records) => records.entries.filter((entry) => entry.kind === KINDS.callStart).map((entry) => [entry.data.callId, entry.data.parked === true]);

test("a CLI call parked on its ask is on the record while it waits, its start marked parked; the allow runs it once under that one start (#2371)", async (t) => {
  let waiting;
  const { ran, said, records } = await refusedRun(t, {
    gate: () => "ask",
    meanwhile: async (server, row) => {
      waiting = await recordAt(server, row);
      await sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-1" } });
    },
  });
  assert.deepEqual(callsOf(waiting).map((call) => [call.callId, call.tool, call.status]), [["call-1", "lookup", "pending"]], "the parked call shows while it waits");
  assert.deepEqual(startsOf(waiting), [["call-1", true]], "its start, marked parked");
  assert.ok(callsOf(waiting)[0]?.startEntry < Number(waiting.entries.find((entry) => entry.kind === KINDS.ask).id), "the call's start reads before its ask");
  assert.deepEqual(ran, [{ q: "x" }], "run once, once allowed");
  assert.deepEqual(said.map((result) => result.text), ["found"], "the model is handed its result");
  assert.deepEqual(callsOf(records).map((call) => [call.callId, call.tool, call.status]), [["call-1", "lookup", "done"]]);
  assert.deepEqual(startsOf(records), [["call-1", true]], "one start for the call: the one written while it waited");
});

test("a message sent to a run parked on an ask, its harness taking none mid-turn, wakes it once at most: it stays parked and is the next turn after the allow", async (t) => {
  let allowed = false;
  const { said, records } = await refusedRun(t, {
    gate: () => (allowed ? "allow" : "ask"),
    meanwhile: async (server, row) => {
      const told = await sendCommand(server, "run-1", { kind: "steer", body: { text: "one more thing", message_id: "m1" } });
      const marked = async () => (await server.commands("run-1", 0)).find(({ id }) => id === told.id);
      await until(async () => (await marked()).body.wakes === false, "the message marked to wait", 10_000);
      await sleep(STEADY.pollMs * 20);
      const waiting = await server.runs.get("run-1");
      assert.deepEqual([waiting.state, waiting.epoch, (await marked()).takenAt], ["parked", row.epoch + 2, null], "claimed once for the message, then left parked");
      allowed = true;
      await sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-1" } });
    },
  });
  assert.equal(said.length, 2, `the allowed call's turn, then the message's own: ${JSON.stringify(said)}`);
  assert.match(JSON.stringify(records.entries), /one more thing/, "the message is on the record");
});

test("a CLI call parked on its ask that a stop withdraws reads not run on the record and never runs (#2371)", async (t) => {
  const { ran, said, records } = await refusedRun(t, { gate: () => "ask", state: "stopped", meanwhile: (server) => sendCommand(server, "run-1", { kind: "stop" }) });
  assert.deepEqual([ran, said], [[], []], "never run, nothing handed to the model");
  assert.deepEqual(refusedCall(records), { calls: [["call-1", "lookup", "refused"]], outputs: [STOPPED_WHILE_WAITING] });
});

test("a pi-style run (the adapter keeps its own record) gets no call or message entries from the loop", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "safe", call: async () => ({ text: "found" }) };
  const createLoop = createAdapterLoop(() => ({
    adapter: standInCli("lookup"),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find it.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    hooks: quiet,
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 5_000);
  const records = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.deepEqual(callsOf(records), []);
  assert.deepEqual(messagesOf(records), []);
});

/** A CLI stand-in whose one answer asks for two calls at once (both started before either ends, as Codex and Claude Code
 *  run parallel calls), then answers once both are back. */
function twoCallCli(tool, closes = { count: 0 }) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(spec, io) {
      let state = "new";
      let turn;
      return {
        get state() { return state; },
        async send() {
          state = "idle";
          turn = (async () => {
            io.onEvent({ type: "text", delta: "Looking twice." });
            const calls = [{ callId: "call-1", tool, args: { q: "a" } }, { callId: "call-2", tool, args: { q: "b" } }];
            for (const call of calls) {
              if ((io.gate ? await io.gate(call) : "allow") !== "allow") throw new Error("not allowed");
              io.onEvent({ type: "tool_start", callId: call.callId, name: tool, args: call.args });
            }
            const host = spec.tools.find((each) => each.name === tool);
            const results = await Promise.all(calls.map((call) => host.call(call.args, { callId: call.callId, signal: io.signal })));
            calls.forEach((call, index) => io.onEvent({ type: "tool_end", callId: call.callId, name: tool, isError: false, result: results[index].text }));
            io.onEvent({ type: "text", delta: "Both found." });
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {
          closes.count += 1;
          await closes.atClose?.();
        },
      };
    },
  };
}

// Ported from harness-multi-tool.test.mjs (deleted at the cutover, its read-back the run's own database): on a harness
// other than pi, two tool calls in one answer, then the closing answer. The run completes; each call is recorded once,
// done, never interrupted; and the timeline shows each call once, above its own result.
test("a CLI run whose one answer asks for two calls at once: the run completes, each call is recorded and shown once, done, above its result", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const ran = [];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async (args) => { ran.push(args.q); return { text: `found ${args.q}` }; } };
  // The run's row as the CLI session's close reads it: the claim still held then, never the run ended and let go first.
  const atClose = [];
  const closes = { count: 0, atClose: async () => void atClose.push(await opened.server.runs.get("run-1")) };
  const createLoop = createAdapterLoop(() => ({
    adapter: twoCallCli("lookup", closes),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find both.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === "ended" && now.runner === null && now;
  }, "the run ended and released", 5_000);
  assert.deepEqual(ran.sort(), ["a", "b"], "each call ran once");
  const records = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.deepEqual(callsOf(records).map((call) => [call.callId, call.status]), [["call-1", "done"], ["call-2", "done"]], "each call recorded once, done");
  const rows = await runTimeline(opened.server, "run-1", BACKGROUND_CONTEXT, { settled: true });
  const shown = (kind) => rows.filter((r) => r.kind === kind);
  const callRows = shown("tool_use");
  assert.deepEqual(callRows.map((r) => r.tool_use_id).sort(), ["call-1", "call-2"], `each call shown once: ${JSON.stringify(rows.map((r) => [r.kind, r.id, r.tool_use_id]))}`);
  const resultRows = shown("tool_result");
  assert.deepEqual(resultRows.map((r) => r.tool_use_id).sort(), ["call-1", "call-2"], "each result shown once");
  for (const call of callRows) {
    const result = resultRows.find((r) => r.tool_use_id === call.tool_use_id);
    assert.ok(rows.indexOf(call) < rows.indexOf(result), `call ${call.tool_use_id} above its result`);
    assert.notEqual(result.tool_status, "interrupted", `call ${call.tool_use_id} not interrupted`);
  }
  assert.deepEqual(messagesOf(records).map((message) => [message.role, message.text]), [["person", "Find both."], ["model", "Looking twice."], ["model", "Both found."]]);
  // Ported from harness-close.test.mjs: the harness's session is closed once, before its run is let go, so none of the
  // CLI's own processes outlives the claim. The end lets the claim go in its own commit (an ending patch clears the
  // runner), and a message sent the moment the run reads ended reopens it for a new session on the same thread: the old
  // one is closed by then, never still closing beside it.
  assert.equal(closes.count, 1, "the CLI session closed once at the run's release");
  assert.deepEqual(atClose.map((at) => [at.state, at.runner]), [["running", "runner-a"]], "the CLI session closed while its run still held the claim");
});

// A person's stop that reaches the runner while the CLI's session closes, before the run's end: the claim is still held
// then, so the stop is the end's, as one during any earlier await of the end path. The run ends stopped, never completed
// with the stop left over and refused.
test("a stop that comes while a CLI run's session closes, before its end, is that end's: the run ends stopped", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async (args) => ({ text: `found ${args.q}` }) };
  let delivered;
  const stopDelivered = new Promise((resolve) => (delivered = resolve));
  // The close is held until the runner hands the loop the stop (or CLOSE_MS cuts it, as it would a close that hangs).
  const closes = {
    count: 0,
    atClose: async () => {
      await sendCommand(opened.server, "run-1", { kind: "stop" });
      await Promise.race([stopDelivered, new Promise((resolve) => setTimeout(resolve, 1_500))]);
    },
  };
  const make = createAdapterLoop(() => ({
    adapter: twoCallCli("lookup", closes),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find both.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const createLoop = (...args) => {
    const loop = make(...args);
    const stop = loop.stop;
    loop.stop = (reason) => {
      const stopping = stop(reason);
      delivered();
      return stopping;
    };
    return loop;
  };
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state !== "running" && now.state !== "queued" && now.runner === null && now;
  }, "the run ended and released", 5_000);
  assert.equal(closes.count, 1, "the CLI session closed once");
  assert.equal(row.state, "stopped", `the stop that came during the close is the end's: ${JSON.stringify({ state: row.state, summary: row.summary })}`);
});

/** A CLI stand-in a person's stop finds speaking: its first turn says "First." up to a message boundary, then "Then this",
 *  and waits. interrupt() ends that turn interrupted. Any later turn answers and ends. `log.speaking` resolves once the
 *  words are said, `log.closed` once a session closed, and `log.sent` keeps each text the session was sent. */
function speakingCli(log) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      const cut = Promise.withResolvers();
      return {
        get state() { return state; },
        async send(text) {
          log.sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "idle";
          const first = log.sent.length === 1;
          turn = (async () => {
            // As a CLI answers: after its model's request, never inside send().
            if (!first) await sleep(20);
            io.onEvent({ type: "text", delta: first ? "First." : `Went on: ${text}` });
            if (first) {
              io.onEvent({ type: "text_end" });
              io.onEvent({ type: "text", delta: "Then this" });
              log.speaking.resolve();
              await cut.promise;
            }
            const status = first ? "interrupted" : "completed";
            io.onEvent({ type: "turn_end", status });
            return { status };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() { cut.resolve(); },
        async close() { log.closed.resolve(); },
      };
    },
  };
}

/** A run stopped while speakingCli speaks: its record once it ended, and `go(text)`, a message to the stopped run and its
 *  record then. `held`: the model's message whose write the store holds until the stop reached the loop, the end closed
 *  the session, and the runner then renewed its claim twice more: an end that waits for nothing is asked for by then. */
async function stoppedSpeaking(t, held) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const log = { sent: [], speaking: Promise.withResolvers(), closed: Promise.withResolvers() };
  const stopReached = Promise.withResolvers();
  const holding = Promise.withResolvers();
  const letGo = Promise.withResolvers();
  const make = createAdapterLoop(() => ({
    adapter: speakingCli(log),
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Tell me.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const holds = (batches) => held !== undefined && batches.flat().some((write) => write.type === "entry" && write.value.kind === KINDS.message && write.value.data?.text === held);
  const createLoop = (deps) => {
    const loop = make({ ...deps, journal: (claim) => new Proxy(deps.journal(claim), {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
        return async (batches, ...rest) => {
          if (holds(batches)) {
            holding.resolve();
            await letGo.promise;
          }
          return value.call(target, batches, ...rest);
        };
      },
    }) });
    const { stop } = loop;
    loop.stop = (reason) => {
      const stopping = stop(reason);
      stopReached.resolve();
      return stopping;
    };
    return loop;
  };
  const record = recorder();
  const runner = startRunner({ store: observed(opened.runners[0], record), createLoop, name: "runner-a", ...STEADY, renewEveryMs: 100 });
  t.after(async () => {
    letGo.resolve();
    try { await runner.close(); } finally { await release(opened); }
  });
  const rested = async (state, after = 0) => {
    const row = await until(async () => {
      const now = await opened.server.runs.get("run-1");
      return now.state === state && now.runner === null && (now.endedAt ?? 0) > after && now;
    }, `the run ${state} and released`, 10_000);
    return { row, entries: (await recordAt(opened.server, row)).entries };
  };
  await within(log.speaking.promise, "the model speaks", 10_000);
  if (held === "First.") await within(holding.promise, "the earlier write held", 10_000);
  await sendCommand(opened.server, "run-1", { kind: "stop" });
  await within(Promise.all([stopReached.promise, log.closed.promise]), "the stop reached the loop and the run's end closed the session", 10_000);
  if (held !== undefined) {
    await within(holding.promise, "the write held", 10_000);
    const renews = () => record.calls.filter(({ op }) => op === "renew").length;
    const before = renews();
    await until(() => renews() >= before + 2, "the runner renewed its claim twice", 10_000);
  }
  letGo.resolve();
  const stopped = await rested("stopped");
  return {
    ...stopped,
    log,
    go: async (text) => {
      await opened.server.runs.reopen("run-1", { kind: "steer", body: { text } });
      await opened.server.flush?.();
      return rested("ended", stopped.row.endedAt ?? 0);
    },
  };
}

/** The record in order, as [role, text] for a message and its kind for a run's end. */
const saidAndEnds = (entries) => entries.flatMap((entry) => (entry.kind === KINDS.message || entry.kind === KINDS.input ? messagesOf({ entries: [entry] }).map(({ role, text }) => [role, text]) : entry.kind === KINDS.end ? [[entry.kind, entry.data.state]] : []));
const STOPPED_RECORD = [["person", "Tell me."], ["model", "First."], ["model", "Then this"], [KINDS.end, "stopped"]];

for (const [when, held] of [["the store is quick", undefined], ["an earlier write of the record is slow", "First."], ["their own write is slow", "Then this"]]) {
  test(`a run stopped while its model speaks keeps the words said so far, once and above its end: ${when}`, async (t) => {
    const { entries } = await stoppedSpeaking(t, held);
    assert.deepEqual(saidAndEnds(entries), STOPPED_RECORD);
  });
}

test("a message to a run stopped while its model spoke is a turn after the words said, which stay there once", async (t) => {
  const { go, log } = await stoppedSpeaking(t, "First.");
  const { entries } = await go("go on");
  assert.deepEqual(log.sent, ["Tell me.", "go on"], "the message is the session's next turn");
  assert.deepEqual(saidAndEnds(entries), [...STOPPED_RECORD, ["person", "go on"], ["model", "Went on: go on"], [KINDS.end, "ended"]]);
});

// The output contract's retry on a CLI harness: the loop writes it on the run's record, then sends it. A runner lost between
// the two (here, killed while the retry's first send hangs) leaves the retry written and never answered; the claim that
// opens the session again sends it then, once, and the run ends on the corrected answer, never on the one that missed.
test("an output retry written on the record but never sent is sent by the next claim, once, and the run ends on its answer", async (t) => {
  const opened = await stores({ runners: 2 });
  await queue(opened.server, "run-1");
  const sent = [];
  let lost = 0;
  const adapter = {
    id: "stand-in-cli",
    capabilities: () => ({}),
    check: () => [],
    async open(_spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          if (text.startsWith("Your final JSON") && lost++ === 0) return new Promise(() => {});
          sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "idle";
          turn = (async () => {
            io.onEvent({ type: "text", delta: text.startsWith("Your final JSON") ? 'Fixed.\n\n```json\n{"ok": true}\n```' : "Hello in prose." });
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  const createLoop = createAdapterLoop(() => ({
    adapter,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
    outputSchema: { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } },
  }));
  // One claim each: a lease no stall of a loaded machine outlasts, so the first runner never loses its claim before the
  // test kills it (a stall past a short lease retook it, and the retry was never written); the test moves the store's
  // clock past it instead.
  const first = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  const journalOf = async (row) => journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return lost === 1 && messagesOf(await journalOf(now)).length === 3;
  }, "the retry on the record, its send never done", 10_000);
  first.kill();
  // The killed claim's lease runs out for the next runner at once.
  opened.clock.skewMs += STEADY.leaseMs * 2;
  const next = startRunner({ store: observed(opened.runners[1], recorder()), createLoop, name: "runner-b", ...STEADY });
  // Its three stores' connections go when the case ends, never held to the file's end beside the other files' on Postgres.
  t.after(async () => {
    await next.close();
    await release(opened);
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 10_000);
  assert.equal(row.state, "ended", JSON.stringify(row));
  const retry ="Your final JSON did not match the output schema: the answer has no fenced json block. If the task is not finished, finish it with your tools first. Then end with the corrected json block, reporting only what this run's tool results show.";
  assert.deepEqual(sent, ["Say hello.", retry], "the retry reached the session once, after the claim that lost it");
  assert.deepEqual(messagesOf(await journalOf(row)).map((message) => [message.role, message.text]), [
    ["person", "Say hello."],
    ["model", "Hello in prose."],
    ["person", retry],
    ["model", 'Fixed.\n\n```json\n{"ok": true}\n```'],
  ], "written once, answered once");
});

for (const attempt of [0, 1, 2]) {
  const kind = attempt ? `output continuation ${attempt}` : "silent-turn nudge";
  test(`a claim recovers an unsent ${kind} once with the original id`, (t) => lostContinuation(t, attempt));
}

async function lostContinuation(t, attempt) {
  const { OUTPUT_CONTINUE_WORDS } = await import("../dist/runner/output-continuation.js");
  const words = attempt ? OUTPUT_CONTINUE_WORDS : CONTINUE_WORDS;
  const count = attempt || 1;
  const ids = [];
  const opened = await stores({ runners: 2 });
  await queue(opened.server, "run-1");
  const sent = [];
  let lost = 0;
  const adapter = {
    id: "stand-in-cli",
    capabilities: () => ({}),
    check: () => [],
    async open(_spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      return {
        get state() { return state; },
        async send(text, options) {
          if (sent.length === count && lost === 0) {
            lost++;
            return new Promise(() => {});
          }
          if (options?.id) ids.push(options.id);
          sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "idle";
          turn = (async () => {
            if (sent.length > count) io.onEvent({ type: "text", delta: "Went on." });
            io.onEvent({ type: "turn_end", status: "completed", ...(attempt && sent.length <= count ? { stopReason: "length" } : {}) });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  const createLoop = createAdapterLoop(() => ({
    adapter,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  // One claim each: a lease no stall of a loaded machine outlasts, so the first runner never loses its claim before the
  // test kills it (a stall past a short lease retook it, and the retry was never written); the test moves the store's
  // clock past it instead.
  const first = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  const journalOf = async (row) => journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return lost === 1 && messagesOf(await journalOf(now)).length === count + 1;
  }, "the continue on the record, its send never done", 10_000);
  first.kill();
  // The killed claim's lease runs out for the next runner at once.
  opened.clock.skewMs += STEADY.leaseMs * 2;
  const next = startRunner({ store: observed(opened.runners[1], recorder()), createLoop, name: "runner-b", ...STEADY });
  // Its three stores' connections go when the case ends, never held to the file's end beside the other files' on Postgres.
  t.after(async () => {
    await next.close();
    await release(opened);
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 10_000);
  assert.equal(row.state, "ended", JSON.stringify(row));
  if (attempt) assert.deepEqual(ids, Array.from({ length: count }, (_, i) => `agentrun:output-continue:${i + 1}`));
  assert.deepEqual(sent, ["Say hello.", ...Array(count).fill(words)], "the continue reached the session once, after the claim that lost it");
  assert.deepEqual(messagesOf(await journalOf(row)).map((message) => [message.role, message.text]), [
    ["person", "Say hello."],
    ...Array(count).fill(["person", words]),
    ["model", "Went on."],
  ], "written once, answered once");
}

test("a CLI turn its output limit cut with no text (turn_end stopReason length) is no natural stop and no answer: the run fails at that limit after two continuations", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const sent = [];
  const adapter = {
    id: "stand-in-cli",
    capabilities: () => ({}),
    check: () => [],
    async open(_spec, io) {
      let state = "new";
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          sent.push(text);
          state = "idle";
          // The model spent its output on reasoning and was cut at its limit: no text, the turn's end says so.
          turn = (async () => {
            io.onEvent({ type: "turn_end", status: "completed", stopReason: "length", outputTokens: 1024 });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  const createLoop = createAdapterLoop(() => ({
    adapter,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    await runner.close();
    await release(opened);
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 10_000);
  assert.equal(sent.length, 3, "two continuations and no empty-turn retry");
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal(row.summary, "the model stopped at its output limit (1024 tokens) before finishing its answer", JSON.stringify(row));
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.equal(entries.findLast((entry) => entry.kind === KINDS.turnEnd)?.data?.cut, "length", "the turn's end keeps the cut");
  const { view } = await runViewOverStore(opened.server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  // As a reader sees it: failed at the model's own output limit, never completed with nothing to serve.
  assert.deepEqual({ status: view.status, final_answer: view.result?.final_answer ?? null, code: view.error?.code, reason: view.error?.details?.reason, stopped_for: view.stopped_for }, { status: "failed", final_answer: null, code: "run_failed", reason: "output_limit", stopped_for: null }, JSON.stringify(view.error));
});

test("a CLI turn its cap's output limit cut with no text (turn_end capCut) fails at the cap, never blamed on the model's own limit", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const sent = [];
  const adapter = {
    id: "stand-in-cli",
    capabilities: () => ({}),
    check: () => [],
    async open(_spec, io) {
      let state = "new";
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          sent.push(text);
          state = "idle";
          // The run's cap left the model too little output: it spent it on reasoning and was cut there, with no text.
          turn = (async () => {
            io.onEvent({ type: "turn_end", status: "completed", stopReason: "length", outputTokens: 1024, capCut: { capUsd: 0.5, raiseToUsd: 0.75 } });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  const createLoop = createAdapterLoop(() => ({
    adapter,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    await runner.close();
    await release(opened);
  });
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run ended and released", 10_000);
  assert.deepEqual(sent, ["Say hello."], "never asked to go on");
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.equal(row.summary, "the run's $0.50 cap stopped the model at 1024 tokens before it finished its answer: raise the cap to at least $0.75 to let it finish", JSON.stringify(row));
  const { entries } = await journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  assert.deepEqual(entries.findLast((entry) => entry.kind === KINDS.turnEnd)?.data?.capCut, { capUsd: 0.5, raiseToUsd: 0.75 }, "the turn's end keeps the cap's cut");
  const { view } = await runViewOverStore(opened.server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  // As a reader sees it: failed at the cap (cap_cut), which a larger cap lets finish, never the model's own limit.
  assert.deepEqual({ status: view.status, final_answer: view.result?.final_answer ?? null, code: view.error?.code, reason: view.error?.details?.reason, stopped_for: view.stopped_for }, { status: "failed", final_answer: null, code: "run_failed", reason: "cap_cut", stopped_for: null }, JSON.stringify(view.error));
});

test("a continue whose turn ended with no answer, its runner lost before the run's end, is never sent again: the next claim fails the run with no answer", async (t) => {
  const opened = await stores({ runners: 2 });
  await queue(opened.server, "run-1");
  const sent = [];
  const adapter = {
    id: "stand-in-cli",
    capabilities: () => ({}),
    check: () => [],
    async open(_spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "idle" : "new";
      let turn;
      return {
        get state() { return state; },
        async send(text) {
          sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "idle";
          // Every turn ends with no answer.
          turn = (async () => {
            io.onEvent({ type: "turn_end", status: "completed" });
            return { status: "completed" };
          })();
        },
        async recover() {},
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  const createLoop = createAdapterLoop(() => ({
    adapter,
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    input: "Say hello.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const journalOf = async (row) => journalRecords(opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state }), BACKGROUND_CONTEXT);
  // The first runner dies once the continue's turn end is stored: every write after it (the run's end) fails.
  const died = recorder();
  const base = opened.runners[0];
  const journalHook = (claim) => {
      const journal = base.journal(claim);
      return new Proxy(journal, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (property !== "commit") return typeof value === "function" ? value.bind(target) : value;
          return async (...args) => {
            const result = await value.apply(target, args);
            const row = await opened.server.runs.get("run-1");
            const { entries } = await journalOf(row);
            const at = entries.findLastIndex((entry) => entry.kind === KINDS.input && entry.data?.origin?.reason === "continue");
            if (at >= 0 && entries.slice(at + 1).some((entry) => entry.kind === KINDS.turnEnd)) died.dead = true;
            return result;
          };
        },
      });
  };
  const dying = new Proxy(base, { get: (target, property) => (property === "journal" ? journalHook : typeof target[property] === "function" ? target[property].bind(target) : target[property]) });
  const first = startRunner({ store: observed(dying, died), createLoop, name: "runner-a", ...STEADY });
  await until(async () => died.dead === true, "the continue's turn ended on the record", 10_000);
  first.kill();
  const lost = await opened.server.runs.get("run-1");
  assert.equal(lost.state, "running", `the first runner died before the run's end: ${JSON.stringify(lost)}`);
  opened.clock.skewMs += STEADY.leaseMs * 2;
  // A poll can return the old holder's row after the next runner has already finished.
  // Wait for the release of the claim runner-b took, then read the durable result once.
  const takeover = recorder();
  const released = Promise.withResolvers();
  const onEvent = (event) => {
    const [claim] = takeover.claims;
    if (event.type === "released" && claim?.runId === "run-1" && event.runId === claim.runId && event.epoch === claim.epoch) {
      released.resolve();
    }
  };
  const next = startRunner({ store: observed(opened.runners[1], takeover), createLoop, name: "runner-b", onEvent, ...STEADY });
  t.after(async () => {
    await next.close();
    await release(opened);
  });
  await within(released.promise, "runner-b released its claim on run-1", 10_000);
  const row = await opened.server.runs.get("run-1");
  assert.deepEqual([...died.claims, ...takeover.claims].map((claim) => claim.runner), ["runner-a", "runner-b"]);
  assert.equal(row.runner, null);
  assert.equal(row.state, "failed", JSON.stringify(row));
  assert.deepEqual(sent, ["Say hello.", CONTINUE_WORDS], "the continue reached the session once: the next claim never sent it again");
  const end = (await journalOf(row)).entries.findLast((entry) => entry.kind === KINDS.end);
  assert.equal(end?.data?.cause, "no_answer", JSON.stringify(end));
});

/** A CLI stand-in whose first turn's call is still running when a person stops the run: the call never answers, so its
 *  end never lands before the run's (Codex's code-mode write the stop cut mid-flight), and the turn ends interrupted. Its
 *  resume log keeps that the turn was sent: a session opened again finds it open. `log` counts what the loop did with
 *  that turn (recovered or settled) and each text the session was sent. */
function stoppedMidCallCli(tool, log) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(spec, io) {
      let state = (await io.writer.read()).some((record) => record.kind === "stand-in.sent") ? "open_turn" : "new";
      let turn;
      const cut = new AbortController();
      const answered = (text) => {
        io.onEvent({ type: "text", delta: text });
        io.onEvent({ type: "turn_end", status: "completed" });
        return { status: "completed" };
      };
      return {
        get state() { return state; },
        async send(text) {
          log.sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "idle";
          if (log.sent.length > 1) {
            // As a CLI answers: after its model's request, never inside send().
            turn = new Promise((resolve) => setTimeout(resolve, 20)).then(() => answered(`Went on: ${text}`));
            return;
          }
          turn = (async () => {
            const call = { callId: "call-1", tool, args: { path: "s1.txt" } };
            if (io.gate && (await io.gate(call)) !== "allow") throw new Error("not allowed");
            io.onEvent({ type: "tool_start", callId: call.callId, name: tool, args: call.args });
            void spec.tools.find((each) => each.name === tool).call(call.args, { callId: call.callId, signal: io.signal });
            await new Promise((resolve) => cut.signal.addEventListener("abort", resolve, { once: true }));
            return { status: "interrupted" };
          })();
        },
        async recover() {
          log.recovered += 1;
          state = "idle";
          turn = Promise.resolve(answered("Carried on with the cut turn."));
        },
        async settleOpenTurn() {
          log.settled += 1;
          state = "idle";
        },
        turnEnd: () => turn,
        async interrupt() { cut.abort(); },
        async close() { cut.abort(); },
      };
    },
  };
}

test("a follow-up to a CLI run stopped while its call ran is the reopened run's turn: the run's end ends the cut call, and the cut turn is settled, never carried on", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const log = { sent: [], recovered: 0, settled: 0 };
  let calledNow;
  const called = new Promise((resolve) => (calledNow = resolve));
  // A write the stop cuts while it runs: it never answers, so nothing of this claim ends it.
  const write = { name: "write", description: "Write a file.", inputSchema: { type: "object" }, replay: "never", call: () => { calledNow(); return new Promise(() => {}); } };
  const createLoop = createAdapterLoop(() => ({
    adapter: stoppedMidCallCli("write", log),
    session: { key: "root", label: "root", system: [], tools: [write], context: "fresh" },
    input: "Write s1.txt.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: quiet,
    gate: () => "allow",
  }));
  const first = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try {
      await first.close();
    } finally { await release(opened); }
  });
  const rested = (want, after) => until(async () => {
    const now = await opened.server.runs.get("run-1");
    return now.state === want && now.runner === null && (after === undefined || (now.endedAt ?? 0) > after) && now;
  }, `the run ${want} and released`, 10_000);
  await called;
  await sendCommand(opened.server, "run-1", { kind: "stop" });
  const stopped = await rested("stopped");
  const cutRecord = await recordAt(opened.server, stopped);
  const cutEnds = cutRecord.entries.filter((entry) => entry.kind === KINDS.callEnd);
  assert.deepEqual(cutEnds.map((entry) => [entry.data.callId, entry.data.status, entry.data.withRun]), [["call-1", "interrupted", true]], "the run's end ended the cut call interrupted");
  assert.ok(cutRecord.entries.indexOf(cutEnds[0]) < cutRecord.entries.findLastIndex((entry) => entry.kind === KINDS.end), "before the run's end, nothing of the stopped turn after it");

  await opened.server.runs.reopen("run-1", { kind: "steer", body: { text: "go on" } });
  await opened.server.flush?.();
  const row = await rested("ended", stopped.endedAt ?? 0);
  assert.deepEqual({ recovered: log.recovered, settled: log.settled }, { recovered: 0, settled: 1 }, "the turn the stop cut is settled, never carried on");
  assert.deepEqual(log.sent, ["Write s1.txt.", "go on"], "the follow-up is the session's next turn");
  const records = await recordAt(opened.server, row);
  assert.ok(records.entries.filter((entry) => entry.kind === KINDS.turnEnd).every((entry) => "stop" in entry.data && entry.data.stop === null), "every turn the run ended carries an explicit non-stop");
  assert.deepEqual(messagesOf(records).map((message) => [message.role, message.text]), [
    ["person", "Write s1.txt."],
    ["person", "go on"],
    ["model", "Went on: go on"],
  ], "the follow-up's turn answers it, with nothing of the cut turn before it");
  assert.deepEqual(callsOf(records).map((call) => [call.callId, call.status]), [["call-1", "interrupted"]], "the cut call ends interrupted, once");
});
