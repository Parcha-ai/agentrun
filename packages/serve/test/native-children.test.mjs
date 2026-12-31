// A CLI harness that runs sub-agents of its own, through the adapter loop: a made-up one, plugged in by its adapter
// alone, which says each child (ChildEvent) and names the child on its text, its calls and its gate (InConversation). The
// run keeps each child on a conversation of its own, asks the same permission check about its calls and names it in an
// approval, never reads its words as the run's, and after a lost process or a restart says which children were cut off
// and runs nothing of theirs twice.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { callsOf, journalRecords } = await import("../dist/runner/journal-reader.js");
const { agentEntriesOf } = await import("../dist/runner/loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { asksOf } = await import("../dist/run-view.js");
const { childrenOf, inLogOrder, piShaped } = await import("../dist/store-reads/journal.js");
const { groupTimeline, timelineOf } = await import("../dist/timeline/index.js");
const { traceSpans } = await import("../dist/run-trace.js");
const { CHILD_ASKS_NOBODY, STOPPED_WHILE_WAITING } = await import("../dist/refusal-words.js");
const { ASK_TOOL } = await import("../dist/tools.js");
const { callConversation } = await import("../dist/paid-calls.js");
const { hostLifecycle } = await import("../dist/runner/adapter-loop.js");
const { momentOverStore } = await import("../dist/store-view.js");

const STEADY = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const CHILDREN = ["child-a", "child-b", "child-c"];

/** A harness whose one turn starts three children at once, each making one call, and answers once all are done. Its own
 *  log keeps which calls it was handed a result for; a session opened again issues the others again under their ids.
 *  `late`: the child whose first call comes after the others'. `asks`: called once a child's call is held for the
 *  person. `own`: what its turn does in place of the children. `searches`: each searches the web itself first, or (`script`)
 *  makes its call from a script of its own, or (`fails`) fails, child-a until it is sent more work. `unsaid`: a child's
 *  first call comes before the harness has said anything of the child. */
function toolWithChildren(seen, late, searches, asks, own, unsaid) {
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
        if (!unsaid) {
          io.onEvent({ type: "child", id: conversation, callId: "spawn", title: `Task of ${conversation}`, model: "m-1", state: "running" });
          io.onEvent({ type: "text", delta: `${conversation} looks.`, conversation });
        }
        if (conversation === late && !again) return new Promise((resolve) => closing.signal.addEventListener("abort", resolve, { once: true }));
        if (searches === "script") {
          await io.ownCalls.opened(`script-${conversation}`, "exec", { script: "lookup" }, conversation);
          io.ownCalls.nestedIn(callId, `script-${conversation}`);
        } else if (searches === true) {
          await io.ownCalls.opened(`search-${conversation}`, "web_search", { query: conversation }, conversation);
          await io.ownCalls.ended(`search-${conversation}`, "searched", false);
        }
        const answer = await io.gate({ callId, tool: "lookup", args: { q: conversation }, conversation });
        if (answer !== "allow" && !("deny" in answer)) return asks?.(io), new Promise((resolve) => closing.signal.addEventListener("abort", resolve, { once: true }));
        const result = answer === "allow" ? await spec.tools[0].call({ q: conversation }, { callId, signal: io.signal }) : { text: answer.deny };
        if (io.signal.aborted) return;
        if (searches === "script") await io.ownCalls.ended(`script-${conversation}`, "ran", false);
        seen.push([conversation, result.text]);
        io.onEvent({ type: "text", delta: `${conversation} ends.`, conversation });
        io.onEvent({ type: "child", id: conversation, state: "idle", ...(searches === "fails" ? { failed: true } : {}) });
        if (searches === "fails" && conversation === "child-a") for (const more of [{ state: "running" }, { state: "idle", failed: false }]) io.onEvent({ type: "child", id: conversation, ...more });
        // Said first: a run that parks while its log is written hears none of it after, and a session opened again says none of it.
        await io.writer.append([{ kind: "made-up.result", data: callId }]);
      };
      const run = async () => {
        if (own) await own(io, spec);
        io.onEvent({ type: "text", delta: "Main " });
        // A session opened again settles the cut calls one after another, as the CLIs' adapters do.
        if (again) for (const id of CHILDREN) await child(id);
        else if (!own) await Promise.all(CHILDREN.map(child));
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

/** A run of it under `gate`; `during(server, view)` once it parks. What ran, what each child read, and the run's record.
 *  `ending(server)`: called once in the run's end, at its read of what a stop left unanswered, or (one that ends by
 *  itself reads none) at its patch. The store answers each write made meanwhile 300 ms after it is on the record. */
async function runOf(t, { gate = () => "allow", hooks = {}, state = "ended", during, working, late, searches, asks, turn, unsaid, options, ending, lifecycle } = {}) {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const [ran, seen] = [[], []];
  const lookup = { name: "lookup", description: "Look it up.", inputSchema: { type: "object" }, replay: "never", call: async ({ q }, { signal }) => (ran.push(q), await working?.(opened.server, q, signal), { text: `found ${q}` }) };
  let reading = false;
  let answersLate = false;
  const atEnd = async () => { reading = false; answersLate = true; try { await ending(opened.server); } finally { answersLate = false; } };
  const store = observed(opened.runners[0], recorder());
  const heard = !ending ? store : new Proxy(store, { get: (target, key) => key !== "journal" ? Reflect.get(target, key) : (...args) => new Proxy(target.journal(...args), { get: (journal, name) => {
    const value = Reflect.get(journal, name);
    if (typeof value !== "function") return value;
    if (name === "commit") return async (...asked) => {
      const late = answersLate;
      const result = await value.apply(journal, asked);
      if (late) await sleep(300);
      return result;
    };
    return name !== "scanConversations" ? value.bind(journal) : async (...asked) => (reading && (await atEnd()), value.apply(journal, asked));
  } }) });
  const createLoop = createAdapterLoop(() => ({
    ...(lifecycle ? { lifecycle } : {}),
    ...(ending ? { endPatch: async () => ((reading = true), state === "ended" && (await atEnd()), {}) } : {}),
    adapter: toolWithChildren(seen, late, searches, asks, turn, unsaid),
    session: { key: "root", label: "root", system: [], tools: turn ? [lookup, ...[ASK_TOOL, "wake", "team"].map((name) => ({ ...lookup, name }))] : [lookup], context: "fresh" },
    input: "Find them.",
    runCap: { capUsd: () => undefined, modelOf: () => undefined },
    record: "loop",
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {}, ...hooks },
    gate,
  }), options);
  const runner = startRunner({ store: heard, createLoop, name: "runner-a", ...STEADY });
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
    return { records, children, of, moment: await momentOverStore(opened.server, "run-1"), counted: await agentEntriesOf(journal, BACKGROUND_CONTEXT) };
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

test("a tool host knows whose each call is, and hears of each child that finished its work", async (t) => {
  const [ended, whose] = [[], []];
  const lifecycle = hostLifecycle();
  lifecycle.register.childEnded((_harness, child) => void ended.push(child));
  await runOf(t, { lifecycle, working: async () => void whose.push(callConversation()) });
  assert.deepEqual([...whose].sort(), CHILDREN, "each child's call is booked under its own id");
  assert.deepEqual([...ended].sort(), CHILDREN, "and each is named by that id as it ends");
});

test("a tool host hears of a child that takes new work after it ended, each time in order", async (t) => {
  const heard = [];
  const lifecycle = hostLifecycle();
  lifecycle.register.childBegan?.((_harness, child) => void heard.push(["began", child]));
  lifecycle.register.childEnded((_harness, child) => void heard.push(["ended", child]));
  // child-a fails, is sent more work and ends it well; the others end once.
  await runOf(t, { lifecycle, searches: "fails" });
  const of = (id) => heard.filter(([, child]) => child === id).map(([what]) => what);
  assert.deepEqual(of("child-a"), ["began", "ended", "began", "ended"]);
  assert.deepEqual(of("child-b"), ["began", "ended"]);
});

test("a child's very first call is booked under it, never under the lead, though nothing was said of the child before", async (t) => {
  const whose = [];
  const { of } = await runOf(t, { unsaid: true, working: async (_server, q) => void whose.push([q, callConversation()]) });
  assert.deepEqual(whose.sort(), CHILDREN.map((id) => [id, id]));
  assert.deepEqual(of(), ["Find them.", "Main answers."], "none of their calls is the run's own");
  for (const id of CHILDREN) assert.deepEqual(of(id).slice(0, 2), [`start call-${id}`, `done call-${id}`]);
});

test("a child's own call, one its harness ran itself, is on that child's conversation", async (t) => {
  const { of } = await runOf(t, { searches: true });
  assert.deepEqual(of(), ["Find them.", "Main answers."]);
  for (const id of CHILDREN) assert.deepEqual(of(id), [`${id} looks.`, `start search-${id}`, `done search-${id}`, `start call-${id}`, `done call-${id}`, `${id} ends.`]);
});

test("a call a child's own script makes is under that script, and the script under its child", async (t) => {
  const { records, of } = await runOf(t, { searches: "script" });
  assert.deepEqual(of(), ["Find them.", "Main answers."]);
  const rows = timelineOf(piShaped(inLogOrder(records.entries)), { settled: true });
  for (const id of CHILDREN) {
    assert.deepEqual(of(id), [`${id} looks.`, `start script-${id}`, `start call-${id}`, `done call-${id}`, `done script-${id}`, `${id} ends.`]);
    const under = (callId) => rows.filter((row) => row.tool_use_id === callId).map((row) => row.parent_tool_use_id);
    assert.deepEqual([under(`script-${id}`), under(`call-${id}`)], [[id, id], [`script-${id}`, `script-${id}`]]);
  }
});

test("a child whose work failed reads as failed on the Timeline, until later work of its ends well", async (t) => {
  const { records } = await runOf(t, { searches: "fails" });
  const rows = timelineOf(piShaped(inLogOrder(records.entries)), { settled: true });
  const status = (id) => rows.find((row) => row.kind === "tool_result" && row.tool_use_id === id).tool_status;
  assert.deepEqual(CHILDREN.map(status), CHILDREN.map((id) => (id === "child-a" ? "success" : "failed")));
});

test("a child's result says what it said in its newest work, never in work before it", () => {
  const at = (id, state, more) => ({ kind: KINDS.child, id, conversationId: 1, data: { id: "a", conversation: 2, state, ...more } });
  const said = (id, text) => ({ kind: KINDS.message, id, conversationId: 2, data: { role: "model", text } });
  const resultOf = (entries) => timelineOf(piShaped(entries), { settled: true }).find((row) => row.kind === "tool_result" && row.tool_use_id === "a").tool_result_preview;
  const first = [at(1, "running"), said(2, "First answer."), at(3, "idle", { failed: false })];
  assert.match(resultOf(first), /First answer/);
  assert.match(resultOf([...first, at(4, "running"), at(5, "running", { model: "m-1" }), at(6, "idle", { failed: true })]), /ended before it answered/);
  assert.match(resultOf([...first, at(4, "running"), said(5, "Second answer."), at(6, "running", { model: "m-1" }), at(7, "idle")]), /Second answer/);
});

test("the Timeline nests each child's rows under a call of its own, says it as pi's are said, and answers in the run's words alone", async (t) => {
  let running;
  const { records } = await runOf(t, { gate: ({ args }) => (args.q === "child-b" ? "ask" : "allow"), during: async (server, view) => {
    running = view.records.entries;
    await sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-child-b" } });
  } });
  const rowsOf = (entries) => timelineOf(piShaped(inLogOrder(entries)), { settled: false });
  const rows = rowsOf(records.entries);
  for (const id of CHILDREN) {
    const conv = childrenOf(records.entries).get(id).facts.conversation;
    const own = rows.filter((row) => row.conversation_id === conv);
    assert.ok(own.length >= 4 && own.every((row) => row.parent_tool_use_id === id), JSON.stringify(own));
    const call = groupTimeline(rows).flatMap((group) => (group.type === "calls" ? group.calls : [])).find((one) => one.use.tool_use_id === id);
    assert.equal(call.use.tool_name, "subagent");
    assert.equal(call.result.tool_status, "success");
    assert.match(call.result.text ?? call.result.tool_result_preview, new RegExp(`${id} ends`));
    assert.ok(call.inner.length > 0);
  }
  const waiting = rowsOf(running);
  assert.ok(!waiting.some((row) => row.kind === "tool_result" && row.tool_use_id === "child-b"), "one still at work has no result");
  assert.equal(rows.findLast((row) => row.kind === "final_answer" && !row.parent_tool_use_id).text, "Main answers.");
  const asked = (turn, conversation) => [{ kind: "runner.request", conversationId: 9, id: 900 + turn, data: { turn, model: "m-1", at: "2026-01-01T00:00:00.000Z", ...(conversation ? { conversation } : {}) } }, { kind: "runner.turn", conversationId: 9, id: 950 + turn, data: { turn, usd: 0.5, at: "2026-01-01T00:00:01.000Z" } }];
  const { spans } = traceSpans(rows, [...inLogOrder(records.entries), ...asked(1), ...asked(2, "child-a")]);
  assert.deepEqual(spans.filter((span) => span.kind === "model").map((span) => [span.parent_id, span.usd]), [[null, 0.5], ["t:1:child-a", 0.5]], "a child's requests are under its call");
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

test("what a child says while the run parks on another's call is kept", async (t) => {
  const lines = Array.from({ length: 20 }, (_, n) => `line ${n}`);
  const { of, children } = await runOf(t, {
    late: "child-c",
    state: "parked",
    gate: ({ args }) => (args.q === "child-b" ? "ask" : "allow"),
    asks: (io) => {
      for (const delta of lines) for (const type of ["text", "text_end"]) io.onEvent({ type, conversation: "child-c", ...(type === "text" ? { delta } : {}) });
      io.onEvent({ type: "text", delta: "last words", conversation: "child-c" });
    },
  });
  assert.equal(of("child-c").filter((line) => !line.endsWith("call-child-c")).join(""), ["child-c looks.", ...lines, "last words"].join(""));
  assert.ok(children.has("child-b"));
});

for (const by of [undefined, "child-a"]) {
  test(`${by ? "a child's question is refused, and ends no turn of the main conversation's" : "the run waits for the answer to its own question, whatever a child does since"}`, async (t) => {
    let went = false;
    const turn = async (io, spec) => {
      const call = async (tool, callId, conversation) => {
        const whose = conversation ? { conversation } : {};
        const answer = await io.gate({ callId, tool, args: { q: callId }, ...whose });
        if (conversation && tool === ASK_TOOL) return assert.deepEqual(answer, { deny: CHILD_ASKS_NOBODY });
        assert.equal(answer, "allow");
        await spec.tools.find(({ name }) => name === tool).call({ q: callId, question: "Which?" }, { callId, signal: io.signal });
      };
      io.onEvent({ type: "child", id: "child-a", callId: "spawn", state: "running" });
      await call(ASK_TOOL, "ask", by);
      if (!by) await call("lookup", "look", "child-a");
      const request = async (whose) => io.models.afterRequest({ input: 1, output: 1, usd: 0 }, await io.models.beforeRequest({ model: "m-1", ...whose }));
      await request({ conversation: "child-a" });
      io.onEvent({ type: "text", delta: "Child on.", conversation: "child-a" });
      io.onEvent({ type: "child", id: "child-a", state: "idle" });
      await request();
      went = true;
    };
    const { of, moment, records } = await runOf(t, { turn, state: by ? "ended" : "parked" });
    assert.equal(went, by !== undefined);
    assert.deepEqual(of(), ["Find them.", ...(by ? ["Main answers."] : ["start ask", "done ask"])]);
    assert.deepEqual(of("child-a"), [...(by ? ["start ask", "refused ask"] : ["start look", "done look"]), "Child on."]);
    assert.equal(moment.awaitingAnswer, !by, "the run reads as waiting on the person");
    const kept = inLogOrder(records.entries);
    const entries = [...kept, { ...kept.findLast((entry) => entry.kind === KINDS.child), id: 9_998 }, { kind: KINDS.message, id: 9_999, conversationId: 1, data: { role: "person", text: "This one." } }];
    assert.equal(timelineOf(piShaped(entries)).findLast((row) => row.kind === "user_message").summary, "You: This one.", "a new turn, never a steer");
  });
}

test("a child reads no place the person shares, sets, lists and stops no wake, says nothing done and leads no team: each is refused and runs nothing; the main conversation's own wake runs, and its question still asks", async (t) => {
  const wake = "Not done: only the run's main agent can set a wake; tell it what to wait for.";
  const team = "Not done: only the run's main agent can lead a team; tell it what another agent should do.";
  const place = "Not read: only the run's main agent can read where the person is; work without it, or tell it what you need.";
  const asked = [["person_location", "read", place], ["wake", "set", wake], ["wake", "list", wake], ["wake", "remove", wake], ["wake", "done", wake], ["team", "start", team], ["team", "list", team]];
  const gated = [];
  const turn = async (io, spec) => {
    const call = async (tool, callId, action, conversation) => {
      const answer = await io.gate({ callId, tool, args: { action }, ...(conversation ? { conversation } : {}) });
      if (answer === "allow") await spec.tools.find(({ name }) => name === tool).call({ q: callId, question: "Which?" }, { callId, signal: io.signal });
      return answer;
    };
    io.onEvent({ type: "child", id: "child-a", callId: "spawn", state: "running" });
    for (const [tool, action, words] of asked) assert.deepEqual(await call(tool, `${tool}-${action}`, action, "child-a"), { deny: words });
    assert.deepEqual(await io.gate({ callId: "script/call", tool: "wake", args: { action: "set" }, nested: true, conversation: "child-a" }), { deny: wake }, "nor through a script");
    assert.deepEqual(await io.gate({ callId: "script/place", tool: "person_location", args: {}, nested: true, conversation: "child-a" }), { deny: place }, "nor a place through one");
    io.onEvent({ type: "child", id: "child-a", state: "idle" });
    assert.equal(await call("wake", "own", "set"), "allow");
    assert.equal(await call(ASK_TOOL, "ask"), "allow");
    await io.models.afterRequest({ input: 1, output: 1, usd: 0 }, await io.models.beforeRequest({ model: "m-1" }));
  };
  const { ran, of, moment } = await runOf(t, { turn, state: "parked", gate: ({ callId }) => (gated.push(callId), "allow") });
  assert.deepEqual([ran, gated], [["own", "ask"], ["own", "ask"]], "nobody is asked about a child's");
  assert.deepEqual(of("child-a"), asked.flatMap(([tool, action]) => [`start ${tool}-${action}`, `refused ${tool}-${action}`]).concat("start script/call", "refused script/call", "start script/place", "refused script/place"), "each stands on the child's own conversation");
  assert.equal(moment.awaitingAnswer, true);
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
  const { ran, records, children, of } = await runOf(t, { gate: ({ args }) => (args.q === "child-b" ? "ask" : "allow"), state: "stopped", during: (server, { children }) => {
    assert.equal(children.get("child-b").state, "running", "its row stays open while it waits");
    return sendCommand(server, "run-1", { kind: "stop" });
  } });
  assert.equal(children.get("child-b").state, "unknown");
  assert.ok(!ran.includes("child-b"));
  assert.deepEqual(of("child-b"), ["child-b looks.", "start call-child-b", "refused call-child-b"]);
  assert.equal(records.entries.find((entry) => entry.kind === KINDS.callEnd && entry.data.callId === "call-child-b").data.output, STOPPED_WHILE_WAITING);
});

test("a stop while a child works leaves none working on the record, and its rows read stopped", async (t) => {
  const { children, records } = await runOf(t, { state: "stopped", working: async (server, q, signal) => {
    if (q !== "child-b") return;
    await sendCommand(server, "run-1", { kind: "stop" });
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  } });
  assert.equal(children.get("child-b").state, "unknown");
  assert.ok(![...children.values()].some(({ state }) => state === "running"));
  const rows = timelineOf(piShaped(inLogOrder(records.entries)), { settled: true });
  const cut = [...children].flatMap(([id, { state }]) => (state === "unknown" ? [rows.find((row) => row.kind === "tool_result" && row.tool_use_id === id)] : []));
  assert.deepEqual(cut.map((row) => [row.tool_name, row.interrupted, row.stopped, row.tool_result_preview]), cut.map(() => ["subagent", true, true, "Stopped before it finished."]));
});

test("a stop after a child's approved call finished keeps its allow", async (t) => {
  const { ran, records, of } = await runOf(t, {
    late: "child-c",
    state: "stopped",
    gate: ({ args }) => (args.q === "child-b" ? "ask" : "allow"),
    during: (server) => sendCommand(server, "run-1", { kind: "approve", body: { approval: "call-child-b" } }),
    working: async (server, q, signal) => {
      if (q !== "child-c") return;
      await sendCommand(server, "run-1", { kind: "stop" });
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  });
  assert.ok(ran.includes("child-b") && of("child-b").includes("done call-child-b"));
  assert.deepEqual(records.entries.filter((entry) => entry.kind === KINDS.answer).map(({ data }) => [data.callId, data.approved]), [["call-child-b", true]]);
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

// Each run ends as its child-b says it rests: a stop cut that child's call, and a run that ends by itself cut nothing.
for (const [state, said] of [["stopped", "unknown"], ["ended", "idle"]]) {
  test(`a child that says it rests while its run's end is written reads ${said} on a run that ${state === "ended" ? "ended by itself" : "a stop cut"}; one that rested before reads idle; each request booked once`, async (t) => {
    let say;
    let stoppedAt = Number.POSITIVE_INFINITY;
    const turn = async (io, spec) => {
      say = io.onEvent;
      for (const id of ["child-a", "child-b"]) io.onEvent({ type: "child", id, callId: "spawn", state: "running" });
      for (const conversation of ["child-a", "child-b"]) await io.models.afterRequest({ input: 1, output: 1, usd: 0 }, await io.models.beforeRequest({ model: "m-1", conversation }));
      io.onEvent({ type: "child", id: "child-a", state: "idle" });
      assert.equal(await io.gate({ callId: "look", tool: "lookup", args: { q: "look" }, conversation: "child-b" }), "allow");
      await spec.tools[0].call({ q: "look" }, { callId: "look", signal: io.signal });
    };
    const statesOf = (records, child) => inLogOrder(records.entries).filter(({ kind, data }) => kind === KINDS.child && data.id === child).map(({ data }) => data.state);
    let ended = 0;
    const { children, records } = await runOf(t, {
      state,
      turn,
      working: state === "ended" ? undefined : async (server, _q, signal) => {
        const cut = new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        await sendCommand(server, "run-1", { kind: "stop" });
        await cut;
        stoppedAt = Date.now();
      },
      ending: async (server) => {
        ended++;
        say({ type: "child", id: "child-b", state: "idle" });
        await until(async () => statesOf(await journalRecords(server.readJournal("run-1"), BACKGROUND_CONTEXT), "child-b").at(-1) === "idle", "the child's word is on the record", 10_000);
      },
    });
    assert.equal(ended, 1, "said in the run's end");
    assert.deepEqual(statesOf(records, "child-b"), ["running", "idle", ...(state === "stopped" ? ["unknown"] : [])], "its own word, then the end's");
    assert.equal(children.get("child-b").state, said);
    assert.deepEqual(statesOf(records, "child-a"), ["running", "idle"], "ended before the run did: left as it said");
    const of = (kind) => inLogOrder(records.entries).filter((entry) => entry.kind === kind).map(({ data }) => data);
    const turns = of("runner.request").filter(({ conversation }) => conversation !== undefined);
    assert.equal(turns.length, 2, "one request a child, none begun after");
    assert.deepEqual(of("runner.turn").map(({ turn: booked }) => booked).sort(), of("runner.request").map(({ turn: asked }) => asked).sort(), "each booked once");
    const began = records.entries.filter(({ kind }) => kind === "runner.request" || kind === KINDS.callStart).map(({ data }) => new Date(data.at).getTime());
    assert.ok(began.length === 3 && began.every((at) => at <= stoppedAt), `no request and no call begun after the stop: ${began} ${stoppedAt}`);
  });
}
