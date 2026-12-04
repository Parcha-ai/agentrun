import { useReducer, useRef } from "react";
import { commit, type History, observe, redo, startHistory, undo } from "./history";

/** The canvas's history over the host's text (`history.ts`): `commit` writes a canvas edit's text through `onText`, and
 *  `undo` and `redo` write the text they step to. A text the history did not write is typing when `typed` says so (the
 *  editor typed it in its text), and otherwise the host's own step. */
export function useHistory(text: string, onText: (text: string) => void, typed = true) {
  const ref = useRef<History | null>(null);
  ref.current = ref.current ? observe(ref.current, text, typed) : startHistory(text);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const go = (next: History) => {
    if (next === ref.current) return false;
    ref.current = next;
    onText(next.present);
    redraw();
    return true;
  };
  const h = ref.current;
  return {
    commit: (next: string) => go(commit(ref.current!, next)),
    undo: () => go(undo(ref.current!)),
    redo: () => go(redo(ref.current!)),
    canUndo: h.past.length > 0,
    canRedo: h.future.length > 0,
  };
}
