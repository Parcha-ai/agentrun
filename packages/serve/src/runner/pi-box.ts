// EXPERIMENTAL (pane-bridge.ts): the operations of pi's own read, write, edit and bash tools
// (pi-pane-extension.ts), run in the pane's sandbox over the computer protocol's process calls alone
// (process.start/read/write/signal/wait), which the claim's computer (the pane loop's claimBox, computerForClaim)
// answers as any computerd does. Each operation is one program in the sandbox, run as the sandbox runs every program (its tool user, its minimal
// environment), in /workspace unless told: nothing of the runner's environment goes in, and no file is read or written
// anywhere but in the sandbox.
import { noteLine } from "../workspace/workspace.js";
import { MAX_CHUNK_BYTES, MAX_READ_WAIT_MS, type ComputerClient, type Result } from "@parcha/agentrun-computer";
import { until } from "../until.js";

/** Where a program runs unless told: the sandbox's folder, the agent's workspace (codex-attach.ts BOX_CWD). */
const CWD = "/workspace";
/** How long one wait for a program's end is. */
const EXIT_WAIT_MS = 30_000;
/** The most of a program's stderr kept for a failure's words (its tail). */
const STDERR_KEPT = 4096;
/** Number of leading bytes the file probe reads for image detection. */
export const PROBE_BYTES = 4100;

/** A program's end in the sandbox: its exit code (null for a program a signal ended, or Archil's killed one), and the
 *  tail of its stderr. */
/** `note`: what the sandbox's folder has to say after the program (a file not saved). */
export type BoxEnd = { readonly exitCode: number | null; readonly stderr: string; readonly note?: string };

export type BoxRunOptions = {
  readonly cwd?: string;
  /** Added to the sandbox's minimal environment for this program alone (process.start `env`): a pane command's granted
   *  secrets (pane-bridge.ts), never a CLI's environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Written to its stdin in chunks, which is closed after the last. Absent: its stdin is /dev/null. */
  readonly stdin?: Uint8Array;
  readonly onStdout?: (data: Buffer) => void;
  readonly onStderr?: (data: Buffer) => void;
  /** Bytes of a stream the sandbox dropped before what comes next (its ring keeps only the last part of a program's
   *  output: protocol.ts ProcessReadResult.dropped), told before that part. A throw here ends the run. */
  readonly onDropped?: (stream: "stdout" | "stderr", bytes: number) => void;
  /** Its abort sends the program KILL; the run then throws the signal's reason. */
  readonly signal?: AbortSignal;
};

const value = <T>(result: Result<T>, what: string): T => {
  if (!result.ok) throw new Error(`the sandbox's ${what}: ${result.error.message}`);
  return result.value;
};

const abortError = (signal: AbortSignal) => (signal.reason instanceof Error ? signal.reason : new Error("aborted"));

/** A start can take effect even when its reply never arrives. */
export class ProcessStartTimeout extends Error {}

// Bound only the wait for an ID. The box is already acquired, and the command itself can run longer.
const START_WAIT_MS = 30_000;
async function waitForStart<T>(started: Promise<T>, signal?: AbortSignal): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new ProcessStartTimeout(
    "Sandbox process start timed out. The command may have run. Check its effects before retrying.",
  )), START_WAIT_MS);
  try {
    return await until(started, signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** `argv` run in the sandbox to its end: its output to the callbacks as it comes, both streams read to their last byte. */
export async function boxRun(client: ComputerClient, argv: readonly string[], options: BoxRunOptions = {}): Promise<BoxEnd> {
  const { signal } = options;
  if (signal?.aborted) throw abortError(signal);
  const wait = <T>(pending: Promise<T>) => signal ? until(pending, signal) : pending;
  const call = <T>(method: string, params: unknown) => wait(client.call(method as never, params as never, { signal }) as Promise<Result<T>>);
  // Abort the wait locally. Cancelling process.start on the wire would discard the ID needed to stop a late start.
  const started = client.call("process.start", { argv: [...argv], cwd: options.cwd ?? CWD, ...(options.env && Object.keys(options.env).length ? { env: { ...options.env } } : {}), ...(options.stdin !== undefined ? { stdin: true } : {}) });
  let stderr = "";
  try {
    const { id } = value(await waitForStart(started, signal), "process.start");
    if (signal?.aborted) throw abortError(signal);
    const feed = async (bytes: Uint8Array) => {
      for (let at = 0; ; at += MAX_CHUNK_BYTES) {
        const part = bytes.subarray(at, at + MAX_CHUNK_BYTES);
        const last = at + MAX_CHUNK_BYTES >= bytes.length;
        value(await call("process.write", { id, ...(part.length ? { data: Buffer.from(part).toString("base64") } : {}), ...(last ? { close: true } : {}) }), "process.write");
        if (last) return;
      }
    };
    const drain = async (stream: "stdout" | "stderr", take: (data: Buffer) => void) => {
      for (let offset = 0; ;) {
        const page = value(await call<{ data: string; nextOffset: number; dropped?: number; exited: boolean }>("process.read", { id, stream, offset, waitMs: MAX_READ_WAIT_MS }), "process.read");
        if (signal?.aborted) throw abortError(signal);
        if (page.dropped) options.onDropped?.(stream, page.dropped);
        const data = Buffer.from(page.data, "base64");
        if (data.length) take(data);
        offset = page.nextOffset;
        if (page.exited) return;
      }
    };
    await Promise.all([
      drain("stdout", (data) => options.onStdout?.(data)),
      drain("stderr", (data) => {
        stderr = (stderr + data.toString("utf8")).slice(-STDERR_KEPT);
        options.onStderr?.(data);
      }),
      ...(options.stdin !== undefined ? [feed(options.stdin)] : []),
    ]);
    for (;;) {
      const exit = value(await call<{ running: boolean; exitCode: number | null; note?: string }>("process.wait", { id, timeoutMs: EXIT_WAIT_MS }), "process.wait");
      if (signal?.aborted) throw abortError(signal);
      if (!exit.running) return { exitCode: exit.exitCode, stderr, ...(exit.note === undefined ? {} : { note: exit.note }) };
    }
  } catch (error) {
    void started.then((reply) => {
      if (reply.ok) return client.call("process.signal", { id: reply.value.id, signal: "KILL" });
    }).catch(() => undefined);
    throw signal?.aborted ? abortError(signal) : error;
  }
}

/** A failure in the words and code Node's own file calls give, as pi's tools say a local one: `ENOENT` for a path that is
 *  not there, `EACCES` for one the tool user may not use, else the program's own words. */
function fileError(op: string, path: string, end: BoxEnd): Error {
  const words = end.stderr.trim();
  const code = /No such file or directory/i.test(words) ? "ENOENT" : /Permission denied/i.test(words) ? "EACCES" : /Is a directory/i.test(words) ? "EISDIR" : /Not a directory/i.test(words) ? "ENOTDIR" : undefined;
  const message = code ? `${code}: ${code === "ENOENT" ? "no such file or directory" : code === "EACCES" ? "permission denied" : code === "EISDIR" ? "illegal operation on a directory" : "not a directory"}, ${op} '${path}'` : `${op} '${path}' failed in the sandbox (exit ${end.exitCode ?? "by a signal"}): ${words.slice(-300) || "no words"}`;
  return Object.assign(new Error(message), code ? { code } : {});
}

/** A path's probe: whether it is there, readable and writable by the tool user, and its first PROBE_BYTES when it is a
 *  readable file (what tells an image). One program. */
export type BoxProbe = { readonly readable: boolean; readonly writable: boolean; readonly head: Buffer };

const PROBE = `[ -e "$1" ] || { echo "$1: No such file or directory" >&2; exit 2; }
r=-; w=-; [ -r "$1" ] && r=r; [ -w "$1" ] && w=w
printf '%s%s\\n' "$r" "$w"
if [ -f "$1" ] && [ "$r" = r ]; then head -c ${PROBE_BYTES} -- "$1"; fi`;

/** A file's bytes the sandbox dropped (its ring keeps the last part of a program's output alone): the read fails, so no
 *  caller takes a cut file for the whole one (an edit would write it back cut). */
const readWhole = (op: string, path: string) => (stream: "stdout" | "stderr", bytes: number) => {
  if (stream === "stdout") throw Object.assign(new Error(`EIO: ${bytes} bytes of the file were dropped by the sandbox, which keeps only the last part of a program's output, so it was not read whole, ${op} '${path}'`), { code: "EIO" });
};

export async function boxProbe(client: ComputerClient, path: string, signal?: AbortSignal): Promise<BoxProbe> {
  const out: Buffer[] = [];
  const end = await boxRun(client, ["sh", "-c", PROBE, "sh", path], { onStdout: (data) => out.push(data), onDropped: readWhole("access", path), ...(signal ? { signal } : {}) });
  if (end.exitCode !== 0) throw fileError("access", path, end);
  const all = Buffer.concat(out);
  const line = all.indexOf(0x0a);
  const flags = all.subarray(0, Math.max(0, line)).toString("latin1");
  return { readable: flags[0] === "r", writable: flags[1] === "w", head: line < 0 ? Buffer.alloc(0) : all.subarray(line + 1) };
}

/** A file's bytes as they come (`onData`); thrown when it cannot be read. Stopped by `signal` (its reader had enough). */
export async function boxRead(client: ComputerClient, path: string, onData: (data: Buffer) => void, signal?: AbortSignal): Promise<void> {
  const end = await boxRun(client, ["cat", "--", path], { onStdout: onData, onDropped: readWhole("open", path), ...(signal ? { signal } : {}) });
  if (end.exitCode !== 0) throw fileError("open", path, end);
}

/** A file written whole with `content`, its folders made first (pi's write makes them; its edit's file is there). */
export async function boxWrite(client: ComputerClient, path: string, content: Uint8Array, signal?: AbortSignal): Promise<void> {
  const end = await boxRun(client, ["sh", "-c", 'mkdir -p -- "$(dirname -- "$1")" && cat > "$1"', "sh", path], { stdin: content, ...(signal ? { signal } : {}) });
  if (end.exitCode !== 0) throw fileError("open", path, end);
}

/** A shell command (pi's bash, a person's `!command`) in `cwd`, its stdout and stderr to `onData` as they come; its exit
 *  code. Output the sandbox dropped is said where it was cut, in a line of its own. */
export async function boxExec(client: ComputerClient, command: string, cwd: string, onData: (data: Buffer) => void, signal?: AbortSignal, env?: Readonly<Record<string, string>>): Promise<number | null> {
  const onDropped = (stream: "stdout" | "stderr", bytes: number) => onData(Buffer.from(`\n[${bytes} bytes of output were dropped here: the sandbox keeps only the last part of a command's ${stream}]\n`));
  const end = await boxRun(client, ["bash", "-c", command], { cwd, onStdout: onData, onStderr: onData, onDropped, ...(signal ? { signal } : {}), ...(env ? { env } : {}) });
  if (end.note !== undefined) onData(Buffer.from(noteLine(end.note)));
  return end.exitCode;
}
