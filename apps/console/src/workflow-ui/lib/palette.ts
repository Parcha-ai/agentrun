// The node kinds the canvas inserts, from the DSL's vocabulary. Each is inserted as @dsl/edit's `placeholderNode`: the
// fields its schema requires and nothing else, each a placeholder the server's validator flags until someone fills it
// in, under a name `freshName` finds free. Containers are not in the palette: a chain, map, loop, route or parallel is
// made by wrapping nodes that exist (a child workflow is written in the text).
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

/** A route's next branch name: `branch_<n>`, the first its branches do not have. */
export const freshBranch = (route: unknown) => {
  const branches = route && typeof route === "object" ? (route as { branches?: unknown }).branches : undefined;
  const taken = new Set(branches && typeof branches === "object" ? Object.keys(branches) : []);
  for (let n = 1; ; n++) if (!taken.has(`branch_${n}`)) return `branch_${n}`;
};
