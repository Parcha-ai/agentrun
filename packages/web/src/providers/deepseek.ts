// DeepSeek on the run's key (https://api-docs.deepseek.com/guides/search): /v1/tools/search for web_search,
// /v1/tools/fetch for web_fetch, each one paid request (fees.ts deepseekFeeOf) through the run's Pay, as a bearer. A 401
// refuses the key for the run; a 403 does not, since a fetch answers one for a URL its policy denies.
import { deepseekBilledOf, deepseekChargeOf, deepseekFeeOf, type Pay } from "../fees.js";
import { clip, markdownRead, type Read, TITLE_CAP } from "../page.js";
import { failed, failure, type Hit, type Searched, searchArgs, searchFailed, snippetOf } from "../search.js";
import { defineProvider, type ProviderRun } from "../provider.js";
import { type Keyed, keyedCall, keyedClient, type KeyedFailed, keyedOn } from "./keyed.js";

export const DEEPSEEK_API_URL = "https://api.deepseek.com";
/** The variable its key is read from: not DEEPSEEK_API_KEY, the model key. */
export const DEEPSEEK_SEARCH_KEY_ENV = "DEEPSEEK_SEARCH_API_KEY";
/** The bound on one request: a search takes about a second, a fetch up to tens. */
export const DEEPSEEK_MS = 45_000;
const SEARCH_PATH = "/v1/tools/search";
const FETCH_PATH = "/v1/tools/fetch";

/** DeepSeek on `apiKey`, each request paid through `pay`. */
export const deepseekClient = (apiKey: string, send: typeof fetch = fetch, pay?: Pay, base: string = DEEPSEEK_API_URL): Keyed =>
  keyedClient({ who: "DeepSeek", base, headers: { authorization: `Bearer ${apiKey}` }, feeOf: deepseekFeeOf, chargeOf: deepseekChargeOf, billedOf: deepseekBilledOf, timeoutMs: DEEPSEEK_MS, refuseOn: [401] }, send, pay);

/** `{objective, queries?, n?, after?}` (searchArgs) searched through `client` (null: the run holds no key): the first
 *  keyword query, `after` as the operator DeepSeek reads, and the objective as the question behind it. */
export async function deepseekSearched(args: Record<string, unknown>, client: Keyed | null, signal?: AbortSignal): Promise<Searched> {
  const { objective, queries, n, after } = searchArgs(args);
  if (!objective) return { answer: { error: "web_search needs an objective" } };
  const query = queries[0] ?? objective;
  const body = { query: after ? `${query} after:${after}` : query, count: n, ori_question: objective };
  const got = await keyedCall(client, "DeepSeek", DEEPSEEK_SEARCH_KEY_ENV, "search", SEARCH_PATH, body, signal);
  if ("error" in got) return searchFailed(got);
  const { results } = got.json;
  if (!Array.isArray(results)) return searchFailed(failed("error", "UNREADABLE", "DeepSeek's search answered no results this server reads"));
  const seen = new Set<string>();
  const hits = results.flatMap((row: { url?: unknown; title?: unknown; date?: unknown; summary?: unknown; snippet?: unknown } | null): Hit[] => {
    if (typeof row?.url !== "string") return [];
    // DeepSeek ends each URL with a passage number (`#1`, `#overview#1`), no part of the page's address.
    const url = row.url.replace(/#\d+$/, "");
    if (!URL.canParse(url) || seen.has(url)) return [];
    seen.add(url);
    const text = [row.summary, row.snippet].find((one): one is string => typeof one === "string" && one.trim() !== "") ?? "";
    return [{ url, title: typeof row.title === "string" ? clip(row.title, TITLE_CAP) : "", snippet: snippetOf(text), ...(typeof row.date === "string" ? { published: row.date } : {}) }];
  });
  return { answer: { provider: "deepseek", objective, queries, results: hits.slice(0, n) } };
}

/** The page at `url` read through `client`'s fetch, as markdown, or why there is none. DeepSeek answers 404 for any page
 *  it could not read, blocked or missing alike, so it is never said to be the page's own status. */
export async function deepseekRead(url: string, client: Keyed | null, signal?: AbortSignal): Promise<Read | KeyedFailed> {
  const got = await keyedCall(client, "DeepSeek", DEEPSEEK_SEARCH_KEY_ENV, "fetch", FETCH_PATH, { url }, signal);
  if ("error" in got) {
    if (got.failure?.code === "HTTP_404") return failed("error", "PAGE_UNREAD", "DeepSeek could not read the page");
    if (got.failure?.code === "HTTP_403") return failed("error", "URL_DENIED", "DeepSeek's policy does not let it read this URL");
    return got;
  }
  const { title, content } = got.json;
  if (typeof content !== "string" || content.trim() === "") return failed("not_text", "NO_TEXT", "DeepSeek's fetch answered no page text");
  return markdownRead(url, typeof title === "string" ? title : "", content, true);
}

/** DeepSeek on the run's key, both tools on one client. With no key, each request answers so, unsent. */
export const deepseek = defineProvider(
  { id: "deepseek", label: "DeepSeek", key: { env: DEEPSEEK_SEARCH_KEY_ENV }, ops: ["search", "fetch"], fetch: { miss: { log: "web_fetch_provider_failed", when: "failed" } } },
  ({ key, send, pay, endpoint }): ProviderRun => {
    const client = key === undefined ? null : deepseekClient(key, send ?? fetch, pay, endpoint ?? DEEPSEEK_API_URL);
    return {
      search: ({ ask, deadline, fees }) => deepseekSearched(ask, keyedOn(client, fees), deadline),
      read: (url, { signal, fees }) => deepseekRead(url as string, keyedOn(client, fees), signal),
      unready: () => (!client ? failure("refused", "NO_KEY", "not tried: this run holds no DeepSeek search key") : client.live() ? undefined : failure("refused", "KEY_REFUSED", "not tried: refused earlier in this run")),
    };
  },
);
