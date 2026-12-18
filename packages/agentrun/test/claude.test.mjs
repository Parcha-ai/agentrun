// `agentrun claude` (lib/claude.mjs): its flags, its first attach's ask, and the run it attaches to. The terminal it
// shows is pty-pane.mjs's (pty-pane.test.mjs); the pane's session, the real Claude Code under the runner's terminal host,
// is serve's claude-pane.test.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import { CLAUDE, claudeHello, claudePane } from "../lib/claude.mjs";
import { LOCAL } from "../lib/local.mjs";
import { checkout, paneOf, projectServer, silentServer } from "./pane-support.mjs";
import { cli, scratch } from "./support.mjs";

const TOKEN = "claude-test-token-0123456789";
const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
/** util-linux's script(1), which gives the command a terminal of its own; without it the exit test is skipped. */
const SCRIPT = spawnSync("script", ["--version"]).status === 0;

test("agentrun claude is a command of this CLI's, beside codex and pi", () => {
  assert.ok(LOCAL.includes(CLAUDE));
  assert.deepEqual(CLAUDE.command, ["claude"]);
  assert.match(CLAUDE.route, /attach\/claude/);
});

test("agentrun claude refuses before any request: both --agent and --run, a bad id, an argument but resume [ID], resume with --continue, an effort it has not, no terminal", { timeout: 60_000 }, async () => {
  const { env } = scratch("claude-flags");
  for (const args of [["--agent", "a", "--run", "b"], ["--run", "bad id"], ["--agent", "claude", "--effort", "xhigh"], ["continue"], ["resume", "bad id"], ["resume", "a", "b"], ["resume", "-c"], ["--max-cost-usd", "0"]]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["claude", ...args, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, `${args.join(" ")}: ${out.err}`);
  }
  const plain = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["claude", "--run", "run-7", "--base-url", "http://127.0.0.1:9/v2"]);
  assert.equal(plain.code, 2);
  assert.match(plain.err, /run it in a terminal/);
  const both = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["claude", "resume", "-c", "--base-url", "http://127.0.0.1:9/v2"]);
  assert.match(both.err, /resume or --continue, not both/, "a flag is checked before the terminal is");
});

test("the first attach's ask: a new conversation, as `claude` opens one; -c or --run the last; resume ID that conversation; resume alone Claude Code's pick", () => {
  assert.deepEqual(claudeHello({}, []), { pty: "new" });
  assert.deepEqual(claudeHello({ continue: true }, []), { pty: "last" });
  assert.deepEqual(claudeHello({ run: "run-9" }, []), { pty: "last" });
  assert.deepEqual(claudeHello({}, ["resume", "conv-42"]), { pty: "new", resume: "conv-42" });
  assert.deepEqual(claudeHello({ run: "run-9" }, ["resume"]), { pty: "new", pick: true });
});

test("agentrun claude's pane: in a GitHub checkout the repo's one agent (whichever CLI made it), else one made for Claude Code; a live pane joined; --run starts nothing", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("claude-pane-of");
  delete env.AGENTRUN_CLAUDE_AGENT;
  const git = checkout(dir, "git@github.com:acme/widget.git");
  const of = (base, argv, given, gitDir) => paneOf(claudePane, TOKEN, base, argv, given, gitDir);

  // The agent agentrun pi made for the repo is Claude Code's too.
  const bound = await projectServer(t, TOKEN, { agents: [{ agent_id: "widget", definition: { id: "widget", harness: "pi", repo: "acme/widget" } }] });
  const one = await of(bound.base, [], env, git);
  assert.equal(one.code, 0, one.said);
  assert.deepEqual(one.pane, { runId: "run-7", agent: "widget", hello: { pty: "new" } });
  assert.deepEqual(bound.seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs"]);
  assert.deepEqual(bound.seen.runs, [{ agent: "widget", body: { input: { content: "Claude Code · acme/widget" }, pane: "claude" } }]);
  assert.match(one.said, /agentrun claude: agent widget, bound to acme\/widget\n/);
  assert.match(one.said, /agentrun claude: run run-7\n/);

  // None bound: one made for Claude Code, on the default claude agent's sandbox and model.
  const bare = await projectServer(t, TOKEN, { agents: [{ agent_id: "claude", definition: { id: "claude", model: "anthropic/claude-sonnet-5-5", computer: { kind: "sandbox", provider: "archil" } } }] });
  const made = await of(bare.base, ["--effort", "high", "--max-cost-usd", "3"], env, git);
  assert.equal(made.code, 0, made.said);
  assert.deepEqual(bare.seen.agents, [{ definition: { id: "widget", name: "acme/widget", instructions: "You work on the GitHub repository acme/widget, checked out in /workspace.", harness: "claude-agent", computer: { kind: "sandbox", provider: "archil" }, model: "anthropic/claude-sonnet-5-5", repo: "acme/widget" } }]);
  assert.deepEqual(bare.seen.runs, [{ agent: "widget", body: { input: { content: "Claude Code · acme/widget" }, pane: "claude", effort: "high", max_cost_usd: 3 } }]);

  // The agent's pane live: joined, its last conversation gone on with.
  const live = await projectServer(t, TOKEN, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }], existing: true });
  const joined = await of(live.base, ["-c"], env, git);
  assert.equal(joined.code, 0, joined.said);
  assert.deepEqual(joined.pane, { runId: "run-7", agent: "widget", hello: { pty: "last" } });
  assert.match(joined.said, /agentrun claude: joining run run-7, the agent's live Claude Code\n/);

  // --run: no request.
  const quiet = await projectServer(t, TOKEN);
  assert.deepEqual((await of(quiet.base, ["--run", "run-9"], env, git)).pane, { runId: "run-9", hello: { pty: "last" } });
  assert.deepEqual((await of(quiet.base, ["--run", "run-9", "resume", "conv-1"], env, git)).pane, { runId: "run-9", hello: { pty: "new", resume: "conv-1" } });
  assert.deepEqual(quiet.seen.requests, []);

  // Outside a GitHub checkout: AGENTRUN_CLAUDE_AGENT, else the agent claude.
  const plain = await projectServer(t, TOKEN);
  assert.equal((await of(plain.base, [], env)).code, 0);
  assert.equal((await of(plain.base, [], { ...env, AGENTRUN_CLAUDE_AGENT: "mine" })).code, 0);
  assert.deepEqual(plain.seen.runs.map((run) => run.agent), ["claude", "mine"]);
  assert.deepEqual(plain.seen.requests.filter((r) => r.startsWith("GET")), [], "no agent list read outside a checkout");
});

test("coming back: the plain command that joins the agent's live pane, or --run, shows the conversation left (its last terminal); --new opens one beside it; a pane the command starts opens a new one", { timeout: 60_000 }, async (t) => {
  assert.deepEqual(claudeHello({}, [], true), { pty: "last" }, "joined: the conversation left");
  assert.deepEqual(claudeHello({ new: true }, [], true), { pty: "new" }, "--new: one beside it");
  assert.deepEqual(claudeHello({ run: "run-9", new: true }, []), { pty: "new" }, "--run --new: one beside it");
  assert.deepEqual(claudeHello({}, [], false), { pty: "new" }, "a pane started now has nothing to go back to");
  const { env } = scratch("claude-back");
  const of = (base, argv) => paneOf(claudePane, TOKEN, base, argv, env);
  const live = await projectServer(t, TOKEN, { agents: [{ agent_id: "claude", definition: { id: "claude" } }], existing: true });
  const back = await of(live.base, []);
  assert.equal(back.code, 0, back.said);
  assert.deepEqual(back.pane, { runId: "run-7", agent: "claude", hello: { pty: "last" } }, "the plain command, joining: the conversation left");
  assert.deepEqual((await of(live.base, ["--new"])).pane, { runId: "run-7", agent: "claude", hello: { pty: "new" } });
  const fresh = await projectServer(t, TOKEN, { agents: [{ agent_id: "claude", definition: { id: "claude" } }] });
  assert.deepEqual((await of(fresh.base, [])).pane, { runId: "run-7", agent: "claude", hello: { pty: "new" } }, "a pane started now: a new conversation");
});

test("agentrun claude --new refuses -c and resume, before any request", { timeout: 60_000 }, async () => {
  const { env } = scratch("claude-new-flags");
  for (const args of [["--new", "-c"], ["--new", "resume"], ["--new", "resume", "conv-1"]]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["claude", ...args, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, `${args.join(" ")}: ${out.err}`);
    assert.match(out.err, /--new .*not both/, `${args.join(" ")}: says --new goes alone`);
  }
});

test("agentrun claude and agy: a --max-cost-usd not applied is said again once the terminal is left (agy clears the screen it starts on), last before the leave's words", { timeout: 60_000, skip: SCRIPT ? false : "no script(1) here to give the command a terminal" }, async (t) => {
  for (const name of ["claude", "agy"]) {
    const silent = await silentServer(t, { cap: 2 });
    const base = silent.url.replace(/^ws/, "http").replace(/\/runs\/.*$/, "");
    const { env } = scratch(`${name}-cap-after`);
    const command = [process.execPath, BIN, name, "--run", "run-7", "--max-cost-usd", "5", "--base-url", base].map((word) => `'${word}'`).join(" ");
    const child = spawn("script", ["-qfec", command, "/dev/null"], { env: { ...env, AGENTRUN_API_KEY: TOKEN, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => child.exitCode === null && child.kill("SIGKILL"));
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    const end = Date.now() + 20_000;
    while (silent.held.length < 2 && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.stdin.write("\x1d");
    assert.equal(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 20_000))]), 0, `${name}: ${JSON.stringify(out)}`);
    const text = out.replace(/\r\n/g, "\n");
    const line = `agentrun ${name}: --max-cost-usd 5 is not applied: run run-7 keeps its cap of $2.00. To raise it: agentrun runs raise-cap run-7 --max-cost-usd 5\n`;
    assert.ok(text.includes(`${line}agentrun ${name}: run run-7's session goes on.`), `${name}: said again after the terminal: ${JSON.stringify(text)}`);
  }
});

test("agentrun claude exits once its terminal is gone, even when the server never answers the WebSocket's close", { timeout: 60_000, skip: SCRIPT ? false : "no script(1) here to give the command a terminal" }, async (t) => {
  // As `agentrun pi` and `agentrun agy` (pane.mjs leaveWith): Node's WebSocket waits for the server's answer to its close
  // with no bound, its socket holding the process open, so on a deployed server the command said how to attach again
  // and then did not exit for 20 s and more.
  const silent = await silentServer(t);
  const base = silent.url.replace(/^ws/, "http").replace(/\/runs\/.*$/, "");
  const { env } = scratch("claude-exit");
  const command = [process.execPath, BIN, "claude", "--run", "run-7", "--base-url", base].map((word) => `'${word}'`).join(" ");
  const child = spawn("script", ["-qfec", command, "/dev/null"], { env: { ...env, AGENTRUN_API_KEY: TOKEN, TERM: "xterm-256color" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.exitCode === null && child.kill("SIGKILL"));
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
  const until = async (check, what, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(out)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  };
  // Its probe of the session, then the terminal's own WebSocket.
  await until(() => silent.held.length >= 2, "the terminal's WebSocket");
  await new Promise((resolve) => setTimeout(resolve, 300));
  child.stdin.write("\x1d");
  await until(() => /To attach again: agentrun claude --run run-7/.test(out), "the leave's words");
  const within = (ms) => Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("still running"), ms))]);
  assert.equal(await within(5_000), 0, `the process exits with the command's code: ${JSON.stringify(out)}`);
  assert.equal(silent.held.length, 2, "no WebSocket opened again after the leave");
});

test("--max-cost-usd on a run already started (--run, or the agent's live pane joined) is said not applied, with the run's own cap and how to raise it; nothing changes the cap", { timeout: 60_000 }, async (t) => {
  const { env } = scratch("claude-cap-kept");
  delete env.AGENTRUN_CLAUDE_AGENT;
  const of = (base, argv) => paneOf(claudePane, TOKEN, base, argv, env);
  const said = async (run, argv) => {
    const server = await projectServer(t, TOKEN, { run });
    const got = await of(server.base, ["--run", "run-9", ...argv]);
    assert.equal(got.code, 0, got.said);
    const { capLine, ...pane } = got.pane;
    assert.deepEqual(pane, { runId: "run-9", hello: { pty: "last" } }, "the attach goes on as asked");
    assert.equal(capLine === undefined ? "" : `${capLine}\n`, got.said, "the line said is the one handed back, to say again after the terminal");
    return { said: got.said, requests: server.seen.requests };
  };

  // Asked above the run's cap: kept, and the raise named.
  const above = await said({ cap: 2 }, ["--max-cost-usd", "5"]);
  assert.equal(above.said, "agentrun claude: --max-cost-usd 5 is not applied: run run-9 keeps its cap of $2.00. To raise it: agentrun runs raise-cap run-9 --max-cost-usd 5\n");
  assert.deepEqual(above.requests, ["GET /v2/runs/run-9"], "the run is read, never patched");
  // Asked below it: kept, and a cap is never lowered.
  assert.equal((await said({ cap: 2 }, ["--max-cost-usd", "1"])).said, "agentrun claude: --max-cost-usd 1 is not applied: run run-9 keeps its cap of $2.00; a run's cap is raised, never lowered.\n");
  // A run with no cap.
  assert.equal((await said({ cap: null }, ["--max-cost-usd", "5"])).said, "agentrun claude: --max-cost-usd 5 is not applied: run run-9 was started with no cap and keeps none.\n");
  // The run's read refused: still said, with where to read the cap.
  assert.equal((await said({ status: 404 }, ["--max-cost-usd", "5"])).said, "agentrun claude: --max-cost-usd 5 is not applied: run run-9 was started already and keeps its own cap (agentrun runs get run-9 shows it).\n");
  // The run's read never answered: the attach waits a few seconds for it at most, then says the same.
  const begun = Date.now();
  const stalled = await Promise.race([said({ stall: true }, ["--max-cost-usd", "5"]), new Promise((resolve) => setTimeout(() => resolve({ said: "still waiting after 8 s" }), 8_000).unref())]);
  assert.equal(stalled.said, "agentrun claude: --max-cost-usd 5 is not applied: run run-9 was started already and keeps its own cap (agentrun runs get run-9 shows it).\n");
  assert.ok(Date.now() - begun < 8_000, `the attach went on after ${Date.now() - begun} ms`);
  // The cap asked for is the run's: nothing to say.
  assert.equal((await said({ cap: 2 }, ["--max-cost-usd", "2"])).said, "");
  // No --max-cost-usd: the run is not read.
  assert.deepEqual((await said({ cap: 2 }, [])).requests, []);

  // The agent's live pane joined with a cap: the same line, for the run joined.
  const live = await projectServer(t, TOKEN, { existing: true, run: { cap: 2 } });
  const joined = await of(live.base, ["--max-cost-usd", "5"]);
  assert.equal(joined.code, 0, joined.said);
  assert.match(joined.said, /agentrun claude: joining run run-7, the agent's live Claude Code\nagentrun claude: --max-cost-usd 5 is not applied: run run-7 keeps its cap of \$2\.00\. To raise it: agentrun runs raise-cap run-7 --max-cost-usd 5\n$/);
  assert.deepEqual(live.seen.requests, ["POST /v2/agents/claude/runs", "GET /v2/runs/run-7"]);

  // A run this command starts takes the cap at its start: no read, nothing said.
  const fresh = await projectServer(t, TOKEN, { run: { cap: 2 } });
  const started = await of(fresh.base, ["--max-cost-usd", "5"]);
  assert.equal(started.said, "agentrun claude: run run-7\n");
  assert.deepEqual(fresh.seen.requests, ["POST /v2/agents/claude/runs"]);
  assert.equal(fresh.seen.runs[0].body.max_cost_usd, 5);
});
