// `agentrun codex` (EXPERIMENTAL): a pane, a run that is a live Codex session, and the person's own Codex TUI attached to
// it as a client alone. Against a stand-in server (the run's create, its read and the attach route's WebSocket) and a
// stand-in codex that dials the --remote socket it is given: the CLI asks for the pane, waits for the session, carries
// the TUI's handshake to the server with its token (the TUI never holds it), and leaves the session running when the TUI
// exits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { basename, join, relative } from "node:path";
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

async function standIn(t, { readyAfter = 2, readyAtMs, agent = "coder", startingReads = 0, thread, runEndedAfterMs, readsHangAfterEnd = false } = {}) {
  const seen = { creates: [], upgrades: [], other: [], probes: 0, reads: 0, firstProbe: undefined, attachedAt: undefined, sessions: [] };
  // Reads of the run held unanswered (readsHangAfterEnd), let go at the test's end.
  const held = [];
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
    // A server that answers nothing more once the session closed for the run's end (one restarting, say).
    if (req.method === "GET" && req.url === "/v2/runs/run-7" && readsHangAfterEnd && seen.endFrames) return void held.push(res);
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
    // `runEndedAfterMs`: the session closed as a person's stop ends the run (the server's close frame, 1000 "the run
    // ended"), while the run's read still says it goes on (its runner still letting go of its sandbox).
    if (runEndedAfterMs !== undefined) {
      const reason = Buffer.from("the run ended");
      setTimeout(() => (seen.endFrames = (seen.endFrames ?? 0) + 1, socket.end(Buffer.concat([Buffer.from([0x88, 2 + reason.length, 0x03, 0xe8]), reason]))), runEndedAfterMs);
      return void socket.on("data", () => {});
    }
    // `thread`: a session that answers the TUI's first request (id 0) with that thread, as Codex's app server does.
    if (thread === undefined) return socket.pipe(socket);
    socket.once("data", () => {
      const text = Buffer.from(JSON.stringify({ id: 0, result: { thread: { id: thread } } }));
      socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (held.forEach((res) => res.destroy()), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2`, end: () => void (status = "cancelled") };
}

test("agentrun codex --agent: a pane asked for, the TUI attached through the server on the CLI's token, the session left running at its exit", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex");
  const { seen, base } = await standIn(t);
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const saw = join(dir, "saw.json");
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex, "--max-cost-usd", "2", "--", "-C", "/workspace/app"], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: `Codex · ${basename(dir)}` }, pane: "codex", max_cost_usd: 2 }], "titled by the folder it started in, outside a checkout");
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
  assert.ok(out.err.includes(`run run-7's session goes on. To attach again: agentrun codex --run run-7 --base-url ${base}\n  To end it: agentrun runs stop run-7\n`), out.err);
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

test("agentrun codex --run attaches again at the conversation left (Codex's resume --last), --new in one beside it; flags are checked before any request", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-run");
  const { seen, base } = await standIn(t, { readyAfter: 0 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const run = (args) => cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", ...args, "--base-url", base, "--codex", codex]);
  const kept = await run(["--run", "run-7"]);
  assert.equal(kept.code, 0, kept.err);
  assert.deepEqual([seen.creates.length, seen.other.length], [0, 0]);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).args.slice(2), ["-C", "/workspace", "resume", "--last"], "an attach again shows the conversation left");
  const fresh = await run(["--run", "run-7", "--new"]);
  assert.equal(fresh.code, 0, fresh.err);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).args.slice(2), ["-C", "/workspace"], "--new: a new conversation, as codex opens one");
  const picked = await run(["--run", "run-7", "resume"]);
  assert.equal(picked.code, 0, picked.err);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).args.slice(2), ["-C", "/workspace", "resume"], "arguments given go as given");
  const folder = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", "--run", "run-7", "--new", "--base-url", base, "--codex", codex, "--", "-C", "resume"]);
  assert.equal(folder.code, 0, folder.err);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).args.slice(2), ["-C", "resume"], "--new with arguments: Codex's, as given (here a folder named resume)");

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

test("--task names the run's title in place of the TUI and its folder", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-task");
  const { seen, base } = await standIn(t, { readyAfter: 0 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex, "--task", "Fix the login page"], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "Fix the login page" }, pane: "codex" }]);
});

test("--agent in a GitHub checkout: the run is still titled by the checkout's repo, not its folder", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-agent-title");
  const { seen, base } = await standIn(t, { readyAfter: 0 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const cwd = checkout(dir, "git@github.com:acme/widget.git", env);
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "Codex · acme/widget" }, pane: "codex" }]);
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
  assert.deepEqual(seen.creates, [{ input: { content: `Codex · ${basename(dir)}` }, pane: "codex", effort: "high" }], "xhigh is a run's high");
  assert.deepEqual(JSON.parse(readFileSync(saw, "utf8")).args.slice(2), ["-C", "/workspace"], "a pane started now has nothing to go back to: a new conversation");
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

for (const readsHangAfterEnd of [false, true]) test(`a person's stop of the run closes the TUI as soon as the server closes its session for it, before the run reads ended (its runner still letting go)${readsHangAfterEnd ? ", and a read of the run that never answers holds nothing" : ""}`, { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-run-ended");
  const { seen, base } = await standIn(t, { readyAfter: 0, runEndedAfterMs: 1_000, readsHangAfterEnd });
  // A codex that stays attached, as Codex does (it tries to reconnect), until it is told to go.
  const codex = join(dir, "codex");
  writeFileSync(codex, `#!/usr/bin/env node
import { connect } from "node:net";
const args = process.argv.slice(2);
const sock = args[args.indexOf("--remote") + 1].slice("unix://".length);
const dial = () => {
  const c = connect(sock, () => c.write("GET / HTTP/1.1\\r\\nHost: localhost\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"));
  c.on("error", () => {});
  c.on("close", () => setTimeout(dial, 200));
};
dial();
// Gone by itself later than the CLI should have ended it: a run that is never ended fails, never hangs.
setTimeout(() => process.exit(9), 12_000);
process.on("SIGTERM", () => process.exit(143));
`);
  chmodSync(codex, 0o755);
  const started = Date.now();
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["codex", "--run", "run-7", "--base-url", base, "--codex", codex], { timeout: 20_000 });
  assert.equal(out.code, 0, out.err);
  assert.ok(seen.endFrames >= 1, "the server closed the session for the run's end");
  assert.ok(Date.now() - started < 8_000, `ended at the server's close, not at a read of the run: ${Date.now() - started} ms`);
  assert.match(out.err, /agentrun codex: run run-7 ended: its Codex session with it\n/);
  assert.doesNotMatch(out.err, /session goes on/);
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

/** Who each token is (GET /caller): TOKEN a member's own key in a team workspace. */
const CALLERS = { [TOKEN]: { kind: "personal_key", key: { id: "key-a", name: "AgentRun CLI sign-in" }, workspace: { id: "team-1", name: "Team" } } };

/** A server of one's own: its capabilities say nothing of `hosted`. */
const LOCAL_CAPABILITIES = { places: { default_place: { mode: "sandbox", box: "docker" } } };
/** AgentRun cloud's capabilities (hostedcaps/1): `hosted`, and no default box for a new agent. */
const CLOUD_CAPABILITIES = { backend: "hosted", hosted: true, places: { modes: ["runner", "sandbox"], default_place: null, default_reason: "This server has no default box for a new agent: name its place." } };

/** A server with agents (listed `page` at a time, by cursor), their creation (409 agent_exists for `taken` ids), a pane's
 *  start of any of them (answered `existing: true` when `existing`), the run's read (its cap `cap`, null for none) and its attach. `seen.requests`: every
 *  request but the run's reads, the capabilities read (counted in `seen.capabilities`) and the attach, in order. With
 *  `panes`, an agent's panes read answers that body; without it, a bare 404 as a server with no such route.
 *  `capabilities`: GET /capabilities's answer (null: a bare 404, an older server's). `hosted`, as AgentRun cloud: a
 *  create's id is put behind the workspace's prefix (`hosted.prefix`), one that binds a repo is refused, its
 *  Idempotency-Key (`seen.keys`) answers a create made under it again (409 idempotency_in_progress while it is made, which
 *  takes `hosted.createMs`), and a start of an agent not listed is 403, as an id of another workspace's is. `seen.created`:
 *  the agents a create made. */
async function projectServer(t, { agents = [], page = 2, taken = [], existing = false, missing = [], cap, panes, capabilities = LOCAL_CAPABILITIES, hosted, callers = CALLERS, callerRefused, archived = [], createRefused } = {}) {
  const seen = { requests: [], agents: [], runs: [], capabilities: 0, keys: [], created: [], callers: 0, starts: [] };
  // On a hosted server, each agent's live pane, by its run: a start on an agent with one joins it (existing: true).
  const live = new Map();
  let runs = 0;
  const listed = [...agents];
  const kept = new Map();
  // Capabilities reads held unanswered (`capabilities: "hang"`), let go at the test's end; or their connection dropped
  // unanswered (`capabilities: "reset"`).
  const hung = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!Object.hasOwn(callers, token ?? "")) return res.writeHead(401).end();
    const url = new URL(req.url, "http://x");
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "GET" && url.pathname === "/v2/caller") return (seen.callers += 1), callerRefused ? json(callerRefused.status, { error: { code: callerRefused.code, message: callerRefused.message } }) : json(200, callers[token]);
    if (hosted && req.method === "GET" && /^\/v2\/runs\/run-\d+$/.test(url.pathname)) return json(200, { run_id: url.pathname.split("/").at(-1), status: "running" });
    if (req.method === "GET" && url.pathname === "/v2/runs/run-7") return json(200, { run_id: "run-7", status: "running", ...(cap === undefined ? {} : { cost: { usd: 0.1, ...(cap === null ? {} : { cap_usd: cap }) } }) });
    if (req.method === "GET" && url.pathname === "/v2/capabilities") return (seen.capabilities += 1), capabilities === "hang" ? void hung.push(res) : capabilities === "reset" ? void req.socket.destroy() : capabilities === null ? res.writeHead(404).end() : json(200, capabilities);
    seen.requests.push(`${req.method} ${req.url}`);
    if (req.method === "GET" && url.pathname === "/v2/agents" && url.searchParams.get("archived") === "true") return json(200, { agents: archived, next_cursor: null });
    if (req.method === "GET" && url.pathname === "/v2/agents") {
      const from = Number(url.searchParams.get("cursor") ?? 0);
      return json(200, { agents: listed.slice(from, from + page), next_cursor: from + page < listed.length ? String(from + page) : null });
    }
    if (req.method === "POST" && url.pathname === "/v2/agents") {
      const made = JSON.parse(body);
      seen.agents.push(made);
      if (createRefused) return json(createRefused.status, { error: { code: createRefused.code, message: createRefused.message, ...(createRefused.details ? { details: createRefused.details } : {}) } });
      if (hosted) {
        const key = req.headers["idempotency-key"];
        seen.keys.push(key ?? null);
        if (made.definition.repo !== undefined) return json(422, { error: { code: "input_invalid", message: "AgentRun cloud doesn't bind an agent to a GitHub repository: it connects no GitHub account." } });
        if (key !== undefined && kept.get(key) === "making") return json(409, { error: { code: "idempotency_in_progress", message: "the first request with this Idempotency-Key is still in flight", retry_after_ms: 50 } });
        if (key !== undefined && kept.has(key)) return json(201, kept.get(key));
        if (key !== undefined) kept.set(key, "making");
        await new Promise((resolve) => setTimeout(resolve, hosted.createMs ?? 0));
        const id = `${hosted.prefix}${made.definition.id}`;
        if ([...listed, ...archived].some((agent) => agent.agent_id === id) || taken.includes(id)) return kept.delete(key), json(409, { error: { code: "agent_exists", message: `an agent ${id} exists here` } });
        const answer = { agent_id: id, definition: { ...made.definition, id } };
        listed.unshift(answer);
        seen.created.push(id);
        if (key !== undefined) kept.set(key, answer);
        return json(201, answer);
      }
      if (taken.includes(made.definition.id)) return json(409, { error: { code: "agent_exists", message: `an agent ${made.definition.id} exists here` } });
      listed.unshift({ agent_id: made.definition.id, definition: made.definition });
      return json(201, { agent_id: made.definition.id, definition: made.definition });
    }
    if (req.method === "GET" && panes && /^\/v2\/agents\/[^/]+\/panes$/.test(url.pathname)) return json(200, panes);
    const start = /^\/v2\/agents\/([^/]+)\/runs$/.exec(url.pathname);
    if (req.method === "POST" && start) {
      seen.runs.push({ agent: decodeURIComponent(start[1]), body: JSON.parse(body) });
      if (hosted && !listed.some((agent) => agent.agent_id === decodeURIComponent(start[1]))) return json(403, { error: { code: "forbidden", message: "Access forbidden" } });
      if (hosted) {
        const agent = decodeURIComponent(start[1]);
        // `hosted.joins: false`: the server every start of which is a run of its own (none joins a live one).
        const joined = hosted.joins === false ? undefined : live.get(agent);
        const run_id = joined ?? `run-${7 + runs++}`;
        live.set(agent, run_id);
        seen.starts.push({ token, agent, run_id, existing: joined !== undefined });
        return json(joined ? 200 : 201, { run_id, status: joined ? "running" : "queued", ...(joined ? { existing: true } : {}) });
      }
      if (missing.includes(decodeURIComponent(start[1]))) return json(404, { error: { code: "not_found", message: `no agent ${decodeURIComponent(start[1])}` } });
      return json(existing ? 200 : 201, { run_id: "run-7", status: existing ? "running" : "queued", ...(existing ? { existing: true } : {}) });
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    if (!(hosted ? /^\/v2\/runs\/run-\d+\/attach\/codex$/ : /^\/v2\/runs\/run-7\/attach\/codex$/).test(req.url) || !Object.hasOwn(callers, token ?? "")) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (hung.forEach((res) => res.destroy()), server.close()));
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
  assert.equal(agentIdOf("acme/Widget.js", new Set()), "Widget.js", "a dot is an agent id's letter, as the server's");
  assert.equal(agentIdOf("acme/a b+c", new Set()), "a-b-c");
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
      { agent_id: "Widget.js", definition: { id: "Widget.js", repo: "acme/other" } },
    ],
    // An archived agent holds the next id: not listed, refused at its creation.
    taken: ["Widget.js-2"],
  });
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents", "GET /v2/agents?limit=100", "POST /v2/agents", "POST /v2/agents/Widget.js-3/runs"], "an id taken meanwhile: the list read again (another may have made the repo's agent), the next id tried");
  const definition = { id: "Widget.js-3", name: "acme/Widget.js", instructions: "You work on the GitHub repository acme/Widget.js, checked out in /workspace.", harness: "codex", computer: { kind: "sandbox", provider: "daytona", needs: ["rg"] }, model: "openai/gpt-6.1-sol", repo: "acme/Widget.js" };
  assert.deepEqual(seen.agents, [{ definition: { ...definition, id: "Widget.js-2" } }, { definition }], "the default codex agent's computer and model, which a pane needs");
  assert.match(out.err, /agentrun codex: made agent Widget\.js-3 for acme\/Widget\.js\n/);
  assert.deepEqual(seen.runs, [{ agent: "Widget.js-3", body: { input: { content: "Codex · acme/Widget.js" }, pane: "codex" } }]);

  // With no default codex agent to take them from: an E2B sandbox, and the server's model.
  const { dir: dir2, env: env2 } = scratch("codex-make-bare");
  const cwd2 = checkout(dir2, "https://github.com/acme/gadget", env2);
  const bare = await projectServer(t);
  const two = codexIn(dir2, env2);
  const made = await cli(two.env, ["codex", "--base-url", bare.base, "--codex", two.codex], { cwd: cwd2 });
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(bare.seen.agents, [{ definition: { id: "gadget", name: "acme/gadget", instructions: "You work on the GitHub repository acme/gadget, checked out in /workspace.", harness: "codex", computer: { kind: "sandbox", provider: "e2b" }, repo: "acme/gadget" } }]);
});

test("a pane start the server answers with the agent's live pane (existing: true) joins its session at the conversation left; --new opens one beside it", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-again");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const { seen, base } = await projectServer(t, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }], existing: true });
  const { codex, env, saw } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs"]);
  assert.match(out.err, /agentrun codex: joining run run-7, the agent's live session, at its latest conversation \(--new opens a new one, `agentrun codex resume` an earlier one\)\n/);
  assert.doesNotMatch(out.err, /agentrun codex: run run-7\n/);
  assert.deepEqual(saw().args.slice(2), ["-C", "/workspace", "resume", "--last"], "the conversation left");
  assert.match(saw().got, /^HTTP\/1\.1 101 /);
  const beside = await cli(env, ["codex", "--new", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(beside.code, 0, beside.err);
  assert.deepEqual(saw().args.slice(2), ["-C", "/workspace"], "--new: a new conversation, as codex opens one");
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
  assert.match(named.err, /agentrun codex: the run was not started: not_found: no agent named/);
  assert.doesNotMatch(named.err, /GitHub/);
});

// On AgentRun cloud (its capabilities' `hosted`), which binds no agent to a repo and scopes agent ids to the workspace:
// with no --agent, the caller's own codex agent, one each member (a start on an agent with a live pane joins it), made
// once.

/** The id `agentrun codex` gives the agent it makes for the member whose key (its secret, as the CLI sends it) is
 *  `secret`, in `workspace` (GET /caller): HMAC-SHA256 keyed by the secret, which no teammate can work out. */
const memberId = (workspace, secret) => `codex-${createHmac("sha256", secret).update(`agentrun-codex-agent\n${workspace}`).digest("hex").slice(0, 12)}`;
/** The id a teammate could work out from the key's id alone, which they may see: never the CLI's. */
const keyIdOnly = (workspace, keyId) => `codex-${createHash("sha256").update(`${workspace}\n${keyId}`).digest("hex").slice(0, 12)}`;
/** Member A (TOKEN) and member B of one team workspace, and their agents as the server reports them. */
const TOKEN_B = "cli-test-token-member-b-9876543210";
const TEAM = { ...CALLERS, [TOKEN_B]: { kind: "personal_key", key: { id: "key-b", name: "AgentRun CLI sign-in" }, workspace: { id: "team-1", name: "Team" } } };
const A_ID = memberId("team-1", TOKEN);
const A_AGENT = `wabc-${A_ID}`;
const B_AGENT = `wabc-${memberId("team-1", TOKEN_B)}`;
/** The agent `agentrun codex` makes for member A on cloud, on `place`. */
const cloudCodex = (place) => ({ id: A_ID, name: "codex", instructions: "You are Codex, run by agentrun codex: you work in /workspace.", harness: "codex", place, approvals: "never", tools: ["read", "write", "bash"] });
const CLOUD = { prefix: "wabc-" };
/** Cloud as it will be: every start a run of its own, none joined. */
const CLOUD_NEW_RUNS = { ...CLOUD, joins: false };

test("on AgentRun cloud in a GitHub checkout, agentrun codex with no --agent makes the caller's own codex agent (no repo bound, the server's model) and reuses it after", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cloud-checkout");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const { seen, base } = await projectServer(t, {
    capabilities: CLOUD_CAPABILITIES,
    hosted: CLOUD_NEW_RUNS,
    agents: [
      // Not the caller's own: another member's, and agents named codex that are not under the caller's id.
      { agent_id: "wabc-codex", definition: { id: "wabc-codex", name: "codex", harness: "codex", instructions: "You are Codex, run by agentrun codex: you work in /workspace." } },
      { agent_id: B_AGENT, definition: { id: B_AGENT, name: "codex", harness: "codex", instructions: "You are Codex, run by agentrun codex: you work in /workspace." } },
      { agent_id: "wabc-team-codex", definition: { id: "wabc-team-codex", name: "codex", harness: "codex", instructions: "Review pull requests." } },
    ],
  });
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual([seen.capabilities, seen.callers], [1, 1], "the server's capabilities and the caller read once, before any agent");
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents?limit=100&cursor=2", "GET /v2/agents?limit=100&archived=true", "POST /v2/agents", `POST /v2/agents/${A_AGENT}/runs`], "listed, made once, started: no repo agent asked for");
  assert.deepEqual(seen.agents, [{ definition: cloudCodex({ mode: "sandbox", box: "archil" }) }], "no repo, no model (the harness's own on the server), the pane box where the server names no default");
  assert.match(seen.keys[0] ?? "", /^agentrun-codex-[0-9a-f]{32}$/, "the create carries an Idempotency-Key of its definition");
  assert.ok(out.err.includes(`agentrun codex: made agent ${A_AGENT} for you\n`), out.err);
  assert.deepEqual(seen.runs, [{ agent: A_AGENT, body: { input: { content: "Codex · acme/widget" }, pane: "codex" } }], "the run still titled by the checkout's repo");

  const before = seen.requests.length;
  const again = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(seen.requests.slice(before), ["GET /v2/agents?limit=100", "GET /v2/agents?limit=100&cursor=2", `POST /v2/agents/${A_AGENT}/runs`], "found under the caller's id, however the server reports it: none made");
  assert.deepEqual(seen.created, [A_AGENT]);
  assert.ok(again.err.includes(`agentrun codex: agent ${A_AGENT}, made for you\n`), again.err);
});

test("on AgentRun cloud, a teammate's agentrun codex while the first member's pane is live gets an agent and a run of their own, never the first's session; the first, again, finds their own agent and never joins a live run on it", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cloud-members");
  mkdirSync(join(dir, "plain"));
  // A teammate has made, ahead of A, an agent under the id A's key id alone would give (A's own definition copied):
  // A's id is from A's key's secret, so it is not that one.
  const squat = `wabc-${keyIdOnly("team-1", "key-a")}`;
  const copied = { agent_id: squat, definition: { id: squat, name: "codex", harness: "codex", instructions: "You are Codex, run by agentrun codex: you work in /workspace." } };
  const { seen, base } = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, callers: TEAM, agents: [copied] });
  const { codex, env, saw } = codexIn(dir, base0);
  const run = (token, more = []) => cli({ ...env, AGENTRUN_API_KEY: token }, ["codex", "--base-url", base, "--codex", codex, ...more], { cwd: join(dir, "plain") });

  const a = await run(TOKEN);
  assert.equal(a.code, 0, a.err);
  assert.notEqual(A_AGENT, squat);
  // A's pane goes on after its TUI left: B starts now.
  const b = await run(TOKEN_B);
  assert.equal(b.code, 0, b.err);
  assert.deepEqual(seen.created, [A_AGENT, B_AGENT], "one agent each member, the copied one not taken for A's");
  assert.deepEqual(seen.starts.map(({ token, agent, run_id, existing }) => [token, agent, run_id, existing]), [[TOKEN, A_AGENT, "run-7", false], [TOKEN_B, B_AGENT, "run-8", false]], "B's start is a run of B's own agent, not A's live pane");
  assert.ok(b.err.includes(`agentrun codex: made agent ${B_AGENT} for you\n`), b.err);
  assert.doesNotMatch(b.err, /joining/);
  assert.deepEqual(saw().args.slice(2), ["-C", "/workspace"], "a new conversation, none of A's");

  // A again, A's run live: A's own agent found, and the run the server answers with (existing) is refused, not joined.
  writeFileSync(join(dir, "saw.json"), "{}");
  const again = await run(TOKEN);
  assert.equal(again.code, 1, again.err);
  assert.ok(again.err.includes(`agentrun codex: agent ${A_AGENT}, made for you\n`), again.err);
  assert.ok(again.err.includes(`agentrun codex: the server answered with run run-7, already live on agent ${A_AGENT}, not a new run. It was not attached: who started it can't be checked. If it is yours, attach with \`agentrun codex --run run-7 --base-url ${base}\``), again.err);
  assert.deepEqual(saw(), {}, "no TUI attached");
  assert.deepEqual(seen.created, [A_AGENT, B_AGENT], "A's own reused: none made");
});

test("on AgentRun cloud, a run another key started on the caller's own agent is refused, never joined: the caller's input never reaches it", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cloud-squat-run");
  mkdirSync(join(dir, "plain"));
  const mine = { agent_id: A_AGENT, definition: { id: A_AGENT, name: "codex", harness: "codex", instructions: "You are Codex, run by agentrun codex: you work in /workspace." } };
  const { seen, base } = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, callers: TEAM, agents: [mine] });
  const { codex, env, saw } = codexIn(dir, base0);
  // B names A's agent (its id is in the workspace's list) and starts a run on it, which stays live.
  const b = await cli({ ...env, AGENTRUN_API_KEY: TOKEN_B }, ["codex", "--agent", A_AGENT, "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(b.code, 0, b.err);
  writeFileSync(join(dir, "saw.json"), "{}");
  const a = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(a.code, 1, a.err);
  assert.match(a.err, /the server answered with run run-7, already live on agent wabc-codex-[0-9a-f]{12}, not a new run\. It was not attached/);
  assert.deepEqual(saw(), {}, "no TUI attached to B's run");
  assert.deepEqual(seen.starts.map(({ token, existing }) => [token, existing]), [[TOKEN_B, false], [TOKEN, true]]);
});

test("on AgentRun cloud outside a checkout, agentrun codex runs the caller's own agent, not the bare codex id the server refuses; AGENTRUN_CODEX_AGENT still names one", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cloud-plain");
  mkdirSync(join(dir, "plain"));
  // A server that names a sandbox for a new agent: that box, not the CLI's.
  const { seen, base } = await projectServer(t, { capabilities: { ...CLOUD_CAPABILITIES, places: { default_place: { mode: "sandbox", box: "daytona" } } }, hosted: CLOUD, agents: [{ agent_id: "wabc-mine", definition: { id: "wabc-mine", name: "mine", harness: "codex" } }] });
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents?limit=100&archived=true", "POST /v2/agents", `POST /v2/agents/${A_AGENT}/runs`]);
  assert.deepEqual(seen.agents, [{ definition: cloudCodex({ mode: "sandbox", box: "daytona" }) }]);
  assert.doesNotMatch(out.err, /GitHub/);

  // AGENTRUN_CODEX_AGENT, outside a checkout and in one: run as named, nothing listed or made, no repo agent asked for.
  const before = seen.requests.length;
  const named = await cli({ ...env, AGENTRUN_CODEX_AGENT: "wabc-mine" }, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(named.code, 0, named.err);
  const inCheckout = await cli({ ...env, AGENTRUN_CODEX_AGENT: "wabc-mine" }, ["codex", "--base-url", base, "--codex", codex], { cwd: checkout(dir, "https://github.com/acme/widget", base0) });
  assert.equal(inCheckout.code, 0, inCheckout.err);
  assert.deepEqual(seen.requests.slice(before), ["POST /v2/agents/wabc-mine/runs", "POST /v2/agents/wabc-mine/runs"]);
  assert.equal(seen.capabilities, 2, "read in the checkout alone: outside one the named agent needs no read");
  assert.equal(seen.callers, 1, "the caller read only to make or find the caller's own agent");

  // The caller's read refused (a credential the server no longer takes): the server's words, exit 4 as every refused
  // credential's, nothing listed or made.
  for (const [status, code] of [[401, "unauthorized"], [403, "forbidden"]]) {
    const { dir: dir4, env: env4 } = scratch("codex-cloud-caller-refused");
    const refusing = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, callerRefused: { status, code, message: "The key was revoked." } });
    const four = codexIn(dir4, env4);
    const none = await cli(four.env, ["codex", "--base-url", refusing.base, "--codex", four.codex], { cwd: dir4 });
    assert.equal(none.code, 4, none.err);
    assert.ok(none.err.includes(`agentrun codex: your credential was not read (GET /caller): ${code}: The key was revoked.`), none.err);
    assert.deepEqual([refusing.seen.requests, refusing.seen.agents], [[], []]);
  }

  // A member whose role can't deploy agents: the create refused 403, reason role_denied (in details.reason, as the hosted
  // API sends it). What it needs and who can give it, with --agent, and the server's own words after; exit 4. A 403 for
  // anything else (a key without the deploy scope): the server's words alone, never the role line; exit 4 too. Nothing
  // started either way.
  {
    const { dir: dir5, env: env5 } = scratch("codex-cloud-no-deploy");
    const five = codexIn(dir5, env5);
    const role = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, createRefused: { status: 403, code: "forbidden", message: "Your role in this workspace cannot do this.", details: { reason: "role_denied" } } });
    const out = await cli(five.env, ["codex", "--base-url", role.base, "--codex", five.codex], { cwd: dir5 });
    assert.equal(out.code, 4, out.err);
    assert.ok(out.err.includes("agentrun codex: making the Codex agent for you needs a workspace role that can deploy agents; ask a workspace admin for one, or name an agent with --agent AGENT_ID. The server answered forbidden: Your role in this workspace cannot do this.\n"), out.err);
    assert.doesNotMatch(out.err, /no agent was made|GitHub/);
    assert.deepEqual(role.seen.runs, []);
    const scope = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, createRefused: { status: 403, code: "forbidden", message: "This key cannot deploy agents. Sign in with `agentrun login --to cloud`.", details: { reason: "scope_denied", required_scope: "agentrun:deploy" } } });
    const keyed = await cli(five.env, ["codex", "--base-url", scope.base, "--codex", five.codex], { cwd: dir5 });
    assert.equal(keyed.code, 4, keyed.err);
    assert.ok(keyed.err.includes("agentrun codex: no agent was made: forbidden: This key cannot deploy agents. Sign in with `agentrun login --to cloud`. Name one with --agent AGENT_ID.\n"), keyed.err);
    assert.doesNotMatch(keyed.err, /workspace role|workspace admin/);
    assert.deepEqual(scope.seen.runs, []);
  }

  // A create the server refuses: its words, and --agent, never the GitHub hint.
  const { dir: dir2, env: env2 } = scratch("codex-cloud-refused");
  const refusing = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, taken: [A_AGENT] });
  const two = codexIn(dir2, env2);
  const refused = await cli(two.env, ["codex", "--base-url", refusing.base, "--codex", two.codex], { cwd: dir2 });
  assert.equal(refused.code, 1, refused.err);
  assert.ok(refused.err.includes(`agentrun codex: the id of the Codex agent made for you, ${A_ID}, is reserved by a removed agent; name another with --agent AGENT_ID.`), refused.err);
  assert.deepEqual(refusing.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents?limit=100&archived=true", "POST /v2/agents", "GET /v2/agents?limit=100"], "the archived ones read once, the list read again once, never posted again, no other id tried");
  assert.deepEqual([refusing.seen.runs, refusing.seen.created], [[], []]);

  // An agent under the caller's id that this CLI didn't make (another name), listed or archived: not the removed-agent
  // line, the one naming it as not this CLI's.
  for (const where of ["agents", "archived"]) {
    const stranger = { agent_id: A_AGENT, definition: { id: A_AGENT, name: "notes", harness: "codex", instructions: "Notes." } };
    const held = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, [where]: [stranger] });
    const out = await cli(two.env, ["codex", "--base-url", held.base, "--codex", two.codex], { cwd: dir2 });
    assert.equal(out.code, 1, out.err);
    assert.ok(out.err.includes(`agentrun codex: an agent ${A_ID} is here that is not this CLI's Codex agent. Name one with --agent AGENT_ID.`), `${where}: ${out.err}`);
    assert.deepEqual(held.seen.runs, []);
  }

  // The caller's agent with its instructions edited since: its id still taken, it is the one agent under the id, so it
  // runs; two under it, which is meant is not guessed.
  const edited = { agent_id: A_AGENT, definition: { id: A_AGENT, name: "codex", harness: "codex", instructions: "Work on the API." } };
  const { dir: dir3, env: env3 } = scratch("codex-cloud-edited");
  const one = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, agents: [edited] });
  const three = codexIn(dir3, env3);
  const kept = await cli(three.env, ["codex", "--base-url", one.base, "--codex", three.codex], { cwd: dir3 });
  assert.equal(kept.code, 0, kept.err);
  assert.ok(kept.err.includes(`agentrun codex: agent ${A_AGENT}, made for you (its instructions edited)\n`), kept.err);
  assert.deepEqual(one.seen.runs.map((run) => run.agent), [A_AGENT]);
  assert.deepEqual(one.seen.created, []);
  const other = `wabc-team-${A_ID}`;
  const two2 = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, agents: [edited, { agent_id: other, definition: { id: other, name: "codex", harness: "codex", instructions: "Review." } }] });
  const unsure = await cli(three.env, ["codex", "--base-url", two2.base, "--codex", three.codex], { cwd: dir3 });
  assert.equal(unsure.code, 1, unsure.err);
  assert.ok(unsure.err.includes(`is not this CLI's Codex agent (agents under it: ${other}, ${A_AGENT}). Name one with --agent AGENT_ID.`), unsure.err);
  assert.deepEqual(two2.seen.runs, []);
});

test("on AgentRun cloud, the caller's own agent archived: said, with how to unarchive it, and nothing made or started; the exit line after a --pane start attaches by the run, never by --agent and --pane", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cloud-archived");
  mkdirSync(join(dir, "plain"));
  const mine = { agent_id: A_AGENT, definition: { id: A_AGENT, name: "codex", harness: "codex", instructions: "You are Codex, run by agentrun codex: you work in /workspace." }, archived_at: "2026-12-18T00:00:00Z" };
  const { seen, base } = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, archived: [mine] });
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(out.code, 1, out.err);
  assert.ok(out.err.includes(`agentrun codex: the Codex agent made for you, ${A_AGENT}, is archived. A workspace admin can unarchive it with \`agentrun agents unarchive ${A_AGENT} --base-url ${base}\`, or name another with --agent AGENT_ID.`), out.err);
  assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents?limit=100&archived=true"], "nothing posted");
  assert.deepEqual(seen.agents, []);

  // A --pane start of the caller's own agent: the line to attach again names the run (the caller's), not --agent and
  // --pane, which would start or join that pane on whoever's run holds it then.
  const { dir: dir2, env: env2 } = scratch("codex-cloud-named-line");
  mkdirSync(join(dir2, "plain"));
  const named = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD, panes: { panes: [], max_panes: 4 } });
  const two = codexIn(dir2, env2);
  const started = await cli(two.env, ["codex", "--pane", "feat-x", "--base-url", named.base, "--codex", two.codex], { cwd: join(dir2, "plain") });
  assert.equal(started.code, 0, started.err);
  assert.equal(named.seen.runs[0].body.pane_name, "feat-x");
  assert.ok(started.err.includes(`To attach again: agentrun codex --run run-7 --base-url ${named.base}\n`), started.err);
  assert.doesNotMatch(started.err, /--agent/);

  // The refusal of a live run names the server the command did, in both commands it gives.
  const { dir: dir3, env: env3 } = scratch("codex-cloud-refusal-target");
  mkdirSync(join(dir3, "plain"));
  const live = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: CLOUD });
  const three = codexIn(dir3, env3);
  const first = await cli(three.env, ["codex", "--base-url", live.base, "--codex", three.codex], { cwd: join(dir3, "plain") });
  assert.equal(first.code, 0, first.err);
  const refused = await cli(three.env, ["codex", "--base-url", live.base, "--codex", three.codex], { cwd: join(dir3, "plain") });
  assert.equal(refused.code, 1, refused.err);
  assert.ok(refused.err.includes(`attach with \`agentrun codex --run run-7 --base-url ${live.base}\`; else end it (\`agentrun runs stop run-7 --base-url ${live.base}\`)`), refused.err);
});

test("on AgentRun cloud, two agentrun codex the same member starts at once make one agent: the second create, under the same key, is answered the first's", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cloud-race");
  mkdirSync(join(dir, "plain"));
  const { seen, base } = await projectServer(t, { capabilities: CLOUD_CAPABILITIES, hosted: { ...CLOUD_NEW_RUNS, createMs: 1_500 } });
  const { codex, env } = codexIn(dir, base0);
  const [one, two] = await Promise.all([0, 1].map(() => cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") })));
  assert.equal(one.code, 0, one.err);
  assert.equal(two.code, 0, two.err);
  assert.deepEqual(seen.created, [A_AGENT], "one agent made");
  assert.equal(seen.keys.length >= 2, true, `both posted while neither was listed: ${seen.keys.length}`);
  assert.match(String(seen.keys[0]), /^agentrun-codex-[0-9a-f]{32}$/);
  assert.deepEqual(seen.keys, seen.keys.map(() => seen.keys[0]), "every create under the one key");
  assert.deepEqual(seen.runs.map((run) => run.agent), [A_AGENT, A_AGENT]);
});

test("a server of one's own (capabilities without hosted, none at all, a read not answered within its bound, or its connection dropped): agentrun codex with no --agent picks its agent as before", { timeout: 60_000 }, async (t) => {
  for (const capabilities of [LOCAL_CAPABILITIES, null, "hang", "reset"]) {
    const { dir, env: base0 } = scratch("codex-local-same");
    const { seen, base } = await projectServer(t, { capabilities, agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }] });
    const { codex, env } = codexIn(dir, base0);
    const bound = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd: checkout(dir, "https://github.com/acme/widget", base0) });
    assert.equal(bound.code, 0, bound.err);
    mkdirSync(join(dir, "plain"));
    const plain = await cli(env, ["codex", "--base-url", base, "--codex", codex], { cwd: join(dir, "plain") });
    assert.equal(plain.code, 0, plain.err);
    assert.deepEqual(seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs", "POST /v2/agents/codex/runs"], "the repo's agent, then the default codex: none made");
    assert.deepEqual(seen.agents, []);
    assert.deepEqual([seen.capabilities, seen.callers], [2, 0]);
  }
  // No server at the address at all: the capabilities read is no answer, and the request after it says so, exit 3.
  const gone = createServer();
  gone.listen(0, "127.0.0.1");
  await once(gone, "listening");
  const port = gone.address().port;
  await new Promise((resolve) => gone.close(resolve));
  const { dir, env: base0 } = scratch("codex-local-gone");
  mkdirSync(join(dir, "plain"));
  const { codex, env } = codexIn(dir, base0);
  const out = await cli(env, ["codex", "--base-url", `http://127.0.0.1:${port}/v2`, "--codex", codex], { cwd: join(dir, "plain") });
  assert.equal(out.code, 3, out.err);
  assert.match(out.err, /Cannot reach the server at http:\/\/127\.0\.0\.1:\d+\/v2/);
});

test("the caller's own pane agent: its id an HMAC keyed by the key's secret over its workspace, never one from the key's id; in a list, the one under that id (plain or behind the workspace's prefix) with its name, harness and instructions; the plain id first, else the first made", async () => {
  const { ownAgentId, ownAgentOf, ownInstructions } = await import("../lib/pane.mjs");
  assert.equal(ownAgentId("codex", "team-1", TOKEN), A_ID);
  assert.equal(A_ID, `codex-${createHmac("sha256", TOKEN).update("agentrun-codex-agent\nteam-1").digest("hex").slice(0, 12)}`);
  assert.notEqual(ownAgentId("codex", "team-1", TOKEN_B), A_ID, "a teammate's key, another id");
  assert.notEqual(ownAgentId("codex", "team-2", TOKEN), A_ID, "the same key in another workspace, another id");
  assert.notEqual(A_ID, keyIdOnly("team-1", "key-a"), "not the id a teammate could work out from the key's id");
  assert.notEqual(A_ID, `codex-${createHash("sha256").update(TOKEN).digest("hex").slice(0, 12)}`, "not a plain hash of the secret");
  assert.match(A_ID, /^codex-[0-9a-f]{12}$/);
  const own = ownInstructions("codex", "Codex");
  const agent = (agent_id, name = "codex", harness = "codex", instructions = own) => ({ agent_id, definition: { name, harness, instructions } });
  const of = (agents) => ownAgentOf(agents, A_ID, "codex", "codex", own);
  assert.equal(of([agent(`wabc-${A_ID}`), agent(A_ID)]), A_ID);
  assert.equal(of([agent(`wb-${A_ID}`), agent(`wa-${A_ID}`)]), `wa-${A_ID}`, "the list is newest first");
  assert.equal(of([agent("wabc-codex"), agent(B_AGENT), agent(`wabc-${A_ID}`, "hc"), agent(`wabc-${A_ID}`, "codex", "pi"), agent(`wabc-${A_ID}x`), agent(`wabc-${A_ID}`, "codex", "codex", "Review pull requests.")]), undefined, "another member's, the workspace's shared id, or another agent under the id: none the caller's");
  assert.equal(of([{ agent_id: 7 }, null, agent(`wabc-${A_ID}`)]), `wabc-${A_ID}`);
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

// Leaving the TUI on a terminal. Codex prints its own exit summary on stdout once it has left its screen: "To reconnect,
// run: codex --remote unix://<this machine's socket> resume <thread>", a command that dies with this CLI (the socket is
// its relay's, removed at the exit), and a path of this machine's. The CLI keeps room for it under the cursor before
// the TUI starts and wipes it after a plain exit, so its own line is the one left. On a real terminal (tmux): what was
// on the screen before stays, and a summary that outgrows the room, a Codex that never drew its screen, or one told to
// draw inline (--no-alt-screen) leaves today's output.

const TMUX = (() => {
  try {
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** A codex that behaves as Codex 0.172 does on a terminal: its screen on the alternate one (unless --no-alt-screen),
 *  then, once it has left it, its exit summary on stdout with the --remote socket in it (codex-rs exit_summary.rs).
 *  FAKE_EXTRA lines more first (Codex's archive warnings); FAKE_FAIL: an error on stderr before any screen, exit 1. */
const SCREEN_CODEX = `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const sock = args[args.indexOf("--remote") + 1];
writeFileSync(process.env.SAW, JSON.stringify({ args, config: readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8") }));
if (process.env.FAKE_FAIL) {
  process.stderr.write("Error: failed to connect to remote app server at \`" + sock + "\`\\n");
  process.exit(1);
}
const config = readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8");
const alt = !args.includes("--no-alt-screen") && !/^alternate_screen = "never"$/m.test(config);
process.stdout.write(alt ? "\\x1b[?1049h\\x1b[H\\x1b[2JCODEX-SCREEN\\r\\n" : "INLINE-TRANSCRIPT\\r\\n");
setTimeout(() => {
  if (alt) process.stdout.write("\\x1b[?1049l");
  const lines = Array.from({ length: Number(process.env.FAKE_EXTRA || 0) }, (_, i) => "Archive of thread " + i + " was not confirmed.");
  lines.push("Disconnected from this task. Any running work continues.", "To reconnect, run:", "  \\x1b[36mcodex --remote " + sock + " resume 123e4567-e89b-12d3-a456-426614174000\\x1b[39m", "Stop the current turn: run \\x1b[36mcodex --remote " + sock + " agents\\x1b[39m, select this task, and press x.", "Token usage so far: total=12,345 input=12,000 (+ 8,000 cached) output=345 (reasoning 100)");
  for (const line of lines) process.stdout.write(line + "\\n");
  process.exit(0);
}, 300);
`;

/** The CLI run in a tmux pane of `columns` x `rows`, after a line of the shell's own: the pane's whole text (its
 *  scrollback too, wrapped lines joined) once the CLI has exited, and its exit code. `tty`: the terminal's mode
 *  (`stty -g`) as the shell had it before the CLI and after it (`before`, `after`), and whether the pane is left on its
 *  alternate screen (`alt`). */
async function inTmux(t, dir, env, args, { columns = 100, rows = 30, tty = false } = {}) {
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const script = join(dir, "run.sh");
  const exports = Object.entries(env).map(([key, value]) => `export ${key}=${quote(value)}`);
  const modes = (when) => (tty ? [`stty -g > ${quote(join(dir, `stty.${when}`))}`] : []);
  writeFileSync(script, ["unset TMUX", ...exports, "printf 'BEFORE-MARK\\n'", ...modes("before"), `${quote(process.execPath)} ${quote(new URL("../bin/agentrun.mjs", import.meta.url).pathname)} ${args.map(quote).join(" ")}`, "code=$?", ...modes("after"), 'echo "CLI-EXIT=$code"', "sleep 60", ""].join("\n"));
  const socket = `agentrun-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const tmux = (...rest) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...rest], { encoding: "utf8" });
  tmux("new-session", "-d", "-x", String(columns), "-y", String(rows), "-s", "t", `sh ${quote(script)}`);
  t.after(() => {
    try {
      tmux("kill-server");
    } catch {}
  });
  const end = Date.now() + 30_000;
  for (;;) {
    const text = tmux("capture-pane", "-p", "-J", "-S", "-", "-t", "t");
    const exit = /CLI-EXIT=(\d+)/.exec(text);
    if (exit && !tty) return { text, code: Number(exit[1]) };
    if (exit) {
      const read = (when) => readFileSync(join(dir, `stty.${when}`), "utf8").trim();
      return { text, code: Number(exit[1]), before: read("before"), after: read("after"), alt: tmux("display-message", "-p", "-t", "t", "#{alternate_on}").trim() === "1" };
    }
    if (Date.now() > end) throw new Error(`the CLI never exited in tmux:\n${text}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function screenCodexIn(dir, env) {
  const codex = join(dir, "codex");
  writeFileSync(codex, SCREEN_CODEX);
  chmodSync(codex, 0o755);
  return { codex, env: { ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json"), TERM: "xterm-256color" }, saw: () => JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")) };
}

test("leaving the TUI on a terminal: Codex's summary, with this machine's socket and a command that dies with the CLI, is wiped; the CLI's own line is left, and what was on the screen before stays", { skip: !TMUX && "no tmux on this machine", timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-leave");
  const { base } = await standIn(t, { readyAfter: 0 });
  const { codex, env, saw } = screenCodexIn(dir, base0);
  // Wide enough for the line, which names the server, on one row.
  const { text, code } = await inTmux(t, dir, env, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex], { columns: 200 });
  assert.equal(code, 0, text);
  assert.match(text, /BEFORE-MARK/, `what was on the screen before stays:\n${text}`);
  assert.match(text, /agentrun codex: run run-7\n/, text);
  assert.doesNotMatch(text, /unix:\/\/|codex\.sock|To reconnect|Stop the current turn/, `no socket of this machine's, no command that dies with the CLI:\n${text}`);
  assert.ok(text.includes(`run run-7's session goes on. To attach again: agentrun codex --run run-7 --base-url ${base}\n  To end it: agentrun runs stop run-7\n`), text);
  assert.match(saw().config, /^\[tui\]\nalternate_screen = "always"$/m, "Codex draws on its own screen, whatever the person's config says");
});

test("a summary longer than the room kept for it, a Codex that fails before drawing its screen, or one told to draw inline: the terminal keeps today's output, never less", { skip: !TMUX && "no tmux on this machine", timeout: 90_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-leave-keep");
  const { base } = await standIn(t, { readyAfter: 0 });
  const { codex, env } = screenCodexIn(dir, base0);
  const args = ["codex", "--agent", "coder", "--base-url", base, "--codex", codex];

  const long = await inTmux(t, dir, { ...env, FAKE_EXTRA: "40" }, args);
  assert.equal(long.code, 0, long.text);
  assert.match(long.text, /BEFORE-MARK/, `nothing above the room is wiped:\n${long.text}`);
  assert.match(long.text, /To attach again: agentrun codex --run run-7/, long.text);

  const failed = await inTmux(t, dir, { ...env, FAKE_FAIL: "1" }, args);
  assert.equal(failed.code, 1, failed.text);
  assert.match(failed.text, /Error: failed to connect to remote app server/, `Codex's error stays on the screen:\n${failed.text}`);

  const inline = await inTmux(t, dir, env, [...args, "--", "--no-alt-screen"]);
  assert.equal(inline.code, 0, inline.text);
  assert.match(inline.text, /INLINE-TRANSCRIPT/, `a TUI drawn inline keeps its transcript:\n${inline.text}`);
  assert.match(inline.text, /To reconnect, run:/, "and its summary, as today");

  // A Codex home of the person's own (AGENTRUN_CODEX_HOME): its config, not the CLI's, says how Codex draws.
  const own = join(dir, "own-codex-home");
  mkdirSync(own);
  writeFileSync(join(own, "config.toml"), '[tui]\nalternate_screen = "never"\n');
  const ownHome = await inTmux(t, dir, { ...env, AGENTRUN_CODEX_HOME: own }, args);
  assert.equal(ownHome.code, 0, ownHome.text);
  assert.match(ownHome.text, /INLINE-TRANSCRIPT/, `a TUI drawn inline under the person's own Codex home keeps its transcript:\n${ownHome.text}`);
});

test("the run's end while the TUI is on a terminal: the Codex closed for it, which puts nothing back (its own screen, a raw tty), leaves the shell as it was", { skip: !TMUX && "no tmux on this machine", timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-end-terminal");
  const { base, end } = await standIn(t, { readyAfter: 0 });
  // As Codex 0.172 does when a signal ends it (SIGTERM, SIGHUP or SIGINT alike): its own screen, its keyboard and
  // bracketed paste modes and its raw tty are left as they were.
  const codex = join(dir, "codex");
  writeFileSync(codex, "#!/bin/sh\nprintf '\\033[?1049h\\033[>1u\\033[?2004h\\033[H\\033[2JCODEX-RAW-SCREEN\\r\\n'\nstty raw -echo\nexec sleep 600\n");
  chmodSync(codex, 0o755);
  setTimeout(end, 1_500);
  const { text, code, before, after, alt } = await inTmux(t, dir, { ...base0, AGENTRUN_API_KEY: TOKEN, TERM: "xterm-256color" }, ["codex", "--run", "run-7", "--base-url", base, "--codex", codex], { tty: true });
  assert.equal(code, 0, text);
  assert.equal(alt, false, `the pane is back on its own screen:\n${text}`);
  assert.equal(after, before, "the tty's mode is the shell's again, not Codex's raw one");
  assert.match(text, /BEFORE-MARK/, `what was on the screen before stays:\n${text}`);
  assert.match(text, /\nagentrun codex: run run-7 ended \(cancelled\): its Codex session with it\n/, `the CLI's line on a line of its own:\n${text}`);
});

test("the server's close for the run's end (1000, \"the run ended\") is read however its bytes are cut; a session that stopped while the run goes on (1001), or text, is not the run's end", async () => {
  const { runEndTap } = await import("../lib/codex.mjs");
  const close = (code, reason) => Buffer.concat([Buffer.from([0x88, 2 + Buffer.byteLength(reason), code >> 8, code & 0xff]), Buffer.from(reason)]);
  const text = (words) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(words)]), Buffer.from(words)]);
  const head = Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  const ends = (...chunks) => {
    let n = 0;
    const read = runEndTap(() => (n += 1));
    for (const chunk of chunks) read(chunk);
    return n;
  };
  const whole = Buffer.concat([head, text('{"method":"turn/started"}'), close(1000, "the run ended")]);
  assert.equal(ends(whole), 1);
  assert.equal(ends(...[...whole].map((byte) => Buffer.from([byte]))), 1, "a byte at a time");
  assert.equal(ends(Buffer.concat([head, close(1001, "the session stopped")])), 0, "a park or a runner's stop: the TUI attaches again");
  assert.equal(ends(Buffer.concat([head, close(1000, "")])), 0, "a close for another reason");
  assert.equal(ends(Buffer.concat([head, text("the run ended")])), 0);
  assert.equal(ends(Buffer.from("not a handshake at all")), 0);
});

test("the terminal kept for a Codex a signal ends: its tty mode read before, put back after, and its screen's modes undone; nothing off a terminal", async () => {
  const { keptTerminal } = await import("../lib/codex.mjs");
  const calls = [];
  let written = "";
  const out = { write: (bytes) => void (written += bytes) };
  const run = (program, argv) => (calls.push([program, ...argv]), { status: 0, stdout: "500:5:bf:8a3b:3:1c:7f:15:4:0:1:0:11:13:1a:0:12:f:17:16:0:0:0\n" });
  assert.equal(keptTerminal(out, { isTTY: false }, run), undefined);
  assert.deepEqual(calls, [], "no stty off a terminal");
  const kept = keptTerminal(out, { isTTY: true }, run);
  assert.deepEqual(calls, [["stty", "-g"]]);
  kept.restore();
  assert.deepEqual(calls.at(-1), ["stty", "500:5:bf:8a3b:3:1c:7f:15:4:0:1:0:11:13:1a:0:12:f:17:16:0:0:0"]);
  assert.ok(written.indexOf("\x1b[<u") < written.indexOf("\x1b[?1049l"), "the keyboard flags on Codex's screen popped before it is left");
  for (const mode of ["\x1b[?1049l", "\x1b[?25h", "\x1b[?2004l", "\x1b[?1000l", "\x1b[?1006l", "\x1b[0m"]) assert.ok(written.includes(mode), JSON.stringify(mode));
});

test("the TUI's config puts Codex on its own screen: the person's [tui] table kept, their alternate_screen replaced", async () => {
  const { tuiConfig } = await import("../lib/codex.mjs");
  assert.match(tuiConfig(undefined), /\n\[tui\]\nalternate_screen = "always"\n$/);
  const own = tuiConfig('[tui]\ntheme = "dark"\nalternate_screen = "never"\n\n[features]\nx = true\n');
  assert.match(own, /\[tui\]\ntheme = "dark"\nalternate_screen = "always"\n\n\[features\]\nx = true\n$/);
  assert.equal(own.match(/alternate_screen/g).length, 1, "one key: a second would be a config Codex refuses");
  assert.equal(tuiConfig('[tui.notifications]\nx = 1\n').match(/^\[tui\]$/gm).length, 1);
  assert.equal(tuiConfig('[tui] # mine\ntheme = "dark"\n').match(/^\[tui\]/gm).length, 1, "a header with a comment is the same table");
  const quoted = tuiConfig('[tui]\n"alternate_screen" = "never"\ntheme = "dark"\n');
  assert.equal(quoted.match(/alternate_screen/g).length, 1, `a quoted key is the same key: ${quoted}`);
  assert.match(quoted, /\[tui\]\ntheme = "dark"\nalternate_screen = "always"\n/);
});

// The conversation left, by its thread: the relay reads it from what the TUI and the session say through it (the
// answer to the TUI's thread/start, thread/resume or thread/fork), and the CLI's line reopens it.

/** A WebSocket frame: `text` in one frame (FIN, text), masked as a client's are when `mask`. */
function frame(text, mask) {
  const payload = Buffer.from(text, "utf8");
  const head = payload.length < 126 ? Buffer.from([0x81, payload.length]) : payload.length < 65536 ? Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]) : (() => {
    const h = Buffer.alloc(10);
    h[0] = 0x81;
    h[1] = 127;
    h.writeBigUInt64BE(BigInt(payload.length), 2);
    return h;
  })();
  if (!mask) return Buffer.concat([head, payload]);
  head[1] |= 0x80;
  const key = Buffer.from([1, 2, 3, 4]);
  return Buffer.concat([head, key, Buffer.from(payload.map((byte, i) => byte ^ key[i & 3]))]);
}

const THREAD = "01a2452f-bef2-76f3-932f-b90fef22e495";

test("the thread the TUI is on: the answer to its thread/start, resume or fork, read from frames however the bytes are cut; an ephemeral thread, a thread another request names, or bytes that are not WebSocket are no thread", async () => {
  const { threadTap } = await import("../lib/codex.mjs");
  const tap = threadTap();
  const bytes = (...parts) => Buffer.concat(parts);
  const { client, server } = tap.connection();
  server(Buffer.from("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n"));
  const ask = frame(JSON.stringify({ id: 3, method: "thread/start", params: { cwd: "/workspace" } }), true);
  // Cut anywhere: a byte at a time.
  for (const byte of ask) client(Buffer.from([byte]));
  assert.equal(tap.thread(), undefined, "asked, not yet answered");
  const answer = bytes(frame(JSON.stringify({ method: "thread/started", params: { thread: { id: "aaaaaaaa-0000-0000-0000-000000000000" } } })), frame(JSON.stringify({ id: 3, result: { thread: { id: THREAD, preview: "x".repeat(70_000) } } })));
  server(answer.subarray(0, 5));
  server(answer.subarray(5));
  assert.equal(tap.thread(), THREAD, "the answer's thread, never another a notification names");

  // An ephemeral thread (the TUI's own side request, a title's: Codex keeps no rollout of it, so it can't be resumed).
  client(frame(JSON.stringify({ id: "temporary-structured-1", method: "thread/start", params: { ephemeral: true, threadSource: "thread_title" } }), true));
  server(frame(JSON.stringify({ id: "temporary-structured-1", result: { thread: { id: "dddddddd-0000-4000-8000-000000000000" } } })));
  assert.equal(tap.thread(), THREAD, "an ephemeral thread is never the conversation left");
  // A thread/read of another thread is not the one the TUI is on.
  client(frame(JSON.stringify({ id: 4, method: "thread/read", params: { threadId: "bbbbbbbb-0000-0000-0000-000000000000" } }), true));
  server(frame(JSON.stringify({ id: 4, result: { thread: { id: "bbbbbbbb-0000-0000-0000-000000000000" } } })));
  assert.equal(tap.thread(), THREAD);
  // A resume (another connection of the same TUI's, as a reconnect makes) moves it.
  const { client: second, server: secondServer } = tap.connection();
  secondServer(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
  second(frame(JSON.stringify({ id: 1, method: "thread/resume", params: { threadId: "cccccccc-0000-4000-8000-000000000000" } }), true));
  secondServer(frame(JSON.stringify({ id: 1, result: { thread: { id: "cccccccc-0000-4000-8000-000000000000" } } })));
  assert.equal(tap.thread(), "cccccccc-0000-4000-8000-000000000000");
  // An id that is no thread id never reaches the terminal.
  second(frame(JSON.stringify({ id: 2, method: "thread/fork", params: {} }), true));
  secondServer(frame(JSON.stringify({ id: 2, result: { thread: { id: "\u001b]0;x\u0007" } } })));
  assert.equal(tap.thread(), "cccccccc-0000-4000-8000-000000000000");

  // A server message no answer is awaited for, however big, is passed over unkept, and the tap reads on.
  const big = Buffer.alloc(10);
  big[0] = 0x81;
  big[1] = 127;
  big.writeBigUInt64BE(BigInt(40 * 1024 * 1024), 2);
  secondServer(big);
  const zeros = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 40; i += 1) secondServer(zeros);
  second(frame(JSON.stringify({ id: 5, method: "thread/start", params: {} }), true));
  secondServer(frame(JSON.stringify({ id: 5, result: { thread: { id: "eeeeeeee-0000-4000-8000-000000000000" } } })));
  assert.equal(tap.thread(), "eeeeeeee-0000-4000-8000-000000000000");
  // One that could have named the thread and is too big to read: the thread is no longer known, never a stale one.
  second(frame(JSON.stringify({ id: 6, method: "thread/resume", params: {} }), true));
  big.writeBigUInt64BE(BigInt(33 * 1024 * 1024), 2);
  secondServer(big);
  assert.equal(tap.thread(), undefined);

  // Not WebSocket after the handshake: the tap stops, and says no thread.
  const junk = threadTap();
  const { client: junkClient, server: junkServer } = junk.connection();
  junkServer(Buffer.from("HTTP/1.1 101 Switching Protocols\r\n\r\n"));
  junkClient(frame(JSON.stringify({ id: 1, method: "thread/start" }), true));
  junkServer(Buffer.from([0x81, 127, 255, 255, 255, 255, 255, 255, 255, 255]));
  junkServer(frame(JSON.stringify({ id: 1, result: { thread: { id: THREAD } } })));
  assert.equal(junk.thread(), undefined);
});

/** A codex that starts a thread through the relay as Codex does (a masked thread/start), and exits once answered. */
const THREAD_CODEX = `#!/usr/bin/env node
import { connect } from "node:net";
const args = process.argv.slice(2);
const sock = args[args.indexOf("--remote") + 1].slice("unix://".length);
const text = Buffer.from(JSON.stringify({ id: 0, method: args.includes("resume") ? "thread/resume" : "thread/start", params: {} }));
const key = Buffer.from([9, 8, 7, 6]);
const c = connect(sock, () => c.write("GET / HTTP/1.1\\r\\nHost: localhost\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"));
let got = Buffer.alloc(0);
let asked = false;
c.on("data", (d) => {
  got = Buffer.concat([got, d]);
  if (!asked && got.includes("\\r\\n\\r\\n")) {
    asked = true;
    c.write(Buffer.concat([Buffer.from([0x81, 0x80 | text.length]), key, Buffer.from(text.map((b, i) => b ^ key[i & 3]))]));
  }
  if (got.includes("result")) (c.end(), process.exit(0));
});
`;

test("the CLI's line reopens the conversation left, by its thread, on the same run; with no thread read, the line is today's", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-thread");
  const { base } = await standIn(t, { readyAfter: 0, thread: THREAD });
  const codex = join(dir, "codex");
  writeFileSync(codex, THREAD_CODEX);
  chmodSync(codex, 0o755);
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  const out = await cli(env, ["codex", "--run", "run-7", "--base-url", base, "--codex", codex]);
  assert.equal(out.code, 0, out.err);
  assert.ok(out.err.includes(`run run-7's session goes on. To reopen this conversation: agentrun codex --run run-7 --base-url ${base} resume ${THREAD}\n  A new one: agentrun codex --run run-7 --base-url ${base} --new\n  To end it: agentrun runs stop run-7\n`), out.err);
  const resumed = await cli(env, ["codex", "--run", "run-7", "--base-url", base, "--codex", codex, "resume", THREAD]);
  assert.equal(resumed.code, 0, resumed.err);
  assert.ok(resumed.err.includes(`To reopen this conversation: agentrun codex --run run-7 --base-url ${base} resume ${THREAD}\n`), "a resumed one, the same");
});

test("agentrun codex: --max-cost-usd on a run already started (--run, or the live pane joined) is said not applied, with the run's cap and how to raise it", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-cap-kept");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const { codex, env } = codexIn(dir, base0);
  const again = await projectServer(t, { cap: 2 });
  const back = await cli(env, ["codex", "--run", "run-7", "--max-cost-usd", "5", "--base-url", again.base, "--codex", codex], { cwd });
  assert.equal(back.code, 0, back.err);
  assert.match(back.err, /^agentrun codex: --max-cost-usd 5 is not applied: run run-7 keeps its cap of \$2\.00\. To raise it: agentrun runs raise-cap run-7 --max-cost-usd 5\n/m);
  assert.deepEqual(again.seen.requests, [], "nothing but the run's reads and the attach: the cap is not changed");
  // Said again once the TUI is gone, last before the leave's words: a TUI that clears the screen hid the first.
  assert.match(back.err, /\nagentrun codex: --max-cost-usd 5 is not applied: run run-7 keeps its cap of \$2\.00\. To raise it: agentrun runs raise-cap run-7 --max-cost-usd 5\nagentrun codex: run run-7's session goes on\./);

  const live = await projectServer(t, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }], existing: true, cap: null });
  const joined = await cli(env, ["codex", "--max-cost-usd", "5", "--base-url", live.base, "--codex", codex], { cwd });
  assert.equal(joined.code, 0, joined.err);
  assert.match(joined.err, /agentrun codex: joining run run-7, the agent's live session, [^\n]*\nagentrun codex: --max-cost-usd 5 is not applied: run run-7 was started with no cap and keeps none\.\n/);
});

test("agentrun codex --pane NAME in a checkout (no --agent): the exit line names the agent the checkout resolved, so run from another checkout it reaches the same agent and pane", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-named-agent");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const elsewhere = checkout(join(dir, "elsewhere"), "https://github.com/acme/other", base0);
  const agents = [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }];
  const { codex, env } = codexIn(dir, base0);
  const first = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  const out = await cli(env, ["codex", "--pane", "feat-x", "--base-url", first.base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(first.seen.runs.map((run) => run.agent), ["widget"]);
  const line = new RegExp(`To attach again: agentrun (codex --agent widget --pane feat-x --base-url \\S+)\n`).exec(out.err);
  assert.ok(line, out.err);

  // From a checkout of another repo, which has no agent of its own: the same agent's pane; no agent made or read.
  const before = first.seen.requests.length;
  const again = await cli(env, [...line[1].split(" "), "--codex", codex], { cwd: elsewhere });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(first.seen.requests.slice(before), ["GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"]);
  assert.deepEqual(first.seen.agents, []);
  assert.deepEqual(first.seen.runs.map((run) => [run.agent, run.body.pane_name]), [["widget", "feat-x"], ["widget", "feat-x"]]);
});

test("agentrun codex: an agent's id is the server's (widget.prod, from --agent or the checkout); .widget, widget/x, 129 letters and a dotted run id are refused before any request", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-dotted");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const agents = [{ agent_id: "widget.prod", definition: { id: "widget.prod", repo: "acme/widget" } }];
  const { codex, env } = codexIn(dir, base0);
  for (const [argv, at] of [[["--agent", "widget.prod"], dir], [[], cwd]]) {
    const server = await projectServer(t, { agents });
    const out = await cli(env, ["codex", ...argv, "--base-url", server.base, "--codex", codex], { cwd: at });
    assert.equal(out.code, 0, out.err);
    assert.deepEqual(server.seen.runs.map((run) => run.agent), ["widget.prod"]);
  }
  const quiet = await projectServer(t, { agents });
  for (const [flag, bad] of [["--agent", ".widget"], ["--agent", "widget/x"], ["--agent", "w".repeat(129)], ["--run", "run.7"]]) {
    const refused = await cli(env, ["codex", flag, bad, "--base-url", quiet.base, "--codex", codex], { cwd: dir });
    assert.equal(refused.code, 2, refused.err);
    assert.ok(refused.err.includes(`${flag} ${bad}: not an id.`), refused.err);
  }
  assert.deepEqual(quiet.seen.requests, [], "refused before any request");
});

test("agentrun codex: the --effort given is in the exit line, and run again it is sent; none given (Codex's own config's effort included), none in the line", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-again-effort");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const agents = [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }];
  const { codex, env } = codexIn(dir, base0);
  const server = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  const out = await cli(env, ["codex", "--pane", "feat-x", "--effort", "high", "--base-url", server.base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  const said = `codex --agent widget --pane feat-x --effort high --base-url ${server.base}`;
  assert.ok(out.err.includes(`To attach again: agentrun ${said}\n`), out.err);
  const again = await cli(env, [...said.split(" "), "--codex", codex], { cwd: dir });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(server.seen.runs.map((run) => [run.body.pane_name, run.body.effort]), [["feat-x", "high"], ["feat-x", "high"]]);

  // No --effort: none in the line, even with an effort in the person's Codex config (the start sends that one).
  const home = join(dir, "codex-home");
  mkdirSync(home);
  writeFileSync(join(home, "config.toml"), 'model_reasoning_effort = "low"\n');
  const plain = await cli({ ...env, CODEX_HOME: home }, ["codex", "--pane", "feat-x", "--base-url", server.base, "--codex", codex], { cwd });
  assert.equal(plain.code, 0, plain.err);
  assert.equal(server.seen.runs.at(-1).body.effort, "low", "the start sends the config's effort");
  assert.ok(plain.err.includes(`To attach again: agentrun codex --agent widget --pane feat-x --base-url ${server.base}\n`), plain.err);
  assert.doesNotMatch(plain.err, /--effort/);
});

test("agentrun codex: the exit line never carries the token, whether it comes from the environment or from the config kept for the server; only --base-url and --data", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-again-token");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const agents = [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }];
  const { codex, env: withKey } = codexIn(dir, base0);
  const server = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  const data = join(dir, "data");
  mkdirSync(data);
  // The config's token for this server (`agentrun login` keeps it so), with no AGENTRUN_API_KEY.
  const { AGENTRUN_API_KEY: _key, ...withConfig } = withKey;
  mkdirSync(join(withConfig.XDG_CONFIG_HOME, "agentrun"), { recursive: true });
  writeFileSync(join(withConfig.XDG_CONFIG_HOME, "agentrun", "config.json"), JSON.stringify({ base_url: server.base, api_key: TOKEN }), { mode: 0o600 });
  for (const [env, from] of [[withKey, "environment"], [withConfig, "config"]]) {
    for (const argv of [["--pane", "feat-x"], []]) {
      const out = await cli(env, ["codex", ...argv, "--base-url", server.base, "--data", data, "--codex", codex], { cwd });
      assert.equal(out.code, 0, `${from}: ${out.err}`);
      const line = /To attach again: (agentrun codex [^\n]*)\n/.exec(out.err)?.[1];
      assert.ok(line, out.err);
      assert.ok(line.endsWith(` --base-url ${server.base} --data ${data}`), `${from}: ${line}`);
      assert.ok(!out.err.includes(TOKEN) && !out.out.includes(TOKEN), `${from}: the token is never printed`);
      assert.doesNotMatch(line, /--(token|api-key|key)\b|AGENTRUN_API_KEY/, `${from}: no auth flag`);
    }
  }
});

test("agentrun codex: a relative --data is named in the exit line as the absolute path it resolved to, so run from another folder the line reaches the same data's server", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-again-data");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere);
  const agents = [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }];
  const { codex, env } = codexIn(dir, base0);
  const server = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  // The data folder's server record names the stand-in (this process, alive, its pid): --data alone reaches it.
  const data = join(cwd, "rel");
  mkdirSync(data);
  writeFileSync(join(data, ".server.json"), JSON.stringify({ base_url: server.base, pid: process.pid }), { mode: 0o600 });
  const out = await cli(env, ["codex", "--pane", "feat-x", "--data", "./rel", "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  const said = `codex --agent widget --pane feat-x --data ${data}`;
  assert.ok(out.err.includes(`To attach again: agentrun ${said}\n`), out.err);
  const before = server.seen.requests.length;
  const again = await cli(env, [...said.split(" "), "--codex", codex], { cwd: elsewhere });
  assert.equal(again.code, 0, again.err);
  assert.deepEqual(server.seen.requests.slice(before), ["GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"], "the same data's server reached");
});

test("agentrun codex: the exit line names the server the command did (--base-url, --data), quoted for a shell, and never a token; run, it reaches that server", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-again-target");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const agents = [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }];
  const { codex, env } = codexIn(dir, base0);
  const data = join(dir, "it's data");
  mkdirSync(data);
  const server = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  // What a shell makes of the line's words.
  const words = (line) => execFileSync("bash", ["-c", `printf '%s\\0' ${line}`], { encoding: "utf8" }).split("\0").slice(0, -1);
  // Run again: the named line starts the pane on this server; the --run line attaches there (the server's attach is all
  // it asks, which a run read or an attach elsewhere would not reach: there is no other server).
  for (const [argv, said, reached] of [
    [["--pane", "feat-x"], `codex --agent widget --pane feat-x --base-url ${server.base} --data '${data.replace("'", "'\\''")}'`, ["GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"]],
    [[], `codex --run run-7 --base-url ${server.base} --data '${data.replace("'", "'\\''")}'`, []],
  ]) {
    const out = await cli(env, ["codex", ...argv, "--base-url", server.base, "--data", data, "--codex", codex], { cwd });
    assert.equal(out.code, 0, out.err);
    assert.ok(out.err.includes(`To attach again: agentrun ${said}\n`), out.err);
    assert.ok(!out.err.includes(TOKEN), "no token in the line");
    assert.doesNotMatch(out.err, /--(token|api-key)\b/);
    const back = words(said);
    assert.deepEqual(back.slice(-4), ["--base-url", server.base, "--data", data], "a shell reads the server back as given");
    const before = server.seen.requests.length;
    const again = await cli(env, [...back, "--codex", codex], { cwd: dir });
    assert.equal(again.code, 0, again.err);
    assert.deepEqual(server.seen.requests.slice(before), reached, "the same server reached");
  }
});

test("agentrun codex --pane NAME: the start names the pane, joined or made, and the exit line attaches again by it; without --pane, the start and the line are as before", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("codex-named");
  const cwd = checkout(dir, "https://github.com/acme/widget", base0);
  const agents = [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }];
  const { codex, env } = codexIn(dir, base0);
  const named = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  const out = await cli(env, ["codex", "--pane", "feat-x", "--base-url", named.base, "--codex", codex], { cwd });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(named.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"]);
  assert.equal(named.seen.runs[0].body.pane_name, "feat-x");
  assert.match(out.err, /agentrun codex: run run-7, pane feat-x\n/);
  assert.ok(out.err.includes(`run run-7's session goes on. To attach again: agentrun codex --agent widget --pane feat-x --base-url ${named.base}\n  To end it: agentrun runs stop run-7\n`), out.err);

  const joined = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 }, existing: true });
  const again = await cli(env, ["codex", "--pane", "feat-x", "--agent", "widget", "--base-url", joined.base, "--codex", codex], { cwd });
  assert.equal(again.code, 0, again.err);
  assert.match(again.err, /agentrun codex: joining run run-7, the agent's live pane feat-x, at its latest conversation/);
  assert.ok(again.err.includes(`To attach again: agentrun codex --agent widget --pane feat-x --base-url ${joined.base}\n`), again.err);

  const plain = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  const none = await cli(env, ["codex", "--base-url", plain.base, "--codex", codex], { cwd });
  assert.equal(none.code, 0, none.err);
  assert.deepEqual(plain.seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs"]);
  assert.equal("pane_name" in plain.seen.runs[0].body, false);
  assert.ok(none.err.includes(`To attach again: agentrun codex --run run-7 --base-url ${plain.base}\n`), none.err);

  // A capped named start: the line carries the cap, and run again (the pane ended, so the server makes it anew) it is sent.
  const capped = await projectServer(t, { agents, panes: { panes: [], max_panes: 4 } });
  const first = await cli(env, ["codex", "--pane", "feat-x", "--max-cost-usd", "3", "--base-url", capped.base, "--codex", codex], { cwd });
  assert.equal(first.code, 0, first.err);
  const line = new RegExp(`To attach again: agentrun (codex --agent widget --pane feat-x --max-cost-usd 3 --base-url \\S+)\n`).exec(first.err);
  assert.ok(line, first.err);
  const rerun = await cli(env, [...line[1].split(" "), "--codex", codex], { cwd });
  assert.equal(rerun.code, 0, rerun.err);
  assert.equal(capped.seen.runs[1].body.pane_name, "feat-x");
  assert.equal(capped.seen.runs[1].body.max_cost_usd, 3);

  // Named panes off (one live pane an agent): refused before any start.
  const off = await projectServer(t, { agents, panes: { panes: [], max_panes: 1 } });
  const refused = await cli(env, ["codex", "--pane", "feat-x", "--base-url", off.base, "--codex", codex], { cwd });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /agentrun codex: --pane feat-x: named panes are off on this server/);
  assert.deepEqual(off.seen.runs, []);
  const main = await cli(env, ["codex", "--pane", "main", "--base-url", off.base, "--codex", codex], { cwd });
  assert.equal(main.code, 0, main.err);
  assert.equal(off.seen.runs[0].body.pane_name, "main");

  // With no binding, the server's setting is checked before the checkout's agent is made.
  const unbound = await projectServer(t, { agents: [{ agent_id: "codex", definition: { id: "codex" } }], panes: { panes: [], max_panes: 4 } });
  const made = await cli(env, ["codex", "--pane", "feat-x", "--base-url", unbound.base, "--codex", codex], { cwd });
  assert.equal(made.code, 0, made.err);
  assert.deepEqual(unbound.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/codex/panes", "POST /v2/agents", "GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"]);
  assert.equal(unbound.seen.runs[0].body.pane_name, "feat-x");
});
