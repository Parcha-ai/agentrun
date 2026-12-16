// A fal job held at a length no one read is never charged that hold: a video's length, which is never read (H3 relight),
// and a duration left to the model ("auto" or left out: LTX 2.5 by its rate table, Seedance 2.0 and 2.5 by their token
// bound). Its quote's words start "estimated:", as an unread audio's do (fal-estimated-length.test.mjs), so a backend
// charging on POST /v2/fal/quote reads it as a hold, never a charge. Its hold still limits admission on the run's cap, as
// before, and it is booked at $0 unless fal or the gateway states what it cost, which wins as before. A duration the job
// names, the longest too, is exact: held at the same figure and booked at it, as before. A length LTX's output states is
// still booked (fal MCP), up to the hold; Seedance's never is, as fal bills its tokens and states none. On the built-in
// tool an estimated job books $0 and takes no receipt, so the units fal later states for it leave it at $0, as a bound's
// hold pins no units (a named duration's stays at its hold the same way). get_pricing, the gateway and fal's queue are
// fakes; no live fal call.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING, FAL_PRICING_PATH, FAL_QUEUE_DIRECT, falJob } from "../dist/fal-gateway.js";
import { serve } from "./support.mjs";

const { falMeter } = await import("../dist/fal-price.js");
const REQ = "5c1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4b";
const VIDEO = "https://v3b.fal.media/files/b/x/clip.mp4";
const IMAGE = "https://v3b.fal.media/files/b/x/a.png";
const OUT = "https://v3b.fal.media/files/b/x/out.mp4";
const signal = new AbortController().signal;
const text = (body) => ({ structuredContent: body, content: [{ type: "text", text: JSON.stringify(body) }] });
const NO_RULES = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "is not read in this test" }), worstFor: async () => ({ why: "is not read in this test" }) };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const micro = (n) => Math.round(n * 1e6) / 1e6;

const RELIGHT = "minimax/h3-max/relight";
const LTX = "lightricks/ltx-2.5/text-to-video/fast";
const SEEDANCE_20 = "bytedance/seedance-2.0/fast/text-to-video";
const SEEDANCE_25 = "bytedance/seedance-2.5/flash/text-to-video";

// [what, endpoint, fal's unit, its unit price, the estimated input, the exact input at the same hold (none for a video's
// length, which no input names), the hold].
const CASES = [
  ["H3 relight, a video's length (never read)", RELIGHT, "units", 0.05, { video_url: VIDEO, reference_image_url: IMAGE }, undefined, 15 * 0.08],
  ["LTX 2.5 fast, duration left out", LTX, "units", 0.01, { prompt: "a fox" }, { prompt: "a fox", duration: 20 }, 20 * 0.13],
  ["LTX 2.5 fast, duration null", LTX, "units", 0.01, { prompt: "a fox", duration: null }, { prompt: "a fox", duration: 20 }, 20 * 0.13],
  ["Seedance 2.0 fast, duration left out", SEEDANCE_20, "1000 tokens", 0.0112, { prompt: "a fox" }, { prompt: "a fox", duration: "15" }, undefined],
  ["Seedance 2.0 fast, duration \"auto\"", SEEDANCE_20, "1000 tokens", 0.0112, { prompt: "a fox", duration: "auto" }, { prompt: "a fox", duration: 15 }, undefined],
  ["Seedance 2.5 flash, duration left out", SEEDANCE_25, "1000 tokens", 0.014, { prompt: "a fox" }, { prompt: "a fox", duration: "30" }, undefined],
];

const askOf = (unit, unitPrice) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return text({ prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] });
};
const meterQuote = (tool, endpoint, input, unit, unitPrice) => falMeter({ onlyFalMedia: true, lengths: NO_RULES }).quote(tool, { endpoint_id: endpoint, input }, askOf(unit, unitPrice), signal);
const entry = (body) => ({ request_id: REQ, ...body });
const completed = (result) => text(entry({ status: "completed", result }));

// ---- The fal MCP meter.

for (const [what, endpoint, unit, unitPrice, estimated, exact, hold] of CASES) {
  test(`fal MCP, ${what}: held as before, booked at $0 wherever nothing says what it cost${exact ? "; the duration named at the same hold is booked at it" : ""}`, async () => {
    const quote = await meterQuote("run_model", endpoint, estimated, unit, unitPrice);
    assert.equal(quote.unpriceable, undefined, String(quote.unpriceable));
    if (hold !== undefined) near(quote.holdUsd, micro(hold), "its hold");
    assert.ok(quote.holdUsd > 0);
    assert.equal(quote.estimates, undefined, "not a settings estimate (worstJob's)");
    assert.equal(quote.estimatedLengths, 1);
    // An output stating a video's length: never Seedance's tokens, never relight's length. LTX's is LTX's own row below.
    const stated = endpoint === LTX ? { video: { url: OUT } } : { video: { url: OUT, duration: 5 } };
    assert.equal(quote.chargeOf(completed(stated)), 0, "completed, no cost stated");
    assert.equal(quote.chargeOf(undefined), 0, "its reply lost after the call left");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", error: { type: "internal_error" } }))), 0, "failed, not on its input");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", rejection: "content_policy" }))), 0, "refused on fal's content policy");
    assert.equal(quote.chargeOf(text(entry({ status: "completed", submission_replayed: true }))), 0, "a replay");
    near(quote.chargeOf(completed({ ...stated, usage: { cost: 1.25 } })), 1.25, "a cost fal states wins");
    assert.equal(quote.chargeOf(completed({ ...stated, usage: { cost: 0 } })), 0, "a $0 cost fal states, as stated");
    const submitted = await meterQuote("submit_job", endpoint, estimated, unit, unitPrice);
    const [open] = submitted.openOf(text({ status: "submitted", request_id: REQ }));
    assert.equal(open.atHoldUsd, 0, "an open job no answer ends");
    assert.equal(open.chargeOf(entry({ status: "completed", result: stated })), 0);
    near(open.chargeOf(entry({ status: "completed", result: { ...stated, usage: { cost: 2.5 } } })), 2.5, "a cost fal states wins");
    if (!exact) return;
    const named = await meterQuote("run_model", endpoint, exact, unit, unitPrice);
    near(named.holdUsd, quote.holdUsd, "the duration named, the longest it takes: the same hold");
    assert.equal(named.estimatedLengths, undefined);
    near(named.chargeOf(completed({ video: { url: OUT, duration: 5 } })), named.holdUsd, "exact: booked at its hold, whatever its output states");
    near(named.chargeOf(undefined), named.holdUsd, "exact, its reply lost: booked at its hold");
    near(named.chargeOf(completed({ usage: { cost: 1.25 } })), 1.25, "a cost fal states wins");
    const [namedOpen] = (await meterQuote("submit_job", endpoint, exact, unit, unitPrice)).openOf(text({ status: "submitted", request_id: REQ }));
    near(namedOpen.atHoldUsd, named.holdUsd, "exact, open: at its hold");
  });
}

test("fal MCP, LTX 2.5 fast with its duration left to the model: a length its output states is still booked, up to its hold; none is $0", async () => {
  const quote = await meterQuote("run_model", LTX, { prompt: "a fox" }, "units", 0.01);
  near(quote.holdUsd, 2.6, "held at 20 s at 1080p");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 8.04, fps: 25, num_frames: 201 } })), micro(9 * 0.13), "8.04 s: 9 whole seconds");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 40 } })), 2.6, "never over its hold");
  assert.equal(quote.chargeOf(completed({ video: { url: OUT } })), 0, "no length stated");
});

// ---- The built-in fal tool, on a run's real ledger.

let bases = 0;
const baseOf = () => `https://gw-estimated-bound-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const appOf = (endpoint) => endpoint.split("/").slice(0, 2).join("/");
const guard = { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response("Not here.", { status: 404 }) };

/** One job of `endpoint` on `route` ("gateway" or "direct"), its submit answered with `cost` (the gateway's stated charge,
 *  none when undefined) and its result with `billed` units (none when undefined). */
async function builtIn(endpoint, input, unit, unitPrice, { route = "gateway", cost, billed } = {}) {
  const base = route === "gateway" ? baseOf() : FAL_QUEUE_DIRECT;
  const submit = route === "gateway" ? `${base}/fal-submit` : base;
  const results = `${route === "gateway" ? `${base}/fal-requests` : base}/${appOf(endpoint)}/requests/${REQ}`;
  const pricing = `${route === "gateway" ? `${base}${FAL_PRICING_PATH}` : FAL_PRICING}?endpoint_id=${encodeURIComponent(endpoint)}`;
  const routes = {
    [`GET ${pricing}`]: json({ prices: [{ endpoint_id: endpoint, unit_price: unitPrice, unit, currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${submit}/${endpoint}`]: json({ request_id: REQ }, 200, cost === undefined ? {} : { [FAL_COST_HEADER]: cost }),
    [`GET ${results}/status`]: json({ status: "COMPLETED" }),
    [`GET ${results}`]: json({ video: { url: OUT, duration: 5 } }, 200, billed === undefined ? {} : { "x-fal-billable-units": billed }),
  };
  const fetch = async (url, init = {}) => {
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const store = memorySessionStore();
  const paid = await runCap({ sessions: store, capUsd: () => 50, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const admits = [];
  const counted = { ...paid, admit: async (request, ...rest) => (admits.push(request), paid.admit(request, ...rest)) };
  const deps = { base, key: () => (route === "gateway" ? "sk-run-key-bound" : "fal-server-key-bound"), wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-bound-"))), models: [endpoint], lengths: NO_RULES, guard, ...(route === "direct" ? { route } : {}) };
  const answer = await bookedIn({ call: "call-1", paid: counted }, () => falJob({ model: endpoint, input }, deps));
  const charges = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.turn");
  const reports = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
  /** Collects the job again by its id, its result now stating `again` units. */
  const collect = async (again) => {
    routes[`GET ${results}`] = json({ video: { url: OUT, duration: 5 } }, 200, again === undefined ? {} : { "x-fal-billable-units": again });
    return bookedIn({ call: "collect", paid: counted }, () => falJob({ model: endpoint, request_id: REQ }, deps));
  };
  return { answer, paid, admits, charges, reports, collect };
}

for (const [what, endpoint, unit, unitPrice, estimated, exact] of CASES) {
  for (const [route, cost, booked] of [
    ["the gateway, no cost header", undefined, "none"],
    ["the gateway, a $0 cost header", "0", 0],
    ["the gateway, a $1.50 cost header", "1.5", 1.5],
    ["fal's own queue (direct: no charge stated)", undefined, "none"],
  ]) {
    test(`built-in fal tool on ${route}, ${what}: admitted at its hold, never refused, booked once at ${booked === "none" ? "$0" : `$${booked}`}${exact ? "; the duration named at its hold" : ""}`, async () => {
      const direct = route.startsWith("fal's own");
      const { holdUsd } = await meterQuote("run_model", endpoint, estimated, unit, unitPrice);
      const run = await builtIn(endpoint, estimated, unit, unitPrice, { route: direct ? "direct" : "gateway", cost });
      assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
      assert.equal(run.admits.length, 1);
      near(run.admits[0].holdUsd, holdUsd, "the cap's hold, as before");
      assert.equal((await run.charges()).length, 1, "booked once");
      near(run.paid.spentUsd(), booked === "none" ? 0 : booked, "booked");
      if (!exact) return;
      const named = await builtIn(endpoint, exact, unit, unitPrice, { route: direct ? "direct" : "gateway", cost });
      assert.equal(named.answer.ok, true, JSON.stringify(named.answer));
      near(named.admits[0].holdUsd, holdUsd, "the duration named, the longest it takes: the same hold");
      assert.equal((await named.charges()).length, 1, "booked once");
      near(named.paid.spentUsd(), booked === "none" ? holdUsd : booked, "exact: booked at its hold, or at the stated cost");
    });
  }
}

for (const route of ["gateway", "direct"]) {
  test(`built-in fal tool (${route}), LTX 2.5 fast: fal's billed units alone move neither job: left to the model, $0; named, its hold; collected again too`, async () => {
    // The tradeoff: an estimated job books a known $0 and takes no receipt, so the units fal later bills it can't move it.
    const left = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route, billed: "100" });
    assert.equal(left.answer.ok, true, JSON.stringify(left.answer));
    assert.equal(left.answer.billable_units, 100);
    assert.equal(left.paid.spentUsd(), 0, "units only: still $0");
    assert.equal((await left.collect("100")).ok, true);
    assert.equal(left.paid.spentUsd(), 0, "collected again: still $0");
    assert.equal((await left.charges()).length, 1, "booked once");
    assert.equal((await left.reports()).length, 0, "no receipt: fal's units report nothing");
    // The duration named: exact, booked at its hold. A rate table's hold pins no units (pinnedUnits), so it takes no
    // receipt either, and fal's units leave it at its hold, as before.
    const quote = await meterQuote("run_model", LTX, { prompt: "a fox", duration: 20 }, "units", 0.01);
    assert.equal(quote.units, undefined, "no units pinned");
    const named = await builtIn(LTX, { prompt: "a fox", duration: 20 }, "units", 0.01, { route, billed: "100" });
    assert.equal(named.answer.ok, true, JSON.stringify(named.answer));
    near(named.paid.spentUsd(), quote.holdUsd, "at its hold, whatever units fal states");
    await named.collect("50");
    near(named.paid.spentUsd(), quote.holdUsd, "collected again: at its hold");
    assert.equal((await named.charges()).length, 1, "booked once");
    assert.equal((await named.reports()).length, 0, "no receipt");
    // A cost the gateway states wins over both, as before.
    const stated = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "gateway", cost: "0.75", billed: "100" });
    near(stated.paid.spentUsd(), 0.75, "the gateway's stated cost");
  });
}

// ---- Every Seedance endpoint: the duration left to the model against the longest one named.

const SEEDANCE = [
  ...["fast", "mini"].flatMap((tier) => ["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/${tier}/${path}`, "15"])),
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/us/${path}`, "15"]),
  ...["flash", "us"].flatMap((tier) => ["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.5/${tier}/${path}`, "30"])),
];
const seedanceInput = (endpoint) => (endpoint.endsWith("image-to-video") ? { prompt: "a fox", image_url: IMAGE } : endpoint.endsWith("reference-to-video") ? { prompt: "a fox", image_urls: [IMAGE] } : { prompt: "a fox" });

test("all 15 Seedance endpoints: left out or \"auto\" is estimated and booked at $0; the longest named is exact and booked at the same hold", async () => {
  assert.equal(SEEDANCE.length, 15);
  for (const [endpoint, longest] of SEEDANCE) {
    const input = seedanceInput(endpoint);
    const forms = [input, { ...input, duration: "auto" }];
    const named = await meterQuote("run_model", endpoint, { ...input, duration: longest }, "1000 tokens", 0.014);
    assert.equal(named.unpriceable, undefined, `${endpoint}: ${named.unpriceable}`);
    for (const form of forms) {
      const left = await meterQuote("run_model", endpoint, form, "1000 tokens", 0.014);
      assert.equal(left.unpriceable, undefined, `${endpoint}: ${left.unpriceable}`);
      near(left.holdUsd, named.holdUsd, `${endpoint} ${JSON.stringify(form.duration)}: the same hold as ${longest} s`);
      assert.equal(left.estimatedLengths, 1, endpoint);
      assert.equal(left.chargeOf(completed({ video: { url: OUT, duration: 5 } })), 0, endpoint);
    }
    assert.equal(named.estimatedLengths, undefined, endpoint);
    near(named.chargeOf(completed({ video: { url: OUT, duration: 5 } })), named.holdUsd, endpoint);
  }
});

// ---- POST /v2/fal/quote, and a proxy that charges on it, replayed through the built-in tool.

const OPERATOR = randomBytes(24).toString("hex");

test("POST /v2/fal/quote: each estimated job's words start \"estimated: \" at the same figure as before; the duration named does not; a proxy charging on it books $0 for the estimate, never refusing it", { timeout: 120_000 }, async (t) => {
  const server = await serve(t, { runner: false, apiOnly: true, tokens: [{ id: "ops", token: OPERATOR }] });
  const quote = async (endpoint, input, unit, unitPrice) => {
    const res = await fetch(`${server.url}/v2/fal/quote`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${OPERATOR}` }, body: JSON.stringify({ endpoint, input, price: { unit, unit_price: unitPrice } }) });
    assert.equal(res.status, 200);
    return res.json();
  };
  for (const [what, endpoint, unit, unitPrice, estimated, exact] of CASES) {
    const held = await quote(endpoint, estimated, unit, unitPrice);
    assert.equal(held.unpriceable, undefined, `${what}: ${held.unpriceable}`);
    assert.ok(held.words.startsWith("estimated: "), `${what}: ${held.words}`);
    const { holdUsd } = await meterQuote("run_model", endpoint, estimated, unit, unitPrice);
    near(held.usd, holdUsd, `${what}: the quote's figure is the hold`);
    // The proxy reads "estimated:" as a hold, never a charge: it states $0 for the job, and the run books $0 once.
    const replay = await builtIn(endpoint, estimated, unit, unitPrice, { cost: held.words.startsWith("estimated:") ? "0" : String(held.usd) });
    assert.equal(replay.answer.ok, true, `${what}: ${JSON.stringify(replay.answer)}`);
    assert.equal(replay.paid.spentUsd(), 0, what);
    assert.equal((await replay.collect()).ok, true, `${what}: collected again`);
    assert.equal(replay.paid.spentUsd(), 0, `${what}: collected again`);
    assert.equal((await replay.charges()).length, 1, `${what}: booked once`);
    if (!exact) continue;
    const priced = await quote(endpoint, exact, unit, unitPrice);
    assert.ok(!priced.words.startsWith("estimated"), `${what}, named: ${priced.words}`);
    near(priced.usd, held.usd, `${what}: the duration named, the longest it takes, at the same figure`);
    const charged = await builtIn(endpoint, exact, unit, unitPrice, { cost: String(priced.usd) });
    near(charged.paid.spentUsd(), priced.usd, `${what}, named: charged at its quote`);
  }
});
