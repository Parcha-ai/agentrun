// A brush: text, icons, the agents' faces, and the picture on a fix's card. Everything is drawn here; no vendor's logo is used.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createCanvas, GlobalFonts, loadImage, Path2D } from "@napi-rs/canvas";

const need = createRequire(import.meta.url);
const face = (family, weight) => GlobalFonts.registerFromPath(need.resolve(`@fontsource/${family}/files/${family}-latin-${weight}-normal.woff2`), `${family} ${weight}`);
for (const weight of [400, 500, 600, 700]) face("libre-franklin", weight);
face("inter", 900);

export const C = { ink: "#ffffff", dim: "#999999", faint: "#4d4d4d", side: "#262626", rule: "#333333", edge: "#1d1d1d", pill: "#141414", hover: "#070707", link: "#4a99e9", gold: "#e2b83b", pink: "#e8357f", green: "#35b87f", amber: "#ffb224", red: "#e0362f" };
export const AGENT = {
  lead: { name: "Main agent", color: "#1f1f1f", dark: "#ffffff" },
  claude: { name: "Claude Code", color: "#d97757", dark: "#3b1a0f", paper: "#f9e9cc", inks: ["#1d2f66", "#e2532f"] },
  codex: { name: "Codex", color: "#8b7cf6", dark: "#17123b", paper: "#e6e1fa", inks: ["#2b1a6b", "#e0508f"] },
  you: { name: "You", color: "#3a3f47", dark: "#ffffff" },
  pi: { name: "Pi", color: "#ec5fa4", dark: "#3b0b22", paper: "#fbdfea", inks: ["#0f4a56", "#e2456b"] },
};

/** The agents' pictures of themselves, by handle. */
const faces = new Map();
const album = new URL("./faces/", import.meta.url);
for (const file of readdirSync(album)) faces.set(file.replace(/\.\w+$/, ""), await loadImage(readFileSync(new URL(file, album))));

const icons = new Map();
function icon(name) {
  if (!icons.has(name)) {
    const svg = readFileSync(need.resolve(`lucide-static/icons/${name}.svg`), "utf8"), path = new Path2D();
    for (const [, tag, attrs] of svg.matchAll(/<(path|circle|rect|line|polyline)\s([^>]*)\/>/g)) {
      const a = Object.fromEntries([...attrs.matchAll(/([\w-]+)="([^"]*)"/g)].map((m) => [m[1], m[1] === "d" || m[1] === "points" ? m[2] : Number(m[2])]));
      if (tag === "path") path.addPath(new Path2D(a.d));
      else if (tag === "circle") path.addPath(new Path2D(`M${a.cx - a.r} ${a.cy}a${a.r} ${a.r} 0 1 0 ${2 * a.r} 0a${a.r} ${a.r} 0 1 0 ${-2 * a.r} 0`));
      else if (tag === "line") path.addPath(new Path2D(`M${a.x1} ${a.y1}L${a.x2} ${a.y2}`));
      else if (tag === "polyline") path.addPath(new Path2D(`M${a.points}`));
      else { const p = new Path2D(); p.roundRect(a.x ?? 0, a.y ?? 0, a.width, a.height, a.rx ?? 0); path.addPath(p); }
    }
    icons.set(name, path);
  }
  return icons.get(name);
}

/** An agent's mark, `d` across, around 0,0. */
function mark(ctx, id, d) {
  const line = (...points) => { ctx.beginPath(); points.forEach(([x, y], i) => ctx[i ? "lineTo" : "moveTo"](x * d, y * d)); ctx.stroke(); };
  const dot = (x, y, r) => { ctx.beginPath(); ctx.arc(x * d, y * d, r * d, 0, 7); ctx.fill(); };
  ctx.lineCap = ctx.lineJoin = "round";
  if (id === "claude") { ctx.lineWidth = d * 0.075; for (let i = 0; i < 12; i++) { const t = (i * Math.PI) / 6 + 0.13, far = i % 2 ? 0.27 : 0.33; line([Math.cos(t) * 0.06, Math.sin(t) * 0.06], [Math.cos(t) * far, Math.sin(t) * far]); } }
  if (id === "codex") { ctx.lineWidth = d * 0.09; line([-0.24, -0.17], [-0.06, 0], [-0.24, 0.17]); line([0.04, 0.18], [0.25, 0.18]); }
  if (id === "pi") { ctx.lineWidth = d * 0.1; line([-0.24, -0.16], [0.24, -0.16]); line([-0.1, -0.16], [-0.12, 0.21]); line([0.11, -0.16], [0.13, 0.21]); }
  if (id === "you") { dot(0, -0.12, 0.15); ctx.beginPath(); ctx.arc(0, d * 0.34, d * 0.27, Math.PI, 0); ctx.fill(); }
  if (id === "lead") { ctx.lineWidth = d * 0.065; for (const [x, y] of [[0, -0.24], [-0.22, 0.17], [0.22, 0.17]]) { line([0, 0], [x, y]); dot(x, y, 0.09); } dot(0, 0, 0.105); }
}

const pictures = new Map();
/** The picture on a fix's card: the agent's mark on two halftone discs. */
function picture(id) {
  if (!pictures.has(id)) {
    const w = 340, h = 222, k = 2, out = createCanvas(w * k, h * k), ctx = out.getContext("2d"), a = AGENT[id];
    ctx.scale(k, k);
    [[196, 118, 104, a.inks[1], 0.5], [118, 120, 116, a.inks[0], -0.4]].forEach(([cx, cy, r, ink, turn], layer) => {
      const plate = createCanvas(w, h), p = plate.getContext("2d");
      p.translate(cx, cy); p.strokeStyle = p.fillStyle = "#fff"; mark(p, id, r * 2.15);
      const inMark = p.getImageData(0, 0, w, h).data;
      if (layer) { ctx.globalCompositeOperation = "destination-out"; ctx.beginPath(); ctx.arc(cx, cy, r + 2, 0, 7); ctx.fill(); ctx.globalCompositeOperation = "source-over"; }
      ctx.fillStyle = ink;
      const step = 3.6, cos = Math.cos(turn), sin = Math.sin(turn);
      for (let i = -60; i < 60; i++) for (let j = -60; j < 60; j++) {
        const x = cx + (i * cos - j * sin) * step, y = cy + (i * sin + j * cos) * step, far = Math.hypot(x - cx, y - cy) / r;
        if (far > 1 || x < 0 || y < 0 || x >= w || y >= h) continue;
        const lit = Math.hypot(x - cx + r * 0.35, y - cy + r * 0.45) / (r * 1.5), marked = inMark[(Math.floor(y) * w + Math.floor(x)) * 4 + 3] > 90;
        const tone = marked ? 0.12 : 0.42 + 0.62 * lit;
        ctx.beginPath(); ctx.arc(x, y, step * 0.72 * Math.sqrt(tone), 0, 7); ctx.fill();
      }
    });
    pictures.set(id, out);
  }
  return pictures.get(id);
}

/** Text is placed by its baseline; everything else by its top left corner. */
export function brush(ctx) {
  let spread = 0; // the screen this is drawn for thickens light text a little
  const g = {
    ctx,
    font(size, weight = 400) { spread = weight === 400 ? 0.35 : 0; ctx.font = `${size * 0.9865}px "libre-franklin ${weight}", "Noto Sans", "Noto Sans Symbols2", "Noto Color Emoji", sans-serif`; return g; },
    mono(size) { spread = 0; ctx.font = `${size}px "DejaVu Sans Mono", Menlo, monospace`; return g; },
    poster(size) { spread = 0; ctx.font = `${size}px "inter 900"`; return g; },
    width: (s) => ctx.measureText(s).width,
    text(s, x, y, color = C.ink, align = "left") {
      ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(s, x, y);
      if (spread) { ctx.strokeStyle = color; ctx.lineWidth = spread; ctx.strokeText(s, x, y); }
      ctx.textAlign = "left"; return x + g.width(s);
    },
    fit(s, w) { if (g.width(s) <= w) return s; while (s && g.width(`${s}…`) > w) s = s.slice(0, -1); return `${s.trimEnd()}…`; },
    wrap(s, w, most = 99) {
      const lines = [];
      for (const part of s.split("\n")) {
        let line = "";
        for (const word of part.split(" ")) {
          const longer = line ? `${line} ${word}` : word;
          if (line && g.width(longer) > w) { lines.push(line); line = word; } else line = longer;
        }
        lines.push(g.fit(line, w));
      }
      if (lines.length <= most) return lines;
      let last = lines[most - 1];
      while (last && g.width(`${last}…`) > w) last = last.slice(0, -1);
      return [...lines.slice(0, most - 1), `${last}…`];
    },
    /** A line whose #tickets, @names, `code` and `links` read as links. `at(x, width, link)` is told where each of `links` is. */
    rich(s, x, y, links, at) {
      for (const part of s.split(/(`[^`]*`|(?<![\w.])[@#]\w+|\S+\u2060)/)) {
        const link = links?.get(part), from = x;
        x = g.text(part.replace(/[`\u2060]/g, ""), x, y, link || /^(`.*`|[@#]\w+)$/.test(part) ? C.link : C.ink);
        if (link) at?.(from, x - from, link);
      }
    },
    box(x, y, w, h, r, fill, stroke, thick = 1) { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); if (fill) { ctx.fillStyle = fill; ctx.fill(); } if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = thick; ctx.stroke(); } },
    fill(x, y, w, h, color) { ctx.fillStyle = color; ctx.fillRect(x, y, w, h); },
    dot(x, y, r, color) { ctx.fillStyle = color; ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fill(); },
    /** An icon, `size` across, around x,y. */
    icon(name, x, y, size, color = C.ink, { thick = 1.9, solid } = {}) {
      ctx.save(); ctx.translate(x - size / 2, y - size / 2); ctx.scale(size / 24, size / 24); ctx.lineWidth = thick; ctx.lineCap = ctx.lineJoin = "round"; ctx.strokeStyle = ctx.fillStyle = color;
      if (solid) ctx.fill(icon(name));
      ctx.stroke(icon(name)); ctx.restore();
    },
    /** An agent's face: a disc for a worker, a square for the main agent. One with a picture wears its harness as a badge. */
    face(id, x, y, d, handle) {
      const a = AGENT[id], own = faces.get(handle);
      if (own) {
        ctx.save(); ctx.beginPath(); ctx.arc(x + d / 2, y + d / 2, d / 2, 0, 7); ctx.clip(); ctx.drawImage(own, x, y, d, d); ctx.restore();
        const b = d * 0.42; g.dot(x + d * 0.86, y + d * 0.86, b / 2 + 2, "#000"); return g.face(id, x + d * 0.86 - b / 2, y + d * 0.86 - b / 2, b);
      }
      g.box(x, y, d, d, id === "lead" ? d * 0.1 : d / 2, a.color);
      ctx.save(); ctx.translate(x + d / 2, y + d / 2); ctx.strokeStyle = ctx.fillStyle = a.dark; mark(ctx, id, d); ctx.restore();
    },
    mark(id, x, y, d, color) { ctx.save(); ctx.translate(x, y); ctx.strokeStyle = ctx.fillStyle = color; mark(ctx, id, d); ctx.restore(); },
    badge(x, y, d, color) {
      ctx.save(); ctx.translate(x, y); ctx.fillStyle = color;
      for (let i = 0; i < 8; i++) { const t = (i * Math.PI) / 4; ctx.beginPath(); ctx.arc(Math.cos(t) * d * 0.33, Math.sin(t) * d * 0.33, d * 0.17, 0, 7); ctx.fill(); }
      ctx.beginPath(); ctx.arc(0, 0, d * 0.36, 0, 7); ctx.fill();
      ctx.strokeStyle = "#000"; ctx.lineWidth = d * 0.11; ctx.lineCap = ctx.lineJoin = "round"; ctx.beginPath(); ctx.moveTo(-d * 0.18, d * 0.02); ctx.lineTo(-d * 0.05, d * 0.15); ctx.lineTo(d * 0.19, -d * 0.13); ctx.stroke(); ctx.restore();
    },
    /** A fix's card, 355 tall: its title as a poster, what went out and what came in as arrows, and what it was for. */
    fix(card, x, y, w, plus, minus) {
      const a = AGENT[card.agent], [cool, warm] = a.inks;
      ctx.save(); ctx.beginPath(); ctx.roundRect(x, y, w, 355, 20); ctx.clip(); ctx.translate(x, y);
      g.fill(0, 0, w, 355, a.paper);
      ctx.drawImage(picture(card.agent), w - 352, 2, 340, 222);
      const arrow = (x1, y1, x2, y2, color, said) => {
        const long = Math.hypot(x2 - x1, y2 - y1);
        ctx.save(); ctx.translate(x1, y1); ctx.rotate(Math.atan2(y2 - y1, x2 - x1)); ctx.fillStyle = color; ctx.beginPath();
        ctx.moveTo(0, 0); ctx.lineTo(long - 34, -8); ctx.lineTo(long - 38, -21); ctx.lineTo(long, 0); ctx.lineTo(long - 38, 21); ctx.lineTo(long - 34, 8); ctx.fill();
        g.poster(15); g.text(said, long - 40, 5, a.paper, "right"); ctx.restore();
      };
      arrow(w - 286, 116, w - 10, 20, warm, `−${minus}`); arrow(w - 286, 116, w - 8, 116, cool, `+${plus}`);
      g.poster(61); ctx.letterSpacing = "-4px";
      g.wrap(card.title, w * 0.53, 3).forEach((line, i) => { ctx.lineWidth = 9; ctx.lineJoin = "round"; ctx.strokeStyle = a.paper; ctx.strokeText(line, 21, 78 + i * 57); g.text(line, 21, 78 + i * 57, "#0b0b0b"); });
      ctx.letterSpacing = "0px";
      const fade = ctx.createLinearGradient(0, 140, 0, 222); fade.addColorStop(0, `${a.paper}00`); fade.addColorStop(0.85, a.paper);
      ctx.fillStyle = fade; ctx.fillRect(0, 140, w, 84);
      g.icon(card.column === "done" ? "git-merge" : "git-pull-request", 29, 220, 16, "#4c4a45"); g.font(18); g.text(card.pr ? `Pull request #${card.pr.number}` : `Branch ticket-${card.id}`, 44, 226, "#4c4a45");
      g.font(27, 700); g.text(g.fit(card.title, w - 44), 21, 266, "#0b0b0b");
      g.font(20); g.wrap(card.about, w - 44, 2).forEach((line, i) => g.text(line, 21, 300 + i * 26.5, "#4c4a45"));
      ctx.restore();
    },
  };
  return g;
}
