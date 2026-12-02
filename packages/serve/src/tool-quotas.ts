// A run's tool quotas (RunCreate `tool_quotas`, toolquotas/1): an operator's limits on some of the run's tools, given at its
// start and kept in its launch (run-launch.ts toolQuotas). Each quota names its tools by their settings keys (a tool's own,
// `mcp:<server>/<tool>`, a server's `mcp:<server>/*`, a monid endpoint's or provider's) and holds every call of them to at
// most `most` calls that run, to a person's approval of each (`ask`), to the launch hook's host's check of each (`check`),
// or to any of them. The run's gate keeps them (runner/adapter-run-spec.ts adapterRunGate): a deny still refuses first;
// then a call past `most` is refused before it runs, never parked; then an `ask` puts the call to a person whatever its
// setting and the agent's approvals say; then, once the call would run, a `check` asks the host about it with its
// arguments (learning-judge.ts, kind `tool_check`), and a call the host refuses, or that it does not answer, is refused.
// A workflow's nodes can neither count nor wait, so a node's call of a covered tool is refused (runner/workflow-spec.ts).
// Nothing here names a tool: what a quota covers, and what its host lets through, is the operator's.
import { binaryNote, type ContentEncoding, encodingOf, heldContent, type Pieces, type TextAttachment } from "./encoded-content.js";
import type { InputIssue } from "./errors.js";
import { DENIED_OPENING, NOT_RUN, RAN_UNKNOWN } from "./refusal-words.js";
import { LONE_SURROGATE } from "./run-labels.js";
import { permissionKeys, type ToolEffect } from "./tool-gate.js";
import { isSettingsKey } from "./tool-plane.js";

/** One quota as the run keeps it, its fields the wire's (RunCreate.tool_quotas[i]). */
export type ToolQuota = {
  /** The settings keys it covers: a call is covered when one of the keys its tool is set by (permissionKeys) is here. */
  readonly tools: readonly string[];
  /** Only the calls of an MCP tool its run's pin does not mark read-only (and every call of any other tool). */
  readonly writes?: boolean;
  /** At most this many covered calls run: the next is refused before it runs. */
  readonly most?: number;
  /** Every covered call needs a person's approval, which no setting and no `approvals: "never"` lifts. */
  readonly ask?: boolean;
  /** Every covered call is put to the launch hook's host, with its arguments, once it would run: it runs only on the
   *  host's allow. Only on a server with a launch hook (capabilities.features.tool_quota_check). */
  readonly check?: boolean;
  /** The operator's words for why: in a refusal, and on an asked call's card (`because`). */
  readonly reason?: string;
};

/** At most this many quotas on a run. */
export const MAX_TOOL_QUOTAS = 16;
/** At most this many settings keys in one quota. */
export const MAX_QUOTA_TOOLS = 64;
/** The largest `most`. */
export const MAX_QUOTA_CALLS = 100_000;
/** A reason's length, in characters (Unicode code points, as JSON Schema's maxLength counts them). */
export const MAX_QUOTA_REASON = 300;

const QUOTA_FIELDS: readonly string[] = ["tools", "writes", "most", "ask", "check", "reason"];
/** The most bytes of a checked call's arguments (as JSON) put to the host: a call whose own text (its text attachments
 *  aside, checkedArguments) is more is refused unchecked. */
export const MAX_CHECKED_ARGUMENT_BYTES = 256 * 1024;
/** No control character in a reason: it is said on one line, in a refusal and on a card. */
const CONTROL = /[\u0000-\u001f\u007f]/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A create body's `tool_quotas`, field by field (tool_quotas[i].<field>); absent is none. */
export function toolQuotasIssues(value: unknown): InputIssue[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [{ field: "tool_quotas", reason: "wrong_type", message: "tool_quotas is a list of quotas: [{\"tools\": [\"<settings key>\"], \"most\": 10}]" }];
  if (value.length > MAX_TOOL_QUOTAS) return [{ field: "tool_quotas", reason: "too_many", message: `tool_quotas holds at most ${MAX_TOOL_QUOTAS} quotas; it holds ${value.length}.` }];
  return value.flatMap((quota, i) => quotaIssues(quota, `tool_quotas[${i}]`));
}

function quotaIssues(quota: unknown, at: string): InputIssue[] {
  if (!isObject(quota)) return [{ field: at, reason: "wrong_type", message: `${at} is an object: { tools, writes?, most?, ask?, check?, reason? }` }];
  const issues: InputIssue[] = Object.keys(quota).filter((key) => !QUOTA_FIELDS.includes(key)).map((key) => ({ field: `${at}.${key}`, reason: "not_allowed", message: `A quota takes ${QUOTA_FIELDS.join(", ")}; it takes no ${key}.`, fix: `Remove ${at}.${key}.` }));
  issues.push(...toolsIssues(quota.tools, `${at}.tools`));
  if (quota.writes !== undefined && typeof quota.writes !== "boolean") issues.push({ field: `${at}.writes`, reason: "wrong_type", message: `${at}.writes is true or false.` });
  if (quota.ask !== undefined && typeof quota.ask !== "boolean") issues.push({ field: `${at}.ask`, reason: "wrong_type", message: `${at}.ask is true or false.` });
  if (quota.check !== undefined && typeof quota.check !== "boolean") issues.push({ field: `${at}.check`, reason: "wrong_type", message: `${at}.check is true or false.` });
  if (quota.most !== undefined && !(typeof quota.most === "number" && Number.isInteger(quota.most) && quota.most >= 0 && quota.most <= MAX_QUOTA_CALLS)) {
    issues.push({ field: `${at}.most`, reason: typeof quota.most === "number" ? "invalid" : "wrong_type", message: `${at}.most is a whole number from 0 to ${MAX_QUOTA_CALLS}.` });
  }
  if (quota.most === undefined && quota.ask !== true && quota.check !== true) issues.push({ field: `${at}.most`, reason: "missing", message: `${at} limits its tools by most, by ask: true, by check: true, or by any of them; it gives none.`, fix: `Give ${at}.most, ${at}.ask true, or ${at}.check true.` });
  if (quota.reason !== undefined) {
    const problem = reasonProblem(quota.reason);
    if (problem) issues.push({ field: `${at}.reason`, reason: typeof quota.reason !== "string" ? "wrong_type" : [...quota.reason].length < 1 ? "too_short" : [...quota.reason].length > MAX_QUOTA_REASON ? "too_long" : "bad_format", message: `${at}.reason ${problem}.` });
  }
  return issues;
}

function toolsIssues(tools: unknown, at: string): InputIssue[] {
  if (tools === undefined) return [{ field: at, reason: "missing", message: `${at} names the settings keys the quota covers: a tool's own (bash, web_fetch), mcp:<server>/<tool>, mcp:<server>/*, monid:<provider>/<endpoint> or monid:<provider>/*.` }];
  if (!Array.isArray(tools)) return [{ field: at, reason: "wrong_type", message: `${at} is a list of settings keys.` }];
  if (tools.length === 0) return [{ field: at, reason: "too_few", message: `${at} names at least one settings key.` }];
  if (tools.length > MAX_QUOTA_TOOLS) return [{ field: at, reason: "too_many", message: `${at} names at most ${MAX_QUOTA_TOOLS} settings keys; it names ${tools.length}.` }];
  const seen = new Set<string>();
  const issues: InputIssue[] = [];
  tools.forEach((tool, j) => {
    const field = `${at}[${j}]`;
    if (typeof tool !== "string") issues.push({ field, reason: "wrong_type", message: `${field} is a settings key, as text.` });
    else if (!isSettingsKey(tool)) issues.push({ field, reason: "bad_format", message: `${field}: ${JSON.stringify(tool)} is no settings key. A quota names a tool as its setting does: its own name, mcp:<server>/<tool>, mcp:<server>/*, monid:<provider>/<endpoint> or monid:<provider>/*.` });
    else if (seen.has(tool)) issues.push({ field, reason: "duplicate", message: `${field}: ${tool} is named twice in ${at}.`, fix: `Remove ${field}.` });
    else seen.add(tool);
  });
  return issues;
}

/** Why a value is not a quota's reason, or undefined when it is one. */
function reasonProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return "is text";
  const characters = [...value].length;
  if (characters < 1 || characters > MAX_QUOTA_REASON) return `is text of 1 to ${MAX_QUOTA_REASON} characters`;
  if (CONTROL.test(value)) return "holds no control character (a newline, a tab, NUL)";
  if (LONE_SURROGATE.test(value)) return "is whole Unicode characters (no lone UTF-16 surrogate)";
  return undefined;
}

/** A create body's quotas, once toolQuotasIssues found none: each with only the fields it gives, or undefined for none. */
export function toolQuotasOf(value: unknown): readonly ToolQuota[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  return value.map((quota: Record<string, unknown>) => ({
    tools: [...(quota.tools as string[])],
    ...(quota.writes === true ? { writes: true } : {}),
    ...(typeof quota.most === "number" ? { most: quota.most } : {}),
    ...(quota.ask === true ? { ask: true } : {}),
    ...(quota.check === true ? { check: true } : {}),
    ...(typeof quota.reason === "string" ? { reason: quota.reason } : {}),
  }));
}

/** Every settings key that may set any of `names` (permissionKeys of each): what a quota's tools are matched against. */
export function quotaKeysOf(names: readonly string[]): ReadonlySet<string> {
  return new Set(names.flatMap((name) => permissionKeys(name)));
}

/** Whether `quota` covers a call whose tool is set by `keys` (quotaKeysOf), its effect as its run's pin marks it. */
export function quotaCovers(quota: ToolQuota, keys: ReadonlySet<string>, effect: ToolEffect | undefined): boolean {
  if (!quota.tools.some((tool) => keys.has(tool))) return false;
  return !(quota.writes === true && effect === "read");
}

/** A quota's tools in words: the first few, then how many more. */
function toolsWords(quota: ToolQuota): string {
  const shown = quota.tools.slice(0, 5).join(", ");
  return quota.tools.length > 5 ? `${shown} and ${quota.tools.length - 5} more` : shown;
}
const why = (quota: ToolQuota): string => (quota.reason === undefined ? "" : ` (${quota.reason})`);
const calls = (n: number): string => `${n} ${n === 1 ? "call" : "calls"}`;

/** The refusal of a call of `tool` past its quota's `most`: `used` covered calls have run or are running. `ran`: "unknown"
 *  for a call an earlier attempt of which may have been sent. */
export const quotaSpentText = (tool: string, quota: ToolQuota, used: number, ran: "no" | "unknown" = "no"): string =>
  `${DENIED_OPENING}${tool} is past this run's tool quota of at most ${calls(quota.most ?? 0)} of ${toolsWords(quota)}${why(quota)}: ${used} ${used === 1 ? "has" : "have"} run. ${ran === "no" ? NOT_RUN : RAN_UNKNOWN} Don't retry it.`;

/** The refusal of a call of `tool` its quota counts where the calls it ran can't be read: never let through uncounted. */
export const quotaUncountedText = (tool: string, quota: ToolQuota): string =>
  `${DENIED_OPENING}${tool} is held to this run's tool quota of at most ${calls(quota.most ?? 0)} of ${toolsWords(quota)}${why(quota)}, and this call could not be counted against it. ${NOT_RUN} Don't retry it.`;

/** What an asked call's card says (`because`), and its refusal where no one can approve: the quota's reason, else that
 *  the quota asks about every call of its tools. */
export const quotaBecause = (quota: ToolQuota): string => quota.reason ?? `this run's tool quota asks a person about every call of ${toolsWords(quota)}`;

/** A workflow node's call of `tool` a quota covers: a node counts no call, waits for no person and asks no host, so none
 *  runs. */
export const quotaNodeText = (tool: string, quota: ToolQuota, ran: "no" | "unknown" = "no"): string =>
  `${DENIED_OPENING}${tool} is held to this run's tool quota on ${toolsWords(quota)}${why(quota)}, which a workflow's node cannot keep: it neither counts calls nor waits for a person's approval${quota.check === true ? " or the host's check" : ""}. ${ran === "no" ? NOT_RUN : RAN_UNKNOWN} Don't retry it.`;

/** The refusal of a call of `tool` a quota checks that the host refused, in the host's words when it gave some (on one
 *  line, learning-judge.ts hostWordsOf). */
export const checkRefusedText = (tool: string, quota: ToolQuota, message: string | undefined, ran: "no" | "unknown" = "no"): string =>
  `${DENIED_OPENING}${tool} was refused by the check this run's tool quota on ${toolsWords(quota)}${why(quota)} puts every call to${message === undefined ? "." : `, which says: ${/[.!?…]$/.test(message) ? message : `${message}.`}`} ${ran === "no" ? NOT_RUN : RAN_UNKNOWN} Don't retry it as it is.`;

/** The refusal of a call of `tool` a quota checks that could not be checked (`unjudged`: why): never run unchecked. A
 *  check that failed may pass when tried again. */
export const checkUnjudgedText = (tool: string, quota: ToolQuota, unjudged: string, ran: "no" | "unknown" = "no"): string =>
  `${DENIED_OPENING}${tool} is held to the check this run's tool quota on ${toolsWords(quota)}${why(quota)} puts every call to, and this call could not be checked: ${unjudged}. ${ran === "no" ? NOT_RUN : RAN_UNKNOWN} It may be retried in a minute.`;

/** The refusal of a call of `tool` a quota checks whose arguments are more than the check takes. */
export const checkTooLargeText = (tool: string, quota: ToolQuota, bytes: number, ran: "no" | "unknown" = "no"): string =>
  `${DENIED_OPENING}${tool} is held to the check this run's tool quota on ${toolsWords(quota)}${why(quota)} puts every call to, and its arguments (${bytes} bytes) are more than the ${MAX_CHECKED_ARGUMENT_BYTES} bytes a check takes. ${ran === "no" ? NOT_RUN : RAN_UNKNOWN} Make the call with less.`;

/** The `format`s that say a string holds encoded bytes: OpenAPI's byte (base64) and binary, base64 as generators emit
 *  it, and a data: URL. */
const ENCODED_FORMATS: ReadonlySet<string> = new Set(["byte", "binary", "base64", "data-url"]);
/** How deep a call's arguments are followed for encoded bytes: a string deeper is sent as it is, and counts toward the
 *  check's size. */
const STRIP_DEPTH = 32;
type Schema = Record<string, unknown>;

/** A checked call's arguments as the host is sent them, and measured against `budget` (MAX_CHECKED_ARGUMENT_BYTES, as
 *  JSON in UTF-8): each string the tool's own input schema (`schema`, as the run's pin holds it) marks as encoded bytes (a
 *  `contentEncoding`, or a `format` of byte, binary, base64 or data-url) is decoded and sent as the text it holds
 *  (encoded-content.ts heldContent): a whole message (a mail API's `raw` MIME) as its headers and its parts' text, text as
 *  text. Only binary, such as an attached PDF's content, stands as a note of its size, and what stands beside it (a file's
 *  name and type) is sent as it is. No field's name is read: a call of a tool with no schema, or whose schema marks no
 *  bytes, is sent whole.
 *
 *  The call's own text (every unmarked field, a message's headers and inline parts, the notes) counts in full. Its text
 *  attachments (a part attached as a file whose body is text, or a marked field whose text is no message) share only what
 *  room that leaves (fitted): one that does not fit is sent from its start, the rest said in a note. So a call whose own
 *  text is past `budget` is still past it, and refused as too large; one with a large CSV attached is checked. */
export function checkedArguments(args: unknown, schema: unknown, budget: number = MAX_CHECKED_ARGUMENT_BYTES): unknown {
  return isObject(schema) ? fitted(stripped(args, expanded(schema, args, schema, new Set(), []), schema, 0, ""), budget) : args;
}

/** An anyOf or oneOf met while a value's schemas were read: the branches (by place) that may hold the value it was met
 *  for (fits). Each time one is met it is a choice of its own: the same anyOf met again deeper chose for another value. */
type Choice = { readonly fits: ReadonlySet<number> };
/** A schema a value meets, and the branch of each choice it was met through (`via`: none, where every reading of the
 *  value meets it). */
type Met = { readonly schema: Schema; readonly via: readonly { readonly choice: Choice; readonly index: number }[] };

/** The schemas `value` under `schema` meets: itself, its local `$ref`'s target, each allOf branch's, and each anyOf and
 *  oneOf branch's that may hold it (mayHold), each named by its choice. Each schema once (`seen`), so a reference back
 *  to a schema already met ends there. */
function expanded(schema: unknown, value: unknown, root: Schema, seen: Set<Schema>, via: Met["via"]): Met[] {
  if (!isObject(schema) || seen.has(schema)) return [];
  seen.add(schema);
  const found: Met[] = [{ schema, via }];
  if (typeof schema.$ref === "string") found.push(...expanded(pointed(root, schema.$ref), value, root, seen, via));
  if (Array.isArray(schema.allOf)) for (const branch of schema.allOf) found.push(...expanded(branch, value, root, seen, via));
  for (const key of ["anyOf", "oneOf"]) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    const choice: Choice = { fits: new Set(branches.flatMap((branch, i) => (mayHold(branch, value, root, 0) ? [i] : []))) };
    for (const index of choice.fits) found.push(...expanded(branches[index], value, root, seen, [...via, { choice, index }]));
  }
  return found;
}

/** How deep mayHold follows a branch's `$ref`s and allOf. */
const HOLD_DEPTH = 8;
/** The type JSON Schema names `value` by. */
const jsonTypeOf = (value: unknown): string => (value === null ? "null" : Array.isArray(value) ? "array" : typeof value === "number" ? (Number.isInteger(value) ? "integer" : "number") : typeof value);
/** Whether `value` may be held by `schema`: false only where the schema rules it out by what is plain to read, its `type`,
 *  `const` or `enum`, an object's `required` keys, or a `const` or `enum` of a property the object holds (a tool's `kind`
 *  that picks text or a file), here or through its `$ref` and allOf. Anything else (an anyOf within it, a pattern, a
 *  bound) may hold it: a branch is never ruled out on a guess. */
function mayHold(schema: unknown, value: unknown, root: Schema, depth: number): boolean {
  if (!isObject(schema) || depth > HOLD_DEPTH) return true;
  const type = jsonTypeOf(value);
  const types = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? schema.type : undefined;
  if (types && !types.some((one) => one === type || (one === "number" && type === "integer"))) return false;
  if (Object.hasOwn(schema, "const") && !sameJson(schema.const, value)) return false;
  if (Array.isArray(schema.enum) && !schema.enum.some((one) => sameJson(one, value))) return false;
  if (isObject(value)) {
    if (Array.isArray(schema.required) && schema.required.some((key) => typeof key === "string" && !Object.hasOwn(value, key))) return false;
    if (isObject(schema.properties)) {
      for (const [key, property] of Object.entries(schema.properties)) {
        if (!Object.hasOwn(value, key) || !isObject(property)) continue;
        if (Object.hasOwn(property, "const") && !sameJson(property.const, value[key])) return false;
        if (Array.isArray(property.enum) && !property.enum.some((one) => sameJson(one, value[key]))) return false;
      }
    }
  }
  if (typeof schema.$ref === "string" && !mayHold(pointed(root, schema.$ref), value, root, depth + 1)) return false;
  return !Array.isArray(schema.allOf) || schema.allOf.every((branch) => mayHold(branch, value, root, depth + 1));
}
/** Whether two JSON values are the same: a primitive by value, an object or array by its JSON. */
const sameJson = (a: unknown, b: unknown): boolean => a === b || (typeof a === "object" && typeof b === "object" && a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));

/** The part of `root` a local reference (`#/$defs/File`) names; undefined for a reference anywhere else. */
function pointed(root: Schema, ref: string): unknown {
  if (!ref.startsWith("#")) return undefined;
  let at: unknown = root;
  for (const part of ref.slice(1).split("/").slice(1)) {
    let key: string;
    try {
      key = decodeURIComponent(part).replaceAll("~1", "/").replaceAll("~0", "~");
    } catch {
      return undefined;
    }
    at = isObject(at) && Object.hasOwn(at, key) ? at[key] : Array.isArray(at) && /^\d+$/.test(key) ? at[Number(key)] : undefined;
    if (at === undefined) return undefined;
  }
  return at;
}

/** The schema an object's `key` is under in `schema`: its `properties` entry, else `additionalProperties`. A
 *  `patternProperties` regular expression is not run here. */
function propertySchema(schema: Schema, key: string): unknown {
  if (isObject(schema.properties) && Object.hasOwn(schema.properties, key)) return schema.properties[key];
  return isObject(schema.additionalProperties) ? schema.additionalProperties : undefined;
}

/** The schema an array's item `i` is under in `schema`: `prefixItems` (or a tuple's `items`) for its place, else `items`
 *  (or a tuple's `additionalItems`). */
function itemSchema(schema: Schema, i: number): unknown {
  if (Array.isArray(schema.prefixItems) && i < schema.prefixItems.length) return schema.prefixItems[i];
  if (Array.isArray(schema.items)) return i < schema.items.length ? schema.items[i] : schema.additionalItems;
  return schema.items;
}

const encodes = (schema: Schema): boolean => typeof schema.contentEncoding === "string" || (typeof schema.format === "string" && ENCODED_FORMATS.has(schema.format));

/** A marked string that holds text attachments: its pieces, put together once their room is known (fitted). */
class Held {
  constructor(readonly pieces: Pieces) {}
}

/** The encoding the schemas `value` meets mark it with, read only where they agree: every branch of each anyOf or oneOf
 *  a mark was met through that may hold the call marks it too (a branch that fits and says plain text, as a tool's `kind`
 *  picks text or a file, leaves it as sent), and every mark so read names one encoding. Else undefined: sent as it is. */
function markOf(schemas: readonly Met[]): ContentEncoding | undefined {
  const marks = schemas.filter(({ schema }) => encodes(schema));
  const marksBranch = (choice: Choice, index: number) => marks.some(({ via }) => via.some((step) => step.choice === choice && step.index === index));
  const agreed = marks.filter(({ via }) => via.every(({ choice, index }) => [...choice.fits].every((other) => other === index || marksBranch(choice, other))));
  const encodings = new Set(agreed.map(({ schema }) => encodingOf(schema)));
  return agreed.length && encodings.size === 1 ? [...encodings][0] : undefined;
}

/** `value` under `schemas` (each already expanded for it), each string they mark as bytes (markOf) read as heldContent
 *  reads it, a text that is no message named for where it stands (`at`, a JSON Pointer into the call's arguments). */
function stripped(value: unknown, schemas: readonly Met[], root: Schema, depth: number, at: string): unknown {
  if (!schemas.length || depth > STRIP_DEPTH) return value;
  if (typeof value === "string") {
    const encoding = markOf(schemas);
    if (encoding === undefined) return value;
    const held = heldContent(value, encoding, at || "/");
    if ("bytes" in held) return binaryNote(held.bytes);
    return held.text.every((piece) => typeof piece === "string") ? held.text.join("") : new Held(held.text);
  }
  // What stands under the value (an item, a property) meets each schema its own place in these names, through the same
  // branches.
  const under = (item: unknown, pick: (schema: Schema) => unknown): Met[] => {
    const seen = new Set<Schema>();
    return schemas.flatMap(({ schema, via }) => expanded(pick(schema), item, root, seen, via));
  };
  if (Array.isArray(value)) return value.map((item, i) => stripped(item, under(item, (schema) => itemSchema(schema, i)), root, depth + 1, `${at}/${i}`));
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, stripped(item, under(item, (schema) => propertySchema(schema, key)), root, depth + 1, `${at}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`)]));
  return value;
}

/** The note that ends a text attachment cut short: how many of its bytes (UTF-8) were left out, and its name. */
export const attachmentNote = (bytes: number, name: string | undefined): string => {
  const shown = name === undefined ? "" : [...name.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").trim()].slice(0, 120).join("");
  return `[${bytes} more bytes of the text attachment${shown ? ` ${shown}` : ""}, not checked]`;
};

/** What the character from code unit `i` of `s` adds to JSON.stringify's output, in UTF-8 bytes, and its length in code
 *  units: an escape (\", \\, \n, \u0001, a lone surrogate's \udXXX) its own, else the character's UTF-8. */
function jsonCharAt(s: string, i: number): { readonly bytes: number; readonly units: number } {
  const c = s.charCodeAt(i);
  if (c === 0x22 || c === 0x5c || c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d) return { bytes: 2, units: 1 };
  if (c < 0x20) return { bytes: 6, units: 1 };
  if (c < 0x80) return { bytes: 1, units: 1 };
  if (c < 0x800) return { bytes: 2, units: 1 };
  if (c >= 0xd800 && c <= 0xdbff) {
    const next = s.charCodeAt(i + 1);
    return next >= 0xdc00 && next <= 0xdfff ? { bytes: 4, units: 2 } : { bytes: 6, units: 1 };
  }
  return { bytes: c >= 0xdc00 && c <= 0xdfff ? 6 : 3, units: 1 };
}

/** What `s` adds to the JSON a string holding it is sent as, in UTF-8 bytes. */
function jsonBytes(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; ) {
    const one = jsonCharAt(s, i);
    bytes += one.bytes;
    i += one.units;
  }
  return bytes;
}

/** The longest start of `s`, in whole characters, that adds at most `most` bytes to the JSON. */
function headOf(s: string, most: number): string {
  let bytes = 0;
  let i = 0;
  while (i < s.length) {
    const one = jsonCharAt(s, i);
    if (bytes + one.bytes > most) break;
    bytes += one.bytes;
    i += one.units;
  }
  return s.slice(0, i);
}

/** `value` with each Held string put together: every text attachment whole when the call's own text leaves it room in
 *  `budget`, else the room shared out fairly, smallest first. Each attachment's note is set aside first; one whose text
 *  takes no more than its share and its note's room is sent whole, and the room it leaves goes to the rest; each of the
 *  rest is sent from its start, as much as its equal share holds, then its note. So a small attachment beside a large
 *  one is read whole, whichever comes first. With no room left, an attachment is its note alone. */
function fitted(value: unknown, budget: number): unknown {
  const attachments: TextAttachment[] = [];
  const found = (one: unknown): void => {
    if (one instanceof Held) for (const piece of one.pieces) if (typeof piece !== "string") attachments.push(piece);
    if (Array.isArray(one)) one.forEach(found);
    else if (isObject(one)) Object.values(one).forEach(found);
  };
  found(value);
  const sent = new Map<TextAttachment, string>();
  const rendered = (one: unknown): unknown => {
    if (one instanceof Held) return one.pieces.map((piece) => (typeof piece === "string" ? piece : (sent.get(piece) ?? ""))).join("");
    if (Array.isArray(one)) return one.map(rendered);
    if (isObject(one)) return Object.fromEntries(Object.entries(one).map(([key, item]) => [key, rendered(item)]));
    return one;
  };
  if (!attachments.length) return rendered(value);
  const own = Buffer.byteLength(JSON.stringify(rendered(value)) ?? "", "utf8");
  const sized = attachments.map((one) => ({ one, bytes: jsonBytes(one.text), note: jsonBytes(`\n${attachmentNote(Buffer.byteLength(one.text, "utf8"), one.attachment)}`) }));
  let room = budget - own - sized.reduce((sum, { note }) => sum + note, 0);
  let left = sized.length;
  const cut: typeof sized = [];
  for (const one of [...sized].sort((a, b) => a.bytes - b.bytes)) {
    if (cut.length || one.bytes > Math.floor(room / left) + one.note) {
      cut.push(one);
      continue;
    }
    sent.set(one.one, one.one.text);
    room += one.note - one.bytes;
    left -= 1;
  }
  const share = Math.max(0, Math.floor(room / Math.max(left, 1)));
  for (const { one } of cut) {
    const head = headOf(one.text, share);
    sent.set(one, `${head}\n${attachmentNote(Buffer.byteLength(one.text.slice(head.length), "utf8"), one.attachment)}`);
  }
  return rendered(value);
}

/** The quotas as a run's read serves them (Run.tool_quotas), each with `used`: the covered calls its journal shows run to a
 *  good end. */
export function quotasView(quotas: readonly ToolQuota[], used: readonly number[]): Record<string, unknown>[] {
  return quotas.map((quota, i) => ({ ...quota, tools: [...quota.tools], used: used[i] ?? 0 }));
}
