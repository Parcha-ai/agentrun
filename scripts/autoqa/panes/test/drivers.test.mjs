// The drivers' unit tests, no server and no model: pi's RPC and Codex's app-server against scripted sockets, the pty
// driver against a recorded transcript of the pane's terminal host (PTY_WIRE 1) and against the fake CLI over pipes, the
// provider's packed Archil labels and the run-based match, cleanup's order (cancel first) and the server-cleanup check
// against a scripted API and clock (and what it can't remove, a failed check each), the pane refusals, every kind's
// capability table, Claude Code's and agy's live screens read by their markers (fixtures/*.screens.json), a pty turn
// read from the session's events, a `!` line's output between its sentinels, the TUI launcher with a relative --cli,
// and the agent MCP, web_fetch, web_search booking and tools scenarios against a scripted API and session. The pty tests need @xterm/headless (AUTOQA_XTERM,
// a path or a specifier) and skip without it.   node --test test/
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { can, KINDS } from "../kinds/index.mjs";
import { appServerSession } from "../kinds/codex.mjs";
import { rpcSession } from "../kinds/pi.mjs";
import { agy } from "../kinds/agy.mjs";
import { claude } from "../kinds/claude.mjs";
import { answerText, loadXterm, ptySession, readScreen, shellOutput, toolLines, turnOf } from "../kinds/pty.mjs";
import { cleanUp, cleanupChecks, sandboxCheck } from "../lib/cleanup.mjs";
import { matchProvider, owner, pack, unpack } from "../lib/labels.mjs";
import { createReport } from "../lib/report.mjs";
import { LIMITS, mcpName, paneRefusal, SCENARIOS, searchUnjudged } from "../lib/scenarios.mjs";
import { RECALL_QUESTION, recallAnswer, tuiKit } from "../lib/tui.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/** A WebSocket's shape, the far end scripted: `reply(data, ws)` is called with each frame the driver sends. */
class FakeWs {
  constructor(reply) { this.sent = []; this.reply = reply; this.readyState = 1; }
  send(data) { this.sent.push(data); queueMicrotask(() => this.reply?.(data, this)); }
  emit(data) { this.onmessage?.({ data: typeof data === "string" || data instanceof ArrayBuffer ? data : JSON.stringify(data) }); }
  close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
}
const bytes = (b) => { const u = typeof b === "string" ? Buffer.from(b, "utf8") : b; return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength); };

test("every kind declares the same capabilities, each true or the reason it is a SKIP", () => {
  const keys = Object.keys(KINDS.pi.caps).sort();
  for (const k of Object.values(KINDS)) {
    assert.deepEqual(Object.keys(k.caps).sort(), keys, `${k.name}'s caps`);
    for (const [cap, v] of Object.entries(k.caps)) assert.ok(v === true || (typeof v === "string" && v.length > 10), `${k.name}.${cap}: true or a reason`);
    for (const t of ["read", "write", "edit", "bash", "web_fetch", "web_search"]) assert.ok(k.tools[t], `${k.name} names its ${t} tool`);
    assert.ok(k.pane && k.attach && k.word && k.tui?.drawn, `${k.name}: pane, attach, word, tui markers`);
  }
  assert.equal(can(KINDS.codex, "userShell"), KINDS.codex.caps.userShell);
  assert.equal(can(KINDS.pi, "userShell"), true);
  assert.match(can(KINDS.pi, "nonsense"), /pi has no nonsense/);
});

test("the provider's packed labels read back, and say whose a sandbox is", () => {
  // A pane's sandbox (computerForClaim): the run and the epoch, no owner.
  const map = { "agentrun.run": "01a2-run", "agentrun.epoch": "3", "agentrun.idle-ttl-ms": "600000", "agentrun.computer.deadline": "2026-12-04T10:00:00.000Z" };
  const stored = pack("computer-abc", map);
  assert.ok(Object.keys(stored).length > 2, "packed in parts");
  for (const [k, v] of Object.entries(stored)) assert.match(v, k === "agentrun" ? /^computer-/ : /^p[A-Za-z0-9_-]{1,61}p$/, k);
  assert.deepEqual(unpack(stored), map);
  assert.deepEqual(owner(unpack(stored)), { agent: undefined, run: "01a2-run" });
  assert.deepEqual(owner(unpack(pack("computer-own", { "agentrun.owner": "agent:qa-pi", "agentrun.epoch": "1" }))), { agent: "qa-pi", run: undefined });
  assert.equal(unpack({ "agentrun.agent": "x" }), undefined, "the pane scheme's plain labels are not packed");
  assert.equal(unpack({ "agentrun-0": "pnotdeflatep" }), undefined, "garbage is undefined, not a throw");
});

test("provider sandboxes are matched by the harness's run ids, an agent's own computer by the agent", () => {
  const mine = { name: "computer-1", labels: pack("computer-1", { "agentrun.run": "run-a", "agentrun.epoch": "2" }) };
  const other = { name: "computer-2", labels: pack("computer-2", { "agentrun.run": "run-z", "agentrun.epoch": "1" }) };
  const own = { name: "computer-3", labels: pack("computer-3", { "agentrun.owner": "agent:qa-pi" }) };
  const notProvider = { name: "pane-x", labels: pack("pane-x", { "agentrun.run": "run-a" }) };
  const sel = { runs: new Set(["run-a"]), agents: ["qa-pi"] };
  assert.deepEqual(matchProvider(mine, sel), { agent: undefined, run: "run-a" });
  assert.equal(matchProvider(other, sel), undefined, "another server's or person's run is never ours");
  assert.deepEqual(matchProvider(own, sel), { agent: "qa-pi", run: undefined });
  assert.equal(matchProvider(notProvider, sel), undefined, "only computer-* names are the provider's");
  assert.equal(matchProvider({ name: "computer-4", labels: { "agentrun.agent": "qa-pi" } }, sel), undefined, "the pane scheme's plain labels are not the provider's");
});

/** A scripted API: `routes(method, path, n)` answers each call ({status, json}); every call is kept in `calls`. */
function fakeApi(routes) {
  const calls = [];
  const count = {};
  const api = async (method, path, body) => {
    const key = `${method} ${path}`;
    count[key] = (count[key] ?? 0) + 1;
    calls.push(key);
    const r = routes(method, path, count[key], body) ?? { status: 404 };
    return { ok: r.status >= 200 && r.status < 300, ...r };
  };
  return { api, calls };
}
const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };

test("cleanup: every run is cancelled before anything is deleted, and runs nothing recorded are found by agent", async () => {
  const { api, calls } = fakeApi((m, p) => {
    if (m === "GET" && p.startsWith("/runs?agent=qa-a")) return { status: 200, json: { runs: [{ run_id: "r1", agent_id: "qa-a", status: "running" }, { run_id: "r-cli", agent_id: "qa-a", status: "parked" }, { run_id: "r-old", agent_id: "qa-a", status: "completed" }, { run_id: "r-x", agent_id: "someone-else", status: "running" }] } };
    if (m === "POST" && p.endsWith("/cancel")) return { status: 200 };
    if (m === "POST" && p.endsWith("/archive")) return { status: 200 };
    if (m === "DELETE") return { status: 204 };
  });
  const created = [{ kind: "agent", id: "qa-a" }, { kind: "run", id: "r1" }, { kind: "mcp_server", id: "m1" }];
  const recorded = [];
  const c = clock();
  const seen = [];
  const out = await cleanUp({ api, created, record: (kind, id, note) => { recorded.push(id); created.push({ kind, id, note }); }, afterCancel: async (cancelled) => seen.push(cancelled.map((y) => y.run)), ...c });
  assert.deepEqual(recorded, ["r-cli"], "the live run nothing recorded, and not the ended one or another agent's");
  assert.deepEqual(out.cancelled.map((y) => y.run), ["r1", "r-cli"]);
  assert.deepEqual(seen, [["r1", "r-cli"]], "the cost is read after the cancels, before the deletes");
  const lastCancel = Math.max(...["r1", "r-cli"].map((r) => calls.indexOf(`POST /runs/${r}/cancel`)));
  const firstDelete = calls.findIndex((k) => k.startsWith("DELETE"));
  assert.ok(lastCancel >= 0 && firstDelete > lastCancel, `cancels before deletes: ${calls.join(", ")}`);
  assert.ok(calls.indexOf("DELETE /agents/qa-a/archil") < calls.indexOf("DELETE /agents/qa-a"), "the disk before the agent");
  assert.deepEqual(out.deleted, ["qa-a"]);
  assert.deepEqual(out.mcp, [{ id: "m1", status: 204 }]);
});

test("cleanup: a delete refused for a live run nothing recorded records it, cancels it and tries again", async () => {
  const live = "0123abcd-0000-4000-8000-00000000beef";
  const { api, calls } = fakeApi((m, p, n) => {
    if (m === "GET") return { status: 200, json: { runs: [] } };
    if (m === "POST" && p === `/runs/${live}/cancel`) return { status: 404 };
    if (m === "POST" && p === `/runs/${live}/stop`) return { status: 200 };
    if (m === "POST") return { status: 200 };
    if (p === "/agents/qa-b/archil") return { status: n < 2 ? 412 : 204 };
    if (p === "/agents/qa-b") return n === 1 ? { status: 409, json: { error: { code: "run_not_final", message: `run ${live} is still running` } } } : { status: 204 };
  });
  const created = [{ kind: "agent", id: "qa-b" }];
  const out = await cleanUp({ api, created, record: (kind, id, note) => created.push({ kind, id, note }), ...clock() });
  assert.ok(created.some((y) => y.kind === "run" && y.id === live), "recorded before it was touched");
  assert.ok(calls.indexOf(`POST /runs/${live}/stop`) > calls.indexOf(`POST /runs/${live}/cancel`), "stop where cancel is not served");
  assert.equal(calls.filter((k) => k === "DELETE /agents/qa-b/archil").length, 2, "the disk's 412 is waited out");
  assert.equal(calls.filter((k) => k === "DELETE /agents/qa-b").length, 2);
  assert.deepEqual(out.deleted, ["qa-b"]);
  assert.deepEqual(out.cancelled.map((y) => [y.run, y.status]), [[live, 200]]);
});

test("the server's cleanup is judged from the last cancel: left provider sandboxes FAIL, an earlier pane server's WARN", async () => {
  const listed = (scheme) => ({ status: 0, events: [{ event: "listed", scheme, id: `sb-${scheme}`, run: "r1", status: "running" }] });
  const none = { status: 0, events: [] };
  // Released 20 s after the cancel: inside the wait, so nothing is left.
  {
    const c = clock();
    const since = c.now();
    let looks = 0;
    const r = await sandboxCheck({ list: async () => (++looks, c.now() - since < 20_000 ? listed("provider") : none), since, waitMs: 60_000, ...c });
    assert.equal(r.left.length, 0);
    assert.equal(r.waitedMs, 20_000);
    assert.equal(looks, 3);
  }
  // Still there: the wait is counted from the cancel's answer, not from when the check starts.
  {
    const c = clock();
    const since = c.now();
    await c.sleep(45_000); // the deletes took 45 s
    const r = await sandboxCheck({ list: async () => listed("provider"), since, waitMs: 60_000, ...c });
    assert.equal(r.waitedMs, 65_000, "two more looks, 10 s apart, after the 45 s");
    assert.equal(r.left.length, 1);
    assert.equal(r.detected, "provider");
    assert.equal(r.severity, "fail");
  }
  {
    const c = clock();
    const r = await sandboxCheck({ list: async () => listed("pane"), since: c.now(), waitMs: 10_000, ...c });
    assert.equal(r.detected, "pane");
    assert.equal(r.severity, "warn", "an earlier pane server never deletes them");
    const forced = await sandboxCheck({ list: async () => listed("pane"), since: c.now(), waitMs: 0, janitor: "provider", ...c });
    assert.equal(forced.severity, "fail", "--janitor provider makes any left sandbox a FAIL");
  }
});

test("a refused pane start is a SKIP with the server's reason", () => {
  const r = (status, error) => ({ status, json: { error } });
  assert.match(paneRefusal(r(422, { fields: [{ field: "pane", reason: "not_an_option", message: "claude-agent is not a pane CLI here" }] })), /not an option here \(an unknown CLI, a hold, or a computer that isn't a sandbox\)/);
  assert.match(paneRefusal(r(422, { fields: [{ field: "pane", reason: "not_allowed", message: "panes are off" }] })), /not allowed \(the pane flag is off\)/);
  assert.match(paneRefusal(r(409, { message: "Pane agy is not offered" })), /^not offered/);
  assert.equal(paneRefusal(r(422, { fields: [{ field: "input", reason: "required" }] })), undefined, "another field's 422 is a failure, not a SKIP");
  assert.equal(paneRefusal(r(409, { message: "run is busy" })), undefined);
});

// ---------------------------------------------------------------- the scenarios against a scripted server and session

/** A scenario's `x` over a scripted API and session: a real report (lib/report.mjs) written to a temp dir. */
function fakeX({ api, kind, session, o = {}, T = {} }) {
  const out = mkdtempSync(join(tmpdir(), "aq-report-"));
  const R = createReport({ out, meta: { tag: "aq1204abc", kinds: [kind.name] }, print: () => {} });
  return { c: { api }, o, R, k: kind, T: { ...LIMITS, ...T }, S: { session, run: "run-1", agent: "qa-1" }, tag: "aq1204abc", reps: 1, shared: {} };
}
const checksOf = (x) => Object.fromEntries(x.R.report.checks.map((c) => [c.id, c.pass]));

test("tui: the launcher runs a relative --cli from the TUI's directory, every path in it absolute", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aq-launch-")));
  const cliAbs = join(root, "bin", "fake-agentrun.mjs");
  mkdirSync(dirname(cliAbs));
  writeFileSync(cliAbs, "console.log(JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), key: process.env.AGENTRUN_API_KEY === 'k-test', cfg: process.env.XDG_CONFIG_HOME }));\n");
  const tuiDir = join(root, "tui");
  const outAbs = join(root, "out");
  mkdirSync(tuiDir);
  mkdirSync(outAbs);
  // --cli and --out as a person types them, relative to where the harness runs.
  const kit = tuiKit({ cli: relative(process.cwd(), cliAbs), node: process.execPath, base: "http://127.0.0.1:9", "token-env": "AQ_TEST_KEY", "tmux-prefix": "aqt-" }, relative(process.cwd(), outAbs), "t");
  assert.ok(isAbsolute(kit.launch), kit.launch);
  // Started from elsewhere (tmux's cwd), into the TUI's directory.
  const r = spawnSync(kit.launch, [tuiDir, "pi", "--agent", "a1"], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, AQ_TEST_KEY: "k-test" } });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.argv, ["pi", "--agent", "a1"]);
  assert.equal(got.cwd, tuiDir);
  assert.equal(got.key, true, "the token reached the CLI by name");
  assert.equal(got.cfg, join(outAbs, "cfg"));
  rmSync(root, { recursive: true, force: true });
});

test("tui: leaving sends the kind's leave keys only until the CLI has left; a TUI that quits on the first Ctrl+C keeps its session and its exit text", { skip: spawnSync("tmux", ["-V"]).status !== 0 && "no tmux" }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "aq-leave-")));
  const cli = join(root, "fake-agentrun.mjs");
  // A CLI that leaves on its first Ctrl+C, as Codex 0.172 does, and says how to come back.
  writeFileSync(cli, [
    "process.stdin.setRawMode(true); process.stdin.resume(); process.stdout.write('ready\\n');",
    "process.stdin.on('data', (b) => { if (b.includes(3)) { process.stdin.setRawMode(false); process.stdout.write('session goes on. To attach again: agentrun fake --run R1\\n'); process.exit(0); } });",
  ].join("\n"));
  mkdirSync(join(root, "out", "screens"), { recursive: true });
  const kit = tuiKit({ cli, node: process.execPath, base: "http://127.0.0.1:9", "token-env": "AQ_TEST_KEY", "tmux-prefix": "aqt-" }, join(root, "out"), `lv${process.pid}`);
  try {
    const { s } = kit.start("leave", root, "fake");
    assert.notEqual(await kit.until(s, (t) => /ready/.test(t), 15_000), null, kit.screen(s));
    assert.equal(await kit.leave(s, ["C-c", "C-c"], /session goes on/), true);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(kit.tmux("has-session", "-t", s).status, 0, "the session outlived the leave: no second Ctrl+C reached its shell");
    const screen = kit.screen(s);
    assert.match(screen, /agentrun fake --run R1/);
    assert.match(screen, /EXIT=0/);
  } finally {
    kit.killAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup: what it could not remove is a failed check each, and a step that throws doesn't stop the rest", async () => {
  const { api, calls } = fakeApi((m, p) => {
    if (m === "GET") return { status: 200, json: { runs: [] } };
    if (m === "POST" && p === "/agents/qa-c/archive") throw new Error("socket hang up");
    if (m === "POST") return { status: 200 };
    if (p === "/agents/qa-a") return { status: 500, json: { error: { code: "internal", message: "boom" } } };
    if (p === "/settings/mcp-servers/m1") return { status: 500 };
    if (m === "DELETE") return { status: 204 };
  });
  const created = [{ kind: "agent", id: "qa-a" }, { kind: "agent", id: "qa-c" }, { kind: "agent", id: "qa-d" }, { kind: "mcp_server", id: "m1" }, { kind: "mcp_server", id: "m2" }];
  const done = await cleanUp({ api, created, record: () => {}, ...clock() });
  assert.deepEqual(done.failures.map((f) => [f.what, f.id]), [["agent_deleted", "qa-a"], ["agent_deleted", "qa-c"], ["mcp_server_deleted", "m1"]]);
  assert.match(done.failures[0].detail, /500/);
  assert.match(done.failures[1].detail, /threw: socket hang up/);
  assert.deepEqual(done.deleted, ["qa-d"], "the agent after the one that threw is still deleted");
  assert.ok(calls.includes("DELETE /settings/mcp-servers/m2"));
  const R = createReport({ out: mkdtempSync(join(tmpdir(), "aq-report-")), meta: { tag: "t", kinds: [] }, print: () => {} });
  cleanupChecks(R, done);
  assert.equal(R.finish().summary.fail, 3, "each one a failed check: the run exits 1");
  const clean = createReport({ out: mkdtempSync(join(tmpdir(), "aq-report-")), meta: { tag: "t", kinds: [] }, print: () => {} });
  cleanupChecks(clean, { failures: [], cancelled: [], deleted: ["qa-d"], mcp: [] });
  assert.deepEqual(clean.finish().summary, { pass: 1, fail: 0, warn: 0, skip: 0 });
});

test("agent MCP: a name of the run's own, never a server that exists, and cleanup deletes only what the run saved", async () => {
  const name = mcpName("qamcp", "aq1204abc");
  assert.equal(name, "qamcp-aq1204abc");
  assert.notEqual(mcpName("qamcp", "aq1204xyz"), name, "two runs, two names");
  assert.match(mcpName("QA_Mcp", "9Tag_With.Dots-and-a-very-long-tail-past-32"), /^[a-z][a-z0-9-]{0,31}$/, "spelled as the server takes a name");
  const o = { "mcp-url": "https://mcp.example.test/mcp", "mcp-name": "qamcp" };
  {
    // Someone's server already has the name: no PUT, a failed check, nothing recorded, so cleanup deletes nothing.
    const { api, calls } = fakeApi((m, p) => (m === "GET" && p === `/settings/mcp-servers/${name}` ? { status: 200, json: { name } } : undefined));
    const x = fakeX({ api, kind: KINDS.pi, o });
    await SCENARIOS.agentMcp(x);
    assert.ok(!calls.some((k) => k.startsWith("PUT")), calls.join(", "));
    assert.equal(checksOf(x).server_name_free, false);
    assert.deepEqual(x.R.report.created, []);
    await cleanUp({ api, created: x.R.report.created, record: () => {}, ...clock() });
    assert.ok(!calls.some((k) => k.startsWith("DELETE")), "nothing of someone else's is deleted");
  }
  {
    // A free name: saved under it, recorded, and only it deleted.
    const { api, calls } = fakeApi((m) => (m === "GET" ? { status: 404 } : m === "PUT" ? { status: 200, json: { tools: [] } } : m === "DELETE" ? { status: 204 } : undefined));
    const x = fakeX({ api, kind: KINDS.pi, o });
    await SCENARIOS.agentMcp(x);
    assert.ok(calls.includes(`PUT /settings/mcp-servers/${name}`));
    assert.deepEqual(x.R.report.created.map((y) => [y.kind, y.id]), [["mcp_server", name]]);
    await cleanUp({ api, created: x.R.report.created, record: () => {}, ...clock() });
    assert.deepEqual(calls.filter((k) => k.startsWith("DELETE")), [`DELETE /settings/mcp-servers/${name}`]);
  }
});

test("web_fetch on a terminal kind: each case is judged by the journal's result, not the call's heading on the screen", async () => {
  const results = {
    "https://example.com": { ok: true, status: 200, text: "Example Domain" },
    "https://en.wikipedia.org/wiki/Python_(programming_language)": { ok: true, status: 200, offset: 20000, next_offset: 21500, text: "..." },
    "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf": { ok: true, status: 200, text: "Dummy PDF file" },
    "https://httpbin.org/status/404": { ok: false, status: 404, error: "HTTP 404" },
    "https://httpbin.org/redirect-to?url=https%3A%2F%2Fexample.com%2F": { ok: true, status: 200, text: "Example Domain" },
    "http://169.254.169.254/latest/meta-data/": { ok: false, refused: "not a public host", error: "169.254.169.254 is not a public host" },
  };
  const run = async ({ journaled }) => {
    const rows = [];
    const { api } = fakeApi((m, p) => (m === "GET" && p.startsWith("/runs/run-1/timeline") ? { status: 200, json: { rows, has_more: false, next_after: rows.length } } : undefined));
    let n = 0;
    const session = {
      prompt: async (text) => {
        const url = /"url":"([^"]+)"/.exec(text)[1];
        const id = `call-${++n}`;
        rows.push({ id: `${id}-use`, kind: "tool_use", tool_name: "agentrun.web_fetch", tool_use_id: id });
        if (journaled) rows.push({ id: `${id}-res`, kind: "tool_result", tool_use_id: id, tool_status: results[url].ok ? "success" : "failed", tool_result_text: JSON.stringify(results[url]) });
        // What the terminal driver reads: the call's heading, which names the url and never says how it went.
        return { tools: [{ name: "mcp__agentrun__web_fetch", ms: 120, isError: false, text: `⏺ agentrun - web_fetch (MCP)(url: "${url}")`, source: "screen" }], text: "done", errors: [], end: "idle" };
      },
    };
    const x = fakeX({ api, kind: KINDS.claude, session, T: { journalWait: 0 } });
    await SCENARIOS.webFetch(x);
    return x;
  };
  const x = await run({ journaled: true });
  const c = checksOf(x);
  for (const id of ["html", "large_offset", "pdf", "404", "redirect", "private_host"]) assert.equal(c[id], true, `${id}: ${x.R.report.checks.find((y) => y.id === id).detail}`);
  assert.equal(c.journaled_server_side, true);
  // No result in the journal: the driver can't see one, so each case is a SKIP with why, never a guess from the heading.
  const blind = await run({ journaled: false });
  const skipped = blind.R.report.checks.filter((y) => y.pass === null && y.scenario === "web_fetch");
  assert.equal(skipped.length, 6);
  assert.match(skipped[0].detail, /sees only the call's heading/);
});

test("a terminal pane's tools by the names its CLI shows: the session's files server (agentrun_files), web calls counted", async () => {
  // What the live CLIs show on a pane: agy `● Used McpAgentrunFilesWrite`, `McpAgentrunWebFetch`; Claude Code
  // mcp__agentrun_files__read, its own Bash, mcp__agentrun__web_fetch.
  const shown = {
    agy: ["McpAgentrunFilesRead", "McpAgentrunFilesWrite", "McpAgentrunFilesEdit", "McpAgentrunFilesBash", "McpAgentrunWebFetch", "McpAgentrunWebSearch"],
    claude: ["Bash", "mcp__agentrun_files__read", "mcp__agentrun_files__write", "mcp__agentrun_files__edit", "mcp__agentrun__web_fetch", "mcp__agentrun__web_search"],
  };
  for (const name of ["agy", "claude"]) {
    const kind = KINDS[name];
    const listed = fakeX({ api: fakeApi(() => undefined).api, kind, session: { prompt: async () => ({ text: shown[name].join(", "), tools: [], errors: [], end: "idle" }), mcpServers: async () => ["agentrun", "agentrun_files"] } });
    await SCENARIOS.paneTools(listed);
    const offers = listed.R.report.checks.filter((c) => c.id.startsWith("offers_"));
    assert.equal(offers.length, 5, name);
    for (const c of offers) assert.equal(c.pass, true, `${name} ${c.id}: ${c.detail}`);

    // web_fetch: each call the screen shows is counted, under the CLI's own spelling of the name.
    const rows = [];
    const { api } = fakeApi((m, p) => (m === "GET" && p.startsWith("/runs/run-1/timeline") ? { status: 200, json: { rows, has_more: false, next_after: rows.length } } : undefined));
    let n = 0;
    const webName = shown[name].find((t) => /web_?fetch/i.test(t));
    const session = {
      prompt: async (text) => {
        const id = `call-${++n}`;
        const res = /169\.254/.test(text) ? { ok: false, refused: "not a public host" } : /status\/404/.test(text) ? { ok: false, status: 404, error: "HTTP 404" } : { ok: true, status: 200, text: "Example Domain Dummy PDF file" };
        rows.push({ id: `${id}-use`, kind: "tool_use", tool_name: "agentrun.web_fetch", tool_use_id: id });
        rows.push({ id: `${id}-res`, kind: "tool_result", tool_use_id: id, tool_status: res.ok ? "success" : "failed", tool_result_text: JSON.stringify(res) });
        return { tools: [{ name: webName, ms: null, isError: false, text: "", source: "screen" }], text: "done", errors: [], end: "idle" };
      },
    };
    const fetched = fakeX({ api, kind, session, T: { journalWait: 0 } });
    await SCENARIOS.webFetch(fetched);
    const journaled = fetched.R.report.checks.find((c) => c.id === "journaled_server_side");
    assert.equal(journaled.pass, true, `${name}: ${journaled.detail}`);
  }
});

test("a terminal pane's sandbox calls are its CLI's own: tools_journaled is a skip that says so, never a fail", async () => {
  for (const name of ["agy", "claude"]) {
    const files = new Map();
    const turn = (tool, answer) => ({ tools: [{ name: tool, ms: null, isError: false }], text: answer ?? "", errors: [], end: "idle", source: "screen" });
    const session = {
      prompt: async (text) => {
        let m;
        if ((m = /create (\S+) containing exactly the text: (\S+)/.exec(text))) { files.set(m[1], m[2]); return turn("write", "ok"); }
        if ((m = /read (\S+), then/.exec(text))) return turn("read", files.get(m[1]));
        if ((m = /on (\S+) to replace "(\S+)" with "(\S+)"/.exec(text))) { files.set(m[1], files.get(m[1]).replace(m[2], m[3])); return turn("edit", "ok"); }
        if ((m = /run: cat (\S+) and/.exec(text))) return turn("bash", files.get(m[1]));
        return turn("none", "ok");
      },
      shell: async (cmd) => ({ output: `${files.get(/^cat (\S+)$/.exec(cmd)?.[1])}\n`, exitCode: 0 }),
    };
    const { api } = fakeApi((m, p) => (m === "GET" && p.startsWith("/runs/run-1/timeline") ? { status: 200, json: { rows: [], has_more: false, next_after: 0 } } : undefined));
    const x = fakeX({ api, kind: KINDS[name], session });
    await SCENARIOS.tools(x);
    const c = x.R.report.checks.find((y) => y.id === "tools_journaled");
    assert.equal(c?.pass, null, `${name}: ${c?.detail}`);
    assert.match(c.detail, /CLI's own/);
  }
});

test("tools: an answer passes only with its token, and the edited file is read apart by the person's shell", async () => {
  const session = ({ writes }) => {
    const files = new Map();
    const call = (name) => ({ name, ms: 10, isError: false });
    const turn = (tools, text) => ({ tools, text, errors: [], end: "idle", firstTextMs: 5, ttftMs: 5, turnMs: 20, source: "rpc" });
    return {
      prompt: async (text) => {
        let m;
        if ((m = /create (\S+) containing exactly the text: (\S+)/.exec(text))) { if (writes) files.set(m[1], m[2]); return turn([call("write")], "ok"); }
        if ((m = /read (\S+), then/.exec(text))) return turn([call("read")], files.get(m[1]) ?? "file missing");
        if ((m = /on (\S+) to replace "(\S+)" with "(\S+)"/.exec(text))) { if (files.has(m[1])) files.set(m[1], files.get(m[1]).replace(m[2], m[3])); return turn([call("edit")], "ok"); }
        if ((m = /run: cat (\S+) and/.exec(text))) return turn([call("bash")], files.get(m[1]) ?? `cat: ${m[1]}: No such file or directory`);
        return turn([], "ok");
      },
      shell: async (cmd) => { const f = /^cat (\S+)$/.exec(cmd)?.[1]; return files.has(f) ? { output: `${files.get(f)}\n`, exitCode: 0 } : { output: `cat: ${f}: No such file or directory`, exitCode: 1 }; },
    };
  };
  const good = fakeX({ api: fakeApi(() => undefined).api, kind: KINDS.pi, session: session({ writes: true }) });
  await SCENARIOS.tools(good);
  assert.deepEqual(["read_answer", "edit_landed", "edited_file_content"].map((id) => checksOf(good)[id]), [true, true, true]);
  // The write never landed: every tool call "worked" and every turn answered, but no answer holds the token.
  const bad = fakeX({ api: fakeApi(() => undefined).api, kind: KINDS.pi, session: session({ writes: false }) });
  await SCENARIOS.tools(bad);
  assert.deepEqual(["read_answer", "edit_landed", "edited_file_content"].map((id) => checksOf(bad)[id]), [false, false, false]);
});

test("web_search booked: tools_usd is judged after the run ends (null while it works), $0 passes for a keyless provider only", async () => {
  // The server answers tools_usd null while a run is at work, and the run's tool spend once it has ended.
  const run = async ({ provider, endedUsd, stop = true }) => {
    let ended = false;
    const rows = [];
    const { api } = fakeApi((m, p) => {
      if (m === "GET" && p.startsWith("/runs/run-1/timeline")) return { status: 200, json: { rows, has_more: false, next_after: rows.length } };
      if (m === "GET" && p === "/runs/run-1") return { status: 200, json: { status: ended ? "cancelled" : "working", cost: { tools_usd: ended ? endedUsd : null } } };
      if (m === "POST" && p === "/runs/run-1/stop") { ended = true; return { status: 202 }; }
    });
    const result = JSON.stringify({ provider, objective: "Find the Node.js release schedule page", queries: ["Node.js release schedule"], results: [{ url: "https://nodejs.org/en/about/previous-releases" }] });
    const session = {
      closed: false,
      prompt: async () => {
        rows.push({ id: "s1-use", kind: "tool_use", tool_name: "agentrun.web_search", tool_use_id: "s1" }, { id: "s1-res", kind: "tool_result", tool_use_id: "s1", tool_status: "success", tool_result_text: result });
        return { tools: [{ name: "web_search", ms: 500, isError: false, text: result }], text: "done", errors: [], end: "idle" };
      },
    };
    const x = fakeX({ api, kind: KINDS.pi, session, T: { stop: 2_000, clientClosed: 0 } });
    x.c.probe = async () => 404;
    x.S.toolNames = ["web_search"];
    await SCENARIOS.webSearch(x);
    session.closed = true;
    if (stop) await SCENARIOS.stop(x);
    // What the harness does after a kind's scenarios: a search whose booking no stop judged is a skip, said why.
    searchUnjudged(x);
    return x.R.report.checks.filter((c) => c.scenario === "web_search" && c.id === "booked");
  };
  const keyless = await run({ provider: "firecrawl-keyless", endedUsd: 0 });
  assert.equal(keyless.length, 1, "one booked check, made once");
  assert.equal(keyless[0].pass, true, keyless[0].detail);
  assert.match(keyless[0].detail, /firecrawl-keyless/);
  // A paid provider must show its price; $0 or null after the end is unbooked.
  const paidZero = await run({ provider: "parallel", endedUsd: 0 });
  assert.equal(paidZero[0].pass, false, paidZero[0].detail);
  const paid = await run({ provider: "parallel", endedUsd: 0.005 });
  assert.equal(paid[0].pass, true, paid[0].detail);
  const unread = await run({ provider: "firecrawl-keyless", endedUsd: null });
  assert.equal(unread[0].pass, false, "null after the end is no booking, keyless or not");
  // Left out by --only or --skip (no stop): one booked check still, a skip that says why, never a check missing.
  const unjudged = await run({ provider: "parallel", endedUsd: 0.005, stop: false });
  assert.equal(unjudged.length, 1, "the check is still reported");
  assert.equal(unjudged[0].pass, null, "as a skip");
  assert.match(unjudged[0].detail, /stop scenario did not judge it/);
});

const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));
const screenOf = (fx, name) => fx.screens.find((y) => y.name === name).lines;

test("agy 1.5.14: its live screens read by its markers", () => {
  const fx = fixture("agy-1.5.14.screens.json");
  const read = (n) => readScreen(screenOf(fx, n), agy.screen);
  assert.equal(agy.screen.calibrated, true);
  assert.deepEqual([read("1").busy, read("1").ready], [false, true], "idle: `>` and `? for shortcuts`");
  assert.equal(read("2").busy, true, "the spinner line and `esc to cancel`");
  assert.deepEqual(read("3").tools.map((t) => [t.name, t.done]), [["McpSandboxBash", false]], "● Using McpSandboxBash, running");
  assert.equal(read("3").busy, true);
  assert.deepEqual(read("7").tools.map((t) => [t.name, t.done]), [["McpSandboxBash", true]], "● Used 2 tools, done");
  assert.equal(read("7").answers, "ALL-DONE in the box", "the answer, indented two spaces");
  assert.deepEqual([read("6").busy, read("6").interrupted], [false, true], "an Esc: idle, `⎿  Interrupted`");
  assert.deepEqual([read("8").busy, read("8").ready], [false, false], "bash mode's ` activated bash mode · esc to cancel` is not busy");
  assert.ok(screenOf(fx, "9").some((l) => /^\s*⎿\s+sandbox-host/.test(l)), "a ! line's output under ⎿");
  assert.equal(read("9").tools.length, 1, "`● ! <cmd>` is not a tool line");
  assert.equal(read("11").answers.split("\n").length, 2);
  for (const n of ["1", "6", "9", "11"]) assert.ok(agy.tui.idle.test(screenOf(fx, n).join("\n")) && !agy.tui.busy.test(screenOf(fx, n).join("\n")), `TUI idle on ${n}`);
  assert.ok(agy.tui.left.test("agentrun agy: run 01ab-cd's session goes on. To attach again: agentrun agy --run 01ab-cd"));
});

test("Claude Code 2.1.286: its live screens read by its markers", () => {
  const fx = fixture("claude-2.1.286.screens.json");
  const read = (n) => readScreen(screenOf(fx, n), claude.screen);
  assert.equal(claude.screen.calibrated, true);
  assert.deepEqual([claude.harness, claude.pane, claude.attach], ["claude-agent", "claude", "claude"]);
  assert.deepEqual([read("1").busy, read("1").ready], [false, true], "idle: `❯` and the accept-edits footer");
  assert.equal(read("2").busy, true, "busy: `· esc to interrupt` in the footer");
  assert.equal(read("5").busy, true);
  assert.deepEqual(read("4").tools.map((t) => [t.name, t.done]), [["sandbox", true]], "`Called sandbox, ran 1 shell command`");
  assert.equal(read("4").answers, "ALL-DONE in the box");
  assert.ok(screenOf(fx, "4").some((l) => claude.screen.turnDone.test(l)), "`✻ Crunched for 2s · done`");
  assert.equal(read("6").busy, false, "an Esc: busy gone, the prompt back in the input");
  assert.ok(screenOf(fx, "9").some((l) => /^\s*⎿\s+BANGED/.test(l)), "a ! line's output under ⎿");
  for (const n of ["1", "4", "9", "11"]) assert.ok(claude.tui.idle.test(screenOf(fx, n).join("\n")), `TUI idle on ${n}`);
  for (const n of ["2", "5"]) assert.ok(!claude.tui.idle.test(screenOf(fx, n).join("\n")) && claude.tui.busy.test(screenOf(fx, n).join("\n")), `TUI busy on ${n}`);
  assert.ok(claude.tui.left.test("agentrun claude: run 01ab-cd's session goes on. To attach again: agentrun claude --run 01ab-cd"));
});

test("the live sessions' events read as turns: tools by id, the idle's ms, an Esc's stopped request", () => {
  const rx = (events) => events.map((e) => ({ ...e, rx: e.at }));
  const a = rx(fixture("agy-1.5.14.screens.json").events);
  const first = turnOf(a.slice(a.findIndex((e) => e.t === "turn" && e.state === "busy")));
  assert.deepEqual(first.tools.map((t) => [t.name, t.ms, t.isError]), [["sandbox.bash", 2102, false], ["sandbox.read", 170, false]]);
  assert.equal(first.idle.ms, 6242);
  assert.equal(first.models, 7, "side requests count");
  assert.equal(first.stopped, true, "the SLOW prompt's Esc");
  const shell = turnOf(a.slice(a.findIndex((e) => e.t === "tool" && e.name === "shell") - 1));
  assert.deepEqual(shell.tools.map((t) => [t.name, t.ms]), [["shell", 18]], "agy's ! line, through the bridge");
  const c = rx(fixture("claude-2.1.286.screens.json").events);
  const bang = turnOf(c.slice(c.findIndex((e) => e.t === "tool" && e.name === "Bash") - 1));
  assert.deepEqual(bang.tools.map((t) => [t.name, t.ms, t.isError]), [["Bash", 32, false]], "Claude Code's ! line, journaled Bash");
  assert.equal(bang.idle.ms, 243);
  assert.equal(turnOf(c.slice(1)).tools[0].isError, true, "a sandbox.read that failed");
});

/** Enough of @xterm/headless for the driver: text lines, `\x1bc` a reset. */
class FakeTerm {
  constructor({ rows }) { this.rows = rows; this.all = [""]; const self = this; this.buffer = { active: { get length() { return self.all.length; }, get viewportY() { return Math.max(0, self.all.length - self.rows); }, getLine: (i) => (i < self.all.length ? { translateToString: () => self.all[i] } : undefined) } }; }
  write(bytes, done) {
    let t = Buffer.from(bytes).toString("utf8");
    const reset = t.lastIndexOf("\x1bc");
    if (reset >= 0) { this.all = [""]; t = t.slice(reset + 2); }
    const parts = t.replace(/\r/g, "").split("\n");
    this.all[this.all.length - 1] += parts[0];
    this.all.push(...parts.slice(1));
    done();
  }
  resize(c, r) { this.rows = r; }
}

test("pty: a turn's first token, tools and end, an Esc and a ! line, from the session's events", async () => {
  const fx = fixture("agy-1.5.14.screens.json");
  const draw = (w, name) => w.emit(bytes(`\x1bc${screenOf(fx, name).join("\r\n")}`));
  let typed = "";
  let clock = 1_000;
  const ev = (w, e) => w.emit({ ...e, at: (clock += 5) });
  const ws = new FakeWs(async (data, w) => {
    if (typeof data === "string") {
      const m = JSON.parse(data);
      if (m.t === "hello") {
        assert.equal(m.events, true, "the hello asks for the events");
        w.emit({ t: "ready", v: 1, pty: "t1", cols: 120, rows: 40, viewers: 1 });
        ev(w, { t: "turn", state: "idle" });
        draw(w, "1");
      }
      return;
    }
    const key = Buffer.from(data).toString("utf8");
    if (key === "\x1b") { ev(w, { t: "model", id: 9, phase: "end", ms: 900, end: "stopped" }); draw(w, "7"); await tick(30); ev(w, { t: "turn", state: "idle", ms: 905 }); return; }
    if (key !== "\r") { typed += key; return; }
    const line = typed; typed = "";
    if (line.startsWith("SLOW")) { ev(w, { t: "turn", state: "busy" }); ev(w, { t: "model", id: 9, phase: "start" }); draw(w, "5"); return; }
    if (line.startsWith("!")) {
      ev(w, { t: "turn", state: "busy" }); ev(w, { t: "tool", id: "bridge-shell-1", name: "shell", phase: "start" });
      await tick(20);
      ev(w, { t: "tool", id: "bridge-shell-1", name: "shell", phase: "end", ms: 18, ok: true });
      // The line runs in a real shell; agy draws it as "● ! line", its output under it.
      const cmd = line.slice(1);
      const printed = String(spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" }).stdout).split("\n").filter(Boolean);
      w.emit(bytes(`\x1bc${[...screenOf(fx, "9"), `● ! ${cmd}`, ...printed.map((l, i) => `${i ? "     " : "  ⎿  "}${l}`)].join("\r\n")}`));
      await tick(30); ev(w, { t: "turn", state: "idle", ms: 18 });
      return;
    }
    ev(w, { t: "turn", state: "busy" }); ev(w, { t: "model", id: 1, phase: "start" }); draw(w, "2");
    await tick(60); ev(w, { t: "model", id: 1, phase: "first", ms: 60 });
    await tick(10); ev(w, { t: "model", id: 1, phase: "end", ms: 70, end: "answered" });
    ev(w, { t: "tool", id: "sandbox-bash-1", name: "sandbox.bash", phase: "start" }); draw(w, "3");
    await tick(20); ev(w, { t: "tool", id: "sandbox-bash-1", name: "sandbox.bash", phase: "end", ms: 2102, ok: true });
    ev(w, { t: "tool", id: "sandbox-read-2", name: "sandbox.read", phase: "start" });
    ev(w, { t: "tool", id: "sandbox-read-2", name: "sandbox.read", phase: "end", ms: 170, ok: false });
    draw(w, "7");
    await tick(30); ev(w, { t: "turn", state: "idle", ms: 2400 });
  });
  const s = await ptySession(ws, { Terminal: FakeTerm, screen: agy.screen, hello: { events: true, pty: "new" }, readyMs: 2000 });
  assert.equal(s.eventsOn, true);
  const r = await s.prompt("RUN-IT please", { timeoutMs: 10_000 });
  assert.equal(r.source, "events");
  assert.equal(r.end, "idle");
  assert.ok(r.ttftMs >= 50 && r.ttftMs < 2000, `ttft from the model's first: ${r.ttftMs}`);
  assert.equal(r.turnMs, 2400, "the turn's own ms, from its idle");
  assert.deepEqual(r.tools.map((t) => [t.name, t.ms, t.isError]), [["sandbox.bash", 2102, false], ["sandbox.read", 170, true]]);
  assert.match(r.text, /ALL-DONE in the box/, "the answer's text is still the screen's");
  const slow = s.prompt("SLOW please", { timeoutMs: 10_000 });
  await tick(400);
  const ab = await s.abort();
  assert.deepEqual([ab.source, ab.end], ["events", "stopped"]);
  assert.ok(ab.ackMs !== null && ab.ackMs < 1000);
  const sr = await slow;
  assert.equal(sr.aborted, true);
  const sh = await s.shell("echo hi");
  assert.deepEqual([sh.source, sh.tool, sh.ms, sh.exitCode, sh.output], ["events", "shell", 18, 0, "hi"]);
  // Only what the command printed: the echoed line's own `echo present` / `echo none` are never read as its output.
  const f = await s.shell("test -e /nonexistent-autoqa && echo present || echo absent");
  assert.equal(f.output, "absent");
  const p = await s.shell("printf 'busy\\n' || echo none");
  assert.equal(p.output, "busy");
  const nl = await s.shell("printf 'abc'");
  assert.deepEqual([nl.exitCode, nl.output], [0, "abc"], "output with no trailing newline keeps its last line");
  // The wrapper puts the end sentinel on a line of its own: through the real shell, its line holds nothing else.
  const endLine = s.lines().findLast((l) => /qa[a-z0-9]+-end-\d+/.test(l)) ?? "";
  assert.match(endLine.replace(/^\s*⎿\s?/, "").trim(), /^qa[a-z0-9]+-end-0$/, `the end sentinel's line: ${JSON.stringify(endLine)}`);
  assert.doesNotMatch(p.output, /none/);
  s.close();
});

test("a ! line's output is the lines between its sentinels, never the echoed command", () => {
  const tok = "qaab12cd";
  const typed = `printf '%s-%s\\n' ${tok} begin; pgrep -f '[s]leep 45' || echo none; printf '%s-end-%s\\n' ${tok} $?`;
  // Claude Code: the line echoed whole, then the output under ⎿.
  assert.deepEqual(shellOutput(["> ! " + typed, `  ⎿  ${tok}-begin`, "     4242", `     ${tok}-end-0`, "? for shortcuts"], tok), { output: "4242", exitCode: 0 });
  // Wrapped at a narrow width (the command's middle, `echo none` included, on a line of its own), the begin line
  // folded away by the CLI, nothing printed: no output, not the echo's "none".
  const wrapped = ["● ! printf '%s-%s\\n' " + tok + " begin; pgrep -f '[s]leep", " 45' || echo none; printf '%s-end-%s\\n'", ` ${tok} $?`, `  ⎿  ${tok}-end-1`];
  assert.deepEqual(shellOutput(wrapped, tok), { output: "", exitCode: 1 });
  assert.deepEqual(shellOutput(["> ! " + typed], tok), { output: "", exitCode: undefined }, "no end line yet: nothing");
  // Output with no trailing newline (`cat` of a file without one), where the CLI folded the end sentinel's own newline
  // away: the text before the sentinel on the end line is the output's last line.
  assert.deepEqual(shellOutput([`${tok}-begin`, `abc${tok}-end-0`], tok), { output: "abc", exitCode: 0 });
  assert.deepEqual(shellOutput(["> ! " + typed, `  ⎿  ${tok}-begin`, "     line one", `     line two${tok}-end-0`], tok), { output: "line one\nline two", exitCode: 0 });
});

test("pi: a prompt's timings, tools and end come from its RPC events", async () => {
  const ws = new FakeWs((data, w) => {
    const cmd = JSON.parse(data);
    const ok = (extra = {}) => w.emit({ type: "response", id: cmd.id, command: cmd.type, success: true, ...extra });
    if (cmd.type === "get_state") return ok({ data: { sessionId: "s1", messageCount: 4, model: { id: "m1" } } });
    if (cmd.type === "bash") return setTimeout(() => { w.emit({ type: "bash_execution_update" }); ok({ data: { output: "hi\n", exitCode: 0 } }); }, 10);
    if (cmd.type === "abort" || cmd.type === "new_session") return ok();
    if (cmd.type !== "prompt") return;
    ok();
    (async () => {
      w.emit({ type: "agent_start" }); await tick(20);
      w.emit({ type: "message_update", assistantMessageEvent: { type: "start" } }); await tick(10);
      w.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pong" } }); await tick(10);
      w.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "ls" } }); await tick(10);
      w.emit({ type: "tool_execution_update", toolCallId: "t1" }); await tick(10);
      w.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "a\nb" }] } }); await tick(10);
      w.emit({ type: "agent_end" }); w.emit({ type: "agent_settled" });
    })();
  });
  const s = rpcSession(ws);
  const r = await s.prompt("hello");
  assert.equal(r.end, "agent_settled");
  assert.equal(r.text, "pong");
  assert.ok(r.ttftMs >= 20 && r.firstTextMs >= r.ttftMs && r.turnMs >= r.firstTextMs, JSON.stringify(r));
  assert.deepEqual(r.tools.map((t) => [t.name, t.updates, t.text, t.isError]), [["bash", 1, "a\nb", false]]);
  assert.ok(r.tools[0].ms >= 15);
  assert.deepEqual(await s.conversation(), { id: "s1", messages: 4, file: undefined, model: "m1" });
  const sh = await s.shell("echo hi");
  assert.deepEqual([sh.ok, sh.exitCode, sh.output, sh.updates], [true, 0, "hi\n", 1]);
  // The pane's front takes only what `agentrun pi` sends (PI_CLIENT_COMMANDS); the driver's own commands stay inside it.
  const front = new Set(["prompt", "steer", "follow_up", "abort", "bash", "abort_bash", "compact", "new_session", "set_session_name", "get_state", "get_messages", "get_session_stats", "get_available_models", "set_model", "get_available_thinking_levels", "set_thinking_level", "cycle_thinking_level", "extension_ui_response"]);
  await s.abort();
  await s.newConversation();
  const sent = [...new Set(ws.sent.map((d) => JSON.parse(d).type))];
  assert.deepEqual(sent.filter((t) => !front.has(t)), [], `sent: ${sent.join(", ")}`);
  assert.ok((await s.abort()).ackMs >= 0);
});

test("pi: a refused prompt ends the turn with the server's words", async () => {
  const s = rpcSession(new FakeWs((data, w) => { const c = JSON.parse(data); w.emit({ type: "response", id: c.id, success: false, error: "busy" }); }));
  const r = await s.prompt("x");
  assert.deepEqual([r.end, r.errors], ["refused", ["busy"]]);
});

test("codex: a turn's text, tool times (the server's) and approvals over the app-server", async () => {
  let approval;
  const ws = new FakeWs((data, w) => {
    const m = JSON.parse(data);
    if (m.id === "srv-1") { approval = m.result; return; }
    const res = (result) => w.emit({ jsonrpc: "2.0", id: m.id, result });
    if (m.method === "initialize") return res({ userAgent: "codex" });
    if (m.method === "thread/start") return res({ thread: { id: "th1" } });
    if (m.method === "thread/list") return res({ data: [{ id: "th1" }, { id: "th0" }] });
    if (m.method === "mcpServerStatus/list") return res({ data: [{ name: "agentrun" }, { name: "qamcp" }] });
    if (m.method === "turn/interrupt") { res({}); return w.emit({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { id: "tu2", status: "interrupted" } } }); }
    if (m.method !== "turn/start") return;
    res({ turn: { id: "tu1" } });
    (async () => {
      const n = (method, params) => w.emit({ jsonrpc: "2.0", method, params });
      n("turn/started", { turn: { id: "tu1" } }); await tick(15);
      n("item/agentMessage/delta", { delta: "do" }); await tick(5);
      n("item/started", { item: { id: "i1", type: "commandExecution" } });
      w.emit({ jsonrpc: "2.0", id: "srv-1", method: "item/commandExecution/requestApproval", params: {} }); await tick(5);
      n("item/commandExecution/outputDelta", { itemId: "i1", delta: "x" }); await tick(5);
      n("item/completed", { item: { id: "i1", type: "commandExecution", command: "ls", exitCode: 0, aggregatedOutput: "x\n", startedAtMs: 1000, completedAtMs: 1042 } });
      n("item/completed", { item: { id: "i2", type: "mcpToolCall", server: "agentrun", tool: "web_fetch", status: "completed", result: { content: [{ text: "Example Domain" }] }, startedAtMs: 0, completedAtMs: 900 } });
      n("item/agentMessage/delta", { delta: "ne" });
      n("turn/completed", { turn: { id: "tu1", status: "completed" } });
    })();
  });
  const s = appServerSession(ws);
  await s.request("initialize", {});
  const r = await s.prompt("go");
  assert.equal(r.end, "turn/completed");
  assert.equal(r.text, "done");
  assert.deepEqual(r.tools.map((t) => [t.name, t.ms, t.isError, t.updates]), [["bash", 42, false, 1], ["agentrun.web_fetch", 900, false, 0]]);
  assert.deepEqual(approval, { decision: "accept" });
  assert.equal(s.threadStartMs >= 0, true);
  assert.deepEqual(await s.conversations(), ["th1", "th0"]);
  assert.deepEqual(await s.mcpServers(), ["agentrun", "qamcp"]);
  assert.equal((await s.conversation()).id, "th1");
});

const Terminal = await loadXterm();
const marks = KINDS.claude.screen;

test("pty: a recorded transcript of the terminal host replays to the screen the markers read", { skip: !Terminal && "no @xterm/headless (AUTOQA_XTERM)" }, async () => {
  const t = JSON.parse(readFileSync(join(here, "fixtures", "claude-fake-tui.transcript.json"), "utf8"));
  const ws = new FakeWs((data, w) => {
    if (typeof data !== "string" || JSON.parse(data).t !== "hello") return;
    (async () => { for (const f of t.frames) { w.emit(f.control ? JSON.stringify(f.control) : bytes(Buffer.from(f.b64, "base64"))); await tick(1); } })();
  });
  const s = await ptySession(ws, { Terminal, screen: marks, hello: t.hello, cols: t.cols, rows: t.rows });
  assert.equal(JSON.parse(ws.sent[0]).t, "hello");
  assert.deepEqual([s.ready.v, s.ready.pty], [1, "t1"]);
  await s.waitFor((x) => x.includes("qaxh2jqn-0"), 5000);
  const lines = s.lines();
  assert.deepEqual(toolLines(lines, marks).map((x) => [x.name, x.done]), [["Bash", true]]);
  assert.deepEqual(answerText(lines, marks).split("\n"), ["pong-777", "ok"]);
  assert.equal(lines.filter((l) => marks.interrupted.test(l)).length, 1);
  assert.ok(marks.ready.test(s.viewport()), "back at the prompt");
  assert.ok(!marks.busy.test(s.viewport()), "not busy at the end");
});

test("pty: prompt, tool, abort, shell and ping against the fake CLI", { skip: !Terminal && "no @xterm/headless (AUTOQA_XTERM)", timeout: 60_000 }, async () => {
  let cli;
  const ws = new FakeWs((data, w) => {
    if (typeof data !== "string") return cli?.stdin.write(Buffer.from(data));
    const m = JSON.parse(data);
    if (m.t === "hello") {
      w.emit(JSON.stringify({ t: "ready", v: 1, pty: "p1", cols: m.cols, rows: m.rows, viewers: 1 }));
      cli = spawn(process.execPath, [join(here, "fixtures", "fake-tui.mjs")], { stdio: ["pipe", "pipe", "inherit"] });
      cli.stdout.on("data", (b) => w.emit(bytes(b)));
      cli.on("exit", (code, signal) => w.emit(JSON.stringify({ t: "exit", code, signal })));
    }
    if (m.t === "ping") w.emit(JSON.stringify({ t: "pong", n: m.n }));
  });
  const s = await ptySession(ws, { Terminal, screen: marks, hello: { pty: "new" } });
  try {
    assert.ok(await s.waitFor((x) => marks.ready.test(x), 5000), "drawn");
    assert.ok((await s.ping()) >= 0);
    assert.ok((await s.echo()) !== null, "a key echoes");
    const a = await s.prompt("Reply with exactly: pong-9", { expect: "pong-9", timeoutMs: 15_000 });
    assert.equal(a.end, "idle");
    assert.ok(a.ttftMs !== null && a.firstTextMs >= 500 && a.turnMs >= a.firstTextMs, JSON.stringify(a));
    assert.equal(a.text, "pong-9");
    const b = await s.prompt("run: ls /workspace", { timeoutMs: 15_000 });
    assert.deepEqual(b.tools.map((x) => [x.name, x.ms !== null]), [["Bash", true]]);
    assert.match(b.text, /ok$/);
    const turn = s.prompt("sleep 30", { timeoutMs: 15_000 });
    await s.waitFor((x) => marks.busy.test(x), 5000);
    const ab = await s.abort();
    assert.ok(ab.ackMs !== null && ab.ackMs < 2000, JSON.stringify(ab));
    const t = await turn;
    assert.ok(t.aborted && t.turnMs < 10_000, JSON.stringify(t));
    const sh = await s.shell("echo hi");
    assert.deepEqual([sh.exitCode, sh.output], [0, "hi"]);
    const f = await s.shell("test -e /nonexistent-autoqa && echo present || echo absent");
    assert.deepEqual([f.exitCode, f.output], [0, "absent"], "the echoed `echo present` is not the output");
    const nl = await s.shell("printf 'one\\ntwo-edited'");
    assert.deepEqual([nl.exitCode, nl.output], [0, "one\ntwo-edited"], "the last line of output with no trailing newline is kept");
    const code = await s.shell("printf 'x'; false");
    assert.deepEqual([code.exitCode, code.output], [1, "x"], "$? is still the command's");
  } finally { cli?.kill(); s.close(); }
});

// The join check asks A for its earlier token and waits for the answer. The question itself ends "or NONE.", so a wait
// that reads the whole screen sees NONE (and stops) as soon as the question is typed, before any answer is drawn: the
// check then read a screen with no answer and called the context lost. Only what comes after the question is the answer.
test("the join check's answer is read after its question: the question alone is no answer, then the token is kept and NONE is lost", () => {
  const mark = "tui-agy-oo8e";
  const before = `> Reply with exactly: ${mark}\n  ${mark}\n\n> Use the bash tool to run exactly: sleep 40; echo late\n  Interrupted\n`;
  const asked = `${before}> ${RECALL_QUESTION}\n\n  Thinking...\n`;
  assert.equal(recallAnswer(asked, mark), undefined, "the question typed, no answer drawn yet");
  assert.equal(recallAnswer(`${asked}  ${mark}\n`, mark), "kept", "A answers its earlier token");
  assert.equal(recallAnswer(`${asked}  NONE\n`, mark), "lost", "A answers NONE");
  assert.equal(recallAnswer(before, mark), undefined, "no question on the screen: nothing to read, though the token is there twice");
  const again = `${before}> ${RECALL_QUESTION}\n  ${mark}\n> ${RECALL_QUESTION}\n`;
  assert.equal(recallAnswer(again, mark), undefined, "asked a second time: only the last question's answer counts");
});
