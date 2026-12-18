// web_fetch's budget of new pages from one host (fetch-budget.ts): at most RUN_FETCH_BUDGET a run and
// WORKSPACE_FETCH_BUDGET a workspace's runs together, each a minute and an hour. Past one, the read is refused unsent,
// and the page's words name the limit, the host and when it lifts; the run goes on. A refused read counts nothing,
// another host or run is not held, and each refusal is logged once with ids and figures alone. Then a codemode script
// loops on one host through a run's own web_fetch, and runs of a server read pages, in its runner's process and each in
// a process of its own, on the fake network (no socket).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openDrive } from "@parcha/agentrun-kernel/kernel";
import { bridgeTool, toolBridge } from "@parcha/agentrun-kernel/process";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { fetchBudgets, forgetFetchBudgets, RUN_FETCH_BUDGET, runnerAdmit, runnerWait, WORKSPACE_FETCH_BUDGET } from "../dist/fetch-budget.js";
import { TOOL_PLANE_ENV } from "../dist/tool-plane.js";
import { FAUX_WEB_ENV } from "../dist/web-run.js";
import { webFetchTool } from "../dist/web-fetch.js";
import { randomBytes } from "node:crypto";
import { hostToolsOf } from "./host-tools-of.mjs";
import { client, FAUX, follow, journalOf, scratch, serve, withEnv } from "./support.mjs";

const { metaTools } = await import("../dist/runner/meta-tools.js");

const START = Date.parse("2026-12-02T12:00:00Z");
const HOST = "public.example";
const MINUTE = /^this run reached web_fetch's limit of 600 new pages a minute from public\.example, so this page was not fetched\. public\.example can be fetched again in about (\d+) seconds?\. A part of a page this run already holds is still read, and other hosts are fetched as before\.$/;

/** Budgets on a clock a test moves, their log lines kept. */
function clocked(options = {}) {
  const clock = { now: START };
  const lines = [];
  const budgets = fetchBudgets({ now: () => clock.now, log: (line) => lines.push(line), ...options });
  return { clock, lines, budgets, admitN: (scope, host, n) => Array.from({ length: n }, () => budgets.admit(scope, host)) };
}

test("the budgets are far above a run's reading: 600 a minute and 6,000 an hour a run, twice that a workspace", () => {
  assert.deepEqual(RUN_FETCH_BUDGET, { minute: 600, hour: 6_000 });
  assert.deepEqual(WORKSPACE_FETCH_BUDGET, { minute: 1_200, hour: 12_000 });
});

test("a run's 601st new page from one host in a minute is refused in words naming the limit and when it lifts; another host and another run are not held; it lifts as the minute slides", () => {
  const { clock, budgets, admitN } = clocked();
  assert.ok(admitN({ run: "r1" }, HOST, 600).every((said) => said === undefined), "600 admitted");
  const refused = budgets.admit({ run: "r1" }, HOST);
  const [, seconds] = refused?.match(MINUTE) ?? assert.fail(String(refused));
  assert.equal(Number(seconds), 61, "the minute after, once a sliver of this one has slid out");
  assert.equal(budgets.admit({ run: "r1" }, "other.example"), undefined, "another host");
  assert.equal(budgets.admit({ run: "r2" }, HOST), undefined, "another run");
  clock.now = START + 60_000;
  assert.match(budgets.admit({ run: "r1" }, HOST) ?? "", MINUTE, "still within a sliding minute of the 600");
  clock.now = START + 60_100;
  assert.equal(budgets.admit({ run: "r1" }, HOST), undefined, "lifted");
});

test("a run's 6,001st new page from one host in an hour is refused, naming the hour; it lifts as the hour's first minute leaves it", () => {
  const { clock, budgets } = clocked();
  // 100 pages in each minute of an hour, mid-minute: never near the minute's 600.
  for (let minute = 0; minute < 60; minute++) {
    clock.now = START + minute * 60_000 + 30_000;
    for (let n = 0; n < 100; n++) assert.equal(budgets.admit({ run: "r1" }, HOST), undefined, `minute ${minute}, page ${n}`);
  }
  assert.equal(budgets.admit({ run: "r1" }, HOST), "this run reached web_fetch's limit of 6,000 new pages an hour from public.example, so this page was not fetched. public.example can be fetched again in about 30 seconds. A part of a page this run already holds is still read, and other hosts are fetched as before.");
  clock.now = START + 3_600_000;
  assert.equal(budgets.admit({ run: "r1" }, HOST), undefined, "the hour's first minute has left it");
});

test("a workspace's runs share its budget: past 1,200 a minute, a third run of it is refused in the workspace's words and counts nothing; another workspace and a run in none are not held", () => {
  const { clock, budgets, admitN } = clocked();
  assert.ok(admitN({ run: "r1", workspace: "team:a" }, HOST, 600).every((said) => said === undefined));
  assert.ok(admitN({ run: "r2", workspace: "team:a" }, HOST, 600).every((said) => said === undefined));
  const refused = budgets.admit({ run: "r3", workspace: "team:a" }, HOST);
  assert.match(refused ?? "", /^this workspace's runs together reached web_fetch's limit of 1,200 new pages a minute from public\.example, so this page was not fetched\. public\.example can be fetched again in about \d+ seconds\./, String(refused));
  assert.equal(budgets.admit({ run: "r4", workspace: "team:b" }, HOST), undefined, "another workspace");
  assert.equal(budgets.admit({ run: "r5" }, HOST), undefined, "a run in no workspace");
  clock.now = START + 120_000;
  assert.ok(admitN({ run: "r3", workspace: "team:a" }, HOST, 600).every((said) => said === undefined), "r3's refused read counted nothing of its own budget");
});

test("each refusal is logged once, with ids and figures: never the host", () => {
  const { clock, lines, budgets, admitN } = clocked({ run: { minute: 2, hour: 100 } });
  admitN({ run: "r1", workspace: "user:x" }, HOST, 2);
  for (let n = 0; n < 5; n++) assert.notEqual(budgets.admit({ run: "r1", workspace: "user:x" }, HOST), undefined);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0], /event=web_fetch_budget run=r1 scope=run window=minute limit=2 until=2026-12-02T12:01:30\.000Z$/, lines[0]);
  assert.doesNotMatch(lines[0], /public\.example|user:x/, "no host; a workspace only on its own refusal");
  clock.now = START + 90_000;
  assert.equal(budgets.admit({ run: "r1", workspace: "user:x" }, HOST), undefined, "lifted");
  admitN({ run: "r1", workspace: "user:x" }, HOST, 3);
  assert.equal(lines.length, 2, "a new refusal, a new line");
});

test("the counters held are bounded: past the bound the least recently used goes first, so a host it held is counted afresh", () => {
  const { budgets, admitN } = clocked({ run: { minute: 1, hour: 100 }, held: 3 });
  admitN({ run: "r1" }, "a.example", 1);
  assert.notEqual(budgets.admit({ run: "r1" }, "a.example"), undefined, "a.example held");
  for (const host of ["b.example", "c.example", "d.example"]) assert.equal(budgets.admit({ run: "r1" }, host), undefined);
  assert.equal(budgets.admit({ run: "r1" }, "a.example"), undefined, "a.example's counter went first (a known limit)");
});

test("a runner counts its run's process's asks for the claim's run and the workspace it reads from the store once; a host that is no host, or a workspace it could not read, throws", async (t) => {
  t.after(() => forgetFetchBudgets());
  forgetFetchBudgets({ run: { minute: 2, hour: 100 }, workspace: { minute: 3, hour: 100 }, now: () => START, log: () => undefined });
  let reads = 0;
  const workspace = async () => (reads++, { name: "team:a", by: "workspace" });
  const first = runnerAdmit("r1", workspace);
  const second = runnerAdmit("r2", workspace);
  assert.equal(await first(HOST), undefined);
  assert.equal(await first(HOST), undefined);
  assert.match((await first(HOST)) ?? "", /^this run reached web_fetch's limit of 2 new pages a minute/);
  assert.equal(await second(HOST), undefined);
  assert.match((await second(HOST)) ?? "", /^this workspace's runs together reached web_fetch's limit of 3 new pages a minute/);
  assert.equal(reads, 2, "read once a claim");
  for (const bad of [undefined, "", 7, "x".repeat(256)]) await assert.rejects(first(bad), /asked for no host/);
  let fails = true;
  const flaky = runnerAdmit("r9", async () => { if (fails) throw new Error("store down"); return null; });
  await assert.rejects(flaky(HOST), /store down/);
  fails = false;
  assert.equal(await flaky(HOST), undefined, "read again after a failure; a run in no workspace is held to its own budget");
});

test("a codemode script that loops on one host through the run's web_fetch sends 600 reads, then each read is refused unsent in words, and the script goes on to its end", { timeout: 120_000 }, async (t) => {
  // The budgets as shipped, on a clock that stands still, so a slow machine's minute never lets a read through.
  forgetFetchBudgets({ now: () => START });
  t.after(() => forgetFetchBudgets());
  const dir = await scratch(t);
  const dialled = join(dir, "dialled.txt");
  withEnv(t, { FAUX_WEB_LOG: dialled });
  const env = { [TOOL_PLANE_ENV]: JSON.stringify({ web_fetch: "kernel" }), AGENTRUN_SERVE_FAUX: FAUX, [FAUX_WEB_ENV]: new URL("./fixtures/faux-web.mjs", import.meta.url).pathname };
  const [fetchTool] = hostToolsOf({}, ["web_fetch"], {}, new Map(), [webFetchTool(env)]);
  const codemode = metaTools({ tools: () => [fetchTool], granted: async () => true, codemode: true, discovery: { search: false, call: false } }).at(-1);
  const drive = await openDrive({ writer: await memorySessionStore().open("fetch-budget"), signal: new AbortController().signal });
  const bridge = toolBridge(drive, [fetchTool, codemode].map((tool) => bridgeTool(tool)));
  // One page read, then 609 more of the host (each a 404 on the fake network, sent all the same), then a part of the first.
  const script = [
    "const first = await tools.web_fetch({ url: 'http://public.example/', max_chars: 200 });",
    "let sent = first.ok ? 1 : 0, refused = 0, words = null;",
    "for (let n = 1; n < 610; n++) {",
    "  const page = await tools.web_fetch({ url: `http://public.example/p${n}`, max_chars: 200 });",
    "  if (page.refused) { refused++; words ??= page.refused; } else sent++;",
    "}",
    "const held = await tools.web_fetch({ url: 'http://public.example/', offset: 10, max_chars: 200 });",
    "return { sent, refused, words, held: held.ok };",
  ].join("\n");
  const ran = await bridge.call("codemode", { script }, "toolu_1");
  assert.equal(ran.isError, false, ran.text);
  const { sent, refused, words, held } = ran.structured;
  assert.equal(sent, 600);
  assert.equal(refused, 10);
  assert.match(words, /^refused: this run reached web_fetch's limit of 600 new pages a minute from public\.example, so this page was not fetched\. public\.example can be fetched again in about \d+ seconds?\./, words);
  assert.equal(held, true, "a part of a page the run holds is still read");
  const lines = (await readFile(dialled, "utf8")).split("\n").filter(Boolean);
  // Past the run's first 10 pages of the host its robots.txt is read once (fetch-robots.ts): the fake network has none.
  assert.deepEqual(lines.filter((url) => url.endsWith("/robots.txt")), ["http://public.example/robots.txt"]);
  assert.equal(lines.filter((url) => !url.endsWith("/robots.txt")).length, 600, "the host was dialled 600 times: no refused read was sent");
});

const FAUX_WEB = new URL("./fixtures/faux-web.mjs", import.meta.url).pathname;

/** What each web_fetch call of run `runId` was answered, parsed, from its journal (web-fetch-direct.test.mjs's). */
function pagesOf(data, runId) {
  return journalOf(data, runId)
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult" && message.toolName === "web_fetch")
    .map((message) => JSON.parse((message.content ?? []).map((c) => c.text ?? "").join("").split("\n")[0]));
}

/** The lines the fake network dialled for this test, kept in a file of its own. */
async function dialledFile(t) {
  const file = join(await scratch(t), "dialled.txt");
  withEnv(t, { FAUX_WEB_LOG: file });
  return async () => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
}

// Exercise the runner's protected webFetch entry with real store scopes and
// direct reads on the fake network. No provider or host payment is needed.
async function scopedFetches(t) {
  const { heldFor } = await import("../dist/runner/run-child-host.js");
  const { heldRedactor } = await import("../dist/runner/redact.js");
  const { bookedIn } = await import("../dist/paid-calls.js");
  const { storeOn } = await import("./store-helpers.mjs");
  const { store } = await storeOn(t);
  const dialled = await dialledFile(t);
  const revision = { kind: "agentic", body: { instructions: "Read.", tools: ["web_fetch"], toolSettings: { web_fetch: { permission: "allow" } } } };
  await store.agents.create({ id: "reader", name: "Reader" }, { id: "rev", ...revision });
  const hostScope = { id: "example", version: "1" };
  const claimed = { AGENTRUN_SERVE_FAUX: FAUX, [FAUX_WEB_ENV]: FAUX_WEB };
  let now = START;
  forgetFetchBudgets({ run: { minute: 4, hour: 10 }, workspace: { minute: 3, hour: 10 },
    now: () => now, sleep: async ms => { now += ms; }, log() {} });
  t.after(() => forgetFetchBudgets());
  async function run(id, scope, protectedRun = true) {
    const run = { id, agentId: "reader", revisionId: "rev" };
    await store.runs.create({ ...run, ...scope });
    const scopeOf = () => store.runs.fetchScope(id);
    const child = runnerAdmit(id, scopeOf);
    const wait = runnerWait(id, scopeOf);
    if (!protectedRun) return { child, wait };
    const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
    const launch = { plane: { web_fetch: "direct" }, input: { content: "Read." }, features: { tool_admission_v1: true }, hostScope };
    const side = heldFor({ store, sealKey: Buffer.alloc(32), env: {},
      directTools: (_, runner) => ({ runner, journal: { pending: async () => [] }, key: { run_id: id, claim_epoch: claim.epoch, host_scope: hostScope } }) },
      { claim, run, launch, revision, claimed }, heldRedactor(text => text), () => {});
    t.after(() => side.release());
    const page = async path => (await bookedIn({ call: "read-" + path, paid: {} },
      () => side.held.webFetch({ url: "http://public.example/" + path }))).answer;
    return { child, wait, page };
  }
  return { run, dialled };
}

for (const by of ["workspace", "fetchGroup"]) test(`protected web_fetch shares the store's ${by} budget across claims`, async t => {
  const { run, dialled } = await scopedFetches(t);
  const first = await run("first", { [by]: "team:one" });
  const second = await run("second", { [by]: "team:one" });
  const other = await run("other", { [by]: "team:two" });
  assert.ok((await first.page("")).ok);
  assert.ok((await second.page("")).ok);
  assert.ok((await other.page("")).ok);
  assert.ok((await first.page("notes.txt")).ok);
  const refused = await second.page("notes.txt");
  assert.equal(refused.ok, false);
  assert.match(refused.refused, by === "workspace" ? /^refused: this workspace's runs together/ : /^refused: this account's runs together/);
  assert.equal(refused.refused, "refused: " + await second.child(HOST));
  assert.ok((await other.page("notes.txt")).ok);
  assert.equal((await dialled()).length, 5);
});

test("protected web_fetch, child reads and MCP waits use one workspace counter", async t => {
  const { run, dialled } = await scopedFetches(t);
  const parent = await run("protected", { workspace: "team:one" });
  const plain = await run("plain", { workspace: "team:one" }, false);
  assert.equal(await plain.child(HOST), undefined);
  assert.ok((await parent.page("")).ok);
  assert.equal(await plain.child(HOST), undefined);
  assert.match(await plain.child(HOST), /^this workspace's runs together/);
  assert.equal((await parent.page("notes.txt")).ok, false);
  assert.equal((await dialled()).length, 1);
  const waited = await plain.wait(HOST, { mostMs: 120_000 });
  assert.ok(waited.waitedMs > 0);
  assert.equal(waited.refused, undefined);
});

// Where a run's tools run: in the runner beside the server (a test's and the template eval's runner), its Web counts in
// this process; in a process of its own (the CLI's start, the runner subcommand), its Web asks the runner across the
// channel (run-child.ts, run-child-host.ts "fetchBudget"), and the runner counts in this process too.
for (const [where, options] of [["in the runner beside it", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}, web_fetch past the run's budget refuses the read unsent in the budget's words, logged once under the run's own id, and the run goes on to complete`, { timeout: 120_000 }, async (t) => {
    // The runner beside this test's server is this process's: its budgets made small, so a run of three pages reaches one.
    const logged = [];
    forgetFetchBudgets({ run: { minute: 2, hour: 100 }, log: (line) => logged.push(line) });
    t.after(() => forgetFetchBudgets());
    const dialled = await dialledFile(t);
    const { api, data } = await serve(t, { fauxWeb: FAUX_WEB, ...options });
    assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: ["web_fetch"] } })).status, 201);
    const urls = ["http://public.example/", "http://public.example/notes.txt", "http://public.example/?run=3"];
    const started = await api("POST", "/agents/reader/runs", { input: { content: `Fetch these pages: ${JSON.stringify(urls)}` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
    const pages = pagesOf(data, started.body.run_id);
    assert.deepEqual(pages.map((page) => page.ok), [true, true, false], JSON.stringify(pages));
    assert.match(pages[2].refused ?? "", /^refused: this run reached web_fetch's limit of 2 new pages a minute from public\.example, so this page was not fetched\./, JSON.stringify(pages[2]));
    assert.deepEqual(await dialled(), urls.slice(0, 2), "the refused page was never dialled");
    // The id someone looking into the refusal finds the run by, wherever its tools ran.
    assert.equal(logged.length, 1, logged.join("\n"));
    assert.match(logged[0], new RegExp(`event=web_fetch_budget run=${started.body.run_id} scope=run window=minute limit=2 until=`), logged[0]);
  });

  test(`${where}, a redirect to a host whose budget is spent is refused before it is followed, in the budget's words and log line, as a read of that host is`, { timeout: 120_000 }, async (t) => {
    const logged = [];
    forgetFetchBudgets({ run: { minute: 2, hour: 100 }, log: (line) => logged.push(line) });
    t.after(() => forgetFetchBudgets());
    const dialled = await dialledFile(t);
    const { api, data } = await serve(t, { fauxWeb: FAUX_WEB, ...options });
    assert.equal((await api("POST", "/agents", { definition: { id: "reader", name: "reader", instructions: "Read.", tools: ["web_fetch"] } })).status, 201);
    // The third page's host is new to the run, so it is read; its redirect lands on public.example, whose budget is spent.
    const urls = ["http://public.example/", "http://public.example/?run=2", "http://redirect.example/notes"];
    const started = await api("POST", "/agents/reader/runs", { input: { content: `Fetch these pages: ${JSON.stringify(urls)}` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
    const pages = pagesOf(data, started.body.run_id);
    assert.deepEqual(pages.map((page) => page.ok), [true, true, false], JSON.stringify(pages));
    assert.match(pages[2].refused ?? "", /^refused: this run reached web_fetch's limit of 2 new pages a minute from public\.example, so this page was not fetched\./, JSON.stringify(pages[2]));
    assert.deepEqual(await dialled(), urls, "the redirect's target was never dialled");
    assert.equal(logged.length, 1, logged.join("\n"));
    assert.match(logged[0], new RegExp(`event=web_fetch_budget run=${started.body.run_id} scope=run window=minute limit=2 until=`), logged[0]);
  });
}

test("a workspace's runs share its budget through the runner, which reads each run's workspace itself: a second run of it is refused once the workspace's is spent; another workspace's run is not", { timeout: 180_000 }, async (t) => {
  forgetFetchBudgets({ run: { minute: 2, hour: 100 }, workspace: { minute: 3, hour: 100 } });
  t.after(() => forgetFetchBudgets());
  const dialled = await dialledFile(t);
  const token = randomBytes(24).toString("hex");
  // Each run a process of its own, as a hosted runner runs them: only the runner reads a run's workspace.
  const { baseUrl, data } = await serve(t, { fauxWeb: FAUX_WEB, apiOnly: true, tokens: [{ id: "v2", token }], workspaceTokens: ["v2"], childRuns: {} });
  const api = client(baseUrl, token);
  const inWorkspace = (workspace) => (method, path, body) => api(method, path, body, { "agentrun-workspace": workspace });
  const runIn = async (workspace, urls) => {
    const call = inWorkspace(workspace);
    const agent = await call("POST", "/agents", { definition: { version: 1, name: "reader", instructions: "Read.", skills: [], tools: ["web_fetch"] } });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    const started = await call("POST", `/agents/${agent.body.agent_id}/runs`, { input: { content: `Fetch these pages: ${JSON.stringify(urls)}` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(call, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
    return pagesOf(data, started.body.run_id);
  };
  const first = await runIn("team:one", ["http://public.example/", "http://public.example/notes.txt"]);
  assert.deepEqual(first.map((page) => page.ok), [true, true]);
  const second = await runIn("team:one", ["http://public.example/", "http://public.example/notes.txt"]);
  assert.equal(second[0].ok, true, "the workspace's third page");
  assert.match(second[1].refused ?? "", /^refused: this workspace's runs together reached web_fetch's limit of 3 new pages a minute from public\.example/, JSON.stringify(second[1]));
  const other = await runIn("team:two", ["http://public.example/"]);
  assert.equal(other[0].ok, true, "another workspace");
  assert.equal((await dialled()).length, 4, "no refused read was dialled");
});
