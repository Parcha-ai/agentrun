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
 *  answer redactor puts a text it cannot cut. So is a text whose decodings hold one (decodedReads: a value percent-encoded
 *  twice or three times, base64 of a percent-encoded value, base64 of its base64). Its forms are found again only when
 *  the values change (a claim holds more). A redactor that does not know its values cuts `text` with itself, whole. */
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
    const spans = merged(heldSpans(text, values));
    const cut = spans.length ? cutAt(text, spans) : text;
    const out = left(cut) || decodedReads(cut).some((read) => values.some((value) => read.includes(value))) ? "[redacted]" : cut;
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

/** How many times decodedReads decodes a text again. */
const DECODE_DEPTH = 3;
/** A run of percent-encoded bytes, and a run a base64 or base64url decoder reads (12 characters or more: 9 bytes). */
const PERCENT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;
const BASE64_RUN = /[A-Za-z0-9+/_-]{12,}={0,2}/g;

/** `text` with each run of percent-encoded bytes decoded as UTF-8; undefined when it holds none. */
const percentDecoded = (text: string): string | undefined =>
  /%[0-9A-Fa-f]{2}/.test(text) ? text.replace(PERCENT_RUN, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8")) : undefined;

/** Each run of `text` a base64 or base64url decoder reads, decoded as UTF-8, one to a line; undefined when it holds none. */
const base64Decoded = (text: string): string | undefined => {
  const runs = text.match(BASE64_RUN);
  return runs ? runs.map((run) => Buffer.from(run.replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8")).join("\n") : undefined;
};

/** What a reader gets back from `text` by decoding it again and again, up to `depth` times: its percent-encoded runs
 *  decoded, and its base64 runs decoded, each of those decoded the same way in turn (`%256E` read as `%6E`, then `n`;
 *  base64 of `%6E...` read as `%6E...`; base64 of base64). `text` itself is not among them. A matcher that reads one
 *  level of each encoding (valueMatcher) reads `text`; each of these is read for a held value as it stands, which costs
 *  little on a large one (an image's base64 decoded is its bytes). */
export function decodedReads(text: string, depth = DECODE_DEPTH): string[] {
  const seen = new Set<string>([text]);
  let level = [text];
  for (let round = 0; round < depth && level.length > 0; round++) {
    const next: string[] = [];
    for (const read of level) {
      for (const decoded of [percentDecoded(read), base64Decoded(read)]) {
        if (decoded === undefined || seen.has(decoded)) continue;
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
    return (run.cut ??= secretRedactor([...run.values]));
  };
  cut.dropCarried = (runId) => void carried.delete(runId);
  // Its values are the base's and every one held since; a base that does not know its own leaves them unknown.
  const known = base.heldValues;
  if (known) withHeldValues(cut, () => [...new Set([...known(), ...held])]);
  withOffered(cut, () => [...new Set([...(base.offered?.() ?? []), ...offered])]);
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
  // A claim whose redactor does not hold a secret it opened is refused before anything of the run runs.
  mustSeed(redact);
  // A ChatGPT plan's tokens, each one as the claim reads or renews it.
  planOf(env)?.watch((tokens) => redact.hold(tokens));
}
