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
      /** The run's session sends its first model request: its runner is told (LoopDeps.modelAsked). */
      ask: () => deps.modelAsked?.(),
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

async function memoryRunner(t, budgetMib, ids, reserve = {}, extra = {}) {
  const { server, runners: [store] } = await stores();
  for (const id of ids) await queue(server, id);
  const turns = heldTurns();
  const events = [];
  let beats = 0;
  const watched = observed(store, recorder());
  // A test's run end work (runEnded) runs once the run's row reads final, so the runner reads its rows.
  if (extra.runEnded) watched.runs.get = (runId) => store.runs.get(runId);
  const runner = startRunner({ store: watched, createLoop: turns.createLoop, name: "runner-a", loops: 10, memory: { budgetMib, weigh, ...reserve }, onEvent: (event) => events.push(event), onBeat: () => void beats++, ...TIMING, ...extra });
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
  return { server, turns, polls, held, state, released };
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

// The claim reserve (memory-pressure.ts claimReserve): the budget above is what the harnesses reserve, and a container
// can hold less than the runner thinks (a limit hidden from it, runs that grow past their weight). So a claim is made
// only while what the container holds, with what each run still starting has yet to grow to its weight, stays under 85%
// of its limit. A burst of claims made before any of them grew can't take the container past the claim pause's line once
// they do. A run is starting until its session sends its first model request, or for a minute at most.

/** A container of `limitMib` holding `used.mib` (a test moves it), as containerMemory reads it. */
const container = (limitMib, used) => () => ({ usedBytes: used.mib * 2 ** 20, limitBytes: limitMib * 2 ** 20 });

test("a burst of claims reserves each run's weight against what the container holds: four claude-agent runs fit under 85% of 2000 MiB beside 400 held, the fifth waits for one to end", async (t) => {
  const { claimReserve } = await import("../dist/runner/memory-pressure.js");
  const used = { mib: 400 };
  const reserve = claimReserve({ read: container(2000, used) });
  const ids = ["run-1-heavy", "run-2-heavy", "run-3-heavy", "run-4-heavy", "run-5-heavy"];
  const { turns, polls, held, state, released } = await memoryRunner(t, 100_000, ids, { room: reserve.room, claimed: reserve.claimed });
  await until(() => turns.loops.size === 4, "four heavy runs claimed");
  await polls();
  // 400 + 4 x 288 = 1552 of the 1700 under 85%; a fifth would be 1840. The budget (100 GB) never binds.
  assert.deepEqual(held(), ids.slice(0, 4));
  assert.equal(await state("run-5-heavy"), "queued");
  // The four grew to their weights and sent their first model requests: what the container holds now is theirs, and
  // nothing more is reserved for them.
  used.mib = 400 + 4 * 288;
  for (const id of ids.slice(0, 4)) turns.loops.get(id).ask();
  await polls();
  assert.equal(await state("run-5-heavy"), "queued", "still no room: 1552 held");
  turns.loops.get("run-1-heavy").finishTurn();
  await released("run-1-heavy");
  used.mib = 400 + 3 * 288;
  await until(() => turns.loops.has("run-5-heavy"), "the fifth claimed once one ended");
});

test("under steady arrival a run that has sent its first model request reserves nothing more: the runs that replace those ending are claimed as soon as the container has room for them, not a minute after each claim", async (t) => {
  const { claimReserve } = await import("../dist/runner/memory-pressure.js");
  const used = { mib: 400 };
  const reserve = claimReserve({ read: container(2000, used) });
  const ids = ["run-1-heavy", "run-2-heavy", "run-3-heavy", "run-4-heavy", "run-5-heavy", "run-6-heavy"];
  const { turns, polls, held, state } = await memoryRunner(t, 100_000, ids, { room: reserve.room, claimed: reserve.claimed });
  await until(() => turns.loops.size === 4, "four heavy runs claimed");
  await polls();
  assert.equal(await state("run-5-heavy"), "queued");
  // The four are up at 200 MiB each, under their 288 (a run that sent its request may hold less than its weight): 1200 of
  // the 1700. Not yet asked, each still reserves its whole weight here (its tree unknown): 1200 + 4 x 288 is past the line.
  used.mib = 400 + 4 * 200;
  await polls();
  assert.equal(await state("run-5-heavy"), "queued", "still starting: their weights reserved");
  // They send their first model requests: 1700 - 1200 = 500 of room, a fifth fits (288) and a sixth then does not.
  for (const id of ids.slice(0, 4)) turns.loops.get(id).ask();
  await until(() => turns.loops.has("run-5-heavy"), "the fifth claimed once the four asked");
  await polls();
  assert.deepEqual(held(), ids.slice(0, 5));
  assert.equal(await state("run-6-heavy"), "queued", "the fifth's own weight is reserved while it starts");
});

test("a run reopened while its last claim's hold still settles reserves its weight from its new claim: the settling hold, which asked long ago, never lets go of the new claim's reserve", async (t) => {
  const { claimReserve } = await import("../dist/runner/memory-pressure.js");
  const used = { mib: 400 };
  const reserve = claimReserve({ read: container(2000, used) });
  // The first claim's end waits on its run's end work (runEnded) until the test lets it go: its hold settles only then.
  let letGo;
  const ending = new Promise((resolve) => (letGo = resolve));
  t.after(() => letGo());
  let ends = 0;
  const runEnded = async () => {
    if (++ends === 1) await ending;
  };
  const { server, turns, polls, state } = await memoryRunner(t, 100_000, ["run-1-heavy"], { room: reserve.room, claimed: reserve.claimed }, { runEnded });
  await until(() => turns.loops.has("run-1-heavy"), "run-1 claimed");
  turns.loops.get("run-1-heavy").ask();
  turns.loops.get("run-1-heavy").finishTurn();
  await until(async () => (await state("run-1-heavy")) === "ended", "run-1 ended");
  await until(() => ends === 1, "run-1's end work under way");
  // A follow-up reopens it while the first hold still settles: the new claim waits for it, its weight reserved.
  await server.runs.reopen("run-1-heavy", { kind: "steer", body: { text: "and one more thing" } });
  const first = turns.loops.get("run-1-heavy");
  await until(async () => (await state("run-1-heavy")) === "running", "run-1 claimed again");
  await polls();
  assert.equal(ends, 1, "the first claim's end work is under way");
  assert.equal(turns.loops.get("run-1-heavy"), first, "the new claim's loop waits for the first hold to settle");
  for (const id of ["run-2-heavy", "run-3-heavy", "run-4-heavy", "run-5-heavy"]) await queue(server, id);
  await until(() => turns.loops.has("run-4-heavy"), "three more heavy runs claimed");
  await polls();
  // 400 + 288 (run-1's new claim, still starting) + 3 x 288 = 1552 of the 1700 under 85%: a fifth would be 1840.
  assert.equal(await state("run-5-heavy"), "queued", "run-1's new claim still reserves its weight");
});

test("claimReserve: a run still starting reserves its weight less what its tree holds now; nothing once it asked, a minute after its claim, or once no longer held; and nothing where the memory can't be read", async () => {
  const { claimReserve, MEMORY_REFUSE_PCT, MEMORY_RESERVE_MS } = await import("../dist/runner/memory-pressure.js");
  assert.equal(MEMORY_RESERVE_MS, 60_000);
  assert.equal(MEMORY_REFUSE_PCT, 85);
  const MiB = 2 ** 20;
  const used = { mib: 300 };
  const clock = { now: 0 };
  const trees = new Map();
  const reads = [];
  const reserve = claimReserve({ read: container(1000, used), now: () => clock.now, grown: (root) => (reads.push(root), trees.get(root)) });
  const line = 850;
  assert.equal(reserve.room(new Map()), line - 300, "no run starting: 85% less what it holds");
  reserve.claimed("a", 200);
  reserve.claimed("b", 200);
  const held = new Map([["a", { asked: false }], ["b", { asked: false }]]);
  assert.equal(reserve.room(held), line - 700, "two runs claimed, no process yet: 300 + 400");
  assert.deepEqual(reads, [], "no tree read before a run has a process");
  // a's process is up and holds 120 MiB, which the container holds too: a reserves its other 80, never 200 again.
  held.set("a", { root: 11, asked: false });
  trees.set(11, 120 * MiB);
  used.mib = 420;
  assert.equal(reserve.room(held), line - 420 - 80 - 200);
  // A tree that can't be read is one that holds nothing yet: the whole weight.
  held.set("b", { root: 12, asked: false });
  assert.equal(reserve.room(held), line - 420 - 80 - 200);
  // a grew past its weight: it reserves nothing, never less than nothing.
  trees.set(11, 260 * MiB);
  used.mib = 560;
  assert.equal(reserve.room(held), line - 560 - 200);
  // b sends its first model request: it reserves nothing from then on, whatever it holds.
  held.set("b", { root: 12, asked: true });
  assert.equal(reserve.room(held), line - 560);
  held.set("b", { root: 12, asked: false });
  assert.equal(reserve.room(held), line - 560, "and never again in this claim");
  // c, claimed now, reserves its weight; no longer held, nothing; a minute after its claim, nothing either.
  reserve.claimed("c", 200);
  held.set("c", { asked: false });
  assert.equal(reserve.room(held), line - 560 - 200);
  trees.set(11, 0);
  clock.now = 59_999;
  assert.equal(reserve.room(held), line - 560 - 200 - 200, "a holds nothing now, and within its minute reserves its weight");
  held.delete("a");
  assert.equal(reserve.room(held), line - 560 - 200, "a no longer held");
  clock.now = 60_000;
  assert.equal(reserve.room(held), line - 560, "a minute after c's claim: grown, or never to grow to its weight");
  // A container at 600 of its 1000 in a pod at 11200 of 16000: the pod is the fuller by share (70% vs 60%) and has
  // 2400 to its 85%, the container 250. The room is the container's, the least of the two, less what is reserved.
  const levels = { usedBytes: 11200 * MiB, limitBytes: 16000 * MiB, level: "v2:/pod", usedAt: new Map([["v2:/pod/c", 600 * MiB], ["v2:/pod", 11200 * MiB]]), limitAt: new Map([["v2:/pod/c", 1000 * MiB], ["v2:/pod", 16000 * MiB]]) };
  const nested = claimReserve({ read: () => levels });
  assert.equal(nested.room(new Map()), 250);
  nested.claimed("e", 224);
  assert.equal(nested.room(new Map([["e", {}]])), 250 - 224);
  // A tree read that throws counts as none: the whole weight.
  const throwing = claimReserve({ read: container(1000, used), grown: () => { throw new Error("gone"); } });
  throwing.room(new Map());
  throwing.claimed("d", 100);
  assert.equal(throwing.room(new Map([["d", { root: 5 }]])), line - 560 - 100);
  const blind = claimReserve({ read: () => undefined });
  assert.equal(blind.room(new Map()), undefined);
  blind.claimed("x", 100);
  assert.equal(blind.room(new Map([["x", {}]])), undefined);
  assert.equal(claimReserve({ read: () => { throw new Error("cgroup gone"); } }).room(new Map()), undefined);
});

test("treeBytes: what the processes under a root hold, by each thread's children, anonymous and shared memory from their status; a process read once, a tree that can't be read undefined", async () => {
  const { treeBytes } = await import("../dist/runner/memory-pressure.js");
  const status = (anon, shmem) => `Name:\tx\nRssAnon:\t${anon} kB\nRssFile:\t9999 kB\nRssShmem:\t${shmem} kB\n`;
  const files = {
    "/p/10/status": status(1000, 24),
    "/p/10/task/10/children": "11 ",
    "/p/10/task/13/children": "12",
    "/p/11/status": status(2000, 0),
    "/p/11/task/11/children": "10 ",
    "/p/12/status": status(500, 12),
    "/p/12/task/12/children": "",
    "/p/99/status": status(7777, 0),
  };
  const tasks = { "/p/10/task": ["10", "13"], "/p/11/task": ["11"], "/p/12/task": ["12"] };
  const read = (path) => {
    if (!(path in files)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return files[path];
  };
  const list = (path) => {
    if (!(path in tasks)) throw Object.assign(new Error("gone"), { code: "ENOENT" });
    return tasks[path];
  };
  // 10, its child 11 (which names 10 back: read once) and 12, its other thread's child; 99 is not under it. File pages
  // (RssFile) are the page cache's, not counted.
  assert.equal(treeBytes(10, "/p", read, list), (1000 + 24 + 2000 + 500 + 12) * 1024);
  assert.equal(treeBytes(12, "/p", read, list), 512 * 1024);
  assert.equal(treeBytes(42, "/p", read, list), undefined);
  // This process, read for real: at least its own anonymous memory.
  const own = Number(/^RssAnon:\s+(\d+)/m.exec((await import("node:fs")).readFileSync("/proc/self/status", "utf8"))?.[1]);
  if (Number.isFinite(own)) assert.ok(treeBytes(process.pid) >= own * 1024 * 0.5, "its own tree holds its own memory");
});

test("What the server keeps for an agent lies in a folder of its own.", async t => {
  const { server, runners: [store] } = await stores();
  const disk = "dsk-1111111111111111", events = recorder(), turns = heldTurns(), pages = [];
  for (const id of ["a", "b", "c"]) {
    const disk_id = id === "c" ? "dsk-2222222222222222" : disk;
    await server.runs.create({ id, agentId: "agent-1", revisionId: "rev-1" }, { body: { archil_disk: { kind: "launch", disk_id } } });
  }
  await server.settings.put("archil.server-files." + disk, { holder: "copy", until: Number.MAX_SAFE_INTEGER });
  const runner = startRunner({ ...TIMING, store: observed(store, events), createLoop: turns.createLoop, name: "runner-a", loops: 2,
    memory: { budgetMib: 400, weigh: ids => { pages.push(ids); return weigh(ids); } } });
  t.after(() => { for (const loop of turns.loops.values()) loop.finishTurn(); return runner.close(); });
  await until(() => pages.length, "first memory poll");
  assert.deepEqual(pages[0], ["c"]);
  await until(() => turns.loops.has("c"), "the later run claimed");
  assert.deepEqual(events.claims.map(c => c.runId), ["c"]);
  await server.settings.remove("archil.server-files." + disk);
  turns.loops.get("c").finishTurn();
  await until(() => events.claims.length === 3, "the earlier runs claimed");
  assert.deepEqual(events.claims.map(c => c.runId), ["c", "a", "b"]);
});
