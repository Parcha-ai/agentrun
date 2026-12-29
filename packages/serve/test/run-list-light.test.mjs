// GET /runs?status=working&view=light (runslight/1): the runs last listed working, from their rows alone. These hold what a
// poller of it depends on: it builds no run's view and writes no listing, however far behind the listings are; a run that
// settled, or that no runner holds and moved since, is never in it; a run a runner holds may read as it was last listed,
// and says so (`behind`); and a request's workspace bounds it as it bounds every list.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { IDLE_PAUSED_WORDS } from "../dist/idle-pause.js";
import { callerNow } from "../dist/run-caller.js";
import { openStore } from "../dist/store/index.js";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { schemaProblems } from "./schema-support.mjs";
import { serve, withEnv } from "./support.mjs";

const LIGHT = "/runs?status=working&view=light";
const LEASE = { leaseMs: 600_000 };

/** An API-only server with no runner whose lister builds only when asked, a request's view builds' reads (`seen.gets`, each
 *  view reads its run's row first) and listing writes (`seen.puts`) counted while `seen.on`. The server's own reads are
 *  not: its change feed reads a run let go a moment earlier, to tell of it. */
async function lightServer(t, options = {}) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  const seen = { on: false, gets: [], puts: [] };
  const server = await serve(t, {
    runner: false, listerIdleMs: Infinity, ...options,
    openStore: async (given) => {
      const opened = await openStore(given);
      for (const [name, into] of [["get", seen.gets], ["putListing", seen.puts]]) {
        const real = opened.runs[name];
        t.mock.method(opened.runs, name, async (id, ...rest) => {
          if (seen.on && callerNow() !== undefined) into.push(id);
          return real.call(opened.runs, id, ...rest);
        });
      }
      return opened;
    },
  });
  await server.store.agents.create({ id: "mine", name: "mine" }, { id: "rev-mine", kind: "agentic", body: { instructions: "Answer." } });
  return { ...server, seen };
}

/** Run `id`, claimed by a runner, its journal begun with the person's message and one tool call: it reads working. */
async function working(store, id, startedAt, agentId = "mine", title = "Research widgets.") {
  await store.runs.create({ id, agentId, revisionId: `rev-${agentId}`, startedAt }, { body: { input: { content: "Research widgets." }, title, place: { mode: "runner" } } });
  const claim = await store.claim(id, "test-runner", LEASE);
  assert.ok(claim);
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry("pi.user", { role: "user", content: "Research widgets." }),
    await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "web_search", arguments: { query: "widgets" } }] }),
  ], BACKGROUND_CONTEXT);
  const more = async () => commitWrites(journal, [await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${randomBytes(4).toString("hex")}`, name: "web_search", arguments: { query: "more" } }] })], BACKGROUND_CONTEXT);
  return { claim, more };
}

const ids = (answer) => answer.body.working.map((run) => run.run_id);

test("the light list reads working runs whose listings are all behind without building a view", { timeout: 120_000 }, async (t) => {
  const { api, store, seen, listingSettled } = await lightServer(t);
  const runs = {};
  for (const [i, id] of ["one", "two", "three"].entries()) runs[id] = await working(store, id, i + 1);
  await listingSettled();
  const current = await api("GET", LIGHT);
  assert.equal(current.status, 200, JSON.stringify(current.body));
  assert.deepEqual(current.body.working.map((run) => [run.run_id, run.behind]), [["three", false], ["two", false], ["one", false]]);

  for (const { more } of Object.values(runs)) await more();
  seen.on = true;
  const behind = await api("GET", LIGHT);
  seen.on = false;
  assert.deepEqual(behind.body.working.map((run) => [run.run_id, run.status, run.behind]), [["three", "working", true], ["two", "working", true], ["one", "working", true]]);
  assert.deepEqual([seen.gets, seen.puts], [[], []], "the light list built a run's view");
  assert.deepEqual(behind.body.runs, []);
  seen.on = true;
  await api("GET", "/runs/one");
  seen.on = false;
  assert.ok(seen.gets.includes("one"), "a request that builds a view is counted");

  // Each entry says what the run's own read says of those fields, and the document describes the answer.
  for (const run of behind.body.working) {
    const { body: view } = await api("GET", `/runs/${run.run_id}`);
    assert.deepEqual(run, { run_id: view.run_id, agent_id: view.agent_id, status: view.status, state: view.state, cost: { usd: view.cost.usd, cap_usd: view.cost.cap_usd ?? null }, behind: true, held: true });
  }
  const { body: doc } = await api("GET", "/openapi.json");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/RunList" }, behind.body), []);
});

test("a run that settled, was let go or was never listed is not in the light list, whatever its kept listing says", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await lightServer(t);
  const ended = await working(store, "ended", 1);
  const failed = await working(store, "failed", 2);
  const parked = await working(store, "parked", 3);
  const held = await working(store, "held", 4);
  await listingSettled();
  assert.deepEqual(ids(await api("GET", LIGHT)), ["held", "parked", "failed", "ended"]);
  await store.runs.update(ended.claim, { state: "ended", outcome: "completed" });
  await store.runs.update(failed.claim, { state: "failed" });
  // A run that waits on its person is let go by its runner: its kept listing still says working until the lister's pass.
  await store.release(parked.claim, { state: "parked" });
  await held.more();
  await working(store, "unlisted", 5);
  assert.deepEqual(ids(await api("GET", LIGHT)), ["held"]);
  // Once its listing is built it reads as that build says, and the new run is in the list.
  await listingSettled();
  const after = ids(await api("GET", LIGHT));
  assert.ok(after.includes("unlisted") && after.includes("held") && !after.includes("ended") && !after.includes("failed"), JSON.stringify(after));
  const { body: full } = await api("GET", "/runs?status=working");
  assert.deepEqual(after, full.runs.map((run) => run.run_id), "with every listing current, the light list holds the runs the full one does");
});

test("the light list says which runs no runner holds", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await lightServer(t);
  await working(store, "held", 1);
  const lost = await working(store, "lost", 2);
  // Its runner is gone and no other took it: it still reads working, and its listing is built again.
  await store.release(lost.claim, { state: "running" });
  await listingSettled();
  const { body } = await api("GET", LIGHT);
  assert.deepEqual(body.working.map((run) => [run.run_id, run.behind, run.held]), [["lost", false, false], ["held", false, true]]);
});

test("a NUL in a run's title, which its listing keeps, does not fail the light list", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await lightServer(t);
  await working(store, "plain", 1);
  await working(store, "nul", 2, "mine", "Check\0widgets");
  await listingSettled();
  const answer = await api("GET", LIGHT);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(ids(answer), ["nul", "plain"]);
});

test("the light list pages by its cursor and takes no other filter", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await lightServer(t);
  for (const [i, id] of ["one", "two", "three"].entries()) await working(store, id, i + 1);
  await listingSettled();
  const first = await api("GET", `${LIGHT}&limit=2`);
  assert.deepEqual(ids(first), ["three", "two"]);
  const second = await api("GET", `${LIGHT}&limit=2&cursor=${first.body.next_cursor}`);
  assert.deepEqual([ids(second), second.body.next_cursor], [["one"], null]);
  for (const query of ["view=light", "view=light&status=queued", "view=full&status=working", "view=light&view=light&status=working", "view=light&status=working&agent=mine", "view=light&status=working&archived=true", "view=light&status=working&scope=active"]) {
    const refused = await api("GET", `/runs?${query}`);
    assert.equal(refused.status, 400, `${query}: ${JSON.stringify(refused.body)}`);
  }
});

test("a workspace's light list holds its own runs alone", { timeout: 120_000 }, async (t) => {
  const [scoped, operator] = [randomBytes(24).toString("hex"), randomBytes(24).toString("hex")];
  const { url, store, listingSettled } = await lightServer(t, { apiOnly: true, tokens: [{ id: "v2", token: scoped }, { id: "ops", token: operator }], workspaceTokens: ["v2"] });
  for (const workspace of ["org:one", "org:two"]) {
    const id = workspace.slice(4);
    await store.agents.create({ id, name: id, workspace }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer." } });
    await working(store, `run-${id}`, 1, id);
  }
  await listingSettled();
  const read = async (token, workspace) => {
    const res = await fetch(`${url}/v2${LIGHT}`, { headers: { authorization: `Bearer ${token}`, ...(workspace ? { "agentrun-workspace": workspace } : {}) } });
    return { status: res.status, body: await res.json() };
  };
  assert.deepEqual(ids(await read(scoped, "org:one")), ["run-one"]);
  assert.deepEqual(ids(await read(scoped, "org:two")), ["run-two"]);
  assert.deepEqual(ids(await read(scoped, "org:none")), []);
  assert.deepEqual(ids(await read(operator)).sort(), ["run-one", "run-two"]);
  assert.notEqual((await read(scoped)).status, 200, "a workspace token names its workspace");
});

/** A run `id` paused idle: its turn over, as one always is, then parked and let go. */
async function pausedIdle(store, id, startedAt, listingSettled) {
  const { claim } = await working(store, id, startedAt);
  const journal = store.journal(claim);
  const after = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
  await commitWrites(journal, [
    await after("pi.tool-result", { role: "tool", toolCallId: "c1", content: [{ type: "text", text: "Widgets." }] }),
    await after("pi.assistant", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done." }] }),
  ], BACKGROUND_CONTEXT);
  await listingSettled();
  await store.runs.update(claim, { state: "parked", summary: IDLE_PAUSED_WORDS });
  await store.release(claim);
}

test("a run paused idle is in the light list from the moment it parks, idle_paused, until a message waits for it", { timeout: 120_000 }, async (t) => {
  const { api, store, seen, listingSettled } = await lightServer(t);
  await pausedIdle(store, "idle", 1, listingSettled);
  seen.on = true;
  const paused = await api("GET", LIGHT);
  seen.on = false;
  assert.deepEqual(paused.body.working.map((run) => [run.run_id, run.status, run.state, run.held, run.idle_paused]), [["idle", "working", "idle", false, true]], JSON.stringify(paused.body));
  assert.deepEqual([seen.gets, seen.puts], [[], []], "the light list built a run's view");
  const { body: doc } = await api("GET", "/openapi.json");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/RunList" }, paused.body), []);
  assert.equal((await api("GET", "/runs/idle")).body.idle_paused, true);
  await store.command("idle", { kind: "computer_call", body: { method: "screen.shot", params: "{}", answers: false } });
  assert.equal((await api("GET", LIGHT)).body.working[0].idle_paused, true, "a computer call wakes nothing");
  await store.command("idle", { kind: "steer", body: { content: "go on", answers: false } });
  assert.deepEqual((await api("GET", LIGHT)).body.working.filter((run) => run.idle_paused), [], "a message waiting has woken it");
  assert.equal((await api("GET", "/runs/idle")).body.idle_paused, undefined, "and the run's own read says so");
});

test("a run paused idle leaves the light list from a person's stop on, with no runner there to end it", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await lightServer(t);
  await pausedIdle(store, "idle", 1, listingSettled);
  await pausedIdle(store, "other", 2, listingSettled);
  const listed = async () => (await api("GET", LIGHT)).body.working.map((run) => [run.run_id, run.idle_paused]);
  assert.deepEqual(await listed(), [["other", true], ["idle", true]]);
  assert.equal((await api("POST", "/runs/idle/stop", {})).status, 200);
  assert.deepEqual(await listed(), [["other", true]], "right after the stop");
  const read = (await api("GET", "/runs/idle")).body;
  assert.deepEqual([read.status, read.idle_paused], ["input_required", undefined], "as the run's own read says");
  await listingSettled();
  assert.deepEqual(await listed(), [["other", true]], "once its listing is built again");
});

test("a run's read says it waits for a runner only while one is up and it reads queued or working", { timeout: 120_000 }, async (t) => {
  const { api, store } = await lightServer(t);
  await store.runs.create({ id: "waits", agentId: "mine", revisionId: "rev-mine", startedAt: 1 }, { body: { input: { content: "Research widgets." }, title: "Waits", place: { mode: "runner" } } });
  assert.equal((await api("GET", "/runs/waits")).body.waiting, undefined, "no runner is running");
  await store.runners.put({ runner: "full", incarnation: "one", refused: null, host: null, port: null, version: "0.1.0", slots: 0 });
  const queued = (await api("GET", "/runs/waits")).body;
  assert.deepEqual([queued.status, queued.waiting], ["queued", { for: "runner", ahead: 0, message: "Waiting for a free runner." }]);
  // Claimable all the same, and waiting on a person: `pending` says so.
  const { claim } = await working(store, "asks", 2);
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "agentrun.ask", data: { callId: "c1", tool: "web_search", args: {}, requestedAt: new Date(0).toISOString() } } }], BACKGROUND_CONTEXT);
  await store.release(claim);
  assert.ok((await store.runs.claimable()).includes("asks"));
  const asks = (await api("GET", "/runs/asks")).body;
  assert.deepEqual([asks.status, asks.waiting], ["input_required", undefined]);
});
