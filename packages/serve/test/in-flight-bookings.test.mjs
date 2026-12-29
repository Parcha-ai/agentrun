// A model booking can reach the journal while its answer is still in flight.
// Exercise all four reads against the same live claim and usage route.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { DECISION_SESSION, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { purgeRun } from "../dist/agent-delete.js";
import { runTimeline, SERVED_JOURNAL } from "../dist/store-reads/journal.js";
import { metersOverStore, spendOverStore } from "../dist/store-reads/cap.js";
import { usersOf } from "../dist/run-view.js";
import { runReadRoutes } from "../dist/routes/run-read.js";
import { usageRoute } from "../dist/routes/usage.js";
import { readAheadOf } from "../dist/read-ahead.js";
import { reflectRequestId } from "../dist/runner/end-of-run.js";
import { sendCommand } from "../dist/runner/commands.js";
import { journalSubmissions } from "../dist/runner/journal-reader.js";
import { listRuns, readRun, readRunReads } from "../dist/store-reads/runs.js";
import { servedTimelineRows } from "../dist/run-timeline-served.js";
import { timelineOverStore, viewOverStore } from "../dist/store-view.js";
import { decisionKey } from "../dist/workflow/decisions.js";
import { queued, storeOn } from "./store-helpers.mjs";

async function working(t, id = "working", env) {
  const { store, clock } = env ?? await storeOn(t);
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
    ctx: context, readSources: { store }, runReadDepsFor: () => ({ now: () => clock.now, origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: x => x }),
  });
  const deps = { origin: "", serverSecrets: () => [], keyEnv: () => ({}) };
  const timelines = async () => [await timelineOverStore(store, id, deps), await servedTimelineRows(deps, store, id, context)];
  const list = () => listRuns(store, {}, context);
  const usage = usageRoute({ store, ctx: context, agents: { request: read => read(), store: { listRuns: list } } });
  return {
    timelines,
    cost: async () => (await runRead(id, "")).cost,
    usage: () => usage(new URL("http://localhost/usage?from=2026-11-08&to=2026-11-09")),
    meters: () => metersOverStore(store, id, context),
    async decisions(...charges) {
      const doc = (kind, key, value) => ({
        type: "document.create", record: { id: ++next, kind, scope: { kind: "session" }, history: "latest", fork: "asOf", key },
        content: { kind: "base", version: 1, value },
      });
      const conversation = ++next;
      await append([
        { type: "conversation", value: { id: conversation } },
        entry(1, "agentrun.session.key", { key: DECISION_SESSION, conversation }),
        doc("agentrun.decisions.count", undefined, { count: charges.length }),
      ]);
      for (const [i, { parallel, usd }] of charges.entries()) {
        const turn = i + 1;
        const receipt = { id: String(turn), provider: "parallel", cost_basis: parallel ? "estimate" : "reported" };
        await append([
          doc("agentrun.decisions", decisionKey(i), receipt),
          entry(conversation, "runner.request", { turn, model: "decision:" + receipt.id, heldUsd: 0.5 }),
          entry(conversation, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" }),
        ]);
      }
    },
    async checkReplayCache(listFirst) {
      // Both the raw and deduplicated journal now end on the same entry.
      await append([entry(1, "note", {})]);
      const kept = async () => ({ meters: null, spend: await spendOverStore(store, id, context), learning: null });
      // Read the purge input before deletion, while the run is still listable.
      if (!listFirst) assert.equal((await kept()).spend.usd, 0.4);
      assert.equal((await list())[0].costUsd, 0.2);
      // Closing the row alone does not advance the journal.
      await store.runs.update(claim, { state: "ended", endedAt: clock.now, costUsd: 0.2 });
      await purgeRun({
        store, kept, madeFrom: async () => [], forgetCopies: async () => {}, forgetRun: async () => {}, forgetLeftMark: async () => {},
        turnOver: async () => false, waitMs: 0, pollMs: 1,
      }, id);
      assert.equal((await store.runs.get(id)).metrics.purged.spend.usd, 0.4);
    },
    async checkReadAhead() {
      const ahead = readAheadOf(store);
      try {
        await readRunReads(ahead.store, id, context, "whole");
        ahead.freeze();
        // Both the list projection and the view's whole journal must hit the same scan.
        assert.equal((await readRun(ahead.store, id, context, "whole")).costUsd ?? null, null);
        const submissions = await journalSubmissions(ahead.store.readJournal(id, SERVED_JOURNAL), context);
        assert.equal(submissions.at(-1).reason, "aborted");
        assert.deepEqual(ahead.misses, []);
      } finally {
        await ahead.release();
      }
    },
    endRound: () => append([entry(1, "agentrun.end", { outcome: "completed" })]),
    async startTurn(requestId, origin) {
      const user = entry(1, "pi.user", origin ? { origin } : {});
      user.value.model = [{ role: "user", content: "Continue.", timestamp: 0 }];
      const input = { type: "input", id: ++next, conversationId: 1, entry: user.value.id, requestId };
      await append([user, entry(1, "agentrun.request_started", {}), { type: "submission", value: { ...input, status: "placed" } }]);
      return () => append([{ type: "submission", value: { ...input, status: "unanswered", reason: "aborted" } }]);
    },
    async side(data, key = "secondary") {
      const conversation = ++next;
      await append([
        { type: "conversation", value: { id: conversation } },
        entry(1, "agentrun.session.key", { key, conversation }),
        entry(conversation, "runner.request", { turn: 1, model: "other", heldUsd: 0.5, ...data }),
      ]);
      return usd => append([entry(conversation, "runner.turn", { turn: 1, usd, bookedUsd: usd, rule: "answered" })]);
    },
    stop: () => sendCommand(store, id, { kind: "stop", body: {} }),
    async stopReads(book) {
      const open = await runRead(id, "");
      // Finish after GET snapshots the view but before it reads the bill.
      const snapshot = store.snapshot.bind(store);
      const gate = t.mock.method(store, "snapshot", async read => {
        const result = await snapshot(read);
        await book(0.125);
        await store.runs.update(claim, { state: "stopped", outcome: "stopped", endedAt: clock.now, costUsd: 0.375 });
        return result;
      }, { times: 1 });
      const landing = await runRead(id, "");
      assert.equal(gate.mock.callCount(), 1);
      return [open, landing, await runRead(id, "")];
    },
    async tool(tool = "lookup") {
      const conversation = ++next;
      await append([
        { type: "conversation", value: { id: conversation } },
        entry(1, "agentrun.session.key", { key: TOOL_SESSION, conversation }),
      ]);
      return (turn, usd, replay = false) => append([
        ...(replay ? [] : [entry(conversation, "runner.request", { turn, model: "paid:" + tool, tool, paid: true, heldUsd: 0.5 })]),
        entry(conversation, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" }),
      ]);
    },
    async request(turn) {
      await append([entry(2, "runner.request", { turn, model: "example", heldUsd: 0.5 })]);
    },
    async book(turn, usd, bookedUsd = usd, free = false) {
      const providerIds = { "request-id": String(turn) };
      await append([
        entry(2, "runner.response", { turn, providerIds }),
        entry(2, "runner.turn", { turn, usd, bookedUsd, providerIds, rule: "answered", ...(free && { free }) }),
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
    async park() {
      await append([entry(1, "agentrun.budget", { pending: { kind: "budget", cap_usd: 0.4, spent_usd: 0.375, needs_usd: 0.2 }, words: "Paused at the run's cap." })]);
      await store.release(claim, { state: "parked" });
    },
    async settledUsage() {
      return (await runTimeline(store, id, context, { settled: true })).find(row => row.kind === "usage");
    },
    async checkTimeline(usd, requests, first = false) {
      for (const rows of await timelines()) {
        const row = rows.find(e => e.kind === "usage");
        assert.ok(row);
        if (first) {
          const start = new Date((await store.runs.get(id)).startedAt).toISOString();
          assert.deepEqual([row.timestamp, row.created_at], [start, start]);
        }
        assert.equal(row.usage.usd, usd);
        assert.equal(row.usage.requests, requests);
        assert.ok(row.summary.includes(usd.toFixed(4)), row.summary);
      }
    },
    async check(usd, known = usd, state = "running") {
      const [listed] = await list();
      const read = await readRun(store, id, context);
      const { cost } = await viewOverStore(store, id, { origin: "", serverSecrets: () => [] });
      const { cost: served } = await runRead(id, "");
      const report = await this.usage();
      assert.deepEqual({
        listed: listed.costUsd ?? null, single: read.costUsd ?? null, detail: cost.usd, get: served.usd,
        billable: served.billable_usd, usage: report.total_usd, unpriced: report.unpriced_runs,
      }, { listed: usd, single: usd, detail: usd, get: usd, billable: usd, usage: known, unpriced: Number(usd === null) });
      if (usd === null) {
        assert.deepEqual([served.usd, cost.so_far_usd, cost.unpriced], [null, known, 1]);
        assert.equal(report.lines.find(line => line.meter === "tokens")?.unpriced_runs, 1);
      }
      const row = await store.runs.get(id);
      assert.deepEqual([row.state, row.costUsd], [state, null]);
      return Object.fromEntries(report.lines.map(line => [line.meter, line.usd]));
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

test("a pending paid request prevents a free label without spending its hold", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0, 0, true);
  for (const pending of [false, true]) {
    if (pending) await run.side({});
    const cost = await run.cost();
    assert.deepEqual([cost.usd, cost.free], [0, pending ? undefined : true]);
    for (const rows of await run.timelines()) {
      const row = rows.find(e => e.kind === "usage");
      assert.ok(row);
      assert.deepEqual([row.usage.usd, row.usage.requests, row.usage.free], [0, pending ? 2 : 1, pending ? undefined : true]);
      assert.equal(row.summary.includes("free model"), !pending);
    }
  }
});

for (const origin of [{ kind: "trigger", trigger_id: "trg-2", source: "webhook", owner: false }, { kind: "server", reason: "cap_raised" }]) {
  test(`live usage after a ${origin.kind} message counts only the original message`, async t => {
    const run = await working(t);
    await run.startTurn(undefined, origin);
    await run.request(1);
    await run.book(1, 0.125);
    for (const rows of await run.timelines()) {
      const message = rows.find(row => row.kind === "phase" && row.origin === origin.kind);
      assert.ok(message);
      assert.equal(message.text, "Continue.");
      assert.equal(message.trigger?.id, origin.trigger_id);
      const usage = rows.find(row => row.kind === "usage");
      assert.ok(usage);
      assert.equal(usersOf(rows), 1);
      assert.deepEqual([usage.origin, usage.trigger], [undefined, undefined]);
    }
  });
}

test("a booking before any visible row dates the first usage event from the run start", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.125);
  await run.checkTimeline(0.125, 1, true);
});

for (const parallel of [false, true]) {
  test("an unknown live model price keeps the decision subtotal once on " + (parallel ? "tools" : "tokens"), async t => {
    const run = await working(t);
    await run.request(1);
    await run.book(1, null);
    await run.decisions({ parallel, usd: 0.125 });
    const lines = await run.check(null, 0.125);
    assert.deepEqual([lines.tokens, lines.tools ?? 0], parallel ? [0, 0.125] : [0.125, 0]);
  });
}

test("mixed decisions leave an exact token subtotal before usage rounds its lines", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, null);
  await run.decisions({ parallel: false, usd: 0.1 }, { parallel: true, usd: 0.2 });
  const meters = await run.meters();
  assert.equal(meters.known.tokens, 0.1);
  assert.equal(meters.tools, 0.2);
});

test("usage rounds sub-micro decision charges after summing live runs", async t => {
  const env = await storeOn(t);
  const a = await working(t, "first", env);
  const b = await working(t, "second", env);
  for (const run of [a, b]) {
    await run.request(1);
    await run.book(1, null);
    await run.decisions({ parallel: false, usd: 0.0000006 });
  }
  const report = await a.usage();
  assert.deepEqual([report.total_usd, report.unpriced_runs], [0.000001, 2]);
  assert.equal(report.lines.find(line => line.meter === "tokens").usd, 0.000001);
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

test("a live timeline counts a booking before its answer without changing a budget pause", async t => {
  const run = await working(t);
  await run.startTurn();
  await run.request(1);
  await run.book(1, 0.25);
  await run.answer(1, 0.25);
  await run.request(2);
  await run.checkTimeline(0.25, 2);
  const settled = await run.settledUsage();
  assert.deepEqual(settled.usage, { usd: 0.25, requests: 1 });
  await run.book(2, 0.125);
  await run.check(0.375);
  await run.checkTimeline(0.375, 2);
  assert.deepEqual(await run.settledUsage(), settled);
  await run.park();
  await run.check(0.25, 0.25, "parked");
  await run.checkTimeline(0.25, 1);
});

test("live timeline pricing resumes on the follow-up after a learning round closes", async t => {
  const run = await working(t);
  await run.startTurn();
  await run.request(1);
  await run.book(1, 0.25);
  await run.answer(1, 0.25);
  await run.startTurn(reflectRequestId("working"));
  await run.request(2);
  await run.book(2, 0.125);
  await run.checkTimeline(0.25, 2);
  await run.answer(2, 0.125);
  await run.endRound();
  await run.startTurn();
  await run.request(3);
  await run.book(3, 0.125);
  await run.check(0.5);
  await run.checkTimeline(0.5, 3);
});

test("a cut with every request booked keeps the exact total", async t => {
  const run = await working(t);
  const abort = await run.startTurn();
  await run.request(1);
  await run.book(1, 0.25);
  await run.answer(1, 0.25);
  await abort();
  await run.check(0.25);
});

const pendingKinds = ["root", "side", "host", "lookup", "compute_time", "decision"];
for (const kind of pendingKinds) for (const answered of [false, true]) {
  test(`a stopped turn cannot bill an earlier subtotal while a late ${kind} booking lands (answer present: ${answered})`, async t => {
    const run = await working(t);
    const abort = await run.startTurn();
    await run.request(1);
    await run.book(1, 0.25);
    if (answered) await run.answer(1, 0.25);
    if (kind === "root") await run.request(2);
    const book = kind === "root" ? usd => run.book(2, usd)
      : kind === "decision" ? await run.side({ model: kind }, DECISION_SESSION)
      : kind === "side" || kind === "host" ? await run.side(kind === "side" ? { side: true } : { host: "web_search" })
      : await run.side({ model: "paid:" + kind, tool: kind, paid: true }, TOOL_SESSION);
    await run.check(0.25); // No spend from the open hold before the cut.
    await run.stop();
    await abort();
    await run.check(null, 0.25); // The tokens line keeps the subtotal and marks the run unpriced.
    const [open, landing, closed] = await run.stopReads(book);
    const prices = ({ cost }) => [cost.usd, cost.billable_usd, cost.learning_spend.bill_usd];
    assert.deepEqual([landing.status, landing.state, landing.pending?.kind], ["input_required", "idle", "stopped"]);
    for (const price of prices(landing)) assert.ok(price === null || price === 0.375, `unexpected cut price ${price}`);
    assert.deepEqual(prices(open), [null, null, null]);
    assert.deepEqual([open.cost.so_far_usd, open.cost.unpriced], [0.25, 1]);
    assert.deepEqual(prices(closed), [0.375, 0.375, 0.375]);
  });
}

test("a replayed tool booking cannot take spend from the tokens meter", async t => {
  const run = await working(t);
  await run.request(1);
  await run.book(1, 0.1);
  const book = await run.tool();
  await book(1, 0.2);
  assert.deepEqual(await run.check(0.3), { tokens: 0.1, tools: 0.2 });
  await book(1, 0.2, true);
  assert.deepEqual(await run.check(0.3), { tokens: 0.1, tools: 0.2 });
  await book(2, 0.2);
  assert.deepEqual(await run.check(0.5), { tokens: 0.1, tools: 0.4 });
});

for (const [tool, meter] of [["compute", "compute_time"], ["lookup", "tools"]]) {
  test("a replayed " + tool + " booking adds no token spend before the first model booking", async t => {
    const run = await working(t);
    const book = await run.tool(tool);
    await book(1, 0.2);
    assert.deepEqual(await run.check(0.2), { tokens: 0, [meter]: 0.2 });
    await book(1, 0.2, true);
    assert.deepEqual(await run.check(0.2), { tokens: 0, [meter]: 0.2 });
    await run.request(1);
    await run.book(1, 0.1);
    assert.deepEqual(await run.check(0.3), { tokens: 0.1, [meter]: 0.2 });
  });
}

for (const listFirst of [true, false]) {
  test("a replay with the same last journal entry keeps live and purge totals separate, " + (listFirst ? "list first" : "purge read first"), async t => {
    const run = await working(t);
    const book = await run.tool("compute");
    await book(1, 0.2);
    await book(1, 0.2, true);
    await run.checkReplayCache(listFirst);
  });
}
