// EXPERIMENTAL (a PTY pane, pty-pane.ts): the shell a pane's CLI runs its commands through on the runner, so each one
// runs in the agent's sandbox: Claude Code's Bash (its CLAUDE_CODE_SHELL_PREFIX) and agy's `!` lines (its SHELL). Claude Code calls the prefix with its
// whole assembled invocation as one argument; this sends it to the pane's tool bridge (pane-bridge.ts `/exec`), writes the
// command's output to stdout as it comes (Claude reads it there, a background command's too), and exits with the
// command's exit code. A TERM, INT or HUP (Claude's Esc, a timeout's kill, the session's end) ends the request, and the
// bridge kills the sandbox's process: nothing runs on after it.
//
// It loads nothing but Node's own modules, since it starts once for every command.
import { readFileSync } from "node:fs";

const BRIDGE_ENV = "AGENTRUN_PANE_BRIDGE";
const BRIDGE_TOKEN_ENV = "AGENTRUN_PANE_BRIDGE_TOKEN_FILE";
/** The CLI's own working directory on the runner, the workspace's stand-in there: a command run in it, or a folder under
 *  it, runs in the same folder under /workspace. */
export const RUNNER_CWD_ENV = "AGENTRUN_PANE_RUNNER_CWD";
/** The name a command is journaled under, as its CLI names the tool that ran it (absent: "Bash", Claude Code's). */
export const CALL_ENV = "AGENTRUN_PANE_CALL";
const BOX_CWD = "/workspace";

/** The sandbox's folder for `here`, the runner's folder a command was started in: the same under /workspace when it is
 *  under the CLI's own (`root`), else /workspace. */
export function boxCwdOf(here: string, root: string | undefined): string {
  if (!root || here === root) return BOX_CWD;
  return here.startsWith(`${root}/`) ? `${BOX_CWD}${here.slice(root.length)}` : BOX_CWD;
}

/** The command a CLI handed this program: Claude Code's prefix call, its one argument; a shell's call (a CLI that runs
 *  `$SHELL`), the word after `-c`, its options before it (`-l -c <command>`) left out; else its words joined. */
export function commandOf(args: readonly string[]): string {
  if (args.length === 1) return args[0]!;
  const at = args.indexOf("-c");
  if (at >= 0 && at + 1 < args.length && args.slice(0, at).every((arg) => arg.startsWith("-"))) return args[at + 1]!;
  return args.join(" ");
}

/** Runs `command` through the bridge named in `env`, its output to `write`; answers its exit code (126 when the bridge
 *  could not run it, 130 when `signal` stopped it). */
export async function runInBox(command: string, env: NodeJS.ProcessEnv, write: (data: Buffer) => void, warn: (text: string) => void, signal: AbortSignal, here: string = process.cwd()): Promise<number> {
  const base = env[BRIDGE_ENV];
  const tokenFile = env[BRIDGE_TOKEN_ENV];
  if (!base || !tokenFile) {
    warn("agentrun: this shell runs in no pane: there is no sandbox to run the command in\n");
    return 126;
  }
  try {
    const token = readFileSync(tokenFile, "utf8").trim();
    const response = await fetch(`${base}/exec`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ command, cwd: boxCwdOf(here, env[RUNNER_CWD_ENV]), call: env[CALL_ENV] || "Bash" }), signal });
    if (!response.ok || !response.body) {
      warn(`agentrun: the pane's tool bridge answered ${response.status}\n`);
      return 126;
    }
    const decoder = new TextDecoder();
    let pending = "";
    let last: { done?: { exitCode?: number | null }; failed?: string } | undefined;
    const take = (line: string) => {
      if (!line.trim()) return;
      const message = JSON.parse(line) as { output?: string; done?: { exitCode?: number | null }; failed?: string };
      if (typeof message.output === "string") write(Buffer.from(message.output, "base64"));
      else last = message;
    };
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      let at: number;
      while ((at = pending.indexOf("\n")) >= 0) {
        take(pending.slice(0, at));
        pending = pending.slice(at + 1);
      }
    }
    take(pending + decoder.decode());
    if (last?.failed !== undefined) {
      warn(`agentrun: the sandbox did not run the command: ${last.failed}\n`);
      return 126;
    }
    const code = last?.done?.exitCode;
    // A process the sandbox killed has no code: as a shell says a KILLed one.
    return typeof code === "number" ? code : 137;
  } catch (error) {
    if (signal.aborted) return 130;
    warn(`agentrun: the pane's tool bridge could not be reached: ${(error as Error)?.message ?? String(error)}\n`);
    return 126;
  }
}

/** As a program: `node pane-sh.js <command>`. */
async function main(): Promise<void> {
  const stop = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => stop.abort(new Error(signal)));
  const code = await runInBox(commandOf(process.argv.slice(2)), process.env, (data) => process.stdout.write(data), (text) => process.stderr.write(text), stop.signal);
  process.stdout.write("", () => process.exit(code));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) void main();
