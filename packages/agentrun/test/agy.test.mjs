// `agentrun agy` (lib/agy.mjs, on pty-cli.mjs as `agentrun claude` is): its flags, its first attach's ask, and the run
// it attaches to. The terminal it shows is pty-pane.mjs's (pty-pane.test.mjs); the pane's session, the real agy under the
// runner's terminal host, is serve's agy-pane.test.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AGY, agyHello, agyPane } from "../lib/agy.mjs";
import { claudePane } from "../lib/claude.mjs";
import { piPane } from "../lib/pi.mjs";
import { LOCAL } from "../lib/local.mjs";
import { checkout, paneOf, projectServer } from "./pane-support.mjs";
import { cli, scratch } from "./support.mjs";

const TOKEN = "agy-test-token-0123456789";

test("agentrun agy is a command of this CLI's, beside codex, pi and claude", () => {
  assert.ok(LOCAL.includes(AGY));
  assert.deepEqual(AGY.command, ["agy"]);
  assert.match(AGY.route, /attach\/agy$/);
  assert.match(AGY.help.find(([flag]) => flag === "resume [ID]")[1], /new conversation, where agy's \/resume lists/, "agy has no flag for its own list");
});

test("agentrun agy refuses before any request: both --agent and --run, a bad id, an argument but resume [ID], resume with --continue, an effort it has not, no terminal", { timeout: 60_000 }, async () => {
  const { env } = scratch("agy-flags");
  for (const args of [["--agent", "a", "--run", "b"], ["--run", "bad id"], ["--agent", "agy", "--effort", "xhigh"], ["continue"], ["resume", "bad id"], ["resume", "a", "b"], ["resume", "-c"], ["--max-cost-usd", "0"]]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["agy", ...args, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, `${args.join(" ")}: ${out.err}`);
  }
  const plain = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["agy", "--run", "run-7", "--base-url", "http://127.0.0.1:9/v2"]);
  assert.equal(plain.code, 2);
  assert.match(plain.err, /agentrun agy shows agy's terminal: run it in a terminal/);
});

test("the first attach's ask: a new conversation; -c or --run the last; resume ID that conversation; resume alone a pick, which agy opens as a new one", () => {
  assert.deepEqual(agyHello({}, []), { pty: "new" });
  assert.deepEqual(agyHello({ continue: true }, []), { pty: "last" });
  assert.deepEqual(agyHello({ run: "run-9" }, []), { pty: "last" });
  assert.deepEqual(agyHello({}, ["resume", "4f1c-aa"]), { pty: "new", resume: "4f1c-aa" });
  assert.deepEqual(agyHello({}, ["resume"]), { pty: "new", pick: true });
});

test("agentrun agy's pane: in a GitHub checkout the repo's one agent, else one made for agy; outside one AGENTRUN_AGY_AGENT, else the agent agy", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("agy-pane-of");
  delete env.AGENTRUN_AGY_AGENT;
  const git = checkout(dir, "git@github.com:acme/widget.git");
  const of = (base, argv, given, gitDir) => paneOf(agyPane, TOKEN, base, argv, given, gitDir);

  const bound = await projectServer(t, TOKEN, { agents: [{ agent_id: "widget", definition: { id: "widget", harness: "pi", repo: "acme/widget" } }] });
  const one = await of(bound.base, [], env, git);
  assert.equal(one.code, 0, one.said);
  assert.deepEqual(bound.seen.runs, [{ agent: "widget", body: { input: { content: "agy · acme/widget" }, pane: "agy" } }]);
  assert.match(one.said, /agentrun agy: run run-7\n/);

  const bare = await projectServer(t, TOKEN, { agents: [{ agent_id: "agy", definition: { id: "agy", model: "agent-model/gemini-4-neon", computer: { kind: "sandbox", provider: "archil" } } }] });
  const made = await of(bare.base, ["--effort", "low"], env, git);
  assert.equal(made.code, 0, made.said);
  assert.deepEqual(bare.seen.agents, [{ definition: { id: "widget", name: "acme/widget", instructions: "You work on the GitHub repository acme/widget, checked out in /workspace.", harness: "agy", computer: { kind: "sandbox", provider: "archil" }, model: "agent-model/gemini-4-neon", repo: "acme/widget" } }]);
  assert.deepEqual(bare.seen.runs, [{ agent: "widget", body: { input: { content: "agy · acme/widget" }, pane: "agy", effort: "low" } }]);

  const live = await projectServer(t, TOKEN, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }], existing: true });
  const joined = await of(live.base, ["-c"], env, git);
  assert.equal(joined.code, 0, joined.said);
  assert.match(joined.said, /agentrun agy: joining run run-7, the agent's live agy\n/);

  const plain = await projectServer(t, TOKEN);
  assert.equal((await of(plain.base, [], env)).code, 0);
  assert.equal((await of(plain.base, [], { ...env, AGENTRUN_AGY_AGENT: "mine" })).code, 0);
  assert.deepEqual(plain.seen.runs.map((run) => run.agent), ["agy", "mine"]);
});

test("a refused pane start is said as the command's own line, as its other lines are: agentrun agy (claude, pi): the run was not started: the server's words", { timeout: 60_000 }, async (t) => {
  const { env } = scratch("pane-refused-say");
  const message = "This agent's pane (run run-6) is still stopping: start again once it has ended (agentrun runs get run-6 shows it).";
  const server = await projectServer(t, TOKEN, { refuse: { status: 409, code: "agent_not_runnable", message } });
  for (const [name, choose] of [["agy", agyPane], ["claude", claudePane], ["pi", piPane]]) {
    const out = await paneOf(choose, TOKEN, server.base, ["--agent", "dog"], env).catch((error) => ({ error }));
    const said = String(out.said ?? "") + String(out.error?.message ?? "");
    assert.ok(said.includes(`agentrun ${name}: the run was not started: agent_not_runnable: ${message}`), `${name}: ${said}`);
    assert.equal(out.pane, undefined, `${name}: no pane`);
  }
  assert.equal(server.seen.runs.length, 3, "one start each, refused");
});

test("coming back: the plain command that joins the agent's live pane, or --run, shows the conversation left (its last terminal); --new opens one beside it; a pane the command starts opens a new one", { timeout: 60_000 }, async (t) => {
  assert.deepEqual(agyHello({}, [], true), { pty: "last" }, "joined: the conversation left");
  assert.deepEqual(agyHello({ new: true }, [], true), { pty: "new" }, "--new: one beside it");
  assert.deepEqual(agyHello({ run: "run-9", new: true }, []), { pty: "new" }, "--run --new: one beside it");
  assert.deepEqual(agyHello({}, [], false), { pty: "new" }, "a pane started now has nothing to go back to");
  const { env } = scratch("agy-back");
  const of = (base, argv) => paneOf(agyPane, TOKEN, base, argv, env);
  const live = await projectServer(t, TOKEN, { agents: [{ agent_id: "agy", definition: { id: "agy" } }], existing: true });
  const back = await of(live.base, []);
  assert.equal(back.code, 0, back.said);
  assert.deepEqual(back.pane, { runId: "run-7", agent: "agy", hello: { pty: "last" } }, "the plain command, joining: the conversation left");
  assert.deepEqual((await of(live.base, ["--new"])).pane, { runId: "run-7", agent: "agy", hello: { pty: "new" } });
  const fresh = await projectServer(t, TOKEN, { agents: [{ agent_id: "agy", definition: { id: "agy" } }] });
  assert.deepEqual((await of(fresh.base, [])).pane, { runId: "run-7", agent: "agy", hello: { pty: "new" } }, "a pane started now: a new conversation");
});

test("agentrun agy --new refuses -c and resume, before any request", { timeout: 60_000 }, async () => {
  const { env } = scratch("agy-new-flags");
  for (const args of [["--new", "-c"], ["--new", "resume"], ["--new", "resume", "conv-1"]]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["agy", ...args, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, `${args.join(" ")}: ${out.err}`);
    assert.match(out.err, /--new .*not both/, `${args.join(" ")}: says --new goes alone`);
  }
});
