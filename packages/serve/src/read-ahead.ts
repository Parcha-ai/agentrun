import type { Store } from "./store/store.js";

/** A read the read-ahead did not make: the build that asked for it is thrown away and made again inside a snapshot, as
 *  before (outsideSnapshot). */
export class ReadAheadMiss extends Error {
  constructor(readonly read: string) {
    super(`a store read the read-ahead did not make: ${read}`);
    this.name = "ReadAheadMiss";
  }
}

/** A store's reads, made once and kept (readAheadOf). `store` reads through to the snapshot and keeps each answer by its
 *  method's path and arguments while recording; once `freeze` is called it reads only what it kept, and a read it did not
 *  keep throws ReadAheadMiss and is named in `misses`. `reads`: how many reads reached the snapshot. */
export type ReadAhead = { readonly store: Store; freeze(): void; readonly misses: readonly string[]; readonly reads: number };

/** What the read-ahead keys an argument by: a function or an object of a class by its identity (the same one asked again
 *  hits, an equal copy misses), every plain value by its JSON. */
function keyOf(path: string, args: readonly unknown[], idOf: (value: object) => number): string {
  const json = JSON.stringify(args, (_key, value: unknown) => {
    if (typeof value === "function") return `#${idOf(value)}`;
    if (typeof value === "bigint") return `${value}n`;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return `#${idOf(value)}`;
    }
    return value === undefined ? null : value;
  });
  return `${path}(${json.slice(1, -1)})`;
}

/** `snapshot` (a store a snapshot hands its callback) read ahead: every method call made through `store` (a namespace's
 *  too: runs, agents, a journal readJournal gives) reads the snapshot once and keeps its answer, the same promise or value,
 *  for every later call with the same arguments. `origin` passes through as the snapshot gives it: what a reader keeps
 *  per store is kept by it. Frozen, it never touches the snapshot's reads again, so it serves a build after the snapshot
 *  committed. */
export function readAheadOf(snapshot: Store): ReadAhead {
  const kept = new Map<string, unknown>();
  const misses: string[] = [];
  const ids = new WeakMap<object, number>();
  let lastId = 0;
  const idOf = (value: object): number => {
    let id = ids.get(value);
    if (id === undefined) ids.set(value, (id = ++lastId));
    return id;
  };
  const wrappers = new Map<string, object>();
  const origin = snapshot.origin;
  let frozen = false;
  let reads = 0;
  const wrap = <T extends object>(target: T, path: string): T => {
    const known = wrappers.get(path);
    if (known) return known as T;
    const proxy = new Proxy(target, {
      get(of, prop) {
        if (path === "" && prop === "origin") return origin;
        const value = Reflect.get(of, prop, of) as unknown;
        if (typeof prop === "symbol") return value;
        const at = path === "" ? prop : `${path}.${prop}`;
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            const key = keyOf(at, args, idOf);
            if (kept.has(key)) return kept.get(key);
            if (frozen) {
              misses.push(key);
              throw new ReadAheadMiss(key);
            }
            reads += 1;
            const out = (value as (...a: unknown[]) => unknown).apply(of, args);
            // A reader handed back (readJournal's) is read ahead the same way, under this call's key.
            const answer = out !== null && typeof out === "object" && typeof (out as { then?: unknown }).then !== "function" ? wrap(out as object, key) : out;
            kept.set(key, answer);
            return answer;
          };
        }
        if (value !== null && typeof value === "object") return wrap(value as object, at);
        return value;
      },
    });
    wrappers.set(path, proxy);
    return proxy;
  };
  const store = wrap(snapshot, "");
  return {
    store,
    freeze: () => {
      frozen = true;
    },
    get misses() {
      return misses;
    },
    get reads() {
      return reads;
    },
  };
}

/** Why a build was made again inside a snapshot (outsideSnapshot): a read the read-ahead did not make (`missed`, its list
 *  is wrong), or a read ahead that failed (`failed`, the store's). */
export type ReadAheadFallback = "missed" | "failed";

/** The builds made again inside a snapshot since this process started, by why (readAheadSaid counts them): the server's
 *  gauge says them each minute, and the test processes fail on any `missed` (test/fixtures/sqlite-guard-register.mjs). */
export const readAheadFallbacks: Record<ReadAheadFallback, number> = { missed: 0, failed: 0 };

/** outsideSnapshot's `missed` for a reader of the store: counts the fallback (readAheadFallbacks) and says it on one
 *  `<event> <what> read=… why=missed|failed` warn line. */
export const readAheadSaid = (event: string, what: string) => (why: string, fallback: ReadAheadFallback): void => {
  readAheadFallbacks[fallback] += 1;
  console.warn(`[serve] ${event} ${what} why=${fallback} read=${why.slice(0, 200)}`);
};

/** What `build` made over `store` as one snapshot of it, with the build itself outside the snapshot: `ahead` makes the
 *  build's reads in the snapshot (through a ReadAhead), the snapshot commits, and `build` runs over the reads it kept, so
 *  no transaction stays open while the build works (a long one would hold the event loop with it open, and Postgres ends
 *  a transaction idle that long). A read `ahead` did not make (ReadAheadMiss, even one the build caught) or a read that
 *  failed throws the build away: it is made again as before, reads and build in one snapshot, and `missed` is told why. */
export async function outsideSnapshot<T>(store: Store, ahead: (store: Store) => Promise<void>, build: (store: Store) => Promise<T>, missed: (why: string, fallback: ReadAheadFallback) => void): Promise<T> {
  let read: ReadAhead;
  try {
    read = await store.snapshot(async (snapshot) => {
      const one = readAheadOf(snapshot);
      await ahead(one.store);
      return one;
    });
  } catch (error) {
    missed(`read: ${(error as Error).message}`, "failed");
    return store.snapshot(build);
  }
  read.freeze();
  let built: T;
  try {
    built = await build(read.store);
  } catch (error) {
    if (read.misses.length === 0 && !(error instanceof ReadAheadMiss)) throw error;
    missed(read.misses[0] ?? (error as Error).message, "missed");
    return store.snapshot(build);
  }
  if (read.misses.length) {
    missed(read.misses[0]!, "missed");
    return store.snapshot(build);
  }
  return built;
}
