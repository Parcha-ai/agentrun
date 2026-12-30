// Content capture on a run's GenAI trace: opt-in, off by default, on the runs whose loop traces its session's events (a
// pi or CLI harness: runner/adapter-loop.ts). The pinned conventions (semantic-conventions-genai
// v0.1.0, gen-ai-spans.md "Content capture configuration") keep a model's instructions, inputs and outputs, and a tool
// call's arguments and result, off a span unless the person running the instrumentation opts in. Here that is the
// runner's environment (contentOn), read where the runner makes its tracing (tracer.ts made); no run is handed the
// variable (runner/main.ts runEnv drops every OTEL_*), and a run's own process captures only when its runner says so
// (run-child-host.ts, tracer.ts postedTracing).
//
// On, a claim's trace carries:
//   invoke_agent  gen_ai.system_instructions  the session's system prompt, a text part per piece
//                 gen_ai.input.messages       each message the run's model was given in the claim (its input, a
//                                             follow-up, a steer), as role `user`
//                 gen_ai.output.messages      each message of the model's text in the claim, as role `assistant`
//   execute_tool  gen_ai.tool.call.arguments  the call's arguments, as JSON, the text each typing action types into a
//                                             page in place of its marker (maskTypedText); arguments that are no
//                                             whole JSON value, their marker alone
//                 gen_ai.tool.call.result     its result, for a call that succeeded (the conventions' rule)
// A chat span carries none: a request's body is its harness's wire, which the runner's proxy passes on unread.
//
// Every string goes through the run's redactor (the runner's, which holds the run's secrets) before it is cut, and so does
// each attribute's whole value as it is written (checked), so a value split across strings or messages is cut too; each
// attribute's value is at most CONTENT_MAX bytes of UTF-8, the JSON the conventions' schemas describe as a string (the
// OpenTelemetry JS API holds no structured attribute value). A message list keeps its newest messages (MESSAGES_MAX at
// most) and cuts each message's text alike until it fits; any other value is cut at its end. A cut ends in CUT_MARK.
// No @opentelemetry module is imported here.
import { cutDeep } from "../runner/redact.js";

/** The most bytes (UTF-8) of one content attribute's value. */
export const CONTENT_MAX = 16_384;

/** The most messages of each list (input, output) one claim's span keeps: its newest. */
export const MESSAGES_MAX = 64;

/** What a cut value ends in. */
export const CUT_MARK = "…[cut]";

/** The most characters of one piece of content held before it is redacted and cut (a message's text as its deltas
 *  come, a value a run's process posts): past it, the rest is dropped as it comes. Four times CONTENT_MAX: an attribute
 *  keeps at most CONTENT_MAX bytes of a piece, so a held value split where the rest was dropped lies past half of what
 *  is held (redacted), far past what is kept; and the runner's redactor reads no more than this of a piece on its event
 *  loop, where a whole cut of a megabyte holds every claim's renewals for seconds. */
export const HELD_MAX = 65_536;

/** The values of the conventions' variable (OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT) that put content on spans. */
const SPAN_VALUES: ReadonlySet<string> = new Set(["span_only", "span_and_event"]);

/** Whether `env` (the runner's) opts in to content on spans: OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT, the pinned
 *  conventions' variable, decides when it is set (SPAN_ONLY or SPAN_AND_EVENT, in any case; NO_CONTENT, EVENT_ONLY and
 *  any other value are off: no span event is ever made). Unset, OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true,
 *  the variable OpenTelemetry's GenAI instrumentations read, turns it on. Nothing else does. */
export function contentOn(env: NodeJS.ProcessEnv): boolean {
  const semconv = env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT?.trim();
  if (semconv) return SPAN_VALUES.has(semconv.toLowerCase());
  return env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT?.trim().toLowerCase() === "true";
}

type Redact = (text: string) => string;
const same: Redact = (text) => text;
const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/** `text` held to HELD_MAX characters, never splitting a surrogate pair: what is kept of a piece of content before its
 *  redaction (the rest dropped as it comes). */
export function held(text: string): string {
  return text.length <= HELD_MAX ? text : cutAt(text, HELD_MAX);
}

/** Whether `text` may have lost its tail to `held`, here or in the process that posted it: it is as long as that leaves
 *  one, a unit less where the cut would have split a surrogate pair. */
const full = (text: string): boolean => text.length >= HELD_MAX - 1;

/** The first `units` UTF-16 code units of `text`, one fewer where the last would split a surrogate pair. */
function cutAt(text: string, units: number): string {
  let end = Math.max(0, Math.min(units, text.length));
  const last = text.charCodeAt(end - 1);
  if (end > 0 && end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** `text` at most `max` bytes of UTF-8: as it is when it fits, else its longest head that fits with CUT_MARK after it. */
export function cutBytes(text: string, max: number = CONTENT_MAX): string {
  if (bytes(text) <= max) return text;
  const budget = max - bytes(CUT_MARK);
  if (budget <= 0) return "";
  // Each code unit is a byte at least, so the head that fits is at most `budget` units.
  let [low, high] = [0, Math.min(text.length, budget)];
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (bytes(cutAt(text, mid)) <= budget) low = mid;
    else high = mid - 1;
  }
  return `${cutAt(text, low)}${CUT_MARK}`;
}

/** A redacted piece of content: `text` through `redact`, once whole. One that was held past HELD_MAX (`cut`) lost its
 *  tail before it was redacted, where a held value may have been split; it is kept only while its redaction leaves more
 *  than half of it, so that tail is far past the CONTENT_MAX its attribute keeps. */
function redacted(text: string, redact: Redact, cut: boolean): string {
  const out = redact(text);
  if (!cut) return out;
  if (out.length <= HELD_MAX / 2) return CUT_MARK;
  const end = countedEnd(out);
  return end >= CONTENT_MAX ? out : end > 0 ? `${cutAt(out, end)}${CUT_MARK}` : CUT_MARK;
}

/** What is not counted of a cut text's end: whitespace, and characters that render as nothing. */
const UNCOUNTED = /[\s\p{Default_Ignorable_Code_Point}]{1,4096}/gu;
/** The most of `text`'s head a cut text may show: HELD_MAX / 2 less CONTENT_MAX counted characters stand after it. */
function countedEnd(text: string): number {
  let left = HELD_MAX / 2 - CONTENT_MAX;
  let end = text.length;
  while (end > 0 && left > 0) {
    const from = cutAt(text, Math.max(0, end - Math.min(4096, left))).length;
    left -= text.slice(from, end).replace(UNCOUNTED, "").length;
    end = from;
  }
  return left > 0 ? 0 : end;
}

/** `text` (an attribute's value, its strings each redacted already) through `redact` once more, whole: a held value
 *  split across its strings (a JSON value's, a message list's) is one the redactor's whole-text rule finds only here. As
 *  it was when nothing is found; else the redactor's cut (`[redacted]` whole, where it cannot cut in place), at most
 *  CONTENT_MAX bytes. */
function checked(text: string, redact: Redact): string {
  const out = redact(text);
  return out === text ? text : cutBytes(out);
}

/** A tool call's arguments or result as its attribute holds it: JSON text read as JSON has each of its strings (and its
 *  names) through `redact`, and is written again, then checked whole (checked); any other text is redacted whole. Then
 *  cut at CONTENT_MAX. */
export function capturedValue(text: string, redact: Redact = same): string {
  const cut = full(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return cutBytes(redacted(text, redact, cut));
  }
  if (cut) return CUT_MARK;
  return checked(cutBytes(JSON.stringify(cutDeep(value, redact, true))), redact);
}

/** The actions that type text into a page: a tool call's object naming one of these (its `op`, `action`, `kind`,
 *  `command` or `type`), in any key order, has typed text in its TYPED_TEXT_KEYS. */
export const TYPING_OPS: ReadonlySet<string> = new Set(["fill", "type", "type_text", "insert_text", "press_text", "send_keys", "fill_form", "press", "press_key", "select", "select_option"]);
/** Tools named for typing (`browser_type`, `mcp__browser__fill_form`, `fill`, the name after its last `__` and any
 *  `browser_` prefix): their TYPED_TEXT_KEYS hold typed text, at the top and in each object of a list (a form's fields). */
const TYPING_TOOLS: ReadonlySet<string> = new Set([...TYPING_OPS].filter((op) => op !== "press_text"));
/** An object's typed fields and its action keys, named in any case (`Value`, `OP`). */
const TYPED_TEXT_KEYS: ReadonlySet<string> = new Set(["value", "values", "text", "keys", "key", "input", "option", "options"]);
const ACTION_KEYS: ReadonlySet<string> = new Set(["op", "action", "kind", "command", "type"]);
// A string that types into a page is a program (or a fragment of one) that calls a typing method (`.fill(`, `.fill (`,
// `.fill.bind(`, `.evaluate(` and `$eval(`, which can set a value directly, `keyboard.down(`), assigns a `value`
// (`.value =`, `['value'] =`), quotes a typing action, or has an action key naming type, select or press. It is
// replaced whole, since a program's typed text can sit in a variable, a template or an argument in any order. Plain
// substring tests and one regular expression whose quantifiers are all bounded, so the cost stays linear in its length.
const SCRIPT_TYPING_NAMES = ["fill_form", "sendkeys(", "send_keys("];
const SCRIPT_TYPING_LITERALS = [...TYPING_OPS].filter((op) => !["type", "select", "press"].includes(op)).flatMap((op) => ["'", '"', "`"].map((quote) => `${quote}${op}${quote}`));
export const SCRIPT_TYPING = new RegExp(
  [
    String.raw`\.\s{0,16}(?:fill|type|press|presssequentially|inserttext|selectoption|settext|evaluate|evaluatehandle|evalonselector|\$eval|\$\$eval|sendkeys|send_keys|down)\s{0,16}(?:\(|\.\s{0,16}(?:bind|call|apply)\b)`,
    String.raw`\.\s{0,16}value\s{0,16}=(?!=)`,
    String.raw`\[\s{0,8}["'` + "`" + String.raw`]value["'` + "`" + String.raw`]\s{0,8}\]\s{0,16}=(?!=)`,
    String.raw`\b(?:op|action|kind|command)["']?\s{0,8}[:=]\s{0,8}["'` + "`" + String.raw`](?:type|select|press)["'` + "`" + "]",
  ].join("|"),
);

/** What stands in for typed text on a span: a fixed marker and the text's length. */
export function typedTextMarker(text: unknown): string {
  return `[typed text, ${typeof text === "string" ? text.length : 0} chars]`;
}

/** What stands in for a string that types into a page (a code-mode program): a fixed marker and its length. */
export function typingScriptMarker(text: string): string {
  return `[script with typed text, ${text.length} chars]`;
}

/** What stands in for a tool call's arguments that never became whole JSON (a call its stream cut off). */
export function unparsedArgumentsMarker(text: string): string {
  return `[unparsed arguments, ${text.length} chars]`;
}

/** Whether `text` types into a page (SCRIPT_TYPING and the names and literals beside it), in any case. */
export function typesIntoAPage(text: string): boolean {
  const lowered = text.toLowerCase();
  return SCRIPT_TYPING_NAMES.some((name) => lowered.includes(name)) || SCRIPT_TYPING_LITERALS.some((literal) => lowered.includes(literal)) || SCRIPT_TYPING.test(lowered);
}

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node => typeof value === "object" && value !== null && !Array.isArray(value);

function maskFields(node: Node): void {
  for (const [key, value] of Object.entries(node)) {
    if (!TYPED_TEXT_KEYS.has(key.toLowerCase())) continue;
    if (typeof value === "string") node[key] = typedTextMarker(value);
    else if (Array.isArray(value)) node[key] = typedTextMarker(value.map(String).join(""));
  }
}

function maskNode(node: unknown): unknown {
  if (typeof node === "string") return typesIntoAPage(node) ? typingScriptMarker(node) : node;
  if (Array.isArray(node)) return node.map(maskNode);
  if (!isNode(node)) return node;
  const out: Node = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, maskNode(value)]));
  if (Object.entries(node).some(([key, value]) => ACTION_KEYS.has(key.toLowerCase()) && typeof value === "string" && TYPING_OPS.has(value.toLowerCase()))) maskFields(out);
  return out;
}

/** `value` (a tool call's arguments, read as JSON) with the text of every typing action in place of a marker: the typed
 *  fields of an object naming a TYPING_OPS action (in any key order) and of a tool named for typing, and the whole of
 *  any string that types into a page (typesIntoAPage). Text typed into a page (a password, a one-time code, an address)
 *  is data no secret list holds, so a span keeps where the text went and drops what it was. Everything else is as given. */
export function maskTypedText(tool: string | undefined, value: unknown): unknown {
  const masked = maskNode(value);
  const short = (tool ?? "").split("__").at(-1)!.toLowerCase().replace(/^browser_/, "");
  if (TYPING_TOOLS.has(short) && isNode(masked)) {
    maskFields(masked);
    for (const item of Object.values(masked)) if (Array.isArray(item)) for (const entry of item) if (isNode(entry)) maskFields(entry);
  }
  return masked;
}

/** A tool call's arguments as gen_ai.tool.call.arguments holds them, made only where content is captured: JSON text
 *  with the text it types into a page masked first (maskTypedText, by its tool's name `tool`), then capturedValue's
 *  redaction and cut. Arguments that are no whole JSON value (a call its stream cut off, a value past HELD_MAX) are
 *  their marker alone (unparsedArgumentsMarker), never the fragment. */
export function capturedArguments(text: string, tool: string | undefined, redact: Redact = same): string {
  if (full(text)) return unparsedArgumentsMarker(text);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unparsedArgumentsMarker(text);
  }
  return checked(cutBytes(JSON.stringify(cutDeep(maskTypedText(tool, value), redact, true))), redact);
}

/** `texts` (each redacted already) as the conventions' JSON of `shape`, at most CONTENT_MAX bytes: the newest of them
 *  (MESSAGES_MAX at most), each cut to the one length that lets them all fit, the oldest dropped while even their
 *  marks do not. None: undefined. */
function fitted(texts: readonly string[], shape: (text: string) => unknown): string | undefined {
  let kept = texts.slice(-MESSAGES_MAX);
  const written = (limit?: number) => JSON.stringify(kept.map((text) => shape(limit === undefined || text.length <= limit ? text : `${cutAt(text, limit)}${CUT_MARK}`)));
  while (kept.length) {
    const whole = written();
    if (bytes(whole) <= CONTENT_MAX) return whole;
    if (bytes(written(0)) <= CONTENT_MAX) {
      let [low, high] = [0, Math.max(...kept.map((text) => text.length))];
      while (low < high) {
        const mid = (low + high + 1) >> 1;
        if (bytes(written(mid)) <= CONTENT_MAX) low = mid;
        else high = mid - 1;
      }
      return written(low);
    }
    kept = kept.slice(1);
  }
  return undefined;
}

const textPart = (content: string) => ({ type: "text", content });

/** One claim's content for its invoke_agent span: the session's system prompt, the messages given to its model, the
 *  model's text, each redacted as it is kept (`redact`, the run's redactor), and its attributes (CONTENT_MAX each) at
 *  the claim's end. */
export function claimContent(redact: Redact = same) {
  let instructions: string[] | undefined;
  const inputs: string[] = [];
  const outputs: string[] = [];
  // The model's message being said, its deltas held to HELD_MAX.
  let saying = "";
  let sayingCut = false;
  const keep = (list: string[], text: string, cut: boolean) => {
    list.push(cutBytes(redacted(text, redact, cut)));
    if (list.length > MESSAGES_MAX) list.shift();
  };
  const said = () => {
    if (saying) keep(outputs, saying, sayingCut);
    [saying, sayingCut] = ["", false];
  };
  return {
    /** The session's system prompt: the first said in the claim (a restart's is the same). */
    instructions(parts: readonly string[]) {
      instructions ??= parts.slice(-MESSAGES_MAX).map((part) => cutBytes(redacted(held(part), redact, full(part))));
    },
    /** A message the run's model was given. */
    input(text: string) {
      keep(inputs, held(text), full(text));
    },
    /** A piece of the model's message. */
    text(delta: string) {
      if (sayingCut) return;
      saying += delta;
      if (full(saying)) [saying, sayingCut] = [held(saying), true];
    },
    /** The model's message ended (its text_end, a tool call after it, its turn's end): kept, unless it said nothing. */
    said,
    /** Its attributes, each at most CONTENT_MAX bytes; none for what the claim never said. */
    attributes(): Record<string, string> {
      said();
      const out: Record<string, string> = {};
      const system = instructions?.length ? fitted(instructions, textPart) : undefined;
      if (system) out["gen_ai.system_instructions"] = checked(system, redact);
      const given = fitted(inputs, (text) => ({ role: "user", parts: [textPart(text)] }));
      if (given) out["gen_ai.input.messages"] = checked(given, redact);
      const answered = fitted(outputs, (text) => ({ role: "assistant", parts: [textPart(text)] }));
      if (answered) out["gen_ai.output.messages"] = checked(answered, redact);
      return out;
    },
  };
}

/** `value` (a tool call's arguments, as its harness gives them) as JSON text, held to HELD_MAX: what a trace event
 *  carries. One that is no JSON value (undefined, a function, a cycle) is none. */
export function argumentsText(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  try {
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return typeof text === "string" ? held(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The request id a `send` (its options' `id`) or a `steer` (its second argument) places its message under, if any. */
function requestIdOf(key: "send" | "steer", rest: readonly unknown[]): string | undefined {
  const id = key === "steer" ? rest[0] : (rest[0] as { readonly id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : undefined;
}

/** `session` with each message its model is given (`send`, `steer`) said to `given` once the session has placed it: how a
 *  loop hears the input a claim's content keeps. A message placed again under the same request id (a steer the turn in
 *  flight never took, placed again for the next: adapter-loop.ts cliSteerAnswered) is said once; one the session refused
 *  (its call threw) is never said. Every other member is the session's own. */
export function inputSaid<S extends { send(text: string, ...rest: never[]): Promise<void>; steer?(text: string, ...rest: never[]): Promise<void> }>(session: S, given: (text: string) => void): S {
  const placed = new Set<string>();
  return new Proxy(session, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if ((key === "send" || key === "steer") && typeof value === "function") {
        return async (text: string, ...rest: never[]) => {
          const out = await (value as (text: string, ...rest: never[]) => Promise<void>).call(target, text, ...rest);
          try {
            const id = requestIdOf(key, rest);
            if (typeof text === "string" && (id === undefined || !placed.has(id))) {
              if (id !== undefined) placed.add(id);
              given(text);
            }
          } catch {
            // A trace's failure is never the run's.
          }
          return out;
        };
      }
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}
