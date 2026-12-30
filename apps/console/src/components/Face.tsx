import { cn } from "@/lib/utils";

const SIZE = 7;

/** The cells of the face drawn from `name`: 7 by 7, its left half mirrored, the same for the same name. A row of eyes is
 *  kept free, and the top row holds one pair of ears. */
export function faceCells(name: string): [x: number, y: number][] {
  let h = 2166136261;
  for (const c of name) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const cells: [number, number][] = [];
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < 4; x++) {
    h = Math.imul(h ^ (h >>> 13), 1540483477) >>> 0;
    const on = y === 0 ? x === name.length % 2 || (x === 3 && name.length % 3 === 0)
      : y === 2 ? x === 0 || x === 2
      : (h >>> 9) % 100 < (x === 0 ? 34 : 52);
    if (!on) continue;
    cells.push([x, y]);
    if (x < 3) cells.push([SIZE - 1 - x, y]);
  }
  return cells;
}

/** An agent's face, drawn from its name in the colour of the text around it. The name stands beside it, so a screen reader
 *  hears only that. */
export function Face({ name, className }: { name: string; className?: string }) {
  return (
    <svg viewBox={`0 0 ${SIZE} ${SIZE}`} fill="currentColor" shapeRendering="crispEdges" aria-hidden="true" data-face={name} className={cn("size-8 shrink-0", className)}>
      {faceCells(name).map(([x, y]) => <rect key={`${x}.${y}`} x={x} y={y} width="1.03" height="1.03" />)}
    </svg>
  );
}
