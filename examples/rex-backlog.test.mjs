import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, merge, openShop, prompt, propose } from "./rex-backlog/backlog.mjs";
import { Board, mcp, spoken, steps, tools } from "./rex-backlog/board.mjs";
import { openGitHub } from "./rex-backlog/github.mjs";

const at = new URL("./rex-backlog/", import.meta.url);
const tickets = JSON.parse(readFileSync(new URL("tickets.json", at), "utf8"));
const shopCopy = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  openShop(fileURLToPath(new URL("shop", at)), join(dir, "shop"));
  return join(dir, "shop");
};

test("every ticket is a real bug: its check fails, for the reason it states", (t) => {
  const shop = shopCopy(t);
  assert.equal(tickets.length, 9);
  for (const { file } of tickets) {
    const { ok, line } = check(shop, file);
    assert.equal(ok, false, file);
    assert.doesNotMatch(line, /did not finish|ERR_|SyntaxError/, `${file}: ${line}`);
  }
});

const slug = { id: "8", title: "Broken product links", agent: "codex", file: "slug" };
const right = 'export const slug = (name) => name.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");\n';
const source = (shop, file = "slug") => readFileSync(join(shop, `src/${file}.mjs`), "utf8");

test("a right fix waits on its own branch, and the shop has it once it is merged", (t) => {
  const shop = shopCopy(t), before = source(shop);
  const { ok, line, diff } = propose(shop, slug, right);
  assert.equal(ok, true);
  assert.match(line, /check passes/);
  assert.match(diff, /normalize/);
  assert.equal(source(shop), before);
  merge(shop, slug);
  assert.equal(source(shop), right);
});

test("a wrong fix is not proposed, and the shop keeps what it had", (t) => {
  const shop = shopCopy(t), before = source(shop);
  const result = propose(shop, slug, 'export const slug = () => "x";\n');
  assert.equal(result.ok, false);
  assert.match(result.line, /one dash between words/);
  assert.equal(source(shop), before);
});

test("a fix cannot write files or start programs while it is checked", (t) => {
  const shop = shopCopy(t);
  assert.equal(propose(shop, slug, 'import { writeFileSync } from "node:fs"; writeFileSync(new URL("../owned", import.meta.url), "x"); export const slug = () => "x";').ok, false);
  assert.throws(() => readFileSync(join(shop, "owned")));
  assert.equal(propose(shop, slug, 'import { execSync } from "node:child_process"; execSync("true"); export const slug = () => "x";').ok, false);
});

test("a ticket's prompt names its file, its check and its question", () => {
  const ask = tickets.find((t) => t.ask);
  assert.match(prompt(ask), /inputs\/shop\/src\/plans\.mjs/);
  assert.match(prompt(ask), /ask_person/);
});

/** A board over an AgentRun that is only its runs: the test sets each run's state, and the calls move it as the server would. */
function world(t, fix = right, github) {
  const shop = shopCopy(t), runs = new Map(), calls = [], told = [];
  let clock = 0;
  const api = async (method, path, body) => {
    if (path.startsWith("/runs?")) return { runs: [...runs.values()].map((run) => ({ ...run })) };
    if (path.endsWith("/timeline")) return { rows: [{ kind: "text_block", text: "Reading the file" }] };
    if (path.endsWith("/usage")) return { lines: [{ meter: "tokens", model: "gpt-6.2-astra" }] };
    const [, , id, action] = path.split("/");
    calls.push([method, path, body?.content]);
    if (action === "runs") {
      const run = { run_id: `run-${body.labels.ticket}`, status: "working", state: "running" };
      runs.set(run.run_id, run);
      return run;
    }
    Object.assign(runs.get(id), { stop: { status: "input_required", state: "idle", pending: { kind: "stopped" } }, cancel: { status: "cancelled" }, messages: { status: "working", state: "running", pending: undefined } }[action]);
    return {};
  };
  const two = [slug, { ...slug, id: "9" }].map((c) => ({ ...c, body: {} }));
  const board = new Board({ tickets: two, shop, batch: "b", api, github, fix: async () => fix, tell: async (text) => told.push(text), now: () => (clock += 10_000) });
  return { board, runs, calls, told, shop, columns: () => board.view().cards.map((c) => c.column) };
}

test("start gives each ticket one run; pause stops them, and a start after it carries the same runs on", async (t) => {
  const w = world(t);
  assert.deepEqual(w.columns(), ["backlog", "backlog"]);
  w.board.start();
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["working", "working"]);
  w.board.pause();
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["backlog", "backlog"]);
  assert.deepEqual(w.calls.filter(([, p]) => p.endsWith("/stop")).length, 2);
  w.board.start();
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["working", "working"]);
  assert.equal(w.calls.filter(([, p]) => p.startsWith("/agents/")).length, 2);
});

test("a finished run is reviewed, then merged; cancel ends the rest and leaves what was merged", async (t) => {
  const w = world(t);
  w.board.start();
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["review", "working"]);
  assert.match(w.told.join(), /#8 .* is ready for review/);
  assert.match(w.board.review("8"), /What the ticket asks for[\s\S]*The fix:[\s\S]*normalize/);
  await w.board.approve("8");
  assert.equal(source(w.shop), right);
  w.board.cancel();
  await w.board.tick();
  assert.deepEqual(w.columns(), ["done", "cancelled"]);
  assert.equal(w.runs.get("run-9").status, "cancelled");
});

test("what waited on the main agent before a pause is told to it again after", async (t) => {
  const w = world(t);
  w.board.start();
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  Object.assign(w.runs.get("run-9"), { status: "input_required", pending: { kind: "question", question: "Which one?", asked_at: "1" } });
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["review", "blocked"]);
  w.board.pause();
  await w.board.tick();
  w.told.length = 0;
  w.board.start();
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["review", "blocked"]);
  assert.match(w.told.join(), /#8 .* is ready for review/);
  assert.match(w.told.join(), /#9 .* asks the person: Which one\?/);
});

test("a card shows its issue, its agent's last steps, and the model that answered", async (t) => {
  const { board } = world(t);
  board.start(["8"]);
  await board.tick(); await board.tick();
  const [card, idle] = board.view().cards;
  assert.equal(card.model, "gpt-6.2-astra");
  assert.deepEqual(card.feed, [{ kind: "say", text: "Reading the file" }]);
  assert.equal(card.column, "working");
  assert.equal(idle.run, undefined);
});

test("an agent's steps are what it said and ran, and one-line answers", () => {
  assert.deepEqual(steps([
    { kind: "user_message", text: "the ticket" },
    { kind: "text_block", text: "Reading\nmore" },
    { kind: "tool_use", tool_name: "bash", tool_input_preview: "cat inputs/shop/src/slug.mjs" },
    { kind: "tool_result", tool_name: "bash", tool_result_preview: "line one\nline two" },
    { kind: "tool_result", tool_name: "bash", tool_result_preview: "PASS\n" },
    { kind: "tool_use", tool_name: "ask_person", summary: "asks" },
    { kind: "final_answer", text: "Fixed." },
  ]), [{ kind: "say", text: "Reading" }, { kind: "run", text: "cat src/slug.mjs" }, { kind: "out", text: "PASS" }, { kind: "say", text: "Fixed." }]);
});

test("the main agent hears what the person answers on a card", async (t) => {
  const w = world(t);
  w.board.start(["9"]);
  await w.board.tick();
  Object.assign(w.runs.get("run-9"), { status: "input_required", pending: { kind: "question", question: "Which one?", asked_at: "1" } });
  await w.board.tick(); await w.board.tick();
  await w.board.answer("9", "The first");
  await w.board.tick();
  assert.deepEqual(w.calls.filter(([, p]) => p === "/runs/run-9/messages").map((c) => c[2]), ["The first"]);
  assert.match(w.told.join("\n"), /The person told #9 on its card: The first/);
});

test("a card whose fix is slow to arrive does not hold the others up", async (t) => {
  const w = world(t);
  w.board.start();
  await w.board.tick();
  let arrive;
  w.board.fix = () => new Promise((r) => (arrive = r));
  w.runs.get("run-8").status = "completed";
  const slow = w.board.tick();
  await new Promise((r) => setImmediate(r));
  Object.assign(w.runs.get("run-9"), { status: "input_required", pending: { kind: "question", question: "Which one?", asked_at: "1" } });
  await w.board.tick();
  assert.deepEqual(w.columns(), ["working", "blocked"]);
  assert.match(w.told.join(), /Which one\?/);
  arrive(right);
  await slow;
  assert.deepEqual(w.columns(), ["review", "blocked"]);
});

test("a fix that keeps failing its check goes back twice, then the ticket is blocked", async (t) => {
  const w = world(t, 'export const slug = () => "x";\n');
  w.board.start(["8"]);
  await w.board.tick();
  for (let i = 0; i < 3; i++) { w.runs.get("run-8").status = "completed"; await w.board.tick(); }
  assert.deepEqual(w.columns(), ["blocked", "backlog"]);
  assert.equal(w.calls.filter(([, p]) => p.endsWith("/messages")).length, 2);
});

test("the main agent's tools answer over MCP, and a refused one says why", async (t) => {
  const { board } = world(t);
  const listed = await mcp(board, { id: 1, method: "tools/list" });
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), Object.keys(tools));
  const call = (name, args) => mcp(board, { id: 2, method: "tools/call", params: { name, arguments: args } });
  assert.equal((await call("start", {})).result.content[0].text, "#8, #9 in progress.");
  const refused = await call("approve", { ticket: "8" });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /not in review/);
  assert.equal((await call("toString", {})).error.code, -32601);
});

test("a view gets what an agent last said whole, and when", async (t) => {
  assert.equal(spoken([{ kind: "text_block", text: "First.\n\nThen \u001b[31mred" }, { kind: "tool_use", text: "x" }]), "First.\n\nThen  [31mred");
  assert.equal(spoken([{ kind: "tool_use" }]), undefined);
  const w = world(t);
  w.board.start();
  await w.board.tick(); await w.board.tick();
  const [card] = w.board.view().cards, at = card.said_at;
  assert.equal(card.words, "Reading the file");
  assert.ok(at > 0);
  await w.board.tick();
  assert.equal(w.board.view().cards[0].said_at, at, "the same words again are not news");
});

/** A GitHub that is only its pull requests. */
const pulls = (over = {}) => { const opened = [], merged = []; return { opened, merged, repo: "you/shop", open: async (card) => { opened.push(card.id); return { number: 7, url: "u" }; }, merge: async (card) => { merged.push(card.pr.number); }, ...over }; };

test("with a GitHub repository, a fix in review has a pull request, and merging it merges that first", async (t) => {
  const github = pulls(), w = world(t, right, github);
  w.board.start();
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.board.view().cards[0].pr, { number: 7, url: "u" });
  const both = await Promise.allSettled([w.board.approve("8", "You"), w.board.approve("8")]);
  assert.deepEqual(both.map((r) => r.status), ["fulfilled", "rejected"]);
  assert.deepEqual([github.opened, github.merged], [["8"], [7]]);
  assert.equal(source(w.shop), right);
  assert.equal(w.board.view().cards[0].by, "You");
  await w.board.tick();
  assert.match(w.told.join(), /The person merged #8/);
});

test("a merge GitHub refuses leaves the fix in review, and the shop as it was", async (t) => {
  const w = world(t, right, pulls({ merge: async () => { throw new Error("not mergeable"); } })), before = source(w.shop);
  w.board.start();
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick(); await w.board.tick();
  await assert.rejects(w.board.approve("8"), /not mergeable/);
  assert.deepEqual([w.columns()[0], source(w.shop)], ["review", before]);
});

test("a pull request that does not open keeps its card out of review, and is tried again", async (t) => {
  let down = true;
  const w = world(t, right, pulls({ open: async () => { if (down) throw new Error("GitHub is down"); return { number: 8, url: "u" }; } }));
  w.board.start();
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick();
  assert.equal(w.columns()[0], "working");
  down = false;
  for (let i = 0; i < 5; i++) await w.board.tick();
  assert.equal(w.columns()[0], "review");
});

test("pull requests go to branches of this start alone, and one ticket keeps one", { skip: process.platform === "win32" }, async (t) => {
  const shop = shopCopy(t), bin = mkdtempSync(join(tmpdir(), "rex-backlog-bin-")), log = join(bin, "log"), path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); });
  for (const [name, answer] of [["git", ""], ["gh", '{"number":12,"html_url":"https://github.com/you/shop/pull/12"}']]) {
    writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s ' ${name} "$@" >> '${log}'\necho >> '${log}'\nprintf '%s' '${answer}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  process.env.PATH = bin + delimiter + path;
  await assert.rejects(openGitHub(shop, "you/shop/x", "b1"), /OWNER\/REPOSITORY/);
  const github = await openGitHub(shop, "you/shop", "b1"), card = { ...slug, about: "Links break." };
  card.pr = await github.open(card);
  assert.deepEqual(card.pr, { number: 12, url: "https://github.com/you/shop/pull/12" });
  await github.open(card);
  await github.merge(card);
  const lines = readFileSync(log, "utf8").trim().split("\n");
  assert.deepEqual(lines.filter((l) => l.startsWith("git ")).map((l) => l.trim().split(" ").pop()), ["main:refs/heads/backlog/b1", "ticket-8:refs/heads/backlog/b1-ticket-8", "ticket-8:refs/heads/backlog/b1-ticket-8"]);
  assert.deepEqual(lines.filter((l) => l.startsWith("gh ")).map((l) => /-X (\S+ \S+)/.exec(l)[1]), ["POST repos/you/shop/pulls", "PUT repos/you/shop/pulls/12/merge"]);
});

// The timeline draws with packages of its own: `npm install` in examples/rex-backlog, then this runs too.
test("the timeline's screen sends a tile once, moves it for free, and knows what is under the pointer", { skip: !existsSync(new URL("node_modules/@napi-rs/canvas", at)) && "npm install in examples/rex-backlog first" }, async () => {
  const { Screen } = await import("./rex-backlog/pixels.mjs");
  const sent = [], screen = Object.assign(new Screen({}, { columns: 40, rows: 10, write: (s) => sent.push(s) }), { cell: { w: 10, h: 20 } });
  let drawn = 0;
  const tile = (y, look = "a") => [{ key: "t", x: 20, y, w: 100, h: 60, look, draw: (ctx, hit) => { drawn++; hit(0, 0, 100, 60, "open", "8"); hit(0, 40, 50, 20, "like", "8"); } }];
  screen.frame(tile(40));
  assert.deepEqual(screen.under(3, 2), { tile: "t", x: 0, y: 0, w: 100, h: 60, what: "open", id: "8" });
  assert.equal(screen.under(3, 4).what, "like");
  assert.equal(screen.under(30, 4).what, undefined);
  screen.frame(tile(40));
  assert.equal(sent.length, 1, "the same frame sends nothing");
  screen.frame(tile(-25));
  assert.deepEqual([drawn, /a=t/.test(sent[1]), /a=p/.test(sent[1])], [1, false, true]);
  assert.equal(screen.under(3, 1).what, "like", "what is under the pointer moved with it");
  screen.frame(tile(-25, "b"));
  assert.equal(drawn, 2);
  screen.frame([]);
  assert.equal(screen.under(3, 1).what, undefined);
  const heard = [];
  screen.hear("\x1b[<0;5;6M\x1b[<0;5;6m\x1b[<65;1;1M\x1b[<35;2;2Mj", (e) => heard.push(e));
  assert.deepEqual(heard, [{ kind: "press", x: 4, y: 5 }, { kind: "wheel", by: 1, x: 0, y: 0 }, { kind: "move", x: 1, y: 1 }, { kind: "key", key: "j" }]);
});
