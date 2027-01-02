// The runner's one redactor (the secrets decision's rule three: no log, journal entry or export carries a secret value).
// A thrown error's text reaches a run's row and its journal end (runner.ts endRun and a loop it cannot make, the adapter
// loop's failed end), the runner's events, and the model route's error text that pi records. Each passes through the one
// function made here, which puts "[redacted]" in place of every secret value the runner holds, in every form a value
// can take in text (redact/answer.ts redactedAnswer: as written, JSON-escaped, base64, hex and percent-encoded).
import { isUtf8 } from "node:buffer";
import { widestForm } from "../held-form.js";
import { heldNumber, redactedAnswer } from "../redact/answer.js";
import { heldNeedles, MIN_SECRET, redactSecrets, valueMatcher } from "../redact/secrets.js";
import { cutAt, maybeIn, merged } from "../redact/match.js";
import { heldSpans } from "../secret-rules.js";
import { handedSecret, hostSecrets, keptSecrets, offeredHostSecrets, SECRET_NAMES } from "../secrets.js";
import { planOf } from "../chatgpt-plan-of.js";
import type { CutSpan } from "@parcha/agentrun-kernel";
import { BLOB_RECORD } from "@parcha/agentrun-kernel/kernel";
import { ClaimRefused } from "./claim-refused.js";
import { ROLLOUT } from "./pane-rollout.js";

/** Text with every secret value the redactor holds cut out. `heldValues()`, when the redactor knows them: every value it
 *  cuts, for the live ticker alone (live-ticker.ts), which must cut what is not whole text (a value still streaming, whose
 *  tail is held back; a number; an object's names). A redactor without it cuts text only. The values are raw secrets: only
 *  ever a function's answer, never a field, and the function itself is not enumerable (withHeldValues), so a redactor or
 *  anything holding one that is logged, put on a run or serialized shows none of them. */
export type Redact = ((text: string) => string) & { readonly heldValues?: () => readonly string[]; readonly offered?: () => readonly string[] };

/** `cut` answering `heldValues()`, the function defined not enumerable: JSON.stringify and util.inspect of the redactor,
 *  or of an object holding it, show no value it holds. */
function withHeldValues(cut: (text: string) => string, heldValues: () => readonly string[]): Redact {
  return Object.defineProperty(cut, "heldValues", { value: heldValues, enumerable: false });
}

/** `cut` answering `offered()`: each value it was handed that it can cut (MIN_SECRET long or more, whitespace aside), read
 *  apart from what it keeps, so mustSeed can tell one it was handed and does not hold. Not enumerable, as heldValues. */
function withOffered<R extends Redact>(cut: R, offered: () => readonly string[]): R {
  return Object.defineProperty(cut, "offered", { value: offered, enumerable: false });
}

/** What leaves text as it is, for a caller that asks for no cut by name. */
export const keepText: Redact = withHeldValues((text) => text, () => []);

/** Whether a redactor can cut `value`: one shorter than MIN_SECRET, whitespace aside, matches too much text by chance (a
 *  placeholder such as `none` for a gateway that takes no key), and is never held. */
const cuttable = (value: string): boolean => value.replace(/\s+/g, "").length >= MIN_SECRET;

/** Every secret value `env` holds for the runner: the server's held secrets, the MCP credentials and every key-, token-,
 *  secret- or password-named value (secrets.ts hostSecrets), and the value `env` itself gives each launcher name (a
 *  runner's key comes in its env, which hostSecrets reads only for names off the launcher's list), with any `extra` a
 *  caller holds, and each OTLP header value. One shorter than MIN_SECRET, whitespace aside, matches too much text by
 *  chance and is left out, an OTLP header value's too (secrets.ts keptSecrets); the tracer's own lines cut a short
 *  header value as well (secrets.ts otlpHeaderCut). */
export function runnerSecrets(env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] {
  const own = SECRET_NAMES.map((name) => env[name] ?? "");
  return keptSecrets([...hostSecrets(env), ...own, ...extra], env);
}

/** Every secret value `env` holds for the runner as runnerSecrets reads them, each one shorter than MIN_SECRET among
 *  them (whitespace alone is none): what the runner's redactor is offered, which leaves the short ones out. */
export function offeredSecrets(env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] {
  return offeredHostSecrets(env, [...SECRET_NAMES.map((name) => env[name] ?? ""), ...extra]);
}

const NONE: readonly string[] = [];

/** `text` cut by secret shapes alone, where no value is held. One that holds no shape is itself, read whole: an answer's
 *  read in pieces (redactedAnswer) withholds a long run it finds no place to cut, an image's base64 say, for a held
 *  value that may be split there, and here is none. One that holds a shape is cut as it is beside a held value. */
export const shapesCut = (text: string): string => (!text || redactSecrets(text, NONE, Number.POSITIVE_INFINITY) === text ? text : redactedAnswer(text, NONE));

/** The redactor over `values`: each one, in every form, replaced with "[redacted]"; one shorter than MIN_SECRET,
 *  whitespace aside, is left out. Secret-shaped text is replaced too, whatever `values` holds: with none, by its shape
 *  alone. `offered`: each one it can cut, read apart from what it keeps (mustSeed). */
export function secretRedactor(values: readonly string[]): Redact {
  const kept = [...new Set(values.filter(cuttable))];
  const offered = [...new Set(values.filter(cuttable))];
  return withOffered(withHeldValues((text) => (kept.length ? redactedAnswer(text, kept) : shapesCut(text)), () => kept), () => offered);
}

/** The redactor over every secret this process's environment holds (offeredSecrets): a runner's default when it is
 *  handed none, so a runner started with none still cuts the keys it was started with. The one place the runner's
 *  redactor reads the environment; runner.ts reads no environment or argv itself. */
export const processSecretRedactor = (): Redact => secretRedactor(offeredSecrets(process.env));

/** The words a claim is refused in when the runner's redactor does not hold a secret it was handed (mustSeed). */
export const UNSEEDED_WORDS = "This run did not start: the runner was handed a secret its redactor does not hold, so the redactor would not cut it from the run's model requests and records. Restart the runner; if this goes on, report it.";

/** A throw (ClaimRefused, in UNSEEDED_WORDS) when `redact` was handed a value it can cut (8 characters or more,
 *  `offered`) and does not hold it: a runner never runs a claim with a redactor that lost a secret on its way in. A value
 *  shorter than that is never cut by any redactor (a placeholder such as `AGENT_MODEL_API_KEY=none` for a gateway that
 *  takes no key), so a runner handed only such values runs its claims with nothing to cut; a server that more than one
 *  caller reaches refuses to start with one instead. A redactor that knows neither its values nor what it was handed (a
 *  caller's own) is its caller's to vouch for. */
export function mustSeed(redact: Redact): void {
  const values = redact.heldValues?.();
  if (values === undefined) return;
  const held = new Set(values);
  if ((redact.offered?.() ?? []).some((value) => !held.has(value))) throw new ClaimRefused(UNSEEDED_WORDS);
}

/** The cut of a run's model requests (ModelPort.cutRequest): `text` with every place a value `redact` holds stands, in
 *  each form its held rule finds in place (secret-rules.ts heldSpans: as written, JSON-escaped, base64 and base64url at
 *  each offset, percent-encoded, hex, folded, split by one run of blanks), put as "[redacted]", and the rest of the text
 *  as it was, so a request stays the request it was (an image's base64, a tool's arguments) less the secrets in it. A
 *  text that still holds a held value after those cuts, in a form no cut in place covers (a value some of whose letters
 *  are percent-encoded, as a URL may carry it: valueMatcher reads it decoded), is put as "[redacted]" whole, as the
 *  answer redactor puts a text it cannot cut. So is a text whose decodings hold one, read with the same matcher
 *  (decodedReads: percent and base64 decoded again and again, a value percent-encoded four times, base64 of a form the
 *  matcher reads), and a text it does not read at all, at once: one with more than PERCENT_CAP percent escapes, or whose
 *  decodings come to more than READ_BUDGET characters. Its forms are found again only when the values change (a claim
 *  holds more). With `left: "throw"`, a text it would put as "[redacted]" whole throws HeldLeft instead (a file,
 *  refused rather than replaced). A redactor that does not know its values cuts `text` with itself, whole (with `left:
 *  "throw"`, a text it changes throws HeldLeft). `keep: false` keeps no cut (a file's text, cut once as it is written).
 *  `readBudget`: how many characters of decodings a text of a given length is read for (READ_BUDGET unless given; a
 *  file's is fileReadBudget, which grows with it). */
export function requestCut(redact: Redact, options: { readonly keep?: boolean; readonly left?: "redact" | "throw"; readonly readBudget?: (length: number) => number } = {}): (text: string) => string {
  const keep = options.keep !== false;
  const throws = options.left === "throw";
  const budgetOf = options.readBudget ?? (() => READ_BUDGET);
  let values: readonly string[] = [];
  let shortest = Infinity;
  let left: (text: string) => boolean = () => false;
  /** Each text of CUT_KEPT_MIN characters or more cut since the values last changed, and its cut: a conversation's
   *  every request carries its history again, which is cut once. At most CUT_KEPT_CHARS characters of texts, the
   *  oldest let go first. */
  const kept = new Map<string, string>();
  let keptChars = 0;
  const ready = (now: readonly string[]): void => {
    if (now.length === values.length && now.every((value, at) => value === values[at])) return;
    const held = [...now];
    kept.clear();
    keptChars = 0;
    const needles = heldNeedles(held);
    left = valueMatcher(held);
    shortest = shortestForm(needles);
    // Last: values that could not be made ready are made again for the next text, never taken as ready.
    values = held;
  };
  return (text) => {
    if (!text) return text;
    const now = redact.heldValues?.();
    if (now === undefined) {
      const whole = redact(text);
      if (throws && whole !== text) throw new HeldLeft();
      return whole;
    }
    ready(now);
    if (values.length === 0 || text.length < shortest) return text;
    const known = kept.get(text);
    if (known !== undefined) return known;
    const cut = cutOf(text, values, left, binaryMinOf(shortest), budgetOf(text.length));
    if (cut === undefined && throws) throw new HeldLeft();
    const out = cut ?? "[redacted]";
    if (keep && text.length >= CUT_KEPT_MIN && text.length <= CUT_KEPT_CHARS) {
      kept.set(text, out);
      keptChars += text.length;
      for (const [old] of kept) {
        if (keptChars <= CUT_KEPT_CHARS) break;
        kept.delete(old);
        keptChars -= old.length;
      }
    }
    return out;
  };
}

/** `text` as requestCut sends it, over `values` and their whole-text matcher `left`: undefined (sent as "[redacted]"
 *  whole, or refused) when it holds more percent escapes than PERCENT_CAP (read before anything else, so a text of
 *  millions is never read), when a held value stands in it after its in-place cuts, when a decoding of it holds one
 *  (decodedReads, each read with `left`), or when its decodings come to more than `budget` characters; else its
 *  in-place cut. `binaryMin`: the shortest printable run read from decoded binary bytes (decodedReads). */
function cutOf(text: string, values: readonly string[], left: (text: string) => boolean, binaryMin: number, budget: number): string | undefined {
  if (escapesOver(text, PERCENT_CAP)) return undefined;
  const spans = merged(heldSpans(text, values));
  const cut = spans.length ? cutAt(text, spans) : text;
  if (left(cut)) return undefined;
  const reads = decodedReads(cut, budget, binaryMin);
  return reads === undefined || reads.some(left) ? undefined : cut;
}

/** The finder a tool result's cut asks (SessionIO.crosses): the span of `text` covering place `at` that a value `redact`
 *  holds stands in, so the cut can move off it. It reads a window of widestForm of those values each side of `at`, never
 *  the whole text. A form cut in place (heldSpans) is named by its own span. A form only requestCut's whole-text readers
 *  see (valueMatcher, decodedReads) has no span, so the window itself is named when one stands in it; "unread" when the
 *  window's decodings come to more than READ_BUDGET. A redactor that does not know its values names nothing. */
export function heldCrossing(redact: Redact): CutSpan {
  let values: readonly string[] = [];
  let wide = 0;
  let binaryMin = BINARY_PIECE_MIN;
  let left: (text: string) => boolean = () => false;
  const ready = (now: readonly string[]): void => {
    if (now.length === values.length && now.every((value, at) => value === values[at])) return;
    const held = [...now];
    wide = widestForm(held);
    binaryMin = binaryMinOf(shortestForm(heldNeedles(held)));
    left = valueMatcher(held);
    // Last, as requestCut's: values that could not be made ready are made again for the next place asked.
    values = held;
  };
  return (text, at) => {
    // Asked each time: a value can join while the run goes on.
    ready(redact.heldValues?.() ?? []);
    if (values.length === 0) return undefined;
    const from = Math.max(0, at - wide);
    const window = text.slice(from, at + wide);
    const spans = merged(heldSpans(window, values));
    const span = spans.find(([start, end]) => from + start < at && at < from + end);
    if (span) return [from + span[0], from + span[1]];
    const rest = spans.length ? cutAt(window, spans) : window;
    const reads = left(rest) ? [rest] : decodedReads(rest, READ_BUDGET, binaryMin);
    if (reads === undefined) return "unread";
    return reads.some(left) ? [from, from + window.length] : undefined;
  };
}

/** The most percent escapes requestCut reads in one text: the whole-text matcher reads each one decoded (~2.5 s for a
 *  million), so a text with more is sent as "[redacted]" whole, unread. */
export const PERCENT_CAP = 262_144;
/** The most characters of decodings requestCut reads for one text (decodedReads): past it the text is "[redacted]". */
export const READ_BUDGET = 1_000_000;
/** The characters of decodings a file of `length` characters is read for (requestCut's readBudget, bytesHold): READ_BUDGET
 *  and eight times its length. A file is a whole text, often far longer than a request's strings, and one percent escape
 *  makes its percent decoding as long as itself, so a fixed budget would refuse every long file that holds one. Plain
 *  decodings come to a few times a text's length at most; only decodings nested again and again (an escape's `%`
 *  escaped as `%25` over and over) come to more, and such a file is refused. */
export const fileReadBudget = (length: number): number => READ_BUDGET + 8 * length;
/** The shortest piece of decoded text read: a held value is MIN_SECRET characters or more in every form. */
const PIECE_MIN = MIN_SECRET;
/** The shortest run of printable ASCII read from decoded binary bytes when every form of every held value is this long or
 *  longer: random bytes (an image's) seldom hold one. When a held value has a shorter form (one of 8 to 15 characters as
 *  written, its 12-character base64), requestCut reads from that form's length, never below PIECE_MIN: a run shorter
 *  than every form holds none, and its decodings are shorter still, so no form between unprintable bytes goes unread.
 *  Random bytes then give ~110,000 characters of 8-byte runs from a 5 MiB image's 4 alignments, about a second of
 *  matching on top of the image's ~3 s cut; held values whose forms are all 16 or longer cost nothing more. */
const BINARY_PIECE_MIN = 16;
/** The length of the shortest form of held values (heldNeedles: as written, encoded, hex, case-folded). */
const shortestForm = (needles: ReturnType<typeof heldNeedles>): number =>
  Math.min(...[...needles.forms, ...needles.hexes, ...needles.folds].filter(Boolean).map((form) => form.length));
/** The shortest printable run read from decoded binary bytes when held values' shortest form is `shortest` long:
 *  BINARY_PIECE_MIN, or that form's length where it is shorter, never below PIECE_MIN (requestCut, bytesHold). */
const binaryMinOf = (shortest: number): number => Math.max(PIECE_MIN, Math.min(BINARY_PIECE_MIN, shortest));
/** The shortest run a base64 or base64url decoder reads (12 characters: 9 bytes). */
const BASE64_MIN = 12;

/** Whether `text` holds more than `cap` percent escapes ("%" and two hex digits), counted until it does. */
function escapesOver(text: string, cap: number): boolean {
  let count = 0;
  for (let at = text.indexOf("%"); at !== -1; at = text.indexOf("%", at + 1)) {
    if (hexDigit(text.charCodeAt(at + 1)) >= 0 && hexDigit(text.charCodeAt(at + 2)) >= 0 && ++count > cap) return true;
  }
  return false;
}

/** A hex digit's value, or -1 (NaN, past a text's end, too). */
function hexDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

/** A character a base64 or base64url decoder reads. */
const base64Char = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 43 || code === 47 || code === 45 || code === 95;

/** `text` with each run of percent-encoded bytes decoded: as UTF-8 when it is, else its runs of printable ASCII on lines
 *  of their own (asciiRuns); undefined when it holds none. Found by a scan, not a regular expression, so a text of any
 *  length is read. */
function percentDecoded(text: string): string | undefined {
  const parts: string[] = [];
  let from = 0;
  for (let at = text.indexOf("%"); at !== -1; ) {
    const bytes: number[] = [];
    let end = at;
    for (;;) {
      if (text.charCodeAt(end) !== 37) break;
      const high = hexDigit(text.charCodeAt(end + 1));
      const low = hexDigit(text.charCodeAt(end + 2));
      if (high < 0 || low < 0) break;
      bytes.push(high * 16 + low);
      end += 3;
    }
    if (bytes.length) {
      const run = Buffer.from(bytes);
      parts.push(text.slice(from, at), isUtf8(run) ? run.toString("utf8") : `\n${asciiRuns(run, PIECE_MIN)}\n`);
      from = end;
    }
    at = text.indexOf("%", Math.max(end, at + 1));
  }
  if (!parts.length) return undefined;
  parts.push(text.slice(from));
  return parts.join("");
}

/** Each run of `text` a base64 or base64url decoder reads (BASE64_MIN characters or more; a run wrapped onto lines, as
 *  MIME and PEM write one, is one run), decoded at each of its 4 alignments, since a run glued to a path or a word
 *  (`/files/<base64>`, `Bearer<base64>`) starts off its own; of each decoding, its text alone (readable). Undefined when
 *  `text` holds no run. Found by a scan, not a regular expression, so a run of any length (an image's) is read.
 *  `binaryMin`: the shortest printable run read from decoded binary bytes (readable). */
function base64Decoded(text: string, binaryMin: number): string | undefined {
  const out: string[] = [];
  const { length } = text;
  let at = 0;
  while (at < length) {
    if (!base64Char(text.charCodeAt(at))) {
      at++;
      continue;
    }
    let end = at;
    let wrapped = false;
    for (;;) {
      while (end < length && base64Char(text.charCodeAt(end))) end++;
      const next = text.charCodeAt(end) === 13 && text.charCodeAt(end + 1) === 10 ? end + 2 : text.charCodeAt(end) === 10 ? end + 1 : -1;
      if (next === -1 || !base64Char(text.charCodeAt(next))) break;
      wrapped = true;
      end = next;
    }
    if (end - at >= BASE64_MIN) {
      const run = wrapped ? text.slice(at, end).replace(/[\r\n]/g, "") : text.slice(at, end);
      for (let offset = 0; offset < 4; offset++) {
        const piece = readable(Buffer.from(offset ? run.slice(offset) : run, "base64"), binaryMin);
        if (piece) out.push(piece);
      }
    }
    at = end;
  }
  return out.length ? out.join("\n") : undefined;
}

/** The text of decoded `bytes`. Text (UTF-8 throughout) is itself, cut at each control character (tab and line
 *  breaks aside) into pieces of PIECE_MIN characters or more; binary bytes (an image's, compressed, so read as random)
 *  give only their runs of printable ASCII of `binaryMin` bytes or more (a PNG's text chunk, a PDF's strings). One
 *  piece to a line. */
function readable(bytes: Buffer, binaryMin: number): string {
  return isUtf8(bytes) ? piecesOf(bytes.toString("utf8")) : asciiRuns(bytes, binaryMin);
}

/** Each run of `min` or more printable ASCII bytes of `bytes` (tab and line breaks among them), one to a line. */
function asciiRuns(bytes: Buffer, min: number): string {
  const pieces: string[] = [];
  let from = 0;
  for (let at = 0; at <= bytes.length; at++) {
    const byte = at < bytes.length ? bytes[at]! : 0;
    if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127)) continue;
    if (at - from >= min) pieces.push(bytes.toString("latin1", from, at));
    from = at + 1;
  }
  return pieces.join("\n");
}

/** `text` cut at each control character (tab and line breaks aside) into pieces of PIECE_MIN characters or more, one to
 *  a line: `text` itself when it holds none. */
function piecesOf(text: string): string {
  const pieces: string[] = [];
  let from = 0;
  for (let at = 0; at <= text.length; at++) {
    const code = at < text.length ? text.charCodeAt(at) : 0;
    if (code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127)) continue;
    if (at - from >= PIECE_MIN) pieces.push(from === 0 && at === text.length ? text : text.slice(from, at));
    from = at + 1;
  }
  return pieces.join("\n");
}

/** What a reader gets back from `text` by decoding it again and again: its percent-encoded runs decoded, and its base64
 *  runs decoded at each alignment (base64Decoded), each of those decoded the same way in turn (`%256E` read as `%6E`,
 *  then `n`; base64 of `%6E...` read as `%6E...`; base64 of base64), until nothing new comes back. `text` itself is not
 *  among them. Undefined when they come to more than `budget` characters: a text that costs more to read than that is
 *  not read. Each decoding is shorter than what it was read from, or a few alignments of it, so the reads end.
 *  `binaryMin`: the shortest run of printable ASCII read from decoded binary bytes (requestCut: the shortest form of its
 *  held values, at most BINARY_PIECE_MIN). */
export function decodedReads(text: string, budget = READ_BUDGET, binaryMin = BINARY_PIECE_MIN): string[] | undefined {
  const seen = new Set<string>([text]);
  let spent = 0;
  let level = [text];
  while (level.length > 0) {
    const next: string[] = [];
    for (const read of level) {
      for (const decoded of [percentDecoded(read), base64Decoded(read, binaryMin)]) {
        if (decoded === undefined || seen.has(decoded)) continue;
        spent += decoded.length;
        if (spent > budget) return undefined;
        seen.add(decoded);
        next.push(decoded);
      }
    }
    level = next;
  }
  seen.delete(text);
  return [...seen];
}

/** What requestCut with `left: "throw"` throws: the text holds a held value in a form no cut in place covers. Its words
 *  carry none of the text. */
export class HeldLeft extends Error {
  constructor() {
    super("the text holds a value the runner keeps secret in a form that can't be cut where it stands");
    this.name = "HeldLeft";
  }
}

/** Whether bytes read one to a character (latin1, a file that is not UTF-8 text) hold a value `redact` holds:
 *  - in a form the held rule finds in place (heldSpans: as written, JSON-escaped, base64 and base64url, percent-encoded,
 *    hex, folded, split by blanks), each encoded form made from the value itself, as its UTF-8 bytes encode, and its raw
 *    bytes found by its UTF-8 bytes read one to a character too;
 *  - as UTF-16, little- or big-endian (a Windows text file, a registry export);
 *  - in its percent-encoded or base64 runs decoded again and again (decodedReads: partly percent-encoded, encoded
 *    twice, base64 of a percent-encoded value; a decoded binary run read from the shortest held form's length), each
 *    read for every form heldSpans finds (base64 of a JSON text that holds a value JSON-escaped); bytes whose decodings come to more than fileReadBudget characters count as
 *    holding one, as requestCut refuses such a text.
 *  Not the whole-text matcher requestCut runs on text: on bytes that are no text it costs about 50 ms a kilobyte. A
 *  redactor that does not know its values: whether it changes them. */
export function bytesHold(redact: Redact): (latin1: string) => boolean {
  const known = redact.heldValues;
  if (known === undefined) return (latin1) => redact(latin1) !== latin1;
  // Made again only when the values change: a new array per text derives every value's forms, and their search tables,
  // again for each text (heldNeedles and maybeIn keep both by array).
  let values: readonly string[] = [];
  let plain: readonly string[] = [];
  let wide: readonly string[] = [];
  let binaryMin = BINARY_PIECE_MIN;
  const ready = (now: readonly string[]): void => {
    if (now.length === values.length && now.every((value, at) => value === values[at])) return;
    const held = [...now];
    const spelled = held.map((value) => Buffer.from(value, "utf8").toString("latin1"));
    // The same list when none is spelled otherwise (ASCII values), so their forms are derived and kept once.
    plain = spelled.every((value, at) => value === held[at]) ? held : [...new Set([...held, ...spelled])];
    wide = held.flatMap((value) => {
      const le = Buffer.from(value, "utf16le");
      return [le.toString("latin1"), Buffer.from(le).swap16().toString("latin1")];
    });
    // Decoded binary runs read from the shortest held form's length, as requestCut reads them: a short value
    // percent-encoded between unprintable bytes inside base64 is a run shorter than BINARY_PIECE_MIN.
    binaryMin = binaryMinOf(shortestForm(heldNeedles(held)));
    // Last: values that could not be made ready are made again for the next text, never taken as ready.
    values = held;
  };
  return (latin1) => {
    ready(known());
    if (values.length === 0) return false;
    if (heldSpans(latin1, plain).length > 0) return true;
    if (maybeIn(latin1, wide).some((form) => latin1.includes(form))) return true;
    const reads = decodedReads(latin1, fileReadBudget(latin1.length), binaryMin);
    // Each read for every form the held rule finds in place (a value JSON-escaped in a decoded JSON text among them).
    return reads === undefined || reads.some((read) => heldSpans(read, plain).length > 0);
  };
}

/** The shortest text requestCut keeps its cut of, and how many characters of texts it keeps at most. */
const CUT_KEPT_MIN = 64;
const CUT_KEPT_CHARS = 8_000_000;

/** A redactor that takes more values as the runner opens them (`hold`): the runner's one is this, so a key a claim opens
 *  from the store (claim-secrets.ts) is cut everywhere the runner's redactor reaches, as a key in its environment is. */
export interface HeldRedact extends Redact {
  /** Cut `values` too from here on, each in every form; one shorter than MIN_SECRET, whitespace aside, is left out. */
  hold(values: readonly string[]): void;
  /** Hold `values`, and cut them from run `runId`'s journal as it is written too (runner.ts): the run's own tool keys
   *  (run-keys.ts), erased at its turn's end, so no read after it could cut them. */
  carry(runId: string, values: readonly string[]): void;
  /** The cut of what run `runId` carried (`carry`), or undefined while it carried none. It cuts in place (requestCut):
   *  each carried value, in each form found in place, put as "[redacted]", and the rest of the text as it came; and a
   *  text's head or tail that is a piece of one (endsCut), as a value split across two texts leaves it. What it
   *  cuts is the run's journal as written, which holds a harness's own state too (a CLI's mirrored rollout, a record kept
   *  as pieces named by its text's sha256): text that holds no carried value must reach the store as it came. */
  carried(runId: string): Redact | undefined;
  /** Forget what run `runId` carried, once the runner lets its claim go: a later run's writes are never cut of it. The
   *  values stay held (`hold`). */
  dropCarried(runId: string): void;
  /** How many values it holds (`hold`): a count, never a value, for the runner's stall line (runner/main.ts). */
  heldCount(): number;
  /** What this redactor is made of, for a cut made in a worker (run-cut-pool.ts) that makes the same redactor again from
   *  them: its base's values (undefined when the base does not know them) and the values held since. Raw secrets, as
   *  heldValues: a function's answer, never a field, and the function is not enumerable. */
  readonly layers?: () => { readonly base: readonly string[] | undefined; readonly held: readonly string[] };
}

const isHeld = (redact: Redact): redact is HeldRedact => typeof (redact as Partial<HeldRedact>).hold === "function";

/** `redact` when it is a held redactor (heldRedactor), else a throw naming `where` (a loop or a run's spec): one given
 *  none fails before it opens a key, and never runs with the keys it opens unheld. For a caller the types don't reach. */
export function mustHold(redact: HeldRedact | undefined, where: string): HeldRedact {
  if (typeof redact !== "function" || !isHeld(redact)) throw new TypeError(`${where} was given no redactor that holds keys (heldRedactor), so it does not run: a key it opened would reach the run's record uncut`);
  return redact;
}

/** `base`, then every value held since (`hold`). One that holds already is itself: wrapped once, the one instance. */
export function heldRedactor(base: Redact): HeldRedact {
  if (isHeld(base)) return base;
  const held = new Set<string>();
  /** `held` as one array, made again only when `hold` adds a value it did not hold: redactedAnswer's needles are derived
   *  once per array (redact/secrets.ts derivedOf), so a new array per text derived every held value's forms again for
   *  every text, and a run's end, cutting each of its records, held the runner's loop for seconds. */
  let heldList: readonly string[] = [];
  /** Each run's carried values and their cut, made at its first use after a carry. */
  const carried = new Map<string, { values: Set<string>; cut?: Redact }>();
  const cut = ((text: string) => {
    // A base that holds none cuts by shape alone, which the held values' cut does too: one read, not two.
    const once = heldList.length && base.heldValues?.().length === 0 ? text : base(text);
    return once && heldList.length ? redactedAnswer(once, heldList) : once;
  }) as HeldRedact;
  /** Every value handed to `hold` that a redactor can cut, read apart from what it keeps (mustSeed). */
  const offered = new Set<string>();
  cut.hold = (values) => {
    let grew = false;
    for (const value of values) {
      if (!cuttable(value)) continue;
      offered.add(value);
      if (held.has(value)) continue;
      held.add(value);
      grew = true;
    }
    if (grew) heldList = [...held];
  };
  cut.carry = (runId, values) => {
    cut.hold(values);
    const kept = values.filter((value) => held.has(value));
    if (!kept.length) return;
    const run = new Set([...(carried.get(runId)?.values ?? []), ...kept]);
    carried.set(runId, { values: run });
  };
  cut.carried = (runId) => {
    const run = carried.get(runId);
    if (!run) return undefined;
    run.cut ??= carriedCutOf([...run.values]);
    return run.cut;
  };
  cut.dropCarried = (runId) => void carried.delete(runId);
  cut.heldCount = () => held.size;
  // Its values are the base's and every one held since; a base that does not know its own leaves them unknown.
  const known = base.heldValues;
  if (known) withHeldValues(cut, () => [...new Set([...known(), ...held])]);
  withOffered(cut, () => [...new Set([...(base.offered?.() ?? []), ...offered])]);
  Object.defineProperty(cut, "layers", { value: () => ({ base: known ? [...known()] : undefined, held: [...held] }), enumerable: false });
  return cut;
}

/** The redactor heldRedactor makes over a base of `base`'s values with `held` held: the same cut, made again from its
 *  layers (HeldRedact.layers) where the first one cannot be handed (a worker thread, run-cut-pool.ts). */
export function heldRedactorOf(base: readonly string[], held: readonly string[]): HeldRedact {
  const made = heldRedactor(secretRedactor(base));
  made.hold(held);
  return made;
}

/** The cut of what a run carried (HeldRedact.carried) over `values`: each in each form found in place put as "[redacted]"
 *  (requestCut), then a head or tail of the text that is a piece of one (endsCut). */
export function carriedCutOf(values: readonly string[]): Redact {
  const base = secretRedactor(values);
  const inPlace = requestCut(base);
  const ends = endsCut(base.heldValues?.() ?? []);
  return withHeldValues((text) => {
    const once = inPlace(text);
    return once === "[redacted]" ? once : ends(once);
  }, () => base.heldValues?.() ?? []);
}

/** The shortest piece of a carried value endsCut cuts: MIN_SECRET, the shortest whole value any redactor cuts. A shorter
 *  head of a key is mostly its vendor's fixed prefix (`sk-`, `tvly-`), which prose and code name as text; from this
 *  length on a head reaches into the key's own characters (`sk-proj-` is the one common 8-character head, cut at a
 *  text's very end only). A piece of fewer characters is left: the rest of the value, in the next text, is as long or
 *  longer and is cut there. */
export const FRAGMENT_MIN = MIN_SECRET;

/** The cut of a value split across two texts (two strings of a record, two records, a stream's deltas): `text` with its
 *  tail put as "[redacted]" where it is the head of a value of `values` (as written, or percent-encoded) of FRAGMENT_MIN
 *  characters or more, and its head where it is such a tail. A whole value is the in-place cut's; this reads a text's two
 *  ends alone, so text inside it is never touched. A text it cuts ends and starts with "[redacted]", which no value's
 *  piece is, so a second pass changes nothing. */
export function endsCut(values: readonly string[]): (text: string) => string {
  const forms = [...new Set(values.flatMap((value) => [value, encodeURIComponent(value)]))].filter((form) => form.length > FRAGMENT_MIN);
  if (!forms.length) return (text) => text;
  return (text) => {
    if (text.length < FRAGMENT_MIN) return text;
    const last = text.charCodeAt(text.length - 1);
    const first = text.charCodeAt(0);
    let head = 0;
    let tail = 0;
    for (const form of forms) {
      for (let n = Math.min(form.length - 1, text.length); n >= FRAGMENT_MIN && n > tail; n--) {
        if (form.charCodeAt(n - 1) === last && text.endsWith(form.slice(0, n))) tail = n;
      }
      for (let n = Math.min(form.length - 1, text.length); n >= FRAGMENT_MIN && n > head; n--) {
        if (form.charCodeAt(form.length - n) === first && text.startsWith(form.slice(form.length - n))) head = n;
      }
    }
    if (!head && !tail) return text;
    if (head + tail >= text.length) return "[redacted]";
    return `${head ? "[redacted]" : ""}${text.slice(head, text.length - tail)}${tail ? "[redacted]" : ""}`;
  };
}

/** A native journal's record kept as pieces (run-adapters' blobs.ts): one piece of the text of `hash`. */
type BlobPiece = { hash: string; piece: number; count: number; text: string };
const isBlobPiece = (one: unknown): one is { kind: string; data: BlobPiece } => {
  if (one === null || typeof one !== "object" || (one as { kind?: unknown }).kind !== BLOB_RECORD) return false;
  const data = (one as { data?: Partial<BlobPiece> }).data;
  return typeof data?.hash === "string" && typeof data.text === "string" && Number.isInteger(data.piece) && Number.isInteger(data.count);
};

/** `value` with each blob piece's text put through `text` (its data copied); every other part as it is. */
function mapPieces(value: unknown, text: (piece: BlobPiece) => string): unknown {
  if (isBlobPiece(value)) return { ...value, data: { ...value.data, text: text(value.data) } };
  if (Array.isArray(value)) return value.map((one) => mapPieces(one, text));
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, mapPieces(one, text)]));
}

/** A pane's mirrored piece of its CLI's session file (pane-rollout.ts ROLLOUT): its text is whole lines of JSONL. */
const isRollout = (one: unknown): one is { kind: string; data: { text: string } } => {
  if (one === null || typeof one !== "object" || (one as { kind?: unknown }).kind !== ROLLOUT) return false;
  return typeof (one as { data?: { text?: unknown } }).data?.text === "string";
};

/** `value` with each rollout piece's text put through `text` (its data copied); every other part as it is. */
function mapRollouts(value: unknown, text: (piece: string) => string): unknown {
  if (isRollout(value)) return { ...value, data: { ...value.data, text: text(value.data.text) } };
  if (Array.isArray(value)) return value.map((one) => mapRollouts(one, text));
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, mapRollouts(one, text)]));
}

/** A rollout piece's text cut with `cut` line by line (rolloutLineCut), so every line stays and every JSON line still
 *  parses: the session file a later claim restores from the journal (pane-loop.ts restoreThreads) is one its CLI can
 *  resume. Cut whole, a text the carried cut answers as "[redacted]" (a value in a form only its decoding finds, or
 *  decodings past its read budget) lost its lines and its newline, and the next piece's first line was glued onto it. */
function rolloutCut(text: string, cut: Redact): string {
  return text
    .split("\n")
    .map((line) => (line ? rolloutLineCut(line, cut) : line))
    .join("\n");
}

/** A native journal's record cut with `cut`: a CLI's own line, which the next runner hands it back, stays one it reads. */
const recordCut = (data: unknown, cut: Redact): unknown => (typeof data === "string" ? rolloutLineCut(data, cut) : cutDeep(data, cut, true));

/** A native journal's batch (run-adapters' journal.ts): the records of each stream. */
type Batch = { streams: Record<string, { entries: { data?: unknown }[] }> };
const isBatch = (one: object): one is Batch => {
  const streams = (one as { streams?: unknown }).streams;
  return streams !== null && typeof streams === "object" && Object.values(streams).every((stream) => Array.isArray((stream as { entries?: unknown } | null)?.entries));
};

/** `value` with each line a native journal's batch holds as text put through `text` (its data copied); the rest as it is. */
function mapLines(value: unknown, text: (line: string) => string): unknown {
  if (Array.isArray(value)) return value.map((one) => mapLines(one, text));
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  if (!isBatch(value)) return Object.fromEntries(Object.entries(value).map(([key, one]) => [key, mapLines(one, text)]));
  return { ...value, streams: Object.fromEntries(Object.entries(value.streams).map(([name, stream]) => [name, { ...stream, entries: stream.entries.map((one) => (typeof one?.data === "string" ? { ...one, data: text(one.data) } : one)) }])) };
}

/** The shortest string of a JSON line rolloutLineCut cuts as a piece of a carried value: one a value was split into
 *  across a record's strings (`["abcd", "efgh", "ijkl"]`), which no string holds whole. */
const LINE_PIECE_MIN = 4;

/** The names whose text says what a CLI's line is, and which call it is of. */
const LINE_KIND: ReadonlySet<string> = new Set(["type", "call_id", "timestamp"]);

/** One line of a rollout piece cut with `cut`. A line that is not JSON is cut as the line it is. A JSON line is cut as a
 *  record is (cutDeep: each string, each key and each number, a number by its value too) and read as one text, as the
 *  piece was: a line neither changes anything in is kept byte for byte. Otherwise its cut record is written, with each
 *  string still left that is a piece of a carried value (as written or percent-encoded, LINE_PIECE_MIN characters or
 *  more) cut too, so a value split across a record's strings goes; and that line is read as one text again. Should the
 *  read still find a carried value, every string of the cut record but what kind of line it is (LINE_KIND) is put as
 *  "[redacted]" (its keys as cutDeep cut them, its shape kept), read again; failing that, every string; failing that, the
 *  line keeps its number alone, or with none is the JSON string "[redacted]". Every line holds none of a carried value and
 *  still parses, and a numbered one stays in its place. */
function rolloutLineCut(line: string, cut: Redact): string {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return cut(line);
  }
  const deep = cutDeep(record, cut, true);
  if (JSON.stringify(deep) === JSON.stringify(record) && cut(line) === line) return line;
  const values = cut.heldValues?.() ?? [];
  const forms = values.flatMap((value) => [value, encodeURIComponent(value)]);
  const piece = (text: string) => text.length >= LINE_PIECE_MIN && forms.some((form) => form.includes(text));
  const pieces = JSON.stringify(mapStrings(deep, (text) => (piece(text) ? "[redacted]" : text)));
  if (holdsNone(pieces, values)) return pieces;
  const { ordinal } = (deep ?? {}) as { ordinal?: unknown };
  const rest = [mapStrings(deep, (text, key) => (LINE_KIND.has(key ?? "") && !piece(text) ? text : "[redacted]")), mapStrings(deep, () => "[redacted]"), ...(typeof ordinal === "number" ? [{ ordinal, type: "[redacted]" }] : [])];
  return rest.map((one) => JSON.stringify(one)).find((one) => holdsNone(one, values)) ?? JSON.stringify("[redacted]");
}

/** Whether `text` holds none of `values` in any form requestCut finds (cutOf: in place, whole, or in its decodings),
 *  read without a redactor: a text made from a cut is never one the cut is asked for (run-cut-pool.ts cutOffLoop asks
 *  for the texts of the write alone, the same whatever its redactors answer). With no values known, none is held. */
function holdsNone(text: string, values: readonly string[]): boolean {
  if (!values.length) return true;
  const needles = heldNeedles(values);
  return cutOf(text, values, valueMatcher(values), binaryMinOf(shortestForm(needles)), READ_BUDGET) === text;
}

const parses = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

/** `value` with each string in it (never a key) put through `text`, told the name it stands under; the rest as it is. */
function mapStrings(value: unknown, text: (one: string, key?: string) => string, key?: string): unknown {
  if (typeof value === "string") return text(value, key);
  if (Array.isArray(value)) return value.map((one) => mapStrings(one, text));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, one]) => [name, mapStrings(one, text, name)]));
}

/** What the runner writes of a commit of run's journal that carries keys (runner.ts carriedOut): cutDeep with `cut`, names
 *  too, except that the pieces of each blob in it (a native journal's record over its inline limit, all its pieces in
 *  one commit) are cut as the one record they hold, never piece by piece: their text joined, read as the JSON it is, cut
 *  with cutDeep as the journal cuts a record before it names it (carriedRecordCut). A value split across two pieces is
 *  then found whole, and a piece's end is no text's end (endsCut reads a text's ends). Where that cut changes nothing,
 *  the pieces are written as they came, so their name still holds; where it changes the record, its cut text is written
 *  in the same number of pieces, which no longer join to the name (the read then fails in words that say so) and hold no
 *  carried value. A blob whose pieces are not all in the commit, or whose text is not JSON, is cut piece by piece. */
export function cutCarriedWrites<T>(given: T, cut: Redact): T {
  // Each rollout piece is cut line by line (rolloutCut), then left out of the cut below (put as "", which every cut
  // keeps) and put back in the same order: cut again as one text, it could still be answered whole.
  const rollouts: string[] = [];
  // So is each line of a native journal's batch, by itself.
  const lines: string[] = [];
  const outside = mapLines(mapRollouts(given, (text) => {
    rollouts.push(rolloutCut(text, cut));
    return "";
  }), (line) => {
    lines.push(rolloutLineCut(line, cut));
    return "";
  }) as T;
  if (!rollouts.length && !lines.length) return blobCut(given, cut);
  let at = 0;
  let line = 0;
  return mapLines(mapRollouts(blobCut(outside, cut), () => rollouts[at++]!), () => lines[line++]!) as T;
}

/** cutCarriedWrites of a commit whose rollout pieces are already cut: its blobs read whole, the rest cut deep. */
function blobCut<T>(given: T, cut: Redact): T {
  const groups = new Map<string, Map<number, string>>();
  mapPieces(given, (piece) => {
    const layout = `${piece.hash}/${piece.count}`;
    const parts = groups.get(layout) ?? new Map<number, string>();
    parts.set(piece.piece, piece.text);
    groups.set(layout, parts);
    return piece.text;
  });
  if (!groups.size) return cutDeep(given, cut, true);
  const written = new Map<string, string[]>();
  for (const [layout, parts] of groups) {
    const count = Number(layout.slice(layout.lastIndexOf("/") + 1));
    if (parts.size !== count || ![...parts.keys()].every((at) => at >= 0 && at < count)) continue;
    const text = Array.from({ length: count }, (_, at) => parts.get(at)!).join("");
    let record: unknown;
    try {
      record = JSON.parse(text);
    } catch {
      continue;
    }
    const again = JSON.stringify(recordCut(record, cut));
    if (again === text) {
      written.set(layout, Array.from({ length: count }, (_, at) => parts.get(at)!));
      continue;
    }
    const size = Math.max(1, Math.ceil(again.length / count));
    written.set(layout, Array.from({ length: count }, (_, at) => again.slice(at * size, (at + 1) * size)));
  }
  // The pieces read whole are left out of the deep cut (put as "", which every cut keeps), then put back as written.
  const kept = (piece: BlobPiece) => written.get(`${piece.hash}/${piece.count}`)?.[piece.piece];
  const deep = cutDeep(mapPieces(given, (piece) => (kept(piece) === undefined ? piece.text : "")), cut, true);
  return mapPieces(deep, (piece) => kept(piece) ?? piece.text) as T;
}

/** Each held redactor's runs that carry a name their process was not handed (carryNamed): no record of theirs is cut
 *  short of it, so none is written. */
const unhanded = new WeakMap<object, Map<string, readonly string[]>>();

/** The cut of a record's data a native journal on run `runId`'s sessions makes before it names and writes the record
 *  (SessionWriter.cut): the runner's own cut of the run's journal (runner.ts carriedOut, cutDeep with names) over what
 *  the run carries, read at each record, so a value carried after the session opened is cut too. The runner cuts the
 *  commit again as it writes it, and that cut finds nothing in text this one already cut, so a record kept as pieces is
 *  stored as the text its name was made from. Undefined while the run carries nothing: its records are written as they
 *  come. */
export function carriedRecordCut(redact: Pick<HeldRedact, "carried">, runId: string): (data: unknown) => unknown {
  return (data) => {
    const missing = unhanded.get(redact)?.get(runId);
    if (missing?.length) throw new Error(`run ${runId} carries ${missing.join(", ")}, which its process was not handed, so its journal cannot be cut of ${missing.length === 1 ? "it" : "them"}: nothing more is written`);
    const carried = redact.carried(runId);
    if (!carried) return data;
    // A line the cut leaves as it is, read once: the runner reads each of its strings as it writes it.
    return typeof data === "string" && carried(data) === data ? data : recordCut(data, carried);
  };
}

/** The variable a run's own process is told the names of the run's carried keys in (comma-separated): their values
 *  come to it with the claim's other keys (run-child-host.ts handedKeys), never on this variable. */
export const CARRIED_NAMES_ENV = "AGENTRUN_CARRIED_KEYS";

/** The names among `handed` (a run's own process's keys, by name) whose values run `runId` carries in `redact`: what
 *  its runner tells the process on CARRIED_NAMES_ENV. */
export function carriedNamesOf(redact: Pick<HeldRedact, "carried">, runId: string, handed: readonly (readonly [string, string])[]): string[] {
  const values = new Set(redact.carried(runId)?.heldValues?.() ?? []);
  return handed.flatMap(([name, value]) => (values.has(value) ? [name] : []));
}

/** In a run's own process: carry into `redact`, for run `runId`, the value of each name CARRIED_NAMES_ENV lists in `env`,
 *  read with `valueOf` (default handedSecret: the keys handed over the process's pipe, which secrets.ts takes off its
 *  environment at import, so the environment never holds them), so the native journals of the run's sessions cut them
 *  before they name a record (carriedRecordCut), as its runner cuts them from every commit. The variable is taken off
 *  `env`. A name with no value fails closed: every record the run's native journals would write is refused
 *  (carriedRecordCut), never written uncut. Returns the names it found no value for. */
export function carryNamed(redact: Pick<HeldRedact, "carry">, runId: string, env: NodeJS.ProcessEnv, valueOf: (name: string) => string | undefined = handedSecret): string[] {
  const names = (env[CARRIED_NAMES_ENV] ?? "").split(",").filter(Boolean);
  delete env[CARRIED_NAMES_ENV];
  const values = names.flatMap((name) => {
    const value = valueOf(name);
    return value ? [value] : [];
  });
  const missing = names.filter((name) => !valueOf(name));
  if (missing.length) unhanded.set(redact, new Map([...(unhanded.get(redact) ?? []), [runId, missing]]));
  if (values.length) redact.carry(runId, values);
  return missing;
}

/** A run's own process's redactor (run-child.ts): every secret the process holds, and the run's carried keys carried
 *  (carryNamed, from the keys handed over its pipe). `unhanded`: the carried names it was not handed, which refuse every
 *  native journal write of the run. */
export function runProcessRedactor(runId: string, env: NodeJS.ProcessEnv = process.env): { redact: HeldRedact; unhanded: string[] } {
  const redact = heldRedactor(processSecretRedactor());
  return { redact, unhanded: carryNamed(redact, runId, env) };
}

/** The kinds of block a message says its words in: Claude Code's and pi's, then Codex's. */
const TEXT_BLOCKS: ReadonlySet<unknown> = new Set(["text", "input_text", "output_text"]);

type TextBlock = { readonly type: string; readonly text: string };
const isTextBlock = (one: unknown): one is TextBlock => isRecord(one) && TEXT_BLOCKS.has(one.type) && typeof one.text === "string";

/** The longest value startsOf looks for with indexOf, whose worst case grows with the value's length. */
const PLAIN_SEARCH_MAX = 64;

/** For each length of `value`'s head, the longest shorter head it ends in: where Knuth, Morris and Pratt's search goes on
 *  when the next character does not fit. */
export function headsOf(value: string): Int32Array {
  const heads = new Int32Array(value.length);
  for (let at = 1, stands = 0; at < value.length; at++) {
    while (stands > 0 && value.charCodeAt(at) !== value.charCodeAt(stands)) stands = heads[stands - 1]!;
    if (value.charCodeAt(at) === value.charCodeAt(stands)) stands++;
    heads[at] = stands;
  }
  return heads;
}

/** How many letters of `value`'s head, all of it never, `text` ends in: the most there are. */
export function endsBegun(text: string, value: string): number {
  const heads = headsOf(value);
  let stands = 0;
  for (let at = Math.max(0, text.length - value.length + 1); at < text.length; at++) {
    const code = text.charCodeAt(at);
    while (stands > 0 && code !== value.charCodeAt(stands)) stands = heads[stands - 1]!;
    if (code === value.charCodeAt(stands)) stands++;
  }
  return stands;
}

/** Calls `each` with every start of `value` in `text`, in order, ones that overlap included. A longer value is found by
 *  Knuth, Morris and Pratt's search, which reads each character of `text` once: a value that nearly fits everywhere in a
 *  long text would hold indexOf, and with it the runner's event loop, for seconds. */
function startsOf(text: string, value: string, each: (at: number) => void): void {
  if (value.length <= PLAIN_SEARCH_MAX) {
    for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + 1)) each(at);
    return;
  }
  const heads = headsOf(value);
  for (let at = 0, stands = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    while (stands > 0 && code !== value.charCodeAt(stands)) stands = heads[stands - 1]!;
    if (code === value.charCodeAt(stands)) stands++;
    if (stands === value.length) {
      each(at - value.length + 1);
      stands = heads[stands - 1]!;
    }
  }
}

/** `texts`, one message's text blocks in their order, with each of `values` that runs over an edge between them covered,
 *  its letters in each block put as "[redacted]"; undefined when none does. A value is looked for as written alone. Finds
 *  that overlap are one span, so the cover never leaves a piece of a value that the block's cut no longer finds, and a
 *  span inside one block is left to that block's own cut. `more`: other text may follow, so a value's beginning of
 *  MIN_SECRET letters or more that the texts end in counts as a find too. `stops`: the texts, by their index, that were cut
 *  off where they end, so one that ends there counts as well, whatever follows. One pass of the joined text for each value
 *  (startsOf). */
export function coveredEdges(texts: readonly string[], values: readonly string[], more = false, stops: readonly number[] = []): string[] | undefined {
  const joined = texts.join("");
  const starts: number[] = [];
  let length = 0;
  for (const text of texts) (starts.push(length), (length += text.length));
  const ends = [...stops.map((at) => starts[at]! + texts[at]!.length), ...(more ? [length] : [])];
  const found: [number, number][] = [];
  for (const value of values) {
    let last: [number, number] | undefined;
    startsOf(joined, value, (at) => {
      if (last && at < last[1]) last[1] = at + value.length;
      else found.push((last = [at, at + value.length]));
    });
    for (const end of ends) {
      const begun = endsBegun(joined.slice(Math.max(0, end - value.length), end), value);
      if (begun >= MIN_SECRET) found.push([end - begun, end]);
    }
  }
  if (!found.length) return undefined;
  found.sort((one, other) => one[0] - other[0]);
  const merged: [number, number][] = [];
  for (const [from, to] of found) {
    const last = merged.at(-1);
    if (last && from < last[1]) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  // Both in order: the first edge past a span's start tells whether the span runs over one.
  let edge = 0;
  const spans = merged.filter(([from, to]) => {
    while (edge < starts.length && starts[edge]! <= from) edge++;
    return edge < starts.length && starts[edge]! < to;
  });
  if (!spans.length) return undefined;
  let next = 0;
  return texts.map((text, at) => {
    const start = starts[at]!;
    let out = "";
    let shown = 0;
    while (next < spans.length && spans[next]![1] <= start) next++;
    for (let n = next; n < spans.length && spans[n]![0] < start + text.length; n++) {
      const [low, high] = [Math.max(spans[n]![0] - start, 0), Math.min(spans[n]![1] - start, text.length)];
      if (low >= high) continue;
      out += `${text.slice(shown, low)}[redacted]`;
      shown = high;
    }
    return out + text.slice(shown);
  });
}

/** Whether one of `values` can run over the edge between two texts, neither empty: only where the last letter of the one
 *  and the first of the other stand side by side in it. */
export function edgesIn(values: readonly string[]): (before: string, after: string) => boolean {
  const pairs = new Set<string>();
  for (const value of values) for (let at = 1; at < value.length; at++) pairs.add(value.slice(at - 1, at + 1));
  return (before, after) => pairs.has(before.charAt(before.length - 1) + after.charAt(0));
}

/** Whose words a record's message is, for messageRecords: a sub-agent's (its transcript names it, the SDK's message the
 *  call it was started by), the run's own transcript (`said:`, JournalSessionStore), or the main conversation's. */
export const speakerOf = (record: Record<string, unknown>, id: unknown): string => {
  const child = [record.agentId, record.parent_tool_use_id].find((one) => typeof one === "string" && one !== "");
  return `${typeof id === "string" && id.startsWith("said:") ? "said" : "main"}:${child ?? ""}`;
};

/** How many conversations messageRecords keeps the end of: the run's own and its sub-agents'. */
const ENDS_KEPT = 32;

/** What a block of a message says, by its kind: spoken words, or thinking. */
type SaidField = "text" | "thinking";
const saysIn = (field: SaidField) => (one: unknown): one is Record<string, unknown> => (field === "text" ? isTextBlock(one) : isRecord(one) && one.type === "thinking" && typeof one.thinking === "string");

/** For records as an agent writes them (Claude Code's one to a block, pi's one to a message): the texts of one
 *  conversation are read as one (coveredEdges), those handed over together and those that come later, for which it keeps
 *  the end of what each conversation said, shorter than the longest value, in memory alone. Each conversation is read by
 *  itself, and so are spoken words and thinking (`fields`: which are read; what goes back to a provider keeps its thinking
 *  as it is). A turn's result reads as its last text does. A record nothing is covered in is the very one given. `stops`:
 *  the records, by their index, whose message was stopped where it ends (coveredEdges). */
export function messageRecords(values: () => readonly string[] | undefined, fields: readonly SaidField[] = ["text"]): (<T>(records: readonly T[], stops?: ReadonlySet<number>) => readonly T[]) & { end(): string } {
  const ends = new Map<string, string>();
  /** The last text of the main conversation that was covered, as it came, and as it went out. */
  let said: { came: string; went: string } | undefined;
  const cutField = <T>(records: readonly T[], field: SaidField, held: readonly string[], longest: number, stops?: ReadonlySet<number>): readonly T[] => {
    const runsOver = edgesIn(held);
    const says = saysIn(field);
    const conversations = new Map<string, { at: number; content: readonly unknown[] }[]>();
    records.forEach((record, at) => {
      if (!isRecord(record)) return;
      // Pi's history holds the messages themselves, every other record its message.
      const message = isRecord(record.message) ? record.message : record;
      if (message.role !== "assistant" || !Array.isArray(message.content) || !message.content.some(says)) return;
      const of = `${field}:${speakerOf(record, message.id)}`;
      const own = conversations.get(of);
      if (own) own.push({ at, content: message.content });
      else conversations.set(of, [{ at, content: message.content }]);
    });
    let out: T[] | undefined;
    for (const [of, own] of conversations) {
      const texts = [ends.get(of) ?? ""];
      const stopped: number[] = [];
      for (const { at, content } of own) {
        for (const block of content.filter(says)) texts.push(block[field] as string);
        if (stops?.has(at)) stopped.push(texts.length - 1);
      }
      const spoken = texts.filter((text) => text !== "");
      const covered = spoken.length > 1 && spoken.some((text, n) => n > 0 && runsOver(spoken[n - 1]!, text)) ? coveredEdges(texts, held, true, stopped) : undefined;
      ends.delete(of);
      ends.set(of, texts.join("").slice(1 - longest));
      if (of === MAIN_SAID) said = covered ? { came: texts.at(-1)!, went: covered.at(-1)! } : undefined;
      if (!covered) continue;
      let next = 1;
      for (const { at, content } of own) {
        let changed = false;
        const blocks = content.map((one) => {
          if (!says(one)) return one;
          const text = covered[next++]!;
          if (text === one[field]) return one;
          changed = true;
          return { ...one, [field]: text };
        });
        if (!changed) continue;
        const record = records[at] as Record<string, unknown>;
        (out ??= [...records])[at] = (isRecord(record.message) ? { ...record, message: { ...record.message, content: blocks } } : { ...record, content: blocks }) as T;
      }
    }
    return out ?? records;
  };
  const cut = <T>(records: readonly T[], stops?: ReadonlySet<number>): readonly T[] => {
    const held = (values() ?? []).filter((one) => one.length >= MIN_SECRET);
    if (!held.length) return records;
    const longest = held.reduce((most, one) => Math.max(most, one.length), 0);
    let out = records;
    for (const field of fields) out = cutField(out, field, held, longest, stops);
    for (const of of ends.keys()) {
      if (ends.size <= ENDS_KEPT) break;
      ends.delete(of);
    }
    if (!said) return out;
    const { came, went } = said;
    return out.some((one) => isResultOf(one, came)) ? out.map((one) => (isResultOf(one, came) ? { ...one, result: went } : one)) : out;
  };
  return Object.assign(cut, { end: () => ends.get(MAIN_SAID) ?? "" });
}
const MAIN_SAID = "text:main:";
const isResultOf = <T>(record: T, text: string): record is T & { result: string } => isRecord(record) && record.type === "result" && record.result === text;

/** `value` with each held value that a message in it says over several of its text blocks covered in each of them
 *  (coveredEdges): no block's own cut finds it there. A message is a record with a `role` and a list of blocks as its
 *  `content`; its text blocks are read in their order, whatever stands between them, and never with another message's. What
 *  its other blocks hold (a tool call's arguments, thinking) is not read. The blocks keep their number, order and kind,
 *  and a part nothing is covered in is the very one given. `values` is read once, at the first message of two text blocks
 *  or more. */
export function coveredAcross<T>(value: T, values: () => readonly string[] | undefined): T {
  let held: readonly string[] | undefined;
  const message = (content: readonly unknown[]): readonly unknown[] => {
    const blocks = content.filter(isTextBlock);
    if (blocks.length < 2) return content;
    held ??= (values() ?? []).filter((one) => one.length >= MIN_SECRET);
    const covered = held.length ? coveredEdges(blocks.map((block) => block.text), held) : undefined;
    if (!covered) return content;
    let at = 0;
    return content.map((one) => {
      if (!isTextBlock(one)) return one;
      const text = covered[at++]!;
      return text === one.text ? one : { ...one, text };
    });
  };
  const walk = (one: unknown): unknown => {
    if (Array.isArray(one)) {
      let out: unknown[] | undefined;
      for (let at = 0; at < one.length; at++) {
        const next = walk(one[at]);
        if (next !== one[at]) (out ??= [...one])[at] = next;
      }
      return out ?? one;
    }
    if (one === null || typeof one !== "object" || Object.getPrototypeOf(one) !== Object.prototype) return one;
    const record = one as Record<string, unknown>;
    if (typeof record.role === "string" && Array.isArray(record.content)) {
      const content = message(record.content);
      return content === record.content ? one : { ...record, content };
    }
    let out: Record<string, unknown> | undefined;
    for (const key of Object.keys(record)) {
      const next = walk(record[key]);
      if (next !== record[key]) Object.defineProperty((out ??= { ...record }), key, { value: next, enumerable: true, writable: true, configurable: true });
    }
    return out ?? one;
  };
  return walk(value) as T;
}

/** Every string inside `value` cut by `cut`: what the run's process writes, as the runner's redactor would cut it in a
 *  loop of its own (rule three: no secret the runner holds is written). `names`: each object's and map's names too (a
 *  model may write a value as a JSON name); two names cut to one are both kept, the later ones numbered. A number that
 *  shows a value `cut` holds (a key of digits alone, quoted as a JSON number: redact/answer.ts heldNumber) is "[redacted]".
 *  A value a message says over several text blocks is covered first (coveredAcross). */
export function cutDeep<T>(value: T, cut: Redact, names = false): T {
  // The values `cut` holds, read once for the whole of `value` at its first number.
  let held: readonly string[] | null | undefined;
  const shows = (number: number | bigint): boolean => {
    const text = String(number);
    if (held === undefined) held = cut.heldValues?.() ?? null;
    if (!held) return cut(text) !== text;
    // Digits shorter than any held value can't hold one, in any form; only the same number written otherwise can.
    if (text.length < MIN_SECRET) return held.some((secret) => secret.trim() !== "" && Number(secret) === Number(number));
    return heldNumber(number, held);
  };
  const named = (taken: (name: string) => boolean, key: string): string => {
    const once = names ? cut(key) : key;
    let name = once;
    for (let n = 2; taken(name); n++) name = `${once} (${n})`;
    return name;
  };
  const walk = (one: unknown): unknown => {
    if (typeof one === "string") return cut(one);
    if (typeof one === "number" || typeof one === "bigint") return shows(one) ? "[redacted]" : one;
    if (one === null || typeof one !== "object") return one;
    if (ArrayBuffer.isView(one) || one instanceof Date || one instanceof RegExp || one instanceof ArrayBuffer) return one;
    if (Array.isArray(one)) return one.map(walk);
    if (one instanceof Map) {
      const out = new Map<unknown, unknown>();
      for (const [k, v] of one) out.set(typeof k === "string" ? named((name) => out.has(name), k) : k, walk(v));
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(one)) Object.defineProperty(out, named((name) => Object.hasOwn(out, name), key), { value: walk((one as Record<string, unknown>)[key]), enumerable: true, writable: true, configurable: true });
    return out;
  };
  return walk(coveredAcross(value, () => cut.heldValues?.())) as T;
}

/** The secrets a claim opened from the store (`env`, claimSecrets' environment for the run) held by `redact`, the run's
 *  one redactor, so a host tool's or a provider's error that echoes one is cut in the run's record, its end and its logs. */
export function holdClaimed(redact: HeldRedact, env: NodeJS.ProcessEnv): void {
  redact.hold(offeredSecrets(env));
  // A claim whose redactor does not hold a secret it opened is refused before anything of the run runs.
  mustSeed(redact);
  // A ChatGPT plan's tokens, each one as the claim reads or renews it.
  planOf(env)?.watch((tokens) => redact.hold(tokens));
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** A stage from the run's process as the runner writes it: what each take answers (a computer call's answer, read once
 *  by its route: Store.answerOf) cut in place (requestCut: each value `cut` holds, in every form, put as "[redacted]",
 *  the rest byte for byte, so a screen shot's or a file's base64 comes back whole); the rest of it cut by `cut`, as
 *  before. A `cut` that does not know its values cuts the answers with itself, whole (requestCut). `answersCut`: the cut
 *  of the answers made already (a worker's, run-cut-pool.ts), in place of the one made here from `cut`. */
export function stagedCut(staged: unknown, cut: Redact, answersCut?: Redact): unknown {
  if (!isRecord(staged) || !Array.isArray(staged.take) || !staged.take.some((one) => isRecord(one) && one.answer !== undefined)) return cutDeep(staged, cut);
  const answers = answersCut ?? answersCutOf(cut);
  const { take, ...rest } = staged;
  return {
    ...cutDeep(rest, cut),
    take: take.map((one: unknown) => {
      if (!isRecord(one) || one.answer === undefined) return cutDeep(one, cut);
      const { answer, ...fields } = one;
      return { ...cutDeep(fields, cut), answer: cutDeep(answer, answers) };
    }),
  };
}

/** The cut stagedCut gives a take's answer: `cut` in place (requestCut), knowing `cut`'s values; `cut` itself when it
 *  knows none. */
export function answersCutOf(cut: Redact): Redact {
  if (!cut.heldValues) return cut;
  const inPlace = requestCut(cut);
  return withHeldValues((text) => inPlace(text), cut.heldValues);
}

// ---------------------------------------------------------------------------------------------------------------------
// A head of a long text, cut on the runner's event loop. The runner shows a bounded head of what a run hands it (a log
// line, an error, a run's summary, a span's name or content, a live view's ids) and cuts no more of it than it shows: a
// whole cut of a text of megabytes holds the loop for seconds, and with it the renewals of every claim the runner holds.

/** The most characters of a run's text the runner shows as a head (headCut): a log line, an error, a run's summary. */
export const SHOWN_HEAD_CHARS = 16_384;

/** What stands where the runner shows no more of a text: its size, in UTF-8 bytes, never any of its words. */
export const leftOutNote = (bytes: number): string => `[${bytes} bytes in all; the rest is not shown]`;

/** The UTF-8 bytes of `text`, counted without encoding it. */
export const bytesOf = (text: string): number => Buffer.byteLength(text, "utf8");

/** The widest form a value of `values` takes in text (held-form.ts): a value that starts in a stretch of text ends within
 *  this many characters past it, in every form a cut finds. */
export { widestForm };

/** The most characters past a shown head's bound that a secret found by its shape alone, with no value held for it
 *  (redact/match.ts SECRET_SHAPES: a key by its prefix and fixed length, a JWT, a URL's password), needs read for its
 *  shape to be found: a fixed-length key whole, a JWT's first two parts and a head of its third, a URL's password to its
 *  "@". A shape that starts before the bound and ends past the read is not found, and a head of it would show. A private
 *  key block needs none of it: one with no END line in reach is cut through its body's lines. */
export const SHAPE_REACH = 8_192;

/** `text` cut by `cut`, read no further than `keep` characters and the wider of SHAPE_REACH and the widest form of a
 *  value `cut` holds past them. Text within `keep` and that widest form: as `cut` makes it, whole. Longer: what the cut
 *  makes of the read, as far as it comes from text before `keep`, then leftOutNote. Every value that starts before `keep`
 *  ends inside the read, so it is found whole and cut, and so is every secret found by its shape alone (SHAPE_REACH);
 *  and each "[redacted]" put in moves what follows by at most two characters right (a value is MIN_SECRET long at
 *  least) or left by what it took, so the output's first `keep - shift` characters come from text before `keep` (the
 *  rule redactedLive keeps a streamed tail back by). A `cut` that does not know its values (no heldValues) cuts text of
 *  at most `keep` characters and shows only leftOutNote for a longer one: with no widest form known, no head of it is
 *  shown. Cuts at most `keep` plus the wider of SHAPE_REACH and the widest form, however long `text` is. `bytes`: the
 *  whole line's size when `text` is only its head (a line read in part, output-lines.ts): its note says that size, and
 *  it always has one. */
export function headCut(cut: Redact, text: string, keep: number, bytes?: number): string {
  const values = cut.heldValues?.();
  if (values === undefined) return text.length <= keep && bytes === undefined ? cut(text) : leftOutNote(bytes ?? bytesOf(text));
  const widest = widestForm(values);
  if (text.length <= keep + widest && bytes === undefined) return cut(text);
  const read = text.slice(0, keep + Math.max(widest, SHAPE_REACH));
  const out = cut(read);
  const shift = read.length - out.length + 2 * (out.split("[redacted]").length - 1);
  let shown = Math.max(0, Math.min(out.length, keep - shift));
  // Never half of a character written as a surrogate pair.
  if (shown > 0 && shown < out.length && (out.charCodeAt(shown - 1) & 0xfc00) === 0xd800) shown -= 1;
  return `${out.slice(0, shown)}${leftOutNote(bytes ?? bytesOf(text))}`;
}

/** `text` as one line of text: each line break (\r, \n, U+2028, U+2029) and every other control character but the tab
 *  (C0, DEL, C1: a terminal's escape sequences among them) written as its escape (\n, \r, \u001b, ...), so what a line
 *  holds is shown as text and never as a line of its own or a terminal's command. Applied after a cut (headCut), never
 *  before: a cut finds a held value as the run wrote it, and a value holding a character JSON leaves raw (U+2028, DEL,
 *  C1) is not found once escaped, so the whole line would be redacted. */
export function oneLine(text: string): string {
  return text.replace(/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u2028\u2029]/g, (c) => (c === "\n" ? "\\n" : c === "\r" ? "\\r" : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
}
