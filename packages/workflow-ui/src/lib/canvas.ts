// What the canvas offers on a workflow, worked out from the document alone: where a node can go (the insert points),
// what can be done to a node (its menu's actions, each one of the DSL's pure edits), the node each issue is drawn on,
// and the text an edit's document is written as. Whether an action is allowed is never judged here: the canvas runs the
// edit and shows the refusal the DSL gives (`tryEdit`).
import { addBranch, duplicate, EditError, type EditResult, locate, move, remove, removeBranch, type Slot, unwrap, wrap, type WorkflowDocument, type WrapKind } from "@dsl/edit";

type GraphNode = { path: string; kind: string; label?: string };

/** A place a node can go: `index` in `slot` of the node at `parentPath` ("" and "root" for the document's root), as
 *  insert and move count it. It is drawn `before` or `after` the node at `at`, or `in` it (an empty container). */
export type InsertPoint = { key: string; parentPath: string; slot: Slot; index: number; at: string; where: "before" | "after" | "in" };

const EMPTY_SLOT: Record<string, Slot> = { chain: "steps", map: "body", loop: "body", parallel: "branches", workflow: "workflow/root" };

/** The insert points of `doc`, in its order: before each step of a chain and after its last, before and after a node
 *  alone in its slot (a body, a route branch, the root: the two become a chain), and in a container with no children.
 *  A parallel's branches take a new one from its node's menu, not from a point. */
export function insertPoints(doc: WorkflowDocument, nodes: GraphNode[]): InsertPoint[] {
  const paths = new Set(nodes.map((n) => n.path));
  const out: InsertPoint[] = [];
  const add = (parentPath: string, slot: Slot, index: number, at: string, where: InsertPoint["where"]) =>
    out.push({ key: `${where} ${at}`, parentPath, slot, index, at, where });
  for (const { path, kind } of nodes) {
    const at = locate(doc, path);
    const hasChildren = nodes.some((n) => n.path.startsWith(`${path}/`));
    // A chain alone in its slot is drawn as its steps, and its steps carry the points.
    const alone = at && at.slot !== "steps" && at.slot !== "branches" && !(kind === "chain" && hasChildren);
    if (at?.slot === "steps") add(at.parentPath, at.slot, at.index, path, "before");
    else if (alone) add(at.parentPath, at.slot, 0, path, "before");
    const empty = EMPTY_SLOT[kind];
    if (empty && !hasChildren) add(path, empty, 0, path, "in");
    if (at?.slot === "steps") { if (!paths.has(`${at.parentPath}/steps/${at.index + 1}`)) add(at.parentPath, at.slot, at.index + 1, path, "after"); }
    else if (alone) add(at.parentPath, at.slot, 1, path, "after");
  }
  return out;
}

/** Whether `point` is a place the node at `path` can move to: not inside itself, and not where it is now. */
export function movesTo(doc: WorkflowDocument, path: string, point: InsertPoint): boolean {
  if (point.parentPath === path || point.parentPath.startsWith(`${path}/`) || point.at === path) return false;
  const at = locate(doc, path);
  return !(at && at.parentPath === point.parentPath && at.slot === point.slot && (point.index === at.index || point.index === at.index + 1));
}

/** The workflow a node belongs to, by its path: "" for the document's own, else the child workflow's (`<invocation>/workflow`). */
const ownerOf = (path: string) => { const at = path.lastIndexOf("/workflow/root"); return at < 0 ? "" : path.slice(0, at + "/workflow".length); };

/** Each issue on the deepest node whose path is the issue's or holds it, by whole segments. An issue in a schema
 *  (`/schemas/<id>`, as the DSL puts a question schema's issue, or a child workflow's `<invocation>/workflow/schemas/<id>`)
 *  is on each node of that workflow in `doc` whose `out` or `verify.out` is that schema, when one is. An issue about the
 *  document itself, or about no node, is on none. */
export function issueMarks(issues: { path: string; message: string; severity: "error" | "warning" }[], paths: string[], doc?: unknown) {
  const marks: Record<string, { severity: "error" | "warning"; messages: string[] }> = {};
  const usesSchema = (owner: string, id: string) => paths.filter((p) => { const n = ownerOf(p) === owner ? nodeAt(doc, p) : undefined; return n?.out === id || n?.verify?.out === id; });
  for (const issue of issues) {
    let best = "";
    for (const p of paths) if ((issue.path === p || issue.path.startsWith(`${p}/`)) && p.length > best.length) best = p;
    const schema = doc === undefined ? null : /^(|.*\/workflow)\/schemas\/([^/]+)/.exec(issue.path);
    const users = schema ? usesSchema(schema[1], schema[2].replace(/~1/g, "/").replace(/~0/g, "~")) : [];
    for (const path of users.length ? users : best ? [best] : []) {
      const mark = (marks[path] ??= { severity: issue.severity, messages: [] });
      mark.messages.push(issue.message);
      if (issue.severity === "error") mark.severity = "error";
    }
  }
  return marks;
}

/** An edit's document as the editor's text: JSON with two spaces, as the console writes a workflow. */
export const docText = (doc: unknown) => JSON.stringify(doc, null, 2);

/** An edit, run: its result, or the DSL's refusal. Any other throw is a bug and is thrown on. */
export function tryEdit(doc: WorkflowDocument, run: (doc: WorkflowDocument) => EditResult): { result: EditResult } | { refused: EditError } {
  try {
    return { result: run(doc) };
  } catch (e) {
    if (e instanceof EditError) return { refused: e };
    throw e;
  }
}

/** Where the selection goes after an edit: to the node the edit added (an insert, a copy, a branch) when it `adds`,
 *  else to where the selected node moved, else, when it is gone, to where its first child went (an unwrap). Beside a
 *  node alone in its slot (a root, a body, a route's branch), the DSL also adds the chain it makes of the two, and moves
 *  the old node into it: that chain is not the node added. */
export function selectionAfter(result: EditResult, selected: string | null, adds = false): string | null {
  if (adds) {
    const made = (path: string) => [...result.moved].some(([from, to]) => to.startsWith(`${path}/`) && !from.startsWith(`${path}/`));
    return result.added.find((path) => !made(path)) ?? result.added[0] ?? selected;
  }
  if (!selected) return null;
  if (result.moved.has(selected)) return result.moved.get(selected)!;
  if (!result.removed.includes(selected)) return selected;
  for (const [from, to] of result.moved) if (from.startsWith(`${selected}/`)) return to;
  return null;
}

/** One action of a node's menu: a pure edit of the document. `hint`, when there is one, says in plain words what the
 *  action means for the run; the menu shows it beside the item on hover or focus. `adds`: the selection goes to the
 *  node it adds. */
export type NodeAction = { id: string; label: string; hint?: string; group: "edit" | "move" | "wrap" | "unwrap" | "branch" | "delete"; run: (doc: WorkflowDocument) => EditResult; adds?: boolean };

const WRAPS: WrapKind[] = ["chain", "map", "loop", "route", "parallel"];
const WRAP_HINTS: Record<Exclude<WrapKind, "parallel">, string> = {
  chain: "Puts it in a group of steps that run one after another.",
  map: "Runs it once for each item in a list, such as each uploaded document.",
  loop: "Runs it again until a check passes, up to a set number of times.",
  route: "Makes it one branch of a choice: a question or a value picks which branch runs.",
};

/** The actions the menu of `node` lists. Each is listed where the node's place and kind give it a meaning; whether the
 *  DSL takes it there is found by running it. Adding a branch takes a node from the palette, so it is not here. */
export function nodeActions(doc: WorkflowDocument, node: GraphNode): NodeAction[] {
  const { path, kind } = node;
  const at = locate(doc, path);
  const out: NodeAction[] = [{ id: "duplicate", label: "Duplicate", hint: "Adds a copy right after it.", group: "edit", run: (d) => duplicate(d, path), adds: true }];
  if (at && (at.slot === "steps" || at.slot === "branches")) {
    const [back, on] = at.slot === "steps" ? ["Move up", "Move down"] : ["Move left", "Move right"];
    const siblings = nodeAt(doc, at.parentPath)?.[at.slot];
    if (at.index > 0) out.push({ id: "back", label: back, group: "move", run: (d) => move(d, path, at.parentPath, at.slot, at.index - 1) });
    if (Array.isArray(siblings) && at.index + 1 < siblings.length) out.push({ id: "on", label: on, group: "move", run: (d) => move(d, path, at.parentPath, at.slot, at.index + 2) });
  }
  // A parallel takes two nodes or more: a step and the one after it, when there is one.
  const steps = at?.slot === "steps" ? nodeAt(doc, at.parentPath)?.steps : undefined;
  const next = at && Array.isArray(steps) && at.index + 1 < steps.length ? `${at.parentPath}/steps/${at.index + 1}` : null;
  for (const w of WRAPS) {
    if (w === "parallel" && next) out.push({ id: "wrap-parallel-next", label: "Wrap in parallel with the next step", hint: "Runs it and the next step side by side, each from the same starting point.", group: "wrap", run: (d) => wrap(d, [path, next], "parallel") });
    else if (w === "parallel") out.push({ id: "wrap-parallel", label: "Wrap in parallel", hint: "Runs it side by side with other steps; a parallel takes two or more.", group: "wrap", run: (d) => wrap(d, [path], w) });
    else out.push({ id: `wrap-${w}`, label: `Wrap in ${w}`, hint: WRAP_HINTS[w], group: "wrap", run: (d) => wrap(d, [path], w) });
  }
  const self = nodeAt(doc, path);
  if (kind === "route") {
    for (const name of Object.keys(objectOf(self?.branches))) out.push({ id: `unwrap-${name}`, label: `Unwrap, keeping ${name}`, hint: `Removes the choice; only the ${name} branch's steps stay, in its place.`, group: "unwrap", run: (d) => unwrap(d, path, name) });
  } else if (["chain", "map", "loop", "parallel"].includes(kind)) {
    out.push({ id: "unwrap", label: "Unwrap", hint: `Removes the ${kind} and keeps its steps, which then run once in its place.`, group: "unwrap", run: (d) => unwrap(d, path) });
  }
  if (kind === "route") {
    for (const name of Object.keys(objectOf(self?.branches))) out.push({ id: `drop-${name}`, label: `Remove branch ${name}`, hint: "Deletes this branch and its steps.", group: "branch", run: (d) => removeBranch(d, path, name) });
  } else if (kind === "parallel" && Array.isArray(self?.branches)) {
    self.branches.forEach((b: unknown, i: number) => {
      const label = objectOf(b).label;
      out.push({ id: `drop-${i}`, label: `Remove branch ${i + 1}${typeof label === "string" ? ` (${label})` : ""}`, hint: "Deletes this branch and its steps.", group: "branch", run: (d) => removeBranch(d, path, i) });
    });
  }
  out.push({ id: "delete", label: "Delete", hint: "Removes it, and every step inside it.", group: "delete", run: (d) => remove(d, path) });
  return out;
}

/** Add `node` as a branch of the parallel or route at `path`; a route's is named `name`. */
export const branchAdder = (path: string, name?: string) => (node: Record<string, unknown>) => (d: WorkflowDocument) => addBranch(d, path, node, name);

const objectOf = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});

/** The node at a graph path, read from the document. */
export function nodeAt(doc: unknown, path: string): Record<string, any> | undefined {
  let at: unknown = doc;
  for (const part of path.split("/").slice(1)) {
    if (at === null || typeof at !== "object") return undefined;
    at = (at as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return at && typeof at === "object" ? at as Record<string, any> : undefined;
}
