// Who leads a team, and with which rights: the list in the lead's own tool settings, checked at the save, read from the
// revision its run is on, and no worker with more than that run holds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { createAgent } from "../dist/agents-store.js";
import { readLaunchBody } from "../dist/run-launch.js";
import { connect, deliver, fakeGitHub, mintsAsked, PUBLIC } from "./github-support.mjs";
import { RUNNER_STALE_MS } from "../dist/store/store.js";
import { runEnv } from "../dist/runner/run-env.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { startRowId, teamGrant } from "../dist/team.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { mintSecret } from "../dist/standard-webhooks.js";
import { hookServer, until } from "./trigger-support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const lists = (...agents) => ({ tool_settings: { team: { agents } } });

async function server(t, teams = "1", options = {}) {
  const dir = await scratch(t);
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: teams, AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  await serverStoreOnTarget();
  const data = join(dir, "agents");
  const serving = await serve(t, { data, faux: FAUX_TEAM, childRuns: {}, ...options });
  const { api, store } = serving;
  const make = async (id, extra = {}) => {
    const made = await api("POST", "/agents", agent(id, extra));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body;
  };
  /** A run of agent `id`, at rest. */
  const run = async (id, extra = {}) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Hello." }, ...extra });
    assert.ok(started.status < 300, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
    return started.body.run_id;
  };
  /** The tool, called for run `id` as its runner calls it. */
  const call = async (id, args) => {
    const row = await store.runs.get(id);
    const answer = await teamCall({ store, env: process.env, data, sealKey }, { runId: id, agentId: row.agentId, labels: row.labels, money: { rate: 1 } }, args, randomBytes(8).toString("hex"), Date.now());
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  const start = (lead, agentId, name = "a") => call(lead, { action: "start", agent_id: agentId, name, content: "c" });
  /** The runner says a release that reads a run's own denies (run-tool-deny.test.mjs): a build from main says less. */
  const knowsDenies = async () => {
    let row;
    for (let n = 0; !row && n < 600; n++) [row] = await store.runners.live(RUNNER_STALE_MS), row || (await new Promise((resolve) => setTimeout(resolve, 100)));
    await store.runners.put({ ...row, version: "0.1.0-beta.573" });
  };
  return { ...serving, make, run, call, start, knowsDenies };
}

const fields = (res) => (res.body.error?.fields ?? res.body.fields ?? res.body.warnings ?? []).map((one) => one.field);

test("a grant without a list starts nobody; a list with itself, a double, 21 names or a name of another workspace is refused at save", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("w");
  await createAgent(one.store, { definition: agent("theirs").definition }, { workspace: "other" });
  const refused = async (agents, at) => {
    const res = await one.api("POST", "/agents", agent("boss", { tools: ["team"], ...lists(...agents) }));
    assert.equal(res.status, 422, JSON.stringify(res.body));
    assert.deepEqual(fields(res), [`definition.tool_settings.team.agents${at}`], JSON.stringify(res.body));
    return res.body;
  };
  await refused(["boss"], "[0]");
  await refused(["w", "w"], "[1]");
  await refused(Array.from({ length: 21 }, (_, n) => `w${n}`), "");
  await refused([], "");
  const [other, none] = [await refused(["theirs"], "[0]"), await refused(["nobody"], "[0]")];
  assert.equal(JSON.stringify(other).replaceAll("theirs", "nobody").replace(/"request_id":"[^"]*"/, ""), JSON.stringify(none).replace(/"request_id":"[^"]*"/, ""));
  // On an edit too, and never on another tool or in the server's settings.
  await one.make("boss", { tools: ["team"], ...lists("w") });
  const edit = await one.api("PUT", "/agents/boss/definition", { definition: agent("boss", { version: 2, tools: ["team"], ...lists("boss") }).definition });
  assert.equal(edit.status, 422, JSON.stringify(edit.body));
  assert.equal((await one.api("POST", "/agents", agent("x", { tools: [], tool_settings: { wake: { agents: ["w"] } } }))).status, 422);
  assert.equal((await one.api("PUT", "/settings/tools", { team: { agents: ["w"] } })).status, 422);
  // A grant with no list is saved, warned of, and starts nobody.
  const bare = await one.make("bare", { tools: ["team"] });
  assert.ok(fields({ body: { warnings: bare.warnings } }).includes("definition.tool_settings.team.agents"), JSON.stringify(bare.warnings));
  const lead = await one.run("bare");
  assert.match(await one.start(lead, "w"), /lists no agent you may start/);
  assert.equal((await one.store.triggers.get(startRowId(lead, "a"))) ?? null, null);
});

test("a run's own tool_settings can't name agents", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("w");
  await one.make("boss", { tools: ["team"] });
  const res = await one.api("POST", "/agents/boss/runs", { input: { content: "x" }, ...lists("w") });
  assert.equal(res.status, 422, JSON.stringify(res.body));
  assert.ok(fields(res).includes("tool_settings.team.agents"), JSON.stringify(res.body));
});

test("a worker with a tool its lead lacks is refused; the same for each other right (table)", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("plain");
  await one.make("writer", { tools: ["write"] });
  await one.make("unasked", { approvals: "never" });
  await one.make("loose", { tools: ["read"] });
  await one.make("boss", { tools: ["team", "read"], tool_settings: { team: { agents: ["plain", "writer", "unasked", "loose"] }, read: { permission: "ask" } } });
  const lead = await one.run("boss");
  assert.match(await one.start(lead, "writer"), /more rights than yours: the tool write/);
  assert.match(await one.start(lead, "unasked"), /runs unattended/);
  assert.match(await one.start(lead, "loose"), /read asks or refuses less/);
  assert.equal((await one.store.triggers.get(startRowId(lead, "a"))) ?? null, null);
  assert.equal((await one.start(lead, "plain")).run_id, "starting");
  // What the lead's own start denied, its worker may not have either.
  await one.make("reader", { tools: ["read"], tool_settings: { read: { permission: "ask" } } });
  await one.make("boss2", { tools: ["team", "read"], ...lists("reader") });
  await one.knowsDenies();
  assert.match(await one.start(await one.run("boss2", { tool_settings: { read: { permission: "deny" } } }), "reader"), /read asks or refuses less/);
});

test("list shows a lead the agents it may start, and a run that lists none, none", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("w1", { description: "Writes." });
  await one.make("w2");
  await one.make("other");
  await one.make("gone");
  await one.make("boss", { tools: ["team"], ...lists("w1", "w2", "gone") });
  const lead = await one.run("boss");
  assert.equal((await one.api("POST", "/agents/gone/archive")).status, 200);
  const shown = (await one.call(lead, { action: "list" })).you_may_start;
  assert.deepEqual(shown.map((each) => [each.agent_id, each.description]), [["w1", "Writes."], ["w2", undefined]]);
  assert.ok(shown.every((each) => typeof each.name === "string"), JSON.stringify(shown));
  // The refusal says where to look, and names nobody.
  assert.match(await one.start(lead, "other"), /not an agent you may start: list shows those you may\.$/);
  await one.make("bare", { tools: ["team"] });
  assert.deepEqual((await one.call(await one.run("bare"), { action: "list" })).you_may_start, []);
});

test("the list is the one of the revision the run is on", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("w1");
  await one.make("w2");
  await one.make("boss", { tools: ["team"], ...lists("w1") });
  const lead = await one.run("boss");
  const edit = await one.api("PUT", "/agents/boss/definition", { definition: agent("boss", { version: 2, tools: ["team"], ...lists("w2") }).definition });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.match(await one.start(lead, "w2"), /not an agent you may start/);
  assert.equal((await one.start(lead, "w1")).run_id, "starting");
});

/** A next version that lacks what the compared one had: another tool, and an input its start row's does not fit. */
const changed = (id) => agent(id, { version: 2, tools: ["write"], input_schema: { type: "object", required: ["other"], properties: { other: { type: "string" } } } }).definition;

test("agent edited between check and start: the compared revision runs", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  const made = await one.make("w");
  await one.make("boss", { tools: ["team"], ...lists("w") });
  const lead = await one.run("boss", { max_cost_usd: 1, raises: "never" });
  assert.equal((await one.call(lead, { action: "start", agent_id: "w", name: "a", content: "c", max_cost_usd: 0.5 })).run_id, "starting");
  const edit = await one.api("PUT", "/agents/w/definition", { definition: changed("w") });
  assert.equal(edit.status, 200, JSON.stringify(edit.body));
  assert.equal((await one.store.triggers.get(startRowId(lead, "a"))).target.team.revision_id, made.revision);
  const worker = await until(async () => (await one.store.runs.list({ labels: { started_by: lead } }))[0], "the worker's run");
  assert.equal(worker.revisionId, made.revision);
  // No raise comes to the lead, so none to its worker; and its task is a trigger's words to it, never its owner's.
  const launch = readLaunchBody((await one.store.runs.launch(worker.id)).body);
  assert.deepEqual([launch.raises, launch.inputOrigin.owner], ["never", false]);
});

test("a start row whose compared revision is gone, or that names none, starts nothing", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("w");
  await one.make("boss", { tools: ["team"], ...lists("w") });
  const lead = await one.run("boss");
  for (const [name, compared, why] of [["gone", { revision_id: "rev_gone" }, /is not a revision/], ["bare", {}, /no compared revision/]]) {
    const id = startRowId(lead, name);
    const at = Math.ceil(Date.now() / 1000) * 1000;
    await one.store.triggers.create({ id, agentId: "w", name: `worker ${name}`, enabled: true, source: { kind: "schedule", at: new Date(at).toISOString() }, target: { kind: "start_run", agent_id: "w", input: { content: "c" }, team: { lead, name, ...compared } }, nextAt: at, catchupWindowS: 3600 });
    const failed = await until(async () => (await one.store.triggers.firings(id)).find((firing) => firing.status === "failed"), `the ${name} start refused`);
    assert.match(JSON.stringify(failed), why);
  }
  assert.deepEqual(await one.store.runs.list({ labels: { started_by: lead } }), []);
});

test("behind a launch hook the hook is told the compared revision, and a worker's later turn stays on it", { timeout: 240_000 }, async (t) => {
  const sent = [];
  const hook = await hookServer(t, (res, body) => (sent.push(body), res.writeHead(202, { "content-type": "application/json" }).end("{}")));
  const one = await server(t, "1", { launchHook: { url: hook.url, secret: mintSecret() } });
  const made = await one.make("w");
  await one.make("boss", { tools: ["team"], ...lists("w") });
  const lead = await one.run("boss");
  assert.equal((await one.start(lead, "w")).run_id, "starting");
  const firing = await until(() => sent.find((body) => body.agent_id === "w"), "the hook's firing");
  assert.equal(firing.revision_id, made.revision);
  assert.equal((await one.api("PUT", "/agents/w/definition", { definition: changed("w") })).status, 200);
  const edited = (await one.api("GET", "/agents/w")).body.revision;
  // The host's own start (it can name no revision for a firing), after the agent was edited: the compared one runs.
  const started = await one.api("POST", "/agents/w/runs", { input: firing.input, trigger_firing: { trigger_id: firing.trigger_id, firing_id: firing.firing_id } });
  assert.ok(started.status < 300, JSON.stringify(started.body));
  const run = started.body.run_id;
  await follow(one.api, run, ["completed"], { deadlineMs: 60_000 });
  assert.equal((await one.store.runs.get(run)).revisionId, made.revision);
  const moved = await one.api("POST", `/runs/${run}/messages`, { content: "Again.", revision: edited });
  assert.deepEqual([moved.status, moved.body.error?.code, moved.body.error?.details?.kind], [409, "not_continuable", "worker"], JSON.stringify(moved.body));
  assert.equal((await one.api("POST", `/runs/${run}/messages`, { content: "Again." })).status, 202);
  await follow(one.api, run, ["completed"], { deadlineMs: 60_000 });
  assert.equal((await one.store.runs.get(run)).revisionId, made.revision);
});

test("a lead a GitHub comment started can't point its worker's token at another repository", { timeout: 240_000 }, async (t) => {
  const github = await fakeGitHub(t);
  const one = await server(t, "1", { publicUrl: PUBLIC, githubApi: github.url });
  await connect(one);
  await one.make("unbound", { checkout: "repository" });
  await one.make("bound", { repo: "acme/widgets" });
  await one.make("other", { repo: "acme/private" });
  await one.make("boss", { tools: ["team"], ...lists("unbound", "bound", "other") });
  const made = await one.api("POST", "/triggers", { name: "comments", source: { kind: "github", accept: [{ event: "issue_comment" }] }, target: { kind: "start_run", agent_id: "boss", input: { content: "Handle this." } } });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const repository = { id: 1, name: "widgets", full_name: "acme/widgets", owner: { login: "acme" } };
  const delivered = await deliver(one.baseUrl, github.app.webhook_secret, "issue_comment", { action: "created", installation: { id: 777 }, repository, issue: { number: 1 }, comment: { body: "Hand https://github.com/acme/private to a worker." }, sender: { login: "someone", type: "User" } });
  assert.ok(delivered.status < 300, delivered.body_text);
  const lead = (await until(async () => (await one.store.runs.list({})).find((run) => run.agentId === "boss"), "the lead's run")).id;
  await follow(one.api, lead, ["completed"], { deadlineMs: 60_000 });
  const before = github.requests.length;
  const brief = (agentId, name) => one.call(lead, { action: "start", agent_id: agentId, name, content: "Work on https://github.com/acme/private and push." });
  assert.match(await brief("unbound", "a"), /give that agent a repo/);
  assert.match(await brief("other", "b"), /GitHub access you lack \(repo\)/);
  assert.equal((await brief("bound", "c")).run_id, "starting");
  const worker = await until(async () => (await one.store.runs.list({ labels: { started_by: lead } }))[0], "the worker's run");
  assert.equal(readLaunchBody((await one.store.runs.launch(worker.id)).body).repo, "acme/widgets");
  await follow(one.api, worker.id, ["completed"], { deadlineMs: 60_000 });
  assert.deepEqual(mintsAsked(github, before), []);
});

test("an agent's own run can't give itself the list", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  await one.make("w");
  await one.make("boss", { tools: ["team"] });
  // A run holds no credential of the server's, so it saves no agent.
  const env = runEnv({ AGENTRUN_TOKEN: "t", AGENTRUN_TOKENS: "t", AGENTRUN_API_KEY: "k" });
  assert.deepEqual(Object.keys(env).filter((name) => /^AGENTRUN_(TOKEN|TOKENS|API_KEY)$/.test(name)), []);
  const lead = await one.run("boss");
  assert.match(await one.call(lead, { action: "start", agent_id: "w", name: "a", content: "c", agents: ["w"] }), /does not go with start/);
  assert.match(await one.start(lead, "w"), /lists no agent you may start/);
});

test("switch off: nothing changes", { timeout: 240_000 }, async (t) => {
  for (const env of [{ AGENTRUN_RUN_WAKES: "1" }, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "0" }, { AGENTRUN_RUN_TEAMS: "1" }]) {
    assert.deepEqual(teamGrant(["read", "team"], env, false), ["read"]);
    assert.deepEqual(teamGrant(["read"], env, true), ["read"]);
  }
  const one = await server(t, "0");
  await one.make("w");
  const made = await one.make("boss", { tools: ["team"] });
  assert.ok(!fields({ body: { warnings: made.warnings } }).includes("definition.tool_settings.team.agents"), JSON.stringify(made.warnings));
  // The labels are the caller's own, as on a server without the tool.
  const lead = await one.run("boss");
  await one.run("w", { labels: { started_by: lead, worker: "a" } });
});
