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
import { MIN_SECRET } from "./learn/secrets.js";
import { SCRUB_RULES, scrub } from "./secret-cut.js";
import { decodedTimes, VIEW_DEPTH } from "./secret-rules.js";
import { servedSince } from "./store-reads/journal.js";
import type { Command, Store } from "./store/store.js";
import { type EntryLike, isUserEntry } from "./timeline/index.js";

/** What a person's words are cut by, named: the scrubber's rule ids and this cut's own version (up one whenever what is
 *  held of a person's words changes in a way the rule ids don't say). A run list's kept item names it (store-view.ts
 *  listingOverStore), so a list built under another is built again. */
const PERSON_CUT_VERSION = 1;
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
  const body = launch !== null && typeof launch === "object" ? (launch as { input?: unknown; title?: unknown }) : {};
  const texts = [...stringsOf(body.input), ...wholeOf(body.input)];
  if (typeof body.title === "string") texts.push(body.title);
  for (const command of commands) {
    const said = command.body !== null && typeof command.body === "object" ? (command.body as Record<string, unknown>) : {};
    for (const field of ["text", "said", "note"]) if (typeof said[field] === "string") texts.push(said[field] as string);
  }
  return texts.filter((text) => text.replace(/\s/g, "").length >= MIN_SECRET);
}

/** How a person's text is counted: the scrubber's count mode (a test hands its own). */
type Count = (text: string) => Promise<{ readonly cuts: readonly { readonly kind: string; readonly start: number; readonly end: number }[]; readonly blocked: boolean }>;
const counted: Count = (text) => scrub(text, { mode: "count" });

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
 *  those NOT_HELD and those too short to hold (MIN_SECRET). A scrub that throws, or whose cut text would still hold a
 *  find (`blocked`: cut mode fails closed on it), holds the whole text: it fails closed as the export does. */
export async function saidOf(text: string, count: Count = counted): Promise<string[]> {
  personScrubs.count++;
  let found: Awaited<ReturnType<Count>>;
  try {
    found = await count(text);
  } catch {
    return [text];
  }
  if (found.blocked) return [text];
  const values = found.cuts.filter((cut) => !NOT_HELD.has(cut.kind)).flatMap((cut) => spellingsOf(text.slice(cut.start, cut.end).trim()));
  return [...new Set(values)].filter((value) => value.replace(/\s/g, "").length >= MIN_SECRET);
}

// ---------- once per run and message set: a console polls a run's view and its Timeline, and each reads the run's cut.

/** What this process last held of each run's person words, by store and run: the digest of the texts it read (and
 *  PERSON_CUT), what it held of them, and what it held of each text (`byText`: a new message is the one text scrubbed,
 *  never the run's every word again). RUNS_KEPT runs a store, the newest. A run's are dropped when it is purged or
 *  deleted (forgetPersonText), and a read a purge overtook keeps nothing (servedSince). */
type Held = { readonly key: string; readonly values: readonly string[]; readonly byText: ReadonlyMap<string, readonly string[]> };
const heldByStore = new WeakMap<object, Map<string, Held>>();
/** The same of each run's input: whether it is clean (personClean). */
const cleanByStore = new WeakMap<object, Map<string, { readonly key: string; readonly clean: boolean }>>();
const RUNS_KEPT = 1024;

/** `entry` kept for run `runId` at `at`, the newest, RUNS_KEPT runs at most. */
function keep<T>(byStore: WeakMap<object, Map<string, T>>, at: object, runId: string, entry: T): void {
  let runs = byStore.get(at);
  if (!runs) byStore.set(at, (runs = new Map()));
  runs.delete(runId);
  runs.set(runId, entry);
  for (const oldest of runs.keys()) {
    if (runs.size <= RUNS_KEPT) break;
    runs.delete(oldest);
  }
}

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
  for (const text of [...texts, ...((await imported?.()) ?? [])]) if (!byText.has(text)) byText.set(text, kept?.byText.get(text) ?? (await saidOf(text)));
  const held = [...new Set([...byText.values()].flat())];
  if (servedSince(store as Store) === since) keep(heldByStore, at, runId, { key, values: held, byText });
  return held;
}

/** Run `runId`'s person-said values dropped from what this process keeps of `store`'s (store-view.ts forgetServed):
 *  whether it kept any. */
export function forgetPersonText(store: Keyed, runId: string): boolean {
  const said = heldByStore.get(keyOf(store))?.delete(runId) ?? false;
  const clean = cleanByStore.get(keyOf(store))?.delete(runId) ?? false;
  return said || clean;
}

/** Whether the scrubber cuts nothing of any string of `input` (a run's input): the view serves the input whole only then,
 *  never an altered copy ("Run again" sends it). A scrub that throws reads as one that cuts. */
async function cleanOnce(input: unknown): Promise<boolean> {
  personScrubs.count++;
  for (const text of [...stringsOf(input), ...wholeOf(input)]) {
    try {
      const counted = await scrub(text, { mode: "count" });
      if (counted.cuts.length > 0 || counted.blocked) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Whether run `runId`'s input is clean (cleanOnce), made once per run and input; kept only while no run's text was
 *  forgotten since `since` (servedSince, taken before the read began). */
export async function personClean(store: Keyed, runId: string, input: unknown, since: number): Promise<boolean> {
  const key = createHash("sha256").update(PERSON_CUT).update(JSON.stringify(input) ?? "").digest("hex");
  const at = keyOf(store);
  const kept = cleanByStore.get(at)?.get(runId);
  if (kept?.key === key) return kept.clean;
  const clean = await cleanOnce(input);
  if (servedSince(store as Store) === since) keep(cleanByStore, at, runId, { key, clean });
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
