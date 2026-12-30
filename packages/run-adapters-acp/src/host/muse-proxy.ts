// What Muse Code's model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host), and the
// proxy each Muse process is pointed at. Written for AgentRun.
//
// Muse Code 1.5.1 (`muse acp`) speaks the OpenAI Responses API to the `endpoint_transport.base_url` of its settings, with
// META_API_KEY as its bearer. Measured behind a recording origin (test/fixtures/muse-requests.json), with its toolset our
// MCP server's tools alone, it sends:
//  - `POST /v1/responses`, streamed, for each step of its turn: `x-tbh-agent-role: main`, its `prompt_cache_key`
//    `tbh:main:<session>`, its body MUSE_BODY_KEYS, and its tools one `namespace` entry, `mcp__<server>`, holding our
//    server's tools at this start. The model calls one as `mcp__<server>.<tool>` (museToolName);
//  - its summary of a conversation near its model's context limit, on the same route: `x-tbh-agent-role: summarizer`, a
//    step's body with the history whole and Muse's request for a summary last, not streamed. It goes to the model, checked
//    and booked as a step is, and Muse's next step carries the summary in place of what it summed up. Muse takes its text
//    alone: a call in it, of our tool or another, is never run (measured). Its history stays whole when the summary fails
//    or comes back empty, but it takes the text of one cut short for the whole: such a one is handed on with no text
//    (finishedSummary). Where it does not sum up from a step's body, Muse writes the conversation out in one message of
//    its own, with no tools, under the key `tbh:summarizer:<session>`: after two failed summaries in a row, and in a
//    session loaded again that already goes on from a summary (measured). It is held to the same rules;
//  - side calls on the same route, told apart by their role: its approval judge (`judge`, before each tool call in its
//    default permission mode) and its reminder observers (`reminder:<name>`), each offering the model Muse's own tools
//    (a `muse` namespace). Each is answered 400 here (MUSE_SIDE_REFUSED), never sent and never booked: Muse does not ask
//    one again, and its turn ends as it would have;
//  - `GET /muse-code/models` only where its settings carry no model catalog: answered here with the run's model alone.
// Anything else is refused: a call whose role is not one of those, a step with a parent thread (a sub-agent's), a step
// not streamed (its answer would reach Muse unwatched), a summary that asks to stream, a body key Muse 1.5.1 does not
// send, a content part of a type or with a key it does not send (PART_KEYS: no audio, no file, no URL the provider
// would fetch), a model that is not the session's, and any tool but our namespace holding the session's tools, never
// trimmed, so a Muse whose own tools came back on fails loudly. A step refused for its shape ends the run in the
// refusal's words (museRefusedWords).
// `store` is always false, `include` asks for the encrypted reasoning alone, and `max_output_tokens` is clamped. Of Muse's
// headers only `accept` goes on: its session, thread and role headers stay here.
//
// The answer is read as it streams (watch), each piece before it is written to Muse: an output item that is not a
// message, a reasoning item or a call of one of our tools ends the run. The proxy does not hold that piece back (the run
// ends after it is written), so it is not what keeps Muse from running such a call: Muse's toolset holds our tools alone,
// so it has no such tool to run, and in its default mode it asks before each call, which its adapter refuses for a call
// not ours. Usage is read from the stream's terminal response alone (`response.completed`, `response.incomplete` at the
// output limit, `response.failed`), each `data:` line parsed on its own: a usage another event carries counts none of
// the output after it, and a stream with no terminal response read whole (one cut short, or one whose terminal line is
// longer than the proxy keeps) books an unknown cost. Cached tokens are counted inside `input_tokens` and booked apart.
// A usage that reads no input is not the answer's own (every answered request reads its input), so it books an unknown
// cost, never $0. Its lines may end in CRLF, LF or a bare CR: each is read as LF before the kernel's readers split it.
// The proxy asks the session's booking (`AcpProxySession.models`) before each request it sends and books it once it
// answers, priced by the host's `price`, as every proxy-billed harness's proxy does.
import { randomBytes } from "node:crypto";
import { addResponsesNote, limitResponsesOutput, peerModeOf, ProxyRefusal, responsesContentBytes, responsesContentTokens, responsesEffort, responsesEnd, responsesFiltered, responsesInputAfter, responsesInputAfterMark, responsesInputMark, responsesInputOverhead, responsesOutputAsked, responsesOutputLeast, responsesReasoningBytes, responsesReasoningHidden, responsesReportedCachedAfter, startModelProxy, type ModelProxyOptions, type ProviderPolicy, type ProxyRequestContext, type ProxyRoute, type ProxyUsage } from "@parcha/agentrun-kernel/host";
import type { AcpProxySession } from "../adapter.js";
import { MCP_SERVER } from "../calls.js";
import { type FailingStep, failingStep, mayAskAgain, STEP_ENDS, type StepApi } from "./failing-step.js";

/** The keys every request of Muse 1.5.1's carries, and nothing else. */
export const MUSE_BODY_KEYS: ReadonlySet<string> = new Set(["include", "input", "instructions", "max_output_tokens", "model", "prompt_cache_key", "reasoning", "store", "stream", "tools"]);
/** What `include` may ask for: the encrypted reasoning Muse replays (`store` is false). */
const INCLUDE: ReadonlySet<string> = new Set(["reasoning.encrypted_content"]);
const REASONING_KEYS: ReadonlySet<string> = new Set(["effort", "summary"]);
const NAMESPACE_KEYS: ReadonlySet<string> = new Set(["type", "name", "description", "tools"]);
const FUNCTION_KEYS: ReadonlySet<string> = new Set(["type", "name", "description", "parameters", "strict"]);
/** The input items Muse's steps carry: messages, its model's calls of our tools and their results, its reasoning. */
const INPUT_ITEMS: ReadonlySet<string> = new Set(["message", "function_call", "function_call_output", "reasoning"]);
/** The output items a model's answer may hold, and nothing else: a `function_call` only of one of ours (museToolName). */
const ANSWER_ITEMS: ReadonlySet<string> = new Set(["message", "reasoning", "function_call"]);

/** The header Muse names a request's role in: `main` for its turn's steps, `judge` and `reminder:<name>` for its side
 *  calls. */
export const MUSE_ROLE_HEADER = "x-tbh-agent-role";
/** The header a request of a thread Muse started from another carries (a side call's, a sub-agent's). */
const PARENT_HEADER = "x-tbh-parent-thread-id";
/** The `prompt_cache_key` of a step of Muse's turn: `tbh:main:<session>`. */
const MAIN_CACHE_KEY = "tbh:main:";
/** The `prompt_cache_key` of a summary Muse asks with the conversation written out in one message: `tbh:summarizer:<session>`. */
const SUMMARY_CACHE_KEY = "tbh:summarizer:";
/** Whether a request is a summary of the written-out conversation, by its cache key. */
const isWrittenOut = (body: Record<string, unknown>): boolean => typeof body.prompt_cache_key === "string" && body.prompt_cache_key.startsWith(SUMMARY_CACHE_KEY);
/** What Muse is told when its written-out summary failed at the provider, or broke off. */
export const MUSE_SUMMARY_FAILED = "the summary was not made: the provider did not answer it";
/** The words a side call of Muse's is refused in, at 400. */
export const MUSE_SIDE_REFUSED = "a side call of Muse's (its approval judge, a reminder) is not sent: this session pays for its turn's steps alone";
/** The proxy's log line for each side call of Muse's it answered 400. */
export const MUSE_SIDE_LOGGED = "muse proxy: a side call of Muse's was answered 400, never sent nor booked";

/** The context Muse's catalog row gives the model in the recorded settings: what the models list answers it with. */
export const MUSE_CONTEXT_LIMIT = 1_007_997;
/** What a Muse request asks at most (`max_output_tokens`), and the default clamp. */
export const MUSE_MAX_OUTPUT_TOKENS = 128_000;

/** Our namespace as Muse offers it to its model: `mcp__` and our MCP server's name at this start. */
export const museNamespace = (server: string = MCP_SERVER): string => `mcp__${server}`;
/** A host tool's name as the model calls it: our namespace, a dot, the tool's. */
export const museToolName = (name: string, server: string = MCP_SERVER): string => `${museNamespace(server)}.${name}`;

/** The routes: the turn's steps, and Muse's models list answered here with `model` alone. */
export function museRoutes(model: string, contextLimit: number = MUSE_CONTEXT_LIMIT): readonly ProxyRoute[] {
  const listed = JSON.stringify({ schema_version: 1, provider_id: "meta", profile_id: "tbh", models: [{ model_id: model, display_label: model, is_default: true, context_limit: contextLimit }] });
  return Object.freeze([
    { method: "GET", path: "/muse-code/models", local: 200, localJson: listed },
    { method: "POST", path: "/v1/responses", headers: ["accept"] },
  ]);
}

export interface MusePolicyOptions {
  /** The session's model, as the gateway names it (`muse-spark-1.3`). */
  model: string;
  /** The session's host tools, by their names (AcpProxySession.tools): the only tools the model is offered. */
  tools: readonly string[];
  /** Our MCP server's name at this start (AcpProxySession.server). Default `agentrun`. */
  server?: string;
  /** The most output tokens one request may ask for. Default MUSE_MAX_OUTPUT_TOKENS, what Muse asks for. */
  maxOutputTokens?: number;
  /** The context limit the models list names. Default MUSE_CONTEXT_LIMIT. */
  contextLimit?: number;
  /** Told, as the watcher reads a piece of an answer (before the piece is written to Muse, though the run ends after it
   *  is), that the answer holds an output item not Muse's to have (straySaid's words). */
  onStray?: (words: string) => void;
  /** Told of each call of an answer once it is done: `whole`, or one whose arguments are not JSON, which Muse runs none of. */
  onCall?: (whole: boolean) => void;
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (status: number, message: string): never => {
  throw new ProxyRefusal(status, message);
};

/** A request's role, from its headers: `main` (a step of the turn), `summary` (Muse summing up a full conversation),
 *  `side` (the judge, a reminder), or undefined. */
function roleOf(headers: ProxyRequestContext["headers"]): "main" | "summary" | "side" | undefined {
  const role = headers?.[MUSE_ROLE_HEADER];
  if (role === "judge" || (typeof role === "string" && role.startsWith("reminder:"))) return "side";
  if (headers?.[PARENT_HEADER] !== undefined) return undefined;
  return role === "main" ? "main" : role === "summarizer" ? "summary" : undefined;
}

/** The parts a content list may hold, each with the keys it may carry and no other: text, the model's own text, an
 *  inline image, a reasoning summary. */
const PART_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  input_text: new Set(["type", "text"]),
  output_text: new Set(["type", "text", "annotations", "logprobs"]),
  input_image: new Set(["type", "image_url", "detail"]),
  summary_text: new Set(["type", "text"]),
};

/** A content list (a message's, a tool result's, a reasoning summary): a string, or parts of PART_KEYS alone, an image
 *  only inline (a data URL), never a URL, a file id or a file the provider would fetch, nor audio. */
function parts(content: unknown, where: string): void {
  if (content === undefined || typeof content === "string") return;
  if (!Array.isArray(content)) return refuse(400, `${where} must be a string or a list of parts`);
  for (const part of content as unknown[]) {
    if (!isPlain(part)) return refuse(400, `a part of ${where} must be an object`);
    const keys = typeof part.type === "string" && Object.hasOwn(PART_KEYS, part.type) ? PART_KEYS[part.type]! : undefined;
    if (!keys) return refuse(403, `${where} holds a part of a type Muse does not send`);
    if (Object.keys(part).some((key) => !keys.has(key))) refuse(403, `${where} holds a part with a key Muse does not send`);
    if (part.type === "input_image" && !(typeof part.image_url === "string" && part.image_url.startsWith("data:"))) refuse(403, `${where} holds an image the provider would fetch`);
  }
}

/** The tools a step offers: none, or exactly our namespace holding only the session's tools. */
function ourTools(tools: unknown, options: MusePolicyOptions): void {
  if (tools === undefined) return;
  if (!Array.isArray(tools)) return refuse(400, "tools must be a list");
  if (tools.length === 0) return;
  const [namespace, ...more] = tools as unknown[];
  if (more.length || !isPlain(namespace) || namespace.type !== "namespace" || namespace.name !== museNamespace(options.server)) refuse(403, "a tool this session does not have is offered: Muse's own tools must stay off");
  const ns = namespace as Record<string, unknown>;
  for (const key of Object.keys(ns)) if (!NAMESPACE_KEYS.has(key)) refuse(403, "the tools' namespace carries a key Muse does not send");
  if (!Array.isArray(ns.tools)) return refuse(400, "the namespace's tools must be a list");
  const allowed = new Set(options.tools);
  for (const tool of ns.tools as unknown[]) {
    if (!isPlain(tool) || tool.type !== "function" || typeof tool.name !== "string" || !allowed.has(tool.name)) refuse(403, "a tool this session does not have is offered: Muse's own tools must stay off");
    for (const key of Object.keys(tool as object)) if (!FUNCTION_KEYS.has(key)) refuse(403, "a tool carries a key Muse does not send");
  }
}

/** What Muse 1.5.1 tells its model where its own write and shell tools are off (`--disable-write`, `--disable-shell`), in
 *  the developer message that opens each request. The session's tools may well write files and run commands: a model
 *  told this says that the session is read-only and calls none of them. */
export const MUSE_READ_ONLY = `Filesystem writes are disabled for this session. Work read-only and report findings instead of writing files.
Shell execution is disabled for this session. Plan without running commands and use the read-only tools instead.`;
/** What its model is told in place of MUSE_READ_ONLY. */
export const MUSE_TOOLS_SAID = "Muse Code's own file and shell tools are off in this session. Use the tools you are offered for any file or command work.";

/** `input` with MUSE_READ_ONLY replaced in the developer message that opens it, and nothing else changed: the same words
 *  in a person's message, a tool's result or a later item stay. */
function toolsSaid(input: readonly unknown[]): unknown[] {
  const [first, ...rest] = input;
  if (!isPlain(first) || first.role !== "developer" || typeof first.content !== "string") return [...input];
  return [{ ...first, content: first.content.replace(MUSE_READ_ONLY, () => MUSE_TOOLS_SAID) }, ...rest];
}

/** The body the provider gets for a step of Muse's turn, or for its summary of a full conversation: checked, `store`
 *  off, the model the session's, the output clamped, MUSE_READ_ONLY replaced (toolsSaid). A side call is refused 400 (MUSE_SIDE_REFUSED); anything else that is
 *  not a step, 403. */
export function applyMuse(body: unknown, options: MusePolicyOptions, context?: ProxyRequestContext): Record<string, unknown> {
  const role = roleOf(context?.headers);
  if (role === "side") return refuse(400, MUSE_SIDE_REFUSED);
  if (role === undefined) return refuse(403, "not a step of Muse's turn: only its turn's steps and its summary are sent");
  if (!isPlain(body)) return refuse(400, "the body is not an object");
  for (const key of Object.keys(body)) if (!MUSE_BODY_KEYS.has(key)) refuse(403, "responses: a key Muse does not send is not allowed");
  const cacheKey = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : "";
  const writtenOut = role === "summary" && isWrittenOut(body);
  if (!writtenOut && !cacheKey.startsWith(MAIN_CACHE_KEY)) refuse(403, "not a step of Muse's turn: only its turn's steps and its summary are sent");
  if (writtenOut && body.tools !== undefined) refuse(403, "the pinned Muse offers no tools with a summary under its own key");
  if (body.model !== options.model) refuse(403, "the model is not this session's");
  if (body.instructions !== undefined && typeof body.instructions !== "string") refuse(400, "instructions must be a string");
  // A step's answer is watched as it streams (watchCalls): one not streamed would reach Muse unread. A summary's is one
  // JSON body, which Muse reads for its text alone.
  if (role === "main" && body.stream !== true) refuse(403, "the pinned Muse streams every step");
  if (role === "summary" && body.stream !== undefined && body.stream !== false) refuse(403, "the pinned Muse does not stream its summary");
  if (body.include !== undefined && !(Array.isArray(body.include) && body.include.every((item) => typeof item === "string" && INCLUDE.has(item)))) refuse(403, "include asks for an item this session does not send");
  if (body.reasoning !== undefined && !(isPlain(body.reasoning) && Object.keys(body.reasoning).every((key) => REASONING_KEYS.has(key)))) refuse(400, "reasoning carries something other than an effort and a summary");
  if (!Array.isArray(body.input)) refuse(400, "input must be a list");
  for (const item of body.input as unknown[]) {
    if (!isPlain(item) || typeof item.type !== "string" || !INPUT_ITEMS.has(item.type)) return refuse(403, "an input item of a kind Muse does not send");
    parts(item.content, "a message's content");
    parts(item.output, "a tool's result");
    parts(item.summary, "a reasoning summary");
  }
  ourTools(body.tools, options);
  return limitResponsesOutput({ ...body, input: toolsSaid(body.input as unknown[]), store: false }, options.maxOutputTokens ?? MUSE_MAX_OUTPUT_TOKENS);
}

/** The words a refusal ends the run in (ModelProxyOptions.onRefused): any but a side call's, which ends nothing, and that
 *  of a step that kept failing, which ends Muse's turn alone. */
export function museRefusedWords(refusal: { status: number; message: string }): string | undefined {
  if (refusal.message === MUSE_SIDE_REFUSED || STEP_ENDS.has(refusal.message)) return undefined;
  return `model_request_refused: the runner refused Muse's request before it was sent (${refusal.status}): ${refusal.message.slice(0, 200)}`;
}

/** Why an output item is not Muse's to have: a call of a tool not ours, or any item of a type ANSWER_ITEMS does not name
 *  (a call the provider runs, an approval request, a custom tool's call, a type the API adds later); undefined for a
 *  message, a reasoning item or a call of ours. */
function straySaid(item: unknown, ours: ReadonlySet<string>): string | undefined {
  const type = isPlain(item) && typeof item.type === "string" ? item.type : null;
  if (isPlain(item) && type === "function_call") return typeof item.name === "string" && ours.has(item.name) ? undefined : "the model called a tool this session does not have";
  if (type !== null && ANSWER_ITEMS.has(type)) return undefined;
  return `the model's answer holds an output item of type ${JSON.stringify(type).slice(0, 80)}, none of message, reasoning or a call of ours`;
}

/** An event that is not whole by this many characters is not read: the answer then ends the run, unread. */
const EVENT_CAP = 4 * 1024 * 1024;

const isJson = (text: unknown): boolean => {
  try {
    return typeof text === "string" && JSON.parse(text) !== undefined;
  } catch {
    return false;
  }
};

/** The output items an event names: its own, or the terminal response's. */
const itemsOf = (event: Record<string, unknown>): unknown[] => ("item" in event ? [event.item] : isPlain(event.response) && Array.isArray(event.response.output) ? event.response.output : []);

/** Whether an output item is a call, or a message with words. */
const saysOrCalls = (item: unknown): boolean =>
  isPlain(item) && (item.type === "function_call" || (item.type === "message" && Array.isArray(item.content) && item.content.some((part) => isPlain(part) && typeof (part.text ?? part.refusal) === "string" && (part.text ?? part.refusal) !== "")));

/** Reads an answer's server-sent events as they pass (each line ends in CRLF, LF or CR, as the format allows; an event is
 *  its `data:` lines, ended by a blank line, or by the answer's end): each output item an event names
 *  (`response.output_item.added` and `.done`, and the terminal response's output) is checked, and the first stray one
 *  is told once. Every event is parsed: an item type is never guessed from the event's text. Each call that is done is
 *  told with whether its arguments are JSON: Muse 1.5.1 runs none whose are not, an empty text among them, answers it
 *  itself, and asks its model again up to 16 times, each paid. */
function watchCalls(ours: ReadonlySet<string>, told: (words: string) => void, called?: (whole: boolean) => void): { chunk(text: string): void; end(): void } {
  let line = "";
  /** The last piece ended in CR: an LF that starts the next one ends no second line. */
  let afterCr = false;
  let data: string[] = [];
  let size = 0;
  let done = false;
  const stray = (why: string) => {
    if (done) return;
    done = true;
    told(`tool_refused: ${why}; the run ends.`);
  };
  const dispatch = () => {
    const text = data.join("\n");
    data = [];
    size = 0;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      return;
    }
    if (!isPlain(event)) return;
    for (const item of itemsOf(event)) {
      const why = straySaid(item, ours);
      if (why) return stray(why);
    }
    if (called && event.type === "response.output_item.done" && isPlain(event.item) && event.item.type === "function_call") called(isJson(event.item.arguments));
  };
  return {
    chunk(piece) {
      if (done || piece === "") return;
      const text = afterCr && piece.startsWith("\n") ? piece.slice(1) : piece;
      afterCr = piece.endsWith("\r");
      const lines = (line + text).split(/\r\n|\r|\n/);
      line = lines.pop() ?? "";
      if (line.length > EVENT_CAP) return stray("an event of the answer was too long to read");
      for (const one of lines) {
        if (one === "") dispatch();
        else if (one.startsWith("data:")) {
          size += one.length;
          if (size > EVENT_CAP) return stray("an event of the answer was too long to read");
          data.push(one.slice(one.startsWith("data: ") ? 6 : 5));
        }
        if (done) return;
      }
    },
    end() {
      if (done) return;
      if (line.startsWith("data:")) data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
      if (data.length) dispatch();
    },
  };
}

/** Muse's steps, for the count of their tries: they stream, where its summaries do not. */
export const MUSE_STEPS: StepApi = {
  isStep: (body) => body.stream === true,
  inputOf: (body) => body.input,
  ends: /(?:^|[\r\n])event: ?response\.(?:completed|incomplete)[\r\n]|"type": ?"response\.(?:completed|incomplete)"/,
  // Muse asks the same again after an answer with neither words nor a call (thoughts alone, too), and after one cut at its
  // output limit, words and all, each paid.
  reads: (_body, limit) => {
    let said = false;
    let cut = false;
    return (event) => {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
      try {
        const told: unknown = said && !data.includes("response.incomplete") ? undefined : JSON.parse(data);
        if (isPlain(told)) {
          cut ||= told.type === "response.incomplete";
          if (cut && isPlain(told.response) && isPlain(told.response.incomplete_details) && told.response.incomplete_details.reason === "max_output_tokens") limit();
          said ||= told.type === "response.output_text.delta" ? told.delta !== "" : itemsOf(told).some(saysOrCalls);
        }
      } catch {
        // No event of ours to read.
      }
      return said && !cut;
    };
  },
};
/** The proxy's log line when a step's next try is refused, as it kept failing (failingStep). */
export const MUSE_STEP_ENDED = "muse proxy: Muse's step kept failing at the provider; its next try is refused, and its turn ends";

/** The proxy's log line for a summary that did not finish, handed on with no text. */
export const MUSE_SUMMARY_UNFINISHED = "muse proxy: Muse's summary did not finish; it is handed on empty, so Muse keeps its history";

/** The proxy's fetch, with the text of a summary that did not finish left out: cut at the output limit, or stopped by the
 *  provider part way. Muse 1.5.1 puts what it says in place of the history it was to sum up, as if it were whole; one with
 *  no text it drops, and its history stays. A summary alone is answered in one JSON body (applyMuse); its status and its
 *  usage go on as they came, so it is booked as the provider billed it. */
export function finishedSummary(unfinished: () => void, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.ok || !response.body || /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) return response;
    const decoder = new TextDecoder();
    let text = "";
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk) {
        text += decoder.decode(chunk, { stream: true });
      },
      flush(controller) {
        text += decoder.decode();
        let said: unknown;
        try {
          said = JSON.parse(text);
        } catch {}
        if (isPlain(said) && said.status !== "completed") {
          text = JSON.stringify({ ...said, output: [] });
          unfinished();
        }
        controller.enqueue(new TextEncoder().encode(text));
      },
    }));
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(body, { status: response.status, statusText: response.statusText, headers });
  };
}

const tokenCount = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** `text` with each line ended by LF, as the kernel's readers split it (responsesEnd, responsesFiltered): an answer may
 *  end its lines in CRLF, LF or a bare CR, as server-sent events allow. */
const lf = (text: string): string => text.replace(/\r\n?/g, "\n");
/** The kernel's kept line starts, each split as `lf` splits the text: a start of a bare-CR answer holds several lines. */
const lfStarts = (starts: readonly string[]): string[] => starts.flatMap((start) => lf(start).split("\n"));

/** A Responses `usage` object as the proxy books it: the tokens read from the cache and, where it says them, those
 *  written to it, each out of `input_tokens` (which counts both), never more than it holds; its reasoning tokens (inside
 *  `output_tokens`) said beside it. None for one that reads no input: every answered request reads its input, so a zero
 *  one is not this answer's own count. */
function usageFrom(usage: unknown): ProxyUsage | undefined {
  if (!isPlain(usage)) return undefined;
  const input = tokenCount(usage.input_tokens);
  const output = tokenCount(usage.output_tokens);
  if (input === undefined || output === undefined || input === 0) return undefined;
  const details = isPlain(usage.input_tokens_details) ? usage.input_tokens_details : {};
  const cacheRead = Math.min(tokenCount(details.cached_tokens) ?? 0, input);
  const written = tokenCount(details.cache_write_tokens);
  const cacheWrite = Math.min(written ?? 0, input - cacheRead);
  const reasoning = tokenCount(isPlain(usage.output_tokens_details) ? usage.output_tokens_details.reasoning_tokens : undefined);
  return { input: input - cacheRead - cacheWrite, output, cacheRead, ...(written === undefined ? {} : { cacheWrite }), ...(reasoning === undefined ? {} : { reasoning }) };
}

/** The most characters of an answer's end kept, its terminal line among them: that line repeats the request's
 *  instructions and tools (80,000 to 90,000 characters with two tools, measured) beside the whole output. */
const MUSE_USAGE_WINDOW = 2 * 1024 * 1024;

/** The statuses a response ends in: only a response in one of them counts the whole answer. */
const ENDED: ReadonlySet<unknown> = new Set(["completed", "incomplete", "failed"]);

/** The usage a Responses answer reports at its end, from its terminal response alone: a usage any other event carries
 *  (`response.in_progress` may) counts none of the output streamed after it. None, an unknown cost, where no terminal
 *  response is read whole: a stream cut short, or a terminal line longer than the proxy keeps. */
export function museUsage(answer: string): ProxyUsage | undefined {
  const end = responsesEnd(lf(answer), [], false);
  return isPlain(end) && ENDED.has(end.status) ? usageFrom(end.usage) : undefined;
}

/** Whether the provider cut the answer at its output limit (`incomplete`, `max_output_tokens`), with the output it said. */
function cut(text: string, lineStarts: readonly string[] = []): { outputTokens?: number } | undefined {
  const end = responsesEnd(lf(text), lfStarts(lineStarts), false);
  if (!(isPlain(end) && end.status === "incomplete" && isPlain(end.incomplete_details) && end.incomplete_details.reason === "max_output_tokens")) return undefined;
  const output = isPlain(end.usage) ? tokenCount(end.usage.output_tokens) : undefined;
  return output === undefined ? {} : { outputTokens: output };
}

/** Muse's provider policy for one session. */
export function musePolicy(options: MusePolicyOptions): ProviderPolicy {
  const most = options.maxOutputTokens ?? MUSE_MAX_OUTPUT_TOKENS;
  const ours = new Set(options.tools.map((name) => museToolName(name, options.server)));
  return {
    id: "muse-responses",
    routes: museRoutes(options.model, options.contextLimit),
    keyOf: (headers) => {
      const auth = String(headers.authorization ?? "");
      return auth.startsWith("Bearer ") ? auth.slice(7) : "";
    },
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (body, _route, context) => applyMuse(body, options, context),
    // Muse's summary of a full conversation is no step of the turn, and alone does not stream (applyMuse): the host's
    // one-time note waits for the next step, and what the run keeps for its answer is not spent on it.
    answers: (body) => body.stream === true,
    usageOf: museUsage,
    usageWindow: MUSE_USAGE_WINDOW,
    // Muse 1.5.1 asks a main step again for minutes on a 400 (5 times in 24 s, each wait longer), and the turn, so a run
    // paused at its cap, waits for it. It ends its turn on the first 402, in the refusal's words.
    refusedStatus: 402,
    // It asks a written-out summary again for minutes on a 408, 409, 429, a 5xx, a 400 whose error is not typed
    // `invalid_request_error`, or an answer that breaks off (each of those paid), its turn waiting. On a 402 it goes on at
    // once with its history whole, as it does after its other summary fails, and its next message asks for a summary again.
    failedAnswer: (status, body, errorType) => (mayAskAgain(status, errorType) && isWrittenOut(body) ? MUSE_SUMMARY_FAILED : undefined),
    filtered: (text, lineStarts) => responsesFiltered(lf(text), lfStarts(lineStarts)),
    cut,
    watch: options.onStray ? () => watchCalls(ours, options.onStray!, options.onCall) : undefined,
    // A byte-level BPE token covers at least a byte: the body's bytes bound its input, less the escapes JSON adds to the
    // text the model reads. Meta's tokenizer is not o200k_base, so nothing is counted locally.
    serverInputOverhead: responsesInputOverhead,
    inputAfter: responsesInputAfter,
    // The same, for a process with no answer of its own yet, from the records' last one.
    inputMark: responsesInputMark,
    inputAfterMark: responsesInputAfterMark,
    cachedAfter: responsesReportedCachedAfter,
    // Of a follow-up's input in a new process, the share Meta reads from its cache: measured over the first requests of
    // later turns within the cache's time, those that missed it counted in.
    cachedAcrossTurns: 0.68,
    outputAsked: responsesOutputAsked,
    outputLeast: responsesOutputLeast,
    effortOf: responsesEffort,
    reasoningHidden: (body) => responsesReasoningHidden(body, most),
    reasoningBytesOf: responsesReasoningBytes,
    contentBytesOf: responsesContentBytes,
    contentTokensOf: responsesContentTokens,
    limitOutput: limitResponsesOutput,
    addNote: addResponsesNote,
  };
}

/** The provider Muse's requests go to through the proxy. */
export interface MuseProvider {
  /** Its base: a gateway's, which serves `/v1/responses`. */
  origin: string;
  /** The provider key, read per request in this process. It never reaches Muse. */
  credential: () => Promise<string | undefined> | string | undefined;
  /** Headers sent with every model request (a gateway's spend tags): Muse can neither set nor override them. */
  headers?: Readonly<Record<string, string>>;
  /** The upstream is a LiteLLM gateway, as the host's configuration says (ModelProxyOptions.gateway). */
  gateway?: "litellm";
}

export interface MuseProxyOptions {
  /** The run's model, as the gateway names it. */
  model: string;
  provider: MuseProvider;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  maxOutputTokens?: number;
  /** The context limit its models list names. Default MUSE_CONTEXT_LIMIT. */
  contextLimit?: number;
  /** How long a step may keep failing before its next try is refused. Default STEP_FAILING_MS. */
  stepFailingMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** The fetch the proxy forwards with (a test's recorder); absent, the network. */
  fetch?: typeof fetch;
}

/** One Muse process's proxy: the variable that holds its key, the base URL its settings name (`<proxy>/v1`), and its close. */
export interface MuseProxyStarted {
  env: Record<string, string>;
  baseUrl: string;
  close(): Promise<void>;
  failed(): string | undefined;
  /** Why a turn Muse ended well gave nothing (FailingStep.nothing). */
  nothing(): string | undefined;
  /** A turn begins (FailingStep.begin). */
  begin: FailingStep["begin"];
  admit(pid: number): void;
}

/** The proxy option for a Muse adapter (`acpAdapter`'s `proxy`): each Muse process gets a model proxy of its own, on the
 *  session's booking, with META_API_KEY the proxy's own key for the session, never the provider's; its settings name
 *  `baseUrl` (plain http on loopback). A stray call, a step refused for its shape, a provider stop on its content filter
 *  or the proxy's final answer ends the drive. */
export function museProxy(options: MuseProxyOptions): (session: AcpProxySession) => Promise<MuseProxyStarted> {
  return async (session) => {
    const halt = (words: string) => session.halt(new Error(words));
    const steps = failingStep({ api: MUSE_STEPS, ...(options.log ? { log: options.log } : {}), ...(session.step ? { told: session.step } : {}), ...(options.stepFailingMs === undefined ? {} : { failingMs: options.stepFailingMs }) });
    const counted = (policy: ProviderPolicy): ProviderPolicy => ({
      ...policy,
      apply: async (body, route, context) => {
        const applied = await policy.apply(body, route, context);
        const words = steps.refused(applied);
        return words === undefined ? applied : refuse(402, words);
      },
    });
    const proxy = await startModelProxy({
      policy: counted(musePolicy({ model: options.model, tools: session.tools, onStray: halt, onCall: steps.call, ...(session.server ? { server: session.server } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(options.contextLimit ? { contextLimit: options.contextLimit } : {}) })),
      hooks: session.models,
      ...(session.turn ? { turn: session.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.price ? { price: options.price } : {}),
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
      ...(options.log ? { log: options.log } : {}),
      fetch: steps.fetch(finishedSummary(() => options.log?.(MUSE_SUMMARY_UNFINISHED, {}), options.fetch)),
      onFiltered: halt,
      onFinal: halt,
      onRefused: (refusal) => {
        const words = museRefusedWords(refusal);
        if (words) halt(words);
        else if (STEP_ENDS.has(refusal.message)) options.log?.(MUSE_STEP_ENDED, {});
        // A side call ends nothing, but each is said: a Muse that asks its judge or a reminder again shows here.
        else options.log?.(MUSE_SIDE_LOGGED, { status: refusal.status });
      },
      // The key is in Muse's environment, which every process of its user can read: the proxy checks that it comes from
      // the Muse process (admit), never from its children (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(process.env), ...(session.runId !== undefined ? { session: session.runId } : {}) },
    }, randomBytes(32).toString("base64url"));
    return { env: { META_API_KEY: proxy.key }, baseUrl: `${proxy.url}/v1`, close: () => (steps.close(), proxy.close()), failed: steps.failed, nothing: steps.nothing, begin: steps.begin, admit: (pid) => proxy.admitProcess(pid) };
  };
}
