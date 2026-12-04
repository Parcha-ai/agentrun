import { cn } from "../lib/cn";

// The list a text field opens under itself to complete what is typed: the picker's list (ui/picker.tsx) in its tokens,
// for a field that keeps its own text and focus. The field moves through it with the arrow keys and takes a choice with
// Enter or Tab; a click takes one without taking the focus from the field.

/** One suggestion: what it puts in, and what it says beside that. */
export type Suggestion = { value: string; note?: string };

/** The list, under the field it belongs to (put both in a `relative` box). `id`: the list's, which the field names as
 *  what it controls; each option's is `<id>-<index>`, for the field's aria-activedescendant. */
export function Suggestions({ id, options, active, onPick }: { id: string; options: Suggestion[]; active: number; onPick: (value: string) => void }) {
  return (
    <ul id={id} role="listbox" className="absolute inset-x-0 top-full z-popover mt-0.5 max-h-60 overflow-auto border border-border-strong bg-background py-1 font-mono text-body shadow-float">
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
