// Edits to a workflow document, each a pure function from one document to the next, so a visual editor, a CLI and a
// server can share them and the JSON stays the source of truth. A node is named by its JSON Pointer, the path
// `workflowGraph` gives it. This module imports only the graph and the vocabulary, which import nothing, and the code
// step reader, which imports a parser with no dependencies, so a browser bundles it.
//
// Every operation takes the document and returns `{ doc, moved, added, removed, changed }`. It never mutates its input,
// and a subtree it did not touch is shared with the input, so it keeps its bytes. `moved` maps each node whose path
// changed, in the input's document order; `added` and `removed` list the nodes that exist only after or only before;
// `changed` lists the nodes whose own fields changed (their `changeCheck` in `workflowGraph`).
//
// An operation that would break the document's structure throws one `EditError` and writes nothing. That covers a
// placement the schema forbids, a node of no known kind, a missing required field, and a container left without its
// children. Each error carries a code from `EDIT_ERROR_CODES` and the path it is about, in the input's coordinates
// where the node existed there. An edit to a document that is already broken is allowed, as long as it adds no new
// break.
//
// The checks here are structural. Whether a reference is produced upstream, a field is well typed or a placeholder
// is filled in is the validator's call: it draws its issues on nodes at these same paths.
//
// Choices made where the semantics are the product's to decide; each takes the conservative option:
// - insert into a slot that holds one node (a map's or a loop's body, a route branch, a child workflow's root, the
//   document's root) makes a chain of the two: index 0 puts the new node first, 1 puts it last. An empty slot takes the
//   node itself.
// - remove never collapses a chain of one step into that step, and never removes the last step, a parallel's
//   second-to-last branch, a route's second-to-last branch or a body.
// - move counts `index` in the document as given: the drop point a canvas shows between two steps.
// - duplicate puts the copy right after the node, in a chain if the node sits alone in its slot. Every node of the
//   copy gets a fresh label. Every key the copy writes (`as`, `failedAs`, or the label of an agent, decide, extract or
//   code node with no `as`) gets a fresh name, off every name its scope uses (a copied child workflow's own input keys
//   included), and the copy's own references to those keys follow them, a copied route's branches and a copied
//   verifier's state included (both read the node's own `as`). Code is copied as it is, so a copied code node writes
//   the same record keys as its source: duplicating a code branch of a parallel gives two branches that write one key,
//   which the run refuses. A copied code node with no `as` writes a result other than a record under its fresh label,
//   and the copy's reads of the old label follow that label; when its code returns a record that names the old label,
//   those reads find nothing. So duplicate returns `mentions` as rename does: the code and shell sources of the copy
//   that mention a key the copy was given a fresh name for (or one of its `<key>$...` keys) by its old name.
// - wrap takes one node, or consecutive steps or branches of one container, and fills the new container's fields
//   with placeholders the validator flags:
//   - map: `itemsPath: ""` and a fresh `as`;
//   - loop: `until: { predicate: "" }` and `maxIters: 1`;
//   - route: by value, with `valuePath: ""`, the wrapped nodes in branch `match`, and a no-op branch `skip` that
//     `otherwise` names.
//   A parallel takes at least two nodes, one per branch.
// - unwrap puts a container's children where it was: a chain's steps or a parallel's branches spliced into the
//   enclosing chain, or the body of a map or a loop. A route needs the name of the branch to keep, and its other
//   branches go. A child workflow is never unwrapped, since it runs on its own state, and neither is a map whose body
//   reads `item` or `item_index`, nor a route whose kept branch reads the route's `as`. A nested map's body (the body
//   itself a map included) and a pick's or sift's `describe` read their own `item`, not the outer map's; the rest of
//   `describe` reads the state like any field.
// - removeBranch keeps a branch that `otherwise` or `unsure` names. renameBranch carries `otherwise` and `unsure`, but
//   not a value elsewhere that compares against the old name.
// - setField writes exactly the field it names, as given. It refuses the kind, a child slot (use the tree
//   operations), a field the node's kind or route form does not have, and the removal of a required field. Setting a
//   label this way carries nothing; rename does.
// - rename changes a node's label. When that label is the key the node writes (an agent, decide, extract or code node
//   with no `as`; a code node writes there when its code returns something other than a record), every reference in
//   scope follows it: the `{placeholders}` in state maps, call args, input, env and
//   produces, a child workflow's input, `escalate.summary`, a judge's `choicesFrom`, and pick and sift `describe` (all but its own `item`),
//   plus the state paths in itemsPath, valuePath, resultPath, requires and predicates (`path`, `key`, quote_missing's
//   `pages`, under `not` too), and the workflow's `output.path`.
//   - In scope means the nodes that run after the write and see it: later steps of the enclosing chains, and the
//     whole body of an enclosing loop (a later pass reads what an earlier one wrote) with its `until`. Scope ends at
//     the nearest enclosing map (whose `resultPath` reads the item's state) or child workflow (whose `output.path`
//     reads it). A sibling branch of a parallel or a route does not see the write.
//   - Instructions are literal and never rewritten. Code is never rewritten either: the code and shell sources in
//     scope that mention the old key (or one of its `<key>$...` keys) are listed in `mentions`, for the caller to
//     show. So is a renamed code node's own code when it names the old key: a record it returns with that key still
//     writes the old name. The validator does not see a read inside code, so that list is the only warning.
//   - rename refuses a name another node's label or key holds in its workflow, or that a reference (as `<name>$...`
//     too), an input or a code source in scope already uses. A label in another workflow (a sibling child's) is free. No label holds "/" (a run names a child's steps `<child>/<step>`). It also refuses to rename a key another node in scope or the input also writes, since it
//     can't tell whose readers are whose.
// - renameKey renames the key a node writes: its `as` when it has one (any kind, a map's and a decision node's
//   included), else its label when that is the key, where it gives the document rename gives; with
//   `{ field: "failedAs" }`, a map's `failedAs`. The references in scope follow it as they follow rename,
//   `<key>$answers` and `<key>$verify` included, and so do the reads a node makes of its own `as`: a route's branches
//   (the route writes its choice before they run) and a verifier's state. It takes a name of letters, digits and "_",
//   refuses names and keys as rename does (all but the node's own label, which its key may take), and refuses a node
//   that writes no such key: a chain, parallel, loop, escalate, report or artifact, or a node with no `failedAs` when
//   that is the field.
// - No edit gives a label, an `as`, a `failedAs` or a route branch a name `Object.prototype` has (`constructor`,
//   `toString`, `__proto__` and the rest) or `prototype`: rename, renameKey, renameBranch and setField refuse one, and
//   insert and addBranch refuse a node with one anywhere inside it. A read of such a key that nothing wrote would find
//   the prototype's value. An edit to a field's current value stays no change.
// - setBranchCriteria writes a judged route branch's criteria; a route by value matches its branches by name and takes
//   none.
// - setSchema writes or removes a schema of the document, or of a child workflow (named by its workflow node's path).
//   It refuses to remove a schema something names (schemaUsers lists them: the workflow's `input.schemaId` and
//   `output.schemaId`, a node's `out` and `verify.out`, and a `$ref` to `#/definitions/<id>` in another schema), and it
//   never renames one.
// - setWorkflowField writes the document's own `input` or `output` as given, and removes the input but never the
//   output. outputNames lists what the output's `path` may read: the input keys and the keys written outside any map
//   body or child workflow.
// - namesInScope runs rename's scope rules backwards: a node may read its workflow's input keys, a map body's `item`
//   and `item_index`, and every key whose readers include it, with that key's `<key>$answers` and `<key>$verify`. A
//   map's `resultPath`, a loop's `until`, a `verify` (the node's own `as` and `submission`), a pick's or sift's
//   `describe` (its own `item`) and a child's `output.path` see more than the node's other fields, so namesInScope
//   takes the field. A code node's record keys are the ones its source names (code-output.ts). It cannot list a key the
//   source does not name, nor the keys of an input whose schema lists no properties; the validator does not flag a read
//   of either.
// - placeholderNode makes the smallest node of a kind that holds no nodes: wrap makes containers of nodes that exist.

import { codeOutput } from "./code-output.js";
import { workflowGraph } from "./graph.js";
import { DECISION_NODE_FIELDS, HOST_NODE_FIELDS, IGNORED_NODE_FIELDS, isPrototypeName, NODE_FIELDS, PROSE_ARTIFACT_TYPES, WORKFLOW_NODE_KINDS } from "./vocabulary.js";

type Json = Record<string, unknown>;
/** A workflow document as JSON: an object whose `root` is a node. */
export type WorkflowDocument = Record<string, unknown>;
/** A node as JSON: an object whose `node` is its kind. */
export type WorkflowNodeJson = Record<string, unknown>;

/** Where a child sits under its parent node: the pointer segments from the parent to it. A chain's `steps` and a
 *  parallel's `branches` hold many, by index; a map's or a loop's `body`, a route branch's `branches/<name>/body` (the
 *  name pointer-escaped, as in a graph path) and a child workflow's `workflow/root` hold one. The document holds its
 *  root at `root`, under the parent path `""`. */
export type Slot = "root" | "steps" | "branches" | "body" | "workflow/root" | `branches/${string}/body`;

/** What an operation returns: the next document and what happened to the nodes of the one it was given. */
export type EditResult = {
  doc: WorkflowDocument;
  /** Each node whose path changed, from its path before to its path after, in the input's document order. */
  moved: Map<string, string>;
  /** The paths, in the result, of the nodes the input did not have. */
  added: string[];
  /** The paths, in the input, of the nodes the result does not have. */
  removed: string[];
  /** The paths, in the result, of the nodes that were kept with their own fields changed. */
  changed: string[];
};
/** What rename returns: an EditResult, and the code and shell sources in scope that mention the old key. */
export type RenameResult = EditResult & { mentions: string[] };
/** What duplicate returns: an EditResult, and the paths, in the result, of the copy's code and shell sources that
 *  mention a key the copy writes under a fresh name, by its old name. */
export type DuplicateResult = EditResult & { mentions: string[] };

/** Every code an EditError carries. */
export const EDIT_ERROR_CODES = [
  /** The document is not an object. */
  "DOCUMENT_INVALID",
  /** No node sits at the path. */
  "PATH_NOT_FOUND",
  /** The parent has no such slot, or the node is not a container the operation works on. */
  "SLOT_INVALID",
  /** The index is not a whole number within the slot. */
  "INDEX_OUT_OF_RANGE",
  /** The node is not a node of a known kind with its required fields and only its own fields. */
  "NODE_INVALID",
  /** setField, rename or renameKey named a field the node may not have written that way, or that it lacks. */
  "FIELD_INVALID",
  /** The name is empty, holds a "$", is no state key where the name is one, or is a name an object's prototype has. */
  "NAME_INVALID",
  /** Another node's label or key already holds the name, or a reference, input or code source uses it. */
  "NAME_TAKEN",
  /** Another node or the input writes the key being renamed. */
  "NAME_SHARED",
  /** No branch has that name or index. */
  "BRANCH_NOT_FOUND",
  /** A branch already has that name. */
  "BRANCH_TAKEN",
  /** `otherwise` or `unsure` names the branch. */
  "BRANCH_IN_USE",
  /** The move puts a node inside itself. */
  "MOVE_INTO_SELF",
  /** The nodes to wrap are none, repeated, not consecutive siblings, too few for the container, or the kind is no container. */
  "WRAP_INVALID",
  /** The node is not a container that can be unwrapped there. */
  "UNWRAP_INVALID",
  /** The result would break a rule of the document's structure. */
  "STRUCTURE_INVALID",
  /** The workflow has no schema with that id. */
  "SCHEMA_NOT_FOUND",
  /** A field or another schema still names the schema being removed. */
  "SCHEMA_IN_USE",
  /** The schema is not a JSON object. */
  "SCHEMA_INVALID",
] as const;
export type EditErrorCode = typeof EDIT_ERROR_CODES[number];

/** The one error the operations throw. `path` is the node it is about, in the input document where that node existed
 *  there; `related` names other nodes the error is about: the one holding a taken name, the other writers of a key. */
export class EditError extends Error {
  readonly code: EditErrorCode;
  readonly path: string;
  readonly related: readonly string[];
  constructor(code: EditErrorCode, path: string, message: string, related: readonly string[] = []) {
    super(message);
    this.name = "EditError";
    this.code = code;
    this.path = path;
    this.related = related;
  }
}

// ---- the vocabulary, as the edits read it ---------------------------------------------------------------------------

const KINDS: ReadonlySet<string> = new Set(WORKFLOW_NODE_KINDS);
/** The fields of each kind that hold its children, which only the tree operations write. */
const SLOT_FIELDS: Readonly<Record<string, readonly string[]>> = { chain: ["steps"], parallel: ["branches"], map: ["body"], loop: ["body"], route: ["branches"], workflow: ["workflow"] };
/** Fields only one form of route has: a route Jev chooses, or a route by value. */
const JUDGED_ROUTE_ONLY: readonly string[] = ["state", "instructions", "unsure", ...DECISION_NODE_FIELDS];
const BY_VALUE_ROUTE_ONLY: readonly string[] = ["valuePath", "otherwise"];
/** The schema's required fields of each kind, and of each form of route. */
const REQUIRED: Readonly<Record<string, readonly string[]>> = {
  chain: ["node", "steps"],
  code: ["node", "label", "code"],
  agent: ["node", "label", "instructions", "out"],
  decide: ["node", "label", "instructions", "out"],
  extract: ["node", "label", "instructions", "out"],
  report: ["node", "label", "instructions"],
  artifact: ["node", "label", "type"],
  map: ["node", "label", "itemsPath", "body", "as"],
  parallel: ["node", "label", "branches"],
  loop: ["node", "label", "body", "until", "maxIters"],
  escalate: ["node", "label", "when", "kind", "stage", "summary"],
  call: ["node", "label", "via", "as", "deadline_s"],
  workflow: ["node", "label", "workflow", "input", "out", "as"],
  judge: ["node", "label", "state", "out", "as"],
  pick: ["node", "label", "itemsPath", "describe", "instructions", "as"],
  sift: ["node", "label", "itemsPath", "out", "as"],
  route: ["node", "label", "state", "instructions", "branches"],
  "route by value": ["node", "label", "valuePath", "branches"],
};
/** A judged route takes at most this many branches (System One's choice limit). */
const MAX_ROUTE_BRANCHES = 240;
/** The nesting depth `workflowGraph` walks. */
const MAX_DEPTH = 128;
/** State keys the engine gives a node, which no rename or fresh name may take. */
const RESERVED_KEYS: ReadonlySet<string> = new Set(["item", "item_index", "report_markdown", "artifact", "state", "submission", "$host"]);

/** The placeholder a required field takes in a new node: a value insert accepts and the validator flags until someone
 *  fills it in (an empty text, an empty state map, a predicate with no name, a deadline of 0 seconds), or, for a loop's
 *  `maxIters`, the smallest bound. placeholderNode and wrap fill fields from it. */
export const FIELD_PLACEHOLDERS: Readonly<Record<string, unknown>> = Object.freeze({
  instructions: "", code: "", out: "", type: "", itemsPath: "", describe: "", kind: "", stage: "", summary: "", via: "",
  valuePath: "", state: Object.freeze({}), when: Object.freeze({ predicate: "" }), until: Object.freeze({ predicate: "" }),
  deadline_s: 0, maxIters: 1,
});
/** A copy of a field's placeholder, to write into a document. */
const placeholder = (field: string): unknown => structuredClone(FIELD_PLACEHOLDERS[field]);

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const isNode = (value: unknown): value is Json => isObject(value) && typeof value.node === "string";
const isByValue = (node: Json): boolean => node.node === "route" && node.valuePath !== undefined;
/** The fields the node's kind (and its route form) accepts, `node` and the child slots included. */
const fieldsOf = (node: Json): string[] => {
  const kind = String(node.node);
  if (!KINDS.has(kind)) return [];
  const own = [...NODE_FIELDS[kind as keyof typeof NODE_FIELDS], ...HOST_NODE_FIELDS];
  if (kind !== "route") return own;
  const other = isByValue(node) ? JUDGED_ROUTE_ONLY : BY_VALUE_ROUTE_ONLY;
  return own.filter((field) => !other.includes(field));
};

/** The fields setField writes on this node: its kind's (and its route form's) own fields, without `node` and the child
 *  slots. A property panel lists these. */
export function editableFields(node: WorkflowNodeJson): string[] {
  if (!isObject(node)) return [];
  const slots = SLOT_FIELDS[String(node.node)] ?? [];
  return fieldsOf(node).filter((field) => field !== "node" && !slots.includes(field));
}
/** The fields the schema requires of this node's kind (and its route form), `node` included. */
export function requiredFields(node: WorkflowNodeJson): string[] {
  if (!isObject(node) || !KINDS.has(String(node.node))) return [];
  return [...REQUIRED[isByValue(node) ? "route by value" : String(node.node)]];
}

// ---- pointers and the walk ------------------------------------------------------------------------------------------

const escape = (part: string): string => part.replace(/~/g, "~0").replace(/\//g, "~1");
const unescape = (part: string): string => part.replace(/~1/g, "/").replace(/~0/g, "~");

/** One node of the document as the walk meets it: where it is, what holds it, and the workflow whose state it reads. */
type Entry = {
  path: string;
  node: Json;
  parentPath: string;
  slot: Slot;
  /** The node's index in a chain's steps or a parallel's branches; 0 in a slot that holds one node. */
  index: number;
  /** Whether the slot holds many (steps, branches) or one. */
  many: boolean;
  /** The object keys from the document to the node. */
  keys: string[];
  /** The path of the workflow node whose child holds this node, or "" for the document's own nodes. */
  scope: string;
};

/** Every node of the document, in the order and at the paths `workflowGraph` gives them. */
function entriesOf(doc: Json): Entry[] {
  const out: Entry[] = [];
  const visit = (node: unknown, at: Omit<Entry, "node">, depth: number): void => {
    if (!isNode(node) || depth > MAX_DEPTH) return;
    out.push({ ...at, node });
    if (depth + 1 > MAX_DEPTH) return;
    const { path, keys, scope } = at;
    const child = (value: unknown, slot: Slot, index: number, many: boolean, tail: string[], inner = scope): void =>
      visit(value, { path: `${path}/${many ? `${slot}/${index}` : slot}`, parentPath: path, slot, index, many, keys: [...keys, ...tail], scope: inner }, depth + 1);
    switch (node.node) {
      case "chain": if (Array.isArray(node.steps)) node.steps.forEach((step, index) => child(step, "steps", index, true, ["steps", String(index)])); break;
      case "parallel": if (Array.isArray(node.branches)) node.branches.forEach((branch, index) => child(branch, "branches", index, true, ["branches", String(index)])); break;
      case "map": case "loop": child(node.body, "body", 0, false, ["body"]); break;
      case "route":
        if (isObject(node.branches)) for (const [name, branch] of Object.entries(node.branches)) {
          if (isObject(branch)) child(branch.body, `branches/${escape(name)}/body`, 0, false, ["branches", name, "body"]);
        }
        break;
      case "workflow": if (isObject(node.workflow)) child(node.workflow.root, "workflow/root", 0, false, ["workflow", "root"], path); break;
    }
  };
  visit(doc.root, { path: "/root", parentPath: "", slot: "root", index: 0, many: false, keys: ["root"], scope: "" }, 0);
  return out;
}

/** Where the node at `path` sits: its parent's path, the slot it is in, and its index there (0 in a slot that holds one
 *  node). Undefined when no node sits there. */
export function locate(doc: WorkflowDocument, path: string): { parentPath: string; slot: Slot; index: number } | undefined {
  if (!isObject(doc)) return undefined;
  const entry = entriesOf(doc).find((candidate) => candidate.path === path);
  return entry && { parentPath: entry.parentPath, slot: entry.slot, index: entry.index };
}

// ---- copy on write ----------------------------------------------------------------------------------------------------

const DELETE = Symbol("delete");
/** One operation's copies: each copied object remembers the object it was copied from, so the result can say which
 *  node of the input each node of the output is. */
class Draft {
  private readonly from = new WeakMap<object, object>();
  copy<T extends object>(value: T): T {
    const copied = (Array.isArray(value) ? value.slice() : { ...value }) as T;
    this.from.set(copied, this.source(value));
    return copied;
  }
  source(value: object): object {
    let at = value;
    for (let next = this.from.get(at); next !== undefined; next = this.from.get(at)) at = next;
    return at;
  }
  /** `doc` with the value at `keys` replaced by `fn` of it (a key deleted when `fn` returns DELETE), each object on the
   *  way copied and every other value shared. */
  update(doc: Json, keys: readonly string[], fn: (value: unknown) => unknown): Json {
    const go = (value: unknown, i: number): unknown => {
      if (i === keys.length) return fn(value);
      if (!isObject(value) && !Array.isArray(value)) throw new Error(`edit: no container at ${keys.slice(0, i).join("/")}`);
      const copied = this.copy(value) as Record<string, unknown>;
      const inner = go((value as Record<string, unknown>)[keys[i]], i + 1);
      if (inner === DELETE) delete copied[keys[i]];
      else copied[keys[i]] = inner;
      return copied;
    };
    return go(doc, 0) as Json;
  }
  /** `update`, where `fn` revises the node at `keys`: what it returns is that node, edited, not a new one. */
  revise(doc: Json, keys: readonly string[], fn: (node: Json) => Json): Json {
    return this.update(doc, keys, (value) => {
      const next = fn(value as Json);
      if (next !== value && isObject(value)) this.from.set(next, this.source(value));
      return next;
    });
  }
}

/** A JSON value copied, so the document never shares an object with its caller. */
const clone = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map(clone) as T;
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, clone(inner)])) as T;
  return value;
};

// ---- the structure guard ----------------------------------------------------------------------------------------------

/** One break of the document's structure, at the node it is about ("" for the document as a whole). */
type Problem = { at: string; rule: string; code: "STRUCTURE_INVALID" | "NODE_INVALID"; message: string };

/** How many reports and artifacts sit in the node, as the validator counts them: never inside a child workflow. */
const terminals = (node: unknown): number => {
  if (!isNode(node)) return 0;
  switch (node.node) {
    case "report": case "artifact": return 1;
    case "chain": return Array.isArray(node.steps) ? node.steps.reduce((n: number, step) => n + terminals(step), 0) : 0;
    case "parallel": return Array.isArray(node.branches) ? node.branches.reduce((n: number, branch) => n + terminals(branch), 0) : 0;
    case "map": case "loop": return terminals(node.body);
    case "route": return isObject(node.branches) ? Object.values(node.branches).reduce((n: number, branch) => n + (isObject(branch) ? terminals(branch.body) : 0), 0) : 0;
    default: return 0;
  }
};

/** The document's structural breaks, in document order and then the document's own. They mirror the validator's rules
 *  on where a node may sit and what it must hold: a known kind, only its kind's fields, the schema's required fields,
 *  steps, branches and bodies present and enough of them, a report or artifact only as the root chain's last step.
 *  The validator's other structural rules (a model node's `out` naming `report_markdown`, the depth bound) and every
 *  value's type are its own to check. */
function problemsOf(doc: Json): Problem[] {
  const out: Problem[] = [];
  const add = (at: string, rule: string, code: Problem["code"], message: string): void => { out.push({ at, rule, code, message }); };
  const visit = (value: unknown, path: string, holder: string, slot: string, depth: number): void => {
    if (!isNode(value)) { add(holder, `slot:${slot}`, "STRUCTURE_INVALID", `${path}: no node here; the ${slot === "root" ? "document" : "slot"} needs one`); return; }
    if (depth > MAX_DEPTH) return;
    const kind = String(value.node);
    if (!KINDS.has(kind)) { add(path, "kind", "NODE_INVALID", `${path}: unknown node kind "${kind}"`); return; }
    const allowed = new Set([...fieldsOf(value), ...(IGNORED_NODE_FIELDS[kind as keyof typeof IGNORED_NODE_FIELDS] ?? [])]);
    for (const key of Object.keys(value)) if (!allowed.has(key)) add(path, `key:${key}`, "NODE_INVALID", `${path}: a ${isByValue(value) ? "route by value" : kind} node has no field "${key}"`);
    const slots = SLOT_FIELDS[kind] ?? [];
    for (const field of requiredFields(value)) if (!slots.includes(field) && value[field] === undefined) add(path, `required:${field}`, "NODE_INVALID", `${path}: a ${kind} node needs "${field}"`);
    const inside = (rule: string, where: string): void => add(path, rule, "STRUCTURE_INVALID", `${path}: a report or artifact cannot sit inside ${where}; the workflow renders its terminal once, as the root chain's last step`);
    switch (kind) {
      case "chain":
        if (!Array.isArray(value.steps)) { add(path, "slot:steps", "STRUCTURE_INVALID", `${path}: a chain needs steps`); break; }
        if (!value.steps.length) add(path, "chain-empty", "STRUCTURE_INVALID", `${path}: a chain needs at least one step`);
        value.steps.forEach((step, index) => visit(step, `${path}/steps/${index}`, path, "steps", depth + 1));
        break;
      case "parallel":
        if (!Array.isArray(value.branches)) { add(path, "slot:branches", "STRUCTURE_INVALID", `${path}: a parallel needs branches`); break; }
        if (value.branches.length < 2) add(path, "parallel-few", "STRUCTURE_INVALID", `${path}: a parallel needs at least two branches`);
        value.branches.forEach((branch, index) => visit(branch, `${path}/branches/${index}`, path, "branches", depth + 1));
        if (terminals(value)) inside("terminal-inside", "a parallel branch");
        break;
      case "map": case "loop":
        visit(value.body, `${path}/body`, path, "body", depth + 1);
        if (terminals(value.body)) inside("terminal-inside", `a ${kind} body`);
        break;
      case "route": {
        if (!isObject(value.branches)) { add(path, "slot:branches", "STRUCTURE_INVALID", `${path}: a route needs branches`); break; }
        const names = Object.keys(value.branches);
        if (names.length < 2) add(path, "route-few", "STRUCTURE_INVALID", `${path}: a route needs at least two branches`);
        if (!isByValue(value) && names.length > MAX_ROUTE_BRANCHES) add(path, "route-many", "STRUCTURE_INVALID", `${path}: a route Jev chooses takes at most ${MAX_ROUTE_BRANCHES} branches`);
        for (const name of names) {
          const branch = value.branches[name];
          if (!isObject(branch)) add(path, "slot:branch", "STRUCTURE_INVALID", `${path}: branch "${name}" needs a body`);
          else visit(branch.body, `${path}/branches/${escape(name)}/body`, path, "branch", depth + 1);
        }
        if (terminals(value)) inside("terminal-inside", "a route branch");
        break;
      }
      case "workflow": {
        const child = value.workflow;
        const root = isObject(child) ? child.root : undefined;
        if (!isNode(root) || (root.node === "chain" && (!Array.isArray(root.steps) || !root.steps.length))) add(path, "child-root", "STRUCTURE_INVALID", `${path}: the child workflow needs a root node`);
        if (isNode(root)) {
          visit(root, `${path}/workflow/root`, path, "workflow/root", depth + 1);
          if (terminals(root)) inside("terminal-inside", "a child workflow; the parent owns the terminal");
        }
        break;
      }
    }
  };
  visit(doc.root, "/root", "", "root", 0);
  const total = terminals(doc.root);
  if (total > 1) add("", "terminals", "STRUCTURE_INVALID", "/root: a workflow has at most one terminal node (report or artifact)");
  else if (total === 1) {
    const root = doc.root as Json;
    const last = root.node === "chain" && Array.isArray(root.steps) ? root.steps[root.steps.length - 1] : root;
    if (!isNode(last) || (last.node !== "report" && last.node !== "artifact")) add("", "terminal-last", "STRUCTURE_INVALID", "/root: the terminal node (report or artifact) must be the last step of the root chain");
  }
  return out;
}

/** The result of an operation from `before` to `after`: which node of the input each node of the output is (by the
 *  object it was copied from), and the structure checked. A break `after` has that `before` did not throws. */
function finish(draft: Draft, before: Json, after: Json): EditResult {
  const old = entriesOf(before), now = entriesOf(after);
  const placements = new Map<object, string[]>();
  for (const entry of old) placements.set(entry.node, [...(placements.get(entry.node) ?? []), entry.path]);
  const prevOf = new Map<string, string>(), nextOf = new Map<string, string>();
  for (const entry of now) {
    const candidates = (placements.get(draft.source(entry.node)) ?? []).filter((path) => !nextOf.has(path));
    const from = candidates.includes(entry.path) ? entry.path : candidates[0];
    if (from !== undefined) { prevOf.set(entry.path, from); nextOf.set(from, entry.path); }
  }
  const moved = new Map<string, string>();
  for (const entry of old) {
    const to = nextOf.get(entry.path);
    if (to !== undefined && to !== entry.path) moved.set(entry.path, to);
  }
  const checks = new Map(workflowGraph(before).nodes.map((node) => [node.path, node.changeCheck]));
  const result: EditResult = {
    doc: after,
    moved,
    added: now.filter((entry) => !prevOf.has(entry.path)).map((entry) => entry.path),
    removed: old.filter((entry) => !nextOf.has(entry.path)).map((entry) => entry.path),
    changed: workflowGraph(after).nodes.filter((node) => prevOf.has(node.path) && checks.get(prevOf.get(node.path)!) !== node.changeCheck).map((node) => node.path),
  };
  // The breaks the input had, at the paths their nodes now have; a break with more instances after is new.
  const had = new Map<string, number>();
  for (const problem of problemsOf(before)) {
    if (problem.at !== "" && !nextOf.has(problem.at)) continue;
    const key = `${problem.at === "" ? "" : nextOf.get(problem.at)}|${problem.rule}`;
    had.set(key, (had.get(key) ?? 0) + 1);
  }
  for (const problem of problemsOf(after)) {
    const key = `${problem.at}|${problem.rule}`;
    const left = had.get(key) ?? 0;
    if (left > 0) { had.set(key, left - 1); continue; }
    throw new EditError(problem.code, problem.at === "" ? "/root" : prevOf.get(problem.at) ?? problem.at, problem.message);
  }
  return result;
}

// ---- shared steps ------------------------------------------------------------------------------------------------------

const documentOf = (doc: unknown): Json => {
  if (!isObject(doc)) throw new EditError("DOCUMENT_INVALID", "", "the document is not a workflow object");
  return doc;
};
const find = (entries: Entry[], path: string): Entry => {
  const entry = entries.find((candidate) => candidate.path === path);
  if (!entry) throw new EditError("PATH_NOT_FOUND", String(path), `no node at ${String(path)}`);
  return entry;
};
const nodeOf = (value: unknown, path: string): Json => {
  if (!isNode(value) || !KINDS.has(String(value.node))) throw new EditError("NODE_INVALID", path, `the value is not a node of a known kind: ${JSON.stringify(isObject(value) ? value.node : value)}`);
  for (const { node } of entriesOf({ root: value })) {
    for (const name of [node.label, node.as, node.failedAs]) refusePrototypeName(name, path);
    if (node.node === "route" && isObject(node.branches)) for (const name of Object.keys(node.branches)) refusePrototypeName(name, path);
    refuseSlashLabel(node.label, path);
  }
  return value;
};

/** A slot of the document, resolved: the keys to its array (a slot that holds many) or to its one node. */
type SlotAt = { path: string; parentPath: string; slot: Slot; many: boolean; keys: string[]; size: number };

function slotAt(doc: Json, entries: Entry[], parentPath: string, slot: Slot): SlotAt {
  const at = (keys: string[], many: boolean): SlotAt => {
    const value = keys.reduce<unknown>((inner, key) => isObject(inner) || Array.isArray(inner) ? (inner as Record<string, unknown>)[key] : undefined, doc);
    return { path: `${parentPath}/${slot}`, parentPath, slot, many, keys, size: many ? (Array.isArray(value) ? value.length : 0) : value === undefined ? 0 : 1 };
  };
  if (parentPath === "") {
    if (slot !== "root") throw new EditError("SLOT_INVALID", "", `the document holds its root at "root", not "${String(slot)}"`);
    return at(["root"], false);
  }
  const parent = find(entries, parentPath);
  const kind = parent.node.node;
  if (kind === "chain" && slot === "steps") return at([...parent.keys, "steps"], true);
  if (kind === "parallel" && slot === "branches") return at([...parent.keys, "branches"], true);
  if ((kind === "map" || kind === "loop") && slot === "body") return at([...parent.keys, "body"], false);
  if (kind === "workflow" && slot === "workflow/root" && isObject(parent.node.workflow)) return at([...parent.keys, "workflow", "root"], false);
  const branch = kind === "route" && typeof slot === "string" ? /^branches\/([^/]*)\/body$/.exec(slot) : null;
  if (branch && isObject(parent.node.branches) && Object.hasOwn(parent.node.branches, unescape(branch[1])) && isObject(parent.node.branches[unescape(branch[1])])) {
    return at([...parent.keys, "branches", unescape(branch[1]), "body"], false);
  }
  throw new EditError("SLOT_INVALID", parentPath, `a ${String(kind)} node at ${parentPath} has no slot "${String(slot)}"`);
}

const checkIndex = (slot: SlotAt, index: number): void => {
  const most = slot.many ? slot.size : slot.size === 0 ? 0 : 1;
  if (!Number.isInteger(index) || index < 0 || index > most) throw new EditError("INDEX_OUT_OF_RANGE", slot.parentPath, `index ${index} is outside ${slot.path} (0 to ${most})`);
};

/** `doc` with `node` placed in `slot` at `index`: into the array, into the empty slot, or in a new chain with the slot's
 *  one node. */
function place(draft: Draft, doc: Json, slot: SlotAt, index: number, node: Json): Json {
  checkIndex(slot, index);
  if (slot.many) return draft.update(doc, slot.keys, (value) => {
    const list = Array.isArray(value) ? value : [];
    return [...list.slice(0, index), node, ...list.slice(index)];
  });
  return draft.update(doc, slot.keys, (value) => value === undefined ? node : { node: "chain", steps: index === 0 ? [node, value] : [value, node] });
}

/** `doc` without the node `entry` names: spliced out of its array, or its slot emptied. */
const takeOut = (draft: Draft, doc: Json, entry: Entry): Json => entry.many
  ? draft.update(doc, entry.keys.slice(0, -1), (value) => (value as unknown[]).filter((_, index) => index !== entry.index))
  : draft.update(doc, entry.keys, () => DELETE);

/** Replace the node `entry` names by `nodes`: spliced into its array, or, in a slot that holds one, the one node. */
const putInstead = (draft: Draft, doc: Json, entry: Entry, nodes: Json[], count = 1): Json => entry.many
  ? draft.update(doc, entry.keys.slice(0, -1), (value) => { const list = value as unknown[]; return [...list.slice(0, entry.index), ...nodes, ...list.slice(entry.index + count)]; })
  : draft.update(doc, entry.keys, () => nodes.length === 1 ? nodes[0] : { node: "chain", steps: nodes });

// ---- names, keys and references ---------------------------------------------------------------------------------------

const KEY_NAME = /^[A-Za-z0-9_]+$/;
const WHOLE_PLACEHOLDER = /^\{([a-zA-Z0-9_.$]+)(\?)?\}$/;
const INNER_PLACEHOLDER = /\{([a-zA-Z0-9_.$]+)\}/g;
/** Whether a node writes state under its label: an agent, decide, extract or code node with no `as`. A code node writes
 *  there when its code returns something other than a record; a record's own keys are its code's. */
const labelIsKey = (node: Json): boolean => (node.node === "agent" || node.node === "decide" || node.node === "extract" || node.node === "code") && node.as === undefined;
/** The state keys a node writes, as its fields name them (the keys of a record a code node returns are its code's). */
const keysWritten = (node: Json): string[] => [
  ...(typeof node.as === "string" ? [node.as] : []),
  ...(labelIsKey(node) && typeof node.label === "string" ? [node.label] : []),
  ...(typeof node.failedAs === "string" ? [node.failedAs] : []),
];
/** The state keys a reader can find after a node runs: `keysWritten`, and for a code node with no `as` the record keys its
 *  source names. Its label is a key only while the source could return something other than those records. */
const keysRead = (node: Json): string[] => {
  if (node.node !== "code" || node.as !== undefined || typeof node.code !== "string") return keysWritten(node);
  const { keys, closed } = codeOutput(node.code);
  return [...new Set([...keys, ...(closed ? [] : keysWritten(node))])];
};
/** The literal sources of a code node or a call: never interpolated, never rewritten. */
const sourcesOf = (node: Json): string[] => (node.node === "code" || node.node === "call" ? ["code", "command"] : []).flatMap((field) => typeof node[field] === "string" ? [node[field] as string] : []);
/** Whether `text` names `word` as a whole word, or one of its engine-owned `<word>$...` keys. */
const mentions = (text: string, word: string): boolean => new RegExp(`(^|[^A-Za-z0-9_$])${word.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}($|[^A-Za-z0-9_])`).test(text);
/** Refuse a name `Object.prototype` has (`constructor`, `toString`, `__proto__` and the rest), or `prototype`, as a
 *  label, an `as`, a `failedAs` or a route branch (vocabulary.ts isPrototypeName, the validator's rule too). */
const refusePrototypeName = (name: unknown, path: string): void => {
  if (typeof name === "string" && isPrototypeName(name)) throw new EditError("NAME_INVALID", path, `"${name}" is a name an object's prototype has`);
};
/** Refuse a label holding "/": a run names a child workflow's steps `<child>/<step>`, so a label `a/b` beside a child
 *  `a`'s step `b` would name two nodes (the validator's rule too). */
const refuseSlashLabel = (name: unknown, path: string): void => {
  if (typeof name === "string" && name.includes("/")) throw new EditError("NAME_INVALID", path, `a label holds no "/", which a run names a child workflow's steps with (<child>/<step>): ${JSON.stringify(name)}`);
};

/** A rewrite of state paths: given a path's head (its first dotted segment), the JSON Pointer, from the node, of the
 *  value the path sits in, and whether the path is a whole-string placeholder marked optional (`"{draft?}"`), the head to
 *  write instead. */
type Rename = (head: string, at: string, optional?: boolean) => string;
const renamePath = (path: string, rename: Rename, prefixed: boolean, at: string, optional = false): string => {
  const prefix = prefixed && path.startsWith("state.") ? "state." : "";
  const [head, ...tail] = path.slice(prefix.length).split(".");
  const next = rename(head, at, optional);
  return next === head ? path : prefix + [next, ...tail].join(".");
};
/** A rewrite of `key` to `name` in a path's head, its engine-owned `<key>$...` keys included. */
const renameHead = (key: string, name: string): Rename => (head) => head === key ? name : head.startsWith(`${key}$`) ? name + head.slice(key.length) : head;

/** A value with each `{placeholder}` in its strings rewritten, the same value when none changes. `at` is the value's
 *  pointer from the node. */
const renamePlaceholders = (value: unknown, rename: Rename, at: string): unknown => {
  if (typeof value === "string") {
    const whole = WHOLE_PLACEHOLDER.exec(value);
    if (whole) { const path = renamePath(whole[1], rename, true, at, whole[2] !== undefined); return path === whole[1] ? value : `{${path}${whole[2] ?? ""}}`; }
    const next = value.replace(INNER_PLACEHOLDER, (all, path: string) => { const renamed = renamePath(path, rename, true, at); return renamed === path ? all : `{${renamed}}`; });
    return next === value ? value : next;
  }
  if (Array.isArray(value)) { const next = value.map((inner, i) => renamePlaceholders(inner, rename, `${at}/${i}`)); return next.some((inner, i) => inner !== value[i]) ? next : value; }
  if (isObject(value)) {
    const next = Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, renamePlaceholders(inner, rename, `${at}/${escape(key)}`)]));
    return Object.keys(value).some((key) => next[key] !== value[key]) ? next : value;
  }
  return value;
};
/** A predicate with the state paths it reads (`path`, `key`, quote_missing's `pages`, and those of a `not`'s `of`) and
 *  the placeholders of its `ask` (`state`, `images`) rewritten. A quote_missing `field` names a field of each quote's
 *  record, not a state path. */
const renamePredicate = (value: unknown, rename: Rename, at: string): unknown => {
  if (!isObject(value)) return value;
  const next: Json = { ...value };
  if (typeof value.path === "string") next.path = renamePath(value.path, rename, false, `${at}/path`);
  if (typeof value.key === "string") next.key = renamePath(value.key, rename, false, `${at}/key`);
  if (Array.isArray(value.pages)) {
    const pages = value.pages.map((page, i) => typeof page === "string" ? renamePath(page, rename, false, `${at}/pages/${i}`) : page);
    if (pages.some((page, i) => page !== (value.pages as unknown[])[i])) next.pages = pages;
  }
  if (value.state !== undefined) next.state = renamePlaceholders(value.state, rename, `${at}/state`);
  if (value.images !== undefined) next.images = renamePlaceholders(value.images, rename, `${at}/images`);
  if (value.of !== undefined) next.of = renamePredicate(value.of, rename, `${at}/of`);
  return Object.keys(value).some((key) => next[key] !== value[key]) ? next : value;
};

/** The keys a pick's or sift's describe gives its own candidate. */
const OWN_ITEM: ReadonlySet<string> = new Set(["item", "item_index"]);

/** How much of a node reads the state a write in scope leaves: all its own fields, or only the one field of an
 *  enclosing map, loop or child workflow that reads it. */
type ReadMode = "own" | "resultPath" | "until" | "childOutput" | "verify";

/** The node with each state reference of `mode` rewritten; the same node when none changes. Each reference is visited
 *  once, with the pointer, from the node, of the value it sits in. */
function renameReads(node: Json, mode: ReadMode, rename: Rename): Json {
  const next: Json = { ...node };
  const field = (name: string, fn: (value: unknown, at: string) => unknown): void => { if (node[name] !== undefined) next[name] = fn(node[name], `/${name}`); };
  const path = (value: unknown, at: string): unknown => typeof value === "string" ? renamePath(value, rename, false, at) : value;
  const paths = (value: unknown, at: string): unknown => {
    if (!Array.isArray(value)) return value;
    const renamed = value.map((inner, i) => path(inner, `${at}/${i}`));
    return renamed.some((inner, i) => inner !== value[i]) ? renamed : value;
  };
  if (mode === "resultPath") field("resultPath", path);
  else if (mode === "until") field("until", (value, at) => renamePredicate(value, rename, at));
  else if (mode === "verify") field("verify", (value, at) => isObject(value) ? renamePredicate({ ...value }, rename, at) : value);
  else if (mode === "childOutput") field("workflow", (child, at) => {
    if (!isObject(child) || !isObject(child.output) || typeof child.output.path !== "string") return child;
    const renamed = path(child.output.path, `${at}/output/path`);
    return renamed === child.output.path ? child : { ...child, output: { ...child.output, path: renamed } };
  });
  else {
    for (const name of ["state", "images", "args", "env", "produces", "summary", "choicesFrom"]) field(name, (value, at) => renamePlaceholders(value, rename, at));
    // A pick's or sift's describe reads the state, and its own candidate as `item` and `item_index`, which are no state's.
    field("describe", (value, at) => renamePlaceholders(value, (head, inner) => OWN_ITEM.has(head) ? head : rename(head, inner), at));
    if (node.node === "workflow" || node.node === "call") field("input", (value, at) => renamePlaceholders(value, rename, at));
    field("verify", (value, at) => isObject(value) ? renamePredicate({ ...value }, rename, at) : value);
    for (const name of ["itemsPath", "valuePath", "resultPath"]) field(name, path);
    field("requires", paths);
    for (const name of ["until", "when"]) field(name, (value, at) => renamePredicate(value, rename, at));
  }
  return Object.keys(node).some((key) => next[key] !== node[key]) ? next : node;
}

/** The heads of the state paths a node's own fields read; a pick's or sift's describe counts all but its own item. */
function headsRead(node: Json): Set<string> {
  const heads = new Set<string>();
  renameReads(node, "own", (head) => { heads.add(head); return head; });
  return heads;
}

/** Each entry's path and place in its list, built once per list: namesInScope asks readersOf about every writer. */
const indexes = new WeakMap<Entry[], { byPath: Map<string, Entry>; place: Map<Entry, number> }>();
const indexOf = (entries: Entry[]): { byPath: Map<string, Entry>; place: Map<Entry, number> } => {
  let index = indexes.get(entries);
  if (!index) {
    index = { byPath: new Map(entries.map((entry) => [entry.path, entry])), place: new Map(entries.map((entry, i) => [entry, i])) };
    indexes.set(entries, index);
  }
  return index;
};

/** The nodes that read what the node at `writer` writes, each with how much of it reads, and whether the document's
 *  `output.path` does. When the key is the writer's own `as` (`viaAs`), the writer reads it too: a route writes its
 *  choice before its branches run, and a verifier sees the submission under the node's `as`. */
function readersOf(entries: Entry[], writer: Entry, viaAs = false): { readers: { entry: Entry; mode: ReadMode }[]; output: boolean } {
  const { byPath, place } = indexOf(entries);
  const readers: { entry: Entry; mode: ReadMode }[] = [];
  // entriesOf lists a node's subtree right after it, so the subtree ends at the first entry outside it.
  const subtree = (root: Entry): void => {
    for (let i = place.get(root) ?? entries.length; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.path !== root.path && !entry.path.startsWith(`${root.path}/`)) break;
      if (entry.scope === root.scope) readers.push({ entry, mode: "own" });
    }
  };
  if (viaAs && writer.node.node === "route") for (const body of entries) if (body.parentPath === writer.path) subtree(body);
  if (viaAs && writer.node.verify !== undefined) readers.push({ entry: writer, mode: "verify" });
  for (let at = writer; ;) {
    const parent = byPath.get(at.parentPath);
    if (!parent) return { readers, output: true };
    switch (parent.node.node) {
      case "chain": for (const step of entries) if (step.parentPath === parent.path && step.many && step.index > at.index) subtree(step); break;
      case "map": readers.push({ entry: parent, mode: "resultPath" }); return { readers, output: false };
      case "loop": {
        // A later pass reads what an earlier one wrote: the whole body is in scope, the writer and the steps before it too.
        const body = entries.find((entry) => entry.parentPath === parent.path && entry.slot === "body");
        if (body) subtree(body);
        readers.push({ entry: parent, mode: "until" });
        break;
      }
      case "workflow": readers.push({ entry: parent, mode: "childOutput" }); return { readers, output: false };
    }
    at = parent;
  }
}

/** The workflow object a scope reads: the document, or a workflow node's child. */
const workflowOf = (doc: Json, entries: Entry[], scope: string): Json => {
  if (scope === "") return doc;
  const owner = entries.find((entry) => entry.path === scope)?.node.workflow;
  return isObject(owner) ? owner : {};
};
/** The keys a scope starts with: its input schema's properties and, for a child, the keys its input maps. */
const inputKeys = (doc: Json, entries: Entry[], scope: string): Set<string> => {
  const workflow = workflowOf(doc, entries, scope);
  const id = isObject(workflow.input) ? workflow.input.schemaId : undefined;
  const schema = typeof id === "string" && isObject(workflow.schemas) && Object.hasOwn(workflow.schemas, id) ? workflow.schemas[id] : undefined;
  const keys = new Set(isObject(schema) && isObject(schema.properties) ? Object.keys(schema.properties) : []);
  const owner = entries.find((entry) => entry.path === scope)?.node;
  if (owner && isObject(owner.input)) for (const key of Object.keys(owner.input)) keys.add(key);
  return keys;
};
/** Every name a key of the scope could clash with: the scope's labels (all but `self`'s), keys written, input keys, the
 *  heads of references and of the output path, the words of code and shell sources (the key a `<key>$...` head or word
 *  names included), and the engine's own keys. Another workflow's labels are not among them: a child runs on state of
 *  its own, and a run names its steps `<child>/<step>`. */
const namesUsed = (doc: Json, entries: Entry[], scope: string, self?: Entry): Set<string> => {
  const used = new Set([...RESERVED_KEYS, ...inputKeys(doc, entries, scope)]);
  for (const entry of entries) {
    if (entry.scope !== scope) continue;
    if (typeof entry.node.label === "string" && entry !== self) used.add(entry.node.label);
    for (const key of keysWritten(entry.node)) used.add(key);
    for (const head of headsRead(entry.node)) used.add(head).add(head.split("$")[0]);
    for (const source of sourcesOf(entry.node)) for (const word of source.match(/[A-Za-z0-9_$]+/g) ?? []) used.add(word).add(word.split("$")[0]);
  }
  const output = workflowOf(doc, entries, scope).output;
  if (isObject(output) && typeof output.path === "string") used.add(output.path.split(".")[0]).add(output.path.split(".")[0].split("$")[0]);
  return used;
};
/** A name no name in `used` has, added to it: `base` itself when free, else its stem with the smallest `_<n>` from 2. */
const fresh = (base: string, used: Set<string>): string => {
  const stem = base.replace(/_\d+$/, "") || "node";
  if (!used.has(stem) && stem === base && !RESERVED_KEYS.has(stem) && !isPrototypeName(stem)) { used.add(stem); return stem; }
  for (let n = 2; ; n += 1) {
    const name = `${stem}_${n}`;
    if (!used.has(name)) { used.add(name); return name; }
  }
};

/** Rewrite, in `doc`, the reads of `key` by the readers of each writer: in each reader's fields, and the document's
 *  `output.path` when it reads. Returns the next document and the readers whose code mentions the key. */
function carry(draft: Draft, doc: Json, entries: Entry[], writers: Entry[], rename: Rename, key: string, within?: string, asKey?: string): { doc: Json; mentions: string[] } {
  const seen = new Set<string>();
  const found: string[] = [];
  let next = doc;
  let output = false;
  const inside = (path: string): boolean => within === undefined || path === within || path.startsWith(`${within}/`);
  for (const writer of writers) {
    const scope = readersOf(entries, writer, asKey !== undefined && writer.node.as === asKey);
    output ||= scope.output && within === undefined;
    for (const { entry, mode } of scope.readers) {
      if (!inside(entry.path) || seen.has(`${entry.path}|${mode}`)) continue;
      seen.add(`${entry.path}|${mode}`);
      if (mode === "own" && sourcesOf(entry.node).some((source) => mentions(source, key)) && !found.includes(entry.path)) found.push(entry.path);
      next = draft.revise(next, entry.keys, (node) => renameReads(node, mode, rename));
    }
  }
  if (output && isObject(doc.output) && typeof doc.output.path === "string") {
    const path = renamePath(doc.output.path, rename, false, "/output/path");
    if (path !== doc.output.path) next = draft.update(next, ["output", "path"], () => path);
  }
  return { doc: next, mentions: found };
}

// ---- the operations ---------------------------------------------------------------------------------------------------

/** Put `node` (copied) into `slot` of the node at `parentPath`, at `index`. In a chain's steps or a parallel's branches
 *  the index is a position, 0 to the count. A slot that holds one node takes index 0 when empty; when it holds a node,
 *  0 puts the new one first and 1 puts it last, in a new chain of the two. */
export function insert(doc: WorkflowDocument, parentPath: string, slot: Slot, index: number, node: WorkflowNodeJson): EditResult {
  const before = documentOf(doc);
  const added = nodeOf(node, `${parentPath}/${slot}`);
  const draft = new Draft();
  return finish(draft, before, place(draft, before, slotAt(before, entriesOf(before), parentPath, slot), index, clone(added)));
}

/** Take out the node at `path`, and everything inside it. */
export function remove(doc: WorkflowDocument, path: string): EditResult {
  const before = documentOf(doc);
  const draft = new Draft();
  return finish(draft, before, takeOut(draft, before, find(entriesOf(before), path)));
}

/** Move the node at `fromPath` into `slot` of the node at `toParentPath`, at `index`, counted in the document as given:
 *  the drop point a canvas shows. A node never moves inside itself. */
export function move(doc: WorkflowDocument, fromPath: string, toParentPath: string, slot: Slot, index: number): EditResult {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const from = find(entries, fromPath);
  if (toParentPath === fromPath || toParentPath.startsWith(`${fromPath}/`)) throw new EditError("MOVE_INTO_SELF", fromPath, `${fromPath} cannot move inside itself (${toParentPath})`);
  const target = slotAt(before, entries, toParentPath, slot);
  checkIndex(target, index);
  // Taking the node out shifts the later items of its array down by one: the target's parent and, in the same array, its index.
  const holder = `${from.parentPath}/${from.slot}`;
  const shift = (path: string): string => {
    if (!from.many || !path.startsWith(`${holder}/`)) return path;
    const [at, ...rest] = path.slice(holder.length + 1).split("/");
    return Number(at) > from.index ? [holder, String(Number(at) - 1), ...rest].join("/") : path;
  };
  const sameArray = from.many && target.many && target.path === holder;
  const draft = new Draft();
  const without = takeOut(draft, before, from);
  const parent = shift(toParentPath);
  return finish(draft, before, place(draft, without, slotAt(without, entriesOf(without), parent, slot), sameArray && from.index < index ? index - 1 : index, from.node));
}

/** Put a copy of the node at `path` right after it: the next step or branch, or, in a slot that holds one node, the
 *  second step of a new chain. Every node of the copy gets a fresh label, every key it writes a fresh name, and its own
 *  references follow its keys; the copy's code and shell sources that mention an old key are listed in `mentions`. */
export function duplicate(doc: WorkflowDocument, path: string): DuplicateResult {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const source = find(entries, path);
  // The copy as a document of its own: its nodes named afresh, then its reads of its own keys carried.
  const scratch = new Draft();
  let copy: Json = { root: clone(source.node) };
  const labels = new Set(entries.flatMap((entry) => typeof entry.node.label === "string" ? [entry.node.label] : []));
  const names = new Set([...labels, ...namesUsed(before, entries, source.scope)]);
  const renamed = new Map<string, Map<string, string>>();
  const inCopy = entriesOf(copy);
  // A copied child workflow's keys also stay off the names its own scope uses: the keys its input gives it, first.
  const childNames = new Map<string, Set<string>>();
  for (const entry of inCopy) if (entry.scope !== "" && !childNames.has(entry.scope)) childNames.set(entry.scope, namesUsed(copy, inCopy, entry.scope));
  for (const entry of inCopy) {
    const key = (old: string, base = old): string => {
      const scope = renamed.get(entry.scope) ?? new Map<string, string>();
      renamed.set(entry.scope, scope);
      if (!scope.has(old)) {
        const name = fresh(base, entry.scope === "" ? names : new Set([...names, ...childNames.get(entry.scope)!]));
        names.add(name);
        scope.set(old, name);
      }
      return scope.get(old)!;
    };
    copy = scratch.update(copy, entry.keys, (value) => {
      const node = { ...(value as Json) };
      if (typeof node.label === "string") {
        // A label stored with "/" (refuseSlashLabel) is copied with "_" for it, numbered as a copy (`read/write` gives
        // `read_write_2`), so the copy is one a save takes and the original keeps the name it would be renamed to.
        const base = node.label.replace(/\//g, "_");
        if (base !== node.label) { labels.add(base); names.add(base); }
        node.label = labelIsKey(node) ? key(node.label, base) : fresh(base, labels);
      }
      if (typeof node.label === "string") { labels.add(node.label); names.add(node.label); }
      if (typeof node.as === "string") node.as = key(node.as);
      if (typeof node.failedAs === "string") node.failedAs = key(node.failedAs);
      return node;
    });
  }
  for (const [scope, keys] of renamed) for (const [old, name] of keys) {
    const at = entriesOf(copy);
    const writers = at.filter((entry) => entry.scope === scope && keysWritten(entry.node).includes(name));
    copy = carry(scratch, copy, at, writers, renameHead(old, name), old, "/root", name).doc;
  }
  // Code is copied as it is, so the copy's code that names a key it writes afresh still names the old key. The copy's
  // nodes are placed as they are, so they are found in the result by identity.
  const named = new Set(entriesOf(copy).filter((entry) => {
    const old = [...(renamed.get(entry.scope)?.keys() ?? [])];
    return sourcesOf(entry.node).some((source) => old.some((key) => mentions(source, key)));
  }).map((entry) => entry.node));
  const draft = new Draft();
  const target = slotAt(before, entries, source.parentPath, source.slot);
  const result = finish(draft, before, place(draft, before, target, source.many ? source.index + 1 : 1, copy.root as Json));
  return { ...result, mentions: entriesOf(result.doc).filter((entry) => named.has(entry.node)).map((entry) => entry.path) };
}

/** The containers wrap makes. */
export type WrapKind = "map" | "loop" | "route" | "parallel" | "chain";

/** Put the nodes at `paths` (one node, or consecutive steps or branches of one container, in any order) into a new
 *  container of `kind`, where the first of them was. A map's, loop's or route's body is the one node or a chain of
 *  them; a parallel takes each as a branch. The new container's fields are placeholders the validator flags. */
export function wrap(doc: WorkflowDocument, paths: readonly string[], kind: WrapKind): EditResult {
  const before = documentOf(doc);
  if (!["map", "loop", "route", "parallel", "chain"].includes(kind)) throw new EditError("WRAP_INVALID", paths?.[0] ?? "", `"${String(kind)}" is not a container wrap makes`);
  if (!Array.isArray(paths) || !paths.length) throw new EditError("WRAP_INVALID", "", "wrap needs at least one node");
  const entries = entriesOf(before);
  const picked = paths.map((path) => find(entries, path)).sort((a, b) => a.index - b.index);
  if (new Set(paths).size !== paths.length) throw new EditError("WRAP_INVALID", paths[0], "a node is named twice");
  const first = picked[0];
  if (picked.length > 1 && !picked.every((entry, i) => entry.many && entry.parentPath === first.parentPath && entry.slot === first.slot && entry.index === first.index + i)) {
    throw new EditError("WRAP_INVALID", first.path, "the nodes to wrap must be consecutive steps or branches of one container");
  }
  if (kind === "parallel" && picked.length < 2) throw new EditError("WRAP_INVALID", first.path, "a parallel needs at least two nodes, one per branch");
  const nodes = picked.map((entry) => entry.node);
  const body = nodes.length === 1 ? nodes[0] : { node: "chain", steps: nodes };
  const labels = new Set(entries.flatMap((entry) => typeof entry.node.label === "string" ? [entry.node.label] : []));
  const names = new Set([...labels, ...namesUsed(before, entries, first.scope)]);
  const label = kind === "chain" ? "" : fresh(kind, labels);
  if (label) names.add(label);
  const container: Json =
    kind === "chain" ? { node: "chain", steps: nodes }
    : kind === "parallel" ? { node: "parallel", label, branches: nodes }
    : kind === "map" ? { node: "map", label, itemsPath: placeholder("itemsPath"), as: fresh("results", names), body }
    : kind === "loop" ? { node: "loop", label, body, until: placeholder("until"), maxIters: placeholder("maxIters") }
    : { node: "route", label, valuePath: placeholder("valuePath"), branches: { match: { body }, skip: { body: { node: "code", label: fresh("skip", names), code: "s => ({})" } } }, otherwise: "skip" };
  const draft = new Draft();
  return finish(draft, before, putInstead(draft, before, first, [container], picked.length));
}

/** Whether the subtree at `body` reads one of `keys` (a key, or a key with a "$" suffix): a reference in its fields, or
 *  a word of its code. With `maps`, a nested map's body is left out: its `item` is that map's own. */
const bodyReads = (entries: Entry[], owner: Entry, body: string, keys: string[], maps: boolean): boolean => {
  const under = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);
  // A nested map, the body itself included, reads its own item in its body; its own fields still read the outer one.
  const nested = maps ? entries.filter((entry) => entry.node.node === "map" && under(entry.path, body)).map((entry) => `${entry.path}/body`) : [];
  const reads = (head: string): boolean => keys.some((key) => head === key || head.startsWith(`${key}$`));
  return entries.some((entry) => entry.scope === owner.scope && under(entry.path, body) && !nested.some((inner) => under(entry.path, inner))
    && ([...headsRead(entry.node)].some(reads) || sourcesOf(entry.node).some((source) => keys.some((key) => mentions(source, key)))));
};

/** Put the children of the container at `path` where it was: a chain's steps or a parallel's branches, the body of a
 *  map or a loop, or the body of the route branch `branch` names. Into a chain they are spliced; a parallel's branches
 *  join an enclosing parallel; a slot that holds one node takes one child, or a chain of a parallel's branches. */
export function unwrap(doc: WorkflowDocument, path: string, branch?: string): EditResult {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const entry = find(entries, path);
  const node = entry.node;
  const kind = String(node.node);
  if (branch !== undefined && kind !== "route") throw new EditError("UNWRAP_INVALID", path, `a ${kind} has no branch to keep`);
  let children: unknown[];
  switch (kind) {
    case "chain": children = Array.isArray(node.steps) ? node.steps : []; break;
    case "parallel": children = Array.isArray(node.branches) ? node.branches : []; break;
    case "map":
      if (bodyReads(entries, entry, `${path}/body`, ["item", "item_index"], true)) throw new EditError("UNWRAP_INVALID", path, `the body of ${path} reads the map's item; it cannot run outside the map`);
      children = [node.body];
      break;
    case "loop": children = [node.body]; break;
    case "route":
      if (branch === undefined) throw new EditError("UNWRAP_INVALID", path, `name the branch of ${path} to keep`);
      if (!isObject(node.branches) || !Object.hasOwn(node.branches, branch) || !isObject(node.branches[branch])) throw new EditError("BRANCH_NOT_FOUND", path, `${path} has no branch "${branch}"`);
      if (typeof node.as === "string" && bodyReads(entries, entry, `${path}/branches/${escape(branch)}/body`, [node.as], false)) throw new EditError("UNWRAP_INVALID", path, `branch "${branch}" of ${path} reads the route's choice ("${node.as}"); it cannot run outside the route`);
      children = [(node.branches[branch] as Json).body];
      break;
    default: throw new EditError("UNWRAP_INVALID", path, kind === "workflow" ? `${path} runs a child workflow on its own state; it is not unwrapped` : `a ${kind} node holds no nodes to unwrap`);
  }
  if (!children.length || !children.every(isNode)) throw new EditError("UNWRAP_INVALID", path, `${path} holds no nodes to unwrap`);
  const nodes = children as Json[];
  const intoParallel = entry.many && entry.slot === "branches";
  if (intoParallel && kind !== "parallel" && nodes.length > 1) throw new EditError("UNWRAP_INVALID", path, `${path} is a parallel's branch; its ${nodes.length} steps cannot each become one`);
  if (!entry.many && kind === "chain" && nodes.length > 1) throw new EditError("UNWRAP_INVALID", path, `${path} is the one node of its slot; its steps have nowhere else to go`);
  const draft = new Draft();
  return finish(draft, before, putInstead(draft, before, entry, nodes));
}

/** Add a branch to the parallel or route at `path`: `node` (copied) last among a parallel's branches, or as the body of
 *  a new route branch `name`, after the others. */
export function addBranch(doc: WorkflowDocument, path: string, node: WorkflowNodeJson, name?: string): EditResult {
  const before = documentOf(doc);
  const entry = find(entriesOf(before), path);
  const added = clone(nodeOf(node, path));
  const draft = new Draft();
  if (entry.node.node === "parallel") {
    if (name !== undefined) throw new EditError("NAME_INVALID", path, "a parallel's branches have no names");
    return finish(draft, before, draft.update(before, [...entry.keys, "branches"], (value) => [...(Array.isArray(value) ? value : []), added]));
  }
  if (entry.node.node !== "route") throw new EditError("SLOT_INVALID", path, `a ${String(entry.node.node)} node has no branches`);
  if (typeof name !== "string" || !name.trim()) throw new EditError("NAME_INVALID", path, "a route branch needs a name");
  refusePrototypeName(name, path);
  if (isObject(entry.node.branches) && Object.hasOwn(entry.node.branches, name)) throw new EditError("BRANCH_TAKEN", path, `${path} already has a branch "${name}"`);
  return finish(draft, before, draft.update(before, [...entry.keys, "branches"], (value) => Object.fromEntries([...Object.entries(isObject(value) ? value : {}), [name, { body: added }]])));
}

/** Take out a branch of the parallel or route at `path`: a parallel's by its index, a route's by its name. */
export function removeBranch(doc: WorkflowDocument, path: string, branch: string | number): EditResult {
  const before = documentOf(doc);
  const entry = find(entriesOf(before), path);
  const node = entry.node;
  const draft = new Draft();
  if (node.node === "parallel") {
    if (!Array.isArray(node.branches) || !Number.isInteger(branch) || (branch as number) < 0 || (branch as number) >= node.branches.length) throw new EditError("BRANCH_NOT_FOUND", path, `${path} has no branch ${String(branch)}`);
    return finish(draft, before, draft.update(before, [...entry.keys, "branches"], (value) => (value as unknown[]).filter((_, index) => index !== branch)));
  }
  if (node.node !== "route") throw new EditError("SLOT_INVALID", path, `a ${String(node.node)} node has no branches`);
  if (typeof branch !== "string" || !isObject(node.branches) || !Object.hasOwn(node.branches, branch)) throw new EditError("BRANCH_NOT_FOUND", path, `${path} has no branch "${String(branch)}"`);
  if (node.otherwise === branch || (isObject(node.unsure) && node.unsure.branch === branch)) throw new EditError("BRANCH_IN_USE", path, `${node.otherwise === branch ? "otherwise" : "unsure"} names branch "${branch}" of ${path}`);
  return finish(draft, before, draft.update(before, [...entry.keys, "branches"], (value) => Object.fromEntries(Object.entries(value as Json).filter(([key]) => key !== branch))));
}

/** Rename branch `from` of the route at `path` to `to`, in its place among the others; `otherwise` and `unsure` follow. */
export function renameBranch(doc: WorkflowDocument, path: string, from: string, to: string): EditResult {
  const before = documentOf(doc);
  const entry = find(entriesOf(before), path);
  const node = entry.node;
  if (node.node !== "route") throw new EditError("SLOT_INVALID", path, `a ${String(node.node)} node has no named branches`);
  if (!isObject(node.branches) || typeof from !== "string" || !Object.hasOwn(node.branches, from)) throw new EditError("BRANCH_NOT_FOUND", path, `${path} has no branch "${String(from)}"`);
  if (typeof to !== "string" || !to.trim()) throw new EditError("NAME_INVALID", path, "a route branch needs a name");
  const draft = new Draft();
  if (to === from) return finish(draft, before, before);
  refusePrototypeName(to, path);
  if (Object.hasOwn(node.branches, to)) throw new EditError("BRANCH_TAKEN", path, `${path} already has a branch "${to}"`);
  return finish(draft, before, draft.revise(before, entry.keys, (value) => {
    const route = { ...value };
    route.branches = Object.fromEntries(Object.entries(route.branches as Json).map(([key, inner]) => [key === from ? to : key, inner]));
    if (route.otherwise === from) route.otherwise = to;
    if (isObject(route.unsure) && route.unsure.branch === from) route.unsure = { ...route.unsure, branch: to };
    return route;
  }));
}

/** Write `value` (copied) at the field of the node at `path`, in its place; `undefined` removes an optional field. */
export function setField(doc: WorkflowDocument, path: string, field: string, value: unknown): EditResult {
  const before = documentOf(doc);
  const entry = find(entriesOf(before), path);
  const kind = String(entry.node.node);
  if (field === "node") throw new EditError("FIELD_INVALID", path, "a node's kind is fixed; insert a node of the other kind instead");
  if ((SLOT_FIELDS[kind] ?? []).includes(field)) throw new EditError("FIELD_INVALID", path, `"${field}" holds the ${kind}'s children; insert, remove, move and the branch operations write it`);
  if (!editableFields(entry.node).includes(field)) throw new EditError("FIELD_INVALID", path, `a ${isByValue(entry.node) ? "route by value" : kind} node has no field "${field}"`);
  if (value === undefined && requiredFields(entry.node).includes(field)) throw new EditError("FIELD_INVALID", path, `a ${kind} node needs "${field}"; it cannot be removed`);
  // Writing the value the field already holds is no change, whatever the name.
  if ((field === "label" || field === "as" || field === "failedAs") && value !== entry.node[field]) refusePrototypeName(value, path);
  if (field === "label" && value !== entry.node.label) refuseSlashLabel(value, path);
  const draft = new Draft();
  return finish(draft, before, draft.update(before, [...entry.keys, field], () => value === undefined ? DELETE : clone(value)));
}

/** Another node of `entry`'s workflow labelled `name`. A label is unique in its workflow: a child workflow's labels are
 *  its own (a run names its steps `<child>/<step>`). */
const labelHolder = (entries: Entry[], entry: Entry, name: string): Entry | undefined =>
  entries.find((other) => other !== entry && other.scope === entry.scope && other.node.label === name);

/** Refuse a key another node of the scope or the scope's input also writes: a rename cannot tell whose readers are whose. */
const checkUnshared = (doc: Json, entries: Entry[], entry: Entry, key: string): void => {
  const others = entries.filter((other) => other !== entry && other.scope === entry.scope && keysWritten(other.node).includes(key));
  if (others.length || inputKeys(doc, entries, entry.scope).has(key)) {
    throw new EditError("NAME_SHARED", entry.path, `"${key}" is also written by ${others.length ? others.map((other) => other.path).join(", ") : "the workflow's input"}; a rename cannot tell whose readers are whose`, others.map((other) => other.path));
  }
};

/** Rename the label of the node at `path`. When the label is the key the node writes (an agent, decide, extract or code
 *  node with no `as`), every reference in scope follows it, and the code and shell sources in scope that mention the old
 *  key are listed in `mentions`, unchanged: a code node's own code included, when it names the key. */
export function rename(doc: WorkflowDocument, path: string, name: string): RenameResult {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const entry = find(entries, path);
  const node = entry.node;
  if (!editableFields(node).includes("label")) throw new EditError("FIELD_INVALID", path, `a ${String(node.node)} node has no label`);
  const draft = new Draft();
  if (name === node.label) return { ...finish(draft, before, before), mentions: [] };
  if (typeof name !== "string" || !name.trim() || name.includes("$")) throw new EditError("NAME_INVALID", path, `a label is a non-empty name with no "$": ${JSON.stringify(name)}`);
  refusePrototypeName(name, path);
  refuseSlashLabel(name, path);
  const keyed = labelIsKey(node) && typeof node.label === "string";
  if (keyed && !KEY_NAME.test(name)) throw new EditError("NAME_INVALID", path, `the label of ${path} is the key it writes, so it takes letters, digits and "_" only: ${JSON.stringify(name)}`);
  const holder = labelHolder(entries, entry, name);
  if (holder) throw new EditError("NAME_TAKEN", path, `${holder.path} is labelled "${name}"`, [holder.path]);
  const relabel = (): Json => draft.update(before, [...entry.keys, "label"], () => name);
  if (!keyed) return { ...finish(draft, before, relabel()), mentions: [] };
  const key = node.label as string;
  if (namesUsed(before, entries, entry.scope).has(name)) throw new EditError("NAME_TAKEN", path, `"${name}" is already a key, a reference, an input or a word of code in this workflow`);
  checkUnshared(before, entries, entry, key);
  const carried = carry(draft, relabel(), entries, [entry], renameHead(key, name), key);
  // A code node whose record names its own label still writes that key, under the old name: the caller must see it. In
  // a loop, the node reads its own key and carry has listed it already.
  const own = sourcesOf(node).some((source) => mentions(source, key)) && !carried.mentions.includes(path) ? [path] : [];
  return { ...finish(draft, before, carried.doc), mentions: [...own, ...carried.mentions] };
}

/** Which key renameKey renames: the node's `as` (the default), or a map's `failedAs`. */
export type RenameKeyOptions = { field?: "as" | "failedAs" };

/** Rename the state key the node at `path` writes: its `as` when it has one, else its label when the label is the key
 *  (an agent, decide, extract or code node with no `as`, where this is `rename`); or, with `field: "failedAs"`, the key a
 *  map writes its failed items under. Every reference in scope follows it, `<key>$answers` and `<key>$verify` included,
 *  and the code and shell sources in scope that mention the old key are listed in `mentions`, unchanged. */
export function renameKey(doc: WorkflowDocument, path: string, name: string, options: RenameKeyOptions = {}): RenameResult {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const entry = find(entries, path);
  const node = entry.node;
  const field = options?.field ?? "as";
  if (field !== "as" && field !== "failedAs") throw new EditError("FIELD_INVALID", path, `renameKey renames "as" or "failedAs", not ${JSON.stringify(field)}`);
  if (typeof node[field] !== "string") {
    if (field === "as" && labelIsKey(node) && typeof node.label === "string") return rename(before, path, name);
    throw new EditError("FIELD_INVALID", path, field === "as"
      ? `a ${String(node.node)} node ${node.as === undefined ? "with no as " : ""}writes no key of its own to rename`
      : `a ${String(node.node)} node with no failedAs has no failedAs to rename`);
  }
  const draft = new Draft();
  const key = node[field] as string;
  if (name === key) return { ...finish(draft, before, before), mentions: [] };
  if (typeof name !== "string" || !KEY_NAME.test(name)) throw new EditError("NAME_INVALID", path, `a state key takes letters, digits and "_" only: ${JSON.stringify(name)}`);
  refusePrototypeName(name, path);
  // The node's own label is a name, not a key: its key may take it.
  const holder = labelHolder(entries, entry, name);
  if (holder) throw new EditError("NAME_TAKEN", path, `${holder.path} is labelled "${name}"`, [holder.path]);
  if (namesUsed(before, entries, entry.scope, entry).has(name)) throw new EditError("NAME_TAKEN", path, `"${name}" is already a key, a reference, an input or a word of code in this workflow`);
  checkUnshared(before, entries, entry, key);
  const carried = carry(draft, draft.update(before, [...entry.keys, field], () => name), entries, [entry], renameHead(key, name), key, undefined, field === "as" ? key : undefined);
  return { ...finish(draft, before, carried.doc), mentions: carried.mentions };
}

// ---- what an editor's property panel reads and writes --------------------------------------------------------------

/** Write `criteria`, the text Jev reads to choose it, on branch `branch` of the judged route at `path`, in its place;
 *  `undefined` removes it. A route by value matches its branches by name and takes no criteria. */
export function setBranchCriteria(doc: WorkflowDocument, path: string, branch: string, criteria: string | undefined): EditResult {
  const before = documentOf(doc);
  const entry = find(entriesOf(before), path);
  const node = entry.node;
  if (node.node !== "route") throw new EditError("SLOT_INVALID", path, `a ${String(node.node)} node has no branches`);
  if (isByValue(node)) throw new EditError("FIELD_INVALID", path, `${path} is a route by value: it matches its branches by name and takes no criteria`);
  if (!isObject(node.branches) || typeof branch !== "string" || !Object.hasOwn(node.branches, branch) || !isObject(node.branches[branch])) throw new EditError("BRANCH_NOT_FOUND", path, `${path} has no branch "${String(branch)}"`);
  if (criteria !== undefined && typeof criteria !== "string") throw new EditError("FIELD_INVALID", path, `a branch's criteria are a text: ${JSON.stringify(criteria)}`);
  const draft = new Draft();
  return finish(draft, before, draft.update(before, [...entry.keys, "branches", branch, "criteria"], () => criteria === undefined ? DELETE : criteria));
}

/** The workflow a scope names: the document for "", or the child of the workflow node at that path. */
const scopeOf = (doc: Json, entries: Entry[], scope: string): { workflow: Json; pointer: string; keys: string[] } => {
  if (scope === "") return { workflow: doc, pointer: "", keys: [] };
  const entry = find(entries, scope);
  if (entry.node.node !== "workflow" || !isObject(entry.node.workflow)) throw new EditError("SLOT_INVALID", scope, `a ${String(entry.node.node)} node holds no child workflow`);
  return { workflow: entry.node.workflow, pointer: `${scope}/workflow`, keys: [...entry.keys, "workflow"] };
};

/** The pointers, in `schema` (at `pointer`), of each `$ref` that names the workflow schema `id`: `#/definitions/<id>`.
 *  One under the schema's own `definitions` counts too: the validator resolves it there only when the schema is the
 *  one a field names, not when another schema's `$ref` reaches it. */
const refsTo = (schema: unknown, id: string, pointer: string): string[] => {
  const out: string[] = [];
  const visit = (value: unknown, at: string): void => {
    if (Array.isArray(value)) value.forEach((inner, i) => visit(inner, `${at}/${i}`));
    else if (isObject(value)) for (const [key, inner] of Object.entries(value)) {
      if (key === "$ref" && inner === `#/definitions/${id}`) out.push(`${at}/${escape(key)}`);
      else visit(inner, `${at}/${escape(key)}`);
    }
  };
  visit(schema, pointer);
  return out;
};

/** The JSON Pointers of the values that name schema `id` of a scope ("" for the document, or a workflow node's path
 *  for its child's schemas): the workflow's `input.schemaId` and `output.schemaId`, a `$ref` from another of its
 *  schemas, and the `out` and `verify.out` of its nodes (a workflow node's `out` names its parent's schema). */
export function schemaUsers(doc: WorkflowDocument, id: string, scope = ""): string[] {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const { workflow, pointer } = scopeOf(before, entries, scope);
  const out: string[] = [];
  if (isObject(workflow.input) && workflow.input.schemaId === id) out.push(`${pointer}/input/schemaId`);
  if (isObject(workflow.output) && workflow.output.schemaId === id) out.push(`${pointer}/output/schemaId`);
  if (isObject(workflow.schemas)) for (const [name, schema] of Object.entries(workflow.schemas)) if (name !== id) out.push(...refsTo(schema, id, `${pointer}/schemas/${escape(name)}`));
  for (const entry of entries) {
    if (entry.scope !== scope) continue;
    if (entry.node.out === id) out.push(`${entry.path}/out`);
    if (isObject(entry.node.verify) && entry.node.verify.out === id) out.push(`${entry.path}/verify/out`);
  }
  return out;
}

/** Write `schema` (copied) as schema `id` of a scope ("" for the document, or a workflow node's path for its child), in
 *  its place when it exists; `undefined` removes it, unless something still names it (`schemaUsers`). */
export function setSchema(doc: WorkflowDocument, id: string, schema: Record<string, unknown> | undefined, scope = ""): EditResult {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const { workflow, keys } = scopeOf(before, entries, scope);
  if (typeof id !== "string" || !id.trim() || id === "__proto__") throw new EditError("NAME_INVALID", scope, `a schema id is a non-empty name other than "__proto__": ${JSON.stringify(id)}`);
  const schemas = isObject(workflow.schemas) ? workflow.schemas : undefined;
  const draft = new Draft();
  if (schema === undefined) {
    if (!schemas || !Object.hasOwn(schemas, id)) throw new EditError("SCHEMA_NOT_FOUND", scope, `${scope || "the document"} has no schema "${id}"`);
    const users = schemaUsers(before, id, scope);
    if (users.length) throw new EditError("SCHEMA_IN_USE", scope, `schema "${id}" is named by ${users.join(", ")}`, users);
    return finish(draft, before, draft.update(before, [...keys, "schemas", id], () => DELETE));
  }
  if (!isObject(schema)) throw new EditError("SCHEMA_INVALID", scope, `a schema is a JSON object: ${JSON.stringify(schema)}`);
  if (!schemas) return finish(draft, before, draft.update(before, [...keys, "schemas"], () => ({ [id]: clone(schema) })));
  return finish(draft, before, draft.update(before, [...keys, "schemas", id], () => clone(schema)));
}

/** Write the document's own `input` or `output` (copied): `{ schemaId }`, naming one of its schemas, and for the output
 *  an optional `path`, the state path its value is read from when the run ends. `undefined` removes the input; a workflow
 *  always has its output. Whether the schema exists and something sets the path is the validator's call. */
export function setWorkflowField(doc: WorkflowDocument, field: "input" | "output", value: Record<string, unknown> | undefined): EditResult {
  const before = documentOf(doc);
  if (field !== "input" && field !== "output") throw new EditError("FIELD_INVALID", "", `a workflow's own field edited here is input or output: ${JSON.stringify(field)}`);
  const draft = new Draft();
  if (value === undefined) {
    if (field === "output") throw new EditError("FIELD_INVALID", "/output", "a workflow needs its output");
    return finish(draft, before, draft.update(before, ["input"], () => DELETE));
  }
  if (!isObject(value) || typeof value.schemaId !== "string" || !value.schemaId.trim()) throw new EditError("FIELD_INVALID", `/${field}`, `a workflow's ${field} names a schema: ${JSON.stringify(value)}`);
  if (field === "output" && value.path !== undefined && typeof value.path !== "string") throw new EditError("FIELD_INVALID", "/output", `the output's path is a state path: ${JSON.stringify(value.path)}`);
  return finish(draft, before, draft.update(before, [field], () => clone(value)));
}

/** A name a node may read, and what gives it: the path of the node that writes it, "input" (the workflow's input, or a
 *  child's), or "engine" (a map body's `item` and `item_index`). */
export type NameInScope = { name: string; from: string };

/** The engine-owned keys a node writes beside `key`: a judge's, a pick's or a judged route's answers under
 *  `<as>$answers`, and a verified node's verdict under `<key>$verify`. */
const sidecarsOf = (node: Json, key: string): string[] => [
  ...(key === node.as && (node.node === "judge" || node.node === "pick" || (node.node === "route" && !isByValue(node))) ? [`${key}$answers`] : []),
  ...(node.verify !== undefined && key !== node.failedAs ? [`${key}$verify`] : []),
];
/** Whether the node sits in a map's body, in its own scope: it reads that map's `item` and `item_index`. */
const inMapBody = (entries: Entry[], target: Entry): boolean => {
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  for (let at = target; ;) {
    const parent = byPath.get(at.parentPath);
    if (!parent || parent.scope !== target.scope) return false;
    if (parent.node.node === "map" && at.slot === "body") return true;
    at = parent;
  }
};

/** Whether a path can read the state key `name`: a path splits at each `.`, so it never names a key that holds one. */
const readable = (name: string): boolean => !name.includes(".");

/** The names the node at `path` may read, each with what gives it, by the scope rules rename carries a key along: its
 *  workflow's input keys, a map body's `item` and `item_index`, and the keys (with their `<key>$answers` and
 *  `<key>$verify`) of each node whose write it runs after and sees. With `field`, the names that one field of the node
 *  reads, where it sees more than the rest: a map's `resultPath` its body's keys and item, a loop's `until` its body's
 *  keys, `verify` the node's own `as` and `submission`, a pick's or sift's `describe` its own `item` and `item_index`,
 *  and a workflow node's `workflow` (its child's `output.path`) the child's state. */
export function namesInScope(doc: WorkflowDocument, path: string, field?: string): NameInScope[] {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const target = find(entries, path);
  const child = field === "workflow" && target.node.node === "workflow";
  const out: NameInScope[] = [];
  const seen = new Set<string>();
  const add = (name: string, from: string): void => { const key = JSON.stringify([name, from]); if (readable(name) && !seen.has(key)) { seen.add(key); out.push({ name, from }); } };
  for (const key of inputKeys(before, entries, child ? target.path : target.scope)) add(key, "input");
  // A map's body, and its resultPath, read the item; so does a pick's or sift's describe, its own candidate. A verifier
  // reads the node's result as `submission` too.
  const item = inMapBody(entries, target) || (field === "resultPath" && target.node.node === "map") || (field === "describe" && (target.node.node === "pick" || target.node.node === "sift"));
  if (!child && item) for (const key of OWN_ITEM) add(key, "engine");
  if (field === "verify" && target.node.verify !== undefined) add("submission", "engine");
  const modes: ReadMode[] = child ? ["childOutput"] : ["own", ...(field === "resultPath" || field === "until" || field === "verify" ? [field as ReadMode] : [])];
  const reads = (readers: { entry: Entry; mode: ReadMode }[]): boolean => readers.some(({ entry, mode }) => entry === target && modes.includes(mode));
  for (const writer of entries) {
    const keys = keysRead(writer.node);
    if (!keys.length) continue;
    // A key a node writes reaches its readers. Its own `as` also reaches a route's branches, which run after the route
    // wrote its choice and answers, and the node's verifier, which runs before its verdict is written.
    if (reads(readersOf(entries, writer).readers)) { for (const key of keys) for (const name of [key, ...sidecarsOf(writer.node, key)]) add(name, writer.path); }
    else if (typeof writer.node.as === "string" && reads(readersOf(entries, writer, true).readers)) for (const name of [writer.node.as, ...(writer.node.node === "route" ? sidecarsOf(writer.node, writer.node.as) : [])]) add(name, writer.path);
  }
  return out;
}

/** The names the document's `output.path` may read, each with what gives it, as namesInScope gives a node's: its input
 *  keys, and the keys (with their `<key>$answers` and `<key>$verify`) of each node whose write is in the state when the
 *  run ends, which no key written in a map's body or a child workflow is. A terminal's fixed key is one: a report's, or
 *  a prose artifact's (which runs as a report), `report_markdown`, and a file artifact's `artifact`. */
export function outputNames(doc: WorkflowDocument): NameInScope[] {
  const before = documentOf(doc);
  const entries = entriesOf(before);
  const out: NameInScope[] = [];
  const seen = new Set<string>();
  const add = (name: string, from: string): void => { const key = JSON.stringify([name, from]); if (readable(name) && !seen.has(key)) { seen.add(key); out.push({ name, from }); } };
  for (const key of inputKeys(before, entries, "")) add(key, "input");
  const terminalKeys = (node: Json): string[] => node.node === "report" || (node.node === "artifact" && (PROSE_ARTIFACT_TYPES as readonly unknown[]).includes(node.type)) ? ["report_markdown"] : node.node === "artifact" ? ["artifact"] : [];
  for (const writer of entries) {
    const names = [...keysRead(writer.node).flatMap((key) => [key, ...sidecarsOf(writer.node, key)]), ...terminalKeys(writer.node)];
    if (names.length && readersOf(entries, writer).output) for (const name of names) add(name, writer.path);
  }
  return out;
}

/** A reference a node makes: the JSON Pointer of the value it sits in, the name it reads (the head of its path), and
 *  `optional` for a whole-string placeholder marked `?` (`"{plan?}"`), which the engine fills with null while unset. */
export type NodeRead = { pointer: string; name: string; optional?: true };

/** Each `{placeholder}` and state path the node at `path` reads, in its fields' order: the references rename carries,
 *  found by the same walk. A workflow node's include its child's `output.path`, which reads the child's state. */
export function readsOf(doc: WorkflowDocument, path: string): NodeRead[] {
  const before = documentOf(doc);
  const entry = find(entriesOf(before), path);
  const out: NodeRead[] = [];
  const collect: Rename = (head, at, optional) => { out.push({ pointer: `${path}${at}`, name: head, ...(optional ? { optional: true as const } : {}) }); return head; };
  renameReads(entry.node, "own", collect);
  if (entry.node.node === "workflow") renameReads(entry.node, "childOutput", collect);
  return out;
}

/** The `{placeholder` open at `offset` in `text`: the index of its `{` and the name typed after it up to the cursor, by
 *  the placeholder grammar (letters, digits, "_", "." and "$"; a reference may start with `state.`). Undefined when no
 *  placeholder's name holds the cursor. The placeholder may already be closed after it. */
export function openPlaceholderAt(text: string, offset: number): { start: number; prefix: string } | undefined {
  if (typeof text !== "string" || !Number.isInteger(offset) || offset < 0 || offset > text.length) return undefined;
  let start = offset;
  while (start > 0 && /[A-Za-z0-9_.$]/.test(text[start - 1])) start -= 1;
  if (start === 0 || text[start - 1] !== "{") return undefined;
  return { start: start - 1, prefix: text.slice(start, offset) };
}

/** `base`, or its stem (`base` without a `_<n>` ending) with the smallest `_<n>` from 2, so that no label, key,
 *  reference, input key or word of code of any scope of the document holds it (a child workflow's that holds no node
 *  yet among them), nor an engine key or a name `Object.prototype` has. `base` is a state key name. */
export function freshName(doc: WorkflowDocument, base: string): string {
  const before = documentOf(doc);
  if (typeof base !== "string" || !KEY_NAME.test(base)) throw new EditError("NAME_INVALID", "", `a name takes letters, digits and "_" only: ${JSON.stringify(base)}`);
  const entries = entriesOf(before);
  const used = new Set<string>();
  // Each workflow node's path is a scope, its child's first node not yet inserted included: that node is named here.
  const scopes = ["", ...entries.filter((entry) => entry.node.node === "workflow").map((entry) => entry.path)];
  for (const scope of scopes) for (const name of namesUsed(before, entries, scope)) used.add(name);
  // `base` itself when free, numbered or not, and no reserved name (vocabulary.ts isPrototypeName, the validator's rule);
  // `fresh` alone numbers a numbered base from its stem even when it is free.
  if (!used.has(base) && !RESERVED_KEYS.has(base) && !isPrototypeName(base)) return base;
  return fresh(base, used);
}

/** The smallest node of `kind` for `doc`: its required fields in the schema's order, a fresh name as its label (and its
 *  `as`, where it needs one), and each other field's placeholder. A container is made by wrapping nodes that exist. */
export function placeholderNode(doc: WorkflowDocument, kind: string): WorkflowNodeJson {
  if (typeof kind !== "string" || !KINDS.has(kind)) throw new EditError("NODE_INVALID", "", `no node kind "${String(kind)}"`);
  if (SLOT_FIELDS[kind]) throw new EditError("NODE_INVALID", "", `a ${kind} holds nodes; wrap makes one of nodes that exist`);
  const name = freshName(doc, kind);
  const node: Json = {};
  for (const field of requiredFields({ node: kind })) node[field] = field === "node" ? kind : field === "label" || field === "as" ? name : placeholder(field);
  return node;
}
