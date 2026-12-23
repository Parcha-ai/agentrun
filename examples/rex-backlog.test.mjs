import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { check, conflicts, git, merge, moved, openShop, pack, prompt, propose } from "./rex-backlog/backlog.mjs";
import { Board, keep, mcp, once, plainPath, spoken, steps, tools } from "./rex-backlog/board.mjs";
import { openGitHub } from "./rex-backlog/github.mjs";
import { MOST, persona, social, Timeline } from "./rex-backlog/timeline.mjs";

const at = new URL("./rex-backlog/", import.meta.url);
const tickets = JSON.parse(readFileSync(new URL("tickets.json", at), "utf8"));
const shopCopy = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  openShop(fileURLToPath(new URL("shop", at)), join(dir, "shop"));
  return join(dir, "shop");
};

test("the shop's own tests pass before anybody touches it, and every ticket says who takes it", async (t) => {
  assert.equal((await check(shopCopy(t))).ok, true);
  assert.equal(tickets.length, 9);
  for (const { title, about, agent } of tickets) assert.ok(title && about && ["claude", "codex", "pi"].includes(agent), title);
});

const slug = { id: "8", title: "Broken product links", about: "Links break.", agent: "codex", branch: "slug/issue-8", who: { name: "Slug", handle: "slug" } };
const money = { ...slug, id: "9", title: "Prices show as $18.5", branch: "nickel/issue-9", who: { name: "Nickel", handle: "nickel" } };
const RIGHT = { "src/slugs.mjs": "export const dash = (name) => name.toLowerCase();\n", "test/slugs.test.mjs": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { dash } from "../src/slugs.mjs";\ntest("one dash", () => assert.equal(dash("A"), "a"));\n' };
const WRONG = { "test/wrong.test.mjs": 'import { test } from "node:test";\ntest("one dash between words", () => { throw new Error("no"); });\n' };
/** What an agent hands in: a clone of the shop with these files committed, as a bundle. */
const hand = (shop, files) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-agent-")), room = join(dir, "shop");
  try {
    writeFileSync(join(dir, "shop.bundle"), pack(shop));
    git(dir, "clone", "-q", join(dir, "shop.bundle"), room);
    for (const [path, text] of Object.entries(files)) { mkdirSync(dirname(join(room, path)), { recursive: true }); writeFileSync(join(room, path), text); }
    git(room, "add", "-A");
    git(room, "commit", "-q", "--allow-empty", "-m", "Fix it");
    git(room, "bundle", "create", "-q", join(dir, "fix.bundle"), "HEAD");
    return readFileSync(join(dir, "fix.bundle"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const has = (shop, path) => existsSync(join(shop, path));

test("a right fix waits on its own branch, and the shop has it once it is merged", async (t) => {
  const shop = shopCopy(t);
  const { ok, line, files, commits } = await propose(shop, slug, hand(shop, RIGHT));
  assert.equal(ok, true, line);
  assert.match(line, /tests pass/);
  assert.deepEqual([files.map((f) => f.path), commits.map((c) => c.title)], [Object.keys(RIGHT), ["Fix it"]]);
  assert.match(files[0].patch, /^@@[^]*\+export const dash/);
  assert.equal(has(shop, "src/slugs.mjs"), false);
  merge(shop, slug);
  assert.equal(has(shop, "src/slugs.mjs"), true);
});

test("a fix that is wrong, empty, no bundle or edits the project's checks is not proposed", async (t) => {
  const shop = shopCopy(t), line = async (bundle) => { const said = await propose(shop, slug, bundle); assert.equal(said.ok, false); return said.line; };
  assert.match(await line(hand(shop, WRONG)), /1 failing: one dash between words/);
  assert.match(await line(hand(shop, {})), /nothing is committed/);
  assert.match(await line(Buffer.from("hello")), /no commits git can read/);
  assert.match(await line(hand(shop, { ...RIGHT, ".github/workflows/test.yml": "on: push\n" })), /\.github.* is not part of a ticket/);
  assert.match(await line(hand(shop, { ...RIGHT, "test/shop.test.mjs": 'import { test } from "node:test";\ntest("fine", () => {});\n' })), /test\/shop\.test\.mjs is one of the shop's own tests/);
  assert.equal(has(shop, "src/slugs.mjs"), false);
});

test("a teammate's test may change with the code it is about; the shop's own may not", async (t) => {
  const shop = shopCopy(t);
  assert.equal((await propose(shop, slug, hand(shop, RIGHT))).ok, true);
  merge(shop, slug);
  assert.equal((await propose(shop, money, hand(shop, { "test/slugs.test.mjs": `${RIGHT["test/slugs.test.mjs"]}// and more\n` }))).ok, true);
});

test("a fix cannot write files or start programs while it is tested", async (t) => {
  const shop = shopCopy(t), owned = join(shop, "..", "owned");
  const tries = (body) => ({ "test/x.test.mjs": `import { test } from "node:test";\nimport { writeFileSync } from "node:fs";\nimport { execSync } from "node:child_process";\ntest("x", () => { ${body} });\n` });
  assert.equal((await propose(shop, slug, hand(shop, tries(`writeFileSync(${JSON.stringify(owned)}, "x")`)))).ok, false);
  assert.equal((await propose(shop, slug, hand(shop, tries(`execSync(${JSON.stringify(`touch '${owned}'`)})`)))).ok, false);
  assert.equal(existsSync(owned), false);
});

test("a fix that main has moved under is told which files, and what changed in them", async (t) => {
  const shop = shopCopy(t), mine = hand(shop, { "README.md": "mine\n" }), theirs = hand(shop, { "README.md": "theirs\n" });
  assert.equal((await propose(shop, slug, theirs)).ok, true);
  merge(shop, slug);
  const { ok, conflict } = await propose(shop, money, mine);
  assert.deepEqual([ok, conflict, conflicts(shop, money)], [false, ["README.md"], ["README.md"]]);
  assert.match(moved(shop, money, conflict), /README\.md[^]*\+theirs/);
  assert.match(moved(shop, money, conflict, "you/shop"), /git pull -q --no-rebase origin main/);
});

test("without GitHub, a fix joined by hand is taken with main's other changes, however often main moves", async (t) => {
  const shop = shopCopy(t), read = (path) => readFileSync(join(shop, path), "utf8");
  const w = { shop, github: undefined, message: async () => {} }, back = (said) => Board.prototype.back.call(w, card, said), card = { ...money };
  // The agent works in the clone it had at its start: it never has main's new commits.
  const old = join(shop, "..", "old"); openShop(fileURLToPath(new URL("shop", at)), old); git(old, "fetch", "-q", shop, "main"); git(old, "reset", "-q", "--hard", "FETCH_HEAD");
  const mine = (text) => hand(old, { "README.md": text });
  for (const [id, text] of [["1", "one\n"], ["2", "one\ntwo\n"]]) {
    const one = { ...slug, id };
    assert.equal((await propose(shop, one, hand(shop, { "README.md": text, [`src/${id}.mjs`]: "export {};\n" }))).ok, true);
    merge(shop, one);
    const said = await propose(shop, card, mine(id === "1" ? "mine\n" : "one\nmine\n"));
    assert.deepEqual(said.conflict, ["README.md"]);
    await back(said);
    const joined = await propose(shop, card, mine(`${text}mine\n`));
    assert.equal(joined.ok, true, joined.line);
    assert.deepEqual(joined.files.map((f) => [f.path, f.plus, f.minus]), [["README.md", 1, 0]]);
  }
  merge(shop, card);
  assert.deepEqual([read("README.md"), has(shop, "src/1.mjs"), has(shop, "src/2.mjs")], ["one\ntwo\nmine\n", true, true]);
});

test("a ticket's prompt says where the code is, whose commits they are, and how to hand them in", () => {
  assert.match(prompt(slug), /git clone -q inputs\/shop\.bundle[^]*-b slug\/issue-8[^]*user\.name "Slug"[^]*ask_person/);
  assert.match(prompt(slug, "you/shop"), /git clone -q https:\/\/github\.com\/you\/shop\.git[^]*git bundle create -q \/workspace\/fix\.bundle HEAD/);
});

/** A board over an AgentRun that is only its runs: the test sets each run's state, and the calls move it as the server would. */
function world(t, { files = RIGHT, github, body = "Links work.", step = 10_000, bare, rows = [], ...more } = {}) {
  const shop = shopCopy(t);
  if (bare) { git(shop, "rm", "-rq", ".github"); git(shop, "commit", "-q", "-m", "No workflow"); }
  const runs = new Map(), calls = [], told = [];
  let clock = 0;
  const api = async (method, path, body) => {
    if (path.startsWith("/runs?")) return { runs: [...runs.values()].map((run) => ({ ...run })) };
    if (path.includes("/timeline?")) return { rows: [{ kind: "text_block", text: "Reading the file" }, ...rows] };
    if (path.endsWith("/usage")) return { lines: [{ meter: "tokens", model: "gpt-6.3-astra" }] };
    const [, , id, action] = path.split("/");
    calls.push([method, path, body?.content, body]);
    if (action === "runs") {
      const run = { run_id: `run-${body.labels.ticket}`, status: "working", state: "running" };
      runs.set(run.run_id, run);
      return run;
    }
    const run = runs.get(id), mode = run.pending?.kind === "question" ? "answer" : run.status === "working" ? "steer" : "follow_up";
    if (body?.question_asked_at && body.question_asked_at !== run.pending?.asked_at || body?.expect_mode && body.expect_mode !== mode) { calls.pop(); throw Object.assign(new Error("412 precondition_failed"), { status: 412 }); }
    Object.assign(run, { stop: { status: "input_required", state: "idle", pending: { kind: "stopped" } }, cancel: { status: "cancelled" }, messages: { status: "working", state: "running", pending: undefined } }[action]);
    return {};
  };
  const two = [slug, money].map((c) => ({ ...c, body: () => ({}) }));
  const board = new Board({ tickets: two, shop, batch: "b", api, github: github?.(shop), fix: async () => ({ bundle: hand(shop, files), body }), tell: async (text) => told.push(text), now: () => (clock += step), ...more });
  return { board, runs, calls, told, shop, wait: (ms) => { clock += ms; }, github: board.github, columns: () => board.view().cards.map((c) => c.column) };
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
  assert.match(w.board.review("8"), /Links break\.[^]*Links work\.[^]*The change:[^]*export const dash/);
  await w.board.approve("8");
  assert.equal(has(w.shop, "src/slugs.mjs"), true);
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
  assert.equal(card.model, "gpt-6.3-astra");
  assert.deepEqual(card.feed, [{ kind: "say", text: "Reading the file" }]);
  assert.equal(card.column, "working");
  assert.equal(idle.run, undefined);
});

test("an agent's steps are what it said and ran, and one-line answers", () => {
  assert.deepEqual(steps([
    { kind: "user_message", text: "the ticket" },
    { kind: "text_block", text: "Reading\nmore" },
    { kind: "tool_use", tool_name: "bash", tool_input_preview: "cd /workspace/shop && cat src/slug.mjs" },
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
  arrive({ bundle: hand(w.shop, RIGHT), body: "" });
  await slow;
  assert.deepEqual(w.columns(), ["review", "blocked"]);
});

test("a fix that keeps failing its check goes back twice, then the ticket is blocked", async (t) => {
  const w = world(t, { files: WRONG });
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

/** A board whose tickets 8 and 9 are both in review: each has a test that passes alone, and fails beside the other's. */
async function rivals(t, more) {
  const w = world(t, { fix: async (card) => ({ bundle: hand(w.shop, { [`src/only-${card.id}.mjs`]: "export {};\n", [`test/only-${card.id}.test.mjs`]: `import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\nimport { test } from "node:test";\ntest("alone", () => assert.equal(existsSync("src/only-${card.id === "8" ? 9 : 8}.mjs"), false));\n` }), body: "Mine." }), ...more });
  w.board.start();
  await w.board.tick();
  for (const run of w.runs.values()) run.status = "completed";
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.columns(), ["review", "review"]);
  return w;
}

test("two fixes merged at once are tested with each other, not only with what main had before", async (t) => {
  const w = await rivals(t);
  const said = await Promise.all([w.board.approve("8"), w.board.approve("9")]);
  assert.match(said[0], /#8 merged/);
  assert.match(said[1], /#9 was not merged: 2 failing: alone; alone/);
  assert.deepEqual([w.columns(), has(w.shop, "src/only-8.mjs"), has(w.shop, "src/only-9.mjs")], [["done", "working"], true, false]);
  assert.equal((await check(w.shop)).ok, true, "main still passes");
});

test("a merge that fails lets the next one through", async (t) => {
  const w = await rivals(t);
  git(w.shop, "update-ref", "-d", "refs/heads/ticket-8");
  const said = await Promise.allSettled([w.board.approve("8"), w.board.approve("9")]);
  assert.deepEqual([said[0].status, said[1].value], ["rejected", "#9 merged."]);
});

for (const [verb, column] of [["cancel", "cancelled"], ["pause", "backlog"]]) test(`${verb} while a fix is tested for its merge stops the merge`, async (t) => {
  const w = await rivals(t), merging = w.board.approve("8", "You");
  assert.match(w.board[verb](["8"]), /^#8 /);
  await assert.rejects(merging, /#8 was not merged/);
  assert.deepEqual([w.columns()[0], has(w.shop, "src/only-8.mjs")], [column, false]);
});

test("cancel says so when a fix is already on its way into main", async (t) => {
  let go, there;
  const asked = new Promise((r) => { there = r; }), w = await handed(t, { github: (shop) => { const h = hub()(shop), { merge: real } = h; return Object.assign(h, { merge: async (card) => { there(); await new Promise((r) => { go = r; }); return real(card); } }); } });
  await w.board.tick();
  const merging = w.board.approve("8", "You");
  await asked;
  assert.match(w.board.cancel(["8"]), /Nothing moved\. #8 .*being merged/);
  go();
  assert.equal(await merging, "#8 merged.");
  assert.equal(w.columns()[0], "done");
});

test("two panes that ask for the main agent at once get one run", async () => {
  let made = 0;
  const open = once(async () => { await null; return `run-${++made}`; });
  assert.deepEqual(await Promise.all([open(), open()]), ["run-1", "run-1"]);
  assert.equal(await open(), "run-2", "asked again later, it looks again");
  const fails = once(async () => { throw new Error(`no ${++made}`); });
  await assert.rejects(fails(), /no 3/);
  await assert.rejects(fails(), /no 4/);
});

/** A GitHub that is only its pull requests and issues. `at.checks` is what it lists for the last push it knows of. */
const PASS = [{ name: "test", state: "pass" }], RUNNING = [{ name: "test", state: "running" }];
const hub = (over = {}) => (shop) => {
  const at = { opened: [], merged: [], said: [], bodies: [], checks: PASS, state: "open", filed: [] };
  const pull = async () => ({ number: 7, url: "u", state: at.state, sha: at.sha ?? git(shop, "rev-parse", "ticket-8").trim(), checks: at.checks, actions: "actions" in at ? at.actions : "done", commits: [] });
  return { at, repo: "you/shop", pull, open: async (card) => { at.opened.push(card.id); at.bodies.push(card.body_pr); return pull(); }, comment: async (card, text) => { at.said.push(text); }, sync: async () => {}, issues: async () => at.filed,
    merge: async (card) => { at.merged.push(card.pr.number); at.state = "merged"; merge(shop, card); }, ...over };
};
/** A board on GitHub whose ticket 8 was handed in. */
async function handed(t, more) {
  const w = world(t, { github: hub(), ...more });
  w.board.start(["8"]);
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick();
  return w;
}

test("with a GitHub repository, a fix in review has a pull request, and merging it merges that", async (t) => {
  const w = await handed(t);
  await w.board.tick();
  assert.deepEqual(w.board.view().cards[0].pr, { number: 7, url: "u", state: "open", checks: "pass" });
  assert.match(w.told.join(), /#8 .* is ready for review/);
  const both = await Promise.allSettled([w.board.approve("8", "You"), w.board.approve("8")]);
  assert.deepEqual(both.map((r) => r.status), ["fulfilled", "rejected"]);
  const { opened, merged, said } = w.github.at;
  assert.deepEqual([opened, merged, said], [["8"], [7], ["**You** approved this."]]);
  assert.equal(has(w.shop, "src/slugs.mjs"), true);
  assert.equal(w.board.view().cards[0].by, "You");
  await w.board.tick();
  assert.match(w.told.join(), /The person merged #8/);
});

test("a fix is not merged before the checks of its last push are through", async (t) => {
  const w = await handed(t, { step: 1000 }), { at } = w.github, seen = async () => { w.board.cards[0].looked = 0; await w.board.tick(); return w.board.view().cards[0].pr.checks; };
  // GitHub lists no check at all just after a push, then the last push's, then this one's.
  at.checks = [];
  assert.equal(await seen(), "running");
  await assert.rejects(w.board.approve("8"), /still running/);
  Object.assign(at, { checks: PASS, sha: "the push before" });
  assert.equal(await seen(), "running");
  await assert.rejects(w.board.approve("8"), /still running/);
  assert.deepEqual(w.told, []);
  at.sha = undefined;
  assert.equal(await seen(), "pass");
  assert.match(w.told.join(), /ready for review/);
  await w.board.approve("8");
  assert.deepEqual(at.merged, [7]);
});

test("a fix whose own checks never came is not merged, however long that is", async (t) => {
  for (const seen of [{ checks: PASS, sha: "somebody else's push" }, { checks: [] }]) {
    const w = await handed(t, { step: 1000 }), { at } = w.github;
    Object.assign(at, seen);
    w.wait(300_000);
    await w.board.tick(); await w.board.tick();
    assert.equal(w.board.view().cards[0].pr.checks, "running");
    await assert.rejects(w.board.approve("8"), seen.sha ? /not the commit its agent handed in/ : /started no check/);
    assert.deepEqual(at.merged, []);
    assert.equal(w.told.join().match(/#8 .* is waiting/g).length, 1, "the main agent hears why, once");
    assert.doesNotMatch(w.told.join(), /ready for review/);
  }
});

test("a repository that has no workflow has no check to wait for", async (t) => {
  const w = await handed(t, { step: 1000, bare: true });
  w.github.at.checks = [];
  w.board.cards[0].looked = 0;
  await w.board.tick();
  await assert.rejects(w.board.approve("8"), /still running/);
  w.wait(300_000);
  await w.board.tick();
  assert.match(w.told.join(), /ready for review/);
  await w.board.approve("8");
  assert.deepEqual(w.github.at.merged, [7]);
});

test("another app's status does not stand in for the project's own workflow", async (t) => {
  const w = await handed(t, { step: 1000 }), { at } = w.github, seen = async () => { w.board.cards[0].looked = 0; await w.board.tick(); return w.board.view().cards[0].pr.checks; };
  at.checks = [{ name: "deploy", state: "pass" }];
  for (const actions of [undefined, "running"]) {
    at.actions = actions;
    assert.equal(await seen(), "running");
    await assert.rejects(w.board.approve("8"), /still running/);
  }
  at.actions = "done";
  assert.equal(await seen(), "pass");
  at.actions = undefined; // a project whose checks are all another app's
  w.wait(300_000);
  assert.equal(await seen(), "pass");
});

test("whoever was refused a merge for its checks hears when they are through", async (t) => {
  const w = await handed(t), { at } = w.github;
  await w.board.tick();
  w.told.length = 0;
  at.checks = RUNNING;
  await w.board.tick();
  await assert.rejects(w.board.approve("8"), /still running/);
  at.checks = PASS;
  await w.board.tick();
  assert.match(w.told.join(), /#8 .* is ready for review/);
});

test("checks that fail on GitHub send a fix back to its agent", async (t) => {
  const w = await handed(t, { step: 1000 });
  w.github.at.checks = [{ name: "test", state: "fail" }];
  w.board.cards[0].looked = 0;
  await w.board.tick();
  assert.match(w.calls.filter(([, p]) => p === "/runs/run-8/messages").join(), /on GitHub, test failed/);
  assert.equal(w.columns()[0], "working");
});

test("checks that turn while a merge waits its turn stop it", async (t) => {
  for (const [checks, why] of [[RUNNING, /still running/], [[{ name: "test", state: "fail" }], /failed/]]) {
    const w = await handed(t), { at } = w.github;
    await w.board.tick();
    const merging = w.board.approve("8", "You");
    at.checks = checks; // after the board last read them
    await assert.rejects(merging, why);
    assert.deepEqual([at.merged, at.said, w.columns()[0]], [[], [], "review"]);
  }
});

test("a pull request somebody merges on GitHub while a merge waits its turn is not merged twice", async (t) => {
  const w = await handed(t), { at } = w.github;
  await w.board.tick();
  const merging = w.board.approve("8", "You");
  at.state = "merged";
  await assert.rejects(merging, /its pull request is merged on GitHub/);
  await w.board.tick();
  assert.deepEqual([at.merged, w.columns()[0]], [[], "done"]);
});

test("a fix is tested with what GitHub's main has now, also when that moves during the test", async (t) => {
  const files = { "src/mine.mjs": "export {};\n", "test/mine.test.mjs": 'import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\nimport { test } from "node:test";\ntest("alone", () => assert.equal(existsSync("src/theirs.mjs"), false));\n' };
  for (const lands of [1, 2]) {
    let looks = 0;
    const w = await handed(t, { files, github: (shop) => hub({ sync: async () => {
      if (++looks !== lands) return;
      writeFileSync(join(shop, "src/theirs.mjs"), "export {};\n"); git(shop, "add", "-A"); git(shop, "commit", "-q", "-m", "Somebody else's");
    } })(shop) });
    await w.board.tick();
    assert.match(await w.board.approve("8", "You"), /#8 was not merged: .*alone/, `main moved at look ${lands}`);
    assert.deepEqual([w.github.at.merged, w.columns()[0]], [[], "working"]);
  }
});

test("a pull request says once which issue it fixes", async (t) => {
  for (const [body, times] of [["Links work.", 1], ["Links work.\n\nFixes #8", 1], ["Like #8 and #80. Fixes #80", 2]]) {
    const w = await handed(t, { body });
    assert.equal(w.github.at.bodies[0].match(/Fixes #8/g).length, times, body);
    assert.match(w.github.at.bodies[0], /Slug \(codex/);
  }
});

test("a merge GitHub refuses leaves the fix in review, and the shop as it was", async (t) => {
  const w = await handed(t, { github: hub({ merge: async () => { throw new Error("not mergeable"); } }) });
  await w.board.tick();
  await assert.rejects(w.board.approve("8"), /not mergeable/);
  assert.deepEqual([w.columns()[0], has(w.shop, "src/slugs.mjs")], ["review", false]);
});

test("a pull request that does not open keeps its card out of review, and is tried again", async (t) => {
  let down = true;
  const w = await handed(t, { github: (shop) => { const g = hub()(shop), { open } = g; return { ...g, open: async (card) => { if (down) throw new Error("GitHub is down"); return open(card); } }; } });
  assert.equal(w.columns()[0], "working");
  down = false;
  for (let i = 0; i < 5; i++) await w.board.tick();
  assert.equal(w.columns()[0], "review");
});

test("an issue filed while the team works joins the backlog, once, and the main agent hears of it", async (t) => {
  const w = world(t, { github: hub(), enlist: async (issues) => issues.map((i) => ({ ...money, ...i, agent: "pi", body: () => ({}) })) });
  w.board.start(["8"]);
  w.github.at.filed = [{ id: "8", title: "known" }, { id: "12", title: "The shop is blinding at night" }];
  for (let i = 0; i < 4; i++) await w.board.tick();
  assert.deepEqual(w.board.view().cards.map((c) => c.id), ["8", "9", "12"]);
  assert.equal(w.told.join("\n").match(/#12 The shop is blinding at night was just filed/g).length, 1);
});

test("what a ticket cost never goes down when its run goes on", async (t) => {
  const w = world(t), run = () => w.runs.get("run-8"), usd = () => w.board.view().cards[0].usd;
  w.board.start(["8"]);
  await w.board.tick();
  assert.equal(usd(), undefined);
  run().cost = { usd: 0.5 }; await w.board.tick();
  assert.equal(usd(), 0.5);
  run().cost = undefined; await w.board.tick();
  assert.equal(usd(), 0.5);
});

/** Puts programs of these names first on the path; each is a shell script, and what they were called with is read back. */
function fakes(t, programs) {
  const bin = mkdtempSync(join(tmpdir(), "rex-backlog-bin-")), log = join(bin, "log"), path = process.env.PATH;
  t.after(() => { process.env.PATH = path; rmSync(bin, { recursive: true, force: true }); });
  for (const [name, script] of Object.entries(programs)) writeFileSync(join(bin, name), `#!/bin/sh\nprintf '%s ' ${name} "$@" | tr '\\n' ' ' >> '${log}'\necho >> '${log}'\n${script}\n`, { mode: 0o755 });
  process.env.PATH = bin + delimiter + path;
  return (name) => readFileSync(log, "utf8").trim().split("\n").filter((l) => l.startsWith(`${name} `)).map((l) => l.trim());
}

test("a fix goes to its agent's branch and one pull request, and what other apps add to it is left out", { skip: process.platform === "win32" }, async (t) => {
  const shop = shopCopy(t);
  assert.throws(() => openGitHub(shop, "you/shop/x"), /OWNER\/REPOSITORY/);
  const pull = { number: 12, url: "https://github.com/you/shop/pull/12", title: "Links", body: "Links work.<!-- app -->\n<sup>An app</sup>", state: "OPEN", mergeable: "MERGEABLE", createdAt: "2027-01-04T10:00:00Z", baseRefName: "main", headRefName: "slug/issue-8", headRefOid: "abc", commits: { nodes: [] }, comments: { nodes: [] },
    last: { nodes: [{ commit: { checkSuites: { nodes: [{ status: "QUEUED", workflowRun: null }, { status: "COMPLETED", workflowRun: { databaseId: 1 } }, { status: "IN_PROGRESS", workflowRun: { databaseId: 2 } }] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2027-01-04T10:00:09Z", completedAt: "2027-01-04T10:00:08Z" }, ...["SUCCESS", "PENDING", "EXPECTED", "FAILURE", "ERROR"].map((state) => ({ __typename: "StatusContext", context: `ci/${state}`, state, targetUrl: "https://ci.example" }))] } } } }] } };
  const calls = fakes(t, { git: "", gh: `case "$*" in *graphql*) cat <<'E'\n${JSON.stringify({ data: { repository: { pullRequest: pull } } })}\nE\n;; *"-X POST"*) echo '{"number":12}';; *"-X PUT"*) echo '{}';; *) echo '[]';; esac` });
  const github = openGitHub(shop, "you/shop"), card = { ...slug, body_pr: "Links work.", head: "abc" };
  card.pr = await github.open(card);
  assert.deepEqual([card.pr.number, card.pr.sha, card.pr.body, card.pr.state], [12, "abc", "Links work.", "open"]);
  assert.deepEqual(card.pr.checks.map(({ name, state, seconds }) => ({ name, state, seconds })), [{ name: "test", state: "pass", seconds: 0 }, ...[["SUCCESS", "pass"], ["PENDING", "running"], ["EXPECTED", "running"], ["FAILURE", "fail"], ["ERROR", "fail"]].map(([name, state]) => ({ name: `ci/${name}`, state, seconds: undefined }))], "a status counts like a check");
  assert.equal(card.pr.actions, "running", "one of its two workflows is not through");
  await github.open(card);
  await github.merge(card);
  assert.deepEqual(calls("git").filter((l) => / push /.test(l)).map((l) => l.split(" ").pop()), ["ticket-8:refs/heads/slug/issue-8", "ticket-8:refs/heads/slug/issue-8"]);
  assert.deepEqual(calls("gh").filter((l) => /-X P/.test(l)).map((l) => /-X (\S+ \S+)/.exec(l)[1]), ["POST repos/you/shop/pulls", "PUT repos/you/shop/pulls/12/merge"]);
  assert.match(calls("gh").find((l) => /-X PUT/.test(l)), /-f sha=abc/, "GitHub merges that commit or none");
});

test("every open issue is read, however many there are", { skip: process.platform === "win32" }, async (t) => {
  const page = (from, n) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ number: from + i, title: "One", body: "", labels: [{ name: "backlog" }] })));
  fakes(t, { gh: `case "$*" in *"page=1") echo '${page(1, 100)}';; *"page=2") echo '${page(101, 3)}';; *) echo '[]';; esac` });
  const issues = await openGitHub("unused", "you/shop").issues();
  assert.deepEqual([issues.length, issues[0].id, issues.at(-1).id], [103, "1", "103"]);
});

test("seeding writes to an empty repository or to the shop, and to nothing else", { skip: process.platform === "win32" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-seed-")), hubDir = join(dir, "you");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const listed = JSON.stringify(tickets.map((_, i) => ({ number: i + 1 })));
  const calls = fakes(t, { gh: `case "$*" in *"-X GET"*issues*) echo '${listed}';; *"-X GET"*pulls*) echo '[{"number":70,"head":{"ref":"crumb2/issue-10"}},{"number":71,"head":{"ref":"mine"}}]';; *"-X GET"*) echo '[]';; *) echo '{"html_url":"filed"}';; esac` });
  mkdirSync(hubDir);
  for (const name of ["shop.git", "other.git"]) execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(hubDir, name)]);
  const env = { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${dir}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" };
  const seed = (repo) => spawnSync(process.execPath, [fileURLToPath(new URL("seed.mjs", at)), repo], { encoding: "utf8", env }), log = (name) => execFileSync("git", ["-C", join(hubDir, name), "log", "--format=%s", "main"], { encoding: "utf8" }).trim().split("\n");
  const first = seed("you/shop");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim().split("\n").length, tickets.length);
  assert.deepEqual(calls("gh").filter((l) => /PATCH .*pulls/.test(l)).map((l) => /pulls\/(\d+)/.exec(l)[1]), ["70"], "only the team's own are closed");
  assert.equal(seed("you/shop").status, 0);
  assert.deepEqual(log("shop.git"), ["The shop"], "the shop as it was needs no new commit");
  const room = join(dir, "room");
  execFileSync("git", ["clone", "-q", join(hubDir, "other.git"), room], { stdio: "ignore" });
  writeFileSync(join(room, "diary.txt"), "mine"); git(room, "add", "-A"); git(room, "commit", "-q", "-m", "Mine"); git(room, "push", "-q", "origin", "HEAD:main");
  const before = calls("gh").length, refused = seed("you/other");
  assert.deepEqual([refused.status, log("other.git"), calls("gh").length], [1, ["Mine"], before]);
  assert.match(refused.stderr, /something else in it/);
  // What the team merged is the demo's; a commit of your own is not, whatever the package is called.
  const mine = join(dir, "mine");
  execFileSync("git", ["clone", "-q", join(hubDir, "shop.git"), mine], { stdio: "ignore" });
  const merged = (branch) => { git(mine, "checkout", "-q", "-b", branch); writeFileSync(join(mine, "new.txt"), branch); git(mine, "add", "-A"); git(mine, "commit", "-q", "-m", "A fix"); git(mine, "checkout", "-q", "main"); git(mine, "merge", "-q", "--no-ff", "-m", `Merge pull request #1 from you/${branch}`, branch); git(mine, "push", "-q", "origin", "main"); };
  merged("crumb2/issue-10");
  assert.equal(seed("you/shop").status, 0);
  assert.equal(log("shop.git")[0], "Start the shop over");
  git(mine, "pull", "-q", "origin", "main");
  writeFileSync(join(mine, "diary.txt"), "mine"); git(mine, "add", "-A"); git(mine, "commit", "-q", "-m", "My notes"); git(mine, "push", "-q", "origin", "main");
  const kept = seed("you/shop");
  assert.deepEqual([kept.status, log("shop.git")[0]], [1, "My notes"]);
  assert.match(kept.stderr, /My notes/);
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

const people = [{ id: "lead", handle: "main", name: "Main agent" }, { id: "you", handle: "you", name: "You" }, { id: "8", handle: "slug", name: "Slug" }, { id: "9", handle: "nickel", name: "Nickel" }];
const feed = (more) => { const told = []; return { told, t: new Timeline({ people, tell: (id, text) => told.push([id, text]), fetch: async () => Buffer.from("x"), keep: async (post) => ({ files: [`${post.id}.jpg`] }), ...more }) }; };

test("a mention and a reply each reach whom they name, once, and nobody else", async () => {
  const { t, told } = feed();
  await t.post("8", { text: "@nickel is $5.5 a price? mail me@slug.example, @Nickel" });
  assert.deepEqual(told.map(([id]) => id), ["9"]);
  await t.post("9", { text: "@slug no", reply_to: "p1" });
  assert.deepEqual(told.map(([id]) => id), ["9", "8"]);
  assert.match(told[1][1], /@nickel replied to your post p1 in p2: @slug no/);
  assert.deepEqual([t.posts[0].replies, t.posts[1].to], [1, "slug"]);
  await assert.rejects(t.post("9", { text: "@codex hi" }), /nobody here is @codex.*@slug/);
  await assert.rejects(t.post("9", { text: "x".repeat(281) }), /280/);
  await assert.rejects(t.post("9", { text: "hm", reply_to: "p99" }), /no post p99/);
  assert.equal(t.posts.length, 2);
});

test("two agents cannot answer each other for ever, and the person is answered all the same", async () => {
  const { t } = feed();
  for (let i = 0; i < MOST; i++) await t.post("8", { text: "@nickel again" });
  await assert.rejects(t.post("8", { text: "@nickel again" }), /posted enough/);
  for (let i = 0; i <= MOST; i++) await t.post("you", { text: "@slug still there?" }); // the limit is the agents'
  await t.post("8", { text: "@you yes" });
});

test("a post is up while its picture is made, and stays when that fails", async () => {
  let done;
  const { t } = feed({ draw: () => new Promise((resolve, reject) => { done = { resolve, reject }; }) });
  const one = await t.post("8", { text: "look", picture: "a road" });
  assert.deepEqual(one.media, { wait: true });
  done.resolve(Buffer.from("x")); await t.drawing;
  assert.deepEqual(one.media, { files: ["p1.jpg"] });
  const two = await t.post("8", { text: "look", picture: "a road" });
  done.reject(new Error("no paint")); await t.drawing;
  assert.deepEqual([two.media, t.posts.length], [undefined, 2]);
  await assert.rejects(feed().t.post("8", { text: "look", picture: "a road" }), /no model here makes pictures/);
});

test("an agent posts and likes over MCP as itself", async () => {
  const { t } = feed(), call = (by, name, args) => mcp(t, { id: 1, method: "tools/call", params: { name, arguments: args } }, social, by);
  assert.match((await call("8", "tweet", { text: "hello" })).result.content[0].text, /Posted as p1[\s\S]*@slug: hello/);
  await call("9", "like", { post: "p1" }); await call("9", "like", { post: "p1" });
  assert.deepEqual(t.posts[0].likes, ["9"]);
  assert.equal((await call("8", "like", { post: "p1" })).result.isError, true);
  assert.match(persona({ ...people[2], bio: "b", likes: "l" }, people), /You are Slug, @slug[\s\S]*@nickel/);
});

test("the team votes in a poll and changes its mind; only the person closes it", async () => {
  const { t, told } = feed();
  await assert.rejects(t.poll("8", { question: "Which?", options: ["one"] }), /two to four/);
  const post = await t.poll("8", { question: "Which?", options: ["Keep it", "Move it"] });
  assert.deepEqual(told.map(([id]) => id), ["lead", "you", "9"]);
  t.vote("9", post.id, 1); t.vote("9", post.id, 2);
  assert.deepEqual(post.poll.options.map((o) => o.votes), [[], ["9"]]);
  assert.throws(() => t.vote("8", post.id, 1), /your own poll/);
  assert.throws(() => t.vote("9", post.id, 3), /options 1 to 2/);
  await assert.rejects(t.poll("8", { question: "And?", options: ["a", "b"] }), /still open/);
  t.settle("8", "Keep it");
  assert.deepEqual([post.poll.picked, post.poll.options[0].votes, t.asking("8")], [0, ["you"], undefined]);
  assert.throws(() => t.vote("9", post.id, 1), /closed/);
});

test("the person's vote on the timeline is the answer their agent waits for", async (t) => {
  const { t: timeline } = feed(), w = world(t, { timeline });
  w.board.start(["8"]);
  await w.board.tick();
  const { id } = await timeline.poll("8", { question: "Which?", options: ["Keep it", "Move it"] });
  Object.assign(w.runs.get("run-8"), { status: "input_required", pending: { kind: "question", question: "Which?", asked_at: "1" } });
  await w.board.tick(); await w.board.tick();
  assert.deepEqual(w.board.view().cards[0].options, ["Keep it", "Move it"]);
  await w.board.vote(id, 2);
  assert.deepEqual(w.calls.filter(([, p]) => p === "/runs/run-8/messages").map((c) => c[2]), ["Move it"]);
  assert.equal(timeline.find(id).poll.picked, 1);
  assert.throws(() => w.board.vote(id, 1), /no open choice/);
});

test("an answer to a poll waits for the question, and closes the poll only once it is taken", async (t) => {
  for (const say of [(b, id) => b.vote(id, 2), (b) => b.decide("8", "Neither, drop it")]) {
    const { t: timeline } = feed(), w = world(t, { timeline }), sent = () => w.calls.filter(([, p]) => p === "/runs/run-8/messages").map((c) => c[2]);
    w.board.start(["8"]);
    await w.board.tick();
    const { id, poll } = await timeline.poll("8", { question: "Which?", options: ["Keep it", "Move it"] });
    await w.board.tick();
    await say(w.board, id);
    assert.deepEqual([sent(), poll.closed_at], [[], undefined], "nobody has asked yet");
    // The run asks between two looks at it: the board still reads it as working.
    Object.assign(w.runs.get("run-8"), { status: "input_required", pending: { kind: "question", question: "Which?", asked_at: "1" } });
    await say(w.board, id);
    assert.deepEqual([sent(), poll.closed_at], [[], undefined]);
    await w.board.tick(); await w.board.tick();
    assert.equal(sent().length, 1);
    assert.match(sent()[0], /^(Move it|Neither, drop it)$/);
    assert.ok(poll.closed_at);
    assert.equal(poll.picked ?? poll.answer, sent()[0] === "Move it" ? 1 : sent()[0]);
  }
});

test("an answer to a question that is gone is not sent as something else, and leaves the poll open", async (t) => {
  const { t: timeline } = feed(), w = world(t, { timeline });
  w.board.start(["8"]);
  await w.board.tick();
  const { id, poll } = await timeline.poll("8", { question: "Which?", options: ["Keep it", "Move it"] });
  const run = w.runs.get("run-8");
  Object.assign(run, { status: "input_required", pending: { kind: "question", question: "Which?", asked_at: "1" } });
  await w.board.tick();
  Object.assign(run, { status: "working", pending: undefined });
  await w.board.vote(id, 1);
  assert.deepEqual([w.calls.filter(([, p]) => p.endsWith("/messages")).length, poll.closed_at], [0, undefined]);
});

test("a vote is for its poll's question, and never answers a later one", async (t) => {
  for (const when of ["before the terminal's answer", "after it"]) {
    const rows = [], { t: timeline } = feed(), w = world(t, { timeline, rows }), sent = () => w.calls.filter(([, p]) => p === "/runs/run-8/messages").map((c) => c[2]);
    w.board.start(["8"]);
    await w.board.tick();
    const { id, poll } = await timeline.poll("8", { question: "Which?", options: ["Keep it", "Move it"] });
    if (when !== "after it") await w.board.vote(id, 2); // it waits for the question
    // The person answers in the terminal, and the agent asks something else, all between two looks at the run.
    rows.push({ kind: "waiting", text: "Which?", timestamp: "2027-01-01T00:00:00Z" }, { kind: "user_message", text: "Keep it", timestamp: "2027-01-01T00:00:01Z" }, { kind: "waiting", text: "Delete the old links?", timestamp: "2027-01-01T00:00:02Z" });
    Object.assign(w.runs.get("run-8"), { status: "input_required", pending: { kind: "question", question: "Delete the old links?", asked_at: "2027-01-01T00:00:02Z" } });
    if (when === "after it") await assert.rejects(w.board.vote(id, 2), /poll is closed/);
    await w.board.tick(); await w.board.tick();
    assert.deepEqual([sent(), Boolean(poll.closed_at), poll.picked], [[], true, 0], when);
    assert.equal(w.board.view().cards[0].options, undefined, "the new question does not show the old choices");
  }
});

test("the person posts alone, and a reply to an open poll is its answer, sent once", async (t) => {
  const { t: timeline } = feed(), w = world(t, { timeline }), sent = () => w.calls.filter(([, p]) => p === "/runs/run-8/messages").map((c) => c[2]);
  w.board.start(["8"]);
  await w.board.tick();
  assert.equal((await w.board.post("morning")).text, "morning");
  const { id, poll } = await timeline.poll("8", { question: "Which?", options: ["Keep it", "Move it"] });
  Object.assign(w.runs.get("run-8"), { status: "input_required", pending: { kind: "question", question: "Which?", asked_at: "1" } });
  await w.board.tick();
  const long = "No. ".repeat(100).trim();
  await Promise.allSettled([w.board.post(long, id), w.board.post(long, id)]);
  assert.deepEqual([sent(), poll.answer], [[long], long]);
  await w.board.tick(); await w.board.tick();
  assert.equal(sent().filter((text) => text === long).length, 1);
});

test("a teammate's post is not sent as the answer to a question asked since the run was read", async (t) => {
  const w = world(t), sent = () => w.calls.filter(([, p]) => p === "/runs/run-8/messages").length;
  w.board.start(["8"]);
  await w.board.tick(); await w.board.tick();
  w.board.mail("8", "@nickel mentioned you in p1: use dashes");
  const [card] = w.board.cards, asked = { status: "input_required", pending: { kind: "question", question: "Which?", asked_at: "1" } }, before = { ...w.runs.get("run-8") };
  Object.assign(w.runs.get("run-8"), asked);
  await w.board.deliver(card, before);
  assert.deepEqual([sent(), card.mail.length], [0, 1], "it waits instead");
  await assert.rejects(w.board.message("8", "Use dashes"), /moved on/);
  assert.equal(sent(), 0);
});

test("a word under a ticket that is in review or merged reaches its agent, and moves nothing", async (t) => {
  const w = world(t), last = () => w.calls.filter(([, p]) => p === "/runs/run-8/messages").at(-1);
  w.board.cards[0].auth = { timeline: "its key" };
  w.board.start(["8"]);
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick();
  await w.board.reply("8", "nice one");
  await w.board.tick(); await w.board.tick();
  assert.equal(w.columns()[0], "review");
  assert.match(last()[2], /@you .*nice one/);
  w.runs.get("run-8").status = "completed";
  await w.board.tick();
  await w.board.approve("8");
  await w.board.reply("8", "thank you");
  await w.board.tick(); await w.board.tick();
  assert.equal(w.columns()[0], "done");
  assert.match(last()[2], /thank you/);
});

test("a run that is over is handed its key again, whoever writes to it", async (t) => {
  const w = world(t), auth = { timeline: "its key" };
  w.board.cards[0].auth = auth;
  w.board.start(["8"]);
  await w.board.tick();
  w.runs.get("run-8").status = "completed";
  await w.board.tick();
  await w.board.message("8", "One dash, please", "Main agent");
  assert.deepEqual(w.calls.at(-1)[3], { content: "One dash, please", mcp_auth: auth });
});

test("pausing everything stops the agents whose fix is in review or merged too", async (t) => {
  const { t: timeline } = feed(), w = world(t, { timeline, step: 1000 }), at = (what) => w.calls.filter(([, p]) => p.endsWith(what)).length;
  w.board.start();
  await w.board.tick();
  for (const run of w.runs.values()) run.status = "completed";
  await w.board.tick();
  await w.board.approve("8");
  w.wait(60_000);
  await w.board.tick(); await w.board.tick();
  assert.deepEqual([w.columns(), at("/messages")], [["done", "review"], 2], "both are on a break");
  w.board.pause();
  await w.board.tick(); w.wait(60_000); await w.board.tick(); await w.board.tick();
  assert.deepEqual([w.columns(), at("/stop"), at("/messages")], [["done", "backlog"], 2, 2]);
  w.board.start();
  await w.board.tick(); await w.board.tick();
  assert.deepEqual([w.columns(), at("/messages")], [["done", "review"], 4], "and they carry on");
});

test("mail waits while an agent waits on the person, and reaches one whose ticket is done", async (t) => {
  const w = world(t), mail = () => w.calls.filter(([, path, said]) => path === "/runs/run-8/messages" && said?.includes("@nickel")).length;
  w.board.start();
  await w.board.tick();
  Object.assign(w.runs.get("run-8"), { status: "input_required", pending: { kind: "question", question: "Which?", asked_at: "1" } });
  w.board.mail("8", "@nickel mentioned you in p1: use dashes");
  await w.board.tick(); await w.board.tick();
  assert.equal(mail(), 0, "a teammate's post is not the person's answer");
  Object.assign(w.runs.get("run-8"), { status: "completed", pending: undefined });
  await w.board.tick();
  assert.equal(w.columns()[0], "review");
  await w.board.tick();
  assert.equal(mail(), 1);
  assert.match(w.calls.filter(([, path, said]) => path === "/runs/run-8/messages" && said?.includes("@nickel")).join(), /Your ticket is in review/);
  assert.equal(w.columns()[0], "review", "an agent that chats keeps its fix in review");
  w.board.mail("lead", "@nickel mentioned you in p2: hi");
  await w.board.tick();
  assert.match(w.told.join(), /\[timeline\] @nickel mentioned you in p2/);
});

test("what an agent attaches is an image of its own run", async (t) => {
  assert.equal(plainPath("media/a b.jpg"), "media/a%20b.jpg");
  for (const path of ["../x", "/etc/passwd", "media/../../x", "", "a?b"]) assert.throws(() => plainPath(path), /in your run/);
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-media-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(await keep(dir, "p1", Buffer.from("ffd8ffe000104a46494600010100", "hex")), { files: ["p1.jpg"] });
  await assert.rejects(keep(dir, "p2", Buffer.from("<svg onload=x>")), /not an image/);
});

test("everyone in the team has a face, and nobody shares a handle", () => {
  const team = JSON.parse(readFileSync(new URL("team.json", at), "utf8"));
  assert.equal(new Set(team.map((p) => p.handle)).size, tickets.length);
  for (const { handle } of team) assert.ok(existsSync(new URL(`faces/${handle}.jpg`, at)), handle);
});

test("an agent's pane takes your answer, then opens its terminal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-pane-")), told = [];
  let status = "input_required", asks = 0;
  const server = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    if (req.url === "/message") { told.push(JSON.parse(text)); status = "working"; }
    res.end(JSON.stringify(req.url === "/board" ? { cards: [{ id: "4", column: "working", run: asks++ ? "run-4" : undefined, agent: "claude", who: { name: "Maybe" } }] } : { status, pending: { question: "Which\x1b[2J price?" } }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`, cli = join(dir, "agentrun");
  writeFileSync(join(dir, "board.json"), JSON.stringify({ url })); writeFileSync(join(dir, "header"), "Authorization: Bearer x\n");
  writeFileSync(cli, '#!/bin/sh\necho "opened $*"\n', { mode: 0o755 });
  const pane = spawn(process.execPath, [new URL("agent.mjs", at).pathname, "4"], { env: { ...process.env, AGENTRUN_BASE_URL: url, AGENTRUN_API_KEY: "x", BACKLOG_WORK: dir, BACKLOG_CLI: cli }, timeout: 20_000 });
  let shown = "";
  pane.stdout.setEncoding("utf8").on("data", (d) => { if (!shown.includes("❯") && (shown + d).includes("❯")) pane.stdin.write("they keep $9\n"); shown += d; });
  await new Promise((r) => pane.on("close", r));
  assert.deepEqual(told, [{ ticket: "4", text: "they keep $9" }]);
  assert.match(shown, /Maybe is waiting on you[\s\S]*Which \[2J price\?[\s\S]*opened claude --run run-4/);
});

test("a transcript goes back to the question when its run is opened again and asks one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rex-backlog-pane-")), told = [];
  let status = "completed";
  const server = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    if (req.url === "/message") { told.push(JSON.parse(text)); status = "working"; }
    if (req.url.includes("/timeline")) return res.end(JSON.stringify({ rows: [{ seq: 1, kind: "final_answer", text: "All done." }], next_after: 1, final: true }));
    res.end(JSON.stringify(req.url === "/board" ? { cards: [{ id: "4", run: "run-4", agent: "claude", who: { name: "Maybe" } }] } : { status, ...(status === "input_required" && { pending: { question: "Which price?" } }) }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${server.address().port}`, cli = join(dir, "agentrun");
  writeFileSync(join(dir, "board.json"), JSON.stringify({ url })); writeFileSync(join(dir, "header"), "Authorization: Bearer x\n");
  writeFileSync(cli, '#!/bin/sh\necho "opened $*"\n', { mode: 0o755 });
  const pane = spawn(process.execPath, [fileURLToPath(new URL("agent.mjs", at)), "4"], { env: { ...process.env, AGENTRUN_BASE_URL: url, AGENTRUN_API_KEY: "x", BACKLOG_WORK: dir, BACKLOG_CLI: cli }, timeout: 20_000 });
  let shown = "";
  pane.stdout.setEncoding("utf8").on("data", (d) => { if (d.includes("All done.")) status = "input_required"; if (!shown.includes("❯") && (shown + d).includes("❯")) pane.stdin.write("they keep $9\n"); shown += d; });
  await new Promise((r) => pane.on("close", r));
  assert.deepEqual(told, [{ ticket: "4", text: "they keep $9" }]);
  assert.match(shown, /All done\.[\s\S]*Which price\?[\s\S]*opened claude --run run-4/);
});
