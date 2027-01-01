// Each claim of a run is an attempt at its turn (store run_attempts), and a run's usage lines say which attempt each charge
// was made in. A runner's close mid-turn (what its process does on SIGTERM: cli.ts, runner/main.ts) drains the run and
// hands it back; the claim that takes it over works the same turn again, attempt 2, cause `drain`, and every request the
// first attempt made is the infrastructure's cost (`billable: false`), summed in `infra_usd`. A run no attempt of which was
// cut reads attempt 1, billable, and `infra_usd` 0. A runner that dies mid-turn leaves its claim to lapse: the next claim's
// cause is `crash`. Faux loops book model requests into the run's journal as the runner books them (runner.request and
// runner.turn in the harness's session); the expected lines are worked out by hand from what each attempt booked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { LOST_READS, lostInARow, lostTooOftenWords, MAX_LOST_RUNNERS, startRunner } from "../dist/runner/runner.js";
import { sendCommand } from "../dist/runner/commands.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { viewOverStore } from "../dist/store-view.js";
import { Fenced } from "../dist/store/store.js";
import { leaseTicks, pauseAt } from "./runner-lease-ticks.mjs";
import { fakeClock, queue, STEADY_LEASE, stores, until, within } from "./runner-support.mjs";
import { PG_URL, raw } from "./store-target.mjs";

const ROOT = 1;
const RUN = "run-1";
/** No poll after a runner's first (which claims the run): a close then has no claim in flight to wait on. */
const TIMING = { ...STEADY_LEASE, pollMs: 25, commandPollMs: 20 };
const micro = (usd) => (usd === null ? null : Math.round(usd * 1e6));
/** Runs a dead runner's claim out: moves the stores' clock (stores' `clock`) past any lease it held on STEADY_LEASE. */
const runOut = (clock) => void (clock.skewMs += 2 * STEADY_LEASE.leaseMs);

/**
 * Loops that book `plan[n]` (USD per model request) in the n-th claim of the run, each request in the harness's session
 * (its conversation made by the first claim, named on the root by its session key), then hold the turn: a claim whose
 * plan says `end` ends the run in its last commit; any other holds until it is stopped (a shutdown: interrupted). `claims`
 * keeps each claim the loops were started on, `booked` how many claims have booked.
 */
function bookingLoops(plan) {
  const claims = [];
  const state = { session: undefined, turn: 0, booked: 0 };
  const createLoop = (deps) => {
    let stopNow;
    const stopped = new Promise((resolve) => (stopNow = resolve));
    const loop = {
      async start(claim) {
        const n = claims.push(claim) - 1;
        const step = plan[n] ?? { usd: [], end: true };
        const journal = deps.journal(claim);
        const writes = [];
        if (state.session === undefined) {
          state.session = await journal.mintId();
          writes.push({ type: "conversation", value: { id: ROOT } }, { type: "conversation", value: { id: state.session } });
          writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.session.key", data: { key: "harness", conversation: state.session } } });
        }
        for (const usd of step.usd) {
          const turn = ++state.turn;
          writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: state.session, kind: "runner.request", data: { turn, model: "m" } } });
          writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: state.session, kind: "runner.turn", data: { turn, usd, bookedUsd: usd, tableUsd: usd, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, rule: "answered" } } });
        }
        // A request sent and never answered (the cut lands while it is in flight): its booking has no answer.
        if (step.unfinished) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: state.session, kind: "runner.request", data: { turn: ++state.turn, model: "m" } } });
        if (step.end) {
          const id = await journal.mintId();
          journal.stage({ run: { state: "ended" }, effect: id });
          writes.push({ type: "entry", value: { id, conversationId: ROOT, kind: "message" } });
        }
        await commitWrites(journal, writes, BACKGROUND_CONTEXT);
        state.booked += 1;
        if (step.end) return { state: "ended" };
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
    return loop;
  };
  return { claims, state, createLoop };
}

/** The runner `name` on `store` with `loops`, closed at the test's end. */
function runnerOn(t, store, loops, name, extra = {}) {
  const runner = startRunner({ store, createLoop: loops.createLoop, name, live: false, ...TIMING, ...extra });
  t.after(() => runner.close());
  return runner;
}

const rested = (server) => until(async () => {
  const row = await server.runs.get(RUN);
  return row.state === "ended" && row.runner === null && row;
}, "the run ended and was let go", 20_000);

test("a runner's close (SIGTERM) mid-turn hands the run back: the next claim is attempt 2 of the same turn, cause drain; attempt 1's request in flight, which attempt 2 sends again, is not billable; its answered requests, reused, are", async (t) => {
  const { server, runners: [a, b] } = await stores({ runners: 2 });
  await queue(server, RUN);
  // Attempt 1 books two answered requests ($0.01 and $0.02), sends a third, and is cut with it in flight; attempt 2 resumes
  // past the answered two, sends the turn's next request ($0.04) and ends.
  const loops = bookingLoops([{ usd: [0.01, 0.02], unfinished: true }, { usd: [0.04], end: true }]);
  const first = runnerOn(t, a, loops, "runner-a", { drainMs: 50 });
  await until(() => loops.state.booked === 1, "attempt 1 booked its requests");
  await first.close();
  assert.deepEqual([(await server.runs.get(RUN)).state, (await server.runs.get(RUN)).runner], ["running", null], "handed back still running");
  runnerOn(t, b, loops, "runner-b");
  await rested(server);

  assert.deepEqual(loops.claims.map((claim) => [claim.runner, claim.turn, claim.attempt]), [["runner-a", 1, 1], ["runner-b", 1, 2]], "the claim says its turn and attempt");
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((row) => [row.runner, row.turn, row.attempt, row.cause, row.cut, row.from]), [["runner-a", 1, 1, null, "drain", "queued"], ["runner-b", 1, 2, "drain", null, "running"]]);

  const usage = await runUsageOverStore(server, RUN);
  const lines = usage.lines.map((line) => [line.meter, line.model, line.attempt, line.billable, line.requests, micro(line.usd)]);
  assert.deepEqual(lines, [["tokens", "m", 1, false, 1, null], ["tokens", "m", 1, true, 2, micro(0.03)], ["tokens", "m", 2, true, 1, micro(0.04)]], "the request cut in flight apart; attempt 1's answered two billable; the redo's one");
  assert.equal(usage.infra_usd, null, "the request cut in flight has no known cost: infra_usd is unknown, never a guess");
  assert.deepEqual([usage.total.usd, micro(usage.total.so_far_usd)], [null, micro(0.07)], "total holds every line: unknown by that request, $0.07 so far, as before attempts were kept");
});

test("a run whose turn no claim cut: one attempt, its lines billable, infra_usd 0", async (t) => {
  const { server, runners: [a] } = await stores();
  await queue(server, RUN);
  const loops = bookingLoops([{ usd: [0.01, 0.02], end: true }]);
  runnerOn(t, a, loops, "runner-a");
  await rested(server);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((row) => [row.turn, row.attempt, row.cause, row.cut]), [[1, 1, null, null]]);
  const usage = await runUsageOverStore(server, RUN);
  assert.deepEqual(usage.lines.map((line) => [line.attempt, line.billable, micro(line.usd)]), [[1, true, micro(0.03)]]);
  assert.equal(usage.infra_usd, 0);
});

test("a runner that dies mid-turn (no release) leaves its claim to lapse: the claim that takes the run over is attempt 2, cause crash", async (t) => {
  const { server, runners: [a, b], clock } = await stores({ runners: 2 });
  await queue(server, RUN);
  const loops = bookingLoops([{ usd: [0.01], unfinished: true }, { usd: [0.01], end: true }]);
  // runner-a holds a lease no stall outlasts (TIMING), and its claim runs out only once it is dead: on a short real lease,
  // a loaded box could hold its renews past their deadline while it is still up, and it would say lease_lapse itself.
  const first = runnerOn(t, a, loops, "runner-a");
  await until(() => loops.state.booked === 1, "attempt 1 booked");
  first.kill();
  runOut(clock);
  runnerOn(t, b, loops, "runner-b");
  await rested(server);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((row) => [row.runner, row.turn, row.attempt, row.cause, row.cut]), [["runner-a", 1, 1, null, null], ["runner-b", 1, 2, "crash", null]]);
  const usage = await runUsageOverStore(server, RUN);
  assert.deepEqual(usage.lines.map((line) => [line.attempt, line.billable, line.requests]), [[1, false, 1], [1, true, 1], [2, true, 1]], "only the request the crash cut off is not billable");
  assert.equal(usage.infra_usd, null);
});

test("a lapse its runner lived to say reads lease_lapse, on the cut attempt and the cause of the one after it, whichever was written first", async (t) => {
  const { server, runners: [a] } = await stores();
  await queue(server, RUN);
  const one = await a.claim(RUN, "runner-a", { leaseMs: 1 });
  await until(async () => (await server.runs.claimable()).includes(RUN), "the lease ran out");
  const two = await a.claim(RUN, "runner-b");
  assert.deepEqual([two.turn, two.attempt], [1, 2]);
  assert.equal((await server.runAttempts.forRun(RUN))[1].cause, "crash", "read as a crash until its runner says otherwise");
  await a.runAttempts.lapsed(RUN, one.epoch);
  await a.runAttempts.lapsed(RUN, one.epoch);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map((row) => [row.attempt, row.cause, row.cut]), [[1, null, "lease_lapse"], [2, "lease_lapse", null]], "idempotent");
});

test("a claim that does not take over a cut turn starts the run's next turn, attempt 1: a park's resume, a release with nothing cut", async (t) => {
  const { server, runners: [a] } = await stores();
  await queue(server, RUN);
  const one = await a.claim(RUN, "runner-a");
  await a.release(one, { state: "parked", wakeAt: 0 });
  const two = await a.claim(RUN, "runner-a");
  assert.equal(two.from, "parked");
  // A release that says nothing cut (an older runner's, or a follow-up's reopen of an ended run) is a new turn too.
  await a.release(two, {});
  const three = await a.claim(RUN, "runner-a");
  assert.equal(three.from, "running");
  await a.release(three, { cut: "retry" });
  const four = await a.claim(RUN, "runner-a");
  assert.deepEqual([one, two, three, four].map((claim) => [claim.turn, claim.attempt]), [[1, 1], [2, 1], [3, 1], [3, 2]]);
  const rows = await server.runAttempts.forRun(RUN);
  assert.deepEqual(rows.map((row) => [row.turn, row.attempt, row.cause, row.cut]), [[1, 1, null, null], [2, 1, null, null], [3, 1, null, "retry"], [3, 2, "retry", null]]);
  assert.ok(rows.every((row, i) => i === 0 || row.journalFrom >= rows[i - 1].journalFrom), "each claim's first journal id is at or after the one before");
});

/** Removes the attempt row of `runId`'s claim at `epoch` from the store at `file` (stores' `file`: a SQLite path, or
 *  `pg:<schema>`), as a runner of an earlier build, which writes none, would have left that claim. */
async function forgetAttempt(file, runId, epoch) {
  const db = await raw(file);
  try {
    await db.run("DELETE FROM run_attempts WHERE run_id = ? AND epoch = ?", runId, epoch);
  } finally {
    await db.close();
  }
}

test("a claim an earlier build's runner made writes no row: when it crashes, the claim that takes over starts a new turn, and the turn before it is never read as redone", async (t) => {
  const { server, runners: [a], file } = await stores();
  await queue(server, RUN);
  // A runner of this build works turn 1 and lets the run go with nothing cut (its turn done, a follow-up to come).
  const one = await a.claim(RUN, "runner-new");
  await a.release(one, {});
  // A runner of the earlier build (beside this server through a rolling upgrade) claims the run, writes no attempt row,
  // and dies: its lease runs out.
  const old = await a.claim(RUN, "runner-old", { leaseMs: 1 });
  await forgetAttempt(file, RUN, old.epoch);
  await until(async () => (await server.runs.claimable()).includes(RUN), "the earlier runner's lease ran out");
  const three = await a.claim(RUN, "runner-new");
  assert.deepEqual([three.from, three.lost?.runner], ["running", "runner-old"], "taken from the crashed claim");
  // The latest row is turn 1's (epoch 1), not the claim taken over (epoch 3): no redo of turn 1.
  assert.deepEqual([three.turn, three.attempt], [2, 1]);
  const rows = await server.runAttempts.forRun(RUN);
  assert.deepEqual(rows.map((row) => [row.epoch, row.turn, row.attempt, row.cause, row.cut]), [[one.epoch, 1, 1, null, null], [three.epoch, 2, 1, null, null]]);
  // Turn 1's work stays billable: attemptTags marks an attempt not billable only when a later claim of its turn is the
  // next attempt, and no row of turn 1 is attempt 2.
  assert.deepEqual(rows.filter((row) => row.turn === 1).map((row) => row.attempt), [1]);
});

/** A takeover held part way, as a claim's transaction is between its UPDATE of the run and its attempt row: the run's row
 *  locked, as a claim's UPDATE locks it, on the store at `file` (stores' `file`). `insert` writes the takeover's row with
 *  the cause it read before the lapse was said (crash); `commit` ends it. */
async function heldTakeover(file, runId) {
  const row = (epoch) => ({ sql: "INSERT INTO run_attempts (run_id, epoch, turn, attempt, cause, runner, from_state, journal_from, claimed_at) VALUES (?, ?, 1, 2, 'crash', 'runner-b', 'running', 1, ?)", params: [runId, epoch, Date.now()] });
  if (file.startsWith("pg:")) {
    const { PgConnection } = await import("../dist/store/index.js");
    const connection = await PgConnection.open({ url: PG_URL, schema: file.slice(3) });
    let insert, commit;
    const held = new Promise((resolveHeld) => {
      const done = connection.transaction(async (tx) => {
        await tx.run("SELECT 1 FROM runs WHERE id = ? FOR NO KEY UPDATE", runId);
        let inserted;
        const wrote = new Promise((resolve) => (inserted = resolve));
        let ended;
        const ending = new Promise((resolve) => (ended = resolve));
        insert = async (epoch) => {
          const { sql, params } = row(epoch);
          await tx.run(sql, ...params);
          inserted();
        };
        commit = async () => {
          ended();
          await done;
          await connection.close();
        };
        resolveHeld();
        await wrote;
        await ending;
      });
    });
    await held;
    return { insert: (epoch) => insert(epoch), commit: () => commit() };
  }
  const db = await raw(file);
  await db.exec("BEGIN IMMEDIATE");
  return {
    insert: async (epoch) => {
      const { sql, params } = row(epoch);
      await db.run(sql, ...params);
    },
    commit: async () => {
      try {
        await db.exec("COMMIT");
      } finally {
        await db.close();
      }
    },
  };
}

test("a lapse said while the claim taking the run over is between its read and its row waits for that row, then corrects its crash to lease_lapse", async (t) => {
  const { server, runners: [a], file } = await stores();
  await queue(server, RUN);
  const one = await a.claim(RUN, "runner-a", { leaseMs: 1 });
  await until(async () => (await server.runs.claimable()).includes(RUN), "the lease ran out");
  // The takeover has read attempt 1's row (no cut yet: a crash) and holds the run's row, its own row not yet written.
  const takeover = await heldTakeover(file, RUN);
  let said = false;
  const lapse = a.runAttempts.lapsed(RUN, one.epoch).then(() => (said = true));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(said, false, "the lapse waits for the takeover in flight");
  await takeover.insert(one.epoch + 1);
  await takeover.commit();
  await lapse;
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map((row) => [row.attempt, row.cause, row.cut]), [[1, null, "lease_lapse"], [2, "lease_lapse", null]], "the takeover's crash, said as the lapse it was");
});

// A turn that takes its runner down (it fills the runner's memory, say) is taken over by the next runner, which it takes
// down too, and so on: every runner it reaches dies, with every run held beside it. After MAX_LOST_RUNNERS lost runners in
// a row on one turn, the claim that takes it over next ends it failed, its loop never started.

/** Runners `names`, each on its own store, the first claiming the run: each claim books a request and holds its turn,
 *  then its runner dies (killed, no release) and the next takes the run over once its lease runs out. Each runner that
 *  dies holds a lease no stall outlasts (STEADY_LEASE), run out by the test only once it is dead (runOut), so its claim
 *  is cut by its death alone, read as a crash: on a short real lease a loaded box could hold its renews past their
 *  deadline while it is still up, and it would say the lapse itself (lease_lapse). The last runner's claim is left to the
 *  run on the short lease, holding it on `last` options (a long lease, say). Returns the loops and the last runner's
 *  events. */
async function lostOneAfterAnother(t, names, extra = {}, lastOptions = {}, lastStore = (store) => store, spare = 0, step = { usd: [0.01], unfinished: true }, harness = undefined) {
  const { server, runners, clock } = await stores({ runners: names.length + spare, time: lastOptions.clock?.now });
  // On another harness's agent when one is named (the default agent's revision names none: pi).
  if (harness) {
    await server.agents.create({ id: `agent-${harness}`, name: harness }, { id: `rev-${harness}`, kind: "agentic", body: { instructions: "Answer.", harness } });
    await server.runs.create({ id: RUN, agentId: `agent-${harness}`, revisionId: `rev-${harness}` });
  } else await queue(server, RUN);
  const loops = bookingLoops(names.map(() => step));
  const short = { leaseMs: 400, renewEveryMs: 100, stopMarginMs: 100, ...extra };
  const events = [];
  let lastRunner;
  for (let i = 0; i < names.length; i++) {
    const last = i === names.length - 1;
    const runner = runnerOn(t, last ? lastStore(runners[i]) : runners[i], loops, names[i], last ? { ...short, ...lastOptions, onEvent: (event) => events.push(event) } : { ...STEADY_LEASE, ...extra });
    if (last) {
      lastRunner = runner;
      break;
    }
    await until(() => loops.state.booked === i + 1, `claim ${i + 1} booked`);
    runner.kill();
    runOut(clock);
  }
  return { server, loops, events, runners, short, lastRunner };
}

const failedRun = (server) => until(async () => {
  const row = await server.runs.get(RUN);
  return row.state === "failed" && row.runner === null && row;
}, "the run failed and was let go", 20_000);

test("a turn that lost its runner three times in a row is not resumed a fourth time: the run fails at that claim, its loop never started, in words that say so", async (t) => {
  assert.equal(MAX_LOST_RUNNERS, 3);
  // runner-d holds its claim on a lease far longer than the wait below: the run is let go by its release, not a lapse.
  const ended = [];
  const held = { leaseMs: 120_000, renewEveryMs: 30_000, stopMarginMs: 10_000, runEnded: async (claim) => void ended.push(claim.runId) };
  const readingRevision = Promise.withResolvers();
  const releaseRevision = Promise.withResolvers();
  t.after(releaseRevision.resolve);
  const delayEndRevision = (store) => new Proxy(store, {
    get(target, key) {
      const value = Reflect.get(target, key);
      if (key !== "agents") return typeof value === "function" ? value.bind(target) : value;
      return {
        ...value,
        async revision(...args) {
          if (ended.length > 0) {
            readingRevision.resolve();
            await releaseRevision.promise;
          }
          return value.revision(...args);
        },
      };
    },
  });
  const { server, loops, events } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, held, delayEndRevision);
  await within(readingRevision.promise, "the end announcement started reading its revision");
  // The callback has run, and the event can follow once the revision read resumes.
  queueMicrotask(releaseRevision.resolve);
  assert.deepEqual(ended, [RUN], "what earlier claims left is ended with the run (runEnded)");
  await until(() => events.some((event) => event.type === "ended" && event.runId === RUN), "the runner emitted the run's ended event");
  assert.deepEqual(events.filter((event) => event.type === "ended").map((event) => [event.runId, event.status]), [[RUN, "failed"]]);
  const row = await failedRun(server);
  assert.deepEqual(loops.claims.map((claim) => claim.runner), ["runner-a", "runner-b", "runner-c"], "runner-d started no loop");
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.match(row.summary, /lost its runner 3 times in a row/);
  const attempts = await server.runAttempts.forRun(RUN);
  assert.deepEqual(attempts.map((a) => [a.runner, a.turn, a.attempt, a.cause]), [["runner-a", 1, 1, null], ["runner-b", 1, 2, "crash"], ["runner-c", 1, 3, "crash"], ["runner-d", 1, 4, "crash"]]);
  const said = events.filter((event) => event.type === "lost-too-often");
  assert.deepEqual(said.map((event) => [event.runId, event.epoch, event.lost]), [[RUN, attempts[3].epoch, 3]], "said once, for its metric line");
  // Its class is the platform's, on its end line and on its served error: the end is kept in its journal with it.
  assert.equal(events.find((event) => event.type === "ended").cause, "platform");
  const { error } = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(error.message, lostTooOftenWords(3));
  assert.deepEqual(error.details, { reason: "platform", runner_lost: true }, JSON.stringify(error));
});

test("a turn the guard ends while a person's stop waits names its class alone, never runner_lost", async (t) => {
  const { server, loops, runners, lastRunner } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c"], {}, {}, (store) => store, 1);
  await until(() => loops.state.booked === 3, "the third claim booked");
  lastRunner.kill();
  await sendCommand(server, RUN, { kind: "stop", body: {} });
  runnerOn(t, runners[3], loops, "runner-d", STEADY_LEASE);
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  const { error } = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.deepEqual(error.details, { reason: "platform" }, JSON.stringify(error));
});

/** `store` whose journals refuse every commit, as a journal that takes no append: every other call as is. */
const journalRefused = (store) => {
  const bound = (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const journal = (claim) =>
    new Proxy(store.journal(claim), {
      get: (target, key) => (key === "commit" ? async () => { throw new Error("the journal refused the append"); } : bound(target, key)),
    });
  return new Proxy(store, { get: (target, key) => (key === "journal" ? journal : bound(target, key)) });
};

for (const harness of [undefined, "codex"]) test(`a turn the guard ends whose journal refuses its end still ends failed on its row, said as the platform's; its served error names the class from the row's words (${harness ?? "pi"})`, async (t) => {
  const held = { leaseMs: 120_000, renewEveryMs: 30_000, stopMarginMs: 10_000 };
  const { server, loops, events } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, held, journalRefused, 0, undefined, harness);
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.equal(loops.claims.length, 3, "runner-d started no loop");
  await until(() => events.some((event) => event.type === "ended"), "its end was said");
  assert.equal(events.find((event) => event.type === "ended").cause, "platform");
  // No end entry in its journal to keep the class: the row's words say it (run-failure.ts errorOfRow), platform, as the
  // end line does. runner_lost is read from a kept end alone, so it is left out.
  const { error } = await viewOverStore(server, RUN, { origin: "https://run.test", serverSecrets: () => [] });
  assert.equal(error.message, lostTooOftenWords(3));
  assert.deepEqual(error.details, { reason: "platform" }, JSON.stringify(error));
});

/** `store` whose write ending a run failed is refused, as a write the database does not take, its row's and its journal's
 *  (the end and the row in one commit, journalRefused): every other call as is. */
const failedWriteRefused = (store) => journalRefused(failedRowRefused(store));

/** `store` whose row write ending a run failed is refused: every other call as is. */
const failedRowRefused = (store) => {
  const bound = (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const runs = new Proxy(store.runs, {
    get: (target, key) =>
      key === "update"
        ? async (claim, patch, ...rest) => {
            if (patch?.state === "failed") throw new Error("the write was not taken");
            return target.update(claim, patch, ...rest);
          }
        : bound(target, key),
  });
  return new Proxy(store, { get: (target, key) => (key === "runs" ? runs : bound(target, key)) });
};

test("a turn the guard ends whose failed write is not taken is never resumed: the claim lapses, and the next takeover ends it as one more lost runner", async (t) => {
  const { server, loops, events, runners, short } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, {}, failedWriteRefused, 1);
  await until(() => events.some((event) => event.type === "lost-too-often"), "the guard ended the turn");
  // runner-d gave nothing back: a release would leave the run running with no cut, for a new turn to start on it.
  runnerOn(t, runners[4], loops, "runner-e", short);
  const row = await failedRun(server);
  // runner-d, still up, may take the lapsed claim again first, its write refused each time: each is one more lost runner.
  const lost = Number(/lost its runner (\d+) times/.exec(row.summary)?.[1]);
  assert.ok(lost >= 4, row.summary);
  assert.equal(row.summary, lostTooOftenWords(lost));
  assert.equal(loops.claims.length, 3, "neither runner-d nor runner-e started a loop");
});

test("a turn the guard ends keeps what its lost claims spent: the failed row stores their booking as its cost", async (t) => {
  // Each lost claim books two answered requests ($0.01 and $0.02) and nothing in flight: the run spent $0.09, a figure.
  // runner-d holds its claim on a lease no stall outlasts: on the short one, a loaded box could hold its renews past their
  // deadline before its end lands, and it would take the run again as one more lost runner (4, not the 3 the test drives).
  const { server } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, STEADY_LEASE, (store) => store, 0, { usd: [0.01, 0.02] });
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.deepEqual([micro(row.costUsd), Boolean(row.costUpperBound)], [micro(0.09), false], "the runs list reads what it spent, never unknown");
});

test("a turn the guard ends whose census outlasts its lease still ends failed: its claim is renewed until the end lands", async (t) => {
  const lease = leaseTicks(t, RUN);
  const census = pauseAt(t, "the guard started its census");
  const slow = { ...lease.options, census: census.wait, censusMs: 5_000 };
  const { server, loops } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, slow, lease.watch);
  await census.during(() => lease.advance(15));
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.equal(loops.claims.length, 3);
});

test("a turn the guard ends holds one of its runner's loops until the end lands: a runner with one loop claims no other run meanwhile", async (t) => {
  // runner-d's end of the turn waits on its census until the test lets it go: the end's reads and scans take a slot.
  const lease = leaseTicks(t, RUN);
  const census = pauseAt(t, "the guard started its census");
  // The runner asks for jitter when it schedules its next poll or wake.
  let scheduled = 0;
  const random = () => { scheduled++; return 0; };
  const options = { ...lease.options, loops: 1, census: census.wait, censusMs: 60_000, random };
  const { server, events } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, options, lease.watch);
  await census.during(async () => {
    await until(() => events.some((event) => event.type === "lost-too-often"), "the guard ended the turn");
    await queue(server, "run-2");
    // Allow for the queue wake and wait for subsequent polls with the slot still occupied.
    const before = scheduled;
    await until(() => scheduled >= before + 3, "the runner polled with run-2 queued");
    await lease.advance(4);
    assert.equal((await server.runs.get("run-2")).runner, null, "run-2 waits for the slot the end holds");
  });
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  await until(async () => (await server.runs.get("run-2")).runner === "runner-d" || events.some((event) => event.runId === "run-2"), "run-2 claimed once the end landed");
});

/** `store` whose reads of runs' claims (runAttempts.forRuns) go through `read(target, runIds, calls)`: every other call as is. */
const lostReadsBy = (read) => (store) => {
  const bound = (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  let calls = 0;
  const runAttempts = new Proxy(store.runAttempts, {
    get: (target, key) => (key === "forRuns" ? async (runIds) => read(target, runIds, ++calls) : bound(target, key)),
  });
  return new Proxy(store, { get: (target, key) => (key === "runAttempts" ? runAttempts : bound(target, key)) });
};

test("a turn whose lost runners a read could not say once is read again before anything starts: the run still ends failed", async (t) => {
  const once = lostReadsBy(async (target, runIds, calls) => {
    if (calls === 1) throw new Error("the database is busy");
    return target.forRuns(runIds);
  });
  // The last runner retries the read. A short lease can expire during that wait and count a fourth loss.
  const { server, loops, events } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, STEADY_LEASE, once);
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.equal(loops.claims.length, 3, "runner-d started no loop");
  assert.ok(events.some((event) => event.type === "error" && event.step === "lost runners"), "the failed read was said");
  // forRuns: each run asked for, its claims by epoch as forRun reads them; one with none, [].
  const read = await server.runAttempts.forRuns([RUN, "run-none"]);
  assert.deepEqual(read.get(RUN), await server.runAttempts.forRun(RUN));
  assert.equal(read.get(RUN).length, 4);
  assert.deepEqual(read.get("run-none"), []);
  assert.deepEqual(await server.runAttempts.forRuns([]), new Map());
});

test("a turn whose lost runners can never be read is never started nor given back: its claim lapses, and the next takeover ends it", async (t) => {
  assert.ok(LOST_READS > 1);
  const never = lostReadsBy(async () => {
    throw new Error("the database is down");
  });
  const { server, loops, events, runners, short } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, {}, never, 1);
  await until(() => events.filter((event) => event.type === "error" && event.step === "lost runners" && event.runId === RUN).length > 0, "runner-d gave up reading");
  assert.equal(events.filter((event) => event.type === "handed-back").length, 0, "nothing given back: a release would start the turn anew");
  runnerOn(t, runners[4], loops, "runner-e", short);
  const row = await failedRun(server);
  const lost = Number(/lost its runner (\d+) times/.exec(row.summary)?.[1]);
  assert.ok(lost >= 4, row.summary);
  assert.equal(loops.claims.length, 3, "neither runner-d nor runner-e started a loop");
});

/** `store` whose reads of learning children's deadlines (runs.learningDeadlines) always fail: every other call as is. */
const deadlinesUnread = (store) => {
  const bound = (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const runs = new Proxy(store.runs, {
    get: (target, key) => (key === "learningDeadlines" ? async () => { throw new Error("the database is busy"); } : bound(target, key)),
  });
  return new Proxy(store, { get: (target, key) => (key === "runs" ? runs : bound(target, key)) });
};

// Only the first three claims should expire. A stall during the failed read must not cost runner-d its lease.
test("a turn at its third lost runner whose learning deadlines cannot be read still ends failed: the claim is not given back to start a new turn", async (t) => {
  const { server, loops, events } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, { clock: fakeClock() }, deadlinesUnread);
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.equal(loops.claims.length, 3, "runner-d started no loop");
  assert.ok(events.some((event) => event.type === "error" && event.step === "learning deadline"), "the failed read was said");
  assert.equal(events.filter((event) => event.type === "handed-back").length, 0, "nothing given back: a release would start the turn anew");
});

// runner-b's claims lapse on a clock the test moves: past the lease once each claim's read has failed, never while the
// guard's end is in flight. On the real clock a loaded box could hold the end's renews past the short lease, and runner-b
// would take the run once more, one more lost runner (4, not the 3 the test drives).
test("a turn short of the bound whose learning deadlines cannot be read is not given back: its claim lapses, each one more lost runner, until the guard ends it", async (t) => {
  const clock = fakeClock();
  const { server, loops, events, short } = await lostOneAfterAnother(t, ["runner-a", "runner-b"], {}, { clock }, deadlinesUnread);
  const unread = () => events.filter((event) => event.type === "error" && event.step === "learning deadline").length;
  // runner-a's crash, then runner-b's own two claims: each read fails, and each claim runs out unrenewed.
  for (let n = 1; n < MAX_LOST_RUNNERS; n++) {
    await until(() => unread() === n, `runner-b's claim ${n} failed its read`);
    clock.advance(short.leaseMs + 1);
  }
  await until(() => events.some((event) => event.type === "lost-too-often"), "the guard ended the turn");
  const row = await failedRun(server);
  assert.equal(events.filter((event) => event.type === "handed-back").length, 0, "nothing given back: a release would start the turn anew");
  assert.equal(row.summary, lostTooOftenWords(3), "runner-b's own lapsed claims counted on");
  assert.equal(loops.claims.length, 1, "runner-b started no loop");
});

/** `store` on which every run is a learning child past its deadline (runs.learningDeadlines) and no command is written
 *  (command): every other call as is. */
const overdueCancelRefused = (store) => {
  const bound = (target, key) => {
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const runs = new Proxy(store.runs, {
    get: (target, key) => (key === "learningDeadlines" ? async (runIds) => new Map(runIds.map((runId) => [runId, 0])) : bound(target, key)),
  });
  return new Proxy(store, {
    get: (target, key) => (key === "runs" ? runs : key === "command" ? async () => { throw new Error("the cancel was not written"); } : bound(target, key)),
  });
};

test("a turn at its third lost runner, past its learning deadline, whose cancel is not written still ends failed: the claim is not given back", async (t) => {
  const { server, loops, events } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, { clock: fakeClock() }, overdueCancelRefused);
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3));
  assert.equal(loops.claims.length, 3, "runner-d started no loop");
  assert.ok(events.some((event) => event.type === "learning-deadline"), "its deadline was seen");
  assert.equal(events.filter((event) => event.type === "handed-back").length, 0);
});

test("a batch whose lost runners take longer than a lease to read keeps its claims: renewed while they wait, the turn ends at its third lost runner", async (t) => {
  const lease = leaseTicks(t, RUN);
  const read = pauseAt(t, "runner-d started its batch read");
  const slow = lostReadsBy(async (target, runIds) => {
    await read.wait();
    return target.forRuns(runIds);
  });
  const { server, loops, runners, short } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c", "runner-d"], {}, lease.options, (store) => slow(lease.watch(store)), 1);
  await read.during(async () => {
    // A runner that would take the run over the moment runner-d's claim ran out: it never gets the chance.
    runnerOn(t, runners[4], loops, "runner-e", short);
    await lease.advance(12);
  });
  const row = await failedRun(server);
  assert.equal(row.summary, lostTooOftenWords(3), "ended by runner-d, its claim never lost");
  assert.equal(loops.claims.length, 3);
});

/** `store` with no lease clock of its own (Store.leaseClock): a claim's deadline is reckoned from when its claim or renew
 *  was sent, as on a store whose leases are stamped on the database's clock. */
const databaseClock = (store) => new Proxy(store, { get: (target, key) => (key === "leaseClock" ? undefined : Reflect.get(target, key)) });

for (const [clocked, wrap] of [["the store's lease clock", (store) => store], ["the database's clock", databaseClock]]) {
test(`a claim renewed while its batch was read starts its loop on the renewed lease: a read longer than a lease loses nothing (${clocked})`, async (t) => {
  // runner-c's read of the batch's lost runners takes a lease and a half (400 ms each): the claim it starts on was renewed
  // meanwhile, and its deadline is reckoned from that renew, not from the claim's send (which it is past, by less than the
  // late margin: on the claim's own lease the deadline would fire on time and lose it).
  const lease = leaseTicks(t, RUN);
  const batch = pauseAt(t, "runner-c started its batch read");
  const read = lostReadsBy(async (target, runIds) => {
    await batch.wait();
    return target.forRuns(runIds);
  });
  const slow = (store) => wrap(read(lease.watch(store)));
  const { server, loops, events, runners, short } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c"], {}, lease.options, slow, 1);
  await batch.during(() => lease.advance(6));
  // The booking commit holds the run row on Postgres. Start ticking only once it has released it.
  await until(() => loops.state.booked === 3, "runner-c booked its requests");
  // A runner that would take the run over the moment runner-c's claim was lost: it never gets the chance.
  runnerOn(t, runners[3], loops, "runner-e", short);
  await lease.advance(20);
  assert.deepEqual(events.filter((event) => event.type === "claim-lost"), [], "runner-c's claim was never lost");
  assert.equal(loops.claims.length, 3, "runner-e took nothing over");
  const row = await server.runs.get(RUN);
  assert.deepEqual([row.state, row.runner], ["running", "runner-c"]);
});
}

test("a claim whose renew was refused while its batch was read starts no loop and is not released: the run goes on elsewhere", async (t) => {
  // While runner-b reads the batch's lost runners, every renew it sends is refused (Fenced), as when the run is no longer
  // its claim's: the store's lease is left to run out, and the spare runner-e takes the run over.
  let reading = false;
  const refused = (store) => {
    const read = lostReadsBy(async (target, runIds) => {
      reading = true;
      await new Promise((resolve) => setTimeout(resolve, 600));
      reading = false;
      return target.forRuns(runIds);
    })(store);
    return new Proxy(read, {
      get: (target, key) => {
        if (key !== "renewMany") return Reflect.get(target, key);
        const renew = Reflect.get(target, key).bind(target);
        return async (claims, options) => (reading ? claims.map((claim) => new Fenced(claim.runId, claim.epoch)) : renew(claims, options));
      },
    });
  };
  const { loops, events, runners, short, lastRunner } = await lostOneAfterAnother(t, ["runner-a", "runner-b"], {}, {}, refused, 1);
  await until(() => events.some((event) => event.type === "error" && event.message === "claim lost before its loop started"), "runner-b gave the claim up");
  assert.equal(loops.claims.length, 1, "runner-b started no loop");
  assert.equal(events.filter((event) => event.type === "handed-back").length, 0, "nor released the run");
  // runner-b goes: left up, it could claim the lapsed run again first, each such claim one more lost runner, until the
  // guard ends the run before runner-e ever claims it.
  lastRunner.kill();
  runnerOn(t, runners[2], loops, "runner-e", short);
  await until(() => loops.claims.length === 2, "runner-e took the run over once the lease ran out");
  assert.equal(loops.claims[1].runner, "runner-e");
});

test("a turn that lost its runner twice is resumed by the third: the guard counts lost runners, not claims", async (t) => {
  const { server, loops } = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c"]);
  // runner-c's claim and first booking can take several seconds on a loaded box: wait as long as a failed run is waited.
  await until(() => loops.claims.length === 3, "runner-c resumed the turn", 20_000);
  assert.equal((await server.runs.get(RUN)).state, "running");
});

test("maxLostRunners sets the bound: at 2, the third claim fails the run; at 0, nothing does", async (t) => {
  const two = await lostOneAfterAnother(t, ["runner-a", "runner-b", "runner-c"], { maxLostRunners: 2 });
  await failedRun(two.server);
  assert.equal(two.loops.claims.length, 2);
  const never = await lostOneAfterAnother(t, ["runner-e", "runner-f", "runner-g", "runner-h"], { maxLostRunners: 0 });
  await until(() => never.loops.claims.length === 4, "runner-h resumed the turn after three lost runners");
  assert.equal((await never.server.runs.get(RUN)).state, "running");
});

test("runs a deploy hands back (drain) are resumed however often: only lost runners count", async (t) => {
  const { server, runners } = await stores({ runners: 5 });
  await queue(server, RUN);
  const loops = bookingLoops([{ usd: [0.01], unfinished: true }, { usd: [0.01], unfinished: true }, { usd: [0.01], unfinished: true }, { usd: [0.01], unfinished: true }, { usd: [0.01], end: true }]);
  for (let i = 0; i < 4; i++) {
    const runner = runnerOn(t, runners[i], loops, `runner-${i}`, { drainMs: 50 });
    await until(() => loops.state.booked === i + 1, `claim ${i + 1} booked`);
    await runner.close();
  }
  runnerOn(t, runners[4], loops, "runner-4");
  await rested(server);
  assert.equal(loops.claims.length, 5);
});

// A death's hand-back (LoopEnd `died`: run-child-host.ts, its run's process died) is said on its claim's attempt in the
// release's own write (run_attempts.died), and each claim counts the run's (Claim.deaths) in its own transaction: so the
// count follows the run from runner to runner, and a release whose claim was fenced writes nothing of it.
test("a death's hand-back is counted on the run's attempts: each claim reads the run's deaths so far on any runner, and a fenced release counts none", async (t) => {
  const { server, runners: [a, b] } = await stores({ runners: 2 });
  await queue(server, RUN);
  const seen = [];
  // Each claim notes the deaths its claim read, then ends as a run whose process died does (interrupted, died), but the
  // fourth, which ends the run.
  const createLoop = (deps) => ({
    async start(claim) {
      seen.push({ runner: claim.runner, deaths: claim.deaths });
      if (seen.length < 4) return { state: "interrupted", died: seen.length === 2 ? "oom-kill" : "signal" };
      const journal = deps.journal(claim);
      const id = await journal.mintId();
      journal.stage({ run: { state: "ended" }, effect: id });
      await commitWrites(journal, [{ type: "entry", value: { id, conversationId: ROOT, kind: "message" } }], BACKGROUND_CONTEXT);
      return { state: "ended" };
    },
    async command() {
      return { taken: true };
    },
    async stop() {},
  });
  // Runner a takes the first claim, then closes inside the hand-back's backoff (so it never claims the run again); runner
  // b (a new runner: no memory of the run) takes every claim after it.
  const first = runnerOn(t, a, { createLoop }, "runner-a", { interruptBackoffMs: 3_000 });
  await until(async () => (await server.runAttempts.forRun(RUN)).some((row) => row.cut === "retry"), "runner a handed the run back");
  await first.close();
  const second = runnerOn(t, b, { createLoop }, "runner-b", { interruptBackoffMs: 10 });
  await rested(server);
  await second.close();
  assert.deepEqual(seen.map((claim) => [claim.runner, claim.deaths]), [["runner-a", 0], ["runner-b", 1], ["runner-b", 2], ["runner-b", 3]], "each claim counts every death before it, on either runner");
  const rows = (await server.runAttempts.forRun(RUN)).sort((x, y) => x.epoch - y.epoch);
  assert.deepEqual(rows.map((row) => [row.cut, row.cause]), [["retry", null], ["retry", "retry"], ["retry", "retry"], [null, "retry"]]);

  // A claim another runner took over once its lease ran out (its epoch moved on) releases with a death: Fenced, and
  // nothing of it counts for the run's next claim.
  await queue(server, "run-2");
  const [stale] = await a.runs.claimMany("runner-x", 1, { leaseMs: 1 });
  assert.equal(stale?.runId, "run-2");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const [taker] = await b.runs.claimMany("runner-y", 1, { leaseMs: 60_000 });
  assert.equal(taker?.runId, "run-2", "the lapsed claim's run taken over");
  await assert.rejects(a.release(stale, { cut: "retry", died: "signal" }), (error) => error instanceof Fenced);
  await b.release(taker, {});
  const [next] = await a.runs.claimMany("runner-x", 1, { leaseMs: 60_000 });
  assert.equal(next?.deaths, 0, "the fenced release counted no death");
  await a.release(next, {});
});

// A store fault's hand-back (runner.ts storeFaulted) is said on its claim's attempt in the release's own write
// (run_attempts.fault), and each claim counts its turn's (Claim.storeFaults) in the statement that counts its deaths:
// separate causes, separate counts; a death given with it is the cause; a fenced release counts none; a new turn starts
// at none.
test("a store fault's hand-back is counted on the run's attempts, per turn, apart from its deaths: a death given with it wins, and a fenced release counts none", async (t) => {
  const { server, runners: [a, b] } = await stores({ runners: 2 });
  await queue(server, RUN);
  const claimed = async (store, runner) => {
    const [claim] = await store.runs.claimMany(runner, 1, { leaseMs: 60_000 });
    assert.equal(claim?.runId, RUN);
    return claim;
  };
  const counts = [];
  let claim = await claimed(a, "runner-a");
  counts.push([claim.turn, claim.deaths, claim.storeFaults]);
  await a.release(claim, { cut: "retry", fault: "store" });
  claim = await claimed(b, "runner-b");
  counts.push([claim.turn, claim.deaths, claim.storeFaults]);
  await b.release(claim, { cut: "retry", died: "signal" });
  claim = await claimed(a, "runner-a");
  counts.push([claim.turn, claim.deaths, claim.storeFaults]);
  // One hand-back carries one cause: a death given with a fault is the death.
  await a.release(claim, { cut: "retry", died: "crash", fault: "store" });
  claim = await claimed(b, "runner-b");
  counts.push([claim.turn, claim.deaths, claim.storeFaults]);
  await b.release(claim, { cut: "retry", fault: "store" });
  claim = await claimed(a, "runner-a");
  counts.push([claim.turn, claim.deaths, claim.storeFaults]);
  assert.deepEqual(counts, [[1, 0, 0], [1, 0, 1], [1, 1, 1], [1, 2, 1], [1, 2, 2]], "each claim counts the turn's deaths and store faults before it, on either runner, apart");
  // Released with nothing cut (the turn ended: a park, a person's next message), the next claim starts a turn at none.
  await a.release(claim, {});
  claim = await claimed(b, "runner-b");
  assert.deepEqual([claim.turn, claim.deaths, claim.storeFaults], [2, 0, 0], "a new turn starts at none");
  await b.release(claim, { state: "parked" });

  // A claim another runner took over once its lease ran out releases with a fault: Fenced, and nothing of it counts.
  await queue(server, "run-2");
  const [stale] = await a.runs.claimMany("runner-x", 1, { leaseMs: 1 });
  assert.equal(stale?.runId, "run-2");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const [taker] = await b.runs.claimMany("runner-y", 1, { leaseMs: 60_000 });
  assert.equal(taker?.runId, "run-2", "the lapsed claim's run taken over");
  await assert.rejects(a.release(stale, { cut: "retry", fault: "store" }), (error) => error instanceof Fenced);
  await b.release(taker, { cut: "retry" });
  const [next] = await a.runs.claimMany("runner-x", 1, { leaseMs: 60_000 });
  assert.equal(next?.storeFaults, 0, "the fenced release counted no store fault");
  await a.release(next, {});
});

// A Session that closed itself (runner.ts selfClosed) is handed back cut retry with neither a death nor a store fault, and
// each claim counts its turn's such hand-backs (Claim.selfCloses) in the statement that counts its deaths and store
// faults: no column of its own, no second read. A drain (a deploy, a busy runner's give-back) is no close; a new turn
// starts at none; a fenced release counts none.
test("a self-closed Session's hand-back is counted on the run's attempts, per turn, apart from deaths and store faults: a drain counts none, nor a fenced release", async (t) => {
  const { server, runners: [a, b] } = await stores({ runners: 2 });
  await queue(server, RUN);
  const claimed = async (store, runner) => {
    const [claim] = await store.runs.claimMany(runner, 1, { leaseMs: 60_000 });
    assert.equal(claim?.runId, RUN);
    return claim;
  };
  const counts = [];
  let claim = await claimed(a, "runner-a");
  counts.push([claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]);
  await a.release(claim, { cut: "retry" });
  claim = await claimed(b, "runner-b");
  counts.push([claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]);
  await b.release(claim, { cut: "retry", died: "signal" });
  claim = await claimed(a, "runner-a");
  counts.push([claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]);
  await a.release(claim, { cut: "retry", fault: "store" });
  claim = await claimed(b, "runner-b");
  counts.push([claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]);
  await b.release(claim, { cut: "drain" });
  claim = await claimed(a, "runner-a");
  counts.push([claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]);
  await a.release(claim, { cut: "retry" });
  claim = await claimed(b, "runner-b");
  counts.push([claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]);
  assert.deepEqual(counts, [[1, 0, 0, 0], [1, 0, 0, 1], [1, 1, 0, 1], [1, 1, 1, 1], [1, 1, 1, 1], [1, 1, 1, 2]], "each claim counts the turn's closes before it, on either runner, apart from its deaths and store faults");
  // Released with nothing cut (the turn ended), the next claim starts a turn at none.
  await b.release(claim, {});
  claim = await claimed(a, "runner-a");
  assert.deepEqual([claim.turn, claim.selfCloses], [2, 0], "a new turn starts at none");
  await a.release(claim, { state: "parked" });

  // A claim another runner took over once its lease ran out releases cut retry: Fenced, and nothing of it counts.
  await queue(server, "run-2");
  const [stale] = await a.runs.claimMany("runner-x", 1, { leaseMs: 1 });
  assert.equal(stale?.runId, "run-2");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const [taker] = await b.runs.claimMany("runner-y", 1, { leaseMs: 60_000 });
  assert.equal(taker?.runId, "run-2", "the lapsed claim's run taken over");
  await assert.rejects(a.release(stale, { cut: "retry" }), (error) => error instanceof Fenced);
  await b.release(taker, { cut: "drain" });
  const [next] = await a.runs.claimMany("runner-x", 1, { leaseMs: 60_000 });
  assert.deepEqual([next?.runId, next?.selfCloses], ["run-2", 0], "the fenced release counted no close");
  await a.release(next, {});
});

test("lostInARow counts the claims, ending with the claim's own, that took its turn over from a lost runner (crash or lease_lapse)", () => {
  const row = (epoch, turn, cause) => ({ runId: RUN, epoch, turn, attempt: 1, cause, cut: null, runner: "r", from: "running", journalFrom: 1, claimedAt: 0 });
  const rows = [row(1, 1, null), row(2, 1, "crash"), row(3, 1, "lease_lapse"), row(4, 1, "crash")];
  assert.equal(lostInARow(rows, { epoch: 4, turn: 1 }), 3);
  assert.equal(lostInARow([...rows].reverse(), { epoch: 4, turn: 1 }), 3, "by epoch, whatever the read's order");
  assert.equal(lostInARow(rows, { epoch: 3, turn: 1 }), 2, "rows after the claim's own are not its");
  assert.equal(lostInARow([row(1, 1, null), row(2, 1, "crash"), row(3, 1, "drain"), row(4, 1, "crash")], { epoch: 4, turn: 1 }), 1, "a drain ends the count");
  assert.equal(lostInARow([row(1, 1, null), row(2, 1, "crash"), row(3, 1, "retry"), row(4, 1, "crash")], { epoch: 4, turn: 1 }), 1, "a retry ends the count");
  assert.equal(lostInARow([row(1, 1, "crash"), row(2, 1, "crash"), row(3, 2, "crash")], { epoch: 3, turn: 2 }), 1, "another turn's losses are not this turn's");
  assert.equal(lostInARow(rows, { epoch: 4, turn: undefined }), 0, "a claim with no turn (a store keeping no rows)");
  assert.equal(lostInARow(rows.slice(0, 3), { epoch: 4, turn: 1 }), 0, "a claim with no row of its own");
  assert.equal(lostInARow([], { epoch: 1, turn: 1 }), 0);
});

// A claim given back before its loop starts (here: a claim gate that closed between its two asks) keeps its turn's deaths:
// released cut drain when it carries any, so the next claim works the same turn and counts them, never a new turn at none.
test("a claim given back before its loop starts keeps its turn's deaths: the next claim works the same turn and counts them", async (t) => {
  const { server, runners: [a] } = await stores({ runners: 1 });
  await queue(server, RUN);
  // Two deaths' hand-backs in the run's first turn, as two runners' child hosts write them.
  for (const runner of ["runner-x", "runner-y"]) {
    const [claim] = await a.runs.claimMany(runner, 1, { leaseMs: 60_000 });
    assert.equal(claim?.runId, RUN);
    await a.release(claim, { cut: "retry", died: "signal" });
  }
  const started = [];
  const createLoop = () => ({
    async start(claim) {
      started.push(claim);
      return { state: "interrupted" };
    },
    async command() {
      return { taken: true };
    },
    async stop() {},
  });
  // Open at the poll's ask, closed at the fresh ask before any loop starts: the batch is given back.
  const asked = [];
  const gated = runnerOn(t, a, { createLoop }, "runner-gated", { claimGate: async (fresh) => (asked.push(fresh), fresh ? "closed for a test" : undefined) });
  await until(() => asked.includes(true), "the gate asked fresh after a claim");
  await gated.close();
  assert.deepEqual(started, [], "no loop started on the given-back claim");
  const [next] = await a.runs.claimMany("runner-z", 1, { leaseMs: 60_000 });
  assert.equal(next?.runId, RUN);
  assert.deepEqual([next.turn, next.deaths], [1, 2], "the same turn, its two deaths counted");
  const rows = (await server.runAttempts.forRun(RUN)).sort((x, y) => x.epoch - y.epoch);
  assert.deepEqual(rows.map((row) => [row.runner, row.turn, row.cut]), [["runner-x", 1, "retry"], ["runner-y", 1, "retry"], ["runner-gated", 1, "drain"], ["runner-z", 1, null]]);
  await a.release(next, {});
});

test("a claim given back before its loop starts keeps its turn's store faults too: the next claim works the same turn and counts them", async (t) => {
  const { server, runners: [a] } = await stores({ runners: 1 });
  await queue(server, RUN);
  const [first] = await a.runs.claimMany("runner-x", 1, { leaseMs: 60_000 });
  assert.equal(first?.runId, RUN);
  await a.release(first, { cut: "retry", fault: "store" });
  const asked = [];
  const createLoop = () => ({ start: async () => ({ state: "interrupted" }), command: async () => ({ taken: true }), stop: async () => {} });
  const gated = runnerOn(t, a, { createLoop }, "runner-gated", { claimGate: async (fresh) => (asked.push(fresh), fresh ? "closed for a test" : undefined) });
  await until(() => asked.includes(true), "the gate asked fresh after a claim");
  await gated.close();
  const [next] = await a.runs.claimMany("runner-z", 1, { leaseMs: 60_000 });
  const rows = (await server.runAttempts.forRun(RUN)).sort((x, y) => x.epoch - y.epoch);
  assert.deepEqual([next?.runId, next?.turn, next?.storeFaults], [RUN, 1, 1], `the same turn, its store fault counted: ${JSON.stringify(rows)}`);
  await a.release(next, {});
});

test("a claim given back before its loop starts keeps its turn's self-closes too: the next claim works the same turn and counts them", async (t) => {
  const { server, runners: [a] } = await stores({ runners: 1 });
  await queue(server, RUN);
  const [first] = await a.runs.claimMany("runner-x", 1, { leaseMs: 60_000 });
  assert.equal(first?.runId, RUN);
  await a.release(first, { cut: "retry" });
  const asked = [];
  const createLoop = () => ({ start: async () => ({ state: "interrupted" }), command: async () => ({ taken: true }), stop: async () => {} });
  const gated = runnerOn(t, a, { createLoop }, "runner-gated", { claimGate: async (fresh) => (asked.push(fresh), fresh ? "closed for a test" : undefined) });
  await until(() => asked.includes(true), "the gate asked fresh after a claim");
  await gated.close();
  const [next] = await a.runs.claimMany("runner-z", 1, { leaseMs: 60_000 });
  const rows = (await server.runAttempts.forRun(RUN)).sort((x, y) => x.epoch - y.epoch);
  assert.deepEqual([next?.runId, next?.turn, next?.selfCloses], [RUN, 1, 1], `the same turn, its close counted: ${JSON.stringify(rows)}`);
  await a.release(next, {});
});

const shortClose = { leaseMs: 600, renewEveryMs: 100, stopMarginMs: 150, cleanupMs: 50, releaseMarginMs: 50, drainMs: 10 };

// The loop is still in a command at the end of the stop window. Its process never gets to release.
async function closeInCommand(t, store, loops, i, clock) {
  let killed = false;
  const runner = runnerOn(t, store, loops, `runner-${i}`, {
    ...shortClose,
    createLoop: deps => ({ ...loops.createLoop(deps), async stop() {}, killNow() { killed = true; } }),
  });
  await until(() => loops.state.booked === i + 1, "the command started");
  await runner.close();
  assert.equal(killed, true);
  assert.equal((await store.runs.get(RUN)).runner, runner.name);
  runOut(clock);
}

test("three closes in a command without a release still let the fourth claim finish the turn", async t => {
  const { server, runners, clock } = await stores({ runners: 4 });
  await queue(server, RUN);
  const loops = bookingLoops([{ usd: [] }, { usd: [] }, { usd: [] }, { usd: [], end: true }]);
  for (let i = 0; i < 3; i++) await closeInCommand(t, runners[i], loops, i, clock);
  runnerOn(t, runners[3], loops, "runner-3");
  const row = await until(async () => {
    const run = await server.runs.get(RUN);
    return run.state !== "running" && run;
  }, "the fourth claim finished");
  assert.equal(row.state, "ended", row.summary);
  assert.deepEqual(loops.claims.map(c => [c.turn, c.attempt]), [[1, 1], [1, 2], [1, 3], [1, 4]]);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => [a.cause, a.cut]),
    [[null, "drain"], ["drain", "drain"], ["drain", "drain"], ["drain", null]]);
});

test("two takeovers after closes without releases book each answered request once", async t => {
  const { journalEntries } = await import("../dist/runner/journal-reader.js");
  const { runCostOf } = await import("../dist/runner/metrics.js");
  const { server, runners, clock } = await stores({ runners: 3 });
  await queue(server, RUN);
  const loops = bookingLoops([{ usd: [0.01] }, { usd: [0.02, 0.04] }, { usd: [0.08], end: true }]);
  for (let i = 0; i < 2; i++) await closeInCommand(t, runners[i], loops, i, clock);
  runnerOn(t, runners[2], loops, "runner-2");
  await rested(server);
  const usage = await runUsageOverStore(server, RUN);
  const cost = runCostOf(await journalEntries(server.readJournal(RUN), BACKGROUND_CONTEXT));
  assert.deepEqual(usage.lines.map(l => [l.attempt, l.requests, l.billable, micro(l.usd)]),
    [[1, 1, true, 10000], [2, 2, true, 60000], [3, 1, true, 80000]]);
  assert.deepEqual([cost.requests, micro(cost.usd), micro(usage.total.usd), usage.infra_usd], [4, 150000, 150000, 0]);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => a.cause), [null, "drain", "drain"]);
});

test("a runner killed during its drain still counts as a crash", async t => {
  const { server, runners: [a], clock } = await stores();
  await queue(server, RUN);
  const loops = bookingLoops([{ usd: [] }]);
  const first = runnerOn(t, a, loops, "runner-a", { drainMs: 50 });
  await until(() => loops.state.booked === 1, "turn started");
  const closing = first.close();
  first.kill();
  await closing;
  runOut(clock);
  const next = await server.claim(RUN, "runner-b");
  const rows = await server.runAttempts.forRun(RUN);
  assert.deepEqual([rows[0].cut, rows[1].cause, lostInARow(rows, next)], [null, "crash", 1]);
});

for (const failure of ["refused", "unanswered"]) {
  test(`the drain writes once before the stop read and the loops stop even when the write is ${failure}`, async t => {
    const { server, runners: [a] } = await stores();
    for (const id of [RUN, "run-2"]) await queue(server, id);
    const order = [];
    const batches = [];
    const events = [];
    a.runAttempts.drained = async claims => {
      order.push("write");
      batches.push(claims.map(c => [c.runId, c.epoch]).sort());
      if (failure === "refused") throw new Error("drain write failed");
      await new Promise(() => {});
    };
    const read = a.commandsOf.bind(a);
    a.commandsOf = (...args) => {
      if (order.includes("drained")) order.push("read");
      return read(...args);
    };
    const loops = { createLoop() {
      const end = Promise.withResolvers();
      return {
        start: () => end.promise,
        async command() { return { taken: true }; },
        async stop() { order.push("stop"); end.resolve({ state: "interrupted" }); },
      };
    } };
    const runner = runnerOn(t, a, loops, "runner-a", { ...shortClose, loops: 2, onEvent(event) {
      events.push(event);
      if (event.type === "drained") order.push("drained");
    } });
    await until(() => runner.held().length === 2, "both runs claimed");
    const held = runner.held().map(c => [c.runId, c.epoch]).sort();
    await within(runner.close(), "the close's one window", 1500);
    assert.deepEqual(batches, [held]);
    assert.deepEqual(order, ["drained", "write", "read", "stop", "stop"]);
    if (failure === "refused") assert.ok(events.some(e => e.type === "error" && e.message.includes("drain write failed")));
    for (const [id] of held) assert.deepEqual((await server.runAttempts.forRun(id)).map(a => a.cut), ["drain"]);
  });
}

test("a late drain corrects only its own takeover and leaves a real lapse alone", async () => {
  const { server, runners: [a], clock } = await stores();
  await queue(server, RUN);
  const one = await a.claim(RUN, "runner-a");
  runOut(clock);
  const two = await server.claim(RUN, "runner-b");
  runOut(clock);
  await server.claim(RUN, "runner-c");
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => a.cause), [null, "crash", "crash"]);
  await a.runAttempts.drained([one]);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => a.cause), [null, "drain", "crash"]);
  await server.runAttempts.lapsed(RUN, two.epoch);
  await a.runAttempts.drained([one, two]);
  await assert.rejects(a.release(one, { cut: "retry", died: "signal" }), Fenced);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => [a.cause, a.cut]),
    [[null, "drain"], ["drain", "lease_lapse"], ["lease_lapse", null]]);
});

test("a release after the drain records its own cut and the next claim counts the death or store fault", async () => {
  const { server, runners: [a] } = await stores();
  await queue(server, RUN);
  let claim = await a.claim(RUN, "runner-a");
  for (const [release, deaths, faults] of [[{ cut: "drain" }, 0, 0], [{ cut: "retry", died: "signal" }, 1, 0], [{ cut: "retry", fault: "store" }, 1, 1]]) {
    await a.runAttempts.drained([claim]);
    await a.release(claim, release);
    await a.runAttempts.drained([claim]);
    claim = await a.claim(RUN, "runner-b");
    assert.deepEqual([claim.deaths, claim.storeFaults, claim.selfCloses], [deaths, faults, 0]);
  }
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => [a.cause, a.cut]),
    [[null, "drain"], ["drain", "retry"], ["retry", "retry"], ["retry", null]]);
});

test("a turn ending on either side of the drain write leaves no cut for a follow-up, park or uncut release", async () => {
  const { server, runners: [a] } = await stores();
  await queue(server, RUN);
  let claim = await a.claim(RUN, "runner-a");
  for (const end of ["ended", "parked", "uncut"]) {
    for (const early of [true, false]) {
      let message;
      if (early) await a.runAttempts.drained([claim]);
      if (end === "ended") {
        await a.runs.update(claim, { state: "ended" });
        message = await server.runs.reopen(RUN, { kind: "steer", body: { text: "Continue." } });
      } else await a.release(claim, end === "parked" ? { state: "parked", wakeAt: 0 } : {});
      await a.runAttempts.drained([claim]);
      const next = await a.claim(RUN, "runner-b");
      if (message) await a.take(next, message.id);
      assert.deepEqual([next.turn, next.attempt], [claim.turn + 1, 1], end);
      await a.runAttempts.drained([claim]);
      assert.ok((await server.runAttempts.forRun(RUN)).every(a => a.cut === null && a.cause === null));
      claim = next;
    }
  }
});

test("a drain waits for a takeover still writing its attempt and corrects the crash it read", async () => {
  const { server, runners: [a], file, clock } = await stores();
  await queue(server, RUN);
  const claim = await a.claim(RUN, "runner-a");
  runOut(clock);
  const takeover = await heldTakeover(file, RUN);
  let finished = false;
  const marking = a.runAttempts.drained([claim]).then(() => { finished = true; });
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(finished, false);
  } finally {
    await takeover.insert(claim.epoch + 1);
    await takeover.commit();
  }
  await marking;
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => [a.cause, a.cut]),
    [[null, "drain"], ["drain", null]]);
});

test("a process death reported after the drain overrides its cut and counts on the next claim", async t => {
  const { server, runners: [a] } = await stores();
  await queue(server, RUN);
  const end = Promise.withResolvers();
  let started = false;
  const loops = { createLoop: () => ({
    start() { started = true; return end.promise; },
    async command() { return { taken: true }; },
    async stop() { end.resolve({ state: "interrupted", died: "oom-kill" }); },
  }) };
  const runner = runnerOn(t, a, loops, "runner-a");
  await until(() => started, "the process started");
  await runner.close();
  const next = await server.claim(RUN, "runner-b");
  assert.deepEqual([next.turn, next.attempt, next.deaths], [1, 2, 1]);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => [a.cause, a.cut]),
    [[null, "retry"], ["retry", null]]);
});

test("a committed park clears the drain even if the runner disappears before release", async () => {
  const { server, runners: [a], clock } = await stores();
  await queue(server, RUN);
  const claim = await a.claim(RUN, "runner-a");
  await a.runAttempts.drained([claim]);
  await a.runs.update(claim, { state: "parked" });
  await a.runAttempts.drained([claim]);
  runOut(clock);
  await server.command(RUN, { kind: "approve", body: { approval: "resume" } });
  const next = await server.claim(RUN, "runner-b");
  assert.deepEqual([next.from, next.turn, next.attempt], ["parked", 2, 1]);
  assert.deepEqual((await server.runAttempts.forRun(RUN)).map(a => [a.cause, a.cut]),
    [[null, null], [null, null]]);
});
