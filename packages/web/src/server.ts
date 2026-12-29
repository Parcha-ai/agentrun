// @parcha/agentrun-web/server: the pieces createWeb is built from, and the bounds, prices and helpers AgentRun's server
// reads of them: the provider contract and registry, each provider's calls and prices, the search and fetch steps, the
// page's bounds and the classifier's requests. A caller of createWeb needs none of them (index.ts is its entry). Each
// name is in one entry alone.
export { destinationsLine, destinationsWords } from "./web.js";
export {
  type FetchShape,
  type ProviderParts,
  type ProviderRun,
  type ReadFailed,
  type Reader,
  type SearchAsk,
  type SearchCall,
  type WebProvider,
  defineProvider,
  holdingWords,
  readerOf,
} from "./provider.js";
export {
  type SaidProvider,
  AHEAD,
  isProviderId,
  PROVIDERS,
  providerName,
  providerOf,
  SAID,
  serves,
  settingsProblemsOf,
} from "./providers/registry.js";
export {
  type ExaSearchType,
  type FeeVoice,
  type ParallelSearchMode,
  billedStatus,
  EXA_CONTENT_USD,
  EXA_SEARCH_INCLUDED,
  EXA_SEARCH_RESULT_USD,
  EXA_SEARCH_TYPE_USD,
  EXA_SUMMARY_USD,
  exaBilledOf,
  exaFeeOf,
  FeeLedger,
  FIRECRAWL_CREDIT_USD,
  FIRECRAWL_JSON_CREDITS,
  FIRECRAWL_SCRAPE_CREDITS,
  FIRECRAWL_SEARCH_CREDITS,
  firecrawlBilledOf,
  firecrawlFeeOf,
  firecrawlOwnerChargeOf,
  firecrawlOwnerFeeOf,
  OWNER_PAID,
  PARALLEL_EXTRACT_USD,
  PARALLEL_SEARCH_INCLUDED,
  PARALLEL_SEARCH_MODE_USD,
  PARALLEL_SEARCH_RESULT_USD,
  PARALLEL_SEARCH_USD,
  parallelChargeOf,
  parallelExtractFee,
  parallelFeeOf,
  parallelSearchFee,
  settledCharge,
  settledUsd,
  UNPRICED_BILLED_MULTIPLE,
  unmetered,
  unpricedCost,
} from "./fees.js";
export {
  type Backend,
  ANSWER_MAX,
  CITE,
  fitSearch,
  OBJECTIVE_MAX,
  QUERIES_MAX,
  QUERY_MAX,
  RESULTS_DEFAULT,
  RESULTS_MAX,
  datedResults,
  resultsAfter,
  SEARCH_MAX_CHARS,
  SNIPPET_MAX,
  searchArgs,
  searchInTurn,
  snippetOf,
} from "./search.js";
export {
  type FetchTry,
  type Readers,
  type WebFetchOptions,
  type WebRead,
  type WebUnread,
  ADMIT_MS,
  FETCH_ORDER,
  hostOf,
  Pages,
  PAGES_HELD,
  webFetch,
} from "./fetch.js";
export {
  type Read,
  type Unread,
  askedUrl,
  clip,
  HTML_READ_CHARS,
  LINKS_CAP,
  LINKS_CHARS,
  MAX_CHARS_MIN,
  PAGE_CHARS,
  PAGE_MAX_BYTES,
  PAGE_READ_MAX_CHARS,
  partEnd,
  partProblem,
  TEXT_CAP,
  TITLE_CAP,
  URL_MAX,
} from "./page.js";
export { fetchPage, readDirect } from "./providers/direct.js";
export { EXA_DEFAULTS } from "./providers/exa.js";
export { type ExaLimited, exaSearch } from "./providers/exa-keyless.js";
export { FIRECRAWL_API_URL, FIRECRAWL_DEFAULTS } from "./providers/firecrawl.js";
export {
  type FirecrawlFailed,
  type FirecrawlOptions,
  firecrawlFetch,
  firecrawlScrape,
  firecrawlSearch,
} from "./providers/firecrawl-keyless.js";
export {
  type Extract,
  PARALLEL_DEFAULTS,
  PARALLEL_EXTRACT_URL,
  PARALLEL_SEARCH_URL,
  parallelExtract,
  parallelReads,
  parallelSearched,
} from "./providers/parallel.js";
export {
  type DeciderOptions,
  deciderFrom,
  GUARD_CHARS,
  holdOf,
  judgeRequest,
  pageGuardRequest,
  QUESTIONS_PER_REQUEST,
  REQUESTS_AT_ONCE,
  siftRequest,
  STATE_BUDGET_BYTES,
} from "./decide/decider.js";
export { FIND_CHUNKS_MAX, FOUND_CHUNKS } from "./decide/fetch.js";
export { DISCLOSURE_THRESHOLD, guardParts, guardPolicy, guardWindows, INJECTION_THRESHOLD, PAIRED_INJECTION_THRESHOLD, WALL_THRESHOLD, withheldLine } from "./decide/page-guard.js";
export { PASSAGES_MAX, passagesOf } from "./decide/passages.js";
export { DECIDE_MS, decisionPay, type FailedRecord, type StepOptions, THRESHOLD } from "./decide/record.js";
export { LOW_RELEVANCE, siftSearch } from "./decide/search.js";
