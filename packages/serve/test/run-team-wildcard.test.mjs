// Wildcard workspace agent delegation in `tool_settings.team.agents: ["*"]`:
// validates save rules, dynamic least-privilege filtering via team-rights.ts, workspace isolation,
// lead-exclusion (no worker leading a team), explicit-list preservation, and team bounds.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { createAgent } from "../dist/agents-store.js";
import { teamCall } from "../dist/runner/team-rows.js";
import { startRowId } from "../dist/team.js";
import { TEAM_AGENTS_MAX } from "../dist/team-list.js";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;
const lists = (...agents) => ({ tool_settings: { team: { agents } } });

async function server(t) {
  const dir = await scratch(t);
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_RUN_WAKES: "1", AGENTRUN_RUN_TEAMS: "1", AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  await serverStoreOnTarget();
  const data = join(dir, "agents");
  const serving = await serve(t, { data, faux: FAUX_TEAM, childRuns: {} });
  const { api, store } = serving;
  const make = async (id, extra = {}) => {
    const made = await api("POST", "/agents", agent(id, extra));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body;
  };
  const run = async (id, extra = {}) => {
    const started = await api("POST", `/agents/${id}/runs`, { input: { content: "Hello." }, ...extra });
    assert.ok(started.status < 300, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
    return started.body.run_id;
  };
  const call = async (id, args) => {
    const row = await store.runs.get(id);
    const answer = await teamCall(
      { store, env: process.env, data, sealKey },
      { runId: id, agentId: row.agentId, labels: row.labels, money: { rate: 1 } },
      args,
      randomBytes(8).toString("hex"),
      Date.now(),
    );
    const text = answer.output.map((part) => part.text).join("");
    return answer.isError ? text : JSON.parse(text);
  };
  const start = (lead, agentId, name = "a") => call(lead, { action: "start", agent_id: agentId, name, content: "c" });
  return { ...serving, make, run, call, start };
}

test('wildcard ["*"] saves cleanly, rejects duplicates, and filters workspace agents by rights and lead rules', { timeout: 240_000 }, async (t) => {
  const one = await server(t);

  // Duplicate wildcard is refused at save.
  const dup = await one.api("POST", "/agents", agent("dup-lead", { tools: ["team"], ...lists("*", "*") }));
  assert.equal(dup.status, 422, JSON.stringify(dup.body));

  // Workspace agents: qualifying workers, specialist, an archived worker, another lead, a higher-privilege worker,
  // and an agent in a different workspace.
  await one.make("alpha", { tools: ["read"], description: "Reads files." });
  await one.make("specialist", { tools: ["read"], description: "General specialist." });
  await one.make("archived-w", { tools: ["read"] });
  assert.equal((await one.api("POST", "/agents/archived-w/archive")).status, 200);
  await one.make("other-lead", { tools: ["team", "read"], ...lists("alpha") });
  await one.make("privileged", { tools: ["read", "write"] });
  await one.make("unattended", { tools: ["read"], approvals: "never" });
  await createAgent(one.store, { definition: agent("foreign", { tools: ["read"] }).definition }, { workspace: "other" });

  // Wildcard lead has ["team", "read"] with default ask approvals.
  await one.make("lead", { tools: ["team", "read"], ...lists("*") });
  const leadRun = await one.run("lead");

  // list() shows only qualifying non-self, non-lead, active, same-workspace agents, with specialist first.
  const listed = (await one.call(leadRun, { action: "list" })).you_may_start;
  assert.deepEqual(
    listed.map((a) => a.agent_id),
    ["specialist", "alpha"],
    JSON.stringify(listed),
  );

  // start() succeeds for qualifying workspace agents.
  const started = await one.start(leadRun, "alpha", "task-1");
  assert.equal(started.run_id, "starting", JSON.stringify(started));

  // start() refuses self, another lead agent, archived agent, foreign workspace agent, and higher-privilege agents.
  assert.match(await one.start(leadRun, "lead", "self-try"), /not an agent you may start|cannot start itself/i);
  assert.match(await one.start(leadRun, "other-lead", "lead-try"), /leads teams of its own/i);
  assert.match(await one.start(leadRun, "archived-w", "arch-try"), /archived|not an agent you may start/i);
  assert.match(await one.start(leadRun, "foreign", "foreign-try"), /not an agent you may start/i);
  assert.match(await one.start(leadRun, "privileged", "priv-try"), /more rights than yours: the tool write/);
  assert.match(await one.start(leadRun, "unattended", "unatt-try"), /runs unattended/);
  assert.equal((await one.store.triggers.get(startRowId(leadRun, "priv-try"))) ?? null, null);
});

test("wildcard list caps at TEAM_AGENTS_MAX and team open bound stays enforced while explicit lists stay exact", { timeout: 240_000 }, async (t) => {
  const one = await server(t);
  for (let i = 0; i < TEAM_AGENTS_MAX + 3; i++) {
    await one.make(`w-${String(i).padStart(2, "0")}`, { tools: ["read"] });
  }
  await one.make("specialist", { tools: ["read"] });

  // Wildcard lead sees at most TEAM_AGENTS_MAX (20) entries in list(), specialist first.
  await one.make("wild-lead", { tools: ["team", "read"], ...lists("*") });
  const wildRun = await one.run("wild-lead");
  const shown = (await one.call(wildRun, { action: "list" })).you_may_start;
  assert.equal(shown.length, TEAM_AGENTS_MAX);
  assert.equal(shown[0].agent_id, "specialist");

  // Open worker bound (5) still holds for wildcard leads.
  for (let i = 0; i < 5; i++) {
    const res = await one.start(wildRun, `w-0${i}`, `open-${i}`);
    assert.equal(res.run_id, "starting", JSON.stringify(res));
  }
  const over = await one.start(wildRun, "w-10", "open-extra");
  assert.equal(typeof over, "string");
  assert.match(over, /already has 5|open/i);

  // Explicit list keeps exact existing behavior: refuses unlisted agents.
  await one.make("strict-lead", { tools: ["team", "read"], ...lists("w-00") });
  const strictRun = await one.run("strict-lead");
  assert.match(await one.start(strictRun, "w-01", "nope"), /not an agent you may start/);
  assert.equal((await one.start(strictRun, "w-00", "ok")).run_id, "starting");
});
