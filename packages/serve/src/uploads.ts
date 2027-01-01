// Uploads: a file reserved (POST /v2/files) and its bytes sent (PUT /v2/files/{file_id}), or sent in one call (POST
// /v2/files?path=..., the bytes the body); listed, read and deleted; and the ready files a run names (`file_ids`) held
// for it at its start and copied into its workspace at its claim. Each file is `<data>/files/<file_id>/`: its bytes
// (`bytes`) and its record (`file.json`, the contract's File), both 0600, the record written whole. A ready file's bytes
// never change, and a run gets a copy of them through its Workspace, never a link: nothing a run does reaches the upload.
import { createHash } from "node:crypto";
import { copyFile, type FileHandle, link, lstat, mkdir, open, readdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { DISK_DIR } from "./server-fs.js";
import { dirname, join } from "node:path";
import type { Making } from "./idempotency.js";
import { uuidv7 } from "./ids.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { typeOf } from "./file-types.js";
import { readJson, serialBy, tempOf, writeDurable } from "./files.js";
import { ID, type Json, unknownFields } from "./validate.js";
import { type Entry, isWorkspaceError, type Workspace, workspaceAt } from "./workspace/index.js";
import { type FirstWrite, firstWriteAgain } from "./workspace/archil-again.js";
import { outOfScope, workspaceNow } from "./workspace-scope.js";
import { INPUTS_DIR } from "./inputs-dir.js";
import { Readable } from "node:stream";
import { BODY_FIELDS } from "./body-fields.js";

export { INPUTS_DIR };

/** `limits.max_upload_bytes`: the largest file a reservation names and a PUT sends. */
export const MAX_UPLOAD_BYTES = 50 * 2 ** 20;
/** `limits.max_files_per_run`: the most files one run names (the contract's `RunCreate.file_ids` takes at most 100). */
export const MAX_FILES_PER_RUN = 20;
/** The run's opening message as a file of its inputs/ (`inputs/message.md`): the start's text `content` byte for byte
 *  (a lone surrogate, which UTF-8 has no bytes for, left out: messageBytes), so a long one (a pasted diff) is read by
 *  its path and named to a subagent, never copied into a call. The name is the
 *  message's alone: an upload at that path takes the next free one (`message-2.md`), with a message or without, and a
 *  run with no text message has no such file. */
export const MESSAGE_FILE = "message.md";
/** The data directory's folder of uploads. */
export const UPLOADS_DIR = "files";
const RECORD = "file.json";
const BYTES = "bytes";
/** The most of a file's bytes one read takes while its content is streamed (file-content.ts). */
export const CONTENT_PIECE = 4 * 2 ** 20;
/** Under the root: each started run's hold of its files until its claim copies them (Uploads.hold). A dot-name, never a
 *  file id (ID starts with a letter or digit), so the files' list and the sweep pass it by. */
const HELD_DIR = ".held";
/** The `upload.expires_at` the answer to a reservation gives, which the contract requires: advisory, not enforced in this
 *  release. A later PUT is still taken, and nothing deletes an upload. */
const UPLOAD_WINDOW_MS = 86_400_000;
/** The longest name one path segment takes on disk (NAME_MAX), in bytes. */
const NAME_MAX = 255;
/** The longest path the system opens (PATH_MAX), in bytes with its NUL: 1024 on macOS, 4096 elsewhere. */
const PATH_MAX = process.platform === "darwin" ? 1024 : 4096;
/** A run id's room in a run's copy of a file: a UUIDv7's 36 characters. */
const RUN_ID_ROOM = "x".repeat(36);
/** An agent's folder's room on the disk: an id of up to 128 characters, a dash and 16 hex digits (agentDirName). */
const AGENT_DIR_ROOM = "x".repeat(128 + 17);
/** The room a run's copy may add to each segment: a suffix, at most one past the most files a run names. */
const SUFFIX_ROOM = `-${MAX_FILES_PER_RUN + 1}`.length;
const SHA256 = /^[0-9a-f]{64}$/;
/** The temp files this module writes, by their exact names (files.ts tempOf: `<name>.<pid>.<12 hex digits>.tmp`): a file
 *  sent in one call, as its bytes arrive, under the root; a PUT's bytes, in its file's folder. */
const INCOMING_TEMP = /^\.incoming\.\d+\.[0-9a-f]{12}\.tmp$/;
const BYTES_TEMP = /^bytes\.\d+\.[0-9a-f]{12}\.tmp$/;
const FIELDS = BODY_FIELDS.createFile;
/** What a file sent in one call takes in the query: its path, and when given its type and the hash its bytes must have. */
const QUERY = ["path", "content_type", "sha256"];
/** A request's types that say only "bytes", never the file's own: curl's `--data-binary` default and octet-stream. */
const GENERIC_TYPES = new Set(["application/octet-stream", "application/x-www-form-urlencoded"]);
/** Where a file's bytes go: its own PUT, as a path from the server's root, so it resolves against the server's address
 *  as given (`http://host:port`) or as the contract's `/v2` server URL alike. */
export const uploadUrl = (id: string): string => `/v2/files/${id}`;

/** Test seams, tests only: as a run's copy starts, with the run's Workspace, before any file is copied; and as a file
 *  sent in one call writes its record, with the file's folder, its bytes in place. */
export const uploadTestHooks: { beforeCopy?: (workspace: Workspace) => Promise<void> | void; beforeRecord?: (dir: string) => Promise<void> | void; messageFilesMs?: number } = {};

/** The contract's FileUpload: the file, and where to send its bytes (for a file sent in one call, ready, a PUT of the
 *  same bytes, which changes nothing). */
export type FileUploadAnswer = { file: UploadedFile; upload: { method: "PUT"; url: string; expires_at: string } };

/** A file sent in one call, its bytes in and checked, before it is made: `fingerprint` is what an Idempotency-Key is
 *  matched on (its path, type, length and hash), `commit` makes it, ready, and `discard` drops the bytes of one not made. */
export type Received = { fingerprint: Json; commit(making?: Making): Promise<FileUploadAnswer>; discard(): Promise<void> };

/** A body taken to a private temp file (Uploads.spool): where it is, its length and hash, and `discard`, which removes it
 *  when it is not moved into a file. */
export type Spooled = { temp: string; size: number; sha256: string; discard(): Promise<void> };

/** The contract's File: `pending` until its bytes arrive, then `ready`, its `sha256` the bytes' own. */
export type UploadedFile = {
  file_id: string;
  path: string;
  size_bytes: number;
  content_type: string;
  sha256: string | null;
  status: "pending" | "ready";
  created_at: string;
  expires_at: null;
};

/** A file's record as kept (file.json): the contract's File, and the workspace of the scoped request that made it
 *  (workspace-scope.ts), which no answer shows. */
export type FileRecord = UploadedFile & { workspace?: string };

/** `file`'s record to keep, in `workspace` when it has one. */
export const recordText = (file: UploadedFile, workspace: string | undefined): string => `${JSON.stringify(workspace === undefined ? file : { ...file, workspace })}\n`;

/** A kept record's File, its workspace cut; null for none, and for one out of the request's workspace (workspace-scope.ts):
 *  a scoped request reads, sends bytes to, deletes, lists and starts runs with its own workspace's files alone, another's
 *  reading as missing. */
export function fileSeen(record: FileRecord | null): UploadedFile | null {
  if (!record) return null;
  const { workspace, ...file } = record;
  return outOfScope(workspace ?? null) ? null : file;
}

/** Why `path` is not the contract's FilePathString (relative, `/` between segments, no empty segment and none that starts
 *  with `.`, no backslash or NUL, at most 1024 characters), or a segment is longer than a name on disk; undefined when it
 *  is one. */
export function pathProblem(path: string): string | undefined {
  if (path.length === 0 || [...path].length > 1024) return "path is 1 to 1024 characters";
  if (path.includes("\\") || path.includes("\0")) return "path holds a backslash or a NUL";
  const segments = path.split("/");
  if (segments.some((s) => s === "")) return "path has an empty segment: a leading, trailing or double /";
  if (segments.some((s) => s.startsWith("."))) return "path has a segment that starts with . (., .. or a dot-name)";
  if (segments.some((s) => Buffer.byteLength(s) > NAME_MAX)) return `path has a segment longer than ${NAME_MAX} bytes`;
  return undefined;
}

/** What a request sent, as its JSON (a string quoted), cut to 40 characters (an ellipsis the 40th when it is longer):
 *  by code points, so a surrogate pair is never split. A value JSON.stringify cannot write (nested past the stack, as a
 *  parsed body can be) is named as such: describing a bad value never fails the refusal. */
const shown = (value: unknown): string => {
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return "a value too deep to show";
  }
  const chars = [...json];
  return chars.length > 40 ? `${chars.slice(0, 39).join("")}\u2026` : chars.join("");
};

/** `name` for the first, then `name-2`, `name-3`, ... before its extension (`report-2.pdf`), cut to fit a name on disk:
 *  its stem first, down to one character, then its extension. */
export function suffixed(name: string, n: number): string {
  if (n === 1) return name;
  const dot = name.lastIndexOf(".");
  let stem = [...(dot > 0 ? name.slice(0, dot) : name)];
  let ext = [...(dot > 0 ? name.slice(dot) : "")];
  const fits = () => Buffer.byteLength(`${stem.join("")}-${n}${ext.join("")}`) <= NAME_MAX;
  while (!fits() && stem.length > 1) stem = stem.slice(0, -1);
  while (!fits() && ext.length > 0) ext = ext.slice(0, -1);
  return `${stem.join("")}-${n}${ext.join("")}`;
}

/** Writes all of `chunk`, or throws: a short write (a disk nearly full) never passes as whole. */
async function writeAll(handle: FileHandle, chunk: Buffer): Promise<void> {
  for (let at = 0; at < chunk.length; ) {
    const { bytesWritten } = await handle.write(chunk, at, chunk.length - at);
    if (bytesWritten <= 0) throw new Error(`wrote ${at} of ${chunk.length} bytes`);
    at += bytesWritten;
  }
}

const isFile = (value: Json | null): value is UploadedFile =>
  value !== null && typeof value.file_id === "string" && typeof value.path === "string" && Number.isSafeInteger(value.size_bytes) && typeof value.content_type === "string" && (value.status === "pending" || value.status === "ready");

export class Uploads {
  /** The commit of each file's bytes in progress: one at a time per file, so of two PUTs at once one makes it ready and
   *  the other is checked against it. */
  private readonly commits = new Map<string, Promise<unknown>>();

  /** `root`: `<data>/files`. */
  constructor(private readonly root: string) {}

  /** Why `path` cannot be a file's path here: not the contract's FilePathString, a segment longer than a name on disk,
   *  or a run's copy of it (`<data>/runs/<run id>/work/inputs/<path>`, room for a suffix on each segment included) longer
   *  than a path the system opens. Undefined when it can. */
  private problemOf(path: string): string | undefined {
    const problem = pathProblem(path);
    if (problem) return problem;
    const longest = Buffer.byteLength(join(dirname(this.root), DISK_DIR, "agents", AGENT_DIR_ROOM, "runs", RUN_ID_ROOM, "work", INPUTS_DIR, path)) + path.split("/").length * SUFFIX_ROOM + 1;
    return longest > PATH_MAX ? `path is too long for this server's disk: a run's copy of it would take up to ${longest} bytes, over ${PATH_MAX}` : undefined;
  }

  /** The file `id`, or null when there is none. */
  async get(id: string): Promise<UploadedFile | null> {
    return fileSeen(await this.kept(id));
  }

  /** Ready file `file`'s bytes, streamed from its upload and never past its `size_bytes`; null when they are gone. Opened
   *  here, before an answer starts. */
  async content(file: UploadedFile): Promise<Readable | null> {
    const handle = await open(join(this.root, file.file_id, BYTES), "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!handle) return null;
    if (file.size_bytes === 0) {
      await handle.close();
      return Readable.from([]);
    }
    return handle.createReadStream({ start: 0, end: file.size_bytes - 1, highWaterMark: CONTENT_PIECE });
  }

  /** At most `length` bytes of ready file `file` from `offset`. */
  async piece(file: UploadedFile, offset: number, length: number): Promise<Uint8Array> {
    const handle = await open(join(this.root, file.file_id, BYTES), "r").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new ApiError("not_found", `no file ${file.file_id}: it was deleted`);
      throw error;
    });
    try {
      const bytes = Buffer.alloc(Math.min(length, Math.max(0, file.size_bytes - offset)));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
      return bytes.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  private async kept(id: string): Promise<FileRecord | null> {
    if (!ID.test(id)) return null;
    const record = await readJson(join(this.root, id, RECORD));
    return isFile(record) && record.file_id === id ? record : null;
  }

  /** Every file's id, newest first: a UUIDv7 sorts by its time. The files' list reads them a page at a time. */
  async ids(): Promise<string[]> {
    const names = await readdir(this.root).catch(() => [] as string[]);
    return names.filter((name) => ID.test(name)).sort().reverse();
  }

  /** At a start, under the data directory's lock (one server per data directory, so no PUT of this server is in flight):
   *  removes the temp files a crash left, by the exact names this module writes them under. That is `.incoming.*.tmp`
   *  under the root, and `bytes.*.tmp` in a folder named as a file's id. Each goes only when lstat says it is a regular
   *  file: a link or anything else named like one stays, nothing is followed, and only those folders are entered, one
   *  level. A file's bytes and its record are never touched: a folder left with only its temp keeps the rest, as after a
   *  failed PUT. A root that is not a real directory (a link to storage another server may share) is not swept at all: the
   *  lock covers this data directory, not where a link goes. Answers how many it removed. */
  async sweep(): Promise<number> {
    if (!(await lstat(this.root).catch(() => null))?.isDirectory()) return 0;
    let removed = 0;
    const drop = async (path: string) => {
      if (!(await lstat(path).catch(() => null))?.isFile()) return;
      await unlink(path).then(() => void removed++, () => undefined);
    };
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      if (INCOMING_TEMP.test(name)) await drop(join(this.root, name));
      else if (ID.test(name) && (await lstat(join(this.root, name)).catch(() => null))?.isDirectory()) {
        for (const inner of await readdir(join(this.root, name)).catch(() => [] as string[])) if (BYTES_TEMP.test(inner)) await drop(join(this.root, name, inner));
      }
    }
    return removed;
  }

  /** Deletes the file `id`, pending or ready, or 404. A run that copied it keeps its copy. In turn with a PUT's commit, so
   *  a PUT that ends after the delete answers 404 and makes nothing. */
  async remove(id: string): Promise<void> {
    await this.exclusive(id, async () => {
      if (!(await this.get(id))) throw new ApiError("not_found", `no file ${id}: GET /v2/files lists the files this server keeps`);
      await rm(join(this.root, id), { recursive: true, force: true });
    });
  }

  private answer(file: UploadedFile): FileUploadAnswer {
    return answerOf(file);
  }

  /** `body` taken to a dot-named temp file of its own under the root (0600), never held whole, its bytes counted and hashed
   *  as they come; over MAX_UPLOAD_BYTES is 413. Removed in every way out but the answer, whose caller discards it; one a
   *  stopped server left, the start's sweep removes. `durable`: on the disk of this machine before it answers. */
  async spool(body: AsyncIterable<Buffer>, { durable = false }: { durable?: boolean } = {}): Promise<Spooled> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const temp = tempOf(join(this.root, ".incoming"));
    const handle = await open(temp, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      let size = 0;
      // Read to its end, as a PUT's: the client gets the refusal, not a reset; nothing past the limit is written.
      for await (const chunk of body) {
        size += chunk.length;
        hash.update(chunk);
        if (size <= MAX_UPLOAD_BYTES) await writeAll(handle, chunk);
      }
      if (size > MAX_UPLOAD_BYTES) throw new ApiError("payload_too_large", `the body is over ${MAX_UPLOAD_BYTES} bytes, this server's largest upload`, { details: { limit: "max_upload_bytes" } });
      if (durable) await handle.sync();
      await handle.close();
      return { temp, size, sha256: hash.digest("hex"), discard: () => unlink(temp).catch(() => undefined) };
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw error;
    }
  }

  /** POST /v2/files?path=...: the body is the file's bytes, whatever its type but a multipart form (415, with the call
   *  that works). The query takes `path`, and `content_type` and `sha256` when given; the length is the body's and the hash
   *  its own. The type is `content_type`, else the request's when it names one (not octet-stream, not curl's form type),
   *  else the path's extension's, else octet-stream. The bytes are spooled; over MAX_UPLOAD_BYTES is 413, a `sha256` they
   *  do not have 422. Nothing is made until `commit`. */
  async take(query: URLSearchParams, requestType: string | undefined, body: AsyncIterable<Buffer>): Promise<Received> {
    const { path, sha, contentType } = sentInOneCall(query, requestType, (path) => this.problemOf(path));
    const { temp, size, sha256, discard } = await this.spool(body, { durable: true });
    if (sha !== null && sha !== sha256) {
      await discard();
      throw invalid([{ field: "sha256", reason: "invalid", message: `The body's SHA-256 is ${sha256}; the query names ${sha}.` }]);
    }
    const fingerprint: Json = { sent_in_one_call: true, path, content_type: contentType, size_bytes: size, sha256 };
    let made = false;
    return {
      fingerprint,
      commit: async (making) => {
        const there = making?.again ? await this.get(making.id) : null;
        if (there) return this.answer(there);
        const now = Date.now();
        const file: UploadedFile = { file_id: making?.id ?? uuidv7(now), path, size_bytes: size, content_type: contentType, sha256, status: "ready", created_at: new Date(now).toISOString(), expires_at: null };
        const dir = join(this.root, file.file_id);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        try {
          await rename(temp, join(dir, BYTES));
          made = true;
          await uploadTestHooks.beforeRecord?.(dir);
          await writeDurable(join(dir, RECORD), recordText(file, workspaceNow()));
        } catch (error) {
          // No record, no file: its folder and bytes go too, so nothing is left that the API cannot list or delete.
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
        return this.answer(file);
      },
      discard: async () => {
        if (!made) await discard();
      },
    };
  }

  /** POST /v2/files: the body checked as the contract's FileCreate, then a pending file; with where to send its bytes. */
  async reserve(body: Json, making?: Making): Promise<FileUploadAnswer> {
    const file = reservation(body, (path) => this.problemOf(path), making?.id);
    const there = making?.again ? await this.get(making.id) : null;
    if (there) return this.answer(there);
    await mkdir(join(this.root, file.file_id), { recursive: true, mode: 0o700 });
    await writeDurable(join(this.root, file.file_id, RECORD), recordText(file, workspaceNow()));
    return this.answer(file);
  }

  /** PUT /v2/files/{file_id}: `body` is the bytes, streamed to a file of their own beside the record, never held whole.
   *  Their length must be the reserved `size_bytes` and their hash the reserved `sha256` when one was given (422 at that
   *  field), and they are at most MAX_UPLOAD_BYTES (413). Then they are renamed into place and the file is ready. A
   *  ready file's bytes are checked the same way against its own and kept: the same bytes again change nothing. */
  async receive(id: string, body: AsyncIterable<Buffer>): Promise<UploadedFile> {
    const file = await this.get(id);
    if (!file) throw new ApiError("not_found", `no file ${id}`);
    const dir = join(this.root, id);
    const temp = file.status === "pending" ? tempOf(join(dir, BYTES)) : undefined;
    // A DELETE that lands between the read above and this open has taken the folder: the file is gone, a 404. Any other
    // failure of the open stays the server's own.
    const handle = temp
      ? await open(temp, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") throw new ApiError("not_found", `no file ${id}: it was deleted as its bytes arrived`);
          throw error;
        })
      : undefined;
    let closed = false;
    let kept = false;
    try {
      const hash = createHash("sha256");
      let size = 0;
      // An oversized body is read to its end before the refusal, so the client gets the answer and not a reset; only the
      // reserved length is ever written.
      for await (const chunk of body) {
        size += chunk.length;
        hash.update(chunk);
        if (handle && size <= file.size_bytes) await writeAll(handle, chunk);
      }
      if (size > MAX_UPLOAD_BYTES) throw new ApiError("payload_too_large", `the body is over ${MAX_UPLOAD_BYTES} bytes, this server's largest upload`, { details: { limit: "max_upload_bytes" } });
      const sha256 = hash.digest("hex");
      const mismatch = (held: UploadedFile) =>
        size !== held.size_bytes
          ? invalid([{ field: "size_bytes", reason: "invalid", message: `The body is ${size} bytes; the file was reserved with size_bytes ${held.size_bytes}.` }])
          : held.sha256 !== null && held.sha256 !== sha256
            ? invalid([{ field: "sha256", reason: "invalid", message: `The body's SHA-256 is ${sha256}; the file ${held.status === "ready" ? "is ready with" : "was reserved with"} ${held.sha256}.` }])
            : undefined;
      const wrong = mismatch(file);
      if (wrong) throw wrong;
      // Ready already: read again in turn with a DELETE, which may have removed it while these bytes arrived.
      if (!handle || !temp)
        return await this.exclusive(id, async () => {
          const now = await this.get(id);
          if (!now) throw new ApiError("not_found", `no file ${id}: it was deleted while its bytes arrived`);
          const other = mismatch(now);
          if (other) throw other;
          return now;
        });
      await handle.sync();
      closed = true;
      await handle.close();
      return await this.exclusive(id, async () => {
        // Read again: another PUT may have made it ready meanwhile, with these bytes or others, or a DELETE removed it.
        const record = await this.kept(id);
        const now = fileSeen(record);
        if (!now) throw new ApiError("not_found", `no file ${id}: it was deleted while its bytes arrived`);
        if (now.status === "ready") {
          const other = mismatch(now);
          if (other) throw other;
          return now;
        }
        await rename(temp, join(dir, BYTES));
        kept = true;
        const ready: UploadedFile = { ...now, sha256, status: "ready" };
        await writeDurable(join(dir, RECORD), recordText(ready, record?.workspace));
        return ready;
      });
    } finally {
      if (!closed) await handle?.close().catch(() => undefined);
      if (temp && !kept) await unlink(temp).catch(() => undefined);
    }
  }

  /** `work` in turn for file `id`. The chain holds only settled turns, so one that failed never fails the next. */
  private exclusive<T>(id: string, work: () => Promise<T>): Promise<T> {
    return serialBy(this.commits, id, work);
  }

  /** A run's `file_ids`: each a file that is ready, none twice, at most MAX_FILES_PER_RUN, or 422 at `file_ids`. */
  async readyFiles(ids: readonly unknown[]): Promise<UploadedFile[]> {
    return readyFilesOf(ids, async (id) => fileSeen(await this.kept(id)), (path) => this.problemOf(path));
  }

  /** Copies `files` into the run's `inputs/` through its Workspace, each at its `path` with its folders, in order, before
   *  the run's first turn: a name taken already (the same path twice, a file where another's folder goes, or what the
   *  folder held before) gets the next free suffix (`notes-2.txt`, `docs-2/`), the same for the same files in the same
   *  order. Each copy is a new file written whole by the Workspace, never a link to the upload; a link on the way fails
   *  the copy (ESCAPE), and nothing is written through it. `bytesOf`: where each file's bytes are read (its upload's own,
   *  or the run's hold of them, `held`). */
  async copyInto(work: Workspace | string, files: readonly UploadedFile[], bytesOf: (file: UploadedFile) => string = (file) => join(this.root, file.file_id, BYTES), taken?: Pick<Workspace, "list">): Promise<void> {
    await copyFilesInto(workspaceAt(work), files, (file) => readFile(bytesOf(file)), taken ? { taken } : {});
  }

  /** At a run's start, before its row is written: each of its files (`ids`, ready) held for it under
   *  `<root>/.held/<run id>/`, its record and its bytes (a hard link to the upload's, which never change once ready; a
   *  copy where the disk links none). The run's claim copies from the hold (heldFiles), so a file deleted after the start
   *  and before the claim is still the run's: a started run keeps the files it was started with. In turn with each file's
   *  delete, so a hold either has the bytes or the start fails at that file (422, as readyFiles words it). */
  async hold(runId: string, ids: readonly string[]): Promise<void> {
    const dir = join(this.root, HELD_DIR, runId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const [i, id] of ids.entries()) {
      await this.exclusive(id, async () => {
        const file = await this.get(id);
        if (file?.status !== "ready") throw invalid([{ field: `file_ids[${i}]`, reason: "not_an_option", message: `There is no file ${id}: reserve it with POST /v2/files.` }]);
        const bytes = join(dir, `${id}.${BYTES}`);
        await link(join(this.root, id, BYTES), bytes).catch(async (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") await copyFile(join(this.root, id, BYTES), bytes);
        });
        await writeDurable(join(dir, `${id}.json`), `${JSON.stringify(file)}\n`);
      });
    }
  }

  /** The files run `runId` holds (hold), in `ids`' order: a file with no hold (a run started before holds, or one whose
   *  hold went) read as it is now (readyFiles). With where each one's bytes are. */
  async heldFiles(runId: string, ids: readonly string[]): Promise<{ files: UploadedFile[]; bytesOf: (file: UploadedFile) => string }> {
    const dir = join(this.root, HELD_DIR, runId);
    const held = new Map<string, UploadedFile>();
    for (const id of ids) {
      const record = ID.test(id) ? await readJson(join(dir, `${id}.json`)) : null;
      if (isFile(record) && record.file_id === id && (await lstat(join(dir, `${id}.${BYTES}`)).catch(() => null))?.isFile()) held.set(id, record);
    }
    const live = await this.readyFiles(ids.filter((id) => !held.has(id)));
    const now = new Map(live.map((file) => [file.file_id, file]));
    return {
      files: ids.map((id) => held.get(id) ?? now.get(id)!),
      bytesOf: (file) => (held.has(file.file_id) ? join(dir, `${file.file_id}.${BYTES}`) : join(this.root, file.file_id, BYTES)),
    };
  }

  /** Whether run `runId` still holds every one of `ids`: its claim's copy of them is not finished, since the hold is let go
   *  after the last (copyRunFiles). One let go in part had them all copied. */
  async holdsAll(runId: string, ids: readonly string[]): Promise<boolean> {
    const names = new Set(await readdir(join(this.root, HELD_DIR, runId)).catch(() => [] as string[]));
    return ids.every((id) => names.has(`${id}.json`) && names.has(`${id}.${BYTES}`));
  }

  /** Lets go of run `runId`'s hold: once its files are in its workspace, or when it ends without them (released). */
  async release(runId: string): Promise<void> {
    await rm(join(this.root, HELD_DIR, runId), { recursive: true, force: true });
  }

  /** The run ids that hold files here (hold), for a start's sweep of the holds of runs that ended. */
  async holders(): Promise<string[]> {
    return (await readdir(join(this.root, HELD_DIR)).catch(() => [] as string[])).filter((name) => ID.test(name));
  }
}

/** What the files routes and a run's start ask of the place uploads are kept: this server's data directory (Uploads,
 *  Mode 1), or its uploads disk on Archil (uploads-archil.ts WorkspaceUploads, Mode 2). */
export interface UploadStore {
  get(id: string): Promise<UploadedFile | null>;
  ids(): Promise<string[]>;
  /** Every file's id in `workspace`'s index, newest first; undefined where there is no index yet, when a scoped list
   *  reads every record (Mode 2's WorkspaceUploads keeps one; Mode 1's records are read from the local disk). */
  idsIn?(workspace: string): Promise<string[] | undefined>;
  /** Makes the index idsIn reads whole: run once, as no request's, when idsIn finds none. */
  index?(): Promise<void>;
  remove(id: string): Promise<void>;
  take(query: URLSearchParams, requestType: string | undefined, body: AsyncIterable<Buffer>): Promise<Received>;
  /** `making` (Received.commit's too): the id to give the file. One an earlier request already made under it is answered as
   *  it is, so a retry whose first request's server went down makes no second file. */
  reserve(body: Json, making?: Making): Promise<FileUploadAnswer>;
  receive(id: string, body: AsyncIterable<Buffer>): Promise<UploadedFile>;
  readyFiles(ids: readonly unknown[]): Promise<UploadedFile[]>;
  /** Marks `ids` as run `runId`'s, so retention keeps them (Mode 2's; Mode 1 sweeps no ready file). */
  mark?(ids: readonly string[], runId: string): Promise<void>;
  /** Ready file `file`'s bytes (file-content.ts): streamed, at most its `size_bytes`; null when they are gone. */
  content(file: UploadedFile): Promise<Readable | null>;
}

/** The first `size` bytes `read` gives from offset 0, CONTENT_PIECE at a time, `first` (the read at 0) already made: a
 *  read that gives none ends it early, and the answer's Content-Length then says it was cut. */
export async function* piecesOf(first: Uint8Array, read: (offset: number, length: number) => Promise<Uint8Array>, size: number): AsyncGenerator<Uint8Array> {
  let offset = 0;
  let piece = first;
  while (offset < size && piece.length) {
    const kept = piece.subarray(0, size - offset);
    yield kept;
    offset += kept.length;
    if (offset < size) piece = await read(offset, Math.min(CONTENT_PIECE, size - offset));
  }
}

/** The answer to a reservation, and to a file sent in one call. `upload.expires_at` is advisory (UPLOAD_WINDOW_MS). */
export const answerOf = (file: UploadedFile): FileUploadAnswer => ({ file, upload: { method: "PUT", url: uploadUrl(file.file_id), expires_at: new Date(Date.parse(file.created_at) + UPLOAD_WINDOW_MS).toISOString() } });

/** Whether `value` reads as a File record. */
export const isUploadedFile = isFile;

/** A file sent in one call, its query and request type checked (Uploads.take): its path, the hash the query names (or
 *  null) and its type. `problemOf`: why a path cannot be a file's path in this store. */
export function sentInOneCall(query: URLSearchParams, requestType: string | undefined, problemOf: (path: string) => string | undefined): { path: string; sha: string | null; contentType: string } {
  const type = String(requestType ?? "").trim();
  if (/^multipart\//i.test(type)) throw new ApiError("unsupported_media_type", "A multipart form is not taken: send the file's bytes as the body, as `curl --data-binary @plan.md \"$AGENTRUN_BASE_URL/files?path=plan.md\"` does.");
  const issues: InputIssue[] = [...new Set(query.keys())].filter((key) => !QUERY.includes(key)).map((key) => ({ field: key, reason: "not_allowed", message: `A file sent in one call takes path, content_type and sha256 in the query; ${key} is not one.` }));
  for (const key of QUERY) if (query.getAll(key).length > 1) issues.push({ field: key, reason: "duplicate", message: `${key} is given more than once` });
  const path = query.get("path");
  // An empty one is none.
  const named = query.get("content_type") || null;
  const sha = query.get("sha256");
  if (path === null) issues.push({ field: "path", reason: "missing", message: "Name the file: POST /v2/files?path=<its path> with its bytes as the body, or a JSON reservation {path, size_bytes} and then PUT /v2/files/<id>.", fix: "Add ?path=<the file's name> to the URL." });
  if (sha !== null && !SHA256.test(sha)) issues.push({ field: "sha256", reason: "bad_format", message: "sha256 is 64 lowercase hex digits" });
  if (issues.length) throw invalid(issues);
  const problem = problemOf(path!);
  if (problem) throw new ApiError("invalid_file_path", problem);
  const given = type && !GENERIC_TYPES.has(type.split(";")[0]!.trim().toLowerCase()) ? type : undefined;
  return { path: path!, sha, contentType: named ?? given ?? typeOf(path!) ?? "application/octet-stream" };
}

/** POST /v2/files's JSON body checked as the contract's FileCreate (Uploads.reserve): the pending file it makes, not yet
 *  written. */
export function reservation(body: Json, problemOf: (path: string) => string | undefined, id?: string): UploadedFile {
  const issues = unknownFields(body, FIELDS);
  if (typeof body.path !== "string") issues.push({ field: "path", reason: body.path === undefined ? "missing" : "wrong_type", message: "path is the file's relative path, a string" });
  if (!(Number.isSafeInteger(body.size_bytes) && (body.size_bytes as number) >= 0)) issues.push({ field: "size_bytes", reason: body.size_bytes === undefined ? "missing" : "wrong_type", message: "size_bytes is the file's length in bytes, an integer 0 or more" });
  if (body.content_type !== undefined && typeof body.content_type !== "string") issues.push({ field: "content_type", reason: "wrong_type", message: "content_type is a string" });
  if (body.sha256 !== undefined && !(typeof body.sha256 === "string" && SHA256.test(body.sha256))) issues.push({ field: "sha256", reason: typeof body.sha256 === "string" ? "bad_format" : "wrong_type", message: "sha256 is 64 lowercase hex digits" });
  if (issues.length) throw invalid(issues);
  const problem = problemOf(body.path as string);
  if (problem) throw new ApiError("invalid_file_path", problem);
  if ((body.size_bytes as number) > MAX_UPLOAD_BYTES) throw new ApiError("payload_too_large", `size_bytes is over ${MAX_UPLOAD_BYTES}, this server's largest upload`, { details: { limit: "max_upload_bytes" } });
  const now = Date.now();
  return {
    file_id: id ?? uuidv7(now),
    path: body.path as string,
    size_bytes: body.size_bytes as number,
    // Named, or by the path's extension as a run's files are served (`plan.md` is text/markdown), else octet-stream.
    content_type: (body.content_type as string | undefined) ?? typeOf(body.path as string) ?? "application/octet-stream",
    sha256: (body.sha256 as string | undefined) ?? null,
    status: "pending",
    created_at: new Date(now).toISOString(),
    expires_at: null,
  };
}

/** A body's bytes against the file `held` was reserved or made as: the 422 at the field that differs, or undefined. */
export function mismatchOf(held: UploadedFile, size: number, sha256: string): ApiError | undefined {
  return size !== held.size_bytes
    ? invalid([{ field: "size_bytes", reason: "invalid", message: `The body is ${size} bytes; the file was reserved with size_bytes ${held.size_bytes}.` }])
    : held.sha256 !== null && held.sha256 !== sha256
      ? invalid([{ field: "sha256", reason: "invalid", message: `The body's SHA-256 is ${sha256}; the file ${held.status === "ready" ? "is ready with" : "was reserved with"} ${held.sha256}.` }])
      : undefined;
}

/** A run's `file_ids` (Uploads.readyFiles): each a file `get` finds ready, none twice, at most MAX_FILES_PER_RUN, or 422
 *  at `file_ids`. `problemOf`: why a ready file's path cannot be copied into a run of this store. */
export async function readyFilesOf(ids: readonly unknown[], get: (id: string) => Promise<UploadedFile | null>, problemOf: (path: string) => string | undefined): Promise<UploadedFile[]> {
  const issues: InputIssue[] = [];
  if (ids.length > MAX_FILES_PER_RUN) issues.push({ field: "file_ids", reason: "too_many", message: `A run names at most ${MAX_FILES_PER_RUN} files here (limits.max_files_per_run); this names ${ids.length}.` });
  else if (new Set(ids).size !== ids.length) issues.push({ field: "file_ids", reason: "duplicate", message: "file_ids names one file twice" });
  if (issues.length) throw invalid(issues);
  const files: UploadedFile[] = [];
  // Every record read at once (each a round trip to the disk in Mode 2), then judged in order.
  const found = await Promise.all(ids.map((id) => (typeof id === "string" && ID.test(id) ? get(id) : Promise.resolve(null))));
  for (const [i, id] of ids.entries()) {
    const field = `file_ids[${i}]`;
    if (typeof id !== "string" || !ID.test(id)) {
      issues.push({ field, reason: "wrong_type", message: `${field} is ${shown(id)}, not a file id: use the file_id an upload answered (POST /v2/files answers it under file.file_id).` });
      continue;
    }
    const file = found[i]!;
    const problem = file?.status === "ready" ? problemOf(file.path) : undefined;
    if (!file) issues.push({ field, reason: "not_an_option", message: `There is no file ${id}: reserve it with POST /v2/files.` });
    else if (file.status !== "ready") issues.push({ field, reason: "invalid", message: `The file ${id} is not ready: send its bytes with PUT /v2/files/${id} first.` });
    else if (problem) issues.push({ field, reason: "invalid", message: `The file ${id} cannot be copied into a run here: ${problem}.` });
    else files.push(file);
  }
  if (issues.length) throw invalid(issues);
  return files;
}

/** When a file's failed copy is made again (copyFilesInto `again`): `after(error, tries)` is the pause before the next
 *  try, or undefined for a failure that is not tried again; no try starts at or after `deadlineAt`. */
export type CopyAgain = { readonly after: (error: unknown, tries: number) => number | undefined; readonly deadlineAt: number };

/** Copies `files` into the workspace's `inputs/` (Uploads.copyInto), each at its `path` with its folders: a name taken
 *  already (the same path twice, a file where another's folder goes, or what the folder held before) gets the next free
 *  suffix (`notes-2.txt`, `docs-2/`), the same for the same files in the same order, every name chosen before the first
 *  byte is written. Each copy is a new file written whole by the Workspace. `read`: a file's bytes. `concurrency`: how
 *  many files are read and written at once (default 1, one after another); `turn`: each file's read and write runs
 *  inside it, as a limit shared with other copies (slots) takes them; `signal`: stops the copy before its next file,
 *  rejecting with the signal's reason; `again`: a file whose copy failed as `again.after` says is copied again, whole,
 *  after that pause, in a turn of its own (the wait holds none), until it lands, fails otherwise, its next try would
 *  start at or after `again.deadlineAt`, or the signal or another file's failure has stopped the copy (a write
 *  replaces, so a later one lands the same bytes). `ready`: what the first write waits for (the workspace's `inputs/`
 *  being made, on a remote disk) while the names are chosen; it rejecting is the copy failing. With it, each folder a
 *  file goes in is made once, from the top down, before the files are written, so no two files make the same one. `dir`:
 *  the folder they go in, `inputs/` by default. `taken`: another folder whose names are taken too (one whose files come
 *  into this one later). Answers where each file went, in `files`' order. */
export async function copyFilesInto(workspace: Workspace, files: readonly UploadedFile[], read: (file: UploadedFile) => Promise<Uint8Array>, { concurrency = 1, turn = (copy) => copy(), signal, again, ready, dir: root = INPUTS_DIR, taken }: { readonly dir?: string; readonly concurrency?: number; readonly turn?: (copy: () => Promise<void>) => Promise<void>; readonly signal?: AbortSignal; readonly again?: CopyAgain; readonly ready?: Promise<void>; readonly taken?: Pick<Workspace, "list"> } = {}): Promise<string[]> {
  await uploadTestHooks.beforeCopy?.(workspace);
  const names = takenNames(workspace, taken);
  // inputs/message.md is the run's message's (MESSAGE_FILE), never an upload's.
  const top = await names(root);
  if (root === INPUTS_DIR && !top.has(MESSAGE_FILE)) top.set(MESSAGE_FILE, "file");
  const targets: { file: UploadedFile; to: string }[] = [];
  for (const file of files) {
    const segments = file.path.split("/");
    let dir = root;
    // On a remote disk (`ready`), a folder whose name was free where it goes is not there yet, so it is not listed.
    let isNew = false;
    for (const segment of segments.slice(0, -1)) {
      const taken = await names(dir, isNew);
      const before = taken.size;
      dir = `${dir}/${free(taken, segment, "dir")}`;
      isNew = ready !== undefined && taken.size > before;
    }
    targets.push({ file, to: `${dir}/${free(await names(dir, isNew), segments.at(-1)!, "file")}` });
  }
  if (ready) {
    await ready;
    await makeFolders(workspace, targets.map(({ to }) => to), signal);
  }
  let next = 0;
  // One file that fails stops the others before their next file: nothing more is written once the copy has failed.
  let failed = false;
  /** Ends a pause before a second write (again) at once when the copy fails or its signal aborts. */
  let stop = (): void => undefined;
  const stopped = new Promise<void>((resolve) => (stop = resolve));
  const pauseFor = async (ms: number): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => stop();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await Promise.race([new Promise<void>((resolve) => (timer = setTimeout(resolve, ms))), stopped]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
  const worker = async (): Promise<void> => {
    while (!failed && next < targets.length) {
      const { file, to } = targets[next++]!;
      try {
        for (let tries = 1; ; tries++) {
          // Checked once the turn is had too: a file that waited for one past the deadline is not started.
          signal?.throwIfAborted();
          try {
            // Read inside the turn each try: a file waiting for its next try holds no turn, and so none of its bytes.
            await turn(async () => {
              signal?.throwIfAborted();
              await workspace.write(to, await read(file));
            });
            break;
          } catch (error) {
            // Not tried again once another file has failed the copy (the run will not start on it), nor when the next
            // try would start past the deadline: the start is refused now, in this failure's words.
            const wait = again?.after(error, tries);
            if (wait === undefined || failed || signal?.aborted || Date.now() + wait >= again!.deadlineAt) throw error;
            await pauseFor(wait);
            signal?.throwIfAborted();
            if (failed) throw error;
          }
        }
      } catch (error) {
        failed = true;
        stop();
        throw error;
      }
    }
  };
  // Every worker settles before the copy answers, so nothing it started is still writing once a caller cleans up.
  const settled = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(concurrency, targets.length)) }, worker));
  const first = settled.find((one): one is PromiseRejectedResult => one.status === "rejected");
  if (first) throw first.reason;
  return targets.map(({ to }) => to);
}

/** The folders under `inputs/` that `paths` go in, each made once, a level at a time from the top. Only a head start for
 *  the files' writes, which make what is missing themselves: one that fails stops here, and nothing is thrown. */
async function makeFolders(workspace: Workspace, paths: readonly string[], signal: AbortSignal | undefined): Promise<void> {
  const levels: Set<string>[] = [];
  for (const path of paths) {
    const segments = path.split("/");
    for (let depth = 2; depth < segments.length; depth++) (levels[depth - 2] ??= new Set()).add(segments.slice(0, depth).join("/"));
  }
  for (const level of levels) {
    if (signal?.aborted) return;
    const made = await Promise.allSettled([...level].map((dir) => workspace.mkdir(dir)));
    if (made.some((one) => one.status === "rejected")) return;
  }
}

/** At most `size` of the calls given to it running at once, the rest waiting in the order they came: a slot a call
 *  leaves goes straight to the next one waiting. */
export function slots(size: number): <T>(work: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (running < size) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

/** The files a run's claim copies in (placeRunInputs): its launch's, unless the server already placed them in its folder
 *  when it started the run (Mode 2, RunLaunch.filesPlaced), when the claim reads no upload at all. */
export const filesToCopy = (launch: { readonly files?: readonly string[]; readonly filesPlaced?: true }): readonly string[] => (launch.filesPlaced ? [] : (launch.files ?? []));

/** The words a run fails in when its files cannot be copied into its workspace at its claim. */
export const notCopied = (why: string): string => `The run's files could not be copied into its workspace: ${why}`;

/** A lone surrogate: half of a pair with no other half. */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/** `message` as inputs/message.md holds it: its UTF-8, each lone surrogate left out. UTF-8 has no bytes for one, and
 *  Buffer.from writes U+FFFD in its place, which shows; the matcher (redact/match.ts) reads a lone surrogate as nothing,
 *  so a held value split by one reads whole in the message, and every surface of it withholds the value. Written as
 *  U+FFFD, the file's cut read and a share's export showed both halves around a character the person never wrote. */
export const messageBytes = (message: string): Buffer => Buffer.from(message.replace(LONE_SURROGATE, ""), "utf8");

/** At a run's claim: its opening message (`message`, the start's text content) saved as inputs/message.md
 *  (MESSAGE_FILE) when it has one and the file is not there yet, then its uploaded files (`ids`) copied in as
 *  copyRunFiles copies them. Neither, and nothing is written. `rootMade` (RunWorkspace.rootMade): the claim's open just
 *  made the workspace's folder, so no message is there to look for, and inputs/ is made before the file (unless the
 *  copy made it), each put landing at once on an Archil that makes no parent for a put. A disk that is out for a moment
 *  is tried again (`firstWrite`, archil-again.ts firstWriteAgain) before the run fails on it. */
export async function placeRunInputs(data: string, runId: string, workspace: Workspace, ids: readonly string[], message: string, rootMade = false, firstWrite: FirstWrite = {}): Promise<number> {
  const copied = ids.length ? await copyRunFiles(data, runId, workspace, ids) : 0;
  if (!message) return copied;
  if (!rootMade) {
    const there = await workspace.list(INPUTS_DIR).then((entries) => entries.some((entry) => entry.name === MESSAGE_FILE), () => false);
    if (there) return copied;
  }
  try {
    await firstWriteAgain(async () => {
      if (rootMade && !ids.length) await workspace.mkdir(INPUTS_DIR);
      await workspace.write(`${INPUTS_DIR}/${MESSAGE_FILE}`, messageBytes(message));
    }, firstWrite);
  } catch (error) {
    throw new Error(`The run's message could not be saved in its workspace as ${INPUTS_DIR}/${MESSAGE_FILE}: ${(error as Error).message}`, { cause: error });
  }
  return copied;
}

/** At a run's claim: its uploaded files (`ids`, the launch's file_ids) copied into its work/inputs/ once, from its hold
 *  (Uploads.hold), and the hold let go. A resumed claim finds inputs/ there and copies nothing, so the copy's suffixes
 *  never duplicate a file across claims. With the hold still whole (Uploads.holdsAll), inputs/ is what a claim that ended
 *  midway left, or a folder the run came with: the files not there yet are copied, and none is written over. A copy that
 *  fails throws in notCopied's words: the run ends failed, saying why. How many files it copied: none on a claim that
 *  found them all there. `taken`: copyFilesInto's. */
export async function copyRunFiles(data: string, runId: string, workspace: Workspace, ids: readonly string[], taken?: Pick<Workspace, "list">): Promise<number> {
  const uploads = new Uploads(join(data, UPLOADS_DIR));
  const there = await workspace.list(INPUTS_DIR).then(() => true, () => false);
  let copied = 0;
  const unfinished = there && (await uploads.holdsAll(runId, ids));
  if (!there || unfinished) {
    try {
      const { files: held, bytesOf } = await uploads.heldFiles(runId, ids);
      const files = unfinished ? await notThere(workspace, held, bytesOf, taken) : held;
      await uploads.copyInto(workspace, files, bytesOf, taken);
      copied = files.length;
    } catch (error) {
      // The run ends failed on this: its hold goes with it.
      await uploads.release(runId).catch(() => undefined);
      const why = error instanceof ApiError ? error.extra.fields?.map((issue) => issue.message).join("; ") || error.message : (error as Error).message;
      throw new Error(notCopied(why), { cause: error });
    }
  }
  await uploads.release(runId);
  return copied;
}

/** Those of `files` that inputs/ does not hold yet: neither at their own path nor at a suffix of its name that a copy may
 *  have given them (copyFilesInto), each file there standing for one of them. */
async function notThere(workspace: Workspace, files: readonly UploadedFile[], bytesOf: (file: UploadedFile) => string, taken?: Pick<Workspace, "list">): Promise<UploadedFile[]> {
  const names = takenNames(workspace, taken);
  const missing: UploadedFile[] = [];
  const found = new Set<string>();
  const holds = async (file: UploadedFile): Promise<boolean> => {
    const segments = file.path.split("/");
    const name = segments.pop()!;
    const dir = [INPUTS_DIR, ...segments].join("/");
    const there = await names(dir);
    const bytes = await readFile(bytesOf(file));
    for (let n = 1; ; n++) {
      const at = suffixed(name, n);
      const path = `${dir}/${at}`;
      if (!there.has(at) && path !== `${INPUTS_DIR}/${MESSAGE_FILE}`) return false;
      if (found.has(path) || !(await holdsBytes(workspace, path, bytes))) continue;
      found.add(path);
      return true;
    }
  };
  for (const file of files) if (!(await holds(file))) missing.push(file);
  return missing;
}

/** Whether `path` is a file of exactly `bytes`, read a piece at a time: nothing there, or no file there, is a no. */
async function holdsBytes(workspace: Workspace, path: string, bytes: Uint8Array): Promise<boolean> {
  try {
    for (let offset = 0; ; ) {
      // One byte past the end, so a longer file shows.
      const piece = await workspace.read(path, { offset, length: Math.min(CONTENT_PIECE, bytes.length + 1 - offset) });
      if (Buffer.compare(piece, bytes.subarray(offset, offset + piece.length)) !== 0) return false;
      if (piece.length === 0) return offset === bytes.length;
      offset += piece.length;
      if (offset > bytes.length) return false;
    }
  } catch (error) {
    if (isWorkspaceError(error, "NOT_FOUND") || isWorkspaceError(error, "REFUSED")) return false;
    throw error;
  }
}

type Kind = Entry["kind"];

/** The names in each folder of `workspace`, by its path, each read once from its listing (none for a folder not there
 *  yet, and for one the caller says is new, which is not listed) and kept up to date with what the copy takes. */
function takenNames(workspace: Pick<Workspace, "list">, also?: Pick<Workspace, "list">): (dir: string, isNew?: boolean) => Promise<Map<string, Kind>> {
  const folders = new Map<string, Promise<Map<string, Kind>>>();
  return (dir, isNew = false) => {
    let names = folders.get(dir);
    if (!names) {
      const listed = (from: Pick<Workspace, "list">) => from.list(dir).then(
        (entries) => new Map(entries.map((entry) => [entry.name, entry.kind])),
        (error: unknown) => {
          if (isWorkspaceError(error, "NOT_FOUND")) return new Map<string, Kind>();
          throw error;
        },
      );
      names = isNew ? Promise.resolve(new Map<string, Kind>())
        : also ? Promise.all([listed(also), listed(workspace)]).then(([theirs, ours]) => new Map([...theirs, ...ours])) : listed(workspace);
      folders.set(dir, names);
    }
    return names;
  };
}

/** `name`, or its first suffixed form, that `names` leaves free for a `kind`: a folder may go into one already there,
 *  a file only where nothing is. The name is taken in `names`. */
function free(names: Map<string, Kind>, name: string, kind: Kind): string {
  for (let n = 1; ; n++) {
    const candidate = suffixed(name, n);
    const there = names.get(candidate);
    if (there === undefined) {
      names.set(candidate, kind);
      return candidate;
    }
    if (kind === "dir" && there === "dir") return candidate;
  }
}
