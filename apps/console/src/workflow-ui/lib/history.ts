// The canvas's undo and redo, over the workflow's text: each step is the exact text it was, so going back gives the
// same bytes, however the text was written. A canvas edit is one step. The text also changes outside the canvas (typed
// in the editor, or set by the host); a run of those changes between two canvas edits is one step too, so an undo on
// the canvas goes back over the typing as a whole and never drops it. The text editor keeps its own undo for keystrokes.

export type History = {
  past: string[];
  present: string;
  future: string[];
  /** Whether the present came from outside the canvas, so the next outside change joins its step. */
  typing: boolean;
};

/** How many steps back the history keeps. */
export const HISTORY_LIMIT = 100;

export const startHistory = (text: string): History => ({ past: [], present: text, future: [], typing: false });

const push = (h: History, next: string, typing: boolean, limit: number): History =>
  ({ past: [...h.past, h.present].slice(-limit), present: next, future: [], typing });

/** A canvas edit: a step of its own. The text the history holds already is no step. */
export function commit(h: History, next: string, limit = HISTORY_LIMIT): History {
  return next === h.present ? h : push(h, next, false, limit);
}

/** The text as it is now, changed outside the canvas: the first change after a canvas edit (or an undo) opens a step,
 *  and the changes after it join that step. */
export function observe(h: History, text: string, limit = HISTORY_LIMIT): History {
  if (text === h.present) return h;
  return h.typing ? { ...h, present: text } : push(h, text, true, limit);
}

export function undo(h: History): History {
  if (!h.past.length) return h;
  return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future], typing: false };
}

export function redo(h: History): History {
  if (!h.future.length) return h;
  return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1), typing: false };
}
