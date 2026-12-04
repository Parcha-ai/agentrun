import { type EditResult, placeholderNode, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
import { type CSSProperties, type KeyboardEvent, useEffect, useMemo, useRef } from "react";
import { Button } from "../ui/button";
import { tryEdit } from "../lib/canvas";
import { cn } from "../lib/cn";
import { paletteOf } from "../lib/palette";

export type Run = (doc: WorkflowDocument) => EditResult;

/** The keys of a panel of actions: Up and Down move between the ones that can be pressed, Escape closes it. */
export function panelKeys(e: KeyboardEvent<HTMLElement>, close: () => void) {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  e.preventDefault();
  const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
}

export const panelClass = "pointer-events-auto z-popover w-56 border border-border-strong bg-background p-1 shadow-float";

/** The node kinds to put at one place, in the vocabulary's groups: the ones the host's server runs (`kinds`), or all of
 *  them. Each is the smallest node of its kind (@dsl/edit's `placeholderNode`, made in the edit, so a document it
 *  refuses is a refusal), and `place` is the edit that puts it there. A kind the DSL refuses there is held back, its
 *  refusal its title. */
export function NodePalette({ doc, kinds, place, onPick, onClose, className, style }: {
  doc: WorkflowDocument;
  kinds?: readonly string[];
  place: (node: WorkflowNodeJson) => Run;
  onPick: (run: Run) => void;
  onClose: () => void;
  className?: string;
  style?: CSSProperties;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => paletteOf(kinds).map((g) => ({
    ...g,
    kinds: g.kinds.map((kind) => {
      const run: Run = (d) => place(placeholderNode(d, kind))(d);
      const tried = tryEdit(doc, run);
      return { kind, run, refused: "refused" in tried ? tried.refused.message : null };
    }),
  })), [doc, kinds, place]);
  useEffect(() => { panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }, []);
  return (
    <div ref={panel} role="dialog" aria-label="Node kinds" data-canvas-panel className={cn(panelClass, className)} style={style} onKeyDown={(e) => panelKeys(e, onClose)}>
      {groups.map((g) => (
        <div key={g.group} className="py-1">
          <p className="caps px-2 pb-1 text-micro text-muted-foreground">{g.group}</p>
          {g.kinds.map(({ kind, run, refused }) => (
            <Button key={kind} type="button" variant="ghost" size="xs" disabled={!!refused} title={refused ?? `Insert a ${kind} node`}
              className="w-full justify-start" onClick={() => onPick(run)}>{kind}</Button>
          ))}
        </div>
      ))}
      {!groups.length && <p className="px-2 py-1.5 font-mono text-label text-muted-foreground">The server runs none of these kinds.</p>}
    </div>
  );
}
