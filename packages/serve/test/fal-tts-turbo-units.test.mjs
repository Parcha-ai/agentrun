// fal bills ElevenLabs Turbo v2.5 text to speech (fal-ai/elevenlabs/tts/turbo-v2.5) per 1000 characters and states the
// units it billed as a fraction of them (34 characters: 0.034). A job charged at its quote is held and charged in whole
// thousands, so a 34-character job is charged $0.05 at $0.05 per 1000 characters. When a completed result states a
// positive fraction of the units its input was quoted at, and the job was charged at $0.05 per 1000 characters on that
// endpoint and unit, the charge is lowered once to those units at that rate: 0.034 × $0.05 = $0.0017. Anything else
// keeps the charge as it is: no units, 0, a malformed figure, more units than quoted, another rate, another model or
// unit, or a result that is not a 200. A replay, a later collect or a reclaimed claim takes no second report.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING, FAL_PRICING_PATH, falJob } from "../dist/fal-gateway.js";
import { falMeter, fractionalFalCost } from "../dist/fal-price.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { usageLinesOf, withoutModelKeyed } from "../dist/run-usage.js";
import { bookedSpend, costWordsOf } from "../dist/runner/metrics.js";

const TURBO = "fal-ai/elevenlabs/tts/turbo-v2.5";
const MULTILINGUAL = "fal-ai/elevenlabs/tts/multilingual-v2";
const FLUX = "fal-ai/flux/schnell";
const KEY = "sk-run-key-turbo";
const REQ = "5c2d3e4f-6a7b-4c8d-9e0f-1a2b3c4d5e6f";
const CLIP = "Hello from a short speech example."; // 34 characters
const PER_1000 = "1000 characters";
let bases = 0;
const baseOf = () => `https://gw-turbo-${(bases += 1)}.example`;
const micros = (usd) => Math.round(usd * 1e6);
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && micros(actual) === micros(expected), `${what}: ${actual}, not ${expected}`);
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const priceOf = (model, unit_price, unit) => json({ prices: [{ endpoint_id: model, unit_price, unit, currency: "USD" }], next_cursor: null, has_more: false });
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-turbo-")));
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const units = (said) => (said === undefined ? {} : { "x-fal-billable-units": said });
const appOf = (model) => model.split("/").slice(0, 2).join("/");
/** The counted lines (fal_fractional_units_kept) logged while a test runs, without their timestamps. */
const keptLines = (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => { if (String(line).includes("fal_fractional_units_kept")) lines.push(String(line).replace(/^at=\S+ /, "")); });
  return lines;
};

/** A job of `model` on `route` against a faux fal, on a run's real ledger. `billed`: the units its result states (none: no
 *  header). `cost`: the charge the gateway states for the submit. `operator`: an operator's flat price for the model.
 *  `rate`/`unit`: fal's price for it. `step`: a code-mode receipt step (the submit answers pending, collected later). */
async function falRun({ model = TURBO, route = "gateway", text = CLIP, input = { text }, billed, resultStatus = 200, rate = 0.05, unit = PER_1000, cost = route === "gateway" ? "0.05" : undefined, operator, step, store = memorySessionStore(), capUsd = 10 } = {}) {
  const base = baseOf();
  const submit = route === "gateway" ? `${base}/fal-submit` : base;
  const results = `${route === "gateway" ? `${base}/fal-requests` : base}/${appOf(model)}/requests/${REQ}`;
  const pricing = `${route === "gateway" ? `${base}${FAL_PRICING_PATH}` : FAL_PRICING}?endpoint_id=${encodeURIComponent(model)}`;
  const output = model === FLUX ? { images: [] } : { audio: { url: "https://v3.fal.media/files/x/out.mp3", content_type: "audio/mpeg" } };
  const routes = {
    // `rate` null: fal's price never answers (a read made of it runs out its time).
    [`GET ${pricing}`]: rate === null ? (init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason))) : priceOf(model, rate, unit),
    [`POST ${submit}/${model}${step === undefined ? "" : `?media_step=${step}`}`]: json({ request_id: REQ }, 200, cost === undefined ? {} : { [FAL_COST_HEADER]: cost }),
    [`GET ${results}/status`]: json({ status: "COMPLETED" }),
    [`GET ${results}`]: json(resultStatus === 200 || resultStatus === 202 ? output : { detail: "the model failed" }, resultStatus, units(billed)),
  };
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ method: init.method ?? "GET", url: String(url) });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer(init) : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const guard = { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response("not here", { status: 404 }) };
  const open = async () => runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const paid = await open();
  const deps = { base, key: () => KEY, wait: async () => {}, fetch, guard, work: work(), models: [model], lengths: NO_DEFAULT, estimate: false, ...(route === "direct" ? { route } : {}), ...(operator === undefined ? {} : { prices: { prices: new Map([[model, operator]]) } }) };
  // Code mode submits with its step alone and collects on a later wake by request id, at no wait (runner/media-job.ts).
  const submitDeps = step === undefined ? deps : { ...deps, submitOnly: { step } };
  const collectDeps = step === undefined ? deps : { ...deps, receiptStep: step, deadlineMs: 0 };
  const answer = await bookedIn({ call: `call-${model}`, paid }, () => falJob({ model, input }, submitDeps));
  /** Collects the job again by its id (`again`: the units its result states now), on `on` (a reclaimed claim's ledger). */
  const collect = async (again, on = paid) => {
    routes[`GET ${results}`] = json(output, 200, units(again));
    return bookedIn({ call: "collect", paid: on }, () => falJob({ model, request_id: REQ }, collectDeps));
  };
  const charges = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
  /** fal's listed price from now on (a price that moved after the submit). */
  const reprice = (to) => { routes[`GET ${pricing}`] = priceOf(model, to, unit); };
  return { answer, paid, open, collect, charges, reprice, store, calls };
}

/** What feeds the bill for a run whose paid steps are in `store`: the run's cost (`usd`), its fal lines on the model key,
 *  and `tools_usd`, the paid tools billed apart from the key's spend (on_model_key lines left out: the key's gateway
 *  bills those, metered on its own side). */
async function billOf(store) {
  const rows = (await store.read(TOOL_SESSION)).map((r, at) => ({ id: String(at + 10), conversationId: 9, kind: r.kind, data: r.data }));
  const key = { id: "1", conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 9 } };
  const all = await journalEntries({
    scanConversations: async () => ({ items: [{ id: 1 }, { id: 9 }] }),
    scanEntries: async ({ conversationId }) => ({ items: conversationId === 1 ? [key] : rows }),
  });
  const { lines, total } = usageLinesOf(all, { model: { provider: "agent-model", modelId: "gpt-5-mini" } });
  return { usd: total.usd, keyed: lines.filter((line) => line.on_model_key).map((line) => line.usd), toolsUsd: costWordsOf([bookedSpend(withoutModelKeyed(all), "paid")]).usd };
}

// Rows that lower the charge.

for (const route of ["gateway", "direct"]) {
  test(`${route}: a 34-character job charged $0.05 and billed 0.034 units is booked at $0.0017, once`, async () => {
    const { answer, paid, charges } = await falRun({ route, billed: "0.034" });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    near(answer.usd, 0.0017, "the answer's charge");
    near(paid.spentUsd(), 0.0017, "the run's spend");
    assert.equal((await charges()).length, 1, "one report");
  });

  test(`${route}: a replay, a later collect or a reclaimed claim takes no second report, up or down`, async () => {
    const { paid, open, collect, charges, calls } = await falRun({ route, billed: "0.034" });
    for (const again of ["0.02", undefined, "0", "0.9", "0.034", "1"]) {
      const later = await collect(again);
      assert.equal(later.ok, true, JSON.stringify(later));
      near(paid.spentUsd(), 0.0017, `a later collect stating ${again ?? "no"} units`);
    }
    const reclaimed = await open();
    near(reclaimed.spentUsd(), 0.0017, "a reclaim reads the lowered charge");
    await collect("0.01", reclaimed);
    near(reclaimed.spentUsd(), 0.0017, "a reclaimed claim's collect");
    assert.equal((await charges()).length, 1);
    assert.equal(calls.filter((c) => c.method === "POST").length, 1, "sent once");
  });
}

test("gateway: the run's own view lowers its on_model_key line to $0.0017 and cost.tools_usd stays 0 (the key's meter bills it), the same after a replay", async () => {
  const lowered = await falRun({ billed: "0.034" });
  const kept = await falRun();
  const [before, after] = [await billOf(kept.store), await billOf(lowered.store)];
  assert.deepEqual([before.keyed, after.keyed], [[0.05], [0.0017]]);
  assert.deepEqual([before.toolsUsd, after.toolsUsd], [0, 0], "nothing taken off what bills the job on this side");
  assert.equal(micros(before.usd) - micros(after.usd), micros(0.0483), "cost.usd: one $0.0483 correction");
  await lowered.collect("0.034");
  await lowered.collect("0.01", await lowered.open());
  assert.deepEqual(await billOf(lowered.store), after, "identical after a replay");
});

test("direct: off the model key, one tools line corrected to $0.0017 ($0.0034 at ×2), the same after a replay", async () => {
  const lowered = await falRun({ route: "direct", billed: "0.034" });
  const after = await billOf(lowered.store);
  assert.deepEqual(after.keyed, [], "no line on a model key");
  near(after.toolsUsd, 0.0017, "cost.tools_usd, which bills the job");
  near(after.toolsUsd * 2, 0.0034, "at ×2");
  await lowered.collect("0.034");
  assert.deepEqual(await billOf(lowered.store), after, "identical after a replay");
});

test("a 5,000-character job charged $0.25 and billed 4.999 units is lowered to $0.24995, never raised", async () => {
  const { paid } = await falRun({ route: "direct", text: "a".repeat(5000), billed: "4.999" });
  near(paid.spentUsd(), 0.24995, "4.999 × ($0.25 / 5)");
});

test("an image job beside it: $0.003 + $0.0017 = $0.0047, $0.0094 at ×2", async () => {
  const store = memorySessionStore();
  await falRun({ model: FLUX, route: "direct", input: { prompt: "a lighthouse", image_size: "square_hd", num_images: 1 }, rate: 0.003, unit: "megapixels", billed: "1", store });
  await falRun({ route: "direct", billed: "0.034", store });
  const bill = await billOf(store);
  near(bill.toolsUsd, 0.0047, "the two tools lines");
  near(bill.toolsUsd * 2, 0.0094, "at ×2");
});

test("an operator's flat $0.05 hold, 1,001 characters charged $0.10, billed 1.001: no quote read at its submit is evidence, so it keeps $0.10 and counts one line", async (t) => {
  const lines = keptLines(t);
  const { answer, paid, charges, calls } = await falRun({ text: "a".repeat(1001), operator: 0.05, cost: "0.10", billed: "1.001" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  near(paid.spentUsd(), 0.1, "the charge: a price read at its collect never establishes the rate it was charged at");
  assert.equal((await charges()).length, 0, "no report");
  const reads = calls.flatMap((call, at) => (call.url.includes("endpoint_id=") ? [at] : []));
  const submitted = calls.findIndex((call) => call.method === "POST");
  assert.equal(reads.length, 1, "one price read");
  assert.ok(reads.every((at) => at < submitted), "fal's price is read before admission alone, none for its fraction");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=unknown route=gateway endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=no_evidence"]);
});

test("an operator's flat $0.05 whose quote is read before admission, billed 0.034: that read is no listed-rate evidence on its receipt, so it keeps $0.05 and counts one line", async (t) => {
  const lines = keptLines(t);
  const { answer, paid, charges, calls } = await falRun({ operator: 0.05, cost: "0.05", billed: "0.034" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(calls.filter((call) => call.url.includes("endpoint_id=")).length, 1, "the quote read before admission");
  near(paid.spentUsd(), 0.05, "the charge");
  assert.equal((await charges()).length, 0, "no report");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=unknown route=gateway endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=no_evidence"]);
});

test("an operator's flat $0.05 with no quote read at the submit (the read timed out), billed 0.034: no runner amend, its keyed line kept and tools_usd 0", async () => {
  const { paid, charges, store } = await falRun({ operator: 0.05, rate: null, cost: "0.05", billed: "0.034" });
  near(paid.spentUsd(), 0.05, "the charge");
  assert.equal((await charges()).length, 0, "no report");
  const bill = await billOf(store);
  assert.deepEqual([bill.keyed, bill.toolsUsd], [[0.05], 0], "the key's meter carries the one correction");
});

test("code mode: a parked job collected on its wake is lowered once to $0.0017", async () => {
  const { answer, paid, collect, charges } = await falRun({ step: createHash("sha256").update("run-1 1").digest("hex") });
  assert.equal(answer.pending, true, JSON.stringify(answer));
  near(paid.spentUsd(), 0.05, "charged at its quote while parked");
  const woke = await collect("0.034");
  assert.equal(woke.ok, true, JSON.stringify(woke));
  near(paid.spentUsd(), 0.0017, "lowered on the wake");
  await collect("0.034");
  near(paid.spentUsd(), 0.0017, "a second wake takes no second report");
  assert.equal((await charges()).length, 1);
});

test("code mode: a receipt parked across a restart, its evidence read back as stored, is lowered once to $0.0017 on its wake", async () => {
  const { answer, store, collect } = await falRun({ step: createHash("sha256").update("run-1 1").digest("hex") });
  assert.equal(answer.pending, true, JSON.stringify(answer));
  const restarted = memorySessionStore();
  await (await restarted.open(TOOL_SESSION)).append(JSON.parse(JSON.stringify(await store.read(TOOL_SESSION))));
  const paid = await runCap({ sessions: restarted, capUsd: () => 10, modelOf: () => undefined }).tools(await restarted.open(TOOL_SESSION));
  near(paid.spentUsd(), 0.05, "charged at its quote while parked");
  await collect("0.034", paid);
  near(paid.spentUsd(), 0.0017, "lowered on the wake, by the evidence its submit wrote");
  await collect("0.034", paid);
  near(paid.spentUsd(), 0.0017, "once");
});

test("code mode: a receipt parked across the deploy, with no listed rate in it, keeps $0.05 on its wake, and the run's own view bills nothing on this side", async (t) => {
  const lines = keptLines(t);
  const { answer, store, collect } = await falRun({ step: createHash("sha256").update("run-1 1").digest("hex") });
  assert.equal(answer.pending, true, JSON.stringify(answer));
  // The rows as a submit that kept no listed rate wrote them: the same records, read back as stored, those fields left out.
  const unlisted = (data) => JSON.parse(JSON.stringify(data, (field, value) => (["listedUsd", "listedUnit", "quotedUnits"].includes(field) ? undefined : value)));
  const parked = memorySessionStore();
  await (await parked.open(TOOL_SESSION)).append((await store.read(TOOL_SESSION)).map((record) => ({ ...record, data: unlisted(record.data) })));
  const paid = await runCap({ sessions: parked, capUsd: () => 10, modelOf: () => undefined }).tools(await parked.open(TOOL_SESSION));
  near(paid.spentUsd(), 0.05, "charged at its quote while parked");
  const woke = await collect("0.034", paid);
  assert.equal(woke.ok, true, JSON.stringify(woke));
  near(paid.spentUsd(), 0.05, "the charge, with no listed rate to match");
  assert.equal((await parked.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge").length, 0, "no report");
  const bill = await billOf(parked);
  assert.deepEqual([bill.keyed, bill.toolsUsd], [[0.05], 0], "its on_model_key line kept, tools_usd 0: the key's meter carries the one correction");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=unknown route=gateway endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=no_evidence"], "one counted line");
});

test("controls: a stale price, $0.0500001 listed at the submit and $0.05 by the wake, keeps the same rounded $0.05 charge", async (t) => {
  const lines = keptLines(t);
  const { answer, paid, collect, charges, reprice } = await falRun({ rate: 0.0500001, step: createHash("sha256").update("run-1 1").digest("hex") });
  assert.equal(answer.pending, true, JSON.stringify(answer));
  near(paid.spentUsd(), 0.05, "charged at its quote while parked");
  reprice(0.05);
  const woke = await collect("0.034");
  assert.equal(woke.ok, true, JSON.stringify(woke));
  near(paid.spentUsd(), 0.05, "the charge, judged by the price at its submit");
  assert.equal((await charges()).length, 0, "no report");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=unknown route=gateway endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=pin_mismatch"], "one counted line");
});

test("the MCP route books a completed job at the 0.034 units fal billed: $0.0017", async () => {
  const ask = async (tool, args) => (assert.equal(tool, "get_pricing"), { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: PER_1000, unit_price: 0.05, currency: "USD" }] } });
  const quote = await falMeter().quote("run_model", { endpoint_id: TURBO, input: { text: CLIP } }, ask, new AbortController().signal);
  near(quote.holdUsd, 0.05, "held at one whole thousand");
  const reply = (billable_units) => ({ structuredContent: { status: "completed", request_id: REQ, submission_replayed: false, endpoint_id: TURBO, ...(billable_units === undefined ? {} : { billable_units }), result: { audio: { url: "https://v3.fal.media/files/x/out.mp3" } } } });
  near(quote.chargeOf(reply(0.034)), 0.0017, "booked at the units fal billed");
  for (const kept of [undefined, 0, -0.034, 1.2, "0.034", Number.NaN]) near(quote.chargeOf(reply(kept)), 0.05, `billable_units ${String(kept)}: the charge`);
});

test("float noise in the rate: 3,000 characters charged $0.15 on 3 quoted units (0.15 / 3 is not 0.05 in floating point), billed 2.5: $0.125", async () => {
  const { paid, charges } = await falRun({ text: "a".repeat(3000), cost: "0.15", billed: "2.5" });
  near(paid.spentUsd(), 0.125, "the rate matches in micro-dollars: 150000 = 3 × 50000");
  assert.equal((await charges()).length, 1);
});

// Controls: each keeps the charge.

test("controls: fal's listed rate $0.0500001 per 1000 characters keeps the charge, though 1 unit at it rounds to the same $0.05", async (t) => {
  const lines = keptLines(t);
  for (const route of ["gateway", "direct"]) {
    const { paid, charges } = await falRun({ route, rate: 0.0500001, billed: "0.034" });
    near(paid.spentUsd(), 0.05, `${route}: the charge`);
    assert.equal((await charges()).length, 0, `${route}: no report`);
  }
  const { paid, charges } = await falRun({ text: "a".repeat(1001), operator: 0.05, rate: 0.0500001, cost: "0.10", billed: "1.001" });
  near(paid.spentUsd(), 0.1, "operator's flat price, 2 quoted units: the charge");
  assert.equal((await charges()).length, 0, "operator's flat price: no report");
  assert.deepEqual(lines, ["event=fal_fractional_units_kept run=unknown route=gateway endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=pin_mismatch", "event=fal_fractional_units_kept run=unknown route=direct endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=pin_mismatch", "event=fal_fractional_units_kept run=unknown route=gateway endpoint=fal-ai/elevenlabs/tts/turbo-v2.5 reason=no_evidence"], "one counted line each, the operator's for want of evidence");
  const ask = async () => ({ structuredContent: { prices: [{ endpoint_id: TURBO, unit_price: 0.0500001, unit: PER_1000, currency: "USD" }] } });
  const quote = await falMeter().quote("run_model", { endpoint_id: TURBO, input: { text: CLIP } }, ask, new AbortController().signal);
  near(quote.holdUsd, 0.05, "MCP: held at $0.05");
  near(quote.chargeOf({ structuredContent: { status: "completed", request_id: REQ, submission_replayed: false, endpoint_id: TURBO, billable_units: 0.034, result: { audio: { url: "https://v3.fal.media/files/x/out.mp3" } } } }), 0.05, "MCP: the charge");
});

test("controls: fal's listed rate $0.050001 per 1000 characters, off in the total, keeps the charge", async () => {
  for (const route of ["gateway", "direct"]) {
    const { paid, charges } = await falRun({ route, rate: 0.050001, cost: route === "gateway" ? "0.050001" : undefined, billed: "0.034" });
    near(paid.spentUsd(), 0.050001, `${route}: the charge`);
    assert.equal((await charges()).length, 0, `${route}: no report`);
  }
});

test("controls: a charge a micro-dollar off the $0.05 per 1000 characters rate, or not a whole micro-dollar, keeps the charge", async () => {
  for (const cost of ["0.050001", "0.049999", "0.0500004"]) {
    const { paid, charges } = await falRun({ cost, billed: "0.034" });
    near(paid.spentUsd(), Number(cost), `charged ${cost} on 1 quoted unit`);
    assert.equal((await charges()).length, 0, `charged ${cost}: no report`);
  }
});

test("controls: no units, 0, malformed figures, more units than quoted or a 5,000-character job keep the charge", async () => {
  for (const said of [undefined, "0", "0.000", "abc", "-0.034", "+0.034", "1e-2", ".034", "0.034.1", "0,034", "1.2", "1"]) {
    const { paid, charges } = await falRun({ route: "direct", billed: said });
    near(paid.spentUsd(), 0.05, `${said ?? "no"} units`);
    assert.equal((await charges()).length, 0, `${said ?? "no"} units: no report`);
  }
  for (const said of ["5", "5.2"]) {
    const { paid } = await falRun({ route: "direct", text: "a".repeat(5000), billed: said });
    near(paid.spentUsd(), 0.25, `5,000 characters billed ${said}: never above $0.25`);
  }
});

test("controls: another per-1000-character model, the same model at another rate, or another unit keep the charge", async () => {
  const other = await falRun({ model: MULTILINGUAL, route: "direct", rate: 0.1, billed: "0.034" });
  near(other.paid.spentUsd(), 0.1, "multilingual v2 billed 0.034: its whole-unit rule");
  const rated = await falRun({ route: "direct", rate: 0.06, billed: "0.034" });
  near(rated.paid.spentUsd(), 0.06, "turbo at $0.06 per 1000 characters: not the pinned rate");
  const gateway = await falRun({ rate: 0.06, cost: "0.06", billed: "0.034" });
  near(gateway.paid.spentUsd(), 0.06, "the same on the gateway");
  const unit = await falRun({ rate: 0.05, unit: "characters", cost: "0.05", billed: "0.034" });
  near(unit.paid.spentUsd(), 0.05, "another unit: the gateway's charge");
  for (const r of [other, rated, gateway, unit]) assert.equal((await r.charges()).length, 0);
});

test("controls: a failed or non-200 result stating units keeps the charge", async () => {
  for (const resultStatus of [202, 500]) {
    const { paid, charges } = await falRun({ route: "direct", billed: "0.034", resultStatus });
    near(paid.spentUsd(), 0.05, `a ${resultStatus} result`);
    assert.equal((await charges()).length, 0);
  }
});

test("a receipt's listed rate is fal's price as read, never the rate a job is held at", async () => {
  const askAt = (unit, unit_price) => async (_tool, args) => ({ structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price, currency: "USD" }] } });
  const turbo = await falMeter().quote("run_model", { endpoint_id: TURBO, input: { text: CLIP } }, askAt(PER_1000, 0.05), new AbortController().signal);
  assert.deepEqual([turbo.listedUsd, turbo.listedUnit, turbo.units], [0.05, PER_1000, 1], "turbo: read at $0.05 per 1000 characters, 1 unit");
  // A tiered model is held at its settings' rate (2×, 3×, 4× the price read): its listed rate stays the price read.
  for (const [speed, held] of [["TURBO", 0.3], ["BALANCED", 0.45], ["QUALITY", 0.6]]) {
    const quote = await falMeter().quote("run_model", { endpoint_id: "fal-ai/ideogram/character", input: { prompt: "a fox", reference_image_urls: ["https://v3.fal.media/files/x/a.png"], rendering_speed: speed, num_images: 1 } }, askAt("images", 0.15), new AbortController().signal);
    near(quote.holdUsd, held, `${speed}: held at its settings' rate`);
    assert.equal(quote.listedUsd, 0.15, `${speed}: listed at the price read`);
  }
});

test("controls: another model listed at exactly $0.05 per 1000 characters, or turbo's evidence in another unit, keeps the charge", async (t) => {
  const lines = keptLines(t);
  const other = await falRun({ model: MULTILINGUAL, rate: 0.05, cost: "0.05", billed: "0.034" });
  near(other.paid.spentUsd(), 0.05, "multilingual-v2 at turbo's exact rate and charge: the charge");
  assert.equal((await other.charges()).length, 0, "no report");
  assert.deepEqual(lines, [], "another model's fraction is not this rule's: nothing counted");
  const evidence = { listedUsd: 0.05, listedUnit: PER_1000, quotedUnits: 1 };
  assert.deepEqual(fractionalFalCost(TURBO, "0.034", 0.05, evidence), { usd: 0.0017 }, "the pinned case");
  assert.equal(fractionalFalCost(MULTILINGUAL, "0.034", 0.05, evidence), undefined, "another model, every other pin held");
  assert.deepEqual(fractionalFalCost(TURBO, "0.034", 0.05, { ...evidence, listedUnit: "characters" }), { kept: "unit" }, "another unit, every other pin held");
  assert.deepEqual(fractionalFalCost(TURBO, "0.034", 0.05, { ...evidence, listedUnit: "1000 Characters" }), { kept: "unit" }, "the unit exactly as fal writes it");
  assert.deepEqual(fractionalFalCost(TURBO, "0.034", 0.05, { ...evidence, quotedUnits: 1.5 }), { kept: "pin_mismatch" }, "quoted units not whole");
  assert.deepEqual(fractionalFalCost(TURBO, "0.034", 0.05, undefined), { kept: "no_evidence" });
});
