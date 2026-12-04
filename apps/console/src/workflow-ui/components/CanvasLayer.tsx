import { insert, move, type WorkflowDocument } from "@dsl/edit";
import { ArrowDownToLine, CircleAlert, MoreHorizontal, Plus, TriangleAlert } from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { Button } from "../ui/button";
import { branchAdder, type InsertPoint, insertPoints, movesTo, nodeActions, nodeAt, type NodeAction, tryEdit } from "../lib/canvas";
import { cn } from "../lib/cn";
import { freshBranch } from "../lib/palette";
import type { GraphLayout } from "../lib/wfGraph";
import { NodePalette, panelClass, panelKeys, type Run } from "./NodePalette";

type GraphNode = { path: string; kind: string; label?: string };
/** An edit the canvas asks the editor for. `adds`: the selection goes to the node it adds. `subject`: the node the
 *  selection follows through the edit, when it is not the selected one (a node dragged without being selected). */
export type CanvasEdit = (run: Run, how?: { adds?: boolean; subject?: string }) => void;
export type IssueMarks = Record<string, { severity: "error" | "warning"; messages: string[] }>;

const nameOf = (n: GraphNode | undefined, path: string) => (n ? n.label ?? n.kind : path);
/** Half an insert point's side, in pixels; the points sit this far (in the drawing's units) off a node's box. */
const HALF = 10, ABOVE = 16, BELOW = 14;
const GROUPS: NodeAction["group"][] = ["edit", "move", "wrap", "unwrap", "branch", "delete"];
type Open = { palette: InsertPoint } | { menu: string } | { branch: string } | null;

/** The editing controls drawn over the workflow's graph: a button on each node's card that selects it and drags it, the
 *  insert points between and around the nodes, the selected node's menu, the palette an insert point opens, and a mark
 *  on each node with an issue. Every change is one of the DSL's pure edits, handed to `onEdit`. While a node is moved
 *  (dragged, or "Move to…" from its menu) the insert points are the places it can go. */
export function CanvasLayer({ layout, scale, doc, nodes, selected, onSelect, onEdit, issues, kinds }: {
  layout: GraphLayout;
  scale: number;
  doc: WorkflowDocument;
  nodes: GraphNode[];
  selected: string | null;
  onSelect: (path: string) => void;
  onEdit: CanvasEdit;
  issues: IssueMarks;
  kinds?: readonly string[];
}) {
  const [open, setOpen] = useState<Open>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const points = useMemo(() => insertPoints(doc, nodes), [doc, nodes]);
  const byPath = useMemo(() => new Map(nodes.map((n) => [n.path, n])), [nodes]);
  const px = (v: number) => v * scale;
  // A press outside the open panel closes it.
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!(e.target as Element | null)?.closest?.("[data-canvas-panel]")) setOpen(null); };
    document.addEventListener("pointerdown", close);
    return () => document.removeEventListener("pointerdown", close);
  }, [open]);
  const spot = (p: InsertPoint) => {
    const box = layout.boxes[p.at], card = layout.cards[p.at];
    if (!box) return null;
    const y = p.where === "before" ? box.y - ABOVE : p.where === "after" ? box.y + box.h + BELOW : card ? card.y + card.h : box.y + box.h;
    return { x: px(box.x + box.cx), y: px(y) };
  };
  const moveTo = (p: InsertPoint) => {
    const from = moving!;
    setMoving(null);
    onEdit((d) => move(d, from, p.parentPath, p.slot, p.index), { subject: from });
  };
  const edit: CanvasEdit = (run, how) => { setOpen(null); onEdit(run, how); };
  const sel = selected ? byPath.get(selected) : undefined;
  const selCard = selected ? layout.cards[selected] : undefined;
  const menuAt = selCard && { left: px(selCard.x + selCard.w) + 4, top: px(selCard.y) };

  return (
    <div className="pointer-events-none absolute inset-0" onKeyDown={(e) => {
      if (e.key !== "Escape" || (!open && !moving)) return;
      e.preventDefault();
      setOpen(null);
      setMoving(null);
    }}>
      {nodes.map((n) => {
        const c = layout.cards[n.path];
        if (!c) return null;
        const name = nameOf(n, n.path);
        return (
          <button key={n.path} type="button" data-node-path={n.path} data-node-label={name} aria-label={`${name} (${n.kind})`} aria-pressed={selected === n.path}
            draggable onClick={() => { setOpen(null); onSelect(n.path); }}
            onDragStart={(e) => { setOpen(null); setMoving(n.path); e.dataTransfer?.setData("text/plain", n.path); if (e.dataTransfer) e.dataTransfer.effectAllowed = "move"; }}
            onDragEnd={() => setMoving(null)}
            className="pointer-events-auto absolute cursor-grab bg-transparent hover:bg-foreground/5"
            style={{ left: px(c.x), top: px(c.y), width: px(c.w), height: px(c.h) }} />
        );
      })}
      {Object.entries(issues).map(([path, mark]) => {
        const c = layout.cards[path];
        if (!c) return null;
        const Icon = mark.severity === "error" ? CircleAlert : TriangleAlert;
        const n = mark.messages.length;
        return (
          <span key={path} role="img" data-issue-path={path} title={mark.messages.join("\n")}
            aria-label={`${n} ${mark.severity === "error" ? "problem" : "warning"}${n === 1 ? "" : "s"} on ${nameOf(byPath.get(path), path)}: ${mark.messages.join("; ")}`}
            className={cn("pointer-events-auto absolute flex size-4 items-center justify-center border bg-background", mark.severity === "error" ? "border-destructive text-destructive-text" : "border-warning text-warning-text")}
            style={{ left: px(c.x) - 8, top: px(c.y) - 8 }}>
            <Icon className="size-3" aria-hidden />
          </span>
        );
      })}
      {points.map((p) => {
        const at = spot(p);
        if (!at || (moving && !movesTo(doc, moving, p))) return null;
        const words = `${p.where === "in" ? "into" : p.where} ${nameOf(byPath.get(p.at), p.at)}`;
        const label = moving ? `Move ${nameOf(byPath.get(moving), moving)} ${words}` : `Insert ${words}`;
        return (
          <button key={p.key} type="button" aria-label={label} title={label} data-canvas-panel={open && "palette" in open && open.palette.key === p.key ? "" : undefined}
            onClick={() => (moving ? moveTo(p) : setOpen(open && "palette" in open && open.palette.key === p.key ? null : { palette: p }))}
            onDragOver={moving ? (e) => e.preventDefault() : undefined}
            onDrop={moving ? (e) => { e.preventDefault(); moveTo(p); } : undefined}
            className={cn("pointer-events-auto absolute flex size-5 items-center justify-center border bg-background hover:border-primary hover:text-primary-text",
              moving ? "border-primary text-primary-text" : "border-border-strong text-muted-foreground")}
            style={{ left: at.x - HALF, top: at.y - HALF }}>
            {moving ? <ArrowDownToLine className="size-3" aria-hidden /> : <Plus className="size-3" aria-hidden />}
          </button>
        );
      })}
      {sel && menuAt && !moving && (
        <Button type="button" size="xs" aria-label={`Actions for ${nameOf(sel, sel.path)}`} aria-haspopup="menu" aria-expanded={!!open && "menu" in open && open.menu === sel.path}
          data-canvas-panel="" className="pointer-events-auto absolute px-1.5" style={menuAt}
          onClick={() => setOpen(open && "menu" in open && open.menu === sel.path ? null : { menu: sel.path })}>
          <MoreHorizontal aria-hidden />
        </Button>
      )}
      {moving && (
        <div role="status" className="pointer-events-auto absolute left-1 top-1 flex items-center gap-2 border bg-background py-1 pl-2 pr-1 font-mono text-label shadow-float">
          Moving {nameOf(byPath.get(moving), moving)}: pick a place, or drop it on one.
          <Button type="button" variant="ghost" size="xs" onClick={() => setMoving(null)}>Cancel</Button>
        </div>
      )}
      {open && "palette" in open && (() => {
        const at = spot(open.palette);
        const p = open.palette;
        return at && <NodePalette doc={doc} kinds={kinds} className="absolute" style={{ left: at.x + HALF + 4, top: at.y - HALF }}
          place={(node) => (d) => insert(d, p.parentPath, p.slot, p.index, node)} onPick={(run) => edit(run, { adds: true })} onClose={() => setOpen(null)} />;
      })()}
      {open && "branch" in open && menuAt && (
        <NodePalette doc={doc} kinds={kinds} className="absolute" style={{ left: menuAt.left, top: menuAt.top + 32 }}
          place={(node) => branchAdder(open.branch, byPath.get(open.branch)?.kind === "route" ? freshBranch(nodeAt(doc, open.branch)) : undefined)(node)}
          onPick={(run) => edit(run, { adds: true })} onClose={() => setOpen(null)} />
      )}
      {open && "menu" in open && open.menu === sel?.path && menuAt && (
        <NodeMenu doc={doc} node={sel} style={{ left: menuAt.left, top: menuAt.top + 32 }} onClose={() => setOpen(null)}
          onRun={(a) => edit(a.run, { adds: a.adds })}
          onMoveTo={() => { setOpen(null); setMoving(sel.path); }}
          onAddBranch={sel.kind === "route" || sel.kind === "parallel" ? () => setOpen({ branch: sel.path }) : undefined} />
      )}
    </div>
  );
}

/** A node's menu: its actions in groups, each run first so that one the DSL refuses is held back with its refusal as
 *  its title; "Move to…" turns the insert points into the places the node can go. */
function NodeMenu({ doc, node, style, onClose, onRun, onMoveTo, onAddBranch }: {
  doc: WorkflowDocument;
  node: GraphNode;
  style: { left: number; top: number };
  onClose: () => void;
  onRun: (action: NodeAction) => void;
  onMoveTo: () => void;
  onAddBranch?: () => void;
}) {
  const actions = useMemo(() => nodeActions(doc, node).map((action) => {
    const tried = tryEdit(doc, action.run);
    return { action, refused: "refused" in tried ? tried.refused.message : null };
  }), [doc, node]);
  const item = (key: string, words: string, onClick: () => void, refused: string | null = null, tone?: "destructive") => (
    <Button key={key} type="button" role="menuitem" variant="ghost" size="xs" disabled={!!refused} title={refused ?? undefined}
      className={cn("w-full justify-start", tone === "destructive" && "text-destructive-text")} onClick={onClick}>{words}</Button>
  );
  return (
    <div role="menu" aria-label={`Menu of ${nameOf(node, node.path)}`} data-canvas-panel="" className={cn(panelClass, "absolute")} style={style}
      onKeyDown={(e) => panelKeys(e, onClose)} ref={(el) => { if (el && !el.contains(document.activeElement)) el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }}>
      {GROUPS.map((group, i) => {
        const items = actions.filter((a) => a.action.group === group).map(({ action, refused }) =>
          item(action.id, action.label, () => onRun(action), refused, group === "delete" ? "destructive" : undefined));
        if (group === "move") items.push(item("move-to", "Move to…", onMoveTo));
        if (group === "branch" && onAddBranch) items.unshift(item("add-branch", "Add branch", onAddBranch));
        if (!items.length) return null;
        return <Fragment key={group}>{i > 0 && <div role="separator" className="my-1 border-t" />}{items}</Fragment>;
      })}
    </div>
  );
}
