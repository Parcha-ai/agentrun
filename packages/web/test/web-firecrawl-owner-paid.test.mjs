// Keyed Firecrawl on the run owner's own account (WebConfig.ownerPaid: serve sets it for a run whose Firecrawl calls go
// through the host's relay on a web token for its owner's connection). An owner-paid request is booked through Pay at $0
// by firecrawl, its line naming the credits Firecrawl reported and the owner's account, and is never fitted smaller to a
// cap (a cap that holds nothing still sends the scrape as asked). The same key without ownerPaid is priced at the plan.
// Requests go to `<endpoint>/v2/search` and `<endpoint>/v2/scrape` with the key as a bearer token.
// Every provider is a local fake; the keys are canaries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import { FIRECRAWL_PDF_PAGES_IN_TIME } from "../dist/providers/firecrawl.js";
import { FIRECRAWL_CANARY, FIRECRAWL_HITS, firecrawlPage, firecrawlResults, keyedServer } from "./fixtures/fake-keyed.mjs";
import { network } from "./fixtures/fake-network.mjs";

const PUBLIC = "http://public.example/";
const START = Date.parse("2026-12-02T12:00:00Z");
const guardOf = (net) => ({ fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage });

/** A cap as serve's paidRequest books: it holds `heldOf(fee)` (the fee's price where it says none), and settles a 2xx at
 *  what `charged` says, never above the hold, a 4xx at $0. Each fee it was asked and each booking kept. */
function capOf(heldOf = () => undefined) {
  const fees = [];
  const booked = [];
  const pay = async (fee, send, charged, settled) => {
    fees.push(fee);
    const held = heldOf(fee) ?? fee.usd;
    const response = await send(held);
    const said = charged?.();
    booked.push({ by: fee.by, usd: response.status >= 400 && response.status < 500 ? 0 : typeof said === "number" ? Math.min(said, held) : held });
    settled?.(true);
    return response;
  };
  return { pay, fees, booked };
}

const ownKeyed = (path, body) => (path === "/v2/search" ? firecrawlResults(FIRECRAWL_HITS, 2) : { ...firecrawlPage(body.url, "# Read on the owner's key"), json: { success: true, data: { markdown: "# Read on the owner's key", metadata: { title: "T", sourceURL: body.url, url: body.url, statusCode: 200, creditsUsed: 1 } } } });

test("on the owner's key: each request goes to the endpoint's /v2 paths with the key as a bearer, booked $0 by firecrawl naming the credits reported", async (t) => {
  const fc = await keyedServer(t, ownKeyed);
  const cap = capOf();
  const w = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl", "direct"] }, keys: { firecrawl: FIRECRAWL_CANARY }, ownerPaid: ["firecrawl"], endpoints: { firecrawl: fc.url }, guard: guardOf(network()), pay: cap.pay, now: () => START });
  const found = await w.search({ objective: "widgets" });
  assert.equal(found.answer.provider, "firecrawl");
  assert.deepEqual(found.receipt.cost, { usd: 0, lines: [{ name: "Firecrawl's search", by: "firecrawl", usd: 0, basis: "Firecrawl reported 2 credits, paid on the run owner's Firecrawl account" }] });
  const read = await w.fetch(PUBLIC);
  assert.equal(read.answer.via, "firecrawl");
  assert.deepEqual(read.receipt.cost, { usd: 0, lines: [{ name: "Firecrawl's scrape", by: "firecrawl", usd: 0, basis: "Firecrawl reported 1 credit, paid on the run owner's Firecrawl account" }] });
  assert.deepEqual(fc.got.map((one) => [one.path, one.headers.authorization]), [["/v2/search", `Bearer ${FIRECRAWL_CANARY}`], ["/v2/scrape", `Bearer ${FIRECRAWL_CANARY}`]], "below the endpoint's own path");
  assert.deepEqual(cap.fees.map((fee) => [fee.by, fee.usd, "least" in fee]), [["firecrawl", 0, false], ["firecrawl", 0, false]], "the cap is asked to hold $0, with nothing to fit");
  assert.match(cap.fees[1].basis, new RegExp(`^paid on the run owner's Firecrawl account: up to ${FIRECRAWL_PDF_PAGES_IN_TIME} credits$`));
  assert.deepEqual(cap.booked, [{ by: "firecrawl", usd: 0 }, { by: "firecrawl", usd: 0 }]);
});

test("on the owner's key: a cap with nothing left still sends the scrape as asked; the same key the host holds is fitted to it, and priced", async (t) => {
  const fc = await keyedServer(t, ownKeyed);
  const tiny = capOf(() => 0);
  const own = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl", "direct"] }, keys: { firecrawl: FIRECRAWL_CANARY }, ownerPaid: ["firecrawl"], endpoints: { firecrawl: fc.url }, guard: guardOf(network()), pay: tiny.pay, now: () => START });
  assert.equal((await own.fetch(PUBLIC)).answer.via, "firecrawl");
  assert.equal(fc.got[0].body.parsers.find((one) => one.type === "pdf").maxPages, FIRECRAWL_PDF_PAGES_IN_TIME, "every page asked: nothing is fitted");

  const priced = capOf();
  const host = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl", "direct"] }, keys: { firecrawl: FIRECRAWL_CANARY }, endpoints: { firecrawl: fc.url }, guard: guardOf(network()), pay: priced.pay, now: () => START });
  const found = await host.search({ objective: "widgets" });
  assert.equal(found.receipt.cost.usd, Math.round(2 * web.FIRECRAWL_CREDIT_USD * 1e6) / 1e6);
  assert.match(found.receipt.cost.lines[0].basis, /at the key's plan price/);
  assert.ok(priced.fees[0].usd > 0);
  const heldNothing = capOf(() => 0);
  const fitted = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl", "direct"] }, keys: { firecrawl: FIRECRAWL_CANARY }, endpoints: { firecrawl: fc.url }, guard: guardOf(network()), pay: heldNothing.pay, now: () => START });
  const sent = fc.got.length;
  assert.equal((await fitted.fetch(PUBLIC)).answer.via, "direct", "a host key's scrape the cap buys none of is not sent");
  assert.equal(fc.got.length, sent);
});

