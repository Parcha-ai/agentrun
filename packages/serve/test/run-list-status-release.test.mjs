import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { changeWorkflow, correctionsWrite } from "../dist/learning-routes.js";
import { blobOid } from "../dist/learn/rows.js";
import { openPostgresStore, openStore } from "../dist/store/index.js";
import { LISTING_HELD } from "../dist/store/schema.js";
import { workflow } from "./learn-format-support.mjs";
import { learningAt } from "./learn-support.mjs";
import { landWorkflows } from "./learned-workflow-seed-support.mjs";
import { STEADY_LEASE, until, within } from "./runner-support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL } from "./store-target.mjs";
import { agent, answerFlow, serve, withEnv } from "./support.mjs";

async function serveList(t, options) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  return serve(t, { listerIdleMs: Infinity, ...options });
}

const listingViews = {
  unfiltered: () => "",
  filtered: (status) => `?status=${status}`,
  factory: (_status, scope) => `?scope=${scope}`,
};

for (const [view, query] of Object.entries(listingViews)) {
  test(`${view} listing matches a fresh rebuild after release, expiry, a cut change and retry`, { timeout: 120_000 }, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const active = `active-${view}`;
    const learning = `learning-${view}`;
    const kept = new Map();
    let store;
    let cold = false;
    let builds = 0;
    let approvalRelist = "unarmed";
    const server = await serveList(t, {
      runner: false,
      openStore: async (options) => {
        store = PG_URL
          ? await openPostgresStore({ ...options, url: PG_URL, schema: process.env.AGENTRUN_STORE_SCHEMA, testClock: Date.now })
          : await openStore({ ...options, now: Date.now });
        const listed = store.runs.listed;
        const listings = store.runs.listings;
        // The reference traverses the real HTTP route and its fresh builder. Bypass only the cache value, keeping the
        // store's page selection, cursor and each route's response serialization in place.
        const withoutListing = (row) => ({ ...row, listing: null });
        t.mock.method(store.runs, "listed", async (filter) => {
          const page = await listed(filter);
          return cold ? { ...page, rows: page.rows.map(withoutListing) } : page;
        });
        t.mock.method(store.runs, "listings", async (ids) => {
          const rows = await listings(ids);
          return cold ? rows.map(withoutListing) : rows;
        });
        const put = store.runs.putListing;
        t.mock.method(store.runs, "putListing", async (id, mark, listing) => {
          builds++;
          const written = await put(id, mark, listing);
          if (written) kept.set(id, listing);
          return written;
        });
        const relist = store.runs.relist;
        t.mock.method(store.runs, "relist", async (options) => {
          if (options.flags !== LISTING_HELD || options.agentId !== learning) return relist(options);
          if (approvalRelist === "armed") {
            approvalRelist = "failed";
            throw new Error("the first relist did not land");
          }
          if (approvalRelist === "failed") {
            const marked = await relist(options);
            approvalRelist = "retried";
            return marked;
          }
          return relist(options);
        });
        return store;
      },
    });

    async function read(id, status, scope) {
      const response = await fetch(`${server.baseUrl}/agents/${id}/runs${query(status, scope)}`, {
        headers: { authorization: `Bearer ${server.token}`, connection: "close" },
      });
      const bytes = await response.text();
      assert.equal(response.status, 200, bytes);
      const { runs } = JSON.parse(bytes);
      assert.deepEqual(runs.map((row) => [row.run_id, row.status]), [[id, status]]);
      return { bytes, item: runs[0] };
    }

    async function matchesFresh(id, status, scope, event) {
      const answer = await read(id, status, scope);
      const before = builds;
      cold = true;
      try {
        const fresh = await read(id, status, scope);
        assert.ok(builds > before, `${event} forces a real rebuild for the reference`);
        assert.equal(answer.bytes, fresh.bytes, `${event} serves the same bytes as a fresh ${view} list`);
        return answer.item;
      } finally {
        cold = false;
      }
    }

    const row = async (id) => (await store.runs.listings([id]))[0];
    const make = async (id, kind, body) => {
      await store.agents.create({ id, name: id }, { id: `rev-${id}`, kind, body });
      await store.runs.create({ id, agentId: id, revisionId: `rev-${id}` }, { body: { title: "Current title", input: { content: "Work." }, place: { mode: "runner" } } });
    };
    const claim = (id) => store.claim(id, "test-runner", { leaseMs: 60_000 });
    await make(active, "workflow", { workflow: answerFlow() });
    const first = await claim(active);
    await read(active, "working", "active");
    assert.equal((await row(active)).behind, false);
    await store.release(first);
    assert.equal((await row(active)).behind, true, "release makes the kept listing stale");
    await matchesFresh(active, "queued", "active", "release");

    const second = await claim(active);
    await read(active, "working", "active");
    const held = await row(active);
    t.mock.timers.setTime(second.until + 1);
    const expired = await row(active);
    assert.equal(expired.listMark, held.listMark, "expiry changes no row mark");
    assert.equal(expired.behind, true, "the lease makes the kept listing stale");
    await matchesFresh(active, "queued", "active", "expiry");

    const { listMark } = await row(active);
    const current = kept.get(active);
    assert.equal(await store.runs.putListing(active, listMark, { ...current, cut: "an older cut", item: { ...current.item, title: "Old title" } }), true);
    assert.equal((await row(active)).behind, false, "the old cut is stale only at read time");
    assert.equal((await matchesFresh(active, "queued", "active", "cut mismatch")).title, "Current title");

    const name = "file-ticket";
    const readme = `workflows/${name}/README.md`;
    const file = `workflows/${name}/workflow.json`;
    await make(learning, "agentic", { instructions: "File a ticket.", learning: true });
    const seed = await landWorkflows(store, learning, [{ name, description: "Files a ticket", workflow: JSON.parse(workflow({ name })), status: "pending" }]);
    const proposal = { state: "merged", merged: seed, workflows: [{ file, name, pending: true }] };
    await store.runs.update(await claim(learning), { state: "ended", outcome: "escalated" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal } }] });
    await server.listingSettled();
    assert.match((await read(learning, "completed", "review")).item.learning.detail, /Waiting for your OK/);
    assert.equal((await row(learning)).behind, false, "the pending draft was kept before the approval");
    const text = (await learningAt(store, learning)).text(readme);
    approvalRelist = "armed";
    assert.equal((await changeWorkflow(store, learning, readme, { action: "approve", ifMatch: `"${blobOid(text)}"`, refuse: [] })).status, 200);
    await server.listingSettled();
    assert.ok(approvalRelist === "failed" || approvalRelist === "retried", "the first external invalidation failed");
    await server.listingSettled();
    assert.equal(approvalRelist, "retried", "a later pass retried the invalidation");
    // A separate learning save can give the lister another observation before the list is read.
    const corrections = (await learningAt(store, learning)).text("corrections.md") ?? "";
    await correctionsWrite(store, learning, { text: "Keep the ticket title short.\n", ifMatch: `"${blobOid(corrections)}"`, refuse: [] });
    await server.listingSettled();
    const approved = await matchesFresh(learning, "completed", "review", "relist retry");
    assert.match(approved.learning.detail, /Learned the workflow/);
  });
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
