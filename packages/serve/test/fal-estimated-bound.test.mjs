// A fal job held at a length or frame size no one read is charged that hold, its estimate: a video's length, which is
// never read (H3 relight), a duration left to the model ("auto" or left out: LTX 2.5 by its rate table), and every
// Seedance 2.0 and 2.5 job, named duration included, by its token bound: its tokens follow the frame size fal renders,
// which no input states. Its quote's words start "estimated:", as an unread audio's do (fal-estimated-length.test.mjs).
// The estimate counts against the run's cap and is lowered once to fal's bill: the cost fal states ($0 included); else, on
// the MCP route, a length the model picked and its output states; else the units fal billed, only where its endpoint's
// unit basis is verified (fal-price.ts FAL_VERIFIED_UNITS) and they are at most its bound's, priced at the
// matching rate. A bill above the estimate is never booked: the charge is lowered, never raised. On the model gateway it
// is the charge the gateway states, else a known $0: the gateway bills the run's key for it. A duration an LTX job names,
// the longest too, is exact: held at the same figure and booked at it, as before. get_pricing, the gateway and fal's
// queue are fakes; no live fal call.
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
import { bookedSpend, costWordsOf } from "../dist/runner/metrics.js";
import { sessionSpendOf } from "@parcha/agentrun-kernel";
import { serve } from "./support.mjs";

const { falMeter, falQuote, FAL_VERIFIED_UNITS } = await import("../dist/fal-price.js");
const REQ = "5c1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4b";
const VIDEO = "https://v3b.fal.media/files/b/x/clip.mp4";
const IMAGE = "https://v3b.fal.media/files/b/x/a.png";
const OUT = "https://v3b.fal.media/files/b/x/out.mp4";
const signal = new AbortController().signal;
const text = (body) => ({ structuredContent: body, content: [{ type: "text", text: JSON.stringify(body) }] });
const NO_RULES = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "is not read in this test" }), worstFor: async () => ({ why: "is not read in this test" }) };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
/** The fal_estimate_kept lines written during test `t`. */
const keptLines = (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => { if (String(line).includes("fal_estimate_kept")) lines.push(String(line)); });
  return lines;
};
const micro = (n) => Math.round(n * 1e6) / 1e6;

const RELIGHT = "minimax/h3-max/relight";
const LTX = "lightricks/ltx-2.5/text-to-video/fast";
const SEEDANCE_20 = "bytedance/seedance-2.0/fast/text-to-video";
const SEEDANCE_25 = "bytedance/seedance-2.5/us/text-to-video";

// [what, endpoint, fal's unit, its unit price, the estimated input, the exact input at the same hold (none for a video's
// length, which no input names), the hold].
const CASES = [
  ["H3 relight, a video's length (never read)", RELIGHT, "units", 0.05, { video_url: VIDEO, reference_image_url: IMAGE }, undefined, 15 * 0.08],
  ["LTX 2.5 fast, duration left out", LTX, "units", 0.01, { prompt: "a fox" }, { prompt: "a fox", duration: 20 }, 20 * 0.13],
  ["LTX 2.5 fast, duration null", LTX, "units", 0.01, { prompt: "a fox", duration: null }, { prompt: "a fox", duration: 20 }, 20 * 0.13],
  ["Seedance 2.0 fast, duration left out", SEEDANCE_20, "1000 tokens", 0.0112, { prompt: "a fox" }],
  ["Seedance 2.0 fast, duration \"auto\"", SEEDANCE_20, "1000 tokens", 0.0112, { prompt: "a fox", duration: "auto" }],
  ["Seedance 2.5 /us/, duration left out", SEEDANCE_25, "1000 tokens", 0.0214, { prompt: "a fox" }],
  ["Seedance 2.0 fast, fixed length", SEEDANCE_20, "1000 tokens", 0.0112, { prompt: "a fox", duration: "15" }],
  ["Seedance 2.5 /us/, square", SEEDANCE_25, "1000 tokens", 0.0214, { prompt: "a fox", duration: 10, aspect_ratio: "1:1" }],
];

const askOf = (unit, unitPrice) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return text({ prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] });
};
const meterQuote = (tool, endpoint, input, unit, unitPrice, verifiedUnits) => falMeter({ onlyFalMedia: true, lengths: NO_RULES, ...(verifiedUnits ? { verifiedUnits } : {}) }).quote(tool, { endpoint_id: endpoint, input }, askOf(unit, unitPrice), signal);
const entry = (body) => ({ request_id: REQ, ...body });
const completed = (result, extra = {}) => text(entry({ status: "completed", result, ...extra }));

test("only the base and flash Seedance 2.5 and the Seedance 2.6 video endpoints have verified token units", () => {
  assert.deepEqual(FAL_VERIFIED_UNITS, new Set([
    "bytedance/seedance-2.5/image-to-video",
    "bytedance/seedance-2.5/reference-to-video",
    "bytedance/seedance-2.5/flash/text-to-video",
    "bytedance/seedance-2.5/flash/image-to-video",
    "bytedance/seedance-2.5/flash/reference-to-video",
    "bytedance/seedance-2.6/text-to-video",
    "bytedance/seedance-2.6/image-to-video",
    "bytedance/seedance-2.6/reference-to-video",
  ]));
});

for (const [path, billed, dollars] of [
  ["image-to-video", "87.086", 1.86364],
  ["reference-to-video", "216.9", 4.64166],
]) {
  for (const duration of ["auto", 10]) {
    test(`Seedance 2.5 ${path}, duration ${duration} books verified token units once on the direct route`, async () => {
      const endpoint = "bytedance/seedance-2.5/" + path;
      const direct = await builtIn(endpoint, { ...seedanceInput(endpoint), duration }, "1000 tokens", 0.0214, { route: "direct", billed });
      assert.equal(direct.answer.ok, true, JSON.stringify(direct.answer));
      assert.equal(micro(direct.paid.spentUsd()), dollars);
      await direct.collect("10");
      assert.equal(micro(direct.paid.spentUsd()), dollars);
      assert.equal((await direct.reports()).length, 1);
    });
  }
}

// ---- The fal MCP meter.

for (const [what, endpoint, unit, unitPrice, estimated, exact, hold] of CASES) {
  test(`fal MCP, ${what}: held as before and charged that estimate, lowered to a stated cost, never raised${exact ? "; the duration named at the same hold is booked at it" : ""}`, async (t) => {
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
    near(quote.chargeOf(completed(stated)), quote.holdUsd, "completed, no cost stated: its estimate");
    near(quote.chargeOf(completed(stated, { billable_units: 1 })), quote.holdUsd, "units alone, unverified: its estimate");
    near(quote.chargeOf(undefined), quote.holdUsd, "its reply lost after the call left: its estimate");
    near(quote.chargeOf(text(entry({ status: "failed", error: { type: "internal_error" } }))), quote.holdUsd, "failed, not on its input");
    near(quote.chargeOf(text(entry({ status: "failed", rejection: "content_policy" }))), quote.holdUsd, "refused on fal's content policy");
    assert.equal(quote.chargeOf(text(entry({ status: "failed", error: { type: "validation_error" } }))), 0, "its input refused");
    assert.equal(quote.chargeOf(text(entry({ status: "completed", submission_replayed: true }))), 0, "a replay");
    near(quote.chargeOf(completed({ ...stated, usage: { cost: 0.5 } })), 0.5, "a cost fal states lowers it");
    assert.equal(quote.chargeOf(completed({ ...stated, usage: { cost: 0 } })), 0, "a $0 cost fal states, as stated");
    const kept = keptLines(t);
    near(quote.chargeOf(completed({ ...stated, usage: { cost: quote.holdUsd + 1 } })), quote.holdUsd, "a cost above its estimate: never raised past it");
    assert.ok(kept.some((line) => line.includes("why=over_estimate")), `logged: ${JSON.stringify(kept)}`);
    const submitted = await meterQuote("submit_job", endpoint, estimated, unit, unitPrice);
    const [open] = submitted.openOf(text({ status: "submitted", request_id: REQ }));
    near(open.atHoldUsd, quote.holdUsd, "an open job no answer ends: its estimate");
    near(open.chargeOf(entry({ status: "completed", result: stated })), quote.holdUsd);
    near(open.chargeOf(entry({ status: "completed", result: { ...stated, usage: { cost: 0.5 } } })), 0.5, "a cost fal states lowers it");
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

test("fal MCP, LTX 2.5 fast with its duration left to the model: a length its output states is still booked, up to its hold; none is its estimate", async () => {
  const quote = await meterQuote("run_model", LTX, { prompt: "a fox" }, "units", 0.01);
  near(quote.holdUsd, 2.6, "held at 20 s at 1080p");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 8.04, fps: 25, num_frames: 201 } })), micro(9 * 0.13), "8.04 s: 9 whole seconds");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 40 } })), 2.6, "never over its hold");
  near(quote.chargeOf(completed({ video: { url: OUT, duration: 8.04 } }, { billable_units: 1 })), micro(9 * 0.13), "the length stated, as before, units beside it");
  near(quote.chargeOf(completed({ video: { url: OUT } })), 2.6, "no length stated: its estimate");
});

test("fal MCP, an endpoint whose units are verified: units at most its bound priced at its rate up to its hold; past it, its estimate; replayed, nothing", async () => {
  const verified = new Set([SEEDANCE_20]);
  const quote = await meterQuote("run_model", SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, verified);
  const { limitUsd, unitLimit, unitUsd } = quote.limits;
  assert.deepEqual({ limitUsd, unitLimit, unitUsd }, { limitUsd: quote.holdUsd, unitLimit: 425.25, unitUsd: 0.0112 });
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 100 })), 1.12, "100 of its 1,000-token units");
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: unitLimit })), quote.holdUsd, "at the bound: its hold");
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: unitLimit + 1 })), quote.holdUsd, "past the bound: they lower nothing, its estimate");
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 100000 })), quote.holdUsd, "a raw token count: past the bound");
  assert.equal(quote.chargeOf(text(entry({ status: "completed", submission_replayed: true, billable_units: 100 }))), 0, "a replay");
  near(quote.chargeOf(completed({ video: { url: OUT }, usage: { cost: 0 } }, { billable_units: 100 })), 0, "a stated $0 wins over its units");
  const named = await meterQuote("run_model", SEEDANCE_20, { prompt: "a fox", duration: "15" }, "1000 tokens", 0.0112, verified);
  near(named.chargeOf(completed({ video: { url: OUT } }, { billable_units: 100 })), 1.12, "a named duration still uses the verified output tokens");
});

test("no inferred alias: a verified id verifies itself alone, never a sibling path, prefix or the /us/ endpoint", async () => {
  for (const verified of [new Set(["bytedance/seedance-2.5/image-to-video"]), new Set(["bytedance/seedance-2.5"]), new Set(["bytedance/seedance-2.5/us"])]) {
    const quote = await meterQuote("run_model", "bytedance/seedance-2.5/us/image-to-video", { prompt: "a fox", image_url: IMAGE }, "1000 tokens", 0.0214, verified);
    assert.equal(quote.limits.unitUsd, undefined, [...verified].join());
    near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 87.086 })), quote.holdUsd, [...verified].join());
  }
});

// ---- The built-in fal tool, on a run's real ledger.

let bases = 0;
const baseOf = () => `https://gw-estimated-bound-${(bases += 1)}.example`;
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const appOf = (endpoint) => endpoint.split("/").slice(0, 2).join("/");
const guard = { lookup: async () => ["93.184.216.34"], fetchImpl: async () => new Response("Not here.", { status: 404 }) };
const videoOf = (seconds) => ({ url: OUT, ...(seconds === null ? {} : { duration: seconds }) });

/** One job of `endpoint` on `route` ("gateway" or "direct"), its submit answered with `cost` (the gateway's stated charge,
 *  none when undefined) and its result with `billed` units, `resultCost`, the cost fal's result states (none when
 *  undefined), and a video of `length` seconds (none when null); `verifiedUnits` the verified set. */
async function builtIn(endpoint, input, unit, unitPrice, { route = "gateway", cost, billed, resultCost, verifiedUnits, lost, length = 5, first } = {}) {
  const base = route === "gateway" ? baseOf() : FAL_QUEUE_DIRECT;
  const submit = route === "gateway" ? `${base}/fal-submit` : base;
  const results = `${route === "gateway" ? `${base}/fal-requests` : base}/${appOf(endpoint)}/requests/${REQ}`;
  const pricing = `${route === "gateway" ? `${base}${FAL_PRICING_PATH}` : FAL_PRICING}?endpoint_id=${encodeURIComponent(endpoint)}`;
  const routes = {
    [`GET ${pricing}`]: json({ prices: [{ endpoint_id: endpoint, unit_price: unitPrice, unit, currency: "USD" }], next_cursor: null, has_more: false }),
    [`POST ${submit}/${endpoint}`]: json({ request_id: REQ }, 200, cost === undefined ? {} : { [FAL_COST_HEADER]: cost }),
    [`GET ${results}/status`]: json({ status: first === "pending" ? "IN_PROGRESS" : "COMPLETED" }),
    [`GET ${results}`]: first === "503" ? json({ detail: "busy" }, 503) : json({ video: videoOf(length), ...(resultCost === undefined ? {} : { usage: { cost: resultCost } }) }, 200, billed === undefined ? {} : { "x-fal-billable-units": billed }),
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
  const deps = { base, key: () => (route === "gateway" ? "sk-run-key-bound" : "fal-server-key-bound"), wait: async () => {}, fetch, work: localWorkspace(mkdtempSync(join(tmpdir(), "fal-bound-"))), models: [endpoint], lengths: NO_RULES, guard, ...(verifiedUnits ? { verifiedUnits } : {}), ...(route === "direct" ? { route } : {}), ...(first === "pending" ? { deadlineMs: 0 } : {}) };
  const answer = await bookedIn({ call: "call-1", paid: counted }, () => falJob({ model: endpoint, input }, deps));
  const turns = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.turn");
  const reports = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
  /** Collects the job again by its id, its result now stating `again` units and `seconds`, on `on` (a later claim's
   *  ledger, or another run's), and the cost it states (`stated`, none when undefined). */
  const collect = async (again, on = counted, seconds = length, stated) => {
    routes[`GET ${results}/status`] = json({ status: "COMPLETED" });
    routes[`GET ${results}`] = json({ video: videoOf(seconds), ...(stated === undefined ? {} : { usage: { cost: stated } }) }, 200, again === undefined ? {} : { "x-fal-billable-units": again });
    return bookedIn({ call: "collect", paid: on }, () => falJob({ model: endpoint, request_id: REQ }, deps));
  };
  /** Collects another job of the same run by its own id `id`, its result stating `stated` as its cost. */
  const collectOther = async (id, stated) => {
    const other = results.replace(REQ, id);
    routes[`GET ${other}/status`] = json({ status: "COMPLETED" });
    routes[`GET ${other}`] = json({ video: videoOf(null), usage: { cost: stated } });
    return bookedIn({ call: "other", paid: counted }, () => falJob({ model: endpoint, request_id: id }, deps));
  };
  return { answer, paid, open, admits, turns, reports, collect, collectOther, store };
}

/** `store`'s paid steps as the run's journal reads them back (journal-reader.ts, which folds each charge into its turn). */
async function journalOf(store) {
  const rows = (await store.read(TOOL_SESSION)).map((r, at) => ({ id: String(at + 10), conversationId: 9, kind: r.kind, data: r.data }));
  const key = { id: "1", conversationId: 1, kind: "agentrun.session.key", data: { key: TOOL_SESSION, conversation: 9 } };
  return journalEntries({
    scanConversations: async () => ({ items: [{ id: 1 }, { id: 9 }] }),
    scanEntries: async ({ conversationId }) => ({ items: conversationId === 1 ? [key] : rows }),
  });
}

/** Every reader of a run's spend: the ledger and the cap, the run's usage line (its final debit, as the host bills it),
 *  the run read's tools_usd (bookedSpend), the session's cost and spend as a reader of its records sums them, and the
 *  ledger a restart reads back from them. */
async function readersAgree(run, usd, what, { restart = true } = {}) {
  near(run.paid.spentUsd(), usd, `${what}: the ledger`);
  near(run.paid.capSpentUsd(), usd, `${what}: the cap`);
  const [line] = await linesOf(run.store);
  near(line.usd, usd, `${what}: the usage line, the final debit`);
  near(costWordsOf([bookedSpend(await journalOf(run.store), "paid")]).usd, usd, `${what}: the run read's tools_usd`);
  const read = sessionSpendOf(await run.store.read(TOOL_SESSION));
  near(read.cost.usd, usd, `${what}: the session's cost`);
  near(read.spentUsd, usd, `${what}: the session's spend`);
  // A restart's ledger is a newer writer: the run's own ledger writes nothing after it.
  if (restart) near((await run.open()).spentUsd(), usd, `${what}: a restart's ledger`);
}

/** The run's usage lines over `store`'s paid steps, as an ended run's read gives them. */
async function linesOf(store) {
  const all = await journalOf(store);
  return usageLinesOf(all, { model: { provider: "agent-model", modelId: "gpt-5-mini" } }, new Map(), { rows: [], at: 0 }, [], all, { ended: true }).lines.filter((line) => line.meter === "tools");
}

for (const [what, endpoint, unit, unitPrice, estimated, exact] of CASES) {
  for (const [route, cost, booked] of [
    ["the gateway, no cost header (the key's meter bills it)", undefined, 0],
    ["the gateway, a $0 cost header", "0", 0],
    ["the gateway, a $1.50 cost header", "1.5", 1.5],
    ["fal's own queue (direct: no charge stated)", undefined, "estimate"],
  ]) {
    test(`built-in fal tool on ${route}, ${what}: admitted at its hold, never refused, booked once at ${booked === "estimate" ? "its estimate" : `$${booked}`}${exact ? "; the duration named at its hold" : ""}`, async () => {
      const direct = route.startsWith("fal's own");
      const quote = await meterQuote("run_model", endpoint, estimated, unit, unitPrice);
      const run = await builtIn(endpoint, estimated, unit, unitPrice, { route: direct ? "direct" : "gateway", cost, length: null });
      assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
      assert.equal(run.admits.length, 1);
      near(run.admits[0].holdUsd, quote.holdUsd, "the cap's hold, as before");
      const turns = await run.turns();
      assert.equal(turns.length, 1, "booked once");
      if (booked === "estimate") {
        near(turns[0].data.usd, quote.holdUsd, "charged its estimate");
        near(run.paid.spentUsd(), quote.holdUsd, "the run's spend counts it");
        assert.equal(turns[0].data.awaitingCharge.ceilingUsd, turns[0].data.usd, "its receipt may lower it, never above it");
        assert.deepEqual(turns[0].data.awaitingCharge.limitUsd, quote.holdUsd, "its receipt names the reserved dollars");
        assert.equal(turns[0].data.awaitingCharge.unitLimit, quote.limits.unitLimit, "and its bound's units");
        assert.equal(turns[0].data.awaitingCharge.unitUsd, undefined, "no verified rate");
        assert.equal((await run.reports()).length, 0, "fal's result stated nothing that lowers it");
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

test("built-in fal tool, fal's own queue: an estimated job with no cost and no collectable units is billed its estimate, never absorbed; on the gateway, a known $0", async () => {
  const direct = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", length: null });
  const [line] = await linesOf(direct.store);
  assert.deepEqual({ absorbed: line.absorbed, billable: line.billable }, { absorbed: undefined, billable: true });
  near(line.usd, 2.6, "its estimate, billed");
  const gateway = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "gateway" });
  const [keyed] = await linesOf(gateway.store);
  assert.deepEqual({ absorbed: keyed.absorbed, usd: keyed.usd, on_model_key: keyed.on_model_key }, { absorbed: undefined, usd: 0, on_model_key: true }, "known: nothing held back for it");
});

for (const [resultCost, booked, reports] of [[0.5, 0.5, 1], [0, 0, 1], [9, 2.6, 0]]) {
  test(`built-in fal tool on fal's own queue, LTX 2.5 fast left to the model, fal's result stating $${resultCost}: charged its estimate on the cap, then ${reports ? `lowered once to $${booked}` : "never raised past it"}`, async (t) => {
    const kept = keptLines(t);
    const run = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", resultCost, length: null });
    assert.equal(kept.some((line) => line.includes("why=over_estimate")), reports === 0, `a bill above its estimate is logged: ${JSON.stringify(kept)}`);
    assert.equal(run.answer.ok, true, JSON.stringify(run.answer));
    near(run.admits[0].holdUsd, 2.6, "admitted at its estimate");
    near((await run.turns())[0].data.usd, 2.6, "booked at its estimate first");
    near(run.paid.spentUsd(), booked, reports ? "lowered to fal's bill" : "a bill above it: its estimate");
    assert.equal((await run.reports()).length, reports);
    await run.collect();
    assert.equal((await run.reports()).length, reports, "collected again: one correction at most");
    near(run.paid.spentUsd(), booked, "collected again");
  });
}

for (const [route, booked] of [["gateway", 0], ["direct", null]]) {
  for (const lost of ["5xx", "thrown"]) {
    test(`built-in fal tool (${route}), LTX 2.5 fast left to the model, its submit's answer lost (${lost}): ${booked === null ? "unknown, as any job's lost answer" : "a known $0 on the run's key"}; the duration named, unknown`, async () => {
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

test("built-in fal tool on fal's own queue, LTX 2.5 fast left to the model: the length its output states lowers its estimate once, at the rate it was held at, never above it; Seedance's states none", async () => {
  const five = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", length: 5 });
  assert.equal(five.answer.ok, true, JSON.stringify(five.answer));
  near((await five.turns())[0].data.usd, 2.6, "booked at its estimate first");
  near(five.paid.spentUsd(), 0.65, "5 s at $0.13 a second, lowered from its estimate");
  assert.deepEqual((await five.reports()).map((r) => r.data.usd), [0.65]);
  await five.collect();
  assert.equal((await five.reports()).length, 1, "collected again: one correction");
  const long = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", length: 30 });
  near(long.paid.spentUsd(), 2.6, "30 s past its 20 s bound: its estimate, never raised");
  assert.equal((await long.reports()).length, 0);
  const seedance = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", length: 5 });
  const [held] = (await seedance.turns()).map((t) => t.data.usd);
  near(seedance.paid.spentUsd(), held, "fal bills its tokens: a stated length is never read as them");
  assert.equal((await seedance.reports()).length, 0);
});

// After each way the built-in tool lowers an estimate on fal's own queue (its first read done, or a later collection by its
// id after a first read that ended pending or on a 503), every reader bills the lowered figure, a restart's ledger too.
for (const first of ["done", "pending", "503"]) {
  for (const [said, stated, seconds, usd] of [["a stated $0", 0, null, 0], ["a stated $0.4", 0.4, null, 0.4], ["a stated 5 s", undefined, 5, 0.65]]) {
    test(`built-in fal tool on fal's own queue, LTX 2.5 fast left to the model, first read ${first}, lowered by ${said}: every reader bills $${usd}`, async () => {
      const run = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", length: first === "done" ? seconds : null, ...(first === "done" ? (stated === undefined ? {} : { resultCost: stated }) : { first }) });
      assert.equal(run.answer.ok, first === "done");
      if (first !== "done") {
        await readersAgree(run, 2.6, "its first read ended without a result: its estimate", { restart: false });
        await run.collect(undefined, undefined, seconds, stated);
      }
      await readersAgree(run, usd, "lowered");
      await run.collect(undefined, await run.open(), seconds, stated);
      assert.deepEqual((await run.reports()).map((r) => r.data.usd), [usd], "once, after a restart too");
      await readersAgree(run, usd, "collected again after a restart");
    });
  }
}

// A report lowers only the job whose receipt names its request id: another job of the same run, collected by its own id at
// a stated $0, lowers nothing here, on the claim that booked the estimate or on the next.
const OTHER_REQ = "6d2f3a4b-5c6d-4e7f-8a9b-0c1d2e3f4a5c";
for (const [what, endpoint, input, unitPrice, held] of [["LTX 2.5 fast left to the model", LTX, { prompt: "a fox" }, 0.01, 2.6], ["H3 relight", RELIGHT, { video_url: VIDEO, reference_image_url: IMAGE }, 0.05, 1.2]]) {
  test(`built-in fal tool on fal's own queue, ${what}: another request id's $0 report in the same run lowers nothing`, async () => {
    const run = await builtIn(endpoint, input, "units", unitPrice, { route: "direct", length: null });
    near(run.paid.spentUsd(), held, "charged its estimate");
    await run.collectOther(OTHER_REQ, 0);
    near(run.paid.spentUsd(), held, "another job's $0: still its estimate");
    near((await run.open()).spentUsd(), held, "and on the next claim");
    assert.equal((await run.reports()).length, 0, "no correction");
  });
}

// A job whose length arrives on a later collection by its id alone (its first read named none, ended pending past the
// deadline, or failed with a 503): its receipt's length price lowers it the same, once, on this ledger or a fresh one
// over the same store (a restart), and never on another run's.
for (const first of ["no length", "pending", "503"]) {
  test(`built-in fal tool on fal's own queue, LTX 2.5 fast left to the model, first read ${first}: a later collection by its id stating 5 s lowers $2.60 to $0.65 once; 30 s keeps it; another run lowers nothing`, async () => {
    const run = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", length: null, ...(first === "no length" ? {} : { first }) });
    if (first !== "no length") assert.equal(run.answer.ok, false, "its first read ends without a result");
    const [turn] = (await run.turns()).map((t) => t.data);
    near(turn.usd, 2.6, "charged its estimate");
    assert.deepEqual({ ceilingUsd: turn.awaitingCharge.ceilingUsd, secondUsd: turn.awaitingCharge.secondUsd, leastSeconds: turn.awaitingCharge.leastSeconds }, { ceilingUsd: 2.6, secondUsd: 0.13, leastSeconds: 0 }, "its receipt carries its length price");
    const other = memorySessionStore();
    const otherPaid = await runCap({ sessions: other, capUsd: () => 50, modelOf: () => undefined }).tools(await other.open(TOOL_SESSION));
    await run.collect(undefined, otherPaid, 5);
    near(run.paid.spentUsd(), 2.6, "another run's collection of the same id lowers nothing here");
    assert.equal(otherPaid.spentUsd(), 0, "nor books anything there");
    assert.equal((await run.reports()).length, 0);
    assert.equal((await run.collect(undefined, undefined, 5)).ok, true);
    near(run.paid.spentUsd(), 0.65, "5 s at $0.13 a second");
    await run.collect(undefined, undefined, 5);
    await run.collect(undefined, await run.open(), 5);
    assert.deepEqual((await run.reports()).map((r) => r.data.usd), [0.65], "once, collected again and after a restart too");
    near((await run.open()).spentUsd(), 0.65, "a restart reads the same");
    const long = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route: "direct", length: null, ...(first === "no length" ? {} : { first }) });
    await long.collect(undefined, undefined, 30);
    near(long.paid.spentUsd(), 2.6, "30 s, past its bound: never raised");
    assert.equal((await long.reports()).length, 0);
  });
}

for (const route of ["gateway", "direct"]) {
  test(`built-in fal tool (${route}), LTX 2.5 fast left to the model: fal's billed units alone, unverified, lower nothing, collected again too; the duration named stays at its hold`, async () => {
    const left = await builtIn(LTX, { prompt: "a fox" }, "units", 0.01, { route, billed: "100", length: null });
    assert.equal(left.answer.ok, true, JSON.stringify(left.answer));
    assert.equal(left.answer.billable_units, 100);
    assert.equal((await left.turns())[0].data.usd, route === "direct" ? 2.6 : 0, route === "direct" ? "its estimate" : "the gateway's: $0");
    assert.equal((await left.collect("100")).ok, true);
    assert.equal((await left.reports()).length, 0, "no report: units alone lower nothing");
    near(left.paid.spentUsd(), route === "direct" ? 2.6 : 0, "still its estimate");
    const named = await builtIn(LTX, { prompt: "a fox", duration: 20 }, "units", 0.01, { route, billed: "100" });
    near(named.paid.spentUsd(), 2.6, "at its hold, whatever units fal states, as before");
    assert.equal((await named.reports()).length, 0);
  });
}

test("built-in fal tool on fal's own queue, an endpoint whose units are verified: units under the bound lower its estimate once; at it or past it, its estimate; a later claim lowers the same, once", async () => {
  const verified = new Set([SEEDANCE_20]);
  const under = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", billed: "100", verifiedUnits: verified });
  assert.equal(under.answer.ok, true, JSON.stringify(under.answer));
  const [receipt] = (await under.turns()).map((t) => t.data.awaitingCharge);
  assert.deepEqual({ unitUsd: receipt.unitUsd, unitLimit: receipt.unitLimit, ceilingUsd: receipt.ceilingUsd }, { unitUsd: 0.0112, unitLimit: 425.25, ceilingUsd: receipt.limitUsd });
  near(under.paid.spentUsd(), 1.12, "100 units at its rate, lowered from its estimate");
  assert.equal((await under.reports()).length, 1);
  await under.collect("10");
  assert.equal((await under.reports()).length, 1, "collected again: one correction");
  const at = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", billed: "425.25", verifiedUnits: verified });
  near(at.paid.spentUsd(), receipt.limitUsd, "at the bound: its estimate, the reserved dollars");
  assert.equal((await at.reports()).length, 0, "nothing below its estimate: no report");
  const over = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", billed: "425250", verifiedUnits: verified });
  assert.equal((await over.reports()).length, 0, "a raw token count, past the bound: no report");
  near((await over.turns())[0].data.usd, receipt.limitUsd, "its estimate");
  const later = await builtIn(SEEDANCE_20, { prompt: "a fox" }, "1000 tokens", 0.0112, { route: "direct", verifiedUnits: verified });
  const next = await later.open();
  await later.collect("100", next);
  near(next.spentUsd(), 1.12, "a later claim's ledger: 100 units at its rate");
  await later.collect("100", await later.open());
  assert.equal((await later.reports()).length, 1, "replayed on another claim: one correction");
});

// ---- Every Seedance endpoint whose units are not verified (fal-seedance-tokens.test.mjs has 2.6 and 2.5 flash): the duration left to the model against the longest one named.

const SEEDANCE = [
  ...["fast", "mini"].flatMap((tier) => ["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/${tier}/${path}`, "15"])),
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.0/us/${path}`, "15"]),
  ...["text-to-video", "image-to-video", "reference-to-video"].map((path) => [`bytedance/seedance-2.5/us/${path}`, "30"]),
];
const seedanceInput = (endpoint) => (endpoint.endsWith("image-to-video") ? { prompt: "a fox", image_url: IMAGE } : endpoint.endsWith("reference-to-video") ? { prompt: "a fox", image_urls: [IMAGE] } : { prompt: "a fox" });

test("all 12 Seedance endpoints with unverified units: left out, \"auto\" or the longest named is estimated and charged that estimate, its units alone unverified, lowered to a stated cost", async () => {
  assert.equal(SEEDANCE.length, 12);
  for (const [endpoint, longest] of SEEDANCE) {
    assert.equal(FAL_VERIFIED_UNITS.has(endpoint), false, endpoint);
    const input = seedanceInput(endpoint);
    const named = await meterQuote("run_model", endpoint, { ...input, duration: longest }, "1000 tokens", 0.014);
    assert.equal(named.unpriceable, undefined, `${endpoint}: ${named.unpriceable}`);
    for (const form of [input, { ...input, duration: "auto" }, { ...input, duration: longest }]) {
      const left = await meterQuote("run_model", endpoint, form, "1000 tokens", 0.014);
      assert.equal(left.unpriceable, undefined, `${endpoint}: ${left.unpriceable}`);
      near(left.holdUsd, named.holdUsd, `${endpoint} ${JSON.stringify(form.duration)}: the same hold as ${longest} s`);
      assert.equal(left.estimatedLengths, 1, endpoint);
      near(left.chargeOf(completed({ video: { url: OUT, duration: 5 } })), named.holdUsd, endpoint);
      near(left.chargeOf(completed({ video: { url: OUT, duration: 5 } }, { billable_units: 10 })), named.holdUsd, `${endpoint}: small units, unverified, lower nothing`);
    }
    assert.equal(named.chargeOf(completed({ usage: { cost: 0 } })), 0, endpoint);
    near(named.chargeOf(completed({ usage: { cost: 0.25 } })), 0.25, endpoint);
  }
});

test("Seedance 2.5 /us/ image-to-video, a named 10 s at 720p and 1:1: estimated at $6.0669, the widest frame's tokens, lowered once to fal's bill", async (t) => {
  const endpoint = "bytedance/seedance-2.5/us/image-to-video";
  const input = { prompt: "a fox", image_url: IMAGE, duration: 10, resolution: "720p", aspect_ratio: "1:1" };
  assert.equal(FAL_VERIFIED_UNITS.has(endpoint), false, "its unit basis is not verified");
  const admitted = await falQuote(endpoint, input, { unit: "1000 tokens", unitPrice: 0.0214 });
  assert.equal(admitted.usd, 6.0669, admitted.words);
  assert.match(admitted.words, /^estimated: /, "a named duration's quote is an estimate");
  const quote = await meterQuote("run_model", endpoint, input, "1000 tokens", 0.0214);
  near(quote.holdUsd, 6.0669, "held at 283.5 thousand tokens at $0.0214");
  assert.equal(quote.estimatedLengths, 1);
  near(quote.chargeOf(completed({ video: { url: OUT } })), 6.0669, "neither cost nor units: its estimate");
  near(quote.chargeOf(completed({ video: { url: OUT } }, { billable_units: 87.086 })), 6.0669, "units alone, unverified: its estimate");
  near(quote.chargeOf(completed({ video: { url: OUT }, usage: { cost: 1.86364 } })), 1.86364, "a stated cost lowers it");
  assert.equal(quote.chargeOf(completed({ video: { url: OUT }, usage: { cost: 0 } })), 0, "a stated $0 wins");
  const kept = keptLines(t);
  near(quote.chargeOf(completed({ video: { url: OUT }, usage: { cost: 9 } })), 6.0669, "a higher bill keeps its estimate");
  assert.ok(kept.some((line) => line.includes("why=over_estimate")), `logged: ${JSON.stringify(kept)}`);
  const [open] = (await meterQuote("submit_job", endpoint, input, "1000 tokens", 0.0214)).openOf(text({ status: "submitted", request_id: REQ }));
  near(open.atHoldUsd, 6.0669, "an open job no answer ends: its estimate");
  near(open.chargeOf(entry({ status: "completed", result: { video: { url: OUT }, usage: { cost: 1.86364 } } })), 1.86364, "a stated cost lowers it");
});

// ---- POST /v2/fal/quote, and a proxy that charges on it, replayed through the built-in tool.

const OPERATOR = randomBytes(24).toString("hex");

test("POST /v2/fal/quote: each estimated job's words start \"estimated: \" at the same figure as before; the duration named does not; a proxy charging the estimate books it once, never refusing it", { timeout: 120_000 }, async (t) => {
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
    // The proxy charges the estimate the quote names and states it for the job: the run books it once.
    const replay = await builtIn(endpoint, estimated, unit, unitPrice, { cost: String(held.usd) });
    assert.equal(replay.answer.ok, true, `${what}: ${JSON.stringify(replay.answer)}`);
    near(replay.paid.spentUsd(), held.usd, what);
    assert.equal((await replay.collect()).ok, true, `${what}: collected again`);
    near(replay.paid.spentUsd(), held.usd, `${what}: collected again`);
    assert.equal((await replay.turns()).length, 1, `${what}: booked once`);
    if (!exact) continue;
    const priced = await quote(endpoint, exact, unit, unitPrice);
    assert.ok(!priced.words.startsWith("estimated"), `${what}, named: ${priced.words}`);
    near(priced.usd, held.usd, `${what}: the duration named, the longest it takes, at the same figure`);
    const charged = await builtIn(endpoint, exact, unit, unitPrice, { cost: String(priced.usd) });
    near(charged.paid.spentUsd(), priced.usd, `${what}, named: charged at its quote`);
  }
});
