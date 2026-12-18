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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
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
const { clientCommand, clientLine, DIALOG_CLOSED, heldOpen, piModels, PI_CLIENT_COMMANDS, PI_RPC_COMMANDS, PI_VERSION, whenClosed, withSandboxOutputs } = await import("../dist/runner/pi-attach.js");
const { PANE_MCP_TOKEN_ENV } = await import("../dist/runner/pane-mcp.js");
const { descendantEnvs, filesUnder } = await import("./fixtures/descendants.mjs");
const { CODEX_TUI_FLAG, paneIssues, paneMessageRefusal } = await import("../dist/attach-clis.js");
const { paneAttach, readAgentAttach } = await import("../dist/agent-attach.js");
const { runReadState } = await import("../dist/store-reads/runs.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");
const { agentWorkspaceFolder } = await import("../dist/workspace/paths.js");
const { paneSearch } = await import("../dist/runner/pane-web.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { FAUX_FIRECRAWL_ENV } = await import("../dist/web-run.js");
const { FAUX_ENV } = await import("../dist/model.js");
const { firecrawlServer } = await import("./fixtures/fake-firecrawl.mjs");
const { FAUX } = await import("./support.mjs");
const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
const { putSealedKey } = await import("../dist/server-keys.js");
const { FAKE_ENV, TOKEN_ENV } = await import("../dist/onepassword/vault.js");
const { SECRET_GRANTS_KEY } = await import("../dist/onepassword/grants.js");
const { SECRET_AUDIT } = await import("../dist/timeline/index.js");
const { onePasswordFixture } = await import("./fixtures/onepassword.mjs");
const { paneSectionSources } = await import("../dist/runner/pane-instructions.js");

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
  // A direct Anthropic route: its `like` says only what the model takes as input; the model's own settings from the
  // route, so pi offers its thinking levels and compacts by its own window.
  const levels = { off: null, low: "low", medium: "medium", high: "high" };
  const direct = piModels({ provider: { api: "anthropic-messages", origin: "https://api.anthropic.com", credential: () => "secret" }, model: "claude-y", contextWindow: 1_000_000, outputCeiling: 128_000, reasoning: true, thinkingLevelMap: levels, like: { input: ["text", "image"] } }, "http://127.0.0.1:9", "KEY_ENV").providers.agentrun.models[0];
  assert.deepEqual([direct.reasoning, direct.contextWindow, direct.maxTokens, direct.thinkingLevelMap, direct.input], [true, 1_000_000, 128_000, levels, ["text", "image"]]);
  // What `like` says wins: a translated route's window is the one its session takes (translatedWindow).
  const translated = piModels({ provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => "secret" }, model: "z", contextWindow: 1_000_000, outputCeiling: 64_000, reasoning: false, like: { contextWindow: 200_000 } }, "http://127.0.0.1:9", "KEY_ENV").providers.agentrun.models[0];
  assert.deepEqual([translated.reasoning, translated.contextWindow, translated.maxTokens], [false, 200_000, 64_000]);
});

/** A loopback Responses gateway: the next of `plan`'s tool calls ({ name, arguments }) while it has one, else a bash
 *  call for the last user text's `RUN:<command>`, else a short answer. Each request's body is kept. */
async function responsesGateway(t, { usage = true } = {}) {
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
    // `usage` "lost": the first request's answer starts and its connection drops, nothing said of what it used.
    if (usage === "lost" && n === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "r1", object: "response", status: "in_progress", output: [] } })}\n\n`);
      return void setTimeout(() => res.socket?.destroy(), 50);
    }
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
    // `usage` false or "lost": the gateway says nothing of what a request used.
    events.push({ type: "response.completed", response: { id: `r${n}`, object: "response", status: "completed", output: [item], ...(usage === true ? { usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } : {}) } });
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

/** A pi pane run on the real store, its runner started over createPaneLoop, its sandbox the stand-in. */
async function piPaneRun(t, { idleMs = 60_000, api = "openai-responses", boxTmp, revised, hosted = {}, instructions = "Code.", env = {}, launched = {}, routed = {}, usage = true } = {}) {
  const dir = scratch(t, "pi-pane-run");
  const server = await openSqliteStore({ dataDir: dir, role: "server" });
  const store = await openSqliteStore({ dataDir: dir, role: "runner" });
  t.after(async () => {
    await store.close().catch(() => {});
    await server.close().catch(() => {});
  });
  // `revised(server)`: what the test's revision adds to the body, and its MCP pin (a save's), made on the server's store.
  const { body: more = {}, ...pinned } = revised ? await revised(server) : {};
  await server.agents.create({ id: "agent-1", name: "Pane" }, { id: "rev-1", kind: "agentic", body: { instructions, computer: { kind: "sandbox", provider: "e2b" }, ...more }, ...pinned });
  // The run's resolved tool plane, as the server lays it at launch: its web tools on keyless Firecrawl (a fake of it here).
  const plane = { web_search: "firecrawl-keyless", web_fetch: "firecrawl-keyless" };
  const launch = { input: { content: "" }, title: "pane", place: { mode: "runner" }, model: { provider: "openai", modelId: "gpt-5.4-mini" }, pane: "pi", plane, ...launched };
  await server.runs.create({ id: RUN, agentId: "agent-1", revisionId: "rev-1" }, { body: launch });

  const gateway = api === "anthropic-messages" ? await messagesGateway(t) : await responsesGateway(t, { usage });
  // `routed`: more of the route, its `provider` merged with the one here (a gateway model's `maxOutputTokens`).
  const { provider: routedProvider = {}, ...routedRest } = routed;
  const route = { provider: { api, origin: gateway.origin, credential: async () => "not-a-secret", ...routedProvider }, model: api === "anthropic-messages" ? "claude-sonnet-4-5" : "gpt-5.4-mini", price: (_model, usage) => (usage.input * 1 + usage.output * 4 + usage.cacheRead * 0.1 + (usage.cacheWrite ?? 0) * 1.25) / 1e6, cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1.25 }, ...routedRest };
  const sandbox = sandboxForClaim({ tmp: boxTmp });
  const logged = [];
  const fetched = [];
  const webEnvs = [];
  const firecrawl = await firecrawlServer(t);
  const host = {
    env: { PATH: process.env.PATH, [FAUX_ENV]: FAUX, [FAUX_FIRECRAWL_ENV]: firecrawl.url, ...env },
    data: dir,
    journal: (claim) => store.journal(claim),
    store,
    sealKey: SEAL_KEY,
    routeOf: async () => route,
    computerForClaim: sandbox.forClaim,
    computerDeps: {},
    log: (line) => logged.push(line),
    paneTimes: { idleMs, mirrorMs: 50 },
    // The server's web tools on the claim's env: its own web_search (pane-web.ts, the plane's Firecrawl, faked), and its
    // web_fetch stood in, the page it was asked for read.
    paneWeb: (env) => (webEnvs.push(env), {
      web_search: (args, signal) => paneSearch(env, args, signal),
      web_fetch: async (args) => (fetched.push(args), { ok: true, text: `the page at ${args.url}` }),
    }),
    ...hosted,
  };
  const runner = startRunner({
    store, name: "runner-a", ...CONFORMANCE_TIMING, leaseMs: 30_000, stopMarginMs: 5_000,
    createLoop: createDispatchLoop({ launchOf: (runId) => store.runs.launch(runId), resolve: (_name, given) => (given.pane ? createPaneLoop(given, host) : undefined) }),
  });
  t.after(() => runner.close().catch(() => {}));
  const entries = async () => (await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT)).slice().sort((a, b) => Number(a.id) - Number(b.id));
  return { data: dir, server, sandbox, logged, fetched, webEnvs, firecrawl, plane, requests: gateway.requests, plan: gateway.plan, headers: gateway.headers, entries, folder: agentWorkspaceFolder(dir, "agent-1") };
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

test("a pi pane: claimed and handed over; a turn's bash runs in the sandbox on the agent's workspace and is booked; a person's !command too; pi's file tools and the agentrun MCP server's web_fetch and web_search work, the search on the run's plane; idle, it parks; an attach wakes it with its session restored; a stop ends it", { timeout: 180_000 }, async (t) => {
  const { server, sandbox, logged, fetched, webEnvs, firecrawl, plane: launched, requests, plan, entries, folder } = await piPaneRun(t, { idleMs: 3_000 });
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
  assert.deepEqual(requests[0].tools.map((tool) => tool.name).sort(), ["bash", "edit", "mcp__agentrun__web_fetch", "mcp__agentrun__web_search", "read", "write"], "pi offered its own four and the agentrun MCP server's web_fetch and web_search, nothing else");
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

  // Its web_search, the server's own search on the run's resolved plane (keyless Firecrawl, its fake answering).
  plan.push({ name: "mcp__agentrun__web_search", arguments: { objective: "what widgets are", queries: ["widgets"] } });
  const searchFrom = client.seen.length;
  await client.send({ type: "prompt", message: "search" });
  await until(() => client.seen.slice(searchFrom).some((m) => m.type === "agent_end"), `the search turn's end: ${said()}`);
  const searchEnd = client.seen.slice(searchFrom).find((m) => m.type === "tool_execution_end");
  assert.equal(searchEnd?.isError, false, JSON.stringify(searchEnd));
  assert.match(JSON.stringify(searchEnd.result), /first\.example\/widgets/, "the search's answer came back to pi");
  assert.equal(firecrawl.calls("firecrawl_search"), 1, "asked of the plane's provider");
  assert.deepEqual(JSON.parse(webEnvs[0][TOOL_PLANE_ENV]), launched, "the web tools' env holds the run's plane");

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
  // A session is told by its id: a client is not given its file's path, a runner path.
  const first = (await again.send({ type: "get_state" })).data.sessionId;
  await again.send({ type: "new_session" });
  await again.send({ type: "prompt", message: "a second session" });
  await until(() => again.seen.filter((m) => m.type === "agent_end").length === 2, "the second session's turn");
  assert.notEqual((await again.send({ type: "get_state" })).data.sessionId, first);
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
  // The TUI that did not answer is told the pick is closed, so it stops showing it; the one that answered is not.
  await until(() => again.seen.find((m) => m.type === DIALOG_CLOSED && m.id === pick.id), "the answered pick, closed for the other client");
  assert.equal(late.seen.filter((m) => m.type === DIALOG_CLOSED).length, 0, "the answering client is told nothing it did");
  assert.equal((await again.send({ type: "get_state" })).data.sessionId, first, "back on the first session");
  // The mark follows the switch; picking the marked session stays on it.
  const listed = again.send({ type: "prompt", message: "/resume" });
  const repick = await until(() => again.seen.find((m) => m.type === "extension_ui_request" && m.method === "select" && m.id !== pick.id), "the resume's pick again");
  const marked = repick.options.filter((option) => option.startsWith("* "));
  assert.equal(marked.length, 1, JSON.stringify(repick.options));
  assert.match(marked[0], /RUN:echo made-in-box/, "the first session marked now");
  again.ws.send(JSON.stringify({ type: "extension_ui_response", id: repick.id, value: marked[0] }));
  assert.equal((await listed).success, true);
  assert.equal((await again.send({ type: "get_state" })).data.sessionId, first, "still on the first session");
  const third = await rpcClient(t, woken);
  await third.send({ type: "get_state" });
  assert.equal(third.seen.filter((m) => m.type === "extension_ui_request" && m.method === "select").length, 0, "an answered pick is not sent again");
  await until(async () => new Set((await entries()).filter((e) => e.kind === ROLLOUT).map((e) => e.data.path)).size === 2, "both session files mirrored");

  // Parked on the first session with no turn since the switch back, so the second's file is the last that grew: the
  // woken claim goes on with the session the person was on, not the last file mirrored.
  await Promise.all([again, late, third].map((one) => one.close()));
  await until(async () => (await server.runs.get(RUN)).state === "parked", `parked on the session switched back to: ${said()}`);
  const rewoken = await paneAttach(server, SEAL_KEY, RUN, "pi", { waitMs: 60_000 });
  assert.ok(rewoken, `the attach woke it again: ${said()}`);
  const fourth = await rpcClient(t, rewoken);
  assert.equal((await fourth.send({ type: "get_state" })).data.sessionId, first, "woken on the session it was left on");

  // An attached client is told the run ended in a close frame, which a TLS edge in between passes on at once (a bare TCP
  // close it may hold for seconds).
  const closed = new Promise((resolve) => fourth.ws.once("close", (code, reason) => resolve({ code, reason: String(reason) })));
  await sendCommand(server, RUN, { kind: "stop" });
  assert.deepEqual(await closed, { code: 1000, reason: "the run ended" }, `told in a close frame, not dropped (1006): ${said()}`);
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

test("a pi pane's bash asks for 1Password keys as the model wrote the command: quoted text and a heredoc go through the grant check, two uses get the union of granted names, each command's environment is its own, and no value reaches the journal or the session's mirror", { timeout: 180_000 }, async (t) => {
  const fx = onePasswordFixture(scratch(t, "op-fixture"));
  const grants = [
    { agent: "agent-1", name: "GH_TOKEN", reference: "op://Panes/GitHub Token/password" },
    { agent: "agent-1", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" },
    { agent: "agent-1", name: "SENTRY_TOKEN", reference: "op-env://envpanes01/SENTRY_TOKEN" },
    { agent: "someone-else", name: "OPS_KEY", reference: "op://Ops/Deploy Host/credential" },
  ];
  // Connected as the owner connects it: the token sealed in the store; the grants in Settings.
  const booted = {};
  const revised = async (server) => {
    booted.server = server;
    await putSealedKey(server, SEAL_KEY, TOKEN_ENV, fx.token);
    await server.settings.put(SECRET_GRANTS_KEY, { grants });
    return {};
  };
  // The runner's own sources, as main.ts composes them: the Keys section read from the server's settings at the claim.
  const instructionSections = paneSectionSources({ get: (key) => booted.server.settings.get(key) });
  const { server, logged, plan, entries, folder, requests } = await piPaneRun(t, { revised, env: { [FAKE_ENV]: fx.path }, hosted: { instructionSections } });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);
  const names = "env | grep -E '^(GH_TOKEN|LINEAR_API_KEY|SENTRY_TOKEN|OPS_KEY)=' | cut -d= -f1 | sort | tr '\\n' ' '";
  const turn = async (...commands) => {
    plan.push(...commands.map((command) => ({ name: "bash", arguments: { command } })));
    const from = client.seen.length;
    await client.send({ type: "prompt", message: "go" });
    await until(() => client.seen.slice(from).some((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
    return client.seen.slice(from).filter((m) => m.type === "tool_execution_end").map((m) => ({ error: m.isError, text: m.result?.content?.map((part) => part.text ?? "").join("") ?? "" }));
  };
  const [quoted, heredoc, granted, union, mixed, after, listed, printed] = await turn(
    `echo "agentrun-secret exec --keys OPS_KEY -- x" > quoted.txt`,
    "cat > heredoc.txt <<'EOF'\nagentrun-secret exec --keys OPS_KEY -- x\nEOF",
    `echo "agentrun-secret exec --keys GH_TOKEN -- x" > quoted.txt && printenv GH_TOKEN | tr -d '\\n' | wc -c`,
    `agentrun-secret exec --keys GH_TOKEN -- true && agentrun-secret exec --keys LINEAR_API_KEY -- ${names}`,
    "agentrun-secret exec --keys GH_TOKEN -- true; agentrun-secret exec --keys OPS_KEY,LINEAR_API_KEY -- touch mixed",
    `${names}; echo end`,
    "agentrun-secret ls | tr '\\n' ' '",
    // A command that prints a value, and one that keeps it in a file: pi is sent *s of its length, never the value.
    "agentrun-secret exec --keys GH_TOKEN -- printenv GH_TOKEN",
    "agentrun-secret exec --keys GH_TOKEN -- sh -c 'printenv GH_TOKEN > held.txt'",
  );
  const stars = "*".repeat(fx.values.github.length);
  assert.equal(printed.text.trim(), stars, "the command's output, cut before pi got it");
  assert.equal(readFileSync(join(folder, "held.txt"), "utf8"), `${fx.values.github}\n`, "the sandbox ran it with the value");
  // pi's read of that file, through the bridge: cut as well.
  plan.push({ name: "read", arguments: { path: "held.txt" } });
  const readFrom = client.seen.length;
  await client.send({ type: "prompt", message: "read it" });
  await until(() => client.seen.slice(readFrom).some((m) => m.type === "agent_end"), `the read's end: ${said()}`);
  const read = client.seen.slice(readFrom).find((m) => m.type === "tool_execution_end");
  assert.equal(read?.isError, false, JSON.stringify(read));
  assert.match(JSON.stringify(read.result), new RegExp(`\\*{${fx.values.github.length}}`));
  // Nothing pi sent its client (from which a person's pi draws its screen) holds a value.
  const toClient = JSON.stringify(client.seen);
  for (const value of [fx.values.github, fx.values.envLinear, fx.values.envSentry]) assert.equal(toClient.includes(value), false, "no value on the screen's lines");
  // pi was told the names granted to its agent, last in its system prompt; not another agent's, no reference, no value.
  const told = JSON.stringify(requests[0]);
  assert.match(told, /## Keys \(generated by AgentRun\)\\n\\nKeys: GH_TOKEN, LINEAR_API_KEY, SENTRY_TOKEN\./, "the Keys line reaches pi's system prompt");
  assert.equal(told.includes("OPS_KEY") || /op(-env)?:\/\//.test(told), false);
  for (const value of Object.values(fx.values)) assert.equal(told.includes(value), false, "no value in what pi was told");
  assert.equal(quoted.error, true, JSON.stringify(quoted));
  assert.match(quoted.text, /agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password/);
  assert.match(heredoc.text, /agentrun-secret: OPS_KEY is not granted/);
  assert.equal(existsSync(join(folder, "heredoc.txt")), false, "a refused command runs nothing");
  assert.equal(granted.error, false, JSON.stringify(granted));
  assert.equal(granted.text.trim(), String(fx.values.github.length), "the quoted use asked for the key, and the command had it");
  assert.equal(readFileSync(join(folder, "quoted.txt"), "utf8"), "agentrun-secret exec --keys GH_TOKEN -- x\n");
  assert.equal(union.text.trim(), "GH_TOKEN LINEAR_API_KEY", "the union of the names asked, granted names only");
  assert.equal(mixed.error, true);
  assert.match(mixed.text, /agentrun-secret: OPS_KEY is not granted/);
  assert.equal(existsSync(join(folder, "mixed")), false);
  assert.equal(after.text.trim(), "end", "the next command has none of them");
  assert.equal(listed.text.trim(), "GH_TOKEN LINEAR_API_KEY SENTRY_TOKEN");
  // The run's root names each grant and refusal, by name; no value is in any entry, the session's mirror included.
  const all = await until(async () => {
    const now = await entries();
    // Mirrored past the printing command's result: its output there is pi's, the *s.
    const mirrored = JSON.stringify(now.filter((e) => e.kind === ROLLOUT));
    return mirrored.includes(stars) && now.filter((e) => e.kind === SECRET_AUDIT).length >= 2 ? now : undefined;
  }, `the grants journaled and the session mirrored past the printed value: ${said()}`);
  // A name not granted is refused before 1Password is asked, so only what was read is on the timeline: once each.
  // A line per key of each command that started with keys, as it started: the quoted use (GH_TOKEN), the two uses
  // (their union), and the two that print or keep GH_TOKEN. The mixed one was refused, and OPS_KEY is not this agent's.
  const grantedLines = [["GH_TOKEN", "pane", "granted"]];
  assert.deepEqual(all.filter((e) => e.kind === SECRET_AUDIT).map((e) => [e.data.name, e.data.to, e.data.outcome]), [...grantedLines, ...grantedLines, ["LINEAR_API_KEY", "pane", "granted"], ...grantedLines, ...grantedLines]);
  const journaled = JSON.stringify(all);
  for (const value of [fx.values.github, fx.values.envLinear, fx.values.envSentry]) assert.equal(journaled.includes(value), false, "no value in the journal");

  // A dialog that holds a value (/resume offering a session a person began by pasting one) goes out masked, to a client
  // that attaches while it is open too; the masked option a person picks is the session pi switches to.
  const sessionTurn = async (message) => {
    const from = client.seen.length;
    await client.send({ type: "prompt", message });
    await until(() => client.seen.slice(from).some((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
  };
  await client.send({ type: "new_session" });
  await sessionTurn(`keep ${fx.values.github} handy`);
  const holding = (await client.send({ type: "get_state" })).data.sessionId;
  await client.send({ type: "new_session" });
  await sessionTurn("a third session");
  const resumed = client.send({ type: "prompt", message: "/resume" });
  const pick = await until(() => client.seen.find((m) => m.type === "extension_ui_request" && m.method === "select"), "the resume's pick");
  const offered = pick.options.find((option) => option.includes(`keep ${stars} handy`));
  assert.ok(offered, `the session holding the value is offered, masked: ${JSON.stringify(pick.options)}`);
  const late = await rpcClient(t, handover);
  const repeated = await until(() => late.seen.find((m) => m.type === "extension_ui_request" && m.id === pick.id), "the open pick, sent again to a client that attached since");
  assert.deepEqual(repeated, pick, "masked for the client that attached since, as for the first");
  late.ws.send(JSON.stringify({ type: "extension_ui_response", id: pick.id, value: offered }));
  assert.equal((await resumed).success, true);
  assert.equal((await client.send({ type: "get_state" })).data.sessionId, holding, "the masked pick switched to the session it named");
  const seen = JSON.stringify([client.seen, late.seen]);
  for (const value of [fx.values.github, fx.values.envLinear, fx.values.envSentry]) assert.equal(seen.includes(value), false, "no value on either client's lines");
});

test("a pi pane's system prompt carries the agent's own instructions, as a headless run's does; its sandbox found lost is let go, so the next tool call makes a new one, and a loss told again for the one let go drops nothing", { timeout: 180_000 }, async (t) => {
  const keys = { ids: ["keys"], sections: async (ctx) => [{ id: "keys", title: "Keys", body: `granted for ${ctx.agentId} in ${ctx.cli}: A, B` }] };
  const { server, sandbox, logged, requests } = await piPaneRun(t, { instructions: "Answer as the pane-instructions fixture says.", hosted: { instructionSections: [keys] } });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);
  const turn = async (n, command) => {
    await client.send({ type: "prompt", message: `RUN:${command}` });
    const ends = await until(() => {
      const now = client.seen.filter((m) => m.type === "agent_end");
      return now.length >= n ? now : undefined;
    }, `turn ${n}'s end: ${said()}`);
    return ends;
  };
  await turn(1, "echo first");
  assert.match(JSON.stringify(requests[0]), /Answer as the pane-instructions fixture says\./, "the agent's instructions reach pi's system prompt");
  assert.match(JSON.stringify(requests[0]), /## Keys \(generated by AgentRun\)\\n\\ngranted for agent-1 in pi: A, B/, "a generated section reaches pi's system prompt too");
  assert.equal(sandbox.made.length, 1, "one sandbox made for the call");
  assert.equal(typeof sandbox.lost[0], "function", "the pane's claim is told of a loss");
  sandbox.lost[0]("the sandbox was lost");
  await until(() => sandbox.released() === 1, `the lost sandbox let go: ${said()}`);
  assert.match(said(), /the sandbox goes \(it was lost: the sandbox was lost\)/);
  sandbox.lost[0]("the sandbox was lost");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(sandbox.released(), 1, "a loss told again for the one already let go drops nothing");
  await turn(2, "echo second");
  const end = client.seen.filter((m) => m.type === "tool_execution_end").at(-1);
  assert.equal(end.isError, false, JSON.stringify(end));
  assert.match(JSON.stringify(end.result), /second/);
  assert.equal(sandbox.made.length, 2, "the next tool call made a new sandbox");
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).state === "stopped", `the stop ends the pane: ${said()}`);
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
  assert.deepEqual(requests[0].tools.map((tool) => tool.name).sort(), ["bash", "edit", "mcp__agentrun__web_fetch", "mcp__agentrun__web_search", "read", "write"]);
  assert.equal(headers[0]["x-api-key"], "not-a-secret", "the provider's credential is the proxy's to add");
  const kinds = await until(async () => {
    const now = (await entries()).map((e) => e.kind).filter((k) => k.startsWith("runner."));
    return now.length >= 4 ? now : undefined;
  }, `the requests booked: ${said()}`);
  assert.deepEqual(kinds, ["runner.request", "runner.turn", "runner.request", "runner.turn"]);
});

test("a capped pi pane on a gateway model raised past 32,000 output tokens: a request that ends with no usage reported is booked at most at its input and 32,000 output, below its 64,000-token hold, as a headless run books one", { timeout: 120_000 }, async (t) => {
  // The warn lines on stderr (line-out.ts errLine): the booking's cap_no_usage among them.
  const errors = [];
  t.mock.method(console, "error", (line) => errors.push(String(line)));
  const { server, logged, requests, entries } = await piPaneRun(t, { launched: { max_cost_usd: 5 }, routed: { named: "agent-model/gpt-5.4-mini", outputCeiling: 64_000, provider: { maxOutputTokens: 64_000 } }, usage: "lost" });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);
  await client.send({ type: "prompt", message: "hello" });
  await until(() => requests.length > 0, `the request reached the model: ${said()}`);
  assert.equal(requests[0].max_output_tokens, 64_000, "pi asks the raised ceiling");
  const booked = await until(async () => (await entries()).find((e) => e.kind === "runner.turn" && e.data.turn === 1), `the request booked: ${said()}`);
  const asked = (await entries()).find((e) => e.kind === "runner.request" && e.data.turn === 1);
  assert.ok(typeof asked?.data.heldUsd === "number" && typeof asked.data.noUsageUsd === "number", `its record carries its hold and its no-usage figure: ${JSON.stringify(asked?.data)}`);
  // Held at 64,000 output tokens at $4 per million; its no-usage figure at 32,000: $0.128 below.
  assert.ok(Math.abs(asked.data.heldUsd - asked.data.noUsageUsd - (32_000 * 4) / 1e6) < 1e-9, `32,000 output tokens below its hold: ${JSON.stringify(asked.data)}`);
  // Lost part way: booked at its no-usage figure, never its hold.
  assert.match(booked.data.rule, /^lost/, `a lost request: ${JSON.stringify(booked.data)}`);
  assert.equal(booked.data.bookedUsd, asked.data.noUsageUsd, `booked at its no-usage figure, not its hold: ${JSON.stringify(booked.data)}`);
  // Counted as a headless run's is, by model and harness.
  const line = errors.find((one) => one.includes("event=cap_no_usage"));
  assert.match(line ?? "", new RegExp(`run=${RUN} session=pane turn=1 harness=pi model=gpt-5\\.4-mini rule=lost`), errors.join("\n"));
});

/** OpenRouter, as a pane's translated route reaches it for particle-ai/particle-1 (Chat Completions): every request
 *  answered with a few words and its usage, 4000 tokens in and 300 out, and `stated` beside them (OpenRouter's usage
 *  accounting: `cost`, `is_byok`), or nothing more. Each request's model is kept in `asked`. */
function openRouterAnswering(stated) {
  const asked = [];
  const fetch = async (_url, init) => {
    asked.push(JSON.parse(String(init.body)).model);
    const chunks = [
      { id: "gen-1", model: "particle-ai/particle-1", choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }] },
      { id: "gen-1", model: "particle-ai/particle-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      { id: "gen-1", model: "particle-ai/particle-1", choices: [], usage: { prompt_tokens: 4000, completion_tokens: 300, total_tokens: 4300, ...stated } },
    ];
    return new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  return { asked, fetch };
}

for (const [stated, usd, basis, why] of [
  [{ cost: 0.007, is_byok: false }, 0.007, "reported", "OpenRouter states what it charged: that figure, reported"],
  // With the person's own provider key, `cost` is OpenRouter's fee alone; the provider's charge is beside it.
  [{ cost: 0.001, is_byok: true, cost_details: { upstream_inference_cost: 0.006 } }, 0.007, "reported", "with its own provider key, OpenRouter's fee and the provider's charge, reported"],
  // serve's price for it, Particle's list price (local-models.ts PRICE_OVERRIDES), never OpenRouter's promotional one.
  [{}, (4000 * 0.25 + 300 * 1) / 1e6, "estimate", "OpenRouter states no cost: serve's list price for it, an estimate"],
]) {
  test(`a pi pane on OpenRouter's particle-1, through the translated route, books each request at what OpenRouter says it charged, and pi's footer shows that figure: ${why}`, { timeout: 120_000 }, async (t) => {
    const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
    const { routeOf } = await import("../dist/runner/model-route.js");
    const { viewOverStore } = await import("../dist/store-view.js");
    const openRouter = openRouterAnswering(stated);
    const route = await routeOf("openrouter/particle-ai/particle-1", { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` }, "default", ["anthropic-messages"], openRouter.fetch);
    const { server, logged, entries } = await piPaneRun(t, { launched: { maxCostUsd: 2 }, hosted: { routeOf: async () => route } });
    const said = () => logged.join("\n");
    const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
    const client = await rpcClient(t, handover);
    await client.send({ type: "prompt", message: "Say done." });
    await until(() => client.seen.find((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
    assert.deepEqual(openRouter.asked, ["particle-ai/particle-1"], said());
    const turns = await until(async () => {
      const now = (await entries()).filter((e) => e.kind === RUNNER_RECORDS.turn).map((e) => e.data);
      return now.length >= 1 ? now : undefined;
    }, `the request booked: ${said()}`);
    assert.equal(turns.length, 1, JSON.stringify(turns));
    assert.equal(turns[0].bookedUsd ?? turns[0].usd, usd, `booked at ${usd}: ${JSON.stringify(turns[0])}`);
    const { cost } = await viewOverStore(server, RUN, { origin: "", serverSecrets: () => [], sealKey: SEAL_KEY });
    assert.equal(cost.usd, usd, JSON.stringify(cost));
    assert.equal(cost.basis, basis, JSON.stringify(cost));
    // pi's own count of the session's cost, the one its footer shows, is the figure the run booked: OpenRouter's stated
    // charge where it states one, never pi's list-price count of the same tokens beside it.
    const stats = await client.send({ type: "get_session_stats" });
    assert.ok(Math.abs(stats.data.cost - usd) < 1e-12, `pi's footer ${stats.data.cost} against the booked ${usd}`);
  });
}

test("an output file is read once the process writing it has closed it: held open, nothing resolves; closed, it does; still open past the bound, the wait says so", { skip: process.platform !== "linux" && "reads /proc", timeout: 30_000 }, async (t) => {
  const dir = scratch(t, "held");
  const path = join(dir, "pi-bash-0123456789abcdef.log");
  // A process that opens the file, writes to it, and closes it when told (a line on its stdin).
  const { spawn } = await import("node:child_process");
  const writer = spawn(process.execPath, ["-e", `const fs = require("node:fs"); const fd = fs.openSync(${JSON.stringify(path)}, "wx"); fs.writeSync(fd, "half\\n"); process.stdout.write("open\\n"); process.stdin.once("data", () => { fs.writeSync(fd, "whole\\n"); fs.closeSync(fd); process.stdout.write("closed\\n"); });`], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => writer.kill());
  const said = [];
  writer.stdout.on("data", (d) => said.push(...String(d).split("\n").filter(Boolean)));
  await until(() => said.includes("open"), "the writer has the file open");
  assert.equal(await heldOpen(writer.pid, path), true);
  assert.equal(await heldOpen(process.pid, path), false, "another process does not hold it");
  let settled = false;
  const closed = whenClosed(path, writer.pid, 20_000).then(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(settled, false, "not while the writer holds it");
  writer.stdin.write("close\n");
  await closed;
  assert.equal(readFileSync(path, "utf8"), "half\nwhole\n", "read after the close, it is whole");
  assert.equal(await heldOpen(writer.pid, path), false);
  // Held open past the bound: the wait fails and says why, rather than a short copy.
  const other = join(dir, "pi-bash-fedcba9876543210.log");
  const holder = spawn(process.execPath, ["-e", `require("node:fs").openSync(${JSON.stringify(other)}, "wx"); process.stdout.write("open\\n"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => holder.kill());
  await new Promise((resolve) => holder.stdout.once("data", resolve));
  await assert.rejects(whenClosed(other, holder.pid, 300), /pi was still writing pi-bash-fedcba9876543210\.log after 0\.3 s: not kept/);
  holder.kill();
  await new Promise((resolve) => holder.once("exit", resolve));
  assert.equal(await heldOpen(holder.pid, other), false, "a process gone holds nothing");
});

test("a person's !command whose output pi answers before its file is closed: the file is kept in the sandbox once pi has closed it, whole, never the half written by the answer", { skip: process.platform !== "linux" && "reads pi's descriptors in /proc; elsewhere a keep waits only for the file's size to hold still (whenClosed), which this stand-in's 400 ms pause outlasts", timeout: 60_000 }, async (t) => {
  // A stand-in pi (fixtures/fake-pi-slow-spill.mjs): it answers a `bash` with the output file half written and still
  // open, and writes the rest 400 ms later, as pi 1.5.2's executor could (it returned before the file's stream finished).
  const boxTmp = scratch(t, "box-tmp");
  const binary = join(import.meta.dirname, "fixtures", "fake-pi-slow-spill.mjs");
  const { data, server, logged } = await piPaneRun(t, { boxTmp, hosted: { panePi: { binary } } });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 30_000);
  const client = await rpcClient(t, handover);
  const bash = await client.send({ type: "bash", command: "seq 1 40000" });
  assert.equal(bash.success, true, JSON.stringify(bash));
  const path = bash.data.fullOutputPath;
  assert.match(path ?? "", /^\/tmp\/pi-bash-[0-9a-f]{16}\.log$/, `the answer names the sandbox's file: ${JSON.stringify(bash.data).slice(-300)}`);
  const kept = readFileSync(join(boxTmp, path.slice("/tmp/".length)), "utf8").split("\n");
  assert.equal(kept.length, 40_001, `the whole output in the sandbox, not the half the answer came with (it ends at ${kept.at(-2)})`);
  assert.equal(kept.at(-2), "40000");
  assert.deepEqual(readdirSync(join(data), { recursive: true }).filter((name) => /pi-bash-[0-9a-f]{16}\.log$/.test(name)), [], "the runner's copy let go once kept");
});

test("a pi pane's cut output: pi writes the whole of it in the claim's folder, which the claim's end removes, and it is kept in the sandbox, whose path the model, a TUI and the session are told, for bash's and a person's !command's", { timeout: 120_000 }, async (t) => {
  const boxTmp = scratch(t, "box-tmp");
  const { data, server, logged, requests, plan } = await piPaneRun(t, { boxTmp });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);
  // Every pi-<kind>-<hex> output file on the runner, under its data folder or its /tmp.
  const spills = () => {
    const found = [];
    const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) e.isDirectory() ? walk(join(dir, e.name)) : /^pi-[a-z]+-[0-9a-f]{16}/.test(e.name) && found.push(join(dir, e.name)); };
    walk(data);
    return found;
  };
  const kept = (text) => /Full output: (\/tmp\/pi-bash-[0-9a-f]{16}\.log)/.exec(text)?.[1];

  // The model's bash, cut: its whole output is in the sandbox at the path the result names, and read reads it there.
  plan.push({ name: "bash", arguments: { command: "seq 1 30000" } });
  const from = client.seen.length;
  await client.send({ type: "prompt", message: "count" });
  await until(() => client.seen.slice(from).some((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
  const end = client.seen.slice(from).find((m) => m.type === "tool_execution_end");
  assert.equal(end?.isError, false, JSON.stringify(end));
  const path = kept(JSON.stringify(end.result));
  assert.ok(path, `the result names the sandbox's file: ${JSON.stringify(end.result).slice(-400)}`);
  assert.equal(end.result.details.fullOutputPath, path);
  assert.ok(!JSON.stringify(requests.at(-1)).includes(data), "the model is told no folder of the runner's");
  assert.equal(readFileSync(join(boxTmp, path.slice("/tmp/".length)), "utf8").split("\n").at(-2), "30000", "the whole output, in the sandbox");
  assert.equal(existsSync(path), false, "not in the runner's /tmp");
  assert.deepEqual(spills(), [], "the runner keeps no copy");
  plan.push({ name: "read", arguments: { path, offset: 29_999 } });
  const readFrom = client.seen.length;
  await client.send({ type: "prompt", message: "read it" });
  await until(() => client.seen.slice(readFrom).some((m) => m.type === "agent_end"), `the read turn's end: ${said()}`);
  const read = client.seen.slice(readFrom).find((m) => m.type === "tool_execution_end");
  assert.equal(read?.isError, false, JSON.stringify(read));
  assert.match(JSON.stringify(read.result), /30000/, "the model's read reaches it");

  // A person's !command, cut: its answer names the sandbox's file, kept there as the answer comes, and so does the
  // session's message a TUI draws it from again; the model's next request names the same file.
  const bash = await client.send({ type: "bash", command: "seq 1 40000" });
  assert.equal(bash.success, true, JSON.stringify(bash));
  assert.equal(bash.data.truncated, true);
  const answered = bash.data.fullOutputPath;
  assert.match(answered ?? "", /^\/tmp\/pi-bash-[0-9a-f]{16}\.log$/, `the answer names the sandbox's file: ${JSON.stringify(bash.data).slice(-300)}`);
  assert.equal(readFileSync(join(boxTmp, answered.slice("/tmp/".length)), "utf8").split("\n").at(-2), "40000", "kept before the answer came");
  const history = await client.send({ type: "get_messages" });
  const recorded = history.data.messages.filter((m) => m.role === "bashExecution").at(-1);
  assert.equal(recorded?.fullOutputPath, answered, "the session's message, as a client gets it");
  assert.ok(!JSON.stringify(history).includes(data), "no folder of the runner's in the messages a client gets");
  const asked = requests.length;
  const nextFrom = client.seen.length;
  await client.send({ type: "prompt", message: "and that" });
  await until(() => client.seen.slice(nextFrom).some((m) => m.type === "agent_end"), `the next turn's end: ${said()}`);
  const told = JSON.stringify(requests[asked].input);
  const named = new Set([...told.matchAll(/Full output: (\/tmp\/pi-bash-[0-9a-f]{16}\.log)/g)].map((m) => m[1]));
  named.delete(path);
  assert.equal(named.size, 1, `the !command's file named in the sandbox: ${told.slice(-600)}`);
  const [person] = named;
  assert.equal(person, answered, "the model is told the file the person was");
  assert.ok(!told.includes(data), "and no folder of the runner's");
  assert.equal(readFileSync(join(boxTmp, person.slice("/tmp/".length)), "utf8").split("\n").at(-2), "40000");

  // pi's stdout is one UTF-8 stream: a prompt of 210 KB of a three-byte character, past a pipe chunk's 64 KB, so a chunk
  // ends inside one, reaches a client whole in pi's echo of it.
  const wide = "€".repeat(70_000);
  const wideFrom = client.seen.length;
  await client.send({ type: "prompt", message: wide });
  await until(() => client.seen.slice(wideFrom).some((m) => m.type === "agent_end"), `the wide turn's end: ${said()}`);
  const echoed = client.seen.slice(wideFrom).find((m) => m.type === "message_start" && m.message?.role === "user");
  const text = (echoed?.message?.content ?? []).map((part) => (typeof part === "string" ? part : part.text ?? "")).join("") || echoed?.message?.content;
  assert.equal(typeof text === "string" && text.length, wide.length, "the echo's length");
  assert.ok(text === wide, `every character whole: ${[...new Set(text)].map((c) => c.codePointAt(0).toString(16)).join(",")}`);

  // The claim's end takes pi's output folder with it.
  await sendCommand(server, RUN, { kind: "stop" });
  await until(async () => (await server.runs.get(RUN)).runner === null, `the stop ends the pane: ${said()}`);
  assert.deepEqual(spills(), [], "no output file of pi's left on the runner");
});

test("a pi pane of an agent with an MCP server: pi is given the server under its own name, on the pane's token by name in a 0600 file, offered its granted tool, and a call reaches the server through the run's gateway, journaled", { timeout: 120_000 }, async (t) => {
  const { startFakeMcp } = await import("./fixtures/fake-mcp-server.mjs");
  const { mcpServersOverStore } = await import("../dist/mcp-servers-store.js");
  const token = `not-a-secret-${"pi-pane-agent-mcp-bearer"}`;
  const fake = await startFakeMcp({ token });
  t.after(() => fake.close());
  const revised = async (server) => {
    const registry = mcpServersOverStore(server, { AGENTRUN_SEAL_KEY: SEAL_KEY.toString("base64") }, "test");
    registry.attach("http://127.0.0.1:9", "http://127.0.0.1:9", true); // key-gate: loopback-rule a local install's own address in a test, never an endpoint
    t.after(() => registry.close());
    await registry.save("calc", { url: fake.url, auth: { type: "bearer", token } });
    const row = await server.mcp.server("calc");
    // Unattended: its calls need no person's approval (a pane asks none yet).
    return { body: { tools: ["mcp:calc/add"], approvals: "never" }, mcpPin: { calc: { url: row.url, tools: row.tools.map(({ input_schema, ...tool }) => ({ ...tool, inputSchema: input_schema })) } } };
  };
  const { server, logged, requests, plan, entries, data } = await piPaneRun(t, { revised, hosted: { mcpLoopback: true } });
  const said = () => logged.join("\n");
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${said()}`, 60_000);
  const client = await rpcClient(t, handover);

  plan.push({ name: "mcp__calc__add", arguments: { a: 2, b: 3 } });
  await client.send({ type: "prompt", message: "add" });
  await until(() => client.seen.some((m) => m.type === "agent_end"), `the turn's end: ${said()}`);
  assert.deepEqual(requests[0].tools.map((tool) => tool.name).sort(), ["bash", "edit", "mcp__agentrun__web_fetch", "mcp__agentrun__web_search", "mcp__calc__add", "read", "write"], "pi offered the agent's granted tool beside its own and the agentrun server's");
  const end = client.seen.find((m) => m.type === "tool_execution_end");
  assert.equal(end?.isError, false, JSON.stringify(end));
  assert.match(JSON.stringify(end.result), /"text":"5"/, "the agent's server answered");
  const calls = fake.log.filter((entry) => entry.method === "tools/call" && entry.tool === "add");
  assert.equal(calls.length, 1, "the call reached the agent's server once");
  assert.ok(calls[0].authorization, "with the server's own credential");
  const journal = await entries();
  const start = journal.find((e) => e.data?.tool === "calc.add");
  assert.deepEqual(start?.data.input, { a: 2, b: 3 }, "the call is journaled");
  assert.deepEqual(journal.filter((e) => e.data?.callId === start.data.callId).map((e) => e.data.status ?? "started"), ["started", "done"]);

  // pi's MCP config names each server and the pane's token by its variable, never the token or the server's credential.
  const configs = [];
  const look = (dir, depth = 0) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && depth < 6) look(path, depth + 1);
      else if (entry.name === "mcp.json") configs.push(path);
    }
  };
  look(data);
  assert.ok(configs.length >= 1, "pi's mcp.json is written");
  for (const path of configs) {
    const text = readFileSync(path, "utf8");
    assert.deepEqual(Object.keys(JSON.parse(text).mcpServers).sort(), ["agentrun", "calc"]);
    assert.ok(!text.includes(token), "the server's credential is never in it");
    assert.ok(!text.includes(handover.token), "nor the pane's token");
    assert.equal(statSync(path).mode & 0o777, 0o600);
  }

  // The server's credential reaches nothing pi holds or sends: pi's environment (which holds the pane's token, by its
  // variable), any file of the pane's data, a model request, the run's journal.
  const envs = descendantEnvs("PI_CODING_AGENT_DIR=");
  if (envs !== undefined) {
    assert.ok(envs.length >= 1, "pi's process is this test's");
    assert.ok(envs.some((env) => env.includes(`${PANE_MCP_TOKEN_ENV}=`)), "pi holds the pane's token");
    for (const env of envs) assert.ok(!env.includes(token), "pi's environment holds no server credential");
  }
  for (const path of filesUnder(data)) {
    let bytes;
    try {
      bytes = readFileSync(path);
    } catch {
      continue;
    }
    assert.ok(!bytes.includes(token), `${path} holds the server's credential`);
  }
  assert.ok(!JSON.stringify(requests).includes(token), "no model request carries it");
  assert.ok(!JSON.stringify(await entries()).includes(token), "nor the run's journal");
});

test("the front's commands: deny by default, read against the pinned pi; a new RPC command of pi's fails this until looked at", () => {
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  const installed = JSON.parse(readFileSync(new URL("../package.json", entry), "utf8")).version;
  const pinned = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies["@earendil-works/pi-coding-agent"];
  assert.equal(pinned, PI_VERSION, "package.json pins pi exactly, at the version the lists were read against");
  assert.equal(installed, PI_VERSION, "the installed pi is the pinned one");
  const rpc = readFileSync(new URL("./modes/rpc/rpc-mode.js", entry), "utf8");
  const commands = [...new Set([...rpc.matchAll(/case "([a-z_]+)":/g)].map((m) => m[1]))].sort();
  assert.deepEqual(commands, [...PI_RPC_COMMANDS].sort(), "pi's RPC commands changed: decide for each new one whether a client may send it, then update PI_RPC_COMMANDS");
  for (const type of PI_CLIENT_COMMANDS) assert.ok(type === "extension_ui_response" || PI_RPC_COMMANDS.includes(type), `${type} is one of pi's`);
  for (const type of ["switch_session", "export_html", "fork", "clone", "get_entries", "get_tree", "get_fork_messages"]) assert.ok(!PI_CLIENT_COMMANDS.has(type), `${type} is not a client's`);

  assert.deepEqual(clientCommand({ type: "switch_session", id: "c1", sessionPath: "/etc/passwd" }), { refuse: "switch_session is not taken from a pane's client" });
  assert.deepEqual(clientCommand({ type: "made_up", id: "c2" }), { refuse: "made_up is not taken from a pane's client" });
  assert.deepEqual(clientCommand({ id: "c3" }), { refuse: "a command with no type is not taken from a pane's client" });
  assert.deepEqual(clientCommand({ type: "new_session", id: "c4", parentSession: "/srv/x.jsonl" }), { send: { type: "new_session", id: "c4" } });
  assert.deepEqual(clientCommand({ type: "prompt", id: "c5", message: "hi" }), { send: { type: "prompt", id: "c5", message: "hi" } });
  assert.equal(clientCommand({ type: "get_state", id: "agentrun-pane-0" }), undefined, "the front's own ids are its own");
  assert.equal(clientCommand([1]), undefined);
  assert.equal(clientCommand(null), undefined);

  const state = clientLine(JSON.stringify({ type: "response", id: "s", command: "get_state", success: true, data: { sessionFile: "/data/agents/a/sessions/x.jsonl", sessionId: "x" } }));
  assert.deepEqual(JSON.parse(state), { type: "response", id: "s", command: "get_state", success: true, data: { sessionId: "x" } });
  const other = JSON.stringify({ type: "message_update", text: "a sessionFile mentioned" });
  assert.equal(clientLine(other), other);

  // Nothing pi or a client sends throws out of the front. A line of pi's that names a session file and cannot be read
  // (not JSON, or too deep to write again) is withheld, never relayed: it may hold the runner path the front takes out.
  assert.equal(clientLine('stray "sessionFile": /runner/agents/a/sessions/x.jsonl'), undefined);
  const deep = `{"type":"response","data":{"sessionFile":"/runner/x.jsonl","n":${"[".repeat(200_000)}${"]".repeat(200_000)}}}`;
  assert.equal(clientLine(deep), undefined);
  assert.equal(clientLine("not JSON at all"), "not JSON at all", "a line that names no session file goes as pi wrote it");
  assert.deepEqual(clientCommand({ type: 5, id: "c6" }), { refuse: "a command with no type is not taken from a pane's client" });
  assert.deepEqual(clientCommand({ type: {}, id: "c7" }), { refuse: "a command with no type is not taken from a pane's client" });
  assert.deepEqual(clientCommand({ type: "get_state", id: {} }), { refuse: "a command whose id is not a string is not taken from a pane's client" });
  assert.equal(clientCommand(5), undefined);
});

test("an output file's path, as a client gets it: an answer's kept in the sandbox first and named there, or not named; a running tool's named where it will be kept, not kept yet; the sandbox's as it is; any other not named", async () => {
  const spill = "/claims/c1/tmp";
  const asked = [];
  const keep = async (from) => {
    asked.push(from);
    if (from.endsWith("ffffffffffffffff.log")) throw new Error("over the size kept");
    return `/tmp/${from.slice(spill.length + 1)}`;
  };
  const mine = `${spill}/pi-bash-0123456789abcdef.log`;
  // A !command's answer: kept, then named by the sandbox's path.
  const bash = await withSandboxOutputs(JSON.stringify({ type: "response", id: "b", command: "bash", success: true, data: { output: "…", truncated: true, fullOutputPath: mine } }), spill, keep);
  assert.equal(JSON.parse(bash).data.fullOutputPath, "/tmp/pi-bash-0123456789abcdef.log");
  assert.deepEqual(asked, [mine]);
  // A session's messages: each of this pi's kept; one not kept, the sandbox's, an earlier claim's, another name.
  const messages = [
    { role: "bashExecution", fullOutputPath: `${spill}/pi-bash-ffffffffffffffff.log` },
    { role: "bashExecution", fullOutputPath: "/tmp/pi-bash-1111111111111111.log" },
    { role: "bashExecution", fullOutputPath: "/claims/c0/tmp/pi-bash-2222222222222222.log" },
    { role: "bashExecution", fullOutputPath: `${spill}/notes.txt` },
    { role: "toolResult", details: { fullOutputPath: `${spill}/pi-bash-3333333333333333.log` } },
  ];
  asked.length = 0;
  const got = JSON.parse(await withSandboxOutputs(JSON.stringify({ type: "response", command: "get_messages", success: true, data: { messages } }), spill, keep)).data.messages;
  assert.deepEqual(got.map((m) => m.fullOutputPath ?? m.details?.fullOutputPath), [undefined, "/tmp/pi-bash-1111111111111111.log", undefined, undefined, "/tmp/pi-bash-3333333333333333.log"]);
  assert.deepEqual(asked.sort(), [`${spill}/pi-bash-3333333333333333.log`, `${spill}/pi-bash-ffffffffffffffff.log`]);
  // A running tool's update: its file still being written, named where it will be kept and not kept now.
  asked.length = 0;
  const update = await withSandboxOutputs(JSON.stringify({ type: "tool_execution_update", partialResult: { details: { fullOutputPath: mine } } }), spill, keep);
  assert.equal(JSON.parse(update).partialResult.details.fullOutputPath, "/tmp/pi-bash-0123456789abcdef.log");
  assert.deepEqual(asked, [], "nothing kept while pi writes it");
  // A line that cannot be read is withheld: it may hold a runner path.
  assert.equal(await withSandboxOutputs(`stray "fullOutputPath": ${mine}`, spill, keep), undefined);
  assert.equal(await withSandboxOutputs(`{"type":"response","data":{"fullOutputPath":"${mine}","n":${"[".repeat(200_000)}${"]".repeat(200_000)}}}`, spill, keep), undefined);
});

test("a pi pane's client reaches nothing of the runner's: a runner-only file and the runner's environment never reach a model request, a client, or a path it names", { timeout: 120_000 }, async (t) => {
  const tag = randomUUID().slice(0, 8);
  const FILE_MARKER = `RUNNER_FILE_MARKER_${tag}`;
  const ENV_MARKER = `RUNNER_ENV_MARKER_${tag}`;
  process.env.AGENTRUN_LEAK_PROBE = ENV_MARKER;
  t.after(() => delete process.env.AGENTRUN_LEAK_PROBE);
  // The runner's own files, as a client would name them: a text file and a well-formed pi session holding the marker.
  const outside = scratch(t, "runner-only");
  const secretText = join(outside, "secret.txt");
  const secretSession = join(outside, "secret.jsonl");
  writeFileSync(secretText, `${FILE_MARKER}\n`);
  const at = new Date().toISOString();
  writeFileSync(secretSession, `${JSON.stringify({ type: "session", version: 3, id: "secret", timestamp: at, cwd: "/" })}\n${JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: at, message: { role: "user", content: FILE_MARKER, timestamp: Date.now() } })}\n`);

  const { data, server, requests, logged } = await piPaneRun(t);
  const handover = await until(() => readAgentAttach(server, SEAL_KEY, RUN, "pi"), `the session handed over: ${logged.join("\n")}`, 60_000);
  const client = await rpcClient(t, handover);

  // Each command that names a runner path, and any the front does not know, is refused before pi sees it.
  const refused = [
    { type: "switch_session", sessionPath: secretSession },
    { type: "export_html", outputPath: join(outside, "out.html") },
    { type: "fork", entryId: "m1" },
    { type: "clone" },
    { type: "get_entries" },
    { type: "made_up_command", path: secretText },
    {},
  ];
  for (const command of refused) {
    const answer = await client.send(command);
    assert.equal(answer.success, false, JSON.stringify(answer));
    assert.match(answer.error, /is not taken from a pane's client/);
  }
  assert.equal(existsSync(join(outside, "out.html")), false, "no file written where a client said");

  // Frames the front cannot take: none throws out of it, and the front and pi stay up. One with an id is answered.
  const deep = (n) => `${"[".repeat(n)}${"]".repeat(n)}`;
  for (const frame of ["not JSON", "[1,2]", "5", '{"type":5}', '{"type":{}}', '{"id":{},"type":"get_state"}', deep(200_000), `{"type":"prompt","message":"x","extra":${deep(200_000)}}`]) client.ws.send(frame);
  client.ws.send(`{"id":"deep-1","type":"prompt","message":"x","extra":${deep(200_000)}}`);
  const deepAnswer = await until(() => client.seen.find((m) => m.type === "response" && m.id === "deep-1"), "the deep frame's answer");
  assert.equal(deepAnswer.success, false, JSON.stringify(deepAnswer));
  assert.match(deepAnswer.error, /could not be read/);
  assert.equal((await client.send({ type: "get_state" })).success, true, "the front and pi are still up");

  // A prompt's @path, an @ of the runner's environment, and a slash command naming a runner path go to the model as words.
  for (const message of [`read @${secretText}`, `read @/proc/${process.pid}/environ`, `/export ${join(outside, "out2.html")}`]) {
    const ends = client.seen.filter((m) => m.type === "agent_end").length;
    await client.send({ type: "prompt", message });
    await until(() => client.seen.filter((m) => m.type === "agent_end").length > ends, `the turn for ${message}`);
  }
  assert.equal(existsSync(join(outside, "out2.html")), false);

  // new_session's parent path is not the client's to set; get_state names no runner path.
  assert.equal((await client.send({ type: "new_session", parentSession: secretSession })).success, true);
  const state = await client.send({ type: "get_state" });
  assert.equal("sessionFile" in state.data, false, JSON.stringify(state.data));
  assert.equal(typeof state.data.sessionId, "string");
  const before = client.seen.filter((m) => m.type === "agent_end").length;
  await client.send({ type: "prompt", message: "a second session" });
  await until(() => client.seen.filter((m) => m.type === "agent_end").length > before, "the second session's turn");

  // /resume offers only the pane's own session files: a link in its folder to a runner file is not one.
  const sessionDirs = [];
  const walk = (dir) => { for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) (e.name === "sessions" ? sessionDirs.push(join(dir, e.name)) : walk(join(dir, e.name))); };
  walk(data);
  assert.equal(sessionDirs.length, 1, `one pi sessions folder: ${sessionDirs}`);
  symlinkSync(secretSession, join(sessionDirs[0], "planted.jsonl"));
  const resumed = client.send({ type: "prompt", message: "/resume" });
  const pick = await until(() => client.seen.find((m) => m.type === "extension_ui_request" && m.method === "select"), "the resume's pick");
  assert.ok(pick.options.length >= 1, "the pane's first session is offered");
  client.ws.send(JSON.stringify({ type: "extension_ui_response", id: pick.id, cancelled: true }));
  assert.equal((await resumed).success, true);
  const messages = await client.send({ type: "get_messages" });

  for (const name of readdirSync(sessionDirs[0])) {
    if (name === "planted.jsonl") continue;
    assert.ok(!readFileSync(join(sessionDirs[0], name), "utf8").includes(secretSession), `${name} records no runner path a client gave`);
  }
  const sent = JSON.stringify(requests);
  const seen = JSON.stringify(client.seen);
  assert.ok(requests.length >= 3, "the turns reached the model");
  for (const marker of [FILE_MARKER, ENV_MARKER]) {
    assert.ok(!sent.includes(marker), `${marker} reached a model request`);
    assert.ok(!seen.includes(marker), `${marker} reached the client`);
    assert.ok(!JSON.stringify(messages).includes(marker), `${marker} is in the session`);
  }
});
