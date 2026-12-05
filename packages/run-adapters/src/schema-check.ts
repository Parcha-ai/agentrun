// What every harness adapter refuses in a tool's input schema before a session starts. Written for AgentRun.
//
// Three checks, the same on every harness so their columns agree by construction: the root is `{ "type": "object" }`
// (a tool's input is an object of arguments; on the pinned Claude CLI one tool with any other root loses every tool of
// the session, the submit tool too); the schema is valid JSON Schema 2020-12 (what Anthropic's API checks, and an
// invalid schema means nothing on any harness); and no `$ref` leaves the schema (a remote one is fetched by no harness,
// so the model never sees what it names). A local `$ref` into `$defs` is fine. Each adapter's `check()` calls this
// first, then adds only its own harness's measured refusals.
import { Ajv2020 } from "ajv/dist/2020.js";
// The 2020-12 meta-schema, compiled at build time (scripts/build-metaschema.mjs): a live Ajv compiles it on its first
// check, about 100 ms of a run's start.
import validateMetaschema from "./metaschema-2020.js";

const isPlain = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const pointer = (path: string) => path || "/";
const escape = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");

/** The keywords whose value is a schema, a list of schemas, or a map of names to schemas (JSON Schema 2020-12, with the
 *  older spellings a generator still writes). Every other keyword holds values (default, examples, const, enum, ...). */
const SCHEMA_ONE = new Set(["items", "additionalItems", "additionalProperties", "contains", "propertyNames", "unevaluatedItems", "unevaluatedProperties", "not", "if", "then", "else", "contentSchema"]);
const SCHEMA_LISTS = new Set(["allOf", "anyOf", "oneOf", "prefixItems", "items"]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);

/** The `$schema` dialects Anthropic's API takes (measured; with or without a trailing "#"). Any other value, or one that
 *  is not a string, it rejects. A schema is checked as 2020-12 whichever of these it names, as the API does. */
const DIALECTS = new Set([
  "https://json-schema.org/draft/2020-12/schema", "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema", "http://json-schema.org/draft-06/schema", "http://json-schema.org/draft-04/schema",
]);

/** Where `schema`, the input schema of the tool `tool`, is refused on every harness, as `<tool>: <JSON pointer>: <why>`;
 *  empty when it may be used. */
export function toolSchemaProblems(tool: string, schema: unknown): string[] {
  if (!isPlain(schema) || schema.type !== "object") {
    return [`${tool}: /: the root must be {"type": "object"} (a tool's input is an object of arguments), not ${String(JSON.stringify(isPlain(schema) ? schema.type ?? null : schema) ?? schema).slice(0, 60)}`];
  }
  // A schema is sent as JSON: one that is not JSON (a cycle in its objects, a BigInt) is refused before anything walks it.
  try {
    JSON.stringify(schema);
  } catch (error) {
    return [`${tool}: /: the schema is not JSON (${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 80)}); a tool's input schema is sent as JSON`];
  }
  const problems: string[] = [];
  const { $schema: dialect, ...body } = schema;
  if (dialect !== undefined && !(typeof dialect === "string" && DIALECTS.has(dialect.replace(/#$/, "")))) {
    problems.push(`${tool}: /$schema: ${String(JSON.stringify(dialect)).slice(0, 80)} names no JSON Schema dialect (2020-12, 2019-09, draft-07, -06 or -04)`);
  }
  let valid: boolean;
  try {
    valid = validateMetaschema(body);
  } catch (error) {
    problems.push(`${tool}: /: ${String((error as Error)?.message ?? error).slice(0, 120)} (not valid JSON Schema 2020-12)`);
    valid = true;
  }
  if (!valid) {
    // One problem per place: the metaschema's own anyOf wrappers repeat a place's failure.
    const seen = new Set<string>();
    for (const error of validateMetaschema.errors ?? []) {
      if (error.keyword === "anyOf" || seen.has(error.instancePath)) continue;
      seen.add(error.instancePath);
      problems.push(`${tool}: ${pointer(error.instancePath)}: ${error.message ?? "invalid"} (not valid JSON Schema 2020-12)`);
    }
  }
  // Only where a schema sits: a "$ref" inside default, examples, const or enum is a value, and a property's name is a name.
  // A loop with its own stack, not recursion, so no depth of schema can overflow it.
  const pending: [unknown, string][] = [[schema, ""]];
  while (pending.length) {
    const [node, at] = pending.pop()!;
    if (!isPlain(node)) continue;
    const ref = node.$ref;
    if (typeof ref === "string" && !ref.startsWith("#")) problems.push(`${tool}: ${at}/$ref: a remote $ref (${JSON.stringify(ref).slice(0, 80)}) is refused; only a local one ("#/$defs/...") is followed`);
    const next: [unknown, string][] = [];
    for (const [key, value] of Object.entries(node)) {
      const here = `${at}/${escape(key)}`;
      if (SCHEMA_MAPS.has(key) && isPlain(value)) for (const [name, sub] of Object.entries(value)) next.push([sub, `${here}/${escape(name)}`]);
      else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) value.forEach((sub, i) => next.push([sub, `${here}/${i}`]));
      else if (SCHEMA_ONE.has(key)) next.push([value, here]);
    }
    // Children in reverse onto the stack, so they're visited in the schema's order.
    for (let i = next.length - 1; i >= 0; i -= 1) pending.push(next[i]!);
  }
  return problems;
}

/** Each schema's compiled check, or why it could not be compiled; compiled once per schema object, each in an Ajv of its
 *  own (one shared instance would keep every schema it compiled, and refuse a second schema with the same `$id`). */
const compiled = new WeakMap<object, ((args: unknown) => boolean) & { errors?: unknown } | Error>();
const checkOf = (schema: Record<string, unknown>) => {
  let check = compiled.get(schema);
  if (!check) {
    const { $schema: _dialect, ...body } = schema;
    try {
      const compiledCheck = new Ajv2020({ strict: false, allErrors: true, validateFormats: false, logger: false }).compile(body);
      // An `$async` schema compiles to a check that answers a Promise: a call must be checked before it runs, so one
      // that can only be checked later is refused here, never taken as met.
      check = (compiledCheck as { $async?: boolean }).$async ? new Error("an $async schema is checked only later, not before the call runs") : compiledCheck;
    } catch (error) {
      check = new Error(String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 120));
    }
    compiled.set(schema, check);
  }
  return check;
};

/** Why `schema`, a tool's input schema, cannot be compiled to check a call's arguments (toolArgumentProblems), or
 *  undefined when it can: a local `$ref` that names nothing, say, which the metaschema does not catch. */
export function toolArgumentCheckProblem(schema: unknown): string | undefined {
  if (!isPlain(schema)) return "the tool's schema is not an object";
  const check = checkOf(schema);
  return check instanceof Error ? `the tool's schema could not be compiled to check its calls (${check.message})` : undefined;
}

/** Where the arguments `args` of a call break `schema`, the tool's input schema: one line each, `<JSON pointer>: <why>`,
 *  at most five; empty when they meet it. For a harness that does not show its model the whole schema, so a call that
 *  breaks what the model was not shown is refused by the host, unrun. `format` is not checked (a name, not a rule here);
 *  `$schema` is read as 2020-12, as toolSchemaProblems reads it. A schema that cannot be compiled refuses every call
 *  (toolArgumentCheckProblem says so before a session starts). */
export function toolArgumentProblems(schema: unknown, args: unknown): string[] {
  const unchecked = toolArgumentCheckProblem(schema);
  if (unchecked) return [`/: ${unchecked}`];
  const check = checkOf(schema as Record<string, unknown>) as ((args: unknown) => boolean) & { errors?: unknown };
  if (check(args)) return [];
  const lines: string[] = [];
  for (const error of (check.errors ?? []) as { instancePath: string; keyword: string; message?: string; propertyName?: string }[]) {
    // A propertyNames failure comes twice: the name's own failure (with propertyName), then "property name must be valid".
    if (error.keyword === "propertyNames") continue;
    const line = `${pointer(error.instancePath)}${error.propertyName !== undefined ? ` (the property name ${JSON.stringify(error.propertyName)})` : ""}: ${error.message ?? "invalid"}`;
    if (!lines.includes(line)) lines.push(line);
  }
  return (lines.length ? lines : ["/: the arguments do not meet the tool's schema"]).slice(0, 5);
}
