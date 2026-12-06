// A run's fetch group (fetch-group.ts): a backend names it in the AgentRun-Fetch-Group header on a run's start, from a
// server token, on a start that names no workspace, and the run's web_fetch reads are then counted with the group's other
// runs and with the runs of the workspace of the same name (fetch-budget.ts). Anywhere else, or malformed, the header is
// 400 before the request is served; a workspace token, which must name a workspace, cannot send it alone. The group is
// kept on the run (runs.fetch_group) and scopes nothing; an Idempotency-Key's replay answers the first run whatever group
// it names. Then a backend's tenant's inline run and the tenant's own workspace run share one budget per host, through
// the runner, each run a process of its own; another tenant's run is not held.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fetchBudgets, forgetFetchBudgets, runnerAdmit } from "../dist/fetch-budget.js";
import { FETCH_GROUP_HEADER, FETCH_GROUP_NAME, fetchGroupRefusal } from "../dist/fetch-group.js";
import { client, follow, journalOf, scratch, serve, withEnv } from "./support.mjs";

const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;
const DEFINITION = { name: "Expert 9", description: "Answers questions.", instructions: "Answer.", skills: [], tools: [] };
const inline = (content, { id = "9", tools = [] } = {}) => ({ external: { source: "grep", kind: "expert", id, version: 1 }, definition: { ...DEFINITION, tools }, input: { content } });
const group = (name) => ({ [FETCH_GROUP_HEADER]: name });

const NOT_A_START = "The AgentRun-Fetch-Group header is taken only on a run's start (POST /agents/{agent_id}/runs or POST /runs): send this request without it.";
const BESIDE_A_WORKSPACE = "The AgentRun-Fetch-Group header is taken only on a start that names no workspace: a workspace's runs are counted under the workspace (AgentRun-Workspace). Send one or the other.";
const NO_SERVER_TOKEN = "The AgentRun-Fetch-Group header is taken only on a request a server token (AGENTRUN_TOKENS) opens.";
const MALFORMED = "The AgentRun-Fetch-Group header is 1 to 128 letters, digits, ':', '.', '_' or '-', sent once.";

test("the header's refusals, in order: a route but a run's start, then a workspace beside it, then no server token, then its form", () => {
  const refusal = (headers, operation = "createRun", serverToken = true) => fetchGroupRefusal({ headers }, operation, serverToken);
  assert.equal(FETCH_GROUP_NAME, "AgentRun-Fetch-Group");
  assert.equal(refusal({}), undefined, "no header, nothing to refuse");
  assert.equal(refusal({ ...group("team:one") }), undefined);
  assert.equal(refusal({ ...group("team:one") }, "createInlineRun"), undefined);
  assert.equal(refusal({ ...group("bad name"), "agentrun-workspace": "team:one" }, "getRun", false), NOT_A_START);
  assert.equal(fetchGroupRefusal({ headers: group("team:one") }, undefined, true), NOT_A_START, "no route at all");
  assert.equal(refusal({ ...group("bad name"), "agentrun-workspace": "team:one" }, "createRun", false), BESIDE_A_WORKSPACE);
  assert.equal(refusal({ ...group("bad name") }, "createRun", false), NO_SERVER_TOKEN);
  for (const named of ["", "bad name", "x".repeat(129), "team/one", ["team:one", "team:two"]]) assert.equal(refusal({ [FETCH_GROUP_HEADER]: named }), MALFORMED, JSON.stringify(named));
  assert.equal(refusal({ ...group("x".repeat(128)) }), undefined, "128 is the most");
});

test("a refusal names whose budget it was: the run's, its workspace's runs', or a grouped run's account's runs'; a group and the workspace of its name count on one counter, each said in its own words", async (t) => {
  const HOST = "public.example";
  const at = Date.UTC(2026, 11, 2, 12, 0, 0);
  const lines = [];
  const budgets = fetchBudgets({ now: () => at, run: { minute: 2, hour: 100 }, workspace: { minute: 3, hour: 100 }, log: (line) => lines.push(line) });
  const words = (whose, limit) => new RegExp(`^${whose} reached web_fetch's limit of ${limit} new pages a minute from public\\.example, so this page was not fetched\\. public\\.example can be fetched again in about `);
  const reads = (scope, n) => Array.from({ length: n }, () => budgets.admit(scope, HOST));
  // A run's own budget.
  assert.deepEqual(reads({ run: "r1" }, 2), [undefined, undefined]);
  assert.match(budgets.admit({ run: "r1" }, HOST) ?? "", words("this run", 2));
  // A workspace's runs together.
  assert.deepEqual([...reads({ run: "w1", workspace: "team:a" }, 2), ...reads({ run: "w2", workspace: "team:a" }, 1)], [undefined, undefined, undefined]);
  assert.match(budgets.admit({ run: "w2", workspace: "team:a" }, HOST) ?? "", words("this workspace's runs together", 3));
  // A group's runs together: the account's, never a workspace's.
  assert.deepEqual([...reads({ run: "g1", workspace: "team:b", grouped: true }, 2), ...reads({ run: "g2", workspace: "team:b", grouped: true }, 1)], [undefined, undefined, undefined]);
  assert.match(budgets.admit({ run: "g2", workspace: "team:b", grouped: true }, HOST) ?? "", words("this account's runs together", 3));
  // One counter: team:b's workspace run is held by its group's reads, team:a's grouped run by its workspace's, each in
  // its own words.
  assert.match(budgets.admit({ run: "w3", workspace: "team:b" }, HOST) ?? "", words("this workspace's runs together", 3));
  assert.match(budgets.admit({ run: "g3", workspace: "team:a", grouped: true }, HOST) ?? "", words("this account's runs together", 3));
  // Logged by run and scope: a group's name as a group, a workspace's as a workspace.
  assert.match(lines.find((line) => line.includes("run=g2")) ?? "", /event=web_fetch_budget run=g2 group=team:b scope=group window=minute limit=3 until=/);
  assert.match(lines.find((line) => line.includes("run=w2")) ?? "", /event=web_fetch_budget run=w2 workspace=team:a scope=workspace window=minute limit=3 until=/);
  // A runner's run reads its scope from the store (Runs.fetchScope): a group's run is refused in the account's words.
  forgetFetchBudgets({ run: { minute: 5, hour: 100 }, workspace: { minute: 2, hour: 100 }, now: () => at, log: () => undefined });
  t.after(() => forgetFetchBudgets());
  const grouped = runnerAdmit("g9", async () => ({ name: "user:7", by: "group" }));
  const scoped = runnerAdmit("w9", async () => ({ name: "user:7", by: "workspace" }));
  assert.equal(await grouped(HOST), undefined);
  assert.equal(await scoped(HOST), undefined);
  assert.match((await grouped(HOST)) ?? "", words("this account's runs together", 2));
  assert.match((await scoped(HOST)) ?? "", words("this workspace's runs together", 2));
});

test("a run's start keeps the group it names, of a stored agent or an inline one; a start without one keeps none; capabilities say the header is taken", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  assert.deepEqual((await api("GET", "/capabilities")).body.features.fetch_budget, { header: "AgentRun-Fetch-Group", groups: true });
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: [] } })).status, 201);
  const stored = await api("POST", "/agents/reader/runs", { input: { content: "hi" } }, group("team:one"));
  assert.equal(stored.status, 202, JSON.stringify(stored.body));
  const inlined = await api("POST", "/runs", inline("hi"), group("user:42"));
  assert.equal(inlined.status, 202, JSON.stringify(inlined.body));
  const plain = await api("POST", "/agents/reader/runs", { input: { content: "hi" } });
  assert.equal(plain.status, 202, JSON.stringify(plain.body));
  assert.deepEqual(await store.runs.fetchScope(stored.body.run_id), { name: "team:one", by: "group" });
  assert.deepEqual(await store.runs.fetchScope(inlined.body.run_id), { name: "user:42", by: "group" });
  assert.equal(await store.runs.fetchScope(plain.body.run_id), null, "a run of no workspace and no group is counted alone");
  assert.equal(await store.runs.fetchScope("run_missing"), undefined);
  for (const started of [stored, inlined, plain]) await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
  // It scopes nothing: the run reads, lists and answers as one started without it.
  const read = await api("GET", `/runs/${stored.body.run_id}`);
  assert.equal(read.status, 200);
  assert.equal(read.headers.get("agentrun-workspace"), null);
  assert.ok((await api("GET", "/agents/reader/runs")).body.runs.some((run) => run.run_id === stored.body.run_id), "listed with the agent's other runs");
});

test("an Idempotency-Key's replay answers the first run whatever group it names: the header is not part of the request's fingerprint, and the first run keeps its group", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serve(t);
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: [] } })).status, 201);
  const key = { "idempotency-key": "start-once" };
  const first = await api("POST", "/agents/reader/runs", { input: { content: "hi" } }, { ...key, ...group("team:one") });
  assert.equal(first.status, 202, JSON.stringify(first.body));
  for (const headers of [{ ...key, ...group("team:two") }, key, { ...key, ...group("team:one") }]) {
    const again = await api("POST", "/agents/reader/runs", { input: { content: "hi" } }, headers);
    assert.deepEqual([again.status, again.body.run_id, again.headers.get("idempotent-replayed")], [202, first.body.run_id, "true"], JSON.stringify(headers));
  }
  const inlineKey = { "idempotency-key": "inline-once" };
  const inlined = await api("POST", "/runs", inline("hi"), { ...inlineKey, ...group("team:one") });
  assert.equal(inlined.status, 202, JSON.stringify(inlined.body));
  const inlineAgain = await api("POST", "/runs", inline("hi"), inlineKey);
  assert.deepEqual([inlineAgain.status, inlineAgain.body.run_id, inlineAgain.headers.get("idempotent-replayed")], [202, inlined.body.run_id, "true"]);
  assert.deepEqual(await store.runs.fetchScope(first.body.run_id), { name: "team:one", by: "group" });
  assert.deepEqual(await store.runs.fetchScope(inlined.body.run_id), { name: "team:one", by: "group" });
});

test("the header is refused, 400 and unserved, on any route but a run's start, from a request no server token opened, and malformed", { timeout: 120_000 }, async (t) => {
  const server = await serve(t);
  const { api } = server;
  assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: [] } })).status, 201);
  const refused = async (answer, words, why) => {
    assert.equal(answer.status, 400, `${why}: ${JSON.stringify(answer.body)}`);
    assert.equal(answer.body.error.code, "bad_request", why);
    assert.equal(answer.body.error.message, words, why);
  };
  await refused(await api("POST", "/agents", { definition: { id: "other", name: "other", instructions: "Read.", tools: [] } }, group("team:one")), NOT_A_START, "an agent's create");
  assert.equal((await api("GET", "/agents/other")).status, 404, "and nothing was made");
  await refused(await api("GET", "/runs", undefined, group("team:one")), NOT_A_START, "a list");
  await refused(await api("GET", "/capabilities", undefined, group("team:one")), NOT_A_START, "capabilities");
  const before = (await api("GET", "/agents/reader/runs")).body.runs.length;
  await refused(await client(server.baseUrl, undefined)("POST", "/agents/reader/runs", { input: { content: "hi" } }, group("team:one")), NO_SERVER_TOKEN, "no credential");
  await refused(await api("POST", "/agents/reader/runs", { input: { content: "hi" } }, group("team one")), MALFORMED, "a space");
  await refused(await api("POST", "/runs", inline("hi"), group("x".repeat(129))), MALFORMED, "too long");
  assert.equal((await api("GET", "/agents/reader/runs")).body.runs.length, before, "no run was started");
  const wrong = await client(server.baseUrl, randomBytes(24).toString("hex"))("POST", "/agents/reader/runs", { input: { content: "hi" } }, group("team:one"));
  await refused(wrong, NO_SERVER_TOKEN, "a wrong token, logged as auth_failed as the workspace header's is");
});

test("on an API-only server, the header beside AgentRun-Workspace is 400 from any server token, and a workspace token, which must name a workspace, cannot send it alone", { timeout: 120_000 }, async (t) => {
  const grep = randomBytes(24).toString("hex");
  const v2 = randomBytes(24).toString("hex");
  const { baseUrl, store } = await serve(t, { apiOnly: true, tokens: [{ id: "grep", token: grep }, { id: "v2", token: v2 }], workspaceTokens: ["v2"] });
  const backend = client(baseUrl, grep);
  const caller = client(baseUrl, v2);
  const scoped = { "agentrun-workspace": "team:one" };
  for (const [who, api] of [["the backend's token", backend], ["a workspace token", caller]]) {
    for (const [path, body] of [["/runs", inline("hi")], ["/agents/any/runs", { input: { content: "hi" } }]]) {
      const answer = await api("POST", path, body, { ...scoped, ...group("team:two") });
      assert.equal(answer.status, 400, `${who} ${path}: ${JSON.stringify(answer.body)}`);
      assert.equal(answer.body.error.message, BESIDE_A_WORKSPACE, `${who} ${path}`);
    }
  }
  const alone = await caller("POST", "/runs", inline("hi"), group("team:two"));
  assert.equal(alone.status, 403, JSON.stringify(alone.body));
  assert.match(alone.body.error.message, /every request carries the AgentRun-Workspace header/);
  // The backend's own start of an inline run, unscoped, keeps it; the run is in no workspace for it.
  const started = await backend("POST", "/runs", inline("hi"), group("team:one"));
  assert.equal(started.status, 202, JSON.stringify(started.body));
  assert.deepEqual(await store.runs.fetchScope(started.body.run_id), { name: "team:one", by: "group" });
  assert.equal((await caller("GET", `/runs/${started.body.run_id}`, undefined, scoped)).status, 404, "the workspace of the same name does not reach it");
});

/** What each web_fetch call of run `runId` was answered, parsed, from its journal (fetch-budget.test.mjs's). */
function pagesOf(data, runId) {
  return journalOf(data, runId)
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult" && message.toolName === "web_fetch")
    .map((message) => JSON.parse((message.content ?? []).map((c) => c.text ?? "").join("").split("\n")[0]));
}

test("a tenant's runs the backend starts under its group and the runs of its workspace of the same name share one budget per host, through the runner, each run a process of its own; another tenant's group is not held", { timeout: 240_000 }, async (t) => {
  forgetFetchBudgets({ run: { minute: 2, hour: 100 }, workspace: { minute: 4, hour: 100 } });
  t.after(() => forgetFetchBudgets());
  const log = join(await scratch(t), "dialled.txt");
  withEnv(t, { FAUX_WEB_LOG: log });
  const dialled = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean);
  const grep = randomBytes(24).toString("hex");
  const v2 = randomBytes(24).toString("hex");
  const { baseUrl, data, store } = await serve(t, { fauxWeb: FAUX_WEB, apiOnly: true, tokens: [{ id: "grep", token: grep }, { id: "v2", token: v2 }], workspaceTokens: ["v2"], childRuns: {} });
  const backend = client(baseUrl, grep);
  const caller = client(baseUrl, v2);
  const read = (urls) => `Fetch these pages: ${JSON.stringify(urls)}`;
  const finished = async (api, started, headers = {}) => {
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow((method, path, body) => api(method, path, body, headers), started.body.run_id, ["completed"], { deadlineMs: 60_000 });
    return pagesOf(data, started.body.run_id);
  };
  // The backend's console run for tenant team:one, an inline agent of no workspace: the run's own budget of two.
  const consoleRun = await finished(backend, await backend("POST", "/runs", inline(read(["http://public.example/", "http://public.example/notes.txt"]), { tools: ["web_fetch"] }), group("team:one")));
  assert.deepEqual(consoleRun.map((page) => page.ok), [true, true], JSON.stringify(consoleRun));
  // A second console run of team:one, another expert: its first page is the group's third.
  const again = await finished(backend, await backend("POST", "/runs", inline(read(["http://public.example/"]), { id: "10", tools: ["web_fetch"] }), group("team:one")));
  assert.deepEqual(again.map((page) => page.ok), [true], JSON.stringify(again));
  // The tenant's own /v2 run, in workspace team:one: the fourth page is read, the fifth is past the four the group and
  // the workspace hold together.
  const scoped = { "agentrun-workspace": "team:one" };
  const agent = await caller("POST", "/agents", { definition: { version: 1, name: "reader", instructions: "Read.", skills: [], tools: ["web_fetch"] } }, scoped);
  assert.equal(agent.status, 201, JSON.stringify(agent.body));
  const ownStart = await caller("POST", `/agents/${agent.body.agent_id}/runs`, { input: { content: read(["http://public.example/", "http://public.example/notes.txt"]) } }, scoped);
  const own = await finished(caller, ownStart, scoped);
  assert.deepEqual(await store.runs.fetchScope(ownStart.body.run_id), { name: "team:one", by: "workspace" });
  assert.equal(own[0].ok, true, `the workspace's fourth page: ${JSON.stringify(own)}`);
  assert.match(own[1].refused ?? "", /^refused: this workspace's runs together reached web_fetch's limit of 4 new pages a minute from public\.example/, JSON.stringify(own[1]));
  // A third console run of team:one is refused on the same counter, in its account's words: it is in no workspace.
  const third = await finished(backend, await backend("POST", "/runs", inline(read(["http://public.example/"]), { id: "13", tools: ["web_fetch"] }), group("team:one")));
  assert.match(third[0].refused ?? "", /^refused: this account's runs together reached web_fetch's limit of 4 new pages a minute from public\.example/, JSON.stringify(third[0]));
  // Another tenant's group, and a run of no group, are counted apart.
  const other = await finished(backend, await backend("POST", "/runs", inline(read(["http://public.example/"]), { id: "11", tools: ["web_fetch"] }), group("team:two")));
  assert.deepEqual(other.map((page) => page.ok), [true], "another tenant");
  const ungrouped = await finished(backend, await backend("POST", "/runs", inline(read(["http://public.example/"]), { id: "12", tools: ["web_fetch"] })));
  assert.deepEqual(ungrouped.map((page) => page.ok), [true], "a run of no group");
  assert.equal((await dialled()).length, 6, "no refused read was dialled");
});
