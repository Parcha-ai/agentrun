// What a person said to a run, held for its reads. A person's own words (the run's input, its title, every message sent
// to it after, an imported session's later messages) can hold values no one handed the server: a cloud key, a live API
// key, a password typed in a sentence. The scrubber (secret-cut.ts scrub), the rule the export and the share cut a run
// by, finds them; each value it cuts becomes one of the run's held values (personSaid), folded into the run's one cut
// (run-cut.ts runCutValues). So every read that cuts by that cut (the view, the run list, the Timeline and its live
// pages, the trace, the graph, the export) cuts the person's words and every echo of them (an answer that quotes them, a
// tool preview that prints them) by the one held cut. The scrubber's broad rules never run over anything else a run
// says: only what the person said is read by them. The cut is a read's: the model still gets the message as typed, the
// store keeps it so, and a run made before reads cut.
import { createHash } from "node:crypto";
import { MIN_SECRET } from "./redact/secrets.js";
import { countOf, ScrubFailed } from "./first-read.js";
import { countOffLoop, FIRST_READ_CHARS, FirstReadUnserved } from "./first-read-pool.js";
import { SCRUB_RULES, scrubFailure, ScrubOverBudget } from "./secret-cut.js";
import { logLine } from "./print.js";
import { decodedTimes, VIEW_DEPTH } from "./secret-rules.js";
import { servedSince } from "./store-reads/journal.js";
import type { Command, Store } from "./store/store.js";
import { type EntryLike, isUserEntry } from "./timeline/index.js";

/** What a person's words are cut by, named: the scrubber's rule ids and this cut's own version (up one whenever what is
 *  held of a person's words changes in a way the rule ids don't say). A run list's kept item names it (store-view.ts
 *  listingOverStore), so a list built under another is built again. */
const PERSON_CUT_VERSION = 4;
export const PERSON_CUT = createHash("sha256").update(`${PERSON_CUT_VERSION}\n${SCRUB_RULES.map((rule) => rule.id).join("\n")}`).digest("hex");

/** The scrubber's cuts that are not held of a person's words: a home path's user name, an email, a private address
 *  (`personal`) is no secret, and held it would be cut from every row the run shows. */
const NOT_HELD = new Set(["personal"]);

/** Every string of `value` and every property name in it, in order. */
function stringsOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) stringsOf(item, out);
  else if (value !== null && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) {
      out.push(name);
      stringsOf(item, out);
    }
  }
  return out;
}

/** An input read whole, as JSON: its names beside its values, so a value under a secret's name (`{"password": "<v>"}`)
 *  meets the rule that reads a name and its value. Its strings are read apart too (stringsOf). */
const wholeOf = (input: unknown): string[] => (input !== null && typeof input === "object" ? [JSON.stringify(input)] : []);

/** The person's words a run holds: its launch's input (every string and name in it, and the input whole, wholeOf) and
 *  title, and the words of each message sent to it after (a command's `text`, `said` and `note`: a message, its
 *  person's own words, a declined call's reason). */
export function personTexts(launch: unknown, commands: readonly Pick<Command, "body">[]): string[] {
  const body = launch !== null && typeof launch === "object"
    ? (launch as { input?: unknown; title?: unknown; mission?: { title?: unknown; goal?: unknown } })
    : {};
  const texts = [...stringsOf(body.input), ...wholeOf(body.input)];
  if (typeof body.title === "string") texts.push(body.title);
  if (body.mission && typeof body.mission === "object") {
    if (typeof body.mission.title === "string") texts.push(body.mission.title);
    if (typeof body.mission.goal === "string") texts.push(body.mission.goal);
  }
  for (const command of commands) {
    const said = command.body !== null && typeof command.body === "object" ? (command.body as Record<string, unknown>) : {};
    for (const field of ["text", "said", "note"]) if (typeof said[field] === "string") texts.push(said[field] as string);
  }
  return texts.filter((text) => text.replace(/\s/g, "").length >= MIN_SECRET);
}

/** How a person's text is counted: the scrubber's count mode (a test hands its own). */
type Count = (text: string) => Promise<{ readonly cuts: readonly { readonly kind: string; readonly start: number; readonly end: number }[]; readonly blocked: boolean }>;
/** Each text's count by its SHA-256 (digestOf), the newest COUNTS_KEPT: what is held of a text (saidOf) and whether an
 *  input is clean (cleanOnce) read one count of the same string, so a run's view scrubs each once (a long input took a
 *  second a scrub). Each cut's kind and offsets are kept, never the text; a count that threw is not kept, and a forget
 *  drops them all (forgetPersonText). */
const COUNTS_KEPT = 16;
/** The count of a text shorter than FIRST_READ_CHARS, made inline (first-read.ts countOf; a test sets one that fails). */
export const personCountOf: { inline: Count } = { inline: countOf };
const counts = new Map<string, ReturnType<Count>>();
const counted: Count = (text) => {
  const digest = digestOf(text);
  const kept = counts.get(digest);
  if (kept) return kept;
  // A long text is counted in the first-read worker (first-read-pool.ts), so its count holds no other request; its
  // refusal rejects (FirstReadUnserved), and is never kept, as a count that threw.
  const count = text.length >= FIRST_READ_CHARS ? countOffLoop(text) : personCountOf.inline(text);
  counts.set(digest, count);
  count.catch(() => {
    if (counts.get(digest) === count) counts.delete(digest);
  });
  if (counts.size > COUNTS_KEPT) counts.delete(counts.keys().next().value!);
  return count;
};

/** The person's words an imported session's journal holds past its first prompt (its launch's input): each user
 *  entry's text. An import cuts keys of a known format and the server's own values (import.ts secretCut), never the
 *  scrubber's broad rules, so a later message's `password: <value>` reaches the journal as typed. */
export function importedTexts(entries: readonly { readonly kind: string; readonly model?: readonly unknown[] }[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) {
    if (!isUserEntry(entry as EntryLike)) continue;
    for (const message of entry.model ?? []) {
      const content = (message as { content?: unknown }).content;
      if (typeof content === "string") texts.push(content);
      else if (Array.isArray(content)) for (const part of content) if (typeof part?.text === "string") texts.push(part.text);
    }
  }
  return texts.filter((text) => text.replace(/\s/g, "").length >= MIN_SECRET);
}

/** A cut value as typed and as the scrubber's views read it, JSON's escapes decoded once, twice, up to VIEW_DEPTH times
 *  (secret-rules.ts viewsOf): a value typed with an escape (`"Copper9\"Lumen"`) is said back decoded. */
function spellingsOf(value: string): string[] {
  const spellings = new Set([value]);
  for (let times = 1; times <= VIEW_DEPTH; times++) spellings.add(decodedTimes(value, times).trim());
  return [...spellings];
}

/** The values the scrubber cuts of `text` (count mode: each cut's span of the text, in each spelling, spellingsOf), but
 *  those NOT_HELD and those too short to hold (MIN_SECRET). A count whose cut text would still hold a find (`blocked`:
 *  cut mode fails closed on it) holds the values it found and the whole text: each found value is still cut where it
 *  is quoted alone, and the whole text covers what it couldn't cut.
 *  A count that throws holds nothing in place of its finds, since the text whole would let a value quoted alone through:
 *  a refusal that passes (FirstReadUnserved: the first-read worker's deadline or failure; ScrubOverBudget: the scrub's
 *  time budget) is thrown on as it is, and anything else as ScrubFailed (scrubFailure's words, never the text's). The
 *  run's cut is then not read (run-cut.ts runCutValues), and nothing is kept, so the next read counts it again. */
export async function saidOf(text: string, count: Count = counted): Promise<string[]> {
  personScrubs.count++;
  let found: Awaited<ReturnType<Count>>;
  try {
    found = await count(text);
  } catch (error) {
    if (error instanceof FirstReadUnserved || error instanceof ScrubOverBudget || error instanceof ScrubFailed) throw error;
    throw new ScrubFailed(scrubFailure(error));
  }
  const values = found.cuts.filter((cut) => !NOT_HELD.has(cut.kind)).flatMap((cut) => spellingsOf(text.slice(cut.start, cut.end).trim()));
  const held = [...new Set(values)].filter((value) => value.replace(/\s/g, "").length >= MIN_SECRET);
  return found.blocked ? [...new Set([...held, text])] : held;
}

/** Whether `error` is a count refused for a reason that passes (FirstReadUnserved, ScrubOverBudget): its read is
 *  answered "read it again" (run-cut.ts CutNotReadYet). */
export const passes = (error: unknown): boolean => error instanceof FirstReadUnserved || error instanceof ScrubOverBudget;

/** The scrubber failures this process has said (personScrubFailed), by their words: each said once. */
const saidFailures = new Set<string>();
/** Where a scrubber failure's line goes (stderr; a test sets its own). */
export const personScrubLog = { write: (line: string): void => void process.stderr.write(`agentrun-serve: ${line}\n`) };
/** One error-level line, once a process for each failure's words, that the person scrubber failed: every run whose
 *  person words it can't count is withheld until it can. Never the text. */
export function personScrubFailed(failure: ScrubFailed): void {
  if (saidFailures.has(failure.message)) return;
  saidFailures.add(failure.message);
  personScrubLog.write(logLine(PERSON_SCRUB_FAILED, { level: "error", why: failure.message, line: "the person scrubber failed to count a person's words, so each run whose words it can't count is withheld until it can" }));
}
/** The line's event (personScrubFailed). */
export const PERSON_SCRUB_FAILED = "person_scrub_failed";

// ---------- once per run and message set: a console polls a run's view and its Timeline, and each reads the run's cut.

/** What this process last held of each run's person words, by store and run: the digest of the texts it read (and
 *  PERSON_CUT), what it held of them, and what it held of each text by the text's SHA-256 (`byText`: a new message is the
 *  one text scrubbed, never the run's every word again; no text is kept, only its digest). The newest runs a store, at
 *  most RUNS_KEPT and at most heldBudget bytes of what is held, the oldest dropped first. A run's are dropped when it is
 *  purged or deleted (forgetPersonText), and a read a purge overtook keeps nothing (servedSince). */
type Held = { readonly key: string; readonly values: readonly string[]; readonly byText: ReadonlyMap<string, readonly string[]>; readonly bytes: number };
const heldByStore = new WeakMap<object, Map<string, Held>>();
/** The same of each run's input: whether it is clean (personClean). */
const cleanByStore = new WeakMap<object, Map<string, { readonly key: string; readonly clean: boolean; readonly bytes: number }>>();
const RUNS_KEPT = 1024;
const HELD_BYTES = 8 * 1024 * 1024;
let heldBudget = HELD_BYTES;
/** The bytes a store's kept runs may hold (HELD_BYTES; a test sets fewer), or HELD_BYTES again with none given. */
export function personHeldBudget(bytes = HELD_BYTES): void {
  heldBudget = bytes;
}

/** A text's key in `byText`: its SHA-256, hex. */
const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");
/** What strings cost to keep, in bytes: two a UTF-16 code unit, as a string is held. */
const bytesOf = (strings: Iterable<string>): number => {
  let units = 0;
  for (const text of strings) units += text.length;
  return 2 * units;
};

/** `entry` kept for run `runId` at `at`, the newest; then the oldest dropped until RUNS_KEPT runs and heldBudget bytes at
 *  most are kept (an entry past the budget alone is not kept). */
function keep<T extends { readonly bytes: number }>(byStore: WeakMap<object, Map<string, T>>, at: object, runId: string, entry: T): void {
  let runs = byStore.get(at);
  if (!runs) byStore.set(at, (runs = new Map()));
  runs.delete(runId);
  runs.set(runId, entry);
  let bytes = 0;
  for (const kept of runs.values()) bytes += kept.bytes;
  for (const [oldest, kept] of runs) {
    if (runs.size <= RUNS_KEPT && bytes <= heldBudget) break;
    runs.delete(oldest);
    bytes -= kept.bytes;
  }
}

/** What this process keeps of run `runId`'s person words in `store` (personSaid), for a test: its key, values, byText. */
export const personKept = (store: Keyed, runId: string): Held | undefined => heldByStore.get(keyOf(store))?.get(runId);

/** How many texts (and inputs) the person cut has scrubbed in this process: for a test that a read again scrubs none. */
export const personScrubs = { count: 0 };

type Keyed = Pick<Store, "runs"> & { readonly origin?: object };
/** The memo's key for a store: its origin (a snapshot's is its store's), else its runs. */
const keyOf = (store: Keyed): object => store.origin ?? store.runs;

/** Run `runId`'s person-said values (saidOf over each of `texts`, personTexts, and of what `imported` reads: an imported
 *  run's journal, importedTexts), made once per run and text set, each text scrubbed once (byText); kept only while no
 *  run's text was forgotten since `since` (servedSince, taken before the texts were read). An import's journal is
 *  written once, whole, and never again, so a kept set read with it is read again only when `texts` move. */
export async function personSaid(store: Keyed, runId: string, texts: readonly string[], since: number, imported?: () => Promise<readonly string[]>): Promise<readonly string[]> {
  const key = createHash("sha256").update(PERSON_CUT).update(imported ? "imported\n" : "\n").update(JSON.stringify(texts)).digest("hex");
  const at = keyOf(store);
  const kept = heldByStore.get(at)?.get(runId);
  if (kept?.key === key) return kept.values;
  const byText = new Map<string, readonly string[]>();
  // A count the first-read worker refused throws out of here (FirstReadUnserved, saidOf): nothing is kept.
  for (const text of [...texts, ...((await imported?.()) ?? [])]) {
    const digest = digestOf(text);
    if (byText.has(digest)) continue;
    byText.set(digest, kept?.byText.get(digest) ?? (await saidOf(text)));
  }
  const held = [...new Set([...byText.values()].flat())];
  const bytes = bytesOf([key, ...held, ...byText.keys(), ...[...byText.values()].flat()]);
  if (servedSince(store as Store) === since) keep(heldByStore, at, runId, { key, values: held, byText, bytes });
  return held;
}

/** Which texts each run's kept person-said values (heldByStore) were made of, by store and run: `sig`, what the caller
 *  says moves when they do, and `key`, the kept entry's. A run's launch input and title never change once written, and
 *  its messages are only added (a message's words are never rewritten), so their count and last id say whether its
 *  texts moved without reading them (run-cut.ts runCutValues). At most RUNS_KEPT runs, the oldest dropped first. */
const sigByStore = new WeakMap<object, Map<string, { readonly sig: string; readonly key: string }>>();

/** Run `runId`'s person-said values (personSaid) when its texts are known by `sig`: `texts` is made, and the texts
 *  digested, only when `sig` moved or what was kept under it is gone. */
export async function personSaidBy(store: Keyed, runId: string, sig: string, texts: () => readonly string[], since: number, imported?: () => Promise<readonly string[]>): Promise<readonly string[]> {
  const at = keyOf(store);
  const known = sigByStore.get(at)?.get(runId);
  const kept = heldByStore.get(at)?.get(runId);
  if (known && kept && known.sig === sig && known.key === kept.key) return kept.values;
  const values = await personSaid(store, runId, texts(), since, imported);
  const made = heldByStore.get(at)?.get(runId);
  if (made && made.values === values && servedSince(store as Store) === since) {
    let runs = sigByStore.get(at);
    if (!runs) sigByStore.set(at, (runs = new Map()));
    runs.delete(runId);
    runs.set(runId, { sig, key: made.key });
    if (runs.size > RUNS_KEPT) runs.delete(runs.keys().next().value!);
  }
  return values;
}

/** Run `runId`'s person-said values dropped from what this process keeps of `store`'s (store-view.ts forgetServed),
 *  and every text's count (counted): whether it kept any of the run's. */
export function forgetPersonText(store: Keyed, runId: string): boolean {
  sigByStore.get(keyOf(store))?.delete(runId);
  const said = heldByStore.get(keyOf(store))?.delete(runId) ?? false;
  const clean = cleanByStore.get(keyOf(store))?.delete(runId) ?? false;
  counts.clear();
  return said || clean;
}

/** Whether the scrubber cuts nothing of any string of `input` (a run's input): the view serves the input whole only then,
 *  never an altered copy ("Run again" sends it). A count that throws is thrown on (passes, or ScrubFailed), never read as
 *  clean. */
async function cleanOnce(input: unknown): Promise<boolean> {
  personScrubs.count++;
  for (const text of [...stringsOf(input), ...wholeOf(input)]) {
    let count: Awaited<ReturnType<Count>>;
    try {
      count = await counted(text);
    } catch (error) {
      if (passes(error) || error instanceof ScrubFailed) throw error;
      throw new ScrubFailed(scrubFailure(error));
    }
    if (count.cuts.length > 0 || count.blocked) return false;
  }
  return true;
}

/** Whether run `runId`'s input is clean (cleanOnce), made once per run: a run's input never changes once its launch is
 *  written, so the verdict is kept by run and scrubber (PERSON_CUT), never by the input's text, and a read neither
 *  serializes nor digests the input to find it. Kept only while no run's text was forgotten since `since` (servedSince,
 *  taken before the read began). */
export async function personClean(store: Keyed, runId: string, input: unknown, since: number): Promise<boolean> {
  const key = PERSON_CUT;
  const at = keyOf(store);
  const kept = cleanByStore.get(at)?.get(runId);
  if (kept?.key === key) return kept.clean;
  let clean: boolean;
  try {
    clean = await cleanOnce(input);
  } catch (error) {
    // A count refused (passes) or failed (ScrubFailed): the input is withheld for this read alone, and nothing is kept,
    // so a scrubber that recovers serves it on the next read.
    if (passes(error) || error instanceof ScrubFailed) return false;
    throw error;
  }
  if (servedSince(store as Store) === since) keep(cleanByStore, at, runId, { key, clean, bytes: bytesOf([key]) });
  return clean;
}

/** A title its cap cut (`clipped`: its last character the cap's ellipsis) with the head of a held value the cap split held
 *  back: the held cut finds a value whole, never the head a cap left of it. Any other title as it is. */
export function titleHeadHeld(title: string, clipped: boolean, held: readonly string[]): string {
  if (!clipped || !title.endsWith("…")) return title;
  const body = title.slice(0, -1);
  let longest = 0;
  for (const value of held) {
    for (let n = Math.min(value.length - 1, body.length); n > longest; n--) {
      if (body.endsWith(value.slice(0, n))) {
        longest = n;
        break;
      }
    }
  }
  return longest >= 4 ? `${body.slice(0, body.length - longest)}…` : title;
}
