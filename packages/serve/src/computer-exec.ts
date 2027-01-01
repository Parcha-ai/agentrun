// A command in the background on a held computer: POST /v2/computers/held/{id}/exec starts it (execRoute, which
// server.ts calls over the computer's call route), and the MCP tool computers_exec is that route, answered to a client
// that takes MCP tasks as a task it follows here (mcp-computers.ts). Its params checked, its start, a read of where it
// is, and its kill, each over protocol calls on the computer (`ProcessCall`: process.start, process.list, process.read,
// process.signal). Nothing here keeps a record: the process table on the computer is the truth, so any server that can
// call the computer reads the same process.
//
// While it runs, the hold keeps its computer, and keeps it the hold's minutes after it ends (runner/held-run.ts): its
// process.start goes through the computer's call channel as the owner's, as every call of the held computer does.

import { isUtf8 } from "node:buffer";
import { BODY_FIELDS } from "./body-fields.js";
import { ApiError, invalid } from "./errors.js";
import { isObject, type Json } from "./validate.js";

/** How much of each stream a read of an ended process gives, and of a running one's (its ends, to show). */
export const EXEC_TAIL = 24 << 10;
export const STATUS_TAIL = 512;
/** The process.wait timeoutMs a caller is told to use: under the 60 s Claude Code waits for a tool call that sends
 *  nothing before it cuts it, unless its MCP_TOOL_TIMEOUT raises that. */
export const WAIT_MS = 50_000;

/** Why a call for a background process did not answer: the computer or the process is not there (`not_found`), the
 *  computer was let go (`gone`), or any other refusal (`failed`). Each door says it its own way. */
export class ExecError extends Error {
  constructor(readonly kind: "not_found" | "gone" | "failed", message: string) {
    super(message);
  }
}

/** One protocol call on the process's computer: its value. A refusal is thrown as an ExecError. */
export type ProcessCall = (method: string, params: Json) => Promise<Json>;

/** An exec's body, wrong: the field, why, and words. */
export type ExecIssue = { readonly field: string; readonly reason: "missing" | "wrong_type"; readonly message: string };

/** An exec's argv, cwd and env, as process.start takes them, or the first thing wrong with them. */
export function execParams(args: Json): { params: Json } | { issue: ExecIssue } {
  const { argv, env, cwd } = args;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((one) => typeof one === "string")) return { issue: { field: "argv", reason: argv === undefined ? "missing" : "wrong_type", message: "argv is a non-empty array of strings: the program and its arguments" } };
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd)) return { issue: { field: "cwd", reason: "wrong_type", message: "cwd is a non-empty string" } };
  if (env !== undefined && !(isObject(env) && Object.values(env).every((one) => typeof one === "string"))) return { issue: { field: "env", reason: "wrong_type", message: "env is an object of strings" } };
  return { params: { argv, ...(cwd === undefined ? {} : { cwd }), ...(env === undefined ? {} : { env }) } };
}

/** The methods whose params start a program, and so take an env (protocol.ts ExecRunParams, ProcessStartParams). */
const STARTS = new Set(["exec.run", "process.start"]);

/** POST /computers/held/{id}/call's body, on a computer sized `env` (computers-held.ts sizeEnv): an exec.run or a
 *  process.start gets that env under its own params.env, which wins a name both set, as execRoute's command does. Any
 *  other method, no size, params not an object, or an env not an object goes as sent, the computer refusing what it
 *  refused before. The runner puts a computer's DISPLAY under a call's env by it too (runner/computer-channel.ts). */
export function sizedCall(body: unknown, env: Readonly<Record<string, string>>): unknown {
  if (!Object.keys(env).length || !isObject(body) || !STARTS.has(String(body.method)) || !isObject(body.params)) return body;
  const own = body.params.env;
  if (own !== undefined && !isObject(own)) return body;
  return { ...body, params: { ...body.params, env: { ...env, ...(own ?? {}) } } };
}

/** A call route's answer (`{ok: true, value}` or `{ok: false, error}`, the computer's own) as a ProcessCall's: its
 *  value; the computer's refusal is 424 upstream_failed in its words, its error in details.computer_error. */
export function valueOf(method: string, answered: unknown): Json {
  const answer = isObject(answered) ? answered : {};
  if (answer.ok === true) return isObject(answer.value) ? answer.value : {};
  const error = isObject(answer.error) ? answer.error : {};
  throw new ApiError("upstream_failed", `the computer refused ${method}: ${String(error.code ?? "refused")}: ${String(error.message ?? "no message")}`, { details: { computer_error: error } });
}

/** POST /computers/held/{id}/exec, once server.ts found computer `computerId` held (heldRunOf): the command in `body`
 *  started over `call` (the computer's call route, so its process.start is the owner's call and keeps the hold while it
 *  runs). `env`: what the command gets beside the body's own env, which wins a name both set (a sized computer's size,
 *  computers-held.ts sizeEnv). Answers its process's id and pid. A field not right is 422 by field, nothing started;
 *  the computer's refusal 424 upstream_failed (valueOf). */
export async function execRoute(call: ProcessCall, computerId: string, body: unknown, env: Readonly<Record<string, string>> = {}): Promise<Json> {
  if (!isObject(body)) throw new ApiError("input_invalid", "the body is a JSON object: {argv, cwd?, env?}");
  const fields: readonly string[] = BODY_FIELDS.execHeldComputer;
  const extra = Object.keys(body).filter((key) => !fields.includes(key));
  if (extra.length) throw invalid(extra.map((field) => ({ field, reason: "not_allowed", message: `The body keeps no field ${field}: argv, cwd and env.` })));
  const checked = execParams(body);
  if ("issue" in checked) throw invalid([checked.issue]);
  const own = body.env;
  const params = Object.keys(env).length ? { ...checked.params, env: { ...env, ...(isObject(own) ? own : {}) } } : checked.params;
  try {
    const started = await startExec(call, params);
    return { id: computerId, process_id: started.id, pid: started.pid };
  } catch (error) {
    if (error instanceof ExecError) throw new ApiError("upstream_failed", error.message);
    throw error;
  }
}

/** Starts the command (process.start): the process's id on the computer and its pid. */
export async function startExec(call: ProcessCall, params: Json): Promise<{ id: string; pid: number | null }> {
  const value = await call("process.start", params);
  if (typeof value.id !== "string" || !value.id) throw new ExecError("failed", "process.start answered no process id");
  return { id: value.id, pid: typeof value.pid === "number" ? value.pid : null };
}

/** Process `processId` as process.list has it (its state, argv and times), paged until found; not found otherwise. */
export async function processOf(call: ProcessCall, processId: string): Promise<Json> {
  for (let from = 0; ;) {
    const page = await call("process.list", from ? { from } : {});
    const found = (Array.isArray(page.processes) ? page.processes : []).find((one) => isObject(one) && one.id === processId);
    if (isObject(found)) return found;
    const next = Number(page.next);
    if (page.truncated !== true || !(next > from)) throw new ExecError("not_found", `the computer has no process ${processId}`);
    from = next;
  }
}

/** The last `most` bytes of a stream of the process: the bytes, the stream's size, and the offset they start at. */
export async function tailOf(call: ProcessCall, processId: string, stream: string, most: number): Promise<{ bytes: Buffer; size: number; from: number }> {
  const read = async (offset: number) => {
    const value = await call("process.read", { id: processId, stream, offset, maxBytes: most });
    const bytes = Buffer.from(String(value.data ?? ""), "base64");
    return { bytes, size: Number(value.size ?? 0), from: Number(value.nextOffset ?? 0) - bytes.length };
  };
  const head = await read(0);
  if (head.from + head.bytes.length >= head.size) return head;
  return read(Math.max(0, head.size - most));
}

/** How many bytes at the start of `bytes`, read from offset `from` of a stream, may be the rest of a character cut in
 *  two: the continuation bytes there, up to 3; none at offset 0. Only text drops them: in other bytes they are bytes. */
export const splitAt = (bytes: Buffer, from: number): number => {
  let at = 0;
  while (from > 0 && at < 3 && at < bytes.length && (bytes[at]! & 0xc0) === 0x80) at++;
  return at;
};

/** A stream as a read gives it: its size, and its last bytes as they are, from offset `from`. */
export type StreamTail = { readonly size: number; readonly from: number; readonly tail: Buffer };

/** A stream's tail as text, from its first whole character, when those bytes are UTF-8; undefined when they are not,
 *  and the tail is then its bytes, each one kept. */
export function textOf({ tail, from }: StreamTail): string | undefined {
  const rest = tail.subarray(splitAt(tail, from));
  return isUtf8(rest) ? rest.toString("utf8") : undefined;
}

/** Where a background process is: running, its streams' ends (STATUS_TAIL); or ended, its exit and its streams' last
 *  `tail` bytes (EXEC_TAIL by default). */
export type ExecRead = {
  readonly id: string; readonly argv: readonly string[]; readonly startedAt: number; readonly endedAt: number | null;
  readonly running: boolean; readonly exitCode: number | null; readonly signal: string | null;
  readonly stdout: StreamTail; readonly stderr: StreamTail;
};

/** A stream a process does not have: nothing in it. */
const NO_STREAM: StreamTail = { size: 0, from: 0, tail: Buffer.alloc(0) };

/** Reads process `processId`: where it is and its output's ends. A process in a terminal (a process.start with a pty,
 *  which only the call route sends) has one stream, the terminal's: read as its stdout, its stderr empty, as the
 *  computer refuses a read of stdout or stderr on it. */
export async function readExec(call: ProcessCall, processId: string, { tail = EXEC_TAIL }: { tail?: number } = {}): Promise<ExecRead> {
  const info = await processOf(call, processId);
  const running = info.running === true;
  const most = running ? STATUS_TAIL : tail;
  const stream = async (name: string): Promise<StreamTail> => {
    const read = await tailOf(call, processId, name, most);
    return { size: read.size, from: read.from, tail: read.bytes };
  };
  const terminal = info.pty === true;
  return {
    id: processId, argv: Array.isArray(info.argv) ? info.argv.map(String) : [], startedAt: Number(info.startedAt),
    endedAt: typeof info.endedAt === "number" ? info.endedAt : null, running,
    exitCode: typeof info.exitCode === "number" ? info.exitCode : null, signal: typeof info.signal === "string" ? info.signal : null,
    stdout: await stream(terminal ? "pty" : "stdout"), stderr: terminal ? NO_STREAM : await stream("stderr"),
  };
}

/** Kills process `processId` (process.signal KILL): a process that already ended is left as it was. */
export async function killExec(call: ProcessCall, processId: string): Promise<void> {
  await call("process.signal", { id: processId, signal: "KILL" });
}

/** How a command's end came: it ended on its own (or by a signal of the caller's), or its computer was let go while it
 *  ran and killed it then: by the owner's release, at the computer's `limits.max_seconds` (`cap`), or by its hold's
 *  idle minutes (`idle`). */
export type EndedBy = "itself" | "release" | "cap" | "idle";

/** A command's read as its end is kept: each stream's size and its last bytes (as readExec read them), base64, from
 *  offset `from`. */
export function endOf(read: ExecRead, endedBy: EndedBy | null): Json {
  const stream = (one: StreamTail): Json => ({ size: one.size, from: one.from, data: one.tail.toString("base64") });
  return { argv: [...read.argv], started_at: read.startedAt, ended_at: read.endedAt, exit_code: read.exitCode, signal: read.signal, ended_by: endedBy, stdout: stream(read.stdout), stderr: stream(read.stderr) };
}

/** How long the ends taken before a computer is let go wait for a command they killed to read ended. */
export const KILL_SETTLE_MS = 3_000;

/** The end kept of a process whose end could not be read before its computer was let go (the read outlived its bound):
 *  the computer's delete killed it, `letGoBy`'s; what it wrote is not known (`unread`, its streams empty). */
export function unreadEnd(argv: readonly string[], startedAt: number, letGoBy: Exclude<EndedBy, "itself">): Json {
  const none = { size: 0, from: 0, data: "" };
  return { argv: [...argv], started_at: startedAt, ended_at: null, exit_code: null, signal: null, ended_by: letGoBy, unread: true, stdout: none, stderr: none };
}

/** Before a computer is let go, the end of each of the processes `ids` on it (endOf): one still running is killed
 *  (process.signal KILL) and read until it ended (KILL_SETTLE_MS), its end said as `letGoBy`'s; one that had ended, as
 *  its own. A process the computer can't read (gone, or no such process) has none. Each by its id, put in `ends` as it
 *  is read, so a caller that stops waiting keeps those read by then. `beforeKill`, awaited before each kill: what a
 *  caller marks first so a reader after it knows the kill is the let-go's (computers-held.ts markKilling). */
export async function endsBefore(call: ProcessCall, ids: readonly string[], letGoBy: Exclude<EndedBy, "itself">, ends: Record<string, Json> = {}, beforeKill?: (processId: string) => Promise<void>): Promise<Record<string, Json>> {
  await Promise.all(
    ids.map(async (processId) => {
      try {
        let read = await readExec(call, processId);
        let endedBy: EndedBy = "itself";
        if (read.running) {
          endedBy = letGoBy;
          await beforeKill?.(processId);
          await killExec(call, processId);
          for (const until = Date.now() + KILL_SETTLE_MS; read.running && Date.now() < until; ) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            read = await readExec(call, processId);
          }
        }
        ends[processId] = endOf(read, endedBy);
      } catch (error) {
        if (!(error instanceof ExecError)) throw error;
      }
    }),
  );
  return ends;
}
