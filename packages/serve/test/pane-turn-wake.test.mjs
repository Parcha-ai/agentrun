// A parked pane a person attaches to opens its next usage turn (store runs.wakeTurn, usage-snapshots.ts
// advanceParkedUsageTurn, pane-wake.ts paneWake), so a protected pane's later interactions each get their own turn's
// guard, while the run's cap still reads the whole run. Only that wake advances: a pane parks only once nothing has
// worked for its idle time, so a working agent, its tool gaps among them, stays on one turn. Each refusal leaves the
// turn, and the wake, as they were. On the real store (SQLite here, Postgres with AGENTRUN_TEST_PG_URL).
import assert from "node:assert/strict";
import { test } from "node:test";
import { paneAttach } from "../dist/agent-attach.js";
import { PANE_WAKE_SAMPLE_MS, paneWake } from "../dist/pane-wake.js";
import { readTurnLimits } from "../dist/store/turn-limits.js";
import { TURN_GUARD_MICROS } from "../dist/turn-budget.js";
import { openPostgresStore } from "../dist/store/index.js";
import { agentWithRevision, storeOn } from "./store-helpers.mjs";
import { dropSchema, freshSchema, PG_URL, postgresOnly, raw } from "./store-target.mjs";

const RUN = "run-1";
const scope = { source: "sample", kind: "session", id: "example", version: "1" };
const iso = (ms) => new Date(ms).toISOString();

/** Run `id` on `store`: a codex pane (`pane`), protected (`flag`) with its usage sampled live (`live`), with `cap` as its
 *  explicit cap. */
async function createRun(store, id, { pane = true, flag = true, live = true, cap } = {}) {
  await store.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: { content: "" }, place: { mode: "runner" }, host_scope: scope, turn_id: "one",
    // A protected launch carries the host's turn rates; at 1 a rated micro is a provider micro.
    ...(pane ? { pane: "codex" } : {}), ...(flag ? { features: { turn_budget_v1: true, ...(live ? { live_usage_v1: true } : {}) }, turn_rates: { "*": 1 } } : {}),
    ...(cap === undefined ? {} : { max_cost_usd: cap }),
  } });
}

/** A run of `RUN` on its own store: a codex pane (`pane`), protected (`flag`) and live (`live`), with `cap` as its cap. */
async function paneRun(t, { pane = true, flag = true, live = true, cap } = {}) {
  const { store, file, clock } = await storeOn(t);
  await agentWithRevision(store);
  await createRun(store, RUN, { pane, flag, live, cap });
  const tx = await raw(file);
  t.after(() => tx.close());
  return { store, file, clock, tx };
}

/** Every source observed once at `at`, each at the next revision: `micros` of compute on the current turn (a line of
 *  its own per turn, with every earlier turn's line kept as the producer keeps it), `extra` lines and holds besides. */
async function observe(store, at, { micros = 0, earlier = [], unmatched = [], open = false, sources, run = RUN } = {}) {
  const usage = store.usageSnapshots;
  const { epoch: claimEpoch } = await store.runs.get(run);
  const { turnId } = await usage.head(run);
  const cpu = (turn, providerMicros) => ({ sourceLineId: `cpu-${turn}`, turnId: turn, provider: "example", unit: "vcpu_second",
    quantity: "2", providerMicros, attempt: 1, billable: true, resource: "vcpu", basis: "estimate", ...(open && turn === turnId ? { openComputers: 1 } : {}) });
  for (const source of sources ?? ["browser_time", "tools", "journal", "gateway", "compute_time"]) {
    const { sequence } = await usage.head(run);
    const sample = { runId: run, turnId, claimEpoch, revision: sequence + 1, source, observedThrough: iso(at), complete: true,
      lines: source === "compute_time" ? [...earlier.map(([turn, m]) => cpu(turn, m)), cpu(turnId, micros)] : [] };
    const result = source === "browser_time" || source === "compute_time"
      ? await usage.recordTimeSample(sample)
      : await usage.recordSource({ ...sample, unmatched: source === "tools" ? unmatched : [] });
    assert.equal(result, "stored", `${source} stored`);
  }
}

/** Claimed, worked (`micros` on its turn, observed now), parked as a pane parks (under its claim), and let go. */
async function interaction(store, clock, micros, earlier = [], run = RUN) {
  const claim = await store.claim(run, "runner-a", { leaseMs: 30_000 });
  assert.ok(claim, "claimed");
  await observe(store, clock.now, { micros, earlier, run });
  await store.runs.update(claim, { state: "parked" });
  await store.release(claim);
  return claim;
}

const cuts = (tx, run = RUN) => tx.all("SELECT run_id, sequence, body FROM usage_cuts WHERE run_id = ? ORDER BY sequence", run);

test("each person's attach to the parked pane opens a fresh turn: the second and third interactions each get the whole guard, and spend before a park stays on its turn", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  const first = await interaction(store, clock, 400_000_000);
  assert.deepEqual(await store.runs.wakeTurn(RUN), { woken: true, advanced: true });
  const second = (await store.usageSnapshots.head(RUN)).turnId;
  assert.notEqual(second, "one");
  assert.deepEqual((await store.usageSnapshots.turns(RUN)).map((b) => b.afterEpoch), [0, first.epoch], "after every claim so far");
  // Its next claim reads its own turn: the whole guard, the first turn's spend earlier.
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 0, earlier: [["one", 400_000_000]] });
  let budget = await store.runs.turnBudget(claim);
  assert.equal(budget.turnId, second);
  assert.equal(budget.spentUsd, 0);
  assert.equal(budget.earlierUsd, 400);
  assert.equal((await readTurnLimits(tx, RUN)).guardRemainingMicros, TURN_GUARD_MICROS);
  await observe(store, clock.now, { micros: 700_000_000, earlier: [["one", 400_000_000]] });
  assert.equal((await readTurnLimits(tx, RUN)).guardRemainingMicros, 300_000_000);
  await store.runs.update(claim, { state: "parked" });
  await store.release(claim);
  // The third.
  assert.equal((await store.runs.wakeTurn(RUN)).advanced, true);
  const third = (await store.usageSnapshots.head(RUN)).turnId;
  assert.ok(third !== second && third !== "one");
  const again = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 0, earlier: [["one", 400_000_000], [second, 700_000_000]] });
  budget = await store.runs.turnBudget(again);
  assert.deepEqual([budget.turnId, budget.spentUsd, budget.earlierUsd], [third, 0, 1100]);
  assert.equal((await readTurnLimits(tx, RUN)).guardRemainingMicros, TURN_GUARD_MICROS);
});

test("a turn's spend never crosses its guard: at the guard it has no room, and only the person's next attach after a park gives the next turn room", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: TURN_GUARD_MICROS });
  assert.equal((await readTurnLimits(tx, RUN)).guardRemainingMicros, 0, "at its guard, no room");
  await store.runs.update(claim, { state: "parked" });
  await store.release(claim);
  assert.equal((await store.runs.wakeTurn(RUN)).advanced, true);
  await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 0, earlier: [["one", TURN_GUARD_MICROS]] });
  assert.equal((await readTurnLimits(tx, RUN)).guardRemainingMicros, TURN_GUARD_MICROS);
});

test("the run's cap still reads the whole run across turns: a new turn gives the guard room, never the cap", async (t) => {
  const { store, clock, tx } = await paneRun(t, { cap: 8 });
  await interaction(store, clock, 5_000_000);
  assert.equal((await readTurnLimits(tx, RUN)).capRemainingMicros, 3_000_000);
  assert.equal((await store.runs.wakeTurn(RUN)).advanced, true);
  await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 0, earlier: [["one", 5_000_000]] });
  assert.equal((await readTurnLimits(tx, RUN)).capRemainingMicros, 3_000_000, "the cap's room is the run's");
  await observe(store, clock.now, { micros: 3_000_000, earlier: [["one", 5_000_000]] });
  assert.deepEqual([(await readTurnLimits(tx, RUN)).capRemainingMicros, (await readTurnLimits(tx, RUN)).guardRemainingMicros], [0, TURN_GUARD_MICROS - 3_000_000]);
});

test("an exposure the turn still holds keeps it open: the attach wakes the pane on the same turn", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 1_000_000, unmatched: [{ turnId: "one", callId: "held", meter: "tools", provider: "example", charged_by: null, reservedProviderMicros: 150_000 }] });
  await store.runs.update(claim, { state: "parked" });
  await store.release(claim);
  const before = await cuts(tx);
  assert.deepEqual(await store.runs.wakeTurn(RUN), { woken: true, advanced: false });
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
  assert.deepEqual(await cuts(tx), before, "nothing written to its usage");
});

test("the attach wakes the pane on its turn, nothing written to its usage, unless the cut is final for the park", async (t) => {
  const cases = {
    "a cut no longer fresh": async (store, clock) => { await interaction(store, clock, 1_000_000); clock.now += 20_000; },
    "a cut missing a source": async (store, clock) => {
      const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
      await observe(store, clock.now, { micros: 1_000_000, sources: ["browser_time", "tools", "journal", "compute_time"] });
      await store.runs.update(claim, { state: "parked" });
      await store.release(claim);
    },
    "a tools and gateway checkpoint from before the park": async (store, clock) => {
      const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
      await observe(store, clock.now, { micros: 1_000_000 });
      clock.now += 1_000;
      await store.runs.update(claim, { state: "parked" });
      // Every other source observed through the park: only tools' and the gateway's checkpoints predate it.
      await observe(store, clock.now, { micros: 1_000_000, sources: ["browser_time", "journal", "compute_time"] });
      await store.release(claim);
    },
    "a computer still open": async (store, clock) => {
      const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
      await observe(store, clock.now, { micros: 1_000_000, open: true });
      await store.runs.update(claim, { state: "parked" });
      await store.release(claim);
    },
    "a claim still holding the parked run": async (store, clock) => {
      const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
      await observe(store, clock.now, { micros: 1_000_000 });
      await store.runs.update(claim, { state: "parked" });
    },
    "a running pane (attached, between its turns)": async (store, clock) => {
      await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
      await observe(store, clock.now, { micros: 1_000_000 });
    },
    "a parked pane no claim has worked since its last advance": async (store, clock) => {
      await interaction(store, clock, 1_000_000);
      assert.equal((await store.runs.wakeTurn(RUN)).advanced, true, "the first attach advances");
      await observe(store, clock.now, { micros: 0, earlier: [["one", 1_000_000]] });
    },
  };
  for (const [what, arrange] of Object.entries(cases)) {
    await t.test(what, async (t) => {
      const { store, clock, tx } = await paneRun(t);
      await arrange(store, clock);
      const head = await store.usageSnapshots.head(RUN);
      const before = await cuts(tx);
      const parked = (await store.runs.get(RUN)).state === "parked";
      assert.deepEqual(await store.runs.wakeTurn(RUN), { woken: parked, advanced: false });
      assert.deepEqual(await store.usageSnapshots.head(RUN), head);
      assert.deepEqual(await cuts(tx), before);
    });
  }
});

test("on Postgres, a server clock behind the database's still opens the turn on a cut observed after the park", postgresOnly("the database's deadlines clock beside the server's"), async (t) => {
  // No test clock for the deadlines: left_running_at is the database's time, the samples' times this server's, 2 s behind.
  const schema = await freshSchema();
  const clock = { now: Date.now() - 2_000 };
  const store = await openPostgresStore({ url: PG_URL, schema, role: "server", now: () => clock.now });
  t.after(async () => { await store.close(); await dropSchema(schema); });
  await agentWithRevision(store);
  await createRun(store, RUN);
  await interaction(store, clock, 1_000_000);
  // The person attaches a second after the park, and the wake observes the parked run again on the server's clock.
  clock.now += 1_000;
  await observe(store, clock.now, { micros: 1_000_000 });
  assert.deepEqual(await store.runs.wakeTurn(RUN), { woken: true, advanced: true });
  assert.notEqual((await store.usageSnapshots.head(RUN)).turnId, "one");
});

test("only a protected pane advances: a protected run that is no pane, and a pane without turn budgets, keep their turn and their usage bytes", async (t) => {
  for (const options of [{ pane: false }, { flag: false }]) {
    const { store, clock, tx } = await paneRun(t, options);
    const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
    if (options.flag !== false) await observe(store, clock.now, { micros: 1_000_000 });
    await store.runs.update(claim, { state: "parked" });
    await store.release(claim);
    const before = await cuts(tx);
    assert.deepEqual(await store.runs.wakeTurn(RUN), { woken: true, advanced: false }, JSON.stringify(options));
    assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
    assert.deepEqual(await cuts(tx), before);
  }
});

test("no other wake advances: a plain wake, a claim taken over from a lapsed lease, and a claim after either keep the turn", async (t) => {
  const { store, clock } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  assert.equal(await store.runs.wake(RUN), true, "a settings answer's or a resume's wake");
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
  clock.now += 60_000;
  const taken = await store.claim(RUN, "runner-b", { leaseMs: 30_000 });
  assert.ok(taken && taken.epoch > claim.epoch, "taken over");
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
  assert.equal((await store.usageSnapshots.turns(RUN)).length, 1);
});

test("a working pane stays on one turn: requests across 5 s tool gaps, and a runaway with long gaps, all draw on one guard, whatever the attaches", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  await store.claim(RUN, "runner-a", { leaseMs: 300_000 });
  const wake = (id) => store.runs.wakeTurn(id);
  let spent = 0;
  for (let request = 0; request < 6; request++) {
    spent += 200_000_000;
    clock.now += 5_000;
    await observe(store, clock.now, { micros: Math.min(spent, TURN_GUARD_MICROS) });
    // A person's TUI attaching mid-session, and a reconnect after a gap: no wake of a running pane opens a turn.
    await wake(RUN);
    assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one", `request ${request + 1}`);
  }
  assert.equal((await readTurnLimits(tx, RUN)).guardRemainingMicros, 0, "the runaway is held at one guard");
  assert.equal((await store.usageSnapshots.turns(RUN)).length, 1);
});

test("the person's wake observes the parked run's usage again first, then opens its turn", async (t) => {
  const { store, clock } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  clock.now += 60_000; // The park's time evidence has gone stale; the tools and gateway producers keep reporting.
  await observe(store, clock.now, { micros: 1_000_000, sources: ["tools", "gateway"] });
  assert.equal(await paneWake(store, process.env, () => clock.now)(RUN), true);
  assert.notEqual((await store.usageSnapshots.head(RUN)).turnId, "one");
});

test("the person's wake on the success path: observed and woken well inside its bound", async (t) => {
  const times = [];
  for (let round = 0; round < 5; round++) {
    const { store, clock } = await paneRun(t);
    await interaction(store, clock, 1_000_000);
    clock.now += 60_000;
    await observe(store, clock.now, { micros: 1_000_000, sources: ["tools", "gateway"] });
    const from = performance.now();
    assert.equal(await paneWake(store, process.env, () => clock.now)(RUN), true);
    times.push(performance.now() - from);
    assert.notEqual((await store.usageSnapshots.head(RUN)).turnId, "one", "advanced");
  }
  times.sort((a, b) => a - b);
  t.diagnostic(`attach to wake, ms: median ${times[2].toFixed(1)}, worst ${times[4].toFixed(1)} (bound ${PANE_WAKE_SAMPLE_MS})`);
  assert.ok(times[4] < PANE_WAKE_SAMPLE_MS, `worst ${times[4]} ms`);
});

test("an observation that ends past its bound writes nothing after it: no journal write, no time sample, no new turn", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const writes = [];
  const slow = new Proxy(store, { get: (target, key) => {
    // The journal's read held past the bound, as a slow database would hold it.
    if (key === "snapshot") return async (fn) => { const answer = await target.snapshot(fn); await gate; return answer; };
    if (key === "usageSnapshots") return { ...target.usageSnapshots, head: target.usageSnapshots.head.bind(target.usageSnapshots),
      recordSource: (...args) => (writes.push("journal"), target.usageSnapshots.recordSource(...args)),
      recordTimeSample: (...args) => (writes.push("time"), target.usageSnapshots.recordTimeSample(...args)) };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  assert.equal(await paneWake(slow, process.env, () => clock.now, 100)(RUN), true, "woken at the bound");
  const head = await store.usageSnapshots.head(RUN);
  const before = await cuts(tx);
  release();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(writes, [], "the late observation wrote nothing");
  assert.deepEqual(await store.usageSnapshots.head(RUN), head);
  assert.equal(head.turnId, "one");
  assert.deepEqual(await cuts(tx), before);
});

test("a journal write already under way at the bound lands after a claim is working: it is refused stale, never over the newer cut, and no turn opens", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let late;
  const times = [];
  const slow = new Proxy(store, { get: (target, key) => {
    if (key === "usageSnapshots") return { ...target.usageSnapshots, head: target.usageSnapshots.head.bind(target.usageSnapshots),
      // The write begins before the bound and is held past it.
      recordSource: (...args) => (late = gate.then(() => target.usageSnapshots.recordSource(...args))),
      recordTimeSample: (...args) => (times.push(args), target.usageSnapshots.recordTimeSample(...args)) };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  assert.equal(await paneWake(slow, process.env, () => clock.now)(RUN), true, "woken at the bound");
  assert.ok(late, "the journal write was under way");
  // The woken pane's next claim works: it observes, and the head moves past what the late write read.
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 2_000_000 });
  const head = await store.usageSnapshots.head(RUN);
  const before = await cuts(tx);
  release();
  assert.equal(await late, "stale", "refused: it read an older head and an older claim");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(times, [], "no time sample after the bound");
  assert.deepEqual(await store.usageSnapshots.head(RUN), head);
  assert.equal(head.turnId, "one", "no turn opened");
  assert.deepEqual(await cuts(tx), before, "the newer cut stands");
  assert.equal((await store.runs.turnBudget(claim)).spentUsd, 2);
});

test("a time sample already under way at the bound, read after a claim is working, writes nothing: it is bound to the parked run's epoch", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let timing = false;
  let reached;
  const reachedTime = new Promise((resolve) => (reached = resolve));
  const times = [];
  const slow = new Proxy(store, { get: (target, key) => {
    if (key === "runs") return { ...target.runs, get: async (id) => {
      // The time sample's read of the run, held past the bound once the journal's write is done.
      if (timing) { reached(); await gate; }
      return target.runs.get(id);
    }, wake: target.runs.wake.bind(target.runs), wakeTurn: target.runs.wakeTurn.bind(target.runs), launch: target.runs.launch.bind(target.runs) };
    if (key === "usageSnapshots") return { ...target.usageSnapshots, head: target.usageSnapshots.head.bind(target.usageSnapshots),
      recordSource: async (...args) => { const answer = await target.usageSnapshots.recordSource(...args); timing = true; return answer; },
      recordTimeSample: (...args) => (times.push(args), target.usageSnapshots.recordTimeSample(...args)) };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  const woken = paneWake(slow, process.env, () => clock.now, 1_000)(RUN);
  await reachedTime;
  assert.equal(await woken, true, "woken at the bound");
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 2_000_000 });
  const head = await store.usageSnapshots.head(RUN);
  const before = await cuts(tx);
  release();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(times, [], "no time sample written under the claim it never read");
  assert.deepEqual(await store.usageSnapshots.head(RUN), head);
  assert.equal(head.turnId, "one");
  assert.deepEqual(await cuts(tx), before);
  assert.equal((await store.runs.turnBudget(claim)).spentUsd, 2);
});

test("another run on the same store is untouched: its head, turns and usage bytes stay the same through this run's advance and through a late write of this run's", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  const OTHER = "run-2";
  await createRun(store, OTHER);
  await interaction(store, clock, 3_000_000, [], OTHER);
  const other = async () => [await store.usageSnapshots.head(OTHER), await store.usageSnapshots.turns(OTHER), await cuts(tx, OTHER),
    await tx.get("SELECT state, wake_at, epoch FROM runs WHERE id = ?", OTHER)];
  const kept = await other();
  assert.equal(kept[3].state, "parked", "the other run has its own parked cut");
  // This run's advance.
  await interaction(store, clock, 1_000_000);
  assert.deepEqual(await store.runs.wakeTurn(RUN), { woken: true, advanced: true });
  assert.notEqual((await store.usageSnapshots.head(RUN)).turnId, "one");
  assert.deepEqual(await other(), kept, "through the advance");
  // A late journal write of this run's, held past the bound, lands after this run's next claim is working.
  const second = (await store.usageSnapshots.head(RUN)).turnId;
  await interaction(store, clock, 0, [["one", 1_000_000]]);
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let late;
  const slow = new Proxy(store, { get: (target, key) => {
    if (key === "usageSnapshots") return { ...target.usageSnapshots, head: target.usageSnapshots.head.bind(target.usageSnapshots),
      recordSource: (...args) => (late = gate.then(() => target.usageSnapshots.recordSource(...args))),
      recordTimeSample: (...args) => target.usageSnapshots.recordTimeSample(...args) };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  assert.equal(await paneWake(slow, process.env, () => clock.now)(RUN), true, "woken at the bound");
  assert.ok(late, "the journal write was under way");
  await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await observe(store, clock.now, { micros: 2_000_000, earlier: [["one", 1_000_000]] });
  release();
  assert.equal(await late, "stale");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, second, "this run's turn held");
  assert.deepEqual(await other(), kept, "through the late write");
});

test("an observation that fails or runs past its time still wakes the pane, at once and on its turn", async (t) => {
  const { store, clock } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  const calls = [];
  const spy = (overrides) => new Proxy(store, { get: (target, key) => {
    if (key === "runs") return { ...target.runs, get: target.runs.get.bind(target.runs), launch: target.runs.launch.bind(target.runs),
      wake: (id) => (calls.push("wake"), target.runs.wake(id)), wakeTurn: (id) => (calls.push("wakeTurn"), target.runs.wakeTurn(id)) };
    if (key === "usageSnapshots") return { ...target.usageSnapshots, ...overrides };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
  const failing = spy({ recordSource: async () => { throw new Error("the journal's read failed"); } });
  assert.equal(await paneWake(failing, process.env, () => clock.now)(RUN), true);
  assert.deepEqual(calls, ["wake"]);
  calls.length = 0;
  const hanging = spy({ recordSource: () => new Promise(() => {}) });
  const from = Date.now();
  assert.equal(await paneWake(hanging, process.env, () => clock.now, 200)(RUN), true);
  assert.ok(Date.now() - from < 2_000, "woken at the bound");
  assert.deepEqual(calls, ["wake"]);
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
});

/** `store` with its wakes counted in `calls` and `usage` over its usage snapshots, each else as the store has it. */
function spied(store, calls, usage = {}, runs = {}) {
  return new Proxy(store, { get: (target, key) => {
    if (key === "runs") return { ...target.runs, get: target.runs.get.bind(target.runs), launch: target.runs.launch.bind(target.runs),
      wake: (id) => (calls.push("wake"), target.runs.wake(id)), wakeTurn: (id) => (calls.push("wakeTurn"), target.runs.wakeTurn(id)), ...runs };
    if (key === "usageSnapshots") return { ...target.usageSnapshots, head: target.usageSnapshots.head.bind(target.usageSnapshots),
      recordSource: target.usageSnapshots.recordSource.bind(target.usageSnapshots),
      recordTimeSample: (...args) => (calls.push("time"), target.usageSnapshots.recordTimeSample(...args)), ...usage };
    return typeof target[key] === "function" ? target[key].bind(target) : target[key];
  } });
}

test("a read of the run's head held past the bound still wakes the pane at the bound, on its turn", async (t) => {
  const { store, clock } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  const calls = [];
  const waiting = new Promise((resolve) => setTimeout(() => resolve("still waiting"), 2_000));
  const woken = paneWake(spied(store, calls, { head: () => new Promise(() => {}) }), process.env, () => clock.now, 200)(RUN);
  assert.equal(await Promise.race([woken, waiting]), true, "woken at the bound");
  assert.deepEqual(calls, ["wake"]);
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
});

test("a journal sample another producer superseded opens no turn: no time sample, the pane woken on its turn", async (t) => {
  const { store, clock, tx } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  clock.now += 60_000;
  const calls = [];
  // Another producer's write lands between the journal's read and its write.
  const racing = spied(store, calls, { recordSource: async (sample) => {
    await observe(store, clock.now, { micros: 1_000_000, sources: ["tools"] });
    return store.usageSnapshots.recordSource(sample);
  } });
  const before = await cuts(tx);
  assert.equal(await paneWake(racing, process.env, () => clock.now)(RUN), true);
  assert.deepEqual(calls, ["wake"]);
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
  assert.equal((await cuts(tx)).length, before.length + 1, "only the other producer's write");
});

test("a protected pane without live usage wakes on its turn: its time is never sampled and no browser index is started", async (t) => {
  const { store, clock, tx } = await paneRun(t, { live: false });
  const claim = await store.claim(RUN, "runner-a", { leaseMs: 30_000 });
  await store.runs.update(claim, { state: "parked" });
  await store.release(claim);
  clock.now += 60_000;
  const calls = [];
  const index = () => tx.all("SELECT key FROM settings WHERE key LIKE ?", "usage-entry.%");
  const indexed = await index();
  assert.equal(await paneWake(spied(store, calls), process.env, () => clock.now)(RUN), true);
  assert.deepEqual(calls, ["wake"]);
  assert.deepEqual(await index(), indexed, "no browser index");
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
});

test("a turn's wake the store refuses still wakes the pane, on its turn", async (t) => {
  const { store, clock } = await paneRun(t);
  await interaction(store, clock, 1_000_000);
  clock.now += 60_000;
  await observe(store, clock.now, { micros: 1_000_000, sources: ["tools", "gateway"] });
  const calls = [];
  const busy = spied(store, calls, {}, { wakeTurn: async () => { calls.push("wakeTurn"); throw new Error("the run's commands are busy"); } });
  assert.equal(await paneWake(busy, process.env, () => clock.now)(RUN), true);
  assert.deepEqual(calls.filter((call) => call !== "time"), ["wakeTurn", "wake"]);
  assert.equal((await store.usageSnapshots.head(RUN)).turnId, "one");
});

test("an attach takes the person's wake once and wakes plainly after: the run id alone reaches it", async () => {
  let state = "parked";
  const woken = [];
  const store = { agentAttaches: { of: async () => [] }, runs: { get: async () => ({ state }), launch: async () => ({ body: { pane: "codex" } }), wake: async (id) => (woken.push(["plain", id]), true) } };
  const wake = async (...args) => (woken.push(["person", ...args]), true);
  setTimeout(() => (state = "stopped"), 700);
  assert.equal(await paneAttach(store, Buffer.alloc(32), RUN, "codex", { waitMs: 5_000, wake }), undefined);
  assert.deepEqual(woken[0], ["person", RUN]);
  assert.ok(woken.length > 1 && woken.slice(1).every(([kind]) => kind === "plain"), JSON.stringify(woken));
});
