// What OpenCode's model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host), written for
// AgentRun. OpenCode's `openai` provider is the AI SDK's OpenAI Responses client: `POST <baseURL>/responses`, streamed,
// with the session's key as a bearer token (the provider's credential is added by the proxy). Of its headers only
// `accept` is forwarded.
//
// A refusal says what kind of thing it refused, never a value from the request (the proxy reports it to the client). A
// body may carry only the keys the pinned build sends (test/fixtures/responses-request-*.json, recorded behind a scripted
// gateway), `store` is always false, `include` may ask only for the encrypted reasoning a stateless request replays, and
// the model is the session's. `max_output_tokens` is clamped, and under a spend cap limited further to what is left of
// the cap can buy (the host's ticket, through `limitOutput`). No tool the provider runs on its own passes (one is
// refused), and a function tool that is not one of the session's (`hands_<host tool>`, OpenCode's name for the adapter's
// MCP tools) is dropped, so the model is offered exactly the host's tools.
//
// Usage is read from the stream's `response.completed` (or `response.incomplete`), each `data:` line parsed as JSON on
// its own, never matched as text (codex's reader, the same Responses API). OpenAI counts cached tokens inside
// `input_tokens`; they are booked apart. The watch reads each `function_call` item of an answer before OpenCode has it:
// its call id, name and arguments, which tie the MCP call OpenCode makes next (it carries no call id) to the model's own.
import type { IncomingHttpHeaders } from "node:http";
import type { StepApi } from "@parcha/agentrun-harness-acp";
import { addResponsesNote, BROKEN_CALLS, lastObjectOf, limitResponsesOutput, ProxyRefusal, responsesBrokenRow, responsesContentBytes, responsesContentTokens, responsesEffort, responsesFiltered, responsesInputOverhead, responsesLocalInputTokens, responsesOutputAsked, responsesOutputLeast as responsesOutputLeastFor, responsesReasoningBytes, responsesReasoningHidden, responsesReportedCachedAfter, responsesSealedIn, type ProviderPolicy, type ProxyRoute, type ProxyUsage, unparsed } from "@parcha/agentrun-kernel/host";
import { goRules } from "./go.js";

/** The prefix OpenCode gives the adapter's MCP tools: the server is `hands`. */
export const TOOL_PREFIX = "hands_";

export const OPENCODE_RESPONSES_ROUTES: readonly ProxyRoute[] = Object.freeze([
  { method: "POST", path: "/v1/responses", headers: ["accept"] },
]);

/** The keys a Responses request from the pinned build may carry; anything else is refused. */
export const BODY_KEYS: ReadonlySet<string> = new Set(["model", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "store", "stream", "include", "prompt_cache_key", "max_output_tokens", "text", "temperature", "top_p"]);
/** What `include` may ask for: the encrypted reasoning a stateless request sends back on the next one. */
const INCLUDE = new Set(["reasoning.encrypted_content"]);
const TEXT_KEYS = new Set(["format", "verbosity"]);
const VERBOSITY = new Set(["low", "medium", "high"]);

/** A function call an answer carries, as the watch reads it. */
export interface WatchedCall {
  callId: string;
  /** The model's name for the tool (`hands_<host tool>`). */
  name: string;
  /** The arguments' JSON text, as the model wrote it. */
  arguments: string;
}

export interface OpenCodePolicyOptions {
  /** The session's model: the body's model is set to it. */
  model: string;
  /** The session's own tool names (the host's): only `hands_<name>` function tools pass. */
  tools: readonly string[];
  /** The most output tokens one request may ask for. Default 32 000. */
  maxOutputTokens?: number;
  /** The upstream is OpenCode Go (./go.ts): its usage is booked as the plan's (`billing: "plan"`) and never counted here,
   *  and a request the plan does not pay for ends the turn. */
  go?: boolean;
  /** Told of each function call an answer carries, before OpenCode has that part of the answer. */
  onCall?: (call: WatchedCall) => void;
  /** The drive uses its own project directory. The environment shown to the model names the
   * host's working directory, where the session's tools operate, and reports no repository. */
  directory?: { opened: () => string | undefined; shown: string };
}

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The input with each system or developer message's `<env>` lines naming `shown` where OpenCode wrote `opened`. */
function shownDirectory(input: unknown, opened: string, shown: string): unknown {
  if (!Array.isArray(input)) return input;
  const rewrite = (text: string): string => {
    const working = `\n  Working directory: ${opened}\n`;
    if (!text.includes(working)) return text;
    return text
      .split(working).join(`\n  Working directory: ${shown}\n`)
      .split(`\n  Workspace root folder: ${opened}\n`).join(`\n  Workspace root folder: ${shown}\n`)
      .split("\n  Is directory a git repo: yes\n").join("\n  Is directory a git repo: no\n");
  };
  return input.map((item) => {
    if (!isPlain(item) || (item.role !== "system" && item.role !== "developer")) return item;
    if (typeof item.content === "string") return { ...item, content: rewrite(item.content) };
    if (!Array.isArray(item.content)) return item;
    return { ...item, content: item.content.map((part) => (isPlain(part) && typeof part.text === "string" ? { ...part, text: rewrite(part.text) } : part)) };
  });
}

/** The session's own function tools, every other function dropped; a tool of any other kind is refused. */
function ownTools(tools: unknown, allowed: ReadonlySet<string>): unknown[] {
  if (!Array.isArray(tools)) throw new ProxyRefusal(400, "tools is not a list");
  const out: unknown[] = [];
  for (const tool of tools) {
    if (!isPlain(tool)) throw new ProxyRefusal(400, "a tool definition is not an object");
    if (tool.type !== "function") throw new ProxyRefusal(403, "a provider-hosted or unknown kind of tool is not offered to this session's model");
    if (typeof tool.name === "string" && allowed.has(tool.name)) out.push(tool);
  }
  return out;
}

function toolChoice(choice: unknown, allowed: ReadonlySet<string>): unknown {
  if (choice === "auto" || choice === "none" || choice === "required") return choice;
  if (isPlain(choice) && choice.type === "function" && typeof choice.name === "string" && allowed.has(choice.name)) return choice;
  throw new ProxyRefusal(400, "tool_choice names a mode or tool this session does not offer");
}

function textOptions(text: unknown): Record<string, unknown> {
  const refuse = (): never => { throw new ProxyRefusal(400, "text carries something other than a format and a verbosity"); };
  if (!isPlain(text) || !Object.keys(text).every((key) => TEXT_KEYS.has(key))) refuse();
  const { format, verbosity } = text as Record<string, unknown>;
  if (verbosity !== undefined && !(typeof verbosity === "string" && VERBOSITY.has(verbosity))) refuse();
  if (format !== undefined && !(isPlain(format) && (format.type === "text" || format.type === "json_schema"))) refuse();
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
  return { input: Math.max(0, input - cacheRead - cacheWrite), output, cacheRead, cacheWrite };
}

const PAID_END = new Set(["response.completed", "response.incomplete"]);

/** OpenCode tries the exact name first, then its lowercase spelling if offered. The MCP bridge
 *  and the step counter must agree on which calls can run. */
export function openCodeToolName(name: string, offered: ReadonlySet<string>): string {
  const lower = name.toLowerCase();
  return !offered.has(name) && offered.has(lower) ? lower : name;
}

/** The drive speaks streamed Responses only. OpenCode may add even a broken-off sentence to the next
 *  input, so identify retries by the turn. A whole answer starts a fresh count even on the same input. `blank` is told of
 *  an answer that ended cleanly with no words, no refusal and no call: it counts as one that gave nothing, and it fails
 *  no turn. */
export function openCodeSteps(
  isSummary: () => boolean,
  calls: (kind: "whole" | "cut" | "unrun") => void,
  answer: () => { refusal?: string },
  blank: () => void,
): StepApi {
  return {
    isStep: () => !isSummary(),
    inputOf: (body) => body.model,
    ends: /(?:^|[\r\n])event: ?response\.(?:completed|incomplete)[\r\n]|"type"\s*:\s*"response\.(?:completed|incomplete)"/,
    reads(body) {
      const offered = new Set<string>();
      if (Array.isArray(body.tools)) for (const tool of body.tools) {
        if (isPlain(tool) && typeof tool.name === "string") offered.add(tool.name);
      }
      const current = answer();
      // The finished item can repeat the streamed words, supply them alone, or omit them.
      // Keep one copy per output item until the provider confirms the answer is whole.
      const refusals = new Map<number, string>();
      // Spaces and newlines alone show the person nothing: they are no words.
      let words = false;
      let called: "whole" | "cut" | "unrun" | undefined;
      let useful = false;
      return (event) => {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
        let part: unknown;
        try {
          part = JSON.parse(data);
        } catch {
          return useful;
        }
        if (!isPlain(part)) return useful;
        // A model that declines answers too: its words come as a refusal part.
        const index = typeof part.output_index === "number" ? part.output_index : 0;
        if (typeof part.delta === "string" && part.delta) {
          if (part.type === "response.output_text.delta" && part.delta.trim()) words = true;
          if (part.type === "response.refusal.delta") refusals.set(index, (refusals.get(index) ?? "") + part.delta);
        }
        if (part.type === "response.output_item.done" && isPlain(part.item)) {
          const item = part.item;
          // A single whole call makes progress. Say "incomplete" only when all the calls were cut.
          if (item.type === "function_call" && called !== "whole") {
            if (typeof item.name !== "string" || !offered.has(openCodeToolName(item.name, offered))) called = "unrun";
            else if (unparsed(item.arguments)) called ??= "cut";
            else called = "whole";
          }
          if (item.type === "message" && Array.isArray(item.content)) {
            let refusal = "";
            for (const p of item.content) {
              if (!isPlain(p)) continue;
              if (p.type === "output_text" && typeof p.text === "string" && p.text.trim()) words = true;
              if (p.type === "refusal" && typeof p.refusal === "string") refusal += p.refusal;
            }
            if (refusal) refusals.set(index, refusal);
          }
        }
        if (part.type === "response.completed" || part.type === "response.incomplete") {
          const details = isPlain(part.response) ? part.response.incomplete_details : undefined;
          const reason = isPlain(details) ? details.reason : undefined;
          const said = [...refusals.values()].join("");
          const declined = said.trim() ? said : undefined;
          if (called) calls(called);
          else if (part.type === "response.completed" && reason == null && declined) current.refusal = declined;
          // OpenCode ends on length and the run decides what to do with the cut answer.
          if (reason === "max_output_tokens") useful = true;
          else if (reason === "tool_calls") useful = !!called;
          else useful = part.type === "response.completed" && reason == null && (words || !!declined || !!called);
          if (part.type === "response.completed" && reason == null && !words && !declined && !called) blank();
        }
        return useful;
      };
    },
  };
}

/** Whether the provider stopped the answer (its content filter, or a safety policy): the kernel's reading of a Responses
 *  answer's end, the one codex's policy uses too (responsesFiltered). */
export const filtered = responsesFiltered;

/** What a turn ends in when some of its last calls were not broken off but could not run for another reason. */
export const UNRUN_CALLS = "The model kept sending tool calls that can't be run. None of these calls was run. Try again in a few minutes.";

/** The row of broken calls at a request's end (ProviderPolicy.brokenCalls), and whether each of them was `cut` off.
 *  OpenCode sends a call whose arguments did not parse back in one of two forms. Denied its own tool `invalid`: under the
 *  tool's name, with their text as its one field, `value`; broken when that is a cut object and the request's own
 *  definition of the tool has no such field. Allowed it: as a call of `invalid`, with the tool and what was wrong. A call of
 *  a tool there is none of, or the model's own call of `invalid`, comes back so too. None of them runs anything, so the name
 *  counts, unless the request offers a tool of that name. A call with a wrong field keeps its tool's name, and is whole. */
export function brokenRow(body: Record<string, unknown>): { row: number; cut: boolean } {
  const tools = Array.isArray(body.tools) ? (body.tools as { name?: unknown; parameters?: { properties?: Record<string, unknown> } }[]) : [];
  const offered = (name: unknown) => tools.find((one) => one.name === name);
  let cut = true;
  const row = responsesBrokenRow(body, (call) => {
    const tool = offered(call.name);
    if (typeof call.arguments !== "string" || unparsed(call.arguments)) return false;
    const args = (call.arguments.trim() === "" ? {} : JSON.parse(call.arguments)) as Record<string, unknown> | null;
    if (call.name === "invalid" && tool === undefined) {
      // OpenCode's own words, and only for what the turn's end says: any others read as a call that could not run.
      cut &&= offered(args?.tool) !== undefined && /^Invalid input for tool \S+: JSON parsing failed/.test(String(args?.error));
      return true;
    }
    if (typeof args !== "object" || args === null || Object.keys(args).join() !== "value") return false;
    return tool !== undefined && !Object.hasOwn(tool.parameters?.properties ?? {}, "value") && String(args.value).trimStart().startsWith("{") && unparsed(args.value);
  });
  return { row, cut };
}

/** The usage of the response an answer ends with: its `response.completed` (or `response.incomplete`) event, each `data:`
 *  line parsed on its own, or a whole JSON body's; for a line the proxy's 64 KiB window cut, the last `"usage": {` object
 *  in the text, whatever its spacing (the kernel's `lastObjectOf`). Undefined, an unknown cost, when there is none. */
export function usageOf(text: string): ProxyUsage | undefined {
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
      found = isPlain(event.response) ? event.response.usage : undefined;
    }
  }
  if (ended) return usageFrom(found);
  const whole = text.trimStart();
  if (whole.startsWith("{")) {
    try {
      const body = JSON.parse(whole) as unknown;
      if (isPlain(body) && body.object === "response") return usageFrom(body.usage);
    } catch {}
  }
  return usageFrom(lastObjectOf(text, "usage"));
}

/** An event that is not whole by this many characters is not read. */
const EVENT_CAP = 4 * 1024 * 1024;

/** Reads an answer's server-sent events as they pass and tells `onCall` of each function call it carries. */
function watchCalls(onCall: (call: WatchedCall) => void): { chunk(text: string): void } {
  let line = "";
  let held = false;
  let data: string[] = [];
  let size = 0;
  let broken = false;
  const dispatch = () => {
    const text = data.join("\n");
    data = [];
    size = 0;
    if (!text.includes("function_call")) return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    const item = isPlain(event) && event.type === "response.output_item.done" && isPlain(event.item) ? event.item : undefined;
    if (item?.type === "function_call" && typeof item.call_id === "string" && typeof item.name === "string") {
      onCall({ callId: item.call_id, name: item.name, arguments: typeof item.arguments === "string" ? item.arguments : "{}" });
    }
  };
  const endLine = () => {
    const done = line;
    line = "";
    if (done === "") return dispatch();
    if (done.startsWith("data:")) {
      const value = done.slice(done.startsWith("data: ") ? 6 : 5);
      size += value.length + 1;
      if (size > EVENT_CAP) broken = true;
      else data.push(value);
    }
  };
  return {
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
          if (line.length > EVENT_CAP) broken = true;
        }
        if (broken) return;
      }
    },
  };
}

export { ANSWER_TOKENS_LEAST, REASONING_TOKENS_ALLOWED, limitResponsesOutput, responsesContentBytes, responsesEffort, responsesOutputAsked, responsesReasoningBytes, responsesReasoningHidden } from "@parcha/agentrun-kernel/host";

/** OpenCode budgets the whole effort allowance for each request. */
export function responsesOutputLeast(body: Record<string, unknown>): number {
  return responsesOutputLeastFor(body);
}

export function openCodePolicy(options: OpenCodePolicyOptions): ProviderPolicy {
  const allowed = new Set(options.tools.map((name) => `${TOOL_PREFIX}${name}`));
  const maxOutputTokens = options.maxOutputTokens ?? 32_000;
  return {
    id: "opencode",
    routes: OPENCODE_RESPONSES_ROUTES,
    // The spend cap's wrap-up note, as on Codex's route (the Responses API): one developer message after OpenCode's input.
    addNote: addResponsesNote,
    keyOf(headers: IncomingHttpHeaders) {
      const auth = String(headers.authorization ?? "");
      return auth.startsWith("Bearer ") ? auth.slice(7) : "";
    },
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply(body, _route, context) {
      if (!isPlain(body)) throw new ProxyRefusal(400, "the body is not a JSON object");
      // The host's own request beside OpenCode's (ProxyRequestContext.host) offers its own function tools (a learned
      // workflow node's `submit`); every other rule is the session's.
      const own: ReadonlySet<string> = context?.host !== undefined ? new Set(Array.isArray(body.tools) ? body.tools.filter((tool) => isPlain(tool) && tool.type === "function" && typeof tool.name === "string").map((tool) => (tool as { name: string }).name) : []) : allowed;
      const out: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(body)) {
        if (!BODY_KEYS.has(key)) throw new ProxyRefusal(400, "the body has a field the OpenCode policy does not allow");
        out[key] = value;
      }
      if (out.include !== undefined && (!Array.isArray(out.include) || !out.include.every((item) => typeof item === "string" && INCLUDE.has(item)))) {
        throw new ProxyRefusal(400, "include asks for an item the OpenCode policy does not allow");
      }
      if (out.stream !== undefined && typeof out.stream !== "boolean") throw new ProxyRefusal(400, "stream is not a boolean");
      if (out.reasoning !== undefined && !isPlain(out.reasoning)) throw new ProxyRefusal(400, "reasoning is not an object");
      if (out.text !== undefined) out.text = textOptions(out.text);
      if (out.tools !== undefined) out.tools = ownTools(out.tools, own);
      if (Array.isArray(out.tools) && out.tools.length === 0) {
        // No tool of the session's left: none is offered, and no choice of one.
        delete out.tools;
        delete out.tool_choice;
      }
      if (out.tool_choice !== undefined) out.tool_choice = toolChoice(out.tool_choice, own);
      const opened = context?.host === undefined ? options.directory?.opened() : undefined;
      if (opened !== undefined) out.input = shownDirectory(out.input, opened, options.directory!.shown);
      const asked = typeof out.max_output_tokens === "number" && out.max_output_tokens > 0 ? out.max_output_tokens : maxOutputTokens;
      return { ...out, model: options.model, store: false, max_output_tokens: Math.min(asked, maxOutputTokens) };
    },
    usageOf: options.go ? (text) => {
      const usage = usageOf(text);
      return usage && { ...usage, billing: "plan" as const };
    } : usageOf,
    ...(options.go ? goRules : {}),
    filtered,
    brokenCalls: (body) => brokenRow(body).row,
    brokenWords: (body) => (brokenRow(body).cut ? BROKEN_CALLS : UNRUN_CALLS),
    watch: options.onCall ? () => watchCalls(options.onCall!) : undefined,
    modelOf: () => options.model,
    // Under a spend cap the host admits each request with what is left can buy, which goes into max_output_tokens.
    outputAsked: responsesOutputAsked,
    outputLeast: responsesOutputLeast,
    effortOf: responsesEffort,
    limitOutput: limitResponsesOutput,
    // Its bytes less the escapes in the text it carries (codex's figure: the same Responses API), or the kernel's local
    // count when that is lower, on every route.
    serverInputOverhead: responsesInputOverhead,
    ...(options.go ? {} : { countInputLocally: responsesLocalInputTokens }),
    // OpenCode carries each answer's sealed reasoning back: it counts at what that answer's output billed.
    sealedIn: responsesSealedIn,
    // What the answer before it reported cached, on whichever provider the gateway reaches, never OpenAI's own rule.
    cachedAfter: responsesReportedCachedAfter,
    // A stop counts the content it streamed, not the wire, and the part of its reasoning budget that did not stream.
    reasoningHidden: (body) => responsesReasoningHidden(body, maxOutputTokens),
    reasoningBytesOf: responsesReasoningBytes,
    contentBytesOf: responsesContentBytes,
    contentTokensOf: responsesContentTokens,
  };
}
