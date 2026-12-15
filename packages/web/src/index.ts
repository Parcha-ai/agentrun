// @parcha/agentrun-web: web search and web fetch for an agent. It imports nothing of a server, a harness, a browser or a
// vendor SDK: the public-host guard, the HTML reader, the run's cap, a native search and a product's words come in
// through WebConfig (createWeb) or as arguments, as data or injected functions.
//
// This entry is what a caller of createWeb names: createWeb, the Jev decider, a search breaker, PaidRefused, the tools'
// words and schemas, the text a model reads for each tool's answer (searchText, webFetchText), and every type those
// reach. The pieces createWeb is built from, and the bounds, prices and helpers
// AgentRun's server reads, are in "@parcha/agentrun-web/server" (server.ts); the link finder is in
// "@parcha/agentrun-web/text-urls". Anything else in src is internal and may change in any release.
export {
  type Destination,
  type Destinations,
  type FetchAsk,
  type FetchOptions,
  type Hold,
  type JudgeConfig,
  type Receipt,
  type SearchInput,
  type SearchOptions,
  type Web,
  type WebConfig,
  createWeb,
} from "./web.js";
export type { Guard, GuardOptions, HtmlRead, HtmlReader, PublicAnswer, PublicCheck, PublicFetch } from "./guard.js";
export type { NativeSearch, SettingsSpec, WebClient } from "./provider.js";
export type {
  AheadProvider,
  FetchProvider,
  KeyedProvider,
  ProviderId,
  ProviderSettings,
  SearchProvider,
} from "./providers/registry.js";
export { type Charge, type Fee, type Pay, PaidRefused, type Sent } from "./fees.js";
export {
  type Breaker,
  type Failure,
  type FailureClass,
  type Hit,
  type Holding,
  type Limit,
  type Search,
  type SearchBounds,
  type Searched,
  type Try,
  breakers,
  searchBreaker,
  searchText,
} from "./search.js";
export { type Admit, type Via, type WebLog, type WebPage, webFetchText } from "./fetch.js";
export type { Page, Part, RefusedCode } from "./page.js";
export {
  WEB_FETCH_DESCRIPTION,
  WEB_FETCH_PARAMETERS,
  WEB_SEARCH_DESCRIPTION,
  WEB_SEARCH_PARAMETERS,
} from "./tool-specs.js";
export type { ExaSettings } from "./providers/exa.js";
export type { FirecrawlSettings } from "./providers/firecrawl.js";
export type { Words } from "./providers/mcp.js";
export type { ParallelSettings } from "./providers/parallel.js";
export {
  type ChoiceQuestion,
  type Cost,
  type DecideContext,
  type DecisionAsk,
  type DecisionAsker,
  type DecisionPrice,
  type NoulQuestion,
  type PageAnswers,
  type Tokens,
  type Verdict,
  type Verdicts,
  type Wall,
  type WebDecider,
  JEV_MODEL,
  type JevWeb,
  jevWebDecider,
  WALLS,
} from "./decide/decider.js";
export type { FetchAnswer, FoundChunk, FoundPage } from "./decide/fetch.js";
export type { InjectionVerdict, WallVerdict } from "./decide/page-guard.js";
export type { DecisionRecord, Scored, Sift } from "./decide/record.js";
export type { Ranking } from "./decide/search.js";
export type { Trim } from "./decide/trim.js";
