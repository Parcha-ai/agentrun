// A roll of the runners, as a platform runs one: the runners of the new build come up beside the old ones, and the old
// ones are stopped (SIGTERM: close) one at a time. Each old runner's drain hands its run back (cut drain). An old runner
// not yet stopped would take it and be drained in turn, so the run restarts once per old runner; the claim rule leaves a
// drained run to a runner of another build while one is there (store DRAIN_HAND_BACK_HELD_MS), so each run in flight at
// the roll's start is handed back once and taken by a new runner. With one build only (a restart, a scale-down), no run
// waits for a build that is not coming: each drained run is taken at once, as before. On both stores.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startRunner } from "../dist/runner/runner.js";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const OLD = "0.1.0-beta.838";
const NEW = "0.1.0-beta.860";
const ROOT = 1;
const TIMING = { ...STEADY_LEASE, pollMs: 25, commandPollMs: 20, drainMs: 50 };
/** A new runner's poll, slower than an old one's, so a drained run an old runner may take is taken by one first. */
const SLOW = { pollMs: 400 };

/** Loops that hold each claim until it is stopped (a drain: interrupted), but for a claim by a runner `ends` names, which
 *  ends the run in its first commit. `claims`: each claim's [run, runner], in order. */
function rollLoops(ends) {
  const claims = [];
  const made = new Set();
  const createLoop = (deps) => {
    let stopNow;
    const stopped = new Promise((resolve) => (stopNow = resolve));
    return {
      async start(claim) {
        claims.push([claim.runId, claim.runner]);
        const journal = deps.journal(claim);
        const writes = made.has(claim.runId) ? [] : [{ type: "conversation", value: { id: ROOT } }];
        made.add(claim.runId);
        if (ends(claim.runner)) {
          const id = await journal.mintId();
          journal.stage({ run: { state: "ended" }, effect: id });
          writes.push({ type: "entry", value: { id, conversationId: ROOT, kind: "message" } });
        }
        if (writes.length > 0) await commitWrites(journal, writes, BACKGROUND_CONTEXT);
        if (ends(claim.runner)) return { state: "ended" };
        await stopped;
        return { state: "interrupted" };
      },
      async command() {
        return { taken: true };
      },
      async stop() {
        stopNow();
      },
    };
  };
  return { claims, createLoop };
}

/** The runner `name` of build `version` on `store`, its row in the store said as a runner's presence says it (renewed, and
 *  removed after its close, as runner/main.ts closes its presence after the runner). `stop()`: its SIGTERM. `extra`: its
 *  own timing over TIMING's. */
async function runnerOf(t, store, loops, name, version, slots, extra = {}) {
  const incarnation = `inc-${name}`;
  const put = () => store.runners.put({ runner: name, incarnation, refused: null, version, slots });
  await put();
  const renew = setInterval(() => void put().catch(() => undefined), 5_000);
  const presence = { incarnation, relay: async () => {}, refuse: async () => {}, close: () => store.runners.remove(name, incarnation), stop: () => {} };
  const runner = startRunner({ store, createLoop: loops.createLoop, name, live: false, presence, loops: slots, ...TIMING, ...extra });
  let stopped;
  const stop = () => (stopped ??= (async () => {
    clearInterval(renew);
    await runner.close();
    await presence.close();
  })());
  t.after(stop);
  return { stop };
}

const ended = (server, runId) => until(async () => (await server.runs.get(runId))?.state === "ended", `${runId} ended`, 10_000);
const heldBy = (loops, runId, name) => until(() => loops.claims.some(([run, runner]) => run === runId && runner === name), `${runId} claimed by ${name}`);
const claimersOf = (loops, runId) => loops.claims.filter(([run]) => run === runId).map(([, runner]) => runner);

/** Each claim of `runId` as the store keeps it: [runner, its cut]. */
const attemptsOf = async (server, runId) => (await server.runAttempts.forRun(runId)).map((row) => [row.runner, row.cut]);

test("a roll that stops the old runners one at a time: each run in flight is handed back once, and taken by a new runner, never by an old one not yet stopped", async (t) => {
  const { server, runners: on } = await stores({ runners: 5 });
  const loops = rollLoops((name) => name.startsWith("new"));
  // The old build: two runners each holding a run, and an idle one that would take a drained run.
  await queue(server, "run-1");
  const old1 = await runnerOf(t, on[0], loops, "old-1", OLD, 1);
  await heldBy(loops, "run-1", "old-1");
  await queue(server, "run-2");
  const old2 = await runnerOf(t, on[1], loops, "old-2", OLD, 1);
  await heldBy(loops, "run-2", "old-2");
  const old3 = await runnerOf(t, on[2], loops, "old-3", OLD, 1);

  // A new runner up, then the first old one stopped: its run goes to the new runner, not to old-3, which polls beside it.
  // The new runners poll more slowly than the old (SLOW): without the hold, old-3 takes each drained run first.
  await runnerOf(t, on[3], loops, "new-1", NEW, 1, SLOW);
  await old1.stop();
  await ended(server, "run-1");
  // The next: one more new runner up, the second old one stopped.
  await runnerOf(t, on[4], loops, "new-2", NEW, 1, SLOW);
  await old2.stop();
  await ended(server, "run-2");
  await old3.stop();

  for (const run of ["run-1", "run-2"]) {
    const claimers = claimersOf(loops, run);
    assert.equal(claimers.length, 2, `${run}: one hand-back, one claim after it: ${claimers}`);
    assert.match(claimers[1], /^new-/, `${run}: the claim after the drain is a new runner's: ${claimers}`);
    assert.deepEqual((await attemptsOf(server, run)).map(([, cut]) => cut), ["drain", null], `${run}: drained once`);
  }
  assert.equal(claimersOf(loops, "run-1")[0], "old-1");
  assert.equal(claimersOf(loops, "run-2")[0], "old-2");
  assert.deepEqual(loops.claims.filter(([, runner]) => runner === "old-3"), [], "the old runner not yet stopped took nothing");
});

test("a roll of one build (a restart, a scale-down): a drained run is taken at once by the next runner, however often, and ends; it never waits", async (t) => {
  const { server, runners: on } = await stores({ runners: 4 });
  const loops = rollLoops((name) => name === "old-4");
  await queue(server, "run-1");
  const first = await runnerOf(t, on[0], loops, "old-1", OLD, 1);
  await heldBy(loops, "run-1", "old-1");
  const rest = [await runnerOf(t, on[1], loops, "old-2", OLD, 1), await runnerOf(t, on[2], loops, "old-3", OLD, 1)];
  const byName = { "old-2": rest[0], "old-3": rest[1] };
  // Each stop hands the run back, and another runner of the same build takes it within until()'s bound (far inside the
  // hold, DRAIN_HAND_BACK_HELD_MS): nothing holds it with no other build there.
  await first.stop();
  await until(() => claimersOf(loops, "run-1").length === 2, "taken again at once after old-1's drain");
  const second = claimersOf(loops, "run-1")[1];
  await byName[second].stop();
  await until(() => claimersOf(loops, "run-1").length === 3, "taken again at once after the second drain");
  const third = claimersOf(loops, "run-1")[2];
  await runnerOf(t, on[3], loops, "old-4", OLD, 1);
  await byName[third].stop();
  await ended(server, "run-1");
  assert.deepEqual(claimersOf(loops, "run-1"), ["old-1", second, third, "old-4"]);
  assert.deepEqual((await attemptsOf(server, "run-1")).map(([, cut]) => cut), ["drain", "drain", "drain", null], "every drain handed it back, and it ended");
});
