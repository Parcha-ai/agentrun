// Between a command and the vendor's TUI it runs (run-tui.mjs): this process starts the TUI, and ends it at once when the
// command dies, however it dies. Without the command there is no run behind the TUI. Muse Code then only says so. Grok
// Build would start an agent of its own on this machine: in a new process (`grok agent leader`) once it has been attached,
// or inside itself when it has not.
//
// - The new process: the TUI is run from a link of its own to the pinned program, removed as soon as the TUI has started.
//   A process starts itself again by its own path, which names nothing then.
// - Inside itself: when its connection to the command's socket fails, or ends before the command has answered on it. This
//   process holds Grok's listener open too (LISTENER), so a TUI that connects once its command is gone waits for an answer,
//   and is killed waiting. One whose connection ended unanswered is killed before it is an agent: that takes it about a
//   third of a second (1.0.116).
//
// Run as `node tui-guard.mjs JSON`, on the person's terminal: `{ program, link, args, dirs }`, `dirs` the launch's
// folders, removed here when the command could not. LIFELINE is a socket to the command: `{"pid"}` once the TUI has started and
// `{"code","signal"}` once it has exited go out on it, a line each, and its end is the command's.
import { spawn } from "node:child_process";
import { linkSync, realpathSync, rmSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { pathToFileURL } from "node:url";
import { childSignals, keptTerminal } from "./codex.mjs";

/** The command's socket to this process, and the listener Grok connects to. */
export const LIFELINE = 3;
export const LISTENER = 4;
/** How long the TUI has to end after a signal passed on to it: less than the command gives this process (codex.mjs). */
const KILL_MS = 3_000;

function guard({ program, link, args, dirs }) {
  const say = (line) => {
    try {
      writeSync(LIFELINE, `${JSON.stringify(line)}\n`);
    } catch {
      // The command is gone, or going: its end is read below.
    }
  };
  const terminal = keptTerminal(process.stdout);
  let alone = false;
  let tui;
  const lifeline = new Socket({ fd: LIFELINE, readable: true, writable: true });
  lifeline.on("error", () => {}).on("close", () => {
    alone = true;
    tui?.kill("SIGKILL");
  }).resume();
  try {
    linkSync(program, link);
    // Returns once the program runs (or has failed to start), so its link is never needed again.
    tui = spawn(link, args, { stdio: "inherit" });
  } catch (error) {
    say({ code: 1, error: error.code ?? "failed" });
    process.exitCode = 1;
    return void lifeline.destroy();
  } finally {
    rmSync(link, { force: true });
  }
  say({ pid: tui.pid });
  childSignals(tui, KILL_MS);
  tui.once("error", (error) => {
    if (tui.pid !== undefined) return;
    say({ code: 1, error: error.code ?? "failed" });
    process.exit(1);
  });
  tui.once("exit", (code, signal) => {
    if (alone) {
      terminal?.restore();
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    say({ code, signal });
    process.exit(code ?? 1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) guard(JSON.parse(process.argv[2]));
