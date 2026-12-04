import * as React from "react";
import { Input, Textarea } from "../ui/field";

/** A text that keeps what is typed until the focus leaves it or Enter is pressed (Ctrl or Cmd with Enter in one of
 *  several lines), and then hands it on: `onCommit` says false when it was refused, which keeps it. Escape puts the
 *  value back. `one`: a line, not several. `label` names it where no Field does. `code`: names or JSON, not prose. */
export function DraftText({ value, onCommit, one = false, label, placeholder, code = false }: { value: string; onCommit: (text: string) => boolean; one?: boolean; label?: string; placeholder?: string; code?: boolean }) {
  const [draft, setDraft] = React.useState<string>();
  const text = draft ?? value;
  const commit = () => { if (draft !== undefined && (draft === value || onCommit(draft))) setDraft(undefined); };
  const props = {
    value: text, "aria-label": label, placeholder, ...(code ? { spellCheck: false } : {}),
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value), onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); setDraft(undefined); }
      else if (event.key === "Enter" && (one || event.metaKey || event.ctrlKey)) { event.preventDefault(); commit(); }
    },
  };
  return one ? <Input {...props} /> : <Textarea {...props} className={code ? "text-small" : undefined} rows={Math.min(10, Math.max(2, text.split("\n").length))} />;
}
