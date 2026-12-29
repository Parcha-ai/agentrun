// The middle column: the tabs, the box that opens the main agent, and the posts, which glide to new places.
import { createCanvas } from "@napi-rs/canvas";
import { Brush, COLOR } from "./brush.mjs";
import { layOut, target } from "./post.mjs";
import { postsOf } from "./posts.mjs";
import { ago } from "./words.mjs";

export const TABS = [
  ["all", "For you"],
  ["blocked", "Needs you"],
  ["working", "Working"],
  ["review", "In review"],
  ["done", "Merged"],
];
export const BAR = 67.5; // the tabs
const COMPOSE = 87; // the box under them
const GLIDE_MS = 420;
const HOLD_MS = 6000; // the pointer rests on a post this long before new posts may move it

const ruler = new Brush(createCanvas(8, 8).getContext("2d"));

export class Column {
  constructor(pictures) {
    this.pictures = pictures;
    this.tab = "all";
    this.scroll = 0;
    this.items = [];
    this.fresh = []; // what is new, and waits behind the "Show posts" button
    this.places = new Map(); // post -> { from, to, since }: where it glides
    this.layouts = new Map();
    this.moving = false;
    this.farthest = 0; // it can scroll
  }

  /** Shows a tab from its top. */
  show(tab) {
    this.tab = tab;
    this.scroll = 0;
    this.places.clear();
    this.refresh();
  }

  /** Lets what is new in at once. */
  refresh() {
    this.items = [];
  }

  /**
   * Takes the board's news. While you point at a post, write or have scrolled, new posts wait behind a button
   * and those you see keep their places, so that nothing moves under you.
   */
  update(board, { typing, pointedAt }) {
    const latest = postsOf(board, this.tab);
    const held = typing || this.scroll > 4 || Date.now() - pointedAt < HOLD_MS;
    if (!this.items.length || !held) {
      this.items = latest;
      this.fresh = [];
      return;
    }
    const find = (items, id) => items.find((item) => item.id === id);
    const same = (a, b) => a && a.card?.column === b.card?.column && (a.id !== "lead" || a.at === b.at);
    this.fresh = latest.filter((item) => !same(find(this.items, item.id), item));
    this.items = this.items.map((old) => {
      const now = find(latest, old.id);
      return same(now, old) ? { ...now, at: old.at } : old;
    });
  }

  draw(tile, area, view) {
    this.scroll = Math.max(0, Math.min(this.scroll, this.farthest));
    this.drawTabs(tile, area, view);
    const height = this.drawPosts(tile, area, view);
    this.drawCompose(tile, area, view);
    if (this.fresh.length) this.drawFresh(tile, area, view);
    if (!height) this.drawEmpty(tile, area);
    this.farthest = Math.max(0, BAR + COMPOSE + height + 60 - area.h);
  }

  drawTabs(tile, { x, w }, { board, over }) {
    const tabs = TABS.map(([id, name]) => {
      const n = board.cards.filter((card) => card.column === id).length;
      return { id, name, n, on: id === this.tab, lit: over("tab", id) };
    });
    tile("tabs", { x, y: 0, w, h: BAR, z: 9 }, tabs, (g, hit) => {
      g.fill(0, BAR - 1.5, w, 1.5, COLOR.side);
      let at = 0;
      for (const { id, name, n, on, lit } of tabs) {
        const long = g.font(20, on ? 700 : 600).width(name) + 46 + (n ? 30 : 0);
        if (lit) g.fill(at, 0, long, BAR - 1.5, COLOR.lit);
        const end = g.text(name, at + 22, 40, on ? COLOR.ink : COLOR.dim);
        if (n) {
          const calls = id === "blocked";
          g.box(end + 8, 21.5, 25, 23, 11.5, calls ? COLOR.amber : "#242424");
          g.font(15, 700).text(String(n), end + 20.5, 38.5, calls ? COLOR.dark : COLOR.ink, "center");
        }
        if (on) g.box(at, 63.5, long, 4, 2, COLOR.ink);
        hit(at, 0, long, BAR, "tab", id);
        at += long;
      }
    });
  }

  drawCompose(tile, { x, w }, { over, note }) {
    const lit = over("lead");
    tile("compose", { x, y: BAR - this.scroll, w, h: COMPOSE, z: 3 }, [lit, note], (g, hit) => {
      g.fill(0, COMPOSE - 1.5, w, 1.5, COLOR.rule);
      g.face("lead", "main", 21.5, 16.5, 53);
      const text = note ?? "Tell the main agent what you want done";
      g.font(22).text(g.fit(text, w - 230), 90.5, 51, note ? COLOR.amber : COLOR.dim);
      g.box(w - 107, 19.5, 85, 47.5, 24, lit ? COLOR.ink : "#b2b2b2");
      g.font(20, 700).text("Talk", w - 64.5, 50, COLOR.dark, "center");
      hit(0, 0, w, COMPOSE, "lead");
    });
  }

  /** The button that lets new posts in. It floats, so that it moves nothing. */
  drawFresh(tile, { x, w }, { over }) {
    const n = this.fresh.length;
    const lit = over("fresh");
    const text = `Show ${n} post${n === 1 ? "" : "s"}`;
    const long = ruler.font(20, 600).width(text) + 48;
    const y = Math.max(BAR + 14, BAR + COMPOSE + 14 - this.scroll);
    const place = { x: x + (w - long) / 2, y, w: long, h: 46, z: 8, clear: true };
    tile("fresh", place, [text, lit], (g, hit) => {
      g.box(0, 0, long, 46, 23, lit ? "#6cb2f5" : COLOR.link);
      g.font(20, 600).text(text, long / 2, 30, COLOR.dark, "center");
      hit(0, 0, long, 46, "fresh");
    });
  }

  drawEmpty(tile, { x, w, h }) {
    const y = BAR + COMPOSE;
    tile("empty", { x, y, w, h: h - y, z: 0 }, this.tab, (g) => {
      const all = this.tab === "all";
      g.font(34, 700).text(all ? "Welcome to your backlog" : "Nothing here right now", 60, 80);
      const start = "Tell the main agent to start, and the team posts here.";
      g.font(20).text(all ? start : "It fills up as the agents work.", 60, 116, COLOR.dim);
    });
  }

  /** Draws the posts in view, and returns how tall all of them are. */
  drawPosts(tile, area, view) {
    const now = Date.now();
    let height = 0;
    this.moving = false;
    for (const item of this.items) {
      const place = this.place(item.id, height, now);
      const moving = now - place.since < GLIDE_MS;
      this.moving ||= moving;
      const y = BAR + COMPOSE - this.scroll + between(place, now);
      height += this.drawPost(tile, { ...area, y, z: moving ? 2 : 1 }, item, view);
    }
    return height;
  }

  /** Where a post glides: to `y`, from wherever it is now. A new post slides in from a little above. */
  place(id, y, now) {
    const old = this.places.get(id);
    if (old && Math.abs(old.to - y) < 0.5) return old;
    const place = { from: old ? between(old, now) : y - 40, to: y, since: now };
    this.places.set(id, place);
    return place;
  }

  drawPost(tile, { x, y, w, h: viewHeight, z }, item, view) {
    const key = `post ${item.id}`;
    const pointed = view.pointed === key;
    const picture = item.post?.media && this.pictures.get(item.post);
    const typing = view.typing?.id === item.id ? view.typing : undefined;
    const look = JSON.stringify([w, item, ago(item.at), Boolean(picture), typing, pointed && view.under]);

    let layout = this.layouts.get(item.id);
    if (layout?.look !== look) {
      const state = { over: view.over, whoIs: view.whoIs, pointed, typing, picture };
      layout = { look, ...layOut(ruler, item, w, state) };
      this.layouts.set(item.id, layout);
    }
    const { height } = layout;
    if (y + height <= BAR || y >= viewHeight) return height;

    tile(key, { x, y, w, h: height, z }, look, (g, hit) => {
      if (pointed) g.fill(0, 0, w, height, COLOR.hover);
      const opens = target(item);
      if (opens) hit(0, 0, w, height, ...opens);
      layout.draw(g, hit);
      g.fill(0, height - 1.5, w, 1.5, COLOR.rule);
    });
    if (picture?.fps) playFilm(tile, { x, y, viewHeight }, item, picture, layout.picture);
    return height;
  }
}

/** Shows a film's frame of this moment over its post. The rest of the post need not be drawn again. */
function playFilm(tile, { x, y, viewHeight }, item, { frames, fps }, box) {
  const top = y + box.y;
  if (top < BAR || top + box.h > viewHeight) return;
  const n = Math.floor((Date.now() / 1000) * fps) % frames.length;
  const place = { x: x + box.x, y: top, w: box.w, h: box.h, z: 3, clear: true };
  tile(`film ${item.id}`, place, n, (g, hit) => {
    g.image(frames[n], 0, 0, box.w, box.h, 20);
    hit(0, 0, box.w, box.h, ...target(item));
  });
}

/** Where a gliding post is now: fast at first, then slower. */
function between({ from, to, since }, now) {
  const left = 1 - Math.min(1, (now - since) / GLIDE_MS);
  return to + (from - to) * left ** 3;
}
