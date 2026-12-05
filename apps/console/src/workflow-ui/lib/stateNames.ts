// The state names a node's fields read, asked of the DSL's edits: which of them nothing before the node sets, which
// fields fill `{placeholders}` from the state, and the names an open placeholder can be completed with.

import { EditError, namesInScope, readsOf, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
import { schemaScope, schemasOf } from "./nodeChoices";
import { nodeAt } from "./nodeFields";

/** Whether `pointer` is the field `field` of the node at `path`, or inside it. */
const inField = (path: string, field: string, pointer: string): boolean => pointer === `${path}/${field}` || pointer.startsWith(`${path}/${field}/`);

/** For each of `fields` of the node at `path` that reads a name nothing before the node is known to set, those names.
 *  Each field is read with what it sees (namesInScope with the field: a describe its own item, a map's resultPath its
 *  body's keys). An optional read (`"{plan?}"`) is left out: the run fills it with null while unset. A code node writes
 *  keys no check can see, so this warns and never refuses. */
export function unsetReads(doc: WorkflowDocument, path: string, fields: readonly string[]): Map<string, string[]> {
  const reads = readsOf(doc, path);
  const out = new Map<string, string[]>();
  for (const field of fields) {
    const names = reads.filter((read) => !read.optional && inField(path, field, read.pointer)).map((read) => read.name);
    if (!names.length) continue;
    const seen = new Set(namesInScope(doc, path, field).map((name) => name.name));
    const unset = [...new Set(names.filter((name) => !seen.has(name)))];
    if (unset.length) out.set(field, unset);
  }
  return out;
}

const PROBE = "probe";
/** Whether the run fills `{placeholders}` in `field` of `node` from the state. Asked of the edits' own walk of what a
 *  node reads, so a field they add is followed: a placeholder written there, as text or in an object, is read (a
 *  node's instructions, read by the model as they are, never are). What a node's own fields read is the node's alone,
 *  so the walk runs on a document of that node by itself. */
export function fillsPlaceholders(node: WorkflowNodeJson, field: string): boolean {
  return [`{${PROBE}}`, { [PROBE]: `{${PROBE}}` }].some((value) => {
    try {
      return readsOf({ v: 2, name: PROBE, schemas: {}, root: { ...node, [field]: value } }, "/root").some((read) => read.name === PROBE && inField("/root", field, read.pointer));
    } catch (error) {
      if (error instanceof EditError) return false;
      throw error;
    }
  });
}

/** A name to complete a placeholder with, and what sets it. */
export type Completion = { name: string; from: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The kinds whose key holds a value of their out schema: a model node's answer, a judge's, a call's result, a child
 *  workflow's output. A map's, a pick's or a sift's key holds items, and a route's its choice, which no out describes. */
const OUT_VALUE: ReadonlySet<string> = new Set(["agent", "decide", "extract", "judge", "call", "workflow", "code"]);
/** How deep a path into a name goes, and how many paths one name gives at most. */
const DEPTH = 4, PATHS = 60;

/** The schema of the value under `name`, which `from` sets (as namesInScope gives it), where the document has one: the
 *  out schema of the node that writes it under its key, or the input schema's property for an input key of the scope
 *  `scope`. Undefined for an engine's name and a node whose out is not in its workflow's schemas. */
function schemaOfName(doc: WorkflowDocument, scope: string, name: string, from: string): unknown {
  if (from === "engine") return undefined;
  if (from === "input") {
    const workflow = scope === "" ? doc : nodeAt(doc, scope)?.workflow;
    const id = isObject(workflow) && isObject(workflow.input) ? workflow.input.schemaId : undefined;
    const input = typeof id === "string" ? schemasOf(doc, scope)[id] : undefined;
    return isObject(input) && isObject(input.properties) ? input.properties[name] : undefined;
  }
  const writer = nodeAt(doc, from);
  if (!writer || !OUT_VALUE.has(String(writer.node)) || typeof writer.out !== "string") return undefined;
  if (writer.as !== name && !(writer.as === undefined && writer.label === name)) return undefined;
  return schemasOf(doc, schemaScope(doc, from))[writer.out];
}

const typeWords = (schema: Record<string, unknown>): string | undefined =>
  typeof schema.type === "string" ? schema.type : Array.isArray(schema.type) ? schema.type.join(" or ") : undefined;
/** The paths into a value of `schema` its schema lists, each with its type's words: an object's properties, and a list's
 *  first item (`.0`), then the paths into each, to DEPTH segments. */
function pathsInto(schema: unknown, depth = 0): { path: string; type?: string }[] {
  if (!isObject(schema) || depth >= DEPTH) return [];
  const out: { path: string; type?: string }[] = [];
  const parts: [string, unknown][] = isObject(schema.properties) ? Object.entries(schema.properties) : isObject(schema.items) ? [["0", schema.items]] : [];
  for (const [part, sub] of parts) {
    const type = isObject(sub) ? typeWords(sub) : undefined;
    out.push({ path: part, ...(type ? { type } : {}) });
    for (const inner of pathsInto(sub, depth + 1)) out.push({ ...inner, path: `${part}.${inner.path}` });
  }
  return out;
}

/** The names `field` of the node at `path` may read that begin with `prefix`, once each, in the order the edits give
 *  them, with what sets each: the workflow's input, the engine (an item), or the node that writes it, by its label.
 *  `deep` (by default, once a `.` is typed): each name followed by the paths into it that its schema lists (`call.text`,
 *  `call.pages.0.image`, from the out schema of the node that writes it, or the input schema), each saying its type. */
export function completions(doc: WorkflowDocument, path: string, field: string, prefix: string, deep = prefix.includes(".")): Completion[] {
  const out = new Map<string, Completion>();
  const scope = deep ? schemaScope(doc, path) : "";
  for (const { name, from } of namesInScope(doc, path, field)) {
    if (out.has(name) || !(name.startsWith(prefix) || (deep && prefix.startsWith(`${name}.`)))) continue;
    const label = nodeAt(doc, from)?.label;
    const said = from === "input" ? "The workflow's input" : from === "engine" ? (name === "item_index" ? "The place of the item this node is on, from 0" : "The item this node is on") : typeof label === "string" ? `${label} (${from})` : from;
    if (name.startsWith(prefix)) out.set(name, { name, from: said });
    if (!deep) continue;
    for (const { path: into, type } of pathsInto(schemaOfName(doc, scope, name, from)).slice(0, PATHS)) {
      const full = `${name}.${into}`;
      if (full.startsWith(prefix) && !out.has(full)) out.set(full, { name: full, from: type ? `${type}, in ${said}` : `In ${said}` });
    }
  }
  return [...out.values()];
}
