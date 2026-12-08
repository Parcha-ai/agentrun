import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { openStore } from "../dist/store/index.js";
import { STEADY_LEASE, until, within } from "./runner-support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { agent, serve, withEnv } from "./support.mjs";

async function serveList(t, options) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  return serve(t, { listerIdleMs: Infinity, ...options });
}

test("the input_required filter includes an asking run whose runner releases it during the list read", { timeout: 120_000 }, async (t) => {
  let beforeFilteredRead;
  const { api, data, store } = await serveList(t, {
    runnerTiming: STEADY_LEASE,
    openStore: async (options) => {
      const opened = await openStore(options);
      const listed = opened.runs.listed;
      t.mock.method(opened.runs, "listed", async (filter) => {
        if (filter.agentId === "asks" && filter.status === "input_required") await beforeFilteredRead?.();
        return listed(filter);
      });
      return opened;
    },
  });
  const releasing = Promise.withResolvers();
  const allowRelease = Promise.withResolvers();
  const released = Promise.withResolvers();
  let runId;
  const prototype = Object.getPrototypeOf(store);
  const release = prototype.release;
  t.mock.method(prototype, "release", async function (claim, options) {
    if (claim.runId !== runId) return release.call(this, claim, options);
    releasing.resolve();
    await allowRelease.promise;
    try {
      return await release.call(this, claim, options);
    } finally {
      released.resolve();
    }
  });

  try {
    assert.equal((await api("POST", "/agents", agent("asks", { tools: ["ask_person"] }))).status, 201);
    const ask = join(data, "ask");
    const started = await api("POST", "/agents/asks/runs", { input: { content: `Pick a region once ${ask} exists.` } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    runId = started.body.run_id;
    await writeFile(ask, "");
    await within(releasing.promise, "the asking run reaches release", 30_000);

    const path = "/runs?agent=asks";
    assert.equal((await api("GET", `/runs/${runId}`)).body.status, "input_required");
    const before = await api("GET", path);
    assert.deepEqual(before.body.runs.map((run) => run.status), ["input_required"]);
    const [{ listStatus, behind }] = (await store.runs.listed({ agentId: "asks", archived: false, limit: 1 })).rows;
    assert.equal(listStatus, "input_required");
    assert.equal(behind, false);

    let releasedDuringRead = false;
    beforeFilteredRead = async () => {
      beforeFilteredRead = undefined;
      allowRelease.resolve();
      await within(released.promise, "the release commits", 30_000);
      assert.equal((await store.runs.get(runId)).runner, null);
      releasedDuringRead = true;
    };
    const filtered = await api("GET", `${path}&status=input_required`);
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.ok(releasedDuringRead, "the release landed during the filtered read");
    assert.equal((await api("GET", `/runs/${runId}`)).body.status, "input_required");
    assert.deepEqual(filtered.body.runs.map((run) => run.run_id), [runId], "the filter includes the same run as its detail read");
  } finally {
    allowRelease.resolve();
  }
});

test("a status-filtered list pages the live matches when writes keep defeating its listing repairs", { timeout: 120_000 }, async (t) => {
  const { api, store } = await serveList(t, {
    runner: false,
    openStore: async (options) => {
      const opened = await openStore(options);
      // A competing write moved the mark before each repair could be kept.
      t.mock.method(opened.runs, "putListing", async () => false);
      return opened;
    },
  });
  for (const id of ["mine", "other"]) {
    await store.agents.create({ id, name: id }, { id: `rev-${id}`, kind: "agentic", body: { instructions: "Answer." } });
  }
  const insert = (id, startedAt, agentId = "mine") => store.runs.create({ id, agentId, revisionId: `rev-${agentId}`, startedAt });
  await insert("older", 1);
  await insert("newer", 2);
  await insert("failed", 3);
  await insert("excluded", 4, "other");
  const claim = await store.claim("failed", "test-runner");
  assert.ok(claim);
  await store.runs.update(claim, { state: "failed" });

  const url = "/runs?agent=mine&status=queued&limit=1";
  const first = await api("GET", url);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(first.body.runs.map((run) => [run.run_id, run.status]), [["newer", "queued"]]);
  assert.ok(first.body.next_cursor);
  const second = await api("GET", `${url}&cursor=${first.body.next_cursor}`);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.deepEqual(second.body.runs.map((run) => [run.run_id, run.status]), [["older", "queued"]]);
  assert.equal(second.body.next_cursor, null);
});

test("a status-filtered list whose listings stay behind builds no view of a settled run", { timeout: 120_000 }, async (t) => {
  const reads = [];
  const readAt = new Map();
  let counting = false;
  const { api, store } = await serveList(t, {
    runner: false,
    openStore: async (options) => {
      const opened = await openStore(options);
      // A competing write moved the mark before each repair could be kept.
      t.mock.method(opened.runs, "putListing", async () => false);
      // Each view a list builds reads its run's row first (store-view.ts storeRunOf).
      const get = opened.runs.get;
      t.mock.method(opened.runs, "get", async (runId) => {
        if (counting) reads.push(runId);
        readAt.set(runId, Date.now());
        return get.call(opened.runs, runId);
      });
      return opened;
    },
  });
  await store.agents.create({ id: "mine", name: "mine" }, { id: "rev-mine", kind: "agentic", body: { instructions: "Answer." } });
  // The oldest run waits queued; every later one has settled (its row says its status), so a list walking newest first
  // passes all of them before it reaches the match.
  await store.runs.create({ id: "waiting", agentId: "mine", revisionId: "rev-mine", startedAt: 1 });
  const settled = Array.from({ length: 20 }, (_, i) => `settled-${String(i).padStart(2, "0")}`);
  for (const [i, id] of settled.entries()) {
    await store.runs.create({ id, agentId: "mine", revisionId: "rev-mine", startedAt: 10 + i });
    const claim = await store.claim(id, "test-runner");
    assert.ok(claim);
    await store.runs.update(claim, { state: "failed" });
  }

  // Each settled run's end is told (its notice reads the run) apart from any list: those reads are over before counting.
  await until(() => settled.every((id) => readAt.has(id)) && Math.max(...readAt.values()) < Date.now() - 500, "the end notices' reads", 60_000);
  counting = true;
  const listed = await api("GET", "/runs?agent=mine&status=queued&limit=5");
  counting = false;
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.runs.map((run) => [run.run_id, run.status]), [["waiting", "queued"]]);
  assert.equal(listed.body.next_cursor, null);
  // Only a run still going can say another status than its row: a settled run's view is never built for the filter.
  assert.deepEqual(reads.filter((id) => id.startsWith("settled-")), [], "the list built views of settled runs");

  // A later page counts the settled runs it skips by their rows: it builds the views of its own page only.
  const first = await api("GET", "/runs?agent=mine&status=failed&limit=10");
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.ok(first.body.next_cursor);
  reads.length = 0;
  counting = true;
  const paged = await api("GET", `/runs?agent=mine&status=failed&limit=5&cursor=${first.body.next_cursor}`);
  counting = false;
  assert.equal(paged.status, 200, JSON.stringify(paged.body));
  const page = ["settled-09", "settled-08", "settled-07", "settled-06", "settled-05"];
  assert.deepEqual(paged.body.runs.map((run) => [run.run_id, run.status]), page.map((id) => [id, "failed"]));
  assert.deepEqual([...new Set(reads)].filter((id) => !page.includes(id)), [], "the list built views of runs its offset skips");
});
