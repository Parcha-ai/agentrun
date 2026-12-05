import { useLayoutEffect, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { MARGIN, placement, viewOf } from "../lib/placement";

// The list a text field opens beside itself to complete what is typed: the picker's list (ui/picker.tsx) in its tokens,
// for a field that keeps its own text and focus. The field moves through it with the arrow keys and takes a choice with
// Enter or Tab; a click takes one without taking the focus from the field.

/** One suggestion: what it puts in, and what it says beside that. */
export type Suggestion = { value: string; note?: string };

/** The list, beside the field it belongs to (put both in a `relative` box). `id`: the list's, which the field names as
 *  what it controls; each option's is `<id>-<index>`, for the field's aria-activedescendant. `active`: the option the
 *  arrow keys are on, which the list scrolls to show.
 *  It opens where the view has the room for it, as the canvas's panels do (lib/placement.ts): under the field, else over
 *  it; with room on neither side, under it, held short to end inside the view, as a list over its own field would hide
 *  what is typed. */
export function Suggestions({ id, options, active, onPick }: { id: string; options: Suggestion[]; active: number; onPick: (value: string) => void }) {
  const list = useRef<HTMLUListElement>(null);
  const [up, setUp] = useState(false);
  // Measured after each drawing, the options having changed with what is typed. The held height is this effect's own:
  // it lets go of it to measure the list at its full height, then holds it again if the list still needs it.
  useLayoutEffect(() => {
    const el = list.current, box = el?.parentElement;
    if (!el || !box) return;
    el.style.maxHeight = "";
    const height = el.getBoundingClientRect().height + MARGIN;
    const field = box.getBoundingClientRect();
    const place = placement(height, field.top, field.height, viewOf(box));
    if (place.raise > 0) el.style.maxHeight = `${Math.max(0, height - MARGIN - place.raise)}px`;
    setUp((was) => (was === place.up ? was : place.up));
  });
  // The option the arrow keys are on stays in view: the list scrolls itself, by as little as it can, and nothing around
  // it moves.
  useLayoutEffect(() => {
    const el = list.current, row = el?.children[active] as HTMLElement | undefined;
    if (!el || !row) return;
    if (row.offsetTop < el.scrollTop) el.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = row.offsetTop + row.offsetHeight - el.clientHeight;
  }, [active, options]);
  return (
    <ul ref={list} id={id} role="listbox" data-opens={up ? "up" : "down"}
      className={cn("absolute inset-x-0 z-popover max-h-60 overflow-auto border border-border-strong bg-background py-1 font-mono text-body shadow-float", up ? "bottom-full mb-0.5" : "top-full mt-0.5")}>
      {options.map((option, i) => (
        <li key={option.value} id={`${id}-${i}`} role="option" aria-selected={i === active} data-value={option.value}
          onMouseDown={(event) => { event.preventDefault(); onPick(option.value); }}
          className={cn("flex min-h-8 cursor-pointer items-baseline gap-3 px-3 py-1.5", i === active && "bg-accent")}>
          <span className="min-w-0 break-words">{option.value}</span>
          {option.note && <span className="ml-auto min-w-0 truncate font-sans text-small text-muted-foreground">{option.note}</span>}
        </li>
      ))}
    </ul>
  );
}
