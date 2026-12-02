// Firecrawl on the run's key (https://docs.firecrawl.dev, API v2): /v2/search for web_search, /v2/scrape for web_fetch,
// each one paid request (fees.ts firecrawlFeeOf) through the run's Pay, on a bearer token. Its settings are typed, each
// with a default (FIRECRAWL_DEFAULTS); a setting it does not take is refused when the Web is made. A 401 refuses the key
// for the run; a 403 refuses one request only (Firecrawl answers it for a page, as for a prompt injection it found).
import { firecrawlChargeOf, firecrawlFeeOf, firecrawlFitOf, firecrawlOwnerChargeOf, firecrawlOwnerFeeOf, type Pay } from "../fees.js";
import { clip, markdownRead, type Read, TITLE_CAP } from "../page.js";
import { defineProvider, type ProviderRun, settingsOf } from "../provider.js";
import { type Failed, failed, failure, type Hit, type Limit, retryAfterMs, type SearchAsk, type Searched, searchArgs, snippetOf, waitOf } from "../search.js";
import { type Check, domains, type Keyed, keyedCall, keyedClient, type KeyedFailed, matching, settingsProblems, wholeIn, yesNo } from "./keyed.js";

export const FIRECRAWL_API_URL = "https://api.firecrawl.dev";
/** This client's bound on one request: past it, it hangs up. A scrape tells Firecrawl to stop well before it
 *  (FIRECRAWL_SCRAPE_TIMEOUT_MS), so Firecrawl answers first. */
export const FIRECRAWL_KEYED_MS = 120_000;
/** A keyed search's own bound (`bounds.firecrawlMs` in its place where given), keyless Firecrawl's (FIRECRAWL_MS): half a
 *  call's one search deadline (KEYLESS_SEARCH_MS), so a slow failure leaves the providers after it in the order their
 *  turn, rather than holding the call past its deadline. A scrape keeps FIRECRAWL_KEYED_MS. */
export const FIRECRAWL_KEYED_SEARCH_MS = 30_000;
/** The time a scrape gives Firecrawl (its body's `timeout`): below this client's bound by the time its answer, up to
 *  KEYED_MAX_BYTES, takes to come back. A scrape sent with no timeout has no limit at Firecrawl: a PDF is parsed to its
 *  last page asked, and billed, after this client has hung up. With one, a PDF Firecrawl reckons it cannot parse in
 *  time (150 ms a page, out of the time left once it has the file) is refused at once, and a scrape that runs out
 *  answers 408; Firecrawl bills neither (fees.ts firecrawlChargeOf charges them 0 credits). */
export const FIRECRAWL_SCRAPE_TIMEOUT_MS = 100_000;
/** How long Firecrawl may take to fetch a PDF before it parses a page: an 841-page federal PDF took 46 s. */
const PDF_FETCH_ALLOWANCE_MS = 50_000;
/** How long Firecrawl takes to parse a PDF page: that PDF's pages took 0.22 s each. */
const PDF_PAGE_MS = 250;
/** The most PDF pages a scrape asks unless pdfMaxPages says otherwise: what Firecrawl reads within its timeout once it
 *  has the file, 200. Past it a PDF comes back cut, and its text says which pages it holds (firecrawlPageOf). */
export const FIRECRAWL_PDF_PAGES_IN_TIME = Math.floor((FIRECRAWL_SCRAPE_TIMEOUT_MS - PDF_FETCH_ALLOWANCE_MS) / PDF_PAGE_MS);

/** How Firecrawl searches and reads, each setting optional (FIRECRAWL_DEFAULTS):
 *  - `onlyMainContent`: a scrape leaves out a page's headers, navigation and footers, default true;
 *  - `maxAgeMs`: the oldest cached page a scrape may answer from, 0 a fresh scrape; unset, Firecrawl's own (2 days);
 *  - `tbs`: a search's time filter in Firecrawl's words ("qdr:d" the past day, "qdr:w" the past week, ...); unset, none;
 *  - `includeDomains` or `excludeDomains` (not both): the hostnames a search keeps to or leaves out;
 *  - `country`: the country a search is made from, ISO 3166-1 alpha-2; unset, Firecrawl's own (US);
 *  - `highlights`: each result's description is its query-relevant highlight; unset, Firecrawl's own (true);
 *  - `pdfMaxPages`: the most pages of a PDF a web_fetch parses, and is held for (1 credit a page), 1 to 10,000; unset,
 *    the pages Firecrawl reads within its timeout, FIRECRAWL_PDF_PAGES_IN_TIME (200). Set past that, a long PDF may be
 *    one Firecrawl refuses or runs out of time on, at no charge. A run whose cap has less than the hold left holds what
 *    it has left and asks only the pages that buys (firecrawlFitOf). */
export type FirecrawlSettings = {
  onlyMainContent?: boolean;
  maxAgeMs?: number;
  tbs?: string;
  includeDomains?: string[];
  excludeDomains?: string[];
  country?: string;
  highlights?: boolean;
  pdfMaxPages?: number;
};
export const FIRECRAWL_DEFAULTS = Object.freeze({ onlyMainContent: true } as const);

const FIRECRAWL_CHECKS: Readonly<Record<keyof FirecrawlSettings, Check>> = {
  onlyMainContent: yesNo,
  maxAgeMs: wholeIn(0, 31_536_000_000),
  tbs: matching(/^[a-z_]+:[^\s]{1,120}$/, 'Firecrawl\'s time filter, such as "qdr:w"'),
  includeDomains: domains(100),
  excludeDomains: domains(100),
  country: matching(/^[A-Z]{2}$/, "a two-letter country code, such as \"US\""),
  highlights: yesNo,
  pdfMaxPages: wholeIn(1, 10_000),
};
export function firecrawlSettingsProblems(settings: unknown): string[] {
  const problems = settingsProblems("Firecrawl", settings, FIRECRAWL_CHECKS);
  const asked = settings as FirecrawlSettings;
  if (!problems.length && asked.includeDomains && asked.excludeDomains) problems.push("Firecrawl takes includeDomains or excludeDomains, not both");
  return problems;
}

/** Firecrawl on `apiKey` at `base` (`<base>/v2/search`, `<base>/v2/scrape`, a bearer token), each request paid through
 *  `pay`. `ownerPaid`: the key is the run owner's own, and Firecrawl bills that account: each request is booked at $0
 *  (fees.ts firecrawlOwnerFeeOf, firecrawlOwnerChargeOf), its receipt naming the credits Firecrawl reported, and no cap
 *  fits a scrape smaller (its fee has no least). Otherwise each is priced at the key's plan and charged what it reports. */
export const firecrawlClient = (apiKey: string, send: typeof fetch = fetch, pay?: Pay, base: string = FIRECRAWL_API_URL, { ownerPaid = false }: { ownerPaid?: boolean } = {}): Keyed =>
  keyedClient(
    ownerPaid
      ? { who: "Firecrawl", base, headers: { authorization: `Bearer ${apiKey}` }, feeOf: firecrawlOwnerFeeOf, chargeOf: firecrawlOwnerChargeOf, timeoutMs: FIRECRAWL_KEYED_MS, refuseOn: [401] }
      : { who: "Firecrawl", base, headers: { authorization: `Bearer ${apiKey}` }, feeOf: firecrawlFeeOf, chargeOf: firecrawlChargeOf, fitOf: firecrawlFitOf, timeoutMs: FIRECRAWL_KEYED_MS, refuseOn: [401] },
    send,
    pay,
  );

/** How many of a search's queries Firecrawl is sent: one request each, at once. */
export const FIRECRAWL_QUERIES_MAX = 3;
/** The scrape keyless Firecrawl's search asks of each result, as Firecrawl's guidance for agents asks: its page as
 *  markdown, its main content alone unless `settings` say otherwise. A keyed search asks none (firecrawlSearchBody). */
export const firecrawlScrapeOptions = (settings: FirecrawlSettings = {}) => ({ formats: ["markdown"], onlyMainContent: settings.onlyMainContent ?? FIRECRAWL_DEFAULTS.onlyMainContent });
/** How a keyed web_fetch has Firecrawl read a page: on its basic proxy (the one priced here), within its timeout
 *  (FIRECRAWL_SCRAPE_TIMEOUT_MS), a PDF to `pages` at most (pdfMaxPages), else to what that timeout reads. */
const keyedRead = (pages: number | undefined) => ({ proxy: "basic", timeout: FIRECRAWL_SCRAPE_TIMEOUT_MS, parsers: [{ type: "pdf", maxPages: pages ?? FIRECRAWL_PDF_PAGES_IN_TIME }] });

/** Firecrawl's search rows, an answer's `data` or its `data.web`, as hits: each row whose url parses, its snippet its
 *  page's markdown, else its description; undefined where the answer holds no rows this server reads. */
export function firecrawlHits(data: unknown): Hit[] | undefined {
  const holder = data as { web?: unknown } | unknown[] | undefined;
  const rows = Array.isArray(holder) ? holder : Array.isArray(holder?.web) ? holder.web : undefined;
  if (!rows) return undefined;
  return rows.flatMap((row: { url?: unknown; title?: unknown; description?: unknown; markdown?: unknown } | null): Hit[] => {
    if (typeof row?.url !== "string" || !URL.canParse(row.url)) return [];
    const text = typeof row.markdown === "string" && row.markdown.trim() ? row.markdown : typeof row.description === "string" ? row.description : "";
    return [{ url: row.url, title: typeof row.title === "string" ? clip(row.title, TITLE_CAP) : "", snippet: snippetOf(text) }];
  });
}

/** The queries of `ask` Firecrawl is sent (FIRECRAWL_QUERIES_MAX), and each one's limit: n shared among them, rounded up. */
export const firecrawlQueries = ({ queries, n }: SearchAsk): { queries: string[]; limit: number } => {
  const sent = queries.slice(0, FIRECRAWL_QUERIES_MAX);
  return { queries: sent, limit: Math.ceil(n / Math.max(1, sent.length)) };
};

/** How long `limit`, met at `nowMs`, says to wait: its Retry-After (retryAfterMs), else the breaker's default wait. */
const waitedMs = (limit: Limit, nowMs: number): number => retryAfterMs(limit.retryAfter, nowMs) ?? waitOf(undefined, nowMs);

/** The most binding limit among `failures`: a quota over any rate limit, else the rate limit naming the longest wait
 *  (the first met of those that tie); the failure that met it. The queries go out at once, so every limit is met at
 *  about the same moment, and the breaker must hold the longest any of them named. */
const bindingOf = (failures: readonly Failed[], nowMs: number = Date.now()): Failed | undefined => {
  const quota = failures.find((one) => one.limit?.kind === "quota");
  if (quota) return quota;
  return failures.filter((one) => one.limit).reduce<Failed | undefined>((longest, one) => (longest === undefined || waitedMs(one.limit!, nowMs) > waitedMs(longest.limit!, nowMs) ? one : longest), undefined);
};

/** One search's answer from `each`, its queries' requests in query order, each its hits or its failure: the hits of every
 *  request that answered, deduped by url (the first seen kept, in query order then the provider's), cut at `ask.n`;
 *  with none answered, the first failure in query order. The most binding limit any request met (a quota over a rate
 *  limit, else the longest wait) goes to the run's breaker either way, typed as the failure that met it. */
export function firecrawlMerged(provider: "firecrawl" | "firecrawl-keyless", { objective, queries, n }: SearchAsk, each: readonly (Hit[] | Failed)[]): Searched {
  const failures = each.filter((one): one is Failed => !Array.isArray(one));
  const binding = bindingOf(failures);
  const answered = each.filter((one): one is Hit[] => Array.isArray(one));
  if (!answered.length) {
    const first = failures[0]!;
    // The first failure's words and type; the binding limit, and whether it covers the key, from the one that met it.
    const covers = binding?.failure.covers;
    return { answer: { error: first.error }, failure: { ...first.failure, ...(covers ? { covers } : {}) }, ...(binding ? { limit: binding.limit as Limit } : {}) };
  }
  const held = binding ? { failure: binding.failure, limit: binding.limit as Limit } : {};
  const seen = new Set<string>();
  const results = answered.flat().filter((hit) => !seen.has(hit.url) && Boolean(seen.add(hit.url))).slice(0, n);
  return { answer: { provider, objective, queries, results }, ...held };
}

/** The /v2/search request for `query`, `n` results, under `settings`. It asks no scrape of its results: each result's
 *  snippet is Firecrawl's description of it (its query-relevant highlight unless `highlights` is false), as Exa's
 *  highlights and Parallel's excerpts are, and the search is Firecrawl's 2 credits per 10 results alone. */
export function firecrawlSearchBody(query: string, n: number, settings: FirecrawlSettings = {}): Record<string, unknown> {
  return {
    query,
    limit: n,
    ...(settings.tbs ? { tbs: settings.tbs } : {}),
    ...(settings.includeDomains ? { includeDomains: settings.includeDomains } : {}),
    ...(settings.excludeDomains ? { excludeDomains: settings.excludeDomains } : {}),
    ...(settings.country ? { country: settings.country } : {}),
    ...(settings.highlights === undefined ? {} : { highlights: settings.highlights }),
  };
}

/** `{objective, queries?, n?}` (searchArgs) searched through `client` (null: the run holds no key) under `settings`:
 *  up to FIRECRAWL_QUERIES_MAX of its queries, one paid request each, all at once, merged (firecrawlMerged), and the
 *  limit Firecrawl answered for the run's key, if any. */
export async function firecrawlSearched(args: Record<string, unknown>, client: Keyed | null, settings: FirecrawlSettings = {}, signal?: AbortSignal, boundMs: number = FIRECRAWL_KEYED_SEARCH_MS): Promise<Searched> {
  const ask = searchArgs(args);
  if (!ask.objective) return { answer: { error: "web_search needs an objective" } };
  const { queries, limit } = firecrawlQueries(ask);
  // Past its own bound a request is a timeout (TIMEOUT), and the order goes on to the next provider.
  signal = AbortSignal.any([AbortSignal.timeout(boundMs), ...(signal ? [signal] : [])]);
  const each = await Promise.all(queries.map(async (query): Promise<Hit[] | Failed> => {
    const got = await keyedCall(client, "Firecrawl", "FIRECRAWL_API_KEY", "search", "/v2/search", firecrawlSearchBody(query, limit, settings), signal);
    if ("error" in got) return got;
    return (got.json.success === false ? undefined : firecrawlHits(got.json.data)) ?? failed("error", "UNREADABLE", "Firecrawl's search answered no results this server reads");
  }));
  return firecrawlMerged("firecrawl", ask, each);
}

/** The /v2/scrape request for `url` under `settings`: markdown alone, on the basic proxy, within Firecrawl's timeout, a
 *  PDF to pdfMaxPages, else to the pages that timeout reads. */
export function firecrawlScrapeBody(url: string, settings: FirecrawlSettings = {}): Record<string, unknown> {
  return { url, formats: ["markdown"], onlyMainContent: settings.onlyMainContent ?? FIRECRAWL_DEFAULTS.onlyMainContent, ...(settings.maxAgeMs === undefined ? {} : { maxAge: settings.maxAgeMs }), ...keyedRead(settings.pdfMaxPages) };
}

/** A page Firecrawl scraped for `url` (`page`, its scrape's `{markdown, metadata}`, keyed or keyless alike) as a Read:
 *  the url it ended at (metadata's url, else its sourceURL, else `url`), its title (a list's first string), its status.
 *  A PDF Firecrawl parsed only part of (metadata numPages below totalPages) says so at the head of its text, and is
 *  read as cut; any other page's text is read as the whole page's. No markdown is no text, and a page whose status is
 *  not 2xx is no read. */
export function firecrawlPageOf(url: string, page: { markdown?: unknown; metadata?: unknown }): Read | Failed {
  if (typeof page.markdown !== "string" || page.markdown.trim() === "") return failed("not_text", "NO_TEXT", "Firecrawl's fetch answered no page text");
  const meta = (typeof page.metadata === "object" && page.metadata !== null ? page.metadata : {}) as { title?: unknown; sourceURL?: unknown; url?: unknown; statusCode?: unknown; numPages?: unknown; totalPages?: unknown };
  const final = [meta.url, meta.sourceURL].find((one): one is string => typeof one === "string" && URL.canParse(one)) ?? url;
  const status = typeof meta.statusCode === "number" && Number.isInteger(meta.statusCode) ? meta.statusCode : 200;
  if (status < 200 || status > 299) return failed("error", `PAGE_${status}`, `Firecrawl's fetch: the page answered ${status}`);
  const title = typeof meta.title === "string" ? meta.title : Array.isArray(meta.title) && typeof meta.title[0] === "string" ? meta.title[0] : "";
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0;
  const cut = whole(meta.numPages) && whole(meta.totalPages) && meta.numPages < meta.totalPages ? `[PDF: pages 1-${meta.numPages} of ${meta.totalPages} were read; pages ${meta.numPages + 1}-${meta.totalPages} are not in this text]\n\n` : "";
  return markdownRead(final, title, cut + page.markdown, !cut, status);
}

/** The page at `url` scraped through `client` under `settings` (firecrawlPageOf), or why there is none. */
export async function firecrawlRead(url: string, client: Keyed | null, settings: FirecrawlSettings = {}, signal?: AbortSignal): Promise<Read | KeyedFailed> {
  const got = await keyedCall(client, "Firecrawl", "FIRECRAWL_API_KEY", "fetch", "/v2/scrape", firecrawlScrapeBody(url, settings), signal);
  if ("error" in got) return got;
  const data = (typeof got.json.data === "object" && got.json.data !== null ? got.json.data : {}) as { markdown?: unknown; metadata?: unknown };
  return firecrawlPageOf(url, got.json.success === false ? {} : data);
}

/** Firecrawl on the run's key, both tools on one client, as keyed Exa is. */
export const firecrawl = defineProvider(
  { id: "firecrawl", label: "Firecrawl", key: { env: "FIRECRAWL_API_KEY" }, ops: ["search", "fetch"], fetch: { miss: { log: "web_fetch_provider_failed", when: "failed" } }, settings: settingsOf<FirecrawlSettings>(firecrawlSettingsProblems) },
  ({ key, send, pay, endpoint, settings, ownerPaid, bounds }): ProviderRun => {
    const asked = (settings ?? {}) as FirecrawlSettings;
    const client = key === undefined ? null : firecrawlClient(key, send ?? fetch, pay, endpoint ?? FIRECRAWL_API_URL, { ownerPaid: ownerPaid === true });
    return {
      search: (ask, _deadline, signal, called) => firecrawlSearched(ask, client, asked, signal, called?.firecrawlMs ?? bounds?.firecrawlMs ?? FIRECRAWL_KEYED_SEARCH_MS),
      read: (url, { signal }) => firecrawlRead(url as string, client, asked, signal),
      unready: () => (!client ? failure("refused", "NO_KEY", "not tried: this run holds no Firecrawl key") : client.live() ? undefined : failure("refused", "KEY_REFUSED", "not tried: refused earlier in this run")),
    };
  },
);
