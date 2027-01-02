// Archiving, a route of this server outside the /v2 contract: an archived agent or run is hidden from the lists and kept
// with its history. Every read by id still answers, with archived_at; /usage still counts it; DELETE stays 405.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { agent, follow, scratch, serve, startRun } from "./support.mjs";

import { serverStoreOnTarget } from "./store-target.mjs";

beforeEach(serverStoreOnTarget);

const ids = (list, key) => list.map((item) => item[key]);

/** A server with two agents, each with one completed run. */
async function two(t) {
  const server = await serve(t);
  const kept = await startRun(server.api, "kept", "What is six times seven?");
  const old = await startRun(server.api, "old", "What is six times seven?");
  for (const run of [kept, old]) await follow(server.api, run.run_id, ["completed"]);
  return { ...server, kept: kept.run_id, old: old.run_id };
}

test("archiving an agent hides it and its runs from every list, keeps every read by id, lists it under ?archived=true, still counts its spend in /usage, and unarchiving brings them back", async (t) => {
  const { api, kept, old } = await two(t);
  const spent = (await api("GET", "/usage")).body.total_usd;
  const archived = await api("POST", "/agents/old/archive");
  assert.equal(archived.status, 200, JSON.stringify(archived.body));
  assert.equal(archived.body.agent_id, "old");
  assert.match(archived.body.archived_at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(ids((await api("GET", "/agents")).body.agents, "agent_id"), ["kept"]);
  assert.deepEqual(ids((await api("GET", "/runs")).body.runs, "run_id"), [kept]);
  assert.deepEqual((await api("GET", "/agents/old/runs")).body.runs, []);
  const read = await api("GET", "/agents/old");
  assert.deepEqual([read.status, read.body.archived_at], [200, archived.body.archived_at]);
  const run = await api("GET", `/runs/${old}`);
  assert.deepEqual([run.status, run.body.archived_at, run.body.status], [200, archived.body.archived_at, "completed"]);
  assert.equal((await api("GET", `/runs/${old}/timeline`)).status, 200);
  assert.equal((await api("GET", "/agents/kept")).body.archived_at, null);
  assert.deepEqual(ids((await api("GET", "/agents?archived=true")).body.agents, "agent_id"), ["old"]);
  assert.deepEqual(ids((await api("GET", "/runs?archived=true")).body.runs, "run_id"), [old]);
  assert.deepEqual(ids((await api("GET", "/agents/old/runs?archived=true")).body.runs, "run_id"), [old]);
  assert.deepEqual(ids((await api("GET", "/agents?archived=false")).body.agents, "agent_id"), ["kept"]);
  const bad = await api("GET", "/runs?archived=yes");
  assert.deepEqual([bad.status, bad.body.error.code], [400, "bad_request"]);
  // The spend happened: /usage counts a run archived, and a run of an archived agent.
  assert.equal((await api("POST", `/runs/${old}/archive`)).status, 200);
  assert.equal((await api("GET", "/usage")).body.total_usd, spent);
  assert.deepEqual(ids((await api("GET", "/usage?group_by=agent")).body.lines, "group").sort(), ["kept", "old"]);
  assert.equal((await api("POST", `/runs/${old}/unarchive`)).status, 200);
  const back = await api("POST", "/agents/old/unarchive");
  assert.deepEqual([back.status, back.body.archived_at], [200, null]);
  assert.deepEqual(ids((await api("GET", "/agents")).body.agents, "agent_id").sort(), ["kept", "old"]);
  assert.equal((await api("GET", "/runs")).body.runs.length, 2);
});

test("archiving one run hides only it; archive and unarchive are idempotent, and an unknown id is 404", async (t) => {
  const { api, kept, old } = await two(t);
  const first = await api("POST", `/runs/${kept}/archive`);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.run_id, kept);
  const again = await api("POST", `/runs/${kept}/archive`);
  assert.deepEqual([again.status, again.body.archived_at], [200, first.body.archived_at], "archiving it again keeps the first time");
  assert.deepEqual(ids((await api("GET", "/runs")).body.runs, "run_id"), [old]);
  assert.deepEqual(ids((await api("GET", "/agents")).body.agents, "agent_id").sort(), ["kept", "old"], "its agent stays listed");
  assert.deepEqual([(await api("POST", `/runs/${kept}/unarchive`)).body.archived_at, (await api("POST", `/runs/${kept}/unarchive`)).body.archived_at], [null, null]);
  assert.equal((await api("POST", "/agents/nope/archive")).status, 404);
  assert.equal((await api("POST", "/runs/nope/archive")).status, 404);
});

test("a run of an archived agent is refused, 409 agent_not_runnable saying it is archived; a run already going keeps going", async (t) => {
  const { api } = await serve(t);
  const go = join(await scratch(t), "go");
  const { run_id } = await startRun(api, "slow", `Answer once ${go} exists.`);
  await follow(api, run_id, ["working"]);
  assert.equal((await api("POST", "/agents/slow/archive")).status, 200);
  const refused = await api("POST", "/agents/slow/runs", { input: { content: "again" } });
  assert.deepEqual([refused.status, refused.body.error.code], [409, "agent_not_runnable"], JSON.stringify(refused.body));
  assert.match(refused.body.error.message, /archived/);
  assert.equal(typeof refused.body.error.details.archived_at, "string");
  await writeFile(go, "");
  await follow(api, run_id, ["completed"]);
  assert.equal((await api("GET", `/runs/${run_id}`)).body.result.final_answer, "Now.");
});

test("archiving deletes nothing: an agent made here not archived is not purged (409), and capabilities name the archive routes", async (t) => {
  const { api } = await serve(t);
  assert.equal((await api("POST", "/agents", agent("calc"))).status, 201);
  // DELETE /agents/{id} purges an agent made here only once archived (agent-purge.test.mjs): this one is kept.
  assert.equal((await api("DELETE", "/agents/calc")).status, 409);
  assert.equal((await api("GET", "/agents/calc")).status, 200, "the agent is kept");
  const caps = (await api("GET", "/capabilities")).body;
  assert.deepEqual(caps.features.archive, {
    agents: true, runs: true, list_param: "archived",
    routes: ["POST /agents/{id}/archive", "POST /agents/{id}/unarchive", "POST /runs/{id}/archive", "POST /runs/{id}/unarchive"],
  });
});

test("single-run reads and archive/unarchive responses say archived_with (run, agent, both, or absent), while run lists and MCP runs_get omit it", async (t) => {
  const { api, kept, old } = await two(t);
  const mcpGet = async (runId) => {
    const reply = await api("POST", "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "runs_get", arguments: { run_id: runId } },
    });
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    const structured = reply.body.result.structuredContent;
    const text = JSON.parse(reply.body.result.content[0].text);
    return { structured, text };
  };

  // Neither archived: archived_at is null and archived_with is absent.
  const unarchived = await api("GET", `/runs/${kept}`);
  assert.equal(unarchived.status, 200);
  assert.equal(unarchived.body.archived_at, null);
  assert.equal("archived_with" in unarchived.body, false);

  // Run archived alone -> archived_with: "run" on POST /archive and GET /runs/{id}.
  const runArch = await api("POST", `/runs/${kept}/archive`);
  assert.equal(runArch.status, 200);
  assert.match(runArch.body.archived_at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(runArch.body.archived_with, "run");
  const runRead = await api("GET", `/runs/${kept}`);
  assert.deepEqual([runRead.body.archived_at, runRead.body.archived_with], [runArch.body.archived_at, "run"]);

  // Agent archived alone -> archived_with: "agent" on GET /runs/{id}.
  const agentArch = await api("POST", "/agents/old/archive");
  assert.equal(agentArch.status, 200);
  const agentOnlyRead = await api("GET", `/runs/${old}`);
  assert.deepEqual([agentOnlyRead.body.archived_at, agentOnlyRead.body.archived_with], [agentArch.body.archived_at, "agent"]);

  // Both archived -> archived_with: "both" on POST /archive and GET /runs/{id}.
  const bothArch = await api("POST", `/runs/${old}/archive`);
  assert.equal(bothArch.status, 200);
  assert.match(bothArch.body.archived_at, /^\d{4}-\d\d-\d\dT/);
  assert.equal(bothArch.body.archived_with, "both");
  const bothRead = await api("GET", `/runs/${old}`);
  assert.deepEqual([bothRead.body.archived_at, bothRead.body.archived_with], [bothArch.body.archived_at, "both"]);

  // Run lists omit archived_with for run, agent, and both, while keeping archived_at.
  const allArchived = (await api("GET", "/runs?archived=true")).body.runs;
  assert.equal(allArchived.length, 2);
  for (const item of allArchived) {
    assert.match(item.archived_at, /^\d{4}-\d\d-\d\dT/);
    assert.equal("archived_with" in item, false, `GET /runs?archived=true leaked archived_with on ${item.run_id}`);
  }
  const agentArchivedList = (await api("GET", "/agents/old/runs?archived=true")).body.runs;
  assert.equal(agentArchivedList.length, 1);
  assert.equal("archived_with" in agentArchivedList[0], false, "GET /agents/{id}/runs?archived=true leaked archived_with");

  // MCP runs_get omits archived_with for run and both, while keeping archived_at.
  for (const [id, expectedAt] of [[kept, runArch.body.archived_at], [old, bothArch.body.archived_at]]) {
    const { structured, text } = await mcpGet(id);
    assert.equal(structured.archived_at, expectedAt);
    assert.equal("archived_with" in structured, false, `runs_get structuredContent leaked archived_with on ${id}`);
    assert.equal("archived_with" in text, false, `runs_get text leaked archived_with on ${id}`);
  }

  // Unarchive run while agent is still archived -> POST /runs/{id}/unarchive says archived_with: "agent".
  const unarchRunOfBoth = await api("POST", `/runs/${old}/unarchive`);
  assert.equal(unarchRunOfBoth.status, 200);
  assert.deepEqual([unarchRunOfBoth.body.archived_at, unarchRunOfBoth.body.archived_with], [agentArch.body.archived_at, "agent"]);
  const { structured: agentOnlyMcp } = await mcpGet(old);
  assert.equal("archived_with" in agentOnlyMcp, false, "runs_get leaked archived_with when agent alone archived");

  // Archive run again -> both; then unarchive agent -> archived_with: "run".
  const bothAgain = await api("POST", `/runs/${old}/archive`);
  assert.equal(bothAgain.body.archived_with, "both");
  assert.equal((await api("POST", "/agents/old/unarchive")).status, 200);
  const runLeftRead = await api("GET", `/runs/${old}`);
  assert.deepEqual([runLeftRead.body.archived_at, runLeftRead.body.archived_with], [bothAgain.body.archived_at, "run"]);

  // Unarchive run too -> archived_at: null and archived_with absent on both POST /unarchive and GET /runs/{id}.
  const back = await api("POST", `/runs/${old}/unarchive`);
  assert.equal(back.status, 200);
  assert.equal(back.body.archived_at, null);
  assert.equal("archived_with" in back.body, false);
  const finalRead = await api("GET", `/runs/${old}`);
  assert.equal(finalRead.body.archived_at, null);
  assert.equal("archived_with" in finalRead.body, false);
});

test("opening an archived run by a message keeps its existing refusal wording and details for run, agent, and both", async (t) => {
  const { api, kept, old } = await two(t);
  assert.equal((await api("POST", `/runs/${kept}/archive`)).status, 200);
  const runRefused = await api("POST", `/runs/${kept}/messages`, { content: "hi" });
  assert.deepEqual([runRefused.status, runRefused.body.error.code], [409, "not_continuable"]);
  assert.deepEqual(runRefused.body.error.details, { reason: "archived", archived: "run" });
  assert.equal(runRefused.body.error.message, `This run is archived, so it takes no message: unarchive it (POST /runs/${kept}/unarchive) to go on, or start a new run of the agent.`);

  assert.equal((await api("POST", "/agents/old/archive")).status, 200);
  const agentRefused = await api("POST", `/runs/${old}/messages`, { content: "hi" });
  assert.deepEqual([agentRefused.status, agentRefused.body.error.code], [409, "not_continuable"]);
  assert.deepEqual(agentRefused.body.error.details, { reason: "archived", archived: "agent" });
  assert.equal(agentRefused.body.error.message, "This run's agent is archived, so it takes no message: unarchive the agent (POST /agents/old/unarchive) to go on, or start a new run of the agent.");

  assert.equal((await api("POST", `/runs/${old}/archive`)).status, 200);
  const bothRefused = await api("POST", `/runs/${old}/messages`, { content: "hi" });
  assert.deepEqual([bothRefused.status, bothRefused.body.error.code], [409, "not_continuable"]);
  assert.deepEqual(bothRefused.body.error.details, { reason: "archived", archived: "agent" });
  assert.equal(bothRefused.body.error.message, "This run's agent is archived, so it takes no message: unarchive the agent (POST /agents/old/unarchive) to go on, or start a new run of the agent.");
});

test("openapi marks Run.archived_with with archivedwith/1 and keeps it off RunSummary", async (t) => {
  const { api } = await serve(t);
  const doc = (await api("GET", "/openapi.json")).body;
  const runSchema = doc.components.schemas.Run;
  const field = runSchema.properties.archived_with;
  assert.equal(field?.type, "string");
  assert.deepEqual(field?.enum, ["run", "agent", "both"]);
  assert.equal(field?.["x-agentrun-serve"], "archivedwith/1");
  assert.match(field?.description ?? "", /agent/i);
  assert.match(field?.description ?? "", /both/i);
  assert.equal(runSchema.required.includes("archived_with"), false);
  assert.equal("archived_with" in doc.components.schemas.RunSummary.properties, false);
});

test("archive reads only kept commands and stops archived and learning runs, including a late row", async t => {
  const { Triggers } = await import("../dist/triggers.js");
  const { agentWithRevision, storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await agentWithRevision(store, "other", "rev-2");
  await store.runs.create({ id: "foreign", agentId: "other", revisionId: "rev-2" });
  const create = (id, launch) => store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, launch);
  for (let i = 0; i < 50; i++) await create("empty-" + i);
  await create("archived");
  await store.runs.archive("archived", true);
  await create("learning", { body: { harness: "learning", input: { runId: "archived" } } });
  const { settings } = store;
  const keep = id => settings.put("computer_kept:" + id, {
    provider: "fake", kind: "sandbox", id, name: id, epoch: 1, until: 10000, commands: { owner: id },
  });
  await keep("foreign");
  await keep("learning");
  await settings.put("computerXkept:empty-0", {});
  const reads = [], get = settings.get;
  const lookups = [], find = settings.runIdsWithSetting;
  settings.runIdsWithSetting = async (...args) => {
    const ids = await find(...args);
    lookups.push(ids);
    return ids;
  };
  settings.get = async key => {
    if (key.startsWith("computer_kept:")) reads.push(key);
    if (key === "computer_kept:learning") await keep("archived");
    return get(key);
  };
  await new Triggers({ store }).agentArchived("agent-1");
  assert.deepEqual(reads, ["computer_kept:learning", "computer_kept:archived"]);
  assert.deepEqual(lookups, [["learning"], ["archived", "learning"], ["archived", "learning"]]);
  for (const id of ["archived", "learning"]) assert.equal((await get("computer_kept:" + id)).commands.stop, "stop");
  assert.equal((await get("computer_kept:foreign")).commands.stop, undefined);
});
