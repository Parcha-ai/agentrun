// One fee ledger a call: a Pay says what the cap did with a request it sent (a Charge: never sent, billed at what, or its
// hold standing), told by its send what the request said (a Sent), and the call's FeeLedger, passed to each paid request,
// turns that into the request's line on the receipt. The money rule is web's one: billedStatus (a 2xx, a 408, a 5xx)
// and settledUsd (the cost said, never above the hold; the hold where none was said; $0 for one never billed).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import { exaClient } from "../dist/providers/exa.js";

const FEE = { name: "Parallel's search", by: "parallel", usd: 0.002, basis: "Parallel's list price" };
const LEAST = { ...FEE, name: "Firecrawl's scrape", by: "firecrawl", usd: 0.5, basis: "Firecrawl's most", least: { usd: 0.001, basis: "one page" } };
/** A Pay that holds `held` (the fee's price by default) and charges what `charge` says of the request's Sent. */
const payWith = (charge, held) => async (fee, send) => charge(await send(held ?? fee.usd), held ?? fee.usd);

test("billedStatus is web's one rule of what a provider may bill: a 2xx, a 408 or a 5xx", () => {
  assert.deepEqual([200, 204, 301, 400, 402, 404, 408, 429, 500, 503].map(web.billedStatus), [true, true, false, false, false, false, true, false, true, true]);
});

test("settledUsd: the cost said, never above the hold; the hold where none was said; $0 for an answer never billed", () => {
  assert.equal(web.settledUsd({ billed: true, cost: { usd: 0.001, basis: "said" } }, 0.002), 0.001);
  assert.equal(web.settledUsd({ billed: true, cost: { usd: 9, basis: "said" } }, 0.002), 0.002);
  assert.equal(web.settledUsd({ billed: true, cost: { usd: Number.NaN, basis: "said" } }, 0.002), 0.002);
  assert.equal(web.settledUsd({ billed: true }, 0.002), 0.002);
  assert.equal(web.settledUsd({ billed: false, cost: { usd: 0.001, basis: "said" } }, 0.002), 0);
  assert.equal(web.settledUsd({ unbilled: "ENOTFOUND" }, 0.002), 0);
});

test("settledCharge: unsent with why, or billed at settledUsd with the words its provider said", () => {
  assert.deepEqual(web.settledCharge({ unbilled: "ENOTFOUND" }, 0.002), { kind: "unsent", why: "ENOTFOUND" });
  assert.deepEqual(web.settledCharge({ billed: true, cost: { usd: 0.001, basis: "said" } }, 0.002), { kind: "billed", usd: 0.001, basis: "said" });
  assert.deepEqual(web.settledCharge({ billed: true }, 0.002), { kind: "billed", usd: 0.002 });
  assert.deepEqual(web.settledCharge({ billed: false, cost: { usd: 0.001, basis: "said" } }, 0.002), { kind: "billed", usd: 0 });
});

test("unmetered sends at the fee's price and answers a Charge; one with no price here is sent at $0, never refused", async () => {
  const told = [];
  assert.deepEqual(await web.unmetered(FEE, async (held) => (told.push(held), { billed: true, cost: { usd: 0.001, basis: "said" } })), { kind: "billed", usd: 0.001, basis: "said" });
  assert.deepEqual(told, [0.002]);
  assert.deepEqual(await web.unmetered(FEE, async () => ({ unbilled: "stopped" })), { kind: "unsent", why: "stopped" });
  const unpriced = [];
  assert.deepEqual(await web.unmetered({ ...FEE, usd: 0, unpriced: true }, async (held) => (unpriced.push(held), { billed: true, cost: { usd: 0.004, basis: "twice its billed cost", pastHold: true } })), { kind: "billed", usd: 0.004, basis: "twice its billed cost" });
  assert.deepEqual(unpriced, [0], "sent, held at $0");
});

test("a FeeLedger's line is the request's hold until its Pay says what the cap charged, then that charge in its words", async () => {
  const fees = new web.FeeLedger();
  let seen;
  const charged = await fees.pay(payWith(web.settledCharge), FEE, async () => {
    seen = fees.lines();
    return { billed: true, cost: { usd: 0.001, basis: "the URLs Parallel billed" } };
  });
  assert.deepEqual(seen, [FEE], "on the receipt at its hold while it is out");
  assert.deepEqual(charged, { kind: "billed", usd: 0.001, basis: "the URLs Parallel billed" });
  assert.deepEqual(fees.lines(), [{ ...FEE, usd: 0.001, basis: "the URLs Parallel billed" }]);
  fees.lines().pop();
  assert.equal(fees.lines().length, 1, "lines() is a copy");
});

test("a FeeLedger's line: billed with no words of its provider's stays the fee", async () => {
  const fees = new web.FeeLedger();
  await fees.pay(payWith(web.settledCharge), FEE, async () => ({ billed: true }));
  assert.deepEqual(fees.lines(), [FEE]);
});

test("a FeeLedger's line: a Pay of a caller's own that bills less than the hold, with no words, is at what it billed", async () => {
  const fees = new web.FeeLedger();
  await fees.pay(async (fee, send) => (await send(fee.usd), { kind: "billed", usd: 0.0005 }), FEE, async () => ({ billed: true }));
  assert.deepEqual(fees.lines(), [{ ...FEE, usd: 0.0005 }], "the fee's words, at what the cap booked");
  const over = new web.FeeLedger();
  await over.pay(async (fee, send) => (await send(fee.usd), { kind: "billed", usd: 9 }), FEE, async () => ({ billed: true }));
  assert.deepEqual(over.lines(), [FEE], "never above the hold");
});

test("a FeeLedger's line for an answer its provider does not bill (a 4xx) is what the cap booked, $0, saying why", async () => {
  const fees = new web.FeeLedger();
  await fees.pay(payWith(web.settledCharge), FEE, async () => ({ billed: false, why: "Exa answered 404, which it does not bill" }));
  await fees.pay(payWith(web.settledCharge), FEE, async () => ({ billed: false }));
  assert.deepEqual(fees.lines(), [
    { ...FEE, usd: 0, basis: "not billed (Exa answered 404, which it does not bill)" },
    { ...FEE, usd: 0, basis: "not billed (its provider does not bill this answer)" },
  ]);
});

test("a FeeLedger's line for a request never sent is $0, saying why", async () => {
  const fees = new web.FeeLedger();
  await fees.pay(payWith(web.settledCharge), FEE, async () => ({ unbilled: "ENOTFOUND" }));
  await fees.pay(payWith(web.settledCharge), FEE, async () => ({ unbilled: "invalid_request" }), "decision");
  assert.deepEqual(fees.lines(), [{ ...FEE, usd: 0, basis: "not billed (not sent: ENOTFOUND)" }, { ...FEE, usd: 0, basis: "not billed (invalid_request)" }]);
});

test("a FeeLedger's line for a settle that failed is the hold, saying so and what it would have been", async () => {
  const fees = new web.FeeLedger();
  const held = async (fee, send) => (await send(fee.usd), { kind: "held", usd: fee.usd });
  await fees.pay(held, FEE, async () => ({ billed: true, cost: { usd: 0.001, basis: "said" } }));
  await fees.pay(held, FEE, async () => ({ unbilled: "ECONNREFUSED" }));
  await fees.pay(held, FEE, async () => ({ billed: true }));
  await fees.pay(held, FEE, async () => ({ billed: true, cost: { usd: 0.001, basis: "said" } }), "decision");
  await fees.pay(held, FEE, async () => ({ unbilled: "invalid_request" }), "decision");
  await fees.pay(held, FEE, async () => ({ billed: true }), "decision");
  const stands = `${FEE.basis}; its settle failed, so the hold stands`;
  assert.deepEqual(fees.lines().map(({ usd, basis }) => [usd, basis]), [
    [0.002, `${stands} (said)`],
    [0.002, `${stands}, not $0 (not sent: ECONNREFUSED)`],
    [0.002, FEE.basis],
    [0.002, `${stands}, not $0.001 (said)`],
    [0.002, `${stands}, not $0 (not billed (invalid_request))`],
    [0.002, `${stands}, not $0.002 (${FEE.basis})`],
  ]);
});

test("a FeeLedger's line for a fee held at less is what the cap held, never the fee's least; a send that throws leaves its hold", async () => {
  const fees = new web.FeeLedger();
  await fees.pay(payWith(web.settledCharge, 0.1), LEAST, async () => ({ billed: true }));
  await assert.rejects(fees.pay(payWith(web.settledCharge), FEE, async () => { throw new Error("reset"); }), /reset/);
  const { least: _least, ...priced } = LEAST;
  assert.deepEqual(fees.lines(), [{ ...priced, usd: 0.1, basis: `${LEAST.basis}, held at the $0.1 the cap had left` }, FEE]);
});

test("a FeeLedger refused by its Pay writes no line, and add() puts fixed lines after its own", async () => {
  const fees = new web.FeeLedger();
  await assert.rejects(fees.pay(async () => { throw new web.PaidRefused("no room"); }, FEE, async () => assert.fail("never sent")), web.PaidRefused);
  fees.add([FEE]);
  assert.deepEqual(fees.lines(), [FEE]);
});

test("decisionPay writes a decision's line on the ledger it is given", async () => {
  const fees = new web.FeeLedger();
  const pay = web.decisionPay(payWith(web.settledCharge), fees);
  const fee = { name: "fake's sift", by: "fake", usd: 0.0002, basis: "the most a request may cost" };
  assert.equal(await pay(fee, async () => "answer", () => ({ usd: 0.0001, basis: "estimate" })), "answer");
  await assert.rejects(pay(fee, async () => { throw Object.assign(new Error("refused"), { code: "invalid_request" }); }), /refused/);
  assert.deepEqual(fees.lines().map(({ usd, basis }) => [usd, basis]), [[0.0001, "fake's cost as estimated (it reported none)"], [0, "not billed (invalid_request)"]]);
});

test("a keyed provider's request tells its Pay what it said, never a Response: billed by its status, or never sent", async () => {
  const sent = [];
  const pay = async (fee, send) => {
    const said = await send(fee.usd);
    sent.push(said);
    return web.settledCharge(said, fee.usd);
  };
  const statuses = [200, 404, 503];
  const client = exaClient("exa-key-canary", async () => new Response("{}", { status: statuses.shift() }), pay, "https://api.example");
  for (let i = 0; i < 3; i++) await client.post("/search", { query: "widgets", numResults: 1 });
  const failing = exaClient("exa-key-canary", async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }); }, pay, "https://api.example");
  await assert.rejects(failing.post("/search", { query: "widgets", numResults: 1 }));
  assert.deepEqual(sent, [{ billed: true }, { billed: false, why: "Exa answered 404, which it does not bill" }, { billed: true }, { unbilled: "ENOTFOUND" }]);
});
