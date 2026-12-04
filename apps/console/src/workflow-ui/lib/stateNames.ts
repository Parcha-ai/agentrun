// The state names a node's fields read, asked of the DSL's edits: which of them nothing before the node sets, which
// fields fill `{placeholders}` from the state, and the names an open placeholder can be completed with.

import { EditError, namesInScope, readsOf, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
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

/** The names `field` of the node at `path` may read that begin with `prefix`, once each, in the order the edits give
 *  them, with what sets each: the workflow's input, the engine (an item, or its place), or the node that writes it, by
 *  its label. */
export function completions(doc: WorkflowDocument, path: string, field: string, prefix: string): Completion[] {
  const out = new Map<string, Completion>();
  for (const { name, from } of namesInScope(doc, path, field)) {
    if (!name.startsWith(prefix) || out.has(name)) continue;
    const label = nodeAt(doc, from)?.label;
    const engine = name === "item_index" ? "The place of the item this node is on, from 0" : "The item this node is on";
    out.set(name, { name, from: from === "input" ? "The workflow's input" : from === "engine" ? engine : typeof label === "string" ? `${label} (${from})` : from });
  }
  return [...out.values()];
}
