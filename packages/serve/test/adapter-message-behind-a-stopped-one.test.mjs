// A message that comes while the turn of a stopped one is still ending: it waits for that end, and is a turn of its own,
// for the next turn is the one that carries the stopped words. The session is a scripted stand-in, whose stop the test ends,
// over the real loop, runner and store.
import assert from "node:assert/strict";
import { test } from "node:test";
import { observed, queue, recorder, release, STEADY_LEASE, stores, until } from "./runner-support.mjs";
import { raw } from "./store-target.mjs";
import { runUsageOverStore } from "../dist/run-usage.js";
import { runViewOverStore } from "../dist/store-view.js";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { sendCommand } = await import("../dist/runner/commands.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const STOPPED = "11111111-1111-4111-8111-111111111111";
const NEXT = "22222222-2222-4222-8222-222222222222";

test("a message that comes while a stopped message's turn is still ending joins no turn: it is the next one", { timeout: 60_000 }, async (t) => {
  const opened = await stores({ runners: 1 });
  const seen = [];
  const turns = [];
  let here = true;
  let stopping;
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let state = "new";
      return {
        get state() { return state; },
        async send(text) {
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          state = "running";
          let end;
          turns.push(new Promise((resolve) => (end = resolve)));
          turns.at(-1).end = (status) => {
            state = "idle";
            io.onEvent({ type: "turn_end", status });
            end({ status });
          };
          seen.push(`turn ${text}`);
        },
        async steer(text) { seen.push(`joined ${text}`); },
        async recover() {},
        async settleOpenTurn() {},
        turnEnd: () => turns.at(-1),
        interrupt: () => new Promise((resolve) => {
          seen.push("stop");
          stopping = () => (turns.at(-1).end("interrupted"), resolve());
        }),
        async close() {},
      };
    },
  };
  const kept = new Set([STOPPED]);
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop(() => ({
    adapter, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} }, record: "loop", input: "Go.", agentId: "agent-1",
    session: { key: "root", label: "root", system: [], tools: [], context: "fresh" },
    attached: { held: () => here, used() {}, idle: () => false, stopped: (id) => kept.has(id), begun: (id) => kept.delete(id) },
  }));
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-0", ...TIMING });
  t.after(async () => {
    here = false;
    await runner.close().catch(() => {});
    await release(opened);
  });
  const say = (text, id) => sendCommand(opened.server, "run-1", { kind: "steer", body: { text, message_id: id } });
  const handed = (id) => until(async () => (await opened.server.commands("run-1", 0)).some(({ body }) => body?.message_id === id), "the message's row", 10_000);

  await until(() => seen.length === 1, "the first turn", 20_000);
  await say("drop 2", STOPPED);
  await handed(STOPPED);
  turns[0].end("completed");
  await until(() => stopping, "the stopped message's turn is told to stop", 20_000);
  await say("say 3", NEXT);
  await handed(NEXT);
  // Many times the runner's own look for its messages (commandPollMs).
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(seen, ["turn Go.", "turn drop 2", "stop"], "it waits for the stopped turn's end");
  stopping();
  await until(() => seen.length === 4, "the next turn", 20_000);
  assert.deepEqual(seen, ["turn Go.", "turn drop 2", "stop", "turn say 3"]);
  turns.at(-1).end("completed");
});

/** A run whose session is a stand-in at work on "Go.", ended by the test. `sent`: told as the first turn began; `steered`: a
 *  message was handed over; `marked`: what the session's own record says of a stop, where it keeps one and holds the message. */
async function atWork(t, { sent = () => {}, steered = () => {}, marked, runCap, spec, asks, sends } = {}) {
  const at = { opened: await stores({ runners: 1 }), seen: [], state: "new" };
  const { seen, opened } = at;
  let here = true;
  const adapter = {
    id: "stand-in-cli",
    check: () => [],
    async open(_spec, io) {
      let turn;
      const begins = () => {
        at.state = "running";
        at.says = (delta) => io.onEvent({ type: "text", delta });
        turn = new Promise((resolve) => (at.end = (status, how) => (io.onEvent({ type: "turn_end", status, ...how }), resolve({ status }))));
      };
      return {
        get state() { return at.state; },
        async send(text) {
          await sends?.(seen.length + 1);
          await io.writer.append([{ kind: "stand-in.sent", data: null }]);
          begins();
          seen.push(`turn ${text}`);
          if (seen.length === 1) sent(io);
          await asks?.(io);
        },
        async steer(text, id) {
          seen.push(`joined ${text}`);
          steered(io, id);
        },
        holds: () => marked !== undefined,
        async recover() {
          begins();
          seen.push("taken up again");
        },
        async stopUnread() {},
        ...(marked ? { stopMarked: async () => marked } : {}),
        async settleOpenTurn({ givenBack }) { at.state = "idle"; seen.push(`settled, ${givenBack.length} given back`); },
        turnEnd: () => turn,
        async interrupt() {},
        async close() {},
      };
    },
  };
  at.leaves = () => (here = false);
  await queue(opened.server, "run-1");
  const createLoop = createAdapterLoop((_claim, run) => {
    at.escape = run.escape;
    return {
      adapter, hooks: { beforeIntent: async () => {}, beforeResult: async () => {} }, record: "loop", input: "Go.", agentId: "agent-1",
      session: { key: "root", label: "root", system: [], tools: [], context: "fresh" }, ...(runCap ? { runCap } : {}), ...spec,
      attached: { held: () => here, used() {}, idle: () => false, stopped: () => false, begun: () => false },
    };
  });
  const runner = startRunner({ store: observed(opened.runners[0], recorder()), createLoop, name: "runner-0", ...TIMING, renewEveryMs: 1_000 });
  t.after(async () => {
    here = false;
    await runner.close().catch(() => {});
    await release(opened);
  });
  return at;
}

test("a message that comes while the one before it is being sent, and one that comes in that one's turn, are turns of their own, in the order they were sent", { timeout: 60_000 }, async (t) => {
  const [there, goes] = [Promise.withResolvers(), Promise.withResolvers()];
  const at = await atWork(t, { sends: async (turn) => { if (turn === 2) { there.resolve(); await goes.promise; } } });
  const { opened: { server }, seen } = at;
  const say = async (text) => {
    await sendCommand(server, "run-1", { kind: "steer", body: { text, message_id: text } });
    await until(async () => (await server.commands("run-1", 0)).some(({ body }) => body?.message_id === text), "the message's row", 10_000);
  };
  // Many times the runner's own look for its messages (commandPollMs).
  const looked = () => new Promise((resolve) => setTimeout(resolve, 600));
  const ends = () => { at.says("Done."); at.state = "idle"; at.end("completed"); };
  await begun(at, 1);
  ends();
  await until(async () => (await countOf(at.opened, "agentrun.turn.held")) === 1, "the run between turns", 20_000);
  await say("say 2");
  await there.promise;
  await say("say 3");
  await looked();
  assert.deepEqual(seen, ["turn Go."], "it waits behind the one that is being sent");
  goes.resolve();
  await begun(at, 2);
  await say("say 4");
  await looked();
  assert.deepEqual(seen, ["turn Go.", "turn say 2"], "it waits behind the one that waits");
  for (const turns of [3, 4]) {
    ends();
    await begun(at, turns);
  }
  assert.deepEqual(seen, ["turn Go.", "turn say 2", "turn say 3", "turn say 4"]);
  ends();
});

test("a wake that waits for its turn holds no person's message back: that one joins the turn that runs", { timeout: 60_000 }, async (t) => {
  const at = await atWork(t, { steered: (io, id) => io.onEvent({ type: "message_taken", ids: [id], next: true }) });
  const { opened: { server }, seen } = at;
  const ends = () => { at.says("Done."); at.state = "idle"; at.end("completed"); };
  await begun(at, 1);
  await sendCommand(server, "run-1", { kind: "steer", body: { text: "wake 2", answers: false, origin: { kind: "trigger", trigger_id: "trg_1", source: "schedule", owner: true } } });
  // Many times the runner's own look for its messages (commandPollMs).
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(seen, ["turn Go."], "the wake waits for the turn's end");
  await sendCommand(server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT } });
  await until(() => seen.length === 2, "the person's message", 20_000);
  assert.deepEqual(seen, ["turn Go.", "joined say 3"]);
  ends();
  await until(() => seen.length === 3, "the wake's turn", 20_000);
  assert.match(seen[2], /^turn .*wake 2/s);
  ends();
});

for (const [whose, news] of [["a person's message", {}], ["a worker's news", { answers: false, origin: { kind: "trigger", trigger_id: "trg_1", source: "run", owner: true } }]]) test(`${whose} that comes while a person's stop ends the turn joins nothing in it: it is one turn, the next`, { timeout: 60_000 }, async (t) => {
  const at = await atWork(t);
  const { seen } = at;
  await until(() => seen.length === 1, "the first turn", 20_000);
  // The stop cut the turn, and its end is not with the runner yet.
  await at.escape();
  at.state = "open_turn";
  await sendCommand(at.opened.server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT, ...news } });
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(seen, ["turn Go."], "it is not handed over");
  at.end("interrupted");
  await until(() => seen.length === 3, "the next turn", 20_000);
  assert.deepEqual(seen, ["turn Go.", "settled, 0 given back", "turn say 3"]);
  at.state = "idle";
  at.end("completed");
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(seen.length, 3, "once");
});

test("a team's message that comes while a person's stop ends the turn is refused: it joins nothing and is no turn", { timeout: 60_000 }, async (t) => {
  const at = await atWork(t);
  const { seen } = at;
  await until(() => seen.length === 1, "the first turn", 20_000);
  await at.escape();
  at.state = "open_turn";
  await sendCommand(at.opened.server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT, answers: false, mid_turn: true, origin: { kind: "trigger", trigger_id: "trg_1", source: "schedule", owner: true } } });
  const row = async () => (await at.opened.server.commands("run-1", 0)).find(({ body }) => body?.message_id === NEXT);
  await until(async () => (await row())?.refused, "the message is refused", 20_000);
  at.end("interrupted");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal((await row()).refused, "This worker takes no messages from its team until its person writes to it.");
  assert.deepEqual(seen, ["turn Go.", "settled, 0 given back"]);
});

test("a message handed over while the turn's request waits to be let go is not in it: stopped then, that message is the next turn", { timeout: 60_000 }, async (t) => {
  const [admitting, letGo] = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => letGo.resolve());
  const model = { id: "stand-in-model", api: "anthropic-messages", price: { input: 1, output: 1 }, outputCeiling: 4_096 };
  const at = await atWork(t, {
    sent: (io) => {
      const asked = io.models.beforeRequest({ key: "root", label: "root", model: model.id, turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1_000, outputTokensAsked: 1_000, outputTokensLeast: 1_000 });
      asked.then(() => at.seen.push("asked"));
    },
    steered: (io, id) => io.onEvent({ type: "message_taken", ids: [id], next: true }),
    runCap: { capUsd: () => 5, modelOf: () => model, async turnBudget() {
      admitting.resolve();
      await letGo.promise;
      return { spentUsd: 0, heldUsd: 0, earlierUsd: 0, earlierHeldUsd: 0, guardUsd: 1000 };
    } },
  });
  const { seen } = at;
  await admitting.promise;
  await sendCommand(at.opened.server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT } });
  await until(() => seen.includes("joined say 3"), "the message is handed over", 20_000);
  letGo.resolve();
  await until(() => seen.includes("asked"), "the request leaves", 20_000);
  await at.escape();
  at.state = "open_turn";
  at.end("interrupted");
  await until(() => seen.length === 5, "the next turn", 20_000);
  assert.deepEqual(seen, ["turn Go.", "joined say 3", "asked", "settled, 1 given back", "turn say 3"]);
  at.state = "idle";
  at.end("completed");
});

/** The run lost to its runner as it stands: the next claim takes it up. */
async function lost(opened) {
  const db = await raw(opened.file);
  await db.exec("UPDATE runs SET runner = NULL, claimed_until = 0, epoch = epoch + 1 WHERE id = 'run-1'");
  await db.close();
}

for (const [whose, marked, given] of [["the run's record", undefined, 1], ["its session, whose own record of the stop goes first", { turn: ["input"], givenBack: [] }, 0]]) test(`a message no request had as the turn was stopped, the runner lost before the turn's end: it is the next turn as ${whose} says`, { timeout: 60_000 }, async (t) => {
  const at = await atWork(t, { marked, steered: (io, id) => io.onEvent({ type: "message_taken", ids: [id], next: true }) });
  const { seen, opened } = at;
  await until(() => seen.length === 1, "the first turn", 20_000);
  await sendCommand(opened.server, "run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT } });
  await until(() => seen.includes("joined say 3"), "the message is handed over", 20_000);
  const keep = await at.escape();
  await keep();
  at.state = "open_turn";
  await lost(opened);
  at.end("interrupted");
  await until(() => seen.some((one) => one.startsWith("settled")), "the next claim", 40_000);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.deepEqual(seen, ["turn Go.", "joined say 3", `settled, ${given} given back`, ...(given ? ["turn say 3"] : [])]);
  at.state = "idle";
  at.end("completed");
});

test("a stop that is on the record as its turn completes all the same is no stop of it: what its session still holds is taken up by another runner", { timeout: 60_000 }, async (t) => {
  const at = await atWork(t);
  const { seen, opened } = at;
  await until(() => seen.length === 1, "the first turn", 20_000);
  const keep = await at.escape();
  await keep();
  at.state = "idle";
  at.end("completed");
  const ended = async () => {
    const db = await raw(opened.file);
    const rows = await db.all("SELECT record FROM pi_entries WHERE run_id = 'run-1' AND CAST(record AS TEXT) LIKE '%agentrun.turn.end%'");
    await db.close();
    return rows.length;
  };
  await until(async () => (await ended()) === 1, "the turn's end on the record", 20_000);
  // A message its session took and no turn did: the session reads its turn open.
  at.state = "open_turn";
  await lost(opened);
  await until(() => seen.length === 2, "another runner", 40_000);
  assert.deepEqual(seen, ["turn Go.", "taken up again"]);
  at.state = "idle";
  at.end("completed");
});

const PRICED = { id: "stand-in-model", api: "anthropic-messages", price: { input: 1, output: 1 }, outputCeiling: 4_096 };
/** A turn's one request, asked and booked. */
async function askedOnce({ models }) {
  const ticket = await models.beforeRequest({ key: "root", label: "root", model: PRICED.id, turn: 1, maxTurns: null, spentUsd: 0, inFlight: [], inputTokensMax: 1_000, outputTokensAsked: 1_000, outputTokensLeast: 1_000 });
  await models.afterRequest({ input: 1_000, output: 1_000, cacheRead: 0, usd: 0.002 }, ticket);
}
/** The run's end, and the requests asked and booked on its record with what they cost, once it has one. */
const endOf = ({ server }, what) => until(async () => { const run = await server.runs.get("run-1"); return !["queued", "running"].includes(run.state) && run.runner === null && run; }, what, 20_000);
async function paidOf(opened) {
  return [await countOf(opened, "runner.request"), await countOf(opened, "runner.turn"), (await runUsageOverStore(opened.server, "run-1")).total?.usd];
}
async function countOf({ file }, kind) {
  const db = await raw(file);
  const { length } = await db.all(`SELECT record FROM pi_entries WHERE run_id = 'run-1' AND CAST(record AS TEXT) LIKE '%"${kind}"%'`);
  await db.close();
  return length;
}
/** The start of the run's turn number `turn` is on its record, and its session has `had` messages: from here on an answer, or
 *  a stop, is that turn's. */
const begun = ({ opened, seen }, turn, had = turn) => until(async () => seen.length >= had && (await countOf(opened, "agentrun.turn.start")) === turn, `turn ${turn} begun`, 20_000);
/** "say 3" on a run that ended, answered with one request more. */
async function goesOn(at) {
  const { opened, seen } = at;
  const [asked, turns, [requests]] = [seen.length, await countOf(opened, "agentrun.turn.start"), await paidOf(opened)];
  await opened.server.runs.reopen("run-1", { kind: "steer", body: { text: "say 3", message_id: NEXT } });
  await begun(at, turns + 1, asked + 1);
  assert.match(seen.at(-1), /say 3/);
  at.says('On say 3: done.\n```json\n{"ok": true}\n```');
  at.state = "idle";
  at.end("completed");
  assert.equal((await endOf(opened, "its answer")).state, "ended");
  assert.deepEqual([seen.length, await paidOf(opened)], [asked + 1, [requests + 1, requests + 1, (requests + 1) * 0.002]]);
}
const ENDED_STOPPED = ["stopped", "stopped", "the turn was interrupted"];
const SCHEMA = { type: "object", required: ["ok"], properties: { ok: { type: "boolean" } } };
const CUT = { stopReason: "length", outputTokens: 1_024 };
for (const [what, says, { how, ...spec }, ends] of [
  ["said nothing", "", {}, "stopped"],
  ["has its answer", "Done.", {}, "completed"],
  ["has an answer that misses the output schema", "Done.", { outputSchema: SCHEMA }, "completed"],
  ["was cut at the model's output limit", "Half", { how: CUT }, "completed"],
  ["was cut at that limit with nothing said", "", { how: CUT }, "stopped"],
]) test(`a person's stop as a turn that ${what} completes: the model is asked for nothing more, the run ends ${ends} once its terminal has left, and the next message goes on`, { timeout: 60_000 }, async (t) => {
  const at = await atWork(t, { spec, asks: askedOnce, runCap: { capUsd: () => 5, modelOf: () => PRICED } });
  const { seen, opened } = at;
  await begun(at, 1);
  // The stop is on the record, and the turn completes all the same.
  await (await at.escape())();
  if (says) at.says(says);
  at.state = "idle";
  at.end("completed", how);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(seen, ["turn Go."], "its terminal there");
  at.leaves();
  const { state, outcome, summary } = await endOf(opened, "the run's end");
  const { view } = await runViewOverStore(opened.server, "run-1", { origin: "", serverSecrets: () => [], sealKey: undefined });
  assert.deepEqual([seen, await paidOf(opened)], [["turn Go."], [1, 1, 0.002]], "one request, booked once");
  if (ends === "stopped") assert.deepEqual([state, outcome, summary, view.status, view.pending?.kind], [...ENDED_STOPPED, "input_required", "stopped"]);
  else assert.deepEqual([state, view.status, view.result?.final_answer], ["ended", "completed", says]);
  await goesOn(at);
});

// What the run asks by itself: to go on after a turn that said nothing, or past the model's output limit.
for (const [why, says, how] of [["a turn that said nothing", "", {}], ["the output limit", "Half", CUT]]) for (const [where, sent] of [["as the model works on it", true], ["before its program has it", false]]) test(`the run's own request to go on after ${why} is stopped by a person ${where}, and its runner is lost: the next one asks for nothing, the run ends stopped, and the next message goes on`, { timeout: 60_000 }, async (t) => {
  const kept = Promise.withResolvers();
  let keeps = !sent;
  const at = await atWork(t, { asks: askedOnce, runCap: { capUsd: () => 5, modelOf: () => PRICED }, sends: (turn) => (turn === 2 && keeps ? ((keeps = false), kept.resolve(), new Promise(() => {})) : undefined) });
  const { seen, opened } = at;
  await begun(at, 1);
  if (says) at.says(says);
  at.state = "idle";
  at.end("completed", how);
  if (sent) await begun(at, 2);
  else await kept.promise;
  await (await at.escape())();
  if (sent) at.state = "open_turn";
  const asked = [...seen];
  await lost(opened);
  await until(async () => (await opened.server.runs.get("run-1")).epoch >= 3, "the next claim", 40_000);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  at.leaves();
  const { state, outcome, summary } = await endOf(opened, "the run's end");
  assert.deepEqual([seen.filter((one) => one.startsWith("turn ")), state, outcome, summary], [asked, ...ENDED_STOPPED]);
  assert.deepEqual((await paidOf(opened)).slice(0, 2), [asked.length, asked.length], "each request booked once");
  await goesOn(at);
});
