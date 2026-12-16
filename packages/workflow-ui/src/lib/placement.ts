// Where a panel that hangs from a control opens: the canvas's palette and node menu, and a text field's suggestions.

/** The least room, in pixels, a panel keeps between itself and the edge of the view. */
export const MARGIN = 8;

/** The part of the view an element inside `el` shows in: the window, cut by each ancestor that clips or scrolls. What
 *  is past a scrolling ancestor's bottom is reached by scrolling it; what is over its top is not. */
export function viewOf(el: Element): { top: number; bottom: number; left: number; right: number } {
  let top = 0, bottom = window.innerHeight, left = 0, right = window.innerWidth;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const style = getComputedStyle(p);
    const clipsY = style.overflowY && style.overflowY !== "visible", clipsX = style.overflowX && style.overflowX !== "visible";
    if (!clipsY && !clipsX) continue;
    const r = p.getBoundingClientRect();
    if (clipsY) { top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom); }
    if (clipsX) { left = Math.max(left, r.left); right = Math.min(right, r.right); }
  }
  return { top, bottom, left, right };
}

/** How far left, in pixels, a panel `width` px wide (its margin included) whose left edge is at `left` in the window moves
 *  to end inside `view`'s right edge, never past its left edge: a node near the right of a phone's screen opens its menu
 *  over the node instead of past the screen's edge, where only a sideways scroll would reach it. */
export function shiftLeft(width: number, left: number, view: { left: number; right: number }): number {
  const over = left + width - view.right;
  return over <= 0 ? 0 : Math.max(0, Math.min(over, left - view.left - MARGIN));
}

/** Where a panel `height` px tall (its margin included) opens from a control whose top is at `top` in the window, when
 *  opening downward puts the panel's top `below` px under that: downward when `view` has the room for it there, else
 *  upward when it has the room above; with room for neither, downward, raised by `raise` px, as far as the view's top
 *  lets it, as what is over the view's top cannot be scrolled to. */
export function placement(height: number, top: number, below: number, view: { top: number; bottom: number }): { up: boolean; raise: number } {
  const roomBelow = view.bottom - (top + below), roomAbove = top - view.top;
  if (height <= roomBelow) return { up: false, raise: 0 };
  if (height <= roomAbove) return { up: true, raise: 0 };
  return { up: false, raise: Math.max(0, Math.min(height - roomBelow, top + below - view.top)) };
}
