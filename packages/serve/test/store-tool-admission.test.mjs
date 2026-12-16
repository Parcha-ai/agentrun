import assert from "node:assert/strict";
import { test } from "node:test";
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
