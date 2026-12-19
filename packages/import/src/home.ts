// Every session under a home, as totals: what each used, its subagents' requests with it, and what it cost. A session is
// one per source and id, however many files write it (a Codex thread resumed in a new file, a Claude Code session copied
// into a resumed one's); a subagent's is no session of its own but its parent's. A request another source's session also
// holds (an OpenCode claude-agent request, which Claude Code writes too: its `mirrors`) is that session's, when the same
// call reads it, and counts once there.
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { relative, sep } from "node:path";
import { type CalculateCost, type Catalog, builtinCatalog, loadCalculateCost, type Priced, priceRequest, priceRequests, roundUsd } from "./price.js";
import { childrenOf, inOrder, type Readers, readerOf, sessionLocators } from "./read.js";
import { type Env, type Locator, locatorKey, type ReadResult, type SessionRead } from "./reader.js";
import { READERS, SOURCES, type Source } from "./readers/index.js";
import { LINE_READERS } from "./readers/line-readers.js";
import { addRequest, atOf, type Counts, counts, HAS_LONG, HAS_REASONING, HAS_USAGE, STRIDE, trimmed, USAGE_FIELDS } from "./counts.js";
import { DROPS_CURSOR, type InternalReadOptions, REQUIRE_NEWLINE } from "./internal.js";
import { defaultThreads, MIN_OLD_MB, OLD_MB, type PoolRead, ReadPool, readAheadBytes } from "./pool.js";
import { addDisjoint, addNew, addRecord, anyIn, dropOwner, locatorNumber, type Mark, markOf, ownAll, ownerOf, type RecordIndex, recordIndex, undoTo } from "./record-index.js";
import { packed, packInto } from "./record-key.js";
import { mirroredIn, sessionKey } from "./mirror.js";
import type { Mirror, Usage } from "./types.js";
import { addTokens, noTokens, type Tokens } from "./usage.js";

export type SessionTotals = {
  /** The sha256 (hex) of the session's first file's path relative to the home, with "/" between its parts, and
   *  `#<session id>` after it for a file that holds many sessions (its locator names the id). */
  key: string;
  /** That path. */
  file: string;
  source: string;
  /** The source's own id for the session. */
  id: string;
  /** Its requests' tokens, its subagents' with them. */
  tokens: Tokens;
  /** Of `tokens.output`, the part spent reasoning, where the source says (0 where it does not). */
  reasoning: number;
  /** USD: the source's own cost when it wrote one, else its requests' (its subagents' with them) at the catalog's list
   *  prices; null when neither is known. */
  cost: number | null;
  /** The person's turns: the session's user messages (a subagent's prompts are its parent agent's, not counted). */
  turns: number;
  /** Model requests, its subagents' with them, each once. */
  calls: number;
  /** The subagents' sessions counted in it. */
  subagents: number;
};

/** What parseHome keeps between passes, when handed one: each locator's cursor (its reader's own), the records each
 *  source has read with the locator that read each first, and which locators found a record another read first, so a
 *  second pass reads only what was written since. It holds no session text (its reads are turns: false and totals: counts,
 *  ids and paths alone, each request as its model, usage and time), so it can be kept with v8.serialize. Its contents are the
 *  package's; `read` is the last pass's bytes, `version` the shape's. A state of another version (or of none, an earlier
 *  one's) is set aside, and every source read again from its start. */
export type HomeState = { version?: number; read?: number; sources?: Partial<Record<string, SourceState>> };

/** The shape of the HomeState this version keeps: a state of any other is set aside. */
const STATE_VERSION = 1;

/** One source's part of a HomeState. */
type SourceState = {
  cursors: Map<string, unknown>;
  /** Each record read (the reader's "u:"/"m:" keys, packed: packInto), with the locator (locatorKey) that read it first: the one it counts in. */
  owners: RecordIndex;
  /** For each locator, the locators whose records it found already read (its copies' owners). */
  copied: Map<string, Set<string>>;
};

export type ParseOptions = {
  /** The sources to read (default: every registered one). */
  sources?: readonly (Source | (string & {}))[];
  /** The readers to read them with (default: the registry's). */
  readers?: Readers;
  /** Kept across calls: a pass goes on from where the last one stopped (see HomeState). */
  state?: HomeState;
  /** The catalog to price requests with; false prices none (cost is then the source's own or null). Default: pi-ai's. */
  catalog?: Catalog | false;
  /** pi-ai's calculateCost, when the caller imported pi-ai itself (the CLI); else priceRequests loads it. */
  calculateCost?: CalculateCost;
  /** Where the readers look for a source's own directory (CLAUDE_CONFIG_DIR, CODEX_HOME). Default: none, the home's. */
  env?: Env;
  /** Where each locator its reader could not read goes (unopenable, an I/O error midway); the rest are totalled. Without
   *  it, parseHome throws ReadFailures instead: an unreadable file is never taken for an empty one. */
  failures?: ReadFailure[];
  /** Called with each session as it is totalled: its totals, and its requests (its subagents' with them, each once) with
   *  their times and models, text-free as the totals are. `started`: the time (ms) of the first request of the session's
   *  own files (not its subagents'), absent when it has none. For a caller that buckets the same numbers (wrapped.ts). */
  requests?: (totals: SessionTotals, requests: readonly SessionRequest[], started: number | undefined) => void;
  /** Threads that read the sources' files ahead, largest first, without a state and with the registry's readers. Default:
   *  the cores this process may run on less one (two on two), at most 16, and no more than the workers whose heaps (16 MB
   *  young generation plus `workerOldMb` each) fit in the memory still free (the machine's, at most its container's
   *  limit) once `readAhead` is set aside; at least 1 (pool.ts, defaultThreads). Each read is kept only when it is the
   *  one parseHome would make in order; 1 reads every file in order on this thread. At most MOST_THREADS (64). */
  threads?: number;
  /** With threads, a cap on the bytes of finished reads made ahead of the one being taken that may wait (default
   *  readAheadBytes(): 1 GiB, or a sixteenth of the machine's memory when less); at it, the threads read only the file
   *  being taken. Large files (BIG_FILE, 64 MiB, and over) are read first, the rest in the import's order. More holds
   *  more memory and waits less behind a large file. A cap on finished reads waiting, plus at most one read in flight
   *  per thread; not on the process's memory. */
  readAhead?: number;
  /** With threads, each worker's old generation in MB (default OLD_MB, 64; at least MIN_OLD_MB, 8: at 1 or 2 V8 ends the
   *  process as a worker starts, at 3 to 7 the workers run out of memory). A worker that runs out of it gives its file back, which is read on this
   *  thread, and another takes its place; past 2 x threads such losses the rest is read here. */
  workerOldMb?: number;
  /** Optional stall limit for each source's discovery and each file read. Used by bounded aggregate views such as
   *  Wrapped. The limit starts again whenever discovery or a file finishes, so a large source that keeps making progress
   *  reads to its end. A source that makes no progress for this long is left out while the remaining sources continue. */
  sourceTimeoutMs?: number;
  /** Per-source coverage for a bounded read. When present, a source discovery failure is recorded as unavailable instead
   *  of failing the other sources. */
  sourceOutcomes?: Map<string, SourceOutcome>;
};

export type SourceOutcome = { status: "read" | "partial" | "timed_out" | "unavailable" | "not_found"; unreadFiles: number };

/** One model request of a session: when (ms), by which model ("provider/model", the session's when the request names none),
 *  and its tokens where the source counted them. */
export type SessionRequest = { at: number; model?: string; usage?: Usage };

/** A locator its reader could not read: its key (as SessionTotals'), its file, and the reader's error. */
export type ReadFailure = { key: string; file: string; source: string; error: unknown };

/** What parseHome throws when a locator could not be read and the caller took no failures list. Its message names no
 *  path; `failures` holds them. */
export class ReadFailures extends Error {
  constructor(readonly failures: ReadFailure[]) {
    super(`${failures.length} session ${failures.length === 1 ? "file" : "files"} could not be read`);
    this.name = "ReadFailures";
  }
}

/** A session's key: the sha256 of its file's path relative to the home, "/" between its parts, `#<id>` after it when its
 *  locator names one. */
export const keyOf = (home: string, { file, id }: Locator): { key: string; file: string } => {
  const path = relative(home, file).split(sep).join("/");
  return { key: createHash("sha256").update(id === undefined ? path : `${path}#${id}`).digest("hex"), file: path };
};

/** What a total takes of one session a read found, and no more: its session's counts and ids, and each request's model
 *  and tokens, packed. A whole SessionRead holds every request as objects (its calls, uuids, key, effort); a source of
 *  millions of requests held so until its totals are taken outgrows the heap. */
type Meta = Pick<SessionRead["session"], "id" | "child" | "parent" | "users" | "copies" | "costUsd" | "model">;
/** A part as read, its requests as the reader counted them (Counts: each one's model, tokens and time), trimmed to them.
 *  A part is held so until its requests are priced (Counted), and to the totals with a requests sink. */
type AsRead = {
  session: Meta;
  counts: Counts;
  /** Only where a request names another source's session that holds it too (OpenCode's claude-agent turns): each
   *  request's Mirror, and the cost it wrote (NaN for none), so the totals can leave the mirrored ones out (mirror.ts). */
  mirrors?: { of: (Mirror | undefined)[]; cost: Float64Array };
};

/** A part once its requests are priced, as they are read when the prices are in hand: their tokens summed (exact: whole
 *  counts, the source's sums at most 2^53 - 1), and each request's cost, unrounded, to be summed in the totals' order.
 *  Without a requests sink a part is kept so: 8 bytes a request, not the request's model, tokens and time. */
type Counted = {
  session: Meta;
  /** Its requests. */
  n: number;
  /** input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning: its requests' sums. */
  tokens: Float64Array;
  /** Each request's cost (0 for one of no tokens); undefined when there are no prices (no catalog, or no pi-ai). */
  costs: Float64Array | undefined;
  /** Whether a request could not be priced: its tokens unknown, or its model listed nowhere. */
  unpriceable: boolean;
};

type Compact = AsRead | Counted;
export const requestsOf = (read: Compact): number => ("n" in read ? read.n : read.counts.n);

/** A file of copies alone: it holds only records an earlier file holds, and no prompt. A session of such files alone, and
 *  no subagent, is no session (totalsOf). */
const copiesAlone = (session: Meta, requests: number): boolean => session.copies > 0 && session.users === 0 && requests === 0;

/** Whether a session's own file (`session`, a part of a session of its own, no thread naming its parent) leaves its
 *  session to be priced at the totals: it wrote no cost (a session's cost is the source's own only when each of its files
 *  wrote one) and it is no file of copies alone (so the session is one). */
const pricedAtTotals = (session: Meta, requests: number): boolean => !(session.child && session.parent) && session.costUsd === undefined && !copiesAlone(session, requests);

/** The prices requests are taken at, loaded once one is needed, as the totals would: the catalog, and pi-ai's
 *  calculateCost when the catalog is there. `ready` once both are as they will be. */
export type Pricer = { ready: boolean; catalog?: Catalog | undefined; calculate?: CalculateCost | undefined; load: () => Promise<void> };

/** Tokens summed as reads come cannot round: thrown when a count is not a whole number of at most 2^53 - 1 or a source's
 *  sum would pass it, and the source is read again with each request's tokens kept. */
class Inexact extends Error {}

/** The most threads parseHome takes: each is a worker with a heap of its own, and past the cores the largest files set
 *  the time anyway. More is refused before any worker starts. */
export const MOST_THREADS = 64;

/** A read's session as a total takes it, and no more. */
function metaOf({ id, child, parent, users, copies, costUsd, model }: SessionRead["session"]): Meta {
  return { id, child, users, copies, ...(parent !== undefined ? { parent } : {}), ...(costUsd !== undefined ? { costUsd } : {}), ...(model !== undefined ? { model } : {}) };
}

/** A read's requests as their counts: a totals read's own, or those of a reader with no totals read, which gives its
 *  requests whole. */
function countsOf(read: SessionRead): Counts {
  if (read.counts) return read.counts;
  const out = counts();
  for (const { model, usage, at } of read.requests) addRequest(out, model, usage, at);
  return out;
}

/** Request i of `c`'s model: its own, else its session's (`fallback`). */
const modelAt = (c: Counts, i: number, fallback: string | undefined): string | undefined => (c.model[i] === -1 ? fallback : c.models[c.model[i]!]);

/** Request i of `c` as priceRequests and the requests sink take it, its model its own or else its session's. */
function requestAt(c: Counts, i: number, fallback: string | undefined): SessionRequest {
  const model = modelAt(c, i, fallback);
  const request: SessionRequest = { at: atOf(c, i), ...(model !== undefined ? { model } : {}) };
  const has = c.has[i]!;
  if (!(has & HAS_USAGE)) return request;
  const o = i * STRIDE;
  const usage: Usage = { input: c.values[o]!, output: c.values[o + 1]!, cacheRead: c.values[o + 2]!, cacheWrite: c.values[o + 3]! };
  if (has & HAS_LONG) usage.cacheWrite1h = c.values[o + 4]!;
  if (has & HAS_REASONING) usage.reasoning = c.values[o + 5]!;
  return { ...request, usage };
}

/** Each request of a part read whole (readSource's `whole`), as the sink takes it: a part priced as read keeps none. */
export function* requestsIn(read: Compact): Generator<SessionRequest> {
  if ("n" in read) throw new Error("a part priced as read keeps no requests");
  for (let i = 0; i < read.counts.n; i += 1) yield requestAt(read.counts, i, read.session.model);
}

/** `session`'s requests (`c`) priced (Counted), their tokens added to `sums` (the source's so far). */
function counted(session: Meta, c: Counts, pricer: Pricer, sums: Float64Array): Counted {
  const { n } = c;
  const tokens = new Float64Array(USAGE_FIELDS);
  const { catalog, calculate } = pricer;
  const costs = catalog && calculate ? new Float64Array(n) : undefined;
  let unpriceable = false;
  // One request at a time, as priceRequest takes it: no object a request.
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const request: Priced = {};
  for (let i = 0; i < n; i += 1) {
    const has = c.has[i]!;
    const o = i * STRIDE;
    if (has & HAS_USAGE) {
      // cacheWrite1h and reasoning are 0 where the request has none.
      for (let k = 0; k < USAGE_FIELDS; k += 1) {
        const count = c.values[o + k]!;
        if (!Number.isSafeInteger(count) || count < 0) throw new Inexact();
        tokens[k]! += count;
      }
    }
    if (costs && !unpriceable) {
      request.model = modelAt(c, i, session.model);
      if (has & HAS_USAGE) {
        usage.input = c.values[o]!;
        usage.output = c.values[o + 1]!;
        usage.cacheRead = c.values[o + 2]!;
        usage.cacheWrite = c.values[o + 3]!;
        usage.cacheWrite1h = has & HAS_LONG ? c.values[o + 4]! : undefined;
        request.usage = usage;
      } else request.usage = undefined;
      const usd = priceRequest(request, catalog!, calculate!);
      if (usd === undefined) unpriceable = true;
      else costs[i] = usd;
    }
  }
  for (let k = 0; k < USAGE_FIELDS; k += 1) if ((sums[k]! += tokens[k]!) > Number.MAX_SAFE_INTEGER) throw new Inexact();
  return { session, n, tokens, costs, unpriceable };
}

type Part = { locator: Locator; read: Compact };

/** A session's cost with its subagents': Claude Code's written cost holds its subagents' already (its cost-state), so it
 *  stays as it is; every other source writes a subagent's cost on the subagent's own session, so each is added. Unknown
 *  when the session's is, or when one it adds is: never a subagent counted at 0. parseHome's totals and serve's import. */
export function withSubagentCosts(source: string, cost: number | undefined, subagents: readonly (number | undefined)[]): number | undefined {
  if (source === "claude-code" || cost === undefined) return cost;
  return subagents.reduce<number | undefined>((sum, usd) => (sum === undefined || usd === undefined ? undefined : sum + usd), cost);
}

/** A part with its own requests alone (none another session of the call holds) and the cost it wrote of them: its own
 *  when it holds none of another's, else its own requests' when each that used tokens is priced (mirror.ts ownRequests,
 *  over its counts). Counted when `unpriced` is false and the prices are in hand (a part whose requests mirror another's
 *  is kept as read, AsRead, until the call knows which sessions it read). */
function ownPart(read: Compact, mirrored: (request: { mirrors?: Mirror }) => boolean, pricer: Pricer, unpriced: boolean): Compact {
  if ("n" in read || !read.mirrors) return read;
  const { counts: c, mirrors: marks } = read;
  const at = Array.from({ length: c.n }, (_, i) => i).filter((i) => !mirrored({ mirrors: marks.of[i] }));
  let own: AsRead = read;
  if (at.length !== c.n) {
    const priced = at.every((i) => !Number.isNaN(marks.cost[i]!) || !(c.has[i]! & HAS_USAGE));
    const costUsd = priced ? at.reduce((n, i) => n + (Number.isNaN(marks.cost[i]!) ? 0 : marks.cost[i]!), 0) : undefined;
    const { costUsd: _, ...session } = read.session;
    // Its own requests' rows of Counts (STRIDE numbers each: usage and time), copied in place.
    const values = new Float64Array(at.length * STRIDE);
    for (const [k, i] of at.entries()) values.set(c.values.subarray(i * STRIDE, (i + 1) * STRIDE), k * STRIDE);
    own = {
      session: { ...session, ...(costUsd !== undefined ? { costUsd } : {}) },
      counts: {
        n: at.length,
        models: c.models,
        model: Int32Array.from(at, (i) => c.model[i]!),
        values,
        has: Uint8Array.from(at, (i) => c.has[i]!),
      },
    };
  }
  return unpriced || !pricer.ready ? own : counted(own.session, own.counts, pricer, new Float64Array(USAGE_FIELDS));
}

/** Running under Bun (the compiled agentrun-import binary, scripts/build-binary.mjs): the read pool's workers are separate
 *  files a compiled binary does not hold, and Bun 1.3 can crash as it ends workers, so a read there takes no pool and
 *  reads on its own thread, with the same totals. */
const IN_BUN = process.versions.bun !== undefined;

/** Every session of `sources` under `home`, as totals, sorted by key. */
export async function parseHome(home: string, { sources = SOURCES, readers = READERS, state, catalog, calculateCost, env, failures, requests, threads: asked, readAhead = readAheadBytes(), workerOldMb = OLD_MB, sourceTimeoutMs, sourceOutcomes }: ParseOptions = {}): Promise<SessionTotals[]> {
  if (asked !== undefined && (!Number.isSafeInteger(asked) || asked < 1 || asked > MOST_THREADS)) throw new RangeError(`threads: a whole number from 1 to ${MOST_THREADS}, not ${asked}`);
  if (!(readAhead >= 0)) throw new RangeError(`readAhead: a number of bytes, 0 or more, not ${readAhead}`);
  if (!Number.isSafeInteger(workerOldMb) || workerOldMb < MIN_OLD_MB) throw new RangeError(`workerOldMb: a whole number of MB, at least ${MIN_OLD_MB}, not ${workerOldMb}`);
  if (sourceTimeoutMs !== undefined && (!Number.isFinite(sourceTimeoutMs) || sourceTimeoutMs < 0)) throw new RangeError(`sourceTimeoutMs: a number of milliseconds, 0 or more, not ${sourceTimeoutMs}`);
  const threads = asked ?? defaultThreads(undefined, undefined, readAhead, workerOldMb);
  const pool = sourceTimeoutMs === undefined && !state && readers === READERS && threads > 1 && !IN_BUN ? new ReadPool(threads, readAhead, workerOldMb) : undefined;
  try {
  let prices: Promise<Catalog | undefined> | undefined;
  const priceWith = () => (catalog === false ? Promise.resolve(undefined) : catalog ? Promise.resolve(catalog) : (prices ??= builtinCatalog()));
  const out: SessionTotals[] = [];
  const failed: ReadFailure[] = [];
  if (state) {
    if (state.version !== STATE_VERSION) {
      state.version = STATE_VERSION;
      state.sources = {};
    }
    state.read = 0;
  }
  // What readers look up once for this import (a Codex fork's parent anywhere in its sessions), shared by its files.
  const lookups = new Map<string, unknown>();
  // Requests are priced as they are read once the prices are in hand: at once when the caller handed them in (or none),
  // else loaded when a session is read that the totals will price, as they would load them. A requests sink takes each
  // request with its time, so with one every part keeps its requests as read (AsRead) to the totals.
  const pricer: Pricer = {
    ready: catalog === false || (catalog !== undefined && calculateCost !== undefined),
    ...(catalog ? { catalog } : {}),
    ...(catalog && calculateCost ? { calculate: calculateCost } : {}),
    async load() {
      if (this.ready) return;
      this.catalog = await priceWith();
      this.calculate = this.catalog ? (calculateCost ?? (await loadCalculateCost())) : undefined;
      this.ready = true;
    },
  };
  const whole = requests !== undefined;
  // With a pool, every source is listed first and all their files queued at once, in the import's order: a source's last
  // files then share the threads with the next source's, and the largest files of every source are read first (pool.ts).
  const ahead = new Map<string, Listing>();
  const unavailableSources = new Set<string>();
  if (pool) {
    // The pool reads the line sources (LINE_READERS) alone. Another (OpenCode: a session is rows of a database, or JSON
    // files, its size not its file's) is read here, on this thread, as without a pool: the same totals either way.
    for (const source of sources) if (Object.hasOwn(LINE_READERS, source)) {
      try {
        ahead.set(source, await listSource(home, source, readers, env, true));
      } catch (error) {
        if (!sourceOutcomes) throw error;
        sourceOutcomes.set(source, { status: "unavailable", unreadFiles: 0 });
        unavailableSources.add(source);
        resetSource(state, source);
      }
    }
    const items = [...ahead].flatMap(([source, { listed, childList }]) => [...listed.map(({ locator, stats }) => ({ source, locator, size: stats.size })), ...childList.map(({ locator, size }) => ({ source, locator, size }))]);
    const ids = pool.readAll(items);
    let at = 0;
    for (const listing of ahead.values()) {
      listing.ids = ids.slice(at, (at += listing.listed.length + listing.childList.length));
      listing.reads = listing.ids.map((id) => () => pool.take(id));
    }
  }
  // Every session this call read, by source and id, and the sources held to be totalled after the rest.
  const readKeys = new Set<string>();
  const mirroring: { source: string; read: { tops: Part[]; children: (Part & { of: Locator })[] } }[] = [];
  for (const source of sources) {
    if (unavailableSources.has(source)) continue;
    let read;
    try {
      read = await readSource(home, source, readers, env, state, lookups, pricer, whole, ahead.get(source), undefined, sourceTimeoutMs);
    } catch (error) {
      if (error instanceof SourceTimedOut && sourceOutcomes) {
        sourceOutcomes.set(source, { status: "timed_out", unreadFiles: error.files });
        resetSource(state, source);
        continue;
      }
      if (!(error instanceof Inexact) && sourceOutcomes) {
        sourceOutcomes.set(source, { status: "unavailable", unreadFiles: 0 });
        resetSource(state, source);
        continue;
      }
      if (!(error instanceof Inexact)) throw error;
      // Tokens that cannot be summed as read: the source again, each request's tokens kept to the totals.
      resetSource(state, source);
      // The pool's reads of this source left untaken would hold the read-ahead for nothing.
      pool?.drop(ahead.get(source)?.ids ?? []);
      read = await readSource(home, source, readers, env, state, lookups, pricer, true, undefined, undefined, sourceTimeoutMs);
    }
    const { tops, children, unread, files } = read;
    sourceOutcomes?.set(source, {
      status: files === 0 ? "not_found" : unread.length === 0 ? "read" : unread.length >= files ? "unavailable" : "partial",
      unreadFiles: unread.length,
    });
    for (const part of [...tops, ...children]) readKeys.add(sessionKey(source, part.read.session.id));
    // A source whose requests mirror another's (OpenCode's claude-agent ones) is totalled once every source is read: a
    // mirrored request counts in the session it mirrors when this call reads that one too.
    if ([...tops, ...children].some(({ read }) => "mirrors" in read && read.mirrors)) mirroring.push({ source, read });
    else out.push(...(await totalsOf(home, source, tops, children, pricer, priceWith, calculateCost, requests)));
    failed.push(...unread.map(({ locator, error }) => ({ key: keyOf(home, locator).key, file: locator.file, source, error })));
  }
  // A request that mirrors a session this call read is counted in it, not again: each part keeps its own requests alone.
  const mirrored = mirroredIn(readKeys);
  for (const held of mirroring) {
    const { source } = held;
    let { read } = held;
    const own = (all: boolean) => {
      for (const part of [...read.tops, ...read.children]) part.read = ownPart(part.read, mirrored, pricer, all);
    };
    try {
      // Priced as the source's other parts are: Counted when one is (the prices came in while it was read), else AsRead.
      own(whole || ![...read.tops, ...read.children].some((part) => "n" in part.read));
    } catch (error) {
      if (!(error instanceof Inexact)) throw error;
      // As a source read above: again, each request's tokens kept to the totals.
      resetSource(state, source);
      try {
        read = await readSource(home, source, readers, env, state, lookups, pricer, true, undefined, undefined, sourceTimeoutMs);
      } catch (retryError) {
        if (!(retryError instanceof SourceTimedOut) || !sourceOutcomes) throw retryError;
        sourceOutcomes.set(source, { status: "timed_out", unreadFiles: retryError.files });
        continue;
      }
      own(true);
    }
    out.push(...(await totalsOf(home, source, read.tops, read.children, pricer, priceWith, calculateCost, requests)));
  }
  if (failed.length && !failures) throw new ReadFailures(failed);
  failures?.push(...failed);
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  } finally {
    pool?.close();
  }
}

/** What a pass that reads chains (the cache analyzer's) does with each session read, as it is read: it returns what of
 *  it the pass keeps (a whole home's turns would not fit). */
export type Each = (read: SessionRead) => Promise<SessionRead>;

/** A source's locators in the import's order, its subagents' with their sizes, and (with a pool) how to take each one's read. */
type Listing = { listed: { locator: Locator; stats: Stats }[]; childList: { locator: Locator; of: Locator; size: number }[]; reads?: (() => Promise<PoolRead>)[]; ids?: number[] };

class SourceTimedOut extends Error {
  constructor(readonly files: number) {
    super("source read timed out");
    this.name = "SourceTimedOut";
  }
}

async function beforeStall<T>(operation: (progress: () => void) => Promise<T>, stallMs: number | undefined, files: number): Promise<T> {
  if (stallMs === undefined) return operation(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  try {
    return await new Promise<T>((resolve, reject) => {
      const progress = () => {
        if (settled) return;
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(reject, stallMs, new SourceTimedOut(files));
      };
      progress();
      operation(progress).then(resolve, reject);
    });
  } finally {
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function listSource(home: string, source: string, readers: Readers, env: Env | undefined, sized = false, progress?: () => void): Promise<Listing> {
  const listed = await inOrder(await sessionLocators(home, source, { ...(env ? { env } : {}), readers, ...(progress ? { progress } : {}) }), source, readers, progress);
  const children = await childrenOf(home, source, { ...(env ? { env } : {}), readers });
  progress?.();
  const childList = await Promise.all(children.map(async (child) => {
    const found = { ...child, size: sized ? ((await stat(child.locator.file).catch(() => undefined))?.size ?? 0) : 0 };
    progress?.();
    return found;
  }));
  return { listed, childList };
}

type LocatorAttempt = {
  key: string;
  cursor: unknown;
  owner: number;
  mark: Mark;
  found: Set<string>;
  seen: Set<string>;
};

type LocatorMove =
  | { kind: "worker"; attempt: LocatorAttempt; result: PoolRead }
  | { kind: "commit"; attempt: LocatorAttempt; result: Pick<ReadResult, "cursor" | "read" | "resumed"> }
  | { kind: "fail"; attempt: LocatorAttempt };

function resetSource(state: HomeState | undefined, source: string): void {
  if (state) (state.sources ??= {})[source] = undefined;
}

/** One locator at a time writes the packed index. Its mark lets a failed read undo its keys in place. */
export function locatorWriter(state: HomeState | undefined, source: string) {
  const kept: SourceState | undefined = state ? ((state.sources ??= {})[source] ??= { cursors: new Map(), owners: recordIndex(), copied: new Map() }) : undefined;
  const { owners, copied } = kept ?? { owners: recordIndex(), copied: new Map<string, Set<string>>() };
  let active: LocatorAttempt | "reset" | undefined;
  let needsReplay = false;

  const requireActive = (attempt: LocatorAttempt) => {
    if (active !== attempt) throw new Error("locator read is no longer active");
  };
  const begin = (key: string): LocatorAttempt => {
    if (active !== undefined) throw new Error("cannot begin a locator read in this state");
    const owner = locatorNumber(owners, key);
    const found = new Set<string>();
    // Keep the last key packed. A miss can add without looking up the key again if the tables have no new records.
    const at = packed();
    let asked: string | undefined;
    let missedU: RecordIndex["uuids"] | undefined;
    let missedO: RecordIndex["others"] | undefined;
    let missedCount = -1;
    const pack = (record: string) => {
      if (record !== asked) {
        packInto(record, at);
        asked = record;
        missedCount = -1;
      }
    };
    const unchanged = () => missedCount !== -1 && missedU === owners.uuids && missedO === owners.others && missedCount === owners.uuids.count + owners.others.count;
    const seen = {
      has(record: string) {
        requireActive(attempt);
        pack(record);
        const held = ownerOf(owners, at);
        if (held === -1) {
          missedU = owners.uuids;
          missedO = owners.others;
          missedCount = owners.uuids.count + owners.others.count;
          return false;
        }
        missedCount = -1;
        if (held !== owner) found.add(owners.locators[held]!);
        return true;
      },
      add(record: string) {
        requireActive(attempt);
        pack(record);
        if (unchanged()) addNew(owners, at, owner);
        else addRecord(owners, at, owner);
        missedCount = -1;
        return this;
      },
    } as Set<string>;
    const attempt = { key, cursor: kept?.cursors.get(key), owner, mark: markOf(owners), found, seen };
    active = attempt;
    return attempt;
  };

  const moveLocator = (move: LocatorMove): boolean => {
    const { attempt } = move;
    requireActive(attempt);
    const { key, cursor, owner, mark, found } = attempt;
    switch (move.kind) {
      case "worker": {
        const read = move.result;
        // A rejected worker result leaves the attempt open for a serial read.
        if (kept || !read.ok || anyIn(owners, read.mine) || anyIn(owners, read.missed)) return false;
        ownAll(read.mine, owner);
        addDisjoint(owners, read.mine);
        break;
      }
      case "commit":
        if (found.size) for (const from of found) (copied.get(key) ?? copied.set(key, new Set()).get(key)!).add(from);
        if (cursor !== undefined && !move.result.resumed) needsReplay = true;
        if (state) state.read! += move.result.read;
        kept?.cursors.set(key, move.result.cursor);
        break;
      case "fail":
        undoTo(owners, mark);
        if (kept && cursor !== undefined) {
          // A failed resume gives up its old records too. A remaining copy may need a fresh pass to count them.
          kept.cursors.delete(key);
          dropOwner(owners, owner);
          copied.delete(key);
          if ([...copied.values()].some((from) => from.has(key))) needsReplay = true;
        }
        break;
    }
    active = undefined;
    return true;
  };

  return {
    kept, begin, moveLocator,
    get needsReplay() { return needsReplay; },
    reset() {
      if (active !== undefined) throw new Error("cannot reset a source with a locator read open or already reset");
      resetSource(state, source);
      active = "reset";
    },
  };
}

/** `source`'s locators read in the import's order, sessions first, then the subagents beside them, through one `seen`.
 *  A pass handed a state goes on from its cursors, and comes out as a fresh pass would: a record copied into many files
 *  counts in the first of them in the order as it is now. The whole source is read again when a locator it read before is
 *  gone, when its reader could not go on from its cursor (a new inode, truncated, rewritten), or when a locator holding a
 *  copy now comes before the one its record counts in (an append moved an older file after its resumed copy, a new file
 *  sorts before one it shares records with). A change of order among locators that share no record reads nothing again.
 *  With `each` (Each), each file is read with its chain and its turns, never through the pool, and the part keeps what
 *  `each` returns. */
export async function readSource(home: string, source: string, readers: Readers, env: Env | undefined, state: HomeState | undefined, lookups: Map<string, unknown>, pricer: Pricer, whole: boolean, listing?: Listing, each?: Each, sourceStallMs?: number): Promise<{ tops: Part[]; children: (Part & { of: Locator })[]; unread: { locator: Locator; error: unknown }[]; files: number }> {
  const reader = readerOf(source, readers);
  // The pool's listing, when parseHome read this source ahead (pool.ts); each read is taken below in order, or made again.
  const { listed, childList, reads: ahead } = listing ?? (await beforeStall((progress) => listSource(home, source, readers, env, false, progress), sourceStallMs, 0));
  const files = listed.length + childList.length;
  // Each locator's place in this pass's order of reading.
  const place = new Map([...listed.map(({ locator }) => locatorKey(locator)), ...childList.map(({ locator }) => locatorKey(locator))].map((key, at) => [key, at]));
  // Whether a locator holds a copy of a record that now counts after it: the fresh pass would count it in that locator.
  const outOfOrder = (kept: SourceState) => [...kept.copied].some(([key, owners]) => [...owners].some((owner) => place.get(owner)! > place.get(key)!));
  for (let pass = 0; ; pass += 1) {
    const saved = state?.sources?.[source];
    // Rebuild the whole source when a saved locator disappeared or a copy now sorts before its owner.
    if (saved && ([...saved.cursors.keys()].some((key) => !place.has(key)) || outOfOrder(saved))) resetSource(state, source);
    const writer = locatorWriter(state, source);
    const { kept } = writer;
    // A pass from nothing is the last: only its sessions may load the prices (one resumed may be read again).
    const fresh = !kept || kept.cursors.size === 0;
    const unread: { locator: Locator; error: unknown }[] = [];
    const read = async (locator: Locator, pooled?: () => Promise<PoolRead>): Promise<SessionRead[]> => {
      const attempt = writer.begin(locatorKey(locator));
      const { cursor, seen } = attempt;
      if (pooled) {
        const made = await pooled();
        if (writer.moveLocator({ kind: "worker", attempt, result: made }) && made.ok) return made.sessions;
      }
      // Cache reads (`each`) keep the chain and the reader's preview. Home totals wait for newlines.
      const options: InternalReadOptions = each
        ? { seen, chain: true, lookups, keepsCursor: kept !== undefined }
        : { turns: false, totals: true, seen, lookups, [DROPS_CURSOR]: !kept, [REQUIRE_NEWLINE]: true };
      let result: ReadResult | undefined;
      try {
        result = await beforeStall(() => reader.read(locator, cursor, options), sourceStallMs, files);
      } catch (error) {
        if (error instanceof SourceTimedOut) {
          writer.moveLocator({ kind: "fail", attempt });
          throw error;
        }
        unread.push({ locator, error });
      }
      if (!result) {
        writer.moveLocator({ kind: "fail", attempt });
        return [];
      }
      writer.moveLocator({ kind: "commit", attempt, result });
      return each ? Promise.all(result.sessions.map(each)) : result.sessions;
    };
    const tops: Part[] = [];
    const children: (Part & { of: Locator })[] = [];
    const sums = new Float64Array(USAGE_FIELDS);
    // Each locator's sessions packed as soon as they are read. A totals read gives each request's counts alone, and its
    // cursor, kept in a state between passes, holds those too: no request is held as an object, by a pass or a state. A
    // reader with no totals read gives its requests whole: only one locator's are held so at a time. Without a requests
    // sink each part is priced once the prices are in hand. Once a session's own file is read that leaves its session to
    // be priced at the totals (pricedAtTotals), the prices are loaded, and the parts read so far priced.
    const pack = async (read: SessionRead, top: boolean): Promise<Compact> => {
      const session = metaOf(read.session);
      const requests = countsOf(read);
      // A part whose requests mirror another's stays as read: its own are known once every source is read (ownPart).
      if (read.requests.some((request) => request.mirrors !== undefined)) return { session, counts: trimmed(requests), mirrors: { of: read.requests.map((request) => request.mirrors), cost: Float64Array.from(read.requests, (request) => request.costUsd ?? Number.NaN) } };
      if (!whole && !pricer.ready && fresh && top && pricedAtTotals(session, requests.n)) {
        await pricer.load();
        for (const part of [...tops, ...children]) if ("counts" in part.read && !part.read.mirrors) part.read = counted(part.read.session, part.read.counts, pricer, sums);
      }
      return !whole && pricer.ready ? counted(session, requests, pricer, sums) : { session, counts: trimmed(requests) };
    };
    for (const [i, { locator }] of listed.entries()) for (const session of await read(locator, pass === 0 ? ahead?.[i] : undefined)) tops.push({ locator: session.locator, read: await pack(session, true) });
    for (const [i, { locator, of }] of childList.entries()) for (const session of await read(locator, pass === 0 ? ahead?.[listed.length + i] : undefined)) children.push({ locator: session.locator, read: await pack(session, false), of });
    // A locator its reader could not go on in, or a copy this pass found whose record counts after it: read the source
    // again, from nothing.
    if (pass > 0 || !kept || !(writer.needsReplay || outOfOrder(kept))) return { tops, children, unread, files };
    writer.reset();
  }
}

/** A source's sessions: each with its files (`parts`, in the import's order) and its subagents' (`children`); `untied`, a
 *  subagent's whose session is not under the home, a session of its own. A session whose every file holds only records
 *  an earlier file holds (copies) is none: its records count where they were first read. serve's import leaves such a
 *  file out the same way. */
export function groupsOf(tops: Part[], children: (Part & { of: Locator })[]): { parts: Part[]; children: Part[]; untied?: true }[] {
  // Sessions by id, their locators in the import's order; one naming its parent (a Codex subagent's thread) is the
  // parent's, as is each one beside a session's (Claude Code's subagents).
  const sessions = new Map<string, { parts: Part[]; children: Part[]; untied?: true }>();
  const named: { part: Part; parent: string }[] = [];
  for (const part of tops) {
    const { session } = part.read;
    if (session.child && session.parent) {
      named.push({ part, parent: session.parent });
      continue;
    }
    const held = sessions.get(session.id) ?? sessions.set(session.id, { parts: [], children: [] }).get(session.id)!;
    held.parts.push(part);
  }
  const byLocator = new Map(tops.map((part) => [locatorKey(part.locator), part.read.session.id]));
  const untied: Part[] = [];
  for (const child of children) {
    const id = byLocator.get(locatorKey(child.of));
    const held = id !== undefined ? sessions.get(id) : undefined;
    if (held) held.children.push(child);
    else untied.push(child);
  }
  // A thread's parent is a session, or another thread that names its own parent: up the chain to the session.
  const parentOf = new Map(named.map(({ part, parent }) => [part.read.session.id, parent]));
  for (const { part, parent } of named) {
    let at: string | undefined = parent;
    const visited = new Set<string>();
    while (at !== undefined && !sessions.has(at) && !visited.has(at)) {
      visited.add(at);
      at = parentOf.get(at);
    }
    const held = at !== undefined ? sessions.get(at) : undefined;
    if (held) held.children.push(part);
    else untied.push(part);
  }
  // A subagent whose session is not under the home: a line of its own, but its prompts are its parent agent's.
  for (const part of untied) sessions.set(`\0${locatorKey(part.locator)}`, { parts: [part], children: [], untied: true });
  return [...sessions.values()].filter(({ parts, children }) => !(parts.every(({ read }) => copiesAlone(read.session, requestsOf(read))) && children.length === 0));
}

async function totalsOf(home: string, source: string, tops: Part[], children: (Part & { of: Locator })[], pricer: Pricer, priceWith: () => Promise<Catalog | undefined>, calculateCost: CalculateCost | undefined, sink?: ParseOptions["requests"]): Promise<SessionTotals[]> {
  const out: SessionTotals[] = [];
  for (const { parts, children: subagents, untied } of groupsOf(tops, children)) {
    const first = parts[0]!;
    const tokens = noTokens();
    let reasoning = 0;
    let calls = 0;
    // Parts priced as read (Counted) or not (AsRead): a source's are all one or all the other, and all AsRead with a sink.
    const all = [...parts, ...subagents].map(({ read }) => read);
    const priced = all.filter((read): read is Counted => "n" in read);
    if (priced.length && (priced.length !== all.length || sink)) throw new Error("parts priced and not in one session");
    const requests: SessionRequest[] = [];
    if (priced.length) {
      // Whole counts summed below 2^53: the same sums in any order.
      for (const read of priced) {
        calls += read.n;
        tokens.input += read.tokens[0]!;
        tokens.output += read.tokens[1]!;
        tokens.cacheRead += read.tokens[2]!;
        tokens.cacheWrite += read.tokens[3]!;
        tokens.cacheWrite1h += read.tokens[4]!;
        reasoning += read.tokens[5]!;
      }
    } else {
      for (const { session, counts } of all as AsRead[]) for (let i = 0; i < counts.n; i += 1) requests.push(requestAt(counts, i, session.model));
      for (const { usage } of requests) {
        calls += 1;
        if (!usage) continue;
        addTokens(tokens, usage);
        reasoning += usage.reasoning ?? 0;
      }
    }
    // The source's own cost, when each of its files wrote one: Claude Code writes the session's running total, its
    // subagents' with it (a moved session's copy goes on from the original's), so the highest; another source prices each
    // request, so the sum of its files' and its subagents' (OpenCode's subagent is a session of its own).
    const written = parts.map(({ read }) => read.session.costUsd);
    const files = written.some((usd) => usd === undefined) ? undefined : source === "claude-code" ? Math.max(...(written as number[])) : (written as number[]).reduce((n, usd) => n + usd, 0);
    let cost = withSubagentCosts(source, files, subagents.map(({ read }) => read.session.costUsd));
    if (cost === undefined && priced.length) {
      // Each request's cost as priced when read, summed in the order priceRequests sums them.
      if (pricer.catalog && pricer.calculate && !priced.some(({ unpriceable }) => unpriceable)) {
        let total = 0;
        for (const { costs, n } of priced) for (let i = 0; i < n; i += 1) total += costs![i]!;
        cost = roundUsd(total);
      }
    } else if (cost === undefined) {
      const catalog = await priceWith();
      cost = catalog ? await priceRequests(requests, catalog, calculateCost) : undefined;
    }
    const { key, file } = keyOf(home, first.locator);
    const totals: SessionTotals = {
      key,
      file,
      source,
      id: first.read.session.id,
      tokens,
      reasoning,
      cost: cost ?? null,
      // A subagent's session counted on its own line (its parent not under the home, or named nowhere: Codex's
      // source.subagent alone, a Claude Code sidechain file): its prompts are its parent agent's, as serve takes it.
      turns: untied || parts.every(({ read }) => read.session.child) ? 0 : parts.reduce((n, { read }) => n + read.session.users, 0),
      calls,
      subagents: subagents.length,
    };
    out.push(totals);
    if (sink) {
      // The session's first time: the least finite one of its own files' requests (each part as read, as every part is
      // with a sink), read where they are held.
      let started: number | undefined;
      for (const { read } of parts) {
        const { counts } = read as AsRead;
        for (let i = 0; i < counts.n; i += 1) {
          const at = atOf(counts, i);
          if (Number.isFinite(at) && (started === undefined || at < started)) started = at;
        }
      }
      sink(totals, requests, started);
    }
  }
  return out;
}
