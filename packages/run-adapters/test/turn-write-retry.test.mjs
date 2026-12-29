// A paid step's runner.turn refused while the claim still holds its session (any refusal but SessionFenced: a commit
// that timed out, say) is written again by the runner, the same record, twice at most (runner.ts TURN_WRITE_RETRY_MS).
// Written on a retry, it books as an unrefused write would, the booking goes on, and the run's next claim reads the
// step at its figure, never cut. A write that landed and then answered refused leaves a second record of the turn,
// the first's but for `at`, which every reader books once. A fenced write is never written again, and a write refused
// on every try stops the booking as before (give-back-restart.test.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { HarnessRunError, RUNNER_RECORDS, SessionFenced, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const capOf = (store) => cap.runCap({ sessions: store, capUsd: () => 10, modelOf: () => undefined });
const CALL = { id: "c1#1", name: "mcp:search/query", holdUsd: 1, basis: "a paid tool call", call: "c1", chargedBy: "search" };
const NEXT = { id: "c4#1", name: "mcp:media/submit_jobs", holdUsd: 0.5, basis: "a job", call: "c4", chargedBy: "media" };
const STOPPED = /harness node stopped: the cost of a paid request could not be recorded/;

/** The session, its runner.turn writes answered in `modes` order: "before" refuses and writes nothing, "after" writes
 *  and then refuses, "fenced" refuses as a newer writer's fence does; once `modes` is spent, every write lands. */
function refusing(inner, modes) {
  const left = [...modes];
  const tries = [];
  return {
    tries,
    key: inner.key, sync: () => inner.sync(), read: () => inner.read(),
    append: async (records) => {
      const turn = records.find((r) => r.kind === RUNNER_RECORDS.turn);
      if (turn) tries.push(turn.data.turn);
      const mode = turn ? left.shift() : undefined;
      if (mode === "fenced") throw new SessionFenced(inner.key);
      if (mode !== "before") await inner.append(records);
      if (mode) throw new Error("the store refused this write");
    },
  };
}

const turnsOf = (records) => records.filter((r) => r.kind === RUNNER_RECORDS.turn).map(({ data: { at: _at, ...data } }) => data);

for (const [row, modes, written] of [
  ["refused once, writing nothing", ["before"], 1],
  ["refused twice, writing nothing", ["before", "before"], 1],
  ["landed and then answered refused", ["after"], 2],
]) {
  test(`a $0.30 charge on a $1 hold ${row}: written again, booked at $0.30 once, the booking goes on, and the next claim reads $0.30, not cut`, async () => {
    const store = memorySessionStore();
    const inner = await store.open(cap.TOOL_SESSION);
    const writer = refusing(inner, modes);
    const tools = await capOf(store).tools(writer);
    await tools.admit(CALL);
    await tools.settle(CALL.id, 0.3);
    assert.equal(writer.tries.length, modes.length + 1, "written again after each refusal, until it lands");
    assert.equal((await tools.admit(NEXT)).heldUsd, NEXT.holdUsd, "not stopped: the cost was recorded");

    const records = await inner.read();
    const turns = turnsOf(records);
    assert.equal(turns.length, written, "one record, or the landed one and its retry's");
    for (const turn of turns) assert.deepEqual(turn, { turn: 1, usd: 0.3 }, "each the same record: never cut, never at the hold");
    const spend = sessionSpendOf(records);
    assert.deepEqual(spend.figures.map((figure) => figure.usd), [0.3, 0.5], "the step once at $0.30, beside the open next one at its hold");

    await tools.settle(NEXT.id, 0.2);

    // The run's next claim, in a new process: a fresh booking on the same session has nothing to book cut, so the step
    // stays at $0.30 (before the retry, it was cut there and read at its $1 hold).
    const next = await capOf(store).tools(await store.open(cap.TOOL_SESSION));
    assert.equal((await next.admit({ ...NEXT, id: "c5#1", call: "c5" })).heldUsd, NEXT.holdUsd, "the next claim admits");
    const after = await inner.read();
    assert.equal(turnsOf(after).filter((t) => t.cut === true).length, 0, "nothing cut");
    assert.deepEqual(sessionSpendOf(after).figures.map((figure) => figure.usd), [0.3, 0.2, 0.5], "$0.30, $0.20, and the new step at its hold");
  });
}

test("a charge refused on its first try and on both retries stops the booking as before: the settle is refused and no later step is admitted", async () => {
  const store = memorySessionStore();
  const inner = await store.open(cap.TOOL_SESSION);
  const writer = refusing(inner, ["before", "before", "before"]);
  const tools = await capOf(store).tools(writer);
  await tools.admit(CALL);
  await assert.rejects(tools.settle(CALL.id, 0.3), /refused this write/);
  assert.equal(writer.tries.length, 3, "the first try and two retries, no more");
  await assert.rejects(tools.admit(NEXT), (error) => error instanceof HarnessRunError && STOPPED.test(error.message));
  assert.deepEqual(turnsOf(await inner.read()), [], "nothing written");
});

test("a write a newer writer's fence refuses is never written again: the claim is lost, and the settle is refused at once", async () => {
  const store = memorySessionStore();
  const inner = await store.open(cap.TOOL_SESSION);
  const writer = refusing(inner, ["fenced"]);
  const tools = await capOf(store).tools(writer);
  await tools.admit(CALL);
  await assert.rejects(tools.settle(CALL.id, 0.3), (error) => error instanceof SessionFenced);
  assert.equal(writer.tries.length, 1, "one try, no retry");
  assert.deepEqual(turnsOf(await inner.read()), [], "nothing written");
});

test("an unknown cost refused once is written again as unknown: never $0, read at its hold", async () => {
  const store = memorySessionStore();
  const inner = await store.open(cap.TOOL_SESSION);
  const tools = await capOf(store).tools(refusing(inner, ["before"]));
  await tools.admit(CALL);
  await tools.settle(CALL.id, null);
  const records = await inner.read();
  assert.deepEqual(turnsOf(records), [{ turn: 1, usd: null }], "unknown, as an unrefused write books it");
  assert.equal(sessionSpendOf(records).spentUsd, 1, "read at its $1 hold, never a silent $0");
});
