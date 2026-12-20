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
import { paidPartsOverStore } from "../dist/store-view.js";
import { queued, storeOn, T0 } from "./store-helpers.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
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
  ["higher", 3, 3],
  ["lower", 0.2, 0.2],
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
    // A different source acknowledges the same destination and amount: refused too, so nothing is booked on it.
    await ledger.over({ ...paid, amend: (_, price) => price(undefined, other) }).amend(sources[1], () => 1.5);
  }
  assert.equal(logs.filter((s) => s.includes("event=charge_mismatch")).length, scenario === "agree" ? 0 : sources.length);
  // A redirected source stays at its hold (2, rated 4), as the run's cap keeps it: the child booked nothing on the other receipt.
  assert.equal(await ledger.spentUsd(), (redirected ? 4 : 3) * sources.length + (redirected ? 4 : 0), "the runner counts the rated figure, a redirected source at its hold");
  if (independent) {
    // A second, independent report on the destination receipt must survive
    // removal of the misdirected charge, even if the original fold hid it.
    // The child books nothing on a redirect now, so "earlier" puts it ahead of the run's last record.
    const first = records.findIndex((row) => row.kind === "runner.charge");
    const index = scenario.includes("earlier") ? (first < 0 ? records.length - 1 : first) : records.length;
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
    // A same-receipt amount disagreement bills the acknowledged booking on /usage, as on the run read.
    if (!redirected && scenario !== "model key") assert.equal((await db.snapshot(s => paidPartsOverStore(s, runId))).tools_usd, total.usd);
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
    // A redirect is refused before the child names its amount, so its record keeps the runner's amount alone.
    assert.deepEqual(before.mismatches, sources.map((source) => ({ intended: digest(source), observed, usd: 1.5, ...(redirected ? { refused: true } : {}) })));
  }
});

// A fal job charged at its quote keeps a priced receipt (its ceiling, the charge). Another receipt's report never lands on
// it: the runner commits nothing for the source and refuses the delivery, so the child's ledger writes nothing on the job
// either (charge_misdirected). The run's cap and the runner's ledger then count what main counts, where the job had no
// receipt: the job at its charge (or its own lower report), the source at its hold. A destination the runner holds no
// priced receipt for (unknown to it, or the job once lowered) is refused the same way: the runner keeps the mismatch record
// usage reads, commits nothing, and the run's cap and its ledger both count the source at its hold.
const B = "priced-receipt";
const C = "unknown-receipt";
for (const [scenario, o, want] of [
  ["redirect onto it, child 1.5", { to: B, child: 1.5 }, { cap: 4, runner: 4, fal: 2, misdirected: 1 }],
  ["source held 1, report 0.9: redirect onto it, child 0.9", { to: B, child: 0.9, hold: 1, report: 0.9 }, { cap: 3, runner: 3, fal: 2, misdirected: 1 }],
  ["source held 3: redirect onto it, child 1.5", { to: B, child: 1.5, hold: 3 }, { cap: 5, runner: 5, fal: 2, misdirected: 1 }],
  ["redirect onto it, child 3 (at or above its charge)", { to: B, child: 3 }, { cap: 4, runner: 4, fal: 2, misdirected: 1 }],
  ["the child acknowledges the source's report on it, writing nothing", { ackOn: B, child: 1.5 }, { cap: 4, runner: 4, fal: 2, misdirected: 1 }],
  ["redirect onto it, then its own report 0.5", { to: B, child: 1.5, ownAfter: 0.5 }, { cap: 2.5, runner: 2.5, fal: 0.5, misdirected: 1 }],
  ["its own report 0.5, then a redirect onto it", { to: B, child: 1.5, ownBefore: 0.5 }, { cap: 2.5, runner: 2.5, fal: 0.5, misdirected: 0 }],
  // Once lowered, the job keeps no receipt the runner holds: an acknowledgement naming it is refused as an unknown
  // receipt's, so the source stays at its hold on both sides (main: 4 / 3.5).
  ["its own report 0.5, then the child acknowledges the source's report on it", { ackOn: B, child: 1.5, ownBefore: 0.5 }, { cap: 2.5, runner: 2.5, fal: 0.5, misdirected: 0 }],
  // An unknown destination: the source at its hold on both sides (main: 3.9 / 4.9).
  ["source held 1, report 0.9: redirect onto an unknown receipt, child 0.9", { to: C, child: 0.9, hold: 1, report: 0.9 }, { cap: 5, runner: 5, fal: 2, misdirected: 0 }],
]) test(`a priced fal job and another receipt's report: ${scenario}`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const ledger = runnerLedger(store, claim, 40, (line) => logs.push(line));
  const both = ledger.over(paid);
  await both.admit({ id: key, name: "render", basis: "estimate", holdUsd: o.hold ?? 2, chargedBy: "other", reported: true });
  await both.settle(key, null, { awaitingCharge: { key } });
  await both.admit({ id: B, name: "fal fal-ai/flux/schnell", basis: "quote", holdUsd: 2, chargedBy: "fal" });
  await both.settle(B, 2, { awaitingCharge: { key: B, unitUsd: 2 / 764, ceilingUsd: 2 } });
  if (o.to === C) {
    await both.admit({ id: C, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
    await both.settle(C, null, { awaitingCharge: { key: C } });
  }
  const own = (usd) => both.amend(B, (_unit, _receipt, ceiling) => (ceiling === undefined ? undefined : usd));
  if (o.ownBefore !== undefined) assert.equal(await own(o.ownBefore), o.ownBefore);
  if (o.to) await ledger.over({ ...paid, amend: (_, price) => paid.amend(o.to, async (unit, matched, ceiling) => { await price(unit, matched, ceiling); return o.child; }) }).amend(key, () => o.report ?? 1.5);
  if (o.ackOn) await ledger.over({ ...paid, amend: async (_, price) => { await price(undefined, o.ackOn); return o.child; } }).amend(key, () => o.report ?? 1.5);
  if (o.ownAfter !== undefined) assert.equal(await own(o.ownAfter), o.ownAfter);
  const records = await sessions.read(TOOL_SESSION);
  const onB = records.filter((r) => r.kind === "runner.charge" && r.data.key === B).map((r) => r.data.usd);
  assert.deepEqual(onB, [o.ownBefore ?? o.ownAfter].filter((usd) => usd !== undefined), "only the job's own report is written on it");
  assert.equal(logs.filter((s) => s.includes("event=charge_misdirected")).length, want.misdirected);
  near(paid.spentUsd(), want.cap, "the run's cap");
  near(await ledger.spentUsd(), want.runner, "the runner's ledger");
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
  for (const row of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
    const conversationId = row.kind === "agentrun.session.key" ? 1 : conversation;
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...row } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const { lines } = await runUsageOverStore(store, runId);
  const fal = lines.find((line) => line.charged_by === "fal");
  assert.deepEqual([fal.usd, fal.billable, fal.absorbed], [want.fal, true, undefined], "the job at its charge or its own report");
});

// A fal job held at an estimate and cut on a lost claim is booked at that hold (its turn's bookedUsd) with a receipt that
// may lower it once. When the runner's report for it lands on another receipt (charge_misdirected), the usage line bills
// the job at the runner's report, as its ledger counts it, never the booked estimate: the repair replaces the booked
// figure too. The other way round, a report meant for another receipt never lands on the cut job: it keeps its estimate.
// The run's cap counts what the kernel was told, as the rows above.
const CUT = "cut-receipt";
const UNKNOWN = "unknown-receipt";
for (const shape of ["its own report lands on another receipt", "another receipt's report lands on it"]) test(`a fal job cut at its estimate on a lost claim: ${shape}`, async (t) => {
  const { store } = await storeOn(t);
  await queued(store);
  const claim = await store.claim(runId, "runner", { leaseMs: 60_000 });
  const sessions = memorySessionStore();
  const open = async () => runCap({ sessions, capUsd: () => 20, modelOf: () => undefined }).tools(await sessions.open(TOOL_SESSION));
  const logs = [];
  const first = runnerLedger(store, claim, 40, (line) => logs.push(line)).over(await open());
  await first.admit({ id: UNKNOWN, name: "render", basis: "estimate", holdUsd: 2, chargedBy: "other", reported: true });
  await first.settle(UNKNOWN, null, { awaitingCharge: { key: UNKNOWN } });
  await first.admit({ id: CUT, name: "fal lightricks/ltx-2.5/text-to-video/fast", basis: "estimate", holdUsd: 2.6, chargedBy: "fal", pending: true });
  await first.rememberCharge(CUT, { key: CUT, ceilingUsd: 2.6, limitUsd: 2.6, unitLimit: 260 });
  // The claim is lost: the next one's cap cuts the pending job at its hold, with its receipt.
  const paid = await open();
  const ledger = runnerLedger(store, claim, 40, (line) => logs.push(line));
  const cut = (await sessions.read(TOOL_SESSION)).find((r) => r.kind === "runner.turn" && r.data.awaitingCharge?.key === CUT).data;
  assert.deepEqual([cut.usd, cut.bookedUsd, cut.awaitingCharge.ceilingUsd], [2.6, 2.6, 2.6], "cut at its estimate, booked there, lowered only");
  const mine = shape.startsWith("its own");
  const [source, destination, report, child] = mine ? [CUT, UNKNOWN, 0.4, 0.9] : [UNKNOWN, CUT, 0.9, 0.4];
  await ledger.over({ ...paid, amend: (_, price) => paid.amend(destination, async (...read) => { await price(...read); return child; }) }).amend(source, () => report);
  const records = await sessions.read(TOOL_SESSION);
  const row = await store.settings.get(runnerLedgerKey(runId));
  if (mine) {
    assert.deepEqual(row.mismatches.map(({ intended, observed, usd }) => ({ intended, observed, usd })), [{ intended: digest(CUT), observed: digest(UNKNOWN), usd: 0.4 }]);
    near(await ledger.spentUsd(), 2 + 0.4, "the runner's ledger: the job at its report, the other at its hold");
    near(paid.spentUsd(), 2.6 + 0.9, "the run's cap: what the kernel was told");
  } else {
    assert.equal(row?.mismatches, undefined, "nothing to repair");
    assert.deepEqual(records.filter((r) => r.kind === "runner.charge"), [], "nothing lands on the cut job");
    assert.equal(logs.filter((line) => line.includes("event=charge_misdirected")).length, 1);
    near(await ledger.spentUsd(), 4.6, "the runner's ledger");
    near(paid.spentUsd(), 4.6, "the run's cap");
  }
  const journal = store.journal(claim);
  const conversation = await journal.mintId();
  const writes = [1, conversation].map((id) => ({ type: "conversation", value: { id } }));
  for (const one of [{ kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation } }, ...records]) {
    const conversationId = one.kind === "agentrun.session.key" ? 1 : conversation;
    writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId, ...one } });
  }
  await commitWrites(journal, writes, BACKGROUND_CONTEXT);
  await store.runs.update(claim, { state: "ended", outcome: "completed", endedAt: T0 + 1_000 });
  const { lines } = await runUsageOverStore(store, runId);
  const fal = lines.find((line) => line.charged_by === "fal");
  const other = lines.find((line) => line.charged_by === "other");
  near(fal.usd, mine ? 0.4 : 2.6, mine ? "the usage line: the job at the runner's report, not its booked estimate" : "the usage line: its estimate");
  assert.equal(other.usd, null, "the other receipt stays unknown: a report misdirected onto it is undone");
});
