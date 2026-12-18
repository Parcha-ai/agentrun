// A journal record read for a view that never shows a call's input whole (a run's GET): each string of a call's input
// longer than four times `keep` bytes comes as its first and last `keep` bytes, the middle left unread, so a run that
// wrote big files through its tools is read in time that follows its calls, not the bytes they wrote. The cut is made on
// the record's UTF-8 text before it is parsed: a long string is found by its quotes (Buffer.indexOf, which does not walk
// it byte by byte in JavaScript) and its middle never becomes a JavaScript string.
//
// Only a call's input is cut (LIGHT_FIELDS: an `agentrun.call.start` entry's `data`, a `pi.tool` task's `input`): a
// message, an answer, a result and every other record read whole. The cut runs before a held value is cut from what it
// shows, so each end kept must hold every held value a whole read would find there:
// - the head: a value that starts inside the widest text a row shows (CAPS.text) must end inside it, for the redactor
//   (key-refusal.ts redacted) to find it whole, as it reads the shown text, the longest value's widest form
//   (held-form.ts widestForm: nine-fold, its characters percent-encoded) and 16 more;
// - the tail: a value split across two strings (timeline.ts argsHeld) needs its part in the first string inside its tail.
// As stored, a value's character takes at most WIDEST_FORM_PER_CHARACTER bytes in any spelling the redactor finds (nine
// percent-encoded, one byte each; seven written as \uXXXX text, its backslash escaped) and a shown character six at most,
// so `keep` is that many bytes for each character of the longest value the read's redactor holds, the widest text shown
// and 16 (lightKeepOf: a run's view sizes it from the run's own cut, each read its own), and a string is cut only
// past four times that: what is not read is at least half of it. A reader that cuts nothing by held values (a run's
// spend) reads with LIGHT_STRING_KEEP, sized for the longest key taken (MAX_KEY).

import { WIDEST_FORM_PER_CHARACTER } from "../../held-form.js";
import { MAX_KEY } from "../../run-key-max.js";
import { CAPS } from "../../timeline/timeline.js";

/** The bytes as stored that hold a character of a held value in its widest spelling, or a shown character, at most: the
 *  redactor's own factor (held-form.ts), so the light read keeps what the redactor reads. */
const STORED_BYTES_PER_CHARACTER = WIDEST_FORM_PER_CHARACTER;

/** What a light read keeps of each end of a cut string, in bytes as stored, when the longest value its reader's redactor
 *  holds is `longest` characters: that value's widest stored form past the widest text a row shows, and 16. */
const keepFor = (longest: number): number => STORED_BYTES_PER_CHARACTER * (longest + CAPS.text + 16);

/** What a reader that cuts nothing by held values (a run's spend) reads of each end of a cut string, in bytes as stored:
 *  sized for the longest key taken. */
export const LIGHT_STRING_KEEP = keepFor(MAX_KEY);
/** A string of a call's input longer than this, in bytes as stored (UTF-8, JSON escapes included), is read cut by a
 *  reader that keeps LIGHT_STRING_KEEP: four times what it keeps of each end. */
export const LIGHT_STRING_MAX = lightMaxOf(LIGHT_STRING_KEEP);

/** The longest string a light read that keeps `keep` bytes of each end reads whole, in bytes as stored. */
export function lightMaxOf(keep: number): number {
  return 4 * keep;
}

/** What a light read keeps of each end of a cut string for a reader whose redactor holds `values` (a run's cut,
 *  run-cut.ts runCutValues), in bytes as stored: sized for the longest of them. Undefined when it holds none: such a
 *  reader reads whole, as one whose values can't be read does. */
export function lightKeepOf(values: readonly string[]): number | undefined {
  if (values.length === 0) return undefined;
  let longest = 0;
  for (const value of values) longest = Math.max(longest, value.length);
  return keepFor(longest);
}

/** The records whose strings may be cut: a record of `kind` whose top-level `key` holds them (a call's input). */
export const LIGHT_FIELDS: readonly { readonly kind: string; readonly key: string }[] = [
  { kind: "agentrun.call.start", key: "data" },
  { kind: "pi.tool", key: "input" },
];

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const U = 0x75;

/** The closing quote of the JSON string whose body starts at `start`. */
function stringEnd(bytes: Buffer, start: number): number {
  for (let at = start; ; ) {
    const quote = bytes.indexOf(QUOTE, at);
    if (quote < 0) throw new SyntaxError("a journal record ends inside a string");
    let slashes = 0;
    for (let k = quote - 1; k >= start && bytes[k] === BACKSLASH; k--) slashes++;
    if (slashes % 2 === 0) return quote;
    at = quote + 1;
  }
}

/** Where an escape (`\x`, `\uXXXX`) or a UTF-8 sequence that holds byte `at` of the string body `[start, end)` begins:
 *  `at` itself when it begins one. */
function sequenceStart(bytes: Buffer, start: number, at: number): number {
  // The nearest backslash before `at` (an escape is at most 6 bytes, and none holds a backslash after its first): `at` is
  // inside an escape only if that backslash begins one (an even run of backslashes before it) that reaches past `at`.
  for (let k = at - 1; k >= Math.max(start, at - 5); k--) {
    if (bytes[k] !== BACKSLASH) continue;
    let before = 0;
    for (let j = k - 1; j >= start && bytes[j] === BACKSLASH; j--) before++;
    if (before % 2 === 0 && k + (bytes[k + 1] === U ? 6 : 2) > at) return k;
    break;
  }
  let k = at;
  while (k > start && (bytes[k]! & 0xc0) === 0x80) k--;
  return k;
}

/** The head's end: at most `at`, never inside an escape or a UTF-8 sequence. */
const headEnd = (bytes: Buffer, start: number, at: number): number => sequenceStart(bytes, start, at);

/** The tail's start: at least `at`, never inside an escape or a UTF-8 sequence. */
function tailStart(bytes: Buffer, start: number, end: number, at: number): number {
  const begins = sequenceStart(bytes, start, at);
  if (begins === at) return at;
  if (bytes[begins] === BACKSLASH) return begins + (bytes[begins + 1] === U ? 6 : 2);
  let k = begins + 1;
  while (k < end && (bytes[k]! & 0xc0) === 0x80) k++;
  return k;
}

/** `raw` (a record as the store keeps it: its JSON text, or that text's UTF-8 bytes) with each string of a call's input
 *  longer than `max` bytes cut to its first and last `keep` bytes, the middle said as `… [n bytes not read] …`. Its JSON
 *  text, ready to parse. A record of no LIGHT_FIELDS kind, or with no such string, is its text unchanged. */
export function lightRecord(raw: string | Uint8Array, keep: number = LIGHT_STRING_KEEP, max: number = lightMaxOf(keep)): string {
  if (typeof raw === "string") {
    if (raw.length * 3 <= max) return raw;
    // Postgres already gave us text. No cut is possible unless a kind occurs as a JSON string. An escape
    // can spell a character of either kind only as a Unicode escape, so let the structural scan decide then.
    if (!raw.includes("\\u") && !LIGHT_FIELDS.some(({ kind }) => raw.includes(`"${kind}"`))) return raw;
  }
  const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes.length <= max) return typeof raw === "string" ? raw : bytes.toString("utf8");
  // One pass over the record's structure, each string stepped over whole: the top-level key each value is under, the
  // record's kind, and each long string below the top level with the top-level key it is under.
  const long: { start: number; end: number; under: string | undefined }[] = [];
  const containers: ("{" | "[")[] = [];
  let keyNext = false;
  let under: string | undefined;
  let kind: string | undefined;
  for (let i = 0; i < bytes.length; ) {
    const c = bytes[i]!;
    if (c === QUOTE) {
      const start = i + 1;
      const end = stringEnd(bytes, start);
      const depth = containers.length;
      if (keyNext && containers[depth - 1] === "{") {
        if (depth === 1) under = JSON.parse(bytes.toString("utf8", i, end + 1)) as string;
        keyNext = false;
      } else if (depth === 1 && under === "kind") kind = JSON.parse(bytes.toString("utf8", i, end + 1)) as string;
      else if (depth > 1 && end - start > max) long.push({ start, end, under });
      i = end + 1;
      continue;
    }
    if (c === 0x7b) (containers.push("{"), (keyNext = true));
    else if (c === 0x5b) (containers.push("["), (keyNext = false));
    else if (c === 0x7d || c === 0x5d) (containers.pop(), (keyNext = false));
    else if (c === 0x2c) keyNext = containers.at(-1) === "{";
    i++;
  }
  const cut = long.filter((each) => LIGHT_FIELDS.some((field) => field.kind === kind && field.key === each.under));
  if (cut.length === 0) return typeof raw === "string" ? raw : bytes.toString("utf8");
  const parts: Buffer[] = [];
  let from = 0;
  for (const { start, end } of cut) {
    const head = headEnd(bytes, start, start + keep);
    const tail = tailStart(bytes, start, end, end - keep);
    parts.push(bytes.subarray(from, head), Buffer.from(`… [${tail - head} bytes not read] …`, "utf8"));
    from = tail;
  }
  parts.push(bytes.subarray(from));
  return Buffer.concat(parts).toString("utf8");
}
