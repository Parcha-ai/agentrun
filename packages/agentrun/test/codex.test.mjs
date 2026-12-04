// `agentrun codex` (EXPERIMENTAL): a pane, a run that is a live Codex session, and the person's own Codex TUI attached to
// it as a client alone. Against a stand-in server (the run's create, its read and the attach route's WebSocket) and a
// stand-in codex that dials the --remote socket it is given: the CLI asks for the pane, waits for the session, carries
// the TUI's handshake to the server with its token (the TUI never holds it), and leaves the session running when the TUI
// exits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join, relative } from "node:path";
import { test } from "node:test";
import { cli, scratch as scratchOf } from "./support.mjs";

/** A scratch HOME whose Codex config and cache are its own: none of this machine's (CODEX_HOME, XDG_CACHE_HOME). */
function scratch(name, codexConfig) {
  const { dir, env } = scratchOf(name);
  for (const key of ["CODEX_HOME", "AGENTRUN_CODEX_HOME", "AGENTRUN_CODEX_AGENT", "CODEX_BIN"]) delete env[key];
  env.XDG_CACHE_HOME = join(dir, ".cache");
  if (codexConfig !== undefined) {
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".codex", "config.toml"), codexConfig);
  }
  return { dir, env };
}

const TOKEN = "cli-test-token-0123456789";

/** A codex that dials `--remote unix://SOCK`, sends a WebSocket handshake and "hello", and writes what it saw. */
const FAKE_CODEX = `#!/usr/bin/env node
import { connect } from "node:net";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex-cli " + (process.env.FAKE_CODEX_VERSION || "0.172.0"));
  process.exit(0);
}
const sock = args[args.indexOf("--remote") + 1].slice("unix://".length);
const c = connect(sock, () => c.write("GET / HTTP/1.1\\r\\nHost: localhost\\r\\nAuthorization: Bearer nope\\r\\nOrigin: http://x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"));
let got = "";
c.on("data", (d) => {
  got += d.toString("latin1");
  if (got.includes("\\r\\n\\r\\n") && !got.includes("hello")) c.write("hello");
  if (got.endsWith("hello")) {
    writeFileSync(process.env.SAW, JSON.stringify({ args, self: process.argv[1], got, cwd: process.cwd(), files: readdirSync(process.cwd()), key: process.env.AGENTRUN_API_KEY ?? null, home: process.env.CODEX_HOME ?? null, homeThere: existsSync(process.env.CODEX_HOME ?? ""), config: existsSync(process.env.CODEX_HOME + "/config.toml") ? readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8") : null }));
    c.end();
    process.exit(0);
  }
});
`;

async function standIn(t, { readyAfter = 2, readyAtMs, agent = "coder", startingReads = 0 } = {}) {
  const seen = { creates: [], upgrades: [], other: [], probes: 0, reads: 0, firstProbe: undefined, attachedAt: undefined, sessions: [] };
  let status = "queued";
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "POST" && req.url === `/v2/agents/${agent}/runs`) {
      seen.creates.push(JSON.parse(body));
      return res.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-7", status: "queued" }));
    }
    if (req.method === "GET" && req.url === "/v2/runs/run-7") seen.reads += 1;
    // A server still opening its store answers 503 (a restart's first seconds).
    if (req.method === "GET" && req.url === "/v2/runs/run-7" && seen.reads <= startingReads) return res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unavailable", message: "AgentRun is starting: its store is opening. Send the request again in 2 s.", retryable: true } }));
    if (req.method === "GET" && req.url === "/v2/runs/run-7") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-7", status }));
    seen.other.push(`${req.method} ${req.url}`);
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    seen.upgrades.push({ url: req.url, authorization: req.headers.authorization, origin: req.headers.origin });
    if (req.url !== "/v2/runs/run-7/attach/codex" || req.headers.authorization !== `Bearer ${TOKEN}`) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    // Not up for the first probes (or until readyAtMs after the first): the session comes up later.
    seen.firstProbe ??= Date.now();
    const up = readyAtMs === undefined ? ++seen.probes > readyAfter : (++seen.probes, Date.now() - seen.firstProbe >= readyAtMs);
    if (!up) return socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    seen.attachedAt ??= Date.now();
    // How each session connection ended: its first bytes after the handshake, and whether it ended (a FIN) or was reset.
    const session = { first: undefined, ended: false, reset: false };
    seen.sessions.push(session);
    socket.once("data", (chunk) => (session.first = [...chunk.subarray(0, 8)]));
    socket.once("end", () => (session.ended = true));
    socket.once("error", () => (session.reset = true));
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2`, end: () => void (status = "cancelled") };
}

test("agentrun codex --agent: a pane asked for, the TUI attached through the server on the CLI's token, the session left running at its exit", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex");
  const { seen, base } = await standIn(t);
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const saw = join(dir, "saw.json");
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex, "--max-cost-usd", "2", "--", "-C", "/workspace/app"]);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "Codex session" }, pane: "codex", max_cost_usd: 2 }]);
  const tui = JSON.parse(readFileSync(saw, "utf8"));
  assert.deepEqual(tui.args.slice(2), ["-C", "/workspace/app"], "the arguments after -- go to codex, no override added");
  assert.match(tui.got, /^HTTP\/1\.1 101 /, "the TUI's handshake reached the session");
  assert.equal(tui.key, null, "the TUI never holds the CLI's token");
  assert.ok((tui.home ?? "").startsWith(join(dir, ".cache", "agentrun", "codex-")), `a CODEX_HOME of its own, in the cache and not a temp folder (Codex refuses its helpers there): ${tui.home}`);
  assert.equal(tui.homeThere, true, "made before codex starts: Codex refuses a CODEX_HOME that is not there");
  assert.deepEqual([tui.cwd.startsWith(join(dir, ".cache", "agentrun")), tui.cwd.endsWith("/workspace"), tui.files], [true, true, []], `run in an empty folder of its own, which its @ file search reads: ${tui.cwd}`);
  assert.match(tui.config ?? "", /check_for_update_on_startup = false/);
  assert.match(tui.config ?? "", /^approval_policy = "never"\nsandbox_mode = "danger-full-access"$/m, "the session's permissions in the TUI's config, never as flags");
  assert.match(tui.config ?? "", /\[analytics\]\nenabled = false/);
  const relayed = seen.upgrades.at(-1);
  assert.deepEqual(relayed, { url: "/v2/runs/run-7/attach/codex", authorization: `Bearer ${TOKEN}`, origin: undefined }, "the CLI's token in place of the TUI's, no Origin");
  assert.ok(seen.probes >= 3, "it waited for the session");
  assert.deepEqual(seen.other, [], "nothing asked of the run at the TUI's exit");
  assert.match(out.err, /run run-7's session goes on\. To attach again: agentrun codex --run run-7\n  To end it: agentrun runs stop run-7\n/);
  assert.ok(!`${out.out}${out.err}`.includes(TOKEN), "the token is never printed");
});

test("the CLI's check that the session is up closes its WebSocket as one closes (a masked close, 1000), never a bare hang-up the server logs as a reset", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-probe-close");
  const { seen, base } = await standIn(t, { readyAfter: 1 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex]);
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.sessions.length, 2, "the check's connection, then the TUI's");
  const [check] = seen.sessions;
  assert.deepEqual(check.first?.slice(0, 2), [0x88, 0x82], `a final close frame, masked, two bytes long: ${JSON.stringify(check.first)}`);
  const [m0, m1, , , c0, c1] = check.first.slice(2);
  assert.equal(((c0 ^ m0) << 8) | (c1 ^ m1), 1000, "status 1000, a normal close");
  assert.deepEqual([check.ended, check.reset], [true, false], "ended with a FIN, not reset");
});

test("agentrun codex attaches within a moment of the session coming up, and reads the run no more than every 2 s while it waits", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-soon");
  const { seen, base } = await standIn(t, { readyAtMs: 2_300 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex]);
  assert.equal(out.code, 0, out.err);
  const late = seen.attachedAt - (seen.firstProbe + 2_300);
  assert.ok(late < 1_000, `the session came up 2.3 s after the first probe and was attached ${late} ms later`);
  assert.ok(seen.reads <= 3, `the run read ${seen.reads} times in 2.3 s`);
});

test("a server still starting (503 on the run's read, its store opening) is waited for like a pane not yet up, not a failure", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-starting");
  const { seen, base } = await standIn(t, { readyAtMs: 4_500, startingReads: 2 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex]);
  assert.equal(out.code, 0, out.err);
  assert.ok(seen.reads >= 3, `read past the 503s: ${seen.reads}`);
  assert.ok(seen.attachedAt !== undefined, "attached once the session came up");
  assert.match(out.err, /agentrun codex: starting\n/, "the wait says the server is starting");
});

test("agentrun codex --run attaches again, in a new conversation as codex opens one; flags are checked before any request", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-run");
  const { seen, base } = await standIn(t, { readyAfter: 0 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const run = (args) => cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", ...args, "--base-url", base, "--codex", codex]);
  const kept = await run(["--run", "run-7"]);
  assert.equal(kept.code, 0, kept.err);
  assert.deepEqual([seen.creates.length, seen.other.length], [0, 0]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).args.slice(2), ["-C", "/workspace"], "an attach again opens a new conversation, as codex does");

  for (const args of [["--agent", "a", "--run", "b"], ["--run", "run-7", "--keep"], ["--agent", "coder", "--hold-minutes", "5"], ["--run", "bad id"], ["--agent", "coder", "--effort", "xhigh"]]) {
    const refused = await run(args);
    assert.equal(refused.code, 2, `${args.join(" ")}: ${refused.err}`);
  }
  assert.deepEqual([seen.creates.length, seen.other.length], [0, 0], "a refused flag sends nothing");
});

test("the TUI starts in the box's folder unless told another, and gets no sandbox or approval flag (a resume refuses one)", async () => {
  const { tuiArgs } = await import("../lib/codex.mjs");
  assert.deepEqual(tuiArgs([]), ["-C", "/workspace"]);
  assert.deepEqual(tuiArgs(["--cd=/workspace/x", "fix it"]), ["--cd=/workspace/x", "fix it"]);
  assert.deepEqual(tuiArgs(["resume", "abc"]), ["-C", "/workspace", "resume", "abc"], "resume opens an earlier conversation");
});

test("with no --agent the CLI runs the agent named codex (AGENTRUN_CODEX_AGENT names another), at the effort of the person's own Codex config", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-own", 'model = "gpt-x"\nmodel_reasoning_effort = "xhigh"\nmodel_reasoning_summary = "detailed"\napi_key = "nope"\n\n[tui]\ntheme = "dark"\n\n[model_providers.x]\nbase_url = "http://nope"\n');
  const { seen, base } = await standIn(t, { readyAfter: 0, agent: "codex" });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const saw = join(dir, "saw.json");
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--base-url", base, "--codex", codex], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "Codex session" }, pane: "codex", effort: "high" }], "xhigh is a run's high");
  const config = JSON.parse(readFileSync(saw, "utf8")).config;
  assert.match(config, /^model_reasoning_effort = "xhigh"\nmodel_reasoning_summary = "detailed"$/m, "the person's own look and effort reach the TUI");
  assert.match(config, /\[tui\]\ntheme = "dark"/);
  assert.doesNotMatch(config, /gpt-x|api_key|base_url|model_providers/, "never their model, keys or providers: the run's model is the session's");

  const low = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--base-url", base, "--codex", codex, "--effort", "low"], { cwd: dir });
  assert.equal(low.code, 0, low.err);
  assert.equal(seen.creates.at(-1).effort, "low", "--effort over the config's");
});

test("a run's effort from the person's Codex config: minimal is low and xhigh high; a table's key, or none, is no effort", async () => {
  const { ownEffort } = await import("../lib/codex.mjs");
  assert.deepEqual(["minimal", "low", "medium", "high", "xhigh"].map((level) => ownEffort(`model_reasoning_effort = "${level}"\n`)), ["low", "low", "medium", "high", "high"]);
  assert.equal(ownEffort('[profiles.fast]\nmodel_reasoning_effort = "low"\n'), undefined);
  assert.equal(ownEffort(undefined), undefined);
});

test("the run's end while the TUI is attached closes the TUI, which would only try to reconnect, and says why", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-end");
  const { seen, base, end } = await standIn(t, { readyAfter: 0 });
  // A codex that stays attached until it is told to go.
  const codex = join(dir, "codex");
  writeFileSync(codex, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\nprocess.on('SIGTERM', () => process.exit(143));\n");
  chmodSync(codex, 0o755);
  setTimeout(end, 1_000);
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["codex", "--run", "run-7", "--base-url", base, "--codex", codex], { timeout: 30_000 });
  assert.equal(out.code, 0, out.err);
  assert.match(out.err, /run run-7 ended \(cancelled\)/);
  assert.deepEqual(seen.other, []);
});

// The agent is the project: in a checkout whose origin is on GitHub, `agentrun codex` runs the agent bound to that repo
// (its `repo`), made when there is none, and the agent's live pane is attached again rather than another started.

/** A checkout at `dir` whose origin is `url`, and a folder inside it. */
function checkout(dir, url, env) {
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  execFileSync("git", ["init", "-q", repo], { env, stdio: "ignore" });
  if (url !== undefined) execFileSync("git", ["-C", repo, "remote", "add", "origin", url], { env, stdio: "ignore" });
  return join(repo, "src");
}

/** A server with agents (listed `page` at a time, by cursor), their creation (409 agent_exists for `taken` ids), a pane's
 *  start of any of them (answered `existing: true` when `existing`), the run's read and its attach. `seen.requests`: every
 *  request but the run's reads and the attach, in order. */
async function projectServer(t, { agents = [], page = 2, taken = [], existing = false, missing = [] } = {}) {
  const seen = { requests: [], agents: [], runs: [] };
  const listed = [...agents];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    const url = new URL(req.url, "http://x");
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "GET" && url.pathname === "/v2/runs/run-7") return json(200, { run_id: "run-7", status: "running" });
    seen.requests.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && url.pathname === "/v2/agents") {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      return json(200, { agents: listed.slice(from, from + page), next_cursor: from + page < listed.length ? String(from + page) : null });
    }
    if (req.method === "POST" && url.pathname === "/v2/agents") {
      const made = JSON.parse(body);
      seen.agents.push(made);
      if (taken.includes(made.definition.id)) return json(409, { error: { code: "agent_exists", message: `an agent ${made.definition.id} exists here` } });
      listed.unshift({ agent_id: made.definition.id, definition: made.definition });
      return json(201, { agent_id: made.definition.id, definition: made.definition });
    }
    const start = /^\/v2\/agents\/([^/]+)\/runs$/.exec(url.pathname);
    if (req.method === "POST" && start) {
      seen.runs.push({ agent: decodeURIComponent(start[1]), body: JSON.parse(body) });
      if (missing.includes(decodeURIComponent(start[1]))) return json(404, { error: { code: "not_found", message: `no agent ${decodeURIComponent(start[1])}` } });
      return json(existing ? 200 : 201, { run_id: "run-7", status: existing ? "running" : "queued", ...(existing ? { existing: true } : {}) });
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    if (req.url !== "/v2/runs/run-7/attach/codex" || req.headers.authorization !== `Bearer ${TOKEN}`) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}

/** A fake codex at `dir`/codex, and the CLI's environment with the token and its SAW file. */
function codexIn(dir, env) {
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  return { codex, env: { ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, saw: () => JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")) };
}

test("owner/name from a GitHub origin, https or ssh, with or without .git; any other host or form is no GitHub repo", async () => {
  const { githubRepo } = await import("../lib/pane.mjs");
  const cases = {
    "https://github.com/acme/widget.git": "acme/widget",
    "https://github.com/acme/widget": "acme/widget",
    "https://github.com/acme/widget/": "acme/widget",
    "https://someone@github.com/Acme/Widget.js.git": "Acme/Widget.js",
    "http://github.com/acme/widget": "acme/widget",
    "git@github.com:acme/widget.git": "acme/widget",
    "git@github.com:acme/widget": "acme/widget",
    "github.com:acme/widget.git": "acme/widget",
    "ssh://git@github.com/acme/widget.git": "acme/widget",
    "ssh://git@github.com:22/acme/my_repo-2": "acme/my_repo-2",
    "git://github.com/acme/widget.git": "acme/widget",
    "https://GitHub.com/acme/widget": "acme/widget",
  };
  for (const [url, repo] of Object.entries(cases)) assert.equal(githubRepo(url), repo, url);
  for (const url of ["https://gitlab.com/acme/widget.git", "git@gitlab.com:acme/widget.git", "https://github.example.com/acme/widget", "https://github.com.evil.dev/acme/widget", "https://github.com/acme", "https://github.com/acme/widget/tree/main", "/srv/repos/widget.git", "file:///srv/repos/widget", "../widget", "", undefined]) {
    assert.equal(githubRepo(url), undefined, String(url));
  }
});

test("an agent's id from its repo's name: kept to the letters an id takes, and past the ids already taken", async () => {
  const { agentIdOf } = await import("../lib/pane.mjs");
  assert.equal(agentIdOf("acme/widget", new Set()), "widget");
  assert.equal(agentIdOf("acme/widget", new Set(["widget", "widget-2"])), "widget-3");
  assert.equal(agentIdOf("acme/Widget.js", new Set()), "Widget-js");
  assert.equal(agentIdOf("acme/_.hidden", new Set()), "hidden");
  assert.equal(agentIdOf("acme/...", new Set()), "repo");
  assert.match(agentIdOf(`acme/${"x".repeat(100)}`, new Set()), /^x{1,100}$/);
});

test("in a GitHub checkout, agentrun codex runs the agent whose repo it is, read through every page of the list, and makes none", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-bound");
  const cwd = checkout(dir, "https://github.com/acme/widget.git", base0);
  const { seen, base } = await projectServer(t, {
    agents: [
      { agent_id: "codex", definition: { id: "codex", computer: { kind: "sandbox", provider: "e2b" } } },
      { agent_id: "gadget", definition: { id: "gadget", repo: "acme/gadget" } },
      { agent_id: "widget-new", definition: { id: "widget-new", repo: "acme/widget" } },
      { agent_id: "widget-dev", definition: { id: "widget-dev", repo: "Acme/Widget" } },
    ],
  });
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents?limit=100&cursor=2", "POST /v2/agents/widget-dev/runs"], "the list read to its end, then the pane started: no agent made");
  assert.deepEqual(seen.agents, []);
  assert.match(out.err, /agentrun codex: agent widget-dev, bound to acme\/widget \(also bound to it: widget-new; --agent picks another\)\n/, "the first made (the list is newest first), said once with the others");
});

test("in a GitHub checkout with no agent bound to its repo, agentrun codex makes one: Codex on a sandbox, the repo bound, an id of its own", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-make");
  const cwd = checkout(dir, "git@github.com:acme/Widget.js.git", base0);
  const { seen, base } = await projectServer(t, {
    agents: [
      { agent_id: "codex", definition: { id: "codex", model: "openai/gpt-6.1-sol", computer: { kind: "sandbox", provider: "daytona", needs: ["rg"] } } },
      { agent_id: "Widget-js", definition: { id: "Widget-js", repo: "acme/other" } },
    ],
    // An archived agent holds the next id: not listed, refused at its creation.
    taken: ["Widget-js-2"],
  });
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents", "GET /v2/agents?limit=100", "POST /v2/agents", "POST /v2/agents/Widget-js-3/runs"], "an id taken meanwhile: the list read again (another may have made the repo's agent), the next id tried");
  const definition = { id: "Widget-js-3", name: "acme/Widget.js", instructions: "You work on the GitHub repository acme/Widget.js, checked out in /workspace.", harness: "codex", computer: { kind: "sandbox", provider: "daytona", needs: ["rg"] }, model: "openai/gpt-6.1-sol", repo: "acme/Widget.js" };
  assert.deepEqual(seen.agents, [{ definition: { ...definition, id: "Widget-js-2" } }, { definition }], "the default codex agent's computer and model, which a pane needs");
  assert.match(out.err, /agentrun codex: made agent Widget-js-3 for acme\/Widget\.js\n/);
  assert.deepEqual(seen.runs, [{ agent: "Widget-js-3", body: { input: { content: "Codex session" }, pane: "codex" } }]);

  // With no default codex agent to take them from: an E2B sandbox, and the server's model.
  const { dir: dir2, env: env2 } = scratch("codex-make-bare");
  const cwd2 = checkout(dir2, "https://github.com/acme/gadget", env2);
  const bare = await projectServer(t);
  const two = codexIn(dir2, env2);
  const made = await cli(two.env, ["codex", "--base-url", bare.base, "--codex", two.codex], { cwd: cwd2 });
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(bare.seen.agents, [{ definition: { id: "gadget", name: "acme/gadget", instructions: "You work on the GitHub repository acme/gadget, checked out in /workspace.", harness: "codex", computer: { kind: "sandbox", provider: "e2b" }, repo: "acme/gadget" } }]);
});

test("a pane start the server answers with the agent's live pane (existing: true) joins its session in a new conversation, beside any other open", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-again");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const { seen, base } = await projectServer(t, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }], existing: true });
  const { codex, env, saw } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs"]);
  assert.match(out.err, /agentrun codex: joining run run-7, the agent's live session \(`agentrun codex resume` opens an earlier conversation\)\n/);
  assert.doesNotMatch(out.err, /agentrun codex: run run-7\n/);
  assert.deepEqual(saw().args.slice(2), ["-C", "/workspace"], "a new conversation, as codex opens one");
  assert.match(saw().got, /^HTTP\/1\.1 101 /);
});

test("--agent still names the agent in a checkout; outside one, or with an origin not on GitHub, the default codex agent runs as before", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-not-bound");
  const { seen, base } = await projectServer(t, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }] });
  const { codex, env } = codexIn(dir, base0);
  const run = (cwd, more = []) => cli(env, ["codex", "--base-url", base, "--codex", codex, ...more], { cwd });

  const named = await run(checkout(join(dir, "a"), "https://github.com/acme/widget", base0), ["--agent", "coder"]);
  assert.equal(named.code, 0, named.err);
  const gitlab = await run(checkout(join(dir, "b"), "git@gitlab.com:acme/widget.git", base0));
  assert.equal(gitlab.code, 0, gitlab.err);
  const noOrigin = await run(checkout(join(dir, "c"), undefined, base0));
  assert.equal(noOrigin.code, 0, noOrigin.err);
  mkdirSync(join(dir, "plain"));
  const plain = await run(join(dir, "plain"));
  assert.equal(plain.code, 0, plain.err);
  const chosen = await cli({ ...env, AGENTRUN_CODEX_AGENT: "mine" }, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(chosen.code, 0, chosen.err);
  assert.deepEqual(seen.requests, ["POST /v2/agents/coder/runs", "POST /v2/agents/codex/runs", "POST /v2/agents/codex/runs", "POST /v2/agents/codex/runs", "POST /v2/agents/mine/runs"], "no agent listed or made");
});

test("agentrun codex outside a GitHub checkout, on a server with no agent codex: says the next step (a GitHub checkout, or --agent), not the 404 alone", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-no-agent");
  delete base0.AGENTRUN_CODEX_AGENT;
  const { base } = await projectServer(t, { missing: ["codex", "named"] });
  const { codex, env } = codexIn(dir, base0);
  mkdirSync(join(dir, "plain"));
  const none = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(none.code, 1, none.err);
  assert.match(none.err, /no agent codex\. Run agentrun codex in a checkout whose origin is on GitHub \(its agent is made for you\), or name an agent with --agent AGENT_ID \(or AGENTRUN_CODEX_AGENT\)\./);
  // An agent the person named: the server's words alone, as before.
  const named = await cli(env, ["codex", "--base-url", base, "--codex", codex, "--agent", "named"], { cwd: join(dir, "plain") });
  assert.equal(named.code, 1, named.err);
  assert.match(named.err, /not_found: no agent named/);
  assert.doesNotMatch(named.err, /GitHub/);
});

// The Codex the TUI runs: the person's own when it is the session's version, else the pinned one.

/** A folder holding a fake codex that says `version`, for PATH. */
function ownCodex(dir, version) {
  const bin = join(dir, "own-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex"), FAKE_CODEX.replace('process.env.FAKE_CODEX_VERSION || "0.172.0"', JSON.stringify(version)));
  chmodSync(join(bin, "codex"), 0o755);
  return bin;
}

/** A registry that answers anything with `bytes`, counting what it was asked. */
async function fakeRegistry(t, bytes) {
  const asked = [];
  const server = createServer((req, res) => (asked.push(req.url), res.writeHead(200).end(bytes)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { asked, url: `http://127.0.0.1:${server.address().port}` };
}

test("with no --codex or CODEX_BIN, the person's own codex runs when it is the session's version, and the registry is asked nothing", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-own-pin");
  const { CODEX_VERSION } = await import("../lib/codex-pin.mjs");
  const bin = ownCodex(dir, CODEX_VERSION);
  const { asked, url } = await fakeRegistry(t, "nothing");
  const { seen, base } = await projectServer(t);
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json"), PATH: `${bin}:${base0.PATH}`, npm_config_registry: url };
  const out = await cli(env, ["codex", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.equal(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).self, join(bin, "codex"), "the codex on PATH, run by its path");
  assert.deepEqual(asked, []);
  assert.deepEqual(seen.requests, ["POST /v2/agents/coder/runs"]);
});

test("the pinned Codex already in the cache runs before the codex on PATH, whose version is never asked", { timeout: 60_000 }, async (t) => {
  const { CODEX_TRIPLES, CODEX_VERSION } = await import("../lib/codex-pin.mjs");
  const platform = `${process.platform}-${process.arch}`;
  if (!CODEX_TRIPLES[platform]) return t.skip(`no pinned Codex for ${platform}`);
  const { dir, env: base0 } = scratch("codex-cached-first");
  // A codex on PATH of the session's version that notes each run of it, --version included.
  const bin = ownCodex(dir, CODEX_VERSION);
  const ran = join(dir, "own-ran");
  writeFileSync(join(bin, "codex"), readFileSync(join(bin, "codex"), "utf8").replace("const args = process.argv.slice(2);", `const args = process.argv.slice(2);\nwriteFileSync(${JSON.stringify(ran)}, "ran");`));
  const pinned = join(dir, ".cache", "agentrun", "codex", CODEX_VERSION, "package", "vendor", CODEX_TRIPLES[platform], "bin");
  mkdirSync(pinned, { recursive: true });
  writeFileSync(join(pinned, "codex"), FAKE_CODEX);
  chmodSync(join(pinned, "codex"), 0o755);
  const { asked, url } = await fakeRegistry(t, "nothing");
  const { seen, base } = await projectServer(t);
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json"), PATH: `${bin}:${base0.PATH}`, npm_config_registry: url, XDG_CACHE_HOME: join(dir, ".cache") };
  const out = await cli(env, ["codex", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.equal(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).self, join(pinned, "codex"), "the cached pinned Codex, run by its path");
  assert.equal(existsSync(ran), false, "the codex on PATH never run, not even for its version");
  assert.deepEqual(asked, []);
  assert.deepEqual(seen.requests, ["POST /v2/agents/coder/runs"]);
});

test("a codex of another version: the pinned one runs from the cache; a package that is not the pinned one is refused before any run starts, and the person's codex is left as it was", { timeout: 60_000 }, async (t) => {
  const { CODEX_TRIPLES, CODEX_VERSION } = await import("../lib/codex-pin.mjs");
  const platform = `${process.platform}-${process.arch}`;
  if (!CODEX_TRIPLES[platform]) return t.skip(`no pinned Codex for ${platform}`);
  const { dir, env: base0 } = scratch("codex-pinned");
  const bin = ownCodex(dir, "0.170.0");
  const before = readFileSync(join(bin, "codex"));
  const { asked, url } = await fakeRegistry(t, "not the pinned package");
  const { seen, base } = await projectServer(t);
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json"), PATH: `${bin}:${base0.PATH}`, npm_config_registry: url, XDG_CACHE_HOME: join(dir, ".cache") };

  const refused = await cli(env, ["codex", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.equal(refused.code, 1, refused.err);
  assert.match(refused.err, /your codex is 0\.170\.0 and the session runs 0\.172\.0/);
  assert.match(refused.err, /is not the pinned one/);
  assert.deepEqual(asked, [`/@openai/codex/-/codex-${CODEX_VERSION}-${platform}.tgz`]);
  assert.deepEqual(seen.requests, [], "no run started for a TUI that cannot run");
  assert.deepEqual(readdirSync(join(dir, ".cache", "agentrun", "codex")), [], "nothing of it kept");
  assert.deepEqual(readFileSync(join(bin, "codex")), before, "the person's own codex untouched");

  // In the cache already (as a checked fetch leaves it): run from there, the registry asked nothing.
  const pinned = join(dir, ".cache", "agentrun", "codex", CODEX_VERSION, "package", "vendor", CODEX_TRIPLES[platform], "bin");
  mkdirSync(pinned, { recursive: true });
  writeFileSync(join(pinned, "codex"), FAKE_CODEX);
  chmodSync(join(pinned, "codex"), 0o755);
  const ran = await cli(env, ["codex", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.equal(ran.code, 0, ran.err);
  assert.equal(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).self, join(pinned, "codex"));
  assert.equal(asked.length, 1);
  assert.deepEqual(seen.requests, ["POST /v2/agents/coder/runs"]);

  // --codex and CODEX_BIN are run as given: neither version read nor fetched.
  const given = await cli({ ...env, CODEX_BIN: join(bin, "codex") }, ["codex", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.equal(given.code, 0, given.err);
  assert.equal(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).self, join(bin, "codex"));
  assert.doesNotMatch(given.err, /your codex is/);
  // A relative path names a file from where the command was run, though the TUI runs in a folder of its own.
  const relativeCodex = await cli(env, ["codex", "--codex", `./${relative(dir, join(bin, "codex"))}`, "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.equal(relativeCodex.code, 0, relativeCodex.err);
  assert.equal(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).self, join(bin, "codex"));
});
