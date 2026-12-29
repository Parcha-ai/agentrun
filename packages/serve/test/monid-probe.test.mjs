import assert from "node:assert/strict";
import { test } from "node:test";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { reportedTurns } from "@parcha/agentrun-kernel";
import { monidCaller } from "../dist/runner/monid-run.js";
import { bookedIn } from "../dist/paid-calls.js";
import { usageLinesOf } from "../dist/run-usage.js";
import { toolLedger } from "./support.mjs";

const name = "monid:faux/person/search";
const runId = "probe1";
const cost = { value: 0.025, currency: "USD" };
const receipt = { status: "COMPLETED", runId, cost };

async function probe(t, first, read, { cap = 0.1, status = 200 } = {}) {
  const requests = [], stops = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    requests.push([init.method, path, init.body && JSON.parse(init.body).maxCost]);
    if (init.method === "POST") {
      return Response.json(first, { status });
    }
    return read(requests.length - 1, init.signal);
  });
  const paid = await toolLedger(cap ?? undefined);
  const call = monidCaller({ [name]: { usd: null } }, { MONID_API_KEY: "example" }, "run", () => cap !== null);
  const answer = await bookedIn({ paid, call: "slot", pause: async p => stops.push(p) },
    () => call(name, {}, { callId: "slot" }));
  const records = await paid.records();
  const entries = [{ conversationId: 1, kind: "agentrun.session.key", data: { key: "paid-tools", conversation: 9 } },
    ...reportedTurns(records).map((e, i) => ({ ...e, id: String(i + 2), conversationId: 9 }))];
  const { lines } = usageLinesOf(entries, undefined, undefined, undefined, [], entries, { ended: true });
  assert.deepEqual(requests.filter(([method]) => method === "POST"), [["POST", "/v1/run", 0]]);
  assert.ok(requests.slice(1).every(([method, path]) => method === "GET" && path === "/v1/runs/" + runId));
  assert.equal(records.filter(e => e.kind === "runner.request").length, 1);
  assert.equal(records.filter(e => e.kind === "runner.turn").length, 1);
  return { paid, answer, lines, stops, reads: requests.length - 1 };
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
  const { reads, lines, stops } = await probe(t, {}, () => Response.json(receipt), { status: 503 });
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
