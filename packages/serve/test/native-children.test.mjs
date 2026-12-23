// A CLI harness that runs sub-agents of its own, through the adapter loop: a made-up one, plugged in by its adapter
// alone, which says each child (ChildEvent) and names the child on its text, its calls and its gate (InConversation). The
// run keeps each child on a conversation of its own, asks the same permission check about its calls and names it in an
// approval, never reads its words as the run's, and after a lost process or a restart says which children were cut off
// and runs nothing of theirs twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { callsOf, journalRecords } = await import("../dist/runner/journal-reader.js");
const { agentEntriesOf } = await import("../dist/runner/loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { asksOf } = await import("../dist/run-view.js");
const { STOPPED_WHILE_WAITING } = await import("../dist/refusal-words.js");

const STEADY = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const CHILDREN = ["child-a", "child-b", "child-c"];

/** A harness whose one turn starts three children at once, each making one call, and answers once all are done. Its own
 *  log keeps which calls it was handed a result for; a session opened again issues the others again under their ids.
 *  `late`: the child whose first call comes after the others'. `searches`: each searches the web itself first. */
function toolWithChildren(seen, late, searches) {
  return {
    id: "made-up",
    check: () => [],
    async open(spec, io) {
      const log = await io.writer.read();
      const done = new Set(log.filter((record) => record.kind === "made-up.result").map((record) => record.data));
      let state = log.some((record) => record.kind === "made-up.sent") ? "open_turn" : "new";
      let [turn, again] = [undefined, false];
      const closing = new AbortController();
      const child = async (conversation) => {
        const callId = `call-${conversation}`;
        if (done.has(callId)) return;
        io.onEvent({ type: "child", id: conversation, callId: "spawn", title: `Task of ${conversation}`, model: "m-1", state: "running" });
        io.onEvent({ type: "text", delta: `${conversation} looks.`, conversation });
        if (conversation === late && !again) await new Promise((resolve) => setTimeout(resolve, 300));
        if (closing.signal.aborted) return;
        if (searches) {
          await io.ownCalls.opened(`search-${conversation}`, "web_search", { query: conversation }, conversation);
          await io.ownCalls.ended(`search-${conversation}`, "searched", false);
        }
        const answer = await io.gate({ callId, tool: "lookup", args: { q: conversation }, conversation });
        if (answer !== "allow" && !("deny" in answer)) return new Promise((resolve) => closing.signal.addEventListener("abort", resolve, { once: true }));
        const result = answer === "allow" ? await spec.tools[0].call({ q: conversation }, { callId, signal: io.signal }) : { text: answer.deny };
        await io.writer.append([{ kind: "made-up.result", data: callId }]);
        seen.push([conversation, result.text]);
        io.onEvent({ type: "text", delta: `${conversation} ends.`, conversation });
        io.onEvent({ type: "child", id: conversation, state: "idle" });
      };
      const run = async () => {
        io.onEvent({ type: "text", delta: "Main " });
        // A session opened again settles the cut calls one after another, as the CLIs' adapters do.
        if (again) for (const id of CHILDREN) await child(id);
        else await Promise.all(CHILDREN.map(child));
        if (closing.signal.aborted) return { status: "interrupted" };
        io.onEvent({ type: "text", delta: "answers." });
        io.onEvent({ type: "turn_end", status: "completed" });
        return { status: "completed" };
      };
      return {
        get state() { return state; },
        async send() {
          await io.writer.append([{ kind: "made-up.sent", data: null }]);
          state = "idle";
          turn = run();
        },
        async recover() { state = "idle"; again = true; turn = run(); },
        async settleOpenTurn() { state = "idle"; },
        turnEnd: () => turn,
        async interrupt() {},
        async close() { closing.abort(); },
      };
    },
  };
}

/** A run of it under `gate`; `during(server, view)` once it parks. What ran, what each child read, and the run's record. */
async function runOf(t, { gate = () => "allow", hooks = {}, state = "ended", during, late, searches, options } = {}) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const [ran, seen] = [[], []];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async ({ q }) => (ran.push(q), { text: `found ${q}` }) };
  const createLoop = createAdapterLoop(() => ({
    adapter: toolWithChildren(seen, late, searches),
    session: { key: "root", label: "root", system: [], tools: [lookup], context: "fresh" },
    input: "Find them.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {}, ...hooks },
    gate,
  }), options);
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-a", ...STEADY });
  t.after(async () => {
    try { await runner.close(); } finally { await release(opened); }
  });
  const read = async (want) => {
    const row = await until(async () => {
      const now = await opened.server.runs.get("run-1");
      return now.state === want && now.runner === null && now;
    }, `the run ${want} and released`, 10_000);
    const journal = opened.server.journal({ runId: "run-1", runner: "reader", epoch: row.epoch, until: 0, from: row.state });
    const records = await journalRecords(journal, BACKGROUND_CONTEXT);
    const children = new Map(records.entries.filter((entry) => entry.kind === KINDS.child).map((entry) => [entry.data.id, entry.data]));
    /** What conversation `id` said and did, in order; none: the run's own. */
    const of = (id) => records.entries.filter((entry) => Number(entry.conversationId) === (id ? children.get(id).conversation : 1)).flatMap((entry) =>
      entry.kind === KINDS.message ? [entry.data.text] : entry.kind === KINDS.callStart ? [`start ${entry.data.callId}`] : entry.kind === KINDS.callEnd ? [`${entry.data.status} ${entry.data.callId}`] : []);
    return { records, children, of, counted: await agentEntriesOf(journal, BACKGROUND_CONTEXT) };
  };
  if (during) await during(opened.server, await read("parked"));
  return { ran, seen, ...(await read(state)) };
}

test("each child is kept on its own conversation, with its facts, its words and its call; the run's own holds none of them", async (t) => {
  const { ran, children, of, counted } = await runOf(t);
  assert.deepEqual([...ran].sort(), CHILDREN);
  assert.deepEqual(of(), ["Find them.", "Main answers."], "a child's words neither join nor cut the run's");
  for (const id of CHILDREN) {
    const { title, model, callId, state } = children.get(id);
    assert.deepEqual({ title, model, callId, state }, { title: `Task of ${id}`, model: "m-1", callId: "spawn", state: "idle" });
    assert.deepEqual(of(id), [`${id} looks.`, `start call-${id}`, `done call-${id}`, `${id} ends.`]);
  }
  assert.equal(counted.filter((entry) => entry.kind === KINDS.callStart).length, 3, "their calls count among the run's (its tool quotas, its metrics)");
});

test("a child's own call, one its harness ran itself, is on that child's conversation", async (t) => {
  const { of } = await runOf(t, { searches: true });
  assert.deepEqual(of(), ["Find them.", "Main answers."]);
  for (const id of CHILDREN) assert.deepEqual(of(id), [`${id} looks.`, `start search-${id}`, `done search-${id}`, `start call-${id}`, `done call-${id}`, `${id} ends.`]);
});

test("the permission check is asked about every child's call; a deny refuses that child's alone", async (t) => {
  const asked = [];
  const { ran, seen, of } = await runOf(t, { gate: ({ args }) => (asked.push(args.q), args.q === "child-b" ? { deny: "Not that one." } : "allow") });
  assert.deepEqual([...asked].sort(), CHILDREN);
  assert.deepEqual([...ran].sort(), ["child-a", "child-c"]);
  assert.deepEqual(seen.find(([id]) => id === "child-b"), ["child-b", "Not that one."]);
  assert.deepEqual(of("child-b"), ["child-b looks.", "start call-child-b", "refused call-child-b", "child-b ends."]);
});

test("an approval names the child that asks, and once allowed its call runs once, on its own conversation", async (t) => {
  let waiting;
  const { ran, records, children, of } = await runOf(t, {
    gate: ({ args }) => (args.q === "child-b" ? "ask" : "allow"),
    during: async (server, view) => {
      waiting = view;
      await sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-child-b" } });
    },
  });
  const [ask] = waiting.records.entries.filter((entry) => entry.kind === KINDS.ask).map((entry) => entry.data);
  assert.deepEqual([ask.callId, ask.conversation], ["call-child-b", "child-b"]);
  assert.equal(asksOf(waiting.records.entries).get("call-child-b").child, "Task of child-b", "the run's approval names it by its title");
  assert.deepEqual(ran.filter((id) => id === "child-b"), ["child-b"]);
  assert.deepEqual(of("child-b").filter((line) => line.includes("call-")), ["start call-child-b", "done call-child-b"], "one start, one end");
  assert.equal(callsOf(records).length, 3);
  assert.equal(children.get("child-b").state, "idle");
});

test("an answer to one child's call is kept while the run waits on another's, asked before it on the resume; each runs once", async (t) => {
  const { ran, records } = await runOf(t, {
    late: "child-a",
    gate: ({ args }) => (args.q === "child-c" ? "allow" : "ask"),
    during: async (server) => {
      const { id } = await sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-child-b" } });
      await until(async () => (await server.commands("run-1", 0)).find((command) => command.id === id).takenAt !== null, "the answer taken", 10_000);
      const parked = await until(async () => {
        const now = await server.runs.get("run-1");
        return now.state === "parked" && now.runner === null && now;
      }, "the run parked on the other call", 10_000);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal((await server.runs.get("run-1")).epoch, parked.epoch, "nothing wakes it until the other is answered");
      await sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-child-a" } });
    },
  });
  assert.deepEqual(ran.filter((id) => id !== "child-c"), ["child-a", "child-b"]);
  assert.equal(callsOf(records).length, 3);
});

test("a stop while a child waits withdraws its call on its own conversation; nothing of it runs", async (t) => {
  const { ran, records, of } = await runOf(t, { gate: ({ args }) => (args.q === "child-b" ? "ask" : "allow"), state: "stopped", during: (server) => sendCommand(server, "run-1", { kind: "stop" }) });
  assert.ok(!ran.includes("child-b"));
  assert.deepEqual(of("child-b"), ["child-b looks.", "start call-child-b", "refused call-child-b"]);
  assert.equal(records.entries.find((entry) => entry.kind === KINDS.callEnd && entry.data.callId === "call-child-b").data.output, STOPPED_WHILE_WAITING);
});

test("a child cut off as its call ran reads unknown until its harness says, and the call never runs twice", async (t) => {
  let faults = 0;
  const { ran, records, children, of } = await runOf(t, {
    hooks: { beforeResult: async ({ callId }) => { if (callId === "call-child-b" && faults++ === 0) throw new Error("a fault after the call ran"); } },
    options: { restartLimit: 3 },
  });
  assert.deepEqual(ran.filter((id) => id === "child-b"), ["child-b"], "ran once");
  assert.ok(of("child-b").includes("interrupted call-child-b"));
  const states = records.entries.filter((entry) => entry.kind === KINDS.child && entry.data.id === "child-b").map((entry) => entry.data.state);
  assert.deepEqual(states, ["running", "unknown", "running", "idle"]);
  assert.equal(children.size, 3, "the same children, none made again");
});
