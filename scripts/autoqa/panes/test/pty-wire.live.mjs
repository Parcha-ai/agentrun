// The pty driver against a real terminal host (the server's runner/pty-host.js, built), with fixtures/fake-tui.mjs as
// the CLI: the wire end to end on loopback, no server and no model. Saves each session's frames as a transcript under
// fixtures/ for the unit tests. Run: AUTOQA_PTY_HOST=<serve>/dist/runner/pty-host.js AUTOQA_XTERM=<@xterm/headless> node test/pty-wire.live.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claude } from "../kinds/claude.mjs";
import { loadXterm, ptySession } from "../kinds/pty.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { startPtyHost } = await import(process.env.AUTOQA_PTY_HOST);
const h = await startPtyHost({ program: () => ({ file: process.execPath, args: [join(here, "fixtures", "fake-tui.mjs")], cwd: here, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TERM: "xterm-256color" } }) });
const Terminal = await loadXterm();
const open = async (hello) => {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}`, { headers: { authorization: `Bearer ${h.token}` } });
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
  return ptySession(ws, { Terminal, screen: claude.screen, hello });
};
const results = {};
let failed = 0;
const ok = (name, pass, detail) => { results[name] = { pass, detail }; if (!pass) failed++; console.log(`${pass ? "ok" : "not ok"} - ${name} # ${JSON.stringify(detail)}`); };
try {
  const a = await open({ pty: "new" });
  ok("ready", a.ready?.t === "ready" && typeof a.ready.pty === "string", a.ready);
  const drawn = await a.waitFor((x) => /for shortcuts/.test(x), 10_000);
  ok("first_frame", a.firstFrameMs !== undefined && !!drawn, { firstFrameMs: a.firstFrameMs });
  ok("ping", (await a.ping()) !== null, {});
  ok("echo", (await a.echo()) !== null, {});
  const p = await a.prompt("Reply with exactly: pong-777", { expect: "pong-777", timeoutMs: 20_000 });
  ok("prompt_answer", p.firstTextMs !== null && p.firstTextMs >= 500 && p.turnMs >= p.firstTextMs && p.end === "idle" && /pong-777/.test(p.text), { ttft: p.ttftMs, first: p.firstTextMs, turn: p.turnMs, end: p.end, text: p.text });
  const t = await a.prompt("run: ls /workspace", { timeoutMs: 20_000 });
  ok("prompt_tool", t.tools.length === 1 && t.tools[0].name === "Bash" && t.tools[0].ms !== null, t.tools);
  const longTurn = a.prompt("sleep 30", { timeoutMs: 40_000 });
  await new Promise((r) => setTimeout(r, 1500));
  const ab = await a.abort();
  const lt = await longTurn;
  ok("abort", ab.ackMs !== null && lt.aborted === true && lt.turnMs < 10_000, { ab, aborted: lt.aborted, turn: lt.turnMs });
  const sh = await a.shell("echo hi");
  ok("shell", sh.exitCode === 0, { ms: sh.ms, exit: sh.exitCode });
  const b = await open({ pty: "last" });
  ok("join_same_terminal", b.ready?.pty === a.ready?.pty && b.ready?.viewers >= 2, { a: a.ready?.pty, b: b.ready });
  ok("join_snapshot_has_history", /pong-777/.test(b.text()), { lines: b.lines().length });
  b.close();
  a.close();
  const c = await open({ pty: "last" });
  ok("reattach_last", c.ready?.pty === a.ready?.pty && /pong-777/.test(c.text()), { firstFrameMs: c.firstFrameMs });
  writeFileSync(join(here, "fixtures", "claude-fake-tui.transcript.json"), JSON.stringify({ note: "frames from fake-tui.mjs through runner/pty-host.js (PTY_WIRE 1), viewer a", hello: { pty: "new" }, cols: 120, rows: 40, frames: a.raw }, null, 1));
  c.close();
} finally {
  await h.stop();
}
console.log(failed ? `# ${failed} failed` : "# all passed");
process.exit(failed ? 1 : 0);
