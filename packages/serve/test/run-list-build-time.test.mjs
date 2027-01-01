// A list builds a run's listing again when it is behind or cut of other secrets, one after another before it answers.
// After a lasting secret changes that is every run on the page. So a page builds for a few seconds at most and then ends
// early with the cursor of what it left out, and builds nothing more once its client has gone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLister } from "../dist/run-listing.js";
import { runListRoutes } from "../dist/routes/run-list.js";
import { storeOn } from "./store-helpers.mjs";

const ORIGIN = "http://127.0.0.1:7340";
const KEY = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const LATER = ["Wt5N", "hQ2c", "Jr8M", "vX3e", "Pd6K", "gB7s"].join("");
const RUNS = 7;

/** `RUNS` runs, newest first in `ids`, whose listings are current; `changeSecret()` makes each due again. A build takes
 *  `buildMs` on the list's clock, and calls `onBuild` first. */
async function listOf(t, { buildMs, onBuild = () => {} }) {
  const { store } = await storeOn(t);
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Say it." } });
  for (let i = 0; i < RUNS; i++) await store.runs.create({ id: `run-${i}`, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Hi." }, title: "say hello", place: { mode: "runner" } } });
  const lasting = [KEY];
  const deps = { origin: ORIGIN, serverSecrets: () => [...lasting], passingSecrets: () => [] };
  const lister = createLister(store, () => deps, { idleMs: Infinity, log: () => {} });
  t.after(() => lister.stop());
  const built = [];
  let now = 0;
  const timing = { recent: 0, store: 0 };
  const listed = store.runs.listed;
  store.runs.listed = (...args) => { now += timing.store; return listed(...args); };
  const routes = runListRoutes({
    store, ctx: undefined, viewDepsFor: () => deps, serverSecrets: deps.serverSecrets, clock: () => now,
    lister: { recent: (...args) => { now += timing.recent; return lister.recent(...args); }, build: async (id, ...rest) => { built.push(id); onBuild(built); now += buildMs; return lister.build(id, ...rest); } },
    scopeOf: () => ({}), needAgent: async () => {}, linkOrigin: () => ORIGIN, runCut: async () => ({ values: [] }),
  });
  const page = async (query, { cursor, res = {} } = {}) => {
    let body;
    const answer = Object.assign(res, { writeHead() {}, end(text) { body = JSON.parse(text); } });
    await routes.listAllRuns({}, answer, new URL(`${ORIGIN}/v2/runs?${query}${cursor ? `&cursor=${cursor}` : ""}`));
    return { ids: body.runs.map((run) => run.run_id), next: body.next_cursor, built: built.splice(0) };
  };
  buildMs = 0;
  const ids = (await page("limit=100")).ids;
  assert.equal(ids.length, RUNS);
  return { page, ids, timing, changeSecret: () => lasting.push(`${LATER}${lasting.length}`), slow: (ms) => { buildMs = ms; } };
}

for (const query of ["limit=5", "limit=5&status=queued"]) {
  test(`${query}: a page whose builds take long ends early, and its cursor goes on at the first run left out`, async (t) => {
    const { page, ids, changeSecret, slow } = await listOf(t, {});
    changeSecret();
    slow(2_000);
    // Builds start at 0, 2 and 4 s; none starts at 6 s.
    const first = await page(query);
    assert.deepEqual(first.ids, ids.slice(0, 3), "the runs it had");
    assert.equal(first.built.length, 3);
    assert.ok(first.next, "a page cut short is never the last one");
    const second = await page(query, { cursor: first.next });
    assert.deepEqual(second.ids, ids.slice(3, 6));
    assert.ok(second.next);
    const third = await page(query, { cursor: second.next });
    assert.deepEqual([third.ids, third.next], [ids.slice(6), null], "read to the end: every run once, in order");
    const again = await page(query);
    assert.deepEqual([again.ids, again.built], [ids.slice(0, 5), []], "the builds are kept: the next list is a whole page and builds nothing");
  });

  test(`${query}: one build that takes longer than a page may still gets each page one run further`, async (t) => {
    const { page, ids, changeSecret, slow } = await listOf(t, {});
    changeSecret();
    slow(60_000);
    const seen = [];
    let cursor;
    for (let pages = 0; pages < RUNS; pages++) {
      const read = await page(query, { cursor });
      assert.equal(read.built.length, 1);
      seen.push(...read.ids);
      cursor = read.next;
    }
    assert.deepEqual([seen, cursor], [ids, null]);
  });
}

for (const query of ["limit=100", "limit=100&status=queued", "limit=100&scope=active"]) {
  test(`${query}: nothing more is built once the client has gone`, async (t) => {
    const res = {};
    let leaveAt = Infinity;
    const { page, changeSecret } = await listOf(t, { onBuild: (built) => { if (built.length === leaveAt) res.destroyed = true; } });
    changeSecret();
    leaveAt = 2;
    assert.equal((await page(query, { res })).built.length, 2, "the build under way ends, and no other starts");
    leaveAt = Infinity;
    assert.equal((await page(query)).built.length, RUNS - 2, "the next list builds only what was left");
  });
}

for (const query of ["limit=5", "limit=5&status=queued"]) {
  test(`${query}: a long first lookup with no listing still builds the run and advances the cursor`, async (t) => {
    const { page, ids, changeSecret, timing } = await listOf(t, {});
    changeSecret();
    timing.recent = 6_000;
    const first = await page(query);
    assert.deepEqual(first, { ids: [ids[0]], built: [ids[0]], next: "MQ" });
    assert.deepEqual((await page(query, { cursor: first.next })).ids, [ids[1]]);
  });
}

test("only a page over two seconds logs its row counts and listing times", async (t) => {
  const { page, changeSecret, slow, timing } = await listOf(t, {});
  const log = t.mock.method(console, "warn", () => {});
  timing.store = 2_000;
  await page("limit=5");
  assert.equal(log.mock.callCount(), 0);
  changeSecret();
  timing.store = 17;
  timing.recent = 500;
  slow(2_000);
  await page("limit=5&status=queued", { cursor: "MQ" });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["slow run list " + JSON.stringify({
    ms: 5017, filtered: 1, limit: 5, rows: 6, skipped: 1, listed: 1,
    builds: 2, buildMs: 4000, longestBuildMs: 2000, recentMs: 1000, storeMs: 17, early: 1,
  })]]);
});

test("a status page keeps going past five seconds to its first match after the offset", async (t) => {
  const { page, ids, changeSecret, slow } = await listOf(t, {});
  changeSecret();
  slow(6_000);
  const read = await page("limit=5&status=queued", { cursor: "MQ" });
  assert.deepEqual(read, { ids: [ids[1]], built: ids.slice(0, 2), next: "Mg" });
});
