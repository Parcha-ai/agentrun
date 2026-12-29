// A runner's close drains (RunnerOptions.drainMs), as a run's own process did on the server's stop (the run goes on until nothing needs it, up to the drain's deadline, then the rest is released interrupted). It
// stops claiming at once; each run it holds goes on to its own end (a turn in flight finishes, its outcome journaled), so
// a model request under way is never cut and paid again on the resume; past the bound, the rest are stopped for a
// shutdown where they can resume. A person's stop sent meanwhile still reaches its run. Each loop here holds its turn
// until the test lets it end, so nothing waits on time but the bound itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { COMPUTER_RELEASE } from "../dist/computer-held.js";
import { sendCommand } from "../dist/runner/commands.js";
import { createDispatchLoop } from "../dist/runner/dispatch.js";
import { startRunner } from "../dist/runner/runner.js";
import { observed, queue, recorder, STEADY_LEASE, stores, until } from "./runner-support.mjs";

/** No poll after the first (which claims the queued run): close() then has no claim in flight to wait on. */
const TIMING = { ...STEADY_LEASE, pollMs: 600_000, commandPollMs: 20 };
const ROOT = 1;
/** Every callback the event loop holds now has run, so close()'s first steps (it awaits no store call here) are done. */
const settled = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/** Loops whose one turn is held until `finishTurn()`: then it answers, its end (ended) in its commit. A stop ends it as a
 *  loop does: a person's stop row stopped (the row taken in that end), a shutdown or a lost claim interrupted. */
function heldTurns({ clients = false, keeps = false } = {}) {
  const loops = [];
  const createLoop = (deps) => {
    let finishTurn;
    const answered = new Promise((resolve) => (finishTurn = resolve));
    let stopNow;
    const stopped = new Promise((resolve) => (stopNow = resolve));
    let letGo;
    const released = new Promise((resolve) => (letGo = resolve));
    const end = async (journal, staged) => {
      const id = await journal.mintId();
      journal.stage({ ...staged, effect: id, ...(staged.take ? { take: staged.take.map((command) => ({ command, effect: id })) } : {}) });
      await commitWrites(journal, [{ type: "conversation", value: { id: ROOT } }, { type: "entry", value: { id, conversationId: ROOT, kind: "message" } }], BACKGROUND_CONTEXT);
    };
    const loop = {
      deps,
      claim: null,
      stopCalls: [],
      /** The rows handed on to it, by id. */
      commands: [],
      /** How long each stop's release had left, as LoopDeps.releaseBy said when it came. */
      releaseLeft: [],
      finishTurn: () => finishTurn(),
      async start(claim) {
        loop.claim = claim;
        const journal = deps.journal(claim);
        const how = await Promise.race([answered.then(() => "answered"), stopped.then(() => "stop")]);
        if (how === "answered") {
          await end(journal, { run: { state: "ended" } });
          return { state: "ended" };
        }
        const reason = loop.stopCalls[0];
        if (reason.kind === "command") {
          if (keeps === "until released") await released;
          await end(journal, { run: { state: "stopped" }, take: [reason.commandId] });
          return { state: "stopped" };
        }
        return { state: "interrupted" };
      },
      async command(row) {
        loop.commands.push(row.id);
        if (row.kind === COMPUTER_RELEASE) letGo();
        return { taken: true };
      },
      async stop(reason) {
        loop.stopCalls.push(reason);
        loop.releaseLeft.push(deps.releaseBy?.() === undefined ? undefined : deps.releaseBy() - Date.now());
        stopNow();
      },
      // A run held for clients (a TUI's session, run-child-host.ts): it ends only when they let it go.
      ...(clients ? { heldForClients: () => true } : {}),
      // A stop of a run that keeps its computer for its owner ends its agent only.
      ...(keeps ? { keepsComputer: (reason) => reason.kind === "command" && reason.cancel !== true } : {}),
    };
    loops.push(loop);
    return loop;
  };
  return { loops, createLoop };
}

/** A runner over its own store with run-1 queued and claimed, its loop's turn in flight. */
async function holding(t, drainMs, { clients, keeps, wrap = (createLoop) => createLoop, liveView = false, timing = {}, watched = true } = {}) {
  const { server, runners: [store] } = await stores();
  await queue(server, "run-1");
  const turns = heldTurns({ clients, keeps });
  const events = [];
  const runner = startRunner({ store: { ...observed(store, recorder()), ...(liveView ? { live: store.live } : {}), ...(watched ? {} : { watchCommands: () => () => {} }) }, createLoop: wrap(turns.createLoop), name: "runner-a", onEvent: (event) => events.push(event), drainMs, ...TIMING, ...timing });
  t.after(() => {
    for (const loop of turns.loops) loop.finishTurn();
    return runner.close();
  });
  const loop = await until(() => turns.loops[0]?.claim && turns.loops[0], "run-1 claimed, its turn in flight");
  // The claim's first read of its rows is over: a row a test sends next is found by what the test names, never by it.
  await loop.deps.delivered;
  await settled();
  return { server, runner, loop, events };
}

/** `closing`, or a failure naming `what` once `ms` pass first: a close that never resolves fails here, by its own bound. */
async function within(closing, ms, what) {
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve("late"), ms)));
  const won = await Promise.race([closing.then(() => "closed"), late]);
  clearTimeout(timer);
  assert.equal(won, "closed", what);
}

test("a turn in flight when the runner closes finishes within the drain bound: its run ends as its own end, never cut for a shutdown", async (t) => {
  const { server, runner, loop, events } = await holding(t, 60_000);
  const closing = runner.close();
  await settled();
  assert.deepEqual(loop.stopCalls, [], "the close stops no loop while it drains");
  assert.equal(loop.deps.signal.aborted, false, "nor aborts its turn's calls");
  assert.deepEqual(runner.held().map((claim) => claim.runId), ["run-1"], "the run is still held while its turn goes on");
  loop.finishTurn();
  await within(closing, 20_000, "the close resolved once the turn ended");
  assert.deepEqual(loop.stopCalls, [], "no loop was stopped at all");
  assert.deepEqual(events.filter((event) => event.type === "released").map((event) => event.end), ["ended"], "the run was released at its own end");
  assert.equal((await server.runs.get("run-1")).state, "ended", "the run ended, its answer kept: not left running to resume");
});

test("a turn still in flight when the drain bound runs out is stopped there for a shutdown, and its run released to resume", async (t) => {
  const { server, runner, loop, events } = await holding(t, 200);
  await within(runner.close(), 20_000, "the close resolved at the drain's bound, not when the turn ends");
  assert.deepEqual(loop.stopCalls.map((reason) => reason.kind), ["shutdown"], "the loop was stopped for a shutdown");
  assert.deepEqual(events.filter((event) => event.type === "released").map((event) => event.end), ["interrupted"]);
  const row = await server.runs.get("run-1");
  assert.deepEqual([row.state, row.runner], ["running", null], "released still running, for the next claim to resume");
});

test("a drain says how long it took and what it handed back, and the store counts the hand-back (the runner's metrics, GET /v2/capacity)", async (t) => {
  const cut = await holding(t, 200);
  await within(cut.runner.close(), 20_000, "the close resolved at the drain's bound");
  const drained = cut.events.filter((event) => event.type === "drained");
  assert.equal(drained.length, 1, "said once");
  assert.deepEqual([drained[0].held, drained[0].left], [1, 1], "one run held, one still going at the bound");
  assert.ok(drained[0].ms >= 150 && drained[0].ms < 20_000, `the drain took about its bound: ${drained[0].ms} ms`);
  assert.deepEqual(cut.events.filter((event) => event.type === "handed-back").map(({ runId, cause }) => [runId, cause]), [["run-1", "drain"]], "handed back by the drain");
  assert.equal((await cut.server.runners.capacity(60_000)).handBacks, 1, "the store kept the hand-back");

  // A turn that finishes within the drain: nothing left, nothing handed back.
  const done = await holding(t, 60_000);
  const closing = done.runner.close();
  await settled();
  done.loop.finishTurn();
  await within(closing, 20_000, "the close resolved once the turn ended");
  assert.deepEqual(done.events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), [[1, 0]]);
  assert.deepEqual(done.events.filter((event) => event.type === "handed-back"), [], "no hand-back: the run ended");
  assert.equal((await done.server.runners.capacity(60_000)).handBacks, 0);
});

test("a person's stop sent while the runner drains reaches its run at once: the run ends stopped, its row taken, the close not waiting out the bound", async (t) => {
  const { server, runner, loop, events } = await holding(t, 60_000);
  const closing = runner.close();
  await settled();
  const stop = await sendCommand(server, "run-1", { kind: "stop" });
  await until(() => loop.stopCalls.length > 0, "the stop row reached the loop while the runner drains");
  assert.deepEqual(loop.stopCalls, [{ kind: "command", commandId: stop.id }], "the stop is the person's, not a shutdown");
  await within(closing, 20_000, "the close resolved once the stopped run ended");
  assert.deepEqual(events.filter((event) => event.type === "released").map((event) => event.end), ["stopped"]);
  assert.equal((await server.runs.get("run-1")).state, "stopped");
});

test("a run held for clients (a TUI's session) is stopped for a shutdown at once when its runner closes, never drained to the bound: released still running for the next claim, its clients' to reconnect to", async (t) => {
  const { server, runner, loop, events } = await holding(t, 600_000, { clients: true });
  await within(runner.close(), 20_000, "the close resolved at once, not at the drain's 10 minute bound");
  assert.deepEqual(loop.stopCalls.map((reason) => reason.kind), ["shutdown"], "stopped for a shutdown, once");
  assert.deepEqual(events.filter((event) => event.type === "released").map((event) => event.end), ["interrupted"]);
  assert.deepEqual(events.filter((event) => event.type === "handed-back").map(({ cause }) => cause), ["drain"], "handed back by the close");
  assert.deepEqual(events.filter((event) => event.type === "drained"), [], "nothing was drained");
  const row = await server.runs.get("run-1");
  assert.deepEqual([row.state, row.runner], ["running", null], "released still running, for the next claim to resume");
});

// The wrappers a real run's loop comes through: the dispatch (childLoops builds each run's loop with it) and, over it, the
// runner's live ticker (on by default over a store with a live view). The close sees the hold only if both hand it on.
test("a held run behind the dispatch and the live ticker is still handed back at once when its runner closes", async (t) => {
  const launchOf = async () => ({ body: { input: { content: "hi" }, title: "t", place: { mode: "runner" }, harness: "pi" } });
  const wrap = (createLoop) => createDispatchLoop({ launchOf, resolve: async () => createLoop });
  const { server, runner, loop, events } = await holding(t, 600_000, { clients: true, wrap, liveView: true });
  assert.equal(typeof loop.deps.live, "function", "the live ticker wraps the loop");
  await within(runner.close(), 20_000, "the close resolved at once, not at the drain's 10 minute bound");
  assert.deepEqual(loop.stopCalls.map((reason) => reason.kind), ["shutdown"]);
  assert.deepEqual(events.filter((event) => event.type === "drained"), [], "nothing was drained");
  assert.deepEqual([(await server.runs.get("run-1")).state, (await server.runs.get("run-1")).runner], ["running", null]);
});

test("a run handed on ahead of the drain has the close's whole window for its release, not the grace of a stop with no close", async (t) => {
  const { runner, loop } = await holding(t, 600_000, { clients: true });
  await within(runner.close(), 20_000, "the close resolved at once");
  const window = STEADY_LEASE.leaseMs / 2;
  assert.ok(loop.releaseLeft[0] > window, `its release is told its cut: ${loop.releaseLeft[0]} ms left`);
});

test("a person's stop that keeps the computer for its owner, found as the runner closes, ends the turn before any shutdown", async (t) => {
  const { server, runner, loop } = await holding(t, 600_000, { clients: true, keeps: true, timing: { commandPollMs: 600_000 }, watched: false });
  const row = await sendCommand(server, "run-1", { kind: "stop" });
  await within(runner.close(), 20_000, "the close resolved once the stopped run ended");
  assert.deepEqual(loop.stopCalls, [{ kind: "command", commandId: row.id }], "no shutdown cut the stop's end");
  assert.equal((await server.runs.get("run-1")).state, "stopped");
});

test("the owner's release of a kept computer, saved before the stop the close finds, still reaches the run: its end waits for no shutdown", async (t) => {
  // Neither row's write is told: the close's own read finds the stop, and the command poll, in the drain, the release.
  const { server, runner, loop } = await holding(t, 600_000, { clients: true, keeps: "until released", timing: { commandPollMs: 1_000 }, watched: false });
  const release = await sendCommand(server, "run-1", { kind: COMPUTER_RELEASE });
  const stop = await sendCommand(server, "run-1", { kind: "stop" });
  await within(runner.close(), 20_000, "the close resolved once the computer was let go");
  assert.deepEqual(loop.commands, [release.id], "the release was handed on, once");
  assert.deepEqual(loop.stopCalls, [{ kind: "command", commandId: stop.id }], "the stop was handed on once, and no shutdown cut its end");
  assert.equal((await server.runs.get("run-1")).state, "stopped");
});

// What the loop is told of a stop its runner's own read finds, not a delivery: whose it is comes with it (goal-says.ts).
for (const [who, body, word] of [["host", { goal: { by_host: true } }, { byHost: true }], ["person", {}, {}]]) {
  for (const when of ["asked for by its loop first", "found as a run held for clients is handed back", "found once the drain ran out"]) {
    test(`a stop of a run's ${who}, ${when}, reaches its loop as the ${who}'s`, async (t) => {
      const { server, runner, loop } = await holding(t, when.endsWith("ran out") ? 200 : 600_000, { clients: when.includes("clients"), timing: { commandPollMs: 600_000 }, watched: false });
      const row = await sendCommand(server, "run-1", { kind: "stop", body });
      if (when.startsWith("asked")) assert.equal(await loop.deps.stopFirst(), true);
      await within(runner.close(), 20_000, "the close resolved once the stopped run ended");
      assert.deepEqual(loop.stopCalls, [{ kind: "command", commandId: row.id, ...word }]);
    });
  }
}

for (const kind of ["stop", "cancel"]) {
  test(`a person's ${kind} saved just before the runner closes, which no delivery had handed on, ends a run held for clients: never handed back running`, async (t) => {
    // No command poll comes, and no word of the row's write: only the close's own read finds it.
    const { server, runner, loop } = await holding(t, 600_000, { clients: true, timing: { commandPollMs: 600_000 }, watched: false });
    const row = await sendCommand(server, "run-1", { kind });
    assert.deepEqual(loop.stopCalls, [], "nothing has handed it on yet");
    await within(runner.close(), 20_000, "the close resolved at once");
    assert.deepEqual(loop.stopCalls, [{ kind: "command", commandId: row.id, ...(kind === "cancel" ? { cancel: true } : {}) }], "stopped by the person's row, never for a shutdown");
    assert.equal((await server.runs.get("run-1")).state, "stopped");
  });
}
