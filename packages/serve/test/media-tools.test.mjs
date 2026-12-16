import assert from "node:assert/strict";
import { test } from "node:test";
import { driveMediaJob } from "../dist/runner/media-job.js";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { call, read, request, response, scenario } from "./tool-admission-support.mjs";

async function fixture(t) {
  const { store, clock, journal, reclaim, restart } = await scenario(t);
  const key = { host_scope: call.host_scope, run_id: call.run_id, turn_id: call.turn_id, claim_epoch: call.claim_epoch };
  const preflights = [], assessments = [], sends = [], delivered = [], settlements = [], bookings = [];
  let prior;
  const signal = new AbortController().signal;
  const event = (c, name) => ({ ...request(name), call_id: c.call_id, decision_id: c.decision_id,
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
    job.input = async () => { throw new Error("restaged"); };
  };
  return { run, job, tools, prior: () => prior, reopen, event, adapter, preflights, assessments, sends, delivered, settlements, bookings };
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
      outcome: "unsent", billable: false, reason: "stale_quote", record_id: "stale" }];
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
  await assert.rejects(f.run(), /ack lost/);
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
