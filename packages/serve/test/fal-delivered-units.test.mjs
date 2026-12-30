// A fal job charged at its quote (the gateway's stated charge, else its price) is lowered once to the units fal billed
// it, at the rate it was charged at: charge × min(1, billed / quoted), to the micro-dollar, never above the charge. Only a
// completed result stating a whole number of units, 1 or more, against units its input pinned counts: none, 0, a
// fraction or a word leaves the charge as it is. A replay, a later collect or a reclaimed claim takes no second report.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { runCap, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { bookedIn } from "../dist/paid-calls.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { FAL_COST_HEADER, FAL_PRICING, FAL_PRICING_PATH, FAL_UNITS_QUOTE_MS, falJob } from "../dist/fal-gateway.js";
import { falMeter } from "../dist/fal-price.js";
import { journalEntries } from "../dist/runner/journal-reader.js";
import { usageLinesOf, withoutModelKeyed } from "../dist/run-usage.js";
import { bookedSpend, costWordsOf } from "../dist/runner/metrics.js";

const KEY = "sk-run-key-delivered";
const MODEL = "fal-ai/flux/schnell";
const APP = "fal-ai/flux";
const REQ = "7d1e2f3a-4b5c-4d6e-8f7a-9b0c1d2e3f4a";
/** The pin: 14142×14142 × 4 is 764 megapixels at $0.003, a $2.292 charge; fal makes 16. */
const PIN = { prompt: "a lighthouse at dusk", image_size: { width: 14142, height: 14142 }, num_images: 4 };
const CHARGE = 2.292;
let bases = 0;
const baseOf = () => `https://gw-delivered-${(bases += 1)}.example`;
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const json = (body, status = 200, headers = {}) => () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const priceList = () => json({ prices: [{ endpoint_id: MODEL, unit_price: 0.003, unit: "megapixels", currency: "USD" }], next_cursor: null, has_more: false });
const work = () => localWorkspace(mkdtempSync(join(tmpdir(), "fal-delivered-")));
const NO_DEFAULT = { ruleFor: async () => ({ why: "is not read in this test" }), sizeFor: async () => ({ why: "states no default for its input's image_size" }), worstFor: async () => ({ why: "is not read in this test" }) };
const units = (said) => (said === undefined ? {} : { "x-fal-billable-units": said });

/** A job of MODEL on `route` against a faux fal (the gateway, or fal's own queue), on a run's real ledger. `billed`: the
 *  units its result states (none: no header). `cost`: the charge the gateway states for the submit. `operator`: an
 *  operator's flat price for MODEL. `price`: how fal's price read answers. */
async function falRun({ route = "gateway", billed, resultStatus = 200, cost = route === "gateway" ? String(CHARGE) : undefined, operator, price = priceList(), input = PIN, lengths = NO_DEFAULT, capUsd = 10, store = memorySessionStore() } = {}) {
  const base = baseOf();
  const submit = route === "gateway" ? `${base}/fal-submit` : base;
  const results = `${route === "gateway" ? `${base}/fal-requests` : base}/${APP}/requests/${REQ}`;
  const pricing = `${route === "gateway" ? `${base}${FAL_PRICING_PATH}` : FAL_PRICING}?endpoint_id=${encodeURIComponent(MODEL)}`;
  const routes = {
    [`GET ${pricing}`]: price,
    [`POST ${submit}/${MODEL}`]: json({ request_id: REQ }, 200, cost === undefined ? {} : { [FAL_COST_HEADER]: cost }),
    [`GET ${results}/status`]: json({ status: "COMPLETED" }),
    [`GET ${results}`]: json({ images: [] }, resultStatus, units(billed)),
  };
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ method: init.method ?? "GET", url: String(url), body: init.body });
    const answer = routes[`${init.method ?? "GET"} ${url}`];
    return answer ? answer(init) : new Response(JSON.stringify({ detail: "no such route" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  const open = async () => runCap({ sessions: store, capUsd: () => capUsd, modelOf: () => undefined }).tools(await store.open(TOOL_SESSION));
  const paid = await open();
  const deps = { base, key: () => KEY, wait: async () => {}, fetch, work: work(), models: [MODEL], lengths, estimate: false, ...(route === "direct" ? { route } : {}), ...(operator === undefined ? {} : { prices: { prices: new Map([[MODEL, operator]]) } }) };
  const answer = await bookedIn({ call: "call-1", paid }, () => falJob({ model: MODEL, input }, deps));
  /** Collects the job again by its id (`billed`: what its result states now), on `on` (a reclaimed claim's ledger). */
  const collect = async (again, on = paid) => {
    routes[`GET ${results}`] = json({ images: [] }, 200, units(again));
    return bookedIn({ call: "collect", paid: on }, () => falJob({ model: MODEL, request_id: REQ }, deps));
  };
  const charges = async () => (await store.read(TOOL_SESSION)).filter((r) => r.kind === "runner.charge");
  return { answer, paid, open, collect, calls, charges, store, routes, pricing };
}

const ROWS = [
  ["16 units of 764: lowered to 16 × the rate charged", "16", 0.048],
  ["16 with spaces around it: a header value never keeps them, so it is 16", " 16 ", 0.048],
  ["7 units: rounded to the micro-dollar", "7", 0.021],
  ["the units quoted: the charge", "764", CHARGE],
  ["more units than quoted: never above the charge", "900", CHARGE],
  ["no units stated", undefined, CHARGE],
  ["0 units on a success", "0", CHARGE],
  ["a fraction of a unit", "16.5", CHARGE],
  ["a word", "sixteen", CHARGE],
  ["a sign", "-16", CHARGE],
  ["an exponent (1e1)", "1e1", CHARGE],
  ["a decimal point (16.0)", "16.0", CHARGE],
];

for (const route of ["gateway", "direct"]) {
  for (const [what, billed, expected] of ROWS) {
    test(`${route}: ${what}`, async () => {
      const { answer, paid, charges } = await falRun({ route, billed });
      assert.equal(answer.ok, true, `${what}: ${JSON.stringify(answer)}`);
      near(answer.usd, expected, `${what}: the answer's charge`);
      near(paid.spentUsd(), expected, `${what}: the run's spend`);
      assert.equal((await charges()).length, expected < CHARGE ? 1 : 0, `${what}: reports written`);
    });
  }

  test(`${route}: a replay, a later collect or a reclaimed claim takes no second report, up or down`, async () => {
    const { answer, paid, open, collect, charges, calls } = await falRun({ route, billed: "16" });
    near(answer.usd, 0.048, "lowered once");
    for (const again of ["8", undefined, "0", "900", "16"]) {
      const later = await collect(again);
      assert.equal(later.ok, true, JSON.stringify(later));
      near(paid.spentUsd(), 0.048, `a later collect stating ${again ?? "no"} units`);
    }
    const reclaimed = await open();
    near(reclaimed.spentUsd(), 0.048, "a reclaim reads the lowered charge");
    await collect("4", reclaimed);
    near(reclaimed.spentUsd(), 0.048, "a reclaimed claim's collect");
    assert.equal((await charges()).length, 1);
    assert.equal(calls.filter((c) => c.method === "POST").length, 1, "sent once");
  });

  test(`${route}: a later collect by request_id counts only whole units of 1 or more, then lowers it once`, async () => {
    const { answer, paid, collect, charges } = await falRun({ route });
    near(answer.usd, CHARGE, "no units on the first collect: the charge");
    for (const again of ["0", "16.5", "sixteen", "1e1", "16.0", undefined]) {
      await collect(again);
      near(paid.spentUsd(), CHARGE, `a later collect stating ${again ?? "no"} units`);
    }
    const later = await collect("16");
    near(later.usd, 0.048, "the later collect's answer");
    near(paid.spentUsd(), 0.048, "lowered once by the later collect");
    assert.equal((await charges()).length, 1);
  });

  test(`${route}: units on a success other than 200 leave the charge`, async () => {
    for (const status of [201, 203]) {
      const { answer, paid, charges } = await falRun({ route, billed: "16", resultStatus: status });
      assert.equal(answer.ok, true, `${status}: ${JSON.stringify(answer)}`);
      near(paid.spentUsd(), CHARGE, `a ${status} stating 16 units`);
      assert.equal((await charges()).length, 0, String(status));
    }
  });

  test(`${route}: with no units pinned by a quote, the charge stays as it is`, async () => {
    const { answer, paid, charges, store } = await falRun({ route, billed: "16", price: json({ error: { message: "upstream down" } }, 500) });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal((await charges()).length, 0);
    const turn = (await store.read(TOOL_SESSION)).find((r) => r.kind === "runner.turn");
    if (route === "gateway") near(paid.spentUsd(), CHARGE, "the gateway's stated charge");
    else assert.equal(turn.data.usd, null, "unknown, as before: no rate to read the units at");
    assert.equal(turn.data.awaitingCharge?.failedOnly, route === "gateway" ? true : undefined, "no receipt its result lowers it by");
  });
}

test("an operator's flat price below fal's quote: held at the quote, lowered from the charge at the rate its receipt names, fal's price read once before admission", async () => {
  const { answer, paid, charges, calls, pricing } = await falRun({ operator: 0.003, billed: "16" });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  near(answer.usd, 0.048, "lowered from the $2.292 charge, never from the $0.003 flat price");
  near(paid.spentUsd(), 0.048, "the run's spend");
  const [charge] = await charges();
  assert.equal(charge.data.overHoldUsd, undefined, "held at the $2.292 quote, so never past its hold");
  const reads = calls.flatMap((c, n) => (c.url === pricing ? [n] : []));
  assert.equal(reads.length, 1, "fal's quote is read once");
  assert.ok(reads[0] < calls.findIndex((c) => c.method === "POST"), "before admission");
  const plain = await falRun({ operator: 0.003 });
  near(plain.paid.spentUsd(), CHARGE, "no units: the charge");
  assert.equal(plain.calls.filter((c) => c.url.includes(FAL_PRICING_PATH)).length, 1, "fal's price read once, before admission");
});

// A quote that runs past its bound before admission is read once more as the result states its units (collect's lazy
// read), within the same bound: two bounds at most.
test("an operator-priced job whose units quote fails or runs past its bound keeps its charge, and the job is answered", { timeout: 2 * FAL_UNITS_QUOTE_MS + 10_000 }, async () => {
  const failed = await falRun({ operator: 0.003, billed: "16", price: json({ error: { message: "upstream down" } }, 500) });
  assert.equal(failed.answer.ok, true, JSON.stringify(failed.answer));
  near(failed.paid.spentUsd(), CHARGE, "a failed read: the charge");
  const hung = (init) => new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  const started = Date.now();
  const slow = await falRun({ operator: 0.003, billed: "16", price: hung });
  const took = Date.now() - started;
  assert.equal(slow.answer.ok, true, JSON.stringify(slow.answer));
  assert.equal(slow.answer.files.length, 0);
  near(slow.paid.spentUsd(), CHARGE, "a read past its bound: the charge");
  assert.ok(took < 2 * FAL_UNITS_QUOTE_MS + 2_000, `answered within its two bounds, before admission and at collect: ${took} ms`);
  assert.equal((await slow.charges()).length + (await failed.charges()).length, 0);
});

test("an operator-priced job naming no image_size has its units quoted at the model's default size, and is sent as given", async () => {
  const lengths = { ...NO_DEFAULT, sizeFor: async () => ({ size: "landscape_4_3" }) };
  const input = { prompt: "a lighthouse at dusk", num_images: 4 };
  const { answer, paid, calls } = await falRun({ operator: 0.003, cost: "0.012", billed: "2", input, lengths });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  near(answer.usd, 0.006, "4 quoted megapixels at the default size, 2 billed: $0.012 × 2/4");
  near(paid.spentUsd(), 0.006, "the run's spend");
  const sent = JSON.parse(calls.find((c) => c.method === "POST").body);
  assert.deepEqual(sent, input, "the submit body is the job as given: no size added");
});

test("the MCP route books a completed job at the units fal made (pin): its four 2048×2048 images, 16 megapixels", async () => {
  const ask = async (tool, args) => (assert.equal(tool, "get_pricing"), { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "megapixels", unit_price: 0.003, currency: "USD" }] } });
  const quote = await falMeter().quote("run_model", { endpoint_id: MODEL, input: PIN }, ask, new AbortController().signal);
  near(quote.holdUsd, CHARGE, "held at the 764 megapixels asked");
  assert.equal(quote.units, 764, "the units its input pins");
  const image = { url: "https://v3.fal.media/files/x/out.png", width: 2048, height: 2048, content_type: "image/png" };
  const reply = { structuredContent: { status: "completed", request_id: REQ, submission_replayed: false, endpoint_id: MODEL, billable_units: 16, result: { images: [image, image, image, image] } } };
  near(quote.chargeOf(reply), 0.048, "booked at the 16 fal made");
});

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

const CREDIT = 2.244;
const micros = (usd) => Math.round(usd * 1e6);

for (const route of ["gateway", "direct"]) test(`${route}: B4 through this half shows exactly one $2.244 credit, in the fields that feed ${route === "gateway" ? "no bill (the key's meter bills it)" : "the bill"}`, async () => {
  const lowered = await falRun({ route, billed: "16" });
  const kept = await falRun({ route });
  const [before, after] = [await billOf(kept.store), await billOf(lowered.store)];
  // Later collects and a reclaimed claim's take no second credit.
  await lowered.collect("16");
  await lowered.collect(undefined);
  await lowered.collect("8", await lowered.open());
  const again = await billOf(lowered.store);
  assert.deepEqual(again, after, "no second credit");
  assert.equal(micros(before.usd) - micros(after.usd), micros(CREDIT), "cost.usd: one $2.244 credit, to the micro-dollar");
  if (route === "gateway") {
    assert.deepEqual([before.keyed, after.keyed], [[CHARGE], [0.048]], "the run's own view of its on_model_key line");
    assert.deepEqual([before.toolsUsd, after.toolsUsd], [0, 0], "cost.tools_usd leaves the key's line out: this half takes nothing off what bills the job");
  } else {
    assert.deepEqual([before.keyed, after.keyed], [[], []], "no line on a model key");
    assert.equal(micros(before.toolsUsd) - micros(after.toolsUsd), micros(CREDIT), "cost.tools_usd, which bills the job: one $2.244 credit");
    assert.equal(after.toolsUsd, 0.048);
  }
});
