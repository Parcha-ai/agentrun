// A $0 give-back whose cost record landed and then answered refused, retried, behind the runner's own ledger of the
// claim (runner-ledger.ts): the runner's ledger closes the step once, at $0; the run's session readers count the turn
// once, at $0; and the session holds at most one extra record of that turn, $0 given back, under the same key. The
// booking admits again (give-back-retry.test.mjs in run-adapters).
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS, sessionSpendOf } from "@parcha/agentrun-kernel";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { queued, storeOn } from "./store-helpers.mjs";

const HOLD = { id: "c2#size", name: "mcp:media/submit_jobs", holdUsd: 6, basis: "sizing", call: "c2", chargedBy: "media", hold: true };
const NEXT = { id: "c4#1", name: "mcp:media/submit_jobs", holdUsd: 0.5, basis: "a job", call: "c4", chargedBy: "media" };

test("a $0 give-back that landed and then answered refused, retried: the runner's ledger closes it once, readers count it once at $0, and the session holds at most one extra $0 record of it under the same key", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim("run-1", "runner", { leaseMs: 60_000 });
  // The runner's ledger rows, each one written.
  const written = [];
  const { putIfAbsent, replaceIf } = store.settings;
  store.settings.putIfAbsent = async (key, value, ...rest) => {
    if (key === runnerLedgerKey("run-1")) written.push(structuredClone(value));
    return putIfAbsent.call(store.settings, key, value, ...rest);
  };
  store.settings.replaceIf = async (key, was, value, ...rest) => {
    if (key === runnerLedgerKey("run-1")) written.push(structuredClone(value));
    return replaceIf.call(store.settings, key, was, value, ...rest);
  };

  // The run's paid-tools booking, its session refusing the first runner.turn write after writing it.
  const sessions = memorySessionStore();
  const inner = await sessions.open(TOOL_SESSION);
  // Its first try lands and answers refused; the runner's two retries of it (runner.ts TURN_WRITE_RETRY_MS) write
  // nothing and are refused too, so the settle is refused.
  const refusals = ["after", "before", "before"];
  const writer = {
    key: inner.key, sync: () => inner.sync(), read: () => inner.read(),
    append: async (records) => {
      const turn = records.some((r) => r.kind === RUNNER_RECORDS.turn);
      const refused = turn ? refusals.shift() : undefined;
      if (refused !== "before") await inner.append(records);
      if (refused) throw new Error("the store refused this write");
    },
  };
  const tools = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(writer);
  const ledger = runnerLedger(store, claim, 10);
  const booking = ledger.over(tools);

  await booking.admit(HOLD);
  await assert.rejects(booking.settle(HOLD.id, 0, { givenBack: true }), /refused this write/);
  await ledger.spentUsd(); // its writes, in their turn
  const closes = () => written.filter((row, at) => at > 0 && HOLD.id in (written[at - 1].open ?? {}) && !(HOLD.id in (row.open ?? {}))).length;
  assert.equal(closes(), 1, "the runner's ledger closed the step when the settle was heard");
  const before = written.length;
  await booking.settle(HOLD.id, 0, { givenBack: true });
  await ledger.spentUsd();
  assert.equal(written.length, before, "the retry writes nothing more to the runner's ledger: the step is closed already");
  assert.equal(closes(), 1, "closed exactly once");
  assert.equal(await ledger.spentUsd(), 0, "the runner's ledger counts it at $0");
  const row = await store.settings.get(runnerLedgerKey("run-1"));
  assert.deepEqual([row.settled, Object.keys(row.open)], [0, []]);

  const records = await inner.read();
  const turns = records.filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
  assert.equal(turns.length, 2, "the landed record and the retry's: one extra, no more");
  const { at: _first, ...landed } = turns[0];
  const { at: _second, ...extra } = turns[1];
  assert.deepEqual(extra, landed, "the extra record is the same but for when it was written: same turn, $0, given back");
  assert.deepEqual([turns[0].usd, turns[0].givenBack], [0, true]);
  const spend = sessionSpendOf(records);
  assert.equal(spend.spentUsd, 0, "the session's readers count the turn once, at $0");
  // A $0 turn counted twice leaves the sum at $0, so the count is pinned on its own.
  assert.deepEqual(spend.figures.map((figure) => figure.usd), [0], "one figure for the turn, not one per record");
  assert.equal(spend.answered.size, 1, "the turn is answered once");

  // And the booking admits again.
  await booking.admit(NEXT);
});
