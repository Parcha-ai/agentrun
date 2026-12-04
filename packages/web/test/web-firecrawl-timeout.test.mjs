// A keyed Firecrawl scrape of a big PDF, against a fake Firecrawl that keeps time as Firecrawl's own scraper does
// (apps/api/src/scraper/scrapeURL/engines/pdf): with no `timeout` in the body it has no limit and parses every page
// asked, billing them even when this client has hung up; with one, a PDF whose pages need more than the time left at
// 150 ms a page is refused at once (500 SCRAPE_PDF_INSUFFICIENT_TIME_ERROR), and a scrape that runs out answers 408
// SCRAPE_TIMEOUT, neither billed. Its times are the ones measured on an 841-page federal PDF: about 46 s to fetch and
// detect it, then about 0.22 s a page. No clock runs: AbortSignal.timeout hands out signals on a virtual clock, the fake
// works out when it would answer and runs that clock to then, and a request whose own signal (the bound the client
// really set) has ended by then throws as the client would have. The key is a canary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import * as firecrawl from "../dist/providers/firecrawl.js";
import { network } from "./fixtures/fake-network.mjs";

const CREDIT = 0.00099;
const credits = (n) => Math.round(n * CREDIT * 1e6) / 1e6;
const PDF = "http://public.example/inventory.pdf";
const TOTAL_PAGES = 841;
const FETCHED_MS = 46_000;
const MS_A_PAGE = 220;
const ADMITTED_MS_A_PAGE = 150;
const pdfPagesOf = (body) => body.parsers?.find((parser) => parser.type === "pdf")?.maxPages;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake Firecrawl's answer to a scrape `body`, and the credits it bills for it, as its scraper keeps time. */
function firecrawlAnswer(body) {
  const pages = Math.min(pdfPagesOf(body) ?? TOTAL_PAGES, TOTAL_PAGES);
  const limit = typeof body.timeout === "number" ? body.timeout : Infinity;
  const needed = FETCHED_MS + MS_A_PAGE * pages;
  if (pages * ADMITTED_MS_A_PAGE > limit - FETCHED_MS) return { at: FETCHED_MS, billed: 0, response: () => json(500, { success: false, code: "SCRAPE_PDF_INSUFFICIENT_TIME_ERROR", error: `The PDF has ${pages} pages, which requires more processing time than your current timeout allows.` }) };
  if (needed > limit) return { at: limit, billed: 0, response: () => json(408, { success: false, code: "SCRAPE_TIMEOUT", error: "Request timed out" }) };
  const markdown = Array.from({ length: pages }, (_, i) => `Page ${i + 1} of the inventory.`).join("\n\n");
  return { at: needed, billed: pages, response: () => json(200, { success: true, data: { markdown, metadata: { title: "Inventory", sourceURL: PDF, url: PDF, statusCode: 200, creditsUsed: pages, numPages: pages, totalPages: TOTAL_PAGES } } }) };
}

/** A virtual clock for the test `t`: every AbortSignal.timeout(ms) made in it ends, with a TimeoutError, once the clock
 *  is run to `ms`. */
function virtualClock(t) {
  const timers = [];
  t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    timers.push({ ms, controller });
    return controller.signal;
  });
  return (at) => {
    for (const { ms, controller } of timers) if (ms <= at && !controller.signal.aborted) controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  };
}

/** A Web on the fake Firecrawl, behind a cap that holds what it has left (`leftUsd`, Infinity for none) and books as
 *  serve's paidRequest does: a 2xx, a 408 or a 5xx at what `charged` says, never above the hold; another 4xx at $0; a
 *  send that throws at its hold. `billed` is what Firecrawl billed the key, `booked` what the run was charged. */
function slowWeb(t, leftUsd, settings) {
  const runTo = virtualClock(t);
  const sent = [];
  const booked = [];
  const billed = [];
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const pay = async (fee, send, charged, settled) => {
    const held = fee.least && leftUsd < fee.usd ? leftUsd : fee.usd;
    let response;
    try {
      response = await send(held);
    } catch (error) {
      booked.push(held);
      throw error;
    }
    const said = charged?.();
    const usd = response.status >= 400 && response.status < 500 && response.status !== 408 ? 0 : typeof said === "number" ? Math.min(said, held) : held;
    booked.push(usd);
    settled?.(true);
    return response;
  };
  const send = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    const answer = firecrawlAnswer(body);
    billed.push(answer.billed);
    // The request's own signal ends before Firecrawl answers: the client hangs up, and Firecrawl's work goes on, billed.
    runTo(answer.at);
    if (init.signal.aborted) throw init.signal.reason;
    return answer.response();
  };
  const w = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl"] }, keys: { firecrawl: "fc-key-canary-77d0" }, send: { firecrawl: send }, guard, pay, ...(settings ? { settings: { firecrawl: settings } } : {}) });
  return { w, sent, booked, billed };
}

test("a big PDF on a run with $0.50 left comes back read in part, with the pages read named, charged the pages Firecrawl billed", async (t) => {
  const { w, sent, booked, billed } = slowWeb(t, 0.5);
  const { answer, receipt } = await w.fetch(PDF);
  assert.equal(sent.length, 1);
  assert.equal(typeof sent[0].timeout, "number", "Firecrawl is sent its own timeout");
  assert.equal(answer.ok, true, `the page came back: ${JSON.stringify(answer).slice(0, 200)}`);
  const pages = pdfPagesOf(sent[0]);
  assert.match(answer.text, new RegExp(`^\\[PDF: pages 1-${pages} of ${TOTAL_PAGES} were read; pages ${pages + 1}-${TOTAL_PAGES} are not in this text\\]`));
  assert.deepEqual(billed, [pages], "Firecrawl billed the pages it read");
  assert.equal(booked[0], credits(pages), "the run was charged those pages, no more");
  assert.match(receipt.cost.lines[0].basis, new RegExp(`Firecrawl reported ${pages} credits`));
});

test("an uncapped run's big PDF is asked the pages Firecrawl's timeout reads, and held at those pages, never 10,000", async (t) => {
  const { w, sent, booked, billed } = slowWeb(t, Infinity);
  const { answer } = await w.fetch(PDF);
  const pages = pdfPagesOf(sent[0]);
  assert.equal(pages, firecrawl.FIRECRAWL_PDF_PAGES_IN_TIME);
  assert.ok(pages * ADMITTED_MS_A_PAGE <= sent[0].timeout - FETCHED_MS, "Firecrawl admits the pages asked in its timeout after the fetch");
  assert.ok(FETCHED_MS + MS_A_PAGE * pages <= sent[0].timeout, "and reads them within it");
  assert.equal(answer.ok, true);
  assert.deepEqual(billed, [pages]);
  assert.equal(booked[0], credits(pages));
  assert.equal(web.firecrawlFeeOf("/v2/scrape", firecrawl.firecrawlScrapeBody(PDF)).usd, credits(pages), "held at those pages");
});

test("a pdfMaxPages set past what the timeout reads is sent as set; Firecrawl's refusal is charged nothing", async (t) => {
  const { w, sent, booked, billed } = slowWeb(t, Infinity, { pdfMaxPages: 800 });
  const { answer, receipt } = await w.fetch(PDF);
  assert.equal(pdfPagesOf(sent[0]), 800, "the operator's setting is sent as set");
  assert.equal(typeof sent[0].timeout, "number", "with Firecrawl's timeout");
  assert.equal(answer.ok, false);
  assert.deepEqual(billed, [0], "Firecrawl refused it at once, unbilled");
  assert.deepEqual(booked, [0], "and the run is charged nothing for it");
  assert.equal(receipt.cost.usd, 0);
});

test("whatever a scrape asks, the run is never charged more than Firecrawl billed it, and pays only for text that came back", async (t) => {
  for (const [left, settings] of [[0.5, undefined], [5, undefined], [Infinity, undefined], [Infinity, { pdfMaxPages: 300 }], [Infinity, { pdfMaxPages: 800 }], [0.05, undefined]]) {
    const { w, booked, billed } = slowWeb(t, left, settings);
    const { answer } = await w.fetch(PDF);
    const charged = booked.reduce((sum, usd) => sum + usd, 0);
    const said = `left ${left}, settings ${JSON.stringify(settings)}: billed ${JSON.stringify(billed)}, charged ${charged}`;
    assert.ok(charged <= credits(billed.reduce((sum, n) => sum + n, 0)) + 1e-9, said);
    if (!answer.ok) assert.equal(charged, 0, said);
  }
});
