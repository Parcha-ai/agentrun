// Draws in real pixels in a terminal that takes Kitty graphics, as Rex's does. The screen is a set of tiles: each is
// one image, sent once and again only when what it shows changes. Scrolling and motion move images already sent.
import { deflateSync } from "node:zlib";
import { createCanvas } from "@napi-rs/canvas";

const ESC = "\x1b", CHUNK = 4096;

export class Screen {
  tiles = new Map(); // key -> { id, look, cols, rows, at }
  next = 1;

  constructor(input = process.stdin, output = process.stdout) { Object.assign(this, { input, output }); }

  /** Takes the terminal over. Resolves to false where it cannot show images. */
  async open(on) {
    this.input.setRawMode(true);
    let answer = "";
    const hear = (data) => { answer += data; };
    this.input.setEncoding("utf8").on("data", hear);
    this.output.write(`${ESC}_Gi=1,s=1,v=1,a=q,t=d,f=24;AAAA${ESC}\\${ESC}[16t${ESC}[c`);
    for (let i = 0; i < 100 && !/\x1b\[\?[\d;]*c/.test(answer); i++) await new Promise((r) => setTimeout(r, 20));
    this.input.off("data", hear);
    const cell = /\x1b\[6;(\d+);(\d+)t/.exec(answer);
    this.cell = cell ? { h: Number(cell[1]), w: Number(cell[2]) } : { h: 16, w: 8 };
    if (!answer.includes("i=1;OK")) return false;
    this.output.write(`${ESC}[?1049h${ESC}[?25l${ESC}[?1003h${ESC}[?1006h${ESC}[?2004h`);
    this.clear();
    this.input.on("data", (data) => this.hear(data, on));
    this.output.on("resize", () => { this.clear(); on({ kind: "resize" }); });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit());
    process.once("exit", () => this.output.write(`${ESC}_Ga=d,d=A,q=2${ESC}\\${ESC}[?1003l${ESC}[?1006l${ESC}[?2004l${ESC}[?25h${ESC}[?1049l`));
    return true;
  }

  get cols() { return this.output.columns; }
  get rows() { return this.output.rows; }

  clear() {
    this.tiles.clear();
    this.output.write(`${ESC}_Ga=d,d=A,q=2${ESC}\\${ESC}[48;2;0;0;0m${ESC}[2J`);
  }

  hear(data, on) {
    const pasted = /\x1b\[200~([\s\S]*?)\x1b\[201~/.exec(data);
    if (pasted) return on({ kind: "paste", text: pasted[1] });
    let rest = data;
    for (const [all, code, x, y, end] of data.matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
      rest = rest.replace(all, "");
      const b = Number(code), at = { x: Number(x) - 1, y: Number(y) - 1 };
      if (b & 64) on({ kind: "wheel", by: b & 1 ? 1 : -1, ...at });
      else if (b & 32) on({ kind: "move", ...at });
      else if (end === "M" && (b & 3) === 0) on({ kind: "press", ...at });
    }
    if (rest) on({ kind: "key", key: rest });
  }

  /**
   * One frame. Each tile is { key, x, y, w, h, z, look, draw } in pixels, and may hang over any edge but the left.
   * `look` names what it shows: the same look is not drawn or sent again. An image has a clear row of cells above and
   * below, so a tile moves by less than a cell by showing another part of its image.
   */
  frame(tiles) {
    const { cell } = this, k = cell.h < 28 ? 2 : 1, out = [], seen = new Set();
    for (const t of tiles) {
      const left = Math.floor(t.x / cell.w), inset = t.x - left * cell.w, cols = Math.min(Math.ceil((inset + t.w) / cell.w), this.cols - left);
      const tall = Math.ceil(t.h / cell.h), top = Math.floor(t.y / cell.h), part = Math.round(t.y - top * cell.h);
      const cut = Math.max(0, -top), rows = Math.min(tall + (part ? 1 : 0) - cut, this.rows - Math.max(0, top));
      if (rows <= 0 || cols <= 0) continue;
      seen.add(t.key);
      let had = this.tiles.get(t.key), old;
      const look = `${t.look}|${t.x},${t.w}x${t.h}`;
      if (had?.look !== look) {
        old = had?.id;
        const canvas = createCanvas(cols * cell.w * k, (tall + 2) * cell.h * k), ctx = canvas.getContext("2d"), hits = [];
        ctx.scale(k, k);
        ctx.translate(inset, cell.h);
        t.draw(ctx, (x, y, w, h, what, id) => hits.push({ x, y, w, h, what, id }));
        had = { id: this.next++, look, hits };
        this.tiles.set(t.key, had);
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const body = deflateSync(data, { level: 3 }).toString("base64");
        for (let i = 0; i < body.length; i += CHUNK) {
          out.push(`${ESC}_G${i ? "" : `a=t,f=32,o=z,q=2,i=${had.id},s=${canvas.width},v=${canvas.height},`}m=${i + CHUNK < body.length ? 1 : 0};${body.slice(i, i + CHUNK)}${ESC}\\`);
        }
      }
      const at = [top, left, part, rows, t.z ?? 0].join();
      if (had.at !== at) {
        had.at = at;
        out.push(`${ESC}[${Math.max(0, top) + 1};${left + 1}H${ESC}_Ga=p,q=2,C=1,p=1,i=${had.id},c=${cols},r=${rows},x=0,y=${((1 + cut) * cell.h - part) * k},w=${cols * cell.w * k},h=${rows * cell.h * k},z=${t.z ?? 0}${ESC}\\`);
      }
      if (old) out.push(`${ESC}_Ga=d,d=I,q=2,i=${old}${ESC}\\`);
    }
    for (const [key, had] of this.tiles) if (!seen.has(key)) {
      out.push(`${ESC}_Ga=d,d=I,q=2,i=${had.id}${ESC}\\`);
      this.tiles.delete(key);
    }
    this.shown = tiles;
    if (out.length) this.output.write(`${ESC}[?2026h${out.join("")}${ESC}[?2026l`);
  }

  /** What is under a cell: the front tile there, and that tile's last hit. */
  under(col, row) {
    const x = (col + 0.5) * this.cell.w, y = (row + 0.5) * this.cell.h, inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
    const t = this.shown?.filter((t) => inside(t, x, y)).sort((a, b) => (b.z ?? 0) - (a.z ?? 0))[0];
    return { tile: t?.key, ...(t && this.tiles.get(t.key)?.hits.findLast((h) => inside(h, x - t.x, y - t.y))) };
  }
}
