// Attach: a run's Workspace reached inside a computer (module D, the computer mount). The contract, as agreed:
//
// 1. The field is ComputerSpec.mount, one of:
//    - { kind: "bind", path: <absolute run folder on this host> }: the local Docker computer only; mode 1 refuses a
//      remote computer;
//    - { kind: "archil", disk, region, folder: "agents/<a>/runs/<r>/work", token }.
//    Every computer mounts at /workspace, the one path (HOME stays /work). An archil mount is always EXCLUSIVE. The
//    epoch comes from the computer's agentrun.run and agentrun.epoch labels, not from the mount.
// 2. THE TOKEN: D holds it and passes it only to the root helper, on fd 0. Never in argv, env, labels, a read-back or
//    an error. It is used once at mount, or at revoke, and then dropped.
// 3. USERS: computerd runs every program with no_new_privs and an empty capability set, so nothing inside computerd
//    can elevate. The computer's user for computerd is agentrun-tool, uid 2510, with NO sudo at all. D runs netlock,
//    mount, revoke and checkin as ROOT through the provider's own exec (as it starts init), never through computerd.
// 4. THE PER-CALL SYNC (rule of 11-08). D syncs, coalesced, before answering, after every call that can change the
//    folder:
//    - files.write, move, remove and mkdir;
//    - tar.push;
//    - exec.run;
//    - process.write and process.signal, and when a process is seen ended.
//    Coalesced means: await the sync in flight, then one more, shared by the waiters. A failed sync fails the call in
//    words. Reads (a bash_output read included) do not sync.
//    HOW: the helper gets one more verb, `serve`, started as root at mount. It stays resident, holds NO token, and
//    answers only "sync" on a unix socket (/run/agentrun, dir 0750 root:2510, socket 0660), returning sync's exit code.
//    D's wrapper calls it through computerd as 2510. That costs about one sync (69 ms measured live, one sample)
//    instead of a vendor exec round trip (estimated 200-400 ms) per call. A tool could also call the socket, which
//    only triggers a coalesced sync, which is harmless.
// 5. RELEASE AND TAKEOVER: checkin after a final sync at release. Takeover = destroy every other computer of the run
//    with a lower epoch FIRST (a failed destroy revokes nothing), then revoke (mount --force), then mount. Measured
//    live: a forced-off exclusive client's later writes still return success and are lost. That is the fence.
// 6. THE READ-BACK that attach expects: the computer ref, plus fuse.archil in /proc/self/mounts with source
//    <disk>:/<folder>, mounted at /workspace, exclusive, under this run's epoch.
// 7. ONCE ATTACHED: D exposes the computer's files, exec and process calls as computerd calls, and C's attached
//    Workspace delegates to them, so tools never know where they run.
// 8. THE HANDOFF to D: from #1845 (kept as reference): the helper (verbs, exit codes 0/1/2/3/4, the hidepid=2 gate
//    with a root remount first), the Dockerfile, the image builds, and the helper's tests and fake.
//
// The lead's notes (approved 11-08):
// 1. The per-call sync is for archil mounts only; a bind mount syncs nothing (the local disk is the server's).
// 2. The resident `serve` verb reads ONE fixed request byte and takes no arguments, holds no token, answers only
//    sync's exit code, coalesces, and exits when the mount is revoked or checked in. A test pins that any other input
//    is refused and nothing is executed. The socket and dir permissions are as written.
// 3. Pin archil 0.10.1 (the live-checked version) by sha256, not 0.10.0.
// 4. Takeover: destroy every lower-epoch computer first, then revoke, then mount; a failed destroy revokes nothing and
//    the attach fails in words.
//
// How C meets it here. A Workspace gives its MountSpec (`mountSpec()`): the caller puts it in ComputerSpec.mount, D
// mounts it, and `attach(computer)` checks D's read-back against it before it hands back the ATTACHED Workspace. That
// one delegates its file calls and exec to the computer's computerd client (D's ComputerClient), each relative path
// turned into /workspace/<path>, and passes the computer's process calls through (`process`, start's cwd and log taken
// relative to the run's folder): the background tools call those, through the Workspace. A Workspace with no computer
// refuses every process call with WorkspaceError REFUSED, cause NO_COMPUTER ("no-computer"); the words a person reads
// are the background tool's. Every computerd and mount type here is D's (@parcha/agentrun-computer), imported as a type,
// never copied; nothing of D runs here. What C needs to run of D (the read-back a mount gives, readBackOf; each
// provider's mounts) is passed in, and the cutover passes D's own.
//
// In the computer, the mount is the boundary: a path is still checked by the relative-path rule (no absolute path, no
// "..", no empty segment), and a read may follow a link inside /workspace, as the computer's own programs do; a call that
// changes the folder refuses a link on its way (ESCAPE) before it changes anything, as the local backend does. grep is
// not a computerd call: it runs through the Workspace the computer mounts (its folder, or the disk's own search),
// which is current because D syncs after every call that changes the folder.
//
// Durable on return, with a bind (lead, 11-08): a bind mount syncs nothing in the computer, so after each delegated
// file call that changes the folder (write, append, mkdir, remove) the local backend fsyncs the target and every
// folder from its own up to the root, on the host; a write's temporary file is synced before the move. A file the host
// cannot open (the computer's own private file, under another account) is synced by the computer itself, as its owner;
// if neither can, the call fails in words. exec's own writes are not covered, the same as with no computer.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type {
  ComputerClient, ComputerError, DaemonMethod, DaemonMethods, Empty, FileStat, MountReadBack, MountSpec, ProcessExit, ProcessListParams, ProcessListResult,
  ProcessReadParams, ProcessReadResult, ProcessSignalParams, ProcessSignalResult, ProcessStartParams, ProcessStartResult, ProcessWaitParams,
  ProcessWriteParams, Result, WORKSPACE,
} from "@parcha/agentrun-computer";
import { listProcesses } from "@parcha/agentrun-computer";
import { logLine } from "../print.js";
import { stderrLog } from "./computer-intervals.js";
import { readUntil } from "../paid-calls.js";
import { relativeSegments } from "./paths.js";
import type { RunPlaces } from "./run-places.js";
import {
  abortError, type Entry, EXEC_OUTPUT_MAX, type ExecOptions, type ExecResult, type GrepOptions, type GrepResult, READ_MAX, type Stat,
  type Workspace, WorkspaceError, type WorkspaceErrorCode,
} from "./workspace.js";

/** Where every computer mounts a run's folder: D's WORKSPACE, checked against its type, so a change there fails here.
 *  A machine whose own disk the run works on mounts nothing: its folders are where they are (machine-disk.ts). */
export const MOUNT_AT: typeof WORKSPACE = "/workspace";

/** What attach runs of D, passed in (the cutover passes D's own): the read-back a mount made as `spec` asks gives, and
 *  the claim's epoch it is read back under (D reads an Archil mount back with the computer's claim epoch; a bind takes
 *  none). `sync`: the claim made the computer a synced folder of the Workspace (resolve-computer.ts), so it reads back
 *  as one, under the epoch. `readBackOf` may answer as a promise: a run's own process (run-child.ts) hands its check to
 *  the runner's Workspace across the run channel, where a function is a handle whose call is answered later.
 *  `behind`: a synced folder's, told of each command answered early. */
export type MountCheck = { readonly readBackOf: (spec: MountSpec, epoch?: number) => MountReadBack | Promise<MountReadBack>; readonly epoch?: number; readonly sync?: true; readonly packed?: true; readonly behind?: Behind };

/** Told of each command answered before its end and the sync after it were seen: `wait` settles once both were, or once
 *  they are given up, and never fails. The run's end and park wait for it (synced-folder.ts earlyAnswers). */
export type Behind = (wait: () => Promise<void>) => unknown;

/** A computer call's options as a synced folder's client takes them (synced-folder.ts earlyAnswers): `landed` is told what
 *  the computer itself answered, and how many ms before, where the call's own answer still waits for the folder's sync
 *  once a command of the run was answered early. Never told in a run without such a command, but for a process.read that
 *  says its program ended: at once, in any folder (mount-archil.ts syncingClient). */
export type LandedOptions = { readonly signal?: AbortSignal; readonly landed?: (answer: Result<unknown>, sinceMs: number) => void; readonly keepAnswer?: true; readonly saveFailed?: AbortSignal };

/** Who asked for a read-back of a computer's mount (the provider's read of the machine), as its step mark says it
 *  (computer.provider_attach's `caller`, step-marks.ts): the run's tools' attach as part of the sandbox's start (`setup`),
 *  or at its first call (`attach_to`); the runner's folder that follows a sandbox made at the run's first call
 *  (`following`), or attached to an eager one (`attached_in`); the run's tools' attach of an eager one (`hands`); the
 *  attach of a sandbox made again in a lost one's place (`remake`). */
export type AttachCaller = "setup" | "attach_to" | "following" | "attached_in" | "hands" | "remake";

/** A read-back's options: `signal` cuts it (the claim's, so a provider that never answers holds no close); `caller` is
 *  who asked it (AttachCaller), for its mark alone. */
export type ReadBackOptions = { readonly signal?: AbortSignal; readonly caller?: AttachCaller };

/** A computer as attach takes it: its ref, its computerd client, and D's read-back of what it mounts at /workspace (the
 *  provider's read of the machine; ReadBackOptions). */
export interface AttachableComputer {
  readonly id: string;
  readonly client: ComputerClient;
  readBack(options?: ReadBackOptions): Promise<Result<MountReadBack>>;
}

/** A computer's background processes, computerd's process calls: what the background tools call, through the
 *  Workspace. With a computer, start's `cwd` and `log` are taken relative to the run's folder. */
export interface Processes {
  start(params: ProcessStartParams): Promise<Result<ProcessStartResult>>;
  read(params: ProcessReadParams): Promise<Result<ProcessReadResult>>;
  write(params: ProcessWriteParams): Promise<Result<Empty>>;
  signal(params: ProcessSignalParams): Promise<Result<ProcessSignalResult>>;
  wait(params: ProcessWaitParams): Promise<Result<ProcessExit>>;
  list(params: ProcessListParams): Promise<Result<ProcessListResult>>;
}

/** The cause of the REFUSED every background call gets on a Workspace with no computer. */
export const NO_COMPUTER = "no-computer";
const refuseBackground = async (): Promise<never> => {
  throw new WorkspaceError("REFUSED", "this workspace has no computer, and background programs run on one", { cause: NO_COMPUTER });
};
/** The background surface of a Workspace with no computer: every call is REFUSED, cause NO_COMPUTER. */
export const noProcesses: Processes = {
  start: refuseBackground, read: refuseBackground, write: refuseBackground, signal: refuseBackground, wait: refuseBackground, list: refuseBackground,
};

/** The most bytes one computerd read or write call moves (its MAX_CHUNK_BYTES). */
export const COMPUTER_CHUNK = 512 * 1024;
/** How many times a read of more than one chunk starts again when the file changed under it. */
const READ_ATTEMPTS = 3;
/** How long the computer's own sync of a file the host cannot open may take. */
const SYNC_TIMEOUT_MS = 60_000;
/** How long one process.read of exec's output waits for bytes or the end (computerd's MAX_READ_WAIT_MS is the most). */
const EXEC_READ_WAIT_MS = 10_000;
/** How long exec waits for the process's exit once both its streams have ended. */
const EXEC_EXIT_WAIT_MS = 10_000;
/** How long after its deadline exec waits for the process's end, and the folder's sync after it, before it answers timed
 *  out without them (LIST_MS more at most, to ask when the process ended). */
const EXEC_LATE_MS = 5_000;
/** How long the wait behind an early answer goes on for the process's end and the folder's sync after it. */
const END_WAIT_MS = 120_000;
/** Runs work outside the tool call that asks for it: a computer call made there is not written on the call's row, and
 *  never has a new computer started in place of a lost one. */
const outsideCall = AsyncLocalStorage.snapshot();
/** The folder that keeps the whole output of commands whose answers are cut (pi-env.ts), in the run's folder. In a copied
 *  folder where a command was answered early, an append to a file of it answers once the computer has the bytes, and the
 *  folder's sync goes on behind it: the run's end and park wait for that sync (synced-folder.ts earlyAnswers). Any other
 *  append waits for it itself. */
export const OUTPUT_DIR = ".agentrun/output";
/** The mark of a step whose failure nobody reads (readUntil). */
const UNREAD = AbortSignal.abort();
/** How long exec waits for the computer's word on when a process ended. */
const LIST_MS = 5_000;
/** What exec's answer says when it goes out before the program's end was seen: the computer did not say it ended, or it
 *  did and only the folder's sync is still open. */
const END_NOT_CONFIRMED = "The command passed its limit and was told to stop; the computer has not confirmed that it ended or that its files were saved.";
const SAVE_NOT_CONFIRMED = "The computer has not confirmed that its files were saved.";

const CODES: Record<string, WorkspaceErrorCode> = {
  not_found: "NOT_FOUND", exists: "EXISTS", limit: "TOO_LARGE", timeout: "TIMEOUT",
  invalid: "REFUSED", denied: "REFUSED", unsupported: "REFUSED", is_dir: "REFUSED", not_dir: "REFUSED",
};

/** A computer call's error as a WorkspaceError (one D did not name is UNAVAILABLE). */
const failureOf = (error: ComputerError, path: string, ran?: ExecResult): WorkspaceError =>
  new WorkspaceError(CODES[error.code] ?? "UNAVAILABLE", `${JSON.stringify(path === "" ? "." : path)}: ${error.message}`, { path, ...(ran === undefined ? {} : { ran }) });

/** A computer call's value, or its error thrown (failureOf). */
async function value<T>(call: Promise<Result<T>>, path: string): Promise<T> {
  const result = await call;
  if (result.ok) return result.value;
  throw failureOf(result.error, path);
}

const bytesOf = (data: Uint8Array | string): Uint8Array => (typeof data === "string" ? Buffer.from(data, "utf8") : data);
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
const chunks = (bytes: Uint8Array): Uint8Array[] => {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += COMPUTER_CHUNK) out.push(bytes.subarray(at, at + COMPUTER_CHUNK));
  return out.length === 0 ? [bytes] : out;
};

/** Where a failure behind an answer is said when nobody named a log for it. */
const RUNNERS_LOG: { readonly runId?: string; readonly log: (line: string) => void } = { log: stderrLog };

/**
 * The attached Workspace: `base` (the run's folder, as the computer mounts it) reached inside `computer`. File calls
 * and exec go to its computerd client at /workspace/<path>; grep goes to `base`; `process` is the computer's.
 * attach() checks the mount before it makes one of these. `synced(path)`, when given, runs after each file call that
 * changed `path` (write, append, mkdir, remove): a bind mount's backend makes the change durable on the host there,
 * since nothing in the computer syncs a bind. With "file" it syncs only that file's bytes (a write's temporary file,
 * before the move). When it answers false, the host could not open the entry (another account's private file, as
 * the computer's own can be): the computer then syncs it itself, as its owner (`sync <path>`, exec.run), and a call
 * whose change cannot be made durable either way fails in words, never silently. A command past its limit answers
 * whether or not its end and the sync after it are seen, and `late.log` gets one line when the wait for them behind that
 * answer fails, naming `late.runId`, or the computer's id without one; on the runner's own log where neither `late` nor
 * `copied` is given. `copied`, when given (`late` too, unless that is),
 * says that the folder is a copy the run syncs once more before its end or park is written: `copied.behind` is told of
 * that wait before the answer goes out. `root`: the absolute folder in the computer the paths are
 * under, MOUNT_AT unless given; `logs`: the one a background process's log is under, `root` unless given.
 * `around`: the computer mounts more than this folder, which is then `places.run`; the rest is the Workspace's `around`.
 * `durable`: a write there is, once the computer answered it. Otherwise the computer syncs the file itself.
 */
export function attachedWorkspace(base: Pick<Workspace, "grep" | "mountSpec">, computer: Pick<AttachableComputer, "id" | "client">, options: { readonly root?: string; readonly logs?: string; readonly around?: { readonly places: RunPlaces; readonly durable: boolean }; readonly synced?: (path: string, only?: "file") => Promise<boolean>; readonly copied?: { readonly runId?: string; readonly log: (line: string) => void; readonly behind?: Behind }; readonly late?: { readonly runId?: string; readonly log: (line: string) => void } } = {}): Workspace {
  const call = <M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: LandedOptions): Promise<Result<DaemonMethods[M]["result"]>> => (options === undefined ? computer.client.call(method, params) : computer.client.call(method, params, options));
  /** What the computer's list says of process `id`: whether it ended, whether it ran for less than `ms` by the
   *  computer's own clock, and how it ended. No answer within LIST_MS, or a list without it: neither, and why is not read. */
  const listedEnd = async (id: string, ms: number): Promise<{ ended: boolean; within: boolean; exitCode?: number | null; signal?: string | null }> => {
    const signal = AbortSignal.timeout(LIST_MS);
    // The wait ends here too: a client may not heed the signal.
    const cut = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
    const listed = await Promise.race([readUntil(UNREAD, () => listProcesses(computer.client, { signal })).catch(() => undefined), cut]);
    const one = listed?.ok ? listed.value.find((process) => process.id === id) : undefined;
    if (one === undefined || one.endedAt === null) return { ended: false, within: false };
    return { ended: true, within: one.endedAt - one.startedAt < ms, exitCode: one.exitCode, signal: one.signal };
  };
  const { copied, late = copied ?? RUNNERS_LOG, root = options.around?.places.run ?? MOUNT_AT } = options;
  const { around } = options;
  const beside = (at: string): Workspace => attachedWorkspace({ mountSpec: () => base.mountSpec(), grep: async () => { throw new WorkspaceError("REFUSED", "this server searches the run's own folder alone: search the rest with bash (grep or rg)"); } }, computer, { root: at, logs: root, late, synced: async () => around!.durable });
  /** `call`, for a step that may still wait once what it is part of was answered (`unread`, aborted then). */
  const callUntil = (unread: AbortSignal): typeof call => (method, params, asked) => readUntil(unread, () => call(method, params, asked));
  /** `call`, for a step whose failure is dropped. */
  const unread = callUntil(UNREAD);
  /** One log line for what failed behind an answer that had gone out. */
  const say = (event: string, code: string): void => {
    try {
      late?.log(logLine(event, { ...(late.runId === undefined ? { computer: computer.id } : { run: late.runId }), code, level: "warn" }));
    } catch { /* the log's own error: nobody waits for this */ }
  };
  /** The files of OUTPUT_DIR the computer has and the folder's sync has not answered for, by path. */
  const unsynced = new Map<string, Promise<unknown>>();
  /** Appends `data` to a file of OUTPUT_DIR: answers once the computer has it. */
  const appendKept = async (rel: string, abs: string, data: string): Promise<void> => {
    let landed: LandedOptions["landed"];
    const there = new Promise<{ answer: Result<unknown> }>((resolve) => { landed = (answer) => resolve({ answer }); });
    const answered = new AbortController();
    const wrote = callUntil(answered.signal)("files.write", { path: abs, data, append: true, parents: true }, { landed });
    const first = await Promise.race([value(wrote, rel).then(() => undefined), there]);
    if (first === undefined) return;
    await value(Promise.resolve(first.answer), rel);
    answered.abort();
    const over = Promise.all([unsynced.get(rel), wrote.then((result) => (result.ok ? undefined : say("command_output_sync_failed", result.error.code)), () => say("command_output_sync_failed", "failed"))]).then(() => {
      if (unsynced.get(rel) === over) unsynced.delete(rel);
    });
    unsynced.set(rel, over);
  };
  /** Behind an answer that went out before process `id`'s end was seen: waits for that end, so that the folder is synced
   *  after it, at most END_WAIT_MS; the sync after an end that came has no bound here, as in a call that waits for it.
   *  Never throws and never keeps this process running; what fails is one log line. */
  const waitBehind = async (id: string): Promise<void> => {
    const over = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    // The wait ends here too: a client may not heed the signal.
    const bound = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => void listedEnd(id, 0).then(({ ended }) => {
        // Ended: only the sync after it is still open.
        if (ended) return;
        resolve("timeout");
        over.abort();
      }), END_WAIT_MS);
      timer.unref();
    });
    const failure = async (): Promise<string | undefined> => {
      try {
        const ended = await computer.client.call("process.wait", { id, timeoutMs: END_WAIT_MS }, { signal: over.signal });
        if (!ended.ok) return ended.error.code;
        return ended.value.running ? "timeout" : undefined;
      } catch {
        return "failed";
      }
    };
    const code = await Promise.race([failure(), bound]);
    clearTimeout(timer);
    if (code === undefined) return;
    say("command_end_sync_failed", code);
  };
  const synced = async (rel: string, only?: "file"): Promise<void> => {
    if (options.synced === undefined || (await options.synced(rel, only))) return;
    const ran = await call("exec.run", { argv: ["sync", `${root}/${rel}`], timeoutMs: SYNC_TIMEOUT_MS });
    if (!ran.ok || ran.value.exitCode !== 0) {
      const why = ran.ok ? `sync exited ${ran.value.timedOut ? "at its deadline" : ran.value.exitCode}` : ran.error.message;
      throw new WorkspaceError("UNAVAILABLE", `${JSON.stringify(rel)} could not be made durable: this host cannot open it, and the computer's own sync failed (${why})`, { path: rel });
    }
  };
  const at = (path: string): { rel: string; abs: string; segments: string[] } => {
    const segments = relativeSegments(path);
    const rel = segments.join("/");
    return { rel, abs: rel === "" ? root : `${root}/${rel}`, segments };
  };
  const below = (path: string, what: string): { rel: string; abs: string; segments: string[] } => {
    const where = at(path);
    if (where.segments.length === 0) throw new WorkspaceError("REFUSED", `the workspace's root is a directory, not ${what}`, { path: "" });
    return where;
  };
  /** What is at `abs`, never following a link there; undefined when nothing is. */
  const statOf = async (abs: string, rel: string): Promise<FileStat | undefined> => {
    const result = await call("files.stat", { path: abs, follow: false });
    if (result.ok) return result.value;
    if (result.error.code === "not_found") return undefined;
    return value(Promise.resolve(result), rel);
  };
  const noLink = (stat: FileStat | undefined, rel: string): void => {
    if (stat?.type === "symlink") throw new WorkspaceError("ESCAPE", `${JSON.stringify(rel)} is a symbolic link, and a workspace follows none`, { path: rel });
  };
  /** Each folder on the way to the first `count` segments, in the computer, is not a link (ESCAPE otherwise): a call
   *  that changes the folder is refused before it changes anything, as a bind's host sync would refuse it after. A
   *  folder not there yet ends the walk (the call makes it). Reads follow links inside the computer, its mount the
   *  boundary. */
  const noLinkOnTheWay = async (segments: readonly string[], count: number, rel: string): Promise<void> => {
    for (let i = 1; i <= count; i++) {
      const part = segments.slice(0, i).join("/");
      const stat = await statOf(`${root}/${part}`, rel);
      if (stat === undefined) return;
      if (stat.type === "symlink") throw new WorkspaceError("ESCAPE", `${JSON.stringify(part)} is a symbolic link, and a workspace follows none`, { path: rel });
      if (stat.type !== "dir") return;
    }
  };

  /** `bytes` in a temporary file beside the file at `segments`, durable, its path in the computer; removed on a
   *  failure. computerd replaces a file in place: the bytes go to a temporary file beside it, which a move puts in its
   *  place. Replacing a file (`mode` its kept mode), the temporary file is its owner's alone (0600), readable and
   *  writable, while every chunk goes in and while a bind syncs its bytes on the host: a private file's new bytes are
   *  never readable by others on the way, a read-only file takes every chunk, and a write-only one can still be synced.
   *  Then a write of no bytes at its end sets the target's mode (computerd opens, sets the mode, then writes), and the
   *  move puts it in place, so the name never points at bytes a crash could lose. */
  const tempOf = async (segments: readonly string[], rel: string, bytes: Uint8Array, mode: number | undefined): Promise<string> => {
    const tempRel = [...segments.slice(0, -1), `.workspace-${randomBytes(8).toString("hex")}.tmp`].join("/");
    const temp = `${root}/${tempRel}`;
    try {
      let written = 0;
      for (const [i, part] of chunks(bytes).entries()) {
        await value(i === 0
          ? call("files.write", { path: temp, data: base64(part), parents: true, ...(mode === undefined ? {} : { mode: 0o600 }) })
          : call("files.write", { path: temp, data: base64(part), append: true }), rel);
        written += part.length;
      }
      await synced(tempRel, "file");
      if (mode !== undefined && mode !== 0o600) await value(call("files.write", { path: temp, data: "", offset: written, mode }), rel);
    } catch (error) {
      await unread("files.remove", { path: temp }).catch(() => undefined);
      throw error;
    }
    return temp;
  };

  const processes: Processes = {
    start: async (params) => {
      const log = params.log === undefined ? {} : { log: `${options.logs ?? root}/${below(params.log, "a log file").rel}` };
      return call("process.start", { ...params, cwd: at(params.cwd ?? "").abs, ...log });
    },
    read: (params) => call("process.read", params),
    write: (params) => call("process.write", params),
    signal: (params) => call("process.signal", params),
    wait: (params) => call("process.wait", params),
    list: (params) => call("process.list", params),
  };

  return {
    process: processes,

    async read(path, range) {
      const { rel, abs } = below(path, "a file");
      const offset = range?.offset ?? 0;
      const length = range?.length;
      if (!Number.isSafeInteger(offset) || offset < 0 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) {
        throw new WorkspaceError("REFUSED", "a read's offset and length are whole numbers, 0 or more", { path: rel });
      }
      if (length !== undefined && length > READ_MAX) throw new WorkspaceError("TOO_LARGE", `a read returns at most ${READ_MAX} bytes`, { path: rel });
      // One computerd read is one version of the file. A read of more chunks than one checks the file's size and time
      // before and after, and starts again when a write replaced it in between, so it never joins two versions. The
      // limit: computerd's stat has no inode or ctime, so a replacement of the same size within the same millisecond
      // of mtime goes unseen.
      for (let attempt = 1; ; attempt++) {
        const before = await statOf(abs, rel);
        noLink(before, rel);
        // What is there is checked before any chunk, so a read of no bytes still says a missing path or a folder.
        if (before === undefined) throw new WorkspaceError("NOT_FOUND", `${JSON.stringify(rel)} is not there`, { path: rel });
        if (before.type !== "file") throw new WorkspaceError("REFUSED", `${JSON.stringify(rel)} is ${before.type === "dir" ? "a directory" : "not a file"}`, { path: rel });
        const parts: Uint8Array[] = [];
        let got = 0;
        let calls = 0;
        for (let next = offset; ;) {
          const want = length === undefined ? COMPUTER_CHUNK : Math.min(COMPUTER_CHUNK, length - got);
          if (want === 0) break;
          const chunk = await value(call("files.read", { path: abs, offset: next, length: want }), rel);
          calls++;
          if (length === undefined && chunk.size - offset > READ_MAX) throw new WorkspaceError("TOO_LARGE", `${JSON.stringify(rel)} is ${chunk.size} bytes; a read returns at most ${READ_MAX} (read it in ranges)`, { path: rel });
          const data = Buffer.from(chunk.data, "base64");
          parts.push(data);
          got += data.length;
          next += data.length;
          if (chunk.eof || data.length === 0) break;
        }
        if (calls <= 1) return Buffer.concat(parts);
        const after = await statOf(abs, rel);
        if (after !== undefined && before !== undefined && after.size === before.size && after.mtimeMs === before.mtimeMs) return Buffer.concat(parts);
        if (attempt === READ_ATTEMPTS) throw new WorkspaceError("UNAVAILABLE", `${JSON.stringify(rel)} kept changing while it was read (${READ_ATTEMPTS} tries)`, { path: rel });
      }
    },

    async write(path, data) {
      const { rel, abs, segments } = below(path, "a file");
      const bytes = bytesOf(data);
      await noLinkOnTheWay(segments, segments.length - 1, rel);
      const existing = await statOf(abs, rel);
      noLink(existing, rel);
      if (existing !== undefined && existing.type !== "file") throw new WorkspaceError("REFUSED", `${JSON.stringify(rel)} is not a file`, { path: rel });
      const temp = await tempOf(segments, rel, bytes, existing === undefined ? undefined : existing.mode & 0o777);
      try {
        await value(call("files.move", { from: temp, to: abs, overwrite: true }), rel);
      } catch (error) {
        await unread("files.remove", { path: temp }).catch(() => undefined);
        throw error;
      }
      await synced(rel);
    },

    async writeNew(path, data) {
      const { rel, abs, segments } = below(path, "a file");
      const bytes = bytesOf(data);
      await noLinkOnTheWay(segments, segments.length - 1, rel);
      // Whatever is at the path (a file, a folder, a link) is kept, and a link there is never followed.
      if ((await statOf(abs, rel)) !== undefined) return false;
      const temp = await tempOf(segments, rel, bytes, undefined);
      // A move without overwrite never replaces (computerd renames with RENAME_NOREPLACE, or links a file where it
      // cannot): a file that lands at the path after the check answers "exists", and is kept.
      const moved = await call("files.move", { from: temp, to: abs }).catch(async (error: unknown) => {
        await unread("files.remove", { path: temp }).catch(() => undefined);
        throw error;
      });
      if (!moved.ok) {
        await unread("files.remove", { path: temp }).catch(() => undefined);
        if (moved.error.code === "exists") return false;
        await value(Promise.resolve(moved), rel);
      }
      await synced(rel);
      return true;
    },

    async append(path, data) {
      const { rel, abs, segments } = below(path, "a file");
      await noLinkOnTheWay(segments, segments.length - 1, rel);
      noLink(await statOf(abs, rel), rel);
      for (const part of chunks(bytesOf(data))) {
        if (copied !== undefined && rel.startsWith(`${OUTPUT_DIR}/`)) await appendKept(rel, abs, base64(part));
        else await value(call("files.write", { path: abs, data: base64(part), append: true, parents: true }), rel);
      }
      await synced(rel);
    },

    async stat(path): Promise<Stat | undefined> {
      const { rel, abs, segments } = at(path);
      // A link on the way is ESCAPE, as the local backend's walk says; a folder on the way not there ends the walk.
      await noLinkOnTheWay(segments, segments.length - 1, rel);
      const result = await call("files.stat", { path: abs, follow: false });
      if (!result.ok) {
        // Nothing there, or a file in the place of a folder on the way: nothing is at the path.
        if (result.error.code === "not_found" || result.error.code === "not_dir") return undefined;
        return value(Promise.resolve(result), rel);
      }
      const { type, size, mtimeMs } = result.value;
      return { kind: type === "symlink" ? "link" : type === "dir" ? "dir" : type === "file" ? "file" : "other", size: type === "dir" ? 0 : size, mtimeMs };
    },

    async list(dir) {
      const { rel, abs } = at(dir);
      const entries: Entry[] = [];
      for (let offset = 0; ;) {
        const page = await value(call("files.list", { path: abs, depth: 1, offset }), rel);
        for (const entry of page.entries) {
          const name = entry.path.slice(entry.path.lastIndexOf("/") + 1);
          if (entry.type === "file") entries.push({ name, kind: "file", size: entry.size, mtimeMs: entry.mtimeMs });
          else if (entry.type === "dir") entries.push({ name, kind: "dir", size: 0, mtimeMs: entry.mtimeMs });
        }
        if (!page.truncated || page.entries.length === 0) break;
        offset += page.entries.length;
      }
      return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },

    async mkdir(dir) {
      const { rel, abs, segments } = at(dir);
      if (segments.length === 0) return;
      await noLinkOnTheWay(segments, segments.length, rel);
      await value(call("files.mkdir", { path: abs, parents: true }), rel);
      await synced(rel);
    },

    async grep(pattern: string, options?: GrepOptions): Promise<GrepResult> {
      // The folder's copy is searched, so a search of a file of OUTPUT_DIR, or of a folder it is in, waits for its sync.
      const under = options?.path;
      if (under !== undefined) await Promise.all([...unsynced].filter(([rel]) => rel === under || rel.startsWith(`${under}/`)).map(([, over]) => over));
      return base.grep(pattern, options);
    },

    async remove(path, options = {}) {
      const where = at(path);
      if (where.segments.length === 0) throw new WorkspaceError("REFUSED", "the workspace's root is never removed", { path: "" });
      await noLinkOnTheWay(where.segments, where.segments.length - 1, where.rel);
      const existing = await statOf(where.abs, where.rel);
      if (existing === undefined) {
        if (options.force) return;
        throw new WorkspaceError("NOT_FOUND", `${JSON.stringify(where.rel)} is not there`, { path: where.rel });
      }
      noLink(existing, where.rel);
      await value(call("files.remove", { path: where.abs, ...(options.recursive ? { recursive: true } : {}) }), where.rel);
      await synced(where.rel);
    },

    // exec is a computerd process, not exec.run: exec.run keeps the head of each stream (360 KB at most) and answers
    // once, at its end, where a caller (bash) needs the output as it comes and the end of a long one. The process is
    // read as it comes (process.read, each stream from its own offset), every byte given to onOutput and the first
    // maxOutput of each kept; at the deadline or an abort it is sent KILL (computerd's guard then ends everything it
    // started), and once it ends its guard kills whatever it left, so nothing it started outlives it. `stdin`: the process
    // starts with its stdin open, and the bytes go by process.write, in chunks, its stdin closed after the last, so they
    // are never in its argv or the environment it starts with (a checkout's token, pr-checkout.ts, which then puts it in
    // the environment of its fetch's git calls alone). A program that ends without reading them answers as it ended: a
    // write it no longer takes is not the call's failure, as a closed pipe's is not.
    async exec(argv: readonly string[], options: ExecOptions): Promise<ExecResult> {
      if (options.network !== undefined) throw new WorkspaceError("REFUSED", "a command in a computer has the computer's own network: its exec takes no network of its own, and nothing ran");
      if (options.mounts !== undefined && Object.keys(options.mounts).length > 0) throw new WorkspaceError("REFUSED", "a command in a computer sees the computer's own mounts: its exec mounts no other folder, and nothing ran");
      const { timeoutMs, signal } = options;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new WorkspaceError("REFUSED", "exec's timeoutMs is a number above 0");
      const cap = options.maxOutput ?? EXEC_OUTPUT_MAX;
      if (!Number.isSafeInteger(cap) || cap < 0) throw new WorkspaceError("REFUSED", "exec's maxOutput is a whole number, 0 or more");
      if (signal?.aborted) throw abortError(signal);
      const { abs, rel } = at(options.cwd ?? "");
      const { stdin } = options;
      const over = new AbortController();
      const step = callUntil(over.signal);
      // A step of the command whose folder was not saved after it (D's syncingClient) still did its work: it is asked for
      // its own answer (keepAnswer), the command is followed to its end, and the first such failure is thrown then, with
      // what the command printed and how it ended (WorkspaceError.ran). The call fails for that save whatever another
      // would answer, so from then no step asks for one or waits for one (saveFailed).
      let unsaved: ComputerError | undefined;
      const saveFailed = new AbortController();
      const commandStep = async <M extends "process.start" | "process.read" | "process.wait">(method: M, params: DaemonMethods[M]["params"], options?: LandedOptions): Promise<DaemonMethods[M]["result"]> => {
        // A signal of the call's own, as claimCutClient gives: what listens for it never piles up on the command's.
        const result = await step(method, params, { ...options, keepAnswer: true, saveFailed: AbortSignal.any([saveFailed.signal]) });
        if (result.ok) return result.value;
        if (result.error.answer === undefined) throw failureOf(result.error, rel);
        unsaved ??= result.error;
        saveFailed.abort();
        return result.error.answer as DaemonMethods[M]["result"];
      };
      // Once the process is sent KILL, a failed write of its input is dropped (feed).
      const killSent = new AbortController();
      // The start's own answer waits for the folder's sync. In a copied folder where a command was answered early that may
      // take minutes, with the program running: its id and its age come first then (LandedOptions), and its limit counts
      // from its start. The start's answer is waited for with the output below, so a sync that failed still fails the call.
      let landed: LandedOptions["landed"];
      const first = new Promise<{ id: string; sinceMs: number }>((resolve) => { landed = (started, sinceMs) => { if (started.ok) resolve({ id: (started.value as ProcessStartResult).id, sinceMs }); }; });
      const started = { argv: [...argv], cwd: abs, env: { ...options.env }, ...(stdin !== undefined ? { stdin: true } : {}) };
      const asked = copied === undefined ? undefined : { landed };
      // A program with input to write fails at its start as it did: following it on would end it at the first write its
      // save fails, and a command that did not end has no output or exit code to hand on.
      const start: Promise<ProcessStartResult> = stdin === undefined ? commandStep("process.start", started, asked) : value(step("process.start", started, asked), rel);
      const { id, sinceMs } = await Promise.race([start.then((program) => ({ id: program.id, sinceMs: undefined })), first]);
      const feed = async (bytes: Uint8Array): Promise<void> => {
        const parts = chunks(bytes);
        for (const [i, part] of parts.entries()) {
          const wrote = await callUntil(killSent.signal)("process.write", { id, data: base64(part), ...(i === parts.length - 1 ? { close: true } : {}) });
          if (wrote.ok) continue;
          // computerd answers invalid once the program closed its stdin or ended (EPIPE, EIO, a closed file, "has ended",
          // "stdin is closed"): the program answers as it ended. Its catch-all for any other error of the write is
          // invalid too, answered before it closes the stdin a last write asks to close, so the stdin is closed now (its
          // answer not read: an ended program's is invalid as well), and a program still reading sees its input end and
          // answers at once, not at the call's deadline. A write it did not read in time (timeout), a lost connection or
          // any other failure fails the call, which kills the process (the catch below); after this call's own deadline
          // or abort, that answer stands instead.
          if (timedOut || aborted) return;
          if (wrote.error.code === "invalid") {
            await unread("process.write", { id, close: true }).catch(() => undefined);
            return;
          }
          throw new WorkspaceError(CODES[wrote.error.code] ?? "UNAVAILABLE", `${JSON.stringify(rel === "" ? "." : rel)}: the program's input could not be written: ${wrote.error.message}`, { path: rel });
        }
      };
      let timedOut = false;
      let aborted = false;
      let truncated = false;
      let lost = 0;
      const kill = (): void => {
        killSent.abort();
        void unread("process.signal", { id, signal: "KILL" }).catch(() => undefined);
      };
      // The calls that end the process and see it ended answer once the folder is synced, which may take minutes, and a
      // computer may not say the end at all. So EXEC_LATE_MS after the deadline the answer goes without them, with what the
      // program wrote: the KILL and the sync go on behind it (waitBehind).
      let answered = false;
      // What the computer said, before the answer went without it, of the process's end.
      let listed: Awaited<ReturnType<typeof listedEnd>> = { ended: false, within: false };
      let giveUp = (): void => {};
      const late = new Promise<undefined>((resolve) => { giveUp = () => resolve(undefined); });
      const orLate = <T>(work: Promise<T>): Promise<T | undefined> => Promise.race([work, late]);
      // What each stream held at the deadline, asked before the KILL: the last page, which says the process ended, may
      // hold output from before the deadline, and answers only after the sync.
      const atDeadline: { stream: "stdout" | "stderr"; page: ProcessReadResult }[] = [];
      let lateTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        for (const stream of ["stdout", "stderr"] as const) {
          unread("process.read", { id, stream, offset: read[stream], waitMs: 0 }).then((page) => { if (page.ok) atDeadline.push({ stream, page: page.value }); }, () => undefined);
        }
        kill();
        lateTimer = setTimeout(() => void listedEnd(id, timeoutMs).then((said) => {
          listed = said;
          giveUp();
        }), EXEC_LATE_MS);
      }, sinceMs === undefined ? timeoutMs : Math.max(1, timeoutMs - sinceMs));
      const onAbort = (): void => { aborted = true; kill(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      // Aborted while the start's word was on its way.
      if (sinceMs !== undefined && signal?.aborted) onAbort();
      const kept = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const read = { stdout: 0, stderr: 0 };
      const have = { stdout: 0, stderr: 0 };
      const whole = { stdout: false, stderr: false };
      // Each stream's last page as the computer answered it, while the read it is the answer of still waits for the sync.
      const last: { stdout?: ProcessReadResult; stderr?: ProcessReadResult } = {};
      const take = (stream: "stdout" | "stderr", page: ProcessReadResult): void => {
        // A page asked at the deadline may start before what was read since.
        const all = Buffer.from(page.data, "base64");
        const from = page.nextOffset - all.length;
        const data = all.subarray(Math.min(all.length, Math.max(0, read[stream] - from)));
        if (page.dropped > 0) {
          truncated = true;
          lost += Math.max(0, from - read[stream]);
        }
        if (data.length > 0) {
          if (options.onOutput) {
            try { options.onOutput({ stream, data }); } catch { /* the caller's callback; its error is not the call's */ }
          }
          const room = cap - have[stream];
          if (data.length > room) truncated = true;
          if (room > 0) {
            const part = data.length > room ? data.subarray(0, room) : data;
            kept[stream].push(part);
            have[stream] += part.length;
          }
        }
        read[stream] = Math.max(read[stream], page.nextOffset);
      };
      const readAll = async (stream: "stdout" | "stderr"): Promise<void> => {
        for (;;) {
          const page = await commandStep("process.read", { id, stream, offset: read[stream], waitMs: EXEC_READ_WAIT_MS }, { landed: (answer) => { if (answer.ok && (answer.value as ProcessReadResult).exited) last[stream] = answer.value as ProcessReadResult; } });
          if (answered) return;
          take(stream, page);
          if (page.exited) {
            whole[stream] = true;
            return;
          }
        }
      };
      let exit: ProcessExit | undefined;
      try {
        const ended = await orLate(Promise.all([readAll("stdout"), readAll("stderr"), start, ...(stdin !== undefined ? [feed(stdin)] : [])]));
        if (ended !== undefined) exit = await orLate(commandStep("process.wait", { id, timeoutMs: EXEC_EXIT_WAIT_MS }));
        if (exit === undefined) {
          for (const { stream, page } of atDeadline) take(stream, page);
          // Output is missing where a stream not read to its end has no page from the deadline, or had more than was read.
          for (const stream of ["stdout", "stderr"] as const) {
            const page = last[stream] ?? atDeadline.find((one) => one.stream === stream)?.page;
            if (last[stream] !== undefined && !whole[stream]) take(stream, last[stream]);
            if (!whole[stream] && (page === undefined || page.size > read[stream])) truncated = true;
          }
        }
      } catch (error) {
        kill();
        // A save failed first, then a later step: the save's words are said, with what was read where a read had seen
        // the program end.
        if (unsaved === undefined) throw error;
        throw failureOf(unsaved, rel, whole.stdout || whole.stderr ? { stdout: Buffer.concat(kept.stdout), stderr: Buffer.concat(kept.stderr).toString("utf8"), code: null, signal: null, timedOut, truncated: true, ...(lost === 0 ? {} : { lost }) } : undefined);
      } finally {
        answered = true;
        over.abort();
        clearTimeout(timer);
        clearTimeout(lateTimer);
        signal?.removeEventListener("abort", onAbort);
      }
      if (exit === undefined) {
        outsideCall(() => {
          const wait = waitBehind(id);
          // Asked before the answer goes out, so the run's end, asked after it, finds the wait there.
          void (async () => copied?.behind?.(() => wait))().catch(() => undefined);
        });
      }
      // A save that failed is said also to a caller that aborted, as the step that saw it would say it.
      if (aborted && unsaved === undefined) throw abortError(signal);
      // A program that ended by itself answers only once the folder is synced after it, so the deadline may pass in that
      // wait: it did not time out. 137 may be a shell's word for a program the KILL ended, so the computer is asked when
      // it ended; no answer leaves it timed out.
      if (timedOut && exit !== undefined && exit.exitCode !== null) {
        timedOut = exit.exitCode === 137 && !(await listedEnd(id, timeoutMs)).within;
      }
      // One the computer lists as ended within its limit did not time out: it answers as it ended.
      const byItself = exit === undefined && listed.within ? listed : undefined;
      if (byItself) timedOut = false;
      // An answer without the end seen says what is not confirmed, and names the KILL only once the computer said the
      // program ended. Else the note is what the runner's sync after the program's end says (D's syncingClient), beside the
      // daemon's own answer.
      const { note } = (exit ?? { note: listed.ended ? SAVE_NOT_CONFIRMED : END_NOT_CONFIRMED }) as { readonly note?: string };
      const killed = timedOut && (exit !== undefined || listed.ended) ? "SIGKILL" : null;
      const ended = exit ?? byItself;
      const ran: ExecResult = {
        stdout: Buffer.concat(kept.stdout), stderr: Buffer.concat(kept.stderr).toString("utf8"),
        // computerd names a signal without SIG ("TERM"); the port says it as Node does ("SIGTERM").
        code: timedOut ? null : ended?.exitCode ?? null, signal: ended?.signal ? `SIG${ended.signal.replace(/^SIG/, "")}` : killed, timedOut, truncated,
        ...(lost === 0 ? {} : { lost }),
        ...(note === undefined ? {} : { note }),
      };
      // The output is handed on only for a command seen to have ended.
      const seen = whole.stdout || whole.stderr || listed.ended || exit?.running === false;
      if (unsaved !== undefined) throw failureOf(unsaved, rel, seen ? ran : undefined);
      return ran;
    },

    ...(around ? { around: { root: beside(around.places.root), cwd: beside(around.places.cwd) } } : {}),

    mountSpec: () => base.mountSpec(),

    async attach() {
      throw new WorkspaceError("REFUSED", "this workspace is already attached to a computer");
    },
  };
}

/** An Archil read-back's hold and epoch, where D gives them (its Archil mount change adds both). */
const held = (back: MountReadBack): { exclusive?: unknown; epoch?: unknown } => back as { exclusive?: unknown; epoch?: unknown };
/** A read-back in words, never with the token (D's read-backs hold none). */
const shown = (back: MountReadBack): string => {
  if ("other" in back) return back.other;
  if (back.kind === "bind") return `a bind of ${back.path}`;
  if (back.kind === "sync") return `a synced folder under epoch ${back.epoch}`;
  const { exclusive, epoch } = held(back);
  const hold = exclusive === undefined ? "" : exclusive === true ? ", exclusive" : ", not exclusive";
  if (back.kind === "archil" && back.shared) return `the shared disk ${back.disk} in ${back.region}, cwd ${back.cwd}${back.alone ? " alone" : ""}, hidden ${JSON.stringify(back.hidden ?? [])}, read-only ${JSON.stringify(back.readOnly ?? [])}${epoch === undefined ? "" : ` under epoch ${String(epoch)}`}`;
  return `${back.disk}:/${back.folder} in ${back.region}${hold}${epoch === undefined ? "" : ` under epoch ${String(epoch)}`}`;
};
const keyOf = (back: MountReadBack): string => ("other" in back ? `other ${back.other}` : `${back.kind} ${shown(back)}`);

/** `computer`'s read-back checked against the one a mount made as `spec` asks gives (`check.readBackOf`, D's, under the
 *  claim's `check.epoch`): anything else, a mount D never makes ("other"), one not held exclusively and one under any
 *  other epoch included, is REFUSED in words, never with the token. */
export async function checkReadBack(computer: AttachableComputer, spec: MountSpec, check: MountCheck): Promise<void> {
  const read = await computer.readBack();
  if (!read.ok) throw new WorkspaceError("UNAVAILABLE", `the computer ${computer.id} did not say what it mounts at ${MOUNT_AT}: ${read.error.message}`);
  // Awaited: across the run channel the check's readBackOf is a handle, and an unawaited answer reads as no mount at all.
  const want = await check.readBackOf(spec, check.epoch);
  if (keyOf(read.value) !== keyOf(want)) {
    throw new WorkspaceError("REFUSED", `the computer ${computer.id} does not hold this run's folder at ${MOUNT_AT}: it mounts ${shown(read.value)}, not ${shown(want)}`);
  }
}
