// A fal job held at a length no one read is never charged that hold: a video's length, which is never read (H3 relight),
// and a duration left to the model ("auto" or left out: LTX 2.5 by its rate table, Seedance 2.0 and 2.5 by their token
// bound). Its quote's words start "estimated:", as an unread audio's do (fal-estimated-length.test.mjs), so a backend
// charging on POST /v2/fal/quote reads it as a hold, never a charge. Its hold limits admission on the run's cap, as before,
// and is never its charge. It is booked at the cost fal or the gateway states ($0 included); else, on the MCP route, at a
// length the model picked and its output states (up to the hold); else at the units fal billed, only where its endpoint's
// unit basis is verified (fal-price.ts FAL_VERIFIED_UNITS) and they are at most its bound's, priced at the matching
// rate up to the reserved dollars; else its charge is unknown, absorbed at the run's end (billed to no one). On the model
// gateway with no cost stated it is a known $0: the gateway bills the run's key for it. A duration the job names, the
// longest too, is exact: held at the same figure and booked at it, as before. get_pricing, the gateway and fal's queue are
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
import { journalEntries } from "../dist/runner/journal-reader.js";
import { usageLinesOf } from "../dist/run-usage.js";
import { serve } from "./support.mjs";

const { falMeter, FAL_VERIFIED_UNITS } = await import("../dist/fal-price.js");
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
const meterQuote = (tool, endpoint, input, unit, unitPrice, verifiedUnits) => falMeter({ onlyFalMedia: true, lengths: NO_RULES, ...(verifiedUnits ? { verifiedUnits } : {}) }).quote(tool, { endpoint_id: endpoint, input }, askOf(unit, unitPrice), signal);
const entry = (body) => ({ request_id: REQ, ...body });
const completed = (result, extra = {}) => text(entry({ status: "completed", result, ...extra }));

test("only the two base Seedance 2.5 video endpoints have verified token units", () => {
  assert.deepEqual(FAL_VERIFIED_UNITS, new Set([
    "bytedance/seedance-2.5/image-to-video",
    "bytedance/seedance-2.5/reference-to-video",
  ]));
});

for (const [path, billed, dollars] of [
  ["image-to-video", "87.086", 1.86364],
  ["reference-to-video", "216.9", 4.64166],
]) {
  test(`Seedance 2.5 ${path} books verified token units once on the direct route`, async () => {
    const endpoint = "bytedance/seedance-2.5/" + path;
    const direct = await builtIn(endpoint, seedanceInput(endpoint), "1000 tokens", 0.0214, { route: "direct", billed });
    assert.equal(direct.answer.ok, true, JSON.stringify(direct.answer));
    assert.equal(micro(direct.paid.spentUsd()), dollars);
    await direct.collect("10");
    assert.equal(micro(direct.paid.spentUsd()), dollars);
    assert.equal((await direct.reports()).length, 1);
  });
}

// ---- The fal MCP meter.

for (const [what, endpoint, unit, unitPrice, estimated, exact, hold] of CASES) {
  test(`fal MCP, ${what}: held as before, never charged its hold: a stated cost, else unknown${exact ? "; the duration named at the same hold is booked at it" : ""}`, async () => {
    const quote = await meterQuote("run_model", endpoint, estimated, unit, unitPrice);
    assert.equal(quote.unpriceable, undefined, String(quote.unpriceable));
    if (hold !== undefined) near(quote.holdUsd, micro(hold), "its hold");
    assert.ok(quote.holdUsd > 0);
    assert.equal(quote.estimates, undefined, "not a settings estimate (worstJob's)");
    assert.equal(quote.estimatedLengths, 1);
    assert.deepEqual({ limitUsd: quote.limits.limitUsd, unitUsd: quote.limits.unitUsd }, { limitUsd: quote.holdUsd, unitUsd: undefined }, "limited to its hold, no verified rate");
    assert.ok(quote.limits.unitLimit > 0, "its bound's units");
    // An output stating a video's length: never Seedance's tokens, never relight's length. LTX's is its own row below.
    const stated = endpoint === LTX ? { video: { url: OUT } } : { video: { url: OUT, duration: 5 } };
    assert.equal(quote.chargeOf(completed(stated)), null, "completed, no cost stated: unknown");
    assert.equal(quote.chargeOf(completed(stated, { billable_units: 1 })), null, "units alone, unverified: unknown");
    assert.equal(quote.chargeOf(undefined), null, "its reply lost after the call left: unknown");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", error: { type: "internal_error" } }))), null, "failed, not on its input");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", rejection: "content_policy" }))), null, "refused on fal's content policy");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", error: { type: "validation_error" } }))), 0, "its input refused");
    assert.equal(quote.chargeOf(text(entry({ status: "completed", submission_replayed: true }))), 0, "a replay");
    near(quote.chargeOf(completed({ ...stated, usage: { cost: 1.25 } })), 1.25, "a cost fal states wins");
    assert.equal(quote.chargeOf(completed({ ...stated, usage: { cost: 0 } })), 0, "a $0 cost fal states, as stated");
    const submitted = await meterQuote("submit_job", endpoint, estimated, unit, unitPrice);
    const [open] = submitted.openOf(text({ status: "submitted", request_id: REQ }));
    assert.equal(open.atHoldUsd, null, "an open job no answer ends: unknown, never its hold");
    assert.equal(open.chargeOf(entry({ status: "completed", result: stated })), null);
    near(open.chargeOf(entry({ status: "completed", result: { ...stated, usage: { cost: 2.5 } } })), 2.5, "a cost fal states wins");
    if (!exact) return;
    const named = await meterQuote("run_model", endpoint, exact, unit, unitPrice);
    near(named.holdUsd, quote.holdUsd, "the duration named, the longest it takes: the same hold");
    assert.equal(named.estimatedLengths, undefined);
    assert.equal(named.limits, undefined);
    near(named.chargeOf(completed({ video: { url: OUT, duration: 5 } })), named.holdUsd, "exact: booked at its hold, whatever its output states");
    near(named.chargeOf(undefined), named.holdUsd, "exact, its reply lost: booked at its hold");
    near(named.chargeOf(completed({ usage: { cost: 1.25 } })), 1.25, "a cost fal states wins");
    const [namedOpen] = (await meterQuote("submit_job", endpoint, exact, unit, unitPrice)).openOf(text({ status: "submitted", request_id: REQ }));
    near(namedOpen.atHoldUsd, named.holdUsd, "exact, open: at its hold");
  });
}

test("fal MCP, LTX 2.5 fast with its duration left to the model: a length its output states is still booked, up to its hold; none is unknown", async () => {
  const quote = await meterQuote("run_model", LTX, { prompt: "a fox" }, "units", 0.01);
  near(quote.holdUsd, 2.6, "held at 20 s at 1080p");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 8.04, fps: 25, num_frames: 201 } })), micro(9 * 0.13), "8.04 s: 9 whole seconds");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 40 } })), 2.6, "never over its hold");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 8.04 } }, { billable_units: 1 })), micro(9 * 0.13), "the length stated, as before, units beside it");
  assert.equal(quote.chargeOf(completed({ video: { url: OUT } })), null, "no length stated: unknown");
});

test("fal MCP, an endpoint whose units are verified: units at most its bound priced at its rate up to its hold; past it, unknown; replayed, nothing", async () => {
  const verified = new Set([SEEDANCE_20]);
  const quote = await meterQuote("run_model", SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, verified);
  const { limitUsd, unitLimit, unitUsd } = quote.limits;
  assert.deepEqual({ limitUsd, unitLimit, unitUsd }, { limitUsd: quote.holdUsd, unitLimit: 425.25, unitUsd: 0.0112 });
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 100 })), 1.12, "100 of its 1,000-token units");
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: unitLimit })), quote.holdUsd, "at the bound: its hold");
  assert.equal(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: unitLimit + 1 })), null, "past the bound: unknown, never capped to its hold");
  assert.equal(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 100000 })), null, "a raw token count: past the bound");
  assert.equal(quote.chargeOf(text(entry({ status: "completed", submission_replayed: true, billable_units: 100 }))), 0, "a replay");
  near(quote.chargeOf(completed({ video: { url: OUT }, usage: { cost: 0 } }, { billable_units: 100 })), 0, "a stated $0 wins over its units");
  const named = await meterQuote("run_model", SEEDANCE_20, { prompt: "a fox", duration: "15" }, "1000 tokens", 0.0112, verified);
  near(named.chargeOf(completed({ video: { url: OUT } }, { billable_units: 100 })), named.holdUsd, "the duration named: exact, at its hold, as before");
});

test("no inferred alias: a verified id verifies itself alone, never a sibling path, prefix or the /us/ endpoint", async () => {
  for (const verified of [new Set(["bytedance/seedance-2.5/image-to-video"]), new Set(["bytedance/seedance-2.5"]), new Set(["bytedance/seedance-2.5/us"])]) {
    const quote = await meterQuote("run_model", "bytedance/seedance-2.5/us/image-to-video", { prompt: "a fox", image_url: IMAGE }, "1000 tokens", 0.0214, verified);
    assert.equal(quote.limits.unitUsd, undefined, [...verified].join());
    assert.equal(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 87.086 })), null, [...verified].join());
  }
});

// ---- The built-in fal tool, on a run's real ledger.

let bases = 0;
const baseOf = () => `https://gw-estimated-bound-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const appOf = (endpoint) => endpoint.split("/").slice(0, 2).join("/");
const guard = { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response("Not here.", { status: 404 }) };

/** One job of `endpoint` on `route` ("gateway" or "direct"), its submit answered with `cost` (the gateway's stated charge,
 *  none when undefined) and its result with `billed` units (none when undefined); `verifiedUnits` the verified set. */
async function builtIn(endpoint, input, unit, unitPrice, { route = "gateway", cost, billed, verifiedUnits, lost } = {}) {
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
  // `lost`: the submit's answer is a 502 ("5xx"), or never comes back after it was sent ("thrown").
  if (lost === "5xx") routes[`POST ${submit}/${endpoint}`] = json({ detail: "upstream" }, 502);
  const fetch = async (url, init = {}) => {
    if (lost === "thrown" && `${init.method ?? "GET"} ${url}` === `POST ${submit}/${endpoint}`) throw new TypeError("fetch failed: socket hang up");
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer() : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const store = memorySessionStore();
  const open = async () => runCap({ sessions: store, capUsd: () => 50, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const paid = await open();
  const admits = [];
  const counted = { ...paid, admit: async (request, ...rest) => (admits.push(request), paid.admit(request, ...rest)) };
  const deps = { base, key: () => (route === "gateway" ? "sk-run-key-bound" : "fal-server-key-bound"), wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-bound-"))), models: [endpoint], lengths: NO_RULES, guard, ...(verifiedUnits ? { verifiedUnits } : {}), ...(route === "direct" ? { route } : {}) };
  const answer = await bookedIn({ call: "call-1", paid: counted }, () => falJob({ model: endpoint, input }, deps));
  const turns = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.turn");
  const reports = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
  /** Collects the job again by its id, its result now stating `again` units, on `on` (a later claim's ledger). */
  const collect = async (again, on = counted) => {
    routes[`GET ${results}`] = json({ video: { url: OUT, duration: 5 } }, 200, again === undefined ? {} : { "x-fal-billable-units": again });
    return bookedIn({ call: "collect", paid: on }, () => falJob({ model: endpoint, request_id: REQ }, deps));
  };
  return { answer, paid, open, admits, turns, reports, collect, store };
}

/** The run's usage lines over `store`'s paid steps, as an ended run's read gives them. */
async function linesOf(store) {
  const rows = (await store.read(TOOL_SESSION)).map((r, at) => ({ id: String(at + 10), conversationId: 9, kind: r.kind, data: r.data }));
  const key = { id: "1", conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 9 } };
  const all = await journalEntries({
    scanConversations: async () => ({ items: [{ id: 1 }, { id: 9 }] }),
    scanEntries: async ({ conversationId }) => ({ items: conversationId === 1 ? [key] : rows }),
  });
  return usageLinesOf(all, { model: { provider: "agent-model", modelId: "gpt-5-mini" } }, new Map(), { rows: [], at: 0 }, [], all, { ended: true }).lines.filter((line) => line.meter === "tools");
}

for (const [what, endpoint, unit, unitPrice, estimated, exact] of CASES) {
  for (const [route, cost, booked] of [
    ["the gateway, no cost header (the key's meter bills it)", undefined, 0],
    ["the gateway, a $0 cost header", "0", 0],
    ["the gateway, a $1.50 cost header", "1.5", 1.5],
    ["fal's own queue (direct: no charge stated)", undefined, null],
  ]) {
    test(`built-in fal tool on ${route}, ${what}: admitted at its hold, never refused, booked once at ${booked === null ? "unknown" : `$${booked}`}${exact ? "; the duration named at its hold" : ""}`, async () => {
      const direct = route.startsWith("fal's own");
      const quote = await meterQuote("run_model", endpoint, estimated, unit, unitPrice);
      const run = await builtIn(endpoint, estimated, unit, unitPrice, { route: direct ? "direct" : "gateway", cost });
      assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
      assert.equal(run.admits.length, 1);
      near(run.admits[0].holdUsd, quote.holdUsd, "the cap's hold, as before");
      const turns = await run.turns();
      assert.equal(turns.length, 1, "booked once");
      if (booked === null) {
        assert.equal(turns[0].data.usd, null, "unknown, never its hold");
        assert.deepEqual(turns[0].data.awaitingCharge.limitUsd, quote.holdUsd, "its receipt names the reserved dollars");
        assert.equal(turns[0].data.awaitingCharge.unitLimit, quote.limits.unitLimit, "and its bound's units");
        assert.equal(turns[0].data.awaitingCharge.unitUsd, undefined, "no verified rate");
        assert.equal(turns[0].data.awaitingCharge.ceilingUsd, undefined);
      } else {
        near(turns[0].data.usd, booked, "booked");
        assert.equal(turns[0].data.awaitingCharge, undefined, "a known figure: no receipt, no second tools charge");
      }
      if (!exact) return;
      const named = await builtIn(endpoint, exact, unit, unitPrice, { route: direct ? "direct" : "gateway", cost });
      assert.equal(named.answer.ok, true, JSON.stringify(named.answer));
      near(named.admits[0].holdUsd, quote.holdUsd, "the duration named, the longest it takes: the same hold");
      assert.equal((await named.turns()).length, 1, "booked once");
      near(named.paid.spentUsd(), cost === undefined ? quote.holdUsd : Number(cost), "exact: booked at its hold, or at the stated cost");
    });
  }
}

test("built-in fal tool, fal's own queue: an estimated job with no cost and no collectable units ends absorbed, billed to no one; on the gateway, a known $0", async () => {
  const direct = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct" });
  const [line] = await linesOf(direct.store);
  assert.deepEqual({ absorbed: line.absorbed, billable: line.billable, usd: line.usd }, { absorbed: "cut_unpriced", billable: false, usd: null });
  near(line.held_usd, 2.6, "its hold beside it, never its cost");
  const gateway = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "gateway" });
  const [keyed] = await linesOf(gateway.store);
  assert.deepEqual({ absorbed: keyed.absorbed, usd: keyed.usd, on_model_key: keyed.on_model_key }, { absorbed: undefined, usd: 0, on_model_key: true }, "known: nothing held back for it");
});

for (const [route, booked] of [["gateway", 0], ["direct", null]]) {
  for (const lost of ["5xx", "thrown"]) {
    test(`built-in fal tool (${route}), LTX 2.5 fast left to the model, its submit's answer lost (${lost}): never its hold, ${booked === null ? "unknown" : "a known $0 on the run's key"}; the duration named, its hold`, async () => {
      const left = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route, lost });
      assert.equal(left.answer.ok, false, JSON.stringify(left.answer));
      const turns = await left.turns();
      assert.equal(turns.length, 1, "booked once");
      assert.equal(turns[0].data.usd, booked, JSON.stringify(turns[0].data));
      if (lost === "thrown") assert.match(left.answer.error, booked === null ? /its charge is unknown until fal states one/ : /booked at \$0 here/);
      const named = await builtIn(LTX, { prompt: "a fox", duration: 20 }, "units", 0.01, { route, lost });
      assert.equal((await named.turns())[0].data.usd, null, "exact, lost: unknown, its hold counted by the cap, as before");
    });
  }
}

for (const route of ["gateway", "direct"]) {
  test(`built-in fal tool (${route}), LTX 2.5 fast left to the model: fal's billed units alone, unverified, charge nothing, collected again too; the duration named stays at its hold`, async () => {
    const left = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route, billed: "100" });
    assert.equal(left.answer.ok, true, JSON.stringify(left.answer));
    assert.equal(left.answer.billable_units, 100);
    assert.equal((await left.turns())[0].data.usd, route === "direct" ? null : 0, route === "direct" ? "unknown" : "the gateway's: $0");
    assert.equal((await left.collect("100")).ok, true);
    assert.equal((await left.reports()).length, 0, "no report: units alone price nothing");
    const named = await builtIn(LTX, { prompt: "a fox", duration: 20 }, "units", 0.01, { route, billed: "100" });
    near(named.paid.spentUsd(), 2.6, "at its hold, whatever units fal states, as before");
    assert.equal((await named.reports()).length, 0);
  });
}

test("built-in fal tool on fal's own queue, an endpoint whose units are verified: units at the bound fold once at the reserved dollars; past it, unknown; a later claim folds the same, once", async () => {
  const verified = new Set([SEEDANCE_20]);
  const at = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", billed: "425.25", verifiedUnits: verified });
  assert.equal(at.answer.ok, true, JSON.stringify(at.answer));
  const [receipt] = (await at.turns()).map((t) => t.data.awaitingCharge);
  assert.deepEqual({ unitUsd: receipt.unitUsd, unitLimit: receipt.unitLimit }, { unitUsd: 0.0112, unitLimit: 425.25 });
  near(at.paid.spentUsd(), receipt.limitUsd, "at the bound: the reserved dollars");
  assert.equal((await at.reports()).length, 1);
  await at.collect("10");
  assert.equal((await at.reports()).length, 1, "collected again: one correction");
  const over = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", billed: "425250", verifiedUnits: verified });
  assert.equal((await over.reports()).length, 0, "a raw token count, past the bound: no report");
  assert.equal((await over.turns())[0].data.usd, null, "unknown");
  const later = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", verifiedUnits: verified });
  const next = await later.open();
  await later.collect("100", next);
  near(next.spentUsd(), 1.12, "a later claim's ledger: 100 units at its rate");
  await later.collect("100", await later.open());
  assert.equal((await later.reports()).length, 1, "replayed on another claim: one correction");
});

// ---- Every Seedance endpoint: the duration left to the model against the longest one named.

const SEEDANCE = [
  ...["fast", "mini"].flatMap((tier) => ["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/${tier}/${path}`, "15"])),
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/us/${path}`, "15"]),
  ...["flash", "us"].flatMap((tier) => ["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.5/${tier}/${path}`, "30"])),
];
const seedanceInput = (endpoint) => (endpoint.endsWith("image-to-video") ? { prompt: "a fox", image_url: IMAGE } : endpoint.endsWith("reference-to-video") ? { prompt: "a fox", image_urls: [IMAGE] } : { prompt: "a fox" });

test("all 15 Seedance endpoints: left out or \"auto\" is estimated, its units alone unverified and unknown; the longest named is exact and booked at the same hold", async () => {
  assert.equal(SEEDANCE.length, 15);
  for (const [endpoint, longest] of SEEDANCE) {
    assert.equal(FAL_VERIFIED_UNITS.has(endpoint), false, endpoint);
    const input = seedanceInput(endpoint);
    const named = await meterQuote("run_model", endpoint, { ...input, duration: longest }, "1000 tokens", 0.014);
    assert.equal(named.unpriceable, undefined, `${endpoint}: ${named.unpriceable}`);
    for (const form of [input, { ...input, duration: "auto" }]) {
      const left = await meterQuote("run_model", endpoint, form, "1000 tokens", 0.014);
      assert.equal(left.unpriceable, undefined, `${endpoint}: ${left.unpriceable}`);
      near(left.holdUsd, named.holdUsd, `${endpoint} ${JSON.stringify(form.duration)}: the same hold as ${longest} s`);
      assert.equal(left.estimatedLengths, 1, endpoint);
      assert.equal(left.chargeOf(completed({ video: { url: OUT, duration: 5 } })), null, endpoint);
      assert.equal(left.chargeOf(completed({ video: { url: OUT, duration: 5 } }, { billable_units: 10 })), null, `${endpoint}: small units, unverified`);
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
    assert.equal((await replay.turns()).length, 1, `${what}: booked once`);
    if (!exact) continue;
    const priced = await quote(endpoint, exact, unit, unitPrice);
    assert.ok(!priced.words.startsWith("estimated"), `${what}, named: ${priced.words}`);
    near(priced.usd, held.usd, `${what}: the duration named, the longest it takes, at the same figure`);
    const charged = await builtIn(endpoint, exact, unit, unitPrice, { cost: String(priced.usd) });
    near(charged.paid.spentUsd(), priced.usd, `${what}, named: charged at its quote`);
  }
});
