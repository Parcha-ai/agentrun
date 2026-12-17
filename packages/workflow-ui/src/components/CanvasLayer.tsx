import { format, kindLabel, useLabels } from "../labels";
import { insert, move, type WorkflowDocument } from "@dsl/edit";
import { ArrowDownToLine, CircleAlert, MoreHorizontal, Plus, TriangleAlert } from "lucide-react";
import { type CSSProperties, Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Portal } from "@headlessui/react";
import { Button } from "../ui/button";
import { branchAdder, type InsertPoint, insertPoints, movesTo, nodeActions, nodeAt, type NodeAction, tryEdit } from "../lib/canvas";
import { cn } from "../lib/cn";
import { useScopedPortalRoot } from "../ui/scoped-portal";
import { MARGIN, placement, shiftLeft, viewOf } from "../lib/placement";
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
/** Two taps on one node at most this far apart, in milliseconds and pixels, are a double tap: a touch screen may send
 *  no dblclick, so the canvas counts the taps itself. */
const DOUBLE_TAP_MS = 400, DOUBLE_TAP_PX = 24;
const GROUPS: NodeAction["group"][] = ["edit", "move", "wrap", "unwrap", "branch", "delete"];
type Open = { palette: InsertPoint } | { menu: string } | { branch: string } | null;

/** The editing controls drawn over the workflow's graph: a button on each node's card that selects it and drags it (a
 *  double-click or a double tap, or words.editProperties in its menu, opens its properties through `onOpen`), the insert points between and around the nodes, the selected node's menu, the palette an insert point opens, and a mark
 *  on each node with an issue. Every change is one of the DSL's pure edits, handed to `onEdit`. While a node is moved
 *  (`moving`: dragged, or words.moveTo from its menu) the insert points are the places it can go. */
export function CanvasLayer({ layout, scale, doc, nodes, selected, onSelect, onOpen, onEdit, issues, kinds, moving, onMoving }: {
  layout: GraphLayout;
  scale: number;
  doc: WorkflowDocument;
  nodes: GraphNode[];
  selected: string | null;
  onSelect: (path: string) => void;
  /** Opens a node's properties. Without it, a double-click only selects, and the menu has no words.editProperties. */
  onOpen?: (path: string) => void;
  onEdit: CanvasEdit;
  issues: IssueMarks;
  kinds?: readonly string[];
  /** The node being moved, if one is: the host shows it, and a way to stop. */
  moving: string | null;
  onMoving: (path: string | null) => void;
}) {
  const words = useLabels();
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
  // A panel opens where the view has the room for it (lib/placement.ts). It sits beside what opened it, so raising it
  // hides no insert point.
  // Sideways, it ends inside the view's right edge, moved left over the drawing when it would run past it.
  const [place, setPlace] = useState({ up: false, raise: 0, shift: 0 });
  useLayoutEffect(() => {
    const panel = layer.current?.querySelector(":is([role=dialog], [role=menu])[data-canvas-panel]");
    if (!panel || !anchor || !layer.current) return;
    const box = panel.getBoundingClientRect(), at = layer.current.getBoundingClientRect(), view = viewOf(layer.current);
    const { up, raise } = placement(box.height + MARGIN, at.top + anchor.top, anchor.below, view);
    const next = { up, raise, shift: shiftLeft(box.width + MARGIN, at.left + anchor.left, view) };
    setPlace((was) => (was.up === next.up && was.raise === next.raise && was.shift === next.shift ? was : next));
  }, [open, anchor?.left, anchor?.top, anchor?.below, layout, scale]); // eslint-disable-line react-hooks/exhaustive-deps
  const panelAt = ({ left: from, top, below }: { left: number; top: number; below: number }) => {
    const left = from - place.shift;
    return place.up ? { left, bottom: px(layout.h) - top } : { left, top: top + below - place.raise };
  };
  // The last tap on a node, for a double tap. The second tap's own click opens the node (a dialog that opened at its
  // pointerup would take that click as one outside it), and the dblclick a browser may send after it opens nothing twice.
  const tapped = useRef<{ path: string; at: number; x: number; y: number } | null>(null);
  const doubleTapped = useRef<string | null>(null);
  const tapOpened = useRef(-Infinity);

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
          <button type="button" data-node-path={n.path} data-node-label={name} aria-label={`${name} (${kindLabel(words, n.kind).toLowerCase()})`} aria-pressed={selected === n.path}
            title={onOpen ? format(words.openStep, { name }) : undefined}
            draggable onClick={() => {
              setOpen(null);
              if (onOpen && doubleTapped.current === n.path) { doubleTapped.current = null; tapOpened.current = performance.now(); onOpen(n.path); }
              else onSelect(n.path);
            }}
            onDoubleClick={onOpen ? () => { if (performance.now() - tapOpened.current > DOUBLE_TAP_MS * 2) { setOpen(null); onOpen(n.path); } } : undefined}
            onPointerUp={onOpen ? (e) => {
              doubleTapped.current = null;
              if (e.pointerType === "mouse") { tapped.current = null; return; }
              const now = performance.now(), was = tapped.current;
              const again = was && was.path === n.path && now - was.at <= DOUBLE_TAP_MS && Math.hypot(e.clientX - was.x, e.clientY - was.y) <= DOUBLE_TAP_PX;
              tapped.current = again ? null : { path: n.path, at: now, x: e.clientX, y: e.clientY };
              if (again) doubleTapped.current = n.path;
            } : undefined}
            onDragStart={(e) => {
              setOpen(null);
              setMoving(n.path);
              if (!e.dataTransfer) return;
              e.dataTransfer.setData("text/plain", n.path);
              e.dataTransfer.effectAllowed = "move";
              // The button is clear over its card, so the drag shows the node's name instead of nothing.
              const ghost = document.createElement("div");
              ghost.textContent = `${name} (${kindLabel(words, n.kind).toLowerCase()})`;
              ghost.className = "fixed left-0 top-0 -translate-y-full border border-border-strong bg-card px-2 py-1 font-mono text-small text-foreground";
              document.body.appendChild(ghost);
              e.dataTransfer.setDragImage(ghost, 12, 12);
              setTimeout(() => ghost.remove(), 0);
            }}
            onDragEnd={() => setMoving(null)}
            className="pointer-events-auto absolute cursor-grab touch-manipulation bg-transparent hover:bg-foreground/5"
            style={{ left: px(c.x), top: px(c.y), width: px(c.w), height: px(c.h) }} />
          {/* The selected node's menu, next to it in the keyboard's order. */}
          {n.path === selected && menuAt && !moving && (
            <Button type="button" size="xs" aria-label={format(words.actionsFor, { name })} aria-haspopup="menu" aria-expanded={!!open && "menu" in open && open.menu === n.path}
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
            aria-label={format(words.issue, { count: n, problem: mark.severity === "error" ? (n === 1 ? words.problem : words.problems) : (n === 1 ? words.warning : words.warnings), name: nameOf(byPath.get(path), path), messages: mark.messages.join("; ") })}
            className={cn("pointer-events-auto absolute flex size-4 items-center justify-center border bg-background", mark.severity === "error" ? "border-destructive text-destructive-text" : "border-warning text-warning-text")}
            style={{ left: px(c.x) - 8, top: px(c.y) - 8 }}>
            <Icon className="size-3" aria-hidden />
          </span>
        );
      })}
      {points.map((p) => {
        const at = spot(p);
        if (!at || (moving && !movesTo(doc, moving, p))) return null;
        const position = p.where === "in" ? words.into : words[p.where];
        const target = nameOf(byPath.get(p.at), p.at);
        const label = moving ? format(words.moveHere, { name: nameOf(byPath.get(moving), moving), position, target }) : format(words.insertHere, { position, target });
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
          onEditProperties={onOpen ? () => { setOpen(null); onOpen(sel.path); } : undefined}
          onAddBranch={sel.kind === "route" || sel.kind === "parallel" ? () => setOpen({ branch: sel.path }) : undefined} />
      )}
    </div>
  );
}

/** A node's menu: its actions in groups, each run first so that one the DSL refuses is held back with its refusal as
 *  its title; words.moveTo turns the insert points into the places the node can go. */
/** Whether focus on `el` came from the keyboard, so the menu's own focus on its first item, after a click, shows no hint. */
function focusVisible(el: EventTarget) {
  try { return (el as HTMLElement).matches(":focus-visible"); } catch { return true; }
}

function NodeMenu({ doc, node, style, onClose, onRun, onMoveTo, onAddBranch, onEditProperties }: {
  doc: WorkflowDocument;
  node: GraphNode;
  style: CSSProperties;
  onClose: () => void;
  onRun: (action: NodeAction) => void;
  onMoveTo: () => void;
  onAddBranch?: () => void;
  onEditProperties?: () => void;
}) {
  const words = useLabels();
  const actions = useMemo(() => nodeActions(doc, node, words).map((action) => {
    const tried = tryEdit(doc, action.run);
    return { action, refused: "refused" in tried ? tried.refused.message : null };
  }), [doc, node, words]);
  // The hovered or focused item's hint, in a popover beside the menu at the item's height, on the side with room for it;
  // with room on neither side (a phone), under the item. It floats above the page from the views' portal root, so the
  // canvas's scrolling box never cuts it, and stays inside the window. A refused item says why there too, since it
  // cannot take focus. A scroll moves the item away, so it hides the hint.
  const [tip, setTip] = useState<{ key: string; hint: string; refused: string; item: DOMRect; menu: DOMRect } | null>(null);
  const [tipAt, setTipAt] = useState<CSSProperties | null>(null);
  const tipId = useId();
  const portal = useScopedPortalRoot();
  const showTip = (target: EventTarget) => {
    const el = (target as HTMLElement).closest?.<HTMLElement>("[data-hint]");
    const menu = el?.closest<HTMLElement>("[role=menu]");
    if (!el || !menu) return setTip(null);
    if (tip?.key === el.dataset.key) return; // the same item: no new render for each move over it
    setTipAt(null);
    setTip({ key: el.dataset.key!, hint: el.dataset.hint!, refused: el.dataset.refused ?? "", item: el.getBoundingClientRect(), menu: menu.getBoundingClientRect() });
  };
  // Placed once the popover is in the page (the portal mounts it a moment after the menu renders), from its own height.
  const placeTip = (box: HTMLDivElement | null) => {
    if (!box || !tip || tipAt) return;
    const gap = 4, edge = 8, vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.min(240, vw - 2 * edge);
    box.style.width = `${width}px`;
    const height = box.offsetHeight;
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(v, hi));
    const { item, menu } = tip;
    const right = vw - menu.right - gap - edge >= width, left = menu.left - gap - edge >= width;
    if (right || left) setTipAt({ left: right ? menu.right + gap : menu.left - gap - width, top: clamp(item.top, edge, vh - height - edge), width });
    else {
      const below = item.bottom + gap + height <= vh - edge;
      setTipAt({ left: clamp(item.left, edge, vw - width - edge), top: below ? item.bottom + gap : Math.max(edge, item.top - gap - height), width });
    }
  };
  useEffect(() => {
    if (!tip) return;
    const hide = () => setTip(null);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    return () => { window.removeEventListener("scroll", hide, true); window.removeEventListener("resize", hide); };
  }, [tip]);
  const item = (key: string, words: string, onClick: () => void, refused: string | null = null, tone?: "destructive", hint?: string) => (
    <Button key={key} type="button" role="menuitem" variant="ghost" size="xs" disabled={!!refused} data-key={key}
      data-hint={hint || refused ? (hint ?? "") : undefined} data-refused={refused ?? undefined} aria-describedby={tip?.key === key ? tipId : undefined}
      className={cn("w-full justify-start", tone === "destructive" && "text-destructive-text")} onClick={onClick}>{words}</Button>
  );
  return (
    <div role="menu" aria-label={format(words.menuOf, { name: nameOf(node, node.path) })} data-canvas-panel="" className={cn(panelClass, "absolute w-72")} style={style}
      onMouseOver={(e) => showTip(e.target)} onFocus={(e) => { if (focusVisible(e.target)) showTip(e.target); }} onMouseLeave={() => setTip(null)}
      onKeyDown={(e) => panelKeys(e, onClose)} ref={(el) => { if (el && !el.contains(document.activeElement)) el.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }}>
      {onEditProperties && <>{item("edit-properties", words.editProperties, onEditProperties, null, undefined, words.editHint)}<div role="separator" className="my-1 border-t" /></>}
      {GROUPS.map((group, i) => {
        const items = actions.filter((a) => a.action.group === group).map(({ action, refused }) =>
          item(action.id, action.label, () => onRun(action), refused, group === "delete" ? "destructive" : undefined, action.hint));
        if (group === "move") items.push(item("move-to", words.moveTo, onMoveTo, null, undefined, words.moveHint));
        if (group === "branch" && onAddBranch) items.unshift(item("add-branch", words.addBranch, onAddBranch));
        if (!items.length) return null;
        return <Fragment key={group}>{i > 0 && <div role="separator" className="my-1 border-t" />}{items}</Fragment>;
      })}
      {tip && <Portal.Group target={portal}><Portal>
        <div role="tooltip" id={tipId} data-menu-hint="" ref={placeTip}
          className={cn(panelClass, "pointer-events-none fixed px-3 py-2 font-sans text-small normal-case tracking-normal text-foreground")}
          style={tipAt ?? { left: 0, top: 0, visibility: "hidden" }}>
          {tip.hint}{tip.refused && <span className="mt-1 block text-muted-foreground">{format(words.notHere, { reason: tip.refused })}</span>}
        </div></Portal></Portal.Group>}
    </div>
  );
}
