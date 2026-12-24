import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentRun } from "./rex-backlog/board/agentrun.mjs";
import { BREAKS } from "./rex-backlog/board/agents.mjs";
import { Board } from "./rex-backlog/board/board.mjs";
import { Clone } from "./rex-backlog/board/clone.mjs";
import { exec } from "./rex-backlog/board/exec.mjs";
import { GitHub, parseDiff, readChecks, verdict } from "./rex-backlog/board/github.mjs";
import { Lead } from "./rex-backlog/board/lead.mjs";
import { checkPath } from "./rex-backlog/board/media.mjs";
import { serve } from "./rex-backlog/board/server.mjs";
import { parseQuestion, Timeline } from "./rex-backlog/board/timeline.mjs";
import { steps } from "./rex-backlog/board/transcript.mjs";

const EXAMPLE = fileURLToPath(new URL("./rex-backlog/", import.meta.url));
const POSIX = { skip: process.platform === "win32" && "the example runs where Rex does" };
const QUESTION = "Which price?\n1. Keep $9\n2. Move to $12";

// ---- a board over stand-ins for AgentRun, GitHub and the clone

/** AgentRun's API without the agents: a test sets how each run is, and messages move it as the server would. */
class FakeAgentRun extends AgentRun {
  runsById = new Map();

  async request(method, path, body) {
    const [, group, id, action, ...rest] = path.split(/[/?]/);
    if (group === "agents") return this.create(id, body);
    if (group === "runs" && path.startsWith("/runs?")) return this.list(new URLSearchParams(id));
    const run = this.runsById.get(id);
    if (!action) return Response.json(run);
    if (action === "timeline") return Response.json({ rows: run.rows, has_more: false });
    if (action === "files") {
      const file = run.files[rest.join("/")];
      return file ? new Response(file) : refuse(404);
    }
    if (action === "messages") this.hear(run, body);
    if (action === "stop") {
      Object.assign(run, { status: "input_required", state: "idle", pending: { kind: "stopped" } });
    }
    if (action === "cancel") run.status = "cancelled";
    return Response.json({});
  }

  create(agent, { input, mcp_auth, labels }) {
    const run_id = `run-${this.runsById.size + 1}`;
    const run = { run_id, agent, labels, status: "working", state: "running", rows: [], files: {} };
    run.heard = [{ content: input.content, mcp_auth }];
    this.runsById.set(run_id, run);
    return Response.json({ run_id });
  }

  list(query) {
    const [name, value] = query.get("label").split(":");
    const from = Number(query.get("cursor") ?? 0);
    const to = from + Number(query.get("limit"));
    const all = [...this.runsById.values()].filter((run) => run.labels?.[name] === value);
    return Response.json({ runs: all.slice(from, to), next_cursor: to < all.length ? String(to) : null });
  }

  hear(run, { question_asked_at, expect_mode, ...message }) {
    if (["failed", "cancelled"].includes(run.status)) refuse(409);
    if (question_asked_at && question_asked_at !== run.pending?.asked_at) refuse(412);
    const mode = run.status === "completed" ? "follow_up" : run.status === "working" ? "steer" : "answer";
    if (expect_mode && expect_mode !== mode) refuse(412);
    run.heard.push(message);
    Object.assign(run, { status: "working", state: "running", pending: undefined });
  }
}

function refuse(status) {
  throw Object.assign(new Error(`refused: ${status}`), { status });
}

/** The pull requests of a repository whose checks pass, unless a test says otherwise. */
class FakeGitHub {
  repo = "you/mug-shop";
  labelled = [];
  pulls = new Map();
  comments = [];

  issues = async () => this.labelled;

  async open({ branch, title, body }) {
    const number = 100 + Number(/issue-(\d+)/.exec(branch)[1]);
    if (this.pulls.has(number)) return number;
    const checks = [{ name: "Tests", state: "pass" }];
    const files = [{ path: "src/cart.mjs", plus: 2, minus: 1, patch: "@@ -1 +1 @@" }];
    this.pulls.set(number, { number, title, body, state: "open", sha: "sha-1", verdict: "pass", checks, files });
    return number;
  }

  pull = async (number) => ({ ...this.pulls.get(number) });
  comment = async (number, text) => this.comments.push([number, text]);
  merge = async ({ number }) => this.set(number, { state: "merged" });
  close = async (number) => this.set(number, { state: "closed" });
  set = (number, change) => Object.assign(this.pulls.get(number), change);
}

/** A board with one ticket for each title, and a clock the test moves. */
function world(...titles) {
  const w = { clock: 1_000_000, pushed: [], handed: { sha: "sha-1" } };
  const now = () => w.clock;
  w.agentrun = new FakeAgentRun({});
  w.github = new FakeGitHub();
  w.clone = { take: async () => w.handed, catchUp: async () => w.handed.sha, push: async (branch) => w.pushed.push(branch) };
  w.timeline = new Timeline({ now, tell: (id, text) => w.board.mail(id, text) });
  w.told = [];
  w.lead = { status: {}, tell: async (text) => w.told.push(text) };
  w.board = new Board({ ...w, batch: "b1", now });
  w.github.labelled = titles.map((title, i) => ({ id: String(i + 1), title, about: "It is broken." }));
  w.board.add(w.github.labelled);

  w.card = (id) => w.board.find(id);
  w.run = (id) => w.agentrun.runsById.get(w.card(id).run);
  w.tick = async (ms = 60_000) => {
    w.clock += ms;
    await w.board.inTurn(() => w.board.tick());
  };
  w.handIn = async (id) => {
    Object.assign(w.run(id), { status: "completed", state: "idle", files: { "fix.bundle": "commits" } });
    await w.tick();
  };
  w.ask = async (id, asked_at = "10:00") => {
    const pending = { kind: "question", question: QUESTION, asked_at };
    Object.assign(w.run(id), { status: "input_required", state: "idle", pending });
    await w.tick();
  };
  w.columns = () => w.board.cards.map((card) => card.column);
  w.lastHeard = (id) => w.run(id).heard.at(-1);
  return w;
}

test("start gives each ticket a run, pause stops it, and another start carries the same run on", async () => {
  const w = world("Cart", "Export");
  assert.equal(await w.board.start(), "#1, #2 in progress.");
  assert.match(w.run("1").heard[0].content, /issue #1 of you\/mug-shop: Cart[^]*clone -q -b main [^]*crumb\/issue-1/);
  assert.equal(await w.board.start(["1"]), "Nothing moved. #1: it is already in progress.");

  assert.equal(await w.board.pause(["1"]), "#1 back in the backlog.");
  assert.deepEqual(w.columns(), ["backlog", "working"]);
  assert.equal(w.run("1").pending.kind, "stopped");

  await w.board.start(["1"]);
  assert.match(w.lastHeard("1").content, /Carry on/);
  assert.equal(w.agentrun.runsById.size, 2);
});

test("a fix gets a pull request, and merging that ends its ticket", async () => {
  const w = world("Cart", "Export");
  await w.board.start();
  await w.handIn("1");
  assert.equal(w.card("1").column, "review");
  assert.deepEqual(w.pushed, ["crumb/issue-1-b1"], "no other board has this branch");
  assert.match(w.github.pulls.get(101).body, /Fixes #1/);

  await w.tick();
  assert.match(w.told.join("\n"), /#1 Cart is ready for review/);
  assert.match(await w.board.review("1"), /It is broken[^]*src\/cart\.mjs/);
  assert.equal(await w.board.approve("1", "Main agent", "It adds up, thanks @crumb."), "#1 merged.");
  assert.equal(w.github.pulls.get(101).state, "merged");
  assert.deepEqual(w.github.comments, [[101, "**Main agent** approved this: It adds up, thanks crumb."]]);

  assert.match(await w.board.cancel(), /^#2 cancelled/);
  assert.deepEqual(w.columns(), ["done", "cancelled"]);
  assert.equal(w.run("2").status, "cancelled");
  assert.match(await w.board.cancel(["1"]), /it is already/);
  assert.equal(w.github.pulls.get(101).state, "merged");
  assert.deepEqual(w.columns(), ["done", "cancelled"]);
});

test("nothing is merged before its checks have passed, and the main agent hears when they have", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  w.github.set(101, { verdict: "running" });
  await assert.rejects(w.board.approve("1", "You"), /checks have not passed/);

  w.github.set(101, { verdict: "pass", sha: "somebody-else's" });
  await assert.rejects(w.board.approve("1", "You"), /does not have its agent's last commit/);

  w.github.set(101, { sha: "sha-1" });
  await w.tick();
  assert.match(w.told.at(-1), /ready for review/);
  assert.equal(w.github.pulls.get(101).state, "open");
});

test("failed checks send a fix back three times, and then a person has to look", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  for (let go = 1; go <= 3; go++) {
    w.github.set(101, { sha: `sha-${go}`, verdict: "fail", checks: [{ name: "Tests", state: "fail" }] });
    await w.tick();
    assert.equal(w.card("1").column, "working");
    assert.match(w.lastHeard("1").content, /not ready: Tests failed on GitHub/);
    w.handed = { sha: `sha-${go + 1}` };
    await w.handIn("1");
  }
  w.github.set(101, { sha: "sha-4" });
  await w.tick();
  assert.equal(w.card("1").column, "blocked");
  assert.match(w.told.at(-1), /#1 Cart is blocked: it was sent back 3 times/);
});

test("a fix that conflicts with main goes back to its agent, which is nobody's mistake", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  w.github.set(101, { conflicts: true });
  await w.tick();
  assert.match(w.lastHeard("1").content, /git pull -q --no-rebase origin main/);
  assert.equal(w.card("1").tries, 0);

  await w.handIn("1");
  assert.match(w.lastHeard("1").content, /nothing new is committed/);
});

test("an approved fix is merged once it has passed with the latest main, or goes back to its agent", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  w.clone.catchUp = async () => "sha-1-and-main";
  assert.match(await w.board.approve("1", "You"), /tested with it first/);
  assert.equal(w.pushed.length, 2);
  await w.tick();
  assert.equal(w.github.pulls.get(101).state, "open", "GitHub still shows the commit before");

  w.github.set(101, { sha: "sha-1-and-main", verdict: "fail", checks: [{ name: "Tests", state: "fail" }] });
  await w.tick();
  assert.match(w.lastHeard("1").content, /does not work with what teammates merged since: Tests failed/);
  await w.handIn("1");
  assert.match(w.lastHeard("1").content, /nothing new is committed/);

  w.handed = { sha: "sha-2" };
  w.github.set(101, { sha: "sha-2", verdict: "pass" });
  await w.handIn("1");
  assert.match(await w.board.approve("1", "You"), /tested with it first/);
  w.github.set(101, { sha: "sha-1-and-main" });
  await w.tick();
  assert.deepEqual(w.columns(), ["done"]);
  assert.equal(w.card("1").by, "You");
});

test("an approved fix is not merged while everybody is paused", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  w.clone.catchUp = async () => "sha-1-and-main";
  await w.board.approve("1", "You");
  await w.board.pause();
  w.github.set(101, { sha: "sha-1-and-main" });
  await w.tick();
  assert.equal(w.github.pulls.get(101).state, "open");
  await w.board.start();
  await w.tick();
  assert.equal(w.github.pulls.get(101).state, "merged");
});

test("the end cancels every run, also one that is just being started", async () => {
  const w = world("Cart");
  const { start } = AgentRun.prototype;
  w.agentrun.start = async (...run) => {
    await new Promise(setImmediate);
    return start.apply(w.agentrun, run);
  };
  w.board.inTurn(() => w.board.start());
  await w.board.end();
  assert.equal(w.run("1").status, "cancelled");
});

test("what reaches the main agent while it is told something is told next", async () => {
  const w = world("Cart");
  w.timeline.post("you", { text: "@main one" });
  w.lead.tell = async (text) => {
    w.told.push(text);
    if (w.told.length === 1) w.timeline.post("you", { text: "@main two" });
    return true;
  };
  await w.tick();
  await w.tick();
  assert.equal(w.told.length, 2);
  assert.match(w.told[1], /@main two/);
});

test("a change too long to show whole is left to the person", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  assert.doesNotMatch(await w.board.review("1"), /ask the person/);
  w.card("1").pr.files = [{ path: "src/cart.mjs", patch: "+".repeat(50_000) }];
  assert.match(await w.board.review("1"), /The rest is too long to show here\. Do not approve/);
});

test("what is spent counts the main agent and the runs that failed", async () => {
  const w = world("Cart");
  const lead = new Lead({ agentrun: w.agentrun, batch: "b1" });
  const spend = (id, usd) => Object.assign(w.agentrun.runsById.get(id), { cost: { usd } });
  spend(await lead.open(), 1);
  await w.board.start();
  await w.tick();
  assert.equal(w.board.view().usd, 1, "a run with no cost yet");
  spend(w.card("1").run, 2);
  w.run("1").status = "failed";
  await w.tick();
  await w.board.start(["1"]);
  spend(w.card("1").run, 4);
  await w.tick();
  assert.equal(w.board.view().usd, 7);
});

test("two fixes approved together are merged one at a time, the second with the first in it", async () => {
  const w = world("Cart", "Export");
  await w.board.start();
  await w.handIn("1");
  await w.handIn("2");
  const merged = [];
  w.github.merge = async ({ number, sha }) => {
    merged.push([number, sha]);
    w.github.set(number, { state: "merged" });
  };
  w.clone.catchUp = async (branch) => (branch.includes("issue-2") && merged.length ? "sha-1-and-main" : "sha-1");
  assert.equal(await w.board.approve("1", "Main agent"), "#1 merged.");
  await w.board.approve("2", "Main agent");
  assert.deepEqual(merged, [[101, "sha-1"]]);
  w.github.set(102, { sha: "sha-1-and-main" });
  await w.tick();
  assert.deepEqual(merged, [[101, "sha-1"], [102, "sha-1-and-main"]]);
});

test("failed checks wait while everybody is paused, and are never an answer to an agent's question", async () => {
  const w = world("Cart", "Export");
  await w.board.start();
  await w.handIn("1");
  await w.handIn("2");
  await w.ask("2");
  const heard = () => ["1", "2"].map((id) => w.run(id).heard.length);
  await w.board.pause();
  const before = heard();
  for (const number of [101, 102]) w.github.set(number, { verdict: "fail", checks: [{ name: "Tests", state: "fail" }] });
  await w.tick();
  assert.deepEqual(heard(), before);
  assert.deepEqual(w.columns(), ["review", "review"]);

  w.board.paused = false;
  await w.tick();
  assert.deepEqual(w.columns(), ["working", "review"]);
  assert.equal(w.run("2").heard.length, before[1]);
});

test("a cancel that AgentRun refuses can be given again", async () => {
  const w = world("Cart");
  await w.board.start();
  const { cancel } = AgentRun.prototype;
  w.agentrun.cancel = async () => refuse(503);
  assert.match(await w.board.cancel(["1"]), /Nothing moved\. #1: refused: 503/);
  w.agentrun.cancel = cancel;
  assert.equal(await w.board.cancel(["1"]), "#1 cancelled.");
  assert.equal(w.run("1").status, "cancelled");
});

test("a pause that AgentRun refuses can be given again", async () => {
  const w = world("Cart");
  await w.board.start();
  const { stop } = AgentRun.prototype;
  w.agentrun.stop = async () => refuse(503);
  assert.match(await w.board.pause(["1"]), /Nothing moved\. #1: refused: 503/);
  w.agentrun.stop = stop;
  assert.equal(await w.board.pause(["1"]), "#1 back in the backlog.");
  assert.equal(w.run("1").pending.kind, "stopped");
});

test("a question becomes a poll the team votes in, and the person's vote is the answer", async () => {
  const w = world("Club", "Export");
  await w.board.start();
  await w.ask("1");
  const [post] = w.timeline.posts;
  assert.equal(w.card("1").column, "blocked");
  assert.deepEqual(post.poll.options.map((option) => option.text), ["Keep $9", "Move to $12"]);
  assert.match(w.told.at(-1), /#1 Club is blocked: it asks the person: Which price/);

  await w.tick();
  assert.match(w.lastHeard("2").content, /@crumb asked the person something in p1[^]*Vote/);
  w.timeline.vote("2", "p1", 1);
  assert.equal(w.card("1").column, "blocked", "a teammate's vote decides nothing");

  await w.board.vote("p1", 2);
  assert.equal(w.lastHeard("1").content, "Move to $12");
  assert.equal(w.card("1").column, "working");
  assert.equal(post.poll.closed_at, w.clock);
  assert.deepEqual(post.poll.options.map((option) => option.votes), [["2"], ["you"]]);
  await assert.rejects(w.board.vote("p1", 1), /that poll is closed/);
});

test("an answer is never taken for a later question, and its poll stays open", async () => {
  const w = world("Club");
  await w.board.start();
  await w.ask("1");
  const before = structuredClone(w.run("1"));
  w.run("1").pending = { kind: "question", question: "And for new members?", asked_at: "10:05" };
  await assert.rejects(w.board.vote("p1", 1), /moved on as you wrote, so it was not sent/);
  w.agentrun.run = async () => before; // it moves on after the board has looked
  await assert.rejects(w.board.vote("p1", 1), /moved on as you wrote, so it was not sent/);
  assert.equal(w.run("1").heard.length, 1);
  assert.equal(w.timeline.find("p1").poll.closed_at, undefined);
});

test("a reply to an open question answers it, and any other post only goes on the timeline", async () => {
  const w = world("Club");
  await w.board.start();
  await w.ask("1");
  assert.equal(await w.board.post("Good morning"), "Posted.");
  assert.equal(w.run("1").heard.length, 1);

  await w.board.post("Neither: $10", "p1");
  assert.equal(w.lastHeard("1").content, "Neither: $10");
  const { poll } = w.timeline.find("p1");
  assert.deepEqual([poll.answer, poll.picked], ["Neither: $10", undefined]);
});

test("a question answered in the agent's own terminal closes its poll", async () => {
  const w = world("Club");
  await w.board.start();
  await w.ask("1");
  Object.assign(w.run("1"), { status: "working", state: "running", pending: undefined });
  w.run("1").rows = [{ kind: "user_message", text: "1" }];
  await w.tick();
  assert.equal(w.timeline.find("p1").poll.picked, 0);
  assert.equal(w.card("1").column, "working");
});

test("a comment on a fix in review sends it back to work, and is on the pull request", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  await w.board.message("1", "Show the discount too", "Main agent");
  assert.equal(w.card("1").column, "working");
  assert.equal(w.lastHeard("1").content, "Show the discount too");
  assert.deepEqual(w.github.comments, [[101, "**Main agent** asked for a change: Show the discount too"]]);
});

test("a run that is over is handed its key again with every message", async () => {
  const w = world("Cart");
  await w.board.start();
  const [{ mcp_auth: key }] = w.run("1").heard;
  await w.board.message("1", "Mind the rounding", "You");
  assert.equal(w.lastHeard("1").mcp_auth, undefined, "a run at work still has its key");
  await w.handIn("1");
  await w.board.message("1", "One more thing", "You");
  assert.deepEqual(w.lastHeard("1").mcp_auth, key);
});

test("a teammate's post waits while an agent waits for the person", async () => {
  const w = world("Club", "Export");
  await w.board.start();
  await w.ask("1");
  w.timeline.post("2", { text: "@crumb take the first one" });
  await w.tick();
  assert.equal(w.run("1").heard.length, 1);

  await w.board.vote("p1", 1);
  await w.tick();
  assert.match(w.lastHeard("1").content, /\[timeline\] @comma mentioned you in p2: @crumb take the first one/);
});

test("an agent whose fix waits takes its breaks, until everybody is paused", async () => {
  const w = world("Cart");
  await w.board.start();
  await w.handIn("1");
  await w.tick();
  assert.ok(w.lastHeard("1").content.includes(BREAKS[0](w.card("1").who)));

  await w.board.pause();
  assert.equal(w.run("1").pending.kind, "stopped");
  const heard = w.run("1").heard.length;
  Object.assign(w.run("1"), { status: "completed", pending: undefined });
  await w.tick();
  await w.tick();
  assert.equal(w.run("1").heard.length, heard);
  assert.equal(w.card("1").column, "review");
});

test("a cancel that comes while a fix is handed in waits for that, and closes its pull request", async () => {
  const w = world("Cart");
  await w.board.start();
  let arrive;
  w.clone.take = () => new Promise((resolve) => (arrive = () => resolve({ sha: "sha-1" })));
  const handing = w.handIn("1");
  while (!arrive) await new Promise(setImmediate);

  const cancelling = w.board.inTurn(() => w.board.cancel(["1"]));
  await new Promise(setImmediate);
  assert.equal(w.card("1").column, "working");
  arrive();
  await handing;
  assert.equal(await cancelling, "#1 cancelled.");
  assert.equal(w.github.pulls.get(101).state, "closed");
  assert.deepEqual(w.columns(), ["cancelled"]);
});

test("what somebody does to a pull request on GitHub, the board follows", async () => {
  const w = world("Cart", "Export");
  await w.board.start();
  await w.handIn("1");
  await w.handIn("2");
  w.github.set(101, { state: "merged" });
  w.github.set(102, { state: "closed" });
  await w.tick();
  assert.deepEqual(w.columns(), ["done", "cancelled"]);
  assert.match(w.told.at(-1), /The person merged #1/);
});

test("an issue filed while the team works joins the backlog once", async () => {
  const w = world("Cart");
  await w.board.start();
  w.github.labelled.push({ id: "2", title: "Too bright", about: "At night." });
  await w.tick();
  await w.tick();
  assert.deepEqual(w.columns(), ["working", "backlog"]);
  assert.equal(w.told.filter((text) => text.includes("#2 Too bright was just filed")).length, 1);
});

test("a run that fails blocks its ticket, and starting that again gives it a new one", async () => {
  const w = world("Cart");
  await w.board.start();
  const first = w.card("1").run;
  Object.assign(w.run("1"), { status: "failed", error: { message: "no credit left" } });
  await w.tick();
  assert.equal(w.card("1").column, "blocked");
  assert.match(w.card("1").says, /no credit left/);
  await w.board.start(["1"]);
  assert.notEqual(w.card("1").run, first);
});

test("a fix that GitHub is slow to take is tried again, and holds up nobody else", async (t) => {
  t.mock.method(console, "error", () => {});
  const w = world("Cart", "Export");
  await w.board.start();
  const { open } = w.github;
  w.github.open = async ({ branch }) => assert.fail(`no answer for ${branch}`);
  await w.handIn("1");
  assert.equal(w.card("1").column, "working");
  await w.ask("2");
  assert.equal(w.card("2").column, "blocked");

  w.github.open = open;
  await w.tick();
  assert.equal(w.card("1").column, "review");
});

test("more than a page of runs is read whole", async () => {
  const w = world(...Array.from({ length: 130 }, (_, i) => `Bug ${i + 1}`));
  await w.board.start();
  assert.equal((await w.agentrun.runs("board:b1")).size, 130);
  await w.handIn("130");
  assert.equal(w.card("130").column, "review");
});

test("the main agent is one run, and is woken with its keys when its terminal opens again", async () => {
  const agentrun = new FakeAgentRun({});
  const mcpAuth = { backlog: { headers: { authorization: "Bearer lead" } } };
  const lead = new Lead({ agentrun, batch: "b1", mcpAuth });
  assert.equal(await lead.tell("Anybody?"), false);
  const id = await lead.open();
  assert.equal(await lead.open(), id);
  const run = agentrun.runsById.get(id);
  assert.equal(run.heard.length, 1);

  run.status = "completed";
  assert.equal(await lead.open(), id);
  assert.match(run.heard.at(-1).content, /back at your terminal/);
  assert.deepEqual(run.heard.at(-1).mcp_auth, mcpAuth);

  run.status = "failed";
  assert.notEqual(await lead.open(), id);
});

// ---- the timeline

function people() {
  const told = [];
  const timeline = new Timeline({ tell: (id, text) => told.push([id, text]) });
  timeline.join({ id: "8", handle: "slug" });
  timeline.join({ id: "9", handle: "nickel" });
  return { timeline, told };
}

test("a mention and a reply reach whom they name, once", () => {
  const { timeline, told } = people();
  timeline.post("8", { text: "@nickel is $18.5 a price? mail me@nickel.example" });
  timeline.post("9", { text: "@slug it is half of one", replyTo: "p1" });
  assert.deepEqual(told, [
    ["9", "@slug mentioned you in p1: @nickel is $18.5 a price? mail me@nickel.example"],
    ["8", "@nickel replied to your post p1 in p2: @slug it is half of one"],
  ]);
  assert.equal(timeline.find("p1").replies, 1);
  assert.throws(() => timeline.post("8", { text: "@nobody hi" }), /nobody here is @nobody/);
  assert.throws(() => timeline.post("8", { text: "x".repeat(281) }), /280 characters at most/);
});

test("two agents cannot answer each other for ever, but can always answer the person", () => {
  const { timeline } = people();
  for (let i = 0; i < 12; i++) timeline.post("8", { text: "@nickel and another thing" });
  assert.throws(() => timeline.post("8", { text: "@nickel wait" }), /posted enough/);
  timeline.post("you", { text: "@slug go on" });
  assert.equal(timeline.post("8", { text: "@you thanks" }).id, "p14");
});

test("a vote can be changed, and is never for one's own poll", () => {
  const { timeline } = people();
  timeline.ask("8", parseQuestion(QUESTION));
  timeline.vote("9", "p1", 1);
  timeline.vote("9", "p1", 2);
  assert.deepEqual(timeline.find("p1").poll.options.map((option) => option.votes), [[], ["9"]]);
  assert.throws(() => timeline.vote("8", "p1", 1), /your own poll/);
  assert.throws(() => timeline.vote("9", "p1", 3), /options 1 to 2/);
});

test("a post shows a picture or a film from the agent's own files", () => {
  checkPath("media/photo.JPG");
  assert.throws(() => checkPath("../other/photo.jpg"), /in your workspace/);
  assert.throws(() => checkPath("/etc/photo.jpg"), /in your workspace/);
  assert.throws(() => checkPath("notes.svg"), /jpg, png, webp or mp4/);
});

test("a card's steps are what its agent said and ran, and answers of one line", () => {
  const rows = [
    { kind: "text_block", text: "Looking at the cart\nin detail" },
    { kind: "tool_use", tool_name: "bash", tool_input_preview: "cd shop && npm test" },
    { kind: "tool_result", tool_name: "bash", tool_result_preview: "ok\x1b[2J" },
    { kind: "tool_result", tool_name: "bash", tool_result_preview: "one\ntwo" },
    { kind: "tool_use", tool_name: "web_search", summary: "biscuits" },
  ];
  assert.deepEqual(steps(rows), [
    { kind: "say", text: "Looking at the cart" },
    { kind: "run", text: "npm test" },
    { kind: "out", text: "ok [2J" },
  ]);
});

// ---- over HTTP

async function served(t, w) {
  const keys = { view: "view-key", lead: "lead-key" };
  const mediaDir = mkdtempSync(join(tmpdir(), "rex-backlog-media-"));
  const { url, close } = await serve({ ...w, keys, mediaDir });
  t.after(() => {
    close();
    rmSync(mediaDir, { recursive: true });
  });
  return async (path, key, body) => {
    const headers = { authorization: `Bearer ${key}`, connection: "close" };
    const request = { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) };
    const response = await fetch(url + path, request);
    return { status: response.status, ...(await response.json()) };
  };
}

test("each key opens its own part of the board, and a strange one opens nothing", async (t) => {
  const w = world("Cart");
  const ask = await served(t, w);
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await ask("/board", "view-key")).cards[0].title, "Cart");
  assert.equal((await ask("/board", "wrong")).status, 401);
  assert.equal((await ask("/board", "view-k\u00e9y")).status, 401, "as many characters, and more bytes");
  assert.equal((await ask("/board", w.card("1").key)).status, 404);
  assert.equal((await ask("/mcp/backlog", w.card("1").key, list)).status, 403);
  const { result } = await ask("/mcp/backlog", "lead-key", list);
  assert.deepEqual(result.tools.map((tool) => tool.name), [
    "board", "start", "pause", "cancel", "message", "review", "approve",
  ]);
  assert.equal((await ask("/board", "view-key")).cards[0].title, "Cart", "it is still up");
});

test("the main agent runs the board over MCP, and hears why something was refused", async (t) => {
  const w = world("Cart");
  const ask = await served(t, w);
  const call = async (name, args) => {
    const params = { name, arguments: args };
    return (await ask("/mcp/backlog", "lead-key", { jsonrpc: "2.0", id: 1, method: "tools/call", params })).result;
  };
  assert.equal((await call("start", { tickets: ["#1"] })).content[0].text, "#1 in progress.");
  const refused = await call("approve", { ticket: "1", comment: "Fine" });
  assert.deepEqual([refused.isError, refused.content[0].text], [true, "#1 is not in review: it is in progress"]);
});

test("an agent posts as itself, with a picture from its own run", async (t) => {
  const w = world("Cart");
  await w.board.start();
  w.run("1").files["media/mug.png"] = "a mug";
  const ask = await served(t, w);
  const params = { name: "tweet", arguments: { text: "look", file: "media/mug.png" } };
  await ask("/mcp/timeline", w.card("1").key, { jsonrpc: "2.0", id: 1, method: "tools/call", params });
  const { posts } = await ask("/board", "view-key");
  assert.equal(posts[0].by, "1");
  assert.match(posts[0].media.files[0], /\.png$/);
});

test("Pi's pane shows what it does as it goes, and the run that replaces a failed one", POSIX, async (t) => {
  const work = mkdtempSync(join(tmpdir(), "rex-backlog-"));
  const card = { id: "1", title: "Cart", agent: "pi", run: "run-1", who: { name: "Crumb" } };
  const says = (id, text) => ({ id, kind: "text_block", text });
  const rows = [says("a", "The total is wrong"), says("b", "I w"), { id: "u", kind: "usage", summary: "Cost so far" }];
  const answers = {
    "/board": { cards: [card] },
    "/v2/runs/run-1": { status: "working", state: "running" },
    "/v2/runs/run-1/timeline": { rows, has_more: false },
    "/v2/runs/run-2": { status: "working", state: "running" },
    "/v2/runs/run-2/timeline": { rows: [{ id: "a", kind: "tool_use", summary: "Another go" }], has_more: false },
  };
  const server = createServer((request, response) => {
    response.end(JSON.stringify(answers[request.url.split("?")[0]]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(work, "board.json"), JSON.stringify({ url, key: "k", agentrun: { url: `${url}/v2`, token: "t" } }));
  const env = { ...process.env, BACKLOG_WORK: work };
  const pane = spawn(process.execPath, [join(EXAMPLE, "panes/agent.mjs"), "1"], { env });
  t.after(() => {
    pane.kill();
    server.closeAllConnections();
    server.close();
    rmSync(work, { recursive: true, force: true });
  });
  let shown = "";
  for await (const text of pane.stdout) {
    shown += text;
    if (shown.includes("The total is wrong")) card.run = "run-2";
    if (shown.includes("Another go")) break;
  }
  assert.match(shown, /The total is wrong[^]*Another go/);
  assert.doesNotMatch(shown, /I w/, "a sentence is shown once it is whole");
});

test("a view's action that fails says why", async (t) => {
  const w = world("Cart");
  const ask = await served(t, w);
  const said = await ask("/message", "view-key", { ticket: "1", text: "Hello?" });
  assert.deepEqual(said, { status: 400, error: "#1 has no agent at work: it is in the backlog" });
  assert.equal((await ask("/post", "view-key", { text: "Hello" })).said, "Posted.");
  assert.equal((await ask("/pull/1", "view-key")).state, "none");
});

// ---- git and GitHub, with a stand-in for `gh` and a repository on this disk for github.com's

/** Puts a `gh` first on the path that answers from `answers`, by its first two words, and logs its calls. */
function fakeGitHub(t, answers) {
  const home = mkdtempSync(join(tmpdir(), "rex-backlog-"));
  const before = { ...process.env };
  t.after(() => {
    process.env = before;
    rmSync(home, { recursive: true, force: true });
  });
  writeFileSync(join(home, "answers.json"), JSON.stringify(answers));
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(home, "calls"))}, JSON.stringify(args) + "\\n");
const answer = require(${JSON.stringify(join(home, "answers.json"))})[args.slice(0, 2).join(" ")];
if (answer === undefined) process.exit(1);
console.log(typeof answer === "string" ? answer : JSON.stringify(answer));
`;
  mkdirSync(join(home, "bin"));
  writeFileSync(join(home, "bin/gh"), script, { mode: 0o755 });
  Object.assign(process.env, {
    PATH: join(home, "bin") + delimiter + process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.file://${home}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com",
  });
  const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  return { home, calls };
}

const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: "pipe" }).trim();

function commit(dir, files, message) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) {
      rmSync(join(dir, path));
      continue;
    }
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  git(dir, "add", "--all");
  git(dir, "commit", "-q", "--allow-empty", "-m", message);
}

/** A repository with one commit, and a function that bundles what an agent committed on top of it. */
function repository(home, name, files = {}) {
  const remote = join(home, `${name}.git`);
  const start = join(home, "start");
  execFileSync("git", ["init", "-q", "-b", "main", start]);
  commit(start, { "cart.mjs": "export const total = 1;\n", ...files }, "The shop");
  execFileSync("git", ["clone", "-q", "--bare", start, remote]);
  let count = 0;
  const bundle = (files) => {
    const dir = join(home, `agent-${count++}`);
    execFileSync("git", ["clone", "-q", start, dir]);
    commit(dir, files, "Fix it");
    git(dir, "bundle", "create", "-q", join(home, "fix.bundle"), "HEAD");
    return readFileSync(join(home, "fix.bundle"));
  };
  return { remote, bundle };
}

test("a bundle becomes a branch on GitHub, and nothing of it is checked out here", POSIX, async (t) => {
  const { home } = fakeGitHub(t, {});
  const { remote, bundle } = repository(home, "you/shop");
  const clone = new Clone("you/shop", join(home, "clone.git"));
  await clone.open();
  const { sha } = await clone.take("crumb/issue-1", bundle({ "cart.mjs": "export const total = 3;\n" }));
  await clone.push("crumb/issue-1");
  assert.equal(git(remote, "rev-parse", "crumb/issue-1"), sha);
  assert.equal(git(remote, "log", "--format=%s", "main"), "The shop");
  assert.equal(existsSync(join(home, "clone.git/cart.mjs")), false);
});

test("a bundle with no commits, nothing new, or a change to the checks is refused", POSIX, async (t) => {
  const { home } = fakeGitHub(t, {});
  const workflow = "on: pull_request\n";
  const { bundle } = repository(home, "you/shop", { ".github/workflows/test.yml": workflow });
  const clone = new Clone("you/shop", join(home, "clone.git"));
  await clone.open();
  const refused = async (handed) => (await clone.take("crumb/issue-1", handed)).refused;
  assert.match(await refused(Buffer.from("hello")), /no commits git can read/);
  assert.match(await refused(bundle({})), /nothing is committed/);
  const checks = bundle({ ".github/workflows/test.yml": "on: push\n" });
  assert.match(await refused(checks), /\.github is not part of a ticket/);
  const moved = bundle({ ".github/workflows/test.yml": null, "old.yml": workflow });
  assert.match(await refused(moved), /\.github is not part of a ticket/);

  const stranger = join(home, "stranger");
  execFileSync("git", ["init", "-q", stranger]);
  commit(stranger, { "a.txt": "a" }, "Unrelated");
  git(stranger, "bundle", "create", "-q", join(home, "other.bundle"), "HEAD");
  assert.match(await refused(readFileSync(join(home, "other.bundle"))), /do not start from main/);
});

test("a branch catches up with main, or says that it conflicts", POSIX, async (t) => {
  const { home } = fakeGitHub(t, {});
  const { remote, bundle } = repository(home, "you/shop");
  const clone = new Clone("you/shop", join(home, "clone.git"));
  await clone.open();
  const { sha } = await clone.take("crumb/issue-1", bundle({ "cart.mjs": "export const total = 3;\n" }));
  assert.equal(await clone.catchUp("crumb/issue-1"), sha, "main has not moved");

  const other = join(home, "other");
  execFileSync("git", ["clone", "-q", remote, other]);
  commit(other, { "club.mjs": "" }, "Another fix");
  git(other, "push", "-q", "origin", "main");
  const caught = await clone.catchUp("crumb/issue-1");
  assert.deepEqual(git(clone.dir, "ls-tree", "--name-only", caught).split("\n"), ["cart.mjs", "club.mjs"]);
  assert.equal(git(clone.dir, "rev-parse", "crumb/issue-1"), caught);

  commit(other, { "cart.mjs": "export const total = 2;\n" }, "The same line");
  git(other, "push", "-q", "origin", "main");
  assert.equal(await clone.catchUp("crumb/issue-1"), undefined);
});

test("a pull request is read with its checks, its commits and its diff", POSIX, async (t) => {
  const run = { name: "test", workflowName: "Tests", status: "COMPLETED", detailsUrl: "u" };
  const passed = { conclusion: "SUCCESS", startedAt: "2026-01-01T00:05:00Z", completedAt: "2026-01-01T00:05:21Z" };
  const failed = { conclusion: "FAILURE", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:00:09Z" };
  const { calls } = fakeGitHub(t, {
    "pr list": [{ number: 12 }],
    "pr view": {
      url: "https://github.com/you/shop/pull/12", title: "Cart", body: "Adds up.<!-- app -->", state: "OPEN",
      mergeable: "MERGEABLE", createdAt: "2026-01-01T00:00:00Z", headRefOid: "abc", headRefName: "crumb/issue-1",
      baseRefName: "main", commits: [{ oid: "abcdef0123", messageHeadline: "Fix it" }], comments: [],
      statusCheckRollup: [{ ...run, ...passed }, { ...run, ...failed }],
    },
    "pr diff": "diff --git a/cart.mjs b/cart.mjs\n--- a/cart.mjs\n+++ b/cart.mjs\n@@ -1 +1 @@\n-1\n+3\n",
    "pr merge": "",
  });
  const github = new GitHub("you/shop");
  assert.equal(await github.open({ branch: "crumb/issue-1", title: "Cart", body: "" }), 12, "it has one already");
  const pull = await github.pull(12);
  assert.deepEqual([pull.body, pull.state, pull.conflicts, pull.verdict], ["Adds up.", "open", false, "pass"]);
  assert.deepEqual(pull.checks, [{ name: "test", workflow: "Tests", url: "u", state: "pass", seconds: 21 }], "the latest counts");
  assert.deepEqual(pull.commits, [{ sha: "abcdef0", title: "Fix it" }]);
  assert.deepEqual(pull.files, [{ path: "cart.mjs", plus: 1, minus: 1, patch: "@@ -1 +1 @@\n-1\n+3" }]);
  await github.merge(pull);
  assert.match(calls().at(-1).join(" "), /^pr merge 12 --merge --match-head-commit abc /);
});

test("a program that hangs is stopped", async () => {
  const hang = ["-e", "setInterval(() => {}, 1000)"];
  await assert.rejects(exec(process.execPath, hang, { timeout: 200 }), /took too long/);
});

test("a diff's files keep their names, and checks are one word", () => {
  const diff = `diff --git a/old.mjs b/old.mjs
deleted file mode 100644
--- a/old.mjs
+++ /dev/null
@@ -1 +0,0 @@
---x
diff --git a/logo.png b/logo.png
Binary files a/logo.png and b/logo.png differ
`;
  const files = parseDiff(diff).map(({ path, plus, minus }) => [path, plus, minus]);
  assert.deepEqual(files, [["old.mjs", 0, 1], ["logo.png", 0, 0]]);
  const of = (...states) => verdict(states.map((state) => ({ state, workflow: "Tests" })));
  assert.equal(of(), "none");
  assert.equal(of("pass", "running"), "running");
  assert.equal(of("running", "fail"), "fail");
  assert.equal(of("pass"), "pass");

  const status = (state) => readChecks([{ context: "deploy", state, startedAt: "2026-01-01T00:00:00Z" }]);
  assert.equal(verdict(status("ERROR")), "fail", "another service's check counts");
  assert.equal(verdict(status("PENDING")), "none");
  assert.equal(verdict(status("SUCCESS")), "none", "and does not stand in for the repository's own");
});

test("seeding fills an empty repository, starts the shop over, and leaves any other alone", POSIX, (t) => {
  const { home, calls } = fakeGitHub(t, {
    "repo view": "", "label create": "", "issue create": "filed", "issue close": "", "pr close": "",
    "issue list": [{ number: 3 }],
    "pr list": [{ number: 70, headRefName: "crumb2/issue-10-0a1b2c3d" }, { number: 71, headRefName: "mine/issue-10-by-hand" }],
  });
  const remote = (name) => join(home, `you/${name}.git`);
  for (const name of ["shop", "other"]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote(name)]);
  const seed = (repo) => spawnSync(process.execPath, [join(EXAMPLE, "seed.mjs"), repo], { encoding: "utf8" });
  const log = (name) => git(remote(name), "log", "--format=%s", "main").split("\n");
  const push = (name, files, message) => {
    const dir = mkdtempSync(join(home, "room-"));
    execFileSync("git", ["clone", "-q", remote(name), dir], { stdio: "pipe" });
    commit(dir, files, message);
    git(dir, "push", "-q", "origin", "HEAD:main");
  };

  const first = seed("you/shop");
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(calls().filter((args) => args[1] === "close").map((args) => args[2]), ["70", "3"]);
  assert.equal(calls().filter((args) => args[1] === "create" && args[0] === "issue").length, 9);
  push("shop", { "src/fix.mjs": "" }, "A fix");
  assert.equal(seed("you/shop").status, 0);
  assert.deepEqual(log("shop"), ["Start the shop over", "A fix", "The Mug Shop"]);

  push("other", { "package.json": '{ "name": "mug-shop" }' }, "Mine");
  const before = calls().length;
  const refused = seed("you/other");
  assert.match(refused.stderr, /has something else in it/);
  assert.deepEqual([refused.status, log("other"), calls().length], [1, ["Mine"], before + 1]);
});

// ---- the shop, the team, and the timeline's screen

test("the shop's own tests pass with its bugs in, and everybody on the team has a face", () => {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const options = { cwd: join(EXAMPLE, "shop"), env, encoding: "utf8", shell: process.platform === "win32" };
  const { status, stdout } = spawnSync("npm", ["test"], options);
  assert.equal(status, 0, stdout);
  const team = JSON.parse(readFileSync(join(EXAMPLE, "team.json"), "utf8"));
  assert.deepEqual(team.map((one) => `${one.handle}.jpg`).sort(), readdirSync(join(EXAMPLE, "faces")).sort());
});

const installed = existsSync(join(EXAMPLE, "node_modules/@napi-rs/canvas"));
const CANVAS = { skip: !installed && "npm install in examples/rex-backlog first" };

test("the screen sends a tile once, and what is under the pointer moves with it", CANVAS, async () => {
  const { Screen } = await import("./rex-backlog/feed/screen.mjs");
  const sent = [];
  const screen = new Screen({}, { columns: 40, rows: 10, write: (text) => sent.push(text) });
  screen.cell = { w: 10, h: 20 };
  const draw = (_, hit) => {
    hit(0, 0, 100, 60, "open", "8");
    hit(0, 40, 50, 20, "like", "8");
  };
  const show = (y, look = "a") => {
    sent.length = 0;
    screen.frame([{ key: "t", x: 20, y, w: 100, h: 60, z: 1, look, draw }]);
    return { drawn: /a=t/.test(sent[0]), placed: /a=p/.test(sent[0]) };
  };

  assert.deepEqual(show(40), { drawn: true, placed: true });
  assert.deepEqual(screen.under({ x: 35, y: 50 }), { tile: "t", what: "open", id: "8" });
  assert.equal(screen.under({ x: 35, y: 90 }).what, "like");
  assert.equal(screen.under({ x: 305, y: 90 }).what, undefined);

  assert.deepEqual(show(-25), { drawn: false, placed: true }, "scrolling moves the image it has");
  assert.equal(screen.under({ x: 35, y: 30 }).what, "like");
  show(-25);
  assert.equal(sent.length, 0, "the same frame sends nothing");
  assert.deepEqual(show(-25, "b"), { drawn: true, placed: true });

  const heard = [];
  screen.hear("\x1b[<0;5;6M\x1b[<0;5;6m\x1b[<65;1;1Mj", (event) => heard.push(event.kind));
  assert.deepEqual(heard, ["press", "wheel", "key"]);
  const pasted = [];
  for (const part of ["\x1b[200~one ", "two\x1b[201~"]) screen.hear(part, (event) => pasted.push(event.text));
  assert.deepEqual(pasted, ["one two"]);
});
