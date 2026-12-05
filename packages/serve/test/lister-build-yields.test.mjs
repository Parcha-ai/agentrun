// A listing build never holds the server's event loop for a long run's whole journal (GREP-3HX). The lister's pass
// yields only between builds (run-listing.ts), so one build of a long working run was one long hold: its spend read
// (store-reads/cap.ts spendOverStore) rendered the whole journal without a yield, and its timeline yielded only every
// TIMELINE_YIELD_EVERY entries however long each took. While the loop was held, the Postgres driver could not read its
// socket, so the store's connect and statement deadlines fired against a healthy database. And a pass and a list could
// build one run's listing at once, doubling the hold. These pin:
// - a listing build through Lister.build lets the event loop run: no hold is more than a small part of the build, nor a
//   second;
// - timelineOfYielding yields once it rendered TIMELINE_YIELD_MS, however few entries that took;
// - a pass and lists that build one run's listing at the same mark build it once: a list joins the build under way, and a
//   pass passes over a run whose build is under way.
import assert from "node:assert/strict";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { agentWithRevision, storeOn, T0 } from "./store-helpers.mjs";

const { createLister } = await import("../dist/run-listing.js");
const { timelineOf, timelineOfYielding, TIMELINE_YIELD_MS } = await import("../dist/timeline/index.js");

const deps = (extra = {}) => ({ origin: "http://127.0.0.1:7340", serverSecrets: () => [], sealKey: undefined, keyEnv: () => ({}), ...extra });
const words = (n, seed) => Array.from({ length: n }, (_, i) => ["widget", "part", "supplier", "price", "report", "market", "filing", "review"][(i * 7 + seed) % 8]).join(" ");

/** A run of agent-1 claimed by a runner (a working run, as the ones whose builds held the loop), its journal a user line
 *  and then `calls` tool calls, each answered with a page of `pageWords` words. Its claim and journal. */
async function working(store, id, { calls = 0, pageWords = 0 } = {}) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Research the widget market." }, title: id, place: { mode: "runner" } } });
  const claim = await store.claim(id, "runner-a", { leaseMs: 3_600_000 });
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
  const writes = [{ type: "conversation", value: { id: 1 } }, await entry("pi.user", { role: "user", content: "Research the widget market." })];
  for (let n = 1; n <= calls; n++) {
    writes.push(await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: `c${n}`, name: "web_search", arguments: { query: `widgets ${n}` } }], usage: { cost: { total: 0.001 } } }));
    writes.push(await entry("pi.tool-result", { role: "toolResult", toolCallId: `c${n}`, toolName: "web_search", content: [{ type: "text", text: words(pageWords, n) }], isError: false }));
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  return { claim, journal };
}

/** The best of BUILDS builds, each of its own long working run: a hold the build makes is in every one of them, while a
 *  machine that stops the process for a moment (a loaded CI runner) stalls one build, rarely all of them. */
const BUILDS = 2;
/** The most of a build one hold may take. A build that never yields holds the loop for most of it; one that yields as it
 *  goes, for a few percent. */
const HOLD_SHARE = 1 / 4;
/** The longest one hold may last, whatever the build took. */
const HOLD_MAX_MS = 1_000;

test("a listing build of a long working run lets the event loop run: no hold is more than a quarter of the build, nor a second", { timeout: 300_000 }, async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  for (let n = 1; n <= BUILDS; n++) await working(store, `run-long-${n}`, { calls: 2_000, pageWords: 2_000 });
  const lister = createLister(store, () => deps(), { idleMs: Infinity });
  t.after(() => lister.stop());
  const marks = new Map((await store.runs.behind({ limit: BUILDS })).map((row) => [row.id, row.mark]));
  const builds = [];
  for (let n = 1; n <= BUILDS; n++) {
    const id = `run-long-${n}`;
    const delay = monitorEventLoopDelay({ resolution: 5 });
    delay.enable();
    const start = performance.now();
    const { listing, written } = await lister.build(id, marks.get(id), deps());
    const buildMs = performance.now() - start;
    delay.disable();
    assert.ok(listing && written, `${id}'s listing is built and written`);
    assert.equal(listing.status, "working");
    builds.push({ heldMs: delay.max / 1e6, buildMs });
  }
  const best = builds.reduce((a, b) => (b.heldMs / b.buildMs < a.heldMs / a.buildMs ? b : a));
  const said = builds.map((one) => `${Math.round(one.heldMs)} ms of a ${Math.round(one.buildMs)} ms build`).join(", ");
  assert.ok(best.heldMs < best.buildMs * HOLD_SHARE, `the longest hold of the loop, in the best of ${BUILDS} builds, was more than a quarter of it: ${said}`);
  assert.ok(best.heldMs < HOLD_MAX_MS, `the longest hold of the loop, in the best of ${BUILDS} builds, was a second or more: ${said}`);
});

test("a long run's rows yield to the event loop once they rendered TIMELINE_YIELD_MS, however few entries that took", async (t) => {
  const entries = [];
  for (let i = 0; i < 12; i++) entries.push({ id: `e${i}`, conversationId: 1, kind: i % 2 ? "pi.assistant" : "pi.user", model: [i % 2 ? { role: "assistant", stopReason: "stop", content: [{ type: "text", text: `Done ${i}.` }], usage: { cost: { total: 0.001 } }, timestamp: T0 + i } : { role: "user", content: `Step ${i}.`, timestamp: T0 + i }] });
  // A clock on which each entry's rendering takes longer than TIMELINE_YIELD_MS: a page of tool output, cut and redacted.
  let now = 0;
  t.mock.method(performance, "now", () => (now += TIMELINE_YIELD_MS));
  let turns = 0;
  let ticking = true;
  const tick = () => {
    turns++;
    if (ticking) setImmediate(tick);
  };
  setImmediate(tick);
  const rows = await timelineOfYielding(entries, { settled: true });
  ticking = false;
  t.mock.restoreAll();
  assert.ok(turns >= entries.length - 1, `the event loop ran between entries (${turns} turns for ${entries.length} entries)`);
  assert.deepEqual(rows, timelineOf(entries, { settled: true }), "the same rows");
});

test("a pass and a list that build one run's listing at the same mark build it once", { timeout: 120_000 }, async (t) => {
  const { store } = await storeOn(t);
  await agentWithRevision(store);
  await working(store, "run-1", { calls: 2, pageWords: 20 });
  // The list's build stops at its write until the pass has had its turn at the same run.
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  let writes = 0;
  let passRead;
  const passReads = new Promise((resolve) => (passRead = resolve));
  const runs = new Proxy(store.runs, {
    get: (target, key) => {
      if (key === "putListing") return async (...args) => (writes++, await gate, target.putListing(...args));
      if (key === "behind") return async (...args) => {
        const rows = await target.behind(...args);
        passRead();
        return rows;
      };
      return typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key);
    },
  });
  const watched = new Proxy(store, { get: (target, key) => (key === "runs" ? runs : typeof target[key] === "function" ? target[key].bind(target) : Reflect.get(target, key)) });
  const [{ mark }] = await store.runs.behind({ limit: 1 });
  // The pass's builds read the server's secrets through its own deps: a build of its own reads them, a shared one never.
  let passBuilds = 0;
  const lister = createLister(watched, () => deps({ serverSecrets: () => (passBuilds++, []) }), { idleMs: Infinity, now: () => T0, minMs: 0 });
  t.after(() => lister.stop());
  const listed = lister.build("run-1", mark, deps());
  // The list's build is at its write; the pass reads the run behind at the same mark, and builds it or passes it over.
  while (writes === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(lister.build("run-1", mark, deps()), listed, "a second list's build at the same mark is the first's");
  const pass = lister.settled();
  await passReads;
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  open();
  const [{ listing, written }] = await Promise.all([listed, pass]);
  assert.ok(listing && written, "the list's build wrote the listing");
  assert.equal(passBuilds, 0, "the pass built no listing of its own");
  assert.equal(writes, 1, "one write of the run's listing");
  assert.equal((await store.runs.behind({ limit: 10 })).length, 0);
});
