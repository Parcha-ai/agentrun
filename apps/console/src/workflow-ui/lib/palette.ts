// The node kinds the canvas inserts, from the DSL's vocabulary, and the smallest node of each: the fields its schema
// requires and nothing else, each a placeholder the server's validator flags until someone fills it in. Containers are
// not in the palette: a chain, map, loop, route or parallel is made by wrapping nodes that exist (a child workflow is
// written in the text).
import { requiredFields, type WorkflowNodeJson } from "@dsl/edit";
import { GENERATIVE_NODE_KINDS, JUDGMENT_NODE_KINDS, WORKFLOW_NODE_KINDS } from "@dsl/vocabulary";

const CONTAINERS: ReadonlySet<string> = new Set(["chain", "map", "parallel", "loop", "route", "workflow"]);
const leaves = (kinds: readonly string[]) => kinds.filter((kind) => !CONTAINERS.has(kind));

/** The palette's kinds in the vocabulary's groups: the ones a model writes, the ones a judge decides, the rest. */
export const PALETTE: { group: string; kinds: string[] }[] = [
  { group: "Generative", kinds: leaves(GENERATIVE_NODE_KINDS) },
  { group: "Judgment", kinds: leaves(JUDGMENT_NODE_KINDS) },
  { group: "Other", kinds: leaves(WORKFLOW_NODE_KINDS).filter((kind) => !(GENERATIVE_NODE_KINDS as readonly string[]).includes(kind) && !(JUDGMENT_NODE_KINDS as readonly string[]).includes(kind)) },
];

/** The palette with only the kinds `allowed` names (the kinds the host's server runs), its empty groups left out. */
export const paletteOf = (allowed?: readonly string[]) =>
  PALETTE.map((g) => ({ ...g, kinds: allowed ? g.kinds.filter((kind) => allowed.includes(kind)) : g.kinds })).filter((g) => g.kinds.length);

/** Each required field's placeholder: an empty text, an empty state map, a predicate with no name, a deadline of 0
 *  seconds. Each is one the validator refuses, so the node shows as a problem until it is filled in. */
const PLACEHOLDER: Record<string, unknown> = {
  instructions: "", code: "", out: "", type: "", itemsPath: "", describe: "", kind: "", stage: "", summary: "", via: "",
  state: {}, when: { predicate: "" }, deadline_s: 0,
};

/** Every label and state key the document names, so a new node's name is fresh. */
function namesIn(value: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const inner of value) namesIn(inner, into);
  else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      if ((key === "label" || key === "as" || key === "failedAs") && typeof inner === "string") into.add(inner);
      else namesIn(inner, into);
    }
  }
  return into;
}

/** `<base>_<n>`, the first one the document does not name. */
export function freshName(base: string, taken: ReadonlySet<string>): string {
  for (let n = 1; ; n++) if (!taken.has(`${base}_${n}`)) return `${base}_${n}`;
}

/** The smallest node of `kind` for `doc`: its required fields in the schema's order, a fresh label (also its state key
 *  where it writes one), and a placeholder in every other field. */
export function minimalNode(kind: string, doc: unknown): WorkflowNodeJson {
  const name = freshName(kind, namesIn(doc));
  const node: WorkflowNodeJson = {};
  for (const field of requiredFields({ node: kind })) {
    if (field === "node") node.node = kind;
    else if (field === "label" || field === "as") node[field] = name;
    else if (field in PLACEHOLDER) node[field] = structuredClone(PLACEHOLDER[field]);
    else throw new Error(`the palette has no placeholder for a ${kind} node's "${field}"`);
  }
  return node;
}

/** A route's next branch name: `branch_<n>`, the first its branches do not have. */
export const freshBranch = (route: unknown) => {
  const branches = route && typeof route === "object" ? (route as { branches?: unknown }).branches : undefined;
  return freshName("branch", new Set(branches && typeof branches === "object" ? Object.keys(branches) : []));
};
