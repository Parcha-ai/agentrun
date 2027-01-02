// How an agent's runs stand, on GET /agents and GET /agents/{agent_id} (agentstanding/1): how many ask, wait, work and are
// queued, when the newest started, and the one run to show. Read from the runs' rows in one read, on both stores: these
// hold which runs count, which run is shown, and that a workspace's read counts its own alone.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { API_ONLY_ROUTES, WORKSPACE_ROUTES } from "../dist/api-only.js";
import { audienceOf } from "../dist/audience.js";
import { wakeTarget } from "../dist/run-wakes.js";
import { openStore } from "../dist/store/index.js";
import { schemaProblems } from "./schema-support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

/** A server with no runner whose lister builds only when asked, over the store the suite runs on. */
async function quiet(t, options = {}) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  return serve(t, { runner: false, listerIdleMs: Infinity, openStore, ...options });
}

const agent = (store, id, workspace) => store.agents.create({ id, name: id, ...(workspace ? { workspace } : {}) }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer.", tools: [] } });

/** Run `id` of `agentId`, started at `startedAt`, its row's state `state`, its listing saying `status` and `pending`. */
async function run(store, agentId, id, startedAt, { state = "parked", status = null, pending = null } = {}) {
  await store.runs.create({ id, agentId, revisionId: `rev-${agentId}`, startedAt }, { body: { input: { content: "Go." }, title: id, place: { mode: "runner" } } });
  if (state !== "queued") {
    const claim = await store.claim(id, "test-runner", { leaseMs: 600_000 });
    if (state === "parked") await store.release(claim, { state });
    else if (state !== "running") await store.runs.update(claim, state === "stopped" ? { state, outcome: "stopped" } : { state });
  }
  if (status) await store.runs.putListing(id, await store.runs.listMark(id), { item: { run_id: id, title: id, status, pending }, cut: "none", status, live: false, until: null, flags: 0 });
}

const asked = (minute) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
const question = (minute) => ({ kind: "question", question: "Which one?", asked_at: asked(minute) });

test("each run counts once, for what it waits on, and the run that asked last is the one to show", { timeout: 60_000 }, async (t) => {
  const { store } = await quiet(t);
  for (const id of ["busy", "waits", "works", "rests", "none", "shelved"]) await agent(store, id);
  await run(store, "busy", "asked-last", 1, { status: "input_required", pending: question(9) });
  await run(store, "busy", "asked-first", 5, { status: "input_required", pending: question(2) });
  await run(store, "busy", "approval", 6, { status: "input_required", pending: { kind: "approval", requested_at: asked(30) } });
  // Its host paused it at its question: it asks still.
  await run(store, "busy", "asked-paused", 4, { state: "stopped", status: "input_required", pending: { ...question(1), kind: "stopped", pause: "question" } });
  await run(store, "busy", "at-work", 7, { state: "running", status: "working" });
  await run(store, "busy", "in-line", 8, { state: "queued", status: "queued" });
  await run(store, "waits", "cap", 1, { status: "input_required", pending: { kind: "budget", at: asked(8) } });
  await run(store, "waits", "browser", 2, { status: "input_required", pending: { kind: "browser", asked_at: asked(3) } });
  // Never listed yet: its row says it.
  await run(store, "works", "older", 1, { state: "running" });
  await run(store, "works", "newer", 2, { state: "running" });
  await run(store, "works", "newest-queued", 3, { state: "queued" });
  // A turn that ended, one a person stopped and one that is over wait for nobody.
  await run(store, "rests", "answered", 1, { status: "input_required" });
  await run(store, "rests", "stopped", 2, { state: "stopped", status: "input_required", pending: { kind: "stopped" } });
  await run(store, "rests", "over", 3, { state: "ended" });
  await run(store, "shelved", "put-away", 1, { status: "input_required", pending: question(1) });
  await store.runs.archive("put-away", true);

  const standing = await store.runs.standing(["busy", "waits", "works", "rests", "none", "shelved"]);
  assert.deepEqual(Object.fromEntries(standing), {
    busy: { asks: 3, waiting: 1, working: 1, queued: 1, lastAt: 8, top: "asked-last" },
    waits: { asks: 0, waiting: 2, working: 0, queued: 0, lastAt: 2, top: "cap" },
    works: { asks: 0, waiting: 0, working: 2, queued: 1, lastAt: 3, top: "newer" },
    rests: { asks: 0, waiting: 0, working: 0, queued: 0, lastAt: 3 },
  });
  assert.deepEqual([...await store.runs.standing([])], []);
});

const broken = { kind: "stopped", broke_off: true };
const login = { kind: "stopped", reason: "model_login_plan_limit" };

for (const [why, pending] of [["broke off by itself", broken], ["its model login stopped", login]]) {
  test(`a turn that ${why} counts once under waiting and can be top`, { timeout: 60_000 }, async (t) => {
    const { store } = await quiet(t);
    await agent(store, "mine");
    await run(store, "mine", "held", 1, { state: "stopped", status: "input_required", pending });
    assert.deepEqual((await store.runs.standing(["mine"])).get("mine"), {
      asks: 0, waiting: 1, working: 0, queued: 0, lastAt: 1, top: "held",
    });
  });
}

async function scheduleWake(t, store, opens) {
  const nextAt = Date.now() + 3_600_000;
  await store.triggers.create({
    id: "opening", agentId: "mine", name: "opening", enabled: true, source: { kind: "schedule", at: new Date(nextAt).toISOString() },
    target: wakeTarget("opens", { by: "run", reason: "Check again." }), nextAt, catchupWindowS: 3600,
  });
  t.mock.method(store.triggers, "opensEnd", async (id, runId) => opens && id === "opening" && runId === "opens");
}

for (const opens of [true, false]) {
  test(opens ? "a broken turn its own wake opens stays out of waiting and top" : "a broken turn its own wake cannot open counts under waiting and can be top", { timeout: 60_000 }, async (t) => {
    const { store } = await quiet(t);
    await agent(store, "mine");
    await run(store, "mine", "opens", 2, { state: "stopped", status: "input_required", pending: broken });
    await scheduleWake(t, store, opens);
    const standing = async () => (await store.runs.standing(["mine"])).get("mine");
    const { waiting, top } = await standing();
    assert.deepEqual([waiting, top], opens ? [0, undefined] : [1, "opens"]);
    await run(store, "mine", "queued", 1, { state: "queued" });
    assert.equal((await standing()).top, opens ? "queued" : "opens");
  });
}

test("only agents with a stopped wait need a wake read, and a due firing can open a model login stop", { timeout: 60_000 }, async (t) => {
  const { store } = await quiet(t);
  await agent(store, "mine");
  await agent(store, "other");
  await run(store, "other", "question", 1, { status: "input_required", pending: question(1) });
  await run(store, "mine", "opens", 2, { state: "stopped", status: "input_required", pending: login });
  await scheduleWake(t, store, true);
  await store.triggers.update("opening", { enabled: false, nextAt: null });
  const reads = t.mock.method(store.triggers, "ofAgents");
  await store.runs.standing(["other"]);
  assert.equal(reads.mock.callCount(), 0);
  const both = await store.runs.standing(["other", "mine"]);
  assert.deepEqual(reads.mock.calls.map((call) => call.arguments[0]), [["mine"]]);
  assert.equal(both.get("mine").waiting, 1);
  await store.triggers.record("opening", [{ key: "due", by: "schedule", nominalAt: Date.now(), status: "due", attrs: {} }]);
  const { waiting, top } = (await store.runs.standing(["mine"])).get("mine");
  assert.deepEqual([waiting, top], [0, undefined]);
});

test("asks and waiting together count the waiting and stopped runs listed by needs_person", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_RUN_WAKES: "1" });
  let store;
  const { api } = await quiet(t, { openStore: async (options) => (store = await openStore(options)) });
  await agent(store, "mine");
  const waits = {
    broken, login, opens: broken, person: { kind: "stopped" },
    paused: { ...question(1), kind: "stopped", pause: "question" },
    approval: { kind: "approval", requested_at: asked(2) },
  };
  for (const [id, pending] of Object.entries(waits)) {
    await run(store, "mine", id, 1, { state: pending.kind === "stopped" ? "stopped" : "parked" });
  }
  await api("GET", "/runs");
  for (const [id, pending] of Object.entries(waits)) {
    const [{ listing, listMark }] = await store.runs.listings([id]);
    await store.runs.putListing(id, listMark, { ...listing, item: { ...listing.item, status: "input_required", state: pending.kind === "stopped" ? "idle" : "waiting", pending }, status: "input_required", live: false, until: null, flags: 0 });
  }
  await scheduleWake(t, store, true);
  const { body: { runs } } = await api("GET", "/runs?scope=needs_person");
  assert.deepEqual(runs.map((row) => row.run_id).sort(), ["approval", "broken", "login", "paused"]);
  const { asks, waiting, top } = (await store.runs.standing(["mine"])).get("mine");
  assert.equal(asks + waiting, runs.length);
  assert.deepEqual([asks, top], [1, "paused"]);
});

test("a stopped run keeps its listed wait until a fresh listing shows a person's stop", { timeout: 60_000 }, async (t) => {
  const { api, store } = await quiet(t);
  await agent(store, "mine");
  await run(store, "mine", "held", 1, { state: "stopped", status: "input_required", pending: broken });
  const { body: { runs } } = await api("GET", "/agents/mine");
  assert.deepEqual([runs.waiting, runs.top], [0, null]);
});

test("an agent's read and the list say how its runs stand, as the document describes it", { timeout: 60_000 }, async (t) => {
  const { api, store, listingSettled } = await quiet(t);
  await agent(store, "mine");
  await agent(store, "new");
  await run(store, "mine", "first", 1_000, { state: "queued" });
  await run(store, "mine", "second", 2_000, { state: "queued" });
  await listingSettled();
  const { body: { agents } } = await api("GET", "/agents");
  const mine = agents.find((one) => one.agent_id === "mine");
  assert.deepEqual(mine.runs, { count: 2, live: 2, asks: 0, waiting: 0, working: 0, queued: 2, last_at: new Date(2_000).toISOString(), top: { run_id: "second", title: "second", status: "queued", pending: null } });
  assert.deepEqual(agents.find((one) => one.agent_id === "new").runs, { count: 0, live: 0, asks: 0, waiting: 0, working: 0, queued: 0, last_at: null, top: null });
  const { body: one } = await api("GET", "/agents/mine");
  assert.deepEqual(one.runs, mine.runs);
  const { body: doc } = await api("GET", "/openapi.json");
  assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/Agent" }, mine), []);
});

test("the run to show is cut of a secret saved since its listing was built", { timeout: 60_000 }, async (t) => {
  const { api, store } = await quiet(t);
  await agent(store, "mine");
  // A listing cut of nothing the server holds now, as one from before a key was saved: the list builds it again.
  await run(store, "mine", "held", 1, { state: "queued", status: "input_required", pending: { kind: "question", question: "stale words", asked_at: asked(1) } });
  const { body } = await api("GET", "/agents/mine");
  assert.equal(body.runs.top.status, "queued");
  // Its new status is read into the numbers too.
  assert.deepEqual([body.runs.asks, body.runs.queued], [0, 1]);
  assert.ok(!JSON.stringify(body.runs).includes("stale words"), JSON.stringify(body.runs));
});

test("a run that moved since it was listed stands by what it still waits on, else by its row", { timeout: 60_000 }, async (t) => {
  const { store } = await quiet(t);
  const pending = { broken, login, question: question(3), approval: { kind: "approval", requested_at: asked(3) }, stopped: { kind: "stopped" } };
  const none = { asks: 0, waiting: 0, working: 0, queued: 0 };
  // Listed as each of these while its runner held it, then moved: still at work, let go of, stopped, and
  // opened again by a message after that.
  for (const [name, status, held, letGo, stopped, reopened] of [
    ["question", "input_required", "asks", "asks", null, "asks"],
    ["approval", "input_required", "waiting", "waiting", null, "waiting"],
    ["broken", "input_required", "working", null, "waiting", "working"],
    ["login", "input_required", "working", null, "waiting", "working"],
    ["stopped", "input_required", "working", null, null, "working"],
    ["answered", "input_required", "working", null, null, "working"],
    ["working", "working", "working", "working", null, "working"],
    ["queued", "queued", "working", "queued", null, "working"],
    ["completed", "completed", "working", null, null, "working"],
  ]) {
    for (const [move, expected] of Object.entries({ held, letGo, stopped, reopened })) {
      const id = `${name}-${move.toLowerCase()}`;
      await agent(store, id);
      await store.runs.create({ id, agentId: id, revisionId: `rev-${id}`, startedAt: 1 }, { body: { input: { content: "Go." }, title: id, place: { mode: "runner" } } });
      const claim = await store.claim(id, "test-runner", { leaseMs: 600_000 });
      if (move === "reopened") await store.runs.update(claim, { state: "stopped", outcome: "stopped" });
      await store.runs.putListing(id, await store.runs.listMark(id), { item: { run_id: id, title: id, status, pending: pending[name] ?? null }, cut: "none", status, live: false, until: null, flags: 0 });
      if (move === "held") await store.runs.update(claim, { summary: "On it." });
      if (move === "letGo") await store.release(claim, { state: "parked" });
      if (move === "stopped") await store.runs.update(claim, { state: "stopped", outcome: "stopped" });
      if (move === "reopened") await store.runs.reopen(id, { kind: "steer", body: { text: "Go on." } }, {});
      const { lastAt: _, top, ...counts } = (await store.runs.standing([id])).get(id);
      assert.deepEqual([counts, top], [expected ? { ...none, [expected]: 1 } : none, expected ? id : undefined], id);
    }
  }
});

test("a question answered since is not shown, and the next one that still asks is", { timeout: 60_000 }, async (t) => {
  const { api, store } = await quiet(t);
  await agent(store, "mine");
  await run(store, "mine", "still-asks", 1, { state: "queued" });
  await run(store, "mine", "answered", 2, { state: "queued" });
  await api("GET", "/runs"); // lists both, each cut of what the server holds
  for (const [id, minute] of [["still-asks", 1], ["answered", 2]]) {
    const [{ listing, listMark }] = await store.runs.listings([id]);
    await store.runs.putListing(id, listMark, { ...listing, item: { ...listing.item, status: "input_required", pending: question(minute) }, status: "input_required", live: false, until: null, flags: 0 });
  }
  const runs = async () => (await api("GET", "/agents/mine")).body.runs;
  const before = await runs();
  assert.deepEqual([before.asks, before.working, before.top.run_id], [2, 0, "answered"]);
  // It goes on: its row moves, its listing is behind.
  await store.claim("answered", "test-runner", { leaseMs: 600_000 });
  const after = await runs();
  // Claimed, with nothing written by its runner yet, it reads as queued.
  assert.deepEqual([after.asks, after.working, after.queued, after.top.run_id, after.top.pending.kind], [1, 0, 1, "still-asks", "question"]);
});

test("a workspace's read counts its own runs alone", { timeout: 60_000 }, async (t) => {
  const token = randomBytes(24).toString("hex");
  const { url, store, listingSettled } = await quiet(t, { apiOnly: true, tokens: [{ id: "v2", token }], workspaceTokens: ["v2"] });
  await agent(store, "one", "org:one");
  await agent(store, "two", "org:two");
  await run(store, "one", "run-one", 1, { state: "queued" });
  await run(store, "two", "run-two", 2, { state: "queued" });
  await listingSettled();
  const read = async (workspace) => (await (await fetch(`${url}/v2/agents`, { headers: { authorization: `Bearer ${token}`, "agentrun-workspace": workspace } })).json()).agents.map((one) => [one.agent_id, one.runs.queued, one.runs.top?.run_id]);
  assert.deepEqual(await read("org:one"), [["one", 1, "run-one"]]);
  assert.deepEqual(await read("org:two"), [["two", 1, "run-two"]]);
  assert.deepEqual([...await store.runs.standing(["one", "two"], { workspace: "org:one" })].map(([id]) => id), ["one"]);
});

test("who may read an agent here may read its runs, so what `runs` says of them tells nobody more than the runs list", () => {
  for (const [which, routes] of Object.entries({ API_ONLY_ROUTES, WORKSPACE_ROUTES })) for (const name of ["listAgents", "getAgent"]) {
    assert.ok(!routes.has(name) || (routes.has("listAllRuns") && routes.has("listRuns")), `${which}: ${name} without the runs list`);
  }
  assert.equal(audienceOf("listAgents"), audienceOf("listAllRuns"));
});

test("a run's row names its agent, however the list is asked for, and an archived agent's too", { timeout: 60_000 }, async (t) => {
  const { api, store, listingSettled } = await quiet(t);
  await store.agents.create({ id: "mine", name: "Lamp shop" }, { id: "rev-mine", kind: "agentic", body: { instructions: "Answer.", tools: [] } });
  await run(store, "mine", "run-1", 1_000, { state: "queued" });
  await listingSettled();
  const names = async (query) => (await api("GET", `/runs${query}`)).body.runs.map((row) => [row.run_id, row.agent_name]);
  for (const query of ["", "?status=queued", "?agent=mine", "?scope=active"]) assert.deepEqual(await names(query), [["run-1", "Lamp shop"]], query);
  assert.equal((await api("POST", "/agents/mine/archive")).status, 200);
  assert.deepEqual(await names("?archived=true"), [["run-1", "Lamp shop"]]);
  const { body: document } = await api("GET", "/openapi.json");
  assert.deepEqual(schemaProblems(document, { $ref: "#/components/schemas/RunSummary" }, (await api("GET", "/runs?archived=true")).body.runs[0]), []);
});

test("a run's row leaves out the name of an agent of another workspace, and cuts a secret held in one", { timeout: 60_000 }, async (t) => {
  // Made here, so no credential-shaped literal is in the source; the server holds it as one of its keys.
  const held = ["not", "a", "real", "key", "agent", "name", randomBytes(6).toString("hex")].join("-");
  withEnv(t, { AGENTRUN_TEST_AGENT_NAME_API_KEY: held });
  const { api, store, listingSettled } = await quiet(t);
  await agent(store, "theirs", "org:two");
  await store.agents.create({ id: "leaky", name: `Uses ${held} daily` }, { id: "rev-leaky", kind: "agentic", body: { instructions: "Answer.", tools: [] } });
  await run(store, "leaky", "run-leaky", 1_000, { state: "queued" });
  await run(store, "theirs", "run-theirs", 2_000, { state: "queued" });
  await store.runs.create({ id: "run-lent", agentId: "theirs", revisionId: "rev-theirs", startedAt: 3_000, workspace: "org:one" }, { body: { input: { content: "Go." }, title: "run-lent", place: { mode: "runner" } } });
  await listingSettled();
  for (const query of ["", "?status=queued", "?scope=active"]) {
    const { body } = await api("GET", `/runs${query}`);
    assert.deepEqual(body.runs.map((row) => [row.run_id, row.agent_name]), [["run-lent", undefined], ["run-theirs", "theirs"], ["run-leaky", "Uses [redacted] daily"]], query);
    assert.equal(JSON.stringify(body).includes(held), false);
  }
});
