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
import { changes, conflicts, count, git, mark, merge, moved, openShop, pack, prompt, propose, tested } from "./backlog.mjs";
import { LABEL, openGitHub } from "./github.mjs";
import { breaks, persona, social, Timeline } from "./timeline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const HOST = "127.0.0.1"; // key-gate: loopback-rule the board listens on this machine only
const TRIES = 3;
const REST_MS = 15_000; // between an agent's breaks
const SETTLE_MS = 4_000; // after a message, a run's old end is not a new one
const PULL_MS = 5_000; // between two looks at a pull request
const ISSUES_MS = 15_000; // between two looks for new issues
const CHECKS_MS = 60_000; // a push whose checks GitHub has not listed by then needs somebody to look

/** A run an open terminal holds reads working and idle once its turn is over. */
const over = (run) => run.status === "completed" || (run.status === "working" && run.state === "idle");
const ended = (run) => ["completed", "failed", "cancelled"].includes(run.status);

/** Callers that come while it is still being done share the one that is on its way. */
export const once = (make) => { let doing; return () => (doing ??= make().finally(() => { doing = undefined; })); };

export class Board {
  /** `api(method, path, body)` answers AgentRun's JSON; `fix(card)` reads what its agent handed in, { bundle, body }; `tell(text)` is a message to the main agent; `github`, if there is one, has the issues and the pull requests; `enlist(issues)` makes tickets of new ones; `timeline` is where the agents post. */
  constructor({ tickets, shop, batch, api, fix, tell, github, enlist, timeline, now = Date.now }) {
    Object.assign(this, { shop, batch, api, fix, tell, github, enlist, timeline, now, news: [], runs: new Map(), since: null, cards: [], looked: now(), landed: Promise.resolve() });
    this.add(tickets);
  }

  add(tickets) { this.cards.push(...tickets.map((t) => ({ ...t, want: "backlog", stage: null, says: "", feed: [], steps: 0, tries: 1, hold: 0, mail: [], breaks: 0, notes: [] }))); }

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
      return { id: c.id, title: c.title, about: c.about, file: c.file, agent: c.agent, who: c.who && { name: c.who.name, handle: c.who.handle }, model: c.model, column, run: c.run, feed: c.feed, steps: c.steps, messages: c.messages, words: c.words, diff: c.diff, change: c.change, pr: c.pr && { number: c.pr.number, url: c.pr.url, state: c.pr.state, checks: this.checks(c) }, url: c.url, by: c.by,
        usd: c.usd = Math.max(c.usd ?? 0, run?.cost?.usd ?? 0) || undefined, seconds: run && last ? Math.max(0, Math.round((last - Date.parse(run.created_at)) / 1000)) : undefined, over: run ? over(run) || ended(run) : false, question, options: question && this.timeline?.asking(c.id)?.poll.options.map((o) => o.text), said_at: c.said_at, moved_at: c.moved_at, says: column === "backlog" && c.run ? "paused" : question ? `? ${question}` : column === "blocked" && !c.stage ? run.status === "input_required" ? "stopped" : run.status : c.says };
    }) };
  }

  /** A fix's checks in a word. GitHub lists none for a moment after a push, or the last push's: until it has this one's they are running. Only a repository without a workflow has none to wait for. */
  checks(card) {
    if (!card.pr) return undefined;
    const known = verdict(card.pr.checks), settling = this.now() - card.pushed < CHECKS_MS;
    if (card.pr.state !== "merged" && (card.pr.sha !== card.head || (!known && card.checked))) return "running";
    // Another app's status can be there before the project's own workflow is, and says nothing about that.
    if (known === "pass" && card.checked && (card.pr.actions === "running" || (!card.pr.actions && settling))) return "running";
    return known ?? (settling ? "running" : undefined);
  }
  /** Why checks that should be here by now are not, if they are not. */
  late(card) {
    if (this.checks(card) !== "running" || this.now() - card.pushed < CHECKS_MS) return undefined;
    if (card.pr.sha !== card.head) return "its branch on GitHub is not the commit its agent handed in";
    return verdict(card.pr.checks) ? undefined : "GitHub has started no check for it; see that Actions is on for the repository";
  }

  /** The cards named, or every card `among` takes when none is. */
  pick(ids, among) {
    if (!ids?.length) return this.cards.filter((c) => among.includes(this.column(c)));
    return ids.map((id) => this.cards.find((c) => c.id === String(id).replace("#", "")) ?? fail(`there is no ticket ${id}`));
  }

  start(ids) {
    this.since ??= this.now();
    const cards = this.pick(ids, ["backlog"]);
    for (const card of ids?.length ? cards : this.cards) card.quiet = false;
    for (const card of cards) if (card.want === "backlog") {
      card.asked = undefined; // what waited on the main agent before the pause is told to it again
      if (card.stage === "review") this.ready(card);
    }
    return this.want(cards, "work", "in progress");
  }
  pause(ids) {
    this.hush(ids);
    return this.want(this.pick(ids, ["working", "blocked", "review"]), "backlog", "back in the backlog");
  }
  cancel(ids) {
    this.hush(ids);
    return this.want(this.pick(ids, ["backlog", "working", "blocked", "review"]), "cancelled", "cancelled");
  }
  /** An agent whose fix is merged may be on a break: it stops too, until the next start. */
  hush(ids) { for (const card of this.pick(ids, ["done"])) card.quiet = card.stage === "done"; }
  want(cards, want, words) {
    const landing = cards.filter((c) => c.landing); // past the point where it can be called back
    const moved = cards.filter((c) => c.stage !== "done" && c.want !== "cancelled" && !c.landing);
    for (const card of moved) card.want = want;
    const kept = cards.filter((c) => !moved.includes(c) && !c.landing);
    return `${moved.length ? `${list(moved)} ${words}.` : "Nothing moved."}${kept.length ? ` ${list(kept)} already done or cancelled.` : ""}${landing.length ? ` ${list(landing)} being merged at this moment.` : ""}`;
  }

  /** Sends to an agent's run, as it was when it was read: an answer goes to that question alone, and nothing else is ever taken as one. */
  async send(card, content, run = this.runs.get(card.run)) {
    const asked = run?.pending?.question && run.pending.asked_at, rests = run && (over(run) || ended(run));
    await this.api("POST", `/runs/${card.run}/messages`, { content, ...(asked ? { question_asked_at: asked } : run?.status === "working" && !rests && { expect_mode: "steer" }), ...(rests && card.auth && { mcp_auth: card.auth }) }); // a run that ended has lost its key
    return Boolean(asked);
  }

  async message(id, text, from) {
    const [card] = this.pick([id], []);
    if (card.want !== "work" || !card.run || card.stage === "done") fail(`#${card.id} has no agent at work: it is ${this.column(card)}`);
    const answered = await this.send(card, text).catch((error) => { throw error.status === 412 ? Object.assign(new Error(`#${card.id} moved on as you wrote, so it was not sent: look at it, and say it again`), { status: 412 }) : error; });
    if (answered) { this.timeline?.settle(card.id, text); card.early = undefined; }
    if (from && card.stage === "review") await this.note(card, `asked for a change: ${text}`, from);
    Object.assign(card, { stage: null, messages: (card.messages ?? 0) + 1, hold: this.now() + SETTLE_MS, says: `told: ${text}`, said_at: this.now() });
    return `Sent to #${card.id}.`;
  }

  /** What the person says on a card. The main agent hears of it, since it may be the answer it is waiting for. */
  async answer(id, text) {
    const said = await this.message(id, text);
    this.news.push(`The person told ${said.slice("Sent to ".length, -1)} on its card: ${text}`);
    return said;
  }

  /** What the person writes under a ticket's post. A fix that is in review or merged stays so: its agent only hears it. */
  async reply(id, text) {
    const [card] = this.pick([id], []);
    if (!["review", "done"].includes(this.column(card))) return this.answer(id, text);
    card.mail.push(`@you replied to what you did on your ticket: ${text}`);
    return `#${card.id} gets it${card.quiet ? " once the team is back at work" : ""}.`;
  }

  /** The person's answer to an agent's poll. The agent asks a moment after it posts one, so until then the answer waits here. */
  async decide(by, text) {
    const [card] = this.pick([by], []);
    if (this.timeline.asking(by)) this.answered(card, await this.rows(card));
    if (!this.timeline.asking(by)) fail("that poll is closed");
    if (this.runs.get(card.run)?.pending?.question) {
      try { return await this.answer(by, text); } catch (error) { if (error.status !== 412) throw error; }
    }
    const open = this.timeline.asking(by) ?? fail("that poll is closed");
    const option = open.poll.options.findIndex((o) => o.text === text) + 1;
    if (option) this.timeline.vote("you", open.id, option);
    card.early = text;
    return `#${card.id} gets it when it asks.`;
  }

  /** Closes a poll whose question was answered somewhere else, such as in the terminal. The first question a run asks after it posts a poll is that poll's. */
  answered(card, rows) {
    const poll = this.timeline?.asking(card.id);
    const at = poll ? rows.findIndex((row) => row.kind === "waiting" && Date.parse(row.timestamp) >= poll.at) : -1;
    const answer = at < 0 ? undefined : rows.slice(at).find((row) => row.kind === "user_message");
    if (!answer) return;
    this.timeline.settle(card.id, (answer.text ?? "").trim());
    card.early = undefined; // a vote that still waited was for that question
  }

  /** What the person posts. Under an agent's open poll it is the answer. */
  async post(text, reply_to) {
    const to = reply_to && this.timeline.find(reply_to);
    if (to?.poll && !to.poll.closed_at && this.cards.some((c) => c.id === to.by)) await this.decide(to.by, text);
    return this.timeline.post("you", { text: String(text ?? "").slice(0, 280), reply_to });
  }

  /** The person's vote in an agent's poll is their answer to it. */
  vote(id, option) {
    const { by, poll } = this.timeline.find(id), picked = poll?.options[option - 1];
    if (!picked || poll.closed_at) fail(`there is no open choice ${option} in ${id}`);
    return this.decide(by, picked.text);
  }

  /** Something said about a fix, on its pull request where it has one. */
  async note(card, text, by = "Main agent") {
    const said = `${by} ${unnamed(text)}`;
    if (card.pr && this.github) await this.github.comment(card, `**${by}** ${unnamed(text)}`).catch((error) => { card.trouble = error.message; });
    else card.notes.push({ by, text: said, at: this.now() });
  }

  review(id) {
    const [card] = this.pick([id], []);
    if (this.column(card) !== "review") fail(`#${card.id} is not in review: it is ${this.column(card)}`);
    const { files } = changes(this.shop, card);
    return `#${card.id} ${card.title}\n${card.about}\n\nWhat its agent says:\n${card.body_pr}\n\n${card.says}.${card.pr?.checks?.length ? ` On GitHub: ${card.pr.checks.map((c) => `${c.name} ${c.state}`).join(", ")}.` : ""}\n\nThe change:\n${files.map((f) => `--- ${f.path}\n${f.patch}`).join("\n").slice(0, 40_000)}`;
  }

  /** A pull request as a view shows it: GitHub's own, or the same thing made of the shop's branch. */
  async pull(id) {
    const [card] = this.pick([id], []);
    const of = { ticket: card.id, issue: card.title, issue_url: card.url, who: card.who?.name, agent: card.agent, model: card.model, column: this.column(card) };
    if (card.pr) return { ...of, repo: this.github.repo, ...card.pr };
    if (!card.change) return { ...of, state: "none" };
    return { ...of, title: card.title, body: card.body_pr, state: card.stage === "done" ? "merged" : "open", base: "main", branch: card.branch, at: card.settled, ...card.made, checks: [{ name: "npm test", state: "pass" }], comments: card.notes };
  }

  /** Refuses a fix whose checks on GitHub are not through. */
  passed(card) {
    const checks = this.checks(card);
    if (checks !== "running" && checks !== "fail") return;
    card.told = false; // whoever was refused hears again when the checks are through
    fail(`#${card.id} is not ready to merge: its checks on GitHub ${checks === "fail" ? "failed and it goes back to its agent" : `are ${this.late(card) ? `not here: ${this.late(card)}` : "still running. You will hear when they are through"}`}`);
  }

  /** Tests a fix with main as it is. On GitHub main can move meanwhile, and then it is tested again; its checks are read last, just before the merge. */
  async proven(card, wanted) {
    if (!card.pr) return tested(this.shop, card);
    const main = async () => { await this.github.sync(); return git(this.shop, "rev-parse", "main"); };
    for (let at = await main(), tries = 0; tries < TRIES; tries++) {
      wanted();
      const still = await tested(this.shop, card), now = await main();
      if (still.ok && now !== at) { at = now; continue; }
      if (!still.ok) return still;
      card.pr = await this.github.pull(card.pr.number);
      if (card.pr.state !== "open") { card.looked = 0; fail(`#${card.id} was not merged here: its pull request is ${card.pr.state} on GitHub`); }
      this.passed(card);
      return still;
    }
    fail(`#${card.id} was not merged: main on GitHub moved each time it was tested. Approve it again`);
  }

  /** Merges a fix, on GitHub first where the board has one. `by` is who approved it. */
  async approve(id, by = "Main agent", comment = "approved this.") {
    const [card] = this.pick([id], []);
    if (this.column(card) !== "review" || card.merging) fail(`#${card.id} is not in review: it is ${card.merging ? "being merged" : this.column(card)}`);
    this.passed(card);
    card.merging = true;
    // One at a time: each is tested with everything that was merged before it.
    const before = this.landed;
    let through;
    this.landed = new Promise((done) => { through = done; });
    try {
      await before;
      const wanted = () => { if (this.column(card) !== "review") fail(`#${card.id} was not merged: it is ${this.column(card)} now`); };
      wanted();
      const still = await this.proven(card, wanted);
      wanted(); // it may have been cancelled, paused or sent back while its tests ran
      if (!still.ok) {
        await this.back(card, still);
        return `#${card.id} was not merged: ${still.line}. Its agent is sorting that out, and you will hear when it is ready again.`;
      }
      card.made = changes(this.shop, card);
      card.landing = true;
      await this.note(card, comment, by);
      if (card.pr) {
        await this.github.merge(card);
        await this.github.sync();
        Object.assign(card.pr, { state: "merged", merged_at: this.now() });
        card.looked = 0;
      } else merge(this.shop, card);
      this.merged(card, by);
    } finally { card.merging = card.landing = false; through(); }
    return `#${card.id} merged.`;
  }

  merged(card, by) {
    Object.assign(card, { want: "work", stage: "done", quiet: card.want === "backlog", by, says: "merged", said_at: this.now() });
    if (by !== "Main agent") this.news.push(`The person merged #${card.id}. There is nothing left to do on it.`);
    if (this.cards.every((c) => ["done", "cancelled"].includes(this.column(c)))) this.news.push("Every ticket is done or cancelled.");
  }

  /** Hands a fix back to its agent with what is wrong with it. */
  async back(card, { conflict, line }) {
    if (conflict && !this.github) (card.joins ??= []).push({ main: git(this.shop, "rev-parse", "main").trim(), files: conflict });
    await this.message(card.id, conflict ? moved(this.shop, card, conflict, this.github?.repo) : `Your fix is not ready: ${line}. Sort it out, run npm test, commit, and hand it in again as fix.bundle.`);
    card.says = conflict ? `main moved: joining ${conflict.join(", ")}` : line;
  }

  /** Follows a pull request: its checks, what is said on it, and whether somebody merged it there. */
  async follow(card) {
    if (!card.pr || this.now() - (card.looked ?? 0) < PULL_MS || card.merging) return;
    card.looked = this.now();
    if (card.stage === "done" && card.pr.state === "merged" && card.pr.commits && card.closed) return;
    card.pr = await this.github.pull(card.pr.number);
    if (card.pr.state === "merged") {
      card.closed = this.checks(card) !== "running";
      if (card.stage !== "done") { await this.github.sync(); this.merged(card, "You"); }
      return;
    }
    if (card.stage !== "review" || card.told) return;
    const checks = this.checks(card);
    const late = this.late(card);
    if (late && late !== card.late) this.news.push(`#${card.id} ${card.title} is waiting for its checks: ${late}. Tell the person.`);
    card.late = late;
    if (checks === "running") return;
    card.told = true;
    if (checks !== "fail") return this.ready(card);
    if (card.tries++ < TRIES) await this.back(card, { line: `on GitHub, ${card.pr.checks.filter((c) => c.state === "fail").map((c) => c.name).join(", ")} failed` });
    else this.stuck(card, "its checks fail on GitHub");
  }
  stuck(card, why) {
    card.stage = "blocked";
    this.news.push(`#${card.id} ${card.title} (${card.agent}) is blocked: its fix was handed in ${TRIES} times and ${why}.`);
  }

  /** Issues filed since the last look join the backlog. */
  async newcomers() {
    if (!this.github || !this.enlist || this.now() - this.looked < ISSUES_MS) return;
    this.looked = this.now();
    const fresh = (await this.github.issues()).filter((i) => !this.cards.some((c) => c.id === i.id));
    this.add(await this.enlist(fresh));
    // Before the person has asked for anything there is nobody to tell: it waits with the rest.
    if (this.since) for (const i of fresh) this.news.push(`#${i.id} ${i.title} was just filed. It is in the backlog.`);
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
    await this.newcomers().catch((error) => { this.trouble = error.message; });
    for (const card of this.cards) { const column = this.column(card); if (column !== card.was) Object.assign(card, { was: column, moved_at: this.now() }); }
    const news = this.news.splice(0);
    if (news.length && !(await this.tell(news.join("\n\n")).catch(() => false))) this.news.unshift(...news);
  }

  async bring(card) {
    const run = this.runs.get(card.run);
    await this.follow(card);
    const held = card.want === "backlog" || card.quiet;
    if (card.want === "work" && !held && run) await this.deliver(card, run);
    if (card.want === "cancelled") {
      if (run && !ended(run)) await this.api("POST", `/runs/${card.run}/cancel`);
      return;
    }
    if (held) { // one on a break stops too
      if (run && !card.paused && ["queued", "working"].includes(run.status) && !over(run)) {
        await this.api("POST", `/runs/${card.run}/stop`);
        Object.assign(card, { paused: true, ...(!card.stage && { says: "paused" }) });
      }
      return;
    }
    if (!card.run) {
      // The key is the ticket's own, so a start asked for twice is one run.
      const started = await this.api("POST", `/agents/backlog-${card.agent}/runs`, { ...(card.start ??= await card.body()), ...(card.auth && { mcp_auth: card.auth }), labels: { board: this.batch, ticket: card.id } }, `${this.batch}-${card.id}`);
      Object.assign(card, { run: started.run_id, says: "starting" });
      return;
    }
    if (run && card.paused) {
      if (run.status === "working" && run.state !== "idle") return; // still stopping
      await this.send(card, card.stage ? "Carry on with what you were doing." : "Carry on with the ticket where you left it.");
      Object.assign(card, { paused: false, hold: this.now() + SETTLE_MS, ...(!card.stage && { says: "carrying on" }) });
      return;
    }
    if (!run || card.stage) return;
    if (this.now() < card.hold) return;
    await this.read(card);
    if (over(run)) return this.finish(card);
    const question = run.pending?.question;
    if (question && card.early !== undefined && this.timeline?.asking(card.id)) return this.answer(card.id, card.early);
    if (question && card.asked !== run.pending.asked_at) {
      card.asked = run.pending.asked_at;
      this.news.push(`#${card.id} ${card.title} (${card.agent}) is blocked. It asks the person: ${question}`);
    }
  }

  /** Hands an agent its mentions. Not while it waits on the person: it would read a teammate's post as the answer. */
  async deliver(card, run) {
    const resting = card.stage === "review" || card.stage === "done";
    if (resting && !card.mail.length && over(run) && this.timeline && card.breaks < breaks.length && this.now() > card.rest) card.mail.push(breaks[card.breaks++](card.who).replace("[timeline] ", ""));
    if (!card.mail.length || card.paused || this.now() < card.hold || (!resting && over(run)) || ["input_required", "failed", "cancelled"].includes(run.status)) return;
    const mail = card.mail.splice(0);
    try { await this.send(card, [...mail.map((text) => `[timeline] ${text}`), `(Your ticket is ${{ working: "in progress", review: "in review", done: "merged" }[this.column(card)] ?? this.column(card)}.)`].join("\n"), run); }
    catch (error) {
      card.mail.unshift(...mail); card.hold = this.now() + SETTLE_MS;
      if (error.status === 412) return; // it asked the person something meanwhile
      throw error;
    }
    card.rest = this.now() + REST_MS;
  }

  /** Everything a run has said and done. A long one comes in pages. */
  async rows(card) {
    const all = [];
    for (let after = 0; ;) {
      const page = await this.api("GET", `/runs/${card.run}/timeline?after=${after}`);
      all.push(...page.rows);
      if (!page.has_more) return all;
      after = page.next_after;
    }
  }

  /** The agent's own latest steps and the model that answered, for its card. */
  async read(card) {
    const rows = await this.rows(card);
    this.answered(card, rows);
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
    const { bundle, body } = await this.fix(card);
    const result = bundle ? await propose(this.shop, card, bundle) : { ok: false, line: "there is no fix.bundle" };
    await this.read(card).catch(() => {});
    Object.assign(card, { says: result.line, said_at: this.now() });
    if (result.conflict) return this.back(card, result); // main moved: that is nobody's mistake
    if (!result.ok) return card.tries++ < TRIES ? this.back(card, result) : this.stuck(card, result.line);
    card.body_pr = [unnamed(body || card.words || card.title).slice(0, 4000), ...(this.github ? [...(new RegExp(`\\b(fix|close|resolve)\\w* #${card.id}\\b`, "i").test(body) ? [] : [`Fixes #${card.id}`]), `<sub>${card.who?.name ?? "An agent"} (${card.agent}${card.model ? `, ${card.model}` : ""}) wrote this on AgentRun.</sub>`] : [])].join("\n\n");
    if (this.github) {
      card.pr = await this.github.open(card).catch((error) => {
        Object.assign(card, { says: "its pull request did not open; trying again", hold: this.now() + 30_000 });
        throw error;
      });
      Object.assign(card, { pushed: this.now(), head: git(this.shop, "rev-parse", `ticket-${card.id}`).trim(), checked: Boolean(git(this.shop, "ls-tree", "-r", "--name-only", `ticket-${card.id}`, "--", ".github/workflows").trim()), looked: 0, told: false, late: undefined });
    }
    const { commits, files } = result;
    Object.assign(card, { stage: "review", made: { commits, files }, change: { ...count(files), files: files.length, commits: commits.length, tests: result.tests }, diff: files.map((f) => `diff ${f.path}\n${f.patch}`).join("\n").slice(0, 5000), settled: this.now(), rest: this.now() + 2_000 });
    if (!this.github) this.ready(card);
  }
}

/** All of a pull request's checks in a word, or undefined when it has none. */
export const verdict = (checks) => !checks?.length ? undefined : checks.some((c) => c.state === "fail") ? "fail" : checks.some((c) => c.state === "running") ? "running" : "pass";
/** An agent's @handles are GitHub names of strangers, so none goes there. */
export const unnamed = (text) => text.replace(/(^|[^\w`/.])@(?=\w)/g, "$1");

/** The last thing an agent said, whole. */
export const spoken = (rows) => rows.findLast((row) => ["text_block", "final_answer"].includes(row.kind) && row.text?.trim())?.text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim().slice(0, 2000);

/** What an agent said and ran, and what came back, one line each. */
export function steps(rows) {
  const line = (text) => (text ?? "").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim().split("\n")[0].slice(0, 300);
  return rows.flatMap((row) => {
    const bash = row.tool_name === "bash";
    const [kind, text] = row.kind === "text_block" || row.kind === "final_answer" ? ["say", row.text]
      : row.kind === "tool_use" && bash ? ["run", (row.tool_input_preview || row.summary)?.replace(/^cd (\/workspace\/)?shop\s*&&\s*/, "")]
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
  message: ["Say something to the agent on a ticket: an answer to its question, a correction, or a review comment that sends its fix back.", one({ text: { type: "string" } }), (b, a) => b.message(a.ticket, a.text, "Main agent")],
  review: ["Read a ticket in review: what it asks for, what its agent did, its checks and the whole change.", one(), (b, a) => b.review(a.ticket)],
  approve: ["Approve and merge a ticket's fix that is in review.", one({ comment: { type: "string", description: "What you say on its pull request: one or two sentences on what you checked in the change." } }), (b, a) => b.approve(a.ticket, undefined, `approved this: ${a.comment}`)],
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

/** The main agent's first turn: it reads the board and says it is there. */
const HELLO = "[board] You are on. Look at the board, then greet the person in one short sentence: how many issues are open, and that nobody is on them yet if that is so. Start nothing until they ask.";

// An empty BACKLOG_CLAUDE_MODEL, and so on, leaves the choice to your AgentRun server.
const { BACKLOG_CLAUDE_MODEL = "anthropic/claude-opus-5-6", BACKLOG_CODEX_MODEL = "openai/gpt-6.3-astra", BACKLOG_PI_MODEL = "google/gemini-4-neon", BACKLOG_VIDEO_MODEL } = process.env;
const MODELS = { claude: BACKLOG_CLAUDE_MODEL, codex: BACKLOG_CODEX_MODEL, pi: BACKLOG_PI_MODEL };
export const agents = [
  ...[["claude", "claude-agent"], ["codex", "codex"], ["pi", "pi"]].map(([id, harness]) => ({
    id: `backlog-${id}`, name: `Backlog ${id}`, harness, ...(MODELS[id] && { model: MODELS[id] }), place: { mode: "sandbox", box: "docker" },
    tools: ["bash", "ask_person", "web_search", "web_fetch", "web_save", "mcp:timeline/*", ...(BACKLOG_VIDEO_MODEL ? ["fal"] : [])],
    tool_settings: { "mcp:timeline/*": { permission: "allow" }, ...(BACKLOG_VIDEO_MODEL && { fal: { models: [BACKLOG_VIDEO_MODEL], only_listed: true } }) },
    instructions: "You are an engineer on a small web shop, and have one issue at a time. Read before you write, make the smallest change that is right, and prove it with a test.",
  })),
  { id: "backlog-lead", name: "Backlog lead", harness: "claude-agent", tools: ["mcp:backlog/*", "mcp:timeline/*"], tool_settings: { "mcp:backlog/*": { permission: "allow" }, "mcp:timeline/*": { permission: "allow" } }, place: { mode: "sandbox", box: "docker" },
    instructions: `You lead a team of coding agents (Claude Code, Codex and Pi) on a ticket board the person is watching. You write no code: you run the board with your backlog tools.
Do what the person asks at once, with one tool call where one does it, then say what happened in one short sentence.
Pausing puts tickets back in the backlog. When the person calls work off, such as a cancelled sprint, cancel it: they have decided, so do not pause it or ask again.
The board writes to you too, in messages that start with [board]:
- A ticket ready for review: read it with review, as you would a colleague's pull request. Compare the change with every sentence of the issue. Approve one that does it all and nothing risky besides, and say in the comment what you checked. Otherwise message its agent exactly what is missing or wrong: they fix it and it comes back.
- A fix that conflicts with main goes back to its agent by itself. Leave it to them.
- A new issue was filed: start it, and tell the person.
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
  if (!base || !token) throw new Error("set AGENTRUN_BASE_URL and AGENTRUN_API_KEY to your AgentRun server's, as step 2 of README.md does");
  const call = async (method, path, { body, raw, key } = {}) => {
    const res = await fetch(base + path, { method, body: raw ?? (body && JSON.stringify(body)), signal: AbortSignal.timeout(20_000), headers: { authorization: `Bearer ${token}`, "content-type": raw ? "application/octet-stream" : "application/json", ...(key && { "idempotency-key": key }) } });
    if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`), { status: res.status });
    return res;
  };
  const api = async (method, path, body, key) => (await call(method, path, { body, key })).json();

  rmSync(work, { recursive: true, force: true });
  mkdirSync(join(work, "media"), { recursive: true, mode: 0o700 });
  const shop = join(work, "shop");
  const batch = randomBytes(4).toString("hex"), github = repo && openGitHub(shop, repo);
  if (github) { await github.clone(); await github.sync(); } else openShop(join(here, "shop"), shop);
  mark(shop);
  const listed = github ? await github.issues() : JSON.parse(readFileSync(join(here, "tickets.json"), "utf8"));
  if (!listed.length) throw new Error(`${repo} has no open issue with the label ${LABEL}: node seed.mjs ${repo} opens some`);
  const upload = async (path, raw) => (await (await call("POST", `/files?path=${encodeURIComponent(path)}`, { raw })).json()).file.file_id;
  // Each ticket's agent is somebody on the timeline, and its run alone holds that somebody's key.
  const secret = () => `Bearer ${randomBytes(24).toString("hex")}`;
  const team = JSON.parse(readFileSync(join(here, "team.json"), "utf8")), kinds = Object.keys(MODELS);
  const people = [{ id: "lead", handle: "main", name: "Main agent", secret: secret() }, { id: "you", handle: "you", name: "You" }];
  // An agent whose model the server picks shows the one its last run was billed for, until its own bill comes.
  const billed = {};
  for (const kind of kinds.filter((k) => !MODELS[k])) {
    const before = (await api("GET", `/runs?agent=backlog-${kind}&limit=20`).catch(() => ({}))).runs?.find(ended);
    if (before) billed[kind] = (await api("GET", `/runs/${before.run_id}/usage`)).lines?.find((line) => line.meter === "tokens" && line.model)?.model.split("/").pop();
  }
  const enlist = (issues) => {
    const fresh = issues.map((t) => {
      const i = people.length - 2, one = team[i % team.length], who = { ...one, ...(i >= team.length && { handle: `${one.handle}${Math.floor(i / team.length) + 1}` }), id: t.id, work: t.id, secret: secret() }, agent = t.agent ?? kinds[i % kinds.length];
      people.push(who);
      return { ...t, agent, who, branch: `${who.handle}/issue-${t.id}`, auth: { timeline: { headers: { authorization: who.secret } } }, model: MODELS[agent]?.split("/").pop() || billed[agent] };
    });
    for (const t of fresh) t.body = async () => ({ input: { content: `${prompt(t, repo)}\n\n${persona(t.who, people.filter((p) => p.id !== "you"), BACKLOG_VIDEO_MODEL)}` }, ...(!github && { file_ids: [await upload("shop.bundle", pack(shop))] }) });
    return fresh;
  };
  const tickets = enlist(listed);

  // The main agent's run starts blank and waits for its terminal. A run that ended has lost its key, so it is handed again.
  let lead;
  const openLead = once(async () => {
    const run = lead && (await api("GET", `/runs/${lead}`));
    if (!run || ended(run)) lead = (await api("POST", "/agents/backlog-lead/runs", { input: { content: HELLO }, mcp_auth: key })).run_id;
    return lead;
  });
  const file = async (run, path) => Buffer.from(await (await call("GET", `/runs/${run}/files/${path}`)).arrayBuffer());
  const timeline = new Timeline({
    people, tell: (id, text) => board.mail(id, text), keep: (post, bytes) => keep(join(work, "media"), post.id, bytes),
    fetch: (id, path) => file(board.cards.find((c) => c.id === id)?.run ?? fail("you have no files"), plainPath(path)),
    draw: pictures && ((text) => draw({ maker, painter, key: pictures }, text)),
  });
  const board = new Board({
    tickets, shop, batch, api, github, timeline,
    enlist: (issues) => { const fresh = enlist(issues); for (const t of fresh) timeline.join(t.who); return fresh; },
    fix: async (card) => {
      const handed = (path) => file(card.run, path).catch((error) => { if (error.status !== 404) throw error; });
      return { bundle: await handed("fix.bundle"), body: (await handed("pr.md"))?.toString("utf8") };
    },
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
    if (req.method === "GET" && req.url.startsWith("/pull/")) return board.pull(decodeURIComponent(req.url.slice(6))).then((pull) => send(200, pull), (error) => send(404, { error: error.message }));
    if (req.method !== "POST") return send(405);
    try {
      let text = "";
      for await (const chunk of req) if ((text += chunk).length > 100_000) return send(413);
      const said = JSON.parse(text);
      if (chat) return said.id === undefined ? send(202) : send(200, await mcp(timeline, said, social, by));
      if (req.url === "/message") {
        const told = await (said.chat ? board.reply(said.ticket, said.text) : board.answer(said.ticket, said.text));
        Object.assign(await timeline.post("you", { text: said.text.slice(0, 280) }), { to: timeline.handle(said.ticket) });
        return send(200, { said: told });
      }
      if (req.url === "/vote") return send(200, { said: await board.vote(said.post, said.option) });
      if (req.url === "/post") return send(200, { said: await board.post(said.text, said.reply_to) });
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
