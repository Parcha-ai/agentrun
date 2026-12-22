// A catalog tool's arguments that a model can lose on the way to the tool: an object whose schema declares no
// properties (fal's run_model `input`) or a list whose schema declares no items (an Apify actor's `searchTerms`, through
// monid). Seen 2026-12 in production traces of particle-1 through serve's gateway: such a field arrived empty ({} or [])
// in most native calls, while the declared fields beside it arrived whole, and the same arguments written by a
// codemode script arrived whole.
//
// So each such field is offered as either its value or that value written as JSON text (a string), the text is read
// back into the value before the call leaves (a field the tool takes as an object or list never receives a string),
// and a call that fails with such a field empty tells the model how to send it again, instead of the model resending
// the same empty call. Only the tool's declared fields are walked (its properties, and the properties of each declared
// object among them); a field under anyOf, oneOf, allOf or $ref is left as it is.
import type { HostTool } from "@parcha/agentrun-kernel";

type Schema = Record<string, unknown>;
type Kind = "object" | "array";
/** A field the walk found: where it is (its property names from the arguments' root) and what it holds. */
type Unshaped = { readonly path: readonly string[]; readonly kind: Kind };

/** The deepest a field is looked for, from the arguments' root: past it a tool's schema is left as it is. */
const MAX_DEPTH = 6;

const isPlain = (value: unknown): value is Schema => value !== null && typeof value === "object" && !Array.isArray(value);
const typed = (node: Schema, type: Kind) => node.type === type;
const declares = (node: Schema, key: string) => isPlain(node[key]) && Object.keys(node[key] as Schema).length > 0;
/** Combinators and references say a field's shape another way: a node with one is never taken for shapeless. */
const COMBINED = ["anyOf", "oneOf", "allOf", "$ref", "not", "if", "enum", "const"] as const;

/** What `node` holds when it is a field with no shape a model can follow: an object with no properties, pattern
 *  properties or closed additionalProperties, or a list with no items. Undefined for any other. */
export function unshapedKind(node: unknown): Kind | undefined {
  if (!isPlain(node) || COMBINED.some((key) => node[key] !== undefined)) return undefined;
  if (typed(node, "object") && !declares(node, "properties") && !declares(node, "patternProperties") && node.additionalProperties !== false) return "object";
  if (typed(node, "array") && node.items === undefined && node.prefixItems === undefined) return "array";
  if (typed(node, "array") && (node.items === true || (isPlain(node.items) && Object.keys(node.items).length === 0))) return "array";
  return undefined;
}

/** Every shapeless field `schema` declares, by its path, in the order its properties list them. */
export function unshapedFields(schema: unknown): Unshaped[] {
  const found: Unshaped[] = [];
  const walk = (node: unknown, path: readonly string[]) => {
    if (!isPlain(node) || path.length >= MAX_DEPTH || !isPlain(node.properties)) return;
    for (const [name, field] of Object.entries(node.properties)) {
      const kind = unshapedKind(field);
      if (kind) found.push({ path: [...path, name], kind });
      else if (isPlain(field) && typed(field, "object")) walk(field, [...path, name]);
    }
  };
  walk(schema, []);
  return found;
}

/** How a shapeless field's text form is described to the model. */
const textWords = (kind: Kind) =>
  kind === "object"
    ? 'An object, or the same object written as JSON text (a string such as "{\\"prompt\\": \\"a red apple\\"}"); the text form reaches the tool whole.'
    : 'A list, or the same list written as JSON text (a string such as "[\\"first\\", \\"second\\"]"); the text form reaches the tool whole.';

/** `schema` with each of `fields` offered as its value or that value as JSON text: `anyOf` the field as it was declared
 *  and a string, its description kept and the text form said after it. A copy: `schema` is never changed. */
export function textableSchema(schema: Schema, fields: readonly Unshaped[]): Schema {
  if (!fields.length) return schema;
  const copy = structuredClone(schema);
  for (const { path, kind } of fields) {
    let parent: Schema = copy;
    for (const name of path.slice(0, -1)) parent = (parent.properties as Schema)[name] as Schema;
    const properties = parent.properties as Schema;
    const last = path.at(-1)!;
    const { description, title, ...field } = properties[last] as Schema;
    const said = typeof description === "string" && description.trim() ? `${description.trim()} ${textWords(kind)}` : textWords(kind);
    properties[last] = { ...(typeof title === "string" ? { title } : {}), description: said, anyOf: [field, { type: "string" }] };
  }
  return copy;
}

const named = (path: readonly string[]) => path.join(".");

/** `args` with each of `fields` given as JSON text read back into its value. A field whose text is not JSON of its kind
 *  is refused (`refused`), since the tool takes it as an object or list; one given as its value, or not given, is left
 *  as it is. A copy where anything changed: `args` is never changed. */
export function decodedArguments(args: Record<string, unknown>, fields: readonly Unshaped[]): { args: Record<string, unknown> } | { refused: string } {
  let out = args;
  for (const { path, kind } of fields) {
    let holder: unknown = out;
    for (const name of path.slice(0, -1)) holder = isPlain(holder) ? holder[name] : undefined;
    const last = path.at(-1)!;
    if (!isPlain(holder) || typeof holder[last] !== "string") continue;
    let value: unknown;
    try {
      value = JSON.parse(holder[last] as string);
    } catch {
      value = undefined;
    }
    if (kind === "object" ? !isPlain(value) : !Array.isArray(value)) {
      return { refused: `${named(path)} was given as text that is not JSON ${kind === "object" ? "for an object" : "for a list"}, so this call was not sent. Send ${named(path)} as ${kind === "object" ? "an object, or as JSON text of one" : "a list, or as JSON text of one"}.` };
    }
    // Copy the containers on the path, then set the field: the caller's arguments stay as the model sent them.
    out = structuredClone(out);
    let target: Schema = out;
    for (const name of path.slice(0, -1)) target = target[name] as Schema;
    target[last] = value;
  }
  return { args: out };
}

/** The fields among `fields` that `args` holds empty ({} or []). */
export function emptyFields(args: Record<string, unknown>, fields: readonly Unshaped[]): Unshaped[] {
  return fields.filter(({ path, kind }) => {
    let value: unknown = args;
    for (const name of path) value = isPlain(value) ? value[name] : undefined;
    return kind === "object" ? isPlain(value) && Object.keys(value).length === 0 : Array.isArray(value) && value.length === 0;
  });
}

/** What a failed call with `empty` fields adds to its answer: those fields arrived empty, and how to send them whole. */
export function emptyNote(empty: readonly Unshaped[]): string {
  const list = empty.map(({ path }) => `\`${named(path)}\``).join(", ");
  const example = empty[0]?.kind === "array" ? '"[\\"...\\"]"' : '"{\\"prompt\\": \\"...\\"}"';
  return `Note: ${list} arrived empty. Fields written inside ${empty.length > 1 ? "them" : "it"} can be lost on the way from you to this tool. Call again with ${list} written as JSON text, a string such as ${example}, which reaches the tool whole.`;
}

/** `tool` with its shapeless fields offered as their value or JSON text, the text read back before each call leaves (a
 *  text that is not JSON of its kind refused unsent), and a failed call with one of them empty answered with emptyNote
 *  after the tool's own words. A tool with no such field is returned as it is.
 *  `asGiven`: the tool is handed the call's arguments as the model wrote them, and reads the text back itself: a call the
 *  runner makes for the run's process (monid-run.ts monidWhereHeld) is checked there against a person's approval, whose
 *  card holds the model's own arguments, so it is read back only after that check (run-child-host.ts monidCall).
 *  `asIs`: a failed result it names is answered in the tool's own words alone, with no note to call again. */
export function withUnshapedInput(tool: HostTool, options?: { readonly asGiven?: boolean; readonly asIs?: (result: object) => boolean }): HostTool {
  const fields = unshapedFields(tool.inputSchema);
  if (!fields.length || !isPlain(tool.inputSchema)) return tool;
  return {
    ...tool,
    inputSchema: textableSchema(tool.inputSchema, fields),
    call: async (args, context) => {
      const decoded = decodedArguments(isPlain(args) ? args : {}, fields);
      if ("refused" in decoded) return { text: decoded.refused, isError: true };
      const result = await tool.call(options?.asGiven ? args : decoded.args, context);
      const empty = result.isError && !options?.asIs?.(result) ? emptyFields(decoded.args, fields) : [];
      return empty.length ? { ...result, text: `${result.text}\n\n${emptyNote(empty)}` } : result;
    },
  };
}
