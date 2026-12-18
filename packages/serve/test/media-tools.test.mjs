import assert from "node:assert/strict";
import { test } from "node:test";
import { raw } from "./store-target.mjs";
import { driveMediaJob, recoverMediaTurn } from "../dist/runner/media-job.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { call, read, request, response, scenario } from "./tool-admission-support.mjs";

async function fixture(t) {
  const { store, file, clock, journal, reclaim, restart } = await scenario(t);
  const key = { host_scope: call.host_scope, run_id: call.run_id, turn_id: call.turn_id, claim_epoch: call.claim_epoch };
  const preflights = [], assessments = [], sends = [], delivered = [], settlements = [], bookings = [];
  let prior;
  const signal = new AbortController().signal;
  const event = (c, name) => ({ ...request(name), ...(name === "stale_unsent" ? { record_id: `fal:${c.decision_id}:unsent` } : {}), call_id: c.call_id, decision_id: c.decision_id,
    quote_id: c.quote_id, claim_epoch: c.claim_epoch });
  const adapter = {
    async preflight(k, model, input) {
      preflights.push(k);
      assert.equal(model, call.operation);
      assert.deepEqual(input, { size: 64 });
      const { host_scope, run_id, turn_id, claim_epoch, usage_sequence, cap_remaining_micros,
        guard_remaining_micros, ...item } = preflights.length === 1 ? call : request("requote");
      return { ...item, call_id: k.call_id };
    },
    async dispatchTool(c, d, stop) {
      assert.equal(stop, signal);
      assert.equal(d.decision, "allow");
      assert.equal(d.decision_id, c.decision_id);
      assert.equal(d.call_id, c.call_id);
      assert.equal(d.reserved_provider_micros, c.provider_micros);
      assert.equal(d.provider_ceiling_micros, c.provider_micros);
      assert.equal((await journal.lookup(c)).state, "dispatching");
      sends.push(c);
      return [event(c, "accepted")];
    },
    async lookup() { return []; },
  };
  const tools = {
    key, journal, read, adapter, now: () => clock.now, roomRevision: () => 44,
    runner: runnerLedger(store, { runId: key.run_id, epoch: 3, runner: "runner" }, undefined, undefined, () => 2),
    host: {
      async assessTool(c) {
        assessments.push(c);
        return { ...response("equality"), call_id: c.call_id, decision_id: c.decision_id, coverage_status: "fit",
          provider_ceiling_micros: c.provider_micros, reserved_provider_micros: c.provider_micros,
          rated_cost_micros: 2 * c.provider_micros, rated_cash_micros: 2 * c.provider_micros };
      },
      async toolOutcome(r) {
        delivered.push(r);
        return { call_id: r.call_id, sequence: r.sequence };
      },
    },
  };
  const job = {
    tools, signal, runId: key.run_id, index: 1, digest: "program-input", model: call.operation,
    input: async () => ({ size: 64 }), persist: async (value) => { prior = structuredClone(value); },
    gateway: { route: "gateway", base: "https://example.org", key: () => "example", now: tools.now,
      fetch: async () => { throw new Error("legacy transport"); } },
    paid: { admit: async fee => { bookings.push(fee); return {}; }, settle: async (...args) => { settlements.push(args); } },
  };
  const run = () => driveMediaJob({ ...job, prior });
  const reopen = async () => {
    tools.key = { ...key, claim_epoch: await reclaim() };
    tools.journal = await restart();
    tools.runner = runnerLedger(store, { runId: key.run_id, epoch: tools.key.claim_epoch, runner: "runner" }, undefined, undefined, () => 2);
    job.input = async () => { throw new Error("restaged"); };
  };
  return { run, job, tools, file, prior: () => prior, reopen, event, adapter, preflights, assessments, sends, delivered, settlements, bookings };
}

test("inline claim binds one approved quote and records the handle before collection", async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.prior().request_id, "provider-01");
  assert.equal(f.sends[0].call_id, "media-" + f.prior().step);
  assert.notEqual(f.sends[0].input_digest, f.prior().digest);
  assert.deepEqual([f.preflights.length, f.assessments.length, f.sends.length, f.bookings.length], [1, 1, 1, 1]);
  assert.equal(f.settlements[0][1], 0);
  assert.deepEqual(f.delivered.map(r => r.outcome), ["accepted"]);
  assert.deepEqual(await f.tools.journal.pending(f.tools.key), []);
  f.job.digest = "changed program";
  await assert.rejects(f.run(), /diverged/);
  assert.equal(f.sends.length, 1);
});

test("uncertain submit can only look up its original decision, even on another claim", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("timeout"); };
  await assert.rejects(f.run(), /timeout|unknown/);
  await f.reopen();
  await assert.rejects(f.run(), /unknown/i);
  f.adapter.lookup = async c => {
    assert.deepEqual(c, f.sends[0]);
    return [f.event(c, "accepted")];
  };
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.prior().request_id, "provider-01");
  assert.deepEqual(f.delivered.map(r => r.outcome), ["uncertain", "accepted"]);
  assert.deepEqual([f.preflights.length, f.assessments.length, f.sends.length], [1, 1, 1]);
});

test("a changed price needs acknowledged unsent proof and a new decision on the original call", async t => {
  const f = await fixture(t);
  const { preflight, dispatchTool } = f.adapter;
  let forwarded = 0;
  f.adapter.preflight = async (...args) => {
    const item = await preflight(...args);
    if (f.preflights.length > 1) Object.assign(item, { provider_micros: 128000, unit_price_micros: 2000 });
    return item;
  };
  f.adapter.dispatchTool = async (c, d, stop) => {
    const accepted = await dispatchTool(c, d, stop);
    if (f.sends.length > 1) { forwarded++; return accepted; }
    const { host_scope, run_id, turn_id, call_id, decision_id, claim_epoch, input_digest, quote_id } = c;
    return [{ host_scope, run_id, turn_id, call_id, decision_id, claim_epoch, input_digest, quote_id,
      outcome: "unsent", billable: false, reason: "stale_quote", record_id: `fal:${decision_id}:unsent` }];
  };
  const { toolOutcome } = f.tools.host;
  f.tools.host.toolOutcome = async () => { throw new Error("ack lost"); };
  await assert.rejects(f.run(), /ack lost/);
  assert.equal(forwarded, 0);
  assert.equal(f.preflights.length, 1);
  f.tools.host.toolOutcome = toolOutcome;
  assert.equal((await f.run()).state, "parked");
  const [old, fresh] = f.sends;
  assert.equal(old.call_id, fresh.call_id);
  assert.notEqual(old.decision_id, fresh.decision_id);
  assert.equal(fresh.provider_micros, 128000);
  assert.equal(fresh.quote_id, request("requote").quote_id);
  assert.equal(forwarded, 1);
  assert.deepEqual(f.delivered.map(r => r.outcome), ["unsent", "accepted"]);
  assert.equal(f.settlements[0][2].givenBack, true);
});

test("receipt redelivery after a crash retains one credit and never pays for another submit", async t => {
  const f = await fixture(t);
  const { toolOutcome } = f.tools.host;
  f.tools.host.toolOutcome = async () => { throw new Error("ack lost"); };
  const persist = f.job.persist;
  f.job.persist = async entry => {
    if (entry.request_id) throw new Error("crash before park");
    await persist(entry);
  };
  await assert.rejects(f.run(), /crash before park/);
  assert.equal((await f.tools.journal.pending(f.tools.key))[0].provider_request_id, "provider-01");
  f.job.persist = persist;
  await f.reopen();
  f.tools.host.toolOutcome = toolOutcome;
  f.adapter.lookup = async c => ["accepted", "metered", "credit", "credit_replay"].map(name => f.event(c, name));
  await f.run();
  await f.run();
  assert.deepEqual(f.delivered.map(r => [r.outcome, r.sequence]), [["accepted", 1], ["metered", 2], ["credited", 3]]);
  assert.equal(f.delivered[2].credit_provider_micros, 180000);
  assert.equal(f.prior().request_id, "provider-01");
  assert.deepEqual([f.preflights.length, f.sends.length], [1, 1]);
});

test("a mismatched preflight cannot reach the submit callback", async t => {
  const f = await fixture(t);
  const { preflight } = f.adapter;
  f.adapter.preflight = async (...args) => ({ ...await preflight(...args), call_id: "other" });
  await assert.rejects(f.run(), /binding/);
  assert.deepEqual([f.assessments.length, f.sends.length], [0, 0]);
});

test("a room revision change after assessment retires the original decision without calling the proxy", async t => {
  const f = await fixture(t);
  f.tools.roomRevision = () => 45;
  await assert.rejects(f.run(), /revision_changed/);
  assert.deepEqual([f.assessments.length, f.sends.length], [1, 0]);
  assert.equal(f.delivered[0].outcome, "unsent");
});

test("a durable accepted handle survives a failed lookup without a second submit", async t => {
  const f = await fixture(t);
  await f.run();
  f.adapter.lookup = async () => { throw new Error("lost lookup"); };
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.prior().request_id, "provider-01");
  assert.equal(f.sends.length, 1);
});

test("a stale keyed submit can replace its terms once, only after a durable acknowledgment", async t => {
  const f = await fixture(t);
  const { dispatchTool } = f.adapter;
  f.adapter.dispatchTool = async (c, d, signal) => {
    const accepted = await dispatchTool(c, d, signal);
    if (f.sends.length === 1) return [f.event(c, "stale_unsent")];
    assert.deepEqual(f.delivered.map(r => r.outcome), ["unsent"]);
    return accepted;
  };
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.sends.length, 2);
  assert.notEqual(f.sends[0].quote_id, f.sends[1].quote_id);
  assert.notEqual(f.sends[0].decision_id, f.sends[1].decision_id);
  assert.equal(f.sends[0].call_id, f.sends[1].call_id);
});

test("a timeout publishes uncertainty before leaving the claim", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async () => { throw new Error("timeout"); };
  await assert.rejects(f.run(), /timeout|unknown/);
  assert.deepEqual(f.delivered.map(r => r.outcome), ["uncertain"]);
  assert.equal(f.settlements.length, 0);
});

test("a different provider handle cannot replace an accepted media job on lookup", async t => {
  const f = await fixture(t);
  await f.run();
  f.adapter.lookup = async c => [{ ...f.event(c, "accepted"), provider_request_id: "provider-02", record_id: "different" }];
  await assert.rejects(f.run(), /receipt/);
  assert.equal((await f.tools.journal.history(f.sends[0])).length, 1);
});

test("a stale quote cannot be reused after the first unsent proof", async t => {
  const f = await fixture(t);
  const { preflight } = f.adapter;
  let item;
  f.adapter.preflight = async (...args) => (item ??= await preflight(...args));
  f.adapter.dispatchTool = async c => { f.sends.push(c); return [f.event(c, "stale_unsent")]; };
  await assert.rejects(f.run(), /stale_quote/);
  assert.equal(f.sends.length, 1);
});

test("an estimate cannot enter a keyed route that requires an exact price", async t => {
  const f = await fixture(t);
  const { preflight } = f.adapter;
  f.adapter.preflight = async (...args) => ({ ...await preflight(...args), estimated: true });
  await assert.rejects(f.run(), /binding/);
  assert.equal(f.sends.length, 0);
});

const proof = c => ({ ...request("stale_unsent"), call_id: c.call_id, decision_id: c.decision_id,
  quote_id: c.quote_id, claim_epoch: c.claim_epoch, reason: "unavailable", record_id: `fal:${c.decision_id}:unsent` });

test("an intent binds both the issuing turn and its dispatch decision across reclaims", async t => {
  const f = await fixture(t);
  await f.run();
  const [c] = f.sends;
  assert.equal(f.prior().turn_id, c.turn_id);
  assert.equal(f.prior().decision_id, c.decision_id);
  await f.reopen();
  f.tools.key.turn_id = "different";
  f.tools.read = async () => ({ ...await read(), turnId: "different" });
  f.job.input = async () => ({ size: 64 });
  await assert.rejects(f.run(), /turn|binding/);
  assert.equal(f.preflights.length, 1);
});

test("a lost submit accepts only the authorized proxy proof and a live recovery fence", async t => {
  const f = await fixture(t);
  const dispatch = f.adapter.dispatchTool;
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("timeout"); };
  await assert.rejects(f.run(), /timeout/);
  const [c] = f.sends;
  assert.equal(f.delivered[0].record_id, `fal:${c.decision_id}:uncertain`);
  for (const patch of [{ record_id: "other" }, { reason: "wrong" }, { billable: true }, { provider_request_id: "unexpected" }]) {
    f.adapter.lookup = async () => [{ ...proof(c), ...patch }];
    await assert.rejects(f.run(), /proof|binding/);
    assert.equal((await f.tools.journal.lookup(c)).state, "uncertain");
  }
  await f.reopen();
  await assert.rejects(f.tools.journal.record({ ...proof(c), sequence: undefined }), /fenced|proof/i);
  f.adapter.lookup = async () => [proof(c)];
  f.adapter.dispatchTool = dispatch;
  freshTerms(f);
  await assert.doesNotReject(f.run());
  assert.deepEqual(f.delivered.map(e => e.outcome), ["uncertain", "unsent", "accepted"]);
  assert.notEqual(f.sends[1].decision_id, c.decision_id);
});

test("a delayed submit that won before retirement stays uncertain and lookup can recover it", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); return [proof(c)]; };
  const send = f.tools.host.toolOutcome;
  f.tools.host.toolOutcome = async () => { throw Object.assign(new Error("conflict"), { status: 409 }); };
  await assert.rejects(f.run(), /conflict|unknown/);
  assert.equal((await f.tools.journal.lookup(f.sends[0])).state, "uncertain");
  f.tools.host.toolOutcome = send;
  f.adapter.lookup = async c => [f.event(c, "accepted")];
  await f.run();
  assert.equal(f.prior().request_id, "provider-01");
  assert.equal(f.sends.length, 1);
});

test("trusted metering is bounded, unique and credits cannot exceed the actual", async t => {
  const f = await fixture(t);
  await f.run();
  const [c] = f.sends;
  const meter = f.event(c, "metered");
  const record = event => f.tools.journal.record({ ...event, sequence: undefined });
  for (const actual_provider_micros of [null, c.provider_micros + 1]) {
    await assert.rejects(record({ ...meter, actual_provider_micros }), /receipt/);
  }
  await record(meter);
  await assert.rejects(record({ ...meter, record_id: "another" }), /receipt/);
  const credit = { ...f.event(c, "credit"), actual_provider_micros: null };
  await record(credit);
  await assert.rejects(record({ ...credit, record_id: "more" }), /receipt/);
  const { lookupMedia } = await import("../dist/media-tools.js");
  assert.equal((await lookupMedia(f.tools, c.operation, f.prior().step, f.job.signal)).usd, 0.012);
});

test("unknown keyed price and an acceptance without a handle cannot pass", async t => {
  const f = await fixture(t);
  const { preflight } = f.adapter;
  f.adapter.preflight = async (...args) => ({ ...await preflight(...args), quote_basis: "unknown", provider_micros: null });
  await assert.rejects(f.run(), /binding/);
  assert.equal(f.assessments.length, 0);
  f.adapter.preflight = preflight;
  f.adapter.dispatchTool = async c => [{ ...f.event(c, "accepted"), provider_request_id: undefined }];
  await assert.rejects(f.run(), /receipt/);
  assert.deepEqual(f.delivered.map(e => e.outcome), ["uncertain"]);
});

const interrupted = c => {
  const rows = [{ kind: "runner.request", data: { turn: 1, model: "paid:fal", paid: true, call: c.call_id, on_model_key: true } }];
  return { rows, key: "tools", read: async () => [...rows], append: async added => { rows.push(...added); }, sync: async () => {} };
};

test("recovering a metered gateway turn closes the local hold at zero", async t => {
  const f = await fixture(t);
  await f.run();
  const writer = interrupted(f.sends[0]);
  await recoverMediaTurn(writer, f.job, { ...f.prior(), usd: 0.25 });
  assert.equal(writer.rows[1].data.usd, 0);
});

test("an unused ready generation releases its interrupted local turn for replacement", async t => {
  const f = await fixture(t);
  const item = { ...call, call_id: "media-interrupted" };
  const { candidate } = await f.tools.journal.begin(item, read);
  await f.tools.journal.decide(candidate, { ...response("equality"), call_id: item.call_id, decision_id: candidate.decision_id });
  const writer = interrupted(candidate);
  await f.reopen();
  const intent = { step: "interrupted", model: call.operation, turn_id: call.turn_id, decision_id: candidate.decision_id };
  assert.equal(await recoverMediaTurn(writer, f.job, intent), undefined);
  assert.equal(writer.rows[1].data.usd, 0);
});

test("a collection receipt outage parks the existing job for redelivery", async t => {
  const f = await fixture(t);
  await f.run();
  f.adapter.lookup = async c => [f.event(c, "metered")];
  f.tools.host.toolOutcome = async () => { throw new Error("temporary"); };
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.sends.length, 1);
  assert.equal((await f.tools.journal.pending(f.tools.key)).length, 1);
});

function freshTerms(f) {
  f.job.input = async () => ({ size: 64 });
  const later = "2026-01-01T00:05:00Z";
  f.tools.read = async () => ({ ...await read(), validUntil: later });
  const { preflight } = f.adapter;
  f.adapter.preflight = async (...args) => ({ ...await preflight(...args), valid_until: later });
  const assess = f.tools.host.assessTool;
  f.tools.host.assessTool = async c => ({ ...await assess(c), valid_until: later });
}

for (const ready of [true, false]) test("a new claim recovers the interrupted generation, ready = " + ready, async t => {
  const f = await fixture(t);
  const { createHash } = await import("node:crypto");
  const step = createHash("sha256").update(JSON.stringify([f.job.runId, 1])).digest("hex");
  const call_id = "media-" + step;
  const { candidate } = await f.tools.journal.begin({ ...call, call_id }, read);
  if (ready) {
    const { bookToolDecision } = await import("../dist/paid-calls.js");
    const decision = { ...response("equality"), call_id, decision_id: candidate.decision_id };
    await f.tools.journal.decide(candidate, decision);
    await bookToolDecision(f.tools.runner, f.job.paid, candidate, decision);
    assert.equal(await f.tools.runner.spentUsd(), 0.384);
  }
  await f.job.persist({ step, index: 1, model: call.operation, digest: f.job.digest,
    turn_id: candidate.turn_id, decision_id: candidate.decision_id });
  await f.reopen();
  f.preflights.push(candidate);
  freshTerms(f);
  await assert.doesNotReject(f.run());
  assert.deepEqual(f.delivered.map(e => e.outcome), ["unsent", "accepted"]);
  assert.equal(f.sends.length, 1);
  assert.notEqual(f.sends[0].decision_id, candidate.decision_id);
  assert.equal(await f.tools.runner.spentUsd(), 2 * request("requote").provider_micros / 1e6);
});

test("a lost acknowledgment after acceptance returns the handle without a retry", async t => {
  const f = await fixture(t);
  let posts = 0;
  const warnings = [];
  f.tools.log = line => warnings.push(line);
  f.tools.host.toolOutcome = async () => { posts++; throw new Error("temporary"); };
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.prior().request_id, "provider-01");
  assert.deepEqual([posts, warnings.length], [1, 1]);
  assert.equal((await f.tools.journal.history(f.sends[0]))[0].provider_request_id, "provider-01");
  assert.equal(f.sends.length, 1);
});

test("a timeout and its proxy observation share a single uncertainty sequence", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("timeout"); };
  await assert.rejects(f.run(), { reason: "retry" });
  f.adapter.lookup = async c => [{ ...f.event(c, "uncertain"), record_id: `fal:${c.decision_id}:uncertain`,
    billable: true, actual_provider_micros: null }];
  await assert.rejects(f.run(), /unknown/);
  assert.equal(f.delivered.length, 1);
});

for (const status of [403, 422]) test("a terminal outcome denial keeps the accepted job collectible: " + status, async t => {
  const f = await fixture(t);
  const denied = Object.assign(new Error("denied"), { hook: "toolOutcome", status, retryable: false });
  let posts = 0;
  f.tools.host.toolOutcome = async () => { posts++; throw denied; };
  await assert.rejects(f.run(), error => error === denied);
  await f.reopen();
  await assert.rejects(f.run(), { status: 403, retryable: false, hook: "toolOutcome" });
  const [sent] = f.sends;
  const { journal, key } = f.tools;
  const deniedCall = { ...sent, ...key };
  await assert.rejects(journal.lookup(deniedCall), { status: 403, retryable: false });
  assert.deepEqual(await journal.acceptedForCollection(deniedCall), sent);
  await assert.rejects(journal.begin(deniedCall, read), { status: 403 });
  await assert.rejects(journal.begin(deniedCall, read, sent.decision_id), { status: 403 });
  await assert.rejects(journal.acceptedForCollection({ ...sent, decision_id: "other" }), /no accepted job/);
  await assert.rejects(journal.acceptedForCollection({ ...sent, call_id: "other" }), /no accepted job/);
  assert.deepEqual([f.sends.length, posts], [1, 1]);
  assert.deepEqual(await f.tools.journal.pending(f.tools.key), []);
  assert.equal((await f.tools.journal.history(f.sends[0]))[0].provider_request_id, "provider-01");
});

for (const status of [403, 422]) test("a denied provisional retirement never proves non-execution: " + status, async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); return [proof(c)]; };
  let proposal, posts = 0;
  const denied = Object.assign(new Error("denied"), { hook: "toolOutcome", status, retryable: false });
  f.tools.host.toolOutcome = async event => { posts++; proposal = event; throw denied; };
  await assert.rejects(f.run(), error => error === denied);
  assert.equal(proposal.outcome, "unsent");
  await f.reopen();
  const { journal, key } = f.tools;
  assert.deepEqual(await journal.pending(key), []);
  assert.deepEqual(await journal.history(f.sends[0]), []);
  const candidate = { ...f.sends[0], ...key };
  const refusal = { status: 403, retryable: false, hook: "toolOutcome" };
  const checkDenied = async () => {
    await assert.rejects(journal.acceptedForCollection(candidate), /no accepted job/);
    await assert.rejects(journal.lookup(candidate), refusal);
    await assert.rejects(journal.begin(candidate, read), refusal);
    await assert.rejects(journal.begin(candidate, read, candidate.decision_id), refusal);
  };
  await checkDenied();
  await assert.rejects(journal.ack(proposal), /denied/);
  await checkDenied();
  const db = await raw(f.file, { readOnly: true });
  try {
    const row = await db.get("SELECT acknowledged, event FROM tool_outcomes WHERE record_id = ?", proposal.record_id);
    assert.equal(row.acknowledged, status === 403 ? -3 : -5);
    assert.deepEqual(JSON.parse(row.event), proposal);
  } finally {
    await db.close();
  }
  await assert.rejects(journal.record({ ...f.event(f.sends[0], "accepted"), sequence: undefined }), /retirement pending/);
  let reads = 0;
  f.tools.rejectedCall = candidate.call_id;
  f.adapter.lookup = async () => { reads++; return [f.event(f.sends[0], "accepted")]; };
  await assert.rejects(f.run(), /no accepted job/);
  assert.deepEqual([reads, posts, f.sends.length], [0, 1, 1]);
});

test("a denied gateway uncertainty permits only lookup of its original decision", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("lost reply"); };
  let posts = 0;
  f.tools.host.toolOutcome = async () => { posts++; throw Object.assign(new Error("denied"), { status: 403 }); };
  await assert.rejects(f.run(), /denied/);
  await f.reopen();
  const [c] = f.sends;
  f.tools.rejectedCall = c.call_id;
  const { journal } = f.tools;
  const { host_scope, run_id, turn_id, claim_epoch, decision_id, call_id, input_digest, quote_id } = c;
  const free = { host_scope, run_id, turn_id, claim_epoch, decision_id, call_id, input_digest, quote_id,
    record_id: "no-job", outcome: "not_charged", billable: false };
  // The child cannot supply the gateway's answer through the ordinary receipt writer.
  await assert.rejects(journal.record(free), /gateway lookup/);
  await assert.rejects(journal.acceptedForCollection(c), /no accepted job/);
  for (const field of ["decision_id", "turn_id", "call_id"]) {
    assert.equal(await journal.mediaForLookup({ ...c, [field]: "other" }), undefined);
  }
  await assert.rejects(journal.mediaForLookup({ ...c, host_scope: { ...host_scope, id: "other" } }), /scope/);
  const amended = [];
  f.job.paid.amend = async (key, price) => amended.push([key, await price()]);
  for (const answer of [[], [proof(c)], [{ ...free, billable: true }], [{ ...free, actual_provider_micros: 1 }],
    [{ ...free, provider_request_id: "x" }], [{ ...free, credit_provider_micros: 1 }], [free, f.event(c, "accepted")],
    [{ ...free, quote_id: "other" }], [{ ...free, input_digest: "other" }], [{ ...free, decision_id: "other" }],
    [{ ...free, claim_epoch: claim_epoch + 1 }], [{ ...free, host_scope: { ...host_scope, id: "other" } }]]) {
    f.adapter.lookup = async () => answer;
    await assert.rejects(f.run(), { name: "Error", reason: "retry" });
    assert.equal(await journal.hasUnsettledTools(run_id), true);
    assert.equal(await f.tools.runner.spentUsd(), 2 * c.provider_micros / 1e6);
    assert.deepEqual(amended, []);
  }
  let reads = 0;
  f.adapter.lookup = async candidate => { reads++; assert.deepEqual(candidate, c); return [f.event(c, "accepted")]; };
  await assert.rejects(driveMediaJob({ ...f.job, prior: { ...f.prior(), decision_id: "other" } }), /no accepted job/);
  assert.equal(reads, 0);
  assert.equal((await f.run()).state, "parked");
  assert.deepEqual(amended, [["tool-booking:" + decision_id + ":0", 0]]);
  assert.deepEqual([reads, posts, f.sends.length], [1, 1, 1]);
  assert.deepEqual((await journal.history(c)).map(e => e.outcome), ["uncertain", "accepted"]);
  await assert.rejects(journal.confirmNoMediaJob(c, f.tools.key.claim_epoch, free));
});

test("a denied gateway retirement cannot revive a prior uncertainty for lookup", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("timeout"); };
  await assert.rejects(f.run(), /timeout/);
  const [c] = f.sends;
  await f.reopen();
  const { journal, key } = f.tools;
  const proposal = await journal.record({ ...proof(c), sequence: undefined }, key.claim_epoch);
  assert.equal(await journal.mediaForLookup(c), undefined);
  await journal.parkOutcome(proposal, 422);
  assert.equal(await journal.mediaForLookup(c), undefined);
  f.tools.rejectedCall = c.call_id;
  let reads = 0;
  f.adapter.lookup = async () => { reads++; return [f.event(c, "accepted")]; };
  await assert.rejects(f.run(), /no accepted job/);
  assert.deepEqual([reads, f.sends.length, f.delivered.length], [0, 1, 1]);
});

for (const result of ["accepted", "not_charged"]) test("denied gateway retries a failed child amendment: " + result, async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("lost reply"); };
  f.tools.host.toolOutcome = async () => { throw Object.assign(new Error("denied"), { status: 422 }); };
  await assert.rejects(f.run(), /denied/);
  await f.reopen();
  const [c] = f.sends;
  f.tools.rejectedCall = c.call_id;
  let reads = 0;
  f.adapter.lookup = async () => {
    reads++;
    const { provider_request_id, ...event } = f.event(c, "accepted");
    return [result === "accepted" ? { ...event, provider_request_id }
      : { ...event, outcome: result, billable: false, record_id: "none", actual_provider_micros: 0 }];
  };
  f.job.paid.amend = async () => { throw new Error("write unavailable"); };
  await assert.rejects(f.run(), { reason: "retry" });
  await f.reopen();
  const costs = [];
  f.job.paid.amend = async (key, price) => costs.push(await price());
  if (result === "accepted") assert.equal((await f.run()).state, "parked");
  else await assert.rejects(f.run(), /confirmed no media job/);
  assert.deepEqual(costs, [0]);
  assert.deepEqual([reads, f.sends.length], [1, 1]);
});

test("collection requires both an accepted decision and its matching receipt", async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).state, "parked");
  const [sent] = f.sends;
  const { journal } = f.tools;
  assert.deepEqual(await journal.acceptedForCollection(sent), sent);
  // Inject an inconsistent store. Normal writes commit these two facts together.
  const db = await raw(f.file);
  try {
    const row = await db.run("UPDATE tool_decisions SET state = 'dispatching' WHERE run_id = ? AND turn_id = ? AND decision_id = ? AND state = 'accepted'",
      sent.run_id, sent.turn_id, sent.decision_id);
    assert.equal(row.changes, 1);
  } finally {
    await db.close();
  }
  assert.equal((await journal.history(sent))[0].provider_request_id, "provider-01");
  await assert.rejects(journal.acceptedForCollection(sent), /no accepted job/);
});

test("lookup returns the durable cost through an outage and still propagates a terminal denial", async t => {
  const { lookupMedia } = await import("../dist/media-tools.js");
  const f = await fixture(t);
  await f.run();
  f.adapter.lookup = async c => [f.event(c, "metered")];
  f.tools.host.toolOutcome = async () => { throw new Error("temporary"); };
  const receipt = await lookupMedia(f.tools, f.job.model, f.prior().step, f.job.signal);
  assert.equal(receipt.request_id, "provider-01");
  assert.equal(receipt.usd, request("metered").actual_provider_micros / 1e6);
  const denied = Object.assign(new Error("denied"), { status: 403, hook: "toolOutcome" });
  f.tools.host.toolOutcome = async () => { throw denied; };
  await assert.rejects(f.run(), error => error === denied);
  assert.equal(f.sends.length, 1);
});

test("restart between replacement and saving its media binding recovers only the proven successor", async t => {
  const f = await fixture(t);
  const dispatch = f.adapter.dispatchTool;
  f.adapter.dispatchTool = async (c, d, signal) => {
    if (f.sends.length) return dispatch(c, d, signal);
    f.sends.push(c);
    return [f.event(c, "stale_unsent")];
  };
  const persist = f.job.persist;
  f.job.persist = async state => {
    if (f.prior()?.decision_id && state.decision_id !== f.prior().decision_id) throw new Error("interrupted handoff");
    await persist(state);
  };
  await assert.rejects(f.run(), /interrupted handoff/);
  const previous = f.prior();
  const next = await f.tools.journal.lookup(f.sends[0]);
  assert.equal(previous.decision_id, f.sends[0].decision_id);
  assert.notEqual(next.candidate.decision_id, previous.decision_id);
  assert.equal(next.decision, undefined);
  await f.reopen();
  freshTerms(f);
  const preflight = f.adapter.preflight;
  f.adapter.preflight = async (...args) => ({ ...await preflight(...args), quote_id: "fresh-after-reclaim" });
  f.job.persist = persist;
  for (const prior of [{ ...previous, decision_id: "unrelated" }, { ...previous, request_id: "provider-01" }]) {
    await assert.rejects(driveMediaJob({ ...f.job, prior }), /decision binding/);
  }
  assert.equal((await f.run()).state, "parked");
  assert.equal(f.prior().request_id, "provider-01");
  assert.equal(f.prior().decision_id, f.sends[1].decision_id);
  assert.deepEqual(f.delivered.map(e => e.outcome), ["unsent", "unsent", "accepted"]);
  assert.equal(f.delivered[1].decision_id, next.candidate.decision_id);
  assert.equal(f.assessments.length, 2);
  assert.equal(f.sends.length, 2);
  await assert.rejects(driveMediaJob({ ...f.job, prior: previous }), /decision binding/);
});

test("a rejected proxy retirement clears only its provisional receipt and requires lookup", async t => {
  const { flushToolOutcomes } = await import("../dist/tool-admission.js");
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); return [proof(c)]; };
  f.tools.host.toolOutcome = async () => { throw new Error("offline"); };
  await assert.rejects(f.run(), /offline/);
  const { journal, key, host } = f.tools;
  assert.equal((await journal.pending(key))[0].outcome, "unsent");
  host.toolOutcome = async () => { throw Object.assign(new Error("conflict"), { status: 409, retryable: false }); };
  assert.equal(await flushToolOutcomes(journal, host, key, f.job.signal), undefined);
  assert.deepEqual(await journal.pending(key), []);
  assert.equal((await journal.lookup(f.sends[0])).state, "uncertain");
  assert.equal(f.sends.length, 1);
});

for (const phase of ["dispatch", "lookup"]) {
  test("permanent outcome rejection is terminal during media " + phase, async t => {
    const f = await fixture(t);
    if (phase === "lookup") {
      await f.run();
      f.adapter.lookup = async c => [f.event(c, "metered")];
    }
    const refused = Object.assign(new Error("invalid receipt"), { status: 422, retryable: false, hook: "toolOutcome" });
    f.tools.host.toolOutcome = async () => { throw refused; };
    await assert.rejects(f.run(), error => error === refused);
    assert.equal(f.sends.length, 1);
  });
}

test("a keyed gateway cut keeps its hold until lookup proves acceptance", async t => {
  const f = await fixture(t);
  f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("lost"); };
  await assert.rejects(f.run());
  const writer = interrupted(f.sends[0]);
  const key = f.bookings[0].pendingReceiptKey;
  assert.ok(key);
  writer.rows.push({ kind: "runner.pending", data: { turn: 1, awaitingCharge: { key } } });
  await f.reopen();
  const corrections = [];
  f.job.paid.amend = async (id, price) => corrections.push([id, await price()]);
  await recoverMediaTurn(writer, f.job, f.prior());
  assert.equal(writer.rows.some(row => row.kind === "runner.turn"), false);
  await assert.rejects(f.run());
  assert.deepEqual(corrections, []);
  f.adapter.lookup = async c => [f.event(c, "accepted")];
  assert.equal((await f.run()).state, "parked");
  assert.deepEqual(corrections, [[key, 0]]);
  assert.equal(f.sends.length, 1);
});

for (const outcome of ["uncertain", "unsent"]) {
  test("a reclaimed gateway cut counts the hold until proven unsent: " + outcome, async t => {
    const { memorySessionStore } = await import("@parcha/agentrun-kernel/testing");
    const { runCap, TOOL_SESSION } = await import("@parcha/agentrun-kernel/kernel/cap");
    const { recoverToolBooking } = await import("../dist/paid-calls.js");
    const f = await fixture(t), sessions = memorySessionStore();
    const open = async () => runCap({ sessions, capUsd: () => 1, modelOf: () => undefined })
      .tools(await sessions.open(TOOL_SESSION));
    f.job.paid = await open();
    f.adapter.dispatchTool = async c => { f.sends.push(c); throw new Error("timeout"); };
    await assert.rejects(f.run(), /timeout/);
    const [c] = f.sends;
    await f.reopen();
    const paid = await open();
    f.job.paid = paid;
    assert.equal(paid.spentUsd(), 0.192);
    if (outcome === "uncertain") {
      await recoverToolBooking({ ...f.tools, paid }, c, f.tools.key.claim_epoch, false);
    } else {
      f.adapter.lookup = async () => [proof(c)];
      await assert.rejects(f.run(), /restaged/);
      assert.deepEqual(f.delivered.map(e => e.outcome), ["uncertain", "unsent"]);
    }
    assert.equal((await open()).spentUsd(), outcome === "uncertain" ? 0.192 : 0);
    assert.equal(f.sends.length, 1);
  });
}
