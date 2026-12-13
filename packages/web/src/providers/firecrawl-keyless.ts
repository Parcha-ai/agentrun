// Keyless Firecrawl: search and scrape through Firecrawl's public MCP endpoint under a free daily limit. Refusals are
// read by code, except the spent daily limit, which Firecrawl answers only in plain text. Firecrawl's words are never
// passed on, and a call is never retried.
import { clip, PAGE_MAX_BYTES, type Read } from "../page.js";
import { defineProvider, type ProviderRun, type Reader, readerOf } from "../provider.js";
import { bare, type Failed, failed, type Hit, keyWide, type Limit, type Search, type SearchAsk, searchBreaker, type Searched } from "../search.js";
import { firecrawlHits, firecrawlMerged, firecrawlPageOf, firecrawlQueries, firecrawlScrapeOptions, firecrawlTbsAfter } from "./firecrawl.js";
import { KEYED_MAX_BYTES, thrownFailure } from "./keyed.js";
import { type Bounded, callTool, MAX_BYTES, RATE_LIMITED, textBlocks, type Words } from "./mcp.js";

export const FIRECRAWL_MCP_URL = "https://mcp.firecrawl.dev/v2/mcp";
export const FIRECRAWL_SEARCH_TOOL = "firecrawl_search";
export const FIRECRAWL_SCRAPE_TOOL = "firecrawl_scrape";
/** The most one call to Firecrawl takes: half a search's deadline (SEARCH_MS). */
export const FIRECRAWL_MS = 30_000;
/** Firecrawl's keyless refusal codes. KEY_QUOTA_CODES are the host's whole allowance and hold both tools;
 *  KEYLESS_TOOL_NOT_AVAILABLE holds one tool. */
const QUOTA_CODES: ReadonlySet<string> = new Set(["KEYLESS_QUOTA_EXHAUSTED", "KEYLESS_ACCESS_NOT_AVAILABLE", "KEYLESS_TOOL_NOT_AVAILABLE"]);
const KEY_QUOTA_CODES: ReadonlySet<string> = new Set(["KEYLESS_QUOTA_EXHAUSTED", "KEYLESS_ACCESS_NOT_AVAILABLE"]);
const RATE_CODES: ReadonlySet<string> = new Set(["KEYLESS_LIMIT_REACHED"]);
/** Firecrawl's spent-daily-limit answer, which carries no code. */
const DAILY_LIMIT = /daily limit without an account was reached/i;

/** A spent daily limit as a quota until the next 00:00 UTC, since Firecrawl names no reset. */
function dailyLimitAt(nowMs: number): Limit {
  const day = new Date(nowMs);
  return { kind: "quota", retryAfter: new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1)).toUTCString() };
}

/** A call Firecrawl refused or failed, in our words, and the limit it met, if any. */
export type FirecrawlFailed = { error: string; limit?: Limit };
type Typed = Failed;

/** Options for a keyless Firecrawl call: endpoint, fetch, bounds, rate-limit words and clock. */
export type FirecrawlOptions = { endpoint?: string; send?: typeof fetch; signal?: AbortSignal; timeoutMs?: number; words?: Words; now?: () => number };

function payloadOf(result: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (isObject(result?.structuredContent) && typeof result.structuredContent.code === "string") return result.structuredContent;
  try {
    const parsed: unknown = JSON.parse(textBlocks(result));
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** The limit a refusal's code names, with its wait; undefined for any other code. */
export function firecrawlLimitOf(payload: Record<string, unknown> | undefined): Limit | undefined {
  const code = payload?.code;
  if (typeof code !== "string") return undefined;
  if (QUOTA_CODES.has(code)) return { kind: "quota" };
  if (!RATE_CODES.has(code)) return undefined;
  const seconds = payload!.retry_after_seconds;
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) return { kind: "rate", retryAfter: seconds };
  return { kind: "rate" };
}

function limitWords(limit: Limit, what: "search" | "fetch", words: Words = {}): string {
  if (limit.kind === "rate") return words.rateLimited ?? RATE_LIMITED;
  if (limit.retryAfter !== undefined) return `Keyless Firecrawl will not serve this server's ${what}es now (its free daily limit is spent): it is not asked again before 00:00 UTC`;
  return `Keyless Firecrawl will not serve this server's ${what}es now (its free limit is spent, or keyless use is not open to it): it is not asked again in this run`;
}

function readCalled<T>(called: Bounded, what: "search" | "fetch", read: (json: Record<string, unknown>) => T | Typed, words: Words | undefined, now: () => number): T | Typed {
  const spent = (said: string): Typed | undefined => {
    if (!DAILY_LIMIT.test(said)) return undefined;
    const limit = dailyLimitAt(now());
    return keyWide(failed("quota", "DAILY_LIMIT", limitWords(limit, what, words), limit));
  };
  if ("status" in called) {
    if (called.status === 429) {
      const limit: Limit = { kind: "rate", ...(called.retryAfterS === undefined ? {} : { retryAfter: called.retryAfterS }) };
      return failed("rate", "HTTP_429", limitWords(limit, what, words), limit);
    }
    return failed("infra", `HTTP_${called.status}`, `Firecrawl's MCP endpoint answered ${called.status} to ${called.step === "initialize" ? "initialize" : `the ${what}`}`);
  }
  if ("over" in called) return failed("error", "TOO_LARGE", `Firecrawl's ${what} answered more than ${called.over / MAX_BYTES} MiB: not read`);
  if ("error" in called) return (called.rpc ? spent(called.error) : undefined) ?? (called.rpc ? failed("error", "RPC_ERROR", `Firecrawl's ${what} failed: its MCP endpoint answered an error`) : failed("infra", "NO_INITIALIZE", "Firecrawl's MCP endpoint did not answer initialize"));
  const { result } = called;
  if (result?.isError === true) {
    const payload = payloadOf(result);
    const code = typeof payload?.code === "string" ? clip(payload.code, 60) : undefined;
    const limit = firecrawlLimitOf(payload);
    if (limit) {
      const said = failed(limit.kind, code!, limitWords(limit, what, words), limit);
      return KEY_QUOTA_CODES.has(code!) ? keyWide(said) : said;
    }
    const daily = payload ? undefined : spent(textBlocks(result));
    if (daily) return daily;
    return failed("error", code ?? "FAILED", code ? `Firecrawl's ${what} failed (${code})` : `Firecrawl's ${what} failed`);
  }
  try {
    const parsed: unknown = JSON.parse(textBlocks(result));
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return read(parsed as Record<string, unknown>);
  } catch {}
  return failed("error", "UNREADABLE", `Firecrawl's ${what} answered no result this server reads`);
}

async function firecrawlCall<T>(name: string, args: Record<string, unknown>, what: "search" | "fetch", maxBytes: number, read: (json: Record<string, unknown>) => T | Typed, { endpoint = FIRECRAWL_MCP_URL, send = fetch, signal, timeoutMs = FIRECRAWL_MS, words, now = Date.now }: FirecrawlOptions): Promise<T | Typed> {
  const own = AbortSignal.timeout(timeoutMs);
  const deadline = AbortSignal.any([own, ...(signal ? [signal] : [])]);
  try {
    return readCalled(await callTool(endpoint, send, deadline, name, args, maxBytes), what, read, words, now);
  } catch (error) {
    if (own.aborted) return failed("infra", "TIMEOUT", `Firecrawl's ${what} did not answer within ${timeoutMs / 1000} s`);
    return thrownFailure(error, { who: "Firecrawl", what, signal, timeout: `Firecrawl's ${what} did not answer before the ${what}'s time ran out`, timeoutCode: "DEADLINE", stopped: `the ${what} was stopped`, failedWith: (said) => `Firecrawl's ${what} failed: ${said}` });
  }
}

/** `ask` searched as keyed Firecrawl searches it: one call per query, at once, merged. Each sends the objective, which
 *  the keyless tool requires, and the ask's after as the tool's time filter (firecrawlTbsAfter) where it has one. */
async function searchTyped(ask: SearchAsk, options: FirecrawlOptions): Promise<Searched> {
  const { queries, limit } = firecrawlQueries(ask);
  const each = await Promise.all(queries.map((query) =>
    firecrawlCall<Hit[]>(FIRECRAWL_SEARCH_TOOL, { query, limit, objective: ask.objective, ...(ask.after ? { tbs: firecrawlTbsAfter(ask.after) } : {}), scrapeOptions: firecrawlScrapeOptions() }, "search", KEYED_MAX_BYTES, (json) => firecrawlHits(json.data) ?? failed("error", "UNREADABLE", "Firecrawl's search answered no results this server reads"), options),
  ));
  return firecrawlMerged("firecrawl-keyless", ask, each);
}

/** `query` searched on keyless Firecrawl, at most `n` results. */
export async function firecrawlSearch(query: string, n: number, options: FirecrawlOptions = {}): Promise<Search | FirecrawlFailed> {
  const { answer, limit } = await searchTyped({ objective: query, queries: [query], n }, options);
  return "error" in answer ? { error: answer.error, ...(limit ? { limit } : {}) } : answer;
}

/** The page at `url` as markdown. Firecrawl names no cut, so the text is taken as the whole page; a non-2xx page is
 *  no read, so the caller fetches directly. */
function scrapeTyped(url: string, options: FirecrawlOptions): Promise<Read | Typed> {
  return firecrawlCall<Read>(FIRECRAWL_SCRAPE_TOOL, { url, formats: ["markdown"] }, "fetch", PAGE_MAX_BYTES, (json) => firecrawlPageOf(url, json), options);
}

/** The page at `url` scraped by keyless Firecrawl, or why there is none. */
export async function firecrawlScrape(url: string, options: FirecrawlOptions = {}): Promise<Read | FirecrawlFailed> {
  return bare(await scrapeTyped(url, options));
}

/** Keyless Firecrawl's scrape as one run's web_fetch reader, behind its own breaker. */
export function firecrawlFetch(options: Omit<FirecrawlOptions, "signal" | "now"> = {}, now: () => number = Date.now): Reader {
  return readerOf({ read: (url, { signal }) => scrapeTyped(url as string, { ...options, now, ...(signal ? { signal } : {}) }) }, searchBreaker(now));
}

/** Keyless Firecrawl, search and fetch. */
export const firecrawlKeyless = defineProvider(
  { id: "firecrawl-keyless", label: "Firecrawl", keyless: true, ops: ["search", "fetch"], fetch: { miss: { log: "web_fetch_firecrawl_failed", when: "ends" } } },
  ({ endpoint, send, words, now, bounds }): ProviderRun => {
    const options: Omit<FirecrawlOptions, "signal"> = { ...(endpoint ? { endpoint } : {}), ...(send ? { send } : {}), ...(words ? { words } : {}), now };
    return {
      async search({ ask, deadline, bounds: called }) {
        const firecrawlMs = called?.firecrawlMs ?? bounds?.firecrawlMs;
        // The limit is for the breaker; the words for it are the model's, so the breaker passes them on (worded).
        const searched = await searchTyped(ask, { ...options, signal: deadline, ...(firecrawlMs === undefined ? {} : { timeoutMs: firecrawlMs }) });
        const limitSaid = searched.limit && (searched.failure?.class === "rate" || searched.failure?.class === "quota");
        return limitSaid ? { ...searched, worded: true } : searched;
      },
      read: (url, { signal }) => scrapeTyped(url as string, { ...options, ...(signal ? { signal } : {}) }),
    };
  },
);
