// Keyed Firecrawl on the run owner's own key (WebConfig.ownerPaid), and the order serve's `auto` asks: the run's keyed
// Firecrawl, keyless Firecrawl, Parallel, keyless Exa. An owner-paid request is booked through Pay at $0 by firecrawl,
// its line naming the credits Firecrawl reported and the owner's account, and is never fitted smaller to a cap (a cap
// that holds nothing still sends the scrape as asked). The same key without ownerPaid is priced at the plan. Requests
// go to `<endpoint>/v2/search` and `<endpoint>/v2/scrape` with the key as a bearer token. In the order: a 401 refuses
// the key for the run (never sent again), a 402 or a 429 holds keyed Firecrawl, and the next provider answers; keyless
// Firecrawl's daily limit hands the search to Parallel; the receipt lists the tries in order.
// Every provider is a local fake; the keys are canaries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "../dist/index.js";
import { FIRECRAWL_PDF_PAGES_IN_TIME } from "../dist/providers/firecrawl.js";
import { answers, dailyLimit, firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { FIRECRAWL_CANARY, FIRECRAWL_HITS, firecrawlPage, firecrawlResults, keyedServer, refused } from "./fixtures/fake-keyed.mjs";
import { CANARY } from "./fixtures/faux-parallel.mjs";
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
  const found = await w.search("widgets");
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
  const found = await host.search("widgets");
  assert.equal(found.receipt.cost.usd, Math.round(2 * web.FIRECRAWL_CREDIT_USD * 1e6) / 1e6);
  assert.match(found.receipt.cost.lines[0].basis, /at the key's plan price/);
  assert.ok(priced.fees[0].usd > 0);
  const heldNothing = capOf(() => 0);
  const fitted = web.createWeb({ order: { search: ["firecrawl"], fetch: ["firecrawl", "direct"] }, keys: { firecrawl: FIRECRAWL_CANARY }, endpoints: { firecrawl: fc.url }, guard: guardOf(network()), pay: heldNothing.pay, now: () => START });
  const sent = fc.got.length;
  assert.equal((await fitted.fetch(PUBLIC)).answer.via, "direct", "a host key's scrape the cap buys none of is not sent");
  assert.equal(fc.got.length, sent);
});

const AUTO = { search: ["firecrawl", "firecrawl-keyless", "parallel", "exa-keyless"], fetch: ["firecrawl", "firecrawl-keyless", "parallel", "direct"] };
const parallelSearch = async (url, init) => {
  const path = new URL(String(url)).pathname;
  parallelSearch.got.push(path);
  const ok = new Headers(init.headers).get("x-api-key") === CANARY;
  const body = path === "/v1/search" ? { search_id: "s-1", results: [{ url: "https://p.example/", title: "Found by Parallel", excerpts: ["Parallel's excerpt."] }] } : { results: [{ url: PUBLIC, title: "Read by Parallel", full_content: "Parallel's page." }], errors: [] };
  return new Response(JSON.stringify(ok ? body : { error: "bad key" }), { status: ok ? 200 : 401, headers: { "content-type": "application/json" } });
};
parallelSearch.got = [];

/** A Web in auto's order, keyed Firecrawl answered by `keyed` and keyless Firecrawl by `keyless`. */
async function autoWeb(t, keyed, keyless = (name) => answers(name)) {
  const fc = await keyedServer(t, keyed);
  const free = await firecrawlServer(t, keyless);
  parallelSearch.got = [];
  const w = web.createWeb({ order: AUTO, keys: { firecrawl: FIRECRAWL_CANARY, parallel: CANARY }, ownerPaid: ["firecrawl"], endpoints: { firecrawl: fc.url, "firecrawl-keyless": free.url }, send: { parallel: parallelSearch }, guard: guardOf(network()), now: () => START });
  return { w, fc, free };
}
const tries = (receipt) => receipt.tries.map((one) => `${one.provider}:${one.outcome}${one.failure?.code ? `/${one.failure.code}` : ""}`);

test("auto's order: a 401 from the owner's key falls to keyless Firecrawl, and the key is not asked again in the run", async (t) => {
  const { w, fc } = await autoWeb(t, () => refused(401, { success: false, error: "Unauthorized" }));
  const first = await w.search("widgets");
  assert.deepEqual([first.answer.provider, tries(first.receipt)], ["firecrawl-keyless", ["firecrawl:error/KEY_REFUSED", "firecrawl-keyless:ok"]]);
  const second = await w.search("gadgets");
  assert.equal(second.answer.provider, "firecrawl-keyless");
  assert.equal(second.receipt.tries[0].failure.code, "KEY_REFUSED");
  const read = await w.fetch(PUBLIC);
  assert.equal(read.answer.via, "firecrawl-keyless");
  assert.equal(fc.got.length, 1, "one request on the refused key, for both tools");
});

for (const [status, kind] of [[402, "quota"], [429, "rate"]]) {
  test(`auto's order: a ${status} from the owner's key holds keyed Firecrawl (${kind}), and keyless Firecrawl answers`, async (t) => {
    const { w, fc } = await autoWeb(t, () => refused(status, { success: false, error: "limited" }, status === 429 ? { "retry-after": "600" } : {}));
    const first = await w.search("widgets");
    assert.equal(first.answer.provider, "firecrawl-keyless");
    assert.deepEqual(tries(first.receipt), [`firecrawl:error/HTTP_${status}`, "firecrawl-keyless:ok"], "tried in order");
    assert.equal(first.receipt.tries[0].limit.kind, kind);
    const second = await w.search("gadgets");
    assert.deepEqual([second.answer.provider, second.receipt.tries[0].outcome], ["firecrawl-keyless", "held"]);
    assert.equal(fc.calls("/v2/search"), 1, "held: not sent again");
  });
}

test("auto's order: keyless Firecrawl's daily limit spent, with no key of the owner's, Parallel answers; the receipt lists each try in turn", async (t) => {
  const free = await firecrawlServer(t, (name) => (name === "firecrawl_search" ? dailyLimit("search") : answers(name)));
  parallelSearch.got = [];
  const w = web.createWeb({ order: { search: AUTO.search.slice(1), fetch: AUTO.fetch.slice(1) }, keys: { parallel: CANARY }, endpoints: { "firecrawl-keyless": free.url }, send: { parallel: parallelSearch }, guard: guardOf(network()), now: () => START });
  const found = await w.search("widgets");
  assert.equal(found.answer.provider, "parallel");
  assert.deepEqual(found.receipt.tries.map((one) => [one.provider, one.outcome]), [["firecrawl-keyless", "error"], ["parallel", "ok"]]);
  assert.deepEqual(parallelSearch.got, ["/v1/search"]);
  const again = await w.search("gadgets");
  assert.deepEqual(again.receipt.tries.map((one) => [one.provider, one.outcome]), [["firecrawl-keyless", "held"], ["parallel", "ok"]]);
});

test("auto's order: a keyed search slower than Firecrawl's own bound (bounds.firecrawlMs) is a timeout, and keyless Firecrawl answers inside the call's one deadline", async (t) => {
  const fc = await keyedServer(t, async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return firecrawlResults(FIRECRAWL_HITS, 2);
  });
  const free = await firecrawlServer(t, (name) => answers(name));
  const w = web.createWeb({ order: AUTO, keys: { firecrawl: FIRECRAWL_CANARY }, ownerPaid: ["firecrawl"], endpoints: { firecrawl: fc.url, "firecrawl-keyless": free.url }, bounds: { searchMs: 1_500, firecrawlMs: 300 }, guard: guardOf(network()), now: () => START });
  const started = performance.now();
  const found = await w.search("widgets");
  assert.ok(performance.now() - started < 1_500, "answered inside the call's deadline");
  assert.equal(found.answer.provider, "firecrawl-keyless");
  assert.deepEqual(tries(found.receipt), ["firecrawl:error/TIMEOUT", "firecrawl-keyless:ok"]);
});
