// Named Projects (/v2/projects) and Missions (/v2/missions) over native Teams + Wakes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, follow, scratch, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";

const FAUX_TEAM = new URL("./fixtures/faux-team.mjs", import.meta.url).pathname;

async function boot(t, { teams = "1", extraEnv = {} } = {}) {
  const dir = await scratch(t);
  const sealKey = randomBytes(32);
  withEnv(t, {
    AGENTRUN_RUN_WAKES: "1",
    AGENTRUN_RUN_TEAMS: teams,
    AGENTRUN_SEAL_KEY: sealKey.toString("base64"),
    ...extraEnv,
  });
  await serverStoreOnTarget();
  const data = join(dir, "agents");
  const serving = await serve(t, { data, faux: FAUX_TEAM, childRuns: {} });
  return { ...serving, dir, data };
}

test("projects CRUD, safe file listing/reading, secret cutting, and path traversal / symlink refusal", { timeout: 180_000 }, async (t) => {
  const secretValue = `sk-test-project-secret-${randomBytes(8).toString("hex")}`;
  const one = await boot(t, { extraEnv: { OPENAI_API_KEY: secretValue } });

  // Empty initially.
  const empty = await one.api("GET", "/projects");
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.deepEqual(empty.body, { projects: [] });

  // Create project with derived slug.
  const created = await one.api("POST", "/projects", {
    name: "Q3 Launch Plan",
    description: "Shared deliverables for Q3.",
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.id, "q3-launch-plan");
  assert.equal(created.body.slug, "q3-launch-plan");
  assert.equal(created.body.name, "Q3 Launch Plan");
  assert.equal(created.body.description, "Shared deliverables for Q3.");
  const projectDir = join(one.data, "projects", "q3-launch-plan");
  assert.equal(existsSync(projectDir), true);

  // Duplicate explicit slug returns 409; duplicate name without slug auto-dedupes; invalid slug returns 422; missing project returns 404.
  assert.equal((await one.api("POST", "/projects", { name: "Q3 Launch Plan", slug: "q3-launch-plan" })).status, 409);
  const second = await one.api("POST", "/projects", { name: "Q3 Launch Plan" });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.equal(second.body.slug, "q3-launch-plan-2");
  assert.equal((await one.api("POST", "/projects", { name: "Bad", slug: "../escape" })).status, 422);
  assert.equal((await one.api("GET", "/projects/missing-project")).status, 404);

  // GET /projects and GET /projects/{id}.
  const listed = await one.api("GET", "/projects");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.projects.map((p) => p.id).sort(), ["q3-launch-plan", "q3-launch-plan-2"]);
  const fetched = await one.api("GET", "/projects/q3-launch-plan");
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.slug, "q3-launch-plan");

  // Populate files: regular file, nested file with a server secret, dotfile, and outside symlink.
  await mkdir(join(projectDir, "notes"), { recursive: true });
  await writeFile(join(projectDir, "notes", "plan.md"), `# Plan\nSecret: ${secretValue}\n`, "utf8");
  await writeFile(join(projectDir, ".env"), "TOP_SECRET=1\n", "utf8");
  const outsideFile = join(one.dir, "outside.txt");
  await writeFile(outsideFile, "do not read", "utf8");
  await symlink(outsideFile, join(projectDir, "escape.txt"));

  // Listing includes notes/plan.md and excludes .env and symlink escape.
  const files = await one.api("GET", "/projects/q3-launch-plan/files");
  assert.equal(files.status, 200, JSON.stringify(files.body));
  assert.deepEqual(files.body.files.map((f) => f.path), ["notes/plan.md"]);

  // Reading with ?cut=server redacts server secrets; ?download=1 sends attachment header.
  const cutRes = await fetch(`${one.baseUrl}/projects/q3-launch-plan/files/notes/plan.md?cut=server`, {
    headers: { authorization: `Bearer ${one.token}` },
  });
  assert.equal(cutRes.status, 200);
  const cutText = await cutRes.text();
  assert.equal(cutText.includes(secretValue), false, cutText);
  assert.match(cutText, /# Plan/);

  const dlRes = await fetch(`${one.baseUrl}/projects/q3-launch-plan/files/notes/plan.md?download=1`, {
    headers: { authorization: `Bearer ${one.token}` },
  });
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get("content-disposition") ?? "", /attachment/);

  // Dotfile, traversal, and symlink escape are refused.
  const dot = await fetch(`${one.baseUrl}/projects/q3-launch-plan/files/.env`, {
    headers: { authorization: `Bearer ${one.token}` },
  });
  assert.equal(dot.status, 403);
  const trav = await fetch(`${one.baseUrl}/projects/q3-launch-plan/files/..%2Foutside.txt`, {
    headers: { authorization: `Bearer ${one.token}` },
  });
  assert.equal(trav.status, 400);
  const sym = await fetch(`${one.baseUrl}/projects/q3-launch-plan/files/escape.txt`, {
    headers: { authorization: `Bearer ${one.token}` },
  });
  assert.equal(sym.status, 404);
});

test("project_id on run start seeds project/ into run workspace and syncs written files back", { timeout: 180_000 }, async (t) => {
  const one = await boot(t);
  await one.api("POST", "/agents", agent("writer", { tools: ["read", "write"] }));
  const proj = await one.api("POST", "/projects", { name: "Alpha Docs", slug: "alpha-docs" });
  assert.equal(proj.status, 201);

  // Unknown project_id is 404; conflicting labels.project_id is 422.
  assert.equal((await one.api("POST", "/agents/writer/runs", { input: { content: "hi" }, project_id: "no-such" })).status, 404);
  assert.equal(
    (await one.api("POST", "/agents/writer/runs", { input: { content: "hi" }, project_id: "alpha-docs", labels: { project_id: "other" } })).status,
    422,
  );

  // Seed a file on disk, start a run that reads project/brief.md and writes project/summary.md.
  await writeFile(join(one.data, "projects", "alpha-docs", "brief.md"), "Seeded brief content\n", "utf8");
  const calls = JSON.stringify([
    ["read", { path: "project/brief.md" }],
    ["write", { path: "project/summary.md", content: "Updated by run\n" }],
  ]);
  const started = await one.api("POST", "/agents/writer/runs", {
    input: { content: `Calls ${calls}` },
    project_id: "alpha-docs",
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.project_id, "alpha-docs");
  assert.equal(started.body.labels?.project_id, "alpha-docs");

  await follow(one.api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });

  const synced = await readFile(join(one.data, "projects", "alpha-docs", "summary.md"), "utf8");
  assert.equal(synced, "Updated by run\n");

  const files = await one.api("GET", "/projects/alpha-docs/files");
  assert.deepEqual(files.body.files.map((f) => f.path).sort(), ["brief.md", "summary.md"]);
});

test("missions return 501 when native teams are disabled", { timeout: 180_000 }, async (t) => {
  const one = await boot(t, { teams: "0" });
  const list = await one.api("GET", "/missions");
  assert.equal(list.status, 200);
  assert.deepEqual(list.body, { missions: [], teams_enabled: false });

  const created = await one.api("POST", "/missions", { goal: "Ship the release" });
  assert.equal(created.status, 501, JSON.stringify(created.body));
  assert.equal(created.body.error?.code, "unsupported_here");
});

test("missions auto-ensure team-lead and specialist, expose team before workers spawn, share project folder, and stop cleanly", { timeout: 240_000 }, async (t) => {
  const one = await boot(t, { teams: "1" });
  const proj = await one.api("POST", "/projects", { name: "Atlas", slug: "atlas" });
  assert.equal(proj.status, 201);

  // Ask the team lead to spawn a specialist worker that writes into project/from-specialist.md.
  const workerCalls = JSON.stringify([["write", { path: "project/from-specialist.md", content: "Written by specialist\n" }]]);
  const leadCalls = JSON.stringify([
    ["team", { action: "start", agent_id: "specialist", name: "writer-1", content: `Calls ${workerCalls}` }],
  ]);

  const created = await one.api("POST", "/missions", {
    title: "Atlas Research",
    goal: `Calls ${leadCalls}`,
    project_id: "atlas",
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  assert.equal(created.body.lead_agent_id, "team-lead");
  assert.equal(created.body.title, "Atlas Research");
  assert.equal(created.body.project_id, "atlas");
  assert.equal(created.body.project?.slug, "atlas");
  assert.deepEqual(created.body.team, { workers: 0 });
  assert.deepEqual(created.body.run.team, { workers: 0 });
  assert.equal(created.body.run.mission?.title, "Atlas Research");
  assert.equal(created.body.run.project_id, "atlas");

  // Built-in agents were auto-ensured with team-lead (wildcard "*") and specialist, and zero "Commander" wording.
  const leadAgent = await one.api("GET", "/agents/team-lead");
  const specAgent = await one.api("GET", "/agents/specialist");
  assert.equal(leadAgent.status, 200);
  assert.equal(specAgent.status, 200);
  assert.equal(leadAgent.body.definition.approvals, "never");
  assert.equal(specAgent.body.definition.approvals, "never");
  assert.deepEqual(leadAgent.body.definition.tool_settings?.team?.agents, ["*"]);
  assert.ok(leadAgent.body.definition.tools.includes("team"));
  assert.ok(leadAgent.body.definition.tools.includes("wake"));
  assert.doesNotMatch(JSON.stringify(leadAgent.body), /commander|mission control/i);
  assert.doesNotMatch(JSON.stringify(specAgent.body), /commander|mission control/i);

  const missionId = created.body.id;

  // Wait for lead and spawned specialist worker to finish.
  await follow(one.api, missionId, ["completed"], { deadlineMs: 60_000 });
  const worker = await until(
    async () => (await one.store.runs.list({ labels: { started_by: missionId } }))[0],
    "the specialist worker run",
  );
  await follow(one.api, worker.id, ["completed"], { deadlineMs: 60_000 });

  // Specialist inherited the mission project folder and synced its output back to <data>/projects/atlas/.
  const synced = await readFile(join(one.data, "projects", "atlas", "from-specialist.md"), "utf8");
  assert.equal(synced, "Written by specialist\n");

  // GET /v2/missions and GET /v2/missions/{id} reflect the worker and project filter.
  const listAll = await one.api("GET", "/missions");
  assert.equal(listAll.status, 200);
  assert.equal(listAll.body.teams_enabled, true);
  assert.equal(listAll.body.missions.length, 1);
  assert.equal(listAll.body.missions[0].id, missionId);
  assert.equal(listAll.body.missions[0].team.workers, 1);

  const listFiltered = await one.api("GET", "/missions?project_id=atlas");
  assert.equal(listFiltered.body.missions.length, 1);
  const listOther = await one.api("GET", "/missions?project_id=other");
  assert.equal(listOther.body.missions.length, 0);

  const detail = await one.api("GET", `/missions/${missionId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.workers.length, 1);
  assert.equal(detail.body.workers[0].run_id, worker.id);

  // POST /v2/missions/{id}/stop succeeds cleanly (202 when wakes ended or stop accepted, 200 when already idle).
  const stopped = await one.api("POST", `/missions/${missionId}/stop`);
  assert.ok(stopped.status === 200 || stopped.status === 202, JSON.stringify(stopped.body));
  assert.equal(stopped.body.id, missionId);
  assert.equal(stopped.body.run_id, missionId);
  assert.equal(stopped.body.wakes_ended, 1);
});
