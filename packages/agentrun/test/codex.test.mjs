// `agentrun codex` (EXPERIMENTAL): a held run with a live Codex session, and the person's own Codex TUI attached to it as a
// client alone. Against a stand-in server (the run's create, its read, the attach route's WebSocket and the release) and a
// stand-in codex that dials the --remote socket it is given: the CLI asks for the hold, waits for the session, carries
// the TUI's handshake to the server with its token (the TUI never holds it), and releases the run when the TUI exits.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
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
const sock = args[args.indexOf("--remote") + 1].slice("unix://".length);
const c = connect(sock, () => c.write("GET / HTTP/1.1\\r\\nHost: localhost\\r\\nAuthorization: Bearer nope\\r\\nOrigin: http://x\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\\r\\nSec-WebSocket-Version: 13\\r\\n\\r\\n"));
let got = "";
c.on("data", (d) => {
  got += d.toString("latin1");
  if (got.includes("\\r\\n\\r\\n") && !got.includes("hello")) c.write("hello");
  if (got.endsWith("hello")) {
    writeFileSync(process.env.SAW, JSON.stringify({ args, got, cwd: process.cwd(), files: readdirSync(process.cwd()), key: process.env.AGENTRUN_API_KEY ?? null, home: process.env.CODEX_HOME ?? null, homeThere: existsSync(process.env.CODEX_HOME ?? ""), config: existsSync(process.env.CODEX_HOME + "/config.toml") ? readFileSync(process.env.CODEX_HOME + "/config.toml", "utf8") : null }));
    c.end();
    process.exit(0);
  }
});
`;

async function standIn(t, { readyAfter = 2, readyAtMs, agent = "coder" } = {}) {
  const seen = { creates: [], upgrades: [], releases: [], probes: 0, reads: 0, firstProbe: undefined, attachedAt: undefined };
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
    if (req.method === "GET" && req.url === "/v2/runs/run-7") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-7", status, computer: { held: { state: status === "queued" ? "waiting" : "released" } } }));
    if (req.method === "POST" && req.url === "/v2/runs/run-7/computer/release") {
      seen.releases.push(body);
      return res.writeHead(200, { "content-type": "application/json" }).end("{}");
    }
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
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.pipe(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2`, end: () => void (status = "cancelled") };
}

test("agentrun codex --agent: a held run asking for the Codex session, the TUI attached through the server on the CLI's token, released at its exit", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex");
  const { seen, base } = await standIn(t);
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const saw = join(dir, "saw.json");
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--agent", "coder", "--base-url", base, "--codex", codex, "--max-cost-usd", "2", "--", "-C", "/workspace/app"]);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "Codex session" }, hold: true, hold_tui: "codex", max_cost_usd: 2 }]);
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
  assert.equal(seen.releases.length, 1, "released at the TUI's exit");
  assert.match(out.err, /run run-7 released/);
  assert.ok(!`${out.out}${out.err}`.includes(TOKEN), "the token is never printed");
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

test("agentrun codex --run keeps the run at the TUI's exit unless --release; flags are checked before any request", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-run");
  const { seen, base } = await standIn(t, { readyAfter: 0 });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const run = (args) => cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, ["codex", ...args, "--base-url", base, "--codex", codex]);
  const kept = await run(["--run", "run-7"]);
  assert.equal(kept.code, 0, kept.err);
  assert.deepEqual([seen.creates.length, seen.releases.length], [0, 0]);
  assert.match(kept.err, /run-7 kept\. To reconnect, run:\n  agentrun codex --run run-7\n/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")).args.slice(2), ["-C", "/workspace", "resume", "--last"], "an attach again opens the session's latest conversation");
  const released = await run(["--run", "run-7", "--release"]);
  assert.equal(released.code, 0, released.err);
  assert.equal(seen.releases.length, 1);

  for (const args of [["--agent", "a", "--run", "b"], ["--run", "run-7", "--keep", "--release"], ["--run", "bad id"], ["--agent", "coder", "--effort", "xhigh"]]) {
    const refused = await run(args);
    assert.equal(refused.code, 2, `${args.join(" ")}: ${refused.err}`);
  }
  assert.deepEqual([seen.creates.length, seen.releases.length], [0, 1], "a refused flag sends nothing");
});

test("the TUI starts in the box's folder unless told another, and gets no sandbox or approval flag (a resume refuses one)", async () => {
  const { tuiArgs } = await import("../lib/codex.mjs");
  assert.deepEqual(tuiArgs([]), ["-C", "/workspace"]);
  assert.deepEqual(tuiArgs(["--cd=/workspace/x", "fix it"]), ["--cd=/workspace/x", "fix it"]);
  assert.deepEqual(tuiArgs([], true), ["-C", "/workspace", "resume", "--last"], "an attach again resumes the latest conversation");
  assert.deepEqual(tuiArgs(["resume", "abc"], true), ["-C", "/workspace", "resume", "abc"], "unless told what to open");
});

test("with no --agent the CLI runs the agent named codex (AGENTRUN_CODEX_AGENT names another), at the effort of the person's own Codex config", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("codex-own", 'model = "gpt-x"\nmodel_reasoning_effort = "xhigh"\nmodel_reasoning_summary = "detailed"\napi_key = "nope"\n\n[tui]\ntheme = "dark"\n\n[model_providers.x]\nbase_url = "http://nope"\n');
  const { seen, base } = await standIn(t, { readyAfter: 0, agent: "codex" });
  const codex = join(dir, "codex");
  writeFileSync(codex, FAKE_CODEX);
  chmodSync(codex, 0o755);
  const saw = join(dir, "saw.json");
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--base-url", base, "--codex", codex]);
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "Codex session" }, hold: true, hold_tui: "codex", effort: "high" }], "xhigh is a run's high");
  const config = JSON.parse(readFileSync(saw, "utf8")).config;
  assert.match(config, /^model_reasoning_effort = "xhigh"\nmodel_reasoning_summary = "detailed"$/m, "the person's own look and effort reach the TUI");
  assert.match(config, /\[tui\]\ntheme = "dark"/);
  assert.doesNotMatch(config, /gpt-x|api_key|base_url|model_providers/, "never their model, keys or providers: the run's model is the session's");

  const low = await cli({ ...env, AGENTRUN_API_KEY: TOKEN, SAW: saw }, ["codex", "--base-url", base, "--codex", codex, "--effort", "low"]);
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
  const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["codex", "--run", "run-7", "--release", "--base-url", base, "--codex", codex], { timeout: 30_000 });
  assert.equal(out.code, 0, out.err);
  assert.match(out.err, /run run-7 ended \(cancelled\)/);
  assert.equal(seen.releases.length, 0, "an ended run is not released again");
});
