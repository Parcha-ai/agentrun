import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { runnerLedger } from "../dist/runner/runner-ledger.js";
import { storeOn } from "./store-helpers.mjs";
import { call, cases, read, request, response, scenario } from "./tool-admission-support.mjs";

import { admitTool, cancelTool, deliverToolOutcomes } from "../dist/tool-admission.js";
import { toolHost } from "../dist/tool-host.js";
const amounts = ({ rated_cost_micros, rated_cash_micros, covered_provider_micros, provider_ceiling_micros, reserved_provider_micros }) =>
  ({ rated_cost_micros, rated_cash_micros, covered_provider_micros, provider_ceiling_micros, reserved_provider_micros });

function assessment(name, candidate) {
  const expected = response(name);
  const coverage_status = cases[name].given?.coverage_status ??
    (name === "contention" ? "pending" : name === "unknown" ? "exempt" : "fit");
  const { room_revision, valid_until } = expected;
  return {
    decision_id: candidate.decision_id, room_revision, valid_until, coverage_status,
    ...(expected.items ? { items: expected.items.map((i) => ({ call_id: i.call_id, ...amounts(i) })) } : amounts(expected)),
  };
}

async function setup(t, name = "equality") {
  const { store, file, clock, journal, restart, reclaim } = await scenario(t);
  const runner = runnerLedger(store, { runId: call.run_id, epoch: 3, runner: "runner" }, undefined, undefined, () => 2);
  const sessions = memorySessionStore();
  const paid = await runCap({ sessions, capUsd: () => 1, now: () => clock.now, modelOf: () => undefined })
    .tools(await sessions.open(TOOL_SESSION));
  const input = request(name);
  const cut = { ...await read(), capRemainingMicros: input.cap_remaining_micros };
  const assessed = [], sent = [];
  const options = {
    journal, runner, paid, read: async () => ({ ...cut }), now: () => clock.now, signal: new AbortController().signal,
    roomRevision: () => response(name).room_revision,
    log() {},
    host: { async assessTool(c) { assessed.push(c); return assessment(name, c); },
      async toolOutcome() { throw new Error("receipt sink offline"); } },
  };
  const send = async (c) => { sent.push(c); return "submitted"; };
  return { store, file, options, sent, send, assessed, clock, cut, input, restart, reclaim };
}

for (const name of ["equality", "refused", "cash_and_budget_zero", "both_short_cash_tighter", "batch", "batch_short",
  "contention", "unknown", "rounding"]) {
  test(`the host assesses once, including after restart: ${name}`, async (t) => {
    const { options, send, input, sent, assessed, restart } = await setup(t, name);
    const first = await admitTool(options, input, send);
    const expected = response(name);
    assert.deepEqual(first.decision, { ...expected, decision_id: assessed[0].decision_id });
    if (name === "equality") {
      assert.deepEqual(assessed[0], { ...request("assessment"), decision_id: assessed[0].decision_id });
      assert.equal(first.result, "submitted");
      assert.equal(await options.runner.spentUsd(), 0.384);
      assert.equal(options.paid.spentUsd(), 0);
    }
    const replay = await admitTool({ ...options, journal: await restart() }, input, send);
    assert.equal(replay.decision.replayed, true);
    assert.equal(replay.decision.decision_id, assessed[0].decision_id);
    assert.equal(assessed.length, 1);
    assert.equal(sent.length, cases[name].expect.new_posts);
    if (name === "batch") assert.equal(sent[0].items.length, cases[name].expect.forwarded_items);
    if (name === "refused") assert.deepEqual(replay.decision, { ...response("refused_replay"), decision_id: assessed[0].decision_id });
    if (!sent.length || name === "unknown") assert.equal(await options.runner.spentUsd(), 0);
  });
}

test("two sibling calls compete for the last 20000 with one compare-and-register each", async (t) => {
  const { options, send, sent, input, file, clock } = await setup(t, "contention");
  const other = await storeOn(t, { file, clock, role: "runner" });
  let room = 20000;
  const active = new Map();
  options.host.assessTool = async (c) => {
    if (!active.has(c.decision_id)) {
      const reply = assessment("contention", c);
      if (room >= 20000) {
        room -= 20000;
        Object.assign(reply, { coverage_status: "fit", reserved_provider_micros: 10000, provider_ceiling_micros: 10000 });
      }
      active.set(c.decision_id, reply);
    }
    return active.get(c.decision_id);
  };
  const results = await Promise.all([
    admitTool(options, { ...input, call_id: "a" }, send),
    admitTool({ ...options, journal: other.store.toolAdmissions }, { ...input, call_id: "b" }, send),
  ]);
  assert.deepEqual(results.map((r) => r.decision.decision).sort(), ["allow", "retry"]);
  assert.equal(active.size, 2);
  assert.equal(room, 0);
  assert.equal(sent.length, 1);
  assert.equal(await options.runner.spentUsd(), 0.02);
});

for (const change of ["room", "source", "expiry", "stop", "turn", "gap", "guard", "cap"]) {
  test(`final claim proves unsent and releases both ledgers on changed ${change}`, async (t) => {
    const { options, cut, clock, send, sent } = await setup(t);
    const assess = options.host.assessTool;
    options.host.assessTool = async (c) => {
      const result = await assess(c);
      if (change === "room") options.roomRevision = () => cases.revision_changed.given.current_room_revision;
      if (change === "source") cut.usageSequence = cases.revision_changed.given.current_usage_sequence;
      if (change === "expiry") clock.now = Date.parse(cases.expired.given.as_of);
      if (change === "stop") cut.stopped = true;
      if (change === "turn") cut.turnId = "next";
      if (change === "gap") cut.complete = false;
      if (change === "guard") cut.guardRemainingMicros = 0;
      if (change === "cap") cut.capRemainingMicros = 0;
      return result;
    };
    const { decision } = await admitTool(options, call, send);
    assert.equal(decision.decision, "retry");
    assert.equal(decision.dispatch_state, "unsent");
    const [proof] = await options.journal.pending(call);
    assert.equal(proof.record_id, decision.record_id);
    assert.equal(proof.outcome, "unsent");
    if (["room", "source", "expiry"].includes(change)) {
      assert.equal(proof.reason, response(change === "expiry" ? "expired" : "revision_changed").reason);
    }
    assert.equal(sent.length, 0);
    assert.equal(await options.runner.spentUsd(), 0);
    assert.equal(options.paid.spentUsd(), 0);
  });
}

for (const registered of [true, false]) {
  test(`lost assessment reuses identical bytes and registers once, original registered = ${registered}`, async (t) => {
    const { options, send, sent, restart } = await setup(t);
    let original, entry, writes = 0, requests = 0;
    options.host.assessTool = async (c) => {
      const bytes = JSON.stringify(c);
      original ??= bytes;
      assert.equal(bytes, original);
      const replayed = !!entry;
      if (!entry && (registered || requests)) {
        entry = assessment("equality", c);
        writes++;
      }
      if (++requests === 1) throw new Error("lost reply");
      return { ...entry, replayed };
    };
    await assert.rejects(admitTool(options, call, send), /lost reply/);
    const journal = await restart();
    const replay = await admitTool({ ...options, journal }, call, send);
    const [proof] = await journal.pending(call);
    assert.equal(replay.decision.dispatch_state, "unsent");
    assert.equal(proof.decision_id, entry.decision_id);
    await journal.ack(proof);
    assert.notEqual((await journal.begin(call, read, entry.decision_id)).candidate.decision_id, entry.decision_id);
    assert.equal(entry.decision_id, JSON.parse(original).decision_id);
    assert.deepEqual([requests, writes, sent.length], [2, 1, 0]);
  });

  test(`unsent after a lost assessment never registers, original registered = ${registered}`, async (t) => {
    const { options, send, sent, restart } = await setup(t);
    let original, active = false, requests = 0, retired = 0;
    options.host.assessTool = async (c) => {
      original = c;
      active = registered;
      ++requests;
      throw new Error("lost reply");
    };
    await assert.rejects(admitTool(options, call, send), /lost reply/);
    const journal = await restart();
    const unanswered = await journal.unanswered(call);
    assert.deepEqual(unanswered, original);
    await cancelTool(journal, unanswered);
    await cancelTool(journal, unanswered);
    assert.equal(await journal.unanswered(call), undefined);
    options.host.toolOutcome = async (event) => {
      assert.equal(event.decision_id, original.decision_id);
      assert.equal(event.outcome, "unsent");
      if (active) retired++;
      active = false;
      return { call_id: event.call_id, sequence: event.sequence };
    };
    await deliverToolOutcomes(journal, options.host, call, options.signal);
    assert.deepEqual(await journal.pending(call), []);
    await assert.rejects(journal.decide(original, { ...response("equality"), decision_id: original.decision_id }), /retired/);
    await assert.rejects(admitTool({ ...options, journal }, call, send), /retired/);
    assert.deepEqual([requests, retired, active, sent.length], [1, Number(registered), false, 0]);
  });
}

test("changed fingerprint is a hard host conflict without a retry", async () => {
  const secret = "whsec_" + Buffer.alloc(32, 2).toString("base64");
  const registered = request("assessment");
  let requests = 0;
  const host = toolHost({ url: "https://example.org/tools", secret }, async (_, init) => {
    const { body } = JSON.parse(init.body);
    assert.equal(body.decision_id, registered.decision_id);
    assert.notEqual(body.input_digest, registered.input_digest);
    ++requests;
    return new Response(null, { status: 409 });
  });
  await assert.rejects(host.assessTool({ ...registered, input_digest: "f".repeat(64) }, new AbortController().signal),
    { status: 409, retryable: false });
  assert.equal(requests, 1);
});

test("unknown prices still respect independent stops and stale quotes never reach the host", async (t) => {
  const { options, input, cut, clock, send, sent, assessed } = await setup(t, "unknown");
  cut.stopped = true;
  await assert.rejects(admitTool(options, input, send), /inactive/);
  cut.stopped = false;
  const stale = { ...input, valid_until: new Date(clock.now).toISOString() };
  await assert.rejects(admitTool(options, stale, send), /stale_quote/);
  assert.deepEqual([assessed.length, sent.length], [0, 0]);
});

test("a committed balance pause between assessment and claim stops a free or unknown call", async (t) => {
  const { store, options, input, send, sent } = await setup(t, "unknown");
  const assess = options.host.assessTool;
  options.host.assessTool = async (c) => {
    await store.command(c.run_id, { kind: "balance_pause", body: { pause_id: "pause", turn_id: c.turn_id } });
    return assess(c);
  };
  const { decision } = await admitTool(options, input, send);
  assert.equal(decision.reason, "inactive_turn");
  await assert.rejects(admitTool(options, { ...input, call_id: "other" }, send), /inactive/);
  assert.equal(sent.length, 0);
});

test("a budget tie uses fit with a ceiling below the price, an unread source cannot pause", async (t) => {
  const { options, sent, send, cut } = await setup(t);
  cut.capRemainingMicros = 100000;
  for (const [coverage_status, decision] of [["fit", "pause_budget"], ["unavailable", "retry"]]) {
    options.host.assessTool = async (c) => ({ ...assessment("refused", c), coverage_status });
    assert.equal((await admitTool(options, { ...request("refused"), call_id: coverage_status }, send)).decision.decision, decision);
  }
  assert.equal(sent.length, 0);
});

test("reject a partial estimate until a trusted carrier supports it", async (t) => {
  const { options, input, send, sent } = await setup(t, "estimate");
  await assert.rejects(admitTool(options, input, send), /invalid tool assessment/);
  assert.equal(sent.length, 0);
});

test("expired host evidence cannot establish an empty balance", async (t) => {
  const { options, input, send, sent } = await setup(t, "cash_and_budget_zero");
  options.host.assessTool = async (c) => ({ ...assessment("cash_and_budget_zero", c), valid_until: "2026-01-01T00:00:00Z" });
  assert.equal((await admitTool(options, input, send)).decision.decision, "retry");
  assert.equal(sent.length, 0);
});

test("an uncertain submit retains exposure and retries only the outcome until its exact acknowledgment", async (t) => {
  const { options, restart, send, sent, assessed } = await setup(t);
  await assert.rejects(admitTool(options, call, async (c) => {
    await send(c);
    throw new Error("lost submit");
  }), /lost submit/);
  const journal = await restart();
  const replay = await admitTool({ ...options, journal }, call, send);
  assert.equal(replay.decision.dispatch_state, "uncertain");
  assert.equal(await options.runner.spentUsd(), 0.384);
  const deliveries = [];
  options.host.toolOutcome = async (event) => {
    deliveries.push(event);
    return { call_id: event.call_id, sequence: deliveries.length === 1 ? 2 : 1 };
  };
  const deliver = () => deliverToolOutcomes(journal, options.host, call, options.signal);
  await assert.rejects(deliver(), /mismatch/);
  await deliver();
  await deliver();
  assert.equal(deliveries.length, 2);
  assert.deepEqual(deliveries[0], deliveries[1]);
  assert.deepEqual([sent.length, assessed.length], [1, 1]);
});

test("ordered batch fails closed on mismatched host attribution or incomplete ledger writes", async (t) => {
  const { options, input, send, sent } = await setup(t, "batch");
  const assess = options.host.assessTool;
  options.host.assessTool = async (c) => {
    const reply = await assess(c);
    reply.items.reverse();
    return reply;
  };
  await assert.rejects(admitTool(options, input, send), /invalid tool assessment/);
  options.host.assessTool = async (c) => {
    const reply = await assess(c);
    reply.items.forEach((part, i) => { part.call_id = c.items[i].call_id; });
    return reply;
  };
  const paid = options.paid.admit;
  let count = 0;
  options.paid.admit = async (request) => {
    if (++count === 2) throw new Error("write failed");
    return paid(request);
  };
  const items = input.items.map((item) => ({ ...item, call_id: item.call_id + "-new" }));
  await assert.rejects(admitTool(options, { ...input, batch_id: "new", items }, send), /write failed/);
  assert.equal(sent.length, 0);
  assert.equal(await options.runner.spentUsd(), 0);
  assert.deepEqual((await options.journal.pending(input)).map((p) => p.call_id), items.map((i) => i.call_id));
});

// Host rating vectors. Only the incremental rating crosses the host boundary.
for (const [name, price, before, after, covered] of [
  ["floor crossing on one call", 40000, 100000, 120000, 0],
  ["sponsored split", 60000, 0, 95000, 25000],
  ["maximum at 120001 cash", 60000, 0, 120000, 0],
]) {
  test(`use the incremental rating once for both ledgers: ${name}`, async (t) => {
    const { options, send, sent, cut } = await setup(t);
    cut.capRemainingMicros = after - before;
    const input = { ...call, route: "direct", provider_micros: price, unit_price_micros: price, quantity: "1" };
    options.host.assessTool = async (c) => ({
      ...assessment("equality", c), rated_cost_micros: after - before, rated_cash_micros: after - before - covered,
      covered_provider_micros: covered, provider_ceiling_micros: price, reserved_provider_micros: price,
    });
    let booking;
    await admitTool(options, input, async (c, paid) => { booking = paid; return send(c); });
    assert.equal(sent.length, 1);
    assert.equal(await options.runner.spentUsd(), (after - before) / 1e6);
    await booking.settle(call.call_id, price - 1000);
    assert.equal(options.paid.spentUsd(), (price - 1000) / 1e6);
    assert.equal(await options.runner.spentUsd(), (after - before) / 1e6);
  });
}

test("fractional units bind the rounded-up quote and settle the smaller actual once", async (t) => {
  const { options, send, sent } = await setup(t);
  const input = { ...call, route: "direct", unit: "1000 tokens", quantity: "87.086", unit_price_micros: 21400, provider_micros: 1863641 };
  const sessions = memorySessionStore();
  options.paid = await runCap({ sessions, capUsd: () => 10, now: options.now, modelOf: () => undefined })
    .tools(await sessions.open(TOOL_SESSION));
  options.host.assessTool = async (c) => ({
    ...assessment("equality", c), rated_cost_micros: 3727282, rated_cash_micros: 3727282,
    provider_ceiling_micros: 1863641, reserved_provider_micros: 1863641,
  });
  await admitTool(options, input, async (c, booking) => {
    await send(c);
    await booking.settle(c.call_id, 1863640, 3727280); // authoritative rated correction
  });
  assert.equal(sent[0].provider_micros, 1863641);
  assert.equal(await options.runner.spentUsd(), 3.72728);
  assert.equal(options.paid.spentUsd(), 1.86364);
});

test("a trusted hook signs the canonical candidate and never follows a redirect", async () => {
  const { verify } = await import("../dist/standard-webhooks.js");
  const secret = "whsec_" + Buffer.alloc(32, 1).toString("base64");
  const candidate = request("assessment");
  const signal = new AbortController().signal;
  const time = Date.parse("2026-01-01T00:00:00Z");
  const hook = { url: "https://example.org/tools", secret };
  let attempts = 0;
  const host = toolHost(hook, async (url, options) => {
    ++attempts;
    assert.equal(url, hook.url);
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal);
    assert.equal(verify(secret, options.headers, Buffer.from(options.body), time), undefined);
    assert.deepEqual(JSON.parse(options.body), cases.assessment.request);
    return new Response(null, { status: 307, headers: { location: "https://example.org/other" } });
  }, () => time);
  await assert.rejects(host.assessTool(candidate, signal), /307/);
  assert.equal(attempts, 1);
  const large = toolHost(hook, async () => new Response("a".repeat(2 ** 20 + 1)));
  await assert.rejects(large.assessTool(candidate, signal), /too large/);
  const retired = ids => toolHost(hook, async () => Response.json({ decision_id: candidate.decision_id, retired: true, replayed: true, ...ids }));
  const combined = { coverage_status: "retired", call_id: candidate.call_id };
  assert.equal((await retired(combined).assessTool(candidate, signal)).coverage_status, "retired");
  await assert.rejects(retired({ ...combined, call_id: "other" }).assessTool(candidate, signal), /invalid/);
  await assert.rejects(retired({ ...combined, retired: undefined, call_id: "other" }).assessTool(candidate, signal), /invalid/);
  const batch = { ...request("batch"), decision_id: candidate.decision_id };
  const call_ids = batch.items.map(i => i.call_id);
  assert.equal((await retired({ call_id: candidate.call_id }).assessTool(candidate, signal)).coverage_status, "retired");
  assert.equal((await retired({ call_ids }).assessTool(batch, signal)).coverage_status, "retired");
  await assert.rejects(retired({ call_ids: call_ids.reverse() }).assessTool(batch, signal), /invalid/);
});

test("stale evidence is acknowledged before re-quote under the same call and new decision", async (t) => {
  const { options, send, sent, assessed, restart } = await setup(t);
  options.roomRevision = () => 46;
  const first = await admitTool(options, call, send);
  assert.equal(first.decision.reason, "revision_changed");
  const id = assessed[0].decision_id;
  const next = { ...options, journal: await restart() };
  const retry = () => admitTool(next, request("requote"), send, id);
  await assert.rejects(retry(), /proof pending/);
  next.host.toolOutcome = async ({ call_id, sequence }) => ({ call_id, sequence });
  await deliverToolOutcomes(next.journal, next.host, call, next.signal);
  next.host.assessTool = async (c) => { assessed.push(c); return assessment("requote", c); };
  const replacement = await retry();
  assert.deepEqual(replacement.decision, { ...response("requote"), decision_id: assessed[1].decision_id });
  assert.notEqual(assessed[1].decision_id, id);
  assert.equal((await retry()).decision.replayed, true);
  assert.deepEqual(sent.map((c) => c.call_id), [call.call_id]);
  assert.equal(assessed.length, 2);
});

test("a gateway acceptance with missing cost keeps the handle and coverage obligation on replay", async (t) => {
  const { options, send, sent, restart, reclaim } = await setup(t);
  await admitTool(options, call, async (c, booking) => {
    await send(c);
    for (const name of ["accepted", "missing_gateway_cost"]) {
      await options.journal.record({ ...request(name), decision_id: c.decision_id });
    }
    await booking.settle(call.call_id, 0);
  });
  assert.equal(options.paid.spentUsd(), 0);
  await reclaim();
  await reclaim();
  const journal = await restart();
  const { decision } = await admitTool({ ...options, journal }, request("accepted_replay"), send);
  assert.deepEqual(decision, { ...response("accepted_replay"), decision_id: sent[0].decision_id });
  const [, observation] = await journal.pending(call);
  assert.equal(observation.actual_provider_micros, null);
  assert.equal(observation.provider_request_id, cases.accepted_replay.expect.attach_to);
  assert.equal(sent.length, 1);
});

test("a priced zero is distinct from an unknown price, even with zero budget", async (t) => {
  const { options, cut, send, sent } = await setup(t);
  cut.capRemainingMicros = 0;
  options.host.assessTool = async (c) => ({
    ...assessment("unknown", c), rated_cash_micros: 0, rated_cost_micros: 0,
    provider_ceiling_micros: 0, reserved_provider_micros: 0,
  });
  const input = { ...call, quote_basis: "free", provider_micros: 0, unit_price_micros: 0 };
  assert.equal((await admitTool(options, input, send)).decision.reason, "free");
  assert.equal(sent[0].provider_micros, 0);
  assert.equal(await options.runner.spentUsd(), 0);
});

test("one micro beyond the floored ceiling cannot send", async (t) => {
  const { options, send, sent } = await setup(t);
  options.host.assessTool = async (c) => ({
    ...assessment("refused", c), provider_ceiling_micros: 60000, rated_cash_micros: 120002, rated_cost_micros: 120002,
  });
  const input = { ...call, provider_micros: 60001, unit_price_micros: 60001, quantity: "1" };
  assert.equal((await admitTool(options, input, send)).decision.decision, "refuse_step");
  assert.equal(sent.length, 0);
});

test("a stale registration recovered after restart is retired before a new generation", async (t) => {
  const { options, sent, send, restart } = await setup(t);
  let entry;
  options.host.assessTool = async (c) => {
    if (entry) return { ...entry, replayed: true };
    entry = assessment("equality", c);
    throw new Error("lost reply");
  };
  await assert.rejects(admitTool(options, call, send), /lost reply/);
  const journal = await restart();
  const retry = await admitTool({ ...options, journal, roomRevision: () => 45 }, call, send);
  assert.equal(retry.decision.reason, "revision_changed");
  assert.equal(retry.decision.dispatch_state, "unsent");
  const [proof] = await journal.pending(call);
  assert.equal(proof.decision_id, entry.decision_id);
  assert.equal(sent.length, 0);
});

for (const reversed of [false, true]) test(`only the original sends in an overlap, reversed registration = ${reversed}`, async (t) => {
  const { options, sent, send, restart, cut } = await setup(t);
  cut.validUntil = "2026-01-01T00:00:05Z";
  const registered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  let original, count = 0;
  options.host.assessTool = async (c) => {
    if (original) {
      assert.deepEqual(c, original);
      return { ...assessment("equality", c), replayed: !reversed };
    }
    count++;
    original = c;
    registered.resolve();
    await resume.promise;
    return { ...assessment("equality", c), replayed: reversed };
  };
  const first = admitTool(options, call, send);
  await registered.promise;
  const concurrent = await admitTool({ ...options, journal: await restart() }, call, send);
  assert.equal(concurrent.decision.replayed, true);
  assert.equal(concurrent.decision.valid_until, cut.validUntil);
  assert.equal(sent.length, 0);
  resume.resolve();
  await first;
  assert.deepEqual([count, sent.length], [1, 1]);
});

test("a delayed cancel names its original decision even when the next quote is identical", async (t) => {
  const { journal } = await scenario(t);
  const first = await journal.begin(call, read);
  await cancelTool(journal, first.candidate);
  const [proof] = await journal.pending(call);
  await journal.ack(proof);
  const next = await journal.begin(call, read, first.candidate.decision_id);
  await assert.rejects(cancelTool(journal, first.candidate), /call_conflict/);
  assert.deepEqual(await journal.pending(call), []);
  assert.equal((await journal.begin(call, read)).candidate.decision_id, next.candidate.decision_id);
});

test("lost replies cannot extend source validity to the longer host lease", async (t) => {
  const { options, input, send, sent, cut, clock, restart } = await setup(t, "cash_and_budget_zero");
  cut.validUntil = new Date(clock.now + 5000).toISOString();
  let entry;
  options.host.assessTool = async (c) => {
    if (entry) return { ...entry, replayed: true };
    entry = assessment("cash_and_budget_zero", c);
    throw new Error("lost reply");
  };
  await assert.rejects(admitTool(options, input, send), /lost reply/);
  clock.now += 5000;
  const { decision } = await admitTool({ ...options, journal: await restart() }, input, send);
  assert.equal(decision.decision, "retry");
  assert.equal(decision.reason, "expired");
  assert.equal(sent.length, 0);
});

for (const status of ["fit", "positive_shortfall", "empty"]) {
  test("a decided refusal needs a fresh generation after funding changes: " + status, async t => {
    const { options, send, sent, cut } = await setup(t);
    cut.capRemainingMicros = 100000;
    options.host.assessTool = async c => ({ ...assessment("refused", c), coverage_status: status });
    const { decision: first } = await admitTool(options, call, send);
    assert.equal(first.decision, { fit: "pause_budget", empty: "pause_balance", positive_shortfall: "refuse_step" }[status]);
    cut.capRemainingMicros = 384000;
    options.host.assessTool = async c => assessment("equality", c);
    assert.equal((await admitTool(options, call, send)).decision.decision, first.decision);
    const fresh = await admitTool(options, call, send, first.decision_id);
    assert.notEqual(fresh.decision.decision_id, first.decision_id);
    assert.equal(sent.length, 1);
  });
}

test("recovery uses the new fence after a lost reply and a reclaim", async t => {
  const { options, send, sent, reclaim } = await setup(t);
  await options.journal.begin(call, read);
  const input = { ...call, claim_epoch: await reclaim() };
  await assert.doesNotReject(admitTool(options, input, send));
  assert.equal((await options.journal.pending(call))[0].claim_epoch, 3);
  assert.equal(sent.length, 0);
});

test("a fenced final claim retires a ready decision even after losing the lease", async t => {
  const { options, sent, send, store } = await setup(t);
  const take = options.paid.admit;
  options.paid.admit = async request => {
    const held = await take(request);
    await store.command(call.run_id, { kind: "cancel", body: {} });
    return held;
  };
  await assert.rejects(admitTool(options, call, send), /fenced/i);
  assert.deepEqual((await options.journal.pending(call)).map(p => p.outcome), ["unsent"]);
  assert.equal(sent.length, 0);
});

test("a crash after decide cannot strand a ready exposure", async t => {
  const { options, send, sent, restart } = await setup(t);
  const { candidate } = await options.journal.begin(call, read);
  await options.journal.decide(candidate, { ...response("equality"), decision_id: candidate.decision_id });
  const journal = await restart();
  assert.equal((await admitTool({ ...options, journal }, call, send)).decision.dispatch_state, "unsent");
  assert.equal((await journal.pending(call)).length, 1);
  assert.equal(sent.length, 0);
});

test("a retired host replay cancels locally and permits a new decision after ack", async t => {
  const { options, send, sent } = await setup(t);
  options.host.assessTool = async c => ({ decision_id: c.decision_id, coverage_status: "retired", replayed: true });
  assert.equal((await admitTool(options, call, send)).decision.reason, "retired");
  const [proof] = await options.journal.pending(call);
  await options.journal.ack(proof);
  options.host.assessTool = async c => assessment("equality", c);
  await admitTool(options, call, send, proof.decision_id);
  assert.notEqual(sent[0].decision_id, proof.decision_id);
});

test("expired shortfalls retry and a host fit above the current cap is invalid", async t => {
  const { options, send, sent, cut, clock } = await setup(t);
  for (const coverage_status of ["fit", "positive_shortfall"]) {
    options.host.assessTool = async c => ({ ...assessment("refused", c), coverage_status, valid_until: new Date(clock.now).toISOString() });
    assert.equal((await admitTool(options, { ...call, call_id: coverage_status }, send)).decision.decision, "retry");
  }
  cut.capRemainingMicros = 383999;
  options.host.assessTool = async c => assessment("equality", c);
  await assert.rejects(admitTool(options, call, send), /invalid tool assessment/);
  assert.equal(sent.length, 0);
});

for (const status of [400, 401, 409, 422, 403]) test(`a rejected proof parks on ${status} while preserving evidence`, async t => {
  const { options } = await setup(t);
  const { candidate } = await options.journal.begin(call, read);
  await cancelTool(options.journal, candidate);
  const host = toolHost({ url: "https://example.org/tools", secret: "whsec_" + Buffer.alloc(32, 2).toString("base64") },
    async () => new Response(null, { status }));
  await assert.rejects(deliverToolOutcomes(options.journal, host, call, options.signal), { status, retryable: false, hook: "toolOutcome" });
  assert.deepEqual(await options.journal.pending(call), []);
  assert.deepEqual(await options.journal.rejectedCalls(call), [call.call_id]);
  assert.deepEqual(await options.journal.rejectedCalls({ ...call, turn_id: "next" }), []);
  const history = await options.journal.history(call);
  assert.equal(history.length, 1);
  assert.equal(history[0].outcome, "unsent");
  await assert.rejects(options.journal.ack(history[0]), /denied/);
  if (status === 403) {
    const denial = { status, retryable: false, hook: "toolOutcome" };
    await assert.rejects(options.journal.begin(call, read), denial);
    await assert.rejects(options.journal.begin(call, read, candidate.decision_id), denial);
  }
});

test("a resolver denial closes the step even after restart", async t => {
  const { options, send, sent, restart } = await setup(t);
  let requests = 0;
  options.host = toolHost({ url: "https://example.org/tools", secret: "whsec_" + Buffer.alloc(32, 2).toString("base64") },
    async () => { requests++; return new Response(null, { status: 403 }); });
  const denied = { status: 403, retryable: false, hook: "assessTool" };
  await assert.rejects(admitTool(options, call, send), denied);
  await assert.rejects(admitTool({ ...options, journal: await restart() }, call, send), denied);
  assert.deepEqual([requests, sent.length], [1, 0]);
});

for (const when of ["permission", "send", "success"]) {
  test("final delivery preserves the original result or failure: " + when, async t => {
    const { options, sent, send } = await setup(t);
    const delivered = [], warnings = [];
    options.log = line => warnings.push(line);
    options.host.toolOutcome = async event => {
      delivered.push(event);
      if (when === "success") throw Object.assign(new Error("offline"), { status: 503 });
      return { call_id: event.call_id, sequence: event.sequence };
    };
    options.beforeClaim = async (candidate, decision) => {
      assert.equal(decision.decision_id, candidate.decision_id);
      if (when === "permission") throw new Error("permission");
    };
    const attempt = admitTool(options, call, async c => {
      await send(c);
      if (when === "send") throw new Error("transport");
      await options.journal.record({ ...request("accepted"), decision_id: c.decision_id });
      return "received";
    });
    if (when === "success") assert.equal((await attempt).result, "received");
    else await assert.rejects(attempt, when === "permission" ? /permission/ : /transport/);
    assert.deepEqual(delivered.map(e => e.outcome), [when === "permission" ? "unsent" : when === "send" ? "uncertain" : "accepted"]);
    assert.equal(sent.length, Number(when !== "permission"));
    assert.equal(warnings.length, Number(when === "success"));
    assert.deepEqual(await options.journal.pending(call), when === "success" ? delivered : []);
  });
}

test("a temporary outage cannot hide another call's permanent receipt failure", async () => {
  const journal = { pending: async () => ["a", "b"].map(call_id => ({ call_id, sequence: 1 })) };
  const host = { async toolOutcome(e) {
    if (e.call_id === "a") throw new Error("offline");
    return { ...e, sequence: 2 };
  } };
  await assert.rejects(deliverToolOutcomes(journal, host, call, new AbortController().signal),
    { message: "tool outcome acknowledgment mismatch", retryable: false });
});

test("a delivery failure blocks only later sequences for that call", async () => {
  const events = ["a", "a", "b"].map((call_id, i) => ({ call_id, sequence: i === 1 ? 2 : 1 }));
  const attempts = [], acked = [];
  const journal = { pending: async () => events, ack: async e => acked.push(e) };
  const host = { async toolOutcome(e) {
    attempts.push(e);
    if (e.call_id === "a") throw new Error("unavailable");
    return e;
  } };
  const signal = new AbortController().signal;
  await assert.rejects(deliverToolOutcomes(journal, host, call, signal), /unavailable/);
  assert.deepEqual(attempts, [events[0], events[2]]);
  assert.deepEqual(acked, [events[2]]);
  await deliverToolOutcomes(journal, host, call, signal, ["b"]);
  assert.deepEqual(attempts, [events[0], events[2], events[2]]);
});

for (const interrupted of ["booked", "retired", "dispatched"]) {
  test("a reclaimed runner gives back only unsent batch holds after " + interrupted, async t => {
    const { bookToolDecision } = await import("../dist/paid-calls.js");
    const { options, input, store, restart, reclaim, send, sent, cut } = await setup(t, "batch");
    const { candidate } = await options.journal.begin(input, read);
    const decision = { ...response("batch"), decision_id: candidate.decision_id };
    await options.journal.decide(candidate, decision);
    await bookToolDecision(options.runner, options.paid, candidate, decision);
    if (interrupted === "retired") await options.journal.retire(candidate, 3, "interrupted");
    if (interrupted === "dispatched") assert.equal((await options.journal.claim(candidate, read, options.roomRevision)).won, true);
    const epoch = await reclaim();
    const runner = () => runnerLedger(store, { runId: call.run_id, runner: "runner", epoch }, 0.04);
    const journal = await restart();
    const fresh = { ...options, journal, runner: runner() };
    assert.equal(await fresh.runner.spentUsd(), 0.04);
    const current = { ...input, claim_epoch: epoch };
    await admitTool(fresh, current, send);
    assert.equal(sent.length, 0);
    if (interrupted === "dispatched") {
      assert.equal(await runner().spentUsd(), 0.04);
      return;
    }
    assert.equal(await runner().spentUsd(), 0);
    const proofs = await journal.pending(input);
    assert.deepEqual(proofs.map(p => p.outcome), ["unsent", "unsent"]);
    for (const proof of proofs) await journal.ack(proof);
    const valid_until = "2026-01-01T00:05:00Z";
    cut.validUntil = valid_until;
    fresh.host.assessTool = async c => ({ ...assessment("batch", c), valid_until });
    const items = input.items.map(i => ({ ...i, quote_id: "new-" + i.quote_id, valid_until }));
    await admitTool(fresh, { ...current, items }, send, candidate.decision_id);
    assert.equal(sent.length, 1);
    assert.equal(await fresh.runner.spentUsd(), 0.04);
  });
}

test("replacing a retired batch keeps only the successor hold", async t => {
  const { bookToolDecision } = await import("../dist/paid-calls.js");
  const { options, input, send, sent } = await setup(t, "batch");
  const { journal, runner, paid } = options;
  const { candidate } = await journal.begin(input, read);
  const decision = { ...response("batch"), decision_id: candidate.decision_id };
  await journal.decide(candidate, decision);
  await bookToolDecision(runner, paid, candidate, decision);
  for (const proof of await journal.retire(candidate, input.claim_epoch, "unused")) await journal.ack(proof);
  assert.equal(await runner.spentUsd(), 0.04);
  await admitTool(options, input, send, candidate.decision_id);
  assert.equal(sent.length, 1);
  assert.notEqual(sent[0].decision_id, candidate.decision_id);
  assert.equal(await runner.spentUsd(), 0.04);
});

test("a same-epoch replay keeps the hold when the original dispatch wins the final claim", async t => {
  // A second process has its own in-memory owner set and store connection.
  const { admitTool: original } = await import("../dist/tool-admission.js?original");
  const { options, input, send, sent, file, clock, store } = await setup(t, "batch");
  const { store: duplicate } = await storeOn(t, { file, clock, role: "runner" });
  const other = duplicate.toolAdmissions;
  const claim = { runId: input.run_id, runner: "runner", epoch: input.claim_epoch };
  const ready = Promise.withResolvers(), proceed = Promise.withResolvers();
  const first = original({ ...options, beforeClaim() {
    ready.resolve();
    return proceed.promise;
  } }, input, send);
  await Promise.race([ready.promise, first]);
  assert.equal(await options.runner.spentUsd(), 0.04);
  const journal = { ...other, async claim(...args) {
    // Recovery read "ready". Let the original dispatch before recovery checks again.
    proceed.resolve();
    await first;
    return other.claim(...args);
  } };
  const replay = await admitTool({ ...options, journal, runner: runnerLedger(duplicate, claim) }, input, send);
  assert.equal(replay.decision.dispatch_state, "dispatching");
  assert.equal(sent.length, 1);
  assert.equal(replay.decision.decision_id, sent[0].decision_id);
  assert.equal(await runnerLedger(store, claim).spentUsd(), 0.04);
});

for (const state of ["dispatching", "accepted"]) {
  test("replacement requires unsent proof after " + state, async t => {
    const { options, input, sent, send, assessed } = await setup(t);
    const { journal } = options;
    await admitTool(options, input, async c => {
      if (state === "accepted") await journal.ack(await journal.record({ ...request("accepted"), decision_id: c.decision_id }));
    });
    assert.equal((await journal.begin(input, read)).state, state);
    assert.deepEqual(await journal.pending(input), []);
    await assert.rejects(admitTool(options, input, send, assessed[0].decision_id), /unsent proof required/);
    assert.deepEqual([assessed.length, sent.length], [1, 0]);
  });
}

for (const recover of ["replace", "replay"]) {
  test("an interrupted replacement releases older unused generations on " + recover, async t => {
    const { bookToolDecision } = await import("../dist/paid-calls.js");
    const { options, input, store, reclaim, restart, sent, send, cut } = await setup(t, "batch");
    const prior = options.runner.over(undefined);
    await prior.admit({ id: "settled", name: "other", holdUsd: 0.01, basis: "catalog" });
    await prior.settle("settled", 0.01);
    const settled = await options.runner.spentUsd();
    assert.equal(settled, 0.02);

    const { journal } = options;
    const count = recover === "replace" ? 2 : 1;
    let { candidate: successor } = await journal.begin(input, read);
    for (let i = 0; i < count; i++) {
      const decision = { ...response("batch"), decision_id: successor.decision_id };
      await journal.decide(successor, decision);
      await bookToolDecision(options.runner, options.paid, successor, decision);
      for (const proof of await journal.retire(successor, 3, "unused")) await journal.ack(proof);
      // Crash just after begin commits, before either runner hold is released.
      successor = (await journal.begin(input, read, successor.decision_id)).candidate;
    }
    await reclaim();
    const next = await restart();
    if (recover === "replace") {
      await next.cancelAssessment(successor);
      for (const proof of await next.pending(input)) await next.ack(proof);
    }
    const epoch = await reclaim();
    const runner = () => runnerLedger(store, { runId: call.run_id, runner: "runner", epoch }, 0.1);
    assert.equal(await runner().spentUsd(), count === 2 ? 0.1 : 0.06);
    const valid_until = "2026-01-01T00:05:00Z";
    cut.validUntil = valid_until;
    options.host.assessTool = async c => ({ ...assessment("batch_short", c), coverage_status: "pending", valid_until });
    const items = recover === "replay" ? input.items : input.items.map(i => ({ ...i, quote_id: i.quote_id + "-new", valid_until }));
    const fresh = { ...options, journal: await restart(), runner: runner() };
    await admitTool(fresh, { ...input, items, claim_epoch: epoch }, send, recover === "replace" ? successor.decision_id : undefined);
    assert.equal(sent.length, 0);
    assert.equal(await runner().spentUsd(), settled);
  });
}
