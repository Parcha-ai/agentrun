import * as React from "react";
import { Input, Textarea } from "../ui/field";

/** A text that keeps what is typed until the focus leaves it or Enter is pressed (Ctrl or Cmd with Enter in one of
 *  several lines), and then hands it on: `onCommit` says false when it was refused, which keeps it. Escape puts the
 *  value back. `onRevert`: told when the text is the value again with nothing handed on (Escape, or the value typed
 *  back), so a reason given for a refused one can go. `one`: a line, not several. `label` names it where no Field does.
 *  `code`: names or JSON, not prose. `enterSaves`: in one of several lines, Enter hands it on and Shift with Enter breaks
 *  the line, and a line break it ends on is dropped (a call's argument, where a stray one would name another file). */
export function DraftText({ value, onCommit, onRevert, one = false, label, inputMode, placeholder, code = false, enterSaves = false }: { value: string; onCommit: (text: string) => boolean; onRevert?: () => void; one?: boolean; label?: string; inputMode?: "decimal"; placeholder?: string; code?: boolean; enterSaves?: boolean }) {
  const [draft, setDraft] = React.useState<string>();
  const text = draft ?? value;
  const revert = () => { setDraft(undefined); onRevert?.(); };
  const commit = () => {
    if (draft === undefined) return;
    const said = enterSaves ? draft.replace(/\r?\n+$/, "") : draft;
    if (said === value) revert(); else if (onCommit(said)) setDraft(undefined);
  };
  const props = {
    value: text, "aria-label": label, inputMode, placeholder, ...(code ? { spellCheck: false } : {}),
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setDraft(event.target.value), onBlur: commit,
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); revert(); }
      // An input method's Enter that confirms a word (Chinese, Japanese, Korean) is the word's, never a save.
      else if (event.key === "Enter" && (one || event.metaKey || event.ctrlKey || (enterSaves && !event.shiftKey && !(event.nativeEvent as KeyboardEvent).isComposing))) { event.preventDefault(); commit(); }
    },
  };
  return one ? <Input {...props} /> : <Textarea {...props} className={code ? "text-small" : undefined} rows={Math.min(10, Math.max(2, text.split("\n").length))} />;
}
