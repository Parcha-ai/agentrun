// The run's hands, as the registry's tools reach them: Workspace(run) on the host's side (a folder on this machine, the
// run's Archil disk, or an attached computer), given to each call. The kernel never knows which.
import { constants } from "node:os";
import type { JsonValue, ToolImage } from "../../types.js";

/** How one exec ended: its exit code, or the signal that ended it (exitCode null), and whether its timeout did. */
export type ExecResult = { readonly exitCode: number | null; readonly signal: string | null; readonly timedOut: boolean };

/** The exit code a shell would report: the code, or 128 + n for signal n (any signal the system names); undefined when
 *  it is not known. */
export function exitCodeOf(result: ExecResult): number | undefined {
  if (result.exitCode !== null) return result.exitCode;
  if (result.signal === null) return undefined;
  const n = (constants.signals as Readonly<Record<string, number | undefined>>)[`SIG${result.signal.replace(/^SIG/, "")}`];
  return n === undefined ? undefined : 128 + n;
}

/** A process the computer runs, as the background tools read it: its argv (which marks a background one), whether it
 *  runs, how it ended, when it started, and whether it has a terminal. */
export type ProcessInfo = {
  readonly handle: string;
  readonly argv: readonly string[];
  readonly running: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** Epoch milliseconds. */
  readonly startedAt: number;
  /** Epoch milliseconds, once it has ended and the computer says when. */
  readonly endedAt?: number;
  readonly pty: boolean;
};

/** The computer's processes, as the five background tools use them, and nothing more. A refusal throws an error with a
 *  `code` ("not_found", "invalid", "denied", ...) and the computer's words. Paths are the run's folder's. An answer's
 *  `note`: what the computer adds to say, shown after the tool's own words. */
export type Processes = {
  /** Starts `argv` in `cwd`; its stdout and stderr go to `log` (the first 16 MiB, made never through a link); the
   *  process runs until it and its group (on a terminal, its session) have ended, and what leaves the group is kept. */
  start(spec: { readonly argv: readonly string[]; readonly cwd: string; readonly log: string; readonly waitGroup: true; readonly orphans: "keep"; readonly stdin?: true; readonly pty?: { readonly cols: number; readonly rows: number } }): Promise<{ handle: string; pid: number; note?: string }>;
  /** At most `maxBytes` of its log from `offset`, the log's size, and whether output past the cap was dropped. A read
   *  past the end is refused ("invalid"). */
  read(handle: string, range: { readonly offset: number; readonly maxBytes: number }): Promise<{ data: Uint8Array; size: number; capped: boolean; note?: string }>;
  write(handle: string, input: { readonly data?: Uint8Array; readonly close?: true }): Promise<{ note?: string } | void>;
  /** The signal to its group; on a terminal, INT to its foreground job. `note`: what the computer adds to say. */
  signal(handle: string, name: "TERM" | "INT" | "KILL"): Promise<{ note?: string }>;
  list(): Promise<readonly ProcessInfo[]>;
};

/** A computer's kind past files and a shell: each adds the computer's tools to the run's (computer.ts COMPUTER_TOOLS). */
export type CapabilityKind = "desktop" | "phone" | "embedded";

/** A kind's tool refused in a run whose computer is not of that kind (or lacks the port): the words name the setting. */
export const needsKindWords = (tool: string, kind: CapabilityKind): string =>
  `${tool} needs ${kind === "embedded" ? "an" : "a"} ${kind} computer: set this agent's computer to ${kind} (Settings → Computers).`;

/** One answer of the run's computer: the value a script gets, the text a model reads, and the images beside it. */
export type ComputerAnswer = { readonly value: unknown; readonly text: string; readonly images: readonly ToolImage[] };

/** The run's computer as its tools reach it: its groups (its hello's), and one call per op (observe, act, screenshot,
 *  input.act, apps.list, apps.open, shell.run, processes.start, files.read, files.write, files.list, files.stat, wasm.run), which
 *  @parcha/agentrun-computer's surface answers the same for a per-step tool, a script and the claim's MCP endpoint. A
 *  refusal throws an error with a `kind` (stale, unsupported, ...) and the computer's words; an abort throws. */
export type ComputerPort = {
  readonly groups: readonly string[];
  call(op: string, args: unknown, signal?: AbortSignal): Promise<ComputerAnswer>;
};

/** The agent's hand-over of a desktop or a phone to the person, through the run's hold: ask opens it (what the person is
 *  to do, how both will know it is done, when it expires, ISO time) and resolves with its first answer, or expired. An
 *  abort of `signal` (a stop, a lost claim) rejects it. */
export type Handoff = {
  ask(request: { readonly instruction: string; readonly completion_condition: string; readonly expires_at: string }, signal?: AbortSignal): Promise<{ readonly outcome: "done" | "cancelled" | "expired" }>;
};

/** What a host tool does with the run's files and shell. */
export type Hands = {
  /** The longest one exec may run, in seconds: 600 locally and on a computer, 295 on Archil's exec. */
  readonly maxExecS: number;
  /** The absolute folder of the run's own files (its background logs), as the model names it, where the shell starts in
   *  another one: a run on a machine's own disk. Absent: one folder, which the tools call work/. */
  readonly filesAt?: string;
  stat(path: string): Promise<{ kind: "file" | "dir" | "link"; size: number; mtimeMs: number } | undefined>;
  read(path: string, range?: { offset?: number; length?: number }): Promise<Uint8Array>;
  /** Durable when it returns. */
  write(path: string, bytes: Uint8Array): Promise<void>;
  append(path: string, bytes: Uint8Array): Promise<void>;
  list(path: string): Promise<readonly { name: string; kind: "file" | "dir" | "link"; size: number }[]>;
  grep(pattern: string, path: string, options?: { glob?: string; ignoreCase?: boolean; maxMatches?: number }): Promise<string>;
  /** `command` run by the run's shell (`bash -c`, a fixed minimal env) in the run's folder, stdin /dev/null, for at most
   *  `timeoutS`: its exit code, or the signal that ended it, and whether the timeout did. An abort throws. */
  exec(command: string, options: { timeoutS: number; onOutput?: (chunk: { stream: "stdout" | "stderr"; data: string }) => void }, signal?: AbortSignal): Promise<ExecResult>;
  /** The attached computer's processes; absent with no computer, where the background tools are refused. */
  readonly processes?: Processes;
  /** A desktop, phone or embedded device's surface, absent when the run has no such computer. */
  readonly computer?: ComputerPort;
  /** A desktop's or a phone's hand-over to the person (the run's hold); absent where there is none. */
  readonly handoff?: Handoff;
};

/** A tool's answer: the text the model reads (and its images), with details for the run's timeline. A failure is an
 *  answer too: `error` holds its words, apart from the output, so what the call printed before it failed is kept. The
 *  host shows `[text, error, ...diagnostics' messages].join("\n\n")`. Only an abort throws. */
export type ToolAnswer = {
  readonly text: string;
  readonly error?: string;
  readonly images?: readonly ToolImage[];
  /** The answer as a value, for a script that called the tool (Codex's code mode, an MCP client's structuredContent):
   *  the computer's tools give the surface's value, its images' data left out (they travel in `images`). */
  readonly structured?: JsonValue;
  readonly details?: unknown;
  /** The background processes whose end `text` says (`<id>@<startedAt>`), kept with the call's result so the runner tells
   *  none of them again. The model never reads it. */
  readonly endsRead?: readonly string[];
  readonly isError?: boolean;
  readonly diagnostics?: readonly { readonly severity: "info" | "warn" | "error"; readonly code?: string; readonly message: string }[];
};

/** One call's world: the run's hands, the call's signal, where output streamed while it runs goes, and (passed through,
 *  unread by the kernel) the call's model, whose image limits a host's read may use. */
export type ToolCall = { readonly hands: Hands; readonly signal?: AbortSignal; output?(chunk: string): void; readonly model?: unknown };

/** An executor's failure as an answer: an abort (the call's signal aborted) throws; any other error is its words. */
export async function answerOf(call: ToolCall, run: () => Promise<ToolAnswer>): Promise<ToolAnswer> {
  try {
    return await run();
  } catch (error) {
    if (call.signal?.aborted) throw call.signal.reason ?? error;
    return { text: "", error: error instanceof Error ? error.message : String(error) };
  }
}

/** A host tool's run. */
export type Executor = (args: unknown, call: ToolCall) => Promise<ToolAnswer>;

/** What the host gives the registry, by tool name: read, write and edit, and bash's own run, which the registry bounds. */
export type HostExecutors = Readonly<Partial<Record<"read" | "write" | "edit" | "bash", Executor>>>;
