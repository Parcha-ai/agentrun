// A file of a run whose folder was mounted in its computer (workspace/folder-mounted.ts), checked for the run's held
// values (run-cut.ts runCutValues) as it is read (checkedFile).
//
// - Text of at most RUN_FILE_CUT_MAX bytes is sent cut of each value, as a file a synced folder saves is
//   (held-files.ts heldCuts).
// - Any other file is read whole, SEND_CHUNK at a time, each piece searched with the last bytes before it (heldTail),
//   before a byte of it is sent; one that holds a value is refused (403). What is sent is read again and must be the
//   bytes searched, piece by piece (each piece's SHA-256): a changed file is 503, read again.
// - Once the run's end erased what its caller handed it, the run's census says whether a file, still as counted, held any
//   of it (run-census.ts censusEntry); a file it does not say that of is refused (403), or 503 while the count that
//   follows the end may still say it (countingYet).
// - At most CHECKS_AT_ONCE files are searched at once; the next waits its turn within its own time.
// - A search that fails, or is not done within CHECK_MS, is 503 with Retry-After. It goes on, and the next read finds it.
import { createHash } from "node:crypto";
import { ApiError } from "./errors.js";
import { fileUnderCut, WITHHELD_UNCOUNTED } from "./file-under-cut.js";
import { censusDigest, censusEntry, countingYet, endedFor, fileMac, fileMacOf, HOLDS_MAC, waitingEntry, whileItWorks } from "./run-census.js";
import { type RunCut, underCut } from "./run-cut.js";
import { fileEntry, RUN_FILE_CUT_MAX, SEND_CHUNK, type SentFrom } from "./run-files.js";
import { WITHHELD_SIGN_IN } from "./run-view.js";
import { serveFile } from "./serve-file.js";
import type { Store } from "./store/index.js";
import { type HeldCutAnswer, type HeldCutAsk, heldCutMs, heldTail, wholeAnswer } from "./workspace/held-files.js";
import type { HeldCutReply } from "./workspace/held-cut-worker.js";
import { type Entry, type Workspace, WorkspaceError } from "./workspace/index.js";
import { WorkerPool } from "./worker-pool.js";

/** How long a read waits for its file's check before it is answered 503. */
export const CHECK_MS = 25_000;
/** How long a client waits before it reads such a file again. */
const CHECK_RETRY_MS = 5_000;
/** The most files searched at once: each holds one piece of its file. */
const CHECKS_AT_ONCE = 4;
/** The most searched files whose pieces' hashes are kept, the oldest let go first. */
const CHECKED_KEPT = 512;

const HOLDS = "This file holds, or can't be shown not to hold, a value the run was handed or this server keeps secret, in a place it can't be cut from, so it is not sent.";
/** Why an uncounted file is refused. */
export const UNCOUNTED = "This run was handed secrets of its own, and its end erased them; this file was not counted at that end as it is now (written or changed since, past the count's limits, or the run ended with no count), so it is not sent. Ask the agent to write it again in a new run.";

/** The header a host's own request says it reads this in (`read`), and the answer names such a file in (`not-said`). */
export const EARLIER_TURNS_HEADER = "agentrun-earlier-turns";
const NOT_SAID = "What this run's earlier turns were handed isn't known here, so it can't be looked for in this file. The person whose run it is can open it.";

const COUNTING = "it is still being checked after its run's end";

/** The 503 of a file the turn that works now wrote or changed, which its end may still open. */
const working = (): ApiError => new ApiError("unavailable", "This file is still being checked. Try again in a moment.", { retry_after_ms: CHECK_RETRY_MS }, { "retry-after": String(CHECK_RETRY_MS / 1000) });

/** Whether waiting entry `one` says that something is to be cut from the file, whose MAC is `mac` now. */
const cutAsCounted = (one: NonNullable<ReturnType<typeof waitingEntry>>, mac: string | undefined): boolean => one.cut.length > 0 && (one.mac === mac || one.mac === HOLDS_MAC);

const again = (why: string): ApiError =>
  new ApiError("unavailable", `This file was not checked for the values its run holds (${why}), and it is never sent unchecked: read it again.`, { retry_after_ms: CHECK_RETRY_MS }, { "retry-after": String(CHECK_RETRY_MS / 1000) });

/** What a file's check reads of the store. */
type CheckStore = Pick<Store, "runs"> & Partial<Pick<Store, "settings">>;

/** Throws the 503 of a file still being checked after its run's end (run-census.ts countingYet), and nothing where it isn't. */
export async function unlessCounting(store: CheckStore, runId: string, rel: string, sealKey: Buffer | undefined): Promise<void> {
  const census = sealKey && await store.runs.launchWithCensus(runId).then((row) => row.census, () => null);
  if (sealKey && census && countingYet(census, rel, sealKey, Date.now(), await endedFor(store, runId, census))) throw again(COUNTING);
}

/** What the check needs: the run's cut, and the server's seal key, which its census is read by. The rest a test sets. */
export interface CheckDeps {
  cutValues(runId: string): Promise<RunCut>;
  readonly sealKey: Buffer | undefined;
  /** Whether `bytes` hold one of `values`. */
  readonly search?: typeof searchHeld;
  /** `text` cut of `values` in place, or undefined when it holds one no cut covers. */
  readonly cutHeld?: typeof cutHeldText;
  readonly checkMs?: number;
  /** The run began before marks were written (folder-mounted.ts UNMARKED_BEFORE): a file its census doesn't say anything
   *  of is searched for the values the run holds now and sent, and one a turn counted since holds its own of is not. */
  readonly uncounted?: boolean;
  /** It went on since (folder-mounted.ts "continued"): a file its census can't say everything of is sent only to a reader
   *  that `reads` EARLIER_TURNS_HEADER, and the answer says so. */
  readonly continued?: { readonly reads: boolean };
}

const pool = new WorkerPool<HeldCutAsk, HeldCutAnswer>(serveFile("dist/workspace/held-cut-worker.js"), {
  noun: "check",
  unserved: (why) => new Error(why),
  answer: (reply) => {
    const { id: _id, ...answer } = reply as HeldCutReply;
    return "failed" in answer ? { failed: answer.failed } : { value: answer };
  },
});

/** Whether `bytes` hold one of `values` in any form (redact.ts bytesHold), searched off the event loop. */
export async function searchHeld(bytes: Uint8Array, values: readonly string[]): Promise<boolean> {
  const got = wholeAnswer("holds", await pool.run({ kind: "holds", spec: { base: values, held: [] }, bytes }, heldCutMs(bytes.length)));
  if (got === undefined || !("holds" in got)) throw new Error("no whole answer");
  return got.holds;
}

/** `text` cut of each of `values` (held-files.ts heldCuts), off the event loop, or undefined when no cut covers one. */
async function cutHeldText(text: string, values: readonly string[]): Promise<string | undefined> {
  const got = wholeAnswer("data", await pool.run({ kind: "data", spec: { base: values, held: [] }, data: text }, heldCutMs(text.length)));
  if (got === undefined) throw new Error("no whole answer");
  if ("same" in got) return text;
  return "data" in got && typeof got.data === "string" ? got.data : undefined;
}

/** The searches that wait for a turn, each told when it has one. */
const waiting: (() => void)[] = [];
let searching = 0;

/** `make` once fewer than CHECKS_AT_ONCE run, or a 503 when its turn does not come within `ms`. */
async function inTurn<T>(make: () => Promise<T>, ms: number): Promise<T> {
  if (searching < CHECKS_AT_ONCE) searching++;
  else {
    await new Promise<void>((resolve, reject) => {
      const turn = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { waiting.splice(waiting.indexOf(turn), 1); reject(again("other files are being checked")); }, ms);
      waiting.push(turn);
    });
  }
  try {
    return await make();
  } finally {
    // Its turn is the next one's.
    const next = waiting.shift();
    if (next) next();
    else searching--;
  }
}

/** A file searched whole: the SHA-256 of each of its pieces, or the words it is refused in. */
type Searched = { readonly pieces: readonly string[]; readonly notSaid?: true } | { readonly refused: string };

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("base64");

/** Piece `at` of the file of `size` bytes at `rel`, whole. */
async function pieceOf(workspace: Pick<Workspace, "read">, rel: string, size: number, at: number): Promise<Uint8Array> {
  const offset = at * SEND_CHUNK;
  const length = Math.min(SEND_CHUNK, size - offset);
  const bytes = await workspace.read(rel, { offset, length });
  if (bytes.length !== length) throw again("it changed while it was read");
  return bytes;
}

/** The file of `size` bytes at `rel` read a piece at a time, each searched for `values` with the last bytes before it:
 *  its pieces' hashes, and its MAC when `sealKey` is given; undefined at the first piece that holds one, or once `stop`
 *  says so. With `toEnd`, one that holds a value is read on to its end, for its MAC, and `holds` says so. */
export async function searchFile(workspace: Pick<Workspace, "read">, rel: string, size: number, values: readonly string[], sealKey?: Buffer, search: typeof searchHeld = searchHeld, stop: () => boolean = () => false, toEnd = false): Promise<{ readonly pieces: string[]; readonly mac?: string; readonly holds?: true } | undefined> {
  const pieces: string[] = [];
  const mac = sealKey && fileMacOf(sealKey);
  const tail = heldTail(values);
  let holds = false;
  let before: Uint8Array = new Uint8Array(0);
  for (let at = 0; at * SEND_CHUNK < size; at++) {
    if (stop()) return undefined;
    const bytes = await pieceOf(workspace, rel, size, at);
    const joined = before.length ? Buffer.concat([before, bytes]) : bytes;
    if (!holds && await search(joined, values)) {
      if (!toEnd) return undefined;
      holds = true;
    }
    before = Uint8Array.from(joined.subarray(Math.max(0, joined.length - tail)));
    pieces.push(sha(bytes));
    mac?.update(bytes);
  }
  return { pieces, ...(mac ? { mac: mac.digest("hex") } : {}), ...(holds ? { holds } : {}) };
}

/** Files found to hold nothing, by run, path, size and the cut they were searched under. */
const kept = new Map<string, Searched>();
/** The searches under way, by the same. */
const going = new Map<string, Promise<Searched>>();

/** The file `entry` at `rel` of run `runId` searched under `cut`: as kept, as one under way answers, or anew. */
function searched(store: CheckStore, runId: string, workspace: Workspace, rel: string, entry: Entry, cut: Exclude<RunCut, "unreadable">, deps: CheckDeps): { readonly key: string; readonly answer: Promise<Searched> } {
  const key = JSON.stringify([runId, rel, entry.size, entry.mtimeMs, cut.censusDigest ?? null, deps.uncounted === true, sha(Buffer.from(JSON.stringify(cut.values)))]);
  const had = kept.get(key);
  if (had) return { key, answer: Promise.resolve(had) };
  const under = going.get(key);
  if (under) return { key, answer: under };
  const answer = inTurn(async (): Promise<Searched> => {
    let counted: ReturnType<typeof censusEntry>;
    let waiting: ReturnType<typeof waitingEntry>;
    let atWork: ReturnType<typeof waitingEntry>;
    if (cut.censusDigest !== undefined) {
      const census = await store.runs.launchWithCensus(runId).then((row) => row.census, () => null);
      const ended = census === null ? undefined : await endedFor(store, runId, census);
      counted = census !== null && deps.sealKey && censusDigest(census) === cut.censusDigest ? censusEntry(census, rel, deps.sealKey, ended) : undefined;
      if (counted === undefined && deps.uncounted && census !== null && deps.sealKey) waiting = waitingEntry(census, rel, deps.sealKey);
      if (counted === undefined && !deps.uncounted && census !== null && deps.sealKey && countingYet(census, rel, deps.sealKey, Date.now(), ended)) throw again(COUNTING);
      if (counted === undefined && !deps.uncounted) {
        const now = deps.sealKey && await whileItWorks(store, runId, deps.sealKey, cut.values);
        if (now === "waits") throw working();
        if (now === undefined) return { refused: UNCOUNTED };
        atWork = waitingEntry(census!, rel, deps.sealKey!);
      }
    }
    const found = await searchFile(workspace, rel, entry.size, cut.values, (counted ?? waiting ?? atWork) && deps.sealKey, deps.search);
    if (found === undefined) return { refused: HOLDS };
    if (atWork && cutAsCounted(atWork, found.mac)) throw working();
    const said = counted ?? waiting;
    if (said && said.cut === "whole" && said.mac === HOLDS_MAC) return { refused: HOLDS };
    if (waiting && waiting.mac === found.mac && waiting.cut.length > 0) return { refused: HOLDS };
    const asCounted = counted !== undefined && counted.mac === found.mac;
    if (counted && !asCounted && !deps.uncounted) {
      // Changed since it was counted: by the turn that works now, it is read as one that turn wrote.
      const now = deps.sealKey && await whileItWorks(store, runId, deps.sealKey, cut.values);
      if (now === "waits") throw working();
      if (now === undefined) return { refused: UNCOUNTED };
    }
    if (counted && asCounted && !(Array.isArray(counted.cut) && counted.cut.length === 0)) return { refused: HOLDS };
    const clear: Searched = { pieces: found.pieces, ...(cut.censusDigest !== undefined && !asCounted ? { notSaid: true } : {}) };
    kept.set(key, clear);
    for (const [old] of kept) {
      if (kept.size <= CHECKED_KEPT) break;
      kept.delete(old);
    }
    return clear;
  }, deps.checkMs ?? CHECK_MS).finally(() => going.delete(key));
  going.set(key, answer);
  return { key, answer };
}

/** `make` within `ms`, else 503; anything it throws that is not an answer or the folder's own error is 503 too. */
async function inTime<T>(make: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([make, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(again(`the check did not finish within ${ms} ms`)), ms)))]);
  } catch (error) {
    if (error instanceof ApiError || error instanceof WorkspaceError) throw error;
    throw again("the check failed");
  } finally {
    clearTimeout(timer);
  }
}

/** File `rel` of run `runId`'s mounted folder `workspace` as it may be sent (run-files.ts sendFile reads it as it reads a
 *  Workspace): checked as this file's header says, before anything of it is answered. */
export async function checkedFile(store: CheckStore, runId: string, workspace: Workspace, rel: string, deps: CheckDeps): Promise<SentFrom> {
  const entry = await fileEntry(workspace, rel);
  const sent = (size: number, read: Workspace["read"]): SentFrom => ({ list: (dir) => workspace.list(dir), fileEntry: async () => entry && { ...entry, size }, read });
  if (!entry || entry.unreadable) return sent(0, () => Promise.reject(new WorkspaceError("NOT_FOUND", "no such file")));
  const readCut = () => deps.cutValues(runId);
  /** `file`, which the census can't say everything of. */
  const unsaid = (file: SentFrom): SentFrom => {
    if (!deps.continued) return file;
    if (!deps.continued.reads) throw new ApiError("forbidden", NOT_SAID);
    return { ...file, headers: { [EARLIER_TURNS_HEADER]: "not-said" } };
  };
  const { size } = entry;

  const whole = async (): Promise<SentFrom | undefined> => {
    const bytes = size === 0 ? new Uint8Array(0) : await pieceOf(workspace, rel, size, 0);
    let refused = false;
    const under = (cut: typeof readCut) => fileUnderCut(store, runId, { rel, bytes }, deps.sealKey, cut, async (text, values, spans = []) => {
      let at = 0;
      let out = "";
      for (const [from, to] of spans) {
        out += `${text.slice(at, from)}[redacted]`;
        at = to;
      }
      const cut = await (deps.cutHeld ?? cutHeldText)(out + text.slice(at), values);
      refused = cut === undefined;
      return cut ?? "";
    });
    let shown = await under(readCut);
    let notSaid = false;
    if (deps.uncounted && "withheld" in shown && shown.withheld === WITHHELD_UNCOUNTED) {
      notSaid = true;
      // What the turn that wrote it was handed is counted, though what earlier ones were is not known: not sent when it holds that.
      const census = deps.sealKey && await store.runs.launchWithCensus(runId).then((row) => row.census, () => null);
      const waiting = census && deps.sealKey ? waitingEntry(census, rel, deps.sealKey) : undefined;
      if (waiting && waiting.cut.length > 0 && waiting.mac === fileMac(deps.sealKey!, bytes)) throw new ApiError("forbidden", HOLDS);
      shown = await under(async () => {
        const cut = await readCut();
        return cut === "unreadable" ? cut : { values: cut.values };
      });
    }
    if ("notText" in shown) return undefined;
    if ("withheld" in shown && shown.withheld === WITHHELD_UNCOUNTED) {
      await unlessCounting(store, runId, rel, deps.sealKey);
      let now: Awaited<ReturnType<typeof whileItWorks>>;
      const values = async () => {
        const cut = await readCut();
        if (cut === "unreadable") return cut;
        now = deps.sealKey && await whileItWorks(store, runId, deps.sealKey, cut.values);
        return { values: cut.values };
      };
      const searched = await under(values);
      if (now === "waits") throw working();
      if (now === "clear") {
        // The turn that wrote it was handed what this one can't name: its end cuts that as it was counted.
        const { census } = await store.runs.launchWithCensus(runId);
        const waiting = census === null ? undefined : waitingEntry(census, rel, deps.sealKey!);
        if (waiting && cutAsCounted(waiting, fileMac(deps.sealKey!, bytes))) throw working();
        shown = searched;
      }
      if ("notText" in shown) return undefined;
    }
    if ("withheld" in shown) throw new ApiError("forbidden", shown.withheld === WITHHELD_SIGN_IN ? WITHHELD_SIGN_IN : UNCOUNTED);
    if (refused) throw new ApiError("forbidden", HOLDS);
    const body = shown.cut ? Buffer.from(shown.text) : bytes;
    const file = sent(body.length, async (_path, range) => body.subarray(range?.offset ?? 0, range?.length === undefined ? undefined : (range.offset ?? 0) + range.length));
    return notSaid ? unsaid(file) : file;
  };

  const inPieces = async (): Promise<SentFrom> => {
    let key = "";
    const answer = await underCut(readCut, async (cut): Promise<Searched> => {
      if (cut === "unreadable") return { refused: WITHHELD_SIGN_IN };
      const asked = searched(store, runId, workspace, rel, entry, cut, deps);
      key = asked.key;
      return asked.answer;
    });
    if ("refused" in answer) throw new ApiError("forbidden", answer.refused);
    // One piece is kept between reads: a range's or a slow reader's next read is often in it.
    let last: { readonly at: number; readonly bytes: Uint8Array } | undefined;
    const file = sent(size, async (_path, range) => {
      const offset = range?.offset ?? 0;
      const at = Math.floor(offset / SEND_CHUNK);
      if (last?.at !== at) {
        const bytes = await pieceOf(workspace, rel, size, at);
        if (sha(bytes) !== answer.pieces[at]) {
          kept.delete(key);
          throw again("it changed after it was checked");
        }
        last = { at, bytes };
      }
      const from = offset - at * SEND_CHUNK;
      return last.bytes.subarray(from, range?.length === undefined ? undefined : from + range.length);
    });
    return answer.notSaid ? unsaid(file) : file;
  };

  const check = async (): Promise<SentFrom> => (size <= RUN_FILE_CUT_MAX ? await whole() : undefined) ?? inPieces();
  return inTime(check(), deps.checkMs ?? CHECK_MS).catch((error: unknown) => {
    // The folder's own error is sendFile's to answer, as at any read of it.
    if (error instanceof WorkspaceError) return sent(size, () => Promise.reject(error));
    throw error;
  });
}
