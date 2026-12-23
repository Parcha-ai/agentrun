// The sides of the timeline: the team on the left, and the state of the work on the right.
import { AGENT, COLOR } from "./brush.mjs";
import { ago, count, dots, STAGES } from "./words.mjs";

const ROW = 63.5;
const FOOT = 96; // the main agent, under the team
const LIGHTS = { working: COLOR.link, blocked: COLOR.amber, review: COLOR.green, done: COLOR.purple };

/** The team: every agent with its ticket, and the main agent at the foot. Returns how far it can scroll. */
export function drawTeam(tile, { x, w, h }, { board, over, pointed, scroll }) {
  const { cards, lead } = board;
  const foot = h - FOOT;
  cards.forEach((card, i) => {
    const lit = over("open", card.id) && pointed === `agent ${card.id}`;
    const pulse = card.column === "working" ? Math.floor(Date.now() / 125) % 16 : 0;
    const look = [card.title, card.column, lit, pulse];
    tile(`agent ${card.id}`, { x, y: 12 - scroll + i * ROW, w, h: ROW, z: 1 }, look, (g, hit) => {
      if (lit) g.box(0, 0, w, ROW, 16, COLOR.lit);
      g.face(card.agent, card.who.handle, 14, 13, 38);
      const light = LIGHTS[card.column];
      if (light) g.dot(49, 16, 4 + Math.abs(8 - pulse) / 6, light);
      const active = ["working", "blocked", "review"].includes(card.column);
      g.font(20, 600).text(g.fit(card.title, w - 90), 74, 29, active ? COLOR.ink : COLOR.dim);
      g.font(16).text(dots(card.who.name, AGENT[card.agent].name), 74, 50, COLOR.dim);
      hit(0, 0, w, ROW, "open", card.id);
    });
  });

  const running = cards.filter((card) => card.column === "working").length;
  const lit = over("lead");
  tile("lead", { x, y: foot, w, h: FOOT, z: 6 }, [lit, running, lead.busy], (g, hit) => {
    if (lit) g.box(0, 8, w, 73, 16, COLOR.lit);
    g.face("lead", "main", 7, 18, 53);
    g.font(20, 700).text("Main agent", 74, 41);
    const doing = running ? `${count(running, "agent")} running` : lead.busy ? "Thinking" : "@main";
    g.font(20).text(doing, 74, 67, COLOR.dim);
    hit(0, 0, w, FOOT, "lead");
  });
  return Math.max(0, 12 + cards.length * ROW - foot);
}

/** The panels about the work. Returns how far they can scroll. */
export function drawWork(tile, { x, w, h }, { board, over, pointed, scroll }) {
  const panels = [attention(board), pullRequests(board), issues(board), workspace(board)];
  let y = 16 - scroll;
  for (const panel of panels.filter(Boolean)) {
    const height = 66 + panel.rows.length * panel.row + 10;
    const isLit = (row) => pointed === panel.title && row.click && over(...row.click);
    const lit = panel.rows.findIndex(isLit);
    tile(panel.title, { x, y, w, h: height, z: 1 }, [panel.rows, lit], (g, hit) => {
      g.box(0, 0, w, height, 20, COLOR.panel, COLOR.side);
      g.font(23, 600).text(panel.title, 27, 43);
      panel.rows.forEach((row, i) => {
        const top = 66 + i * panel.row;
        if (i === lit) g.fill(2, top, w - 4, panel.row, COLOR.lit);
        panel.draw(g, row, top, w);
        if (row.click) hit(0, top, w, panel.row, ...row.click);
      });
    });
    y += height + 21.5;
  }
  return Math.max(0, y + scroll - h);
}

/** Who waits for the person or, when nobody does, who is at work. */
function attention({ cards }) {
  const waiting = cards.filter((card) => card.column === "blocked");
  const working = cards.filter((card) => card.column === "working").sort((a, b) => b.said_at - a.said_at);
  const shown = (waiting.length ? waiting : working).slice(0, 2);
  if (!shown.length) return undefined;
  return {
    title: waiting.length ? "Needs you" : "Live on AgentRun",
    row: 84,
    rows: shown.map((card) => ({
      agent: card.agent,
      who: card.who,
      about: waiting.length ? `#${card.id}` : count(card.step_count, "step"),
      text: waiting.length ? card.question ?? card.says : card.title,
      color: waiting.length ? COLOR.amber : COLOR.link,
      click: card.question ? ["tab", "blocked"] : ["open", card.id],
    })),
    draw(g, { agent, who, about, text, color }, y, w) {
      g.dot(54, y + 34, 27, color);
      g.dot(54, y + 34, 24.5, COLOR.panel);
      g.face(agent, who.handle, 32, y + 12, 44);
      const end = g.font(18, 600).text(who.name, 97, y + 22);
      g.font(18).text(about, end + 10, y + 22, COLOR.dim);
      g.font(19, 600).wrap(text, w - 125, 2).forEach((line, i) => g.text(line, 97, y + 46 + i * 21.5));
    },
  };
}

function pullRequests({ cards }) {
  const rows = ["review", "done"]
    .flatMap((column) => cards.filter((card) => card.column === column && card.pr))
    .slice(0, 3);
  if (!rows.length) return undefined;
  return {
    title: "Pull requests",
    row: 84,
    rows: rows.map(({ id, title, column, pr, who, moved_at }) => {
      return { title, column, pr, about: dots(`#${pr.number}`, who.name, ago(moved_at)), click: ["pull", id] };
    }),
    draw(g, { title, column, pr, about }, y, w) {
      g.font(19, 600).text(g.fit(title, w - 55), 27.5, y + 24);
      g.font(16).text(about, 27.5, y + 47, COLOR.dim);
      const end = g.font(16, 600).text(STAGES[column], 27.5, y + 69, LIGHTS[column]);
      const next = g.text(`+${pr.plus}`, end + 12, y + 69, COLOR.green);
      g.text(`−${pr.minus}`, next + 7, y + 69, COLOR.red);
    },
  };
}

function issues({ cards }) {
  const rows = ["blocked", "working", "backlog", "review"]
    .flatMap((column) => cards.filter((card) => card.column === column))
    .slice(0, 4);
  if (!rows.length) return undefined;
  return {
    title: "What we're tackling",
    row: 64,
    rows: rows.map(({ id, title, column, url }) => {
      return { title, about: dots(`Issue #${id}`, STAGES[column]), click: ["link", url] };
    }),
    draw(g, { title, about }, y, w) {
      g.font(17).text(about, 27.5, y + 22, COLOR.dim);
      g.font(20, 600).text(g.fit(title, w - 55), 27.5, y + 47);
    },
  };
}

function workspace({ repo, cards, started_at }) {
  const done = cards.filter((card) => card.column === "done").length;
  const spent = cards.reduce((sum, card) => sum + (card.usd ?? 0), 0);
  const over = cards.every((card) => ["done", "cancelled"].includes(card.column));
  const end = over ? Math.max(...cards.map((card) => card.moved_at)) : Date.now();
  const time = started_at ? `${Math.floor((end - started_at) / 60_000)}m` : "not yet";
  return {
    title: "Workspace",
    row: 40,
    rows: [
      { icon: "folder-git-2", label: repo, value: "main", click: ["link", `https://github.com/${repo}`] },
      { icon: "git-merge", label: "Merged", value: `${done} of ${cards.length}` },
      { icon: "wallet", label: "Spent", value: `$${spent.toFixed(2)}` },
      { icon: "clock", label: "Running", value: time },
    ],
    draw(g, { icon, label, value }, y, w) {
      g.icon(icon, 39, y + 18, 21, COLOR.dim);
      g.font(19, 600).text(g.fit(label, w - 160), 64, y + 25);
      g.font(19).text(value, w - 28, y + 25, COLOR.dim, "right");
    },
  };
}
