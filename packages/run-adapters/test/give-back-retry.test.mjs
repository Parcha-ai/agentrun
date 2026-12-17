// A booking whose cost record was refused stops admitting: nothing is spent uncounted. One refusal is let go: a hold
// given back at $0 (a step that spent nothing) whose write was refused and then written on a retry of the same step.
// Once every refused write of the booking has landed, each, asked and asked again, an explicit $0 give-back that set
// the stop itself, with no host stop and no stop signal, nothing is uncounted and the booking admits again. Any other
// refusal (a charged or unknown cost, a changed retry, a zero that is not an explicit $0 give-back, a stop) keeps it
// stopped for the rest of its claim; the run's next claim opens a booking of its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HarnessRunError, modelPortFor, RUNNER_RECORDS, sessionSpendOf } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const capOf = (store) => cap.runCap({ sessions: store, capUsd: () => 10, modelOf: () => undefined });
/** A paid tool call settled at its charge, and a hold-only step (a batch's sizing hold) given back at $0. */
const CALL = { id: "c1#1", name: "mcp:search/query", holdUsd: 0.5, basis: "a paid tool call", call: "c1", chargedBy: "search" };
const HOLD = { id: "c2#size", name: "mcp:media/submit_jobs", holdUsd: 6, basis: "sizing", call: "c2", chargedBy: "media", hold: true };
const SECOND_HOLD = { ...HOLD, id: "c3#size", call: "c3", holdUsd: 3 };
const NEXT = { id: "c4#1", name: "mcp:media/submit_jobs", holdUsd: 0.5, basis: "a job", call: "c4", chargedBy: "media" };
const STOPPED = /harness node stopped: the cost of a paid request could not be recorded/;

/** One refused write as the booking sees it: refused on its first try (`mode`) and on each retry the runner makes of it
 *  (runner.ts TURN_WRITE_RETRY_MS), which writes nothing. */
const everyTry = (mode) => [mode, "before", "before"];

/** The store, refusing runner.turn writes of the turns in `faults` ({ turn: ["before" | "after", ...] }, one mode per
 *  refusal, in order): "before" writes nothing, "after" writes the record and then answers refused. `lost` refuses every
 *  write from then on (the claim lost). */
function refusing(inner, faults = {}) {
  const left = Object.fromEntries(Object.entries(faults).map(([turn, modes]) => [turn, modes.flatMap(everyTry)]));
  const writer = {
    lost: false,
    key: inner.key,
    sync: () => inner.sync(),
    read: () => inner.read(),
    append: async (records) => {
      if (writer.lost) throw new Error("the claim was lost");
      const hit = records.find((r) => r.kind === RUNNER_RECORDS.turn && left[r.data.turn]?.length);
      if (hit) {
        if (left[hit.data.turn].shift() === "after") await inner.append(records);
        throw new Error("the store refused this write");
      }
      await inner.append(records);
    },
  };
  return writer;
}

/** The run's paid-tools booking on a store whose writes `faults` refuses. */
async function toolsOn(faults) {
  const store = memorySessionStore();
  const inner = await store.open(cap.TOOL_SESSION);
  const writer = refusing(inner, faults);
  const tools = await capOf(store).tools(writer);
  return { store, inner, writer, tools };
}

const turnsIn = async (inner) => (await inner.read()).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
const giveBack = (tools, step) => tools.settle(step.id, 0, { givenBack: true });
const refused = (promise) => assert.rejects(promise, /refused this write|claim was lost/);
const admits = async (tools, step, why) => assert.equal((await tools.admit(step)).heldUsd, step.holdUsd, why);
const stays = (tools, step, why) => assert.rejects(tools.admit(step), (error) => error instanceof HarnessRunError && STOPPED.test(error.message), why);

test("a $0 give-back refused once and written on its retry: the booking admits again, and the step is booked once at $0", async () => {
  const { inner, tools } = await toolsOn({ 2: ["before"] });
  await tools.admit(CALL);
  await tools.admit(HOLD);
  await tools.settle(CALL.id, 0.3);
  await refused(giveBack(tools, HOLD));
  await stays(tools, NEXT, "stopped while the give-back is unwritten");
  await giveBack(tools, HOLD);
  await admits(tools, NEXT, "admitted once the give-back landed");
  assert.deepEqual((await turnsIn(inner)).map((d) => [d.turn, d.usd, d.givenBack === true]), [[1, 0.3, false], [2, 0, true]]);
});

test("two $0 give-backs refused, retried in either order: the booking admits only once both have landed", async () => {
  for (const order of [[HOLD, SECOND_HOLD], [SECOND_HOLD, HOLD]]) {
    const { tools } = await toolsOn({ 1: ["before"], 2: ["before"] });
    await tools.admit(HOLD);
    await tools.admit(SECOND_HOLD);
    await refused(giveBack(tools, HOLD));
    await refused(giveBack(tools, SECOND_HOLD));
    await giveBack(tools, order[0]);
    await stays(tools, NEXT, `stopped with ${order[1].id} still unwritten`);
    await giveBack(tools, order[1]);
    await admits(tools, NEXT, `admitted once ${order.map((s) => s.id).join(" then ")} landed`);
  }
});

// A refused charged ($0.30) or unknown (null) settle beside a refused $0 give-back, each retried until it lands: one
// finished before the other starts (seq), or both refused before either retry (int), in both orders.
for (const [kind, figure] of [["a charged", 0.3], ["an unknown", null]]) {
  const shapes = {
    "the charge first, then the give-back": ["call", "call", "hold", "hold"],
    "the give-back first, then the charge": ["hold", "hold", "call", "call"],
    "both refused, the charge retried first (the last retry a $0 give-back)": ["call", "hold", "call", "hold"],
    "both refused, the give-back retried first": ["hold", "call", "hold", "call"],
  };
  for (const [shape, steps] of Object.entries(shapes)) {
    test(`${kind} settle and a $0 give-back both refused once and retried, ${shape}: the booking stays stopped`, async () => {
      const { inner, tools } = await toolsOn({ 1: ["before"], 2: ["before"] });
      await tools.admit(CALL);
      await tools.admit(HOLD);
      const seen = new Set();
      for (const step of steps) {
        const ask = step === "call" ? tools.settle(CALL.id, figure) : giveBack(tools, HOLD);
        if (seen.has(step)) await ask;
        else await refused(ask);
        seen.add(step);
      }
      await stays(tools, NEXT, "a refused write that was not a $0 give-back keeps the booking stopped");
      assert.deepEqual((await turnsIn(inner)).map((d) => d.turn).sort(), [1, 2], "each step booked once");
    });
  }
}

test("a $0 give-back refused, then the claim lost (its retry refused too): the booking stays stopped", async () => {
  const { writer, tools } = await toolsOn({ 1: ["before"] });
  await tools.admit(HOLD);
  await refused(giveBack(tools, HOLD));
  writer.lost = true;
  await refused(giveBack(tools, HOLD));
  await stays(tools, NEXT);
});

test("a step refused as a $0 give-back and retried as something else, or the other way round, keeps the booking stopped", async () => {
  const cases = [
    ["$0 give-back, retried at a charge", (t) => giveBack(t, CALL), (t) => t.settle(CALL.id, 0.3)],
    ["charge, retried as a $0 give-back", (t) => t.settle(CALL.id, 0.3), (t) => giveBack(t, CALL)],
    ["$0 give-back, retried unknown", (t) => giveBack(t, CALL), (t) => t.settle(CALL.id, null)],
  ];
  for (const [what, first, retry] of cases) {
    const { tools } = await toolsOn({ 1: ["before"] });
    await tools.admit(CALL);
    await refused(first(tools));
    await retry(tools);
    await stays(tools, NEXT, what);
  }
});

test("after a refused $0 give-back stopped it, a second step refused at a charge and retried as a $0 give-back keeps the booking stopped", async () => {
  const { tools } = await toolsOn({ 1: ["before"], 2: ["before"] });
  await tools.admit(HOLD);
  await tools.admit(CALL);
  await refused(giveBack(tools, HOLD));
  await refused(tools.settle(CALL.id, 0.3));
  await giveBack(tools, HOLD);
  await giveBack(tools, CALL);
  await stays(tools, NEXT, "the charge's refusal holds, whatever its retry was");
});

test("a $0 give-back that landed and then answered refused, retried: the booking admits again, and its journal holds at most one extra $0 record of that turn", async () => {
  const { inner, tools } = await toolsOn({ 1: ["after"] });
  await tools.admit(HOLD);
  await refused(giveBack(tools, HOLD));
  await giveBack(tools, HOLD);
  const records = await inner.read();
  const turn1 = records.filter((r) => r.kind === RUNNER_RECORDS.turn && r.data.turn === 1).map((r) => r.data);
  assert.deepEqual(turn1.map((d) => [d.usd, d.givenBack]), [[0, true], [0, true]], "the landed record and the retry's, both $0 given back: one extra, no more");
  assert.equal(sessionSpendOf(records).spentUsd, 0, "read once, at $0");
  await admits(tools, NEXT);
});

test("a charge that landed and then answered refused, retried: the booking stays stopped", async () => {
  const { tools } = await toolsOn({ 1: ["after"] });
  await tools.admit(CALL);
  await refused(tools.settle(CALL.id, 0.3));
  await tools.settle(CALL.id, 0.3);
  await stays(tools, NEXT);
});

test("after it admits again: the next paid step books once, the spend is the records', and nothing is left held or charged twice", async () => {
  const { store, inner, tools } = await toolsOn({ 2: ["before"] });
  await tools.admit(CALL);
  await tools.admit(HOLD);
  await tools.settle(CALL.id, 0.3);
  await refused(giveBack(tools, HOLD));
  await giveBack(tools, HOLD);
  await tools.admit(NEXT);
  await tools.settle(NEXT.id, 0.45);
  const records = await inner.read();
  assert.deepEqual((await turnsIn(inner)).map((d) => [d.turn, d.usd]), [[1, 0.3], [2, 0], [3, 0.45]], "each step booked once");
  assert.equal(records.filter((r) => r.kind === "runner.charge").length, 0, "no charge record");
  assert.ok(Math.abs(tools.spentUsd() - 0.75) < 1e-9, `live spend ${tools.spentUsd()}`);
  assert.ok(Math.abs(sessionSpendOf(records).spentUsd - 0.75) < 1e-9, "the records read the same spend");
  assert.equal(tools.heldUsd(), 0, "nothing held");
  const next = await capOf(store).tools(await store.open(cap.TOOL_SESSION));
  assert.ok(Math.abs(next.spentUsd() - 0.75) < 1e-9, "the next claim reads the same spend");
});

test("the run's next claim after a give-back refused twice: it books the step once, given back, and admits", async () => {
  const { store, inner, tools } = await toolsOn({ 1: ["before", "before"] });
  await tools.admit(HOLD);
  await refused(giveBack(tools, HOLD));
  await refused(giveBack(tools, HOLD));
  await stays(tools, NEXT);
  const next = await capOf(store).tools(await store.open(cap.TOOL_SESSION));
  await admits(next, NEXT);
  assert.deepEqual((await turnsIn(inner)).filter((d) => d.turn === 1).map((d) => [d.usd, d.givenBack]), [[0, true]], "booked once");
});

// The booking itself (modelPortFor), for what a paid-tools booking never asks: zeros of other shapes, a stop signal, and
// a host's own stop.
async function portOn(key, faults, options = {}) {
  const inner = await memorySessionStore().open(key);
  const booking = await modelPortFor(refusing(inner, faults), { key, ...options });
  return { inner, booking };
}
const ask = (booking) => booking.models.beforeRequest({ model: "m" });

test("a refused write whose zero is not an explicit $0 give-back keeps the booking stopped after its retry lands", async () => {
  const zeros = [
    ["usd \"0\"", { usd: "0", givenBack: true }],
    ["usd null", { usd: null, givenBack: true }],
    ["usd NaN", { usd: Number.NaN, givenBack: true }],
    ["usd -0", { usd: -0, givenBack: true }],
    ["givenBack missing", { usd: 0 }],
    ["givenBack false", { usd: 0, givenBack: false }],
  ];
  for (const [what, figure] of zeros) {
    const { booking } = await portOn("chat:zeros", { 1: ["before"] });
    const ticket = await ask(booking);
    const usage = { input: 0, output: 0, cacheRead: 0, ...figure };
    await assert.rejects(booking.models.afterRequest(usage, ticket), /refused this write/);
    await booking.models.afterRequest(usage, ticket);
    await assert.rejects(ask(booking), STOPPED, what);
  }
});

const GIVEN_BACK = { input: 0, output: 0, cacheRead: 0, usd: 0, givenBack: true };

test("a $0 give-back refused while a stop signal holds keeps the booking stopped, even once the signal lifts and a later $0 give-back is refused and retried", async () => {
  let signal;
  const { booking } = await portOn("chat:signal", { 1: ["before"], 2: ["before"] }, { stopped: () => signal });
  const first = await ask(booking);
  const second = await ask(booking);
  signal = new Error("the run was stopped");
  await assert.rejects(booking.models.afterRequest(GIVEN_BACK, first), /refused this write/);
  await assert.rejects(ask(booking), /the run was stopped/, "the signal refuses while it holds");
  signal = undefined;
  await assert.rejects(booking.models.afterRequest(GIVEN_BACK, second), /refused this write/);
  await booking.models.afterRequest(GIVEN_BACK, first);
  await booking.models.afterRequest(GIVEN_BACK, second);
  await assert.rejects(ask(booking), STOPPED, "a refusal that met a stop is never let go");
});

test("a booking with a host's own stop never admits again after a refused write, a $0 give-back's included", async () => {
  const stops = [];
  const { booking } = await portOn("chat:hoststop", { 1: ["before"] }, { stop: (reason, message) => (stops.push(reason), new HarnessRunError(reason, 1, 0, { message })) });
  const ticket = await ask(booking);
  await assert.rejects(booking.models.afterRequest(GIVEN_BACK, ticket), /refused this write/);
  await booking.models.afterRequest(GIVEN_BACK, ticket);
  await assert.rejects(ask(booking), STOPPED);
  assert.deepEqual(stops, ["model_error"], "the host's stop was asked once, when the write was refused");
});

test("each booking keeps its own stop: a $0 give-back let go on one never lets the other admit, and a stop on one never holds the other", async () => {
  const a = await portOn("chat:a", { 1: ["before"] });
  const b = await portOn("chat:b", { 1: ["before"] });
  const ta = await ask(a.booking);
  const tb = await ask(b.booking);
  await assert.rejects(a.booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 0.3 }, ta), /refused this write/);
  await a.booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 0.3 }, ta);
  await assert.rejects(b.booking.models.afterRequest(GIVEN_BACK, tb), /refused this write/);
  await b.booking.models.afterRequest(GIVEN_BACK, tb);
  await assert.deepEqual(await ask(b.booking), { turn: 2 }, "b admits: a's charge is not its own");
  await assert.rejects(ask(a.booking), STOPPED, "a stays stopped: b's give-back is not its own");
});
