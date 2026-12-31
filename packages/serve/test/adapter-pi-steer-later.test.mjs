// pi through the adapter loop: a person's steer that reaches the loop as the run parks (its journal sealed on the ask) is
// left for the resume, not refused for good: answered `later`, the row stays untaken while the run waits on its approval,
// and the resume the approval wakes takes it. Made certain: the steer's first delivery is held until the runner says the run is released parked (its
// "released" event, after the park's flush and release), so the loop's journal is sealed when the steer arrives, whatever
// the machine's load: no poll and no wait on a clock. A person's message is never lost at a park, so this case is kept.
// The adapter loop's twin of runner-loop-steer-later.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { closeOpenSessions, piAdapterSubject } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalRecords } = await import("../dist/runner/journal-reader.js");
const { suiteTools } = await import("../dist/runner/conformance/harness.js");
// One runner that never loses its claim (it parks and resumes the run itself): a lease no stall of a loaded machine runs
// out, so the steer's row is answered by this run's own park and resume, never by a takeover.
// endWaitMs: how long the park's end waits for the steer's held delivery before it writes (and drops that delivery's answer).
// Only a bound, so short: the steer's row is answered by the park and the resume whatever the wait.
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30, endWaitMs: 1 };
after(closeOpenSessions);

test("pi through the adapter: a steer that reaches the loop as the run parks is taken by the resume, never refused", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  const { tools } = suiteTools();
  // The run's first ask parks only once the steer has entered the original loop's delivery: the steer is in flight, held
  // before the loop, when the run parks, so the steer meets a loop whose journal is sealed, never a resume that has not
  // yet started.
  let steerEntered = () => {};
  const entered = new Promise((resolve) => (steerEntered = resolve));
  let askedOnce = false;
  const hooks = { beforeIntent: async () => {}, beforeResult: async () => { if (!askedOnce) { askedOnce = true; await entered; } } };
  const inner = piAdapterSubject.createLoop({ script: [{ call: "asked" }, { say: "done" }], tools, hooks });
  let held = false;
  let loops = 0;
  let parkedNow = () => {};
  const parked = new Promise((resolve) => (parkedNow = resolve));
  const onEvent = (event) => {
    if (event.type === "released" && event.runId === "run-1" && event.end === "parked") parkedNow();
  };
  const createLoop = (deps) => {
    const loop = inner(deps);
    const original = ++loops === 1;
    return {
      ...loop,
      // The first steer, to the original loop, is handed over only once the run is released parked: the loop's journal is
      // sealed by then.
      command: async (command) => {
        if (command.kind === "steer" && original && !held) {
          held = true;
          steerEntered();
          await parked;
        }
        return loop.command(command);
      },
    };
  };
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", onEvent, ...TIMING });
  t.after(() => runner.close());
  await until(async () => (await opened.server.runs.get("run-1")).state === "running", "the run claimed");
  const steer = await sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "and check the weekend too" } });
  await parked;
  const commandNow = async () => (await opened.server.commands("run-1", steer.id - 1)).find((command) => command.id === steer.id);
  assert.deepEqual([(await commandNow()).takenAt, (await commandNow()).refused], [null, null], "the message waits with the run");
  const { entries } = await journalRecords(opened.server.readJournal("run-1"), BACKGROUND_CONTEXT);
  await sendCommand(opened.server, "run-1", { kind: "approve", body: { approval: entries.find((entry) => entry.kind === "agentrun.ask").data.callId } });
  const row = await until(async () => {
    const now = (await opened.server.commands("run-1", steer.id - 1)).find((command) => command.id === steer.id);
    return now.takenAt !== null && now;
  }, "the steer row answered", 15_000).catch(async (error) => {
    const now = (await opened.server.commands("run-1", steer.id - 1)).find((command) => command.id === steer.id);
    throw new Error(`${error.message}: the steer row is ${JSON.stringify(now)}, the run ${JSON.stringify(await opened.server.runs.get("run-1"))}`);
  });
  assert.equal(held, true, "the steer's first delivery was held until the run parked");
  assert.equal(row.refused, null, `the steer was taken by the resume, not refused: ${JSON.stringify(row)}`);
});

test("pi through the adapter: a message that reaches the loop after a person's stop is the run's next turn", async (t) => {
  const opened = await stores({ runners: 1 });
  await queue(opened.server, "run-1");
  // The turn is at work as the stop comes.
  const { tools, slowStarted } = suiteTools();
  const inner = piAdapterSubject.createLoop({ script: [{ call: "slow" }, { say: "done" }], tools, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } });
  let later;
  const createLoop = (deps) => {
    const loop = inner(deps);
    return {
      ...loop,
      stop: async (reason) => {
        if (reason.kind !== "command" || later) return loop.stop(reason);
        // Written before the loop is told to stop: once the run has ended, a message comes by its reopening.
        const row = await opened.server.command("run-1", { kind: "steer", body: { text: "and the weekend" } });
        const done = loop.stop(reason);
        later = await loop.command(row);
        return done;
      },
    };
  };
  const runner = startRunner({ store: opened.runners[0], createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  await slowStarted;
  await sendCommand(opened.server, "run-1", { kind: "stop" });
  await until(async () => (await opened.server.commands("run-1", 0)).some((row) => row.kind === "steer" && row.takenAt !== null), "the message taken", 15_000);
  assert.ok("later" in later, JSON.stringify(later));
  const { entries } = await journalRecords(opened.server.readJournal("run-1"), BACKGROUND_CONTEXT);
  const end = entries.findIndex(({ kind }) => kind === "agentrun.end"), said = entries.findIndex((entry) => entry.kind === "pi.user" && JSON.stringify(entry).includes("and the weekend"));
  assert.ok(end >= 0 && said > end, `the message stands after the stopped end: ${end}, ${said}`);
});
