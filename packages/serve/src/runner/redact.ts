// The runner's one redactor (the secrets decision's rule three: no log, journal entry or export carries a secret value).
// A thrown error's text reaches a run's row and its journal end (runner.ts endRun and a loop it cannot make, the adapter
// loop's failed end), the runner's events, and the model route's error text that pi records. Each passes through the one
// function made here, which puts "[redacted]" in place of every secret value the runner holds, in every form a value
// can take in text (key-refusal.ts redactedAnswer: as written, JSON-escaped, base64, hex and percent-encoded).
import { isUtf8 } from "node:buffer";
import { heldNumber, redactedAnswer } from "../key-refusal.js";
import { heldNeedles, MIN_SECRET, valueMatcher } from "../learn/secrets.js";
import { cutAt, merged } from "../redact/match.js";
import { heldSpans } from "../secret-rules.js";
import { hostSecrets, keptSecrets, offeredHostSecrets, SECRET_NAMES } from "../secrets.js";
import { planOf } from "../chatgpt-plan.js";
import { ClaimRefused } from "./loop-contract.js";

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

/** What leaves text as it is: a runner given no secrets to cut. */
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

/** The redactor over `values`: each one, in every form, replaced with "[redacted]"; one shorter than MIN_SECRET,
 *  whitespace aside, is left out. With none, text is left as it is. `offered`: each one it can cut, read apart from what
 *  it keeps (mustSeed). */
export function secretRedactor(values: readonly string[]): Redact {
  const kept = [...new Set(values.filter(cuttable))];
  const offered = [...new Set(values.filter(cuttable))];
  if (offered.length === 0) return keepText;
  return withOffered(withHeldValues((text) => (text && kept.length ? redactedAnswer(text, kept) : text), () => kept), () => offered);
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
 *  holds more). A redactor that does not know its values cuts `text` with itself, whole. */
export function requestCut(redact: Redact): (text: string) => string {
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
    values = [...now];
    kept.clear();
    keptChars = 0;
    const needles = heldNeedles(values);
    left = valueMatcher(values);
    shortest = Math.min(...[...needles.forms, ...needles.hexes, ...needles.folds].filter(Boolean).map((form) => form.length));
  };
  return (text) => {
    if (!text) return text;
    const now = redact.heldValues?.();
    if (now === undefined) return redact(text);
    ready(now);
    if (values.length === 0 || text.length < shortest) return text;
    const known = kept.get(text);
    if (known !== undefined) return known;
    const out = cutOf(text, values, left);
    if (text.length >= CUT_KEPT_MIN && text.length <= CUT_KEPT_CHARS) {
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

/** `text` as requestCut sends it, over `values` and their whole-text matcher `left`: "[redacted]" whole when it holds
 *  more percent escapes than PERCENT_CAP (read before anything else, so a text of millions is never read), when a held
 *  value stands in it after its in-place cuts, when a decoding of it holds one (decodedReads, each read with `left`),
 *  or when its decodings come to more than READ_BUDGET characters; else its in-place cut. */
function cutOf(text: string, values: readonly string[], left: (text: string) => boolean): string {
  if (escapesOver(text, PERCENT_CAP)) return "[redacted]";
  const spans = merged(heldSpans(text, values));
  const cut = spans.length ? cutAt(text, spans) : text;
  if (left(cut)) return "[redacted]";
  const reads = decodedReads(cut);
  return reads === undefined || reads.some(left) ? "[redacted]" : cut;
}

/** The most percent escapes requestCut reads in one text: the whole-text matcher reads each one decoded (~2.5 s for a
 *  million), so a text with more is sent as "[redacted]" whole, unread. */
export const PERCENT_CAP = 262_144;
/** The most characters of decodings requestCut reads for one text (decodedReads): past it the text is "[redacted]". */
export const READ_BUDGET = 1_000_000;
/** The shortest piece of decoded text read: a held value is MIN_SECRET characters or more in every form. */
const PIECE_MIN = MIN_SECRET;
/** The shortest run of printable ASCII read from decoded binary bytes: random bytes (an image's) seldom hold one. */
const BINARY_PIECE_MIN = 16;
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
 *  `text` holds no run. Found by a scan, not a regular expression, so a run of any length (an image's) is read. */
function base64Decoded(text: string): string | undefined {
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
        const piece = readable(Buffer.from(offset ? run.slice(offset) : run, "base64"));
        if (piece) out.push(piece);
      }
    }
    at = end;
  }
  return out.length ? out.join("\n") : undefined;
}

/** The text of decoded `bytes`. Text (UTF-8 throughout) is itself, cut at each control character (tab and line
 *  breaks aside) into pieces of PIECE_MIN characters or more; binary bytes (an image's, compressed, so read as random)
 *  give only their runs of printable ASCII of BINARY_PIECE_MIN bytes or more (a PNG's text chunk, a PDF's strings).
 *  One piece to a line. */
function readable(bytes: Buffer): string {
  return isUtf8(bytes) ? piecesOf(bytes.toString("utf8")) : asciiRuns(bytes, BINARY_PIECE_MIN);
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
 *  not read. Each decoding is shorter than what it was read from, or a few alignments of it, so the reads end. */
export function decodedReads(text: string, budget = READ_BUDGET): string[] | undefined {
  const seen = new Set<string>([text]);
  let spent = 0;
  let level = [text];
  while (level.length > 0) {
    const next: string[] = [];
    for (const read of level) {
      for (const decoded of [percentDecoded(read), base64Decoded(read)]) {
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
   *  each carried value, in each form found in place, put as "[redacted]", and the rest of the text as it came. What it
   *  cuts is the run's journal as written, which holds a harness's own state too (a CLI's mirrored rollout, a record kept
   *  as pieces named by its text's sha256): text that holds no carried value must reach the store as it came. */
  carried(runId: string): Redact | undefined;
  /** Forget what run `runId` carried, once the runner lets its claim go: a later run's writes are never cut of it. The
   *  values stay held (`hold`). */
  dropCarried(runId: string): void;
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
  /** Each run's carried values and their cut, made at its first use after a carry. */
  const carried = new Map<string, { values: Set<string>; cut?: Redact }>();
  const cut = ((text: string) => {
    const once = base(text);
    return once && held.size ? redactedAnswer(once, [...held]) : once;
  }) as HeldRedact;
  /** Every value handed to `hold` that a redactor can cut, read apart from what it keeps (mustSeed). */
  const offered = new Set<string>();
  cut.hold = (values) => {
    for (const value of values) {
      if (!cuttable(value)) continue;
      offered.add(value);
      held.add(value);
    }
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
    if (!run.cut) {
      const values = secretRedactor([...run.values]);
      run.cut = withHeldValues(requestCut(values), () => values.heldValues?.() ?? []);
    }
    return run.cut;
  };
  cut.dropCarried = (runId) => void carried.delete(runId);
  // Its values are the base's and every one held since; a base that does not know its own leaves them unknown.
  const known = base.heldValues;
  if (known) withHeldValues(cut, () => [...new Set([...known(), ...held])]);
  withOffered(cut, () => [...new Set([...(base.offered?.() ?? []), ...offered])]);
  return cut;
}

/** The cut of a record's data a native journal on run `runId`'s sessions makes before it names and writes the record
 *  (SessionWriter.cut): the runner's own cut of the run's journal (runner.ts carriedOut, cutDeep with names) over what
 *  the run carries, read at each record, so a value carried after the session opened is cut too. The runner cuts the
 *  commit again as it writes it, and that cut finds nothing in text this one already cut, so a record kept as pieces is
 *  stored as the text its name was made from. Undefined while the run carries nothing: its records are written as they
 *  come. */
export function carriedRecordCut(redact: Pick<HeldRedact, "carried">, runId: string): (data: unknown) => unknown {
  return (data) => {
    const carried = redact.carried(runId);
    return carried ? cutDeep(data, carried, true) : data;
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

/** In a run's own process: carry into `redact`, for run `runId`, the values `env` holds under the names CARRIED_NAMES_ENV
 *  lists, so the native journals of the run's sessions cut them before they name a record (carriedRecordCut), as its
 *  runner cuts them from every commit. The variable is taken off `env`. */
export function carryNamed(redact: Pick<HeldRedact, "carry">, runId: string, env: NodeJS.ProcessEnv): void {
  const names = (env[CARRIED_NAMES_ENV] ?? "").split(",").filter(Boolean);
  delete env[CARRIED_NAMES_ENV];
  const values = names.flatMap((name) => (env[name] ? [env[name]] : []));
  if (values.length) redact.carry(runId, values);
}

/** Every string inside `value` cut by `cut`: what the run's process writes, as the runner's redactor would cut it in a
 *  loop of its own (rule three: no secret the runner holds is written). `names`: each object's and map's names too (a
 *  model may write a value as a JSON name); two names cut to one are both kept, the later ones numbered. A number that
 *  shows a value `cut` holds (a key of digits alone, quoted as a JSON number: key-refusal.ts heldNumber) is "[redacted]". */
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
  return walk(value) as T;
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
