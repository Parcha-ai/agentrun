// jevWebDecider: the web decider a host builds for Jev from what it is handed (the TypeSafe key, jevProvider, Jev's price
// and a fetch), never from the process's environment: null gives none even with TYPESAFE_API_KEY set here. It pins
// JEV_MODEL; a Web given it as judge.decider ranks web_search's results. And a decision request's charge: the cap settles it at the cost the provider
// reported, never above its hold, or at the hold when it reported none (decisionPay's send tells its Pay), and the
// receipt's line for it says that same figure, never the hold it was charged below. jevProvider
// here is a fake factory over the scoring fake (fixtures/decide-runs.mjs); no socket leaves the machine.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import { decideWeb, scoringProvider, SCORES, TASK } from "./fixtures/decide-runs.mjs";

const SENTINEL = "ts-sentinel-web-0c1d2e3f4a5b";
const PRICE = { requestUsd: 0.0002 };

/** A jevProvider stand-in: what it was built with, and the scoring fake under Jev's id on TypeSafe's route. */
function fakeJevProvider(cost_usd = 0.0001, cost_basis = cost_usd === null ? "unknown" : "reported") {
  const built = [];
  const { asked, provider } = scoringProvider(SCORES);
  const decide = async (request, ctx) => ({ ...(await provider.decide(request, ctx)), cost_usd, cost_basis });
  return { built, asked, jevProvider: (options) => (built.push(options), { ...provider, id: "jev", needs: ["TYPESAFE_API_KEY"], decide }) };
}

test("jevWebDecider(null) gives no decider, even with TYPESAFE_API_KEY in this process's environment", (t) => {
  assert.equal(typeof web.jevWebDecider, "function", "web exports jevWebDecider");
  const before = process.env.TYPESAFE_API_KEY;
  process.env.TYPESAFE_API_KEY = SENTINEL;
  t.after(() => (before === undefined ? delete process.env.TYPESAFE_API_KEY : (process.env.TYPESAFE_API_KEY = before)));
  assert.equal(web.jevWebDecider(null), undefined, "no Jev was handed, so there is no decider: the environment's key is never read");
});

test("jevWebDecider builds Jev on the key, price and fetch it is handed: JEV_MODEL on every request; it gives the decider and its model", async () => {
  assert.equal(typeof web.jevWebDecider, "function", "web exports jevWebDecider");
  const jev = fakeJevProvider();
  const fetchGiven = async () => new Response("{}");
  const got = web.jevWebDecider({ key: "fake-test-key", jevProvider: jev.jevProvider, price: PRICE, fetch: fetchGiven });
  assert.deepEqual(Object.keys(got).sort(), ["decider", "model"]);
  assert.equal(got.model, "jev-1.14.0", "the model pin lives in the construction");
  assert.equal(got.model, web.JEV_MODEL);
  assert.deepEqual(jev.built, [{ apiKey: "fake-test-key", fetch: fetchGiven }], "jevProvider was given the handed key and fetch, nothing else");
  const w = decideWeb({ decider: got.decider });
  const { answer } = await w.search({ objective: "widgets delaware" }, { n: 4, task: TASK });
  assert.deepEqual(jev.asked.map(({ request }) => request.model), ["jev-1.14.0"], "the sift went out on jev-1.14.0");
  assert.deepEqual(answer.results.map((r) => r.relevance), [0.9, 0.21, 0.2, 0.05], "the results were reranked by relevance, every one kept");
  assert.match(answer.sift, /^jev ordered 4 results by relevance/);
  const bare = web.jevWebDecider({ key: "fake-test-key", jevProvider: jev.jevProvider, price: PRICE });
  assert.deepEqual(jev.built.at(-1), { apiKey: "fake-test-key" }, "with no fetch handed, none is passed");
  assert.equal(bare.model, web.JEV_MODEL);
});

/** A web on the fakes whose decider reports `cost_usd` for each request, its Pay filing each decision's hold and the
 *  charge it is told to settle at. */
async function chargesFor(cost_usd) {
  const jev = fakeJevProvider(cost_usd);
  const filed = [];
  const pay = async (fee, send) => {
    const sent = await send(fee.usd);
    if (fee.by === "jev") filed.push({ hold: fee.usd, charged: web.settledUsd(sent, fee.usd) });
    return web.settledCharge(sent, fee.usd);
  };
  const decider = web.deciderFrom(jev.jevProvider({ apiKey: "k" }), { price: PRICE });
  await decideWeb({ decider, pay }).search({ objective: "widgets delaware" }, { n: 4, task: TASK });
  return filed;
}

test("a decision request settles at the cost its provider reported, capped at its hold; at its hold when it reported none", async () => {
  const below = await chargesFor(0.00004);
  assert.equal(below.length, 1, "one sift request");
  assert.equal(below[0].hold, 0.0002);
  assert.equal(below[0].charged, 0.00004, "a reported cost below the hold is what the cap settles at");
  const above = await chargesFor(0.5);
  assert.equal(above[0].charged, 0.0002, "a reported cost above the hold settles at the hold, never more");
  const none = await chargesFor(null);
  assert.equal(none[0].charged, 0.0002, "no cost reported: the hold");
});

/** A search on the fakes whose decider reports `cost_usd` (on `cost_basis`) for each request: what its Pay was told to
 *  settle each decision request at, and the search's receipt. */
async function receiptFor(cost_usd, cost_basis) {
  const jev = fakeJevProvider(cost_usd, cost_basis);
  const charged = [];
  const pay = async (fee, send) => {
    const sent = await send(fee.usd);
    if (fee.by === "jev") charged.push(web.settledUsd(sent, fee.usd));
    return web.settledCharge(sent, fee.usd);
  };
  const decider = web.deciderFrom(jev.jevProvider({ apiKey: "k" }), { price: PRICE });
  const { receipt } = await decideWeb({ decider, pay }).search({ objective: "widgets delaware" }, { n: 4, task: TASK });
  return { charged, receipt, lines: receipt.cost.lines.filter((line) => line.by === "jev") };
}

test("a decision request's receipt line is what it was charged: the cost reported, capped at the hold; the hold when none", async () => {
  const below = await receiptFor(0.00004);
  assert.equal(below.lines.length, 1, `one Jev line: ${JSON.stringify(below.receipt.cost.lines)}`);
  assert.deepEqual(below.lines.map(({ usd, basis }) => ({ usd, basis })), [{ usd: 0.00004, basis: "the cost jev reported" }], "the line says what was charged, not the hold");
  assert.deepEqual(below.lines.map((line) => line.usd), below.charged, "the receipt and the cap's charge are one figure");
  assert.equal(below.receipt.cost.usd, Math.round(below.receipt.cost.lines.reduce((sum, line) => sum + line.usd, 0) * 1e6) / 1e6, "the receipt's total is its lines'");

  const estimated = await receiptFor(0.00003, "estimate");
  assert.deepEqual(estimated.lines.map(({ usd, basis }) => ({ usd, basis })), [{ usd: 0.00003, basis: "jev's cost as estimated (it reported none)" }]);

  const above = await receiptFor(0.5);
  assert.deepEqual(above.lines.map(({ usd, basis }) => ({ usd, basis })), [{ usd: 0.0002, basis: "the hold; the cost jev reported was $0.5" }], "a cost above the hold: the hold, and the line says why");
  assert.deepEqual(above.lines.map((line) => line.usd), above.charged);

  const none = await receiptFor(null);
  assert.equal(none.lines[0].usd, 0.0002, "no cost reported: the hold");
  assert.match(none.lines[0].basis, /^the most a request of \d+ bytes may cost at jev's price$/, "with the hold's own basis");
  assert.deepEqual(none.lines.map((line) => line.usd), none.charged);
});

test("decisionPay moves a line to its charge only once the cap's settle is written; one that failed keeps the hold, a $0 unbilled line too", async () => {
  const fee = { name: "jev's decision", by: "jev", usd: 0.0002, basis: "the most a request may cost at jev's price" };
  /** A Pay that sends, then says its settle landed (`booked`: the charge) or failed (the hold stands). */
  const payThat = (booked) => async (fee, send) => {
    const sent = await send(fee.usd);
    return booked ? web.settledCharge(sent, fee.usd) : { kind: "held", usd: fee.usd };
  };
  const answered = () => Promise.resolve("an answer");
  const reported = () => ({ usd: 0.00004, basis: "reported" });
  const refused = () => Promise.reject(Object.assign(new Error("bad request"), { code: "invalid_request" }));
  const lineOf = async (pay, send) => {
    const fees = new web.FeeLedger();
    await web.decisionPay(pay, fees)(fee, send, reported).catch(() => undefined);
    const lines = fees.lines();
    assert.equal(lines.length, 1, `one line: ${JSON.stringify(lines)}`);
    return { usd: lines[0].usd, basis: lines[0].basis };
  };
  assert.deepEqual(await lineOf(payThat(true), answered), { usd: 0.00004, basis: "the cost jev reported" }, "a settle written: the charge");
  assert.deepEqual(await lineOf(payThat(false), answered), { usd: 0.0002, basis: "the most a request may cost at jev's price; its settle failed, so the hold stands, not $0.00004 (the cost jev reported)" }, "a settle that failed: the hold, as the cap keeps it");
  assert.deepEqual(await lineOf(payThat(true), refused), { usd: 0, basis: "not billed (invalid_request)" }, "unbilled, its settle written: $0");
  assert.deepEqual(await lineOf(payThat(false), refused), { usd: 0.0002, basis: "the most a request may cost at jev's price; its settle failed, so the hold stands, not $0 (not billed (invalid_request))" }, "unbilled, its settle failed: the hold");
  assert.deepEqual(await lineOf(web.unmetered, answered), { usd: 0.00004, basis: "the cost jev reported" }, "no cap (unmetered): the charge, as before");
});
