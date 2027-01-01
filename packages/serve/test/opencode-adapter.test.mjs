// The OpenCode adapter (src/harness-opencode) on the stand-in for `opencode serve` (fixtures/fake-opencode-serve.mjs), its model requests through the
// session's real proxy to a scripted provider and its tool calls through the adapter's real MCP server. No network, no
// OpenCode binary.
import { wholeLines } from "./whole-lines.mjs";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runWorkflow } from "@parcha/agentrun-dsl";
import { createHarnessRunner } from "@parcha/agentrun-kernel";
import { foldSession, openDrive, pendingSubmissions } from "@parcha/agentrun-kernel/kernel";
import { transcriptOf } from "@parcha/agentrun-kernel/process";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { holdAppend, journal } from "../../run-adapters/test/session-state-support.mjs";
import { OPENCODE_INSTALL, OPENCODE_VERSION, openCodeAdapter } from "../dist/harness-opencode/index.js";
import { keyRefusal } from "../dist/key-refusal.js";

process.env.AGENTRUN_OPENCODE_STANDIN = "1";
const FAKE = fileURLToPath(new URL("./fixtures/fake-opencode-serve.mjs", import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), "agentrun-opencode-"));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SCHEMAS = { Out: { type: "object", required: ["answer"], properties: { answer: { type: "string" } }, additionalProperties: false } };
const doc = (root) => ({ v: 2, name: "opencode", schemas: SCHEMAS, output: { schemaId: "Out", path: "final" }, root });
const agent = (extra = {}) => ({ node: "agent", label: "task", instructions: "Answer.", out: "Out", as: "final", ...extra });

/** A Responses stream: a function call, or text, then the response's usage. */
function answer(step, i) {
  const events = [];
  if (step.call) {
    const item = { type: "function_call", id: `fc_${i}`, call_id: step.callId ?? `call_${i}`, name: step.call, arguments: JSON.stringify(step.args ?? {}), status: "completed" };
    events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } }, { type: "response.output_item.done", output_index: 0, item });
  } else {
    events.push({ type: "response.output_text.delta", item_id: `m_${i}`, output_index: 0, content_index: 0, delta: step.text });
  }
  events.push({ type: "response.completed", response: { id: `resp_${i}`, object: "response", status: "completed", usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } } } });
  return `${events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("")}`;
}

/** The provider: request i answered by `script[i]` (a step, or a function of the request's body that gives one). */
function provider(script) {
  const seen = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const i = seen.length;
    seen.push({ url, headers: { ...init.headers }, body });
    let step = script[i] ?? { text: "done" };
    if (typeof step === "function") step = await step(body);
    return new Response(answer(step, i), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { seen, fetch };
}

function adapter(script, extra = {}) {
  const dir = scratch();
  const trace = join(dir, "trace.jsonl");
  writeFileSync(trace, "");
  const p = provider(script);
  const a = openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "provider-secret" },
    price: (_model, usage) => (usage.input + usage.output + usage.cacheRead) / 1e6,
    sessionsDir: join(dir, "sessions"),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_OPENCODE_TRACE: trace, ...(extra.standInEnv ?? {}) } },
    fetch: p.fetch,
    ...(extra.options ?? {}),
  });
  const traced = () => wholeLines(readFileSync(trace, "utf8")).map((l) => JSON.parse(l));
  return { adapter: a, provider: p, traced, dir };
}

/** One session on `store`, its events and its bookings, as a host opens it. */
async function session(a, store, spec, writer) {
  const events = [];
  const booked = [];
  const admitted = [];
  const io = {
    writer: writer ?? (await store.open(spec.key)),
    models: {
      beforeRequest: async (request) => { admitted.push(request); return { turn: admitted.length }; },
      afterRequest: async (usage, ticket) => void booked.push({ usage, ticket }),
    },
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
  };
  return { session: await a.open(spec, io), events, booked, admitted, io };
}

const spec = (tools, extra = {}) => ({ key: `s-${n}`, label: "task", system: ["You answer."], tools, context: "fresh", ...extra });

// Observe this adapter through its real drive and the fake OpenCode process.
// Hold the append just before a submission or placement becomes durable.
const onPlacement = (row) => row.kind === "kernel.start" && row.data.placed.length > 0;
const onSubmission = (row) => row.kind === "kernel.submission" && row.data.kind === "prompt";

async function controlledSession(t, match, { tools = [], script = [], standInEnv } = {}) {
  const { adapter: a, provider: p } = adapter(script, { standInEnv });
  const store = memorySessionStore();
  const sp = spec(tools);
  const inner = await store.open(sp.key);
  const prompts = new Map();
  const trace = [];
  const held = holdAppend(t, {
    ...inner,
    async append(rows) {
      await inner.append(rows);
      for (const row of rows) {
        if (onSubmission(row)) {
          prompts.set(row.data.id, row.data.text);
          trace.push(["submit", row.data.text]);
        }
        if (onPlacement(row)) {
          for (const id of row.data.placed) trace.push(["place", prompts.get(id)]);
        }
      }
    },
  }, match);
  const { session: s, io, admitted, booked } = await session(a, store, sp, held.writer);
  t.after(async () => {
    held.release();
    await s.close();
  });
  const publish = io.onEvent;
  io.onEvent = (event) => {
    if (event.type === "turn_end") trace.push(["end", event.status, s.state]);
    publish(event);
  };
  const port = s.port("fixture");
  assert.ok(port);
  return {
    s, trace, blocked: held.blocked, release: held.release,
    reopen: () => session(a, store, sp),
    sample: () => [s.state, s.port("fixture")?.url === port.url],
    read: () => journal(inner),
    requests: () => ({ admitted: admitted.length, sent: p.seen.length, booked: booked.map(({ ticket }) => ticket.turn) }),
  };
}

test("OpenCode session: a second close returns at once while the first drains a placement", async (t) => {
  const { s, blocked, release, sample, trace, requests } = await controlledSession(t, onPlacement);
  await s.send("one");
  const owed = s.turnEnd();
  await blocked(owed);
  assert.deepEqual(sample(), ["idle", true]);
  const first = s.close();
  const second = s.close();
  assert.notEqual(second, first);
  assert.equal(s.port("fixture"), undefined);
  // Both handlers run at a microtask boundary. Only an already resolved
  // close can beat its marker while the journal append is still held.
  const settled = (promise) => Promise.race([promise.then(() => true), Promise.resolve().then(() => false)]);
  assert.equal(await settled(second), true);
  assert.equal(await settled(first), false);
  const refused = assert.rejects(s.send("during close"), /opencode: the session is closed/);
  release();
  await Promise.all([first, refused]);
  assert.deepEqual(await owed, { status: "interrupted" });
  assert.deepEqual(await s.turnEnd(), { status: "interrupted" });
  assert.deepEqual(sample(), ["open_turn", false]);
  assert.equal(s.port("fixture"), undefined);
  await assert.rejects(s.send("after close"), /opencode: the session is closed/);
  assert.deepEqual(trace, [
    ["submit", "one"], ["place", "one"], ["end", "interrupted", "open_turn"],
  ]);
  assert.deepEqual(requests(), { admitted: 0, sent: 0, booked: [] });
});

test("OpenCode session: idle during placement still serializes sends and retains the result", async (t) => {
  const { s, blocked, release, trace, sample, read, requests } = await controlledSession(t, onPlacement);
  const phases = [sample()];
  await assert.rejects(s.turnEnd(), /opencode: no turn is in flight/);
  await assert.rejects(s.recover(), /opencode: there is no turn to recover/);
  await assert.rejects(s.settleOpenTurn(), /opencode: there is no turn to settle/);
  await s.send("one");
  const first = s.turnEnd();
  await blocked(first);
  phases.push(sample());
  const again = s.turnEnd();
  const second = s.send("two");
  release();
  await second;
  for (const result of await Promise.all([first, again, s.turnEnd()])) {
    assert.deepEqual(result, { status: "completed" });
  }
  assert.deepEqual(await s.turnEnd(), { status: "completed" });
  phases.push(sample());
  await s.close();
  phases.push(sample());
  assert.deepEqual(phases, [["new", true], ["idle", true], ["idle", true], ["idle", false]]);
  assert.deepEqual(trace, [
    ["submit", "one"], ["place", "one"], ["end", "completed", "idle"],
    ["submit", "two"], ["place", "two"], ["end", "completed", "idle"],
  ]);
  assert.deepEqual(await read(), {
    prompts: ["one", "two"], placed: ["one", "two"], pending: [], turns: ["completed", "completed"], recovery: false,
  });
  assert.deepEqual(requests(), { admitted: 2, sent: 2, booked: [1, 2] });
});

test("OpenCode session: a stop before placement leaves one pending prompt for recovery", async (t) => {
  const { s, blocked, release, trace, sample, read, requests } = await controlledSession(t, onSubmission);
  const sending = s.send("recover me");
  await blocked(sending);
  // No turn to abort through OpenCode yet. Halt the drive, then let the
  // pending write reach the real journal before running the next drive.
  await s.interrupt();
  release();
  await sending;
  assert.deepEqual(await s.turnEnd(), { status: "interrupted" });
  assert.deepEqual(sample(), ["open_turn", true]);
  assert.deepEqual(await read(), {
    prompts: ["recover me"], placed: [], pending: ["recover me"], turns: [], recovery: false,
  });
  assert.deepEqual(requests(), { admitted: 0, sent: 0, booked: [] });
  await s.recover();
  assert.deepEqual(await s.turnEnd(), { status: "completed" });
  assert.deepEqual(await s.turnEnd(), { status: "completed" });
  assert.deepEqual(sample(), ["idle", true]);
  await assert.rejects(s.recover(), /no turn to recover/);
  assert.deepEqual(trace, [
    ["submit", "recover me"], ["end", "interrupted", "open_turn"],
    ["place", "recover me"], ["end", "completed", "idle"],
  ]);
  assert.deepEqual(await read(), {
    prompts: ["recover me"], placed: ["recover me"], pending: [], turns: ["completed"], recovery: false,
  });
  assert.deepEqual(requests(), { admitted: 1, sent: 1, booked: [1] });
});

// Let the stand-in reach a specific request without polling its trace.
async function holdRequest(t, path) {
  const reached = Promise.withResolvers();
  let held = false;
  const gate = createServer((req, res) => {
    if (req.method !== "POST") return res.writeHead(404).end();
    const reply = () => res.writeHead(204).end();
    if (held || req.url !== path) return reply();
    held = true;
    reached.resolve(reply);
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    gate.closeAllConnections();
    return new Promise((resolve) => gate.close(resolve));
  });
  return { origin: `http://127.0.0.1:${gate.address().port}`, reached: reached.promise };
}

test("OpenCode session: close before server.connected leaves the prompt pending on reopen", async (t) => {
  const gate = await holdRequest(t, "/connected");
  const { s, trace, read, requests, reopen } = await controlledSession(t, () => false, {
    standInEnv: {
      FAKE_OPENCODE_TURN_GATE_ORIGIN: gate.origin,
      FAKE_OPENCODE_GATE_STARTUP: "1",
    },
  });
  await s.send("one");
  const result = s.turnEnd();
  const reply = await Promise.race([gate.reached, result]);
  assert.equal(typeof reply, "function", "the stand-in reached the stream handshake");
  const closing = s.close();
  assert.equal(s.port("fixture"), undefined);
  reply();
  await closing;
  assert.deepEqual(await result, { status: "interrupted" });
  assert.equal(s.state, "open_turn");
  assert.deepEqual(trace, [["submit", "one"], ["end", "interrupted", "open_turn"]]);
  assert.deepEqual(requests(), { admitted: 0, sent: 0, booked: [] });
  assert.deepEqual(await read(), {
    prompts: ["one"], placed: [], pending: ["one"], turns: [], recovery: false,
  });
  await assert.rejects(s.recover(), /session is closed/);
  await assert.rejects(s.settleOpenTurn(), /session is closed/);

  // Only a new session can take over the durable obligation.
  const resumed = await reopen();
  t.after(() => resumed.session.close());
  assert.equal(resumed.session.state, "open_turn");
  await resumed.session.recover();
  assert.deepEqual(await resumed.session.turnEnd(), { status: "completed" });
  assert.equal(resumed.session.state, "idle");
  assert.equal(resumed.admitted.length, 1);
  assert.deepEqual(resumed.booked.map(({ ticket }) => ticket.turn), [1]);
  assert.deepEqual(await read(), {
    prompts: ["one"], placed: ["one"], pending: [], turns: ["completed"], recovery: false,
  });
  assert.equal(s.port("fixture"), undefined);
});

test("OpenCode session: interrupt requests abort before falling back to a halt, then settle sends nothing", async (t) => {
  const gate = await holdRequest(t, "/abort");
  const started = Promise.withResolvers();
  const slow = {
    name: "slow", description: "Waits.", inputSchema: { type: "object", properties: {} }, replay: "safe",
    call: (_args, { signal }) => new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve({ text: "stopped", isError: true }), { once: true });
      started.resolve();
    }),
  };
  const { s, sample, read, trace, requests } = await controlledSession(t, () => false, {
    tools: [slow],
    script: [{ call: "hands_slow" }],
    standInEnv: {
      FAKE_OPENCODE_TURN_GATE_ORIGIN: gate.origin,
      FAKE_OPENCODE_GATED_ABORT: "1",
    },
  });
  const phases = [sample()];
  await s.send("wait");
  const result = s.turnEnd();
  assert.equal(await Promise.race([started.promise, result]), undefined, "the tool started before the turn ended");
  phases.push(sample());
  const stopping = s.interrupt();
  const acknowledge = await Promise.race([gate.reached, result, stopping]);
  assert.equal(typeof acknowledge, "function", "the stand-in must receive the abort before the turn finishes");
  phases.push(sample());
  acknowledge();
  await stopping;
  assert.deepEqual(await result, { status: "interrupted" });
  phases.push(sample());
  assert.deepEqual(await read(), {
    prompts: ["wait"], placed: ["wait"], pending: [], turns: [], recovery: true,
  });
  await s.settleOpenTurn();
  phases.push(sample());
  await assert.rejects(s.settleOpenTurn(), /no turn to settle/);
  assert.deepEqual(await s.turnEnd(), { status: "interrupted" });
  await s.close();
  phases.push(sample());
  assert.deepEqual(phases, [
    ["new", true], ["idle", true], ["idle", true],
    ["open_turn", true], ["idle", true], ["idle", false],
  ]);
  assert.deepEqual(trace, [["submit", "wait"], ["place", "wait"], ["end", "interrupted", "open_turn"]]);
  assert.deepEqual(await read(), {
    prompts: ["wait"], placed: ["wait"], pending: [], turns: ["interrupted"], recovery: false,
  });
  assert.deepEqual(requests(), { admitted: 1, sent: 1, booked: [1] });
});

test("the adapter says which OpenCode it runs and how to install it", () => {
  const { adapter: a } = adapter([]);
  assert.equal(a.id, "opencode");
  assert.equal(OPENCODE_VERSION, "1.19.6");
  assert.equal(OPENCODE_INSTALL, "npm install --save-exact opencode-ai@1.19.6");
});

test("a DSL agent node runs on OpenCode: the host tool, then submit, through the proxy to the provider", async () => {
  const calls = [];
  const lookup = { name: "lookup", description: "Look a thing up.", inputSchema: { type: "object", properties: { q: { type: "string" } } }, replay: "safe", call: async (args) => { calls.push(args); return { text: "found" }; } };
  const { adapter: a, provider: p } = adapter([{ call: "hands_lookup", args: { q: "x" } }, { call: "hands_submit", args: { value: { answer: "found" } } }, { text: "Submitted." }]);
  const store = memorySessionStore();
  const events = [];
  const runNode = createHarnessRunner(a, { store, tools: [lookup], onEvent: (e) => events.push(e) });
  const result = await runWorkflow(doc(agent({ tools: ["lookup"] })), {}, { runNode });

  assert.equal(result.status, "complete", JSON.stringify(result.error ?? null));
  assert.deepEqual(result.output, { answer: "found" });
  assert.deepEqual(calls, [{ q: "x" }]);
  assert.deepEqual(events.filter((e) => e.type === "tool_start").map((e) => e.name), ["lookup", "submit"], "the host's names, never hands_");
  assert.ok(p.seen.length >= 2);
  for (const r of p.seen) {
    assert.equal(r.url, "https://provider.invalid/v1/responses");
    assert.equal(r.headers.authorization, "Bearer provider-secret");
    assert.equal(r.body.model, "gpt-test");
    assert.equal(r.body.store, false);
    assert.deepEqual(r.body.tools.map((t) => t.name).sort(), ["hands_lookup", "hands_submit"], "exactly the host's tools, as OpenCode names its MCP tools");
  }
  assert.equal(events.filter((e) => e.type === "request_end").length, p.seen.length, "each paid request booked once");
});

test("a session's events are exactly text, tool_start (its call id, the host's name, its whole args), tool_end (its result text) and turn_end; cost only on the booking", async () => {
  const read = { name: "read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, replay: "safe", call: async () => ({ text: "line one\nline two" }) };
  const broken = { name: "broken", description: "Fails.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => ({ text: "no such file", isError: true }) };
  const { adapter: a, provider: p } = adapter([{ call: "hands_read", args: { path: "notes/a.md" }, callId: "call_r" }, { call: "hands_broken", callId: "call_b" }, { text: "Read it." }]);
  const store = memorySessionStore();
  const s = await session(a, store, spec([read, broken]));
  assert.equal(s.session.state, "new");
  await s.session.send("Read notes/a.md.");
  assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
  await s.session.close();
  assert.deepEqual([...new Set(s.events.map((e) => e.type))].sort(), ["text", "tool_end", "tool_start", "turn_end"]);
  assert.deepEqual(s.events.filter((e) => e.type !== "text"), [
    { type: "tool_start", callId: "call_r", name: "read", args: { path: "notes/a.md" } },
    { type: "tool_end", callId: "call_r", name: "read", isError: false, result: "line one\nline two" },
    { type: "tool_start", callId: "call_b", name: "broken", args: {} },
    { type: "tool_end", callId: "call_b", name: "broken", isError: true, result: "no such file" },
    { type: "turn_end", status: "completed" },
  ]);
  assert.equal(s.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Read it.");
  assert.ok(s.events.every((e) => !JSON.stringify(e).includes("hands_")), "no row sees OpenCode's MCP prefix");
  assert.ok(s.events.every((e) => !("usd" in e) && !("usage" in e)), "no adapter event carries a cost");
  // Each paid request admitted, then booked once, under its own ticket, with the cached tokens apart.
  assert.equal(s.admitted.length, p.seen.length);
  assert.deepEqual(s.booked.map((b) => b.ticket), s.admitted.map((_, i) => ({ turn: i + 1 })));
  assert.deepEqual(s.booked.map((b) => [b.usage.input, b.usage.output, b.usage.cacheRead]), p.seen.map(() => [60, 10, 40]));
  assert.equal(s.booked[0].usage.usd, 110 / 1e6);
});

test("a request the host refuses is never sent: the node fails with the host's own words", async () => {
  const { adapter: a, provider: p } = adapter([{ text: "never" }]);
  const store = memorySessionStore();
  const runNode = createHarnessRunner(a, { store, tools: [], beforeRequest: () => ({ refuse: "the run's spend cap is reached: the model request was not sent" }) });
  await assert.rejects(runWorkflow(doc(agent()), {}, { runNode }), { name: "HarnessRunError", reason: "refused", message: "the run's spend cap is reached: the model request was not sent" });
  assert.equal(p.seen.length, 0, "nothing reached the provider");
});

test("a follow-up continues the same OpenCode session, given back to a new process from the session's records", async () => {
  const { adapter: a, provider: p, traced } = adapter([{ text: "First." }, { text: "Second." }]);
  const store = memorySessionStore();
  const s = await session(a, store, spec([]));
  await s.session.send("one");
  assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
  await s.session.send("two");
  assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
  await s.session.close();
  const replays = traced().filter((l) => l.replayed);
  assert.equal(replays.length, 1, "the second turn's process took the session back from the log");
  const users = p.seen[1].body.input.filter((item) => item.role === "user").map((item) => item.content[0].text);
  assert.deepEqual(users, ["one", "two"], "the second turn's model sees the first");
  assert.ok(p.seen[1].body.input.some((item) => item.role === "assistant" && item.content[0].text === "First."));
});

test("a stop ends the turn interrupted, OpenCode aborting it; the host settles the open turn, and the next message is a plain turn", async () => {
  const started = Promise.withResolvers();
  const slow = { name: "slow", description: "Waits.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: (_args, { signal }) => new Promise((resolve) => { started.resolve(); signal.addEventListener("abort", () => resolve({ text: "stopped", isError: true }), { once: true }); }) };
  const { adapter: a, provider: p } = adapter([{ call: "hands_slow" }, { text: "Again." }]);
  const store = memorySessionStore();
  const s = await session(a, store, spec([slow]));
  await s.session.send("wait");
  await started.promise;
  await s.session.interrupt();
  assert.deepEqual(await s.session.turnEnd(), { status: "interrupted" });
  // The stopped turn is open (no end is written for it): the host settles it, as serve does after a person's stop.
  assert.equal(s.session.state, "open_turn");
  await s.session.settleOpenTurn();
  await s.session.send("go on");
  assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
  await s.session.close();
  const last = p.seen.at(-1).body.input;
  assert.ok(!JSON.stringify(last).includes("[Recovery]"), "no recovery note: the settled turn's end is in the log");
});

test("an interrupt mid-turn leaves the turn open in the session (no end is written for it): the host settles it, or the next open resumes it, as codex's does", async () => {
  const started = Promise.withResolvers();
  const slow = { name: "slow", description: "Waits.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: (_args, { signal }) => new Promise((resolve) => { started.resolve(); signal.addEventListener("abort", () => resolve({ text: "stopped", isError: true }), { once: true }); }) };
  const { adapter: a } = adapter([{ call: "hands_slow" }, { text: "Again." }]);
  const store = memorySessionStore();
  const sp = spec([slow], { key: "s-interrupt-open" });
  const s = await session(a, store, sp);
  await s.session.send("wait");
  await started.promise;
  await s.session.interrupt();
  const ended = await s.session.turnEnd();
  const turns = transcriptOf(foldSession(sp.key, await store.read(sp.key))).filter((r) => r.data?.type === "turn").map((r) => r.data.status);
  await s.session.close();
  assert.deepEqual({ ended, state: s.session.state, turns }, { ended: { status: "interrupted" }, state: "open_turn", turns: [] }, "the interrupted turn is open, with no end in the session's records");
});

test("a process killed mid-turn, inside a never call: the next process takes the session back from the log, reports the call, never runs it again, and the turn completes", async () => {
  const started = Promise.withResolvers();
  let runs = 0;
  const charge = { name: "charge", description: "Charges a card.", inputSchema: { type: "object", properties: { cents: { type: "number" } } }, replay: "never", call: (_args, { signal }) => new Promise((resolve) => { runs += 1; started.resolve(); signal.addEventListener("abort", () => resolve({ text: "cut", isError: true }), { once: true }); }) };
  const { adapter: a, provider: p, traced } = adapter([{ call: "hands_charge", args: { cents: 500 }, callId: "call_charge" }, { text: "Checked: the charge may have gone through." }]);
  const store = memorySessionStore();
  const s1 = await session(a, store, spec([charge]));
  const key = `s-${n}`;
  await s1.session.send("Charge 500.");
  await started.promise;
  // The crash: a newer process takes the session (the old writer is fenced), and OpenCode's process dies with the old one.
  const writer = await store.open(key);
  const pid = traced().find((l) => l.method === "POST" && l.path.endsWith("/prompt_async"))?.pid;
  assert.ok(pid, "OpenCode's process answered the prompt");
  process.kill(-pid, "SIGKILL");
  await s1.session.close();

  const s2 = await session(a, store, spec([charge]), writer);
  assert.equal(s2.session.state, "open_turn", "the cut turn is owed a recovery");
  await s2.session.recover();
  assert.deepEqual(await s2.session.turnEnd(), { status: "completed" });
  await s2.session.close();
  assert.equal(runs, 1, "the never call ran once");
  assert.ok(traced().some((l) => l.replayed), "OpenCode took the session back from the log");
  const input = JSON.stringify(p.seen.at(-1).body.input);
  assert.match(input, /Charge 500\./, "the restored session holds the user's message");
  assert.match(input, /\[Recovery\]/, "the model is told the turn was cut");
  assert.match(input, /charge.*call_charge.*interrupted before it reported a result\. It is not safe to repeat/s);
  const state = foldSession(key, await store.read(key));
  assert.equal(state.effects.get("tool:call_charge").error?.interrupted, true);
});

test("twenty follow-ups, each in a new OpenCode process that took the session back from the records: every drive's event stream opens at the first try", { timeout: 240_000 }, async (t) => {
  const said = [];
  const { adapter: a, traced } = adapter(Array.from({ length: 20 }, (_, i) => ({ text: `Answer ${i + 1}.` })), { options: { log: (message) => said.push(message) } });
  const store = memorySessionStore();
  const s = await session(a, store, spec([]));
  const ends = [];
  for (let i = 1; i <= 20; i++) {
    await s.session.send(`Message ${i}.`);
    ends.push((await s.session.turnEnd()).status);
  }
  await s.session.close();
  const reopened = said.filter((m) => m.includes("event stream is opened again")).length;
  t.diagnostic(`${ends.filter((e) => e === "completed").length}/20 drives completed; ${reopened} event streams opened again`);
  assert.deepEqual(ends, Array(20).fill("completed"));
  assert.equal(traced().filter((l) => l.replayed).length, 19, "every drive after the first took the session back with /sync/replay");
  assert.equal(reopened, 0);
  assert.equal(s.events.filter((e) => e.type === "text").map((e) => e.delta).join(" "), Array.from({ length: 20 }, (_, i) => `Answer ${i + 1}.`).join(" "));
});

test("new and restored sessions wait for the verified project and server.connected", { timeout: 30_000 }, async (t) => {
  let gates;
  const gate = createServer((req, res) => {
    const hold = req.method === "POST" && gates?.get(req.url);
    if (!hold) return res.writeHead(404).end();
    gates.delete(req.url);
    hold.resolve(() => res.writeHead(204).end());
  });
  await new Promise((resolve) => gate.listen(0, "127.0.0.1", resolve));
  let target;
  let frame;
  let requests = [];
  const outgoing = channel("http.client.request.start");
  const observe = ({ request }) => {
    if (request.getHeader("host") === target) requests.push([request.method, request.path]);
  };
  outgoing.subscribe(observe);
  const fixture = adapter([{ text: "First." }, { text: "Again." }], {
    standInEnv: {
      FAKE_OPENCODE_GATE_STARTUP: "1",
      FAKE_OPENCODE_TURN_GATE_ORIGIN: `http://127.0.0.1:${gate.address().port}`,
    },
    options: { log(message, fields) {
      if (message === "opencode: OpenCode listens") target = new URL(fields.url).host;
      if (message === "opencode: an event that is not JSON was skipped") frame.resolve();
    } },
  });
  let s;
  t.after(async () => {
    outgoing.unsubscribe(observe);
    gate.closeAllConnections();
    await Promise.all([s?.session.close(), new Promise((resolve) => gate.close(resolve))]);
  });
  s = await session(fixture.adapter, memorySessionStore(), spec([]));
  const projectProbes = [["GET", "/path"], ["GET", "/api/location"]];
  for (const [index, path] of ["/session", "/sync/replay"].entries()) {
    const project = Promise.withResolvers();
    const connected = Promise.withResolvers();
    frame = Promise.withResolvers();
    gates = new Map([["/project", project], ["/connected", connected]]);
    requests = [];
    await s.session.send(`Message ${index + 1}.`);
    const releaseProject = await project.promise;
    assert.deepEqual(requests, projectProbes);
    releaseProject();
    const [releaseConnected] = await Promise.all([connected.promise, frame.promise]);
    // Let requests enabled by the SSE headers or marker reach the HTTP client's request start.
    await new Promise(setImmediate);
    assert.deepEqual(requests, [...projectProbes, ["GET", "/event"]]);
    assert.equal(fixture.provider.seen.length, index);
    releaseConnected();
    assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
    assert.deepEqual(requests[3], ["POST", path]);
    assert.equal(fixture.provider.seen.length, index + 1);
    assert.equal(s.booked.length, index + 1);
  }
});

test("an event stream that does not open is opened again and the turn completes; one that never opens fails the drive by name", { timeout: 60_000 }, async () => {
  const said = [];
  const once = adapter([{ text: "Late but here." }], { standInEnv: { FAKE_OPENCODE_STALL_EVENTS: "1" }, options: { eventConnectMs: 500, log: (message) => said.push(message) } });
  const s1 = await session(once.adapter, memorySessionStore(), spec([]));
  await s1.session.send("hi");
  assert.deepEqual(await s1.session.turnEnd(), { status: "completed" });
  await s1.session.close();
  // The stand-in stalls the first stream alone (by count, FAKE_OPENCODE_STALL_EVENTS=1). A later stream that opens slower
  // than the 500 ms window under load is opened again too, so the reopen is counted at least once, never exactly.
  assert.ok(said.filter((m) => m.includes("event stream is opened again")).length >= 1, JSON.stringify(said));
  assert.equal(once.traced().filter((l) => l.stalled).length, 1, "the one stalled stream is the stand-in's first");

  const never = adapter([{ text: "never" }], { standInEnv: { FAKE_OPENCODE_STALL_EVENTS: "3" }, options: { eventConnectMs: 500 } });
  const s2 = await session(never.adapter, memorySessionStore(), spec([]));
  await s2.session.send("hi");
  const ended = await s2.session.turnEnd();
  await s2.session.close();
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /OpenCode's event stream did not open 3 times \(no server\.connected within 500 ms\)/);
  assert.equal(never.provider.seen.length, 0, "nothing was asked of the model");
});

test("a session closed while OpenCode's event stream has not opened yet stops at once: nothing is left waiting", { timeout: 60_000 }, async () => {
  // The stream never answers, and its tries wait long: close comes in the middle of the first.
  const { adapter: a, traced } = adapter([{ text: "never" }], { standInEnv: { FAKE_OPENCODE_STALL_EVENTS: "3" }, options: { eventConnectMs: 30_000 } });
  const s = await session(a, memorySessionStore(), spec([]));
  await s.session.send("hi");
  for (let i = 0; !traced().some((l) => l.stalled); i++) {
    assert.ok(i < 200, "the stand-in got the stream's request");
    await sleep(25);
  }
  const closed = await Promise.race([s.session.close().then(() => "closed"), sleep(10_000).then(() => "still waiting after 10 s")]);
  assert.equal(closed, "closed");
  const ended = await Promise.race([s.session.turnEnd(), sleep(5_000).then(() => "no end")]);
  assert.equal(ended.status, "interrupted", JSON.stringify(ended));
});

test("an answer given while the event stream was down reaches the session when it is opened again: the text, then the turn's end", { timeout: 60_000 }, async () => {
  const said = [];
  const { adapter: a, traced } = adapter([{ text: "Said while no one listened." }], { standInEnv: { FAKE_OPENCODE_DROP_EVENTS_IN_TURN: "1" }, options: { log: (message) => said.push(message) } });
  const s = await session(a, memorySessionStore(), spec([]));
  await s.session.send("hi");
  assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
  await s.session.close();
  assert.ok(traced().some((l) => l.dropped), "the stand-in dropped the stream mid-turn");
  assert.ok(said.some((m) => m.includes("event stream is opened again")), "the stream was opened again");
  assert.equal(s.events.filter((e) => e.type === "text").map((e) => e.delta).join(""), "Said while no one listened.", "the answer's text reached the session");
});

test("an event stream that runs out of tries before any turn fails the next turn at once, naming it, and the drive ends with OpenCode and its servers closed", { timeout: 60_000 }, async (t) => {
  // The stream says server.connected, ends, then answers 503 while the drive mirrors its new session: no turn exists yet.
  const said = [];
  const { adapter: a, provider: p, traced } = adapter([{ text: "never" }], { standInEnv: { FAKE_OPENCODE_EVENTS_GONE: "3000" }, options: { log: (message, fields) => said.push({ message, ...fields }) } });
  const s = await session(a, memorySessionStore(), spec([]));
  // A turn that never ends leaves its drive waiting: the test closes it whatever happens.
  t.after(() => s.session.close().catch(() => {}));
  await s.session.send("hi");
  const ended = await Promise.race([s.session.turnEnd(), sleep(10_000).then(() => "no end after 10 s")]);
  assert.equal(ended.status, "failed", JSON.stringify(ended));
  assert.equal(ended.error, "OpenCode's event stream did not open 3 times (opencode: OpenCode's event stream answered 503)", "its last two tries were answered 503");
  assert.equal(p.seen.length, 0, "nothing reached the model");
  assert.ok(!traced().some((l) => l.path?.endsWith("/prompt_async")), "the message was never sent to OpenCode");
  const closed = await Promise.race([s.session.close().then(() => "closed"), sleep(10_000).then(() => "still waiting after 10 s")]);
  assert.equal(closed, "closed");
  const pid = traced().find((l) => l.pid)?.pid;
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "OpenCode's process is gone");
  const mcp = said.find((l) => l.message === "opencode: OpenCode listens")?.mcp;
  assert.ok(mcp, "the adapter said where its MCP server listened");
  await assert.rejects(fetch(mcp, { method: "POST" }), "the adapter's MCP server is closed");
});

test("a message OpenCode refuses ends the turn failed with OpenCode's own status and reason", { timeout: 60_000 }, async () => {
  const { adapter: a, provider: p } = adapter([{ text: "never" }], { standInEnv: { FAKE_OPENCODE_REJECT_PROMPT: "1" } });
  const s = await session(a, memorySessionStore(), spec([]));
  await s.session.send("hi");
  const ended = await s.session.turnEnd();
  await s.session.close();
  assert.equal(ended.status, "failed");
  assert.match(ended.error, /OpenCode refused the message \(400\): .*agent hands is not configured/);
  assert.equal(p.seen.length, 0, "nothing reached the model");
});

/** What the model was asked in each request: the user messages' text, in order. */
const userTexts = (p) => p.seen.flatMap((r) => r.body.input.filter((i) => i.role === "user").flatMap((i) => (Array.isArray(i.content) ? i.content.map((c) => c.text) : [String(i.content)])));
const folded = async (store, key) => foldSession(key, await store.read(key));
/** The follow-up "and now?" after a stopped "go", as it is placed and sent: the stopped prompt, its line, then its own. */
const CARRIED = "go\n\n(The message above was stopped before any work on it began.)\n\nand now?";

test("a turn its session interrupted (a stop OpenCode did not end) is open to the next process; settled, it ends interrupted, sends nothing and stays ended, and the next message is a turn of its own", { timeout: 60_000 }, async () => {
  const started = Promise.withResolvers();
  const slow = { name: "slow", description: "Waits.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: (_args, { signal }) => new Promise((_resolve, reject) => { started.resolve(); signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }); }) };
  const store = memorySessionStore();
  const sp = spec([slow], { key: "s-stop-open" });
  // OpenCode answers the abort and does not end the turn: the adapter halts the drive, and no end is written.
  const { adapter: first } = adapter([{ call: "hands_slow" }], { standInEnv: { FAKE_OPENCODE_IGNORE_ABORT: "1" } });
  const a = await session(first, store, sp);
  await a.session.send("wait");
  await started.promise;
  const ending = a.session.turnEnd();
  await a.session.interrupt();
  assert.equal((await ending).status, "interrupted");
  await a.session.close();

  const { adapter: next, provider: nextModel } = adapter([{ text: "Here." }]);
  const b = await session(next, store, sp);
  assert.equal(b.session.state, "open_turn", "the stopped turn is open to the next process");
  await b.session.settleOpenTurn();
  assert.equal(b.session.state, "idle");
  await b.session.send("and now?");
  assert.equal((await b.session.turnEnd()).status, "completed");
  await b.session.close();
  assert.ok(!JSON.stringify(nextModel.seen.map((r) => r.body.input)).includes("[Recovery]"), "the stopped turn is not resumed: no recovery note");

  const { adapter: later } = adapter([]);
  const c = await session(later, store, sp);
  assert.equal(c.session.state, "idle", "settled for good: no open turn for the process after");
  await c.session.close();
});

test("an opencode turn stopped before its prompt was placed: settled, its prompt stays in the conversation: a later open finds no open turn and writes no second end, and the next message's turn carries it", { timeout: 60_000 }, async () => {
  const store = memorySessionStore();
  const sp = spec([], { key: "s-stop-early" });
  const { adapter: first } = adapter([]);
  const a = await session(first, store, sp);
  await a.session.send("go");
  // The stop lands at once: before the drive has started OpenCode and placed the prompt.
  const ending = a.session.turnEnd();
  await a.session.interrupt();
  assert.equal((await ending).status, "interrupted");
  await a.session.close();
  const stopped = await folded(store, sp.key);
  const go = stopped.submissions.find((x) => x.text === "go");
  assert.ok(go && !stopped.placed.has(go.id), "setup: the stop landed before the prompt was placed");

  const { adapter: next, provider: nextModel } = adapter([{ text: "unused" }]);
  const b = await session(next, store, sp);
  assert.equal(b.session.state, "open_turn", "setup: the stopped turn is open to the next process");
  await b.session.settleOpenTurn();
  const pendingAfterSettle = pendingSubmissions(await folded(store, sp.key)).map((x) => x.text);
  await b.session.close();

  // The process after it: serve's open settles a stopped turn it finds open, as here.
  const { adapter: later, provider: laterModel } = adapter([{ text: "Now." }]);
  const c = await session(later, store, sp);
  const laterOpen = c.session.state;
  if (c.session.state === "open_turn") await c.session.settleOpenTurn();
  const ends = transcriptOf(await folded(store, sp.key)).filter((r) => r.data?.type === "turn").map((r) => r.data.status);
  await c.session.send("and now?");
  assert.equal((await c.session.turnEnd()).status, "completed");
  await c.session.close();
  const ended = await folded(store, sp.key);
  const placed = ended.submissions.filter((x) => ended.placed.has(x.id)).map((x) => x.text);
  assert.deepEqual(
    { pendingAfterSettle, laterOpen, ends, placed, modelSaw: [...userTexts(nextModel), ...userTexts(laterModel)] },
    { pendingAfterSettle: [], laterOpen: "idle", ends: ["interrupted"], placed: [CARRIED], modelSaw: [CARRIED] },
    "the stopped turn's prompt is withdrawn at its settle and carried: no later open finds it open or ends it again, and the next message's turn has it first",
  );
});

test("an opencode turn stopped before its prompt was placed, then a message in the same process: the session reads open_turn after the stop, and the message's turn carries the stopped prompt", { timeout: 60_000 }, async () => {
  const store = memorySessionStore();
  const sp = spec([], { key: "s-stop-early-here" });
  const { adapter: a, provider: p } = adapter([{ text: "Now." }]);
  const s = await session(a, store, sp);
  await s.session.send("go");
  // The stop lands at once: before the drive has started OpenCode and placed the prompt.
  const ending = s.session.turnEnd();
  await s.session.interrupt();
  assert.equal((await ending).status, "interrupted");
  const stopped = await folded(store, sp.key);
  const go = stopped.submissions.find((x) => x.text === "go");
  assert.ok(go && !stopped.placed.has(go.id), "setup: the stop landed before the prompt was placed");
  // As serve's stop does: a turn the session still holds open after the interrupt is settled there.
  const afterStop = s.session.state;
  if (s.session.state === "open_turn") await s.session.settleOpenTurn();
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  const ended = await folded(store, sp.key);
  const placed = ended.submissions.filter((x) => ended.placed.has(x.id)).map((x) => x.text);
  assert.deepEqual(
    { afterStop, pending: pendingSubmissions(ended).map((x) => x.text), placed, modelSaw: userTexts(p) },
    { afterStop: "open_turn", pending: [], placed: [CARRIED], modelSaw: [CARRIED] },
    "the stopped prompt never runs on its own: the stop leaves the turn open to settle, and the next message's turn carries it",
  );
});

test("a host tool's result past the host's bound reaches OpenCode cut there, saying so, and its end is flagged truncated", { timeout: 60_000 }, async () => {
  const BOUND = 120_000;
  const whole = "x".repeat(130_000);
  const big = { name: "big", description: "Reads a big file.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => ({ text: whole }) };
  const { adapter: a, provider: p } = adapter([{ call: "hands_big", callId: "call_big" }, { text: "Read it." }]);
  const store = memorySessionStore();
  const s = await session(a, store, spec([big]));
  await s.session.send("Read the big file.");
  assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
  await s.session.close();
  const ended = s.events.find((e) => e.type === "tool_end" && e.name === "big");
  assert.equal(ended?.truncated, true, "the host hears the call's end flagged truncated");
  // What OpenCode handed the model: the call's output in the next request, within the bound, ending with where it was cut.
  const output = p.seen.at(-1).body.input.find((i) => i.type === "function_call_output" && i.call_id === "call_big")?.output;
  const text = typeof output === "string" ? output : JSON.stringify(output);
  assert.ok(text.length <= BOUND + 200, `${text.length} characters reached the model`);
  assert.match(text, /\[cut at \d+ of 130000 characters\]/);
});

test("a turn that starts while the event stream is down ends when OpenCode goes idle: the reopened stream's status check reads it busy", { timeout: 60_000 }, async () => {
  // The stream ends as the turn starts, before its busy status; the model's answer takes 1.5 s, so the stream is open again
  // (and OpenCode's status says busy) well before the turn goes idle.
  const { adapter: a } = adapter([async () => { await sleep(1_500); return { text: "Done." }; }], { standInEnv: { FAKE_OPENCODE_DROP_BUSY: "1" } });
  const s = await session(a, memorySessionStore(), spec([]));
  await s.session.send("go");
  const ended = await Promise.race([s.session.turnEnd(), sleep(10_000).then(() => "no end within 10 s")]);
  await s.session.close();
  assert.deepEqual(ended, { status: "completed" }, "the turn ends when OpenCode goes idle");
});

test("a host tool still running when OpenCode goes away settles before the drive ends: its real result is in, and it never runs twice at once", { timeout: 60_000 }, async () => {
  const order = [];
  let active = 0;
  let most = 0;
  // A safe tool that takes 1.5 s and does not stop when its signal aborts (as a write already under way would not).
  const slow = { name: "slow", description: "Takes a while.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => {
    active += 1;
    most = Math.max(most, active);
    await sleep(1_500);
    active -= 1;
    order.push("tool finished");
    return { text: "slow done" };
  } };
  // OpenCode's process exits once the call has reached the MCP server.
  const { adapter: a } = adapter([{ call: "hands_slow" }, { text: "After." }], { standInEnv: { FAKE_OPENCODE_EXIT_AFTER_CALL: "slow" } });
  const s = await session(a, memorySessionStore(), spec([slow]));
  await s.session.send("go");
  await s.session.turnEnd();
  order.push("turn ended");
  await s.session.send("again");
  await Promise.race([s.session.turnEnd(), sleep(20_000)]);
  await s.session.close();
  assert.deepEqual(order.slice(0, 2), ["tool finished", "turn ended"], "the drive ends after the call it started has settled");
  assert.equal(most, 1, "the tool never runs twice at once");
});

test("a drive whose MCP server cannot listen closes the model proxy it opened, and its turn fails", { timeout: 60_000 }, async (t) => {
  const http = await import("node:http");
  const listen = http.Server.prototype.listen;
  const servers = [];
  t.after(() => {
    http.Server.prototype.listen = listen;
    for (const server of servers) if (server.listening) server.close();
  });
  const s = await session(adapter([]).adapter, memorySessionStore(), spec([]));
  // The drive's first server (the model proxy) listens; its second (the MCP server) fails to.
  http.Server.prototype.listen = function (...args) {
    servers.push(this);
    if (servers.length !== 2) return listen.apply(this, args);
    process.nextTick(() => this.emit("error", Object.assign(new Error("listen EADDRINUSE: address already in use"), { code: "EADDRINUSE" })));
    return this;
  };
  await s.session.send("go");
  const ended = await s.session.turnEnd();
  http.Server.prototype.listen = listen;
  await s.session.close();
  assert.equal(ended.status, "failed");
  assert.deepEqual(servers.map((server) => server.listening), [false, false], "nothing the failed start opened is left listening");
});

test("an opencode turn whose stop lands while send() is still recording the prompt: the session reads open_turn after it, and the next message's turn carries the stopped prompt", { timeout: 60_000 }, async () => {
  const store = memorySessionStore();
  const sp = spec([], { key: "s-abort-submit" });
  // The session's writer, with the prompt's submission held at its append until the test lets it go.
  const inner = await store.open(sp.key);
  let held;
  const reached = new Promise((resolve) => { held = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (records.some((r) => r.kind === "kernel.submission" && r.data?.text === "go")) { held(); await gate; }
    return inner.append(records);
  } };
  const { adapter: a, provider: p } = adapter([{ text: "Now." }]);
  const s = await session(a, store, sp, writer);
  const sending = s.session.send("go");
  await reached;
  // The stop lands while the prompt is being recorded: no turn is running yet.
  await s.session.interrupt();
  release();
  await sending;
  assert.equal((await s.session.turnEnd()).status, "interrupted");
  const stopped = await folded(store, sp.key);
  const go = stopped.submissions.find((x) => x.text === "go");
  assert.ok(go && !stopped.placed.has(go.id), "setup: the stopped prompt was recorded and never placed");
  // As serve's stop does: a turn the session still holds open after the stop is settled.
  const afterStop = s.session.state;
  if (s.session.state === "open_turn") await s.session.settleOpenTurn();
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  const ended = await folded(store, sp.key);
  const placed = ended.submissions.filter((x) => ended.placed.has(x.id)).map((x) => x.text);
  assert.deepEqual(
    { afterStop, pending: pendingSubmissions(ended).map((x) => x.text), placed, modelSaw: userTexts(p) },
    { afterStop: "open_turn", pending: [], placed: [CARRIED], modelSaw: [CARRIED] },
    "a stop during the prompt's record leaves the turn open to settle, and the stopped prompt never runs on its own: the next message's turn carries it",
  );
});

test("instructions past what one environment string may hold (128 KiB on Linux) reach OpenCode: its config is a file, not an environment variable", { timeout: 60_000 }, async () => {
  const big = `Answer briefly.\n${"x".repeat(140 * 1024)}`;
  const { adapter: a, provider: p } = adapter([{ text: "Done." }]);
  const s = await session(a, memorySessionStore(), spec([], { system: [big] }));
  await s.session.send("go");
  const ended = await s.session.turnEnd();
  await s.session.close();
  assert.deepEqual(ended, { status: "completed" }, "the drive runs with the instructions whole");
  assert.ok(JSON.stringify(p.seen[0]?.body.input ?? []).includes("x".repeat(1024)), "the model was given them");
});

test("OpenCode's process holds no session key in its environment: the config, with the model proxy's and the MCP server's keys, is a file only its user reads (0600)", { timeout: 60_000 }, async () => {
  const started = Promise.withResolvers();
  const go = Promise.withResolvers();
  const wait = { name: "wait", description: "Waits.", inputSchema: { type: "object", properties: {} }, replay: "safe", call: async () => { started.resolve(); await go.promise; return { text: "waited" }; } };
  const { adapter: a, traced } = adapter([{ call: "hands_wait" }, { text: "Done." }]);
  const s = await session(a, memorySessionStore(), spec([wait]));
  await s.session.send("go");
  await started.promise;
  const pid = traced().find((line) => typeof line.pid === "number")?.pid;
  const environ = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  const named = (name) => environ.find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
  const file = named("OPENCODE_CONFIG");
  // Read while the drive runs: its private directories go with it.
  const mode = file ? statSync(file).mode & 0o777 : undefined;
  go.resolve();
  await s.session.turnEnd();
  await s.session.close().catch(() => {});
  assert.deepEqual({ content: named("OPENCODE_CONFIG_CONTENT") !== undefined, file: typeof file === "string" }, { content: false, file: true }, "the config is a file OPENCODE_CONFIG names, not the environment's");
  assert.equal(mode, 0o600, "only OpenCode's user reads it");
});

test("a stream opened again after OpenCode took the prompt but before its turn started does not end the turn: it ends with OpenCode's answer", { timeout: 60_000 }, async () => {
  // The stream ends as the prompt is taken, and the turn starts 1.5 s later: the reopened stream finds OpenCode idle,
  // the prompt recorded, and no answer yet.
  const { adapter: a, provider: p } = adapter([{ text: "Done." }], { standInEnv: { FAKE_OPENCODE_SLOW_START: "1500" } });
  const s = await session(a, memorySessionStore(), spec([]));
  await s.session.send("go");
  const ended = await Promise.race([s.session.turnEnd(), sleep(15_000).then(() => "no end within 15 s")]);
  const asked = p.seen.length;
  const said = s.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
  await s.session.close();
  assert.deepEqual({ ended, asked, said }, { ended: { status: "completed" }, asked: 1, said: "Done." }, "the turn ends once OpenCode has answered it");
});

test("a key the provider refuses (401) ends the opencode turn with an error that reads in plain words, as codex's does: the key, and where to set it", { timeout: 60_000 }, async () => {
  // The provider answers 401, as OpenAI does for a wrong key; the pinned build records it as an APIError with the
  // provider's message and statusCode 401.
  const refusing = openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "provider-secret" },
    price: () => 0,
    sessionsDir: join(scratch(), "sessions"),
    standIn: { command: process.execPath, args: [FAKE] },
    fetch: async () => new Response(JSON.stringify({ error: { message: "Incorrect API key provided: not-a-se**********.", type: "invalid_request_error", code: "invalid_api_key" } }), { status: 401, headers: { "content-type": "application/json" } }),
  });
  const s = await session(refusing, memorySessionStore(), spec([]));
  await s.session.send("go");
  const ended = await s.session.turnEnd();
  await s.session.close();
  assert.equal(ended.status, "failed");
  const words = keyRefusal(ended.error, { who: "OpenAI", field: "OPENAI_API_KEY", saved: true }) ?? "";
  assert.match(words, /^OpenAI refused OPENAI_API_KEY \(401: Incorrect API key provided.*\): set it where AgentRun starts, or save it in Settings \u2192 Model keys\.$/, `the turn's error: ${ended.error}`);
});

test("a crash after a long prompt was placed, before OpenCode recorded it: the recovery sends the whole prompt, as codex does, not its first 1,500 characters", { timeout: 60_000 }, async () => {
  const { openDrive } = await import("@parcha/agentrun-kernel/kernel");
  const { placeSubmissions } = await import("@parcha/agentrun-kernel/process");
  // The first process places the prompt, then dies before OpenCode's message is mirrored: no OpenCode session holds it.
  const recovered = async (key, prompt) => {
    const store = memorySessionStore();
    const drive = await openDrive({ writer: await store.open(key), signal: new AbortController().signal });
    await drive.submit({ id: "p1", kind: "prompt", text: prompt });
    await placeSubmissions(drive, drive.pending());
    const { adapter: a, provider: p } = adapter([{ text: "Recovered." }]);
    const s = await session(a, store, spec([], { key }));
    assert.equal(s.session.state, "open_turn", "setup: the placed prompt's turn is open to the next process");
    await s.session.recover();
    assert.deepEqual(await s.session.turnEnd(), { status: "completed" });
    await s.session.close();
    return userTexts(p).join("\n");
  };
  // The control: a short lost prompt reaches the model whole, with the note.
  const short = await recovered("s-lost-short", "Count the invoices.");
  assert.deepEqual([short.includes("Count the invoices."), short.includes("[Recovery]")], [true, true], `a short lost prompt and the note: ${short}`);
  const long = `Read the brief below, then follow its last line.\n${"The brief goes on. ".repeat(100)}\nThe last line: reply with MARKER-AFTER-1500.`;
  const sent = await recovered("s-lost-long", long);
  assert.match(sent, /reply with MARKER-AFTER-1500\./, "the long lost prompt's end reaches the model");
});

// A provider that stops an answer on its content filter (an OpenAI Responses stream that ends `response.incomplete` with
// `incomplete_details.reason: "content_filter"`), as codex's and claude-agent's do (#1600): the session's model proxy
// reads the stop in the answer it passes and the drive ends the turn at once, failed with the kernel's content-filter
// text, so OpenCode never asks for the refused answer again. Through OpenAI's API (each event named on its own `event:`
// line) and through a gateway that sends each event as its data alone (LiteLLM).
const FILTERED = "content_filter: the model provider stopped this answer";
const filterUsage = { input_tokens: 12, output_tokens: 0 };
const filterRequest = { kind: "agent", label: "filtered", system: [], user: "What is 2 plus 2?", schema: { type: "object", required: ["answer"], properties: { answer: { type: "string" } } }, tools: [] };
/** `text` in pieces of at most 4 KiB, then `end`, each event named on its own line (`named`) or its data alone. */
const filterStream = (text, end, named) => {
  const pieces = text ? text.match(/[\s\S]{1,4096}/g) : [""];
  const events = [...pieces.map((delta) => ({ type: "response.output_text.delta", item_id: "m_0", output_index: 0, content_index: 0, delta })), end];
  return `${events.map((e) => `${named ? `event: ${e.type}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join("")}data: [DONE]\n\n`;
};
/** The adapter of `adapter()` on a provider that answers every request with `text` then `end`; `sent` lists the requests. */
function filteringAdapter(end, sent, text = "", named = true) {
  const dir = scratch();
  const trace = join(dir, "trace.jsonl");
  writeFileSync(trace, "");
  const fetch = async (url) => {
    sent.push(String(url));
    return new Response(filterStream(text, end, named), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return openCodeAdapter({
    model: "gpt-test",
    provider: { origin: "https://provider.invalid", credential: () => "provider-secret" },
    price: (_model, usage) => (usage.input + usage.output + usage.cacheRead) / 1e6,
    sessionsDir: join(dir, "sessions"),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_OPENCODE_TRACE: trace } },
    fetch,
  });
}
/** The node's outcome on that provider: its error, or what it delivered. */
const filteredOutcome = (end, sent, text, named, maxTurns = 3) =>
  createHarnessRunner(filteringAdapter(end, sent, text, named), { store: memorySessionStore(), tools: [], maxTurns })(filterRequest).then((record) => ({ delivered: record }), (error) => error);
const longEnd = () => ({ type: "response.incomplete", response: { id: "resp_1", object: "response", status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [{ type: "reasoning", id: "rs_1", encrypted_content: "e".repeat(100 * 1024) }], usage: filterUsage } });

test("opencode: a provider that stops the answer on its content filter (response.incomplete, reason content_filter) ends the turn at once: failed with the content-filter text, after one request", { timeout: 60_000 }, async () => {
  const sent = [];
  const outcome = await filteredOutcome({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: filterUsage } }, sent, "", true);
  assert.deepEqual([outcome?.message, sent.filter((url) => url.endsWith("/responses")).length], [FILTERED, 1], `failed with the content-filter text, after one request: ${JSON.stringify(outcome?.message ?? outcome)}`);
});

test("opencode: a long answer whose final event is longer than the model proxy keeps of it (encrypted reasoning past 64 KiB), the stop early in it: the turn still ends at once, after one request", { timeout: 60_000 }, async () => {
  const sent = [];
  const outcome = await filteredOutcome(longEnd(), sent, "w".repeat(70 * 1024), true);
  assert.deepEqual([outcome?.message, sent.filter((url) => url.endsWith("/responses")).length], [FILTERED, 1], `failed with the content-filter text, after one request: ${JSON.stringify(outcome?.message ?? outcome)}`);
});

test("opencode: the same long answer through a gateway that sends each event as its data alone (no event: lines, as LiteLLM does): the turn still ends at once, after one request", { timeout: 60_000 }, async () => {
  const sent = [];
  const outcome = await filteredOutcome(longEnd(), sent, "w".repeat(70 * 1024), false);
  assert.deepEqual([outcome?.message, sent.filter((url) => url.endsWith("/responses")).length], [FILTERED, 1], `failed with the content-filter text, after one request: ${JSON.stringify(outcome?.message ?? outcome)}`);
});

test("opencode: a short answer the provider stops on its content filter, through a gateway that sends each event as its data alone: the turn ends at once, after one request", { timeout: 60_000 }, async () => {
  const sent = [];
  const outcome = await filteredOutcome({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "content_filter" }, usage: filterUsage } }, sent, "", false);
  assert.deepEqual([outcome?.message, sent.filter((url) => url.endsWith("/responses")).length], [FILTERED, 1], `failed with the content-filter text, after one request: ${JSON.stringify(outcome?.message ?? outcome)}`);
});

test("opencode, a guard: an answer cut at its output limit (response.incomplete, reason max_output_tokens) is no content-filter stop", { timeout: 60_000 }, async () => {
  const sent = [];
  const outcome = await filteredOutcome({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, usage: filterUsage } }, sent, "", true, 2);
  assert.notEqual(outcome?.message, FILTERED, "not read as a content-filter stop");
});

// OpenAI's refusal on a safety policy (cyber_policy, bio_policy: the kernel's PROVIDER_REFUSAL_CODES), on a stream that
// ends response.failed: read as codex's policy reads it (the kernel's responsesFiltered), so the turn ends in the
// content-filter text, never in OpenAI's words, after one request.
for (const code of ["cyber_policy", "bio_policy"]) {
  test(`opencode: a stream that ends response.failed with OpenAI's ${code} refusal ends the turn at once: failed with the content-filter text, after one request`, { timeout: 60_000 }, async () => {
    const sent = [];
    const outcome = await filteredOutcome({ type: "response.failed", response: { id: "resp_1", object: "response", status: "failed", error: { code, message: "This content was flagged. Apply for an access program before retrying." }, incomplete_details: null, usage: null } }, sent, "", true);
    assert.deepEqual([outcome?.message, sent.filter((url) => url.endsWith("/responses")).length], [FILTERED, 1], `failed with the content-filter text, after one request: ${JSON.stringify(outcome?.message ?? outcome)}`);
  });
}

/** The session's writer, held at the first append `match` picks (it gets each record and the prompts' submission ids by
 *  their text) until the test lets it go. */
function holdingWriter(inner, match) {
  const ids = new Map();
  let held;
  const reached = new Promise((resolve) => { held = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let done = false;
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    for (const r of records) if (r.kind === "kernel.submission" && typeof r.data?.text === "string") ids.set(r.data.text, r.data.id);
    if (!done && records.some((r) => match(r, ids))) { done = true; held(); await gate; }
    return inner.append(records);
  } };
  return { writer, reached, release };
}
/** The intent of the placement of the prompt that says `text`. */
const placing = (text) => (r, ids) => r.kind === "kernel.start" && Array.isArray(r.data?.placed) && r.data.placed.includes(ids.get(text));
/** The journal batch that writes a prompt's send mark: its id in PROMPT_STREAM, written just before it is sent. */
const marking = (r) => r.kind === "kernel.start" && JSON.stringify(r.data ?? {}).includes("opencode.prompt");

test("an opencode turn whose stop lands after its prompt was placed and before OpenCode was sent it: the session reads open_turn, and its settle carries the placed prompt into the next message's turn", { timeout: 60_000 }, async () => {
  const store = memorySessionStore();
  const sp = spec([], { key: "s-placed-unsent" });
  const { writer, reached, release } = holdingWriter(await store.open(sp.key), placing("go"));
  const { adapter: a, provider: p } = adapter([{ text: "Now." }]);
  const s = await session(a, store, sp, writer);
  await s.session.send("go");
  await reached;
  // The stop lands while the prompt's placement is being written: once placed, OpenCode is never sent it.
  const stopping = s.session.interrupt();
  release();
  await stopping;
  assert.equal((await s.session.turnEnd()).status, "interrupted");
  const stopped = await folded(store, sp.key);
  const go = stopped.submissions.find((x) => x.text === "go");
  assert.ok(go && stopped.placed.has(go.id), "setup: the stopped prompt was placed");
  const afterStop = s.session.state;
  if (s.session.state === "open_turn") await s.session.settleOpenTurn();
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  const ended = await folded(store, sp.key);
  const placed = ended.submissions.filter((x) => ended.placed.has(x.id)).map((x) => x.text);
  assert.deepEqual(
    { afterStop, follows: placed.at(-1), modelSaw: userTexts(p) },
    { afterStop: "open_turn", follows: CARRIED, modelSaw: [CARRIED] },
    "the placed prompt OpenCode was never sent is carried into the next message's turn",
  );
});

test("an opencode turn whose stop lands after its prompt's send mark was written: the prompt counts as sent, and the next message's turn does not carry it again", { timeout: 60_000 }, async () => {
  const store = memorySessionStore();
  const sp = spec([], { key: "s-marked" });
  const { writer, reached, release } = holdingWriter(await store.open(sp.key), marking);
  const { adapter: a } = adapter([{ text: "Now." }]);
  const s = await session(a, store, sp, writer);
  await s.session.send("go");
  await reached;
  const stopping = s.session.interrupt();
  release();
  await stopping;
  await s.session.turnEnd();
  if (s.session.state === "open_turn") await s.session.settleOpenTurn();
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  const ended = await folded(store, sp.key);
  const placed = ended.submissions.filter((x) => ended.placed.has(x.id)).map((x) => x.text);
  assert.equal(placed.at(-1), "and now?", "a marked prompt is not carried: marked, maybe sent, is never sent twice");
});

test("an opencode follow-up's own prompt the host names to the settle (`opening`) is withdrawn and never carried: the next message's turn is the person's alone", { timeout: 60_000 }, async () => {
  const store = memorySessionStore();
  const sp = spec([], { key: "s-host-follow-up" });
  const own = "follow-up:s-host-follow-up:follow-up:check";
  // The follow-up's prompt was recorded, and its process died before the harness took it.
  const drive = await openDrive({ writer: await store.open(sp.key), signal: new AbortController().signal });
  await drive.submit({ id: own, kind: "prompt", text: "Summarize the run." });
  const { adapter: a, provider: p } = adapter([{ text: "Now." }]);
  const s = await session(a, store, sp);
  assert.equal(s.session.state, "open_turn", "setup: the follow-up's turn is open");
  await s.session.settleOpenTurn({ opening: own });
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  assert.deepEqual(userTexts(p), ["and now?"], "the person's message alone");
});

test("an opencode prompt a crash left placed and unsent, sent again in the recovery message, then a stop after OpenCode was sent it: the settle does not carry it a second time, and the next message's turn is its own", { timeout: 60_000 }, async () => {
  const { placeSubmissions } = await import("@parcha/agentrun-kernel/process");
  const store = memorySessionStore();
  const sp = spec([], { key: "s-recovered" });
  // The crashed process: the prompt placed, OpenCode never sent it.
  const dead = await openDrive({ writer: await store.open(sp.key), signal: new AbortController().signal });
  await dead.submit({ id: "s1", kind: "prompt", text: "Write five files." });
  await placeSubmissions(dead, dead.pending());
  // The recovery's model request is held until the stop cuts it; the next one answers.
  let held;
  const asked = new Promise((resolve) => { held = resolve; });
  const { adapter: a, provider: p } = adapter([() => { held(); return new Promise(() => {}); }, { text: "Now." }]);
  const s = await session(a, store, sp);
  assert.equal(s.session.state, "open_turn", "setup: the crashed turn is open");
  await s.session.recover();
  await asked;
  await s.session.interrupt();
  await s.session.turnEnd();
  if (s.session.state === "open_turn") await s.session.settleOpenTurn();
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  const texts = userTexts(p);
  assert.match(texts[0] ?? "", /Write five files\./, "setup: the recovery message carried the prompt");
  assert.equal(texts.at(-1), "and now?", `the next message is its own: the prompt is not sent a second time: ${JSON.stringify(texts)}`);
});

test("an opencode second crash in the same open turn: recovery 1 marked and never received, then recovery 2 received, then a stop: the settle does not carry the prompt again, and the next message's turn is its own", { timeout: 60_000 }, async () => {
  const { NativeJournal, placeSubmissions } = await import("@parcha/agentrun-kernel/process");
  const store = memorySessionStore();
  const sp = spec([], { key: "s-recovered-twice" });
  const dead = await openDrive({ writer: await store.open(sp.key), signal: new AbortController().signal });
  await dead.submit({ id: "s1", kind: "prompt", text: "Write five files." });
  await placeSubmissions(dead, dead.pending());
  const journal = new NativeJournal(dead);
  journal.append("opencode.prompt", { submission: "recovery:0", messageID: "msg_recovery_never_received", covers: ["s1"] });
  await journal.flush();
  let held;
  const asked = new Promise((resolve) => { held = resolve; });
  const { adapter: a, provider: p } = adapter([() => { held(); return new Promise(() => {}); }, { text: "Now." }]);
  const s = await session(a, store, sp);
  await s.session.recover();
  await asked;
  await s.session.interrupt();
  await s.session.turnEnd();
  if (s.session.state === "open_turn") await s.session.settleOpenTurn();
  await s.session.send("and now?");
  assert.equal((await s.session.turnEnd()).status, "completed");
  await s.session.close();
  const texts = userTexts(p);
  assert.match(texts[0] ?? "", /Write five files\./, "setup: recovery 2 carried the prompt");
  assert.equal(texts.at(-1), "and now?", `the next message is its own: ${JSON.stringify(texts)}`);
});

test("OpenCode's skills note gives a served skill's description as YAML reads it: a quote in it is a quote, never an escape", async () => {
  const { skillsNote } = await import("../dist/harness-opencode/adapter.js");
  const { servedSkill } = await import("../dist/learn/workflow-draft.js");
  const served = servedSkill('---\nname: refunds\ndescription: Find "refund" policies, then the \\\\ path\n---\nSteps.\n');
  const note = skillsNote([{ name: "refunds", files: { "SKILL.md": served } }]);
  assert.match(note, /^- refunds: Find "refund" policies, then the \\\\ path$/m, note);
});

test("OpenCode's skills note gives a revision skill's description from its own line when the strict reader can't read the whole front matter (a key in a syntax it refuses), as the adapter's check accepted it", async () => {
  const { skillsNote } = await import("../dist/harness-opencode/adapter.js");
  const { learnedFront } = await import("../dist/learn/workflow-draft.js");
  const { skillProblems } = await import("@parcha/agentrun-kernel");
  const md = '---\nname: refunds\ndescription: Find a shop\'s refund policy page\n"license": MIT\n---\nSteps.\n';
  assert.deepEqual(skillProblems([{ name: "refunds", files: { "SKILL.md": md } }]), [], "the adapter's check accepts it");
  assert.equal(learnedFront(md), undefined, "setup: the strict reader can't read it whole");
  assert.match(skillsNote([{ name: "refunds", files: { "SKILL.md": md } }]), /^- refunds: Find a shop's refund policy page$/m);
  // A quoted description line reads without its quotes.
  const quoted = md.replace("description: Find a shop's refund policy page", 'description: "Find a refund page"');
  assert.match(skillsNote([{ name: "refunds", files: { "SKILL.md": quoted } }]), /^- refunds: Find a refund page$/m);
});
