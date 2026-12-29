import assert from "node:assert/strict";
import { test } from "node:test";
import { storeOn, agentWithRevision, T0 } from "./store-helpers.mjs";
import { liveUsageOverStore } from "../dist/run-usage.js";
import { usageDelivery, startUsageCoverage } from "../dist/usage-coverage.js";
import { raw } from "./store-target.mjs";

const iso = ms => new Date(ms).toISOString();
const runId = "run-1";
const hostScope = { source: "example", kind: "session", id: "a-01", version: "01" };
async function fixture(t, ended = false, meters = []) {
  const { store, file, clock } = await storeOn(t);
  await agentWithRevision(store);
  await store.runs.create({ id: runId, agentId: "agent-1", revisionId: "rev-1" }, { body: {
    input: {}, title: "Example", place: { mode: "runner" }, host_scope: hostScope, features: { live_usage_v1: true },
  } });
  const usage = store.usageSnapshots;
  const { turnId } = await usage.head(runId);
  if (ended) {
    const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
    await store.runs.update(claim, { state: "ended", costUsd: 0 });
  }
  const claimEpoch = (await store.runs.get(runId)).epoch;
  const base = { runId, turnId, claimEpoch, complete: true, observedThrough: iso(T0) };
  const proof = { ...base, hostScope, revision: 1, coveredIds: [], unmatched: [] };
  for (const [i, source] of ["journal", "browser_time", "compute_time"].entries()) {
    const sample = { ...base, revision: i + 1, source, lines: [] };
    if (!i) await usage.recordSource({ ...sample, lines: meters.map(m => measured(turnId, m)), unmatched: [] });
    else await usage.recordTimeSample(sample);
  }
  return { store, file, clock, usage, proof, read: (now = T0) => liveUsageOverStore(store, runId, now) };
}

function measured(turnId, meter = "tools") {
  return { sourceLineId: meter, turnId, meter, provider: "example", model: null, charged_by: "example",
    unit: "call", quantity: "1", basis: "reported", billable: true, attempt: 1, providerMicros: 20 };
}
function booking(turnId, coveredId, journalRevision, meter = "tools") {
  return { coveredId, journalRevision, sourceLineId: meter, turnId, providerMicros: 20 };
}

test("an adapter cannot cover a paid call ahead of the measured journal group", async t => {
  const { usage, proof, read } = await fixture(t);
  const { turnId } = proof;
  const hold = { turnId, meter: "tools", callId: "one", provider: "example", charged_by: "example", reservedProviderMicros: 30 };
  await usage.reportCoverage("gateway", proof);
  await usage.reportCoverage("tools", { ...proof, unmatched: [hold] });
  const paid = { ...proof, revision: 2, coveredIds: ["one"], bookings: [booking(turnId, "one", 1)] };
  await assert.rejects(usage.reportCoverage("tools", paid), { name: "UsageCutUnavailable" });
  assert.deepEqual((await read()).pending_call_ids, ["one"]);
  assert.deepEqual((await read()).covered_call_ids, []);
  await usage.recordSource({ ...proof, revision: 6, source: "journal", lines: [measured(turnId)] });
  await assert.rejects(usage.reportCoverage("tools", paid));
  const match = booking(turnId, "one", 6);
  for (const bookings of [[], [{ ...match, providerMicros: 19 }], [{ ...match, coveredId: "other" }]]) {
    await assert.rejects(usage.reportCoverage("tools", { ...paid, bookings }));
  }
  await usage.reportCoverage("tools", { ...paid, bookings: [match] });
  const cut = await read();
  assert.deepEqual(cut.covered_call_ids, ["one"]);
  assert.deepEqual(cut.lines.map(l => l.provider_micros), [20]);
});

test("an adapter racing the end sample cannot make delivery retire a stale journal", async t => {
  const { store, usage, clock, proof } = await fixture(t);
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  clock.now += 1000;
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const write = usage.recordSource, wakes = [];
  let attempts = 0;
  usage.recordSource = async sample => {
    if (++attempts === 1) await usage.reportCoverage("tools", { ...proof, claimEpoch: sample.claimEpoch,
      observedThrough: sample.observedThrough });
    return write(sample);
  };
  const delivery = usageDelivery(store, async notice => { wakes.push(notice.sequence); });
  await delivery.scan(clock.now);
  assert.equal(attempts, 2);
  assert.deepEqual(wakes, [5]);
  assert.equal((await usage.latest(runId, clock.now)).coverage.find(c => c.source === "journal").observed_through, iso(clock.now));
});

test("a same-millisecond adapter write cannot certify a pre-end journal", async t => {
  const { store, usage, proof, read } = await fixture(t);
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const claimEpoch = (await store.runs.get(runId)).epoch;
  for (const owner of ["tools", "gateway"]) await usage.reportCoverage(owner, { ...proof, claimEpoch });
  assert.equal((await read()).final, false);
  await usage.recordSource({ ...proof, claimEpoch, source: "journal", revision: 6, lines: [] });
  assert.equal((await read()).final, true);
});

test("only exact, scoped producer checkpoints cover operations, including a certified empty source", async t => {
  const { usage, proof, read } = await fixture(t);
  assert.equal(await usage.reportCoverage("tools", proof), "stored");
  assert.deepEqual((await read()).missing_sources, ["gateway"]);
  await assert.rejects(usage.reportCoverage("gateway", { ...proof, hostScope: { ...hostScope, id: "other" } }));
  await assert.rejects(usage.reportCoverage("gateway", { ...proof, coveredIds: undefined, total: 0 }));
  assert.equal(await usage.reportCoverage("gateway", proof), "stored");
  assert.equal(await usage.reportCoverage("gateway", proof), "duplicate");
  const zero = await read();
  assert.equal(zero.sequence, 5);
  assert.equal(zero.complete, true);
  assert.deepEqual(zero.lines, []);
  assert.deepEqual(zero.covered_call_ids, []);
  assert.deepEqual(zero.covered_gateway_request_ids, []);
  await assert.rejects(usage.reportCoverage("gateway", { ...proof, coveredIds: ["changed"] }), /conflict/);
  await usage.recordSource({ ...proof, revision: 6, source: "journal", lines: [measured(proof.turnId, "tokens")] });
  const next = { ...proof, revision: 2, bookings: [booking(proof.turnId, "request", 6, "tokens")], coveredIds: ["request"], validUntil: iso(T0 + 1000) };
  await usage.reportCoverage("gateway", next);
  assert.equal(await usage.reportCoverage("gateway", proof), "stale");
  assert.equal(await usage.reportCoverage("gateway", { ...next, revision: 3, bookings: [], claimEpoch: 100 }), "stale");
  assert.deepEqual((await read()).covered_gateway_request_ids, ["request"]);
  assert.equal((await usage.cut(runId, 7)).validUntil, next.validUntil);
  const stale = await read(T0 + 1000);
  assert.equal(stale.complete, false);
  assert.deepEqual(stale.missing_sources, ["gateway"]);
  assert.deepEqual(stale.covered_gateway_request_ids, []);
});

test("a gap retains the bound and an equal amount or unrelated ID cannot clear it", async t => {
  const { usage, proof, read } = await fixture(t, false, ["tokens", "tools"]);
  const hold = { turnId: proof.turnId, meter: "tools", callId: "one", provider: "example", charged_by: "example", reservedProviderMicros: 20 };
  await usage.reportCoverage("gateway", { ...proof, coveredIds: ["one"], bookings: [booking(proof.turnId, "one", 1, "tokens")] });
  await usage.reportCoverage("tools", { ...proof, unmatched: [hold] });
  assert.deepEqual((await read()).pending_call_ids, ["one"]);
  await usage.reportCoverage("tools", { ...proof, revision: 2, complete: false });
  const partial = await read();
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.pending_call_ids, ["one"]);
  assert.deepEqual(partial.covered_gateway_request_ids, []);
  const update = { ...proof, revision: 3, coveredIds: ["two"] };
  await assert.rejects(usage.reportCoverage("tools", update));
  await assert.rejects(usage.reportCoverage("tools", { ...update, unmatched: [{ ...hold, callId: "two" }] }));
  await assert.rejects(usage.reportCoverage("tools", { ...update, coveredIds: ["one", "one"] }));
  await usage.reportCoverage("tools", { ...update, coveredIds: ["one"], bookings: [booking(proof.turnId, "one", 1)] });
  const complete = await read();
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.pending_call_ids, []);
  assert.deepEqual(complete.covered_call_ids, ["one"]);
  assert.deepEqual(complete.covered_gateway_request_ids, ["one"]);
  assert.deepEqual((await usage.cut(runId, 5)).unmatched, [hold]);
});

test("a closed checkpoint survives expiry, purge and a late correction without reopening execution", async t => {
  const { usage, store, proof, read } = await fixture(t, true, ["tokens"]);
  await usage.reportCoverage("tools", proof);
  await usage.reportCoverage("gateway", proof);
  const final = await read(T0 + 90000);
  assert.equal(final.final, true);
  await store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
  const correction = { ...proof, revision: 2, coveredIds: ["late"], observedThrough: iso(T0 + 90000),
    bookings: [booking(proof.turnId, "late", 1, "tokens")] };
  await usage.reportCoverage("gateway", correction);
  const revised = await read(T0 + 120000);
  assert.equal(revised.final, true);
  assert.equal(revised.sequence, final.sequence + 1);
  assert.deepEqual(revised.covered_gateway_request_ids, ["late"]);
  assert.equal(revised.purged_at, iso(T0));
  assert.equal(await usage.reportCoverage("gateway", correction), "duplicate");
});

test("a lost wake replays the durable head on restart and never carries a charge", async t => {
  const { usage, store, file, proof } = await fixture(t, true);
  await usage.reportCoverage("tools", proof);
  await usage.reportCoverage("gateway", proof);
  const wakes = [];
  const first = usageDelivery(store, async body => { wakes.push(body); throw new Error("lost reply"); });
  await assert.rejects(first.deliver(runId, T0), /lost reply/);
  const expected = { run_id: runId, host_scope: hostScope, turn_id: proof.turnId, sequence: 5 };
  assert.deepEqual(wakes, [expected]);
  await store.close();
  const reopened = (await storeOn(t, { file })).store;
  const next = usageDelivery(reopened, async body => { wakes.push(body); });
  await next.scan(T0);
  await next.scan(T0);
  assert.deepEqual(wakes, [expected, expected]);
  await reopened.usageSnapshots.reportCoverage("tools", { ...proof, revision: 2 });
  await next.scan(T0);
  assert.deepEqual(wakes[2], { ...expected, sequence: 6 });
});

test("a receipt correction replaces one archived line without adding a second amount", async t => {
  const { usage, store, proof, read } = await fixture(t, true);
  const line = { sourceLineId: "line", turnId: proof.turnId, meter: "tools", provider: "example", model: null,
    charged_by: "example", unit: "call", quantity: "1", basis: "reported", billable: true, attempt: 1, providerMicros: 20 };
  const { hostScope: _, coveredIds: __, ...base } = proof;
  await usage.recordSource({ ...base, revision: 4, source: "journal", lines: [line] });
  await usage.reportCoverage("tools", { ...proof, coveredIds: ["one"],
    bookings: [{ ...booking(proof.turnId, "one", 4), sourceLineId: "line" }] });
  await usage.reportCoverage("gateway", proof);
  const before = await read();
  assert.equal(before.final, true);
  await store.runs.purge(runId, { meters: null, spend: { usd: 0 } });
  const correction = { turnId: proof.turnId, sourceLineId: "line", coveredId: "one", providerMicros: 7 };
  const update = { ...proof, revision: 2, coveredIds: ["one"], corrections: [correction] };
  await assert.rejects(usage.reportCoverage("gateway", update));
  await assert.rejects(usage.reportCoverage("tools", { ...update, corrections: [{ ...correction, coveredId: "two" }] }));
  await assert.rejects(usage.reportCoverage("tools", { ...update, corrections: [{ ...correction, turnId: "other" }] }));
  assert.equal(await usage.reportCoverage("tools", update), "stored");
  assert.equal(await usage.reportCoverage("tools", update), "duplicate");
  const after = await read();
  assert.equal(after.sequence, before.sequence + 1);
  assert.equal(after.final, true);
  assert.deepEqual(after.lines.map(l => l.provider_micros), [7]);
  assert.deepEqual((await usage.cut(runId, before.sequence)).lines.map(l => l.providerMicros), [20]);
});

test("a report cannot relabel a proof or silently reduce a pending bound", async t => {
  const { usage, proof } = await fixture(t);
  const hold = { turnId: proof.turnId, meter: "tools", callId: "one", provider: "example", charged_by: "example", reservedProviderMicros: 20 };
  await usage.reportCoverage("tools", { ...proof, unmatched: [hold] });
  await assert.rejects(usage.reportCoverage("tools", { ...proof, revision: 2, unmatched: [{ ...hold, reservedProviderMicros: 1 }] }));
  await assert.rejects(usage.reportCoverage("gateway", { ...proof, source: "tools" }));
  await assert.rejects(usage.reportCoverage("gateway", { ...proof, validUntil: iso(T0 - 1) }));
  assert.equal((await usage.head(runId)).sequence, 4);
});

async function writeTurn(journal, charge) {
  const { commitWrites } = await import("@earendil-works/pi-durable/testing");
  const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
  const conversation = await journal.mintId();
  const entry = async (conversationId, kind, data) => ({ type: "entry", value: { id: await journal.mintId(), conversationId, kind, data } });
  await commitWrites(journal, [
    { type: "conversation", value: { id: 1 } }, { type: "conversation", value: { id: conversation } },
    await entry(1, "agentrun.session.key", { key: "harness", conversation }),
    await entry(conversation, "runner.request", { turn: 1, model: "example/model" }),
    await entry(conversation, "runner.turn", { turn: 1, ...charge, rule: "answered" }),
  ], BACKGROUND_CONTEXT);
}

test("a committed journal booking and a time revision notify the local server before its next scan", async t => {
  const { store, usage, proof } = await fixture(t);
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: T0 });
  const controller = new AbortController();
  const first = Promise.withResolvers(), booking = Promise.withResolvers(), measured = Promise.withResolvers();
  const queue = [first, booking, measured];
  const monitor = startUsageCoverage(store, {
    gateway() {}, tools() {}, async usageChanged(notice) { queue.shift()?.resolve(notice); },
  }, controller.signal, () => queue.shift()?.reject(new Error("monitor failed")));
  t.after(async () => { controller.abort(); await monitor.stop(); });
  const initial = await first.promise;
  await writeTurn(store.journal(claim), { usd: 0.02, bookedUsd: 0.02 });
  const booked = await booking.promise;
  assert.equal(booked.sequence, initial.sequence + 1);
  assert.deepEqual((await usage.cut(runId, booked.sequence)).lines.map(line => line.providerMicros), [20000]);
  await usage.recordTimeSample({ runId, turnId: proof.turnId, claimEpoch: claim.epoch, revision: booked.sequence + 1,
    source: "browser_time", observedThrough: iso(T0), complete: true, lines: [] });
  assert.equal((await measured.promise).sequence, booked.sequence + 1);
});

async function endedSources(t, unpriced = false) {
  const { store, usage, clock, proof, file, read } = await fixture(t);
  const cuts = async () => {
    const db = await raw(file, { readOnly: true });
    try { return Number((await db.get("SELECT COUNT(*) AS n FROM usage_cuts WHERE run_id = ?", runId)).n); }
    finally { await db.close(); }
  };
  for (const owner of ["tools", "gateway"]) await usage.reportCoverage(owner, proof);
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  if (unpriced) await writeTurn(store.journal(claim), { usd: null, awaitingCharge: { key: "bill" } });
  clock.now += 1000;
  await store.runs.update(claim, { state: "ended", costUsd: 0 });
  const { epoch, endedAt } = await store.runs.get(runId);
  clock.now += 100;
  for (const source of ["browser_time", "compute_time"]) {
    await usage.recordTimeSample({ runId, turnId: proof.turnId, claimEpoch: epoch, source, lines: [], complete: true,
      observedThrough: iso(clock.now), revision: (await usage.head(runId)).sequence + 1 });
  }
  const report = owner => usage.reportCoverage(owner, { ...proof, claimEpoch: epoch, revision: 2, observedThrough: iso(clock.now) });
  const wakes = [];
  const delivery = usageDelivery(store, async notice => { wakes.push(notice.sequence); });
  return { store, delivery, clock, read, report, cuts, wakes, endedAt, file };
}

for (const gap of [5000, 20000]) test(`final coverage includes adapter reports ${gap} ms after the end journal`, async t => {
  const { delivery, clock, read, report, cuts, wakes, endedAt } = await endedSources(t);
  clock.now += 100;
  await delivery.refresh(runId, clock.now);
  assert.equal((await read(clock.now)).final, false);
  const waiting = await cuts();
  clock.now += gap;
  await delivery.scan(clock.now);
  assert.equal(await cuts(), waiting);
  assert.equal(await report("tools"), "stored");
  await delivery.scan(clock.now);
  assert.equal((await read(clock.now)).final, false);
  assert.equal(await cuts(), waiting + 1);
  assert.equal(await report("gateway"), "stored");
  await delivery.scan(clock.now);
  const settled = await read(clock.now);
  assert.equal(settled.final, true);
  assert.equal(settled.complete, true);
  assert.ok(Date.parse(settled.observed_through) >= endedAt);
  assert.equal(settled.coverage.find(c => c.source === "browser_time").observed_through, iso(endedAt + 100));
  if (gap === 20000) assert.equal(settled.coverage.find(c => c.source === "journal").observed_through, iso(clock.now));
  assert.equal(wakes.at(-1), settled.sequence);
  const before = [await cuts(), wakes.length];
  for (const later of [5000, 30000, 120000]) {
    await delivery.scan(clock.now + later);
    assert.deepEqual(await read(clock.now + later), settled);
  }
  assert.deepEqual([await cuts(), wakes.length], before);
});

test("an unchanged unpriced end does not add a cut or wake on subsequent scans", async t => {
  const { delivery, clock, read, report, cuts, wakes, store } = await endedSources(t, true);
  for (const owner of ["tools", "gateway"]) await report(owner);
  clock.now += 5000;
  await delivery.scan(clock.now);
  const before = await cuts();
  const first = await read(clock.now);
  assert.equal(first.final, false);
  assert.equal(first.complete, false);
  for (let i = 1; i < 10; i++) {
    clock.now += 5000;
    await delivery.scan(clock.now);
  }
  assert.deepEqual([await cuts(), wakes], [before, [first.sequence]]);
  const replay = usageDelivery(store, async notice => { wakes.push(notice.sequence); });
  await replay.scan(clock.now);
  assert.deepEqual([await cuts(), wakes], [before, [first.sequence, first.sequence]]);
});

test("one scan finds a late charge written through another handle without a wake", async t => {
  const { delivery, clock, read, report, file, wakes, cuts } = await endedSources(t, true);
  for (const owner of ["tools", "gateway"]) await report(owner);
  await delivery.scan(clock.now);
  const first = await read(clock.now);
  assert.equal(first.final, false);
  const db = await raw(file);
  try {
    const { id, conversation_id: conversationId } = await db.get("SELECT id, conversation_id FROM pi_entries WHERE run_id = ? ORDER BY id DESC LIMIT 1", runId);
    const charge = { id: id + 1, conversationId, kind: "runner.charge", data: { turn: 1, key: "bill", usd: 0.002 } };
    await db.run("INSERT INTO pi_entries (run_id, id, conversation_id, commit_seq, record) VALUES (?, ?, ?, 2, ?)", runId, charge.id, conversationId, JSON.stringify(charge));
  } finally { await db.close(); }
  assert.equal(await cuts(), first.sequence + 1);
  await delivery.scan(clock.now + 20000);
  const final = await read(clock.now + 20000);
  assert.equal(final.final, true);
  assert.deepEqual(final.lines.map(line => line.provider_micros), [2000]);
  assert.deepEqual(wakes, [first.sequence, first.sequence + 1]);
});

for (const ended of [false, true]) test(`a booking ahead of the journal needs an end read (ended=${ended})`, async t => {
  const { usage, proof, read } = await fixture(t, ended, ["tools"]);
  const later = { ...proof, observedThrough: iso(T0 + 1000), coveredIds: ["one"], bookings: [booking(proof.turnId, "one", 1)] };
  await usage.reportCoverage("gateway", proof);
  if (!ended) return assert.rejects(usage.reportCoverage("tools", later), { name: "UsageCutUnavailable" });
  assert.equal(await usage.reportCoverage("tools", later), "stored");
  assert.equal((await read(T0 + 1000)).final, true);
});

test("a late booking waits for an end journal read and sends one final notice", async t => {
  const { store, clock, usage, proof, read } = await fixture(t);
  const claim = await store.claim(runId, "runner", { leaseMs: 30000 });
  await writeTurn(store.journal(claim), { usd: 0.02, bookedUsd: 0.02 });
  const finals = [];
  const delivery = usageDelivery(store, async notice => {
    if ((await read(clock.now)).final) finals.push(notice.sequence);
  });
  await delivery.scan(clock.now);
  const prior = await read(clock.now);
  const { source_line_id: sourceLineId, turn_id: turnId, provider_micros: providerMicros } = prior.lines[0];
  assert.equal(providerMicros, 20000);
  clock.now += 1000;
  await store.runs.update(claim, { state: "ended", costUsd: 0.02 });
  const { epoch: claimEpoch, endedAt } = await store.runs.get(runId);
  const checkpoint = () => ({ ...proof, claimEpoch, observedThrough: iso(clock.now) });
  const cover = journalRevision => usage.reportCoverage("gateway", { ...checkpoint(), coveredIds: ["one"],
    bookings: [{ coveredId: "one", journalRevision, sourceLineId, turnId, providerMicros }] });
  clock.now = endedAt + 100;
  await assert.rejects(cover(prior.sequence), { name: "UsageCutUnavailable" });
  assert.equal((await usage.head(runId)).sequence, prior.sequence);
  await delivery.scan(clock.now);
  const certified = await read(clock.now);
  assert.equal(certified.final, false);
  clock.now += 100;
  for (const source of ["browser_time", "compute_time"]) {
    await usage.recordTimeSample({ runId, turnId, claimEpoch, source, complete: true, observedThrough: iso(clock.now),
      revision: (await usage.head(runId)).sequence + 1, lines: [] });
  }
  await usage.reportCoverage("tools", checkpoint());
  assert.equal(await cover(certified.sequence), "stored");
  await delivery.scan(clock.now);
  await delivery.scan(clock.now + 120000);
  const settled = await read(clock.now + 120000);
  assert.equal(settled.final, true);
  assert.deepEqual(settled.covered_gateway_request_ids, ["one"]);
  assert.deepEqual(finals, [settled.sequence]);
});
