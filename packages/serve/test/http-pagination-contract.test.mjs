// Run the list routes through their existing entry points. HTTP pins the refusal
// bytes. Small scripted readers record what reaches the store on each path.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ApiError } from "../dist/errors.js";
import { factoryRunsPage } from "../dist/factory-runs.js";
import { agentReadRoutes } from "../dist/routes/agents.js";
import { runListRoutes } from "../dist/routes/run-list.js";
import { uploadRoutes } from "../dist/routes/uploads.js";
import { call, serve } from "./support.mjs";

const limitError = "limit is an integer from 1 to 100";
const cursorError = "cursor is not one this server gave";
const factoryError = "cursor is not a factory cursor for these filters";
const lightError = "view is light, with status=working, and takes no other filter but spend=true, limit and cursor; each once";
const light = "view=light&status=working";
const url = (query) => new URL("https://example.invalid/v2/runs?" + query);
const offset = (n) => Buffer.from(String(n)).toString("base64url");

test("list refusals keep the first error and its complete HTTP body", async (t) => {
  const server = await serve(t, { runner: false });
  async function refused(path, message, status = 400) {
    const reply = await call(server.port, {
      path: "/v2/" + path,
      headers: { authorization: "Bearer " + server.token, "x-request-id": "list-page" },
    });
    assert.equal(reply.status, status, path);
    const code = status === 404 ? "not_found" : "bad_request";
    assert.equal(reply.text, JSON.stringify({ error: { code, message, retryable: false, request_id: "list-page" } }), path);
  }

  for (const path of ["agents?", "files?", "runs?", "runs?" + light + "&", "runs?scope=active&"]) {
    await refused(path + "limit=0&cursor=eA", limitError);
    await refused(path + "limit=1&cursor=eA", path.includes("scope") ? factoryError : cursorError);
  }
  await refused("agents?archived=bad&limit=0", limitError);
  await refused("agents?archived=bad&cursor=eA", cursorError);
  await refused("agents/missing/revisions?limit=0", "no agent missing", 404);
  await refused("agents/missing/runs?limit=0", "no agent missing", 404);
  await refused("runs?status=bad&cursor=eA", cursorError);
  await refused("runs?source=Bad&limit=0", "source is one source's name (claude-code, codex, ...), or live; once");
  await refused("runs?" + light + "&limit=0&limit=1", lightError);
  await refused("runs?scope=bad&limit=0", "scope is active, review, needs_person or wake_missed");
  await refused("runs?scope=active&agent=bad%2Fid&limit=0", "agent is an id");
  await refused("runs?scope=active&cursor=MQ", factoryError);
});

// Capture what the real JSON writer sends, including property order.
async function answer(write, expected) {
  const events = [];
  await assert.doesNotReject(write({
    writeHead(status, headers) { events.push([status, headers["content-type"]]); },
    end(text) { events.push(text); },
  }));
  assert.deepEqual(events, [[200, "application/json"], JSON.stringify(expected)]);
}

const bad = (message) => ({ status: 400, code: "bad_request", message });

test("ordinary lists pass decimal limits and decoded offsets to the reader once", async () => {
  const reads = [];
  const runs = {
    async listed({ limit, offset }) {
      reads.push([limit, offset]);
      return { rows: [], more: false };
    },
  };
  const { listAllRuns } = runListRoutes({
    store: { runs }, linkOrigin: () => "", viewDepsFor: () => ({}), serverSecrets: () => [], scopeOf: () => ({}),
  });
  const list = (query, res = { writeHead() {}, end() {} }) => listAllRuns({}, res, url(query));
  for (const [query, limit, start] of [
    ["", 20, 0],
    ["limit=001&cursor=MQ%3D%3D", 1, 1],
    ["limit=100&cursor=MjA", 100, 20],
    ["limit=2&limit=0&cursor=MQ&cursor=eA", 2, 1],
    ["cursor=" + offset(Number.MAX_SAFE_INTEGER), 20, Number.MAX_SAFE_INTEGER],
  ]) {
    await answer((res) => list(query, res), { runs: [], next_cursor: null });
    assert.deepEqual(reads.splice(0), [[limit, start]], query);
  }
  for (const value of ["", "0", "101", "1.5", "1e1", "%2B1", "%201"]) {
    await assert.rejects(list("limit=" + value + "&cursor=eA"), bad(limitError));
  }
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "abc"]) {
    await assert.rejects(list("cursor=" + offset(value)), bad(cursorError));
  }
  assert.deepEqual(reads, []);
});

test("the light list checks the query shape first and pages the working rows", async () => {
  const reads = [];
  const runs = {
    async lastWorking({ limit, offset }) {
      reads.push([limit, offset]);
      const row = { id: "r", agentId: "a", state: "running", costUsd: 0, capUsd: 2, behind: true, held: false };
      return offset === 0 ? { rows: [row], more: true } : { rows: [], more: false };
    },
  };
  const { listAllRuns } = runListRoutes({ store: { runs }, scopeOf: () => ({}) });
  const list = (suffix, res) => listAllRuns({}, res, url(light + suffix));
  await assert.rejects(list("&limit=0&extra=yes"), bad(lightError));
  await assert.rejects(list("&cursor=eA&cursor=MQ"), bad(lightError));
  await assert.rejects(list("&limit=0&cursor=eA"), bad(limitError));
  assert.deepEqual(reads, []);
  const row = { run_id: "r", agent_id: "a", status: "working", state: "running", cost: { usd: 0, cap_usd: 2 }, behind: true, held: false };
  await answer((res) => list("&limit=1", res), { runs: [], working: [row], next_cursor: "MQ" });
  await answer((res) => list("&cursor=MQ", res), { runs: [], working: [], next_cursor: null });
  assert.deepEqual(reads, [[1, 0], [20, 1]]);
});

test("agent lookup precedes revision paging and upload lookup precedes file paging", async () => {
  const reads = [];
  const agents = agentReadRoutes({
    async list() { reads.push("list"); return []; },
    async needAgent(id) { reads.push(id); throw new ApiError("not_found", "no agent " + id); },
  });
  const files = uploadRoutes({
    async uploadsHere() {
      reads.push("uploads");
      return {
        async ids() { reads.push("ids"); return ["new", "old"]; },
        async get(id) { reads.push(id); return { file_id: id }; },
      };
    },
  });
  const broken = url("limit=0&cursor=eA&archived=bad");
  await assert.rejects(agents.listAgents({}, {}, broken), bad(limitError));
  await assert.rejects(agents.listRevisions({}, broken, "missing"), { status: 404, message: "no agent missing" });
  await assert.rejects(files.listFiles({}, broken), bad(limitError));
  assert.deepEqual(reads.splice(0), ["missing", "uploads"]);
  await answer((res) => files.listFiles(res, url("limit=1")), { files: [{ file_id: "new" }], next_cursor: "MQ" });
  await answer((res) => files.listFiles(res, url("cursor=MQ")), { files: [{ file_id: "old" }], next_cursor: null });
  assert.deepEqual(reads, ["uploads", "ids", "new", "uploads", "ids", "old"]);
});

test("factory pages default to 50, fetch one extra row and bind the cursor to the filters", async () => {
  const reads = [];
  const first = { startedAt: 12, id: "new" };
  const second = { startedAt: 10, id: "old" };
  const runs = {
    async list({ limit, before }) {
      reads.push([limit, before]);
      return before ? [second] : [first, second];
    },
  };
  const page = (query) => factoryRunsPage({ runs }, url(query), { agent: "a" }, async (rows) => rows.map((r) => r.id), () => 0);
  for (const value of ["", "0", "1e1", "101"]) {
    await assert.rejects(page("scope=active&limit=" + value + "&cursor=MQ"), bad(limitError));
  }
  await assert.rejects(page("scope=active&cursor=MQ"), bad(factoryError));
  assert.deepEqual(reads, []);

  const cursor = "factory." + Buffer.from('{"version":1,"agent":"a","scope":"active","before":{"startedAt":12,"id":"new"}}').toString("base64url");
  const expected = (runs, next_cursor) => JSON.stringify({ runs, next_cursor, scope: "active", observed_at: "1970-01-01T00:00:00.000Z" });
  assert.equal(JSON.stringify(await page("scope=active&limit=01")), expected(["new"], cursor));
  await assert.rejects(page("scope=review&cursor=" + cursor), bad(factoryError));
  assert.equal(JSON.stringify(await page("scope=active&cursor=" + cursor)), expected(["old"], null));
  assert.equal(JSON.stringify(await page("scope=active&limit=100")), expected(["new", "old"], null));
  assert.deepEqual(reads, [[2, undefined], [51, first], [101, undefined]]);
});
