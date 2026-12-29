// Draws one post: who wrote it, what it says, and under that a poll, a picture, a terminal or a pull request.
import { AGENT, COLOR } from "./brush.mjs";
import { ago, count, dots, markUp, shortenLinks } from "./words.mjs";

const LEFT = 85; // where a post's words start, right of the face
const RIGHT = 22.5; // clear at the right edge
const LINE = 26.5; // between lines of words
const TALLEST_PICTURE = 510;
const BUTTON = 178; // the "Open terminal" button
const CODE = { run: "#e6e6e6", out: COLOR.dim };

/**
 * Lays out a post `width` wide, with a brush that only measures. Returns its height, `draw(g, hit)`, and where
 * its picture goes. `state` holds { over(what, id), pointed, typing, picture }; `hit(x, y, w, h, what, id)` is
 * told what a click does.
 */
export function layOut(g, item, width, state) {
  const area = { x: LEFT, w: width - LEFT - RIGHT };
  const parts = [
    note(item),
    header(item, area, state),
    item.post?.to && replyingTo(item, area),
    words(g, item, area),
    item.post?.media && media(item, area, state),
    item.post?.poll && poll(g, item, area, state),
    item.card && ticket(g, item.card, area, state),
    state.typing && replyBox(item, area, state),
    actions(item, state),
  ];

  let height = 0;
  let picture;
  const placed = [];
  for (const part of parts.filter(Boolean)) {
    placed.push({ part, y: height });
    if (part.picture) picture = { ...part.picture, y: height + part.picture.y };
    height += part.height;
  }
  return {
    height,
    picture,
    draw: (g, hit) => placed.forEach(({ part, y }) => part.draw(g, y, hit)),
  };
}

/** What a click on a post opens. */
export function target(item) {
  if (item.agent === "you") return undefined;
  return item.agent === "lead" ? ["lead"] : ["open", item.ticket];
}

// ---- who, and what they say

function note({ card, post }) {
  let shown;
  if (post?.poll && !post.poll.closed_at) shown = ["bell", "Waiting on you", COLOR.amber];
  if (card?.column === "blocked") shown = ["bell", "Needs you", COLOR.amber];
  if (card?.column === "done") shown = ["git-merge", `${card.by} merged`, COLOR.dim];
  if (!shown) return { height: 16, draw() {} };
  const [icon, text, color] = shown;
  return {
    height: 43.5,
    draw(g, y) {
      g.icon(icon, 63, y + 27.5, 18, color);
      g.font(18, 700).text(text, LEFT, y + 34, color);
    },
  };
}

function header(item, { x, w }, state) {
  const { agent, who, model, at } = item;
  const opens = target(item);
  return {
    height: 29,
    draw(g, y, hit) {
      g.face(agent, who.handle, 21.5, y, 53);
      const end = g.font(20, 700).text(who.name, x, y + 20.5);
      const about = dots(`@${who.handle}`, model, ago(at));
      g.font(20).text(g.fit(about, w - (end - x) - (opens ? BUTTON + 24 : 12)), end + 9, y + 20.5, COLOR.dim);
      if (opens) terminalButton(g, x + w + 6.5 - BUTTON, y - 6, item, state, hit);
    },
  };
}

function terminalButton(g, x, y, item, { pointed }, hit) {
  const ink = pointed ? COLOR.dark : COLOR.ink;
  const tint = item.agent === "lead" ? COLOR.ink : AGENT[item.agent].color;
  g.box(x, y, BUTTON, 36, 18, pointed ? COLOR.ink : COLOR.lit, pointed ? undefined : COLOR.rule);
  g.icon("square-terminal", x + 22, y + 18, 20, pointed ? ink : tint);
  g.font(17, 700).text("Open terminal", x + 40, y + 24, ink);
  hit(x, y, BUTTON, 36, ...target(item));
}

function replyingTo({ post }, { x }) {
  return {
    height: 29,
    draw(g, y) {
      const end = g.font(20).text("Replying to ", x, y + 20.5, COLOR.dim);
      g.text(`@${post.to}`, end, y + 20.5, COLOR.link);
    },
  };
}

function words(g, { text }, { x, w }) {
  const { short, links } = shortenLinks(text);
  const lines = g.font(20).wrap(short, w, 12);
  return {
    height: lines.length * LINE + 4,
    draw(g, y, hit) {
      g.font(20);
      lines.forEach((line, i) => {
        const base = y + 20.5 + i * LINE;
        let at = x;
        for (const { text, marked, link } of markUp(line, links)) {
          const end = g.text(text, at, base, marked ? COLOR.link : COLOR.ink);
          if (link) hit(at, base - 20, end - at, LINE, "link", link);
          at = end;
        }
      });
    },
  };
}

// ---- pictures and polls

function media({ who }, { x, w }, { picture }) {
  const height = picture ? Math.min(TALLEST_PICTURE, w * picture.ratio) : 200;
  return {
    height: height + 12,
    picture: { x, y: 12, w, h: height },
    draw(g, y) {
      if (picture) return g.image(picture.frames[0], x, y + 12, w, height, 20);
      g.box(x, y + 12, w, height, 20, COLOR.panel, COLOR.rule);
      g.font(18).text(`Loading ${who.name}'s picture…`, x + w / 2, y + 12 + height / 2, COLOR.dim, "center");
    },
  };
}

/** A poll. The person's press on an option decides it, and each teammate's face stands on its vote. */
function poll(g, item, { x, w }, state) {
  const { options, closed_at, picked, answer } = item.post.poll;
  const votes = options.flatMap((option) => option.votes);
  const row = 54;

  function drawOption(g, y, { text, votes: voters }, i, hit) {
    const id = `${item.id} ${i + 1}`;
    const won = picked === i;
    const lit = !closed_at && state.over("vote", id);
    const tint = won ? COLOR.green : COLOR.link;
    const share = votes.length ? voters.length / votes.length : 0;
    g.box(x, y, w, 44, 12, lit ? "#0c2a40" : COLOR.lit);
    if (share) g.box(x, y, Math.max(24, w * share), 44, 12, `${tint}${closed_at && !won ? "26" : "4d"}`);
    if (won || !closed_at) g.box(x, y, w, 44, 12, undefined, lit ? COLOR.ink : tint);

    const ink = won || lit ? COLOR.ink : closed_at ? COLOR.dim : COLOR.link;
    const end = g.font(20, closed_at && !won ? 400 : 700).text(g.fit(text, w - 250), x + 18, y + 29, ink);
    if (won) g.icon("circle-check", end + 20, y + 22, 21, COLOR.green);
    const percent = votes.length ? `${Math.round(share * 100)}%` : "";
    g.font(18, 600).text(percent, x + w - 16, y + 28.5, won ? COLOR.ink : COLOR.dim, "right");
    voters.filter((id) => id !== "you").slice(0, 6).forEach((id, j) => {
      const voter = state.whoIs(id);
      g.dot(x + w - 88 - j * 21, y + 22, 15, "#000");
      g.face(voter.agent, voter.who?.handle, x + w - 101 - j * 21, y + 9, 26);
    });
    if (!closed_at) hit(x, y, w, 44, "vote", id);
  }

  function drawFoot(g, y, hit) {
    if (closed_at) {
      const said = picked === undefined ? `You said: ${answer}` : "You decided";
      const foot = options.length ? dots(count(votes.length, "vote"), said) : said;
      return g.font(18).text(g.fit(foot, w), x, y, COLOR.dim);
    }
    const foot = options.length ? `${count(votes.length, "vote")} · Your vote decides it · ` : "";
    const start = g.font(18).text(foot, x, y, COLOR.dim);
    const ask = options.length ? "answer in your own words" : "Answer";
    const end = g.text(ask, start, y, state.over("reply", item.id) ? COLOR.ink : COLOR.link);
    hit(start, y - 20, end - start, 28, "reply", item.id);
  }

  return {
    height: options.length * row + 34,
    draw(g, y, hit) {
      options.forEach((option, i) => drawOption(g, y + 10 + i * row, option, i, hit));
      drawFoot(g, y + options.length * row + 28, hit);
    },
  };
}

// ---- a ticket's work

function ticket(g, card, area, state) {
  if (card.column === "blocked") return trouble(g, card, area);
  if (card.pr) return pullRequest(g, card, area, state);
  if (card.column === "working") return terminal(card, area);
  return undefined;
}

/** Why an agent cannot go on by itself. */
function trouble(g, card, { x, w }) {
  const lines = g.font(22, 600).wrap(card.says, w - 48, 4);
  const height = lines.length * 29 + 30;
  return {
    height: height + 12,
    draw(g, y) {
      g.box(x, y + 12, w, height, 20, "#171003", "#6b4b10");
      g.font(22, 600);
      lines.forEach((line, i) => g.text(line, x + 24, y + 48 + i * 29, "#ffd98f"));
    },
  };
}

/** The last commands an agent ran, as its terminal shows them. */
function terminal(card, { x, w }) {
  const ran = card.steps.filter((step) => step.kind !== "say").slice(-5);
  if (!ran.length) return undefined;
  const height = 58 + ran.length * 26;
  return {
    height: height + 12,
    draw(g, y) {
      const top = y + 12;
      g.box(x, top, w, height, 20, COLOR.panel, COLOR.rule);
      g.font(16, 500).text(`${AGENT[card.agent].name}: #${card.id}`, x + 22, top + 29, COLOR.dim);
      g.mono(16.5);
      ran.forEach(({ kind, text }, i) => {
        const base = top + 62 + i * 26;
        if (kind === "run") g.text("$", x + 22, base, AGENT[card.agent].color);
        g.text(g.fit(text, w - 66), x + 42, base, CODE[kind]);
      });
    },
  };
}

/** A pull request: a poster of what it is for, its size, its checks, and a way into the changes. */
function pullRequest(g, card, { x, w }, state) {
  const { paper } = AGENT[card.agent];
  const title = g.font(44, 700).wrap(card.title, w - 290, 3);
  const height = 210;
  return {
    height: height + 12,
    draw(g, y, hit) {
      const top = y + 12;
      const bar = top + height - 58;
      g.ctx.save();
      g.ctx.beginPath();
      g.ctx.roundRect(x, top, w, height, 20);
      g.ctx.clip();
      g.fill(x, top, w, height, paper);
      g.mark(card.agent, x + w - 130, top + 76, 210, AGENT[card.agent].color);
      g.font(44, 700);
      title.forEach((line, i) => g.text(line, x + 24, top + 54 + i * 44, COLOR.dark));
      g.fill(x, bar, w, 58, state.over("pull", card.id) ? "#1c1c1c" : COLOR.panel);
      drawPullRequestBar(g, card, x, bar, w);
      g.ctx.restore();
      g.box(x, top, w, height, 20, undefined, COLOR.rule);
      hit(x, top, w, height, "pull", card.id);
    },
  };
}

const VERDICTS = {
  pass: ["✓ checks", COLOR.green],
  fail: ["✕ checks", COLOR.red],
  running: ["checks running", COLOR.amber],
  none: ["waiting for checks", COLOR.dim],
};

function drawPullRequestBar(g, { pr, column }, x, y, w) {
  const merged = column === "done";
  const base = y + 36;
  const [verdict, tint] = VERDICTS[pr.verdict];
  g.icon(merged ? "git-merge" : "git-pull-request", x + 30, y + 29, 22, merged ? COLOR.purple : COLOR.green);
  let at = g.font(19, 700).text(`#${pr.number} ${merged ? "Merged" : "Open"}`, x + 52, base);
  at = g.font(18, 600).text(`+${pr.plus}`, at + 16, base, COLOR.green);
  at = g.text(`−${pr.minus}`, at + 8, base, COLOR.red);
  at = g.font(18).text(count(pr.files, "file"), at + 14, base, COLOR.dim);
  g.text(verdict, at + 16, base, tint);
  g.font(18, 700).text("View changes ›", x + w - 20, base, COLOR.ink, "right");
}

// ---- answering

function replyBox({ id }, { x, w }, { typing }) {
  return {
    height: 60,
    draw(g, y, hit) {
      const top = y + 14;
      g.box(x, top, w, 46, 23, "#000", COLOR.link);
      g.font(20);
      let shown = typing.text;
      while (g.width(shown) > w - 150) shown = shown.slice(1);
      g.text(`${shown}▏`, x + 20, top + 30);
      g.box(x + w - 90, top + 5, 85, 36, 18, shown ? COLOR.ink : "#b2b2b2");
      g.font(18, 700).text("Reply", x + w - 47.5, top + 29, COLOR.dark, "center");
      hit(x + w - 95, top, 95, 46, "send", id);
    },
  };
}

function actions(item, state) {
  const { id, post, card } = item;
  const liked = post?.likes.includes("you");
  const buttons = [];
  if (post || card?.run) buttons.push(["reply", "message-circle", post?.replies ?? card.messages, COLOR.link]);
  if (post && item.agent !== "you") buttons.push(["like", "heart", post.likes.length, COLOR.pink, liked]);
  return {
    height: buttons.length ? 60 : 24,
    draw(g, y, hit) {
      buttons.forEach(([what, icon, total, tint, solid], i) => {
        const x = 98 + i * 110;
        const middle = y + 32;
        const color = solid || state.over(what, id) ? tint : COLOR.dim;
        g.icon(icon, x, middle, 22, color, { solid });
        if (total) g.font(18).text(String(total), x + 19, middle + 6.5, color);
        hit(x - 20, middle - 20, 80, 40, what, id);
      });
    },
  };
}
