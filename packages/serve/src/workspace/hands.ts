// The run's hands, as the kernel's tool registry reaches them (run-adapters kernel/registry Hands), over the run's
// Workspace: what a host tool does with the run's files, its shell and, in a computer, its processes, wherever the run's
// folder is.
//
// The shell: `bash -c <command>` (sh where there is no bash), in the run's folder, stdin at its end, with the run's
// fixed environment (shellEnv) and nothing of this process's: no key, no token, no variable of the server's reaches a
// command. The one exception is a run whose operator opted in (`github: "operator"`, runner/operator-github.ts): each of
// its commands is handed the run's GitHub installation token, asked as the command starts (`commandEnv`), in that
// command's environment alone. The output goes to onOutput as it comes, decoded per stream; the port keeps none of it.
//
// The processes: in a computer, the attached Workspace's own (attach.ts, computerd's process calls with paths taken in
// the run's folder), as the kernel's narrow port (its Processes: start, read, write, signal, list), which the five
// background tools run on. With no computer there are none, and the registry refuses those tools in words.
import { StringDecoder } from "node:string_decoder";
import type { Hands, ProcessInfo, Processes as KernelProcesses } from "@parcha/agentrun-kernel/kernel";
import { noteOf, type Result } from "@parcha/agentrun-computer";
import type { Processes } from "./attach.js";
import { noteLine, type Stat, type Workspace, WorkspaceError } from "./workspace.js";
import type { CommandEnv } from "../runner/operator-github.js";
import { THREADS_LINE, threadsWithoutShell } from "../computer-size.js";

export type { Hands } from "@parcha/agentrun-kernel/kernel";

/** The longest one exec runs, in seconds: on this machine or a computer; on Archil's serverless exec (its 5 minutes,
 *  less a margin). */
export const MAX_EXEC_S = 600;
export const ARCHIL_MAX_EXEC_S = 295;

/** The programs' folders a command finds: the usual ones, and Homebrew's on a Mac. */
const SHELL_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin", ...(process.platform === "darwin" ? ["/opt/homebrew/bin", "/opt/homebrew/sbin"] : [])].join(":");

/** The run's shell environment, fixed: PATH, a UTF-8 locale and a dumb terminal; TMPDIR, a folder in the run's own
 *  folder (never this machine's /tmp), where one is given; and HOME where one is given (the run's folder on this machine;
 *  a computer gives its own). Never a variable of this process's. */
export function shellEnv(options: { readonly home?: string; readonly tmpdir?: string } = {}): Readonly<Record<string, string>> {
  return {
    PATH: SHELL_PATH, LANG: "C.UTF-8", LC_ALL: "C.UTF-8", TERM: "dumb",
    ...(options.tmpdir === undefined ? {} : { TMPDIR: options.tmpdir }), ...(options.home === undefined ? {} : { HOME: options.home }),
  };
}

const kindOf = (stat: Stat): "file" | "dir" | "link" => (stat.kind === "dir" ? "dir" : stat.kind === "link" ? "link" : "file");

/** The grep tool's last line for an answer that was cut after `shown` matches: at `max` (more lines match than are
 *  shown), or at the search's deadline (files it had not reached are not shown). */
const cutLine = (truncated: "max" | "time", shown: number): string =>
  truncated === "max" ? `(cut: more lines match than the ${shown} shown)` : "(cut: the search hit its deadline; files it had not reached are not shown)";

/** A computer call's value, or its refusal thrown as the kernel's port says: an error with the computer's `code` and words. */
async function valueOf<T>(call: Promise<Result<T>>): Promise<T> {
  const result = await call;
  if (result.ok) return result.value;
  throw Object.assign(new Error(result.error.message), { code: result.error.code });
}

/** An answer's note alone. */
const noted = (value: unknown): { note?: string } => {
  const note = noteOf(value);
  return note === undefined ? {} : { note };
};

/** The attached Workspace's processes as the kernel's port: only the fields the five background tools use. Each start's
 *  output goes to its log (the "log" stream is what a read reads); a listing is read to its last page. `link`: shell text
 *  each command runs after. `own`: such text too, which no other run's commands on the computer have: a listing leaves out
 *  every command without it. */
export function processesOf(processes: Processes, commandEnv?: CommandEnv, link = "", own = "", places: Readonly<Record<string, string>> = {}): KernelProcesses {
  return {
    async start(spec) {
      // A background process starts with the computer's own environment, where the run's own files are (`places`, on its
      // agent's one folder), and what `commandEnv` adds (a run's GitHub token, which it keeps as it was when it started).
      const asked = commandEnv ? await commandEnv(places) : places;
      const env = spec.argv[1] === "-c" && link.includes(THREADS_LINE) ? asked : threadsWithoutShell(asked);
      const started = await valueOf(processes.start({
        argv: spec.argv[1] === "-c" ? [spec.argv[0]!, "-c", `${own}${link}${spec.argv[2]}`, ...spec.argv.slice(3)] : [...spec.argv], cwd: spec.cwd, log: spec.log, waitGroup: spec.waitGroup, orphans: spec.orphans, ...(Object.keys(env).length ? { env: { ...env } } : {}),
        ...(spec.stdin ? { stdin: true } : {}), ...(spec.pty ? { pty: { cols: spec.pty.cols, rows: spec.pty.rows } } : {}),
      }));
      return { handle: started.id, pid: started.pid, ...noted(started) };
    },
    async read(handle, range) {
      const page = await valueOf(processes.read({ id: handle, stream: "log", offset: range.offset, maxBytes: range.maxBytes }));
      return { data: Buffer.from(page.data, "base64"), size: page.size, capped: page.capped === true, ...noted(page) };
    },
    async write(handle, input) {
      return noted(await valueOf(processes.write({ id: handle, ...(input.data ? { data: Buffer.from(input.data).toString("base64") } : {}), ...(input.close ? { close: true } : {}) })));
    },
    async signal(handle, name) {
      const sent = await valueOf(processes.signal({ id: handle, signal: name }));
      return noted(sent);
    },
    async list() {
      const out: ProcessInfo[] = [];
      for (let from = 0; ;) {
        const page = await valueOf(processes.list({ from }));
        for (const one of page.processes) {
          if (own && !one.argv[2]?.startsWith(own)) continue;
          out.push({ handle: one.id, argv: one.argv, running: one.running, exitCode: one.exitCode, signal: one.signal, startedAt: one.startedAt, ...(one.endedAt === null || one.endedAt === undefined ? {} : { endedAt: one.endedAt }), pty: one.pty });
        }
        if (!page.truncated || page.processes.length === 0) return out;
        from = page.next;
      }
    },
  };
}

/** The run's hands over `workspace`: its files, its shell with `env` for at most `maxExecS` a command, and the
 *  computer's processes when it has one (`processes`, the attached Workspace's); `prelude`, shell text each command runs
 *  after (the folder's links, and a bash policy's). */
export function handsOf(workspace: Workspace, options: { readonly maxExecS: number; readonly env: Readonly<Record<string, string>>; readonly processes?: Processes; readonly commandSeconds?: number; /** Shell text run before each command (run-tools.ts: the folder's links, and a bash policy's). */ readonly prelude?: string; /** The part of `prelude` a background command runs after too (folder-link.ts linkScript). */ readonly link?: string; /** The text only this run's background commands have (processesOf). */ readonly own?: string; /** What a background command is told of the run's places (run-places.ts). */ readonly placesEnv?: Readonly<Record<string, string>>; /** Each command's network (a bash policy's on Archil's exec: run-tools.ts). */ readonly network?: "deny"; /** Each command's environment from `env`, and each background process's from `placesEnv`, asked as it starts (runner/operator-github.ts). */ readonly commandEnv?: CommandEnv }): Hands {
  return {
    maxExecS: options.maxExecS,
    ...(options.processes ? { processes: processesOf(options.processes, options.commandSeconds ? undefined : options.commandEnv, options.link, options.own, options.placesEnv) } : {}),
    async stat(path) {
      const stat = await workspace.stat(path);
      return stat === undefined ? undefined : { kind: kindOf(stat), size: stat.size, mtimeMs: stat.mtimeMs };
    },
    read: (path, range) => workspace.read(path, range),
    write: (path, bytes) => workspace.write(path, bytes),
    append: (path, bytes) => workspace.append(path, bytes),
    list: (path) => workspace.list(path),
    async grep(pattern, path, grepOptions = {}) {
      if (grepOptions.ignoreCase) throw new WorkspaceError("REFUSED", "grep here takes a JavaScript regex as it is: ignoreCase is not offered");
      const found = await workspace.grep(pattern, { path, ...(grepOptions.glob === undefined ? {} : { glob: grepOptions.glob }), ...(grepOptions.maxMatches === undefined ? {} : { max: grepOptions.maxMatches }) });
      const lines = found.matches.map((match) => `${match.path}:${match.line}:${match.text}`);
      // An answer that was cut says so, and why, in one line after the matches: the agent never takes it for all of them.
      if (found.truncated) lines.push(cutLine(found.truncated, found.matches.length));
      return lines.join("\n");
    },
    async exec(command, execOptions, signal) {
      if (!Number.isFinite(execOptions.timeoutS) || execOptions.timeoutS <= 0) throw new WorkspaceError("REFUSED", "exec's timeoutS is a number above 0");
      const timeoutMs = Math.round(Math.min(execOptions.timeoutS, options.maxExecS) * 1000);
      const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
      const onOutput = execOptions.onOutput;
      const emit = (stream: "stdout" | "stderr", data: string): void => {
        if (data !== "" && onOutput) onOutput({ stream, data });
      };
      // The command's environment, asked once as it starts (a fallback to sh runs with the same).
      const env = options.commandEnv ? await options.commandEnv(options.env) : options.env;
      const run = (shell: string) => workspace.exec([shell, "-c", `${options.prelude ?? ""}${command}`], {
        env, timeoutMs, maxOutput: 0, ...(signal ? { signal } : {}), ...(options.network ? { network: options.network } : {}),
        onOutput: ({ stream, data }) => emit(stream, decoders[stream].write(Buffer.from(data.buffer, data.byteOffset, data.byteLength))),
      });
      let ran;
      try {
        ran = await run("bash");
      } catch (error) {
        // Never a command that ran and whose save failed.
        if (!(error instanceof WorkspaceError && error.code === "NOT_FOUND" && error.ran === undefined)) throw error;
        ran = await run("sh");
      }
      emit("stdout", decoders.stdout.end());
      emit("stderr", decoders.stderr.end());
      if (ran.note !== undefined) emit("stderr", noteLine(ran.note));
      return { exitCode: ran.code, signal: ran.signal, timedOut: ran.timedOut };
    },
  };
}
