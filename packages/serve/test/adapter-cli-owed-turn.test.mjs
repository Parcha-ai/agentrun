// A CLI run ends when its session has no turn left open (AdapterSession.owedTurn), not at the first turn that ended: the
// run waits for that turn, sends nothing for it, and its end is the run's. One that nothing runs any more fails the run in
// plain words. The CLI is a scripted stand-in, over the real loop, runner and store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { TURN_UNANSWERED } from "@parcha/agentrun-kernel";
import * as cap from "@parcha/agentrun-kernel/kernel/cap";
import { observed, queue, recorder, release, sleep, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const { journalRecords, messagesOf } = await import("../dist/runner/journal-reader.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const hooks = { beforeIntent: async () => {}, beforeResult: async () => {} };
const MODEL = { id: "stand-in-model", api: "openai-responses", price: { input: 1, output: 1 }, outputCeiling: 4_096 };

/** One request of `models`, at $0.002, booked. */
async function request(models) {
  const ticket = await models.beforeRequest({ key: "root", label: "root", model: MODEL.id, turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1_000, outputTokensAsked: 1_000, outputTokensLeast: 1_000 });
  await models.afterRequest({ input: 1_000, output: 1_000, cacheRead: 0, usd: 0.002 }, ticket);
}

/** A run whose CLI answers its input and then still has a turn: `owed(state)` is what its session says of it, once
 *  (undefined: nothing). `state.finish(end, text)` ends that turn. */
async function run(t, { owed, capUsd } = {}) {
  const opened = await stores({ runners: 2 });
  const state = { ...opened, sent: [], asked: 0, recovered: 0, interrupts: 0 };
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      state.io = io;
      const kinds = (await io.writer.read()).map((record) => record.kind);
      let phase = kinds.includes("stand-in.open") && !kinds.includes("stand-in.closed") ? "open_turn" : kinds.length ? "idle" : "new";
      let turn;
      const says = (end, text) => {
        if (text) io.onEvent({ type: "text", delta: text });
        io.onEvent({ type: "turn_end", ...end });
        return end;
      };
      return {
        get state() { return phase; },
        async send(text) {
          state.sent.push(text);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          turn = (async () => (capUsd && (await request(io.models)), says({ status: "completed" }, `Answer ${state.sent.length}.`)))();
        },
        async recover() {
          state.recovered += 1;
          await io.writer.append([{ kind: "stand-in.closed", data: null }]);
          phase = "idle";
          turn = Promise.resolve().then(() => says({ status: "completed" }, "Answered after the restart."));
        },
        async settleOpenTurn() { phase = "idle"; },
        turnEnd: () => turn,
        ...(owed ? { owedTurn: () => {
          state.asked += 1;
          if (state.asked > 1) return undefined;
          return (turn = owed(state, { says, open: () => new Promise((resolve) => { state.finish = (end, text) => resolve(says(end, text)); }) }));
        } } : {}),
        async interrupt() {
          state.interrupts += 1;
          state.finish?.({ status: "interrupted" });
        },
        async close() {},
      };
    },
  };
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop(() => ({
    adapter, hooks, record: "loop", input: "Go.", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    ...(capUsd ? { cap: { capUsd, park: cap.parkOf, checkRaise: cap.checkRaise, followUpOf: cap.followUpOf } } : {}),
    runCap: { capUsd: () => capUsd, modelOf: () => (capUsd ? MODEL : undefined) },
  }));
  const runners = [];
  state.start = (n) => runners.push(startRunner({ store: observed(opened.runners[n], recorder()), createLoop, name: `runner-${n}`, ...TIMING })) && runners.at(-1);
  state.start(0);
  t.after(async () => {
    await Promise.all(runners.map((one) => one.close().catch(() => {})));
    await release(opened);
  });
  state.runners = runners;
  state.row = () => opened.server.runs.get("run-1");
  state.settled = () => until(async () => {
    const row = await state.row();
    return !["queued", "running"].includes(row.state) && row.runner === null && row;
  }, "the run settled", 20_000);
  state.said = async () => messagesOf(await journalRecords(opened.server.readJournal("run-1"), BACKGROUND_CONTEXT)).filter((one) => one.role === "model").map((one) => one.text);
  state.waiting = () => until(() => state.finish, "the run waiting for the turn", 20_000);
  return state;
}
const open = (_state, turn) => turn.open();

test("a run whose session still has a turn waits for it, and sends nothing: that turn's answer is the run's", async (t) => {
  const at = await run(t, { owed: open });
  await at.waiting();
  await sleep(300);
  assert.deepEqual([(await at.row()).state, at.sent], ["running", ["Go."]], "the run has not ended");
  at.finish({ status: "completed" }, "The last answer.");
  assert.equal((await at.settled()).state, "ended");
  assert.deepEqual([await at.said(), at.sent, at.asked], [["Answer 1.", "The last answer."], ["Go."], 2]);
});

test("the turn waited for fails: the run fails in its words, the answer before it kept", async (t) => {
  const at = await run(t, { owed: open });
  await at.waiting();
  at.finish({ status: "failed", error: "the model call failed" });
  const row = await at.settled();
  assert.deepEqual([row.state, row.summary, await at.said(), at.sent], ["failed", "the model call failed", ["Answer 1."], ["Go."]]);
});

test("a turn nothing runs any more fails the run at once, in plain words, the answer before it kept and nothing sent again", async (t) => {
  const at = await run(t, { owed: async (_state, { says }) => says({ status: "failed", error: TURN_UNANSWERED }) });
  const row = await at.settled();
  assert.deepEqual([row.state, row.summary], ["failed", "The last message may not have been answered."]);
  await sleep(300);
  assert.deepEqual([(await at.row()).state, await at.said(), at.sent, at.asked], ["failed", ["Answer 1."], ["Go."], 1]);
});

for (const [name, owed] of [["whose session has no turn left", () => undefined], ["whose harness cannot tell", undefined]]) {
  test(`a run ${name} ends at its turn's end, as before`, async (t) => {
    const at = await run(t, { owed });
    assert.equal((await at.settled()).state, "ended");
    assert.deepEqual([await at.said(), at.sent, at.asked], [["Answer 1."], ["Go."], owed ? 1 : 0]);
  });
}

test("a stop while the run waits ends it stopped", async (t) => {
  const at = await run(t, { owed: open });
  await at.waiting();
  await sendCommand(at.server, "run-1", { kind: "stop" });
  const row = await at.settled();
  assert.deepEqual([row.outcome ?? row.state, at.interrupts, at.sent], ["stopped", 1, ["Go."]]);
});

test("a runner lost while the run waits: the next one goes on with that turn, and the input is sent once", async (t) => {
  const at = await run(t, { owed: (state, { open: opened }) => (state.io.writer.append([{ kind: "stand-in.open", data: null }]).then(() => (state.written = true)), opened()) });
  await at.waiting();
  await until(() => at.written, "the turn on the record");
  // Closed, not killed: its lease is given back at once.
  await at.runners[0].close();
  at.start(1);
  const row = await at.settled();
  assert.deepEqual([row.state, at.recovered, at.sent], ["ended", 1, ["Go."]]);
  assert.deepEqual((await at.said()).at(-1), "Answered after the restart.");
});

test("the cap reached while the run waits: the run waits for a raise, as at its cap, and each request is booked once", async (t) => {
  const at = await run(t, { capUsd: 0.003, owed: async (state, { says }) => {
    const refused = await request(state.io.models).then(() => undefined, (error) => error);
    state.refused = refused;
    return says({ status: "failed", error: String(refused?.message) });
  } });
  const row = await at.settled();
  assert.ok(at.refused, "the turn's request was refused at the cap");
  assert.equal(row.state, "parked", JSON.stringify(row));
  assert.deepEqual([at.sent, await at.said()], [["Go."], ["Answer 1."]]);
  const { entries } = await journalRecords(at.server.readJournal("run-1"), BACKGROUND_CONTEXT);
  assert.deepEqual(entries.filter((entry) => entry.kind === "runner.turn").map((entry) => entry.data.usd), [0.002], "one request paid, booked once");
  assert.deepEqual(entries.filter((entry) => entry.kind === "agentrun.budget").map((entry) => entry.data.pending.spent_usd), [0.002]);
});
