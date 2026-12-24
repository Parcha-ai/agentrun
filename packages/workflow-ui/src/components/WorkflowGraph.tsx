import { useLabels, type WorkflowLabels } from "../labels";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { drawWorkflowGraph, legendOf, type GraphInput, type GraphLayout, type GraphMarks, hitOf } from "../lib/wfGraph";

const PULSE_MS = 1600;

/** What an editor draws over the graph: given where the drawing put each node, in the drawing's units, and the scale
 *  the drawing is shown at (a unit is `scale` pixels). */
export type GraphOverlay = (layout: GraphLayout, scale: number) => ReactNode;

/** The workflow graph as an SVG: drawn again only when the graph or its marks change, with every pulse on the wall
 *  clock's phase, so a redraw on a poll never restarts a working node's pulse. A click names a node or a map item. */
export function WorkflowGraph({ graph, marks, onSelect, className, labels, label, minScale = 0.8, maxScale = 1.3, roomy = false, overlay }: {
  graph: GraphInput | null | undefined;
  marks?: GraphMarks;
  onSelect?: (hit: { path: string; item: number | null }) => void;
  className?: string;
  labels?: WorkflowLabels;
  label?: string;
  /** The drawing is scaled to its container's width within these bounds; past them the container scrolls. */
  minScale?: number;
  maxScale?: number;
  /** Room between the nodes for controls drawn over them (an editor's insert points). */
  roomy?: boolean;
  /** Drawn over the graph, in a box of the drawing's size: an editor's controls. */
  overlay?: GraphOverlay;
}) {
  const words = useLabels(labels);
  const svg = useRef<SVGSVGElement>(null);
  const frame = useRef<HTMLDivElement>(null);
  const [drawn, setDrawn] = useState<GraphLayout | null>(null);
  const [room, setRoom] = useState(0);
  const key = useMemo(() => JSON.stringify([graph?.nodes ?? null, marks ?? null, roomy]), [graph, marks, roomy]);
  // With an overlay the drawing sits in a frame of its own: a new element, drawn into afresh.
  const framed = !!overlay;
  useEffect(() => {
    if (!svg.current) return;
    setDrawn(drawWorkflowGraph(svg.current, graph, marks, { roomy, words }));
    // The drawing's own least width is for an svg the stylesheet sizes. This one is sized here, at its scale: a least
    // width past that would stretch it out of its height's shape, and the drawing inside off the controls over it.
    svg.current.style.minWidth = "0px";
    svg.current.style.setProperty("--wf-phase", `-${Date.now() % PULSE_MS}ms`);
  }, [key, framed, words]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    // The width the drawing has to fit: its container's, past the overlay's frame when there is one.
    const box = (framed ? frame.current : svg.current)?.parentElement;
    if (!box || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([e]) => setRoom(e.contentRect.width));
    ro.observe(box);
    return () => ro.disconnect();
  }, [framed]);
  const natural = drawn ?? { w: 0, h: 0 };
  const scale = natural.w && room ? Math.min(maxScale, Math.max(minScale, room / natural.w)) : 1;
  const drawing = (
    <svg ref={svg} role="img" aria-label={label ?? words.graphLabel} className={cn("wf select-none", className)}
      style={natural.w ? { width: natural.w * scale, height: natural.h * scale, maxWidth: "none", minWidth: 0 } : undefined}
      onClick={(e) => { const hit = hitOf(e.target); if (hit && onSelect) onSelect(hit); }} />
  );
  if (!overlay) return drawing;
  return (
    <div ref={frame} className="relative mx-auto" style={natural.w ? { width: natural.w * scale, height: natural.h * scale } : undefined}>
      {drawing}
      {drawn && drawn.w > 0 && overlay(drawn, scale)}
    </div>
  );
}

const swatches = [
  ["jev", "wf-jev"], ["parallel", "wf-parallel"], ["openrouter", "wf-openrouter"],
  ["tool", "wf-tool"], ["code", "muted-foreground"], ["agent", "primary"],
  ["control", "foreground"], ["exit", "wf-exit"],
] as const;
const markers = [
  ["done", "border-success bg-success/40"], ["working", "border-primary bg-primary/20"],
  ["held", "border-dashed border-warning"], ["review", "border-warning bg-warning/60"],
  ["failed", "border-destructive bg-destructive/60"], ["pending", "border-dashed border-border-strong"],
  ["stopped", "border-muted-foreground"], ["escalated", "border-wf-exit"], ["not-run", "border-dashed border-border"],
] as const;

/** Pass the same graph and marks as the drawing. A single kind needs no colour key. */
export function GraphLegend({ graph, marks, run = false, labels, className }: {
  graph?: GraphInput | null; marks?: GraphMarks; run?: boolean; labels?: WorkflowLabels; className?: string;
}) {
  const words = useLabels(labels);
  const { kinds, states } = useMemo(() => legendOf(graph, marks), [graph, marks]);
  const who = kinds.size > 1 ? swatches.filter(([kind]) => kinds.has(kind)) : [];
  const shown = run ? markers.filter(([state]) => states.has(state)) : [];
  if (!who.length && !shown.length) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono text-label text-muted-foreground", className)}>
      {who.map(([kind, token]) => <span key={kind} className="inline-flex items-center gap-1.5"><span className="inline-block size-2" style={{ background: `hsl(var(--${token}))` }} />{words[kind === "exit" ? "escalate" : kind]}</span>)}
      {who.length > 0 && shown.length > 0 && <span className="h-3 border-l" aria-hidden />}
      {shown.map(([state, style]) => <span key={state} className="inline-flex items-center gap-1.5"><span className={cn("inline-block size-2.5 border", style)} />{words[state === "not-run" ? "notRun" : state]}</span>)}
    </div>
  );
}
