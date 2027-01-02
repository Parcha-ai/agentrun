# Web providers: parameters, prices, and what this library exposes

Read on 2026-11-24 from each provider's current API docs and pricing pages (URLs in each section). Prices were checked
against each provider's own cost report in a live smoke the same day (06:46Z to 06:47Z UTC), where the provider gives one.
Check again before a paid run: providers change both.

The **Exposed** column has four values:
- **setting**: a typed option in `WebConfig.settings`, with a default.
- **fixed**: the library always sends one value.
- **call**: the call gives it (its objective, queries, `n`, or the URL).
- **no**: not sent.

The library exposes what changes the agent's context (how many characters reach it, and from where) and its quality
(search depth, freshness, sources). Everything else is fixed or left at the provider's default.

This page covers the four keyed providers. Each key is passed in `WebConfig.keys` under the provider's id: the
package reads no environment variables, and each heading names the variable AgentRun's server reads it from. The
keyless providers, `firecrawl-keyless` and `exa-keyless`, take no settings and book no fee.

## Parallel (`"parallel"`, `keys.parallel`, from `PARALLEL_API_KEY`)

Docs:
- Search API: https://docs.parallel.ai/api-reference/search/search
- Extract API: https://docs.parallel.ai/api-reference/extract/extract
- Search modes: https://docs.parallel.ai/search/modes
- Pricing: https://docs.parallel.ai/resources/pricing

Both endpoints authenticate with the `x-api-key` header.

### Search, `POST /v1/search`

| Parameter | Values (provider's default) | Exposed | Library default | Price effect |
|---|---|---|---|---|
| `search_queries` | 1 or more keyword queries, 3 to 6 words each; the docs advise 2 or 3 | call: `queries` (up to 5, each cut at 200 characters) | the objective's first 200 characters, when the call gives no queries | none |
| `objective` | natural-language goal | call: `objective` (cut at 1,000 characters) | — | none |
| `mode` | `turbo` (~200 ms, English and Japanese only), `fast` (~700 ms), `basic` (~1 s, extended snippets), `advanced` (~3 s, the provider's default) | setting `mode` | `fast` | turbo and fast $0.001; basic and advanced $0.005 |
| `advanced_settings.max_results` | integer (10) | call: `n` (1 to 25) | 10 | $0.001 for each result past 10 |
| `max_chars_total` | total excerpt characters across all results (no default stated) | setting `maxCharsTotal` | unset | none ("Excerpt length doesn't affect the price") |
| `advanced_settings.excerpt_settings.max_chars_per_result` | **deprecated and ignored**: the live API warns "Use max_chars_total" | no | — | none |
| `advanced_settings.source_policy.include_domains` and `exclude_domains` | domains, domain/path prefixes, or extensions such as `.gov`; at most 200 together | settings `includeDomains`, `excludeDomains` | unset | none |
| `advanced_settings.source_policy.after_date` | `YYYY-MM-DD` | setting `afterDate` | unset | none |
| `advanced_settings.fetch_policy.max_age_seconds` | at least 600 (default: cached content, no live fetch) | setting `maxAgeSeconds` | unset | none listed |
| `advanced_settings.fetch_policy.timeout_seconds`, `disable_cache_fallback` | live-fetch timeout; error rather than stale cache (false) | no | — | none listed |
| `advanced_settings.fetch_policy.as_of` | page versions as of a time (contact sales) | no | — | — |
| `advanced_settings.location` | ISO country code | no | — | none |
| `session_id`, `client_model` | for linking calls; the consuming model | `WebConfig.client` (`session`, `model`), or a call's `session` | unset | none |

**Excerpts are not capped by default.** The library sends no per-result cap (`excerpt_settings`): the live API ignores
it and warns about it. Each result's snippet is clipped at 3,000 characters in the library (`SNIPPET_MAX`). In the smoke, an `advanced`
search returned 2,998-character snippets. `maxCharsTotal` is the setting that caps excerpts at the source.

**The objective and the keyword queries are sent apart**, as Parallel's guidance for agents asks: the call's
`objective` as `objective`, its `queries` as `search_queries`. Writing the keyword queries is the agent's job (the
tool's `queries`), so they are not a setting.

### Extract, `POST /v1/extract` (web_fetch)

| Parameter | Values (provider's default) | Exposed | Library default | Price effect |
|---|---|---|---|---|
| `urls` | up to 20 | call: one URL | — | $0.001 per URL Parallel bills; none for a URL it lists in `errors` |
| `advanced_settings.full_content` | boolean or `{max_chars_per_result}` (false) | fixed: `{max_chars_per_result: 1,000,001}` | the page's text, to 1,000,000 characters plus one | none |
| `advanced_settings.excerpt_settings`, `objective`, `search_queries`, `max_chars_total` | query-relevant excerpts instead of the whole page | no: web_fetch reads the whole page in parts | — | none |
| `advanced_settings.links` | up to 512 links per page (off) | no: links are read from the text | — | none |
| `advanced_settings.fetch_policy.max_age_seconds` | at least 600 | setting `maxAgeSeconds` (shared with search) | unset | none listed |
| `session_id`, `client_model` | as in a search | `WebConfig.client` (`session`, `model`), or a fetch's `session` | unset | none |

## Exa (`"exa"`, `keys.exa`, from `EXA_API_KEY`)

Docs:
- Search: https://docs.exa.ai/reference/search
- Contents: https://docs.exa.ai/reference/get-contents
- Search types: https://docs.exa.ai/reference/search-types
- Pricing: https://exa.ai/pricing

Both endpoints authenticate with the `x-api-key` header. Each answer carries `costDollars`, Exa's own estimate.

### Search, `POST /search`

| Parameter | Values (provider's default) | Exposed | Library default | Price effect |
|---|---|---|---|---|
| `query` | string | call: `objective` (the queries are not sent) | — | — |
| `type` | `auto` (balanced, the default); `lite` (the index only, no page fetched at query time); `deep-lite` (~4 s); `deep` (multi-step); legacy `instant`, `fast`, `deep-reasoning` | setting `type` | `auto` | lite and instant $0.004; auto and fast $0.007; deep-lite and deep $0.012; deep-reasoning $0.015 |
| `numResults` | 1 to 100 (10) | call: `n` (1 to 25) | 10 | $0.001 for each result past 10 |
| `contents.highlights` | `true` (bare: Exa sizes them to the query); `{maxCharacters}`, the total per result; or `{query}`; beta `verbosity` and `dynamic` | setting `snippet: "highlights"`; `snippetChars` sets `maxCharacters` | highlights, bare (Exa's guidance: a limit only where one is required); our snippet cut, 3,000, after | **none in a search** (Exa's own cost report) |
| `contents.text` | `{maxCharacters, verbosity, includeSections, linkStyle, includeHtmlTags}` | setting `snippet: "text"`; `snippetChars` sets `maxCharacters` (unset: 3,000) | — | **none in a search** (Exa's own cost report) |
| `contents.summary` | `{query, schema}` | no | — | $0.001 per page |
| `contents.maxAgeHours` | -1 (cache only) to 720; 0 is a live crawl (default: the cache, a live crawl only for a page Exa has none of) | setting `maxAgeHours` (shared with fetch) | unset | none listed |
| `contents.livecrawlTimeout` | ms, up to 90,000 (10,000) | no | — | — |
| `includeDomains`, `excludeDomains` | up to 1,200 each; hostname, path, or `*.` wildcard | settings | unset | none |
| `startPublishedDate`, `endPublishedDate` | ISO 8601 | no | — | none |
| `category` | `company`, `publication`, `news`, `personal site`, `financial report`, `people` | setting `category` | unset | none |
| `userLocation`, `moderation`, `additionalQueries` (deep only), `outputSchema` (synthesis, ~2 s more), `objective`, `systemPrompt`, `stream`, `compliance` | — | no | — | — |
| `contents.extras`, `contents.subpages` (deprecated) | links and images per page | no | — | — |

**What a search costs.** Exa's pricing page lists contents at "$1 / 1k pages, per content type". Exa's own cost report
bills a search's text and highlights at nothing. These were measured live on 2026-11-24:

| Search | Exa's `costDollars.total` |
|---|---|
| auto, 3 results, no contents | $0.007 |
| auto, 3 results, text | $0.007 |
| auto, 3 results, text and highlights | $0.007 |
| auto, 12 results, highlights | $0.009 |
| instant, 12 results, text | $0.006 |

`exaFeeOf` (from `@parcha/agentrun-web/server`) books a search at its type's price, $0.001 for each result past 10 and
$0.001 for each summary: what Exa's cost report billed for each search above. It does not read `costDollars`. The
per-page contents price applies to `/contents`, and to a search's summaries.

**Highlights run short of the cap.** With `maxCharacters` at 3,000 (the default before highlights went bare), Exa's
highlights came back 245 to 592 characters per result. Text from the page's start fills the cap. So `snippet: "text"` gives the agent more characters, and
`"highlights"` gives it fewer, more query-relevant ones.

### Contents, `POST /contents` (web_fetch)

| Parameter | Values (provider's default) | Exposed | Library default | Price effect |
|---|---|---|---|---|
| `urls` | 1 to 100 | call: one URL | — | $0.001 per page for each content asked |
| `text.maxCharacters` | 1 to 5,000,000 | fixed: 1,000,001 | the most web_fetch reads, plus one | none |
| `text.verbosity` | `compact` (the default), `standard`, `full` | setting `pageVerbosity` | `compact` | none |
| `text.linkStyle` | `full` or `citation` (default: links removed) | setting `pageLinks` (true sends `full`) | links kept | none |
| `text.includeSections`, `excludeSections` | header, navigation, banner, body, sidebar, footer, metadata (best effort) | no | — | none |
| `maxAgeHours` | -1 to 720 | setting `maxAgeHours` (shared with search) | unset | none listed |
| `highlights`, `summary`, `subpages`, `extras`, `livecrawlTimeout`, `snapshotAsOf` | — | no | — | highlights and summary $0.001 per page each |

How Exa answers a refusal, and how the library reads it:

| Exa's answer | Library's reading |
|---|---|
| 401 or 403 (`INVALID_API_KEY`, `TEAM_BLOCKED`, `FEATURE_DISABLED`) | the key is refused for the run, for both tools |
| 402 (out of credits) | a quota: Exa is off for the run |
| 429 | a rate limit on that tool for its Retry-After (60 s when it names none; a wait past 15 minutes turns Exa off for that tool until it ends) |
| per-URL `statuses[].error.tag` | a failed turn naming the tag |

## Firecrawl (`"firecrawl"`, `keys.firecrawl`, from `FIRECRAWL_API_KEY`)

Docs:
- Search: https://docs.firecrawl.dev/api-reference/endpoint/search
- Scrape: https://docs.firecrawl.dev/api-reference/endpoint/scrape
- Credit usage: https://docs.firecrawl.dev/api-reference/endpoint/credit-usage
- Pricing: https://www.firecrawl.dev/pricing
- Billing (the credit rule): https://docs.firecrawl.dev/billing

Both endpoints authenticate with `Authorization: Bearer`.

Prices are in credits. The key is on the Standard plan: `planCredits` was 100,000 from `/v2/team/credit-usage` on
2026-11-24, at $99 a month, so **$0.00099 a credit**. Credits past the plan cost $5 per 2,000 ($0.0025).

### Search, `POST /v2/search`

| Parameter | Values (provider's default) | Exposed | Library default | Price effect |
|---|---|---|---|---|
| `query` | up to 500 characters | call: each of the first 3 `queries`, one request each, sent at once | the objective's first 200 characters, when the call gives no queries | each request is priced on its own |
| `limit` | 1 to 100 (10) | call: `n` (1 to 25) shared among the queries sent, rounded up | 10 | 2 credits per 10 results, rounded up, per request ($0.00198) |
| `highlights` | query-relevant highlights as each result's description (true) | setting `highlights` | unset (Firecrawl's true) | none |
| `tbs` | `qdr:h`, `qdr:d`, `qdr:w`, `qdr:m`, `qdr:y`, `cdr:1,cd_min:…,cd_max:…`, `sbd:1` | setting `tbs` | unset | none |
| `includeDomains`, `excludeDomains` | hostnames; one or the other, not both | settings | unset | none |
| `country` | ISO code (US) | setting `country` | unset | none |
| `location`, `sources` (web, news, images), `categories` (developer, gov, research, pdf), `safe`, `timeout`, `ignoreInvalidURLs`, `enterprise`, `threatProtection`, `toolDetail`, `domainTools` | — | no | — | threatProtection +2 credits per URL; `zdr` and `anon` cost more |
| `scrapeOptions` | scrape each result (formats, onlyMainContent, maxAge, proxy, parsers, …) | no: each result's snippet is Firecrawl's description, its query-relevant highlight, as Exa's highlights and Parallel's excerpts are; `web_fetch` reads a page whole | — | each result that comes back scraped: 1 credit for a page, 1 a PDF page parsed (+4 for JSON); a result with no document 0 |

The smoke's description snippets were 142 to 839 characters, with highlights on. `creditsUsed` was 2 for 3 results.

The requests' results are merged, deduped by URL and cut at `n`. Each request's hold is 2 credits per 10 of its limit,
rounded up: 2 credits for a limit of 4 or 10, so a 10-result search of three queries (limit 4 each) holds 6 credits,
$0.00594. Each is charged the `creditsUsed` its answer reports, never above its hold. Measured on 2026-11-28: with each result scraped, a
limit-4 search whose results were PDFs reported up to 162 credits, and one search 2,038 (a 1,024-page PDF among
its results); the same searches without a scrape reported 2.

### Scrape, `POST /v2/scrape` (web_fetch)

| Parameter | Values (provider's default) | Exposed | Library default | Price effect |
|---|---|---|---|---|
| `url` | — | call | — | 1 credit ($0.00099) for a page; a PDF 1 credit per page parsed |
| `formats` | markdown, summary, html, rawHtml, links, images, screenshot, json, changeTracking, branding, … (markdown) | fixed: markdown | markdown | json +4 credits |
| `onlyMainContent` | true or false (true) | setting `onlyMainContent` | true | none |
| `maxAge` | ms (172,800,000, two days); 0 is a fresh scrape | setting `maxAgeMs` | unset | none |
| `parsers` | pdf (with `maxPages`, 1 to 10,000), image (pdf, all pages) | setting `pdfMaxPages`: `[{type: "pdf", maxPages}]` | a PDF's first 200 pages, what Firecrawl reads within the timeout below | 1 credit per PDF page parsed; the pages asked bound the fee and the hold |
| `timeout` | 1 to 300 s (60 s; sent none, a scrape has no limit) | fixed | 100 s, under the client's 120 s bound | none: a scrape refused for time or run out is not billed |
| `proxy` | basic, enhanced, auto (auto) | fixed: basic | basic | basic is the one priced here; a body asking another is refused before it is sent |
| `includeTags`, `excludeTags`, `waitFor`, `mobile`, `actions`, `location`, `headers`, `blockAds` (true), `removeBase64Images` (true), `storeInCache`, `lockdown`, `checkPromptInjection`, `redactPII`, `zeroDataRetention` | — | no | — | PDF: 1 credit per PDF page; checkPromptInjection +4; lockdown 5 on a hit, 1 on a miss |

How Firecrawl answers a refusal, and how the library reads it:

| Firecrawl's answer | Library's reading |
|---|---|
| 401 | the key is refused for the run, for both tools |
| 402 (insufficient credits) | a quota: Firecrawl is off for the run |
| 429 | a rate limit on that tool for its Retry-After (60 s when it names none; a wait past 15 minutes turns Firecrawl off for that tool until it ends) |
| 403 (`SCRAPE_PROMPT_INJECTION_DETECTED`, `THIRD_PARTY_DATA_TERMS_REQUIRED`) | one page's failure only; Firecrawl stays in |
| 500 `SCRAPE_PDF_INSUFFICIENT_TIME_ERROR`, 408 `SCRAPE_TIMEOUT` | one page's failure, charged 0 credits (below) |
| a non-2xx `metadata.statusCode` | no page |

A scrape gives Firecrawl a `timeout` of 100 s, under the client's own 120 s bound. Sent none, Firecrawl has no limit:
it parses every PDF page asked, and bills them, after a client that stopped waiting has gone, so the run paid its
whole hold for no text (an 841-page federal PDF: 505 pages billed at a $0.50 cap). With a timeout, Firecrawl refuses
at once a PDF whose pages it reckons it cannot parse in the time left once it has the file (150 ms a page,
`SCRAPE_PDF_INSUFFICIENT_TIME_ERROR`), and answers 408 when a scrape runs out; it bills neither.

A PDF costs a credit a page, and the library cannot know a URL's page count before it asks, so a scrape asks a PDF's
first 200 pages, what Firecrawl reads within its timeout (measured on 2026-11-29: that 841-page PDF took 46 s to
fetch, then 0.22 s a page), and is held at them: 200 credits, **$0.198**, or `pdfMaxPages` credits when that setting
sets the pages. A run whose cap has less left holds what it has and asks only the pages that buys. It is charged the `data.metadata.creditsUsed` Firecrawl's answer reports: 1 credit for an HTML page, a
PDF's parsed pages for a PDF. Reported credits above the hold are charged at the hold, and the receipt line says
Firecrawl reported more. A 2xx answer with no whole, non-negative `creditsUsed` (missing, fractional, negative, not a
number, or not JSON) is charged the hold, never $0. The receipt line names the reported credits and the hold.

A search or scrape answered 408 or 5xx is charged the `creditsUsed` it reports, never above the hold. With none, it
is charged 0 credits: Firecrawl's billing page says "A scrape that fails outright, for example because the site never
responded, is not charged." A request that fails after it may have left and gets no answer (a reset socket, a timeout)
is charged the hold, since what Firecrawl billed is not known. Any other 4xx is charged nothing.

A PDF longer than the pages asked reaches the agent starting `[PDF: pages 1-200 of 841 were read; pages 201-841 are
not in this text]`. A `pdfMaxPages` set past 200 is sent as set: a PDF Firecrawl cannot parse within its timeout is
then a failed fetch, charged nothing. A run whose cap has less than one page's credit left cannot `web_fetch`
through keyed Firecrawl: nothing is sent, and the next provider in the fetch order is asked.

## DeepSeek (`"deepseek"`, `keys.deepseek`, from `DEEPSEEK_SEARCH_API_KEY`)

Docs, read on 2026-12-23: https://api-docs.deepseek.com/guides/search/

Both endpoints authenticate with `Authorization: Bearer`. The variable is not `DEEPSEEK_API_KEY`, the model key. DeepSeek
takes no settings here. A search or a fetch is **$0.00075**; one that fails or finds nothing is charged nothing.

| Endpoint | Parameter | Exposed |
|---|---|---|
| `POST /v1/tools/search` | `query` | call: the first of `queries`, else the objective, with ` after:YYYY-MM-DD` when the call gives `after` |
| | `count` | call: `n` |
| | `ori_question` | call: `objective` |
| `POST /v1/tools/fetch` | `url` | call: the URL |

A result's URL ends with a passage number (`#1`), which the library takes off; passages of one page are one result.
A 401 refuses the key for the run. A fetch's 403 (a URL DeepSeek's policy denies) or 404 (a page it could not read, for
whatever reason) is that page's failure only.

## Best and cheapest configurations

Each provider's best configuration, and its cheapest, as priced here. Where an option does not change the price, it is
the same in both.

| Provider | Tool | Best | Cheapest | Price, best vs cheapest |
|---|---|---|---|---|
| Parallel | search | `{mode: "advanced"}` | `{mode: "turbo"}` (English and Japanese only) or `"fast"` | $0.005 vs $0.001 |
| Parallel | fetch | no settings | no settings | $0.001 |
| Exa | search | `{type: "deep", snippet: "highlights"}` | `{type: "lite", snippet: "highlights"}` | $0.012 vs $0.004 |
| Exa | fetch | no settings (compact, links kept) | no settings | $0.001 |
| Firecrawl | search | no settings (highlights on) | no settings, one query | 2 credits per query of up to 10 results: one query $0.00198, three $0.00594 |
| Firecrawl | fetch | no settings (`onlyMainContent: true`) | `pdfMaxPages` low | the credits reported: 1 ($0.00099) for a page, a PDF its pages; held at 200 ($0.198), or `pdfMaxPages` |
| DeepSeek | search and fetch | no settings | no settings | $0.00075 |
