import { graphNodeOf } from "@dsl/graph";
import { Brain, Wrench } from "lucide-react";
import { useEffect, useState } from "react";
import type { TimelinePage } from "@/lib/v2";
import type { RunGraph } from "@/workflow-ui/lib/runGraph";

/** One thing a live run waits on now: a model request sent and not answered, or a tool call not returned (the timeline
 *  page's `in_flight`). */
export type InFlightItem = NonNullable<TimelinePage["in_flight"]>[number];

/** A workflow decision in flight by where the run asks it (its `execution_path`): its node's label, the map item it is
 *  asked for, if any, and `done` when the graph already reads that place done. Undefined: the run's graph does not say. */
export type DecisionAt = (executionPath: string) => { label: string; item?: number; done?: true } | undefined;

/** Where a workflow run asks its decisions, as its graph (GET /v2/runs/{id}/graph) draws them: the node the DSL resolves
 *  the path to, and the innermost map item on the way. Done as the graph's own cells read it: the node (done only once
 *  each item and iteration of it is), or a map item cell the path is inside, by the cell's path (cells are drawn for an
 *  outer map's items alone). None before the graph is read; never done when its node states are withheld. */
export function decisionIn(graph: RunGraph | null | undefined): DecisionAt | undefined {
  if (!graph?.graph?.nodes) return undefined;
  const runs: RunGraph["nodes"] = typeof graph.nodes === "object" && graph.nodes !== null ? graph.nodes : {};
  const doneCells = Object.values(runs).flatMap((run) => (run?.items ?? []).filter((cell) => cell.status === "done").map((cell) => cell.executionPath));
  return (executionPath) => {
    const at = graphNodeOf(graph.graph, executionPath);
    const node = at && graph.graph.nodes.find((n) => n.path === at.path);
    if (!at || !node) return undefined;
    const item = at.at.filter((step) => step.kind === "item").at(-1);
    const done = runs[node.path]?.status === "done" || doneCells.some((cell) => executionPath === cell || executionPath.startsWith(`${cell}/`));
    return { label: node.label, ...(item ? { item: item.index } : {}), ...(done ? { done: true as const } : {}) };
  };
}

/** How long since `iso`, as a clock reads it: 0:07, 2:13, 1:04:09. Null for no start. */
export function elapsed(iso: string | null, now: number): string | null {
  const at = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(at)) return null;
  const s = Math.max(0, Math.floor((now - at) / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

/** A workflow decision's request: its booking names no model, so the server names it `decision`. */
const DECISION = "decision";

/** What an item is, in words: a model request is its model thinking (a tool's own, "for" that tool); a workflow decision is
 *  its node deciding (for its map item), as the run's graph names the place it is asked (`decisionAt`), else "a decision";
 *  a tool call is its tool. */
export function inFlightWords(f: InFlightItem, decisionAt?: DecisionAt): string {
  if (f.kind !== "model") return f.name;
  if (f.execution_path === undefined && f.name !== DECISION) return `${f.name} thinking${f.for_tool ? ` for ${f.for_tool}` : ""}`;
  const at = f.execution_path === undefined ? undefined : decisionAt?.(f.execution_path);
  return at ? `${at.label} deciding${at.item === undefined ? "" : ` item ${at.item + 1}`}` : "a decision";
}

/** A run's requests in flight, each with how long it has waited, the clock ticking each second: what a run waits on is
 *  on its page while it waits (a local model reading a long prompt, a slow web fetch), not only once it answers. Nothing
 *  when it waits on nothing. */
export function InFlight({ items: listed, decisionAt, now: given }: { items: readonly InFlightItem[]; decisionAt?: DecisionAt; now?: number }) {
  // The page and the graph are read on their own clocks: a decision whose place the graph already reads done was
  // answered, and leaves with the render that draws its cell done, not one page read later.
  const items = listed.filter((f) => !(f.kind === "model" && f.execution_path !== undefined && decisionAt?.(f.execution_path)?.done));
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    if (!items.length || given !== undefined) return;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [items.length, given]);
  if (!items.length) return null;
  const now = given ?? tick;
  return (
    <section aria-label="Waiting on" className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b px-5 py-2 text-small md:px-8" data-in-flight>
      <span className="caps text-label text-muted-foreground">Waiting on</span>
      {items.map((f, i) => {
        const Icon = f.kind === "model" ? Brain : Wrench;
        const since = elapsed(f.started_at, now);
        return (
          <span key={`${f.kind}:${f.tool_use_id ?? f.execution_path ?? f.name}:${i}`} className="inline-flex items-center gap-1.5 font-mono" data-in-flight-item={f.kind}
            title={f.input_tokens_max ? `Sent with up to ${f.input_tokens_max.toLocaleString("en-US")} tokens of input` : undefined}>
            <Icon className="size-3.5 shrink-0 text-primary-text motion-safe:animate-pulse" aria-hidden />
            <span>{inFlightWords(f, decisionAt)}</span>
            {since && <span className="text-muted-foreground">· {since}</span>}
          </span>
        );
      })}
    </section>
  );
}
