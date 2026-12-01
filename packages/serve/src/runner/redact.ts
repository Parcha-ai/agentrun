// The runner's one redactor (the secrets decision's rule three: no log, journal entry or export carries a secret value).
// A thrown error's text reaches a run's row and its journal end (runner.ts endRun and a loop it cannot make, the adapter
// loop's failed end), the runner's events, and the model route's error text that pi records. Each passes through the one
// function made here, which puts "[redacted]" in place of every secret value the runner holds, in every form a value
// can take in text (key-refusal.ts redactedAnswer: as written, JSON-escaped, base64, hex and percent-encoded).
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
export type Redact = ((text: string) => string) & { readonly heldValues?: () => readonly string[]; readonly offered?: () => number };

/** `cut` answering `heldValues()`, the function defined not enumerable: JSON.stringify and util.inspect of the redactor,
 *  or of an object holding it, show no value it holds. */
function withHeldValues(cut: (text: string) => string, heldValues: () => readonly string[]): Redact {
  return Object.defineProperty(cut, "heldValues", { value: heldValues, enumerable: false });
}

/** `cut` answering `offered()`: how many values it was handed, those it left out (shorter than MIN_SECRET) included. Not
 *  enumerable, as heldValues. */
function withOffered<R extends Redact>(cut: R, offered: () => number): R {
  return Object.defineProperty(cut, "offered", { value: offered, enumerable: false });
}

/** What leaves text as it is: a runner given no secrets to cut. */
export const keepText: Redact = withHeldValues((text) => text, () => []);

/** How many values `values` holds that are any secret at all: whitespace alone is none. */
const offeredOf = (values: readonly string[]): number => new Set(values.filter((value) => value.trim() !== "")).size;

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
 *  them (whitespace alone is none): what the runner's redactor is offered, which leaves the short ones out and counts
 *  them (Redact.offered, mustSeed). */
export function offeredSecrets(env: NodeJS.ProcessEnv, extra: readonly string[] = []): string[] {
  return offeredHostSecrets(env, [...SECRET_NAMES.map((name) => env[name] ?? ""), ...extra]);
}

/** The redactor over `values`: each one, in every form, replaced with "[redacted]". With none, text is left as it is.
 *  It counts every value it was handed (`offered`), one it leaves out (shorter than MIN_SECRET) too. */
export function secretRedactor(values: readonly string[]): Redact {
  const kept = [...new Set(values.filter((value) => value.replace(/\s+/g, "").length >= MIN_SECRET))];
  const offered = offeredOf(values);
  if (kept.length === 0) return offered === 0 ? keepText : withOffered(withHeldValues((text) => text, () => []), () => offered);
  return withOffered(withHeldValues((text) => (text ? redactedAnswer(text, kept) : text), () => kept), () => offered);
}

/** The redactor over every secret this process's environment holds (offeredSecrets): a runner's default when it is
 *  handed none, so a runner started with none still cuts the keys it was started with. The one place the runner's
 *  redactor reads the environment; runner.ts reads no environment or argv itself. */
export const processSecretRedactor = (): Redact => secretRedactor(offeredSecrets(process.env));

/** The words a claim is refused in when the runner holds a secret its redactor cuts none of (mustSeed). */
export const UNSEEDED_WORDS = "This run did not start: the runner holds secrets, but each one is shorter than 8 characters, so its redactor would cut none of them from the run's model requests and records. Give the runner its secrets in full, or remove the short ones.";

/** A throw (ClaimRefused, in UNSEEDED_WORDS) when `redact` holds no value to cut while it was handed one or more (each
 *  shorter than MIN_SECRET, so left out): a runner that holds a secret never runs a claim with a redactor that cuts
 *  nothing. A redactor that knows neither its values nor what it was handed (a caller's own) is its caller's to vouch for. */
export function mustSeed(redact: Redact): void {
  const values = redact.heldValues?.();
  if (values === undefined || values.length > 0) return;
  if ((redact.offered?.() ?? 0) > 0) throw new ClaimRefused(UNSEEDED_WORDS);
}

/** The cut of a run's model requests (ModelPort.cutRequest): `text` with every place a value `redact` holds stands, in
 *  each form its held rule finds in place (secret-rules.ts heldSpans: as written, JSON-escaped, base64 and base64url at
 *  each offset, percent-encoded, hex, folded, split by one run of blanks), put as "[redacted]", and the rest of the text
 *  as it was, so a request stays the request it was (an image's base64, a tool's arguments) less the secrets in it. A
 *  text that still holds a held value after those cuts, in a form no cut in place covers (a value some of whose letters
 *  are percent-encoded, as a URL may carry it: valueMatcher reads it decoded), is put as "[redacted]" whole, as the
 *  answer redactor puts a text it cannot cut; with `left: "throw"`, it throws HeldLeft instead (a file, refused rather
 *  than replaced). Its forms are found again only when the values change (a claim holds more). A redactor that does not
 *  know its values cuts `text` with itself, whole (with `left: "throw"`, a text it changes throws HeldLeft). `keep:
 *  false` keeps no cut (a file's text, cut once as it is written). */
export function requestCut(redact: Redact, options: { readonly keep?: boolean; readonly left?: "redact" | "throw" } = {}): (text: string) => string {
  const keep = options.keep !== false;
  const throws = options.left === "throw";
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
    if (now === undefined) {
      const whole = redact(text);
      if (throws && whole !== text) throw new HeldLeft();
      return whole;
    }
    ready(now);
    if (values.length === 0 || text.length < shortest) return text;
    const known = kept.get(text);
    if (known !== undefined) return known;
    const spans = merged(heldSpans(text, values));
    const cut = spans.length ? cutAt(text, spans) : text;
    const holds = left(cut);
    if (holds && throws) throw new HeldLeft();
    const out = holds ? "[redacted]" : cut;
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

/** What requestCut with `left: "throw"` throws: the text holds a held value in a form no cut in place covers. Its words
 *  carry none of the text. */
export class HeldLeft extends Error {
  constructor() {
    super("the text holds a value the runner keeps secret in a form that can't be cut where it stands");
    this.name = "HeldLeft";
  }
}

/** Whether bytes read one to a character (latin1, a file that is not UTF-8 text) hold a value `redact` holds, in a form
 *  the held rule finds in place (heldSpans: as written, JSON-escaped, base64 and base64url, percent-encoded, hex, folded,
 *  split by blanks). Each encoded form is made from the value itself, as its UTF-8 bytes encode (a value past ASCII's
 *  base64, hex or percent-encoding is ASCII, read the same either way); its raw bytes are found by its UTF-8 bytes read
 *  one to a character too. Not the decoded reads requestCut adds for text: on bytes that are no text they cost about 50
 *  ms a kilobyte. A redactor that does not know its values: whether it changes them. */
export function bytesHold(redact: Redact): (latin1: string) => boolean {
  const known = redact.heldValues;
  if (known === undefined) return (latin1) => redact(latin1) !== latin1;
  return (latin1) => {
    const values = known();
    if (values.length === 0) return false;
    const spelled = values.map((value) => Buffer.from(value, "utf8").toString("latin1"));
    return heldSpans(latin1, [...new Set([...values, ...spelled])]).length > 0;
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
  /** The cut of what run `runId` carried (`carry`), or undefined while it carried none. */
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
  /** Every value handed to `hold`, kept or left out. */
  const offered = new Set<string>();
  cut.hold = (values) => {
    for (const value of values) {
      if (value.trim() !== "") offered.add(value);
      if (value.replace(/\s+/g, "").length >= MIN_SECRET) held.add(value);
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
    return (run.cut ??= secretRedactor([...run.values]));
  };
  cut.dropCarried = (runId) => void carried.delete(runId);
  // Its values are the base's and every one held since; a base that does not know its own leaves them unknown.
  const known = base.heldValues;
  if (known) withHeldValues(cut, () => [...new Set([...known(), ...held])]);
  withOffered(cut, () => (base.offered?.() ?? 0) + offered.size);
  return cut;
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
  // A claim that opened secrets its redactor cuts none of is refused before anything of the run runs.
  mustSeed(redact);
  // A ChatGPT plan's tokens, each one as the claim reads or renews it.
  planOf(env)?.watch((tokens) => redact.hold(tokens));
}
