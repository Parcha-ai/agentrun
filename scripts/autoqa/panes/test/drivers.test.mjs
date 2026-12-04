// The drivers' unit tests, no server and no model: pi's RPC and Codex's app-server against scripted sockets, the pty
// driver against a recorded transcript of the pane's terminal host (PTY_WIRE 1) and against the fake CLI over pipes, the
// provider's packed Archil labels and the run-based match, cleanup's order (cancel first) and the server-cleanup check
// against a scripted API and clock, the pane refusals, every kind's capability table, Claude Code's and agy's live screens
// read by their markers (fixtures/*.screens.json), and a pty turn read from the session's events. The pty tests need @xterm/headless (AUTOQA_XTERM,
// a path or a specifier) and skip without it.   node --test test/
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { can, KINDS } from "../kinds/index.mjs";
import { appServerSession } from "../kinds/codex.mjs";
import { rpcSession } from "../kinds/pi.mjs";
import { agy } from "../kinds/agy.mjs";
import { claude } from "../kinds/claude.mjs";
import { answerText, loadXterm, ptySession, readScreen, toolLines, turnOf } from "../kinds/pty.mjs";
import { cleanUp, sandboxCheck } from "../lib/cleanup.mjs";
import { matchProvider, owner, pack, unpack } from "../lib/labels.mjs";
import { paneRefusal } from "../lib/scenarios.mjs";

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
      const tok = /echo (\S+)-\$\?/.exec(line)?.[1];
      w.emit(bytes(`\x1bc${[...screenOf(fx, "9"), `  ⎿  ${tok}-0`].join("\r\n")}`));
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
  assert.deepEqual([sh.source, sh.tool, sh.ms, sh.exitCode], ["events", "shell", 18, 0]);
  s.close();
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
    assert.equal(sh.exitCode, 0);
  } finally { cli?.kill(); s.close(); }
});
