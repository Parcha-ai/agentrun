import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, merge, openShop, prompt, propose } from "./rex-backlog/backlog.mjs";
import { Board, mcp, tools } from "./rex-backlog/board.mjs";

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
function world(t, fix = right) {
  const shop = shopCopy(t), runs = new Map(), calls = [], told = [];
  let clock = 0;
  const api = async (method, path, body) => {
    if (path.startsWith("/runs?")) return { runs: [...runs.values()].map((run) => ({ ...run })) };
    if (path.endsWith("/timeline")) return { rows: [{ kind: "text_block", text: "Reading the file" }] };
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
  const board = new Board({ tickets: two, shop, batch: "b", api, fix: async () => fix, tell: async (text) => told.push(text), now: () => (clock += 10_000) });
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
  w.board.approve("8");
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
