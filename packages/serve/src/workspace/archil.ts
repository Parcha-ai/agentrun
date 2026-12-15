// ArchilWorkspace: a Workspace on a folder of the owner's Archil disk, through the disk's file API and its serverless
// exec (archil-disk.ts, archil-exec.ts). Nothing is mounted on the server or a runner, and no program runs here.
//
// Keys. The workspace's root is a folder of the disk (paths.ts runKey); every key, prefix, directory
// and exec mount it sends is the root or under it, or its exec spill folder beside it (spillFolderOf: a run's
// "exec-out"), built from paths paths.ts has checked. An exec mounts those two folders alone (each a mount's
// subdirectory): the rest of the owner's disk is not in its container. The spill folder holds an exec's output, and a
// stdin past INLINE_STDIN_MAX (a smaller one rides in the line, never on the disk), while the exec runs (archil-exec.ts);
// the workspace's own calls are rooted at the root, so they never meet it, each exec's files are deleted on every path,
// and sweep() clears what a killed exec left.
//
// An exec asked to run with no network (ExecOptions.network "deny", a bash policy's shell: run-tools.ts) is sent with
// its egress denied (DENY_EGRESS): the container reaches the two mounted folders and nothing else. Archil refuses a
// network policy on a plan without one (its Free plan). Then the command runs with the network open, as the owner's
// plan allows, and its stderr starts with one line saying so and why, Archil's words included. The workspace remembers
// the refusal, so its later execs are sent without the policy and say the same.
//
// Durability. Archil commits a put, an append or a delete before it answers 200, so each call returns once the API
// has answered. A write is one put; a create (writeNew) is one conditional put, which never replaces (archil-disk.ts
// createObject). The API has no rename, so there is no temporary key; that a reader sees the old
// file or the new one, never a mix, rests on Archil's S3 gateway publishing an object when its put completes (a
// multipart one, above 16 MiB, when it is assembled). It was observed live (no read during a put over an 8 MiB file
// saw a mix) but Archil's docs do not promise it: a known limit. An append is cut into calls of at most 1 MiB, made in
// order, each after any exec of this workspace; a reader during it can see part of it (the port allows that), and
// once it returns all of it is there. One that fails says only what is known: the bytes appended, read back from the
// file's size, or else the bytes acknowledged and that the failed chunk's outcome is unknown (a chunk can commit and
// lose its answer), so the file must be re-read before a retry.
//
// Modes, a known limit. The port says an existing file keeps its mode on a write. The file API shows no mode, so this
// backend cannot read one to keep it, and a put does not keep it: measured live, a 0755 file is 0644 after a put.
//
// Links, as a live run on a dev disk showed. The file API cannot make a symbolic link, but an exec can, and the API
// never follows one: it lists a link as a file (it cannot tell them apart, so this backend lists it as one, and the
// port says so), a read of it answers 501 (UNAVAILABLE here), a read through a linked folder 404, a write through one
// 409 "an existing object blocks the path" (EXISTS here), and nothing is listed under one. A remove takes the link
// itself, never what it points at, and a recursive remove never walks into one. exec refuses a link on the way to its
// cwd (ESCAPE).
//
// The queue. While an exec runs it holds the folder, and Archil refuses a write under it (409). So this workspace runs
// its execs one at a time and makes its writes wait for them; a 409 from another client's hold is tried again for up
// to queueMs. Reads do not wait.
//
// In a computer. mountSpec() is the Archil mount a computer makes of the root: the disk's id, its region and the root as
// the folder (runKey), with the disk token from the function it was made with (the claim's, archil-claim.ts). attach()
// goes through the shared attach path (attach.ts checkReadBack, then attachedWorkspace) with the check the claim builds:
// the computer module's read-back of that mount under the claim's epoch. The read-back holds no token, so attach asks
// for none. Once attached, the computer syncs the mount after each changing call (the attach contract), so attach adds no
// sync of its own. Without a region and a token function, both are refused in words. Background programs need a
// computer: here `process` refuses every call, cause no-computer, as with any workspace that has none.
//
// A computer that takes no Archil mount holds the root as a synced folder (synced-folder.ts): syncStore() is the root
// through the file API as the runner keeps it, its files and `dir/` markers, and its modes and links in sync.json beside
// the root (syncMetaOf), and attach() with check.sync reads back a synced folder under the claim's epoch instead.
import { type FolderMeta, folderPathProblem, type MountSpec, type Result } from "@parcha/agentrun-computer";
import { type ArchilDisk, ArchilDiskMissing, type ArchilImage, type ArchilListPage, DENY_EGRESS, pinnedImage, type UploadedPart } from "./archil-disk.js";
import { ArchilEgressRefused, archilExec, COMMAND_MAX_MS, DEFAULT_QUEUE_MS, EXEC_MOUNT, type ExecJob, INLINE_STDIN_MAX, MAX_EXEC_MS, SPILL_MOUNT, spillKeys, spillName } from "./archil-exec.js";
import { type AttachableComputer, attachedWorkspace, checkReadBack, type MountCheck, noProcesses } from "./attach.js";
import { foldedBelow } from "./folded.js";
import { GLOB_MAX, globMatcher } from "./glob.js";
import { stderrLog } from "./computer-intervals.js";
import { relativeSegments, skipSegments } from "./paths.js";
import { asOwnWords, CLASS_CODE, isOwnWords, type ProviderErrorClass, providerErrorLine, type ProviderTell } from "./provider-error-words.js";
import { archilAnswer, archilSaid } from "./archil-again.js";
import type { FolderStore, StoredEntry } from "./synced-folder.js";
import {
  abortError, EXEC_OUTPUT_MAX, type Entry, type ExecOptions, type ExecResult, GREP_FILE_MAX, GREP_LINE_MAX, GREP_MAX, GREP_TIME_MS,
  type GrepMatch, type GrepOptions, type GrepResult, READ_MAX, type Stat, type Workspace, WorkspaceError,
} from "./workspace.js";

/** The most bytes one append call takes. */
export const APPEND_MAX = 1024 * 1024;
/** The bytes of each part a synced folder's file is put in where it comes in pieces (syncStore putStream): S3's least
 *  part is 5 MiB, and two of these are SYNC_WINDOW_BYTES, what a sync grants such a file. */
const SYNC_PART_BYTES = 8 * 1024 * 1024;

/** `chunks` cut into parts of `size` bytes (the last one shorter), each a buffer of its own, so what is held is one part
 *  and the chunk it is cut from. */
class Parts {
  readonly #iterator: AsyncIterator<Uint8Array>;
  readonly #size: number;
  #carry: Uint8Array | undefined;
  #ended = false;

  constructor(chunks: AsyncIterable<Uint8Array>, size: number) {
    this.#iterator = chunks[Symbol.asyncIterator]();
    this.#size = size;
  }

  async #chunk(): Promise<Uint8Array | undefined> {
    while (this.#carry === undefined || this.#carry.length === 0) {
      if (this.#ended) return undefined;
      const step = await this.#iterator.next();
      if (step.done) this.#ended = true;
      else this.#carry = step.value;
    }
    return this.#carry;
  }

  /** The next part, or undefined at the end. */
  async next(): Promise<Uint8Array | undefined> {
    let part: Buffer | undefined;
    let filled = 0;
    while (filled < this.#size) {
      const chunk = await this.#chunk();
      if (chunk === undefined) break;
      part ??= Buffer.allocUnsafeSlow(this.#size);
      const n = Math.min(chunk.length, this.#size - filled);
      part.set(chunk.subarray(0, n), filled);
      filled += n;
      this.#carry = chunk.subarray(n);
    }
    return part?.subarray(0, filled);
  }

  /** Whether a part follows. */
  async more(): Promise<boolean> {
    return (await this.#chunk()) !== undefined;
  }
}
/** How much longer than its deadline grep waits for the disk's answer before it stops waiting ("time"). */
const GREP_CALL_GRACE_MS = 2_000;

export type ArchilWorkspaceOptions = {
  /** How long a call waits for another client's hold on the folder (default 60 s). */
  readonly queueMs?: number;
  /** The image every exec runs in, the same for every workspace serve makes (a run's), pinned by
   *  digest (an image given without one is refused): a public image `<name>@sha256:…`, or one built through Archil's
   *  images API with its digest. With none, Archil's default exec image, whose git (2.34.1, measured) is older than a
   *  bash policy's floor; serve's claim always names one (archil-settings.ts DEFAULT_ARCHIL_EXEC_IMAGE). */
  readonly image?: ArchilImage;
  /** Told when an exec's cleanup leaves spill files behind (a failed delete, tried twice), with the keys and why; the
   *  exec's own result stands. Default: a process warning. */
  readonly onCleanupFailed?: (message: string) => void;
  /** The disk's region (the server's Archil settings): a computer's mount names it. */
  readonly region?: string;
  /** The disk token a computer's mount takes, asked for when a mount is made (the claim's, archil-claim.ts). */
  readonly mountToken?: () => string | Promise<string>;
  /** EXPERIMENTAL. A pane's folder on its workspace disk: a computer's mount has the whole disk read-only at /ws too. */
  readonly view?: boolean;
  /** The view's own token, asked for when a mount with the view is made: a read-only disk user's (the claim's
   *  viewToken, archil-claim.ts), never mountToken's. A view without it is refused. */
  readonly viewToken?: () => string | Promise<string>;
  /** The run whose files these are and the runner's log: where Archil's own words go when a call fails, the caller
   *  answered in serve's (provider-error-words.ts). Default: the runner's stderr, under no run. */
  readonly tell?: ProviderTell;
};

/** Why an Archil workspace made without what a mount needs is not put in a computer. */
const NOT_IN_A_COMPUTER = "an Archil Workspace goes in a computer only when it is made with its disk's region and its disk token (the run's Archil claim): this one was not";

const show = (path: string): string => JSON.stringify(path === "" ? "." : path);
const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
};
const describe = (error: unknown): string => String((error as Error)?.message ?? error).replace(/\s+/g, " ").slice(0, 300);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** `promise` as is, with its failure also handled, so one that loses a race to a deadline and fails later is not an
 *  unhandled rejection. */
const quiet = <T>(promise: Promise<T>): Promise<T> => { promise.catch(() => undefined); return promise; };
const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A put Archil refused (404) for a folder above it that was not there, a folder that then could not be made (`why`):
 *  nothing of the put landed. Kept apart from the folder's own failure so an append can say so. */
class FolderNotMade extends Error {
  constructor(readonly why: WorkspaceError) {
    super(why.message, { cause: why });
  }
}

/** Where the disk's failures are said: Archil's disk, the run's files (provider-error-words.ts). */
const DISK_AT = { provider: "Archil", kind: "disk", site: "files" } as const;
/** Where a workspace made with no run's tell (a test's, a tool's) logs Archil's words. */
const NO_TELL: ProviderTell = { runId: "(unknown)", log: stderrLog };
/** The class each disk failure was sorted as, so a store's Result says it again by its code (syncStore). */
const sortedAs = new WeakMap<WorkspaceError, ProviderErrorClass>();

/** What a write or an append to a link an exec made fails with, naming no path. */
const LINK_IN_THE_WAY = "a symbolic link an exec made is in the way: Archil's file API neither writes one nor writes through it";

/** A call Archil refused 409 for the whole of the workspace's wait (queueMs): another client held the folder, a
 *  computer's mount of it (Archil's write delegation) or an exec (its checkout). `words` name no path: Archil's own
 *  message names the disk key, so only its status and code are kept there; Archil's own message goes to the runner log
 *  (failed). */
class FolderHeld extends Error {
  readonly status = 409;
  readonly words: string;
  constructor(waitedMs: number, cause: unknown) {
    super(describe(cause), { cause });
    const code = (cause as { code?: unknown } | null)?.code;
    const waited = waitedMs >= 1000 ? `${Math.round(waitedMs / 100) / 10} s` : `${waitedMs} ms`;
    this.words = `the folder is held by another client (a computer's mount of it, or a command running in it) and was not let go in ${waited} (Archil: 409${typeof code === "string" && /^\w{1,40}$/.test(code) ? ` ${code}` : ""})`;
  }
}

/** A disk API failure as a WorkspaceError. A file or folder the disk says is not there (404) is NOT_FOUND, its words
 *  about the agent's own path, and one too big for a call (413) TOO_LARGE. A folder another client held past the wait
 *  (FolderHeld) says so in serve's words, Archil's status and code in them, and Archil's own message goes to the runner
 *  log. Any other failure, a disk that is not there at Archil (UNAVAILABLE, never a file or folder that is not there, so
 *  no caller takes it for an empty folder) among them, is Archil's: said in serve's words (archil-again.ts archilSaid), and
 *  all Archil answered (archil-again.ts archilAnswer) on one runner log line through `tell`. */
function failed(error: unknown, path: string, what: string, tell: ProviderTell): WorkspaceError {
  if (error instanceof WorkspaceError) return error;
  if (error instanceof FolderNotMade) return error.why;
  const status = statusOf(error);
  const at = { path, cause: error };
  if (error instanceof FolderHeld) {
    tell.log(providerErrorLine(tell.runId, DISK_AT.site, "held", error.cause, tell.secrets));
    return asOwnWords(new WorkspaceError("UNAVAILABLE", `${what} ${show(path)}: ${error.words}`, { ...at, words: error.words }));
  }
  // Serve's words alone: Archil's own for a 404 add nothing the agent acts on, and name the disk's keys.
  if (status === 404 && !(error instanceof ArchilDiskMissing)) return new WorkspaceError("NOT_FOUND", `${show(path)} is not there (${what})`, at);
  if (status === 413 || (error as { code?: unknown })?.code === "EntityTooLarge") return new WorkspaceError("TOO_LARGE", `${what} ${show(path)}: more than the disk takes in one call`, at);
  // A call Archil never answered is said as one, never as an answer that was an error; one it answered carries its status.
  const said = archilSaid(error, DISK_AT);
  // The runner log gets all Archil answered (archil-again.ts archilAnswer): its status, code, request id and body, or
  // for a call that got no answer the cause under undici's "fetch failed".
  tell.log(providerErrorLine(tell.runId, DISK_AT.site, said.class, `${what} ${show(path)}: ${archilAnswer(error)}`, tell.secrets));
  const why = asOwnWords(new WorkspaceError("UNAVAILABLE", `${what} ${show(path)}: ${said.words}`, at));
  sortedAs.set(why, said.class);
  return why;
}

const bytesOf = (data: Uint8Array | string): Uint8Array => {
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (data instanceof Uint8Array) return data;
  throw new WorkspaceError("REFUSED", "data is bytes (a Uint8Array) or a string");
};

/** A grep glob as ripgrep reads it, every special character taken as itself. */
const literalGlob = (name: string): string => name.replace(/[\\*?[\]{}!]/g, "\\$&");
/** The port's glob as ripgrep reads it: `*`, `**` and `?` keep their meaning, and what only ripgrep reads specially
 *  (`[…]` classes, `{a,b}` alternatives, a leading `!`, a backslash) is taken as itself. */
const ripgrepGlob = (glob: string): string => glob.replace(/[\\[\]{}!]/g, "\\$&");

/** A workspace's exec spill folder: beside its root, never inside it, so the workspace's own calls never meet it. A
 *  run's ".../runs/<run>/work" spills to ".../runs/<run>/exec-out"; any other root to "<root>.exec-out". */
export const spillFolderOf = (root: string): string => (root.endsWith("/work") ? `${root.slice(0, -"/work".length)}/exec-out` : `${root}.exec-out`);

/** A JavaScript regex that ripgrep's engine cannot run: lookaround or a backreference. */
/** How long the glob's tests of a grep's matched files run on serve's thread before it lets the event loop turn. */
const GREP_SLICE_MS = 5;
/** The bytes one grep reads back to check its matches' lines (GREP_READ_CHUNK at a time, GREP_READ_BACK_AT_ONCE files at
 *  once); past it, the matches not checked are left out and the answer is truncated "max". */
const GREP_READ_BACK_MAX = 64 * 1024 * 1024;
const GREP_READ_CHUNK = 1024 * 1024;
const GREP_READ_BACK_AT_ONCE = 8;
const NOT_RIPGREP = /\(\?<?[=!]|\\[1-9]|\\k</;

class ArchilWorkspace implements Workspace {
  readonly #disk: ArchilDisk;
  readonly #root: string;
  /** The exec spill folder, beside the root (spillFolderOf). */
  readonly #spill: string;
  readonly #queueMs: number;
  readonly #image: ArchilImage | undefined;
  readonly #onCleanupFailed: (message: string) => void;
  readonly #region: string | undefined;
  readonly #mountToken: (() => string | Promise<string>) | undefined;
  readonly #view: boolean;
  readonly #viewToken: (() => string | Promise<string>) | undefined;
  readonly #tell: ProviderTell;
  /** The last exec asked for, settled either way: the next exec, and every write, starts after it. */
  #execs: Promise<unknown> = Promise.resolve();
  /** Why Archil refused an exec's network policy, once it has: an exec asking for no network then runs with it open. */
  #egressOpen: string | undefined;
  #rooted = false;

  constructor(disk: ArchilDisk, root: string, options: ArchilWorkspaceOptions = {}) {
    if (relativeSegments(root).length === 0) throw new WorkspaceError("REFUSED", "an Archil workspace's root is a folder of the disk, not its root");
    let image: ArchilImage | undefined;
    try {
      // A copy of its own fields: the caller's object, changed later, changes nothing here.
      image = options.image === undefined ? undefined : pinnedImage(options.image);
    } catch (error) {
      throw new WorkspaceError("REFUSED", (error as Error).message, { cause: error });
    }
    this.#disk = disk;
    this.#root = root;
    this.#spill = spillFolderOf(root);
    this.#queueMs = options.queueMs ?? DEFAULT_QUEUE_MS;
    this.#image = image;
    this.#onCleanupFailed = options.onCleanupFailed ?? ((message) => process.emitWarning(message, "ArchilWorkspaceCleanup"));
    this.#region = options.region;
    this.#mountToken = options.mountToken;
    this.#view = options.view === true;
    this.#viewToken = options.viewToken;
    this.#tell = options.tell ?? NO_TELL;
  }

  /** A disk API failure as a WorkspaceError (failed), Archil's words told to this workspace's run. */
  #failed(error: unknown, path: string, what: string): WorkspaceError {
    return failed(error, path, what, this.#tell);
  }

  /** The key of relative path `rel` ("" for the root). */
  #key(rel: string): string {
    return rel === "" ? this.#root : `${this.#root}/${rel}`;
  }

  /** The segments of `path`, which must name something below the root. */
  static #below(path: string, what: string): string[] {
    const segments = relativeSegments(path);
    if (segments.length === 0) throw new WorkspaceError("REFUSED", `the workspace's root is a directory, not ${what}`, { path: "" });
    return segments;
  }

  /** `call`, again while another client holds the path checked out (409), for up to queueMs; a hold that outlasts it
   *  fails FolderHeld. A 409 because a file is on the way to `rel` is no hold, and neither is one for a put (`put`) to a
   *  link an exec made at `rel`: each is thrown at once. A delete of a link is allowed, so its 409 is a hold. */
  async #settle<T>(rel: string, call: () => Promise<T>, put = false): Promise<T> {
    const deadline = Date.now() + this.#queueMs;
    for (let first = true; ; first = false) {
      try {
        return await call();
      } catch (error) {
        if (statusOf(error) !== 409) throw error;
        if (first && ((await this.#fileOnTheWay(rel).catch(() => undefined)) !== undefined || (put && (await this.#isLink(rel))))) throw error;
        if (Date.now() >= deadline) throw new FolderHeld(this.#queueMs, error);
        await pause(200);
      }
    }
  }

  /** A mutating call made after this workspace's execs are done. */
  async #write<T>(rel: string, call: () => Promise<T>, put = false): Promise<T> {
    await this.#execs;
    return this.#settle(rel, call, put);
  }

  /** Relative path of disk key `key` under the root ("" for the root, or for a folder above or beside it). */
  #relOf(key: string): string {
    return key.startsWith(`${this.#root}/`) ? key.slice(this.#root.length + 1) : "";
  }

  /** Whether folder `key` (a disk key, no trailing "/") is on the disk. */
  async #folderThere(key: string): Promise<boolean> {
    for await (const page of this.#pages(key, false)) {
      if (page.commonPrefixes.includes(`${key}/`) || page.objects.some((o) => o.key === `${key}/`)) return true;
    }
    return false;
  }

  /** `put`, which puts disk key `key` (a file, or a folder ending in "/"), after this workspace's execs (`inExec`: made
   *  from inside the exec queue, so not after it). Archil may make no folder above a put (staging's answered 404 for an
   *  expert run's `.agents/skills/` on a fresh run folder), so on a 404 each folder above `key` that is not there is
   *  made, from the highest down, and `put` is made once more. A folder already there is left as it is. */
  async #put<T>(key: string, put: () => Promise<T>, inExec = false): Promise<T> {
    const call = <U>(rel: string, fn: () => Promise<U>): Promise<U> => (inExec ? this.#settle(rel, fn, true) : this.#write(rel, fn, true));
    try {
      return await call(this.#relOf(key), put);
    } catch (error) {
      if (statusOf(error) !== 404 || error instanceof ArchilDiskMissing) throw error;
    }
    const above = key.replace(/\/$/, "").split("/").slice(0, -1);
    let there = above.length;
    while (there > 0 && !(await this.#folderThere(above.slice(0, there).join("/")))) there--;
    for (let depth = there + 1; depth <= above.length; depth++) {
      const folder = above.slice(0, depth).join("/");
      try {
        await call(this.#relOf(folder), () => this.#disk.putObject(`${folder}/`, new Uint8Array(0)));
      } catch (error) {
        throw new FolderNotMade(this.#failed(error, this.#relOf(folder), "mkdir"));
      }
    }
    return call(this.#relOf(key), put);
  }

  /** Every page of the listing of `prefix`. */
  async *#pages(prefix: string, recursive: boolean): AsyncGenerator<ArchilListPage> {
    let token: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.#disk.listPage(prefix, { recursive, ...(token === undefined ? {} : { token }) });
      yield page;
      token = page.next;
      if (token !== undefined && seen.has(token)) break;
      if (token !== undefined) seen.add(token);
    } while (token !== undefined);
  }

  /** What `rel` is on the disk: a file, a directory, or nothing. The root is a directory. */
  async #kind(rel: string): Promise<"file" | "dir" | undefined> {
    if (rel === "") return "dir";
    const key = this.#key(rel);
    for await (const page of this.#pages(key, false)) {
      if (page.commonPrefixes.includes(`${key}/`) || page.objects.some((o) => o.key === `${key}/`)) return "dir";
      if (page.objects.some((o) => o.key === key)) return "file";
    }
    return undefined;
  }

  /** The first folder on the way to `rel` (not `rel` itself) that is a file. */
  async #fileOnTheWay(rel: string): Promise<string | undefined> {
    const segments = rel === "" ? [] : rel.split("/");
    for (let i = 1; i < segments.length; i++) {
      const at = segments.slice(0, i).join("/");
      const kind = await this.#kind(at);
      if (kind === "file") return at;
      if (kind === undefined) return undefined;
    }
    return undefined;
  }

  /** Whether `rel` is a link an exec made: the file API lists one as a file and answers a read of it 501. */
  async #isLink(rel: string): Promise<boolean> {
    if (rel === "") return false;
    return this.#disk.getRange(this.#key(rel), "bytes=0-0").then(() => false, (error: unknown) => statusOf(error) === 501);
  }

  /** Why a write, an append or a mkdir of `rel` failed, in the port's words: the disk's code for it is not documented,
   *  so on a refusal what is there is looked at. */
  async #writeFailed(error: unknown, rel: string, making: "file" | "dir", what: string): Promise<WorkspaceError> {
    if (error instanceof WorkspaceError) return error;
    const status = statusOf(error);
    if (status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 413) {
      const way = await this.#fileOnTheWay(rel).catch(() => undefined);
      if (way !== undefined) return new WorkspaceError("EXISTS", `${show(way)} is a file, in the way of ${show(rel)}`, { path: rel, cause: error });
      const kind = await this.#kind(rel).catch(() => undefined);
      if (kind === "file" && making === "dir") return new WorkspaceError("EXISTS", `${show(rel)} is a file, in the way`, { path: rel, cause: error });
      if (kind === "dir" && making === "file") return new WorkspaceError("REFUSED", `${show(rel)} is a directory`, { path: rel, cause: error });
      if (kind === "file" && making === "file" && (await this.#isLink(rel))) {
        // Serve's words alone, as for a 404: Archil's own add nothing the agent acts on, and name the disk's keys.
        return new WorkspaceError("EXISTS", `${show(rel)} is a symbolic link (an exec made it), in the way: Archil's file API does not write one`, { path: rel, cause: error, words: LINK_IN_THE_WAY });
      }
    }
    return this.#failed(error, rel, what);
  }

  async read(path: string, range?: { readonly offset?: number; readonly length?: number }): Promise<Uint8Array> {
    const offset = range?.offset ?? 0;
    const length = range?.length;
    if (!Number.isSafeInteger(offset) || offset < 0 || (length !== undefined && (!Number.isSafeInteger(length) || length < 0))) {
      throw new WorkspaceError("REFUSED", "a read's offset and length are whole numbers, 0 or more", { path });
    }
    if (length !== undefined && length > READ_MAX) throw new WorkspaceError("TOO_LARGE", `a read returns at most ${READ_MAX} bytes`, { path });
    const rel = ArchilWorkspace.#below(path, "a file").join("/");
    // With no length, one byte past the cap is asked for, so a file too big to read whole is seen without a HEAD.
    const last = length === undefined ? offset + READ_MAX : offset + Math.max(length, 1) - 1;
    let answer;
    try {
      answer = await this.#disk.getRange(this.#key(rel), `bytes=${offset}-${last}`);
    } catch (error) {
      // The seam looks the disk up again after a ranged read's 404, so a disk gone at Archil, at the start or mid-run, is
      // its ArchilDiskMissing (no status). A 404 left is a file that is not there, or a folder: the look at what is there
      // tells them apart, and a disk removed in between still fails the read as gone.
      const kind = statusOf(error) === 404
        ? await this.#kind(rel).catch((lookup: unknown) => {
            if (lookup instanceof ArchilDiskMissing) throw this.#failed(lookup, rel, "read");
            return undefined;
          })
        : undefined;
      if (kind === "dir") throw new WorkspaceError("REFUSED", `${show(rel)} is a directory`, { path: rel, cause: error });
      if (statusOf(error) === 501) {
        throw new WorkspaceError("UNAVAILABLE", `${show(rel)} is a symbolic link (an exec made it): Archil's file API does not read one`, { path: rel, cause: error });
      }
      throw this.#failed(error, rel, "read");
    }
    if (answer.status === 416) return new Uint8Array(0);
    // The asked bytes, whether the gateway honoured the range (206) or not (200; the seam took the slice).
    let body = answer.body;
    if (length === undefined && body.length > READ_MAX) {
      throw new WorkspaceError("TOO_LARGE", `${show(rel)} is more than ${READ_MAX} bytes from ${offset}; a read returns at most that (read it in ranges)`, { path: rel });
    }
    if (length !== undefined) body = body.subarray(0, length);
    return body;
  }

  async write(path: string, data: Uint8Array | string): Promise<void> {
    const bytes = bytesOf(data);
    const rel = ArchilWorkspace.#below(path, "a file").join("/");
    try {
      await this.#put(this.#key(rel), () => this.#disk.putObject(this.#key(rel), bytes));
    } catch (error) {
      throw await this.#writeFailed(error, rel, "file", "write");
    }
  }

  /** `data` made at `path` only where nothing is, by the disk's create that never replaces (a conditional PUT,
   *  archil-disk.ts createObject): false, and kept, whatever is there, a file, a link an exec made (the file API lists
   *  one as a file), or a folder. A folder is looked for before the create, since Archil was not seen to refuse a
   *  conditional PUT over one; one made after the look is kept too. */
  async writeNew(path: string, data: Uint8Array | string): Promise<boolean> {
    const bytes = bytesOf(data);
    const rel = ArchilWorkspace.#below(path, "a file").join("/");
    const key = this.#key(rel);
    try {
      if ((await this.#kind(rel)) !== undefined) return false;
      return await this.#put(key, () => this.#disk.createObject(key, bytes));
    } catch (error) {
      const status = statusOf(error);
      if (status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 413 && (await this.#kind(rel).catch(() => undefined)) !== undefined) return false;
      throw await this.#writeFailed(error, rel, "file", "write");
    }
  }

  async append(path: string, data: Uint8Array | string): Promise<void> {
    const bytes = bytesOf(data);
    const rel = ArchilWorkspace.#below(path, "a file").join("/");
    const chunks = Math.max(1, Math.ceil(bytes.length / APPEND_MAX));
    let landed = 0;
    let before: number | undefined;
    try {
      // More than one call: the file's size first, so a failure partway can say exactly how much landed.
      if (chunks > 1) before = await this.#sizeOf(rel).catch(() => undefined);
      // An empty append still makes the file. Each call waits for any exec of this workspace (an exec started between
      // two chunks would hold the folder against the next one), and is acknowledged before the next is made, so they
      // land in order.
      for (let at = 0; at === 0 || at < bytes.length; at += APPEND_MAX) {
        const part = bytes.subarray(at, at + APPEND_MAX);
        await this.#put(this.#key(rel), () => this.#disk.appendObject(this.#key(rel), part));
        landed += part.length;
      }
    } catch (error) {
      const why = await this.#writeFailed(error, rel, "file", "append");
      const status = statusOf(error);
      // A disk that is not there took nothing either.
      // So did a put refused for a folder that could not be made.
      const refused = error instanceof ArchilDiskMissing || error instanceof FolderNotMade || (status !== undefined && status >= 400 && status < 500);
      if (chunks === 1) {
        // A refusal (4xx) applied nothing; any other failure may have come after the bytes were committed.
        if (refused) throw why;
        throw new WorkspaceError(why.code, `the append to ${show(rel)} may also have landed: unknown, re-read the file before retrying: ${why.message}`, { path: rel, cause: error, words: why.words });
      }
      // Part of it may be on the disk. Only what is known is said: the size read back, or else what was acknowledged, with
      // the failed chunk's outcome unknown unless it was refused (as one chunk's refusal applied nothing). A chunk may
      // commit and lose its answer, so a count is never a guess.
      const after = before === undefined ? undefined : await this.#sizeOf(rel).catch(() => undefined);
      const known = before !== undefined && after !== undefined && after - before >= landed && after - before <= bytes.length
        ? `${after - before} of ${bytes.length} bytes were appended (read back from the file: ${after} bytes now, ${before} before)`
        : refused
          ? `${landed} of ${bytes.length} bytes were appended (the chunk that failed was refused, so none of it landed)`
          : `at least ${landed} of ${bytes.length} bytes were appended; the failed chunk may also have landed: unknown, re-read the file before retrying`;
      throw new WorkspaceError(why.code, `${known} to ${show(rel)} before it failed: ${why.message}`, { path: rel, cause: error, words: why.words });
    }
  }

  /** The size of file `rel` from its folder's listing (0 when it is not there yet). */
  async #sizeOf(rel: string): Promise<number> {
    const key = this.#key(rel);
    for await (const page of this.#pages(key, false)) {
      const found = page.objects.find((o) => o.key === key);
      if (found !== undefined) return found.size;
    }
    return 0;
  }

  /** What is at `path`, from its folder's listing: a file (its size, and its time when the listing gives one, else 0),
   *  a directory, or nothing (a file in the place of a folder on the way included). The file API cannot tell a link
   *  from a file (the named limit): a link an exec made is a "file" here, never "link". */
  async stat(path: string): Promise<Stat | undefined> {
    const rel = relativeSegments(path).join("/");
    if (rel === "") return { kind: "dir", size: 0, mtimeMs: 0 };
    try {
      if ((await this.#fileOnTheWay(rel)) !== undefined) return undefined;
      const key = this.#key(rel);
      for await (const page of this.#pages(key, false)) {
        if (page.commonPrefixes.includes(`${key}/`) || page.objects.some((o) => o.key === `${key}/`)) return { kind: "dir", size: 0, mtimeMs: 0 };
        const found = page.objects.find((o) => o.key === key);
        if (found !== undefined) return { kind: "file", size: found.size, mtimeMs: found.mtimeMs ?? 0 };
      }
      return undefined;
    } catch (error) {
      throw this.#failed(error, rel, "stat");
    }
  }

  async list(dir: string): Promise<Entry[]> {
    const rel = relativeSegments(dir).join("/");
    const prefix = `${this.#key(rel)}/`;
    const entries = new Map<string, Entry>();
    try {
      for await (const page of this.#pages(prefix, false)) {
        for (const common of page.commonPrefixes) {
          const name = common.slice(prefix.length).replace(/\/$/, "");
          // A folder of the file API has no time of its own: 0, as stat says.
          if (name !== "" && !name.includes("/")) entries.set(name, { name, kind: "dir", size: 0, mtimeMs: 0 });
        }
        for (const { key, size, mtimeMs } of page.objects) {
          if (!key.startsWith(prefix) || key === prefix) continue;
          const rest = key.slice(prefix.length);
          if (rest.endsWith("/")) entries.set(rest.slice(0, -1), { name: rest.slice(0, -1), kind: "dir", size: 0, mtimeMs: mtimeMs ?? 0 });
          else if (!rest.includes("/")) entries.set(rest, { name: rest, kind: "file", size, mtimeMs: mtimeMs ?? 0 });
        }
      }
    } catch (error) {
      throw this.#failed(error, rel, "list");
    }
    if (entries.size === 0 && rel !== "") {
      const kind = await this.#kind(rel).catch((error: unknown) => { throw this.#failed(error, rel, "list"); });
      if (kind === undefined) throw new WorkspaceError("NOT_FOUND", `${show(rel)} is not there (list; Archil: nothing under ${prefix} on disk ${this.#disk.id})`, { path: rel });
      if (kind === "file") throw new WorkspaceError("REFUSED", `${show(rel)} is not a directory`, { path: rel });
    }
    return [...entries.values()].sort((a, b) => byName(a.name, b.name));
  }

  /** Everything under `dir`, flat: the disk's recursive listing of its prefix, a page (up to 1,000 keys) a call, so a
   *  folder of many folders is a few calls, not one a folder. A folder is its own entry where the disk keeps its key
   *  ("<key>/"). `after` is the disk's start-after, so a caller passing a folder by starts the next listing past it. */
  async *listDeep(dir: string, { after }: { readonly after?: string } = {}): AsyncGenerator<readonly Entry[]> {
    const rel = relativeSegments(dir).join("/");
    const prefix = `${this.#key(rel)}/`;
    let token: string | undefined;
    const seen = new Set<string>();
    do {
      let page: ArchilListPage;
      try {
        page = await this.#disk.listPage(prefix, { recursive: true, ...(token !== undefined ? { token } : after !== undefined ? { startAfter: `${prefix}${after}` } : {}) });
      } catch (error) {
        throw this.#failed(error, rel, "list");
      }
      const entries: Entry[] = [];
      for (const { key, size, mtimeMs } of page.objects) {
        if (!key.startsWith(prefix) || key === prefix) continue;
        const name = key.slice(prefix.length);
        entries.push(name.endsWith("/") ? { name: name.slice(0, -1), kind: "dir", size: 0, mtimeMs: mtimeMs ?? 0 } : { name, kind: "file", size, mtimeMs: mtimeMs ?? 0 });
      }
      yield entries;
      token = page.next;
      if (token !== undefined && seen.has(token)) break;
      if (token !== undefined) seen.add(token);
    } while (token !== undefined);
  }

  async mkdir(dir: string): Promise<void> {
    const rel = relativeSegments(dir).join("/");
    try {
      // A directory is a key ending in "/"; a parent that is not there is made first (#put), and one already there is
      // left as it is.
      await this.#put(`${this.#key(rel)}/`, () => this.#disk.putObject(`${this.#key(rel)}/`, new Uint8Array(0)));
    } catch (error) {
      throw await this.#writeFailed(error, rel, "dir", "mkdir");
    }
  }

  /** The root made on the disk when it is not there yet: true when this call made it. One already there is not put
   *  again, so a computer whose mount holds it (Archil's write delegation refuses a put there) never stands in the way.
   *  A root not there is made from the top down: the folder above it is put first (a fresh run has neither, and a put
   *  under a folder not there is 404 on an Archil that makes no parent, which #put then walks up from), so the root's
   *  own put lands at once. That first put is only a head start: whatever it meets, the root's put decides. A failure
   *  throws, in Archil's words. */
  async ensureRoot(): Promise<boolean> {
    const marker = `${this.#root}/`;
    try {
      for await (const page of this.#pages(this.#root, false)) {
        if (page.commonPrefixes.includes(marker) || page.objects.some((o) => o.key === marker)) return false;
      }
      const cut = this.#root.lastIndexOf("/");
      if (cut > 0) {
        const above = `${this.#root.slice(0, cut)}/`;
        await this.#put(above, () => this.#disk.putObject(above, new Uint8Array(0))).catch(() => undefined);
      }
      await this.#put(marker, () => this.#disk.putObject(marker, new Uint8Array(0)));
      return true;
    } catch (error) {
      throw this.#failed(error, "", "mkdir");
    }
  }

  async grep(pattern: string, options: GrepOptions = {}): Promise<GrepResult> {
    try {
      new RegExp(pattern);
    } catch (error) {
      throw new WorkspaceError("REFUSED", `${JSON.stringify(pattern)} is not a regex: ${(error as Error).message}`, { cause: error });
    }
    if (NOT_RIPGREP.test(pattern)) {
      throw new WorkspaceError("REFUSED", `${JSON.stringify(pattern)}: the disk's grep runs ripgrep's regex, which has no lookaround and no backreference`);
    }
    if (options.glob !== undefined && options.glob.length > GLOB_MAX) {
      throw new WorkspaceError("REFUSED", `grep's glob is ${options.glob.length} characters; at most ${GLOB_MAX}`);
    }
    const max = options.max ?? GREP_MAX;
    if (!Number.isSafeInteger(max) || max < 1) throw new WorkspaceError("REFUSED", "grep's max is a whole number, 1 or more");
    const timeMs = options.timeMs ?? GREP_TIME_MS;
    if (!Number.isFinite(timeMs) || timeMs <= 0) throw new WorkspaceError("REFUSED", "grep's timeMs is a number above 0");
    const from = relativeSegments(options.path ?? "").join("/");
    const skip = options.skip === undefined ? undefined : skipSegments(options.skip);
    // ONE deadline for all of it, from now: the path's check, the disk's grep, and the size checks' listings. Past it,
    // grep returns what it has (truncated "time"), whatever the disk is still doing.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.min(timeMs, GREP_TIME_MS) + GREP_CALL_GRACE_MS); });
    try {
      return await this.#grep(pattern, options, from, skip, max, timeMs, late);
    } finally {
      clearTimeout(timer);
    }
  }

  async #grep(pattern: string, options: GrepOptions, from: string, skip: readonly string[] | undefined, max: number, timeMs: number, late: Promise<"late">): Promise<GrepResult> {
    const kind = await Promise.race([quiet(this.#kind(from)), late]).catch((error: unknown) => { throw this.#failed(error, from, "grep"); });
    if (kind === "late") return { matches: [], truncated: "time" };
    if (kind === undefined) throw new WorkspaceError("NOT_FOUND", `${show(from)} is not there`, { path: from });
    const limit = Math.min(max, GREP_MAX);
    // ripgrep matches a glob with no "/" against a file's name, and one with a "/" against its path from the directory
    // searched; the port's "/" glob is from the root, so under a path it is matched here instead.
    let globs: string[] | undefined;
    let only: ((path: string) => boolean) | undefined;
    let directory = this.#key(from);
    let recursive = true;
    if (kind === "file") {
      // One file: its folder, not walked down, with a glob of its name; a glob given too is matched here.
      const cut = from.lastIndexOf("/");
      const name = from.slice(cut + 1);
      if (options.glob !== undefined && !globMatcher(options.glob)(options.glob.includes("/") ? from : name)) return { matches: [], truncated: false };
      directory = this.#key(cut === -1 ? "" : from.slice(0, cut));
      globs = [literalGlob(name)];
      recursive = false;
      only = (path) => path === from;
    } else if (options.glob !== undefined) {
      if (!options.glob.includes("/") || from === "") globs = [ripgrepGlob(options.glob)];
      else {
        only = globMatcher(options.glob);
      }
    }
    // The disk's grep takes no folder to skip, and ripgrep's globs never fold names: the skipped folder's matches are
    // dropped here, from as many as the disk gives (GREP_MAX), before `max` cuts.
    if (skip !== undefined) {
      const kept = only;
      only = (path) => foldedBelow(path.split("/"), skip) === undefined && (kept === undefined || kept(path));
    }
    // The disk's deadline is in whole seconds, at least one.
    const seconds = Math.max(1, Math.ceil(Math.min(timeMs, GREP_TIME_MS) / 1000));
    let answer;
    try {
      answer = await Promise.race([quiet(this.#disk.grep({
        directory, pattern, recursive,
        maxResults: only === undefined || kind === "file" ? limit : GREP_MAX,
        maxDurationSeconds: seconds,
        ...(globs === undefined ? {} : { globs }),
      })), late]);
    } catch (error) {
      if (statusOf(error) === 400) throw new WorkspaceError("REFUSED", `the disk's grep refused ${JSON.stringify(pattern)}: ${describe(error)}`, { path: from, cause: error });
      throw this.#failed(error, from, "grep");
    }
    if (answer === "late") return { matches: [], truncated: "time" };
    const truncatedBy = answer.stoppedReason === "completed" ? false : answer.stoppedReason === "max_results" ? "max" : answer.stoppedReason === "deadline" ? "time" : undefined;
    if (truncatedBy === undefined) {
      throw new WorkspaceError("UNAVAILABLE", `the disk's grep stopped "${answer.stoppedReason}": part of it failed (a pattern ripgrep cannot run, or a file it could not read)`, { path: from });
    }
    const base = `${this.#root}/`;
    const found = answer.matches.filter(({ file }) => file.startsWith(base));
    // A match counts only from a regular file of the run's folder whose line, read back through the file API, is the
    // line the disk's grep returned, all under the same deadline (a match not checked by then is left out, and the
    // answer is truncated "time"):
    // - the disk's grep follows a symbolic link to a file, resolved from the disk's root, not the run's folder: a link an
    //   exec made to another folder's file is searched as if it were here, and the link can be swapped for a file of the
    //   run's own after the grep. The file API reads no link (it answers 501), and the run cannot write the other
    //   file's line without already holding it. A hard link is a regular file and reads back: none can be made while no
    //   mount the run can write to holds two folders of the disk, or its root (an exec mounts the run's folder and its
    //   spill, each its own device; a computer the run's folder). A mount like that would need a check of its own here;
    // - a file over GREP_FILE_MAX is skipped, as Local skips it: the disk's grep has no size option, so the sizes are
    //   read from the matched folders' listings (one per folder), which show a link with 0 bytes.
    // Each matched folder is listed, its files' paths tested against the glob (once a file, on serve's own thread, in
    // slices of GREP_SLICE_MS between turns of the event loop) and read back, apart from the others.
    let pastDeadline = false;
    void late.then(() => { pastDeadline = true; });
    let slice = performance.now();
    const turn = async (): Promise<void> => {
      if (performance.now() - slice <= GREP_SLICE_MS) return;
      await new Promise((resolve) => setImmediate(resolve));
      slice = performance.now();
    };
    let reading = 0;
    const waiting: (() => void)[] = [];
    const slot = async (): Promise<void> => {
      if (reading < GREP_READ_BACK_AT_ONCE) { reading++; return; }
      await new Promise<void>((resolve) => waiting.push(resolve));
    };
    const free = (): void => { const next = waiting.shift(); if (next) next(); else reading--; };
    let budget = GREP_READ_BACK_MAX;
    let short = false;
    const read = new Map<string, Map<number, string>>();
    const readOne = async (file: string, lines: ReadonlySet<number>): Promise<void> => {
      const last = Math.max(...lines);
      const chunks: Uint8Array[] = [];
      let at = 0;
      let breaks = 0;
      while (breaks < last && at < GREP_FILE_MAX) {
        if (pastDeadline) return;
        if (budget <= 0) { short = true; return; }
        const size = Math.min(GREP_READ_CHUNK, GREP_FILE_MAX - at, budget);
        budget -= size;
        let got;
        try {
          got = await this.#disk.getRange(file, `bytes=${at}-${at + size - 1}`);
        } catch (error) {
          // A link (501), or a file gone since (404): nothing of it counts.
          if (statusOf(error) === 501 || statusOf(error) === 404) return;
          throw error;
        }
        if (got.status === 416 || got.body.length === 0) break;
        chunks.push(got.body);
        for (let cut = got.body.indexOf(0x0a); cut !== -1; cut = got.body.indexOf(0x0a, cut + 1)) breaks++;
        at += got.body.length;
        if (got.body.length < size) break;
      }
      const text = Buffer.concat(chunks).toString("utf8").split("\n");
      read.set(file, new Map([...lines].map((line) => [line, (text[line - 1] ?? "").replace(/\r$/, "")])));
    };
    const folderOf = (file: string): string => file.slice(0, file.lastIndexOf("/") + 1);
    const byFolder = new Map<string, Map<string, Set<number>>>();
    for (const { file, line } of found) {
      const folder = folderOf(file);
      const files = byFolder.get(folder) ?? new Map<string, Set<number>>();
      byFolder.set(folder, files);
      const lines = files.get(file) ?? new Set<number>();
      files.set(file, lines);
      lines.add(line);
    }
    const checkFolder = async (folder: string, files: Map<string, Set<number>>): Promise<void> => {
      const sized = new Set<string>();
      for await (const page of this.#pages(folder, false)) for (const { key, size } of page.objects) if (size > 0 && size <= GREP_FILE_MAX) sized.add(key);
      for (const [file, lines] of files) {
        if (pastDeadline) return;
        if (!sized.has(file)) continue;
        await turn();
        if (only !== undefined && !only(file.slice(base.length))) continue;
        await slot();
        try {
          await readOne(file, lines);
        } finally {
          free();
        }
      }
    };
    const checked = await Promise.race([quiet(Promise.all([...byFolder].map(([folder, files]) => checkFolder(folder, files)))), late])
      .catch((error: unknown) => { throw this.#failed(error, from, "grep"); });
    const matches: GrepMatch[] = [];
    for (const { file, line, text } of found) {
      const said = text.replace(/\r?\n$/, "");
      if (read.get(file)?.get(line) !== said) continue;
      matches.push({ path: file.slice(base.length), line, text: said.slice(0, GREP_LINE_MAX) });
    }
    matches.sort((a, b) => byName(a.path, b.path) || a.line - b.line);
    if (checked === "late") return { matches: matches.slice(0, max), truncated: "time" };
    if (matches.length > max) return { matches: matches.slice(0, max), truncated: "max" };
    if (short) return { matches, truncated: "max" };
    return { matches, truncated: truncatedBy };
  }

  async remove(path: string, options: { readonly recursive?: boolean; readonly force?: boolean } = {}): Promise<void> {
    const segments = relativeSegments(path);
    if (segments.length === 0) throw new WorkspaceError("REFUSED", "the workspace's root is never removed", { path: "" });
    const rel = segments.join("/");
    const key = this.#key(rel);
    try {
      await this.#execs;
      const kind = await this.#kind(rel);
      if (kind === undefined) {
        if (options.force) return;
        throw new WorkspaceError("NOT_FOUND", `${show(rel)} is not there`, { path: rel });
      }
      if (kind === "file") {
        await this.#settle(rel, () => this.#disk.deleteObject(key));
        return;
      }
      // The tree, one folder's listing at a time: a flat listing is files only, so a folder holding nothing would not be
      // seen. A link is listed as a file (Archil cannot tell them apart), so it is removed as one and never walked into.
      const files: string[] = [];
      const folders: string[] = [];
      const queue = [`${key}/`];
      const seen = new Set(queue);
      while (queue.length > 0) {
        const folder = queue.shift()!;
        folders.push(folder);
        for await (const page of this.#pages(folder, false)) {
          for (const common of page.commonPrefixes) if (!seen.has(common)) { seen.add(common); queue.push(common); }
          for (const { key: found } of page.objects) {
            if (found === folder) continue;
            if (!found.endsWith("/")) files.push(found);
            else if (!seen.has(found)) { seen.add(found); queue.push(found); }
          }
        }
        if (!options.recursive && (files.length > 0 || queue.length > 0)) {
          throw new WorkspaceError("REFUSED", `${show(rel)} is a directory that is not empty (remove it with recursive)`, { path: rel });
        }
      }
      if (files.length > 0) {
        const errors = await this.#settle(rel, () => this.#disk.deleteObjects(files));
        // The bulk answer lists a key's refusal with no status, so each refused key is deleted again alone, where a hold
        // answers 409 and is waited on as any other (FolderHeld past the wait).
        for (const refused of errors) {
          await this.#settle(rel, () => this.#disk.deleteObject(refused.key)).catch((error: unknown) => {
            if (error instanceof FolderHeld) throw error;
            // Archil's words for the file it kept go to the runner log; the agent reads how many, and serve's words.
            const said = archilSaid(error, DISK_AT);
            this.#tell.log(providerErrorLine(this.#tell.runId, DISK_AT.site, said.class, `remove ${show(refused.key)}: ${archilAnswer(error)}`, this.#tell.secrets));
            throw asOwnWords(new WorkspaceError("UNAVAILABLE", `${errors.length} of ${files.length} files under ${show(rel)} were not removed: ${said.words}`, { path: rel, cause: error }));
          });
        }
      }
      // Folders in the reverse of the order they were found (every folder after its parent), so each is empty when it goes.
      for (const folder of folders.reverse()) await this.#settle(rel, () => this.#disk.deleteObject(folder));
      if ((await this.#kind(rel)) !== undefined) throw new WorkspaceError("UNAVAILABLE", `${show(rel)} is still there after its remove`, { path: rel });
    } catch (error) {
      throw this.#failed(error, rel, "remove");
    }
  }

  async exec(argv: readonly string[], options: ExecOptions): Promise<ExecResult> {
    if (!Array.isArray(argv) || argv.length === 0 || !argv.every((arg) => typeof arg === "string" && !arg.includes("\0")) || argv[0] === "") {
      throw new WorkspaceError("REFUSED", "exec takes argv: a program and its arguments, strings with no NUL");
    }
    if (argv[0]!.includes("=")) throw new WorkspaceError("REFUSED", `${JSON.stringify(argv[0])}: a program's name here has no "="`);
    const env = options.env;
    if (typeof env !== "object" || env === null || !Object.entries(env).every(([key, value]) => key !== "" && !/[=\0]/.test(key) && typeof value === "string" && !value.includes("\0"))) {
      throw new WorkspaceError("REFUSED", "exec's env is the whole environment: names and string values, with no NUL or \"=\" in a name");
    }
    const { timeoutMs } = options;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new WorkspaceError("REFUSED", "exec's timeoutMs is a number above 0");
    if (timeoutMs > COMMAND_MAX_MS) {
      throw new WorkspaceError("REFUSED", `an Archil exec is cut at ${MAX_EXEC_MS / 1000} s, and a command may have ${COMMAND_MAX_MS / 1000} s of it: ${timeoutMs} ms is more`);
    }
    const maxOutput = options.maxOutput ?? EXEC_OUTPUT_MAX;
    if (!Number.isSafeInteger(maxOutput) || maxOutput < 0) throw new WorkspaceError("REFUSED", "exec's maxOutput is a whole number, 0 or more");
    const cwd = relativeSegments(options.cwd ?? "");
    const { signal } = options;
    if (signal?.aborted) throw abortError(signal);
    // onOutput gets all of the output (up to the port's own cap, EXEC_OUTPUT_MAX), the result its first maxOutput.
    const readBack = options.onOutput ? Math.max(maxOutput, EXEC_OUTPUT_MAX) : maxOutput;
    const run = async (): Promise<ExecResult> => {
      if (signal?.aborted) throw abortError(signal);
      if (!this.#rooted) await this.#makeRoot();
      // This exec's files in the spill folder, beside the workspace's folder: stdin, and the output read back.
      const name = spillName();
      const files = spillKeys(this.#spill, name);
      try {
        // A small stdin (a token's header) rides in the exec's line, never on the disk (archil-exec.ts INLINE_STDIN_MAX),
        // which other clients of the disk may read.
        const inline = options.stdin !== undefined && options.stdin.length <= INLINE_STDIN_MAX ? options.stdin : undefined;
        if (options.secretStdin === true && options.stdin !== undefined && inline === undefined) {
          throw new WorkspaceError("REFUSED", `a secret stdin rides in an Archil exec's line, which carries ${INLINE_STDIN_MAX} bytes at most: ${options.stdin.length} were given, and a secret is never staged on the disk`);
        }
        if (options.stdin !== undefined && inline === undefined) {
          const stdin = options.stdin;
          await this.#settle("", () => this.#disk.putObject(files.in, stdin)).catch((error: unknown) => { throw this.#failed(error, "", "exec's stdin"); });
        }
        let job: ExecJob = {
          root: this.#root, spill: this.#spill, name, cwd, argv, env, timeoutMs, maxOutput: readBack, queueMs: this.#queueMs,
          stdin: options.stdin !== undefined && inline === undefined, ...(inline === undefined ? {} : { stdinBytes: inline }), tell: this.#tell, ...(this.#image === undefined ? {} : { image: this.#image }),
        };
        if (options.mounts !== undefined) job = { ...job, mounts: extraMounts(options.mounts) };
        const deny = options.network === "deny";
        let read: ExecResult | undefined;
        if (deny && this.#egressOpen === undefined) {
          try {
            read = await archilExec(this.#disk, { ...job, network: DENY_EGRESS });
          } catch (error) {
            // Archil's plan takes no network policy: nothing ran, so the command runs again with the network open.
            if (!(error instanceof ArchilEgressRefused)) throw error;
            this.#egressOpen = error.message;
            // The caller gave up while Archil answered: the command it no longer waits for is not started now.
            if (signal?.aborted) throw abortError(signal);
          }
        }
        read ??= await archilExec(this.#disk, job);
        // Archil answers once the command has ended: each stream once, whole. An error the caller's callback throws is
        // not the call's.
        const warning = deny && this.#egressOpen !== undefined ? `agentrun: this command ran with the network open. ${this.#egressOpen}\n` : "";
        const stderr = Buffer.from(`${warning}${read.stderr}`, "utf8");
        for (const chunk of [{ stream: "stdout", data: read.stdout }, { stream: "stderr", data: stderr }] as const) {
          try { options.onOutput?.(chunk); } catch { /* the caller's callback */ }
        }
        const cut = read.stdout.length > maxOutput || stderr.length > maxOutput;
        return { ...read, stdout: read.stdout.subarray(0, maxOutput), stderr: stderr.subarray(0, maxOutput).toString("utf8"), truncated: read.truncated || cut };
      } finally {
        // Every path (done, timed out, failed): this exec's files go. A delete that fails is tried once more; what
        // still stays is reported, and it (or what a killed exec leaves) the next sweep() takes, or names if it cannot.
        await this.#deleteSpill([files.in, files.out, files.err]);
      }
    };
    const done = this.#execs.then(run, run);
    this.#execs = done.catch(() => undefined);
    if (signal === undefined) return done;
    // Archil's serverless exec cannot be stopped once it is sent (a known limit): an abort answers at once, and the
    // command runs on to its own deadline, holding the folder, so this workspace's later execs and writes still wait
    // for it. One not yet sent is never sent.
    return new Promise<ExecResult>((resolve, reject) => {
      const onAbort = (): void => reject(abortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      done.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  /** The root and its spill folder made on the disk: an exec mounts both, so they have to be there. Called inside the
   *  exec queue, so it does not wait for it. */
  async #makeRoot(): Promise<void> {
    for (const folder of [this.#root, this.#spill]) {
      await this.#put(`${folder}/`, () => this.#disk.putObject(`${folder}/`, new Uint8Array(0)), true).catch((error: unknown) => { throw this.#failed(error, "", "mkdir"); });
    }
    this.#rooted = true;
  }

  /** One exec's spill files deleted, failed deletes tried once more. Whatever still stays is reported (onCleanupFailed)
   *  and is the next sweep's. */
  async #deleteSpill(keys: readonly string[]): Promise<void> {
    let left: readonly { readonly key: string; readonly why: string }[] = keys.map((key) => ({ key, why: "" }));
    for (let attempt = 0; attempt < 2 && left.length > 0; attempt++) {
      if (attempt > 0) await pause(200);
      const keysLeft = left.map(({ key }) => key);
      left = await this.#disk.deleteObjects(keysLeft).then(
        (errors) => errors.map((error) => ({ key: error.key, why: `${error.code ?? ""} ${error.message ?? ""}`.trim() })),
        (error: unknown) => keysLeft.map((key) => ({ key, why: describe(error) })),
      );
    }
    if (left.length === 0) return;
    const message = `${left.length} of an exec's spill files stayed after its cleanup (the next sweep() takes them): ${left.map(({ key, why }) => `${key}${why === "" ? "" : ` (${why})`}`).join(", ")}`;
    try { this.#onCleanupFailed(message); } catch { /* the caller's callback */ }
  }

  /** What a killed exec, a crash or a failed cleanup left in the spill folder, removed, its folders included: for the
   *  run's start and its end. It takes its turn in this workspace's exec queue (after the execs before it, before those
   *  after it), touches nothing in the workspace's folder, and fails, naming what stayed, if it cannot clear it. */
  async sweep(): Promise<void> {
    const run = (): Promise<void> => this.#sweep();
    const done = this.#execs.then(run, run);
    this.#execs = done.catch(() => undefined);
    return done;
  }

  async #sweep(): Promise<void> {
    const prefix = `${this.#spill}/`;
    const files: string[] = [];
    const folders = new Set<string>();
    try {
      for await (const page of this.#pages(prefix, true)) {
        for (const { key } of page.objects) {
          if (key === prefix || !key.startsWith(prefix)) continue;
          if (key.endsWith("/")) folders.add(key);
          else files.push(key);
          // Every folder between the spill folder and what is in it.
          for (let cut = key.indexOf("/", prefix.length); cut !== -1 && cut < key.length - 1; cut = key.indexOf("/", cut + 1)) folders.add(key.slice(0, cut + 1));
        }
      }
      if (files.length > 0) {
        const errors = await this.#disk.deleteObjects(files);
        if (errors.length > 0) throw new Error(`${errors.length} of ${files.length} files stayed, ${errors[0]!.key} first: ${errors[0]!.code ?? ""} ${errors[0]!.message ?? ""}`.trim());
      }
      // Folders deepest first, so each is empty when it goes.
      for (const folder of [...folders].sort((a, b) => b.split("/").length - a.split("/").length || byName(b, a))) await this.#disk.deleteObject(folder);
    } catch (error) {
      throw this.#failed(error, "", "sweep of the exec spill folder");
    }
  }

  /** No computer: every background call is REFUSED, cause no-computer. */
  readonly process = noProcesses;

  /** The Archil mount of the root with `token` (and the view's `viewToken`): refused without a region and a token
   *  function, and a view without its own token function. */
  #mount(token: string, viewToken: string): MountSpec {
    if (this.#region === undefined || this.#mountToken === undefined) throw new WorkspaceError("REFUSED", NOT_IN_A_COMPUTER);
    if (this.#view && this.#viewToken === undefined) throw new WorkspaceError("REFUSED", "the workspace view mounts with a read-only disk user of its own, and this workspace has none to mint");
    return { kind: "archil", disk: this.#disk.id, region: this.#region, folder: this.#root, token, ...(this.#view ? { view: true, viewToken } : {}) };
  }

  /** The Archil mount a computer makes of this folder: the disk, its region, the root as the folder, and the token; with
   *  the view, the view's read-only token too. */
  async mountSpec(): Promise<MountSpec> {
    this.#mount("", "");
    const token = await this.#mountToken!();
    return this.#mount(token, this.#view ? await this.#viewToken!() : "");
  }

  async attach(computer: AttachableComputer, check: MountCheck): Promise<Workspace> {
    // The computer module's read-back never holds the token, so the mount is compared without one. A synced folder
    // reads back with no source: the runner pushed this folder into it (synced-folder.ts).
    await checkReadBack(computer, check.sync ? { kind: "sync" } : this.#mount("", ""), check);
    // The computer syncs the mount after each changing call (the attach contract), and a synced folder's client lands
    // the delta here before each answers: nothing more to make durable here.
    return attachedWorkspace(this, computer, { synced: async () => true });
  }

  /** The folder as a synced folder's runner keeps it (synced-folder.ts): its files and directories through the file
   *  API, each write after this workspace's execs; its modes and links, which the file API keeps no record of, in
   *  sync.json beside it (syncMetaOf). A failed write answers in words, kind limit where the disk took too much. */
  syncStore(): FolderStore {
    const meta = syncMetaOf(this.#root);
    const wrote = async (path: string, what: string, call: (key: string) => Promise<unknown>): Promise<Result<void>> => {
      try {
        const rel = relativeSegments(path).join("/");
        const key = this.#key(rel);
        // A put or a folder makes the folders above it that are not there; a remove makes none.
        await (what === "remove" ? this.#write(rel, () => call(key)) : this.#put(what === "mkdir" ? `${key}/` : key, () => call(key)));
        return { ok: true, value: undefined };
      } catch (error) {
        return refusedAs(this.#failed(error, path, what));
      }
    };
    // A failure Archil's said in serve's words, its code the class it was sorted as, so a later site sorts it the same,
    // and the mark that it was said and logged kept, so a later site neither sorts nor logs it again.
    const refusedAs = (why: WorkspaceError): Result<void> => {
      const sorted = sortedAs.get(why);
      const error = { code: why.code === "TOO_LARGE" ? "limit" as const : sorted ? CLASS_CODE[sorted] : "refused" as const, message: why.message };
      return { ok: false, error: isOwnWords(why) ? asOwnWords(error) : error };
    };
    return {
      put: (path, body) => wrote(path, "put", (key) => this.#disk.putObject(key, body)),
      // A file in pieces, SYNC_PART_BYTES held at a time: one part alone is one put; more are a multipart upload, which
      // puts nothing at the key until it completes, and is aborted where it does not. A try #put makes again (the folders
      // above the key made after a 404) goes on from the part it stopped at. A failure of `chunks` (the computer's read)
      // is thrown as it is, never sorted or logged as the disk's. Pieces that come to more or fewer bytes than `size` are
      // refused before anything is committed, so a stream that ends early never replaces a file with its start.
      putStream: async (path, size, chunks) => {
        const parts = new Parts(chunks, SYNC_PART_BYTES);
        let got = 0;
        const counted = (part: Uint8Array | undefined): Uint8Array | undefined => {
          got += part?.length ?? 0;
          if (part === undefined ? got !== size : got > size) {
            throw new WorkspaceError("REFUSED", `put ${show(path)}: its pieces came to ${part === undefined ? got : `more than ${size}`} bytes, not the ${size} it was given as; nothing was put`, { path });
          }
          return part;
        };
        let broke: { error: unknown } | undefined;
        const source = async <T>(read: () => Promise<T>): Promise<T> => {
          try {
            return await read();
          } catch (error) {
            broke = { error };
            throw error;
          }
        };
        let key: string | undefined;
        let uploadId: string | undefined;
        const done: UploadedPart[] = [];
        let pending: Uint8Array | undefined;
        try {
          const rel = relativeSegments(path).join("/");
          const at = this.#key(rel);
          key = at;
          pending = counted(await source(() => parts.next()));
          if (pending === undefined || !(await source(() => parts.more()))) {
            if (pending !== undefined) counted(undefined);
            const whole = pending ?? new Uint8Array(0);
            await this.#put(at, () => this.#disk.putObject(at, whole));
            return { ok: true, value: undefined };
          }
          await this.#put(at, async () => {
            uploadId ??= await this.#disk.createUpload(at);
            for (;;) {
              pending ??= counted(await source(() => parts.next()));
              if (pending === undefined) break;
              done.push(await this.#disk.uploadPart(at, uploadId, done.length + 1, pending));
              pending = undefined;
            }
            await this.#disk.completeUpload(at, uploadId, done);
          });
          uploadId = undefined;
          return { ok: true, value: undefined };
        } catch (error) {
          if (key !== undefined && uploadId !== undefined) await this.#disk.abortUpload(key, uploadId).catch(() => undefined);
          if (broke !== undefined) throw broke.error;
          return refusedAs(this.#failed(error, path, "put"));
        }
      },
      mkdir: (path) => wrote(path, "mkdir", (key) => this.#disk.putObject(`${key}/`, new Uint8Array(0))),
      remove: (path, type) => wrote(path, "remove", (key) => this.#disk.deleteObject(type === "dir" ? `${key}/` : key)),
      meta: async (folder) => {
        try {
          await this.#put(meta, () => this.#disk.putObject(meta, Buffer.from(JSON.stringify(folder))));
          return { ok: true, value: undefined };
        } catch (error) {
          return refusedAs(this.#failed(error, "", "the folder's sync.json: write"));
        }
      },
      entries: (onPage) => this.#syncEntries(onPage),
      read: (path, size) => this.#syncRead(path, size),
      readMeta: async () => {
        let got: { readonly status: number; readonly body: Uint8Array };
        try {
          got = await this.#disk.getRange(meta, `bytes=0-${SYNC_META_MAX - 1}`);
        } catch (error) {
          if (statusOf(error) === 404) return undefined;
          throw this.#failed(error, "", "the folder's sync.json: read");
        }
        return got.status === 416 ? undefined : folderMetaOf(got.body);
      },
    };
  }

  /** The first `size` bytes of file `path`, fewer where it is shorter now, as one ranged read's body streams: each chunk
   *  handed on as it comes, so what is held is a chunk, never the file, and the file is one request. A read Archil fails
   *  throws in serve's words. */
  async *#syncRead(path: string, size: number): AsyncGenerator<Uint8Array> {
    if (size === 0) return;
    let key: string;
    try {
      key = this.#key(relativeSegments(path).join("/"));
    } catch (error) {
      throw this.#failed(error, path, "read");
    }
    const chunks = this.#disk.getRangeStream(key, `bytes=0-${size - 1}`)[Symbol.asyncIterator]();
    try {
      for (;;) {
        let step: IteratorResult<Uint8Array>;
        try {
          step = await chunks.next();
        } catch (error) {
          throw this.#failed(error, path, "read");
        }
        if (step.done) return;
        yield step.value;
      }
    } finally {
      await chunks.return?.();
    }
  }

  /** Every file and directory under the root, each once, a directory before what is in it. A key the relative-path rule
   *  refuses throws in serve's own words, naming the fix; a listing Archil fails, in serve's words for its class, Archil's
   *  own on one runner log line (failed), so the claim that reads it never takes it for its computer provider's.
   *  `onPage`: told each page of the listing read (FolderStore.entries). */
  async *#syncEntries(onPage?: () => void): AsyncGenerator<StoredEntry> {
    const prefix = `${this.#root}/`;
    const seen = new Set<string>();
    const pages = this.#pages(prefix, true);
    for (;;) {
      let next: IteratorResult<ArchilListPage>;
      try {
        next = await pages.next();
      } catch (error) {
        throw this.#failed(error, "", "list");
      }
      if (next.done) return;
      onPage?.();
      const page = next.value;
      for (const [key, size] of [...page.objects.map((object) => [object.key, object.size] as const), ...page.commonPrefixes.map((common) => [common, 0] as const)]) {
        if (!key.startsWith(prefix)) continue;
        const dir = key.endsWith("/");
        const path = key.slice(prefix.length, dir ? -1 : undefined);
        if (path === "") continue;
        const problem = folderPathProblem(path);
        if (problem !== undefined) throw asOwnWords(new WorkspaceError("REFUSED", `the run's folder on the disk holds ${JSON.stringify(path)}, which ${problem}, so it can't be synced: rename or remove it`, { path }));
        const parts = path.split("/");
        for (let cut = 1; cut < parts.length; cut++) {
          const up = parts.slice(0, cut).join("/");
          if (seen.has(up)) continue;
          seen.add(up);
          yield { path: up, type: "dir", size: 0 };
        }
        if (seen.has(path)) continue;
        seen.add(path);
        yield { path, type: dir ? "dir" : "file", size: dir ? 0 : size };
      }
    }
  }
}

/** The most bytes a folder's sync.json is read of. */
const SYNC_META_MAX = 32 * 1024 * 1024;

/** Where a synced folder's modes and links are kept: beside its root, never inside it, as its spill folder is. A run's
 *  ".../runs/<run>/work" keeps them in ".../runs/<run>/sync.json"; any other root in "<root>.sync.json". */
export const syncMetaOf = (root: string): string => (root.endsWith("/work") ? `${root.slice(0, -"/work".length)}/sync.json` : `${root}.sync.json`);

/** sync.json's bytes as a FolderMeta: each mode a whole permission number, each link's target text; anything else in it
 *  is left out. Bytes that are no JSON object throw in words. */
function folderMetaOf(bytes: Uint8Array): FolderMeta {
  let read: unknown;
  try {
    read = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch (error) {
    throw new WorkspaceError("UNAVAILABLE", `the folder's sync.json is not JSON: ${describe(error)}`);
  }
  const record = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
  const { modes, links } = record(read);
  return {
    modes: Object.fromEntries(Object.entries(record(modes)).filter((pair): pair is [string, number] => Number.isInteger(pair[1]) && (pair[1] as number) >= 0 && (pair[1] as number) <= 0o7777)),
    links: Object.fromEntries(Object.entries(record(links)).filter((pair): pair is [string, string] => typeof pair[1] === "string" && !pair[1].includes("\0"))),
  };
}

/** A Workspace on folder `root` of Archil disk `disk` (a relative key, e.g. agents/<agent>/runs/<run>/work). */
/** ExecOptions.mounts checked: each name lowercase letters, never the exec's own two; each folder a key from the disk's
 *  root of plain segments (no ".", "..", empty or link-like part). */
function extraMounts(mounts: Readonly<Record<string, string>>): Record<string, string> {
  const checked: Record<string, string> = {};
  for (const [name, folder] of Object.entries(mounts)) {
    if (!/^[a-z]{1,32}$/.test(name) || name === EXEC_MOUNT || name === SPILL_MOUNT) throw new WorkspaceError("REFUSED", `${JSON.stringify(name)} is no name for an exec's mount: lowercase letters, never "${EXEC_MOUNT}" or "${SPILL_MOUNT}"`);
    const parts = folder.split("/");
    if (!parts.every((part) => /^[A-Za-z0-9._@-]{1,255}$/.test(part) && part !== "." && part !== "..")) throw new WorkspaceError("REFUSED", `${JSON.stringify(folder)} is no folder of the disk for an exec's mount`);
    checked[name] = folder;
  }
  return checked;
}

export const archilWorkspace = (disk: ArchilDisk, root: string, options?: ArchilWorkspaceOptions): ArchilWorkspace => new ArchilWorkspace(disk, root, options);
export type { ArchilWorkspace };
