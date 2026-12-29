// serve's web_search carries a call's `after` (the earliest publish date it keeps, YYYY-MM-DD) to the provider through
// every path that searches: the run's tool, a call node's search (searchFor), and a template eval's web fake, which
// keeps its fixture's results to the date as a provider's answer is kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firecrawlServer } from "./fixtures/fake-firecrawl.mjs";
import { resetFauxExa } from "./fixtures/faux-exa.mjs";
import { toolLedger } from "./support.mjs";

const { searchFor, webSearchTool } = await import("../dist/web-search.js");
const { TOOL_PLANE_ENV } = await import("../dist/tool-plane.js");
const { bookedIn } = await import("../dist/paid-calls.js");
const { FAUX_FIRECRAWL_ENV } = await import("../dist/web-run.js");
const { fakeSearch } = await import("../dist/web-fake.js");

const fixture = (name) => new URL(`./fixtures/${name}`, import.meta.url).pathname;
/** A run's tool environment under --faux, web_search on keyless Firecrawl at `url`, keyless Exa behind it. */
const runEnv = (url) => ({ AGENTRUN_SERVE_FAUX: "1", AGENTRUN_SERVE_FAUX_WEB: fixture("faux-web.mjs"), AGENTRUN_SERVE_FAUX_EXA: fixture("faux-exa.mjs"), [TOOL_PLANE_ENV]: JSON.stringify({ web_search: "firecrawl-keyless" }), [FAUX_FIRECRAWL_ENV]: url });

async function booked(fn) {
  const ledger = await toolLedger();
  const paid = { admit: (request) => ledger.admit(request), settle: (id, usd, options) => ledger.settle(id, usd, options) };
  return bookedIn({ call: "after-call", paid }, fn);
}

const tbsOf = (fc, i) => fc.toolCalls()[i].body.params.arguments.tbs;

test("a call node's search sends its after to the provider, and its answer says the date it kept to", async (t) => {
  const fc = await firecrawlServer(t);
  resetFauxExa();
  const answer = await booked(() => searchFor(runEnv(fc.url), { objective: "what's new", queries: ["claude code"], after: "2026-12-11" }));
  assert.equal(tbsOf(fc, 0), "cdr:1,cd_min:12/11/2026");
  assert.equal(answer.after, "2026-12-11");
});

test("the run's web_search tool sends a model's after to the provider", async (t) => {
  const fc = await firecrawlServer(t);
  resetFauxExa();
  const result = await booked(() => webSearchTool(runEnv(fc.url)).execute({ objective: "what's new", queries: ["claude code"], after: "2026-12-11" }, { callId: "after-call" }, {}));
  assert.equal(tbsOf(fc, 0), "cdr:1,cd_min:12/11/2026");
  assert.match(result.output[0].text, /"after":"2026-12-11"/);
});

test("a template eval's web fake keeps its results to after: a known earlier date dropped, a later or undated one kept", () => {
  const hit = (i, published) => ({ url: `https://example.com/${i}`, title: `Hit ${i}`, snippet: `snippet ${i}`, ...(published ? { published } : {}) });
  const fake = { search: { answers: [], default: { results: [hit(1, "2026-11-01"), hit(2, "2026-12-12"), hit(3)] } }, fetch: { answers: [], default: { error: "fetch failed" } } };
  const kept = fakeSearch(fake, { objective: "news", after: "2026-12-11" }, "parallel");
  assert.deepEqual(kept.results.map((one) => one.url), ["https://example.com/2", "https://example.com/3"]);
  assert.equal(kept.after, "2026-12-11");
  assert.equal(fakeSearch(fake, { objective: "news" }, "parallel").results.length, 3, "no after: every result");
});

test("a template eval's web fake counts what after left out of the n results a provider gives, as a provider's are counted", () => {
  const hit = (i, published) => ({ url: `https://example.com/${i}`, title: `Hit ${i}`, snippet: `snippet ${i}`, published });
  const fake = { search: { answers: [], default: { results: [hit(1, "2026-11-01"), hit(2, "2026-11-02"), hit(3, "2026-11-03"), hit(4, "2026-12-12")] } }, fetch: { answers: [], default: { error: "fetch failed" } } };
  const one = fakeSearch(fake, { objective: "news", n: 1, after: "2026-12-11" }, "parallel");
  assert.deepEqual([one.results, one.dropped], [[], 1]);
});

test("a template eval's web fake writes published as a day, or leaves it out, as a live search does", () => {
  const hits = ["2026-12-12T09:00:00.000Z", "3 days ago"].map((published, i) => ({ url: `https://example.com/${i}`, title: "Hit", snippet: "s", published }));
  const fake = { fetch: { answers: [], default: {} }, search: { answers: [], default: { results: hits } } };
  assert.deepEqual(fakeSearch(fake, { objective: "news" }, "parallel").results.map((hit) => hit.published), ["2026-12-12", undefined]);
});
