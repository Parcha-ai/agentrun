// A computer's copy of a folder that other runs work in too (own-changes.ts), for a claim of one run: what of the folder
// is copied (runPart), the copy begun in a new computer (copyIn), gone on with in one the run comes back to (comeBack),
// and the list of what the run last had in common with the disk, kept after every save so that it is at hand at the next
// claim. The list is the server's own: read back, it is taken whole or not at all, and with none the run deletes nothing.
import { posix } from "node:path";
import { type ComputerClient, fail, type FileEntry, folderPathProblem, FolderSync, ok, type Result, type SyncKnown, WORKSPACE } from "@parcha/agentrun-computer";
import { besideOf, besideStore } from "./beside.js";
import { ownWords } from "./provider-error-words.js";
import { backOf, besideName, type ChangingStore, type DiskNow, type Had, type Held, type Here, nothingHad, type OnDisk, ownChangesStore, sameBytes, type Shared as SharedEntry } from "./own-changes.js";
import { type FolderStore, holdSynced, type Pulled, pulledBy, pullFolder, type PushFigures, putInto, type StoredEntry, type StoredFolder, storedFolder } from "./synced-folder.js";

const RUNS = "runs";
/** The record of the modes and links of an agent's folder, in that folder: it goes where the folder goes. */
export const AGENT_META = "agent.sync.json";
/** What the server keeps in an agent's folder beside the agent's own files: neither copied nor changed by a run. */
export const SERVERS_NAMES: ReadonlySet<string> = new Set(["source-snapshots", AGENT_META, ...["source-snapshots", "learning", "workspace", "home"].flatMap((name) => [`${name}.exec-out`, `${name}.sync.json`])]);

/** Whether `path` of its agent's folder is copied for run `runId`: all but the server's own and what is another run's. */
export const partOf = (runId: string) => (path: string): boolean => {
  const [first = "", run, own] = path.split("/");
  if (first === RUNS) return run === undefined || (run === runId && (own === undefined || own === "work"));
  return !SERVERS_NAMES.has(first);
};

/** `store`, an agent's folder, as run `runId` has it copied: the rest is neither listed nor written, and a file the run
 *  makes there is refused, so its save says that the file is kept nowhere. */
export function runPart(store: ChangingStore, runId: string, updating?: ChangingStore["updating"]): ChangingStore {
  const takes = partOf(runId);
  const stand = new Set([RUNS, `${RUNS}/${runId}`, `${RUNS}/${runId}/work`]);
  const { putStream } = store;
  const only = async (path: string, write: () => Promise<Result<void>>): Promise<Result<void>> => {
    if (takes(path)) return write();
    return fail("refused", `${path} is another run's, or a name this server keeps for itself: nothing is saved there`);
  };
  const pick = <T>(record: Readonly<Record<string, T>>, keep: (path: string) => boolean): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([path]) => keep(path)));
  return {
    ...(updating ? { updating } : {}),
    async *entries(onPage) {
      for await (const entry of store.entries(onPage)) if (takes(entry.path)) yield entry;
    },
    read: (path, size, signal) => store.read(path, size, signal),
    readMeta: async (signal) => {
      const meta = await store.readMeta(signal);
      return meta && { modes: pick(meta.modes, takes), links: pick(meta.links, takes) };
    },
    put: (path, body) => only(path, () => store.put(path, body)),
    ...(putStream === undefined ? {} : { putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => {
      if (takes(path)) return putStream.call(store, path, size, chunks);
      for await (const _ of chunks);
      return only(path, async () => ok(undefined));
    } }),
    mkdir: (path) => only(path, () => store.mkdir(path)),
    // The folders every run's own lies in stand, whatever a run deletes.
    remove: async (path, type) => (stand.has(path) ? ok(undefined) : only(path, () => store.remove(path, type))),
    // Apply the changed paths to a fresh read.
    meta: async (meta, changed) => {
      const ours = (path: string): boolean => takes(path) && (!changed || changed.has(path));
      const others = (path: string): boolean => !ours(path);
      const on = (await store.readMeta()) ?? { modes: {}, links: {} };
      return store.meta({ modes: { ...pick(on.modes, others), ...pick(meta.modes, ours) }, links: { ...pick(on.links, others), ...pick(meta.links, ours) } }, changed);
    },
  };
}

/** Where the list is kept: the server's alone. */
export interface HadList {
  read(): Promise<unknown>;
  write(list: string): Promise<void>;
  remove?(): Promise<void>;
}
type Listed = { readonly v: 1; readonly known: SyncKnown; readonly files: readonly (readonly [string, Held])[]; readonly dirs: readonly string[]; readonly meta: Had["meta"]; readonly beside?: readonly (readonly [string, string])[] };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The list read back, or undefined where any of it is not as it was written, or names a path no save may touch. */
export function readList(value: unknown, takes: (path: string) => boolean): { readonly known: SyncKnown; readonly had: Had } | undefined {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.known) || !Array.isArray(value.known.entries) || !Array.isArray(value.files) || !Array.isArray(value.dirs) || !isRecord(value.meta)) return undefined;
  const { modes, links } = value.meta;
  if (!isRecord(modes) || !isRecord(links) || !(value.known.meta === undefined || typeof value.known.meta === "string")) return undefined;
  const at = (path: unknown): path is string => typeof path === "string" && folderPathProblem(path) === undefined && takes(path);
  const entries = value.known.entries.every((one: unknown) => Array.isArray(one) && at(one[0]) && isRecord(one[1]) && ["file", "dir", "symlink"].includes(one[1].type as string) && isCount(one[1].size) && isCount(one[1].mtimeMs) && isCount(one[1].mode) && (one[1].target === undefined || typeof one[1].target === "string"));
  const files = value.files.every((one: unknown) => Array.isArray(one) && at(one[0]) && isRecord(one[1]) && isCount(one[1].size) && typeof one[1].sum === "string" && (one[1].mark === undefined || typeof one[1].mark === "string"));
  const beside = value.beside === undefined || (Array.isArray(value.beside) && value.beside.every((one: unknown) => Array.isArray(one) && at(one[0]) && at(one[1])));
  if (!entries || !files || !beside || !value.dirs.every(at) || !Object.entries(modes).every(([path, mode]) => at(path) && isCount(mode)) || !Object.entries(links).every(([path, target]) => at(path) && typeof target === "string")) return undefined;
  const list = value as unknown as Listed;
  return { known: list.known, had: { files: new Map(list.files), dirs: new Set(list.dirs), meta: list.meta, beside: new Map(list.beside) } };
}

const said = (what: string, error: { readonly code?: string; readonly message: string }): Error => Object.assign(ownWords(`the agent's folder ${what}: ${error.message}`), error.code ? { code: error.code } : {});

/** `folder` with its list written now and after each of its saves that changed it. One that is not written leaves the last:
 *  it tells less of the run's own changes, so the next claim compares more by the bytes and deletes less. */
async function recorded(folder: FolderSync, { had, list, takes }: Shared): Promise<FolderSync> {
  let stands: string | undefined;
  const record = async (): Promise<void> => {
    const known = folder.known();
    const ours = <T>(record: Readonly<Record<string, T>>): Record<string, T> => Object.fromEntries(Object.entries(record).filter(([path]) => takes(path)));
    // A link or a mode at a name outside the run's part is saved nowhere, so it is no part of what the disk has.
    const now = JSON.stringify({ v: 1, known: { ...known, entries: known.entries.filter(([path]) => takes(path)) }, files: [...had.files], dirs: [...had.dirs], meta: { modes: ours(had.meta.modes), links: ours(had.meta.links) }, ...(had.beside.size > 0 ? { beside: [...had.beside] } : {}) } satisfies Listed);
    if (now !== stands) await list.write(now).then(() => (stands = now), () => undefined);
  };
  const sync = folder.sync.bind(folder);
  folder.sync = async (options) => {
    const synced = await sync(options);
    await record();
    return synced;
  };
  await record();
  return folder;
}

/** What a store of such a folder has beside its files (FolderStore.shared). */
export interface Shared {
  /** What the run last had in common with the disk, by the bytes that landed there. */
  readonly had: Had;
  readonly list: HadList;
  /** The paths of the run's part. */
  readonly takes: (path: string) => boolean;
  readonly isGone: (error: unknown) => boolean;
  /** The run's own folder alone, as a run that shares none has it. */
  readonly own: FolderStore;
  /** The folder's links as each of its runs has them. One whose name another run's file or folder has, or whose folder's
   *  name another's file or link has, stands beside it. A link on the disk that no record names (`nameless`) can't be read
   *  there, so no copy has it, nor a file in its place. */
  linksOf(listed: readonly StoredEntry[], recorded: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<{ readonly links: Record<string, string>; readonly nameless: ReadonlySet<string> }>;
}

/** How many of a listing's empty files are looked at at once: each is one short request. */
const LOOKS = 32;

/** Each part wins at its own paths. The run keeps its own record alone. Readers of the agent record alone
 *  also need every home and workspace entry, so save those parts first and then the combined record. */
export function withOwnMeta(store: FolderStore, own: FolderStore, at: string, mirrored: readonly { at: string; own: FolderStore }[] = []): ChangingStore {
  type Meta = Had["meta"];
  const empty: Meta = { modes: {}, links: {} };
  const parts = [{ at, own }, ...mirrored].map(({ at, own }) => ({ prefix: at + "/", own }));
  const each = (meta: Meta, of: <T>(record: Readonly<Record<string, T>>) => Record<string, T>): Meta => ({ modes: of(meta.modes), links: of(meta.links) });
  const below = (meta: Meta, prefix: string): Meta => each(meta, record => Object.fromEntries(Object.entries(record)
    .filter(([path]) => path.startsWith(prefix)).map(([path, value]) => [path.slice(prefix.length), value])));
  const words = (meta: Meta): string => JSON.stringify([meta.modes, meta.links].map(record => Object.entries(record).sort(([a], [b]) => a < b ? -1 : 1)));
  let parent = empty, combined = empty;
  let records: Meta[] = [];
  return {
    ...store,
    readMeta: async signal => {
      const [all, ...read] = await Promise.all([store.readMeta(signal), ...parts.map(part => part.own.readMeta(signal))]);
      parent = all ?? empty;
      records = read.map(record => record ?? empty);
      const modes = new Map(Object.entries(parent.modes)), links = new Map(Object.entries(parent.links));
      for (const [i, { prefix }] of parts.entries()) {
        for (const [path, mode] of Object.entries(records[i]!.modes)) {
          links.delete(prefix + path);
          modes.set(prefix + path, mode);
        }
        for (const [path, target] of Object.entries(records[i]!.links)) {
          modes.delete(prefix + path);
          links.set(prefix + path, target);
        }
      }
      combined = { modes: Object.fromEntries(modes), links: Object.fromEntries(links) };
      return all || read.some(Boolean) ? combined : undefined;
    },
    meta: async (meta, changed) => {
      for (const [i, { prefix, own }] of parts.entries()) {
        if (changed && ![...changed].some(path => path.startsWith(prefix))) continue;
        const next = below(meta, prefix);
        if (!changed && words(next) === words(below(combined, prefix))) continue;
        if (words(next) === words(records[i] ?? empty)) continue;
        const wrote = await own.meta(next);
        if (!wrote.ok) return wrote;
      }
      const agent = each(meta, record => Object.fromEntries(Object.entries(record).filter(([path]) => !path.startsWith(at + "/"))));
      return words(agent) === words(parent) ? ok(undefined) : store.meta(agent);
    },
  };
}

/** `store`, an agent's folder on the disk, as run `runId`'s computer keeps a copy of it: its part, and of that the run's
 *  own changes. Every other layer goes over this one, so what is known of a file is what landed. */
export function sharedStore(store: ChangingStore, runId: string, { list, own, isLink, leftOut, updating, ...now }: Pick<Shared, "list" | "own"> & DiskNow & {
  updating: NonNullable<ChangingStore["updating"]>;
  /** Whether the file the disk lists at `path` is a link there. */
  isLink(path: string): Promise<boolean>;
  /** Told how many links no record names, where there are any. */
  leftOut(count: number): void;
}): FolderStore & { readonly shared: Shared } {
  const part = runPart(store, runId, updating);
  const had = nothingHad();
  const takes = partOf(runId);
  // A link the disk lists as a file takes no file's bytes.
  const kind = async (path: string): Promise<"file" | "dir" | "link" | undefined> => {
    const there = await now.kind(path);
    return there === "file" && (await isLink(path)) ? "link" : there;
  };
  const mine = besideStore(ownChangesStore(part, had, now), () => had.beside, { ...now, kind });
  const linksOf: Shared["linksOf"] = async (listed, recorded, signal) => {
    // A link is listed as an empty file, and so is a file with nothing in it.
    const empty = listed.filter(({ type, size, path, mark }) => type === "file" && size === 0 && (mark === undefined || had.files.get(path)?.mark !== mark));
    const onDisk = new Set<string>();
    await Promise.all(Array.from({ length: Math.min(LOOKS, empty.length) }, async () => {
      for (let one = empty.pop(); one; one = empty.pop()) {
        signal?.throwIfAborted();
        if (await isLink(one.path)) onDisk.add(one.path);
      }
    }));
    const there = new Map(listed.filter(({ path }) => !onDisk.has(path)).map(({ path, type }) => [path, type]));
    const links = new Map<string, string>();
    // The folders a link or a listed entry stands in.
    const folders = new Set<string>();
    const holds = (path: string): void => { for (let up = posix.dirname(path); up !== "." && !folders.has(up); up = posix.dirname(up)) folders.add(up); };
    for (const [path, type] of there) holds(type === "dir" ? `${path}/in` : path);
    // Nothing stands below a file or a link.
    const closed = (path: string): boolean => links.has(path) || (there.has(path) && there.get(path) !== "dir");
    const reserved = (path: string): boolean => Object.hasOwn(recorded, path) || onDisk.has(path);
    const beside = (path: string, taken: (path: string) => boolean): string => (taken(path) ? besideName(path, (name) => taken(name) || reserved(name), "another run's") : path);
    // By name, so that a link comes before what is on record below it. Each folder on a link's way is looked at where the
    // one above it came to stand, and the link itself last.
    for (const [path, target] of Object.entries(recorded).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (folderPathProblem(path) !== undefined) continue;
      const at = path.split("/").reduce((up, name, i, { length }) =>
        beside(up === "" ? name : `${up}/${name}`, i < length - 1 ? closed : (one) => closed(one) || folders.has(one)), "");
      links.set(at, target);
      holds(at);
    }
    const nameless = new Set([...onDisk].filter((path) => !Object.hasOwn(recorded, path)));
    if (nameless.size > 0) leftOut(nameless.size);
    return { links: Object.fromEntries(links), nameless };
  };
  // Outside the part nothing is asked of the disk either: the part refuses it.
  const { putStream } = mine;
  return {
    ...mine,
    ...(store.removeMeta ? { removeMeta: store.removeMeta.bind(store) } : {}),
    put: (path, body) => (takes(path) ? mine : part).put(path, body),
    ...(putStream === undefined ? {} : { putStream: (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => (takes(path) ? putStream : part.putStream!).call(part, path, size, chunks) }),
    remove: (path, type) => (takes(path) ? mine : part).remove(path, type),
    shared: { had, list, takes, isGone: now.isGone, own, linksOf },
  };
}

/** The folders of `stored`: the listed ones, and each that a link stands in, which the disk may have none of. */
const dirsOf = ({ entries, meta }: StoredFolder): Set<string> => {
  const dirs = new Set(entries.filter((one) => one.type === "dir").map((one) => one.path));
  for (const path of Object.keys(meta.links)) for (let up = posix.dirname(path); up !== "."; up = posix.dirname(up)) dirs.add(up);
  return dirs;
};

/** The folder's part copied into a new computer, `stored` as listed: from here on the run's own changes alone are saved. */
export async function copyIn(store: FolderStore, shared: Shared, client: ComputerClient, stored: StoredFolder, signal?: AbortSignal, told?: (figures: PushFigures) => void): Promise<FolderSync> {
  const { had } = shared;
  Object.assign(had, nothingHad(), { dirs: dirsOf(stored), meta: stored.meta });
  const folder = await holdSynced(store, client, { ...stored, linkObjects: [] }, signal, told);
  marked(had, stored.entries);
  return recorded(folder, shared);
}

/** The listing's own words for each file, kept with what was read of it after. */
const marked = (had: Had, entries: readonly StoredEntry[]): void => {
  for (const { path, mark, size } of entries) {
    const held = had.files.get(path);
    if (held && mark !== undefined && held.size === size) had.files.set(path, { ...held, mark });
  }
};

/**
 * The copy in a computer the run comes back to. What others changed since and the run did not is brought in, what they
 * deleted goes, and a file both changed stays twice: the disk's at its path, the run's beside it. Then the run's own
 * changes are saved. What was saved beside its name (beside.ts) gets the name it has on the disk first. With no list to
 * read, every path both hold is compared by its bytes, and nothing is deleted.
 */
export async function folderBack(store: FolderStore, client: ComputerClient, signal?: AbortSignal, moved?: () => void, removed?: ReadonlySet<string>): Promise<Pulled> {
  const { shared } = store;
  if (!shared) return pullFolder(store, client, signal, moved);
  const { had, list, takes, isGone } = shared;
  const context = signal ? { signal } : {};
  const was = readList(await list.read().catch(() => undefined), takes);
  Object.assign(had, was?.had ?? nothingHad());
  const folder = new FolderSync(client, store);
  const stored = await storedFolder(store, undefined, signal);
  const listed = await folder.listing(context);
  if (!listed.ok) throw said("in the computer could not be listed", listed.error);
  const inside = (path: string): string => `${WORKSPACE}/${path}`;
  const call = async (what: string, asked: Promise<Result<unknown>>): Promise<void> => {
    const answer = await asked;
    if (!answer.ok && answer.error.code !== "not_found") throw said(what, answer.error);
  };
  // The latest first: one set beside a name that another of the run's was kept at leaves that name free. One in a folder
  // that lies beside its name goes with the folder.
  const { beside } = had;
  for (const [path, at] of [...beside].reverse()) {
    if (besideOf(beside, posix.dirname(path)) !== posix.dirname(path)) beside.delete(path);
    else if (listed.value.has(path)) {
      if (listed.value.has(at) && !beside.has(at)) beside.delete(path);
      else await call("could not keep the run's own file beside another's", client.call("files.move", { from: inside(path), to: inside(at) }, context));
    }
  }
  const atNames = <T>(entries: Iterable<readonly [string, T]>): Map<string, T> => {
    const now = new Map<string, T>();
    const [stay, go] = [[] as [string, T][], [] as [string, T][]];
    for (const [path, one] of entries) (besideOf(beside, path) === path ? stay : go).push([besideOf(beside, path), one]);
    for (const [path, one] of [...go, ...stay]) now.set(path, one);
    return now;
  };
  const here = atNames(listed.value);
  had.files = atNames(had.files);
  const before = new Map(had.files);
  const knownHere = atNames(was?.known.entries ?? []);
  beside.clear();
  const known = new Map<string, SharedEntry>();
  const disk = new Map<string, OnDisk>();
  const mode = (meta: Had["meta"], path: string): string => String(Object.hasOwn(meta.modes, path) ? meta.modes[path] : "");
  for (const entry of stored.entries) {
    if (entry.type === "file") disk.set(entry.path, { type: "file", version: `${await asKnown(entry) ? "" : "other"} ${mode(stored.meta, entry.path)}` });
  }
  for (const path of dirsOf(stored)) disk.set(path, { type: "dir", version: mode(stored.meta, path) });
  for (const [path, target] of Object.entries(stored.meta.links)) disk.set(path, { type: "symlink", version: target });
  for (const [path, entry] of knownHere) {
    const version = entry.type === "dir" ? (had.dirs.has(path) ? mode(had.meta, path) : undefined) : entry.type === "symlink" ? had.meta.links[path] : had.files.has(path) ? ` ${mode(had.meta, path)}` : undefined;
    if (version !== undefined) known.set(path, { here: entry, disk: { type: entry.type, version } });
  }
  /** Whether the disk's file is the one this run last had: by the listing's word for it where it has one, else its bytes. */
  async function asKnown(entry: StoredEntry): Promise<boolean> {
    const held = before.get(entry.path);
    if (held === undefined || held.size !== entry.size) return false;
    if (held.mark !== undefined && held.mark === entry.mark) return true;
    return (await sameBytes(store, entry.path, held, isGone, signal)) === true;
  }

  // A file written again just as it was last listed can look as it did: where the disk's is another now, its bytes tell.
  for (const [path, entry] of knownHere) {
    const [one, mine, held] = [known.get(path), here.get(path), before.get(path)];
    if (entry.settled !== false || entry.type !== "file" || !one || !mine || !held || disk.get(path)?.version === one.disk.version) continue;
    if ((await folder.sumOf(path, mine, signal)) !== held.sum) known.set(path, { ...one, here: { ...entry, mtimeMs: -1 } });
  }
  const back = backOf(known, here, disk, removed);
  const bring = new Set(back.bring);
  const names = new Set([...here.keys(), ...disk.keys()]);
  const entryOf = new Map(stored.entries.map((entry) => [entry.path, entry]));
  /** Paths whose copy here is the disk's now, though the list said otherwise. */
  const alike = new Set<string>();
  // First, so that a folder of the run's set beside another's file holds nothing that others deleted.
  for (const path of back.drop) await call("could not lose what others deleted", client.call("files.remove", { path: inside(path) }, context));
  for (const path of back.both) {
    const [mine, theirs] = [here.get(path)!, disk.get(path)!];
    if (mine.type === theirs.type && (mine.type === "symlink" ? mine.target === stored.meta.links[path] : await sameFile(path, mine, entryOf.get(path)!))) {
      alike.add(path);
      continue;
    }
    // The run's own under a name of its own; a folder of the run's where another has a file goes there whole.
    const beside = besideName(path, (at) => names.has(at));
    names.add(beside);
    await call("could not keep the run's own file beside another's", client.call("files.move", { from: inside(path), to: inside(beside) }, context));
    for (const at of disk.keys()) if (at === path || at.startsWith(`${path}/`)) bring.add(at);
  }
  async function sameFile(path: string, mine: FileEntry, theirs: StoredEntry): Promise<boolean> {
    if (mine.type !== "file" || mine.size !== theirs.size) return false;
    const summed = await folder.sumOf(path, mine, signal);
    const held = summed === undefined ? undefined : { size: mine.size, sum: summed };
    if (held === undefined || (await sameBytes(store, path, held, isGone, signal)) !== true) return false;
    had.files.set(path, held);
    return true;
  }
  // Another kind of entry in the place of one brought in goes first.
  for (const path of bring) {
    const mine = here.get(path);
    if (mine && !back.both.includes(path) && mine.type !== disk.get(path)!.type) await call("could not take in what others changed", client.call("files.remove", { path: inside(path), recursive: true }, context));
  }
  const brought: StoredFolder = {
    entries: stored.entries.filter((entry) => bring.has(entry.path)),
    meta: { modes: stored.meta.modes, links: Object.fromEntries(Object.entries(stored.meta.links).filter(([path]) => bring.has(path))) },
    linkObjects: [],
  };
  if (bring.size > 0) {
    const put = await putInto(folder, store, brought, signal);
    if (!put.ok) throw said("could not take in what others changed", put.error);
  }

  // From here on the disk's is what the run had in common with it, but for what the run changed itself.
  const after = await folder.listing(context);
  if (!after.ok) throw said("in the computer could not be listed", after.error);
  const entries = new Map<string, SyncKnown["entries"][number][1]>(knownHere);
  const settle = (path: string, now: Here | undefined): void => void (now && now.type !== "other" ? entries.set(path, { type: now.type, size: now.size, mtimeMs: now.mtimeMs, mode: now.mode, ...(now.target === undefined ? {} : { target: now.target }) }) : entries.delete(path));
  for (const path of [...bring, ...alike]) settle(path, after.value.get(path));
  for (const path of entries.keys()) if (!disk.has(path)) entries.delete(path);
  for (const path of had.files.keys()) if (disk.get(path)?.type !== "file") had.files.delete(path);
  // A folder both have is known to both, whoever made it.
  for (const [path, one] of disk) if (one.type === "dir" && after.value.get(path)?.type === "dir" && !entries.has(path)) settle(path, after.value.get(path));
  had.dirs.clear();
  for (const [path, one] of disk) if (one.type === "dir") had.dirs.add(path);
  marked(had, stored.entries);
  // Where the run changed a mode or a link and the disk did not, the disk's is what stands there: the save writes the run's.
  had.meta = stored.meta;
  folder.resume({ entries: [...entries] });
  await recorded(folder, shared);
  return pulledBy(folder, await folder.sync({ ...context, ...(moved ? { moved } : {}) }), signal);
}

/** `stored`, as it was listed, in a new computer: the run's own folder whole, or its part of its agent's. */
export const holdFolder = (store: FolderStore, client: ComputerClient, stored: StoredFolder, signal?: AbortSignal, told?: (figures: PushFigures) => void): Promise<FolderSync> =>
  store.shared ? copyIn(store, store.shared, client, stored, signal, told) : holdSynced(store, client, stored, signal, told);
