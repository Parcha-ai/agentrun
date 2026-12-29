// A booking stopped by a refused cost record, and the run's next claim: a fresh booking on the same session books the
// refused step once (bookCut) and admits. Reopening a booking within its claim (give-back-retry.test.mjs) changes none
// of this. A refused charge or unknown cost has no record, so bookCut books it as cut, its price unknown, read at its
// hold: never at $0. A refused $0 give-back of a hold is given back. A record that landed before its refusal stands, once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const capOf = (store) => cap.runCap({ sessions: store, capUsd: () => 10, modelOf: () => undefined });
const CALL = { id: "c1#1", name: "mcp:search/query", holdUsd: 0.5, basis: "a paid tool call", call: "c1", chargedBy: "search" };
const HOLD = { id: "c2#size", name: "mcp:media/submit_jobs", holdUsd: 6, basis: "sizing", call: "c2", chargedBy: "media", hold: true };
const NEXT = { id: "c4#1", name: "mcp:media/submit_jobs", holdUsd: 0.5, basis: "a job", call: "c4", chargedBy: "media" };
const STOPPED = /harness node stopped: the cost of a paid request could not be recorded/;

/** One refused write as the booking sees it: refused on its first try (`mode`) and on each retry the runner makes of it
 *  (runner.ts TURN_WRITE_RETRY_MS), which writes nothing. */
const everyTry = (mode) => [mode, "before", "before"];

/** The session, refusing its runner.turn writes in `modes` order: "before" writes nothing, "after" writes and refuses. */
function refusing(inner, modes) {
  const left = modes.flatMap(everyTry);
  return {
    key: inner.key, sync: () => inner.sync(), read: () => inner.read(),
    append: async (records) => {
      if (records.some((r) => r.kind === RUNNER_RECORDS.turn) && left.length) {
        if (left.shift() === "after") await inner.append(records);
        throw new Error("the store refused this write");
      }
      await inner.append(records);
    },
  };
}

const CUT = { usd: null, cut: true, turn: 1 };
const ROWS = [
  // [row, step, settles, refusals, the refused step's records after the next claim, what the session reads spent]
  ["a $0 give-back of a hold", HOLD, [[0, { givenBack: true }]], ["before"], [{ turn: 1, usd: 0, givenBack: true }], 0.5],
  ["a charge of $0.30", CALL, [[0.3]], ["before"], [CUT], 1],
  ["a charge of $0.30 asked again at $0.40, both refused", CALL, [[0.3], [0.4]], ["before", "before"], [CUT], 1],
  ["a $0 give-back that landed, then answered refused", HOLD, [[0, { givenBack: true }]], ["after"], [{ turn: 1, usd: 0, givenBack: true }], 0.5],
  ["a charge of $0.30 that landed, then answered refused", CALL, [[0.3]], ["after"], [{ turn: 1, usd: 0.3 }], 0.8],
  ["an unknown cost", CALL, [[null]], ["before"], [CUT], 1],
  ["an unknown cost asked again at $0.30, both refused", CALL, [[null], [0.3]], ["before", "before"], [CUT], 1],
];

for (const [row, step, settles, modes, booked, spent] of ROWS) {
  test(`${row}: the claim stays stopped; the next claim books the step once, with no second hold, and admits`, async () => {
    const store = memorySessionStore();
    const inner = await store.open(cap.TOOL_SESSION);
    const first = await capOf(store).tools(refusing(inner, modes));
    await first.admit(step);
    for (const [usd, options] of settles) await assert.rejects(first.settle(step.id, usd, options), /refused this write/);
    await assert.rejects(first.admit(NEXT), STOPPED, "stopped for the rest of its claim");

    const second = await capOf(store).tools(await store.open(cap.TOOL_SESSION));
    assert.equal((await second.admit(NEXT)).heldUsd, NEXT.holdUsd, "the next claim admits");
    const records = await inner.read();
    const turns = records.filter((r) => r.kind === RUNNER_RECORDS.turn).map(({ data: { at: _at, ...data } }) => data);
    assert.deepEqual(turns, booked, "the refused step booked once");
    const requests = records.filter((r) => r.kind === RUNNER_RECORDS.request);
    assert.equal(requests.length, 2, "one request record each for the step and the next one: no second hold");
    assert.equal(sessionSpendOf(records).spentUsd, spent, "never read at $0 when its cost is unknown");
  });
}
