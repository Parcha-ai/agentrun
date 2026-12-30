// A fal job that failed for good is booked at what the model gateway says it costs now (FAL_COSTS_NOW_HEADER), once and
// never above its charge. The result read names the answers this server would read again, so the gateway says it of a
// final failure alone. A finished job is booked as it was, whatever its receipt.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_COSTS_NOW_HEADER, FAL_PRICING, FAL_PRICING_PATH, FAL_READS_AGAIN, FAL_READS_AGAIN_HEADER, falJob } from "../dist/fal-gateway.js";
import { receiptProjection } from "../dist/run-usage.js";

const MODEL = "fal-ai/flux/schnell";
const APP = "fal-ai/flux";
const INPUT = { prompt: "a lighthouse at dusk", image_size: { width: 1000, height: 1000 }, num_images: 4 };
const CHARGE = 0.012;
const ids = ["7d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a", "7d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4b"];
let bases = 0;
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const PRICE = { prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false };

/** A run's real ledger and a faux fal. `status` and `said`: how each result read answers, and what it says the job costs
 *  now (null: nothing). `quoted: false`: fal's price does not read, so the gateway's stated charge has no units beside it. */
async function falRun({ route = "gateway", status = 422, said = "0", quoted = true, operator, capUsd = 10, refuse } = {}) {
  const base = `https://gw-failed-${(bases += 1)}.example`;
  const direct = route === "direct";
  const requests = `${direct ? base : `${base}/fal-requests`}/${APP}/requests`;
  const now = { status, said };
  const calls = [];
  let made = 0;
  const fetch = async (url, init = {}) => {
    const at = String(url);
    calls.push({ method: init.method ?? "GET", url: at, headers: new Headers(init.headers) });
    if (at.startsWith(direct ? FAL_PRICING : `${base}${FAL_PRICING_PATH}`)) return quoted ? json(PRICE) : json({ error: { message: "upstream down" } }, 500);
    if (init.method === "POST") return json({ request_id: ids[made++] }, 200, direct ? {} : { [FAL_COST_HEADER]: String(CHARGE) });
    if (at.endsWith("/status")) return json({ status: "COMPLETED" });
    if (at.startsWith(requests)) return json(now.status === 200 ? { images: [] } : { detail: "the input was refused" }, now.status, now.said === null ? {} : { [FAL_COSTS_NOW_HEADER]: now.said });
    return json({ detail: "no such route" }, 404);
  };
  const store = memorySessionStore();
  const open = async () => runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const ledger = await open();
  const paid = refuse ? { ...ledger, amend: async () => { throw new Error(refuse); } } : ledger;
  const logs = [];
  const deps = { base, key: () => "sk-run-key-failed", wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-failed-"))), models: [MODEL], lengths: NO_DEFAULT, estimate: false, log: (line) => logs.push(line), ...(direct ? { route } : {}), ...(operator === undefined ? {} : { prices: { prices: new Map([[MODEL, operator]]) } }) };
  const job = (call, on = paid) => bookedIn({ call, paid: on }, () => falJob({ model: MODEL, input: INPUT }, deps));
  const collect = (on = paid) => bookedIn({ call: "collect", paid: on }, () => falJob({ model: MODEL, request_id: ids[0] }, deps));
  const records = async (kind) => (await store.read(TOOL_SESSION)).filter((r) => r.kind === kind);
  return { answer: await job("call-1"), job, collect, now, paid, open, calls, logs, store, records, requests };
}

const PRICED = [["priced by its units", {}], ["charged with no units read", { quoted: false }], ["at an operator's flat price", { operator: 0.02 }]];

for (const [what, options] of PRICED) {
  test(`a job ${what} that fails for good is booked at what it costs now, once`, async () => {
    const run = await falRun(options);
    assert.equal(run.answer.ok, false);
    assert.match(run.answer.error, /422/);
    near(run.paid.spentUsd(), 0, "nothing is counted for it");
    await run.collect();
    const reclaimed = await run.open();
    near(reclaimed.spentUsd(), 0, "a later claim reads it so");
    await run.collect(reclaimed);
    near(reclaimed.spentUsd(), 0, "read again");
    assert.equal((await run.records("runner.charge")).length, 1, "one report");
  });

  test(`a job ${what} that finishes keeps its charge, whatever its answer says it costs now`, async () => {
    for (const said of [null, "0"]) {
      const run = await falRun({ ...options, status: 200, said });
      assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
      near(run.answer.usd, CHARGE, "the answer's charge");
      await run.collect();
      near(run.paid.spentUsd(), CHARGE, "the run's spend");
      assert.equal((await run.records("runner.charge")).length, 0, "no report");
    }
  });
}

for (const [said, booked] of [["0.004", 0.004], ["0.012", CHARGE], ["5", CHARGE], [null, CHARGE], ["", CHARGE], ["-1", CHARGE], ["0x0", CHARGE], ["free", CHARGE]]) {
  test(`a failed job whose answer says ${JSON.stringify(said)} is booked at ${booked}`, async () => {
    const run = await falRun({ said });
    assert.equal(run.answer.ok, false);
    near(run.paid.spentUsd(), booked, "the run's spend");
  });
}

test("a failure this server would read again leaves the booking, by the same list it sends the gateway", async () => {
  const listed = (status) => FAL_READS_AGAIN.split(", ").some((part) => {
    const [from, to = from] = part.split("-").map(Number);
    return status >= from && status <= to;
  });
  for (const status of [400, 401, 404, 408, 409, 422, 429, 499, 500, 502, 503, 504, 599]) {
    const run = await falRun({ status });
    assert.equal(run.answer.ok, false, String(status));
    near(run.paid.spentUsd(), listed(status) ? CHARGE : 0, `after a ${status}`);
  }
});

test("a result read again after a passing failure is the job's result, at its charge", async () => {
  const run = await falRun({ status: 503 });
  run.now.status = 200;
  assert.equal((await run.collect()).ok, true);
  near(run.paid.spentUsd(), CHARGE, "the run's spend");
});

test("only a result read names what is read again, and only to the model gateway", async () => {
  const run = await falRun();
  for (const call of run.calls) {
    const result = call.method === "GET" && call.url === `${run.requests}/${ids[0]}`;
    assert.equal(call.headers.get(FAL_READS_AGAIN_HEADER), result ? FAL_READS_AGAIN : null, `${call.method} ${call.url}`);
  }
  const direct = await falRun({ route: "direct" });
  assert.equal(direct.answer.ok, false);
  assert.ok(direct.calls.every((call) => !call.headers.has(FAL_READS_AGAIN_HEADER)), "fal's own queue is told nothing");
  assert.equal((await direct.records("runner.charge")).length, 0, "and what it says of a cost is not read");
});

test("a run held at its cap by a job that failed has the room for the next one", async () => {
  const kept = await falRun({ said: null, capUsd: 0.02 });
  await Promise.resolve(kept.job("call-2")).catch(() => {});
  assert.equal(kept.calls.filter((c) => c.method === "POST").length, 1, "no room while the job counts in full");
  const run = await falRun({ capUsd: 0.02 });
  await run.job("call-2");
  assert.equal(run.calls.filter((c) => c.method === "POST").length, 2, "the second job is sent");
});

test("a run refused for room after a failed job is asked for what it needs beside the lowered sum, on a later claim too", async () => {
  const asked = async (paid) => {
    const error = await paid.admit({ id: "next", name: "next", holdUsd: 1, basis: "estimate" }).then(() => assert.fail("admitted"), (refused) => refused);
    assert.equal(error.code, "spend_cap_reached");
    return error.figures;
  };
  for (const [said, spent, least] of [[null, CHARGE, 1.02], ["0", 0, 1]]) {
    const run = await falRun({ said, capUsd: 0.02 });
    for (const paid of [run.paid, await run.open()]) {
      const figures = await asked(paid);
      near(figures.spentUsd, spent, "spent so far");
      near(figures.leastCapUsd, least, "the least cap that sends the next step");
    }
  }
});

test("a booking that can't be lowered stays, and the answer is still the failure", async () => {
  const run = await falRun({ refuse: "the ledger is away" });
  assert.equal(run.answer.ok, false);
  assert.match(run.answer.error, /422/);
  near(run.paid.spentUsd(), CHARGE, "the run's spend");
  assert.ok(run.logs.some((line) => line.includes("the ledger is away")), run.logs.join("\n"));
});

test("without the ledger's reports, a charge that only a failure lowers is shown as booked, beside one that waits on them", async () => {
  const run = await falRun({ quoted: false, status: 200 });
  const [turn] = await run.records("runner.turn");
  const { key, ...receipt } = turn.data.awaitingCharge;
  assert.deepEqual(receipt, { ceilingUsd: CHARGE, failedOnly: true });
  const entries = [
    { conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 2 } },
    { conversationId: 2, kind: "runner.turn", data: { turn: 1, usd: CHARGE, awaitingCharge: { key, ...receipt } } },
    { conversationId: 2, kind: "runner.turn", data: { turn: 2, usd: 2.6, awaitingCharge: { key: "priced", ceilingUsd: 2.6 } } },
  ];
  assert.deepEqual(receiptProjection(entries)(null).slice(1).map((entry) => entry.data.usd), [CHARGE, null]);
});
