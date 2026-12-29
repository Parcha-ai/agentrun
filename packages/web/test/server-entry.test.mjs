// The package's two entries, imported by its name as a caller does. "." holds what a caller of createWeb names:
// createWeb, the Jev decider, a search breaker, PaidRefused, the tools' words and schemas, the text a model reads for
// each tool's answer, and the types those reach.
// "./server" holds the pieces createWeb is built from and the bounds, prices and helpers AgentRun's server reads. No
// name is in both, and the link finder is in "./text-urls" alone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const ROOT = ["JEV_MODEL", "PaidRefused", "WALLS", "WEB_FETCH_DESCRIPTION", "WEB_FETCH_PARAMETERS", "WEB_SEARCH_DESCRIPTION", "WEB_SEARCH_PARAMETERS", "breakers", "createWeb", "jevWebDecider", "searchBreaker", "searchText", "webFetchText"];
const SERVER = [
  "ADMIT_MS", "AHEAD", "ANSWER_MAX", "CITE", "DECIDE_MS", "DISCLOSURE_THRESHOLD", "EXA_CONTENT_USD", "EXA_DEFAULTS", "EXA_SEARCH_INCLUDED", "EXA_SEARCH_RESULT_USD", "EXA_SEARCH_TYPE_USD",
  "EXA_SUMMARY_USD", "FETCH_ORDER", "FIND_CHUNKS_MAX", "FIRECRAWL_API_URL", "FIRECRAWL_CREDIT_USD", "FIRECRAWL_DEFAULTS", "FIRECRAWL_JSON_CREDITS", "FIRECRAWL_SCRAPE_CREDITS",
  "FIRECRAWL_SEARCH_CREDITS", "FOUND_CHUNKS", "FeeLedger", "GUARD_CHARS", "HTML_READ_CHARS", "INJECTION_THRESHOLD", "LINKS_CAP", "LINKS_CHARS", "LOW_RELEVANCE", "MAX_CHARS_MIN",
  "OBJECTIVE_MAX", "OWNER_PAID", "PAGES_HELD", "PAGE_CHARS", "PAGE_MAX_BYTES", "PAGE_READ_MAX_CHARS", "PAIRED_INJECTION_THRESHOLD", "PARALLEL_DEFAULTS", "PARALLEL_EXTRACT_URL", "PARALLEL_EXTRACT_USD",
  "PARALLEL_SEARCH_INCLUDED", "PARALLEL_SEARCH_MODE_USD", "PARALLEL_SEARCH_RESULT_USD", "PARALLEL_SEARCH_URL", "PARALLEL_SEARCH_USD", "PASSAGES_MAX", "PROVIDERS", "Pages",
  "QUERIES_MAX", "QUERY_MAX", "QUESTIONS_PER_REQUEST", "REQUESTS_AT_ONCE", "RESULTS_DEFAULT", "RESULTS_MAX", "SAID", "SEARCH_MAX_CHARS", "SNIPPET_MAX", "STATE_BUDGET_BYTES",
  "TEXT_CAP", "THRESHOLD", "TITLE_CAP", "UNPRICED_BILLED_MULTIPLE", "URL_MAX", "WALL_THRESHOLD", "askedUrl", "billedStatus", "clip", "datedResults", "deciderFrom", "decisionPay", "defineProvider", "destinationsLine",
  "destinationsWords", "exaBilledOf", "exaFeeOf", "exaSearch", "fetchPage", "firecrawlBilledOf", "firecrawlFeeOf", "firecrawlFetch", "firecrawlOwnerChargeOf", "firecrawlOwnerFeeOf", "firecrawlScrape",
  "firecrawlSearch", "fitSearch", "guardParts", "guardPolicy", "guardWindows", "holdOf", "holdingWords", "hostOf", "isProviderId", "judgeRequest", "pageGuardRequest", "parallelChargeOf", "parallelExtract",
  "parallelExtractFee", "parallelFeeOf", "parallelReads", "parallelSearchFee", "parallelSearched", "partEnd", "partProblem", "passagesOf", "providerName", "providerOf",
  "readDirect", "readerOf", "resultsAfter", "searchArgs", "searchInTurn", "serves", "settingsProblemsOf", "settledCharge", "settledUsd", "siftRequest", "siftSearch", "snippetOf", "unmetered",
  "unpricedCost", "webFetch", "withheldLine",
];

test("package.json exports ./server beside . and ./text-urls, each with its types", () => {
  const { exports } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(exports["./server"], { types: "./dist/server.d.ts", default: "./dist/server.js" });
  assert.deepEqual(Object.keys(exports), [".", "./server", "./text-urls", "./package.json"]);
});

test("the package's entry holds what a caller of createWeb names, and nothing else", async () => {
  assert.deepEqual(Object.keys(await import("@parcha/agentrun-web")).sort(), ROOT);
});

test("./server holds the pieces createWeb is built from and what AgentRun's server reads; no name is in both entries, and the link finder is in ./text-urls alone", async () => {
  const root = await import("@parcha/agentrun-web");
  const server = await import("@parcha/agentrun-web/server");
  const urls = await import("@parcha/agentrun-web/text-urls");
  assert.deepEqual(Object.keys(server).sort(), SERVER);
  assert.deepEqual(Object.keys(server).filter((name) => name in root), [], "no name is in both");
  assert.deepEqual(Object.keys(urls).filter((name) => name in root || name in server), [], "the link finder is in ./text-urls alone");
});
