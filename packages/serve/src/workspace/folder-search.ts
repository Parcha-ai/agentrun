// A folder on a disk read back whole and searched for the values the runner's redactor holds, by held-files.ts's rule.
// Nothing on the disk is written or removed; keys are handed back as data, and no error here holds a path or a value.
//
// - A file is known by the SHA-256 of the bytes searched, taken in the read that searched them; its name, size, time and
//   ETag decide nothing. A sum judged before for these same values is not searched again.
// - A file of at most APART_BYTES is held whole. A longer one is streamed, one at a time, and summed; where that sum is
//   new it is streamed again and searched in pieces, and known from then on by the sum of those searched bytes.
// - Fail closed: a file not read whole at its listed size, a link (never followed; its read answers 501), or one whose
//   check was not made is `unread`, and `through` is false, as after an abort. A listing that fails or repeats a page
//   throws.
import { createHash } from "node:crypto";
import type { Redact } from "../runner/redact.js";
import type { ArchilDisk } from "./archil-disk.js";
import { APART_BYTES } from "./checks-apart.js";
import { heldFinds, pieceSearch } from "./held-files.js";

/** The most files read at once, so the most held whole: 32 MiB of them. */
const PARALLEL_MAX = 32;

/** Why a file is not known clean: its read failed, it is gone, it is a link, it is not the length listed, its check was
 *  not made (in time, or with the check to itself: "late"), or the search was aborted. */
export type Unread = "read" | "gone" | "link" | "changed" | "unserved" | "late" | "aborted";

export type FolderSearch = {
  readonly through: boolean;
  readonly clean: Set<string>;
  /** The path under `prefix` of every file and folder whose path holds no value. */
  readonly names: string[];
  /** Files, and folders, whose path or bytes hold a value; `sum` where the bytes were read. */
  readonly found: { readonly key: string; readonly sum?: string }[];
  readonly unread: { readonly key: string; readonly why: Unread }[];
  readonly files: number;
  readonly bytes: number;
  readonly searchedBytes: number;
};

type Listed = { readonly key: string; readonly size: number };
type Read = Listed & { sum?: string; why?: Unread };

class NotRead extends Error {
  constructor(readonly why: Unread) {
    super(why);
  }
}

const whyOf = (error: unknown): Unread => {
  if (error instanceof NotRead) return error.why;
  const { status, why } = (error ?? {}) as { status?: unknown; why?: unknown };
  return status === 404 ? "gone" : status === 501 ? "link" : why === "changed" ? "changed" : "read";
};

async function listed(disk: Pick<ArchilDisk, "listPage">, prefix: string, signal?: AbortSignal): Promise<Map<string, number>> {
  const keys = new Map<string, number>();
  const seen = new Set<string>();
  let token: string | undefined;
  do {
    if (signal?.aborted) throw new Error("the search of a folder was aborted while it was listed");
    const page = await disk.listPage(prefix, { recursive: true, ...(token === undefined ? {} : { token }) }).catch(() => {
      throw new Error("the folder to search could not be listed");
    });
    for (const { key, size } of page.objects) keys.set(key, size);
    for (const key of page.commonPrefixes) keys.set(key, 0);
    token = page.next;
    if (token !== undefined && seen.has(token)) throw new Error("the listing of the folder to search repeated a page");
    if (token !== undefined) seen.add(token);
  } while (token !== undefined);
  return keys;
}

export async function searchFolder({ disk, prefix, redact, clean, holds: held, signal }: {
  readonly disk: Pick<ArchilDisk, "listPage" | "getRangeStream">;
  /** The folder's key, "" for the whole disk. */
  readonly prefix: string;
  readonly redact: Redact;
  /** Sums found clean, and found to hold one, by a search for these same values: neither is searched again. */
  readonly clean: ReadonlySet<string>;
  readonly holds?: ReadonlySet<string>;
  readonly signal?: AbortSignal;
}): Promise<FolderSearch> {
  const finds = heldFinds(redact);
  const root = prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
  const found: FolderSearch["found"] = [];
  const unread: FolderSearch["unread"] = [];
  const small: Read[] = [];
  const large: Read[] = [];
  const named = new Set<string>();
  const names: string[] = [];
  for (const [key, size] of await listed(disk, root, signal)) {
    if (key === root) continue;
    const folder = key.endsWith("/") && size === 0;
    const path = key.startsWith(root) ? key.slice(root.length) : key;
    if (!finds.path(path)) names.push(folder ? path.slice(0, -1) : path);
    else if (folder) found.push({ key });
    else named.add(key);
    if (!folder) (size > APART_BYTES ? large : small).push({ key, size });
  }

  const passed = new Set<string>();
  const holding = new Set<string>(held);
  let bytes = 0;
  let searchedBytes = 0;

  /** The chunks of `file`, its listed bytes exactly: one more is asked for, so a longer file is seen. */
  async function* chunksOf({ key, size }: Listed): AsyncGenerator<Uint8Array> {
    let got = 0;
    for await (const chunk of disk.getRangeStream(key, `bytes=0-${size}`, signal)) {
      if (signal?.aborted) throw new NotRead("aborted");
      got += chunk.length;
      if (got > size) throw new NotRead("changed");
      yield chunk;
    }
    if (got !== size) throw new NotRead("changed");
  }

  /** Each new sum's search, one at a time: a check's time does not count its wait behind another of this folder's. */
  const searches = new Map<string, Promise<Unread | undefined>>();
  let last: Promise<unknown> = Promise.resolve();
  const searched = (sum: string, data: Buffer): Promise<Unread | undefined> => {
    let search = searches.get(sum);
    if (search === undefined) {
      search = last.then(async () => {
        if (signal?.aborted) return "aborted";
        const got = await finds.whole(data);
        if (typeof got === "string") return got;
        (got ? holding : passed).add(sum);
        searchedBytes += data.length;
        return undefined;
      });
      last = search.catch(() => undefined);
      searches.set(sum, search);
    }
    return search;
  };

  const readSmall = async (file: Read): Promise<void> => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of chunksOf(file)) chunks.push(chunk);
    const data = Buffer.concat(chunks);
    file.sum = createHash("sha256").update(data).digest("hex");
    bytes += data.length;
    if (!clean.has(file.sum) && !holding.has(file.sum)) file.why = await searched(file.sum, data);
  };

  const readLarge = async (file: Read): Promise<void> => {
    const summed = createHash("sha256");
    for await (const chunk of chunksOf(file)) summed.update(chunk);
    bytes += file.size;
    const sum = summed.digest("hex");
    if (clean.has(sum) || passed.has(sum) || holding.has(sum)) {
      file.sum = sum;
      return;
    }
    const hash = createHash("sha256");
    const pieces = pieceSearch(finds);
    for await (const chunk of chunksOf(file)) {
      hash.update(chunk);
      await pieces.push(chunk);
    }
    const holds = await pieces.end();
    file.sum = hash.digest("hex");
    if (holds === true) holding.add(file.sum);
    else if (holds !== false) file.why = holds;
    else passed.add(file.sum);
    if (typeof holds === "boolean") searchedBytes += file.size;
  };

  const readAll = async (files: readonly Read[], lanes: number, read: (file: Read) => Promise<void>): Promise<void> => {
    const next = files.values();
    await Promise.all(Array.from({ length: Math.min(lanes, files.length) }, async () => {
      for (const file of next) {
        try {
          if (signal?.aborted) throw new NotRead("aborted");
          await read(file);
        } catch (error) {
          file.why = signal?.aborted ? "aborted" : whyOf(error);
        }
      }
    }));
  };
  await readAll(small, PARALLEL_MAX, readSmall);
  await readAll(large, 1, readLarge);

  const kept = new Set<string>();
  // Judged once every file is read, so equal files get one answer, a found one first.
  for (const { key, sum, why } of [...small, ...large]) {
    const holds = sum !== undefined && holding.has(sum);
    const known = sum !== undefined && !holds && (clean.has(sum) || passed.has(sum));
    if (holds || named.has(key)) found.push({ key, ...(sum === undefined ? {} : { sum }) });
    else if (known) kept.add(sum);
    if (!holds && !known) unread.push({ key, why: why ?? "read" });
  }
  const through = unread.length === 0 && !signal?.aborted;
  return { through, clean: kept, names, found, unread, files: small.length + large.length, bytes, searchedBytes };
}
