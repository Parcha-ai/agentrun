// An ended run's cost as a reader that bills takes it, on GET /v2/runs/{id} from a server over the store (`all_in_usd`
// first, then `usd`): it holds on a null and bills a reported figure, $0 included. So beside booked usage an ended run's
// cost never reads $0 and `all_in_usd` never reads below `usd`; a charge of no known cost keeps `usd` null, `unpriced`
// counting it and `so_far_usd` the booked part beside it (costsofar/1), which fails closed.
//   - every request booked at a known price: `usd` and `all_in_usd` the booked total;
//   - the cut final request: two requests answered and booked, the last cut with no answer, no usage and no hold;
//   - a compacted run whose final request was cut the same way: the compaction's summary is priced and counted, and the
//     cut request is still the one charge of no known cost, on the run and on its usage row;
//   - an end whose read of the booking failed (it stores the cost unknown): the run read reads the priced booking, so
//     the next GET heals it; with no booked request to read either, `unknown: "booking_unread"` says why;
//   - a run that learns whose end could not split its job's cost from its compile turn's (the job's figure stored
//     unknown beside a known whole): `usd` null, and `unknown: "job_unsplit"` says why (costunknown/2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { serverStoreOnTarget } from "./store-target.mjs";
import { client, FAUX, startServe, withEnv } from "./support.mjs";

const { openStore } = await import("../dist/store/index.js");
const { endCostOf, runCostOf } = await import("../dist/runner/metrics.js");
const { runEntries, runTimeline } = await import("../dist/store-reads/journal.js");
const { viewOverStore } = await import("../dist/store-view.js");
const { listRuns } = await import("../dist/store-reads/runs.js");
const { stats: statsOverStore } = await import("../dist/store-reads/stats.js");
const { agentCostOverStore } = await import("../dist/store-reads/learning.js");
const { REQUEST_STARTED } = await import("../dist/timeline/index.js");

const ROOT = 1;
const MODEL = "claude-opus-5-5";
const usage = { input: 2, output: 400, cacheRead: 9000, cacheWrite: 1200 };
const answer = (usd) => ["pi.assistant", undefined, [{ role: "assistant", provider: "anthropic", model: MODEL, stopReason: "stop", content: [{ type: "text", text: "ok" }], usage: { ...usage, cost: { total: usd } } }]];

/** A pi run's journal, step by step: `["answered", usd]` a request marked, answered and booked; `["compacted", own, summary]`
 *  a turn's request and a compaction's summary request leaving together, both booked, pi's one answer carrying both costs,
 *  then its compaction entry; `["cut"]` a request marked and sent, cut with no answer, no usage and no hold (booked `cut`,
 *  at no known cost); `["held", hold]` a request cut with no answer, booked at its cap's hold (cutathold/1: the cost is
 *  at most). */
function journalOf(steps) {
  const root = [["pi.user", undefined, [{ role: "user", content: "Classify this merchant." }]]];
  const records = [];
  let turn = 0;
  const booked = (usd) => ["runner.turn", { turn, usd, bookedUsd: usd, estimated: true, rule: "answered", usage }];
  for (const [kind, a, b] of steps) {
    if (kind === "answered") {
      turn += 1;
      root.push([REQUEST_STARTED, {}], answer(a));
      records.push(["runner.request", { turn, model: MODEL, heldUsd: 0.75 }], ["runner.response", { turn }], booked(a));
    } else if (kind === "compacted") {
      root.push([REQUEST_STARTED, {}], [REQUEST_STARTED, {}], answer(a + b), ["pi.compaction", { reason: "threshold" }, [{ role: "user", content: "Summary." }]]);
      turn += 1;
      records.push(["runner.request", { turn, model: MODEL, heldUsd: 0.75 }], ["runner.response", { turn }], booked(a));
      turn += 1;
      records.push(["runner.request", { turn, model: MODEL, heldUsd: 0.75 }], ["runner.response", { turn }], booked(b));
    } else if (kind === "held") {
      turn += 1;
      root.push([REQUEST_STARTED, {}]);
      records.push(["runner.request", { turn, model: MODEL, heldUsd: a }], ["runner.turn", { turn, usd: null, cut: true, bookedUsd: a, rule: "cut", atMost: true }]);
    } else {
      turn += 1;
      root.push([REQUEST_STARTED, {}]);
      records.push(["runner.request", { turn, model: MODEL }], ["runner.turn", { turn, usd: null, cut: true }]);
    }
  }
  return { root, records };
}

/** Run-1, a pi run that does not learn, under a $5 cap, written as its runner writes it: its journal, its end entry with
 *  the cost its booking gives (runCostOf), then the store's end. Before that end is written the run reads working, never
 *  completed. Returns GET /v2/runs/run-1 from a server over the store (none with `read` false), the store's row as the end
 *  left it, the usage row its settled timeline ends with, the server's client, and the lines it logged. `stored`: the
 *  figure the end stores in place of its booking's. `store`: no server; the store open, with the row and usage row.
 *  `job`: the run learns, and its end keeps one round whose job cost (reflect-hook.ts `job_cost_usd`) is this (null: its
 *  end could not split it from the compile turn's). `pending`: what that round's look-back cost was not known at the end.
 *  `followUp`: a message opened the run again and these steps answered it, its end keeping no round of its own. */
async function endedRun(t, steps, { endRead = "read", stored, read: reads = true, store: keep = false, job, pending = false, followUp } = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "run-cost-ended-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "agents");
  // The store the server opens too: on Postgres, a schema of the test's own.
  await serverStoreOnTarget();
  const store = await openStore({ dataDir: data, role: "server" });
  await store.agents.create({ id: "agent-1", name: "Classifier" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "pi" } });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "Classify this merchant." }, title: "t", place: { mode: "runner" }, max_cost_usd: 5, ...(job !== undefined ? { learning: { given: [], seed: "a".repeat(40), section: "", seedNotes: 0 } } : {}) } });
  const claim = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
  const journal = store.journal(claim);
  const HARNESS = await journal.mintId();
  const { root, records } = journalOf(steps);
  const writes = [{ type: "conversation", value: { id: ROOT } }, { type: "conversation", value: { id: HARNESS } }];
  writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.session.key", data: { key: "run:run-1", conversation: HARNESS } } });
  for (const [kind, d, model] of root) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind, ...(d === undefined ? {} : { data: d }), ...(model === undefined ? {} : { model }) } });
  for (const [kind, d] of records) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: HARNESS, kind, data: d } });
  await commitWrites(journal, writes, ctx);
  // `failed`: the end's read of the booking failed within its bound, so the end stores the cost unknown (adapter-loop.ts
  // endPatchOf), whatever the booking says.
  // `read`: the end stores what its booking gives by the end's own rule (endCostOf: a cut request's hold counted in it
  // makes the figure a bound).
  const { costUsd, costUpperBound } = stored !== undefined ? { costUsd: stored, costUpperBound: false } : endRead === "failed" ? { costUsd: null, costUpperBound: false } : endCostOf(runCostOf(await runEntries(store, "run-1", ctx)));
  await commitWrites(journal, [{ type: "entry", value: { id: await journal.mintId(), conversationId: ROOT, kind: "agentrun.end", data: { state: "ended", costUsd, ...(costUpperBound ? { costUpperBound } : {}) } } }], ctx);
  assert.equal((await viewOverStore(store, "run-1", { origin: "", serverSecrets: () => [] })).status, "working", "no completed read before the store's end");
  const round = job === undefined ? [] : [{ table: "learning_proposals", row: { round: 1, turn: {}, proposal: { state: "dropped", reason: "empty", detail: "d", answered_at: new Date().toISOString(), job_cost_usd: job, look_back_usd: job === null || pending ? null : Math.round((costUsd - job) * 1e9) / 1e9, ...(pending ? { look_back_pending: true } : {}) } } }];
  await store.runs.update(claim, { state: "ended", outcome: "completed", summary: "done", costUsd, costUpperBound, metrics: { path: "agent", workflow: null }, endedAt: Date.now() }, { also: round });
  if (followUp) {
    const both = journalOf([...steps, ...followUp]);
    const steer = await store.runs.reopen("run-1", { kind: "steer", body: { text: "And in short?" } });
    const again = await store.claim("run-1", "runner-a", { leaseMs: 60_000 });
    await store.take(again, steer.id);
    const next = store.journal(again);
    const more = [];
    for (const [kind, d, model] of [["pi.user", undefined, [{ role: "user", content: "And in short?" }]], ...both.root.slice(root.length)]) more.push({ type: "entry", value: { id: await next.mintId(), conversationId: ROOT, kind, ...(d === undefined ? {} : { data: d }), ...(model === undefined ? {} : { model }) } });
    for (const [kind, d] of both.records.slice(records.length)) more.push({ type: "entry", value: { id: await next.mintId(), conversationId: HARNESS, kind, data: d } });
    await commitWrites(next, more, ctx);
    const whole = endCostOf(runCostOf(await runEntries(store, "run-1", ctx))).costUsd;
    await commitWrites(next, [{ type: "entry", value: { id: await next.mintId(), conversationId: ROOT, kind: "agentrun.end", data: { state: "ended", costUsd: whole } } }], ctx);
    await store.runs.update(again, { state: "ended", outcome: "completed", summary: "done", costUsd: whole, metrics: { path: "agent", workflow: null }, endedAt: Date.now() });
  }
  const row = await store.runs.get("run-1");
  const usageRow = (await runTimeline(store, "run-1", ctx, { settled: true })).findLast((one) => one.kind === "usage")?.usage;
  if (keep) {
    t.after(() => store.close());
    return { store, row, usageRow };
  }
  await store.close();
  const lines = [];
  const server = await startServe({ data, port: 0, faux: FAUX, listerIdleMs: Infinity, log: (line) => lines.push(line) });
  t.after(() => server.close());
  const api = client(server.baseUrl, server.token);
  if (!reads) return { row, usageRow, api, lines };
  const read = await api("GET", "/runs/run-1");
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.equal(read.body.status, "completed");
  return { cost: read.body.cost, row, usageRow, api, lines };
}

/** The start sweep's one count line (cost-heal.ts), once it has read every run it reads: no ids in it. */
async function swept(lines) {
  for (let waited = 0; waited < 30_000; waited += 50) {
    const line = lines.find((one) => one.includes("cost_heal"));
    if (line) return line;
    await new Promise((next) => setTimeout(next, 50));
  }
  assert.fail(`no cost_heal line: ${JSON.stringify(lines)}`);
}

/** Run-1's cost as every reader of the store's figure reads it: /stats (agent-1's), /usage's total and its unpriced
 *  count, and the learning cost per run (GET /agents/agent-1/learning/cost: its run and its unknown count). */
async function readersOf(api) {
  const stats = (await api("GET", "/stats")).body;
  const usage = (await api("GET", "/usage")).body;
  const bill = (await api("GET", "/agents/agent-1/learning/cost")).body;
  return { stats: stats.cost?.usd ?? null, usage: usage.total_usd, usageUnpriced: usage.unpriced_runs, bill: bill.runs?.[0]?.cost_usd ?? null, billUnknown: bill.unknown_cost_runs, unattributed: bill.bill?.unattributed_usd, said: JSON.stringify({ stats: stats.cost, usage, bill }) };
}

const near = (got, want) => typeof got === "number" && Math.abs(got - want) < 1e-9;

/** What a reader that bills checks of an ended run's cost beside booked usage: never $0, `all_in_usd` never below `usd`,
 *  and a null never without `unpriced` to say why. No job's bill came in, so what its cap counts of `usd` is `usd`. */
function billable(cost) {
  const said = JSON.stringify(cost);
  assert.notEqual(cost.usd, 0, `usd never reads $0 beside booked usage: ${said}`);
  assert.notEqual(cost.all_in_usd, 0, `all_in_usd never reads $0 beside booked usage: ${said}`);
  if (typeof cost.all_in_usd === "number") assert.ok(typeof cost.usd === "number" && cost.all_in_usd >= cost.usd, `all_in_usd never below usd: ${said}`);
  if (cost.usd === null) assert.ok((cost.unpriced >= 1 && typeof cost.so_far_usd === "number") || ["booking_unread", "job_unsplit"].includes(cost.unknown), `a null says why: ${said}`);
  assert.equal(cost.cap_spent_usd, cost.usd, `what the cap counts of it: ${said}`);
}

test("an ended run with every request booked at a known price reads the booked total, never $0, all_in_usd not below it", { timeout: 60_000 }, async (t) => {
  const { cost, row } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]]);
  billable(cost);
  assert.ok(near(cost.usd, 0.23) && near(cost.all_in_usd, 0.23) && near(row.costUsd, 0.23), `the booked total on the run and in the store: ${JSON.stringify(cost)}`);
  assert.equal(cost.unpriced, undefined);
});

test("an ended run whose final request was cut with no usage reads usd null, unpriced 1, and the booked part as so_far_usd", { timeout: 60_000 }, async (t) => {
  const { cost, row } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["cut"]]);
  billable(cost);
  assert.deepEqual([cost.usd, cost.all_in_usd, cost.unpriced, row.costUsd], [null, null, 1, null], JSON.stringify(cost));
  assert.ok(near(cost.so_far_usd, 0.12), `the booked part: ${JSON.stringify(cost)}`);
});

test("a compacted run whose final request was cut still reads usd null and unpriced 1: the summary is priced, the cut is not hidden", { timeout: 60_000 }, async (t) => {
  const { cost, usageRow } = await endedRun(t, [["answered", 0.05], ["compacted", 0.19, 0.15], ["answered", 0.07], ["cut"]]);
  billable(cost);
  assert.deepEqual([cost.usd, cost.all_in_usd, cost.unpriced], [null, null, 1], JSON.stringify(cost));
  assert.ok(near(cost.so_far_usd, 0.46), `the booked part, the summary's in it: ${JSON.stringify(cost)}`);
  // Its usage row says the same: the one cut request unpriced, the summary counted as a request at its known cost.
  assert.deepEqual([usageRow?.usd, usageRow?.unpriced, usageRow?.requests], [null, 1, 5], JSON.stringify(usageRow));
  assert.ok(near(usageRow?.so_far_usd, 0.46), JSON.stringify(usageRow));
});

test("an ended run whose end could not read its priced booking (stored unknown) reads the booking on the next GET: the booked total, never a bare null", { timeout: 60_000 }, async (t) => {
  const { cost, row } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]], { endRead: "failed" });
  assert.equal(row.costUsd, null, "the end stored it unknown");
  billable(cost);
  assert.ok(near(cost.usd, 0.23) && near(cost.all_in_usd, 0.23), `healed from the booking: ${JSON.stringify(cost)}`);
  assert.deepEqual([cost.unpriced, cost.unknown], [undefined, undefined], JSON.stringify(cost));
});

test("an ended run whose end could not read its booking, with no booked request to read it from now, says why: unknown booking_unread", { timeout: 60_000 }, async (t) => {
  const { cost, row } = await endedRun(t, [], { endRead: "failed" });
  assert.equal(row.costUsd, null);
  billable(cost);
  assert.deepEqual([cost.usd, cost.all_in_usd, cost.unknown, cost.unpriced], [null, null, "booking_unread", undefined], JSON.stringify(cost));
});

test("a run that learns whose end could not split its job's cost from its compile turn's reads usd null and says why: unknown job_unsplit", { timeout: 60_000 }, async (t) => {
  const { cost, row } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]], { job: null });
  assert.ok(near(row.costUsd, 0.23), "the whole is stored");
  billable(cost);
  assert.deepEqual([cost.usd, cost.all_in_usd, cost.learning_usd, cost.unknown, cost.unpriced], [null, null, null, "job_unsplit", undefined], JSON.stringify(cost));
});

test("a run opened again while its look-back's cost was pending, its follow-up keeping no round, reads no cost and no bill and says why, never its first answer's", { timeout: 60_000 }, async (t) => {
  const { cost, row } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]], { stored: null, job: 0.12, pending: true, followUp: [["answered", 0.5]] });
  assert.ok(near(row.costUsd, 0.73), "the whole is stored");
  billable(cost);
  assert.deepEqual([cost.usd, cost.billable_usd, cost.learning_spend.bill_usd, cost.unknown], [null, null, null, "job_unsplit"], JSON.stringify(cost));
});

test("a run that learns whose end split its job's cost reads the job's figure with no unknown", { timeout: 60_000 }, async (t) => {
  const { cost } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]], { job: 0.23 });
  billable(cost);
  assert.ok(near(cost.usd, 0.23) && near(cost.all_in_usd, 0.23), JSON.stringify(cost));
  assert.deepEqual([cost.compile_usd, cost.unknown], [0, undefined], JSON.stringify(cost));
});

test("a run that learns reads what its cap counts beside its job's figure, its compile turn in neither", { timeout: 60_000 }, async (t) => {
  const { cost } = await endedRun(t, [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]], { job: 0.12 });
  assert.ok(near(cost.usd, 0.12) && near(cost.compile_usd, 0.11), JSON.stringify(cost));
  assert.equal(cost.cap_spent_usd, cost.usd, JSON.stringify(cost));
});

// The store heals: an ended run whose end stored its cost unknown while its booking is priced gets the booked figure
// written back (Runs.healCost), by its run read or by the server's start sweep, so every reader of the stored figure
// reads it. Only a null becomes a figure: a stored figure is never written over, and a run whose booking cannot be read
// keeps its null.
const priced = [["answered", 0.05], ["answered", 0.07], ["answered", 0.11]];

test("the store heals on a read: once the run read reads its priced booking, the stored cost, the list, the stats and the learning cost read the booked total", { timeout: 60_000 }, async (t) => {
  const { store } = await endedRun(t, priced, { endRead: "failed", store: true });
  const deps = { origin: "", serverSecrets: () => [] };
  assert.equal((await store.runs.get("run-1")).costUsd, null, "the end stored it unknown");
  assert.ok(near((await viewOverStore(store, "run-1", deps)).cost.usd, 0.23));
  assert.ok(near((await store.runs.get("run-1")).costUsd, 0.23), "the read wrote the booked figure back");
  assert.ok(near((await listRuns(store, { agent: "agent-1" }, ctx)).find((one) => one.id === "run-1")?.costUsd, 0.23), "the list");
  const stats = await statsOverStore(store);
  assert.ok(near(stats.cost.usd, 0.23), `the stats: ${JSON.stringify(stats.cost)}`);
  const bill = await agentCostOverStore(store, "agent-1");
  assert.ok(near(bill.runs[0]?.cost_usd, 0.23) && bill.unknown_cost_runs === 0 && bill.bill.unattributed_usd === 0, `the learning cost and its bill: ${JSON.stringify(bill)}`);
  // A second read writes nothing: the figure is there.
  const row = await store.runs.get("run-1");
  assert.equal(await store.runs.healCost("run-1", { epoch: row.epoch, endedAt: row.endedAt }, { costUsd: 0.5, costUpperBound: false }), false, "never over a stored figure");
  assert.ok(near((await store.runs.get("run-1")).costUsd, 0.23));
});

test("the store heals at the server's start: a run nobody reads again gets its booked total on /stats, /usage and the learning cost, and one count line with no ids", { timeout: 60_000 }, async (t) => {
  const { api, lines } = await endedRun(t, priced, { endRead: "failed", read: false });
  // The whole line: its counts, no id.
  assert.match(await swept(lines), /^at=\S+ event=cost_heal read=1 healed=1 failed=0$/);
  const readers = await readersOf(api);
  assert.ok(near(readers.stats, 0.23) && near(readers.usage, 0.23) && readers.usageUnpriced === 0 && near(readers.bill, 0.23) && readers.billUnknown === 0 && readers.unattributed === 0, readers.said);
  const run = (await api("GET", "/runs/run-1")).body.cost;
  assert.ok(near(run.usd, 0.23) && near(run.all_in_usd, 0.23), JSON.stringify(run));
});

test("a held charge heals as a bound: the store keeps the booked figure as at most, as an end that read the booking stores it, and every reader agrees with the run read", { timeout: 60_000 }, async (t) => {
  const held = [["answered", 0.05], ["held", 0.75]];
  // The end that read its booking: its figure is a bound (endCostOf), $0.80 at most.
  const ended = await endedRun(t, held, { read: false });
  const endRead = (await ended.api("GET", "/runs/run-1")).body.cost;
  assert.ok(near(endRead.usd, 0.8) && endRead.upper_bound === true, `the end's bound on the run: ${JSON.stringify(endRead)}`);
  const endReaders = await readersOf(ended.api);
  // The end that could not read it: the sweep heals it to the same bound, and every reader reads what the end's would.
  const { api, lines } = await endedRun(t, held, { endRead: "failed", read: false });
  assert.match(await swept(lines), /^at=\S+ event=cost_heal read=1 healed=1 failed=0$/);
  const healed = (await api("GET", "/runs/run-1")).body.cost;
  assert.deepEqual(healed, endRead, "the run read");
  const readers = await readersOf(api);
  const { said: _endSaid, ...endFigures } = endReaders;
  const { said, ...figures } = readers;
  assert.deepEqual(figures, endFigures, `every reader, as the end's: ${said}`);
});

test("a stored figure is never written over: an end that stored $0.30 keeps it on every reader, whatever its booking sums to", { timeout: 60_000 }, async (t) => {
  // The sweep never lists it (store-heal-cost.test.mjs: costUnknown), and its run read finds nothing to heal.
  const { api } = await endedRun(t, priced, { stored: 0.3, read: false });
  assert.equal((await api("GET", "/runs/run-1")).body.cost.usd, 0.3);
  const readers = await readersOf(api);
  assert.ok(readers.stats === 0.3 && readers.usage === 0.3 && readers.bill === 0.3, readers.said);
});

test("a run whose booking has no request to read keeps its null in the store, and every reader counts it unknown", { timeout: 60_000 }, async (t) => {
  // The sweep never lists it (store-heal-cost.test.mjs: costUnknown leaves out a run with no booked request), so it is
  // not read again at each start.
  const { api } = await endedRun(t, [], { endRead: "failed", read: false });
  assert.equal((await api("GET", "/runs/run-1")).body.cost.unknown, "booking_unread");
  const readers = await readersOf(api);
  assert.ok(readers.stats === null && readers.usage === 0 && readers.usageUnpriced === 1 && readers.bill === null && readers.billUnknown === 1 && readers.unattributed === null, readers.said);
});

test("a run whose booking holds a charge of no known cost keeps its null: the sweep reads it, heals nothing, and says so even quiet", { timeout: 60_000 }, async (t) => {
  withEnv(t, { AGENTRUN_LOG: "quiet" });
  const { api, lines } = await endedRun(t, [["answered", 0.05], ["cut"]], { endRead: "failed", read: false });
  assert.match(await swept(lines), /^at=\S+ event=cost_heal read=1 healed=0 failed=0$/);
  const cost = (await api("GET", "/runs/run-1")).body.cost;
  assert.ok(cost.usd === null && cost.unpriced === 1, JSON.stringify(cost));
});
