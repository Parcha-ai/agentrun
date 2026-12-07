// pi through the adapter on the served timeline: what a run cost is the runner's ledger (the booking's runner.turn
// records, the figure the cap counts), never pi's own price for the session's model, which the adapter does not know.
// A priced run shows its booked cost; one whose price is unknown shows its cost unknown, never $0.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { runTimelines } from "../dist/run-reads-over-store.js";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { viewOverStore } from "../dist/store-view.js";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { queue, STEADY_LEASE, stores, until } from "./runner-support.mjs";

const { startRunner } = await import("../dist/runner/runner.js");
const { createAdapterLoop } = await import("../dist/runner/adapter-loop.js");
const { suiteTools } = await import("../dist/runner/conformance/harness.js");
const TIMING = { ...STEADY_LEASE, pollMs: 20, commandPollMs: 30 };
const quiet = { beforeIntent: async () => {}, beforeResult: async () => {} };
after(closeOpenSessions);

/** The served page after a priced run ends or parks. */
async function pricedRun(t, script, price, hooks = {}) {
  const { server, runners: [store] } = await stores({ runners: 1 });
  await queue(server, "run-1");
  const { tools } = suiteTools();
  const createLoop = createAdapterLoop(piAdapterSpec({ script, tools, hooks: { ...quiet, ...hooks } }, { price }));
  const runner = startRunner({ store, createLoop, name: "runner-a", ...TIMING });
  t.after(() => runner.close());
  const row = await until(async () => {
    const now = await server.runs.get("run-1");
    return ["ended", "failed", "stopped", "parked"].includes(now.state) && now.runner === null && now;
  }, "the run's end or park", 30_000);
  const viewDeps = { origin: "", serverSecrets: () => [] };
  const timelineDeps = { serverSecrets: viewDeps.serverSecrets, keyEnv: () => ({}) };
  const timelines = runTimelines({
    context: BACKGROUND_CONTEXT,
    timelineRows: (forStore, id, context, calls) => servedTimelineRows(timelineDeps, forStore, id, context, calls),
    runView: (forStore, id) => viewOverStore(forStore, id, viewDeps),
  });
  return { row, page: await timelines.page(server, "run-1", 0, 0, 100) };
}

function assertCost(page, usd, requests, basis = "estimate") {
  const usage = page.rows.find((row) => row.kind === "usage")?.usage;
  assert.deepEqual([usage?.usd, usage?.requests], [usd, requests], "the usage row shows the booked cost and request count");
  assert.deepEqual([page.cost?.usd, page.cost?.basis], [usd, basis], "the page cost agrees with the usage row");
}

test("a priced run's served timeline shows the cost the runner booked, request by request", async (t) => {
  // Two requests (a call, then the answer), each booked at $0.25 by the runner.
  const { row, page } = await pricedRun(t, [{ call: "read" }, { say: "done" }], () => 0.25);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assertCost(page, 0.5, 2);
});

test("a request's booked cost is on the served timeline once it is booked, never only at the run's end: a run parked on an ask shows it", async (t) => {
  // The first request asks for a call the gate asks a person about: the run parks with no end written.
  const { row, page } = await pricedRun(t, [{ call: "asked" }, { say: "done" }], () => 0.25);
  assert.equal(row.state, "parked", JSON.stringify(row));
  assertCost(page, 0.25, 1);
});

test("each answer carries its own request's booking, never another's", async (t) => {
  const script = [{ call: "read" }, { say: "done" }];
  let n = 0;
  const { row, page } = await pricedRun(t, script, () => (n += 1) * 0.25);
  assert.equal(row.state, "ended", JSON.stringify(row));
  // The first request booked $0.25 and the second $0.50.
  assertCost(page, 0.75, 2);
});

test("an answer whose booking comes after pi has it carries that booking: its cost waits for it, never reads none", async (t) => {
  // The proxy books a request once its client has the answer (host/proxy.ts). Each booking here lands only once the loop
  // waits for it (the kernel's awaitingBookings hook): ordered by events, so an answer's cost read that does not wait for
  // its booking always reads before it lands. (The bound only lets a booking no one waits for land late; it orders
  // nothing the fix needs.)
  let waiting = () => {};
  let waited = new Promise((resolve) => (waiting = resolve));
  const hooks = {
    awaitingBookings: () => waiting(),
    beforeBooking: async () => {
      let timer;
      await Promise.race([waited, new Promise((resolve) => (timer = setTimeout(resolve, 15_000)))]);
      clearTimeout(timer);
      waited = new Promise((resolve) => (waiting = resolve));
    },
  };
  const { row, page } = await pricedRun(t, [{ call: "read" }, { say: "done" }], () => 0.25, hooks);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assertCost(page, 0.5, 2);
});

test("a run whose model has no price shows its cost unknown on the served timeline, never $0", async (t) => {
  const { row, page } = await pricedRun(t, [{ say: "done" }], () => null);
  assert.equal(row.state, "ended", JSON.stringify(row));
  assertCost(page, null, 1, "unpriced");
  assert.equal(page.cost.unpriced, 1);
});
