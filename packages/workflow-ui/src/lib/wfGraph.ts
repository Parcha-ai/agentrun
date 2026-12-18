import { format, kindLabel, type Labels, workflowLabels } from "../labels";
// The workflow graph, drawn into an SVG, with what the
// console adds on top. The shape comes from the paths alone: a chain is a spine, an escalate step an exit pill off it, a
// route or a parallel fans its branches out under its card and joins them, and a map, a loop or a child workflow is a
// frame around its body. The console adds: a decision node's provider and model, its question count and its image and
// web badges; a map's items as a grid of cells, one per item, each in its state; a decision's verdict on its card; and
// the selected node or item. Every label, branch name and value is data from a workflow document or a run: it reaches the
// drawing only as text nodes, and every attribute is a number, a fixed word or a node's path.
import { mcpCallTool } from "./mcpTool";
import { kindWithModel, ranOnWords } from "./nodeModel";
import type { NodeMeta } from "./workflowDoc";

export type GraphInput = { nodes: { path: string; kind: string; label?: string; via?: string }[] };
/** A map item's cell: its state, its name, and, once decided, its outcome (a route's branch), the probability behind it and
 *  the outcome's tone (good, warn, bad). */
/** `pAnswer`: the answer `p` is the probability of, for an item with no outcome (a judge's "no"), drawn before it. */
export type ItemMark = { index: number; status: string; label?: string; outcome?: string; p?: number; pNote?: string; pAnswer?: string; tone?: "good" | "warn" | "bad" };
export type GraphMarks = {
  diff?: { added?: string[]; edited?: string[]; moved?: string[]; removed?: { label: string; kind: string }[] };
  /** A state per path: done, working, failed, escalated, stopped, not-run, review, pending. */
  status?: Record<string, string>;
  fired?: string | null;
  taken?: string[];
  meta?: Record<string, NodeMeta>;
  items?: Record<string, ItemMark[]>;
  verdict?: Record<string, string>;
  selected?: { path: string; item?: number | null } | null;
  /** What a run's model nodes ran on, by path: the model, and the tier the node asked for when it named one. */
  ran?: Record<string, { model: string; tier?: string }>;
};

const NS = "http://www.w3.org/2000/svg";
const PAD = 16, W = 240, H = 40, HD = 58, GAP = 16, ROW = 26, PILL = 18, TICK = 14, FAN = 16, NAMES = 26, JOIN = 14, BRANCH_GAP = 22, FRAME = 14, LINE = 16;
const CELL = 16, CELL_GAP = 4, COLS = 10, CAPTION = 18;
// A map of up to RICH items draws named cells: the item's name, its outcome and the probability behind it.
const RICH = 30, RCOLS = 5, RW = 124, RH = 34, RGAP = 4, NAME = 10 * 0.6;
// Text is sized by its length: the monospace face advances 0.6em a character (the tags' tracking adds .06em).
const LABEL = 12.5 * 0.6, SMALL = 10.5 * 0.6, NOTE = 11 * 0.6, TAG = 9 * 0.66, VERDICT = 10.5 * 0.6;

const WHO: Record<string, string> = {
  agent: "agent", decide: "agent", extract: "agent", report: "agent", artifact: "agent",
  judge: "jev", pick: "jev", sift: "jev", route: "jev",
  call: "tool", code: "code", escalate: "exit",
  chain: "control", parallel: "control", map: "control", loop: "control", workflow: "control",
};
const STATES = new Set(["done", "working", "held", "failed", "escalated", "stopped", "not-run", "review", "pending"]);
export function stateWord(words: Labels, state: string): string {
  if (state === "held") return words.heldShort;
  if (state === "not-run") return words.notRun.toLowerCase();
  return STATES.has(state) ? words[state as keyof Labels].toLowerCase() : state;
}

const itemState = (it: ItemMark) => STATES.has(it.status) ? it.status : "pending";
const cardState = (words: Labels, state: string) => state === "pending" || state === "not-run" ? "" : stateWord(words, state);

type Node = { path: string; kind: string; label: string; via: string };
type Kid = { node: Node; order: number; name: string | null };
type Box = { w: number; h: number; cx: number; exit?: boolean; place: (x: number, y: number) => void };
/** The room around the nodes: the drawing's edge, between a chain's steps, between branches, over a branch's name,
 *  under the branches, inside a frame. An editor asks for more, for the controls it draws between the nodes. */
type Room = { pad: number; gap: number; branchGap: number; names: number; join: number; frame: number };
const ROOM: Room = { pad: PAD, gap: GAP, branchGap: BRANCH_GAP, names: NAMES, join: JOIN, frame: FRAME };
// Across a frame or branch join, controls on either side are 20px tall even at the editor's minimum scale (0.55).
const ROOMY: Room = { pad: 32, gap: 36, branchGap: 48, names: NAMES + 22, join: 40, frame: 40 };

type Rect = { x: number; y: number; w: number; h: number };
/** Where the drawing put each node: its whole box (`cx` its spine, from the box's left), and its card or exit pill. A
 *  chain with steps has a box and no card. */
export type GraphLayout = { w: number; h: number; boxes: Record<string, Rect & { cx: number }>; cards: Record<string, Rect> };
type Ctx = { words: Labels; svg: SVGSVGElement; kids: Record<string, Kid[]>; marks: GraphMarks; taken: Set<string>; room: Room; boxes: GraphLayout["boxes"]; cards: GraphLayout["cards"] };

function el(tag: string, attrs: Record<string, string | number> | null, ...kids: (Node_ | string | null | undefined | (Node_ | string | null)[])[]): SVGElement {
  const n = document.createElementNS(NS, tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  for (const k of kids) add(n, k);
  return n;
}
type Node_ = SVGElement;
function add(n: SVGElement, kid: Node_ | string | null | undefined | (Node_ | string | null)[]) {
  if (kid == null) return;
  if (Array.isArray(kid)) { for (const k of kid) add(n, k); return; }
  n.appendChild(typeof kid === "string" ? document.createTextNode(kid) : kid);
}
const clip = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);
/** A verdict clipped in its words, never its number: "advertises_prohib… 0.03". */
const clipVerdict = (t: string, max: number) => {
  const m = /^(.*) (\d\.\d\d)$/.exec(t);
  return !m || t.length <= max ? clip(t, max) : `${clip(m[1], Math.max(2, max - m[2].length - 1))} ${m[2]}`;
};
const fits = (w: number, adv: number) => Math.max(2, Math.floor(w / adv));
const wide = (t: string, adv: number) => Math.ceil(t.length * adv);
const wire = (x1: number, y1: number, x2: number, y2: number, kind?: string) => el("line", { x1, y1, x2, y2, class: kind ? `wire ${kind}` : "wire" });

/** Each node's children by its path: a chain's steps in order, a route's branches with their names, a parallel's
 *  branches, a map's or a loop's body, a child workflow's root. */
function treeOf(nodes: Node[]) {
  const byPath: Record<string, Node> = {};
  const kids: Record<string, Kid[]> = {};
  for (const n of nodes) byPath[n.path] = n;
  const kindAt = (p: string) => byPath[p]?.kind ?? "";
  for (const node of nodes) {
    let m: RegExpExecArray | null;
    const kid: Kid = { node, order: 0, name: null };
    let parent: string | null = null;
    if ((m = /^(.*)\/steps\/(\d+)$/.exec(node.path)) && kindAt(m[1]) === "chain") { parent = m[1]; kid.order = Number(m[2]); }
    else if ((m = /^(.*)\/branches\/([^/]*)\/body$/.exec(node.path)) && kindAt(m[1]) === "route") { parent = m[1]; kid.name = m[2].replace(/~1/g, "/").replace(/~0/g, "~"); }
    else if ((m = /^(.*)\/branches\/(\d+)$/.exec(node.path)) && kindAt(m[1]) === "parallel") { parent = m[1]; kid.order = Number(m[2]); }
    else if ((m = /^(.*)\/body$/.exec(node.path)) && (kindAt(m[1]) === "map" || kindAt(m[1]) === "loop")) parent = m[1];
    else if ((m = /^(.*)\/workflow\/root$/.exec(node.path)) && kindAt(m[1]) === "workflow") parent = m[1];
    if (parent !== null) (kids[parent] ??= []).push(kid);
  }
  for (const k of Object.values(kids)) k.sort((a, b) => a.order - b.order);
  return { byPath, kids };
}

// The legend and the SVG must agree, including provider overrides and routes that ask no model.
function whoOf(node: Node, marks: GraphMarks) {
  const meta = marks.meta?.[node.path];
  if (meta?.decision && meta.provider) return meta.provider === "parallel" || meta.provider === "openrouter" ? meta.provider : "jev";
  if (node.kind === "route" && meta && !meta.decision) return "control";
  return WHO[node.kind] ?? "code";
}

function stateOf(path: string, marks: GraphMarks) {
  const raw = path === marks.fired ? "escalated" : marks.status?.[path];
  return raw && STATES.has(raw) ? raw : "";
}

function look(ctx: Ctx, path: string) {
  const { diff = {}, fired } = ctx.marks;
  const state = stateOf(path, ctx.marks);
  const tag = diff.added?.includes(path) ? "NEW" : diff.edited?.includes(path) ? "EDITED" : diff.moved?.includes(path) ? "MOVED" : "";
  const caption = tag === "NEW" ? ctx.words.newTag : tag === "EDITED" ? ctx.words.editedTag : tag === "MOVED" ? ctx.words.movedTag : "";
  return { state, tag, caption, fired: path === fired, selected: ctx.marks.selected?.path === path && ctx.marks.selected.item == null };
}

/** A node's group holds its own shapes only, so a state's class never reaches the nodes drawn inside it. */
function group(ctx: Ctx, node: Node, shape: string) {
  const l = look(ctx, node.path);
  const meta = ctx.marks.meta?.[node.path];
  const mcp = meta?.tool ? mcpCallTool(meta.tool) : null;
  const ran = ctx.marks.ran?.[node.path];
  const shownModel = meta?.decision ? (ran?.model ?? meta.model) : meta?.model;
  let title = `${node.label} (${kindLabel(ctx.words, node.kind).toLowerCase()}${mcp ? `: ${format(ctx.words.onServer, mcp)}, ${ctx.words.mcpHint.charAt(0).toLowerCase() + ctx.words.mcpHint.slice(1)}` : node.via ? ` ${ctx.words.viaLabel} ${node.via}` : ""}${meta?.provider ? `, ${meta.provider}${shownModel ? ` ${shownModel}` : ""}` : ""}${ran && !meta?.decision ? `, ${ranOnWords(ran, ctx.words)}` : ""})`;
  if (l.state) title += `: ${stateWord(ctx.words, l.state)}`;
  if (l.caption) title += `${l.state ? ", " : ": "}${l.caption.toLowerCase()}`;
  if (meta?.questions?.length) title += `\n${meta.questions.map((q) => `• ${q.text}`).join("\n")}`;
  const who = whoOf(node, ctx.marks);
  let cls = `node ${shape} who-${who}`;
  if (l.state) cls += ` ${l.state}`;
  if (l.fired) cls += " fired";
  if (l.tag) cls += ` ${l.tag.toLowerCase()}`;
  if (l.selected) cls += " selected";
  const g = el("g", { class: cls, "data-path": node.path }, el("title", null, title));
  ctx.svg.appendChild(g);
  return g;
}

const tagWidth = (word: string) => wide(word, TAG) + 10;
function tag(g: SVGElement, x: number, y: number, word: string, cls = "tag") {
  const w = tagWidth(word);
  add(g, [el("rect", { x, y, width: w, height: 13, class: `${cls}-box` }), el("text", { x: x + w / 2, y: y + 9.5, class: cls, "text-anchor": "middle" }, word)]);
  return w;
}

const isDecision = (ctx: Ctx, node: Node) => !!ctx.marks.meta?.[node.path]?.decision;
const cardH = (ctx: Ctx, node: Node) => (isDecision(ctx, node) ? HD : H);

/** A card: a square coloured by who works, the label, the kind (and a call's transport or tool: an MCP server's tool as
 *  "<tool> on <server>" with an MCP badge), the state's word or the verdict, the diff's tag on its top edge. A decision card adds a row: its provider, its model, and badges for images and
 *  the web. */
function card(ctx: Ctx, g: SVGElement, node: Node, x: number, y: number) {
  const l = look(ctx, node.path);
  const meta = ctx.marks.meta?.[node.path];
  const h = cardH(ctx, node);
  const verdict = ctx.marks.verdict?.[node.path];
  const word = cardState(ctx.words, l.state);
  const nq = meta?.questions?.length ?? 0;
  // An MCP server's tool (`mcp:<server>/<tool>`) reads as "<tool> on <server>", with an MCP badge; any other by its name.
  // A model node a run ran names its tier and the model it ran on; a decision's model is on its chip row.
  const mcp = meta?.tool ? mcpCallTool(meta.tool) : null;
  const ran = ctx.marks.ran?.[node.path];
  const name = kindLabel(ctx.words, node.kind).toLowerCase();
  const kind = (ran && !meta?.decision ? kindWithModel(name, ran, ctx.words) : name) + (mcp ? ` · ${format(ctx.words.onServer, mcp)}` : meta?.tool ? ` · ${meta.tool}` : node.via ? ` · ${node.via}` : "") + (meta?.decision && nq ? ` · ${nq} ${nq === 1 ? ctx.words.question : ctx.words.questions}` : "");
  const badges = [meta?.images?.length ? ctx.words.imageBadge : "", meta?.web ? ctx.words.webBadge : "", mcp ? ctx.words.mcpBadge : ""].filter(Boolean);
  const badgeW = badges.reduce((s, b) => s + tagWidth(b) + 4, 0);
  ctx.cards[node.path] = { x, y, w: W, h };
  if (l.selected) g.appendChild(el("rect", { x: x - 4, y: y - 4, width: W + 8, height: h + 8, class: "sel" }));
  add(g, [
    el("rect", { x, y, width: W, height: h, class: "box" }),
    el("rect", { x: x + 10, y: y + 9, width: 8, height: 8, class: "swatch" }),
    el("text", { x: x + 24, y: y + 17, class: "label" }, clip(node.label, fits(W - 34 - badgeW, LABEL))),
    el("text", { x: x + 24, y: y + 31, class: "kind" }, clip(kind, fits(W - 34 - (word ? wide(word, TAG) + 8 : 0), SMALL))),
    word ? el("text", { x: x + W - 10, y: y + 31, class: "state", "text-anchor": "end" }, word) : null,
  ]);
  let bx = x + W - 8;
  for (const b of badges.reverse()) { bx -= tagWidth(b); tag(g, bx, y + 7, b, "badge"); bx -= 4; }
  if (meta?.decision && meta.provider) {
    // The chip row: the provider, its model, and the verdict on the right (the verdict wins the room).
    const pw = tag(g, x + 24, y + 38, meta.provider, "chip");
    const v = verdict ? clipVerdict(verdict, fits(W - 44 - pw - 20, VERDICT)) : "";
    const room = W - 40 - pw - (v ? wide(v, VERDICT) + 10 : 0);
    // The model its provider answered with, once the run has it, else the one its definition names.
    const model = ran?.model ?? meta.model;
    if (model && room > 24) g.appendChild(el("text", { x: x + 24 + pw + 6, y: y + 47.5, class: "model" }, clip(model, fits(room, SMALL))));
    if (v) g.appendChild(el("text", { x: x + W - 10, y: y + 47.5, class: "verdict", "text-anchor": "end" }, v));
  } else if (verdict) g.appendChild(el("text", { x: x + W - 10, y: y + 17, class: "verdict", "text-anchor": "end" }, verdict));
  if (l.caption) tag(g, x + W - tagWidth(l.caption), y - 7, l.caption);
}

function leaf(ctx: Ctx, node: Node): Box {
  return { w: W, h: cardH(ctx, node), cx: W / 2, place: (x, y) => card(ctx, group(ctx, node, "card"), node, x, y) };
}

/** An exit: a pill off the spine at x, then its tag and its state's word. */
function exitRow(ctx: Ctx, node: Node, alone: boolean): Box {
  const l = look(ctx, node.path);
  // An exit that is done was passed by: its condition did not hold.
  const word = l.state === "done" ? ctx.words.passed : cardState(ctx.words, l.state);
  const text = clip(node.label === node.kind ? ctx.words.exit.toLowerCase() : `${ctx.words.exit.toLowerCase()}: ${node.label}`, 40);
  const pill = wide(text, SMALL) + 16;
  return {
    w: TICK + pill + (l.caption ? 6 + tagWidth(l.caption) : 0) + (word ? 6 + wide(word, TAG) : 0), h: ROW, cx: 0, exit: true,
    place: (x, y) => {
      const g = group(ctx, node, "exit");
      const mid = y + ROW / 2;
      let at = x + TICK + pill;
      ctx.cards[node.path] = { x: x + TICK, y: mid - PILL / 2, w: pill, h: PILL };
      if (alone) g.appendChild(wire(x, y, x, y + ROW, "spine"));
      if (l.selected) g.appendChild(el("rect", { x: x + TICK - 3, y: mid - PILL / 2 - 3, width: pill + 6, height: PILL + 6, class: "sel" }));
      add(g, [
        wire(x, mid, x + TICK, mid, "exit-wire"),
        el("rect", { x: x + TICK, y: mid - PILL / 2, width: pill, height: PILL, class: "exit-box" }),
        el("text", { x: x + TICK + 8, y: mid + 3.5, class: "exit-text" }, text),
      ]);
      if (l.caption) { tag(g, at + 6, mid - 6.5, l.caption); at += 6 + tagWidth(l.caption); }
      if (word) g.appendChild(el("text", { x: at + 6, y: mid + 3.5, class: "state" }, word));
    },
  };
}

/** A chain: its steps down one spine, from each card's bottom to the next card's top through the exits' rows between. */
function chainBox(ctx: Ctx, node: Node, kids: Kid[]): Box {
  const parts = kids.map((k) => (k.node.kind === "escalate" ? tracked(ctx, k.node.path, exitRow(ctx, k.node, false)) : layout(ctx, k.node)));
  const { gap } = ctx.room;
  // Only a chain that is itself a step has insert points both inside and outside its ends.
  const inset = ctx.room === ROOMY && /\/steps\/\d+$/.test(node.path) ? ctx.room.frame : 0;
  let left = W / 2, right = W / 2, h = -gap;
  for (const p of parts) { left = Math.max(left, p.cx); right = Math.max(right, p.w - p.cx); h += p.h + gap; }
  const w = left + right + 2 * inset;
  return {
    w, h: h + 2 * inset, cx: left + inset,
    place: (x, y) => {
      const g = group(ctx, node, "chain");
      const spine = x + left + inset;
      if (inset) g.appendChild(el("rect", { x, y, width: w, height: h + 2 * inset, class: "frame" }));
      let at = y + inset;
      let from: number | null = inset ? y : null;
      parts.forEach((p, i) => {
        if (i) at += gap;
        if (p.exit) { if (from === null) from = at; }
        else if (from !== null) g.appendChild(wire(spine, from, spine, at, "spine"));
        p.place(p.exit ? spine : spine - p.cx, at);
        at += p.h;
        if (!p.exit) from = at;
      });
      if ((inset || parts[parts.length - 1].exit) && from !== null) g.appendChild(wire(spine, from, spine, at + inset, "spine"));
    },
  };
}

/** A route or a parallel: its card, a bus its branches hang from (a route's named), and a join under the deepest. */
function fanBox(ctx: Ctx, node: Node, kids: Kid[]): Box {
  const ch = cardH(ctx, node);
  const branches = kids.map((kid) => ({ kid, box: layout(ctx, kid.node), x: 0, c: 0 }));
  let at = 0, deepest = 0;
  const { branchGap, names, join: joinH } = ctx.room;
  branches.forEach((b, i) => { if (i) at += branchGap; b.x = at; b.c = at + b.box.cx; at += b.box.w; deepest = Math.max(deepest, b.box.h); });
  const last = branches.length - 1;
  const mid = Math.round((branches[0].c + branches[last].c) / 2);
  const left = Math.min(0, mid - W / 2);
  const right = Math.max(at, mid + W / 2);
  const top = ch + FAN + names;
  const h = top + deepest + joinH;
  return {
    w: right - left, h, cx: mid - left,
    place: (x, y) => {
      const g = group(ctx, node, "card");
      const o = x - left;
      const bus = y + ch + FAN;
      const join = y + h;
      card(ctx, g, node, o + mid - W / 2, y);
      g.appendChild(wire(o + mid, y + ch, o + mid, bus));
      if (last) add(g, [wire(o + branches[0].c, bus, o + branches[last].c, bus), wire(o + branches[0].c, join, o + branches[last].c, join)]);
      branches.forEach((b, i) => {
        const c = o + b.c;
        const path = b.kid.node.path;
        const taken = ctx.taken.has(path);
        g.appendChild(el("line", { x1: c, y1: bus, x2: c, y2: y + top, class: taken ? "wire branch taken" : "wire branch", "data-to": path }));
        if (b.kid.name !== null) {
          const room = (i < last ? branches[i + 1].c - 6 : b.x + b.box.w) - b.c - 12;
          const name = clip(b.kid.name, fits(room, SMALL));
          const text = el("text", { x: c + 6, y: bus + 15, class: taken ? "branch-name taken" : "branch-name" }, name);
          g.appendChild(name === b.kid.name ? text : el("g", null, el("title", null, b.kid.name), text));
        }
        g.appendChild(wire(c, y + top + b.box.h, c, join, taken ? "taken" : undefined));
        b.box.place(o + b.x, y + top);
      });
    },
  };
}

/** A cell's name: a file's or a page's name without its folder and extension, and a label that is text as it is. A
 *  label with a space is text unless it ends in a file's extension, so a sentence that names `/v2/events` keeps its
 *  head. */
const FILE_EXT = /\.(pdf|png|jpe?g|webp|gif|tiff?)$/i;
const shortName = (label: string) => {
  if (/\s/.test(label) && !FILE_EXT.test(label)) return label;
  return label.replace(/^.*\//, "").replace(FILE_EXT, "") || label;
};

/** A named cell: the item's name on top, its outcome (or its state) and the probability behind it under. */
function richCell(words: Labels, g: SVGElement, node: Node, it: ItemMark, x: number, y: number, picked: boolean) {
  const state = itemState(it);
  const name = it.label ? shortName(it.label) : `#${it.index + 1}`;
  const word = it.outcome ?? stateWord(words, state);
  const p = it.p !== undefined ? `${it.pAnswer ? `${clip(it.pAnswer, 8)} ` : ""}${it.p.toFixed(2)}` : "";
  const tip = `#${it.index + 1}${it.label ? ` ${it.label}` : ""}: ${stateWord(words, state)}${it.outcome ? `, ${it.outcome}` : ""}${it.pNote ? ` (${it.pNote})` : ""}`;
  const cell = el("g", { class: `rcell ${state}${it.tone ? ` tone-${it.tone}` : ""}${picked ? " picked" : ""}`, "data-path": node.path, "data-item": it.index },
    el("title", null, tip),
    el("rect", { x, y, width: RW, height: RH, class: "cell" }),
    el("rect", { x, y, width: 3, height: RH, class: "cell-edge" }),
    el("text", { x: x + 9, y: y + 14, class: "cell-name" }, clip(name, fits(RW - 14, NAME))),
    el("text", { x: x + 9, y: y + 27, class: "cell-out" }, clip(word, fits(RW - 18 - (p ? wide(p, NAME) + 6 : 0), NAME))),
    p ? el("text", { x: x + RW - 6, y: y + 27, class: "cell-p", "text-anchor": "end" }, p) : null);
  g.appendChild(cell);
}

/** A map's items: one cell per item (named cells for a short list, rows of ten small ones past it), and a count of them
 *  by state under the cells. */
function itemGrid(ctx: Ctx, node: Node) {
  const { words } = ctx;
  const items = ctx.marks.items?.[node.path] ?? [];
  if (!items.length) return null;
  const rich = items.length <= RICH;
  const [cw, chh, gap] = rich ? [RW, RH, RGAP] : [CELL, CELL, CELL_GAP];
  const cols = Math.min(items.length, rich ? RCOLS : COLS);
  const rows = Math.ceil(items.length / cols);
  const w = cols * (cw + gap) - gap;
  const h = rows * (chh + gap) - gap + CAPTION + (rich ? 4 : 0);
  const counts: Record<string, number> = {};
  for (const it of items) counts[it.status] = (counts[it.status] ?? 0) + 1;
  const tones: Record<string, number> = {};
  for (const it of items) if (it.outcome) tones[it.outcome] = (tones[it.outcome] ?? 0) + 1;
  const outcomes = Object.entries(tones).map(([o, n]) => `${n} ${o}`);
  const parts = [`${counts.done ?? 0}/${items.length} ${stateWord(words, "done")}`, counts.working ? `${counts.working} ${stateWord(words, "working")}` : "", counts.held ? `${counts.held} ${stateWord(words, "held")}` : "", counts.failed ? `${counts.failed} ${stateWord(words, "failed")}` : "", counts.review ? `${counts.review} ${stateWord(words, "review")}` : "", ...outcomes].filter(Boolean);
  const caption = parts.join(" · ");
  return {
    w: Math.max(w, wide(caption, SMALL)), h,
    place: (g: SVGElement, cx: number, y: number) => {
      const x0 = cx - w / 2;
      const sel = ctx.marks.selected;
      items.forEach((it, k) => {
        const x = x0 + (k % cols) * (cw + gap);
        const yy = y + Math.floor(k / cols) * (chh + gap);
        const state = itemState(it);
        const picked = sel?.path === node.path && sel.item === it.index;
        if (rich) { richCell(ctx.words, g, node, it, x, yy, picked); return; }
        add(g, el("rect", { x, y: yy, width: CELL, height: CELL, class: `cell ${state}${picked ? " picked" : ""}`, "data-path": node.path, "data-item": it.index },
          el("title", null, `#${it.index + 1}${it.label ? ` ${it.label}` : ""}: ${stateWord(words, state)}`)));
      });
      add(g, el("text", { x: cx, y: y + h - 4, class: "caption", "text-anchor": "middle" }, caption));
    },
  };
}

/** A map, a loop or a child workflow: its card on the top edge of a frame around its body; a map's item cells between. */
function frameBox(ctx: Ctx, node: Node, body: Node): Box {
  const inner = layout(ctx, body);
  const { frame } = ctx.room;
  const ch = cardH(ctx, node);
  const grid = node.kind === "map" ? itemGrid(ctx, node) : null;
  const gh = grid ? grid.h + frame : 0;
  const left = Math.max(W / 2, inner.cx, grid ? grid.w / 2 : 0) + frame;
  const right = Math.max(W / 2, inner.w - inner.cx, grid ? grid.w / 2 : 0) + frame;
  const h = ch + frame + gh + inner.h + frame;
  return {
    w: left + right, h, cx: left,
    place: (x, y) => {
      const g = group(ctx, node, "card");
      const c = x + left;
      add(g, el("rect", { x, y: y + ch / 2, width: left + right, height: h - ch / 2, class: "frame" }));
      if (grid) {
        add(g, wire(c, y + ch, c, y + ch + frame));
        add(g, wire(c, y + ch + frame + grid.h, c, y + ch + frame + gh));
      } else add(g, wire(c, y + ch, c, y + ch + frame));
      add(g, wire(c, y + ch + frame + gh + inner.h, c, y + h));
      card(ctx, g, node, c - W / 2, y);
      if (grid) {
        const cells = el("g", { class: "items" });
        grid.place(cells, c, y + ch + frame);
        g.appendChild(cells);
      }
      inner.place(c - inner.cx, y + ch + frame + gh);
    },
  };
}

/** How a node is drawn: an exit, a card with nothing inside, a chain (only the line its steps sit on, no box of its own),
 *  a fan of branches under its card, or a frame round its one body. The drawing and its node count both read it. */
function drawnAs(node: Node, kids: Kid[]): "exit" | "leaf" | "chain" | "fan" | "frame" {
  if (node.kind === "escalate") return "exit";
  if (!kids.length) return "leaf";
  if (node.kind === "chain") return "chain";
  if (node.kind === "route" || node.kind === "parallel") return "fan";
  return "frame";
}

/** `box`, its place written down in the layout as it is drawn. */
function tracked(ctx: Ctx, path: string, box: Box): Box {
  return { ...box, place: (x, y) => { ctx.boxes[path] = { x, y, w: box.w, h: box.h, cx: box.cx }; box.place(x, y); } };
}

function layout(ctx: Ctx, node: Node): Box {
  return tracked(ctx, node.path, layoutOf(ctx, node));
}

function layoutOf(ctx: Ctx, node: Node): Box {
  const kids = ctx.kids[node.path] ?? [];
  const as = drawnAs(node, kids);
  if (as === "exit") return exitRow(ctx, node, true);
  if (as === "leaf") return leaf(ctx, node);
  if (as === "chain") return chainBox(ctx, node, kids);
  if (as === "fan") return fanBox(ctx, node, kids);
  return frameBox(ctx, node, kids[0].node);
}

/** The nodes the drawing shows as boxes of their own (a card or an exit), laid out from the root: every node but a chain
 *  with steps, and a frame's one body only. The count every page prints beside a graph. */
function drawnNodes(graph: GraphInput | null | undefined) {
  const { byPath, kids } = treeOf(nodesOf(graph));
  const nodes: { node: Node; grid: boolean }[] = [];
  const visit = (node: Node) => {
    const children = kids[node.path] ?? [];
    const as = drawnAs(node, children);
    if (as !== "chain") nodes.push({ node, grid: as === "frame" && node.kind === "map" });
    if (as === "frame") visit(children[0].node);
    else if (as === "chain" || as === "fan") for (const child of children) visit(child.node);
  };
  if (byPath["/root"]) visit(byPath["/root"]);
  return nodes;
}

export const drawnNodeCount = (graph: GraphInput | null | undefined) => drawnNodes(graph).length;

export function legendOf(graph: GraphInput | null | undefined, marks: GraphMarks = {}) {
  const kinds = new Set<string>(), states = new Set<string>();
  for (const { node, grid } of drawnNodes(graph)) {
    kinds.add(whoOf(node, marks));
    const state = stateOf(node.path, marks);
    if (state) states.add(state);
    if (grid) for (const item of marks.items?.[node.path] ?? []) states.add(itemState(item));
  }
  return { kinds, states };
}

/** A count of nodes in words: "1 node", "4 nodes". */
export const nodesWord = (n: number) => `${n} ${n === 1 ? "node" : "nodes"}`;

/** The graph's nodes the drawing can place: each with a path and a kind. */
const nodesOf = (graph: GraphInput | null | undefined): Node[] => (graph && Array.isArray(graph.nodes) ? graph.nodes : [])
  .filter((n) => n && typeof n.path === "string" && typeof n.kind === "string")
  .map((n) => ({ path: n.path, kind: n.kind, label: String(n.label ?? n.kind), via: typeof n.via === "string" ? n.via : "" }));

/** Draws `graph` (the DSL's workflowGraph) into `svg` at its natural size, which CSS shrinks to fit and never grows.
 *  Drawing again clears the last. Returns the drawing's size and where it put each node. `roomy` leaves room between
 *  the nodes for the controls an editor draws over them. */
export function drawWorkflowGraph(svg: SVGSVGElement, graph: GraphInput | null | undefined, marks: GraphMarks = {}, { roomy = false, words = workflowLabels }: { roomy?: boolean; words?: Labels } = {}): GraphLayout {
  while (svg.firstChild) svg.removeChild(svg.firstChild);
  svg.classList.add("wf");
  const tree = treeOf(nodesOf(graph));
  const room = roomy ? ROOMY : ROOM;
  const { pad } = room;
  const boxes: GraphLayout["boxes"] = {}, cards: GraphLayout["cards"] = {};
  const size = (w: number, h: number): GraphLayout => {
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
    svg.style.setProperty("min-width", `${Math.min(w, 480)}px`);
    return { w, h, boxes, cards };
  };
  if (!tree.byPath["/root"]) return size(0, 0);
  const ctx: Ctx = { words, svg, kids: tree.kids, marks, taken: new Set(marks.taken ?? []), room, boxes, cards };
  const drawn = layout(ctx, tree.byPath["/root"]);
  drawn.place(pad, pad);
  let w = drawn.w, h = drawn.h;
  const removed = (marks.diff?.removed ?? []).map((r) => `${r.label} (${r.kind})`);
  if (removed.length) {
    const lines = [`${words.removed}:`, ...removed.map((t) => clip(t, fits(Math.max(w, 300), NOTE)))];
    const list = el("g", { class: "removed-list" }, el("title", null, `${words.removed}: ${removed.join(", ")}`));
    lines.forEach((line, i) => { list.appendChild(el("text", { x: pad, y: pad + h + 33 + i * LINE, class: "removed" }, line)); w = Math.max(w, wide(line, NOTE)); });
    svg.appendChild(list);
    h += 22 + lines.length * LINE;
  }
  return size(w + 2 * pad, h + 2 * pad);
}

/** What a click in the drawing names: an item cell (a map's path and the item's index) or a node's card. */
export function hitOf(target: EventTarget | null): { path: string; item: number | null } | null {
  const t = target as Element | null;
  const cell = t?.closest?.("[data-item]");
  if (cell) return { path: cell.getAttribute("data-path")!, item: Number(cell.getAttribute("data-item")) };
  const g = t?.closest?.("g[data-path]");
  if (!g || g.classList.contains("chain")) return null;
  return { path: g.getAttribute("data-path")!, item: null };
}
