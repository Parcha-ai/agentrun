// A list shows a run at work as its last build has it, for as long as the lister would leave that run alone, and never
// longer than LISTING_KEPT_MS: however often lists are read, one long run is built no more often. Everything else is built
// at once, as before: a run that ended or waits on its person, one a stop or a cancel was asked of, and one whose secrets
// changed. Every time here is a fake clock's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runListRoutes } from "../dist/routes/run-list.js";
import { createLister, LISTING_KEPT_MS, LISTING_MIN_MS, listingKeepOf } from "../dist/run-listing.js";
import { ASK_PERSON_WAITING, HANDOVER_WAITING, KINDS } from "../dist/runner/journal-kinds.js";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const ORIGIN = "http://127.0.0.1:7340";
const SECRET = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const TOKEN = ["gh", "p_", "Wt5NhQ2cJr8MvX3e", "Pd6KgB7sZq8VbN3xLmT6"].join("");

/** Lists over one store. `page(query)` reads one page: its items, its next cursor and the runs it built. */
async function lists(t, { pageClock, onRecent } = {}) {
  const { store, clock } = await storeOn(t);
  await agentWithRevision(store);
  const secrets = [];
  const deps = { origin: ORIGIN, serverSecrets: () => [...secrets], passingSecrets: () => [], sealKey: undefined, keyEnv: () => ({}), now: () => clock.now };
  const lister = createLister(store, () => deps, { idleMs: Infinity, now: () => clock.now, keepOf: (run, given) => listingKeepOf(store, run, given) });
  t.after(() => lister.stop());
  const built = [];
  const during = { ms: 0, then: async () => {} };
  const routes = runListRoutes({
    store, ctx: undefined, viewDepsFor: () => deps, serverSecrets: deps.serverSecrets, clock: pageClock ?? (() => clock.now),
    lister: { recent: onRecent ? (row, vd) => onRecent(lister, row, vd) : lister.recent, build: async (id, ...rest) => { built.push(id); return lister.build(id, ...rest); } },
    scopeOf: () => ({}), needAgent: async () => {}, linkOrigin: () => ORIGIN, runCut: async () => ({ values: [] }),
  });
  // A build's time, and what lands while it builds: at its write, which that makes miss.
  const put = store.runs.putListing;
  store.runs.putListing = async (...given) => { clock.now += during.ms; await during.then(); return put(...given); };
  const page = async (query = "", limit = 100) => {
    let body;
    await routes.listAllRuns({}, { writeHead() {}, end: (text) => { body = JSON.parse(text); } }, new URL(`${ORIGIN}/v2/runs?limit=${limit}&${query}`));
    return { runs: body.runs, ids: body.runs.map((run) => run.run_id), next: body.next_cursor, built: built.splice(0) };
  };
  return { store, clock, lister, page, secrets, during };
}

const say = async ({ journal }, text = "And then?") => commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }] } }], BACKGROUND_CONTEXT);

const write = async ({ journal }, kind, data) => commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } }], BACKGROUND_CONTEXT);

/** A run a runner holds and works on. */
async function working(store, id, { agentId = "agent-1", revisionId = "rev-1", startedAt } = {}) {
  await store.runs.create({ id, agentId, revisionId, ...(startedAt ? { startedAt } : {}) }, { body: { input: { content: "Go on." }, title: id, place: { mode: "runner" } } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 3_600_000 });
  const run = { id, claim, journal: store.journal(claim) };
  await commitWrites(run.journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  await say(run, "Go on.");
  return run;
}

for (const query of ["", "status=working"]) {
  test(`${query || "no filter"}: a run at work is built once in its rebuild time, however many lists are read and however often it writes`, async (t) => {
    const { store, clock, page } = await lists(t);
    const run = await working(store, "run-1");
    const first = await page(query);
    assert.deepEqual([first.ids, first.built], [["run-1"], ["run-1"]], "never built: the list builds it");
    for (let i = 0; i < 4; i++) {
      await say(run);
      clock.now += LISTING_MIN_MS / 5;
      const read = await page(query);
      assert.deepEqual([read.runs, read.built], [first.runs, []], "its last build, as it stands");
    }
    clock.now += LISTING_MIN_MS / 5;
    assert.deepEqual((await page(query)).built, ["run-1"], "its rebuild time passed");
  });
}

test("a long run rests four times its build, and never longer than a list may be behind", async (t) => {
  assert.equal(LISTING_KEPT_MS, 10_000);
  const { store, clock, page, during } = await lists(t);
  const run = await working(store, "run-1");
  for (const [ms, rest] of [[1_000, 4_000], [6_000, 10_000]]) {
    during.ms = ms;
    await page();
    await say(run);
    clock.now += rest - 1;
    assert.deepEqual((await page()).built, [], `a build of ${ms} ms still stands 1 ms before ${rest}`);
    clock.now += 1;
    during.ms = 0;
    assert.deepEqual((await page()).built, ["run-1"]);
    clock.now += LISTING_KEPT_MS;
    await say(run);
  }
});

test("a build a newer write beat is shown, not made again, and the lister's own build counts for a list", async (t) => {
  const { store, clock, page, lister, during } = await lists(t);
  const run = await working(store, "run-1");
  during.then = () => say(run);
  assert.deepEqual((await page()).built, ["run-1"], "one build, though its write missed");
  clock.now += LISTING_MIN_MS;
  const read = await store.runs.listed({ archived: false, limit: 1 });
  await lister.build("run-1", read.rows[0].listMark, { origin: ORIGIN, serverSecrets: () => [], passingSecrets: () => [], sealKey: undefined, keyEnv: () => ({}), now: () => clock.now });
  assert.deepEqual((await page()).built, []);
});

const ENDS = {
  ended: ["completed", (store, run) => store.runs.update(run.claim, { state: "ended", costUsd: 0.01 })],
  failed: ["failed", (store, run) => store.runs.update(run.claim, { state: "failed", summary: "It broke." })],
  stopped: ["input_required", (store, run) => store.runs.update(run.claim, { state: "stopped", outcome: "stopped" })],
  cancelled: ["cancelled", (store, run) => store.runs.update(run.claim, { state: "stopped", outcome: "cancelled" })],
  "asked to cancel": ["cancelled", (store, run) => store.command(run.id, { kind: "cancel" })],
};
for (const [name, [status, move]] of Object.entries(ENDS)) {
  test(`a run ${name} is built at once and reads ${status}, in a list and in its status's`, async (t) => {
    const { store, page } = await lists(t);
    const run = await working(store, "run-1");
    await page();
    await move(store, run);
    assert.deepEqual((await page("status=working")).ids, [], "no longer among the runs at work");
    const read = await page();
    assert.equal(read.runs[0].status, status);
    assert.deepEqual((await page(`status=${status}`)).ids, ["run-1"]);
  });
}

test("a run that waits on its person, parked or in its claim, or whose stop is asked, is built each time it moved", async (t) => {
  const { store, page } = await lists(t);
  const moves = {
    parked: (run) => store.runs.update(run.claim, { state: "parked", summary: ASK_PERSON_WAITING }),
    asks: (run) => store.runs.update(run.claim, { summary: ASK_PERSON_WAITING }),
    browser: (run) => store.runs.update(run.claim, { summary: HANDOVER_WAITING }),
    stop: (run) => store.command(run.id, { kind: "stop" }),
  };
  for (const [id, move] of Object.entries(moves)) {
    const run = await working(store, id);
    assert.deepEqual((await page()).built, [id]);
    await move(run);
    assert.deepEqual((await page()).built, [id], id);
    await store.runs.update(run.claim, { state: "ended", summary: null }).catch(() => {});
    await page();
  }
});

test("a run whose job ended while it still learns is built at once: completed, and gone from the runs at work", async (t) => {
  const { store, page } = await lists(t);
  const run = await working(store, "run-1");
  assert.deepEqual((await page()).built, ["run-1"]);
  await write(run, KINDS.jobEnd, { end: { state: "ended", summary: "Done." }, endedAt: T0 });
  assert.equal((await store.runs.get("run-1")).state, "running", "its row does not say so");
  assert.deepEqual((await page("status=completed")).ids, ["run-1"]);
  assert.deepEqual((await page("status=working")).ids, []);
  assert.equal((await page()).runs[0].status, "completed");
});

test("a run whose journal says its status may have changed is built at once, whatever its row says", async (t) => {
  const { store, page } = await lists(t);
  for (const kind of [KINDS.turnEnd, KINDS.ask, KINDS.answer, KINDS.personAsked, KINDS.handover, KINDS.budget, KINDS.raise, KINDS.pause, KINDS.resume, "computer.handover"]) {
    const run = await working(store, kind);
    await page();
    await write(run, kind, { callId: "call-1", id: "ask-1", tool: "shell", args: {}, pending: { kind: "budget", cap_usd: 1 }, words: "At its cap." });
    assert.ok((await page()).built.includes(kind), kind);
  }
});

test("a run with a desktop or a phone is built each time: its row does not say when its agent asks its person there", async (t) => {
  const { store, page } = await lists(t);
  for (const kind of ["desktop", "phone"]) {
    await store.agents.create({ id: kind, name: kind }, { id: `rev-${kind}`, kind: "agentic", body: { instructions: "Answer.", computer: { kind, provider: "e2b" } } });
    const run = await working(store, kind, { agentId: kind, revisionId: `rev-${kind}` });
    await page();
    await say(run);
    assert.ok((await page()).built.includes(kind), kind);
  }
});

test("a secret saved since the build has the list build the run at once, the server's own and one its person typed", async (t) => {
  const { store, page, secrets } = await lists(t);
  const run = await working(store, "run-1");
  await page();
  await say(run);
  assert.deepEqual((await page()).built, [], "nothing changed but its work");
  secrets.push(SECRET);
  assert.deepEqual((await page()).built, ["run-1"], "the server's");
  await say(run);
  assert.deepEqual((await page()).built, []);
  await store.command("run-1", { kind: "steer", body: { text: `Use ${TOKEN} there.` } });
  assert.deepEqual((await page()).built, ["run-1"], "its person's");
});

test("status=working in pages of one: each run once, in order, while all of them write between the pages", async (t) => {
  const { store, clock, page } = await lists(t);
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await working(store, `run-${i}`, { startedAt: T0 + i }));
  await page("status=working");
  const seen = [];
  for (let next = ""; next !== null; ) {
    const read = await page(`status=working${next && `&cursor=${next}`}`, 1);
    seen.push(...read.ids);
    assert.deepEqual(read.built, []);
    for (const run of runs) await say(run);
    clock.now += 10;
    next = read.next;
  }
  assert.deepEqual(seen, ["run-3", "run-2", "run-1", "run-0"]);
});

for (const wait of [true, false]) {
  test(`a page counts ${wait ? "waiting for in-flight builds" : "recent listing reads"} and resumes at the next run`, async (t) => {
    let ms = 0;
    const reads = [];
    const { store, page } = await lists(t, {
      pageClock: () => ms,
      async onRecent(lister, row, vd) {
        reads.push(row.id);
        const building = wait && lister.build(row.id, await store.runs.listMark(row.id), vd);
        const recent = await lister.recent(row, vd);
        if (building) await building;
        if (recent) ms += 2_500;
        return recent;
      },
    });
    const runs = [];
    for (let i = 0; i < 5; i++) runs.push(await working(store, `run-${i}`, { startedAt: T0 + i }));
    if (!wait) {
      await page();
      for (const run of runs) await say(run);
      reads.length = 0;
    }
    const ids = runs.map((run) => run.id).reverse();
    let cursor;
    for (let i = 0; i < ids.length; i += 2) {
      const read = await page(cursor ? `cursor=${cursor}` : "");
      assert.deepEqual(read.ids, ids.slice(i, i + 2));
      assert.deepEqual(read.built, []);
      assert.deepEqual(reads.splice(0), read.ids);
      cursor = read.next;
      assert.equal(cursor, i + 2 < ids.length ? Buffer.from(String(i + 2)).toString("base64url") : null);
    }
  });
}
