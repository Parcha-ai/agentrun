import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readUsageCut, readUsageHead } from "../dist/store/usage-snapshots.js";
import { queued, storeOn } from "./store-helpers.mjs";
import { raw, sqliteOnly } from "./store-target.mjs";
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

test("a direct metered receipt requires an actual provider amount, including an explicit zero", async t => {
  const { journal } = await scenario(t);
  const c = await ready(journal, "unknown");
  assert.ok((await journal.claim(c, read, current)).won);
  const event = { ...evidence("metered", c), call_id: c.call_id, quote_id: c.quote_id, sequence: 1 };
  for (const actual_provider_micros of [null, undefined]) {
    await assert.rejects(journal.record({ ...event, actual_provider_micros }), /invalid metered receipt/);
  }
  assert.deepEqual(await journal.pending(c), []);
  assert.deepEqual(await journal.record({ ...event, actual_provider_micros: 0 }), { ...event, actual_provider_micros: 0 });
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
  await assert.rejects(next.ack(evidence("credit", candidate)), { message: "gap", retryable: false });
  await assert.rejects(next.ack({ ...evidence("accepted", candidate), record_id: "wrong" }),
    { message: "idempotency_mismatch", retryable: false });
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

for (const state of ["ready", "dispatching", "uncertain", "accepted"]) {
  test("a copied epoch cannot reopen " + state, async t => {
    const { journal, reclaim } = await scenario(t);
    const c = await ready(journal);
    if (state !== "ready") await journal.claim(c, read, current);
    const afterSend = state === "accepted" || state === "uncertain";
    if (afterSend) await journal.record(evidence(state, c));
    const claim_epoch = afterSend ? c.claim_epoch : await reclaim();
    await assert.rejects(journal.record({ ...evidence("stale_unsent", c), sequence: undefined }), afterSend ? /proof/ : /fenced/i);
    assert.equal((await journal.begin({ ...call, claim_epoch }, read)).state, state);
    await assert.rejects(journal.begin({ ...call, claim_epoch }, read, c.decision_id), /proof/);
  });
}

for (const [carrier, route, name] of [["fal", "direct", "unknown"], ["mcp", "mcp", "equality"], ["mcp", "gateway", "equality"]]) {
  test(`cancellation fences a gateway retirement proof for ${carrier} on the ${route} route`, async t => {
    const { store, journal } = await scenario(t);
    const { candidate: c } = await journal.begin({ ...request(name), carrier, route }, read);
    await journal.decide(c, { ...response(name), decision_id: c.decision_id });
    assert.equal((await journal.claim(c, read, current)).won, true);
    await store.command(c.run_id, { kind: "cancel", body: {} });
    const proof = { ...evidence("stale_unsent", c), call_id: c.call_id, quote_id: c.quote_id, input_digest: c.input_digest,
      sequence: undefined, reason: "gateway_refused", record_id: `fal:${c.decision_id}:unsent` };
    await assert.rejects(journal.record(proof, c.claim_epoch), /fenced/i);
    assert.equal((await journal.lookup(c)).state, "dispatching");
    assert.deepEqual(await journal.pending(c), []);
  });
}

test("cancellation still fences dispatch and stale claims while the current claim retires an uncertain proxy call", async t => {
  const { store, journal, reclaim } = await scenario(t);
  const c = await ready(journal);
  await journal.claim(c, read, current);
  await journal.ack(await journal.record(evidence("uncertain", c)));
  const epoch = await reclaim();
  await store.command(c.run_id, { kind: "cancel", body: {} });
  const proof = { ...evidence("stale_unsent", c), sequence: undefined, reason: "gateway_refused", record_id: `fal:${c.decision_id}:unsent` };
  await assert.rejects(journal.record(proof), /fenced/i);
  await assert.rejects(journal.record(proof, c.claim_epoch), /fenced/i);
  await assert.rejects(journal.record({ ...proof, record_id: "other" }, epoch), /proof/);
  const proposal = await journal.record(proof, epoch);
  assert.equal((await journal.lookup(c)).state, "uncertain");
  await journal.ack(proposal);
  assert.equal((await journal.lookup(c)).state, "unsent");
  await assert.rejects(journal.begin({ ...call, claim_epoch: epoch }, read, c.decision_id), /fenced/i);
});

test("scope is checked before feature availability", async t => {
  const { journal } = await scenario(t, false);
  await assert.rejects(journal.begin({ ...call, host_scope: { ...call.host_scope, id: "other" } }, read), /scope/);
});

test("stops at begin or claim and each changed limit prevent dispatch", async t => {
  const { journal } = await scenario(t);
  const changed = patch => async () => ({ ...await read(), ...patch });
  await assert.rejects(journal.begin(call, changed({ stopped: true })), /inactive turn/);
  for (const [field, value] of Object.entries({ stopped: true, complete: false, capRemainingMicros: 1,
    guardRemainingMicros: 2, room: 3 })) {
    const { candidate } = await journal.begin({ ...call, call_id: field }, read);
    await journal.decide(candidate, { ...response("equality"), call_id: field, decision_id: candidate.decision_id });
    const result = await journal.claim(candidate, changed({ [field]: value }), field === "room" ? () => value : current);
    assert.equal(result.won, false, field);
    assert.equal(result.proofs[0].call_id, field);
  }
});

test("decisions preserve the candidate shape and JSON-safe amounts", async t => {
  const { journal } = await scenario(t);
  const { candidate } = await journal.begin(call, read);
  for (const patch of [{ call_id: "other" }, { items: [] }, { valid_until: "invalid" }, { rated_cost_micros: NaN },
    { provider_ceiling_micros: Infinity }, { reserved_provider_micros: -0 }]) {
    await assert.rejects(journal.decide(candidate, { ...response("equality"), decision_id: candidate.decision_id, ...patch }), /call_conflict/);
  }
});

test("receipts bind each identifier and retain only protocol fields", async t => {
  const { journal } = await scenario(t);
  const c = await ready(journal);
  await journal.claim(c, read, current);
  const receipt = evidence("accepted", c);
  for (const patch of [{ claim_epoch: 1 }, { batch_id: "other" }, { input_digest: "c".repeat(64) }, { outcome: "other" }]) {
    await assert.rejects(journal.record({ ...receipt, ...patch }), /call_conflict/);
  }
  assert.deepEqual(await journal.record({ ...receipt, arguments: {}, raw: "extra" }), receipt);
  assert.deepEqual(await journal.history(call), [receipt]);
});

test("purge retains only reconciliation bindings and removal erases them", async t => {
  const { store, journal, file } = await scenario(t);
  const c = await ready(journal);
  await journal.claim(c, read, current);
  const accepted = await journal.record(evidence("accepted", c));
  await store.runs.update({ runId: c.run_id, runner: "runner", epoch: 3 }, { state: "ended" });
  await store.runs.purge(c.run_id, { meters: null, spend: { usd: 0 } });
  await assert.rejects(journal.history({ ...call, host_scope: { ...call.host_scope, id: "other" } }), /scope/);
  await assert.rejects(journal.begin(call, read));
  await assert.doesNotReject(journal.ack(accepted));
  assert.equal((await journal.record(evidence("metered", c))).sequence, 2);
  const db = await raw(file, { readOnly: true });
  try {
    const [row] = await db.all("SELECT candidate, decision FROM tool_decisions WHERE run_id = ?", c.run_id);
    assert.equal(row.decision, null);
    assert.equal(JSON.parse(row.candidate).operation, undefined);
    await store.runs.remove(c.run_id);
    for (const table of ["tool_intents", "tool_decisions", "tool_outcomes"]) {
      assert.deepEqual(await db.all(`SELECT * FROM ${table} WHERE run_id = ?`, c.run_id), []);
    }
    await assert.rejects(journal.history(call));
    await assert.rejects(journal.record(evidence("credit", c)));
  } finally {
    await db.close();
  }
});

test("removing a run directly erases even its open intents", async t => {
  const { store, journal, file } = await scenario(t);
  const c = await ready(journal);
  await journal.claim(c, read, current);
  const receipt = await journal.record(evidence("accepted", c));
  await store.runs.update({ runId: c.run_id, runner: "runner", epoch: 3 }, { state: "ended" });
  await store.runs.remove(c.run_id);
  await assert.rejects(journal.ack(receipt));
  const db = await raw(file, { readOnly: true });
  try {
    for (const table of ["tool_intents", "tool_decisions", "tool_outcomes"]) {
      assert.deepEqual(await db.all(`SELECT * FROM ${table} WHERE run_id = ?`, c.run_id), []);
    }
  } finally {
    await db.close();
  }
});
