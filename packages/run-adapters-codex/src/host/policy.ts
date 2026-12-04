// What the Codex CLI's model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host),
// written for AgentRun. The routes are the ones the pinned CLI (0.164.0) calls, recorded behind a loopback proxy:
//  - `GET /`, a probe it sends without a key as it starts, answered here (never forwarded, never booked);
//  - `POST /v1/responses`, a paid request, streamed.
// The CLI sends the session's key as a bearer token; the provider's credential is added by the proxy. Of the CLI's own
// headers only `accept` is forwarded: its session, thread, window and request ids, its beta features and its originator
// stay here.
//
// A refusal says what kind of thing it refused, never a value from the request (the proxy reports it to the client).
// A body may carry only the keys the pinned CLI sends; `client_metadata` (its installation and session ids) is dropped,
// `store` is always false, `include` may ask only for the encrypted reasoning the CLI replays, `text` only for an output
// format (plain text, or the JSON schema a node's output schema becomes) and a verbosity, and the model is the session's.
// An input never ends on the model's own items: those of an answer a cut stream left in Codex's history are dropped
// (`withoutCutAnswer`).
// `max_output_tokens` is clamped. No tool the provider runs on its own passes: web search, which the CLI
// adds whatever its config says, is dropped, and any other provider-hosted tool is refused. A session with Codex's own web
// search on (`webSearch: "live"`) is the one exception: the live search tool the pinned CLI sends then passes, exactly as
// recorded (any other web search tool is refused), while the host's web_search setting allows it at that request
// (`searchAllowed`, read per request: a deny or ask set mid-run drops it from the next one), and each search the provider
// ran is booked at its per-call price (`withWebSearches`). A function or custom tool
// that is not one of the session's names is dropped, so the model is offered exactly the host's tools (a run's remote MCP
// tools among them: host tools like any other); an MCP server's namespace of Codex's own (`mcp__<server>`) never passes.
// A code-mode model's request carries Codex's own `exec` and `wait` in an `additional_tools` item; those pass, and nothing else in
// the item does (the sub-agent and user-input tools it also lists are dropped), so the model is offered exactly the
// host's tools, called from `exec` as nested ones.
//
// Usage is read from the stream's `response.completed` (or `response.incomplete`, a paid response cut at its output
// limit), each `data:` line parsed as JSON on its own, never matched as text. OpenAI counts cached and cache-write tokens
// inside `input_tokens`; they are booked apart (as pi-ai books them), and reasoning tokens inside `output_tokens`. The
// searches a response ran are read from the same event, its `tool_usage.web_search.num_requests`.
//
// A request's input bound is its bytes less the escapes in the text it carries (the kernel's `responsesInputOverhead`),
// or the kernel's local o200k_base count with its margin when that is lower (`responsesLocalInputTokens`), on every
// route: nothing is asked of OpenAI before a request. A later request of the session that only appends items to the last
// one it billed is bounded by that bill and the bytes it appends, when that is lower (`responsesInputAfter`).
import type { IncomingHttpHeaders } from "node:http";
import { CONTENT_FILTERED, PLAN_LIMIT_CODE, PLAN_LIMIT_WORDS } from "@parcha/agentrun-kernel";
import { lastObjectOf, NATIVE_SEARCH_USD, o200kLoad, o200kModel, ProxyRefusal, responsesCachedAfter, responsesInputOverhead, responsesInputAfter, responsesLocalInputTokens, type ModelProxyOptions, type ProviderPolicy, type ProxyRequestContext, type ProxyRoute, type ProxyUsage, type ReasoningSeen } from "@parcha/agentrun-kernel/host";

export const CODEX_RESPONSES_ROUTES: readonly ProxyRoute[] = Object.freeze([
  { method: "GET", path: "/", local: 404 },
  { method: "POST", path: "/v1/responses", headers: ["accept"] },
]);

/** The keys a Responses request from the pinned CLI may carry; `client_metadata` is dropped, anything else refused. */
const BODY_KEYS = new Set(["model", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "store", "stream", "include", "prompt_cache_key", "max_output_tokens", "text"]);
/** What `text` may say: the output's format (plain text, or the JSON schema a node's output schema becomes) and its
 *  verbosity. */
const TEXT_KEYS = new Set(["format", "verbosity"]);
const VERBOSITY = new Set(["low", "medium", "high"]);
const SCHEMA_FORMAT_KEYS = new Set(["type", "name", "schema", "strict"]);
const DROPPED_KEYS = new Set(["client_metadata"]);
/** What `include` may ask for: the encrypted reasoning the CLI sends back on its next request (`store` is false). */
const INCLUDE = new Set(["reasoning.encrypted_content"]);
/** What the host's own side request (ProxyRequestContext.host) may carry beside: a native search's limit on its hosted
 *  calls (`max_tool_calls`, which only narrows it) and the sources its results cite. */
const SIDE_KEYS = new Set(["max_tool_calls"]);
const SIDE_INCLUDE = new Set(["web_search_call.action.sources"]);
/** Provider-hosted tools the CLI adds to every request whatever its config says: dropped, never offered. */
const DROPPED_TOOLS = new Set(["web_search", "web_search_preview"]);
/** The web search tool the pinned CLI sends with `web_search = "live"` through the session's provider, recorded
 *  (test/fixtures/responses-request-web-search-live.json): its keys and their values, and nothing else. */
const LIVE_SEARCH: Readonly<Record<string, unknown>> = Object.freeze({ type: "web_search", external_web_access: true });
const isLiveSearch = (tool: Record<string, unknown>) => Object.keys(tool).length === Object.keys(LIVE_SEARCH).length && Object.entries(LIVE_SEARCH).every(([key, value]) => tool[key] === value);

/**
 * OpenAI's price of one web search call by model: "Web search (all models)", $10.00 / 1k calls, with its search content
 * tokens billed at the model's rates in the response's own usage (https://developers.openai.com/api/docs/pricing, Tools).
 * The GPT-6 family (gpt-6-luna, gpt-6.1-sol, gpt-6.1-terra, ...) is among "all models", as GPT-5 is.
 * gpt-4o-mini and gpt-4.1-mini bill each call's search content as a fixed block of 8,000 input tokens instead, so they are
 * not listed: their searches, like any model's not listed here (a gateway's own id, say), are an unknown cost, never $0.
 */
const WEB_SEARCH_USD: readonly (readonly [RegExp, number])[] = [
  [/^(?:gpt-6|gpt-5|o3|o4-mini)(?:[-.][a-z0-9.-]+)?$/, NATIVE_SEARCH_USD],
  [/^gpt-4(?:o|\.1)(?:-\d{4}-\d{2}-\d{2})?$/, NATIVE_SEARCH_USD],
];

/** The price of one web search call on `model`, or undefined when it is not known. */
export function webSearchUsd(model: string): number | undefined {
  return WEB_SEARCH_USD.find(([pattern]) => pattern.test(model))?.[1];
}

/** A response's usage, with the web searches it ran when the session's web search is on (null: the response did not say). */
export interface CodexUsage extends ProxyUsage {
  webSearches?: number | null;
}

/** `price` with each web search a response ran added at its model's per-call price. Unknown (null) when the tokens' price
 *  is, when the response did not say how many searches it ran, or when the model's search price is not known; a response
 *  that ran none costs what its tokens do. */
export function withWebSearches(price: NonNullable<ModelProxyOptions["price"]>): NonNullable<ModelProxyOptions["price"]> {
  return (model, usage) => {
    const tokens = price(model, usage);
    const searches = (usage as CodexUsage).webSearches;
    if (searches === 0 || tokens === null) return tokens;
    const each = webSearchUsd(model);
    return typeof searches === "number" && each !== undefined ? tokens + searches * each : null;
  };
}

export interface CodexPolicyOptions {
  /** The session's model: the body's model is set to it. */
  model: string;
  /** The session's own tool names: every other tool definition is dropped. */
  tools: readonly string[];
  /** The most output tokens one request may ask for. Default 32 000. */
  maxOutputTokens?: number;
  /** Codex's own web search, live: the live search tool the pinned CLI sends passes, and a `tool_choice` naming it. Each
   *  response's usage then carries the searches it ran (`webSearches`), which `withWebSearches` prices. Default off. */
  webSearch?: "live";
  /** With `webSearch`: whether the host lets the session search now (its web_search setting, SessionIO.permission), asked
   *  before each request that offers the live search. The provider runs a search inside the request, where no gate sees
   *  it, so a request sent while this is false (or throws) offers no search, as a session without one sends it; a
   *  `tool_choice` naming the search is then refused. Absent: the live search is offered whenever `webSearch` is on. */
  searchAllowed?: () => Promise<boolean>;
  /** Told, before Codex has the piece of an answer, what the answer carries: `response()` when an answer starts, and
   *  `exec(callId, input)` for each code-mode `exec` call it holds, with its script. The session ties a script's nested
   *  calls to the `exec` of the latest answer, which is known here before Codex can run anything of it. */
  announce?: { response(): void; exec(callId: string, input?: string): void; failed(): void; end(): void };
  /** The route is a person's ChatGPT plan (its access token the credential), whose Responses API keeps rules of its own:
   *  no `max_output_tokens` is sent (none is clamped or added: the proxy limits no output and counts no input on it), the
   *  keys it does not take are dropped (PLAN_DROPPED_KEYS), a system-role message is refused in words, each request names
   *  its originator (`agentrun`), and its usage is booked as the plan's (`billing: "plan"`). */
  plan?: boolean;
}

/** What a ChatGPT plan's Responses API does not take: dropped from a request on it. */
const PLAN_DROPPED_KEYS = new Set(["max_output_tokens", "temperature", "top_p", "metadata", "user", "safety_identifier", "truncation", "background", "prompt_cache_retention"]);

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A list of tool definitions with no provider-hosted tool but the live web search when `search` is on, less any not the
 *  session's own (`allowed`, by name). */
function ownTools(tools: unknown, allowed: ReadonlySet<string>, search = false): unknown[] {
  if (!Array.isArray(tools)) throw new ProxyRefusal(400, "tools is not a list");
  const out: unknown[] = [];
  for (const tool of tools) {
    if (!isPlain(tool)) throw new ProxyRefusal(400, "a tool definition is not an object");
    const type = typeof tool.type === "string" ? tool.type : "";
    const name = typeof tool.name === "string" ? tool.name : "";
    if (search && type === "web_search") {
      if (!isLiveSearch(tool)) throw new ProxyRefusal(403, "a web search tool other than the live one this session offers is not offered to its model");
      out.push(tool);
      continue;
    }
    if (DROPPED_TOOLS.has(type)) continue;
    if (type === "namespace") {
      // A namespace holds the tools of a built-in family: only the session's own ones stay, and an empty one goes. One of
      // an MCP server's (`mcp__<server>`) holds none of the session's: Codex binds no MCP server of its own.
      const kept = ownTools(tool.tools, name.startsWith("mcp__") ? new Set() : allowed);
      if (kept.length) out.push({ ...tool, tools: kept });
      continue;
    }
    if (type !== "function" && type !== "custom") throw new ProxyRefusal(403, "a provider-hosted or unknown kind of tool is not offered to this session's model");
    if (allowed.has(name)) out.push(tool);
  }
  return out;
}

/** The function and custom tools a side request offers, by name (its own client tools). */
const sideToolNames = (tools: unknown): ReadonlySet<string> => new Set(Array.isArray(tools) ? tools.filter((tool) => isPlain(tool) && (tool.type === "function" || tool.type === "custom") && typeof tool.name === "string").map((tool) => (tool as { name: string }).name) : []);

/** `tool_choice` as the provider gets it: a mode, a function of the session's own, or the web search when it is on. */
function toolChoice(choice: unknown, allowed: ReadonlySet<string>, search = false): unknown {
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  if (isPlain(choice) && choice.type === "function" && typeof choice.name === "string" && allowed.has(choice.name)) return choice;
  if (search && isPlain(choice) && choice.type === "web_search" && Object.keys(choice).length === 1) return choice;
  throw new ProxyRefusal(400, "tool_choice names a mode or tool this session does not offer");
}

/** `text` as the provider gets it: only a format (`{ type: "text" }`, or `{ type: "json_schema", name, schema, strict? }`)
 *  and a verbosity. */
function textOptions(text: unknown): Record<string, unknown> {
  const refuse = (): never => { throw new ProxyRefusal(400, "text carries something other than a plain-text or JSON-schema format and a verbosity"); };
  if (!isPlain(text) || !Object.keys(text).every((key) => TEXT_KEYS.has(key))) refuse();
  const { format, verbosity } = text as Record<string, unknown>;
  if (verbosity !== undefined && !(typeof verbosity === "string" && VERBOSITY.has(verbosity))) refuse();
  if (format !== undefined) {
    if (!isPlain(format)) refuse();
    const f = format as Record<string, unknown>;
    if (f.type === "text") {
      if (Object.keys(f).length !== 1) refuse();
    } else if (f.type === "json_schema") {
      if (!Object.keys(f).every((key) => SCHEMA_FORMAT_KEYS.has(key))) refuse();
      if (typeof f.name !== "string" || !isPlain(f.schema) || (f.strict !== undefined && typeof f.strict !== "boolean")) refuse();
    } else refuse();
  }
  return text as Record<string, unknown>;
}

/** A Responses usage object in the proxy's terms, or undefined when it is not one. */
function usageFrom(usage: unknown): ProxyUsage | undefined {
  if (!isPlain(usage)) return undefined;
  const count = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  if (input === undefined || output === undefined) return undefined;
  const details = isPlain(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const cacheRead = count(details.cached_tokens) ?? 0;
  const cacheWrite = count(details.cache_write_tokens) ?? 0;
  // The reasoning tokens of its output, when it says them: what the run has seen its model reason (ProxyUsage.reasoning).
  // Its billed input, input + cacheRead + cacheWrite, is `input_tokens` whole: the cached tokens are part of it.
  const reasoning = isPlain(usage.output_tokens_details) ? count(usage.output_tokens_details.reasoning_tokens) : undefined;
  return { input: Math.max(0, input - cacheRead - cacheWrite), output, cacheRead, cacheWrite, ...(reasoning === undefined ? {} : { reasoning }) };
}

/** The object starting at `text[start]` (a `{`), as JSON text, or undefined when it does not close in `text`. Strings are
 *  skipped whole, so a brace inside one is not counted. */
function objectAt(text: string, start: number): string | undefined {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\"") {
      for (i++; i < text.length && text[i] !== "\""; i++) if (text[i] === "\\") i++;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

const PAID_END = new Set(["response.completed", "response.incomplete"]);

/**
 * The end of the stream's last event when its line was cut at the window's start (a line longer than the window): the
 * text after the last line break, past a closing `data: [DONE]`. A line kept from its start (`data:`) is not one: it was
 * read whole, or it was cut short at the stream's end, and is not read. Undefined when there is none.
 */
function cutEnd(text: string): string | undefined {
  const last = text.split("\n").map((line) => line.trim()).filter((line) => line && line !== "data: [DONE]" && !line.startsWith("event:") && !line.startsWith(":")).at(-1);
  return last === undefined || last.startsWith("data:") ? undefined : last;
}

/**
 * The value of `key` in the response an answer ends with: a stream's `response.completed` (or `response.incomplete`),
 * each `data:` line parsed on its own, or a whole JSON body's. The proxy keeps only the first and last 64 KiB of a long
 * answer, and the completed event carries the whole response (its tools and encrypted reasoning), so its line can be cut
 * at the window's start: then the last `"<key>": {` in the text, whatever its spacing (the kernel's `lastObjectOf`: the
 * response's, which a JSON string cannot contain unescaped), is read as one JSON object. The usage is looked for in all the text kept; `tool_usage` only in the cut end
 * of the last event (`cutEnd`), since the events before the terminal one carry a `tool_usage` of their own (a count of
 * 0 as the response starts). No completed event, or no `key` in it, is undefined.
 */
function endValue(text: string, key: "usage" | "tool_usage"): unknown {
  let found: unknown;
  let ended = false;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data.startsWith("{")) continue;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      continue; // a line the window cut
    }
    if (isPlain(event) && typeof event.type === "string" && PAID_END.has(event.type)) {
      ended = true;
      found = isPlain(event.response) ? event.response[key] : undefined;
    }
  }
  if (ended) return found;
  const whole = text.trimStart();
  if (whole.startsWith("{")) {
    try {
      const body = JSON.parse(whole) as unknown;
      if (isPlain(body) && body.object === "response") return body[key];
    } catch {}
  }
  const scope = key === "usage" ? text : cutEnd(text);
  return scope === undefined ? undefined : lastObjectOf(scope, key);
}

/**
 * The error codes OpenAI's Responses API gives an answer its safety policies stopped (Codex 0.164's codex-api reads the
 * same two, on a stream's `response.failed` and on a 400's body): a refusal of the provider's, as `content_filter` is. Its
 * words tell the reader to apply for an access program of OpenAI's, so they are never the run's.
 */
export const SAFETY_REFUSALS: ReadonlySet<string> = new Set(["cyber_policy", "bio_policy"]);

/**
 * Whether the provider stopped the answer on its content filter: the stream's terminal event (or a whole body) is an
 * `incomplete` response whose `incomplete_details.reason` is `content_filter`, or a `failed` response whose `error.code` is
 * one of SAFETY_REFUSALS. Read by parsing each `data:` line on its own, as endValue reads the usage, never by matching
 * text; an answer cut at its output limit (`max_output_tokens`), or failed for any other reason, is not one.
 *
 * The terminal event carries the whole response (its output, encrypted reasoning included), so its line can be longer
 * than the proxy keeps of an answer; then the proxy's start of that line is read. The response's fields come in a fixed
 * order, `id`, `object`, `created_at`, `status`, `background`, `error`, `incomplete_details`, then `instructions`, the
 * tools and the output (OpenAI's; a LiteLLM gateway's, `id`, `created_at`, `incomplete_details`, ..., `output`, keeps it
 * ahead of the output too), so `incomplete_details` is near the line's start. It is read only on a line that is the event's
 * own: one the SSE `event: response.incomplete` names (OpenAI's API), or whose data says `"type":"response.incomplete"`
 * before its `"response":{` (a gateway that sends each event as its data alone: LiteLLM), as the first
 * `"incomplete_details":{` after `"response":{` (one JSON object), whatever the JSON's spacing. A `response.failed` event's
 * line is read the same way, its `"error":{` (which comes before the output, as `incomplete_details` does).
 */
export function filtered(text: string, lineStarts: readonly string[] = []): boolean {
  const end = answerEnd(text, lineStarts);
  if (!isPlain(end)) return false;
  if (end.status === "incomplete") return isPlain(end.incomplete_details) && end.incomplete_details.reason === "content_filter";
  return end.status === "failed" && isPlain(end.error) && typeof end.error.code === "string" && SAFETY_REFUSALS.has(end.error.code);
}

/** A 400 whose error is OpenAI's safety refusal (SAFETY_REFUSALS, as its `code`), answering the turn's own request: final, in
 *  the kernel's content-filter text, never OpenAI's words. A side call's is left to its client, as `filtered` leaves one. */
export function safetyRefusalOf(status: number, body: string, request: { answering: boolean }): { message: string; code: string } | undefined {
  if (status !== 400 || !request.answering) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const code = isPlain(parsed) && isPlain(parsed.error) ? parsed.error.code : undefined;
  return typeof code === "string" && SAFETY_REFUSALS.has(code) ? { message: CONTENT_FILTERED, code: "content_filter" } : undefined;
}

/**
 * Whether the provider cut the answer at its output limit: its end is an `incomplete` response whose
 * `incomplete_details.reason` is `max_output_tokens`, with the output tokens its usage reports when the end was read whole.
 * Read as `filtered` reads its stop, but keyed only on the data's own `type` (`response.incomplete`), never on an `event:`
 * line: a gateway's Responses stream is data alone. Any other reason (`content_filter`) is no cut. Codex 0.164 takes a cut
 * answer as a stream error and asks for it again, each time paid; the harness ends the turn first.
 */
export function cut(text: string, lineStarts: readonly string[] = []): { outputTokens?: number } | undefined {
  const end = answerEnd(text, lineStarts, false);
  if (!(isPlain(end) && end.status === "incomplete" && isPlain(end.incomplete_details) && end.incomplete_details.reason === "max_output_tokens")) return undefined;
  const output = isPlain(end.usage) ? end.usage.output_tokens : undefined;
  return typeof output === "number" && Number.isSafeInteger(output) && output >= 0 ? { outputTokens: output } : {};
}

/** The response an answer ends with: its stream's terminal event's, a whole body's, or a kept line start's (`filtered`).
 *  `byName`: a kept start an `event: response.incomplete` line names is the stop's too (else only its data's type). */
function answerEnd(text: string, lineStarts: readonly string[], byName = true): unknown {
  let end = terminalResponse(text.split("\n"), false, byName);
  if (end === undefined) {
    const whole = text.trimStart();
    if (whole.startsWith("{")) {
      try {
        const body = JSON.parse(whole) as unknown;
        if (isPlain(body) && body.object === "response") end = body;
      } catch {}
    }
  }
  return end ?? terminalResponse(lineStarts, true, byName);
}

/** The events a stop is read from (`filtered`): the paid ends, and `response.failed` (a safety refusal). */
const STOP_END = new Set([...PAID_END, "response.failed"]);

/** The response of the last terminal event in `lines` (`filtered`), each `data:` line parsed on its own; with `starts`,
 *  the lines are kept starts, and one that is a `response.incomplete` or `response.failed` event's (by its name when
 *  `byName`, or its data's type ahead of its response) is read from its start. */
function terminalResponse(lines: readonly string[], starts: boolean, byName = true): unknown {
  let end: unknown;
  let named: string | undefined;
  for (const line of lines) {
    if (line.startsWith("event:")) {
      const name = line.slice(6).trim();
      named = byName && STOP_START.has(name) ? name : undefined;
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    const kind = named ?? [...STOP_START.keys()].find((type) => ownType(data, type));
    named = undefined;
    if (!data.startsWith("{")) continue;
    try {
      const event: unknown = JSON.parse(data);
      if (isPlain(event) && typeof event.type === "string" && STOP_END.has(event.type)) end = event.response;
    } catch {
      // A line the window cut (skipped), or a kept start the event's name says is the stop's.
      if (starts && kind !== undefined) end = startOfResponse(data, kind) ?? end;
    }
  }
  return end;
}

const RESPONSE_KEY = /"response"\s*:\s*\{/;
/** The stop events a kept start is read for, each with its `type` as it reads in the data, the response's status it
 *  stands for, and the field of the response that says why (the first such object after `"response":{`). */
const STOP_START = new Map([
  ["response.incomplete", { type: /"type"\s*:\s*"response\.incomplete"/, status: "incomplete", field: "incomplete_details", key: /"incomplete_details"\s*:\s*\{/ }],
  ["response.failed", { type: /"type"\s*:\s*"response\.failed"/, status: "failed", field: "error", key: /"error"\s*:\s*\{/ }],
]);

/** Whether a kept start's data is the event `type`'s own: its `type` says so ahead of its `response` (a quote of it in an
 *  answer's text is escaped, so it never reads as one). */
function ownType(data: string, type: string): boolean {
  const at = data.search(STOP_START.get(type)!.type);
  const response = data.search(RESPONSE_KEY);
  return at >= 0 && (response < 0 || at < response);
}

/** The status and the why (`incomplete_details`, or `error`) of the response a stop event's line starts with
 *  (`filtered`), or undefined when the line's kept start does not hold them. */
function startOfResponse(data: string, kind: string): Record<string, unknown> | undefined {
  const stop = STOP_START.get(kind)!;
  const response = data.search(RESPONSE_KEY);
  if (response < 0) return undefined;
  const found = stop.key.exec(data.slice(response));
  if (!found) return undefined;
  const json = objectAt(data, response + found.index + found[0].length - 1);
  if (json === undefined) return undefined;
  try {
    return { status: stop.status, [stop.field]: JSON.parse(json) as unknown };
  } catch {
    return undefined;
  }
}

/** The usage a Responses answer reports at its end (`endValue`), or undefined, an unknown cost, when it reports none. */
export function usageOf(text: string): ProxyUsage | undefined {
  return usageFrom(endValue(text, "usage"));
}

/** The web searches a Responses answer ran, as its terminal event reports them (`tool_usage.web_search.num_requests`,
 *  what OpenAI bills per call), or undefined when that event's own count cannot be read: an unknown cost, never 0. */
export function webSearchesOf(text: string): number | undefined {
  const used = endValue(text, "tool_usage");
  const search = isPlain(used) ? used.web_search : undefined;
  const count = isPlain(search) ? search.num_requests : undefined;
  return typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : undefined;
}

/** The text of a tool output item: a string, or the text of each of its parts. */
/** Codex's status header of a tool output: the text it starts with (its first part), never what the script printed after it. */
function statusText(item: Record<string, unknown>): string {
  if (typeof item.output === "string") return item.output;
  const first = Array.isArray(item.output) ? item.output[0] : undefined;
  return isPlain(first) && typeof first.text === "string" ? first.text : "";
}

/** Whether a script of code mode is still running, from the request's input alone: an `exec` whose output said "Script running
 *  with cell ID N" (it yielded and went on), and no later `wait` on N whose output says the script ended. */
function cellRunning(input: readonly unknown[]): boolean {
  const execs = new Set<string>();
  const waits = new Map<string, string>();
  const cells = new Set<string>();
  for (const item of input) {
    if (!isPlain(item) || typeof item.call_id !== "string") continue;
    const running = /^Script running with cell ID (\S+)/.exec(statusText(item));
    if (item.type === "custom_tool_call" && item.name === "exec") execs.add(item.call_id);
    else if (item.type === "custom_tool_call_output" && execs.has(item.call_id) && running) cells.add(running[1]!);
    else if (item.type === "function_call" && item.name === "wait" && typeof item.arguments === "string") {
      try {
        const cell = (JSON.parse(item.arguments) as { cell_id?: unknown }).cell_id;
        if (cell !== undefined) waits.set(item.call_id, String(cell));
      } catch {}
    } else if (item.type === "function_call_output" && waits.has(item.call_id) && !running) cells.delete(waits.get(item.call_id)!);
  }
  return cells.size > 0;
}

/** Whether an input item is the model's own words: its reasoning, or a message of its role (`assistant`). */
const isModelItem = (item: unknown): boolean => isPlain(item) && (item.type === "reasoning" || ((item.type === "message" || item.type === undefined) && item.role === "assistant"));
/** Whether an input item may be no turn of the conversation to a chat provider: a developer or system message (a gateway
 *  may lift it out as the system instruction, or send it as a user turn: read past either way, so the model's turn is
 *  never left last) or the code-mode carrier (a gateway makes it tools). */
const isTurnless = (item: unknown): boolean => isPlain(item) && (item.type === "additional_tools" || ((item.type === "message" || item.type === undefined) && (item.role === "developer" || item.role === "system")));

/** `input` less the model's own items at its end (read past turnless items, which stay). Codex keeps each item of an
 *  answer in its history as the item completes, so the request it sends again after a stream cut mid-answer ends on that
 *  answer's reasoning or message. A provider that takes no prefill (Vertex Gemini, newer Claude models) refuses a
 *  request that ends on the model's turn with a 400, and on any provider the cut answer is asked again, not continued.
 *  An input with no item of the user's or a tool's before them is left as it is. */
export function withoutCutAnswer(input: readonly unknown[]): unknown[] {
  const kept: unknown[] = [];
  let dropped = false;
  for (let at = input.length - 1; at >= 0; at--) {
    const item = input[at];
    if (isTurnless(item)) kept.unshift(item);
    else if (isModelItem(item)) dropped = true;
    else return dropped ? [...input.slice(0, at + 1), ...kept] : [...input];
  }
  return [...input];
}

/** The code-mode runtime a request may carry: Codex's `exec` (a custom tool) and `wait` (a function), in the `functions`
 *  namespace of an `additional_tools` item. Every other tool the item lists is dropped, and an item of any other shape is
 *  refused. Other input items pass as they are. */
const CODE_MODE_TOOLS = new Map([["exec", "custom"], ["wait", "function"]]);
function codeModeCarrier(item: unknown, offerExec: boolean): unknown {
  if (!isPlain(item) || item.type !== "additional_tools") return item;
  if (!Array.isArray(item.tools)) throw new ProxyRefusal(400, "an additional_tools item has no tools list");
  const kept: unknown[] = [];
  for (const namespace of item.tools) {
    if (!isPlain(namespace) || namespace.type !== "namespace" || !Array.isArray(namespace.tools)) throw new ProxyRefusal(400, "an additional_tools item holds something other than a namespace");
    if (namespace.name !== "functions") continue;
    const own = namespace.tools.filter((tool) => isPlain(tool) && typeof tool.name === "string" && CODE_MODE_TOOLS.get(tool.name) === tool.type && (offerExec || tool.name !== "exec"));
    kept.push({ ...namespace, tools: own });
  }
  return { ...item, tools: kept };
}

/** An event that is not whole by this many characters is not read: the answer is then reported as not watched. */
const EVENT_CAP = 4 * 1024 * 1024;

/** Reads an answer's server-sent events as they pass (lines end in LF, CRLF or a bare CR; an event is its `data:` lines joined
 *  with LF, ended by a blank line), and tells `announce` of each code-mode `exec` call it holds. One that cannot be read to its
 *  end (an event over the cap) is reported as failed. `end` closes the answer. */
function watchResponse(announce: NonNullable<CodexPolicyOptions["announce"]>): { chunk(text: string): void; failed(): void; end(): void } {
  announce.response();
  let line = "";
  let held = false; // a CR ended the last piece: an LF that starts the next belongs to it
  let data: string[] = [];
  let size = 0;
  let broken = false;
  const fail = () => {
    if (broken) return;
    broken = true;
    announce.failed();
  };
  const dispatch = () => {
    const text = data.join("\n");
    data = [];
    size = 0;
    if (!text.includes("custom_tool_call")) return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    const item = isPlain(event) && event.type === "response.output_item.done" && isPlain(event.item) ? event.item : undefined;
    if (item?.type === "custom_tool_call" && item.name === "exec" && typeof item.call_id === "string") announce.exec(item.call_id, typeof item.input === "string" ? item.input : "");
  };
  const endLine = () => {
    const done = line;
    line = "";
    if (done === "") return dispatch();
    if (done.startsWith("data:")) {
      const value = done.slice(done.startsWith("data: ") ? 6 : 5);
      size += value.length + 1;
      if (size > EVENT_CAP) return fail();
      data.push(value);
    }
  };
  return {
    failed: () => fail(),
    end: () => announce.end(),
    chunk(text) {
      if (broken) return;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i]!;
        if (held) {
          held = false;
          if (ch === "\n") continue;
        }
        if (ch === "\n") endLine();
        else if (ch === "\r") {
          endLine();
          held = true;
        } else {
          line += ch;
          if (line.length > EVENT_CAP) return fail();
        }
        if (broken) return;
      }
    },
  };
}

/** The tokens a request keeps for its answer when its output is limited. */
export const ANSWER_TOKENS_LEAST = 1024;
/** What a reasoning request at each effort is allowed for its reasoning beside its answer, when its output is limited:
 *  OpenAI's reasoning shares `max_output_tokens` and takes no budget, so a limit under its reasoning comes back
 *  incomplete with no answer. The figures are pi-ai's thinking budgets by level (xhigh at high's). */
export const REASONING_TOKENS_ALLOWED: Readonly<Record<string, number>> = Object.freeze({ minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 16384 });

/** The output tokens a Responses body asks for at most: its `max_output_tokens` (as `apply` clamped it). */
export function responsesOutputAsked(body: Record<string, unknown>): number | undefined {
  const asked = body.max_output_tokens;
  return typeof asked === "number" && Number.isSafeInteger(asked) && asked > 0 ? asked : undefined;
}

/** The least output a Responses body may be limited to and still answer: 1,024 tokens, plus, when it reasons, its
 *  reasoning effort's allowance, or, once the run has seen its model reason (`seen.most`, the most reasoning tokens one
 *  of its answers reported), twice that most, never past the allowance. OpenAI's reasoning shares the output limit, so a
 *  limit is a least, not a budget: the request is still sent with all the output the cap fits, and an answer the limit
 *  cuts is said to be the cap's cut (ModelTicket.capCut). */
export function responsesOutputLeast(body: Record<string, unknown>, seen?: ReasoningSeen): number {
  const effort = responsesEffort(body);
  const allowed = effort === undefined ? 0 : REASONING_TOKENS_ALLOWED[effort] ?? 0;
  const most = seen?.most;
  const reasoning = typeof most === "number" && Number.isSafeInteger(most) && most >= 0 ? Math.min(allowed, 2 * most) : allowed;
  return ANSWER_TOKENS_LEAST + reasoning;
}

/** The reasoning effort a Responses body asks its model at (`reasoning.effort`), when it names one. */
export function responsesEffort(body: Record<string, unknown>): string | undefined {
  return isPlain(body.reasoning) && typeof body.reasoning.effort === "string" && body.reasoning.effort.length > 0 ? body.reasoning.effort : undefined;
}

/** The reasoning tokens a Responses request may bill that its stream never shows (only a summary of its reasoning
 *  streams): its effort's budget; none at effort `none`; and with no effort the body says (the model then reasons at its
 *  own default, or not at all), its output limit, `fallback` when the body names none: the conservative side. An
 *  estimate, as the efforts' budgets are not limits the provider keeps: a stopped request counts the part of it that
 *  did not stream (less `responsesReasoningBytes` of what it sent), never past its hold. */
export function responsesReasoningHidden(body: Record<string, unknown>, fallback: number): number {
  const effort = isPlain(body.reasoning) && typeof body.reasoning.effort === "string" ? body.reasoning.effort : undefined;
  if (effort === "none") return 0;
  const budget = effort === undefined ? undefined : REASONING_TOKENS_ALLOWED[effort];
  return budget ?? responsesOutputAsked(body) ?? fallback;
}

/** The Responses stream's events whose deltas are reasoning: its summary, and its reasoning text where a model sends it. */
const REASONING_DELTAS: ReadonlySet<string> = new Set(["response.reasoning_summary_text.delta", "response.reasoning_text.delta"]);

/** The bytes of reasoning one Responses stream event carries: a reasoning delta's text, UTF-8; 0 for answer text, a
 *  function call's arguments and every other event. */
export function responsesReasoningBytes(event: string): number {
  const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
  if (!data.startsWith("{")) return 0;
  const parsed = JSON.parse(data) as { type?: unknown; delta?: unknown };
  return typeof parsed.type === "string" && REASONING_DELTAS.has(parsed.type) && typeof parsed.delta === "string" ? Buffer.byteLength(parsed.delta, "utf8") : 0;
}

/** The Responses stream's events whose deltas are content: answer text, reasoning, and a tool call's input. */
const CONTENT_DELTAS: ReadonlySet<string> = new Set([
  "response.output_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_text.delta",
  "response.function_call_arguments.delta", "response.custom_tool_call_input.delta",
]);

/** The bytes of content one Responses stream event carries: a content delta's text, UTF-8, never the framing around it
 *  (its sequence number, item id, indexes, logprobs, obfuscation); 0 for every other event. */
export function responsesContentBytes(event: string): number {
  const data = event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
  if (!data.startsWith("{")) return 0;
  const parsed = JSON.parse(data) as { type?: unknown; delta?: unknown };
  return typeof parsed.type === "string" && CONTENT_DELTAS.has(parsed.type) && typeof parsed.delta === "string" ? Buffer.byteLength(parsed.delta, "utf8") : 0;
}

/** A Responses body with its output limited to `max` tokens, reasoning included: never raised, and never longer. */
export function limitResponsesOutput(body: Record<string, unknown>, max: number): Record<string, unknown> {
  const asked = responsesOutputAsked(body);
  return { ...body, max_output_tokens: asked === undefined ? max : Math.min(asked, max) };
}

/** `body` (a Responses body) with `text` as a note the model reads after everything the client sent: one developer message
 *  at the end of `input`. Caching is by prefix, so the earlier items stay a hit; the client's next request, which sends
 *  its own input whole, does not carry it. */
export function addResponsesNote(body: Record<string, unknown>, text: string): Record<string, unknown> {
  const input = Array.isArray(body.input) ? body.input : [];
  return { ...body, input: [...input, { type: "message", role: "developer", content: [{ type: "input_text", text }] }] };
}

/** The error codes OpenAI's Responses API gives a ChatGPT plan's request past its limit, with status 429. */
const PLAN_LIMIT_ERRORS: ReadonlySet<string> = new Set(["usage_limit_exceeded", "subscription_sharing_usage_limit_exceeded"]);

/** A ChatGPT plan's 429 past its limit (PLAN_LIMIT_ERRORS, as the error's `code` or `type`): final, in PLAN_LIMIT_WORDS.
 *  Any other error goes through as it came (a 429 for the rate, which its client waits out and asks again). */
export function planLimitOf(status: number, body: string): { message: string; code: string } | undefined {
  if (status !== 429) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const error = isPlain(parsed) && isPlain(parsed.error) ? parsed.error : isPlain(parsed) ? parsed : undefined;
  const named = [error?.code, error?.type].some((value) => typeof value === "string" && PLAN_LIMIT_ERRORS.has(value));
  return named ? { message: PLAN_LIMIT_WORDS, code: PLAN_LIMIT_CODE } : undefined;
}

export function codexPolicy(options: CodexPolicyOptions): ProviderPolicy {
  const allowed = new Set(options.tools);
  const maxOutputTokens = options.maxOutputTokens ?? 32_000;
  const search = options.webSearch === "live";
  const plan = options.plan === true;
  const tokensOf: ProviderPolicy["usageOf"] = search ? (text, body): CodexUsage | undefined => {
    const usage = usageOf(text);
    // A request that offered no search (`body`, the one it was sent with: a host's side request through the session's
    // port, a learned workflow's node that offers only `submit`) ran none: 0, read from the request, never an unknown
    // count that would make its whole known cost unknown (withWebSearches). One that offered it reads its answer.
    const offered = Array.isArray(body?.tools) && (body.tools as unknown[]).some((tool) => typeof tool === "object" && tool !== null && isLiveSearch(tool as Record<string, unknown>));
    if (usage && body && !offered) return { ...usage, webSearches: 0 };
    return usage && { ...usage, webSearches: webSearchesOf(text) ?? null };
  } : usageOf;
  return {
    id: "codex",
    routes: CODEX_RESPONSES_ROUTES,
    addNote: addResponsesNote,
    keyOf(headers: IncomingHttpHeaders) {
      const auth = String(headers.authorization ?? "");
      return auth.startsWith("Bearer ") ? auth.slice(7) : "";
    },
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}`, ...(plan ? { originator: "agentrun" } : {}) }),
    apply(body, _route, context) {
      // The live search, offered by the request, goes only while the host says web_search may run now: read before this
      // request is shaped, never once for the session. A read that fails offers none.
      const asking = search && options.searchAllowed && isPlain(body) && Array.isArray(body.tools) && body.tools.some((tool) => isPlain(tool) && tool.type === "web_search");
      if (!asking) return shaped(body, context, search);
      return options.searchAllowed!().then((now) => shaped(body, context, now === true), () => shaped(body, context, false));
    },
    usageOf: plan ? (text, body) => {
      const usage = tokensOf(text, body);
      return usage && { ...usage, billing: "plan" as const };
    } : tokensOf,
    // A plan's limit reached, and OpenAI's safety refusal of the turn's request: each final, in its own words.
    finalError: (status, body, request) => (plan ? planLimitOf(status, body) : undefined) ?? safetyRefusalOf(status, body, request),
    filtered,
    cut,
    watch: options.announce ? () => watchResponse(options.announce!) : undefined,
    unwatched: options.announce ? () => options.announce!.failed() : undefined,
    modelOf: (body) => (typeof body.model === "string" ? body.model : undefined),
    outputAsked: responsesOutputAsked,
    outputLeast: responsesOutputLeast,
    effortOf: responsesEffort,
    reasoningHidden: (body) => responsesReasoningHidden(body, maxOutputTokens),
    reasoningBytesOf: responsesReasoningBytes,
    contentBytesOf: responsesContentBytes,
    // A plan request is held at $0, so it is never counted. A body that offers the live search has no input bound
    // (below), and is never counted into one.
    ...(plan ? {} : {
      limitOutput: limitResponsesOutput,
      countInputLocally: (body: Record<string, unknown>) => (search && Array.isArray(body.tools) && body.tools.some((tool) => isPlain(tool) && tool.type === "web_search") ? undefined : responsesLocalInputTokens(body)),
      // The vocabulary that count reads, read while the session starts, for a model it counts.
      ...(o200kModel(options.model) ? { prepare: o200kLoad } : {}),
      // A later request of the session, bounded by the earlier one its provider billed and the items it appends.
      inputAfter: responsesInputAfter,
      // What of it OpenAI is expected to read from its cache: the earlier request's whole input, in OpenAI's steps.
      cachedAfter: responsesCachedAfter,
    }),
    // The content a web search feeds the model is billed as input, and neither it nor the searches one response runs has a
    // stated bound: a body that offers web search has no input bound (undefined), so its input is unmeasured (and never
    // counted into a number).
    serverInputOverhead: search ? (body) => {
      if (Array.isArray(body.tools) && body.tools.some((tool) => isPlain(tool) && tool.type === "web_search")) return undefined;
      return responsesInputOverhead(body);
    } : responsesInputOverhead,
  };

  /** The body the provider gets, the live search offered only when `searchNow`. */
  function shaped(body: unknown, context: ProxyRequestContext | undefined, searchNow: boolean): Record<string, unknown> {
    if (!isPlain(body)) throw new ProxyRefusal(400, "the body is not a JSON object");
    // The host's own request beside Codex's (ProxyRequestContext.host) offers its own client tools (a learned workflow
    // node's `submit`); every other rule is the session's, a provider-hosted tool refused as ever.
    const own = context?.host !== undefined ? sideToolNames(body.tools) : allowed;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (DROPPED_KEYS.has(key) || (plan && PLAN_DROPPED_KEYS.has(key))) continue;
      if (!BODY_KEYS.has(key) && !(context?.host !== undefined && SIDE_KEYS.has(key))) throw new ProxyRefusal(400, "the body has a field the Codex policy does not allow");
      out[key] = value;
    }
    if (out.include !== undefined && (!Array.isArray(out.include) || !out.include.every((item) => typeof item === "string" && (INCLUDE.has(item) || (context?.host !== undefined && SIDE_INCLUDE.has(item)))))) {
      throw new ProxyRefusal(400, "include asks for an item the Codex policy does not allow");
    }
    if (out.stream !== undefined && typeof out.stream !== "boolean") throw new ProxyRefusal(400, "stream is not a boolean");
    if (out.reasoning !== undefined && !isPlain(out.reasoning)) throw new ProxyRefusal(400, "reasoning is not an object");
    if (out.text !== undefined) out.text = textOptions(out.text);
    // Without the search now, its tool is dropped as a session without one drops it (DROPPED_TOOLS).
    if (out.tools !== undefined) out.tools = ownTools(out.tools, own, searchNow);
    if (out.tool_choice !== undefined) out.tool_choice = toolChoice(out.tool_choice, own, searchNow);
    // A request sent again after a cut answer goes without that answer's items: it never ends on the model's turn.
    if (Array.isArray(out.input)) out.input = withoutCutAnswer(out.input);
    if (Array.isArray(out.input) && out.input.some((item) => isPlain(item) && item.type === "additional_tools")) {
      // While a script that yielded still runs, the model is offered `wait` and not `exec`: one script is live at a time.
      const offerExec = !cellRunning(out.input);
      out.input = out.input.map((item) => codeModeCarrier(item, offerExec));
      // One `exec` is open at a time (the session's barrier for a code-mode call rests on it): a code-mode request that allows
      // parallel calls is refused, and one that says nothing is sent with them off. A classic request is as the CLI sent it.
      if (out.parallel_tool_calls !== undefined && typeof out.parallel_tool_calls !== "boolean") throw new ProxyRefusal(400, "parallel_tool_calls is not a boolean");
      if (out.parallel_tool_calls === true) throw new ProxyRefusal(400, "parallel tool calls are not allowed in code mode: the model writes one exec at a time");
      out.parallel_tool_calls = false;
    }
    if (plan) {
      if (Array.isArray(out.input) && out.input.some((item) => isPlain(item) && item.role === "system")) throw new ProxyRefusal(400, "A ChatGPT plan takes no system-role message: give those words as instructions or a developer message.");
      return { ...out, model: options.model, store: false };
    }
    const asked = typeof out.max_output_tokens === "number" && out.max_output_tokens > 0 ? out.max_output_tokens : maxOutputTokens;
    return { ...out, model: options.model, store: false, max_output_tokens: Math.min(asked, maxOutputTokens) };
  }
}
