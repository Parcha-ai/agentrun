// A run's view serves its claim (the runner holding it, its lease) as of the instant its row was read. A long run's view
// takes a while to read and build (its whole journal is read after the row, and its timeline renders after that), and a
// lease has at most its length left when the row is read: judged later, a lease a runner renews on time would read as
// run out, and every read of a run whose view takes longer than a lease would say no runner holds it. Pinned on both
// build paths (outside the snapshot, and the old path, reads and build in one snapshot) by a clock moved past the lease
// while the journal is read, and while the timeline renders.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { storeOn, T0 } from "./store-helpers.mjs";

const { viewOverStore } = await import("../dist/store-view.js");
const { timelineRenders } = await import("../dist/store-reads/journal.js");
const { readAheadFallbacks, readAheadTest } = await import("../dist/read-ahead.js");

const context = BACKGROUND_CONTEXT;
const ROOT = 1;
const LEASE = 30_000;
const iso = (ms) => new Date(ms).toISOString();

/** A running run held by runner-a on a lease of LEASE from T0, with a turn in its journal so its view renders a timeline. */
async function heldRun(t) {
  const clock = { now: T0 };
  const { store } = await storeOn(t, { clock });
  await store.agents.create({ id: "agent-1", name: "First agent" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer." } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, title: "Held", place: { mode: "runner" } } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: LEASE });
  const journal = store.journal(claim);
  await commitWrites(journal, [
    { type: "conversation", value: { id: ROOT } },
    { type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "pi.user", model: [{ role: "user", content: "Go.", timestamp: T0 }] } },
  ], context);
  return { store, clock, claim };
}

/** `store` whose every journal read moves `clock` `ms` on (reads that long), in its snapshots too. */
function slowJournals(store, clock, ms) {
  const wrap = (target) =>
    new Proxy(target, {
      get(of, prop) {
        const value = Reflect.get(of, prop, of);
        if (prop === "readJournal") return (...args) => ((clock.now += ms), value.apply(of, args));
        if (prop === "snapshot") return (read) => value.call(of, (inside) => read(wrap(inside)));
        return typeof value === "function" ? value.bind(of) : value;
      },
    });
  return wrap(store);
}

/** The view of run-1 read at `at`, its journal reads or its timeline's render (`during`) moving the clock `by` ms on. */
async function viewAt({ store: plain, clock }, at, by, inside, during = "render") {
  clock.now = at;
  const store = during === "journal" ? slowJournals(plain, clock, by) : plain;
  const deps = { origin: "https://run.test", serverSecrets: () => [], now: () => clock.now };
  timelineRenders.seen = () => (clock.now += during === "render" ? by : 0);
  readAheadTest.inside = inside;
  const missed = readAheadFallbacks.missed;
  try {
    const view = await viewOverStore(store, "run-1", deps);
    assert.equal(readAheadFallbacks.missed, missed, "built over the reads it kept, no read missed");
    return view;
  } finally {
    timelineRenders.seen = undefined;
    readAheadTest.inside = false;
  }
}

for (const inside of [false, true]) {
  const path = inside ? "the old path, inside one snapshot" : "built outside the snapshot";
  for (const during of ["journal", "render"]) {
    test(`a held run's view serves its claim as of its row's read, though its ${during === "journal" ? "journal reads outlast" : "timeline render outlasts"} the lease's time left (${path})`, async (t) => {
      const held = await heldRun(t);
      const view = await viewAt(held, T0 + 10_000, LEASE + 1_000, inside, during);
      assert.ok(held.clock.now > T0 + LEASE, "the view's read ran past the lease");
      assert.deepEqual(view.claim, { runner: "runner-a", epoch: held.claim.epoch, until: iso(T0 + LEASE) });
    });
  }

  test(`a run whose lease ran out before its row was read serves no claim (${path})`, async (t) => {
    const held = await heldRun(t);
    const view = await viewAt(held, T0 + LEASE + 1, 0, inside);
    assert.equal(view.claim, null);
  });
}
