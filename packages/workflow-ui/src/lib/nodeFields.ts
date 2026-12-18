import { format, workflowLabels } from "../labels";
// What a node's property form shows, and how each of its fields is written. The fields come from the DSL's edits
// (`editableFields`, `requiredFields`), so the form offers exactly what `setField` writes and never a child slot; the
// input each one gets comes from the workflow's JSON Schema, so a field the schema adds or retypes changes the form with
// no change here. What the schema has no word for is the one list written by hand below: which strings are prose or
// code of several lines.
//
// Every change goes through an edit of `@dsl/edit`: the label through `rename`, which carries the references to a key the
// label is; a new name for a key the node already writes (its `as`, a map's `failedAs`) through `renameKey`, which carries
// that key's readers; every other field, a key being added or removed among them, through `setField`. A node that writes
// under its label takes no `as` here at all.

import { editableFields, EditError, type EditResult, locate, rename, renameKey, type RenameKeyOptions, type RenameResult, requiredFields, setField, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
import { AGENT_CONTEXTS, CALL_TRANSPORTS, EFFORT_LEVELS, MODEL_TIERS, PROSE_ARTIFACT_TYPES, THINKING_LEVELS } from "@dsl/vocabulary";
import { WORKFLOW_SCHEMA } from "./workflowSchema";

/** One JSON Schema, as much of it as the form reads. */
export type JsonSchema = {
  type?: string | string[]; const?: unknown; enum?: unknown[]; anyOf?: JsonSchema[]; $ref?: string; properties?: Record<string, JsonSchema>;
  minimum?: number; exclusiveMinimum?: number; description?: string;
};
/** The workflow document's schema: its definitions, a node's (`WorkflowNode`) a union of one schema per kind and form. */
export type WorkflowJsonSchema = { definitions: Record<string, JsonSchema> };

/** The input a field gets. `text`: one line, or several for prose and code; `number`: `integer` for a whole number, `min`
 *  the least it may be and `above` what it must exceed; `enum`: one of `options`; `json`: anything else the schema
 *  describes (an object, an array, a choice of shapes), typed as JSON text, `takes` the JSON type its top must be. */
export type FieldInput =
  | { kind: "text"; lines: "one" | "many" }
  | { kind: "number"; integer: boolean; min?: number; above?: number }
  | { kind: "boolean" }
  | { kind: "enum"; options: string[] }
  | { kind: "json"; takes?: "object" | "array" };
/** One field of the form: its name in the node's JSON, whether the node's kind needs it, its input, and what the schema
 *  says it is for. */
/** A field the form draws: its name in the document, the words it is labelled with, whether its kind requires it, its
 *  input and what the schema says it is for. */
export type NodeField = { name: string; label: string; required: boolean; input: FieldInput; description?: string };

// The few field names whose words, split as they are, read badly: a unit, an initialism, a shortened word.
const FIELD_LABELS: Readonly<Record<string, string>> = {
  timeoutMs: "Timeout (ms)", deadline_s: "Deadline (s)", budget_usd: "Budget (USD)", sopSection: "SOP section",
  maxIters: "Max iterations", expect_iters: "Expected iterations",
};
/** The words a field is labelled with: its name split at each capital and underscore, the first word capitalised
 *  (`failedAs`: "Failed as"), or the name as it is where it splits into no words. The label shows them uppercase in CSS
 *  alone, so what a screen reader names the field is these words. */
export function fieldLabel(name: string): string {
  if (Object.hasOwn(FIELD_LABELS, name)) return FIELD_LABELS[name]!;
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_]+/).filter(Boolean).map((word) => word.toLowerCase());
  return words.length ? [words[0]!.charAt(0).toUpperCase() + words[0]!.slice(1), ...words.slice(1)].join(" ") : name;
}

// The schema says a field is a string; it cannot say the string is prose or code that runs to several lines.
const LONG_TEXT: ReadonlySet<string> = new Set(["instructions", "code", "command", "summary", "describe"]);
// The schema lists an enum's values sorted; the vocabulary has them in the order a person reads them (minimal to high).
const ORDERS: readonly (readonly string[])[] = [EFFORT_LEVELS, THINKING_LEVELS, MODEL_TIERS, AGENT_CONTEXTS, CALL_TRANSPORTS];

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A schema with its `$ref`s followed: the definition's schema, under the field's own description when it has one. */
function resolved(schema: WorkflowJsonSchema, field: JsonSchema): JsonSchema {
  let out = field;
  for (let hops = 0; out.$ref && hops < 8; hops++) {
    const target = schema.definitions[out.$ref.replace(/^#\/definitions\//, "")];
    if (!target) return {};
    out = { ...target, description: out.description ?? target.description };
  }
  return out;
}
const typeOf = (field: JsonSchema): string | undefined => (typeof field.type === "string" ? field.type : undefined);
/** The JSON type a value of this schema always has at its top, when it is an object or an array. */
function takesOf(schema: WorkflowJsonSchema, field: JsonSchema): "object" | "array" | undefined {
  const types = new Set(field.anyOf ? field.anyOf.map((option) => typeOf(resolved(schema, option))) : [typeOf(field)]);
  const [only] = types;
  return types.size === 1 && (only === "object" || only === "array") ? only : undefined;
}
const ordered = (values: string[]): string[] => {
  const order = ORDERS.find((names) => names.length === values.length && values.every((value) => names.includes(value)));
  return order ? [...order] : values;
};

function inputOf(schema: WorkflowJsonSchema, name: string, field: JsonSchema): FieldInput {
  if (typeof field.const === "string") return { kind: "enum", options: [field.const] };
  if (Array.isArray(field.enum) && field.enum.every((value) => typeof value === "string")) return { kind: "enum", options: ordered(field.enum as string[]) };
  switch (typeOf(field)) {
    case "string": return { kind: "text", lines: LONG_TEXT.has(name) ? "many" : "one" };
    case "number": case "integer": return {
      kind: "number", integer: field.type === "integer",
      ...(typeof field.minimum === "number" ? { min: field.minimum } : {}),
      ...(typeof field.exclusiveMinimum === "number" ? { above: field.exclusiveMinimum } : {}),
    };
    case "boolean": return { kind: "boolean" };
  }
  const takes = takesOf(schema, field);
  return takes ? { kind: "json", takes } : { kind: "json" };
}

/** The schema of the node's kind, and of its form where a kind has two (a judged route, a route by value): the one that
 *  has every field the edits let the node write. */
function variantOf(schema: WorkflowJsonSchema, node: WorkflowNodeJson): JsonSchema | undefined {
  const variants = (schema.definitions.WorkflowNode?.anyOf ?? []).filter((variant) => variant.properties?.node?.const === node.node);
  const fields = editableFields(node);
  return variants.find((variant) => fields.every((field) => Object.hasOwn(variant.properties ?? {}, field))) ?? variants[0];
}

/** The form's fields for a node, in the order its kind lists them: every field `setField` writes on it, none of its child
 *  slots. A field the schema does not describe gets a JSON input. */
export function nodeFields(node: WorkflowNodeJson, schema: WorkflowJsonSchema = WORKFLOW_SCHEMA): NodeField[] {
  const variant = variantOf(schema, node);
  const required = requiredFields(node);
  const file = typeof node.type === "string" && node.type.trim() && !(PROSE_ARTIFACT_TYPES as readonly string[]).includes(node.type);
  return editableFields(node).filter(name => node.node !== "artifact" || name !== "path" || file).map((name) => {
    const own = variant?.properties?.[name];
    const field = own ? resolved(schema, own) : undefined;
    const description = field?.description?.replace(/`/g, "").replace(/\s+/g, " ").trim();
    return { name, label: fieldLabel(name), required: required.includes(name) || (node.node === "artifact" && name === "path"), input: field ? inputOf(schema, name, field) : { kind: "json" }, ...(description ? { description } : {}) };
  });
}

/** Whether a value can be shown in an input as it is; one that cannot (a number where the schema says text, an enum's
 *  unknown value) is shown as JSON, so the form never loses what the document holds. An enum's empty text is the
 *  placeholder a node from the palette holds (a call's `via: ""`), which no enum lists: its picker shows nothing picked. */
export function fits(input: FieldInput, value: unknown): boolean {
  if (value === undefined) return true;
  switch (input.kind) {
    case "text": return typeof value === "string";
    case "number": return typeof value === "number";
    case "boolean": return typeof value === "boolean";
    case "enum": return typeof value === "string" && (value === "" || input.options.includes(value));
    case "json": return true;
  }
}

/** A field's value as its input's text: a string as it is, a number in figures, anything else as indented JSON; nothing
 *  for a field the node does not have. */
export function draftOf(input: FieldInput, value: unknown): string {
  if (value === undefined) return "";
  if (input.kind === "text" && typeof value === "string") return value;
  if (input.kind === "number" && typeof value === "number") return String(value);
  return JSON.stringify(value, null, 2);
}

/** What a field's typed text writes: the value (undefined for an empty field, which removes it), or why the text is not
 *  one the schema takes, said of the field by `label`, the words it is labelled with. */
export function readDraft(label: string, input: FieldInput, text: string, words = workflowLabels): { ok: true; value: unknown } | { ok: false; message: string } {
  if (text.trim() === "" && input.kind !== "text") return { ok: true, value: undefined };
  switch (input.kind) {
    case "number": {
      const value = Number(text);
      if (!Number.isFinite(value)) return { ok: false, message: format(words.numberError, { name: label }) };
      if (input.integer && !Number.isInteger(value)) return { ok: false, message: format(words.integerError, { name: label }) };
      if (input.min !== undefined && value < input.min) return { ok: false, message: format(words.minError, { name: label, min: input.min }) };
      if (input.above !== undefined && value <= input.above) return { ok: false, message: format(words.aboveError, { name: label, min: input.above }) };
      return { ok: true, value };
    }
    case "json": {
      let value: unknown;
      try { value = JSON.parse(text); } catch (error) { return { ok: false, message: format(words.invalidJson, { error: error instanceof Error ? error.message : String(error) }) }; }
      if (input.takes === "object" && !isObject(value)) return { ok: false, message: format(words.objectError, { name: label }) };
      if (input.takes === "array" && !Array.isArray(value)) return { ok: false, message: format(words.arrayError, { name: label }) };
      return { ok: true, value };
    }
    default: return { ok: true, value: text === "" ? undefined : text };
  }
}

const unescape = (part: string): string => part.replace(/~1/g, "/").replace(/~0/g, "~");
/** The node at a JSON Pointer of the document, or undefined when no node sits there. */
export function nodeAt(doc: WorkflowDocument, path: string): WorkflowNodeJson | undefined {
  let value: unknown = doc;
  for (const part of path.split("/").slice(1)) value = Array.isArray(value) ? value[Number(unescape(part))] : isObject(value) ? value[unescape(part)] : undefined;
  return isObject(value) && typeof value.node === "string" ? value : undefined;
}

type KeyField = NonNullable<RenameKeyOptions["field"]>;
/** The fields that name a state key the node writes, which renameKey renames with their readers: its `as`, and a map's
 *  `failedAs`. */
const KEY_FIELDS: readonly KeyField[] = ["as", "failedAs"];
const isKeyField = (field: string): field is KeyField => (KEY_FIELDS as readonly string[]).includes(field);

/** Why the `as` of a node that writes under its label is not written. */
export const LABEL_KEY_HINT = "Writes under its label: rename the label to rename its key.";

/** Whether the node at `path` writes under its label, having no `as`: an agent, decide, extract or code node does (a code
 *  node's result that is no record lands under its label). Asked of the edits rather than listed here, so a kind they
 *  add is followed: renameKey on such a node renames its label, and given the label it has, changes nothing; on a node
 *  with no key of its own (a chain, parallel, loop, escalate, report, artifact, or a route with no `as`) it refuses with
 *  FIELD_INVALID. */
export function writesUnderLabel(doc: WorkflowDocument, path: string): boolean {
  const node = nodeAt(doc, path);
  if (!node || node.as !== undefined || typeof node.label !== "string") return false;
  try {
    renameKey(doc, path, node.label);
    return true;
  } catch (error) {
    return error instanceof EditError && error.code !== "FIELD_INVALID";
  }
}

/** Write `value` at the field of the node at `path` with the edit that field takes: `rename` for the label, `renameKey`
 *  for a new name of a key field the node writes (`as`, `failedAs`), `setField` for the rest (a key field added or
 *  removed among them; undefined removes the field). An `as` is never added to a node that writes under its label: it
 *  would move what the node writes (its label's key, and a code node's record keys) under the new name and leave their
 *  readers reading nothing, so the label is renamed instead. Throws the edit's EditError, and writes nothing, when the
 *  edit refuses. */
export function editField(doc: WorkflowDocument, path: string, field: string, value: unknown): EditResult | RenameResult {
  if (field === "label") return rename(doc, path, typeof value === "string" ? value : "");
  if (isKeyField(field) && typeof nodeAt(doc, path)?.[field] === "string" && typeof value === "string") return renameKey(doc, path, value, { field });
  if (field === "as" && writesUnderLabel(doc, path)) throw new EditError("FIELD_INVALID", path, LABEL_KEY_HINT);
  return setField(doc, path, field, value);
}


/** Where on the node's form an issue the server found belongs: the name of the field its path is in, "" for the node
 *  itself (its own path, or a key that is not one of its fields), or null for an issue that is not this node's: one
 *  outside it, or one at or below a child node, which that node's own form shows. */
export function issuePlace(doc: WorkflowDocument, nodePath: string, issuePath: string, fields: readonly string[]): string | null {
  if (issuePath === nodePath) return "";
  if (!issuePath.startsWith(`${nodePath}/`)) return null;
  const parts = issuePath.slice(nodePath.length + 1).split("/");
  for (let n = 1; n <= parts.length; n++) if (locate(doc, `${nodePath}/${parts.slice(0, n).join("/")}`)) return null;
  const head = unescape(parts[0]!);
  return fields.includes(head) ? head : "";
}
