// Firecrawl on the run's key (https://docs.firecrawl.dev, API v2): /v2/search for web_search, /v2/scrape for web_fetch,
// each one paid request (fees.ts firecrawlFeeOf) through the run's Pay, on a bearer token. Its settings are typed, each
// with a default (FIRECRAWL_DEFAULTS); a setting it does not take is refused when the Web is made. A 401 refuses the key
// for the run; a 403 refuses one request only (Firecrawl answers it for a page, as for a prompt injection it found).
import { firecrawlBilledOf, firecrawlChargeOf, firecrawlFeeOf, firecrawlFitOf, firecrawlOwnerChargeOf, firecrawlOwnerFeeOf, type Pay } from "../fees.js";
import { clip, markdownRead, type Read, TITLE_CAP } from "../page.js";
import { defineProvider, type ProviderRun, settingsOf } from "../provider.js";
import { type Failed, failed, failure, type Hit, type Limit, retryAfterMs, type SearchAsk, type Searched, searchArgs, snippetOf, waitOf } from "../search.js";
import { type Check, domains, type Keyed, keyedCall, keyedClient, type KeyedFailed, keyedOn, matching, settingsProblems, wholeIn, yesNo } from "./keyed.js";

export const FIRECRAWL_API_URL = "https://api.firecrawl.dev";
/** This client's bound on one request: past it, it hangs up. A scrape tells Firecrawl to stop well before it
 *  (FIRECRAWL_SCRAPE_TIMEOUT_MS), so Firecrawl answers first. */
export const FIRECRAWL_KEYED_MS = 120_000;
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
 *  - `tbs`: a search's time filter in Firecrawl's words ("qdr:d" the past day, "qdr:w" the past week, ...); unset, none.
 *    A search's after narrows it and never widens it (firecrawlTbs);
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
      : { who: "Firecrawl", base, headers: { authorization: `Bearer ${apiKey}` }, feeOf: firecrawlFeeOf, chargeOf: firecrawlChargeOf, fitOf: firecrawlFitOf, billedOf: firecrawlBilledOf, timeoutMs: FIRECRAWL_KEYED_MS, refuseOn: [401] },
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

/** A day written YYYY-MM-DD as Firecrawl's date, M/D/YYYY. */
const firecrawlDate = (day: string): string => {
  const [year, month, date] = day.split("-").map(Number);
  return `${month}/${date}/${year}`;
};
/** A search's after (YYYY-MM-DD) as Firecrawl's time filter: a custom date range from that day, M/D/YYYY. */
export const firecrawlTbsAfter = (after: string): string => `cdr:1,cd_min:${firecrawlDate(after)}`;

/** Firecrawl's date (M/D/YYYY or MM/DD/YYYY) as YYYY-MM-DD, or undefined where it is no real date. */
function dayOfFirecrawlDate(date: string): string | undefined {
  const parts = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(date);
  if (!parts) return undefined;
  const ms = Date.UTC(Number(parts[3]), Number(parts[1]) - 1, Number(parts[2]));
  const day = new Date(ms).toISOString().slice(0, 10);
  return day === `${parts[3]}-${parts[1]!.padStart(2, "0")}-${parts[2]!.padStart(2, "0")}` ? day : undefined;
}

/** The UTC day `period` (qdr's h, d, w, m or y, the past hour, day, week, month or year) before `nowMs` begins in: a
 *  month or a year back on the calendar, on the month's last day where it has fewer. */
function qdrStart(period: "h" | "d" | "w" | "m" | "y", nowMs: number): string {
  const back = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 } as const;
  if (period === "h" || period === "d" || period === "w") return new Date(nowMs - back[period]).toISOString().slice(0, 10);
  const now = new Date(nowMs);
  const [year, month] = period === "y" ? [now.getUTCFullYear() - 1, now.getUTCMonth()] : [now.getUTCFullYear(), now.getUTCMonth() - 1];
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(now.getUTCDate(), last))).toISOString().slice(0, 10);
}

/** A tbs setting read for its window: the earliest UTC day it keeps (undefined where it sets no window), its cd_max
 *  where it names one, and its other parts (sbd:1) in order; or undefined where a start is not read from it: a part
 *  other than sbd, qdr, cdr:1, cd_min and cd_max, a qdr period other than h, d, w, m and y (Firecrawl documents no count
 *  after one), qdr beside cdr or twice, or cdr whose cd_min is missing or no real date. */
type TbsWindow = { start?: string; cdMax?: string; rest: string[] };
function tbsWindow(tbs: string, nowMs: number): TbsWindow | undefined {
  const rest: string[] = [];
  const qdr: string[] = [];
  let cdr = false;
  let cdMin: string | undefined;
  let cdMax: string | undefined;
  for (const part of tbs.split(",")) {
    const [key, value, ...more] = part.split(":");
    if (more.length || value === undefined) return undefined;
    if (key === "sbd") rest.push(part);
    else if (key === "qdr") qdr.push(value);
    else if (key === "cdr" && value === "1" && !cdr) cdr = true;
    else if (key === "cd_min" && cdMin === undefined) cdMin = value;
    else if (key === "cd_max" && cdMax === undefined) cdMax = value;
    else return undefined;
  }
  if (qdr.length) {
    const period = qdr[0]!;
    if (qdr.length > 1 || cdr || cdMin !== undefined || cdMax !== undefined || !["h", "d", "w", "m", "y"].includes(period)) return undefined;
    return { start: qdrStart(period as "h" | "d" | "w" | "m" | "y", nowMs), rest };
  }
  if (!cdr) return cdMin === undefined && cdMax === undefined ? { rest } : undefined;
  const start = cdMin === undefined ? undefined : dayOfFirecrawlDate(cdMin);
  return start ? { start, ...(cdMax === undefined ? {} : { cdMax }), rest } : undefined;
}

/** The time filter a search sends: the tbs setting, narrowed to `after` where one is given, never widened. With no
 *  after, the setting as it is; with no setting, a range from after (firecrawlTbsAfter). With both, the setting's
 *  earliest day is read (tbsWindow: qdr counted back from `nowMs` and floored to the UTC day, cdr's cd_min): an after
 *  later than it is the range's cd_min, the setting's cd_max and other parts kept; else, or where no start is read
 *  from the setting, the setting as it is (the Web's filter still keeps the results to after). */
export function firecrawlTbs(setting: string | undefined, after: string | undefined, nowMs: number = Date.now()): string | undefined {
  if (!after) return setting;
  if (!setting) return firecrawlTbsAfter(after);
  const window = tbsWindow(setting, nowMs);
  if (!window || (window.start !== undefined && after <= window.start)) return setting;
  return [...window.rest, firecrawlTbsAfter(after), ...(window.cdMax === undefined ? [] : [`cd_max:${window.cdMax}`])].join(",");
}

/** The /v2/search request for `query`, `n` results, under `settings`, kept from `after` where given (firecrawlTbs, on
 *  the clock at `nowMs`). It asks no scrape of its results: each result's snippet is Firecrawl's description of it (its
 *  query-relevant highlight unless `highlights` is false), as Exa's highlights and Parallel's excerpts are, and the
 *  search is Firecrawl's 2 credits per 10 results alone. */
export function firecrawlSearchBody(query: string, n: number, settings: FirecrawlSettings = {}, after?: string, nowMs: number = Date.now()): Record<string, unknown> {
  const tbs = firecrawlTbs(settings.tbs, after, nowMs);
  return {
    query,
    limit: n,
    ...(tbs ? { tbs } : {}),
    ...(settings.includeDomains ? { includeDomains: settings.includeDomains } : {}),
    ...(settings.excludeDomains ? { excludeDomains: settings.excludeDomains } : {}),
    ...(settings.country ? { country: settings.country } : {}),
    ...(settings.highlights === undefined ? {} : { highlights: settings.highlights }),
  };
}

/** `{objective, queries?, n?, after?}` (searchArgs) searched through `client` (null: the run holds no key) under `settings`:
 *  up to FIRECRAWL_QUERIES_MAX of its queries, one paid request each, all at once, merged (firecrawlMerged), and the
 *  limit Firecrawl answered for the run's key, if any. */
export async function firecrawlSearched(args: Record<string, unknown>, client: Keyed | null, settings: FirecrawlSettings = {}, signal?: AbortSignal, nowMs: number = Date.now()): Promise<Searched> {
  const ask = searchArgs(args);
  if (!ask.objective) return { answer: { error: "web_search needs an objective" } };
  const { queries, limit } = firecrawlQueries(ask);
  const each = await Promise.all(queries.map(async (query): Promise<Hit[] | Failed> => {
    const got = await keyedCall(client, "Firecrawl", "FIRECRAWL_API_KEY", "search", "/v2/search", firecrawlSearchBody(query, limit, settings, ask.after, nowMs), signal);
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
  ({ key, send, pay, endpoint, settings, ownerPaid, now }): ProviderRun => {
    const asked = (settings ?? {}) as FirecrawlSettings;
    const client = key === undefined ? null : firecrawlClient(key, send ?? fetch, pay, endpoint ?? FIRECRAWL_API_URL, { ownerPaid: ownerPaid === true });
    return {
      search: ({ ask, deadline, fees }) => firecrawlSearched(ask, keyedOn(client, fees), asked, deadline, now()),
      read: (url, { signal, fees }) => firecrawlRead(url as string, keyedOn(client, fees), asked, signal),
      unready: () => (!client ? failure("refused", "NO_KEY", "not tried: this run holds no Firecrawl key") : client.live() ? undefined : failure("refused", "KEY_REFUSED", "not tried: refused earlier in this run")),
    };
  },
);
