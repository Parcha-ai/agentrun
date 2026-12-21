// What Grok Build's model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host), and what
// its answers may ask Grok to run. Written for AgentRun.
//
// Grok Build (2.0.25) with a model of its own (a `[model.<id>]` table, `api_backend = "messages"`) speaks Anthropic's
// Messages API to that table's base_url, with the key its `env_key` names as both `x-api-key` and a bearer token. Its
// agent host, a process below Grok's own, sends every request. Measured behind a recording origin, with the agent file
// that keeps only the MCP tools (the recipe), it sends:
//  - `GET /v1/models` once a session: answered here with the session's model alone, never forwarded;
//  - each step of a turn as a streamed `POST /v1/messages` offering GetMcpTools and CallMcpTool, the two tools our MCP
//    server's tools are reached through. Without the agent file it offers its built-ins too (GROK_BUILTINS): they are
//    taken out here, so its model never sees them. Any other tool is refused, never trimmed, so a Grok that starts
//    offering a new one is seen before it is trusted;
//  - three side calls of its own (GROK_SIDE_CALLS): a session title, a one-line summary of each answer, and a later
//    title. Each is answered here with a 400, never forwarded or booked: Grok asks none of them again, and goes on.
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
import { randomBytes } from "node:crypto";
import { peerModeOf, ProxyRefusal, startModelProxy, type ModelProxyOptions, type ProviderPolicy, type ProxyUsage } from "@parcha/agentrun-kernel/host";
import { MCP_SERVER } from "../calls.js";
import type { AcpProxy } from "../adapter.js";
import { goosePolicy, gooseRoutes, gooseUsage, type GooseProvider } from "./goose-proxy.js";

/** The two tools Grok reaches MCP servers through, the only ones its model is offered. */
export const GROK_MCP_TOOLS: readonly string[] = Object.freeze(["GetMcpTools", "CallMcpTool"]);

/** Grok 2.0.25's built-in tools besides those two, as it offers them with no agent file (Execute only with its workflows
 *  on): taken out of every request. */
export const GROK_BUILTINS: ReadonlySet<string> = new Set(["Shell", "Glob", "CreateGoal", "UpdateGoal", "Grep", "Await", "Read", "Delete", "StrReplace", "Write", "EditNotebook", "TodoWrite", "SendFeedback", "Execute", "AskQuestion", "Task", "ListMcpResources", "FetchMcpResource", "SwitchMode"]);

/** Grok's own side calls, as recorded: the tools each offers and how its system prompt starts. */
export const GROK_SIDE_CALLS: readonly { readonly name: string; readonly tools: readonly string[]; readonly system: string }[] = Object.freeze([
  { name: "title", tools: ["session_title"], system: "You are tasked with generating the session title." },
  { name: "summary", tools: [], system: "Write an ultra-short dashboard line that captures the AGENT'S REPLY" },
  { name: "later title", tools: [], system: "Generate a session title for the conversation in <conversation></conversation>." },
]);

/** The name a refused tool call reaches Grok under: no tool of Grok's. */
export const GROK_REFUSED_TOOL = "agentrun_refused_call";

/** The variables Grok's model table reads (`base_url = "${AGENTRUN_PROXY_URL}"`, `env_key = "AGENTRUN_PROXY_KEY"`): the
 *  proxy's base, with the API's `/v1`, and the session's key. Grok expands a variable in its config. */
export const GROK_PROXY_ENV = Object.freeze({ url: "AGENTRUN_PROXY_URL", key: "AGENTRUN_PROXY_KEY" });

/** The keys a request may carry: those Grok sends, and the API's own sampling ones. No thinking or output config. */
const KEYS: ReadonlySet<string> = new Set(["model", "messages", "system", "max_tokens", "stream", "tools", "tool_choice", "metadata", "stop_sequences", "temperature", "top_k", "top_p"]);
/** The content blocks a Grok session sends: text, tool calls and their results, and a model's thinking it was given. */
const BLOCKS: ReadonlySet<string> = new Set(["text", "thinking", "redacted_thinking", "tool_use", "tool_result"]);
const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/** The blocks an answer may hold besides tool calls: any other is dropped. */
const ANSWER_BLOCKS: ReadonlySet<string> = new Set(["text", "thinking", "redacted_thinking"]);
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
const textOf = (content: unknown): string => (typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (isPlain(b) && typeof b.text === "string" ? b.text : "")).join("") : "");

/** A content list: only the blocks a Grok session sends, and an image only inline inside a tool result. */
function blocks(content: unknown, where: string, inResult = false): void {
  if (content === undefined || typeof content === "string") return;
  if (!Array.isArray(content)) return refuse(400, `${where} must be a string or a list of blocks`);
  for (const block of content as unknown[]) {
    if (!isPlain(block) || typeof block.type !== "string") return refuse(400, `a block in ${where} must be an object with a type`);
    if (inResult && block.type === "image") {
      const source = block.source;
      if (!isPlain(source) || source.type !== "base64" || typeof source.media_type !== "string" || !IMAGE_TYPES.has(source.media_type) || typeof source.data !== "string") refuse(403, `${where} holds a block of a type this session does not send`);
      continue;
    }
    if (!BLOCKS.has(block.type)) refuse(403, `${where} holds a block of a type this session does not send`);
    if (block.type === "tool_result") blocks(block.content, "a tool result's content", true);
  }
}

/** Which of Grok's side calls `body` is, by the tools it offers and how its system prompt starts, or undefined. */
export function grokSideCall(body: Record<string, unknown>): string | undefined {
  const tools = Array.isArray(body.tools) ? body.tools.map((t) => (isPlain(t) ? t.name : undefined)) : [];
  const system = textOf(body.system);
  return GROK_SIDE_CALLS.find((call) => system.startsWith(call.system) && tools.length === call.tools.length && call.tools.every((name, i) => tools[i] === name))?.name;
}

/** The body the provider gets: a turn's step with Grok's built-ins taken out, its model the session's, `max_tokens`
 *  clamped. A side call is answered with a 400; anything else Grok does not send is refused. */
export function applyGrok(body: unknown, options: GrokPolicyOptions): Record<string, unknown> {
  if (!isPlain(body)) return refuse(400, "the body is not an object");
  const side = grokSideCall(body);
  if (side) refuse(400, `Grok's ${side} side call is not sent to the model`);
  for (const key of Object.keys(body)) if (!KEYS.has(key)) refuse(403, "messages: a key Grok does not send is not allowed");
  if (body.model !== options.model) refuse(403, "the model is not this session's");
  if (body.stream !== true) refuse(403, "the pinned Grok streams every request");
  if (!Array.isArray(body.messages)) refuse(400, "messages must be a list");
  for (const message of body.messages as unknown[]) {
    if (!isPlain(message)) refuse(400, "a message must be an object");
    blocks((message as Record<string, unknown>).content, "a message's content");
  }
  blocks(body.system, "system");
  if (!Array.isArray(body.tools)) return refuse(403, "a request with no tools is not one the pinned Grok sends");
  const kept: Record<string, unknown>[] = [];
  for (const tool of body.tools as unknown[]) {
    if (!isPlain(tool) || typeof tool.name !== "string") return refuse(400, "a tool must be an object with a name");
    if (tool.type !== undefined && tool.type !== "custom") refuse(403, "a provider-hosted tool is not offered to this session's model");
    if (!GROK_BUILTINS.has(tool.name)) kept.push(tool);
  }
  const names = kept.map((t) => t.name);
  if (names.length !== GROK_MCP_TOOLS.length || !GROK_MCP_TOOLS.every((name) => names.includes(name))) refuse(403, "the tools offered are not Grok's MCP tools alone: a tool this session does not have is offered");
  const choice = body.tool_choice;
  if (isPlain(choice) && choice.type === "tool" && !(typeof choice.name === "string" && GROK_MCP_TOOLS.includes(choice.name))) refuse(403, "tool_choice names a tool this session does not have");
  const most = options.maxOutputTokens ?? 128_000;
  const asked = typeof body.max_tokens === "number" && Number.isSafeInteger(body.max_tokens) && body.max_tokens > 0 ? body.max_tokens : most;
  return { ...body, tools: kept, max_tokens: Math.min(asked, most) };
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

/** What the log is told of a refused call: its tool, and the server and tool a CallMcpTool named. Never its arguments.
 *  `over` marks an answer cut at GROK_EVENT_CAP: each call it held, or the answer alone when it held none. */
export type GrokRefusedCall = { tool: string; server?: string; toolName?: string } | { block: string } | { over: "event" | "input"; tool?: string };

/** The most characters the stream check keeps of an answer at once: one event not yet ended by its blank line, or the
 *  calls it holds (their starts and input so far). Past it the answer fails, and no call it held reaches Grok. */
export const GROK_EVENT_CAP = 4 * 1024 * 1024;

const PING = `event: ping\ndata: ${JSON.stringify({ type: "ping" })}\n\n`;
const written = (event: Record<string, unknown>): string => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`;
const cut = (value: unknown): string => String(value).slice(0, 64);
const EVENT_END = /\r?\n\r?\n/g;
type Held = { block: Record<string, unknown>; json: string; bad: boolean; size: number };

/** An answer past GROK_EVENT_CAP: in one event (`event`), or in the calls held at once (`input`). */
class Over extends Error {
  constructor(readonly kind: "event" | "input") {
    super(`acp: a model answer kept ${kind === "event" ? "one event" : "its held tool calls"} past ${GROK_EVENT_CAP} characters; Grok gets a broken answer, not part of one`);
  }
}

/** A Messages stream with its tool calls checked (grokCallAllowed). A call is held from its block's start to its stop
 *  (a ping goes on for each piece held, so the stream is never silent), then passed on as one piece, or renamed
 *  GROK_REFUSED_TOOL with no input. A block of another type than text and thinking is dropped. Every other event is
 *  passed on rewritten whole (one `event:` and one `data:` line); one that does not parse is dropped, and a call whose
 *  block never stopped never reaches Grok. */
export function grokToolCheck(calls: GrokCalls, refused: (call: GrokRefusedCall) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const held = new Map<unknown, Held>();
  const dropped = new Set<unknown>();
  let rest = "";
  let holding = 0;
  const release = (index: unknown, call: Held): string[] => {
    holding -= call.size;
    let input: unknown;
    try {
      input = call.json ? JSON.parse(call.json) : (call.block.input ?? {});
    } catch {
      input = undefined;
    }
    const name = call.block.name;
    const ok = !call.bad && grokCallAllowed(name, input, calls);
    if (!ok) refused({ tool: cut(name), ...(name === "CallMcpTool" && isPlain(input) ? { server: cut(input.server), toolName: cut(input.toolName) } : {}) });
    const block = ok ? { ...call.block, input: {} } : { type: "tool_use", id: call.block.id, name: GROK_REFUSED_TOOL, input: {} };
    return [written({ type: "content_block_start", index, content_block: block }), written({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(ok ? input : {}) } })];
  };
  const onEvent = (text: string): string[] => {
    if (text.length > GROK_EVENT_CAP) throw new Over("event");
    let event: unknown;
    try {
      event = JSON.parse(text.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n"));
    } catch {
      return [];
    }
    if (!isPlain(event) || typeof event.type !== "string") return [];
    const index = event.index;
    if (event.type === "message_start" && isPlain(event.message)) return [written({ ...event, message: { ...event.message, content: [] } })];
    if (event.type === "content_block_start") {
      const type = isPlain(event.content_block) ? event.content_block.type : undefined;
      if (type === "tool_use") {
        const previous = held.get(index);
        if (previous) holding -= previous.size;
        held.set(index, { block: event.content_block as Record<string, unknown>, json: "", bad: false, size: text.length });
        hold(text.length);
        return [PING];
      }
      if (typeof type !== "string" || !ANSWER_BLOCKS.has(type)) {
        dropped.add(index);
        refused({ block: cut(type) });
        return [];
      }
    }
    if (event.type === "content_block_delta" || event.type === "content_block_stop") {
      if (dropped.has(index)) return [];
      const call = held.get(index);
      if (call && event.type === "content_block_delta") {
        const delta = event.delta;
        if (isPlain(delta) && delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          call.json += delta.partial_json;
          call.size += delta.partial_json.length;
          hold(delta.partial_json.length);
        } else call.bad = true;
        return [PING];
      }
      if (call) {
        held.delete(index);
        return [...release(index, call), written(event)];
      }
    }
    return [written(event)];
  };
  const hold = (more: number) => {
    holding += more;
    if (holding > GROK_EVENT_CAP) throw new Over("input");
  };
  // Past the cap: every held call is dropped and reported, and the answer fails, so Grok has a broken answer, not part
  // of one.
  const fail = (controller: TransformStreamDefaultController<Uint8Array>, over: Over) => {
    for (const call of held.values()) refused({ over: over.kind, tool: cut(call.block.name) });
    if (held.size === 0) refused({ over: over.kind });
    held.clear();
    rest = "";
    failed = true;
    controller.error(over);
  };
  let failed = false;
  const each = (controller: TransformStreamDefaultController<Uint8Array>, texts: string[]) => {
    try {
      for (const text of texts) for (const out of onEvent(text)) controller.enqueue(encoder.encode(out));
    } catch (error) {
      if (!(error instanceof Over)) throw error;
      fail(controller, error);
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      if (failed) return;
      // Only the new text is searched for an event's end (with the three characters before it, for a CRLF pair cut in
      // two), so an answer cut into many small pieces is read once, not again for each piece.
      const from = Math.max(0, rest.length - 3);
      rest += decoder.decode(chunk, { stream: true });
      const events: string[] = [];
      let start = 0;
      EVENT_END.lastIndex = from;
      for (let end = EVENT_END.exec(rest); end; end = EVENT_END.exec(rest)) {
        events.push(rest.slice(start, end.index));
        start = EVENT_END.lastIndex;
      }
      if (start > 0) rest = rest.slice(start);
      each(controller, events);
      if (!failed && rest.length > GROK_EVENT_CAP) fail(controller, new Over("event"));
    },
    flush(controller) {
      if (failed) return;
      rest += decoder.decode();
      if (rest.trim()) each(controller, [rest]);
      held.clear();
    },
  });
}

/** `base` with each answer's tool calls checked (grokToolCheck): what the proxy forwards with. */
export function checkGrokCalls(calls: GrokCalls, refused: (call: GrokRefusedCall) => void, base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.ok || !response.body) return response;
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(response.body.pipeThrough(grokToolCheck(calls, refused)), { status: response.status, statusText: response.statusText, headers });
  };
}

/** Grok's provider policy for one session: Goose's reading of usage, output limits and notes, with Grok's own routes,
 *  key, headers and body. */
export function grokPolicy(options: GrokPolicyOptions): ProviderPolicy {
  return {
    ...goosePolicy(options),
    id: "grok-anthropic",
    routes: gooseRoutes(options.model),
    // Grok sends its key both ways: either is read.
    keyOf: (headers) => String(headers["x-api-key"] ?? /^Bearer (.+)$/.exec(String(headers.authorization ?? ""))?.[1] ?? ""),
    header: (name, value) => {
      if (name === "anthropic-beta" && value.trim()) refuse(403, "an anthropic-beta value is not one the pinned Grok sends");
      return value;
    },
    apply: (body) => applyGrok(body, options),
    usageOf: grokUsage,
  };
}

/** The usage a Grok answer reports, read as Goose's is (the last message_delta's counts over message_start's), except
 *  that 0 input and 0 output tokens on an answer that holds a block is no reading: a gateway that translates another API
 *  writes zeros at message_start, and in its last delta too when its upstream said none, for an answer that ran all
 *  the same. Undefined books it at an unknown cost, never as a free turn. */
export function grokUsage(text: string): ProxyUsage | undefined {
  const usage = gooseUsage(text);
  // Any block event (start, delta or stop), since `text` may be only the answer's last part, where a block's stop still
  // sits before the last delta. The stream check writes each event anew, so it reads exactly so; inside a text it would
  // be escaped.
  if (usage && usage.input === 0 && usage.output === 0 && text.includes('"type":"content_block_')) return undefined;
  return usage;
}

export interface GrokProxyOptions {
  /** The run's model, as the provider names it. */
  model: string;
  provider: GooseProvider;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  maxOutputTokens?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** The fetch the proxy forwards with (a test's recorder); absent, the network. */
  fetch?: typeof fetch;
  /** The process that sends Grok's model requests, from the agent's pid: its agent host, which Grok starts below itself.
   *  Settles once it is found, or with undefined. Absent, the agent's own process. */
  caller?: (agent: number) => Promise<number | undefined>;
}

/** The proxy option for a Grok adapter (`acpAdapter`'s `proxy`): each Grok process gets a model proxy of its own, on the
 *  session's booking, and is pointed at it with GROK_PROXY_ENV (plain http on loopback), its key the proxy's own for the
 *  session, never the provider's. A provider stop on its content filter ends the drive. */
export function grokProxy(options: GrokProxyOptions): AcpProxy {
  return async (session) => {
    const server = session.server ?? MCP_SERVER;
    const refused = (call: GrokRefusedCall) => options.log?.("model proxy (grok-anthropic): the model's answer held a call or a block this session does not have; Grok never gets it as written", { ...call });
    const proxy = await startModelProxy({
      policy: grokPolicy({ model: options.model, tools: session.tools, server, ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(options.provider.auth ? { auth: options.provider.auth } : {}) }),
      hooks: session.models,
      ...(session.turn ? { turn: session.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.price ? { price: options.price } : {}),
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
      ...(options.log ? { log: options.log } : {}),
      fetch: checkGrokCalls({ server, tools: new Set(session.tools) }, refused, options.fetch),
      onFiltered: (message) => session.halt(new Error(message)),
      onFinal: (message) => session.halt(new Error(message)),
      // The key is in Grok's environment, which every process of its user can read: the proxy checks that it comes from
      // the process that sends Grok's requests (caller), never another. Enforced, unless the host's environment asks
      // for log only or off (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(process.env), ...(session.runId !== undefined ? { session: session.runId } : {}) },
    }, randomBytes(32).toString("base64url"));
    return {
      env: { [GROK_PROXY_ENV.url]: `${proxy.url}/v1`, [GROK_PROXY_ENV.key]: proxy.key },
      close: () => proxy.close(),
      admit: (pid) => proxy.admitProcess(options.caller ? options.caller(pid) : pid),
    };
  };
}
