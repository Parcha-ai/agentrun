import assert from "node:assert/strict";
import { test } from "node:test";
import { agentReadRoutes } from "../dist/routes/agents.js";
import { runListRoutes } from "../dist/routes/run-list.js";
import { call, serve } from "./support.mjs";

const sourceError = "source is one source's name (claude-code, codex, ...), or live; once";
const modelError = "model is one model as a run's metrics name it (provider/model); once";
const fromError = "from is one RFC 3339 date-time with its zone (2026-11-01T00:00:00Z, or an offset such as +01:00), to the millisecond; once";
const archiveError = "archived is true or false";
const instant = "2026-01-01T00:00:00Z";

test("a list reports the first bad filter in the HTTP answer, independent of query order", async (t) => {
  const { port, token } = await serve(t, { runner: false });
  const headers = { authorization: "Bearer " + token, "x-request-id": "list-filters" };
  for (const [path, message, status = 400] of [
    ["runs?source=live&source=live", sourceError],
    ["runs?source=" + "a".repeat(33), sourceError],
    ["runs?model=" + "a".repeat(257), modelError],
    ["runs?model=&source=Bad", sourceError],
    ["runs?scope=bad&from=no&model=a&model=b", modelError],
    ["runs?limit=0&to=no&from=no", fromError],
    ["runs?from=" + instant + "&from=" + instant, fromError],
    ["runs?from=" + instant + "&to=2025-01-01T00:00:00Z", "from is at or before to: the window [from, to) of the runs' starts"],
    ["runs?status=bad&cursor=eA", "cursor is not one this server gave"],
    ["runs?agent=!&status=bad", "status is one of queued, working, paused, input_required, completed, failed, cancelled"],
    ["runs?archived=no&revision=!&agent=!", "agent is an id"],
    ["runs?archived=no&revision=!", "revision is an id"],
    ["runs?label=bad&archived=True", archiveError],
    ["agents?archived=True", archiveError],
    ["runs?label=a:b&label=a:c", "label is given once: one <key>:<value> per request"],
    ["runs?scope=active&archived=no", "scope cannot be combined with status or archived: active includes archived executions; review lists terminal reviews separately"],
    ["runs?source=Bad&view=light&status=working", "view is light, with status=working, and takes no other filter but spend=true, limit and cursor; each once"],
    ["agents/missing/runs?archived=no", "no agent missing", 404],
  ]) {
    const reply = await call(port, { path: "/v2/" + path, headers });
    assert.equal(reply.status, status, path);
    const code = status === 404 ? "not_found" : "bad_request";
    assert.equal(reply.text, JSON.stringify({ error: { code, message, retryable: false, request_id: "list-filters" } }), path);
  }
});

const url = (query) => new URL("https://example.invalid/v2/runs?" + query);

async function emptyPage(write, kind = "runs") {
  const events = [];
  await assert.doesNotReject(write({
    writeHead(status, headers) { events.push([status, headers["content-type"]]); },
    end(body) { events.push(body); },
  }));
  assert.deepEqual(events, [[200, "application/json"], JSON.stringify({ [kind]: [], next_cursor: null })]);
}

// Record calls at the existing route boundary, including which work a refusal avoids.
function fixture() {
  const events = [];
  const runs = runListRoutes({
    store: { runs: {
      async listed(where) { events.push(["listed", where]); return { rows: [], more: false }; },
    } },
    linkOrigin() { events.push("origin"); return "https://example.invalid"; },
    viewDepsFor() { events.push("view"); return {}; },
    scopeOf() { events.push("scope"); return { workspace: "sample" }; },
    serverSecrets() { events.push("secrets"); return []; },
    async needAgent(id) { events.push(["agent", id]); },
  });
  const agents = agentReadRoutes({ async list(filter) { events.push(["agents", filter]); return []; } });
  return { events, runs, agents };
}

test("agents and runs both use the first archived value and default to active", async () => {
  const { events, agents, runs } = fixture();
  for (const [query, archived] of [["", false], ["archived=true", true], ["archived=false", false],
    ["archived=true&archived=bad", true], ["archived=false&archived=true", false]]) {
    await emptyPage((res) => agents.listAgents({}, res, url(query)), "agents");
    await emptyPage((res) => runs.listAllRuns({}, res, url(query)));
    assert.deepEqual(events.splice(0), [
      ["agents", { archived }], "origin", "view", "scope", "secrets",
      ["listed", { archived, workspace: "sample", limit: 20, offset: 0 }],
    ], query);
  }
});

test("the ordinary list passes the full selection and both instants in milliseconds", async () => {
  const { events, runs } = fixture();
  const query = new URLSearchParams({
    agent: "a", revision: "v1", status: "working", archived: "true", label: "job:x:y",
    source: "a".repeat(32), model: "b".repeat(256), from: "2026-01-01T01:00:00+01:00",
    to: "2026-01-01T00:00:00.123Z", limit: "3", cursor: "Mg",
  });
  await emptyPage((res) => runs.listAllRuns({}, res, url(query)));
  assert.deepEqual(events, ["origin", "view", "scope", "secrets", ["listed", {
    agentId: "a", revisionId: "v1", labels: { job: "x:y" }, source: "a".repeat(32),
    startedFrom: 1767225600000, startedBefore: 1767225600123, model: "b".repeat(256),
    archived: true, workspace: "sample", status: "working", orStale: true, limit: 5,
  }]]);
});

test("equal endpoints are an empty window and either bound can stand alone", async () => {
  const { events, runs } = fixture();
  for (const [query, bounds] of [
    ["from=" + instant, { startedFrom: 1767225600000 }],
    ["to=" + instant, { startedBefore: 1767225600000 }],
    ["from=" + instant + "&to=" + instant, { startedFrom: 1767225600000, startedBefore: 1767225600000 }],
  ]) {
    await emptyPage((res) => runs.listAllRuns({}, res, url(query)));
    assert.deepEqual(events.splice(0), ["origin", "view", "scope", "secrets",
      ["listed", { ...bounds, archived: false, workspace: "sample", limit: 20, offset: 0 }]]);
  }
});

test("the agent's run list checks the agent first and ignores global-only filters", async () => {
  const { events, runs } = fixture();
  await emptyPage((res) => runs.listRuns({}, res, url("agent=other&source=Bad&from=no&model=&archived=true"), "a"));
  assert.deepEqual(events, [["agent", "a"], "origin", "view", "scope", "secrets",
    ["listed", { agentId: "a", archived: true, workspace: "sample", limit: 20, offset: 0 }]]);
});

test("invalid filters stop before the list reader", async () => {
  const { events, agents, runs } = fixture();
  await assert.rejects(agents.listAgents({}, {}, url("archived=")), { message: archiveError });
  assert.deepEqual(events, []);
  await assert.rejects(runs.listAllRuns({}, {}, url("source=Bad")), { message: sourceError });
  assert.deepEqual(events.splice(0), ["origin"]);
  await assert.rejects(runs.listAllRuns({}, {}, url("archived=")), { message: archiveError });
  assert.deepEqual(events, ["origin", "view"]);
});
