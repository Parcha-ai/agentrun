// Named Projects (/v2/projects) and Missions (/v2/missions) over native Teams + Wakes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { serverStoreOnTarget } from "./store-target.mjs";
import { agent, answerFlow, flowAgent, follow, scratch, serve, withEnv } from "./support.mjs";
import { until } from "./trigger-support.mjs";
import { createProject, projectFolder } from "../dist/projects.js";
import { prepareRunProject } from "../dist/runner/project-folder.js";
import { refuseLocalProjects } from "../dist/shared-store.js";
import { openRunWorkspace } from "../dist/workspace/run-workspace.js";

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

test("mission responses redact secret-bearing titles and goals across mission and run endpoints", { timeout: 180_000 }, async (t) => {
  const serverSecret = `sk-proj-serversecret${randomBytes(12).toString("hex")}`;
  const userSecret = `sk-proj-usersecret${randomBytes(12).toString("hex")}`;
  const one = await boot(t, { teams: "1", extraEnv: { OPENAI_API_KEY: serverSecret } });

  const created = await one.api("POST", "/missions", {
    title: `Inspect key ${userSecret}`,
    goal: `Compare ${serverSecret} against ${userSecret} and summarize.`,
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const missionId = created.body.id;

  const payloads = [
    ["POST /missions", created.body],
    ["GET /missions", (await one.api("GET", "/missions")).body],
    ["GET /missions/{id}", (await one.api("GET", `/missions/${missionId}`)).body],
    ["GET /runs/{id}", (await one.api("GET", `/runs/${missionId}`)).body],
    ["GET /runs", (await one.api("GET", "/runs")).body],
  ];
  for (const [label, body] of payloads) {
    const raw = JSON.stringify(body);
    assert.equal(raw.includes(serverSecret), false, `${label} leaked serverSecret`);
    assert.equal(raw.includes(userSecret), false, `${label} leaked userSecret`);
  }
});

test("project creation, mission creation, and mission stop honor Idempotency-Key and last_message_id", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  withEnv(t, {
    AGENTRUN_RUN_WAKES: "1",
    AGENTRUN_RUN_TEAMS: "1",
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
  });
  await serverStoreOnTarget();
  const data = join(dir, "agents");
  const one = await serve(t, { data, runner: false });
  const rawPost = async (path, body, headers = {}) => {
    const res = await fetch(`${one.baseUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${one.token}`,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };

  // POST /projects idempotency + mismatch.
  const p1 = await rawPost("/projects", { name: "Idem Proj", slug: "idem-proj" }, { "idempotency-key": "proj-key-1" });
  assert.equal(p1.status, 201, JSON.stringify(p1.body));
  const p1Replay = await rawPost("/projects", { name: "Idem Proj", slug: "idem-proj" }, { "idempotency-key": "proj-key-1" });
  assert.equal(p1Replay.status, 201, JSON.stringify(p1Replay.body));
  assert.equal(p1Replay.body.id, p1.body.id);
  assert.equal(p1Replay.headers.get("idempotent-replayed"), "true");
  const p1Mismatch = await rawPost("/projects", { name: "Other Proj", slug: "other-proj" }, { "idempotency-key": "proj-key-1" });
  assert.equal(p1Mismatch.status, 409, JSON.stringify(p1Mismatch.body));
  assert.equal((await one.api("GET", "/projects")).body.projects.length, 1);

  // POST /missions idempotency + mismatch.
  const m1 = await rawPost("/missions", { goal: "Say hello", project_id: "idem-proj" }, { "idempotency-key": "mis-key-1" });
  assert.equal(m1.status, 202, JSON.stringify(m1.body));
  const m1Replay = await rawPost("/missions", { goal: "Say hello", project_id: "idem-proj" }, { "idempotency-key": "mis-key-1" });
  assert.equal(m1Replay.status, 202, JSON.stringify(m1Replay.body));
  assert.equal(m1Replay.body.id, m1.body.id);
  assert.equal(m1Replay.headers.get("idempotent-replayed"), "true");
  const m1Mismatch = await rawPost("/missions", { goal: "Different goal", project_id: "idem-proj" }, { "idempotency-key": "mis-key-1" });
  assert.equal(m1Mismatch.status, 409, JSON.stringify(m1Mismatch.body));
  assert.equal((await one.api("GET", "/missions")).body.missions.length, 1);

  const missionId = m1.body.id;

  // Send a message while the mission is still live, then verify stale last_message_id=none returns 412 and empty returns 422.
  const msg = await one.api("POST", `/runs/${missionId}/messages`, { content: "Follow up." });
  assert.equal(msg.status, 202, JSON.stringify(msg.body));

  const badEmpty = await rawPost(`/missions/${missionId}/stop?last_message_id=`, {});
  assert.equal(badEmpty.status, 422, JSON.stringify(badEmpty.body));
  const staleStop = await rawPost(`/missions/${missionId}/stop?last_message_id=none`, {});
  assert.equal(staleStop.status, 412, JSON.stringify(staleStop.body));

  // Matching last_message_id + Idempotency-Key succeeds and replays cleanly without interrupting a newer turn.
  const stopPath = `/missions/${missionId}/stop?last_message_id=${encodeURIComponent(msg.body.message_id)}`;
  const s1 = await rawPost(stopPath, {}, { "idempotency-key": "stop-key-1" });
  assert.equal(s1.status, 202, JSON.stringify(s1.body));
  assert.equal(s1.body.stopped, true);
  const s1Replay = await rawPost(stopPath, {}, { "idempotency-key": "stop-key-1" });
  assert.equal(s1Replay.status, 202, JSON.stringify(s1Replay.body));
  assert.equal(s1Replay.headers.get("idempotent-replayed"), "true");
  assert.equal(s1Replay.body.id, missionId);
});

test("prepareRunProject refreshes unchanged project files on later claims while preserving local edits", { timeout: 60_000 }, async (t) => {
  const one = await boot(t, { teams: "1" });
  await createProject(one.store, one.data, { name: "Shared Refresh", slug: "shared-refresh" });
  const projDir = join(one.data, "projects", "shared-refresh");
  await writeFile(join(projDir, "notes.md"), "v1\n", "utf8");
  await writeFile(join(projDir, "draft.md"), "d1\n", "utf8");

  await one.store.agents.create(
    { id: "refresh-lead", name: "Refresh Lead" },
    { id: "rev-refresh", kind: "agentic", body: { instructions: "Lead." } },
  );
  await one.store.runs.create(
    { id: "run-refresh", agentId: "refresh-lead", revisionId: "rev-refresh" },
    { body: { input: { content: "Go." }, project: { id: "shared-refresh", name: "Shared Refresh", description: null } } },
  );

  // Claim 1 seeds both files.
  const ws1 = await openRunWorkspace({ mode: 1, agentId: "refresh-lead", runId: "run-refresh", data: one.data, log: () => {} });
  const session1 = await prepareRunProject(one.store, one.data, "run-refresh", "shared-refresh", ws1.workspace);
  assert.ok(session1);
  assert.equal(new TextDecoder().decode(await ws1.workspace.read("project/notes.md", { offset: 0, length: 64 })), "v1\n");
  // Lead edits draft.md locally; notes.md stays untouched at v1.
  await ws1.workspace.write("project/draft.md", Buffer.from("d1-local\n", "utf8"));
  await ws1.end();

  // Specialist updates notes.md in the shared project folder to v2 before the lead wakes for claim 2.
  await writeFile(join(projDir, "notes.md"), "v2 from specialist\n", "utf8");

  // Claim 2 refreshes notes.md to v2, preserves local draft.md, and syncBack writes draft.md without clobbering notes.md.
  const ws2 = await openRunWorkspace({ mode: 1, agentId: "refresh-lead", runId: "run-refresh", data: one.data, log: () => {} });
  const session2 = await prepareRunProject(one.store, one.data, "run-refresh", "shared-refresh", ws2.workspace);
  assert.ok(session2);
  assert.equal(new TextDecoder().decode(await ws2.workspace.read("project/notes.md", { offset: 0, length: 64 })), "v2 from specialist\n");
  assert.equal(new TextDecoder().decode(await ws2.workspace.read("project/draft.md", { offset: 0, length: 64 })), "d1-local\n");
  await session2.syncBack();
  await ws2.end();

  assert.equal(await readFile(join(projDir, "notes.md"), "utf8"), "v2 from specialist\n");
  assert.equal(await readFile(join(projDir, "draft.md"), "utf8"), "d1-local\n");
});

test("workflow runs started with project_id seed project/ into the workflow run workspace", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64") });
  await serverStoreOnTarget();
  const data = join(dir, "agents");
  const one = await serve(t, { data });

  const proj = await one.api("POST", "/projects", { name: "Workflow Docs", slug: "wf-docs" });
  assert.equal(proj.status, 201);
  await writeFile(join(data, "projects", "wf-docs", "brief.md"), "Workflow project brief\n", "utf8");

  const wf = await one.api("POST", "/agents", flowAgent("wf-proj-agent", answerFlow()));
  assert.equal(wf.status, 201, JSON.stringify(wf.body));

  const started = await one.api("POST", "/agents/wf-proj-agent/runs", {
    input: { question: "Six times seven?" },
    project_id: "wf-docs",
  });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.equal(started.body.project_id, "wf-docs");

  await follow(one.api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
  const files = await one.api("GET", `/runs/${started.body.run_id}/files`);
  assert.equal(files.status, 200, JSON.stringify(files.body));
  assert.ok(files.body.files.some((f) => f.path === "project/brief.md"), JSON.stringify(files.body.files));
});

test("projects and missions are served on API-only servers and strictly isolated per workspace", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const SCOPED = randomBytes(24).toString("hex");
  const W1 = "org:acme.one_1";
  const W2 = "org:other-2";
  withEnv(t, {
    AGENTRUN_RUN_WAKES: "1",
    AGENTRUN_RUN_TEAMS: "1",
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
  });
  await serverStoreOnTarget();
  const data = join(dir, "agents");
  const server = await serve(t, {
    data,
    runner: false,
    apiOnly: true,
    tokens: [{ id: "v2", token: SCOPED }],
    workspaceTokens: ["v2"],
  });

  const reqIn = async (workspace, method, path, body) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${SCOPED}`,
        "agentrun-workspace": workspace,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch {}
    return { status: res.status, text, body: parsed };
  };

  // W1 creates a project and a mission.
  const p1 = await reqIn(W1, "POST", "/v2/projects", { name: "Shared Slug", slug: "shared-slug" });
  assert.equal(p1.status, 201, p1.text);
  await writeFile(join(projectFolder(data, "shared-slug", W1), "notes.md"), "W1 secret notes\n", "utf8");
  assert.equal((await reqIn(W1, "GET", "/v2/projects/shared-slug")).status, 200);
  assert.equal((await reqIn(W1, "GET", "/v2/projects/shared-slug/files")).status, 200);
  assert.equal((await reqIn(W1, "GET", "/v2/projects/shared-slug/files/notes.md?cut=run")).text, "W1 secret notes\n");

  const m1 = await reqIn(W1, "POST", "/v2/missions", { goal: "W1 mission", project_id: "shared-slug" });
  assert.equal(m1.status, 202, m1.text);
  assert.equal((await reqIn(W1, "GET", `/v2/missions/${m1.body.id}`)).status, 200);

  // W2 sees empty lists and gets 404 for W1's project, files, and mission.
  assert.deepEqual((await reqIn(W2, "GET", "/v2/projects")).body.projects, []);
  assert.deepEqual((await reqIn(W2, "GET", "/v2/missions")).body.missions, []);
  for (const [method, path, body] of [
    ["GET", "/v2/projects/shared-slug", undefined],
    ["GET", "/v2/projects/shared-slug/files", undefined],
    ["GET", "/v2/projects/shared-slug/files/notes.md", undefined],
    ["GET", `/v2/missions/${m1.body.id}`, undefined],
    ["POST", `/v2/missions/${m1.body.id}/stop`, {}],
  ]) {
    const theirs = await reqIn(W2, method, path, body);
    assert.equal(theirs.status, 404, `${method} ${path}: ${theirs.text}`);
  }

  // W2 can create its own project with the same slug and start its own mission without agent id collision.
  const p2 = await reqIn(W2, "POST", "/v2/projects", { name: "W2 Shared Slug", slug: "shared-slug" });
  assert.equal(p2.status, 201, p2.text);
  const m2 = await reqIn(W2, "POST", "/v2/missions", { goal: "W2 mission", project_id: "shared-slug" });
  assert.equal(m2.status, 202, m2.text);
  assert.notEqual(m2.body.lead_agent_id, m1.body.lead_agent_id);
  assert.deepEqual((await reqIn(W2, "GET", "/v2/missions")).body.missions.map((m) => m.id), [m2.body.id]);
  assert.deepEqual((await reqIn(W1, "GET", "/v2/missions")).body.missions.map((m) => m.id), [m1.body.id]);
  assert.equal((await reqIn(W1, "POST", `/v2/missions/${m1.body.id}/stop`, {})).status, 202);
  assert.equal((await reqIn(W2, "POST", `/v2/missions/${m2.body.id}/stop`, {})).status, 202);
});

test("single-host --no-runner allows local projects while sharedStore and Archil Mode 2 return 501", { timeout: 120_000 }, async (t) => {
  assert.throws(
    () => refuseLocalProjects("shared_store"),
    (err) => err?.code === "unsupported_here" && err?.status === 501 && err?.extra?.capability === "projects",
  );
  assert.throws(
    () => refuseLocalProjects("archil_mode"),
    (err) => err?.code === "unsupported_here" && err?.status === 501 && err?.extra?.capability === "projects",
  );

  // 1. Default single-host server-and-runner (--no-runner / runnerApart: true on Mode 1 shared --data) MUST allow Projects.
  const localDir = await scratch(t);
  withEnv(t, {
    AGENTRUN_RUN_WAKES: "1",
    AGENTRUN_RUN_TEAMS: "1",
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
  });
  await serverStoreOnTarget();
  const localServer = await serve(t, {
    data: join(localDir, "agents"),
    runner: false,
    runnerApart: true,
  });
  const localProj = await localServer.api("POST", "/projects", { name: "Single Host", slug: "single-host" });
  assert.equal(localProj.status, 201, JSON.stringify(localProj.body));
  assert.equal((await localServer.api("GET", "/projects/single-host")).status, 200);
  const localAgent = await localServer.api("POST", "/agents", agent("single-host-writer", { tools: [] }));
  assert.equal(localAgent.status, 201, JSON.stringify(localAgent.body));
  const localRun = await localServer.api("POST", "/agents/single-host-writer/runs", {
    input: { content: "Hi" },
    project_id: "single-host",
  });
  assert.equal(localRun.status, 202, JSON.stringify(localRun.body));
  const localMission = await localServer.api("POST", "/missions", {
    goal: "Work on single-host project",
    project_id: "single-host",
  });
  assert.equal(localMission.status, 202, JSON.stringify(localMission.body));

  // 2. Separate-disk Archil Mode 2 (API-only + runnerApart) refuses local project routes and project_id with 501,
  //    while keeping projectless missions available.
  const archilDir = await scratch(t);
  const SCOPED = randomBytes(24).toString("hex");
  const W1 = "org:acme.apart";
  withEnv(t, {
    AGENTRUN_RUN_WAKES: "1",
    AGENTRUN_RUN_TEAMS: "1",
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_ARCHIL_REGION: "aws-us-east-1",
    AGENTRUN_ARCHIL_S3_URL: "https://127.0.0.1:9",
    ARCHIL_API_KEY: "fake-test-key",
  });
  await serverStoreOnTarget();
  const data = join(archilDir, "agents");
  const server = await serve(t, {
    data,
    runner: false,
    runnerApart: true,
    apiOnly: true,
    tokens: [{ id: "v2", token: SCOPED }],
    workspaceTokens: ["v2"],
  });

  const req = async (method, path, body) => {
    const res = await fetch(`${server.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${SCOPED}`,
        "agentrun-workspace": W1,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  };

  for (const [method, path, body] of [
    ["GET", "/v2/projects", undefined],
    ["POST", "/v2/projects", { name: "Atlas", slug: "atlas" }],
    ["GET", "/v2/projects/atlas", undefined],
    ["GET", "/v2/projects/atlas/files", undefined],
    ["GET", "/v2/projects/atlas/files/notes.md", undefined],
    ["GET", "/v2/missions?project_id=atlas", undefined],
    ["POST", "/v2/missions", { goal: "Ship docs", project_id: "atlas" }],
  ]) {
    const res = await req(method, path, body);
    assert.equal(res.status, 501, `${method} ${path}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.error?.code, "unsupported_here");
    assert.equal(res.body.error?.capability, "projects");
  }

  const ag = await req("POST", "/v2/agents", { definition: { id: "apart-writer", name: "Apart Writer", instructions: "Write.", skills: [], tools: [] } });
  assert.equal(ag.status, 201, JSON.stringify(ag.body));
  const runWithProj = await req("POST", "/v2/agents/apart-writer/runs", { input: { content: "Hi" }, project_id: "atlas" });
  assert.equal(runWithProj.status, 501, JSON.stringify(runWithProj.body));
  assert.equal(runWithProj.body.error?.code, "unsupported_here");

  const mission = await req("POST", "/v2/missions", { goal: "Run without a local project" });
  assert.equal(mission.status, 202, JSON.stringify(mission.body));
  const listed = await req("GET", "/v2/missions");
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.missions.map((m) => m.id), [mission.body.id]);
});
