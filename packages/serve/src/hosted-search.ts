// pi's native web_search: ONE standalone request to the run's own model provider with its hosted search tool, as
// Claude's CLI runs its WebSearch. The request is one user turn carrying the query and a short instruction to answer
// with sources, on the run's model and key, sent through the run's models (the session's port under a side key labelled
// web_search, booked on the run's ledger), with the provider's hosted tool added to the body (pi-ai's onPayload) and nothing else:
// Anthropic's `web_search_20250305` with at most 5 searches, or OpenAI's Responses `web_search`. pi-ai keeps none of the
// provider's search blocks, so the results and their citations are read from the provider's own
// events (onProviderStreamEvent). Nothing of it enters the run's conversation but the tool's answer, so nothing needs
// replaying. A `pause_turn` (Anthropic pausing a long search turn) answers what it has; nothing is retried. A provider's
// answer that the run's key is out of quota (QUOTA) or rate-limited (RATE) is said to the run's breaker (web-search.ts):
// no more searches in that run, or none until the provider's wait has passed.
//
// Its price and search fee are the session proxy's to book: the pi runner's policy (runner/adapters/pi.ts) holds its input at its
// context plus HOSTED_SEARCH_ALLOWANCE_TOKENS and its fee at the searches the body allows.
import type { AssistantMessage, Context, Models } from "@earendil-works/pi-ai";
import type { Hit, Limit, Search, Searched } from "@parcha/agentrun-web";
import { ANSWER_MAX, clip, snippetOf, TITLE_CAP } from "@parcha/agentrun-web/server";

export const HOSTED_MAX_USES = 5;
/** One search's results billed as input: about 25,000 tokens, a working estimate. */
export const SEARCH_INPUT_TOKENS = 25_000;
/** What the request may read into its input beyond its context, for the run's cap: each of its searches' results. */
export const HOSTED_SEARCH_ALLOWANCE_TOKENS = HOSTED_MAX_USES * SEARCH_INPUT_TOKENS;
export const ANTHROPIC_SEARCH_TOOL = Object.freeze({ type: "web_search_20250305", name: "web_search", max_uses: HOSTED_MAX_USES });
/** OpenAI's hosted search, as Codex's own live search asks for it: one shape whether the run's models send it or a CLI
 *  harness's session proxy does, which admits that shape alone (run-adapters-codex's policy, LIVE_SEARCH). */
export const OPENAI_SEARCH_TOOL = Object.freeze({ type: "web_search", external_web_access: true });
/** OpenAI's hosted search has no per-tool limit: the Responses API's `max_tool_calls` caps the built-in tool calls of the
 *  request at the HOSTED_MAX_USES its fee is reserved for, as Anthropic's tool's `max_uses` does. */
export const OPENAI_SEARCH_LIMIT = Object.freeze({ max_tool_calls: HOSTED_MAX_USES });
const ANSWER_TOKENS = 2_048;
/** As Exa's and Parallel's searches stop. */
const TIMEOUT_MS = 60_000;
/** A provider's answer that the run's key is out of quota, by the status or the error code it names: a 402, Anthropic's
 *  billing_error, OpenAI's insufficient_quota (which OpenAI answers as a 429, so it is read first). */
const QUOTA = /(?<![\w.])402(?![\w.])|\b(?:billing_error|insufficient_quota)\b/;
/** A provider's answer that the run's key is rate-limited: a 429, Anthropic's rate_limit_error, OpenAI's
 *  rate_limit_exceeded, Anthropic's hosted search's own too_many_requests. Never its other failures (an overload, a 5xx),
 *  which pass. */
const RATE = /(?<![\w.])429(?![\w.])|\b(?:rate_limit_error|rate_limit_exceeded|too_many_requests)\b/;
/** The limit `said` names, with the Retry-After `error` carries when the provider's client kept its headers (none: the
 *  breaker's 60 s). */
function limitOf(said: string, error?: unknown): Limit | undefined {
  if (QUOTA.test(said)) return { kind: "quota" };
  if (!RATE.test(said)) return undefined;
  const headers = (error as { headers?: unknown } | undefined)?.headers;
  const header = headers instanceof Headers ? headers.get("retry-after") : headers && typeof headers === "object" ? (headers as Record<string, unknown>)["retry-after"] : undefined;
  return { kind: "rate", ...(typeof header === "string" && header ? { retryAfter: header } : {}) };
}

/** What a hosted search asks: the run's models a search request goes through (on the runner, the session's port: its
 *  proxy, policy, key, price and cap), handed to each search by its run, never kept per process. */
export type SearchModels = Pick<Models, "getModel" | "completeSimple">;

type Event = { type?: string; index?: number; content_block?: Record<string, unknown>; delta?: Record<string, unknown>; usage?: Record<string, unknown>; item?: Record<string, unknown>; response?: Record<string, unknown> };
const list = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter((item) => typeof item === "object" && item !== null) : []);
const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** What a provider's events say of the search: its results by URL, first seen first, and how many searches it ran. */
function reader(anthropic: boolean) {
  const hits = new Map<string, { title?: string; snippet?: string; published?: string }>();
  const add = (url: unknown, found: { title?: string; snippet?: string; published?: string }) => {
    if (typeof url !== "string" || !URL.canParse(url)) return;
    const hit = hits.get(url) ?? {};
    hits.set(url, { ...found, ...Object.fromEntries(Object.entries(hit).filter(([, value]) => value)) });
  };
  let failed: string | undefined;
  // Every search's error code, kept whether or not another search found results: a later search rate-limited after an
  // early one's hits still says the run's key is limited.
  const codes: string[] = [];
  const anthropicEvent = (event: Event) => {
    const block = event.content_block;
    if (event.type === "content_block_start" && block?.type === "web_search_tool_result") {
      if (!Array.isArray(block.content)) {
        const code = text((block.content as { error_code?: unknown } | undefined)?.error_code);
        if (code) codes.push(code);
        failed = code ?? "the search failed";
      }
      for (const result of list(block.content)) if (result.type === "web_search_result") add(result.url, { title: text(result.title), published: text(result.page_age) });
    }
    const citation = event.delta?.type === "citations_delta" ? (event.delta.citation as Record<string, unknown> | undefined) : undefined;
    if (citation) add(citation.url, { title: text(citation.title), snippet: text(citation.cited_text) });
  };
  const openaiEvent = (event: Event) => {
    const item = event.item;
    if (event.type === "response.output_item.done" && item?.type === "web_search_call") {
      for (const source of list((item.action as { sources?: unknown } | undefined)?.sources)) add(source.url, {});
    }
    if (event.type === "response.output_item.done" && item?.type === "message") {
      for (const part of list(item.content)) {
        const said = text(part.text) ?? "";
        for (const note of list(part.annotations)) {
          if (note.type !== "url_citation") continue;
          // The sentence the citation follows: OpenAI marks the cited source after the claim it supports.
          const before = said.slice(0, typeof note.start_index === "number" ? note.start_index : 0).trimEnd();
          add(note.url, { title: text(note.title), snippet: before.slice(Math.max(before.lastIndexOf(". "), before.lastIndexOf("\n")) + 1).trim() });
        }
      }
    }
  };
  return {
    event: (event: unknown) => (anthropic ? anthropicEvent : openaiEvent)((event ?? {}) as Event),
    failed: () => (hits.size ? undefined : failed),
    codes: (): readonly string[] => codes,
    hits: (): Hit[] => [...hits].map(([url, hit]) => ({ url, title: clip(hit.title ?? "", TITLE_CAP), snippet: snippetOf(hit.snippet ?? ""), ...(hit.published ? { published: hit.published } : {}) })),
  };
}

/** `query` searched by `ref`'s provider (`provider/model-id`, the model the server resolved web_search on) through the
 *  run's models (`models`: its own, handed by the run; none, no model to search on), at most `n` results: a Search. */
export async function hostedSearch(query: string, n: number, ref: string | undefined, signal: AbortSignal | undefined, models: SearchModels | undefined): Promise<Search> {
  return (await hostedSearched(query, n, ref, signal, models)).answer;
}

/** hostedSearch, and the limit the provider answered for the run's key, if any (QUOTA, RATE). A search that `signal`
 *  ended is typed by its reason: the call's deadline running out (a TimeoutError) is TIMEOUT, any other end STOPPED. */
export async function hostedSearched(query: string, n: number, ref: string | undefined, signal: AbortSignal | undefined, models: SearchModels | undefined): Promise<Searched> {
  const failed = (error: string, said = "", thrown?: unknown): Searched => {
    const limit = limitOf(said, thrown);
    return { answer: { error }, ...(limit ? { limit } : {}) };
  };
  const ended = (): Searched => {
    const timedOut = (signal?.reason as Error | undefined)?.name === "TimeoutError";
    const message = timedOut ? "the provider's search did not answer before the search's time ran out" : "the search was stopped";
    return { answer: { error: message }, failure: { class: "infra", code: timedOut ? "TIMEOUT" : "STOPPED", message } };
  };
  const slash = ref?.indexOf("/") ?? -1;
  const provider = ref && slash > 0 ? ref.slice(0, slash) : undefined;
  const id = ref && slash > 0 ? ref.slice(slash + 1) : undefined;
  // The name as written, else Anthropic's own id for it (dots as dashes, as claude-agent prepares a dotted name:
  // provider.ts anthropicModelId), the one the run's models hold.
  const model = models && provider && id ? (models.getModel(provider, id) ?? (provider === "anthropic" ? models.getModel(provider, id.replaceAll(".", "-")) : undefined)) : undefined;
  if (!models || !model) return failed(`web_search has no model to search on in this run${ref ? ` (${ref})` : ""}`);
  const anthropic = model.api === "anthropic-messages";
  if (!anthropic && model.api !== "openai-responses") return failed(`web_search: ${ref} has no hosted web search here`);
  const read = reader(anthropic);
  const context: Context = { messages: [{ role: "user", content: [{ type: "text", text: `Search the web for: ${query}\n\nAnswer briefly from what the search finds, and name each source by its URL.` }], timestamp: Date.now() }] };
  let answer: AssistantMessage;
  try {
    answer = await models.completeSimple(model, context, {
      maxTokens: ANSWER_TOKENS,
      maxRetries: 0,
      timeoutMs: TIMEOUT_MS,
      ...(signal ? { signal } : {}),
      // The hosted tool, exactly, and no other: the context offers none of its own.
      onPayload: (payload) => {
        const body = payload as Record<string, unknown>;
        return anthropic ? { ...body, tools: [ANTHROPIC_SEARCH_TOOL] } : { ...body, ...OPENAI_SEARCH_LIMIT, tools: [OPENAI_SEARCH_TOOL], include: [...(Array.isArray(body.include) ? body.include : []), "web_search_call.action.sources"] };
      },
      onProviderStreamEvent: (event) => read.event(event),
    });
  } catch (error) {
    if (signal?.aborted) return ended();
    const said = String((error as Error)?.message ?? error);
    return failed(`the provider's search failed: ${said.slice(0, 300)}`, `${(error as { status?: unknown })?.status ?? ""} ${said}`, error);
  }
  if (answer.stopReason === "aborted") return ended();
  if (answer.stopReason === "error") return failed(`the provider's search failed: ${(answer.errorMessage ?? "no detail").slice(0, 300)}`, answer.errorMessage);
  const refused = read.failed();
  if (refused) return failed(`the provider's search failed: ${refused}`, refused);
  const said = answer.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
  // Results found, and a later search of the same request failing all the same (too_many_requests after hits): the run
  // gets the results, and the breaker the limit its codes name (no Retry-After reaches here: 60 s).
  const limit = limitOf(read.codes().join(" "));
  return { answer: { provider: "native", objective: query, queries: [query], results: read.hits().slice(0, n), ...(said ? { text: clip(said, ANSWER_MAX) } : {}) }, ...(limit ? { limit } : {}) };
}
