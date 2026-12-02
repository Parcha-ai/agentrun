// What Antigravity's (agy's) model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host),
// and the proxy each agy process is pointed at. Written for AgentRun.
//
// agy 1.5.14 speaks the Gemini API (Google's genai SDK) to GOOGLE_GEMINI_BASE_URL, with GEMINI_API_KEY as its
// `x-goog-api-key`. Measured behind a recording origin, it sends only:
//  - the turn's `POST /v1beta/models/<model>:streamGenerateContent?alt=sse`, <model> the wire id of the model the session
//    set (`gemini-4-neon` for agy's `gemini-4-neon-high`), its body `contents`, `systemInstruction`, `generationConfig`
//    and `tools` holding `functionDeclarations` alone;
//  - a side call with no tools on `gemini-3.1-flash-lite-preview` (a title), sent here on the session's own model
//    (ProxyRoute.upstreamPath), so nothing reaches a model the session does not run;
//  - for its own `search_web` tool, a call offering Google's hosted `googleSearch`: refused (a hosted tool), as is any
//    other tool that is not a function declaration.
// agy offers its model its own tools beside ours (read_file, run_command, write_file, ...), and has no setting that turns
// them off over ACP. The policy takes every function declaration out but our MCP server's tools at this start
// (`mcp_<server>_<tool>`, AcpProxySession.server and .tools), so the model is never offered one of agy's own; where none
// of ours is left, function calling is off (toolConfig mode NONE). The adapter refuses any call of agy's own that is
// asked anyway (recipe ownTools "refused").
// The model is the path's, and the path is the session's: a request on any other model is not in the table (403). A content
// part the provider would fetch (`fileData`, a URI) or one only its hosted code runner writes is refused, never trimmed.
// `generationConfig.maxOutputTokens` is clamped. Usage is read from the stream's last `usageMetadata`: the prompt, less
// what the provider read from its cache, as input; the answer and its thoughts as output.
//
// The proxy asks the session's booking (`AcpProxySession.models`) before each paid request and books it once it answers,
// priced by the host's `price`: the hooks every proxy-billed harness's proxy takes, so the run's cap and books hold.
import { randomBytes } from "node:crypto";
import { peerModeOf, ProxyRefusal, startModelProxy, type ModelProxyOptions, type ProviderPolicy, type ProxyRoute, type ProxyUsage } from "@parcha/agentrun-kernel/host";
import type { AcpProxy } from "../adapter.js";
import { MCP_SERVER } from "../calls.js";

/** The model agy 1.5.14 sends its side calls (a session's title) on, whatever model the session runs. */
export const AGY_SIDE_MODEL = "gemini-3.1-flash-lite-preview";

/** The keys a generateContent request may carry: the API's own client-side ones. `cachedContent` (a cache the provider
 *  holds) is not among them. */
const BODY_KEYS: ReadonlySet<string> = new Set(["contents", "systemInstruction", "tools", "toolConfig", "generationConfig", "safetySettings"]);
/** The fields a content part may carry: text, the model's thoughts and their signature, function calls and their
 *  responses, and inline data (a host tool's image). Not `fileData` (a URI the provider fetches), nor
 *  `executableCode`/`codeExecutionResult` (its hosted code runner's). */
const PART_KEYS: ReadonlySet<string> = new Set(["text", "thought", "thoughtSignature", "functionCall", "functionResponse", "inlineData", "partMetadata", "videoMetadata", "mediaResolution"]);
/** The answer's finish reasons that are the provider's content filter. */
const FILTERED: ReadonlySet<string> = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY"]);
/** The tokens a request keeps for its answer when its output is limited. */
const ANSWER_TOKENS_LEAST = 1024;

/** The path of a streamed and of a whole generateContent request on `model`. */
const streamPath = (model: string): string => `/v1beta/models/${model}:streamGenerateContent`;
const wholePath = (model: string): string => `/v1beta/models/${model}:generateContent`;

/** The routes: the session's model, streamed (`alt=sse`) or whole, and agy's side model sent on the session's. Nothing
 *  else: no model list, no token count, no file or cache API. */
export function geminiRoutes(model: string): readonly ProxyRoute[] {
  const routes: ProxyRoute[] = [
    { method: "POST", path: streamPath(model), query: ["alt=sse"] },
    { method: "POST", path: wholePath(model) },
  ];
  if (model !== AGY_SIDE_MODEL) {
    routes.push({ method: "POST", path: streamPath(AGY_SIDE_MODEL), query: ["alt=sse"], upstreamPath: streamPath(model) });
    routes.push({ method: "POST", path: wholePath(AGY_SIDE_MODEL), upstreamPath: wholePath(model) });
  }
  return Object.freeze(routes);
}

export interface GeminiPolicyOptions {
  /** The session's model, as the provider names it (`gemini-4-neon`). */
  model: string;
  /** The most output tokens one request may ask for. Default 65 536, what agy asks for. */
  maxOutputTokens?: number;
  /** How the provider takes its credential: `bearer` (a gateway's key) or `x-goog-api-key` (Google's own API). Default
   *  `bearer`. */
  auth?: "bearer" | "x-goog-api-key";
  /** The session's host tools, by their names (AcpProxySession.tools): the only function declarations the model is
   *  offered. */
  tools: readonly string[];
  /** Our MCP server's name at this start (AcpProxySession.server). Default `agentrun`. */
  server?: string;
}

/** A host tool's name as agy offers it to its model: `mcp_`, our MCP server's name at this start, `_`, the tool's. */
export const agyToolName = (name: string, server: string = MCP_SERVER): string => `mcp_${server}_${name}`;

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (status: number, message: string): never => {
  throw new ProxyRefusal(status, message);
};

/** A content's parts (a message's, the system instruction's): only the fields listed in PART_KEYS. */
function parts(content: unknown, where: string): void {
  if (content === undefined) return;
  if (!isPlain(content)) return refuse(400, `${where} must be an object`);
  if (content.parts === undefined) return;
  if (!Array.isArray(content.parts)) return refuse(400, `${where}.parts must be a list`);
  for (const part of content.parts as unknown[]) {
    if (!isPlain(part)) return refuse(400, `a part in ${where} must be an object`);
    for (const key of Object.keys(part)) if (!PART_KEYS.has(key)) refuse(403, `${where} holds a part (${key}) this session does not send`);
  }
}

/** The output tokens a body asks for at most: its `generationConfig.maxOutputTokens`. */
const outputAsked = (body: Record<string, unknown>): number | undefined => {
  const config = body.generationConfig;
  const max = isPlain(config) ? config.maxOutputTokens : undefined;
  return typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : undefined;
};

/** `body` with its output limited to `max` tokens; only the number gets smaller. */
export function limitGeminiOutput(body: Record<string, unknown>, max: number): Record<string, unknown> {
  const asked = outputAsked(body);
  const config = isPlain(body.generationConfig) ? body.generationConfig : {};
  const thinking = isPlain(config.thinkingConfig) ? config.thinkingConfig : undefined;
  const limited = asked === undefined ? max : Math.min(asked, max);
  const out: Record<string, unknown> = { ...config, maxOutputTokens: limited };
  // A thinking budget at or past the output limit is cut below it (Gemini 2.5's form; Gemini 3's thinkingLevel has none).
  if (thinking && typeof thinking.thinkingBudget === "number" && thinking.thinkingBudget > 0 && thinking.thinkingBudget >= limited) {
    out.thinkingConfig = { ...thinking, thinkingBudget: Math.max(0, limited - ANSWER_TOKENS_LEAST) };
  }
  return { ...body, generationConfig: out };
}

/** The body the provider gets: checked, its output clamped. The model is the route's (the path's), never the body's. */
export function applyGemini(body: unknown, options: GeminiPolicyOptions): Record<string, unknown> {
  if (!isPlain(body)) return refuse(400, "the body is not an object");
  for (const key of Object.keys(body)) if (!BODY_KEYS.has(key)) refuse(403, "generateContent: a key outside the API's own client-side ones is not allowed");
  if (!Array.isArray(body.contents)) refuse(400, "contents must be a list");
  for (const content of body.contents as unknown[]) parts(content, "a content");
  parts(body.systemInstruction, "systemInstruction");
  let out: Record<string, unknown> = body;
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) refuse(400, "tools must be a list");
    const ours = new Set(options.tools.map((name) => agyToolName(name, options.server)));
    const kept: unknown[] = [];
    for (const tool of body.tools as unknown[]) {
      if (!isPlain(tool)) refuse(400, "a tool must be an object");
      for (const key of Object.keys(tool as object)) if (key !== "functionDeclarations") refuse(403, `a provider-hosted tool (${key}) is not offered to this session's model`);
      const declared = (tool as Record<string, unknown>).functionDeclarations;
      if (declared === undefined) continue;
      if (!Array.isArray(declared)) refuse(400, "functionDeclarations must be a list");
      // agy's own tools are never offered: only ours, by the name agy gives them at this start.
      kept.push(...(declared as unknown[]).filter((d) => isPlain(d) && typeof d.name === "string" && ours.has(d.name)));
    }
    const { tools: _offered, ...rest } = body;
    // None of ours left: the request offers no tool, and function calling is off, so the model calls none.
    out = kept.length ? { ...rest, tools: [{ functionDeclarations: kept }] } : { ...rest, toolConfig: { functionCallingConfig: { mode: "NONE" } } };
  }
  return limitGeminiOutput(out, options.maxOutputTokens ?? 65_536);
}

const tokenCount = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** The chunks of an answer: a stream's `data:` lines, each parsed on its own (one cut at the kept window's edge is
 *  skipped), or a whole body's one object (or a list of them). */
function chunks(text: string): Record<string, unknown>[] {
  const lines = text.split(/\r?\n/);
  if (lines.some((line) => line.startsWith("data:"))) {
    const out: Record<string, unknown>[] = [];
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      try {
        const parsed: unknown = JSON.parse(line.slice(5));
        if (isPlain(parsed)) out.push(parsed);
      } catch {
        /* cut at the kept window's edge, or not JSON */
      }
    }
    return out;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed.filter(isPlain);
    return isPlain(parsed) ? [parsed] : [];
  } catch {
    return [];
  }
}

/** The finish reason the answer's last candidate says, if any chunk says one. */
const finishOf = (all: readonly Record<string, unknown>[]): string | undefined => {
  for (const chunk of [...all].reverse()) {
    const candidate = Array.isArray(chunk.candidates) ? chunk.candidates[0] : undefined;
    if (isPlain(candidate) && typeof candidate.finishReason === "string") return candidate.finishReason;
  }
  return undefined;
};

/** The usage an answer reports: its last `usageMetadata`, once a candidate said why it finished (or the prompt was
 *  blocked). Input is the prompt less the tokens read from the provider's cache; output is the answer and its thoughts. */
export function geminiUsage(text: string): ProxyUsage | undefined {
  const all = chunks(text);
  const blocked = all.some((chunk) => isPlain(chunk.promptFeedback) && typeof chunk.promptFeedback.blockReason === "string");
  if (finishOf(all) === undefined && !blocked) return undefined;
  const usage = [...all].reverse().map((chunk) => chunk.usageMetadata).find(isPlain);
  if (!usage) return undefined;
  const prompt = tokenCount(usage.promptTokenCount);
  if (prompt === undefined) return undefined;
  const cached = Math.min(tokenCount(usage.cachedContentTokenCount) ?? 0, prompt);
  const thoughts = tokenCount(usage.thoughtsTokenCount) ?? 0;
  const answer = tokenCount(usage.candidatesTokenCount) ?? 0;
  return { input: prompt - cached, output: answer + thoughts, cacheRead: cached, ...(thoughts ? { reasoning: thoughts } : {}) };
}

/** Whether an answer was stopped by the provider's content filter: a filter finish reason, or a blocked prompt. */
function filtered(text: string): boolean {
  const all = chunks(text);
  if (all.some((chunk) => isPlain(chunk.promptFeedback) && typeof chunk.promptFeedback.blockReason === "string")) return true;
  const finish = finishOf(all);
  return finish !== undefined && FILTERED.has(finish);
}

/** Whether an answer was cut at its output limit (`MAX_TOKENS`), with the output it reports. */
function cut(text: string): { outputTokens?: number } | undefined {
  if (finishOf(chunks(text)) !== "MAX_TOKENS") return undefined;
  const usage = geminiUsage(text);
  return usage ? { outputTokens: usage.output } : {};
}

/** `body` with `text` as a note the model reads after everything agy sent: a text part at the end of the last user
 *  content, or a user content of its own after a last one that is not the user's. */
function addNote(body: Record<string, unknown>, text: string): Record<string, unknown> {
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const note = { text: `<system-reminder>${text}</system-reminder>` };
  const last = contents.at(-1);
  if (isPlain(last) && last.role === "user" && Array.isArray(last.parts) && !last.parts.some((p) => isPlain(p) && "functionResponse" in p)) {
    return { ...body, contents: [...contents.slice(0, -1), { ...last, parts: [...last.parts, note] }] };
  }
  return { ...body, contents: [...contents, { role: "user", parts: [note] }] };
}

/** agy's provider policy for one session. */
export function geminiPolicy(options: GeminiPolicyOptions): ProviderPolicy {
  return {
    id: "agy-gemini",
    routes: geminiRoutes(options.model),
    keyOf: (headers) => String(headers["x-goog-api-key"] ?? ""),
    authHeaders: (credential): Record<string, string> => (options.auth === "x-goog-api-key" ? { "x-goog-api-key": credential } : { authorization: `Bearer ${credential}` }),
    apply: (body) => applyGemini(body, options),
    // The turn's own request offers tools (ours, after apply; with none of ours left, function calling turned off); a
    // side call (a title) offers none and sets no toolConfig.
    answers: (body) => (Array.isArray(body.tools) && body.tools.length > 0) || body.toolConfig !== undefined,
    outputAsked,
    outputLeast: () => ANSWER_TOKENS_LEAST,
    limitOutput: limitGeminiOutput,
    addNote,
    usageOf: geminiUsage,
    filtered,
    cut,
  };
}

/** The provider agy's requests go to through the proxy. */
export interface GeminiProvider {
  /** Its base: a gateway's, which serves Gemini's `/v1beta/models/...` itself. */
  origin: string;
  /** The provider key, read per request in this process. It never reaches agy. */
  credential: () => Promise<string | undefined> | string | undefined;
  /** How the provider takes it. Default `bearer`. */
  auth?: "bearer" | "x-goog-api-key";
  /** Headers sent with every model request (a gateway's spend tags): agy can neither set nor override them. */
  headers?: Readonly<Record<string, string>>;
}

export interface GeminiProxyOptions {
  /** The run's model, as the provider names it (`gemini-4-neon`). */
  model: string;
  provider: GeminiProvider;
  /** The price of a response; null (or no function) records its cost as unknown. */
  price?: ModelProxyOptions["price"];
  maxOutputTokens?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
  /** The fetch the proxy forwards with (a test's recorder); absent, the network. */
  fetch?: typeof fetch;
}

/** The proxy option for an agy adapter (`acpAdapter`'s `proxy`): each agy process gets a model proxy of its own, on the
 *  session's booking, and is pointed at it with GOOGLE_GEMINI_BASE_URL (plain http on loopback) and GEMINI_API_KEY, the
 *  proxy's own key for the session, never the provider's. A provider stop on its content filter ends the drive. */
export function geminiProxy(options: GeminiProxyOptions): AcpProxy {
  return async (session) => {
    const proxy = await startModelProxy({
      policy: geminiPolicy({ model: options.model, tools: session.tools, ...(session.server ? { server: session.server } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(options.provider.auth ? { auth: options.provider.auth } : {}) }),
      hooks: session.models,
      ...(session.turn ? { turn: session.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.price ? { price: options.price } : {}),
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.log ? { log: options.log } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      onFiltered: (message) => session.halt(new Error(message)),
      onFinal: (message) => session.halt(new Error(message)),
      // The key is in agy's environment, which every process of its user can read: the proxy checks that it comes from
      // the agy process (admit), never from its children (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(process.env), ...(session.runId !== undefined ? { session: session.runId } : {}) },
    }, randomBytes(32).toString("base64url"));
    return { env: { GOOGLE_GEMINI_BASE_URL: proxy.url, GEMINI_API_KEY: proxy.key }, close: () => proxy.close(), admit: (pid) => proxy.admitProcess(pid) };
  };
}
