// The board: which column every ticket is in, and what moves it. One ticket is one run on AgentRun.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { AGENTS, BREAKS, brief, mainMoved, notReady, notWithMain } from "./agents.mjs";
import { isBusy, isDead, isOver, questionOf } from "./agentrun.mjs";
import { queue } from "./queue.mjs";
import { parseQuestion } from "./timeline.mjs";
import { lastMessage, lastWords, steps } from "./transcript.mjs";

const TEAM = JSON.parse(readFileSync(new URL("../team.json", import.meta.url), "utf8"));
const KINDS = Object.keys(AGENTS);

const TRIES = 3; // times a fix may be sent back before a person has to look
const CHECKS_MS = 10_000; // between two looks at a pull request whose checks are running
const PULL_MS = 30_000; // between two looks at one whose checks are through
const ISSUES_MS = 15_000; // between two looks for new issues
const RETRY_MS = 15_000; // after something failed
const REST_MS = 15_000; // between an agent's breaks

const DIFF_CHARS = 40_000; // of a change, for the main agent to read at once

const COLUMNS = {
  backlog: "in the backlog",
  working: "in progress",
  blocked: "blocked",
  review: "in review",
  done: "merged",
  cancelled: "cancelled",
};

export class Board {
  /**
   * `batch` labels this board's runs. Whatever changes the board goes through `inTurn`, so nothing ever
   * sees a card halfway through a change. Reading the board does not wait.
   */
  constructor({ batch, agentrun, github, clone, timeline, lead, now = Date.now }) {
    Object.assign(this, { batch, agentrun, github, clone, timeline, lead, now });
    this.cards = [];
    this.news = []; // for the main agent
    this.paused = false;
    this.usd = 0;
    this.issuesAt = 0;
    this.inTurn = queue();
  }

  // ---- what the views read

  view() {
    return {
      repo: this.github.repo,
      started_at: this.startedAt,
      usd: this.usd,
      lead: this.lead.status,
      posts: this.timeline.posts,
      cards: this.cards.map((card) => this.viewCard(card)),
    };
  }

  viewCard(card) {
    const { pr, question } = card;
    const seconds = card.startedAt && ((card.finishedAt ?? this.now()) - card.startedAt) / 1000;
    return {
      id: card.id,
      title: card.title,
      about: card.about,
      url: card.url,
      agent: card.agent,
      model: AGENTS[card.agent].modelName,
      who: { name: card.who.name, handle: card.who.handle },
      column: card.column,
      moved_at: card.movedAt,
      run: card.run,
      over: card.over,
      says: card.says,
      said_at: card.saidAt,
      words: card.words,
      steps: card.steps.slice(-6),
      step_count: card.steps.length,
      messages: card.messages,
      question: question?.text,
      options: question?.options,
      poll: question?.post,
      usd: card.usd,
      seconds: seconds && Math.round(seconds),
      by: card.by,
      pr: pr && {
        number: pr.number,
        url: pr.url,
        verdict: pr.verdict,
        plus: sum(pr.files, "plus"),
        minus: sum(pr.files, "minus"),
        files: pr.files.length,
      },
    };
  }

  /** A ticket's pull request, whole. */
  pull(id) {
    const card = this.find(id);
    return {
      ticket: card.id,
      issue: card.title,
      who: card.who.name,
      agent: card.agent,
      column: card.column,
      ...(card.pr ?? { state: "none", files: [], commits: [], comments: [], checks: [] }),
    };
  }

  find(id) {
    const card = this.cards.find((card) => card.id === String(id).replace("#", ""));
    return card ?? fail(`there is no ticket ${id}`);
  }

  // ---- commands, from the main agent's tools and from the views

  /** Puts agents to work: on the tickets named, or on the whole backlog. */
  async start(ids) {
    const cards = this.pick(ids, ["backlog"]);
    this.paused = false;
    this.startedAt ??= this.now();
    return this.each(cards, "in progress", (card) => this.begin(card));
  }

  async begin(card) {
    const run = card.run && (await this.agentrun.run(card.run));
    if (card.column !== "backlog" && !(card.column === "blocked" && isDead(run))) {
      fail(`it is already ${COLUMNS[card.column]}`);
    }
    if (!run || isDead(run)) {
      const teammates = this.cards.filter((other) => other !== card);
      card.run = await this.agentrun.start(
        `backlog-${card.agent}`,
        brief(card, this.github.repo, teammates),
        {
          mcpAuth: card.mcpAuth,
          labels: { board: this.batch, ticket: card.id },
          once: `${this.batch}-${card.id}-${card.runs}`,
        },
      );
      card.runs++;
      card.startedAt ??= this.now();
    } else if (!isOver(run) && !questionOf(run)) {
      await this.agentrun.send(run, "Carry on with the ticket where you left it.");
    }
    this.move(card, "working", "starting up");
  }

  /** Stops agents and puts their tickets back in the backlog. With no tickets named, everybody stops. */
  async pause(ids) {
    const cards = this.pick(ids, ["working", "blocked"]);
    if (!ids?.length) {
      this.paused = true;
      const onBreak = this.cards.filter((card) => ["review", "done"].includes(card.column));
      await Promise.allSettled(onBreak.map((card) => this.stop(card)));
    }
    return this.each(cards, "back in the backlog", async (card) => {
      if (!["working", "blocked"].includes(card.column)) fail(`it is ${COLUMNS[card.column]}`);
      await this.stop(card);
      this.move(card, "backlog", "paused");
    });
  }

  async stop(card) {
    if (isBusy(await this.agentrun.run(card.run))) await this.agentrun.stop(card.run);
  }

  /** Ends tickets for good. */
  async cancel(ids) {
    const cards = this.pick(ids, ["backlog", "working", "blocked", "review"]);
    return this.each(cards, "cancelled", async (card) => {
      if (["done", "cancelled"].includes(card.column)) fail(`it is already ${COLUMNS[card.column]}`);
      if (card.pr) await this.github.close(card.pr.number);
      await this.drop(card);
    });
  }

  async drop(card) {
    const run = card.run && (await this.agentrun.run(card.run));
    if (run && run.status !== "completed" && !isDead(run)) await this.agentrun.cancel(card.run);
    this.closeQuestion(card, "cancelled");
    this.move(card, "cancelled", "cancelled");
  }

  /** Says something to a ticket's agent: an answer to its question, a correction, or a review comment. */
  async message(id, text, by) {
    const card = this.find(id);
    if (!card.run || ["backlog", "cancelled"].includes(card.column)) {
      fail(`#${card.id} has no agent at work: it is ${COLUMNS[card.column]}`);
    }
    const { question, column } = card;
    const run = await this.agentrun.run(card.run);
    if (questionOf(run)?.asked_at !== question?.asked_at) fail(movedOn(card));
    try {
      await this.agentrun.send(run, text, { mcpAuth: card.mcpAuth, answers: question?.asked_at });
    } catch (error) {
      fail(error.status === 412 ? movedOn(card) : error.message);
    }

    card.messages++;
    if (question) this.closeQuestion(card, text);
    else if (column === "review" || column === "blocked") this.move(card, "working", `told: ${text}`);
    if (column !== "done") card.tries = 0;
    if (column === "review" && !question) {
      await this.github.comment(card.pr.number, `**${by}** asked for a change: ${withoutHandles(text)}`);
    }
    if (by === "You") {
      this.timeline.post("you", { text: text.slice(0, 280) }).to = card.who.handle;
      this.news.push(`The person told #${card.id} on its card: ${text.slice(0, 1000)}`);
    }
    return `Sent to #${card.id}.`;
  }

  /** Posts on the timeline for the person. Under an agent's open question, the post is the answer. */
  async post(text, replyTo) {
    const asking = this.cards.find((card) => replyTo && card.question?.post === replyTo);
    if (asking) return this.message(asking.id, text, "You");
    this.timeline.post("you", { text, replyTo });
    return "Posted.";
  }

  /** The person's vote in an agent's poll is their answer. */
  async vote(post, option) {
    const card = this.cards.find((card) => card.question?.post === post);
    const answer = card?.question.options[option - 1];
    if (!answer) fail("that poll is closed");
    return this.message(card.id, answer, "You");
  }

  /** What a reviewer needs to read of a ticket. */
  async review(id) {
    const card = this.find(id);
    if (card.column !== "review") fail(`#${card.id} is not in review: it is ${COLUMNS[card.column]}`);
    const { pr } = card;
    const change = pr.files.map((file) => `--- ${file.path}\n${file.patch}`).join("\n");
    const cut = change.length > DIFF_CHARS;
    return [
      `#${card.id} ${card.title}\n${card.about}`,
      `Its pull request, #${pr.number}, whose checks read "${pr.verdict}":\n${pr.body}`,
      `The change:\n${change.slice(0, DIFF_CHARS)}`,
      ...(cut ? ["The rest is too long to show here. Do not approve this one: ask the person to read it."] : []),
    ].join("\n\n");
  }

  /**
   * Merges a ticket's pull request: the commit its agent handed in, once its checks have passed. When main has
   * moved since, the branch catches up first, and is merged once its checks have passed on that too.
   */
  async approve(id, by, comment) {
    const card = this.find(id);
    if (card.column !== "review") fail(`#${card.id} is not in review: it is ${COLUMNS[card.column]}`);
    const { number } = card.pr;
    card.pr = await this.github.pull(number);
    if (card.pr.sha !== card.sha) fail(`#${card.id}: GitHub does not have its agent's last commit yet`);
    if (card.pr.verdict !== "pass") {
      card.told = false;
      fail(`#${card.id} is not ready to merge: its checks have not passed. You will hear when they have`);
    }

    const sha = await this.clone.catchUp(card.branch);
    if (!sha) {
      await this.sendBack(card, "it conflicts with main", mainMoved);
      fail(`#${card.id} conflicts with main, so its agent has to look first`);
    }
    if (sha !== card.sha) {
      await this.clone.push(card.branch);
      card.sha = sha;
      card.pullAt = this.now() + CHECKS_MS;
      card.approved = { by, comment };
      this.says(card, "approved, and tested with the latest main");
      return `Main has moved, so #${card.id} is tested with it first. It is merged when that passes.`;
    }

    await this.github.merge(card.pr);
    this.finish(card, by);
    if (comment) await this.github.comment(number, `**${by}** approved this: ${withoutHandles(comment)}`);
    card.pr = { ...(await this.github.pull(number)), state: "merged" };
    return `#${card.id} merged.`;
  }

  /** The cards named, or every card in `columns` when none is. */
  pick(ids, columns) {
    if (ids?.length) return ids.map((id) => this.find(id));
    return this.cards.filter((card) => columns.includes(card.column));
  }

  /** Does something to each card, and says how it went in a sentence. */
  async each(cards, words, act) {
    const results = await Promise.allSettled(cards.map(act));
    const moved = cards.filter((_, i) => results[i].status === "fulfilled");
    const refused = results.flatMap(({ reason }, i) =>
      reason ? [`#${cards[i].id}: ${reason.message}.`] : [],
    );
    const names = moved.map((card) => `#${card.id}`).join(", ");
    return [names ? `${names} ${words}.` : "Nothing moved.", ...refused].join(" ");
  }

  /** Cancels every run, once the change under way is through: that may be starting one. */
  end() {
    return this.inTurn(async () => {
      const runs = [this.lead.run, ...this.cards.map((card) => card.run)].filter(Boolean);
      await Promise.allSettled(
        runs.map(async (id) => {
          if (!isDead(await this.agentrun.run(id))) await this.agentrun.cancel(id);
        }),
      );
    });
  }

  // ---- what happens by itself

  /** Adds tickets to the backlog. Agents and characters take turns. */
  add(issues) {
    for (const issue of issues) {
      const index = this.cards.length;
      const round = Math.floor(index / TEAM.length);
      const character = TEAM[index % TEAM.length];
      const who = { ...character, handle: character.handle + (round ? round + 1 : "") };
      const key = randomBytes(24).toString("hex");
      this.cards.push({
        ...issue,
        who,
        key,
        mcpAuth: { timeline: { headers: { authorization: `Bearer ${key}` } } },
        agent: KINDS[index % KINDS.length],
        branch: `${who.handle}/issue-${issue.id}-${this.batch}`,
        column: "backlog",
        steps: [],
        messages: 0,
        runs: 0,
        tries: 0,
        mail: [],
        breaks: 0,
        waitUntil: 0,
      });
      this.timeline.join({ id: issue.id, handle: who.handle });
    }
  }

  /** Takes a message from the timeline to whoever it is for. An agent gets it when it can read it. */
  mail(id, text) {
    if (id === "lead") this.news.push(`[timeline] ${text}`);
    else if (id !== "you") this.find(id).mail.push(text);
  }

  /** Reads every run, and moves the cards whose agents have got further. */
  async tick() {
    const runs = await this.agentrun.runs(`board:${this.batch}`);
    this.usd = [...runs.values()].reduce((total, run) => total + (run.cost?.usd ?? 0), 0);
    await Promise.all(
      this.cards.map(async (card) => {
        const run = runs.get(card.run);
        if (!run || this.now() < card.waitUntil) return;
        try {
          await this.advance(card, run);
        } catch (error) {
          console.error(`#${card.id}: ${error.message}`);
          card.waitUntil = this.now() + RETRY_MS;
        }
      }),
    );
    // One at a time, since each merge moves main for the next. None while everybody is paused.
    for (const card of this.cards.filter(({ approved }) => approved && !this.paused)) {
      if (card.pr.sha !== card.sha || card.pr.verdict !== "pass") continue;
      const { by, comment } = card.approved;
      card.approved = undefined;
      await this.approve(card.id, by, comment).catch(({ message }) => {
        this.news.push(`#${card.id} was approved and could not be merged: ${message}.`);
      });
    }
    await this.findIssues();
    const told = this.news.length; // more can come in while these are sent
    if (told && (await this.lead.tell(this.news.join("\n\n")))) this.news.splice(0, told);
  }

  async advance(card, run) {
    card.usd = run.cost?.usd || card.usd;
    card.over = isOver(run);
    if (card.column === "backlog" || card.column === "cancelled") return;
    await this.followQuestion(card, run);
    if (card.column === "review") await this.followPull(card);
    else if (card.column !== "done") await this.followWork(card, run);
    if (["review", "done"].includes(card.column)) this.takeBreak(card, run);
    await this.deliver(card, run);
  }

  /** Puts a new question on the timeline, and closes one that was answered in the agent's terminal. */
  async followQuestion(card, run) {
    const pending = questionOf(run);
    if (card.question?.asked_at === pending?.asked_at) return;
    if (card.question) this.closeQuestion(card, lastMessage(await this.agentrun.rows(card.run)));
    if (!pending) return;
    const question = parseQuestion(pending.question);
    const post = this.timeline.ask(card.id, question);
    card.question = { ...question, asked_at: pending.asked_at, post: post.id };
  }

  closeQuestion(card, answer) {
    if (!card.question) return;
    this.timeline.close(card.question.post, answer);
    card.question = undefined;
    if (card.column === "blocked") this.move(card, "working", `told: ${answer}`);
  }

  async followWork(card, run) {
    const rows = await this.agentrun.rows(card.run);
    card.steps = steps(rows);
    card.words = lastWords(rows);
    const said = card.steps.findLast((step) => step.kind !== "out")?.text;
    if (said && said !== card.says && card.column === "working") this.says(card, said);

    if (card.question) {
      return this.block(card, card.question.text, `asks the person: ${questionOf(run).question}`);
    }
    if (isDead(run)) {
      const why = `its run ${run.status}${run.error?.message ? `: ${run.error.message}` : ""}`;
      return this.block(card, why, `${why}. Starting it again gives it a new run`);
    }
    if (run.status === "input_required") return this.block(card, "stopped", "was stopped in its terminal");
    if (isBusy(run)) {
      if (card.column === "blocked") this.move(card, "working", "carrying on");
      return;
    }
    if (card.column === "working") await this.handIn(card);
  }

  /** Takes what an agent handed in to its pull request. */
  async handIn(card) {
    if (card.pr) {
      card.pr = await this.github.pull(card.pr.number);
      if (card.pr.state !== "open") return this.settle(card);
    }
    const bundle = await this.agentrun.file(card.run, "fix.bundle");
    const handed = bundle
      ? await this.clone.take(card.branch, bundle)
      : { refused: "there is no fix.bundle" };
    if (card.sentBack && handed.sha === card.handed) handed.refused ??= "nothing new is committed";
    if (handed.refused) return this.sendBack(card, handed.refused, notReady(handed.refused));

    if (handed.sha !== card.handed) {
      await this.clone.push(card.branch);
      const number = await this.github.open({
        branch: card.branch,
        title: card.title,
        body: await this.describe(card),
      });
      card.pr = await this.github.pull(number);
      card.sha = card.handed = handed.sha;
    }
    card.sentBack = false;
    card.told = false;
    card.pullAt = this.now() + CHECKS_MS;
    card.finishedAt = this.now();
    card.breakAt = this.now() + REST_MS;
    this.move(card, "review", "waiting for its checks");
  }

  async describe(card) {
    const written = (await this.agentrun.file(card.run, "pr.md"))?.toString("utf8").trim();
    const body = withoutHandles(written || card.words || card.title).slice(0, 4000);
    const { name, modelName } = AGENTS[card.agent];
    return `${body}\n\nFixes #${card.id}\n\n_${card.who.name} (${name}, ${modelName}) wrote this on AgentRun._`;
  }

  /** Follows a pull request in review: its checks, conflicts, and whether somebody merged or closed it. */
  async followPull(card) {
    if (this.now() < card.pullAt) return;
    const pr = await this.github.pull(card.pr.number);
    card.pr = pr;
    card.pullAt = this.now() + (["pass", "fail"].includes(pr.verdict) ? PULL_MS : CHECKS_MS);
    if (pr.state !== "open") return this.settle(card);
    if (pr.sha !== card.sha) return; // GitHub still shows the commit before this one
    if (pr.conflicts) return this.sendBack(card, "it conflicts with main", mainMoved);
    if (pr.verdict === "fail") {
      const failed = pr.checks.filter((check) => check.state === "fail").map((check) => check.name);
      const why = `${failed.join(", ")} failed on GitHub`;
      return this.sendBack(card, why, card.approved ? notWithMain(why) : notReady(why));
    }
    if (pr.verdict === "pass" && !card.told && !card.approved) {
      card.told = true;
      this.says(card, "ready for review");
      this.news.push(`#${card.id} ${card.title} is ready for review.`);
    }
  }

  /** Follows what somebody did to a pull request on GitHub. */
  async settle(card) {
    if (card.pr.state === "merged") this.finish(card, "You");
    else await this.drop(card);
  }

  finish(card, by) {
    card.by = by;
    this.move(card, "done", "merged");
    if (by === "You") this.news.push(`The person merged #${card.id}. There is nothing left to do on it.`);
    if (this.cards.every((other) => ["done", "cancelled"].includes(other.column))) {
      this.news.push("Every ticket is done or cancelled.");
    }
    // The others may conflict with main now.
    for (const other of this.cards) other.pullAt = 0;
  }

  /** Hands a fix back to its agent, or blocks it when that has not helped before. */
  async sendBack(card, why, message) {
    if (card.tries >= TRIES) return this.block(card, why, `was sent back ${TRIES} times, and ${why}`);
    const run = await this.agentrun.run(card.run);
    if (this.paused || questionOf(run)) return; // for later: a paused agent rests, and only the person answers
    await this.agentrun.send(run, message, { mcpAuth: card.mcpAuth });
    if (message !== mainMoved) card.tries++; // a conflict is nobody's mistake
    card.sentBack = true;
    this.move(card, "working", why);
  }

  block(card, says, news) {
    if (card.column === "blocked") return;
    this.move(card, "blocked", says);
    this.news.push(`#${card.id} ${card.title} is blocked: it ${news}.`);
  }

  move(card, column, says) {
    card.column = column;
    card.movedAt = this.now();
    if (column === "working") card.finishedAt = undefined;
    if (column !== "review") card.approved = undefined;
    this.says(card, says);
  }

  says(card, text) {
    card.says = text;
    card.saidAt = this.now();
  }

  /** Gives an agent whose fix waits for review, or is merged, something to do on the timeline. */
  takeBreak(card, run) {
    if (!isOver(run)) card.breakAt = this.now() + REST_MS;
    else if (!card.mail.length && card.breaks < BREAKS.length && this.now() > card.breakAt) {
      card.mail.push(BREAKS[card.breaks++](card.who));
    }
  }

  /** Hands an agent what came for it, once it can hear: not while it waits for the person, who alone answers. */
  async deliver(card, run) {
    if (this.paused || !card.mail.length) return;
    const resting = card.column === "review" || card.column === "done";
    const canHear = isBusy(run) ? card.column !== "blocked" : resting && isOver(run);
    if (!canHear) return;
    const mail = card.mail;
    card.mail = [];
    const lines = mail.map((text) => `[timeline] ${text}`);
    try {
      const message = [...lines, `(Your ticket is ${COLUMNS[card.column]}.)`].join("\n");
      await this.agentrun.send(run, message, { mcpAuth: card.mcpAuth });
    } catch (error) {
      card.mail = [...mail, ...card.mail];
      if (error.status !== 412) throw error; // 412: the run moved on since it was read, so next time
    }
  }

  async findIssues() {
    if (this.now() < this.issuesAt) return;
    this.issuesAt = this.now() + ISSUES_MS;
    const issues = await this.github.issues();
    const fresh = issues.filter((issue) => !this.cards.some((card) => card.id === issue.id));
    this.add(fresh);
    if (!this.startedAt) return; // nobody is at work, so nobody needs to hear
    for (const issue of fresh) {
      this.news.push(`#${issue.id} ${issue.title} was just filed. It is in the backlog.`);
    }
  }
}

const sum = (files, key) => files.reduce((total, file) => total + file[key], 0);
const movedOn = (card) => `#${card.id} moved on as you wrote, so it was not sent: look, and say it again`;

/** An agent's @handle may be a stranger's name on GitHub, so none is sent there. */
const withoutHandles = (text) => text.replace(/(^|[^\w`/.])@(?=\w)/g, "$1");

function fail(message) {
  throw new Error(message);
}
