// Uploads in Mode 2 (Archil settings set): kept on the server's own Archil disk, never on its data directory, and copied
// into a run's folder by the server when it starts the run, so a runner reads no upload and needs no disk of the server's.
//
// - The uploads disk: one per server, named agentrun-<server id>-files (uploadsDiskName; an agent's is
//   agentrun-<server id>-i-<agent id>, workspace/run-disk.ts), made by the first upload (POST /v2/files) and found by
//   name after. Reads (GET, DELETE, a run's file_ids) never make it: with none there, this server keeps no file.
// - Each file is files/<file_id>/ on it, as Mode 1 keeps <data>/files/<file_id>/ (uploads.ts): its bytes (`bytes`) and
//   its record (`file.json`, the contract's File), the record written after the bytes, so a file with no record is none.
//   Each run started with it leaves a mark, files/<file_id>/runs/<run id> (the time it was made), which retention reads.
// - Each file is named in the workspaces' index too, files/workspaces/<the workspace's digest, or "unscoped" for an
//   unscoped request's (workspace-scope.ts)>/<file_id>, written before its record and removed after it, so a scoped list
//   reads its own workspace's records alone (WorkspaceUploads.idsIn). The index is trusted once a process has made it
//   whole (index): the first scoped list a process serves starts that, naming every file with no name (one made before
//   the index, or by a server that keeps none, as after a rollback). Once the pass has listed the index and found those,
//   a list reads its own names and theirs until the pass ends, so a restart whose index has none reads no other record.
// - At a run's start with file_ids (placeRunFiles), before its row is written: the run's disk is resolved as its claim
//   resolves it (workspace/run-disk.ts runDiskOf: the launch's, else its agent's, made when the agent has none), and each
//   file is copied into the run's folder at work/inputs/<path> as a claim copies it in Mode 1 (uploads.ts
//   copyFilesInto), all within PLACE_TIMEOUT_MS. Every start on the server shares the copy slots (copySlots): at most
//   PLACE_COPIES_MAX files at a time, at most PLACE_LARGE_COPIES_MAX of them over PLACE_LARGE_OVER_BYTES, so a small
//   file does not wait for another start's large ones. A file
//   whose write got no answer, or a 429 or 5xx, is copied again on ARCHIL_BACKOFF, its turn let go while it waits
//   (workspace/archil-again.ts). A copy that still fails, or whose next try would start past the deadline, refuses the
//   start in words (at the deadline, with the files' number and size), and what it wrote is removed: tried again on the
//   same backoff for UNDO_BUDGET_MS while the start still holds its run id, once when nothing holds it. A start that
//   named its run's id holds it until the removal has ended, after the answer too, and a cancel of that id meanwhile
//   stops the copy (runs-over-store.ts reserveRunId). A folder that still can't be removed is
//   logged ("files: left:", with its disk and key) for a later sweep to find. An upload's writes to the uploads disk
//   are tried the same way, for UPLOAD_WRITE_BUDGET_MS. The launch then says so (RunLaunch.filesPlaced) and names the
//   disk, so the claim mounts that disk and copies nothing.
// - Retention (sweepUploads): a file older than the retention (AGENTRUN_UPLOAD_RETENTION, default 7d; "off" keeps every
//   file) that no run in the store names is deleted. A mark of a run the store no longer has, or keeps only as a deleted
//   run's tombstone (runKeepsUploads), does not count, but a mark younger than MARK_GRACE_MS does: its run may be
//   starting now, its row not yet written. A stopping server ends its sweep first: it leaves a disk read unanswered,
//   starts no other deletion, and waits only for the one under way. The next server's sweep finds the rest.
//
// Mode 1 is uploads.ts alone, unchanged.
import { archilPlacementEnabled, type ArchilSettings, loadArchilSettings, runDiskRegion, serverIdOf } from "./archil-settings.js";
import { ApiError, invalid } from "./errors.js";
import type { KeyEnv } from "./key-meta.js";
import type { RunLaunch } from "./run-launch.js";
import type { Store } from "./store/index.js";
import { serialBy } from "./files.js";
import { createHash } from "node:crypto";
import { type StepFields, stepMarks, stepNow } from "./step-marks.js";
import { ID, type Json } from "./validate.js";
import { ArchilClaimRefused } from "./workspace/archil-claim.js";
import { type ArchilDisk, type ArchilDiskOptions, archilDisk } from "./workspace/archil-disk.js";
import { againAfter, archilAnswer, type Backoff, writeAgain } from "./workspace/archil-again.js";
import { type ProviderTell, redactedProviderText } from "./workspace/provider-error-words.js";
import { availableDisk, diskNamed, ensureDisk } from "./workspace/archil-disks.js";
import { stderrLog } from "./workspace/computer-intervals.js";
import { type ArchilAccount, archilAccount } from "./workspace/archil-key.js";
import type { ArchilControlOptions } from "./workspace/archil-mount-credential.js";
import { archilWorkspace } from "./workspace/archil.js";
import { agentDirName, runKey } from "./workspace/paths.js";
import { serverRunWorkspace } from "./workspace/server-run-workspace.js";
import { type RunDisk, runDiskOf } from "./workspace/run-disk.js";
import { isWorkspaceError, type Workspace, WorkspaceError } from "./workspace/index.js";
import {
  answerOf, copyFilesInto, type FileRecord, fileSeen, type FileUploadAnswer, recordText, INPUTS_DIR, isUploadedFile, MAX_FILES_PER_RUN, MAX_UPLOAD_BYTES, mismatchOf, pathProblem, readyFilesOf, type Received, reservation, sentInOneCall,
  type UploadedFile, type UploadStore, CONTENT_PIECE, piecesOf,
} from "./uploads.js";
import { Readable } from "node:stream";
import type { Making } from "./idempotency.js";
import { uuidv7 } from "./ids.js";
import { type StoreTurn, storeTurns } from "./store-turn.js";
import { workspaceNow } from "./workspace-scope.js";

/** The folder of the uploads disk the files are kept under. */
export const UPLOADS_KEY = "files";
const RECORD = "file.json";
const BYTES = "bytes";
/** The workspaces' index on the uploads disk: a folder per workspace, and one for unscoped requests' files. */
const INDEX = "workspaces";
/** The folder in the index of `workspace`'s files: its digest (a name the disk always takes, never "unscoped"), or
 *  "unscoped" for an unscoped request's. */
const indexOf = (workspace: string | undefined): string =>
  `${INDEX}/${workspace === undefined ? "unscoped" : createHash("sha256").update(workspace).digest("hex").slice(0, 32)}`;
/** How many records an index pass reads at a time. */
const INDEX_BATCH = 64;
/** The uploads disks this process found its index whole on (WorkspaceUploads.index), by their stores' shared turns map:
 *  one per disk per process (archilUploads turnsOf). A whole index is never taken on the disk's word, since a server
 *  that keeps none (an older one, after a rollback) may have written files since. */
const indexedHere = new WeakSet<Map<string, Promise<unknown>>>();
/** A running pass's (index) files with no name in the index, found by its lists before it reads a record, per disk as
 *  indexedHere: until the pass ends, a list reads them besides its own names (idsIn). Gone when the pass ends. */
const unnamedHere = new WeakMap<Map<string, Promise<unknown>>, Promise<string[]>>();
/** Each file's marks of the runs started with it. */
const MARKS = "runs";
/** How many large files the server copies into run folders at once, across every start, and how many files one start
 *  copies at once. Never more: the server's one HTTP/2 connection to Archil's S3 host carries them all, and with 3 or
 *  more 10 MiB writes in flight Archil's gateway resets their streams (NGHTTP2_ENHANCE_YOUR_CALM), measured live. Two at
 *  a time copied 20 files of 10 MiB in 11 to 14 s. */
export const PLACE_LARGE_COPIES_MAX = 2;
/** How many files of any size it copies at once, across every start: one more than the large ones, so one slot is never a
 *  large file's. */
export const PLACE_COPIES_MAX = PLACE_LARGE_COPIES_MAX + 1;
/** A file over this many bytes is large, and one of unknown size too. 1 MiB: a small write beside two large ones adds at
 *  most a tenth of one of the 10 MiB writes the gateway's limit was measured with, and is soon over. */
export const PLACE_LARGE_OVER_BYTES = 2 ** 20;
/** How many small copies of stopped starts may still be unanswered with their slots given back: nothing cancels a write,
 *  so each is one more in flight beside PLACE_COPIES_MAX. As many as one start copies at once. */
export const PLACE_LEFT_MAX = PLACE_LARGE_COPIES_MAX;
/** The pauses between tries of an Archil write that got no answer, or a 429 or 5xx (archil-again.ts archilAgain), at a
 *  start's copy and an upload's write alike: 1 s, doubling, at most 16 s, each its lower half and a random part of the
 *  rest (so the copies a gateway reset together do not come back together), so a 45 s budget holds about 6 tries. */
export const ARCHIL_BACKOFF: Backoff = { baseMs: 1_000, capMs: 16_000, jitter: Math.random };
/** How long an upload's write to the uploads disk (its bytes, its record) is tried, from its first try. */
export const UPLOAD_WRITE_BUDGET_MS = 45_000;

/** How long a start may spend copying its files (the reads before the copy and making its agent's disk, when it has none,
 *  counted too) before it is refused.
 *  The most a start may name (MAX_FILES_PER_RUN of MAX_UPLOAD_BYTES, about 1 GiB) fits at 17 MB/s and above. */
export const PLACE_TIMEOUT_MS = 65_000;
/** How long a refused start's removal of what it wrote is tried, on ARCHIL_BACKOFF. */
export const UNDO_BUDGET_MS = 20_000;
/** When a start's placing has answered at the latest, its removal included, from when it began: a client reads a start
 *  for 90 s, and the rest is the steps before and after the placing. A removal still going then ends after the answer,
 *  the run's id held until it has (PlaceOptions.settling). */
export const PLACE_ANSWER_MS = 75_000;
/** A mark younger than this keeps its file whether or not its run is in the store yet. */
export const MARK_GRACE_MS = 60 * 60_000;
/** The retention of uploaded files no run names, when AGENTRUN_UPLOAD_RETENTION is not set: 7 days. */
export const DEFAULT_UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const UPLOAD_RETENTION_ENV = "AGENTRUN_UPLOAD_RETENTION";
/** How often the server sweeps the uploads disk. */
export const UPLOAD_SWEEP_EVERY_MS = 60 * 60_000;
/** The longest key Archil's S3 gateway takes, in bytes. */
const KEY_MAX = 1024;
/** A run's copy of a file on its disk at most: the agent's folder name (agentDirName: up to 128 characters, a dash and 16
 *  hex digits), a run id of up to 128 characters, and room for a suffix on each segment (uploads.ts copyFilesInto). */
const RUN_KEY_ROOM = `agents/${"x".repeat(128 + 17)}/runs/${"x".repeat(128)}/work/${INPUTS_DIR}/`;
const SUFFIX_ROOM = `-${MAX_FILES_PER_RUN + 1}`.length;

/** The uploads disk's name: agentrun-<server id>-files. No agent's disk is named so (diskNameOf: -i- or -h- before the
 *  agent's part). */
export const uploadsDiskName = (serverId: string): string => `agentrun-${serverId}-files`;

/** AGENTRUN_UPLOAD_RETENTION as milliseconds: a whole number and a unit (ms, s, m, h, d), or "off" (undefined: every file
 *  is kept). Not set: DEFAULT_UPLOAD_RETENTION_MS. Anything else throws, naming the variable. */
export function uploadRetentionMs(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return DEFAULT_UPLOAD_RETENTION_MS;
  if (value.trim() === "off") return undefined;
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(value.trim());
  if (!m || Number(m[1]) <= 0) throw new Error(`${UPLOAD_RETENTION_ENV} is ${JSON.stringify(value)}: give a duration such as 7d, 36h or 90m, or "off"`);
  return Number(m[1]) * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "ms" | "s" | "m" | "h" | "d"];
}

/** Why `path` cannot be an upload's path on an Archil disk: not the contract's FilePathString, or a run's copy of it
 *  (agents/<agent>/runs/<run>/work/inputs/<path>, suffixes included) longer than a key Archil takes. */
export function archilPathProblem(path: string): string | undefined {
  const problem = pathProblem(path);
  if (problem) return problem;
  const longest = Buffer.byteLength(`${RUN_KEY_ROOM}${path}`) + path.split("/").length * SUFFIX_ROOM;
  return longest > KEY_MAX ? `path is too long for a run's folder on Archil: a run's copy of it would take a key of up to ${longest} bytes, over ${KEY_MAX}` : undefined;
}

/** Reads `body` whole, up to MAX_UPLOAD_BYTES kept (the rest read and dropped, so the client gets the refusal, not a
 *  reset): its bytes, its length and its SHA-256. */
async function readBody(body: AsyncIterable<Buffer>, keep: number): Promise<{ bytes: Buffer; size: number; sha256: string }> {
  const hash = createHash("sha256");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    hash.update(chunk);
    if (size <= keep) chunks.push(chunk);
  }
  return { bytes: size <= keep ? Buffer.concat(chunks, size) : Buffer.alloc(0), size, sha256: hash.digest("hex") };
}

const tooLarge = (): ApiError => new ApiError("payload_too_large", `the body is over ${MAX_UPLOAD_BYTES} bytes, this server's largest upload`, { details: { limit: "max_upload_bytes" } });

/** The copy slots every start's placing shares. A file's copy runs once fewer than PLACE_COPIES_MAX run and, for a large
 *  file, fewer than PLACE_LARGE_COPIES_MAX large ones. A freed slot goes to the first waiting that may run, in the order
 *  they came: a small file passes a large one that waits only while that many large ones run, so a large one never waits
 *  for small ones that came after it. `size` is the file's, as its record says it.
 *  A copy's slot is given back when it ends, however it ends. A small one's is given back once its start is stopped
 *  (`stop`: cancelled, or out of time) too, its call still unanswered, while no more than PLACE_LEFT_MAX are out so. A
 *  large one's never is: its write is still in flight. */
export function copySlots() {
  let running = 0;
  let large = 0;
  let left = 0;
  const waiting: { readonly large: boolean; readonly go: () => void }[] = [];
  const fits = (isLarge: boolean): boolean => running < PLACE_COPIES_MAX && !(isLarge && large >= PLACE_LARGE_COPIES_MAX);
  const take = (isLarge: boolean): void => {
    running++;
    if (isLarge) large++;
  };
  const give = (isLarge: boolean): void => {
    running--;
    if (isLarge) large--;
    const at = waiting.findIndex((one) => fits(one.large));
    if (at < 0) return;
    const [next] = waiting.splice(at, 1);
    take(next!.large);
    next!.go();
  };
  return async (size: number | undefined, stop: AbortSignal, copy: () => Promise<void>): Promise<void> => {
    const isLarge = !(size !== undefined && size >= 0 && size <= PLACE_LARGE_OVER_BYTES);
    if (fits(isLarge)) take(isLarge);
    else await new Promise<void>((go) => waiting.push({ large: isLarge, go }));
    let givenBack = false;
    const leave = (): void => {
      if (isLarge || left >= PLACE_LEFT_MAX) return;
      givenBack = true;
      left++;
      give(isLarge);
    };
    try {
      // A start stopped before this is not heard below: its copy refuses at once.
      const copied = copy();
      stop.addEventListener("abort", leave, { once: true });
      await copied;
    } finally {
      stop.removeEventListener("abort", leave);
      if (givenBack) left--;
      else give(isLarge);
    }
  };
}

/** Waits for every one of `works`, then throws the first failure in their order: what a failed make removes is never
 *  written again by one still under way. */
async function allSettled(works: readonly Promise<unknown>[]): Promise<void> {
  for (const done of await Promise.allSettled(works)) if (done.status === "rejected") throw done.reason;
}

/** Uploads kept in a Workspace: `<file_id>/bytes`, `<file_id>/file.json` and `<file_id>/runs/<run id>` at its root (the
 *  uploads disk's files/ folder). The routes' rules are Mode 1's (uploads.ts): the same checks, words and answers. */
export class WorkspaceUploads implements UploadStore {
  /** `commits`: each file's commit or delete in progress, one at a time per file as Mode 1's. Shared by every store over
   *  the same uploads disk (archilUploads keeps one per disk), so two requests on one file take turns. */
  /** `again`: a write to the uploads disk that got no answer, or a 429 or 5xx, is made again on its backoff for up to its
   *  budget from the first try (archil-again.ts writeAgain); without it, once.
   *  `onStore`: a file's turn on the store (store-turn.ts), so another server's commit or delete of it waits too. */
  constructor(readonly workspace: Workspace, private readonly commits: Map<string, Promise<unknown>> = new Map(), private readonly again?: Backoff & { readonly budgetMs: number }, private readonly onStore?: StoreTurn) {}

  /** `data` written at `path` on the uploads disk, again as `again` says. */
  private write(path: string, data: Uint8Array | string): Promise<void> {
    const again = this.again;
    if (again === undefined) return this.workspace.write(path, data);
    return writeAgain(() => this.workspace.write(path, data), { baseMs: again.baseMs, capMs: again.capMs, ...(again.jitter ? { jitter: again.jitter } : {}), deadlineAt: Date.now() + again.budgetMs });
  }

  private exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    const { onStore } = this;
    return serialBy(this.commits, id, onStore ? () => onStore(id, work) : work);
  }

  async get(id: string): Promise<UploadedFile | null> {
    return fileSeen(await this.kept(id));
  }

  private async kept(id: string): Promise<FileRecord | null> {
    if (!ID.test(id)) return null;
    let text: string;
    try {
      text = Buffer.from(await this.workspace.read(`${id}/${RECORD}`)).toString("utf8");
    } catch (error) {
      if (isWorkspaceError(error, "NOT_FOUND")) return null;
      throw error;
    }
    let record: Json | null;
    try {
      record = JSON.parse(text) as Json;
    } catch {
      return null;
    }
    return isUploadedFile(record) && record.file_id === id ? record : null;
  }

  async ids(): Promise<string[]> {
    const entries = await this.workspace.list("").catch((error: unknown) => {
      if (isWorkspaceError(error, "NOT_FOUND")) return [];
      throw error;
    });
    return entries.filter((entry) => entry.kind === "dir" && entry.name !== INDEX && ID.test(entry.name)).map((entry) => entry.name).sort().reverse();
  }

  async remove(id: string): Promise<void> {
    await this.exclusive(id, async () => {
      const record = await this.kept(id);
      if (!fileSeen(record)) throw new ApiError("not_found", `no file ${id}: GET /v2/files lists the files this server keeps`);
      await this.workspace.remove(id, { recursive: true, force: true });
      // A name left behind reads as no file (idsIn), so the delete stands even when this fails.
      await this.unindex(id, record?.workspace).catch(() => undefined);
    });
  }

  /** A file's folder, gone whole, and its name in its workspace's index: what a failed make leaves is never a file the
   *  API cannot list or delete. */
  private async drop(id: string, workspace: string | undefined): Promise<void> {
    await this.workspace.remove(id, { recursive: true, force: true }).catch(() => undefined);
    await this.unindex(id, workspace).catch(() => undefined);
  }

  /** File `id` named in `workspace`'s folder of the index (the unscoped one for an unscoped request's file). */
  private async indexIn(id: string, workspace: string | undefined): Promise<void> {
    await this.write(`${indexOf(workspace)}/${id}`, "");
  }

  /** New file `id`'s folder and its name in `workspace`'s index, side by side: a name with no record reads as no file. The
   *  folder is a head start: a disk that makes no parent for a put refuses the first write under one not there, which
   *  then looks for each folder above it and is sent again. Whatever its put meets, the write after it decides. */
  private async folderFor(id: string, workspace: string | undefined): Promise<void> {
    await allSettled([this.workspace.mkdir(id).catch(() => undefined), this.indexIn(id, workspace)]);
  }

  /** The folder of new file `id`'s run marks (mark), so the first run given the file writes its mark at its first put: a
   *  head start, as its own folder is. */
  private async marksFolder(id: string): Promise<void> {
    await this.workspace.mkdir(`${id}/${MARKS}`).catch(() => undefined);
  }

  /** File `id`'s name in `workspace`'s folder of the index, gone. */
  private async unindex(id: string, workspace: string | undefined): Promise<void> {
    await this.workspace.remove(`${indexOf(workspace)}/${id}`, { force: true });
  }

  /** The file ids named in `folder` of the index, a folder that is not there naming none. */
  private async namesIn(folder: string): Promise<string[]> {
    const entries = await this.workspace.list(folder).catch((error: unknown) => {
      if (isWorkspaceError(error, "NOT_FOUND")) return [];
      throw error;
    });
    return entries.filter((entry) => entry.kind === "file" && ID.test(entry.name)).map((entry) => entry.name);
  }

  /** Every file's id in `workspace`'s index, newest first; while this process's pass runs (index), the files it found
   *  with no name too, once its lists have found them; undefined before a pass of this process found them, when a list
   *  reads every record instead. A name whose record is gone or another's reads as none (get). */
  async idsIn(workspace: string): Promise<string[] | undefined> {
    const unnamed = indexedHere.has(this.commits) ? [] : await unnamedHere.get(this.commits)?.catch(() => undefined);
    if (unnamed === undefined) return undefined;
    return [...new Set([...(await this.namesIn(indexOf(workspace))), ...unnamed])].sort().reverse();
  }

  /** Makes the index whole, once a process: every file with no name in any folder of the index (one made before it, or by
   *  a server that keeps none) is named by its record's workspace, INDEX_BATCH records at a time, and only those records
   *  are read; the rest is lists. Run as no request's (workspace-scope.ts outsideWorkspace): it reads every workspace's
   *  records. A file made meanwhile names itself; one deleted meanwhile may be named again, and reads as none. A name
   *  whose file is gone is left: it reads as none, and one of a file being made may be there before its folder is. */
  async index(): Promise<void> {
    if (indexedHere.has(this.commits)) return;
    const found = this.unnamed();
    unnamedHere.set(this.commits, found);
    try {
      const unnamed = await found;
      for (let at = 0; at < unnamed.length; at += INDEX_BATCH) {
        await Promise.all(unnamed.slice(at, at + INDEX_BATCH).map(async (id) => {
          const record = await this.kept(id);
          if (record) await this.indexIn(id, record.workspace);
        }));
      }
      indexedHere.add(this.commits);
    } finally {
      if (unnamedHere.get(this.commits) === found) unnamedHere.delete(this.commits);
    }
  }

  /** Every file with no name in any folder of the index: lists alone, INDEX_BATCH folders at a time. */
  private async unnamed(): Promise<string[]> {
    const folders = (await this.workspace.list(INDEX).catch((error: unknown) => {
      if (isWorkspaceError(error, "NOT_FOUND")) return [];
      throw error;
    })).filter((entry) => entry.kind === "dir");
    const listed = async (): Promise<Set<string>> => {
      const named = new Set<string>();
      for (let at = 0; at < folders.length; at += INDEX_BATCH) {
        const lists = await Promise.all(folders.slice(at, at + INDEX_BATCH).map((folder) => this.namesIn(`${INDEX}/${folder.name}`)));
        for (const id of lists.flat()) named.add(id);
      }
      return named;
    };
    // A file made while these run names itself; at worst it is counted unnamed, and its record read once more.
    const [ids, named] = await Promise.all([this.ids(), listed()]);
    return ids.filter((id) => !named.has(id));
  }

  async take(query: URLSearchParams, requestType: string | undefined, body: AsyncIterable<Buffer>): Promise<Received> {
    const { path, sha, contentType } = sentInOneCall(query, requestType, archilPathProblem);
    const { bytes, size, sha256 } = await readBody(body, MAX_UPLOAD_BYTES);
    if (size > MAX_UPLOAD_BYTES) throw tooLarge();
    if (sha !== null && sha !== sha256) throw invalid([{ field: "sha256", reason: "invalid", message: `The body's SHA-256 is ${sha256}; the query names ${sha}.` }]);
    return {
      fingerprint: { sent_in_one_call: true, path, content_type: contentType, size_bytes: size, sha256 },
      commit: async (making) => {
        const there = making?.again ? await this.get(making.id) : null;
        if (there) return answerOf(there);
        const now = Date.now();
        const file: UploadedFile = { file_id: making?.id ?? uuidv7(now), path, size_bytes: size, content_type: contentType, sha256, status: "ready", created_at: new Date(now).toISOString(), expires_at: null };
        const workspace = workspaceNow();
        try {
          await this.folderFor(file.file_id, workspace);
          await allSettled([this.write(`${file.file_id}/${BYTES}`, bytes), this.marksFolder(file.file_id)]);
          await this.write(`${file.file_id}/${RECORD}`, recordText(file, workspace));
        } catch (error) {
          await this.dropUnmade(file.file_id, workspace);
          throw error;
        }
        return answerOf(file);
      },
      // The bytes were never written anywhere but memory.
      discard: async () => undefined,
    };
  }

  async reserve(body: Json, making?: Making): Promise<FileUploadAnswer> {
    const file = reservation(body, archilPathProblem, making?.id);
    const there = making?.again ? await this.get(making.id) : null;
    if (there) return answerOf(there);
    const workspace = workspaceNow();
    try {
      await this.folderFor(file.file_id, workspace);
      await allSettled([this.write(`${file.file_id}/${RECORD}`, recordText(file, workspace)), this.marksFolder(file.file_id)]);
    } catch (error) {
      await this.dropUnmade(file.file_id, workspace);
      throw error;
    }
    return answerOf(file);
  }

  /** What a make that failed wrote of file `id`, removed; not once its record is there: a retry on another server made it
   *  under the same id meanwhile, and answered it. */
  private async dropUnmade(id: string, workspace: string | undefined): Promise<void> {
    if (!(await this.kept(id).catch(() => null))) await this.drop(id, workspace);
  }

  async receive(id: string, body: AsyncIterable<Buffer>): Promise<UploadedFile> {
    const file = await this.get(id);
    if (!file) throw new ApiError("not_found", `no file ${id}`);
    const { bytes, size, sha256 } = await readBody(body, file.status === "pending" ? file.size_bytes : 0);
    if (size > MAX_UPLOAD_BYTES) throw tooLarge();
    const wrong = mismatchOf(file, size, sha256);
    if (wrong) throw wrong;
    return await this.exclusive(id, async () => {
      // Read again: another PUT may have made it ready meanwhile, or a DELETE removed it.
      const record = await this.kept(id);
      const now = fileSeen(record);
      if (!now) throw new ApiError("not_found", `no file ${id}: it was deleted while its bytes arrived`);
      if (now.status === "ready") {
        const other = mismatchOf(now, size, sha256);
        if (other) throw other;
        return now;
      }
      await this.write(`${id}/${BYTES}`, bytes);
      const ready: UploadedFile = { ...now, sha256, status: "ready" };
      await this.write(`${id}/${RECORD}`, recordText(ready, record?.workspace));
      return ready;
    });
  }

  readyFiles(ids: readonly unknown[]): Promise<UploadedFile[]> {
    return readyFilesOf(ids, async (id) => fileSeen(await this.kept(id)), archilPathProblem);
  }

  /** File `file`'s bytes. */
  async bytes(file: UploadedFile): Promise<Uint8Array> {
    return await this.workspace.read(`${file.file_id}/${BYTES}`);
  }

  /** Ready file `file`'s bytes, read from the disk CONTENT_PIECE at a time and never past its `size_bytes`; null when they
   *  are gone. The first piece is read here, before an answer starts. */
  async content(file: UploadedFile): Promise<Readable | null> {
    const path = `${file.file_id}/${BYTES}`;
    const read = (offset: number, length: number) => this.workspace.read(path, { offset, length });
    let first: Uint8Array;
    try {
      first = await read(0, Math.max(1, Math.min(CONTENT_PIECE, file.size_bytes)));
    } catch (error) {
      if (isWorkspaceError(error, "NOT_FOUND")) return null;
      throw error;
    }
    return Readable.from(piecesOf(first, read, file.size_bytes), { objectMode: false });
  }

  /** At most `length` bytes of ready file `file` from `offset`. */
  async piece(file: UploadedFile, offset: number, length: number): Promise<Uint8Array> {
    return this.workspace.read(`${file.file_id}/${BYTES}`, { offset, length: Math.min(length, Math.max(0, file.size_bytes - offset)) });
  }

  /** Marks each of `ids` as named by run `runId`, at `now`. */
  async mark(ids: readonly string[], runId: string, now = Date.now()): Promise<void> {
    await Promise.all(ids.map((id) => this.workspace.write(`${id}/${MARKS}/${runId}`, `${JSON.stringify({ at: new Date(now).toISOString() })}\n`)));
  }

  /** Whether a run keeps file `id`: a mark of a run the store has (`hasRun`), or one younger than MARK_GRACE_MS. */
  private async named(id: string, hasRun: (runId: string) => Promise<boolean>, now: number, signal?: AbortSignal): Promise<boolean> {
    const marks = await unlessStopped(() => this.workspace.list(`${id}/${MARKS}`).catch((error: unknown) => {
      if (isWorkspaceError(error, "NOT_FOUND")) return [];
      throw error;
    }), signal);
    // Stopped before the marks were read: whether a run names it is not known, so it is kept.
    if (marks === undefined) return true;
    for (const mark of marks) {
      if (mark.kind !== "file" || !ID.test(mark.name)) continue;
      const at = await unlessStopped(() => this.workspace.read(`${id}/${MARKS}/${mark.name}`).then((raw) => Date.parse((JSON.parse(Buffer.from(raw).toString("utf8")) as { at?: string }).at ?? ""), () => Number.NaN), signal);
      if (at === undefined) return true;
      // A mark whose time can't be read is taken as new: a file is kept while a run might be starting with it.
      if (!(now - at >= MARK_GRACE_MS)) return true;
      if (await hasRun(mark.name)) return true;
    }
    return false;
  }

  /** Deletes each file made more than `retentionMs` before `now` that no run keeps (named): the ids deleted. A file a
   *  record can't be read for (a make that failed between its bytes and its record) is deleted once its folder is that
   *  old by the id's own time (a UUIDv7's milliseconds). Once `signal` aborts it answers at once with those deleted so
   *  far, after the deletion under way, if any. */
  async sweep(retentionMs: number, hasRun: (runId: string) => Promise<boolean>, now = Date.now(), signal?: AbortSignal): Promise<string[]> {
    const deleted: string[] = [];
    for (const id of (await unlessStopped(() => this.ids(), signal)) ?? []) {
      const made = await unlessStopped(() => this.get(id).then((file) => (file ? Date.parse(file.created_at) : timeOfId(id)), () => Number.NaN), signal);
      if (made === undefined) break;
      if (!(now - made > retentionMs)) continue;
      if (await this.named(id, hasRun, now, signal)) continue;
      if (signal?.aborted) break;
      await this.exclusive(id, async () => {
        const workspace = (await unlessStopped(() => this.kept(id).catch(() => null), signal))?.workspace;
        if (signal?.aborted) return;
        await this.workspace.remove(id, { recursive: true, force: true });
        await this.unindex(id, workspace).catch(() => undefined);
        deleted.push(id);
      });
    }
    return deleted;
  }
}

/** `read`'s answer, or undefined once `signal` aborts, its answer then no longer waited for. For a disk read alone: it
 *  changes nothing, so a stop may leave it unanswered. */
async function unlessStopped<T>(read: () => Promise<T>, signal: AbortSignal | undefined): Promise<T | undefined> {
  if (!signal) return read();
  if (signal.aborted) return undefined;
  let stop!: () => void;
  const stopped = new Promise<undefined>((done) => (stop = () => done(undefined)));
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([read(), stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** The time a UUIDv7 id was made at (its first 48 bits), or NaN for another id. */
function timeOfId(id: string): number {
  const hex = id.replace(/-/g, "");
  return /^[0-9a-f]{32}$/.test(hex) && hex[12] === "7" ? Number.parseInt(hex.slice(0, 12), 16) : Number.NaN;
}

export interface ArchilUploadsOptions {
  /** The server's store: its settings (the Archil settings, the server's id, each agent's disk) and sealed keys, and the
   *  runs and agents a launch disk's workspace is read from (run-disk.ts runDiskOf). */
  readonly store: Pick<Store, "settings" | "sealedKeys" | "runs" | "agents">;
  readonly sealKey: Buffer | undefined;
  /** The server's environment: ARCHIL_API_KEY and the Archil settings there win over the saved ones. */
  readonly env?: KeyEnv;
  /** A test's control plane and maker of a disk's file API (server.ts archilControl). */
  readonly control?: { readonly baseUrl?: string; readonly fetch?: typeof fetch; readonly makeDisk?: (options: ArchilDiskOptions) => ArchilDisk };
  /** How long a start may spend placing its files (default PLACE_TIMEOUT_MS). */
  readonly placeTimeoutMs?: number;
  /** The pauses between tries of a failed Archil write (default ARCHIL_BACKOFF), and how long an upload's write is
   *  tried (default UPLOAD_WRITE_BUDGET_MS): a test's. */
  readonly backoff?: Backoff;
  readonly uploadWriteBudgetMs?: number;
  /** How long a refused start's removal is tried (default UNDO_BUDGET_MS): a test's. */
  readonly undoBudgetMs?: number;
  /** When a start's placing answers at the latest (default PLACE_ANSWER_MS): a test's. */
  readonly placeAnswerMs?: number;
  /** Where a start's placing says its step marks (step-marks.ts): the server's log. None, and it says none. */
  readonly log?: (line: string) => void;
}

/** What a start with files gets from placeRunFiles: its launch, saying its files are placed and naming its disk, and how
 *  to undo the placing when its row is not written. */
export interface Placed {
  readonly launch: RunLaunch;
  undo(): Promise<void>;
}

/** What a start whose run id is held (runs-over-store.ts reserveRunId) hands its placing. */
export interface PlaceOptions {
  /** Aborts when the run was cancelled before it was made: the placing stops, and the start is refused with the reason. */
  readonly signal?: AbortSignal;
  /** Told each removal still going when the start is answered. The run's id is held until it ends, so no later start of
   *  the id copies into the folder meanwhile, and the removal may be tried again. */
  settling?(removal: Promise<void>): void;
}

const plural = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
/** A size in words, in the unit it reads best in: "872 MB", "12 KB". */
const sizeWords = (bytes: number): string => (bytes >= 1e6 ? `${Math.round(bytes / 1e6)} MB` : bytes >= 1e3 ? `${Math.round(bytes / 1e3)} KB` : plural(bytes, "byte"));

/** Whether run `runId` keeps the uploads it was started with, for retention (sweep's hasRun): the store has it and it
 *  was not deleted. A deleted run's row stays as a tombstone (purgedAt set), which keeps no upload. */
export const runKeepsUploads = (store: { runs: { get(runId: string): Promise<{ readonly purgedAt: number | null } | undefined> } }) =>
  async (runId: string): Promise<boolean> => {
    const run = await store.runs.get(runId);
    return run !== undefined && run.purgedAt === null;
  };

/** Mode 2's uploads for one server: the uploads store (`here`), a start's placing of its files (`place`), and the sweep.
 *  Every call reads the Archil settings first: with none (Mode 1), `here` and `place` answer undefined, and the caller
 *  uses uploads.ts. */
export function archilUploads(options: ArchilUploadsOptions) {
  const { store, sealKey, env = {} } = options;
  /** The uploads disk's id by the settings it was found under (its region, S3 URL and account key), once found or made. */
  const disks = new Map<string, string>();
  /** Each uploads disk's per-file turns (WorkspaceUploads commits), by its id: one map for every request on it. */
  const turns = new Map<string, Map<string, Promise<unknown>>>();
  const onStore = storeTurns(store, { keyOf: (id) => `upload.turn.${id}`, what: "the file" });
  /** The copy slots every start's placing shares. */
  const copying = copySlots();
  const turnsOf = (diskId: string): Map<string, Promise<unknown>> => {
    let held = turns.get(diskId);
    if (!held) turns.set(diskId, (held = new Map()));
    return held;
  };

  /** The settings and the account key, or undefined in Mode 1. A key that can't be read is 503 in words naming what to
   *  save, never a value. */
  async function opened(): Promise<ArchilAccount | undefined> {
    const defaults = await loadArchilSettings(store, env);
    return defaults && accountFor(defaults, defaults.region);
  }

  async function accountFor(defaults: ArchilSettings, region: string): Promise<ArchilAccount> {
    try {
      return await archilAccount(region, { defaults, store, env, sealKey, control: options.control });
    } catch (error) {
      throw new ApiError("unavailable", `This server keeps uploads on Archil, and its Archil key can't be read: ${(error as Error).message}`);
    }
  }

  const diskOf = (account: ArchilAccount, diskId: string): ArchilDisk =>
    (options.control?.makeDisk ?? archilDisk)({ disk: diskId, region: account.region, s3BaseUrl: account.s3Url, key: account.control.key });

  /** The uploads disk's id: found by its name, or made when `make` (the first upload); undefined when it is not there and
   *  not to be made. Archil's refusal is 424 in its words, the key scrubbed. */
  async function uploadsDiskId(settings: ArchilSettings, key: string, control: ArchilControlOptions, make: boolean): Promise<string | undefined> {
    // By the account too (a hash of its key, never the key): a key of another account in the same region has its own
    // uploads disk, which is looked up again, never the old account's id.
    const at = `${settings.region} ${settings.s3Url} ${createHash("sha256").update(key).digest("hex").slice(0, 16)}`;
    const known = disks.get(at);
    if (known !== undefined) return known;
    const name = uploadsDiskName(await serverIdOf(store));
    try {
      // Two first uploads at once both make it: Archil's make is idempotent by name (archil-disks.ts ensureDisk).
      const there = await diskNamed(control, name);
      if (there === undefined && !make) return undefined;
      const id = there?.id ?? (await ensureDisk(control, name)).id;
      if (there?.status !== "available") await availableDisk(control, id, { timeoutMs: options.placeTimeoutMs ?? UPLOAD_WRITE_BUDGET_MS });
      disks.set(at, id);
      return id;
    } catch (error) {
      throw new ApiError("upstream_failed", `This server's uploads disk ${name} on Archil can't be ${make ? "made or read" : "read"}: ${String((error as Error)?.message ?? error).split(key).join("[the key]")}`);
    }
  }

  /** The uploads store in Mode 2, undefined in Mode 1. `make`: an upload, which makes the uploads disk when there is none;
   *  otherwise, with none, a store of no files. */
  async function here(make: boolean): Promise<WorkspaceUploads | undefined> {
    const open = await opened();
    return open && uploadsOn(open, make);
  }

  /** `tell`: a start's (place), so a failed read of an upload's bytes or write of its mark is said under its run, the
   *  account key redacted; without, under no run. */
  async function uploadsOn(open: ArchilAccount, make: boolean, tell?: ProviderTell): Promise<WorkspaceUploads> {
    const diskId = await uploadsDiskId(open, open.control.key(), open.control, make);
    return diskId === undefined ? new WorkspaceUploads(emptyWorkspace) : new WorkspaceUploads(archilWorkspace(diskOf(open, diskId), UPLOADS_KEY, tell ? { tell } : {}), turnsOf(diskId), { ...(options.backoff ?? ARCHIL_BACKOFF), budgetMs: options.uploadWriteBudgetMs ?? UPLOAD_WRITE_BUDGET_MS }, onStore);
  }

  /** In Mode 2, run `runId`'s files (`launch.files`, checked ready) copied into its folder before its row is written: its
   *  disk resolved as its claim resolves it, then each file at work/inputs/<path>, and each marked as the run's. Undefined
   *  in Mode 1 (the claim copies them, uploads.ts). A missing account key refuses the start before any copy (503).
   *  A disk that can't be had, a file that can't be read or written, or a
   *  copy past the time allowed refuses the start in words (424), what it wrote removed. */
  async function place(runId: string, agentId: string, launch: RunLaunch, { signal: cancelled, settling }: PlaceOptions = {}): Promise<Placed | undefined> {
    const answerBy = Date.now() + (options.placeAnswerMs ?? PLACE_ANSWER_MS);
    const ids = launch.files ?? [];
    if (!ids.length) return undefined;
    const timeoutMs = options.placeTimeoutMs ?? PLACE_TIMEOUT_MS;
    const signal = cancelled ? AbortSignal.any([AbortSignal.timeout(timeoutMs), cancelled]) : AbortSignal.timeout(timeoutMs);
    const deadlineAt = Date.now() + timeoutMs;
    const late = `took longer than ${timeoutMs / 1000} s`;
    /** The run's folder's parent on its disk, once the disk is resolved: what undo removes the run's folder from. */
    let runs: Workspace | undefined;
    let disk: RunDisk | undefined;
    /** The placing's step marks (step-marks.ts), said once it is done or refused: a refused start's last is
     *  run.files.refused, with the step it was in and how far its copy came. */
    const steps: string[] = [];
    let step: "setup" | "disk" | "ready" | "copy" = "setup";
    /** The start's files, once their records are read, and how many are copied. */
    let sent: { readonly count: number; readonly bytes: number } | undefined;
    let copied = 0;
    /** The longest a file of this start waited for a copy slot (copySlots), in ms. */
    let waited = 0;
    const sayRefused = (why: "late" | "cancelled" | "failed"): void => {
      took("run.files.refused", placingAt, { why, in: step, ...(sent ? { count: sent.count, bytes: sent.bytes, copied, waited: Math.round(waited) } : {}) });
      say();
    };
    /** Says the marks. A log that throws is never the start's failure (step-marks.ts). */
    const say = (): void => {
      try {
        for (const line of steps) options.log?.(line);
      } catch {}
    };
    /** A start refused at its time limit, in words its sender can act on: how much it sent, and what to do. */
    const tooLong = (): ApiError => new ApiError("upstream_failed", sent === undefined
      ? `The run was not started: getting its files ready ${late}. Start it again.`
      : `The run was not started: copying its ${plural(sent.count, "file")} (${sizeWords(sent.bytes)}) ${late}. Start it again, or send fewer or smaller files.`);
    const backoff = options.backoff ?? ARCHIL_BACKOFF;
    /** A file's copy that failed on each try until the next would have started past the deadline, by its last failure:
     *  how many tries it had. */
    const gaveUp = new WeakMap<object, { readonly tries: number }>();
    const copyAgain = (error: unknown, tries: number): number | undefined => {
      const wait = againAfter(error, tries, backoff);
      // copyFilesInto stops here too: no try starts at or after the deadline.
      if (wait !== undefined && Date.now() + wait >= deadlineAt && typeof error === "object" && error !== null) gaveUp.set(error, { tries });
      return wait;
    };
    const placingAt = stepNow();
    const took = (step: string, startedAt: number, fields?: StepFields): void => stepMarks(runId, (line) => void steps.push(line))(step, startedAt, fields);
    /** `made`, or the signal's reason as soon as it aborts, before this is asked too. */
    const unlessStopped = async <T>(made: Promise<T>): Promise<T> => {
      let onAbort = (): void => undefined;
      const stopped = new Promise<never>((_, reject) => (onAbort = () => reject(signal.reason)));
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
      try {
        return await Promise.race([made, stopped]);
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    };
    /** The refusal of a start whose signal aborted: its cancel's own, or the time limit's. */
    const stoppedBy = (): unknown => {
      sayRefused(cancelled?.aborted ? "cancelled" : "late");
      return cancelled?.aborted ? cancelled.reason : tooLong();
    };
    // The accounts of the uploads disk and the run's, inside the time allowed too. Nothing is written yet.
    const accounts = await unlessStopped((async () => {
      const open = await opened();
      if (open === undefined) return undefined;
      const region = await runDiskRegion(store, agentId, launch.archilDisk, open, env);
      return { open, destination: region === open.region ? open : await accountFor(open, region) };
    })()).catch((error: unknown) => {
      throw signal.aborted ? stoppedBy() : error;
    });
    if (accounts === undefined) return undefined;
    const { open, destination } = accounts;
    step = "disk";
    const secrets = destination === open ? [open.control.key()] : [open.control.key(), destination.control.key()];
    const refused = (why: string): ApiError => new ApiError("upstream_failed", `The run's files could not be copied into its folder, so it was not started: ${secrets.reduce((text, key) => text.split(key).join("[the key]"), why)}`);
    // All of the placing (the records read, the run's disk, the marks, the copy) is one piece of work, raced against the
    // deadline: the start answers by then whatever a call to Archil is still waiting on.
    // The start's workspace, read in its request: neither row says it before the start writes them.
    const startedIn = workspaceNow();
    // Archil's own words for a failed read, write or removal go to the runner log under this run's id, its keys redacted.
    const tell: ProviderTell = { runId, log: stderrLog, secrets };
    const work = (async () => {
      const uploads = await uploadsOn(open, false, tell);
      // The records and the run's disk are read side by side: neither needs the other. Both settle before either's failure
      // is told, the records' first, so nothing of a refused start is still being made.
      const diskAt = stepNow();
      const [records, resolved] = await Promise.allSettled([
        uploads.readyFiles(ids),
        // The claim's resolver, without the run (its row is not written yet): the disk then rides the launch, so every
        // claim of the run mounts this one.
        runDiskOf({ store, agentId, ...(launch.archilDisk ? { launch: launch.archilDisk } : {}), ...(startedIn !== undefined ? { workspace: startedIn } : {}), control: destination.control, defaultRegion: open.region, placement: archilPlacementEnabled(env), signal, availableMs: timeoutMs }),
      ]);
      if (records.status === "rejected") throw records.reason;
      if (resolved.status === "rejected") {
        const error: unknown = resolved.reason;
        throw refused(error instanceof ArchilClaimRefused ? error.message : signal.aborted ? `its disk was not ready: that ${late}` : String((error as Error)?.message ?? error));
      }
      const files = records.value;
      sent = { count: files.length, bytes: files.reduce((sum, file) => sum + (file.size_bytes ?? 0), 0) };
      disk = resolved.value;
      signal.throwIfAborted();
      took("run.files.disk", diskAt);
      step = "ready";
      const runDisk = diskOf(destination, disk.diskId);
      const runFolders = archilWorkspace(runDisk, `agents/${agentDirName(agentId)}/runs`, { queueMs: 5_000, tell });
      runs = runFolders;
      // Beside the marks and the copy's look at what inputs/ holds, the run's folders are made from the top down, so each
      // file's put lands at once on an Archil that makes no parent for a put (workspace/archil.ts #put). A folder already
      // there is left as it is. They are only a head start: whatever they meet, each file's own write decides.
      const folders = (async () => {
        for (const dir of [runId, `${runId}/work`, `${runId}/work/${INPUTS_DIR}`]) {
          if (signal.aborted) return;
          await runFolders.mkdir(dir);
        }
      })().catch(() => undefined);
      const readyAt = stepNow();
      const marked = uploads.mark(ids, runId);
      // No file is written before its marks are: a mark that fails refuses the start, as the copy's own failure does.
      const ready = Promise.allSettled([marked, folders]).then(() => marked).then(() => {
        took("run.files.ready", readyAt);
        step = "copy";
      });
      ready.catch(() => undefined);
      const copyAt = stepNow();
      const turn = (copy: () => Promise<void>, file: UploadedFile): Promise<void> => {
        const asked = stepNow();
        return copying(file.size_bytes, signal, async () => {
          waited = Math.max(waited, stepNow() - asked);
          await copy();
          copied++;
        });
      };
      try {
        // An earlier run's files come into the folder at its claim (runner/earlier-folder.ts): their names are taken.
        const taken = launch.filesFromRun ? await serverRunWorkspace(store, launch.filesFromRun.run, { data: "", sealKey, env, ...(options.control?.makeDisk ? { makeDisk: options.control.makeDisk } : {}) }) : null;
        await copyFilesInto(archilWorkspace(runDisk, runKey(agentId, runId), { tell }), files, (file) => uploads.bytes(file), { concurrency: PLACE_LARGE_COPIES_MAX, turn, signal, again: { after: copyAgain, deadlineAt }, ready, ...(taken ? { taken } : {}) });
      } finally {
        // Settled before the placing is, so no folder lands after an undo.
        await ready.catch(() => undefined);
      }
      took("run.files.copy", copyAt, { ...sent, waited: Math.round(waited) });
    })();
    /** Removes what the placing wrote, once every read and write it started has settled, so none lands after. With
     *  `again`, tried again as a copy is (a call that got no answer, a 429 or 5xx; its session let go, archil-disk.ts)
     *  for UNDO_BUDGET_MS; without, tried once. A folder still there then is left, and said on the runner log with its
     *  disk and key, for a later sweep to find. */
    const removeWritten = async (again: boolean): Promise<void> => {
      await work.catch(() => undefined);
      const folders = runs;
      if (folders === undefined) return;
      const remove = () => folders.remove(runId, { recursive: true, force: true });
      try {
        await (again ? writeAgain(remove, { ...backoff, deadlineAt: Date.now() + (options.undoBudgetMs ?? UNDO_BUDGET_MS) }) : remove());
      } catch (error) {
        try {
          stderrLog(`run ${runId} files: left: ${redactedProviderText(`the run's folder agents/${agentDirName(agentId)}/runs/${runId} on Archil disk ${disk?.diskId ?? "(unknown)"} was not removed after its start was refused: ${archilAnswer(error, secrets)}`, secrets)}`);
        } catch {}
      }
    };
    /** The undo of a start still being answered, or whose caller holds its run id until the undo ends (startRun): no
     *  other start of the same id can have placed files yet, so the removal may be tried again. */
    const undo = async (): Promise<void> => {
      const removal = removeWritten(true);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<true>((resolve) => (timer = setTimeout(() => resolve(true), Math.max(0, answerBy - Date.now()))));
      if (await Promise.race([removal, late])) settling?.(removal);
      clearTimeout(timer);
    };
    try {
      await unlessStopped(work);
      // A copy that ended just as the deadline passed is late all the same: its start has been given up on.
      signal.throwIfAborted();
    } catch (error) {
      if (signal.aborted) {
        // Answered now; what is still in flight is removed once it settles. With the run's id held until then
        // (settling), tried again as any removal; else tried once, since a later start of the same id may place its own
        // files there, and a removal tried again for UNDO_BUDGET_MS would remove them.
        const removal = removeWritten(settling !== undefined);
        settling?.(removal);
        throw stoppedBy();
      }
      const given = typeof error === "object" && error !== null ? gaveUp.get(error) : undefined;
      sayRefused(given !== undefined ? "late" : "failed");
      await undo();
      if (error instanceof ApiError) throw error;
      // Out of time between two tries: the writes' own failures are on the runner log (tell).
      if (given !== undefined) throw new ApiError("upstream_failed", `The run was not started: ${sent ? `one of its ${plural(sent.count, "file")} (${sizeWords(sent.bytes)})` : "a file"} could not be copied after ${given.tries} ${given.tries === 1 ? "try" : "tries"} in the time a start has. Start it again in a minute.`);
      throw refused(String((error as Error)?.message ?? error));
    }
    say();
    return { launch: { ...launch, archilDisk: launch.archilDisk ?? disk!, filesPlaced: true }, undo };
  }

  /** One sweep of the uploads disk (WorkspaceUploads.sweep), in Mode 2 with the disk there, until `signal` aborts: the
   *  ids deleted. */
  async function sweep(retentionMs: number, hasRun: (runId: string) => Promise<boolean>, signal?: AbortSignal): Promise<string[]> {
    const uploads = await here(false);
    return uploads === undefined ? [] : await uploads.sweep(retentionMs, hasRun, Date.now(), signal);
  }

  return { here, place, sweep };
}

export type ArchilUploads = ReturnType<typeof archilUploads>;

const noDisk = async (): Promise<never> => {
  throw new WorkspaceError("REFUSED", "this server has made no uploads disk yet: its first upload makes it");
};

/** The uploads store's folder while the uploads disk is not made: nothing in it, and nothing written to it. */
const emptyWorkspace: Workspace = {
  read: async (path) => {
    throw new WorkspaceError("NOT_FOUND", `${path} is not there: this server has made no uploads disk yet`, { path });
  },
  stat: async () => undefined,
  list: async () => [],
  grep: noDisk,
  write: noDisk,
  append: noDisk,
  mkdir: noDisk,
  remove: async () => undefined,
  exec: noDisk,
  process: { start: noDisk, read: noDisk, write: noDisk, signal: noDisk, wait: noDisk, list: noDisk },
  mountSpec: noDisk,
  attach: noDisk,
};
