// The timeline: what the team says, newest first, with the team on the left and the work on the right.
// Places are in units of which a window of a usual shape is 2000 wide.
import { setTimeout as sleep } from "node:timers/promises";
import { askBoard, mediaDir } from "../panes/client.mjs";
import { Brush } from "./brush.mjs";
import { Column, TABS } from "./column.mjs";
import { Pictures } from "./pictures.mjs";
import { openAgent, openLead, openLink, openPull } from "./rex.mjs";
import { Screen } from "./screen.mjs";
import { drawTeam, drawWork } from "./sides.mjs";

const POLL_MS = 400;
const FRAME_MS = 125;
const MOVING_FRAME_MS = 33;
const WHEEL = 48;
const SCROLL_KEYS = {
  j: 120, "\x1b[B": 120, k: -120, "\x1b[A": -120, " ": 800, "\x1b[6~": 800, "\x1b[5~": -800, g: -Infinity,
};

const screen = new Screen();
const column = new Column(new Pictures(mediaDir));
let board = await askBoard("/board");
let pointer = {}; // the tile under it, and what a click there does
let pointedAt = 0; // when it last moved over a post
let typing; // the reply being written: { id, text }
let note; // what went wrong last
const scrolls = { team: 0, work: 0 };
const farthest = { team: 0, work: 0 };

// ---- drawing

/** Where the columns are. A narrow window has no room for the work, and a narrower one none for the team. */
function areas() {
  const width = screen.cols * screen.cell.w;
  const unit = Math.max(width / 2000, screen.cell.h * 0.04);
  const w = width / unit;
  const h = (screen.rows * screen.cell.h) / unit;
  const team = w >= 1130 ? 330 : 0;
  const work = w >= 1660 ? 520 : 0;
  const middle = Math.min(792, w - team - work);
  const x = (w - team - middle - work) / 2;
  return {
    unit,
    team: team && { x, w: 300, h },
    column: { x: x + team, w: middle, h },
    work: work && { x: x + team + middle + 30, w: 490, h },
  };
}

function draw() {
  const { unit, ...places } = areas();
  const tiles = [];

  /** Adds a tile. `look` names all that is drawn in it, and a `clear` one has no ground of its own. */
  function tile(key, { x, y, w, h, z, clear }, look, paint) {
    if (y + h <= 0 || y >= places.column.h) return;
    tiles.push({
      key,
      x: x * unit,
      y: y * unit,
      w: w * unit,
      h: h * unit,
      z,
      look: JSON.stringify([unit, look]),
      draw(ctx, hit) {
        ctx.scale(unit, unit);
        const g = new Brush(ctx);
        if (!clear) g.fill(0, 0, w, h, "#000");
        paint(g, (x, y, w, h, ...does) => hit(x * unit, y * unit, w * unit, h * unit, ...does));
      },
    });
  }

  const over = (what, id) => pointer.what === what && pointer.id === id;
  const view = { board, over, pointed: pointer.tile, under: [pointer.what, pointer.id] };
  const whoIs = (id) => board.cards.find((card) => card.id === id) ?? { agent: id };
  column.update(board, { typing, pointedAt });
  column.draw(tile, places.column, { ...view, whoIs, typing, note });
  if (places.team) farthest.team = drawTeam(tile, places.team, { ...view, scroll: scrolls.team });
  if (places.work) farthest.work = drawWork(tile, places.work, { ...view, scroll: scrolls.work });
  screen.frame(tiles);
}

let timer;
function show() {
  clearTimeout(timer);
  draw();
  timer = setTimeout(show, column.moving ? MOVING_FRAME_MS : FRAME_MS);
}

// ---- what a click or a key does

/** Asks the board to do something, and shows the result though the pointer is on a post. */
async function change(path, body) {
  await askBoard(path, body);
  board = await askBoard("/board");
  column.refresh();
}

const actions = {
  tab: (id) => column.show(id),
  fresh: () => column.show(column.tab),
  lead: () => openLead(),
  open: (id) => openAgent(board.cards.find((card) => card.id === id)),
  pull: (id) => openPull(id),
  link: (url) => openLink(url),
  like: (post) => change("/like", { post }),
  vote(id) {
    const [post, option] = id.split(" ");
    return change("/vote", { post, option: Number(option) });
  },
  reply(id) {
    typing = { id, text: "" };
  },
  send(id) {
    const { text } = typing;
    if (!text.trim()) return undefined;
    typing = undefined;
    const isTicket = board.cards.some((card) => card.id === id);
    return isTicket ? change("/message", { ticket: id, text }) : change("/post", { text, reply_to: id });
  },
};

function click(event) {
  const { what, id } = screen.under(event);
  if (what !== "reply" && what !== "send") typing = undefined;
  return actions[what]?.(id);
}

function press(key) {
  if (key === "\x03") process.exit();
  if (typing) return type(key);
  if (key === "\r") return openLead();
  if (key === ".") return actions.fresh();
  if (key === "\t") {
    const at = TABS.findIndex(([id]) => id === column.tab);
    return column.show(TABS[(at + 1) % TABS.length][0]);
  }
  if (SCROLL_KEYS[key]) column.scroll += SCROLL_KEYS[key];
}

function type(key) {
  const { id, text } = typing;
  if (key === "\r") return actions.send(id);
  if (key === "\x1b") typing = undefined;
  else if (key === "\x7f") typing = { id, text: [...text].slice(0, -1).join("") };
  else if (!key.startsWith("\x1b")) typing = { id, text: text + key.replace(/[\x00-\x1f]+/g, " ") };
}

function move(event) {
  const { unit, column: middle } = areas();
  pointer = screen.under(event);
  if (event.x >= middle.x * unit && event.x < (middle.x + middle.w) * unit) pointedAt = Date.now();
  else pointedAt = 0;
}

function turnWheel({ x, by }) {
  const { unit, column: middle } = areas();
  const at = x / unit;
  if (at >= middle.x && at < middle.x + middle.w) {
    column.scroll += by * WHEEL;
    return;
  }
  const side = at < middle.x ? "team" : "work";
  scrolls[side] = Math.max(0, Math.min(farthest[side], scrolls[side] + by * WHEEL));
}

const handlers = {
  resize() {},
  move,
  wheel: turnWheel,
  press: click,
  key: ({ key }) => press(key),
  paste: ({ text }) => typing && type(text.replace(/\s+/g, " ")),
};

async function hear(event) {
  try {
    if (event.kind === "press" || event.kind === "key") note = undefined;
    await handlers[event.kind](event);
  } catch (error) {
    note = error.message;
  }
  show();
}

if (!(await screen.open(hear))) {
  console.error("The timeline needs a terminal that shows images, such as Rex's.");
  process.exit(1);
}
show();
for (;;) {
  await sleep(POLL_MS);
  try {
    board = await askBoard("/board");
  } catch (error) {
    note = `The board: ${error.message}`;
  }
}
