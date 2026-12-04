// An agy pane's session (runner/agy-attach.ts): Antigravity's pinned agy CLI, whole, under the pane's terminal host, its
// custom agent with agy's own tools excluded, its tools the session's sandbox MCP server's (run in the sandbox through the
// session's tool bridge), each declared up front; its model requests through the run's model proxy under agy's Gemini
// policy; a person's terminal attached through the host's wire (lib/pty-pane.mjs in packages/agentrun).
//
// The real pinned CLI runs where AGENTRUN_AGY_BINARY names it (its sha256 checked against AGY_PIN; skipped otherwise,
// AGENTRUN_AGY_REQUIRE_BINARY=1 fails instead), the model is a scripted Gemini API on loopback, and the sandbox the stand-in
// whose process calls run on this machine over a folder bound at /workspace. Nothing leaves this machine.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AGY_PIN, AGY_RATER_MODEL, AGY_SIDE_MODEL, pinnedRelease, verifyPinnedBinary } from "@parcha/agentrun-harness-acp";
import { WebSocket } from "ws";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

// The runner's own (this test plays the runner): a file outside the pane and a key in its environment.
const RUNNER_FILE_MARKER = "RUNNER-FILE-a9d2";
const RUNNER_ENV_MARKER = "RUNNER-ENV-a9d2";
process.env.AGENTRUN_TEST_RUNNER_ONLY = RUNNER_ENV_MARKER;

const { signalJailed } = await import("../dist/runner/pane-jail.js");
const { startAgyAttach, agyAgentFile, agyMcpConfig, agyResumeArgs, AGY_MCP_CONFIG, AGY_PANE_AGENT } = await import("../dist/runner/agy-attach.js");
const { agyDriver, agyCwd, AGY_STATE_PATHS, paneDriverOf } = await import("../dist/runner/pane-drivers.js");
const { AGY_CLI, paneIssues, paneMessageRefusal, paneCliRefusal } = await import("../dist/attach-clis.js");
const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");

const MODEL = "gemini-4-neon";
const required = process.env.AGENTRUN_AGY_REQUIRE_BINARY === "1";
const binary = process.env.AGENTRUN_AGY_BINARY;
const pinned = pinnedRelease(AGY_PIN)?.binarySha256;
const problem = (() => {
  if (!binary) return "AGENTRUN_AGY_BINARY names no pinned agy on this machine";
  if (!pinned) return "no agy release is pinned for this platform";
  try {
    verifyPinnedBinary(binary, pinned);
    return undefined;
  } catch (error) {
    return error.message;
  }
})();
const skip = problem && !required ? problem : false;

const scratch = (t, name) => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

test("an agy pane: its CLI's words, its driver, its agent file and its flags", () => {
  assert.equal(AGY_CLI, "agy");
  assert.deepEqual(paneIssues({ pane: "agy" }, { AGENTRUN_EXPERIMENTAL_CODEX_TUI: "1" }), []);
  assert.match(paneMessageRefusal("agy"), /agentrun agy --run/);
  assert.match(paneCliRefusal("agy", "run-1", "pi"), /live pane is a agy session|live pane is an? agy session/);
  assert.equal(paneDriverOf("agy"), agyDriver);
  assert.equal(agyDriver.sessions, undefined, "no files it only appends to");
  assert.ok(AGY_STATE_PATHS.includes(".gemini/antigravity-cli/conversations"));
  assert.ok(!AGY_STATE_PATHS.some((path) => /settings|log|mcp|builtin/.test(path)), "settings, logs, schemas and built-ins are never kept");
  assert.equal(agyCwd({ data: "/data" }, "run-9"), "/data/pane-agy/run-9");

  const servers = [{ name: "sandbox", url: "http://127.0.0.1:1/mcp", token: "t\"1", tools: ["read", "bash"] }, { name: "agentrun", url: "http://127.0.0.1:2/mcp", token: "t2", tools: ["web_fetch"], timeoutSec: 90 }];
  const file = agyAgentFile(servers, "Be brief.");
  assert.match(file, /^---\nname: pane\n/);
  assert.match(file, /excludeDefaultComponents: true\ninheritMcp: true\n/, "agy's own MCP config's servers, connected at its start");
  assert.match(file, /Authorization: "Bearer t\\"1"/, "a token quoted as a JSON string");
  assert.match(file, / {6}"bash":\n {8}eager: true/);
  assert.match(file, /timeoutSeconds: 90/);
  assert.match(file, /---\n# pane\nBe brief.\n$/);
  // The same servers in agy's own MCP config, which its terminal UI connects at its start (an agent file's own servers it
  // connects only at the first message, after that turn's tools are fixed).
  assert.equal(AGY_MCP_CONFIG, ".gemini/config/mcp_config.json");
  assert.deepEqual(JSON.parse(agyMcpConfig(servers)), {
    mcpServers: {
      sandbox: { serverUrl: "http://127.0.0.1:1/mcp", headers: { Authorization: 'Bearer t"1' } },
      agentrun: { serverUrl: "http://127.0.0.1:2/mcp", headers: { Authorization: "Bearer t2" } },
    },
  });

  assert.deepEqual(agyResumeArgs({}), []);
  assert.deepEqual(agyResumeArgs({ continue: true }), [], "no last conversation: a new one");
  assert.deepEqual(agyResumeArgs({ continue: true }, "4f1c-aa"), ["--conversation", "4f1c-aa"], "the last one, named");
  assert.deepEqual(agyResumeArgs({ resume: "4f1c-aa" }), ["--conversation", "4f1c-aa"]);
  assert.deepEqual(agyResumeArgs({ resume: "../x" }), [], "an id agy never names is not passed");
  assert.deepEqual(agyResumeArgs({ pick: true }), [], "agy has no picker flag: a new conversation, where /resume lists the rest");
});

/** A scripted Gemini API on loopback: each request kept; a turn (one that offers tools) runs the sandbox's bash for
 *  RUN-IT, then reads the file it made, then answers; any other request (agy's title, its tool rater) a short text. */
async function fakeGemini(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    let json = {};
    try {
      json = JSON.parse(body);
    } catch {}
    const tools = (json.tools ?? []).flatMap((tool) => (tool.functionDeclarations ?? []).map((d) => d.name));
    const responses = (json.contents ?? []).flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse).map((p) => p.functionResponse);
    const text = JSON.stringify(json.contents ?? []);
    requests.push({ path: req.url, method: req.method, agent: req.headers["user-agent"] ?? null, body: body.slice(0, 300), tools, responses, key: req.headers["x-goog-api-key"] ?? req.headers.authorization ?? null, toolConfig: json.toolConfig });
    let part;
    if (!tools.length) part = { text: text.includes("safety and security rater") ? JSON.stringify({ reason: "", severity: 0, confidence: 9 }) : "Pane title" };
    else if (!text.includes("RUN-IT")) part = { text: "Hello from the pane." };
    else if (responses.length === 0) part = { functionCall: { name: "mcp_sandbox_bash", args: { command: "echo from-box > made.txt && cat made.txt && pwd", toolSummary: "Make a file" } } };
    else if (responses.length === 1) part = { functionCall: { name: "mcp_sandbox_read", args: { path: "made.txt", toolSummary: "Read the file" } } };
    else part = { text: "ALL-DONE in the box" };
    const answer = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } };
    if ((req.url ?? "").includes("alt=sse")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test("the pinned agy runs whole under the terminal host: a person's prompt reaches it, its bash and read run in the sandbox through its own MCP server, its requests (its title and its tool rater's too) go through the run's proxy on the run's model, and a terminal goes on with its conversation", { skip, timeout: 300_000 }, async (t) => {
  const root = scratch(t, "agy-pane-box");
  const base = scratch(t, "agy-pane");
  const home = join(base, "agy-home");
  const cwd = join(base, "pane-agy", "run-agy-pane");
  const model = await fakeGemini(t);
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const handed = [];
  const booked = [];
  const lines = [];
  const journal = [];
  const session = await startAgyAttach({
    runId: "run-agy-pane",
    makeBox: async () => ((made += 1), { client: computer.client, release: async () => undefined }),
    home,
    cwd,
    dir: join(base, "private"),
    route: { provider: { origin: model.url, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    hooks: { beforeRequest: async (request) => (booked.push(request.model), {}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    journal: async (kind, data) => void journal.push({ kind, data }),
    log: (line) => lines.push(line),
  });
  let stopped = false;
  t.after(() => (stopped ? undefined : session.stop()));
  assert.equal(handed.length, 1);
  assert.equal(handed[0].cli, "agy");
  assert.equal(session.host.terminals().length, 0, "no CLI runs until a person attaches");
  const agentFile = join(cwd, ".agents", "agents", `${AGY_PANE_AGENT}.md`);
  assert.equal(statSync(agentFile).mode & 0o777, 0o600, "the agent file, which holds the claim's tokens, is this user's alone");
  const mcpConfig = join(home, AGY_MCP_CONFIG);
  assert.equal(statSync(mcpConfig).mode & 0o777, 0o600, "agy's MCP config, which holds them too, as well");
  assert.equal(statSync(cwd).mode & 0o777, 0o700);

  const person = () => {
    let input;
    const it = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (it.written += Buffer.from(bytes).toString("utf8")) };
    it.type = (text) => input(Buffer.from(text, "utf8"));
    return it;
  };
  const term = person();
  const url = `ws://127.0.0.1:${handed[0].port}`;
  const attached = runPtyPane({ url, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-3000))}\nrequests: ${JSON.stringify(model.requests).slice(0, 3000)}\nlog: ${lines.slice(-30).join("\n")}\nagy's log: ${(() => { try { return readFileSync(join(home, ".gemini", "antigravity-cli", "cli.log"), "utf8").split("\n").slice(-80).join("\n"); } catch { return "none"; } })()}`);
  // agy's prompt: its input box, ready once the agent and its MCP servers are loaded.
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  // A second viewer that asks for the session's events: what a client measuring the pane reads instead of the screen.
  const watcher = new WebSocket(url, { headers: { authorization: `Bearer ${handed[0].token}` } });
  const told = [];
  watcher.on("message", (data, binary) => void (binary ? undefined : told.push(JSON.parse(data.toString("utf8")))));
  await new Promise((resolve) => watcher.once("open", resolve));
  t.after(() => watcher.terminate());
  watcher.send(JSON.stringify({ t: "hello", v: 1, cols: 120, rows: 40, pty: "last", events: true }));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  for (const ch of "RUN-IT please") term.type(ch);
  await new Promise((resolve) => setTimeout(resolve, 300));
  term.type("\r");
  await until(() => term.written.includes("ALL-DONE"), "the answer on the screen", 120_000).catch((error) => { throw fail(error); });

  assert.equal(readFileSync(join(root, "made.txt"), "utf8"), "from-box\n", "bash ran in the sandbox's /workspace");
  assert.ok(!existsSync(join(cwd, "made.txt")), "nothing written on the runner");
  assert.equal(made, 1, "one sandbox, got at the first command");

  const turns = model.requests.filter((r) => r.tools.length);
  assert.ok(turns.length >= 3, JSON.stringify(model.requests));
  const offered = [...new Set(turns.flatMap((r) => r.tools))].sort();
  assert.deepEqual(offered, ["mcp_sandbox_bash", "mcp_sandbox_edit", "mcp_sandbox_read", "mcp_sandbox_write"], "its tools: the sandbox's alone, none of agy's own");
  // agy's requests on a model path are the run's model's, through the proxy. agy sometimes also sends a bare GET / to a
  // service on the runner's loopback (here the stand-in provider): its network is the runner's (the pane jail shares it),
  // and the proxy refuses anything off its table, so that GET never came through it. It must carry no key.
  const off = model.requests.filter((r) => !r.path.startsWith(`/v1beta/models/${MODEL}:`));
  assert.ok(off.every((r) => r.method === "GET" && r.path === "/" && r.body === "" && r.key === null), `every request on the run's model, else a bare GET with no key: ${JSON.stringify(off.map((r) => [r.method, r.path, r.agent, r.key ? "a key" : null, r.body]))}`);
  assert.ok(model.requests.filter((r) => !off.includes(r)).every((r) => r.key === "Bearer provider-key"), "the provider's credential, sent by the proxy, on each of the run's model requests");
  const last = turns.at(-1);
  assert.equal(last.responses.length, 2, "two tool results in the conversation: bash's and the read's");
  assert.match(JSON.stringify(last.responses[0]), new RegExp(`from-box\\\\n${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the command's output, and the sandbox's /workspace its working directory");
  assert.match(JSON.stringify(last.responses[1]), /from-box/, "the read through the sandbox MCP server found the file bash made");
  assert.ok(booked.length >= turns.length && booked.every((m) => m === MODEL), `every request booked on the run's model: ${JSON.stringify(booked)}`);

  // The sandbox's calls journaled on the run, and the turn told on the wire: busy, the calls and requests, then idle.
  const calls = journal.filter((e) => e.kind === "agentrun.call.end").map((e) => [journal.find((s) => s.kind === "agentrun.call.start" && s.data.callId === e.data.callId).data.tool, e.data.status]);
  assert.deepEqual(calls, [["sandbox.bash", "done"], ["sandbox.read", "done"]], JSON.stringify(journal).slice(0, 2000));
  await until(() => told.some((c) => c.t === "turn" && c.state === "idle" && c.ms > 0), "the turn's end on the wire", 30_000).catch((error) => { throw new Error(`${error.message}: ${JSON.stringify(told)}`); });
  assert.equal(told[0].t, "ready");
  assert.deepEqual(told.filter((c) => c.t === "tool").map((c) => `${c.name}:${c.phase}${c.phase === "end" ? `:${c.ok}` : ""}`), ["sandbox.bash:start", "sandbox.bash:end:true", "sandbox.read:start", "sandbox.read:end:true"]);
  const requests = told.filter((c) => c.t === "model" && c.phase === "end");
  assert.ok(requests.length >= turns.length && requests.every((c) => c.end === "answered" && c.ms >= 0), JSON.stringify(requests));
  const busy = told.findIndex((c) => c.t === "turn" && c.state === "busy");
  const firstTool = told.findIndex((c) => c.t === "tool");
  assert.ok(busy > 0 && busy < firstTool, `busy before the first call: ${JSON.stringify(told.slice(0, 8))}`);

  // A person's `!` line (agy's bash mode) runs in $SHELL: the sandbox's, journaled as a `shell` call; never the runner's.
  for (const ch of "!echo BANG > bang.txt") term.type(ch);
  await new Promise((resolve) => setTimeout(resolve, 800));
  term.type("\r");
  await until(() => existsSync(join(root, "bang.txt")) && readFileSync(join(root, "bang.txt"), "utf8").length > 0, "the ! line in the sandbox", 30_000).catch((error) => { throw fail(error); });
  assert.equal(readFileSync(join(root, "bang.txt"), "utf8"), "BANG\n");
  assert.ok(!existsSync(join(cwd, "bang.txt")), "nothing written on the runner");
  await until(() => journal.some((e) => e.kind === "agentrun.call.end" && e.data.callId.startsWith("bridge-shell-")), "the shell call's end", 10_000);
  assert.ok(journal.some((e) => e.kind === "agentrun.call.start" && e.data.tool === "shell" && e.data.input.command.includes("echo BANG")), JSON.stringify(journal).slice(-1500));

  // An @ path is agy's own read: to a runner's file, or to the runner's /proc, it finds nothing of the runner's (its jail).
  // agy sends no prompt whose @ file it can't find, so the line on its screen is the proof it was taken, and the requests
  // in the seconds after it are what it sent.
  writeFileSync(join(base, "runner-only.txt"), `${RUNNER_FILE_MARKER}\n`);
  for (const line of [`@${join(base, "runner-only.txt")} what does it say`, `@/proc/${process.pid}/environ what does it say`]) {
    for (const ch of line) term.type(ch);
    await new Promise((resolve) => setTimeout(resolve, 800));
    term.type("\r");
    await until(() => term.written.includes(line.slice(-20)), `${line} on agy's screen`, 30_000).catch((error) => { throw fail(error); });
    await new Promise((resolve) => setTimeout(resolve, 4_000));
  }
  const sent = JSON.stringify(model.requests);
  assert.deepEqual({ file: sent.includes(RUNNER_FILE_MARKER), env: sent.includes(RUNNER_ENV_MARKER) }, { file: false, env: false }, "nothing of the runner's reached the model");

  const conversations = () => readdirSync(join(home, ".gemini", "antigravity-cli", "conversations")).filter((name) => name.endsWith(".db"));
  assert.equal(conversations().length, 1);
  const id = conversations()[0].slice(0, -".db".length);

  // Ctrl-] leaves; the CLI goes on.
  term.type("\x1d");
  assert.equal((await attached).left, "escape");
  assert.equal(session.host.terminals().length, 1);
  // A terminal's process is its jail's (bubblewrap): the CLI's own command line follows bubblewrap's `--`.
  const argsOf = (pid) => {
    const all = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    const at = all.indexOf("--");
    return at < 0 ? all : all.slice(at + 1);
  };
  const first = session.host.terminals()[0];
  assert.deepEqual(argsOf(first.pid).slice(1, 5), ["--agent", "pane", "--model", `${MODEL}-high`]);
  assert.ok(!argsOf(first.pid).includes("--conversation"), "a new conversation: none yet to go on with");

  // Every CLI ended: the next terminal with none named goes on with the last conversation (agy's own last in the run's
  // working directory, named), and shows it.
  assert.ok(signalJailed(first.pid, "SIGTERM"), "a terminal's CLI runs in its jail");
  await until(() => session.host.terminals().length === 0, "the CLI's end", 30_000);
  const view = person();
  const again = runPtyPane({ url, token: handed[0].token, terminal: view, hello: {}, WebSocketImpl: WebSocket, pingMs: 200 });
  await until(() => view.written.includes("ALL-DONE"), "the conversation shown again", 60_000).catch((error) => { throw new Error(`${error.message}\nscreen: ${JSON.stringify(view.written.slice(-2000))}`); });
  view.type("\x1d");
  assert.equal((await again).left, "escape");
  const [second] = session.host.terminals();
  assert.deepEqual(argsOf(second.pid).slice(-2), ["--conversation", id]);
  assert.deepEqual(conversations(), [`${id}.db`], "no new conversation for it");

  await session.stop();
  stopped = true;
  assert.ok(!existsSync(agentFile), "the agent file, with the claim's tokens, is gone at the stop");
  assert.ok(!existsSync(mcpConfig), "and agy's MCP config");
});

test("an agy pane's side models: its title model and its tool rater's, each sent on the session's model", () => {
  assert.equal(AGY_SIDE_MODEL, "gemini-3.1-flash-lite-preview");
  assert.equal(AGY_RATER_MODEL, "gemini-3.8-flash");
});
