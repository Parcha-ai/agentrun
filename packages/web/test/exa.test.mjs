// Exa on the run's key, through createWeb: Search for web_search, Contents for web_fetch, each request paid at Exa's list
// price, its settings typed with defaults, its refusals read by status for the run's breaker. Exa is a fake HTTP server on
// loopback (fixtures/fake-keyed.mjs), the network a table: no socket leaves the machine, and the key is a canary.
import assert from "node:assert/strict";
import { test } from "node:test";
import { publicCheck, publicFetch, readPage } from "@parcha/pi-browser";
import * as web from "./fixtures/web-entries.mjs";
import { SEARCH_UNAVAILABLE } from "../dist/search.js";
import { EXA_CANARY, EXA_HITS, exaPage, exaResults, exaUnread, FIRECRAWL_CANARY, FIRECRAWL_HITS, firecrawlResults, keyedServer, ok, refused } from "./fixtures/fake-keyed.mjs";
import { network } from "./fixtures/fake-network.mjs";

const PUBLIC = "http://public.example/";
const NOTES = "http://public.example/notes.txt";
const EVIL = "http://evil.example/";
const START = Date.parse("2026-11-24T12:00:00Z");

/** A Web on a fake Exa answering as `answer` says, with its fees, log lines and clock; `key` null: the run holds none. */
async function exaWeb(t, answer, { settings, order = { search: ["exa"], fetch: ["exa"] }, key = EXA_CANARY } = {}) {
  const exa = await keyedServer(t, answer);
  const net = network();
  const clock = { now: START };
  const fees = [];
  const logs = [];
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  const w = web.createWeb({ order, ...(key ? { keys: { exa: key } } : {}), ...(settings ? { settings: { exa: settings } } : {}), endpoints: { exa: exa.url }, guard, pay: async (fee, send) => (fees.push(fee), web.settledCharge(await send(fee.usd), fee.usd)), now: () => clock.now, log: (event, fields) => logs.push([event, fields]) });
  return { exa, w, clock, fees, logs };
}

/** Fails when the key reaches anything a call hands back or logs. */
const keyless = (label, ...said) => assert.ok(!JSON.stringify(said).includes(EXA_CANARY), `${label}: the key is never handed back`);

test("a search is one paid request to Exa's /search on the run's key: auto, the n asked, each result's highlights bare (Exa sizes them to the query, as its guidance asks); the hits in the one search shape", async (t) => {
  const { exa, w, fees, logs } = await exaWeb(t, () => exaResults(EXA_HITS));
  const { answer, receipt } = await w.search({ objective: " widgets " }, { n: 3 });
  assert.equal(exa.got.length, 1);
  assert.equal(exa.got[0].path, "/search");
  assert.equal(exa.got[0].headers["x-api-key"], EXA_CANARY);
  // MUTATION: highlights sent with a fixed maxCharacters: Exa's guidance asks bare highlights, a limit only where one is required.
  assert.deepEqual(exa.got[0].body, { query: "widgets", type: "auto", numResults: 3, contents: { highlights: true } });
  assert.deepEqual(answer, { provider: "exa", objective: "widgets", queries: ["widgets"], results: [
    { url: "https://first.example/widgets", title: "Widgets, explained", snippet: "Widgets are small parts. … They fit together.", published: "2026-11-01T00:00:00.000Z" },
    { url: "https://second.example/gadgets", title: "Gadgets", snippet: "A second result." },
  ] }, "highlights joined, links as their text, a hit with no URL dropped");
  assert.deepEqual([receipt.provider, receipt.tries.map((one) => [one.provider, one.outcome])], ["exa", [["exa", "ok"]]]);
  assert.deepEqual(fees.map((fee) => [fee.name, fee.by, fee.usd]), [["Exa's search", "exa", 0.007]], "$0.007 an auto search, its highlights in that price");
  assert.equal(receipt.cost.usd, 0.007);
  keyless("search", answer, receipt, logs);
});

test("Exa's settings shape the request and its fee: type, text or highlights and their length, freshness, domains, category", async (t) => {
  const rows = [{ url: "https://first.example/widgets", title: "Widgets", text: "Whole   text of the page." }];
  const { exa, w, fees } = await exaWeb(t, () => exaResults(rows), { settings: { type: "instant", snippet: "text", snippetChars: 500, maxAgeHours: 24, includeDomains: ["first.example"], excludeDomains: ["spam.example"], category: "news" } });
  const { answer } = await w.search({ objective: "widgets" });
  assert.deepEqual(exa.got[0].body, { query: "widgets", type: "instant", numResults: 10, includeDomains: ["first.example"], excludeDomains: ["spam.example"], category: "news", contents: { text: { maxCharacters: 500 }, maxAgeHours: 24 } });
  assert.deepEqual(answer.results, [{ url: "https://first.example/widgets", title: "Widgets", snippet: "Whole text of the page." }]);
  assert.deepEqual(fees.map((fee) => fee.usd), [0.004], "$0.004 an instant search, its text in that price");
});

test("highlights with snippetChars set: Exa is asked for that many characters of them", async (t) => {
  const { exa, w } = await exaWeb(t, () => exaResults(EXA_HITS), { settings: { snippetChars: 800 } });
  await w.search({ objective: "widgets" });
  assert.deepEqual(exa.got[0].body.contents, { highlights: { maxCharacters: 800 } });
});

test("text with snippetChars unset: Exa is asked for 3,000 characters of each result's text, in the search's price", async (t) => {
  const { exa, w, fees } = await exaWeb(t, () => exaResults(EXA_HITS), { settings: { snippet: "text" } });
  await w.search({ objective: "widgets" });
  assert.deepEqual(exa.got[0].body, { query: "widgets", type: "auto", numResults: 10, contents: { text: { maxCharacters: 3_000 } } });
  assert.deepEqual(fees.map((fee) => fee.usd), [0.007], "$0.007 an auto search, its text in that price");
});

test("a setting given as undefined keeps its default, for a search and a fetch: it is the same as unset", async (t) => {
  // MUTATION: settings spread over the defaults: an undefined pageLinks drops the page's links, an undefined type sends no
  // type, an undefined snippetChars or pageVerbosity sends none.
  const unset = { type: undefined, snippet: undefined, snippetChars: undefined, maxAgeHours: undefined, includeDomains: undefined, excludeDomains: undefined, category: undefined, pageVerbosity: undefined, pageLinks: undefined };
  const answer = (path, body) => (path === "/contents" ? exaPage(body.urls[0], "A page.") : exaResults(EXA_HITS));
  const plain = await exaWeb(t, answer);
  const given = await exaWeb(t, answer, { settings: unset });
  for (const { w } of [plain, given]) {
    await w.search({ objective: "widgets" });
    await w.fetch(PUBLIC);
  }
  assert.deepEqual(given.exa.got.map((one) => [one.path, one.body]), plain.exa.got.map((one) => [one.path, one.body]));
  assert.equal(given.exa.got[1].body.text.linkStyle, "full", "links kept");
});

test("settings Exa does not take are refused when the Web is made, never sent", () => {
  for (const exa of [{ type: "turbo" }, { snippet: "summary" }, { snippetChars: 50 }, { snippetChars: 3_001 }, { maxAgeHours: 721 }, { includeDomains: "first.example" }, { category: "blogs" }, { pageVerbosity: "loud" }, { bogus: 1 }]) {
    assert.throws(() => web.createWeb({ order: { search: ["exa"], fetch: [] }, keys: { exa: EXA_CANARY }, settings: { exa } }), /Exa/, JSON.stringify(exa));
  }
});

test("Exa's limits, read by status: a 429 holds it for its Retry-After, a 402 (credit spent) turns it off for the run, unasked", async (t) => {
  const { exa, w, clock } = await exaWeb(t, (_path, _body, n) => (n === 1 ? refused(429, { error: "rate limit", tag: "RATE_LIMIT" }, { "retry-after": "30" }) : n === 2 ? refused(402, { error: "out of credits", tag: "NO_MORE_CREDITS" }) : exaResults(EXA_HITS)));
  const first = await w.search({ objective: "widgets" });
  assert.deepEqual(first.receipt.tries.map((one) => [one.provider, one.outcome, one.limit]), [["exa", "error", { kind: "rate", retryAfter: "30" }]]);
  clock.now += 10_000;
  const held = await w.search({ objective: "gadgets" });
  assert.deepEqual(held.receipt.tries.map((one) => [one.provider, one.outcome]), [["exa", "held"]]);
  assert.equal(exa.got.length, 1, "unasked within the wait");
  clock.now += 21_000;
  const spent = await w.search({ objective: "gadgets" });
  assert.deepEqual(spent.receipt.tries.map((one) => [one.provider, one.outcome, one.limit]), [["exa", "error", { kind: "quota" }]]);
  clock.now += 3_600_000;
  const off = await w.search({ objective: "sprockets" });
  assert.deepEqual(off.answer, { error: SEARCH_UNAVAILABLE });
  assert.equal(exa.got.length, 2, "off for the run");
});

test("a 401 says the run's key is refused, and Exa is not asked again by either tool", async (t) => {
  const { exa, w, logs } = await exaWeb(t, () => refused(401, { error: "Invalid API key", tag: "INVALID_API_KEY" }), { order: { search: ["exa"], fetch: ["exa", "direct"] } });
  const first = await w.search({ objective: "widgets" });
  assert.match(first.answer.error, /Exa refused this run's key \(401\)/);
  const again = await w.search({ objective: "gadgets" });
  assert.match(again.answer.error, /Exa refused this run's key/);
  const page = await w.fetch(PUBLIC);
  assert.deepEqual([page.answer.via, page.receipt.tries.map((one) => [one.provider, one.outcome, one.failure?.code])], ["direct", [["exa", "error", "KEY_REFUSED"], ["direct", "ok", undefined]]], "Exa's turn, unsent, says why");
  assert.equal(exa.got.length, 1);
  keyless("401", first, again, page, logs);
});

test("no Exa key: the search says so, unsent; the fetch's turn says so, unsent", async (t) => {
  const { exa, w } = await exaWeb(t, () => exaResults(EXA_HITS), { key: null, order: { search: ["exa"], fetch: ["exa", "direct"] } });
  const { answer } = await w.search({ objective: "widgets" });
  assert.match(answer.error, /no Exa key \(EXA_API_KEY\)/);
  const page = await w.fetch(PUBLIC);
  assert.deepEqual(page.receipt.tries.map((one) => [one.provider, one.outcome]), [["exa", "error"], ["direct", "ok"]]);
  assert.match(page.receipt.tries[0].error, /no Exa key/);
  assert.equal(exa.got.length, 0);
});

test("a fetch is one paid request to Exa's /contents: the page's text to the most web_fetch reads, compact, links kept; read once a run", async (t) => {
  const text = "# Read by Exa\n\nThe answer is forty-two. See [the registry](https://registry.example/1).";
  const { exa, w, fees } = await exaWeb(t, (path, body) => (path === "/contents" ? exaPage(body.urls[0], text) : undefined));
  const first = await w.fetch(PUBLIC);
  assert.equal(exa.got[0].path, "/contents");
  assert.equal(exa.got[0].headers["x-api-key"], EXA_CANARY);
  assert.deepEqual(exa.got[0].body, { urls: [PUBLIC], text: { maxCharacters: 1_000_001, verbosity: "compact", linkStyle: "full" } });
  assert.deepEqual([first.answer.ok, first.answer.via, first.answer.title, first.answer.text, first.answer.links], [true, "exa", "Read by Exa", text, []], "the link its text writes is not listed again");
  assert.deepEqual([first.receipt.provider, first.receipt.tries.map((one) => [one.provider, one.outcome]), first.receipt.cost.usd], ["exa", [["exa", "ok"]], 0.001]);
  assert.deepEqual(fees.map((fee) => [fee.name, fee.usd]), [["Exa's contents", 0.001]]);
  const again = await w.fetch(PUBLIC, { part: { offset: 10 } });
  assert.equal(again.receipt.cache, "hit");
  assert.equal(exa.got.length, 1, "the page is read once a run");
});

test("Exa's fetch settings: freshness, verbosity and links shape the request", async (t) => {
  const { exa, w } = await exaWeb(t, (_path, body) => exaPage(body.urls[0], "Fresh text."), { settings: { maxAgeHours: 0, pageVerbosity: "standard", pageLinks: false } });
  await w.fetch(PUBLIC);
  assert.deepEqual(exa.got[0].body, { urls: [PUBLIC], text: { maxCharacters: 1_000_001, verbosity: "standard" }, maxAgeHours: 0 });
});

test("a page Exa could not read is a failed turn naming its tag; the direct fetch behind it reads the page; a 402 keeps Exa unasked after", async (t) => {
  const { exa, w } = await exaWeb(t, (_path, body, n) => (n === 1 ? exaUnread(body.urls[0]) : n === 2 ? refused(402, { error: "out of credits" }) : exaPage(body.urls[0], "late")), { order: { search: [], fetch: ["exa", "direct"] } });
  const first = await w.fetch(PUBLIC);
  assert.deepEqual([first.answer.via, first.receipt.tries.map((one) => [one.provider, one.outcome])], ["direct", [["exa", "error"], ["direct", "ok"]]]);
  assert.match(first.receipt.tries[0].error, /CRAWL_NOT_FOUND/);
  const second = await w.fetch(NOTES);
  assert.deepEqual(second.receipt.tries.map((one) => [one.provider, one.outcome, one.limit]), [["exa", "error", { kind: "quota" }], ["direct", "ok", undefined]]);
  const third = await w.fetch(`${PUBLIC}?run=a`);
  assert.deepEqual(third.receipt.tries.map((one) => [one.provider, one.outcome, one.failure?.code]), [["exa", "held", "HELD"], ["direct", "ok", undefined]], "a held turn is on the receipt, as search's is");
  assert.equal(exa.got.length, 2, "off for the run after its credit ran out");
});

test("Exa alone in the fetch order: a page it could not read is no page, the turn says why; a URL the guard refuses never goes", async (t) => {
  const { exa, w } = await exaWeb(t, (_path, body) => exaUnread(body.urls[0], "SOURCE_NOT_AVAILABLE", 403), { order: { search: [], fetch: ["exa"] } });
  const page = await w.fetch(PUBLIC);
  assert.deepEqual([page.answer.ok, page.answer.via, page.receipt.provider, page.receipt.tries.map((one) => [one.provider, one.outcome])], [false, "none", null, [["exa", "error"]]]);
  const evil = await w.fetch(EVIL);
  assert.equal(evil.answer.ok, false);
  assert.equal(exa.got.length, 1, "the private host never reached Exa");
});

// Exa names the URL it read, and its read cuts that url at URL_MAX. A password running past the cut leaves no "@" for a
// later scrub to find, and the cut url no longer parses: Exa's read clears them before its cut.
test("Exa's page url whose password runs past where a url is cut: the page web_fetch returns names it without any part of them", async (t) => {
  // Synthetic, built in code: a user name and a password padded past the cut.
  const at = new URL(`${PUBLIC}landed`);
  at.username = "web-user";
  at.password = `not-a-secret${"x".repeat(web.URL_MAX)}`;
  const landed = at.href;
  assert.ok(landed.indexOf("not-a-secret") < web.URL_MAX && landed.indexOf("@") > web.URL_MAX, "the cut of the url ends inside them");
  const { w, logs } = await exaWeb(t, (path) => (path === "/contents" ? exaPage(landed, "Read after a redirect.") : undefined), { order: { search: [], fetch: ["exa", "direct"] } });
  const { answer, receipt } = await w.fetch(PUBLIC);
  assert.deepEqual([answer.ok, answer.via], [true, "exa"], "Exa read the page");
  const where = { "exa: the receipt turns": receipt.tries, "exa: the page": answer, "exa: the text the model reads": receipt.out, "exa: the log": logs };
  const leaks = Object.entries(where).filter(([, what]) => /web-user|not-a-secr/.test(typeof what === "string" ? what : JSON.stringify(what))).map(([name]) => name);
  assert.deepEqual(leaks, [], `no part of them in: ${leaks.join("; ")}`);
  assert.equal(answer.url, `${PUBLIC}landed`, "the page's url, without them");
});

test("Exa's answer of something other than its results is a failed turn, never thrown", async (t) => {
  const { w } = await exaWeb(t, () => ok({ unexpected: true }));
  const { answer, receipt } = await w.search({ objective: "widgets" });
  assert.match(answer.error, /Exa's search answered no results/);
  assert.deepEqual(receipt.tries.map((one) => one.outcome), ["error"]);
});

// An answer whose headers came (200, or a status this server reads) and whose body then broke: a socket reset, the
// request's own timeout (a TimeoutError), or a stop (an AbortError, with no stop by the caller's signal: a stop as every
// provider types one, thrownFailure). Exa's fake sends one chunk and then breaks as `breaks` says; Firecrawl's answers
// whole. A caller's stop is the signal's, tested on its own below.
const BROKEN = {
  reset: () => new TypeError("terminated"),
  timeout: () => new DOMException("The operation was aborted due to timeout", "TimeoutError"),
  abort: () => new DOMException("This operation was aborted", "AbortError"),
};
/** What each way of breaking is typed as, with no stop by the caller. */
const BROKEN_CODE = { reset: "CONNECT", timeout: "TIMEOUT", abort: "STOPPED" };

/** A send whose answer is `status` with `headers`, one chunk of body, then `breaks()`'s error, or, with `breaks` null, the
 *  request's own signal's reason once it aborts. `asked` counts the requests. */
function brokenSend(status, breaks, headers = {}) {
  const sent = { asked: 0 };
  sent.send = async (_url, init) => {
    sent.asked += 1;
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) return controller.enqueue(new TextEncoder().encode('{"requestId":"req-exa-1","results":['));
        if (breaks) return controller.error(breaks());
        return new Promise((resolve) => {
          const stop = () => (controller.error(init.signal.reason), resolve());
          if (init.signal.aborted) stop();
          else init.signal.addEventListener("abort", stop, { once: true });
          sent.waiting?.();
        });
      },
    });
    return new Response(body, { status, headers: { "content-type": "application/json", ...headers } });
  };
  return sent;
}

/** A send answering `answer` ({status, headers, json}) whole. */
const wholeSend = (answer) => async () => new Response(JSON.stringify(answer.json), { status: answer.status, headers: { "content-type": "application/json", ...answer.headers } });

/** A Web on a breaking Exa, a whole Firecrawl behind it for search and the guarded direct fetch for fetch. */
function brokenWeb(exaSend) {
  const net = network();
  const guard = { fetch: (url, options) => publicFetch(url, { lookup: net.lookup, fetchImpl: net.fetchImpl, ...options }), check: (url, options) => publicCheck(url, { lookup: net.lookup, ...options }), html: readPage };
  return web.createWeb({ order: { search: ["exa", "firecrawl"], fetch: ["exa", "direct"] }, keys: { exa: EXA_CANARY, firecrawl: FIRECRAWL_CANARY }, send: { exa: exaSend, firecrawl: wholeSend(firecrawlResults(FIRECRAWL_HITS)) }, guard, pay: async (fee, send) => web.settledCharge(await send(fee.usd), fee.usd), now: () => START });
}

const turns = (receipt) => receipt.tries.map((one) => [one.provider, one.outcome, one.failure?.class, one.failure?.code]);

test("Exa's answer whose body breaks after its 200 headers is a failed turn typed by why: web_fetch goes on to the direct fetch, web_search to Firecrawl", async () => {
  for (const [how, breaks] of Object.entries(BROKEN)) {
    const code = BROKEN_CODE[how];
    const w = brokenWeb(brokenSend(200, breaks).send);
    const page = await w.fetch(PUBLIC);
    assert.deepEqual([page.answer.ok, page.answer.via, turns(page.receipt)], [true, "direct", [["exa", "error", "infra", code], ["direct", "ok", undefined, undefined]]], `fetch, ${how}`);
    const found = await w.search({ objective: "widgets" });
    assert.deepEqual([found.answer.provider, turns(found.receipt)], ["firecrawl", [["exa", "error", "infra", code], ["firecrawl", "ok", undefined, undefined]]], `search, ${how}`);
  }
});

test("Exa's 402 or 429 whose body breaks after its headers is still read by its status: a 402 holds both tools, a 429 its tool", async () => {
  for (const [code, breaks] of Object.entries(BROKEN)) {
    const quota = brokenWeb(brokenSend(402, breaks).send);
    const page = await quota.fetch(PUBLIC);
    assert.deepEqual(turns(page.receipt), [["exa", "error", "quota", "HTTP_402"], ["direct", "ok", undefined, undefined]], `402, ${code}`);
    const found = await quota.search({ objective: "widgets" });
    assert.deepEqual(turns(found.receipt), [["exa", "held", "quota", "HELD"], ["firecrawl", "ok", undefined, undefined]], `402 holds search too, ${code}`);
    const rate = brokenWeb(brokenSend(429, breaks).send);
    const limited = await rate.search({ objective: "widgets" });
    assert.deepEqual(turns(limited.receipt), [["exa", "error", "rate", "HTTP_429"], ["firecrawl", "ok", undefined, undefined]], `429, ${code}`);
  }
});

test("a search stopped while Exa's body is read: the call answers, its Exa turn says it was stopped", async () => {
  const exa = brokenSend(200, null);
  const w = brokenWeb(exa.send);
  const call = new AbortController();
  exa.waiting = () => call.abort();
  const found = await w.search({ objective: "widgets" }, { signal: call.signal });
  assert.ok("error" in found.answer, "no results from a stopped search");
  assert.deepEqual(turns(found.receipt), [["exa", "error", "infra", "STOPPED"]], "Firecrawl is not started on a spent deadline");
  assert.equal(exa.asked, 1);
});

test("a fetch turn Exa is not asked, its key refused earlier or the URL refused by the guard, is on the receipt as search's is", async (t) => {
  const { exa, w } = await exaWeb(t, () => refused(401, { error: "Invalid API key", tag: "INVALID_API_KEY" }), { order: { search: ["exa"], fetch: ["exa", "direct"] } });
  const first = await w.fetch(PUBLIC);
  assert.deepEqual(turns(first.receipt), [["exa", "error", "refused", "INVALID_API_KEY"], ["direct", "ok", undefined, undefined]]);
  const second = await w.fetch(NOTES);
  assert.deepEqual(turns(second.receipt), [["exa", "error", "refused", "KEY_REFUSED"], ["direct", "ok", undefined, undefined]], "refused earlier: a turn, unsent");
  const found = await w.search({ objective: "widgets" });
  assert.deepEqual(turns(found.receipt), [["exa", "error", "refused", "KEY_REFUSED"]], "search's turn, for the same refusal");
  assert.equal(exa.got.length, 1);
  const { w: fresh } = await exaWeb(t, (_path, body) => exaPage(body.urls[0], "never"), { order: { search: [], fetch: ["exa", "direct"] } });
  const evil = await fresh.fetch(EVIL);
  assert.deepEqual(turns(evil.receipt)[0], ["exa", "error", "refused", "GUARD"], "the guard's refusal: a turn, unsent");
});

test("Exa's 402 or 429 whose body breaks keeps what its status said: the 402 a quota of the whole key, the 429 its Retry-After, and the next search held by it", async () => {
  for (const [code, breaks] of Object.entries(BROKEN)) {
    const quota = brokenWeb(brokenSend(402, breaks).send);
    const spent = await quota.search({ objective: "widgets" });
    assert.deepEqual([turns(spent.receipt)[0], spent.receipt.tries[0].limit, spent.receipt.tries[0].failure.covers], [["exa", "error", "quota", "HTTP_402"], { kind: "quota" }, "key"], `402, ${code}`);
    const rate = brokenWeb(brokenSend(429, breaks, { "retry-after": "30" }).send);
    const limited = await rate.search({ objective: "widgets" });
    assert.deepEqual([turns(limited.receipt)[0], limited.receipt.tries[0].limit], [["exa", "error", "rate", "HTTP_429"], { kind: "rate", retryAfter: "30" }], `429, ${code}`);
    const next = await rate.search({ objective: "gadgets" });
    assert.deepEqual(turns(next.receipt), [["exa", "held", "rate", "HELD"], ["firecrawl", "ok", undefined, undefined]], `held for its Retry-After, ${code}`);
  }
});

/** A send that never answers: once the request's signal aborts, it fails with that signal's reason, as fetch does. */
function hangingSend() {
  const sent = { asked: 0 };
  sent.send = (_url, init) => {
    sent.asked += 1;
    return new Promise((_resolve, reject) => {
      const stop = () => reject(init.signal.reason);
      if (init.signal.aborted) stop();
      else init.signal.addEventListener("abort", stop, { once: true });
      sent.waiting?.();
    });
  };
  return sent;
}

test("a search the run stops with a reason of its own (an Error, not an AbortError), before Exa's headers or while its body is read, is a stopped turn", async () => {
  for (const [label, exa] of [["before the headers", hangingSend()], ["mid-body", brokenSend(200, null)]]) {
    const w = brokenWeb(exa.send);
    const call = new AbortController();
    exa.waiting = () => call.abort(new Error("the run was stopped"));
    const found = await w.search({ objective: "widgets" }, { signal: call.signal });
    assert.deepEqual(turns(found.receipt), [["exa", "error", "infra", "STOPPED"]], label);
    assert.equal(exa.asked, 1);
  }
});
