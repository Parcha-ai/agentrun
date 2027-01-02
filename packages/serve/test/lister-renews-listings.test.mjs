// A listing goes out of date with no write of its run: the server's lasting secrets changed since its build, or it lacks a
// field a newer server's item carries (store-view.ts builtOfNow). The lister's passes renew such listings by themselves
// (run-listing.ts), so a list does not build them while its caller waits: newest first, behind rows ahead of them, within
// the pass budget, and never while a list is building. Every time here is a fake clock's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const { createLister } = await import("../dist/run-listing.js");
const { runListRoutes } = await import("../dist/routes/run-list.js");
const { builtOfNow, listingOverStore, pageCut } = await import("../dist/store-view.js");

const ORIGIN = "http://127.0.0.1:7340";
const KEY = ["Zq8V", "bN3x", "LmT6", "pR2w", "Yk9H", "sD4f"].join("");
const LATER = ["Wt5N", "hQ2c", "Jr8M", "vX3e", "Pd6K", "gB7s"].join("");
const TOKEN = ["Hx3J", "mV7c", "Tn2Z", "wK5r", "Fb8Q", "yL4d"].join("");

/** `store` with `wrap` in place of some of its runs' methods (or of its own, `own`). */
function over(store, wrap, own = {}) {
  const bound = (target, key) => (typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key));
  const runs = new Proxy(store.runs, { get: (target, key) => wrap[key] ?? bound(target, key) });
  return new Proxy(store, { get: (target, key) => (key === "runs" ? runs : own[key] ?? bound(target, key)) });
}

/** Ended runs `run-0`..`run-<count-1>`, `run-0` the oldest, with `run-0`'s listing and every other's built under [KEY]. */
async function world(t, { count = 3, title = "say hello", build = true } = {}) {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  const ids = [];
  for (let i = 0; i < count; i++) {
    ids.push(`run-${i}`);
    await store.runs.create({ id: `run-${i}`, agentId: "agent-1", revisionId: "rev-1", startedAt: T0 - (count - i) * 1000 }, { body: { input: { message: "Hi." }, title, place: { mode: "runner" } } });
  }
  const lasting = [KEY];
  const passing = [];
  const deps = { origin: ORIGIN, serverSecrets: () => [...lasting, ...passing], passingSecrets: () => [...passing], sealKey: undefined, keyEnv: () => ({}) };
  if (build) {
    const first = createLister(store, () => deps, { idleMs: Infinity });
    await first.settled();
    await first.stop();
  }
  /** Which of `of` are current now. */
  const current = async (of = ids) => {
    const reads = await store.runs.listings(of);
    return of.filter((id) => {
      const read = reads.find((one) => one.id === id);
      return read.listing !== null && !read.behind && builtOfNow(read.listing, pageCut(deps.serverSecrets(), passing));
    });
  };
  return { store, clock, ids, lasting, passing, deps, current };
}

/** A lister over the world's store, started, with no pass of its own: settled() asks for them. It records the runs it
 *  wrote, in order, the walk's reads and what it said. */
function started(t, { store, deps, clock }, { wrap = {}, own = {}, ...options } = {}) {
  const wrote = [];
  const reads = [];
  const said = { renewed: [], errors: [] };
  const watched = over(store, {
    putListing: async (id, ...rest) => {
      const done = await store.runs.putListing(id, ...rest);
      if (done) wrote.push(id);
      return done;
    },
    listed: (filter) => (reads.push(filter), store.runs.listed(filter)),
    ...wrap,
  }, own);
  const lister = createLister(watched, () => deps, { idleMs: Infinity, now: () => clock.now, renewed: (fields) => said.renewed.push(fields), log: (line) => said.errors.push(line), ...options });
  t.after(() => lister.stop());
  lister.start();
  return { lister, wrote, reads, said };
}

test("entries built under one set of secrets are renewed by a server started with one more, with no list read", async (t) => {
  const w = await world(t);
  w.lasting.push(LATER);
  assert.deepEqual(await w.current(), []);
  const { lister, said } = started(t, w);
  await lister.settled();
  assert.deepEqual(await w.current(), w.ids);
  assert.deepEqual(said.renewed, [{ read: 3, built: 3 }]);
});

test("an entry that lacks a field a newer server adds is renewed too", async (t) => {
  const w = await world(t);
  const listing = await listingOverStore(w.store, "run-1", w.deps);
  const { stopped_for: _, ...item } = listing.item;
  assert.ok(await w.store.runs.putListing("run-1", await w.store.runs.listMark("run-1"), { ...listing, item }));
  assert.deepEqual(await w.current(), ["run-0", "run-2"]);
  const { lister, wrote, said } = started(t, w);
  await lister.settled();
  assert.deepEqual(await w.current(), w.ids);
  assert.deepEqual(wrote, ["run-1"]);
  assert.deepEqual(said.renewed, [{ read: 3, built: 1 }]);
});

test("the newest run is renewed first, archived runs after the others, and a run marked behind is built before any renewal", async (t) => {
  const w = await world(t, { count: 4 });
  await w.store.runs.archive("run-3", true);
  // Archiving marks it behind: built again here, so only the secret makes it due.
  const again = createLister(w.store, () => w.deps, { idleMs: Infinity });
  await again.settled();
  await again.stop();
  w.lasting.push(LATER);
  // Never built, so behind, and older than every other.
  await w.store.runs.create({ id: "run-old", agentId: "agent-1", revisionId: "rev-1", startedAt: T0 - 60_000 }, { body: { input: { message: "Hi." }, title: "t", place: { mode: "runner" } } });
  const { lister, wrote } = started(t, w);
  await lister.settled();
  assert.deepEqual(wrote, ["run-old", "run-2", "run-1", "run-0", "run-3"]);
});

test("while a list request is building, no renewal starts, between its builds either; it goes on afterwards", async (t) => {
  const w = await world(t, { count: 5 });
  w.lasting.push(LATER);
  const { lister, wrote } = started(t, w);
  const during = [];
  const routes = runListRoutes({
    store: w.store, ctx: undefined, viewDepsFor: () => w.deps, serverSecrets: w.deps.serverSecrets,
    lister: {
      recent: lister.recent,
      listBuilding: lister.listBuilding,
      // A pass after each of the list's builds: between this one and the next.
      build: async (...given) => {
        const built = await lister.build(...given);
        await lister.settled();
        during.push([...wrote]);
        return built;
      },
    },
    scopeOf: () => ({}), needAgent: async () => {}, linkOrigin: () => ORIGIN, runCut: async () => ({ values: [] }),
  });
  await routes.listAllRuns({}, { writeHead() {}, end() {} }, new URL(`${ORIGIN}/v2/runs?limit=2`));
  assert.deepEqual(during, [["run-4"], ["run-4", "run-3"]], "only the list's own builds");
  await lister.settled();
  assert.deepEqual(wrote, ["run-4", "run-3", "run-2", "run-1", "run-0"]);
});

test("a list's build under way holds the renewal back", async (t) => {
  const w = await world(t);
  w.lasting.push(LATER);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const wrote = [];
  const { lister } = started(t, w, { wrap: { putListing: async (id, ...rest) => {
    if (id === "run-0") {
      entered.resolve();
      await release.promise;
    }
    wrote.push(id);
    return w.store.runs.putListing(id, ...rest);
  } } });
  const listed = lister.build("run-0", await w.store.runs.listMark("run-0"), w.deps);
  await entered.promise;
  await lister.settled();
  assert.deepEqual(wrote, []);
  release.resolve();
  await listed;
  await lister.settled();
  assert.deepEqual(wrote, ["run-0", "run-2", "run-1"]);
});

test("a run whose build throws is passed over and the rest are renewed", async (t) => {
  const w = await world(t);
  w.lasting.push(LATER);
  const get = (id) => {
    if (id === "run-1") throw new Error("the row can't be read");
    return w.store.runs.get(id);
  };
  const { lister, said } = started(t, w, { wrap: { get } });
  await lister.settled();
  assert.deepEqual(await w.current(), ["run-0", "run-2"]);
  assert.deepEqual(said.errors, ["run_listing_unbuilt"]);
  assert.deepEqual(said.renewed, [{ read: 3, built: 2 }]);
});

test("after the walk ended no pass reads the list until the lasting secrets change; a short-lived one made or gone starts no walk", async (t) => {
  const w = await world(t);
  const { lister, reads, wrote, said } = started(t, w);
  await lister.settled();
  assert.ok(reads.length > 0, "the start walks");
  assert.deepEqual([wrote, said.renewed], [[], []], "every entry current: it builds none and says nothing");
  reads.length = 0;
  for (let pass = 0; pass < 3; pass++) await lister.settled();
  w.passing.push(TOKEN);
  await lister.settled();
  w.passing.pop();
  await lister.settled();
  assert.deepEqual([reads, wrote], [[], []]);
  w.lasting.push(LATER);
  await lister.settled();
  assert.deepEqual(wrote, ["run-2", "run-1", "run-0"]);
});

test("a renewed entry whose title holds the new secret shows it cut", async (t) => {
  const w = await world(t, { count: 1, title: `say ${LATER} now` });
  const title = async () => String((await w.store.runs.listings(["run-0"]))[0].listing.item.title);
  assert.ok((await title()).includes(LATER));
  w.lasting.push(LATER);
  const { lister } = started(t, w);
  await lister.settled();
  assert.ok(!(await title()).includes(LATER), await title());
});

test("a held run's renewal that first has its agent enrolled is built again, and written", async (t) => {
  const w = await world(t, { count: 0 });
  await w.store.runs.create({ id: "held", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "File it." }, title: "t", place: { mode: "runner" } } });
  const claim = await w.store.claim("held", "runner-a", { leaseMs: 60_000 });
  const kept = { state: "merged", merged: "a".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: "workflows/file-ticket/workflow.json", name: "file-ticket", pending: true }] };
  await w.store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
  const statuses = new Map([["workflows/file-ticket/workflow.json", { status: "pending" }]]);
  w.deps.statuses = async () => statuses;
  const first = createLister(w.store, () => w.deps, { idleMs: Infinity });
  await first.settled();
  await first.stop();
  assert.deepEqual(await w.current(["held"]), ["held"]);
  // A row that names no agent: the next start follows none, and marks nothing behind.
  await w.store.settings.put("run_listing_folders", {});
  w.lasting.push(LATER);
  const { lister, said } = started(t, w);
  await lister.settled();
  assert.deepEqual(await w.current(["held"]), ["held"]);
  assert.deepEqual(said.renewed, [{ read: 1, built: 1 }]);
});

/** The lister's own timers, run by hand (lister-pass-budget.test.mjs): each pass it schedules is kept until fired, and its
 *  yields (setImmediate) are counted. */
function handTimers(t) {
  const real = { setTimeout: globalThis.setTimeout, setImmediate: globalThis.setImmediate };
  const fromLister = () => /run-listing\.js/.test((new Error().stack ?? "").split("\n")[3] ?? "");
  const scheduled = [];
  let told;
  const timers = {
    yields: 0,
    async fire() {
      const run = scheduled.shift();
      assert.ok(run, "a pass is scheduled");
      const next = new Promise((resolve) => (told = resolve));
      run();
      await next;
    },
  };
  globalThis.setTimeout = function setTimeout(run, ms, ...rest) {
    if (!fromLister()) return real.setTimeout(run, ms, ...rest);
    scheduled.push(run);
    told?.();
    return { unref() {}, ref() {}, hasRef: () => false };
  };
  globalThis.setImmediate = function setImmediate(run, ...rest) {
    if (fromLister()) timers.yields++;
    return real.setImmediate(run, ...rest);
  };
  t.after(() => Object.assign(globalThis, real));
  return timers;
}

test("a pass renews within its budget, yields between builds, and a changed secret starts the walk again from the newest", async (t) => {
  const w = await world(t, { count: 5 });
  w.lasting.push(LATER);
  const timers = handTimers(t);
  const wrote = [];
  // 30 ms a build against a 50 ms budget.
  const lister = createLister(over(w.store, { putListing: async (id, ...rest) => {
    w.clock.now += 30;
    wrote.push(id);
    return w.store.runs.putListing(id, ...rest);
  } }), () => w.deps, { now: () => w.clock.now, passMs: 50 });
  t.after(() => lister.stop());
  lister.start();
  await timers.fire();
  assert.deepEqual(wrote.splice(0), ["run-4", "run-3"]);
  assert.equal(timers.yields, 1);
  await timers.fire();
  assert.deepEqual(wrote.splice(0), ["run-2", "run-1"], "from where the last pass stopped");
  w.lasting.push(TOKEN);
  await timers.fire();
  assert.deepEqual(wrote.splice(0), ["run-4", "run-3"]);
});

/** Six runs at work, newer than every run of the world, none of their listings built. Its \`again()\` has each one commit,
 *  which marks its row behind. */
async function atWork({ store }) {
  const runs = [];
  for (let i = 0; i < 6; i++) {
    const id = `work-${i}`;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1", startedAt: T0 }, { body: { input: { content: "Go on." }, title: id, place: { mode: "runner" } } });
    const journal = store.journal(await store.claim(id, "runner-a", { leaseMs: 3_600_000 }));
    await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
    runs.push(journal);
  }
  return {
    async again() {
      for (const journal of runs) await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text: "And then?" }], timestamp: 0 }] } }], BACKGROUND_CONTEXT);
    },
  };
}

/** A started lister whose passes are fired by hand, each build taking 30 ms, and what it wrote. */
function byHand(t, w, options) {
  const timers = handTimers(t);
  const wrote = [];
  const lister = createLister(over(w.store, { putListing: async (id, ...rest) => {
    w.clock.now += 30;
    wrote.push(id);
    return w.store.runs.putListing(id, ...rest);
  } }), () => w.deps, { now: () => w.clock.now, ...options });
  t.after(() => lister.stop());
  lister.start();
  return { lister, timers, wrote };
}

test("six runs at work, each due again in every pass and each build over the pass budget: the renewal still reaches the oldest run", async (t) => {
  const w = await world(t);
  const work = await atWork(w);
  w.lasting.push(LATER);
  const { timers, wrote } = byHand(t, w, { passMs: 1 });
  for (let pass = 0; pass < 8; pass++) {
    await work.again();
    w.clock.now += 2_000;
    await timers.fire();
  }
  assert.deepEqual(wrote.filter((id) => id.startsWith("run-")), ["run-2", "run-1", "run-0"]);
  assert.deepEqual(await w.current(), w.ids);
});

test("a pass that built runs at work makes one renewal build after them, 2 s after the last at the soonest, and none while a list is building", async (t) => {
  const w = await world(t);
  const work = await atWork(w);
  w.lasting.push(LATER);
  const { lister, timers, wrote } = byHand(t, w, { passMs: 1_000, minMs: 0 });
  /** One pass after `ms`, every run at work due: how many of them it built, and the renewals after them. */
  const pass = async (ms) => {
    await work.again();
    w.clock.now += ms;
    await timers.fire();
    const built = wrote.splice(0);
    const atWorkFirst = built.findIndex((id) => !id.startsWith("work-"));
    return atWorkFirst === -1 ? [built.length] : [atWorkFirst, ...built.slice(atWorkFirst)];
  };
  assert.deepEqual(await pass(0), [6, "run-2"], "one renewal, though two more are due and the budget has room");
  assert.deepEqual(await pass(500), [6], "less than 2 s since the last renewal build");
  const end = lister.listBuilding();
  assert.deepEqual(await pass(2_000), [6], "a list is building");
  end();
  assert.deepEqual(await pass(500), [6, "run-1"]);
});
