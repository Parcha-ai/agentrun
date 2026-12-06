import { openPlaceholderAt } from "@dsl/edit";
import * as React from "react";
import type { Completion } from "../lib/stateNames";
import { Suggestions } from "../ui/suggestions";

// Completing a `{placeholder}` in a text field as it is typed: once the cursor is in a placeholder's name (the DSL's
// openPlaceholderAt), a list of the names it may read that begin with what is typed opens under the field. Taking one
// puts it in, in a closed placeholder in place of the whole name the cursor is in (a path, `.summary`, or `?` after
// that name staying), in an open one before what follows, closing it; it leaves the cursor after the placeholder. The
// field's text is still a draft, written when the field is left.

/** `text`: the field's text; `onText`: what takes a new one. `complete`: the names for a prefix, or undefined for a
 *  field the run fills no placeholder in, which then completes nothing. */
export function usePlaceholders(text: string, onText: (text: string) => void, complete: ((prefix: string) => Completion[]) | undefined) {
  const [open, setOpen] = React.useState<{ start: number; prefix: string; caret: number }>();
  const [active, setActive] = React.useState(0);
  const ref = React.useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const caret = React.useRef<number | undefined>(undefined);
  const id = React.useId();
  // Once a name is taken, the cursor goes after it, in the text that holds it.
  React.useLayoutEffect(() => {
    if (caret.current === undefined || !ref.current) return;
    ref.current.setSelectionRange(caret.current, caret.current);
    caret.current = undefined;
  });
  const options = open && complete ? complete(open.prefix) : [];
  const at = Math.min(active, options.length - 1);
  const look = (field: HTMLInputElement | HTMLTextAreaElement) => {
    if (!complete) return;
    const cursor = field.selectionStart ?? field.value.length;
    const found = openPlaceholderAt(field.value, cursor);
    setOpen(found && { ...found, caret: cursor });
    setActive(0);
  };
  const take = (name: string) => {
    if (!open) return;
    // In a placeholder closed after the cursor, the taken name replaces the rest of the name the cursor is in, and a path
    // or `?` after it stays. In one left open, what follows the cursor is other text, kept as it is.
    // A path taken (`call.pages.0.image`) is the whole of what it replaces: the path after the cursor goes too.
    const after = text.slice(open.caret);
    const closed = (name.includes(".") ? /^[A-Za-z0-9_.$]*(\??\})/ : /^[A-Za-z0-9_$]*((?:\.[A-Za-z0-9_.$]*)?\??\})/).exec(after);
    const tail = closed ? closed[1] : "}";
    caret.current = open.start + 1 + name.length + tail.length;
    setOpen(undefined);
    onText(`${text.slice(0, open.start + 1)}${name}${tail}${closed ? after.slice(closed[0].length) : after}`);
  };
  const shown = options.length > 0;
  return {
    ref,
    /** Read where the cursor is, after a change or a move. */
    look,
    close: () => setOpen(undefined),
    /** The field's attributes: what it completes with, and the suggestion the arrow keys are on. */
    attributes: complete ? { "aria-autocomplete": "list" as const, ...(shown ? { "aria-controls": id, "aria-activedescendant": `${id}-${at}` } : {}) } : {},
    /** Moves through the open list, takes a suggestion or closes the list; true when it took the key. */
    onKey: (event: React.KeyboardEvent): boolean => {
      if (!shown) return false;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") setActive((at + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length);
      else if (event.key === "Enter" || event.key === "Tab") take(options[at]!.name);
      else if (event.key === "Escape") setOpen(undefined);
      else return false;
      event.preventDefault();
      return true;
    },
    list: shown ? <Suggestions id={id} options={options.map((option) => ({ value: option.name, note: option.from }))} active={at} onPick={take} /> : null,
  };
}
