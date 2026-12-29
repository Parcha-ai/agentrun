// serve's paidRequest is web's Pay: told by its send what a request said (web's Sent), it settles the run's ledger by web's
// one rule (settledUsd: the cost said, never above the hold; the hold where none was said; $0 for one never billed or
// answered a 4xx other than a 408) and answers what it did (web's Charge), its hold standing where the settle failed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PaidRefused } from "@parcha/agentrun-web";
import { parallelSearchFee } from "@parcha/agentrun-web/server";
import { bookedIn, booking, callExecution, paidRequest } from "../dist/paid-calls.js";

const FEE = parallelSearchFee(10);

/** A run's one ledger that admits every request at its price and files what each settled at; `fails` refuses a settle. */
function ledgerOf({ fails = false } = {}) {
  const settled = [];
  return {
    settled,
    paid: {
      admit: async () => ({}),
      settle: async (_id, usd) => {
        if (fails) throw new Error("the settle was not written");
        settled.push(usd);
      },
    },
  };
}

const charged = async (sent, options) => {
  const ledger = ledgerOf(options);
  const charge = await bookedIn({ call: "call-1", paid: ledger.paid }, () => paidRequest(FEE, async (held) => (assert.equal(held, FEE.usd), sent)));
  return { charge, settled: ledger.settled };
};

test("paidRequest settles a billed answer at the cost it said, never above its hold, and answers that Charge", async () => {
  assert.deepEqual(await charged({ billed: true, cost: { usd: 0.0004, basis: "said" } }), { charge: { kind: "billed", usd: 0.0004, basis: "said" }, settled: [0.0004] });
  assert.deepEqual(await charged({ billed: true, cost: { usd: 9, basis: "said" } }), { charge: { kind: "billed", usd: FEE.usd, basis: "said" }, settled: [FEE.usd] });
  assert.deepEqual(await charged({ billed: true }), { charge: { kind: "billed", usd: FEE.usd }, settled: [FEE.usd] });
});

test("paidRequest settles an answer its provider may not bill, and one never sent, at $0", async () => {
  assert.deepEqual(await charged({ billed: false }), { charge: { kind: "billed", usd: 0 }, settled: [0] });
  assert.deepEqual(await charged({ unbilled: "ENOTFOUND" }), { charge: { kind: "unsent", why: "ENOTFOUND" }, settled: [0] });
});

test("paidRequest answers `held` when its settle was not written, and refuses unsent outside a call's ledger", async () => {
  assert.deepEqual(await charged({ billed: true, cost: { usd: 0.0004, basis: "said" } }, { fails: true }), { charge: { kind: "held", usd: FEE.usd }, settled: [] });
  await assert.rejects(paidRequest(FEE, async () => assert.fail("never sent")), PaidRefused);
});

test("paidRequest holds a fee with no price here at $0 and sends it, never refused for that; it settles at the cost its send said, past the hold where the cost says so (unpricedCost's ×2), else never above it", async () => {
  const fee = { name: "Exa's /search", by: "exa", usd: 0, basis: "no price here", unpriced: true };
  const run = async (sent) => {
    const ledger = ledgerOf();
    const held = [];
    const charge = await bookedIn({ call: "call-1", paid: ledger.paid }, () => paidRequest(fee, async (usd) => (held.push(usd), sent)));
    return { charge, settled: ledger.settled, held };
  };
  assert.deepEqual(await run({ billed: true, cost: { usd: 0.007, basis: "twice its billed", pastHold: true } }), { charge: { kind: "billed", usd: 0.007, basis: "twice its billed" }, settled: [0.007], held: [0] });
  assert.deepEqual(await run({ billed: true, cost: { usd: 0, basis: "absorbed", pastHold: true } }), { charge: { kind: "billed", usd: 0, basis: "absorbed" }, settled: [0], held: [0] });
  assert.deepEqual(await run({ billed: true, cost: { usd: 0.007, basis: "said" } }), { charge: { kind: "billed", usd: 0, basis: "said" }, settled: [0], held: [0] }, "no pastHold: never above its hold");
});

test("two calls that the model gave one id, each with a paid request: two bookings under that id, each settled on its own", async () => {
  const [held, settled] = [[], []];
  const paid = { admit: async (request) => void held.push([request.call, request.id]), settle: async (id, usd) => void settled.push([id, usd]) };
  const call = (usd) => bookedIn({ call: "call_0", paid }, () => paidRequest(FEE, async () => ({ billed: true, cost: { usd, basis: "said" } })));
  await call(0.0004);
  await call(0.0002);
  assert.deepEqual(held.map(([id]) => id), ["call_0", "call_0"]);
  assert.notEqual(held[0][1], held[1][1]);
  assert.deepEqual(settled, [[held[0][1], 0.0004], [held[1][1], 0.0002]]);
});

test("a tool bound for booking and called outside a call's ledger runs, with a call id or with none, and its paid request is refused unsent", async () => {
  const ran = [];
  const tool = booking({ name: "search", execute: async (args) => {
    ran.push([args.query, callExecution()]);
    await assert.rejects(paidRequest(FEE, async () => assert.fail("never sent")), PaidRefused);
    return "answered";
  } });
  assert.equal(await tool.execute({ query: "with none" }, {}, undefined), "answered");
  assert.equal(await tool.execute({ query: "with one" }, { callId: "call-1" }, undefined), "answered");
  assert.deepEqual(ran, [["with none", undefined], ["with one", undefined]]);
});
