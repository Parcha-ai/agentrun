import { logLine } from "./print.js";
import type { Store } from "./store/store.js";

/** A read the read-ahead did not make: the build that asked for it is thrown away and made again inside a snapshot, as
 *  before (outsideSnapshot). */
export class ReadAheadMiss extends Error {
  constructor(readonly read: string) {
    super(`a store read the read-ahead did not make: ${readPathOf(read)}`);
    this.name = "ReadAheadMiss";
  }
}

/** A store's reads, made once and kept (readAheadOf). `store` reads through to the snapshot and keeps each answer by its
 *  method's path and arguments while recording; once `freeze` is called it reads only what it kept, and a read it did not
 *  keep throws ReadAheadMiss and is named in `misses`. `reads`: how many reads reached the snapshot. `release` closes the
 *  readers it opened (a journal readJournal gave), whose own close() it answers without closing them: one reader serves
 *  every read of it, so a reader that closes its journal (decisionsOverStore) never closes it on a later one. */
export type ReadAhead = { readonly store: Store; freeze(): void; release(): Promise<void>; readonly misses: readonly string[]; readonly reads: number };

/** What the read-ahead keys a call by: its method's path and each argument tagged by its type, so no two values a read
 *  can tell apart share a key (undefined and null, the string "5n" and the bigint 5n, NaN and null, a string and an
 *  object's identity). A function or an object of a class is keyed by its identity (the same one asked again hits, an
 *  equal copy misses), a Date by its time, an array or a plain object by its members in order. */
function keyOf(path: string, args: readonly unknown[], idOf: (value: object) => number): string {
  const seen = new Set<object>();
  const tag = (value: unknown): string => {
    switch (typeof value) {
      case "undefined":
        return "u";
      case "boolean":
        return value ? "T" : "F";
      case "number":
        return `n${Object.is(value, -0) ? "-0" : String(value)}`;
      case "bigint":
        return `i${value}`;
      case "string":
        return `s${JSON.stringify(value)}`;
      case "function":
        return `#${idOf(value)}`;
      case "symbol":
        // No read takes one; keyed anew each time, so it never hits another's answer.
        return `#${idOf(Object(value) as object)}`;
    }
    if (value === null) return "N";
    const object = value as object;
    if (object instanceof Date) return `d${object.getTime()}`;
    const proto = Object.getPrototypeOf(object);
    if (!Array.isArray(object) && proto !== Object.prototype && proto !== null) return `#${idOf(object)}`;
    // A value that holds itself is keyed by its identity: never read as another.
    if (seen.has(object)) return `#${idOf(object)}`;
    seen.add(object);
    const out = Array.isArray(object) ? `[${object.map(tag).join(",")}]` : `{${Object.entries(object).map(([name, member]) => `${JSON.stringify(name)}:${tag(member)}`).join(",")}}`;
    seen.delete(object);
    return out;
  };
  return `${path}(${args.map(tag).join(",")})`;
}

// The closed journal supplies only the shape of a reader. Look up its calls with the original
// argument identities, but make a proxy per request so a missing call belongs to its own build.
type FrozenJournal = { reader: object; answers: ReadonlyMap<string, unknown>; idOf: (value: object) => number };

/** `snapshot` (a store a snapshot hands its callback) read ahead: every method call made through `store` (a namespace's
 *  too: runs, agents, a journal readJournal gives) reads the snapshot once and keeps its answer, the same promise or value,
 *  for every later call with the same arguments. `origin` passes through as the snapshot gives it: what a reader keeps
 *  per store is kept by it. Frozen, it never touches the snapshot's reads again, so it serves a build after the snapshot
 *  committed. */
export function readAheadOf(snapshot: Store, journals?: Map<string, FrozenJournal>): ReadAhead {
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
  const readers: { close(context?: unknown): Promise<void> }[] = [];
  const origin = snapshot.origin;
  let frozen = false;
  let reads = 0;
  const wrap = <T extends object>(target: T, path: string, borrowed?: FrozenJournal): T => {
    const known = wrappers.get(path);
    if (known) return known as T;
    const proxy = new Proxy(target, {
      get(of, prop) {
        if (path === "" && prop === "origin") return origin;
        const value = Reflect.get(of, prop, of) as unknown;
        if (typeof prop === "symbol") return value;
        const at = path === "" ? prop : `${path}.${prop}`;
        // A reader's close: answered, its journal left open until release.
        if (path !== "" && prop === "close" && typeof value === "function") return () => Promise.resolve();
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            const key = keyOf(at, args, borrowed?.idOf ?? idOf);
            const answers = borrowed?.answers ?? kept;
            if (answers.has(key)) return answers.get(key);
            if (frozen || borrowed) {
              misses.push(key);
              throw new ReadAheadMiss(key);
            }
            const recorded = at === "readJournal" && journals?.get(key);
            if (recorded) {
              const reader = wrap(recorded.reader, key, recorded);
              kept.set(key, reader);
              return reader;
            }
            reads += 1;
            const out = (value as (...a: unknown[]) => unknown).apply(of, args);
            // A reader handed back (readJournal's) is read ahead the same way, under this call's key.
            const reader = out !== null && typeof out === "object" && typeof (out as { then?: unknown }).then !== "function";
            if (reader && typeof (out as { close?: unknown }).close === "function") readers.push(out as (typeof readers)[number]);
            const answer = reader ? wrap(out as object, key) : out;
            kept.set(key, answer);
            if (at === "readJournal" && reader) journals?.set(key, { reader: out as object, answers: kept, idOf });
            return answer;
          };
        }
        if (value !== null && typeof value === "object") return wrap(value as object, at, borrowed);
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
    release: async () => {
      for (const reader of readers.splice(0)) await reader.close(undefined);
    },
    get misses() {
      return misses;
    },
    get reads() {
      return reads;
    },
  };
}

/** What went wrong with a read-ahead (outsideSnapshot): a read it did not make (`missed`, its list is wrong; the build is
 *  made again inside a snapshot), or a read-ahead that failed (`failed`, the store's; tried again once in a new snapshot,
 *  never built inside one). */
export type ReadAheadFallback = "missed" | "failed";

/** The requests whose read-ahead went wrong since this process started, by what (readAheadSaid counts them, once a
 *  request): GET /v2/health says them (`read_ahead`, which the image's exporter reports and an alert reads), the
 *  server's gauge says each minute's, and the test processes fail on any `missed` (test/fixtures/sqlite-guard-register.mjs). */
export const readAheadFallbacks: Record<ReadAheadFallback, number> = { missed: 0, failed: 0 };

/** For tests alone: `inside` builds every view the old way, its reads and build in one snapshot (the oracle's old path). */
export const readAheadTest: { inside: boolean } = { inside: false };

/** The method path of a read-ahead key, its arguments left out (`runs.get(s"a")` is `runs.get`, a reader's
 *  `readJournal(s"r").entries(n0)` is `readJournal.entries`): what a line may say of a read. */
export const readPathOf = (key: string): string => key.replace(/\((?:[^()"]|"(?:[^"\\]|\\.)*")*\)/g, "");

/** What a line may say of an error: its code or its name, never its message (a store's may hold a value it read). */
export const errorKindOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[\w.-]{1,64}$/.test(code)) return code;
  const name = (error as { name?: unknown } | null)?.name;
  return typeof name === "string" && /^\w{1,64}$/.test(name) ? name : "Error";
};

/** A build outside a snapshot that has no timeline render to count (a run's usage, its cost's parts, its cost's heal): for
 *  tests alone, told each time the build starts its work over the kept reads, by which build. */
export const buildsOutside: { seen?: (build: "usage" | "cost" | "heal") => void } = {};

/** outsideSnapshot's `missed` for `reader` (the run's view, its Timeline's rows, its usage, its cost's parts or its
 *  cost's heal) of run `runId`: counts it
 *  (readAheadFallbacks, which GET /v2/health says) and says it on one logfmt warn line,
 *  `event=read_ahead_missed|read_ahead_failed reader=<reader> run=<id> read=<method path or error kind>`. */
export const readAheadSaid = (reader: "view" | "timeline" | "usage" | "cost" | "heal", runId: string) => (why: string, fallback: ReadAheadFallback): void => {
  readAheadFallbacks[fallback] += 1;
  console.warn(logLine(`read_ahead_${fallback}`, { reader, run: runId, read: why.slice(0, 200) }));
};

type ViewJournal = { runId: string; keep?: number; since: number };
type Recorded = { read: ReadAhead; revision?: string; journals?: Map<string, FrozenJournal>; next?: Promise<void> };
// At capacity, a new run reads independently. No completed journal is cached here.
const MAX_LOADING = 64;
const loading = new WeakMap<Store, Map<string, Promise<Recorded>>>();

/** What `build` made over `store` as one snapshot of it, with the build itself outside the snapshot: `ahead` makes the
 *  build's reads in the snapshot (through a ReadAhead), the snapshot commits, and `build` runs over the reads it kept, so
 *  no transaction stays open while the build works (a long one would hold the event loop with it open, and Postgres ends
 *  a transaction idle that long).
 *  - A read-ahead that failed (a store deadline, a session the database ended) is tried once more in a new snapshot, and
 *    a second failure is thrown: never built inside a snapshot, which would hold one open through the build just when
 *    the database is slow, with its reads made twice. `missed` is told once for the request, with each error's kind.
 *  - A read `ahead` did not make (ReadAheadMiss, even one the build caught) throws the build away: its list is wrong, so
 *    it is made again with its reads and build in one snapshot.
 *  `missed` is told each, by its method path or the error's kind (readPathOf, errorKindOf). */
export async function outsideSnapshot<T>(store: Store, ahead: (store: Store) => Promise<void>, build: (store: Store) => Promise<T>, missed: (why: string, fallback: ReadAheadFallback) => void, view?: ViewJournal): Promise<T> {
  if (readAheadTest.inside) return store.snapshot(build);
  // Wait before opening a snapshot. The follower still reads its own row, clock, commands, launch
  // and live state. Only a matching journal head in that very snapshot permits reuse of the scans.
  const key = view && JSON.stringify([view.runId, view.keep, view.since]);
  let pending = loading.get(store);
  if (key && !pending) loading.set(store, (pending = new Map()));
  const other = key ? pending?.get(key) : undefined;
  const lead = key && pending && !other && pending.size < MAX_LOADING ? { pending, key } : undefined;
  const shared = other && await other.catch(() => undefined);
  let reuse = shared;
  const readAhead = () =>
    store.snapshot(async (snapshot) => {
      const activity = view && (lead || shared) ? await snapshot.runs.timelineActivity(view.runId) : undefined;
      const revision = activity && JSON.stringify(activity);
      const journals = lead ? new Map<string, FrozenJournal>() : revision && revision === reuse?.revision ? new Map(reuse.journals) : undefined;
      reuse = undefined; // A retry always reads its own journal.
      const one = readAheadOf(snapshot, journals);
      try {
        await ahead(one.store);
      } finally {
        await one.release();
      }
      one.freeze();
      return { read: one, revision, journals };
    });
  const work = record(readAhead, missed);
  lead?.pending.set(lead.key, work);
  try {
    const { read, revision } = await work;
    if (!shared || !revision || revision !== shared.revision) return await buildFrom(read, store, build, missed);
    // Fan out in turns after commit. Waking all followers in the same microtask queue would run
    // every view's remaining passes back to back, even when the rows themselves were rendered once.
    const turn = shared.next;
    let release!: () => void;
    shared.next = new Promise<void>((resolve) => { release = resolve; });
    try {
      await turn;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return await buildFrom(read, store, build, missed);
    } finally {
      release();
    }
  } finally {
    lead?.pending.delete(lead.key);
  }
}

async function record(readAhead: () => Promise<Recorded>, missed: (why: string, fallback: ReadAheadFallback) => void): Promise<Recorded> {
  let read: Recorded;
  try {
    read = await readAhead();
  } catch (error) {
    // Told once for the request, whether its second read-ahead holds or fails too: the count is of requests.
    const first = errorKindOf(error);
    try {
      read = await readAhead();
    } catch (again) {
      const second = errorKindOf(again);
      missed(second === first ? first : `${first}+${second}`, "failed");
      throw again;
    }
    missed(first, "failed");
  }
  return read;
}

async function buildFrom<T>(read: ReadAhead, store: Store, build: (store: Store) => Promise<T>, missed: (why: string, fallback: ReadAheadFallback) => void): Promise<T> {
  let built: T;
  try {
    built = await build(read.store);
  } catch (error) {
    if (read.misses.length === 0 && !(error instanceof ReadAheadMiss)) throw error;
    missed(readPathOf(read.misses[0] ?? (error as ReadAheadMiss).read), "missed");
    return store.snapshot(build);
  }
  if (read.misses.length) {
    missed(readPathOf(read.misses[0]!), "missed");
    return store.snapshot(build);
  }
  return built;
}
