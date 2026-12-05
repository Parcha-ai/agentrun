// The pty driver against a real terminal host (the server's runner/pty-host.js, built), with fixtures/fake-tui.mjs as
// the CLI: the wire end to end on loopback, no server and no model. Saves each session's frames as a transcript under
// fixtures/ for the unit tests when AUTOQA_WRITE_FIXTURE is set. With the host's session events (pty-events.js beside pty-host.js, hello `events: true`), the
// model requests and tool calls the fake CLI stands for are played into them as it draws, so the driver's reading of
// the events is checked end to end too; a host without them is run on the screen alone.
// Run: AUTOQA_PTY_HOST=<serve>/dist/runner/pty-host.js AUTOQA_XTERM=<@xterm/headless> node test/pty-wire.live.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claude } from "../kinds/claude.mjs";
import { loadXterm, ptySession } from "../kinds/pty.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { startPtyHost } = await import(process.env.AUTOQA_PTY_HOST);
const { PtyEvents } = await import(join(dirname(process.env.AUTOQA_PTY_HOST), "pty-events.js")).catch(() => ({}));
const events = PtyEvents ? new PtyEvents() : undefined;
const h = await startPtyHost({ events, program: () => ({ file: process.execPath, args: [join(here, "fixtures", "fake-tui.mjs")], cwd: here, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color" } }) });
const Terminal = await loadXterm();
const later = (ms, fn) => setTimeout(fn, ms);
let stopTurn;
/** What the fake CLI stands for, played into the session's events as it draws (it answers 600 ms after a line). */
const play = (line) => {
  if (!events) return;
  if (line.startsWith("!")) { const end = events.toolStart(`bridge-Bash-${Date.now()}`, "Bash"); later(20, () => end(true)); return; }
  const id = events.modelStart();
  if (/sleep \d+/.test(line)) { stopTurn = () => events.modelEnd(id, "stopped"); return; }
  later(300, () => events.modelFirst(id));
  if (/run: /.test(line)) {
    later(350, () => { events.modelEnd(id, "answered"); const end = events.toolStart(`sandbox-bash-${Date.now()}`, "sandbox.bash"); later(200, () => { end(true); const id2 = events.modelStart(); later(50, () => events.modelEnd(id2, "answered")); }); });
  } else later(600, () => events.modelEnd(id, "answered"));
};
const open = async (hello) => {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: `Bearer ${h.token}` } });
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  const s = await ptySession(ws, { Terminal, screen: claude.screen, hello: { events: true, ...hello } });
  // Each line sent (Enter) is played into the events; an Esc stops the turn's request.
  const type = s.type;
  let line = "";
  s.type = (text) => { type(text); if (text === "\r") { play(line); line = ""; } else if (text === "\x1b") { stopTurn?.(); stopTurn = undefined; } else line += text; };
  return s;
};
const results = {};
let failed = 0;
const ok = (name, pass, detail) => { results[name] = { pass, detail }; if (!pass) failed++; console.log(`${pass ? "ok" : "not ok"} - ${name} # ${JSON.stringify(detail)}`); };
try {
  const a = await open({ pty: "new" });
  ok("ready", a.ready?.t === "ready" && typeof a.ready.pty === "string", a.ready);
  if (events) ok("events_on", a.eventsOn && a.events[0]?.t === "turn" && a.events[0]?.state === "idle", a.events[0]);
  const drawn = await a.waitFor((x) => /for shortcuts/.test(x), 10_000);
  ok("first_frame", a.firstFrameMs !== undefined && !!drawn, { firstFrameMs: a.firstFrameMs });
  ok("ping", (await a.ping()) !== null, {});
  ok("echo", (await a.echo()) !== null, {});
  const p = await a.prompt("Reply with exactly: pong-777", { expect: "pong-777", timeoutMs: 20_000 });
  // With events the turn is the runner's own (busy to the last end), so it is held to the first token, not the screen.
  ok("prompt_answer", p.firstTextMs !== null && p.firstTextMs >= 500 && (events ? p.turnMs >= p.ttftMs : p.turnMs >= p.firstTextMs) && p.end === "idle" && /pong-777/.test(p.text), { ttft: p.ttftMs, first: p.firstTextMs, turn: p.turnMs, end: p.end, text: p.text });
  const t = await a.prompt("run: ls /workspace", { timeoutMs: 20_000 });
  ok("prompt_tool", t.tools.length === 1 && t.tools[0].name === (events ? "sandbox.bash" : "Bash") && t.tools[0].ms !== null, { source: t.source, tools: t.tools, turn: t.turnMs });
  if (events) ok("events_turn", p.source === "events" && p.ttftMs >= 250 && p.end === "idle" && t.source === "events" && t.tools[0].ms >= 150, { p: [p.source, p.ttftMs, p.turnMs], t: [t.source, t.tools[0]?.ms, t.turnMs] });
  const longTurn = a.prompt("sleep 30", { timeoutMs: 40_000 });
  await new Promise((r) => setTimeout(r, 1500));
  const ab = await a.abort();
  const lt = await longTurn;
  ok("abort", ab.ackMs !== null && lt.aborted === true && lt.turnMs < 10_000 && (!events || ab.end === "stopped"), { ab, aborted: lt.aborted, turn: lt.turnMs, source: lt.source });
  const sh = await a.shell("echo hi");
  ok("shell", sh.exitCode === 0 && (!events || (sh.source === "events" && sh.tool === "Bash")), { ms: sh.ms, exit: sh.exitCode, source: sh.source, tool: sh.tool });
  const b = await open({ pty: "last" });
  ok("join_same_terminal", b.ready?.pty === a.ready?.pty && b.ready?.viewers >= 2, { a: a.ready?.pty, b: b.ready });
  ok("join_snapshot_has_history", /pong-777/.test(b.text()), { lines: b.lines().length });
  b.close();
  a.close();
  const c = await open({ pty: "last" });
  ok("reattach_last", c.ready?.pty === a.ready?.pty && /pong-777/.test(c.text()), { firstFrameMs: c.firstFrameMs });
  if (process.env.AUTOQA_WRITE_FIXTURE) writeFileSync(join(here, "fixtures", "claude-fake-tui.transcript.json"), JSON.stringify({ note: "frames from fake-tui.mjs through runner/pty-host.js (PTY_WIRE 1), viewer a", hello: { pty: "new" }, cols: 120, rows: 40, frames: a.raw }, null, 1));
  c.close();
} finally {
  events?.close();
  await h.stop();
}
console.log(failed ? `# ${failed} failed` : "# all passed");
process.exit(failed ? 1 : 0);
