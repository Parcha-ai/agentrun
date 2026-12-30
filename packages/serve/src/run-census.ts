// A run's census: where in each of its files the secrets its caller handed it sat when its end erased them (its launch's
// sealed part: its MCP credentials, its own model key and tool keys, store/seal.ts), never the secrets, nor a hash of one
// (each file's bytes are named by a MAC under a key derived from the server's seal key, so a file that is a value alone
// has no hash of the value in the census, and each file by a MAC of its path, so a file named by a value leaves no trace
// of it: pathMac).
// The runner makes it just before its final patch, while the launch still holds them, over the run's files as the cut
// read serves them (GET /v2/runs/{id}/files/{path}?cut=run: the same Workspace, the same text rule, the same cap), and
// the end's commit writes it in the erased secrets' place (store/sqlite/run-patch.ts refuseLeftovers). A cut read after
// the end cuts a file by its entry when the file's bytes are still the ones counted (their MAC), and withholds it
// otherwise: a file with no entry (written after the end, past the census's caps, or one the census couldn't read), one
// changed since, or a run whose end erased its secrets with no census made under them ("unscanned": store.ts
// CENSUS_UNSCANNED). A later turn handed secrets anew keeps an
// earlier end's count of each file it left as it was, and a file it wrote waits for what the turns before were handed
// (censusAfter).
//
// An end with no census (none within its wait, or one that failed) writes a recoverable marker when it can (CensusMarker,
// markerOver): the marker "unscanned" with a keyed MAC of each value it erased (`held`, never a value) and the last
// census made before it (`prior`). A count later (the runner's one retry, the operator's `agentrun-serve recensus`; never
// the next end of a continued run) given values whose MACs hold every one of `held` counts the files anew over `prior`
// (countBase), and is written in the marker's place only while the launch still holds that exact marker and no sealed
// secrets (Runs.recensus), so a stale count never replaces a newer census or marker.
import { createHash, createHmac, type Hmac, randomBytes } from "node:crypto";
import { launchValuesIn, launchValuesOf } from "./handed-values.js";
import type { Span } from "./redact/match.js";
import { type CensusCut, censusCutInWorker } from "./census-cut-pool.js";
import type { FileCut } from "./census-cut-worker.js";
import { cutsAsText, listFiles, RUN_FILE_CUT_MAX } from "./run-files.js";
import { typeOf } from "./file-types.js";
import { type Compared, KEYS_ENDED_MAX, keysEnded, keySum, mayCompare, sha256Of } from "./run-keys-ended.js";
import { COVER_FIELD, launchFields, SAID_FIELD } from "./runner/store-secrets.js";
import { openRunLaunch } from "./store/seal.js";
import { searchFile, searchHeld } from "./run-file-checked.js";
import { FINAL_STATES, type RunLaunchCensusRow, type RunPatch, type Store, StoreLaunchMissing } from "./store/store.js";
import type { Workspace } from "./workspace/index.js";
import type { LeftCount } from "./run-count-left.js";
import { runFolderMounted } from "./workspace/folder-mounted.js";
import { RECORDINGS } from "./workspace/paths.js";
import { serverRunWorkspace, type ServerRunWorkspaceOptions } from "./workspace/server-run-workspace.js";

/** The most files one census counts. A run with more has the rest uncounted (`partial`), and each of those is withheld
 *  after its end. */
export const CENSUS_FILES_MAX = 2000;
/** The most bytes one census reads, its files' together (each at most RUN_FILE_CUT_MAX, the most a cut read answers):
 *  64 MiB. Past it the rest are uncounted, as past CENSUS_FILES_MAX. */
export const CENSUS_BYTES_MAX = 64 * 1024 * 1024;

/** The most bytes the first count after an end reads of a mounted run's other files (censusOf's `others`), the smallest
 *  first: 64 MiB. The larger ones have a count of their own after it. */
export const CENSUS_OTHERS_BYTES_MAX = 64 * 1024 * 1024;
/** How long that first count reads for: 20 s. */
export const CENSUS_OTHERS_MS = 20_000;

/** The most byte ranges one file's entry keeps: 256. A file with more is cut whole ("whole"), so a file that repeats a
 *  value (a log that echoes a header on each line) can't grow the census past what a read parses at once. */
export const CENSUS_RANGES_MAX = 256;
/** The most one census's JSON text holds, in UTF-16 code units: 512 KiB. A file whose entry would take it past is left
 *  uncounted (`partial`), so withheld after the end. Only a read that asks for the census takes it (Runs.launchWithCensus). */
export const CENSUS_JSON_MAX = 512 * 1024;

/** One file as the census counted it: its bytes' MAC (fileMac, hex), and what the cut does to it for the handed secrets:
 *  the byte ranges [start, end) of its UTF-8 bytes cut in place, in order, or "whole" (the text is cut whole). An earlier
 *  version read a file only up to a value it holds: such an entry has HOLDS_MAC for its MAC, which no bytes have. */
export const HOLDS_MAC = "holds";
export type CensusFile = { readonly mac: string; readonly cut: readonly (readonly [number, number])[] | "whole" };
/** A census: every file counted, by the MAC of its path under the run's folder (pathMac), never the path; `partial` when files went uncounted (past a cap, a
 *  folder deeper than the list goes, a read that failed). `later`: until when (ms) a count that follows the end may still
 *  add to it (CensusWatch.more). */
export type Census = { readonly v: 1; readonly files: Readonly<Record<string, CensusFile>>; readonly partial?: true; readonly later?: number; readonly held?: Readonly<Record<string, HeldSum>>; readonly waits?: readonly Waits[]; readonly soon?: number };

/** What an ended turn was handed, in its run's census (Census.held, by an id of its own), so a later turn's end can tell
 *  whether its own values cover it: the field it was handed in (launchFields), and its keyed sum (run-keys-ended.ts
 *  keySum), or none for a value too short to have one. `locked`: it is compared with no other value any more. `run`: the
 *  entry is an earlier run's, whose files this one was started with, or one's before it: its sum is in that run's own
 *  census, under the same id, and is looked up there each time; the number of comparisons with it is bounded
 *  (run-keys-ended.ts); its `locked` is this run's own, and goes along to the runs after it.
 *  Or, in SAID_FIELD, what that run's person typed, counted by a turn that was sealed with it. */
export type HeldSum = { readonly field: string; readonly sum?: string; readonly locked?: 1; readonly run?: string };

/** Files a later turn wrote or changed, counted for that turn's own values, and the ids of the earlier turns' values
 *  (Census.held) they were not counted for: read as counted once each of those ended (run-keys-ended.ts), or a later end
 *  counted them for those too, and withheld until then. A census that has any is `partial`. */
export type Waits = { readonly for: readonly string[]; readonly files: Readonly<Record<string, CensusFile>> };

/** The turn an end counts for: what it was handed, by field, and the sums of the run's keys that ended. */
export type CensusTurn = HeldBy & { /** Nothing the turns before were handed is valid (RunLaunchSecrets.earlierGone): what they were handed that can't
   *  be named is waited for no more. */ readonly earlierGone?: true; readonly earlier?: ReadonlyMap<string, HeldBy & EarlierSums & { readonly compared: Compared }> };
/** What a turn was handed, summed for one run, and that run's keys that ended (run-keys-ended.ts): for the run itself, and
 *  in CensusTurn.earlier for each earlier run its census points at that is there. `cover`: the sums of what it was given to
 *  be counted for alone (RunLaunchSecrets.cover), which the server's own caller names: compared with any field's value. */
type HeldBy = { readonly held: readonly HeldSum[]; readonly ended: ReadonlySet<string>; readonly cover?: ReadonlySet<string> };
/** An earlier run's own sums by their entries' ids, and its keys that ended. */
type EarlierSums = { readonly sums: Readonly<Record<string, string>>; readonly ended: ReadonlySet<string> };

/** The shortest value that has a sum. */
const SUM_MIN = 20;
/** The same for a connected app's account id. */
const ACCOUNT_SUM_MIN = 10;
/** How long after an end a file that waits for keys alone reads as being checked. */
const SOON_MS = 900_000;

/** Whether `one` is a key its issuer can end. */
const canEnd = ({ field, sum, run }: HeldSum): boolean => (sum !== undefined || run !== undefined) && field !== SAID_FIELD && field !== "onepassword_token" && !/\.(composio_user_id|connected_account_id)$/.test(field);
/** Whether entry `id` ended: by its sum, or by its name (pointer) for an earlier run's. */
const hasEnded = (id: string, one: HeldSum, ended: ReadonlySet<string>): boolean => canEnd(one) && ended.has(one.run === undefined ? one.sum! : pointer(one.run, id));
const pointer = (run: string, id: string): string => `${run}/${id}`;

/** What run `runId`'s launch, sealed as `sealed`, was handed (CensusTurn.held), summed for run `by`; undefined when it does
 *  not open. */
export function heldSums(sealKey: Buffer, runId: string, sealed: Uint8Array | null, by = runId): HeldSum[] | undefined {
  const launch = openRunLaunch(sealKey, runId, sealed);
  if (!launch || launch.lost) return undefined;
  const one = ({ field, value, run }: ReturnType<typeof launchFields>[number]): HeldSum => {
    if (run !== undefined) return { field, run };
    const least = /^mcp_auth\..*\.connected_account_id$/.test(field) ? ACCOUNT_SUM_MIN : SUM_MIN;
    return { field, ...(value !== undefined && value.length >= least ? { sum: keySum(sealKey, by, sha256Of(value)) } : {}) };
  };
  return [...new Map(launchFields(launch).filter(({ field }) => field !== COVER_FIELD).map(one).map((held) => [JSON.stringify(held), held])).values()];
}

/** The sums for run `by` of what run `runId`'s launch, sealed as `sealed`, is counted for and was not handed. */
function coverSums(sealKey: Buffer, runId: string, sealed: Uint8Array | null, by = runId): ReadonlySet<string> {
  const launch = openRunLaunch(sealKey, runId, sealed);
  return new Set(!launch || launch.lost ? [] : launchFields(launch).flatMap(({ field, value }) => (field === COVER_FIELD && value !== undefined ? [keySum(sealKey, by, sha256Of(value))] : [])));
}

/** The fields in which run `runId` was handed the values whose sums are `sums`: by the turns that ended, and by the one it
 *  works. */
export async function heldFields(store: Pick<Store, "runs">, sealKey: Buffer, runId: string, sums: ReadonlySet<string>): Promise<string[]> {
  const { census, sealed } = await store.runs.launchWithCensus(runId);
  const held = [...Object.values((census === null ? undefined : parsedCensus(census))?.held ?? {}), ...(sealed ? heldSums(sealKey, runId, sealed) ?? [] : [])];
  return [...new Set(held.filter(({ sum }) => sum !== undefined && sums.has(sum)).map(({ field }) => field))].sort();
}

/** The earlier runs census `held` points at. */
const pointedAt = (held: Census["held"]): string[] => [...new Set(Object.values(held ?? {}).flatMap(({ field, run }) => (run === undefined || field === SAID_FIELD ? [] : [run])))];

/** The runs whose person's words census text `census` still waits for (SAID_FIELD). */
export const saidRuns = (census: string | null): string[] => [...new Set(Object.values((census === null ? undefined : parsedCensus(census))?.held ?? {}).flatMap(({ field, run }) => (run !== undefined && field === SAID_FIELD ? [run] : [])))];

/** Earlier run `run`'s own sums by their ids, and what its row says; undefined when it was deleted, or says none. */
async function sumsOf(store: { readonly runs: Pick<Store["runs"], "get" | "launchWithCensus">; readonly settings: Pick<Store["settings"], "get"> }, run: string): Promise<EarlierSums | undefined> {
  const ended = await keysEnded(store.settings, run);
  const census = await store.runs.launchWithCensus(run).then((row) => row.census, (error: unknown) => {
    if (error instanceof StoreLaunchMissing) return null;
    throw error;
  });
  const held = census === null ? undefined : parsedCensus(census)?.held;
  // Asked last: one deleted meanwhile is not there.
  const row = await store.runs.get(run);
  if (!held || !row || row.purgedAt !== null) return undefined;
  return { ended, sums: Object.fromEntries(Object.entries(held).flatMap(([id, one]) => (one.sum !== undefined ? [[id, one.sum]] : []))) };
}

/** The keys of run `runId` that ended, and the entries of the earlier runs it points at (HeldSum.run), where its census
 *  text `census` has files that wait. */
export async function endedFor(store: { readonly settings?: Pick<Store["settings"], "get">; readonly runs: Pick<Store["runs"], "get" | "launchWithCensus"> }, runId: string, census: string): Promise<ReadonlySet<string>> {
  if (!store.settings || !census.includes('"waits":')) return NONE_ENDED;
  const { runs, settings } = store;
  const ended = new Set(await keysEnded(settings, runId));
  for (const run of pointedAt(parsedCensus(census)?.held)) {
    const theirs = await sumsOf({ runs, settings }, run);
    for (const [id, sum] of Object.entries(theirs?.sums ?? {})) if (theirs!.ended.has(sum)) ended.add(pointer(run, id));
  }
  return ended;
}
const NONE_ENDED: ReadonlySet<string> = new Set();

/** The MAC of a file's `bytes` in a census: HMAC-SHA256 under a key derived from the server's seal key `sealKey`, so a file
 *  that is a handed value alone (or with a newline) leaves no plain hash of the value a reader could match. A seal key
 *  restored to another reads no entry as its file's: the files are withheld. */
export const fileMac = (sealKey: Buffer, bytes: Uint8Array): string => fileMacOf(sealKey).update(bytes).digest("hex");

/** fileMac of a file read in pieces: each given to `update` in order, then `digest("hex")`. */
export const fileMacOf = (sealKey: Buffer): Hmac => createHmac("sha256", createHmac("sha256", sealKey).update("agentrun-serve run census file mac v1").digest());

/** What names a file's entry in a census: the MAC of its `path` under the run's folder, HMAC-SHA256 under a key derived
 *  from the seal key `sealKey` (apart from fileMac's), so a run that named a file by a handed value (`cache/<key>.json`)
 *  leaves the value nowhere in the census once its end erased the seal, nor a plain hash of the path. A read finds the
 *  file's entry by the MAC of the path it was asked for. */
export function pathMac(sealKey: Buffer, path: string): string {
  const key = createHmac("sha256", sealKey).update("agentrun-serve run census path mac v1").digest();
  return createHmac("sha256", key).update(path).digest("hex");
}

/** A census of `counted` (each file's entry, in order), its entries cut to the limits: a file's ranges past
 *  CENSUS_RANGES_MAX made "whole", and past CENSUS_JSON_MAX in all, the rest left out and the census `partial`. */
function bounded(counted: Iterable<readonly [string, CensusFile, (readonly string[])?]>, partial: boolean, held?: Readonly<Record<string, HeldSum>>): Census {
  const files: Record<string, CensusFile> = {};
  const waits = new Map<string, { for: readonly string[]; files: Record<string, CensusFile> }>();
  // A pointer to an entry is longer than its sum (takenAlong).
  let size = 64 * Object.keys(held ?? {}).length + JSON.stringify({ v: 1, files: {}, partial: true, later: Number.MAX_SAFE_INTEGER, held, waits: [], soon: Number.MAX_SAFE_INTEGER }).length;
  for (const [path, file, ids = []] of counted) {
    const entry: CensusFile = file.cut !== "whole" && file.cut.length > CENSUS_RANGES_MAX ? { mac: file.mac, cut: "whole" } : file;
    const names = JSON.stringify(ids);
    const more = JSON.stringify(path).length + JSON.stringify(entry).length + 2 + (ids.length && !waits.has(names) ? names.length + 20 : 0);
    if (size + more > CENSUS_JSON_MAX) {
      partial = true;
      continue;
    }
    size += more;
    if (!ids.length) {
      files[path] = entry;
      continue;
    }
    const group = waits.get(names) ?? { for: ids, files: {} };
    waits.set(names, group);
    group.files[path] = entry;
  }
  return { v: 1, files, ...(partial || waits.size ? { partial: true as const } : {}), ...(held ? { held } : {}), ...(waits.size ? { waits: [...waits.values()], soon: Date.now() + SOON_MS } : {}) };
}

/** How many of a run's files one census reads at once: 8. On a run's Archil disk each read is one HTTP request, so a
 *  census that reads one file at a time is bound by the requests' latency, not their bytes. At most this many reads'
 *  bytes are held at once, each at most RUN_FILE_CUT_MAX. */
export const CENSUS_READS_AT_ONCE = 8;

/** The census of the run's files in `workspace` for `values` (the handed secrets, as the cut lists them): each file a
 *  cut read would answer (text by its type, UTF-8 with no NUL, at most RUN_FILE_CUT_MAX bytes; a byte order mark kept as
 *  a character, as the cut read keeps it, so each byte range falls where the text's cut does) counted with where
 *  redactSecrets would cut the values in it (heldSpans), up to CENSUS_FILES_MAX files and CENSUS_BYTES_MAX bytes, each
 *  keyed by its path's MAC and holding its bytes' MAC under `sealKey` (pathMac, fileMac), within the entry limits (bounded). A file a cut read refuses (415, 413)
 *  is left out: it is refused after the end too. Which files are read, and the caps, are settled from the listing in its
 *  order; they are then read `reads` at once (default CENSUS_READS_AT_ONCE) and counted in the listing's order, so the
 *  census is the one a read of one file at a time makes. Each file is counted by `cut`, off the event loop
 *  (census-cut-pool.ts); one it can't check fails the whole count, so the end writes its marker and the files stay
 *  withheld until a count that checked them all. With `others` (a run whose folder was mounted, whose files are all sent
 *  by its census: run-file-checked.ts), the files left out above are then searched with it, the smallest first, within
 *  `othersBytes` and `othersMs`: one that holds none of the values is counted, with nothing to cut. Those there was no
 *  room or time for are added to `left`. */
export async function censusOf(workspace: Workspace, values: readonly string[], sealKey: Buffer, tally: CensusTally = newTally(), { reads = CENSUS_READS_AT_ONCE, cut = censusCutInWorker, others, othersMs = CENSUS_OTHERS_MS, othersBytes = CENSUS_OTHERS_BYTES_MAX, left }: { reads?: number; cut?: CensusCut; others?: typeof searchHeld; othersMs?: number; othersBytes?: number; left?: Listed[] } = {}): Promise<Census> {
  const { files, deep } = await listFiles(workspace, CENSUS_FILES_MAX, { owned: (name) => name === RECORDINGS });
  let partial = deep || files.length > CENSUS_FILES_MAX;
  if (partial) tally.capped = true;
  // The files to read, in the listing's order, by what the listing says of each.
  const toRead: (typeof files)[number][] = [];
  let read = 0;
  for (const file of files.slice(0, CENSUS_FILES_MAX)) {
    if (!cutsAsText(typeOf(file.path))) continue;
    if (file.size_bytes > RUN_FILE_CUT_MAX) {
      tally.capped = true;
      continue;
    }
    if (file.unreadable) {
      partial = true;
      continue;
    }
    if (read + file.size_bytes > CENSUS_BYTES_MAX) {
      partial = true;
      tally.capped = true;
      break;
    }
    read += file.size_bytes;
    toRead.push(file);
  }
  /** Each file's entry at its place in toRead, or none (a read that failed, text that isn't). */
  const entries: ([string, CensusFile] | undefined)[] = new Array(toRead.length);
  let next = 0;
  const reader = async (): Promise<void> => {
    for (let at = next++; at < toRead.length; at = next++) {
      const file = toRead[at];
      // A turn of the event loop before each file: a read that answers at once (a cached or in-memory workspace) yields
      // only to promises, and the walk's own CPU (its MACs, up to CENSUS_BYTES_MAX) would hold every timer (the claim's
      // renew, the runner's ticks) until it ends.
      await new Promise<void>((resolve) => setImmediate(resolve));
      let bytes: Uint8Array;
      try {
        bytes = file.size_bytes === 0 ? new Uint8Array(0) : await workspace.read(file.path, { offset: 0, length: file.size_bytes });
      } catch {
        partial = true;
        continue;
      }
      // The tally says what was read, not what was asked for: a stalled or failed read adds nothing.
      tally.files += 1;
      tally.bytes += bytes.length;
      let spans: FileCut | undefined;
      try {
        spans = await cut(bytes, values);
      } catch (error) {
        // Not checked: the count fails, and the other readers take no more files.
        next = toRead.length;
        throw error;
      }
      if (spans === undefined) continue;
      entries[at] = [pathMac(sealKey, file.path), { mac: fileMac(sealKey, bytes), cut: spans !== "whole" && spans.length > CENSUS_RANGES_MAX ? "whole" : spans }];
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(reads, toRead.length)) }, reader));
  const counted = entries.filter((entry): entry is [string, CensusFile] => entry !== undefined);
  if (others) {
    const named = new Set(counted.map(([path]) => path));
    const rest = files.slice(0, CENSUS_FILES_MAX).filter((file) => !file.unreadable && !named.has(pathMac(sealKey, file.path)));
    const found = await countOthers(workspace, rest, values, sealKey, tally, others, { bytes: othersBytes, ms: othersMs });
    counted.push(...found.counted);
    left?.push(...found.left);
    if (found.left.length) partial = true;
    if (found.left.length && !left) tally.capped = true;
    partial ||= found.failed;
  }
  return bounded(counted, partial);
}

type Listed = Awaited<ReturnType<typeof listFiles>>["files"][number];

/** `files` searched with `others`, the smallest first, within `bytes` in all and `ms`: an entry with nothing to cut for
 *  each that holds none of `values`, one cut whole for each that holds one; those there was no room or time for, `left`; and whether one's search failed. */
async function countOthers(workspace: Workspace, files: readonly Listed[], values: readonly string[], sealKey: Buffer, tally: CensusTally, others: typeof searchHeld, { bytes: most, ms }: { readonly bytes: number; readonly ms: number }): Promise<{ readonly counted: [string, CensusFile][]; readonly left: Listed[]; readonly failed: boolean }> {
  const counted: [string, CensusFile][] = [];
  const order = [...files].sort((a, b) => a.size_bytes - b.size_bytes);
  let bytes = 0;
  let at = 0;
  let failed = false;
  let done = false;
  const count = async (): Promise<void> => {
    for (; at < order.length; at++) {
      const file = order[at]!;
      bytes += file.size_bytes;
      if (bytes > most) return;
      // One not read, or not searched, has no entry.
      const found = await searchFile(workspace, file.path, file.size_bytes, values, sealKey, others, () => done, true).catch(() => void (failed = true));
      if (done) return;
      tally.files += 1;
      tally.bytes += file.size_bytes;
      if (found?.mac !== undefined) counted.push([pathMac(sealKey, file.path), { mac: found.mac, cut: found.holds ? "whole" : [] }]);
    }
  };
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([count(), ...(ms === Infinity ? [] : [new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))])]).finally(() => clearTimeout(timer));
  done = true;
  return { counted, left: order.slice(at), failed };
}

/** What counts the other files of run `runId` (censusOf's `others`): the search, where its folder was mounted, or may have
 *  been. */
const othersOf = async ({ computerIntervals, settings, runs }: CensusStore, runId: string, options: CensusOptions): Promise<{ others?: typeof searchHeld }> =>
  computerIntervals && await runFolderMounted({ computerIntervals, settings, runs }, runId).catch(() => true) ? { others: options.others ?? searchHeld } : {};

/** The entry census text `census` has for file `path` (pathMac), unread; undefined when it has none, or is no census. One
 *  that waits (Census.waits) is none until every value it waits for is among the `ended`. */
export function censusEntry(census: string, path: string, sealKey: Buffer, ended: ReadonlySet<string> = NONE_ENDED): { readonly mac?: unknown; readonly cut?: unknown } | undefined {
  if (census.length > CENSUS_JSON_MAX) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(census);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) return undefined;
  const files = (parsed as { files?: unknown }).files;
  const named = pathMac(sealKey, path);
  if (typeof files !== "object" || files === null) return undefined;
  const settled = Object.hasOwn(files, named) ? files : waitsFor(parsed as Census, named, (one, id) => hasEnded(id, one, ended))?.files;
  if (!settled) return undefined;
  const entry = (settled as Record<string, unknown>)[named] as { mac?: unknown; cut?: unknown } | null;
  if (typeof entry !== "object" || entry === null) return undefined;
  return entry;
}

/** Census `census`'s group that has the file whose path's MAC is `named`, where `each` holds of every value it waits for. */
function waitsFor({ held, waits }: Census, named: string, each: (one: HeldSum, id: string) => boolean): Waits | undefined {
  if (!held || !Array.isArray(waits)) return undefined;
  return (waits as readonly Waits[]).find((group) => Object.hasOwn(group.files, named) && group.for.every((id) => Object.hasOwn(held, id) && each(held[id]!, id)));
}

/** The entry of file `path` in census text `census` among those that wait (Census.waits), whatever they wait for: what the
 *  turn that wrote it was handed is counted in it. */
export function waitingEntry(census: string, path: string, sealKey: Buffer): CensusFile | undefined {
  const parsed = parsedCensus(census);
  const named = pathMac(sealKey, path);
  return parsed && waitsFor(parsed, named, () => true)?.files[named];
}

/** Whether census text `census` has no entry for file `path` yet, and may still get one: from a count that follows its
 *  end (Census.later), or, for a while (Census.soon), by the end of the keys it waits for. */
export function countingYet(census: string, path: string, sealKey: Buffer, now = Date.now(), ended: ReadonlySet<string> = NONE_ENDED): boolean {
  if (censusEntry(census, path, sealKey, ended) !== undefined) return false;
  if (countGoing(census, now)) return true;
  const parsed = parsedCensus(census);
  return parsed?.soon !== undefined && parsed.soon > now && waitsFor(parsed, pathMac(sealKey, path), canEnd) !== undefined;
}

/** Whether a count that follows the end that wrote census text `census` may still add to it (Census.later). */
export function countGoing(census: string, now = Date.now()): boolean {
  const later = parsedCensus(census)?.later;
  return typeof later === "number" && later > now;
}

/** What a run's census (its launch's census JSON text) says of file `path`, whose bytes are `bytes` and text `text`: the
 *  spans (UTF-16 offsets of `text`) to cut in place, "whole", or "unreadable" when the census can't say (the marker
 *  "unscanned", a census that doesn't parse or is past CENSUS_JSON_MAX, no entry for the file, bytes whose MAC under
 *  `sealKey` is not the one counted, no seal key, ranges that don't fall on the text's characters): the file is withheld. */
export function censusCut(census: string, path: string, bytes: Uint8Array, text: string, sealKey: Buffer | undefined, ended?: ReadonlySet<string>): Span[] | "whole" | "unreadable" {
  const entry = sealKey && censusEntry(census, path, sealKey, ended);
  if (!sealKey || !entry || entry.mac !== fileMac(sealKey, bytes)) return "unreadable";
  if (entry.cut === "whole") return "whole";
  if (!Array.isArray(entry.cut)) return "unreadable";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const out: Span[] = [];
  let byte = 0;
  let char = 0;
  try {
    for (const range of entry.cut as unknown[]) {
      if (!Array.isArray(range) || range.length !== 2) return "unreadable";
      const [from, to] = range as unknown[];
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || (from as number) < byte || (to as number) <= (from as number) || (to as number) > bytes.length) return "unreadable";
      const start = char + decoder.decode(bytes.subarray(byte, from as number)).length;
      const end = start + decoder.decode(bytes.subarray(from as number, to as number)).length;
      out.push([start, end]);
      byte = to as number;
      char = end;
    }
  } catch {
    return "unreadable";
  }
  return char <= text.length ? out : "unreadable";
}

/** What names census text `census` (a run's launch's census) in a run's cut (run-cut.ts RunCut): its SHA-256, so a read
 *  that never cuts a file by it carries and compares a digest, not the census (cutRunFile reads the census itself). */
export const censusDigest = (census: string): string => createHash("sha256").update(census).digest("hex");

/** A census parsed, or undefined for text that is no census (a marker, damaged). */
function parsedCensus(text: string): Census | undefined {
  try {
    const parsed = JSON.parse(text) as Census;
    return typeof parsed === "object" && parsed !== null && parsed.v === 1 && typeof parsed.files === "object" && parsed.files !== null ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Byte ranges `a` and `b` (each in order, apart) as one list, in order, overlapping ones joined. */
function unionRanges(a: readonly (readonly [number, number])[], b: readonly (readonly [number, number])[]): [number, number][] {
  const out: [number, number][] = [];
  for (const [from, to] of [...a, ...b].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    const last = out.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** What `turn` was handed in entry `one`'s field: none for one with no field of its own. */
const handedAgain = (one: HeldSum, turn: HeldBy): readonly HeldSum[] => (one.field === "retired" ? [] : turn.held.filter(({ field }) => field === one.field));

/** What stands for turns whose census doesn't say what they were handed (one an earlier version wrote). */
const UNNAMED = (): Record<string, HeldSum> => ({ [randomBytes(6).toString("base64url")]: { field: "?" } });

/** What a turn that was handed `turn` leaves open of what the ones before were handed, `held` (Census.held); and what it
 *  was counted for though it was not handed it, which a turn after it still waits for (`covered`). */
function stillHeld(held: NonNullable<Census["held"]>, turn: CensusTurn): { readonly open: Record<string, HeldSum>; readonly covered: Record<string, HeldSum> } {
  const open: Record<string, HeldSum> = {};
  const covered: Record<string, HeldSum> = {};
  for (const [id, one] of Object.entries(held)) {
    if (turn.earlierGone && one.field === "?" && one.sum === undefined && one.run === undefined) continue;
    if (one.field === SAID_FIELD) {
      if (!turn.held.some(({ field, run }) => field === SAID_FIELD && run === one.run)) open[id] = one;
      continue;
    }
    const from = one.run === undefined ? undefined : turn.earlier?.get(one.run);
    const by = one.run === undefined ? turn : from;
    const sum = one.run === undefined ? one.sum : from?.sums[id];
    if (sum !== undefined && canEnd(one) && by!.ended.has(sum)) continue;
    if (sum !== undefined && by!.cover?.has(sum)) {
      covered[id] = one;
      continue;
    }
    const again = handedAgain(one, by ?? turn);
    if (sum !== undefined && !one.locked && again.some((now) => now.sum === sum && (from === undefined || from.compared[sum]?.includes(sum)))) continue;
    open[id] = again.length ? { ...one, locked: 1 } : one;
  }
  return { open, covered };
}

/** The census an end writes over `prior`, its launch's census before it (RunLaunchRow.census), given `next`, the one it
 *  made for the secrets the launch holds now: `next` when no end counted any before (null); each file of
 *  `next` still byte for byte as an earlier end counted it, with both counts' cuts; and no entry for a file written or
 *  changed since (it may hold what that earlier turn was handed, which this end can't name, so it is withheld), within
 *  the entry limits (bounded).
 *  With `turn`, over a census that says what the turns before were handed (Census.held), such a file waits instead
 *  (Census.waits) for each of those values that did not end and that this turn was not handed again in the same field, and
 *  is counted as any other where there is none; and what this turn was handed is added to them. Past KEYS_ENDED_MAX of
 *  them, one that never ends stands for the rest.
 *  Over a census that doesn't say (one an earlier version wrote), `turn` counts each file written or changed since for
 *  its own values, and that file waits for a value that never ends: what those turns were handed can't be named. With
 *  CensusTurn.earlierGone it waits for none.
 *  Undefined when `prior` is no census (a marker): countBase says what a count over a marker merges with. */
export function censusAfter(prior: string | null, next: Census, turn?: CensusTurn): Census | undefined {
  if (prior === null && !turn) return next;
  const before: Census | undefined = prior === null ? { v: 1, files: {}, held: {} } : parsedCensus(prior);
  if (!before) return undefined;
  const files: [string, CensusFile, (readonly string[])?][] = [];
  if (turn) {
    const { open, covered } = stillHeld(before.held ?? UNNAMED(), turn);
    const ids = Object.keys(open);
    const union = (was: CensusFile, file: CensusFile): CensusFile => ({ mac: file.mac, cut: was.cut === "whole" || file.cut === "whole" ? "whole" : unionRanges(was.cut, file.cut) });
    for (const [path, file] of Object.entries(next.files)) {
      const was = Object.hasOwn(before.files, path) ? before.files[path] : undefined;
      if (was?.mac === file.mac) {
        files.push([path, union(was, file)]);
        continue;
      }
      const group = before.waits?.find((one) => one.files[path]?.mac === file.mac);
      files.push(group ? [path, union(group.files[path]!, file), group.for.filter((id) => Object.hasOwn(open, id))] : [path, file, ids]);
    }
    const added = turn.held.filter((one) => !hasEnded("", one, turn.ended));
    const held = { ...open, ...covered };
    const room = Math.max(0, KEYS_ENDED_MAX - Object.keys(held).length);
    for (const one of added.slice(0, room)) held[randomBytes(6).toString("base64url")] = one;
    // One entry that nothing ends stands for all there was no room for.
    if (added.length > room && !Object.values(open).some(({ field, sum }) => field === "?" && sum === undefined)) held[randomBytes(6).toString("base64url")] = { field: "?" };
    return bounded(files, next.partial === true, held);
  }
  for (const [path, file] of Object.entries(next.files)) {
    const was = Object.hasOwn(before.files, path) ? before.files[path] : undefined;
    if (!was || was.mac !== file.mac) continue;
    files.push([path, { mac: file.mac, cut: was.cut === "whole" || file.cut === "whole" ? "whole" : unionRanges(was.cut, file.cut) }]);
  }
  return bounded(files, next.partial === true);
}

/** What a census read as it went (censusOf): the files it read and their bytes together, and `capped` once a cap cut the
 *  walk short (CENSUS_FILES_MAX, CENSUS_BYTES_MAX, a file past RUN_FILE_CUT_MAX left out, a folder past the list's
 *  depth). Counts only, never a path or a name: what the runner's census lines say (runner-metrics.ts). Filled while the
 *  census reads, so a census that ran out of time still says how far it got. */
export type CensusTally = { files: number; bytes: number; capped: boolean };
/** A tally at zero. */
export const newTally = (): CensusTally => ({ files: 0, bytes: 0, capped: false });

/** The most held MACs one marker keeps (CensusMarker.held). A launch that held more writes the bare marker. */
export const MARKER_HELD_MAX = 4096;
/** The most one marker's JSON text holds: its prior census (at most CENSUS_JSON_MAX) and its held MACs. Past it the end
 *  writes the bare marker. */
export const MARKER_JSON_MAX = CENSUS_JSON_MAX + MARKER_HELD_MAX * 40 + 64;

/** A recoverable "unscanned" marker: an end erased its launch's secrets with no census made under them. `held`: a keyed
 *  MAC (heldMac) of each value it erased, and of each one an earlier marker held that no census counted since, sorted;
 *  never a value. `prior`: the last census an end made before it, or null for none. Every reader that cuts by a census
 *  reads it as none (no `v`, no `files`): the run's files stay withheld until a count replaces it (countOver). `locked`:
 *  a continued run's end handed values that did not hold every `held` MAC. From then on only an operator's re-census
 *  (recensusRun) counts it, so a message can't be used to test guesses at what the run was handed. */
export type CensusMarker = { readonly unscanned: 1; readonly held: readonly string[]; readonly prior: Census | null; readonly locked?: 1 };

/** The keyed MAC of a handed `value` in a marker (CensusMarker.held): HMAC-SHA256 under a key derived from the seal key
 *  `sealKey` (apart from fileMac's and pathMac's), cut to 128 bits, so the marker holds no plain hash of a value. */
export function heldMac(sealKey: Buffer, value: string): string {
  const key = createHmac("sha256", sealKey).update("agentrun-serve run census held mac v1").digest();
  return createHmac("sha256", key).update(value).digest("hex").slice(0, 32);
}

const HELD_MAC = /^[0-9a-f]{32}$/;

/** A launch's census text as a count reads it: none yet (null), a census, a recoverable marker, or "bare": the marker
 *  CENSUS_UNSCANNED an earlier build or a launch that didn't open wrote, or text this build doesn't read. */
type Prior = { readonly kind: "none" } | { readonly kind: "census"; readonly text: string } | { readonly kind: "marker"; readonly marker: CensusMarker } | { readonly kind: "bare" };

function priorOf(text: string | null): Prior {
  if (text === null) return { kind: "none" };
  if (parsedCensus(text)) return { kind: "census", text };
  if (text.length > MARKER_JSON_MAX) return { kind: "bare" };
  try {
    const parsed = JSON.parse(text) as { unscanned?: unknown; held?: unknown; prior?: unknown } | null;
    if (typeof parsed !== "object" || parsed === null || parsed.unscanned !== 1 || !Array.isArray(parsed.held)) return { kind: "bare" };
    if (!parsed.held.every((mac) => typeof mac === "string" && HELD_MAC.test(mac))) return { kind: "bare" };
    const prior = parsed.prior === null ? null : parsedCensus(JSON.stringify(parsed.prior));
    if (prior === undefined) return { kind: "bare" };
    const locked = (parsed as { locked?: unknown }).locked;
    if (locked !== undefined && locked !== 1) return { kind: "bare" };
    return { kind: "marker", marker: { unscanned: 1, held: parsed.held as string[], prior, ...(locked === 1 ? { locked: 1 as const } : {}) } };
  } catch {
    return { kind: "bare" };
  }
}

/** Whether launch census text `text` is a recoverable marker (CensusMarker). */
export const isCensusMarker = (text: string | null): boolean => priorOf(text).kind === "marker";

/** The marker an end that makes no census writes over `prior` (the launch's census before it) for `values` (what it
 *  erases): `held` the MACs of `values` with those an earlier marker held, `prior` the last census. Undefined when `prior`
 *  is bare (what an earlier end erased is not known: the end writes the bare marker, as it always did) or the marker
 *  would pass MARKER_HELD_MAX or MARKER_JSON_MAX. `lock`: the marker is locked (CensusMarker.locked); a locked marker
 *  stays locked. */
export function markerOver(prior: string | null, values: readonly string[], sealKey: Buffer, { lock = false }: { readonly lock?: boolean } = {}): string | undefined {
  const was = priorOf(prior);
  if (was.kind === "bare") return undefined;
  const held = new Set(was.kind === "marker" ? was.marker.held : []);
  for (const value of values) held.add(heldMac(sealKey, value));
  if (held.size > MARKER_HELD_MAX) return undefined;
  const last = was.kind === "census" ? (JSON.parse(was.text) as Census) : was.kind === "marker" ? was.marker.prior : null;
  const locked = lock || (was.kind === "marker" && was.marker.locked === 1);
  const text = JSON.stringify({ unscanned: 1, held: [...held].sort(), prior: last, ...(locked ? { locked: 1 as const } : {}) } satisfies CensusMarker);
  return text.length > MARKER_JSON_MAX ? undefined : text;
}

/** The census or marker `text` of run `from` as a run started with its files takes it along: as it is, so each file is cut
 *  where that run's ends counted it and any other is withheld, as in a later turn of the same run. What its turns were
 *  handed goes along as pointers alone (HeldSum.run), one that already is a pointer as it is: no sum leaves its run. */
export function takenAlong(text: string, from: string): string {
  const over = (census: Census): Census => (census.held ? { ...census, held: Object.fromEntries(Object.entries(census.held).map(([id, { field, sum, locked, run }]) => [id, { field, ...(run !== undefined ? { run } : sum !== undefined ? { run: from } : {}), ...(locked ? { locked } : {}) }])) } : census);
  const was = priorOf(text);
  if (was.kind === "census") return JSON.stringify(over(parsedCensus(text)!));
  return was.kind === "marker" && was.marker.prior ? JSON.stringify({ ...was.marker, prior: over(was.marker.prior) }) : text;
}

/** Why a count over a launch's census can't be made: `unscanned`, its census is the bare marker, so what an earlier end
 *  erased is not known; `uncovered`, its marker holds a value the values given don't; `locked`, its marker is locked and
 *  the count is not an operator's (CensusMarker.locked); `uncounted`, an earlier end left a marker these values cover, and
 *  the count is not an operator's: only the runner's one retry counts what that end didn't. */
export type CountRefusal = "unscanned" | "uncovered" | "locked" | "uncounted";

/** What a count for `values` over `prior` (a launch's census) merges with (censusAfter): nothing (null) for none, the
 *  census for a census, and for a marker its prior census, but only for an operator (`operator`) and when the MACs of
 *  `values` hold every one of its `held`: a count without one of them would leave where it sat uncut. A run's own end over a
 *  locked marker is refused before its values are compared, so its outcome says nothing of them. */
export function countBase(prior: string | null, values: readonly string[], sealKey: Buffer, { operator = false }: { readonly operator?: boolean } = {}): { readonly base: string | null } | { readonly refused: CountRefusal } {
  const was = priorOf(prior);
  if (was.kind === "none") return { base: null };
  if (was.kind === "census") return { base: was.text };
  if (was.kind === "bare") return { refused: "unscanned" };
  if (was.marker.locked === 1 && !operator) return { refused: "locked" };
  const given = new Set(values.map((value) => heldMac(sealKey, value)));
  if (!was.marker.held.every((mac) => given.has(mac))) return { refused: "uncovered" };
  if (!operator) return { refused: "uncounted" };
  return { base: was.marker.prior === null ? null : JSON.stringify(was.marker.prior) };
}

/** What a runner's census reports beside its answer (RunnerOptions.census's second argument): its tally as it reads; the
 *  marker its end writes when no census comes in time (set once the launch's secrets are open, before the count begins);
 *  `retry`, the same count again with the values it opened (the runner's one retry after the end erased them); and
 *  `refused` when no count could be made (countBase), its answer then the marker, or none. */
export type CensusWatch = CensusTally & {
  marker?: RunPatch["census"];
  retry?: (tally: CensusTally) => Promise<RunPatch["census"] | undefined>;
  refused?: CountRefusal;
  /** A mounted run's other files (censusOf's `left`), which its end does not wait for: counted with the values it opened;
   *  and `keep`, that count as any runner can finish it (run-count-left.ts). */
  more?: CensusMore;
  keep?: LeftCount;
};

/** A count of a mounted run's other files, within `ms`: the census before it with what it found, which the runner writes in
 *  that one's place, and the next count when some are left. */
export type CensusMore = (tally: CensusTally, ms: number) => Promise<{ readonly made: NonNullable<RunPatch["census"]>; readonly more?: CensusMore } | undefined>;

/** A kept count (run-count-left.ts) taken up: its count over the census that is there now (`over`). "waiting" while its
 *  end has not landed; undefined when it has nothing left to be written over, or its values don't open here. */
export type CensusResume = (runId: string, kept: LeftCount) => Promise<{ readonly over: NonNullable<RunPatch["census"]>; readonly more: CensusMore } | "waiting" | undefined>;

/** What a count was made under (RunPatch.census). */
type MadeUnder = { readonly sealed: Uint8Array } | { readonly sealed: null; readonly before: string };

/** How long after an end the counts that follow it have, in all (runner.ts CENSUS_RETRY_MS): Census.later. */
export const CENSUS_LATER_MS = 300_000;

/** Where a census reads from, and a test's own search. */
type CensusOptions = ServerRunWorkspaceOptions & { readonly others?: typeof searchHeld };

/** The store a census reads: a run made with no computer rows kept counts its text alone. */
type CensusStore = Pick<Store, "runs" | "settings" | "sealedKeys"> & Partial<Pick<Store, "computerIntervals">>;

/** The counts of a mounted run's `files` its end left (CensusMore), the first within `bytes`: each file's entry beside
 *  those there are (`had`), over the end's own base, the file limits kept. */
function countsAfter(workspace: Workspace, { under, base, until, values, sealKey, search, turnOf }: { readonly turnOf: () => Promise<CensusTurn | undefined>; readonly under: MadeUnder; readonly base: string | null; readonly until: number; readonly values: readonly string[]; readonly sealKey: Buffer; readonly search: typeof searchHeld }) {
  const after = (files: readonly Listed[], had: readonly (readonly [string, CensusFile])[], bytes: number, partial: boolean): CensusMore => async (rest, ms) => {
    const found = await countOthers(workspace, files, values, sealKey, rest, search, { bytes, ms: Math.min(ms, bytes === Infinity ? ms : CENSUS_OTHERS_MS) });
    const all = [...had, ...found.counted];
    const next = found.left.length > 0 && bytes !== Infinity;
    if (found.left.length && !next) rest.capped = true;
    const census = censusAfter(base, bounded(all, partial || found.failed), await turnOf());
    return census && { made: { json: JSON.stringify(next ? { ...census, later: until } : census), ...under }, ...(next ? { more: after(found.left, all, Infinity, partial) } : {}) };
  };
  // The small ones first, so they are not kept waiting for a large one.
  return (files: readonly Listed[], had: Readonly<Record<string, CensusFile>>, partial: boolean): CensusMore => after(files, Object.entries(had), CENSUS_OTHERS_BYTES_MAX, partial);
}

/** What the turn of a count, or of a read, is made from. */
type TurnStore = Pick<Store, "runs"> & Partial<Pick<Store, "settings">>;

/** The turn a count of run `runId` is made for, the keys that ended read as each census is made. */
function turnFor(store: TurnStore, sealKey: Buffer, runId: string, sealed: Uint8Array | null, base: string | null): () => Promise<CensusTurn | undefined> {
  const held = heldSums(sealKey, runId, sealed);
  const before = base === null ? undefined : parsedCensus(base)?.held;
  return async () => {
    const { runs, settings } = store;
    if (!held || !settings) return undefined;
    const earlier = new Map<string, HeldBy & EarlierSums & { readonly compared: Compared }>();
    for (const run of pointedAt(before)) {
      const theirs = await sumsOf({ runs, settings }, run);
      if (!theirs) continue;
      const now = { ended: theirs.ended, held: heldSums(sealKey, runId, sealed, run) ?? [], cover: coverSums(sealKey, runId, sealed, run) };
      // The number of comparisons is bounded (run-keys-ended.ts mayCompare).
      const pairs = Object.entries(before!).flatMap(([id, one]) => {
        const ours = one.run === run && !one.locked ? theirs.sums[id] : undefined;
        if (ours === undefined || (canEnd(one) && theirs.ended.has(ours))) return [];
        return handedAgain(one, now).flatMap(({ sum }) => (sum === undefined ? [] : [[ours, sum] as const]));
      });
      const compared = pairs.length ? await mayCompare({ runs, settings }, run, pairs) : {};
      if (compared) earlier.set(run, { ...theirs, ...now, compared });
    }
    return { held, ended: await keysEnded(settings, runId), cover: coverSums(sealKey, runId, sealed), ...(openRunLaunch(sealKey, runId, sealed)?.earlierGone ? { earlierGone: true as const } : {}), earlier };
  };
}

/** Whether a file the turn run `runId` works at now wrote or changed may be sent once it was searched for `values`, by the
 *  rule its end counts by (censusAfter): "clear" where nothing the turns before were handed is left to wait for, "waits"
 *  where something is, or `values` are not all this turn holds. Undefined where no turn works, or none was counted. */
export async function whileItWorks(store: TurnStore, runId: string, sealKey: Buffer, values: readonly string[]): Promise<"clear" | "waits" | undefined> {
  const row = await store.runs.launchWithCensus(runId).catch(() => undefined);
  const before = row?.census == null ? undefined : parsedCensus(row.census);
  if (!row || !before) return undefined;
  const run = await store.runs.get(runId);
  if (!run || FINAL_STATES.includes(run.state)) return undefined;
  const holds = launchValuesOf(sealKey, runId, row.sealed);
  const turn = holds === "unreadable" ? undefined : await turnFor(store, sealKey, runId, row.sealed, row.census)();
  if (holds === "unreadable" || !turn || holds.some((value) => !values.includes(value))) return "waits";
  return Object.keys(stillHeld(before.held ?? UNNAMED(), turn).open).length ? "waits" : "clear";
}

/** A runner's census of each run it ends (runner.ts RunnerOptions.census): run `runId`'s launch's sealed part opened with
 *  `options.sealKey` (handed-values.ts launchValuesOf), and the run's files counted for it (censusOf) through the
 *  Workspace the cut read reads them through (serverRunWorkspace), with the sealed bytes it was made under. Undefined for
 *  a run whose launch holds none and whose turns and earlier runs were handed none, or whose sealed part doesn't open here; over an earlier end's census, what both counted
 *  (censusAfter); over a marker, `watch.refused` (countBase) and the marker this end writes instead. A run with no folder
 *  yet has none to count. `resume` takes up a count another runner left. */
export function runCensus(store: CensusStore, options: CensusOptions): ((runId: string, watch?: CensusWatch) => Promise<RunPatch["census"] | undefined>) & { readonly resume: CensusResume } {
  const search = options.others ?? searchHeld;
  const resume: CensusResume = async (runId, { sealed: was, until, base, files }) => {
    const sealKey = options.sealKey;
    if (!sealKey) return undefined;
    const sealed = was === "" ? null : Uint8Array.from(Buffer.from(was, "base64"));
    const under: MadeUnder = sealed === null ? { sealed, before: base! } : { sealed };
    const row = await store.runs.launchWithCensus(runId).catch((error: unknown) => {
      if (error instanceof StoreLaunchMissing) return undefined;
      throw error;
    });
    if (!row) return undefined;
    const now = row.census === null ? undefined : parsedCensus(row.census);
    if (row.census === null || now?.later !== until) return (sealed === null ? row.sealed === null && row.census === base : row.sealed !== null && Buffer.compare(Buffer.from(row.sealed), sealed) === 0) ? "waiting" : undefined;
    const values = launchValuesOf(sealKey, runId, sealed);
    if (values === "unreadable") return undefined;
    const workspace = await serverRunWorkspace(store, runId, options);
    if (!workspace) return undefined;
    const asked = new Set(files);
    const listed = await listFiles(workspace, CENSUS_FILES_MAX, { owned: (name) => name === RECORDINGS });
    // What the end counted, the files that wait among it: the next census says anew which of them do.
    const had = Object.assign({}, ...(now.waits ?? []).map((group) => group.files), now.files) as Readonly<Record<string, CensusFile>>;
    const left = listed.files.filter((file) => {
      const mac = pathMac(sealKey, file.path);
      return !file.unreadable && asked.has(mac) && !Object.hasOwn(had, mac);
    });
    return { over: { json: row.census, ...under }, more: countsAfter(workspace, { under, base, until, values, sealKey, search, turnOf: turnFor(store, sealKey, runId, sealed, base) })(left, had, now.partial === true) };
  };
  const ofEnd = async (runId: string, watch: CensusWatch = newTally()): Promise<RunPatch["census"] | undefined> => {
    const row = await store.runs.launchWithCensus(runId);
    const sealKey = options.sealKey;
    // A turn that was handed nothing is counted where a turn before it, or a run its files came from, was: what it wrote
    // waits for that.
    if (!sealKey || (row.sealed === null && (row.census === null || !parsedCensus(row.census)))) return undefined;
    const sealed = row.sealed;
    const under: MadeUnder = sealed === null ? { sealed, before: row.census! } : { sealed };
    const values = launchValuesOf(sealKey, runId, sealed);
    if (values === "unreadable") return undefined;
    const based = countBase(row.census, values, sealKey);
    // An end whose values don't cover an earlier end's marker locks it: one message's guesses at what the run was handed
    // are all a message gets, and only an operator's re-census counts the run after it.
    const marker = markerOver(row.census, values, sealKey, { lock: "refused" in based && based.refused === "uncovered" });
    const markerPatch = marker === undefined ? undefined : { json: marker, ...under };
    if ("refused" in based) {
      watch.refused = based.refused;
      return markerPatch;
    }
    if (markerPatch) watch.marker = markerPatch;
    const written = (census: Census | undefined, later?: number): RunPatch["census"] | undefined => census && { json: JSON.stringify(later === undefined ? census : { ...census, later }), ...under };
    const turnOf = turnFor(store, sealKey, runId, sealed, based.base);
    const count = async (tally: CensusTally): Promise<RunPatch["census"] | undefined> => {
      const workspace = await serverRunWorkspace(store, runId, options);
      if (!workspace) return written(censusAfter(based.base, { v: 1, files: {} }, await turnOf()));
      // The end waits for the run's text alone, as any run's does: its other files are counted after it.
      const left: Listed[] = [];
      const made = await censusOf(workspace, values, sealKey, tally, { ...await othersOf(store, runId, options), othersBytes: 0, left });
      const later = Date.now() + CENSUS_LATER_MS;
      if (left.length) {
        watch.more = countsAfter(workspace, { under, base: based.base, until: later, values, sealKey, search, turnOf })(left, made.files, made.partial === true);
        watch.keep = { sealed: Buffer.from(sealed ?? []).toString("base64"), until: later, base: based.base, files: left.map((file) => pathMac(sealKey, file.path)), taken: Date.now() };
      }
      return written(censusAfter(based.base, made, await turnOf()), left.length ? later : undefined);
    };
    watch.retry = count;
    return count(watch);
  };
  return Object.assign(ofEnd, { resume });
}

/** The values an operator hands `agentrun-serve recensus` for a run (JSON text `handed`): what the run's caller handed
 *  it, by the API's names (`mcp_auth`, `model_key`, `keys`), and `values`, any other value it was handed (one a message
 *  replaced), each listed as a launch's cut lists them (launchValuesIn). Undefined for text that is no such object. */
export function recensusValues(handed: string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(handed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const { mcp_auth: mcp, model_key: model, keys, values } = parsed as { mcp_auth?: unknown; model_key?: unknown; keys?: unknown; values?: unknown };
  if (model !== undefined && typeof model !== "string") return undefined;
  if (values !== undefined && !(Array.isArray(values) && values.every((value) => typeof value === "string"))) return undefined;
  if (keys !== undefined && (typeof keys !== "object" || keys === null || Array.isArray(keys))) return undefined;
  if (mcp !== undefined && (typeof mcp !== "object" || mcp === null || Array.isArray(mcp))) return undefined;
  return launchValuesIn(JSON.stringify({ ...(mcp !== undefined ? { mcp } : {}), ...(model !== undefined ? { model: { key: model } } : {}), ...(keys !== undefined ? { keys } : {}), ...(values !== undefined ? { retired: values } : {}) }));
}

/** Why an operator's re-census of a run is refused (recensusRun): each with words a person can act on. */
export type RecensusRefusal = "not_found" | "not_ended" | "holds_secrets" | "no_census" | "counted" | "unscanned" | "uncovered" | "unreadable" | "moved" | "timeout" | "failed";

/** What recensusRun answers: written, with the count's tally and how long it took; or refused, why and in what words. */
export type Recensus = { readonly written: true; readonly tally: CensusTally; readonly ms: number } | { readonly refused: RecensusRefusal; readonly message: string };

const RECENSUS_WORDS: Readonly<Record<Exclude<RecensusRefusal, "failed">, string>> = {
  not_found: "There is no such run, or it has no launch.",
  not_ended: "The run has not ended: its own end counts its files.",
  holds_secrets: "The run holds secrets a message handed it again: its next end counts its files with them.",
  no_census: "The run's end erased no secrets, so it has no census to take again: its files are cut of the server's secrets alone.",
  counted: "The run already has a census: its files are cut by it.",
  unscanned: "The run's census is the bare marker \"unscanned\": its end (by an earlier build, or with secrets that didn't open here) kept no record of what it was handed, so no count can prove it covers them. Its files stay withheld.",
  uncovered: "The values given are not every value the run was handed (the census's record of them holds one that isn't given). Hand every value the run was handed, by its start's and its messages' names. A server whose seal key is not the one the run's end used can't match any.",
  unreadable: "The server's seal key is missing or not the one the run's end used, so the census's record of what it was handed can't be checked.",
  moved: "The run's census changed while it was counted (a message to it, or another census): read it again and run the command again if it is still \"unscanned\".",
  timeout: "The count took longer than its time. Nothing was written.",
};

/** An operator's re-census of run `runId` (`agentrun-serve recensus`): for a run that ended with a recoverable marker
 *  (CensusMarker) and holds no sealed secrets, its files counted anew with `values` (recensusValues) over the marker's
 *  prior census (countBase: refused unless their MACs hold every value the marker held), and written in the marker's place
 *  only while the launch still holds that marker and no sealed secrets (Runs.recensus). `ms`: the most the count may take
 *  (default 60 s, the runner's CENSUS_MS); a count past it writes nothing. */
export async function recensusRun(store: CensusStore, runId: string, values: readonly string[], options: ServerRunWorkspaceOptions & { readonly ms?: number }): Promise<Recensus> {
  const refused = (why: Exclude<RecensusRefusal, "failed">): Recensus => ({ refused: why, message: RECENSUS_WORDS[why] });
  const run = await store.runs.get(runId);
  if (!run) return refused("not_found");
  if (!FINAL_STATES.includes(run.state)) return refused("not_ended");
  let row: RunLaunchCensusRow;
  try {
    row = await store.runs.launchWithCensus(runId);
  } catch (error) {
    if (error instanceof StoreLaunchMissing) return refused("not_found");
    throw error;
  }
  if (row.sealed !== null) return refused("holds_secrets");
  const was = priorOf(row.census);
  if (was.kind === "none") return refused("no_census");
  if (was.kind === "census") return refused("counted");
  if (was.kind === "bare") return refused("unscanned");
  const sealKey = options.sealKey;
  if (!sealKey) return refused("unreadable");
  const based = countBase(row.census, values, sealKey, { operator: true });
  if ("refused" in based) return refused(based.refused === "unscanned" ? "unscanned" : "uncovered");
  const over = row.census!;
  const tally = newTally();
  const began = performance.now();
  const ms = options.ms ?? 60_000;
  let timer: NodeJS.Timeout | undefined;
  // Only the count races the deadline. The write is one compare-and-swap that starts after the count and is awaited to
  // its outcome, so a timeout never reports "Nothing was written" while a write is still pending.
  const counted = (async () => {
    const workspace = await serverRunWorkspace(store, runId, options);
    return censusAfter(based.base, workspace ? await censusOf(workspace, values, sealKey, tally, { ...await othersOf(store, runId, options), othersMs: Infinity, othersBytes: Infinity }) : { v: 1, files: {} });
  })();
  const census = await Promise.race([counted, new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), ms)))]).finally(() => clearTimeout(timer));
  if (census === "late") {
    counted.catch(() => undefined);
    return refused("timeout");
  }
  if (!census) return refused("moved");
  const wrote = await store.runs.recensus(runId, JSON.stringify(census), { json: over });
  if (wrote === "written") return { written: true, tally, ms: Math.round(performance.now() - began) };
  return refused("moved");
}
