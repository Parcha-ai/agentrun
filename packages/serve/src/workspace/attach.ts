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
// which is made current first: grep waits for one sync of every change so far.
//
// Durable at checkpoints, with Archil or a synced folder: a call that changes the folder starts its sync (shared,
// coalesced: CallOptions.sync "background") and answers without waiting for it. Inside the computer every change is
// there at once; the sync only makes it durable where the folder is kept. Waiting at each call held every command and
// file write behind a round trip and an Archil flush (about 260 ms measured); the next model call takes seconds, so the
// sync lands long before the agent's next step. A sync is waited for where it is read: grep, and the release's final
// sync. A computer lost between a change and its sync loses that change, as a release whose final sync fails says.
//
// Durable on return, with a bind (lead, 11-08): a bind mount syncs nothing in the computer, so after each delegated
// file call that changes the folder (write, append, mkdir, remove) the local backend fsyncs the target and every
// folder from its own up to the root, on the host; a write's temporary file is synced before the move. A file the host
// cannot open (the computer's own private file, under another account) is synced by the computer itself, as its owner;
// if neither can, the call fails in words. exec's own writes are not covered, the same as with no computer.
import { randomBytes } from "node:crypto";
import type {
  CallOptions, ComputerClient, DaemonMethod, DaemonMethods, Empty, FileStat, HelloResult, MountReadBack, MountSpec, ProcessExit, ProcessListParams, ProcessListResult,
  ProcessReadParams, ProcessReadResult, ProcessSignalParams, ProcessSignalResult, ProcessStartParams, ProcessStartResult, ProcessWaitParams,
  ProcessWriteParams, Result, WORKSPACE,
} from "@parcha/agentrun-computer";
import { relativeSegments } from "./paths.js";
import {
  abortError, type Entry, EXEC_OUTPUT_MAX, type ExecOptions, type ExecResult, type FilePort, type GrepOptions, type GrepResult, READ_MAX, type Stat,
  type Workspace, WorkspaceError, type WorkspaceErrorCode,
} from "./workspace.js";

/** Where every computer mounts a run's folder: D's WORKSPACE, checked against its type, so a change there fails here. */
const MOUNT_AT: typeof WORKSPACE = "/workspace";

/** A call that starts the folder's sync and does not wait for it (CallOptions.sync). */
const BACKGROUND: CallOptions = { sync: "background" };

/** What attach runs of D, passed in (the cutover passes D's own): the read-back a mount made as `spec` asks gives, and
 *  the claim's epoch it is read back under (D reads an Archil mount back with the computer's claim epoch; a bind takes
 *  none). `sync`: the claim made the computer a synced folder of the Workspace (resolve-computer.ts), so it reads back
 *  as one, under the epoch. `readBackOf` may answer as a promise: a run's own process (run-child.ts) hands its check to
 *  the runner's Workspace across the run channel, where a function is a handle whose call is answered later. */
export type MountCheck = { readonly readBackOf: (spec: MountSpec, epoch?: number) => MountReadBack | Promise<MountReadBack>; readonly epoch?: number; readonly sync?: true };

/** A computer as attach takes it: its ref, its computerd client, what its hello said it can do (features), and D's
 *  read-back of what it mounts at /workspace (the provider's read of the machine; `signal` cuts it: the claim's, so a
 *  provider that never answers holds no close). */
export interface AttachableComputer {
  readonly id: string;
  readonly client: ComputerClient;
  readonly hello?: Pick<HelloResult, "features">;
  readBack(options?: { readonly signal?: AbortSignal }): Promise<Result<MountReadBack>>;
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
/** How long exec's start waits for a short program's end (process.startWait), so its answer is one round trip. A longer
 *  one's output and its kill wait this long for the start's answer, so it stays short. */
const EXEC_START_WAIT_MS = 500;

const CODES: Record<string, WorkspaceErrorCode> = {
  not_found: "NOT_FOUND", exists: "EXISTS", limit: "TOO_LARGE", timeout: "TIMEOUT",
  invalid: "REFUSED", denied: "REFUSED", unsupported: "REFUSED", is_dir: "REFUSED", not_dir: "REFUSED",
};

/** A computer call's value, or its error as a WorkspaceError (one D did not name is UNAVAILABLE). */
async function value<T>(call: Promise<Result<T>>, path: string): Promise<T> {
  const result = await call;
  if (result.ok) return result.value;
  throw new WorkspaceError(CODES[result.error.code] ?? "UNAVAILABLE", `${JSON.stringify(path === "" ? "." : path)}: ${result.error.message}`, { path });
}

const bytesOf = (data: Uint8Array | string): Uint8Array => (typeof data === "string" ? Buffer.from(data, "utf8") : data);
const base64 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
const chunks = (bytes: Uint8Array): Uint8Array[] => {
  const out: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += COMPUTER_CHUNK) out.push(bytes.subarray(at, at + COMPUTER_CHUNK));
  return out.length === 0 ? [bytes] : out;
};

/** A computerd call, as a Workspace in the computer makes it: its folder's sync left in the background (BACKGROUND). */
type FileCall = <M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"]) => Promise<Result<DaemonMethods[M]["result"]>>;

/** `stat`, the file at `shown` to read: a link (ESCAPE: a Workspace follows none), nothing (NOT_FOUND) and anything
 *  but a file (REFUSED) are refused. */
function fileToRead(stat: FileStat | undefined, shown: string): FileStat {
  if (stat?.type === "symlink") throw new WorkspaceError("ESCAPE", `${JSON.stringify(shown)} is a symbolic link, and a workspace follows none`, { path: shown });
  if (stat === undefined) throw new WorkspaceError("NOT_FOUND", `${JSON.stringify(shown)} is not there`, { path: shown });
  if (stat.type !== "file") throw new WorkspaceError("REFUSED", `${JSON.stringify(shown)} is ${stat.type === "dir" ? "a directory" : "not a file"}`, { path: shown });
  return stat;
}

/**
 * The bytes of the computer's file at `abs` in `range` (all of it with none, READ_MAX at most), by computerd's
 * files.read in COMPUTER_CHUNK pieces. `opened` answers the file there now (fileToRead), and its refusal wins over any
 * piece's, so a read of no bytes still says a missing path or a folder. `shown`: the path as an error names it.
 *
 * One computerd read is one version of the file, so the first piece is asked with `opened`, in the same round trip, and a
 * file it reads whole is answered from it. A read of more pieces than one starts again with `opened` first: it checks
 * the file's size and time before and after, and starts again when a write replaced it in between, so it never joins
 * two versions. (files.read opens a FIFO or a device without waiting and refuses it, so asking before `opened` answers
 * reads nothing it would not.) The limit:
 * computerd's stat has no inode or ctime, so a replacement of the same size within the same millisecond of mtime goes
 * unseen.
 */
async function readFileOf(call: FileCall, abs: string, shown: string, range: Parameters<Workspace["read"]>[1], opened: () => Promise<FileStat>): Promise<Uint8Array> {
  const offset = range?.offset ?? 0;
  const length = range?.length;
  if (!Number.isSafeInteger(offset) || offset < 0 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) {
    throw new WorkspaceError("REFUSED", "a read's offset and length are whole numbers, 0 or more", { path: shown });
  }
  if (length !== undefined && length > READ_MAX) throw new WorkspaceError("TOO_LARGE", `a read returns at most ${READ_MAX} bytes`, { path: shown });
  const tooLarge = (size: number): void => {
    if (length === undefined && size - offset > READ_MAX) throw new WorkspaceError("TOO_LARGE", `${JSON.stringify(shown)} is ${size} bytes; a read returns at most ${READ_MAX} (read it in ranges)`, { path: shown });
  };
  const firstWant = length === undefined ? COMPUTER_CHUNK : Math.min(COMPUTER_CHUNK, length);
  const checked = opened();
  const first = firstWant === 0 ? undefined : call("files.read", { path: abs, offset, length: firstWant });
  try {
    await checked;
  } catch (error) {
    first?.catch(() => undefined);
    throw error;
  }
  if (first === undefined) return new Uint8Array();
  const chunk = await value(first, shown);
  tooLarge(chunk.size);
  const data = Buffer.from(chunk.data, "base64");
  if (chunk.eof || data.length === 0 || data.length === length) return data;
  for (let attempt = 1; ; attempt++) {
    const before = await opened();
    const parts: Uint8Array[] = [];
    let got = 0;
    let calls = 0;
    for (let next = offset; ;) {
      const want = length === undefined ? COMPUTER_CHUNK : Math.min(COMPUTER_CHUNK, length - got);
      if (want === 0) break;
      const chunk = await value(call("files.read", { path: abs, offset: next, length: want }), shown);
      calls++;
      tooLarge(chunk.size);
      const data = Buffer.from(chunk.data, "base64");
      parts.push(data);
      got += data.length;
      next += data.length;
      if (chunk.eof || data.length === 0) break;
    }
    if (calls <= 1) return Buffer.concat(parts);
    const after = await opened();
    if (after.size === before.size && after.mtimeMs === before.mtimeMs) return Buffer.concat(parts);
    if (attempt === READ_ATTEMPTS) throw new WorkspaceError("UNAVAILABLE", `${JSON.stringify(shown)} kept changing while it was read (${READ_ATTEMPTS} tries)`, { path: shown });
  }
}

/** The files and folders in the computer's folder `abs`, by name, by computerd's files.list page by page. */
async function listOf(call: FileCall, abs: string, shown: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (let offset = 0; ;) {
    const page = await value(call("files.list", { path: abs, depth: 1, offset }), shown);
    for (const entry of page.entries) {
      const name = entry.path.slice(entry.path.lastIndexOf("/") + 1);
      if (entry.type === "file" || entry.type === "dir") entries.push({ name, kind: entry.type, size: entry.type === "dir" ? 0 : entry.size, mtimeMs: entry.mtimeMs });
    }
    if (!page.truncated || page.entries.length === 0) break;
    offset += page.entries.length;
  }
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The attached Workspace: `base` (the run's folder, as the computer mounts it) reached inside `computer`. File calls
 * and exec go to its computerd client at /workspace/<path>; grep goes to `base`; `process` is the computer's.
 * attach() checks the mount before it makes one of these. `synced(path)`, when given, runs after each file call that
 * changed `path` (write, append, mkdir, remove): a bind mount's backend makes the change durable on the host there,
 * since nothing in the computer syncs a bind. With "file" it syncs only that file's bytes (a write's temporary file,
 * before the move). When it answers false, the host could not open the entry (another account's private file, as
 * the computer's own can be): the computer then syncs it itself, as its owner (`sync <path>`, exec.run), and a call
 * whose change cannot be made durable either way fails in words, never silently.
 */
export function attachedWorkspace(base: Workspace, computer: AttachableComputer, options: { readonly synced?: (path: string, only?: "file") => Promise<boolean> } = {}): Workspace {
  // Every call leaves the folder's sync in the background (BACKGROUND): see "Durable at checkpoints" above. A call that
  // needs the folder durable where it is kept asks for it (mount.sync, grep's).
  const call = <M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: CallOptions): Promise<Result<DaemonMethods[M]["result"]>> => computer.client.call(method, params, options ?? BACKGROUND);
  const synced = async (rel: string, only?: "file"): Promise<void> => {
    if (options.synced === undefined || (await options.synced(rel, only))) return;
    const ran = await call("exec.run", { argv: ["sync", `${MOUNT_AT}/${rel}`], timeoutMs: SYNC_TIMEOUT_MS });
    if (!ran.ok || ran.value.exitCode !== 0) {
      const why = ran.ok ? `sync exited ${ran.value.timedOut ? "at its deadline" : ran.value.exitCode}` : ran.error.message;
      throw new WorkspaceError("UNAVAILABLE", `${JSON.stringify(rel)} could not be made durable: this host cannot open it, and the computer's own sync failed (${why})`, { path: rel });
    }
  };
  const at = (path: string): { rel: string; abs: string; segments: string[] } => {
    const segments = relativeSegments(path);
    const rel = segments.join("/");
    return { rel, abs: rel === "" ? MOUNT_AT : `${MOUNT_AT}/${rel}`, segments };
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
  const noLinkOnTheWay = async (segments: readonly string[], count: number, rel: string, target = false): Promise<FileStat | undefined> => {
    // Every stat is asked at once, one round trip to the computer rather than one a folder, and read in order as a walk
    // reads them: an answer past where the walk ends (a folder not there, a file on the way) changes nothing, nor does
    // its error. With `target`, what is at the path itself (statOf's answer) is asked with them and answered.
    const stats = await Promise.all(Array.from({ length: count + (target ? 1 : 0) }, (_, i) => statOf(`${MOUNT_AT}/${segments.slice(0, i + 1).join("/")}`, rel).then((stat) => ({ stat }), (error: unknown) => ({ error }))));
    for (const [i, entry] of stats.slice(0, count).entries()) {
      if ("error" in entry) throw entry.error;
      if (entry.stat === undefined) break;
      if (entry.stat.type === "symlink") throw new WorkspaceError("ESCAPE", `${JSON.stringify(segments.slice(0, i + 1).join("/"))} is a symbolic link, and a workspace follows none`, { path: rel });
      if (entry.stat.type !== "dir") break;
    }
    const last = target ? stats[count] : undefined;
    if (last !== undefined && "error" in last) throw last.error;
    return last?.stat;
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
    const temp = `${MOUNT_AT}/${tempRel}`;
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
      await call("files.remove", { path: temp }).catch(() => undefined);
      throw error;
    }
    return temp;
  };

  const processes: Processes = {
    start: async (params) => {
      const log = params.log === undefined ? {} : { log: below(params.log, "a log file").abs };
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
      return readFileOf(call, abs, rel, range, async () => fileToRead(await statOf(abs, rel), rel));
    },

    async write(path, data) {
      const { rel, abs, segments } = below(path, "a file");
      const bytes = bytesOf(data);
      const existing = await noLinkOnTheWay(segments, segments.length - 1, rel, true);
      noLink(existing, rel);
      if (existing !== undefined && existing.type !== "file") throw new WorkspaceError("REFUSED", `${JSON.stringify(rel)} is not a file`, { path: rel });
      const temp = await tempOf(segments, rel, bytes, existing === undefined ? undefined : existing.mode & 0o777);
      try {
        await value(call("files.move", { from: temp, to: abs, overwrite: true }), rel);
      } catch (error) {
        await call("files.remove", { path: temp }).catch(() => undefined);
        throw error;
      }
      await synced(rel);
    },

    async writeNew(path, data) {
      const { rel, abs, segments } = below(path, "a file");
      const bytes = bytesOf(data);
      // Whatever is at the path (a file, a folder, a link) is kept, and a link there is never followed.
      if ((await noLinkOnTheWay(segments, segments.length - 1, rel, true)) !== undefined) return false;
      const temp = await tempOf(segments, rel, bytes, undefined);
      // A move without overwrite never replaces (computerd renames with RENAME_NOREPLACE, or links a file where it
      // cannot): a file that lands at the path after the check answers "exists", and is kept.
      const moved = await call("files.move", { from: temp, to: abs }).catch(async (error: unknown) => {
        await call("files.remove", { path: temp }).catch(() => undefined);
        throw error;
      });
      if (!moved.ok) {
        await call("files.remove", { path: temp }).catch(() => undefined);
        if (moved.error.code === "exists") return false;
        await value(Promise.resolve(moved), rel);
      }
      await synced(rel);
      return true;
    },

    async append(path, data) {
      const { rel, abs, segments } = below(path, "a file");
      noLink(await noLinkOnTheWay(segments, segments.length - 1, rel, true), rel);
      for (const part of chunks(bytesOf(data))) await value(call("files.write", { path: abs, data: base64(part), append: true, parents: true }), rel);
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
      return listOf(call, abs, rel);
    },

    async mkdir(dir) {
      const { rel, abs, segments } = at(dir);
      if (segments.length === 0) return;
      await noLinkOnTheWay(segments, segments.length, rel);
      await value(call("files.mkdir", { path: abs, parents: true }), rel);
      await synced(rel);
    },

    async grep(pattern: string, options?: GrepOptions): Promise<GrepResult> {
      // grep reads the folder where it is kept (the disk's own search, or the host's copy), not through the computer:
      // every change so far is made durable there first. A bind is the host's own folder, with nothing to wait for.
      if ((await base.mountSpec()).kind !== "bind") await value(call("mount.sync", {}), "");
      return base.grep(pattern, options);
    },

    async remove(path, options = {}) {
      const where = at(path);
      if (where.segments.length === 0) throw new WorkspaceError("REFUSED", "the workspace's root is never removed", { path: "" });
      const existing = await noLinkOnTheWay(where.segments, where.segments.length - 1, where.rel, true);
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
      const { timeoutMs, signal } = options;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new WorkspaceError("REFUSED", "exec's timeoutMs is a number above 0");
      const cap = options.maxOutput ?? EXEC_OUTPUT_MAX;
      if (!Number.isSafeInteger(cap) || cap < 0) throw new WorkspaceError("REFUSED", "exec's maxOutput is a whole number, 0 or more");
      if (signal?.aborted) throw abortError(signal);
      const { abs, rel } = at(options.cwd ?? "");
      const { stdin } = options;
      // A computer whose start waits answers a short program whole (ended): no read or wait follows. Not with stdin, which
      // the program waits for and only a write after the start can give.
      const waits = stdin === undefined && computer.hello?.features?.["process.startWait"] === true;
      // The deadline counts from here, so a start that waited is inside it.
      const deadline = Date.now() + timeoutMs;
      const { id, ended } = await value(call("process.start", { argv: [...argv], cwd: abs, env: { ...options.env }, ...(stdin !== undefined ? { stdin: true } : {}), ...(waits ? { waitMs: Math.min(EXEC_START_WAIT_MS, Math.ceil(timeoutMs)) } : {}) }), rel);
      const feed = async (bytes: Uint8Array): Promise<void> => {
        const parts = chunks(bytes);
        for (const [i, part] of parts.entries()) {
          const wrote = await call("process.write", { id, data: base64(part), ...(i === parts.length - 1 ? { close: true } : {}) });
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
            await call("process.write", { id, close: true }).catch(() => undefined);
            return;
          }
          throw new WorkspaceError(CODES[wrote.error.code] ?? "UNAVAILABLE", `${JSON.stringify(rel === "" ? "." : rel)}: the program's input could not be written: ${wrote.error.message}`, { path: rel });
        }
      };
      let timedOut = false;
      let aborted = false;
      let truncated = false;
      const kill = (): void => void call("process.signal", { id, signal: "KILL" }).catch(() => undefined);
      const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(0, deadline - Date.now()));
      const onAbort = (): void => { aborted = true; kill(); };
      signal?.addEventListener("abort", onAbort, { once: true });
      const kept = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
      const have = { stdout: 0, stderr: 0 };
      const take = (stream: "stdout" | "stderr", page: ProcessReadResult): void => {
        const data = Buffer.from(page.data, "base64");
        if (page.dropped > 0) truncated = true;
        if (data.length === 0) return;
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
      };
      // Each stream from the start's own page when it answered one (ended), else from its first byte.
      const readAll = async (stream: "stdout" | "stderr"): Promise<void> => {
        let page = ended?.output[stream];
        if (page !== undefined) take(stream, page);
        for (let offset = page?.nextOffset ?? 0; page?.exited !== true; offset = page.nextOffset) {
          page = await value(call("process.read", { id, stream, offset, waitMs: EXEC_READ_WAIT_MS }), rel);
          take(stream, page);
        }
      };
      let exit: ProcessExit;
      try {
        // The wait goes with the reads, not after them, so a short command's answer is two round trips: its start, then
        // its output and its end together. A wait that ran out while the process still ran is asked again once it ended.
        const waited = ended ? Promise.resolve({ ok: true as const, value: ended.exit }) : call("process.wait", { id, timeoutMs: EXEC_EXIT_WAIT_MS });
        await Promise.all([readAll("stdout"), readAll("stderr"), ...(stdin !== undefined ? [feed(stdin)] : [])]);
        exit = await value(waited, rel);
        if (exit.running) exit = await value(call("process.wait", { id, timeoutMs: EXEC_EXIT_WAIT_MS }), rel);
      } catch (error) {
        kill();
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
      if (aborted) throw abortError(signal);
      return {
        stdout: Buffer.concat(kept.stdout), stderr: Buffer.concat(kept.stderr).toString("utf8"),
        // computerd names a signal without SIG ("TERM"); the port says it as Node does ("SIGTERM").
        code: timedOut ? null : exit.exitCode, signal: exit.signal === null ? (timedOut ? "SIGKILL" : null) : `SIG${exit.signal.replace(/^SIG/, "")}`, timedOut, truncated,
      };
    },

    mountSpec: () => base.mountSpec(),

    async attach() {
      throw new WorkspaceError("REFUSED", "this workspace is already attached to a computer");
    },
  };
}

/** The computer's own files, every path relative to its root ("/"), as a FilePort's is to its own: what pi's file tools
 *  reach a path outside the run's folder by in a computer (pi-env.ts box), as native pi's reach any file of their
 *  machine. A link is followed, as the computer's programs follow it; a write keeps the file's mode and makes its
 *  folders. Its calls leave the folder's sync in the background, as the attached Workspace's do. */
export function boxFiles(computer: Pick<AttachableComputer, "client">): FilePort {
  const call: FileCall = (method, params) => computer.client.call(method, params, BACKGROUND);
  const abs = (path: string): string => `/${relativeSegments(path).join("/")}`;
  const statOf = async (at: string): Promise<FileStat | undefined> => {
    const result = await call("files.stat", { path: at, follow: true });
    if (result.ok) return result.value;
    return result.error.code === "not_found" || result.error.code === "not_dir" ? undefined : value(Promise.resolve(result), at);
  };
  const writeAll = async (at: string, data: Uint8Array | string, append: boolean): Promise<void> => {
    for (const [i, part] of chunks(bytesOf(data)).entries()) await value(call("files.write", { path: at, data: base64(part), parents: true, ...(append || i > 0 ? { append: true } : {}) }), at);
  };
  return {
    async stat(path) {
      const found = await statOf(abs(path));
      return found === undefined ? undefined : { kind: found.type === "dir" ? "dir" : found.type === "file" ? "file" : "other", size: found.type === "dir" ? 0 : found.size, mtimeMs: found.mtimeMs };
    },
    read: (path, range) => {
      const at = abs(path);
      return readFileOf(call, at, at, range, async () => fileToRead(await statOf(at), at));
    },
    write: (path, data) => writeAll(abs(path), data, false),
    append: (path, data) => writeAll(abs(path), data, true),
    list: (dir) => listOf(call, abs(dir), abs(dir)),
    mkdir: async (dir) => { await value(call("files.mkdir", { path: abs(dir), parents: true }), abs(dir)); },
    remove: async (path, options = {}) => {
      const removed = await call("files.remove", { path: abs(path), ...(options.recursive ? { recursive: true } : {}) });
      if (!removed.ok && !(options.force && removed.error.code === "not_found")) await value(Promise.resolve(removed), abs(path));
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
