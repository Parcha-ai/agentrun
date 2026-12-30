import { type MouseEvent, type RefObject, useLayoutEffect, useRef } from "react";

/** How long a place must have stood before a press on it is meant for it. */
export const STILL_MS = 500;

/** Keeps a press that was aimed at one answer from landing on another that just moved under it. Each `[data-still]` inside
 *  `box` names what its buttons answer; one that is new, or whose buttons stand somewhere else, takes no press until they
 *  have stood for `STILL_MS`, whatever moved them: a card that came or went, one that grew, or a page that just opened. A
 *  press counts from when the finger went down. The person's own scrolling moves nothing, and a press by keyboard goes
 *  through: its focus moves with its button. Give the result to `box`. */
export function useStill(box: RefObject<HTMLElement | null>) {
  const stood = useRef(new Map<string, { place: string; since: number }>());
  const down = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) { stood.current = new Map(); return; }
    const answers = () => [...el.querySelectorAll<HTMLElement>("[data-still]")];
    const read = () => {
      const before = stood.current, now = performance.now();
      const all = answers();
      let left = 0, top = 0;
      if (all.length) for (let up: HTMLElement | null = el; up; up = up.parentElement) { left += up.scrollLeft; top += up.scrollTop; }
      stood.current = new Map(all.map((at) => {
        // Where its buttons stand, not its own corner: an answer can move inside a card that stays.
        const name = at.dataset.still!, place = [...at.querySelectorAll("button")].map((b) => { const r = b.getBoundingClientRect(); return `${Math.round(r.left + left)} ${Math.round(r.top + top)}`; }).join();
        const was = before.get(name);
        return [name, { place, since: was?.place === place ? was.since : now }];
      }));
    };
    read();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(read);
    // Its parent too: what stands above the box can grow and push it down.
    for (const one of [el, el.parentElement ?? el, ...answers()]) sizes.observe(one);
    return () => sizes.disconnect();
  });
  return {
    onPointerDownCapture: () => { down.current = performance.now(); },
    onClickCapture: (e: MouseEvent<HTMLElement>) => {
      const began = down.current ?? performance.now();
      down.current = null;
      const at = (e.target as Element).closest("button")?.closest<HTMLElement>("[data-still]");
      // A click made by a key counts no presses.
      if (!at || e.detail === 0 || began - (stood.current.get(at.dataset.still!)?.since ?? -Infinity) >= STILL_MS) return;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}
