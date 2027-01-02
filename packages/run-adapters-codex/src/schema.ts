// What the Codex adapter does about the schema of a tool, written for AgentRun. Codex 0.164.0 sanitizes the JSON Schema
// of every tool it offers its model (measured on the pinned binary, test/fixtures/schema-column.json): it drops a set of
// keywords and it drops or retypes a few shapes. So that no difference is silent:
//  - a shape Codex drops or retypes is REFUSED when the session is checked, by tool, JSON pointer and keyword;
//  - a keyword Codex only strips (a bound, a pattern, a format, a title, a default) is DESCRIBED, in plain words, in the
//    tool's description, which Codex forwards whole. The tool's own server checks its arguments, as on any harness, and
//    the DSL checks a submit against the original schema; only the model's copy is described. Since 0.180.0 a code-mode
//    model also reads `minimum` and `maximum`, and no other bound, as a comment in the tool's declaration; a classic
//    model still reads neither, so both stay described.
//  - `propertyNames`, `contains` (with `minContains` and `maxContains`), `dependentRequired` and `not` are stripped too,
//    whole, and the node keeps its type (test/fixtures/schema-column.json): they are DESCRIBED, their value written out,
//    and a call to a tool whose schema holds one that says anything is checked against the original schema by the adapter
//    before it runs (needsArgumentCheck), so a call that breaks what the model was not shown is refused, unrun. A schema
//    that check cannot compile is refused with the shapes above.
//  - Two shapes Codex changes are OFFERED to it in a form of the same meaning that it carries (codexOffered): an array
//    with no `items` (Codex makes it an array of strings) is given `items: {}`, and a position with no `type` (Codex
//    forwards it `{}`, its description lost, or types it from its keywords: `maximum` a number, `format` a string,
//    `properties` an object) is given every JSON type. The host's schema is unchanged; only Codex's copy is.

import { toolArgumentCheckProblem, toolSchemaProblems } from "@parcha/agentrun-kernel";

/** The keywords Codex strips and the adapter describes, with the words for each (`node`: the position they are at). */
const DESCRIBED: Readonly<Record<string, (value: unknown, node: Record<string, unknown>) => string | undefined>> = Object.freeze({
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
  // Schema-valued: written out whole, since Codex drops the whole value. A name rule every JSON name meets says nothing.
  propertyNames: (v) => (v === false ? "no properties" : anyName(v) ? undefined : `property names match ${JSON.stringify(v)}`),
  contains: (v, node) => containsWords(v, node.minContains, node.maxContains),
  // Said with contains; without it they bound nothing.
  minContains: () => undefined,
  maxContains: () => undefined,
  dependentRequired: (v) => {
    const rules = isObject(v) ? Object.entries(v).filter((rule): rule is [string, string[]] => Array.isArray(rule[1]) && rule[1].length > 0) : [];
    return rules.length ? rules.map(([name, needs]) => `when ${name} is given, ${needs.join(" and ")} ${needs.length > 1 ? "are" : "is"} required too`).join("; ") : undefined;
  },
  // `not: false` accepts every value and says nothing.
  not: (v) => (v === false ? undefined : `must not match ${JSON.stringify(v)}`),
});
/** The keywords above whose value is a schema or a rule Codex drops whole: a call to a tool with one that says
 *  anything is checked by the adapter (needsArgumentCheck). */
const DROPPED_WHOLE: readonly string[] = Object.freeze(["propertyNames", "contains", "minContains", "maxContains", "dependentRequired", "not"]);
/** Of those, the ones that carry a rule (minContains and maxContains are said with contains). */
const DROPPED_RULES: readonly string[] = Object.freeze(["propertyNames", "contains", "dependentRequired", "not"]);
/** Keywords Codex strips that mean nothing to a model: a comment for people, the dialect marker `$schema` (Codex drops it
 *  whatever it names, and the shared check has already refused one that names no dialect the harnesses take), and the
 *  DSL's own `criteria`, which the DSL removes from the model's copy itself. Dropped without a word. */
const NOISE: readonly string[] = Object.freeze(["$comment", "$schema", "criteria"]);
/** The order the words of one position are written in. */
const ORDER = ["pattern", "format", "exclusiveMinimum", "exclusiveMaximum", "minimum", "maximum", "multipleOf", "minLength", "maxLength", "maxItems", "minProperties", "maxProperties", "propertyNames", "dependentRequired", "contains", "not", "uniqueItems", "nullable", "readOnly", "writeOnly", "deprecated", "default", "examples", "title"];
export const CODEX_DESCRIBED_KEYWORDS: readonly string[] = Object.freeze(Object.keys(DESCRIBED));

/** The heading the described constraints go under, in the tool's description. */
export const DESCRIBED_HEADING = "Constraints on the arguments (checked on every call; not part of the schema you were given):";

const show = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const SCALAR = (v: unknown) => v === null || ["string", "number", "boolean"].includes(typeof v);
/** Whether a `propertyNames` schema holds every name: `true`, `{}`, or only `{ "type": "string" }` (a name is a string). */
const anyName = (v: unknown) => v === true || (isObject(v) && Object.entries(v).every(([key, value]) => key === "type" && value === "string"));
/** What a `contains` asks of an array, with its `minContains` and `maxContains`; undefined when that is nothing. */
const containsWords = (schema: unknown, min: unknown, max: unknown): string | undefined => {
  const least = typeof min === "number" ? min : 1;
  const most = typeof max === "number" ? max : undefined;
  if (least === 0 && most === undefined) return undefined;
  const count = most === undefined ? `at least ${least}` : least === 0 ? `at most ${most}` : least === most ? `exactly ${least}` : `at least ${least} and at most ${most}`;
  return `${count} ${count === "at least 1" || count === "exactly 1" || count === "at most 1" ? "item matches" : "items match"} ${JSON.stringify(schema)}`;
};

/** The keywords whose value is a map of schemas, a schema, or a list of schemas: where a schema position is. Not
 *  `contains`, `propertyNames` or `not`: Codex drops their schema whole, and it is described whole at its parent. */
const SCHEMA_MAPS = ["properties", "$defs", "definitions", "dependentSchemas"] as const;
const SCHEMA_LISTS = ["anyOf", "oneOf", "allOf"] as const;
const SCHEMA_ONES = ["items", "additionalProperties", "unevaluatedItems", "unevaluatedProperties"] as const;

/** One schema position: its JSON pointer, a readable path for a person, and its node. */
interface Position { pointer: string; path: string; node: Record<string, unknown>; inAllOf: boolean }

const esc = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** The schema positions directly below `node`, in the order they are visited. */
function childrenOf({ pointer, path, node, inAllOf }: Position, wire: boolean): Position[] {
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
  // Pi shares the Responses policy but can forward schemas the Codex CLI strips whole.
  if (wire) for (const key of ["contains", "propertyNames", "additionalItems", "not"]) add(node[key], `${pointer}/${key}`, `${path}.${key}`);
  for (const key of ["if", "then", "else"]) add(node[key], `${pointer}/${key}`, `${path}${path ? "." : ""}(${key})`);
  if (Array.isArray(node.prefixItems)) node.prefixItems.forEach((s, i) => add(s, `${pointer}/prefixItems/${i}`, `${path}[${i}]`));
  if (isObject(node.patternProperties)) for (const [name, sub] of Object.entries(node.patternProperties)) add(sub, `${pointer}/patternProperties/${esc(name)}`, `${path}.(${name})`);
  return out;
}

/** Every schema position of `schema`, depth first, with `$defs` and union branches. A loop with its own stack, so no
 *  depth of schema overflows the call stack. */
function positions(schema: unknown, wire = false): Position[] {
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
    const below = childrenOf(here, wire);
    for (let i = below.length - 1; i >= 0; i -= 1) stack.push(below[i]!);
  }
  return out;
}

/** Responses can fail to compile a pattern intersected with a length range, rejecting the
 *  whole request. Keep the range on the model's copy. The original still validates calls. */
export function catalogParameters(schema: unknown): unknown {
  const paired = ({ node }: Position) => typeof node.pattern === "string" &&
    (typeof node.minLength === "number" || typeof node.maxLength === "number");
  if (!positions(schema, true).some(paired)) return schema;
  const copy = structuredClone(schema);
  for (const position of positions(copy, true)) if (paired(position)) delete position.node.pattern;
  return copy;
}

/** The shapes of `schema` Codex would drop or retype, as one refusal each: `<tool>: <pointer>: <keyword> is not supported by
 *  Codex 0.164.0 (it drops or retypes it)`. Empty when Codex carries the schema (less what is described). */
export function codexSchemaProblems(tool: string, schema: unknown): string[] {
  const problems: string[] = [];
  const refuse = (pointer: string, keyword: string) => problems.push(`${tool}: ${pointer || "/"}: ${keyword} is not supported by Codex 0.164.0 (it drops or retypes it)`);
  for (const { pointer, node } of positions(schema)) {
    if (Array.isArray(node.items)) refuse(`${pointer}/items`, "items (an array)");
    if (node.prefixItems !== undefined) refuse(`${pointer}/prefixItems`, "prefixItems");
    if (node.patternProperties !== undefined) refuse(`${pointer}/patternProperties`, "patternProperties");
    const conditional = ["if", "then", "else"].find((key) => node[key] !== undefined);
    if (conditional) refuse(`${pointer}/${conditional}`, "if/then/else");
    if ((Array.isArray(node.enum) && node.enum.some((v) => !SCALAR(v))) || (node.const !== undefined && !SCALAR(node.const))) refuse(`${pointer}/${node.const !== undefined && !SCALAR(node.const) ? "const" : "enum"}`, "enum with a non-scalar value");
    // With no `type`, Codex types an enum or a const `string`: a number, a boolean or a null in it would be mistyped.
    const values = Array.isArray(node.enum) ? node.enum : node.const !== undefined ? [node.const] : [];
    if (node.type === undefined && values.every(SCALAR) && values.some((v) => typeof v !== "string")) refuse(`${pointer}/${Array.isArray(node.enum) ? "enum" : "const"}`, "enum with non-string values and no type (Codex types it string)");
    if (node.items === true || node.items === false) refuse(`${pointer}/items`, "items (a boolean)");
    if (Array.isArray(node.allOf) && node.allOf.some((member) => isObject(member) && positions(member).some((p) => CODEX_DESCRIBED_KEYWORDS.some((k) => k !== "title" && k !== "default" && p.node[k] !== undefined)))) refuse(`${pointer}/allOf`, "allOf with constraints in its members");
  }
  // A dropped rule is held by the adapter's check of each call: a schema that check cannot compile is refused here.
  const unchecked = !problems.length && needsArgumentCheck(schema) ? toolArgumentCheckProblem(schema) : undefined;
  if (unchecked) problems.push(`${tool}: /: ${unchecked}, and Codex 0.164.0 drops a rule of it that only that check holds`);
  return problems;
}

/** Everything Codex's session check refuses in the input schema of `tool`: what no harness takes (toolSchemaProblems: an
 *  object root, valid 2020-12, no remote $ref), then what Codex would drop or retype (codexSchemaProblems). A place the
 *  first refuses is not refused again by the second, and a schema the first refuses as a whole (its root, or that it is
 *  not JSON: a cycle only code can build) is not walked again, since Codex's rules would never reach the end of a cycle.
 *  The adapter's check() and its facts' schemaProblems both say this, so a save refuses what a run's start would. */
export function codexToolSchemaProblems(tool: string, schema: unknown): string[] {
  const shared = toolSchemaProblems(tool, schema);
  const wholly = shared.some((problem) => problem.startsWith(`${tool}: /:`));
  if (wholly) return shared;
  const refusedAt = new Set(shared.map((problem) => /^[^:]*: (\S+):/.exec(problem)?.[1]));
  return [...shared, ...codexSchemaProblems(tool, schema).filter((problem) => !refusedAt.has(/^[^:]*: (\S+):/.exec(problem)?.[1]))];
}

/** One line per position that has a stripped keyword, sorted by JSON pointer: `<path>: <type>, <words>`. */
export function describeDropped(schema: unknown): string[] {
  const lines: [string, string][] = [];
  for (const { pointer, path, node } of positions(schema)) {
    const words = ORDER.flatMap((key) => (node[key] === undefined ? [] : [DESCRIBED[key]!(node[key], node)].filter((w): w is string => w !== undefined)));
    if (!words.length) continue;
    const type = typeof node.type === "string" ? [node.type] : [];
    lines.push([pointer, `${path || "(the whole value)"}: ${[...type, ...words].join(", ")}`]);
  }
  return lines.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, line]) => line);
}

/** Every JSON type, the `type` a position with none is given in Codex's copy (integer is in number). */
const ANY_TYPE: readonly string[] = Object.freeze(["string", "number", "boolean", "object", "array", "null"]);
/** Keywords that give a position with no `type` its type from their own schemas or values: Codex carries such a position
 *  as it is (an enum or const it types itself, and the check refuses where that mistypes it). */
const TYPED_BY: readonly string[] = Object.freeze(["anyOf", "oneOf", "allOf", "$ref", "enum", "const"]);

/** `schema` as the adapter offers it to Codex, a copy of the same meaning in the form Codex 0.164.0 carries unchanged
 *  (measured on the pinned binary, test/fixtures/schema-column.json):
 *  - a position with no `type`, any keyword and none of TYPED_BY is given every JSON type (ANY_TYPE). Codex forwards
 *    such a position `{}` and drops its description, or types it from its keywords (`maximum`, `multipleOf`,
 *    `exclusiveMinimum`: number; `format`: string; `properties`, `required`, `additionalProperties`: object; `items`:
 *    array), a narrower value than the schema allows. A list of types it carries whole, with the description.
 *  - an array position (its `type` is or lists "array") with no `items` and no `prefixItems` is given `items: {}`. Codex
 *    gives it `items: { "type": "string" }`, an array of strings; `items: {}` it carries as it is.
 *  `{}` is left as it is: Codex carries it. The schema passed in is not changed, and is itself the answer when no position
 *  needs either. */
export function codexOffered<T>(schema: T): T {
  if (!positions(schema).some(({ node }) => untyped(node) || itemless(node))) return schema;
  // Its JSON form, which is what Codex is sent: a schema object may carry what no clone copies (its own toJSON).
  const copy = JSON.parse(JSON.stringify(schema)) as T;
  for (const { node } of positions(copy)) {
    if (untyped(node)) node.type = [...ANY_TYPE];
    if (itemless(node)) node.items = {};
  }
  return copy;
}

/** The types a position's `type` names: one, a list, or none. */
const typesOf = (node: Record<string, unknown>): unknown[] => (typeof node.type === "string" ? [node.type] : Array.isArray(node.type) ? node.type : []);
/** A position with no `type`, a keyword, and none of TYPED_BY: codexOffered gives it every JSON type. */
const untyped = (node: Record<string, unknown>): boolean => node.type === undefined && Object.keys(node).length > 0 && !TYPED_BY.some((key) => key in node);
/** An array position with no `items` and no `prefixItems`: codexOffered gives it `items: {}`. */
const itemless = (node: Record<string, unknown>): boolean => typesOf(node).includes("array") && node.items === undefined && node.prefixItems === undefined;

/** The description Codex forwards for a tool: its own, then the described constraints under one heading. */
export function describedDescription(description: string, schema: unknown): string {
  const lines = describeDropped(schema);
  return lines.length ? `${description}\n\n${DESCRIBED_HEADING}\n${lines.map((l) => `- ${l}`).join("\n")}` : description;
}

/** `schema` as Codex forwards it, offered as codexOffered offers it: the copy less the described keywords, and a position
 *  that may be an object (its `type` is or lists "object") with no `properties` given `properties: {}`, as measured. For
 *  tests, and the recorded column. */
export function stripDescribed(schema: unknown): unknown {
  const offered = codexOffered(schema);
  const copy = offered === schema ? structuredClone(schema) : offered;
  for (const { node } of positions(copy)) {
    // A keyword Codex drops whole leaves the node's type as it was (measured: an untyped node is forwarded `{}`).
    for (const key of DROPPED_WHOLE) delete node[key];
    for (const key of [...CODEX_DESCRIBED_KEYWORDS, ...NOISE]) delete node[key];
    // A const is an enum of one; an enum or const with no type is typed string (strings only: the others are refused).
    if (node.const !== undefined) { node.enum = [node.const]; delete node.const; }
    if (Array.isArray(node.enum) && node.type === undefined) node.type = "string";
    if (typesOf(node).includes("object") && node.properties === undefined) node.properties = {};
  }
  return copy;
}

/** Whether a call to a tool with `schema` is checked against it by the adapter before it runs: when the schema holds a
 *  rule Codex drops whole (DROPPED_RULES) that a call can break, which the model is told in words but not given in its
 *  schema. A rule that says nothing (`propertyNames: { "type": "string" }`, a record of any keys) needs no check. */
export function needsArgumentCheck(schema: unknown): boolean {
  return positions(schema).some(({ node }) => DROPPED_RULES.some((key) => node[key] !== undefined && DESCRIBED[key]!(node[key], node) !== undefined));
}
