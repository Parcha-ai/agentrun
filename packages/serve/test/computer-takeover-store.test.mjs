// A person takes over a runner run's desktop and hands it back, over the one store (computer-commands.ts), as the
// browser's hand-over is (browser-commands.ts): the take-over and the hand-back are command rows the runner applies to
// the run's hold (workspace/computer-hold.ts), and the hold's states are journal entries the server reads. Nothing is in
// the server's memory, so a take-over outlives the server that took it.
//
// The run is pi through the adapter loop on a runner, its spec carrying a desktop (`computer: { kind, hold }`) whose
// screen is the test's own: the agent's first look waits inside the shot until the test lets it go, so the person's take
// meets a call in flight. The two routes are called as serve's dispatch calls them (computerRoute, with the store), on
// the server's store; who drives is read as tl-browser's GET reads it (computerHoldOf); "a restart" closes that store and
// opens another on the same file. On the runner, onComputerHold is the change signal tl-browser's viewer listens to.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openSqliteStore } from "../dist/store/index.js";
import { Connection } from "../dist/store/sqlite/connection.js";
import { startRunner } from "../dist/runner/runner.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { runsOfLoops, STEADY_LEASE } from "./runner-support.mjs";

const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { computerRoute, computerViewOf } = await import("../dist/computer-routes.js");
const { computerHoldOf, holdWords } = await import("../dist/computer-commands.js");
const { heardComputerHold, onComputerHold } = await import("../dist/runner/computer-journal.js");
const { computerHold, heldHands } = await import("../dist/workspace/computer-hold.js");
const { browserHandBack, handBackTarget } = await import("../dist/browser-commands.js");
const { runEntries, runTimeline } = await import("../dist/store-reads/journal.js");
const { ApiError } = await import("../dist/errors.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { runComputerRead } = await import("../dist/computer-held-routes.js");

const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
// A steady lease: no case here loses its runner on purpose, and a person's take holds the run for seconds, so a short
// lease lets a loaded machine's stall lapse the claim mid-take (the run resumes on a fresh hold and the hand-back is never
// said).
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const WAIT_MS = 15_000;
after(closeOpenSessions);

async function setup(t, { computer = { kind: "desktop", provider: "e2b" } } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-computer-takeover-"));
  let server = await openSqliteStore({ dataDir: dir, role: "server" });
  const runners = [];
  const stores = [];
  const runs = runsOfLoops();
  // What a run may wait on, let go at the test's end: a look in its shot, a person's hold of the desktop, a step.
  const hung = [];
  t.after(async () => {
    for (const letGo of hung) letGo();
    for (const runner of runners) await runner.close().catch(() => {});
    try {
      await runs.ended();
    } finally {
      for (const store of stores) await store.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await server.agents.create({ id: "agent-1", name: "Desk" }, { id: "rev-1", kind: "agentic", body: { computer } });
  await server.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" });
  const until = async (check, what) => {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const found = await check();
      if (found) return found;
      if (Date.now() > deadline) throw new Error(`not within ${WAIT_MS} ms: ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  /** One of the two routes, as serve's dispatch calls it on the server's store (the one open now). */
  const route = (name, body = {}) => computerRoute(name, "run-1", body, server);
  /** The route's answer, or its refusal as { status, code, message }. */
  const answer = (name, body) => route(name, body).then((view) => ({ view }), (error) => {
    if (!(error instanceof ApiError)) throw error;
    return { status: error.status, code: error.code, message: error.message };
  });
  /** Who drives, as tl-browser's GET reads it. */
  const hold = () => computerHoldOf(server, "run-1");
  /** Whether the run's desktop is up, as the run's view reads it. */
  const live = async () => (await computerViewOf(server, "run-1")).state === "live";
  /** The server goes away and comes back: its store is closed, and another opened on the same file. */
  const restart = async () => {
    await server.close();
    server = await openSqliteStore({ dataDir: dir, role: "server" });
  };
  /** The run's claim lapses now, as the store reads a lease that ran out: its claimed_until in the past, written on the
   *  store's file through a connection of its own (store/sqlite/connection.ts). */
  const lapse = async () => {
    const db = await Connection.open(join(dir, "store.sqlite"));
    try {
      await db.run("UPDATE runs SET claimed_until = 1 WHERE id = 'run-1'");
    } finally {
      await db.close();
    }
  };
  /** The run's phase rows, as its Timeline shows them. */
  const rows = async () => (await runTimeline(server, "run-1", ctx)).map((row) => row.summary);
  /** The run's computer.hold entries' states, in order. */
  const holdEntries = async () => (await runEntries(server, "run-1", ctx)).filter((entry) => entry.kind === "computer.hold" && entry.data?.state).map((entry) => entry.data.state);
  /** A runner on the data directory, running `loop`: `runner-a` on TIMING unless `options` say otherwise. */
  const begin = async (loop, options = {}) => {
    const store = await openSqliteStore({ dataDir: dir, role: "runner" });
    stores.push(store);
    const runner = startRunner({ store, createLoop: runs.of(loop), name: "runner-a", ...TIMING, ...options });
    runners.push(runner);
    return runner;
  };
  /** The run on a runner whose computer, as computerForClaim makes it, is a new one with each claim: a hold of its own
   *  per claim (`holds`, in claim order), its release recorded (`releases`). The agent looks once (its first look waits in
   *  the shot until `letGo`) and then answers in plain text. `options`: the runner's (its name, its lease). */
  const startPerClaim = async (options = {}) => {
    const holds = [];
    const releases = [];
    let shotStarted;
    const inShot = new Promise((resolve) => (shotStarted = resolve));
    let letGo;
    const released = new Promise((resolve) => (letGo = resolve));
    hung.push(() => letGo());
    const loopOf = () => createAdapterLoop(async (claim, run) => {
      const hold = computerHold();
      holds.push(hold);
      // A killed runner's run ends once the person's hold it waits on is over.
      hung.push(() => hold.close());
      const ends = [];
      hold.on((event) => event.type === "state" && event.ended && ends.push(event.ended));
      const held = heldHands({ computer: { groups: ["screen"], call: async () => { shotStarted(); await released; return { png: "AA==" }; } } }, hold);
      const look = { name: "look", replaySafe: true, run: async () => JSON.stringify(await held.computer.call("screenshot", {})) };
      const base = await piAdapterSpec({ script: [{ call: "look" }, { say: "done" }], tools: { look }, hooks: quiet })(claim, run);
      return {
        ...base, agentId: "agent-1", computer: { kind: "desktop", hold },
        release: async () => {
          releases.push({ claim: holds.indexOf(hold) + 1, state: hold.state(), ends: [...ends] });
          hold.close();
          await base.release?.();
        },
      };
    });
    const first = await begin(loopOf(), options);
    await inShot;
    // As startEnding's: the run's end commits before the claim's teardown lets its computer go, so wait for claim `n`'s
    // release itself.
    const whenReleased = async (n) => {
      await eventually(() => releases.some((release) => release.claim === n));
      return releases;
    };
    return { holds, releases, whenReleased, letGo, first, hold: { state: () => holds.at(-1).state() }, second: (more = {}) => begin(loopOf(), { ...options, ...more }) };
  };
  /** The run on a runner: its first look at the screen waits inside the shot until `letGo`; with `second`, its second look
   *  waits too, until `letGoSecond`. `inSecondShot` settles once the second look is inside its shot: its call in flight. */
  const start = async ({ second = false } = {}) => {
    const hold = computerHold();
    let shotStarted;
    const inShot = new Promise((resolve) => (shotStarted = resolve));
    let secondShotStarted;
    const inSecondShot = new Promise((resolve) => (secondShotStarted = resolve));
    let letGo;
    const released = new Promise((resolve) => (letGo = resolve));
    let letGoSecond;
    const releasedSecond = second ? new Promise((resolve) => (letGoSecond = resolve)) : Promise.resolve();
    let shots = 0;
    const held = heldHands({ computer: { groups: ["screen"], call: async () => {
      shots += 1;
      if (shots === 1) shotStarted();
      else secondShotStarted();
      await (shots === 1 ? released : releasedSecond);
      return { png: "AA==" };
    } } }, hold);
    const look = { name: "look", replaySafe: true, run: async () => JSON.stringify(await held.computer.call("screenshot", {})) };
    // Two looks: the second is the agent's next call, parked while the person holds the desktop. (A run whose agent
    // answers instead waits at its end for the hand-back: startEnding.)
    const spec = piAdapterSpec({ script: [{ call: "look" }, { call: "look" }, { say: "done" }], tools: { look }, hooks: quiet });
    await begin(createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), agentId: "agent-1", computer: { kind: "desktop", hold } })));
    await inShot;
    return { hold, letGo, letGoSecond, inSecondShot };
  };
  /** The run on a runner whose agent looks once and then answers in plain text: its look waits inside the shot until
   *  `letGo`, so the person's take meets it, and the agent's answer comes while the person holds the desktop. The spec's
   *  release (the run's end lets its computer go there) records who drove at that moment and closes the hold, as
   *  computerForClaim's release does. `idleMs`: the hold's idle bound. */
  const startEnding = async ({ idleMs, endStep } = {}) => {
    const hold = computerHold(idleMs === undefined ? {} : { idleMs });
    const ends = [];
    hold.on((event) => event.type === "state" && event.ended && ends.push(event.ended));
    let shotStarted;
    const inShot = new Promise((resolve) => (shotStarted = resolve));
    let letGo;
    const released = new Promise((resolve) => (letGo = resolve));
    const held = heldHands({ computer: { groups: ["screen"], call: async () => { shotStarted(); await released; return { png: "AA==" }; } } }, hold);
    const look = { name: "look", replaySafe: true, run: async () => JSON.stringify(await held.computer.call("screenshot", {})) };
    const spec = piAdapterSpec({ script: [{ call: "look" }, { say: "done" }], tools: { look }, hooks: quiet });
    const releases = [];
    await begin(createAdapterLoop(async (claim, run) => {
      const base = await spec(claim, run);
      return {
        ...base, agentId: "agent-1", computer: { kind: "desktop", hold },
        // The end-of-run step, the test's own: it runs after the wait for the hand-back, before the end and the release.
        ...(endStep ? { endOfRun: endStep } : {}),
        release: async () => {
          releases.push({ state: hold.state(), ends: [...ends] });
          hold.close();
          await base.release?.();
        },
      };
    }));
    await inShot;
    // The run's end commits its row (ended, no runner) before the loop's teardown lets the desktop go, so a read of the
    // ended row is no sign the release ran: wait for the release itself.
    const whenReleased = async () => {
      await eventually(() => releases.length > 0);
      return releases;
    };
    return { hold, letGo, releases, ends, whenReleased };
  };
  /** The run on a runner, its agent asking for the person on its desktop (computer_request_handoff's port, Hands.handoff):
   *  its tool's result is the answer's outcome. */
  const startAsking = async () => {
    const hold = computerHold();
    const held = heldHands({ computer: { groups: ["screen"], call: async () => ({ png: "AA==" }) } }, hold);
    const handoff = { name: "handoff", replaySafe: false, run: async (_args, signal) => (await held.handoff.ask({ instruction: "Type the bank's code", completion_condition: "the statements show" }, signal)).outcome };
    const spec = piAdapterSpec({ script: [{ call: "handoff" }, { say: "done" }], tools: { handoff }, hooks: quiet });
    await begin(createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), agentId: "agent-1", computer: { kind: "desktop", hold } })));
    return { hold };
  };
  /** The run on a runner, its agent asking for the person in its browser, as the browser host commits the ask (the
   *  agent.handover entry), its call waiting until the test lets it go. */
  const startBrowserAsking = async (ask) => {
    let commit;
    let letGo;
    const waiting = new Promise((resolve) => (letGo = resolve));
    const handoff = {
      name: "handoff", replaySafe: false,
      run: async (_args, signal) => {
        await commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: "agent.handover", data: ask }), ctx);
        return await new Promise((resolve) => {
          waiting.then(resolve);
          signal?.addEventListener("abort", () => resolve("cut"), { once: true });
        });
      },
    };
    const spec = piAdapterSpec({ script: [{ call: "handoff" }, { say: "done" }], tools: { handoff }, hooks: quiet });
    await begin(createAdapterLoop(async (claim, run) => ({ ...(await spec(claim, run)), agentId: "agent-1", harnessReady: (given) => (commit = given) })));
    return { letGo };
  };
  /** The run read, as GET /v2/runs/{id} answers it over the store. */
  const read = () => viewOverStore(server, "run-1", { origin: "http://127.0.0.1:1", serverSecrets: () => [] });
  /** The run read's computer.state, as GET /v2/runs/{id} adds it to the read (runComputerRead). */
  const computerState = async () => (await runComputerRead(server, "run-1", await read())).computer?.state;
  const ended = () => until(async () => {
    const row = await server.runs.get("run-1");
    return row.state === "ended" && row.runner === null && row;
  }, "the run ended");
  /** The run's row once it is no longer running, or once `check()` holds while it still runs: whichever comes first. */
  const runningUntil = (check, what) => until(async () => {
    const row = await server.runs.get("run-1");
    if (row.state !== "running" && row.state !== "queued") return { over: row };
    return (await check()) && { running: row };
  }, what);
  return { hung, route, answer, hold, live, restart, rows, holdEntries, start, startEnding, startPerClaim, lapse, startAsking, startBrowserAsking, read, computerState, until, ended, runningUntil, server: () => server };
}

test("a person takes over a runner run's desktop and hands it back: the take waits out the agent's call in flight, the run read's computer.state is taken_over while the person holds it, and the Timeline says both at their own times", async (t) => {
  const world = await setup(t);
  // The agent's second look waits in its shot, so the run is still going when the read after the hand-back is made.
  const run = await world.start({ second: true });
  await world.until(world.live, "the desktop is live in the server's read");
  assert.equal(await world.hold(), "agent");
  assert.equal(await world.computerState(), "ready", "the run read: the agent drives its desktop");

  // The take: written, and pending while the agent's look is still in the shot.
  assert.deepEqual(await world.route("takeOverRunComputer"), { hold: "pending" }, "the person's take waits for the agent's call in flight");
  await world.until(async () => (await world.hold()) === "pending" && run.hold.state() === "pending", "the runner applied the take: pending");
  assert.equal(await world.computerState(), "ready", "the run read: a pending take is not a take yet");
  run.letGo();
  await world.until(async () => (await world.hold()) === "person", "the person holds the desktop once the call ended");
  assert.equal(await world.computerState(), "taken_over", "the run read: the person holds the desktop");

  // The hand-back: written, applied, and the agent drives again.
  const back = await world.route("handBackRunComputer");
  assert.ok(back.hold === "person" || back.hold === "agent", `the answer is who drives: ${JSON.stringify(back)}`);
  await world.until(async () => (await world.hold()) === "agent" && run.hold.state() === "agent", "the desktop is the agent's again");
  await run.inSecondShot;
  assert.equal(await world.computerState(), "ready", "the run read: the agent's again after the hand-back");
  run.letGoSecond();
  await world.ended();
  const said = await world.rows();
  const took = said.indexOf("You took over the desktop");
  const gave = said.indexOf("You handed the desktop back");
  assert.ok(took >= 0 && gave > took, `the Timeline says the take, then the hand-back:\n${said.join("\n")}`);
});

/** Until `check()` holds, read again after each turn of the timers, with no deadline of its own: the test's timeout is
 *  the bound, so a slow machine is slow, never a failure. */
async function eventually(check) {
  while (!(await check())) await new Promise((resolve) => setTimeout(resolve, 20));
}

/** The run's hold changes as the runner commits them (onComputerHold, in this process: the test's runner is), kept from
 *  the moment of the call; `next(match)` resolves with the first change, from the start, that `match` takes and no earlier
 *  call took. No clock: a wait is on the change itself. */
function holdChanges(t, runId) {
  const seen = [];
  let used = 0;
  const waiting = [];
  const off = onComputerHold(runId, (change) => {
    seen.push(change);
    for (const waiter of [...waiting]) waiter();
  });
  t.after(off);
  return {
    next: (match) => new Promise((resolve) => {
      const look = () => {
        const at = seen.findIndex((change, index) => index >= used && match(change));
        if (at < 0) return false;
        used = at + 1;
        waiting.splice(waiting.indexOf(look), 1);
        resolve(seen[at]);
        return true;
      };
      waiting.push(look);
      look();
    }),
  };
}

test("two hand-backs of one take-over: the first wins, the second is a 409 in words, and only one hand-back is written to the Timeline", { timeout: 120_000 }, async (t) => {
  const world = await setup(t);
  const changes = holdChanges(t, "run-1");
  const run = await world.start();
  await eventually(world.live);
  // The take, applied by the runner while the agent's look is in flight (pending), and only then the look ends: the take
  // is the person's once it does. Each wait is on the hold's own change, never on a deadline.
  await world.route("takeOverRunComputer");
  await changes.next((change) => change.state === "pending");
  run.letGo();
  await changes.next((change) => change.state === "person");
  assert.equal(await world.hold(), "person", "the person holds the desktop");

  const [first, second] = await Promise.all([world.answer("handBackRunComputer"), world.answer("handBackRunComputer")]);
  const won = [first, second].filter((answer) => answer.view);
  const lost = [first, second].filter((answer) => !answer.view);
  assert.equal(won.length, 1, `one hand-back wins: ${JSON.stringify([first, second])}`);
  assert.equal(lost.length, 1);
  assert.deepEqual({ status: lost[0].status, code: lost[0].code }, { status: 409, code: "handoff_answered" });
  assert.equal(lost[0].message, "The desktop was already handed back to the agent.");
  // A third, once the runner applied the first: the take is over, in the same words.
  await changes.next((change) => change.state === "agent" && change.ended === "given");
  assert.equal(await world.hold(), "agent", "the desktop is the agent's again");
  const late = await world.answer("handBackRunComputer");
  assert.deepEqual({ status: late.status, code: late.code }, { status: 409, code: "handoff_answered" });
  await eventually(async () => { const row = await world.server().runs.get("run-1"); return row?.state === "ended" && row.runner === null; });
  assert.equal((await world.rows()).filter((row) => row === "You handed the desktop back").length, 1, "one hand-back on the Timeline");
});

test("a take-over survives a server restart: it is read from the store, never from the server's memory, and the new server hands it back", async (t) => {
  const world = await setup(t);
  const run = await world.start();
  await world.until(world.live, "the desktop is live");
  await world.route("takeOverRunComputer");
  // The take is the runner's to apply (the route only wrote the command): let the look end only once the hold is pending.
  await world.until(async () => run.hold.state() === "pending", "the runner applied the take: pending");
  run.letGo();
  await world.until(async () => (await world.hold()) === "person", "the person holds the desktop");

  await world.restart();
  assert.equal(await world.hold(), "person", "the new server reads the take-over");
  assert.equal(await world.live(), true);
  // Taking it again is the same answer: one take is in force, and nothing new is written.
  assert.deepEqual(await world.route("takeOverRunComputer"), { hold: "person" });
  await world.route("handBackRunComputer");
  await world.until(async () => (await world.hold()) === "agent" && run.hold.state() === "agent", "the new server's hand-back reached the runner");
  await world.ended();
  const said = await world.rows();
  assert.equal(said.filter((row) => row === "You took over the desktop").length, 1, `one take on the Timeline:\n${said.join("\n")}`);
});

test("the agent's ask on its desktop: the run waits on it with pending kind computer and the Timeline says so; the hand-back's answer is the first, the agent gets it, and a different second answer is 409 in words", async (t) => {
  const world = await setup(t);
  await world.startAsking();
  const waiting = await world.until(async () => {
    const view = await world.read();
    return view?.pending?.kind === "computer" && view;
  }, "the run reads waiting on the person's hand-back");
  assert.deepEqual([waiting.status, waiting.state], ["input_required", "waiting"]);
  const { asked_at, expires_at, ...pending } = waiting.pending;
  assert.deepEqual(pending, { kind: "computer", computer: "desktop", instruction: "Type the bank's code", completion_condition: "the statements show" });
  assert.equal(Date.parse(expires_at) - Date.parse(asked_at), 15 * 60_000, "the default wait, the longest");
  assert.ok((await world.rows()).includes("Waiting for you: Type the bank's code"));

  const done = await world.route("handBackRunComputer", { outcome: "done" });
  assert.deepEqual(done, { hold: "agent", outcome: "done" });
  const again = await world.answer("handBackRunComputer", { outcome: "cancelled" });
  assert.deepEqual(again, { status: 409, code: "handoff_answered", message: "The agent's hand-over was already answered done." });
  await world.ended();
  const said = await world.rows();
  assert.ok(said.includes("Done: the owner answered the agent's request."), `the answer on the Timeline:\n${said.join("\n")}`);
  assert.equal((await world.read()).pending, null, "the run waits on nothing once it ended");
});

test("the runner's change signal (onComputerHold): a take-over row, then a hand-back row, are seen pending, person, then agent ended given, each after its journal entry; unsubscribed, nothing more", async (t) => {
  const world = await setup(t);
  // The second look waits too, so the run is still going (its desktop up) after the hand-back.
  const run = await world.start({ second: true });
  await world.until(world.live, "the desktop is live");
  const still = [];
  const stays = onComputerHold("run-1", (event) => still.push(event));
  t.after(stays);
  const seen = [];
  const checks = [];
  const off = onComputerHold("run-1", (event) => {
    seen.push(event);
    // Fired after the entry is committed: the journal already has it.
    checks.push(world.holdEntries().then((states) => states.includes(event.state)));
  });
  await world.route("takeOverRunComputer");
  await world.until(async () => seen.length === 1, "pending is signalled");
  run.letGo();
  await world.until(async () => seen.length === 2, "person is signalled");
  await world.route("handBackRunComputer");
  await world.until(async () => seen.length === 3, "the hand-back is signalled");
  assert.deepEqual(seen, [
    { state: "pending" },
    { state: "person", message: "You took over the desktop" },
    { state: "agent", ended: "given", message: "You handed the desktop back" },
  ]);
  assert.deepEqual(await Promise.all(checks), [true, true, true], "each after its journal entry exists");
  off();
  // A second take while the second look is in flight: another listener hears it, the unsubscribed one does not. The look
  // must be inside its shot when the take lands; a take with no call in flight goes straight to person, never pending.
  await world.until(async () => run.hold.state() === "agent" && (await world.hold()) === "agent", "the desktop is the agent's again");
  await run.inSecondShot;
  await world.route("takeOverRunComputer");
  await world.until(async () => still.length === 4, "the second take is signalled to the listener still subscribed");
  assert.equal(still[3].state, "pending");
  assert.equal(seen.length, 3, "unsubscribed: no more calls");
  run.letGoSecond();
  await world.until(async () => (await world.hold()) === "person", "the person holds it again");
  await world.route("handBackRunComputer");
  await world.ended();
  assert.equal(seen.length, 3);
});

test("a change a run's own process committed (Held.computerHold) is signalled on its runner as data: its state, end and cut words; anything else is dropped", () => {
  const seen = [];
  const off = onComputerHold("run-9", (event) => seen.push(event));
  const cut = (text) => text.replaceAll("not-a-secret", "[cut]");
  for (const change of [
    { state: "person", message: "You took over the desktop not-a-secret" },
    { state: "agent", ended: "given", message: "You handed the desktop back", extra: 1 },
    { state: "driving" },
    { state: "agent", ended: "lost" },
    { state: "person", message: 7 },
    null,
    "person",
  ]) heardComputerHold("run-9", change, cut);
  off();
  assert.deepEqual(seen, [
    { state: "person", message: "You took over the desktop [cut]" },
    { state: "agent", ended: "given", message: "You handed the desktop back" },
  ]);
});

test("a browser ask answered through /computer/hand-back is the one answer the /browser path reads: the agent's hand-over entry says done, and /browser's different answer is 409", async (t) => {
  const world = await setup(t, { computer: { kind: "browser", provider: "browserbase" } });
  const ask = {
    state: "waiting", id: `ask${"1".padStart(29, "0")}`, session: "ar-run-1-1", instruction: "Sign in to the site", completion_condition: "the account shows",
    asked_at: new Date(Date.now() - 1000).toISOString(), expires_at: new Date(Date.now() + 14 * 60_000).toISOString(), reason: "Sign in to the site",
  };
  const run = await world.startBrowserAsking(ask);
  await world.until(async () => handBackTarget(await runEntries(world.server(), "run-1", ctx), await world.server().commands("run-1", 0))?.id === ask.id, "the browser ask is in the journal");
  assert.deepEqual(await world.route("handBackRunComputer", { outcome: "done" }), { hold: "agent", outcome: "done" });
  // The /browser path reads the same answer: the browser_hand_back row the runner applies, then its journal entry.
  await world.until(async () => (await runEntries(world.server(), "run-1", ctx)).some((entry) => entry.kind === "agent.handover" && entry.data?.state === "done" && entry.data?.id === ask.id), "the runner committed the answer");
  const entries = () => runEntries(world.server(), "run-1", ctx);
  const target = handBackTarget(await entries(), await world.server().commands("run-1", 0));
  assert.deepEqual([target.id, target.answer], [ask.id, "done"], "the /browser path's read");
  // POST /browser/hand-back's own call, a different answer: 409 in its words.
  const browser = await browserHandBack(world.server(), "run-1", "cancelled", target, Date.now(), entries).then(() => undefined, (error) => [error.status, error.code, error.message]);
  assert.deepEqual(browser, [409, "handoff_answered", "The agent's hand-over was already answered done."]);
  run.letGo("handed back");
  await world.ended();
});

/** The person takes the run's desktop while the agent's look is in the shot, and holds it once the look is over: the
 *  agent's next step is its plain answer. */
async function heldWhileAnswering(world, run) {
  await world.until(world.live, "the desktop is live in the server's read");
  assert.deepEqual(await world.route("takeOverRunComputer"), { hold: "pending" });
  await world.until(async () => run.hold.state() === "pending", "the runner applied the take: pending");
  run.letGo();
  await world.until(async () => (await world.hold()) === "person", "the person holds the desktop once the look ended");
}

test("the agent answers while the person holds its desktop: the run waits for the hand-back, saying why on the Timeline, and only then ends and lets the desktop go (#2134)", { timeout: 120_000 }, async (t) => {
  const world = await setup(t);
  const run = await world.startEnding();
  await heldWhileAnswering(world, run);
  const words = holdWords("desktop");
  const seen = await world.runningUntil(async () => (await world.rows()).includes(words.ending), "the run says it waits for the hand-back");
  assert.ok(seen.running, `the run ended under the person's hand (${seen.over?.state}: ${seen.over?.summary}), its desktop let go while they held it: ${JSON.stringify(run.releases)}`);
  assert.equal(run.hold.state(), "person", "the person still holds the desktop");
  assert.deepEqual(run.releases, [], "the desktop is not let go while the person holds it");

  await world.route("handBackRunComputer");
  await world.ended();
  assert.deepEqual(await run.whenReleased(), [{ state: "agent", ends: ["given"] }], "let go once, after the hand-back");
  const said = await world.rows();
  const [took, waiting, gave] = [said.indexOf(words.taken), said.indexOf(words.ending), said.indexOf(words.ended.given)];
  assert.ok(took >= 0 && waiting > took && gave > waiting, `the Timeline says the take, the wait, then the hand-back:\n${said.join("\n")}`);
});

test("a forgotten take-over does not hold the run forever: the hold's idle bound gives the desktop back, and the run ends (#2134)", { timeout: 120_000 }, async (t) => {
  const world = await setup(t);
  const run = await world.startEnding({ idleMs: 1_500 });
  await heldWhileAnswering(world, run);
  await world.ended();
  assert.deepEqual(await run.whenReleased(), [{ state: "agent", ends: ["idle"] }], "let go once the idle bound gave the desktop back, never under the person's hand");
  const said = await world.rows();
  const words = holdWords("desktop");
  const [waiting, idle] = [said.indexOf(words.ending), said.indexOf(words.ended.idle)];
  assert.ok(idle >= 0 && (waiting < 0 || idle > waiting), `the Timeline says the desktop went back for no input, after any wait:\n${said.join("\n")}`);
});

test("a stop while the run waits for the hand-back ends it stopped at once, and the desktop's take ends released (#2134)", { timeout: 120_000 }, async (t) => {
  const world = await setup(t);
  const run = await world.startEnding();
  await heldWhileAnswering(world, run);
  const words = holdWords("desktop");
  const seen = await world.runningUntil(async () => (await world.rows()).includes(words.ending), "the run says it waits for the hand-back");
  assert.ok(seen.running, `the run waits for the hand-back: ${seen.over?.state}`);
  await world.server().command("run-1", { kind: "cancel", body: {} });
  const row = await world.until(async () => {
    const now = await world.server().runs.get("run-1");
    return now.state !== "running" && now.runner === null && now;
  }, "the run's stop");
  assert.equal(row.state, "stopped", JSON.stringify({ state: row.state, summary: row.summary }));
  assert.deepEqual(await run.whenReleased(), [{ state: "person", ends: [] }], "the stop lets the desktop go with the person's take in force");
  assert.deepEqual(run.ends, ["released"], "the release ends the take released");
});

test("a message while the run waits for the hand-back is not placed, so no turn starts that the run's end would cut; the end opens the run again with it (#2134 review)", { timeout: 120_000 }, async (t) => {
  const world = await setup(t);
  const run = await world.startEnding();
  await heldWhileAnswering(world, run);
  const words = holdWords("desktop");
  const seen = await world.runningUntil(async () => (await world.rows()).includes(words.ending), "the run says it waits for the hand-back");
  assert.ok(seen.running, `the run waits for the hand-back: ${seen.over?.state}`);
  // Rows are handed to the run in order: the message meets the wait, then the hand-back ends it.
  const message = await world.server().command("run-1", { kind: "steer", body: { text: "one more thing" } });
  await world.route("handBackRunComputer");
  // The message was left untaken for the run's end (no turn placed into the ending claim), and that end opened the run
  // again with it: the next claim takes it as a new turn, and the run ends again on that turn's answer.
  assert.deepEqual(await run.whenReleased(), [{ state: "agent", ends: ["given"] }], "the ending claim let the desktop go handed back");
  const row = await world.ended();
  assert.equal(row.state, "ended");
  const left = (await world.server().commands("run-1", 0)).find((command) => command.id === message.id);
  assert.ok(left.takenAt !== null && left.refused === null, `the message ran as the reopened run's turn, never refused: ${JSON.stringify(left)}`);
});

test("a take-over after the hand-back, while the run's end-of-run step runs, is refused in words, and the release never cuts a take (#2134 review)", { timeout: 120_000 }, async (t) => {
  const world = await setup(t);
  let stepStarted;
  const inStep = new Promise((resolve) => (stepStarted = resolve));
  let finishStep;
  const stepDone = new Promise((resolve) => (finishStep = resolve));
  const run = await world.startEnding({ endStep: async () => { stepStarted(); await stepDone; return { also: [] }; } });
  world.hung.push(() => finishStep());
  await heldWhileAnswering(world, run);
  const words = holdWords("desktop");
  const seen = await world.runningUntil(async () => (await world.rows()).includes(words.ending), "the run says it waits for the hand-back");
  assert.ok(seen.running, `the run waits for the hand-back: ${seen.over?.state}`);
  await world.route("handBackRunComputer");
  await inStep;
  // The desktop is the agent's again and the run looks back before its end: a take now would be cut by the release.
  await world.until(async () => (await world.hold()) === "agent", "the server reads the hand-back");
  await world.route("takeOverRunComputer");
  const take = (await world.server().commands("run-1", 0)).filter((command) => command.kind === "computer_take_over").at(-1);
  const refused = await world.until(async () => (await world.server().commands("run-1", 0)).find((command) => command.id === take.id)?.refused, "the runner refuses the take-over row");
  assert.equal(refused, "The agent is done and the run is ending, so its desktop can't be taken over now.");
  assert.equal(run.hold.state(), "agent", "nothing was taken");
  finishStep();
  await world.ended();
  assert.deepEqual(await run.whenReleased(), [{ state: "agent", ends: ["given"] }], "released once, with the agent driving: no take was cut");
});

/** The person's take while the agent answers, then the run's claim lost by its runner (`how`: "crash", the runner
 *  killed, nothing of it released or written; "lapse", its lease run out while it lives, so it finds the claim gone
 *  and lets its computer go) and taken by another runner, whose start lets the earlier claim's computer go. */
async function takeThenLoseClaim(world, how) {
  // Both runners on a long lease: the lapse is forced through the store, never waited for, and no stall of this
  // process loses a claim on its own.
  const run = await world.startPerClaim({ leaseMs: 30_000, renewEveryMs: 150, stopMarginMs: 200 });
  await heldWhileAnswering(world, run);
  const words = holdWords("desktop");
  const seen = await world.runningUntil(async () => (await world.rows()).includes(words.ending), "the run says it waits for the hand-back");
  assert.ok(seen.running, `the run waits for the hand-back: ${seen.over?.state}`);
  const take = (await runEntries(world.server(), "run-1", ctx)).findLast((entry) => entry.kind === "computer.hold" && entry.data?.state === "person")?.data.take;
  if (how === "crash") run.first.kill();
  await world.lapse();
  await run.second({ name: "runner-b" });
  return { run, take, words };
}

for (const how of ["crash", "lapse"]) {
  test(`a ${how} of the runner that held the run during a take: the next claim's computer is a new one, so the take ends released, once, and the person reads why on the Timeline; the run goes on with the agent and ends, and a hand-back of that take is refused in words (#2134)`, { timeout: 120_000 }, async (t) => {
    const world = await setup(t);
    const { run, take, words } = await takeThenLoseClaim(world, how);
    const row = await world.ended();
    assert.equal(row.state, "ended", "the run went on with the agent, and its answer ended it");
    const ends = (await runEntries(world.server(), "run-1", ctx)).filter((entry) => entry.kind === "computer.hold" && entry.data?.ended);
    assert.deepEqual(ends.map((entry) => [entry.data.take, entry.data.ended]), [[take, "released"]], "the take ended released, once");
    const said = await world.rows();
    assert.equal(said.filter((summary) => summary === words.ended.released).length, 1, `the Timeline says why, once:\n${said.join("\n")}`);
    assert.ok(said.indexOf(words.ended.released) > said.indexOf(words.taken), "after the take");
    assert.equal(await world.hold(), "agent");
    assert.equal(run.holds[1].state(), "agent", "the new computer is the agent's");
    const second = (await run.whenReleased(2)).filter((release) => release.claim === 2);
    assert.deepEqual(second, [{ claim: 2, state: "agent", ends: [] }], "the second claim lets its own computer go at the run's end, with nothing taken on it");
    const handBack = await world.answer("handBackRunComputer");
    assert.equal(handBack.status, 409, JSON.stringify(handBack));
  });
}
