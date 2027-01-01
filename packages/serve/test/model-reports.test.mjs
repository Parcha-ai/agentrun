import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { modelPortFor, SessionFenced, sessionSpendOf } from "@parcha/agentrun-kernel";
import { CapRefused, DECISION_SESSION, parkOf, runCap, takeRaises, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { message, raiseCap } from "../dist/runs-over-store.js";
import { momentOverStore, viewOverStore } from "../dist/store-view.js";
import { runTimeline } from "../dist/store-reads/journal.js";
import { assistant, user } from "./timeline-lib-support.mjs";
import { Connection } from "../dist/store/sqlite/connection.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { onPostgres } from "./store-target.mjs";
import { agentWithRevision, queued, storeOn } from "./store-helpers.mjs";
import { closeOpenSessions, piAdapterSpec } from "./conformance-pi-adapter.mjs";
import { STEADY_LEASE, until } from "./runner-support.mjs";
import { startRunner } from "../dist/runner/runner.js";
import { createAdapterLoop } from "../dist/runner/adapter-loop.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { bookCutRequests } from "../dist/runner/book-cut.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { runCostOf, endCostOf, bookedCapSpend } from "../dist/runner/metrics.js";
import { stepCostOf } from "../dist/runner/learning-end.js";
import { usageLinesOf } from "../dist/run-usage.js";
import { Gate, writesEntry } from "../dist/runner/loop.js";
import { KINDS } from "../dist/runner/journal-kinds.js";
import { journalTarget, storeCall } from "../dist/runner/run-child-host.js";

const key = "model";
const ask = { model: "example", inputTokensMax: 12 };
const amount = { input: 5, output: 3, cacheRead: 2, usd: 0.125 };
const report = { turn: 1, usd: amount.usd, bookedUsd: amount.usd, rule: "answered" };

async function setup(t, same = false, admission = {}) {
  const { store, file, clock } = await storeOn(t);
  const other = same ? store : (await storeOn(t, { file, role: "runner", clock })).store;
  const runId = t.name;
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" },
    { body: { input: {}, title: "Example", place: { mode: "runner" }, max_cost_usd: 0.6 } });
  const logs = [];
  const log = line => logs.push(line);
  async function open(db, claim, cap = Infinity) {
    const gate = new Gate(db.journal(claim));
    const harness = await Harness.open(gate.journal, { models: createModels(), registry: createRegistry() }, ctx);
    const sessions = journalSessions(harness, ctx, { flush: () => db.flush(), claim });
    const writer = await sessions.open(key);
    const events = [];
    const booking = await modelPortFor(writer, {
      key, modelReports: db.modelReports?.session(claim, key, log),
      beforeRequest: ({ spentUsd }) => spentUsd + 0.5 <= cap ? { holdUsd: 0.5, ...admission } : { refuse: "full" },
      onEvent: e => events.push(e),
    });
    const end = async state => {
      const data = { state, summary: state, costUsd: 0.5, costUpperBound: true, ...(state === "stopped" && { outcome: "stopped" }) };
      const root = await harness.root(ctx);
      gate.expect(writesEntry(KINDS.end), { run: data });
      await harness.commit(tx => tx.appendEntry(root.id, { kind: KINDS.end, data }), ctx);
    };
    const append = async entry => {
      const root = await harness.root(ctx);
      await harness.commit(tx => tx.appendEntry(root.id, entry), ctx);
    };
    return { booking, events, writer, sessions, append, end, send: () => booking.models.beforeRequest(ask) };
  }
  const first = await store.claim(runId, "one", { leaseMs: 10000 });
  const lost = await open(store, first);
  const ticket = await lost.send();
  clock.now += 10001;
  const next = await other.claim(runId, same ? "one" : "two", { leaseMs: 10000 });
  const answer = (usd = amount.usd) => assert.rejects(lost.booking.models.afterRequest({
    ...amount, usd, servedHost: "model.example", providerIds: { "x-request-id": "abc" },
  }, ticket, { end: "answered", label: "error", reason: "private text", usd }), SessionFenced);
  const rows = () => store.modelReports.forRun(runId);
  const read = () => journalEntries(other.readJournal(runId), ctx);
  return { store, other, file, clock, runId, first, next, open, answer, rows, read, logs, log };
}

const digest = text => createHash("sha256").update(text).digest("hex");
const reportKey = id => `model-report.${id}.${digest(JSON.stringify([key, report.turn]))}`;
const waiting = { key, entry: 1, data: report };

test("a kept report names its run and the next runner takes it once", async t => {
  const s = await setup(t);
  await s.answer();
  assert.equal((await s.store.settings.get(reportKey(s.runId)))?.data.usd, amount.usd);
  assert.equal(await s.store.settings.get(reportKey(digest(s.runId))), undefined);
  const resumed = await s.open(s.other, s.next);
  await resumed.booking.bookCut();
  await resumed.booking.bookCut();
  assert.equal((await s.read()).filter(e => e.kind === "runner.turn").length, 1);
  assert.deepEqual(await s.rows(), []);
});

test("the next runner takes a hashed report once and removal drops a later one", async t => {
  const s = await setup(t);
  const legacy = reportKey(digest(s.runId));
  await s.store.settings.put(legacy, waiting);
  const resumed = await s.open(s.other, s.next);
  await resumed.booking.bookCut();
  await resumed.booking.bookCut();
  assert.equal(runCostOf(await s.read()).usd, amount.usd);
  assert.equal(await s.store.settings.get(legacy), undefined);
  await s.other.runs.update(s.next, { state: "ended", summary: "done" });
  await s.store.settings.put(legacy, waiting);
  await s.store.runs.remove(s.runId);
  assert.equal(await s.store.settings.get(legacy), undefined);
});

test("server open drops reports only for removed and purged runs", async t => {
  const { store, file, clock } = await storeOn(t);
  for (const id of ["running", "parked", "ended", "gone.remove", "gone.purge"]) {
    await queued(store, id);
    const claim = await store.claim(id, "one");
    if (id === "parked") await store.release(claim, { state: "parked" });
    else if (id !== "running") await store.runs.update(claim, { state: "ended", summary: "done" });
    if (id === "gone.remove") await store.runs.remove(id);
    if (id === "gone.purge") await store.runs.purge(id, { meters: null, spend: { usd: 0 } });
    await store.settings.put(reportKey(id), waiting);
  }
  await store.settings.put(reportKey(digest("running")), waiting);
  await store.close();
  const { store: reopened } = await storeOn(t, { file, clock });
  try {
    for (const id of ["gone.remove", "gone.purge"]) assert.equal(await reopened.settings.get(reportKey(id)), undefined);
    for (const id of ["running", "parked", "ended", digest("running")]) {
      assert.deepEqual(await reopened.settings.get(reportKey(id)), waiting);
    }
  } finally {
    await reopened.close();
  }
});

const connection = onPostgres ? PgConnection.prototype : Connection.prototype;

test("server open batches live report owners without adding transactions", async t => {
  const { store, file, clock } = await storeOn(t);
  const ids = ["working.one", "working.two", "working.three"];
  for (const id of ids) {
    await queued(store, id);
    await store.claim(id, "one");
  }
  await store.close();

  // Measure the same server open without reports first. Other startup work has transactions of its own.
  const transaction = t.mock.method(connection, "transaction");
  const { store: empty } = await storeOn(t, { file, clock });
  const baseline = transaction.mock.callCount();
  for (const id of ids) await empty.settings.put(reportKey(id), waiting);
  await empty.close();

  transaction.mock.resetCalls();
  const all = t.mock.method(connection, "all");
  const { store: reopened } = await storeOn(t, { file, clock });
  try {
    assert.equal(transaction.mock.callCount(), baseline);
    const reads = all.mock.calls.filter(({ arguments: [, ...params] }) => ids.some(id => params.includes(id)));
    assert.equal(reads.length, 1);
    assert.deepEqual(reads[0].arguments.slice(1).sort(), ids.slice().sort());
    for (const id of ids) assert.deepEqual(await reopened.settings.get(reportKey(id)), waiting);
  } finally {
    await reopened.close();
  }
});

test("server open survives a failed report sweep and retries on the next open", async t => {
  const { store, file, clock } = await storeOn(t);
  const orphan = reportKey("missing.run");
  await store.settings.put(orphan, waiting);
  await store.close();

  const original = connection.all;
  const read = t.mock.method(connection, "all", async function (sql, ...params) {
    if (params.includes("model-report.")) throw new Error(orphan + "\n" + JSON.stringify(waiting));
    return original.call(this, sql, ...params);
  });
  const warn = t.mock.method(console, "warn", () => {});
  const { store: reopened } = await storeOn(t, { file, clock });
  try {
    assert.deepEqual(warn.mock.calls.map(call => call.arguments), [["model_report_sweep_failed"]]);
    assert.deepEqual(await reopened.settings.get(orphan), waiting);
  } finally {
    read.mock.restore();
    warn.mock.restore();
    await reopened.close();
  }
  const { store: retried } = await storeOn(t, { file, clock });
  try {
    assert.equal(await retried.settings.get(orphan), undefined);
  } finally {
    await retried.close();
  }
});

test("reading, taking and dropping a report leave a longer run id alone", async t => {
  const s = await setup(t);
  const longer = s.runId + ".abc";
  await queued(s.store, longer);
  for (const id of [s.runId, longer]) await s.store.settings.put(reportKey(id), waiting);
  assert.deepEqual(await s.rows(), [waiting]);
  await (await s.open(s.other, s.next)).booking.bookCut();
  assert.deepEqual(await s.rows(), []);
  assert.deepEqual(await s.store.modelReports.forRun(longer), [waiting]);
  await s.other.runs.update(s.next, { state: "ended", summary: "done" });
  await s.store.settings.put(reportKey(s.runId), waiting);
  await s.store.runs.remove(s.runId);
  assert.equal(await s.store.settings.get(reportKey(s.runId)), undefined);
  assert.deepEqual(await s.store.settings.get(reportKey(longer)), waiting);
});

for (const same of [false, true]) test(same ? "local and stored answers book once" : "another runner books the reported answer before cutting", async t => {
  const s = await setup(t, same);
  await s.answer();
  const resumed = await s.open(s.other, s.next);
  await resumed.booking.bookCut();
  assert.equal(resumed.booking.spentUsd(), amount.usd);
  const turns = (await resumed.writer.read()).filter(r => r.kind === "runner.turn");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].data.cut, undefined);
  assert.equal(turns[0].data.usage.output, 3);
  assert.equal(turns[0].data.servedHost, "model.example");
  assert.equal(turns[0].data.providerIds["x-request-id"], "abc");
  assert.equal(resumed.events.filter(e => e.type === "request_end").length, 1);
  assert.deepEqual(await s.rows(), []);
});

test("a fresh runner process books the answer with no in-memory handoff", async t => {
  const s = await setup(t);
  await s.answer();
  await promisify(execFile)(process.execPath, ["--import=./test/fixtures/sqlite-guard-register.mjs",
    "test/fixtures/model-report-takeover.mjs", s.file, s.runId, String(s.clock.now + 10001)], {
    cwd: new URL("../", import.meta.url), timeout: 60000,
  });
  const entries = await s.read();
  assert.equal(runCostOf(entries).usd, amount.usd);
  assert.equal(runCostOf(entries).atMost, 0);
  assert.equal(entries.filter(e => e.kind === "runner.turn").length, 1);
  assert.deepEqual(await s.rows(), []);
});

test("a repeated report never replaces an ordinary booking", async t => {
  const s = await setup(t);
  await s.answer();
  await (await s.open(s.other, s.next)).booking.bookCut();
  await s.store.modelReports.session(s.first, key, s.log).refused({ ...report, usd: 0, bookedUsd: 0 });
  await (await s.open(s.other, s.next)).booking.bookCut();
  assert.equal(runCostOf(await s.read()).usd, amount.usd);
  assert.deepEqual(await s.rows(), []);
});

test("a late answer lowers the original cut once across usage, cap, learning and run cost", async t => {
  const s = await setup(t);
  const resumed = await s.open(s.other, s.next);
  await resumed.booking.bookCut();
  assert.equal(runCostOf(await s.read()).atMost, 1);
  await s.answer();
  assert.doesNotMatch(JSON.stringify(await s.rows()), /private text/);
  for (let i = 0; i < 2; i++) {
    const again = await s.open(s.other, s.next, 0.75);
    await again.booking.bookCut();
    assert.equal(again.booking.spentUsd(), amount.usd);
    const entries = await s.read();
    const cost = runCostOf(entries);
    assert.equal(cost.usd, amount.usd);
    assert.equal(cost.atMost, 0);
    assert.equal(stepCostOf(entries, []).costUsd, amount.usd);
    assert.equal(bookedCapSpend(entries), amount.usd);
    const usage = usageLinesOf(entries);
    assert.equal(usage.lines.reduce((sum, line) => sum + line.usd, 0), cost.usd);
    assert.equal(usage.total.usd, cost.usd);
    assert.equal(entries.filter(e => e.kind === "runner.turn").length, 1);
    assert.equal(entries.find(e => e.kind === "runner.turn").data.cut, undefined);
  }
  assert.deepEqual(await s.rows(), []);
});

test("an answer above the cut cannot increase the booking", async t => {
  const s = await setup(t);
  await (await s.open(s.other, s.next)).booking.bookCut();
  await s.answer(1);
  await (await s.open(s.other, s.next)).booking.bookCut();
  assert.equal(runCostOf(await s.read()).usd, 0.5);
  assert.ok(s.logs.some(line => line.includes(s.runId) && line.includes("above")));
  assert.deepEqual(await s.rows(), []);
});

for (const state of ["ended", "stopped"]) test(state + " turn keeps its cost through a follow-up", async t => {
  const s = await setup(t);
  const claimed = await s.open(s.other, s.next);
  await claimed.booking.bookCut();
  await claimed.end(state);
  await s.answer();
  await s.other.runs.reopen(s.runId, { kind: "steer", body: { text: "Again", message_id: "second" } });
  const again = await s.open(s.other, await s.other.claim(s.runId, "three"));
  await again.booking.bookCut();
  assert.equal(again.booking.spentUsd(), 0.5);
  const ticket = await again.send();
  await again.booking.models.afterRequest(amount, ticket, { end: "answered", usd: amount.usd });
  assert.equal(runCostOf(await s.read()).usd - 0.5, amount.usd);
  assert.deepEqual(await s.rows(), []);
});

test("the settled Pi timeline counts the answer once after a cut is lowered", async t => {
  const s = await setup(t);
  const claimed = await s.open(s.other, s.next);
  await claimed.booking.bookCut();
  await s.answer();
  await (await s.open(s.other, s.next)).booking.bookCut();
  const { model } = assistant([{ type: "text", text: "Done" }], 0, { usage: { ...amount, cost: { total: amount.usd } } });
  await claimed.append({ kind: "pi.assistant", model });
  const rows = await runTimeline(s.store, s.runId, ctx, { settled: true });
  assert.deepEqual(rows.filter(row => row.kind === "usage").map(row => row.usage), [{ usd: amount.usd, requests: 1 }]);
  assert.equal(runCostOf(await s.read()).usd, amount.usd);
});

function gateAt(sessions, capUsd) {
  return runCap({ sessions, capUsd: () => capUsd, modelOf: id => ({
    id, api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100,
  }) });
}

const request = { key, label: key, model: ask.model, turn: 2, maxTurns: null, inputTokensMax: 675000 };
async function paused(t, bookBeforeRelease) {
  const s = await setup(t);
  const claimed = await s.open(s.other, s.next);
  await claimed.booking.bookCut();
  await claimed.append({ kind: "pi.user", model: user("Go").model });
  const refused = await gateAt(claimed.sessions, 0.6).before({ ...request, spentUsd: 0.5 });
  assert.equal(refused.figures.leastCapUsd, 1.18);
  const { words, pending } = parkOf(new CapRefused(refused.refuse, refused), 0.6);
  await claimed.append({ kind: KINDS.budget, data: { words, pending } });
  if (bookBeforeRelease) {
    await s.answer();
    await bookCutRequests(s.other.journal(s.next), ctx, () => s.other.flush(),
      { reports: s.other.modelReports, claim: s.next, reportsOnly: true });
  }
  await s.other.release(s.next, { state: "parked" });
  if (!bookBeforeRelease) await s.answer();
  const moment = await momentOverStore(s.store, s.runId);
  assert.equal(moment.paused, true);
  await assert.rejects(message(s.store, moment, "Go"), { code: "budget_reached", status: 409 });
  assert.equal((await s.other.runs.get(s.runId)).state, "parked");
  assert.equal((await s.read()).filter(e => e.kind === "runner.request").length, 1);
  return { ...s, moment, sessions: claimed.sessions };
}

test("a corrected run cost leaves the turn limit at its recorded figures", async t => {
  const s = await setup(t);
  const claimed = await s.open(s.other, s.next);
  await claimed.booking.bookCut();
  await claimed.append({ kind: "pi.user", model: user("Go").model });
  const pending = { kind: "budget", limit: "turn", cap_usd: 0.5, spent_usd: 0.5, needs_usd: 0.2 };
  await claimed.append({ kind: KINDS.budget, data: { words: "Paused.", pending } });
  await s.answer();
  await bookCutRequests(s.other.journal(s.next), ctx, () => s.other.flush(),
    { reports: s.other.modelReports, claim: s.next, reportsOnly: true });
  await s.other.release(s.next, { state: "parked" });
  assert.equal(runCostOf(await s.read()).usd, amount.usd);
  const view = await viewOverStore(s.store, s.runId, { origin: "", serverSecrets: () => [] });
  assert.equal(view.pending.limit, "turn");
  assert.equal(view.pending.cap_usd, 0.5);
  assert.equal(view.pending.spent_usd, 0.5);
  assert.equal(view.pending.suggested_cap_usd, undefined);
});

test("a paused run offers the least sufficient raise from the corrected spend", async t => {
  const s = await paused(t, true);
  const { pending, status, state } = await viewOverStore(s.store, s.runId, { origin: "", serverSecrets: () => [] });
  assert.deepEqual([status, state], ["input_required", "waiting"]);
  assert.equal(pending.spent_usd, amount.usd);
  assert.equal(pending.least_cap_usd, 0.8);
  const lower = await gateAt(s.sessions, 0.79).before({ ...request, spentUsd: amount.usd });
  assert.equal(lower.figures.leastCapUsd, pending.least_cap_usd);
  assert.equal((await raiseCap(s.store, s.moment, pending.least_cap_usd)).resumed, true);
});

test("a late report leaves the run paused until a raise, then the freed room counts to the new cap", async t => {
  const s = await paused(t, false);
  assert.equal((await raiseCap(s.store, s.moment, 0.8)).resumed, true);
  const next = await s.other.claim(s.runId, "three");
  const commands = await s.other.commands(s.runId, 0);
  const raised = takeRaises({ capUsd: s.moment.maxCostUsd, pause: s.moment.pause },
    commands.filter(c => c.kind === "raise").map(c => ({ id: c.id, usd: c.body.capUsd })));
  assert.equal(raised.followUps, 1);
  const again = await s.open(s.other, next);
  await again.booking.bookCut();
  assert.equal(again.booking.capSpentUsd(), amount.usd);
  const gate = gateAt(again.sessions, raised.capUsd);
  const port = await modelPortFor(again.writer, { key, beforeRequest: gate.before });
  const ticket = await port.models.beforeRequest(request);
  await port.models.afterRequest({ input: 675000, output: 0, usd: 0.675 }, ticket, { end: "answered", usd: 0.675 });
  assert.equal(bookedCapSpend(await s.read()), 0.8);
  await assert.rejects(port.models.beforeRequest(ask), /spend_cap_reached/);
});

test("one failed report read at run end leaves the answer readable and the completed end intact", async t => {
  const s = await setup(t);
  await (await s.open(s.other, s.next)).booking.bookCut();
  await s.other.release(s.next, { state: "running" });
  s.clock.now = Date.now();

  const reports = s.other.modelReports;
  const read = reports.forRun;
  let ending = false;
  let failures = 0;
  reports.forRun = async runId => {
    if (ending && !failures) {
      failures++;
      throw new Error("report read unavailable");
    }
    return read(runId);
  };
  const spec = piAdapterSpec({ script: [{ say: "done" }], tools: {},
    hooks: { beforeIntent: async () => {}, beforeResult: async () => {} } });
  const loop = createAdapterLoop((claim, run) => ({
    ...spec(claim, run), endCost: async () => endCostOf(runCostOf(await s.read())),
  }));
  const runner = startRunner({
    store: s.other, name: "last", ...STEADY_LEASE, pollMs: 20,
    // The answer arrives after the turn drain, just before the run's final cost read.
    createLoop: deps => loop({ ...deps, ledgerSettled: async () => {
      await s.answer();
      ending = true;
    } }),
  });
  try {
    const row = await until(async () => {
      const run = await s.store.runs.get(s.runId);
      return run.endedAt !== null && run;
    }, "the final run row", 15000);
    assert.equal(failures, 1);
    assert.equal(row.state, "ended");
    assert.equal(row.costAtMostUsd, 0.5);
    const entries = await s.read();
    assert.deepEqual(entries.filter(e => e.kind === KINDS.end).map(({ data }) =>
      [data.state, data.costUsd, data.costUpperBound]), [["ended", 0.5, true]]);
    assert.ok(!entries.some(e => e.kind === "runner.modelReport"));
    assert.deepEqual((await s.rows()).map(row => row.data.usd), [amount.usd]);
  } finally {
    await runner.close();
    await closeOpenSessions();
  }
});

test("a no-loop end takes the report before cutting", async t => {
  const s = await setup(t);
  await s.answer();
  await bookCutRequests(s.other.journal(s.next), ctx, () => s.other.flush(), { reports: s.other.modelReports, claim: s.next });
  assert.equal(runCostOf(await s.read()).usd, amount.usd);
  assert.deepEqual(await s.rows(), []);
});

test("only the admitting epoch and valid figures are accepted, without logging contents", async t => {
  const s = await setup(t);
  await queued(s.store, "other");
  const wrong = await s.store.claim("other", "one");
  for (const [claim, data] of [[s.next, report], [wrong, report], [s.first, { ...report, usd: -1 }], [s.first, { ...report, usd: NaN }], [s.first, { ...report, bookedUsd: "private" }], [s.first, { ...report, turn: 7 }]]) {
    const before = s.logs.length;
    await s.store.modelReports.session(claim, key, s.log).refused(data);
    assert.equal(s.logs.length, before + 1);
    assert.doesNotMatch(s.logs.at(-1), /private|NaN|-1/);
    assert.deepEqual(await s.rows(), []);
  }
  const keep = s.store.modelReports.session(s.first, key, s.log);
  await keep.refused({ ...report, note: "private", providerError: "private", providerIds: { authorization: "private" } });
  await keep.refused({ ...report, usd: 0 });
  const rows = await s.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].data.usd, amount.usd);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  await keep.remove(report.turn);
  assert.deepEqual(await s.rows(), rows, "the previous claim cannot discard the next claim's report");
});

for (const operation of ["purge", "remove"]) test(operation + " and a concurrent answer leave no report", async t => {
  const s = await setup(t);
  await s.other.runs.update(s.next, { state: "ended", summary: "done" });
  const keep = s.store.modelReports.session(s.first, key, s.log);
  await keep.refused(report);
  assert.equal((await s.rows()).length, 1);
  await Promise.all([keep.refused(report), s.other.runs[operation](s.runId, { meters: null, spend: { usd: 0 } })]);
  await keep.refused(report);
  assert.deepEqual(await s.rows(), []);
});

test("two successive losses book each request once", async t => {
  const s = await setup(t);
  await s.answer();
  const second = await s.open(s.other, s.next);
  await second.booking.bookCut();
  const ticket = await second.send();
  s.clock.now += 10001;
  const third = await s.store.claim(s.runId, "three");
  await assert.rejects(second.booking.models.afterRequest(amount, ticket, { end: "answered", usd: amount.usd }), SessionFenced);
  const last = await s.open(s.store, third);
  await last.booking.bookCut();
  assert.equal(last.booking.spentUsd(), 2 * amount.usd);
  assert.deepEqual(await s.rows(), []);
});

test("no answer leaves the cut at its bound", async t => {
  const s = await setup(t);
  const claim = await s.open(s.other, s.next);
  await claim.booking.bookCut();
  assert.equal(sessionSpendOf(await claim.writer.read()).spentUsd, 0.5);
  assert.equal(runCostOf(await s.read()).atMost, 1);
});

for (const name of ["plan", "freeRequest"]) test(name + " still costs zero", async t => {
  const s = await setup(t, false, { [name]: true });
  await s.answer();
  const claim = await s.open(s.other, s.next);
  await claim.booking.bookCut();
  assert.equal(runCostOf(await s.read()).usd, 0);
});

test("a separate process cannot submit reports or append a correction", async () => {
  const bound = { claim: { runId: "run" } };
  await assert.rejects(storeCall({}, "modelReports.session", [], bound, () => {}), /may not/);
  const target = journalTarget({ commit: async () => ({ stored: 1 }) }, {}, () => undefined);
  await assert.rejects(target("commit", [[[{ type: "entry", value: { kind: "runner.modelReport", data: report } }]]]), /model report/);
});

test("the paid and decision sessions do not accept model reports", async t => {
  const s = await setup(t);
  for (const session of [DECISION_SESSION, TOOL_SESSION]) await s.store.modelReports.session(s.first, session, s.log).refused(report);
  assert.deepEqual(await s.rows(), []);
});
