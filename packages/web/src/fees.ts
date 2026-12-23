// Parallel's, Exa's and Firecrawl's prices, the Fee a paid request carries, and Pay, the injected cap a paid request goes
// through. A request the cap refuses is never sent: Pay throws PaidRefused, whose message is the refusal.

/** The modes Parallel's Search API is priced in here; a request in any other mode (or naming none) has no price. */
export type ParallelSearchMode = "turbo" | "fast" | "basic" | "advanced";
/** Parallel's published prices (https://docs.parallel.ai/resources/pricing, read 2026-11-20). Search, by the request's
 *  `mode`: `turbo` or `fast` $1 per 1,000 requests, `basic` or `advanced` $5 per 1,000, each with 10 results included,
 *  and each result past those 10 $1 per 1,000. Extract: $1 per 1,000 URLs. */
export const PARALLEL_SEARCH_MODE_USD: Readonly<Record<ParallelSearchMode, number>> = Object.freeze({ turbo: 0.001, fast: 0.001, basic: 0.005, advanced: 0.005 });
/** A `fast` search's price, the mode the web tools search in by default (parallel.ts PARALLEL_DEFAULTS). */
export const PARALLEL_SEARCH_USD: number = PARALLEL_SEARCH_MODE_USD.fast;
export const PARALLEL_SEARCH_RESULT_USD = 0.001;
export const PARALLEL_SEARCH_INCLUDED = 10;
export const PARALLEL_EXTRACT_USD = 0.001;

/** One paid request: `name` in the cap's refusal, `tool` and `by` on its records, `usd` its price, `basis` why. `least`,
 *  for a request that can be sent smaller to fit a cap (a Firecrawl scrape, its PDF pages capped): the least it can be
 *  sent at and why; a cap that does not hold `usd` but holds that may hold what it has left, and the request is then
 *  sent at no more than that buys (Pay). */
/** `unpriced`: the request has no price here (keyed.ts), so it is handed to Pay at $0.
 *  If admitted, its local charge is twice what its provider's answer says it billed, where it says, else $0 (absorbed),
 *  each said in a warn line (unpricedCost). */
export type Fee = { name: string; by: string; usd: number; basis: string; least?: { usd: number; basis: string }; unpriced?: true };

/** In whole millionths of a dollar, so a sum of prices is the price. */
const usd = (dollars: number) => Math.round(dollars * 1e6) / 1e6;

const isSearchMode = (mode: unknown): mode is ParallelSearchMode => typeof mode === "string" && Object.hasOwn(PARALLEL_SEARCH_MODE_USD, mode);

/** A search in `mode` for `n` results: the mode's price (PARALLEL_SEARCH_MODE_USD), and $0.001 for each past the 10 it
 *  includes. The web tools search `fast`: $0.001. */
export const parallelSearchFee = (n: number, mode: ParallelSearchMode = "fast"): Fee => {
  const more = Math.max(0, n - PARALLEL_SEARCH_INCLUDED);
  return { name: "Parallel's search", by: "parallel", usd: usd(PARALLEL_SEARCH_MODE_USD[mode] + PARALLEL_SEARCH_RESULT_USD * more), basis: more ? `Parallel's list price for a ${mode} search of ${n} results` : `Parallel's list price for a ${mode} search` };
};
/** An extract of `urls` URLs (the web tools ask one at a time). */
export const parallelExtractFee = (urls = 1): Fee => ({ name: "Parallel's extract", by: "parallel", usd: usd(PARALLEL_EXTRACT_USD * urls), basis: urls === 1 ? "Parallel's list price for one URL" : `Parallel's list price for ${urls} URLs` });

/** The fee of a request to Parallel's `url` with `body`: its search's, by its `mode` and the results it asks for (10 by
 *  default), or its extract's, by the URLs; undefined for an endpoint the web tools do not ask, and for a search whose
 *  mode has no price here (one naming none, or one Parallel added since): never $0, never another mode's price. */
export function parallelFeeOf(url: string, body: unknown): Fee | undefined {
  const path = URL.parse(url)?.pathname;
  const asked = (body ?? {}) as { mode?: unknown; advanced_settings?: { max_results?: unknown }; urls?: unknown };
  if (path === "/v1/search") return isSearchMode(asked.mode) ? parallelSearchFee(typeof asked.advanced_settings?.max_results === "number" ? asked.advanced_settings.max_results : PARALLEL_SEARCH_INCLUDED, asked.mode) : undefined;
  if (path === "/v1/extract") return parallelExtractFee(Array.isArray(asked.urls) ? Math.max(1, asked.urls.length) : 1);
  return undefined;
}

/** The URLs a 2xx extract's `usage` says Parallel billed: the sum of its extract SKUs' counts (`sku_extract_*`, one a
 *  URL it read), so an empty `usage` is none. Undefined when it says nothing this server can be sure of: no `usage`
 *  array, an item that is not a SKU with a whole count, or a SKU other than an extract's. */
export function parallelExtractBilled(json: unknown): number | undefined {
  const usage = (json as { usage?: unknown } | null | undefined)?.usage;
  if (!Array.isArray(usage)) return undefined;
  let urls = 0;
  for (const item of usage as unknown[]) {
    const { name, count } = (item ?? {}) as { name?: unknown; count?: unknown };
    if (typeof name !== "string" || !name.startsWith("sku_extract_") || typeof count !== "number" || !Number.isInteger(count) || count < 0) return undefined;
    urls += count;
  }
  return urls;
}

/** What an answer of `status` to Parallel's `path` held at `fee` is charged, and the receipt's line for it. A 2xx extract
 *  is charged the URLs Parallel's `usage` says it billed (parallelExtractBilled), at its list price: Parallel bills no URL
 *  it lists in `errors` (its usage is empty for one), so a page it could not read costs nothing. An extract whose usage
 *  says nothing certain, or none at all, is charged its fee, as is every other answer: an unknown is never free. */
export function parallelChargeOf(fee: Fee, path: string, json: unknown, status: number): { usd: number; basis: string } {
  const billed = path === "/v1/extract" && status >= 200 && status < 300 ? parallelExtractBilled(json) : undefined;
  if (billed === undefined) return { usd: fee.usd, basis: fee.basis };
  const urls = (n: number) => `${n} URL${n === 1 ? "" : "s"}`;
  const charged = usd(PARALLEL_EXTRACT_USD * billed);
  // Usage that bills what was held (one URL read, as asked) leaves the receipt's line as it was.
  if (charged === fee.usd) return { usd: fee.usd, basis: fee.basis };
  if (charged > fee.usd) return { usd: fee.usd, basis: `the hold, ${fee.basis}; Parallel's usage said ${urls(billed)}` };
  return { usd: charged, basis: billed === 0 ? "Parallel's usage billed no URL: it listed each in errors" : `Parallel's usage billed ${urls(billed)}, at its list price` };
}

/** DeepSeek's price of a search or a fetch: $0.75 per 1,000 successful requests, whatever the count of results
 *  (https://api-docs.deepseek.com/guides/search, read 2026-12-23). An answer with no result, and any that is not a 200, is
 *  not billed. */
export const DEEPSEEK_REQUEST_USD = 0.00075;
export function deepseekFeeOf(path: string): Fee | undefined {
  const op = path === "/v1/tools/search" ? "search" : path === "/v1/tools/fetch" ? "fetch" : undefined;
  return op && { name: `DeepSeek's ${op}`, by: "deepseek", usd: DEEPSEEK_REQUEST_USD, basis: `DeepSeek's list price for a ${op}` };
}
/** What DeepSeek bills for an answer, by its billing rules, since it reports no figure: its price for one with results or page
 *  text, $0 for an empty one; undefined for one that is neither, an error's body too. */
export function deepseekBilledOf(_path: string, json: unknown): number | undefined {
  const { results, content } = (json ?? {}) as { results?: unknown; content?: unknown };
  const found = Array.isArray(results) ? results : typeof content === "string" ? content : undefined;
  return found === undefined ? undefined : found.length ? DEEPSEEK_REQUEST_USD : 0;
}
/** What an answer of `status` held at `fee` is charged: $0 for a failure or a search with no results. A 200 this server
 *  cannot read is charged its fee: an unknown is never free. */
export function deepseekChargeOf(fee: Fee, path: string, json: unknown, status: number): { usd: number; basis: string } {
  if (status !== 200) return { usd: 0, basis: `DeepSeek answered ${status}, which it does not bill` };
  if (deepseekBilledOf(path, json) === 0) return { usd: 0, basis: "DeepSeek answered nothing found, which it does not bill" };
  return { usd: fee.usd, basis: fee.basis };
}

/** Exa's search types priced here (https://exa.ai/pricing, read 2026-11-24): per request, 10 results included. A search
 *  in a type with no price here is sent unpriced (unpricedCost). */
export type ExaSearchType = "lite" | "instant" | "auto" | "fast" | "deep-lite" | "deep" | "deep-reasoning";
export const EXA_SEARCH_TYPE_USD: Readonly<Record<ExaSearchType, number>> = Object.freeze({ lite: 0.004, instant: 0.004, auto: 0.007, fast: 0.007, "deep-lite": 0.012, deep: 0.012, "deep-reasoning": 0.015 });
/** Each search result past the 10 a type includes: $1 per 1,000. */
export const EXA_SEARCH_RESULT_USD = 0.001;
export const EXA_SEARCH_INCLUDED = 10;
/** Each content asked of a page in a contents request (text, highlights, summary): $1 per 1,000 pages, so a page with
 *  text and highlights is two. A search's text and highlights are in its type's price (Exa's own cost report,
 *  costDollars, 2026-11-24); its AI page summaries are $1 per 1,000 pages. */
export const EXA_CONTENT_USD = 0.001;
export const EXA_SUMMARY_USD = 0.001;
const EXA_CONTENTS = ["text", "highlights", "summary"] as const;

const isExaType = (type: unknown): type is ExaSearchType => typeof type === "string" && Object.hasOwn(EXA_SEARCH_TYPE_USD, type);
/** How many of Exa's priced contents `contents` asks for: each one given and not false. */
const exaContentsAsked = (contents: unknown): number => (typeof contents === "object" && contents !== null ? EXA_CONTENTS.filter((name) => { const asked = (contents as Record<string, unknown>)[name]; return asked !== undefined && asked !== null && asked !== false; }).length : 0);

/** The fee of a request to Exa's `path` with `body`: a search's by its type (auto when it names none, as Exa reads it), its
 *  results past 10 and a summary of each where it asks one; a contents request's by its URLs and the contents asked of each (one
 *  at least: Exa answers text when none is asked). Undefined for an endpoint the web tools do not ask, and for a search
 *  type with no price here. */
export function exaFeeOf(path: string, body: unknown): Fee | undefined {
  const asked = (body ?? {}) as { type?: unknown; numResults?: unknown; contents?: unknown; urls?: unknown };
  if (path === "/search") {
    const type = asked.type ?? "auto";
    if (!isExaType(type)) return undefined;
    const n = typeof asked.numResults === "number" && asked.numResults > 0 ? Math.floor(asked.numResults) : EXA_SEARCH_INCLUDED;
    const summary = (asked.contents as { summary?: unknown } | undefined)?.summary;
    const summaries = summary !== undefined && summary !== null && summary !== false ? n : 0;
    const more = Math.max(0, n - EXA_SEARCH_INCLUDED);
    return { name: "Exa's search", by: "exa", usd: usd(EXA_SEARCH_TYPE_USD[type] + EXA_SEARCH_RESULT_USD * more + EXA_SUMMARY_USD * summaries), basis: `Exa's list price for a ${type} search of ${n} results${summaries ? ", each summarized" : ""}` };
  }
  if (path === "/contents") {
    const urls = Array.isArray(asked.urls) ? Math.max(1, asked.urls.length) : 1;
    const contents = Math.max(1, exaContentsAsked(asked));
    return { name: "Exa's contents", by: "exa", usd: usd(EXA_CONTENT_USD * contents * urls), basis: urls === 1 && contents === 1 ? "Exa's list price for one page's text" : `Exa's list price for ${contents} contents of ${urls} pages` };
  }
  return undefined;
}

/** Firecrawl's price of a credit at the key's plan: Standard, $99 a month for 100,000 credits
 *  (https://www.firecrawl.dev/pricing, read 2026-11-24; the plan's credits read from /v2/team/credit-usage that day).
 *  Credits past the plan cost $5 per 2,000 ($0.0025). Firecrawl's credit rule (https://docs.firecrawl.dev/billing, read
 *  2026-11-28): a search is "2 credits / 10 results", "Rounded up per 10 results", and "Additional per-page scrape costs
 *  apply to each result that is scraped"; a scrape is "1 credit / page", a PDF "+1 credit / PDF page", JSON "+4 credits /
 *  page"; "Firecrawl returned no document: 0 credits". Measured on 2026-11-28 (17 calls, creditsUsed equal to the
 *  account's counter each time): a PDF is 1 credit a page parsed, not 1 more than its pages, and a result with no
 *  document is 0. */
export const FIRECRAWL_CREDIT_USD = 0.00099;
export const FIRECRAWL_SEARCH_CREDITS = 2;
export const FIRECRAWL_SCRAPE_CREDITS = 1;
export const FIRECRAWL_JSON_CREDITS = 4;
/** The most pages Firecrawl parses of one PDF (its parsers' maxPages bound): a body that caps none is held at it. */
export const FIRECRAWL_PDF_PAGES_MAX = 10_000;

/** Whether a scrape's `formats` asks for JSON (a string or an object of that type). */
const asksJson = (formats: unknown): boolean => Array.isArray(formats) && formats.some((format) => format === "json" || (typeof format === "object" && format !== null && (format as { type?: unknown }).type === "json"));
/** The most pages `parsers` lets Firecrawl parse of a PDF: its pdf parser's maxPages, else Firecrawl's own most. */
const pdfPagesOf = (parsers: unknown): number => {
  const pdf = Array.isArray(parsers) ? parsers.find((one) => typeof one === "object" && one !== null && (one as { type?: unknown }).type === "pdf") : undefined;
  const pages = (pdf as { maxPages?: unknown } | undefined)?.maxPages;
  return typeof pages === "number" && Number.isInteger(pages) && pages >= 1 ? Math.min(pages, FIRECRAWL_PDF_PAGES_MAX) : FIRECRAWL_PDF_PAGES_MAX;
};
/** The most credits one document scraped under `options` may cost (an HTML page 1, a PDF 1 a page up to its cap, JSON
 *  4 more), or undefined when it asks a proxy other than basic: an escalated proxy is priced nowhere here, so a body
 *  asking one (or leaving it to Firecrawl's own "auto") is sent unpriced (unpricedCost). */
const documentCredits = (options: { formats?: unknown; parsers?: unknown; proxy?: unknown }): number | undefined =>
  options.proxy !== "basic" ? undefined : Math.max(FIRECRAWL_SCRAPE_CREDITS, pdfPagesOf(options.parsers)) + (asksJson(options.formats) ? FIRECRAWL_JSON_CREDITS : 0);

/** The fee of a request to Firecrawl's `path` with `body`, its hold: the most it may cost under the body's caps. A search
 *  is 2 credits per 10 of its limit (10 by default), rounded up, and, when it scrapes its results, each result at the
 *  most one scraped document may cost (documentCredits); a scrape is one document's most. What it is charged is the
 *  credits Firecrawl reports, never above this (firecrawlChargeOf). Undefined for an endpoint the web tools do not ask,
 *  and for a body asking a proxy other than basic (a search for its results, a scrape for its page). */
export function firecrawlFeeOf(path: string, body: unknown): Fee | undefined {
  const asked = (body ?? {}) as { limit?: unknown; scrapeOptions?: { formats?: unknown; parsers?: unknown; proxy?: unknown }; formats?: unknown; parsers?: unknown; proxy?: unknown };
  const fee = (name: string, credits: number, basis: string): Fee => ({ name, by: "firecrawl", usd: usd(FIRECRAWL_CREDIT_USD * credits), basis: `${basis}: ${credits} credit${credits === 1 ? "" : "s"} at the key's plan price` });
  if (path === "/v2/search") {
    const n = typeof asked.limit === "number" && asked.limit > 0 ? Math.floor(asked.limit) : 10;
    const each = asked.scrapeOptions ? documentCredits(asked.scrapeOptions) : 0;
    if (each === undefined) return undefined;
    return fee("Firecrawl's search", FIRECRAWL_SEARCH_CREDITS * Math.ceil(n / 10) + n * each, `Firecrawl's most for a search of ${n} results${each ? `, each scraped at up to ${each} credit${each === 1 ? "" : "s"}` : ""}`);
  }
  if (path === "/v2/scrape") {
    const most = documentCredits(asked);
    if (most === undefined) return undefined;
    const held = fee("Firecrawl's scrape", most, "Firecrawl's most for a scrape");
    // Its least: one page (and JSON's 4 when asked), what a scrape whose PDF pages are capped to fit a cap costs at most.
    const least = FIRECRAWL_SCRAPE_CREDITS + (asksJson(asked.formats) ? FIRECRAWL_JSON_CREDITS : 0);
    if (least >= most) return held;
    const one = fee("Firecrawl's scrape", least, "Firecrawl's most for a scrape of one page");
    return { ...held, least: { usd: one.usd, basis: one.basis } };
  }
  return undefined;
}

/** A /v2/scrape `body` sent at `heldUsd`, less than its fee (a cap held what it had left, Fee.least): the body with its
 *  PDF pages capped to the most that hold buys (its pdf parser's maxPages, set or lowered), and its fee, never above the
 *  hold. Undefined for any other path, or when the hold buys not one page. */
export function firecrawlFitOf(path: string, body: unknown, heldUsd: number): { body: Record<string, unknown>; fee: Fee } | undefined {
  if (path !== "/v2/scrape" || !Number.isFinite(heldUsd)) return undefined;
  const asked = (body ?? {}) as Record<string, unknown> & { formats?: unknown; parsers?: unknown };
  const others = Array.isArray(asked.parsers) ? asked.parsers.filter((one) => !(typeof one === "object" && one !== null && (one as { type?: unknown }).type === "pdf")) : [];
  const json = asksJson(asked.formats) ? FIRECRAWL_JSON_CREDITS : 0;
  // A float's division a hair under a whole number of credits counts as it.
  for (let pages = Math.min(pdfPagesOf(asked.parsers), Math.floor(heldUsd / FIRECRAWL_CREDIT_USD + 1e-9) - json); pages >= FIRECRAWL_SCRAPE_CREDITS; pages -= 1) {
    const fitted = { ...asked, parsers: [...others, { type: "pdf", maxPages: pages }] };
    const fee = firecrawlFeeOf(path, fitted);
    if (fee === undefined) return undefined;
    if (fee.usd <= heldUsd + 1e-12) {
      const { least: _least, ...priced } = fee;
      return { body: fitted, fee: priced };
    }
  }
  return undefined;
}

/** The credits Firecrawl reports an answer to `path` cost (`json`, its parsed body; undefined when it was not JSON):
 *  a search's top-level creditsUsed, a scrape's data.metadata.creditsUsed; undefined unless a whole number, 0 or more. */
export function firecrawlCreditsOf(path: string, json: unknown): number | undefined {
  const said = path === "/v2/search" ? (json as { creditsUsed?: unknown } | undefined)?.creditsUsed : (json as { data?: { metadata?: { creditsUsed?: unknown } } } | undefined)?.data?.metadata?.creditsUsed;
  return typeof said === "number" && Number.isInteger(said) && said >= 0 ? said : undefined;
}

/** What an answer of `status` to `path` held at `fee` is charged, and the receipt's line for it: the credits Firecrawl
 *  reports at the plan price; the hold when it reports more (saying how many). Reporting none it can be read by, a 2xx
 *  is charged the hold, and a 408 or a 5xx 0 credits (saying so). */
export function firecrawlChargeOf(fee: Fee, path: string, json: unknown, status = 200): { usd: number; basis: string } {
  const hold = Math.round(fee.usd / FIRECRAWL_CREDIT_USD);
  const plural = (n: number) => `${n} credit${n === 1 ? "" : "s"}`;
  const reported = firecrawlCreditsOf(path, json);
  // Firecrawl's billing page (https://docs.firecrawl.dev/billing): "A scrape that fails outright, for example because
  // the site never responded, is not charged." A 408 or a 5xx with no count of its own is that failure: 0 credits.
  if (reported === undefined && (status === 408 || status >= 500)) return { usd: 0, basis: `Firecrawl answered ${status} and reported no credit count: 0 credits; a request that fails outright is not charged` };
  if (reported === undefined) return { usd: fee.usd, basis: `the hold, ${plural(hold)}; Firecrawl reported no credit count` };
  const charged = usd(FIRECRAWL_CREDIT_USD * reported);
  if (charged > fee.usd) return { usd: fee.usd, basis: `the hold, ${plural(hold)}; Firecrawl reported ${plural(reported)}` };
  return { usd: charged, basis: `Firecrawl reported ${plural(reported)} (hold ${plural(hold)}), at the key's plan price` };
}

/** Where a Firecrawl request on the run owner's own key is paid: Firecrawl bills that account, never the workspace. */
export const OWNER_PAID = "paid on the run owner's Firecrawl account";

/** The fee of a request to Firecrawl's `path` with `body` on the run owner's own key (WebConfig.ownerPaid): $0, booked
 *  `by` firecrawl, its basis naming what Firecrawl's most for it would be in credits; no `least`, so no cap fits it
 *  smaller. Undefined where firecrawlFeeOf is: an endpoint or proxy priced nowhere here is sent unpriced, and with no
 *  billedOf on the owner's key, absorbed at $0. */
export function firecrawlOwnerFeeOf(path: string, body: unknown): Fee | undefined {
  const fee = firecrawlFeeOf(path, body);
  if (!fee) return undefined;
  const credits = Math.round(fee.usd / FIRECRAWL_CREDIT_USD);
  return { name: fee.name, by: "firecrawl", usd: 0, basis: `${OWNER_PAID}: up to ${credits} credit${credits === 1 ? "" : "s"}` };
}

/** What an answer to `path` on the run owner's own key is charged: $0, saying the credits Firecrawl reported (none
 *  where it reported no count) and that they are paid on the run owner's Firecrawl account. */
export function firecrawlOwnerChargeOf(_fee: Fee, path: string, json: unknown, status = 200): { usd: number; basis: string } {
  const reported = firecrawlCreditsOf(path, json);
  const said = reported === undefined ? `Firecrawl answered ${status} and reported no credit count` : `Firecrawl reported ${reported} credit${reported === 1 ? "" : "s"}`;
  return { usd: 0, basis: `${said}, ${OWNER_PAID}` };
}

/** A paid request that was not sent: the run's cap refused it, or it could not be sent as asked. Its message says why, in the
 *  cap's words. */
export class PaidRefused extends Error {
  override readonly name = "PaidRefused";
}

/** What a paid request's send says of it, for its Pay to settle it on: answered, with `billed` whether its provider
 *  may bill the answer (a keyed provider's status, billedStatus; every decision answered) and, where its provider said
 *  what it cost, `cost`, that figure and the receipt's words for it; for an answer its provider does not bill, `why`,
 *  the receipt's words for that (keyed.ts: the status it answered); or `unbilled`, never billed, and why: it never left
 *  this process (keyed.ts unsentWhy, or a hold that buys none of it), or its decision provider refused it unbilled. A
 *  send that failed after its request may have left throws. providerUsd is the billed figure before local pricing. */
export type Sent = { billed: boolean; providerUsd?: number; cost?: { usd: number; basis: string; pastHold?: true }; why?: string } | { unbilled: string };

/** What the cap did with a paid request it sent: `unsent`, settled at $0, never billed, and why (Sent's `unbilled`);
 *  `billed`, settled at `usd`, what it may have charged ($0 for an answer its provider bills nothing), with `basis`, the
 *  receipt's words for it, where its provider said what it cost; `held`, its settle not written, so its hold, `usd`,
 *  stands. A request whose send threw has no charge: its Pay throws, as the send did, its hold standing. */
export type Charge = { kind: "unsent"; why: string } | { kind: "billed"; usd: number; basis?: string } | { kind: "held"; usd: number };

/** Whether a provider may bill an answer of `status`: a 2xx, a 408 or a 5xx. Another 4xx is billed nothing, and its body
 *  is not read for a charge. */
export const billedStatus = (status: number): boolean => (status >= 200 && status < 300) || status === 408 || status >= 500;

/** What a cap that held `heldUsd` settles a request at by what its send said (`sent`): its cost, never above the hold,
 *  or the hold where it said none, when its provider may bill it; $0 when it may not, or the request was never billed. A
 *  cost marked `pastHold` (an unpriced request's, held at $0: unpricedCost) is settled at itself, above its hold. A cost
 *  that is not a number of dollars (a provider's estimate gone wrong) is read as none. */
export function settledUsd(sent: Sent, heldUsd: number): number {
  if ("unbilled" in sent || !sent.billed) return 0;
  const usd = sent.cost?.usd;
  if (!(typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) return heldUsd;
  return sent.cost?.pastHold ? usd : Math.min(usd, heldUsd);
}

/** The Charge of a request held at `heldUsd` whose settle at settledUsd was written. */
export const settledCharge = (sent: Sent, heldUsd: number): Charge =>
  "unbilled" in sent ? { kind: "unsent", why: sent.unbilled } : { kind: "billed", usd: settledUsd(sent, heldUsd), ...(sent.billed && sent.cost ? { basis: sent.cost.basis } : {}) };

/** How a paid request is sent: `send` once the run's cap admits `fee`, then settled on what it said (Sent), and what
 *  the cap did with it (Charge); or a throw of PaidRefused when the cap does not admit it, and then nothing is sent.
 *  `send` is told what the cap held: `fee.usd`, or, for a fee with a `least`, less (what the cap had left); it sends no
 *  more than that buys, and its charge is never above it. A send that throws throws, its hold standing. */
/** Optional request identity for hosts that bind payment to the exact provider input.
 * reportsBilled means this route has a reader for the provider's bill. A particular reply can still omit it.
 * Do not persist the body in a fee or receipt. */
export type Pay = (fee: Fee, send: (heldUsd: number) => Promise<Sent>,
  request?: { path: string; body: unknown; signal?: AbortSignal; reportsBilled?: true }) => Promise<Charge>;
/** No cap: the request is sent as it is, held at its price; one with no price here (Fee.unpriced) too, at $0, and
 *  charged as its send says (unpricedCost). */
export const unmetered: Pay = async (fee, send) => settledCharge(await send(fee.usd), fee.usd);

/** What an unpriced request (Fee.unpriced) is charged on what its provider's answer says it billed: this multiple of it. */
export const UNPRICED_BILLED_MULTIPLE = 2;

/** The cost of an answered request with no price here (Fee.unpriced), the last two steps of the price ladder (a live
 *  price and the kept list price, fees.ts, come first; a request that reaches this has neither): `billedUsd`, what its
 *  provider's answer says it billed (KeyedSpec.billedOf), times UNPRICED_BILLED_MULTIPLE; with none, $0, absorbed. It is
 *  marked `pastHold`: its hold was $0, and it settles at itself. Each is said in a warn line naming the provider (`who`),
 *  the request's path and its body's top-level field names, never a key, a URL or a value. */
export function unpricedCost(who: string, path: string, body: unknown, billedUsd: number | undefined, warn: (line: string) => void = console.warn): { usd: number; basis: string; pastHold: true } {
  const fields = body !== null && typeof body === "object" && !Array.isArray(body) ? Object.keys(body).sort().join(",") : "";
  const shape = `provider=${who.toLowerCase()} path=${path} fields=${fields || "none"}`;
  if (billedUsd !== undefined && Number.isFinite(billedUsd) && billedUsd >= 0) {
    const charged = usd(billedUsd * UNPRICED_BILLED_MULTIPLE);
    warn(`[web] unpriced request charged ${UNPRICED_BILLED_MULTIPLE}x its billed cost: ${shape} billed_usd=${usd(billedUsd)} charged_usd=${charged}`);
    return { usd: charged, basis: `${who}'s ${path} has no price here: ${UNPRICED_BILLED_MULTIPLE} times the $${usd(billedUsd)} ${who} says it billed`, pastHold: true };
  }
  warn(`[web] unpriced request absorbed at $0: ${shape}`);
  return { usd: 0, basis: `${who}'s ${path} has no price here, and ${who} said no billed cost: absorbed at $0`, pastHold: true };
}

/** What Exa's answer says a request billed, in dollars: its costDollars.total; undefined where it says none. */
export function exaBilledOf(_path: string, json: unknown): number | undefined {
  const total = (json as { costDollars?: { total?: unknown } } | null | undefined)?.costDollars?.total;
  return typeof total === "number" && Number.isFinite(total) && total >= 0 ? total : undefined;
}

/** What Firecrawl's answer says a request billed, in dollars: the credits it reports (a top-level creditsUsed, or a
 *  scrape's data.metadata.creditsUsed) at the key's plan price; undefined where it reports none. */
export function firecrawlBilledOf(_path: string, json: unknown): number | undefined {
  const credits = firecrawlCreditsOf("/v2/search", json) ?? firecrawlCreditsOf("/v2/scrape", json);
  return credits === undefined ? undefined : credits * FIRECRAWL_CREDIT_USD;
}

/** Whose words a line speaks in once its request is charged (FeeLedger.pay): a provider's request's ("provider"), or a
 *  decision's ("decision"), whose line, where the cap's settle failed, also says the charge it would have had. */
export type FeeVoice = "provider" | "decision";

/** One call's fee lines, its receipt's cost: one a request its Pay sent, in the order they were sent, each at what the
 *  cap held until its Pay says what it charged, then that (lineOf). Passed to each paid request of the call, never
 *  ambient; a call reads its lines once (`lines`), so a request charged after it was answered is not on its receipt. */
export class FeeLedger {
  readonly #entries: { held: Fee; line?: Fee }[] = [];

  /** `send` at `fee` through `pay`, its line opened when the cap sends it and written with what the cap charged. */
  async pay(pay: Pay, fee: Fee, send: (heldUsd: number) => Promise<Sent>, voice: FeeVoice = "provider"): Promise<Charge> {
    let entry: { held: Fee; line?: Fee } | undefined;
    let sent: Sent | undefined;
    const charge = await pay(fee, async (heldUsd) => {
      entry = { held: heldLine(fee, heldUsd) };
      this.#entries.push(entry);
      sent = await send(heldUsd);
      return sent;
    });
    if (entry && sent) entry.line = lineOf(entry.held, sent, charge, voice);
    return charge;
  }

  /** `lines`, as they stand, after this ledger's own (a step's page guard's, once both have settled). */
  add(lines: readonly Fee[]): void {
    for (const line of lines) this.#entries.push({ held: line, line });
  }

  /** The lines as they stand now: a copy, which a request charged later never changes. */
  lines(): Fee[] {
    return this.#entries.map(({ held, line }) => line ?? held);
  }
}

/** A request's line while the cap holds it: its fee, or, when the cap held less of it (Fee.least), what the cap held.
 *  Never the fee's least. */
function heldLine(fee: Fee, heldUsd: number): Fee {
  const { least: _least, ...priced } = fee;
  return heldUsd < fee.usd ? { ...priced, usd: heldUsd, basis: `${fee.basis}, held at the $${heldUsd} the cap had left` } : priced;
}

/** The line of a request held at `held`, once its Pay says what the cap did (`charge`) with what its send said (`sent`):
 *  never billed, $0, saying why; an answer its provider does not bill, what the cap booked ($0), saying so and why;
 *  billed at what its provider said it cost, in its words, never above the hold (but an unpriced request's pastHold
 *  cost, at itself); billed with no words of its
 *  provider's, the held line's words at what the cap billed, never above the hold; a settle that failed, the hold, saying so and what the charge would have been. */
function lineOf(held: Fee, sent: Sent, charge: Charge, voice: FeeVoice): Fee {
  const unbilled = (why: string) => `not billed (${voice === "decision" ? why : `not sent: ${why}`})`;
  if (charge.kind === "unsent") return { ...held, usd: 0, basis: unbilled(charge.why) };
  if (charge.kind === "billed" && "billed" in sent && !sent.billed) {
    const usd = Math.min(charge.usd, held.usd);
    return usd === 0 ? { ...held, usd, basis: `not billed (${sent.why ?? "its provider does not bill this answer"})` } : { ...held, usd };
  }
  // A cost marked pastHold (an unpriced request's, held at $0: unpricedCost) is on its line at what the cap settled it at,
  // above the hold, as settledUsd settles it; every other at most the hold.
  if (charge.kind === "billed") return { ...held, usd: "billed" in sent && sent.cost?.pastHold ? charge.usd : Math.min(charge.usd, held.usd), basis: charge.basis ?? held.basis };
  const stands = `${held.basis}; its settle failed, so the hold stands`;
  if (voice === "decision") {
    const would = "unbilled" in sent ? { usd: 0, basis: unbilled(sent.unbilled) } : (sent.cost ?? held);
    return { ...held, basis: `${stands}, not $${would.usd} (${would.basis})` };
  }
  if ("unbilled" in sent) return { ...held, basis: `${stands}, not $0 (not sent: ${sent.unbilled})` };
  return sent.billed && sent.cost ? { ...held, basis: `${stands} (${sent.cost.basis})` } : held;
}
