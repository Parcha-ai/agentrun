// A Claude Code pane's session (runner/claude-attach.ts): the pinned Claude Code CLI, whole, under the pane's terminal
// host, its model requests through the run's model proxy under claude-agent's policy, its Bash run in the sandbox through
// its shell prefix (pane-sh.ts) and the session's tool bridge, its files through its own MCP server's sandbox tools; a
// person's terminal attached through the host's wire (lib/pty-pane.mjs in packages/agentrun).
//
// The real pinned CLI runs (skipped where it is not installed; AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY=1 fails instead), the
// model is a scripted Anthropic API on loopback, and the sandbox the stand-in whose process calls run on this machine over
// a folder bound at /workspace. Nothing leaves this machine.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeAgentExecutable, verifyClaudeAgentCli } from "@parcha/agentrun-harness-claude";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { WebSocket } from "ws";
import { endsWith } from "./fixtures/endings.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { startClaudeAttach, claudeCompactEnv, claudePanePolicy, CLAUDE_PANE_STRUCTURED_BETA, latestConversation, CLAUDE_PANE_BUILTINS, CLAUDE_PANE_BETA, PANE_SH, RUNNER_CWD_ENV, claudeOffered, claudePaneBuiltins, claudeSubagentEnv, claudeMcpConfig, claudeHomeFiles, claudeJailed, claudeBinOf } = await import("../dist/runner/claude-attach.js");
const { linkScript } = await import("../dist/workspace/folder-link.js");
const { claudeProjectFolder, claudeDriver, paneDriverOf, claudeMcpOf, claudeCwd, claudeResumeOf, ROLLOUT: claudeDriverRollout } = await import("../dist/runner/pane-drivers.js");
const { runTops } = await import("../dist/runner/run-child-host.js");
const { boxCwdOf, RUNNER_CWD_ENV: PREFIX_CWD_ENV } = await import("../dist/runner/pane-sh.js");
const { SANDBOX_MCP } = await import("../dist/runner/pty-pane.js");
const { MCP_SERVER_NAME } = await import("../dist/tool-names.js");
const { CLAUDE_CLI } = await import("../dist/attach-clis.js");
const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");

const MODEL = "claude-sonnet-5-5";
const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === "1";
const JAIL = process.env.AGENTRUN_PANE_JAIL;
const STAND_IN_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
const cli = claudeAgentExecutable();
const checked = cli ? verifyClaudeAgentCli(cli) : undefined;
const problem = !cli ? "no pinned Claude Code CLI on this machine" : checked instanceof Error ? checked.message : undefined;
const skip = problem && !required ? problem : false;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  endsWith(t, () => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function until(check, what, ms = 60_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const RUN = { agentId: "agt_1", runId: "run_1" };

/** The proxy's peer check enforced for test `t`, where it can be (Linux's /proc): whether it is. */
function enforcePeers(t) {
  if (process.platform !== "linux") return false;
  const before = process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK;
  process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "enforce";
  endsWith(t, () => (before === undefined ? delete process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK : (process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = before)));
  return true;
}

test("Claude Code's working directory is in a folder the run's own slot owns (its uid's, under uid isolation) and the same at every claim of the run", () => {
  const host = { data: "/srv/data" };
  const cwd = claudeCwd(host, RUN);
  assert.ok(runTops("/srv/data", RUN.agentId, RUN.runId).some((top) => cwd.startsWith(`${top}/`)), `${cwd} is beneath the run's own folders`);
  assert.equal(claudeCwd(host, RUN), cwd, "the same at the next claim");
  assert.notEqual(claudeCwd(host, { ...RUN, runId: "run_2" }), cwd, "another run's is its own");
  assert.equal(claudeCwd({ data: "/srv/data", paneClaude: { cwd: "/elsewhere" } }, RUN), "/elsewhere");
});

test("a wake goes on with the conversation written last, a subagent's file its parent's", () => {
  const rollout = (path) => ({ kind: claudeDriverRollout, data: { path } });
  const restored = new Map([["a.jsonl", 10], ["b.jsonl", 20], ["b/subagents/agent-1.jsonl", 5]]);
  assert.equal(claudeResumeOf([rollout("b.jsonl"), rollout("a.jsonl")], restored), "a");
  assert.equal(claudeResumeOf([rollout("a.jsonl"), rollout("b.jsonl"), rollout("b/subagents/agent-1.jsonl")], restored), "b", "a subagent wrote last: its parent's");
  assert.equal(claudeResumeOf([rollout("b.jsonl"), rollout("a.jsonl"), rollout("b/subagents/agent-1.jsonl")], restored), "b");
  assert.equal(claudeResumeOf([rollout("a.jsonl"), rollout("c/subagents/agent-2.jsonl")], restored), "a", "a subagent whose parent was not restored: the last that was");
  assert.equal(claudeResumeOf([rollout("gone.jsonl")], restored), undefined);
  assert.equal(claudeResumeOf([], restored), undefined);
});

test("a Claude Code pane: its CLI's words, its driver, its conversations' folder and the sandbox's paths", () => {
  assert.equal(CLAUDE_CLI, "claude");
  assert.equal(paneDriverOf("claude"), claudeDriver);
  assert.equal(claudeProjectFolder("/srv/data/pane-workspace"), join(".claude", "projects", "-srv-data-pane-workspace"));
  assert.equal(claudeDriver.sessionsOf({ data: "/srv/data" }, RUN), claudeProjectFolder(claudeCwd({ data: "/srv/data" }, RUN)));
  assert.equal(claudeDriver.keep("abc.jsonl"), true);
  assert.equal(claudeDriver.keep("abc/tool-results/out.txt"), false);
  assert.equal(boxCwdOf("/srv/data/pane-workspace", "/srv/data/pane-workspace"), "/workspace");
  assert.equal(boxCwdOf("/srv/data/pane-workspace/src", "/srv/data/pane-workspace"), "/workspace/src");
  assert.equal(boxCwdOf("/elsewhere", "/srv/data/pane-workspace"), "/workspace");
  assert.equal(RUNNER_CWD_ENV, PREFIX_CWD_ENV, "the prefix reads the working directory the pane sets");
  assert.equal(PANE_SH, fileURLToPath(new URL("../dist/runner/pane-sh.js", import.meta.url)), "the prefix's program is the package's own dist/runner/pane-sh.js");
  assert.equal(linkScript("/workspace"), "");
  assert.match(linkScript("/srv/it's"), /ln -sn \/workspace '\/srv\/it'\\''s'/);
});

test("a Claude pane on a translated route (a Claude model through OpenRouter) answers Claude Code as Messages does: a request with no stream whole, as JSON, never the stream the translation writes", async () => {
  // The translation streams every answer, whatever the request asked (model-route.ts messagesFetch).
  const sse = (text) => `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "anthropic/claude-opus-5.5", content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n`
    + `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`
    + `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n`
    + `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`
    + `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } })}\n\n`
    + `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
  const translated = { model: "anthropic/claude-opus-5.5", named: "openrouter/anthropic/claude-opus-5.5", price: () => 0, provider: { api: "anthropic-messages", origin: "https://model-route.invalid", credential: () => "model-route" }, fetch: async () => new Response(sse("a title"), { status: 200, headers: { "content-type": "text/event-stream" } }) };
  const host = { env: {}, routeOf: async () => translated };
  const { model } = await claudeDriver.model({ launch: {}, revisionModel: undefined, env: {}, host, redact: (text) => text });
  const ask = (stream) => model.route.fetch("https://model-route.invalid/v1/messages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: translated.model, max_tokens: 100, messages: [{ role: "user", content: "hi" }], ...(stream ? { stream: true } : {}) }) });
  const whole = await ask(false);
  assert.match(whole.headers.get("content-type") ?? "", /application\/json/, "a request with no stream is answered whole");
  const read = await whole.json();
  assert.deepEqual([read.type, read.content?.[0]?.text], ["message", "a title"], JSON.stringify(read));
  const streamed = await ask(true);
  assert.match(streamed.headers.get("content-type") ?? "", /text\/event-stream/, "a streamed request still streams");
  await streamed.text();
  const counted = await model.route.fetch("https://model-route.invalid/v1/messages/count_tokens", { method: "POST", body: JSON.stringify({ model: translated.model, messages: [{ role: "user", content: "hi" }] }) });
  assert.equal(typeof (await counted.json()).input_tokens, "number", "a token count is answered here, never run as a chat");
  const direct = { model: MODEL, price: () => 0, provider: { api: "anthropic-messages", origin: "https://api.anthropic.com", credential: () => "k" } };
  const onAnthropic = await claudeDriver.model({ launch: {}, revisionModel: undefined, env: {}, host: { env: {}, routeOf: async () => direct }, redact: (text) => text });
  assert.equal(onAnthropic.model.route.fetch, undefined, "a route on Anthropic's own API keeps the network");
});

test("a Claude pane's proxy takes the betas the pinned CLI's terminal UI sends (its structured side requests' among them) and still refuses any other", async () => {
  const policy = await claudePanePolicy({ model: MODEL, provider: { origin: "http://127.0.0.1:9", credential: () => "k", auth: "x-api-key" } }, ["Bash"]);
  assert.equal(CLAUDE_PANE_STRUCTURED_BETA, "structured-outputs-2025-12-15");
  for (const beta of ["claude-code-20250219", CLAUDE_PANE_BETA, CLAUDE_PANE_STRUCTURED_BETA, `claude-code-20250219,${CLAUDE_PANE_STRUCTURED_BETA}`]) assert.equal(policy.header("anthropic-beta", beta), beta, beta);
  assert.throws(() => policy.header("anthropic-beta", "files-api-2025-04-14"), /not one the pinned CLI sends/);
});

test("a Claude pane's proxy takes the beta the pinned CLI adds when it asks again after a model's refusal, so its retry is not refused as a sign-in failure", async () => {
  const policy = await claudePanePolicy({ model: MODEL, provider: { origin: "http://127.0.0.1:9", credential: () => "k", auth: "x-api-key" } }, ["Bash"]);
  // Recorded behind the run's proxy (CLI 2.1.355): the request after a `stop_reason: "refusal"`, which the CLI sends
  // "continuing once with that noted"; refused, it reads the 403 as "Please run /login".
  const retry = `claude-code-20250219,interleaved-thinking-2025-05-14,${CLAUDE_PANE_BETA},fallback-credit-2026-06-01`;
  assert.equal(policy.header("anthropic-beta", retry), retry);
  assert.throws(() => policy.header("anthropic-beta", `${retry},server-side-fallback-2026-06-01`), /not one the pinned CLI sends/, "the fallback to another model stays refused");
});

test("a Claude pane honours its sub-agents setting: off drops Agent from its --tools and its proxy's offer; on keeps it and bounds the pinned CLI's depth and concurrency", async () => {
  const off = { enabled: false, maxDepth: 1, maxThreads: 4 };
  const on = { enabled: true, maxDepth: 1, maxThreads: 3 };
  assert.deepEqual(claudePaneBuiltins(undefined), CLAUDE_PANE_BUILTINS, "no setting: as before it");
  assert.deepEqual(claudePaneBuiltins(on), CLAUDE_PANE_BUILTINS);
  assert.deepEqual(claudePaneBuiltins(off), CLAUDE_PANE_BUILTINS.filter((tool) => tool !== "Agent"));
  assert.ok(CLAUDE_PANE_BUILTINS.includes("Agent") && !claudePaneBuiltins(off).includes("Agent"));
  assert.ok(!claudeOffered(["read"], "sandbox", undefined, claudePaneBuiltins(off)).includes("Agent"));
  assert.deepEqual(claudeSubagentEnv(on), { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1", CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "3" });
  assert.deepEqual(claudeSubagentEnv(off), {}, "off: no Agent to bound");
  assert.deepEqual(claudeSubagentEnv(undefined), {});
  const sent = (offered) => ({ model: MODEL, max_tokens: 100, messages: [{ role: "user", content: "hi" }], tools: ["Bash", "Agent"].map((name) => ({ name, description: name, input_schema: { type: "object" } })) });
  const kept = async (subagents) => {
    const offered = claudeOffered(["read"], "sandbox", undefined, claudePaneBuiltins(subagents));
    const policy = await claudePanePolicy({ model: MODEL, provider: { origin: "http://127.0.0.1:9", credential: () => "k", auth: "x-api-key" } }, offered);
    const out = await policy.apply(sent(offered), { method: "POST", path: "/v1/messages" }, {});
    return out.tools.map((tool) => tool.name);
  };
  assert.deepEqual(await kept(on), ["Bash", "Agent"]);
  assert.deepEqual(await kept(off), ["Bash"], "the proxy never offers the model an Agent the CLI was not given");
});

test("the session's file server has a name no agent's MCP server can take, so an agent's server named `sandbox` sits beside it and never replaces it", () => {
  assert.ok(!MCP_SERVER_NAME.test(SANDBOX_MCP), `${SANDBOX_MCP} is no name a saved MCP server can have`);
  const mcp = { name: "agentrun", url: "http://127.0.0.1:4100/mcp", token: "pane-token", tools: ["web_search"], servers: [{ name: "sandbox", url: "http://127.0.0.1:4100/mcp/sandbox", tools: ["read"] }] };
  const config = claudeMcpConfig({ name: SANDBOX_MCP, url: "http://127.0.0.1:4200/mcp", token: "files-token" }, mcp);
  assert.deepEqual(config.mcpServers[SANDBOX_MCP], { type: "http", url: "http://127.0.0.1:4200/mcp", headers: { Authorization: "Bearer files-token" } }, "the session's file server, on its own token");
  assert.equal(config.mcpServers.sandbox.url, "http://127.0.0.1:4100/mcp/sandbox", "the agent's server, beside it");
  const offered = claudeOffered(["read", "write", "edit"], SANDBOX_MCP, mcp);
  for (const tool of ["read", "write", "edit"]) assert.ok(offered.includes(`mcp__${SANDBOX_MCP}__${tool}`), tool);
  assert.ok(offered.includes("mcp__sandbox__read"), "the agent's own tool, by its own server's name");
});

test("a Claude pane of an agent with its own MCP server: the driver hands it on, the policy offers its granted tool, its settings allow it, and its MCP config names it on the pane's token", async (t) => {
  const handle = { name: "agentrun", url: "http://127.0.0.1:4100/mcp", token: "pane-token", tokenEnv: "AGENTRUN_MCP_TOKEN", tools: ["web_search"], timeoutSec: 600, servers: [{ name: "calc", url: "http://127.0.0.1:4100/mcp/calc", tools: ["add"] }] };
  const mcp = claudeMcpOf(handle);
  assert.deepEqual(mcp.servers, handle.servers, "the driver hands the agent's servers on");
  const offered = claudeOffered(["read"], "sandbox", mcp);
  assert.ok(offered.includes("mcp__calc__add"), "the granted tool is offered");
  assert.ok(offered.includes("mcp__agentrun__web_search") && offered.includes("mcp__sandbox__read"));
  assert.ok(!claudeOffered(["read"], "sandbox", { ...mcp, servers: [] }).includes("mcp__calc__add"), "no server, no tool");
  const config = claudeMcpConfig({ name: "sandbox", url: "http://127.0.0.1:4200/mcp", token: "sandbox-token" }, mcp);
  assert.deepEqual(Object.keys(config.mcpServers), ["sandbox", "agentrun", "calc"]);
  assert.deepEqual(config.mcpServers.calc, { type: "http", url: "http://127.0.0.1:4100/mcp/calc", headers: { Authorization: "Bearer pane-token" } });
  const home = mkdtempSync(join(tmpdir(), "claude-home-"));
  endsWith(t, () => rmSync(home, { recursive: true, force: true }));
  await claudeHomeFiles(home, "/srv/data/pane-workspace", ["sandbox", "agentrun", "calc"]);
  assert.ok(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")).permissions.allow.includes("mcp__calc"));
  assert.deepEqual(claudeJailed({ binary: process.execPath, home, cwd: "/srv/data/pane-workspace", dir: "/srv/data/pane/1/private", mcp }).connect, [4100], "its port, once");
});

test("a Claude pane summarises at 400K tokens, a model that is not Claude at 200K, and neither past a price step", () => {
  for (const model of ["claude-opus-5-6", "claude-haiku-4-5", "anthropic/claude-sonnet-5.5"]) assert.deepEqual(claudeCompactEnv(model), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "400000" }, model);
  for (const model of ["moonshotai/kimi-k3", "z-ai/glm-5", "not-claude-1"]) assert.deepEqual(claudeCompactEnv(model), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" }, model);
  assert.deepEqual(claudeCompactEnv("claude-haiku-5-5", { tiers: [{ inputTokensAbove: 100_000 }] }), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" });
});

// The pinned CLI reads OpenRouter's "anthropic/claude-opus-5.5" as its Opus 5 entry (the dot ends its match): its
// header says "Opus 5" and it asks at Opus 5's default effort. Its own id mapped to the route's, it reads Opus 5.5 and
// still sends the route's id.
for (const [model, overrides] of [
  ["anthropic/claude-opus-5.5", { "claude-opus-5-5": "anthropic/claude-opus-5.5" }],
  ["anthropic/claude-sonnet-5.5", { "claude-sonnet-5-5": "anthropic/claude-sonnet-5.5" }],
  ["claude-opus-5.5", { "claude-opus-5-5": "claude-opus-5.5" }],
  ["claude-opus-5-5", undefined],
  ["anthropic/claude-opus-5", { "claude-opus-5": "anthropic/claude-opus-5" }],
  ["z-ai/glm-5", undefined],
  [undefined, undefined],
]) {
  test(`Claude Code's settings name the model it is given by its own id: ${model}`, async (t) => {
    const home = scratch(t, "claude-model-home");
    await claudeHomeFiles(home, "/srv/data/pane-workspace", ["sandbox"], model);
    assert.deepEqual(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")).modelOverrides, overrides);
  });
}

test("the pinned Claude Code on an OpenRouter-named model runs it as that model: its header names it, it asks at that model's default effort, and every request carries the route's id, none refused", { skip, timeout: 240_000 }, async (t) => {
  const ROUTED = "anthropic/claude-opus-5.5";
  const base = scratch(t, "claude-pane-routed");
  const model = await fakeAnthropic({ reply: () => ({ text: "PONG-ROUTED" }) });
  endsWith(t, () => model.close());
  const booked = [];
  const lines = [];
  const handed = [];
  const root = scratch(t, "claude-routed-box");
  const computer = realProcesses(fakeComputer(root), root);
  // The proxy refuses the key from any process but the terminals' CLIs, as in the test below.
  enforcePeers(t);
  const session = await startClaudeAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-claude-routed",
    makeBox: async () => ({ client: computer.client, release: async () => undefined }),
    home: join(base, "claude-home"),
    cwd: join(base, "pane-workspace"),
    dir: join(base, "private"),
    route: { provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" }, model: ROUTED },
    hooks: { beforeRequest: async (request) => (booked.push(request.model), {}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary: cli,
    path: process.env.PATH,
    outputTokens: 8_000,
    ...(JAIL ? { jail: JAIL } : {}),
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  let written = "";
  let input;
  const term = { columns: 120, rows: 40, start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (written += Buffer.from(bytes).toString("utf8")) };
  const over = Promise.withResolvers();
  endsWith(t, () => over.resolve("test over"));
  runPtyPane({ url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200, ended: over.promise });
  await until(() => /accept edits on/.test(written), "Claude Code's prompt", 60_000);
  const plain = () => written.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.match(plain(), /Opus 5\.5 · /, "its header names Opus 5.5");
  assert.doesNotMatch(plain(), /Opus 5 · /, "never Opus 5");
  for (const ch of "Say pong") input(Buffer.from(ch, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  input(Buffer.from("\r", "utf8"));
  await until(() => written.includes("PONG-ROUTED"), "the answer on the screen", 120_000);
  const sent = model.messages();
  assert.ok(sent.length > 0 && sent.every((r) => r.body.model === ROUTED && r.status === 200), JSON.stringify(sent.map((r) => [r.body.model, r.status, r.refused])));
  const effortOf = (r) => r.body.output_config?.effort ?? r.body.effort;
  const answer = sent.filter((r) => r.tools.length > 0).at(-1);
  assert.equal(effortOf(answer), "medium", "Opus 5.5's default effort, not Opus 5's high");
  // A request without the session's key from another process that found the proxy's port (a runner's own agent may
  // probe a new loopback port) is refused and logged, and is no request of the CLI's. Only such a refusal is left out
  // of "none refused": one with no user agent, or the CLI's own (claude-cli/…, or Bun/… from its runtime), still counts,
  // so a request of the CLI's sent without its key, a side request's included, fails the row.
  // The proxy's address is read from the CLI's environment, where Linux's /proc gives it.
  const refused = () => lines.filter((line) => /model proxy \(anthropic\): refused/.test(line));
  const stranger = (line) => /"reason":"this session's key is required"/.test(line) && /"userAgent":"/.test(line) && !/"userAgent":"(claude-cli|Bun)\//.test(line);
  const asCli = "claude-cli/0.0.0-probe (external, sdk-cli)";
  if (process.platform === "linux") {
    const proxyEnv = "ANTHROPIC_BASE_URL=";
    const environ = readFileSync(`/proc/${session.host.terminals()[0].pid}/environ`, "utf8").split("\0");
    const proxy = new URL(environ.find((entry) => entry.startsWith(proxyEnv)).slice(proxyEnv.length));
    for (const agent of ["stray-probe", asCli]) {
      const sent = await fetch(new URL("/v1/messages", proxy), { method: "POST", headers: { "user-agent": agent, "content-type": "application/json" }, body: "{}" });
      assert.equal(sent.status, 401);
      await sent.text();
    }
    assert.ok(refused().some((line) => stranger(line) && /"userAgent":"stray-probe"/.test(line)), "the stray request was refused, logged and left out");
    assert.ok(refused().some((line) => !stranger(line) && line.includes(`"userAgent":"${asCli}"`)), "a keyless request in the CLI's name still counts");
  }
  assert.deepEqual(refused().filter((line) => !stranger(line) && !line.includes(`"userAgent":"${asCli}"`)), [], "no request of the CLI's refused by the proxy");
  assert.ok(booked.length > 0 && booked.every((m) => m === ROUTED), `every request booked on the route's model: ${JSON.stringify(booked)}`);
});

test("the conversation a new terminal goes on with: the newest that grew on this claim, else the journal's last", async (t) => {
  const dir = scratch(t, "claude-latest");
  const since = Date.now() - 60_000;
  assert.equal(await latestConversation(dir, since, undefined), undefined);
  writeFileSync(join(dir, "old.jsonl"), "{}\n");
  const { utimesSync } = await import("node:fs");
  utimesSync(join(dir, "old.jsonl"), new Date(since - 10_000), new Date(since - 10_000));
  assert.equal(await latestConversation(dir, since, "old"), "old", "restored, not grown: the journal's");
  assert.equal(await latestConversation(dir, since, "gone"), undefined, "the journal's, when its file is there");
  writeFileSync(join(dir, "new.jsonl"), "{}\n");
  assert.equal(await latestConversation(dir, since, "old"), "new");
});

/** Every tool result's text in a request's conversation, in order. */
function toolResults(messages) {
  const text = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((block) => (typeof block.text === "string" ? block.text : "")).join("") : "");
  return messages.filter((m) => m.role === "user" && Array.isArray(m.content)).flatMap((m) => m.content.filter((b) => b.type === "tool_result").map((b) => text(b.content)));
}

/** The scripted model: a Bash call for `RUN-IT`, then a read of the file it made through the sandbox MCP server, then the
 *  answer; any other request (the CLI's own: a title, a summary) a short text. */
function script() {
  return (request) => {
    const answer = request.tools.includes("Bash");
    if (!answer || !request.text.includes("RUN-IT")) return { text: "Pane title" };
    if (toolResults(request.messages).length === 0) return { tool: { name: "Bash", input: { command: "echo from-box > made.txt && cat made.txt && pwd", description: "Make a file" } } };
    if (toolResults(request.messages).length === 1) return { tool: { name: `mcp__${SANDBOX_MCP}__read`, input: { path: "made.txt" } }, text: "READ-BACK" };
    return { text: "ALL-DONE in the box" };
  };
}

test("the pinned Claude Code runs whole under the terminal host: a person's prompt reaches it, its Bash runs in the sandbox and its read through the sandbox MCP server, its requests through the run's proxy, and a new terminal goes on with the conversation", { skip, timeout: 240_000 }, async (t) => {
  const root = scratch(t, "claude-pane-box");
  const base = scratch(t, "claude-pane");
  const home = join(base, "claude-home");
  const cwd = join(base, "pane-workspace");
  const model = await fakeAnthropic({ reply: script() });
  endsWith(t, () => model.close());
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const handed = [];
  const booked = [];
  const lines = [];
  // A runner-only variable in the server's environment: never the CLI's.
  process.env.AGENTRUN_RUNNER_ONLY_MARK = "runner-only-value";
  endsWith(t, () => delete process.env.AGENTRUN_RUNNER_ONLY_MARK);
  // The proxy refuses the key from any process but the terminals' CLIs (pty-pane-peer.test.mjs): every request the
  // pinned CLI makes is still answered.
  const enforced = enforcePeers(t);
  const session = await startClaudeAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-claude-pane",
    makeBox: async () => ((made += 1), { client: computer.client, release: async () => undefined }),
    home,
    cwd,
    dir: join(base, "private"),
    route: { provider: { api: "anthropic-messages", origin: model.url, credential: () => "provider-key", auth: "x-api-key" }, model: MODEL },
    hooks: { beforeRequest: async (request) => (booked.push(request.model), {}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary: cli,
    path: process.env.PATH,
    // An output bound below Claude Code's own and the pane's: every request the CLI sends asks for no more.
    outputTokens: 8_000,
    // The pane's instructions (pane-loop.ts composePaneInstructions: the agent's, the workspace's and the agent's
    // AGENTS.md on the workspace disk): every request the CLI sends carries them in its system prompt.
    instructions: "When asked for the workspace word, say BANANA-PANE-MARK.",
    // The real jail where AGENTRUN_PANE_JAIL names one (set by hand: CI's pane-jail job runs the Codex rows alone); else
    // the image's, missing here: none.
    ...(JAIL ? { jail: JAIL } : {}),
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  assert.ok(lines.some((line) => /^claude-attach: pane_isolation: (A|B|A\+B|none)\b/.test(line)), "the session logs its pane_isolation");
  // Where the jail must hold, it held: tier A jails the CLI; tier B alone runs it unjailed (Claude Code needs /proc,
  // given with a uid of the pane's own alone), and says so. A failed probe would have thrown above.
  if (JAIL && process.env.AGENTRUN_JAIL_TIER_B === "required") assert.ok(session.isolation.tier !== "none" || /this host gives tier B alone/.test(session.isolation.why ?? ""), `the jail holds here: ${JSON.stringify(session.isolation)}`);
  // Run without the jail there, its network is held by the network-only jail (Landlock ABI 4 and a listener, which the
  // tier B host has): its own ports on loopback alone.
  if (JAIL && process.env.AGENTRUN_JAIL_TIER_B === "required" && session.isolation.tier === "none") assert.deepEqual(session.isolation.network, { held: true }, JSON.stringify(session.isolation));
  assert.equal(handed.length, 1);
  assert.deepEqual(Object.keys(handed[0]).sort(), ["cli", "port", "token"]);
  assert.equal(handed[0].cli, "claude");
  assert.equal(session.host.terminals().length, 0, "no CLI runs until a person attaches");

  // A person's terminal: what is written kept; keys typed with `type`.
  const person = () => {
    let input;
    const it = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (it.written += Buffer.from(bytes).toString("utf8")) };
    it.type = (text) => input(Buffer.from(text, "utf8"));
    return it;
  };
  const term = person();
  const url = `ws://127.0.0.1:${handed[0].port}`;
  // Every terminal this test attaches ends with it, a failed assertion's included: an open one holds the file open.
  const over = Promise.withResolvers();
  endsWith(t, () => over.resolve("test over"));
  const attached = runPtyPane({ url, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200, ended: over.promise });
  const screen = () => session.host.terminals()[0];
  try {
    await until(() => /accept edits on/.test(term.written), "Claude Code's prompt", 60_000);
  } catch (error) {
    throw new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-2000))}\nlog: ${lines.slice(-20).join("\n")}`);
  }
  // In a jail (at a tier, or the network-only one), the jail's own lines (its gate: the runner's kernel, the CLI's ports)
  // are the run's log, never the person's screen.
  if (session.isolation.tier !== "none" || session.isolation.network?.held) {
    assert.ok(!term.written.includes("agentrun-jail:"), `no jail line on the screen: ${JSON.stringify(term.written.slice(0, 600))}`);
    assert.ok(lines.some((line) => line.startsWith("claude-attach: agentrun-jail: pane: ")), `the jail's gate in the log: ${lines.join("\n")}`);
  }
  // The CLI's own environment (its process's, read as its parent may): the names its setup gives and the terminal's,
  // never one of the runner's. Where the jail holds, that process is the jail, which keeps the same names.
  const environ = readFileSync(`/proc/${screen().pid}/environ`, "utf8").split("\0").filter(Boolean);
  const names = environ.map((entry) => entry.slice(0, entry.indexOf("=")));
  assert.ok(!environ.some((entry) => entry.includes("runner-only-value")) && !names.includes("AGENTRUN_RUNNER_ONLY_MARK"), "no runner variable in the CLI's environment");
  // PWD is node-pty's, the terminal's working folder (`cwd`).
  const given = /^(PATH|PWD|HOME|LANG|SHELL|TMPDIR|TERM|COLORTERM|ANTHROPIC_[A-Z_]+|CLAUDE_[A-Z_]+|DISABLE_[A-Z_]+|ENABLE_TOOL_SEARCH|MCP_TOOL_TIMEOUT|AGENTRUN_PANE_[A-Z_]+)$/;
  assert.deepEqual(names.filter((name) => !given.test(name)), [], `only the setup's names: ${names.join(" ")}`);
  // Where it summarises (claudeCompactEnv), and what the pinned CLI would do otherwise: ask for its thinking as progress updates, run an MCP call as a task, and run
  // the shell's start-up files before a command is approved.
  for (const entry of ["CLAUDE_CODE_AUTO_COMPACT_WINDOW=400000", "CLAUDE_CODE_THINKING_DISPLAY_UPDATES=0", "CLAUDE_CODE_DISABLE_MCP_TASKS=1", "CLAUDE_CODE_DISABLE_SHELL_HEAD_START=1"]) assert.ok(environ.includes(entry), entry);
  // Its Bash's prefix: one program beneath a path the jail lets the CLI read and execute, and beneath none it may write
  // (its home, its working folder, the private folder), which are never executable where the jail holds.
  const prefix = environ.find((entry) => entry.startsWith("CLAUDE_CODE_SHELL_PREFIX="))?.slice("CLAUDE_CODE_SHELL_PREFIX=".length) ?? "";
  const beneath = (path, folders) => folders.some((folder) => path === folder || path.startsWith(`${folder}/`));
  const dir = join(base, "private");
  assert.ok(beneath(prefix, claudeJailed({ binary: cli, home, cwd, dir, path: process.env.PATH }).read), `the prefix ${prefix} is beneath a read path`);
  assert.ok(!beneath(prefix, [home, cwd, dir]), `the prefix ${prefix} is beneath no folder the CLI may write`);
  // Typed as a person types, then sent.
  for (const ch of "RUN-IT please") term.type(ch);
  await new Promise((resolve) => setTimeout(resolve, 300));
  term.type("\r");
  try {
    await until(() => term.written.includes("ALL-DONE"), "the answer on the screen", 120_000);
  } catch (error) {
    const sent = model.messages().map((r) => ({ status: r.status, tools: r.tools, refused: r.refused, beta: r.headers["anthropic-beta"] }));
    throw new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-3000))}\nrequests: ${JSON.stringify(sent).slice(0, 3000)}\nlog: ${lines.slice(-30).join("\n")}`);
  }
  assert.equal(readFileSync(join(root, "made.txt"), "utf8"), "from-box\n", "Bash ran in the sandbox's /workspace");
  assert.ok(!existsSync(join(cwd, "made.txt")), "nothing written on the runner");
  assert.equal(made, 1, "one sandbox, got at the first command");

  const answers = model.messages().filter((r) => r.tools.includes("Bash"));
  const offered = [...new Set(answers.flatMap((r) => r.tools))].sort();
  assert.deepEqual(offered, [...CLAUDE_PANE_BUILTINS, ...["edit", "read", "write"].map((tool) => `mcp__${SANDBOX_MCP}__${tool}`)].sort(), "its tools: the pane's built-ins and the sandbox's files, nothing that reads the runner");
  // The model's thinking is kept off the screen: asked for redacted, with no display of the CLI's own choice.
  for (const r of answers) {
    assert.deepEqual(r.body.thinking, { type: "adaptive" });
    assert.ok(r.headers["anthropic-beta"].split(",").includes(CLAUDE_PANE_BETA), r.headers["anthropic-beta"]);
  }
  assert.ok(model.messages().every((r) => r.status === 200), JSON.stringify(model.messages().map((r) => [r.status, r.refused])));
  // With its Bash offered, the CLI still tells the model to add no trailer of its own to a commit.
  for (const r of model.messages()) assert.doesNotMatch(JSON.stringify(r.body), /co-authored-by/i);
  const proxyEnv = "ANTHROPIC_BASE_URL=";
  const proxy = new URL(environ.find((entry) => entry.startsWith(proxyEnv)).slice(proxyEnv.length));
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(proxy.hostname));
  for (let i = 0; i < 2; i++) {
    const response = await fetch(new URL("/", proxy));
    assert.equal(response.status, 401);
    await response.text();
  }
  // Nothing the pinned CLI sends in its terminal UI is refused by the run's proxy (a side request's beta among them): a
  // refusal there never reaches the fake model above, so it is read from the session's log.
  const refused = lines.filter((line) => /model proxy \(anthropic\): refused/.test(line));
  const rootProbe = (line) => /"method":"GET","path":"\/","reason":"this session's key is required"/.test(line);
  assert.ok(refused.filter(rootProbe).length >= 2, "both bare root probes were logged");
  assert.deepEqual(refused.filter((line) => !rootProbe(line)), [], "no request of the CLI's refused by the proxy");
  assert.ok(booked.length >= 3 && booked.every((m) => m === MODEL), `every request booked on the run's model: ${JSON.stringify(booked)}`);
  const systemOf = (r) => (typeof r.body.system === "string" ? r.body.system : (r.body.system ?? []).map((block) => block.text ?? "").join("\n"));
  assert.ok(answers.length > 0 && answers.every((r) => systemOf(r).includes("BANANA-PANE-MARK")), `the pane's instructions in every answer's system prompt: ${JSON.stringify(answers.map((r) => systemOf(r).slice(-400)))}`);
  // CLAUDE_CODE_MAX_OUTPUT_TOKENS held: the CLI asked for at most the pane's bound in every request, answer and side
  // request alike, so the run's cap holds at most that much output for each.
  const asked = model.messages().map((r) => r.body.max_tokens);
  assert.ok(asked.length >= 3 && asked.every((n) => Number.isInteger(n) && n <= 8_000), `every request's max_tokens within the bound: ${JSON.stringify(asked)}`);
  const last = answers.at(-1);
  const results = toolResults(last.messages);
  // The stand-in sandbox runs /workspace as the folder bound there: its pwd is that folder, the runner's never.
  assert.equal(results[0], `from-box\n${root}`, "the command's output, and the sandbox's /workspace its working directory");
  assert.equal(results.length, 2, "two tool results in the conversation: Bash's and the read's");
  assert.match(results[1], /from-box/, "the read through the sandbox MCP server found the file Bash made");

  const folder = join(home, claudeProjectFolder(cwd));
  const conversations = readdirSync(folder).filter((name) => name.endsWith(".jsonl"));
  assert.equal(conversations.length, 1, "one conversation, under the pane's working directory");
  const id = conversations[0].slice(0, -".jsonl".length);

  // Ctrl-] leaves; the CLI goes on.
  term.type("\x1d");
  assert.equal((await attached).left, "escape");
  assert.equal(session.host.terminals().length, 1);
  const first = screen();

  // Each terminal's CLI and the conversation it was started on, from its command line.
  const argsOf = (pid) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  const resumed = (pid) => { const args = argsOf(pid); const at = args.indexOf("--resume"); return at < 0 ? undefined : args[at + 1] ?? ""; };
  assert.equal(resumed(first.pid), undefined, "the first terminal a new conversation");
  const attach = async (hello, until_) => {
    const view = person();
    const done = runPtyPane({ url, token: handed[0].token, terminal: view, hello, WebSocketImpl: WebSocket, pingMs: 200, ended: over.promise });
    await until(() => until_(view.written), "the terminal's screen", 60_000);
    view.type("\x1d");
    assert.equal((await done).left, "escape");
    return view;
  };

  // A new terminal: a new conversation beside the first, which goes on.
  await attach({ pty: "new" }, (text) => /accept edits on/.test(text));
  const two = session.host.terminals();
  assert.equal(two.length, 2);
  const second = two.find((view) => view.id !== first.id);
  assert.equal(resumed(second.pid), undefined, "a new conversation");

  // Every CLI ended (a person's /exit, the pane parked): the next terminal with none named goes on with the conversation
  // the person had, the last that grew, and shows it.
  for (const view of two) process.kill(view.pid, "SIGTERM");
  await until(() => session.host.terminals().length === 0, "the CLIs' end", 30_000);
  await attach({}, (text) => text.includes("ALL-DONE"));
  const [third] = session.host.terminals();
  assert.equal(resumed(third.pid), id, "the conversation went on, its id the one the first terminal made");
  assert.equal(readdirSync(folder).filter((name) => name.endsWith(".jsonl")).length, 1, "no new conversation for it");

  // A person's pick: the CLI's own list of conversations.
  await attach({ pty: "new", pick: true }, (text) => text.includes("Pane title") || /Resume|Search/.test(text));
  const picker = session.host.terminals().find((view) => view.id !== third.id);
  assert.equal(resumed(picker.pid), "", "--resume with no id: Claude Code's picker");
  if (enforced) assert.deepEqual(lines.filter((line) => /model_proxy\.peer/.test(line)), [], "the proxy refused none of the CLI's own requests");
});

test("a fresh claim's Claude pane passes the jail's probe: every path the jail is given is there at the probe, the shell prefix's folder too", { skip }, async (t) => {
  const base = scratch(t, "claude-pane-fresh");
  const dir = join(base, "private");
  const session = await startClaudeAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-claude-fresh",
    makeBox: async () => {
      throw new Error("no sandbox in this test");
    },
    home: join(base, "claude-home"),
    cwd: join(base, "pane-workspace"),
    dir,
    route: { provider: { api: "anthropic-messages", origin: "http://127.0.0.1:9", credential: () => "provider-key", auth: "x-api-key" }, model: MODEL },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async () => true, drop: async () => undefined },
    binary: cli,
    path: process.env.PATH,
    // The stand-in refuses a --read or --write path that is missing, as the real jail does.
    jail: STAND_IN_JAIL,
    log: () => undefined,
  });
  endsWith(t, () => session.stop());
  // The probe held: the stand-in said tier B, which a Claude pane runs without (it needs /proc, tier A alone), not a
  // failed probe, which would have thrown.
  assert.match(session.isolation.why ?? "", /this host gives tier B alone/, JSON.stringify(session.isolation));
  // Without the jail, its network held: the stand-in's network-only jail answered its probe.
  assert.deepEqual(session.isolation.network, { held: true }, JSON.stringify(session.isolation));
  assert.ok(existsSync(join(claudeBinOf(dir), "pane-sh")), "the prefix is in place before any terminal starts");
});

test("a runner file the CLI names itself (an @path in a prompt) stays out of its reach", { todo: "known-open: Claude Code reads an @path on the runner itself, as the server's user; closed where the pane's jail holds it (tier A), not on a host that gives tier B alone" }, () => {});

test("what Claude Code is told: its working directory is the workspace, the same files at /workspace in the sandbox; the system its own prompt describes is the runner's, not the sandbox's, which uname in its shell reads", async () => {
  const { claudeTold } = await import("../dist/runner/claude-attach.js");
  const told = claudeTold("/srv/data/run-1/pane-workspace", "Work on acme/widget.");
  assert.match(told, /Your working directory, \/srv\/data\/run-1\/pane-workspace, is the agent's workspace/);
  assert.match(told, /same files are at \/workspace/);
  assert.match(told, /environment section[^.]*describes the machine that runs Claude Code, not the agent's sandbox/, "the runner's system is not where its commands run");
  assert.match(told, /`uname -a`/, "the sandbox's own system, read in its shell");
  assert.match(told, /\n\nWork on acme\/widget\.$/, "the agent's words after");
});
