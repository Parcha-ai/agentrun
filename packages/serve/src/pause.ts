// A workflow run's node log, as the graph reads it.
//
// Node log: one line per node start and end and per call's start and end with its input and output (the runner's
// KINDS.nodeEffect entries), so GET /v2/runs/{id}/graph shows timings and call I/O while the run goes.

/** One line of the node log (the runner's KINDS.nodeEffect entries). `path` is the execution path; `item` the map item's
 *  index, null outside a map. A call's (or code node's) end is `done`, `failed` when it failed on its own (a call past its
 *  deadline_s too), or `stopped` when its run or a sibling's failure cut it before it answered (runner/workflow-spec.ts
 *  runEffectOf, runner/code-wasm.ts). A run logged before `stopped` existed logs a cut call `failed`. */
export type NodeLine =
  | { t: "node.start" | "node.end"; path: string; kind: string; at: string; status?: string; duration_ms?: number; error?: string }
  | { t: "effect.start"; path: string | null; item: number | null; tool: string; label: string; input: unknown; at: string }
  | { t: "effect.end"; path: string | null; item: number | null; tool: string; label: string; status: "done" | "failed" | "stopped"; output?: unknown; error?: string; error_truncated?: boolean; at: string };

/** The llm calls the node log says answered, in order: a run's `llmRead` counts them, and its cost reads the rest. */
export const llmAnswers = (lines: readonly NodeLine[]) =>
  lines.filter((line): line is Extract<NodeLine, { t: "effect.end" }> => line.t === "effect.end" && line.tool === "llm" && line.status === "done");
