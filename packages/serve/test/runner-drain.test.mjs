// A runner's close drains (RunnerOptions.drainMs), as a run's own process did on the server's stop (the run goes on until nothing needs it, up to the drain's deadline, then the rest is released interrupted). It
// stops claiming at once; each run it holds goes on to its own end (a turn in flight finishes, its outcome journaled), so
// a model request under way is never cut and paid again on the resume; past the bound, the rest are stopped for a
// shutdown where they can resume. A person's stop sent meanwhile still reaches its run. Each loop here holds its turn
// until the test lets it end, so nothing waits on time but the bound itself.
// A run its clients hold open (a TUI's session) is handed on at rest: at once with no turn working, else as its turn ends,
// inside the same drain.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { COMPUTER_RELEASE } from "../dist/computer-held.js";
import { sendCommand } from "../dist/runner/commands.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { adapterRunSpecFromLaunch } from "../dist/runner/adapter-run-spec.js";
import { createDispatchLoop } from "../dist/runner/dispatch.js";
import { runnerStopBy, startRunner } from "../dist/runner/runner.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { closeOpenSessions } from "./conformance-pi-adapter.mjs";
import { observed, queue, recorder, sleep, STEADY_LEASE, stores, until } from "./runner-support.mjs";
after(closeOpenSessions);

/** No poll after the first (which claims the queued run): close() then has no claim in flight to wait on. */
const TIMING = { ...STEADY_LEASE, pollMs: 600_000, commandPollMs: 20 };
const ROOT = 1;
/** Every callback the event loop holds now has run, so close()'s first steps (it awaits no store call here) are done. */
const settled = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

/** Loops whose one turn is held until `finishTurn()`: then it answers, its end (ended) in its commit. A stop ends it as a
 *  loop does: a person's stop row stopped (the row taken in that end), a shutdown or a lost claim interrupted. `clients`:
 *  no turn works, and its clients alone hold the run open. */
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
      // A run at rest that its clients hold (a TUI's session, run-child-host.ts): it ends only when they let it go.
      ...(clients ? { heldForClients: () => true } : {}),
      // A stop of a run that keeps its computer for its owner ends its agent only.
      ...(keeps ? { keepsComputer: (reason) => reason.kind === "command" && reason.cancel !== true } : {}),
    };
    loops.push(loop);
    return loop;
  };
  return { loops, createLoop };
}

/** A runner over its own store with run-1 queued and claimed, its loop's turn in flight (`clients`: at rest, held open). */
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
  const loop = await until(() => turns.loops[0]?.claim && turns.loops[0], "run-1 claimed, its loop started");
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

test("a run at rest that its clients hold (a TUI's session) is stopped for a shutdown at once when its runner closes, never drained to the bound: released still running for the next claim, its clients' to reconnect to", async (t) => {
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
test("a run held at rest behind the dispatch and the live ticker is still handed back at once when its runner closes", async (t) => {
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

// ---- A run with a client attached, on the real loop: what it tells its runner, and what its record keeps. ----

const sse = (events) => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
/** A Messages answer: `said`, or the question it asks the person (ask_person). */
const answerOf = (step, model, said) => sse([
  { type: "message_start", message: { id: `msg_${step}`, type: "message", role: "assistant", model, content: [], stop_reason: null, usage: { input_tokens: 100, output_tokens: 1 } } },
  ...(said.question
    ? [{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${step}`, name: "ask_person", input: {} } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(said) } }]
    : [{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: said } }]),
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: said.question ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } },
  { type: "message_stop" },
]);
/** What the person said, as a model request holds it. */
const userTexts = (body) => (body.messages ?? []).filter((one) => one.role === "user").flatMap((one) => (typeof one.content === "string" ? [one.content] : one.content.filter((part) => part.type === "text").map((part) => part.text)));

/** `createLoop`'s loops as the runner holds a run in a process of its own (run-child-host.ts): heldForClients answers what
 *  the loop told last. `stops`: each stop, by run. */
const asHost = (createLoop, stops) => (deps) => {
  let held = false;
  let runId;
  const loop = createLoop({ ...deps, heldForClients: (on) => { held = on; deps.heldForClients?.(on); } });
  return {
    ...loop,
    start: (claim) => ((runId = claim.runId), loop.start(claim)),
    stop: (reason) => (stops.push({ runId, kind: reason.kind, at: Date.now() }), loop.stop(reason)),
    heldForClients: () => held,
  };
};

/** Runs with a client attached, each on the real loop over a stand-in model whose nth request `says(n, body)` answers, and
 *  the first runner that holds them. `kept`: why each computer was kept for its run's next claim. `next()`: another runner, for the next claim. `personWait`: a tool host keeps something
 *  open while the run waits on a question (a browser's session is), so it waits in its claim. */
async function attachedRuns(t, { drainMs = 600_000, runs = ["run-1"], says, personWait = false, wrap = (createLoop) => createLoop, liveView = false, onEvent = () => {} }) {
  const { server, runners: [first, second] } = await stores({ runners: 2 });
  await server.agents.create({ id: "agent-2", name: "Agent" }, { id: "rev-2", kind: "agentic", body: { instructions: "Answer briefly.", tools: ["ask_person"] } });
  for (const id of runs) await server.runs.create({ id, agentId: "agent-2", revisionId: "rev-2" }, { body: { input: { content: "First question." }, title: "t", place: { mode: "runner" }, harness: "pi", model: { provider: "anthropic", modelId: "claude-sonnet-5.5" }, max_cost_usd: 5 } });
  const requests = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(String(init.body ?? "{}"));
    const step = requests.push(body);
    const cut = new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    cut.catch(() => {});
    return answerOf(step, body.model, await Promise.race([says(step, body), cut]));
  };
  const route = { model: "faux-1", provider: { api: "anthropic-messages", origin: "https://route.invalid", credential: () => `routecredential${"r".repeat(12)}` }, fetch, price: () => 0.01, cost: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0 }, outputCeiling: 1_000 };
  /** Whether the client is attached; the runs' own word of it, told as it leaves. */
  let attached = true;
  const tellRuns = new Set();
  const started = [];
  const open = (store, name) => {
    const [stops, events, kept] = [[], [], []];
    const deps = { env: {}, data: process.env.TMPDIR, journal: (claim) => store.journal(claim), store, sealKey: Buffer.alloc(32, 7), routeOf: async () => route, computerForClaim: async () => ({ keeps: true, park: async (cause) => (kept.push(cause), true), release: async () => {} }) };
    const adapterLoop = (given) => createAdapterLoop(async (claim, run) => {
      const spec = await adapterRunSpecFromLaunch(given, run, deps, claim);
      tellRuns.add(run.clientsAttached);
      run.clientsAttached?.(attached);
      return { ...spec, attached: { held: () => attached, used: () => {} }, ...(personWait ? { lifecycle: { ...spec.lifecycle, personWait: [async () => ({ lapsed: new Promise(() => {}), drop: () => {}, confirmed: () => {} })] } } : {}) };
    });
    const createLoop = wrap(asHost(createDispatchLoop({ launchOf: (id) => store.runs.launch(id), resolve: (_name, given) => adapterLoop(given) }), stops));
    const runner = startRunner({ store: { ...observed(store, recorder()), ...(liveView ? { live: store.live } : {}) }, createLoop, name, onEvent: (event) => (events.push({ ...event, at: Date.now() }), onEvent(event)), drainMs, ...TIMING });
    started.push(runner);
    return { runner, stops, events, kept };
  };
  t.after(async () => {
    attached = false;
    await Promise.all(started.map((runner) => runner.close().catch(() => {})));
  });
  const here = open(first, "runner-a");
  await until(() => requests.length >= runs.length, "every run's first model request", 20_000);
  return {
    ...here,
    server,
    requests,
    next: () => open(second, "runner-b"),
    clientLeaves: () => { attached = false; for (const tell of tellRuns) tell?.(false); },
    message: (text) => server.command("run-1", { kind: "steer", body: { text } }),
    row: async (id = "run-1") => { const { state, runner } = await server.runs.get(id); return [state, runner]; },
    /** The run's timeline, a line for each row. */
    said: async (id = "run-1") => (await runTimeline(server, id, BACKGROUND_CONTEXT, { settled: true })).map((one) => `${one.kind}:${one.text ?? one.summary ?? ""}`),
  };
}
/** The runs' ends as their runner released them. */
const releases = (events) => events.filter((event) => event.type === "released").map((event) => event.end);
/** How often `words` stand in `lines`. */
const times = (lines, words) => lines.filter((line) => line.includes(words)).length;
/** Long enough for a close to have read its runs' rows and stopped whichever it stops at once. */
const closeUnderWay = () => sleep(400);

const throughWrappers = (createLoop) => createDispatchLoop({ launchOf: async () => ({ body: { input: { content: "hi" }, title: "t", place: { mode: "runner" }, harness: "pi" } }), resolve: async () => createLoop });
for (const [where, options] of [["", {}], [", behind the dispatch and the live ticker", { wrap: throughWrappers, liveView: true }]]) {
  test(`a turn that works with a client attached finishes when its runner closes, then its run is handed on at once${where}: its answer kept, its request never sent again, its computer kept`, { timeout: 60_000 }, async (t) => {
    const first = Promise.withResolvers();
    const at = await attachedRuns(t, { ...options, says: (n) => (n === 1 ? first.promise : "Second answer.") });
    const closing = at.runner.close();
    await closeUnderWay();
    assert.deepEqual(at.stops, [], "nothing stops the loop while its turn works");
    first.resolve("First answer.");
    await within(closing, 20_000, "the close resolved as the run came to rest, not at the drain's 10 minute bound");
    assert.deepEqual(at.stops.map((stop) => stop.kind), ["shutdown"], "stopped for a shutdown, once");
    assert.deepEqual([releases(at.events), await at.row()], [["interrupted"], ["running", null]], "released still running, for the next claim");
    assert.deepEqual(at.events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), [[1, 0]], "one run of the drain, none left at its bound");
    assert.equal(times(await at.said(), "First answer."), 1, "the turn's end is on the record");
    assert.deepEqual(at.kept, ["shutdown"], "its computer kept for the next claim, as a shutdown keeps it");
    // The next claim goes on with the run, at rest: the client's next message is its next turn.
    at.next();
    // Held by it first: its one poll passes over a run whose row a message's write holds just then, and TIMING has no second.
    await until(async () => (await at.row())[1] !== null, "the next runner holds the run", 20_000);
    await at.message("Second question.");
    await until(async () => times(await at.said(), "Second answer.") === 1, "the client's next message answered", 20_000);
    assert.deepEqual(at.requests.map((body) => userTexts(body).at(-1)), ["First question.", "Second question."], "one request a turn, none sent again");
  });
}

test("a turn that works with a client attached past the drain's bound is stopped there, once, and its run released to resume", { timeout: 60_000 }, async (t) => {
  const at = await attachedRuns(t, { drainMs: 1_500, says: () => new Promise(() => {}) });
  const from = Date.now();
  await within(at.runner.close(), 30_000, "the close resolved after the drain's bound");
  assert.deepEqual(at.stops.map((stop) => stop.kind), ["shutdown"], "stopped for a shutdown, once");
  assert.ok(at.stops[0].at - from >= 1_400, `not before the bound: ${at.stops[0].at - from} ms`);
  assert.deepEqual(at.events.filter((event) => event.type === "drained").map(({ held, left }) => [held, left]), [[1, 1]]);
  assert.deepEqual([releases(at.events), await at.row()], [["interrupted"], ["running", null]]);
});

test("several runs whose turns work with a client attached past the drain's bound are each stopped there and released inside the close's own window", { timeout: 60_000 }, async (t) => {
  const runs = ["run-1", "run-2", "run-3", "run-4"];
  const drainMs = 1_500;
  const at = await attachedRuns(t, { drainMs, runs, says: () => new Promise(() => {}) });
  const from = Date.now();
  await within(at.runner.close(), 40_000, "the close resolved after the drain's bound");
  assert.deepEqual(at.stops.map((stop) => [stop.runId, stop.kind]).sort(), runs.map((id) => [id, "shutdown"]), "each stopped for a shutdown, once");
  assert.ok(at.stops.every((stop) => stop.at - from >= drainMs - 100), "none before the bound");
  // The window every deployment's stop grace is counted from (runnerCloseBoundMs), of the lease a runner has by default.
  const by = runnerStopBy(from, from + drainMs, 30_000, 5_000);
  const released = at.events.filter((event) => event.type === "released");
  assert.deepEqual(released.map((event) => [event.runId, event.end]).sort(), runs.map((id) => [id, "interrupted"]));
  assert.ok(released.every((event) => event.at < by), `each inside the window: ${released.map((event) => by - event.at)} ms left`);
  for (const id of runs) assert.deepEqual(await at.row(id), ["running", null]);
});

test("a run whose turn waits for the person's answer with a client attached is handed on at once when its runner closes, and the question stands at the next claim", { timeout: 60_000 }, async (t) => {
  const loops = [];
  const wrap = (createLoop) => (deps) => { const loop = createLoop(deps); loops.push(loop); return loop; };
  const at = await attachedRuns(t, { personWait: true, wrap, says: (n, body) => (n === 1 ? { question: "Which region?" } : `Thanks: ${userTexts(body).at(-1)}`) });
  const waiting = async (epoch) => { const row = await at.server.runs.get("run-1"); return row.runner !== null && row.epoch > epoch && row.summary === "Waiting for your reply" && row; };
  const { epoch } = await until(() => waiting(0), "the run waits in its claim on its question", 20_000);
  // The run's row says so first, its runner hears it a moment later.
  await until(() => loops[0].heldForClients(), "the runner knows that the run waits", 20_000);
  await within(at.runner.close(), 20_000, "the close resolved at once, not at the drain's 10 minute bound");
  assert.deepEqual(at.stops.map((stop) => stop.kind), ["shutdown"]);
  assert.deepEqual(at.events.filter((event) => event.type === "drained"), [], "nothing was drained");
  assert.deepEqual(at.kept, ["shutdown"]);
  at.next();
  await until(() => waiting(epoch), "the next claim waits on the same question", 20_000);
  assert.equal(at.requests.length, 1, "nothing asked of the model again");
  await at.message("us-west-2");
  await until(async () => times(await at.said(), "Thanks:") === 1, "the answer reached the model", 20_000);
  assert.equal(at.requests.length, 2);
});

test("a person's stop while a turn with a client attached drains ends the run at once", { timeout: 60_000 }, async (t) => {
  const at = await attachedRuns(t, { says: () => new Promise(() => {}) });
  const closing = at.runner.close();
  await closeUnderWay();
  assert.deepEqual(at.stops, [], "it drains");
  await sendCommand(at.server, "run-1", { kind: "stop" });
  await within(closing, 20_000, "the close resolved once the stopped run ended");
  assert.deepEqual(at.stops.map((stop) => stop.kind), ["command"], "the person's stop alone, no shutdown");
  assert.deepEqual([releases(at.events), await at.row()], [["stopped"], ["stopped", null]]);
});

test("a client that leaves while its run's turn drains leaves a run that ends by itself, as after any turn", { timeout: 60_000 }, async (t) => {
  const first = Promise.withResolvers();
  const at = await attachedRuns(t, { says: () => first.promise });
  const closing = at.runner.close();
  await closeUnderWay();
  at.clientLeaves();
  await settled();
  assert.deepEqual(at.stops, [], "it drains on");
  first.resolve("First answer.");
  await within(closing, 20_000, "the close resolved as the run ended");
  assert.deepEqual(at.stops, [], "stopped by nothing");
  assert.deepEqual([releases(at.events), await at.row()], [["ended"], ["ended", null]]);
  assert.equal(times(await at.said(), "First answer."), 1);
});

test("a message sent as a turn ends in the drain and its run is handed on is answered once, by the next claim", { timeout: 60_000 }, async (t) => {
  const first = Promise.withResolvers();
  let sent;
  const at = await attachedRuns(t, {
    // The run is at rest and being handed on: its shutdown reaches the loop with the message's row behind it.
    wrap: (createLoop) => (deps) => {
      const loop = createLoop(deps);
      return { ...loop, stop: async (reason) => { if (reason.kind === "shutdown") sent ??= at.message("Late question."); await sent; return loop.stop(reason); } };
    },
    says: (n, body) => (n === 1 ? first.promise : `Heard ${userTexts(body).at(-1)}`),
  });
  const closing = at.runner.close();
  await closeUnderWay();
  first.resolve("First answer.");
  await within(closing, 20_000, "the close resolved as the run came to rest");
  assert.deepEqual(await at.row(), ["running", null], "handed on");
  assert.equal(at.requests.length, 1, "the leaving runner sent no turn for the message");
  at.next();
  await until(async () => times(await at.said(), "Heard Late question.") === 1, "the next claim answers it", 20_000);
  await sleep(500);
  assert.deepEqual(at.requests.map((body) => userTexts(body).at(-1)), ["First question.", "Late question."], "answered once");
  assert.equal((await at.server.commands("run-1", 0)).filter((row) => row.kind === "steer" && row.takenAt !== null && row.refused === null).length, 1, "its row taken");
});
