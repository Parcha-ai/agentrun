// An agent's learning read in a workspace (the AgentRun-Workspace header on an API-only server): four reads are served,
// getAgentLearning, listLearningLog, readLearningFile and getRunLearning, each to the workspace's own agent or run with the
// body the whole server's token reads, and each answering another workspace's agent or run in the very words an id no row
// has gets. After a reset of the agent's learning (DELETE learning, by the token with no header) or a purge of the run
// that wrote a workflow (DELETE /runs/{id} in the workspace) they read what is left, never a copy of what went. A
// learning file is named inside the path's agent alone: a dot segment, its encoded forms, an absolute path or another
// agent's file of the same workspace never reads another file's bytes. Every other learning operation, each write and the
// cost read among them, stays 403 not_scoped in a workspace, and WORKSPACE_ROUTES holds no learning operation beyond the
// four.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { launchBody } from "../dist/run-launch.js";
import { putLearning } from "./learn-support.mjs";
import { answerFlow, call, serve } from "./support.mjs";

const { WORKSPACE_ROUTES, servedScoped } = await import("../dist/api-only.js");
const { ROUTES } = await import("../dist/server.js");

const SCOPED = randomBytes(24).toString("hex");
const OPERATOR = randomBytes(24).toString("hex");
const W1 = "org:acme.one_1";
const W2 = "org:other-2";

/** The learning reads a request in a workspace is served. */
const SERVED = ["getAgentLearning", "getRunLearning", "listLearningLog", "readLearningFile"];
/** The learning writes, each refused in a workspace. */
const WRITES = ["deleteAgentLearning", "approveLearningFile", "retireLearningFile", "restoreLearningFile", "putLearningCorrections", "startLearnedWorkflowReplay"];

/** An API-only server with learning on, no runner, and two tokens: `v2` (scoped: its every request names a workspace)
 *  and `ops` (the operator's, unscoped). `options` over those. */
const scopedServer = (t, options = {}) => serve(t, { runner: false, apiOnly: true, learning: "on", tokens: [{ id: "v2", token: SCOPED }, { id: "ops", token: OPERATOR }], workspaceTokens: ["v2"], ...options });

const portOf = (server) => Number(new URL(server.url).port);

/** One request sent as written, never folded (a dot segment and an encoded byte reach the server as sent): `workspace`
 *  the header (none when undefined), the scoped token with one, else the operator's. Its status, type, text and body. */
async function send(server, method, path, { workspace, body } = {}) {
  const headers = { authorization: `Bearer ${workspace === undefined ? OPERATOR : SCOPED}`, ...(workspace === undefined ? {} : { "agentrun-workspace": workspace }), ...(body === undefined ? {} : { "content-type": "application/json" }) };
  const answer = await call(portOf(server), { method, path, headers, body });
  return { status: answer.status, type: answer.headers["content-type"], text: answer.text, body: answer.json, etag: answer.headers.etag };
}
const inW1 = (server, method, path, options = {}) => send(server, method, path, { workspace: W1, ...options });
const inW2 = (server, method, path, options = {}) => send(server, method, path, { workspace: W2, ...options });
const unscoped = (server, method, path, options = {}) => send(server, method, path, options);

/** An answer as two answers that differ only in `id` (and the request id serve stamps on an error) compare equal: its
 *  status, type and body with `id` in a placeholder (none when `id` is undefined). */
const sameAs = (answer, id) => {
  const text = (id === undefined ? answer.text : answer.text.replaceAll(id, "<id>")).replaceAll(/req_[0-9a-f]{16}/g, "<request>");
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: answer.status, type: answer.type, body };
};

/** An id of the same form as `id` that no row has. */
const missingLike = (id) => `${id.slice(0, -6)}ffffff`;

/** A file's route segment: the path percent-encoded whole, as a client sends it. */
const fileSegment = (path) => encodeURIComponent(path);
const readmeOf = (name, said) => `---\nname: ${name}\ndescription: Answers a question, ${said}; use when asked\n---\n`;
/** Workflow `name`'s two files, each saying `said`, by path. */
const workflowAt = (name, said) => ({ [`workflows/${name}/README.md`]: readmeOf(name, said), [`workflows/${name}/workflow.json`]: JSON.stringify(answerFlow(`Answer the question, ${said}.`)) });

/** The four reads' paths for agent `agent`, its run `run` and its learning file `file`. */
const readsOf = (agent, run, file) => ({
  getAgentLearning: `/v2/agents/${agent}/learning`,
  listLearningLog: `/v2/agents/${agent}/learning/log`,
  readLearningFile: `/v2/agents/${agent}/learning/files/${fileSegment(file)}`,
  getRunLearning: `/v2/runs/${run}/learning`,
});

/** An agent W1 makes (learning on): its id. */
async function w1Agent(server, name = "W1 agent") {
  const made = await inW1(server, "POST", "/v2/agents", { body: { definition: { version: 1, name, instructions: "Answer.", skills: [], tools: [], learning: true } } });
  assert.equal(made.status, 201, made.text);
  return made.body.agent_id;
}

/** A run of agent `agentId` that ended, made in the store (no runner), so its purge and the agent's reset may go on. */
async function endedRun(server, agentId) {
  const id = `run_${randomBytes(8).toString("hex")}`;
  const revisionId = (await server.store.agents.get(agentId)).currentRevision;
  await server.store.runs.create({ id, agentId, revisionId }, { body: launchBody({ input: { content: "Q" }, title: "t", place: { mode: "runner" } }) });
  await server.store.runs.update(await server.store.claim(id, "runner-a", { leaseMs: 60_000 }), { state: "ended", costUsd: 0.1 });
  return id;
}

/** A run W1 starts on agent `agentId`, followed in W1 until it completed and its learning ended (the runner beside the
 *  server runs it on the faux model): its id. */
async function learnedRun(server, agentId) {
  const started = await inW1(server, "POST", `/v2/agents/${agentId}/runs`, { body: { input: { content: "What is six times seven?" } } });
  assert.equal(started.status, 202, started.text);
  const id = started.body.run_id;
  let read;
  for (const end = Date.now() + 90_000; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 100))) {
    read = await inW1(server, "GET", `/v2/runs/${id}`);
    if (read.body?.status === "completed" && !["seeded", "reflecting"].includes(read.body.learning?.state)) return id;
  }
  assert.fail(`W1's run ${id} completes and its learning ends: ${read?.text}`);
}

/** Each of the four reads of `paths` in `request`'s workspace, by name. */
const readAll = async (request, server, paths) => Object.fromEntries(await Promise.all(Object.entries(paths).map(async ([name, path]) => [name, await request(server, "GET", path)])));

test("a request in a workspace reads its own agent's learning, the log, a learning file and its run's learning, each the body the whole server's token reads", { timeout: 180_000 }, async (t) => {
  const mark = `W1-LEARNED-${randomBytes(6).toString("hex")}`;
  // A runner beside the server, so W1's run ends with its learning (its end-of-run turn) for getRunLearning to read.
  const server = await scopedServer(t, { runner: true });
  const agent = await w1Agent(server);
  const run = await learnedRun(server, agent);
  await putLearning(server.store, agent, { "corrections.md": `- ${mark}: six times seven is 42.`, ...workflowAt("answer", mark) }, { runId: "run-hand", reason: "learned by hand" });
  const paths = readsOf(agent, run, "workflows/answer/README.md");
  for (const name of SERVED) assert.equal(servedScoped(ROUTES, "GET", paths[name]), "served", name);
  const scoped = await readAll(inW1, server, paths);
  for (const [name, answer] of Object.entries(scoped)) assert.equal(answer.status, 200, `${name}: ${answer.text}`);
  // Each holds what the agent learned, so the comparison below is of a read with content.
  assert.ok(scoped.getAgentLearning.body.corrections.includes(mark), scoped.getAgentLearning.text);
  assert.deepEqual(scoped.getAgentLearning.body.workflows.map((one) => one.name), ["answer"], scoped.getAgentLearning.text);
  assert.ok(scoped.listLearningLog.body.items.length > 0, scoped.listLearningLog.text);
  assert.ok(scoped.readLearningFile.text.includes(mark), scoped.readLearningFile.text);
  assert.equal(scoped.getRunLearning.body?.run, run, scoped.getRunLearning.text);
  assert.ok(["merged", "dropped"].includes(scoped.getRunLearning.body.state), scoped.getRunLearning.text);
  // The token with no header on this server reads a run's learning (API_ONLY_ROUTES): the same body.
  assert.deepEqual(sameAs(await unscoped(server, "GET", paths.getRunLearning), run), sameAs(scoped.getRunLearning, run), "getRunLearning: the token with no header reads the same");
  await server.stop();

  // The whole server on the same data, read with its token: each body the same, byte for byte, its ETag too.
  const whole = await serve(t, { data: server.data, runner: false, learning: "on", tokens: [{ id: "ops", token: OPERATOR }] });
  const owner = await readAll(unscoped, whole, paths);
  for (const name of SERVED) {
    assert.equal(owner[name].status, 200, `${name}: ${owner[name].text}`);
    assert.deepEqual([scoped[name].status, scoped[name].type, scoped[name].text, scoped[name].etag], [owner[name].status, owner[name].type, owner[name].text, owner[name].etag], `${name}: the workspace reads what the whole server's token reads`);
  }
});

test("a request in a workspace reads another workspace's agent or run, through each of the four, in the very words an id no row has gets", { timeout: 180_000 }, async (t) => {
  const mark = `W1-ONLY-${randomBytes(6).toString("hex")}`;
  const server = await scopedServer(t);
  const agent = await w1Agent(server);
  const run = await endedRun(server, agent);
  await putLearning(server.store, agent, { "corrections.md": `- ${mark}.`, ...workflowAt("answer", mark) }, { runId: run, reason: "learned" });
  const file = "workflows/answer/README.md";
  const theirs = readsOf(agent, run, file);
  const missing = readsOf(missingLike(agent), missingLike(run), file);
  for (const name of SERVED) {
    const id = name === "getRunLearning" ? run : agent;
    const own = await inW1(server, "GET", theirs[name]);
    assert.equal(own.status, 200, `${name}: W1 reads its own: ${own.text}`);
    const foreign = await inW2(server, "GET", theirs[name]);
    const none = await inW2(server, "GET", missing[name]);
    const noneInW1 = await inW1(server, "GET", missing[name]);
    assert.equal(foreign.status, 404, `${name}: ${foreign.text}`);
    assert.ok(!foreign.text.includes(mark), `${name}: W2 is shown nothing W1's agent learned`);
    assert.deepEqual(sameAs(foreign, id), sameAs(none, missingLike(id)), `${name}: W1's ${name === "getRunLearning" ? "run" : "agent"} reads to W2 as an id no row has`);
    assert.deepEqual(sameAs(foreign, id), sameAs(noneInW1, missingLike(id)), `${name}: and as W1's own read of an id no row has`);
  }
});

test("after a reset of the agent's learning, the reads in a workspace show it empty: no workflow, no corrections, no log line, and a file read before is a 404", { timeout: 180_000 }, async (t) => {
  const mark = `RESET-${randomBytes(6).toString("hex")}`;
  const server = await scopedServer(t);
  const agent = await w1Agent(server);
  await putLearning(server.store, agent, { "corrections.md": `- ${mark}: corrected.`, ...workflowAt("answer", mark) });
  const file = "workflows/answer/README.md";
  const paths = readsOf(agent, "run_none", file);
  // Each of the three read once before the reset, so a read that kept a copy would answer it after.
  const before = await inW1(server, "GET", paths.readLearningFile);
  assert.deepEqual([before.status, before.text.includes(mark)], [200, true], before.text);
  const viewBefore = await inW1(server, "GET", paths.getAgentLearning);
  assert.deepEqual([viewBefore.status, viewBefore.body.corrections.includes(mark), viewBefore.body.workflows.map((one) => one.name)], [200, true, ["answer"]], viewBefore.text);
  assert.ok((await inW1(server, "GET", paths.listLearningLog)).body.items.length > 0, "the log has the save");
  const never = await inW1(server, "GET", `/v2/agents/${agent}/learning/files/${fileSegment("workflows/never/README.md")}`);
  assert.equal(never.status, 404, never.text);

  // The reset, by the backend's token with no header (API_ONLY_ROUTES serves it; a workspace's is refused: below).
  const reset = await unscoped(server, "DELETE", `/v2/agents/${agent}/learning`);
  assert.equal(reset.status, 204, reset.text);

  const view = await inW1(server, "GET", paths.getAgentLearning);
  assert.equal(view.status, 200, view.text);
  assert.deepEqual([view.body.main, view.body.corrections, view.body.workflows, view.body.log.items], [null, "", [], []], view.text);
  const log = await inW1(server, "GET", paths.listLearningLog);
  assert.deepEqual([log.status, log.body.items, log.body.total], [200, [], 0], log.text);
  const read = await inW1(server, "GET", paths.readLearningFile);
  assert.deepEqual(sameAs(read), sameAs(never), "a file read before the reset is the 404 a file never written is");
  for (const answer of [view, log, read]) assert.ok(!answer.text.includes(mark), `nothing of the reset learning: ${answer.text}`);
});

test("after a purge of the run that wrote a workflow, the reads in a workspace show the learning without it: its files 404, the view and the log hold none of its text, and an older workflow stays", { timeout: 180_000 }, async (t) => {
  const kept = `KEPT-${randomBytes(6).toString("hex")}`;
  const purged = `PURGED-${randomBytes(6).toString("hex")}`;
  const server = await scopedServer(t);
  const agent = await w1Agent(server);
  await putLearning(server.store, agent, workflowAt("kept", kept), { runId: "run-earlier", reason: "learned" });
  const run = await endedRun(server, agent);
  await putLearning(server.store, agent, workflowAt("gone", purged), { runId: run, reason: `learned ${purged}` });
  const paths = readsOf(agent, run, "workflows/gone/README.md");
  const keptPath = `/v2/agents/${agent}/learning/files/${fileSegment("workflows/kept/README.md")}`;
  /** Whether a log line is the purged run's save, or names one of its files. */
  const ofRun = (item) => item.by?.run === run || item.files.some((path) => path.startsWith("workflows/gone/"));
  // Each of the three read once before the purge, so a read that kept a copy would answer it after.
  const before = await inW1(server, "GET", paths.readLearningFile);
  assert.deepEqual([before.status, before.text.includes(purged)], [200, true], before.text);
  const viewBefore = await inW1(server, "GET", paths.getAgentLearning);
  assert.deepEqual([viewBefore.status, viewBefore.body.workflows.map((one) => one.name).sort()], [200, ["gone", "kept"]], viewBefore.text);
  const logBefore = await inW1(server, "GET", paths.listLearningLog);
  assert.deepEqual([logBefore.status, logBefore.body.items.some(ofRun), logBefore.text.includes(purged)], [200, true, true], logBefore.text);
  const never = await inW1(server, "GET", `/v2/agents/${agent}/learning/files/${fileSegment("workflows/never/README.md")}`);

  const purge = await inW1(server, "DELETE", `/v2/runs/${run}`);
  assert.equal(purge.status, 204, purge.text);

  for (const file of ["workflows/gone/README.md", "workflows/gone/workflow.json"]) {
    const read = await inW1(server, "GET", `/v2/agents/${agent}/learning/files/${fileSegment(file)}`);
    assert.deepEqual(sameAs(read), sameAs(never), `${file}: the purged run's file is the 404 a file never written is`);
  }
  const view = await inW1(server, "GET", paths.getAgentLearning);
  assert.equal(view.status, 200, view.text);
  assert.deepEqual(view.body.workflows.map((one) => one.name), ["kept"], view.text);
  const log = await inW1(server, "GET", paths.listLearningLog);
  assert.deepEqual([log.status, log.body.items.some(ofRun)], [200, false], log.text);
  assert.ok(log.body.items.some((item) => item.by?.run === "run-earlier"), `the earlier save stays in the log: ${log.text}`);
  const runLearning = await inW1(server, "GET", paths.getRunLearning);
  for (const answer of [view, log, runLearning]) assert.ok(!answer.text.includes(purged), `nothing of the purged run's text: ${answer.text}`);
  const stays = await inW1(server, "GET", keptPath);
  assert.deepEqual([stays.status, stays.text.includes(kept)], [200, true], stays.text);
});

/** The names a learning file read is tried under through agent `agent`'s route, each meant to reach agent `other`'s file
 *  `workflows/other/README.md` or a file outside the agent's learning, with the answer serve gives each. A path sent as
 *  written: `raw` is the whole route; any other is one segment after `/learning/files/`. A 400's `refused` names which of
 *  fileOf's refusals it is, each answered in one body: `place` (not a workflow's workflow.json or README.md), `folder`
 *  (a folder name WORKFLOW_NAME refuses) and `decode` (not percent-encoded right). */
const escapes = (agent, other) => [
  { what: "a ../ path, percent-encoded whole", segment: fileSegment(`../../${other}/learning/files/workflows/other/README.md`), status: 400, refused: "place" },
  { what: "its lowercase encoded form %2e%2e%2f", segment: `%2e%2e%2f%2e%2e%2f${other}%2flearning%2ffiles%2fworkflows%2fother%2fREADME.md`, status: 400, refused: "place" },
  { what: "..%2f, the dots plain", segment: `..%2f..%2f${other}%2flearning%2ffiles%2fworkflows%2fother%2fREADME.md`, status: 400, refused: "place" },
  { what: "a dot segment as the workflow's folder", segment: fileSegment("workflows/../README.md"), status: 400, refused: "folder" },
  { what: "an encoded dot segment as the workflow's folder", segment: "workflows%2f%2e%2e%2fworkflow.json", status: 400, refused: "folder" },
  { what: "a dot segment inside the workflows folder", segment: fileSegment("workflows/other/../other/README.md"), status: 400, refused: "place" },
  // Decoded once, never twice: a double-encoded name still holds `%2f` where a workflow's file has `/`.
  { what: "a ../ path double-encoded (%252e%252e%252f)", segment: `%252e%252e%252f%252e%252e%252f${other}%252flearning%252ffiles%252fworkflows%252fother%252fREADME.md`, status: 400, refused: "place" },
  { what: "a double-encoded dot segment as the workflow's folder", segment: "workflows%252f%252e%252e%252fworkflow.json", status: 400, refused: "place" },
  { what: "the other agent's file name double-encoded", segment: encodeURIComponent(fileSegment("workflows/other/README.md")), status: 400, refused: "place" },
  { what: "a name that is not percent-encoded right", segment: "workflows%2fother%2fREADME.md%E0%A4%A", status: 400, refused: "decode" },
  { what: "an absolute path", segment: fileSegment("/etc/passwd"), status: 400, refused: "place" },
  { what: "an absolute path to a workflow file", segment: fileSegment("/workflows/other/README.md"), status: 400, refused: "place" },
  { what: "the other agent's file by its own name", segment: fileSegment("workflows/other/README.md"), status: 404, as: "never" },
  { what: "a raw ../ path", raw: `/v2/agents/${agent}/learning/files/../../${other}/learning/files/${fileSegment("workflows/other/README.md")}`, status: 404 },
  { what: "a raw %2e%2e segment", raw: `/v2/agents/${agent}/learning/files/%2e%2e/%2e%2e/${other}/learning/files/${fileSegment("workflows/other/README.md")}`, status: 404 },
];

test("a learning file is read inside the path's agent alone: a dot segment, %2e%2e%2f, ..%2f, a double-encoded name, an absolute path and another agent's file of the same workspace each answer serve's refusal, never that file's bytes", { timeout: 180_000 }, async (t) => {
  const mine = `MINE-${randomBytes(6).toString("hex")}`;
  const secret = `OTHER-AGENT-${randomBytes(6).toString("hex")}`;
  const server = await scopedServer(t);
  const agent = await w1Agent(server);
  const other = await w1Agent(server, "W1 other agent");
  await putLearning(server.store, agent, workflowAt("answer", mine));
  await putLearning(server.store, other, { "corrections.md": `- ${secret}.`, ...workflowAt("other", secret) });
  // The other agent's file is there, and its own route reads it in the workspace.
  const theirs = await inW1(server, "GET", `/v2/agents/${other}/learning/files/${fileSegment("workflows/other/README.md")}`);
  assert.deepEqual([theirs.status, theirs.text.includes(secret)], [200, true], theirs.text);
  const never = await inW1(server, "GET", `/v2/agents/${agent}/learning/files/${fileSegment("workflows/never/README.md")}`);
  assert.equal(never.status, 404, never.text);
  /** By fileOf's refusal: the first probe's answer, which every other probe it refuses so answers. */
  const firstOf = new Map();
  for (const probe of escapes(agent, other)) {
    const path = probe.raw ?? `/v2/agents/${agent}/learning/files/${probe.segment}`;
    const answer = await inW1(server, "GET", path);
    assert.equal(answer.status, probe.status, `${probe.what} (${path}): ${answer.text}`);
    assert.ok(!answer.text.includes(secret) && !answer.text.includes(mine), `${probe.what}: no learning file's bytes`);
    if (probe.status === 400) assert.equal(answer.body?.error?.code, "bad_request", `${probe.what}: ${answer.text}`);
    if (probe.refused) {
      if (!firstOf.has(probe.refused)) firstOf.set(probe.refused, answer);
      assert.deepEqual(sameAs(answer), sameAs(firstOf.get(probe.refused)), `${probe.what}: the one 400 of fileOf's ${probe.refused} refusal`);
    }
    if (probe.as === "never") assert.deepEqual(sameAs(answer), sameAs(never), `${probe.what}: the 404 a file never written is`);
  }
  // Three refusals, three bodies: the folder's and the decode's words are their own, not the place's.
  assert.equal(new Set([...firstOf.values()].map((answer) => answer.body.error.message)).size, 3, [...firstOf.values()].map((answer) => answer.text).join("\n"));
  await server.stop();

  // The same names on the whole server, read with its token (no workspace): the same refusals, never the other's bytes.
  const whole = await serve(t, { data: server.data, runner: false, learning: "on", tokens: [{ id: "ops", token: OPERATOR }] });
  for (const probe of escapes(agent, other)) {
    const path = probe.raw ?? `/v2/agents/${agent}/learning/files/${probe.segment}`;
    const answer = await unscoped(whole, "GET", path);
    assert.ok(!answer.text.includes(secret) && !answer.text.includes(mine), `${probe.what}, no workspace: no learning file's bytes`);
    if (probe.raw) assert.ok([400, 404].includes(answer.status), `${probe.what}, no workspace: ${answer.status} ${answer.text}`);
    else assert.equal(answer.status, probe.status, `${probe.what}, no workspace: ${answer.text}`);
  }
});

test("every other learning operation, each write and the cost read among them, is 403 not_scoped in a workspace, and WORKSPACE_ROUTES holds no learning operation but the four", { timeout: 180_000 }, async (t) => {
  const mark = `STAYS-${randomBytes(6).toString("hex")}`;
  const server = await scopedServer(t);
  const agent = await w1Agent(server);
  const run = await endedRun(server, agent);
  await putLearning(server.store, agent, { "corrections.md": `- ${mark}.`, ...workflowAt("answer", mark) });
  // The learning operations, as the contract this server serves names them: every path under an agent's or a run's learning.
  const doc = await inW1(server, "GET", "/v2/openapi.json");
  assert.equal(doc.status, 200, doc.text);
  const ops = Object.entries(doc.body.paths).flatMap(([path, item]) => Object.entries(item).filter(([, op]) => op?.operationId).map(([method, op]) => ({ path, method: method.toUpperCase(), name: op.operationId }))).filter((op) => /\/(agents|runs)\/\{[^}]+\}\/learning(\/|$)/.test(op.path));
  const names = ops.map((op) => op.name).sort();
  const plain = (route) => route.pattern.source.replaceAll("\\/", "/");
  assert.deepEqual(names, ROUTES.filter((route) => /^\^\/(agents|runs)\/\(\[\^\/\]\+\)\/learning(\/|\$)/.test(plain(route))).map((route) => route.name).sort(), "the contract's learning operations are the server's learning routes");
  for (const name of [...SERVED, ...WRITES, "getLearningCost"]) assert.ok(names.includes(name), `${name} is a learning operation of the contract`);
  assert.deepEqual(names.filter((name) => WORKSPACE_ROUTES.has(name)), [...SERVED].sort(), "WORKSPACE_ROUTES holds the four learning reads and no other learning operation");
  const fill = (path) => path.replace(/^(\/v2)?/, "/v2").replace(/\{([^}]+)\}/g, (_, param) => (/agent/.test(param) ? agent : /run/.test(param) ? run : param === "file" ? fileSegment("workflows/answer/README.md") : "x1"));
  for (const op of ops.filter((one) => !SERVED.includes(one.name))) {
    const path = fill(op.path);
    assert.equal(servedScoped(ROUTES, op.method, path), "not_scoped", `${op.name} ${op.method} ${path}`);
    const answer = await inW1(server, op.method, path, op.method === "GET" || op.method === "DELETE" ? {} : { body: {} });
    assert.deepEqual([answer.status, answer.body?.error?.code, answer.body?.error?.details?.reason], [403, "forbidden", "not_scoped"], `${op.name}: ${answer.text}`);
    assert.equal(answer.body.error.message, `${path} is not served to a request in a workspace (AgentRun-Workspace).`, op.name);
  }
  // The refused reset wrote nothing: the agent's learning reads as it did.
  const view = await inW1(server, "GET", `/v2/agents/${agent}/learning`);
  assert.deepEqual([view.status, view.body.corrections.includes(mark), view.body.workflows.map((one) => one.name)], [200, true, ["answer"]], view.text);
});
