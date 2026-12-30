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
// earlier end's count of each file it left as it was (censusAfter).
//
// An end with no census (none within its wait, or one that failed) writes a recoverable marker when it can (CensusMarker,
// markerOver): the marker "unscanned" with a keyed MAC of each value it erased (`held`, never a value) and the last
// census made before it (`prior`). A count later (the runner's one retry, the operator's `agentrun-serve recensus`; never
// the next end of a continued run) given values whose MACs hold every one of `held` counts the files anew over `prior`
// (countBase), and is written in the marker's place only while the launch still holds that exact marker and no sealed
// secrets (Runs.recensus), so a stale count never replaces a newer census or marker.
import { createHash, createHmac } from "node:crypto";
import { launchValuesIn, launchValuesOf } from "./handed-values.js";
import type { Span } from "./redact/match.js";
import { type CensusCut, censusCutInWorker } from "./census-cut-pool.js";
import type { FileCut } from "./census-cut-worker.js";
import { cutsAsText, listFiles, RUN_FILE_CUT_MAX } from "./run-files.js";
import { typeOf } from "./file-types.js";
import { FINAL_STATES, type RunLaunchCensusRow, type RunPatch, type Store, StoreLaunchMissing } from "./store/store.js";
import type { Workspace } from "./workspace/index.js";
import { RECORDINGS } from "./workspace/paths.js";
import { serverRunWorkspace, type ServerRunWorkspaceOptions } from "./workspace/server-run-workspace.js";

/** The most files one census counts. A run with more has the rest uncounted (`partial`), and each of those is withheld
 *  after its end. */
export const CENSUS_FILES_MAX = 2000;
/** The most bytes one census reads, its files' together (each at most RUN_FILE_CUT_MAX, the most a cut read answers):
 *  64 MiB. Past it the rest are uncounted, as past CENSUS_FILES_MAX. */
export const CENSUS_BYTES_MAX = 64 * 1024 * 1024;

/** The most byte ranges one file's entry keeps: 256. A file with more is cut whole ("whole"), so a file that repeats a
 *  value (a log that echoes a header on each line) can't grow the census past what a read parses at once. */
export const CENSUS_RANGES_MAX = 256;
/** The most one census's JSON text holds, in UTF-16 code units: 512 KiB. A file whose entry would take it past is left
 *  uncounted (`partial`), so withheld after the end. Only a read that asks for the census takes it (Runs.launchWithCensus). */
export const CENSUS_JSON_MAX = 512 * 1024;

/** One file as the census counted it: its bytes' MAC (fileMac, hex), and what the cut does to it for the handed secrets:
 *  the byte ranges [start, end) of its UTF-8 bytes cut in place, in order, or "whole" (the text is cut whole). */
export type CensusFile = { readonly mac: string; readonly cut: readonly (readonly [number, number])[] | "whole" };
/** A census: every file counted, by the MAC of its path under the run's folder (pathMac), never the path; `partial` when files went uncounted (past a cap, a
 *  folder deeper than the list goes, a read that failed). `every`: each file the folder lists has an entry, counted for
 *  the secrets of every turn up to the run's claim of this epoch. A census without it, an earlier build's too, doesn't say
 *  so; nor does one of an earlier claim, for what the run's files hold now. */
export type Census = { readonly v: 1; readonly files: Readonly<Record<string, CensusFile>>; readonly partial?: true; readonly every?: number };

/** The MAC of a file's `bytes` in a census: HMAC-SHA256 under a key derived from the server's seal key `sealKey`, so a file
 *  that is a handed value alone (or with a newline) leaves no plain hash of the value a reader could match. A seal key
 *  restored to another reads no entry as its file's: the files are withheld. */
export function fileMac(sealKey: Buffer, bytes: Uint8Array): string {
  const key = createHmac("sha256", sealKey).update("agentrun-serve run census file mac v1").digest();
  return createHmac("sha256", key).update(bytes).digest("hex");
}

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
function bounded(counted: Iterable<readonly [string, CensusFile]>, partial: boolean): Census {
  const files: Record<string, CensusFile> = {};
  let size = JSON.stringify({ v: 1, files: {}, partial: true, every: Number.MAX_SAFE_INTEGER }).length;
  for (const [path, file] of counted) {
    const entry: CensusFile = file.cut !== "whole" && file.cut.length > CENSUS_RANGES_MAX ? { mac: file.mac, cut: "whole" } : file;
    const more = JSON.stringify(path).length + JSON.stringify(entry).length + 2;
    if (size + more > CENSUS_JSON_MAX) {
      partial = true;
      continue;
    }
    size += more;
    files[path] = entry;
  }
  return { v: 1, files, ...(partial ? { partial: true as const } : {}) };
}

/** `census`, marked `every` with `epoch` where `all` its folder's files are in it. */
const withEvery = (census: Census, all: boolean, epoch: number | undefined): Census => (all && !census.partial && epoch !== undefined ? { ...census, every: epoch } : census);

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
 *  withheld until a count that checked them all. */
export async function censusOf(workspace: Workspace, values: readonly string[], sealKey: Buffer, tally: CensusTally = newTally(), { reads = CENSUS_READS_AT_ONCE, cut = censusCutInWorker, epoch }: { reads?: number; cut?: CensusCut; epoch?: number } = {}): Promise<Census> {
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
  return withEvery(bounded(counted, partial), counted.length === files.length, epoch);
}

/** What a run's census (its launch's census JSON text) says of file `path`, whose bytes are `bytes` and text `text`: the
 *  spans (UTF-16 offsets of `text`) to cut in place, "whole", or "unreadable" when the census can't say (the marker
 *  "unscanned", a census that doesn't parse or is past CENSUS_JSON_MAX, no entry for the file, bytes whose MAC under
 *  `sealKey` is not the one counted, no seal key, ranges that don't fall on the text's characters): the file is withheld. */
export function censusCut(census: string, path: string, bytes: Uint8Array, text: string, sealKey: Buffer | undefined): Span[] | "whole" | "unreadable" {
  if (!sealKey || census.length > CENSUS_JSON_MAX) return "unreadable";
  let parsed: unknown;
  try {
    parsed = JSON.parse(census);
  } catch {
    return "unreadable";
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { v?: unknown }).v !== 1) return "unreadable";
  const files = (parsed as { files?: unknown }).files;
  const named = pathMac(sealKey, path);
  if (typeof files !== "object" || files === null || !Object.hasOwn(files, named)) return "unreadable";
  const entry = (files as Record<string, unknown>)[named] as { mac?: unknown; cut?: unknown } | null;
  if (typeof entry !== "object" || entry === null || entry.mac !== fileMac(sealKey, bytes)) return "unreadable";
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

/** The census an end writes over `prior`, its launch's census before it (RunLaunchRow.census), given `next`, the one it
 *  made for the secrets the launch holds now: `next` when no end counted any before (null); each file of
 *  `next` still byte for byte as an earlier end counted it, with both counts' cuts; and no entry for a file written or
 *  changed since (it may hold what that earlier turn was handed, which this end can't name, so it is withheld), within
 *  the entry limits (bounded).
 *  Undefined when `prior` is no census (a marker): countBase says what a count over a marker merges with. */
export function censusAfter(prior: string | null, next: Census): Census | undefined {
  if (prior === null) return next;
  const before = parsedCensus(prior);
  if (!before) return undefined;
  const files: [string, CensusFile][] = [];
  for (const [path, file] of Object.entries(next.files)) {
    const was = Object.hasOwn(before.files, path) ? before.files[path] : undefined;
    if (!was || was.mac !== file.mac) continue;
    files.push([path, { mac: file.mac, cut: was.cut === "whole" || file.cut === "whole" ? "whole" : unionRanges(was.cut, file.cut) }]);
  }
  return withEvery(bounded(files, next.partial === true), files.length === Object.keys(next.files).length, next.every);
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

/** Why a count over a launch's census can't be made: `unscanned`, its census is the bare marker, so what an earlier end
 *  erased is not known; `uncovered`, its marker holds a value the values given don't; `locked`, its marker is locked and
 *  the count is not an operator's (CensusMarker.locked); `uncounted`, an earlier end left a marker these values cover, and
 *  the count is not an operator's: only the runner's one retry counts what that end didn't. */
export type CountRefusal = "unscanned" | "uncovered" | "locked" | "uncounted";

/** What a run started with another's files takes of that run's census `text` (null: no end counted any): the census as it
 *  is, so each file is cut where that end counted it and any other is withheld, as in a later turn of the same run. None
 *  where the census says it counted every file for every turn up to the run's last claim, `epoch` (Census.every), and cut
 *  nothing in any: no file taken holds what those ends erased. `epoch` undefined: the folder may hold what came after. */
export function carriedCensus(text: string | null, epoch: number | undefined): string | undefined {
  if (text === null) return undefined;
  const census = parsedCensus(text);
  return census?.every !== undefined && census.every === epoch && !census.partial && Object.values(census.files).every((file) => file.cut !== "whole" && file.cut.length === 0) ? undefined : text;
}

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
};

/** A runner's census of each run it ends (runner.ts RunnerOptions.census): run `runId`'s launch's sealed part opened with
 *  `options.sealKey` (handed-values.ts launchValuesOf), and the run's files counted for it (censusOf) through the
 *  Workspace the cut read reads them through (serverRunWorkspace), with the sealed bytes it was made under. Undefined for
 *  a run whose launch holds none or whose sealed part doesn't open here; over an earlier end's census, what both counted
 *  (censusAfter); over a marker, `watch.refused` (countBase) and the marker this end writes instead. A run with no folder
 *  yet has none to count. */
export function runCensus(store: Pick<Store, "runs" | "settings" | "sealedKeys">, options: ServerRunWorkspaceOptions): (runId: string, watch?: CensusWatch) => Promise<RunPatch["census"] | undefined> {
  return async (runId, watch = newTally()) => {
    const row = await store.runs.launchWithCensus(runId);
    const sealKey = options.sealKey;
    if (row.sealed === null || !sealKey) return undefined;
    const sealed = row.sealed;
    const values = launchValuesOf(sealKey, runId, sealed);
    if (values === "unreadable") return undefined;
    const based = countBase(row.census, values, sealKey);
    // An end whose values don't cover an earlier end's marker locks it: one message's guesses at what the run was handed
    // are all a message gets, and only an operator's re-census counts the run after it.
    const marker = markerOver(row.census, values, sealKey, { lock: "refused" in based && based.refused === "uncovered" });
    const markerPatch = marker === undefined ? undefined : { json: marker, sealed };
    if ("refused" in based) {
      watch.refused = based.refused;
      return markerPatch;
    }
    if (markerPatch) watch.marker = markerPatch;
    // The ending claim's, also for the retry: a claim that comes after it makes the count one of an earlier turn.
    const epoch = (await store.runs.get(runId))?.epoch;
    const count = async (tally: CensusTally): Promise<RunPatch["census"] | undefined> => {
      const workspace = await serverRunWorkspace(store, runId, options);
      const census = censusAfter(based.base, workspace ? await censusOf(workspace, values, sealKey, tally, { epoch }) : { v: 1, files: {} });
      return census ? { json: JSON.stringify(census), sealed } : undefined;
    };
    watch.retry = count;
    return count(watch);
  };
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
export async function recensusRun(store: Pick<Store, "runs" | "settings" | "sealedKeys">, runId: string, values: readonly string[], options: ServerRunWorkspaceOptions & { readonly ms?: number }): Promise<Recensus> {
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
    return censusAfter(based.base, workspace ? await censusOf(workspace, values, sealKey, tally, { epoch: run.epoch }) : { v: 1, files: {} });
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
