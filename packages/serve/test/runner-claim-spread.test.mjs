// Which of several equal runners on one store claims a run. Two races decide it:
// - the poll: a runner that polled on a fixed period, re-armed after each poll ends, kept its place relative to the
//   others for as long as they all ran (nothing moved it but a claim, which moved it later, so the gap behind it grew),
//   and the runner behind the widest gap claimed most runs (staging: 26 runs split 16/7/2/1 over 4 runners);
// - the wake (a queued run's store wake, Postgres NOTIFY): every runner hears it at once and the first to reach the store
//   claims, so the one with the shortest path to the store won however many runs it already held.
// Each poll's wait is now random around pollMs and longer the more a runner holds (pollWait), and a woken runner waits
// longer the more it holds (wakeWait), so runs go to the runner with the most room, and equal runners split them evenly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { pollWait, startRunner, wakeWait } from "../dist/runner/runner.js";
import { fauxLoops, observed, queue, recorder, release, sleep, STEADY_LEASE, stores } from "./runner-support.mjs";

/** A seeded uniform [0, 1) (mulberry32), so each model below runs the same schedule every time. */
function seeded(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Pearson's chi-square of `counts` against an even split. */
const chiSquare = (counts) => {
  const even = counts.reduce((sum, n) => sum + n, 0) / counts.length;
  return counts.reduce((sum, n) => sum + (n - even) ** 2 / even, 0);
};
/** Chi-square with 3 degrees of freedom at p = 0.05. */
const CHI3_P05 = 7.815;

/** The poll race as runner.ts runs it: each runner reads the store `readMs` after its poll starts, and arms its next
 *  poll `wait(pollMs, load)` after that poll ends; a poll that claims ends `claimMs` later (the claim's transaction, the
 *  gate's fresh read, the reads before the loop starts). A run queued at t goes to the first runner with a free loop
 *  whose read lands after t. Runners start at random offsets, as pods started at different times do; runs arrive every
 *  20-40 s, as on staging, and each holds its runner for `runMs` (`held[i]` runs held throughout). Answers the claims per
 *  runner. */
function pollRace({ runners = 4, runs = 26, pollMs = 1_000, wait, held = [], runMs = 60_000, seed = 1 }) {
  const random = seeded(seed);
  const readMs = 3;
  const claimMs = 40;
  const loops = 4;
  const next = Array.from({ length: runners }, () => random() * 60_000);
  const ends = Array.from({ length: runners }, (_, i) => Array(held[i] ?? 0).fill(Infinity));
  const counts = Array(runners).fill(0);
  const loadOf = (i, at) => ends[i].filter((end) => end > at).length / loops;
  let at = 65_000;
  for (let k = 0; k < runs; k++) {
    at += 20_000 + random() * 20_000;
    for (let i = 0; i < runners; i++) while (next[i] < at) next[i] += readMs + wait(pollMs, loadOf(i, next[i]), random);
    const free = [...next.keys()].filter((i) => loadOf(i, at) < 1);
    const winner = free.reduce((a, b) => (next[b] < next[a] ? b : a));
    counts[winner] += 1;
    ends[winner].push(next[winner] + runMs);
    next[winner] += claimMs + readMs + wait(pollMs, loadOf(winner, next[winner]), random);
  }
  return counts;
}

/** Of 300 seeded windows of 26 runs over 4 runners, the share whose split an even one explains at p < 0.05 no more
 *  (about 0.05 for a fair race). */
const skewedShare = (wait) => {
  let skewed = 0;
  for (let seed = 1; seed <= 300; seed++) if (chiSquare(pollRace({ wait, seed })) > CHI3_P05) skewed += 1;
  return skewed / 300;
};

test("runners polling on a fixed period keep their order, and most runs go to whichever is behind the widest gap", () => {
  // The schedule before: every poll pollMs after the last one ended. Kept as the model of what staging showed.
  const share = skewedShare((pollMs) => pollMs);
  assert.ok(share > 0.25, `${share} of 26-run windows skewed at p < 0.05`);
});

test("runners whose polls wait pollWait split runs evenly", () => {
  const share = skewedShare(pollWait);
  assert.ok(share < 0.1, `${share} of 26-run windows skewed at p < 0.05`);
});

test("a runner holding most of its loops polls less often, so the runners with room claim more", () => {
  const counts = pollRace({ wait: pollWait, runs: 400, held: [3, 0, 0, 0], runMs: 1_000 });
  const share = counts[0] / counts.reduce((sum, n) => sum + n, 0);
  assert.ok(share < 0.2, `the runner holding 3 of its 4 loops claimed ${counts.join("/")}`);
});

test("pollWait is random around pollMs, longer under load; wakeWait grows with load", () => {
  assert.equal(pollWait(1_000, 0, () => 0), 500);
  assert.equal(pollWait(1_000, 0, () => 0.5), 1_000);
  assert.equal(pollWait(1_000, 1, () => 0.5), 1_500);
  assert.equal(wakeWait(0, () => 0), 0);
  assert.ok(wakeWait(0.25, () => 0.99) <= wakeWait(0.5, () => 0), "a wake's random part never reorders runners a slot apart (of 4)");
  assert.ok(wakeWait(0, () => 0.99) <= wakeWait(0.5, () => 0), "nor two slots apart");
});

const TIMING = { ...STEADY_LEASE, pollMs: 60_000, commandPollMs: 20 };

test("on a wake the runner with room claims first despite its longer path to the store", { timeout: 60_000 }, async (t) => {
  const opened = await stores({ runners: 2 });
  const record = recorder();
  const claimed = [];
  const held = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let race;
  const onEvent = (event) => {
    if (event.type === "claimed") {
      claimed.push({ runId: event.claim.runId, runner: event.claim.runner });
      if (claimed.length === 3) held.resolve();
    }
    if (race && event.type === "released" && event.runId === race.id) race.released.resolve();
  };
  // The first polls establish the runners' loads. On each wake B must
  // reach the real store before A, despite a further 30 ms on B's path.
  const port = (raw, slow) => {
    const store = observed(raw, record);
    // Postgres can send a second hint for the same in-process enqueue.
    // Race one wake on each runner, starting the clock once both heard it.
    store.watchCommands = (listen) => raw.watchCommands((event) => {
      if (event.what !== "queued") return listen(event);
      if (!race || event.runId !== race.id || race.heard.has(store)) return;
      race.heard.add(store);
      listen(event);
      if (race.heard.size === 2) race.awake.resolve();
    });
    const claimMany = store.runs.claimMany;
    store.runs.claimMany = async (...args) => {
      const round = race;
      if (slow && round) await sleep(30);
      round?.arrivals.push(args[0]);
      const claims = await claimMany(...args);
      if (!round && slow) ready.resolve();
      if (round && !slow) round.polled.resolve();
      return claims;
    };
    return store;
  };
  const long = fauxLoops({ turns: 1_000, turnMs: 1_000 });
  const short = fauxLoops({ turns: 0 });
  const options = { loops: 4, onEvent, random: () => 0, ...TIMING };
  let a, b;
  try {
    for (const id of ["held-1", "held-2", "held-3"]) await queue(opened.server, id);
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.now() });
    a = startRunner({ store: port(opened.runners[0], false), createLoop: long.createLoop, name: "runner-a", ...options });
    await held.promise;
    b = startRunner({ store: port(opened.runners[1], true), createLoop: short.createLoop, name: "runner-b", ...options });
    await ready.promise;
    await drain();
    for (const id of ["run-1", "run-2", "run-3"]) {
      race = {
        id, arrivals: [], heard: new Set(),
        awake: Promise.withResolvers(),
        released: Promise.withResolvers(),
        polled: Promise.withResolvers(),
      };
      await queue(opened.server, id);
      await race.awake.promise;
      // Let B's immediate wake arm its delay before advancing past it.
      clock.tick(1);
      await drain();
      clock.tick(30);
      await drain();
      assert.deepEqual(race.arrivals, ["runner-b"]);
      await race.released.promise;
      // A's wake at 150 ms still runs. Finish that poll before queuing again.
      clock.tick(150);
      await race.polled.promise;
      await drain();
      assert.deepEqual(race.arrivals, ["runner-b", "runner-a"]);
    }
    assert.deepEqual(claimed.filter((c) => c.runId.startsWith("run-")).map((c) => c.runner), ["runner-b", "runner-b", "runner-b"]);
  } finally {
    t.mock.timers.reset();
    await b?.close();
    await a?.close();
    await release(opened);
  }
});
