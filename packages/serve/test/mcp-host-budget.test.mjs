// A remote MCP server's calls are counted on web_fetch's per-host budget (fetch-budget.ts): the run's, and its workspace's
// or fetch group's runs' together, under the host of the server's pinned URL. A call over a minute's budget waits for
// room and goes; one whose room comes past its wait's bound (a spent hour) is refused unsent, nothing booked and no
// approval spent. A run's web_fetch reads and its MCP calls to one host share a counter on the runner; another
// workspace's runs are not held. A workflow's map of MCP calls past a minute's budget slows down instead of failing.
// The fake MCP server and a fake clock: no network, no waiting.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EffectFailure, runWorkflow } from "@parcha/agentrun-dsl";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { hostOf } from "@parcha/agentrun-web/server";
import { budgetHost, FETCH_BUDGET_EVENT, fetchBudgets, forgetFetchBudgets, MCP_BUDGET_EVENT, runnerAdmit, runnerWait } from "../dist/fetch-budget.js";
import { ADMIT_WAIT_MS, mcpGateway, mcpPinOf } from "../dist/mcp-gateway.js";
import { boundTool, listServer } from "../dist/mcp-probe.js";
import { bookedIn } from "../dist/paid-calls.js";
import { keepText } from "../dist/runner/redact.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { TOOL_UNMETERED } from "../dist/timeline/index.js";
import { startFakeMcp } from "./fixtures/fake-mcp-server.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");

const HOST = "public.example";
const TOKEN = `not-a-secret-${"budget-bearer-0123"}`;
/** 45 s into a minute: with a minute's budget of two or more, the minute's room is then at most 45 s away (a minute and
 *  a call's share of one from the minute's start). */
const T0 = Date.UTC(2026, 11, 2, 12, 0, 45);

/** An admission as the tests compare it: how long it waited, and its refusal's words when refused (its `release` aside). */
const shape = ({ waitedMs, refused }) => ({ waitedMs, ...(refused !== undefined ? { refused } : {}) });

/** A fake clock and a sleep on it: a sleep moves the clock to when it ends (never back), at once. */
function clock(start = T0) {
  const at = { now: start, slept: [] };
  return Object.assign(at, {
    read: () => at.now,
    sleep: async (ms, signal) => {
      signal?.throwIfAborted();
      const end = at.now + ms;
      at.slept.push(ms);
      await Promise.resolve();
      at.now = Math.max(at.now, end);
    },
  });
}

test("an MCP call over a minute's budget waits for the minute's room and goes; room past its wait's bound (a spent hour) refuses it at once, in words; a stop ends a wait", async () => {
  const time = clock();
  const lines = [];
  const budgets = fetchBudgets({ now: time.read, sleep: time.sleep, run: { minute: 2, hour: 3 }, workspace: { minute: 100, hour: 100 }, log: (line) => lines.push(line) });
  const scope = { run: "r1" };
  const call = () => budgets.wait(scope, HOST, { mostMs: ADMIT_WAIT_MS });
  assert.deepEqual([shape(await call()), shape(await call())], [{ waitedMs: 0 }, { waitedMs: 0 }]);
  // The third is over the minute: it waits until the minute's room (45 s at T0) and is counted then.
  const third = await call();
  assert.equal(third.refused, undefined, JSON.stringify(third));
  assert.ok(third.waitedMs > 0 && third.waitedMs <= ADMIT_WAIT_MS, `it waited, within its bound: ${third.waitedMs}`);
  assert.equal(time.now, T0 + third.waitedMs);
  // The fourth is over the hour, whose room is an hour away: refused at once, in words.
  const before = time.now;
  const fourth = await call();
  assert.equal(fourth.waitedMs, 0);
  assert.equal(time.now, before, "it did not wait for room it could not reach");
  assert.match(fourth.refused ?? "", /^this run reached the limit of 3 requests an hour to public\.example that MCP tool calls share with web_fetch's new pages, so this call was not sent\. public\.example can be called again in about \d+ minutes; other hosts are called as before\.$/);
  // web_fetch's reads of the host are refused on the same counter, in web_fetch's words.
  assert.match(budgets.admit(scope, HOST) ?? "", /^this run reached web_fetch's limit of 3 new pages an hour from public\.example/);
  // Another host has its own room.
  assert.deepEqual(shape(await budgets.wait(scope, "other.example", { mostMs: ADMIT_WAIT_MS })), { waitedMs: 0 });
  // Logged as an MCP call's budget, once a lift: waits, then refused; ids and figures only, never the host.
  const said = lines.filter((line) => line.includes(`event=${MCP_BUDGET_EVENT}`));
  assert.match(said[0] ?? "", /event=mcp_call_budget run=r1 scope=run window=minute limit=2 until=\S+ then=waits/);
  assert.match(said[1] ?? "", /event=mcp_call_budget run=r1 scope=run window=hour limit=3 until=\S+ then=refused/);
  assert.ok(!lines.some((line) => line.includes("example")), lines.join("\n"));

  // A stop ends a wait: the call is never counted.
  const stopped = fetchBudgets({ now: time.read, sleep: time.sleep, run: { minute: 1, hour: 100 }, log: () => undefined });
  assert.deepEqual(shape(await stopped.wait({ run: "r2" }, HOST, { mostMs: ADMIT_WAIT_MS })), { waitedMs: 0 });
  const stop = new AbortController();
  stop.abort(new Error("stopped by its run"));
  await assert.rejects(stopped.wait({ run: "r2" }, HOST, { mostMs: ADMIT_WAIT_MS, signal: stop.signal }), /stopped by its run/);
});

test("web_fetch's refusals and MCP calls' are logged apart, once a lift each: on the counter they share, neither event's line hides the other's", async () => {
  for (const first of ["call", "read"]) {
    const lines = [];
    const budgets = fetchBudgets({ now: () => T0, sleep: async () => assert.fail("nothing waits: no room comes within a wait of 0"), run: { minute: 1, hour: 100 }, workspace: { minute: 100, hour: 100 }, log: (line) => lines.push(line) });
    const scope = { run: "r1" };
    assert.equal(budgets.admit(scope, HOST), undefined);
    // Over the minute: a call refused at once and a read refused, the one before the other; then each again, before the
    // lift, which logs nothing more.
    const call = async () => assert.notEqual((await budgets.wait(scope, HOST, { mostMs: 0 })).refused, undefined, "the call is refused");
    const read = async () => assert.notEqual(budgets.admit(scope, HOST), undefined, "the read is refused");
    for (const each of first === "call" ? [call, read, call, read] : [read, call, read, call]) await each();
    const events = lines.map((line) => /event=(\S+)/.exec(line)?.[1]);
    assert.deepEqual(events, first === "call" ? [MCP_BUDGET_EVENT, FETCH_BUDGET_EVENT] : [FETCH_BUDGET_EVENT, MCP_BUDGET_EVENT], `${first} first:\n${lines.join("\n")}`);
  }
});

test("a call that waited for room and was refused after all (its custody checked again) gives its count back, once: the room is the next call's", async () => {
  const time = clock();
  const budgets = fetchBudgets({ now: time.read, sleep: time.sleep, run: { minute: 2, hour: 3 }, workspace: { minute: 100, hour: 100 }, log: () => undefined });
  const scope = { run: "r1", workspace: "team:one" };
  const call = () => budgets.wait(scope, HOST, { mostMs: ADMIT_WAIT_MS });
  const first = [await call(), await call()];
  assert.deepEqual(first.map(({ waitedMs, refused }) => [waitedMs, refused]), [[0, undefined], [0, undefined]], "admitted at once");
  const waited = await call();
  assert.ok(waited.waitedMs > 0 && waited.refused === undefined, JSON.stringify(waited));
  waited.release();
  // The hour's three: the two before, and the next call in the room the third gave back, at once.
  const next = await call();
  assert.deepEqual([next.waitedMs, next.refused], [0, undefined], "the room it gave back is the next call's");
  // Given back once: a second release takes nothing of the next call's count, so the one after is over the hour.
  waited.release();
  assert.match((await call()).refused ?? "", /^this run reached the limit of 3 requests an hour to public\.example/);
});

test("on the runner, a run's web_fetch reads and its MCP calls to one host share its counter and its workspace's; another workspace's run is not held", async (t) => {
  t.after(() => forgetFetchBudgets());
  const time = clock();
  const workspace = (name) => async () => ({ name, by: "workspace" });
  // The run's own budget: two web_fetch reads, then its MCP call to the same host waits for the run's room.
  forgetFetchBudgets({ now: time.read, sleep: time.sleep, run: { minute: 2, hour: 100 }, workspace: { minute: 100, hour: 100 }, log: () => undefined });
  const reads = runnerAdmit("run-1", workspace("team:one"));
  const calls = runnerWait("run-1", workspace("team:one"));
  assert.deepEqual([await reads(HOST), await reads(HOST)], [undefined, undefined]);
  const waited = await calls(HOST, { mostMs: ADMIT_WAIT_MS });
  assert.equal(waited.refused, undefined);
  assert.ok(waited.waitedMs > 0, "the run's MCP call waited on the run's web_fetch reads");
  // And the other way: two MCP calls, then web_fetch's read of the host is refused on the run's counter.
  forgetFetchBudgets({ now: time.read, sleep: time.sleep, run: { minute: 2, hour: 100 }, workspace: { minute: 100, hour: 100 }, log: () => undefined });
  const calls2 = runnerWait("run-2", workspace("team:one"));
  assert.deepEqual([shape(await calls2(HOST, { mostMs: ADMIT_WAIT_MS })), shape(await calls2(HOST, { mostMs: ADMIT_WAIT_MS }))], [{ waitedMs: 0 }, { waitedMs: 0 }]);
  assert.match((await runnerAdmit("run-2", workspace("team:one"))(HOST)) ?? "", /^this run reached web_fetch's limit of 2 new pages a minute from public\.example/);

  // The workspace's runs together: run A's two reads, then run B's MCP call in the same workspace waits; run C in another
  // workspace, run D of a fetch group of another name, and run E of neither go at once.
  forgetFetchBudgets({ now: time.read, sleep: time.sleep, run: { minute: 100, hour: 100 }, workspace: { minute: 2, hour: 100 }, log: () => undefined });
  const startedAt = time.now;
  const a = runnerAdmit("run-a", workspace("team:one"));
  assert.deepEqual([await a(HOST), await a(HOST)], [undefined, undefined]);
  assert.deepEqual(shape(await runnerWait("run-c", workspace("team:two"))(HOST, { mostMs: ADMIT_WAIT_MS })), { waitedMs: 0 }, "another workspace is not held");
  assert.deepEqual(shape(await runnerWait("run-d", async () => ({ name: "user:9", by: "group" }))(HOST, { mostMs: ADMIT_WAIT_MS })), { waitedMs: 0 }, "nor another account's group");
  assert.deepEqual(shape(await runnerWait("run-e", async () => null)(HOST, { mostMs: ADMIT_WAIT_MS })), { waitedMs: 0 }, "nor a run of neither");
  assert.equal(time.now, startedAt, "none of them waited");
  const b = await runnerWait("run-b", workspace("team:one"))(HOST, { mostMs: ADMIT_WAIT_MS });
  assert.ok(b.waitedMs > 0 && b.refused === undefined, `the workspace's other run waited for its room: ${JSON.stringify(b)}`);

  // A scope that can't be read throws (the gateway refuses the call unsent), and is read again next time.
  let fails = true;
  const flaky = runnerWait("run-f", async () => {
    if (fails) throw new Error("store down");
    return null;
  });
  await assert.rejects(flaky(HOST, { mostMs: ADMIT_WAIT_MS }), /store down/);
  fails = false;
  assert.equal((await flaky(HOST, { mostMs: ADMIT_WAIT_MS })).refused, undefined);
});

test("a server's URL is counted under web_fetch's own key for its host: the hostname, whatever its port, case or trailing dot", () => {
  for (const url of ["https://mcp.public.example/mcp", "http://MCP.Public.Example:8443/v1/mcp", "https://mcp.public.example./mcp?x=1", "http://127.0.0.1:5123/mcp"]) {
    assert.equal(budgetHost(url), hostOf(url), url);
  }
  assert.equal(budgetHost("http://MCP.Public.Example:8443/v1/mcp"), "mcp.public.example");
  assert.equal(budgetHost("ftp://mcp.public.example/"), undefined);
  assert.equal(budgetHost("not a url"), undefined);
});

/** The run's one ledger as a claim opens it, and a call made under it as the adapter loop makes each host tool call. */
async function ledger(capUsd) {
  const sessions = memorySessionStore();
  const paid = await cap.runCap({ sessions, capUsd: () => capUsd, now: () => Date.parse("2026-12-02T12:00:00Z"), modelOf: () => undefined }).tools(await sessions.open(cap.TOOL_SESSION));
  return { paid, call: (work) => bookedIn({ call: "c", record: async () => {}, paid }, work) };
}

/** The fake MCP server and a gateway on it whose calls are admitted as the runner's MCP claim admits them
 *  (runnerWait for `run`, of workspace `team:one`), on budgets `budgets` and a fake clock. `prices`: the owner's. */
async function gatewayOn(t, budgets, { prices, bounds } = {}) {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const work = await mkdtemp(join(tmpdir(), "mcp-host-budget-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const time = clock();
  forgetFetchBudgets({ now: time.read, sleep: time.sleep, log: () => undefined, ...budgets });
  t.after(() => forgetFetchBudgets());
  const entries = [];
  const commit = () => async (change) => change({ appendEntry: async (_conversation, entry) => entries.push(entry) });
  const tools = [{ name: "add", inputSchema: { type: "object" } }];
  const gateway = mcpGateway({
    redact: keepText,
    pin: { fake: { url: fake.url, tools, ...(prices ? { prices } : {}) } },
    credentials: { fake: { url: fake.url, headers: { authorization: `Bearer ${TOKEN}` } } },
    work: () => localWorkspace(work),
    commit,
    ...(bounds ? { bounds } : {}),
    admit: runnerWait("run-1", async () => ({ name: "team:one", by: "workspace" })),
  });
  const sent = () => fake.log.filter((entry) => entry.method === "tools/call").length;
  return { fake, gateway, time, sent, entries };
}
const textOf = (result) => result.content.map((block) => block.text).join("");
const signal = () => new AbortController().signal;

test("through the gateway: a call over the minute waits and is sent, booked at its price; one over the spent hour is refused unsent, its approval unspent, nothing booked or marked", async (t) => {
  const { gateway, time, sent, entries } = await gatewayOn(t, { run: { minute: 2, hour: 3 }, workspace: { minute: 100, hour: 100 } });
  const approvals = [];
  const sending = (id) => async () => void approvals.push(id);
  const results = [];
  for (const id of ["c1", "c2", "c3"]) results.push(await gateway.call("fake", "add", { a: 1, b: 2 }, { signal: signal(), callId: id, sending: sending(id) }));
  assert.deepEqual(results.map(textOf), ["3", "3", "3"], "the third waited for room and went");
  assert.ok(time.now > T0, "it waited");
  assert.equal(sent(), 3);
  assert.deepEqual(approvals, ["c1", "c2", "c3"]);
  assert.equal(entries.filter((entry) => entry.kind === TOOL_UNMETERED).length, 3, "each call that left is marked not metered");

  const refused = await gateway.call("fake", "add", { a: 1, b: 2 }, { signal: signal(), callId: "c4", sending: sending("c4") });
  assert.equal(refused.isError, true);
  assert.match(textOf(refused), /^this run reached the limit of 3 requests an hour to 127\.0\.0\.1 that MCP tool calls share with web_fetch's new pages, so this call was not sent\./);
  assert.equal(sent(), 3, "nothing was sent");
  assert.deepEqual(approvals, ["c1", "c2", "c3"], "no approval was spent on it");
  assert.equal(entries.filter((entry) => entry.kind === TOOL_UNMETERED).length, 3, "nor was it marked");

  // A priced tool: booked when it leaves after a wait, charged nothing when refused.
  const priced = await gatewayOn(t, { run: { minute: 2, hour: 3 }, workspace: { minute: 100, hour: 100 } }, { prices: { add: 0.01 } });
  const room = await ledger(1);
  const went = [];
  for (const id of ["p1", "p2", "p3"]) went.push(textOf(await room.call(() => priced.gateway.call("fake", "add", { a: 2, b: 2 }, { signal: signal(), callId: id }))));
  assert.deepEqual(went, ["4", "4", "4"], "the third waited for the minute's room");
  assert.ok(priced.time.now > T0);
  assert.equal(room.paid.spentUsd(), 0.03);
  const over = await room.call(() => priced.gateway.call("fake", "add", { a: 2, b: 2 }, { signal: signal(), callId: "p4" }));
  assert.match(textOf(over), /reached the limit of 3 requests an hour/);
  assert.equal(priced.sent(), 3);
  assert.equal(room.paid.spentUsd(), 0.03, "the refused call was charged nothing");
});

test("through the gateway: a call admitted to its host's room and then refused before it leaves (its approval not saved) gives its count back: the room is the next call's", async (t) => {
  const { gateway, sent } = await gatewayOn(t, { run: { minute: 2, hour: 3 }, workspace: { minute: 100, hour: 100 } });
  const refusedOnce = await gateway.call("fake", "add", { a: 1, b: 2 }, { signal: signal(), callId: "c1", sending: async () => "The call was not sent: its approval could not be saved." });
  assert.equal(refusedOnce.isError, true);
  assert.equal(sent(), 0, "nothing was sent");
  // The hour's three: the refused call took none of them.
  const went = [];
  for (const id of ["c2", "c3", "c4"]) went.push(textOf(await gateway.call("fake", "add", { a: 1, b: 2 }, { signal: signal(), callId: id, sending: async () => undefined })));
  assert.deepEqual(went, ["3", "3", "3"], "three calls go in the hour's three: the refused one gave its count back");
  assert.equal(sent(), 3);
});

test("through the gateway: a resource listing whose later page's address is refused keeps its count, since its first page reached the host; a call refused before any request keeps none", async (t) => {
  const url = "https://mcp.public.example/mcp";
  let refuseNext = false;
  const lists = [];
  const send = async (_input, init) => {
    if (init.method !== "POST") return new Response(null, { status: init.method === "DELETE" ? 200 : 405 });
    const body = JSON.parse(init.body);
    if (body.id === undefined) return new Response(null, { status: 202 });
    let result;
    if (body.method === "initialize") result = { protocolVersion: body.params.protocolVersion, capabilities: { resources: {} }, serverInfo: { name: "fixture", version: "1" } };
    else if (body.method === "resources/list") {
      lists.push(body.params?.cursor ?? "first");
      // The first listing's first page names a second, and the allowed hosts can't be read by the time it is asked for.
      if (lists.length === 1) refuseNext = true;
      result = body.params?.cursor === "second" ? { resources: [{ uri: "fixture:two", name: "Two" }] } : { resources: [{ uri: "fixture:one", name: "One" }], nextCursor: "second" };
    }
    return Response.json(result === undefined ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Unsupported method" } } : { jsonrpc: "2.0", id: body.id, result });
  };
  const listed = await listServer(new URL(url), { authorization: `Bearer ${TOKEN}` }, "test", undefined, send);
  const pin = mcpPinOf(listed.tools.map((tool) => `mcp:fixture/${tool.name}`), { server: () => ({ url, tools: listed.tools.map(boundTool) }) });
  const work = await mkdtemp(join(tmpdir(), "mcp-host-budget-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const time = clock();
  forgetFetchBudgets({ now: time.read, sleep: time.sleep, log: () => undefined, run: { minute: 100, hour: 2 }, workspace: { minute: 100, hour: 100 } });
  t.after(() => forgetFetchBudgets());
  const gateway = mcpGateway({
    redact: keepText, pin, credentials: { fixture: { url, headers: { authorization: `Bearer ${TOKEN}` } } }, fetch: send, work: () => work, bounds: { callMs: 1000 },
    reach: async () => (refuseNext ? { refused: "the allowed hosts could not be read just now" } : {}),
    admit: runnerWait("run-1", async () => ({ name: "team:one", by: "workspace" })),
  });
  const list = () => gateway.call("fixture", "agentrun_list_resources", {}, { signal: signal() });
  const partial = await list();
  assert.equal(partial.isError, true);
  assert.deepEqual(lists, ["first"], "its first page reached the server, its second was refused");
  assert.match(textOf(partial), /address is refused here: the allowed hosts could not be read just now\. Its earlier requests were sent; this one was not\.$/);
  // Refused before any request of its own: nothing reached the host, and its count is given back.
  const unsent = await list();
  assert.match(textOf(unsent), /Nothing was sent\.$/);
  assert.deepEqual(lists, ["first"]);
  refuseNext = false;
  // The hour's two: the partial listing kept one, so one more goes and the next is over the hour.
  const more = await list();
  assert.ok(!more.isError, `one more listing goes: ${textOf(more)}`);
  assert.match(textOf(await list()), /reached the limit of 2 requests an hour/);
});

test("through the gateway: a scope that can't be read refuses the call unsent, in words; a call stopped while it waits is answered stopped, unsent", async (t) => {
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const tools = [{ name: "add", inputSchema: { type: "object" } }];
  const made = (admit) => mcpGateway({ redact: keepText, pin: { fake: { url: fake.url, tools } }, credentials: { fake: { url: fake.url, headers: { authorization: `Bearer ${TOKEN}` } } }, work: () => tmpdir(), admit });
  const unread = await made(runnerWait("run-1", async () => { throw new Error("store down"); })).call("fake", "add", { a: 1, b: 1 }, { signal: signal() });
  assert.equal(unread.isError, true);
  assert.equal(textOf(unread), "The call was not sent: the limit on requests to 127.0.0.1 that MCP tool calls share with web_fetch could not be checked just now. Nothing was sent; try again.");
  const stop = new AbortController();
  const waiting = made(async (_host, { signal: stopped }) => new Promise((_, reject) => stopped.addEventListener("abort", () => reject(stopped.reason), { once: true })));
  const call = waiting.call("fake", "add", { a: 1, b: 1 }, { signal: stop.signal });
  setTimeout(() => stop.abort(new Error("stopped")), 50);
  const answered = await call;
  assert.equal(answered.isError, true);
  assert.match(textOf(answered), /^The call to the MCP server fake was stopped\.$/);
  assert.equal(fake.log.filter((entry) => entry.method === "tools/call").length, 0, "nothing reached the server");
});

test("through the gateway: the time a call waited comes out of its own bound, and its wait is at most half of a shorter one", async (t) => {
  const asked = [];
  const fake = await startFakeMcp({ token: TOKEN });
  t.after(() => fake.close());
  const tools = [{ name: "slow_write", inputSchema: { type: "object" } }];
  // An admission that says it waited 900 ms of a 1,000 ms bound: the call then has 100 ms, and the slow tool's 1 s is cut.
  const gateway = mcpGateway({ redact: keepText, pin: { fake: { url: fake.url, tools } }, credentials: { fake: { url: fake.url, headers: { authorization: `Bearer ${TOKEN}` } } }, work: () => tmpdir(), bounds: { callMs: 1_000 }, admit: async (host, options) => (asked.push({ host, mostMs: options.mostMs }), { waitedMs: 900 }) });
  const started = Date.now();
  const cut = await gateway.call("fake", "slow_write", { line: "x", seconds: 1 }, { signal: signal() });
  assert.equal(cut.isError, true, textOf(cut));
  assert.ok(Date.now() - started < 900, `cut at what was left of its bound: ${Date.now() - started} ms`);
  assert.deepEqual(asked, [{ host: "127.0.0.1", mostMs: 500 }], "the wait's bound is half the call's");
});

test("a workflow's map of MCP calls to one host past a minute's budget slows down instead of failing: every item is answered, the clock moved, none was refused", async (t) => {
  const { gateway, time, sent } = await gatewayOn(t, { run: { minute: 5, hour: 100 }, workspace: { minute: 100, hour: 100 } });
  const items = Array.from({ length: 12 }, (_, i) => i);
  const flow = {
    v: 2,
    name: "sum-each",
    schemas: { Input: { type: "object", required: ["items"], properties: { items: { type: "array" } } }, Any: { type: "object" } },
    input: { schemaId: "Input" },
    output: { schemaId: "Any" },
    root: { node: "chain", steps: [{ node: "map", label: "each", itemsPath: "items", as: "sums", maxConcurrency: 4, resultPath: "sum", body: { node: "call", label: "add", via: "tool", tool: "mcp:fake/add", args: { a: "{item}", b: 100 }, out: "Any", as: "sum", deadline_s: 60 } }] },
  };
  const run = await runWorkflow(flow, { items }, {
    runEffect: async ({ input, signal: stop }) => {
      const answered = await gateway.call("fake", "add", input, { signal: stop });
      if (answered.isError) throw new EffectFailure(textOf(answered));
      return { total: Number(textOf(answered)) };
    },
  });
  assert.deepEqual(run.state.sums.map((sum) => sum.total), items.map((i) => i + 100), "every item answered, in order");
  assert.equal(sent(), 12);
  assert.ok(time.now - T0 >= 60_000, `twelve calls at five a minute took over a minute of the clock: ${time.now - T0} ms`);
  assert.ok(time.slept.every((ms) => ms <= ADMIT_WAIT_MS), `no wait past its bound: ${JSON.stringify(time.slept)}`);
});
