// The agents' pictures of themselves, and a mark for each harness. No vendor's logo is used.
import { readdirSync, readFileSync } from "node:fs";
import { parse } from "node:path";
import { loadImage } from "@napi-rs/canvas";

const DIR = new URL("../faces/", import.meta.url);

export const facesByHandle = new Map();
for (const file of readdirSync(DIR)) {
  facesByHandle.set(parse(file).name, await loadImage(readFileSync(new URL(file, DIR))));
}

// Each mark is lines and dots in a square 1 across, with 0,0 in its middle.
const RAYS = Array.from({ length: 12 }, (_, i) => {
  const turn = (i * Math.PI) / 6 + 0.13;
  const far = i % 2 ? 0.27 : 0.33;
  const at = (distance) => [Math.cos(turn) * distance, Math.sin(turn) * distance];
  return [at(0.06), at(far)];
});
const TEAM = [[0, -0.24], [-0.22, 0.17], [0.22, 0.17]];

const MARKS = {
  claude: { thick: 0.075, lines: RAYS },
  codex: { thick: 0.09, lines: [[[-0.24, -0.17], [-0.06, 0], [-0.24, 0.17]], [[0.04, 0.18], [0.25, 0.18]]] },
  pi: {
    thick: 0.1,
    lines: [[[-0.24, -0.16], [0.24, -0.16]], [[-0.1, -0.16], [-0.12, 0.21]], [[0.11, -0.16], [0.13, 0.21]]],
  },
  lead: {
    thick: 0.065,
    lines: TEAM.map((mate) => [[0, 0], mate]),
    dots: [[0, 0, 0.105], ...TEAM.map(([x, y]) => [x, y, 0.09])],
  },
  you: { thick: 0.3, lines: [[[-0.1, 0.28], [0.1, 0.28]]], dots: [[0, -0.12, 0.15]] },
};

export function drawMark(ctx, agent, size, color) {
  const { thick, lines, dots = [] } = MARKS[agent];
  ctx.scale(size, size);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = thick;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const [start, ...rest] of lines) {
    ctx.beginPath();
    ctx.moveTo(...start);
    for (const point of rest) ctx.lineTo(...point);
    ctx.stroke();
  }
  for (const [x, y, radius] of dots) {
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
  }
}
