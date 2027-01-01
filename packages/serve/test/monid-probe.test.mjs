import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { monidCaller } from "../dist/runner/monid-run.js";
import { bookedIn } from "../dist/paid-calls.js";
import { usageLinesOf } from "../dist/run-usage.js";
import { paidBookings, toolLedger } from "./support.mjs";

const name = "monid:faux/person/search";
const runId = "probe1";
const cost = { value: 0.025, currency: "USD" };
const receipt = { status: "COMPLETED", runId, cost };

const title = "The price of a call is asked for again when the service answers with an error.";
const input = { limit: 2 };

async function probe(t, first, read, { cap = 0.1, status = 200, posts = [0], signal } = {}) {
  const requests = [], stops = [], bodies = [], logs = [];
  const sending = t.mock.fn(async () => {});
  t.mock.method(console, "error", (...args) => logs.push(args));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    requests.push([init.method, path, init.body && JSON.parse(init.body).maxCost]);
    if (init.method === "POST") {
      bodies.push(JSON.parse(init.body));
      if (typeof first === "function") return first(bodies.length - 1, init.signal);
      return Response.json(first, { status });
    }
    return read(requests.length - bodies.length, init.signal);
  });
  const paid = await toolLedger(cap ?? undefined);
  const call = monidCaller({ [name]: { usd: null } }, { MONID_API_KEY: "example" }, "run", () => cap !== null);
  const answer = await bookedIn({ paid, call: "slot", pause: async p => stops.push(p) },
    () => call(name, input, { callId: "slot", sending, signal }));
  const records = await paid.records();
  const entries = [{ conversationId: 1, kind: "agentrun.session.key", data: { key: "paid-tools", conversation: 9 } },
    ...reportedTurns(records).map((e, i) => ({ ...e, id: String(i + 2), conversationId: 9 }))];
  const { lines } = usageLinesOf(entries, undefined, undefined, undefined, [], entries, { ended: true });
  assert.equal(sending.mock.callCount(), 1);
  assert.deepEqual(requests.slice(0, posts.length), posts.map(max => ["POST", "/v1/run", max]));
  assert.deepEqual(bodies, posts.map(maxCost => ({ provider: "faux", endpoint: "/person/search", input, maxCost })));
  assert.ok(requests.slice(posts.length).every(([method, path]) => method === "GET" && path === "/v1/runs/" + runId));
  const steps = posts.at(-1) > 0 ? 2 : 1;
  assert.equal(records.filter(e => e.kind === "runner.request").length, steps);
  assert.equal(records.filter(e => e.kind === "runner.turn").length, steps);
  return { paid, answer, lines, stops, logs, reads: requests.length - posts.length };
}

for (const [kind, first, status] of [
  ["failed", { runId, status: "FAILED" }, 200],
  ["timed out", { runId, status: "TIMED_OUT" }, 408],
  ["server error", { runId, message: "reply lost" }, 503],
  ["zero estimate executed", { runId, status: "COMPLETED", output: "original" }, 200],
]) test("a capped usage probe reads its missing charge once: " + kind, async t => {
  const { paid, answer, lines, stops, reads } = await probe(t, first, () => Response.json(receipt), { status });
  assert.equal(reads, 1);
  assert.deepEqual(stops, []);
  assert.equal(paid.spentUsd(), 0.025);
  assert.deepEqual(lines.map(l => [l.billable, l.usd]), [[true, 0.025]]);
  if (first.output) assert.equal(answer.output, "original");
  else assert.ok(answer.error, "the charge does not turn a failed request into a successful result");
});

for (const [kind, read] of [
  ["missing", () => Response.json({ runId, status: "FAILED" })],
  ["missing after zero estimate", () => Response.json({ runId, status: "COMPLETED" })],
  ["mismatch", () => Response.json({ ...receipt, runId: "different" })],
  ["in progress", () => Response.json({ ...receipt, status: "RUNNING" })],
  ["wrong currency", () => Response.json({ ...receipt, cost: { ...cost, currency: "EUR" } })],
  ["negative", () => Response.json({ ...receipt, cost: { ...cost, value: -1 } })],
  ["unreadable", () => { throw new Error("offline"); }],
  ["timeout", (_, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))],
]) test("a capped usage probe stops with an unknown charge: " + kind, { timeout: 6000 }, async t => {
  const first = { runId, status: kind === "missing after zero estimate" ? "COMPLETED" : "FAILED" };
  const { reads, lines, stops } = await probe(t, first, read);
  assert.ok(reads > 0 && reads <= 3);
  assert.equal(stops.length, 1);
  assert.equal(stops[0].forGood, true);
  assert.match(stops[0].refuse, /monid may have charged.*cap can't be kept/);
  assert.deepEqual(lines.map(l => [l.absorbed, l.usd]), [["cut_unpriced", null]]);
});

test("a receipt retry reuses one paid step and the cap counts it before the next call", async t => {
  const { paid, stops, reads, lines } = await probe(t, { runId, status: "FAILED" },
    n => Response.json(n === 1 ? { runId, status: "FAILED" } : { runId, status: "FAILED", billing: { reportedCost: cost } }));
  assert.equal(reads, 2);
  assert.deepEqual(stops, []);
  assert.deepEqual(lines.map(l => l.usd), [0.025]);
  for (let replay = 0; replay < 2; replay++) {
    const cap = runCap({ sessions: paid.store, capUsd: () => 0.1, modelOf: () => undefined });
    const recovered = await cap.tools(await paid.store.open(TOOL_SESSION));
    assert.equal(recovered.spentUsd(), 0.025);
    assert.equal((await paid.records()).filter(e => e.kind === "runner.turn").length, 1);
  }
  await assert.rejects(paid.admit({ id: "next", name: "next", holdUsd: 0.08, basis: "quoted" }), /cap/i);
});

test("an uncapped probe keeps the original unknown charge without looking up a receipt", async t => {
  const { reads, lines, stops } = await probe(t, { runId, status: "FAILED" }, () => Response.json(receipt), { cap: null });
  assert.equal(reads, 0);
  assert.deepEqual(stops, []);
  assert.deepEqual(lines.map(l => l.usd), [null]);
});

test("a lost response without a provider ID cannot be looked up by the local run ID", async t => {
  const { reads, lines, stops } = await probe(t, {}, () => Response.json(receipt), { status: 503, posts: [0, 0, 0] });
  assert.equal(reads, 0);
  assert.equal(stops.length, 1);
  assert.deepEqual(lines.map(l => l.usd), [null]);
});

test(title, async t => {
  const { reads, lines, stops, logs } = await probe(t, { message: "private" }, undefined, { status: 504 });
  assert.equal(reads, 0);
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
  assert.deepEqual(logs, [["[runner] monid unknown cost request=estimate status=504 runId=no receipt=not-asked asks=1"]]);
});

function fakeWaits(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
}

test(title, async t => {
  fakeWaits(t);
  const times = [];
  const timeout = t.mock.method(AbortSignal, "timeout");
  const pending = probe(t, () => {
    times.push(Date.now());
    return Response.json({ message: "private" }, { status: 500 });
  }, undefined, { posts: [0, 0, 0] });
  const advance = async () => {
    for (const ms of [999, 1, 2_999, 1]) {
      await nextTurn();
      t.mock.timers.tick(ms);
    }
  };
  const [{ reads, lines, stops, logs }] = await Promise.all([pending, advance()]);
  assert.deepEqual(times, [0, 1_000, 4_000]);
  assert.deepEqual(timeout.mock.calls.map(c => c.arguments[0]), [150_000, 10_000, 10_000]);
  assert.deepEqual(logs, [["[runner] monid unknown cost request=estimate status=500 runId=no receipt=not-asked asks=3"]]);
  assert.equal(reads, 0);
  assert.equal(stops.length, 1);
  assert.deepEqual(lines.map(l => l.usd), [null]);
});

test("a confirmed zero on a terminal receipt is distinct from a missing figure", async t => {
  const { reads, stops, lines } = await probe(t, { runId, status: "FAILED" },
    () => Response.json({ ...receipt, cost: { ...cost, value: 0 } }));
  assert.equal(reads, 1);
  assert.deepEqual(stops, []);
  assert.deepEqual(lines.map(l => l.usd), [0]);
});

const failure = [500, { message: "private" }];
const quote = [400, { errorCode: "MAX_COST_EXCEEDED", message: "Raise maxCost to at least 0.03" }];
const refusal = [403, { message: "private" }];
const lost = () => { throw new TypeError("offline"); };
const sequence = (...answers) => i => {
  const next = answers[i];
  if (typeof next === "function") return next();
  return Response.json(next[1], { status: next[0] });
};

test(title, async t => {
  const { paid, answer, stops, logs } = await probe(t, sequence(failure, quote, [200, receipt]), undefined, { posts: [0, 0, 0.03] });
  assert.equal(answer.status, "COMPLETED");
  assert.deepEqual(stops, []);
  assert.deepEqual(logs, []);
  assert.deepEqual(paidBookings(await paid.records()).map(r => [r.kind, r.heldUsd ?? r.usd]), [
    ["agentrun.tool_started", 0], ["agentrun.tool_started", 0.03], ["agentrun.tool_cost", 0.025],
  ]);
});

for (const value of [0, cost.value]) test(title, async t => {
  const result = { ...receipt, cost: { ...cost, value } };
  const { answer, stops, lines, paid } = await probe(t, sequence(failure, [200, result]), undefined, { posts: [0, 0] });
  assert.equal(answer.status, "COMPLETED");
  assert.deepEqual(lines.map(l => l.usd), [value]);
  assert.equal(paid.spentUsd(), value);
  assert.deepEqual(stops.map(s => s.forGood), value ? [true] : []);
});

for (const [last, status] of [
  [refusal, "4xx"],
  [[403, { cost: { ...cost, value: 0 } }], "4xx"],
  [lost, "none"],
  [[200, { status: "FAILED" }], "2xx"],
]) test(title, async t => {
  const { lines, stops, logs } = await probe(t, sequence(failure, last), undefined, { posts: [0, 0] });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
  assert.deepEqual(logs, [[`[runner] monid unknown cost request=estimate status=${status} runId=no receipt=not-asked asks=2`]]);
});

test(title, async t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const { lines, stops } = await probe(t, () => {
    t.mock.timers.tick(20_001);
    return Response.json({}, { status: 500 });
  });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
});

test(title, async t => {
  const { lines, stops } = await probe(t, lost);
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
});

test(title, async t => {
  const { lines, stops, answer } = await probe(t, sequence(refusal));
  assert.equal(answer.status, 403);
  assert.deepEqual(lines, []);
  assert.deepEqual(stops, []);
});

test(title, async t => {
  const { lines, stops } = await probe(t, sequence(failure), undefined, { cap: null });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops, []);
});

test(title, async t => {
  fakeWaits(t);
  const controller = new AbortController();
  const { lines, stops } = await probe(t, () => {
    setImmediate(() => controller.abort());
    return Response.json({}, { status: 500 });
  }, undefined, { signal: controller.signal });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.ok(controller.signal.aborted);
  assert.deepEqual(stops, []);
});

test(title, async t => {
  const { lines, stops } = await probe(t, sequence(quote, failure), undefined, { posts: [0, 0.03] });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops, []);
});

test(title, async t => {
  const { logs } = await probe(t, sequence(quote, failure), undefined, { posts: [0, 0.03] });
  assert.deepEqual(logs, [["[runner] monid unknown cost request=call status=500 runId=no receipt=not-asked asks=1"]]);
});

for (const body of [{ status: "RUNNING" }, { cost }, { billing: { reportedCost: cost } }]) test(title, async t => {
  const { lines } = await probe(t, body, undefined, { status: 500 });
  assert.deepEqual(lines.map(l => l.usd), [body.status ? null : cost.value]);
});

for (const [status, kind] of [["RUNNING", "not-ended"], ["FAILED", "ended-without-cost"]]) test(title, async t => {
  const { logs } = await probe(t, { runId }, () => Response.json({ runId, status }), { status: 500 });
  assert.deepEqual(logs, [[`[runner] monid unknown cost request=estimate status=500 runId=yes receipt=${kind} asks=1`]]);
});

test(title, async t => {
  fakeWaits(t);
  let stopped = false;
  const { lines, stops } = await probe(t, () => {
    setImmediate(() => { if (!stopped) t.mock.timers.tick(21_000); });
    return Response.json({}, { status: 500 });
  });
  stopped = true;
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
});

test(title, async t => {
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, "timeout", ms => ms === 10_000 ? AbortSignal.abort() : timeout(ms));
  const { lines, stops } = await probe(t, (i, signal) => {
    signal.throwIfAborted();
    return Response.json({}, { status: 500 });
  }, undefined, { posts: [0, 0] });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
});

test(title, async t => {
  const { lines, stops, logs } = await probe(t, sequence(failure, [408, { runId }]), () => Response.json(receipt), { posts: [0, 0] });
  assert.deepEqual(lines.map(l => l.usd), [null]);
  assert.deepEqual(stops.map(s => s.forGood), [true]);
  assert.deepEqual(logs, [["[runner] monid unknown cost request=estimate status=4xx runId=yes receipt=not-asked asks=2"]]);
});
