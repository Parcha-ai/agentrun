// What a search's `after` left out is said: the answer counts the results the filter dropped (`dropped`, beside `after`),
// the model's text says the count in one line, and each provider's turn on the receipt carries its own count. A provider
// the filter left with none passes the call on, and where every provider is left with none, the answer says the date
// emptied it. With no after, or nothing dropped, the answer is as it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import fakeExa from "./fixtures/faux-exa.mjs";

const AFTER = "2026-12-11";
const hit = (url, published) => ({ url, title: "", snippet: "", ...(published ? { published } : {}) });
const OLD_A = hit("https://old.example/a", "2026-11-01");
const OLD_B = hit("https://old.example/b", "2026-12-10T23:00:00.000Z");
const NEW_A = hit("https://new.example/a", "2026-12-12");
const UNDATED = hit("https://undated.example/a");

/** A native search answering `results` as they are. */
const native = (results) => async (query) => ({ answer: { provider: "native", objective: query, queries: [query], results } });
/** Parallel's /v1/search answering `rows` ({url, publish_date?}). */
const parallel = (rows) => async () => Response.json({ results: rows.map((row) => ({ title: "", excerpts: ["e"], ...row })), usage: [{ name: "sku_search", count: 1 }] });
const KEY = "parallel-dropped-canary";
const turns = (receipt) => receipt.tries.map(({ provider, outcome, dropped }) => [provider, outcome, dropped]);

test("every result dropped: the answer counts them beside after, the model's text says so, and the receipt's turn carries the count", async () => {
  const w = web.createWeb({ order: { search: ["native"], fetch: [] }, native: native([OLD_A, OLD_B]) });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.deepEqual([answer.results, answer.after, answer.dropped], [[], AFTER, 2]);
  assert.match(web.searchText(answer), /\n2 results dropped by after=2026-12-11\n/);
  assert.deepEqual(turns(receipt), [["native", "empty", 2]]);
});

test("some results dropped: the kept results stand as the provider gave them, and the count is said", async () => {
  const w = web.createWeb({ order: { search: ["parallel"], fetch: [] }, keys: { parallel: KEY }, send: { parallel: parallel([{ url: NEW_A.url, publish_date: NEW_A.published }, { url: OLD_A.url, publish_date: OLD_A.published }, { url: UNDATED.url }]) } });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.deepEqual(answer.results, [{ url: NEW_A.url, title: "", snippet: "e", published: NEW_A.published }, { url: UNDATED.url, title: "", snippet: "e" }]);
  assert.equal(answer.dropped, 1);
  assert.match(web.searchText(answer), /\n1 result dropped by after=2026-12-11\n/);
  assert.deepEqual(turns(receipt), [["parallel", "ok", 1]]);
});

test("keyless Exa's dated result dropped: its count is said as any provider's is", async () => {
  const w = web.createWeb({ order: { search: ["exa-keyless"], fetch: [] }, send: { "exa-keyless": fakeExa } });
  const { answer, receipt } = await w.search({ objective: "widgets", n: 3, after: "2026-11-01" });
  assert.deepEqual([answer.results.length, answer.dropped], [2, 1]);
  assert.deepEqual(turns(receipt), [["exa-keyless", "ok", 1]]);
});

test("nothing dropped: no count, no line, and the receipt's turn as before", async () => {
  const w = web.createWeb({ order: { search: ["native"], fetch: [] }, native: native([NEW_A, UNDATED]) });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.equal("dropped" in answer, false);
  assert.doesNotMatch(web.searchText(answer), /dropped by/);
  assert.equal("dropped" in receipt.tries[0], false);
});

test("no after: the answer, its text and the receipt's turn are as they were, byte for byte", async () => {
  const w = web.createWeb({ order: { search: ["native"], fetch: [] }, native: native([OLD_A, NEW_A]) });
  const { answer, receipt } = await w.search({ objective: "news" });
  assert.equal(JSON.stringify(answer), JSON.stringify({ provider: "native", objective: "news", queries: ["news"], results: [OLD_A, NEW_A] }));
  assert.equal(web.searchText(answer), `${JSON.stringify(answer)}\n${web.CITE}`);
  assert.deepEqual(Object.keys(receipt.tries[0]).sort(), ["ms", "outcome", "provider"]);
  const given = { provider: "native", objective: "o", queries: ["o"], results: [OLD_A] };
  assert.equal(web.resultsAfter(given, undefined), given, "no after: the same answer");
});

test("one provider emptied by after passes the call on: the answer's count is the served provider's, each turn its own", async () => {
  const w = web.createWeb({ order: { search: ["native", "parallel"], fetch: [] }, native: native([OLD_A, OLD_B]), keys: { parallel: KEY }, send: { parallel: parallel([{ url: NEW_A.url, publish_date: NEW_A.published }, { url: OLD_A.url, publish_date: OLD_A.published }]) } });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.deepEqual([answer.provider, answer.results.map((one) => one.url), answer.dropped], ["parallel", [NEW_A.url], 1]);
  assert.deepEqual(turns(receipt), [["native", "empty", 2], ["parallel", "ok", 1]]);
});

test("every provider emptied by after: the answer says the date emptied it, and each turn carries its count", async () => {
  const w = web.createWeb({ order: { search: ["native", "parallel"], fetch: [] }, native: native([OLD_A, OLD_B]), keys: { parallel: KEY }, send: { parallel: parallel([{ url: OLD_A.url, publish_date: OLD_A.published }]) } });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.deepEqual([answer.provider, answer.results, answer.dropped, answer.after], ["native", [], 2, AFTER]);
  assert.match(web.searchText(answer), /2 results dropped by after=2026-12-11/);
  assert.deepEqual(turns(receipt), [["native", "empty", 2], ["parallel", "empty", 1]]);
});

test("a provider that found nothing and one the date emptied: the answer is the one after emptied, so it says why", async () => {
  const w = web.createWeb({ order: { search: ["native", "parallel"], fetch: [] }, native: native([]), keys: { parallel: KEY }, send: { parallel: parallel([{ url: OLD_A.url, publish_date: OLD_A.published }]) } });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.deepEqual([answer.provider, answer.results, answer.dropped], ["parallel", [], 1]);
  assert.deepEqual(turns(receipt), [["native", "empty", undefined], ["parallel", "empty", 1]]);
  assert.equal(receipt.provider, "parallel");
});

test("emptied by after while another provider is held: the answer's words say the date left them out", async () => {
  const now = Date.parse("2026-12-13T15:00:00.000Z");
  const w = web.createWeb({ order: { search: ["native", "parallel"], fetch: [] }, native: native([OLD_A, OLD_B]), keys: { parallel: KEY }, send: { parallel: async () => assert.fail("a held provider is not asked") }, holds: [{ provider: "parallel", tool: "search", kind: "rate", until: now + 60_000 }], now: () => now });
  const { answer } = await w.search({ objective: "news", after: AFTER });
  assert.match(answer.error, /^native found no results \(2 results dropped by after=2026-12-11\), and parallel is rate-limited until /);
});

test("a provider that found nothing, then one the date emptied that met a rate limit: the answer still says the search is short of it", async () => {
  const now = Date.parse("2026-12-13T15:00:00.000Z");
  const limited = async (query) => ({ answer: { provider: "native", objective: query, queries: [query], results: [OLD_A, OLD_B] }, limit: { kind: "rate", retryAfter: 60 } });
  const w = web.createWeb({ order: { search: ["parallel", "native"], fetch: [] }, keys: { parallel: KEY }, send: { parallel: parallel([]) }, native: limited, now: () => now });
  const { answer, receipt } = await w.search({ objective: "news", after: AFTER });
  assert.match(answer.error, /^native found no results \(2 results dropped by after=2026-12-11\), and native is rate-limited until /);
  assert.deepEqual(turns(receipt), [["parallel", "empty", undefined], ["native", "empty", 2]]);
});

test("an answer near the size bound keeps its dropped line and its citation line within the bound", () => {
  // One result sized so the answer's JSON lands just under the room the citation line alone leaves: the dropped line is
  // what would cross the bound.
  const room = web.SEARCH_MAX_CHARS - web.CITE.length - 1;
  const sized = (snippet) => web.resultsAfter({ provider: "native", objective: "news", queries: ["news"], results: [{ ...NEW_A, snippet }, OLD_A, OLD_B] }, AFTER);
  const answer = sized("y".repeat(room - JSON.stringify(sized("")).length - 5));
  assert.equal(JSON.stringify(answer).length, room - 5);
  const text = web.searchText(answer);
  assert.ok(text.length <= web.SEARCH_MAX_CHARS, `${text.length} within ${web.SEARCH_MAX_CHARS}`);
  assert.match(text, /\n2 results dropped by after=2026-12-11\n/);
  assert.ok(text.endsWith(`\n${web.CITE}`));
});
