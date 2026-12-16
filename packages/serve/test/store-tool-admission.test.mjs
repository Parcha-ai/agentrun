import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readUsageCut, readUsageHead } from "../dist/store/usage-snapshots.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { sqliteOnly } from "./store-target.mjs";
import { call, read, request, response, scenario } from "./tool-admission-support.mjs";

async function ready(journal, name = "equality") {
  const result = response(name);
  const { candidate } = await journal.begin(request(name), read);
  const decision = { ...result, decision_id: candidate.decision_id };
  await journal.decide(candidate, decision);
  return candidate;
}

const current = () => 44;
const evidence = (name, candidate) => ({ ...request(name), decision_id: candidate.decision_id });

test("a scope alone cannot enable admission", async (t) => {
  const { journal } = await scenario(t, false);
  await assert.rejects(journal.begin(call, read), /disabled/);
});

test("the claim pins the latest usage revision and the earliest source expiry", async (t) => {
  const { store, journal, clock } = await scenario(t);
  const usage = store.usageSnapshots;
  const sample = {
    runId: call.run_id, turnId: call.turn_id, claimEpoch: call.claim_epoch,
    observedThrough: new Date(clock.now).toISOString(), complete: true, lines: [],
  };
  const gateway = { ...sample, source: "gateway", unmatched: [], validUntil: new Date(clock.now + 5000).toISOString() };
  let revision = 0;
  for (const source of ["compute_time", "browser_time"]) {
    assert.equal(await usage.recordTimeSample({ ...sample, source, revision: ++revision }), "stored");
  }
  for (const source of ["journal", "tools"]) {
    assert.equal(await usage.recordSource({ ...sample, source, unmatched: [], revision: ++revision }), "stored");
  }
  assert.equal(await usage.recordSource({ ...gateway, revision: ++revision }), "stored");
  const limits = async (tx, runId) => {
    const head = await readUsageHead(tx, runId);
    const cut = await readUsageCut(tx, runId, head.sequence);
    return { turnId: head.turnId, usageSequence: head.sequence, complete: cut.complete,
      validUntil: cut.validUntil, capRemainingMicros: null, stopped: false };
  };
  for (const reason of ["revision_changed", "expired"]) {
    const { candidate } = await journal.begin({ ...call, call_id: reason }, limits);
    assert.equal(candidate.usage_sequence, revision);
    await journal.decide(candidate, { ...response("equality"), call_id: reason, decision_id: candidate.decision_id });
    if (reason === "revision_changed") {
      assert.equal(await usage.recordSource({ ...gateway, revision: ++revision }), "stored");
    } else {
      clock.now += 5000;
    }
    const result = await journal.claim(candidate, limits, current);
    assert.equal(result.won, false);
    assert.equal(result.reason, reason);
    assert.equal(result.proofs[0].outcome, "unsent");
  }
});

test("crash before the marker preserves the intent and assessment key, a new epoch needs proof", async (t) => {
  const { journal, restart, reclaim } = await scenario(t);
  const first = await journal.begin(call, read);
  const next = await restart();
  const again = await next.begin(call, read);
  assert.equal(again.replayed, true);
  assert.deepEqual(again.candidate, first.candidate);
  const decision = { ...response("equality"), decision_id: first.candidate.decision_id };
  await next.decide(first.candidate, decision);
  const retry = { ...call, claim_epoch: await reclaim() };
  await assert.rejects(journal.claim(first.candidate, read, current), /fenced/i);
  assert.equal((await next.begin(retry, read)).replayed, true);
  await assert.rejects(next.begin({ ...request("requote"), claim_epoch: retry.claim_epoch }, read, decision.decision_id), /proof/);
  await next.retire(first.candidate, retry.claim_epoch, "stale_quote");
  const [proof] = await next.pending(call);
  assert.equal(proof.outcome, "unsent");
  assert.equal(proof.claim_epoch, 3);
  await next.ack(proof);
  const replacement = await next.begin({ ...request("requote"), claim_epoch: retry.claim_epoch }, read, decision.decision_id);
  assert.notEqual(replacement.candidate.decision_id, decision.decision_id);
  assert.equal(replacement.candidate.call_id, call.call_id);
});

test("one winner across connections, crash after consumption never reopens an uncertain send", async (t) => {
  const { journal, restart, reclaim } = await scenario(t);
  const candidate = await ready(journal);
  const next = await restart();
  const claims = await Promise.all([journal, next].map((j) => j.claim(candidate, read, current)));
  assert.equal(claims.filter((result) => result.won).length, 1);
  assert.equal((await (await restart()).begin(call, read)).state, "dispatching");
  await next.record(evidence("uncertain", candidate));
  assert.equal((await journal.begin(call, read)).state, "uncertain");
  assert.equal((await journal.claim(candidate, read, current)).won, false);
  await assert.rejects(next.retire(candidate, await reclaim(), "stale_quote"), /proof/);
});

test("receipts survive reclaim, redeliver in sequence and deduplicate by source before numbering", async (t) => {
  const { journal, restart, reclaim } = await scenario(t);
  const candidate = await ready(journal);
  await journal.claim(candidate, read, current);
  await reclaim();
  await reclaim();
  for (const name of ["accepted", "metered", "credit", "credit_replay"]) {
    const expected = evidence(name, candidate);
    const { sequence, ...event } = expected;
    assert.deepEqual(await journal.record(event), expected);
    if (name === "accepted") {
      const replay = await (await restart()).begin(request("accepted_replay"), read);
      assert.equal(replay.state, "accepted");
      assert.equal(replay.replayed, true);
      await assert.rejects(journal.begin({ ...request("changed_input"), claim_epoch: 5 }, read), /call_conflict/);
    }
  }
  await assert.rejects(journal.record(evidence("outcome_conflict", candidate)), /idempotency_mismatch/);
  await assert.rejects(journal.record({ ...evidence("credit", candidate), credit_provider_micros: 1 }), /idempotency_mismatch/);
  const next = await restart();
  await assert.rejects(next.ack(evidence("credit", candidate)), /gap/);
  for (const name of ["accepted", "metered", "credit"]) {
    const [event] = await next.pending(call);
    assert.deepEqual(event, evidence(name, candidate));
    await next.ack(event);
    await next.ack(event);
  }
  assert.deepEqual(await next.pending(call), []);
});

test("batch membership, equal inputs, order, scope, route and terms are immutable", async (t) => {
  const { journal } = await scenario(t);
  const batch = request("batch");
  const [a, b] = batch.items;
  assert.equal(a.input_digest, b.input_digest);
  assert.notEqual(a.call_id, b.call_id);
  const candidate = await ready(journal, "batch");
  for (const items of [[a], [b, a], [a, a], [a, { ...b, route: "direct" }], [a, { ...b, provider_micros: 0 }]]) {
    await assert.rejects(journal.begin({ ...batch, items }, read), /call_conflict/);
  }
  await assert.rejects(journal.begin({ ...batch, batch_id: "other" }, read), /call_conflict/);
  await assert.rejects(journal.begin({ ...batch, host_scope: { ...call.host_scope, id: "other" } }, read), /scope/);
  assert.equal((await journal.claim(candidate, read, () => 45)).won, true);
  for (const item of batch.items) {
    const event = { ...evidence("accepted", candidate), batch_id: batch.batch_id,
      call_id: item.call_id, input_digest: item.input_digest, quote_id: item.quote_id };
    assert.equal((await journal.record(event)).sequence, 1);
  }
});

test("an invalid binding, stop or expired lease cannot win dispatch", async (t) => {
  const { journal, store, clock } = await scenario(t);
  const candidate = await ready(journal);
  await assert.rejects(journal.claim({ ...candidate, input_digest: "b".repeat(64) }, read, current), /call_conflict/);
  await assert.rejects(journal.record(evidence("accepted", candidate)), /dispatch/);
  await store.command(call.run_id, { kind: "cancel", body: {} });
  await assert.rejects(journal.claim(candidate, read, current), /fenced/i);
  clock.now += 60_001;
  await assert.rejects(journal.begin(call, read), /fenced/i);
});

test("the same logical call keeps numbering after proof, re-quote and a delayed duplicate", async (t) => {
  const { journal } = await scenario(t);
  const first = await ready(journal);
  const proof = evidence("stale_unsent", first);
  await journal.record(proof);
  await assert.rejects(journal.begin(request("requote"), read, first.decision_id), /proof pending/);
  await journal.ack(proof);
  const { candidate } = await journal.begin(request("requote"), read, first.decision_id);
  await journal.decide(candidate, { ...response("requote"), decision_id: candidate.decision_id });
  await assert.rejects(journal.claim(first, read, current), /call_conflict/);
  assert.equal((await journal.claim(candidate, read, () => 46)).won, true);
  assert.deepEqual(await journal.record(proof), proof);
  await assert.rejects(journal.record({ ...evidence("accepted", candidate), sequence: 2 }), /call_conflict/);
  const next = await journal.record({ ...evidence("accepted", candidate), quote_id: candidate.quote_id, sequence: undefined });
  assert.equal(next.sequence, 2);
  assert.deepEqual(await journal.pending(call), [next]);
});

test("a failure reading current limits leaves no orphaned call ids", async (t) => {
  const { journal } = await scenario(t);
  await assert.rejects(journal.begin(request("batch"), async () => { throw new Error("read failed"); }), /read failed/);
  const retry = await journal.begin(request("batch"), read);
  assert.equal(retry.replayed, false);
  await assert.rejects(journal.begin({ ...call, call_id: retry.candidate.items[0].call_id }, read), /call_conflict/);
});

test("only dispatch terms and digests cross the journal boundary", async (t) => {
  const { journal } = await scenario(t);
  const { candidate } = await journal.begin({ ...call, arguments: { raw: "private" }, cap_remaining_micros: 1 }, read);
  assert.equal(candidate.cap_remaining_micros, null);
  assert.ok(!Object.hasOwn(candidate, "arguments"));
  await assert.rejects(journal.begin({ ...call, call_id: "invalid", provider_micros: -1 }, read), /call_conflict/);
});

test("server open expands an older SQLite file without changing an existing run", sqliteOnly("SQLite server open"), async (t) => {
  const { store, file } = await storeOn(t);
  await queued(store);
  const before = await store.runs.get("run-1");
  await store.close();
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE tool_decisions; DROP TABLE tool_intents; DROP TABLE tool_outcomes");
  db.close();
  const upgraded = (await storeOn(t, { file })).store;
  assert.deepEqual(await upgraded.runs.get("run-1"), before);
  const check = new DatabaseSync(file, { readOnly: true });
  try {
    for (const table of ["tool_intents", "tool_decisions", "tool_outcomes"]) {
      assert.equal(check.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    }
  } finally {
    check.close();
  }
});

test("recovery finds the accepted provider handle after the host has acknowledged it", async (t) => {
  const { journal, restart } = await scenario(t);
  const candidate = await ready(journal);
  await journal.claim(candidate, read, current);
  const event = await journal.record(evidence("accepted", candidate));
  await journal.ack(event);
  const next = await restart();
  const recovered = await next.history(call);
  assert.equal(recovered[0].provider_request_id, "provider-01");
  assert.deepEqual(await next.pending(call), []);
  await assert.rejects(next.history({ ...call, host_scope: { ...call.host_scope, id: "other" } }), /scope/);
});
