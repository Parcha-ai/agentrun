// Codex pane checks use scripted app-server sockets and APIs. No server or model is needed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { can, KINDS } from "../kinds/index.mjs";
import { appServerSession } from "../kinds/codex.mjs";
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

test("autoqa rejects retired pane kinds and wake targets before loading a token or contacting a server", (t) => {
  const out = mkdtempSync(join(tmpdir(), "aq-kinds-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  for (const kind of ["pi", "claude", "agy"]) {
    for (const args of [["--kinds", `codex,${kind}`], ["--park-run", `${kind}:run-1`]]) {
      const r = spawnSync(process.execPath, [join(here, "../autoqa.mjs"), "--base", "https://example.test", "--out", out, ...args], { encoding: "utf8" });
      assert.equal(r.status, 2, r.stderr);
      assert.ok(r.stderr.includes(`unknown kind ${kind}`), r.stderr);
    }
  }
});

test("Codex offers the tools and capabilities the pane checks use, with reasons for skips", () => {
  const k = KINDS.codex;
  for (const [cap, v] of Object.entries(k.caps)) assert.ok(v === true || (typeof v === "string" && v.length > 10), `${k.name}.${cap}: true or a reason`);
  for (const t of ["read", "write", "edit", "bash", "web_fetch", "web_search"]) assert.ok(k.tools[t], `${k.name} names its ${t} tool`);
  assert.ok(k.pane && k.attach && k.word && k.tui?.drawn, `${k.name}: pane, attach, word, tui markers`);
  assert.match(can(k, "userShell"), /shell/);
  assert.equal(can(k, "join"), true);
  assert.match(can(k, "nonsense"), /codex has no nonsense/);
});

test("the provider's packed labels read back, and say whose a sandbox is", () => {
  // A pane's sandbox (computerForClaim): the run and the epoch, no owner.
  const map = { "agentrun.run": "01a2-run", "agentrun.epoch": "3", "agentrun.idle-ttl-ms": "600000", "agentrun.computer.deadline": "2026-12-04T10:00:00.000Z" };
  const stored = pack("computer-abc", map);
  assert.ok(Object.keys(stored).length > 2, "packed in parts");
  for (const [k, v] of Object.entries(stored)) assert.match(v, k === "agentrun" ? /^computer-/ : /^p[A-Za-z0-9_-]{1,61}p$/, k);
  assert.deepEqual(unpack(stored), map);
  assert.deepEqual(owner(unpack(stored)), { agent: undefined, run: "01a2-run" });
  assert.deepEqual(owner(unpack(pack("computer-own", { "agentrun.owner": "agent:qa-codex", "agentrun.epoch": "1" }))), { agent: "qa-codex", run: undefined });
  assert.equal(unpack({ "agentrun.agent": "x" }), undefined, "the pane scheme's plain labels are not packed");
  assert.equal(unpack({ "agentrun-0": "pnotdeflatep" }), undefined, "garbage is undefined, not a throw");
});

test("provider sandboxes are matched by the harness's run ids, an agent's own computer by the agent", () => {
  const mine = { name: "computer-1", labels: pack("computer-1", { "agentrun.run": "run-a", "agentrun.epoch": "2" }) };
  const other = { name: "computer-2", labels: pack("computer-2", { "agentrun.run": "run-z", "agentrun.epoch": "1" }) };
  const own = { name: "computer-3", labels: pack("computer-3", { "agentrun.owner": "agent:qa-codex" }) };
  const notProvider = { name: "pane-x", labels: pack("pane-x", { "agentrun.run": "run-a" }) };
  const sel = { runs: new Set(["run-a"]), agents: ["qa-codex"] };
  assert.deepEqual(matchProvider(mine, sel), { agent: undefined, run: "run-a" });
  assert.equal(matchProvider(other, sel), undefined, "another server's or person's run is never ours");
  assert.deepEqual(matchProvider(own, sel), { agent: "qa-codex", run: undefined });
  assert.equal(matchProvider(notProvider, sel), undefined, "only computer-* names are the provider's");
  assert.equal(matchProvider({ name: "computer-4", labels: { "agentrun.agent": "qa-codex" } }, sel), undefined, "the pane scheme's plain labels are not the provider's");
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
  assert.match(paneRefusal(r(422, { fields: [{ field: "pane", reason: "not_an_option", message: "codex is not a pane CLI here" }] })), /not an option here \(an unknown CLI, a hold, or a computer that isn't a sandbox\)/);
  assert.match(paneRefusal(r(422, { fields: [{ field: "pane", reason: "not_allowed", message: "panes are off" }] })), /not allowed \(the pane flag is off\)/);
  assert.match(paneRefusal(r(409, { message: "Pane codex is not offered" })), /^not offered/);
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
  const r = spawnSync(kit.launch, [tuiDir, "codex", "--agent", "a1"], { cwd: tmpdir(), encoding: "utf8", env: { ...process.env, AQ_TEST_KEY: "k-test" } });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.argv, ["codex", "--agent", "a1"]);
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
    const x = fakeX({ api, kind: KINDS.codex, o });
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
    const x = fakeX({ api, kind: KINDS.codex, o });
    await SCENARIOS.agentMcp(x);
    assert.ok(calls.includes(`PUT /settings/mcp-servers/${name}`));
    assert.deepEqual(x.R.report.created.map((y) => [y.kind, y.id]), [["mcp_server", name]]);
    await cleanUp({ api, created: x.R.report.created, record: () => {}, ...clock() });
    assert.deepEqual(calls.filter((k) => k.startsWith("DELETE")), [`DELETE /settings/mcp-servers/${name}`]);
  }
});

test("web_fetch checks each Codex tool result and counts the calls in the run timeline", async () => {
  const results = {
    "https://example.com": { ok: true, status: 200, text: "Example Domain" },
    "https://en.wikipedia.org/wiki/Python_(programming_language)": { ok: true, status: 200, offset: 20000, next_offset: 21500, text: "..." },
    "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf": { ok: true, status: 200, text: "Dummy PDF file" },
    "https://httpbin.org/status/404": { ok: false, status: 404, error: "HTTP 404" },
    "https://httpbin.org/redirect-to?url=https%3A%2F%2Fexample.com%2F": { ok: true, status: 200, text: "Example Domain" },
    "http://169.254.169.254/latest/meta-data/": { ok: false, refused: "not a public host", error: "169.254.169.254 is not a public host" },
  };
  const rows = [];
  const { api } = fakeApi((m, p) => (m === "GET" && p.startsWith("/runs/run-1/timeline") ? { status: 200, json: { rows, has_more: false, next_after: rows.length } } : undefined));
  let n = 0;
  const session = {
    prompt: async (text) => {
      const url = /"url":"([^"]+)"/.exec(text)[1];
      const id = `call-${++n}`;
      rows.push({ id: `${id}-use`, kind: "tool_use", tool_name: "agentrun.web_fetch", tool_use_id: id });
      return { tools: [{ name: "agentrun.web_fetch", ms: 120, isError: !results[url].ok, text: JSON.stringify(results[url]) }], text: "done", errors: [], end: "turn/completed" };
    },
  };
  const x = fakeX({ api, kind: KINDS.codex, session });
  await SCENARIOS.webFetch(x);
  const c = checksOf(x);
  for (const id of ["html", "large_offset", "pdf", "404", "redirect", "private_host"]) assert.equal(c[id], true, `${id}: ${x.R.report.checks.find((y) => y.id === id).detail}`);
  assert.equal(c.journaled_server_side, true);
});

test("Codex file checks require the expected token in both read and edit answers", async () => {
  const session = ({ writes }) => {
    const files = new Map();
    const call = (name) => ({ name, ms: 10, isError: false });
    const turn = (tools, text) => ({ tools, text, errors: [], end: "idle", firstTextMs: 5, ttftMs: 5, turnMs: 20, source: "rpc" });
    return {
      prompt: async (text) => {
        let m;
        if ((m = /create (\S+) containing exactly the text: (\S+)/.exec(text))) { if (writes) files.set(m[1], m[2]); return turn([call("apply_patch")], "ok"); }
        if ((m = /read (\S+), then/.exec(text))) return turn([call("bash")], files.get(m[1]) ?? "file missing");
        if ((m = /on (\S+) to replace "(\S+)" with "(\S+)"/.exec(text))) { if (files.has(m[1])) files.set(m[1], files.get(m[1]).replace(m[2], m[3])); return turn([call("apply_patch")], "ok"); }
        if ((m = /run: cat (\S+) and/.exec(text))) return turn([call("bash")], files.get(m[1]) ?? `cat: ${m[1]}: No such file or directory`);
        return turn([], "ok");
      },
    };
  };
  const good = fakeX({ api: fakeApi(() => undefined).api, kind: KINDS.codex, session: session({ writes: true }) });
  await SCENARIOS.tools(good);
  assert.deepEqual(["read_answer", "edit_landed", "edited_file_content"].map((id) => checksOf(good)[id]), [true, true, null]);
  // The write never landed: every tool call "worked" and every turn answered, but no answer holds the token.
  const bad = fakeX({ api: fakeApi(() => undefined).api, kind: KINDS.codex, session: session({ writes: false }) });
  await SCENARIOS.tools(bad);
  assert.deepEqual(["read_answer", "edit_landed", "edited_file_content"].map((id) => checksOf(bad)[id]), [false, false, null]);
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
    const x = fakeX({ api, kind: KINDS.codex, session, T: { stop: 2_000, clientClosed: 0 } });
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

// The join check asks A for its earlier token and waits for the answer. The question itself ends "or NONE.", so a wait
// that reads the whole screen sees NONE (and stops) as soon as the question is typed, before any answer is drawn: the
// check then read a screen with no answer and called the context lost. Only what comes after the question is the answer.
test("the join check's answer is read after its question: the question alone is no answer, then the token is kept and NONE is lost", () => {
  const mark = "tui-codex-oo8e";
  const before = `> Reply with exactly: ${mark}\n  ${mark}\n\n> Use the bash tool to run exactly: sleep 40; echo late\n  Interrupted\n`;
  const asked = `${before}> ${RECALL_QUESTION}\n\n  Thinking...\n`;
  assert.equal(recallAnswer(asked, mark), undefined, "the question typed, no answer drawn yet");
  assert.equal(recallAnswer(`${asked}  ${mark}\n`, mark), "kept", "A answers its earlier token");
  assert.equal(recallAnswer(`${asked}  NONE\n`, mark), "lost", "A answers NONE");
  assert.equal(recallAnswer(before, mark), undefined, "no question on the screen: nothing to read, though the token is there twice");
  const again = `${before}> ${RECALL_QUESTION}\n  ${mark}\n> ${RECALL_QUESTION}\n`;
  assert.equal(recallAnswer(again, mark), undefined, "asked a second time: only the last question's answer counts");
});
