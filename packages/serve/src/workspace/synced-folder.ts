// A computer without an Archil mount keeps the run's folder in its workspace.
// The runner stores it on the run's disk through the file API, using FolderStore.
// The computer itself has no Archil client, token or route to the service.
//
// - At the claim (resolve-computer.ts start), the store is listed and held to the caps (storedFolder) before anything is
//   rented, so a folder over one is refused in words naming its size and the cap. Once the computer is up, the folder
//   is pushed in (holdSynced): its files read 4 ahead into one streaming tar (a file past SYNC_WINDOW_BYTES read in
//   ranges as the tar takes them, nothing read ahead past it), each under a grant of the process's syncBudget, its
//   modes and links from sync.json beside it, into /workspace; then the computer's own listing is the manifest (FolderSync.baseline: extraction sets no
//   mtimes, so it is read, never guessed). A new sandbox in place of a lost one is held the same way, and the claim's
//   sync goes on from its manifest (HeldFolder). Each FolderSync reads its own machine's client (LaunchedComputer.own):
//   a sync that finds its machine lost fails, and the next call starts the new one before its own sync.
// - After each call that may change the folder, the delta lands on the disk before the call answers: syncingClient
//   over syncOf(held), under the run's recordedClient.
// - A kept computer attached again by a new runner has no manifest: one full pull (pullFolder), every file the computer
//   holds put and what the disk holds beyond them removed.
// - At release, a final delta (finalWords says a failed one).
// - A run whose folder moves from a synced folder to an Archil mount keeps its files, not their modes or links: the
//   mount never reads sync.json. A claim on the mount empties it first (emptyMeta), so no link a synced claim recorded
//   there hides a file the mount writes at its path.
// - The reverse: an Archil computer's park and release record its folder's modes and links in sync.json (recordMeta),
//   read through the machine's own client, whose computerd sees the mount; a later synced claim pushes them, takes the
//   files the file API lists where sync.json names links as those links (an exec made them), and removes those from
//   the disk (storedFolder, holdSynced).
// - Every write of a claim's goes through fencedStore: once a later claim has taken the run (the run's epoch and runner
//   say so, held or not), it is refused, never sent.
import { logLine } from "../print.js";
import { ByteBudget, type ComputerClient, fail, type FolderMeta, folderPathProblem, FolderSync, ok, type Release, type Result, SYNC_MAX_BYTES, SYNC_MAX_ENTRIES, SYNC_WINDOW_BYTES, type SyncAsked, syncBudget, type SyncSink, type TarEntry, type Unkept, WORKSPACE } from "@parcha/agentrun-computer";
import { WRITE_TRIES_MS } from "./archil-disk.js";
import { outsideCall } from "../paid-calls.js";
import { fetchTallied, PING_AFTER_MS, SyncTally, syncTally } from "./sync-tally.js";
import { within } from "./computer-reconnect.js";
import { asOwnWords, ownWords, saidAlready } from "./provider-error-words.js";
import { openStep } from "../open-steps.js";
import { type StepMarks, stepNow } from "../step-marks.js";
import type { Behind, LandedOptions } from "./attach.js";
import type { Shared } from "./shared-copy.js";
import type { Workspace } from "./workspace.js";

/** A file or a directory of the folder as the store holds it, by its path relative to the folder.
 *  `mark`: the listing's own word for a file's version, where the store gives one: one that differs is another version, and
 *  one that is the same proves nothing (a write in place can leave it as it was). */
export type StoredEntry = { readonly path: string; readonly type: "file" | "dir"; readonly size: number; readonly mark?: string };

/** Where the runner keeps a synced folder: what the delta writes (SyncSink), and what a push and a full pull read. */
export interface FolderStore extends SyncSink {
  removeMeta?(): Promise<void>;
  /** Every file and directory of the folder, each once, by path relative to it (one that is no relative path throws).
   *  `onPage`: told each page of the store's listing read, where it lists in pages (storedFolder's mark). */
  entries(onPage?: () => void): AsyncIterable<StoredEntry>;
  /** File `path`'s bytes, the `size` its listing gave (fewer where it is shorter now), in ranges as they are read: a few
   *  MiB each, so what is held is one range, never the file. `signal` ends it. */
  read(path: string, size: number, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  /** The folder's modes and links as last written, or none where none were. `signal` ends the read. */
  readMeta(signal?: AbortSignal): Promise<FolderMeta | undefined>;
  /** The folder is one that other runs work in too, a part of it copied (shared-copy.ts). A layer over a store hands it on. */
  readonly shared?: Shared;
}

/** What the store holds, listed whole and within the caps, and its modes and links. `linkObjects`: links an exec made
 *  on the disk (an Archil mount's), which its file API lists as files: pushed as the links sync.json names, then removed
 *  from the disk, which keeps a synced folder's links in sync.json alone. */
export type StoredFolder = { readonly entries: readonly StoredEntry[]; readonly meta: FolderMeta; readonly linkObjects: readonly string[] };

/** How many files a push reads ahead of the one the tar is writing (each up to SYNC_WINDOW_BYTES), and how many where the
 *  next is a small one (SMALL_BYTES or less): each is one short request. */
const AHEAD = 4;
const SMALL_AHEAD = 32;
const SMALL_BYTES = 256 * 1024;
/** How many large files of one folder go into its computer at once. The first of them asks nobody, so a folder is always on
 *  its way in; the others take turns with those of every other folder this process opens (EXTRA_AT_ONCE between them), on a
 *  budget of their own: a computer that stops answering holds up no other's folder, and no save (syncBudget). */
const BESIDE = 4;
const EXTRA_AT_ONCE = 8;
const EXTRA_BUDGET_BYTES = EXTRA_AT_ONCE * SYNC_WINDOW_BYTES;
const extraBudget = new ByteBudget(EXTRA_BUDGET_BYTES);
const FILE_MODE = 0o644;
const DIR_MODE = 0o755;

const tooMany = `the run's folder holds more than ${SYNC_MAX_ENTRIES} entries (files, directories and links), the most a synced folder holds`;
/** A failure of the computer's or the disk's (`answer`, a Result's error), `words` serve's lead and its words, its code
 *  kept: the claim sorts it by that code and says it in serve's words (provider-error-words.ts), never these. One the
 *  disk's store said already, in serve's words and on its log line (archil.ts syncStore), keeps that mark, so the claim
 *  passes these words on and logs nothing more. */
const failedWith = (words: string, answer: { readonly code: string }): Error => {
  const thrown = Object.assign(new Error(words), { code: answer.code });
  return saidAlready(answer) ? asOwnWords(thrown) : thrown;
};
const byPath = (a: { readonly path: string }, b: { readonly path: string }): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The store's folder listed and held to the caps (SYNC_MAX_ENTRIES, SYNC_MAX_BYTES), from the listing alone, before a
 * byte is read: over one, it throws in words naming the folder's size and the cap. A file the listing has where
 * sync.json records a link is that link, made by an exec on an Archil mount (the file API lists one as a file, and an
 * Archil computer's release records it: recordMeta). A link sync.json records where the listing has a directory, or at a
 * path no sink takes, is not the folder's. `listing`: told, once the listing is read whole, how many pages of the store's
 * it took and how many entries it listed (its step mark's fields, computer.stored).
 */
export async function storedFolder(store: FolderStore, listing?: (counts: { readonly pages: number; readonly entries: number }) => void, signal?: AbortSignal): Promise<StoredFolder> {
  const listed: StoredEntry[] = [];
  let bytes = 0;
  let pages = 0;
  for await (const entry of store.entries(() => void (pages += 1))) {
    listed.push(entry);
    if (entry.type === "file") bytes += entry.size;
    if (listed.length > SYNC_MAX_ENTRIES) throw ownWords(tooMany);
  }
  listing?.({ pages, entries: listed.length });
  if (bytes > SYNC_MAX_BYTES) throw ownWords(`the run's folder holds ${bytes} bytes, more than ${SYNC_MAX_BYTES}, the most a synced folder holds`);
  const recorded = (await store.readMeta(signal)) ?? { modes: {}, links: {} };
  const dirs = new Set(listed.filter((entry) => entry.type === "dir").map((entry) => entry.path));
  const links = Object.entries(recorded.links).filter(([path]) => !dirs.has(path) && folderPathProblem(path) === undefined);
  const linked = new Set(links.map(([path]) => path));
  const entries = listed.filter((entry) => !linked.has(entry.path));
  if (entries.length + links.length > SYNC_MAX_ENTRIES) throw ownWords(tooMany);
  const linkObjects = listed.filter((entry) => linked.has(entry.path)).map((entry) => entry.path);
  return { entries, meta: { modes: recorded.modes, links: Object.fromEntries(links) }, linkObjects };
}

/** `store` as is, with `note` told the words of each of its failures, first to last: a store's failure is the disk's, said
 *  in serve's words already (archil.ts syncStore), so a claim whose push or pull failed on the disk says those, never the
 *  computer's sentence. A listing's failure is one: a kept computer's pull lists the folder first (pullFolder). */
export function notingStore(store: FolderStore, note: (words: string) => void): FolderStore {
  const seen = async (answer: Promise<Result<void>>): Promise<Result<void>> => {
    const got = await answer;
    if (!got.ok) note(got.error.message);
    return got;
  };
  async function* listed(onPage?: () => void): AsyncGenerator<StoredEntry> {
    try {
      yield* store.entries(onPage);
    } catch (error) {
      note(message(error));
      throw error;
    }
  }
  async function* read(path: string, size: number, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    try {
      yield* store.read(path, size, signal);
    } catch (error) {
      // Ended by its caller: no failure of the disk's.
      if (signal?.aborted) throw error;
      note(message(error));
      throw error;
    }
  }
  const { putStream } = store;
  return {
    put: (path, body) => seen(store.put(path, body)),
    // A failure of the pieces (the computer's read) is thrown, never noted: it is not the disk's.
    ...(putStream === undefined ? {} : { putStream: (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => seen(putStream.call(store, path, size, chunks)) }),
    mkdir: (path) => seen(store.mkdir(path)),
    remove: (path, type) => seen(store.remove(path, type)),
    meta: (meta) => seen(store.meta(meta)),
    entries: listed,
    read,
    readMeta: (signal) => store.readMeta(signal),
    ...(store.shared ? { shared: store.shared } : {}),
  };
}

/** `promise` as is, its failure also handled, so a read ahead that a push never reaches is no unhandled rejection. */
const quiet = <T>(promise: Promise<T>): Promise<T> => {
  promise.catch(() => undefined);
  return promise;
};

/** `size` bytes of `chunks` in one buffer (fewer where they end short), the one chunk as it is where it is all of them. */
async function joined(chunks: AsyncIterable<Uint8Array>, size: number): Promise<Uint8Array> {
  let body: Buffer | undefined;
  let first: Uint8Array | undefined;
  let at = 0;
  for await (const chunk of chunks) {
    if (at === 0 && body === undefined && chunk.length >= size) {
      first = chunk.subarray(0, size);
      at = first.length;
      continue;
    }
    if (body === undefined) {
      body = Buffer.allocUnsafeSlow(size);
      if (first !== undefined) body.set(first, 0);
      first = undefined;
    }
    const n = Math.min(chunk.length, size - at);
    body.set(chunk.subarray(0, n), at);
    at += n;
  }
  return first ?? (body === undefined ? new Uint8Array(0) : body.subarray(0, at));
}

const modeOf = (meta: FolderMeta, path: string, fallback: number): number => (Object.hasOwn(meta.modes, path) ? meta.modes[path]! : fallback);
/** Whether a file is read as the tar takes it, never held whole. */
const large = (entry: StoredEntry): boolean => entry.type === "file" && entry.size > SYNC_WINDOW_BYTES;

/** The files of `queue` as tar entries, each taken off it as its turn comes, so several pushes share one queue; each is
 *  read as the tar takes it. With a `budget`, each under a grant of SYNC_WINDOW_BYTES from it, the wait for one over once
 *  the queue is `empty`. */
async function* largeEntries(store: Pick<FolderStore, "read">, queue: StoredEntry[], empty: AbortController, meta: FolderMeta, budget: ByteBudget | undefined, signal: AbortSignal): AsyncGenerator<TarEntry> {
  while (queue.length > 0) {
    const release = await budget?.acquire(SYNC_WINDOW_BYTES, AbortSignal.any([signal, empty.signal])).catch((error: unknown) => {
      if (signal.aborted) throw error;
    });
    try {
      const entry = queue.shift();
      if (queue.length === 0) empty.abort();
      if (entry === undefined) return;
      yield { name: entry.path, type: "file", mode: modeOf(meta, entry.path, FILE_MODE), size: entry.size, chunks: store.read(entry.path, entry.size, signal) };
    } finally {
      release?.();
    }
  }
}

/** The folder's entries but its large files (largeEntries) as tar entries, by path (a directory before what is in it),
 *  then its links (FolderSync.push gives each file its mtime). A file is read whole, AHEAD (SMALL_AHEAD) ahead of the one written, each
 *  under a grant of its size from `budget`, let go once the tar took it. So what is held is those few, never the folder,
 *  and every push and sync of the process together hold at most the budget. */
async function* tarEntries(store: Pick<FolderStore, "read">, { entries, meta }: StoredFolder, budget: ByteBudget = syncBudget, signal?: AbortSignal): AsyncGenerator<TarEntry> {
  const sorted = entries.filter((entry) => !large(entry)).sort(byPath);
  const files = sorted.filter((entry) => entry.type === "file");
  const readWhole = async (entry: StoredEntry): Promise<{ readonly body: Uint8Array; readonly release: Release }> => {
    const release = await budget.acquire(entry.size, signal);
    try {
      return { body: await joined(store.read(entry.path, entry.size, signal), entry.size), release };
    } catch (error) {
      release();
      throw error;
    }
  };
  const reads: Promise<{ readonly body: Uint8Array; readonly release: Release }>[] = [];
  let next = 0;
  const ahead = () => {
    for (; next < files.length && reads.length < (files[next]!.size > SMALL_BYTES ? AHEAD : SMALL_AHEAD); next++) reads.push(quiet(readWhole(files[next]!)));
  };
  ahead();
  try {
    for (const entry of sorted) {
      if (entry.type === "dir") {
        yield { name: entry.path, type: "dir", mode: modeOf(meta, entry.path, DIR_MODE) };
        continue;
      }
      const { body, release } = await reads.shift()!;
      try {
        ahead();
        yield { name: entry.path, type: "file", mode: modeOf(meta, entry.path, FILE_MODE), body };
      } finally {
        release();
      }
    }
    for (const [path, target] of Object.entries(meta.links)) yield { name: path, type: "symlink", mode: 0o777, link: target };
  } finally {
    // A read ahead the push never reached lets its grant go once it is done.
    for (const read of reads) void read.then(({ release }) => release(), () => undefined);
  }
}

/** The claim's synced folder: the FolderSync of the computer that holds it now, which the claim's sync (syncOf) runs.
 *  Set at the claim's start (holdSynced, or pullFolder for a kept one), and again by each new sandbox the claim starts
 *  in place of a lost one (holdSynced). */
export type HeldFolder = {
  folder?: FolderSync;
  /** A kept computer's folder was pulled whole at the claim's start (pullFolder): what the store holds is what the computer
   *  held. */
  whole?: boolean;
  /** Aborted once the computer is handed to another runner (computer-for-claim.ts park): this runner's syncs send nothing
   *  more, and a write they still have out is cut, so none lands after the next runner has saved the folder whole. */
  cut?: AbortController;
  /** How often its syncs got further (FolderSync.sync's `moved`), counted up: two reads that differ, and one moved. */
  moves?: number;
  /** Told each time `moves` counts one more, while someone waits for the syncs (earlyAnswers' `open`). */
  moved?: () => void;
};

/** What the pushes of the folder moved, and how long it waited: for the disk's bytes and for the computer's answers (the
 *  listing it ends with among them), each added up over calls under way at once, so it may pass the time it took. */
export type PushFigures = { files: number; bytes: number; largest: number; diskMs: number; computerMs: number };

/** `store`'s reads and `client`, with the time each is waited for added to `figures`. */
function timedPush(store: FolderStore, client: ComputerClient, figures: PushFigures): { readonly store: Pick<FolderStore, "read">; readonly client: ComputerClient } {
  return {
    store: {
      async *read(path, size, signal) {
        const chunks = store.read(path, size, signal)[Symbol.asyncIterator]();
        try {
          for (;;) {
            const at = performance.now();
            const step = await chunks.next().finally(() => (figures.diskMs += performance.now() - at));
            if (step.done) return;
            yield step.value;
          }
        } finally {
          await chunks.return?.();
        }
      },
    },
    client: {
      call: (method, params, options) => {
        const at = performance.now();
        return client.call(method, params, options).finally(() => (figures.computerMs += performance.now() - at));
      },
      close: () => client.close(),
    },
  };
}

/** The large files of `stored` put into the computer, BESIDE at once. */
async function largeInto(folder: FolderSync, store: Pick<FolderStore, "read">, stored: StoredFolder, signal?: AbortSignal): Promise<Result<void>> {
  const queue = stored.entries.filter(large).sort(byPath);
  if (queue.length === 0) return ok(undefined);
  // Their directories first, by one push: two that make the same one at once refuse each other. The last push gives
  // each its own mode.
  const dirs = stored.entries.filter((entry) => entry.type === "dir").sort(byPath).map((entry): TarEntry => ({ name: entry.path, type: "dir", mode: DIR_MODE }));
  const empty = new AbortController();
  const lanes = Array.from({ length: Math.min(BESIDE, queue.length) }, (_, lane) => (stop: AbortSignal) => largeEntries(store, queue, empty, stored.meta, lane === 0 ? undefined : extraBudget, stop));
  for (const sources of [[() => (async function* () { yield* dirs; })()], lanes]) {
    const sent = await folder.pushBeside(sources, signal ? { signal } : {});
    if (!sent.ok) return sent;
  }
  return ok(undefined);
}

/** `part` of the store's folder put into a computer that holds a copy of it already, over what is at those paths; what the
 *  sync knows of the folder stays as it was. */
export async function putInto(folder: FolderSync, store: Pick<FolderStore, "read">, part: StoredFolder, signal?: AbortSignal): Promise<Result<void>> {
  const sent = await largeInto(folder, store, part, signal);
  return sent.ok ? folder.pushBeside([(stop) => tarEntries(store, part, syncBudget, stop)], signal ? { signal } : {}) : sent;
}

/**
 * The stored folder pushed into the computer's empty /workspace through `client` (the computer's own, under no sync),
 * its large files BESIDE at once into their directories, made first, then all else as one streaming tar
 * (FolderSync.push), which gives the directories their modes, then the computer's listing read as the manifest: the sync the claim
 * holds from then on (the caller sets HeldFolder.folder to it), at the claim's start and for a new sandbox in place of a
 * lost one, whose files the old manifest does not describe. The links an exec made on the disk (linkObjects), now links
 * in the computer, are then removed from the disk. Throws in words where the push, the listing or a remove fails.
 * `told`: what the push moved and waited for, once it landed (the computer.folder step's fields).
 */
export async function holdSynced(store: FolderStore, client: ComputerClient, stored: StoredFolder, signal?: AbortSignal, told?: (figures: PushFigures) => void): Promise<FolderSync> {
  const sizes = stored.entries.filter((entry) => entry.type === "file").map((entry) => entry.size);
  const figures: PushFigures = { files: sizes.length, bytes: 0, largest: 0, diskMs: 0, computerMs: 0 };
  for (const size of sizes) {
    figures.bytes += size;
    figures.largest = Math.max(figures.largest, size);
  }
  const timed = timedPush(store, client, figures);
  const folder = new FolderSync(fetchTallied(timed.client), store);
  const options = signal ? { signal } : {};
  const sent = await largeInto(folder, timed.store, stored, signal);
  if (!sent.ok) throw failedWith(`the run's folder ${sent.error.message}`, sent.error);
  // An empty folder is an empty tar, as conformance pushes it.
  const held = await folder.push(tarEntries(timed.store, stored, syncBudget, signal), options);
  if (!held.ok) throw failedWith(`the run's folder ${held.error.message}`, held.error);
  told?.({ ...figures, diskMs: Math.round(figures.diskMs), computerMs: Math.round(figures.computerMs) });
  for (const path of stored.linkObjects) {
    const removed = await store.remove(path, "file");
    if (!removed.ok) throw failedWith(`the link ${JSON.stringify(path)} an exec made on the run's disk could not be removed from it: ${removed.error.message}`, removed.error);
  }
  return folder;
}

/**
 * The folder of a kept computer attached again (no manifest), pulled whole through `client`: every file the computer
 * holds put on the store, and what the store holds beyond them removed. `whole` false: some of it did not land, and is
 * sent again at the claim's next sync, as after any sync that failed: the computer still holds it, so it is not let go.
 * `leftOut`, then: all of it did but what no save can take (lostOf).
 * Throws in words where the computer is gone or the claim's signal cut it. `moved`: told each time it got further.
 */
export async function pullFolder(store: FolderStore, client: ComputerClient, signal?: AbortSignal, moved?: () => void): Promise<Pulled> {
  const held: [string, "file" | "dir", number][] = [];
  for await (const entry of store.entries()) {
    held.push([entry.path, entry.type, entry.size]);
    if (held.length > SYNC_MAX_ENTRIES) throw ownWords(tooMany);
  }
  const folder = new FolderSync(fetchTallied(client), store);
  // One that can't be read is not known, so it is written only by a sync that leaves nothing out (adopt).
  folder.adopt(held, await store.readMeta(signal).then((meta) => meta ?? { modes: {}, links: {} }, () => undefined));
  return pulledBy(folder, await folder.sync({ ...(signal ? { signal } : {}), ...(moved ? { moved } : {}) }), signal);
}

/** A computer's folder saved at its attach again, and what its save came to. */
export type Pulled = { readonly folder: FolderSync; readonly whole: boolean; readonly leftOut?: LostCopy };
export function pulledBy(folder: FolderSync, pulled: Awaited<ReturnType<FolderSync["sync"]>>, signal?: AbortSignal): Pulled {
  if (!pulled.ok && (pulled.error.code === "gone" || signal?.aborted)) throw failedWith(`the run's folder in the kept computer could not be made durable: ${pulled.error.message}`, pulled.error);
  const lost = pulled.ok ? undefined : lostOf(pulled.error);
  return { folder, whole: pulled.ok, ...(lost?.leftOut === undefined ? {} : { leftOut: lost }) };
}

/**
 * The store's sync.json emptied where it records anything, at a claim on an Archil mount, which never reads it: else a
 * link a synced claim recorded there would be pushed by a later synced claim over the file the mount wrote at its path
 * (storedFolder). Throws in words where it fails.
 */
export async function emptyMeta(on: FolderStore): Promise<void> {
  const store = on.shared?.own ?? on;
  const meta = await store.readMeta();
  if (meta === undefined || (Object.keys(meta.modes).length === 0 && Object.keys(meta.links).length === 0)) return;
  const emptied = await store.meta({ modes: {}, links: {} });
  if (!emptied.ok) throw failedWith(`the run's folder's sync.json could not be emptied: ${emptied.error.message}`, emptied.error);
}

/**
 * An Archil computer's folder's modes and links, read through `client` (its computerd sees the mount), written to the
 * store's sync.json (FolderSync.recordMeta), which the mount never reads: so a later claim that holds the folder as a
 * synced folder has them (storedFolder). A folder over a cap records nothing and is no failure: no synced folder holds it.
 * A write of sync.json that failed is a failure whatever its code: kind limit there is the disk's account out of quota
 * (archil.ts syncStore), never the folder's cap, which the listing finds before anything is written.
 */
export async function recordMeta(store: FolderStore, client: ComputerClient): Promise<Result<void>> {
  try {
    let wroteFailed = false;
    const writing = notingStore(store.shared?.own ?? store, () => { wroteFailed = true; });
    const recorded = await new FolderSync(client, writing).recordMeta({ signal: AbortSignal.timeout(RECORD_MS) });
    return recorded.ok || recorded.error.code !== "limit" || wroteFailed ? recorded : ok(undefined);
  } catch (error) {
    return fail("refused", message(error));
  }
}

/** The most a recordMeta waits on the computer's listing and the sync.json write, so a computer that stops answering
 *  still goes at release. */
const RECORD_MS = 60_000;

/**
 * recordMeta's record read on the disk itself: one command on the folder (`folder`, the run's Archil workspace, whose
 * exec is the disk's serverless exec, run as root beside the disk) lists it, and its modes and links are written to
 * sync.json as recordMeta writes them. Only once no computer holds the folder (after its release), since the exec takes
 * the folder's hold. Over the network a computer's listing paid a round trip per entry: a repository of 8,027 entries
 * did not list within RECORD_MS, and the release recorded nothing; the same walk on the disk took under 2 s. The caps
 * and the path rule are the listing's: a folder over a cap records nothing and is no failure, and an entry whose name no
 * sink takes has nothing recorded, the rest all the same.
 */
export async function recordMetaOnDisk(store: FolderStore, folder: Pick<Workspace, "exec">, signal?: AbortSignal): Promise<Result<void>> {
  try {
    const bound = AbortSignal.timeout(RECORD_MS);
    // Each entry as two NUL-ended fields, "<type> <octal mode> <size> <path>" and the link's target (empty for none);
    // one past the cap read, never the rest.
    const listed = await folder.exec(["sh", "-c", LIST_SCRIPT, "sh", String(2 * (SYNC_MAX_ENTRIES + 1))], {
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeoutMs: RECORD_MS, maxOutput: LIST_OUTPUT_MAX,
      signal: signal ? AbortSignal.any([signal, bound]) : bound,
    });
    if (listed.code !== 0 || listed.timedOut || listed.truncated) {
      return fail("refused", `the folder's listing on the disk ${listed.timedOut ? "ran out of time" : listed.truncated ? "said more than it may" : `exited ${listed.code ?? listed.signal}`}${listed.stderr.trim() ? `: ${listed.stderr.trim().slice(-300)}` : ""}`);
    }
    const fields = Buffer.from(listed.stdout).toString("utf8").split("\0");
    fields.pop();
    if (fields.length > 2 * SYNC_MAX_ENTRIES) return ok(undefined);
    const modes: [string, number][] = [];
    const links: [string, string][] = [];
    let bytes = 0;
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const head = /^([fdl]) ([0-7]+) (\d+) (.*)$/s.exec(fields[at]!);
      if (head === null) return fail("refused", `the folder's listing on the disk gave ${JSON.stringify(fields[at])}, which is no entry`);
      const [, type, octal, size, path] = head;
      if (folderPathProblem(path!) !== undefined) continue;
      const mode = Number.parseInt(octal!, 8) & 0o777;
      if (type === "l") links.push([path!, fields[at + 1]!]);
      else if (mode !== (type === "d" ? DIR_MODE : FILE_MODE)) modes.push([path!, mode]);
      if (type === "f") bytes += Number(size);
    }
    if (bytes > SYNC_MAX_BYTES) return ok(undefined);
    const byPath = <T>(entries: [string, T][]) => Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
    const wrote = await store.meta({ modes: byPath(modes), links: byPath(links) }).catch((error: unknown) => fail("refused", message(error)));
    return wrote.ok ? wrote : fail(wrote.error.code, `the folder's modes and links: ${wrote.error.message}`);
  } catch (error) {
    return fail("refused", message(error));
  }
}

/** The folder's files, folders and links (sockets, pipes and devices are none of a synced folder's), at most $1 fields. */
const LIST_SCRIPT = `find . -mindepth 1 \\( -type f -o -type d -o -type l \\) -printf '%y %m %s %P\\0%l\\0' | head -z -n "$1"`;
/** The most bytes the listing may say: the cap's entries at paths of a few hundred bytes each. */
const LIST_OUTPUT_MAX = 64 * 1024 * 1024;

/** A failed recordMeta at release, in words. */
export const recordWords = (why: string): string => `the run's folder's modes and links were not recorded in its sync.json (${why}), so a later claim that syncs the folder may not have them`;

/** Why a write of a runner that lost its claim of the run is refused. */
const CLAIM_GONE = "this runner no longer holds the run's claim, so its write to the run's folder was not sent";

/**
 * Whether `claim` may still write the run's folder, by the run's row as `run` reads it from the store (runs.get). A claim
 * moves the run's epoch up by one, and so does an end, park or release, which also clears its runner. So the claim may
 * write while the epoch is still its own (its lease may have run out, but nothing has claimed the run since), or one
 * past it with no runner (its own end, park or release, before its final sync). A later claim, held, ended or run out,
 * puts the epoch further, or one past with a runner, and every write of this claim's is refused from then on.
 */
export const claimHolds = (run: (runId: string) => Promise<{ readonly epoch: number; readonly runner: string | null } | undefined>, claim: { readonly runId: string; readonly epoch: number }) =>
  async (): Promise<boolean> => {
    const row = await run(claim.runId);
    return row !== undefined && (row.epoch === claim.epoch || (row.epoch === claim.epoch + 1 && row.runner === null));
  };

/**
 * `store` fenced by the run's claim (Q1): each write asks `holds` (claimHolds) first, and once a later claim has taken the
 * run it is refused in words and never sent; one whose check fails is not sent either. Reads are not fenced. What is left is
 * a write sent before the other claim landed in the store: it lands, at most one write's flight per write in flight. A
 * runner that hands its computer over cuts those first (HeldFolder.cut).
 * Writes asked while a check is out share the next one, begun after each was asked.
 */
export function fencedStore(store: FolderStore, holds: () => Promise<boolean>): FolderStore {
  let checking: Promise<unknown> | undefined;
  let next: Promise<boolean> | undefined;
  /** `holds` begun after this was asked, one out at a time. */
  const check = (): Promise<boolean> => {
    if (next) return next;
    const began: Promise<boolean> = (checking ?? Promise.resolve()).then(() => {
      if (next === began) next = undefined;
      return holds();
    });
    const over = began.then(() => undefined, () => undefined);
    checking = over;
    return (next = began);
  };
  const fenced = async (write: () => Promise<Result<void>>): Promise<Result<void>> => {
    let held: boolean;
    try {
      held = await check();
    } catch (error) {
      return fail("refused", `the run's claim could not be read, so the write to the run's folder was not sent: ${message(error)}`);
    }
    return held ? write() : fail("refused", CLAIM_GONE);
  };
  const { putStream } = store;
  return {
    entries: (onPage) => store.entries(onPage),
    read: (path, size, signal) => store.read(path, size, signal),
    readMeta: (signal) => store.readMeta(signal),
    // The list is the claim's as the folder is.
    ...(store.shared ? { shared: { ...store.shared, own: fencedStore(store.shared.own, holds), list: { read: store.shared.list.read, write: async (list: string) => (await holds()) ? store.shared!.list.write(list) : undefined } } } : {}),
    put: (path, body) => fenced(() => store.put(path, body)),
    ...(putStream === undefined ? {} : { putStream: (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => fenced(() => putStream.call(store, path, size, chunks)) }),
    mkdir: (path) => fenced(() => store.mkdir(path)),
    remove: (path, type) => fenced(() => store.remove(path, type)),
    meta: (meta) => fenced(() => store.meta(meta)),
  };
}

/** `store`, on which what a person did stays: the first write or remove at each path of `left` is not sent and answers as if
 *  it had landed, the path then off `left`, since a later one is of a later change; nor is one at a path over or under one
 *  of them. */
export function leavingStore(store: FolderStore, left: Set<string>, removed?: ReadonlySet<string>): FolderStore {
  if (store.shared) return removed?.size ? { ...store, shared: { ...store.shared, removed } } : store;
  const stays = (path: string): boolean => left.delete(path) || [...left].some((one) => one.startsWith(`${path}/`) || path.startsWith(`${one}/`));
  const { putStream } = store;
  return {
    entries: (onPage) => store.entries(onPage),
    read: (path, size, signal) => store.read(path, size, signal),
    readMeta: (signal) => store.readMeta(signal),
    put: async (path, body) => (stays(path) ? ok(undefined) : store.put(path, body)),
    ...(putStream === undefined ? {} : { putStream: async (path: string, size: number, chunks: AsyncIterable<Uint8Array>) => {
      if (!stays(path)) return putStream.call(store, path, size, chunks);
      for await (const _ of chunks);
      return ok(undefined);
    } }),
    mkdir: async (path) => (stays(path) ? ok(undefined) : store.mkdir(path)),
    // A folder's own record goes though a person's file is under it: that file is an entry of its own.
    remove: async (path, type) => ((type === "file" ? stays(path) : left.delete(path)) ? ok(undefined) : store.remove(path, type)),
    meta: (meta) => store.meta(meta),
  };
}

/** How a sync is made: `last`, the folder's last before its computer is let go for good (FolderSync.sync). */
export type SyncHow = { readonly last?: true; readonly quiet?: true };
/** The longest a large file being written stays out of the saved copy once a sync left it, where no other sync comes. */
export const MOVING_LEFT_MS = 60_000;
type FolderSyncs = (asked?: SyncAsked, how?: SyncHow & { readonly own?: true }) => Promise<Result<void>>;

/** The sync of the folder `held` holds when it runs, one at a time (syncingClient's after each change, and the final one
 *  at release), as syncingClient takes it. `held` is set before the first. `mark`: the run's step marks, told each sync
 *  (computer.sync) with the call that asked it (`why`: its computerd method; `claim`, the claim's own, asked by none), the
 *  entries the computer listed, the entries it put (files and directories), whether its answer is shared by more than
 *  one call (`coalesced`), `failed` where it failed, and how many files it left not saved (`unsaved`) where that is all, the
 *  bytes it read out of the computer with the time it waited for them, the files and the requests that took, how they
 *  came and, for a sync that takes long, how long one ping took beside it, the tries of its store calls that broke off and the
 *  time its large files' checks took (SyncTally.fields). `runId`: each sync is open under it while it runs (open-steps.ts),
 *  with the bytes it has taken of its budget, for a runner's stall profile. `failed`: told the code of each sync that
 *  failed, its second try included, once. A sync that programs' starts alone asked may leave a large file being written
 *  (FolderSync.sync's `moving`), so a start's answer waits for no copy that is old before it is whole: the program's end, a
 *  later call or the last sync saves it, and where none did within MOVING_LEFT_MS a sync of its own does (`own`: nothing is
 *  sent where, by its turn, another saved it or the folder was let go). The mark says how many it left (`moving`) and their
 *  bytes (`moving_bytes`). `redact`: the run's redactor, through which a sync's answer names the entries no save can keep
 *  (unkeptWords); without it they are only counted. */
export function syncOf(held: HeldFolder, mark?: StepMarks, runId?: string, failed?: (code: string) => void, movingMs: number = MOVING_LEFT_MS, redact?: (text: string) => string): FolderSyncs {
  let before: Promise<unknown> = Promise.resolve();
  // Whether a sync left a file being written and none that may leave none has answered since; `later` makes one meanwhile.
  let owed = false;
  let later: NodeJS.Timeout | undefined;
  const inAWhile = (): void => {
    later ??= setTimeout(() => {
      later = undefined;
      void made({ why: "process.start", calls: 1 }, { own: true }).catch(() => undefined);
    }, movingMs).unref();
  };
  const letGo = (): boolean => held.folder === undefined || held.cut?.signal.aborted === true;
  const made: FolderSyncs = (asked, how) => {
    const run = before
      .then(async () => {
        if (how?.own && (!owed || letGo())) return ok(undefined);
        const at = stepNow();
        const why = asked?.why ?? "claim";
        const coalesced = (asked?.calls ?? 1) > 1 ? 1 : 0;
        let listed = 0;
        const left = { files: 0, bytes: 0 };
        const mayLeave = asked?.starts === true;
        if (!mayLeave) {
          clearTimeout(later);
          later = undefined;
        }
        const tally = new SyncTally(held.cut?.signal);
        const open = runId === undefined ? undefined : openStep(runId, "computer.sync");
        const ping = mark ? setTimeout(() => tally.ping(outsideCall), PING_AFTER_MS).unref() : undefined;
        try {
          const once = () => (left.files = 0, syncTally.run(tally, () => held.folder!.sync({ ...(redact ? { unkept: (unkept) => unkeptWords(unkept, redact) } : {}), ...(how?.last ? { last: true } : {}), ...(how?.quiet ? { quiet: true } : {}), ...(mark ? { listed: (entries) => { listed = entries; tally.listed(); }, fetched: () => void (tally.files += 1) } : {}), ...(open ? { taken: (bytes) => void (open.bytes = bytes) } : {}), ...(mayLeave ? { moving: (files, bytes) => { left.files = files; left.bytes = bytes; } } : {}), moved: () => { held.moves = (held.moves ?? 0) + 1; held.moved?.(); } })));
          // One that failed is made again, once, while its computer is there: what landed is not sent again. After a
          // connection that died under it, its calls wait for the connection first (computer-for-claim.ts lostAware's
          // ownOf), and fail at once where the computer was lost. A folder over a cap, or a file refused until it changes,
          // would fail the same way; one with a folder still changing was made again already.
          const folder = held.folder;
          let synced = await once();
          if (!synced.ok && synced.error.code !== "limit" && !synced.error.unsaved && !synced.error.changing && held.folder === folder) synced = await once();
          if (mayLeave) owed ||= left.files > 0;
          // One that failed whole left it unsaved still; one over a cap, or that only skipped files, saved what it could.
          else if (synced.ok || synced.error.code === "limit" || synced.error.unsaved) owed = false;
          if (owed && !letGo() && !(!synced.ok && synced.error.code === "gone")) inAWhile();
          const leftOut = left.files > 0 ? { moving: left.files, moving_bytes: left.bytes } : undefined;
          mark?.("computer.sync", at, synced.ok ? { why, listed, put: synced.value.put + synced.value.mkdir, coalesced, ...leftOut, ...tally.fields() } : { why, listed, coalesced, failed: 1, ...leftOut, ...(synced.error.unsaved ? { unsaved: synced.error.unsaved.paths.length } : {}), ...tally.fields() });
          return synced;
        } catch (error) {
          if (owed && !letGo()) inAWhile();
          mark?.("computer.sync", at, { why, listed, coalesced, failed: 1, ...tally.fields() });
          throw error;
        } finally {
          clearTimeout(ping);
          tally.end();
          open?.close();
        }
      })
      .then((synced) => (synced.ok ? ok(undefined) : { ok: false as const, error: { code: synced.error.code, message: synced.error.message, ...(synced.error.unsaved ? { unsaved: synced.error.unsaved } : {}), ...(synced.error.changing ? { changing: true as const } : {}), ...(synced.error.unlanded ? { unlanded: synced.error.unlanded } : {}) } }), (error: unknown) => fail("refused", message(error)));
    before = run;
    // A teller that throws is never the save's failure, nor the run's.
    if (failed) void run.then((synced) => void (synced.ok || failed(String(synced.error.code)))).catch(() => undefined);
    return run;
  };
  return made;
}

/** The syncs (`sync`, syncOf's) of a kept computer's folder whose first save (`first`: the folder pulled whole, `held` set)
 *  is made while the turn goes on in the computer: the turn needs nothing of the store. Until it is made, a call that asks
 *  for its sync is answered at once, and its files are saved with the rest right after; what the run says of files that may
 *  be missing holds until then (runner/final-sync.ts). A sync no call asked (the final one, a copy) waits for it. `save`:
 *  made now; a call's sync, or the final one, makes one that failed again. */
export function savedBeside(sync: FolderSyncs, held: HeldFolder, first: () => Promise<void>): { sync: FolderSyncs; save: () => Promise<void> } {
  let saving: Promise<Result<void>> | undefined;
  let asked: SyncAsked | undefined;
  /** The first save, and what calls changed while it was made. */
  const save = (): Promise<Result<void>> =>
    (saving ??= (async (): Promise<Result<void>> => {
      try {
        await first();
      } catch (error) {
        return fail((error as { code?: unknown } | null)?.code === "gone" ? "gone" : "refused", message(error));
      }
      return asked === undefined ? ok(undefined) : sync(asked);
    })().finally(() => void (saving = undefined)));
  return {
    save: async () => void (await save()),
    sync: async (by, how) => {
      if (held.folder !== undefined) return sync(by, how);
      if (by !== undefined) {
        asked = by;
        void save();
        return ok(undefined);
      }
      const saved = await save();
      return held.folder === undefined ? saved : sync(by, how);
    },
  };
}

/** A synced folder's syncs (`sync`, syncOf's) with its final one (`final`, made once, before the release: the run's end
 *  or park, runner/final-sync.ts). Once the final one is made, any sync asked before it answers fails at once instead of
 *  waiting behind it in the queue: its hook returns at its deadline, so a sync asked after that is asked behind one left
 *  there, and would wait as long as it does (a park's keep, a moved project's capture at the run's end: its settle's
 *  writes through the synced client and its own sync). A final one that answered, landed or not, lets those after it
 *  run. `copy`: one made before the run's look-back, the computer still in use: a sync asked while it runs waits for it,
 *  as for any sync, and fails once its hook gave it up (`left`, told by the hook; past FINAL_SYNC_MAX_MS whatever it
 *  says), at once from then until it answers; the final one still waits behind it, to its own deadline. `left` is told
 *  when the final one is given up too: every sync asked before then and not answered fails as well, so nothing of the
 *  run's end waits behind a copy its hook left. `made`: whether the final one was made, so the release after it makes
 *  none. */
export function finalGuarded(sync: FolderSyncs): { sync: (asked?: SyncAsked) => Promise<Result<void>>; copy: () => Promise<Result<void>>; left: () => void; final: (how?: SyncHow) => Promise<Result<void>>; made: () => boolean } {
  let made: Promise<Result<void>> | undefined;
  let answered = false;
  /** The last copy made: whether it answered, and, once it did or its hook gave it up, whether it was given up. */
  let copied: { answered: boolean; readonly late: Promise<boolean>; readonly leave: () => void } | undefined;
  /** Each sync asked and not answered, let go in words. */
  const waiting = new Set<() => void>();
  /** `run`, answered as it answers, or as refused once a last copy was given up. */
  const untilLeft = (run: Promise<Result<void>>): Promise<Result<void>> =>
    new Promise((resolve, reject) => {
      const leave = () => resolve(fail("refused", "the last copy of the run's folder was given up, so a sync asked before it is no longer waited for"));
      waiting.add(leave);
      run.then(resolve, reject).finally(() => waiting.delete(leave));
    });
  return {
    sync: async (asked) => {
      const copy = copied;
      if (copy && !copy.answered && (await copy.late)) return fail("refused", "the last copy of the run's folder has not answered, so a sync after it would wait behind it");
      return made && !answered ? fail("refused", "the run's final sync has not answered, so a sync after it would wait behind it") : untilLeft(sync(asked));
    },
    copy: () => {
      const run = sync();
      let leave = (): void => {};
      const gone = new Promise<LostCopy>((resolve) => void (leave = () => resolve(LATE)));
      const late = Promise.race([gone, lostWithin(() => run, FINAL_SYNC_MAX_MS)]).then((lost) => lost?.late === true && !asked.answered);
      const asked: NonNullable<typeof copied> = { answered: false, late, leave: () => leave() };
      const over = () => void (asked.answered = true);
      run.then(over, over);
      copied = asked;
      return run;
    },
    left: () => {
      copied?.leave();
      for (const leave of waiting) leave();
      waiting.clear();
    },
    final: (how) => (made ??= sync(undefined, how).finally(() => void (answered = true))),
    made: () => made !== undefined,
  };
}

/** A synced folder's syncs (`sync`, asked by the calls of its computer) with the waits behind commands answered early
 *  (attach.ts exec): `behind` is told of each one, and `open` answers once every one of them settled and no sync a call
 *  asked is unanswered; at once where no command was answered early. It is what the run's end and park wait for before
 *  their final sync, as the command's call would have waited had it not answered early: with no limit while the syncs get
 *  further. A command's end is waited for within its own bound (attach.ts END_WAIT_MS). A lost computer, or a connection
 *  that did not come back, fails the syncs, and that ends the wait too. Syncs that stand still for `stillMs`, as long as
 *  the store is waited for in one write, are given up: the final sync then says what it could not save. `client`: the
 *  computer's client as the calls of a synced folder take it, `syncing` made over `under`. Once a command was answered
 *  early, a call that asks for it (attach.ts LandedOptions) is told what the computer itself answered, while its own
 *  answer waits for the sync. */
export function earlyAnswers(sync: (asked?: SyncAsked) => Promise<Result<void>>, held: HeldFolder, stillMs: number = WRITE_TRIES_MS): { sync: (asked?: SyncAsked) => Promise<Result<void>>; behind: Behind; open: () => Promise<void>; client: (under: ComputerClient, syncing: (under: ComputerClient) => ComputerClient) => ComputerClient } {
  let early = false;
  // The calls the computer answered whose own answers still wait, told once a command was answered early.
  const untold = new Map<NonNullable<LandedOptions["landed"]>, () => void>();
  const waited = new Set<Promise<unknown>>();
  const add = <T>(one: Promise<T>): Promise<T> => {
    waited.add(one);
    const over = () => void waited.delete(one);
    one.then(over, over);
    return one;
  };
  const wait = async (): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const still = new Promise<"still">((resolve) => void (timer = setTimeout(() => resolve("still"), stillMs)));
    timer!.unref();
    held.moved = () => void timer!.refresh();
    try {
      while (waited.size > 0) {
        if ((await Promise.race([Promise.allSettled(waited), still])) === "still") return waited.clear();
        // A sync that calls asked for during the one before starts as that one answers.
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      clearTimeout(timer);
      held.moved = undefined;
    }
  };
  let open: Promise<void> | undefined;
  return {
    sync: (asked) => add(sync(asked)),
    behind: (behind) => {
      early = true;
      void add(Promise.resolve().then(behind));
      for (const tell of untold.values()) tell();
      untold.clear();
    },
    client: (under, syncing) => {
      const over = syncing({
        call: async (method, params, options?: LandedOptions) => {
          const landed = options?.landed;
          if (landed === undefined) return under.call(method, params, options);
          const { landed: _landed, ...rest } = options!;
          const answer = await under.call(method, params, rest);
          const landedAt = Date.now();
          // A run's own process is told across its channel: a word that does not get there is nobody's failure.
          const tell = () => void (async () => landed(answer, Date.now() - landedAt))().catch(() => undefined);
          if (early) tell();
          else untold.set(landed, tell);
          return answer;
        },
        close: () => under.close(),
      });
      return {
        call: async (method, params, options?: LandedOptions) => {
          try {
            return await over.call(method, params, options);
          } finally {
            if (options?.landed) untold.delete(options.landed);
          }
        },
        close: () => over.close(),
      };
    },
    open: async () => (early ? (open ??= wait().finally(() => void (open = undefined))) : undefined),
  };
}

/** How long the final sync may stand still before the run's end or park goes on without it (runner/final-sync.ts), and
 *  how long it has whether it moves or not; one still moving then has longer (FINAL_SYNC_MAX_MS). Well inside the
 *  release's bound (loop-contract.ts releaseBoundMs, 35 s by default), so the hooks after it (the computer's time booked,
 *  an MCP job's hold, a browser's release) keep their room. A sync still running then is left; the release lets the
 *  computer go. A park's keep bounds its own sync by it too (computer-for-claim.ts keepRow). */
export const FINAL_SYNC_MS = 15_000;
/** How long a closing runner has to end its claim's commands and see them ended, all of them together, once a claim. */
export const COMMANDS_END_MS = 5_000;
/** The most a last copy waits while it keeps moving, so an end is never held without a limit. What it takes past FINAL_SYNC_MS
 *  comes from one allowance a claim, which its copy before a look-back and its final one share. It is more than a folder
 *  of 1,500 small files took, and a stopped run still ends within a minute of its agent's last work. The release's bound,
 *  and a stop's grace, grow by what is used past FINAL_SYNC_MS and by no more; a runner's close cuts it at its own window
 *  as before. */
export const FINAL_SYNC_MAX_MS = 45_000;
/** How often a last copy waited on is read for having moved. */
export const MOVED_EVERY_MS = 1_000;

/** How long a release waits for the last copy it makes itself: `stillMs` standing still, `maxMs` in all. `held` is told
 *  what it takes past `stillMs` while it still moves, as it takes it (LoopDeps.releaseHeld: a stop's grace grows by it).
 *  `sayMs`: how long the release then waits, its computer gone, for CopyLost to be told (default COPY_SAY_MS).
 *  `last`: whether that copy tries the files not saved once more (FolderSync.sync), asked as the release begins; absent,
 *  it does not. */
export type ReleaseCopyBounds = { readonly openStillMs?: number; readonly stillMs?: number; readonly maxMs?: number; readonly sayMs?: number; readonly held?: (ms: number) => void; readonly last?: () => boolean };
export const COPY_SAY_MS = 5_000;

/** `copy`, the last one, waited for by the release that made it (no hook made one before the run's end or park), on the
 *  hook's own bounds: given up once it stood still for FINAL_SYNC_MS, and at FINAL_SYNC_MAX_MS whatever it does, so a
 *  computer is never held without a limit. `moves` reads another number each time the copy got further (HeldFolder.moves);
 *  `cut`: whether the computer's connection is cut now, for the words alone. A copy given up is left: the computer goes,
 *  so its reads fail, and a file on its way in pieces is never put (archil.ts putStream). `lateMs`: how long one given up
 *  had. */
export async function releaseCopy(copy: Promise<Result<void>>, moves: () => number, cut?: () => boolean, { stillMs = FINAL_SYNC_MS, maxMs = FINAL_SYNC_MAX_MS, held }: ReleaseCopyBounds = {}): Promise<{ readonly synced: Result<void>; readonly lateMs?: number }> {
  const began = performance.now();
  let seen = moves();
  let movedAt = 0;
  let told = 0;
  for (;;) {
    const waited = performance.now() - began;
    const now = moves();
    const past = Math.min(waited, maxMs) - stillMs - told;
    if (past > 0) {
      told += past;
      held?.(past);
    }
    if (now !== seen) [seen, movedAt] = [now, waited];
    const left = Math.min(movedAt + stillMs, maxMs) - waited;
    if (left <= 0) return { synced: fail("timeout", cut?.() ? "the connection to the computer did not come back in time" : "it did not finish in time"), lateMs: Math.round(waited) };
    const synced = await within(copy, [], Math.max(1, Math.ceil(Math.min(MOVED_EVERY_MS, left))));
    if (synced !== undefined) return { synced };
  }
}

/** A save of a run's folder that failed, wherever in the run it was made, as one log line: the run, the computer's provider
 *  and a code, never a path or the provider's words. The run goes on, and its next save sends again what this one did not
 *  land. A last one that failed is an alert of its own too (finalSyncFailedLine), and one that ran out of time is that alone. */
export const folderSaveFailedLine = (failed: { readonly run: string; readonly provider: string; readonly code: string }): string =>
  logLine("folder_save_failed", { run: failed.run, provider: failed.provider, level: "warn", code: failed.code });

/** A last copy of a run's folder that did not land, as one alertable log line: a code, never the provider's words, and how
 *  many entries it left out where all the rest is saved (LostCopy.leftOut), never which; `changing=1`, LostCopy.changing. */
export const finalSyncFailedLine = (lost: { readonly run: string; readonly provider: string; readonly code: string; readonly deadlineMs?: number; readonly leftOut?: number; readonly changing?: true }): string =>
  logLine("final_sync_failed", { run: lost.run, provider: lost.provider, level: "error", code: lost.code, ...(lost.deadlineMs === undefined ? {} : { deadline_ms: lost.deadlineMs }), ...(lost.leftOut === undefined ? {} : { left_out: lost.leftOut }), ...(lost.changing ? { changing: 1 } : {}) });

/** A copy of the run's folder that did not land: the code of why, and `late` where it had not answered in time. A copy
 *  that answered with a `timeout` of its own (one call in it ran out of time) failed: it is not `late`. `left`: a folder over
 *  a cap, all of it that fits saved: how many of its entries are not. `unkept`: the entries no save can keep, by their name
 *  or their mode (ComputerError.unsaved): a program's own names, so only through unkeptWords to anyone, and never on a log
 *  line. `leftOut`: how many entries both come to, only where every other one is saved. `changing`: a folder was still changing
 *  at the last save (ComputerError.changing), for the log line alone. */
export type LostCopy = { readonly code: string; readonly late?: true; readonly left?: number; readonly unkept?: Unkept; readonly leftOut?: number; readonly changing?: true };

/** Why `failed`, a copy's answer, did not land (LostCopy). */
export const lostOf = ({ code, unsaved, changing }: { readonly code: string; readonly changing?: true; readonly unsaved?: { readonly paths?: readonly string[]; readonly leftEntries?: number; readonly unkept?: Unkept } }): LostCopy => {
  const left = code === "limit" ? unsaved?.leftEntries : undefined;
  const unkept = unsaved?.unkept;
  const rest = (left !== undefined || unkept !== undefined) && !unsaved?.paths?.length;
  return { code: String(code), ...(left === undefined ? {} : { left }), ...(unkept === undefined ? {} : { unkept }), ...(rest ? { leftOut: (left ?? 0) + (unkept?.entries ?? 0) } : {}), ...(changing ? { changing } : {}) };
};

/** How many characters of an entry's name unkeptWords shows: a longer one is cut in its middle. */
const NAME_SHOWN = 80;
/** `path` as a person reads it, `end` after it (a folder's "/"). The whole of it passes `redact` first, as the computer has
 *  it. Then it is quoted, a line break and every other character not seen as it stands written as its escape, and cut short
 *  last, never inside an escape. */
export function quotedName(path: string, end: string, redact: (text: string) => string): string {
  const escaped = (char: string) => JSON.stringify(char).slice(1, -1).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (one) => Array.from({ length: one.length }, (_, i) => `\\u${one.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
  const all = Array.from(`${redact(path)}${end}`, escaped);
  /** As many of `chars`, from the first on, as `room` characters hold. */
  const fits = (chars: readonly string[], room: number) => {
    let at = 0;
    for (let used = 0; at < chars.length && (used += chars[at]!.length) <= room; ) at++;
    return at;
  };
  if (fits(all, NAME_SHOWN) === all.length) return `"${all.join("")}"`;
  const back = all.toReversed();
  return `"${all.slice(0, fits(all, NAME_SHOWN / 2)).join("")}…${back.slice(0, fits(back, NAME_SHOWN / 2)).reverse().join("")}"`;
}

/** The entries of a run's folder no save can keep, in the words every reader gets (a command's answer, the run's root):
 *  the first few by name, cut of what the run's `redact` holds, each with why it is not saved and what mends it. */
export function unkeptWords({ named, count }: Unkept, redact: (text: string) => string): string {
  const why = ({ path, reason }: Unkept["named"][number]) => {
    if (reason === "name") return `its name ${folderPathProblem(path)}: rename or remove it`;
    if (reason === "unreadable") return "the computer's user can't read it, so what was saved of it is kept as it is: chmod u+rx it";
    return `the saved copy holds a ${reason} of that name, which is kept until the others are mended`;
  };
  const shown = named.map((one) => `${quotedName(one.path, one.dir ? "/" : "", redact)} (${why(one)})`);
  return `${shown.join(", ")}${count > shown.length ? ` and ${count - shown.length} more` : ""}`;
}

/** Told of a last copy a release made itself that did not land, with its computer's provider and how long it had: a caller
 *  that makes no last copy of its own and still holds the claim says it on the run. */
export type CopyLost = (lost: LostCopy, provider: string, deadlineMs: number) => void | Promise<void>;

/** A copy that had not answered in time. */
export const LATE: LostCopy = { code: "timeout", late: true };

/** `sync`, waited for `ms` at most: undefined when it landed, else why not (one that throws answers `failed`). A sync
 *  still running then is left; its caller goes on without it (a park's keep keeps nothing, and the release lets the
 *  computer go). */
export async function lostWithin(sync: () => Promise<Result<void>>, ms: number): Promise<LostCopy | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<LostCopy>((resolve) => {
    timer = setTimeout(() => resolve(LATE), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([sync().then((synced) => (synced.ok ? undefined : lostOf(synced.error)), () => ({ code: "failed" })), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A failed final sync at release, in archilRelease's words. */
export const finalSyncWords = (why: string): string => `the run's folder was not let go cleanly: the final sync failed (${why}), so writes since the last sync may be lost`;
