// A runner claims by memory as well as by count (RunnerOptions.memory): each run weighs what a run of its harness
// reserves (a claude-agent run 288 MiB, a pi run 128), and the runner claims a waiting run only while the runs it holds
// and that run fit its budget. A run that does not fit waits queued, and so does every run behind it (oldest first, so a
// heavy run is never passed over for ever by light ones). A run heavier than the whole budget is claimed when the runner
// holds nothing, so it is never stuck. The budget and the weights are a test's: no memory is allocated. Each loop holds
// its turn until the test lets it end, and "nothing more is claimed" is read across the runner's own polls (onBeat).
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { startRunner } from "../dist/runner/runner.js";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 20 };
const ROOT = 1;
/** A test's weights: a run whose id says heavy weighs a claude-agent run's 288 MiB, any other a pi run's 128. */
const WEIGHT = (runId) => (runId.includes("heavy") ? 288 : 128);
const weigh = async (runIds) => new Map(runIds.map((id) => [id, WEIGHT(id)]));

/** Loops whose one turn is held until `finish(runId)`: then it commits its answer and ends. Tracks the MiB held at once. */
function heldTurns() {
  const loops = new Map();
  let heldMib = 0;
  let most = 0;
  const createLoop = (deps) => {
    let finishTurn;
    const answered = new Promise((resolve) => (finishTurn = resolve));
    let stopNow;
    const stopped = new Promise((resolve) => (stopNow = resolve));
    const loop = {
      claim: null,
      finishTurn: () => finishTurn(),
      async start(claim) {
        loop.claim = claim;
        loops.set(claim.runId, loop);
        heldMib += WEIGHT(claim.runId);
        most = Math.max(most, heldMib);
        try {
          const how = await Promise.race([answered.then(() => "answered"), stopped.then(() => "stop")]);
          if (how === "stop") return { state: "interrupted" };
          const journal = deps.journal(claim);
          const id = await journal.mintId();
          journal.stage({ run: { state: "ended" }, effect: id });
          await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: { id, conversationId: ROOT, kind: "message" } }], BACKGROUND_CONTEXT);
          return { state: "ended" };
        } finally {
          heldMib -= WEIGHT(claim.runId);
        }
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
  return { loops, createLoop, most: () => most };
}

async function memoryRunner(t, budgetMib, ids) {
  const { server, runners: [store] } = await stores();
  for (const id of ids) await queue(server, id);
  const turns = heldTurns();
  const events = [];
  let beats = 0;
  const runner = startRunner({ store: observed(store, recorder()), createLoop: turns.createLoop, name: "runner-a", loops: 10, memory: { budgetMib, weigh }, onEvent: (event) => events.push(event), onBeat: () => void beats++, ...TIMING });
  t.after(() => {
    for (const loop of turns.loops.values()) loop.finishTurn();
    return runner.close();
  });
  /** Three more beats of the runner: polls, each of which would claim a waiting run it had room for. */
  const polls = async () => {
    const seen = beats;
    await until(() => beats >= seen + 3, "three more runner beats");
  };
  const held = () => runner.held().map((claim) => claim.runId).sort();
  const state = async (id) => (await server.runs.get(id)).state;
  const released = (id) => until(() => events.some((event) => event.type === "released" && event.runId === id), `${id} released`);
  return { turns, polls, held, state, released };
}

test("a 400 MiB budget holds one claude-agent run: the next heavy run waits queued, and the light run behind it waits too, though it would fit", async (t) => {
  const { turns, polls, held, state, released } = await memoryRunner(t, 400, ["run-1-heavy", "run-2-heavy", "run-3-light"]);
  await until(() => turns.loops.has("run-1-heavy"), "the first heavy run claimed");
  await polls();
  assert.deepEqual(held(), ["run-1-heavy"], "288 held: a second 288 would pass the 400 budget, and the light run waits behind it");
  assert.equal(await state("run-2-heavy"), "queued");
  assert.equal(await state("run-3-light"), "queued");
  turns.loops.get("run-1-heavy").finishTurn();
  await released("run-1-heavy");
  await until(() => turns.loops.has("run-2-heavy"), "the second heavy run claimed once the first ended");
  await polls();
  assert.deepEqual(held(), ["run-2-heavy"], "288 + 128 = 416 is past 400: the light run still waits");
  assert.equal(await state("run-3-light"), "queued");
  turns.loops.get("run-2-heavy").finishTurn();
  await until(() => turns.loops.has("run-3-light"), "the light run claimed once the heavy one ended");
  turns.loops.get("run-3-light").finishTurn();
  await released("run-3-light");
  assert.ok(turns.most() <= 400, `never more than the budget held at once: ${turns.most()} MiB`);
});

test("light runs fill the budget by weight, not by count: 400 MiB holds three pi runs, and the fourth waits", async (t) => {
  const { turns, polls, held, state } = await memoryRunner(t, 400, ["run-1", "run-2", "run-3", "run-4"]);
  await until(() => turns.loops.size === 3, "three light runs claimed");
  await polls();
  assert.deepEqual(held(), ["run-1", "run-2", "run-3"], "3 x 128 = 384 fits; a fourth would be 512");
  assert.equal(await state("run-4"), "queued");
  turns.loops.get("run-1").finishTurn();
  await until(() => turns.loops.has("run-4"), "the fourth claimed once one ended");
  assert.ok(turns.most() <= 400, `never more than the budget held at once: ${turns.most()} MiB`);
});

test("a run heavier than the whole budget is claimed when the runner holds nothing, so it never waits for ever", async (t) => {
  const { turns, polls, held, state } = await memoryRunner(t, 200, ["run-1-heavy", "run-2"]);
  await until(() => turns.loops.has("run-1-heavy"), "the heavy run claimed alone");
  await polls();
  assert.deepEqual(held(), ["run-1-heavy"], "it runs alone: nothing is claimed beside it");
  assert.equal(await state("run-2"), "queued");
  turns.loops.get("run-1-heavy").finishTurn();
  await until(() => turns.loops.has("run-2"), "the next claimed once it ended");
});

test("the weights and the budget a runner claims by (memory-claim.ts): each run by the harness its launch names, of the host's memory less the server's", async () => {
  const { runnerMemory, claimMibOf } = await import("../dist/runner/memory-claim.js");
  const { server } = await stores();
  const launched = (id, harness) => server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: harness === undefined ? {} : { harness } });
  await launched("run-claude", "claude-agent");
  await launched("run-codex", "codex");
  await launched("run-opencode", "opencode");
  await launched("run-pi", "pi");
  await launched("run-default", undefined);
  await launched("run-learning", "learning");
  await queue(server, "run-no-launch");
  const MiB = 2 ** 20;
  const memory = runnerMemory(server, 2048 * MiB);
  assert.equal(memory.budgetMib, 2048 - 128, "a 2 GB host less the server's 128 MiB");
  const weights = await memory.weigh(["run-claude", "run-codex", "run-opencode", "run-pi", "run-default", "run-learning", "run-no-launch"]);
  assert.deepEqual(Object.fromEntries(weights), { "run-claude": 288, "run-codex": 256, "run-opencode": 704, "run-pi": 128, "run-default": 128, "run-learning": 128, "run-no-launch": 128 });
  assert.equal(claimMibOf("claude-agent"), 288);
  // A runner whose runs are each a process of their own weighs that process too (a learning run, which stays in the
  // runner's, aside): 8 MiB, so that each built-in's weight is at least 1.25 times what a run of it held under load with
  // its process's young generation capped (memory-claim.ts says how it was measured).
  const { RUN_PROCESS_MIB } = await import("../dist/runner/memory-claim.js");
  assert.equal(RUN_PROCESS_MIB, 8);
  const own = await runnerMemory(server, 2048 * MiB, {}, RUN_PROCESS_MIB).weigh(["run-claude", "run-codex", "run-pi", "run-learning", "run-no-launch"]);
  assert.deepEqual(Object.fromEntries(own), { "run-claude": 288 + 8, "run-codex": 256 + 8, "run-pi": 128 + 8, "run-learning": 128, "run-no-launch": 128 + 8 });
  // On a 2 GB host: 14 pi runs, 7 codex and 6 claude-agent at once, each at or below the most that completed when only
  // the host's 2 GB held them (16, 10 and 8), and each weight at least 1.25 x what a run held (108, 175 and 224 MiB).
  for (const [run, mib] of Object.entries({ "run-pi": 108, "run-codex": 175, "run-claude": 224 })) assert.ok(own.get(run) >= 1.25 * mib, `${run} weighs ${own.get(run)} MiB, under 1.25 x ${mib}`);
  assert.deepEqual([own.get("run-pi"), own.get("run-codex"), own.get("run-claude")].map((mib) => Math.floor(memory.budgetMib / mib)), [14, 7, 6]);
  // That is at the 4 MiB semi-space a run's process starts with. A runner that names a larger one
  // (AGENTRUN_RUN_SEMI_SPACE_MIB) weighs each process two semi-spaces more per MiB over 4; a smaller one, or one it does
  // not read, weighs the same.
  const { runProcessMib } = await import("../dist/runner/memory-claim.js");
  assert.equal(runProcessMib({}), 8);
  assert.equal(runProcessMib({ AGENTRUN_RUN_SEMI_SPACE_MIB: "32" }), 8 + 2 * 28);
  assert.equal(runProcessMib({ AGENTRUN_RUN_SEMI_SPACE_MIB: "64" }), 8 + 2 * 60);
  for (const given of ["1", "4", "x", "65"]) assert.equal(runProcessMib({ AGENTRUN_RUN_SEMI_SPACE_MIB: given }), 8, given);
  assert.equal(Math.floor(memory.budgetMib / (128 + runProcessMib({ AGENTRUN_RUN_SEMI_SPACE_MIB: "32" }))), 10, "pi at V8's own 32 MiB: 10 runs, the most that completed in 2 GB before the cap");
  // The bug this fixes, in numbers: the default count on a 2 GB host is 15 (pi's), and 15 claude-agent runs weigh 4320 MiB;
  // by weight the budget holds 6.
  assert.equal(Math.floor(memory.budgetMib / 128), 15);
  assert.equal(Math.floor(memory.budgetMib / 288), 6);
});

test("a claim that throws after others landed keeps those: the runs already claimed start, and the one that threw is claimed at a later poll", async (t) => {
  const { server, runners: [store] } = await stores();
  for (const id of ["run-1", "run-2"]) await queue(server, id);
  const turns = heldTurns();
  // The store's claim of run-2 throws once (a busy store), after run-1's landed in the same poll.
  let thrown = false;
  const flaky = new Proxy(store, {
    get(target, prop) {
      if (prop === "claim")
        return async (runId, ...rest) => {
          if (runId === "run-2" && !thrown) {
            thrown = true;
            throw new Error("the store is busy");
          }
          return target.claim(runId, ...rest);
        };
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const errors = [];
  const runner = startRunner({ store: flaky, createLoop: turns.createLoop, name: "runner-a", loops: 10, memory: { budgetMib: 1000, weigh }, onEvent: (event) => event.type === "error" && errors.push(event), ...TIMING });
  t.after(() => {
    for (const loop of turns.loops.values()) loop.finishTurn();
    return runner.close();
  });
  await until(() => turns.loops.has("run-1"), "run-1, claimed before the throw, starts");
  await until(() => turns.loops.has("run-2"), "run-2 claimed at a later poll");
  assert.ok(thrown, "the claim threw once");
  assert.ok(errors.some((event) => event.step === "claim" && /busy/.test(event.message)), JSON.stringify(errors));
});
