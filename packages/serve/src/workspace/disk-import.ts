// EXPERIMENTAL: one agent's folder copied from another Archil disk onto the request's workspace's own disk (POST
// /v2/workspace/disk/import), so an agent whose runs kept their files on a disk of their own moves onto its workspace's.
// The disk read from is opened through ReadOnlyDisk, which can list and read and nothing else: nothing is written to it,
// renamed on it or deleted from it, so it stays as it was and can be used again. Under agents/<from agent>/, every
// regular file in home/, workspace/ and runs/<run>/ for each run the caller lists is copied, at any depth and whatever its
// name (a dot-name too), to the same path under agents/<to agent>/; folders are made by the files in them. Any other file
// is named in not_copied with why: a run not listed is not this workspace's to take. Each file is read once as a stream, its MD5 taken as it
// goes, and written whole (one PUT up to 16 MiB, else a multipart upload of 16 MiB parts); then the copy is listed once
// and each file read back, so the answer gives, per file, its size and etag as the source listed it, the MD5 of the
// bytes read, and the size, etag and MD5 of what the destination holds. A caller compares them: this module says what
// happened and never decides the copy is good. A file that can't be read or written is named with why, and the rest go
// on. The destination agent's id: the agent its external reference names in the workspace, else one reserved for that
// reference (reserveImportAgent), which the reference's first start takes (runs-over-store.ts startInline).
import { createHash } from "node:crypto";
import type { Settings } from "../store/index.js";
import type { ArchilDisk, ArchilObject } from "./archil-disk.js";
import { agentFolderKey } from "./workspace-disk.js";

/** What the copy may do on the disk it reads: list and read. */
export type ReadOnlyDisk = Pick<ArchilDisk, "id" | "listPage" | "getRangeStream">;

/** `disk` as the copy reads it: its list and read calls alone, so no write can reach it. */
export const readOnly = (disk: ArchilDisk): ReadOnlyDisk => ({
  id: disk.id,
  listPage: (prefix, options) => disk.listPage(prefix, options),
  getRangeStream: (key, range) => disk.getRangeStream(key, range),
});

export type CopiedFile = {
  readonly path: string;
  readonly size: number;
  readonly source_etag: string | null;
  readonly md5: string;
  readonly written: { readonly size: number; readonly etag: string | null; readonly md5: string };
};
export type NotCopied = { readonly path: string; readonly reason: string };

/** The largest file written in one PUT, and each part of a larger one. */
export const PART_BYTES = 16 * 1024 * 1024;

/** The settings key of the agent id reserved for external reference `ref` ("<source>:<kind>:<id>") by an import. */
export const importAgentKey = (ref: string): string => `archil.import-agent.${ref}`;

type Reserved = { readonly agentId: string; readonly workspace: string };
const reservedOf = (row: unknown): Reserved | undefined => {
  const { agentId, workspace } = (typeof row === "object" && row !== null ? row : {}) as { agentId?: unknown; workspace?: unknown };
  return typeof agentId === "string" && typeof workspace === "string" ? { agentId, workspace } : undefined;
};

/** The agent id an import in `workspace` reserved for `ref`, or undefined (none, or another workspace's). */
export async function importedAgentId(settings: Pick<Settings, "get">, ref: string, workspace: string | null | undefined): Promise<string | undefined> {
  const held = reservedOf(await settings.get(importAgentKey(ref)));
  return held !== undefined && held.workspace === workspace ? held.agentId : undefined;
}

/** The agent id for `ref`'s folder in `workspace`: the one reserved before (two imports at once keep the first one
 *  written), else `fresh`; undefined when another workspace's import holds `ref`. */
export async function reserveImportAgent(settings: Pick<Settings, "putIfAbsent">, ref: string, workspace: string, fresh: string): Promise<string | undefined> {
  const held = reservedOf(await settings.putIfAbsent(importAgentKey(ref), { agentId: fresh, workspace })) ?? { agentId: fresh, workspace };
  return held.workspace === workspace ? held.agentId : undefined;
}

async function listAll(disk: ReadOnlyDisk, prefix: string): Promise<ArchilObject[]> {
  const found: ArchilObject[] = [];
  let token: string | undefined;
  do {
    const page = await disk.listPage(prefix, { recursive: true, ...(token === undefined ? {} : { token }) });
    found.push(...page.objects.filter((object) => !object.key.endsWith("/")));
    token = page.next;
  } while (token !== undefined);
  return found;
}

/** The whole object at `key`, of `size` bytes, as it streams; refused when the disk gives another length. */
async function* whole(disk: ReadOnlyDisk, key: string, size: number): AsyncIterable<Uint8Array> {
  let read = 0;
  if (size > 0) {
    for await (const chunk of disk.getRangeStream(key, `bytes=0-${size - 1}`)) {
      read += chunk.length;
      yield chunk;
    }
  }
  if (read !== size) throw new Error(`read ${read} bytes of ${size}`);
}

async function md5Of(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash("md5");
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest("hex");
}

/** `chunks` written whole at `key`, and their MD5. */
async function writeWhole(to: ArchilDisk, key: string, chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const hash = createHash("md5");
  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let upload: string | undefined;
  const parts: { partNumber: number; etag: string }[] = [];
  const flush = async (): Promise<void> => {
    upload ??= await to.createUpload(key);
    parts.push(await to.uploadPart(key, upload, parts.length + 1, Buffer.concat(pending)));
    pending = [];
    pendingBytes = 0;
  };
  try {
    for await (const chunk of chunks) {
      hash.update(chunk);
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes >= PART_BYTES) await flush();
    }
    if (upload === undefined) await to.putObject(key, Buffer.concat(pending));
    else {
      if (pendingBytes > 0) await flush();
      await to.completeUpload(key, upload, parts);
    }
  } catch (error) {
    if (upload !== undefined) await to.abortUpload(key, upload).catch(() => undefined);
    throw error;
  }
  return hash.digest("hex");
}

const words = (error: unknown): string => String((error as Error)?.message ?? error).slice(0, 300);

/** Why `path` (in an agent's folder) is not copied for runs `runs`, or undefined when it is. */
function notTaken(path: string, runs: ReadonlySet<string>): string | undefined {
  const [top, run, ...rest] = path.split("/");
  if (top === "runs") return run !== undefined && rest.length > 0 && runs.has(run) ? undefined : "not a listed run";
  return (top === "home" || top === "workspace") && run !== undefined ? undefined : "not under home/, workspace/ or a listed run";
}

/** Agent `fromAgent`'s folder on `from` copied to agent `toAgent`'s folder on `to`, its runs/ for `runs` alone (this
 *  module's header). */
export async function copyAgentFolder(from: ReadOnlyDisk, fromAgent: string, to: ArchilDisk, toAgent: string, runs: ReadonlySet<string>): Promise<{ files: CopiedFile[]; not_copied: NotCopied[] }> {
  const source = `${agentFolderKey(fromAgent)}/`;
  const target = `${agentFolderKey(toAgent)}/`;
  const sent: { path: string; size: number; etag: string | null; md5: string }[] = [];
  const notCopied: NotCopied[] = [];
  const listed = await listAll(from, source);
  // A run's folder a computer mounted (folder-values.ts markMounted) is handed on only once checked, by its own run.
  const marks = new Set(listed.map((object) => object.key));
  const mounted = (path: string): boolean => path.startsWith("runs/") && marks.has(`${source}runs/${path.split("/")[1]}/mounted`);
  for (const object of listed) {
    // A key the listing gives outside the agent's folder, or with an empty, "." or ".." segment, is not copied: every
    // write stays under the destination agent's folder.
    const inside = object.key.startsWith(source);
    const path = inside ? object.key.slice(source.length) : object.key;
    if (!inside || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
      notCopied.push({ path, reason: "outside the agent's folder" });
      continue;
    }
    const why = notTaken(path, runs) ?? (mounted(path) ? "a computer mounted this run's folder: its files are read through the run" : undefined);
    if (why !== undefined) {
      notCopied.push({ path, reason: why });
      continue;
    }
    try {
      sent.push({ path, size: object.size, etag: object.etag ?? null, md5: await writeWhole(to, target + path, whole(from, object.key, object.size)) });
    } catch (error) {
      notCopied.push({ path, reason: words(error) });
    }
  }
  const held = new Map((await listAll(to, target)).map((object) => [object.key.slice(target.length), object]));
  const files: CopiedFile[] = [];
  for (const file of sent) {
    const written = held.get(file.path);
    if (written === undefined) {
      notCopied.push({ path: file.path, reason: "not listed on the destination after it was written" });
      continue;
    }
    try {
      const md5 = await md5Of(whole(to, written.key, written.size));
      files.push({ path: file.path, size: file.size, source_etag: file.etag, md5: file.md5, written: { size: written.size, etag: written.etag ?? null, md5 } });
    } catch (error) {
      notCopied.push({ path: file.path, reason: `written, but not read back: ${words(error)}` });
    }
  }
  return { files, not_copied: notCopied };
}
