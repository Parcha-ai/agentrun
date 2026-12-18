// A model booking can reach the journal while its answer is still in flight.
// Exercise all four reads against the same live claim and usage route.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runReadRoutes } from "../dist/routes/run-read.js";
import { usageRoute } from "../dist/routes/usage.js";
import { readAheadOf } from "../dist/read-ahead.js";
import { journalSubmissions } from "../dist/runner/journal-reader.js";
import { listRuns, readRun, readRunReads } from "../dist/store-reads/runs.js";
import { viewOverStore } from "../dist/store-view.js";
import { queued, storeOn } from "./store-helpers.mjs";

async function working(t) {
  const { store } = await storeOn(t);
  const id = "working";
  await queued(store, id);
  const claim = await store.claim(id, "runner", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const append = writes => commitWrites(journal, writes, context);
  let next = 2;
  const entry = (conversationId, kind, data) => ({
    type: "entry", value: { id: ++next, conversationId, kind, data },
  });
  await append([
    { type: "conversation", value: { id: 1 } },
    { type: "conversation", value: { id: 2 } },
    entry(1, "agentrun.session.key", { key: "root", conversation: 2 }),
  ]);
  const { runRead } = runReadRoutes({
    ctx: context, readSources: { store }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: x => x }),
  });
  const list = () => listRuns(store, {}, context);
  const usage = usageRoute({ store, ctx: context, agents: { request: read => read(), store: { listRuns: list } } });
  return {
    async checkReadAhead() {
      const ahead = readAheadOf(store);
      try {
        await readRunReads(ahead.store, id, context, "whole");
        ahead.freeze();
        // Both the list projection and the view's whole journal must hit the same scan.
        assert.equal((await readRun(ahead.store, id, context, "whole")).costUsd ?? null, null);
        const submissions = await journalSubmissions(ahead.store.readJournal(id), context);
        assert.equal(submissions.at(-1).reason, "aborted");
        assert.deepEqual(ahead.misses, []);
      } finally {
        await ahead.release();
      }
    },
    async startTurn() {
      const user = entry(1, "pi.user", {});
      user.value.model = [{ role: "user", content: "Continue.", timestamp: 0 }];
      const input = { type: "input", id: ++next, conversationId: 1, entry: user.value.id };
      await append([user, entry(1, "agentrun.request_started", {}), { type: "submission", value: { ...input, status: "placed" } }]);
      return () => append([{ type: "submission", value: { ...input, status: "unanswered", reason: "aborted" } }]);
    },
    async request(turn) {
      await append([entry(2, "runner.request", { turn, model: "example", heldUsd: 0.5 })]);
    },
    async book(turn, usd, bookedUsd = usd) {
      const providerIds = { "request-id": String(turn) };
      await append([
        entry(2, "runner.response", { turn, providerIds }),
        entry(2, "runner.turn", { turn, usd, bookedUsd, providerIds, rule: "answered" }),
      ]);
    },
    async answer(turn, total) {
      const response = entry(1, "pi.assistant", {});
      response.value.model = [{
        role: "assistant", stopReason: "stop", content: [], usage: { cost: { total } }, timestamp: 0,
        providerIds: { "request-id": String(turn) }, agentrunRequestOutcome: { kind: "answer" },
      }];
      await append([response]);
    },
    async check(usd, known = usd) {
      const [listed] = await list();
      const read = await readRun(store, id, context);
      const { cost } = await viewOverStore(store, id, { origin: "", serverSecrets: () => [] });
      const { cost: served } = await runRead(id, "");
      const report = await usage(new URL("http://localhost/usage?from=2026-11-08&to=2026-11-09"));
      assert.deepEqual({
        listed: listed.costUsd ?? null, single: read.costUsd ?? null, detail: cost.usd,
        billable: served.billable_usd, usage: report.total_usd, unpriced: report.unpriced_runs,
      }, { listed: usd, single: usd, detail: usd, billable: usd, usage: known, unpriced: Number(usd === null) });
      if (usd === null) {
        assert.deepEqual([served.usd, cost.so_far_usd, cost.unpriced], [null, known, 1]);
        assert.equal(report.lines.find(line => line.meter === "tokens")?.unpriced_runs, 1);
      }
      const row = await store.runs.get(id);
      assert.deepEqual([row.state, row.costUsd], ["running", null]);
    },
  };
}

test("live reads include booked requests before answers arrive and exclude an open hold", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.25);
  await run.request(2);
  await run.book(2, 0.125);
  await run.request(3);
  await run.check(0.375);
});

test("a cut request is unpriced from the abort until its booking arrives", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.25);
  const abort = await run.startTurn();
  await run.request(2);
  await run.check(0.25);
  await abort();
  await run.checkReadAhead();
  await run.check(null, 0.25);
  await run.book(2, 0.125);
  await run.check(0.375);
});

test("a booking of unknown price keeps the known subtotal while the turn runs", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.25);
  await run.request(2);
  await run.book(2, null);
  await run.check(null, 0.25);
  // The total is still unknown. The next usage read must pick up the new subtotal.
  await run.request(3);
  await run.book(3, 0.125);
  await run.check(null, 0.375);
});

test("a hold booked for the cap is not a price for an answer without one", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, null, 0.5);
  await run.check(null, 0);
});

test("a hold alone adds no spend and a real zero price stays zero", async t => {
  const run = await working(t);
  await run.request(1);
  await run.check(0);
  await run.book(1, 0);
  await run.check(0);
});

test("a late answer counts its booking once and two equally priced requests count twice", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.125);
  await run.answer(1, 0.125);
  await run.check(0.125);
  await run.request(2);
  await run.book(2, 0.125);
  await run.check(0.25);
  await run.answer(2, 0.125);
  await run.check(0.25);
});

test("replaying one booking does not erase a different turn at the same price", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.125);
  await run.book(1, 0.125);
  await run.request(2);
  await run.book(2, 0.125);
  await run.check(0.25);
});
