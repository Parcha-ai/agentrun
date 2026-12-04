#!/usr/bin/env node
// A stand-in terminal-UI CLI shaped as Claude Code's screen, for the pty driver's tests: a prompt line, "? for shortcuts",
// "esc to interrupt" while a turn runs, ⏺ for an answer or a tool call, ⎿ for a result, "Interrupted" after an Esc, and
// `!` for a shell line. "Reply with exactly: X" answers X; "run: CMD" shows a Bash call and its result; "sleep N" is a
// turn of N seconds an Esc stops.
import { spawnSync } from "node:child_process";
const out = (s) => process.stdout.write(s);
let line = "";
let busy = null;
let shell = false;
const footer = () => out("\r\n\x1b[2K? for shortcuts\x1b[1A\r\x1b[2K│ > " + (shell ? "! " : "") + line);
const say = (s) => out(`\r\x1b[2K${s}\r\n`);
out("Claude Code (fake)\r\n");
footer();
process.stdin.setRawMode?.(true);
process.stdin.on("data", (d) => {
  for (const ch of d.toString("utf8")) {
    if (ch === "\x1b") {
      if (busy) { clearTimeout(busy.timer); clearInterval(busy.spin); busy = null; say("  ⎿  Interrupted · What should Claude do instead?"); footer(); }
      continue;
    }
    if (ch === "\x7f") { line = line.slice(0, -1); footer(); continue; }
    if (ch === "!" && line === "" && !shell) { shell = true; footer(); continue; }
    if (ch !== "\r") { line += ch; out(ch); continue; }
    const text = line; line = "";
    const wasShell = shell; shell = false;
    say(`> ${wasShell ? "! " : ""}${text}`);
    // A `!` line runs in a real shell here, its output under the echoed line as Claude Code draws it.
    if (wasShell) { const r = spawnSync("/bin/sh", ["-c", text], { encoding: "utf8", timeout: 10_000 }); String(r.stdout).split("\n").filter(Boolean).forEach((l, i) => say(`${i ? "     " : "  ⎿  "}${l}`)); footer(); continue; }
    const ms = /sleep (\d+)/.exec(text) ? Number(/sleep (\d+)/.exec(text)[1]) * 1000 : 600;
    let n = 0;
    const spin = setInterval(() => out(`\r\x1b[2K✻ Working… (${++n}s · esc to interrupt)`), 200);
    const timer = setTimeout(() => {
      clearInterval(spin); busy = null; out("\r\x1b[2K");
      const run = /run: (.+)$/.exec(text);
      if (run) { say(`⏺ Bash(${run[1]})`); say("  ⎿  done-output"); }
      const reply = /Reply with exactly: (\S+)/.exec(text);
      say(`⏺ ${reply ? reply[1] : "ok"}`);
      footer();
    }, ms);
    busy = { timer, spin };
  }
});
process.on("SIGTERM", () => process.exit(0));
process.on("SIGHUP", () => process.exit(0));
