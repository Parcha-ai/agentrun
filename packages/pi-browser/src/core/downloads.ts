import { createHash } from "node:crypto";
import path from "node:path";
import { refusedError } from "./custody.js";
import type { BrowserProvider, RemoteFile } from "./host.js";
import type { LeaseRef } from "./lease.js";

export const DOWNLOADS_DIR = "downloads";
export const DOWNLOADS_MANIFEST = "downloads/manifest.json";
/** Beside `downloads/`, not in it, so no downloaded file can take its name; temporary names start with a dot, which no
 *  download name does. */
const LOCK_FILE = ".downloads.lock";
export const MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024;
export const MAX_DOWNLOAD_FILES = 50;
/** How much of a file one read takes, when a name already taken is compared with a download's bytes. */
const COMPARE_READ_BYTES = 8 * 1024 * 1024;

/** The workspace browser_downloads copies into: the host's own file calls on it, never a path of this machine. Every path
 *  is relative to the workspace's root, folders separated by "/", and no call follows a link, on the way to its path or
 *  at its end: a link there is refused, so a folder that another process sharing the workspace swaps for a link (a
 *  computer that mounts it) leads no call outside it. agentrun-serve's Workspace is one (its local folder walks each
 *  path by handles opened with O_NOFOLLOW). */
export interface DownloadsWorkspace {
  /** The bytes of regular file `path`, or `length` of them from `offset`. Anything else there (a link, a folder, a FIFO)
   *  is refused, without waiting on it; nothing there fails with `code` "NOT_FOUND". */
  read(path: string, range?: { readonly offset?: number; readonly length?: number }): Promise<Uint8Array>;
  /** What is at `path`, never following it, or undefined when nothing is. */
  stat(path: string): Promise<{ readonly kind: "file" | "dir" | "link" | "other"; readonly size: number; readonly mtimeMs: number } | undefined>;
  /** Folder `path` made with its parents; one already there is fine, anything else there (a link, a file) is refused. */
  mkdir(path: string): Promise<void>;
  /** File `path` replaced by `data` in one step. */
  write(path: string, data: Uint8Array | string): Promise<void>;
  /** File `path` made with `data` only when nothing is at it, in one step: true when made, false when something is
   *  already there, which is kept. */
  writeNew(path: string, data: Uint8Array | string): Promise<boolean>;
  /** File `path` removed; nothing there is no failure with `force`. */
  remove(path: string, options?: { readonly force?: boolean }): Promise<void>;
  /** The absolute path the model reaches this workspace by, where a relative path of its file tools is another folder's:
   *  the answer names each file under it. Absent: by its path here. */
  readonly at?: string;
}

/** What a skipped download the browser is still writing says: the next call files it. */
export const STILL_DOWNLOADING = "still downloading; call browser_downloads again";
/** A provider's read of a file the browser was still writing (its bytes or its name moved while it was read). */
export class DownloadNotSettled extends Error {
  readonly code = "not_settled";
  constructor(name: string) { super(`${name} changed while it was read`); }
}

/** The handle `browser_release` returns for a session's recording; the host's `read` door resolves it. */
export const recordingHandle = (sessionId: string): string => `session:${sessionId}`;

export type DownloadEntry = { name: string; path: string; sizeBytes: number; sha256: string };
export type DownloadsResult = { fetched: DownloadEntry[]; already_fetched: DownloadEntry[]; skipped: Array<{ name: string; reason: string }>; manifest: string };
type ManifestRow = DownloadEntry & { remote: { name: string; sizeBytes: number; modifiedAt: string | null }; session: string; fetchedAt: string };
type Manifest = { schema: "pi-browser.downloads.v1"; files: ManifestRow[] };

/** A name that stays inside `downloads/`: the last path segment, no control characters, not hidden, not the manifest. */
export function safeDownloadName(remote: string): string {
  const base = (remote.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/^[\s.]+/, "").trim().slice(0, 200);
  return !base || base === "manifest.json" ? "download" : base;
}

const sameRemote = (row: ManifestRow, session: string, file: RemoteFile) => row.session === session && row.remote.name === file.name && row.remote.sizeBytes === file.sizeBytes && row.remote.modifiedAt === file.modifiedAt;
const words = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** A regular file is at `rel`: a path a manifest row names, which anything sharing the workspace can edit, so one the
 *  workspace refuses holds no file. */
const isFile = (workspace: DownloadsWorkspace, rel: string) => workspace.stat(rel).then((at) => at?.kind === "file", () => false);

/** Whether `rel` is a regular file of `size` bytes whose SHA-256 is `sha256`, read in parts. */
async function holds(workspace: DownloadsWorkspace, rel: string, size: number, sha256: string): Promise<boolean> {
  const at = await workspace.stat(rel);
  if (at?.kind !== "file" || at.size !== size) return false;
  const hash = createHash("sha256");
  for (let read = 0; read < size;) {
    const part = await workspace.read(rel, { offset: read, length: Math.min(COMPARE_READ_BYTES, size - read) });
    if (part.byteLength === 0) return false;
    hash.update(part);
    read += part.byteLength;
  }
  return hash.digest("hex") === sha256;
}

const withRow = (rows: ManifestRow[], row: ManifestRow): ManifestRow[] =>
  [...rows.filter((r) => r.path !== row.path || (r.sha256 === row.sha256 && !(r.session === row.session && r.remote.name === row.remote.name))), row];

/** `run` while this call holds lock file `file` of `workspace`, made only where nothing is at its name; one older than
 *  30 s is a dead writer's, and is removed. */
export async function withLock<T>(workspace: DownloadsWorkspace, file: string, run: () => Promise<T>, what = DOWNLOADS_MANIFEST): Promise<T> {
  for (const deadline = Date.now() + 10_000; ; await new Promise((r) => setTimeout(r, 25 + Math.random() * 50))) {
    if (await workspace.writeNew(file, "")) break;
    const at = await workspace.stat(file);
    if (at !== undefined && Date.now() - at.mtimeMs > 30_000) await workspace.remove(file, { force: true });
    else if (Date.now() > deadline) throw new Error(`${what} is locked by another writer`);
  }
  try { return await run(); } finally { await workspace.remove(file, { force: true }); }
}

/** A manifest that is there but unreadable is refused, never replaced: its rows are the only record of earlier fetches.
 *  Only a regular file is read: the workspace's read refuses a link, a folder or a FIFO, and never waits on one. */
async function readManifest(workspace: DownloadsWorkspace): Promise<Manifest> {
  let raw: string;
  try { raw = Buffer.from(await workspace.read(DOWNLOADS_MANIFEST)).toString("utf8"); } catch (error) {
    if ((error as { code?: unknown } | undefined)?.code === "NOT_FOUND") return { schema: "pi-browser.downloads.v1", files: [] };
    throw refusedError(`${DOWNLOADS_MANIFEST} cannot be read as a regular file (${words(error)}); move it, then call browser_downloads again.`);
  }
  let parsed: Manifest | null = null;
  try { parsed = JSON.parse(raw) as Manifest; } catch {}
  if (parsed?.schema === "pi-browser.downloads.v1" && Array.isArray(parsed.files)) return parsed;
  throw refusedError(`${DOWNLOADS_MANIFEST} exists but is not a pi-browser downloads manifest; fix or move it, then call browser_downloads again.`);
}

/** Skips what the workspace already holds; one failing file is skipped with its reason. Every file call goes through
 *  `workspace`, which follows no link: a `downloads/` that is a link, or anything but a folder, is refused before any
 *  write, and so is a manifest that is not a regular file. */
export async function fetchDownloads(options: { provider: Pick<BrowserProvider, "downloads">; ref: LeaseRef; session: string; workspace: DownloadsWorkspace; maxBytes?: number; maxFiles?: number; now?: () => Date; redact?: (text: string) => string }): Promise<DownloadsResult> {
  const { provider, ref, session, workspace } = options;
  if (!provider.downloads) throw new Error("this provider cannot list downloads");
  const maxBytes = options.maxBytes ?? MAX_DOWNLOAD_BYTES;
  try {
    await workspace.mkdir(DOWNLOADS_DIR);
  } catch (error) {
    throw refusedError(`${DOWNLOADS_DIR}/ in the workspace is not a directory the browser can copy into (${words(error)}); move it, then call browser_downloads again.`);
  }
  const manifest = await readManifest(workspace);
  const told = (path: string): string => (workspace.at === undefined ? path : `${workspace.at}/${path}`);
  const result: DownloadsResult = { fetched: [], already_fetched: [], skipped: [], manifest: told(DOWNLOADS_MANIFEST) };
  const entry = (row: ManifestRow): DownloadEntry => ({ name: row.name, path: told(row.path), sizeBytes: row.sizeBytes, sha256: row.sha256 });

  const remote = await provider.downloads.list(ref);
  let attempted = 0;
  for (const file of remote) {
    const known = manifest.files.find((row) => sameRemote(row, session, file));
    if (known && (await isFile(workspace, known.path))) { result.already_fetched.push(entry(known)); continue; }
    if (file.downloading) { result.skipped.push({ name: file.name, reason: STILL_DOWNLOADING }); continue; }
    // Counts attempts, not places in the provider's list, so files fetched before never starve the ones behind them.
    if (attempted >= (options.maxFiles ?? MAX_DOWNLOAD_FILES)) { result.skipped.push({ name: file.name, reason: "over the per-call file limit; call again" }); continue; }
    attempted += 1;
    if (file.sizeBytes > maxBytes) { result.skipped.push({ name: file.name, reason: `larger than the ${maxBytes}-byte limit` }); continue; }
    try {
      // The bytes are held here (at most maxBytes): nothing is written until the file is whole and its name chosen, as
      // its name may be its digest's. Each chunk is copied into one buffer, sized by the provider's listed size, as it
      // comes and then dropped, so the file is held once; a read longer than listed grows it (to maxBytes at most).
      const hash = createHash("sha256");
      let held = Buffer.allocUnsafe(Number.isSafeInteger(file.sizeBytes) && file.sizeBytes > 0 ? Math.min(file.sizeBytes, maxBytes) : 0);
      let size = 0;
      for await (const chunk of await provider.downloads.read(ref, file.name, maxBytes)) {
        if (size + chunk.byteLength > maxBytes) throw new Error(`larger than the ${maxBytes}-byte limit`);
        if (size + chunk.byteLength > held.length) {
          const grown = Buffer.allocUnsafe(Math.min(maxBytes, Math.max(held.length * 2, size + chunk.byteLength)));
          held.copy(grown, 0, 0, size);
          held = grown;
        }
        hash.update(chunk);
        held.set(chunk, size);
        size += chunk.byteLength;
      }
      const bytes = held.subarray(0, size);
      const sha256 = hash.digest("hex");
      // Naming, placing and recording are one step under the lock, so two writers never both find a name free. A file is
      // placed only where nothing is at its name (writeNew), so it never replaces other contents: a name that holds these
      // very bytes is this file already, and one taken by other bytes gains this file's digest.
      const wanted = safeDownloadName(file.name);
      const ext = path.extname(wanted);
      const row = await withLock(workspace, LOCK_FILE, async () => {
        const names = [wanted, ...[8, 16, 32, 64].map((digits) => `${path.basename(wanted, ext)}-${sha256.slice(0, digits)}${ext}`)];
        let name: string | undefined;
        for (const candidate of names) {
          const rel = path.posix.join(DOWNLOADS_DIR, candidate);
          if ((await workspace.writeNew(rel, bytes)) || (await holds(workspace, rel, size, sha256))) { name = candidate; break; }
        }
        if (name === undefined) throw new Error(`every name for it in ${DOWNLOADS_DIR}/ holds other bytes`);
        const placed: ManifestRow = { name, path: path.posix.join(DOWNLOADS_DIR, name), sizeBytes: size, sha256, remote: { name: file.name, sizeBytes: file.sizeBytes, modifiedAt: file.modifiedAt }, session, fetchedAt: (options.now?.() ?? new Date()).toISOString() };
        const latest = withRow((await readManifest(workspace)).files, placed);
        await workspace.write(DOWNLOADS_MANIFEST, `${JSON.stringify({ schema: "pi-browser.downloads.v1", files: latest }, null, 2)}\n`);
        return placed;
      });
      manifest.files = withRow(manifest.files, row);
      result.fetched.push(entry(row));
    } catch (error) {
      const reason = error instanceof DownloadNotSettled ? STILL_DOWNLOADING : error instanceof Error ? (options.redact ?? ((text: string) => text))(error.message).slice(0, 200) : "the read failed";
      result.skipped.push({ name: file.name, reason });
    }
  }
  return result;
}
