// A pi pane (runner/pane-loop.ts with runner/pi-attach.ts): a run that is a person's own pi session, `pi --mode rpc`
// on the runner, pi's own read, write, edit and bash run as programs in a sandbox made when needed (runner/pi-box.ts),
// through the session's tool bridge, and the agentrun MCP server's tools offered through pi's own MCP client. Its session
// files outlive each claim in the journal; it parks when nothing uses it and an attach wakes it, its session restored; a
// stop ends it.
//
// The integration test runs the real runner and store, the real pinned pi with this package's extension, and a
// stand-in sandbox (workspace-fake-processes.mjs: a computer whose process calls run on this machine over the agent's
// workspace). The model is a loopback gateway. Nothing is rented, and nothing leaves this machine.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import WebSocket from "ws";
import { sandboxForClaim } from "./workspace-fake-processes.mjs";

const { openSqliteStore } = await import("../dist/store/index.js");
const { startRunner } = await import("../dist/runner/runner.js");
const { createDispatchLoop } = await import("../dist/runner/dispatch.js");
const { CONFORMANCE_TIMING } = await import("../dist/runner/conformance/harness.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { createPaneLoop, ROLLOUT } = await import("../dist/runner/pane-loop.js");
const { piModels } = await import("../dist/runner/pi-attach.js");
const { CODEX_TUI_FLAG, paneIssues, paneMessageRefusal } = await import("../dist/attach-clis.js");
const { paneAttach, readAgentAttach } = await import("../dist/agent-attach.js");
const { runReadState } = await import("../dist/store-reads/runs.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { agentWorkspaceFolder } = await import("../dist/workspace/paths.js");
const { routeOf } = await import("../dist/runner/model-route.js");
const { PI_WIRES } = await import("../dist/runner/adapter-run-spec.js");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");

const SEAL_KEY = Buffer.alloc(32, 7);
const RUN = "run-pi-pane";

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const until = async (done, what, ms = 30_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

test("a pi pane: on with the server's flag; a message sent another way is refused toward `agentrun pi`", () => {
  assert.deepEqual(paneIssues({ pane: "pi" }, { [CODEX_TUI_FLAG]: "1" }), []);
  assert.deepEqual(paneIssues({ pane: "pi" }, {}).map((i) => i.reason), ["not_allowed"]);
  assert.match(paneMessageRefusal("pi"), /agentrun pi --run/);
  assert.match(paneMessageRefusal("codex"), /agentrun codex --run/);
});

test("pi's models.json: the run's model as its one model at the proxy, pi holding only the proxy's key by name", () => {
  const responses = piModels({ provider: { api: "openai-responses", origin: "https://upstream.invalid", credential: () => "secret" }, model: "gpt-5.4-mini", like: { reasoning: true, contextWindow: 400_000, maxTokens: 128_000 } }, "http://127.0.0.1:9", "KEY_ENV");
  const provider = responses.providers.agentrun;
  assert.equal(provider.baseUrl, "http://127.0.0.1:9/v1");
  assert.equal(provider.apiKey, "$KEY_ENV");
  assert.equal(provider.authHeader, undefined);
  assert.deepEqual([provider.models[0].id, provider.models[0].reasoning, provider.models[0].contextWindow], ["gpt-5.4-mini", true, 400_000]);
  assert.ok(!JSON.stringify(responses).includes("secret"), "no credential of the provider's");
  assert.deepEqual(provider.models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, "a route with no cost: none");
  // The route's price, its cache's included, as pi's own count of the session's cost reads it; an unpriced one, none.
  const cost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, tiers: [{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 }] };
  const priced = piModels({ provider: { api: "openai-responses", origin: "https://upstream.invalid", credential: () => "secret" }, model: "gpt-5.4-mini", cost }, "http://127.0.0.1:9", "KEY_ENV").providers.agentrun;
  assert.deepEqual(priced.models[0].cost, cost);
  const unpriced = piModels({ provider: { api: "openai-responses", origin: "https://upstream.invalid", credential: () => "secret" }, model: "gpt-5.4-mini", cost, unpriced: true }, "http://127.0.0.1:9", "KEY_ENV").providers.agentrun;
  assert.deepEqual(unpriced.models[0].cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const messages = piModels({ provider: { api: "anthropic-messages", origin: "https://upstream.invalid", credential: () => "secret" }, model: "claude-x" }, "http://127.0.0.1:9", "KEY_ENV").providers.agentrun;
  assert.equal(messages.baseUrl, "http://127.0.0.1:9", "Anthropic's client adds /v1/messages itself");
  assert.equal(messages.authHeader, true, "the proxy knows a session's request by its bearer key");
});

/** A loopback Responses gateway: the next of `plan`'s tool calls ({ name, arguments }) while it has one, else a bash
 *  call for the last user text's `RUN:<command>`, else a short answer. Each request's body is kept. */
async function responsesGateway(t) {
  const requests = [];
  const plan = [];
  const gw = createServer(async (req, res) => {
    // Only a model request is one: a GET of another process's (a probe of new loopback listeners) is not kept.
    if (req.method !== "POST") return void res.writeHead(404).end();
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text || "{}");
    requests.push(body);
    const n = requests.length;
    const input = Array.isArray(body.input) ? body.input : [];
    const last = input.at(-1);
    const run = last?.type !== "function_call_output" ? /RUN:([^"\\]*)/.exec(JSON.stringify(last ?? "")) : null;
    const planned = plan.shift() ?? (run ? { name: "bash", arguments: { command: run[1] } } : undefined);
    const events = [{ type: "response.created", response: { id: `r${n}`, object: "response", status: "in_progress", output: [] } }];
    let item;
    if (planned) {
      item = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: planned.name, arguments: JSON.stringify(planned.arguments), status: "completed" };
      events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
      events.push({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments });
      events.push({ type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments });
    } else {
      const said = `Answer ${n}.`;
      item = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: said, annotations: [] }] };
      events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } });
      events.push({ type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      events.push({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: said });
      events.push({ type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text: said });
      events.push({ type: "response.content_part.done", output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: said, annotations: [] } });
    }
    events.push({ type: "response.output_item.done", output_index: 0, item });
    events.push({ type: "response.completed", response: { id: `r${n}`, object: "response", status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  return { origin: `http://127.0.0.1:${gw.address().port}`, requests, plan };
}

/** A loopback Anthropic Messages gateway: a bash call for the last user text's `RUN:<command>`, else a short answer.
 *  Each request's body and headers are kept. */
async function messagesGateway(t) {
  const requests = [];
  const headers = [];
  const gw = createServer(async (req, res) => {
    // Only a model request is one: a GET of another process's (a probe of new loopback listeners) is not kept.
    if (req.method !== "POST") return void res.writeHead(404).end();
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text || "{}");
    requests.push(body);
    headers.push(req.headers);
    const n = requests.length;
    const last = (body.messages ?? []).at(-1);
    const answered = Array.isArray(last?.content) && last.content.some((part) => part.type === "tool_result");
    const run = answered ? null : /RUN:([^"\\]*)/.exec(JSON.stringify(last ?? ""));
    const events = [{ type: "message_start", message: { id: `m${n}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } }];
    if (run) {
      events.push({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `tu_${n}`, name: "bash", input: {} } });
      events.push({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ command: run[1] }) } });
    } else {
      events.push({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `Answer ${n}.` } });
    }
    events.push({ type: "content_block_stop", index: 0 });
    events.push({ type: "message_delta", delta: { stop_reason: run ? "tool_use" : "end_turn" }, usage: { input_tokens: 100, output_tokens: 10 } });
    events.push({ type: "message_stop" });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  return { origin: `http://127.0.0.1:${gw.address().port}`, requests, headers };
}

/** A loopback OpenRouter, on Chat Completions: a bash call for the last user text's `RUN:<command>`, else a short answer.
 *  Each request's body, headers and path are kept. */
async function chatGateway(t) {
  const requests = [];
  const headers = [];
  const paths = [];
  const gw = createServer(async (req, res) => {
    // Only a model request is one: a GET of another process's (a probe of new loopback listeners) is not kept.
    if (req.method !== "POST") return void res.writeHead(404).end();
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text || "{}");
    requests.push(body);
    headers.push(req.headers);
    paths.push(req.url);
    const n = requests.length;
    const last = (body.messages ?? []).at(-1);
    const run = last?.role === "tool" ? null : /RUN:([^"\\]*)/.exec(JSON.stringify(last ?? ""));
    const base = { id: `c${n}`, object: "chat.completion.chunk", created: 0, model: body.model };
    const delta = run
      ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: "bash", arguments: JSON.stringify({ command: run[1] }) } }] }
      : { role: "assistant", content: `Answer ${n}.` };
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 0 } };
    const chunks = [{ ...base, choices: [{ index: 0, delta, finish_reason: null }] }, { ...base, choices: [{ index: 0, delta: {}, finish_reason: run ? "tool_calls" : "stop" }], usage }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  return { origin: `http://127.0.0.1:${gw.address().port}`, requests, headers, paths };
}

/** A pi pane run on the real store, its runner started over createPaneLoop, its sandbox the stand-in. */
async function piPaneRun(t, { idleMs = 60_000, api = "openai-responses" } = {}) {
  const dir = scratch(t, "pi-pane-run");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => {
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  await server.agents.create({ id: "agent-1", name: "Pane" }, { id: "rev-1", kind: "agentic", body: { instructions: "Code.", computer: { kind: "sandbox", provider: "e2b" } } });
  const launch = { input: { content: "" }, title: "pane", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-5.4-mini" }, pane: "pi" };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });

  const gateway = api === "openrouter" ? await chatGateway(t) : api === "anthropic-messages" ? await messagesGateway(t) : await responsesGateway(t);
  // OpenRouter's route is the server's own, on its key alone: what it takes it sends to the stand-in, path and all.
  const route = api === "openrouter"
    ? await routeOf(undefined, { OPENROUTER_API_KEY: "not-a-secret" }, "default", PI_WIRES, (target, init) => fetch(`${gateway.origin}${new URL(String(target)).pathname}`, init))
    : { provider: { api, origin: gateway.origin, credential: async () => "not-a-secret" }, model: api === "anthropic-messages" ? "claude-sonnet-4-5" : "gpt-5.4-mini", price: (_model, usage) => (usage.input * 1 + usage.output * 4 + usage.cacheRead * 0.1 + (usage.cacheWrite ?? 0) * 1.25) / 1e6, cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 } };
  const sandbox = sandboxForClaim();
  const logged = [];
  const fetched = [];
  const host = {
    env: { PATH: process.env.PATH },
    data: dir,
    journal: (claim) => store.journal(claim),
    store,
    sealKey: SEAL_KEY,
    routeOf: async () => route,
    computerForClaim: sandbox.forClaim,
    computerDeps: {},
    log: (line) => logged.push(line),
    paneTimes: { idleMs, mirrorMs: 50 },
    // The server's web_fetch, stood in: the page it was asked for, read.
    paneFetch: async (args) => (fetched.push(args), { ok: true, text: `the page at ${args.url}` }),
  };
  const runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => (given.pane ? createPaneLoop(given, host) : undefined) }),
  });
  t.after(() => runner.close().catch(() => {}));
  const entries = async () => (await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  return { server, sandbox, logged, fetched, requests: gateway.requests, plan: gateway.plan, headers: gateway.headers, paths: gateway.paths, entries, folder: agentWorkspaceFolder(dir, "agent-1") };
}

/** A client of the handed-over session, as the server's attach proxies one: its token as a bearer. Each line pi sent,
 *  parsed, in `seen`; `send` a command with an id, its response answered. */
async function rpcClient(t, handover, token = handover.token) {
  const ws = new WebSocket(`ws://127.0.0.1:${handover.port}`, { headers: { authorization: `Bearer ${token}` } });
  t.after(() => ws.terminate());
  // Kept from the first frame on: what the front sends at the attach comes with its handshake's answer.
  const seen = [];
  ws.on("message", (data) => seen.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject).once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`))));
  let n = 0;
  const send = async (command) => {
    const id = `t-${++n}`;
    ws.send(JSON.stringify({ ...command, id }));
    return until(() => seen.find((m) => m.type === "response" && m.id === id), `pi's answer to ${command.type}`);
  };
  return { ws, seen, send, close: () => new Promise((resolve) => (ws.once("close", resolve), ws.close())) };
}

test("a pi pane: claimed and handed over; a turn's bash runs in the sandbox on the agent's workspace and is booked; a person's !command too; pi's file tools and the agentrun MCP server's web_fetch work; idle, it parks; an attach wakes it with its session restored; a stop ends it", { timeout: 180_000 }, async (t) => {
  const { server, sandbox, logged, fetched, requests, plan, entries, folder } = await piPaneRun(t, { idleMs: 3_000 });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  assert.equal(handover.cli, "pi");
  await assert.rejects(rpcClient(t, handover, "not-the-token"), /401/, "the front takes only the session's token");
  assert.equal(sandbox.made.length, 0, "no sandbox before a tool call needs one");

  const client = await rpcClient(t, handover);
  const state = await client.send({ type: "get_state" });
  assert.equal(state.data.model.id, "gpt-5.4-mini");
  assert.equal(state.data.model.provider, "agentrun");

  // A turn: the model asks for bash; it runs in the sandbox, in the agent's workspace, and its output comes back to pi.
  await client.send({ type: "prompt", message: "RUN:echo made-in-box > made.txt && echo out-$((40+2))" });
  const end = await until(() => client.seen.find((m) => m.type === "tool_execution_end"), `the bash call's end: ${said()}`);
  assert.equal(end.isError, false, JSON.stringify(end));
  assert.match(JSON.stringify(end.result), /out-42/);
  await until(() => client.seen.find((m) => m.type === "agent_end"), "the turn's end");
  assert.equal(readFileSync(join(folder, "made.txt"), "utf8"), "made-in-box\n", "the command wrote into the agent's workspace");
  assert.equal(sandbox.made.length, 1, "one sandbox made for the call");
  assert.deepEqual(requests[0].tools.map((tool) => tool.name).sort(), ["bash", "edit", "mcp__agentrun__web_fetch", "read", "write"], "pi offered its own four and the agentrun MCP server's web_fetch, nothing else");
  assert.match(JSON.stringify(requests[0].input), /\/workspace/, "pi told its model it works in /workspace");
  // pi's own count of the session's cost (its footer's) is what the run booked: the route's price is pi's model's.
  const turns = await until(async () => {
    const now = (await entries()).filter((e) => e.kind === "runner.turn");
    return now.length >= 2 ? now : undefined;
  }, `the turn's requests booked: ${said()}`);
  const stats = await client.send({ type: "get_session_stats" });
  assert.ok(stats.data.cost > 0, JSON.stringify(stats.data));
  assert.ok(Math.abs(stats.data.cost - turns.reduce((sum, e) => sum + e.data.usd, 0)) < 1e-9, `pi's ${stats.data.cost} against the booked ${JSON.stringify(turns.map((e) => e.data.usd))}`);
  assert.ok(!JSON.stringify(requests[0]).includes(folder), "and named no folder of the runner's");

  // A person's `!command`: the same sandbox, its exit code back.
  const bash = await client.send({ type: "bash", command: "cat made.txt; exit 3" });
  assert.equal(bash.success, true, JSON.stringify(bash));
  assert.equal(bash.data.output.trim(), "made-in-box");
  assert.equal(bash.data.exitCode, 3);

  // Booked on the run, each request (its booking written as the request ends, not before pi's turn does).
  const booked = async () => (await entries()).map((e) => e.kind).filter((k) => k.startsWith("runner."));
  const kinds = await until(async () => {
    const now = await booked();
    return now.length >= 4 ? now : undefined;
  }, `the requests booked: ${said()}`);
  assert.deepEqual(kinds, ["runner.request", "runner.turn", "runner.request", "runner.turn"], said());
  await until(async () => (await entries()).some((e) => e.kind === ROLLOUT), "the session file mirrored");

  // pi's own file tools, each a program in the sandbox on the agent's workspace: a write makes its folders, a read reads
  // it back, an edit changes it in place, a read by its absolute path in /workspace finds the same file, and a read of a
  // file that is not there fails as pi's local read does.
  plan.push(
    { name: "write", arguments: { path: "notes/a.txt", content: "one\ntwo\n" } },
    { name: "read", arguments: { path: "notes/a.txt" } },
    { name: "edit", arguments: { path: "notes/a.txt", edits: [{ oldText: "two", newText: "three" }] } },
    { name: "read", arguments: { path: "/workspace/notes/a.txt" } },
    { name: "read", arguments: { path: "missing.txt" } },
  );
  const filesFrom = client.seen.length;
  await client.send({ type: "prompt", message: "files" });
  await until(() => client.seen.slice(filesFrom).some((m) => m.type === "agent_end"), `the file turn's end: ${said()}`);
  const ends = client.seen.slice(filesFrom).filter((m) => m.type === "tool_execution_end");
  assert.deepEqual(ends.map((m) => [m.toolName, m.isError]), [["write", false], ["read", false], ["edit", false], ["read", false], ["read", true]], JSON.stringify(ends));
  assert.match(JSON.stringify(ends[1].result), /one\\ntwo/);
  assert.match(JSON.stringify(ends[3].result), /one\\nthree/);
  assert.match(JSON.stringify(ends[4].result), /ENOENT/);
  assert.equal(readFileSync(join(folder, "notes", "a.txt"), "utf8"), "one\nthree\n", "the edit landed in the agent's workspace");
  assert.equal(sandbox.made.length, 1, "the file tools ran in the session's one sandbox");

  // The agentrun MCP server's web_fetch, through pi's own MCP client: the server's read of the page.
  plan.push({ name: "mcp__agentrun__web_fetch", arguments: { url: "https://example.com/page" } });
  const fetchFrom = client.seen.length;
  await client.send({ type: "prompt", message: "fetch" });
  await until(() => client.seen.slice(fetchFrom).some((m) => m.type === "agent_end"), `the fetch turn's end: ${said()}`);
  const fetchEnd = client.seen.slice(fetchFrom).find((m) => m.type === "tool_execution_end");
  assert.equal(fetchEnd?.isError, false, JSON.stringify(fetchEnd));
  assert.match(JSON.stringify(fetchEnd.result), /the page at https:\/\/example.com\/page/);
  assert.deepEqual(fetched.map((args) => args.url), ["https://example.com/page"]);

  // Gone, nothing uses it: it parks, the sandbox let go, the session file whole in the journal.
  await client.close();
  await until(async () => (await server.runs.get(RUN)).state === "parked", `the pane parks when nothing uses it: ${said()}`);
  assert.equal(await readAgentAttach(server, SEAL_KEY, RUN, "pi"), undefined, "a parked pane hands over no session");
  assert.equal(sandbox.released(), 1, "the park let the sandbox go");
  const parked = await server.runs.get(RUN);
  assert.ok(parked.costUsd > 0, "the requests were booked");
  const files = new Set((await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.path));
  assert.equal(files.size, 1, `one session file: ${[...files]}`);

  // An attach wakes it: a new claim, pi on the session restored from the journal.
  const woken = await paneAttach(server, SEAL_KEY, RUN, "pi", { waitMs: 60_000 });
  assert.ok(woken, `the attach found the woken session's hand-over: ${said()}`);
  const again = await rpcClient(t, woken);
  const messages = await again.send({ type: "get_messages" });
  const texts = JSON.stringify(messages.data.messages);
  assert.match(texts, /RUN:echo made-in-box/, "the woken session has the earlier turn");
  assert.match(texts, /out-42/, "and its tool result");
  await again.send({ type: "prompt", message: "and now?" });
  await until(() => again.seen.find((m) => m.type === "agent_end"), "the woken session's turn");
  await until(async () => (await entries()).filter((e) => e.kind === ROLLOUT).length > files.size && true, "its growth mirrored");
  const after = new Set((await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.path));
  assert.deepEqual([...after], [...files], "the woken session went on in the same file");

  // /resume, this pane's command (pi's RPC mode has none): a second session, then back to the first, picked in a dialog.
  const first = (await again.send({ type: "get_state" })).data.sessionFile;
  await again.send({ type: "new_session" });
  await again.send({ type: "prompt", message: "a second session" });
  await until(() => again.seen.filter((m) => m.type === "agent_end").length === 2, "the second session's turn");
  assert.notEqual((await again.send({ type: "get_state" })).data.sessionFile, first);
  // The command's prompt is answered once the command is done, after the pick.
  const resumed = again.send({ type: "prompt", message: "/resume" });
  const pick = await until(() => again.seen.find((m) => m.type === "extension_ui_request" && m.method === "select"), "the resume's pick");
  const line = pick.options.find((option) => option.includes("RUN:echo made-in-box"));
  assert.ok(line, `the first session is offered: ${JSON.stringify(pick.options)}`);
  // The session it is on is offered too, marked; the others not.
  assert.deepEqual(pick.options.filter((option) => option.startsWith("* ")).map((option) => option.includes("a second session")), [true], JSON.stringify(pick.options));
  assert.ok(!line.startsWith("* "), line);
  // A TUI that attaches while pi waits on the pick is given it too, and its answer is the one pi takes.
  const late = await rpcClient(t, woken);
  const repeated = await until(() => late.seen.find((m) => m.type === "extension_ui_request" && m.id === pick.id), "the open pick, sent again to a client that attached since");
  assert.deepEqual(repeated, pick);
  late.ws.send(JSON.stringify({ type: "extension_ui_response", id: pick.id, value: line }));
  assert.equal((await resumed).success, true);
  assert.equal((await again.send({ type: "get_state" })).data.sessionFile, first, "back on the first session");
  // The mark follows the switch; picking the marked session stays on it.
  const listed = again.send({ type: "prompt", message: "/resume" });
  const repick = await until(() => again.seen.find((m) => m.type === "extension_ui_request" && m.method === "select" && m.id !== pick.id), "the resume's pick again");
  const marked = repick.options.filter((option) => option.startsWith("* "));
  assert.equal(marked.length, 1, JSON.stringify(repick.options));
  assert.match(marked[0], /RUN:echo made-in-box/, "the first session marked now");
  again.ws.send(JSON.stringify({ type: "extension_ui_response", id: repick.id, value: marked[0] }));
  assert.equal((await listed).success, true);
  assert.equal((await again.send({ type: "get_state" })).data.sessionFile, first, "still on the first session");
  const third = await rpcClient(t, woken);
  await third.send({ type: "get_state" });
  assert.equal(third.seen.filter((m) => m.type === "extension_ui_request" && m.method === "select").length, 0, "an answered pick is not sent again");
  await until(async () => new Set((await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.path)).size === 2, "both session files mirrored");

  await sendCommand(server, RUN, { kind: "stop" });
  const row = await until(async () => {
    const now = await server.runs.get(RUN);
    return now.state === "stopped" && now.runner === null && now;
  }, `the stop ends the pane: ${said()}`);
  // A pane takes no message, so a person's stop is its end, never a turn's that leaves it to go on: read as ended, not
  // as an agentic run a person stopped (which reads running and waits for a message), and no attach wakes it.
  assert.equal(row.outcome, "cancelled");
  assert.equal(runReadState(row, "agentic"), "stopped", "the stopped pane reads as ended");
  assert.equal(await paneAttach(server, SEAL_KEY, RUN, "pi", { waitMs: 0 }), undefined, "no attach wakes it");
  assert.ok(row.costUsd > parked.costUsd, "the woken claim's request booked on the same run");
});

test("a pi pane on Anthropic's Messages: pi's requests pass the run's policy at its proxy, on the proxy's key, and are booked", { timeout: 120_000 }, async (t) => {
  const { server, logged, requests, headers, entries } = await piPaneRun(t, { api: "anthropic-messages" });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);
  await client.send({ type: "prompt", message: "RUN:echo via-messages" });
  await until(() => client.seen.find((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
  const end = client.seen.find((m) => m.type === "tool_execution_end");
  assert.match(JSON.stringify(end?.result), /via-messages/, said());
  assert.equal(requests.length, 2, said());
  assert.equal(requests[0].model, "claude-sonnet-4-5");
  assert.deepEqual(requests[0].tools.map((tool) => tool.name).sort(), ["bash", "edit", "mcp__agentrun__web_fetch", "read", "write"]);
  assert.equal(headers[0]["x-api-key"], "not-a-secret", "the provider's credential is the proxy's to add");
  const kinds = await until(async () => {
    const now = (await entries()).map((e) => e.kind).filter((k) => k.startsWith("runner."));
    return now.length >= 4 ? now : undefined;
  }, `the requests booked: ${said()}`);
  assert.deepEqual(kinds, ["runner.request", "runner.turn", "runner.request", "runner.turn"]);
});

test("a pi pane on OpenRouter alone (the server's route on its key, Chat Completions behind it): a turn's bash runs in the sandbox, and its requests go out on the server's key and are booked", { timeout: 120_000 }, async (t) => {
  const { server, logged, requests, headers, paths, entries } = await piPaneRun(t, { api: "openrouter" });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);
  await client.send({ type: "prompt", message: "RUN:echo via-openrouter" });
  await until(() => client.seen.find((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
  const end = client.seen.find((m) => m.type === "tool_execution_end");
  assert.match(JSON.stringify(end?.result), /via-openrouter/, said());
  assert.equal(requests.length, 2, said());
  assert.deepEqual(paths, ["/api/v1/chat/completions", "/api/v1/chat/completions"]);
  assert.equal(requests[0].model, "openai/gpt-6.1-terra", "OpenRouter's default model");
  assert.ok(requests[0].tools.some((tool) => tool.function?.name === "bash"), JSON.stringify(requests[0].tools));
  assert.equal(headers[0].authorization, "Bearer not-a-secret", "the server's key, added past the proxy");
  const kinds = await until(async () => {
    const now = (await entries()).map((e) => e.kind).filter((k) => k.startsWith("runner."));
    return now.length >= 4 ? now : undefined;
  }, `the requests booked: ${said()}`);
  assert.deepEqual(kinds, ["runner.request", "runner.turn", "runner.request", "runner.turn"]);
});
