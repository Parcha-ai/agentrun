// A person's own words as every read shows them: their messages' Timeline rows, a run's title made of its first message,
// its input and a workflow's map items read from it. Each is cut by the scrubber (secret-cut.ts scrub, cut mode), the
// rule the export and the share cut a run by, so a secret-shaped value a person typed (a cloud key, a live API key, a
// password in a sentence) shows on no surface the export would not show it on. The cut is a read's: the model still
// gets the message exactly as typed, the store keeps it so, and a run made before this cut reads cut too. It adds to the
// run's held-value cut (key-refusal.ts, the run's one cut), which a caller makes first, and never takes its place.
import { createHash } from "node:crypto";
import { redactedAnswer } from "./key-refusal.js";
import { REDACTED, SCRUB_RULES, scrub } from "./secret-cut.js";
import { CAPS, type TimelineEvent } from "./timeline/index.js";
import { servedSince } from "./store-reads/journal.js";
import type { Store } from "./store/store.js";

/** What a person's words are cut by, named: the scrubber's rule ids and this cut's own version (up one whenever what a
 *  person's words get cut by changes in a way the rule ids don't say). A run list's kept item names it (store-view.ts
 *  listingOverStore), so a list built under another is built again. */
const PERSON_CUT_VERSION = 1;
export const PERSON_CUT = createHash("sha256").update(`${PERSON_CUT_VERSION}\n${SCRUB_RULES.map((rule) => rule.id).join("\n")}`).digest("hex");

export type PersonCut = {
  /** The run's held values (its one cut): handed to the scrubber, whose final check fails on any it finds again. */
  readonly held: readonly string[];
  /** The text is lines flattened onto one (a run's title, ScrubOptions.flattened). */
  readonly flattened?: boolean;
  /** A cap cut the text: the mark it ended it with (timeline/util.ts cut's "...", a title's "…"). The word the cap split
   *  is held back whole, its mark kept: it may be a key's head that no rule reads as one. */
  readonly capped?: string;
  /** The text is not cut by the held values yet (a map item's label, graph-served.ts): cut by them first, by the rule the
   *  graph cuts a string by (key-refusal.ts redactedAnswer). */
  readonly heldFirst?: boolean;
};

const BLANK = /\s/;
/** A text a cap cut, with the word the cap split held back (its mark kept); any other text as it is. */
function heldBack(text: string, capped: string | undefined): string {
  if (capped === undefined || !text.endsWith(capped)) return text;
  let at = text.length - capped.length;
  while (at > 0 && !BLANK.test(text.charAt(at - 1))) at--;
  return `${text.slice(0, at)}${capped}`;
}

/** The mark the Timeline's cap put at the end of a row's words `text`, cut at `chars` (timeline/util.ts cut), or none. */
const rowCapped = (text: string, chars: number): string | undefined => (text.length === chars && text.endsWith("...") ? "..." : undefined);

/** `text` as a person's words are shown: cut by the scrubber with the run's held values. A scrub that fails (it fails
 *  closed: `ok: false`) shows "[redacted]" in the text's place. */
async function cutOnce(text: string, opts: PersonCut): Promise<string> {
  const read = heldBack(opts.heldFirst ? redactedAnswer(text, opts.held) : text, opts.capped);
  try {
    const result = await scrub(read, { mode: "cut", held: opts.held, ...(opts.flattened ? { flattened: true } : {}) });
    return result.ok ? result.text : REDACTED;
  } catch {
    return REDACTED;
  }
}

/** Whether no string of `value` (a run's input) holds anything the scrubber cuts with the run's held values. A scrub
 *  that throws reads as one that cuts. */
async function cleanOnce(value: unknown, held: readonly string[]): Promise<boolean> {
  if (typeof value === "string") {
    try {
      const counted = await scrub(value, { mode: "count", held });
      return counted.cuts.length === 0 && !counted.blocked;
    } catch {
      return false;
    }
  }
  if (Array.isArray(value)) {
    for (const item of value) if (!(await cleanOnce(item, held))) return false;
    return true;
  }
  if (value !== null && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) if (!(await cleanOnce(name, held)) || !(await cleanOnce(item, held))) return false;
    return true;
  }
  return true;
}

// ---------- once per text: a console polls a run's view and its Timeline, and the scrubber reads each text whole.

/** What this process last made of each run's person texts, by store and run: the key (the held set's digest, how the
 *  text is read, the text) to what it gave. RUNS_KEPT runs a store, the newest; TEXTS_KEPT texts a run. A run's are
 *  dropped when it is purged or deleted (forgetPersonText), and a read a purge overtook keeps nothing (servedSince). */
const madeByStore = new WeakMap<Store, Map<string, Map<string, unknown>>>();
const RUNS_KEPT = 256;
const TEXTS_KEPT = 1024;

const heldKey = (held: readonly string[]): string => createHash("sha256").update(JSON.stringify([...new Set(held)].sort())).digest("hex");

async function once<T>(store: Store, runId: string, key: string, since: number, make: () => Promise<T>): Promise<T> {
  let runs = madeByStore.get(store.origin);
  if (!runs) madeByStore.set(store.origin, (runs = new Map()));
  const kept = runs.get(runId);
  if (kept?.has(key)) {
    const out = kept.get(key) as T;
    // The newest last: a key read again is the most recent.
    kept.delete(key);
    kept.set(key, out);
    return out;
  }
  const out = await make();
  if (servedSince(store) !== since) return out;
  const texts = runs.get(runId) ?? new Map<string, unknown>();
  runs.delete(runId);
  runs.set(runId, texts);
  texts.set(key, out);
  for (const oldest of texts.keys()) {
    if (texts.size <= TEXTS_KEPT) break;
    texts.delete(oldest);
  }
  for (const oldest of runs.keys()) {
    if (runs.size <= RUNS_KEPT) break;
    runs.delete(oldest);
  }
  return out;
}

/** Run `runId`'s person texts dropped from what this process keeps of `store`'s (store-view.ts forgetServed): whether it
 *  kept any. */
export function forgetPersonText(store: Store, runId: string): boolean {
  return madeByStore.get(store.origin)?.delete(runId) ?? false;
}

/** How many scrubs the person cut has made in this process: for a test that a read again makes none. */
export const personScrubs = { count: 0 };

/** `text`, a person's words of run `runId`, as every read shows them (cutOnce), made once per text, held set and reading.
 *  `since`: servedSince(store) taken before the read began. */
export function personText(store: Store, runId: string, text: string, opts: PersonCut, since: number): Promise<string> {
  const key = `text\0${heldKey(opts.held)}\0${opts.flattened ? 1 : 0}${opts.heldFirst ? 1 : 0}\0${opts.capped === undefined ? "-" : `+${opts.capped}`}\0${text}`;
  return once(store, runId, key, since, () => (personScrubs.count++, cutOnce(text, opts)));
}

/** Whether `value`, run `runId`'s input, is served: only when the scrubber cuts nothing of it (cleanOnce), so what "Run
 *  again" sends is never altered and never a value the export would cut. Made once per input and held set. */
export function personClean(store: Store, runId: string, value: unknown, held: readonly string[], since: number): Promise<boolean> {
  const key = `clean\0${heldKey(held)}\0${JSON.stringify(value)}`;
  return once(store, runId, key, since, () => (personScrubs.count++, cleanOnce(value, held)));
}

/** Timeline rows with each person's message row (`user_message`: its summary and its text) cut by personText; every other
 *  row as it is. The caps are the rows' own (CAPS): a row's words cut at its cap hold back the word it split. */
export async function personRows(store: Store, runId: string, rows: readonly TimelineEvent[], held: readonly string[], since: number): Promise<TimelineEvent[]> {
  const out: TimelineEvent[] = [];
  for (const row of rows) {
    if (row.kind !== "user_message") {
      out.push(row);
      continue;
    }
    const summary = row.summary === null ? null : await personText(store, runId, row.summary, { held, capped: rowCapped(row.summary, CAPS.summary) }, since);
    const text = row.text === null ? null : await personText(store, runId, row.text, { held, capped: rowCapped(row.text, CAPS.text) }, since);
    out.push(summary === row.summary && text === row.text ? row : { ...row, summary, text });
  }
  return out;
}
