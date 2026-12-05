import * as React from "react";
import { Input, Textarea } from "../ui/field";

/** A text that keeps what is typed until the focus leaves it or Enter is pressed (Ctrl or Cmd with Enter in one of
 *  several lines), and then hands it on: `onCommit` says false when it was refused, which keeps it. Escape puts the
 *  value back. `onRevert`: told when the text is the value again with nothing handed on (Escape, or the value typed
 *  back), so a reason given for a refused one can go. `one`: a line, not several. `label` names it where no Field does.
 *  `code`: names or JSON, not prose. */
export function DraftText({ value, onCommit, onRevert, one = false, label, placeholder, code = false }: { value: string; onCommit: (text: string) => boolean; onRevert?: () => void; one?: boolean; label?: string; placeholder?: string; code?: boolean }) {
  const [draft, setDraft] = React.useState<string>();
  const text = draft ?? value;
  const revert = () => { setDraft(undefined); onRevert?.(); };
  const commit = () => { if (draft === undefined) return; if (draft === value) revert(); else if (onCommit(draft)) setDraft(undefined); };
  const props = {
    value: text, "aria-label": label, placeholder, ...(code ? { spellCheck: false } : {}),
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value), onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); revert(); }
      else if (event.key === "Enter" && (one || event.metaKey || event.ctrlKey)) { event.preventDefault(); commit(); }
    },
  };
  return one ? <Input {...props} /> : <Textarea {...props} className={code ? "text-small" : undefined} rows={Math.min(10, Math.max(2, text.split("\n").length))} />;
}
