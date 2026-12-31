// A run's GenAI trace on every loop beside the adapter loop (otel-genai.test.mjs has that one): the workflow loop, the SDK
// loop and the native loop each give the claim one invoke_agent span in the run's trace (traceIdOf), with the same
// attributes the adapter loop's has, over a chat span per model request it sees (its usage on it) and an execute_tool span
// per call. Every span names the run's caller (agentrun.caller) as its launch holds it, and none of a run with no caller
// does. Each through the real loop over a real store, its spans in the SDK's in-memory exporter; no OTLP endpoint is ever
// reached (the endpoint below only turns tracing on). No span holds content: no prompt, answer, argument or result.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { deserialize, serialize } from "node:v8";
import { anthropicPolicy } from "@parcha/agentrun-harness-claude";
import { CONTENT_FILTERED } from "@parcha/agentrun-kernel";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { scriptedOrigin } from "./conformance-pi-adapter.mjs";
import { nativeFixture } from "./native-fixtures/setup.mjs";
import { storeOn } from "./store-helpers.mjs";
import { until } from "./runner-support.mjs";
import { answerFlow, client, flowAgent, follow, SELF_HOST_FACTS, serve, whenFree, withEnv } from "./support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createWorkflowLoop } = await import("../dist/runner/workflow-loop.js");
const { workflowSpecOf } = await import("../dist/runner/workflow-spec.js");
const { createSdkLoop } = await import("../dist/runner/sdk-loop.js");
const { createNativeLoop } = await import("../dist/runner/native-loop.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { openSqliteStore } = await import("../dist/store/index.js");
const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
const { flushTraces, genAiTracing, postedTracing, traceIdOf, tracePosts } = await import("../dist/otel/tracer.js");
const { agentOfRun } = await import("../dist/otel/genai.js");
const { FAUX_PARALLEL_ENV } = await import("../dist/decisions.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { errorOfRow } = await import("../dist/run-failure.js");

const ON = { OTEL_EXPORTER_OTLP_ENDPOINT: "http://otlp.invalid:4318" };
const TIMING = { leaseMs: 60_000, renewEveryMs: 1_000, stopMarginMs: 1_000, pollMs: 20, commandPollMs: 30 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A tracing into memory: its exporter, and the tracing a loop takes. */
function memoryTracing() {
  const exporter = new InMemorySpanExporter();
  return { exporter, tracing: genAiTracing(ON, { exporter, log: () => {} }) };
}

/** The exporter's spans once the claim's invoke_agent span has ended (the claim's trace ends with the claim). */
async function claimSpans(exporter, what, ms = 20_000) {
  const from = Date.now();
  for (;;) {
    const spans = exporter.getFinishedSpans();
    if (spans.some((span) => span.attributes["gen_ai.operation.name"] === "invoke_agent")) return spans;
    if (Date.now() - from > ms) assert.fail(`${what}: no invoke_agent span ended; spans: ${spans.map((span) => span.name)}`);
    await sleep(20);
  }
}

const byOperation = (spans, operation) => spans.filter((span) => span.attributes["gen_ai.operation.name"] === operation);
const parentOf = (span) => span.parentSpanContext?.spanId;

/** The trace's shape every loop gives: one trace, the run's; one invoke_agent span, the root, naming the agent and the
 *  harness; every other span its child, in the run's conversation; `caller` on every span (agentrun.caller), and on
 *  none when it is undefined; usage on chat spans alone; no string in `content` on any span. */
function assertOneRunTrace(spans, { runId, agent, harness, caller, content }) {
  assert.deepEqual([...new Set(spans.map((span) => span.spanContext().traceId))], [traceIdOf(runId)], "one trace, the run's");
  const [root, ...others] = byOperation(spans, "invoke_agent");
  assert.equal(others.length, 0, "one invoke_agent span: the claim's");
  assert.equal(root.name, `invoke_agent ${agent.name}`);
  assert.equal(parentOf(root), undefined, "the root");
  for (const [key, value] of Object.entries({ "gen_ai.agent.id": agent.id, "gen_ai.agent.name": agent.name, "agentrun.harness": harness, "gen_ai.conversation.id": runId, "agentrun.run.id": runId, "session.id": runId })) {
    assert.equal(root.attributes[key], value, `invoke_agent's ${key}`);
  }
  for (const span of spans.filter((one) => one !== root)) {
    assert.equal(parentOf(span), root.spanContext().spanId, `${span.name} is the run's span's child`);
    assert.equal(span.attributes["gen_ai.conversation.id"], runId, `${span.name} is in the run's conversation`);
    assert.equal(span.attributes["agentrun.harness"], harness, `${span.name} names the harness`);
  }
  for (const span of spans) {
    if (caller === undefined) assert.equal(Object.hasOwn(span.attributes, "agentrun.caller"), false, `${span.name} names no caller`);
    else assert.equal(span.attributes["agentrun.caller"], caller, `${span.name} names the run's caller`);
  }
  for (const span of spans.filter((one) => one.attributes["gen_ai.operation.name"] !== "chat")) {
    assert.deepEqual(Object.keys(span.attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], `${span.name} carries no usage`);
  }
  const values = JSON.stringify(spans.map((span) => [span.name, span.attributes]));
  for (const words of content) assert.ok(!values.includes(words), `no span holds ${JSON.stringify(words)}`);
}

// ---- The workflow loop --------------------------------------------------------------------------------------------------

const FAUX_PARALLEL = new URL("./fixtures/faux-parallel-search.mjs", import.meta.url).pathname;
const PRICED = Object.freeze({ id: "faux-priced", api: "anthropic-messages", price: { input: 0, output: 100, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 16_384 });
const LOOK_WORDS = "Look the thing up, then answer.";
const SAY_WORDS = "Say the word ok.";
const OBJECTIVE = "the-search-objective";
/** A model node that searches (its tool, web_search), then submits; then an `llm` call node. */
const lookThenSay = {
  v: 2, name: "look-then-say",
  schemas: {
    In: { type: "object", additionalProperties: true },
    Answer: { type: "object", required: ["answer"], properties: { answer: { type: "number" } } },
    Llm: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
  },
  input: { schemaId: "In" },
  output: { schemaId: "Answer", path: "answer" },
  root: {
    node: "chain",
    steps: [
      { node: "agent", label: "look", instructions: LOOK_WORDS, tools: ["web_search"], out: "Answer", as: "answer" },
      { node: "call", label: "say", via: "tool", tool: "llm", args: { prompt: SAY_WORDS }, out: "Llm", as: "said", deadline_s: 60 },
    ],
  },
};
// The model node's two requests (a search, then its answer); the call node's request, which offers no tool, is answered
// in words.
const SCRIPT = [{ call: "web_search", args: { objective: OBJECTIVE, n: 3 } }, { call: "submit", args: { answer: 42 } }];

/** One workflow run of lookThenSay through the real loop and spec, its trace from `tracingOf(server)` into `exporter`;
 *  `caller`: who its launch says it was started for (none: a run with no caller). */
async function workflowRun(t, tracingOf, exporter, caller) {
  const { store: server, file } = await storeOn(t);
  const { store } = await storeOn(t, { file, role: "runner" });
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: lookThenSay } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "t", place: { mode: "runner" }, max_cost_usd: 100, plane: { web_search: "parallel" }, ...(caller ? { caller } : {}) } });
  const requests = [];
  const providerOf = () => ({
    modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"m"}`,
    policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: (_model, usage) => (usage.output ?? 0) * 100 / 1e6, capModel: PRICED, fetch: scriptedOrigin(SCRIPT, requests),
  });
  const env = { [FAUX_ENV]: "1", [FAUX_PARALLEL_ENV]: FAUX_PARALLEL, PARALLEL_API_KEY: `not-a-secret-${"p"}` };
  const runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf, env }), { tracing: tracingOf(server) }), name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const spans = await claimSpans(exporter, "the workflow run");
  const row = await server.runs.get("run-1");
  assert.equal(row.state, "ended", JSON.stringify({ state: row.state, summary: row.summary }));
  assertOneRunTrace(spans, { runId: "run-1", agent: { id: "agent-1", name: "Flow" }, harness: "workflow", caller, content: [LOOK_WORDS, SAY_WORDS, OBJECTIVE, "(not offered"] });
  const chats = byOperation(spans, "chat");
  assert.equal(chats.length, requests.length, `a chat span per model request: ${requests.length} sent, ${chats.length} spans`);
  assert.equal(chats.length, 3, "the model node's two requests and the call node's one");
  for (const chat of chats) {
    assert.equal(chat.name, "chat faux-priced");
    assert.equal(chat.attributes["gen_ai.request.model"], "faux-priced");
    assert.equal(chat.attributes["server.address"], "faux.invalid", "its tier's route's host");
    assert.equal(chat.attributes["gen_ai.usage.input_tokens"], 100);
    assert.equal(chat.attributes["gen_ai.usage.output_tokens"], 10);
    assert.equal(chat.attributes["gen_ai.response.model"], undefined, "no usage names the model that answered");
    assert.equal(chat.status.code, 0, `${chat.name} answered`);
  }
  const tools = byOperation(spans, "execute_tool").map((span) => [span.name, span.attributes["gen_ai.tool.name"], span.status.code]).sort();
  assert.deepEqual(tools, [["execute_tool llm", "llm", 0], ["execute_tool web_search", "web_search", 0]], "the node's search and the call node, each once");
}

/** A backend's person on server token `host` (run-caller.ts tokenCaller). */
const CALLER = "token:host/user:person-1";
/** The person a backend names in a start's AgentRun-Caller header (run-caller.ts CALLER_NAME). */
const PERSON = "user:person-1";

/** The caller a run's launch holds, started by the test's server token for PERSON: `token:<its id>/user:person-1`. */
async function launchCaller(store, runId) {
  const caller = (await store.runs.launch(runId)).body.caller;
  assert.match(caller ?? "", /^token:[^/]+\/user:person-1$/, `the launch's caller: ${caller}`);
  return caller;
}

test("workflow: a run's claim is one invoke_agent span over a chat span per model request (its model node's and its llm call's, each with its usage) and an execute_tool span per call (the node's search, the call node), each naming the run's caller", { timeout: 60_000 }, async (t) => {
  const { exporter, tracing } = memoryTracing();
  await workflowRun(t, () => tracing, exporter, CALLER);
});

test("workflow: a run with no caller has the same tree, its spans naming none", { timeout: 60_000 }, async (t) => {
  const { exporter, tracing } = memoryTracing();
  await workflowRun(t, () => tracing, exporter);
});

test("workflow in a run's own process: its trace, posted to its runner across the channel (V8-serialized) and made there, is the same tree, its caller the one the runner read from the launch", { timeout: 60_000 }, async (t) => {
  const { exporter, tracing } = memoryTracing();
  const tracer = await tracing;
  await workflowRun(t, (server) => {
    let posts;
    // The runner's reads, as run-child-host.ts makes them: the agent from the store, the caller from the run's launch.
    const made = Promise.all([agentOfRun(server.agents, "agent-1"), server.runs.launch("run-1")]).then(([agent, launch]) => (posts = tracePosts(tracer, "run-1", (text) => text, agent, launch.body.caller)));
    // The run's process posts each call of its trace in order; the runner reads each as a frame would carry it.
    return made.then(() => postedTracing((method, args) => posts.post(method, deserialize(serialize(args)))));
  }, exporter, CALLER);
});

test("workflow through the runner's dispatch: a workflow agent's run on a server with tracing on reaches the collector, its harness `workflow`", { timeout: 90_000 }, async (t) => {
  const spans = [];
  const collector = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      try {
        for (const rs of JSON.parse(Buffer.concat(chunks).toString("utf8")).resourceSpans ?? []) for (const ss of rs.scopeSpans ?? []) spans.push(...(ss.spans ?? []));
      } catch {
        // Not JSON: no span of this test.
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => collector.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    collector.closeAllConnections();
    collector.close();
  });
  withEnv(t, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${collector.address().port}/v1/traces` }, ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_TRACES_HEADERS", "OTEL_SDK_DISABLED"]);
  const server = await serve(t);
  assert.equal((await whenFree(() => server.api("POST", "/agents", flowAgent("flow-traced", answerFlow())))).status, 201);
  const run = await whenFree(() => server.api("POST", "/agents/flow-traced/runs", { input: { question: "What is six times seven?" } }));
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { last } = await follow(server.api, run.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  assert.equal(last.status, "completed");
  await until(async () => (await server.store.runs.get(run.body.run_id)).runner === null, "the run's claim was released", 20_000);
  await flushTraces();
  const attributesOf = (span) => Object.fromEntries((span.attributes ?? []).map(({ key, value }) => [key, value.stringValue ?? value.intValue ?? value.boolValue ?? value.doubleValue]));
  const root = await until(() => spans.find((span) => attributesOf(span)["gen_ai.operation.name"] === "invoke_agent" && attributesOf(span)["agentrun.run.id"] === run.body.run_id), "the collector took the run's invoke_agent span", 20_000);
  assert.equal(attributesOf(root)["agentrun.harness"], "workflow");
  assert.equal(attributesOf(root)["gen_ai.agent.id"], "flow-traced");
  const ofRun = spans.filter((span) => attributesOf(span)["agentrun.run.id"] === run.body.run_id);
  assert.ok(ofRun.some((span) => attributesOf(span)["gen_ai.operation.name"] === "chat"), `its model node's request is a chat span: ${ofRun.map((span) => span.name)}`);
  assert.ok(!JSON.stringify(ofRun).includes("six times seven"), "its input is on no span");
});

// ---- The SDK loop -------------------------------------------------------------------------------------------------------

const SDK_INSTRUCTIONS = "Report release readiness using the existing backend status tool.";
const SDK_INPUT = "Check the release, please.";
const SDK_ANSWER = '{"ready":true}';
/** A value the runner holds (its redactor's), in the name of a tool the backend reports: cut on every span. */
const HELD = "not-a-secret-held-canary-4417";
const status = {
  name: "mcp:backend/status", description: "Return whether the release is ready.",
  input_schema: { type: "object" },
  output_schema: { type: "object", properties: { ready: { type: "boolean" } }, required: ["ready"] },
  permission: "allow", price_usd: 0,
};
/** The compile ask's route: a scripted origin answering every ask with a note, its usage 20 in and 10 out. */
function askRoute(asks) {
  return {
    provider: { api: "anthropic-messages", origin: "https://scripted-ask.invalid", credential: () => "scripted-provider-credential" },
    model: "scripted-ask",
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    outputCeiling: 64_000,
    price: (_model, usage) => (usage.input * 3 + usage.output * 15) / 1e6,
    fetch: async () => {
      asks.push(1);
      const events = [
        { type: "message_start", message: { id: "ask", type: "message", role: "assistant", model: "scripted-ask", content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "No notes." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } },
        { type: "message_stop" },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    },
  };
}

for (const [kind, tool, shown, learns] of [
  ["reads", "web_search", "web_search", true],
  // A run that used any other tool is not learned from, so no ask follows it.
  ["holds a value in its tool's name", `release_status_${HELD}`, "release_status_[redacted]", false],
]) test(`sdk: a backend run's claim is one invoke_agent span over an execute_tool span per call its backend reported, a chat span with the usage it reported, and a chat span per end-of-run ask, each naming the caller its backend's start named (its tool ${kind})`, { timeout: 60_000 }, async (t) => {
  const runtime = "claude-agent-sdk", server = await serve(t, { runner: false }), agentId = "sdk-traced";
  assert.equal((await server.api("POST", "/agents", { definition: { id: agentId, name: "Backend", instructions: SDK_INSTRUCTIONS, sdk: { runtime }, learning: { compile_after: 1 }, tools: [], output_schema: status.output_schema } })).status, 201);
  const started = await server.api("POST", `/agents/${agentId}/sdk-runs`, { runtime, input: SDK_INPUT, instructions: SDK_INSTRUCTIONS, model: "backend-model", workflow_tools: [status] }, { "Idempotency-Key": "traced", "AgentRun-Caller": PERSON });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  const runId = started.body.run_id, sdk = client(server.baseUrl, started.body.token);
  const batch = { sequence: 1, events: [
    { type: "tool", id: "tool-1", name: tool, status: "started", input: { release: "the-tool-argument" } },
    { type: "tool", id: "tool-1", name: tool, status: "completed", output: { status: "the-tool-result" } },
  ] };
  assert.equal((await sdk("POST", `/sdk-runs/${runId}/events`, batch)).status, 200);
  assert.equal((await sdk("POST", `/sdk-runs/${runId}/complete`, { status: "completed", answer: SDK_ANSWER, model: "backend-answered-model", usage: { cost_usd: 0.25, input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 } })).status, 200);
  const claim = await server.store.claim(runId, "sdk-traced", { leaseMs: 60_000 });
  assert.ok(claim);
  const launch = (await server.store.runs.launch(runId)).body;
  const asks = [];
  const { exporter, tracing } = memoryTracing();
  const loop = createSdkLoop(launch, { store: server.store, data: server.data, env: {}, sealKey: Buffer.alloc(32, 7), tracing }, async () => askRoute(asks))({
    redact: heldRedactor(secretRedactor([HELD])), journal: () => server.store.journal(claim), flush: () => server.store.flush(), signal: new AbortController().signal,
  });
  assert.equal((await loop.start(claim)).state, "ended");
  const spans = await claimSpans(exporter, "the SDK run");
  assert.ok(!JSON.stringify(spans.map((span) => [span.name, span.attributes])).includes(HELD), "a held value in a reported name is cut");
  assertOneRunTrace(spans, { runId, agent: { id: agentId, name: "Backend" }, harness: runtime, caller: await launchCaller(server.store, runId), content: [SDK_INSTRUCTIONS, SDK_INPUT, SDK_ANSWER, "the-tool-argument", "the-tool-result", ...(learns ? ["No notes."] : [])] });
  const tools = byOperation(spans, "execute_tool");
  assert.deepEqual(tools.map((span) => [span.name, span.attributes["gen_ai.tool.call.id"], span.status.code]), [[`execute_tool ${shown}`, "tool-1", 0]]);
  const [job, ...asked] = byOperation(spans, "chat");
  assert.equal(job.name, "chat backend-model", "the backend's job, by the model its start asked for");
  assert.equal(job.attributes["gen_ai.request.model"], "backend-model");
  assert.equal(job.attributes["gen_ai.response.model"], "backend-answered-model", "and the model its completion says answered");
  assert.equal(job.attributes["gen_ai.usage.input_tokens"], 20);
  assert.equal(job.attributes["gen_ai.usage.output_tokens"], 5);
  assert.equal(asks.length >= 1, learns, "whether the run compiled at its end");
  assert.equal(asked.length, asks.length, "a chat span per end-of-run ask");
  for (const ask of asked) {
    assert.equal(ask.name, "chat scripted-ask");
    assert.equal(ask.attributes["gen_ai.usage.input_tokens"], 20);
    assert.equal(ask.attributes["gen_ai.usage.output_tokens"], 10);
  }
});

test("sdk: a backend job that failed or was cancelled ends its chat span in error (error_after, stopped), with no counts, as any request that did not answer", { timeout: 60_000 }, async (t) => {
  const runtime = "claude-agent-sdk", server = await serve(t, { runner: false });
  for (const [status, why] of [["failed", "error_after"], ["cancelled", "stopped"]]) {
    const agentId = `sdk-${status}`;
    assert.equal((await server.api("POST", "/agents", { definition: { id: agentId, name: "Backend", instructions: SDK_INSTRUCTIONS, sdk: { runtime }, learning: false, tools: [] } })).status, 201);
    const started = await server.api("POST", `/agents/${agentId}/sdk-runs`, { runtime, input: SDK_INPUT, instructions: SDK_INSTRUCTIONS, model: "backend-model" }, { "Idempotency-Key": status });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const runId = started.body.run_id, sdk = client(server.baseUrl, started.body.token);
    const completed = await sdk("POST", `/sdk-runs/${runId}/complete`, { status, answer: "", error: `the backend's job ${status}`, usage: { cost_usd: 0.25, input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 } });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    const claim = await server.store.claim(runId, `sdk-${status}`, { leaseMs: 60_000 });
    assert.ok(claim);
    const launch = (await server.store.runs.launch(runId)).body;
    const { exporter, tracing } = memoryTracing();
    const loop = createSdkLoop(launch, { store: server.store, data: server.data, env: {}, sealKey: Buffer.alloc(32, 7), tracing }, async () => assert.fail("no ask"))({
      redact: heldRedactor(secretRedactor([HELD])), journal: () => server.store.journal(claim), flush: () => server.store.flush(), signal: new AbortController().signal,
    });
    await loop.start(claim);
    const spans = await claimSpans(exporter, `the ${status} SDK run`);
    const [job, ...more] = byOperation(spans, "chat");
    assert.equal(more.length, 0, `${status}: one chat span, the job's`);
    assert.equal(job.status.code, 2, `${status}: the job's chat span is in error`);
    assert.equal(job.attributes["error.type"], why, status);
    assert.deepEqual(Object.keys(job.attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], `${status}: no counts on a job that did not answer`);
  }
});

test("sdk: a backend job the provider's content filter stopped ends the run's span moderated, as its run read serves it; any other failure keeps sdk_failed, its run read run_failed", { timeout: 60_000 }, async (t) => {
  const runtime = "claude-agent-sdk", server = await serve(t, { runner: false });
  for (const [name, error, span, served] of [["filtered", CONTENT_FILTERED, "moderated", "moderated"], ["named", `${runtime}: ${CONTENT_FILTERED}`, "moderated", "moderated"], ["other", "the backend's job failed", "sdk_failed", "run_failed"]]) {
    const agentId = `sdk-moderated-${name}`;
    assert.equal((await server.api("POST", "/agents", { definition: { id: agentId, name: "Backend", instructions: SDK_INSTRUCTIONS, sdk: { runtime }, learning: false, tools: [] } })).status, 201);
    const started = await server.api("POST", `/agents/${agentId}/sdk-runs`, { runtime, input: SDK_INPUT, instructions: SDK_INSTRUCTIONS, model: "backend-model" }, { "Idempotency-Key": agentId });
    assert.equal(started.status, 201, JSON.stringify(started.body));
    const runId = started.body.run_id, sdk = client(server.baseUrl, started.body.token);
    assert.equal((await sdk("POST", `/sdk-runs/${runId}/complete`, { status: "failed", answer: "", error, usage: { cost_usd: 0.25, input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 } })).status, 200);
    const claim = await server.store.claim(runId, agentId, { leaseMs: 60_000 });
    assert.ok(claim);
    const launch = (await server.store.runs.launch(runId)).body;
    const { exporter, tracing } = memoryTracing();
    const loop = createSdkLoop(launch, { store: server.store, data: server.data, env: {}, sealKey: Buffer.alloc(32, 7), tracing }, async () => assert.fail("no ask"))({
      redact: heldRedactor(secretRedactor([HELD])), journal: () => server.store.journal(claim), flush: () => server.store.flush(), signal: new AbortController().signal,
    });
    assert.equal((await loop.start(claim)).state, "failed", name);
    const [run] = byOperation(await claimSpans(exporter, `the ${name} SDK run`), "invoke_agent");
    assert.deepEqual([run.status.code, run.attributes["error.type"]], [2, span], name);
    assert.equal((await server.api("GET", `/runs/${runId}`)).body.error?.code, served, name);
  }
});

// ---- The native loop ----------------------------------------------------------------------------------------------------

const SESSION = "22222222-2222-4222-8222-222222222222";
const NATIVE_TASK = "Report the source work, please.";
/** A secret the runner's environment holds (by its variable's name), in the name of a tool the CLI reports. */
const NATIVE_HELD = "not-a-secret-native-canary-5521";
/** Claude Code's stream for one turn: a tool call (`fixture`), its result, the answer, the turn's usage. */
const claudeTurn = [
  { type: "system", subtype: "init", session_id: SESSION, model: "native-claude" },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "tool-9", name: `fixture_${NATIVE_HELD}`, input: { secret: "the-native-argument" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-9", content: "the-native-result" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "the-native-answer" }] } },
  { type: "result", subtype: "success", session_id: SESSION, result: "the-native-answer", usage: { input_tokens: 7, output_tokens: 4 }, total_cost_usd: 0.25 },
];

test("native: a native job's claim is one invoke_agent span over a chat span per turn (its CLI's requests are its own: the turn's usage) and an execute_tool span per call its CLI reported, each naming the run's caller", { timeout: 60_000 }, async (t) => {
  const f = await nativeFixture(t);
  withEnv(t, { ...Object.fromEntries(["PATH", "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "NATIVE_TEST_LOG"].map((key) => [key, f.env[key]])), NATIVE_TEST_EVENTS: JSON.stringify(claudeTurn), TRACE_CANARY_TOKEN: NATIVE_HELD });
  const { api, data } = await serve(t, { runner: false });
  const connected = await api("POST", "/native/connect", { project: f.project, runtime: "claude-code" });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const agent = connected.body.agent.agent_id;
  assert.equal((await api("PUT", `/agents/${agent}/definition`, { definition: { instructions: "", learning: false } })).status, 200);
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const agentName = (await store.agents.get(agent)).name;
  const { exporter, tracing } = memoryTracing();
  const dispatch = createDispatchLoop({ launchOf: (run) => store.runs.launch(run), resolve: (_name, launch) => createNativeLoop(launch, { store, data, sealKey: Buffer.alloc(32), serverFacts: SELF_HOST_FACTS, tracing }) });
  const runner = startRunner({ store, name: "native-traced", ...TIMING, createLoop: dispatch });
  t.after(async () => {
    await runner.close();
    await store.close();
  });
  const start = await api("POST", `/agents/${agent}/runs`, { input: { content: NATIVE_TASK } }, { "AgentRun-Caller": PERSON });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  const runId = start.body.run_id;
  await follow(api, runId, ["completed"]);
  const spans = await claimSpans(exporter, "the native run");
  assertOneRunTrace(spans, { runId, agent: { id: agent, name: agentName }, harness: "claude-code", caller: await launchCaller(store, runId), content: [NATIVE_TASK, "the-native-argument", "the-native-result", "the-native-answer", NATIVE_HELD] });
  const [turn, ...more] = byOperation(spans, "chat");
  assert.equal(more.length, 0, "one turn, one chat span");
  // Named by the model the job asks its CLI for (its target's), as a request's span is by the model asked; none: the
  // CLI's own default, unnamed.
  const asked = (await store.runs.launch(runId)).body.native?.model;
  assert.equal(turn.name, asked ? `chat ${asked}` : "chat");
  assert.equal(turn.attributes["gen_ai.response.model"], "native-claude", "the model its CLI says answered");
  assert.equal(turn.attributes["gen_ai.usage.input_tokens"], 7);
  assert.equal(turn.attributes["gen_ai.usage.output_tokens"], 4);
  assert.deepEqual(byOperation(spans, "execute_tool").map((span) => [span.name, span.attributes["gen_ai.tool.call.id"], span.status.code]), [["execute_tool fixture_[redacted]", "tool-9", 0]]);
});

test("native: a turn its CLI failed (an error result, its usage reported) ends its chat span in error, error_after, with no counts", { timeout: 60_000 }, async (t) => {
  const f = await nativeFixture(t);
  const failedTurn = [claudeTurn[0], { type: "result", subtype: "error_during_execution", is_error: true, session_id: SESSION, usage: { input_tokens: 7, output_tokens: 4 }, total_cost_usd: 0.25 }];
  withEnv(t, { ...Object.fromEntries(["PATH", "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "NATIVE_TEST_LOG"].map((key) => [key, f.env[key]])), NATIVE_TEST_EVENTS: JSON.stringify(failedTurn) });
  const { api, data } = await serve(t, { runner: false });
  const connected = await api("POST", "/native/connect", { project: f.project, runtime: "claude-code" });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const agent = connected.body.agent.agent_id;
  assert.equal((await api("PUT", `/agents/${agent}/definition`, { definition: { instructions: "", learning: false } })).status, 200);
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const { exporter, tracing } = memoryTracing();
  const dispatch = createDispatchLoop({ launchOf: (run) => store.runs.launch(run), resolve: (_name, launch) => createNativeLoop(launch, { store, data, sealKey: Buffer.alloc(32), serverFacts: SELF_HOST_FACTS, tracing }) });
  const runner = startRunner({ store, name: "native-failed", ...TIMING, createLoop: dispatch });
  t.after(async () => {
    await runner.close();
    await store.close();
  });
  const start = await api("POST", `/agents/${agent}/runs`, { input: { content: NATIVE_TASK } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await follow(api, start.body.run_id, ["failed"]);
  const spans = await claimSpans(exporter, "the failed native run");
  const [turn, ...more] = byOperation(spans, "chat");
  assert.equal(more.length, 0, "one turn, one chat span");
  assert.equal(turn.status.code, 2, "the failed turn's chat span is in error");
  assert.equal(turn.attributes["error.type"], "error_after");
  assert.deepEqual(Object.keys(turn.attributes).filter((key) => key.startsWith("gen_ai.usage.")), [], "no counts on a turn that did not answer");
});

test("a run's process that names the model that answered: its runner's span says it, cut as any name it posts is", async () => {
  const exporter = new InMemorySpanExporter();
  const tracer = await genAiTracing(ON, { exporter, log: () => {} });
  const posts = tracePosts(tracer, "run-1", secretRedactor([HELD]), { id: "agent-1", name: "Posted" });
  posts.post("open", [Date.now()]);
  posts.post("known", [{ runId: "run-1", harness: "claude-code" }]);
  posts.post("request", [0, undefined, undefined]);
  posts.post("ended", [0, { input: 7, output: 4, usd: null }, { end: "answered", usd: null }, `answered-${HELD}`]);
  posts.post("end", [undefined]);
  await until(() => byOperation(exporter.getFinishedSpans(), "invoke_agent").length === 1, "the trace ended");
  const [chat] = byOperation(exporter.getFinishedSpans(), "chat");
  assert.equal(chat.attributes["gen_ai.response.model"], "answered-[redacted]");
});

// ---- Off ----------------------------------------------------------------------------------------------------------------

test("off by default: a whole workflow run with no OTEL_* set loads no @opentelemetry module", () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("OTEL_")));
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, [new URL("./fixtures/otel-off-workflow.mjs", import.meta.url).pathname], { env: { ...env, AGENTRUN_TELEMETRY: "0" }, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, `the run: ${child.stdout}\n${child.stderr}`);
  const said = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.equal(said.state, "ended", `the run ended: ${said.summary}`);
  assert.deepEqual(said.loaded, [], "no @opentelemetry module was loaded");
  assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /\[otel\]/, "off, nothing says anything of tracing");
});

// ---- A content-filter stop on the native and workflow loops ------------------------------------------------------------

test("native: a turn its CLI failed ends the run's span native_failed and its run read run_failed: the loop ends in its own words, never the provider's, so there is no content-filter stop for its span to tell apart", { timeout: 60_000 }, async (t) => {
  const f = await nativeFixture(t);
  const failedTurn = [claudeTurn[0], { type: "result", subtype: "error_during_execution", is_error: true, session_id: SESSION, result: CONTENT_FILTERED, usage: { input_tokens: 7, output_tokens: 4 }, total_cost_usd: 0.25 }];
  withEnv(t, { ...Object.fromEntries(["PATH", "HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "NATIVE_TEST_LOG"].map((key) => [key, f.env[key]])), NATIVE_TEST_EVENTS: JSON.stringify(failedTurn) });
  const { api, data } = await serve(t, { runner: false });
  const connected = await api("POST", "/native/connect", { project: f.project, runtime: "claude-code" });
  assert.equal(connected.status, 200, JSON.stringify(connected.body));
  const agent = connected.body.agent.agent_id;
  assert.equal((await api("PUT", `/agents/${agent}/definition`, { definition: { instructions: "", learning: false } })).status, 200);
  const store = await openSqliteStore({ dataDir: data, role: "runner" });
  const { exporter, tracing } = memoryTracing();
  const dispatch = createDispatchLoop({ launchOf: (run) => store.runs.launch(run), resolve: (_name, launch) => createNativeLoop(launch, { store, data, sealKey: Buffer.alloc(32), serverFacts: SELF_HOST_FACTS, tracing }) });
  const runner = startRunner({ store, name: "native-filtered", ...TIMING, createLoop: dispatch });
  t.after(async () => {
    await runner.close();
    await store.close();
  });
  const start = await api("POST", `/agents/${agent}/runs`, { input: { content: NATIVE_TASK } });
  assert.equal(start.status, 202, JSON.stringify(start.body));
  await follow(api, start.body.run_id, ["failed"]);
  const [run] = byOperation(await claimSpans(exporter, "the failed native run"), "invoke_agent");
  const read = (await api("GET", `/runs/${start.body.run_id}`)).body;
  assert.deepEqual([run.status.code, run.attributes["error.type"], read.error?.code], [2, "native_failed", "run_failed"], read.error?.message);
  assert.ok(!read.error?.message.includes(CONTENT_FILTERED), "the CLI's words are not the run's");
});

test("workflow: a model node the provider refused ends the run's span workflow-failed and its row run_failed: the node's end says only that the model did not answer, so there is no content-filter stop for its span to tell apart", { timeout: 60_000 }, async (t) => {
  const { exporter, tracing } = memoryTracing();
  const { store: server, file } = await storeOn(t);
  const { store } = await storeOn(t, { file, role: "runner" });
  const lookOnly = { ...lookThenSay, root: { node: "chain", steps: [lookThenSay.root.steps[0]] } };
  await server.agents.create({ id: "agent-1", name: "Flow" }, { id: "rev-1", kind: "workflow", body: { workflow: lookOnly } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: {}, title: "t", place: { mode: "runner" }, max_cost_usd: 100, plane: { web_search: "parallel" } } });
  // The Messages API's refusal with no explanation: pi-ai ends the request in its content-filter words.
  const refusing = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const events = [
      { type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 0 } } },
      { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { output_tokens: 0 } },
      { type: "message_stop" },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const providerOf = () => ({ modelId: "faux-priced", api: "anthropic-messages", origin: "https://faux.invalid", credential: () => `not-a-secret-${"m"}`, policy: anthropicPolicy({ model: "faux-priced", tools: [] }), price: () => 0, capModel: PRICED, fetch: refusing });
  const env = { [FAUX_ENV]: "1", [FAUX_PARALLEL_ENV]: FAUX_PARALLEL, PARALLEL_API_KEY: `not-a-secret-${"p"}` };
  const runner = startRunner({ store, createLoop: createWorkflowLoop(workflowSpecOf({ store, providerOf, env }), { tracing }), name: "runner-refused", ...TIMING });
  t.after(() => runner.close());
  const [run] = byOperation(await claimSpans(exporter, "the refused workflow run"), "invoke_agent");
  const row = await server.runs.get("run-1");
  assert.equal(row.state, "failed");
  assert.deepEqual([run.status.code, run.attributes["error.type"], errorOfRow(row.summary).code], [2, "workflow-failed", "run_failed"], row.summary);
});
