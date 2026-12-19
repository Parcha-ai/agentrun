// Named panes from the CLI (EXPERIMENTAL). Exercise unavailable names, listing and removal against stand-in servers.
// Successful starts and joins use the test terminal in codex.test.mjs.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { againCommand, PANE_NAME } from "../lib/pane.mjs";
import { checkout } from "./pane-support.mjs";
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

test("agentrun codex --pane refuses unavailable names before making an agent or starting a run", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("panes-start");
  const git = checkout(dir, "git@github.com:acme/widget.git");
  async function refused(options, exit, message, { agent, gitDir = git } = {}) {
    const { base, seen } = await panesServer(t, options);
    const args = agent ? ["--agent", agent] : [];
    const out = await cli({ ...env, GIT_DIR: gitDir, AGENTRUN_API_KEY: TOKEN, AGENTRUN_CODEX_AGENT: "codex" },
      ["codex", "--pane", "feat-x", "--base-url", base, "--codex", process.execPath, ...args]);
    assert.equal(out.code, exit, out.err);
    assert.match(out.err, message);
    // In a checkout with no --agent, the CLI first asks whether the server is AgentRun cloud (a 404 here: one's own).
    const list = agent || gitDir !== git ? [] : ["GET /v2/capabilities", "GET /v2/agents?limit=100"];
    assert.deepEqual(seen, [...list, `GET /v2/agents/${options.id ?? "widget"}/panes`], "only reads");
  }

  // Before binding a checkout, read the setting from the default agent or any listed agent.
  for (const id of ["codex", "gadget"]) {
    await refused({ id, agents: [{ agent_id: id, definition: { id } }], panes: { panes: [], max_panes: 1 } },
      1, /named panes are off on this server.*Start without --pane \(or with --pane main\)/);
  }
  // With no binding, a server missing the route needs different advice from one missing the agent.
  for (const agents of [[], [WIDGET]]) {
    await refused({ agents }, 1, /this server lists no panes, so it has no named panes\. Start without --pane for the agent's one pane\./);
  }
  await refused({ agents: [], listing: [404, { error: { code: "not_found", message: "no agent widget" } }] },
    1, /named panes need an existing agent: run once without --pane, or pass --agent\./);
  await refused({ id: "codex", listing: [404, { error: { code: "not_found", message: "no agent codex" } }] },
    1, /not_found: no agent codex\. Run agentrun codex in a checkout whose origin is on GitHub/, { gitDir: join(dir, "none") });

  for (const [status, code, message, exit] of [[500, "internal", "the store is down", 1], [429, "rate_limited", "too many requests", 1], [401, "unauthorized", "token refused", 4]]) {
    const listing = [status, { error: { code, message } }];
    const reason = new RegExp(`the server's panes were not read: ${code}: ${message}\\n`);
    await refused({ listing, agents: [] }, exit, reason);
    await refused({ listing, agents: [{ agent_id: "codex", definition: { id: "codex" } }], id: "codex" }, exit, reason);
    await refused({ listing }, exit, reason);
    await refused({ listing }, exit, reason, { agent: "widget" });
  }
});

test("the Codex exit line carries the --effort given, named or by run, and none not given", () => {
  const say = "agentrun codex";
  assert.equal(againCommand(say, { pane: "feat-x", effort: "high" }, "run-7", "widget"), `${say} --agent widget --pane feat-x --effort high`);
  assert.equal(againCommand(say, { pane: "feat-x", effort: "low", "max-cost-usd": "3", "base-url": "http://h/v2" }, "run-7", "widget"), `${say} --agent widget --pane feat-x --max-cost-usd 3 --effort low --base-url http://h/v2`);
  assert.equal(againCommand(say, { effort: "medium" }, "run-7"), `${say} --run run-7 --effort medium`);
  assert.equal(againCommand(say, { pane: "feat-x" }, "run-7", "widget"), `${say} --agent widget --pane feat-x`);
  assert.equal(againCommand(say, {}, "run-7"), `${say} --run run-7`);
});

test("panes ls and rm accept dotted agent ids with --agent and from the checkout", { timeout: 60_000 }, async (t) => {
  const { dir, env: base0 } = scratch("panes-dotted");
  const env = { ...base0, AGENTRUN_API_KEY: TOKEN };
  const DOTTED = { agent_id: "widget.prod", definition: { id: "widget.prod", repo: "acme/widget" } };
  checkout(dir, "git@github.com:acme/widget.git");
  const off = "http://127.0.0.1:9/v2";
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
    [["--pane", "feat-x", "--run", "run-7"], /agentrun codex takes --pane NAME \(a pane by its name\) or --run RUN_ID \(one already started\), not both\./],
  ]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["codex", ...argv, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, out.err);
    assert.match(out.err, said);
  }
  assert.match((await cli(env, ["codex", "--help"])).out, /--pane NAME/);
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
