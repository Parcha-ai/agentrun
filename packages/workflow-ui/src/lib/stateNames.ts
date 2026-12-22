import { format, workflowLabels } from "../labels";
// The state names a node's fields read, asked of the DSL's edits: which of them nothing before the node sets, which
// fields fill `{placeholders}` from the state, and the names an open placeholder can be completed with.

import { EditError, namesInScope, readsOf, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
import { workflowGraph } from "@dsl/graph";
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

/** The schema of the value under `name`, which `from` sets (as namesInScope gives it), where the document has one, and
 *  the schemas of its workflow, which a `$ref` names: the out schema of the node that writes it under its key, or the
 *  input schema's property for an input key of the scope `scope`. Undefined for an engine's name and a node whose out
 *  is not in its workflow's schemas. */
function schemaOfName(doc: WorkflowDocument, scope: string, name: string, from: string): { schema: unknown; catalog: Record<string, unknown> } | undefined {
  if (from === "engine") return undefined;
  if (from === "input") {
    const workflow = scope === "" ? doc : nodeAt(doc, scope)?.workflow;
    const catalog = schemasOf(doc, scope);
    const id = isObject(workflow) && isObject(workflow.input) ? workflow.input.schemaId : undefined;
    const input = typeof id === "string" ? catalog[id] : undefined;
    return isObject(input) && isObject(input.properties) ? { schema: input.properties[name], catalog } : undefined;
  }
  const writer = nodeAt(doc, from);
  if (!writer || !OUT_VALUE.has(String(writer.node)) || typeof writer.out !== "string") return undefined;
  if (writer.as !== name && !(writer.as === undefined && writer.label === name)) return undefined;
  const catalog = schemasOf(doc, schemaScope(doc, from));
  return { schema: catalog[writer.out], catalog };
}

/** A property name a path can hold: the placeholder grammar's characters, no `.`, which would read two keys. */
const PART = /^[A-Za-z0-9_$]+$/;
const typeWords = (schema: Record<string, unknown>, or: string): string | undefined =>
  typeof schema.type === "string" ? schema.type : Array.isArray(schema.type) ? schema.type.join(` ${or} `) : undefined;
/** `schema` with its `$ref`s followed, as a workflow's schema writes one (`#/definitions/<id>`): an inline definition of
 *  the schema it is in (`root`), else a schema of its workflow (`catalog`). */
function followed(schema: unknown, root: unknown, catalog: Record<string, unknown>): unknown {
  let out = schema;
  for (let hops = 0; isObject(out) && typeof out.$ref === "string" && hops < 8; hops++) {
    const id = /^#\/definitions\/(.+)$/.exec(out.$ref)?.[1];
    const inline = isObject(root) && isObject(root.definitions) ? root.definitions : {};
    out = id === undefined ? undefined : Object.hasOwn(inline, id) ? inline[id] : catalog[id];
  }
  return out;
}
/** The paths into a value of `schema` its schema lists, each with its type's words: an object's properties, and a list's
 *  first item (`.0`), then the paths into each, to DEPTH segments and at most `budget.left` paths. */
export function pathsInto(schema: unknown, root: unknown, catalog: Record<string, unknown>, budget: { left: number }, or: string, depth = 0): { path: string; type?: string }[] {
  const here = followed(schema, root, catalog);
  if (!isObject(here) || depth >= DEPTH) return [];
  const out: { path: string; type?: string }[] = [];
  const parts: [string, unknown][] = isObject(here.properties) ? Object.entries(here.properties).filter(([part]) => PART.test(part)) : isObject(here.items) ? [["0", here.items]] : [];
  for (const [part, sub] of parts) {
    if (budget.left <= 0) break;
    budget.left -= 1;
    const resolved = followed(sub, root, catalog);
    const type = isObject(resolved) ? typeWords(resolved, or) : undefined;
    out.push({ path: part, ...(type ? { type } : {}) });
    for (const inner of pathsInto(resolved, root, catalog, budget, or, depth + 1)) out.push({ ...inner, path: `${part}.${inner.path}` });
  }
  return out;
}

/** What a reader calls the node at `path`: its label, with the path only where another node has the same label. */
export function stepName(doc: WorkflowDocument, path: string): string {
  const label = nodeAt(doc, path)?.label;
  if (typeof label !== "string") return path;
  return workflowGraph(doc).nodes.some((node) => node.label === label && node.path !== path) ? `${label} (${path})` : label;
}

const saidOf = (doc: WorkflowDocument, name: string, from: string, words: typeof workflowLabels): string =>
  from === "input" ? words.workflowInput : from === "engine" ? (name === "item_index" ? words.itemIndex : words.currentItem) : stepName(doc, from);

/** The completions a `{placeholder}` can hold: the run leaves `{Add up lines}`, a name outside the grammar, as text. */
export const placeholderCompletions = (...args: Parameters<typeof completions>): Completion[] =>
  completions(...args).filter(({ name }) => /^[A-Za-z0-9_.$]+$/.test(name));

/** The names `field` of the node at `path` may read that begin with `prefix`, once each, in the order the edits give
 *  them, with what sets each: the workflow's input, the engine (an item), or the node that writes it, by its label.
 *  `deep` (by default, once a `.` is typed): each name followed by the paths into it that its schema lists (`call.text`,
 *  `call.pages.0.image`), each saying its type. A name written more than once is read as its last write leaves it, as
 *  the server's check reads it: the paths come from the out schema of the last node that writes it, or else the input
 *  schema. */
export function completions(doc: WorkflowDocument, path: string, field: string, prefix: string, deep = prefix.includes("."), words = workflowLabels): Completion[] {
  const out = new Map<string, Completion>();
  const scope = deep ? schemaScope(doc, path) : "";
  const names = namesInScope(doc, path, field);
  const last = new Map(names.map(({ name, from }) => [name, from]));
  for (const { name, from } of names) {
    if (out.has(name) || !(name.startsWith(prefix) || (deep && prefix.startsWith(`${name}.`)))) continue;
    if (name.startsWith(prefix)) out.set(name, { name, from: saidOf(doc, name, from, words) });
    if (!deep) continue;
    const writer = last.get(name)!;
    const typed = schemaOfName(doc, scope, name, writer);
    if (!typed) continue;
    const said = saidOf(doc, name, writer, words);
    for (const { path: into, type } of pathsInto(typed.schema, typed.schema, typed.catalog, { left: PATHS }, words.or)) {
      const full = `${name}.${into}`;
      if (full.startsWith(prefix) && !out.has(full)) out.set(full, { name: full, from: type ? format(words.typeInSource, { type, source: said }) : format(words.inSource, { source: said }) });
    }
  }
  return [...out.values()];
}
