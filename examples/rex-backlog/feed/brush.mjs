// A brush for the timeline: text, shapes, icons and the agents' faces. Text is placed by its baseline, a face
// or a box by its top left corner, and an icon by its middle.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { GlobalFonts, Path2D } from "@napi-rs/canvas";
import { drawMark, facesByHandle } from "./faces.mjs";

const { resolve } = createRequire(import.meta.url);
for (const weight of [400, 500, 600, 700]) {
  const file = resolve(`@fontsource/libre-franklin/files/libre-franklin-latin-${weight}-normal.woff2`);
  GlobalFonts.registerFromPath(file, `libre-franklin ${weight}`);
}
const FALLBACK = `"Noto Sans", "Noto Sans Symbols2", "Noto Color Emoji", sans-serif`;

export const COLOR = {
  ink: "#ffffff",
  dim: "#999999",
  rule: "#333333",
  side: "#262626",
  panel: "#0c0c0c",
  lit: "#141414",
  hover: "#070707",
  dark: "#0b0b0b",
  link: "#4a99e9",
  gold: "#e2b83b",
  pink: "#e8357f",
  green: "#35b87f",
  amber: "#ffb224",
  red: "#ff7b72",
  purple: "#a78bfa",
};

export const AGENT = {
  lead: { name: "Main agent", color: "#1f1f1f", mark: "#ffffff" },
  you: { name: "You", color: "#3a3f47", mark: "#ffffff" },
  claude: { name: "Claude Code", color: "#d97757", mark: "#3b1a0f", paper: "#f9e9cc" },
  codex: { name: "Codex", color: "#8b7cf6", mark: "#17123b", paper: "#e6e1fa" },
  pi: { name: "Pi", color: "#ec5fa4", mark: "#3b0b22", paper: "#fbdfea" },
};

const icons = new Map();

/** An icon of the Lucide set, as a path 24 across. */
function iconPath(name) {
  if (icons.has(name)) return icons.get(name);
  const svg = readFileSync(resolve(`lucide-static/icons/${name}.svg`), "utf8");
  const path = new Path2D();
  for (const [, tag, attributes] of svg.matchAll(/<(path|circle|rect|line|polyline)\s([^>]*)\/>/g)) {
    const a = Object.fromEntries([...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const n = (key) => Number(a[key] ?? 0);
    const shape = new Path2D(tag === "path" ? a.d : undefined);
    if (tag === "circle") shape.arc(n("cx"), n("cy"), n("r"), 0, 2 * Math.PI);
    if (tag === "rect") shape.roundRect(n("x"), n("y"), n("width"), n("height"), n("rx"));
    if (tag === "line") {
      shape.moveTo(n("x1"), n("y1"));
      shape.lineTo(n("x2"), n("y2"));
    }
    if (tag === "polyline") shape.addPath(new Path2D(`M${a.points}`));
    path.addPath(shape);
  }
  icons.set(name, path);
  return path;
}

export class Brush {
  constructor(ctx) {
    this.ctx = ctx;
  }

  font(size, weight = 400) {
    this.ctx.font = `${size}px "libre-franklin ${weight}", ${FALLBACK}`;
    return this;
  }

  mono(size) {
    this.ctx.font = `${size}px "DejaVu Sans Mono", Menlo, monospace`;
    return this;
  }

  width(text) {
    return this.ctx.measureText(text).width;
  }

  /** Draws text, and returns where it ends. */
  text(text, x, y, color = COLOR.ink, align = "left") {
    this.ctx.fillStyle = color;
    this.ctx.textAlign = align;
    this.ctx.fillText(text, x, y);
    this.ctx.textAlign = "left";
    return x + this.width(text);
  }

  /** Cuts a text to `width`. */
  fit(text, width) {
    if (this.width(text) <= width) return text;
    let cut = text;
    while (cut && this.width(`${cut}…`) > width) cut = cut.slice(0, -1);
    return `${cut.trimEnd()}…`;
  }

  /** Breaks a text into lines, `most` of them at most. */
  wrap(text, width, most = Infinity) {
    const lines = [];
    for (const paragraph of text.split("\n")) {
      let line = "";
      for (const word of paragraph.split(" ")) {
        const longer = line ? `${line} ${word}` : word;
        if (line && this.width(longer) > width) {
          lines.push(line);
          line = word;
        } else {
          line = longer;
        }
      }
      lines.push(this.fit(line, width));
    }
    if (lines.length <= most) return lines;
    return [...lines.slice(0, most - 1), this.fit(`${lines[most - 1]} …`, width)];
  }

  box(x, y, w, h, radius, fill, stroke) {
    const { ctx } = this;
    if (fill) {
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, radius);
      ctx.fillStyle = fill;
      ctx.fill();
    }
    if (stroke) {
      ctx.beginPath();
      ctx.roundRect(x + 0.75, y + 0.75, w - 1.5, h - 1.5, radius);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }
  }

  fill(x, y, w, h, color) {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(x, y, w, h);
  }

  dot(x, y, radius, color) {
    this.ctx.fillStyle = color;
    this.ctx.beginPath();
    this.ctx.arc(x, y, radius, 0, 2 * Math.PI);
    this.ctx.fill();
  }

  icon(name, x, y, size, color = COLOR.ink, { solid = false } = {}) {
    const { ctx } = this;
    const path = iconPath(name);
    ctx.save();
    ctx.translate(x - size / 2, y - size / 2);
    ctx.scale(size / 24, size / 24);
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    if (solid) ctx.fill(path);
    ctx.stroke(path);
    ctx.restore();
  }

  /** Draws an image to fill a box with round corners, cut at its edges. */
  image(image, x, y, w, h, radius) {
    const { ctx } = this;
    const scale = Math.max(w / image.width, h / image.height);
    const cut = { w: w / scale, h: h / scale };
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.clip();
    ctx.drawImage(image, (image.width - cut.w) / 2, (image.height - cut.h) / 2, cut.w, cut.h, x, y, w, h);
    ctx.restore();
  }

  /** The mark of a harness, `size` across, around x,y. */
  mark(agent, x, y, size, color) {
    this.ctx.save();
    this.ctx.translate(x, y);
    drawMark(this.ctx, agent, size, color);
    this.ctx.restore();
  }

  /** An agent's face. One with a picture of its own wears its harness's mark as a badge. */
  face(agent, handle, x, y, size) {
    const { color, mark } = AGENT[agent];
    const picture = facesByHandle.get(handle);
    if (!picture) {
      this.box(x, y, size, size, agent === "lead" ? size / 10 : size / 2, color);
      return this.mark(agent, x + size / 2, y + size / 2, size, mark);
    }
    this.image(picture, x, y, size, size, size / 2);
    const middle = size * 0.86;
    const badge = size * 0.42;
    this.dot(x + middle, y + middle, badge / 2 + 2, "#000");
    this.dot(x + middle, y + middle, badge / 2, color);
    this.mark(agent, x + middle, y + middle, badge, mark);
  }
}
