// Draws in pixels in a terminal that takes Kitty graphics, as Rex's does. The screen is a set of tiles. Each is
// one image, sent once and again only when what it shows changes. Scrolling moves images already sent.
import { deflateSync } from "node:zlib";
import { setTimeout as sleep } from "node:timers/promises";
import { createCanvas } from "@napi-rs/canvas";

const ESC = "\x1b";
const CHUNK = 4096; // base64 characters in one graphics command
const DELETE_ALL = graphics("a=d,d=A,q=2");
// Whether it shows images, how large a cell is, and what every terminal answers, so that the wait ends.
const ASK = `${graphics("i=1,s=1,v=1,a=q,t=d,f=24", "AAAA")}${ESC}[16t${ESC}[c`;
const MODES = ["1003", "1006", "2004"]; // pointer moves, their long form, and marked pastes

function graphics(controls, data) {
  return `${ESC}_G${controls}${data === undefined ? "" : `;${data}`}${ESC}\\`;
}

const inside = (box, x, y) => x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h;

export class Screen {
  constructor(input = process.stdin, output = process.stdout) {
    this.input = input;
    this.output = output;
    this.sent = new Map(); // tile key -> { id, look, hits, place }
    this.nextId = 1;
    this.tiles = [];
    this.half = ""; // of a paste that is still coming in
  }

  get cols() {
    return this.output.columns;
  }

  get rows() {
    return this.output.rows;
  }

  /** Takes the terminal over, and tells `on` of every event. Resolves to false where it cannot show images. */
  async open(on) {
    this.input.setRawMode(true);
    this.input.setEncoding("utf8");
    let answer = "";
    const listen = (data) => {
      answer += data;
    };
    this.input.on("data", listen);
    this.output.write(ASK);
    for (let i = 0; i < 100 && !/\x1b\[\?[\d;]*c/.test(answer); i++) await sleep(20);
    this.input.off("data", listen);
    if (!answer.includes("i=1;OK")) return false;

    const [, h, w] = /\x1b\[6;(\d+);(\d+)t/.exec(answer) ?? [0, 16, 8];
    this.cell = { w: Number(w), h: Number(h) };
    const modes = (end) => MODES.map((mode) => `${ESC}[?${mode}${end}`).join("");
    this.output.write(`${ESC}[?1049h${ESC}[?25l${modes("h")}`);
    this.clear();
    this.input.on("data", (data) => this.hear(data, on));
    this.output.on("resize", () => {
      this.clear();
      on({ kind: "resize" });
    });
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => process.exit());
    process.once("exit", () => {
      this.output.write(`${DELETE_ALL}${modes("l")}${ESC}[?25h${ESC}[?1049l`);
    });
    return true;
  }

  clear() {
    this.sent.clear();
    this.output.write(`${DELETE_ALL}${ESC}[48;2;0;0;0m${ESC}[2J`);
  }

  /** Reads what the terminal sent: pastes, the pointer in SGR form, and keys. */
  hear(input, on) {
    const data = this.half + input;
    this.half = "";
    if (data.includes("\x1b[200~") && !data.includes("\x1b[201~")) {
      this.half = data;
      return;
    }
    const pasted = /\x1b\[200~([\s\S]*?)\x1b\[201~/.exec(data);
    if (pasted) return on({ kind: "paste", text: pasted[1] });
    const keys = data.replace(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g, (_, code, col, row, end) => {
      const button = Number(code);
      const at = { x: (Number(col) - 0.5) * this.cell.w, y: (Number(row) - 0.5) * this.cell.h };
      if (button & 64) on({ kind: "wheel", by: button & 1 ? 1 : -1, ...at });
      else if (button & 32) on({ kind: "move", ...at });
      else if (end === "M" && (button & 3) === 0) on({ kind: "press", ...at });
      return "";
    });
    if (keys) on({ kind: "key", key: keys });
  }

  /**
   * Shows one frame. Each tile is { key, x, y, w, h, z, look, draw } in pixels, and may hang over any edge but
   * the left. `look` names what it shows: a tile with the look it had is not drawn or sent again.
   */
  frame(tiles) {
    const out = [];
    const seen = new Set();
    for (const tile of tiles) {
      const place = this.placeOf(tile);
      if (!place) continue;
      seen.add(tile.key);
      const look = `${tile.look}|${tile.x},${tile.w}x${tile.h}`;
      const old = this.sent.get(tile.key);
      let sent = old;
      if (old?.look !== look) {
        const id = this.nextId++;
        sent = { id, look, hits: this.send(id, tile, place, out) };
        this.sent.set(tile.key, sent);
      }
      this.put(sent, place, tile.z, out);
      if (old && old !== sent) out.push(graphics(`a=d,d=I,q=2,i=${old.id}`));
    }
    for (const [key, { id }] of this.sent) {
      if (seen.has(key)) continue;
      out.push(graphics(`a=d,d=I,q=2,i=${id}`));
      this.sent.delete(key);
    }
    this.tiles = tiles;
    if (out.length) this.output.write(`${ESC}[?2026h${out.join("")}${ESC}[?2026l`);
  }

  /** The cells a tile covers, or undefined when it is out of view. */
  placeOf({ x, y, w, h }) {
    const { cell } = this;
    const left = Math.floor(x / cell.w);
    const top = Math.floor(y / cell.h);
    const inset = x - left * cell.w;
    const shift = Math.round(y - top * cell.h); // pixels below the top of its first row
    const tall = Math.ceil(h / cell.h);
    const above = Math.max(0, -top); // rows over the upper edge
    const cols = Math.min(Math.ceil((inset + w) / cell.w), this.cols - left);
    const rows = Math.min(tall + (shift ? 1 : 0) - above, this.rows - Math.max(0, top));
    if (rows <= 0 || cols <= 0) return undefined;
    return { left, top, inset, shift, tall, above, cols, rows };
  }

  /** Small cells are drawn at twice their size, so that text stays sharp. */
  get scale() {
    return this.cell.h < 28 ? 2 : 1;
  }

  /**
   * Draws a tile and sends its image. The image has a clear row of cells above and below, so that a tile can
   * move by less than a cell: another part of the same image is shown. Returns what clicks on it do.
   */
  send(id, tile, { cols, tall, inset }, out) {
    const { cell, scale } = this;
    const canvas = createCanvas(cols * cell.w * scale, (tall + 2) * cell.h * scale);
    const ctx = canvas.getContext("2d");
    const hits = [];
    ctx.scale(scale, scale);
    ctx.translate(inset, cell.h);
    tile.draw(ctx, (x, y, w, h, what, id) => hits.push({ x, y, w, h, what, id }));

    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const body = deflateSync(data, { level: 3 }).toString("base64");
    const size = `s=${canvas.width},v=${canvas.height}`;
    for (let i = 0; i < body.length; i += CHUNK) {
      const first = i ? "" : `a=t,f=32,o=z,q=2,i=${id},${size},`;
      const more = i + CHUNK < body.length ? 1 : 0;
      out.push(graphics(`${first}m=${more}`, body.slice(i, i + CHUNK)));
    }
    return hits;
  }

  /** Shows a sent image in its place, unless it is there already. */
  put(sent, { left, top, shift, above, cols, rows }, z, out) {
    const { cell, scale } = this;
    const place = [left, top, shift, rows, z].join();
    if (sent.place === place) return;
    sent.place = place;
    const y = ((1 + above) * cell.h - shift) * scale;
    const part = `x=0,y=${y},w=${cols * cell.w * scale},h=${rows * cell.h * scale}`;
    const cursor = `${ESC}[${Math.max(0, top) + 1};${left + 1}H`;
    out.push(cursor + graphics(`a=p,q=2,C=1,p=1,i=${sent.id},c=${cols},r=${rows},${part},z=${z}`));
  }

  /** What is under a point: the front tile there, and what a click on it does. */
  under({ x, y }) {
    const [tile] = this.tiles.filter((tile) => inside(tile, x, y)).sort((a, b) => b.z - a.z);
    if (!tile) return {};
    const hits = this.sent.get(tile.key)?.hits ?? [];
    const hit = hits.findLast((hit) => inside(hit, x - tile.x, y - tile.y));
    return { tile: tile.key, what: hit?.what, id: hit?.id };
  }
}
