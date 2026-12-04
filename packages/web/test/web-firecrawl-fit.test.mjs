// A keyed Firecrawl scrape whose cap held less than its price (Fee.least: what the cap had left, Pay's `send` told the
// hold): sent with its PDF pages capped to what that hold buys (JSON's 4 credits counted), charged never above that
// hold, its receipt line the hold and then the charge; a hold that buys not one page sends nothing. A search, which has
// no least, is sent as asked. Firecrawl is a fake send; the key is a canary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import { FIRECRAWL_PDF_PAGES_IN_TIME, firecrawlClient } from "../dist/providers/firecrawl.js";
import { network } from "./fixtures/fake-network.mjs";

const CREDIT = 0.00099;
const credits = (n) => Math.round(n * CREDIT * 1e6) / 1e6;
const PUBLIC = "http://public.example/";
const page = (metadata) => new Response(JSON.stringify({ success: true, data: { markdown: "Page text.", metadata: { title: "T", sourceURL: PUBLIC, url: PUBLIC, statusCode: 200, ...metadata } } }), { status: 200, headers: { "content-type": "application/json" } });
const pdfPagesOf = (body) => body.parsers?.find((parser) => parser.type === "pdf")?.maxPages;

/** A Web on a fake Firecrawl answering `answer(body)`, behind a cap that holds `heldOf(fee)` (the fee's price when it
 *  says none) and books as serve's paidRequest does: a 2xx at what `charged` says, never above the hold; a 4xx at $0. */
function heldWeb(heldOf, answer, settings) {
  const sent = [];
  const fees = [];
  const booked = [];
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const pay = async (fee, send, charged, settled) => {
    fees.push(fee);
    const held = heldOf(fee) ?? fee.usd;
    const response = await send(held);
    const said = charged?.();
    const usd = response.status >= 400 && response.status < 500 ? 0 : typeof said === "number" ? Math.min(said, held) : held;
    booked.push(usd);
    settled?.(true);
    return response;
  };
  const send = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    return answer(body);
  };
  const w = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl"] }, keys: { firecrawl: "fc-key-canary-3e1f" }, send: { firecrawl: send }, guard, pay, ...(settings ? { settings: { firecrawl: settings } } : {}) });
  return { w, sent, fees, booked };
}

test("a scrape's fee says its least, one page; a body whose PDF is capped to one page has none", () => {
  const scrape = web.firecrawlFeeOf("/v2/scrape", { url: PUBLIC, formats: ["markdown"], proxy: "basic" });
  assert.equal(scrape.usd, credits(10_000));
  assert.deepEqual(scrape.least, { usd: credits(1), basis: "Firecrawl's most for a scrape of one page: 1 credit at the key's plan price" });
  assert.equal(web.firecrawlFeeOf("/v2/scrape", { url: PUBLIC, formats: ["markdown", "json"], proxy: "basic" }).least.usd, credits(5), "JSON's 4 credits in the least");
  assert.equal(web.firecrawlFeeOf("/v2/scrape", { url: PUBLIC, proxy: "basic", parsers: [{ type: "pdf", maxPages: 1 }] }).least, undefined);
  assert.equal(web.firecrawlFeeOf("/v2/search", { query: "q", limit: 10 }).least, undefined, "a search has no least");
});

test("asked 10,000 pages (pdfMaxPages) and held at $1: the PDF pages asked are the 1,010 that buys, charged within it; the receipt line is the hold, then the charge", async () => {
  const { w, sent, fees, booked } = heldWeb((fee) => (fee.least ? 1 : undefined), (body) => page({ creditsUsed: pdfPagesOf(body), numPages: 3 }), { pdfMaxPages: 10_000 });
  const { answer, receipt } = await w.fetch(PUBLIC);
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  assert.equal(sent.length, 1);
  assert.equal(pdfPagesOf(sent[0]), 1010, "floor($1 / $0.00099)");
  assert.equal(fees[0].usd, credits(10_000), "the cap was asked Firecrawl's most");
  assert.equal(booked[0], credits(1010), "charged the credits reported, within the hold");
  assert.equal(receipt.cost.lines[0].usd, credits(1010));
  assert.equal(receipt.cost.lines[0].least, undefined, "the line carries no least");
});

test("a reported charge past the fitted body's fee is charged that fee, never the asked fee", async () => {
  const { w, booked } = heldWeb((fee) => (fee.least ? 0.1 : undefined), () => page({ creditsUsed: 9000 }));
  const { receipt } = await w.fetch(PUBLIC);
  assert.equal(booked[0], credits(101), "the 101 pages $0.10 buys");
  assert.match(receipt.cost.lines[0].basis, /the hold, 101 credits; Firecrawl reported 9000 credits/);
});

test("JSON asked: the 4 JSON credits come off the pages a hold buys", async () => {
  // A scrape body asking JSON and another parser, straight to the keyed client: it fits the body it was given.
  const sent = [];
  const client = firecrawlClient("fc-key-canary-3e1f", async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return page({ creditsUsed: 5 });
  }, async (_fee, send) => send(credits(14)));
  await client.post("/v2/scrape", { url: PUBLIC, formats: ["markdown", "json"], proxy: "basic", parsers: [{ type: "images" }, { type: "pdf", maxPages: 500 }] });
  assert.deepEqual(sent[0].parsers, [{ type: "images" }, { type: "pdf", maxPages: 10 }], "14 credits: 4 for JSON, 10 pages; other parsers kept");
});

test("a hold that buys not one page sends nothing, booked at $0", async () => {
  const { w, sent, booked } = heldWeb((fee) => (fee.least ? 0.0005 : undefined), () => page({ creditsUsed: 1 }));
  const { answer } = await w.fetch(PUBLIC);
  assert.equal(answer.ok, false);
  assert.deepEqual(sent, [], "nothing sent");
  assert.equal(booked[0], 0);
});

test("a hold of the whole fee sends the body as asked: its pages as asked", async () => {
  const { w, sent } = heldWeb(() => undefined, () => page({ creditsUsed: 1 }));
  assert.equal((await w.fetch(PUBLIC)).answer.ok, true);
  assert.equal(pdfPagesOf(sent[0]), FIRECRAWL_PDF_PAGES_IN_TIME);
});

test("a settle that failed leaves the receipt line at what the cap held, never the asked fee", async () => {
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const pay = async (_fee, send, _charged, settled) => {
    const response = await send(1);
    settled?.(false);
    return response;
  };
  const w = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl"] }, keys: { firecrawl: "fc-key-canary-3e1f" }, send: { firecrawl: async () => page({ creditsUsed: 1 }) }, guard, pay, settings: { firecrawl: { pdfMaxPages: 10_000 } } });
  const { receipt } = await w.fetch(PUBLIC);
  assert.equal(receipt.cost.lines[0].usd, 1, "the $1 held stands");
  assert.match(receipt.cost.lines[0].basis, /held at the \$1 the cap had left; its settle failed, so the hold stands/);
});
