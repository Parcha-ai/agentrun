// The lister (run-listing.ts) must never fill the server's process by itself, however many runs work at once: a pass
// stops once its builds took its budget and yields to the event loop between builds, the next pass waits at least twice
// the last one's time, a working run is built at most once per LISTING_MIN_MS, and a start where neither the server's keys
// nor any agent's learning moved since the last start marks no listing behind. A run that ends still gets its final
// listing in the next pass. Every time here is a fake clock's: no test waits on the wall clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const { createLister, listerTimesOf, LISTER_IDLE_MS, LISTING_MIN_MS, PASS_MS } = await import("../dist/run-listing.js");
const { LISTING_HELD, LISTING_KEYED } = await import("../dist/store/schema.js");
const { listingOverStore } = await import("../dist/store-view.js");
/** The settings row naming what each agent's held listings read (run-listing.ts FOLDERS_SETTING). */
const FOLDERS_SETTING = "run_listing_folders";

const FLOW = "workflows/file-ticket/workflow.json";
const deps = (extra = {}) => ({ origin: "http://127.0.0.1:7340", serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}), ...extra });

/** `store` with each listing write counted (by run) and, with `buildMs`, the clock moved that far by each: a build's time. */
function counted(store, clock, buildMs = 0) {
  const writes = new Map();
  const runs = new Proxy(store.runs, {
    get: (target, key) => key === "putListing"
      ? async (id, ...rest) => {
        clock.now += buildMs;
        const done = await target.putListing(id, ...rest);
        if (done) writes.set(id, (writes.get(id) ?? 0) + 1);
        return done;
      }
      : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key),
  });
  const wrapped = new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  return { store: wrapped, writes, total: () => [...writes.values()].reduce((a, b) => a + b, 0) };
}

/** The lister's own timers, run by hand: each pass it schedules (setTimeout called from run-listing.js) is kept, with its
 *  delay, until the test fires it, and each of its yields (setImmediate) is counted. Every other timer (the store's) runs
 *  as it would. `fire()` runs the pass scheduled now and resolves once that pass scheduled the next. Taken off after the
 *  test. */
function handTimers(t) {
  const real = { setTimeout: globalThis.setTimeout, setImmediate: globalThis.setImmediate };
  // The frame that called the timer is run-listing.js's own: a store's timer set further down a call the lister made
  // (a pool's connection wait on Postgres) has the lister deeper in its stack, never as its caller.
  const fromLister = () => /run-listing\.js/.test((new Error().stack ?? "").split("\n")[3] ?? "");
  const scheduled = [];
  let told;
  const timers = {
    yields: 0,
    delays: [],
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
    timers.delays.push(ms);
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

/** A run of agent-1, its journal begun, claimed by a runner for an hour: a working run. Its claim. */
async function working(store, id) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Go on." }, title: id, place: { mode: "runner" } } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  await commitWrites(journal, [{ type: "conversation", value: { id: 1 } }], BACKGROUND_CONTEXT);
  return { claim, journal };
}

/** One commit of a working run: a user line on its journal, which moves its listing's mark. */
async function commit({ journal }, text = "And then?") {
  await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "text", text }], timestamp: 0 }] } }], BACKGROUND_CONTEXT);
}

/** `count` ended runs, none of their listings built. */
async function ended(store, count, prefix = "ended") {
  for (let i = 0; i < count; i++) {
    const run = await working(store, `${prefix}-${i}`);
    await store.runs.update(run.claim, { state: "ended", costUsd: 0.01 });
  }
}

test("the lister's times: two seconds between builds of a working run, a 50 ms pass, and the variables that set them", () => {
  assert.equal(LISTING_MIN_MS, 2_000);
  assert.equal(PASS_MS, 50);
  assert.deepEqual(listerTimesOf({}), { minMs: 2_000, passMs: 50 });
  assert.deepEqual(listerTimesOf({ AGENTRUN_LISTING_MIN_MS: "500", AGENTRUN_LISTER_PASS_MS: "20" }), { minMs: 500, passMs: 20 });
  assert.match(listerTimesOf({ AGENTRUN_LISTING_MIN_MS: "soon" }), /AGENTRUN_LISTING_MIN_MS is a number of milliseconds/);
  assert.match(listerTimesOf({ AGENTRUN_LISTER_PASS_MS: "-1" }), /AGENTRUN_LISTER_PASS_MS is a number of milliseconds/);
});

test("a pass stops once its builds took the pass's budget, yields to the event loop between builds, and leaves the rest behind for the next pass", { timeout: 120_000 }, async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  await ended(store, 5);
  const count = counted(store, clock, 30);
  const timers = handTimers(t);
  const lister = createLister(count.store, () => deps(), { now: () => clock.now, passMs: 50 });
  t.after(() => lister.stop());
  lister.start();
  await timers.fire();
  assert.equal(count.total(), 2, "30 ms a build against a 50 ms budget: the pass stops after its second build");
  assert.equal(timers.yields, 1, "it yielded to the event loop once, between its two builds");
  assert.equal((await store.runs.behind({ limit: 10 })).length, 3, "three listings are left behind for the next pass");
  await timers.fire();
  await timers.fire();
  assert.equal(count.total(), 5, "the next passes build them");
  assert.equal((await store.runs.behind({ limit: 10 })).length, 0);
});

test("the next pass starts no sooner than the idle time, nor than twice the time the last pass took", { timeout: 120_000 }, async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  await ended(store, 3);
  const count = counted(store, clock, 300);
  const timers = handTimers(t);
  const lister = createLister(count.store, () => deps(), { now: () => clock.now });
  t.after(() => lister.stop());
  lister.start();
  assert.deepEqual(timers.delays, [0], "the first pass at once");
  await timers.fire();
  assert.equal(timers.delays.at(-1), 600, "the next pass waits twice the last one's 300 ms, not 0");
  assert.equal(count.total(), 1, "one build of 300 ms is past the 50 ms budget: the pass stops");
  await timers.fire();
  await timers.fire();
  assert.equal(count.total(), 3);
  await timers.fire();
  assert.equal(timers.delays.at(-1), LISTER_IDLE_MS, "a pass that built nothing, in no time, waits the idle time");
});

test("a working run that commits five times in two seconds is built once in them, and again once they passed", { timeout: 120_000 }, async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  const run = await working(store, "run-busy");
  const count = counted(store, clock);
  const lister = createLister(count.store, () => deps(), { now: () => clock.now, idleMs: Infinity });
  t.after(() => lister.stop());
  for (let i = 0; i < 5; i++) {
    await commit(run, `Step ${i}.`);
    await lister.settled();
    clock.now += 400;
  }
  assert.equal(count.writes.get("run-busy"), 1, "five commits 400 ms apart, a pass after each: one build");
  assert.equal((await store.runs.behind({ limit: 10 })).map((row) => row.id).join(), "run-busy", "its listing is behind, for the next build");
  await lister.settled();
  assert.equal(count.writes.get("run-busy"), 2, "two seconds after its last build it is built again, with every commit");
});

test("when the budget leaves working runs for later passes, each pass builds the ones built longest ago: none waits pass after pass", { timeout: 120_000 }, async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await working(store, `run-${i}`));
  const count = counted(store, clock, 30);
  const timers = handTimers(t);
  const lister = createLister(count.store, () => deps(), { now: () => clock.now, passMs: 1 });
  t.after(() => lister.stop());
  lister.start();
  for (let i = 0; i < 4; i++) await timers.fire();
  assert.deepEqual(runs.map((_, i) => count.writes.get(`run-${i}`)), [1, 1, 1, 1], "each working run built once, one a pass");
  // Four rounds: every run commits, its rebuild time passes, and one pass may build one run.
  for (let round = 0; round < 4; round++) {
    for (const run of runs) await commit(run, `Round ${round}.`);
    clock.now += LISTING_MIN_MS + 100;
    await timers.fire();
  }
  assert.deepEqual(runs.map((_, i) => count.writes.get(`run-${i}`)), [2, 2, 2, 2], "each run was built once more, in turn: not the first in the store's order four times");
});

test("a working run that ends gets its final listing in the next pass, whatever the throttle on the runs still working and the pass's budget", { timeout: 120_000 }, async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  const runs = [];
  for (let i = 0; i < 4; i++) runs.push(await working(store, `run-${i}`));
  const count = counted(store, clock, 30);
  const timers = handTimers(t);
  const lister = createLister(count.store, () => deps(), { now: () => clock.now, passMs: 1 });
  t.after(() => lister.stop());
  lister.start();
  for (let i = 0; i < 4; i++) await timers.fire();
  assert.equal(count.total(), 4, "each working run built once, one a pass");
  clock.now += 100;
  for (const run of runs) await commit(run);
  // run-0 is the oldest: newest first would reach it last.
  await store.runs.update(runs[0].claim, { state: "ended", costUsd: 0.02 });
  await timers.fire();
  assert.equal(count.writes.get("run-0"), 2, "the run that ended is built in the very next pass");
  const [listing] = await store.runs.listings(["run-0"]);
  assert.equal(listing.behind, false);
  assert.equal(listing.listing.item.status, "completed", "its listing says it ended");
  assert.equal(count.total(), 5, "the runs still working wait for their rebuild time");
});

/** The statuses `status` names for the one workflow, one map for each status: the server's read answers the same map
 *  until its learning's newest save moves (learning-routes.ts statusesOf), and a pass relists on another one. */
const STATUS_MAPS = new Map();
const statusesAt = (status) => {
  if (!STATUS_MAPS.has(status)) STATUS_MAPS.set(status, new Map([[FLOW, { status }]]));
  return STATUS_MAPS.get(status);
};

/** Agent-1 and `count` ended runs whose learning ended with a workflow held for the owner's OK (LISTING_HELD). */
async function heldRuns(store, count) {
  await store.agents.create({ id: "agent-1", name: "Agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "File the ticket.", learning: true } });
  const kept = { state: "merged", merged: "a".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: FLOW, name: "file-ticket", pending: true }] };
  for (let i = 0; i < count; i++) {
    const id = `held-${i}`;
    await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "File it." }, title: "t", place: { mode: "runner" } } });
    const claim = await store.claim(id, "runner-a", { leaseMs: 60_000 });
    await store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
  }
}

function watchingRelist(store, relist) {
  const runs = { ...store.runs, relist: (options) => relist(options, store.runs.relist) };
  return new Proxy(store, { get: (target, key) => key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key) });
}

test("an observed learning change is retried when the first relist fails", async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 1);
  let status = "pending";
  let attempts = 0;
  const d = deps({ statuses: async () => statusesAt(status) });
  const watched = watchingRelist(store, async (options, relist) => {
    if (options.agentId === "agent-1" && status === "active" && ++attempts === 1) throw new Error("the relist did not land");
    return relist(options);
  });
  const errors = [];
  const lister = createLister(watched, () => d, { idleMs: Infinity, log: (_line, error) => errors.push(error.message) });
  t.after(() => lister.stop());
  await lister.settled();
  status = "active";
  await lister.settled();
  assert.deepEqual(errors, ["the relist did not land"]);
  await lister.settled();
  const [{ behind, listing }] = await store.runs.listings(["held-0"]);
  assert.equal(behind, false);
  const fresh = await listingOverStore(store, "held-0", d);
  assert.equal(JSON.stringify(listing.item), JSON.stringify(fresh.item), "the next successful pass serves the new learning");
  assert.equal(attempts, 2);
});

test("one hundred queued learning changes for the same agent make one relist", async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 1);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const seen = [];
  const watched = watchingRelist(store, async (options, relist) => {
    seen.push(options);
    if (options.flags === LISTING_KEYED) {
      entered.resolve();
      await release.promise;
    }
    return relist(options);
  });
  const lister = createLister(watched, () => deps(), { idleMs: Infinity });
  t.after(() => lister.stop());
  const blocked = lister.keysChanged();
  await entered.promise;
  const burst = Array.from({ length: 100 }, () => lister.learningChanged("agent-1"));
  release.resolve();
  await Promise.all([blocked, ...burst]);
  assert.deepEqual(seen, [{ flags: LISTING_KEYED }, { flags: LISTING_HELD, agentId: "agent-1" }]);
});

test("a list can build a held run while the invalidation writer is stuck", { timeout: 15_000 }, async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 1);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const d = deps({ statuses: async () => statusesAt("pending") });
  const watched = watchingRelist(store, async (options, relist) => {
    if (options.flags === LISTING_HELD && options.agentId === undefined) {
      entered.resolve();
      await release.promise;
    }
    return relist(options);
  });
  const lister = createLister(watched, () => d, { idleMs: Infinity });
  t.after(() => lister.stop());
  const pass = lister.settled();
  await entered.promise;
  const deadline = AbortSignal.timeout(4_000);
  const expired = new Promise((_, reject) => deadline.addEventListener("abort", () => reject(new Error("the request waited for the blocked relist")), { once: true }));
  try {
    const mark = await store.runs.listMark("held-0");
    const { listing } = await Promise.race([lister.build("held-0", mark, d), expired]);
    assert.match(listing.item.learning.detail, /Waiting for your OK/);
  } finally {
    release.resolve();
    await pass;
  }
});

/** A server's start over `store`: a new lister, settled. What it said it marked, and the listings it wrote. */
async function start(t, store, d) {
  const count = counted(store, { now: 0 });
  const said = [];
  const lister = createLister(count.store, () => d, { idleMs: Infinity, relisted: (fields) => said.push(fields) });
  t.after(() => lister.stop());
  await lister.settled();
  await lister.stop();
  assert.equal(said.length, 1, "the start says once what it relisted");
  return { marked: said[0].marked, written: count.total() };
}

test("a start where neither the server's keys nor any agent's learning moved since the last start marks no listing behind", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 3);
  const d = deps({ sealKey: Buffer.alloc(32, 7), statuses: async () => statusesAt("pending") });
  assert.equal((await start(t, store, d)).written, 3, "the first start builds each listing");
  assert.deepEqual(await start(t, store, d), { marked: 0, written: 0 }, "a restart where nothing moved marks none and builds none");
  // Another map holding the same statuses (as a server that read them again after a restart holds).
  const again = new Map([[FLOW, { status: "pending" }]]);
  assert.deepEqual(await start(t, store, deps({ sealKey: Buffer.alloc(32, 7), statuses: async () => again })), { marked: 0, written: 0 }, "the same statuses read again are the same");
});

test("a start relists an agent's held listings when its learning moved since the last start, and every held listing when no row says what it read", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 3);
  const sealKey = Buffer.alloc(32, 7);
  const at = (status) => deps({ sealKey, statuses: async () => statusesAt(status) });
  await start(t, store, at("pending"));
  assert.deepEqual(await start(t, store, at("active")), { marked: 3, written: 3 }, "the workflow approved while no server ran: each held listing built again");
  assert.deepEqual(await start(t, store, at("active")), { marked: 0, written: 0 }, "and the start after it, nothing moved, none");
  await store.settings.remove(FOLDERS_SETTING);
  assert.deepEqual(await start(t, store, at("active")), { marked: 3, written: 3 }, "no row: each held listing is built again");
  await store.settings.put(FOLDERS_SETTING, "not a map");
  assert.deepEqual(await start(t, store, at("active")), { marked: 3, written: 3 }, "a row this server cannot read: the same");
  assert.deepEqual(await start(t, store, deps({ sealKey, statuses: async () => undefined })), { marked: 3, written: 3 }, "learning that cannot be read: relisted");
  assert.deepEqual(await start(t, store, deps({ sealKey, statuses: async () => undefined })), { marked: 3, written: 3 }, "at every start while it cannot");
});

test("the first held listing is enrolled before it can be reused after a restart", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 0);
  const sealKey = Buffer.alloc(32, 7);
  const at = (status) => deps({ sealKey, statuses: async () => statusesAt(status) });
  // A first start with no held listing keeps a row naming no agent.
  await start(t, store, at("pending"));
  assert.deepEqual(await store.settings.get(FOLDERS_SETTING), {});
  // A run held for its owner's OK made after that start, built by a list (Lister.build) before any pass of this server.
  await store.runs.create({ id: "held-new", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "File it." }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("held-new", "runner-a", { leaseMs: 60_000 });
  const kept = { state: "merged", merged: "b".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: FLOW, name: "file-ticket", pending: true }] };
  await store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
  const lister = createLister(store, () => at("pending"), { idleMs: Infinity });
  const mark = await store.runs.listMark("held-new");
  const built = await lister.build("held-new", mark, at("pending"));
  assert.ok(built.listing, "the request can serve its view while enrollment is pending");
  assert.equal(built.written, false, "the request did not publish a row before enrollment");
  await lister.settled();
  await lister.stop();
  assert.equal((await store.runs.listings(["held-new"]))[0].behind, false);
  assert.ok(Object.hasOwn(await store.settings.get(FOLDERS_SETTING), "agent-1"), "the build named its agent before it wrote the listing");
  assert.deepEqual(await start(t, store, at("active")), { marked: 1, written: 1 }, "its learning moved: its held listing is relisted");
});

test("a failed enrollment leaves the held listing behind while the request still answers", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 0);
  const sealKey = Buffer.alloc(32, 7);
  const at = (status) => deps({ sealKey, statuses: async () => statusesAt(status) });
  await start(t, store, at("pending"));
  await store.runs.create({ id: "held-new", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "File it." }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("held-new", "runner-a", { leaseMs: 60_000 });
  const kept = { state: "merged", merged: "b".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: FLOW, name: "file-ticket", pending: true }] };
  await store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
  // The store refuses the first write of the fingerprints row.
  let refuse = 1;
  const refused = Promise.withResolvers();
  const settings = { ...store.settings, async put(name, value) {
    if (name === FOLDERS_SETTING && refuse-- > 0) {
      refused.resolve();
      throw new Error("the store is busy");
    }
    return store.settings.put(name, value);
  } };
  const flaky = new Proxy(store, { get: (target, key) => (key === "settings" ? settings : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const lister = createLister(flaky, () => at("pending"), { idleMs: Infinity });
  t.after(() => lister.stop());
  const mark = await store.runs.listMark("held-new");
  const built = await lister.build("held-new", mark, at("pending"));
  assert.ok(built.listing);
  assert.equal(built.written, false);
  await refused.promise;
  assert.equal((await store.runs.listings(["held-new"]))[0].behind, true, "no listing was written");
  await lister.settled();
  assert.equal((await store.runs.listings(["held-new"]))[0].behind, false);
  assert.ok(Object.hasOwn(await store.settings.get(FOLDERS_SETTING), "agent-1"), "the second build named its agent");
  await lister.stop();
  assert.deepEqual(await start(t, store, at("active")), { marked: 1, written: 1 }, "so a start after its learning moved relists it");
});

for (const [failure, behind] of [["relist", false], ["fingerprint save", true]]) {
  test(`a restart recovers a learning change interrupted at the ${failure}`, async (t) => {
    const { store, file } = await storeOn(t);
    await heldRuns(store, 1);
    let status = "pending";
    const d = deps({ sealKey: Buffer.alloc(32, 7), statuses: async () => statusesAt(status) });
    await start(t, store, d);
    const saved = await store.settings.get(FOLDERS_SETTING);
    status = "active";
    const runs = watchingRelist(store, (options, relist) => {
      if (failure === "relist") throw new Error("interrupted");
      return relist(options);
    }).runs;
    const settings = { ...store.settings, put(name, value) {
      if (name === FOLDERS_SETTING && failure === "fingerprint save") throw new Error("interrupted");
      return store.settings.put(name, value);
    } };
    const wrapped = Object.assign(Object.create(store), { runs, settings });
    const interrupted = createLister(wrapped, () => d, { idleMs: Infinity });
    await interrupted.settled();
    await interrupted.stop();
    assert.deepEqual(await store.settings.get(FOLDERS_SETTING), saved, "the old fingerprint survives either interruption");
    assert.equal((await store.runs.listings(["held-0"]))[0].behind, behind);
    await store.close();
    const { store: reopened } = await storeOn(t, { file });
    assert.equal((await reopened.runs.listings(["held-0"]))[0].behind, behind);
    await start(t, reopened, d);
    const [kept] = await reopened.runs.listings(["held-0"]);
    assert.equal(kept.behind, false);
    assert.equal(JSON.stringify(kept.listing.item), JSON.stringify((await listingOverStore(reopened, "held-0", d)).item));
  });
}

test("a pass budget of 0 still builds one listing each pass", { timeout: 120_000 }, async (t) => {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await agentWithRevision(store);
  await ended(store, 3);
  const count = counted(store, clock, 30);
  const timers = handTimers(t);
  const lister = createLister(count.store, () => deps(), { now: () => clock.now, passMs: 0 });
  t.after(() => lister.stop());
  lister.start();
  for (let pass = 1; pass <= 3; pass++) {
    await timers.fire();
    assert.equal(count.total(), pass, `pass ${pass} built one listing`);
  }
  assert.equal(timers.yields, 0, "one build a pass: no yield inside a pass");
});

test("a held listing whose agent's learning moves while it is built is left behind for the next build, never kept over the statuses it read: not by a pass, not after a restart", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await heldRuns(store, 1);
  const sealKey = Buffer.alloc(32, 7);
  let status = "pending";
  const d = deps({ sealKey, statuses: async () => statusesAt(status) });
  // A first start builds held-0, so the lister follows the agent's learning.
  await start(t, store, d);
  // A new run held for its owner's OK, built by a list. While the list's build writes it, the workflow is approved and a
  // pass sees that first: it relists the agent's held listings (not this one, none written yet) and keeps the new
  // fingerprint.
  let lister;
  let moved = false;
  const runs = new Proxy(store.runs, { get: (target, key) => (key === "putListing" ? async (id, ...rest) => {
    if (id === "held-new" && !moved) {
      moved = true;
      status = "active";
      await lister.settled();
    }
    return target.putListing(id, ...rest);
  } : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const racing = new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  lister = createLister(racing, () => d, { idleMs: Infinity });
  t.after(() => lister.stop());
  await lister.settled();
  // That pass follows the agent at "pending". The new run comes after it, so a list builds it first.
  await store.runs.create({ id: "held-new", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "File it." }, title: "t", place: { mode: "runner" } } });
  const claim = await store.claim("held-new", "runner-a", { leaseMs: 60_000 });
  const kept = { state: "merged", merged: "b".repeat(40), detail: "Waiting for your OK: workflow file-ticket.", workflows: [{ file: FLOW, name: "file-ticket", pending: true }] };
  await store.runs.update(claim, { state: "ended" }, { also: [{ table: "learning_proposals", row: { turn: {}, proposal: kept } }] });
  // The list's build reads "pending", and the approval lands as it writes.
  const mark = await store.runs.listMark("held-new");
  const built = await lister.build("held-new", mark, d);
  assert.equal(built.written, true, "the list's build wrote the listing it read");
  await lister.stop();
  assert.equal((await store.runs.listings(["held-new"]))[0].behind, true, "and left it behind: it read statuses that moved before it was written");
  await start(t, store, d);
  assert.equal((await store.runs.listings(["held-new"]))[0].behind, false, "the first pass after restart built it again");
  assert.deepEqual(await start(t, store, d), { marked: 0, written: 0 }, "a restart finds every listing over the statuses it reads");
});
