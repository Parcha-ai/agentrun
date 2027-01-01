// Where a computer's copy and the disk have entries of two kinds at one name: a folder on the disk where the computer has a
// file, or a file where it has a folder. The disk takes neither over the other, so both stand: the disk's keeps its name,
// and the computer's is saved beside it, its later changes too.
import { posix } from "node:path";
import { ok, type Result } from "@parcha/agentrun-computer";
import { nameBeside } from "./own-changes.js";
import type { FolderStore } from "./synced-folder.js";

/** What is saved beside its name: its path in the computer, and its path on the disk. */
export type Beside = Map<string, string>;

/** Where the disk has what the computer has at `path`: at that path, but for what lies beside its name or in a folder that does. */
export function besideOf(beside: ReadonlyMap<string, string>, path: string): string {
  for (let up = path; up !== "."; up = posix.dirname(up)) {
    const at = beside.get(up);
    if (at !== undefined) return at + path.slice(up.length);
  }
  return path;
}

/** `store` as a computer's copy is saved to it, what can't stand at its name saved beside it (`beside`). `kind`: what the
 *  disk has at a path; `empty`: whether a folder there holds nothing. */
export function besideStore(store: FolderStore, beside: () => Beside, { kind, empty }: { kind(path: string): Promise<"file" | "dir" | "link" | undefined>; empty(path: string): Promise<boolean> }): FolderStore {
  const { putStream } = store;
  const inside = (path: string, at: string): boolean => path === at || path.startsWith(`${at}/`);
  /** The entry on the disk that keeps a `making` from standing at `path`. */
  const inTheWay = async (path: string, making: "file" | "dir"): Promise<string | undefined> => {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const at = parts.slice(0, i).join("/");
      const there = await kind(at);
      if (there !== "dir") return there && at;
    }
    const there = await kind(path);
    return there === undefined || there === making ? undefined : path;
  };
  /** `own`, a path in the computer, from here on saved beside `at`, under a name free on the disk. */
  const setBeside = async (own: string, at: string): Promise<void> => {
    const taken = new Set(beside().values());
    let name: string;
    for (let n = 1; taken.has((name = nameBeside(at, "this run's", n))) || (await kind(name)) !== undefined; n++);
    for (const under of beside().keys()) if (inside(under, own)) beside().delete(under);
    beside().set(own, name);
  };
  /** What the disk still has though its delete was sent: no folder of it is done with. */
  const left = new Set<string>();
  // One at a time: the files of one folder go beside it together.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const next = last.then(run);
    last = next.catch(() => undefined);
    return next;
  };
  /** Where `path` is saved. A name the disk has another file of this computer at is not free for it. */
  const placeOf = async (path: string): Promise<string> => {
    const at = besideOf(beside(), path);
    if (at !== path || ![...beside().values()].some((one) => inside(path, one))) return at;
    return inTurn(async () => {
      const taken = [...beside().values()].find((one) => inside(path, one));
      if (taken !== undefined && besideOf(beside(), path) === path) await setBeside(taken, taken);
      return besideOf(beside(), path);
    });
  };
  /** Where a `making` that can't stand at `at` goes instead, or undefined where nothing of another kind is in its way. */
  const elsewhere = (path: string, at: string, making: "file" | "dir"): Promise<string | undefined> => inTurn(async () => {
    const now = besideOf(beside(), path);
    if (now !== at) return now;
    const way = await inTheWay(at, making);
    if (way === undefined) return undefined;
    await setBeside(path.split("/").slice(0, way.split("/").length).join("/"), way);
    return besideOf(beside(), path);
  }).catch(() => undefined);
  /** `write`, once more beside the entry in its way where there is one. */
  const placed = async (path: string, making: "file" | "dir", write: (at: string) => Promise<Result<void>>): Promise<Result<void>> => {
    const at = await placeOf(path);
    const wrote = await write(at);
    if (wrote.ok) return wrote;
    const other = await elsewhere(path, at, making);
    return other === undefined ? wrote : write(other);
  };
  return {
    ...store,
    put: (path, body) => placed(path, "file", (at) => store.put(at, body)),
    // Its pieces come once, so what is in its way is looked for first.
    ...(putStream === undefined ? {} : { putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => {
      const at = await placeOf(path);
      return putStream.call(store, (await elsewhere(path, at, "file")) ?? at, size, chunks);
    } }),
    mkdir: (path) => placed(path, "dir", (at) => store.mkdir(at)),
    remove: async (path, type) => {
      const at = besideOf(beside(), path);
      const removed = await store.remove(at, type);
      // A folder that holds what the save knows nothing of stays with it, and holds back nothing else. What was beside its
      // name stays so: another kind of entry made there later never lands on the disk's own.
      if (removed.ok || (type === "dir" && ![...left].some((one) => one.startsWith(`${path}/`)) && (await empty(at).catch(() => true)) === false)) return left.delete(path), ok(undefined);
      left.add(path);
      return removed;
    },
    meta: (meta) => {
      const placedAll = <T>(record: Readonly<Record<string, T>>): Record<string, T> => Object.fromEntries(Object.entries(record).map(([path, value]) => [besideOf(beside(), path), value]));
      return beside().size === 0 ? store.meta(meta) : store.meta({ modes: placedAll(meta.modes), links: placedAll(meta.links) });
    },
  };
}
