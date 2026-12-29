// What a run's mounted folder is searched for once its computer is gone (folder-search.ts), and which of its files were
// found clean. Two records, both sealed under the server's seal key and bound to the run and its folder:
// - The values: a settings row per run. Each is added before it goes into a computer (`add` throws when it was not
//   written, so the value then does not go in), and all are erased once the search is through or their last day has come.
// - The clean sums: one file beside the run's work folder, where no computer's mount reaches. It names the list of values
//   its files were searched for by a MAC, and counts only for that very list.
//   One is kept for each list of values, so a later turn's search goes by it where its values are erased (`earlier`).
// Fail closed: a row that is gone, does not open, or whose values were erased with no search through (`lost`) never reads
// as searched, and `lost` stays with the row whatever a later turn adds. No error here holds a value.
import { createHash, createHmac } from "node:crypto";
import { posix } from "node:path";
import { heldRedactorOf } from "../runner/redact.js";
import { sealColumn, type SealedAt, unsealColumn } from "../store/seal.js";
import type { Settings } from "../store/store.js";
import type { ArchilDisk } from "./archil-disk.js";
import { heldFinds, pieceSearch } from "./held-files.js";
import { runKey } from "./paths.js";

/** The most a folder's values are kept after its run's end with no search through. */
export const FOLDER_VALUES_MS = 24 * 60 * 60 * 1000;
const PREFIX = "folder_search:";
const TRIES = 8;
const ZERO = Buffer.alloc(1);

/** A run's folder: the disk it is on and the agent it is under. */
export type SearchedFolder = { readonly runId: string; readonly agentId: string; readonly disk: string };

type Row = {
  readonly v: 1;
  /** `holding`: `sealed` has the values to search for. `through`: searched, they are erased. `lost`: erased unsearched. */
  readonly state: "holding" | "through" | "lost";
  /** The values by a MAC (macOf), which a clean list names. */
  readonly mac: string;
  readonly sealed: string | null;
  readonly lost?: true;
  /** When the values go unsearched (ms, the store's clock); none while the run goes on. */
  readonly until?: number;
  /** A search of it is under way until then at the latest. */
  readonly busy?: number;
  /** The searches begun after this end: each keeps the next off for twice as long. */
  readonly tries?: number;
  /** `holding`: the last mount of the folder, by a name of its own, and the computer it was for once that one is made. */
  readonly by?: { readonly mount: string; readonly computer?: string };
  /** `holding`: the links the last computer of the folder had as it let go, their texts searched (linksOf). */
  readonly read?: { readonly links: number; readonly found: boolean };
  /** `through`: how many links, whose targets are not checked. A folder with one is not to be opened to another run. */
  readonly links?: number;
  /** `through`: a file, a name or a link's text held a value, or a link's text was not read. */
  readonly found?: true;
  /** The MAC of an earlier turn's list that found some, its values erased: a file not on that list may hold one. */
  readonly earlier?: string;
};

/** What a folder can be searched for now. `values` only while they are held. */
export type FolderValues = { readonly state: "none" | "unreadable" | "through" | "lost"; readonly mac?: string } | { readonly state: "holding"; readonly values: readonly string[]; readonly mac: string; readonly lost: boolean; readonly earlier?: string; readonly read?: Row["read"] };

/** Told the texts of a folder's links, all of them, or undefined for not all read. */
export type LinksRead = (texts: readonly Uint8Array[] | undefined) => Promise<void>;

type Rows = Pick<Settings, "get" | "putIfAbsent" | "replaceIf" | "all">;

const keyOf = (runId: string): string => PREFIX + runId;
const placeOf = ({ runId, agentId, disk }: SearchedFolder, column: "values" | "clean"): SealedAt => ({ table: "folder_search", row: `${disk}/${runKey(agentId, runId)}`, column });
const rowOf = (value: unknown): Row | undefined => {
  const row = value as Partial<Row> | null | undefined;
  if (typeof row !== "object" || row === null || row.v !== 1 || typeof row.mac !== "string") return undefined;
  if (row.state === "holding" ? typeof row.sealed !== "string" : row.sealed !== null || (row.state !== "through" && row.state !== "lost")) return undefined;
  return row as Row;
};

/** Names a list of values: HMAC-SHA256 of it, sorted, under a key derived from the seal key for this alone. */
function macOf(sealKey: Buffer, values: readonly string[]): string {
  const key = createHmac("sha256", sealKey).update("agentrun-serve folder search values mac v1").digest();
  return createHmac("sha256", key).update(JSON.stringify([...values].sort())).digest("hex");
}

export function folderValues(settings: Rows, sealKey: Buffer, now: () => Promise<number>) {
  const opened = (at: SearchedFolder, value: unknown): FolderValues => {
    if (value === undefined) return { state: "none" };
    const row = rowOf(value);
    if (!row) return { state: "unreadable" };
    if (row.state !== "holding") return { state: row.lost ? "lost" : row.state, mac: row.mac };
    try {
      const values: unknown = JSON.parse(unsealColumn(sealKey, placeOf(at, "values"), Buffer.from(row.sealed!, "base64")).toString("utf8"));
      if (!Array.isArray(values) || !values.every((one) => typeof one === "string") || macOf(sealKey, values) !== row.mac) return { state: "unreadable" };
      return { state: "holding", values, mac: row.mac, lost: row.lost === true, ...(row.earlier ? { earlier: row.earlier } : {}), ...(row.read ? { read: row.read } : {}) };
    } catch {
      return { state: "unreadable" };
    }
  };

  /** The row as `next` makes it of the one there, one writer at a time; undefined from `next` leaves it and answers false. */
  const move = async (at: Pick<SearchedFolder, "runId">, next: (was: unknown) => Row | undefined): Promise<boolean> => {
    for (let tries = 0; tries < TRIES; tries++) {
      const was = await settings.get(keyOf(at.runId));
      const row = next(was);
      if (!row) return false;
      if (was !== undefined) {
        if (await settings.replaceIf(keyOf(at.runId), was, row)) return true;
      } else {
        const there = rowOf(await settings.putIfAbsent(keyOf(at.runId), row));
        // Each seal has its own IV: the row there with this one's bytes is this one.
        if (there?.sealed === row.sealed && there.state === row.state) return true;
      }
    }
    throw new Error("the record of what a run's folder is searched for could not be written: it kept changing");
  };

  return {
    /** What `at` is searched for, as its row reads. */
    read: async (at: SearchedFolder): Promise<FolderValues> => opened(at, await settings.get(keyOf(at.runId))),

    /** `values` held for `at` beside the ones held already, and its last day taken back: resolves once they are written.
     *  A run's first add makes the row, one with no value included. `mount` names one more mount of the folder, about to
     *  be made: no computer counts as its last until `mounted` says which. */
    add: async (at: SearchedFolder, values: readonly string[], mount?: string): Promise<void> => {
      await move(at, (was) => {
        const held = opened(at, was);
        const lost = held.state === "lost" || held.state === "unreadable" || (held.state === "holding" && held.lost);
        const all = [...new Set([...(held.state === "holding" ? held.values : []), ...values.filter(Boolean)])];
        const row = rowOf(was);
        const earlier = row?.found ? row.mac : row?.earlier;
        const by = mount === undefined ? row?.by : { mount };
        const sealed = Buffer.from(sealColumn(sealKey, placeOf(at, "values"), JSON.stringify(all))).toString("base64");
        return { v: 1, state: "holding", mac: macOf(sealKey, all), sealed, ...(lost ? { lost: true as const } : {}), ...(earlier ? { earlier } : {}), ...(by ? { by } : {}) };
      });
    },

    /** The mount named `mount` was for `computer`; nothing where another mount was begun since. */
    mounted: async (at: SearchedFolder, mount: string, computer: string): Promise<void> => {
      await move(at, (was) => {
        const row = rowOf(was);
        return row?.state === "holding" && row.by?.mount === mount ? { ...row, by: { mount, computer } } : undefined;
      });
    },

    /** What is told the texts of the folder's links, all of them, as `computer` lets it go, or undefined for not all
     *  read: they are searched for what is held, and kept with the row as it reads now. A mount or a value since keeps
     *  them out. Undefined where that computer is not known to be the last that mounted the folder. */
    linksOf: async (at: SearchedFolder, computer: string): Promise<LinksRead | undefined> => {
      const now = await settings.get(keyOf(at.runId));
      const held = opened(at, now);
      const from = rowOf(now);
      if (held.state !== "holding" || from?.by?.computer !== computer) return undefined;
      const same = (was: unknown): Row | undefined => {
        const row = rowOf(was);
        // Each seal has its own IV: another add's differs, a mount's and one of no new value too.
        return row?.state === "holding" && row.sealed === from.sealed ? row : undefined;
      };
      return async (texts) => {
        if (!texts) {
          await move(at, (was) => {
            const { read, ...row } = same(was) ?? {};
            return read ? (row as Row) : undefined;
          });
          return;
        }
        const pieces = pieceSearch(heldFinds(heldRedactorOf([...held.values], [])));
        for (const text of texts) {
          await pieces.push(text);
          await pieces.push(ZERO);
        }
        const found = await pieces.end();
        if (typeof found !== "boolean") return;
        await move(at, (was) => {
          const row = same(was);
          return row && { ...row, read: { links: texts.length, found } };
        });
      };
    },

    /** The run ended: its values go at the latest FOLDER_VALUES_MS from now. An end said again moves nothing. The time
     *  answered names this end to `take` and `through`; a later turn's add takes it back. */
    ended: async (at: Pick<SearchedFolder, "runId">): Promise<number | undefined> => {
      const until = (await now()) + FOLDER_VALUES_MS;
      let kept: number | undefined;
      await move(at, (was) => {
        const row = rowOf(was);
        kept = row?.state === "holding" ? (row.until ?? until) : undefined;
        return kept === undefined || row!.until !== undefined ? undefined : { ...row!, until };
      });
      return kept;
    },

    /** The search after the end `until`, this caller's alone for `ms`, and none again for `ms` doubled at each before it:
     *  false when another has it, it is too soon, or that end is no more. */
    take: async (at: SearchedFolder, until: number, ms: number): Promise<boolean> => {
      const time = await now();
      return move(at, (was) => {
        const row = rowOf(was);
        return row?.state === "holding" && row.until === until && !((row.busy ?? 0) > time) ? { ...row, busy: time + ms * 2 ** (row.tries ?? 0), tries: (row.tries ?? 0) + 1 } : undefined;
      });
    },

    /** The search for the values named `mac`, after the end `until`, is through but for `links` links, and `found` some:
     *  they are erased. False, nothing changed, when it does not cover what the row holds now. */
    through: async (at: SearchedFolder, mac: string, until?: number, links = 0, found = false): Promise<boolean> =>
      move(at, (was) => {
        const row = rowOf(was);
        return row?.state === "holding" && row.mac === mac && row.until === until && !row.lost ? { v: 1, state: "through", mac, sealed: null, ...(links > 0 ? { links } : {}), ...(found || row.earlier ? { found: true as const } : {}) } : undefined;
      }),

    /** Erases the values of each run whose last day has come, unsearched; `failed` are left for the next pass. `holding`:
     *  the runs whose values are still held, or can't be read. */
    expire: async (): Promise<{ readonly erased: string[]; readonly failed: string[]; readonly holding: string[] }> => {
      const time = await now();
      const erased: string[] = [];
      const failed: string[] = [];
      const holding: string[] = [];
      for (const { key, value } of await settings.all({ prefix: PREFIX })) {
        const row = rowOf(value);
        if (row?.state !== "holding" || row.until === undefined || row.until > time) {
          if (row === undefined || row.state === "holding") holding.push(key.slice(PREFIX.length));
          continue;
        }
        const gone: Row = { v: 1, state: "lost", mac: row.mac, sealed: null, lost: true };
        // A row that moved meanwhile (a turn opened the run again) is judged at the next pass.
        await settings.replaceIf(key, value, gone).then((did) => void (did && erased.push(key.slice(PREFIX.length))), () => void failed.push(key.slice(PREFIX.length)));
      }
      return { erased, failed, holding };
    },
  };
}

/** The run is deleted, its folder with it: its row goes. */
export const removeFolderValues = (settings: Pick<Settings, "remove">, runId: string): Promise<void> => settings.remove(keyOf(runId));

/** Says on the disk itself, before the first mount, that a computer mounts the folder: one whose row is gone is shut. */
const mountedKeyOf = (at: SearchedFolder): string => `${posix.dirname(runKey(at.agentId, at.runId))}/mounted`;
export async function markMounted(disk: Pick<ArchilDisk, "createObject">, at: SearchedFolder): Promise<void> {
  await disk.createObject(mountedKeyOf(at), Buffer.from("1"));
}
export async function wasMounted(disk: Pick<ArchilDisk, "getRange">, at: SearchedFolder): Promise<boolean> {
  try {
    await disk.getRange(mountedKeyOf(at), "bytes=0-0");
    return true;
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return false;
    throw error;
  }
}

/** Where a run's clean list for the values named `mac` is on its disk: beside its work folder. */
const cleanKeyOf = (at: SearchedFolder, mac: string): string => `${posix.dirname(runKey(at.agentId, at.runId))}/searched-${mac}`;
const SUM_BYTES = 32;
/** The most of a list that is read, two million records; a longer one does not open, so none of its files is clean. */
const CLEAN_MAX_BYTES = 64 * 1024 * 1024;

/** What the search of a folder found: the sums of its clean files and of those that hold a value, and its names that
 *  hold none (nameSum of the path under the folder). */
export type CleanList = { readonly sums: ReadonlySet<string>; readonly found: ReadonlySet<string>; readonly names: ReadonlySet<string> };
export const nameSum = (path: string): string => createHash("sha256").update(path).digest("hex");
const KINDS = ["sums", "found", "names"] as const;

/** The list of an earlier turn goes once a later one's, made by it, stands. */
export const removeClean = (disk: Pick<ArchilDisk, "deleteObject">, at: SearchedFolder, mac: string): Promise<void> => disk.deleteObject(cleanKeyOf(at, mac));

/** What the search for the values named `mac` found in `at`: the MAC, then a kind byte and a sum for each. */
export async function writeClean(disk: Pick<ArchilDisk, "putObject">, sealKey: Buffer, at: SearchedFolder, mac: string, list: CleanList): Promise<void> {
  const parts = [Buffer.from(mac, "hex")];
  KINDS.forEach((kind, i) => {
    for (const hex of list[kind]) parts.push(Buffer.from([i]), Buffer.from(hex, "hex"));
  });
  const plain = Buffer.concat(parts);
  if (plain.length + 1024 > CLEAN_MAX_BYTES) throw new Error("a folder's list of searched files is longer than one that is read back");
  await disk.putObject(cleanKeyOf(at, mac), sealColumn(sealKey, placeOf(at, "clean"), plain));
}

/** The list writeClean kept for the values named `mac`: empty where it is not there, does not open here for this folder,
 *  or was made for other values. A disk that does not answer throws. */
export async function readClean(disk: Pick<ArchilDisk, "getRangeStream">, sealKey: Buffer, at: SearchedFolder, mac: string): Promise<CleanList> {
  const list = { sums: new Set<string>(), found: new Set<string>(), names: new Set<string>() };
  const chunks: Uint8Array[] = [];
  try {
    for await (const chunk of disk.getRangeStream(cleanKeyOf(at, mac), `bytes=0-${CLEAN_MAX_BYTES - 1}`)) chunks.push(chunk);
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return list;
    throw error;
  }
  let plain: Buffer;
  try {
    plain = unsealColumn(sealKey, placeOf(at, "clean"), Buffer.concat(chunks));
  } catch {
    return list;
  }
  if ((plain.length - SUM_BYTES) % (SUM_BYTES + 1) !== 0 || plain.subarray(0, SUM_BYTES).toString("hex") !== mac) return list;
  for (let from = SUM_BYTES; from < plain.length; from += SUM_BYTES + 1) {
    const kind = KINDS[plain[from]!];
    if (kind !== undefined) list[kind].add(plain.subarray(from + 1, from + 1 + SUM_BYTES).toString("hex"));
  }
  return list;
}
