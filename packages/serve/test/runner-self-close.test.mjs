// A run whose harness Session closes itself (the loop ends interrupted on its own: no stop asked of it, no death of its
// process, no store fault seen) is handed back to resume from its journal RUN_SELF_CLOSE_RESUMES times a turn, counted
// in the store across every runner in the statement that counts the turn's deaths and store faults (Claim.selfCloses:
// the turn's claims released cut retry with neither a death nor a store fault). The turn's next close ends the run failed
// in words that say so. Before, such a run was handed back for ever, with a doubling backoff alone.
//
// A close after a store fault is the store fault's (runner-store-fault.test.mjs): its budget, its words. A death is its
// own (run-child-death.test.mjs). A claim handed back for a read with no room on its runner (ReadsBusy) is the runner's,
// cut drain, and counts as none of them. Runs on SQLite, and on Postgres with AGENTRUN_TEST_PG_URL.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { queue, release, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { RUN_DEATH_RESUMES, RUN_SELF_CLOSE_RESUMES, RUN_STORE_FAULT_RESUMES } = await import("../dist/runner/run-death.js");
const { ReadsBusy } = await import("../dist/runner/big-reads.js");
const { StoreDeadline, Unanswered } = await import("../dist/store/index.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { journalEntries } = await import("../dist/runner/journal-reader.js");

/** The words a run ends in when its harness session closed itself `closes` times in its turn. */
const closedWords = (closes) => `the run's harness session closed itself ${closes} times in this turn, with no stop asked of it and no store fault seen. It was resumed from its journal after each of the first ${RUN_SELF_CLOSE_RESUMES}, so the runner ends it here rather than try it again on any runner.`;

/** `inner` (a runner's store) whose journals' commits throw a StoreDeadline while `failing.now` is set. */
function faultyStore(inner, failing) {
  const journal = (claim) => new Proxy(inner.journal(claim), {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key !== "commit") return typeof value === "function" ? value.bind(target) : value;
      return async (...args) => {
        if (failing.now) throw new StoreDeadline(8_000);
        return value.apply(target, args);
      };
    },
  });
  return new Proxy(inner, {
    get(target, key) {
      if (key === "journal") return journal;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Loops that end each claim as `plan` says, by claim (the last step repeats): `close`, a commit that lands, then the
 *  loop ends interrupted on its own (its Session closed itself); `fault`, a commit the store fails with a deadline, then
 *  the same; `death`, its process died (LoopEnd `died`); `busy`, a read with no room (ReadsBusy); `unstarted`, handed
 *  back before its harness started for its host's own cause (LoopEnd `unstarted`: run-child-host.ts with no free slot);
 *  `end`, the run's end committed. `starts` keeps each claim. */
function plannedLoops(plan, failing) {
  const starts = [];
  return {
    starts,
    createLoop: (deps) => ({
      async start(claim) {
        starts.push(claim);
        const step = plan[Math.min(starts.length, plan.length) - 1];
        if (step === "death") return { state: "interrupted", died: "signal" };
        if (step === "busy") throw new ReadsBusy("a read of 1 bytes found no room");
        if (step === "unstarted") return { state: "interrupted", unstarted: true };
        const journal = deps.journal(claim);
        const id = await journal.mintId();
        if (step === "end") journal.stage({ run: { state: "ended" }, effect: id });
        failing.now = step === "fault";
        const committed = await commitWrites(journal, [{ type: "entry", value: { id, conversationId: 1, kind: "message" } }], BACKGROUND_CONTEXT).then(() => true, () => false);
        failing.now = false;
        return committed && step === "end" ? { state: "ended" } : { state: "interrupted" };
      },
      async command() {
        return { taken: true };
      },
      async stop() {},
    }),
  };
}

/** One run on loops that follow `plan`: its row once it ended or failed, its claims, its attempts and the runner's
 *  hand-backs. `seedCloses`: self-closes' hand-backs written in the run's turn before the runner starts, as other
 *  runners' releases. `claimUnanswered`: the runner's first claims of the run land and are then answered Unanswered. */
async function runPlan(t, plan, { seedCloses = 0, claimUnanswered = 0, harness } = {}) {
  const s = await stores();
  const failing = { now: false };
  const loops = plannedLoops(plan, failing);
  const events = [];
  // On another harness's agent when one is named (the default agent's revision names none: pi).
  if (harness) {
    await s.server.agents.create({ id: `agent-${harness}`, name: harness }, { id: `rev-${harness}`, kind: "agentic", body: { instructions: "Answer.", harness } });
    await s.server.runs.create({ id: "run-1", agentId: `agent-${harness}`, revisionId: `rev-${harness}` });
  } else await queue(s.server, "run-1");
  for (let i = 0; i < seedCloses; i++) {
    const [claim] = await s.runners[0].runs.claimMany(`runner-seed-${i}`, 1, { leaseMs: 60_000 });
    await s.runners[0].release(claim, { cut: "retry" });
  }
  const faulty = faultyStore(s.runners[0], failing);
  let unanswered = claimUnanswered;
  const store = new Proxy(faulty, {
    get(target, key) {
      if (key !== "runs") return Reflect.get(target, key, target);
      const runs = target.runs;
      return {
        ...runs,
        async claimMany(...args) {
          const claims = await runs.claimMany(...args);
          if (claims.length && unanswered-- > 0) throw new Unanswered("its commit", 8_000);
          return claims;
        },
      };
    },
  });
  const runner = startRunner({ store, createLoop: loops.createLoop, name: "r1", pollMs: 20, commandPollMs: 30, leaseMs: 60_000, renewEveryMs: 20_000, stopMarginMs: 5_000, interruptBackoffMs: 10, unknownBackoffMs: 10, onEvent: (event) => events.push(event) });
  t.after(async () => {
    await runner.close();
    await release(s);
  });
  const row = await until(async () => {
    const now = await s.server.runs.get("run-1");
    return ["ended", "failed"].includes(now.state) && now.runner === null && now;
  }, "the run's end", 30_000);
  return {
    row,
    claims: loops.starts.map((claim) => [claim.turn, claim.deaths, claim.storeFaults, claim.selfCloses]),
    cuts: (await s.server.runAttempts.forRun("run-1")).sort((x, y) => x.epoch - y.epoch).map((attempt) => attempt.cut),
    handedBack: events.filter((event) => event.type === "handed-back").length,
    said: events.filter((event) => event.type === "error" && event.step === "self close").map((event) => event.message),
    events,
    server: s.server,
  };
}

test("a Session that closed itself below the budget is handed back: the next claim counts the close and resumes the turn", { timeout: 60_000 }, async (t) => {
  const { row, claims, cuts, handedBack, said } = await runPlan(t, ["close", "end"]);
  assert.equal(row.state, "ended", row.summary);
  assert.equal(handedBack, 1);
  assert.deepEqual(claims, [[1, 0, 0, 0], [1, 0, 0, 1]], "the same turn, its close counted");
  assert.deepEqual(cuts, ["retry", null]);
  assert.deepEqual(said, [`handed back to resume from its journal (resume 1 of ${RUN_SELF_CLOSE_RESUMES} this turn): its harness session closed itself`]);
});

test("a Session that closes itself every time ends the run once the turn's budget is spent, in words that say so", { timeout: 60_000 }, async (t) => {
  const { row, claims, cuts, handedBack } = await runPlan(t, ["close"]);
  assert.equal(row.state, "failed");
  assert.equal(row.summary, closedWords(RUN_SELF_CLOSE_RESUMES + 1));
  assert.equal(handedBack, RUN_SELF_CLOSE_RESUMES);
  assert.deepEqual(claims.map((claim) => claim[3]), [...Array(RUN_SELF_CLOSE_RESUMES + 1).keys()]);
  assert.deepEqual(cuts, [...Array(RUN_SELF_CLOSE_RESUMES).fill("retry"), null]);
});

test("a Session that closes itself past its budget ends with a class, internal, kept on its end and served as its run_ended line says it, on pi and codex", { timeout: 90_000 }, async (t) => {
  for (const harness of [undefined, "codex"]) {
    const { row, events, server } = await runPlan(t, ["close"], { harness });
    assert.equal(row.state, "failed");
    assert.equal(row.summary, closedWords(RUN_SELF_CLOSE_RESUMES + 1));
    await until(() => events.some((event) => event.type === "ended"), "its end was said");
    assert.equal(events.find((event) => event.type === "ended").cause, "internal", harness ?? "pi");
    // Kept on its end, not only read back from its words (run-failure.ts errorOfRow reads them too): the journal's end
    // entry holds the class.
    const ends = (await journalEntries(server.readJournal("run-1"), BACKGROUND_CONTEXT)).filter((entry) => entry.kind === "agentrun.end");
    assert.deepEqual(ends.map((entry) => [entry.data.state, entry.data.cause]), [["failed", "internal"]], harness ?? "pi");
    const { error } = await viewOverStore(server, "run-1", { origin: "https://run.test", serverSecrets: () => [] });
    assert.deepEqual([error.code, error.message, error.details], ["run_failed", closedWords(RUN_SELF_CLOSE_RESUMES + 1), { reason: "internal" }], `${harness ?? "pi"}: ${JSON.stringify(error)}`);
  }
});

test("a Session that closes itself after a store fault every time follows the store fault's budget and words, never the close's", { timeout: 60_000 }, async (t) => {
  const { row, claims, handedBack } = await runPlan(t, ["fault"]);
  assert.equal(row.state, "failed");
  assert.match(row.summary, new RegExp(`^the store failed this run's step ${RUN_STORE_FAULT_RESUMES + 1} times in this turn`));
  assert.equal(handedBack, RUN_STORE_FAULT_RESUMES);
  assert.deepEqual(claims, [...Array(RUN_STORE_FAULT_RESUMES + 1).keys()].map((faults) => [1, 0, faults, 0]), "every hand-back a store fault's, no close counted");
});

test("deaths, store faults and closes in one turn are each counted apart, each against its own budget", { timeout: 60_000 }, async (t) => {
  assert.ok(RUN_DEATH_RESUMES >= 2 && RUN_STORE_FAULT_RESUMES >= 2 && RUN_SELF_CLOSE_RESUMES === 2, "the plan below spends the close budget alone");
  const { row, claims, cuts, handedBack } = await runPlan(t, ["fault", "close", "death", "fault", "close", "death", "close"]);
  assert.deepEqual(claims, [
    [1, 0, 0, 0],
    [1, 0, 1, 0],
    [1, 0, 1, 1],
    [1, 1, 1, 1],
    [1, 1, 2, 1],
    [1, 1, 2, 2],
    [1, 2, 2, 2],
  ], "each claim reads the turn's deaths, store faults and closes before it, apart");
  assert.equal(row.state, "failed");
  assert.equal(row.summary, closedWords(3), "the third close ends it, whatever came between");
  assert.equal(handedBack, 6);
  assert.deepEqual(cuts, ["retry", "retry", "retry", "retry", "retry", "retry", null]);
});

test("a claim handed back for a read with no room on its runner (ReadsBusy) is cut drain and counts as no close", { timeout: 60_000 }, async (t) => {
  const { row, claims, cuts } = await runPlan(t, ["busy", "close", "end"]);
  assert.equal(row.state, "ended", row.summary);
  assert.deepEqual(claims, [[1, 0, 0, 0], [1, 0, 0, 0], [1, 0, 0, 1]], "the busy claim's hand-back works the same turn and counts no close");
  assert.deepEqual(cuts, ["drain", "retry", null]);
});

test("a run its host handed back before its harness started (no free slot) is cut drain and counts as no close, however often", { timeout: 60_000 }, async (t) => {
  const unstarted = Array(RUN_SELF_CLOSE_RESUMES + 1).fill("unstarted");
  const { row, claims, cuts } = await runPlan(t, [...unstarted, "close", "end"]);
  assert.equal(row.state, "ended", row.summary);
  assert.deepEqual(claims.map((claim) => [claim[0], claim[3]]), [...unstarted.map(() => [1, 0]), [1, 0], [1, 1]], "the same turn throughout; only the Session's own close counted");
  assert.deepEqual(cuts, [...unstarted.map(() => "drain"), "retry", null]);
});

test("a claim answered Unanswered that had landed is given back keeping its turn: the turn's closes still count", { timeout: 60_000 }, async (t) => {
  const { row, claims, cuts } = await runPlan(t, ["close"], { seedCloses: 1, claimUnanswered: 1 });
  assert.equal(row.state, "failed");
  assert.equal(row.summary, closedWords(RUN_SELF_CLOSE_RESUMES + 1));
  assert.deepEqual(claims.map((claim) => [claim[0], claim[3]]), [[1, 1], [1, 2]], "the given-back claim kept the turn, so its close seeded before still counts");
  assert.deepEqual(cuts, ["retry", "drain", "retry", null], "the seeded close, the give-back, one close handed back, the close that ended it");
});
