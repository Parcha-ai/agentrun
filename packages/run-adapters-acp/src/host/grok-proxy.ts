// What Grok Build's model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host), and what
// its answers may ask Grok to run. Written for AgentRun.
//
// Grok Build (2.0.25) with a model of its own (a `[model.<id>]` table, `api_backend = "messages"`) speaks Anthropic's
// Messages API to that table's base_url, with the key its `env_key` names as both `x-api-key` and a bearer token. Its
// agent host, a process below Grok's own, sends every request. Measured behind a recording origin, with the agent file
// that keeps only the MCP tools (the recipe), it sends:
//  - `GET /v1/models` once a session: answered here with the session's model alone, never forwarded;
//  - each step of a turn as a streamed `POST /v1/messages` offering GetMcpTools and CallMcpTool, the two tools our MCP
//    server's tools are reached through. One that offers any other tool is refused, never trimmed: Grok's built-ins
//    mean it runs without our agent file, and a new tool is seen before it is trusted;
//  - three side calls of its own (GROK_SIDE_CALLS): a session title, a one-line summary of each answer, and a later
//    title. Each is answered here with a 400, never forwarded or booked: Grok asks none of them again, and goes on;
//  - its summary of a turn near the model's window (GROK_COMPACTION): one user message, no tools. It goes to the model,
//    booked as any step: refused, Grok goes on from a cut of its own.
// No anthropic-beta value was seen, so any is refused. A body may carry only the keys Grok sends and the API's own
// sampling ones; its model is the session's, it streams, and `max_tokens` is clamped.
//
// An answer is read as it streams: each tool call is held until its block ends, then checked. GetMcpTools passes, and
// CallMcpTool when it names this start's MCP server and one of the session's tools. Any other call (a built-in the model
// names though it was never offered, another server, a tool the session lacks) reaches Grok renamed to a tool it does
// not have (GROK_REFUSED_TOOL) with no input: nothing runs, and Grok tells its model the tool is not there. Every
// event is passed on rewritten whole, so Grok reads exactly what was checked.
//
// The proxy asks the session's booking before each paid request and books it once it answers, priced by the host's
// `price`, as Goose's does (goosePolicy, whose reading of usage, limits and notes this policy keeps).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { messagesBrokenRow, messagesCachedAfter, outputBeganIn, peerModeOf, ProxyRefusal, startModelProxy, type ModelProxyOptions, type ProviderPolicy, type ProxyUsage, wordsErrorOf } from "@parcha/agentrun-kernel/host";
import { wholeMessages } from "@parcha/agentrun-kernel/process";
import type { CutSpan } from "@parcha/agentrun-kernel";
import { MCP_SERVER } from "../calls.js";
import type { AcpProxy, AcpProxySession } from "../adapter.js";
import { deltaBytesOf, deltaTokensOf, goosePolicy, gooseRoutes, gooseUsage, type GooseProvider } from "./goose-proxy.js";
import { STEP_CALLS_UNREAD, STEP_FAILED_CODE, failingStep, type StepApi } from "./failing-step.js";

/** The two tools Grok reaches MCP servers through, the only ones its model is offered. */
export const GROK_MCP_TOOLS: readonly string[] = Object.freeze(["GetMcpTools", "CallMcpTool"]);

/** Grok's own side calls, as recorded: the tools each offers and how its system prompt starts. */
export const GROK_SIDE_CALLS: readonly { readonly name: string; readonly tools: readonly string[]; readonly system: string }[] = Object.freeze([
  { name: "title", tools: ["session_title"], system: "You are tasked with generating the session title." },
  { name: "summary", tools: [], system: "Write an ultra-short dashboard line that captures the AGENT'S REPLY" },
  { name: "later title", tools: [], system: "Generate a session title for the conversation in <conversation></conversation>." },
]);

/** How the system prompt of Grok's summary of a conversation near its model's window starts, as recorded. */
export const GROK_COMPACTION = "You are an intelligent assistant, tasked with summarizing the following conversation.";

/** The name a refused tool call reaches Grok under: no tool of Grok's. */
export const GROK_REFUSED_TOOL = "agentrun_refused_call";
/** The name a call whose input came broken off reaches Grok under: no tool of Grok's either, so nothing runs. Grok answers
 *  it itself ("Tool not found"); the model is told what happened in that result's place (tellUnread). Grok
 *  2.0.25 ends a turn by itself, in "Invalid params", on the third answer in a row that holds one. */
export const GROK_UNREAD_TOOL = "agentrun_unread_call";
/** What the model is told of such a call, and from the second answer in a row that held one. */
export const GROK_UNREAD = "This tool call ended too early and NOTHING RAN. Send the whole call again. If its command ends in &, put something after it, for example a new line and `echo started`.";
export const GROK_UNREAD_AGAIN = `${GROK_UNREAD} It has now happened more than once in a row, so write the call another way: shorter, or with its parts in another order.`;
/** What a turn ends in when Grok ended it itself after calls the session cannot run (GROK_REFUSED_TOOL). */
export const GROK_REFUSED_ENDED = "The model kept sending tool calls that can't be run. None of these calls was run. Try again in a few minutes.";

/** The variables each Grok start gets from its proxy: the two its model table reads (`base_url = "${AGENTRUN_PROXY_URL}"`,
 *  `env_key = "AGENTRUN_PROXY_KEY"`), the proxy's base, with the API's `/v1`, and the session's key (Grok expands a
 *  variable in its config); and the socket its agent host listens on, which Grok takes as written. */
export const GROK_PROXY_ENV = Object.freeze({ url: "AGENTRUN_PROXY_URL", key: "AGENTRUN_PROXY_KEY", socket: "GROK_AGENT_HOST_SOCKET" });

/** The folder of a Grok start's agent host socket is this and 16 hex digits, the socket `daemon.sock` in it. */
export const GROK_SOCKETS = "/tmp/agentrun-grok-";

/** The keys a request may carry: exactly those Grok 2.0.25 was recorded sending. */
const KEYS: ReadonlySet<string> = new Set(["model", "messages", "system", "max_tokens", "stream", "tools", "tool_choice"]);
type Blocks = Readonly<Record<string, ReadonlySet<string>>>;
/** The content blocks Grok 2.0.25 was recorded sending (turns of up to eight tool steps, a picture, an error, a refused
 *  call, calls side by side, a second turn), by where each sits and the keys it may carry. A cache mark goes only where
 *  Grok puts one: on the system prompt's text, and on the last block of each of the last two user messages. */
const SYSTEM_BLOCKS: Blocks = { text: new Set(["type", "text", "cache_control"]) };
const USER_BLOCKS: Blocks = { text: new Set(["type", "text", "cache_control"]), tool_result: new Set(["type", "tool_use_id", "content", "cache_control"]) };
const ASSISTANT_BLOCKS: Blocks = {
  thinking: new Set(["type", "thinking", "signature"]),
  redacted_thinking: new Set(["type", "data"]),
  text: new Set(["type", "text"]),
  tool_use: new Set(["type", "id", "name", "input"]),
};
/** A tool result's content, when it is a list: text, and an image inline. */
const RESULT_BLOCKS: Blocks = { text: new Set(["type", "text"]), image: new Set(["type", "source"]) };
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/** The keys of a tool Grok offers (no `type`: a provider-hosted tool has one), of a message and of its tool choice. */
const TOOL_KEYS: ReadonlySet<string> = new Set(["name", "description", "input_schema"]);
const MESSAGE_KEYS: ReadonlySet<string> = new Set(["role", "content"]);
const CHOICE_KEYS: ReadonlySet<string> = new Set(["type"]);
/** The Messages API version Grok sends. */
const API_VERSION = "2023-06-01";
const SOURCE_KEYS: ReadonlySet<string> = new Set(["type", "media_type", "data"]);
const CACHE_KEYS: ReadonlySet<string> = new Set(["type"]);
/** The events of a Messages stream: any other is dropped. */
const STREAM_EVENTS: ReadonlySet<string> = new Set(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop", "ping", "error"]);
/** The keys of a CallMcpTool call's input. */
const CALL_KEYS: ReadonlySet<string> = new Set(["server", "toolName", "description", "arguments"]);

export interface GrokPolicyOptions {
  /** The session's model. */
  model: string;
  /** The session's host tools, by their names (`spec.tools`). */
  tools: readonly string[];
  /** Our MCP server's name at this start (AcpProxySession.server). Default `agentrun`. */
  server?: string;
  /** The most output tokens one request may ask for. Default 128 000, what Grok asks for. */
  maxOutputTokens?: number;
  /** How the provider takes its credential. Default `x-api-key`. */
  auth?: "x-api-key" | "bearer";
}

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (status: number, message: string): never => {
  throw new ProxyRefusal(status, message);
};
/** Whether `value` is an object holding no key outside `keys`. */
const only = (value: unknown, keys: ReadonlySet<string>): value is Record<string, unknown> => isPlain(value) && Object.keys(value).every((key) => keys.has(key));
const textOf = (content: unknown): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (isPlain(b) && typeof b.text === "string" ? b.text : "")).join("") : "");

/** A content list: a list of the blocks Grok sends at `where` (`allowed`), each with its own keys alone. */
function blocks(content: unknown, where: string, allowed: Blocks): void {
  if (!Array.isArray(content)) return refuse(403, `${where} is not a list of blocks, as Grok sends it`);
  for (const block of content as unknown[]) {
    if (!isPlain(block) || typeof block.type !== "string") return refuse(400, `a block in ${where} must be an object with a type`);
    const type = block.type;
    const keys = Object.hasOwn(allowed, type) ? allowed[type] : undefined;
    if (!keys) return refuse(403, `${where} holds a block of a type this session does not send there`);
    if (!only(block, keys)) refuse(403, `${where} holds a ${type} block with a key Grok does not send`);
    if (block.cache_control !== undefined && !(only(block.cache_control, CACHE_KEYS) && block.cache_control.type === "ephemeral")) refuse(403, `${where} holds a cache mark Grok does not send`);
    if (type === "image") {
      const source = block.source;
      if (!only(source, SOURCE_KEYS) || source.type !== "base64" || typeof source.media_type !== "string" || !IMAGE_TYPES.has(source.media_type) || typeof source.data !== "string") refuse(403, `${where} holds an image Grok does not send`);
    }
    // A result's content is a list, or its text alone (Grok's own "Tool not found").
    if (type === "tool_result" && typeof block.content !== "string") blocks(block.content, "a tool result's content", RESULT_BLOCKS);
  }
}

/** Which of Grok's side calls `body` is, by the tools it offers and how its system prompt starts, or undefined. */
export function grokSideCall(body: Record<string, unknown>): string | undefined {
  const tools = Array.isArray(body.tools) ? body.tools.map((t) => (isPlain(t) ? t.name : undefined)) : [];
  const system = textOf(body.system);
  return GROK_SIDE_CALLS.find((call) => system.startsWith(call.system) && tools.length === call.tools.length && call.tools.every((name, i) => tools[i] === name))?.name;
}

/** The body the provider gets: a turn's step as Grok sent it, or Grok's summary of the conversation, its
 *  model the session's, `max_tokens` clamped. A side call is answered with a 400; anything else Grok does not send is refused. */
export function applyGrok(sent: unknown, options: GrokPolicyOptions): Record<string, unknown> {
  if (!isPlain(sent)) return refuse(400, "the body is not an object");
  // Grok's summary offers no tools and names a temperature, the API's own default: left out here.
  const { temperature, ...rest } = sent;
  const summing = temperature === 1 && sent.tools === undefined && sent.tool_choice === undefined && Array.isArray(sent.messages) && sent.messages.length === 1 && sent.messages[0]?.role === "user" && textOf(sent.system).startsWith(GROK_COMPACTION);
  const body = summing ? rest : sent;
  const side = grokSideCall(body);
  if (side) refuse(400, `Grok's ${side} side call is not sent to the model`);
  for (const key of Object.keys(body)) if (!KEYS.has(key)) refuse(403, "messages: a key Grok does not send is not allowed");
  if (body.model !== options.model) refuse(403, "the model is not this session's");
  if (body.stream !== true) refuse(403, "the pinned Grok streams every request");
  if (!Array.isArray(body.messages)) refuse(400, "messages must be a list");
  for (const message of body.messages as unknown[]) {
    if (!only(message, MESSAGE_KEYS) || (message.role !== "user" && message.role !== "assistant")) return refuse(403, "a message holds a key or a role Grok does not send");
    blocks(message.content, `a${message.role === "user" ? " user" : "n assistant"} message's content`, message.role === "user" ? USER_BLOCKS : ASSISTANT_BLOCKS);
  }
  blocks(body.system, "system", SYSTEM_BLOCKS);
  const most = options.maxOutputTokens ?? 128_000;
  const asked = typeof body.max_tokens === "number" && Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : most;
  const max_tokens = Math.min(asked, most);
  if (summing) return { ...body, max_tokens };
  if (!Array.isArray(body.tools)) return refuse(403, "a request with no tools is not one the pinned Grok sends");
  for (const tool of body.tools as unknown[]) {
    if (!isPlain(tool) || typeof tool.name !== "string") return refuse(400, "a tool must be an object with a name");
    if (!only(tool, TOOL_KEYS)) refuse(403, "a tool holds a key Grok does not send (a provider-hosted tool has a type)");
  }
  const names = (body.tools as { name: string }[]).map((t) => t.name);
  if (names.length !== GROK_MCP_TOOLS.length || !GROK_MCP_TOOLS.every((name) => names.includes(name))) refuse(403, "the tools offered are not Grok's MCP tools alone: a tool this session does not have is offered");
  const choice = body.tool_choice;
  if (choice !== undefined && !(only(choice, CHOICE_KEYS) && choice.type === "auto")) refuse(403, "tool_choice is not the one Grok sends, {\"type\":\"auto\"}");
  return { ...tellUnread(body), max_tokens };
}

/** `body` with the result of each call that came broken off in our words. Read from the conversation alone, so each later
 *  request says the same of the same call, a new process's too. */
function tellUnread(body: Record<string, unknown>): Record<string, unknown> {
  const unread = (block: Record<string, unknown>) => block.name === GROK_UNREAD_TOOL;
  let ids = new Set<unknown>();
  let told = false;
  const messages = (body.messages as { role: string; content: Record<string, unknown>[] }[]).map((message, at, all) => {
    if (!Array.isArray(message.content)) return message; // no request of Grok's: refused as such after this
    if (message.role === "assistant") ids = new Set(message.content.filter((block) => block.type === "tool_use" && unread(block)).map((block) => block.id));
    const ours = (block: Record<string, unknown>) => block.type === "tool_result" && ids.has(block.tool_use_id);
    if (message.role === "assistant" || !message.content.some(ours)) return message;
    told = true;
    const text = messagesBrokenRow({ messages: all.slice(0, at) }, unread) > 1 ? GROK_UNREAD_AGAIN : GROK_UNREAD;
    return { ...message, content: message.content.map((block) => (ours(block) ? { ...block, content: [{ type: "text", text }] } : block)) };
  });
  return told ? { ...body, messages } : body;
}

/** The most bytes Grok shows of a list before it files the rest. */
const GROK_LIST_BYTES = 12_000;

/** Every listed tool by name, a line each, with the start of its description as far as those fit. Names come first: a
 *  tool the model has no name for is one it cannot ask for. Only names that do not fit themselves are counted. */
function grokToolLines(listing: NonNullable<AcpProxySession["listing"]>, models: AcpProxySession["models"]): string {
  const rest = (n: number) => `${n} more. Call GetMcpTools with pattern to find them by name.`;
  const how = "Call GetMcpTools with server and toolName for one tool's full description and input schema.";
  const size = (line: string) => Buffer.byteLength(line) + 1;
  const lines = listing.map(({ name }) => name);
  let bytes = size(how) + lines.reduce((sum, line) => sum + size(line), 0);
  if (bytes > GROK_LIST_BYTES) {
    bytes += size(rest(listing.length));
    while (bytes > GROK_LIST_BYTES && lines.length) bytes -= size(lines.pop()!);
    return [...lines, rest(listing.length - lines.length), how].join("\n");
  }
  for (const [i, { name, description }] of listing.entries()) {
    // A listed description covers what the run holds.
    const whole = models.cutRequest ? models.cutRequest(description) : description;
    const words = /^.{0,120}/u.exec(whole.replace(/\s+/gu, " ").trim())![0];
    if (!words) continue;
    const line = `${name} — ${words}`;
    bytes += size(line) - size(name);
    if (bytes > GROK_LIST_BYTES) break;
    lines[i] = line;
  }
  return [...lines, how].join("\n");
}

/** Whether `text` is Grok's list of a server's tools with the rest of it filed: it names the file in a field of its own. */
function filedList(text: string): boolean {
  if (!text.includes("/agent-tools/")) return false;
  try {
    const list: unknown = JSON.parse(text);
    return isPlain(list) && list.mode === "server" && typeof list.filePath === "string";
  } catch {
    return false;
  }
}

/** Pair each filed result with its own call in the preceding assistant message, including on replay. Never open a
 *  path from the transcript. Inline answers and requests for a tool or pattern keep Grok's result. */
function inlineLists(body: Record<string, unknown>, server: string, session: AcpProxySession): void {
  const { listing } = session;
  if (!listing || !Array.isArray(body.messages)) return;
  let text: string | undefined;
  const ids = new Set<string>();
  for (const message of body.messages as { role: string; content: Record<string, unknown>[] }[]) {
    if (message.role === "assistant") ids.clear();
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (message.role === "assistant") {
        const input = block.input;
        if (block.type === "tool_use" && block.name === "GetMcpTools" && typeof block.id === "string" &&
            isPlain(input) && input.server === server && input.toolName === undefined && input.pattern === undefined) ids.add(block.id);
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string" && ids.delete(block.tool_use_id)) {
        if (!filedList(textOf(block.content))) continue;
        text ??= grokToolLines(listing, session.models);
        block.content = typeof block.content === "string" ? text : [{ type: "text", text }];
      }
    }
  }
}

/** What an answer may ask Grok to run: CallMcpTool on `server`, for one of `tools`. */
export interface GrokCalls {
  server: string;
  tools: ReadonlySet<string>;
}

/** Whether a tool call may reach Grok as the model wrote it. */
export function grokCallAllowed(name: unknown, input: unknown, calls: GrokCalls): boolean {
  if (!isPlain(input)) return false;
  if (name === "GetMcpTools") return true;
  if (name !== "CallMcpTool") return false;
  if (Object.keys(input).some((key) => !CALL_KEYS.has(key))) return false;
  return input.server === calls.server && typeof input.toolName === "string" && calls.tools.has(input.toolName) && (input.arguments === undefined || isPlain(input.arguments));
}

/** What the log is told of a refused call: its tool, and the server and tool a CallMcpTool named. Never its arguments: of
 *  one whose input does not parse, `unread` has numbers alone (its characters, and the pieces it came in).
 *  `over` marks an answer cut at GROK_EVENT_CAP: each call it held, or the answer alone when it held none; `summary` is
 *  the text held of a summary. */
export type GrokRefusedCall = { tool: string; server?: string; toolName?: string; unread?: { characters: number; pieces: number } } | { block: string } | { over: "event" | "input" | "summary"; tool?: string };

/** The most characters the stream check keeps of an answer at once: one event not yet ended by its blank line, or the
 *  calls it holds (their starts and input so far), and a summary's text. Past it the answer fails, and nothing it held
 *  reaches Grok. */
export const GROK_EVENT_CAP = 4 * 1024 * 1024;
/** The characters from which a held summary's delta takes no more pieces: the next one begins another. */
const JOINED = 64 * 1024;

const PING = `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`;
/** The comment line the check writes on an event of its own in place of content it held or dropped (Grok reads past it,
 *  as every SSE client reads past a comment): the content and reasoning bytes the provider streamed there, as
 *  `deltaBytesOf` reads them, and the content's estimated tokens (deltaTokensOf). The policy counts an event that has it by
 *  it alone (grokWithheld), so a stop, or an answer
 *  that said no usage, counts what the provider streamed, never only what Grok got. No comment of the provider's passes
 *  (each event is written from its data), so every mark is the check's. */
const MARK = /^: withheld (\d{1,15}) (\d{1,15}) (\d{1,15}(?:\.\d{1,4})?)$/m;
const marked = (content: number, reasoning: number, tokens: number, event: string): string => `: withheld ${content} ${reasoning} ${tokens}\n${event}`;

/** The content and reasoning bytes, and the content's estimated tokens, the provider streamed in place of an event the check wrote, from its mark; undefined
 *  for an event with none, whose own content is what streamed. */
export function grokWithheld(event: string): { content: number; reasoning: number; tokens: number } | undefined {
  const mark = MARK.exec(event);
  return mark ? { content: Number(mark[1]), reasoning: Number(mark[2]), tokens: Number(mark[3]) } : undefined;
}
const written = (event: Record<string, unknown>): string => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
const cut = (value: unknown): string => String(value).slice(0, 64);
/** A line's end in an event stream: CRLF, a bare CR or LF, as the format has them and the proxy reads them. */
const LINE_END = /\r\n|\r|\n/g;
/** What goes to Grok in place of a provider's piece that gave no event before its message_start or after a terminal
 *  event: a comment line alone, no data, no mark and no text of the provider's, so the proxy's stall bound reads the
 *  provider's pace from its first byte to its last. */
const KEEP = ":\n\n";

/** Whether an event carries data as the proxy reads one for the answer's error (streamErrorOf, which reads the last such
 *  event): data that is neither empty nor `[DONE]`. */
function carriesData(text: string): boolean {
  const data = text.split("\n").filter((each) => each.startsWith("data:")).map((each) => each.slice(5).replace(/^ /, "")).join("\n").trim();
  return data !== "" && data !== "[DONE]";
}
type Held = { block: Record<string, unknown>; json: string; pieces: number; bad: boolean; size: number };

/** A text or thinking block's start as Grok gets it, from the fields that block holds; undefined for any other block. */
function answerBlock(type: string, block: Record<string, unknown>): Record<string, unknown> | undefined {
  if (type === "text") return { type, text: typeof block.text === "string" ? block.text : "" };
  if (type === "thinking") return { type, thinking: typeof block.thinking === "string" ? block.thinking : "", signature: typeof block.signature === "string" ? block.signature : "" };
  if (type === "redacted_thinking") return typeof block.data === "string" ? { type, data: block.data } : undefined;
  return undefined;
}

/** A delta of a text or thinking block as Grok gets it: only one of its own kind, from the field it holds. */
function answerDelta(type: string, delta: unknown): Record<string, unknown> | undefined {
  if (!isPlain(delta)) return undefined;
  if (type === "text" && delta.type === "text_delta" && typeof delta.text === "string") return { type: "text_delta", text: delta.text };
  if (type === "thinking" && delta.type === "thinking_delta" && typeof delta.thinking === "string") return { type: "thinking_delta", thinking: delta.thinking };
  if (type === "thinking" && delta.type === "signature_delta" && typeof delta.signature === "string") return { type: "signature_delta", signature: delta.signature };
  return undefined;
}

/** An answer past GROK_EVENT_CAP: in one event (`event`), in the calls held at once (`input`), or in a summary's text. */
class Over extends Error {
  constructor(readonly kind: "event" | "input" | "summary") {
    super(`acp: a model answer kept ${{ event: "one event", input: "its held tool calls", summary: "a summary's text" }[kind]} past ${GROK_EVENT_CAP} characters; Grok gets a broken answer, not part of one`);
  }
}

/** An answer the check fails so the proxy never reads it as less than it was: the provider's error event once its output
 *  began where Grok saw none begin (a call held, a block or an event dropped, none passed on) and with no usage read,
 *  which passed on reads as a refusal before any output; a whole JSON body, no event stream, which the check passes
 *  nothing of (booked at its hold: only a gateway that ignores `stream` sends one); or bytes that ended with no event the
 *  check read. */
class Unreadable extends Error {}
const ERRED_ON_HELD = "acp: the provider ended a model answer in an error after its output began in what the check held or dropped; Grok gets a broken answer";
const NOT_A_STREAM = "acp: a model answer is a JSON body, not an event stream; Grok gets a broken answer";
const NO_EVENT = "acp: a model answer sent bytes but no event the check could read; Grok gets a broken answer";

/** A Messages stream with its tool calls checked (grokCallAllowed). Only the Messages events pass (STREAM_EVENTS), each
 *  rewritten whole (one `event:` and one `data:` line) from the fields it may hold; one that does not parse is dropped,
 *  but an error event whose data is words, not JSON (a translation's failure, wordsErrorOf), which goes on as its words. A
 *  call is held from its block's start to its stop (a ping goes on for each piece held, so the stream is never silent),
 *  then passed on as one piece, or renamed GROK_REFUSED_TOOL with no input; a call whose block never stopped never
 *  reaches Grok. A block of another type than text and thinking is dropped. A delta or a stop passes only for a text or
 *  thinking block passed on and still open, at its own index, and only a delta of its kind: nothing passes at an index
 *  once its block stopped.
 *
 *  Events are framed as the proxy frames them (eventReader): a line ends at CRLF, a bare CR or LF (a CR that ends a piece
 *  ends its line, and a LF that begins the next is that CR's), and a blank line ends an event. The blocks Grok gets are
 *  numbered 0, 1, 2... in the order their starts reach it (a held call's when it is released), as a client places blocks
 *  by their position, and each delta and stop goes on at its block's number.
 *
 *  The proxy reads its answer from what the check passes on, so the check keeps that reading the provider's:
 *  - content it holds or drops goes on as a ping marked with its bytes (MARK), so what streamed counts it;
 *  - the provider's error event in an answer whose output began (outputBeganIn, read of the provider's events) where
 *    Grok saw none begin, its usage so far reading none (grokUsage), fails the answer: an answer cut after it began,
 *    never one the provider refused before any. With usage read, the error passes, booked at what was reported;
 *  - an answer that is a whole JSON body fails too: the check reads only an event stream; so does one whose bytes gave no
 *    event it read, which passed on would read as an answer of nothing;
 *  - each piece the provider sends gives one at least (a ping once the answer began, a bare comment line before), so the
 *    proxy's stall bound reads the provider's pace: the check writes only as a piece comes, so it never makes a silent
 *    provider look alive;
 *  - once a terminal event went on (the provider's error, or message_stop), the check writes a data event only for an
 *    event of the provider's that carries data (as itself, or a ping in its place when it is dropped), and a piece that
 *    brings none gives a bare comment line: the answer's last data event, which the proxy reads for the provider's error,
 *    is the one the provider's own stream ends in.
 *
 *  `unfinished` is given for the answer to Grok's summary (summarized). Grok puts the text of one cut at its output limit
 *  in place of the conversation as if it were whole. So nothing of that answer's blocks goes on (a marked ping in each
 *  piece's place) until the provider says why it ended: at `end_turn`, with a text, they go on, before that event, the
 *  small pieces of a text joined; at any other end they never do, and `unfinished` is told. Grok takes a summary with no
 *  text as failed, asks three times, and goes on from its own transcript of the conversation, the middle of long messages
 *  left out. Any such end is handed on as the output limit's: at a refusal with no text Grok would ask nine times.
 *  `besides` gives the text a whole one gets at its end, in its last text block (grokSpoken). */
export function grokToolCheck(calls: GrokCalls, refused: (call: GrokRefusedCall) => void, unfinished?: (stop: string) => void, called?: (whole: boolean) => void, besides?: () => string): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const held = new Map<number, Held>();
  /** The text and thinking blocks passed on and not yet stopped, by the provider's index: their type, and their number
   *  as Grok got it. */
  const open = new Map<number, { type: string; at: number }>();
  /** The number the next block passed on gets. */
  let next = 0;
  /** Every index a block started at: none starts there again. */
  const used = new Set<number>();
  let started = false;
  /** Whether the provider's events showed its output began (outputBeganIn), and whether a block's start went on to Grok. */
  let began = false;
  let told = false;
  /** The message_start and the last message_delta passed on: the usage the proxy will read. */
  let opened = "";
  let lastDelta = "";
  /** The event coming (its whole lines, and their size with their line ends), the line coming, and whether the last piece
   *  ended on a CR. */
  let lines: string[] = [];
  let size = 0;
  let line = "";
  let afterCr = false;
  /** Whether any byte came, whether its first one was looked at, and whether an event of the provider's was read. */
  let came = false;
  let looked = false;
  let read = false;
  /** Whether a terminal event (the provider's error, a translation's in words too, or message_stop) went on to Grok. */
  let ended = false;
  let holding = 0;
  /** A summary's block events as Grok would get them, until its end is known; undefined for any other answer, and from
   *  then on. */
  let kept: Record<string, unknown>[] | undefined = unfinished ? [] : undefined;
  const release = (call: Held): string[] => {
    holding -= call.size;
    let input: unknown;
    let unread = false;
    try {
      input = call.json ? JSON.parse(call.json) : {};
    } catch {
      unread = true;
    }
    const { id, name } = call.block;
    const ok = !call.bad && typeof id === "string" && grokCallAllowed(name, input, calls);
    if (!ok) refused({ tool: cut(name), ...(name === "CallMcpTool" && isPlain(input) ? { server: cut(input.server), toolName: cut(input.toolName) } : {}), ...(unread ? { unread: { characters: call.json.length, pieces: call.pieces } } : {}) });
    called?.(!unread);
    const block = { type: "tool_use", id: typeof id === "string" ? id : "", name: ok ? name : unread ? GROK_UNREAD_TOOL : GROK_REFUSED_TOOL, input: {} };
    told = true;
    const at = next++;
    // Its input was counted as it was held (each piece's mark): its delta here counts nothing again.
    return [written({ type: "content_block_start", index: at, content_block: block }), marked(0, 0, 0, written({ type: "content_block_delta", index: at, delta: { type: "input_json_delta", partial_json: JSON.stringify(ok ? input : {}) } })), written({ type: "content_block_stop", index: at })];
  };
  const onEvent = (text: string): string[] => {
    if (text.length > GROK_EVENT_CAP) throw new Over("event");
    if (!began && outputBeganIn(text)) began = true;
    let event: unknown;
    try {
      event = JSON.parse(text.split("\n").filter((each) => each.startsWith("data:")).map((each) => each.slice(5)).join("\n"));
    } catch {
      // A translation's failure in words (wordsErrorOf, as the proxy reads one): it goes on as those words, so Grok is told
      // why its answer ended and the booking says it ended in an error. Words are never an event Grok could act on.
      const words = wordsErrorOf(text);
      if (words === undefined) return [];
      read = true;
      ended = true;
      return [`event: error\n${words.split("\n").map((each) => `data: ${each}`).join("\n")}\n\n`];
    }
    if (!isPlain(event)) return [];
    read = true;
    // What the provider streamed in it, read as what streamed is (deltaBytesOf): an event held or dropped goes on as a
    // ping marked with it, or as nothing when it streamed none.
    const content = deltaBytesOf(event, false);
    const reasoning = deltaBytesOf(event, true);
    const instead = (): string[] => (content > 0 || reasoning > 0 ? [marked(content, reasoning, deltaTokensOf(event), PING)] : []);
    if (typeof event.type !== "string" || !STREAM_EVENTS.has(event.type)) return instead();
    if (event.type === "message_start") {
      if (started || !isPlain(event.message)) return [];
      started = true;
      opened = written({ ...event, message: { ...event.message, content: [] } });
      return [opened];
    }
    if (event.type === "message_delta") {
      const delta = isPlain(event.delta) ? event.delta : {};
      lastDelta = written({ type: event.type, delta: { stop_reason: delta.stop_reason ?? null, stop_sequence: delta.stop_sequence ?? null }, ...(isPlain(event.usage) ? { usage: event.usage } : {}) });
      return [lastDelta];
    }
    if (event.type === "error") {
      const erred = written({ type: event.type, error: event.error });
      // Its usage so far read as the proxy reads it (grokUsage, of the start and last delta passed on): real, the error
      // passes, and the answer is booked at what the provider reported, as its own stream would be.
      if (began && !told && grokUsage(opened + lastDelta + erred) === undefined) throw new Unreadable(ERRED_ON_HELD);
      ended = true;
      return [erred];
    }
    if (event.type === "message_stop") ended = true;
    if (event.type === "message_stop" || event.type === "ping") return [written({ type: event.type })];
    const index = event.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return instead();
    if (event.type === "content_block_start") {
      const block = event.content_block;
      const type = isPlain(block) ? block.type : undefined;
      if (used.has(index)) {
        if (type === "tool_use") refused({ tool: cut(isPlain(block) ? block.name : undefined) });
        return [];
      }
      used.add(index);
      if (type === "tool_use") {
        held.set(index, { block: block as Record<string, unknown>, json: "", pieces: 0, bad: !isPlain((block as Record<string, unknown>).input) || Object.keys((block as Record<string, unknown>).input as object).length > 0, size: text.length });
        hold(text.length);
        return [PING];
      }
      const start = typeof type === "string" ? answerBlock(type, block as Record<string, unknown>) : undefined;
      if (!start) {
        refused({ block: cut(type) });
        return [];
      }
      const at = next++;
      open.set(index, { type: type as string, at });
      told = true;
      return [written({ type: "content_block_start", index: at, content_block: start })];
    }
    const call = held.get(index);
    if (call && event.type === "content_block_delta") {
      const delta = event.delta;
      if (isPlain(delta) && delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        call.json += delta.partial_json;
        call.pieces++;
        call.size += delta.partial_json.length;
        hold(delta.partial_json.length);
      } else call.bad = true;
      return [instead()[0] ?? PING];
    }
    if (call) {
      held.delete(index);
      return release(call);
    }
    const block = open.get(index);
    if (block === undefined) return instead();
    if (event.type === "content_block_stop") {
      open.delete(index);
      return [written({ type: "content_block_stop", index: block.at })];
    }
    const delta = answerDelta(block.type, event.delta);
    return delta ? [written({ type: "content_block_delta", index: block.at, delta })] : instead();
  };
  /** What `outs`, an event's, give of a summary: its blocks' events kept, a ping marked with their bytes in their place, and
   *  the kept ones let go by the end the provider names. */
  const summarized = (outs: string[]): string[] => outs.flatMap((out) => {
    // Another event (a ping, an error, one in words too) goes on as it is.
    if (!/^event: (content_block_|message_delta$)/m.test(out)) return [out];
    const event = JSON.parse(out.slice(out.lastIndexOf("\ndata: ") + 7)) as Record<string, unknown>;
    if (String(event.type).startsWith("content_block_")) {
      const streamed = grokWithheld(out) ?? { content: deltaBytesOf(event, false), reasoning: deltaBytesOf(event, true), tokens: deltaTokensOf(event) };
      if (kept) keep(kept, event, out.length);
      told = false;
      return [marked(streamed.content, streamed.reasoning, streamed.tokens, PING)];
    }
    const stop = event.type === "message_delta" && isPlain(event.delta) ? event.delta.stop_reason : null;
    if (stop === null || !kept) return [out];
    const whole = kept;
    kept = undefined;
    const texted = whole.some(({ delta, content_block: block }) => [delta, block].some((each) => isPlain(each) && typeof each.text === "string" && each.text.trim() !== ""));
    if (stop === "end_turn" && texted) {
      told = true;
      const more = besides?.();
      if (more) {
        const last = whole.findLastIndex(({ delta, content_block: block }) => (isPlain(delta) && delta.type === "text_delta") || (isPlain(block) && block.type === "text"));
        whole.splice(last + 1, 0, { type: "content_block_delta", index: whole[last]!.index, delta: { type: "text_delta", text: more } });
      }
      // Their bytes were counted as they streamed (each piece's mark): here they count nothing again.
      return [...whole.map((each) => marked(0, 0, 0, written(each))), out];
    }
    unfinished?.(stop === "end_turn" ? "no text" : cut(stop));
    lastDelta = written({ ...event, delta: { stop_reason: "max_tokens", stop_sequence: null } });
    return [lastDelta];
  });
  const hold = (more: number, kind: "input" | "summary" = "input") => {
    holding += more;
    if (holding > GROK_EVENT_CAP) throw new Over(kind);
  };
  /** Keeps `event` of a summary. A piece of the text or thinking the last one kept is of joins it and counts its own
   *  characters alone, so a long answer sent a word at a time is held at about its text's size; any other event counts
   *  whole (`size`). */
  const keep = (whole: Record<string, unknown>[], event: Record<string, unknown>, size: number) => {
    const last = whole.at(-1);
    const [into, more] = [last?.delta, event.delta];
    if (last?.index === event.index && isPlain(into) && isPlain(more) && into.type === more.type) {
      const field = more.type === "text_delta" ? "text" : more.type === "thinking_delta" ? "thinking" : undefined;
      if (field && String(into[field]).length < JOINED) {
        const piece = String(more[field]);
        hold(piece.length, "summary");
        into[field] = String(into[field]) + piece;
        return;
      }
    }
    hold(size, "summary");
    whole.push(event);
  };
  // Past the cap (every held call dropped and reported), or the provider's error once its output began where Grok saw
  // none begin: the answer fails, so Grok has a broken answer, not part of one.
  const fail = (controller: TransformStreamDefaultController<Uint8Array>, error: Over | Unreadable) => {
    if (error instanceof Over) {
      for (const call of held.values()) refused({ over: error.kind, tool: cut(call.block.name) });
      if (held.size === 0) refused({ over: error.kind });
      if (error.kind === "summary") unfinished?.("too long");
    }
    held.clear();
    lines = [];
    line = "";
    failed = true;
    controller.error(error);
  };
  /** The events `text` ends, framed as the proxy frames them; past GROK_EVENT_CAP, one event fails the answer before it
   *  ends. */
  const frame = (text: string): string[] => {
    const events: string[] = [];
    let at = afterCr && text.startsWith("\n") ? 1 : 0;
    afterCr = false;
    while (at < text.length) {
      LINE_END.lastIndex = at;
      const found = LINE_END.exec(text);
      const end = found ? found.index : text.length;
      line += text.slice(at, end);
      if (size + line.length > GROK_EVENT_CAP) throw new Over("event");
      if (!found) break;
      at = end + found[0].length;
      if (found[0] === "\r" && at === text.length) afterCr = true;
      if (line.length > 0) {
        lines.push(line);
        size += line.length + 1;
      } else if (lines.length > 0) {
        events.push(lines.join("\n"));
        lines = [];
        size = 0;
      }
      line = "";
    }
    return events;
  };
  let failed = false;
  /** Writes what the events `texts` frames give, and says how many pieces that was. */
  const each = (controller: TransformStreamDefaultController<Uint8Array>, texts: () => string[]): number => {
    let pieces = 0;
    try {
      for (const text of texts()) {
        const outs = unfinished ? summarized(onEvent(text)) : onEvent(text);
        // Past a terminal event, an event of the provider's with data goes on, as a ping when it gives nothing: its own
        // stream has a data event there, so the last one is the provider's error in both or in neither.
        if (ended && outs.length === 0 && carriesData(text)) outs.push(PING);
        for (const out of outs) {
          controller.enqueue(encoder.encode(out));
          pieces++;
        }
      }
    } catch (error) {
      if (!(error instanceof Over || error instanceof Unreadable)) throw error;
      fail(controller, error);
    }
    return pieces;
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (failed) return;
      const text = decoder.decode(chunk, { stream: true });
      if (chunk.length > 0) came = true;
      if (!looked && /\S/.test(text)) {
        looked = true;
        if (/^\s*\{/.test(text)) return fail(controller, new Unreadable(NOT_A_STREAM));
      }
      const pieces = each(controller, () => frame(text));
      // A piece that gave none (it ended no event, or only events dropped with nothing streamed) gives a ping once the
      // answer began, and a bare comment line before it and after a terminal event (no data event past one), so the
      // proxy's stall bound never reads a provider that sends as silent.
      if (!failed && pieces === 0 && chunk.length > 0) controller.enqueue(encoder.encode(started && !ended ? PING : KEEP));
    },
    flush(controller) {
      if (failed) return;
      // The event the stream ended in, with no blank line after it, is read as it stands.
      each(controller, () => {
        const events = frame(decoder.decode());
        if (line.length > 0) lines.push(line);
        if (lines.length > 0) events.push(lines.join("\n"));
        return events;
      });
      // Bytes that gave no event read: an answer the check cannot read, never passed on as one of nothing.
      if (!failed && came && !read) fail(controller, new Unreadable(NO_EVENT));
      held.clear();
    },
  });
}

/** The most bytes (UTF-8) of the messages a summary carries (grokSpoken), the first and the newest kept before the others:
 *  past about 100,000 in one message, Grok shows its model only the ends (NOTE_BYTES). */
export const GROK_SPOKEN_BYTES = 60_000;
/** The most bytes a message takes there beside its text: its tags, and a line after it that says how many are left out. */
const SPOKEN_FRAME_BYTES = 90;
const SPOKEN_HEAD = "## The messages you were given in this conversation, word for word, oldest first";
const SPOKEN_FILES = "They are given here because the files this conversation names under the agent's own home (its transcript, a prompt moved to a file) are not on the computer your tools work on: don't look for them there.";

/** What Grok's summary gets at its end: the messages it was given (`said`, oldest first), whole. Grok keeps its summary in
 *  place of the conversation, and points at a transcript of its own, which no tool of the session reads: a word of them
 *  its model left out would be gone. Past GROK_SPOKEN_BYTES together, wholeMessages says which
 *  are kept, and what is left out is said. */
export function grokSpoken(said: readonly string[], crosses?: CutSpan): string {
  const texts = said.filter((each) => each.trim() !== "");
  if (texts.length === 0) return "";
  const shown = wholeMessages(texts, GROK_SPOKEN_BYTES, crosses, 0, SPOKEN_FRAME_BYTES);
  const lines: string[] = [];
  let left = 0;
  const gap = () => {
    if (left) lines.push(`[${left} ${left === 1 ? "message" : "messages"} left out here]`);
    left = 0;
  };
  for (const at of texts.keys()) {
    const text = shown.get(at);
    if (text === undefined) left++;
    else gap(), lines.push(`<message number="${at + 1}">\n${text}\n</message>`);
  }
  return ["", "", SPOKEN_HEAD, SPOKEN_FILES, ...lines, ""].join("\n");
}

/** What the log is told of a summary that did not end by itself. */
export const GROK_SUMMARY_UNFINISHED = "model proxy (grok-anthropic): Grok's summary did not finish; none of its text is handed on, so Grok goes on from its own transcript of the conversation";

/** What Grok is answered when it asks again for a summary whose answer was paid and did not finish. */
export const GROK_SUMMARY_AGAIN = "refused before it was sent: the model's last answer to this same summary did not finish";

/** Whether a request the proxy forwards is Grok's summary: the one it lets through that offers no tools (applyGrok). */
const summarizes = (body: unknown): boolean => typeof body === "string" && (JSON.parse(body) as { tools?: unknown }).tools === undefined;

/** `base` with each answer's tool calls checked (grokToolCheck), and a summary's text held to its end: what the proxy
 *  forwards with. `unfinished` is told of each summary that did not end by itself, `called` of each other
 *  answer's calls: whether its input came whole. `besides`: what a whole summary gets at its end. */
export function checkGrokCalls(calls: GrokCalls, refused: (call: GrokRefusedCall) => void, base: typeof fetch = fetch, unfinished: (stop: string) => void = () => {}, called?: (whole: boolean) => void, besides?: () => string): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.ok || !response.body) return response;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(response.body.pipeThrough(summarizes(init?.body) ? grokToolCheck(calls, refused, unfinished, undefined, besides) : grokToolCheck(calls, refused, undefined, called)), { status: response.status, statusText: response.statusText, headers });
  };
}

/** Grok's provider policy for one session: Goose's reading of usage, output limits and notes, with Grok's own routes,
 *  key, headers and body. */
export function grokPolicy(options: GrokPolicyOptions): ProviderPolicy {
  const goose = goosePolicy(options);
  return {
    ...goose,
    id: "grok-anthropic",
    routes: gooseRoutes(options.model),
    // Grok sends its key both ways: either is read.
    keyOf: (headers) => String(headers["x-api-key"] ?? /^Bearer (.+)$/.exec(String(headers.authorization ?? ""))?.[1] ?? ""),
    header: (name, value) => {
      if (name === "anthropic-beta" && value.trim()) refuse(403, "an anthropic-beta value is not one the pinned Grok sends");
      return value;
    },
    // The API version is pinned here, not in `header`, which is asked only about a header the request carries: a request
    // without one is refused too.
    apply: (body, _route, context) => {
      if (context?.host === undefined && context?.headers?.["anthropic-version"] !== API_VERSION) refuse(403, `the pinned Grok sends anthropic-version ${API_VERSION}`);
      return applyGrok(body, options);
    },
    // Grok's summary offers no tools: no step of the turn, so the host's one-time note waits for the next step.
    answers: (body) => body.tools !== undefined,
    // Of its input, what the answer before it in the conversation reported cached: a stop counts it at the cache-read rate.
    cachedAfter: messagesCachedAfter,
    // Of a follow-up's input in a new process, the share xAI reads from its cache: measured over the first requests of
    // later turns within the cache's time, those that missed it counted in.
    cachedAcrossTurns: 0.79,
    // A follow-up that finds the cache reads nearly all the answer before it read, more than that share.
    cachedAsReported: true,
    usageOf: grokUsage,
    // What streamed: an event the check marked counts its mark alone (grokWithheld), any other its own content.
    contentBytesOf: (event) => grokWithheld(event)?.content ?? goose.contentBytesOf!(event),
    contentTokensOf: (event) => grokWithheld(event)?.tokens ?? goose.contentTokensOf!(event),
    reasoningBytesOf: (event) => grokWithheld(event)?.reasoning ?? goose.reasoningBytesOf!(event),
  };
}

/** The usage a Grok answer reports, read as Goose's is (the last message_delta's counts over message_start's), except
 *  that an answer with no input tokens read (none at its start or in its last delta, no cache read or write) is no
 *  reading: a gateway that translates another API writes zeros at message_start, and in its last delta too when its
 *  upstream said none, for an answer that ran all the same. Undefined books it at an unknown cost, never as free input. */
export function grokUsage(text: string): ProxyUsage | undefined {
  const usage = gooseUsage(text);
  // Every request answered bills its input: none read (input, cache reads and cache writes all 0) is none reported. Read
  // from the answer as the check passed it on, whose dropped blocks no longer show, so never from what it holds.
  if (usage && usage.input + usage.cacheRead + (usage.cacheWrite ?? 0) === 0) return undefined;
  return usage;
}

/** Grok's steps, for the count of their tries: they offer tools, where its summary offers none. */
export const GROK_STEPS: StepApi = {
  isStep: (body) => body.tools !== undefined,
  inputOf: (body) => [body.system, body.messages],
  ends: /(?:^|[\r\n])event: ?message_stop[\r\n]|"type": ?"message_stop"/,
  // Grok asks again after an answer with neither words nor a call (thoughts alone, too), and ends its turn in an error of
  // its own there and at one cut at its output limit.
  reads: (_body, limit) => {
    let said = false;
    let cut = false;
    return (event) => {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n");
      try {
        const told: unknown = said && !data.includes("max_tokens") ? undefined : JSON.parse(data);
        if (isPlain(told)) {
          const [delta, block] = [told.delta, told.content_block];
          if (isPlain(delta) && delta.stop_reason === "max_tokens") (cut = true), limit();
          said ||= (isPlain(block) && block.type === "tool_use") || [block, delta].some((part) => isPlain(part) && typeof part.text === "string" && part.text !== "");
        }
      } catch {
        // No event of ours to read.
      }
      return said && !cut;
    };
  },
};
/** The proxy's log line when a step's next try is refused, as it kept failing (failingStep). */
export const GROK_STEP_ENDED = "grok proxy: Grok's step kept failing at the provider; its next try is refused, and its turn ends";

export interface GrokProxyOptions {
  /** The run's model, as the provider names it. */
  model: string;
  provider: GooseProvider;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  maxOutputTokens?: number;
  /** How long a step may keep failing before its next try is refused. Default STEP_FAILING_MS. */
  stepFailingMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** The fetch the proxy forwards with (a test's recorder); absent, the network. */
  fetch?: typeof fetch;
  /** The process that sends Grok's model requests, from the agent's pid: its agent host, which Grok starts below itself.
   *  Settles once it is found, or with undefined, which admits none. Required: the agent's own process sends none of
   *  Grok's requests, so a proxy that admitted it would refuse every one. */
  caller: (agent: number) => Promise<number | undefined>;
}

/** The proxy option for a Grok adapter (`acpAdapter`'s `proxy`): each Grok process gets a model proxy of its own, on the
 *  session's booking, and is pointed at it with GROK_PROXY_ENV (plain http on loopback), its key the proxy's own for the
 *  session, never the provider's. A provider stop on its content filter ends the drive.
 *
 *  Each process also gets the socket its agent host listens on, in a folder made for that start (GROK_SOCKETS, 0700, never
 *  one that was there) and removed when the proxy closes: short whatever the session's HOME is. Left to itself, Grok puts
 *  the socket in HOME, or, where that path is too long for a socket, in `/run/user/<uid>` or `/tmp/grok-<uid>`, as the
 *  host has them; the helper list names this place alone (grokHelpers). */
export function grokProxy(options: GrokProxyOptions): AcpProxy {
  return async (session) => {
    const server = session.server ?? MCP_SERVER;
    // Why Grok would end its turn itself after the last answer, in our words; nothing with each request.
    let ended: string | undefined;
    const refused = (call: GrokRefusedCall) => {
      if ("tool" in call && !("over" in call)) ended ??= call.unread ? STEP_CALLS_UNREAD : GROK_REFUSED_ENDED;
      options.log?.("model proxy (grok-anthropic): the model's answer held a call or a block this session does not have; Grok never gets it as written", { ...call });
    };
    const sockets = `${GROK_SOCKETS}${randomBytes(8).toString("hex")}`;
    await mkdir(sockets, { mode: 0o700 });
    const unmade = () => rm(sockets, { recursive: true, force: true });
    const steps = failingStep({ api: GROK_STEPS, ...(options.log ? { log: options.log } : {}), ...(session.step ? { told: session.step } : {}), ...(options.stepFailingMs === undefined ? {} : { failingMs: options.stepFailingMs }) });
    // Grok asks for a failed summary three times in a message: as it was, then for a shorter one, then for that same one
    // again. One the model ended unfinished is refused unsent when the same is asked again, so two are paid, not three.
    // One that failed with no end (an error, a broken stream) may be asked again.
    let asked: string | undefined;
    let spent: string | undefined;
    const unfinished = (stop: string) => {
      spent = asked;
      options.log?.(GROK_SUMMARY_UNFINISHED, { stop });
    };
    const once = (policy: ProviderPolicy): ProviderPolicy => ({
      ...policy,
      apply: async (body, route, context) => {
        const applied = await policy.apply(body, route, context);
        if (applied.tools === undefined) {
          asked = createHash("sha256").update(JSON.stringify([applied.system, applied.messages])).digest("hex");
          if (asked === spent) refuse(400, GROK_SUMMARY_AGAIN);
        }
        if (applied.tools !== undefined) inlineLists(applied, server, session);
        const words = steps.refused(applied);
        ended = undefined;
        if (words !== undefined) {
          options.log?.(GROK_STEP_ENDED, {});
          refuse(400, words);
        }
        return applied;
      },
    });
    // A proxy that does not start takes its folder with it, whether it throws at once or once listening.
    const start = async () => startModelProxy({
      policy: once(grokPolicy({ model: options.model, tools: session.tools, server, ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(options.provider.auth ? { auth: options.provider.auth } : {}) })),
      hooks: session.models,
      ...(session.turn ? { turn: session.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.price ? { price: options.price } : {}),
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
      ...(options.log ? { log: options.log } : {}),
      fetch: steps.fetch(checkGrokCalls({ server, tools: new Set(session.tools) }, refused, options.fetch, unfinished, steps.call, () => grokSpoken(session.said?.() ?? [], session.crosses))),
      onFiltered: (message) => session.halt(new Error(message)),
      onFinal: (message) => session.halt(new Error(message)),
      // The key is in Grok's environment, which every process of its user can read: the proxy checks that it comes from
      // the process that sends Grok's requests (caller), never another. Enforced, unless the host's environment asks
      // for log only or off (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(process.env), ...(session.runId !== undefined ? { session: session.runId } : {}) },
    }, randomBytes(32).toString("base64url"));
    const proxy = await start().catch(async (error: unknown) => {
      await unmade();
      throw error;
    });
    return {
      env: { [GROK_PROXY_ENV.url]: `${proxy.url}/v1`, [GROK_PROXY_ENV.key]: proxy.key, [GROK_PROXY_ENV.socket]: `${sockets}/daemon.sock` },
      close: () => (steps.close(), proxy.close().finally(unmade)),
      // A turn Grok ends itself after such an answer ends in our words too.
      failed: () => steps.failed() ?? (ended === undefined ? steps.nothing() : `${STEP_FAILED_CODE}: ${ended}`),
      nothing: steps.nothing,
      begin: (kept) => ((ended = undefined), steps.begin(kept)),
      admit: (pid) => proxy.admitProcess(options.caller(pid)),
    };
  };
}
