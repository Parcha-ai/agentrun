// What the Codex adapter does about the schema of a tool, written for AgentRun. Codex 0.164.0 sanitizes the JSON Schema
// of every tool it offers its model (measured on the pinned binary, test/fixtures/schema-column.json): it drops a set of
// keywords and it drops or retypes a few shapes. So that no difference is silent:
//  - a shape whose drop only WIDENS the model's copy (every call valid against the original stays valid against the
//    copy) is LOWERED: taken out of the copy the adapter offers Codex and said in plain words in the tool's description
//    (propertyNames, contains, dependentRequired, not, if/then/else, and patternProperties where additionalProperties is
//    absent or true). An enum or const of non-string scalars of one JSON type with no `type` is given that type first,
//    since Codex would type it string. The host still checks every call against the original schema;
//  - a shape whose drop or retype NARROWS the copy, or changes its type, is REFUSED when the session is checked, by
//    tool, JSON pointer and keyword (a tuple `items`, `prefixItems`, a boolean `items`, a non-scalar or mixed-type enum,
//    patternProperties beside an additionalProperties that is false or a schema, constraints inside allOf);
//  - a keyword Codex only strips (a bound, a pattern, a format, a title, a default) is DESCRIBED, in plain words, in the
//    tool's description, which Codex forwards whole. The host and the DSL still validate against the original schema;
//    only the model's copy is described.

/** The keywords Codex strips and the adapter describes, with the words for each. */
const DESCRIBED: Readonly<Record<string, (value: unknown) => string | undefined>> = Object.freeze({
  minLength: (v) => `at least ${show(v)} characters`,
  maxLength: (v) => `at most ${show(v)} characters`,
  maxItems: (v) => `at most ${show(v)} items`,
  minProperties: (v) => `at least ${show(v)} properties`,
  maxProperties: (v) => `at most ${show(v)} properties`,
  minimum: (v) => `at least ${show(v)}`,
  maximum: (v) => `at most ${show(v)}`,
  exclusiveMinimum: (v) => `greater than ${show(v)}`,
  exclusiveMaximum: (v) => `less than ${show(v)}`,
  multipleOf: (v) => `a multiple of ${show(v)}`,
  pattern: (v) => `matches ${show(v)}`,
  format: (v) => `format ${show(v)}`,
  uniqueItems: (v) => (v === true ? "items are unique" : undefined),
  title: (v) => `titled ${JSON.stringify(v)}`,
  default: (v) => `default ${show(v)}`,
  examples: (v) => `examples ${show(v)}`,
  nullable: (v) => (v === true ? "may be null" : undefined),
  deprecated: (v) => (v === true ? "deprecated" : undefined),
  readOnly: (v) => (v === true ? "read only" : undefined),
  writeOnly: (v) => (v === true ? "write only" : undefined),
});
/** Keywords Codex strips that mean nothing to a model: a comment for people, the dialect marker `$schema` (Codex drops it
 *  whatever it names, and the shared check has already refused one that names no dialect the harnesses take), and the
 *  DSL's own `criteria`, which the DSL removes from the model's copy itself. Dropped without a word. */
const NOISE: readonly string[] = Object.freeze(["$comment", "$schema", "criteria"]);
/** The order the words of one position are written in. */
const ORDER = ["pattern", "format", "exclusiveMinimum", "exclusiveMaximum", "minimum", "maximum", "multipleOf", "minLength", "maxLength", "maxItems", "minProperties", "maxProperties", "uniqueItems", "nullable", "readOnly", "writeOnly", "deprecated", "default", "examples", "title"];
export const CODEX_DESCRIBED_KEYWORDS: readonly string[] = Object.freeze(Object.keys(DESCRIBED));

/** The heading the described constraints go under, in the tool's description. */
export const DESCRIBED_HEADING = "Constraints on the arguments (checked on every call; not part of the schema you were given):";

const show = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SCALAR = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);

/** The keywords whose value is a map of schemas, a schema, or a list of schemas: where a schema position is. */
const SCHEMA_MAPS = ["properties", "$defs", "definitions", "dependentSchemas"] as const;
const SCHEMA_LISTS = ["anyOf", "oneOf", "allOf"] as const;
const SCHEMA_ONES = ["items", "additionalProperties", "contains", "propertyNames", "unevaluatedItems", "unevaluatedProperties"] as const;

/** One schema position: its JSON pointer, a readable path for a person, and its node. */
interface Position { pointer: string; path: string; node: Record<string, unknown>; inAllOf: boolean }

const esc = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** The schema positions directly below `node`, in the order they are visited. */
function childrenOf({ pointer, path, node, inAllOf }: Position): Position[] {
  const out: Position[] = [];
  const add = (sub: unknown, at: string, readable: string, allOf = inAllOf): void => {
    if (isObject(sub)) out.push({ pointer: at, path: readable, node: sub, inAllOf: allOf });
  };
  for (const key of SCHEMA_MAPS) {
    const map = node[key];
    if (isObject(map)) for (const [name, sub] of Object.entries(map)) add(sub, `${pointer}/${key}/${esc(name)}`, key === "properties" ? `${path ? `${path}.` : ""}${name}` : `${path ? `${path}.` : ""}${key}.${name}`);
  }
  for (const key of SCHEMA_LISTS) {
    const list = node[key];
    if (Array.isArray(list)) list.forEach((sub, i) => add(sub, `${pointer}/${key}/${i}`, `${path}${path ? " " : ""}(${key} ${i + 1})`, inAllOf || key === "allOf"));
  }
  for (const key of SCHEMA_ONES) {
    const sub = node[key];
    if (isObject(sub)) add(sub, `${pointer}/${key}`, key === "items" ? `${path}[]` : `${path}${path ? "." : ""}(${key})`);
    else if (Array.isArray(sub)) sub.forEach((s, i) => add(s, `${pointer}/${key}/${i}`, `${path}[${i}]`));
  }
  for (const key of ["not", "if", "then", "else"]) add(node[key], `${pointer}/${key}`, `${path}${path ? "." : ""}(${key})`);
  if (Array.isArray(node.prefixItems)) node.prefixItems.forEach((s, i) => add(s, `${pointer}/prefixItems/${i}`, `${path}[${i}]`));
  if (isObject(node.patternProperties)) for (const [name, sub] of Object.entries(node.patternProperties)) add(sub, `${pointer}/patternProperties/${esc(name)}`, `${path}.(${name})`);
  return out;
}

/** Every schema position of `schema`, depth first, with `$defs` and union branches. A loop with its own stack, so no
 *  depth of schema overflows the call stack. */
function positions(schema: unknown): Position[] {
  const out: Position[] = [];
  if (!isObject(schema)) return out;
  const stack: Position[] = [{ pointer: "", path: "", node: schema, inAllOf: false }];
  // A node already visited is skipped, so a cycle (an object that contains itself, which only code can build) ends
  // here whichever caller reaches it. A node shared by two places (not a cycle) is walked at the first.
  const seen = new WeakSet<object>();
  for (let here = stack.pop(); here; here = stack.pop()) {
    if (seen.has(here.node)) continue;
    seen.add(here.node);
    out.push(here);
    const below = childrenOf(here);
    for (let i = below.length - 1; i >= 0; i -= 1) stack.push(below[i]!);
  }
  return out;
}

/** The most characters of a lowered keyword's value said in a line: a longer one is cut, with a marker. */
const LOWERED_VALUE_CHARS = 200;
const capped = (v: unknown): string => {
  const text = show(v);
  return text.length <= LOWERED_VALUE_CHARS ? text : `${text.slice(0, LOWERED_VALUE_CHARS)}… [${text.length - LOWERED_VALUE_CHARS} more characters]`;
};
const quoted = (names: readonly unknown[]) => names.map((name) => JSON.stringify(name)).join(", ");

/** Whether `value` is a schema that allows any property beside the named ones: absent, `true` or `{}`. */
const allowsAny = (value: unknown) => value === undefined || value === true || (isObject(value) && Object.keys(value).length === 0);

/** The JSON type every value of a scalar enum or const has, for one Codex would otherwise type string: `integer` when
 *  all are integers, `number`, `boolean`; undefined for strings (Codex's own guess is right), for null, and for a mix. */
function scalarType(values: readonly unknown[]): string | undefined {
  if (!values.length) return undefined;
  if (values.every((v) => typeof v === "number")) return values.every((v) => Number.isInteger(v)) ? "integer" : "number";
  if (values.every((v) => typeof v === "boolean")) return "boolean";
  return undefined;
}

/** Lowers one position of the model's copy in place: each keyword whose drop only widens the copy is taken out, with
 *  its words; an untyped scalar enum or const of one JSON type is typed. The words, in the order they are said. */
function lowerNode(node: Record<string, unknown>): string[] {
  const words: string[] = [];
  if (node.type === undefined) {
    const values = Array.isArray(node.enum) ? node.enum : node.const !== undefined ? [node.const] : undefined;
    const type = values?.every(SCALAR) ? scalarType(values) : undefined;
    if (type) node.type = type;
  }
  if (node.propertyNames !== undefined) {
    words.push(`property names must match ${capped(node.propertyNames)}`);
    delete node.propertyNames;
  }
  if (isObject(node.patternProperties) && allowsAny(node.additionalProperties) && allowsAny(node.unevaluatedProperties)) {
    for (const [pattern, sub] of Object.entries(node.patternProperties)) words.push(`a property named like ${pattern} must match ${capped(sub)}`);
    delete node.patternProperties;
  }
  if (node.contains !== undefined) {
    const least = typeof node.minContains === "number" ? node.minContains : 1;
    words.push(`${least === 1 ? "at least one item" : `at least ${least} items`} must match ${capped(node.contains)}`);
    if (typeof node.maxContains === "number") words.push(`at most ${node.maxContains} items may match it`);
    delete node.contains;
    delete node.minContains;
    delete node.maxContains;
  }
  if (isObject(node.dependentRequired)) {
    for (const [name, needs] of Object.entries(node.dependentRequired)) if (Array.isArray(needs) && needs.length) words.push(`with ${JSON.stringify(name)}, ${quoted(needs)} must be given too`);
    delete node.dependentRequired;
  }
  if (node.not !== undefined) {
    words.push(`must not match ${capped(node.not)}`);
    delete node.not;
  }
  // `then` and `else` mean nothing without `if`: they are dropped without a word.
  if (node.if !== undefined) {
    if (node.then !== undefined) words.push(`if it matches ${capped(node.if)}, it must match ${capped(node.then)}`);
    if (node.else !== undefined) words.push(`if it does not match ${capped(node.if)}, it must match ${capped(node.else)}`);
  }
  for (const key of ["if", "then", "else"]) delete node[key];
  return words;
}

/** A copy of the JSON value `value` made without recursion, so no depth overflows the call stack; an object reached
 *  twice (shared, or a cycle only code can build) is copied once and shared in the copy as in the original. */
function copyOf(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const copies = new Map<object, unknown>();
  const make = (from: object) => {
    const made = Array.isArray(from) ? new Array<unknown>(from.length) : {};
    copies.set(from, made);
    return made;
  };
  const root = make(value);
  const stack: [object, Record<string, unknown> | unknown[]][] = [[value, root as Record<string, unknown>]];
  for (let next = stack.pop(); next; next = stack.pop()) {
    const [from, to] = next;
    for (const [key, sub] of Object.entries(from)) {
      let copied: unknown = sub;
      if (typeof sub === "object" && sub !== null) {
        copied = copies.get(sub);
        if (copied === undefined) {
          copied = make(sub);
          stack.push([sub, copied as Record<string, unknown>]);
        }
      }
      // Defined, not assigned: a schema's own key "__proto__" (a property's name) stays a key of the copy.
      Object.defineProperty(to, key, { value: copied, enumerable: true, writable: true, configurable: true });
    }
  }
  return root;
}

/** The copy of `schema` the adapter offers Codex, and the description's lines for it. The copy is the original less every
 *  shape whose drop only widens it (a subschema under one is gone with it), with a scalar enum or const typed; `schema`
 *  itself is never changed. `lines`: one per position of the copy that has a lowered or a stripped keyword, sorted by
 *  JSON pointer, `<path>: <type>, <words>`. The host checks each call against the original. */
export function lowerForCodex(schema: unknown): { schema: unknown; lines: string[]; annotating: string[]; stuck: string[]; dangling: string[]; relaxed: string[] } {
  const copy = copyOf(schema);
  const lowered = new Map<object, string[]>();
  const annotating: string[] = [];
  const stuck: string[] = [];
  const relaxed: string[] = [];
  if (isObject(copy)) {
    // Each position lowered before its children are read, so a subschema under a lowered keyword is never walked.
    const stack: Position[] = [{ pointer: "", path: "", node: copy, inAllOf: false }];
    const seen = new WeakSet<object>();
    for (let here = stack.pop(); here; here = stack.pop()) {
      if (seen.has(here.node)) continue;
      seen.add(here.node);
      const had = ANNOTATING.filter((key) => here!.node[key] !== undefined);
      const typed = here.node.type;
      const words = lowerNode(here.node);
      if (words.length) lowered.set(here.node, words);
      if (words.length || here.node.type !== typed) relaxed.push(here.pointer);
      for (const key of had) if (here.node[key] === undefined) annotating.push(`${here.pointer}/${key}`);
      const below = childrenOf(here);
      for (let i = below.length - 1; i >= 0; i -= 1) stack.push(below[i]!);
    }
    stuck.push(...anyOfWhereWidened(copy, lowered));
  }
  return { schema: copy, lines: linesOf(copy, lowered), annotating, stuck, dangling: isObject(copy) && isObject(schema) && !danglingRefs(schema).length ? danglingRefs(copy) : [], relaxed };
}

/** The pointer of each `#/...` `$ref` of `copy` that names no place in it: one into a subschema a lowered keyword took
 *  with it. (Read only when every reference of the original names a place: one that does not is the shared check's to
 *  refuse, as a schema that does not compile.) A reference is a pointer into its own resource (the nearest node at or above it with an `$id`, the root when
 *  none is). */
function danglingRefs(copy: Record<string, unknown>): string[] {
  const all = positions(copy);
  const within = (pointer: string, base: string) => pointer === base || pointer.startsWith(`${base}/`);
  const resources = all.filter(({ pointer, node }) => pointer !== "" && typeof node.$id === "string").map(({ pointer }) => pointer);
  const at = (pointer: string): boolean => {
    let node: unknown = copy;
    for (const raw of pointer.split("/").slice(1)) {
      let segment: string;
      try { segment = decodeURIComponent(raw).replace(/~1/g, "/").replace(/~0/g, "~"); } catch { return false; }
      if (typeof node !== "object" || node === null || !Object.hasOwn(node, segment)) return false;
      node = (node as Record<string, unknown>)[segment];
    }
    return true;
  };
  const out: string[] = [];
  for (const { pointer, node } of all) {
    if (typeof node.$ref !== "string" || !node.$ref.startsWith("#/")) continue;
    const base = resources.filter((r) => within(pointer, r)).reduce((a, b) => (b.length > a.length ? b : a), "");
    if (!at(`${base}${node.$ref.slice(1)}`)) out.push(`${pointer}/$ref`);
  }
  return out;
}

/** The keywords whose subschemas mark the properties or items they match as evaluated: lowered, those are no longer
 *  evaluated, and an `unevaluatedProperties` or `unevaluatedItems` that is false or a schema would refuse or retype them. */
const ANNOTATING = ["patternProperties", "contains", "if"] as const;

/** The keywords Codex strips that check a value (the rest of DESCRIBED only annotate it). */
const CHECKING = ["minLength", "maxLength", "maxItems", "minProperties", "maxProperties", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "pattern", "format", "uniqueItems"] as const;

/** Each `oneOf` of `copy` with a branch that is wider in the model's copy than in the original (a lowered keyword, one
 *  Codex strips that checks a value, or a `$ref` that may reach either) becomes `anyOf`, in place: widened, two branches
 *  may both match a value only one matched before, which `oneOf` would refuse. `anyOf` takes every value `oneOf` took. Its
 *  words say exactly one must match; the host checks that against the original. A local `$ref` into a moved branch is
 *  pointed at its new place. A `oneOf` beside an `anyOf` of its own is not moved (the two would need an `allOf`, whose
 *  members Codex strips unmeasured): it is left as Codex forwards it, and the pointer of one whose branches hold a
 *  lowered keyword is answered, for the lowering to be refused there. */
function anyOfWhereWidened(copy: Record<string, unknown>, lowered: Map<object, string[]>): string[] {
  const reachesLowered = (branch: unknown) => positions(branch).some(({ node }) => lowered.has(node));
  const widened = (branch: unknown) => positions(branch).some(({ node }) => lowered.has(node) || typeof node.$ref === "string" || CHECKING.some((key) => node[key] !== undefined));
  const moved: string[] = [];
  const stuck: string[] = [];
  const all = positions(copy);
  // Each `#/...` reference, read before anything moves: it is a pointer into its own resource, the nearest node at or
  // above it with an `$id` (the root when none is). (A reference that is not `#...` is refused by the shared check before
  // this copy is offered.)
  const within = (pointer: string, base: string) => pointer === base || pointer.startsWith(`${base}/`);
  const resources = all.filter(({ pointer, node }) => pointer !== "" && typeof node.$id === "string").map(({ pointer }) => pointer);
  const refs = all.filter(({ node }) => typeof node.$ref === "string" && node.$ref.startsWith("#/")).map(({ pointer, node }) => {
    const base = resources.filter((at) => within(pointer, at)).reduce((a, b) => (b.length > a.length ? b : a), "");
    return { node, base, target: `${base}${(node.$ref as string).slice(1)}` };
  });
  // Deepest first (positions is depth first, so reversed a node comes after everything below it). Every pointer here is
  // from before any move.
  for (const { pointer, node } of [...all].reverse()) {
    if (!Array.isArray(node.oneOf) || !node.oneOf.some(widened)) continue;
    if (node.anyOf !== undefined) {
      if (node.oneOf.some(reachesLowered)) stuck.push(`${pointer}/oneOf`);
      continue;
    }
    node.anyOf = node.oneOf;
    delete node.oneOf;
    lowered.set(node, [...(lowered.get(node) ?? []), "exactly one of the alternatives must match"]);
    moved.push(pointer);
  }
  // Where a pointer from before the moves is now: each moved oneOf's segment reads anyOf. The two words are the same
  // length, so each move is a swap at a fixed place and the moves apply in any order.
  const now = (pointer: string) => moved.reduce((at, from) => (within(pointer, `${from}/oneOf`) ? `${at.slice(0, from.length)}/anyOf${at.slice(from.length + "/oneOf".length)}` : at), pointer);
  if (moved.length) for (const { node, base, target } of refs) node.$ref = `#${now(target).slice(now(base).length)}`;
  return stuck;
}

/** The shapes of `schema` Codex would drop, narrow or retype once the adapter has lowered it (lowerForCodex), as one refusal
 *  each: `<tool>: <pointer>: <keyword> is not supported by Codex 0.164.0 (it drops or retypes it)`. Empty when Codex
 *  carries the lowered copy (less what is described). */
export function codexSchemaProblems(tool: string, schema: unknown): string[] {
  const problems: string[] = [];
  const refuse = (pointer: string, keyword: string) => problems.push(`${tool}: ${pointer || "/"}: ${keyword} is not supported by Codex 0.164.0 (it drops or retypes it)`);
  const { schema: lowered, annotating, stuck, dangling } = lowerForCodex(schema);
  // A `$ref` into a subschema a lowered keyword took with it: the copy would name a place it no longer has.
  for (const at of dangling) refuse(at, "$ref to a subschema the adapter lowers");
  // A oneOf beside an anyOf, with a lowered keyword in its branches: it cannot be offered as anyOf, and left a oneOf its
  // widened branches may overlap.
  for (const at of stuck) refuse(at, "oneOf beside anyOf, with a shape the adapter lowers in its branches");
  // A lowered keyword that marks what it matches as evaluated, beside an `unevaluatedProperties` or `unevaluatedItems`
  // anywhere in the schema that is false or a schema: dropped, it would leave that keyword refusing or retyping values the
  // original takes.
  const unevaluated = positions(schema).some(({ node }) => ["unevaluatedProperties", "unevaluatedItems"].some((key) => node[key] !== undefined && !allowsAny(node[key])));
  if (unevaluated) for (const at of annotating) refuse(at, `${at.slice(at.lastIndexOf("/") + 1)} beside unevaluatedProperties or unevaluatedItems`);
  for (const { pointer, node } of positions(lowered)) {
    // Codex drops the whole tool for a tuple `items`, and retypes `prefixItems` and a boolean `items`.
    if (Array.isArray(node.items)) refuse(`${pointer}/items`, "items (an array)");
    if (node.prefixItems !== undefined) refuse(`${pointer}/prefixItems`, "prefixItems");
    // Left by the lowering only beside an additionalProperties that is false or a schema: dropped, it would refuse or
    // retype the properties it names.
    if (node.patternProperties !== undefined) refuse(`${pointer}/patternProperties`, "patternProperties");
    if ((Array.isArray(node.enum) && node.enum.some((v) => !SCALAR(v))) || (node.const !== undefined && !SCALAR(node.const))) refuse(`${pointer}/${node.const !== undefined && !SCALAR(node.const) ? "const" : "enum"}`, "enum with a non-scalar value");
    // With no `type`, Codex types an enum or a const `string`: the lowering types one whose values share a JSON type, so a
    // number, a boolean or a null left here is in a mix (or a null alone), which would be mistyped.
    const values = Array.isArray(node.enum) ? node.enum : node.const !== undefined ? [node.const] : [];
    if (node.type === undefined && values.every(SCALAR) && values.some((v) => typeof v !== "string")) refuse(`${pointer}/${Array.isArray(node.enum) ? "enum" : "const"}`, "enum with non-string values and no type (Codex types it string)");
    if (node.items === true || node.items === false) refuse(`${pointer}/items`, "items (a boolean)");
    if (Array.isArray(node.allOf) && node.allOf.some((member) => isObject(member) && positions(member).some((p) => CODEX_DESCRIBED_KEYWORDS.some((k) => k !== "title" && k !== "default" && p.node[k] !== undefined)))) refuse(`${pointer}/allOf`, "allOf with constraints in its members");
  }
  return problems;
}

/** One line per position of `schema` with a stripped keyword or lowered words (`lowered`, by node), sorted by JSON pointer:
 *  `<path>: <type>, <words>`. */
function linesOf(schema: unknown, lowered: ReadonlyMap<object, readonly string[]> = new Map()): string[] {
  const lines: [string, string][] = [];
  for (const { pointer, path, node } of positions(schema)) {
    const words = ORDER.flatMap((key) => (node[key] === undefined ? [] : [DESCRIBED[key]!(node[key])].filter((w): w is string => w !== undefined)));
    words.push(...(lowered.get(node) ?? []));
    if (!words.length) continue;
    const type = typeof node.type === "string" ? [node.type] : [];
    lines.push([pointer, `${path || "(the whole value)"}: ${[...type, ...words].join(", ")}`]);
  }
  return lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, line]) => line);
}

/** One line per position that has a stripped keyword, sorted by JSON pointer: `<path>: <type>, <words>`. */
export function describeDropped(schema: unknown): string[] {
  return linesOf(schema);
}

/** The description Codex forwards for a tool: its own, then the lowered and the stripped constraints of the copy it is
 *  offered (lowerForCodex) under one heading. */
export function describedDescription(description: string, schema: unknown): string {
  return offeredToCodex(description, schema).description;
}

/** What the adapter offers Codex for a tool with `description` and input `schema`: the lowered copy (lowerForCodex) as
 *  its input schema, and its description with that copy's lines under one heading. */
export function offeredToCodex(description: string, schema: unknown): { description: string; inputSchema: Record<string, unknown> } {
  const { schema: lowered, lines } = lowerForCodex(schema);
  return { description: lines.length ? `${description}\n\n${DESCRIBED_HEADING}\n${lines.map((l) => `- ${l}`).join("\n")}` : description, inputSchema: lowered as Record<string, unknown> };
}

/** `schema` as Codex forwards it, once its strippable keywords are gone: the original less the described keywords, a position
 *  left empty typed `{ "type": "string" }` and an object position with no `properties` given `properties: {}`, as measured.
 *  For tests, and the recorded column. */
export function stripDescribed(schema: unknown): unknown {
  const copy = structuredClone(schema);
  for (const { node } of positions(copy)) {
    let stripped = false;
    for (const key of [...CODEX_DESCRIBED_KEYWORDS, ...NOISE]) if (key in node) { delete node[key]; stripped = true; }
    // A const is an enum of one; an enum or const with no type is typed string (strings only: the others are refused).
    if (node.const !== undefined) { node.enum = [node.const]; delete node.const; }
    if (Array.isArray(node.enum) && node.type === undefined) node.type = "string";
    if (stripped && Object.keys(node).length === 0) node.type = "string";
    if (node.type === "object" && node.properties === undefined) node.properties = {};
  }
  return copy;
}
