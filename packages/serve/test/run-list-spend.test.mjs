// GET /runs?status=working&view=light&spend=true (runslight/2): what each working run has booked so far on paid tools and
// computer time, written here by the writers a runner books with.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { receiptDigest } from "../dist/runner/runner-ledger.js";
import { journalSessions } from "../dist/runner/sessions.js";
import { openStore } from "../dist/store/index.js";
import { sealRunLaunch } from "../dist/store/seal.js";
import { PgConnection } from "../dist/store/postgres/connection.js";
import { Connection } from "../dist/store/sqlite/connection.js";
import { workingSpend } from "../dist/working-spend.js";
import { schemaProblems } from "./schema-support.mjs";
import { atTestEnd, dropSchema, freshSchema, PG_URL, raw } from "./store-target.mjs";
import { serve, withEnv } from "./support.mjs";

const LIGHT = "/runs?status=working&view=light";
const SPEND = `${LIGHT}&spend=true`;
const LEASE = { leaseMs: 600_000 };

async function server(t) {
  if (PG_URL) {
    const schema = await freshSchema();
    withEnv(t, { AGENTRUN_STORE_URL: PG_URL, AGENTRUN_STORE_SCHEMA: schema });
    atTestEnd(() => dropSchema(schema));
  }
  // `served` is the handle the server's routes read through: a mock of a read goes there.
  let served;
  const opens = async (given) => (served = await openStore(given));
  const made = await serve(t, { runner: false, listerIdleMs: Infinity, openStore: opens });
  await made.store.agents.create({ id: "mine", name: "mine" }, { id: "rev-mine", kind: "agentic", body: { instructions: "Answer." } });
  return { ...made, served };
}

/** A working run with a long enough transcript to tell apart, and `book`: paid steps written under its current claim. */
async function working(store, id, startedAt = 1, launch = {}, sealed = null) {
  await store.runs.create({ id, agentId: "mine", revisionId: "rev-mine", startedAt }, { body: { input: { content: "Research widgets." }, title: "Research widgets.", place: { mode: "runner" }, ...launch }, sealed });
  let claim = await store.claim(id, "test-runner", LEASE);
  const journal = store.journal(claim);
  const entry = async (kind, model) => ({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, model: [{ ...model, timestamp: 0 }] } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } },
    await entry("pi.user", { role: "user", content: "Research widgets." }),
    await entry("pi.assistant", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "web_search", arguments: {} }] }),
  ], ctx);
  const session = async (key, use) => {
    const harness = await Harness.open(store.journal(claim), { models: createModels(), registry: createRegistry(), onReport: () => {} }, ctx);
    try {
      const sessions = journalSessions(harness, ctx, store);
      return await use(sessions, await sessions.open(key));
    } finally {
      await harness.close(ctx);
    }
  };
  return {
    epoch: () => claim.epoch,
    journal: () => store.journal(claim),
    book: (use) => session(TOOL_SESSION, async (sessions, writer) => use(await runCap({ sessions, capUsd: () => 100, modelOf: () => undefined }).tools(writer))),
    /** A runner's report of a charge, filed on the paid call booked under 'key'. */
    report: (key, usd) => session(TOOL_SESSION, async (sessions, writer) => {
      const turn = (await sessions.read(TOOL_SESSION)).find((r) => r.kind === "runner.turn" && r.data.awaitingCharge?.key === key).data.turn;
      await writer.append([{ kind: "runner.charge", data: { turn, key, usd } }]);
    }),
    decide: () => session("decisions", (_, writer) => writer.append([{ kind: "runner.request", data: { turn: 1, model: "decision:abc" } }])),
    /** The claim is let go and the run claimed again: its next turn. */
    next: async () => {
      await store.release(claim, { state: "queued" });
      claim = await store.claim(id, "test-runner", LEASE);
    },
    end: () => store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: Date.now() }),
  };
}

async function call(paid, id, usd, more = {}) {
  await paid.admit({ id, name: "web_search", tool: "web_search", chargedBy: "parallel", holdUsd: 1, basis: "the test's", ...more });
  if (usd !== undefined) await paid.settle(id, usd);
}

const computer = (runId, providerId, startedAt, more = {}) => ({ runId, provider: "sample", providerId, kind: "linux", gpuType: null, gpuCount: null, cpus: 2, memoryMb: 1024, diskGb: null, startedAt, ...more });

/** A cut of nothing, for a read made straight of the store. */
const uncut = async () => ({ values: [] });

const spendOf = async (api, id) => {
  const answer = await api("GET", SPEND);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  return answer.body.working.find((run) => run.run_id === id).spend;
};
const byKey = (lines, key, figure) => {
  const sums = {};
  for (const line of lines) sums[key(line)] = (sums[key(line)] ?? 0) + Number(figure(line));
  return Object.fromEntries(Object.entries(sums).sort().map(([k, v]) => [k, Number(v.toFixed(9))]));
};

test("spend gives paid tools and computer time booked so far, by turn, and they end as the usage read's", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book(async (paid) => {
    await call(paid, "a", 0.01);
    await call(paid, "b", 0.02);
    await call(paid, "own", 0.5, { onModelKey: true });
    await call(paid, "boot", 0.7, { tool: "compute", chargedBy: "sample" });
    await call(paid, "page", 0.9, { tool: "browser", chargedBy: "sample" });
  });
  const started = Date.now() - 100_000;
  await store.computerIntervals.opened(computer("one", "ended", started));
  await store.computerIntervals.booked("sample", "ended", 40_000);
  await store.computerIntervals.ended("sample", "ended", started + 90_000);
  await run.next();
  await run.book(async (paid) => {
    await call(paid, "c", 0.04, { chargedBy: "exa" });
    await call(paid, "out", undefined);
    await listingSettled();

    const doc = (await api("GET", "/openapi.json")).body;
    assert.deepEqual(schemaProblems(doc, { $ref: "#/components/schemas/RunList" }, (await api("GET", SPEND)).body), []);
    const spend = await spendOf(api, "one");
    assert.equal(spend.turn, 2);
    assert.deepEqual(spend.tools, { incomplete: false, lines: [{ turn: 1, charged_by: "parallel", usd: "0.03" }, { turn: 2, charged_by: "exa", usd: "0.04" }] }, "a call still out is not booked");
    assert.equal(spend.time.incomplete, false);
    const vcpu = spend.time.lines.find((line) => line.resource === "vcpu");
    assert.deepEqual([vcpu.quantity, vcpu.unheld_quantity], ["180", "100"]);
    await paid.settle("out", 0.08);
  });

  const last = await spendOf(api, "one");
  await run.end();
  const usage = await api("GET", "/runs/one/usage");
  assert.equal(usage.status, 200, JSON.stringify(usage.body));
  // /usage's lines name an attempt, not a turn: the sums over turns are compared.
  const billed = usage.body.lines.filter((line) => line.billable && !line.absorbed && !line.on_model_key);
  const tools = billed.filter((line) => line.meter === "tools");
  const time = billed.filter((line) => line.meter === "compute_time");
  const resource = (line) => `${line.provider} ${line.resource}`;
  assert.deepEqual(byKey(tools, (l) => l.charged_by, (l) => l.usd), { exa: 0.04, parallel: 0.11 });
  assert.deepEqual(byKey(last.tools.lines, (l) => l.charged_by, (l) => l.usd), byKey(tools, (l) => l.charged_by, (l) => l.usd));
  assert.deepEqual(byKey(last.time.lines, resource, (l) => l.quantity), byKey(time, resource, (l) => l.quantity));
  assert.deepEqual(byKey(last.time.lines, resource, (l) => l.unheld_quantity), byKey(time, resource, (l) => l.unheld_quantity));
});

test("what is not known marks a list incomplete and keeps the rest", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "figure");
  await run.book(async (paid) => {
    await call(paid, "known", 0.01);
    await call(paid, "unknown", null);
  });
  const started = Date.now() - 60_000;
  await store.computerIntervals.opened(computer("figure", "open", started));
  await store.computerIntervals.booked("sample", "open", 30_000);
  await store.computerIntervals.opened(computer("figure", "unsized", started, { cpus: null }));
  const decided = await working(store, "decided", 2);
  await decided.book((paid) => call(paid, "x", 0.25));
  await decided.decide();
  const bare = await working(store, "bare", 3);
  assert.ok(bare);
  await listingSettled();

  const figure = await spendOf(api, "figure");
  assert.deepEqual(figure.tools, { incomplete: true, lines: [{ turn: 1, charged_by: "parallel", usd: "0.01" }] });
  assert.equal(figure.time.incomplete, true);
  const vcpu = figure.time.lines.find((line) => line.resource === "vcpu");
  assert.ok(Number(vcpu.quantity) >= 120, vcpu.quantity);
  assert.ok(Math.abs(Number(vcpu.quantity) - Number(vcpu.unheld_quantity) - 60) < 1e-6, "held is what was booked");
  assert.deepEqual((await spendOf(api, "decided")).tools, { incomplete: true, lines: [{ turn: 1, charged_by: "parallel", usd: "0.25" }] });
  assert.deepEqual(await spendOf(api, "bare"), { turn: 1, tools: { lines: [], incomplete: false }, time: { lines: [], incomplete: false } });

  const read = await store.runs.bookings(["figure", "decided", "bare"]);
  const conversations = (id) => read.get(id).entries.filter((entry) => entry.conversationId === 1);
  assert.deepEqual(["figure", "decided", "bare"].map((id) => conversations(id).length), [0, 0, 0], "the transcript was read");
});

test("without spend the light list answers as before, and spend takes true alone", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book((paid) => call(paid, "a", 0.01));
  await listingSettled();
  t.mock.method(store.runs, "bookings", () => assert.fail("read without spend"));
  const plain = await api("GET", LIGHT);
  assert.equal(plain.status, 200);
  assert.deepEqual(Object.keys(plain.body.working[0]), ["run_id", "agent_id", "status", "state", "cost", "behind", "held"]);
  for (const bad of [`${LIGHT}&spend=false`, `${LIGHT}&spend=`, `${SPEND}&spend=true`]) {
    assert.equal((await api("GET", bad)).status, 400, bad);
  }
});

/** The run ended, and /usage's billable paid tools summed by charger. */
async function billedTools(api, run, id) {
  await run.end();
  const usage = await api("GET", `/runs/${id}/usage`);
  assert.equal(usage.status, 200, JSON.stringify(usage.body));
  const tools = usage.body.lines.filter((line) => line.meter === "tools");
  return { tools, billed: byKey(tools.filter((line) => line.billable && !line.absorbed && !line.on_model_key), (l) => l.charged_by, (l) => l.usd) };
}

test("a call still out when the run ends is in neither the last live figure nor what /usage bills", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book(async (paid) => {
    await call(paid, "a", 0.01);
    await call(paid, "out", undefined, { chargedBy: "exa" });
  });
  await listingSettled();
  const last = (await spendOf(api, "one")).tools;
  assert.deepEqual(last, { incomplete: false, lines: [{ turn: 1, charged_by: "parallel", usd: "0.01" }] });
  const { tools, billed } = await billedTools(api, run, "one");
  assert.ok(tools.some((line) => line.charged_by === "exa" && line.billable === false), JSON.stringify(tools));
  assert.deepEqual(byKey(last.lines, (l) => l.charged_by, (l) => l.usd), billed);
});

test("an operator-paid decision call is left out, never above what /usage bills, and marks the tools incomplete", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book(async (paid) => {
    await call(paid, "a", 0.01);
    await call(paid, "ranked", 0.05, { chargedBy: "typesafe" });
  });
  await store.settings.put("runner-jev.one", { spent: 50_000, epoch: run.epoch(), decisions: { [run.epoch()]: { calls: 1, usd: 0.05, billable: false } } });
  await listingSettled();
  const last = (await spendOf(api, "one")).tools;
  assert.deepEqual(last, { incomplete: true, lines: [{ turn: 1, charged_by: "parallel", usd: "0.01" }] });
  const { billed } = await billedTools(api, run, "one");
  assert.deepEqual(billed, { parallel: 0.01 });
});

test("a claim and its first paid call that land while a poll reads are that claim's turn", { timeout: 120_000 }, async (t) => {
  const { api, store, served, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book((paid) => call(paid, "a", 0.01));
  await listingSettled();
  const bookings = served.runs.bookings;
  t.mock.method(served.runs, "bookings", async (ids) => {
    await run.next();
    await run.book((paid) => call(paid, "b", 0.02));
    return bookings(ids);
  }, { times: 1 });
  const spend = await spendOf(api, "one");
  assert.equal(spend.turn, 2);
  assert.deepEqual(spend.tools.lines, [{ turn: 1, charged_by: "parallel", usd: "0.01" }, { turn: 2, charged_by: "parallel", usd: "0.02" }]);
});

test("computer time after a claim that lands while a poll reads is that claim's turn", { timeout: 120_000 }, async (t) => {
  const { api, store, served, listingSettled } = await server(t);
  const run = await working(store, "one");
  await store.computerIntervals.opened(computer("one", "c", Date.now() - 60_000));
  await listingSettled();
  const forRuns = served.computerIntervals.forRuns;
  t.mock.method(served.computerIntervals, "forRuns", async (ids) => {
    await run.next();
    await new Promise((done) => setTimeout(done, 20));
    return forRuns(ids);
  }, { times: 1 });
  const spend = await spendOf(api, "one");
  assert.equal(spend.turn, 2);
  assert.deepEqual([...new Set(spend.time.lines.map((line) => line.turn))].sort(), [1, 2], JSON.stringify(spend.time.lines));
});

/** A working run with a call booked under each key at its figure, the reports filed on them, and the runner ledger row's
 *  mismatches; then its spend while working, and what /usage bills once it has ended. */
async function corrected(t, figures, reports, mismatches) {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book(async (paid) => {
    for (const [key, usd] of Object.entries(figures)) {
      await paid.admit({ id: key, name: "web_search", tool: "web_search", chargedBy: key, holdUsd: 1, basis: "the test's" });
      // A call booked at a figure kept its receipt because that figure was its ceiling.
      await paid.settle(key, usd, { awaitingCharge: { key, ...(usd !== null && { ceilingUsd: usd, limitUsd: usd, unitLimit: 100 }) } });
    }
  });
  for (const [key, usd] of reports) await run.report(key, usd);
  await store.settings.put("runner-ledger.one", { mismatches: mismatches.map((one) => ({ ...one, intended: receiptDigest(one.intended), observed: receiptDigest(one.observed) })) });
  await listingSettled();
  const tools = (await spendOf(api, "one")).tools;
  const { billed } = await billedTools(api, run, "one");
  return { tools, live: byKey(tools.lines, (l) => l.charged_by, (l) => l.usd), billed };
}

test("a charge the runner reported at another amount is at that amount, as /usage bills it", { timeout: 120_000 }, async (t) => {
  const { tools, live, billed } = await corrected(t, { source: 2 }, [], [{ intended: "source", observed: "source", usd: 0.5 }]);
  assert.equal(tools.incomplete, false);
  assert.deepEqual(live, { source: 0.5 });
  assert.deepEqual(live, billed);
});

test("a report filed on another call is moved back, as /usage bills it", { timeout: 120_000 }, async (t) => {
  const { tools, live, billed } = await corrected(t, { source: null, destination: null }, [["destination", 0.3]], [{ intended: "source", observed: "destination", usd: 0.3 }]);
  assert.deepEqual(billed, { source: 0.3 });
  assert.deepEqual(live, billed, JSON.stringify(tools));
});

test("a refused redirect leaves the other call its own report, as /usage bills it", { timeout: 120_000 }, async (t) => {
  const { tools, live, billed } = await corrected(t, { source: null, destination: null }, [["destination", 0.3]], [{ intended: "source", observed: "destination", usd: 0.3, refused: true }]);
  assert.deepEqual(billed, { source: 0.3, destination: 0.3 });
  assert.deepEqual(live, billed, JSON.stringify(tools));
});

test("a runner ledger row that cannot be read marks the paid tools incomplete", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book(async (paid) => {
    await paid.admit({ id: "a", name: "web_search", tool: "web_search", chargedBy: "parallel", holdUsd: 1, basis: "the test's" });
    await paid.settle("a", 0.01, { awaitingCharge: { key: "a", ceilingUsd: 0.01, limitUsd: 0.01, unitLimit: 1 } });
  });
  await listingSettled();
  const lines = [{ turn: 1, charged_by: "parallel", usd: "0.01" }];
  assert.deepEqual((await spendOf(api, "one")).tools, { incomplete: false, lines });
  await store.settings.put("runner-ledger.one", { mismatches: "not a list" });
  assert.deepEqual((await spendOf(api, "one")).tools, { incomplete: true, lines });
});

test("a bad runner ledger row leaves only its own run incomplete", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const bad = { object: {}, text: "not a list", holed: [null] };
  for (const [i, id] of ["good", ...Object.keys(bad)].entries()) {
    const run = await working(store, id, i + 1);
    await run.book(async (paid) => {
      await paid.admit({ id: "a", name: "web_search", tool: "web_search", chargedBy: "parallel", holdUsd: 5, basis: "the test's" });
      await paid.settle("a", 2, { awaitingCharge: { key: "a", ceilingUsd: 2, limitUsd: 2, unitLimit: 100 } });
    });
  }
  const key = receiptDigest("a");
  await store.settings.put("runner-ledger.good", { mismatches: [{ intended: key, observed: key, usd: 0.5 }] });
  for (const [id, mismatches] of Object.entries(bad)) await store.settings.put(`runner-ledger.${id}`, { mismatches });
  await listingSettled();
  const at = (usd, incomplete) => ({ incomplete, lines: [{ turn: 1, charged_by: "parallel", usd }] });
  assert.deepEqual((await spendOf(api, "good")).tools, at("0.5", false));
  for (const id of Object.keys(bad)) assert.deepEqual((await spendOf(api, id)).tools, at("2", true), id);
});

test("an operator-paid decision leaves out the calls of its claim alone", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book((paid) => call(paid, "ours", 0.05, { chargedBy: "typesafe" }));
  const first = run.epoch();
  await run.next();
  await run.book((paid) => call(paid, "theirs", 0.07, { chargedBy: "typesafe" }));
  await store.settings.put("runner-jev.one", { spent: 120_000, epoch: run.epoch(), decisions: { [first]: { calls: 1, usd: 0.05, billable: false }, [run.epoch()]: { calls: 1, usd: 0.07, billable: true } } });
  await listingSettled();
  const last = (await spendOf(api, "one")).tools;
  assert.deepEqual(last, { incomplete: true, lines: [{ turn: 2, charged_by: "typesafe", usd: "0.07" }] });
  const { billed } = await billedTools(api, run, "one");
  assert.deepEqual(byKey(last.lines, (l) => l.charged_by, (l) => l.usd), billed);
});

test("a held value in a charger's or a computer provider's name is redacted", { timeout: 120_000 }, async (t) => {
  const held = "plain-held-value-0123456789";
  withEnv(t, { OPENAI_API_KEY: held });
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book((paid) => call(paid, "a", 0.01, { chargedBy: held }));
  await store.computerIntervals.opened(computer("one", "c", Date.now() - 1000, { provider: held, gpuType: held, gpuCount: 1 }));
  await listingSettled();
  const spend = await spendOf(api, "one");
  assert.deepEqual(spend.tools.lines.map((line) => line.charged_by), ["[redacted]"]);
  assert.deepEqual([...new Set(spend.time.lines.map((line) => line.provider))], ["[redacted]"]);
  assert.deepEqual(spend.time.lines.filter((line) => line.resource === "gpu").map((line) => line.gpu_type), ["[redacted]"]);
  assert.ok(!JSON.stringify(spend).includes(held));
});

/** The records a learning turn writes (runner/end-of-run.ts reflectRanges reads them): a CLI's prompt entry, or pi's input
 *  submission naming the entry it placed; and the end entry that closes it. */
async function rootEntry(journal, kind, data = {}, id) {
  const value = { id: id ?? await journal.mintId(), conversationId: 1, kind, data };
  await commitWrites(journal, [{ type: "entry", value }], ctx);
  return value.id;
}
const prompt = (journal, id) => rootEntry(journal, "agentrun.end-of-run.turn", { role: "person", text: "Learn.", requestId: "learn-reflect-one" }, id);

/** A CLI's run: its loop writes the learning turn's prompt entry before the turn's submission. */
const CLI = { harness: "codex" };

/** How many root entries each rootMarks read gave back. */
function marksRead(t, store) {
  const counts = [];
  const real = store.runs.rootMarks;
  t.mock.method(store.runs, "rootMarks", async (cursors) => {
    const out = await real.call(store.runs, cursors);
    for (const one of out.values()) counts.push(one.marks.length);
    return out;
  });
  return counts;
}

test("a learning turn's paid calls are left out while it is open and after, as /usage leaves them, and each poll reads only new entries", { timeout: 120_000 }, async (t) => {
  const { api, store, served, listingSettled } = await server(t);
  const counts = marksRead(t, served);
  const run = await working(store, "one", 1, CLI);
  await run.book((paid) => call(paid, "a", 0.01));
  await prompt(run.journal());
  await run.book((paid) => call(paid, "learned", 0.3));
  await listingSettled();
  const jobAlone = { incomplete: false, lines: [{ turn: 1, charged_by: "parallel", usd: "0.01" }] };
  assert.deepEqual((await spendOf(api, "one")).tools, jobAlone, "while the learning turn is open");
  await rootEntry(run.journal(), "agentrun.end");
  assert.deepEqual((await spendOf(api, "one")).tools, jobAlone, "after it ended");
  await run.next();
  await run.book((paid) => call(paid, "followed", 0.02));
  const warm = await spendOf(api, "one");
  assert.deepEqual(warm.tools, { incomplete: false, lines: [...jobAlone.lines, { turn: 2, charged_by: "parallel", usd: "0.02" }] });
  assert.deepEqual(counts, [1, 1, 0], "entries read by each poll");
  // A process that has kept nothing reads the same.
  const fresh = (await workingSpend(Object.create(store), ["one"], uncut)).get("one");
  assert.deepEqual(fresh.tools, warm.tools);
  const both = await Promise.all([spendOf(api, "one"), spendOf(api, "one")]);
  assert.deepEqual(both.map((one) => one.tools), [warm.tools, warm.tools]);
  const { billed } = await billedTools(api, run, "one");
  assert.deepEqual(billed, { parallel: 0.03 });
});

test("a learning turn found by its input submission is left out of paid calls; its computer time stays, as in /usage", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book((paid) => call(paid, "a", 0.01));
  const journal = run.journal();
  const placed = await rootEntry(journal, "pi.user");
  await commitWrites(journal, [{ type: "submission", value: { id: await journal.mintId(), conversationId: 1, type: "input", requestId: "learn-reflect-one", status: "placed", entry: placed } }], ctx);
  await run.book((paid) => call(paid, "learned", 0.3));
  const started = Date.now() - 60_000;
  await store.computerIntervals.opened(computer("one", "c", started));
  await store.computerIntervals.ended("sample", "c", started + 50_000);
  await listingSettled();
  const last = await spendOf(api, "one");
  assert.deepEqual(last.tools, { incomplete: false, lines: [{ turn: 1, charged_by: "parallel", usd: "0.01" }] });
  await run.end();
  const usage = await api("GET", "/runs/one/usage");
  const by = (meter) => usage.body.lines.filter((line) => line.meter === meter && line.billable && !line.absorbed);
  assert.deepEqual(byKey(by("tools"), (l) => l.charged_by, (l) => l.usd), { parallel: 0.01 });
  for (const figure of ["quantity", "unheld_quantity"]) assert.deepEqual(byKey(last.time.lines, (l) => l.resource, (l) => l[figure]), byKey(by("compute_time"), (l) => l.resource, (l) => l[figure]), figure);
  assert.equal(byKey(last.time.lines, (l) => l.resource, (l) => l.quantity).vcpu, 100, "the learning turn's time is in it");
});

test("an entry that lands below one already read is still found", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one", 1, CLI);
  await run.book((paid) => call(paid, "a", 0.01));
  const journal = run.journal();
  const early = await journal.mintId();
  await rootEntry(journal, "pi.assistant");
  await listingSettled();
  await spendOf(api, "one");
  await prompt(journal, early);
  await run.book((paid) => call(paid, "learned", 0.3));
  assert.deepEqual((await spendOf(api, "one")).tools.lines, [{ turn: 1, charged_by: "parallel", usd: "0.01" }]);
});

test("learning turns that cannot be read leave a run's paid tools unknown, and the next poll reads on from where it was", { timeout: 120_000 }, async (t) => {
  const { api, store, served, listingSettled } = await server(t);
  const counts = marksRead(t, served);
  const run = await working(store, "one", 1, CLI);
  await run.book((paid) => call(paid, "a", 0.01));
  await prompt(run.journal());
  await store.computerIntervals.opened(computer("one", "c", Date.now() - 1000));
  await listingSettled();
  await spendOf(api, "one");
  await rootEntry(run.journal(), "agentrun.end");
  await run.book((paid) => call(paid, "after", 0.02));
  for (const read of ["rootMarks", "reflectInputs"]) {
    const failing = t.mock.method(served.runs, read, async () => { throw new Error("unreadable"); });
    const spend = await spendOf(api, "one");
    assert.deepEqual(spend.tools, { incomplete: true, lines: [] }, read);
    assert.equal(spend.time.lines.length, 2);
    failing.mock.restore();
  }
  assert.deepEqual((await spendOf(api, "one")).tools, { incomplete: false, lines: [{ turn: 1, charged_by: "parallel", usd: "0.03" }] });
  // The failed polls kept the cursor: the end entry is read once, and the prompt not again.
  assert.equal(counts.at(-1), 1, String(counts));
});

test("a run no poll has asked for in ten minutes is dropped, and read again from the start", { timeout: 120_000 }, async (t) => {
  const { api, store, served, listingSettled } = await server(t);
  const counts = marksRead(t, served);
  const run = await working(store, "one", 1, CLI);
  await run.book((paid) => call(paid, "a", 0.01));
  await prompt(run.journal());
  await listingSettled();
  await spendOf(api, "one");
  await spendOf(api, "one");
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + 660_000);
  await spendOf(api, "one");
  assert.deepEqual(counts, [1, 0, 1]);
});

test("an entry that lands below the cursor between a poll's count and its read is found by the next", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one", 1, CLI);
  await run.book((paid) => call(paid, "a", 0.01));
  const journal = run.journal();
  const early = await journal.mintId();
  await rootEntry(journal, "pi.assistant");
  await listingSettled();
  await spendOf(api, "one");
  await run.book((paid) => call(paid, "learned", 0.3));
  const connection = (PG_URL ? PgConnection : Connection).prototype;
  const real = connection.all;
  let landed = false;
  t.mock.method(connection, "all", async function (sql, ...params) {
    const rows = await real.call(this, sql, ...params);
    if (!landed && sql.includes("AS behind FROM pi_entries")) {
      landed = true;
      await prompt(run.journal(), early);
    }
    return rows;
  });
  assert.equal((await spendOf(api, "one")).tools.incomplete, false);
  assert.ok(landed, "the count was never read");
  assert.deepEqual((await spendOf(api, "one")).tools.lines, [{ turn: 1, charged_by: "parallel", usd: "0.01" }]);
});

test("more runs than one statement reads each have their learning turn left out", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const ids = Array.from({ length: 15 }, (_, i) => `many-${i}`);
  for (const [i, id] of ids.entries()) {
    const run = await working(store, id, i + 1, CLI);
    await run.book((paid) => call(paid, "a", 0.01));
    await prompt(run.journal());
    await run.book((paid) => call(paid, "learned", 0.3));
  }
  await listingSettled();
  const answer = await api("GET", SPEND);
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.deepEqual(answer.body.working.map((run) => run.spend.tools.lines.map((line) => line.usd).join()), ids.map(() => "0.01"));
});

test("a pi run with no learning input has no root entries read; a CLI, SDK or native run has, and one whose launch cannot be read", { timeout: 120_000 }, async (t) => {
  const { api, store, served, data, listingSettled } = await server(t);
  const read = [];
  const real = served.runs.rootMarks;
  t.mock.method(served.runs, "rootMarks", async (cursors) => {
    read.push(...cursors.keys());
    return real.call(served.runs, cursors);
  });
  const launches = { pi: {}, named: { harness: "pi" }, cli: CLI, sdk: { sdk: {} }, hooked: { cli_learning: {} }, native: { native: {} }, unplaced: { place: undefined }, emptied: {}, gone: {} };
  for (const [id, launch] of Object.entries(launches)) {
    const run = await working(store, id, 1, launch);
    await run.book((paid) => call(paid, "a", 0.01));
  }
  await listingSettled();
  const db = await raw(PG_URL ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite"), { timeout: 30_000 });
  await db.run("UPDATE run_launch SET body = 'null' WHERE run_id = ?", "emptied");
  await db.run("DELETE FROM run_launch WHERE run_id = ?", "gone");
  await db.close();
  await spendOf(api, "pi");
  assert.deepEqual(read.sort(), ["cli", "emptied", "gone", "hooked", "native", "sdk", "unplaced"]);
});

test("two first polls at once read each run from the start once, and a read that fails keeps the ten runs read before it", { timeout: 120_000 }, async (t) => {
  const { store } = await server(t);
  const ids = Array.from({ length: 15 }, (_, i) => `many-${i}`);
  for (const [i, id] of ids.entries()) {
    const run = await working(store, id, i + 1, CLI);
    await run.book((paid) => call(paid, "a", 0.01));
    await prompt(run.journal());
    await run.book((paid) => call(paid, "learned", 0.3));
  }
  const fromStart = [];
  let calls = 0;
  const real = store.runs.rootMarks;
  t.mock.method(store.runs, "rootMarks", async (cursors) => {
    if (++calls === 2) throw new Error("unreadable");
    fromStart.push(...[...cursors].filter(([, cursor]) => !cursor).map(([id]) => id));
    return real.call(store.runs, cursors);
  });
  const usd = (spends) => ids.map((id) => spends.get(id).tools.lines.map((line) => line.usd).join());
  assert.deepEqual(usd(await workingSpend(store, ids, uncut)), ids.map(() => ""));
  assert.equal(fromStart.length, 10);
  const [one, other] = await Promise.all([workingSpend(store, ids, uncut), workingSpend(store, ids, uncut)]);
  assert.deepEqual(usd(one), ids.map(() => "0.01"));
  assert.deepEqual(usd(other), ids.map(() => "0.01"));
  assert.deepEqual(fromStart.sort(), [...ids].sort());
});

/** Runs `before` ahead of each statement the store's connection sends, in a transaction or out of one: the statement it
 *  answers, when it answers one, is sent in its place. */
function eachRead(t, before) {
  const connection = (PG_URL ? PgConnection : Connection).prototype;
  const { all, transaction } = connection;
  t.mock.method(connection, "all", async function (sql, ...params) {
    return all.call(this, (await before(sql)) ?? sql, ...params);
  });
  t.mock.method(connection, "transaction", function (callback, options) {
    return transaction.call(this, (tx) => callback(new Proxy(tx, {
      get(target, key) {
        if (key === "all") return async (sql, ...params) => target.all((await before(sql)) ?? sql, ...params);
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    })), options);
  });
}

const LEDGER_READ = "AS mismatches FROM settings";

/** Calls 'a' and 'b', each booked without a figure and keeping its receipt. */
async function receipted(run, ids = ["a", "b"]) {
  await run.book(async (paid) => {
    for (const id of ids) {
      await paid.admit({ id, name: "web_search", tool: "web_search", chargedBy: id, holdUsd: 1, basis: "the test's" });
      await paid.settle(id, null, { awaitingCharge: { key: id } });
    }
  });
}

test("a redirected report and its mismatch landing while a poll reads drop no charge of the other call's own", { timeout: 120_000 }, async (t) => {
  const { api, store, data, listingSettled } = await server(t);
  const run = await working(store, "one");
  await receipted(run);
  await run.report("b", 0.3);
  // The report filed on 'b' for 'a', written and then taken back, to land again during the poll.
  await run.report("b", 0.3);
  const mismatches = [{ intended: receiptDigest("a"), observed: receiptDigest("b"), usd: 0.3 }];
  await store.settings.put("runner-ledger.one", { mismatches });
  await listingSettled();
  const place = PG_URL ? `pg:${process.env.AGENTRUN_STORE_SCHEMA}` : join(data, "store.sqlite");
  const db = await raw(place);
  atTestEnd(() => db.close());
  const report = await db.get("SELECT * FROM pi_entries WHERE run_id = 'one' ORDER BY id DESC LIMIT 1");
  await db.run("DELETE FROM pi_entries WHERE run_id = 'one' AND id = ?", report.id);
  const ledger = await db.get("SELECT value FROM settings WHERE key = 'runner-ledger.one'");
  await db.run("UPDATE settings SET value = ? WHERE key = 'runner-ledger.one'", JSON.stringify({ mismatches: [] }));
  let landed = false;
  eachRead(t, async (sql) => {
    if (landed || !sql.includes(LEDGER_READ)) return;
    landed = true;
    const columns = Object.keys(report);
    await db.run(`INSERT INTO pi_entries (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...Object.values(report));
    await db.run("UPDATE settings SET value = ? WHERE key = 'runner-ledger.one'", ledger.value);
  });

  assert.deepEqual((await spendOf(api, "one")).tools.lines, [{ turn: 1, charged_by: "b", usd: "0.3" }]);
  assert.ok(landed, "the ledger was never read");
  assert.deepEqual((await spendOf(api, "one")).tools, { incomplete: false, lines: [{ turn: 1, charged_by: "a", usd: "0.3" }, { turn: 1, charged_by: "b", usd: "0.3" }] });
});

test("a ledger read the database refuses leaves the paid tools incomplete and the poll answering", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  const run = await working(store, "one");
  await run.book(async (paid) => {
    await paid.admit({ id: "a", name: "web_search", tool: "web_search", chargedBy: "parallel", holdUsd: 1, basis: "the test's" });
    await paid.settle("a", 0.01, { awaitingCharge: { key: "a", ceilingUsd: 0.01, limitUsd: 0.01, unitLimit: 1 } });
  });
  await listingSettled();
  eachRead(t, (sql) => (sql.includes(LEDGER_READ) ? "SELECT key, value AS mismatches FROM no_such_table WHERE key IN (?)" : undefined));
  assert.deepEqual((await spendOf(api, "one")).tools, { incomplete: true, lines: [{ turn: 1, charged_by: "parallel", usd: "0.01" }] });
});

/** A server whose seal key the test holds, so it can seal a launch as a handed one is sealed. */
async function sealing(t) {
  const sealKey = randomBytes(32);
  withEnv(t, { AGENTRUN_SEAL_KEY: sealKey.toString("base64") });
  return { ...(await server(t)), sealKey };
}

test("a name in spend is cut of what its run was handed, and a run whose cut can't be read gives no name", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled, sealKey } = await sealing(t);
  const handed = `not-a-secret-${"handed-gpu-words"}-5c02d9`;
  for (const [i, id] of ["handed", "unreadable", "plain"].entries()) {
    const sealed = id === "plain" ? null : id === "handed" ? sealRunLaunch(sealKey, id, { keys: { TOOL_KEY: handed } }) : sealRunLaunch(randomBytes(32), id, { keys: { TOOL_KEY: handed } });
    const run = await working(store, id, i + 1, {}, sealed);
    await run.book((paid) => call(paid, "a", 0.01, { chargedBy: handed }));
    await store.computerIntervals.opened(computer(id, `c-${id}`, Date.now() - 60_000, { provider: handed, gpuType: handed, gpuCount: 1 }));
  }
  await listingSettled();
  const names = (spend) => [...spend.tools.lines.map((line) => line.charged_by), ...spend.time.lines.flatMap((line) => [line.provider, ...(line.resource === "gpu" ? [line.gpu_type] : [])])];
  const cut = await spendOf(api, "handed");
  assert.deepEqual([...new Set(names(cut))], ["[redacted]"]);
  assert.deepEqual([cut.tools.incomplete, cut.time.incomplete], [false, false]);
  assert.deepEqual(await spendOf(api, "unreadable"), { turn: 1, tools: { lines: [], incomplete: true }, time: { lines: [], incomplete: true } });
  // A run handed nothing: the same words are no secret of its.
  assert.deepEqual([...new Set(names(await spendOf(api, "plain")))], [handed]);

  // A cut not read in time withholds its run alone, and a run with no name to serve has none read.
  await working(store, "bare", 4);
  const asked = [];
  const spends = await workingSpend(store, ["handed", "plain", "bare"], async (id) => {
    asked.push(id);
    if (id === "handed") throw new Error("not read in time");
    return { values: [] };
  });
  assert.deepEqual(asked.sort(), ["handed", "plain"]);
  assert.deepEqual([spends.get("handed").tools, spends.get("handed").time], [{ lines: [], incomplete: true }, { lines: [], incomplete: true }]);
  assert.equal(spends.get("plain").tools.incomplete, false);
});

test("time booked on a computer whose interval was never written marks the time incomplete, and no other run's", { timeout: 120_000 }, async (t) => {
  const { api, store, listingSettled } = await server(t);
  for (const [i, id] of ["written", "lost"].entries()) {
    const run = await working(store, id, i + 1);
    await run.book((paid) => call(paid, "stretch", 0.2, { tool: "compute", chargedBy: "sample", ref: `compute:sample:c-${id}:vcpu@1000-2000` }));
  }
  await store.computerIntervals.opened(computer("written", "c-written", Date.now() - 60_000));
  await listingSettled();
  assert.equal((await spendOf(api, "written")).time.incomplete, false);
  assert.deepEqual((await spendOf(api, "lost")).time, { lines: [], incomplete: true });
});
