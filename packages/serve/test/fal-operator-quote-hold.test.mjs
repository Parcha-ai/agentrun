// A job priced by the operator's flat entry (AGENT_FAL_PRICES) on the gateway is held at the larger of that price and
// fal's exact quote of its input, read once before admission within FAL_UNITS_QUOTE_MS: four images, or a larger size,
// are held at what they cost, never at the price of one flat job. No quote (a failure, its bound passed): the operator's
// price, never refused. A taken submit with no stated charge settles at the operator's price, never at the larger hold;
// an unknown outcome stays unknown and the cap counts the hold. The units the quote pins go on the job's receipt, so its
// charge is lowered once to the units fal bills with no second read; a quote that ran past its bound leaves that to the
// read made when the result is collected.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING_PATH, FAL_UNITS_QUOTE_MS, falJob } from "../dist/fal-gateway.js";
import { PRICE_TTL_MS } from "../dist/fal-price.js";

const KEY = "sk-run-key-operator-quote";
const MODEL = "fal-ai/flux/schnell";
const APP = "fal-ai/flux";
const REQ = "5c2e9a1b-3d4f-4a6b-8c7d-0e1f2a3b4c5d";
const PROMPT = "a lighthouse at dusk";
/** Default size (landscape_4_3, read from the model's OpenAPI): 1 megapixel an image at $0.003. */
const ONE = { prompt: PROMPT };
const FOUR = { prompt: PROMPT, num_images: 4 };
const TWO = { prompt: PROMPT, num_images: 2 };
/** 14142×14142 × 4 is 764 megapixels at $0.003: $2.292; fal makes 16. */
const PIN = { prompt: PROMPT, image_size: { width: 14142, height: 14142 }, num_images: 4 };
let bases = 0;
const baseOf = () => `https://gw-operator-quote-${(bases += 1)}.example`;
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const priceList = () => json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false });
/** A price read that never answers: it fails once its job stops waiting on it (FAL_UNITS_QUOTE_MS), as a request on a
 *  stopped signal does, at once where the signal has stopped already. */
const hung = (init) => new Promise((_, reject) => {
  if (init.signal?.aborted) return reject(new Error("aborted"));
  init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
});
const lengths = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ size: "landscape_4_3" }), worstFor: async () => ({ why: "is not read in this test" }) };
const units = (said) => (said === undefined ? {} : { "x-fal-billable-units": said });

/** One job of MODEL on the gateway at `operator` (the operator's flat price), against a faux gateway and fal. `submit`:
 *  how the gateway answers the submit (default: taken, stating `cost`). `billed`: the units its result states. `price`:
 *  how fal's price read answers (a list of answers is taken in turn). `ledger`: "real" (a run's cap of `capUsd`) or
 *  "seen" (one that records each admission and settle). `onSubmit`: runs as the gateway takes the submit, given a read
 *  of the run's records. */
async function falRun({ model = MODEL, operator = 0.003, input = ONE, cost, billed, submit, price = priceList(), ledger = "real", capUsd = 10, now, onSubmit } = {}) {
  const base = baseOf();
  const app = model === MODEL ? APP : model.split("/").slice(0, 2).join("/");
  const results = `${base}/fal-requests/${app}/requests/${REQ}`;
  const pricing = `${base}${FAL_PRICING_PATH}?endpoint_id=${encodeURIComponent(model)}`;
  const prices = Array.isArray(price) ? [...price] : undefined;
  const store = memorySessionStore();
  const records = async () => store.read(TOOL_SESSION);
  const routes = {
    [`GET ${pricing}`]: (init) => (prices ? (prices.length > 1 ? prices.shift() : prices[0]) : price)(init),
    [`POST ${base}/fal-submit/${model}`]: (init) => {
      onSubmit?.(records);
      return (submit ?? json({ request_id: REQ }, 200, cost === undefined ? {} : { [FAL_COST_HEADER]: cost }))(init);
    },
    [`GET ${results}/status`]: json({ status: "COMPLETED" }),
    [`GET ${results}`]: json({ images: [] }, 200, units(billed)),
  };
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ method: init.method ?? "GET", url: String(url), body: init.body });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer(init) : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const admits = [];
  const settles = [];
  const paid = ledger === "real"
    ? await runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION))
    : { admit: async (request) => (admits.push(request), {}), settle: async (_id, usd) => void settles.push(usd) };
  const deps = { base, key: () => KEY, wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-operator-quote-"))), models: [model], lengths, estimate: false, prices: { prices: new Map([[model, operator]]) }, ...(now ? { now } : {}) };
  const answer = await bookedIn({ call: "call-1", paid }, () => falJob({ model, input }, deps));
  const reads = () => calls.filter((c) => c.url === pricing).length;
  const submits = () => calls.filter((c) => c.method === "POST").length;
  return { answer, paid, admits, settles, records, calls, reads, submits, pricing };
}

test("1 image at its default size: held at $0.003 (the operator's price, fal's quote the same); a $0.005 cap admits it", async () => {
  const seen = await falRun({ ledger: "seen", cost: "0.003" });
  assert.equal(seen.answer.ok, true, JSON.stringify(seen.answer));
  near(seen.admits[0].holdUsd, 0.003, "held");
  assert.match(seen.admits[0].basis, /AGENT_FAL_PRICES/);
  const capped = await falRun({ capUsd: 0.005, cost: "0.003" });
  assert.equal(capped.answer.ok, true, JSON.stringify(capped.answer));
  assert.equal(capped.submits(), 1);
});

test("4 images at the default size: held at fal's $0.012 quote, above one flat job; a $0.005 cap refuses it unsent, a $1 cap admits it", async () => {
  const seen = await falRun({ ledger: "seen", input: FOUR, cost: "0.012" });
  assert.equal(seen.answer.ok, true, JSON.stringify(seen.answer));
  near(seen.admits[0].holdUsd, 0.012, "held at the quote");
  assert.match(seen.admits[0].basis, /fal's quote of this input \(\$0\.012\), above the operator's price/);
  const refused = await falRun({ capUsd: 0.005, input: FOUR, cost: "0.012" });
  assert.equal(refused.answer.ok, false, JSON.stringify(refused.answer));
  assert.ok("refused" in refused.answer, JSON.stringify(refused.answer));
  assert.equal(refused.submits(), 0, "nothing sent");
  near(refused.paid.spentUsd(), 0, "nothing spent");
  const admitted = await falRun({ capUsd: 1, input: FOUR, cost: "0.012" });
  assert.equal(admitted.answer.ok, true, JSON.stringify(admitted.answer));
  near(admitted.paid.spentUsd(), 0.012, "the run's spend");
});

test("a size named in the input is quoted as named: 14142×14142 × 4 is held at $2.292, and a $1 cap refuses it unsent", async () => {
  const seen = await falRun({ ledger: "seen", input: PIN, cost: "2.292" });
  near(seen.admits[0].holdUsd, 2.292, "held at the quote");
  const refused = await falRun({ capUsd: 1, input: PIN, cost: "2.292" });
  assert.ok("refused" in refused.answer, JSON.stringify(refused.answer));
  assert.equal(refused.submits(), 0, "nothing sent");
});

test("an operator's price above fal's quote: held at the operator's price, for 1 image or 4 (no multiple of it)", async () => {
  for (const input of [ONE, FOUR]) {
    const seen = await falRun({ ledger: "seen", operator: 0.05, input, cost: "0.05" });
    assert.equal(seen.answer.ok, true, JSON.stringify(seen.answer));
    near(seen.admits[0].holdUsd, 0.05, `${input.num_images ?? 1} image(s)`);
  }
});

test("no quote (a failed read, no price, a price of 0): held at the operator's price and sent, never refused", async () => {
  const answers = [json({ error: { message: "upstream down" } }, 500), json({ prices: [], has_more: false }), json({ prices: [{ endpoint_id: MODEL, unit_price: 0, unit: "megapixels", currency: "USD" }] })];
  for (const price of answers) {
    const seen = await falRun({ ledger: "seen", input: FOUR, price, cost: "0.012" });
    assert.equal(seen.answer.ok, true, JSON.stringify(seen.answer));
    near(seen.admits[0].holdUsd, 0.003, "the operator's price");
    assert.match(seen.admits[0].basis, /fal's quote of this input was not read/);
  }
});

test("a quote read past its bound: held at the operator's price within FAL_UNITS_QUOTE_MS, and sent", { timeout: FAL_UNITS_QUOTE_MS + 10_000 }, async () => {
  const started = Date.now();
  const seen = await falRun({ ledger: "seen", input: FOUR, price: hung, cost: "0.012" });
  const took = Date.now() - started;
  assert.equal(seen.answer.ok, true, JSON.stringify(seen.answer));
  near(seen.admits[0].holdUsd, 0.003, "the operator's price");
  assert.ok(took < FAL_UNITS_QUOTE_MS + 2_000, `sent within the bound: ${took} ms`);
});

test("a taken submit with no stated charge settles at the operator's $0.003, never at the $0.012 hold", async () => {
  const seen = await falRun({ ledger: "seen", input: FOUR });
  assert.equal(seen.answer.ok, true, JSON.stringify(seen.answer));
  near(seen.admits[0].holdUsd, 0.012, "held at the quote");
  assert.equal(seen.settles.length, 1);
  near(seen.settles[0], 0.003, "settled at the operator's price");
});

test("a taken submit stating $0 settles at $0", async () => {
  const seen = await falRun({ ledger: "seen", input: FOUR, cost: "0" });
  assert.deepEqual(seen.settles, [0]);
});

test("a taken submit stating $0.012 settles at $0.012", async () => {
  const seen = await falRun({ ledger: "seen", input: FOUR, cost: "0.012" });
  assert.equal(seen.settles.length, 1);
  near(seen.settles[0], 0.012, "the gateway's charge");
});

test("an unknown outcome (a 5xx, a 408, an answer lost after the submit was sent) stays unknown, and the cap counts the $0.012 hold", async () => {
  const cut = () => { throw new Error("connection reset"); };
  for (const [what, submit] of [["a 500", json({ detail: "upstream error" }, 500)], ["a 408", json({ detail: "timed out" }, 408)], ["an answer lost", cut]]) {
    const seen = await falRun({ ledger: "seen", input: FOUR, submit });
    assert.equal(seen.answer.ok, false, `${what}: ${JSON.stringify(seen.answer)}`);
    near(seen.admits[0].holdUsd, 0.012, `${what}: held at the quote`);
    assert.deepEqual(seen.settles, [null], `${what}: unknown`);
    const real = await falRun({ input: FOUR, submit });
    near(real.paid.spentUsd(), 0.012, `${what}: the cap counts the hold`);
  }
});

test("the gateway saying it sent the job and fal's answer was lost is a taken submit: it settles at the operator's $0.003, as one with no stated charge", async () => {
  const seen = await falRun({ ledger: "seen", input: FOUR, submit: json({ error: { type: "fal_answer_lost", message: "fal's answer was lost" } }, 202) });
  assert.equal(seen.answer.ok, false, JSON.stringify(seen.answer));
  near(seen.admits[0].holdUsd, 0.012, "held at the quote");
  assert.equal(seen.settles.length, 1);
  near(seen.settles[0], 0.003, "the operator's price");
});

test("a submit the gateway refuses before sending (a 4xx) settles at $0", async () => {
  const seen = await falRun({ ledger: "seen", input: FOUR, submit: json({ detail: "invalid input" }, 422) });
  assert.deepEqual(seen.settles, [0]);
});

test("one admission at the fitted hold and nothing else booked before the job settles: no reserve, no pending figure", async () => {
  let before;
  const run = await falRun({ input: FOUR, cost: "0.012", onSubmit: (records) => { before = records(); } });
  assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
  const pre = await before;
  assert.deepEqual(pre.map((r) => r.kind), ["runner.request"], "one admission, alone, as the gateway takes the submit");
  near(pre[0].data.heldUsd, 0.012, "at the fitted hold");
  assert.deepEqual(Object.keys(pre[0].data).sort(), ["at", "call", "charged_by", "heldUsd", "inputTokensMax", "model", "on_model_key", "paid", "tool", "turn"], "no reserve, pending or other figure on it");
  const after = await run.records();
  assert.deepEqual(after.map((r) => r.kind), ["runner.request", "runner.turn"], "then its settle, and nothing else");
  near(after[1].data.usd, 0.012, "settled at the gateway's charge");
});

test("billed 16 of the 764 megapixels quoted: lowered once to $0.048 from fal's quote read before admission, with no second read", async () => {
  const run = await falRun({ input: PIN, cost: "2.292", billed: "16" });
  assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
  near(run.answer.usd, 0.048, "lowered");
  near(run.paid.spentUsd(), 0.048, "the run's spend");
  assert.equal(run.reads(), 1, "fal's price read once");
  assert.ok(run.calls.findIndex((c) => c.url === run.pricing) < run.calls.findIndex((c) => c.method === "POST"), "before admission");
  const records = await run.records();
  near(records.find((r) => r.kind === "runner.turn").data.awaitingCharge.unitUsd, 0.003, "the rate on its receipt: $2.292 over 764");
  assert.equal(records.filter((r) => r.kind === "runner.charge").length, 1, "lowered once");
});

test("collect makes no second quote read once fal's quote pinned the units before admission, its price no longer kept", async () => {
  let clock = 1_000_000;
  const run = await falRun({ input: PIN, cost: "2.292", billed: "16", now: () => clock, onSubmit: () => { clock += PRICE_TTL_MS + 1; } });
  assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
  near(run.answer.usd, 0.048, "lowered at the rate on its receipt");
  assert.equal(run.reads(), 1, "no read of fal's price after the submit");
});

test("a quote read past its bound before admission: held at $0.003, charged $2.292, and lowered to $0.048 once by the read made at collect", { timeout: 2 * FAL_UNITS_QUOTE_MS + 10_000 }, async () => {
  let sent = false;
  const run = await falRun({ input: PIN, cost: "2.292", billed: "16", price: (init) => (sent ? priceList()(init) : hung(init)), onSubmit: () => { sent = true; } });
  assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
  near((await run.records()).find((r) => r.kind === "runner.request").data.heldUsd, 0.003, "held at the operator's price");
  near(run.answer.usd, 0.048, "lowered by the read at collect");
  near(run.paid.spentUsd(), 0.048, "the run's spend");
  assert.ok(run.reads() >= 2, `read before admission (past its bound) and at collect: ${run.reads()}`);
  const charges = (await run.records()).filter((r) => r.kind === "runner.charge");
  assert.equal(charges.length, 1, "lowered once");
});

test("a fractional unit report on a receipt quoted before admission keeps the charge: 1.001 billed of 2 quoted leaves $0.10", async () => {
  const run = await falRun({ input: TWO, cost: "0.10", billed: "1.001" });
  assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
  near(run.answer.usd, 0.1, "the charge kept");
  near(run.paid.spentUsd(), 0.1, "the run's spend");
  assert.equal(run.reads(), 1);
});

/** A model fal prices by its model page's most for one job (a bound: its length is the model's to pick, unread before
 *  the send): Seedance 2.0 fast, 15 s at 720p, at $0.0112 per 1000 tokens, is held at $4.7628 on fal's list price. */
const BOUNDED = "bytedance/seedance-2.0/fast/text-to-video";
const boundedPrice = () => json({ prices: [{ endpoint_id: BOUNDED, unit_price: 0.0112, unit: "1000 tokens", currency: "USD" }], next_cursor: null, has_more: false });

test("a model page's bound is no quote of the input: an operator's flat $0.35 job is held at $0.35, never at the $4.7628 bound, and a $1 cap admits it", async () => {
  const seen = await falRun({ model: BOUNDED, operator: 0.35, input: { prompt: PROMPT, duration: "15" }, price: boundedPrice(), ledger: "seen", cost: "0.35" });
  assert.equal(seen.reads(), 1, "fal's price read before admission");
  near(seen.admits[0].holdUsd, 0.35, "held at the operator's price");
  assert.match(seen.admits[0].basis, /fal's quote of this input was not read/);
  const capped = await falRun({ model: BOUNDED, operator: 0.35, input: { prompt: PROMPT, duration: "15" }, price: boundedPrice(), capUsd: 1, cost: "0.35" });
  assert.equal(capped.submits(), 1, "sent");
  near(capped.paid.spentUsd(), 0.35, "settled at the operator's price");
});
