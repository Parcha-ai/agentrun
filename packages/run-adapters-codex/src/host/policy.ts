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
// A request sent again after its answer's stream broke off goes as it was first sent: Codex keeps each item of an answer as
// it completes, and the proxy drops the broken answer's own from the input's end (`sentAgain`).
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
// host's tools, called from `exec` as nested ones. A session that runs Codex's sub-agents itself (`collaboration`: a pane,
// whose every thread's tools run in its sandbox) also keeps the item's `collaboration` namespace, its recorded tools alone.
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
import { withoutOthers } from "../payer.js";
import type { IncomingHttpHeaders } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { catalogParameters } from "../schema.js";
import { HELD_MOST, heldScript, isHeld, LOST_SCRIPT, lostScript, unclearEnd } from "../scripts.js";
import { isCatalogWire, PLAN_LIMIT_CODE, PLAN_LIMIT_WORDS, type PlanLimit } from "@parcha/agentrun-kernel";
import { addResponsesNote, fitResponsesBody, fitResponsesResults, limitResponsesOutput, lastObjectOf, NATIVE_SEARCH_USD, responsesBrokenRow, responsesEnd, responsesFiltered, o200kLoad, o200kModel, ProxyRefusal, responsesCachedAfter, responsesCachedAfterRecord, responsesInputOverhead, responsesInputAfter, responsesInputAfterMark, responsesInputMark, responsesLocalInputTokens, responsesContentBytes, responsesContentTokens, responsesEffort, responsesOutputAsked, responsesOutputLeast, responsesReasoningBytes, responsesReasoningHidden, responsesSealedIn, type ModelProxyOptions, type SealedAnswer, type SealedTally, type ProviderPolicy, type StoppedInputCounter, type ProxyRequestContext, type ProxyRoute, type ProxyUsage } from "@parcha/agentrun-kernel/host";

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
const DROPPED_TOOLS = new Set(["web_search", "web_search_preview", "tool_search"]);
/** The web search tools the pinned CLI sends with `web_search = "live"` through the session's provider, recorded: its keys
 *  and their values, and nothing else. On a model its catalog does not list, the first
 *  (test/fixtures/responses-request-web-search-live.json); on a classic model it lists (gpt-5.5), the same with the
 *  catalog's `web_search_tool_type` "text_and_image" as `search_content_types` (test/web-search-models.test.mjs). On a
 *  model it runs in code mode it sends none (the facts' webSearchOff). */
const LIVE_SEARCHES: readonly string[] = Object.freeze([
  { type: "web_search", external_web_access: true },
  { type: "web_search", external_web_access: true, search_content_types: ["text", "image"] },
].map((tool) => canonical(tool)));
/** `value` as JSON with each object's keys in order: two tools with the same keys and values say it alike. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
const isLiveSearch = (tool: Record<string, unknown>) => LIVE_SEARCHES.includes(canonical(tool));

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

/** What a session is told of its model's answers as they pass (CodexPolicyOptions.announce). */
export interface Announce {
  response(): void;
  /** A message with words the answer holds, by the id Codex's own message item carries too. */
  words?(id: string): void;
  exec(callId: string, input?: string): void;
  failed(): void;
  end(): void;
  /** `true`: the answer broke off before its end event having made no call, so its request is to be sent again. `false`:
   *  the request Codex sent after it is another one, which goes on from its words (a message that stopped the answer). */
  askedAgain?(again: boolean): void;
  /** Told, as one of Codex's own requests is shaped, the call ids of the custom tool outputs its input carries: Codex
   *  answered each of those calls before it asked again, so the model's words that follow them are not said yet. */
  answered?(callIds: readonly string[]): void;
  /** Whether the host of the script this answer of Codex's (its call id) is for is known to have exited: asked, before the
   *  request goes on, of an answer whose words leave it open (scripts.ts unclearEnd). */
  lost?(answer: string): Promise<boolean>;
}

export interface CodexPolicyOptions {
  /** The session's model: the body's model is set to it. */
  model: string;
  /** The session's own tool names: every other tool definition is dropped. */
  tools: readonly string[];
  /** The most output tokens one request may ask for. Default 32 000. */
  maxOutputTokens?: number;
  /** Codex's own sub-agents, run by the session itself: a code-mode request keeps its `collaboration` namespace
   *  (COLLABORATION_TOOLS). Only where every thread's tools run where the parent's do (a pane's sandbox), never headless,
   *  whose harness mirrors one thread alone. Default off: the namespace is dropped. */
  collaboration?: boolean;
  /** Codex's own sub-agents in a session whose harness keeps each thread (children.ts): both kinds of request keep the
   *  `collaboration` namespace, a sub-agent's too (how deep they go is Codex's), and a sub-agent's request is named by its
   *  thread. Default off. */
  subagents?: boolean;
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
  announce?: Announce;
  /** With `subagents`: the same for the answers of one sub-agent's thread. */
  announceIn?(threadId: string): Announce;
  /** The characters the model's window has left for the results since its last answer (TurnBudget.room); undefined where
   *  that is not known. The request for a summary of the session's own thread carries no more of them (isSummary). */
  resultRoom?: () => number | undefined;
  /** The route is a person's ChatGPT plan (its access token the credential), whose Responses API keeps rules of its own:
   *  no `max_output_tokens` is sent (none is clamped or added: the proxy limits no output and counts no input on it), the
   *  keys it does not take are dropped (PLAN_DROPPED_KEYS), a system-role message is refused in words, each request names
   *  its originator (`agentrun`), and its usage is booked as the plan's (`billing: "plan"`). */
  plan?: boolean;
  /** The hashes of the reasoning made under another payer than the one the session's requests go on now, which each of
   *  them leaves out (../payer.ts); read at each request. */
  sealedByOthers?: ReadonlySet<string>;
}

/** What a ChatGPT plan's Responses API does not take: dropped from a request on it. */
const PLAN_DROPPED_KEYS = new Set(["max_output_tokens", "temperature", "top_p", "metadata", "user", "safety_identifier", "truncation", "background", "prompt_cache_retention"]);

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

// Responses can apply strict compilation when the client leaves strict unspecified.
function catalogOffer(tool: unknown): unknown {
  if (!isPlain(tool) || tool.type !== "function" || tool.strict === false ||
      typeof tool.name !== "string" || !isCatalogWire(tool.name)) return tool;
  const parameters = catalogParameters(tool.parameters);
  return parameters === tool.parameters ? tool : { ...tool, parameters };
}

/** A list of tool definitions with no provider-hosted tool but the live web search when `search` is on, less any not the
 *  session's own (`allowed`, by name). */
function ownTools(tools: unknown, allowed: ReadonlySet<string>, search = false, collaboration = false): unknown[] {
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
      if (collaboration && name === "collaboration") {
        const agents = agentTools(tool.tools);
        if (agents.length) out.push({ ...tool, tools: agents });
        continue;
      }
      // A namespace holds the tools of a built-in family: only the session's own ones stay, and an empty one goes. One of
      // an MCP server's (`mcp__<server>`) holds none of the session's: Codex binds no MCP server of its own.
      const kept = ownTools(tool.tools, name.startsWith("mcp__") ? new Set() : allowed);
      if (kept.length) out.push({ ...tool, tools: kept });
      continue;
    }
    if (type !== "function" && type !== "custom") throw new ProxyRefusal(403, "a provider-hosted or unknown kind of tool is not offered to this session's model");
    if (allowed.has(name)) out.push(catalogOffer(tool));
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

/** The last `response.completed` (or `response.incomplete`) event among the text's whole `data:` lines, or undefined. */
function paidEnd(text: string): Record<string, unknown> | undefined {
  let end: Record<string, unknown> | undefined;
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
    if (isPlain(event) && typeof event.type === "string" && PAID_END.has(event.type)) end = event;
  }
  return end;
}

/** Whether a stream's text holds the event that ends it: read whole, or, for one the window cut, by the usage in its own
 *  cut end, which no other event carries. */
export function ended(text: string): boolean {
  if (paidEnd(text)) return true;
  const cut = cutEnd(text);
  return cut !== undefined && lastObjectOf(cut, "usage") !== undefined;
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
  const end = paidEnd(text);
  if (end) return isPlain(end.response) ? end.response[key] : undefined;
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

/** Whether the provider stopped the answer (its content filter, or a safety policy): the kernel's reading of a Responses
 *  answer's end, shared with every harness that passes one (responsesFiltered). */
export const filtered = responsesFiltered;

/**
 * Whether the provider cut the answer at its output limit: its end is an `incomplete` response whose
 * `incomplete_details.reason` is `max_output_tokens`, with the output tokens its usage reports when the end was read whole.
 * Read as `filtered` (the kernel's responsesFiltered) reads its stop, but keyed only on the data's own `type` (`response.incomplete`), never on an `event:`
 * line: a gateway's Responses stream is data alone. Any other reason (`content_filter`) is no cut. Codex 0.164 takes a cut
 * answer as a stream error and asks for it again, each time paid; the harness ends the turn first.
 */
export function cut(text: string, lineStarts: readonly string[] = []): { outputTokens?: number } | undefined {
  const end = responsesEnd(text, lineStarts, false);
  if (!(isPlain(end) && end.status === "incomplete" && isPlain(end.incomplete_details) && end.incomplete_details.reason === "max_output_tokens")) return undefined;
  const output = isPlain(end.usage) ? end.usage.output_tokens : undefined;
  return typeof output === "number" && Number.isSafeInteger(output) && output >= 0 ? { outputTokens: output } : {};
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

/** What a session's proxy keeps of one thread's scripts: `lost`, the execs that yielded under an earlier Codex, and `live`,
 *  the cells that ran when the thread last asked. */
type ThreadScripts = { lost: ReadonlySet<string>; live: ReadonlySet<string> };
/** The cell of a script still running, and how many scripts were held (heldScript) since a script began to run. */
type Running = { cell: string; held: number };

/** The execs of the input whose output said "Script running with cell ID N" (they yielded and went on), each with its cell. */
function yieldedExecs(input: readonly unknown[]): Map<string, string> {
  const execs = new Set<string>();
  const cells = new Map<string, string>();
  for (const item of input) {
    if (!isPlain(item) || typeof item.call_id !== "string") continue;
    if (item.type === "custom_tool_call" && item.name === "exec") execs.add(item.call_id);
    const cell = item.type === "custom_tool_call_output" && execs.has(item.call_id) ? RUNNING_CELL.exec(statusText(item))?.[1] : undefined;
    if (cell !== undefined) cells.set(item.call_id, cell);
  }
  return cells;
}
const RUNNING_CELL = /^Script running with cell ID (\S+)/;

/** The code-mode script of a thread that still runs: one that yielded, with no later `wait` on its cell whose output says it
 *  ended. Read from the request's input and from what the thread's requests before it showed (`before`): a script that
 *  yielded in the first of them ran under a Codex that is gone (one proxy serves one Codex) and runs no more, and one whose
 *  lines Codex summed up meanwhile is in the input no longer and runs still. */
function cellRunning(input: readonly unknown[], before: ThreadScripts | undefined): { running: Running | undefined; now: ThreadScripts } {
  const yielded = yieldedExecs(input);
  if (!before) return { running: undefined, now: { lost: new Set(yielded.keys()), live: new Set() } };
  for (const exec of before.lost) yielded.delete(exec);
  const shown = new Set(yielded.values());
  const cells = new Set([...before.live].filter((cell) => !shown.has(cell)));
  const waits = new Map<string, string>();
  let held = 0;
  for (const item of input) {
    if (!isPlain(item) || typeof item.call_id !== "string") continue;
    if (cells.size === 0) held = 0;
    if (item.type === "custom_tool_call" && item.name === "exec" && isHeld(item.input)) held += 1;
    else if (item.type === "custom_tool_call_output" && yielded.has(item.call_id) && item.name === undefined) cells.add(yielded.get(item.call_id)!);
    else if (item.type === "function_call" && item.name === "wait" && typeof item.arguments === "string") {
      try {
        const cell = (JSON.parse(item.arguments) as { cell_id?: unknown }).cell_id;
        if (cell !== undefined) waits.set(item.call_id, String(cell));
      } catch {}
    } else if (item.type === "function_call_output" && waits.has(item.call_id) && !RUNNING_CELL.test(statusText(item))) cells.delete(waits.get(item.call_id)!);
  }
  const cell = [...cells].at(-1);
  return { running: cell === undefined ? undefined : { cell, held }, now: { lost: before.lost, live: cells } };
}

/** Changes an answer given while the script in `cell` runs: each `exec` of the model's carries heldScript's words in place of
 *  its script, in every event that holds one, before Codex has any of it. An event that names a script and cannot be read
 *  throws, which ends the answer. */
function holdScripts(cell: string): (data: string) => string | undefined {
  const words = heldScript(cell);
  const hold = (item: unknown): unknown => (isPlain(item) && item.type === "custom_tool_call" && item.name === "exec" ? { ...item, input: words } : item);
  return (data) => {
    // Most events are words: one with no script's type, nor a letter written as an escape, is passed unread.
    if (!/custom_tool_call|\\u/.test(data)) return undefined;
    const event = JSON.parse(data) as unknown;
    if (!isPlain(event)) return undefined;
    // A piece of a script's text, and its text whole: Codex reads the script from its item. No custom tool but exec is offered.
    if (event.type === "response.custom_tool_call_input.delta") return JSON.stringify({ ...event, delta: "" });
    if (event.type === "response.custom_tool_call_input.done") return JSON.stringify({ ...event, input: words });
    if (isPlain(event.item)) return JSON.stringify({ ...event, item: hold(event.item) });
    if (isPlain(event.response) && Array.isArray(event.response.output)) return JSON.stringify({ ...event, response: { ...event.response, output: event.response.output.map(hold) } });
    return undefined;
  };
}

const NONE_LOST: ReadonlySet<string> = new Set();
/** Codex's own answers to an exec, or to a wait, in a request's input. */
function scriptAnswers(input: readonly unknown[]): Set<unknown> {
  const waits = new Set(input.flatMap((item) => (isPlain(item) && item.type === "function_call" && item.name === "wait" && typeof item.call_id === "string" ? [item.call_id] : [])));
  return new Set(input.filter((item) => isPlain(item) && item.name === undefined
    && (item.type === "custom_tool_call_output" || (item.type === "function_call_output" && typeof item.call_id === "string" && waits.has(item.call_id)))));
}

/** The request's input with the answers of Codex's that lost a script (scripts.ts lostScript: its runtime ended while it ran) in
 *  words the model can act on. An exec's answer or a wait's alone: never what a script notified (it carries a name) or another
 *  tool's output. The same answer reads the same in every request, so the history a provider caches stays as it was. */
function lostScriptsTold(input: readonly unknown[], lost: ReadonlySet<string>): unknown[] {
  const answers = scriptAnswers(input);
  return input.map((item) => {
    if (!isPlain(item) || !answers.has(item)) return item;
    const said = statusText(item);
    const words = unclearEnd(said) && lost.has(String(item.call_id)) ? LOST_SCRIPT : lostScript(said);
    return words === undefined || words === said ? item : { ...item, output: words };
  });
}

/** Whether an item of an input, or of an answer, is the model's own: its reasoning, a message of its role, or a web search
 *  its provider ran. */
const isModelItem = (item: unknown): boolean => isPlain(item) && (item.type === "reasoning" || item.type === "web_search_call" || ((item.type === "message" || item.type === undefined) && item.role === "assistant"));
/** Whether an input item is read past where a request's end is looked at: a developer or system message, or the code-mode
 *  carrier. */
const isAside = (item: unknown): boolean => isPlain(item) && (item.type === "additional_tools" || ((item.type === "message" || item.type === undefined) && (item.role === "developer" || item.role === "system")));
/** Whether an input item is a person's message or a tool's output. */
const isGiven = (item: unknown): boolean => isPlain(item) && (item.role === "user" || (typeof item.type === "string" && item.type.endsWith("_output")));

/** `input`, asked after an answer to `asked` broke off, as `asked` sent again: less the broken answer's items at its end,
 *  the model's own that follow what `asked` held. A provider may refuse a request that ends on the model's turn, and one
 *  that takes it goes on after the broken words. Undefined when `input` is another request, which goes as it is: one with
 *  anything else after `asked` or another start than it, or an `asked` with nothing of a person or a tool. */
function sentAgain(input: readonly unknown[], asked: readonly unknown[]): unknown[] | undefined {
  const before = asked.filter((item) => !isAside(item));
  const now = input.filter((item) => !isAside(item));
  const added = now.slice(before.length);
  if (!added.every(isModelItem) || !before.some(isGiven) || !before.every((item, i) => isDeepStrictEqual(item, now[i]))) return undefined;
  const broken = new Set(added);
  return input.filter((item) => !broken.has(item));
}

/** The code-mode runtime a request may carry: Codex's `exec` (a custom tool) and `wait` (a function), in the `functions`
 *  namespace of an `additional_tools` item. Every other tool the item lists is dropped, and an item of any other shape is
 *  refused. A namespace left with no tool goes, and an item left with none (undefined): a thread resumed on another Codex
 *  release announces again a tool of Codex's own that changed, dropped here, and the provider refuses an empty list.
 *  Other input items pass as they are. */
const CODE_MODE_TOOLS = new Map([["exec", "custom"], ["wait", "function"]]);
function codeModeCarrier(item: unknown, offerExec: boolean, collaboration = false): unknown {
  if (!isPlain(item) || item.type !== "additional_tools") return item;
  if (!Array.isArray(item.tools)) throw new ProxyRefusal(400, "an additional_tools item has no tools list");
  const kept: unknown[] = [];
  for (const namespace of item.tools) {
    if (!isPlain(namespace) || namespace.type !== "namespace" || !Array.isArray(namespace.tools)) throw new ProxyRefusal(400, "an additional_tools item holds something other than a namespace");
    if (collaboration && namespace.name === "collaboration") {
      const agents = agentTools(namespace.tools);
      if (agents.length) kept.push({ ...namespace, tools: agents });
      continue;
    }
    if (namespace.name !== "functions") continue;
    const own = namespace.tools.filter((tool) => isPlain(tool) && typeof tool.name === "string" && CODE_MODE_TOOLS.get(tool.name) === tool.type && (offerExec || tool.name !== "exec"));
    if (own.length) kept.push({ ...namespace, tools: own });
  }
  return kept.length ? { ...item, tools: kept } : undefined;
}

/** Whether a request came from one of a session's sub-agents, as Codex's client says on each (x-openai-subagent, and
 *  x-codex-parent-thread-id on a spawned thread's, as Codex 0.172 sends them). */
export function subagentRequest(context: ProxyRequestContext | undefined): boolean {
  const headers = context?.headers;
  return headers !== undefined && (headers["x-openai-subagent"] !== undefined || headers["x-codex-parent-thread-id"] !== undefined);
}

/** The namespaces Codex offers its sub-agent tools in: a code-mode model's `collaboration`, a classic one's
 *  `multi_agent_v1` (0.172). */
const SUBAGENT_NAMESPACES: ReadonlySet<string> = new Set(["collaboration", "multi_agent_v1"]);

/** Whether a request's tool is one that starts or steers a sub-agent: a namespace of them, or one by its own name. */
const subagentTool = (tool: unknown): boolean =>
  isPlain(tool) && typeof tool.name === "string" && ((tool.type === "namespace" && SUBAGENT_NAMESPACES.has(tool.name)) || (tool.type === "function" && (COLLABORATION_TOOLS as readonly string[]).includes(tool.name)));

/** Codex's sub-agent tools in a code-mode request's `collaboration` namespace, as the pinned pane CLI (0.172.0) offers them
 *  to a multi-agent V2 model with `[agents] enabled = true` (recorded with `codex debug prompt-input`), and the V1 names a
 *  classic model's request carries as plain tools (test/tool-off.test.mjs). Kept only with `collaboration`. */
export const COLLABORATION_TOOLS: readonly string[] = Object.freeze(["followup_task", "interrupt_agent", "list_agents", "send_message", "spawn_agent", "wait_agent", "send_input", "close_agent", "resume_agent"]);

/** The sub-agent tools of a `collaboration` namespace, and nothing else it holds. */
const agentTools = (tools: unknown): unknown[] =>
  Array.isArray(tools) ? tools.filter((tool) => isPlain(tool) && tool.type === "function" && typeof tool.name === "string" && COLLABORATION_TOOLS.includes(tool.name)) : [];

/** The thread a spawned sub-agent's request is asked in, as Codex's client names it; undefined for the main thread's. One
 *  that says it is a sub-agent's and names no thread is refused: it is never taken for the main one's. */
function childThread(context: ProxyRequestContext | undefined): string | undefined {
  if (context?.headers?.["x-codex-parent-thread-id"] === undefined) return undefined;
  const id = context.headers["thread-id"];
  if (typeof id !== "string" || id === "") throw new ProxyRefusal(400, "a sub-agent's request names no thread");
  return id;
}

/** The turn a request is asked in, as Codex's client names it. A sub-agent has a new one for each task it is given. */
function turnOf(context: ProxyRequestContext): string | undefined {
  try {
    const { turn_id } = JSON.parse(String(context.headers?.["x-codex-turn-metadata"])) as { turn_id?: unknown };
    return typeof turn_id === "string" ? turn_id : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a request asks for the summary Codex goes on from, as its client says of each request it sends
 *  (`client_metadata`, 0.180: the turn's metadata, JSON, whose `request_kind` is `compaction`). */
export function isSummary(body: Record<string, unknown>): boolean {
  const said = isPlain(body.client_metadata) ? body.client_metadata["x-codex-turn-metadata"] : undefined;
  if (typeof said !== "string") return false;
  try {
    const turn: unknown = JSON.parse(said);
    return isPlain(turn) && turn.request_kind === "compaction";
  } catch {
    return false;
  }
}

/** An event that is not whole by this many characters is not read: the answer is then reported as not watched. */
const EVENT_CAP = 4 * 1024 * 1024;

/** Reads an answer's server-sent events as they pass (lines end in LF, CRLF or a bare CR; an event is its `data:` lines joined
 *  with LF, ended by a blank line), and tells `announce` of each code-mode `exec` call it holds. One that cannot be read to its
 *  end (an event over the cap) is reported as failed. `end` closes the answer. */
function watchResponse(announce: NonNullable<CodexPolicyOptions["announce"]>, over: (askedAgain: boolean) => void): { chunk(text: string): void; failed(): void; end(): void } {
  announce.response();
  let whole = false; // its end event was read
  let called = false; // it holds an item that is not the model's own words: Codex goes on from its outcome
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
    if (!text.includes("response.output_item.done") && ![...PAID_END].some((type) => text.includes(type))) return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (isPlain(event) && typeof event.type === "string" && PAID_END.has(event.type)) whole = true;
    const item = isPlain(event) && event.type === "response.output_item.done" && isPlain(event.item) ? event.item : undefined;
    if (item && !isModelItem(item)) called = true;
    if (item?.type === "message" && typeof item.id === "string" && Array.isArray(item.content) && item.content.some((part) => isPlain(part) && typeof part.text === "string" && part.text !== "")) announce.words?.(item.id);
    // A script held (holdScripts) is none of the model's that runs: no nested call is ever its.
    if (item?.type === "custom_tool_call" && item.name === "exec" && typeof item.call_id === "string" && !isHeld(item.input)) announce.exec(item.call_id, typeof item.input === "string" ? item.input : "");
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
    end: () => {
      announce.end();
      // One that could not be read to its end is not known to have broken off.
      over(!broken && !whole && !called);
    },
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

export { ANSWER_TOKENS_LEAST, REASONING_TOKENS_ALLOWED, addResponsesNote, limitResponsesOutput, responsesContentBytes, responsesEffort, responsesOutputAsked, responsesOutputLeast, responsesReasoningBytes, responsesReasoningHidden } from "@parcha/agentrun-kernel/host";

/** The error codes OpenAI gives a request on a ChatGPT plan past its limit, with status 429: its Responses API's, and the one
 *  Codex itself reads as the plan's limit (`usage_limit_reached`). */
const PLAN_LIMIT_ERRORS: ReadonlySet<string> = new Set(["usage_limit_exceeded", "usage_limit_reached", "subscription_sharing_usage_limit_exceeded"]);

/** The end of an answer's stream in the host's words, in place of the provider's own error (ProviderPolicy.finalEvent), with
 *  the run's code as its type. `invalid_prompt`: a code Codex ends its turn on in the error's message as it is
 *  (codex-api sse/responses_error.rs); on one it does not know, it asks again. */
const failedEvent = ({ message, code }: { message: string; code: string }): string =>
  `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { object: "response", status: "failed", error: { type: code, code: "invalid_prompt", message } } })}\n\n`;

/** A ChatGPT plan's 429 past its limit (PLAN_LIMIT_ERRORS, as the error's `code` or `type`): final, in PLAN_LIMIT_WORDS.
 *  Any other error goes through as it came (a 429 for the rate, which its client waits out and asks again). `planLimit`:
 *  the limit, by OpenAI's code for it, and when it resets only where the error says so (`resets_at`, Unix seconds): the
 *  code alone names no time, and may be a limit on this app's use, not the whole plan's. */
export function planLimitOf(status: number, body: string): { message: string; code: string; planLimit: PlanLimit } | undefined {
  if (status !== 429) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const error = isPlain(parsed) && isPlain(parsed.error) ? parsed.error : isPlain(parsed) ? parsed : undefined;
  const limit = [error?.code, error?.type].find((value): value is string => typeof value === "string" && PLAN_LIMIT_ERRORS.has(value));
  if (limit === undefined) return undefined;
  const resetsAt = error?.resets_at;
  return {
    message: PLAN_LIMIT_WORDS, code: PLAN_LIMIT_CODE,
    planLimit: { limit, status: "rejected", ...(typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0 && resetsAt < 1e11 ? { resetsAt: resetsAt * 1_000 } : {}) },
  };
}

/**
 * A stopped request's input as its provider counts it, asked at a LiteLLM gateway's Responses count
 * (`/v1/responses/input_tokens`, the request's own path with `/input_tokens`), for a request sent at a path ending in
 * `/responses` or `/chat/completions`. The count takes the request's model, its input (a Chat Completions request's
 * messages, which the Responses input admits as items), its instructions and its tools. Its answer is read only when the
 * provider itself counted (`litellm_count_source: "provider"`): the gateway's local estimate, or no source, is no
 * count, and the stop keeps its bound.
 */
export const responsesStoppedCounter: StoppedInputCounter = {
  path: (path) => {
    const sent = /^(.*)\/(?:responses|chat\/completions)$/.exec(path);
    return sent ? `${sent[1]}/responses/input_tokens` : undefined;
  },
  body: (body) => ({
    ...(typeof body.model === "string" ? { model: body.model } : {}),
    input: body.input ?? body.messages ?? [],
    ...(typeof body.instructions === "string" ? { instructions: body.instructions } : {}),
    ...(Array.isArray(body.tools) ? { tools: body.tools } : {}),
  }),
  tokensOf: (answer) => (isPlain(answer) && answer.litellm_count_source === "provider" && typeof answer.input_tokens === "number" ? answer.input_tokens : undefined),
};

/** A request a thread of Codex's asked: its input as it went on, and whether an answer to it broke off. */
interface Asked {
  readonly thread: string;
  readonly input: readonly unknown[];
  broke: boolean;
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
  // What each thread last asked, by the id Codex names it by, until an answer to it ends whole or makes a call: kept by a
  // policy that watches its answers (a session's).
  const lastAsked = new Map<string, Asked>();
  const askedWith = new WeakMap<object, Asked>(); // by the body the client sent, which `watch` is given too
  // Each thread's scripts, by the id Codex names it by, and the cell that ran when a request was asked.
  const scripts = new Map<string, ThreadScripts>();
  const runningAt = new WeakMap<ProxyRequestContext, string>();
  return {
    id: "codex",
    routes: CODEX_RESPONSES_ROUTES,
    addNote: addResponsesNote,
    keyOf(headers: IncomingHttpHeaders) {
      const auth = String(headers.authorization ?? "");
      return auth.startsWith("Bearer ") ? auth.slice(7) : "";
    },
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}`, ...(plan ? { originator: "agentrun" } : {}) }),
    apply(sent, _route, context) {
      const body = options.announce && context !== undefined && context.host === undefined ? asFirstSent(sent, context) : sent;
      // The live search, offered by the request, goes only while the host says web_search may run now: read before this
      // request is shaped, never once for the session. A read that fails offers none.
      const asking = search && options.searchAllowed && isPlain(body) && Array.isArray(body.tools) && body.tools.some((tool) => isPlain(tool) && tool.type === "web_search");
      const unclear = unclearAnswers(body, context);
      if (!asking && !unclear) return shaped(body, context, search, NONE_LOST);
      const searchNow = asking ? options.searchAllowed!().then((now) => now === true, () => false) : search;
      return Promise.all([searchNow, unclear ?? NONE_LOST]).then(([now, lost]) => shaped(body, context, now, lost));
    },
    usageOf: plan ? (text, body) => {
      const usage = tokensOf(text, body);
      return usage && { ...usage, billing: "plan" as const };
    } : tokensOf,
    ended,
    // Codex sends a call's arguments back as the model sent them. A script (its exec) is plain text: never counted.
    brokenCalls: (body) => responsesBrokenRow(body),
    taskOf: turnOf,
    ...(plan ? { finalError: planLimitOf, finalEvent: failedEvent } : {}),
    filtered,
    cut,
    ...(options.subagents ? { conversationFrom: (_body: Record<string, unknown>, context: ProxyRequestContext) => childThread(context) } : {}),
    watch: options.announce ? (thread?: string, body?: Record<string, unknown>) => {
      const announce = announceTo(thread);
      const asked = body && askedWith.get(body);
      const over = (askedAgain: boolean) => {
        if (asked && lastAsked.get(asked.thread) === asked) {
          if (askedAgain) asked.broke = true;
          else lastAsked.delete(asked.thread);
        }
        if (askedAgain) announce?.askedAgain?.(true);
      };
      // A summary's text is no message of the turn's: Codex never tells of it, so nothing may wait for it.
      return announce && watchResponse(body && isSummary(body) ? { ...announce, words: undefined } : announce, over);
    } : undefined,
    rewrite(context) {
      const cell = runningAt.get(context);
      return cell === undefined ? undefined : holdScripts(cell);
    },
    unwatched: options.announce ? (thread?: string) => announceTo(thread)?.failed() : undefined,
    modelOf: (body) => (typeof body.model === "string" ? body.model : undefined),
    // Codex resends its whole conversation; a long run's earlier reasoning and images grow it past the proxy's bound
    // without counting toward the context its compaction watches (fit.ts).
    fit: fitResponsesBody,
    outputAsked: responsesOutputAsked,
    outputLeast: responsesOutputLeast,
    effortOf: responsesEffort,
    reasoningHidden: (body) => responsesReasoningHidden(body, maxOutputTokens),
    reasoningBytesOf: responsesReasoningBytes,
    contentBytesOf: responsesContentBytes,
    contentTokensOf: responsesContentTokens,
    // A plan request is held at $0, so it is never counted. A body that offers the live search has no input bound
    // (below), and is never counted into one.
    ...(plan ? {} : {
      limitOutput: limitResponsesOutput,
      countInputLocally: (body: Record<string, unknown>, sealedOf?: (content: string) => SealedAnswer | undefined, tally?: SealedTally) => (search && Array.isArray(body.tools) && body.tools.some((tool) => isPlain(tool) && tool.type === "web_search") ? undefined : responsesLocalInputTokens(body, sealedOf, tally)),
      // Codex carries each answer's sealed reasoning back: it counts at what that answer's output billed.
      sealedIn: responsesSealedIn,
      // The vocabulary that count reads, read while the session starts, for a model it counts.
      ...(o200kModel(options.model) ? { prepare: o200kLoad } : {}),
      // A later request of the session, bounded by the earlier one its provider billed and the items it appends.
      inputAfter: responsesInputAfter,
      inputMark: responsesInputMark,
      inputAfterMark: responsesInputAfterMark,
      // What of it OpenAI is expected to read from its cache: the earlier request's whole input, in OpenAI's steps.
      cachedAfter: responsesCachedAfter,
      cachedAfterRecord: responsesCachedAfterRecord,
      // A follow-up's earlier input is read back from the cache almost whole, in a new process too.
      cachedAcrossTurns: 0.99,
      // A stop behind a LiteLLM gateway, whose stream gives its input only at its end: its input as the provider counts it.
      countStoppedInput: responsesStoppedCounter,
    }),
    // The content a web search feeds the model is billed as input, and neither it nor the searches one response runs has a
    // stated bound: a body that offers web search has no input bound (undefined), so its input is unmeasured (and never
    // counted into a number).
    serverInputOverhead: search ? (body) => {
      if (Array.isArray(body.tools) && body.tools.some((tool) => isPlain(tool) && tool.type === "web_search")) return undefined;
      return responsesInputOverhead(body);
    } : responsesInputOverhead,
  };

  /** `body`, a request of Codex's, as it goes on: after an answer to its thread's last request broke off, that request as
   *  it was sent, when `body` asks it again. */
  function asFirstSent(body: unknown, context: ProxyRequestContext): unknown {
    if (!isPlain(body) || !Array.isArray(body.input)) return body;
    const thread = String(context.headers?.["thread-id"] ?? "");
    const last = lastAsked.get(thread);
    const again = last?.broke ? sentAgain(body.input, last.input) : undefined;
    if (last?.broke && !again) announceTo(options.subagents ? childThread(context) : undefined)?.askedAgain?.(false);
    const asked: Asked = { thread, input: again ?? body.input, broke: again !== undefined };
    lastAsked.set(thread, asked);
    askedWith.set(body, asked);
    return again ? { ...body, input: again } : body;
  }
  /** The script that runs in the thread a request of Codex's is asked in; a request of the host's own is in none. */
  function runningIn(input: readonly unknown[], context: ProxyRequestContext | undefined): Running | undefined {
    if (context === undefined || context.host !== undefined) return undefined;
    const thread = String(context.headers?.["thread-id"] ?? "");
    const { running, now } = cellRunning(input, scripts.get(thread));
    scripts.set(thread, now);
    if (running) runningAt.set(context, running.cell);
    return running;
  }
  /** Of the answers in a request of Codex's that leave open whether their host exited, the ones known to have lost it: looked
   *  at now, before the model reads them. Undefined when the request holds none, or nothing here can tell. */
  function unclearAnswers(body: unknown, context: ProxyRequestContext | undefined): Promise<ReadonlySet<string>> | undefined {
    if (context?.host !== undefined || !isPlain(body) || !Array.isArray(body.input)) return undefined;
    const lost = announceTo(options.subagents ? childThread(context) : undefined)?.lost;
    if (!lost || !body.input.some((item) => isPlain(item) && unclearEnd(statusText(item)))) return undefined;
    // Codex's own answers alone: what a script notified in these words carries its exec's id too, while the script still runs.
    const answers = scriptAnswers(body.input);
    const open = body.input.flatMap((item) => (isPlain(item) && answers.has(item) && typeof item.call_id === "string" && unclearEnd(statusText(item)) ? [item.call_id] : []));
    return Promise.all(open.map(async (answer) => ((await lost(answer).catch(() => false)) ? [answer] : []))).then((each) => new Set(each.flat()));
  }
  function announceTo(thread: string | undefined): Announce | undefined {
    return thread === undefined ? options.announce : options.announceIn?.(thread);
  }

  /** The body the provider gets, the live search offered only when `searchNow`. */
  function shaped(body: unknown, context: ProxyRequestContext | undefined, searchNow: boolean, lost: ReadonlySet<string>): Record<string, unknown> {
    if (!isPlain(body)) throw new ProxyRefusal(400, "the body is not a JSON object");
    // The host's own request beside Codex's (ProxyRequestContext.host) offers its own client tools (a learned workflow
    // node's `submit`); every other rule is the session's, a provider-hosted tool refused as ever.
    const own = context?.host !== undefined ? sideToolNames(body.tools) : allowed;
    const announce = announceTo(options.subagents ? childThread(context) : undefined);
    if (context?.host === undefined && announce?.answered && Array.isArray(body.input)) {
      const answered = body.input.flatMap((item) => (isPlain(item) && item.type === "custom_tool_call_output" && typeof item.call_id === "string" ? [item.call_id] : []));
      if (answered.length > 0) announce.answered(answered);
    }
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
    if (out.tools !== undefined) out.tools = ownTools(out.tools, own, searchNow, options.subagents === true);
    // A sub-agent's own request is offered no sub-agent tools, so a session's sub-agents go one level deep (the setting's
    // one depth): Codex keeps that for a V1 model (max_depth) and not for a V2 one. Its client says so on every request of
    // a sub-agent's thread (x-openai-subagent, with x-codex-parent-thread-id for a spawned one).
    const child = options.collaboration === true && options.subagents !== true && subagentRequest(context);
    if (child && Array.isArray(out.tools)) out.tools = out.tools.filter((tool) => !subagentTool(tool));
    if (out.tool_choice !== undefined) out.tool_choice = toolChoice(out.tool_choice, own, searchNow);
    if (Array.isArray(out.input)) {
      if (options.sealedByOthers) out.input = withoutOthers(out.input, options.sealedByOthers);
      out.input = (out.input as unknown[]).map((item) => isPlain(item) && item.type === "tool_search_output" && Array.isArray(item.tools)
        ? { ...item, tools: item.tools.map(catalogOffer) } : item);
    }
    if (Array.isArray(out.input)) out.input = lostScriptsTold(out.input, lost);
    const running = Array.isArray(out.input) ? runningIn(out.input, context) : undefined;
    // Codex looks at its conversation's size between answers only, so what a script printed since the last one is whole in
    // its summary's request, however large. That request alone is held to the window: the conversation goes on from the
    // summary, so no later one carries these results.
    const room = context?.host === undefined && !subagentRequest(context) && isSummary(body) ? options.resultRoom?.() : undefined;
    if (room !== undefined) out.input = fitResponsesResults(out, room).input;
    if (Array.isArray(out.input) && out.input.some((item) => isPlain(item) && item.type === "additional_tools")) {
      // One script is live at a time. While one that yielded still runs, `exec` stays offered, as the tools open the request
      // and a provider's cache is lost from the first thing that changes; one the model writes then is held (`rewrite`). A
      // model that keeps writing them is offered `wait` alone until the script ends.
      const offerExec = running === undefined || running.held < HELD_MOST;
      out.input = out.input.map((item) => codeModeCarrier(item, offerExec, options.subagents === true || (options.collaboration === true && !child))).filter((item) => item !== undefined);
      // One `exec` is open at a time (the session's barrier for a code-mode call rests on it): a request with code mode in
      // its history is always sent with parallel calls off. Codex asks for them when it resumes such a thread on a model its
      // own catalog lacks (one a later release added), which it runs as a classic one. A classic request is as the CLI sent it.
      if (out.parallel_tool_calls !== undefined && typeof out.parallel_tool_calls !== "boolean") throw new ProxyRefusal(400, "parallel_tool_calls is not a boolean");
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
