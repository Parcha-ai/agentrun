// A keyed Firecrawl web_fetch on a capped run's one ledger (paid-calls.ts paidRequest, the kernel cap's paidCalls): held
// at the scrape's pages (the 200 Firecrawl's timeout reads, or the pdfMaxPages setting) when that fits what the cap has left,
// else at what is left, and then sent with its PDF pages capped to what that hold buys, so Firecrawl never parses (or
// bills) past the hold. Refused, nothing sent, only when what is left buys not even one page. Settled at the creditsUsed
// Firecrawl reports, never above the hold. Firecrawl is a fake send; the key is a canary; the network is a table.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import { createWeb } from "@parcha/agentrun-web";
import { FIRECRAWL_PDF_PAGES_IN_TIME } from "../../web/dist/providers/firecrawl.js";
import { bookedIn, paidRequest } from "../dist/paid-calls.js";
import { network } from "../../web/test/fixtures/fake-network.mjs";

const cap = await import("../../run-adapters/dist/kernel/cap/index.js");
const T0 = Date.parse("2026-11-28T18:00:00Z");
const CREDIT = 0.00099;
const credits = (n) => Math.round(n * CREDIT * 1e6) / 1e6;
const PUBLIC = "http://public.example/";
const page = (metadata, markdown = "Page text.") => new Response(JSON.stringify({ success: true, data: { markdown, metadata: { title: "T", sourceURL: PUBLIC, url: PUBLIC, statusCode: 200, ...metadata } } }), { status: 200, headers: { "content-type": "application/json" } });
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);

/** A run capped at `capUsd`, its keyed Firecrawl a fake answering `answer(body)`, booked on the run's one ledger as serve
 *  books a web tool's request. `fetch` is one web_fetch under a host tool call; `sent`, each body Firecrawl was sent. */
async function cappedRun(capUsd, answer, settings) {
  const store = memorySessionStore();
  const paid = await cap.runCap({ sessions: store, capUsd: () => capUsd, now: () => T0, modelOf: () => undefined }).tools(await store.open(cap.TOOL_SESSION));
  const sent = [];
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const send = async (_url, init) => {
    const body = JSON.parse(init.body);
    sent.push(body);
    return answer(body);
  };
  const web = createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl"] }, keys: { firecrawl: "fc-key-canary-77cd" }, send: { firecrawl: send }, guard, pay: paidRequest, ...(settings ? { settings: { firecrawl: settings } } : {}) });
  return { paid, sent, fetch: () => bookedIn({ call: "c1", paid }, () => web.fetch(PUBLIC)) };
}
const pdfPagesOf = (body) => body.parsers?.find((parser) => parser.type === "pdf")?.maxPages;

test("a run capped at $5 fetches an HTML page on keyed Firecrawl asked 10,000 PDF pages (pdfMaxPages): admitted at what the cap has left, its PDF pages capped to that, charged the 1 credit reported", async () => {
  const run = await cappedRun(5, () => page({ creditsUsed: 1 }), { pdfMaxPages: 10_000 });
  const { answer } = await run.fetch();
  assert.equal(answer.ok, true, `the fetch was admitted: ${JSON.stringify(answer).slice(0, 300)}`);
  assert.equal(answer.text, "Page text.");
  assert.equal(run.sent.length, 1, "one request sent");
  const pages = pdfPagesOf(run.sent[0]);
  assert.equal(pages, Math.floor(5 / CREDIT), "the PDF pages asked are what $5 buys");
  assert.ok(credits(pages) <= 5, "a scrape at those pages never costs past the cap");
  near(run.paid.spentUsd(), credits(1), "booked at the credit Firecrawl reported");
});

test("a PDF in a run with $0.10 left is asked at the 101 pages that buys and charged the 101 credits reported", async () => {
  const run = await cappedRun(0.1, (body) => page({ creditsUsed: pdfPagesOf(body), numPages: pdfPagesOf(body), contentType: "application/pdf" }, "A long report."));
  const { answer } = await run.fetch();
  assert.equal(answer.ok, true, JSON.stringify(answer).slice(0, 300));
  assert.equal(pdfPagesOf(run.sent[0]), 101);
  near(run.paid.spentUsd(), credits(101), "booked at the 101 credits reported");
});

test("what is left buys not one page: refused in the cap's words, nothing sent, nothing booked", async () => {
  const run = await cappedRun(0.0005, () => page({ creditsUsed: 1 }));
  const { answer } = await run.fetch();
  assert.equal(answer.ok, false);
  assert.match(JSON.stringify(answer), /spend_cap_reached/);
  assert.deepEqual(run.sent, [], "nothing sent");
  near(run.paid.spentUsd(), 0, "nothing booked");
});

test("a cap that holds the scrape's whole hold sends the body as it is: the 200 pages Firecrawl's timeout reads; a pdfMaxPages under what is left stays as set", async () => {
  const whole = await cappedRun(20, () => page({ creditsUsed: 1 }));
  assert.equal((await whole.fetch()).answer.ok, true);
  assert.equal(pdfPagesOf(whole.sent[0]), FIRECRAWL_PDF_PAGES_IN_TIME, "the pages asked, unchanged, when the whole hold fits");
  const set = await cappedRun(5, () => page({ creditsUsed: 1 }), { pdfMaxPages: 100 });
  assert.equal((await set.fetch()).answer.ok, true);
  assert.equal(pdfPagesOf(set.sent[0]), 100, "the setting's 100 pages, under the 5,050 the cap has left");
});

test("a Firecrawl that reports more than the hold is charged the hold, never past the cap", async () => {
  const run = await cappedRun(0.1, () => page({ creditsUsed: 5000, contentType: "application/pdf" }));
  assert.equal((await run.fetch()).answer.ok, true);
  assert.ok(run.paid.spentUsd() <= 0.1 + 1e-9, `spent ${run.paid.spentUsd()}`);
  near(run.paid.spentUsd(), credits(101), "charged the hold: the 101 pages asked");
});

test("an uncapped run sends the scrape as asked and charges the credits reported; a plain paid request is charged its price", async () => {
  const run = await cappedRun(undefined, () => page({ creditsUsed: 3 }));
  assert.equal((await run.fetch()).answer.ok, true);
  assert.equal(pdfPagesOf(run.sent[0]), FIRECRAWL_PDF_PAGES_IN_TIME, "the pages asked, unchanged, on an uncapped run");
  near(run.paid.spentUsd(), credits(3), "the 3 credits reported");
  const fee = { name: "Parallel's search", by: "parallel", usd: 0.001, basis: "Parallel's list price" };
  await bookedIn({ call: "c8", paid: run.paid }, () => paidRequest(fee, async () => ({ billed: true })));
  near(run.paid.spentUsd(), credits(3) + 0.001, "charged its $0.001 price, never $0");
});

test("paidRequest settles a fee held below its price at no more than the hold, whatever cost its send says", async () => {
  const run = await cappedRun(0.5, () => page({ creditsUsed: 1 }));
  const fee = { name: "Firecrawl's scrape", by: "firecrawl", usd: 9.9, basis: "Firecrawl's most for a scrape", least: { usd: 0.00099, basis: "one page" } };
  let told;
  const charge = await bookedIn({ call: "c9", paid: run.paid }, () => paidRequest(fee, async (heldUsd) => ((told = heldUsd), { billed: true, cost: { usd: 7, basis: "the $7 said" } })));
  assert.equal(charge.kind, "billed");
  near(charge.usd, 0.5, "its Charge is the hold");
  near(told, 0.5, "send is told the $0.50 held");
  near(run.paid.spentUsd(), 0.5, "charged the hold, not the $7 said");
});
