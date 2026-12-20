import { format, kindLabel, useLabels } from "../labels";
import { type EditResult, placeholderNode, setField, type WorkflowDocument, type WorkflowNodeJson } from "@dsl/edit";
import { type CSSProperties, type KeyboardEvent, useEffect, useMemo, useRef } from "react";
import { Button } from "../ui/button";
import { tryEdit } from "../lib/canvas";
import { cn } from "../lib/cn";
import { asksOutQuestions, EMPTY_SCHEMA, giveOutSchema } from "../lib/nodeChoices";
import { paletteOf } from "../lib/palette";
import { nodeAt } from "../lib/nodeFields";
import { addQuestion, questionsOf } from "../lib/questions";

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

/** `placed`, the edit that put a node from the palette, with the node's first question where its kind asks its questions
 *  in its out (a judge, a sift): the schema the form's "Add a question" gives it, in the same result, so the host takes
 *  one document and one undo step takes both away. A server refuses such a node with no schema, and the form would ask
 *  for one first. Any other kind is as the DSL made it. */
export function withFirstQuestion(placed: EditResult): EditResult {
  const at = placed.added.find((path) => asksOutQuestions(placed.doc, path));
  if (at === undefined) return placed;
  const schema = addQuestion({ ...EMPTY_SCHEMA });
  const given = giveOutSchema(placed.doc, at, schema);
  const questions = questionsOf(schema);
  // Only a palette insert creates a default rule. Loading or editing an existing sift never does.
  const doc = nodeAt(given.doc, at)?.node === "sift" && questions?.length === 1 && questions[0]?.kind === "noul"
    ? setField(given.doc, at, "keep", { path: questions[0].id, gte: 0.5 }).doc : given.doc;
  // The node is new: the schema written for it changes no node the document had before the insert.
  return { ...placed, doc, changed: [...new Set([...placed.changed, ...given.changed.filter((path) => !placed.added.includes(path))])] };
}

/** The node kinds to put at one place, in the vocabulary's groups: the ones the host's server runs (`kinds`), or all of
 *  them. Each is the smallest node of its kind (@dsl/edit's `placeholderNode`, made in the edit, so a document it
 *  refuses is a refusal), with its first question when it asks them in its out (withFirstQuestion), and `place` is the
 *  edit that puts it there. A kind the DSL refuses there is held back, its refusal its title. */
export function NodePalette({ doc, kinds, place, onPick, onClose, className, style }: {
  doc: WorkflowDocument;
  kinds?: readonly string[];
  place: (node: WorkflowNodeJson) => Run;
  onPick: (run: Run) => void;
  onClose: () => void;
  className?: string;
  style?: CSSProperties;
}) {
  const words = useLabels();
  const panel = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => paletteOf(kinds).map((g) => ({
    ...g,
    kinds: g.kinds.map((kind) => {
      const run: Run = (d) => withFirstQuestion(place(placeholderNode(d, kind))(d));
      const tried = tryEdit(doc, run);
      return { kind, run, refused: "refused" in tried ? tried.refused.message : null };
    }),
  })), [doc, kinds, place]);
  useEffect(() => { panel.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(); }, []);
  return (
    <div ref={panel} role="dialog" aria-label={words.nodeKinds} data-canvas-panel className={cn(panelClass, className)} style={style} onKeyDown={(e) => panelKeys(e, onClose)}>
      {groups.map((g) => (
        <div key={g.group} className="py-1">
          <p className="caps px-2 pb-1 text-micro text-muted-foreground">{g.group === "Generative" ? words.generative : g.group === "Judgment" ? words.judgment : words.otherKinds}</p>
          {g.kinds.map(({ kind, run, refused }) => (
            <Button key={kind} type="button" variant="ghost" size="xs" disabled={!!refused} title={refused ?? format(words.insertKind, { kind: kindLabel(words, kind).toLowerCase() })}
              className="w-full justify-start" onClick={() => onPick(run)}>{kindLabel(words, kind).toLowerCase()}</Button>
          ))}
        </div>
      ))}
      {!groups.length && <p className="px-2 py-1.5 font-mono text-label text-muted-foreground">{words.noKinds}</p>}
    </div>
  );
}
