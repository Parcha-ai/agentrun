// A run's GenAI trace (otel/tracer.ts, otel/genai.ts): through the adapter loop, from the session's model port and its
// events, into the SDK's in-memory exporter. A stand-in harness makes two model requests (one with Anthropic's counts, a
// cache read and a cache write; one with OpenAI's, its cache inside its input) and one tool call between them; its trace
// is the golden file fixtures/otel-genai-golden.json: the tree, every name and every attribute. No OTLP endpoint is ever
// reached: the endpoint below only turns tracing on, and the exporter is in memory.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { deserialize, serialize } from "node:v8";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { normalizeUsage } from "@parcha/agentrun-import";
import { ROUTE_ORIGIN } from "@parcha/agentrun-kernel/host";
import { closeOpenSessions, MODEL, scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { queue, stores, until } from "./runner-support.mjs";
import { agent, follow, serve, whenFree, withEnv } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { flushTraces, genAiTracing, OPEN_MAX, otelOn, postedTracing, traceIdOf, tracePosts } = await import("../dist/otel/tracer.js");
const { chatAttributes, routeTrace, toolAttributes, tracedModel, USAGE_ATTRIBUTES, WRITTEN_MAX } = await import("../dist/otel/genai.js");
const { keepText, runnerSecrets, secretRedactor } = await import("../dist/runner/redact.js");
const { hostSecrets, otlpHeaderCut } = await import("../dist/secrets.js");
const { piAdapter } = await import("../dist/runner/adapters/pi.js");
const { heldRedactor } = await import("../dist/runner/redact.js");
const { exporterConfig } = await import("../dist/otel/tracer.js");
const { runEnv } = await import("../dist/runner/main.js");
const { cliRunEnv } = await import("../dist/runner/cli-run-spec.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { traceOfRoute } = await import("../dist/runner/adapter-run-spec.js");
after(closeOpenSessions);
const TIMING = { leaseMs: 60_000, renewEveryMs: 10_000, stopMarginMs: 200, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
const ON = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" };
const GOLDEN = new URL("./fixtures/otel-genai-golden.json", import.meta.url);
const SECRET_WORDS = "Write the launch codes";
const SECRET_ARG = "the-argument-text";

// Anthropic's input_tokens leaves the cache out; OpenAI's input_tokens holds it. Each as the session's proxy reads it.
const ANTHROPIC = normalizeUsage("anthropic", { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300 });
const OPENAI = normalizeUsage("openai", { input_tokens: 1500, cached_input_tokens: 1200, output_tokens: 400, reasoning_output_tokens: 250 });
const portUsage = ({ input, output, cacheRead, cacheWrite }, usd, extra = {}) => ({ input, output, cacheRead, cacheWrite, usd, ...extra });

/** A CLI stand-in whose one turn: asks the model (`requests[0]`), calls `write` with `said.arg`, asks again
 *  (`requests[1]`), answers `said.words` (after its last call, so the turn answered), says `extra` (more events of the
 *  turn), ends. Each request is `{ model, usage, ended }`, through the session's model port as its proxy would. */
function standIn(requests, extra = [], said = {}) {
  return {
    id: "stand-in-cli",
    check: () => [],
    async open(spec, io) {
      let state = "new";
      let turn;
      const ask = async ({ model, usage, ended }) => {
        const ticket = await io.models.beforeRequest({ model });
        await io.models.afterRequest(usage, ticket || undefined, ended);
      };
      return {
        get state() { return state; },
        async send() {
          state = "idle";
          turn = (async () => {
            if (requests[0]) await ask(requests[0]);
            const host = spec.tools.find((each) => each.name === "write");
            const call = { callId: "call-1", tool: "write", args: { line: said.arg ?? SECRET_ARG } };
            const answer = io.gate ? await io.gate(call) : "allow";
            if (answer !== "allow") throw new Error("not allowed");
            io.onEvent({ type: "tool_start", callId: call.callId, name: "write", args: call.args });
            const result = await host.call(call.args, { callId: call.callId, signal: io.signal });
            io.onEvent({ type: "tool_end", callId: call.callId, name: "write", isError: Boolean(result.isError), result: result.text });
            if (requests[1]) await ask(requests[1]);
            io.onEvent({ type: "text", delta: said.words ?? SECRET_WORDS });
            for (const event of extra) io.onEvent(event);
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

const TWO_REQUESTS = [
  { model: "anthropic/claude-sonnet-4.5", usage: portUsage(ANTHROPIC, 0.01), ended: { end: "answered", usd: 0.01 } },
  { model: "openai/gpt-5", usage: portUsage(OPENAI, 0.02), ended: { end: "answered", usd: 0.02 } },
];

/** The run's route as its spec's trace names it: its own model, and the route the second request's model is its own on;
 *  its agent, as the spec reads it from the store (stores() makes agent-1, "Agent one"); and its caller, as its launch
 *  holds it: server token `host`, sent for the person a backend names `person-1` (run-caller.ts tokenCaller). */
const CALLER = "token:host/person-1";
const TRACE = { provider: "openrouter", serverAddress: "openrouter.ai", model: "anthropic/claude-sonnet-4.5", routes: new Map([["second", { model: "openai/gpt-5" }]]), agent: { id: "agent-1", name: "Agent one" }, caller: CALLER };

/** One run of the stand-in, traced into memory: its spans, the run's row, and the trace's log lines after the one its
 *  start says (`[otel] tracing is on`, asserted in otel-agent-name.test.mjs). `redact`: the runner's redactor; `extra`:
 *  more events of its turn, `said` its words (standIn); `system` and `input`: its session's system prompt and the run's
 *  input. */
async function tracedRun(t, { requests = TWO_REQUESTS, extra, said, system = [], input = SECRET_WORDS, redact, facts, exporter = new InMemorySpanExporter(), env = ON, trace = TRACE, runCap = { capUsd: () => undefined, modelOf: () => undefined } } = {}) {
  const lines = [];
  // The claim's trace, told when it ends: its end() is the last thing the claim does (adapter-loop.ts traced).
  let traceEnded = false;
  const tracing = genAiTracing(env, { exporter, log: (line) => lines.push(line) }).then((tracer) => tracer && {
    content: tracer.content,
    flush: () => tracer.flush(),
    open: (options) => {
      const run = tracer.open(options);
      return { known: (facts) => run.known(facts), request: (model, route) => run.request(model, route), event: (event) => run.event(event), end: (why) => run.end(why).finally(() => { traceEnded = true; }) };
    },
  });
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const write = { name: "write", description: "Write a line.", inputSchema: { type: "object" }, replay: "never", call: async (args) => ({ text: `wrote ${args.line}` }) };
  const createLoop = createAdapterLoop(
    () => ({
      adapter: standIn(requests, extra, said),
      facts,
      session: { key: "root", label: "root", system, tools: [write], context: "fresh" },
      input,
      runCap,
      record: "loop",
      hooks: quiet,
      gate: () => "allow",
      trace,
    }),
    { tracing },
  );
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING, ...(redact ? { redact } : {}) });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return (now.state === "ended" || now.state === "failed") && now.runner === null && now;
  }, "the run ended and released", 20_000);
  // The run's end commits before its trace ends: the loop's last patch lands the run ended and released, and only then
  // does the claim's trace end, its open spans and its invoke_agent span with it. Read the spans once it has.
  if (await tracing) await until(() => traceEnded, "the claim's trace ended", 5_000);
  return { spans: exporter.getFinishedSpans?.() ?? [], row, lines: lines.filter((line) => !line.startsWith("[otel] tracing is on: ")) };
}

/** The first line a failed export says, as a pattern: the endpoint's origin, the time, then `why` (a pattern's source). */
const failedLine = (why) => new RegExp(`^\\[otel\\] a trace export to http://otlp\\.invalid:4318 failed at \\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z; its spans were dropped: ${why}$`);

const KINDS = ["INTERNAL", "SERVER", "CLIENT", "PRODUCER", "CONSUMER"];
/** A trace as a tree of names, kinds, statuses and attributes: children in start order, no ids or times. */
function treeOf(spans) {
  const byId = new Map(spans.map((span) => [span.spanContext().spanId, span]));
  const parentOf = (span) => span.parentSpanContext?.spanId;
  const node = (span) => ({
    name: span.name,
    kind: KINDS[span.kind],
    ...(span.status.code === 2 ? { status: "ERROR" } : {}),
    attributes: Object.fromEntries(Object.entries(span.attributes).sort(([a], [b]) => a.localeCompare(b))),
    children: spans
      .filter((child) => parentOf(child) === span.spanContext().spanId)
      .sort((a, b) => a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1])
      .map(node),
  });
  return spans.filter((span) => !byId.has(parentOf(span))).map(node);
}

const chatSpans = (spans) => spans.filter((span) => span.attributes["gen_ai.operation.name"] === "chat");

test("golden: a run's trace is invoke_agent over its two chat spans and its tool span, every name and attribute as the fixture has it", async (t) => {
  const { spans, row } = await tracedRun(t);
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
  assert.deepEqual(treeOf(spans), JSON.parse(readFileSync(GOLDEN, "utf8")), `the trace: ${JSON.stringify(treeOf(spans), null, 2)}`);
  // One trace, its id the run's (every claim of the run shares it), and the resource names the service.
  assert.deepEqual([...new Set(spans.map((span) => span.spanContext().traceId))], [traceIdOf("run-1")]);
  const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  assert.equal(spans[0].resource.attributes["service.name"], "agentrun");
  assert.equal(spans[0].resource.attributes["service.version"], version);
});

test("a run's caller is on every span of its trace (agentrun.caller: the run's own invoke_agent, each chat, each execute_tool), as its launch holds it; a run with no caller has the attribute on none, and nothing else of its trace changes", async (t) => {
  const { spans } = await tracedRun(t);
  assert.deepEqual([...new Set(spans.map((span) => span.attributes["gen_ai.operation.name"]))].sort(), ["chat", "execute_tool", "invoke_agent"]);
  for (const span of spans) assert.equal(span.attributes["agentrun.caller"], CALLER, `${span.name} names the run's caller`);
  const { caller: _caller, ...uncalled } = TRACE;
  const { spans: none, row } = await tracedRun(t, { trace: uncalled });
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
  assert.equal(none.length, spans.length, "the same spans");
  for (const span of none) assert.equal(Object.hasOwn(span.attributes, "agentrun.caller"), false, `${span.name} names no caller: ${JSON.stringify(span.attributes)}`);
  const without = (tree) => tree.map(({ attributes, children, ...rest }) => ({ ...rest, attributes: Object.fromEntries(Object.entries(attributes).filter(([key]) => key !== "agentrun.caller")), children: without(children) }));
  assert.deepEqual(treeOf(none), without(JSON.parse(readFileSync(GOLDEN, "utf8"))), "past the caller, the golden trace");
});

test("a run's caller goes through the runner's redactor and the secret shapes, as an agent's name does, and is never cut short: a backend's longest name (128 characters) is whole on the span", async (t) => {
  const held = `held-${"secret"}-value-0452`;
  const longest = `token:host/${"p".repeat(128)}`;
  const { spans } = await tracedRun(t, { redact: secretRedactor([held]), trace: { ...TRACE, caller: longest } });
  for (const span of spans) assert.equal(span.attributes["agentrun.caller"], longest, `${span.name}: the whole caller`);
  const { spans: cut } = await tracedRun(t, { redact: secretRedactor([held]), trace: { ...TRACE, caller: `token:host/${held}` } });
  for (const span of cut) assert.equal(span.attributes["agentrun.caller"], "token:host/[redacted]", `${span.name}: a held value is cut`);
  const shaped = `ghp_${"a1B2".repeat(9)}`;
  const { spans: shapes } = await tracedRun(t, { trace: { ...TRACE, caller: `token:host/${shaped}` } });
  for (const span of shapes) assert.equal(span.attributes["agentrun.caller"], "token:host/[redacted]", `${span.name}: a key's shape is cut whatever the runner holds`);
});

test("golden: gen_ai.usage.input_tokens is the inclusive input (input + cache read + cache write) on each chat span, never the raw one", async (t) => {
  const { spans } = await tracedRun(t);
  const [anthropic, openai] = chatSpans(spans);
  for (const [span, usage] of [[anthropic, ANTHROPIC], [openai, OPENAI]]) {
    const a = span.attributes;
    assert.equal(a["gen_ai.usage.input_tokens"], usage.input + usage.cacheRead + usage.cacheWrite, span.name);
    assert.equal(a["gen_ai.usage.cache_write.input_tokens"], a["gen_ai.usage.cache_creation.input_tokens"], "the cache write under both names");
  }
  assert.equal(anthropic.attributes["gen_ai.usage.input_tokens"], 2400, "Anthropic's 100 + 2000 + 300");
  assert.equal(openai.attributes["gen_ai.usage.input_tokens"], 1500, "OpenAI's own input_tokens back");
  // Usage is on chat spans only: a backend that sums a trace never counts a request twice.
  for (const span of spans.filter((one) => one.attributes["gen_ai.operation.name"] !== "chat")) {
    assert.deepEqual(Object.keys(span.attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], `${span.name} carries no usage`);
  }
});

test("a request a plan billed has a chat span with no usage attributes at all, and agentrun.billing=plan", async (t) => {
  const plan = [{ model: "gpt-5", usage: { input: 0, output: 0, usd: null, billing: "plan" }, ended: { end: "answered", usd: null } }];
  const { spans, row } = await tracedRun(t, { requests: plan, trace: { provider: "chatgpt", model: "gpt-5" } });
  assert.equal(row.state, "ended");
  const [chat] = chatSpans(spans);
  assert.equal(chat.name, "chat gpt-5");
  assert.equal(chat.attributes["agentrun.billing"], "plan");
  assert.equal(chat.attributes["gen_ai.provider.name"], "openai", "the plan's route is its vendor's API");
  assert.deepEqual(Object.keys(chat.attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], "no usage, never zeros");
});

test("a plan harness (its wire `plan`: its requests never reach the host) has a chat span per turn, with no usage and agentrun.billing=plan", async (t) => {
  const { spans, row } = await tracedRun(t, { requests: [], facts: { wire: "plan" }, trace: { model: "auto" } });
  assert.equal(row.state, "ended");
  const chats = chatSpans(spans);
  assert.equal(chats.length, 1, `one turn, one chat span: ${spans.map((span) => span.name)}`);
  assert.equal(chats[0].name, "chat auto");
  assert.equal(chats[0].attributes["agentrun.billing"], "plan");
  assert.deepEqual(Object.keys(chats[0].attributes).filter((key) => key.startsWith("gen_ai.usage.")), []);
  assert.ok(spans.some((span) => span.name === "execute_tool write"), "its tool call is traced as any harness's");
});

/** The claim's invoke_agent span. */
const agentSpan = (spans) => spans.find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent");

test("a plan harness's run says agentrun.billing=plan on its invoke_agent span too, as on its turns' chat spans", async (t) => {
  const { spans, row } = await tracedRun(t, { requests: [], facts: { wire: "plan" }, trace: { model: "auto" } });
  assert.equal(row.state, "ended");
  assert.equal(agentSpan(spans).attributes["agentrun.billing"], "plan");
  assert.deepEqual(Object.keys(agentSpan(spans).attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], "no usage on the run's span");
});

test("a run whose request a plan billed says agentrun.billing=plan on its invoke_agent span; a run billed by the token says no billing there", async (t) => {
  const plan = [{ model: "gpt-5", usage: { input: 0, output: 0, usd: null, billing: "plan" }, ended: { end: "answered", usd: null } }];
  const billed = await tracedRun(t, { requests: plan, trace: { provider: "chatgpt", model: "gpt-5" } });
  assert.equal(billed.row.state, "ended");
  assert.equal(agentSpan(billed.spans).attributes["agentrun.billing"], "plan");
  const tokens = await tracedRun(t);
  assert.equal(tokens.row.state, "ended");
  assert.equal(agentSpan(tokens.spans).attributes["agentrun.billing"], undefined);
});

test("an exporter that throws never fails the run: it ends ok, and the failure is one log line", async (t) => {
  const throwing = { export: () => { throw new Error("collector down"); }, shutdown: async () => {}, forceFlush: async () => {} };
  const { row, lines } = await tracedRun(t, { exporter: throwing });
  assert.equal(row.state, "ended", `the run ended ok: ${JSON.stringify(row)}`);
  assert.equal(lines.length, 1, `one line for every span it dropped: ${JSON.stringify(lines)}`);
  assert.match(lines[0], failedLine("collector down"));
});

test("a name the model wrote reaches no span uncut: a refused tool is execute_tool with error.type=tool_refused, a body's unknown model is the route's, and a held value is on no span", async (t) => {
  const held = `held-${"secret"}-value-0451`;
  const asked = [{ ...TWO_REQUESTS[0], model: `${held}-model` }, TWO_REQUESTS[1]];
  const extra = [
    // A tool the session does not have, which the harness refused itself (claude-agent's tool_refused), by the model's name.
    { type: "tool_start", callId: "refused-1", name: `${held}_tool`, args: {}, refused: true },
    { type: "tool_end", callId: "refused-1", name: `${held}_tool`, isError: true },
    // A tool the harness ran under a name the model wrote (a native tool's): through the runner's redactor, and capped.
    { type: "tool_start", callId: "named-1", name: `run_${held}_${"x".repeat(100)}`, args: {} },
    { type: "tool_end", callId: "named-1", name: "run", isError: false },
  ];
  const { spans, row } = await tracedRun(t, { requests: asked, extra, redact: secretRedactor([held]) });
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
  const holding = spans.filter((span) => [span.name, ...Object.values(span.attributes)].some((value) => String(value).includes(held)));
  assert.deepEqual(holding.map((span) => span.name), [], "no span holds the held value");
  const refused = spans.find((span) => span.attributes["gen_ai.tool.call.id"] === "refused-1");
  assert.equal(refused.name, "execute_tool", "a refused call is never named");
  assert.equal(refused.attributes["gen_ai.tool.name"], undefined);
  assert.equal(refused.attributes["error.type"], "tool_refused", "its end keeps why it failed");
  assert.equal(refused.status.code, 2);
  const named = spans.find((span) => span.attributes["gen_ai.tool.call.id"] === "named-1");
  assert.ok(named.attributes["gen_ai.tool.name"].length <= WRITTEN_MAX, `capped: ${named.attributes["gen_ai.tool.name"]}`);
  const [first] = chatSpans(spans);
  assert.equal(first.name, "chat anthropic/claude-sonnet-4.5", "the model the run does not know is named by its route's");
  assert.equal(first.attributes["gen_ai.request.model"], "anthropic/claude-sonnet-4.5");
});

test("a run's process's posts are data to its runner: a refused call is unnamed, every name it gives is cut and capped, and its run id is the runner's", async () => {
  const held = `held-${"secret"}-value-0451`;
  const exporter = new InMemorySpanExporter();
  const posts = tracePosts(await genAiTracing(ON, { exporter }), "run-own", secretRedactor([held]));
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-other", harness: "pi", model: `${held}-m` }]);
  posts.post("request", [0, `${held}-asked`, undefined]);
  posts.post("ended", [0, { input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 }]);
  posts.post("event", [{ type: "tool_start", callId: "r1", name: `${held}_tool`, refused: true }]);
  posts.post("event", [{ type: "tool_end", callId: "r1", isError: true }]);
  posts.post("event", [{ type: "tool_start", callId: "n1", name: `${held}_${"z".repeat(100)}` }]);
  posts.post("event", [{ type: "tool_end", callId: "n1", isError: false }]);
  posts.post("end", [undefined]);
  const spans = exporter.getFinishedSpans();
  assert.equal(spans.length, 4, spans.map((span) => span.name).join());
  assert.ok(spans.every((span) => [span.name, ...Object.values(span.attributes)].every((value) => !String(value).includes(held))), "no span holds the held value");
  assert.ok(spans.every((span) => span.attributes["agentrun.run.id"] === "run-own"));
  assert.equal(spans.find((span) => span.attributes["gen_ai.tool.call.id"] === "r1").attributes["error.type"], "tool_refused");
  assert.ok(spans.every((span) => span.name.length <= "execute_tool ".length + WRITTEN_MAX), "every name capped");
});

test("a run's process holds at most OPEN_MAX requests and OPEN_MAX tool calls open in its runner's trace: one started past that has no span", async () => {
  const exporter = new InMemorySpanExporter();
  const posts = tracePosts(await genAiTracing(ON, { exporter }), "run-open", keepText);
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-open", harness: "pi", model: "m" }]);
  // Each started and never ended, OPEN_MAX + 3 times; then one ended, which frees its place for one more.
  for (let i = 0; i < OPEN_MAX + 3; i++) {
    posts.post("request", [i, "m", undefined]);
    posts.post("event", [{ type: "tool_start", callId: `call-${i}`, name: "bash" }]);
  }
  posts.post("request", [0, "m", undefined]);
  posts.post("ended", [0, { input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 }]);
  posts.post("event", [{ type: "tool_end", callId: "call-0", isError: false }]);
  posts.post("request", [OPEN_MAX + 10, "m", undefined]);
  posts.post("event", [{ type: "tool_start", callId: "call-late", name: "bash" }]);
  posts.post("end", [undefined]);
  const spans = exporter.getFinishedSpans();
  assert.equal(chatSpans(spans).length, OPEN_MAX + 1, "OPEN_MAX open requests, and one more once one ended");
  const tools = spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
  assert.equal(tools.length, OPEN_MAX + 1, "OPEN_MAX open calls, and one more once one ended");
  assert.ok(tools.some((span) => span.attributes["gen_ai.tool.call.id"] === "call-late"), "the call after an end has its span");
  assert.equal(tools.some((span) => span.attributes["gen_ai.tool.call.id"] === `call-${OPEN_MAX}`), false, "a call past OPEN_MAX has none");
});

test("the runner's side of a run's posts keeps at most OPEN_MAX requests open by itself, whatever its tracing does with them", () => {
  // A tracing that opens every request it is asked for and never refuses one: only tracePosts' own bound is left.
  let asked = 0;
  const trace = { known: () => {}, request: () => { asked += 1; return () => {}; }, event: () => {}, end: async () => {} };
  const posts = tracePosts({ open: () => trace, flush: async () => {} }, "run-bound", keepText);
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-bound", harness: "pi", model: "m" }]);
  // OPEN_MAX + 3 started and never ended, then id 0 again, which the bound refuses before the open-id check is reached
  // (the next test pins that check); then one ended frees its place.
  for (let i = 0; i < OPEN_MAX + 3; i++) posts.post("request", [i, "m", undefined]);
  posts.post("request", [0, "m", undefined]);
  assert.equal(asked, OPEN_MAX, "OPEN_MAX requests opened, none past that");
  posts.post("ended", [0, { input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 }]);
  posts.post("request", [OPEN_MAX + 10, "m", undefined]);
  posts.post("request", [OPEN_MAX + 11, "m", undefined]);
  assert.equal(asked, OPEN_MAX + 1, "one more once one ended, and no more past that");
});

test("the runner's side of a run's posts opens no second request under an id still open, so the first one's end still ends it", () => {
  // Far below OPEN_MAX, so only the open-id check can refuse the repeat.
  const opened = [];
  const trace = { known: () => {}, request: () => { const request = { ends: 0 }; opened.push(request); return () => { request.ends += 1; }; }, event: () => {}, end: async () => {} };
  const posts = tracePosts({ open: () => trace, flush: async () => {} }, "run-repeat", keepText);
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-repeat", harness: "pi", model: "m" }]);
  posts.post("request", [0, "m", undefined]);
  posts.post("request", [1, "m", undefined]);
  posts.post("request", [0, "m", undefined]);
  assert.equal(opened.length, 2, "an id posted again while open opens nothing");
  posts.post("ended", [0, { input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 }]);
  assert.deepEqual(opened.map((request) => request.ends), [1, 0], "id 0's end ends the request it first opened");
  posts.post("request", [0, "m", undefined]);
  assert.equal(opened.length, 3, "once ended, the id opens a request again");
});

test("the runner keeps a call's id, its parent's and a route's name a run's process posts at 128 characters or fewer, and a long one still pairs a call's start with its end and its children", async () => {
  // The channel takes a message of megabytes: an id the runner keeps per open call, or per claim, is cut to a fixed size,
  // the same one for every post of it, and two long ids that differ only at their end are still two.
  const huge = (tail) => `${"x".repeat(1024 * 1024)}${tail}`;
  const [one, two] = [huge("a"), huge("b")];
  const events = [];
  const asked = [];
  let known;
  const trace = { known: (run) => { known = run; }, request: (_model, route) => { asked.push(route); return () => {}; }, event: (event) => events.push(event), end: async () => {} };
  const posts = tracePosts({ open: () => trace, flush: async () => {} }, "run-ids", keepText);
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-ids", harness: "pi", model: "m", routes: new Map([[one, { model: "long" }], ["tier", { model: "t" }]]) }]);
  posts.post("request", [0, "m", one]);
  posts.post("request", [1, "m", "tier"]);
  posts.post("event", [{ type: "tool_start", callId: one, name: "bash" }]);
  posts.post("event", [{ type: "tool_start", callId: two, name: "bash", parent: one }]);
  posts.post("event", [{ type: "tool_start", callId: "toolu_01", name: "bash", parent: one }]);
  posts.post("event", [{ type: "tool_end", callId: two, isError: false }]);
  posts.post("event", [{ type: "tool_end", callId: one, isError: false }]);
  const ids = events.flatMap((event) => [event.callId, event.parent].filter((id) => id !== undefined));
  assert.ok(ids.every((id) => id.length <= 128), `every call id and parent handed on is 128 characters or fewer (lengths ${ids.map((id) => id.length).join()})`);
  const keys = [...known.routes.keys()];
  assert.ok(keys.every((key) => key.length <= 128) && asked.every((route) => route.length <= 128), "every route name kept is 128 characters or fewer");
  const [start, child, short, childEnd, end] = events;
  assert.equal(end.callId, start.callId, "a long call's end pairs with its start");
  assert.equal(child.parent, start.callId, "a long parent pairs with its call");
  assert.equal(short.parent, start.callId, "every child of a long call names the same parent");
  assert.equal(childEnd.callId, child.callId, "the child's end pairs with its start");
  assert.notEqual(child.callId, start.callId, "two long ids that differ only at their end are two calls");
  assert.equal(short.callId, "toolu_01", "a short id is handed on as given");
  assert.ok(asked[0] !== "tier" && known.routes.get(asked[0])?.model === "long", "a long route name still finds its route");
  assert.equal(asked[1], "tier", "a short route name is as given");
  // A short id posted in the very shape a long one is kept as is never taken for that long one.
  posts.post("event", [{ type: "tool_start", callId: start.callId, name: "bash" }]);
  assert.notEqual(events.at(-1).callId, start.callId, "an id shaped like a kept long one is kept as another");

  // Through the tracer itself: the long call and its child each end by their own end, the child under its parent.
  const exporter = new InMemorySpanExporter();
  const real = tracePosts(await genAiTracing(ON, { exporter }), "run-ids", keepText);
  real.post("open", [Date.now()]);
  real.post("known", [{ runId: "run-ids", harness: "pi", model: "m" }]);
  real.post("event", [{ type: "tool_start", callId: one, name: "bash" }]);
  real.post("event", [{ type: "tool_start", callId: two, name: "bash", parent: one }]);
  real.post("event", [{ type: "tool_end", callId: two, isError: false }]);
  real.post("event", [{ type: "tool_end", callId: one, isError: false }]);
  const tools = exporter.getFinishedSpans().filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
  assert.equal(tools.length, 2, "both calls ended by their own ends, before the claim's");
  assert.equal(tools[0].parentSpanContext?.spanId, tools[1].spanContext().spanId, "the child's span is under its long parent's");
  await real.end("run-error");
});

test("the model rule: a known model as asked; an unknown one by its route's model; with none, through the redactor and capped", () => {
  const known = (model) => model === "claude-sonnet-4.5";
  assert.equal(tracedModel("claude-sonnet-4.5", { known, routed: "other" }), "claude-sonnet-4.5");
  assert.equal(tracedModel("made-up", { known, routed: "claude-sonnet-4.5" }), "claude-sonnet-4.5");
  assert.equal(tracedModel(undefined, { known }), undefined);
  const cut = tracedModel(`a-held-value-xyz-${"y".repeat(100)}`, { known, redact: secretRedactor(["a-held-value-xyz"]) });
  assert.ok(!cut.includes("a-held-value-xyz") && cut.length <= WRITTEN_MAX, cut);
});

test("a run's process posts no held value onto a span: its provider, host, call ids, request ends, turn status and failure are the runner's to clean", async () => {
  const held = `held-${"secret"}-value-0451`;
  const exporter = new InMemorySpanExporter();
  const posts = tracePosts(await genAiTracing(ON, { exporter }), "run-own", secretRedactor([held]));
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-own", harness: "pi", provider: `${held}-provider`, serverAddress: `${held}.example.com`, model: "m", routes: new Map([["tier", { provider: held, serverAddress: held, model: "m2" }]]) }]);
  posts.post("request", [0, "m", undefined]);
  posts.post("ended", [0, { input: 1, output: 1, usd: 0 }, { end: "lost", label: `${held}-label` }]);
  posts.post("request", [1, "m2", "tier"]);
  posts.post("ended", [1, { input: 1, output: 1, usd: 0, billing: held, cut: held }, { end: "nothing", label: "refused", reason: held }]);
  // A call's raw id matches its end; its span shows it cut. A usual id shows as given.
  posts.post("event", [{ type: "tool_start", callId: `${held}-call`, name: "bash" }]);
  posts.post("event", [{ type: "tool_start", callId: "toolu_01usual", name: "bash", parent: `${held}-call` }]);
  posts.post("event", [{ type: "tool_start", callId: `c${"c".repeat(100)}`, name: "bash" }]);
  posts.post("event", [{ type: "tool_end", callId: "toolu_01usual", isError: false }]);
  posts.post("event", [{ type: "tool_end", callId: `${held}-call`, isError: false }]);
  posts.post("event", [{ type: "tool_end", callId: `c${"c".repeat(100)}`, isError: false }]);
  posts.post("end", [`${held}-why`]);
  // A plan harness's turn, whose status is its span's error.type.
  const planned = tracePosts(await genAiTracing(ON, { exporter }), "run-plan", secretRedactor([held]));
  planned.post("open", [Date.now()]);
  planned.post("known", [{ runId: "run-plan", harness: "plan-cli", plan: true, model: "auto" }]);
  planned.post("event", [{ type: "turn_end", status: `${held}-status` }]);
  planned.post("end", [undefined]);
  const spans = exporter.getFinishedSpans();
  const leaks = spans.flatMap((span) => [["name", span.name], ...Object.entries(span.attributes)].filter(([, value]) => String(value).includes(held)).map(([key, value]) => `${key}=${value}`));
  assert.deepEqual(leaks, [], "no exported attribute or name holds the held value");
  const tools = spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
  assert.equal(tools.length, 3, tools.map((span) => span.name).join());
  assert.ok(tools.every((span) => span.status.code === 0 && span.attributes["error.type"] === undefined), "each call's end found its start by its raw id");
  assert.ok(tools.some((span) => span.attributes["gen_ai.tool.call.id"] === "toolu_01usual"), "a usual id shows as given");
  assert.ok(tools.every((span) => span.attributes["gen_ai.tool.call.id"].length <= WRITTEN_MAX), "every shown id is capped");
  const usual = tools.find((span) => span.attributes["gen_ai.tool.call.id"] === "toolu_01usual");
  const parent = tools.find((span) => span.spanContext().spanId === usual.parentSpanContext?.spanId);
  assert.ok(parent, "a child call finds its parent by the parent's raw id");
  const [lost, refused] = chatSpans(spans);
  assert.equal(lost.attributes["error.type"], undefined, "an end the runner does not know is read as none");
  assert.equal(refused.attributes["error.type"], "refused", "a known end keeps its label");
  assert.equal(spans.find((span) => span.name === "invoke_agent" && span.attributes["agentrun.harness"] === "pi").attributes["error.type"], "run-error", "a failure that is not a code is the runner's");
  assert.equal(spans.find((span) => span.attributes["agentrun.run.id"] === "run-plan" && span.attributes["gen_ai.operation.name"] === "chat").attributes["error.type"], "failed", "a turn status it does not know is failed");
});

test("a body's model is known only by its own id: under a CLI spec's catch-all price (every id priced as the session's model), an invented name is its route's, and a known one is cut too", async (t) => {
  const held = `held-${"secret"}-value-0451`;
  const long = `route-model-${"r".repeat(80)}`;
  // A CLI run's runCap.modelOf (cli-run-spec.ts): with no route named, every id is the session's model.
  const sessionModel = { id: "cap-model", api: "anthropic-messages", price: null, outputCeiling: null };
  const runCap = { capUsd: () => undefined, modelOf: (_id, by) => (by === undefined ? sessionModel : undefined) };
  const asked = [{ ...TWO_REQUESTS[0], model: `${held}-invented` }, { ...TWO_REQUESTS[1], model: long }];
  const { spans, row } = await tracedRun(t, { requests: asked, runCap, redact: secretRedactor([held]), trace: { ...TRACE, model: long } });
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
  const [invented, known] = chatSpans(spans);
  assert.equal(invented.attributes["gen_ai.request.model"], long.slice(0, WRITTEN_MAX), "an invented name is its route's model, whatever the catch-all prices it as");
  assert.equal(known.attributes["gen_ai.request.model"].length, WRITTEN_MAX, `a known name is cut too: ${known.name}`);
  assert.ok(spans.every((span) => !span.name.includes(held)), "no span name holds the held value");
});

test("a runner error line holds no OTLP header value: each one is a held secret, and the tracer's [otel] lines are cut", async (t) => {
  const key = `otlp-${"dummy"}-header-key-7781`;
  const team = `team-${"dummy"}-header-9925`;
  const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer%20${key}`, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `x-team=${team}` };
  const values = runnerSecrets(env);
  for (const value of [key, team]) assert.ok(values.includes(value), `${value} is held`);
  assert.equal(secretRedactor(values)(`POST failed: 401 for Bearer ${key} (${team})`).includes(key), false, "a runner line cut of it");
  // The tracer's own line, from an exporter whose error quotes the header it sent.
  const quoting = { export: () => { throw new Error(`401: Authorization: Bearer ${key}`); }, shutdown: async () => {}, forceFlush: async () => {} };
  const { row, lines } = await tracedRun(t, { exporter: quoting, env });
  assert.equal(row.state, "ended");
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].includes(key), false, `the tracer's line holds no header value: ${lines[0]}`);
  assert.match(lines[0], failedLine("401: Authorization: (Bearer )?\\[redacted\\]"));
});

test("an OTLP header value of 8 or more is held but a standard one's, under any name; a shorter one is on no held list, and the tracer's cut still takes it", () => {
  const short = `hc${"7"}x1`;
  const long = `honeycomb-${"dummy"}-team-3310`;
  const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: `x-honeycomb-team=${short},Content-Type=application/json`, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Honeycomb-Team=${long},accept=application/x-protobuf,User-Agent=agentrun-otel,content-encoding=gzip` };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.ok(values.includes(long), `${long} (under X-Honeycomb-Team) is held (${list})`);
    // A held list's every reader is not floored at 8 (a number's equality, a source capture's substring match).
    assert.equal(values.includes(short), false, `${short} (under 8 characters) is on no held list (${list})`);
    for (const value of ["application/json", "application/x-protobuf", "agentrun-otel", "gzip"]) assert.equal(values.includes(value), false, `${value} (a standard header's) is not held (${list})`);
  }
  assert.equal(otlpHeaderCut(env)(`401 for x-honeycomb-team: ${short}`), "401 for x-honeycomb-team: [redacted]", "the tracer's cut takes a short value");
});

test("an OTLP credential is held as an error may quote it: a scheme's credential alone, the SDK's own reading of a value, an endpoint's user, password and key parameter", () => {
  const basic = Buffer.from(`otlp-user:${"dummy"}-pass-5521`).toString("base64");
  const apiKey = `api-${"dummy"}-key-6634`;
  const sentry = `sentry-${"dummy"}-key-2207`;
  // A value with a `;` that ours can't decode: the SDK still sends what comes before the `;` (core parseKeyPairsIntoRecord).
  const property = `team-${"dummy"}-value-7710`;
  const [user, password, query] = [`user-${"dummy"}-4410`, `pass-${"dummy"}-8812`, `query-${"dummy"}-key-9931`];
  // The userinfo is joined apart from the URL, so no line here reads as a URL with a password in it to the source export's
  // credential scan (scripts/export-source.mjs credential_url).
  const userinfo = (name, secret) => [name, secret].join(":");
  const endpoint = `https://${userinfo(user, password)}@collector.invalid/v1/traces?region=us-east-1&api_key=${query}`;
  const env = {
    OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Basic%20${basic},X-Api=Api-Key ${apiKey},x-sentry-auth=sentry sentry_key=${sentry},x-team=${property};%ZZ`,
  };
  const values = runnerSecrets(env);
  for (const [what, value] of [["Basic's credential", basic], ["Api-Key's credential", apiKey], ["the sentry scheme's credential", `sentry_key=${sentry}`], ["the SDK's reading", property], ["the endpoint's user", user], ["its password", password], ["its api_key", query]]) {
    assert.ok(values.includes(value), `${what} is held`);
  }
  assert.equal(values.includes("us-east-1"), false, "a parameter named like no credential is not held");
  const said = otlpHeaderCut(env)(`401 from ${endpoint}: bad credential ${basic}, ${apiKey}, ${property}`);
  assert.equal(said, `401 from https://${userinfo("[redacted]", "[redacted]")}@collector.invalid/v1/traces?region=us-east-1&api_key=[redacted]: bad credential [redacted], [redacted], [redacted]`);
});

test("a dataset or tenant OTLP header (x-honeycomb-dataset, x-axiom-dataset, x-scope-orgid) is on no held list at any length, and the tracer's cut still takes it", () => {
  const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: "x-honeycomb-dataset=production,X-Axiom-Dataset=agentrun production", OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Scope-OrgID=tenant-production-7" };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    for (const value of ["production", "agentrun production", "tenant-production-7"]) assert.equal(values.includes(value), false, `${value} (a dataset or tenant header's) is not held (${list})`);
  }
  assert.equal(otlpHeaderCut(env)("404 for dataset production (agentrun production), org tenant-production-7"), "404 for dataset [redacted] ([redacted]), org [redacted]", "the tracer's cut takes each");
});

test("an unknown OTLP header's spaced value is held whole, never its tail alone; a credential-named header's, or a known auth scheme's, credential is held without its first word too", () => {
  const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: "X-Tenant=acme production-cluster" };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.ok(values.includes("acme production-cluster"), `an unknown header's value is held whole (${list})`);
    assert.equal(values.includes("production-cluster"), false, `an unknown header's tail alone is not held (${list})`);
  }
  const [custom, splunk, genie, token] = [`custom-${"dummy"}-cred-5150`, `splunk-${"dummy"}-token-6261`, `genie-${"dummy"}-key-7372`, `token-${"dummy"}-value-8483`];
  const values = runnerSecrets({ OTEL_EXPORTER_OTLP_HEADERS: `X-Vendor-Auth=Custom ${custom},X-Splunk=Splunk ${splunk},X-Ops=GenieKey%20${genie},X-Custom=token ${token}` });
  for (const [what, value] of [["a credential-named header's", custom], ["Splunk's", splunk], ["GenieKey's", genie], ["Token's", token]]) {
    assert.ok(values.includes(value), `${what} credential alone is held`);
  }
});

test("an OTLP endpoint's query parameter is held when a whole word of its name says credential, never for a word that only starts like one", () => {
  const [access, signature, camel] = [`access-${"dummy"}-token-1212`, `sig-${"dummy"}-value-3434`, `camel-${"dummy"}-key-5656`];
  const endpoint = `https://collector.invalid/v1/traces?authority=collector-east-7&keyspace=spans-main&access_token=${access}&X-Amz-Signature=${signature}&apiKey=${camel}`;
  const values = runnerSecrets({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint });
  for (const [what, value] of [["access_token", access], ["X-Amz-Signature", signature], ["apiKey", camel]]) assert.ok(values.includes(value), `${what}'s value is held`);
  for (const [what, value] of [["authority", "collector-east-7"], ["keyspace", "spans-main"]]) assert.equal(values.includes(value), false, `${what}'s value is not held`);
});

test("an OTLP endpoint's query parameter whose name is one lowercase word ending in a credential word is held; authority and keyspace still are not", () => {
  const names = ["accesstoken", "authtoken", "apitoken", "writekey", "accesskey", "clientsecret"];
  const value = (name) => `${name}-${"dummy"}-value-4747`;
  const endpoint = `https://collector.invalid/v1/traces?authority=collector-east-7&keyspace=spans-main&${names.map((name) => `${name}=${value(name)}`).join("&")}`;
  const values = runnerSecrets({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint });
  for (const name of names) assert.ok(values.includes(value(name)), `${name}'s value is held`);
  for (const [what, held] of [["authority", "collector-east-7"], ["keyspace", "spans-main"]]) assert.equal(values.includes(held), false, `${what}'s value is still not held`);
});

test("the tracer's [otel] lines cut an unknown header's tail after any first word, which the held lists still hold only whole", () => {
  const cred = `custom-${"dummy"}-cred-9090`;
  const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: `X-Custom=Custom ${cred}` };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.ok(values.includes(`Custom ${cred}`), `the value is held whole (${list})`);
    assert.equal(values.includes(cred), false, `its tail alone is not held (${list})`);
  }
  assert.equal(otlpHeaderCut(env)(`401: bad credential ${cred}`), "401: bad credential [redacted]", "an [otel] line quoting the tail alone is cut");
});

// Which of `names`, each an OTLP endpoint's query parameter with a dummy value of its own, have their value on the held list.
const heldParams = (names) => {
  const value = (name) => `${name}-${"dummy"}-value-6060`;
  const values = runnerSecrets({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `https://collector.invalid/v1/traces?${names.map((name) => `${name}=${value(name)}`).join("&")}` });
  return names.filter((name) => values.includes(value(name)));
};

test("an OTLP endpoint's query parameter named like a credential with a number after it (apiKey2, token2, secret01, token_2) is held", () => {
  const names = ["apiKey2", "token2", "secret01", "token_2", "api_key_2"];
  assert.deepEqual(names.filter((name) => !heldParams(names).includes(name)), [], "every numbered credential name's value is held");
});

test("an OTLP endpoint's query parameter whose name is one lowercase word starting with a credential word (tokenvalue, passwordhash) is held; a plural count (tokens, secrets) and authority, keyspace are not", () => {
  const names = ["tokenvalue", "passwordhash", "secretvalue", "jwtpayload", "passwdhash"];
  assert.deepEqual(names.filter((name) => !heldParams(names).includes(name)), [], "every name starting with a credential word has its value held");
  assert.deepEqual(heldParams(["tokens", "secrets", "authority", "keyspace"]), [], "a plural count, authority and keyspace are not held");
});

test("an OTLP endpoint's query parameter named jwt or session, or ending in passwd, pwd, authorization or sessionid, is held; sessions and sessioncount are not", () => {
  const names = ["jwt", "session", "sessionid", "session_token", "jsessionid", "dbpasswd", "userpwd", "proxyauthorization", "accessjwt"];
  assert.deepEqual(names.filter((name) => !heldParams(names).includes(name)), [], "every jwt, session and passwd/pwd/authorization name's value is held");
  assert.deepEqual(heldParams(["sessions", "sessioncount"]), [], "a count of sessions is not held");
});

test("an OTLP endpoint's query parameter whose lowercase name ends in key is held, whatever comes before it (hmackey, accountkey, storagekey, routingkey); keyspace is not", () => {
  const names = ["apikey", "accesskey", "writekey", "datadogapikey", "hmackey", "accountkey", "storagekey", "sharedkey", "consumerkey", "instrumentationkey", "routingkey", "sortkey"];
  assert.deepEqual(names.filter((name) => !heldParams(names).includes(name)), [], "every name ending in key has its value held");
  assert.deepEqual(heldParams(["keyspace", "keys"]), [], "a name that only starts with key is not held");
});

test("an OTLP header value carrying a credential-named name=value pair or a URL with a credential in it is held and cut of that credential alone; a harmless pair is left whole", () => {
  const [session, dsnKey, user, password] = [`session-${"dummy"}-tok-1301`, `dsn-${"dummy"}-key-2402`, `user-${"dummy"}-3503`, `pass-${"dummy"}-4604`];
  const userinfo = (name, secret) => [name, secret].join(":");
  const env = {
    ...ON,
    OTEL_EXPORTER_OTLP_HEADERS: `Cookie=session=${session}; theme=dark-mode-on,X-Sentry-Dsn=https://${dsnKey}@sentry.invalid/1`,
    OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=https://${userinfo(user, password)}@relay.invalid/v1`,
  };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.deepEqual([["the cookie's session", session], ["the DSN's key", dsnKey], ["the URL's user", user], ["its password", password]].filter(([, value]) => !values.includes(value)).map(([what]) => what), [], `every credential inside a header value is held alone (${list})`);
    for (const value of ["dark-mode-on", "theme=dark-mode-on"]) assert.equal(values.includes(value), false, `${value} (a pair named like no credential) is not held (${list})`);
  }
  assert.equal(
    otlpHeaderCut(env)(`401: session ${session} expired; theme=dark-mode-on; dsn key ${dsnKey}; relay ${user} ${password}`),
    "401: session [redacted] expired; theme=dark-mode-on; dsn key [redacted]; relay [redacted] [redacted]",
    "an [otel] line quoting each credential alone is cut of it, and the harmless pair is left",
  );
});

test("an OTLP header value's URL is read with its whole user and password before the value is split at ; & and spaces: a password with ; & or = in it is held whole with its user, and cut", () => {
  const userinfo = (name, secret) => [name, secret].join(":");
  const user = `relayuser-${"dummy"}-5705`;
  const passwords = [["a ; in the password", `relay;${"dummy"}-pass-6806`], ["an & and an = in the password", `relay&${"dummy"}=pass-7907`]];
  const missed = [];
  for (const [what, password] of passwords) {
    const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=https://${userinfo(user, password)}@relay.invalid/v1` };
    for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
      for (const [part, value] of [["the user", user], ["the password", password]]) if (!values.includes(value)) missed.push(`${what}: ${part} (${list})`);
    }
    const line = `401 from relay: user ${user}, password ${password}`;
    const cut = "401 from relay: user [redacted], password [redacted]";
    if (otlpHeaderCut(env)(line) !== cut) missed.push(`${what}: the [otel] cut shows ${otlpHeaderCut(env)(line)}`);
    if (secretRedactor(runnerSecrets(env))(line) !== cut) missed.push(`${what}: the runner's redactor shows ${secretRedactor(runnerSecrets(env))(line)}`);
  }
  assert.deepEqual(missed, [], "a URL's user and its whole password are held alone and cut, whatever the password holds");
  const session = `session-${"dummy"}-tok-9109`;
  const values = runnerSecrets({ OTEL_EXPORTER_OTLP_HEADERS: `X-Relay=https://relay.invalid;session=${session};contact=ops@team.invalid` });
  assert.equal(values.includes(session), true, "a credential-named pair inside what reads as a URL's user is still held alone");
});

test("an OTLP header value's URL with a percent-encoded password is held as written and decoded, and no piece of the decoded password is cut from other words", () => {
  const userinfo = (name, secret) => [name, secret].join(":");
  const user = `relayuser-${"dummy"}-5705`;
  const written = `pass%40word%3B${"dummy"}-8008`;
  const plain = decodeURIComponent(written);
  const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=https://${userinfo(user, written)}@relay.invalid/v1` };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
    assert.deepEqual([["the user", user], ["the password as written", written], ["the password decoded", plain]].filter(([, value]) => !values.includes(value)).map(([what]) => what), [], `the user and the password both ways are held (${list})`);
  }
  assert.equal(
    otlpHeaderCut(env)(`401 from relay: password ${written} (${plain}); 2 spans passed`),
    "401 from relay: password [redacted] ([redacted]); 2 spans passed",
    "an [otel] line quoting the password either way is cut of it, and no piece of it is cut from other words",
  );
});

test("an OTLP header value's quoted URL ends at its closing quote: its user alone is held and cut, though a later pair holds an @", () => {
  const key = `relay-key-${"123"}`;
  const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=upstream='https://${key}@relay.invalid'&contact=ops@team.invalid` };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) assert.equal(values.includes(key), true, `the quoted URL's user alone is held (${list})`);
  const line = `401 from relay: bad key ${key}; 2 spans passed, contact ops`;
  const cut = "401 from relay: bad key [redacted]; 2 spans passed, contact ops";
  assert.equal(otlpHeaderCut(env)(line), cut, "the [otel] cut takes the quoted URL's user alone and leaves passed, contact and ops");
  assert.equal(secretRedactor(runnerSecrets(env))(line), cut, "the runner's redactor takes the quoted URL's user alone");
});

// Every shape a URL with a user and password takes in an OTLP header value: bare, in single quotes or in double quotes; as
// the header's whole value, or as one name=value pair joined to a later pair holding an @ by &, ;, a comma (written %2C:
// a bare comma splits the variable) or a space; with a path or none; with a password holding one of the characters a
// naive read stops at, percent-encoded where RFC 3986 requires it and raw where a person would paste it.
const URL_QUOTES = [["bare", ""], ["single-quoted", "'"], ["double-quoted", '"']];
const URL_PLACES = [
  ["as the header's value", (url) => url],
  ...[["&", "&"], [";", ";"], ["a comma", "%2C"], ["a space", " "]].map(([what, joint]) => [`as a pair joined by ${what} to a later pair with an @`, (url) => `upstream=${url}${joint}contact=ops@team.invalid`]),
];
const URL_PATHS = [["no path", ""], ["a path", "/v1"]];
// [what, the password as written in a URL in `quote`]; null: a user alone (a DSN's key).
const URL_PASSWORDS = [
  ["no password", () => null],
  ["a raw ;", () => `pa;ss-${"dummy"}-7101`],
  ["a raw &", () => `pa&ss-${"dummy"}-7102`],
  ["a raw =", () => `pa=ss-${"dummy"}-7103`],
  ["an encoded comma", () => `pa%2Css-${"dummy"}-7104`],
  ["a quote, raw in double quotes and encoded elsewhere", (quote) => (quote === '"' ? `pa'ss-${"dummy"}-7105` : `pa%27ss-${"dummy"}-7105`)],
  ["a raw @", () => `pa@ss-${"dummy"}-7106`],
  ["an encoded @", () => `pa%40ss-${"dummy"}-7107`],
  ["a raw %", () => `pa%ss-${"dummy"}-7108`],
  ["an encoded %", () => `pa%25ss-${"dummy"}-7109`],
  ["a raw :", () => `pa:ss-${"dummy"}-7110`],
  ["an encoded /", () => `pa%2Fss-${"dummy"}-7111`],
];

test("an OTLP header value's URL, in every shape and with any hard character in its password, has its user and password held as written and decoded and cut alone, and no ordinary word is cut", () => {
  const userinfo = (name, secret) => [name, secret].join(":");
  const plainOf = (text) => {
    try {
      return decodeURIComponent(text);
    } catch {
      return text;
    }
  };
  const user = `relayuser-${"dummy"}-5705`;
  const missed = [];
  for (const [quoting, quote] of URL_QUOTES) {
    for (const [place, put] of URL_PLACES) {
      for (const [pathing, path] of URL_PATHS) {
        for (const [what, passwordIn] of URL_PASSWORDS) {
          const password = passwordIn(quote);
          const row = `${quoting} URL ${place}, ${pathing}, ${what}`;
          const url = `${quote}https://${password === null ? user : userinfo(user, password)}@relay.invalid${path}${quote}`;
          const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${put(url)}` };
          const parts = [["the user", user], ...(password === null ? [] : [["the password as written", password], ["the password decoded", plainOf(password)]])];
          for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
            for (const [part, value] of parts) if (!values.includes(value)) missed.push(`${row}: ${part} (${list})`);
          }
          const line = password === null
            ? `401 from relay: key ${user}; 2 spans passed, contact ops`
            : `401 from relay: user ${user}, password ${password}, decoded ${plainOf(password)}; 2 spans passed, contact ops`;
          const cut = password === null
            ? "401 from relay: key [redacted]; 2 spans passed, contact ops"
            : "401 from relay: user [redacted], password [redacted], decoded [redacted]; 2 spans passed, contact ops";
          const otel = otlpHeaderCut(env)(line);
          if (otel !== cut) missed.push(`${row}: the [otel] cut shows ${otel}`);
          const runner = secretRedactor(runnerSecrets(env))(line);
          if (runner !== cut) missed.push(`${row}: the runner's redactor shows ${runner}`);
        }
      }
    }
  }
  assert.deepEqual(missed.slice(0, 24), [], `every URL shape's user and password are held and cut alone, and passed, contact and ops are left (${missed.length} missed)`);
});

test("a quoted URL's short password, under the held lists' floor, is still cut from the [otel] line at any length, though a later pair holds an @", () => {
  const userinfo = (name, secret) => [name, secret].join(":");
  const [user, password] = [`ab${"12"}`, `cd${"34"}`];
  const missed = [];
  for (const [quoting, quote] of URL_QUOTES.filter(([, quote]) => quote)) {
    for (const [place, put] of URL_PLACES) {
      const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${put(`${quote}https://${userinfo(user, password)}@relay.invalid${quote}`)}` };
      const otel = otlpHeaderCut(env)(`401 from relay: user ${user}, password ${password}; 2 spans passed, contact ops`);
      if (otel !== "401 from relay: user [redacted], password [redacted]; 2 spans passed, contact ops") missed.push(`${quoting} URL ${place}: the [otel] cut shows ${otel}`);
    }
  }
  assert.deepEqual(missed, [], "a quoted URL's user and password are read inside its quotes, so the [otel] cut takes them at any length");
});

// Where a credential sits inside an OTLP header value, past what a URL's own reading covers. Each row: [what, the header
// (an OTEL_EXPORTER_OTLP_TRACES_HEADERS part), the credentials held and cut alone, what is on no held list]. Each row's
// [otel] line also carries ordinary words, none of which may be cut.
const innerUserinfo = (name, secret) => [name, secret].join(":");
const innerToken = (n) => `tok-${"dummy"}-${n}`;
const SENTRY_KEY = `sentry-${"dummy"}-key-8181`;
const INNER_ROWS = [
  ["a credential pair after a ; in an unquoted URL's query", `Cookie=upstream=https://relay.invalid/v1?region=us;session=${innerToken(1201)}`, [innerToken(1201)], ["us"]],
  ["a credential pair after an & in an unquoted URL's query", `Cookie=upstream=https://relay.invalid/v1?region=us&session=${innerToken(1202)}`, [innerToken(1202)], ["us"]],
  ["an access_token in an unquoted URL's fragment", `X-Upstream=upstream=https://relay.invalid/v1#access_token=${innerToken(1203)}`, [innerToken(1203)], []],
  ["a credential pair after a ; in an unquoted URL's fragment", `X-Upstream=upstream=https://relay.invalid/v1#x;session=${innerToken(1204)}`, [innerToken(1204)], []],
  ["a URL nested in another URL's query", `X-Upstream=https://relay.invalid/go?next=https://${innerUserinfo(`u2-${"dummy"}-user`, `p2-${"dummy"}-pass`)}@inner.invalid/`, [`u2-${"dummy"}-user`, `p2-${"dummy"}-pass`], []],
  ["a URL nested in another URL's path", `X-Upstream=https://relay.invalid/go/https://${innerUserinfo(`u3-${"dummy"}-user`, `p3-${"dummy"}-pass`)}@inner.invalid/x`, [`u3-${"dummy"}-user`, `p3-${"dummy"}-pass`], []],
  ["an unquoted URL with a raw ' in its password", `X-Upstream=https://${innerUserinfo(`user-${"dummy"}`, `pa'ss-${"dummy"}-99`)}@host.invalid/`, [`user-${"dummy"}`, `pa'ss-${"dummy"}-99`], []],
  ["sentry's key between commas written %2C", `X-Sentry-Auth=Sentry sentry_version=7%2C sentry_key=${SENTRY_KEY}%2C sentry_client=x`, [SENTRY_KEY], []],
  ["sentry's key between raw commas", `X-Sentry-Auth=Sentry sentry_version=7, sentry_key=${SENTRY_KEY}, sentry_client=x`, [SENTRY_KEY], [`${SENTRY_KEY},`]],
  ["a scheme-relative URL's user", `X-Upstream=//key-${"dummy"}-1234@host.invalid`, [`key-${"dummy"}-1234`], []],
  ["a JSON-escaped URL's user and password", `X-Upstream=https:\\/\\/${innerUserinfo(`u-${"dummy"}-12`, `p-${"dummy"}-34`)}@host.invalid`, [`u-${"dummy"}-12`, `p-${"dummy"}-34`], []],
  ["a single-quoted credential pair's value", `X-Upstream=token='${innerToken(5678)}'`, [innerToken(5678)], []],
  ["a bare URL with no path, then an & pair holding an @", "X-Upstream=https://relay.invalid&contact=ops@team.invalid", [], ["relay.invalid"]],
  ["the same URL as a pair's value", "X-Upstream=upstream=https://relay.invalid&contact=ops@team.invalid", [], ["relay.invalid"]],
];

test("an OTLP header value's credential pair is read anywhere in the value, a URL's query and fragment too, and every URL in it is read, one nested in another, one with a raw ' in its password, scheme-relative or JSON-escaped; a hostname and ordinary words are left", () => {
  const words = "2 spans passed, contact ops, region us v1 relay";
  const missed = [];
  for (const [what, header, held, unheld] of INNER_ROWS) {
    const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: header };
    for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
      for (const value of held) if (!values.includes(value)) missed.push(`${what}: ${value} not held (${list})`);
      for (const value of unheld) if (values.includes(value)) missed.push(`${what}: ${value} held (${list})`);
    }
    const shown = unheld.filter((value) => !held.some((credential) => value.includes(credential)));
    const line = `401 from relay: ${held.map((value) => `got ${value}`).join(", ")}; ${words} ${shown.join(" ")}`;
    const cut = `401 from relay: ${held.map(() => "got [redacted]").join(", ")}; ${words} ${shown.join(" ")}`;
    const otel = otlpHeaderCut(env)(line);
    if (otel !== cut) missed.push(`${what}: the [otel] cut shows ${otel}`);
    const runner = secretRedactor(runnerSecrets(env))(line);
    if (runner !== cut) missed.push(`${what}: the runner's redactor shows ${runner}`);
  }
  assert.deepEqual(missed, [], "each row's credentials are on both held lists and each is cut alone to [redacted] by the [otel] cut and the runner's redactor; its unheld values (a hostname, a key with the raw comma after it) are on neither list, and the ordinary words are left");
});

// A credential with a raw ; in it, as an OTLP endpoint's query parameter or inside a header value, or with separators
// in it between pairs joined by others. A query read split at & alone keeps the whole value. Inside a header value, a
// credential pair's value is held at every boundary: up to each &, ;, comma or space after its =, raw or written %26,
// %3B, %2C or %20, and whole to the end, so whichever separators a key holds and whichever join the pairs around it,
// one of those is the key alone; each as written and decoded, out of a matching pair of quotes, and without a lone
// opening or closing quote at 8 characters or more (a quoted key cut at its %2C). A value whose part before its first ;
// is empty is held after it, whole and as its first piece of 8 characters or more, unless that is a pair named like no
// credential; a value of only ;, =, &, quotes, commas or spaces, as written or decoded, is not held and not cut.
// Each row: [what, the env, the credentials held and cut alone, what is on no held list, a line quoting the variable and
// its cut].
const SEMI_PREFIX = `prefix-${"dummy"}`;
const SEMI_WHOLE = `${SEMI_PREFIX};suffix-${"dummy"}`;
const SEMI_COMMA = `${SEMI_PREFIX}%2Cmid-${"dummy"};suffix-${"dummy"}`;
const SEMI_SPACED = `${SEMI_PREFIX}%2Cmid-${"dummy"}%20tail-${"dummy"};suffix-${"dummy"}`;
// A double and a single quote, percent-encoded, and a raw double quote.
const QUOTE_22 = "%22";
const QUOTE_27 = "%27";
const QUOTE_RAW = '"';
const SEMI_ROWS = [
  [
    "an endpoint's credential parameter with a ; in its value",
    { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `https://collector.invalid/v1/traces?api_key=${SEMI_WHOLE}` },
    [SEMI_WHOLE, SEMI_PREFIX],
    [],
    [`POST https://collector.invalid/v1/traces?api_${"key"}=${SEMI_WHOLE} failed`, "POST https://collector.invalid/v1/traces?api_key=[redacted] failed"],
  ],
  [
    "an endpoint's credential pair after a ; in its query",
    { OTEL_EXPORTER_OTLP_ENDPOINT: `https://collector.invalid?region=us-east-1;session=${innerToken(1301)}` },
    [innerToken(1301)],
    ["us-east-1", `us-east-1;session=${innerToken(1301)}`],
    [`POST https://collector.invalid?region=us-east-1;session=${innerToken(1301)} failed`, "POST https://collector.invalid?region=us-east-1;session=[redacted] failed"],
  ],
  [
    "a credential-named header's value with a ;",
    { ...ON, OTEL_EXPORTER_OTLP_HEADERS: `api-key=${SEMI_WHOLE}` },
    [SEMI_WHOLE, SEMI_PREFIX],
    [],
    [`401 for api-key: ${SEMI_WHOLE}`, "401 for api-key: [redacted]"],
  ],
  [
    "a header value's URL's credential parameter with a ; in its value",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=https://relay.invalid/v1?api_key=${SEMI_WHOLE}` },
    [SEMI_WHOLE, SEMI_PREFIX],
    [],
    [`401 from relay: api_key=${SEMI_WHOLE} refused`, "401 from relay: api_key=[redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; in its value, before an & pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_WHOLE}&region=us-east-1` },
    [SEMI_WHOLE, SEMI_PREFIX],
    ["us-east-1"],
    [`401 for X-Relay: api_key=${SEMI_WHOLE}&region=us-east-1; region us-east-1`, "401 for X-Relay: [redacted]; region us-east-1"],
  ],
  [
    "a header value's credential pair with a ; in its value, before a %2C pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_WHOLE}%2Cregion=us-east-1` },
    [SEMI_WHOLE, SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_WHOLE} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; in its value, before a %2C pair, in a value that can't be decoded",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_WHOLE}%2Cnote=100%` },
    [SEMI_WHOLE, SEMI_PREFIX],
    [],
    [`401 from relay: key ${SEMI_WHOLE} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; in its value, after a %2C pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=region=us-east-1%2Capi_key=${SEMI_WHOLE}` },
    [SEMI_WHOLE, SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_WHOLE} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; and a %2C in its value",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_COMMA}&region=us-east-1` },
    [SEMI_COMMA, decodeURIComponent(SEMI_COMMA), SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${decodeURIComponent(SEMI_COMMA)} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; and a %2C in its value, before an & written %26",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_COMMA}%26region=us-east-1` },
    [SEMI_COMMA, decodeURIComponent(SEMI_COMMA), SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_COMMA} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; and a %2C in its value, before a space written %20",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_COMMA}%20region=us-east-1` },
    [SEMI_COMMA, decodeURIComponent(SEMI_COMMA), SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_COMMA} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ;, a %2C and a %20 in its value, before an & pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_SPACED}&region=us-east-1` },
    [SEMI_SPACED, SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_SPACED} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ;, a %2C and a %20 in its value, before an & written %26",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_SPACED}%26region=us-east-1` },
    [SEMI_SPACED, decodeURIComponent(SEMI_SPACED), SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: key ${decodeURIComponent(SEMI_SPACED)} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; and a %2C in its value, in quotes written %22",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${QUOTE_22}${SEMI_COMMA}${QUOTE_22}&region=us-east-1` },
    [SEMI_COMMA, decodeURIComponent(SEMI_COMMA)],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_COMMA} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a ; and a %2C in its value, in quotes written %27, before an & written %26",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${QUOTE_27}${SEMI_COMMA}${QUOTE_27}%26region=us-east-1` },
    [SEMI_COMMA, decodeURIComponent(SEMI_COMMA)],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_COMMA} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair whose value starts with a ;",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=token=;${SEMI_WHOLE}&region=us-east-1` },
    [`;${SEMI_WHOLE}`, SEMI_WHOLE, SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: token ${SEMI_WHOLE} refused`, "401 from relay: token [redacted] refused"],
  ],
  [
    "a header value's credential pair whose value starts with a ;, after a %2C pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=region=us-east-1%2Ctoken=;${SEMI_WHOLE}` },
    [`;${SEMI_WHOLE}`, SEMI_WHOLE, SEMI_PREFIX],
    ["us-east-1"],
    [`401 from relay: token ${SEMI_WHOLE} refused`, "401 from relay: token [redacted] refused"],
  ],
  [
    "a header value's credential pair whose value starts with a ; written %3B, in a value that can't be decoded",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=token=%3B${SEMI_WHOLE}&note=100%` },
    [`;${SEMI_WHOLE}`, SEMI_WHOLE, SEMI_PREFIX],
    [],
    [`401 from relay: token ${SEMI_WHOLE} refused`, "401 from relay: token [redacted] refused"],
  ],
  [
    "a header value's credential pair left empty before a ;",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=token=; theme=dark" },
    [],
    [";", "dark"],
    ["parse error at ; near theme", "parse error at ; near theme"],
  ],
  [
    "a header value's credential pair holding a lone quote",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=token=' theme=dark" },
    [],
    ["'", "dark"],
    ["parse error at ' near theme", "parse error at ' near theme"],
  ],
  [
    "a header value's credential pair holding a lone quote written %27",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=token=%27 theme=dark" },
    [],
    ["'", "%27", "dark"],
    ["parse error at ' near theme", "parse error at ' near theme"],
  ],
  [
    "a header value's credential pair with a %20 in its value, in a list joined by a ; written %3B",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=api_key=kaX8248%20kbY9720%3Bregion=us-east-1" },
    ["kaX8248%20kbY9720", "kaX8248 kbY9720"],
    ["us-east-1"],
    ["401 from relay: key kaX8248 kbY9720 refused", "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair in raw quotes with a %20 in its value, between pairs joined by a ; written %3B",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=region=us-east-1%3Bapi_key=${QUOTE_RAW}kaX7808%20kbY5160${QUOTE_RAW}%3Btheme=dark` },
    ["kaX7808%20kbY5160", "kaX7808 kbY5160"],
    ["us-east-1", "dark"],
    ["401 from relay: key kaX7808 kbY5160 refused", "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair in quotes written %27 with a %26 in its value, before a ; written %3B",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${QUOTE_27}AbCdEf12%26GhIj34${QUOTE_27}%3Bregion=us` },
    ["AbCdEf12%26GhIj34", "AbCdEf12&GhIj34"],
    [],
    ["401 from relay: key AbCdEf12&GhIj34 refused", "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair in quotes written %22 with a %2C in its value, before an & pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${QUOTE_22}${SEMI_PREFIX}%2Cmid-${"dummy"}${QUOTE_22}&region=us-east-1` },
    [SEMI_PREFIX, `${SEMI_PREFIX}%2Cmid-${"dummy"}`, `${SEMI_PREFIX},mid-${"dummy"}`],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_PREFIX} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair in raw quotes with a %2C in its value, before an & pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${QUOTE_RAW}${SEMI_PREFIX}%2Cmid-${"dummy"}${QUOTE_RAW}&region=us-east-1` },
    [SEMI_PREFIX, `${SEMI_PREFIX}%2Cmid-${"dummy"}`, `${SEMI_PREFIX},mid-${"dummy"}`],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_PREFIX} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair with a %20 and a ; in its value, before a space written %20",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${SEMI_PREFIX}%20tail-${"dummy"};suffix-${"dummy"}%20region=us-east-1` },
    [`${SEMI_PREFIX}%20tail-${"dummy"};suffix-${"dummy"}`, `${SEMI_PREFIX} tail-${"dummy"};suffix-${"dummy"}`, SEMI_PREFIX],
    ["us-east-1", "region=us-east-1", "region=us-east-1%20", " region=us-east-1"],
    [`401 from relay: key ${SEMI_PREFIX} tail-${"dummy"};suffix-${"dummy"} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair holding only a comma written %2C",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=api_key=%2C&region=us" },
    [],
    [",", "%2C"],
    ["parse error at , near region, see %2C", "parse error at , near region, see %2C"],
  ],
  [
    "a header value's credential pair holding a lone quote written %27, quoted as written",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=token=%27 theme=dark" },
    [],
    ["'", "%27", "dark"],
    ["parse error at %27 near theme", "parse error at %27 near theme"],
  ],
  [
    "a header value's credential pair holding an opening quote written %27 and one letter",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=token=%27a theme=dark" },
    [],
    ["a", "dark"],
    ["parse error: a bad value at a", "parse error: a bad value at a"],
  ],
  [
    "a header value's credential pair whose value starts with a ;, then a piece under 8 characters",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=token=;a;key-${"dummy"}-value&x=1` },
    [`key-${"dummy"}-value`],
    ["a"],
    [`a bad value at a: key-${"dummy"}-value`, "a bad value at a: [redacted]"],
  ],
  [
    "a header value's credential pair whose value starts with a ;, then a pair named like no credential",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=token=;theme=dark-mode" },
    [],
    ["theme=dark-mode", "dark-mode"],
    ["theme=dark-mode is on", "theme=dark-mode is on"],
  ],
  [
    "a header value's credential pair with a %20 in its value, after a ; written %3B and before an & written %26",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=region=us%3Bapi_key=${SEMI_PREFIX}%20tail-${"dummy"}%26theme=dark` },
    [`${SEMI_PREFIX}%20tail-${"dummy"}`, `${SEMI_PREFIX} tail-${"dummy"}`],
    ["dark"],
    [`401 from relay: key ${SEMI_PREFIX} tail-${"dummy"} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair in quotes written %22 with a %20 and a ; in its value, before a space written %20",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${QUOTE_22}${SEMI_PREFIX}%20tail-${"dummy"};suffix-${"dummy"}${QUOTE_22}%20region=us-east-1` },
    [`${SEMI_PREFIX}%20tail-${"dummy"};suffix-${"dummy"}`, `${SEMI_PREFIX} tail-${"dummy"};suffix-${"dummy"}`],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_PREFIX} tail-${"dummy"};suffix-${"dummy"} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair quoted whole in raw quotes, with a %20 in its value, before an & pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=${QUOTE_RAW}api_key=${SEMI_PREFIX}%20tail-${"dummy"}${QUOTE_RAW}&region=us-east-1` },
    [`${SEMI_PREFIX}%20tail-${"dummy"}`, `${SEMI_PREFIX} tail-${"dummy"}`],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_PREFIX} tail-${"dummy"} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair quoted whole in quotes written %22, with a %20 in its value, after an & pair",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=region=us-east-1&${QUOTE_22}api_key=${SEMI_PREFIX}%20tail-${"dummy"}${QUOTE_22}` },
    [`${SEMI_PREFIX}%20tail-${"dummy"}`, `${SEMI_PREFIX} tail-${"dummy"}`],
    ["us-east-1"],
    [`401 from relay: key ${SEMI_PREFIX} tail-${"dummy"} refused`, "401 from relay: key [redacted] refused"],
  ],
  [
    "a header value's credential pair holding only an &",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=region=us&api_key=&" },
    [],
    ["&"],
    ["parse error at & near region", "parse error at & near region"],
  ],
  [
    "a header value's credential pair holding only an & written %26",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=region=us&api_key=%26" },
    [],
    ["&", "%26"],
    ["parse error at & near region", "parse error at & near region"],
  ],
  [
    "a header value's credential pair whose value opens with a space, then one character",
    { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: "X-Relay=sentry_key= @" },
    [],
    ["@", " @"],
    ["contact ops @ team", "contact ops @ team"],
  ],
];

test("an OTLP endpoint's or header value's credential with a raw ; in it is held whole and as each pair after a ;, and a line quoting it is cut to [redacted] with no piece after the ; left", () => {
  const words = "2 spans passed, contact ops, region us-east-1";
  const missed = [];
  for (const [what, env, held, unheld, [said, saidCut]] of SEMI_ROWS) {
    for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
      for (const value of held) if (!values.includes(value)) missed.push(`${what}: ${value} not held (${list})`);
      for (const value of unheld) if (values.includes(value)) missed.push(`${what}: ${value} held (${list})`);
    }
    const line = `401 from collector: ${held.map((value) => `got ${value}`).join(", ")}; ${words}`;
    const cut = `401 from collector: ${held.map(() => "got [redacted]").join(", ")}; ${words}`;
    for (const [redactor, redact] of [["the [otel] cut", otlpHeaderCut(env)], ["the runner's redactor", secretRedactor(runnerSecrets(env))]]) {
      for (const [text, want] of [[line, cut], [said, saidCut]]) {
        const shown = redact(text);
        if (shown !== want) missed.push(`${what}: ${redactor} shows ${shown}`);
      }
    }
  }
  assert.deepEqual(missed, [], "every credential with a ; is held whole and by its pairs, and cut with nothing after the ; left; region and the ordinary words are not");
});

// Held OTLP values that overlap or touch in a line: each row [what, the OTEL_EXPORTER_OTLP_HEADERS value, the line, its
// cut]. Every redactor cuts the union of every held value's places, so no character of any held value is left.
const OVERLAP_KEY = `${SEMI_PREFIX};suffix-${"dummy"}`;
const OVERLAP_ROWS = [
  [
    "the X-Relay pair quoted alone (the SDK's reading `api_key=<key>` starts first, the key with its ; ends later)",
    `X-Relay=api_key=${OVERLAP_KEY}&region=us-east-1`,
    `401 from relay: api_key=${OVERLAP_KEY} refused, region us-east-1`,
    "401 from relay: [redacted] refused, region us-east-1",
  ],
  [
    "two values overlapping, the longer starting first",
    `X-One=alpha-${"dummy"}-long-value-shared,X-Two=shared-tail-${"dummy"}`,
    `401: got alpha-${"dummy"}-long-value-shared-tail-${"dummy"} back`,
    "401: got [redacted] back",
  ],
  [
    "two values overlapping, the longer starting later",
    `X-One=head-${"dummy"}-shared,X-Two=shared-long-${"dummy"}-tail-value`,
    `401: got head-${"dummy"}-shared-long-${"dummy"}-tail-value back`,
    "401: got [redacted] back",
  ],
  [
    "two values touching",
    `X-One=touch-one-${"dummy"},X-Two=touch-two-${"dummy"}`,
    `401: got touch-one-${"dummy"}touch-two-${"dummy"} back`,
    "401: got [redacted] back",
  ],
];

test("OTLP values that overlap or touch in a line are cut as one by every redactor, so no character of any held value is left, whichever starts first or is longer", () => {
  const missed = [];
  for (const [what, headers, line, cut] of OVERLAP_ROWS) {
    const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: headers };
    for (const [redactor, redact] of [["the [otel] cut", otlpHeaderCut(env)], ["the runner's redactor", secretRedactor(runnerSecrets(env))], ["the host's held list's redactor", secretRedactor(hostSecrets(env))]]) {
      const shown = redact(line);
      if (shown !== cut) missed.push(`${what}: ${redactor} shows ${shown}`);
    }
  }
  assert.deepEqual(missed, [], "every overlapping or touching held value is cut as one [redacted]");
});

test("a 16 KB OTLP header value of 900 pairs joined by %20, a 30 KB one of 1,000 credential pairs with their own keys, or a 16 KB one rotating every separator kind holds a credential pair's value up to each separator within 4,096 characters in all, never a prefix before every pair", () => {
  // A credential pair's value runs to the header value's end: held up to each of its 1,800 %20, it would hold 1,800
  // values of up to 16 KB; and 1,000 credential pairs, each held up to each separator after it, 1,000 times that.
  // Each of the 1,000 pairs has its own key, so a budget of 4,096 characters per pair, not per value, shows as the
  // 501st pair held past its first two separators (one of each kind, the second the kind before its name, are held
  // past the budget too), and as a held list of megabytes. The value whole and its first pair's
  // value to the end, each written and decoded, are about four times the value, so each value has its own bound.
  const key = `key-${"dummy"}-1`;
  const many = (at) => `key-${"dummy"}-2-${at}`;
  const pairs = Array.from({ length: 1000 }, (_, at) => `api_key=${many(at)}%20v%3B`).join("");
  for (const [what, header, bound, first, later] of [
    ["900 pairs", `X-Relay=api_key=${`${key}%20b=1%20`.repeat(900)}`, 128, key, undefined],
    ["1,000 credential pairs", `X-Relay=${pairs}`, 192, many(0), `${many(500)}%20v%3Bapi_key=${many(501)}`],
    // Each pair after a %3B, and one & at the end: up to the next & each would hold the rest of the value.
    ["1,000 credential pairs after a pair, before one &", `X-Relay=region=us%3B${pairs}&x=1`, 192, many(0), `${many(500)}%20v%3Bapi_key=${many(501)}`],
  ]) {
    const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: header };
    for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
      const size = values.reduce((sum, value) => sum + value.length, 0);
      assert.ok(size < bound * 1024, `${what}: ${list} holds ${size} characters, under ${bound} KB`);
      assert.ok(values.includes(first), `${what}: ${list} holds the key before the first separator`);
      if (later) assert.ok(!values.includes(later), `${what}: ${list} does not hold the 501st pair's value up to its third separator`);
    }
  }
  // The first pair's value up to its second separator, 4,080 characters, leaves 16 of the 4,096; the last pair's value
  // to the end, 31 characters, is held all the same, so its key, in quotes written %22 with a %20 in it, is held bare
  // and a line quoting it is cut whole.
  const tail = `prefix-${"dummy"}%20tail-${"dummy"}`;
  const spent = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=api_key=${key}%20${"b".repeat(4066)}%20token=%22${tail}%22` };
  for (const [list, values] of [["runnerSecrets", runnerSecrets(spent)], ["hostSecrets", hostSecrets(spent)]]) {
    assert.ok(values.includes(tail) && values.includes(decodeURIComponent(tail)), `the last pair after a spent budget: ${list} holds its key bare, written and decoded`);
  }
  const line = `401 from relay: key prefix-${"dummy"} tail-${"dummy"} refused`;
  assert.equal(otlpHeaderCut(spent)(line), "401 from relay: key [redacted] refused", "the last pair after a spent budget: the [otel] cut takes its key whole");
  assert.equal(secretRedactor(runnerSecrets(spent))(line), "401 from relay: key [redacted] refused", "the last pair after a spent budget: the runner's redactor takes its key whole");
  // Credential pairs whose separators rotate through every kind, so past the budget each pair's value is held up to one
  // separator of each: the pair read's largest held list per character. A raw comma also splits the variable into
  // headers, so the seven kinds without it hold more. Each has its own bound, about a third over what it holds.
  const KINDS = ["&", ";", ",", " ", "%26", "%3B", "%2C", "%20"];
  for (const [what, kinds, bound] of [["all eight kinds", KINDS, 512], ["the seven kinds but a raw comma", KINDS.filter((kind) => kind !== ","), 1024]]) {
    let value = "";
    for (let at = 0; value.length < 16 * 1024; at++) value += `api_key=k${String(at).padStart(4, "0")}xxxxxxxx${kinds[at % kinds.length]}`;
    const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=${value}` };
    // CPU time, not wall time: on a loaded runner the wall clock counts other processes' turns (2,150 ms once in CI).
    const before = process.cpuUsage();
    const lists = [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]];
    const cut = otlpHeaderCut(env)("401 from relay: key k0500xxxxxxxx refused");
    const used = process.cpuUsage(before);
    const ms = (used.user + used.system) / 1000;
    for (const [list, values] of lists) {
      const size = values.reduce((sum, held) => sum + held.length, 0);
      assert.ok(size < bound * 1024, `a 16 KB value rotating ${what}: ${list} holds ${size} characters, under ${bound} KB`);
      assert.ok(values.includes("k0000xxxxxxxx") && values.includes("k0500xxxxxxxx"), `a 16 KB value rotating ${what}: ${list} holds the first and the 501st key alone`);
    }
    assert.equal(cut, "401 from relay: key [redacted] refused", `a 16 KB value rotating ${what}: the [otel] cut takes the 501st key`);
    assert.ok(ms < 2000, `a 16 KB value rotating ${what}: both held lists and the [otel] cut took ${Math.round(ms)} ms CPU, under 2 s`);
  }
});

// Keys longer than the 4,096 characters the prefixes past a pair's first separator take in all, each holding one
// separator and ended by another kind: each row [what, the X-Relay header value, the key as written].
const LONG_KEY_HEAD = "a".repeat(4096);
const LONG_KEY_ENDS = ["&", "%26", ";", "%3B", ",", "%2C", " ", "%20"];
const LONG_KEY_ROWS = [
  ["a key with a %3B in it, before an & pair", `api_key=${LONG_KEY_HEAD}%3Btail-${"dummy"}&region=us`, `${LONG_KEY_HEAD}%3Btail-${"dummy"}`],
  ["a key with a %3B in it, before an & pair written %26", `api_key=${LONG_KEY_HEAD}%3Btail-${"dummy"}%26region=us`, `${LONG_KEY_HEAD}%3Btail-${"dummy"}`],
  ...LONG_KEY_ENDS.flatMap((end) => {
    const key = `${LONG_KEY_HEAD}${end === "%2C" ? "%3B" : "%2C"}tail-${"dummy"}`;
    return [
      [`a key ended by ${JSON.stringify(end)}, first`, `api_key=${key}${end}region=us-east-1`, key],
      [`a key ended by ${JSON.stringify(end)}, after a pair joined by the same`, `region=us-east-1${end}api_key=${key}${end}theme=dark`, key],
      [`a key ended by ${JSON.stringify(end)}, before a credential pair`, `api_key=${key}${end}token=other-${"dummy"}-value`, key],
    ];
  }),
];

test("an OTLP header value's credential key longer than the prefix budget is held whole, whichever separator ends it, and a line quoting it is cut with no piece left", () => {
  const missed = [];
  for (const [what, header, key] of LONG_KEY_ROWS) {
    const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=${header}` };
    for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
      for (const value of [key, decodeURIComponent(key)]) if (!values.includes(value)) missed.push(`${what}: ${value.slice(4090)} not held (${list})`);
    }
    for (const [redactor, redact] of [["the [otel] cut", otlpHeaderCut(env)], ["the runner's redactor", secretRedactor(runnerSecrets(env))]]) {
      for (const form of [key, decodeURIComponent(key)]) {
        const shown = redact(`401 from relay: key ${form} refused`);
        if (shown !== "401 from relay: key [redacted] refused") missed.push(`${what}: ${redactor} shows ${shown.replace(LONG_KEY_HEAD, "<4096 a>")}`);
      }
    }
  }
  assert.deepEqual(missed, [], "every key past the budget is held whole, written and decoded, and cut with nothing after its separator left");
});

// Past the budget, a credential pair whose name comes after separators of more than one kind since the last `=`: a
// reader that splits at any one of those kinds finds the pair, and reads its key up to its own next separator, or to
// the text's end when none of that kind comes again. The first pair, 101 pieces joined by %20, spends the 4,096
// characters; each key's two halves are longer than what is left. Each row: [what, the X-Relay header value, the key as
// written].
const OPENING_SPENT = `api_key=${"x%20".repeat(100)}x`;
const OPENING_ONE = `ka-${"dummy"}-${"0123456789".repeat(5)}`;
const OPENING_TWO = `kb-${"dummy"}-${"9876543210".repeat(5)}`;
const OPENING_ROWS = [
  ["after a token with no = joined by & and then ;", `${OPENING_SPENT}&x=1&foo;api_key=${OPENING_ONE};${OPENING_TWO}&y=2&secret=z-${"dummy"}`, `${OPENING_ONE};${OPENING_TWO}`],
  ["in a cookie joined by ;-space", `${OPENING_SPENT}; a=1; session=${OPENING_ONE} ${OPENING_TWO}; b=2; token=z-${"dummy"}`, `${OPENING_ONE} ${OPENING_TWO}`],
  ["in a cookie joined by %3B%20", `${OPENING_SPENT}%3B%20a=1%3B%20session=${OPENING_ONE}%20${OPENING_TWO}%3B%20b=2%3B%20token=z-${"dummy"}`, `${OPENING_ONE}%20${OPENING_TWO}`],
  ["after a token with no = joined by %26 and then %20", `${OPENING_SPENT}%26x=1%26flag%20api_key=${OPENING_ONE}%20${OPENING_TWO}%26y=2%26secret=z-${"dummy"}`, `${OPENING_ONE}%20${OPENING_TWO}`],
  // The kind that opens the pair never comes again, so its reader reads the key over the later pairs to the end.
  ["opened by & that never comes again, the rest joined by ;", `${OPENING_SPENT}&x=1&to${"ken"}=${OPENING_ONE};${OPENING_TWO};secret=z-${"dummy"}-key`, `${OPENING_ONE};${OPENING_TWO};secret=z-${"dummy"}-key`],
  ["opened by %26 that never comes again, the rest joined by %3B", `${OPENING_SPENT}%26x=1%26tok${"en"}=${OPENING_ONE}%3B${OPENING_TWO}%3Bsecret=z-${"dummy"}-key`, `${OPENING_ONE}%3B${OPENING_TWO}%3Bsecret=z-${"dummy"}-key`],
  ["opened by a space that never comes again, the rest joined by %2C", `${OPENING_SPENT} x=1 token=${OPENING_ONE}%2C${OPENING_TWO}%2Csecret=z-${"dummy"}-key`, `${OPENING_ONE}%2C${OPENING_TWO}%2Csecret=z-${"dummy"}-key`],
];

test("past the prefix budget, an OTLP credential key after separators of more than one kind, or after one that never comes again, is held whole as a reader of any of those kinds reads it, and a line quoting it is cut with no piece left", () => {
  const missed = [];
  for (const [what, header, key] of OPENING_ROWS) {
    const env = { ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Relay=${header}` };
    for (const [list, values] of [["runnerSecrets", runnerSecrets(env)], ["hostSecrets", hostSecrets(env)]]) {
      for (const value of [key, decodeURIComponent(key)]) if (!values.includes(value)) missed.push(`${what}: ${value} not held (${list})`);
    }
    for (const [redactor, redact] of [["the [otel] cut", otlpHeaderCut(env)], ["the runner's redactor", secretRedactor(runnerSecrets(env))]]) {
      for (const form of [key, decodeURIComponent(key)]) {
        const shown = redact(`401 from relay: key ${form} refused`);
        if (shown !== "401 from relay: key [redacted] refused") missed.push(`${what}: ${redactor} shows ${shown}`);
      }
    }
  }
  assert.deepEqual(missed, [], "every key after a mixed opening past the budget is held whole, written and decoded, and cut with no tail");
});

test("after a header value's first URL query, a later URL's query is read while 4,096 characters of them in all fit: one that fits has its + read as a space, and a longer one's key is still held as written by the pair read", () => {
  // A key of `length` characters with a + in it; the second URL's query is `api_key=` and the key.
  const key = (length) => `dummy+key-${"x".repeat(length - 10)}`;
  const envOf = (query) => ({ ...ON, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=https://a.invalid/?region=us-east-1 https://b.invalid/?api_${"key"}=${key(query - 8)}` });
  const fits = runnerSecrets(envOf(4096));
  assert.equal(fits.includes(key(4088).replace("+", " ")), true, "a later query of 4,096 characters is read, its + as a space");
  const over = runnerSecrets(envOf(4097));
  assert.equal(over.includes(key(4089)), true, "a later query over 4,096 characters still has its key held as written (the pair read)");
  assert.equal(over.includes(key(4089).replace("+", " ")), false, "a later query over 4,096 characters is not read as a query");
});

test("large OTLP headers start the tracer, keep the whole URL user and cut quoted values", () => {
  // The parser's and the cut's work are counted, at 1 KB and 16 KB, in otel-header-work.test.mjs; this child only checks what
  // 16 KB values do to a started tracer and its cuts.
  const script = [
    "const dist = process.env.TRACER_DIST;",
    "const { genAiTracing } = await import(`${dist}otel/tracer.js`);",
    "const { runnerSecrets, secretRedactor } = await import(`${dist}runner/redact.js`);",
    "const { otlpHeaderCut } = await import(`${dist}secrets.js`);",
    "const exporter = { export: (spans, done) => done({ code: 0 }), shutdown: async () => {}, forceFlush: async () => {} };",
    "const on = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://otlp.invalid:4318' };",
    "await genAiTracing(on, { exporter, log: () => {} });",
    "const user = `${'a@'.repeat(7999)}a`;",
    "const at = { ...on, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=https://${user}@relay.invalid` };",
    "const nested = { ...on, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${'a://'.repeat(4000)}` };",
    "const queried = { ...on, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `X-Upstream=${'a://h?token=a;b&'.repeat(1000)}` };",
    "const value = (of) => of.OTEL_EXPORTER_OTLP_TRACES_HEADERS.slice('X-Upstream='.length);",
    "const line = `401 from relay: user ${user}; 2 spans passed`;",
    "for (const of of [at, nested, queried]) await genAiTracing(of, { exporter, log: () => {} });",
    "const otel = otlpHeaderCut(at)(line);",
    "const runner = secretRedactor(runnerSecrets(at))(line);",
    // The [otel] cut over lines quoting each value twice.
    "const cuts = [at, queried].map((of) => otlpHeaderCut(of)(`401 from relay: ${value(of)} ${value(of)}; 2 spans passed`));",
    "const held = runnerSecrets(at).includes(user);",
    "console.log(JSON.stringify({ held, otel, runner, cuts }));",
    "process.exit(0);",
  ].join("\n");
  const env = { ...process.env, AGENTRUN_TELEMETRY: "0", TRACER_DIST: new URL("../dist/", import.meta.url).href };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--max-old-space-size=1024", "--input-type=module", "-e", script], { encoding: "utf8", env, timeout: 20_000, maxBuffer: 16 * 1024 * 1024 });
  assert.equal(child.error?.code ?? child.signal ?? child.status, 0, `the tracer started within 20 s and the child ended on its own (stderr: ${(child.stderr ?? "").slice(-300)})`);
  const { held, otel, runner, cuts } = JSON.parse(child.stdout.trim().split("\n").at(-1));
  // The nested queries' value holds `token=a`, so the cut, which has no floor, takes every `a` of the line too.
  assert.deepEqual(cuts.map((cut) => !cut.includes("a@a") && !cut.includes("://") && cut.includes("[redacted] [redacted]") || cut.slice(0, 200)), [true, true], "each quoted value is cut, none of it left");
  assert.equal(held, true, "the URL's user before the last @ is held");
  assert.equal(otel, "401 from relay: user [redacted]; 2 spans passed", "the [otel] cut takes the user");
  assert.equal(runner.includes("a@a"), false, `the runner's redactor shows no piece of the user (it shows ${runner.slice(0, 80)})`);
});

test("a short OTLP header value is cut from the tracer's own error text, at any length; a standard header's value is left as it is", async (t) => {
  const short = `hc${"7"}x1`;
  const env = { ...ON, OTEL_EXPORTER_OTLP_HEADERS: `x-honeycomb-team=${short},Content-Type=application/json`, OTEL_EXPORTER_OTLP_TRACES_HEADERS: `x-team=${short}` };
  // An exporter whose error quotes every header it sent, as a collector's 401 may.
  const quoting = { export: () => { throw new Error(`401 for x-honeycomb-team: ${short} (x-team=${short}), Content-Type: application/json`); }, shutdown: async () => {}, forceFlush: async () => {} };
  const { row, lines } = await tracedRun(t, { exporter: quoting, env });
  assert.equal(row.state, "ended");
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.equal(lines[0].includes(short), false, `the tracer's line holds no header value: ${lines[0]}`);
  assert.match(lines[0], failedLine("401 for x-honeycomb-team: \\[redacted\\] \\(x-team=\\[redacted\\]\\), Content-Type: application/json"));
});

test("no span carries content with OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT=true, which is no value of the conventions' variable (SPAN_ONLY is): no message, prompt, argument or result", async (t) => {
  const before = process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT;
  process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT = "true";
  t.after(() => (before === undefined ? delete process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT : (process.env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT = before)));
  const { spans } = await tracedRun(t, { env: { ...ON, OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "true" } });
  assert.ok(spans.length >= 4, "the run was traced");
  for (const span of spans) {
    for (const [key, value] of Object.entries(span.attributes)) {
      assert.doesNotMatch(key, /message|prompt|instruction|content|argument|result|input\.value|output\.value/i, `${span.name} has no content attribute`);
      assert.ok(![SECRET_WORDS, SECRET_ARG, `wrote ${SECRET_ARG}`].some((text) => String(value).includes(text)), `${span.name}.${key} holds no content`);
    }
    assert.deepEqual(span.events, [], `${span.name} has no events (content's other home)`);
  }
});

// Content capture: opt-in (otel/content.ts). The pinned conventions' content attributes, GENAI_SPANS
// https://github.com/open-telemetry/semantic-conventions-genai/blob/d0e74ba6c48bcc4ded473b1828a8212f06b23753/docs/gen-ai/gen-ai-spans.md#L531-L569
// (gen_ai.system_instructions, gen_ai.input.messages, gen_ai.output.messages on the agent's span; gen_ai.tool.call.arguments
// and gen_ai.tool.call.result on a tool's), off unless the runner's environment opts in.
const CONTENT_KEYS = ["gen_ai.system_instructions", "gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result"];
const CAPTURE = { OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true" };
/** A value the runner's redactor holds, in every piece of content a run says. */
const HELD_CONTENT = `held-${"content"}-value-7731`;
const withoutContent = (tree) => tree.map(({ attributes, children, ...rest }) => ({ ...rest, attributes: Object.fromEntries(Object.entries(attributes).filter(([key]) => !CONTENT_KEYS.includes(key))), children: withoutContent(children) }));

test("content off is byte-for-byte today's trace: with no capture variable, one set false, NO_CONTENT, EVENT_ONLY, an invalid value, or NO_CONTENT over the message one, a run with a system prompt has the golden tree, no event, no link, no dropped attribute", async (t) => {
  const offs = [{}, { OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "false" }, { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "NO_CONTENT" }, { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "EVENT_ONLY" }, { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "true" }, { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "no_content", ...CAPTURE }];
  const golden = JSON.parse(readFileSync(GOLDEN, "utf8"));
  for (const off of offs) {
    const { spans, row } = await tracedRun(t, { env: { ...ON, ...off }, system: ["You are the launch agent."] });
    assert.equal(row.state, "ended", JSON.stringify(off));
    assert.deepEqual(treeOf(spans), golden, `${JSON.stringify(off)}: the golden trace`);
    for (const span of spans) {
      assert.deepEqual([span.events, span.links, span.droppedAttributesCount, span.droppedEventsCount, span.droppedLinksCount, span.status.message], [[], [], 0, 0, 0, undefined], `${JSON.stringify(off)}: ${span.name} has nothing more`);
    }
  }
});

test("content on (OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true): the run's span carries its system prompt, its input and the model's text, its tool's span the call's arguments and result, each as the conventions' JSON and through the runner's redactor; every other attribute is the golden one", async (t) => {
  const { spans, row } = await tracedRun(t, {
    env: { ...ON, ...CAPTURE },
    system: [`Rules: keep ${HELD_CONTENT} out.`, "Answer briefly."],
    input: `Launch with ${HELD_CONTENT} now`,
    said: { words: `Launching ${HELD_CONTENT}`, arg: `line ${HELD_CONTENT}` },
    redact: secretRedactor([HELD_CONTENT]),
  });
  assert.equal(row.state, "ended", JSON.stringify(row));
  assert.deepEqual(withoutContent(treeOf(spans)), JSON.parse(readFileSync(GOLDEN, "utf8")), "past its content, the golden trace");
  const holding = spans.filter((span) => [span.name, ...Object.values(span.attributes)].some((value) => String(value).includes(HELD_CONTENT)));
  assert.deepEqual(holding.map((span) => span.name), [], "no span holds the held value");
  const root = spans.find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent");
  assert.deepEqual(JSON.parse(root.attributes["gen_ai.system_instructions"]), [{ type: "text", content: "Rules: keep [redacted] out." }, { type: "text", content: "Answer briefly." }]);
  assert.deepEqual(JSON.parse(root.attributes["gen_ai.input.messages"]), [{ role: "user", parts: [{ type: "text", content: "Launch with [redacted] now" }] }]);
  assert.deepEqual(JSON.parse(root.attributes["gen_ai.output.messages"]), [{ role: "assistant", parts: [{ type: "text", content: "Launching [redacted]" }] }]);
  const tool = spans.find((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
  assert.deepEqual(JSON.parse(tool.attributes["gen_ai.tool.call.arguments"]), { line: "line [redacted]" });
  assert.equal(tool.attributes["gen_ai.tool.call.result"], "wrote line [redacted]");
  for (const chat of chatSpans(spans)) assert.deepEqual(CONTENT_KEYS.filter((key) => chat.attributes[key] !== undefined), [], `${chat.name}: a request's body is its harness's, read by no span`);
});

test("the capture switch: OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT (the pinned conventions' variable) decides when set, SPAN_ONLY or SPAN_AND_EVENT in any case turning it on; else OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true; nothing else", async () => {
  const { contentOn } = await import("../dist/otel/content.js");
  const cases = [
    [{}, false],
    [CAPTURE, true],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: " TRUE " }, true],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "1" }, false],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "false" }, false],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" }, true],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "span_and_event" }, true],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "EVENT_ONLY" }, false],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "NO_CONTENT", ...CAPTURE }, false],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "true", ...CAPTURE }, false],
    [{ OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "  ", ...CAPTURE }, true],
  ];
  for (const [env, on] of cases) assert.equal(contentOn(env), on, JSON.stringify(env));
  assert.equal((await genAiTracing({ ...ON, ...CAPTURE }, { exporter: new InMemorySpanExporter() })).content, true, "a tracing made with it on says so");
  assert.equal((await genAiTracing(ON, { exporter: new InMemorySpanExporter() })).content, false, "and off");
});

test("content is capped: each content attribute is at most CONTENT_MAX bytes, a message list still the conventions' JSON with its newest messages whole, the most messages kept MESSAGES_MAX, and a cut marked", async () => {
  const { CONTENT_MAX, CUT_MARK, MESSAGES_MAX } = await import("../dist/otel/content.js");
  const big = "é".repeat(CONTENT_MAX);
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing({ ...ON, ...CAPTURE }, { exporter });
  const trace = tracing.open({ startedAt: Date.now(), redact: (text) => text });
  trace.known({ runId: "run-1", harness: "pi" });
  trace.event({ type: "instructions", parts: [big, "Answer briefly."] });
  for (let n = 0; n < MESSAGES_MAX + 10; n++) trace.event({ type: "input", text: `ask ${n}` });
  trace.event({ type: "input", text: big });
  trace.event({ type: "input", text: "the last ask" });
  trace.event({ type: "text", delta: big });
  trace.event({ type: "text", delta: big });
  trace.event({ type: "text_end" });
  trace.event({ type: "text", delta: "the final " });
  trace.event({ type: "text", delta: "answer" });
  trace.event({ type: "tool_start", callId: "c1", name: "write", args: JSON.stringify({ line: big }) });
  trace.event({ type: "tool_end", callId: "c1", isError: false, result: big });
  trace.event({ type: "turn_end", status: "completed" });
  await trace.end();
  const spans = exporter.getFinishedSpans();
  for (const span of spans) for (const key of CONTENT_KEYS) {
    if (span.attributes[key] !== undefined) assert.ok(Buffer.byteLength(span.attributes[key], "utf8") <= CONTENT_MAX, `${span.name}.${key}: ${Buffer.byteLength(span.attributes[key], "utf8")} bytes`);
  }
  const root = spans.find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent");
  const inputs = JSON.parse(root.attributes["gen_ai.input.messages"]);
  assert.ok(inputs.length <= MESSAGES_MAX, `at most MESSAGES_MAX: ${inputs.length}`);
  assert.ok(inputs.every((message) => message.role === "user" && message.parts.length === 1 && message.parts[0].type === "text"));
  assert.equal(inputs.at(-1).parts[0].content, "the last ask", "the newest whole");
  assert.ok(inputs.some((message) => message.parts[0].content.endsWith(CUT_MARK)), "the long one cut, and marked");
  const outputs = JSON.parse(root.attributes["gen_ai.output.messages"]);
  assert.equal(outputs.length, 2, "two messages: the one text_end closed, and the one its turn's end did");
  assert.ok(outputs[0].parts[0].content.endsWith(CUT_MARK));
  assert.equal(outputs[1].parts[0].content, "the final answer");
  const system = JSON.parse(root.attributes["gen_ai.system_instructions"]);
  assert.deepEqual(system.at(-1), { type: "text", content: "Answer briefly." });
  const tool = spans.find((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
  assert.ok(tool.attributes["gen_ai.tool.call.arguments"].endsWith(CUT_MARK));
  assert.ok(tool.attributes["gen_ai.tool.call.result"].endsWith(CUT_MARK));
});

test("a held value split across a value's JSON strings, or across its messages, is cut: each attribute is checked whole by the run's redactor, as well as string by string", async () => {
  const held = `held-${"split"}-value-9042-abcdef`;
  const [front, back] = [held.slice(0, 14), held.slice(14)];
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing({ ...ON, ...CAPTURE }, { exporter });
  const trace = tracing.open({ startedAt: Date.now(), redact: heldRedactor(secretRedactor([held])) });
  trace.known({ runId: "run-1", harness: "pi" });
  trace.event({ type: "input", text: front });
  trace.event({ type: "input", text: back });
  trace.event({ type: "tool_start", callId: "call-1", name: "write", args: JSON.stringify([front, back]) });
  trace.event({ type: "tool_end", callId: "call-1", isError: false, result: JSON.stringify({ a: front, b: back }) });
  trace.event({ type: "turn_end", status: "completed" });
  await trace.end();
  const spans = exporter.getFinishedSpans();
  const values = spans.flatMap((span) => Object.values(span.attributes).map(String));
  const joined = values.join(" ").replaceAll(/[^A-Za-z0-9-]/g, "");
  assert.ok(!joined.includes(held), `no attribute holds the value, its halves joined: ${values.filter((value) => value.includes(front) || value.includes(back))}`);
  const tool = spans.find((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
  for (const key of ["gen_ai.tool.call.arguments", "gen_ai.tool.call.result"]) {
    assert.ok(!String(tool.attributes[key]).includes(front) || !String(tool.attributes[key]).includes(back), `${key}: ${tool.attributes[key]}`);
  }
});

test("each message given to the model is said once, once its session placed it: a steer placed again under its request id is one message, one the session refused none", async () => {
  const { inputSaid } = await import("../dist/otel/content.js");
  const placed = [];
  let refuse = false;
  const session = {
    state: "idle",
    async send(text, options) { placed.push(["send", text, options?.id]); },
    async steer(text, id) {
      if (refuse) throw new Error("not placed");
      placed.push(["steer", text, id]);
    },
  };
  const said = [];
  const heard = inputSaid(session, (text) => said.push(text));
  await heard.send("the input", { id: "input" });
  await heard.steer("a steer", "steer-1");
  await heard.steer("a steer", "steer-1", "steer");
  refuse = true;
  await assert.rejects(heard.steer("a refused steer", "steer-2"), /not placed/);
  refuse = false;
  await heard.steer("no id");
  await heard.steer("no id");
  assert.deepEqual(said, ["the input", "a steer", "no id", "no id"], "one per request id; a refused one never");
  assert.equal(heard.state, "idle", "every other member is the session's own");
  assert.equal(placed.length, 5, "every call still reaches the session");
});

test("a failed call's result is on no span (the conventions keep a result for a call that succeeded), nor a refused call's arguments", async () => {
  const exporter = new InMemorySpanExporter();
  const trace = (await genAiTracing({ ...ON, ...CAPTURE }, { exporter })).open({ startedAt: Date.now() });
  trace.known({ runId: "run-1", harness: "pi" });
  trace.event({ type: "tool_start", callId: "f1", name: "write", args: "{}" });
  trace.event({ type: "tool_end", callId: "f1", isError: true, result: "disk full" });
  trace.event({ type: "tool_start", callId: "r1", refused: true, args: '{"rm":"-rf"}' });
  trace.event({ type: "tool_end", callId: "r1", isError: true, result: "no such tool" });
  await trace.end();
  const byCall = Object.fromEntries(exporter.getFinishedSpans().filter((span) => span.attributes["gen_ai.tool.call.id"]).map((span) => [span.attributes["gen_ai.tool.call.id"], span]));
  assert.equal(byCall.f1.attributes["gen_ai.tool.call.arguments"], "{}");
  assert.equal(byCall.f1.attributes["gen_ai.tool.call.result"], undefined);
  assert.equal(byCall.r1.attributes["gen_ai.tool.call.arguments"], undefined);
  assert.equal(byCall.r1.attributes["gen_ai.tool.call.result"], undefined);
});

test("a plan harness's turn opens on its model's first event, never on its input or its system prompt: content events start no chat span", async () => {
  const exporter = new InMemorySpanExporter();
  const trace = (await genAiTracing({ ...ON, ...CAPTURE }, { exporter })).open({ startedAt: Date.now() });
  trace.known({ runId: "run-1", harness: "plan-cli", plan: true, model: "auto" });
  trace.event({ type: "instructions", parts: ["Be brief."] });
  trace.event({ type: "input", text: "Hello." });
  await trace.end();
  assert.deepEqual(chatSpans(exporter.getFinishedSpans()).map((span) => span.name), [], "no turn ran");
});

test("a run's process posts content only when its runner captures it, its text as one post per message, cut first; the runner redacts and caps what it posts, and a runner that does not capture drops it", async () => {
  const steps = (trace) => {
    trace.known({ runId: "run-other", harness: "pi" });
    trace.event({ type: "instructions", parts: [`System ${HELD_CONTENT}`] });
    trace.event({ type: "input", text: `Ask ${HELD_CONTENT}` });
    for (const word of ["Answer ", HELD_CONTENT, " done"]) trace.event({ type: "text", delta: word });
    trace.event({ type: "tool_start", callId: "c1", name: "write", args: JSON.stringify({ line: HELD_CONTENT }) });
    trace.event({ type: "tool_end", callId: "c1", isError: false, result: `wrote ${HELD_CONTENT}` });
    trace.event({ type: "turn_end", status: "completed" });
  };
  const postsOf = (content) => {
    const posts = [];
    // Each post as its channel carries it: V8-serialized, read back on the runner's side.
    const posted = postedTracing((method, args) => posts.push([method, deserialize(serialize(args))]), content);
    const trace = posted.open({ startedAt: Date.now() });
    steps(trace);
    void trace.end();
    return posts;
  };
  const quiet = postsOf(false);
  const contentFree = (event) => !["instructions", "input", "text", "text_end"].includes(event.type) && event.args === undefined && event.result === undefined;
  assert.ok(quiet.every(([method, args]) => method !== "event" || contentFree(args[0])), `a process told nothing posts no content: ${JSON.stringify(quiet)}`);
  const loud = postsOf(true);
  assert.equal(loud.filter(([method, args]) => method === "event" && args[0].type === "text").length, 1, "its three deltas, one post");
  for (const [captures, posts] of [[true, loud], [false, loud], [false, quiet]]) {
    const exporter = new InMemorySpanExporter();
    const runner = tracePosts(await genAiTracing({ ...ON, ...(captures ? CAPTURE : {}) }, { exporter }), "run-own", secretRedactor([HELD_CONTENT]));
    for (const [method, args] of posts) runner.post(method, args);
    await until(() => exporter.getFinishedSpans().some((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"), "the trace ended");
    const spans = exporter.getFinishedSpans();
    assert.ok(spans.every((span) => Object.values(span.attributes).every((value) => !String(value).includes(HELD_CONTENT))), "no span holds the held value");
    const root = spans.find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent");
    const tool = spans.find((span) => span.attributes["gen_ai.operation.name"] === "execute_tool");
    if (captures) {
      assert.deepEqual(JSON.parse(root.attributes["gen_ai.output.messages"]), [{ role: "assistant", parts: [{ type: "text", content: "Answer [redacted] done" }] }]);
      assert.deepEqual(JSON.parse(root.attributes["gen_ai.input.messages"]), [{ role: "user", parts: [{ type: "text", content: "Ask [redacted]" }] }]);
      assert.deepEqual(JSON.parse(root.attributes["gen_ai.system_instructions"]), [{ type: "text", content: "System [redacted]" }]);
      assert.deepEqual(JSON.parse(tool.attributes["gen_ai.tool.call.arguments"]), { line: "[redacted]" });
      assert.equal(tool.attributes["gen_ai.tool.call.result"], "wrote [redacted]");
    } else {
      for (const span of spans) assert.deepEqual(CONTENT_KEYS.filter((key) => span.attributes[key] !== undefined), [], `${span.name}: a runner that does not capture keeps none`);
    }
  }
});

test("no run is handed the capture variables: the runner reads them, the run environment and a CLI's have neither", () => {
  const runs = runEnv({ PATH: "/usr/bin:/bin", ...ON, ...CAPTURE, OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_ONLY" });
  assert.deepEqual(Object.getOwnPropertyNames(runs).filter((name) => name.includes("CAPTURE")), []);
  assert.deepEqual(Object.getOwnPropertyNames(cliRunEnv(runs, "/data")).filter((name) => name.includes("CAPTURE")), []);
});

test("sampled per run: OTEL_TRACES_SAMPLER=always_off exports no span of the run, and its run is as it was", async (t) => {
  const { spans, row } = await tracedRun(t, { env: { ...ON, OTEL_TRACES_SAMPLER: "parentbased_always_off" } });
  assert.equal(row.state, "ended");
  assert.equal(spans.length, 0, `none: ${spans.map((span) => span.name)}`);
});

test("off unless an OTLP endpoint is named, and OTEL_SDK_DISABLED wins", async () => {
  assert.equal(otelOn({}), false);
  assert.equal(otelOn({ OTEL_EXPORTER_OTLP_ENDPOINT: "  " }), false);
  assert.equal(otelOn({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector:4318/v1/traces" }), true);
  assert.equal(otelOn({ ...ON, OTEL_SDK_DISABLED: "true" }), false);
  assert.equal(await genAiTracing({}), undefined);
});

test("off by default: a whole run with no OTEL_* set loads no @opentelemetry module and starts no exporter", () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")));
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, [new URL("./fixtures/otel-off-run.mjs", import.meta.url).pathname], { env: { ...env, AGENTRUN_TELEMETRY: "0" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, `the run: ${child.stdout}\n${child.stderr}`);
  const said = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.equal(said.state, "ended", "the run ended");
  assert.deepEqual(said.loaded, [], "no @opentelemetry module was loaded");
  assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /\[otel\]/, "off, the runner's start says nothing of tracing");
  // The same probe sees them once tracing is on: its silence above is no blind spot.
  assert.ok(said.loadedOn.includes("@opentelemetry/resources"), `on, the SDK's modules load: ${JSON.stringify(said.loadedOn)}`);
});

test("the mapping: an MCP tool is an extension called with tools/call; a request that did not answer has error.type and no usage", () => {
  const run = { runId: "run-1", harness: "pi" };
  const mcp = toolAttributes(run, { name: "mcp__docs__search", callId: "c1", mcp: true });
  assert.equal(mcp["gen_ai.tool.type"], "extension");
  assert.equal(mcp["mcp.method.name"], "tools/call");
  assert.equal(toolAttributes(run, { name: "bash", callId: "c2" })["gen_ai.tool.type"], "function");
  assert.equal(toolAttributes(run, { name: "bash", callId: "c2" })["mcp.method.name"], undefined);
  const usage = { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, usd: 0 };
  const lost = chatAttributes(run, { model: "m" }, usage, { end: "lost", label: "gateway_timeout" });
  assert.equal(lost["error.type"], "gateway_timeout");
  assert.equal(lost["gen_ai.usage.input_tokens"], undefined);
  assert.equal(chatAttributes(run, { model: "m" }, usage, { end: "answered", usd: 0, label: "error" })["error.type"], "provider_error");
  assert.deepEqual(chatAttributes(run, { model: "m" }, usage, { end: "answered", usd: 0, label: "filtered" })["gen_ai.response.finish_reasons"], ["content_filter"]);
  assert.equal(chatAttributes(run, { model: "m" }, { ...usage, cut: true })["error.type"], "cut");
  // The rename table: OpenTelemetry's name for a cache write and Sentry's, both.
  assert.deepEqual(USAGE_ATTRIBUTES.cacheWrite, ["gen_ai.usage.cache_write.input_tokens", "gen_ai.usage.cache_creation.input_tokens"]);
  assert.deepEqual(routeTrace({ named: "anthropic/claude-opus-4-1", origin: "https://api.anthropic.com/v1", model: "claude-opus-4-1" }), { provider: "anthropic", serverAddress: "api.anthropic.com", model: "claude-opus-4-1" });
  assert.deepEqual(routeTrace({ named: "nameless", origin: "not a url" }), {});
});

test("the mapping: a request that came by another route (a subagent's tier) names that route's provider and host, never the run's", () => {
  const run = { runId: "run-1", harness: "pi", provider: "anthropic", serverAddress: "api.anthropic.com", routes: new Map([["fast", { provider: "openai", serverAddress: "api.openai.com" }]]) };
  const own = chatAttributes(run, { model: "claude-sonnet-4.5" });
  assert.equal(own["gen_ai.provider.name"], "anthropic");
  assert.equal(own["server.address"], "api.anthropic.com");
  const tier = chatAttributes(run, { model: "gpt-5-mini", route: "fast" });
  assert.equal(tier["gen_ai.provider.name"], "openai");
  assert.equal(tier["server.address"], "api.openai.com");
  // A route the run does not know names no provider at all, never the run's by mistake.
  const unknown = chatAttributes(run, { model: "x", route: "strong" });
  assert.equal(unknown["gen_ai.provider.name"], undefined);
  assert.equal(unknown["server.address"], undefined);
});

test("a translated route's trace names the host its requests go to (OpenRouter's), never the route's own placeholder origin; the faux model's names none", async () => {
  // OpenRouter speaks Chat Completions, which pi's session does not: the runner's route translates it, its proxy on the
  // route's own origin. The trace is the one a run's spec carries (adapter-run-spec.ts), its chat span's server.address.
  const routed = await routeOf("openrouter/openai/gpt-6.1-sol", { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` });
  assert.equal(routed.provider.origin, ROUTE_ORIGIN);
  const trace = traceOfRoute(routed);
  assert.deepEqual(trace, { provider: "openrouter", serverAddress: "openrouter.ai", model: "openai/gpt-6.1-sol" });
  const chat = chatAttributes({ runId: "run-1", harness: "pi", ...trace }, { model: "openai/gpt-6.1-sol" });
  assert.equal(chat["server.address"], "openrouter.ai");
  // The faux model's requests go nowhere: no host at all, never its stand-in's or the route's.
  const faux = traceOfRoute(await routeOf(undefined, { AGENTRUN_SERVE_FAUX: new URL("./fixtures/faux-at-once.mjs", import.meta.url).pathname }));
  assert.equal(faux.serverAddress, undefined);
  for (const each of [trace, faux]) assert.doesNotMatch(JSON.stringify(each), /model-route\.invalid|localhost/);
});

/** A trace made directly (no run), into memory: its finished spans once `steps` ran on it and it ended. */
async function directTrace(steps, exporter = new InMemorySpanExporter()) {
  const tracing = await genAiTracing(ON, { exporter });
  const trace = tracing.open({ startedAt: Date.now() });
  await steps(trace);
  await trace.end();
  return exporter.getFinishedSpans();
}

test("a plan harness's turn whose only event is its turn_end (no text, no tool) still has its chat span", async () => {
  const spans = await directTrace((trace) => {
    trace.known({ runId: "run-1", harness: "plan-cli", plan: true, model: "auto" });
    trace.event({ type: "turn_end", status: "completed" });
  });
  const chats = chatSpans(spans);
  assert.equal(chats.length, 1, `one turn, one chat span: ${spans.map((span) => span.name)}`);
  assert.equal(chats[0].attributes["agentrun.billing"], "plan");
  assert.equal(chats[0].status.code, 0, "it ended as its turn did, not interrupted");
});

/** An exporter that never answers: each span it was handed (the export's answer never given), and each flush asked of
 *  it (never resolved). */
function hangingExporter() {
  const exporter = { exported: [], flushes: 0, export: (spans) => void exporter.exported.push(...spans), shutdown: async () => {}, forceFlush: () => ((exporter.flushes += 1), new Promise(() => {})) };
  return exporter;
}

test("a claim's end never waits on the collector: with an exporter that never answers, it has ended by the next turn of the event loop, and asked no flush", async () => {
  const hanging = hangingExporter();
  const tracing = await genAiTracing(ON, { exporter: hanging });
  const trace = tracing.open({ startedAt: Date.now() });
  trace.known({ runId: "run-1", harness: "pi", provider: "anthropic" });
  trace.request("claude-sonnet-4.5")({ input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 });
  trace.event({ type: "tool_start", callId: "c1", name: "bash", args: {} });
  trace.event({ type: "tool_end", callId: "c1", name: "bash", isError: false });
  let ended = false;
  void trace.end().then(() => (ended = true));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ended, true, "the claim's end did not wait for the export");
  assert.ok(hanging.exported.some((span) => span.name === "invoke_agent"), "its spans were handed to the exporter, unanswered");
  assert.equal(hanging.flushes, 0, "no flush was asked");
});

test("under the runner subcommand (each run a process of its own), a run's release waits on no collector: its process sends nothing, its runner's exporter takes its spans, and no flush comes before the release", { timeout: 120_000 }, async (t) => {
  // A collector that takes a request and never answers: what a run's process would wait on if it sent its own spans.
  // Only a POST is an export: a GET or HEAD is a prober finding the port, never a span. The endpoint is this process's too, so
  // the server's own request spans (otel/request-spans.ts, made by the runner's start) go here, on their batch's 5 s timer:
  // what is read of each post is its spans, to tell the run's from the server's.
  // Once the run's claim is released the collector answers, what it held first and all after, so this process's flush ends.
  const asked = [];
  const posted = [];
  const held = [];
  let answering = false;
  const answer = (res) => res.writeHead(200, { "content-type": "application/json" }).end("{}");
  const collector = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST") {
        try {
          for (const { scopeSpans = [] } of JSON.parse(body).resourceSpans ?? []) for (const { spans = [] } of scopeSpans) for (const { traceId, name } of spans) posted.push({ traceId, name });
        } catch {
          posted.push({ traceId: null, name: `(a body that is not OTLP JSON: ${body.slice(0, 80)})` });
        }
      }
      if (answering) answer(res);
      else held.push(res);
    });
  });
  await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    collector.closeAllConnections();
    collector.close();
  });
  withEnv(t, { OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${collector.address().port}` });
  const hanging = hangingExporter();
  // The runner's tracing, its flush a spy that never answers: a release that waited on it would never come. It takes the
  // run's end 300 ms late, as a post the runner handles after the run's release does (a slow runner, CI's Postgres).
  let flushed = 0;
  const late = (trace) => {
    const end = trace.end;
    trace.end = (...args) => new Promise((resolve) => setTimeout(resolve, 300)).then(() => end.apply(trace, args));
    return trace;
  };
  const tracing = genAiTracing(ON, { exporter: hanging, log: () => {} }).then((made) => ({ open: (...args) => late(made.open(...args)), flush: () => ((flushed += 1), new Promise(() => {})) }));
  const server = await serve(t, { childRuns: { tracing } });
  const made = await whenFree(() => server.api("POST", "/agents", agent("traced")));
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const run = await whenFree(() => server.api("POST", "/agents/traced/runs", { input: { content: "Hello." } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(server.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  await until(async () => (await server.store.runs.get(run.body.run_id)).runner === null, "the run's claim was released", 20_000);
  // This process's own spans, sent now rather than on their timer: once the flush ends, every post they make has come, and
  // none of them is the run's.
  answering = true;
  for (const res of held.splice(0)) answer(res);
  await flushTraces();
  const runs = posted.filter((span) => span.traceId === traceIdOf(run.body.run_id) || /^(?:invoke_agent|chat|execute_tool)\b/.test(span.name) || span.traceId === null);
  assert.deepEqual(runs, [], `the run's process sent no span to the collector itself (all it was asked: ${JSON.stringify(asked)}; spans: ${JSON.stringify(posted)})`);
  // The run's process posts its root span's end to the runner and releases its claim without waiting for it (by design),
  // so the release can be seen before the runner has taken the post: the span comes, the order of the two is not ours.
  await until(() => hanging.exported.some((span) => span.name.startsWith("invoke_agent ")), "the runner's exporter took the run's root span", 10_000);
  assert.equal(flushed, 0, "no flush of the runner's tracing before the run's release");
  assert.equal(hanging.flushes, 0, "no flush of the exporter before the run's release");
});

test("a run whose root span failed to start leaves its trace id to no later span", async () => {
  let thrown = false;
  const failing = { runId: "run-a", get harness() { if (!thrown) { thrown = true; throw new Error("no name yet"); } return "pi"; } };
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing(ON, { exporter, log: () => {} });
  const a = tracing.open();
  a.known(failing);
  // The next span that starts a trace of its own (here run-a's chat, its root never made) takes a fresh id.
  a.request("m")({ input: 1, output: 1, usd: 0 }, { end: "answered", usd: 0 });
  const b = tracing.open();
  b.known({ runId: "run-b", harness: "pi" });
  await b.end();
  await a.end();
  const spans = exporter.getFinishedSpans();
  const ids = spans.map((span) => [span.name, span.spanContext().traceId]);
  assert.ok(!ids.some(([, id]) => id === traceIdOf("run-a")), `run-a's id is on no span: ${JSON.stringify(ids)}`);
  assert.equal(spans.find((span) => span.name === "invoke_agent").spanContext().traceId, traceIdOf("run-b"));
});

test("a turn that did not complete cuts its own calls, never one an earlier turn left going", async () => {
  const spans = await directTrace((trace) => {
    trace.known({ runId: "run-1", harness: "pi" });
    trace.event({ type: "tool_start", callId: "outlived", name: "subagent", args: {} });
    trace.event({ type: "turn_end", status: "completed" });
    trace.event({ type: "tool_start", callId: "own", name: "bash", args: {} });
    trace.event({ type: "turn_end", status: "interrupted" });
    trace.event({ type: "tool_end", callId: "outlived", name: "subagent", isError: false });
  });
  const byCall = Object.fromEntries(spans.filter((span) => span.attributes["gen_ai.tool.call.id"]).map((span) => [span.attributes["gen_ai.tool.call.id"], span]));
  assert.equal(byCall.own.attributes["error.type"], "interrupted", "the cut turn's own call");
  assert.equal(byCall.outlived.status.code, 0, "the earlier turn's call ended by its own end, ok");
  assert.equal(byCall.outlived.attributes["error.type"], undefined);
});

test("no OTEL_* setting reaches a run: the run environment and a CLI's have none, and the runner's exporter is configured from its own", () => {
  const server = { PATH: "/usr/bin:/bin", OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.invalid:4318/", OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20dummy-otlp-key,x-team=jobs", OTEL_SERVICE_NAME: "agentrun-prod" };
  const runs = runEnv(server);
  assert.deepEqual(Object.getOwnPropertyNames(runs).filter((name) => name.startsWith("OTEL_")), [], "the run environment has no OTEL_* at all");
  assert.equal(runs.OTEL_EXPORTER_OTLP_HEADERS, undefined, "not even by name");
  const cli = cliRunEnv(runs, "/data");
  assert.deepEqual(Object.getOwnPropertyNames(cli).filter((name) => name.startsWith("OTEL_")), [], "a CLI harness's environment has none");
  assert.deepEqual(exporterConfig(server), { url: "http://collector.invalid:4318/v1/traces", headers: { Authorization: "Bearer dummy-otlp-key", "x-team": "jobs" } });
  assert.deepEqual(exporterConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://c/traces", OTEL_EXPORTER_OTLP_TIMEOUT: "500" }), { url: "http://c/traces", headers: {}, timeoutMillis: 500 });
});

test("an OTLP endpoint with a user, password, query or fragment is refused by name, its origin alone said; http stays, as OTLP allows", () => {
  const FAKE = "not-a-secret";
  const credentialed = "https://agent:" + FAKE + "@collector.example";
  for (const variable of ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]) {
    for (const url of [credentialed, "https://collector.example/?key=not-a-secret", "https://collector.example/#not-a-secret"]) {
      assert.throws(() => exporterConfig({ [variable]: url }), (error) => {
        assert.match(error.message, new RegExp(`^${variable} `), url);
        assert.match(error.message, /https:\/\/collector\.example/, url);
        assert.doesNotMatch(error.message, /not-a-secret|key=|agent:/, url);
        return true;
      }, `${variable}=${url}`);
    }
  }
  assert.equal(exporterConfig({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost:4318" }).url, "http://localhost:4318/v1/traces", "a local collector over http");
  assert.equal(exporterConfig({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://collector.example:4318/v1/traces" }).url, "http://collector.example:4318/v1/traces");
});

test("the exporter's URL: the endpoint as the rule normalized it plus /v1/traces, so an empty query or fragment never holds the path; a traces endpoint, checked, as given", () => {
  for (const [env, url] of [
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/?" }, "https://collector.example/v1/traces"],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/otlp/#" }, "https://collector.example/otlp/v1/traces"],
    [{ OTEL_EXPORTER_OTLP_ENDPOINT: "HTTPS://Collector.Example:443/" }, "https://collector.example/v1/traces"],
    // The spec uses a signal's own endpoint as it is: a collector or proxy may tell /ingest/ from /ingest.
    [{ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/ingest/" }, "https://collector.example/ingest/"],
    [{ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://collector.example/v1/traces?" }, "https://collector.example/v1/traces?"],
  ]) assert.equal(exporterConfig(env).url, url, JSON.stringify(env));
});

test("pi: a native extension's tool and a session's native tool each have one execute_tool span, as a host tool has, none twice", { timeout: 90_000 }, async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const exporter = new InMemorySpanExporter();
  const parameters = { type: "object", properties: {} };
  const browse = defineTool({ name: "browse", description: "Browses.", parameters, replay: "safe", execute: async () => ({ output: [{ type: "text", text: SECRET_ARG }] }) });
  const ask = defineTool({ name: "ask_person", description: "Asks.", parameters, replay: "safe", execute: async () => ({ output: [{ type: "text", text: "no one" }], isError: true }) });
  const write = { name: "write", description: "Write a line.", inputSchema: parameters, replay: "never", call: async () => ({ text: "wrote" }) };
  const script = [{ calls: [{ call: "browse" }, { call: "ask_person" }, { call: "write" }] }, { say: "done" }];
  const createLoop = createAdapterLoop(
    (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, fetch: scriptedOrigin(script), price: () => 0, extensions: [defineExtension({ name: "native-browse", tools: [browse] })], tools: [ask] }),
      session: { key: "root", label: "root", system: ["Follow the script."], tools: [write], context: "fresh" },
      input: "Follow the script.",
      hooks: quiet,
      gate: () => "allow",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
    }),
    { tracing: genAiTracing(ON, { exporter }) },
  );
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return (now.state === "ended" || now.state === "failed") && now.runner === null && now;
  }, "the run ended and released", 60_000);
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
  const spans = exporter.getFinishedSpans();
  const tools = spans.filter((span) => span.attributes["gen_ai.operation.name"] === "execute_tool").map((span) => span.name).sort();
  assert.deepEqual(tools, ["execute_tool ask_person", "execute_tool browse", "execute_tool write"], `one span per call: ${spans.map((span) => span.name)}`);
  const asked = spans.find((span) => span.name === "execute_tool ask_person");
  assert.equal(asked.status.code, 2, "a native tool's error result fails its span");
  assert.equal(asked.attributes["error.type"], "tool_error");
  assert.ok(spans.every((span) => Object.values(span.attributes).every((value) => !String(value).includes(SECRET_ARG))), "no result text on any span");
});

test("pi with content on: the turn's answer is the run's output message, a native tool's result and a host tool's are their spans', every value redacted; an error's result is none", { timeout: 90_000 }, async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const exporter = new InMemorySpanExporter();
  const parameters = { type: "object", properties: { url: { type: "string" } } };
  const browse = defineTool({ name: "browse", description: "Browses.", parameters, replay: "safe", execute: async () => ({ output: [{ type: "text", text: `page ${HELD_CONTENT}` }] }) });
  const ask = defineTool({ name: "ask_person", description: "Asks.", parameters, replay: "safe", execute: async () => ({ output: [{ type: "text", text: "no one" }], isError: true }) });
  const write = { name: "write", description: "Write a line.", inputSchema: parameters, replay: "never", call: async () => ({ text: `wrote ${HELD_CONTENT}` }) };
  const script = [{ calls: [{ call: "browse", args: { url: `https://example.invalid/${HELD_CONTENT}` } }, { call: "ask_person" }, { call: "write" }] }, { say: `done ${HELD_CONTENT}` }];
  const createLoop = createAdapterLoop(
    (_claim, run) => ({
      adapter: piAdapter({ redact: heldRedactor((text) => text), run, model: MODEL, provider: { api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"x"}` }, fetch: scriptedOrigin(script), price: () => 0, extensions: [defineExtension({ name: "native-browse", tools: [browse] })], tools: [ask] }),
      session: { key: "root", label: "root", system: [`Follow the script; keep ${HELD_CONTENT} out.`], tools: [write], context: "fresh" },
      input: `Follow the script with ${HELD_CONTENT}.`,
      hooks: quiet,
      gate: () => "allow",
      runCap: { capUsd: () => undefined, modelOf: () => undefined },
    }),
    { tracing: genAiTracing({ ...ON, ...CAPTURE }, { exporter }) },
  );
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING, redact: secretRedactor([HELD_CONTENT]) });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await opened.server.runs.get("run-1");
    return (now.state === "ended" || now.state === "failed") && now.runner === null && now;
  }, "the run ended and released", 60_000);
  assert.equal(row.state, "ended", `the run ended: ${JSON.stringify(row)}`);
  // The run can release its claim before the trace ends and the exporter receives its root span.
  const agent = await until(
    () => exporter.getFinishedSpans().find((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent"),
    "the run's invoke_agent span was exported",
  );
  const spans = exporter.getFinishedSpans();
  assert.ok(!JSON.stringify(spans.map((span) => span.attributes)).includes(HELD_CONTENT), "every value went through the runner's redactor");
  assert.deepEqual(JSON.parse(agent.attributes["gen_ai.system_instructions"]), [{ type: "text", content: "Follow the script; keep [redacted] out." }]);
  const given = JSON.parse(agent.attributes["gen_ai.input.messages"]);
  assert.equal(given.length, 1, "one input");
  assert.equal(given[0].role, "user");
  assert.match(given[0].parts[0].content, /Follow the script with \[redacted\]\./);
  assert.deepEqual(JSON.parse(agent.attributes["gen_ai.output.messages"] ?? "null"), [{ role: "assistant", parts: [{ type: "text", content: "done [redacted]" }] }], "pi's answer is the run's output");
  const tool = (name) => spans.find((span) => span.name === `execute_tool ${name}`);
  assert.deepEqual(JSON.parse(tool("browse").attributes["gen_ai.tool.call.arguments"]), { url: "https://example.invalid/[redacted]" });
  assert.equal(tool("browse").attributes["gen_ai.tool.call.result"], "page [redacted]", "a pi-native tool's result");
  assert.equal(tool("write").attributes["gen_ai.tool.call.result"], "wrote [redacted]", "a host tool's result");
  assert.equal(tool("ask_person").attributes["gen_ai.tool.call.result"], undefined, "an error's result is never kept");
});

test("a request still open when the claim ends has its chat span ended interrupted, exported with the rest", async () => {
  const spans = await directTrace((trace) => {
    trace.known({ runId: "run-1", harness: "pi", provider: "anthropic" });
    trace.request("claude-sonnet-4.5");
  });
  const [chat] = chatSpans(spans);
  assert.ok(chat, `the open request's span was exported: ${spans.map((span) => span.name)}`);
  assert.equal(chat.status.code, 2);
  assert.equal(chat.attributes["error.type"], "interrupted");
  assert.deepEqual(Object.keys(chat.attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], "no usage on a request that never answered");
});


test("text a tool call types into a page is on no span: a fill or type action's value (into a password field or a plain one, in any key order), a typing tool's fields and every code-mode string that types (page.fill, locator.fill, page.type, locator.type, pressSequentially, keyboard.type, keyboard.insertText) are markers on gen_ai.tool.call.arguments; the action, its selector and every other argument are as given", async () => {
  const canary = (n) => `synthetic-${"canary"}-${n}`;
  const marker = (text) => `[typed text, ${text.length} chars]`;
  const scriptMarker = (text) => `[script with typed text, ${text.length} chars]`;
  const scripts = [
    `await page.fill('#password', '${canary(1)}')`,
    `await page.locator('input[name="email"]').fill(\`${canary(2)}\`)`,
    `await page.type('#q', "${canary(3)}")`,
    `await page.getByRole('textbox').type('${canary(4)}')`,
    `await page.locator('#code').pressSequentially('${canary(5)}')`,
    `await page.keyboard.type('${canary(6)}')`,
    `await page.keyboard.insertText('${canary(7)}')`,
    `run({ actions: [{ value: '${canary(8)}', op: 'fill', id: 'e2' }] })`,
    `run({ actions: [{ selector: 'input[type="password"]', action: 'type', text: '${canary(9)}' }] })`,
  ];
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing({ ...ON, ...CAPTURE }, { exporter });
  const trace = tracing.open({ startedAt: Date.now(), redact: (text) => text });
  trace.known({ runId: "run-1", harness: "pi" });
  const calls = [
    ["run", { actions: [{ op: "click", id: "e1" }, { op: "fill", id: "e2", value: canary(10) }, { value: canary(11), id: "e3", op: "fill" }, { op: "select", id: "e5", values: [canary(12)] }, { op: "press_key", key: "Enter" }, { op: "wait", seconds: 2 }] }],
    ["browser_type", { element: "Search box", ref: "e7", text: canary(13), submit: true }],
    ["mcp__browser__fill_form", { fields: [{ name: "Password", type: "password", ref: "e9", value: canary(14) }] }],
    ...scripts.map((code) => ["run", { code }]),
    ["write", { line: "keep this line", op: "append" }],
    ["run", { code: "await page.click('#submit'); await page.goto('https://example.test/')" }],
  ];
  calls.forEach(([name, args], n) => {
    trace.event({ type: "tool_start", callId: `call-${n}`, name, args: JSON.stringify(args) });
    trace.event({ type: "tool_end", callId: `call-${n}`, isError: false, result: "done" });
  });
  trace.event({ type: "turn_end", status: "completed" });
  await trace.end();
  const spans = exporter.getFinishedSpans();
  const values = spans.flatMap((span) => Object.values(span.attributes).map(String)).join("\n");
  for (let n = 1; n <= 14; n++) assert.ok(!values.includes(canary(n)), `canary ${n} is on no span`);
  const argsOf = (n) => JSON.parse(spans.find((span) => span.attributes["gen_ai.tool.call.id"] === `call-${n}`).attributes["gen_ai.tool.call.arguments"]);
  assert.deepEqual(argsOf(0), { actions: [{ op: "click", id: "e1" }, { op: "fill", id: "e2", value: marker(canary(10)) }, { value: marker(canary(11)), id: "e3", op: "fill" }, { op: "select", id: "e5", values: marker(canary(12)) }, { op: "press_key", key: marker("Enter") }, { op: "wait", seconds: 2 }] });
  assert.deepEqual(argsOf(1), { element: "Search box", ref: "e7", text: marker(canary(13)), submit: true });
  assert.deepEqual(argsOf(2), { fields: [{ name: "Password", type: "password", ref: "e9", value: marker(canary(14)) }] });
  scripts.forEach((code, i) => assert.deepEqual(argsOf(3 + i), { code: scriptMarker(code) }, `script ${i + 1} replaced whole`));
  assert.deepEqual(argsOf(3 + scripts.length), { line: "keep this line", op: "append" }, "a call that types nothing is as given");
  assert.deepEqual(argsOf(4 + scripts.length), { code: "await page.click('#submit'); await page.goto('https://example.test/')" }, "a script that types nothing is as given");
});

test("arguments a stream cut off are their marker, never the fragment: a partial browser_type and a fill with no closing quote leave no canary on any span", async () => {
  const canary = `synthetic-${"partial"}-canary`;
  const partials = [["browser_type", `{"text":"${canary}`], ["run", `{"actions":[{"op":"fill","id":"e2","value":"${canary}`], ["run", `{"code":"await page.fill('#p', '${canary}`]];
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing({ ...ON, ...CAPTURE }, { exporter });
  const trace = tracing.open({ startedAt: Date.now(), redact: (text) => text });
  trace.known({ runId: "run-1", harness: "pi" });
  partials.forEach(([name, args], n) => {
    trace.event({ type: "tool_start", callId: `cut-${n}`, name, args });
    trace.event({ type: "tool_end", callId: `cut-${n}`, isError: false, result: "done" });
  });
  trace.event({ type: "turn_end", status: "completed" });
  await trace.end();
  const spans = exporter.getFinishedSpans();
  assert.ok(!spans.flatMap((span) => Object.values(span.attributes).map(String)).some((value) => value.includes(canary)), "no span holds the canary");
  partials.forEach(([, args], n) => assert.equal(spans.find((span) => span.attributes["gen_ai.tool.call.id"] === `cut-${n}`).attributes["gen_ai.tool.call.arguments"], `[unparsed arguments, ${args.length} chars]`));
});

test("the typing test is linear: a 100k-character run of backslashes, an unterminated quote and an unterminated escape each finish fast, masked or kept as the rule says", async () => {
  const { capturedArguments, typesIntoAPage } = await import("../dist/otel/content.js");
  const backslashes = "\\".repeat(100_000);
  const inputs = [backslashes, `op: 'fill', value: '${backslashes}`, `page.fill('#p', '${backslashes}`, `action: "${backslashes}`, `"${"a".repeat(100_000)}`];
  const started = performance.now();
  for (const text of inputs) {
    typesIntoAPage(text);
    capturedArguments(JSON.stringify({ code: text }), "run");
  }
  const took = performance.now() - started;
  assert.ok(took < 500, `took ${took} ms`);
  assert.equal(typesIntoAPage(inputs[1]), true);
  assert.equal(typesIntoAPage(inputs[2]), true);
  assert.equal(typesIntoAPage(backslashes), false);
});

test("with content capture off, no tool call's arguments are read: the masker's redaction never sees them and no span carries them", async () => {
  const canary = `synthetic-${"off"}-canary`;
  const seen = [];
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing(ON, { exporter });
  assert.equal(tracing.content, false);
  const trace = tracing.open({ startedAt: Date.now(), redact: (text) => (seen.push(text), text) });
  trace.known({ runId: "run-1", harness: "pi" });
  trace.event({ type: "tool_start", callId: "c1", name: "run", args: JSON.stringify({ code: `await page.fill('#p', '${canary}')` }) });
  trace.event({ type: "tool_end", callId: "c1", isError: false, result: "done" });
  trace.event({ type: "turn_end", status: "completed" });
  await trace.end();
  assert.ok(!seen.some((text) => text.includes(canary) || text.includes("[script with typed text")), "nothing read the arguments");
  assert.ok(!exporter.getFinishedSpans().some((span) => span.attributes["gen_ai.tool.call.arguments"] !== undefined));
});

test("maskTypedText: an action named by op, action, kind, command or type in any case, key order or depth, a tool named for typing past its server prefix, and a string that types into a page; nothing else changes", async () => {
  const { maskTypedText, typedTextMarker, typingScriptMarker } = await import("../dist/otel/content.js");
  const secret = `synthetic-${"secret"}-42`;
  const m = typedTextMarker(secret);
  assert.deepEqual(maskTypedText("anything", { steps: [{ nested: { input: secret, kind: "FILL" } }] }), { steps: [{ nested: { input: m, kind: "FILL" } }] });
  assert.deepEqual(maskTypedText("x", { command: "send_keys", keys: ["s", "e", "c"] }), { command: "send_keys", keys: typedTextMarker("sec") });
  assert.deepEqual(maskTypedText("x", { op: "select_option", options: [secret], option: secret }), { op: "select_option", options: m, option: m });
  assert.deepEqual(maskTypedText("mcp__playwright__browser_fill_form", { fields: [{ name: "a", value: secret }] }), { fields: [{ name: "a", value: m }] });
  assert.deepEqual(maskTypedText("mcp__browser__select_option", { ref: "e1", values: [secret] }), { ref: "e1", values: m });
  assert.deepEqual(maskTypedText("click", { op: "click", value: "kept", text: "kept" }), { op: "click", value: "kept", text: "kept" });
  assert.deepEqual(maskTypedText("search", { query: secret }), { query: secret }, "a tool that types nothing keeps its arguments");
  const literal = `{ "op": "type_text", "x": "${secret}" }`;
  assert.deepEqual(maskTypedText("run", { code: literal }), { code: typingScriptMarker(literal) }, "a quoted typing action anywhere in a string");
  assert.equal(maskTypedText("run", "shop: 'fill', value: 'kept'"), typingScriptMarker("shop: 'fill', value: 'kept'"), "a quoted typing op is enough, whatever key it follows");
});

test("code that sets a value or types without a plain typing call is replaced whole, on any tool: evaluate (both forms), $eval, a .value or ['value'] assignment, spaced and bound calls, keyboard.down; a comparison or a non-typing call is kept", async () => {
  const canary = (n) => `synthetic-${"round"}-${n}`;
  const scriptMarker = (text) => `[script with typed text, ${text.length} chars]`;
  const scripts = [
    `await page.evaluate(() => { document.querySelector('#p').value = '${canary(1)}' })`,
    `await page.locator('#p').evaluate((e, v) => e.value = v, '${canary(2)}')`,
    `await page.$eval('#p', (e) => { e.value = '${canary(3)}' })`,
    `const el = document.getElementById('p'); el.value='${canary(4)}'`,
    `el['value'] = "${canary(5)}"`,
    `await page.fill ('#p', '${canary(6)}')`,
    `const f = page.fill.bind(page); await f('#p', '${canary(7)}')`,
    `for (const c of '${canary(8)}') await page.keyboard.down(c)`,
  ];
  const kept = ["if (el.value === 'x') done()", "await page.click('#go')"];
  const exporter = new InMemorySpanExporter();
  const tracing = await genAiTracing({ ...ON, ...CAPTURE }, { exporter });
  const trace = tracing.open({ startedAt: Date.now(), redact: (text) => text });
  trace.known({ runId: "run-1", harness: "pi" });
  const calls = [...scripts.map((code) => ["run", { code }]), ["write", { path: "login.js", content: scripts[0] }], ...kept.map((code) => ["run", { code }]), ["run", { actions: [{ Op: "FILL", id: "e1", VALUE: canary(9) }, { ACTION: "type", Text: canary(10) }] }]];
  calls.forEach(([name, args], n) => {
    trace.event({ type: "tool_start", callId: `call-${n}`, name, args: JSON.stringify(args) });
    trace.event({ type: "tool_end", callId: `call-${n}`, isError: false, result: "done" });
  });
  trace.event({ type: "turn_end", status: "completed" });
  await trace.end();
  const spans = exporter.getFinishedSpans();
  const values = spans.flatMap((span) => Object.values(span.attributes).map(String)).join("\n");
  for (let n = 1; n <= 10; n++) assert.ok(!values.includes(canary(n)), `canary ${n} is on no span`);
  const argsOf = (n) => JSON.parse(spans.find((span) => span.attributes["gen_ai.tool.call.id"] === `call-${n}`).attributes["gen_ai.tool.call.arguments"]);
  scripts.forEach((code, i) => assert.deepEqual(argsOf(i), { code: scriptMarker(code) }, `script ${i + 1} replaced whole`));
  assert.deepEqual(argsOf(scripts.length), { path: "login.js", content: scriptMarker(scripts[0]) }, "a file a non-browser tool writes is masked too");
  kept.forEach((code, i) => assert.deepEqual(argsOf(scripts.length + 1 + i), { code }, `kept: ${code}`));
  assert.deepEqual(argsOf(scripts.length + 1 + kept.length), { actions: [{ Op: "FILL", id: "e1", VALUE: `[typed text, ${canary(9).length} chars]` }, { ACTION: "type", Text: `[typed text, ${canary(10).length} chars]` }] }, "keys in any case");
});

test("the typing test is linear by construction: every quantifier in SCRIPT_TYPING is bounded ({0,N}, ?), none is nested, and hostile inputs return the rule's answer", async () => {
  const { SCRIPT_TYPING, typesIntoAPage } = await import("../dist/otel/content.js");
  const source = SCRIPT_TYPING.source.replaceAll(/\\./g, "x");
  assert.ok(!/[*+]/.test(source), `no unbounded * or +: ${SCRIPT_TYPING.source}`);
  assert.ok(!/\{\d+,\}/.test(source), "no open-ended {n,}");
  assert.ok(!/\)[?{]/.test(source.replaceAll("(?:", "(").replaceAll(/\(\?[!=]/g, "(")), "no quantified group, so nothing nests");
  const hostile = [["\\".repeat(100_000), false], [".".repeat(100_000), false], [`.${" ".repeat(100_000)}fill(`, false], [`${". ".repeat(50_000)}value =`, true], [`page.fill('${"\\".repeat(100_000)}`, true], [`[${" ".repeat(100_000)}'value'] =`, false]];
  for (const [text, typing] of hostile) assert.equal(typesIntoAPage(text), typing, text.slice(0, 40));
});

test("a long text on a span counts its end without whitespace", async () => {
  const { capturedValue, claimContent, CONTENT_MAX, CUT_MARK, held } = await import("../dist/otel/content.js");
  const { redactSecrets } = await import("../dist/redact/secrets.js");
  const key = ["held", "0123456789abcdef", "ghijklmnop"].join("-");
  const redact = (piece) => redactSecrets(piece, [key], Number.POSITIVE_INFINITY);
  const kept = (text) => capturedValue(held(text), redact);
  for (const lead of [0, 1000, 16_000]) for (const blank of [" ", "\u200b"]) for (const blanks of [50_000, 70_000]) {
    const text = "y ".repeat(lead / 2) + key.slice(0, 16) + blank.repeat(blanks) + key.slice(16) + " end".repeat(20_000);
    assert.ok(!kept(text).includes(key.slice(0, 8)), `${lead}, ${blanks}`);
    // A claim's messages too, given whole or as a run's own process posts them: held already, at a surrogate pair a unit shorter.
    const pair = `${text.slice(0, 65_535)}\u{1f600}${text.slice(65_535)}`;
    assert.equal(held(pair).length, 65_535);
    for (const given of [text, held(text), held(pair)]) {
      const claim = claimContent(redact);
      claim.instructions([given]);
      claim.input(given);
      claim.text(given);
      const said = Object.values(claim.attributes());
      assert.equal(said.length, 3);
      assert.ok(said.every((one) => !one.includes(key.slice(0, 8))), `${lead}, ${blanks}, ${given.length}`);
    }
  }
  // An indented long text is kept as far as before.
  const lines = `${" ".repeat(32)}the run read a file and went on\n`.repeat(4000);
  assert.equal(kept(lines), lines.slice(0, CONTENT_MAX - Buffer.byteLength(CUT_MARK)) + CUT_MARK);
});
