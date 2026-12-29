// Each provider's failure typed on the receipt: its class (infra, quota, rate, error, refused, not_text), a machine code
// (the provider's own where it names one) and the message in our words. The model's answer is unchanged: the page and
// the search error carry no `failure`.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import { dailyLimit, firecrawlServer, refusal } from "./fixtures/fake-firecrawl.mjs";
import { EXA_CANARY, exaUnread, keyedServer, refused } from "./fixtures/fake-keyed.mjs";
import { CANARY } from "./fixtures/faux-parallel.mjs";
import { network } from "./fixtures/fake-network.mjs";

const PUBLIC = "http://public.example/";
const START = Date.parse("2026-11-24T12:00:00Z");
const guardOf = (net) => ({ fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage });
const typed = (one) => one.failure && [one.failure.class, one.failure.code, one.failure.message === one.error];

test("keyed Exa: a refused key, spent credit, a rate limit, a 5xx and a page it could not read, each typed", async (t) => {
  const answer = { "/contents": refused(401, { error: "Invalid API key", tag: "INVALID_API_KEY" }) };
  const exa = await keyedServer(t, (path) => answer[path]);
  const webOf = () => web.createWeb({ order: { search: ["exa"], fetch: ["exa", "direct"] }, keys: { exa: EXA_CANARY }, endpoints: { exa: exa.url }, guard: guardOf(network()), now: () => START });
  const w = webOf();
  assert.deepEqual(typed((await w.fetch(PUBLIC)).receipt.tries[0]), ["refused", "INVALID_API_KEY", true]);
  assert.deepEqual(typed((await w.search({ objective: "widgets" })).receipt.tries[0]), ["refused", "KEY_REFUSED", true]);
  const cases = [
    [refused(402, { error: "out of credits" }), ["quota", "HTTP_402", true]],
    [refused(429, { error: "slow down" }, { "retry-after": "30" }), ["rate", "HTTP_429", true]],
    [refused(503, { error: "down" }), ["infra", "HTTP_503", true]],
    [exaUnread(PUBLIC), ["error", "CRAWL_NOT_FOUND", true]],
  ];
  for (const [said, expected] of cases) {
    answer["/contents"] = said;
    const page = await webOf().fetch(PUBLIC);
    assert.deepEqual(typed(page.receipt.tries[0]), expected, JSON.stringify(said.json));
    assert.equal(page.answer.via, "direct");
    assert.equal("failure" in page.answer, false, "the page carries no failure");
  }
});

test("keyed Exa with no key: refused, unsent", async () => {
  const w = web.createWeb({ order: { search: ["exa"], fetch: ["exa", "direct"] }, guard: guardOf(network()), now: () => START });
  const found = await w.search({ objective: "widgets" });
  assert.deepEqual(typed(found.receipt.tries[0]), ["refused", "NO_KEY", true]);
  assert.equal("failure" in found.answer, false, "the search's error carries no failure");
});

test("keyless Firecrawl: its daily limit is a quota and holds the key, so the same Web's search is held; its keyless limit a rate limit; each with its code", async (t) => {
  const fc = await firecrawlServer(t, (name) => (name === "firecrawl_scrape" ? dailyLimit("scrape") : refusal("KEYLESS_LIMIT_REACHED", { retryAfter: 30 })));
  const w = web.createWeb({ order: { search: ["firecrawl-keyless"], fetch: ["firecrawl-keyless", "direct"] }, endpoints: { "firecrawl-keyless": fc.url }, guard: guardOf(network()), now: () => START });
  assert.deepEqual(typed((await w.fetch(PUBLIC)).receipt.tries[0]), ["quota", "DAILY_LIMIT", true]);
  assert.deepEqual(typed((await w.search({ objective: "widgets" })).receipt.tries[0]), ["quota", "HELD", false], "the daily limit holds the key: the same Web's search is held, unsent");
  const fresh = web.createWeb({ order: { search: ["firecrawl-keyless"], fetch: ["firecrawl-keyless", "direct"] }, endpoints: { "firecrawl-keyless": fc.url }, guard: guardOf(network()), now: () => START });
  assert.deepEqual(typed((await fresh.search({ objective: "widgets" })).receipt.tries[0]), ["rate", "KEYLESS_LIMIT_REACHED", true]);
  assert.deepEqual(await web.firecrawlScrape(PUBLIC, { endpoint: fc.url, now: () => START }), { error: "Keyless Firecrawl will not serve this server's fetches now (its free daily limit is spent): it is not asked again before 00:00 UTC", limit: { kind: "quota", retryAfter: "Wed, 25 Nov 2026 00:00:00 GMT" } }, "the exported scrape answers as before");
});

test("Parallel: no key and spent credit on an extract, typed", async () => {
  const none = web.createWeb({ order: { search: ["parallel"], fetch: ["parallel", "direct"] }, guard: guardOf(network()), now: () => START });
  assert.deepEqual(typed((await none.fetch(PUBLIC)).receipt.tries[0]), ["refused", "NO_KEY", true]);
  const send = async () => new Response("{}", { status: 402, headers: { "content-type": "application/json" } });
  const w = web.createWeb({ order: { search: ["parallel"], fetch: ["parallel", "direct"] }, keys: { parallel: CANARY }, send: { parallel: send }, guard: guardOf(network()), now: () => START });
  const page = await w.fetch(PUBLIC);
  assert.deepEqual([typed(page.receipt.tries[0]), page.answer.parallel], [["quota", "HTTP_402", true], "out of quota for the rest of this run"]);
});

test("keyless Exa: a 429 is a rate limit, a 403 a refused connection", async () => {
  for (const [status, expected] of [[429, ["rate", "HTTP_429", true]], [403, ["refused", "CONNECTION_REFUSED", true]]]) {
    const send = async () => new Response("", { status, headers: { "retry-after": "60" } });
    const w = web.createWeb({ order: { search: ["exa-keyless"], fetch: ["direct"] }, send: { "exa-keyless": send }, guard: guardOf(network()), now: () => START });
    assert.deepEqual(typed((await w.search({ objective: "widgets" })).receipt.tries[0]), expected);
  }
});

test("the direct fetch: a page that ends short of the length its host stated is a failed read on the receipt, not the page", async () => {
  const net = network();
  const SHORT = "http://public.example/short";
  const fetchImpl = async (url, init) => (url.href === SHORT ? new Response("<html><body>Half a pa", { status: 200, headers: { "content-type": "text/html", "content-length": "100" } }) : net.fetchImpl(url, init));
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: guardOf({ ...net, fetchImpl }), now: () => START });
  const page = await w.fetch(SHORT);
  assert.equal(page.answer.ok, false, "never the cut page");
  assert.equal(page.answer.error, "the page ended at 21 of the 100 bytes its host stated");
  const [one] = page.receipt.tries;
  assert.deepEqual([one.provider, one.outcome, one.failure.class, one.failure.code, one.failure.message], ["direct", "error", "infra", "CONNECT", page.answer.error]);
  assert.equal("failure" in page.answer, false, "the page carries no failure");
});

test("the direct fetch over a socket: a kept-alive page reset (a TCP reset) before its content-length, or before the last chunk of one sent with none, is that failed read, infra CONNECT as before", async (t) => {
  const marker = `/${randomUUID()}`;
  const server = createServer((req, res) => {
    const stated = req.url === `${marker}/stated`;
    if (!stated && req.url !== `${marker}/unstated`) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "text/html", ...(stated ? { "content-length": "100" } : {}) });
    res.write("x".repeat(40));
    // A TCP reset mid-body (undici's ECONNRESET), as a CDN or proxy that drops the page sends.
    setImmediate(() => res.socket.resetAndDestroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const net = network();
  // The guard refuses loopback: the request goes to the fixture through Node's own fetch (undici's), the guard's pinned
  // dispatcher left out (it dials the public address it checked).
  const fetchImpl = (url, { dispatcher: _pinned, ...init }) => fetch(`http://127.0.0.1:${server.address().port}${marker}${url.pathname}`, init);
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: guardOf({ ...net, fetchImpl }), now: () => START });
  const failureOf = async (path) => {
    const page = await w.fetch(`http://public.example${path}`);
    const [one] = page.receipt.tries;
    return [page.answer.ok, page.answer.error, one.failure.class, one.failure.code];
  };
  assert.deepEqual(await failureOf("/stated"), [false, "the page ended short of the 100 bytes its host stated", "infra", "CONNECT"]);
  // Node's server sends a body with no content-length chunked: reset before its last chunk.
  assert.deepEqual(await failureOf("/unstated"), [false, "the page ended before its last chunk", "infra", "CONNECT"]);
});

test("the direct fetch: a page's status, the guard's refusal and a page that is not text, typed on the receipt alone", async () => {
  const w = web.createWeb({ order: { search: [], fetch: ["direct"] }, guard: guardOf(network()), now: () => START });
  const cases = [
    ["http://public.example/missing", ["error", "PAGE_404", false]],
    ["http://evil.example/", ["refused", "GUARD", false]],
    // A body that is not text has its own code, from the guard's typed fact (web-fetch-not-text.test.mjs).
    ["http://public.example/image.png", ["refused", "NOT_TEXT", false]],
  ];
  for (const [url, expected] of cases) {
    const page = await w.fetch(url);
    const [one] = page.receipt.tries;
    assert.deepEqual([one.failure.class, one.failure.code], expected.slice(0, 2), url);
    assert.equal(one.failure.message, page.answer.refused ?? page.answer.error, url);
    assert.equal("failure" in page.answer, false, "the page carries no failure");
  }
});
