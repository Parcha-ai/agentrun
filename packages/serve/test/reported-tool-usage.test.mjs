import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { commitWrites } from "@earendil-works/pi-durable/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runnerLedger, runnerLedgerKey } from "../dist/runner/runner-ledger.js";
import { runUsageOverStore } from "../dist/run-usage.js";
import { readAheadFallbacks } from "../dist/read-ahead.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const runId = "run-1";
const key = "first-receipt";
const other = "second-receipt";

test("a replayed acknowledgement cannot append a second mismatch, even on a fresh ledger", async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const logs = [];
  let deliveries = 0;
  const open = () => runnerLedger(store, claim, 5, (line) => logs.push(line)).over({
    admit: async () => ({}),
    settle: async () => {},
    amend: async (receipt, price) => {
      deliveries++;
      await price(undefined, receipt);
      return 0.2;
    },
  });
  const first = open();
  await first.admit({ id: "render", name: "render", basis: "estimate", holdUsd: 2 });
  await first.settle("render", null, { awaitingCharge: { key } });
  await Promise.all([first.amend(key, () => 1.5), first.amend(key, () => 1.5)]);
  await open().amend(key, () => 1.5);
  assert.equal(deliveries, 1);
  assert.equal(logs.filter((s) => s.includes("event=charge_mismatch")).length, 1);
  const row = await store.settings.get(runnerLedgerKey(runId));
  assert.deepEqual(row.mismatches, [{ intended: digest(key), observed: digest(key), usd: 1.5 }]);

  await store.release(claim, { cut: "drain" });
  const next = await store.claim(runId, "successor", { leaseMs: 60_000 });
  assert.ok(next.epoch > claim.epoch);
  assert.equal(await runnerLedger(store, next, 5).spentUsd(), 1.5);
  const carried = await store.settings.get(runnerLedgerKey(runId));
  assert.equal(carried.epoch, next.epoch);
  assert.deepEqual(carried.mismatches, row.mismatches);
});

// The child can acknowledge a different receipt or amount. Exercise both real
// ledgers and the served journal fold, then reopen the store for another read.
for (const [scenario, childUsd, expected] of [
  ["agree", 1.5, 1.5],
  ["higher", 3, 1.5],
  ["lower", 0.2, 1.5],
  ["model key", 0.2, 0.2],
  ["other receipt", 1.5, null],
  ["other receipt on model key", 1.5, null],
  ["other receipt on model key with own charge", 1.5, 1.9],
  ["other receipt on model key with earlier charge", 1.5, 1.9],
  ["other receipt with own charge", 1.5, 1.9],
  ["other receipt with earlier charge", 1.5, 1.9],
  ["other receipt and amount with own charge", 3, 1.9],
  ["other receipt with two equal redirects and own charge", 1.5, 3.4],
]) test(`reported tool usage after acknowledgement and restart: ${scenario}`, async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const ledger = runnerLedger(store, claim, 20, (line) => logs.push(line), () => 2);
  const both = ledger.over(paid);
  const redirected = scenario.startsWith("other");
  const onModelKey = scenario.includes("on model key");
  const independent = redirected && expected !== null;
  const twice = scenario.includes("two equal");
  const sources = twice ? [key, "third-receipt"] : [key];
  for (const id of [key, ...(redirected ? [other] : []), ...sources.slice(1)]) {
    await both.admit({ id, name: "render", basis: "estimate", holdUsd: 2, chargedBy: id === other ? "other" : "fal", reported: true,
      ...(scenario === "model key" || (id === other && onModelKey) ? { onModelKey: true } : {}) });
    await both.settle(id, null, { awaitingCharge: { key: id } });
  }
  const wrong = ledger.over({
    ...paid,
    amend: (receipt, price) => paid.amend(redirected ? other : receipt, async (unit, matched) => {
      await price(unit, matched);
      return childUsd;
    }),
  });
  await wrong.amend(key, () => 1.5);
  await wrong.amend(key, () => 1.5);
  const records = await sessions.read(TOOL_SESSION);
  if (twice) {
    // A different source acknowledges the same destination and amount.
    await ledger.over({ ...paid, amend: (_, price) => price(undefined, other) }).amend(sources[1], () => 1.5);
    records.push({ kind: "runner.charge", data: { turn: 2, key: other, usd: 1.5 } });
  }
  assert.equal(logs.filter((s) => s.includes("event=charge_mismatch")).length, scenario === "agree" ? 0 : sources.length);
  assert.equal(await ledger.spentUsd(), 3 * sources.length + (redirected ? 4 : 0), "the runner still counts the rated figure");
  if (independent) {
    // A second, independent report on the destination receipt must survive
    // removal of the misdirected charge, even if the original fold hid it.
    const index = scenario.includes("earlier") ? records.findIndex((row) => row.kind === "runner.charge") : records.length;
    records.splice(index, 0, { kind: "runner.charge", data: { turn: 2, key: other, usd: 0.4 } });
  }
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
  for (const row of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
    const conversationId = row.kind === "agentrun.session.key" ? 1 : conversation;
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...row } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const before = await store.settings.get(runnerLedgerKey(runId));
  const misses = { ...readAheadFallbacks };
  for (const restart of [false, true]) {
    if (restart) await store.close();
    const db = restart ? (await storeOn(t, { file })).store : store;
    const { lines, total } = await runUsageOverStore(db, runId);
    assert.equal(lines.length, redirected ? 2 : 1);
    for (const line of lines) {
      assert.equal(line.meter, "tools");
      assert.equal(line.quantity, line.charged_by === "fal" ? sources.length : 1);
    }
    assert.equal(lines.find((line) => line.charged_by === "fal").usd, redirected ? 1.5 * sources.length : expected);
    if (scenario === "model key") assert.equal(lines[0].on_model_key, true);
    if (onModelKey) assert.equal(lines.find((line) => line.charged_by === "other").on_model_key, true);
    if (redirected) assert.equal(lines.find((line) => line.charged_by === "other").usd, independent ? 0.4 : null);
    assert.equal(total.usd, expected);
    if (expected === null) {
      const unmatched = lines.find((line) => line.charged_by === "other");
      if (!onModelKey) assert.deepEqual([unmatched.absorbed, unmatched.billable, unmatched.held_usd], ["cut_unpriced", false, 2]);
      assert.equal(lines.find((line) => line.charged_by === "fal").billable, true);
      assert.equal(total.so_far_usd, 1.5);
      assert.equal(total.unpriced, 1);
    }
    assert.deepEqual(await db.settings.get(runnerLedgerKey(runId)), before);
  }
  assert.deepEqual(readAheadFallbacks, misses);
  if (scenario === "agree") assert.equal(before.mismatches, undefined);
  else {
    const observed = digest(redirected ? other : key);
    assert.deepEqual(before.mismatches, sources.map((source) => ({ intended: digest(source), observed, usd: 1.5,
      ...(redirected && childUsd !== 1.5 ? { report: digest(JSON.stringify([observed, childUsd])) } : {}) })));
  }
});

// A fal job charged at its quote keeps a priced receipt (its ceiling is the charge). Another receipt's report that lands on
// it (a child answering on the wrong receipt) is set aside by the usage read: the job is read again from its own charge, or
// its own lower report, never as unpriced, and the usage counts what the run's cap and the runner's ledger count.
for (const [order, ownFirst] of [["a misdirected report before the job's own", false], ["the job's own report before a misdirected one", true]]) test(`a priced fal job as the destination of another receipt's report: ${order}`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 10, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const ledger = runnerLedger(store, claim, 20, () => {});
  const both = ledger.over(paid);
  const priced = "priced-receipt";
  await both.admit({ id: key, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await both.settle(key, null, { awaitingCharge: { key } });
  await both.admit({ id: priced, name: "fal fal-ai/flux/schnell", basis: "quote", holdUsd: 2, chargedBy: "fal" });
  await both.settle(priced, 2, { awaitingCharge: { key: priced, unitUsd: 2 / 764, ceilingUsd: 2 } });
  const own = () => both.amend(priced, (_unit, _receipt, ceiling) => (ceiling === undefined ? undefined : 0.5));
  const wrong = ledger.over({ ...paid, amend: (_, price) => paid.amend(priced, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return 1.5; }) });
  if (ownFirst) assert.equal(await own(), 0.5);
  await wrong.amend(key, () => 1.5);
  if (!ownFirst) await own();
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
  for (const row of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...await sessions.read(TOOL_SESSION)]) {
    const conversationId = row.kind === "agentrun.session.key" ? 1 : conversation;
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...row } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const { lines } = await runUsageOverStore(store, runId);
  const fal = lines.find((line) => line.charged_by === "fal");
  // Its own report first lowers it to 0.5, and the misdirected one then finds it lowered. A misdirected one first takes
  // the job's single lowering, so its own later report changes nothing: it stays at its charge.
  assert.deepEqual([fal.usd, fal.billable, fal.absorbed], [ownFirst ? 0.5 : 2, true, undefined]);
  const counted = lines.reduce((sum, line) => sum + (line.usd ?? line.held_usd), 0);
  assert.ok(Math.abs(counted - paid.spentUsd()) < 1e-9, `usage ${counted}, the run's cap ${paid.spentUsd()}`);
  assert.ok(Math.abs(counted - await ledger.spentUsd()) < 1e-9, `usage ${counted}, the runner's ledger ${await ledger.spentUsd()}`);
});
