// The Workspace: the one way serve touches a run's files. One Workspace is scoped to ONE
// root folder and takes paths relative to it only (paths.ts). Two backends answer it: Local (a folder on this machine,
// local.ts) and, next, Archil (the owner's disk through its file API and serverless exec). Nothing on main uses it yet:
// the writers move onto it in one cutover.
//
// Rules every backend keeps:
// - Every write is durable on return: write, append, mkdir and remove return only once what they did would survive a
//   crash of the machine. write is atomic too: a reader, or a crash, sees the old file or the new one, never half.
// - A path is relative, normalized, and never leaves the root: an absolute path, "..", ".", an empty segment, a NUL or a
//   backslash is ESCAPE, and so is a symbolic link anywhere on the way, the last part included. Nothing is followed.
// - The port does not serialize. Two calls on one path race as two processes would; callers own their ordering (the
//   learning queue keeps one per agent, with git's update-ref compare-and-swap as its fence). A backend serializes only
//   what its service requires (Archil: an exec's checkout of the folder blocks writes, so execs run one at a time and
//   writes wait for them); callers' queues still own their own ordering.

import { inspect, type InspectOptions } from "node:util";
import type { MountSpec } from "@parcha/agentrun-computer";
import type { AttachableComputer, MountCheck, Processes } from "./attach.js";
import type { FolderStore } from "./synced-folder.js";

/** Why a workspace call failed. */
export type WorkspaceErrorCode =
  /** The path, or the program exec was asked to run, is not there. */
  | "NOT_FOUND"
  /** The path would leave the root: absolute, "..", a bad segment, or a symbolic link on the way. Nothing was touched. */
  | "ESCAPE"
  /** More than the call allows (a read past READ_MAX). */
  | "TOO_LARGE"
  /** The call ran past its deadline. exec reports its own deadline as `timedOut`, not as this. */
  | "TIMEOUT"
  /** The backend cannot answer: the root is gone, the disk is full or read-only, an I/O error. */
  | "UNAVAILABLE"
  /** The call is not allowed on what is there: a directory read as a file, a non-empty directory removed without
   *  `recursive`, a bad regex, or a method this backend does not have yet. */
  | "REFUSED"
  /** Something is in the way: a file where a directory has to be made. */
  | "EXISTS";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  /** The relative path the call was about, when there is one. */
  readonly path: string | undefined;
  /** What happened, naming no path, when the code's line (WORKSPACE_ERRORS) would say less or say wrong: what
   *  workspaceErrorWords gives after the code. */
  readonly words: string | undefined;
  /** An exec's whose command was followed to its end and whose folder was then not saved (attach.ts): what it answers
   *  when the save is good. An own field only where there is one, and enumerable, so it crosses the run's channel. It
   *  holds the command's output as written, so no print of the error shows it (`unprinted`). What reads the field, as
   *  JSON.stringify or a spread does, still has it. */
  declare readonly ran?: ExecResult;
  /** The fields no print of the error may show: each is an accessor, made so by the constructor, and by the run's channel
   *  on the side it hands the error to (run-channel.ts). */
  static readonly unprinted: readonly string[] = ["ran"];
  constructor(code: WorkspaceErrorCode, message: string, options?: { path?: string; cause?: unknown; words?: string; ran?: ExecResult }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "WorkspaceError";
    this.code = code;
    this.path = options?.path;
    this.words = options?.words;
    const ran = options?.ran;
    // An accessor, which no print reads: Node's crash report asks no error for its own print.
    if (ran !== undefined) Object.defineProperty(this, "ran", { get: () => ran, enumerable: true });
  }

  /** The error's own print (util.inspect): as Node prints any error, without `ran`. */
  [inspect.custom](_depth: number, options: InspectOptions): unknown {
    // Itself: Node prints it as it would have.
    if (this.ran === undefined) return this;
    const fields: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(this);
    delete fields.ran;
    // V8's own `stack` accessor reads nothing on a copy.
    fields.stack = { value: this.stack, writable: true, configurable: true };
    // The copy asks for no print of its own; an error among its causes still does.
    return inspect(Object.create(Object.getPrototypeOf(this), { ...fields, [inspect.custom]: { value: undefined } }), options);
  }
}

/** What an exec whose signal aborted rejects with: the signal's reason, or an AbortError. */
export const abortError = (signal: AbortSignal | undefined): unknown =>
  signal?.reason ?? new DOMException("This operation was aborted", "AbortError");

export const isWorkspaceError =(error: unknown, code?: WorkspaceErrorCode): error is WorkspaceError =>
  error instanceof WorkspaceError && (code === undefined || error.code === code);

/** Each code's one line, as the code's own words above say it, naming no path: what a person or a model reads after
 *  the code (workspaceErrorWords). */
export const WORKSPACE_ERRORS: Readonly<Record<WorkspaceErrorCode, string>> = {
  NOT_FOUND: "the path is not there",
  ESCAPE: "the path would leave the root: absolute, \"..\", a bad segment, or a symbolic link on the way",
  TOO_LARGE: "more than the call allows",
  TIMEOUT: "the call ran past its deadline",
  UNAVAILABLE: "the backend cannot answer: the root is gone, the disk is full or read-only, an I/O error",
  REFUSED: "the call is not allowed on what is there",
  EXISTS: "something is in the way: a file where a directory has to be made",
};

/** A failed call as words that name no path: a WorkspaceError's code and its own words, else its code's line ("ESCAPE:
 *  the path would leave the root: …"); undefined for any other error. */
export const workspaceErrorWords = (error: unknown): string | undefined =>
  isWorkspaceError(error) ? `${error.code}: ${error.words ?? WORKSPACE_ERRORS[error.code]}` : undefined;

/** One entry of a directory. Only files and directories are listed: a pipe or a socket is left out. A symbolic link is
 *  left out by a backend that can tell (Local); a backend that can't tell a link from a file (Archil's file API) lists
 *  it as a file, and reading it fails ESCAPE. `mtimeMs`: when it last changed, in milliseconds since the epoch, as
 *  Stat's. `unreadable`: a file this backend sees but cannot read (another user on this machine made it private), so a
 *  read of it is REFUSED; a backend with no such files (Archil's) never sets it. */
export type Entry = {
  readonly name: string;
  readonly kind: "file" | "dir";
  readonly size: number;
  readonly mtimeMs: number;
  readonly unreadable?: true;
};

/** What is at a path, never following it: a symbolic link is "link"; a pipe, a socket or a device is "other". A
 *  folder's size is 0, as list says. A backend that cannot tell a link from a file (a disk's file API) says "file". */
export type Stat = { readonly kind: "file" | "dir" | "link" | "other"; readonly size: number; readonly mtimeMs: number };

/** One line grep found. `line` counts from 1; `text` is the line, cut at GREP_LINE_MAX characters. */
export type GrepMatch = { readonly path: string; readonly line: number; readonly text: string };

/** What grep found, and whether it stopped early: at `max` matches, or at its time cap. */
export type GrepResult = { readonly matches: readonly GrepMatch[]; readonly truncated: false | "max" | "time" };

export type GrepOptions = {
  /** The file or directory searched, relative to the root (default: the whole root). */
  readonly path?: string;
  /** Only files whose path matches: `*`, `**` and `?`. A glob with no "/" is matched against the file's name, one with
   *  a "/" against its path from the root. */
  readonly glob?: string;
  /** The most matches returned (default and ceiling GREP_MAX). */
  readonly max?: number;
  /** How long it searches before it stops and returns what it has, truncated "time" (default and ceiling
   *  GREP_TIME_MS). The deadline holds whatever the regex does: the search is stopped, not asked. */
  readonly timeMs?: number;
  /** A folder, by its path from the root, never searched: nothing in it is read or counts toward `max`. A path whose
   *  names fold to its own (folded.ts foldedBelow: ".AGENTS./Skills" for ".agents/skills") is in it too. */
  readonly skip?: string;
};

export type ExecOptions = {
  /** The directory it runs in, relative to the root (default: the root). Checked as every path is. */
  readonly cwd?: string;
  /** The whole environment: nothing is inherited, so no HOME and no PATH unless they are here. */
  readonly env: Readonly<Record<string, string>>;
  /** Bytes for its stdin (default: none, stdin at end of file). */
  readonly stdin?: Uint8Array;
  /** The stdin holds a secret (a token's header): a Workspace never writes it where another client could read it, and
   *  refuses the exec (REFUSED) rather than stage it so. Local and computer execs feed stdin through a pipe; an Archil
   *  exec carries it in its line up to archil-exec.ts INLINE_STDIN_MAX bytes. */
  readonly secretStdin?: boolean;
  /** EXPERIMENTAL, an Archil exec alone: more folders of the workspace's disk mounted for this exec, at
   *  /mnt/archil/<name> (name: lowercase letters, never "work" or "out"; folder: a key from the disk's root), each held
   *  for the exec as the workspace's own folder is. Any other Workspace refuses an exec that names one. */
  readonly mounts?: Readonly<Record<string, string>>;
  /** EXPERIMENTAL, with `mounts` alone: how long the exec waits for another client's hold on each of those folders (in
   *  place of the workspace's own wait); past it the exec fails with nothing run. */
  readonly mountsQueueMs?: number;
  /** The deadline. At it, the whole process group is killed and `timedOut` is true. */
  readonly timeoutMs: number;
  /** The most bytes kept of stdout, and of stderr, each (default EXEC_OUTPUT_MAX). Past it the rest is read and
   *  dropped, and `truncated` is true. */
  readonly maxOutput?: number;
  /** Each piece of output as it comes, ALL of it, past maxOutput too (a caller can keep the end of a long output from
   *  it): the first maxOutput bytes of what it is given, joined per stream, are the result's stdout and stderr. A
   *  backend that cannot stream calls it once per stream, at the end, with everything. An error it throws is ignored. */
  readonly onOutput?: (chunk: { readonly stream: "stdout" | "stderr"; readonly data: Uint8Array }) => void;
  /** Ends the call: the whole process group is killed, and exec rejects with the signal's reason (an AbortError). A
   *  signal already aborted runs nothing. */
  readonly signal?: AbortSignal;
  /** "deny": the program reaches no network (a bash policy's shell, run-tools.ts). A backend that cannot
   *  enforce this refuses the call (REFUSED). Never retry the command with the network open. */
  readonly network?: "deny";
};

export type ExecResult = {
  readonly stdout: Uint8Array;
  readonly stderr: string;
  /** Its exit code, or null when a signal ended it (the deadline's kill included). */
  readonly code: number | null;
  /** The signal that ended it, in Node's naming ("SIGTERM", "SIGSEGV"), or null when it exited on its own. At the
   *  deadline (`timedOut`) it is whatever signal ended the program. */
  readonly signal: string | null;
  readonly timedOut: boolean;
  /** stdout or stderr went past `maxOutput`, and was cut. */
  readonly truncated: boolean;
  /** Bytes of output that never reached `onOutput`: a computer keeps the newest of each stream, and the program wrote
   *  past that before they were read. Absent when none were lost. */
  readonly lost?: number;
  /** What the computer's folder has to say after the command (a file not saved), shown after its output (noteLine). */
  readonly note?: string;
};

/** A note as a line of its own, behind a command's output. */
export const noteLine = (note: string): string => `\n[${note}]\n`;

/** The most bytes one read returns (a read asking for more, or of a bigger file with no `length`, is TOO_LARGE). */
export const READ_MAX = 64 * 1024 * 1024;
/** grep's default and its ceiling on matches. */
export const GREP_MAX = 1000;
/** How long one grep searches before it returns what it has (truncated "time"). */
export const GREP_TIME_MS = 10_000;
/** A file bigger than this is skipped by grep. */
export const GREP_FILE_MAX = 8 * 1024 * 1024;
/** The most characters of one matching line grep returns. */
export const GREP_LINE_MAX = 500;
/** exec's default cap on stdout, and on stderr, each. */
export const EXEC_OUTPUT_MAX = 16 * 1024 * 1024;

/** A run's folder: every path is relative to its root. */
export interface Workspace {
  readonly lastPack?: true;
  readonly packIncomplete?: boolean;
  /** A contiguous byte range for downloads, on a backend that can serve it in one request. */
  readStream?(path: string, offset: number, length: number): AsyncGenerator<Uint8Array>;
  /** The bytes of file `path`, or `length` of them from `offset` (a range past the end gives what is there). `signal`, the
   *  caller's (a tool call's): a read that waits for others (pieced.ts) is let go when it aborts. */
  read(path: string, range?: { readonly offset?: number; readonly length?: number; readonly signal?: AbortSignal }): Promise<Uint8Array>;
  /** File `path` replaced by `data` (a string is UTF-8), atomically and durably; its parent directories made. An
   *  existing file keeps its mode. */
  write(path: string, data: Uint8Array | string): Promise<void>;
  /** File `path` made with `data` only when nothing is at it, in one step: true when made, false when something (a file,
   *  a folder, a link) is already there, which is kept and never followed. Its parent directories made. Durable as
   *  write. The local Workspace links a temporary file in; an attached one moves it without overwrite; an Archil one
   *  makes a conditional PUT (If-None-Match: *). A Workspace that cannot make a file without the chance of replacing
   *  one leaves this out, so a caller that must never replace refuses there (save-once.ts). */
  writeNew?(path: string, data: Uint8Array | string): Promise<boolean>;
  /** `data` added at the end of file `path`, durably; the file and its parents made when absent. A backend may split
   *  a large append into several (a disk API that takes a bounded size per call), so a reader during it can see part
   *  of `data` at the end; once it returns, all of it is there, in order. */
  append(path: string, data: Uint8Array | string): Promise<void>;
  /** What is at `path`, never following it (a link as its last part is "link"; one on the way is ESCAPE), or undefined
   *  when nothing is there (a folder on the way not there, or a file in its place, included). "" is the root. */
  stat(path: string): Promise<Stat | undefined>;
  /** One file's entry as returned by list, including any unreadable flag. Absent for a directory or missing file.
   *  Optional for backends that can look up a file without listing its siblings. */
  fileEntry?(path: string): Promise<Entry | undefined>;
  /** The files and directories in directory `dir` ("" or "." for the root), sorted by name. */
  list(dir: string): Promise<Entry[]>;
  /** Optional, on a backend that lists a whole folder in one call a page (a disk's file API): everything under directory
   *  `dir` ("" for the root), files and folders, flat, a page at a time, each entry's `name` its path under `dir`, in the
   *  backend's key order (UTF-8 bytes), the paths after `after` alone when it is given. A backend may answer paths up to
   *  `after` too (one that ignores it); the caller passes them by. With `shallow`, `dir`'s own files and folders alone,
   *  in the same order, a folder where its name and "/" sorts. A list of a folder not there is empty. Without it, a
   *  whole folder is listed one folder at a time (run-files.ts listFiles). */
  listDeep?(dir: string, options?: { readonly after?: string; readonly shallow?: boolean }): AsyncIterable<readonly Entry[]>;
  /** Directory `dir` made, with its parents (mkdir -p); one already there is fine. */
  mkdir(dir: string): Promise<void>;
  /** Lines matching the regex `pattern` (JavaScript syntax), in files under `options.path`, binary files skipped. */
  grep(pattern: string, options?: GrepOptions): Promise<GrepResult>;
  /** `path` removed: a file, an empty directory, or with `recursive` a whole tree (a link inside it is removed, never
   *  followed). Absent is NOT_FOUND unless `force`. The root itself is never removed. */
  remove(path: string, options?: { readonly recursive?: boolean; readonly force?: boolean }): Promise<void>;
  /** `argv` run (a program and its arguments, not a shell line: bash is ["bash", "-lc", line]) in its own process
   *  group, stdin and stdout as bytes. Nothing it starts outlives it: when it exits, or at the deadline, the group is
   *  killed. A nonzero exit is a result, not an error; a program that is not there is NOT_FOUND. */
  exec(argv: readonly string[], options: ExecOptions): Promise<ExecResult>;
  /** Background programs: the computer's process calls, which the background tools make through the Workspace. With
   *  no computer attached, every call is REFUSED with cause "no-computer" (attach.ts NO_COMPUTER); the words a person
   *  reads are the background tool's. */
  readonly process: Processes;
  /** What a computer mounts at /workspace to hold this Workspace's folder: the caller puts it in the computer's spec. */
  mountSpec(): Promise<MountSpec>;
  /** This Workspace inside `computer`, once the computer's read-back shows it mounts mountSpec() at /workspace: file
   *  calls and exec go to its computerd client, and `process` is the computer's (attach.ts). */
  attach(computer: AttachableComputer, check: MountCheck): Promise<Workspace>;
  /** Where the runner keeps this Workspace's folder for a computer that holds it as a synced folder (Mode 2's disk:
   *  synced-folder.ts). Absent: its folder is never synced into a computer. */
  syncStore?(): FolderStore;
  /** The absolute path the run's model reaches this folder by, where a relative path of its is another folder's (the
   *  run's own files on a machine's own disk: machine-disk.ts). Absent: a relative path is this folder's. */
  readonly at?: string;
  /** This folder attached to a computer that mounts more than it (run-places.ts): what it mounts, and the folder the
   *  run starts in, each reached through the same computer. Absent where the computer holds this folder alone. */
  readonly around?: { readonly root: Workspace; readonly cwd: Workspace };
}

/** `path` of `work`, as the run's model is told it so that its own file tools find it there. */
export const toldPath = (work: Pick<Workspace, "at">, path: string): string => (work.at === undefined ? path : `${work.at}/${path}`);
