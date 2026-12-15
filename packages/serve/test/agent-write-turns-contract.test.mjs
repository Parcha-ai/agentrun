// A write can pass the router's live check and still lose its turn to a DELETE.
// Drive that window through the server's store handle and read the result on a second handle.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gradesOf } from "../dist/learn/promote.js";
import { callerNow } from "../dist/run-caller.js";
import { openStore } from "../dist/store/index.js";
import { agentHomeFolder } from "../dist/workspace/paths.js";
import { call, serve, serverLog } from "./support.mjs";

const archived = Date.UTC(2026, 0, 2);
const purged = Date.UTC(2026, 0, 3);
const privateText = "fixture words for a late write";
const iso = (ms) => ms === null ? null : new Date(ms).toISOString();

async function fixture(t, options = {}, stderr = serverLog(t)) {
  let host;
  const lines = [];
  const { port, token, store, data } = await serve(t, {
    runner: false,
    log: (line) => lines.push(line),
    openStore: async (opts) => (host = await openStore(opts)),
    ...options,
  });

  function clean(value) {
    const text = JSON.stringify(value);
    assert.ok(!text.includes(token) && !text.includes(privateText), "private input in the reply or log");
  }
  t.after(() => clean([lines, stderr.text()]));

  async function seed(id = "alpha") {
    await store.agents.create({ id, name: id }, {
      id: "rev-" + id, kind: "agentic", body: { instructions: "Answer." },
    });
  }

  async function end(id, agentId = "alpha", costUsd = 0, costUpperBound = false) {
    await store.runs.create(
      { id, agentId, revisionId: "rev-" + agentId },
      { body: { title: "Test", place: { mode: "runner" }, input: { message: "Hello." } } },
    );
    const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
    assert.ok(claim);
    await store.runs.update(claim, {
      state: "ended", outcome: "completed", endedAt: Date.UTC(2026, 0, 1), costUsd, costUpperBound,
    });
    await store.release(claim);
  }

  async function send(method, path, body, headers = {}) {
    const reply = await call(port, {
      method, path: "/v2" + path, body,
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "x-request-id": "turn", ...headers },
    });
    clean([reply.text, reply.headers]);
    return reply;
  }

  const grade = (id) => send("PUT", "/runs/" + id + "/grade", { correct: true }, { "agentrun-caller": "grader" });
  const message = (id) => send("POST", "/runs/" + id + "/messages", { content: privateText });
  const remove = (id) => send("DELETE", "/runs/" + id);
  await seed();
  return { data, store, host, seed, end, send, grade, message, remove, stderr };
}

function refused(reply, status, code, message, details) {
  assert.equal(reply.status, status, reply.text);
  assert.equal(reply.headers["cache-control"], "no-store");
  assert.equal(reply.headers["x-content-type-options"], "nosniff");
  assert.equal(reply.text, JSON.stringify({ error: { code, message, retryable: false, request_id: "turn", details } }));
}

function deleting(reply) {
  refused(reply, 409, "agent_not_runnable",
    "The agent alpha is being deleted (DELETE /v2/agents/alpha): it starts no run, opens none again and takes no new trigger or write. Send the DELETE again to finish it.");
}

function gone(reply, row, cost, bound, tools) {
  refused(reply, 410, "purged",
    `The run ${row.id} was purged: what it was given and did is gone, and its cost stays in every total.`, {
      run_id: row.id, agent_id: "alpha", state: "ended", started_at: iso(row.startedAt), ended_at: iso(row.endedAt),
      cost_usd: cost, cost_upper_bound: bound, tools_usd: tools, purged_at: iso(row.purgedAt),
    });
}

// Background jobs can read the same rows. Only observe and change reads inside the
// grade request, at dispatch, at the start of the handler and inside the write turn.
function trace(t, host, changes = {}) {
  const events = [];
  function watch(table, name, matches, change) {
    const get = table.get;
    t.mock.method(table, "get", async function (id) {
      if (!callerNow()?.endsWith("/grader") || !matches(id)) return get.call(this, id);
      assert.equal(this, table);
      events.push(name);
      const value = await get.call(this, id);
      return change ? change(value, id) : value;
    });
  }
  watch(host.agents, "agent", (id) => id === "alpha", changes.agent);
  watch(host.runs, "run", (id) => id.startsWith("sample"), changes.run);
  watch(host.settings, "marker", (id) => id === "agent.purging.alpha", changes.marker);
  return events;
}

test("a purge between admission and the write keeps the exact, bounded, zero and unknown amounts on the 410", async (t) => {
  const { host, store, end, grade } = await fixture(t);
  const cases = [
    ["sample-exact", 0.125, false, 0.025],
    ["sample-bound", 0.75, true, 0.1],
    ["sample-zero", 0, false, 0],
    ["sample-unknown", null, false, null],
  ];
  for (const [id, cost, bound] of cases) await end(id, "alpha", cost, bound);

  let current;
  const events = trace(t, host, {
    async agent(row) {
      const [id, cost, , tools] = current;
      await store.runs.purge(id, {
        meters: tools === null ? null : { tools }, spend: { usd: cost }, learning: null,
      });
      return row;
    },
  });

  for (const amounts of cases) {
    current = amounts;
    events.length = 0;
    const [id, cost, bound, tools] = current;
    const reply = await grade(id);
    assert.deepEqual(events, ["run", "run", "agent", "run"]);
    const row = await store.runs.get(id);
    assert.notEqual(row.purgedAt, null);
    assert.deepEqual([row.costUsd, row.costAtMostUsd], bound ? [null, cost] : [cost, null]);
    gone(reply, row, cost, bound, tools);
  }
  assert.deepEqual(await gradesOf(store.learning, "alpha"), []);
});

test("a run missing only on the in-turn read answers 404 before the grade is written", async (t) => {
  const { host, store, end, grade } = await fixture(t);
  await end("sample");
  let reads = 0;
  const events = trace(t, host, { run: (row) => ++reads === 3 ? undefined : row });
  refused(await grade("sample"), 404, "not_found", "no run sample");
  assert.deepEqual(events, ["run", "run", "agent", "run"]);
  assert.deepEqual(await gradesOf(store.learning, "alpha"), []);
});

test("agent tombstone wins over external deletion, then the marker matters only on an archive", async (t) => {
  const { host, store, end, grade } = await fixture(t);
  await end("sample");
  let patch;
  const events = trace(t, host, { agent: (row) => ({ ...row, ...patch }) });
  await store.settings.put("agent.purging.alpha", false);

  patch = { purgedAt: purged, archivedAt: archived, externalRef: "host:alpha" };
  refused(await grade("sample"), 410, "purged",
    "The agent alpha was purged: its definition, learning and runs' content are gone, and its runs' cost stays in every total.", {
      agent_id: "alpha", archived_at: iso(archived), purged_at: iso(purged),
    });
  assert.deepEqual(events.splice(0), ["run", "run", "agent"]);

  patch = { archivedAt: archived, externalRef: "host:alpha" };
  deleting(await grade("sample"));
  assert.deepEqual(events.splice(0), ["run", "run", "agent"]);

  patch = { archivedAt: archived };
  deleting(await grade("sample"));
  assert.deepEqual(events.splice(0), ["run", "run", "agent", "marker"]);
  assert.deepEqual(await gradesOf(store.learning, "alpha"), []);

  patch = {};
  assert.equal((await grade("sample")).status, 200);
  assert.deepEqual(events.slice(0, 4), ["run", "run", "agent", "run"]);
  await store.settings.remove("agent.purging.alpha");
  patch = { archivedAt: archived };
  events.length = 0;
  assert.equal((await grade("sample")).status, 200);
  assert.deepEqual(events.slice(0, 5), ["run", "run", "agent", "marker", "run"]);
  assert.equal((await gradesOf(store.learning, "alpha")).length, 1);
});

// A queued notification competes with a completed reply. This catches a skipped
// turn without waiting for a timer, and an unrelated request must win its race.
async function holding(t, fail = false) {
  const reached = Promise.withResolvers();
  const held = Promise.withResolvers();
  let waiting;
  const queued = (id, n) => waiting.resolve([id, n]);
  const server = await fixture(t, {
    deleteTurnQueued: queued,
    agentDeleteAt: async (step, id) => {
      if (step !== "run_forgotten" || id !== "sample") return;
      reached.resolve();
      await held.promise;
      if (fail) {
        fail = false;
        throw new Error("interrupted delete");
      }
    },
  });
  await server.end("sample");
  const deleting = server.remove("sample");
  const early = await Promise.race([reached.promise, deleting]);
  assert.equal(early, undefined, early?.text);
  return {
    ...server, queued, deleting,
    release: () => held.resolve(),
    async next(reply) {
      waiting = Promise.withResolvers();
      return Promise.race([waiting.promise, reply]);
    },
  };
}

test("a message and grade queue behind DELETE and neither writes after the tombstone", async (t) => {
  const { host, store, next, release, deleting, grade, message } = await holding(t);
  const events = trace(t, host);
  let writing, sending;
  try {
    writing = grade("sample");
    assert.deepEqual(await next(writing), ["alpha", 1]);
    assert.deepEqual(events, ["run", "run"], "the agent and the final row are both read inside the turn");
    sending = message("sample");
    assert.deepEqual(await next(sending), ["alpha", 2]);
  } finally {
    release();
  }
  assert.equal((await deleting).status, 204);
  const row = await store.runs.get("sample");
  assert.notEqual(row.purgedAt, null);
  for (const reply of await Promise.all([writing, sending])) {
    gone(reply, row, 0, false, row.metrics.purged.meters?.tools ?? null);
  }
  assert.deepEqual(await store.commands("sample", 0), []);
  assert.deepEqual(await gradesOf(store.learning, "alpha"), []);
});

test("another agent and the same agent on another server proceed while a delete waits", async (t) => {
  const { seed, end, grade, next, release, deleting, queued, stderr } = await holding(t);
  try {
    const other = await fixture(t, { deleteTurnQueued: queued }, stderr);
    await other.end("sample");
    await seed("beta");
    await end("other", "beta");
    const beta = await next(grade("other"));
    assert.equal(beta.status, 200, JSON.stringify(beta));
    const alpha = await next(other.grade("sample"));
    assert.equal(alpha.status, 200, JSON.stringify(alpha));
  } finally {
    release();
  }
  assert.equal((await deleting).status, 204);
});

test("an interrupted delete releases its waiter, and the next DELETE can finish", async (t) => {
  const { store, next, release, deleting, grade, remove } = await holding(t, true);
  let writing;
  try {
    writing = grade("sample");
    assert.deepEqual(await next(writing), ["alpha", 1]);
  } finally {
    release();
  }
  assert.equal((await deleting).status, 500);
  assert.equal((await writing).status, 200);
  const grades = await gradesOf(store.learning, "alpha");
  assert.deepEqual(grades.map((one) => one.run), ["sample"]);
  assert.equal((await remove("sample")).status, 204);
  assert.deepEqual(await gradesOf(store.learning, "alpha"), []);
});

test("an interrupted agent purge refuses a home write until retry, without recreating the home", async (t) => {
  let interrupt = true;
  const { store, data, send } = await fixture(t, {
    agentDeleteAt(step) {
      if (step === "after_step_2" && interrupt) {
        interrupt = false;
        throw new Error("interrupted agent purge");
      }
    },
  });
  await store.agents.archive("alpha", true);
  const name = "late.txt";
  const path = ["/agents", "alpha", "home", "files", name].join("/");
  const write = () => send("PUT", path, privateText);
  const remove = () => send("DELETE", "/agents/alpha");
  const file = join(agentHomeFolder(data, "alpha"), name);
  assert.equal((await remove()).status, 500);
  assert.equal(await store.settings.get("agent.purging.alpha"), true);
  deleting(await write());
  assert.equal(existsSync(file), false);
  assert.equal((await remove()).status, 204);
  assert.equal(await store.settings.get("agent.purging.alpha"), undefined);
  assert.equal((await write()).status, 410);
  assert.equal(existsSync(agentHomeFolder(data, "alpha")), false);
});
