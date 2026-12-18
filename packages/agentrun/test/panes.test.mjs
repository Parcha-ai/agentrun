// Named panes from the CLI (EXPERIMENTAL): `--pane NAME` on the pane commands (pty-cli.mjs and pi.mjs here; codex's in
// codex.test.mjs), and `agentrun panes ls` / `agentrun panes rm NAME` (panes.mjs), against stand-in servers: one with
// named panes on, one that holds an agent to one live pane, and one that has no panes routes at all.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { agyPane } from "../lib/agy.mjs";
import { claudePane } from "../lib/claude.mjs";
import { CLAUDE } from "../lib/claude.mjs";
import { againCommand, PANE_NAME } from "../lib/pane.mjs";
import { piPane } from "../lib/pi.mjs";
import { checkout, paneOf, projectServer } from "./pane-support.mjs";
import { cli, scratch } from "./support.mjs";

const TOKEN = "panes-test-token-0123456789";
const WIDGET = { agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } };
const ON = { panes: [], max_panes: 4 };

test("a pane's name is checked here as the server checks it (serve's pane-names.ts)", async () => {
  const { readFile } = await import("node:fs/promises");
  const served = await readFile(new URL("../../serve/src/pane-names.ts", import.meta.url), "utf8");
  assert.equal(/export const PANE_NAME = \/(.+)\/;/.exec(served)?.[1], PANE_NAME.source, "the CLI's PANE_NAME is the server's");
  for (const name of ["main", "feat-x", "0", "a".repeat(32)]) assert.ok(PANE_NAME.test(name), name);
  for (const name of ["", "-x", "Feat", "feat_x", "a".repeat(33), "a/b"]) assert.ok(!PANE_NAME.test(name), name);
});

test("--pane NAME: the start names the pane, after the server is asked whether it has named panes; without it the start is as before", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("panes-start");
  delete env.AGENTRUN_CLAUDE_AGENT;
  const git = checkout(dir, "git@github.com:acme/widget.git");
  for (const [choose, label, pane] of [[claudePane, "Claude Code", "claude"], [piPane, "pi", "pi"]]) {
    const named = await projectServer(t, TOKEN, { agents: [WIDGET], panes: ON });
    const one = await paneOf(choose, TOKEN, named.base, ["--pane", "feat-x"], env, git);
    assert.equal(one.code, 0, one.said);
    assert.equal(one.pane.runId, "run-7");
    assert.deepEqual(named.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"]);
    assert.deepEqual(named.seen.runs, [{ agent: "widget", body: { input: { content: `${label} · acme/widget` }, pane, pane_name: "feat-x" } }]);
    assert.match(one.said, /: run run-7, pane feat-x\n/);

    // Joined: said by its name.
    const live = await projectServer(t, TOKEN, { agents: [WIDGET], panes: ON, existing: true });
    const joined = await paneOf(choose, TOKEN, live.base, ["--pane", "feat-x"], env, git);
    assert.equal(joined.code, 0, joined.said);
    assert.match(joined.said, /: joining run run-7, the agent's live [^\n]*, pane feat-x\n/);

    // No --pane: no panes read, no name sent, words as before.
    const plain = await projectServer(t, TOKEN, { agents: [WIDGET], panes: ON });
    const none = await paneOf(choose, TOKEN, plain.base, [], env, git);
    assert.equal(none.code, 0, none.said);
    assert.deepEqual(plain.seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs"]);
    assert.deepEqual(plain.seen.runs, [{ agent: "widget", body: { input: { content: `${label} · acme/widget` }, pane } }]);
    assert.match(none.said, /: run run-7\n/);
  }
});

test("--pane on a server with named panes off: a name other than main is refused before any start; main goes on as the agent's one pane", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("panes-off");
  const git = checkout(dir, "git@github.com:acme/widget.git");
  const one = await projectServer(t, TOKEN, { agents: [WIDGET], panes: { panes: [], max_panes: 1 } });
  const refused = await paneOf(claudePane, TOKEN, one.base, ["--pane", "feat-x"], env, git);
  assert.equal(refused.code, 1);
  assert.match(refused.said, /agentrun claude: --pane feat-x: named panes are off on this server: it holds an agent to one live pane \(max_panes 1\)\. Start without --pane \(or with --pane main\) for the agent's one pane\.\n/);
  assert.deepEqual(one.seen.runs, [], "nothing started");

  // A server with no panes route at all (an older one): the same.
  const older = await projectServer(t, TOKEN, { agents: [WIDGET] });
  const old = await paneOf(piPane, TOKEN, older.base, ["--pane", "feat-x"], env, git);
  assert.equal(old.code, 1);
  assert.match(old.said, /agentrun pi: --pane feat-x: this server lists no panes, so it has no named panes\. Start without --pane for the agent's one pane\.\n/);
  assert.doesNotMatch(old.said, /--pane main/, "an older server takes no pane name, main neither");
  assert.deepEqual(older.seen.runs, []);

  // main: no read, the name sent.
  const main = await paneOf(claudePane, TOKEN, one.base, ["--pane", "main"], env, git);
  assert.equal(main.code, 0, main.said);
  assert.deepEqual(one.seen.runs.map((run) => run.body.pane_name), ["main"]);
});

test("--pane NAME on a server with named panes off, in a checkout with no agent bound: refused before an agent is made, so none is left bound for the next command", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("panes-off-unbound");
  delete env.AGENTRUN_CLAUDE_AGENT;
  delete env.AGENTRUN_PI_AGENT;
  const git = checkout(dir, "git@github.com:acme/widget.git");
  const OFF = /: --pane feat-x: named panes are off on this server: it holds an agent to one live pane \(max_panes 1\)\. Start without --pane \(or with --pane main\) for the agent's one pane\.\n/;
  for (const [choose, say, fallback] of [[claudePane, "agentrun claude", "claude"], [piPane, "agentrun pi", "pi"]]) {
    // The server's setting read from an agent it has (the CLI's default agent), before any is made.
    const off = await projectServer(t, TOKEN, { agents: [{ agent_id: fallback, definition: { id: fallback } }], panes: { panes: [], max_panes: 1 } });
    const refused = await paneOf(choose, TOKEN, off.base, ["--pane", "feat-x"], env, git);
    assert.equal(refused.code, 1, refused.said);
    assert.match(refused.said, new RegExp(`${say}${OFF.source}`));
    assert.deepEqual(off.seen.requests, ["GET /v2/agents?limit=100", `GET /v2/agents/${fallback}/panes`]);
    assert.deepEqual(off.seen.agents, [], "no agent made");
    assert.deepEqual(off.seen.runs, [], "nothing started");
    // Nothing bound: the next command in the checkout finds no agent of the repo's, and makes it then.
    const next = await paneOf(choose, TOKEN, off.base, [], env, git);
    assert.equal(next.code, 0, next.said);
    assert.match(next.said, new RegExp(`${say}: made agent widget for acme/widget\n`));
  }

  // An agent there to read from, whose panes read is refused (a 500, a token refused): the server's words, exit 1 or 4,
  // and no agent made for the checkout.
  for (const [status, code, message, exit] of [[500, "internal", "the store is down", 1], [401, "unauthorized", "token refused", 4]]) {
    const refusing = await projectServer(t, TOKEN, { agents: [{ agent_id: "pi", definition: { id: "pi" } }], panesRefuse: { status, code, message } });
    const out = await paneOf(piPane, TOKEN, refusing.base, ["--pane", "feat-x"], env, git);
    assert.equal(out.code, exit, out.said);
    assert.match(out.said, new RegExp(`agentrun pi: --pane feat-x: the server's panes were not read: ${code}: ${message}\\n`));
    assert.deepEqual(refusing.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/pi/panes"], "no agent made");
    assert.deepEqual(refusing.seen.agents, []);
    assert.deepEqual(refusing.seen.runs, []);
  }

  // Any agent listed serves when the default is not there.
  const other = await projectServer(t, TOKEN, { agents: [{ agent_id: "gadget", definition: { id: "gadget" } }], panes: { panes: [], max_panes: 1 } });
  assert.equal((await paneOf(piPane, TOKEN, other.base, ["--pane", "feat-x"], env, git)).code, 1);
  assert.deepEqual(other.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/gadget/panes"]);

  // An older server (no panes route) with no agent at all: its 404 for the new agent's id says so, nothing made; told to
  // start without --pane, never with main (an older server takes no pane name).
  const older = await projectServer(t, TOKEN);
  const old = await paneOf(piPane, TOKEN, older.base, ["--pane", "feat-x"], env, git);
  assert.equal(old.code, 1);
  assert.match(old.said, /agentrun pi: --pane feat-x: this server lists no panes, so it has no named panes\. Start without --pane for the agent's one pane\.\n/);
  assert.doesNotMatch(old.said, /--pane main/);
  assert.deepEqual(older.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/widget/panes"]);
  assert.deepEqual(older.seen.agents, []);

  // A current server with no agent: none to read its setting from (the new id's read is its own 404), and no other route
  // says it. Refused, nothing made, nothing archived.
  for (const choose of [claudePane, piPane]) {
    const empty = await projectServer(t, TOKEN, { panes: { panes: [], max_panes: 4 } });
    const bare = await paneOf(choose, TOKEN, empty.base, ["--pane", "feat-x"], env, git);
    assert.equal(bare.code, 1, bare.said);
    assert.match(bare.said, /^agentrun (claude|pi): --pane feat-x: named panes need an existing agent: run once without --pane, or pass --agent\.\n/m);
    assert.deepEqual(empty.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/widget/panes"]);
    assert.deepEqual(empty.seen.agents, []);
    assert.deepEqual(empty.seen.archived, []);
    assert.deepEqual(empty.seen.runs, []);
  }

  // A current server with no agent whose panes read is refused otherwise (a 500, a 429, a token refused): its words, as
  // every refused read is said (exit 4 for the token), never the need for an agent; nothing made.
  for (const [status, code, message, exit] of [[500, "internal", "the store is down", 1], [429, "rate_limited", "too many requests", 1], [401, "unauthorized", "token refused", 4]]) {
    const empty = await projectServer(t, TOKEN, { panesRefuse: { status, code, message } });
    const bare = await paneOf(piPane, TOKEN, empty.base, ["--pane", "feat-x"], env, git);
    assert.equal(bare.code, exit, bare.said);
    assert.match(bare.said, new RegExp(`agentrun pi: --pane feat-x: the server's panes were not read: ${code}: ${message}\\n`));
    assert.doesNotMatch(bare.said, /need an existing agent/);
    assert.deepEqual(empty.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/widget/panes"]);
    assert.deepEqual(empty.seen.agents, []);
  }

  // Named panes on: the agent made after the read, then the pane started.
  const on = await projectServer(t, TOKEN, { agents: [{ agent_id: "pi", definition: { id: "pi" } }], panes: ON });
  const made = await paneOf(piPane, TOKEN, on.base, ["--pane", "feat-x"], env, git);
  assert.equal(made.code, 0, made.said);
  assert.deepEqual(on.seen.requests, ["GET /v2/agents?limit=100", "GET /v2/agents/pi/panes", "POST /v2/agents", "GET /v2/agents/widget/panes", "POST /v2/agents/widget/runs"]);
  assert.equal(made.pane.agent, "widget");
});

test("--pane NAME on an agent there whose panes read is refused (a 500, a 429): the start stops with the server's words, no run posted; a token refused exits 4", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("panes-read-refused");
  delete env.AGENTRUN_PI_AGENT;
  const git = checkout(dir, "git@github.com:acme/widget.git");
  for (const [status, code, message, exit] of [[500, "internal", "the store is down", 1], [429, "rate_limited", "too many requests", 1], [401, "unauthorized", "token refused", 4]]) {
    for (const [argv, gitDir] of [[["--agent", "widget"], undefined], [[], git]]) {
      const server = await projectServer(t, TOKEN, { agents: [WIDGET], panes: ON, panesRefuse: { status, code, message } });
      const out = await paneOf(piPane, TOKEN, server.base, [...argv, "--pane", "feat-x"], env, gitDir);
      assert.equal(out.code, exit, out.said);
      assert.match(out.said, new RegExp(`agentrun pi: --pane feat-x: the server's panes were not read: ${code}: ${message}\\n`));
      assert.deepEqual(server.seen.runs, [], "no run posted");
      assert.ok(!server.seen.requests.some((request) => request.endsWith("/runs")), server.seen.requests.join(", "));
    }
  }
  // An agent the server does not have, chosen with no checkout to go by: the start's own next step, not the 404 alone.
  const none = await projectServer(t, TOKEN, { panes: ON });
  const out = await paneOf(piPane, TOKEN, none.base, ["--pane", "feat-x"], env);
  assert.equal(out.code, 1, out.said);
  assert.match(out.said, /agentrun pi: --pane feat-x: the server's panes were not read: not_found: no agent pi\. Run agentrun pi in a checkout whose origin is on GitHub/);
  assert.deepEqual(none.seen.runs, []);
});

test("the exit line of every pane command (pi, claude, agy, codex) carries the --effort given, named or by run, and none not given", () => {
  for (const say of ["agentrun pi", "agentrun claude", "agentrun agy", "agentrun codex"]) {
    assert.equal(againCommand(say, { pane: "feat-x", effort: "high" }, "run-7", "widget"), `${say} --agent widget --pane feat-x --effort high`);
    assert.equal(againCommand(say, { pane: "feat-x", effort: "low", "max-cost-usd": "3", "base-url": "http://h/v2" }, "run-7", "widget"), `${say} --agent widget --pane feat-x --max-cost-usd 3 --effort low --base-url http://h/v2`);
    assert.equal(againCommand(say, { effort: "medium" }, "run-7"), `${say} --run run-7 --effort medium`);
    assert.equal(againCommand(say, { pane: "feat-x" }, "run-7", "widget"), `${say} --agent widget --pane feat-x`);
    assert.equal(againCommand(say, {}, "run-7"), `${say} --run run-7`);
  }
});

test("an agent's id is the server's (a dot taken, as widget.prod): --agent on pi, claude and agy, the checkout's agent, panes ls and rm; a run's id keeps its own letters", { timeout: 120_000 }, async (t) => {
  const { dir, env: base0 } = scratch("panes-dotted");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  delete env.AGENTRUN_PI_AGENT;
  delete env.AGENTRUN_CLAUDE_AGENT;
  delete env.AGENTRUN_AGY_AGENT;
  const DOTTED = { agent_id: "widget.prod", definition: { id: "widget.prod", repo: "acme/widget" } };
  const git = checkout(dir, "git@github.com:acme/widget.git");
  const off = "http://127.0.0.1:9/v2";
  for (const [word, choose] of [["pi", piPane], ["claude", claudePane], ["agy", agyPane]]) {
    // The command's own check: past it (to the terminal it needs) with widget.prod; refused before any request otherwise.
    const taken = await cli(env, [word, "--agent", "widget.prod", "--base-url", off]);
    assert.equal(taken.code, 2, taken.err);
    assert.doesNotMatch(taken.err, /not an id/, `${word}: ${taken.err}`);
    assert.match(taken.err, /terminal/);
    for (const [flag, bad] of [["--agent", ".widget"], ["--agent", "widget/x"], ["--agent", "w".repeat(129)], ["--run", "run.7"]]) {
      const refused = await cli(env, [word, flag, bad, "--base-url", off]);
      assert.equal(refused.code, 2, refused.err);
      assert.ok(refused.err.includes(`${flag} ${bad}: not an id.`), `${word} ${flag} ${bad}: ${refused.err}`);
    }
    // Its start, on --agent widget.prod, and on the checkout's agent widget.prod.
    for (const [argv, gitDir] of [[["--agent", "widget.prod"], undefined], [[], git]]) {
      const server = await projectServer(t, TOKEN, { agents: [DOTTED] });
      const out = await paneOf(choose, TOKEN, server.base, argv, env, gitDir);
      assert.equal(out.code, 0, out.said);
      assert.deepEqual(server.seen.runs.map((run) => run.agent), ["widget.prod"]);
      assert.equal(out.pane.agent, "widget.prod");
    }
  }

  // panes ls and rm: --agent widget.prod, and the checkout's agent widget.prod.
  const listed = await panesServer(t, { id: "widget.prod", agents: [DOTTED], panes: ON, removals: { "feat-x": [200, { name: "feat-x" }] } });
  for (const [argv, cwd] of [[["--agent", "widget.prod"], undefined], [[], join(dir, "repo")]]) {
    const ls = await cli(env, ["panes", "ls", ...argv, "--base-url", listed.base], cwd ? { cwd } : {});
    assert.equal(ls.code, 0, ls.err);
    const rm = await cli(env, ["panes", "rm", "feat-x", ...argv, "--base-url", listed.base], cwd ? { cwd } : {});
    assert.equal(rm.code, 0, rm.err);
    assert.match(rm.out, /of agent widget\.prod\.\n$/);
  }
  assert.ok(listed.seen.includes("GET /v2/agents/widget.prod/panes") && listed.seen.includes("DELETE /v2/agents/widget.prod/panes/feat-x"), listed.seen.join(", "));
  for (const bad of [".widget", "widget/x", "w".repeat(129)]) {
    const refused = await cli(env, ["panes", "ls", "--agent", bad, "--base-url", off]);
    assert.equal(refused.code, 2, refused.err);
    assert.ok(refused.err.includes(`--agent ${bad}: not an id.`), refused.err);
  }
});

test("--pane is checked before any request: a name the server would refuse, or beside --run", { timeout: 60_000 }, async () => {
  const { env } = scratch("panes-flags");
  for (const [argv, said] of [
    [["--pane", "Feat_X"], /--pane Feat_X: a pane's name is 1 to 32 lowercase letters, digits and dashes, starting with a letter or a digit\./],
    [["--pane", "feat-x", "--run", "run-7"], /agentrun claude takes --pane NAME \(a pane by its name\) or --run RUN_ID \(one already started\), not both\./],
  ]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["claude", ...argv, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, out.err);
    assert.match(out.err, said);
  }
  assert.ok(CLAUDE.help.some(([flag]) => flag === "--pane NAME"), "the help names --pane");
});

/** A server with `agents` (the agent widget), its panes (`panes`, a body; undefined: no such route, a bare 404; `listing`
 *  [status, body] a refusal of the read) and the removal of one: `removals[name]` its [status, body]; `route` "missing"
 *  answers every removal as serve's router does when it has no such route (404 `no route`), "method" with 405. `seen`
 *  every request. */
async function panesServer(t, { panes, listing, removals = {}, route, agents = [WIDGET], agentsRefusal, id = "widget" } = {}) {
  const at = `/v2/agents/${encodeURIComponent(id)}/panes`;
  const seen = [];
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk;
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    seen.push(`${req.method} ${req.url}`);
    const json = (status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "GET" && req.url.startsWith("/v2/agents?")) return agentsRefusal ? json(...agentsRefusal) : json(200, { agents, next_cursor: null });
    if (req.method === "GET" && req.url === at && listing) return json(...listing);
    if (req.method === "GET" && req.url === at && panes) return json(200, panes);
    const gone = req.url.startsWith(`${at}/`) && !req.url.slice(at.length + 1).includes("/") ? [req.url, req.url.slice(at.length + 1)] : null;
    if (req.method === "DELETE" && gone) {
      if (route === "missing") return json(404, { error: { code: "not_found", message: `no route ${req.url.slice(3)}` } });
      if (route === "method") return json(405, { error: { code: "method_not_allowed", message: `DELETE is not a method of ${req.url.slice(3)}` } });
      const [status, body] = removals[decodeURIComponent(gone[1])] ?? [404, { error: { code: "not_found", message: `agent widget has no pane ${decodeURIComponent(gone[1])}` } }];
      return json(status, body);
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2` };
}

test("agentrun panes ls: the agent's panes as a table (name, run, CLI, state, folder), the checkout's agent or --agent's", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("panes-ls");
  const git = checkout(dir, "https://github.com/acme/widget");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  const { seen, base } = await panesServer(t, {
    panes: {
      panes: [
        { name: "feat-x", run_id: "run-9", cli: "codex", state: "running", stopping: false, folder: "wt/widget/feat-x" },
        { name: "main", run_id: "run-7", cli: null, state: "parked", stopping: true, folder: "agents/widget/workspace" },
      ],
      max_panes: 4,
    },
  });
  const out = await cli({ ...env, GIT_DIR: git }, ["panes", "ls", "--base-url", base]);
  assert.equal(out.code, 0, out.err);
  assert.equal(out.out, [
    "Agent widget: 2 panes, at most 4 live at once.",
    "NAME    RUN    CLI    STATE              FOLDER",
    "feat-x  run-9  codex  running            wt/widget/feat-x",
    "main    run-7  ?      parked (stopping)  agents/widget/workspace",
    "",
  ].join("\n"));
  assert.deepEqual(seen, ["GET /v2/agents?limit=100", "GET /v2/agents/widget/panes"]);

  const named = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", base]);
  assert.equal(named.code, 0, named.err);
  assert.deepEqual(seen.slice(2), ["GET /v2/agents/widget/panes"], "--agent: no list of agents");

  const empty = await panesServer(t, { panes: { panes: [], max_panes: null } });
  const none = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", empty.base]);
  assert.equal(none.out, "Agent widget has no live panes (no maximum of live panes).\n");

  const older = await panesServer(t);
  const old = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", older.base]);
  assert.equal(old.code, 5);
  assert.match(old.err, /agentrun panes ls: this server doesn't list panes yet\./);

  const lost = await cli({ ...env, GIT_DIR: "/nonexistent-git-dir" }, ["panes", "ls", "--base-url", base], { cwd: dir });
  assert.equal(lost.code, 2);
  assert.match(lost.err, /agentrun panes ls: name the agent with --agent AGENT_ID, or run it in a checkout whose origin is on GitHub\./);
});

test("agentrun panes rm NAME: removed; the server's refusals said plainly (live, unknown, main); an older server's missing route said so", { timeout: 60_000 }, async (t) => {
  const { env: base0 } = scratch("panes-rm");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  const { seen, base } = await panesServer(t, {
    removals: {
      "feat-x": [200, { name: "feat-x", folder: "wt/widget/feat-x" }],
      live: [409, { error: { code: "pane_live", message: "Pane live is live (run run-9): stop it first.", details: { run_id: "run-9" } } }],
      main: [409, { error: { code: "pane_main", message: "main is the agent's own workspace folder: it is never removed." } }],
    },
  });
  const rm = (name, at = base) => cli(env, ["panes", "rm", name, "--agent", "widget", "--base-url", at]);

  const done = await rm("feat-x");
  assert.equal(done.code, 0, done.err);
  assert.equal(done.out, "Removed pane feat-x and its folder wt/widget/feat-x of agent widget.\n");
  assert.deepEqual(seen, ["DELETE /v2/agents/widget/panes/feat-x"]);

  const live = await rm("live");
  assert.equal(live.code, 1);
  assert.equal(live.err, `agentrun panes rm: pane live of agent widget was not removed: pane_live: Pane live is live (run run-9): stop it first. To end it: agentrun runs stop run-9 --base-url ${base}\n`);

  // The stop advice names the server this command did (--base-url, --data, quoted for a shell), never the token.
  const { dir } = scratch("panes-rm-target");
  const data = join(dir, "it's data");
  mkdirSync(data);
  const aimed = await cli(env, ["panes", "rm", "live", "--agent", "widget", "--base-url", base, "--data", data]);
  assert.equal(aimed.code, 1);
  assert.ok(aimed.err.endsWith(` To end it: agentrun runs stop run-9 --base-url ${base} --data '${data.replace("'", "'\\''")}'\n`), aimed.err);
  assert.ok(!aimed.err.includes(TOKEN), "no token in the advice");
  // The token kept in the config for this server, with none in the environment: the advice names the server, never it.
  const { AGENTRUN_API_KEY: _key, ...keyless } = env;
  const configHome = join(dir, "config-home");
  mkdirSync(join(configHome, "agentrun"), { recursive: true });
  writeFileSync(join(configHome, "agentrun", "config.json"), JSON.stringify({ base_url: base, api_key: TOKEN }), { mode: 0o600 });
  const kept = await cli({ ...keyless, XDG_CONFIG_HOME: configHome }, ["panes", "rm", "live", "--agent", "widget", "--base-url", base, "--data", data]);
  assert.equal(kept.code, 1, kept.err);
  assert.ok(kept.err.endsWith(` To end it: agentrun runs stop run-9 --base-url ${base} --data '${data.replace("'", "'\\''")}'\n`), kept.err);
  assert.ok(!kept.err.includes(TOKEN) && !kept.out.includes(TOKEN), "no token from the config in the advice");
  assert.doesNotMatch(kept.err, /--(token|api-key|key)\b|AGENTRUN_API_KEY/);
  // A relative --data, named in the advice as the absolute path it resolved to: the advice runs from any folder.
  const near = await cli(env, ["panes", "rm", "live", "--agent", "widget", "--base-url", base, "--data", "./it's data"], { cwd: dir });
  assert.equal(near.code, 1);
  assert.ok(near.err.endsWith(` To end it: agentrun runs stop run-9 --base-url ${base} --data '${data.replace("'", "'\\''")}'\n`), near.err);
  assert.doesNotMatch(aimed.err, /--(token|api-key)\b/);

  const unknown = await rm("gone");
  assert.equal(unknown.code, 1);
  assert.equal(unknown.err, "agentrun panes rm: agent widget has no pane gone to remove (not_found: agent widget has no pane gone). `agentrun panes ls` lists its panes.\n");

  const main = await rm("main");
  assert.equal(main.code, 1);
  assert.equal(main.err, "agentrun panes rm: pane main of agent widget was not removed: pane_main: main is the agent's own workspace folder: it is never removed.\n");

  for (const route of ["missing", "method"]) {
    const older = await panesServer(t, { route });
    const old = await rm("feat-x", older.base);
    assert.equal(old.code, 5, route);
    assert.equal(old.err, "agentrun panes rm: this server doesn't support deleting panes yet.\n", route);
  }

  const bad = await rm("Feat_X");
  assert.equal(bad.code, 2);
  assert.match(bad.err, /agentrun panes rm Feat_X: a pane's name is 1 to 32 lowercase letters/);
});

/** What a terminal would act on: C0 and C1 controls (but a line's end), line and paragraph separators, bidi controls. */
const ACTS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
/** A server's string meant to take over a terminal: a title set (OSC), a colour and a clear (CSI, its C1 form), a bidi
 *  override and a line separator. */
const HOSTILE = "\u001b]0;owned\u0007\u001b[31mred\u009b2J\u202eevil\u2028next";

test("every string the server sends is printed without what a terminal acts on: a refusal's code and message, a pane's cells, the checkout's agent id", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("panes-hostile");
  const git = checkout(dir, "https://github.com/acme/widget");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  const clean = (out, what) => {
    assert.doesNotMatch(out.out, ACTS, `${what}: stdout`);
    assert.doesNotMatch(out.err, ACTS, `${what}: stderr`);
  };

  const refusing = await panesServer(t, { listing: [500, { error: { code: HOSTILE, message: HOSTILE } }] });
  const ls = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", refusing.base]);
  assert.equal(ls.code, 1);
  assert.match(ls.err, /^agentrun panes ls: \]0;owned \[31mred 2J evil next: \]0;owned/);
  clean(ls, "ls refused");

  const table = await panesServer(t, { panes: { panes: [{ name: HOSTILE, run_id: HOSTILE, cli: HOSTILE, state: HOSTILE, stopping: false, folder: HOSTILE }], max_panes: null } });
  const listed = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", table.base]);
  assert.equal(listed.code, 0, listed.err);
  clean(listed, "ls cells");

  const removal = await panesServer(t, { removals: { live: [409, { error: { code: HOSTILE, message: HOSTILE } }] } });
  const rm = await cli(env, ["panes", "rm", "live", "--agent", "widget", "--base-url", removal.base]);
  assert.equal(rm.code, 1);
  clean(rm, "rm refused");

  const bound = await panesServer(t, { panes: ON, agents: [{ agent_id: HOSTILE, definition: { id: "x", repo: "acme/widget" } }] });
  const agent = await cli({ ...env, GIT_DIR: git }, ["panes", "ls", "--base-url", bound.base]);
  assert.equal(agent.code, 1);
  assert.match(agent.err, /agentrun panes ls: the agent bound to acme\/widget has an id this CLI can't use: /);
  assert.equal(agent.out, "");
  clean(agent, "the checkout's agent");

  const unlisted = await panesServer(t, { agentsRefusal: [500, { error: { code: HOSTILE, message: HOSTILE } }] });
  const lookup = await cli({ ...env, GIT_DIR: git }, ["panes", "ls", "--base-url", unlisted.base]);
  assert.equal(lookup.code, 1);
  assert.match(lookup.err, /^The agents were not listed: \]0;owned/);
  clean(lookup, "the agent lookup refused");
});

test("a token refused (401, 403) by the panes routes or the agent lookup exits 4, as every command's does, its words printable", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("panes-auth");
  const git = checkout(dir, "https://github.com/acme/widget");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  for (const status of [401, 403]) {
    const refusal = [status, { error: { code: status === 401 ? "unauthorized" : "forbidden", message: `refused\u001b[2J ${status}` } }];
    const { base } = await panesServer(t, { listing: refusal, removals: { "feat-x": refusal } });
    const ls = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", base]);
    assert.equal(ls.code, 4, `ls ${status}: ${ls.err}`);
    assert.equal(ls.err, `agentrun panes ls: ${refusal[1].error.code}: refused [2J ${status}\n`);
    const rm = await cli(env, ["panes", "rm", "feat-x", "--agent", "widget", "--base-url", base]);
    assert.equal(rm.code, 4, `rm ${status}: ${rm.err}`);
    assert.equal(rm.err, `agentrun panes rm: ${refusal[1].error.code}: refused [2J ${status}\n`);
    const lookup = await panesServer(t, { agentsRefusal: refusal });
    const bound = await cli({ ...env, GIT_DIR: git }, ["panes", "ls", "--base-url", lookup.base]);
    assert.equal(bound.code, 4, `lookup ${status}: ${bound.err}`);
  }
});

test("agentrun panes ls with no maximum lists 200,000 panes as one table", { timeout: 120_000 }, async (t) => {
  const { env: base0 } = scratch("panes-many");
  const panes = Array.from({ length: 200_000 }, (_, i) => ({ name: `p${i}`, run_id: `run-${i}`, cli: "codex", state: "running", stopping: false, folder: `wt/widget/p${i}` }));
  const { base } = await panesServer(t, { panes: { panes, max_panes: null } });
  const out = await cli({ ...base0, AGENTRUN_API_KEY: TOKEN }, ["panes", "ls", "--agent", "widget", "--base-url", base], { timeout: 100_000 });
  assert.equal(out.code, 0, out.err.slice(0, 2000));
  assert.equal(out.err, "");
  const lines = out.out.split("\n");
  assert.equal(lines.length, 200_003, "the summary, the header, each pane and the last newline");
  assert.equal(lines[199_999 + 2], "p199999  run-199999  codex  running  wt/widget/p199999");
});

test("a JSON 404 with no code is the server's own answer, not a missing route: rm and ls say it and exit 1, not 5", { timeout: 60_000 }, async (t) => {
  const { env: base0 } = scratch("panes-json-404");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  const { base } = await panesServer(t, { listing: [404, { detail: "no agent" }], removals: { "feat-x": [404, { detail: "no pane" }] } });
  const rm = await cli(env, ["panes", "rm", "feat-x", "--agent", "widget", "--base-url", base]);
  assert.equal(rm.code, 1, rm.err);
  assert.equal(rm.err, "agentrun panes rm: agent widget has no pane feat-x to remove (http_404: HTTP 404). `agentrun panes ls` lists its panes.\n");
  const ls = await cli(env, ["panes", "ls", "--agent", "widget", "--base-url", base]);
  assert.equal(ls.code, 1, ls.err);
  assert.equal(ls.err, "agentrun panes ls: http_404: HTTP 404\n");
});
