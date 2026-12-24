// A run's known lines and its run read count each line with a figure once: a retried request, a decision the operator
// settled, a browser a create race left running and a call with no figure, mixed on one run. The expected figures are
// summed from the run's /usage lines, never from the code under test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { queued, storeOn } from "./store-helpers.mjs";

const { runUsageOverStore } = await import("../dist/run-usage.js");
const { runCostOverStore, billableOfRead, knownLinesOverStore } = await import("../dist/store-view.js");
const { runReadRoutes } = await import("../dist/routes/run-read.js");
const { decisionKey } = await import("../dist/workflow/decisions.js");
const { jevAllowance } = await import("../dist/runner/jev-allowance.js");

let id = 0;
const e = (conversationId, kind, data) => ({ id: String(++id), conversationId, kind, data });
const keys = () => [
  e(1, "agentrun.session.key", { key: "harness", conversation: 7 }),
  e(1, "agentrun.session.key", { key: "decisions", conversation: 8 }),
  e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 }),
];
const round = (x) => Math.round(x * 1e12) / 1e12;

// The charger a gateway model resolves to never decides what is added back: a retry on a model charged to typesafe is
// in the bill's journal already, as on any other model.
for (const model of ["openrouter/typesafe/jev-router", "typesafe/jev-1.14.0", "openai/gpt-6.1-mini"]) test(`known lines, gateway model ${model}, retried request + unpriced call, no operator: each known line once`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store, "other");
  const runId = "run-1";
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { message: "Go." }, place: { mode: "runner" }, model: { provider: "agent-model", modelId: model } } });
  const append = async (claim, records, writes = []) => {
    const journal = store.journal(claim);
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  const keys = [e(1, "agentrun.session.key", { key: "harness", conversation: 7 }), e(1, "agentrun.session.key", { key: "paid-tools", conversation: 9 })];
  const first = await store.claim(runId, "first", { leaseMs: 60_000 });
  await append(first, [...keys, e(7, "runner.request", { turn: 1, model }), e(7, "runner.turn", { turn: 1, usd: 0.25, bookedUsd: 0.25, cut: true, rule: "cut" })],
    [1, 7, 9].map((n) => ({ type: "conversation", value: { id: n } })));
  await store.release(first, { cut: "drain" });
  const next = await store.claim(runId, "second", { leaseMs: 60_000 });
  await append(next, [e(7, "runner.request", { turn: 3, model }), e(7, "runner.turn", { turn: 3, usd: 0.5, bookedUsd: 0.5, tableUsd: 0.5, usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0 }, rule: "answered" }),
    e(9, "runner.request", { turn: 4, model: "paid:img", paid: true, charged_by: "fal" }), e(1, "agentrun.end", { status: "completed" })]);
  await store.runs.update(next, { state: "ended", outcome: "completed", costUsd: 0.75, costUpperBound: true });
  const { lines } = await runUsageOverStore(store, runId);
  const truth = { usd: round(lines.filter((l) => l.usd !== null).reduce((a, l) => a + l.usd, 0)), billable_usd: round(lines.filter((l) => l.billable).reduce((a, l) => a + l.usd, 0)) };
  const known = await knownLinesOverStore(store, runId);
  assert.deepEqual(known, truth);
});

const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0 });
const reported = (conv, turn, model, usd, use) => [e(conv, "runner.request", { turn, model }), e(conv, "runner.turn", { turn, usd, bookedUsd: usd, tableUsd: usd, usage: use, rule: "answered" })];
const decision = (turn, did, usd) => [e(8, "runner.request", { turn, model: `decision:${did}` }), e(8, "runner.turn", { turn, usd, bookedUsd: usd, rule: "answered" })];
const sum = (xs) => round(xs.reduce((a, b) => a + b, 0));

/** One run: `retry` a first claim's cut request sent again by a second claim; `decision` a host-settled Jev decision
 *  ($0.125) in the first claim (cut there, so a retry too) or the last; `billable` the operator's payer rule for it;
 *  `race` a browser a create race left running ($0.0625, absorbed); `unpriced` a fal call with no figure. */
async function build(t, { retry = true, decision: where, billable = false, race = false, unpriced = false } = {}) {
  const { store } = await storeOn(t);
  const runId = "run-1";
  await queued(store, runId);
  const append = async (claim, records, writes = []) => {
    const journal = store.journal(claim);
    for (const record of records) writes.push({ type: "entry", value: { ...record, id: await journal.mintId() } });
    await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  };
  const settled = async (claim, cutAt = false) => {
    const reserve = jevAllowance(store, claim, {}, assert.fail);
    const journal = store.journal(claim);
    const doc = async (kind, value, key) => ({ type: "document.create", record: { id: await journal.mintId(), kind,
      scope: { kind: "session" }, history: "latest", fork: "asOf", ...(key && { key }) }, content: { kind: "base", version: 1, value } });
    const settle = await reserve(0.125);
    await settle(0.125, billable);
    await commitWrites(journal, [await doc("agentrun.decisions.count", { count: 1 }),
      await doc("agentrun.decisions", { decision_id: "d1", provider: "jev", model: "jev-1.14.0" }, decisionKey(0))], BACKGROUND_CONTEXT);
    return cutAt ? [e(8, "runner.request", { turn: 2, model: "decision:d1" }), e(8, "runner.turn", { turn: 2, usd: 0.125, bookedUsd: 0.125, cut: true, rule: "cut" })]
      : decision(2, "d1", 0.125);
  };
  const first = await store.claim(runId, "first", { leaseMs: 60_000 });
  await append(first, keys(), [1, 7, 8, 9].map((n) => ({ type: "conversation", value: { id: n } })));
  const sent = retry ? [e(7, "runner.request", { turn: 1, model: "m" }), e(7, "runner.turn", { turn: 1, usd: 0.25, bookedUsd: 0.25, cut: true, rule: "cut" })]
    : reported(7, 1, "m", 0.25, usage(2, 1));
  await append(first, [...sent, ...(where === "first" ? await settled(first, true) : [])]);
  let next = first;
  if (retry) {
    await store.release(first, { cut: "drain" });
    next = await store.claim(runId, "second", { leaseMs: 60_000 });
  }
  const raced = race ? [
    e(9, "runner.request", { turn: 6, model: "paid:browser", paid: true, charged_by: "browserbase", tool: "browser", tag: "unheld:bb-raced", ref: "browser:unheld:bb-raced/final" }),
    e(9, "runner.turn", { turn: 6, usd: 0.0625, bookedUsd: 0.0625, rule: "answered" }),
    e(1, "agentrun.browser_charged", { tool: "browser", charged_by: "browserbase", seconds: 60, tag: "unheld:bb-raced", final: true }),
  ] : [];
  await append(next, [...reported(7, 3, "m", 0.5, usage(4, 1)), ...(where === "last" ? await settled(next) : []), ...raced,
    ...(unpriced ? [e(9, "runner.request", { turn: 4, model: "paid:img", paid: true, charged_by: "fal" })] : []),
    e(1, "agentrun.end", { status: "completed" })]);
  const usd = 0.75 + (where ? 0.125 : 0) + (race ? 0.0625 : 0);
  await store.runs.update(next, { state: "ended", outcome: "completed", costUsd: usd, ...(unpriced && { costUpperBound: true }) });
  return { store, runId, usage: await runUsageOverStore(store, runId), usd };
}

/** The /usage truth: the known gross (every line with a figure), the billable sum, and the known non-billable sum. */
function truthOf(lines) {
  assert.ok(lines.every((l) => !l.billable || l.usd !== null), "no billable line without a figure");
  return {
    known: sum(lines.filter((l) => l.usd !== null).map((l) => l.usd)),
    billable: sum(lines.filter((l) => l.billable).map((l) => l.usd)),
    nonBillable: sum(lines.filter((l) => !l.billable && l.usd !== null).map((l) => l.usd)),
  };
}

const routeCost = async (store, runId) => {
  const { runRead } = runReadRoutes({ ctx: BACKGROUND_CONTEXT, readSources: { store }, runReadDepsFor: () => ({ origin: "", serverSecrets: () => [] }),
    learning: "off", learningShown: async () => ({ name: (x) => x }) });
  return (await runRead(runId, "")).cost;
};

const SHAPES = [
  // [name, options]
  ["retry + operator decision (last claim, not billable) + create race + unpriced", { decision: "last", race: true, unpriced: true }],
  ["retry + operator decision cut in the retried claim + create race + unpriced", { decision: "first", race: true, unpriced: true }],
  ["retry + operator decision billable + create race + unpriced", { decision: "last", billable: true, race: true, unpriced: true }],
  ["retry + create race + unpriced, no operator", { race: true, unpriced: true }],
  ["operator decision not billable + create race + unpriced, no retry (parity)", { retry: false, decision: "last", race: true, unpriced: true }],
];

for (const [name, options] of SHAPES) test(`known lines, ${name}: gross = every known line once, billable = /usage's billable lines`, async (t) => {
  const { store, runId, usage } = await build(t, options);
  const truth = truthOf(usage.lines);
  const known = await knownLinesOverStore(store, runId);
  assert.deepEqual(known, { usd: truth.known, billable_usd: truth.billable });
  assert.equal(round(known.billable_usd + truth.nonBillable), known.usd, "billable + non-billable = gross");
});

const PRICED = [
  ["retry + operator decision cut in the retried claim + create race", { decision: "first", race: true }],
  ["retry + operator decision (last claim) + create race", { decision: "last", race: true }],
  ["retry + operator decision billable + create race", { decision: "last", billable: true, race: true }],
  ["operator decision not billable + create race, no retry (parity)", { retry: false, decision: "last", race: true }],
];

for (const [name, options] of PRICED) test(`run cost, ${name}: absorbed = /usage's non-billable lines once; billable + absorbed = usd`, async (t) => {
  const { store, runId, usage } = await build(t, options);
  const truth = truthOf(usage.lines);
  assert.equal(usage.total.usd, truth.known);
  const parts = await runCostOverStore(store, runId, usage.total.usd);
  const { billable_usd } = billableOfRead(usage.total.usd, usage.total.usd, parts.absorbed_usd);
  const cost = await routeCost(store, runId);
  assert.equal(parts.absorbed_usd, truth.nonBillable, "each non-billable line once");
  assert.equal(billable_usd, truth.billable);
  assert.equal(round(billable_usd + parts.absorbed_usd), usage.total.usd);
  assert.equal(cost.billable_usd, truth.billable, "the run read bills /usage's billable lines");
});
