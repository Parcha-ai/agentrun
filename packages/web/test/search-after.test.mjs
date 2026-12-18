// A search's `after`: the earliest publish date it keeps, YYYY-MM-DD in UTC. searchArgs keeps a real date that is not in
// the future and drops anything else; each provider is asked for it in its own form (Parallel's source_policy.after_date,
// Firecrawl's tbs custom date range, Exa's startPublishedDate, the native search's words); and one filter for every
// provider drops a result whose publish date is known and earlier, keeping undated ones.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as web from "./fixtures/web-entries.mjs";
import { exaSearchBody } from "../dist/providers/exa.js";
import { firecrawlSearchBody } from "../dist/providers/firecrawl.js";
import { parallelSearchBody } from "../dist/providers/parallel.js";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { exaResults, EXA_CANARY, keyedServer, ok } from "./fixtures/fake-keyed.mjs";
import fakeExa from "./fixtures/faux-exa.mjs";

const DAY = 86_400_000;
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);

test("searchArgs keeps a real date in YYYY-MM-DD as after, trimmed", () => {
  assert.equal(web.searchArgs({ objective: "news", after: "2026-12-11" }).after, "2026-12-11");
  assert.equal(web.searchArgs({ objective: "news", after: " 2026-12-11 " }).after, "2026-12-11");
  assert.equal(web.searchArgs({ objective: "news", after: today() }).after, today(), "today is kept");
});

test("searchArgs drops an after that is not a real date, not YYYY-MM-DD, or in the future, and asks the rest as before", () => {
  for (const after of ["2026-02-30", "2026-13-01", "12/11/2026", "2026-12-11T00:00:00Z", "yesterday", "", 20261211, null, ["2026-12-11"], "2999-01-01", daysAgo(-2)]) {
    const ask = web.searchArgs({ objective: "news", queries: ["claude code"], n: 3, after });
    assert.equal("after" in ask, false, `${JSON.stringify(after)} is dropped`);
    assert.deepEqual(ask, { objective: "news", queries: ["claude code"], n: 3 }, `${JSON.stringify(after)}: the rest of the ask stands`);
  }
});

test("Parallel is asked after as source_policy.after_date; a server afterDate setting yields to a later per-call date, and wins when it is the later", () => {
  const ask = { objective: "news", queries: ["q"], n: 5, after: "2026-12-11" };
  assert.deepEqual(parallelSearchBody(ask).advanced_settings.source_policy, { after_date: "2026-12-11" });
  assert.equal(parallelSearchBody(ask, { afterDate: "2026-01-01" }).advanced_settings.source_policy.after_date, "2026-12-11", "the later of the two: the call's");
  assert.equal(parallelSearchBody({ ...ask, after: "2025-06-01" }, { afterDate: "2026-01-01" }).advanced_settings.source_policy.after_date, "2026-01-01", "the later of the two: the server's");
  assert.deepEqual(parallelSearchBody(ask, { includeDomains: ["x.com"] }).advanced_settings.source_policy, { include_domains: ["x.com"], after_date: "2026-12-11" }, "beside the domains");
  assert.equal("source_policy" in parallelSearchBody({ objective: "news", queries: ["q"], n: 5 }).advanced_settings, false, "no after, no source policy");
});

test("keyed Firecrawl is asked after as tbs's custom date range (M/D/YYYY), narrowing a server tbs setting for that call", () => {
  const now = Date.parse("2026-12-13T15:00:00.000Z");
  assert.equal(firecrawlSearchBody("q", 4, {}, "2026-12-11").tbs, "cdr:1,cd_min:12/11/2026");
  assert.equal(firecrawlSearchBody("q", 4, {}, "2026-03-05").tbs, "cdr:1,cd_min:3/5/2026", "no leading zeros");
  assert.equal(firecrawlSearchBody("q", 4, { tbs: "qdr:w" }, "2026-12-11", now).tbs, "cdr:1,cd_min:12/11/2026", "a call's date inside the server's week narrows it");
  assert.equal(firecrawlSearchBody("q", 4, { tbs: "qdr:w" }, "2026-11-01", now).tbs, "qdr:w", "a call's date before the server's week leaves it as it is");
  assert.equal(firecrawlSearchBody("q", 4, { tbs: "qdr:w" }).tbs, "qdr:w", "no after: the server's tbs");
  assert.deepEqual(firecrawlSearchBody("q", 4), { query: "q", limit: 4 }, "neither: no tbs");
});

test("keyed Exa is asked after as startPublishedDate, ISO at the start of that day in UTC", () => {
  assert.equal(exaSearchBody("q", 4, {}, "2026-12-11").startPublishedDate, "2026-12-11T00:00:00.000Z");
  assert.equal("startPublishedDate" in exaSearchBody("q", 4), false);
});

test("Web.search sends a call's after to Parallel and keeps it on the answer", async () => {
  const sent = [];
  const send = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ search_id: "s1", results: [{ url: "https://new.example/1", title: "New", publish_date: today(), excerpts: ["fresh"] }], usage: [{ name: "sku_search", count: 1 }] });
  };
  const w = web.createWeb({ order: { search: ["parallel"], fetch: [] }, keys: { parallel: "parallel-after-canary" }, send: { parallel: send }, settings: { parallel: { afterDate: "2020-01-01" } } });
  const { answer } = await w.search({ objective: "what's new", queries: ["claude code"], after: daysAgo(2) });
  assert.equal(sent[0].advanced_settings.source_policy.after_date, daysAgo(2));
  assert.equal(answer.after, daysAgo(2), "the answer says the date it kept to");
  assert.deepEqual(answer.results.map((hit) => hit.url), ["https://new.example/1"]);
});

test("Web.search sends a call's after to keyed Firecrawl and keyed Exa in each one's form", async (t) => {
  const fc = await keyedServer(t, () => ok({ success: true, data: { web: [{ url: "https://fc.example/1", title: "One", description: "d" }] }, creditsUsed: 2 }));
  const fw = web.createWeb({ order: { search: ["firecrawl"], fetch: [] }, keys: { firecrawl: "fc-after-canary" }, endpoints: { firecrawl: fc.url }, settings: { firecrawl: { tbs: "qdr:m" } }, now: () => Date.parse("2026-12-13T15:00:00.000Z") });
  await fw.search({ objective: "news", queries: ["a", "b"], after: "2026-12-11" });
  assert.deepEqual(fc.got.map((one) => one.body.tbs), ["cdr:1,cd_min:12/11/2026", "cdr:1,cd_min:12/11/2026"], "each query's request");
  const exa = await keyedServer(t, () => exaResults([{ id: "https://exa.example/1", url: "https://exa.example/1", title: "One", publishedDate: `${today()}T08:00:00.000Z`, highlights: ["h"] }]));
  const ew = web.createWeb({ order: { search: ["exa"], fetch: [] }, keys: { exa: EXA_CANARY }, endpoints: { exa: exa.url } });
  await ew.search({ objective: "news", after: "2026-12-11" });
  assert.equal(exa.got[0].body.startPublishedDate, "2026-12-11T00:00:00.000Z");
});

test("Web.search sends a call's after to keyless Firecrawl's search tool as its tbs", async (t) => {
  const fc = await firecrawlServer(t);
  const w = web.createWeb({ order: { search: ["firecrawl-keyless"], fetch: [] }, endpoints: { "firecrawl-keyless": fc.url } });
  await w.search({ objective: "news", queries: ["claude code"], after: "2026-12-11" });
  const calls = fc.toolCalls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.params.arguments.tbs, "cdr:1,cd_min:12/11/2026");
  await w.search({ objective: "news", queries: ["claude code"] });
  assert.equal("tbs" in fc.toolCalls()[1].body.params.arguments, false, "no after, no tbs");
});

test("the native search is told after in the words it searches, and answers the call's own objective and queries", async () => {
  const asked = [];
  const native = async (query, n) => (asked.push(query), { answer: { provider: "native", objective: query, queries: [query], results: [{ url: "https://native.example/1", title: "N", snippet: "s" }] } });
  const w = web.createWeb({ order: { search: ["native"], fetch: [] }, native });
  const { answer } = await w.search({ objective: "what's new", queries: ["claude code"], after: "2026-12-11" });
  assert.equal(asked[0], "claude code, published on or after 2026-12-11");
  assert.deepEqual([answer.objective, answer.queries], ["what's new", ["claude code"]]);
  await w.search({ objective: "what's new", queries: ["claude code"] });
  assert.equal(asked[1], "claude code", "no after: the query alone");
});

test("keyless Exa, whose tool takes no date, is sent its query and count alone, and the filter keeps its results to after", async () => {
  const sent = [];
  const send = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "tools/call") sent.push(body.params.arguments);
    return fakeExa(url, init);
  };
  const w = web.createWeb({ order: { search: ["exa-keyless"], fetch: [] }, send: { "exa-keyless": send } });
  const { answer } = await w.search({ objective: "widgets", n: 3, after: "2026-11-01" });
  assert.deepEqual(Object.keys(sent[0]).sort(), ["numResults", "query"]);
  assert.equal(answer.after, "2026-11-01");
  assert.deepEqual(answer.results.map((hit) => hit.url), ["https://result.example/2", "https://result.example/3"], "the public page, published 2026-10-01, is left out; the undated two are kept");
});

/** A native search answering `results` as they are. */
const nativeAnswering = (results) => async (query) => ({ answer: { provider: "native", objective: query, queries: [query], results } });

test("every provider's results are kept to after in one place: a known earlier date is dropped, a later or undated one kept", async () => {
  const results = [
    { url: "https://a.example/old-date", title: "", snippet: "", published: "2026-12-09" },
    { url: "https://a.example/old-iso", title: "", snippet: "", published: "2026-12-10T23:59:59.000Z" },
    { url: "https://a.example/old-words", title: "", snippet: "", published: "December 1, 2026" },
    { url: "https://a.example/same-day", title: "", snippet: "", published: "2026-12-11" },
    { url: "https://a.example/new-iso", title: "", snippet: "", published: "2026-12-12T09:00:00.000Z" },
    { url: "https://a.example/new-offset", title: "", snippet: "", published: "2026-12-11T01:00:00-05:00" },
    { url: "https://a.example/undated", title: "", snippet: "" },
    { url: "https://a.example/unreadable", title: "", snippet: "", published: "3 days ago" },
    { url: "https://a.example/month-only", title: "", snippet: "", published: "December 2026" },
    { url: "https://a.example/year-only", title: "", snippet: "", published: "2026" },
  ];
  const w = web.createWeb({ order: { search: ["native"], fetch: [] }, native: nativeAnswering(results) });
  const { answer } = await w.search({ objective: "news", after: "2026-12-11" });
  assert.deepEqual(answer.results.map((hit) => hit.url.slice("https://a.example/".length)), ["same-day", "new-iso", "new-offset", "undated", "unreadable", "month-only", "year-only"]);
  const { answer: all } = await w.search({ objective: "news" });
  assert.equal(all.results.length, results.length, "no after: every result");
  assert.equal("after" in all, false);
});

test("a provider whose every result is earlier than after answers none, so the call goes on to the next provider", async () => {
  const old = [{ url: "https://old.example/1", title: "", snippet: "", published: "2024-01-01" }];
  const sent = [];
  const parallelSend = async (url, init) => (sent.push(JSON.parse(init.body)), Response.json({ results: [{ url: "https://new.example/1", title: "New", publish_date: "2026-12-12", excerpts: ["e"] }], usage: [{ name: "sku_search", count: 1 }] }));
  const w = web.createWeb({ order: { search: ["native", "parallel"], fetch: [] }, native: nativeAnswering(old), keys: { parallel: "parallel-after-canary" }, send: { parallel: parallelSend } });
  const { answer, receipt } = await w.search({ objective: "news", after: "2026-12-11" });
  assert.deepEqual(receipt.tries.map((one) => [one.provider, one.outcome]), [["native", "empty"], ["parallel", "ok"]]);
  assert.equal(answer.provider, "parallel");
  assert.deepEqual(answer.results.map((hit) => hit.url), ["https://new.example/1"]);
});

test("a provider's short answer goes with the results it was written from: dropped when the filter drops any, kept when it drops none", async () => {
  const old = { url: "https://old.example/1", title: "", snippet: "", published: "2024-01-01" };
  const fresh = { url: "https://new.example/1", title: "", snippet: "", published: "2026-12-12" };
  const nativeWith = (results) => async (query) => ({ answer: { provider: "native", objective: query, queries: [query], results, text: "A summary citing what it found." } });
  const parallelSend = async () => Response.json({ results: [{ url: "https://parallel.example/1", title: "P", publish_date: "2026-12-12", excerpts: ["e"] }], usage: [{ name: "sku_search", count: 1 }] });
  const allOld = web.createWeb({ order: { search: ["native", "parallel"], fetch: [] }, native: nativeWith([old]), keys: { parallel: "parallel-after-canary" }, send: { parallel: parallelSend } });
  const { answer, receipt } = await allOld.search({ objective: "news", after: "2026-12-11" });
  assert.deepEqual(receipt.tries.map((one) => [one.provider, one.outcome]), [["native", "empty"], ["parallel", "ok"]], "a summary of only earlier results is no answer: the call goes on");
  assert.equal(answer.provider, "parallel");
  const someOld = web.createWeb({ order: { search: ["native"], fetch: [] }, native: nativeWith([old, fresh]) });
  const { answer: partial } = await someOld.search({ objective: "news", after: "2026-12-11" });
  assert.deepEqual([partial.results.map((hit) => hit.url), "text" in partial], [["https://new.example/1"], false], "a dropped result takes the summary with it");
  const noneOld = web.createWeb({ order: { search: ["native"], fetch: [] }, native: nativeWith([fresh]) });
  const { answer: whole } = await noneOld.search({ objective: "news", after: "2026-12-11" });
  assert.equal(whole.text, "A summary citing what it found.", "nothing dropped: the summary stands");
});

test("an after searchArgs drops reaches no provider and leaves the answer as it was", async () => {
  const sent = [];
  const send = async (url, init) => (sent.push(JSON.parse(init.body)), Response.json({ results: [], usage: [{ name: "sku_search", count: 1 }] }));
  const w = web.createWeb({ order: { search: ["parallel"], fetch: [] }, keys: { parallel: "parallel-after-canary" }, send: { parallel: send } });
  const { answer } = await w.search({ objective: "news", after: "2999-01-01" });
  assert.equal("source_policy" in sent[0].advanced_settings, false);
  assert.equal("after" in answer, false);
});

test("web_search offers the model after, a date, and its description says when to set it", () => {
  const after = web.WEB_SEARCH_PARAMETERS.properties.after;
  assert.equal(after?.type, "string");
  assert.match(after.description, /YYYY-MM-DD/);
  assert.equal(web.WEB_SEARCH_PARAMETERS.required.includes("after"), false, "optional");
  assert.match(web.WEB_SEARCH_DESCRIPTION, /\bafter\b/);
  assert.match(web.WEB_SEARCH_DESCRIPTION, /today|recent|last \d|last N days/i);
});
