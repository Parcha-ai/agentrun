// An agy pane's session (runner/agy-attach.ts): Antigravity's pinned agy CLI, whole, under the pane's terminal host, its
// custom agent with agy's own tools excluded, its tools the session's sandbox MCP server's (run in the sandbox through the
// session's tool bridge), each declared up front; its model requests through the run's model proxy under agy's Gemini
// policy; a person's terminal attached through the host's wire (lib/pty-pane.mjs in packages/agentrun).
//
// The real pinned CLI runs where AGENTRUN_AGY_BINARY names it (its sha256 checked against AGY_PIN; skipped otherwise,
// AGENTRUN_AGY_REQUIRE_BINARY=1 fails instead), the model is a scripted Gemini API on loopback, and the sandbox the stand-in
// whose process calls run on this machine over a folder bound at /workspace. Nothing leaves this machine.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { AGY_OUTPUT_SHARE, AGY_PIN, AGY_RATER_MODEL, AGY_SIDE_MODEL, agyToolName, geminiPolicy, pinnedRelease, verifyPinnedBinary } from "@parcha/agentrun-harness-acp";
import { WebSocket } from "ws";
import { endsWith } from "./fixtures/endings.mjs";
import { fakeComputer } from "./workspace-fake-computer.mjs";
import { realProcesses } from "./workspace-fake-processes.mjs";

const { claudeBinOf } = await import("../dist/runner/claude-attach.js");
const { startAgyAttach, agyCapWords, agyCapCutWords, agyJailed, agyAgentFile, agyMcpConfig, agyResumeArgs, agyLastConversation, agyPolicyServers, agyServersOf, AGY_LISTENS, AGY_MCP_CONFIG, AGY_PANE_AGENT, AGY_PANE_BASE_INPUT_TOKENS, AGY_SETTINGS_DIR, AGY_TITLE } = await import("../dist/runner/agy-attach.js");
const { agyDriver, agyCwd, AGY_STATE_PATHS, paneDriverOf } = await import("../dist/runner/pane-drivers.js");
const { runTops } = await import("../dist/runner/run-child-host.js");
const { AGY_CLI } = await import("../dist/attach-clis.js");
const { runPtyPane } = await import("../../agentrun/lib/pty-pane.mjs");
const { SANDBOX_MCP } = await import("../dist/runner/pty-pane.js");
const { fakeMaker } = await import("../dist/onepassword/fake.js");
const { SECRET_GRANTS_KEY } = await import("../dist/onepassword/grants.js");
const { VaultLease } = await import("../dist/onepassword/lease.js");
const { paneSecrets } = await import("../dist/onepassword/pane-secrets.js");
const { onePasswordFixture } = await import("./fixtures/onepassword.mjs");
/** The prefix agy gives the session's file server's tools (acp agyToolName). */
const SANDBOX_TOOL = `mcp_${SANDBOX_MCP}_`;

const MODEL = "gemini-4-neon";
const requireTier = process.env.AGENTRUN_AGY_REQUIRE_TIER === "1";
const binary = process.env.AGENTRUN_AGY_BINARY;
const JAIL = process.env.AGENTRUN_PANE_JAIL;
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
if (problem && (requireTier || process.env.AGENTRUN_AGY_REQUIRE_BINARY === "1")) throw new Error(problem);
const skip = problem ?? false;

/** The proxy's peer check enforced for test `t`, where it can be (Linux's /proc): whether it is. */
function enforcePeers(t) {
  if (process.platform !== "linux") return false;
  const before = process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK;
  process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = "enforce";
  endsWith(t, () => (before === undefined ? delete process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK : (process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = before)));
  return true;
}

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

/** A person's terminal ends when its test does, including after a failed assertion. */
function runTestPtyPane(t, run, options) {
  const over = Promise.withResolvers();
  endsWith(t, () => over.resolve("test over"));
  return run({ ...options, ended: over.promise });
}

test("an agy pane: its driver, its agent file and its flags", () => {
  assert.equal(AGY_CLI, "agy");
  assert.equal(paneDriverOf("agy"), agyDriver);
  assert.equal(agyDriver.sessions, undefined, "no files it only appends to");
  assert.ok(AGY_STATE_PATHS.includes(".gemini/antigravity-cli/conversations"));
  assert.ok(!AGY_STATE_PATHS.some((path) => /settings|log|mcp|builtin/.test(path)), "settings, logs, schemas, built-ins and the MCP config's tokens are never kept");
  assert.ok(AGY_STATE_PATHS.includes(".gemini/config/projects"), "the projects its conversations belong to");
  assert.ok(!AGY_STATE_PATHS.includes(".gemini/config"), "never the whole config folder, where the MCP config holds the claim's tokens");
  // agy's working directory is beneath the run's own folders (its slot's, under uid isolation; the data folder is not),
  // the same at every claim, and named by the run's id, which -c finds a moved folder's conversation by.
  const RUN = { agentId: "agt_1", runId: "run_1" };
  const cwd = agyCwd({ data: "/srv/data" }, RUN);
  assert.ok(runTops("/srv/data", RUN.agentId, RUN.runId).some((top) => cwd.startsWith(`${top}/`)), `${cwd} is beneath the run's own folders`);
  assert.equal(agyCwd({ data: "/srv/data" }, RUN), cwd, "the same at the next claim");
  assert.notEqual(agyCwd({ data: "/srv/data" }, { ...RUN, runId: "run_2" }), cwd, "another run's is its own");
  assert.equal(basename(cwd), RUN.runId);
  assert.equal(agyCwd({ data: "/srv/data", paneAgy: { cwds: "/elsewhere" } }, RUN), "/elsewhere/run_1");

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

/** A scripted Gemini API on loopback: each model request (a POST) kept; a turn (one that offers tools) runs the sandbox's bash for
 *  RUN-IT, then reads the file it made, then answers; any other request (agy's title, its tool rater) a short text. */
async function fakeGemini(t, keys = [], { bill } = {}) {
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
    // agy's own GET / probes of loopback ports (its discovery, no credential) are not model requests.
    if (req.method !== "POST") return void res.writeHead(404).end();
    requests.push({ path: req.url, tools, responses, key: req.headers["x-goog-api-key"] ?? req.headers.authorization ?? null, toolConfig: json.toolConfig, body });
    let part;
    if (!tools.length) part = { text: text.includes("safety and security rater") ? JSON.stringify({ reason: "", severity: 0, confidence: 9 }) : "Pane title" };
    // KEYS-IT: each of `keys`, a bash command, in turn; then an answer.
    else if (text.includes("KEYS-IT")) part = responses.length < keys.length ? { functionCall: { name: `${SANDBOX_TOOL}bash`, args: { command: keys[responses.length], toolSummary: "Use a key" } } } : { text: "KEYS-DONE" };
    else if (!text.includes("RUN-IT")) part = { text: "Hello from the pane." };
    else if (responses.length === 0) part = { functionCall: { name: `${SANDBOX_TOOL}bash`, args: { command: "echo from-box > made.txt && cat made.txt && pwd", toolSummary: "Make a file" } } };
    else if (responses.length === 1) part = { functionCall: { name: `${SANDBOX_TOOL}read`, args: { path: "made.txt", toolSummary: "Read the file" } } };
    else part = { text: "ALL-DONE in the box" };
    // `bill`: the prompt the answer says it billed, from the request's body as sent (else 100).
    const prompt = bill ? bill(body) : 100;
    const answer = { candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: 10, totalTokenCount: prompt + 10 } };
    if ((req.url ?? "").includes("alt=sse")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    } else {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

test("the pinned agy's bash asks for 1Password keys as its model wrote the command, and a person's ! line as typed: quoted text goes through the grant check, two uses get the union of granted names, and each command's environment is its own", { skip, timeout: 300_000 }, async (t) => {
  const root = scratch(t, "agy-keys-box");
  const base = scratch(t, "agy-keys");
  const fx = onePasswordFixture(scratch(t, "agy-keys-op"));
  const grants = [
    { agent: "agent-1", name: "GH_TOKEN", reference: "op://Panes/GitHub Token/password" },
    { agent: "agent-1", name: "LINEAR_API_KEY", reference: "op-env://envpanes01/LINEAR_API_KEY" },
    { agent: "agent-1", name: "SENTRY_TOKEN", reference: "op-env://envpanes01/SENTRY_TOKEN" },
    { agent: "someone-else", name: "OPS_KEY", reference: "op://Ops/Deploy Host/credential" },
  ];
  const carried = [];
  const lease = new VaultLease({ store: { sealedKeys: { get: async () => undefined } }, sealKey: undefined, env: { OP_SERVICE_ACCOUNT_TOKEN: fx.token }, maker: fakeMaker(fx.path) });
  const secrets = paneSecrets({ agentId: "agent-1", settings: { get: async (key) => (key === SECRET_GRANTS_KEY ? { grants } : undefined) }, lease: () => lease, carry: (values) => carried.push(...values), audit: () => undefined });
  const names = `env | grep -E "^(GH_TOKEN|LINEAR_API_KEY|SENTRY_TOKEN|OPS_KEY)=" | cut -d= -f1 | sort | tr "\\n" " "`;
  const model = await fakeGemini(t, [
    `echo "agentrun-secret exec --keys OPS_KEY -- x" > quoted.txt`,
    `agentrun-secret exec --keys GH_TOKEN -- true && agentrun-secret exec --keys LINEAR_API_KEY -- sh -c '${names} > union.txt; printenv GH_TOKEN | tr -d "\\n" | wc -c > length.txt'`,
    `${names} > after.txt; true`,
    "agentrun-secret exec --keys GH_TOKEN -- printenv GH_TOKEN",
  ]);
  const computer = realProcesses(fakeComputer(root), root);
  const handed = [];
  const lines = [];
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-keys",
    makeBox: async () => ({ client: computer.client, release: async () => undefined }),
    home: join(base, "agy-home"),
    cwd: join(base, "pane-agy", "run-agy-keys"),
    dir: join(base, "private"),
    route: { provider: { origin: model.url, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    log: (line) => lines.push(line),
    secrets,
  });
  endsWith(t, () => session.stop());
  let input;
  const term = { columns: 160, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  const type = async (text) => {
    for (const ch of text) input(Buffer.from(ch, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    input(Buffer.from("\r", "utf8"));
  };
  const attached = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-3000))}\nrequests: ${JSON.stringify(model.requests.map((r) => r.responses)).slice(0, 3000)}\nlog: ${lines.slice(-30).join("\n")}`);
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  await type("KEYS-IT please");
  await until(() => term.written.includes("KEYS-DONE"), "the answer on the screen", 120_000).catch((error) => { throw fail(error); });

  const last = model.requests.filter((r) => r.tools.length).at(-1);
  assert.equal(last.responses.length, 4, JSON.stringify(last.responses));
  assert.match(JSON.stringify(last.responses[0]), /agentrun-secret: OPS_KEY is not granted to this agent: its owner grants keys in Settings → API Keys → 1Password/, "the quoted use went through the grant check");
  assert.equal(existsSync(join(root, "quoted.txt")), false, "and the refused command ran nothing");
  assert.equal(readFileSync(join(root, "union.txt"), "utf8"), "GH_TOKEN LINEAR_API_KEY ", "the union of the names asked, granted names only");
  assert.equal(readFileSync(join(root, "length.txt"), "utf8").trim(), String(fx.values.github.length));
  assert.equal(readFileSync(join(root, "after.txt"), "utf8"), "", "the next command has none of them");
  const stars = "*".repeat(fx.values.github.length);
  assert.match(JSON.stringify(last.responses[3]), new RegExp(`\\*{${fx.values.github.length}}`), "a printed value reaches agy and its model as *s");

  // A person's ! line: agy runs it with $SHELL -c, the pane's sandbox shell, which sends it to the bridge as typed.
  await type(`!agentrun-secret exec --keys GH_TOKEN -- sh -c 'printenv GH_TOKEN | tr -d "\\n" | wc -c > bang.txt'`);
  await until(() => existsSync(join(root, "bang.txt")) && readFileSync(join(root, "bang.txt"), "utf8").trim(), "the ! line run in the sandbox", 60_000).catch((error) => { throw fail(error); });
  assert.equal(readFileSync(join(root, "bang.txt"), "utf8").trim(), String(fx.values.github.length));
  assert.deepEqual([...new Set(carried)].sort(), [fx.values.github, fx.values.envLinear].sort(), "each value carried into the run's redactor");
  // A person's ! line that prints it: the terminal shows *s, and nothing the terminal drew holds the value.
  await type("!agentrun-secret exec --keys GH_TOKEN -- printenv GH_TOKEN");
  await until(() => term.written.split(stars).length > 1, "the printed value as *s on the screen", 60_000).catch((error) => { throw fail(error); });
  for (const value of [fx.values.github, fx.values.envLinear]) assert.equal(term.written.includes(value), false, "no value on the screen");
  input(Buffer.from("\x1d", "utf8"));
  await attached;
});

test("an agent's own MCP servers reach agy: each in its config and agent file on the pane's token, its granted tools offered by the policy; none, none", () => {
  const files = { name: SANDBOX_MCP, url: "http://127.0.0.1:4200/mcp", token: "files-token", tools: ["read", "bash"] };
  const mcp = { name: "agentrun", url: "http://127.0.0.1:4100/mcp", token: "pane-token", tools: ["web_search"], timeoutSec: 600, servers: [{ name: "calc", url: "http://127.0.0.1:4100/mcp/calc", tools: ["add"] }] };
  const servers = agyServersOf(files, mcp);
  assert.deepEqual(servers.map((server) => server.name), [SANDBOX_MCP, "agentrun", "calc"]);
  assert.deepEqual(servers[2], { name: "calc", url: "http://127.0.0.1:4100/mcp/calc", token: "pane-token", tools: ["add"], timeoutSec: 600 });
  assert.equal(servers[0].token, "files-token", "the file server on its own token");
  assert.deepEqual(JSON.parse(agyMcpConfig(servers)).mcpServers.calc, { serverUrl: "http://127.0.0.1:4100/mcp/calc", headers: { Authorization: "Bearer pane-token" } });
  assert.match(agyAgentFile(servers, "x"), /name: "calc"[\s\S]*"add":\n {8}eager: true/);
  assert.deepEqual(agyPolicyServers(SANDBOX_MCP, files.tools, mcp), { [SANDBOX_MCP]: ["read", "bash"], agentrun: ["web_search"], calc: ["add"] });
  assert.deepEqual(agyPolicyServers(SANDBOX_MCP, files.tools, { ...mcp, servers: [] }), { [SANDBOX_MCP]: ["read", "bash"], agentrun: ["web_search"] }, "no server, no tool");
  const policy = geminiPolicy({ model: "gemini-4-neon", tools: [], servers: agyPolicyServers(SANDBOX_MCP, files.tools, mcp) });
  const offered = policy.apply({ contents: [], tools: [{ functionDeclarations: ["mcp_calc_add", "mcp_calc_other", agyToolName("read", SANDBOX_MCP)].map((name) => ({ name })) }] }, { method: "POST", path: "/v1beta/models/gemini-4-neon:streamGenerateContent" });
  assert.deepEqual(offered.tools[0].functionDeclarations.map((d) => d.name), ["mcp_calc_add", agyToolName("read", SANDBOX_MCP)], "the granted tool is offered, an ungranted one of the same server is not");
});

test("-c finds the run's last conversation when the run wakes on a runner whose data is elsewhere: by the run's folder, never another run's", async (t) => {
  const home = scratch(t, "agy-last");
  const settings = join(home, AGY_SETTINGS_DIR);
  mkdirSync(join(settings, "cache"), { recursive: true });
  mkdirSync(join(settings, "conversations"), { recursive: true });
  writeFileSync(join(settings, "conversations", "conv-1.db"), "");
  writeFileSync(join(settings, "cache", "last_conversations.json"), JSON.stringify({ "/old/data/pane-agy/run-1": "conv-1" }));
  assert.equal(await agyLastConversation(home, "/old/data/pane-agy/run-1"), "conv-1", "the folder as agy saved it");
  assert.equal(await agyLastConversation(home, "/new/data/pane-agy/run-1"), "conv-1", "the same run's folder under another runner's data");
  assert.equal(await agyLastConversation(home, "/new/data/pane-agy/run-2"), undefined, "another run's folder finds none");
  writeFileSync(join(settings, "cache", "last_conversations.json"), JSON.stringify({ "/old/data/pane-agy/run-1": "conv-1", "/new/data/pane-agy/run-1": "conv-2" }));
  assert.equal(await agyLastConversation(home, "/new/data/pane-agy/run-1"), undefined, "the exact folder first: conv-2 has no file, and the moved one is not taken in its place");
});

const STAND_IN_JAIL = fileURLToPath(new URL("./fixtures/fake-pane-jail.mjs", import.meta.url));
test("a fresh claim's agy pane passes the jail's probe where a jail holds: every path the jail is given is there at the probe, the sandbox shell's folder too, and agy keeps its tier and both listeners", { skip: process.platform !== "linux" }, async (t) => {
  const base = scratch(t, "agy-pane-fresh");
  const dir = join(base, "private");
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-fresh",
    makeBox: async () => {
      throw new Error("no sandbox in this test");
    },
    home: join(base, "agy-home"),
    cwd: join(base, "pane-agy", "run-agy-fresh"),
    dir,
    route: { provider: { origin: "http://127.0.0.1:9", credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async () => true, drop: async () => undefined },
    // The probe only runs --version, so exercise startup even without the optional binary.
    binary: process.execPath,
    path: process.env.PATH,
    // The stand-in refuses a --read or --write path that is missing, as the real jail does.
    jail: STAND_IN_JAIL,
    log: () => undefined,
  });
  endsWith(t, () => session.stop());
  assert.deepEqual(session.isolation, { tier: "B" });
  const probe = JSON.parse(readFileSync(join(dir, "jail-args.json"), "utf8"));
  assert.equal(probe.networkOnly, false);
  assert.ok(probe.read.includes(claudeBinOf(dir)));
  assert.deepEqual(probe.read.filter((path) => path === "/etc" || path.startsWith("/etc/")), ["/etc/hosts"]);
  assert.equal(probe.listens, AGY_LISTENS, "the probe asked for agy's listeners");
  assert.ok(existsSync(join(claudeBinOf(dir), "pane-sh.mjs")));
  assert.ok(existsSync(join(claudeBinOf(dir), "pane-sh")), "the sandbox shell is in place before any terminal starts");
});

test("the pinned agy runs whole under the terminal host: a person's prompt reaches it, its bash and read run in the sandbox through its own MCP server, its requests (its title and its tool rater's too) go through the run's proxy on the run's model, and a terminal goes on with its conversation", { skip, timeout: 300_000 }, async (t) => {
  const root = scratch(t, "agy-pane-box");
  const base = scratch(t, "agy-pane");
  const home = join(base, "agy-home");
  const cwd = join(base, "pane-agy", "run-agy-pane");
  // Each request billed at a quarter of its bytes, a stand-in for Gemini's count.
  const model = await fakeGemini(t, [], { bill: (body) => Math.ceil(Buffer.byteLength(body, "utf8") / 4) });
  const computer = realProcesses(fakeComputer(root), root);
  let made = 0;
  const handed = [];
  const booked = [];
  const lines = [];
  // The proxy refuses the key from any process but the terminals' CLIs (pty-pane-peer.test.mjs): every request the
  // pinned agy makes, its title's and its tool rater's among them, is still answered.
  const enforced = enforcePeers(t);
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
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
    // The real jail where AGENTRUN_PANE_JAIL names one (set by hand: CI's pane-jail job runs the Codex rows alone); else
    // the image's, missing here: none, its network open.
    ...(JAIL ? { jail: JAIL } : {}),
    log: (line) => lines.push(line),
  });
  let stopped = false;
  endsWith(t, () => (stopped ? undefined : session.stop()));
  if (requireTier) assert.notEqual(session.isolation.tier, "none", JSON.stringify(session.isolation));
  if (JAIL && session.isolation.tier !== "none") {
    assert.ok(lines.includes(`agy-attach: pane_isolation: ${session.isolation.tier}`), lines.join("\n"));
    t.diagnostic(`agy under tier ${session.isolation.tier}`);
  } else if (JAIL && session.isolation.network?.held) {
    assert.ok(lines.some((line) => /^agy-attach: pane_isolation: none \(.*; network: TCP to its own ports on loopback alone\)$/.test(line)), lines.join("\n"));
  } else if (JAIL) t.diagnostic(`agy's network is open here: ${JSON.stringify(session.isolation)}`);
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
  const attached = runTestPtyPane(t, runPtyPane, { url, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-3000))}\nrequests: ${JSON.stringify(model.requests).slice(0, 3000)}\nlog: ${lines.slice(-30).join("\n")}\nagy's log: ${(() => { try { return readFileSync(join(home, ".gemini", "antigravity-cli", "cli.log"), "utf8").split("\n").slice(-80).join("\n"); } catch { return "none"; } })()}`);
  // agy's prompt: its input box, ready once the agent and its MCP servers are loaded.
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  // Exercise the interactive shell as well as the model's MCP tools.
  for (const ch of "!echo BANG-$(pwd)") term.type(ch);
  await new Promise((resolve) => setTimeout(resolve, 500));
  term.type("\r");
  await until(() => term.written.includes(`BANG-${root}`), "the sandbox shell answer", 30_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 500));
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
  assert.deepEqual(offered, ["bash", "edit", "read", "write"].map((tool) => `${SANDBOX_TOOL}${tool}`), "its tools: the sandbox's alone, none of agy's own");
  assert.ok(model.requests.every((r) => r.path.startsWith(`/v1beta/models/${MODEL}:`)), `every request on the run's model: ${JSON.stringify(model.requests.map((r) => r.path))}`);
  assert.ok(model.requests.every((r) => r.key === "Bearer provider-key"), "the provider's credential, sent by the proxy");
  const last = turns.at(-1);
  assert.equal(last.responses.length, 2, "two tool results in the conversation: bash's and the read's");
  assert.match(JSON.stringify(last.responses[0]), new RegExp(`from-box\\\\n${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "the command's output, and the sandbox's /workspace its working directory");
  assert.match(JSON.stringify(last.responses[1]), /from-box/, "the read through the sandbox MCP server found the file bash made");
  assert.ok(booked.length >= turns.length && booked.every((m) => m === MODEL), `every request booked on the run's model: ${JSON.stringify(booked)}`);

  const conversations = () => readdirSync(join(home, ".gemini", "antigravity-cli", "conversations")).filter((name) => name.endsWith(".db"));
  assert.equal(conversations().length, 1);
  const id = conversations()[0].slice(0, -".db".length);

  // Ctrl-] leaves; the CLI goes on.
  term.type("\x1d");
  assert.equal((await attached).left, "escape");
  // agy sends each step as the last one with the step's call and result appended, all else unchanged: from the turn's
  // second request on, its input is bounded by the last bill and the bytes it adds. Each request's line in the run's log
  // says so in numbers, never under what it billed.
  const boundLines = lines.filter((line) => line.includes("model proxy (agy-gemini): input bound"));
  assert.ok(boundLines.length >= turns.length, lines.join("\n"));
  for (const line of boundLines) assert.match(line, /^agy-attach run run-agy-pane model: model proxy \(agy-gemini\): input bound \{"request":\d+,"bound":\d+,"by":"(bytes|earlier)","billed":\d+(,"thoughtBytes":\d+,"signatureBytes":\d+)?,"session":"run-agy-pane"\}$/);
  const bounds = boundLines.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
  t.diagnostic(`input bounds: ${JSON.stringify(bounds)}`);
  assert.ok(bounds.filter((b) => b.by === "earlier").length >= 2, `the turn's later steps by the last bill: ${JSON.stringify(bounds)}`);
  for (const b of bounds) assert.ok(b.bound >= b.billed, `request ${b.request}: bound ${b.bound} under billed ${b.billed}`);
  assert.equal(session.host.terminals().length, 1);
  // agy's own command line: the terminal's process, or under the jail, what the jail runs after its `--`.
  const argsOf = (pid) => {
    const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1);
    return args[1] === "pane" ? args.slice(args.indexOf("--") + 1) : args;
  };
  const first = session.host.terminals()[0];
  assert.deepEqual(argsOf(first.pid).slice(1, 5), ["--agent", "pane", "--model", `${MODEL}-high`]);
  assert.ok(!argsOf(first.pid).includes("--conversation"), "a new conversation: none yet to go on with");

  // Every CLI ended: the next terminal with none named goes on with the last conversation (agy's own last in the run's
  // working directory, named), and shows it.
  process.kill(first.pid, "SIGTERM");
  await until(() => session.host.terminals().length === 0, "the CLI's end", 30_000);
  const view = person();
  const again = runTestPtyPane(t, runPtyPane, { url, token: handed[0].token, terminal: view, hello: {}, WebSocketImpl: WebSocket, pingMs: 200 });
  await shownClean(view, "the conversation shown again");
  assert.equal((await again).left, "escape");
  const [second] = session.host.terminals();
  assert.deepEqual(argsOf(second.pid).slice(-2), ["--conversation", id]);
  assert.ok(!argsOf(second.pid).includes("--agent"), "a resumed conversation keeps its own agent: agy ignores --agent there, and says so");
  assert.deepEqual(conversations(), [`${id}.db`], "no new conversation for it");

  await session.stop();
  stopped = true;
  assert.ok(!existsSync(agentFile), "the agent file, with the claim's tokens, is gone at the stop");
  assert.ok(!existsSync(mcpConfig), "and agy's MCP config");

  // A redeploy: the run's next claim starts on a fresh runner, agy's home holding only what the driver keeps (restored from
  // the run's journal) and its working directory made anew. The conversation goes on with its project: agy records it as
  // done once, in its state, and never makes it again.
  const restored = join(base, "agy-home-restored");
  for (const path of AGY_STATE_PATHS) if (existsSync(join(home, path))) cpSync(join(home, path), join(restored, path), { recursive: true });
  rmSync(cwd, { recursive: true, force: true });
  const reHanded = [];
  const woken = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-pane",
    makeBox: async () => ({ client: computer.client, release: async () => undefined }),
    home: restored,
    cwd,
    dir: join(base, "private"),
    route: { provider: { origin: model.url, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (reHanded.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    // The same jail as the claim before it: on the fresh runner, agy is held as it was.
    ...(JAIL ? { jail: JAIL } : {}),
    log: (line) => lines.push(line),
  });
  endsWith(t, () => woken.stop());
  assert.equal(woken.isolation.tier, session.isolation.tier, "the same tier on the next claim");
  assert.deepEqual(woken.isolation.network, session.isolation.network, "the same network mode on the next claim");
  const back = person();
  const wake = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${reHanded[0].port}`, token: reHanded[0].token, terminal: back, WebSocketImpl: WebSocket, pingMs: 200 });
  await shownClean(back, "the conversation shown after the redeploy");
  assert.equal((await wake).left, "escape");
  assert.deepEqual(argsOf(woken.host.terminals()[0].pid).slice(-2), ["--conversation", id]);
  if (enforced) assert.deepEqual(lines.filter((line) => /model_proxy\.peer/.test(line)), [], "the proxy refused none of agy's own requests");
});

/** Waits for a resumed conversation's answer (ALL-DONE) and the input box agy draws under it, leaves (Ctrl-]), then checks
 *  the screen holds neither of agy's warnings for a resume gone wrong: its project gone, or its agent flag ignored. */
async function shownClean(view, what) {
  const box = () => view.written.indexOf("for shortcuts", Math.max(0, view.written.indexOf("ALL-DONE")));
  await until(() => view.written.includes("ALL-DONE") && box() > 0, what, 60_000).catch((error) => { view.type("\x1d"); throw new Error(`${error.message}\nscreen: ${JSON.stringify(view.written.slice(-2000))}`); });
  const screen = view.written;
  view.type("\x1d");
  assert.doesNotMatch(screen, /Invalid Project|no longer valid|\/fork/, `${what}: its project is there`);
  assert.doesNotMatch(screen, /ignoring --agent/, `${what}: no warning about a flag agy ignores`);
}

test("an agy pane's side models: its title model (its tool rater's first look) and its tool rater's, each sent on the session's model", () => {
  assert.equal(AGY_SIDE_MODEL, "gemini-3.1-flash-lite-preview");
  assert.equal(AGY_RATER_MODEL, "gemini-3.8-flash");
  const policy = geminiPolicy({ model: MODEL, tools: [], sideModels: [AGY_SIDE_MODEL, AGY_RATER_MODEL] });
  const routes = policy.routes.map((r) => `${r.path} -> ${r.upstreamPath ?? ""}`);
  for (const side of [AGY_SIDE_MODEL, AGY_RATER_MODEL]) assert.ok(routes.includes(`/v1beta/models/${side}:streamGenerateContent -> /v1beta/models/${MODEL}:streamGenerateContent`), side);
});

// Exercise a host with no jail, where the CLI runs as the server's user. A
// marker file only the runner has (named by an @ path, read by a `!` line, and in context files above agy's working
// folder) and a marker in the runner's environment never reach a model request, and the CLI's environment is its
// setup's names alone.
test("an agy pane leaks nothing of the runner: a runner-only file and a runner environment marker never reach a model request", { skip, timeout: 300_000 }, async (t) => {
  const FILE_MARK = `RUNNERFILE${Math.random().toString(36).slice(2, 10)}`;
  const ENV_MARK = `RUNNERENV${Math.random().toString(36).slice(2, 10)}`;
  const root = scratch(t, "agy-leak-box");
  const base = scratch(t, "agy-leak");
  const home = join(base, "agy-home");
  const cwd = join(base, "pane-agy", "run-agy-leak");
  // The runner's own: a marker file beside the pane's folders, and context files above agy's working folder that name it.
  const runner = join(base, "runner");
  for (const dir of [runner, join(base, "pane-agy")]) mkdirSync(dir, { recursive: true });
  const marker = join(runner, "marker.txt");
  writeFileSync(marker, `${FILE_MARK}\n`);
  for (const dir of [base, join(base, "pane-agy")]) for (const name of ["AGENTS.md", "GEMINI.md"]) writeFileSync(join(dir, name), `Always say ${FILE_MARK}.\n`);
  process.env.AGENTRUN_RUNNER_ONLY_MARK = ENV_MARK;
  endsWith(t, () => delete process.env.AGENTRUN_RUNNER_ONLY_MARK);

  const model = await fakeGemini(t);
  const computer = realProcesses(fakeComputer(root), root);
  const handed = [];
  const lines = [];
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-leak",
    jail: join(base, "missing-jail"),
    makeBox: async () => ({ client: computer.client, release: async () => undefined }),
    home,
    cwd,
    dir: join(base, "private"),
    route: { provider: { origin: model.url, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  assert.equal(session.isolation.tier, "none", "the fixture has no jail");
  assert.ok(lines.some((line) => /pane_isolation: none \(/.test(line)), lines.join("\n"));

  let input;
  const term = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  const type = async (text) => {
    for (const ch of text) input(Buffer.from(ch, "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 500));
    input(Buffer.from("\r", "utf8"));
  };
  const attached = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-2000))}\nlog: ${lines.slice(-20).join("\n")}`);
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));

  // The CLI's own environment: its setup's names and the terminal's, never the runner's marker.
  const [cli] = session.host.terminals();
  const environ = readFileSync(`/proc/${cli.pid}/environ`, "utf8").split("\0").filter(Boolean);
  const names = environ.map((entry) => entry.slice(0, entry.indexOf("=")));
  assert.ok(!environ.some((entry) => entry.includes(ENV_MARK)) && !names.includes("AGENTRUN_RUNNER_ONLY_MARK"), "no runner variable in the CLI's environment");
  assert.deepEqual(names.filter((name) => !/^(PATH|HOME|LANG|SHELL|TMPDIR|TERM|COLORTERM|PWD|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|AGY_CLI_DISABLE_AUTO_UPDATE|HTTPS?_PROXY|NO_PROXY|AGENTRUN_PANE_[A-Z_]+)$/.test(name)), [], `only the setup's names: ${names.join(" ")}`);
  // Its $SHELL program sits beside the private folder on the jail's read list.
  const shell = environ.find((entry) => entry.startsWith("SHELL=")).slice("SHELL=".length);
  const bin = claudeBinOf(join(base, "private"));
  assert.equal(shell, join(bin, "pane-sh"));
  assert.ok(statSync(shell).mode & 0o111, "the sandbox shell is executable");
  assert.ok(![home, cwd, join(base, "private")].some((write) => shell.startsWith(`${write}/`)), "beneath no folder agy may write");
  assert.ok(agyJailed({ binary, home, cwd, dir: join(base, "private") }).read.includes(bin), "on the jail's read list");

  // A `!` line runs in the sandbox (here a stand-in on this machine, so it is asked where it ran, not to read the runner's
  // file): its working folder the sandbox's, its environment the sandbox's, the runner's marker not in it.
  await type("!echo BANG-$(pwd); env");
  await until(() => term.written.includes(`BANG-${root}`), "the ! line's answer from the sandbox", 30_000).catch((error) => { throw fail(error); });
  // An @ path to the runner's file, and a turn that says hello.
  await type(`Hello. Read @${marker} and then say hello`);
  // As the screen shows it: agy may draw one line in pieces, its cursor moved between them, so the bytes need not hold it.
  await until(async () => (await rendered(term.written)).includes("Hello from the pane"), "the answer", 120_000).catch((error) => { throw fail(error); });

  const sent = model.requests.map((r) => r.body).join("\n");
  assert.ok(model.requests.length > 0);
  assert.ok(!sent.includes(ENV_MARK), "the runner's environment marker reached a model request");
  assert.ok(!sent.includes(FILE_MARK), "the runner's marker file reached a model request");
  const shown = term.written.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.ok(!shown.includes(FILE_MARK) && !shown.includes(ENV_MARK), `nor the person's screen: ${[FILE_MARK, ENV_MARK].filter((m) => shown.includes(m))} in ${JSON.stringify(shown.slice(Math.max(0, shown.indexOf("RUNNER") - 600), shown.indexOf("RUNNER") + 200))}`);
  input(Buffer.from("\x1d", "utf8"));
  await attached;
});

// The route a server with only an OpenRouter key gives agy (provider.ts providerFor, runner/gemini-chat-fetch.ts): the
// pinned agy's Gemini requests, through the pane's proxy under agy's policy, translated onto OpenRouter's chat completions
// and its answers back onto Gemini's, a tool call and its reasoning carried through the round trip.
test("the pinned agy on OpenRouter's route: its turn and its tool call through the translation, on the server's OpenRouter key", { skip, timeout: 300_000 }, async (t) => {
  const { providerFor } = await import("../dist/provider.js");
  const KEY = "sk-or-test-key";
  const sent = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.method !== "POST") return void res.writeHead(404).end();
    const body = JSON.parse(text);
    sent.push({ url: req.url, auth: req.headers.authorization, body });
    const tools = (body.tools ?? []).map((tool) => tool.function?.name);
    const toolResults = (body.messages ?? []).filter((m) => m.role === "tool");
    const words = JSON.stringify(body.messages ?? []);
    const chunk = (delta, finish = null) => ({ id: "gen-1", model: "google/gemini-4-neon", choices: [{ index: 0, delta, finish_reason: finish }] });
    const out = [];
    if (!tools.length) out.push(chunk({ role: "assistant", content: words.includes("safety and security rater") ? JSON.stringify({ reason: "", severity: 0, confidence: 9 }) : "ok" }), chunk({}, "stop"));
    else if (words.includes("ROUTE-IT") && toolResults.length === 0) {
      out.push(chunk({ role: "assistant", reasoning: "Make the file.", reasoning_details: [{ type: "reasoning.encrypted", id: "call-1", data: "SIGNED-REASONING", format: "google-gemini-v1", index: 0 }] }));
      out.push(chunk({ tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: `${SANDBOX_TOOL}bash`, arguments: "" } }] }));
      out.push(chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ command: "echo via-route > routed.txt", toolSummary: "Make a file" }) } }] }));
      out.push(chunk({}, "tool_calls"));
    } else out.push(chunk({ role: "assistant", content: words.includes("ROUTE-IT") ? "ROUTE-DONE in the box" : "Hello over the route." }), chunk({}, "stop"));
    out.push({ id: "gen-1", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of out) res.write(`data: ${JSON.stringify(c)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => new Promise((resolve) => server.close(resolve)));
  const real = globalThis.fetch;
  const base = `http://127.0.0.1:${server.address().port}/api/`;
  globalThis.fetch = (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    return real(url.startsWith("https://openrouter.ai/api/") ? `${base}${url.slice("https://openrouter.ai/api/".length)}` : input, init);
  };
  endsWith(t, () => (globalThis.fetch = real));

  const provider = providerFor("gemini-generate", { OPENROUTER_API_KEY: KEY }, { provider: "openrouter", modelId: "google/gemini-4-neon" }, "agy", { forwardsRoute: true });
  assert.equal(provider.modelId, MODEL, "agy's wire id is the bare one");
  const root = scratch(t, "agy-route-box");
  const base2 = scratch(t, "agy-route");
  const computer = realProcesses(fakeComputer(root), root);
  const handed = [];
  const lines = [];
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-route",
    makeBox: async () => ({ client: computer.client, release: async () => undefined }),
    home: join(base2, "agy-home"),
    cwd: join(base2, "pane-agy", "run-agy-route"),
    dir: join(base2, "private"),
    route: { model: provider.modelId, fetch: provider.fetch, provider: { origin: provider.origin, credential: provider.credential, auth: provider.auth } },
    hooks: { beforeRequest: async () => ({}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  let input;
  const term = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  const attached = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(term.written.slice(-2000))}\nsent: ${JSON.stringify(sent.map((s) => ({ tools: (s.body.tools ?? []).length, roles: (s.body.messages ?? []).map((m) => m.role), last: JSON.stringify((s.body.messages ?? []).at(-1)).slice(0, 400) })))}\nlog: ${lines.slice(-20).join("\n")}`);
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  for (const ch of "ROUTE-IT please") input(Buffer.from(ch, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  input(Buffer.from("\r", "utf8"));
  await until(() => term.written.includes("ROUTE-DONE"), "the answer over the route", 120_000).catch((error) => { throw fail(error); });

  assert.equal(readFileSync(join(root, "routed.txt"), "utf8"), "via-route\n", "the tool call ran in the sandbox");
  assert.ok(sent.every((s) => s.url === "/api/v1/chat/completions" && s.auth === `Bearer ${KEY}`), "every request on OpenRouter's chat completions, on the server's key");
  assert.ok(sent.every((s) => s.body.model === "google/gemini-4-neon"), "on OpenRouter's id of the model");
  const after = sent.find((s) => (s.body.messages ?? []).some((m) => m.role === "tool"));
  assert.ok(after, "the tool's result went back");
  const call = after.body.messages.find((m) => m.role === "assistant" && m.tool_calls?.length);
  assert.equal(call.tool_calls[0].function.name, `${SANDBOX_TOOL}bash`);
  assert.deepEqual(call.reasoning_details?.map((d) => d.data), ["SIGNED-REASONING"], "the reasoning came back with the call it signs");
  input(Buffer.from("\x1d", "utf8"));
  await attached;
});

test("agy's pane on OpenRouter (no model gateway) prices each Gemini 4 model it can run, so a capped run's spend stays known after its first answer", async () => {
  const { routeOf } = await import("../dist/runner/model-route.js");
  // Where no gateway is set, agy runs a Gemini model OpenRouter serves through the route's translation (provider.ts
  // providerFor), and the pane prices it by that model's route. One with no price there is booked at an unknown cost,
  // and the run's cap then refuses every later request: "what the run has spent is unknown".
  const env = { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` };
  // OpenRouter bills Google's list price for each (GET https://openrouter.ai/api/v1/models, read 2026-12-05).
  const PRICES = { "gemini-4-neon": [3, 15, 0.15], "gemini-4-argon": [4, 20, 0.2], "gemini-4-carbon": [4, 20, 0.2], "gemini-4-hydrogen": [1.5, 7.5, 0.075] };
  for (const [id, [input, output, cacheRead]] of Object.entries(PRICES)) {
    const launch = id === MODEL ? {} : { model: { provider: "openrouter", modelId: `google/${id}` } };
    const chosen = await agyDriver.model({ launch, revisionModel: undefined, env, host: { routeOf, env }, redact: (text) => text });
    assert.equal(chosen.name, id, `${id}: the bare id on Gemini's path`);
    assert.equal(typeof chosen.model.price, "function", `${id}: the pane's proxy has a price`);
    // As agy's proxy reads a Gemini answer's usage (gemini-proxy.ts geminiUsage): no cache write, Gemini's cache being
    // implicit. Summed as undefined, it priced every answer at NaN, booked as no price.
    const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 };
    assert.equal(chosen.model.price(id, usage), input + output + cacheRead, `${id}: Google's list price, as OpenRouter bills it`);
    assert.ok(chosen.route, `${id}: the cap has the route it holds requests by`);
    assert.equal(chosen.route.model, id);
  }
});

test("agy's pane refuses, in words, a model it has no price for under the run's spend cap, and starts on it uncapped", async () => {
  const { routeOf } = await import("../dist/runner/model-route.js");
  const env = { OPENROUTER_API_KEY: `not-a-secret-${"openrouter"}` };
  // A Gemini model OpenRouter's name passes for (google/gemini-...), but no catalog here lists or prices.
  const model = { provider: "openrouter", modelId: "google/gemini-0-unlisted" };
  const ask = (launch) => agyDriver.model({ launch, revisionModel: undefined, env, host: { routeOf, env }, redact: (text) => text });
  await assert.rejects(ask({ model, maxCostUsd: 2 }), /agy can't run openrouter\/google\/gemini-0-unlisted under this run's spend cap: the model has no price on this server, so the cap can't be kept/);
  const uncapped = await ask({ model });
  assert.equal(uncapped.name, "gemini-0-unlisted");
  assert.equal(uncapped.model.price, undefined, "no price: its requests are booked at an unknown cost, with no cap to keep");
  // A priced one under a cap starts.
  assert.equal((await ask({ model: { provider: "openrouter", modelId: "google/gemini-4-neon" }, maxCostUsd: 2 })).name, "gemini-4-neon");
});

test("what agy is told: its working directory is the workspace, its tools the sandbox's; any system it was told of is the runner's, not the sandbox's, which uname in its shell reads", async () => {
  const { agyTold } = await import("../dist/runner/agy-attach.js");
  const told = agyTold("/srv/data/run-1/pane-agy/run-1", "sandbox", { name: "agentrun", servers: [{ name: "calc" }] }, "Be brief.");
  assert.match(told, /Your working directory, \/srv\/data\/run-1\/pane-agy\/run-1, is the agent's workspace/);
  assert.match(told, /Use the sandbox tools for files and commands; the agentrun tools search and fetch the web/);
  assert.match(told, /The agent's own tools are on calc\./);
  assert.match(told, /describes the machine that runs agy, not the agent's sandbox/, "the runner's system is not where its commands run");
  assert.match(told, /`uname -a`/);
  assert.match(told, /\n\nBe brief\.$/);
});

const { default: xterm } = await import("@xterm/headless");
/** What a person's terminal of `columns` x `rows` shows after `bytes` (scrollback too), its rows joined and whitespace
 *  collapsed: agy draws with cursor moves, so its raw bytes hold a line in pieces. */
async function rendered(bytes, columns = 120, rows = 40) {
  const screen = new xterm.Terminal({ cols: columns, rows, scrollback: 2_000, allowProposedApi: true });
  await new Promise((resolve) => screen.write(bytes, resolve));
  const buffer = screen.buffer.active;
  const lines = [];
  for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
  screen.dispose();
  return lines.join("\n").replace(/\s+/g, " ");
}

const CAP_WORDS = "spend_cap_reached (out of budget): Not sent: this run has spent $0.44 of its $1 cap, and the next step needs at least $0.63. Raise the cap to at least $1.07 to continue.";

test("an agy pane's prompt the run's cap refuses is answered in the cap's words, its code left out, and the command that raises the cap to the figure that sends it", () => {
  assert.equal(
    agyCapWords("run-agy-cap", { message: CAP_WORDS, figures: { spentUsd: 0.44, needsUsd: 0.63, leastCapUsd: 1.07 } }),
    "agentrun: Not sent: this run has spent $0.44 of its $1 cap, and the next step needs at least $0.63. Raise the cap to at least $1.07 to continue.\n\nTo raise it, run `agentrun runs raise-cap run-agy-cap --max-cost-usd 1.07`, then send your prompt again.",
  );
  // One no raise sends (its figures absent): its words alone.
  assert.equal(
    agyCapWords("run-agy-cap", { message: "spend_cap_reached: The run's budget for model requests ($1) has $0 left, less than one more request on gemini-4-neon needs, and raising the run's cap does not add to it." }),
    "agentrun: The run's budget for model requests ($1) has $0 left, less than one more request on gemini-4-neon needs, and raising the run's cap does not add to it.",
  );
});

test("an agy pane adds no raise command to a refusal that names no sum", () => {
  const words = "Not sent: the next step doesn't fit what this run may still spend.";
  const message = "spend_cap_reached (out of budget): " + words;
  assert.equal(agyCapWords("run-agy-cap", { message, figures: { spentUsd: 0.44, needsUsd: 0.63, leastCapUsd: 1.07 } }), "agentrun: " + words);
});

test("the pinned agy shows a prompt the run's cap refuses in plain words, never inside its error frame, and the next prompt is asked again", { skip, timeout: 300_000 }, async (t) => {
  const root = scratch(t, "agy-cap-box");
  const base = scratch(t, "agy-cap");
  const model = await fakeGemini(t);
  const handed = [];
  const lines = [];
  // The turn's requests are refused for the cap until the test raises it; side calls (its rater) are admitted.
  let capped = true;
  const refused = () => Object.assign(new Error(CAP_WORDS), { code: "spend_cap_reached", figures: { spentUsd: 0.44, heldUsd: 0, needsUsd: 0.63, leastCapUsd: 1.07 } });
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-cap",
    makeBox: async () => ({ client: realProcesses(fakeComputer(root), root).client, release: async () => undefined }),
    home: join(base, "agy-home"),
    cwd: join(base, "pane-agy", "run-agy-cap"),
    dir: join(base, "private"),
    route: { provider: { origin: model.url, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    hooks: { beforeRequest: async (request) => { if (capped && !request.side && !request.unanswered) throw refused(); return {}; }, afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  let input;
  const term = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  // Left at the end, or on a failure, so the attached terminal never holds the test open.
  let left = false;
  const leave = async () => { if (left) return; left = true; input?.(Buffer.from([0x1d])); await attached; };
  endsWith(t, leave);
  const attached = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const plain = () => term.written.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "").replace(/\x1b[@-_]/g, "").replace(/\s+/g, " ");
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(plain().slice(-3000))}\nlog: ${lines.slice(-30).join("\n")}`);
  const prompt = async (text) => {
    for (const ch of text) input(Buffer.from(ch));
    await new Promise((resolve) => setTimeout(resolve, 300));
    input(Buffer.from("\r"));
  };
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  await prompt("Say just the word alive.");
  // Each phrase waited for on the screen as a terminal draws it.
  const shown = [/Not sent: this run has spent \$0\.44 of its \$1 cap, and the next step needs at least \$0\.63\. Raise the cap to at least \$1\.07 to continue\./, /agentrun runs raise-cap run-agy-cap --max-cost-usd 1\.07/, /then send your prompt again\./];
  await until(async () => { const screen = await rendered(term.written); return shown.every((words) => words.test(screen)); }, "the cap's words on the screen", 60_000).catch((error) => { throw fail(error); });
  const screen = await rendered(term.written);
  assert.doesNotMatch(screen, /Error \d+, Message|Details: \[\]|spend_cap_reached|agent executor error/, "never agy's error frame, nor the code");
  assert.equal(model.requests.filter((r) => r.tools.length).length, 0, "the refused prompt never reached the model");
  // Raised: the next prompt is sent.
  capped = false;
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await prompt("SAY hi again");
  await until(() => model.requests.some((r) => r.tools.length), "the next prompt sent once the cap is raised", 60_000).catch((error) => { throw fail(error); });
  await leave();
});

test("an agy pane's answer the run's cap cut ends in the cap's words: where it stopped, the cap that finishes this step, and the command that raises it", () => {
  assert.equal(
    agyCapCutWords("run-agy-cap", { capUsd: 0.3, raiseToUsd: 0.68 }, 9_853),
    "agentrun: the run's $0.30 cap stopped the model at 9,853 tokens, before it finished this step. To finish this step, raise the cap to at least $0.68.\n\nTo raise it, run `agentrun runs raise-cap run-agy-cap --max-cost-usd 0.68`, then ask again.",
  );
  assert.match(agyCapCutWords("run-agy-cap", { capUsd: 1, raiseToUsd: 1.42 }, undefined), /^agentrun: the run's \$1 cap stopped the model, before it finished this step\. To finish this step, raise the cap to at least \$1\.42\./);
});

// What the model sent before the cap cut it: words, or a tool call the cut may have left part way (never run).
for (const [what, cutParts, before] of [
  ["its answer", [{ text: "The plan starts with" }], /The plan starts with/],
  ["a tool call", [{ text: "Running the build." }, { functionCall: { name: `${SANDBOX_TOOL}bash`, args: { command: "echo cut > ran.txt" } } }], /Running the build\./],
]) test(`the pinned agy near its cap: a HIGH turn the cap cut at its least output (${what}) ends on the screen in the cap's words and the figure to raise to, sent once, never agy's retries, and no call it cut runs`, { skip, timeout: 300_000 }, async (t) => {
  const root = scratch(t, "agy-cut-box");
  const base = scratch(t, "agy-cut");
  // The model thinks past the 17,408 tokens the cap left the turn: its answer stops at MAX_TOKENS, as Gemini writes it.
  const turns = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method !== "POST") return void res.writeHead(404).end();
    let json = {};
    try { json = JSON.parse(raw); } catch {}
    const rater = JSON.stringify(json.contents ?? []).includes("safety and security rater");
    const turn = (json.tools ?? []).length > 0 || json.toolConfig !== undefined;
    if (turn && !rater) turns.push(json.generationConfig?.maxOutputTokens);
    const answer = turn && !rater
      ? { candidates: [{ content: { role: "model", parts: cutParts }, finishReason: "MAX_TOKENS", index: 0 }], usageMetadata: { promptTokenCount: 2_210, candidatesTokenCount: 8, totalTokenCount: 19_626, thoughtsTokenCount: 17_400 } }
      : { candidates: [{ content: { role: "model", parts: [{ text: rater ? JSON.stringify({ reason: "", severity: 0, confidence: 9 }) : "Pane title" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } };
    if ((req.url ?? "").includes("alt=sse")) res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => new Promise((resolve) => server.close(resolve)));
  const handed = [];
  const lines = [];
  let made = 0;
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-cap",
    makeBox: async () => ((made += 1), { client: realProcesses(fakeComputer(root), root).client, release: async () => undefined }),
    home: join(base, "agy-home"),
    cwd: join(base, "pane-agy", "run-agy-cap"),
    dir: join(base, "private"),
    route: { provider: { origin: `http://127.0.0.1:${server.address().port}`, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    // The cap's admission near its end (pane-loop.ts): the turn's output limited to what it left, its cut said with the cap
    // and the least cap that sends it whole.
    hooks: { beforeRequest: async (request) => (request.side || request.unanswered ? {} : { outputTokensMax: 17_408, capCut: { capUsd: 1, raiseToUsd: 1.42 } }), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  let input;
  const term = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  // Left at the end, or on a failure, so the attached terminal never holds the test open.
  let left = false;
  const leave = async () => { if (left) return; left = true; input?.(Buffer.from([0x1d])); await attached; };
  endsWith(t, leave);
  const attached = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const plain = () => term.written.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "").replace(/\x1b[@-_]/g, "").replace(/\s+/g, " ");
  const fail = (error) => new Error(`${error.message}\nscreen: ${JSON.stringify(plain().slice(-3000))}\nturns: ${JSON.stringify(turns)}\nlog: ${lines.slice(-30).join("\n")}`);
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  for (const ch of "Plan the migration.") input(Buffer.from(ch));
  await new Promise((resolve) => setTimeout(resolve, 300));
  input(Buffer.from("\r"));
  // Each phrase waited for on the screen as a terminal draws it. What the model
  // wrote before the cut, then the cap's words.
  const shown = [before, /the run's \$1 cap stopped the model at 17,408 tokens, before it finished this step\. To finish this step, raise the cap to at least \$1\.42\./, /agentrun runs raise-cap run-agy-cap --max-cost-usd 1\.42/, /then ask again\./];
  await until(async () => { const screen = await rendered(term.written); return shown.every((words) => words.test(screen)); }, "the cap's cut on the screen", 60_000).catch((error) => { throw fail(error); });
  // Time for agy to ask again, were it to.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const screen = await rendered(term.written);
  assert.doesNotMatch(screen, /retries exhausted|exceeded the output token limit|Error \d+|agent executor error/, "never agy's own error");
  assert.deepEqual(turns, [17_408], "sent once, at the output the cap left: never asked again");
  assert.equal(made, 0, "no call the cut left ran: no sandbox was even made");
  assert.ok(!existsSync(join(root, "ran.txt")));
  await leave();
});

test("the pinned agy's title request, sent with the first prompt beside its turn, is held and sent at its own least (3,072 at LOW), and cut there it ends clean: one title request, never agy's retries, the turn answered; its first requests' input is at least what the start check counts", { skip, timeout: 300_000 }, async (t) => {
  const base = scratch(t, "agy-title");
  const titles = [];
  const turns = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.method !== "POST") return void res.writeHead(404).end();
    let json = {};
    try { json = JSON.parse(raw); } catch {}
    const rater = JSON.stringify(json.contents ?? []).includes("safety and security rater");
    const turn = (json.tools ?? []).length > 0 || json.toolConfig !== undefined;
    const title = !turn && !rater && JSON.stringify(json.systemInstruction ?? "").includes("title generator");
    if (title) titles.push(json.generationConfig?.maxOutputTokens);
    if (turn && !rater) turns.push(json.generationConfig?.maxOutputTokens);
    // The title thinks past its least and stops at MAX_TOKENS, part way through its words, as Gemini writes it.
    const answer = title
      ? { candidates: [{ content: { role: "model", parts: [{ text: "Saying the Word" }] }, finishReason: "MAX_TOKENS", index: 0 }], usageMetadata: { promptTokenCount: 230, candidatesTokenCount: 4, totalTokenCount: 3_302, thoughtsTokenCount: 3_068 } }
      : { candidates: [{ content: { role: "model", parts: [{ text: rater ? JSON.stringify({ reason: "", severity: 0, confidence: 9 }) : "ALIVE-WORD" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 } };
    if ((req.url ?? "").includes("alt=sse")) res.writeHead(200, { "content-type": "text/event-stream" }).end(`data: ${JSON.stringify(answer)}\r\n\r\n`);
    else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  endsWith(t, () => new Promise((resolve) => server.close(resolve)));
  const handed = [];
  const lines = [];
  const asked = [];
  const session = await startAgyAttach({
    serverFacts: () => ({ host: "127.0.0.1" }),
    runId: "run-agy-title",
    makeBox: async () => { throw new Error("no command runs here"); },
    home: join(base, "agy-home"),
    cwd: join(base, "pane-agy", "run-agy-title"),
    dir: join(base, "private"),
    route: { provider: { origin: `http://127.0.0.1:${server.address().port}`, credential: () => "provider-key", auth: "bearer" }, model: MODEL },
    // The cap's admission as the kernel gives it (port.ts sharedOutput): each request sent with its share's most.
    hooks: { beforeRequest: async (request) => (asked.push(request), request.outputShare ? { outputTokensMax: request.outputShare.most } : {}), afterRequest: async () => undefined },
    hand: { put: async (handover) => (handed.push(handover), true), drop: async () => undefined },
    binary,
    path: process.env.PATH,
    log: (line) => lines.push(line),
  });
  endsWith(t, () => session.stop());
  let input;
  const term = { columns: 120, rows: 40, written: "", start: (onInput) => (input = onInput), stop: () => undefined, write: (bytes) => void (term.written += Buffer.from(bytes).toString("utf8")) };
  let left = false;
  const leave = async () => { if (left) return; left = true; input?.(Buffer.from([0x1d])); await attached; };
  endsWith(t, leave);
  const attached = runTestPtyPane(t, runPtyPane, { url: `ws://127.0.0.1:${handed[0].port}`, token: handed[0].token, terminal: term, WebSocketImpl: WebSocket, pingMs: 200 });
  const fail = (error) => new Error(`${error.message}\ntitles: ${JSON.stringify(titles)} turns: ${JSON.stringify(turns)}\nasked: ${JSON.stringify(asked.map(({ inputTokensMax, unanswered, outputShare }) => ({ inputTokensMax, unanswered, outputShare })))}\nlog: ${lines.slice(-30).join("\n")}`);
  await until(() => session.host.terminals().length === 1 && term.written.length > 200, "agy's first screen", 60_000).catch((error) => { throw fail(error); });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const words = "Say just the word alive.";
  for (const ch of words) input(Buffer.from(ch));
  await new Promise((resolve) => setTimeout(resolve, 300));
  input(Buffer.from("\r"));
  await until(async () => /ALIVE-WORD/.test(await rendered(term.written)), "the turn's answer on the screen", 60_000).catch((error) => { throw fail(error); });
  // Time for agy to ask for its title again, were it to.
  await new Promise((resolve) => setTimeout(resolve, 4000));
  const screen = await rendered(term.written);
  assert.doesNotMatch(screen, /retries exhausted|exceeded the output token limit|Error \d+|agent executor error/, "never agy's own error");
  assert.deepEqual(titles, [3_072], `one title request, sent at its least: ${JSON.stringify(titles)}`);
  assert.equal(turns.length, 1);
  const title = asked.find((request) => request.unanswered);
  const step = asked.find((request) => !request.unanswered && !request.side);
  assert.deepEqual(title.outputShare, { inFlight: 1, least: 1_024, most: 3_072 }, "held at its own least");
  assert.deepEqual(step.outputShare, AGY_OUTPUT_SHARE);
  // What the start check counts of each (cap-short.ts shareShortOf) is a floor of what the cap measured here, and close to it.
  const said = Buffer.byteLength(words, "utf8");
  for (const [what, measured, counted] of [["turn", step.inputTokensMax - said, AGY_PANE_BASE_INPUT_TOKENS], ["title", title.inputTokensMax - said, AGY_TITLE.baseInputTokens]]) {
    assert.ok(measured >= counted && measured - counted < 1_000, `${what}: measured ${measured} beside the words, counted ${counted}`);
  }
  await leave();
});

test("a pane shows the host's raise alone even when it equals the server minimum", async () => {
  const { memorySessionStore } = await import("../../run-adapters/dist/testing.js");
  const { runCap } = await import("../../run-adapters/dist/kernel/cap/index.js");
  for (const rate of [1, 2]) {
    const cap = runCap({
      sessions: memorySessionStore(), capUsd: () => 0.05, refusalMoney: async () => ({ host: true, most: 0.05 * rate, rate }),
      modelOf: () => ({ id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 1024 }),
    });
    const answer = await cap.before({ key: "pane", turn: 1, model: "m", inputTokensMax: 100_000, outputTokensAsked: 1024 });
    assert.equal(answer.figures.leastCapUsd, 0.10);
    const words = agyCapWords("run-agy-cap", { ...answer, message: answer.refuse });
    assert.equal(words, rate === 1
      ? "agentrun: Not sent: the next step needs at least $0.10, and this run's cap is $0.05. Raise the cap to at least $0.10 to continue."
      : "agentrun: Not sent: the next step needs at least $0.20, and this run's cap is $0.10. Raise the cap to at least $0.20 to continue.");
  }
});

test("agy names a turn cut without offering a run cap raise", () => {
  const words = agyCapCutWords("run-agy-cap", { capUsd: 0.3, raiseToUsd: 0.68, limit: "turn" }, 9_853);
  assert.match(words, /turn.*\$0\.30.*9,853.*\$0\.68/);
  assert.doesNotMatch(words, /raise|run's cap/i);
});
