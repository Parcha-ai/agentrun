import { insert, move, type WorkflowDocument } from "@dsl/edit";
import { ArrowDownToLine, CircleAlert, MoreHorizontal, Plus, TriangleAlert } from "lucide-react";
import { type CSSProperties, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Button } from "../ui/button";
import { branchAdder, type InsertPoint, insertPoints, movesTo, nodeActions, nodeAt, type NodeAction, tryEdit } from "../lib/canvas";
import { cn } from "../lib/cn";
import { freshBranch } from "../lib/palette";
import type { GraphLayout } from "../lib/wfGraph";
import { NodePalette, panelClass, panelKeys, type Run } from "./NodePalette";

type GraphNode = { path: string; kind: string; label?: string };
/** An edit the canvas asks the editor for. `adds`: the selection goes to the node it adds. `subject`: the node the
 *  selection follows through the edit, when it is not the selected one (a node dragged without being selected).
 *  `keepFocus`: the keyboard stays where it is (a property form's field) instead of going to the canvas. */
export type CanvasEdit = (run: Run, how?: { adds?: boolean; subject?: string; keepFocus?: boolean }) => void;
export type IssueMarks = Record<string, { severity: "error" | "warning"; messages: string[] }>;

const nameOf = (n: GraphNode | undefined, path: string) => (n ? n.label ?? n.kind : path);
/** Half an insert point's side, in pixels; the points sit this far (in the drawing's units) off a node's box. */
const HALF = 10, ABOVE = 16, BELOW = 14;
/** The least room, in pixels, a panel keeps between itself and the edge of the view. */
const MARGIN = 8;
const GROUPS: NodeAction["group"][] = ["edit", "move", "wrap", "unwrap", "branch", "delete"];
type Open = { palette: InsertPoint } | { menu: string } | { branch: string } | null;

/** The part of the view an element inside `el` shows in: the window, cut by each ancestor that clips or scrolls. What
 *  is past a scrolling ancestor's bottom is reached by scrolling it; what is over its top is not. */
function viewOf(el: Element): { top: number; bottom: number } {
  let top = 0, bottom = window.innerHeight;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if (!overflow || overflow === "visible") continue;
    const r = p.getBoundingClientRect();
    top = Math.max(top, r.top);
    bottom = Math.min(bottom, r.bottom);
  }
  return { top, bottom };
}

/** The editing controls drawn over the workflow's graph: a button on each node's card that selects it and drags it, the
 *  insert points between and around the nodes, the selected node's menu, the palette an insert point opens, and a mark
 *  on each node with an issue. Every change is one of the DSL's pure edits, handed to `onEdit`. While a node is moved
 *  (`moving`: dragged, or "Move to…" from its menu) the insert points are the places it can go. */
export function CanvasLayer({ layout, scale, doc, nodes, selected, onSelect, onEdit, issues, kinds, moving, onMoving }: {
  layout: GraphLayout;
  scale: number;
  doc: WorkflowDocument;
  nodes: GraphNode[];
  selected: string | null;
  onSelect: (path: string) => void;
  onEdit: CanvasEdit;
  issues: IssueMarks;
  kinds?: readonly string[];
  /** The node being moved, if one is: the host shows it, and a way to stop. */
  moving: string | null;
  onMoving: (path: string | null) => void;
}) {
  const [open, setOpen] = useState<Open>(null);
  const setMoving = onMoving;
  // The control the keyboard goes to next, once it is drawn: what opened a panel that closed, or the first place to move to.
  const layer = useRef<HTMLDivElement>(null);
  // An insert point is found by its key, compared as it is: the key holds a path, and a branch's name in it may hold
  // any character, a quote among them, so it never goes into a selector.
  const [focusOn, setFocusOn] = useState<{ css: string } | { point: string } | null>(null);
  useEffect(() => {
    if (!focusOn || !layer.current) return;
    const to = "point" in focusOn
      ? [...layer.current.querySelectorAll<HTMLElement>("[data-point]")].find((el) => el.dataset.point === focusOn.point)
      : layer.current.querySelector<HTMLElement>(focusOn.css);
    to?.focus();
    setFocusOn(null);
  }, [focusOn]);
  const close = () => {
    setFocusOn(open && "palette" in open ? { point: open.palette.key } : { css: "[data-actions]" });
    setOpen(null);
  };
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
  // Where the open panel hangs from, in the drawing: its left, the top of what opened it, and how far under that top
  // the panel starts when it opens downward.
  const paletteAt = open && "palette" in open ? spot(open.palette) : null;
  const anchor = paletteAt ? { left: paletteAt.x + HALF + 4, top: paletteAt.y - HALF, below: 0 } : menuAt ? { ...menuAt, below: 32 } : null;
  // A panel opens downward when the view has the room for it there, else upward when it has the room above; with room
  // for neither, downward, raised as far as the view's top lets it, as what is over the view's top cannot be scrolled
  // to. A panel sits beside what opened it, so raising it hides no insert point.
  const [place, setPlace] = useState({ up: false, raise: 0 });
  useLayoutEffect(() => {
    const panel = layer.current?.querySelector(":is([role=dialog], [role=menu])[data-canvas-panel]");
    if (!panel || !anchor || !layer.current) return;
    const height = panel.getBoundingClientRect().height + MARGIN;
    const top = layer.current.getBoundingClientRect().top + anchor.top;
    const view = viewOf(layer.current);
    const below = view.bottom - (top + anchor.below), above = top - view.top;
    const next = height <= below ? { up: false, raise: 0 } : height <= above ? { up: true, raise: 0 }
      : { up: false, raise: Math.max(0, Math.min(height - below, top + anchor.below - view.top)) };
    setPlace((was) => (was.up === next.up && was.raise === next.raise ? was : next));
  }, [open, anchor?.top, anchor?.below, layout, scale]); // eslint-disable-line react-hooks/exhaustive-deps
  const panelAt = ({ left, top, below }: { left: number; top: number; below: number }) =>
    place.up ? { left, bottom: px(layout.h) - top } : { left, top: top + below - place.raise };

  return (
    <div ref={layer} data-canvas-layer="" className="pointer-events-none absolute inset-0" onKeyDown={(e) => {
      if (e.key !== "Escape" || (!open && !moving)) return;
      e.preventDefault();
      if (open) close();
      else { setMoving(null); setFocusOn({ css: "[data-node-path][aria-pressed=true]" }); }
    }}>
      {nodes.map((n) => {
        const c = layout.cards[n.path];
        if (!c) return null;
        const name = nameOf(n, n.path);
        return (
          <Fragment key={n.path}>
          <button type="button" data-node-path={n.path} data-node-label={name} aria-label={`${name} (${n.kind})`} aria-pressed={selected === n.path}
            draggable onClick={() => { setOpen(null); onSelect(n.path); }}
            onDragStart={(e) => {
              setOpen(null);
              setMoving(n.path);
              if (!e.dataTransfer) return;
              e.dataTransfer.setData("text/plain", n.path);
              e.dataTransfer.effectAllowed = "move";
              // The button is clear over its card, so the drag shows the node's name instead of nothing.
              const ghost = document.createElement("div");
              ghost.textContent = `${name} (${n.kind})`;
              ghost.className = "fixed left-0 top-0 -translate-y-full border border-border-strong bg-card px-2 py-1 font-mono text-small text-foreground";
              document.body.appendChild(ghost);
              e.dataTransfer.setDragImage(ghost, 12, 12);
              setTimeout(() => ghost.remove(), 0);
            }}
            onDragEnd={() => setMoving(null)}
            className="pointer-events-auto absolute cursor-grab bg-transparent hover:bg-foreground/5"
            style={{ left: px(c.x), top: px(c.y), width: px(c.w), height: px(c.h) }} />
          {/* The selected node's menu, next to it in the keyboard's order. */}
          {n.path === selected && menuAt && !moving && (
            <Button type="button" size="xs" aria-label={`Actions for ${name}`} aria-haspopup="menu" aria-expanded={!!open && "menu" in open && open.menu === n.path}
              data-actions="" data-canvas-panel="" className="pointer-events-auto absolute px-1.5" style={menuAt}
              onClick={() => setOpen(open && "menu" in open && open.menu === n.path ? null : { menu: n.path })}>
              <MoreHorizontal aria-hidden />
            </Button>
          )}
          </Fragment>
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
          <button key={p.key} type="button" aria-label={label} title={label} data-point={p.key} data-move-target={moving ? "" : undefined} data-canvas-panel={open && "palette" in open && open.palette.key === p.key ? "" : undefined}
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
      {open && "palette" in open && anchor && (() => {
        const p = open.palette;
        return <NodePalette doc={doc} kinds={kinds} className="absolute" style={panelAt(anchor)}
          place={(node) => (d) => insert(d, p.parentPath, p.slot, p.index, node)} onPick={(run) => edit(run, { adds: true })} onClose={close} />;
      })()}
      {open && "branch" in open && anchor && (
        <NodePalette doc={doc} kinds={kinds} className="absolute" style={panelAt(anchor)}
          place={(node) => branchAdder(open.branch, byPath.get(open.branch)?.kind === "route" ? freshBranch(nodeAt(doc, open.branch)) : undefined)(node)}
          onPick={(run) => edit(run, { adds: true })} onClose={close} />
      )}
      {open && "menu" in open && open.menu === sel?.path && anchor && (
        <NodeMenu doc={doc} node={sel} style={panelAt(anchor)} onClose={close}
          onRun={(a) => edit(a.run, { adds: a.adds })}
          onMoveTo={() => { setOpen(null); setMoving(sel.path); setFocusOn({ css: "[data-move-target]" }); }}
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
  style: CSSProperties;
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
