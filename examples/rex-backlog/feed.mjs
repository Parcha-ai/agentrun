// The timeline: the last thing each agent said, newest first. Sessions on the left, the work on the right.
// Places are in the pixels of a screen 2000 wide, and `u` is how large one of those is here.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { AGENT, brush, C } from "./paint.mjs";
import { Screen } from "./pixels.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { BACKLOG_WORK: work = join(here, ".work"), BACKLOG_CLI: cli = "agentrun", BACKLOG_REX: rex = "rex", BACKLOG_SESSION: session_id, REX_BLOCK: block } = process.env;
const STAGE = { backlog: "Backlog", working: "Working", blocked: "Needs you", review: "In review", done: "Merged", cancelled: "Cancelled" };
const TABS = [["all", "For you"], ["blocked", "Needs you"], ["working", "Working"], ["review", "In review"], ["done", "Merged"]];
const BAR = 67.5, GLIDE = 420, HOLD = 6000;

const model = (id) => {
  const name = id?.split("/").pop() ?? "", cap = (s) => s && s[0].toUpperCase() + s.slice(1);
  const claude = /^claude-([a-z]+)-([\d-]+)$/.exec(name), gpt = /^gpt-([\d.]+)-?([a-z]*)$/.exec(name), gemini = /^gemini-([\d.]+)-?([a-z]*)$/.exec(name);
  return claude ? `${cap(claude[1])} ${claude[2].replaceAll("-", ".")}` : gpt ? `GPT-${gpt[1]}${gpt[2] && ` ${cap(gpt[2])}`}` : gemini ? `Gemini ${gemini[1]}${gemini[2] && ` ${cap(gemini[2])}`}` : name;
};
const ago = (at) => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return !at ? "" : s < 5 ? "now" : s < 60 ? `${s - (s % 5)}s` : s < 3600 ? `${Math.floor(s / 60)}m` : `${Math.floor(s / 3600)}h`; };
const changed = (diff) => diff.split("\n").filter((l) => /^[-+ ]/.test(l) && !/^(---|\+\+\+)/.test(l));
/** An agent's words without the markup a post does not draw: no tables, no stars, no heading marks. */
const bare = (text) => (text ?? "").replace(/^\s*\|.*\|\s*$\n?/gm, "").replace(/\*\*(.+?)\*\*/g, "$1").replace(/^#{1,6} +/gm, "").replace(/\n{3,}/g, "\n\n").trim();
const dots = (...parts) => parts.filter(Boolean).join(" · ");

const state = { board: { cards: [] }, tab: "all", list: [], fresh: [], scroll: 0, left: 0, right: 0, tick: 0, over: {}, at: new Map(), closed: new Set() };
const screen = new Screen(), measure = new Map(), ruler = brush(createCanvas(8, 8).getContext("2d"));
const over = (what, id) => state.over.what === what && (id === undefined || state.over.id === id);
const mine = (card) => state.typing?.id === card.id ? state.typing : undefined;

/** The pictures of the posts, read once each. An mp4 is its frames. */
const pictures = new Map();
function picture(post) {
  if (!post.media?.files) return undefined;
  if (!pictures.has(post.id)) {
    pictures.set(post.id, undefined);
    Promise.all(post.media.files.map((file) => loadImage(readFileSync(join(work, "media", file))))).then((frames) => { pictures.set(post.id, { frames, fps: post.media.fps, ratio: frames[0].height / frames[0].width }); measure.clear(); }, () => {});
  }
  return pictures.get(post.id);
}
const TALL = 510;
/** Draws a picture to fill a box, cut at its edges. */
const cover = (g, img, x, y, w, h) => {
  const k = Math.max(w / img.width, h / img.height), iw = w / k, ih = h / k;
  g.ctx.save(); g.ctx.beginPath(); g.ctx.roundRect(x, y, w, h, 20); g.ctx.clip(); g.ctx.drawImage(img, (img.width - iw) / 2, (img.height - ih) / 2, iw, ih, x, y, w, h); g.ctx.restore();
  g.box(x + 0.75, y + 0.75, w - 1.5, h - 1.5, 20, null, C.rule, 1.5);
};
/** Links as they are read: no https, and short. Each ends in a mark no one sees, so a line knows it for a link. */
function short(text) {
  const links = new Map();
  return [text.replace(/https?:\/\/[^\s<>]+[^\s<>.,;:!?)\]'"]/g, (url) => { const bare = url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""), said = `${bare.length > 34 ? `${bare.slice(0, 33)}…` : bare}\u2060`; links.set(said, url); return said; }), links];
}

// ---- a post

/** The button on every agent's post that says what a click on the post does. Lit while you point at the post. */
function opens(g, w, y, card, what, id, hit) {
  const live = card.agent === "lead" || state.board.cards.find((c) => c.id === (card.card ?? card.id))?.over === false, on = state.over.tile === `p${card.id}`, tint = AGENT[card.agent].color;
  const long = 178, x = w - long - 16;
  g.box(x, y, long, 36, 18, on ? C.ink : "#0f0f0f", on ? null : C.rule, 1.5);
  g.icon("square-terminal", x + 22, y + 18, 20, on ? "#0b0b0b" : !live ? C.dim : what === "lead" ? C.ink : tint, { thick: 2 });
  g.font(17, 700).text("Open terminal", x + 38, y + 24, on ? "#0b0b0b" : C.ink);
  if (live) g.dot(x + long - 15, y + 18, 4.5, on ? "#138a55" : C.green);
  hit(x, y, long, 36, what, id);
  return long;
}

/** A fix's pull request, 58 tall: its number, its checks, and a way in. */
function request(g, card, x, y, w, hit) {
  const { plus, minus, files } = card.change, checks = card.pr?.checks, merged = card.column === "done", tint = merged ? "#a78bfa" : C.green, on = over("pull", card.id);
  g.box(x + 0.75, y + 0.75, w - 1.5, 56.5, 18, on ? "#161616" : "#0a0a0a", on ? C.link : C.rule, 1.5);
  g.icon(merged ? "git-merge" : "git-pull-request", x + 28, y + 29, 22, tint, { thick: 2 });
  g.font(19, 700); let at = g.text(card.pr ? `#${card.pr.number} ${merged ? "Merged" : "Open"}` : merged ? "Merged" : "Ready", x + 50, y + 35.5);
  g.font(18, 600); at = g.text(`+${plus}`, at + 16, y + 35.5, C.green); at = g.text(`−${minus}`, at + 8, y + 35.5, "#ff7b72");
  g.font(18); at = g.text(`${files} file${files > 1 ? "s" : ""}`, at + 14, y + 35.5, C.dim);
  if (checks) g.text(checks === "pass" ? "✓ checks" : checks === "fail" ? "✕ checks" : "● checks running", at + 16, y + 35.5, checks === "pass" ? C.green : checks === "fail" ? C.red : C.amber);
  g.font(18, 700).text("View changes ›", x + w - 20, y + 35.5, on ? C.link : C.ink, "right");
  hit(x, y, w, 58, "pull", card.id);
}

/** What an agent wrote on the timeline. Measured and drawn as `post` is. */
function tweet(g, t, w, hit, typing) {
  const x = 85, wide = w - x - 22.5, p = t.post, mine = t.agent === "you", [said, links] = short(p.text), open = t.agent === "lead" ? "lead" : "open";
  const waits = p.poll && !p.poll.closed_at;
  let y = waits ? 43.5 : 16;
  if (hit) {
    if (waits) { g.icon("bell", 63, 27.5, 20, C.amber, { thick: 2.6 }); g.font(18, 700).text("Waiting on you", x, 34, C.amber); }
    g.face(t.agent, 21.5, y, 53, t.who?.handle); if (!mine) hit(21.5, y, 53, 53, open, t.card);
    g.font(20, 700); let end = g.text(t.who?.name ?? AGENT[t.agent].name, x, y + 20.5);
    if (!mine) { g.badge(end + 16, y + 13.5, 20, t.agent === "lead" ? C.gold : C.link); end += 24; }
    g.font(20).text(g.fit(dots(`@${t.who?.handle ?? (mine ? "you" : "main")}`, model(t.model), ago(p.at)), wide - (end - x) - (mine ? 20 : 200)), end + 8, y + 20.5, C.dim);
    if (!mine) opens(g, w, y - 6, t, open, t.card, hit);
  }
  y += 49.5;
  if (p.to) { if (hit) { g.font(20); g.text(`@${p.to}`, g.text("Replying to ", x, y, C.dim), y, C.link); } y += 29; }
  g.font(20);
  const lines = g.wrap(said, wide, 12);
  if (hit) lines.forEach((line, i) => g.rich(line, x, y + i * 26.5, links, (lx, lw, url) => hit(lx, y + i * 26.5 - 20, lw, 27, "link", url)));
  y += (lines.length - 1) * 26.5;
  const art = picture(p);
  if (p.media) {
    const h = art ? Math.min(TALL, wide * art.ratio) : 385;
    y += 18;
    t.art = { x, y, w: wide, h };
    if (hit) {
      if (art) cover(g, art.frames[0], x, y, wide, h);
      else { g.box(x + 0.75, y + 0.75, wide - 1.5, h - 1.5, 20, "#0d0d0d", C.rule, 1.5); g.icon("image", x + wide / 2, y + h / 2 - 18, 40, "#4a4a4a", { thick: 1.6 }); g.font(18).text(`${t.who?.name ?? "Main agent"} is painting…`, x + wide / 2, y + h / 2 + 32, C.dim, "center"); }
    }
    y += h;
  } else y += 6;
  if (p.poll) y = ballot(g, t, x, y + 12, wide, hit);
  if (typing) { y += 14; if (hit) reply(g, t, x, y, wide, hit, typing, C.link); y += 46; }
  if (hit) {
    const b = y + 32, liked = p.likes.includes("you");
    const act = (name, at, n, on, tint, what, id, solid) => {
      const lit = state.over.what === what && state.over.id === id && state.over.tile === `p${t.id}`, shade = lit || on ? tint : C.dim;
      if (lit) g.dot(at, b, 19, `${tint}22`);
      g.icon(name, at, b, 23, shade, { solid, thick: 1.8 }); if (n) g.font(18).text(String(n), at + 18.5, b + 6.5, shade);
      hit(at - 20, b - 20, n ? 70 : 40, 40, what, id);
    };
    act("message-circle", 100, p.replies, false, C.link, "reply", t.id);
    act("heart", 288, p.likes.length, liked, C.pink, "like", t.id, liked);
    if (!mine) act("square-terminal", 757, 0, false, C.link, open, t.card);
  }
  return y + 61.5;
}

/** A poll, from `y` down: press an option to decide it. Whoever voted stands on its bar. Returns where it ends. */
function ballot(g, t, x, y, w, hit) {
  const { options, closed_at, picked, answer } = t.post.poll, all = options.reduce((n, o) => n + o.votes.length, 0), row = 54;
  if (hit) options.forEach((o, i) => {
    const top = y + i * row, share = all ? o.votes.length / all : 0, id = `${t.id} ${i + 1}`, on = !closed_at && over("vote", id), won = picked === i, tint = won ? C.green : C.link;
    g.box(x, top, w, 44, 12, on ? "#0c2a40" : "#101214");
    if (share) g.box(x, top, Math.max(24, w * share), 44, 12, `${tint}${won ? "55" : closed_at ? "26" : "3d"}`);
    if (!closed_at || won) g.box(x + 0.75, top + 0.75, w - 1.5, 42.5, 12, null, on ? C.ink : tint, 1.5);
    g.font(20, won || !closed_at ? 700 : 400);
    const end = g.text(g.fit(o.text, w - 250), x + 18, top + 29, on || won ? C.ink : closed_at ? C.dim : C.link);
    if (won) { g.dot(end + 21, top + 22, 10, C.green); g.icon("check", end + 21, top + 22, 14, "#04150d", { thick: 3.4 }); }
    g.font(18, 600).text(all ? `${Math.round(share * 100)}%` : "", x + w - 16, top + 28.5, won ? C.ink : C.dim, "right");
    o.votes.filter((v) => v !== "you").slice(-6).reverse().forEach((v, j) => { const c = state.board.cards.find((c) => c.id === v); g.dot(x + w - 88 - j * 21, top + 22, 15, "#000"); g.face(c?.agent ?? v, x + w - 101 - j * 21, top + 9, 26, c?.who?.handle); });
    if (!closed_at) hit(x, top, w, 44, "vote", id);
  });
  y += options.length * row + 16;
  if (hit) {
    g.font(18); const end = g.text(`${all} vote${all === 1 ? "" : "s"} · ${closed_at ? (picked === undefined ? `You said: ${answer}` : "You decided") : "Your vote decides it"}`.slice(0, 80), x, y, C.dim);
    if (!closed_at) { const lit = over("reply", t.id), from = g.text(" · ", end, y, C.dim), to = g.text("answer in your own words", from, y, lit ? C.ink : C.link); hit(from, y - 20, to - from, 28, "reply", t.id); }
  }
  return y + 2;
}

/** A box to type an answer in, 46 tall. */
function reply(g, card, x, y, w, hit, typing, tint) {
  g.box(x, y, w, 46, 23, "#000", typing ? tint : C.rule, 1.5);
  g.font(20); let said = typing?.text ?? "";
  while (said && g.width(said) > w - 160) said = said.slice(1);
  g.text(typing ? `${said}▏` : "Post your reply", x + 20, y + 30, typing ? C.ink : C.dim);
  g.box(x + w - 90, y + 5, 85, 36, 18, typing?.text ? C.ink : "#b2b2b2"); g.font(18, 700).text("Reply", x + w - 47.5, y + 29, "#0b0b0b", "center");
  hit(x, y, w - 95, 46, "reply", card.id); hit(x + w - 95, y, 95, 46, "send", card.id);
}

/** What stands under a post's words: a fix, a question or a terminal. Returns its height, and draws it when there is a `hit`. */
function under(g, card, x, y, w, hit, typing) {
  if (card.diff && card.column !== "blocked") {
    if (hit) { g.fix(card, x, y, w, card.change.plus, card.change.minus); hit(x, y, w, 355, "pull", card.id); request(g, card, x, y + 367, w, hit); }
    return 425;
  }
  if (card.column === "blocked") {
    g.font(25, 700);
    const lines = g.wrap(card.question ?? card.says, w - 48, 4), h = 32 + lines.length * 31 + 70;
    if (hit) {
      g.box(x + 0.75, y + 0.75, w - 1.5, h - 1.5, 20, "#171003", "#6b4b10", 1.5);
      lines.forEach((line, i) => g.text(line, x + 24, y + 45 + i * 31, "#ffd98f"));
      reply(g, card, x + 24, y + h - 62, w - 48, hit, typing, C.amber);
    }
    return h;
  }
  const ran = card.column === "working" ? card.feed.filter((s) => s.kind !== "say").slice(-5) : [];
  const extra = typing ? 58 : 0;
  if (!ran.length) { if (typing && hit) reply(g, card, x, y, w, hit, typing, C.link); return typing ? 46 : 0; }
  const h = 62 + ran.length * 26;
  if (hit) {
    g.box(x + 0.75, y + 0.75, w - 1.5, h - 1.5, 20, "#0a0a0a", C.rule, 1.5);
    ["#ff5f57", "#febc2e", "#28c840"].forEach((color, i) => g.dot(x + 26 + i * 20, y + 24, 6, color));
    g.font(16, 500).text(`${AGENT[card.agent].name}: ticket-${card.id}`, x + w / 2, y + 30, C.dim, "center");
    g.mono(16.5);
    ran.forEach((s, i) => { const b = y + 66 + i * 26; if (s.kind === "run") g.text("$", x + 22, b, AGENT[card.agent].color); g.text(g.fit(s.text, w - 66), x + 42, b, s.kind === "run" ? "#e6e6e6" : /pass/i.test(s.text) ? C.green : C.dim); });
    hit(x, y, w, h, "open", card.id);
    if (typing) reply(g, card, x, y + h + 12, w, hit, typing, C.link);
  }
  return h + extra;
}

/** One post, `w` wide. Returns its height, and draws it when there is a `hit`. */
function post(g, card, w, hit, typing) {
  if (card.post) return tweet(g, card, w, hit, typing);
  const x = 85, wide = w - x - 22.5, a = AGENT[card.agent], lead = card.agent === "lead", merged = card.column === "done";
  const note = merged ? ["repeat-2", `${card.by ?? "Main agent"} merged`, C.dim] : card.column === "blocked" ? ["bell", "Waiting on you", C.amber] : undefined;
  let y = note ? 43.5 : 16;
  if (hit) {
    if (note) { g.icon(note[0], 63, 27.5, 20, note[2], { thick: 2.6 }); g.font(18, 700).text(note[1], x, 34, note[2]); }
    g.face(card.agent, 21.5, y, 53, card.who?.handle); hit(21.5, y, 53, 53, lead ? "lead" : "open", card.id);
    g.font(20, 700); const end = g.text(card.who?.name ?? a.name, x, y + 20.5);
    g.badge(end + 16, y + 13.5, 20, lead ? C.gold : C.link);
    g.font(20).text(g.fit(dots(lead ? "@main" : `@${card.who?.handle ?? card.id}`, model(card.model), `#${card.id}`.replace("#lead", ""), ago(card.at)), wide - (end - x) - 220), end + 32, y + 20.5, C.dim);
    opens(g, w, y - 6, card, lead ? "lead" : "open", card.id, hit);
  }
  g.font(20);
  const lines = g.wrap(card.words, wide, 8);
  if (hit) lines.forEach((line, i) => g.rich(line, x, y + 49.5 + i * 26.5));
  y += 49.5 + (lines.length - 1) * 26.5;
  const more = under(g, card, x, y + 25.5, wide, hit, typing);
  y += more ? 25.5 + more : 12;
  if (hit) {
    const b = y + 30, act = (name, at, said, color, what, solid) => {
      const lit = state.over.what === what && state.over.id === card.id, shade = lit && color === C.dim ? { reply: C.link, like: C.pink, open: C.link, fix: C.link, issue: C.link }[what] ?? C.ink : color;
      if (lit) g.dot(at, b, 19, `${shade}22`);
      g.icon(name, at, b, 23, shade, { solid, thick: 1.8 }); if (said) g.font(18).text(String(said), at + 18.5, b + 6.5, shade);
      hit(at - 20, b - 20, said ? 70 : 40, 40, what, card.id);
    };
    if (lead) act("message-circle", 100, card.messages, C.dim, "lead");
    else {
      act("message-circle", 100, card.messages, C.dim, "reply");
      act("repeat-2", 288, card.steps, C.dim, "open");
      act("heart", 476, merged ? 1 : 0, merged ? C.pink : C.dim, "like", merged);
      act("square-terminal", 662, 0, C.dim, "open"); act("circle-dot", 709, 0, C.dim, "issue"); act(card.pr ? "git-pull-request" : "share", 757, 0, C.dim, "fix");
    }
  }
  return y + 59.5;
}

// ---- the columns

/** Every agent that has something to say, the last to speak first. */
function posts() {
  const { cards, lead } = state.board, all = state.tab === "all", polls = (state.board.posts ?? []).filter((p) => p.poll && !p.poll.closed_at);
  // A question asked as a poll is that post, not the ticket's own as well.
  const said = cards.filter((c) => c.run && !polls.some((p) => p.by === c.id) && (all || c.column === state.tab)).map((c) => ({ ...c, words: bare(c.words) || (c.column === "working" ? `Taking #${c.id}: ${c.title}.` : c.says || c.title) }));
  // A ticket's own post moves up when its ticket does, and is a live terminal in between.
  for (const c of said) c.at = c.moved_at;
  if (all && lead?.words) said.push({ id: "lead", agent: "lead", column: "lead", feed: [], ...lead, at: lead.said_at });
  for (const p of all ? state.board.posts ?? [] : state.tab === "blocked" ? polls : []) { const c = cards.find((c) => c.id === p.by); said.push({ id: p.id, post: p, card: p.by, agent: c?.agent ?? p.by, who: c?.who, model: c?.model, column: p.poll?.closed_at ? "decided" : "post", at: p.poll?.closed_at ?? p.at, first: polls.includes(p) }); }
  return said.sort((a, b) => !!b.first - !!a.first || (b.at ?? 0) - (a.at ?? 0));
}

function plan() {
  const { cell } = screen, width = screen.cols * cell.w;
  const u = Math.max(width / 2000, cell.h * 0.04), W = width / u, H = (screen.rows * cell.h) / u;
  const right = W >= 1660, left = W >= 1130, dx = right ? Math.max(-150, (W - 2000) / 2) : left ? (W - 1452) / 2 : 0;
  return { u, W, H, left: left && 168.5 + dx, right: right && 1317 + dx, mid: left ? 492 + dx : 0, wide: left ? 792 : Math.min(W, 792), dx };
}

function view() {
  const p = plan(), { u, H } = p, tiles = [], { cards, lead } = state.board;
  const tile = (key, x, y, w, h, z, look, draw, clear) => {
    if (y >= H || y + h <= 0) return;
    tiles.push({ key, x: x * u, y: y * u, w: w * u, h: h * u, z, look: JSON.stringify([u, look]), draw: (ctx, hit) => {
      ctx.scale(u, u);
      const g = brush(ctx);
      if (!clear) g.fill(0, 0, w, h, "#000");
      draw(g, (hx, hy, hw, hh, what, id) => hit(hx * u, hy * u, hw * u, hh * u, what, id));
    } });
  };
  if (p.left !== false) sessions(p, tile, cards, lead);
  if (state.page) page(p, tile, cards.find((c) => c.id === state.page)); else timeline(p, tile, cards);
  if (p.right !== false) work_(p, tile, cards);
  if (p.right !== false) [["grid", "layout-grid", 948], ["issues", "square-kanban", 1033]].forEach(([what, name, y]) => tile(`v-${what}`, Math.min(1905 + p.dx, p.W - 72), H - 1128 + y, 69, 69, 20, over(what), (g, hit) => {
    g.box(0.75, 0.75, 67.5, 67.5, 34, over(what) ? "#1d1d1d" : "#0c0c0c", "#2b2b2b", 1.5); g.icon(name, 34.5, 34.5, 27, C.ink, { thick: 2 }); hit(0, 0, 69, 69, what);
  }, true));
  screen.frame(tiles);
}

function sessions(p, tile, cards, lead) {
  const x = p.left, foot = p.H - 220, step = 63.5, list = cards.filter((c) => !state.search || `${c.title} ${c.agent} #${c.id}`.toLowerCase().includes(state.search.toLowerCase()));
  tile("logo", x, 0, 308, 76, 6, 0, (g, hit) => { g.mark("lead", 32.5, 32, 58, C.ink); hit(0, 0, 76, 76, "top"); });
  state.left = Math.max(0, Math.min(state.left, 84 + list.length * step - foot));
  list.forEach((c, i) => {
    const on = over("open", c.id) && state.over.tile?.[0] === "s", last = state.opened === c.id, beat = c.column === "working" ? state.tick % 16 : 0;
    tile(`s${c.id}`, x, 84 - state.left + i * step, 308, step, 1, [c.title, c.column, c.model, on, last, beat], (g, hit) => {
      g.font(20.5, 600); const name = g.fit(c.title, 230), who = dots(c.who?.name, AGENT[c.agent].name);
      const long = Math.max(g.width(name), g.font(16).width(who));
      if (on || last) g.box(0, 0, 76.5 + long + 28, step, step / 2, last ? C.pill : "#0d0d0d");
      g.face(c.agent, 14, 14.5, 36, c.who?.handle);
      const quiet = ["done", "cancelled", "backlog"].includes(c.column);
      g.font(20.5, 600).text(name, 76.5, 29, quiet ? "#b8b8b8" : C.ink); g.font(16).text(who, 76.5, 49.5, C.dim);
      const color = { working: C.link, blocked: C.amber, review: C.green }[c.column];
      if (color) { g.dot(48, 15.5, 7.5, on || last ? C.pill : "#000"); g.dot(48, 15.5, c.column === "working" ? 3.6 + 1.6 * Math.abs(8 - beat) / 8 : 5.2, color); }
      if (c.column === "done") { g.dot(48, 15.5, 9.5, on || last ? C.pill : "#000"); g.dot(48, 15.5, 7.5, "#8957e5"); g.icon("check", 48, 15.5, 10, C.ink, { thick: 4 }); }
      hit(0, 0, 308, step, "open", c.id);
    });
  });
  const running = cards.filter((c) => c.column === "working").length;
  tile("foot", x, foot, 308, 220, 6, [over("lead"), running, lead?.busy], (g, hit) => {
    g.box(0, 17.5, 307, 64, 32, over("lead") ? "#e2e2e2" : C.ink); g.font(21, 700).text("Post", 153.5, 57, "#0b0b0b", "center"); hit(0, 17, 307, 64, "lead");
    g.face("lead", 5, 151, 53); g.font(20, 700); const end = g.text("Main agent", 74, 174); g.badge(end + 16, 167.5, 20, C.gold);
    g.font(20).text(running ? `${running} agent${running > 1 ? "s" : ""} running` : lead?.busy ? "Thinking" : "@main", 74, 198, C.dim);
    g.icon("ellipsis", 282, 177, 25, C.ink, { thick: 2.8 }); if (running) g.dot(294.5, 164.5, 6.5, C.link);
    hit(0, 145, 307, 66, "lead");
  });
}

const sides = (g, w, h) => { g.fill(0, 0, 1.5, h, C.side); g.fill(w - 1.5, 0, 1.5, h, C.side); };
const glide = (s, now) => s.to + (s.from - s.to) * (1 - Math.min(1, (now - s.since) / GLIDE)) ** 3;

function timeline(p, tile, cards) {
  const { mid: x, wide: w, H } = p, now = Date.now(), count = (id) => cards.filter((c) => c.column === id).length;
  tile("tabs", x, 0, w, BAR, 9, [state.tab, over("tab") && state.over.id, TABS.map(([id]) => count(id))], (g, hit) => {
    sides(g, w, BAR); g.fill(0, BAR - 1.5, w, 1.5, C.side);
    let at = 0;
    for (const [id, name] of TABS) {
      const on = state.tab === id, n = count(id), all = id === "all"; g.font(20, on ? 700 : 600);
      const long = g.width(name), wide = all ? 143 : long + 46 + (n ? 30 : 0);
      if (over("tab", id)) g.fill(at + 1.5, 0, wide, BAR - 1.5, C.pill);
      g.text(name, at + 22, 38, on ? C.ink : C.dim);
      if (all) g.icon("chevron-down", at + 111, 31.5, 18, C.dim);
      else if (n) { const lit = id === "blocked"; g.box(at + 30 + long, 19.5, 25, 23, 11.5, lit ? C.amber : "#242424"); g.font(15, 700).text(String(n), at + 42.5 + long, 36.5, lit ? "#0b0b0b" : C.ink, "center"); }
      if (on) g.box(at + 0.5, 63.5, wide, 4, 2, C.ink);
      hit(at, 0, wide, BAR, "tab", id); at += wide;
    }
  });

  // While you point at a post, answer one or have scrolled, what is new waits behind a button, so nothing moves under you.
  const live = posts(), held = state.list.length && (state.typing || state.scroll > 4 || (state.over.mid && now - state.moved < HOLD));
  state.fresh = held ? live.filter((c) => { const had = state.list.find((o) => o.id === c.id); return !had || had.column !== c.column || (c.id === "lead" && had.at !== c.at); }) : [];
  // What you are reading stays where it is, and goes on.
  state.list = held ? state.list.map((had) => { const now = live.find((c) => c.id === had.id); return now && now.column === had.column && had.id !== "lead" ? { ...now, at: had.at } : had; }) : live;
  const list = state.list, places = [];
  if (state.fresh.length) { // it floats over the line under the composer, so the feed does not move under your pointer
    const n = state.fresh.length, faces = state.fresh.slice(0, 3), said = `Show ${n} post${n > 1 ? "s" : ""}`, long = ruler.font(20, 500).width(said), pw = 46 + (faces.length - 1) * 23 + long + 40;
    const y = Math.max(BAR + 14, 188 - state.scroll);
    tile("fresh", x + (w - pw) / 2 - 10, y - 10, pw + 20, 69, 8, [n, faces.map((c) => [c.id, c.agent]), over("fresh")], (g, hit) => {
      g.ctx.shadowColor = "#ffffff30"; g.ctx.shadowBlur = 12; g.box(10, 10, pw, 49, 24.5, over("fresh") ? "#111" : "#000"); g.ctx.shadowBlur = 0; g.box(10.75, 10.75, pw - 1.5, 47.5, 24, null, "#2e2e2e", 1.5);
      faces.forEach((c, i) => { g.box(23 + i * 23, 17, 35, 35, c.agent === "lead" ? 5 : 17.5, "#000"); g.face(c.agent, 24.5 + i * 23, 18.5, 32, c.who?.handle); });
      g.font(20, 500).text(said, 66 + (faces.length - 1) * 23, 41); hit(10, 10, pw, 49, "fresh");
    }, true);
  }
  let y = 0;
  for (const c of list) {
    const card = c, typing = mine(card), shape = JSON.stringify([w, card.id, card.post?.media, !!pictures.get(card.id), !!card.post?.poll?.closed_at, card.words, card.column, card.diff?.length, card.question, card.says, card.feed?.filter((s) => s.kind !== "say").slice(-5).length, !!typing]);
    if (!measure.has(shape)) measure.set(shape, { h: post(ruler, card, w, undefined, typing), art: card.art });
    const { h, art } = measure.get(shape), spot = state.at.get(card.id) ?? { from: y - 40, to: y, since: now };
    if (Math.abs(spot.to - y) > 0.5) Object.assign(spot, { from: glide(spot, now), to: y, since: now });
    state.at.set(card.id, spot);
    places.push({ card, h, art, y: glide(spot, now), moving: now - spot.since < GLIDE, typing });
    y += h;
  }
  state.moving = places.some((q) => q.moving);
  state.scroll = Math.max(0, Math.min(state.scroll, 212 + y - H + 60));
  const top = -state.scroll;
  tile("compose", x, top + BAR, w, 144, 3, [over("compose"), state.note], (g, hit) => {
    sides(g, w, 144); g.fill(0, 142.5, w, 1.5, C.rule);
    g.face("lead", 21.5, 16.5, 53); g.font(23.5).text(state.note ?? "What's happening?", 90.5, 49, state.note ? C.amber : C.dim);
    ["image", "file-code", "smile", "list-checks", "calendar-clock", "tag", "git-branch"].forEach((name, i) => g.icon(name, 103.5 + i * 53, 104, 26, C.ink, { thick: 2 }));
    g.fill(450.5, 91, 1.5, 27, C.rule); g.icon("megaphone", 481, 104, 26, C.dim); g.icon("lock-open", 533.5, 104, 25, C.dim);
    g.box(686, 80.5, 85, 47.5, 24, over("compose") ? C.ink : "#b2b2b2"); g.font(20, 700).text("Post", 728.5, 111, "#0b0b0b", "center");
    hit(0, 0, w, 144, "compose");
  });
  for (const { card, h, art, y, moving, typing } of places) {
    const at = top + 211.5 + y, on = state.over.tile === `p${card.id}`;
    if (at + h <= BAR) continue;
    tile(`p${card.id}`, x, at, w, h, moving ? 2 : 1, [card.post, !!pictures.get(card.id), ago(card.at), card.words, card.column, card.steps, card.messages, ago(card.said_at), card.model, card.diff?.length, card.question, card.pr, card.over, card.feed, on && [state.over.what, state.over.id], typing?.text], (g, hit) => {
      if (on) g.fill(0, 0, w, h, C.hover);
      if (card.agent !== "you") hit(0, 0, w, h, card.agent === "lead" ? "lead" : "open", card.card ?? card.id);
      post(g, card, w, hit, typing);
      sides(g, w, h); g.fill(0, h - 1.5, w, 1.5, C.rule);
    });
    const film = pictures.get(card.id);
    if (film?.fps && art) {
      const n = Math.floor((now / 1000) * film.fps) % film.frames.length, { x: ax, y: ay, w: aw, h: ah } = art;
      if (at + ay > BAR && at + ay + ah < H) tile(`v${card.id}`, x + ax, at + ay, aw, ah, 3, n, (g, hit) => { cover(g, film.frames[n], 0, 0, aw, ah); hit(0, 0, aw, ah, "open", card.card); }, true);
    }
  }
  const end = Math.max(BAR, top + 211.5 + y);
  tile("rest", x, end, w, Math.max(1, H - end), 0, [end, list.length === 0], (g) => {
    sides(g, w, H - end);
    if (!list.length) { g.font(34, 700).text(state.tab === "all" ? "Welcome to your backlog" : "Nothing here right now", 60, 80); g.font(20).text(state.tab === "all" ? "Press the box above and tell the main agent what you want done." : "It fills up as the agents work.", 60, 116, C.dim); }
  });
}

/** One issue, as a post of its own: what it asks for, the fix, and what its agent did, newest last. */
function page(p, tile, card) {
  const { mid: x, wide: w, H } = p, a = AGENT[card.agent], lines = card.diff ? changed(card.diff).slice(0, 14) : [];
  tile("tabs", x, 0, w, BAR, 9, ["page", over("back")], (g, hit) => {
    sides(g, w, BAR); if (over("back")) g.dot(44, 34, 23, C.pill);
    g.icon("arrow-left", 44, 34, 25, C.ink, { thick: 2.2 }); g.font(25, 700).text(`Issue #${card.id}`, 85, 42.5); hit(0, 0, 76, BAR, "back");
  });
  tile("page", x, BAR, w, H - BAR, 1, [card, ago(card.said_at), over("open"), over("link"), over("pull")], (g, hit) => {
    sides(g, w, H);
    g.face(card.agent, 21.5, 14, 53, card.who?.handle); g.font(20, 700); const end = g.text(card.who?.name ?? a.name, 85, 36); g.badge(end + 16, 29, 20, C.link); g.font(20).text(dots(`@${card.who?.handle ?? card.id}`, a.name, model(card.model)), 85, 61, C.dim);
    const open = card.run ? "Open terminal" : "Not started"; g.box(w - 182, 18, 160, 45, 23, card.run ? C.ink : "#333"); g.font(19, 700).text(open, w - 102, 47, "#0b0b0b", "center"); if (card.run) hit(w - 182, 18, 160, 45, "open", card.id);
    let y = 118; g.font(30, 700).text(card.title, 22, y); y += 38;
    g.font(23); for (const line of g.wrap(card.about, w - 44)) { g.text(line, 22, y); y += 31; }
    if (lines.length) {
      const h = lines.length * 25 + 26; y -= 8; g.box(22.75, y, w - 45.5, h, 20, "#0a0a0a", C.rule, 1.5);
      g.ctx.save(); g.ctx.beginPath(); g.ctx.roundRect(23, y, w - 46, h, 20); g.ctx.clip(); g.mono(16);
      lines.forEach((l, i) => { const b = y + 31 + i * 25, add = l[0] === "+", cut = l[0] === "-"; if (add || cut) g.fill(23, b - 18, w - 46, 25, add ? "#35b87f24" : "#e0362f24"); g.text(g.fit(l, w - 80), 40, b, add ? "#5fdca4" : cut ? "#ff8a80" : C.dim); });
      g.ctx.restore(); y += h + 14;
    }
    if (card.change) { request(g, card, 22, y, w - 44, hit); y += 92; }
    g.font(19).text(dots(STAGE[card.column], card.said_at && `${ago(card.said_at)} ago`.replace("now ago", "now"), card.usd && `$${card.usd.toFixed(2)}`), 22, y + 4, C.dim); y += 24;
    g.fill(0, y, w, 1.5, C.rule); y += 12;
    for (const s of card.feed) {
      if (y > H - BAR - 30) break;
      if (s.kind === "say") { g.face(card.agent, 26, y, 34, card.who?.handle); g.font(20).text(g.fit(s.text, w - 110), 76, y + 24); }
      else { g.mono(16.5); if (s.kind === "run") g.text("$", 76, y + 23, a.color); g.text(g.fit(s.text, w - 130), 96, y + 23, s.kind === "run" ? "#e6e6e6" : C.dim); }
      y += s.kind === "say" ? 44 : 30;
    }
  });
}

function work_(p, tile, cards) {
  const x = p.right, w = 498, by = (...stages) => cards.filter((c) => stages.includes(c.column)), panels = [];
  tile("search", x, 0, w, 76, 6, [state.search, over("search")], (g, hit) => {
    const on = state.search !== undefined;
    g.box(0.75, 10, w - 1.5, 52, 26, on ? "#000" : C.pill, on ? C.link : null, 2); g.icon("search", 34, 36, 21, on ? C.link : C.dim, { thick: 1.8 });
    g.font(20).text(on ? `${state.search}▏` : "Search", 57, 43, on ? C.ink : C.dim); hit(0, 0, w, 76, "search");
  });
  const panel = (key, title, h, look, draw) => { if (!state.closed.has(key)) panels.push({ key, title, h, look, draw }); };
  const waits = by("blocked"), live = (waits.length ? waits : by("working").sort((a, b) => b.said_at - a.said_at)).slice(0, 2);
  if (live.length) panel("live", waits.length ? "Needs you" : "Live on AgentRun", 64 + live.length * 79.5 + 14, live.map((c) => [c.id, c.question, c.steps, c.says]), (g, hit) => live.forEach((c, i) => {
    const y = 78 + i * 79.5;
    g.box(28.5, y + 1.25, 50.5, 50.5, 25.3, null, waits.length ? C.amber : C.red, 2.5); g.face(c.agent, 32, y + 4.75, 43.5, c.who?.handle);
    g.font(18, 600); const end = g.text(c.who?.name ?? AGENT[c.agent].name, 97, y + 16); g.badge(end + 14, y + 10, 18, C.link); g.font(18).text(waits.length ? `#${c.id}` : `${c.steps} step${c.steps === 1 ? "" : "s"}`, end + 29, y + 16, C.dim);
    g.font(19, 600); g.wrap(waits.length ? c.question ?? c.says : c.title, w - 125, 2).forEach((line, j) => g.text(line, 97, y + 40 + j * 21.5)); hit(12, y - 8, w - 24, 72, c.options ? "poll" : "open", c.id);
  }));
  const fixes = [...by("review"), ...by("done")].filter((c) => c.diff).sort((a, b) => b.said_at - a.said_at), top = fixes.slice(0, 3);
  if (top.length) panel("fixes", state.board.github ? "Pull requests" : "Fixes", 66 + top.length * 95.5 + 14, [top.map((c) => [c.id, c.column, c.pr?.number, ago(c.said_at)]), fixes.length], (g, hit) => top.forEach((c, i) => {
    const y = 78 + i * 95.5, a = AGENT[c.agent], { plus, minus } = c.change, t = w - 102;
    g.font(19, 600).text(g.fit(c.title, w - 150), 27.5, y + 22); g.font(16); let at = g.text(dots(c.pr ? `#${c.pr.number}` : `ticket-${c.id}`, c.who?.name ?? a.name, ago(c.said_at)), 27.5, y + 45, C.dim);
    g.font(16, 600).text(STAGE[c.column], 27.5, y + 67, c.column === "done" ? "#a78bfa" : C.green); at = 27.5 + g.width(STAGE[c.column]) + 12; at = g.text(`+${plus}`, at, y + 67, C.green); g.text(`−${minus}`, at + 7, y + 67, "#ff7b72");
    g.ctx.save(); g.ctx.beginPath(); g.ctx.roundRect(t, y, 74, 74, 16); g.ctx.clip(); g.fill(t, y, 74, 74, a.paper); g.mono(8);
    changed(c.diff).slice(0, 7).forEach((l, j) => { if (l[0] !== " ") g.fill(t, y + 3 + j * 10.5, 74, 10.5, l[0] === "+" ? "#0b7a4b30" : "#c0262630"); g.text(l.slice(0, 20), t + 4, y + 11 + j * 10.5, l[0] === "+" ? "#0b6b42" : l[0] === "-" ? "#b02020" : "#0007"); });
    g.ctx.restore(); hit(12, y - 8, w - 24, 90, "pull", c.id);
  }));
  const todo = [...by("blocked"), ...by("working"), ...by("backlog"), ...by("review")], some = todo.slice(0, 4);
  if (some.length) panel("issues", "What we're tackling", 66 + some.length * 64 + 12, [some.map((c) => [c.id, c.column])], (g, hit) => some.forEach((c, i) => {
    const y = 80 + i * 64; g.font(17).text(dots(`Issue #${c.id}`, STAGE[c.column]), 27.5, y + 12, C.dim); g.font(20, 600).text(g.fit(c.title, w - 90), 27.5, y + 37); g.icon("ellipsis", w - 38, y + 6, 20, C.dim, { thick: 2.6 }); hit(12, y - 10, w - 24, 60, "issue", c.id);
  }));
  const spent = cards.reduce((n, c) => n + (c.usd ?? 0), 0), done = by("done").length;
  const facts = [["folder-git-2", state.board.github ?? "shop", "main"], ["git-merge", "Merged", `${done} of ${cards.length}`], ["wallet", "Spent", `$${spent.toFixed(2)}${spent && cards.some((c) => c.run && !c.usd) ? "+" : ""}`], ["clock", "Running", state.board.since ? `${Math.floor(((cards.every((c) => ["done", "cancelled"].includes(c.column)) ? Math.max(...cards.map((c) => c.moved_at ?? 0)) : Date.now()) - state.board.since) / 60000)}m` : "not yet"]];
  panel("workspace", "Workspace", 66 + facts.length * 38 + 36, facts, (g, hit) => {
    facts.forEach(([name, label, value], i) => { const y = 82 + i * 38; g.icon(name, 39, y, 21, C.dim); g.font(19, 600).text(g.fit(label, w - 200), 62, y + 7); g.font(19).text(value, w - 28, y + 7, C.dim, "right"); });
    const y = 66 + facts.length * 38 + 6; g.box(27.5, y, w - 55, 7, 3.5, "#242424"); if (done) g.box(27.5, y, ((w - 55) * done) / cards.length, 7, 3.5, C.green);
    if (state.board.github) hit(12, 60, w - 24, 38, "repo");
  });
  const long = panels.reduce((n, q) => n + q.h + 21.5, 89);
  state.right = Math.max(0, Math.min(state.right, long - p.H + 10));
  let y = 89 - state.right;
  for (const q of panels) {
    tile(`r-${q.key}`, x, y, w, q.h, 1, [q.title, q.h, q.look, over("close", q.key)], (g, hit) => {
      const shade = g.ctx.createLinearGradient(0, 0, w * 0.5, q.h); shade.addColorStop(0, "#090909"); shade.addColorStop(1, "#0f0f0f");
      g.box(0.75, 0.75, w - 1.5, q.h - 1.5, 27, shade, C.edge, 1.5); g.font(23.5, 600).text(q.title, 27.5, 43.5); g.icon("x", w - 39, 35.5, 20, over("close", q.key) ? C.link : C.ink, { thick: 2.2 });
      q.draw(g, hit); hit(w - 62, 12, 46, 46, "close", q.key);
    });
    y += q.h + 21.5;
  }
}

// ---- the board, and Rex

const setup = JSON.parse(readFileSync(join(work, "board.json"), "utf8"));
const authorization = readFileSync(join(work, "header"), "utf8").trim().slice("Authorization: ".length);
async function ask(path, body, wait = 20_000) {
  const res = await fetch(setup.url + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body), headers: { authorization }, signal: AbortSignal.timeout(wait) });
  const said = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(said.error ?? `the board said ${res.status}`);
  return said;
}
const run = (...args) => new Promise((done, fail) => execFile(rex, args, (error, out, err) => (error ? fail(new Error(err.trim().split("\n")[0] || error.message)) : done(out))));
const call = async (method, input) => JSON.parse((await run("api", "call", method, JSON.stringify(input))) || "{}");

/** An agent's terminal, over the timeline's column. */
const terminal = (label, command, env) => float(label, { flavor: "com.superlogical.terminal.shell", options: { command, shell: "none", env } });

/** Opens a block over the timeline, or brings it back when it was put away. A wide one takes most of the window. */
async function float(label, what, wide) {
  if (!session_id) throw new Error("Open the timeline from Rex to see terminals");
  const { windows } = await call("session.view", { session_id }), p = plan(), mine = windows.find((w) => w.layers.some((l) => l.blocks.some((b) => b.block_id === block)));
  const had = mine.layers.find((l) => l.kind === "floating" && l.blocks[0].label === label);
  if (had) return call("session.set_layer_state", { session_id, layer_id: had.layer_id, state: "normal", focus: true });
  const bounds = wide ? [0.05, 0.05, 0.9, 0.89] : [p.mid / p.W, BAR / p.H, p.wide / p.W, 1 - (BAR + 20) / p.H];
  await call("session.new_layer", { session_id, window_id: mine.window_id, bounds, focus: true, layout: { block: { label, ...what } } });
}

/** What you did shows at once, though your pointer is on the feed. */
async function fresh() { state.board = await ask("/board"); state.list = []; }

async function act({ what, id }) {
  const card = state.board.cards.find((c) => c.id === id);
  if (!["reply", "send"].includes(what)) state.typing = undefined;
  if (!["search", "open"].includes(what)) state.search = undefined;
  if (what === "tab") Object.assign(state, { tab: id, scroll: 0, list: [], at: new Map() });
  else if (what === "top") Object.assign(state, { page: undefined, scroll: 0, over: {} });
  else if (what === "fresh") Object.assign(state, { list: posts(), scroll: 0 });
  else if (what === "back") state.page = undefined;
  else if (what === "issue") state.page = id;
  else if (what === "close") state.closed.add(id);
  else if (what === "search") state.search ??= "";
  else if (what === "reply") state.typing ??= { id, text: "" };
  else if (what === "send" && state.typing?.text.trim()) { const { text } = state.typing; state.typing = undefined; await (card ? ask("/message", { ticket: id, text, chat: true }) : ask("/post", { text, reply_to: id })); await fresh(); }
  else if (what === "vote") { const [post, option] = id.split(" "); await ask("/vote", { post, option: Number(option) }); await fresh(); }
  else if (what === "poll") Object.assign(state, { page: undefined, tab: "all", scroll: 0, list: [] });
  else if (what === "like" && !card) { await ask("/like", { post: id }); await fresh(); }
  else if (what === "link") await run("open", id);
  else if (what === "like" && card?.column === "review") { await ask("/approve", { ticket: id }, 600_000); await fresh(); } // it is tested again first, after the merges before it
  else if (what === "lead" || what === "compose") await terminal("Main agent", [process.execPath, join(here, "lead.mjs")], { BACKLOG_WORK: work, BACKLOG_CLI: cli });
  else if (what === "open" && !card?.run) state.page = id;
  else if (what === "open") { state.opened = id; await terminal(`#${id} ${card.title}`, [process.execPath, join(here, "agent.mjs"), id], { BACKLOG_WORK: work, BACKLOG_CLI: cli }); }
  else if (what === "pull" || what === "fix") { if (card.change) await float(card.pr ? `PR #${card.pr.number}` : `Fix for #${id}`, { flavor: "dev.agentrun.pull", options: { session: session_id, ticket: id } }, true); else state.page = id; }
  else if (what === "repo") await run("open", `https://github.com/${state.board.github}`);
  else if (what === "grid" || what === "issues") await run("do", "-s", session_id, `backlog_${what}`);
}

let next;
const show = () => { clearTimeout(next); view(); if (state.moving) next = setTimeout(show, 33); };
/** Keys that go to a box being typed in: what it holds then, or undefined when it is left. */
const typed = (text, key) => key === "\x1b" ? undefined : key === "\x7f" ? [...text].slice(0, -1).join("") : key.startsWith("\x1b") ? text : text + key.replace(/[\x00-\x1f]+/g, " ");
async function hear(event) {
  const p = plan(), x = event.x === undefined ? 0 : ((event.x + 0.5) * screen.cell.w) / p.u;
  try {
    if (event.kind === "wheel") { const side = p.left !== false && x < p.mid ? "left" : p.right !== false && x >= p.right ? "right" : "scroll"; state[side] += event.by * 48; }
    if (event.kind === "move") {
      const now = screen.under(event.x, event.y);
      const same = now.what === state.over.what && now.id === state.over.id && now.tile === state.over.tile;
      state.over = { ...now, mid: x >= p.mid && x < p.mid + p.wide }; state.moved = Date.now();
      if (same) return;
    }
    if (event.kind === "press") { state.note = undefined; const hit = screen.under(event.x, event.y); if (hit.what) await act(hit); }
    if (event.kind === "paste" || event.kind === "key") {
      const key = event.key ?? event.text.replace(/[\r\n]+/g, " ");
      if (state.typing) { if (key === "\r") await act({ what: "send", id: state.typing.id }); else { const text = typed(state.typing.text, key); state.typing = text === undefined ? undefined : { ...state.typing, text }; } }
      else if (state.search !== undefined) state.search = key === "\r" ? undefined : typed(state.search, key);
      else if (key === "q" || key === "\x03") process.exit();
      else if (key === "\x1b") state.page = undefined;
      else if (key === "\r" || key === "n") await act({ what: "lead" });
      else if (key === "\t") await act({ what: "tab", id: TABS[(TABS.findIndex(([id]) => id === state.tab) + 1) % TABS.length][0] });
      else if (key === "/") await act({ what: "search" });
      else if (key === ".") await act({ what: "fresh" });
      else state.scroll += { j: 120, "\x1b[B": 120, k: -120, "\x1b[A": -120, " ": 800, "\x1b[6~": 800, "\x1b[5~": -800, g: -1e6 }[key] ?? 0;
    }
  } catch (error) { state.note = error.message.slice(0, 60); }
  show();
}

if (!(await screen.open(hear))) { console.error("The timeline needs a terminal that shows images, such as Rex, Ghostty or kitty."); process.exit(1); }
setInterval(() => { state.tick++; show(); }, 125);
for (;;) {
  try { state.board = await ask("/board"); } catch (error) { state.note = `The board: ${error.message}`.slice(0, 60); }
  await new Promise((r) => setTimeout(r, 400));
}
