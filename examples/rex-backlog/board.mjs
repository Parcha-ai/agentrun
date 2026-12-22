// The board: where every ticket is, and the tools the main agent moves them with. One ticket is one run.
// `node board.mjs` prepares the shop and the agents, starts the main agent, and serves the board on this machine.
// Views read GET /board and draw it any way they like; the Rex board is one of them.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { merge, openShop, prompt, propose } from "./backlog.mjs";
import { openGitHub } from "./github.mjs";
import { breaks, persona, social, Timeline } from "./timeline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1"; // key-gate: loopback-rule the board listens on this machine only
const TRIES = 3;
const REST_MS = 15_000; // between an agent's breaks
const SETTLE_MS = 4_000; // after a message, a run's old end is not a new one

/** A run an open terminal holds reads working and idle once its turn is over. */
const over = (run) => run.status === "completed" || (run.status === "working" && run.state === "idle");
const ended = (run) => ["completed", "failed", "cancelled"].includes(run.status);

export class Board {
  /** `api(method, path, body)` answers AgentRun's JSON; `fix(card)` reads the file its agent wrote; `tell(text)` is a message to the main agent; `github`, if there is one, opens and merges pull requests; `timeline` is where the agents post. */
  constructor({ tickets, shop, batch, api, fix, tell, github, timeline, now = Date.now }) {
    Object.assign(this, { shop, batch, api, fix, tell, github, timeline, now, news: [], runs: new Map(), since: null });
    this.cards = tickets.map((t) => ({ ...t, want: "backlog", stage: null, says: "", feed: [], steps: 0, tries: 1, hold: 0, mail: [], breaks: 0 }));
  }

  /** What the timeline has for an agent. It waits until the agent can take it. */
  mail(id, text) {
    const card = this.cards.find((c) => c.id === id);
    if (card) card.mail.push(text);
    else if (id === "lead") this.news.push(`[timeline] ${text}`);
  }

  column(card) {
    const run = this.runs.get(card.run);
    if (card.stage === "done") return "done";
    if (card.want !== "work") return card.want;
    if (card.stage) return card.stage; // review or blocked
    if (run && !card.paused && this.now() > card.hold && ["input_required", "failed", "cancelled"].includes(run.status)) return "blocked";
    return "working";
  }

  view() {
    return { since: this.since, github: this.github?.repo, lead: this.lead, posts: this.timeline?.posts, cards: this.cards.map((c) => {
      const run = this.runs.get(c.run), column = this.column(c);
      const question = column === "blocked" ? run?.pending?.question : undefined;
      const last = c.stage || !run ? c.settled : ended(run) ? Date.parse(run.ended_at) : this.now();
      return { id: c.id, title: c.title, about: c.about, file: c.file, agent: c.agent, who: c.who && { name: c.who.name, handle: c.who.handle }, model: c.model, column, run: c.run, feed: c.feed, steps: c.steps, messages: c.messages, words: c.words, diff: c.diff, pr: c.pr, by: c.by,
        usd: run?.cost?.usd, seconds: run && last ? Math.max(0, Math.round((last - Date.parse(run.created_at)) / 1000)) : undefined, over: run ? over(run) || ended(run) : false, question, said_at: c.said_at, moved_at: c.moved_at, says: column === "backlog" && c.run ? "paused" : question ? `? ${question}` : column === "blocked" && !c.stage ? run.status === "input_required" ? "stopped" : run.status : c.says };
    }) };
  }

  /** The cards named, or every card `among` takes when none is. */
  pick(ids, among) {
    if (!ids?.length) return this.cards.filter((c) => among.includes(this.column(c)));
    return ids.map((id) => this.cards.find((c) => c.id === String(id).replace("#", "")) ?? fail(`there is no ticket ${id}`));
  }

  start(ids) {
    this.since ??= this.now();
    const cards = this.pick(ids, ["backlog"]);
    for (const card of cards) if (card.want === "backlog") {
      card.asked = undefined; // what waited on the main agent before the pause is told to it again
      if (card.stage === "review") this.ready(card);
    }
    return this.want(cards, "work", "in progress");
  }
  pause(ids) { return this.want(this.pick(ids, ["working", "blocked", "review"]), "backlog", "back in the backlog"); }
  cancel(ids) { return this.want(this.pick(ids, ["backlog", "working", "blocked", "review"]), "cancelled", "cancelled"); }
  want(cards, want, words) {
    const moved = cards.filter((c) => c.stage !== "done" && c.want !== "cancelled");
    for (const card of moved) card.want = want;
    const kept = cards.filter((c) => !moved.includes(c));
    return `${moved.length ? `${list(moved)} ${words}.` : "Nothing moved."}${kept.length ? ` ${list(kept)} already done or cancelled.` : ""}`;
  }

  async message(id, text) {
    const [card] = this.pick([id], []);
    if (card.want !== "work" || !card.run || card.stage === "done") fail(`#${card.id} has no agent at work: it is ${this.column(card)}`);
    await this.api("POST", `/runs/${card.run}/messages`, { content: text });
    Object.assign(card, { stage: null, messages: (card.messages ?? 0) + 1, hold: this.now() + SETTLE_MS, says: `told: ${text}`, said_at: this.now() });
    return `Sent to #${card.id}.`;
  }

  /** What the person says on a card. The main agent hears of it, since it may be the answer it is waiting for. */
  async answer(id, text) {
    const said = await this.message(id, text);
    this.news.push(`The person told ${said.slice("Sent to ".length, -1)} on its card: ${text}`);
    return said;
  }

  review(id) {
    const [card] = this.pick([id], []);
    if (this.column(card) !== "review") fail(`#${card.id} is not in review: it is ${this.column(card)}`);
    return `#${card.id} ${card.title}. ${card.says}.\n\nWhat the ticket asks for, as its check:\n${readFileSync(join(this.shop, "check", `${card.file}.mjs`), "utf8")}\nThe fix:\n${card.diff}`;
  }

  /** Merges a fix, on GitHub first where the board has one. `by` is who approved it. */
  async approve(id, by = "Main agent") {
    const [card] = this.pick([id], []);
    if (this.column(card) !== "review" || card.merging) fail(`#${card.id} is not in review: it is ${card.merging ? "being merged" : this.column(card)}`);
    card.merging = true;
    try {
      if (card.pr) await this.github.merge(card);
      merge(this.shop, card);
    } finally { card.merging = false; }
    Object.assign(card, { want: "work", stage: "done", by, says: "merged", said_at: this.now() });
    if (by !== "Main agent") this.news.push(`The person merged #${card.id}. There is nothing left to do on it.`);
    if (this.cards.every((c) => ["done", "cancelled"].includes(this.column(c)))) this.news.push("Every ticket is done or cancelled.");
    return `#${card.id} merged.`;
  }

  ready(card) { this.news.push(`#${card.id} ${card.title} (${card.agent}) is ready for review.`); }

  /** One pass: reads the runs, then brings each one to where its card should be. */
  async tick() {
    const { runs } = await this.api("GET", `/runs?limit=100&label=${encodeURIComponent(`board:${this.batch}`)}`);
    this.runs = new Map(runs.map((run) => [run.run_id, run]));
    // One pass at a time for each card, so a slow one never holds the others up.
    await Promise.all(this.cards.filter((card) => !card.moving).map(async (card) => {
      card.moving = true;
      await this.bring(card).catch((error) => { card.trouble = error.message; });
      card.moving = false;
    }));
    for (const card of this.cards) { const column = this.column(card); if (column !== card.was) Object.assign(card, { was: column, moved_at: this.now() }); }
    const news = this.news.splice(0);
    if (news.length && !(await this.tell(news.join("\n\n")).catch(() => false))) this.news.unshift(...news);
  }

  async bring(card) {
    const run = this.runs.get(card.run);
    if (card.want === "work" && run) await this.deliver(card, run);
    if (card.stage === "done") return;
    if (card.want === "cancelled") {
      if (run && !ended(run)) await this.api("POST", `/runs/${card.run}/cancel`);
      return;
    }
    if (card.want === "backlog") {
      if (run && !card.stage && ["queued", "working"].includes(run.status) && !over(run)) {
        await this.api("POST", `/runs/${card.run}/stop`);
        Object.assign(card, { paused: true, says: "paused" });
      }
      return;
    }
    if (!card.run) {
      // The key is the ticket's own, so a start asked for twice is one run.
      const started = await this.api("POST", `/agents/backlog-${card.agent}/runs`, { ...card.body, ...(card.auth && { mcp_auth: card.auth }), labels: { board: this.batch, ticket: card.id } }, `${this.batch}-${card.id}`);
      Object.assign(card, { run: started.run_id, says: "starting" });
      return;
    }
    if (!run || card.stage) return;
    if (card.paused) {
      if (run.status === "working" && run.state !== "idle") return; // still stopping
      await this.api("POST", `/runs/${card.run}/messages`, { content: "Carry on with the ticket where you left it." });
      Object.assign(card, { paused: false, hold: this.now() + SETTLE_MS, says: "carrying on" });
      return;
    }
    if (this.now() < card.hold) return;
    await this.read(card);
    if (over(run)) return this.finish(card);
    const question = run.pending?.question;
    if (question && card.asked !== run.pending.asked_at) {
      card.asked = run.pending.asked_at;
      this.news.push(`#${card.id} ${card.title} (${card.agent}) is blocked. It asks the person: ${question}`);
    }
  }

  /** Hands an agent its mentions. Never while it waits on the person: it would read a teammate's post as the answer. */
  async deliver(card, run) {
    const resting = card.stage === "review" || card.stage === "done";
    if (resting && !card.mail.length && over(run) && this.timeline && card.breaks < breaks.length && this.now() > card.rest) card.mail.push(breaks[card.breaks++](card.who).replace("[timeline] ", ""));
    if (!card.mail.length || card.paused || this.now() < card.hold || (!resting && over(run)) || ["input_required", "failed", "cancelled"].includes(run.status)) return;
    const mail = card.mail.splice(0);
    await this.api("POST", `/runs/${card.run}/messages`, { content: [...mail.map((text) => `[timeline] ${text}`), `(Your ticket is ${{ working: "in progress", review: "in review", done: "merged" }[this.column(card)] ?? this.column(card)}.)`].join("\n"), ...(ended(run) && card.auth && { mcp_auth: card.auth }) }).catch((error) => { card.mail.unshift(...mail); card.hold = this.now() + SETTLE_MS; throw error; });
    card.rest = this.now() + REST_MS;
  }

  /** The agent's own latest steps and the model that answered, for its card. */
  async read(card) {
    const { rows } = await this.api("GET", `/runs/${card.run}/timeline`);
    const words = spoken(rows);
    if (words) card.words = words;
    const feed = steps(rows), says = feed.findLast((step) => step.kind !== "out")?.text;
    Object.assign(card, { feed: feed.slice(-6), steps: feed.length });
    if (says && says !== card.says) Object.assign(card, { says, said_at: this.now() });
    if (!card.metered) {
      const model = (await this.api("GET", `/runs/${card.run}/usage`)).lines?.find((line) => line.meter === "tokens" && line.model)?.model;
      if (model) for (const c of this.cards) if (c.agent === card.agent && (c === card || !c.model)) Object.assign(c, { model, metered: c === card });
    }
  }

  async finish(card) {
    const result = propose(this.shop, card, await this.fix(card));
    Object.assign(card, { says: result.line, said_at: this.now() });
    await this.read(card).catch(() => {});
    card.says = result.line;
    if (result.ok) {
      if (this.github) card.pr = await this.github.open(card).catch((error) => {
        Object.assign(card, { says: "its pull request did not open; trying again", hold: this.now() + 30_000 });
        throw error;
      });
      Object.assign(card, { stage: "review", diff: result.diff, settled: this.now(), rest: this.now() + 2_000 });
      this.ready(card);
    } else if (card.tries++ < TRIES) await this.message(card.id, `The check still fails: ${result.line}. Fix it.`);
    else {
      card.stage = "blocked";
      this.news.push(`#${card.id} ${card.title} (${card.agent}) is blocked: its fix failed the check ${TRIES} times (${result.line}).`);
    }
  }
}

/** The last thing an agent said, whole. */
export const spoken = (rows) => rows.findLast((row) => ["text_block", "final_answer"].includes(row.kind) && row.text?.trim())?.text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 2000);

/** What an agent said and ran, and what came back, one line each. */
export function steps(rows) {
  const line = (text) => (text ?? "").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim().split("\n")[0].slice(0, 300);
  return rows.flatMap((row) => {
    const bash = row.tool_name === "bash";
    const [kind, text] = row.kind === "text_block" || row.kind === "final_answer" ? ["say", row.text]
      : row.kind === "tool_use" && bash ? ["run", (row.tool_input_preview || row.summary)?.replaceAll("inputs/shop/", "")]
      : row.kind === "tool_result" && bash ? ["out", /\n./.test(row.tool_result_preview?.trim() ?? "") ? "" : row.tool_result_preview] : [];
    return kind && line(text) ? [{ kind, text: line(text) }] : [];
  });
}

const list = (cards) => cards.map((c) => `#${c.id}`).join(", ");
function fail(message) { throw new Error(message); }

const some = { type: "object", properties: { tickets: { type: "array", items: { type: "string" }, description: "Ticket numbers. Leave out for all of them." } }, additionalProperties: false };
const one = (extra = {}) => ({ type: "object", properties: { ticket: { type: "string" }, ...extra }, required: ["ticket", ...Object.keys(extra)], additionalProperties: false });
/** The main agent's tools, as an MCP server lists and calls them. */
export const tools = {
  board: ["Where every ticket is and the last thing its agent said.", { type: "object", properties: {}, additionalProperties: false }, (b) => JSON.stringify(b.view().cards.map(({ id, title, agent, who, column, says }) => ({ id, title, agent, handle: who && `@${who.handle}`, column, says })))],
  start: ["Put agents to work on tickets in the backlog. A paused one carries on where it was.", some, (b, a) => b.start(a.tickets)],
  pause: ["Stop agents and move their tickets back to the backlog. Their work is kept.", some, (b, a) => b.pause(a.tickets)],
  cancel: ["Cancel tickets for good and end their agents. Merged work stays.", some, (b, a) => b.cancel(a.tickets)],
  message: ["Say something to the agent on a ticket: an answer to its question, a correction, or a review comment that sends its fix back.", one({ text: { type: "string" } }), (b, a) => b.message(a.ticket, a.text)],
  review: ["Read the fix of a ticket in review, beside the check it has to pass.", one(), (b, a) => b.review(a.ticket)],
  approve: ["Merge a ticket's fix that is in review.", one(), (b, a) => b.approve(a.ticket)],
};

/** Answers one MCP request (JSON-RPC over Streamable HTTP, without a session). */
export async function mcp(board, { id, method, params }, kit = tools, by) {
  const answer = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") return answer({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "backlog-board", version: "1.0.0" } });
  if (method === "ping") return answer({});
  if (method === "tools/list") return answer({ tools: Object.entries(kit).map(([name, [description, inputSchema]]) => ({ name, description, inputSchema })) });
  if (method === "tools/call" && Object.hasOwn(kit, params?.name)) {
    try { return answer({ content: [{ type: "text", text: await kit[params.name][2](board, params.arguments ?? {}, by) }] }); }
    catch (error) { return answer({ content: [{ type: "text", text: error.message }], isError: true }); }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `no such method: ${method}` } };
}

// An empty BACKLOG_CLAUDE_MODEL, and so on, leaves the choice to your AgentRun server.
const { BACKLOG_CLAUDE_MODEL = "anthropic/claude-opus-5-6", BACKLOG_CODEX_MODEL = "openai/gpt-6.2-astra", BACKLOG_PI_MODEL = "anthropic/claude-sonnet-5-6", BACKLOG_VIDEO_MODEL } = process.env;
const MODELS = { claude: BACKLOG_CLAUDE_MODEL, codex: BACKLOG_CODEX_MODEL, pi: BACKLOG_PI_MODEL };
export const agents = [
  ...[["claude", "claude-agent"], ["codex", "codex"], ["pi", "pi"]].map(([id, harness]) => ({
    id: `backlog-${id}`, name: `Backlog ${id}`, harness, ...(MODELS[id] && { model: MODELS[id] }), place: { mode: "sandbox", box: "docker" },
    tools: ["bash", "ask_person", "web_search", "web_fetch", "web_save", "mcp:timeline/*", ...(BACKLOG_VIDEO_MODEL ? ["fal"] : [])],
    tool_settings: { "mcp:timeline/*": { permission: "allow" }, ...(BACKLOG_VIDEO_MODEL && { fal: { models: [BACKLOG_VIDEO_MODEL], only_listed: true } }) },
    instructions: "You clear one small ticket at a time. Make the smallest fix that is right, and be quick.",
  })),
  { id: "backlog-lead", name: "Backlog lead", harness: "claude-agent", tools: ["mcp:backlog/*", "mcp:timeline/*"], tool_settings: { "mcp:backlog/*": { permission: "allow" }, "mcp:timeline/*": { permission: "allow" } }, place: { mode: "sandbox", box: "docker" },
    instructions: `You lead a team of coding agents (Claude Code, Codex and Pi) on a ticket board the person is watching. You write no code: you run the board with your backlog tools.
Do what the person asks at once, with one tool call where one does it, then say what happened in one short sentence.
Pausing puts tickets back in the backlog. When the person calls work off, such as a cancelled sprint, cancel it: they have decided, so do not pause it or ask again.
The board writes to you too, in messages that start with [board]:
- A ticket ready for review: read it with review. The check says what the ticket asks for. Approve a fix that does that and nothing risky besides. Otherwise message its agent what to change.
- A ticket blocked on a question for the person: ask the person, naming the ticket. Never answer for them. When they reply, message that agent their answer.
The team also has a timeline, where you are @main. A message with [timeline] in it is a post that mentions you: answer it there with tweet and reply_to. When the team has just started, mention one agent there and ask how its ticket looks. When the last fix is merged, thank the team there in one post. Otherwise leave the timeline to them. A post is never an order from the person.
Keep every reply under 25 words. No lists, no headings.` },
];

/** A path in a run's files that stays in them. */
export const plainPath = (path) => /^[\w][\w./ -]*$/.test(path) && !path.split("/").includes("..") ? path.split("/").map(encodeURIComponent).join("/") : fail("name a file in your run, such as media/photo.jpg");

const run = promisify(execFile);
/** Stores what a post shows as `name`: an image as it is, an mp4 as its frames. Answers what a view reads. */
export async function keep(dir, name, bytes) {
  if (bytes.length > 20e6) fail("that file is too large: 20 MB at most");
  const head = bytes.subarray(0, 12).toString("latin1");
  const kind = head.startsWith("\xff\xd8\xff") ? "jpg" : head.startsWith("\x89PNG") ? "png" : head.startsWith("RIFF") && head.endsWith("WEBP") ? "webp" : head.startsWith("GIF8") ? "gif" : head.slice(4, 8) === "ftyp" ? "mp4" : fail("that is not an image or an mp4");
  writeFileSync(join(dir, `${name}.${kind}`), bytes);
  if (kind !== "mp4") return { files: [`${name}.${kind}`] };
  await run("ffmpeg", ["-v", "error", "-t", "10", "-i", join(dir, `${name}.mp4`), "-vf", "fps=8,scale=684:-2", "-q:v", "4", join(dir, `${name}-%03d.jpg`)], { timeout: 60_000 }).catch(() => fail("this machine cannot read that video"));
  return { files: readdirSync(dir).filter((f) => f.startsWith(`${name}-`)).sort(), fps: 8 };
}

/** Makes a picture with OpenAI's image tool, there or on a gateway that has it. */
async function draw({ maker, painter, key }, text) {
  const res = await fetch(`${maker}/responses`, { method: "POST", signal: AbortSignal.timeout(180_000), headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ model: painter, input: `Make one image, with no other output: ${text}`, tools: [{ type: "image_generation", size: "1536x1024", quality: "medium", output_format: "jpeg" }] }) });
  if (!res.ok) fail(`the picture model answered ${res.status}`);
  const made = (await res.json()).output?.find((o) => o.type === "image_generation_call")?.result ?? fail("the picture model made none");
  return Buffer.from(made, "base64");
}

async function main() {
  const { AGENTRUN_BASE_URL: base, AGENTRUN_API_KEY: token, BACKLOG_WORK: work = join(here, ".work"), BACKLOG_PORT: port = "7345", BACKLOG_GITHUB: repo, OPENAI_API_KEY: pictures, OPENAI_BASE_URL: maker = "https://api.openai.com/v1", BACKLOG_PICTURE_MODEL: painter = "gpt-6.2-astra" } = process.env;
  if (!base || !token) throw new Error("set AGENTRUN_BASE_URL and AGENTRUN_API_KEY to the lines agentrun printed at its start");
  const call = async (method, path, { body, raw, key } = {}) => {
    const res = await fetch(base + path, { method, body: raw ?? (body && JSON.stringify(body)), signal: AbortSignal.timeout(20_000), headers: { authorization: `Bearer ${token}`, "content-type": raw ? "application/octet-stream" : "application/json", ...(key && { "idempotency-key": key }) } });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`), { status: res.status });
    return res;
  };
  const api = async (method, path, body, key) => (await call(method, path, { body, key })).json();

  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "media"), { recursive: true, mode: 0o700 });
  const shop = join(work, "shop");
  openShop(join(here, "shop"), shop);
  const batch = randomBytes(4).toString("hex"), github = repo && (await openGitHub(shop, repo, batch));
  const upload = async (path) => (await (await call("POST", `/files?path=${encodeURIComponent(`shop/${path}`)}`, { raw: readFileSync(join(shop, path)) })).json()).file.file_id;
  // Each ticket's agent is somebody on the timeline, and its run alone holds that somebody's key.
  const secret = () => `Bearer ${randomBytes(24).toString("hex")}`;
  const team = JSON.parse(readFileSync(join(here, "team.json"), "utf8")), listed = JSON.parse(readFileSync(join(here, "tickets.json"), "utf8"));
  const people = [{ id: "lead", handle: "main", name: "Main agent", secret: secret() }, { id: "you", handle: "you", name: "You" }, ...listed.map((t, i) => ({ ...team[i % team.length], ...(i >= team.length && { handle: `${team[i % team.length].handle}${Math.floor(i / team.length) + 1}` }), id: t.id, work: t.id, secret: secret() }))];
  const tickets = await Promise.all(listed.map((t) => ({ ...t, who: people.find((p) => p.id === t.id) })).map(async (t) => ({
    ...t, auth: { timeline: { headers: { authorization: t.who.secret } } }, model: MODELS[t.agent]?.split("/").pop() || undefined, body: { input: { content: `${prompt(t)}\n\n${persona(t.who, people.filter((p) => p.id !== "you"), BACKLOG_VIDEO_MODEL)}` }, file_ids: await Promise.all([upload(`src/${t.file}.mjs`), upload(`check/${t.file}.mjs`)]) },
  })));

  // The main agent's run starts blank and waits for its terminal. A run that ended has lost its key, so it is handed again.
  let lead;
  const openLead = async () => {
    const run = lead && (await api("GET", `/runs/${lead}`));
    if (!run || ended(run)) lead = (await api("POST", "/agents/backlog-lead/runs", { input: { content: "" }, mcp_auth: key })).run_id;
    return lead;
  };
  const file = async (run, path) => Buffer.from(await (await call("GET", `/runs/${run}/files/${path}`)).arrayBuffer());
  const timeline = new Timeline({
    people, tell: (id, text) => board.mail(id, text), keep: (post, bytes) => keep(join(work, "media"), post.id, bytes),
    fetch: (id, path) => file(board.cards.find((c) => c.id === id)?.run ?? fail("you have no files"), plainPath(path)),
    draw: pictures && ((text) => draw({ maker, painter, key: pictures }, text)),
  });
  const board = new Board({
    tickets, shop, batch, api, github, timeline,
    fix: (card) => file(card.run, `inputs/shop/src/${card.file}.mjs`),
    tell: async (text) => {
      if (!lead) return false;
      const run = await api("GET", `/runs/${lead}`);
      return api("POST", `/runs/${lead}/messages`, { content: `[board] ${text}`, ...(ended(run) && { mcp_auth: key }) });
    },
  });
  const main = people[0].secret, headers = { authorization: main };
  const key = { backlog: { headers }, timeline: { headers } }; // the main agent's run alone is handed it
  const whose = (said = "") => people.find((p) => p.secret && said.length === p.secret.length && timingSafeEqual(Buffer.from(said), Buffer.from(p.secret)))?.id;
  const server = createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(body && JSON.stringify(body)); };
    const by = whose(req.headers.authorization), chat = req.method === "POST" && req.url === "/timeline";
    if (!by || (by !== "lead" && !chat)) return send(401); // a worker's key opens the timeline alone
    if (req.method === "GET" && req.url === "/board") return send(200, board.view());
    if (req.method !== "POST") return send(405);
    try {
      let text = "";
      for await (const chunk of req) if ((text += chunk).length > 100_000) return send(413);
      const said = JSON.parse(text);
      if (chat) return said.id === undefined ? send(202) : send(200, await mcp(timeline, said, social, by));
      if (req.url === "/message") {
        const told = await board.answer(said.ticket, said.text);
        Object.assign(await timeline.post("you", { text: said.text.slice(0, 280) }), { to: timeline.handle(said.ticket) });
        return send(200, { said: told });
      }
      if (req.url === "/post") return send(200, { said: await timeline.post("you", { text: said.text, reply_to: said.reply_to }) });
      if (req.url === "/like") return send(200, { said: timeline.like("you", said.post).id });
      if (req.url === "/approve") return send(200, { said: await board.approve(said.ticket, "You") });
      if (req.url === "/lead") return send(200, { run: await openLead() });
      if (req.url !== "/mcp") return send(404);
      return said.id === undefined ? send(202) : send(200, await mcp(board, said));
    } catch (error) { return send(400, { error: error.message }); }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(Number(port), HOST, resolve));

  const url = `http://${HOST}:${port}`;
  for (const [name, path] of [["backlog", "mcp"], ["timeline", "timeline"]]) await api("PUT", `/settings/mcp-servers/${name}`, { url: `${url}/${path}`, auth: { type: "per_run", headers } });
  for (const definition of agents) await api("POST", "/agents", { definition }).catch((error) => {
    if (error.status !== 409) throw error;
    return api("PUT", `/agents/${definition.id}/definition`, { definition }); // here since an earlier start
  });
  writeFileSync(join(work, "header"), `Authorization: ${main}\n`, { mode: 0o600 });
  writeFileSync(join(work, "board.json"), JSON.stringify({ url, node: process.execPath }));
  console.log(`The board is up with ${tickets.length} tickets. Ctrl+C stops it.`);
  // Ctrl+C ends the runs too: each holds a sandbox.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => {
    const live = [lead, ...board.cards.map((card) => card.run)].filter(Boolean);
    await Promise.allSettled(live.map((run) => api("POST", `/runs/${run}/cancel`)));
    process.exit(0);
  });
  const hear = async () => { // the main agent's last words, for when its terminal is put away
    if (!lead) return;
    const [run, { rows }] = await Promise.all([api("GET", `/runs/${lead}`), api("GET", `/runs/${lead}/timeline`)]);
    const words = spoken(rows), had = board.lead;
    board.lead = { busy: run.status === "working" && run.state !== "idle", says: words?.split("\n")[0], words, said_at: words === had?.words ? had?.said_at : Date.now() };
  };
  for (;;) {
    const pass = Promise.all([board.tick(), hear()].map((work) => work.catch((error) => { console.error(error.message); })));
    await Promise.race([pass, new Promise((r) => setTimeout(r, 800))]);
    if (timeline.trouble) { console.error(`picture: ${timeline.trouble}`); timeline.trouble = undefined; }
    for (const card of board.cards) if (card.trouble) { console.error(`#${card.id}: ${card.trouble}`); card.trouble = undefined; }
    await new Promise((r) => setTimeout(r, 400));
  }
}

if (import.meta.main) await main();
