// What Antigravity's (agy's) model requests may carry through the session's model proxy (@parcha/agentrun-kernel/host),
// and the proxy each agy process is pointed at. Written for AgentRun.
//
// agy 1.5.14 speaks the Gemini API (Google's genai SDK) to GOOGLE_GEMINI_BASE_URL, with GEMINI_API_KEY as its
// `x-goog-api-key`. Measured behind a recording origin, it sends only:
//  - the turn's `POST /v1beta/models/<model>:streamGenerateContent?alt=sse`, <model> the wire id of the model the session
//    set (`gemini-4-neon` for agy's `gemini-4-neon-high`), its body `contents`, `systemInstruction`, `generationConfig`
//    and `tools` holding `functionDeclarations` alone;
//  - a call with no tools on `gemini-3.1-flash-lite-preview` (its title), whatever model the session runs: not in the
//    table, so refused (403) and never paid for. agy ends its turns as before and asks it at most twice more;
//  - past its context limit, a compaction on the session's own model with its tools (a turn's request);
//  - for its own `search_web` tool, a call offering Google's hosted `googleSearch`: refused (a hosted tool), as is any
//    other tool that is not a function declaration.
// agy offers its model its own tools beside ours (read_file, run_command, write_file, ...), and has no setting that turns
// them off over ACP. The policy takes every function declaration out but our MCP server's tools at this start
// (`mcp_<server>_<tool>`, AcpProxySession.server and .tools), so the model is never offered one of agy's own; where none
// of ours is left, function calling is off (toolConfig mode NONE). The adapter refuses any call of agy's own that is
// asked anyway (recipe ownTools "refused").
// The model is the path's, and the path is the session's: a request on any other model is not in the table (403). A content
// part the provider would fetch (`fileData`, a URI) or one only its hosted code runner writes is refused, never trimmed.
// Inline data is an image or nothing: each image is held, before the request leaves, at what Gemini bills it as by its
// size (the kernel's image rule), never its bytes; audio, video, a PDF, whose bill no header bounds, are refused.
// `generationConfig.maxOutputTokens` is clamped, and thinking goes at a level the gateway meters (a budget or MINIMAL as
// LOW: THINKING_LEVELS). Usage is read from the answer's last `usageMetadata`, by its place in the
// answer (a long stream's last chunk walked back from its end), never from a function call's arguments: the prompt, less what the provider read from its cache, as input; the answer and its
// thoughts as output.
//
// Behind a gateway (a bearer key), each request leaves with the text it sends as `input` too (gatewayInputOf): LiteLLM's
// budget reservation counts a request's prompt from it, and drops it before it builds Gemini's request. A gateway's
// refusal for a spent key budget (`budget_exceeded`) ends the run in its own words (gatewayFinal).
//
// The proxy asks the session's booking (`AcpProxySession.models`) before each paid request and books it once it answers,
// priced by the host's `price`: the hooks every proxy-billed harness's proxy takes, so the run's cap and books hold.
import { randomBytes } from "node:crypto";
import { estimatedTokens, gatewayBudgetSpent, geminiAfterParts, geminiConversation, geminiInputAfter, geminiInputAfterMark, geminiInputMark, imageInputOf, LOCAL_COUNT_MARGIN, peerModeOf, providerInputOverhead, ProxyRefusal, startModelProxy, type CapCutSaid, type CapRefusalSaid, type ImageInput, type ModelProxyOptions, type ProviderPolicy, type ProxyRoute, type ProxyUsage, type StoppedInputCounter } from "@parcha/agentrun-kernel/host";
import type { CapCut, CapCutAgain } from "@parcha/agentrun-kernel";
import { capCutAgain } from "@parcha/agentrun-kernel/process";
import type { AcpProxy } from "../adapter.js";
import { MCP_SERVER } from "../calls.js";
import { failingStep, STEP_ENDS, type StepApi } from "./failing-step.js";

/** The model agy 1.5.14 asks a session's title on, whatever model the session runs. No route holds it: the title is
 *  refused (403), so a run pays for no title. */
export const AGY_SIDE_MODEL = "gemini-3.1-flash-lite-preview";
/** The model agy 1.5.14's tool rater (PolicyGuardian) escalates a pending tool call to, after a first look on
 *  AGY_SIDE_MODEL: measured in its terminal UI, each tool call before it runs. */
export const AGY_RATER_MODEL = "gemini-3.8-flash";

/** The keys a generateContent request may carry: the API's own client-side ones. `cachedContent` (a cache the provider
 *  holds) is not among them. */
const BODY_KEYS: ReadonlySet<string> = new Set(["contents", "systemInstruction", "tools", "toolConfig", "generationConfig", "safetySettings"]);
/** The fields a content part may carry: text, the model's thoughts and their signature, function calls and their
 *  responses, and inline data (a host tool's image). Not `fileData` (a URI the provider fetches), nor
 *  `executableCode`/`codeExecutionResult` (its hosted code runner's), nor `videoMetadata` or a part's own
 *  `mediaResolution` (which could bill an image above the rule it is held at). */
const PART_KEYS: ReadonlySet<string> = new Set(["text", "thought", "thoughtSignature", "functionCall", "functionResponse", "inlineData", "partMetadata"]);
/** The fields a part of a function's response may carry (Gemini 3's multimodal function responses): inline data alone. */
const RESPONSE_PART_KEYS: ReadonlySet<string> = new Set(["inlineData"]);
/** The answer's finish reasons that are the provider's content filter. */
const FILTERED: ReadonlySet<string> = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY"]);
/** The thinking levels a request leaves with: the ones a gateway answers on Gemini 4 natively, with the usage it billed.
 *  On a thinking budget, or at MINIMAL, it answers by a translation that reports every token count as 0 (measured on
 *  `gemini-4-neon`), so a request asking either goes at LOW: agy asks a budget on its title call (refused, on its own
 *  model) and MINIMAL on the call that rates a command. */
const THINKING_LEVELS: ReadonlySet<string> = new Set(["LOW", "MEDIUM", "HIGH"]);
/** The tokens a request keeps for its answer when its output is limited. */
const ANSWER_TOKENS_LEAST = 1024;
/** What agy's turn request keeps back for its one side request (OutputShare.beside): its title, sent with the first
 *  prompt at LOW thinking, at its own least (3,072 tokens: an answer and LOW's allowance) and its input (the title
 *  generator's prompt and the person's first words), priced at the output price, which is five times the input's. */
export const AGY_SIDE_TOKENS = 4_096;
/** How agy's turn requests share what the run has left (ProviderPolicy.outputShare). agy's turn sends one request at a
 *  time; beside it, a side request (its title, with the first prompt) is held at its own least (proxy.ts sideShareOf).
 *  A turn's request asks for what the run has left, less AGY_SIDE_TOKENS kept back for that title when nothing else is
 *  in flight, at its model's output price, at most 65,535 tokens (one under the 65,536 Gemini 4 takes), and never less
 *  than its least (geminiOutputLeast: its answer and its thinking). A gateway holds a request's output priced in full
 *  before it is sent, so asking past that share is what it refuses mid-run. */
export const AGY_OUTPUT_SHARE = { inFlight: 1, least: ANSWER_TOKENS_LEAST, most: 65_535, beside: AGY_SIDE_TOKENS } as const;
/** The thinking tokens a request may spend at its level, at most, beside its answer: Codex's allowances by effort
 *  (codex policy.ts REASONING_TOKENS_ALLOWED), Gemini publishing none. agy's turn asks HIGH. */
export const GEMINI_THINKING_ALLOWED: Readonly<Record<string, number>> = Object.freeze({ LOW: 2_048, MEDIUM: 8_192, HIGH: 16_384 });

/** The least output a Gemini body may be limited to and still answer (ProviderPolicy.outputLeast), as Codex's: 1,024
 *  tokens, and its thinking level's allowance (a body naming none thinks at HIGH, Gemini's default), or, once the session
 *  has seen its model think (`seen.most`, the most thoughtsTokenCount one of its answers reported), twice that most,
 *  never past the allowance. Gemini's thinking shares the output limit, so a limit is a least, not a budget: the request
 *  still goes with all the output its share of the cap buys, and an answer the limit cuts is the cap's cut. */
export function geminiOutputLeast(body: Record<string, unknown>, seen?: { most?: number }): number {
  const config = isPlain(body.generationConfig) ? body.generationConfig : {};
  const thinking = isPlain(config.thinkingConfig) ? config.thinkingConfig : {};
  const level = typeof thinking.thinkingLevel === "string" ? thinking.thinkingLevel.toUpperCase() : "HIGH";
  const allowed = GEMINI_THINKING_ALLOWED[level] ?? GEMINI_THINKING_ALLOWED.HIGH!;
  const most = seen?.most;
  return ANSWER_TOKENS_LEAST + (typeof most === "number" && Number.isSafeInteger(most) && most >= 0 ? Math.min(allowed, 2 * most) : allowed);
}

/** The path of a streamed and of a whole generateContent request on `model`. */
const streamPath = (model: string): string => `/v1beta/models/${model}:streamGenerateContent`;
const wholePath = (model: string): string => `/v1beta/models/${model}:generateContent`;

/** The routes: the session's model, streamed (`alt=sse`) or whole, and the side models named (`sideModels`, none by
 *  default: agy's title model, AGY_SIDE_MODEL, is refused, so a run pays for no title) sent on the session's. Nothing
 *  else: no model list, no token count, no file or cache API. */
export function geminiRoutes(model: string, sideModels: readonly string[] = []): readonly ProxyRoute[] {
  const routes: ProxyRoute[] = [
    { method: "POST", path: streamPath(model), query: ["alt=sse"] },
    { method: "POST", path: wholePath(model) },
  ];
  for (const side of new Set(sideModels)) {
    if (side === model) continue;
    routes.push({ method: "POST", path: streamPath(side), query: ["alt=sse"], upstreamPath: streamPath(model) });
    routes.push({ method: "POST", path: wholePath(side), upstreamPath: wholePath(model) });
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
  /** More MCP servers' tools, by server: offered beside `tools` (a pane's agy, whose sandbox server is its own). */
  servers?: Readonly<Record<string, readonly string[]>>;
  /** The models agy's side calls name, each sent on the session's model. Default its title model alone (AGY_SIDE_MODEL). */
  sideModels?: readonly string[];
  /** The replies agy cut off, put back into its turns' requests (interruptedReplies): its fetch must be the proxy's too. */
  replies?: InterruptedReplies;
  /** The context window the session's tool results are held to, in tokens (AcpProxySession.contextWindow): agy is told
   *  its conversation is full in time for it (toldFull). Absent: told what the provider counted. */
  contextWindow?: number;
  /** The words a turn's request the run's spend cap refused is answered in, as the model's answer (capAnswer), from the
   *  cap's refusal: a pane's agy, whose person reads its screen, where agy shows a refusal only inside its own error
   *  frame ("Error 400, Message: …, Status: …, Details: []"). Absent, or undefined for a refusal: refused as any, which
   *  a headless run ends on (turnRefusedWords). */
  capWords?: (refusal: CapRefusalSaid) => string | undefined;
  /** The words a turn's answer ends in when it stopped at the output the run's cap left it (MAX_TOKENS on a request the
   *  cap limited), from the cut and the output its answer billed (thinking included): the answer then ends clean in them
   *  (capCutAnswer). A pane's agy, which discards an answer cut at its limit and asks again, four times, each asked and
   *  paid, then shows "Output retries exhausted". Absent: the answer goes as it came, and the cut is told to the harness
   *  (onCut), as a headless run's is. */
  capCutWords?: (cut: CapCut, outputTokens: number | undefined) => string;
}

/** `text` as a whole answer of the model's on Gemini's API, for a request on `path`: one server-sent event on a streamed
 *  path, else the JSON. Nothing was sent, so it bills no token. */
export function geminiAnswer(text: string, path: string): { contentType: string; body: string } {
  const answer = { candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 } };
  return path.endsWith(":streamGenerateContent") ? { contentType: "text/event-stream", body: `data: ${JSON.stringify(answer)}\r\n\r\n` } : { contentType: "application/json", body: JSON.stringify(answer) };
}

/** A host tool's name as agy offers it to its model: `mcp_`, our MCP server's name at this start, `_`, the tool's. */
export const agyToolName = (name: string, server: string = MCP_SERVER): string => `mcp_${server}_${name}`;

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const refuse = (status: number, message: string): never => {
  throw new ProxyRefusal(status, message);
};

/** Inline data: an image (`image/...`), whose bill its size bounds. Any other media is refused. */
function inline(data: unknown, where: string): void {
  if (!isPlain(data)) return refuse(400, `inlineData in ${where} must be an object`);
  if (typeof data.mimeType !== "string" || !/^image\//i.test(data.mimeType)) refuse(403, `${where} holds inline data that is not an image (its bill has no bound this session can hold)`);
}

/** The parts of a function's response, where Gemini reads them as media: inline images alone. */
function responseParts(part: Record<string, unknown>, where: string): readonly Record<string, unknown>[] {
  const response = part.functionResponse;
  if (!isPlain(response) || response.parts === undefined) return [];
  if (!Array.isArray(response.parts)) return refuse(400, `a function response's parts in ${where} must be a list`);
  for (const inner of response.parts as unknown[]) {
    if (!isPlain(inner)) return refuse(400, `a function response's part in ${where} must be an object`);
    for (const key of Object.keys(inner)) if (!RESPONSE_PART_KEYS.has(key)) refuse(403, `${where} holds a function response's part (${key}) this session does not send`);
    if (inner.inlineData !== undefined) inline(inner.inlineData, where);
  }
  return response.parts as Record<string, unknown>[];
}

/** A content's parts (a message's, the system instruction's): only the fields listed in PART_KEYS, inline data an image. */
function parts(content: unknown, where: string): void {
  if (content === undefined) return;
  if (!isPlain(content)) return refuse(400, `${where} must be an object`);
  if (content.parts === undefined) return;
  if (!Array.isArray(content.parts)) return refuse(400, `${where}.parts must be a list`);
  for (const part of content.parts as unknown[]) {
    if (!isPlain(part)) return refuse(400, `a part in ${where} must be an object`);
    for (const key of Object.keys(part)) if (!PART_KEYS.has(key)) refuse(403, `${where} holds a part (${key}) this session does not send`);
    if (part.inlineData !== undefined) inline(part.inlineData, where);
    responseParts(part, where);
  }
}

/** The images a body `applyGemini` returned carries, where Gemini reads one as an image: a part of a content or of the
 *  system instruction, and a part of a function's response among them. An image-shaped object anywhere else (a call's
 *  arguments) is text to the provider, counted at its bytes. */
function geminiImages(body: Record<string, unknown>): ImageInput[] {
  const out: ImageInput[] = [];
  const contents = [...(Array.isArray(body.contents) ? body.contents : []), body.systemInstruction];
  for (const content of contents) {
    if (!isPlain(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts as unknown[]) {
      if (!isPlain(part)) continue;
      for (const each of [part, ...responseParts(part, "a content")]) if (isPlain(each.inlineData)) out.push(imageInputOf(each.inlineData.data));
    }
  }
  return out;
}

/** The output tokens a body asks for at most: its `generationConfig.maxOutputTokens`. */
const outputAsked = (body: Record<string, unknown>): number | undefined => {
  const config = body.generationConfig;
  const max = isPlain(config) ? config.maxOutputTokens : undefined;
  return typeof max === "number" && Number.isSafeInteger(max) && max > 0 ? max : undefined;
};

/** The most output tokens a second, thinking included, a Gemini model streams: about six times the fastest published.
 *  Artificial Analysis measures Gemini 4 Neon at 85 to 97 a second by its thinking level (2026-12), and the highest any
 *  source reports for it is 151. A stopped request's thinking it was not shown counts at most this many for each second
 *  it was open (ProviderPolicy.outputTokensPerSecondMost). */
export const GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST = 1_000;

/** One server-sent event's first candidate (its data, JSON), or none. */
function eventCandidate(event: string): Record<string, unknown> | undefined {
  const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
  if (!data) return undefined;
  let object: unknown;
  try {
    object = JSON.parse(data);
  } catch {
    return undefined;
  }
  const candidate = isPlain(object) && Array.isArray(object.candidates) ? object.candidates[0] : undefined;
  return isPlain(candidate) ? candidate : undefined;
}

/** The parts of one server-sent event's first candidate, or none. */
function eventParts(event: string, candidate = eventCandidate(event)): Record<string, unknown>[] {
  const content = candidate?.content;
  return isPlain(content) && Array.isArray(content.parts) ? content.parts.filter(isPlain) : [];
}

/** The content pieces one event carries: its parts' text, thought summaries included, and each function call's JSON;
 *  never the candidate, usage and model fields Gemini frames every piece in. */
const geminiContent = (event: string): string[] =>
  eventParts(event).flatMap((part) => [...(typeof part.text === "string" ? [part.text] : []), ...(isPlain(part.functionCall) ? [JSON.stringify(part.functionCall)] : [])]);

/** Their bytes, UTF-8 (ProviderPolicy.contentBytesOf). */
const geminiContentBytes = (event: string): number => geminiContent(event).reduce((sum, piece) => sum + Buffer.byteLength(piece), 0);

/** Their estimated tokens (ProviderPolicy.contentTokensOf). */
const geminiContentTokens = (event: string): number => geminiContent(event).reduce((sum, piece) => sum + estimatedTokens(piece), 0);

/** The thought bytes one event carries (ProviderPolicy.reasoningBytesOf): its thought parts' text (a summary, asked
 *  with includeThoughts), UTF-8. */
const geminiThoughtBytes = (event: string): number =>
  eventParts(event).reduce((sum, part) => sum + (part.thought === true && typeof part.text === "string" ? Buffer.byteLength(part.text) : 0), 0);

/** The thinking a body leaves unshown at most (ProviderPolicy.reasoningHidden): its thinking budget where it states one
 *  (0: thinking off), else its output bound, as Gemini thinks by default and at a level states no budget. A summary it
 *  streams (includeThoughts) is subtracted by the proxy as it comes. */
const geminiThinkingHidden = (body: Record<string, unknown>): number | undefined => {
  const asked = outputAsked(body);
  const config = isPlain(body.generationConfig) ? body.generationConfig : {};
  const thinking = isPlain(config.thinkingConfig) ? config.thinkingConfig : undefined;
  const budget = thinking?.thinkingBudget;
  if (typeof budget === "number" && Number.isFinite(budget) && budget >= 0) return asked === undefined ? budget : Math.min(budget, asked);
  return asked;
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

/** `body` with its thinking asked as a level the gateway meters (THINKING_LEVELS): a budget dropped, the level kept
 *  beside it, else LOW; MINIMAL sent as LOW. A level it does not know is refused. */
function meteredThinking(body: Record<string, unknown>): Record<string, unknown> {
  const config = body.generationConfig;
  if (config === undefined) return body;
  if (!isPlain(config)) return refuse(400, "generationConfig must be an object");
  const thinking = config.thinkingConfig;
  if (thinking === undefined) return body;
  if (!isPlain(thinking)) return refuse(400, "generationConfig.thinkingConfig must be an object");
  const { thinkingBudget, thinkingLevel, ...rest } = thinking;
  if (thinkingLevel !== undefined && typeof thinkingLevel !== "string") return refuse(400, "thinkingLevel must be a string");
  const asked = thinkingLevel?.toUpperCase();
  if (asked !== undefined && asked !== "MINIMAL" && !THINKING_LEVELS.has(asked)) return refuse(400, `thinkingLevel ${JSON.stringify(thinkingLevel).slice(0, 40)} is not one this session sends`);
  if (asked === undefined && thinkingBudget === undefined) return body;
  const level = asked === undefined || asked === "MINIMAL" ? "LOW" : asked;
  return { ...body, generationConfig: { ...config, thinkingConfig: { ...rest, thinkingLevel: level } } };
}

/** The body the provider gets: checked, its thinking at a metered level, its output clamped. The model is the route's
 *  (the path's), never the body's. */
export function applyGemini(body: unknown, options: GeminiPolicyOptions): Record<string, unknown> {
  if (!isPlain(body)) return refuse(400, "the body is not an object");
  for (const key of Object.keys(body)) if (!BODY_KEYS.has(key)) refuse(403, "generateContent: a key outside the API's own client-side ones is not allowed");
  if (!Array.isArray(body.contents)) refuse(400, "contents must be a list");
  for (const content of body.contents as unknown[]) parts(content, "a content");
  parts(body.systemInstruction, "systemInstruction");
  let out: Record<string, unknown> = meteredThinking(body);
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools)) refuse(400, "tools must be a list");
    const ours = new Set(options.tools.map((name) => agyToolName(name, options.server)));
    for (const [server, tools] of Object.entries(options.servers ?? {})) for (const name of tools) ours.add(agyToolName(name, server));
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
    const { tools: _offered, ...rest } = out;
    // None of ours left: the request offers no tool, and function calling is off, so the model calls none.
    out = kept.length ? { ...rest, tools: [{ functionDeclarations: kept }] } : { ...rest, toolConfig: { functionCallingConfig: { mode: "NONE" } } };
  }
  return limitGeminiOutput(out, options.maxOutputTokens ?? 65_536);
}

const tokenCount = (value: unknown): number | undefined => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);

/** The provider's own fields of an answer: the last finish reason a candidate says, the last usage, and whether the
 *  prompt was blocked. */
interface AnswerFields {
  finish?: string;
  usage?: Record<string, unknown>;
  blocked: boolean;
}

/** `into` with the provider's fields of one answer object (a stream's chunk, or a whole body) over it: its own
 *  `usageMetadata` and `promptFeedback`, and its candidates' `finishReason`, read by their place in the object. */
function fieldsOfObject(into: AnswerFields, object: Record<string, unknown>): void {
  const candidate = Array.isArray(object.candidates) ? object.candidates[0] : undefined;
  if (isPlain(candidate) && typeof candidate.finishReason === "string") into.finish = candidate.finishReason;
  if (isPlain(object.usageMetadata)) into.usage = object.usageMetadata;
  if (isPlain(object.promptFeedback) && typeof object.promptFeedback.blockReason === "string") into.blocked = true;
}

/** The JSON value that starts at `from` (after any whitespace) in `text`: a string or an object, read forward to its
 *  end; undefined when it does not end in `text` or does not parse. */
function valueAt(text: string, from: number): unknown {
  let at = from;
  while (at < text.length && /\s/.test(text[at]!)) at++;
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i]!;
    if (c === "\"") {
      for (i++; i < text.length && text[i] !== "\""; i++) if (text[i] === "\\") i++;
      if (depth > 0) continue;
    } else if (c === "{") {
      depth++;
      continue;
    } else if (c === "}") {
      if (--depth > 0) continue;
    } else if (depth > 0) continue;
    else return undefined;
    try {
      return JSON.parse(text.slice(at, i + 1)) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The provider's fields of the answer object whose text ends `text` (the end of a stream's last chunk, a line longer
 *  than the proxy keeps whole), read walking back from its last character. A key is the provider's only at its own depth
 *  in the object: `usageMetadata` and `promptFeedback` in the object itself, `finishReason` in a candidate (three deep). A
 *  function call's arguments are eight deep and the model's text is a string, so nothing the model writes, as words or
 *  as arguments, reads as one. The walk ends at the object's start, or where the kept text starts inside a string. */
function fieldsAtEnd(text: string): AnswerFields {
  const out: AnswerFields = { blocked: false };
  let depth = 0;
  for (let i = text.trimEnd().length - 1; i >= 0; i--) {
    const c = text[i]!;
    if (c === "\"") {
      // Walking back, every quote met outside a string ends one: its start is the last quote before it no backslash
      // escapes.
      let start = i - 1;
      for (; start >= 0; start--) {
        if (text[start] !== "\"") continue;
        let slashes = 0;
        for (let k = start - 1; k >= 0 && text[k] === "\\"; k--) slashes++;
        if (slashes % 2 === 0) break;
      }
      if (start < 0) break;
      let after = i + 1;
      while (after < text.length && /\s/.test(text[after]!)) after++;
      if (text[after] === ":") {
        const name = text.slice(start + 1, i);
        if (depth === 1 && name === "usageMetadata" && out.usage === undefined) {
          const usage = valueAt(text, after + 1);
          if (isPlain(usage)) out.usage = usage;
        } else if (depth === 1 && name === "promptFeedback") {
          const feedback = valueAt(text, after + 1);
          if (isPlain(feedback) && typeof feedback.blockReason === "string") out.blocked = true;
        } else if (depth === 3 && name === "finishReason" && out.finish === undefined) {
          const finish = valueAt(text, after + 1);
          if (typeof finish === "string") out.finish = finish;
        }
      }
      i = start;
    } else if (c === "}" || c === "]") depth++;
    else if (c === "{" || c === "[") {
      if (--depth === 0) break;
    }
  }
  return out;
}

/** The provider's fields of an answer, from its text as the proxy keeps it (whole, or a long one's first and last 64
 *  KiB). A whole body is read only whole: a cut one (or one longer than the proxy keeps) says none, as its end could be
 *  anywhere. A stream's chunks are each read whole, and its last line, ended by the provider's newline, from its end
 *  (fieldsAtEnd) when it is too long to have been kept whole. A line with no newline after it was cut, and says nothing. */
function answerFields(text: string): AnswerFields {
  const out: AnswerFields = { blocked: false };
  const lines = text.split(/\r?\n/);
  const first = lines.find((line) => line.trim() !== "");
  if (!first?.startsWith("data:")) {
    try {
      const parsed: unknown = JSON.parse(text);
      for (const object of Array.isArray(parsed) ? parsed : [parsed]) if (isPlain(object)) fieldsOfObject(out, object);
    } catch {
      /* cut, or longer than the proxy keeps: no fields */
    }
    return out;
  }
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === "") last--;
  for (let at = 0; at <= last; at++) {
    const line = lines[at]!;
    const data = line.startsWith("data:") ? line.slice(5) : line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // The line with no newline after it: one the proxy read whole as it ended (it hands each without its newline) parses,
      // and one the provider was still writing when the answer ended was cut, and none of it is read, never from its end.
      if (at === lines.length - 1) break;
      // A line cut where the proxy's kept start ends, or the start of a last line too long to keep whole: only the last
      // is read, from its end.
      if (at === last) {
        const end = fieldsAtEnd(data);
        if (end.finish !== undefined) out.finish = end.finish;
        if (end.usage !== undefined) out.usage = end.usage;
        if (end.blocked) out.blocked = true;
      }
      continue;
    }
    if (isPlain(parsed)) fieldsOfObject(out, parsed);
  }
  return out;
}

/** The usage an answer reports: its last `usageMetadata`, once a candidate said why it finished (or the prompt was
 *  blocked) or the stream ended in its error event (streamFailureOf: what it reported before the error, booked as the
 *  proxy books any provider's), and only when it counts the prompt. Input is the prompt less the tokens read from the
 *  provider's cache; output is the answer and its thoughts. */
export function geminiUsage(text: string): ProxyUsage | undefined {
  const fields = answerFields(text);
  if (fields.finish === undefined && !fields.blocked && streamFailureOf(text) === undefined) return undefined;
  const usage = fields.usage;
  if (!usage) return undefined;
  // A request always has a prompt: a usage counting none (a gateway's translation writes every count as 0) counted
  // nothing, and the request's cost is unknown, never $0.
  const prompt = tokenCount(usage.promptTokenCount);
  if (prompt === undefined || prompt === 0) return undefined;
  const cached = Math.min(tokenCount(usage.cachedContentTokenCount) ?? 0, prompt);
  const said = tokenCount(usage.thoughtsTokenCount);
  const thoughts = said ?? 0;
  const answer = tokenCount(usage.candidatesTokenCount) ?? 0;
  // Its thinking as Gemini reported it, 0 too: an answer that says it thought none is the session's thinking seen
  // (geminiOutputLeast), where one that says nothing of it is not.
  return { input: prompt - cached, output: answer + thoughts, cacheRead: cached, ...(said !== undefined ? { reasoning: said } : {}) };
}

/** The input an answer reported before its end (its last `usageMetadata`, which Gemini writes on every piece): the prompt
 *  less the tokens read from the provider's cache, and those, for a stop's price. Undefined when it counts no prompt (a
 *  gateway's translation writes every count as 0, or none until its end). */
export function geminiInputRead(text: string): { input: number; cacheRead: number } | undefined {
  const usage = answerFields(text).usage;
  if (!usage) return undefined;
  const prompt = tokenCount(usage.promptTokenCount);
  if (prompt === undefined || prompt === 0) return undefined;
  // A cache count it names that is not a count makes the reading none, never 0 (which would price the cached tokens as
  // fresh input and leave none at the cache rate: a different figure, not the bound). Absent (or null): none cached.
  const said = usage.cachedContentTokenCount;
  const cachedCount = said === undefined || said === null ? 0 : tokenCount(said);
  if (cachedCount === undefined) return undefined;
  const cached = Math.min(cachedCount, prompt);
  return { input: prompt - cached, cacheRead: cached };
}

/** Whether an answer was stopped by the provider's content filter: a filter finish reason, or a blocked prompt. */
function filtered(text: string): boolean {
  const { finish, blocked } = answerFields(text);
  return blocked || (finish !== undefined && FILTERED.has(finish));
}

/** Whether an answer was cut at its output limit (`MAX_TOKENS`), with the output it reports. */
function cut(text: string): { outputTokens?: number } | undefined {
  if (answerFields(text).finish !== "MAX_TOKENS") return undefined;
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

/** The text a request sends, for a gateway's budget reservation to count (the policy's `gatewayFields`, as `input`): its
 *  system instruction's and contents' text, their function calls and responses, and the tools it offers, as JSON. Not an
 *  image's bytes (Gemini bills an image by its size, a few hundred tokens, never its bytes) nor a thought's signature,
 *  which no tokenizer counts as the prompt.
 *
 *  LiteLLM (1.106.12, the gateway's) holds each request's worst case against its key before the request runs, its input
 *  counted from `messages`, `prompt` or `input` alone. A native Gemini body has none of them (`contents`), so it holds the
 *  model's whole context window as input: 1,048,576 tokens, $3.46 on gemini-4-neon, more than a run key's budget, which
 *  the hold then takes whole, so agy's next request, or a call beside the turn, is refused (`budget_exceeded`).
 *  The gateway builds Gemini's request from the API's own fields and drops `input`: Gemini reads, and bills, the request
 *  as it was. */
export function gatewayInputOf(body: Record<string, unknown>): string {
  const out: string[] = [];
  const contents = [body.systemInstruction, ...(Array.isArray(body.contents) ? body.contents : [])];
  for (const content of contents) {
    if (!isPlain(content) || !Array.isArray(content.parts)) continue;
    for (const part of content.parts as unknown[]) {
      if (!isPlain(part)) continue;
      if (typeof part.text === "string") out.push(part.text);
      if (isPlain(part.functionCall)) out.push(JSON.stringify(part.functionCall));
      if (isPlain(part.functionResponse)) {
        const { parts: _media, ...response } = part.functionResponse;
        out.push(JSON.stringify(response));
      }
    }
  }
  if (body.tools !== undefined) out.push(JSON.stringify(body.tools));
  return out.join("\n");
}

/** The statuses agy 1.5.14 asks its turn's request again on: AGY_TRIES requests in all, over about 2.5 minutes. Measured
 *  on the binary against a recording origin: 408, 429, 502, 503 and 504 are asked again; 400, 401, 403, 404, 409, 422,
 *  500, 501, 524 and 529 are not. An error event inside a stream that began 200 counts as the status it names when no
 *  words of the model's came before it, and is asked again whatever its code when some did. Either way agy then ends its
 *  turn (`end_turn`) with the error written up as its answer, so the run would complete on it. */
export const AGY_RETRIED_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504]);
/** How many requests agy sends for a turn's request that keeps failing with a status it retries. */
export const AGY_TRIES = 9;

/** How a turn's request failed, past its status: inside a stream that began 200 (`inStream`), and after the model's
 *  words had come (`afterWords`), which agy asks again whatever the error's code. */
export interface TurnFailure {
  inStream?: boolean;
  afterWords?: boolean;
}

/** The words the run ends in where agy gives up on its turn's request: at once on a status it does not retry, on the
 *  AGY_TRIES-th failure in a row on one it does (`failedInARow`, this one counted). The status alone: the provider's
 *  words (a gateway's, which can name its user) stay out of the run's. */
export function agyGivesUp(status: number, failedInARow: number, how: TurnFailure = {}): string | undefined {
  if (status < 400) return undefined;
  const said = how.inStream ? `${status} inside its answer` : String(status);
  if (!how.afterWords && !AGY_RETRIED_STATUSES.has(status)) return `model_request_failed: the model gateway failed the turn's request (${said}), and agy does not ask it again.`;
  if (failedInARow < AGY_TRIES) return undefined;
  return `model_request_failed: the model gateway failed the turn's request ${AGY_TRIES} times in a row (${said}), where agy stops asking.`;
}

/** How much of a turn's stream is kept to read its end by: its last event, and whether any came before it. */
const STREAM_TAIL = 64 * 1024;

/** The error a stream that began 200 ends in, as Gemini writes one (`data: {"error": {"code", "message", "status"}}`):
 *  its status (the error's code, else 500) and whether any event came before it (`cut`: the stream was longer than what
 *  was kept, so some did). Undefined for a stream that ends in anything else, a whole JSON body's included. */
export function streamFailureOf(text: string, cut = false): { status: number; afterWords: boolean } | undefined {
  const events = text.replace(/\r\n|\r/g, "\n").split("\n\n")
    .map((event) => event.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n"))
    .filter((data) => data && data !== "[DONE]");
  const last = events.at(-1);
  if (last === undefined) return undefined;
  let error: unknown;
  try {
    error = (JSON.parse(last) as Record<string, unknown> | null)?.error;
  } catch {
    return undefined;
  }
  if (!isPlain(error)) return undefined;
  const code = error.code;
  const status = typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
  return { status, afterWords: cut || events.length > 1 };
}

/** A turn's 200 body, passed on as it came; once it ends, `ended` is told the error it ended in (streamFailureOf), or
 *  undefined when it ended clean. A stream that does not end (its reader gone, the proxy's abort) tells nothing. */
function watchStreamEnd(ended: (failure: { status: number; afterWords: boolean } | undefined) => void): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let tail = "";
  let cut = false;
  const keep = (text: string) => {
    tail += text;
    if (tail.length > STREAM_TAIL) {
      tail = tail.slice(-STREAM_TAIL);
      cut = true;
    }
  };
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      keep(decoder.decode(chunk, { stream: true }));
    },
    flush() {
      keep(decoder.decode());
      ended(streamFailureOf(tail, cut));
    },
  });
}

/** The status the proxy answers agy with when the gateway sent no answer (a refused or reset connection): agy asks it
 *  again, as any 502. */
const NO_ANSWER_STATUS = 502;

/** The proxy's fetch, watched for where agy gives up on its turn's request (agyGivesUp): `halt` is told then, in those
 *  words, and the run fails instead of completing on the error agy writes up as its answer. Each answer goes to agy
 *  as it came and is booked as it came (a gateway's timeout at an unknown cost). Only the turn's own requests count
 *  (answersTurn): a side call neither fails the turn nor starts its count again; the turn's next answer, a stream that
 *  ends clean, does. A stream that began 200 and ends in an error event fails it (streamFailureOf). A fetch
 *  that throws counts as the proxy's 502, unless the proxy aborted it (a stall, which ends the turn itself, or agy gone).
 *  A refusal of the spent budget is the policy's (gatewayFinal) and is left to it. */
/** Whether a fetch goes to a generation endpoint (`:generateContent`, `:streamGenerateContent`): only those can be the
 *  turn's request. A count of a stopped request's input (geminiStoppedCounter, `:countTokens`) carries the turn's
 *  contents and tools, but its answer is no turn's, and its failure fails no turn. */
const generates = (input: string | URL | Request): boolean => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return /:(?:streamGenerateContent|generateContent)(?:\?|$)/.test(url);
};

export function watchTurnFailures(halt: (reason: Error) => void, base: typeof fetch = fetch): typeof fetch {
  let failedInARow = 0;
  const failed = (status: number, how: TurnFailure = {}) => {
    failedInARow += 1;
    const words = agyGivesUp(status, failedInARow, how);
    if (words) halt(new Error(words));
  };
  return async (input, init) => {
    let turn = false;
    try {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
      turn = generates(input) && isPlain(body) && answersTurn(body);
    } catch {
      turn = false;
    }
    let response: Response;
    try {
      response = await base(input, init);
    } catch (error) {
      if (turn && !init?.signal?.aborted) failed(NO_ANSWER_STATUS);
      throw error;
    }
    if (!turn) return response;
    if (response.status >= 400) {
      if (!gatewayFinal(response.status, await response.clone().text().catch(() => ""))) failed(response.status);
      return response;
    }
    if (!response.body) {
      failedInARow = 0;
      return response;
    }
    // A 200 is the turn's answer only once its stream ends clean: one that ends in an error event failed it.
    const body = response.body.pipeThrough(watchStreamEnd((failure) => {
      if (failure) failed(failure.status, { inStream: true, afterWords: failure.afterWords });
      else failedInARow = 0;
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/** The words the run ends in when the proxy refuses a turn's request before it is sent (ModelProxyOptions.onRefused: the
 *  session's own request, past the peer check): a provider-hosted tool, a provider-fetched part, a cache, a thinking level
 *  it does not send. agy asks no 400 or 403 again and writes it up as its answer, so the run would complete on it. The
 *  turn's request alone (answersTurn, read from the body agy sent): a side call's refusal ends nothing. */
export function turnRefusedWords(refusal: { status: number; message: string; body: unknown }): string | undefined {
  if (!isPlain(refusal.body) || !answersTurn(refusal.body)) return undefined;
  return `model_request_refused: the runner refused the turn's request before it was sent (${refusal.status}): ${refusal.message.slice(0, 200)}`;
}

/** The words and code a gateway's refusal for the run key's budget ends the run in: LiteLLM's `budget_exceeded` (a 4xx).
 *  No retry mends it while the run's requests hold the key, and agy would write the error up as its answer. Only on the
 *  turn's own request: a side call (one with no tools) refused beside a turn whose hold took most of the key goes to agy
 *  as it came; a key that is spent ends the run on the turn's next request. */
export function gatewayFinal(status: number, text: string, request: { answering: boolean } = { answering: true }): { message: string; code: string } | undefined {
  if (!request.answering) return undefined;
  if (!gatewayBudgetSpent(status, text)) return undefined;
  return { message: "The model gateway refused the run's request: the run's model budget there is spent.", code: "model_budget_spent" };
}

/** Whether a request body is the turn's own (ProviderPolicy.answers): it offers tools (ours, after apply; with none of ours
 *  left, function calling turned off). A side call (its command rating) offers none and sets no toolConfig. */
const answersTurn = (body: Record<string, unknown>): boolean => (Array.isArray(body.tools) && body.tools.length > 0) || body.toolConfig !== undefined;

/** The replies agy cut off, for one agy process: what `restore` puts back and `fetch` keeps. */
export interface InterruptedReplies {
  /** A turn's request with each reply kept put back: the policy's `apply`, so the request is held and priced with it. */
  restore(body: Record<string, unknown>): Record<string, unknown>;
  /** The proxy's fetch over `base`: keeps the text a turn's answer streamed when agy cut it off. */
  fetch(base?: typeof fetch): typeof fetch;
}

/** agy drops a reply the person interrupted (Esc) from its conversation. Its next request has the person's next words right
 *  after the words before, as if the model never answered, so a model asked to go on has nothing to go on from: it asks
 *  the person to paste what was on their screen. The proxy keeps what a turn's answer streamed when agy cut it off (its
 *  request aborted before the stream ended), and puts it back as the model's turn in each later request whose contents
 *  start with that request's and go on with a turn that is not the model's: the next request and every later one of that
 *  conversation, which leave it out too. Text alone: a call agy never ran has no response, which Gemini refuses, and a
 *  thought is the model's own. Matched by the contents as agy sent them (a compaction, which rewrites them, matches no
 *  more), the last `most` kept. */
export function interruptedReplies(most = 16): InterruptedReplies {
  const kept: { contents: readonly string[]; text: string }[] = [];
  // The contents agy sent, by the contents restore gave its request, for the fetch to key what it keeps by.
  const asked: { out: readonly string[]; sent: readonly string[] }[] = [];
  const wire = (contents: readonly unknown[]): string[] => contents.map((content) => JSON.stringify(content));
  /** The request `leaving` (the contents the fetch sees) is one restore gave: the same, or with the proxy's wrap-up note
   *  (addNote) after it, as one more part of its last turn or as a turn of its own. */
  const restored = (leaving: readonly unknown[]) => {
    const went = wire(leaving);
    return asked.findLast(({ out }) => {
      if (went.length !== out.length && went.length !== out.length + 1) return false;
      if (out.some((content, i) => i < out.length - 1 && content !== went[i])) return false;
      if (!out.length || went[out.length - 1] === out[out.length - 1]) return true;
      const last = JSON.parse(out[out.length - 1]!) as { role?: unknown; parts?: unknown[] };
      const now = leaving[out.length - 1] as { role?: unknown; parts?: unknown[] } | undefined;
      return went.length === out.length && isPlain(now) && now.role === last.role && Array.isArray(now.parts) && Array.isArray(last.parts) && now.parts.length === last.parts.length + 1 && JSON.stringify(now.parts.slice(0, -1)) === JSON.stringify(last.parts);
    })?.sent;
  };
  return {
    restore(body) {
      const contents = Array.isArray(body.contents) ? (body.contents as unknown[]) : [];
      const sent = wire(contents);
      let out = [...contents];
      // The longest first, so each goes in at its own place in what agy sent.
      for (const reply of [...kept].sort((a, b) => b.contents.length - a.contents.length)) {
        const at = reply.contents.length;
        const next = contents[at];
        if (sent.length <= at || (isPlain(next) && next.role === "model") || reply.contents.some((content, i) => content !== sent[i])) continue;
        out = [...out.slice(0, at), { role: "model", parts: [{ text: reply.text }] }, ...out.slice(at)];
      }
      asked.push({ out: wire(out), sent });
      if (asked.length > 4) asked.shift();
      return out.length === contents.length ? body : { ...body, contents: out };
    },
    fetch: (base = fetch) => async (input, init) => {
      let contents: readonly string[] | undefined;
      try {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
        if (isPlain(body) && answersTurn(body) && Array.isArray(body.contents)) contents = restored(body.contents);
      } catch {
        contents = undefined;
      }
      const response = await base(input, init);
      if (!contents || !response.ok || !response.body) return response;
      const decoder = new TextDecoder();
      let line = "";
      let text = "";
      let ended = false;
      const read = (chunk: string) => {
        const lines = (line + chunk).split("\n");
        line = lines.pop() ?? "";
        for (const one of lines) {
          if (!one.startsWith("data:")) continue;
          try {
            const event = JSON.parse(one.slice(5)) as { candidates?: { content?: { parts?: { text?: unknown; thought?: unknown }[] } }[] };
            for (const part of event.candidates?.[0]?.content?.parts ?? []) if (typeof part.text === "string" && part.thought !== true) text += part.text;
          } catch {}
        }
      };
      const signal = init?.signal;
      signal?.addEventListener("abort", () => {
        if (ended || !text.trim()) return;
        kept.push({ contents: contents!, text });
        if (kept.length > most) kept.shift();
      }, { once: true });
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          controller.enqueue(chunk);
          read(decoder.decode(chunk, { stream: true }));
        },
        flush() {
          ended = true;
        },
      }));
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
  };
}

/** A stopped request's input counted at the gateway (ProviderPolicy.countStoppedInput): LiteLLM's Gemini countTokens
 *  (`/v1beta/models/{model}:countTokens`), sent the request's contents, system instruction and tools, which it hands to
 *  the provider's own count. Its answer is read only when the provider counted (`litellm_count_source: "provider"`):
 *  the gateway's local estimate, or no source, is no count, and the stop keeps its bound. */
export const geminiStoppedCounter: StoppedInputCounter = {
  path: (path) => {
    const sent = /^(\/v1beta\/models\/[^/:]+):(?:streamGenerateContent|generateContent)$/.exec(path);
    return sent ? `${sent[1]}:countTokens` : undefined;
  },
  body: (body) => ({
    contents: Array.isArray(body.contents) ? body.contents : [],
    ...(isPlain(body.systemInstruction) ? { systemInstruction: body.systemInstruction } : {}),
    ...(Array.isArray(body.tools) ? { tools: body.tools } : {}),
  }),
  tokensOf: (answer) => (isPlain(answer) && answer.litellm_count_source === "provider" && typeof answer.totalTokens === "number" ? answer.totalTokens : undefined),
};

/** A prompt past the program's own thresholds for a full conversation, whatever its model: once an answer counted that many
 *  it asks its model for a summary before its next request. Measured again at every new pin (AGY_PIN). */
const AGY_FULL = 524_288;

/** What the request that sums a conversation up says in its last content. A person may write it too: see `toldFull`. */
const AGY_SUMMARY_ASK = "Write a continuation summary";

/** Whether `body` asks for that summary. */
function asksSummary(body: unknown): boolean {
  const last = isPlain(body) && Array.isArray(body.contents) ? body.contents.at(-1) : undefined;
  return isPlain(last) && Array.isArray(last.parts) && last.parts.some((part) => isPlain(part) && typeof part.text === "string" && part.text.includes(AGY_SUMMARY_ASK));
}

/** The turn's own requests, for the count of a step's tries (failingStep): never agy's summary, which it bounds itself. An
 *  answer ends by its candidate's finishReason, or the block of its prompt. A call's arguments are plain JSON here, so
 *  one that names a field of its own `finishReason` reads as an end too: its step is then counted as answered. */
export const AGY_STEPS: StepApi = {
  isStep: (body) => answersTurn(body) && !asksSummary(body),
  inputOf: (body) => [body.systemInstruction, body.contents],
  ends: /"(?:finishReason|blockReason)": ?"/,
  refusal: (body) => streamFailureOf(body)?.afterWords === false,
  // agy asks on after an answer with neither words nor a call (thoughts alone, too), at a call of a tool it was not
  // given, whatever was said beside it, and at a call in an answer cut at its output limit. Its words alone end its turn.
  reads: (body, limit) => {
    const given = new Set(toolsGiven(body));
    let words = false;
    let runs = false;
    let lost = false;
    let cut = false;
    return (event) => {
      const candidate = eventCandidate(event);
      for (const part of eventParts(event, candidate)) {
        if (isPlain(part.functionCall)) given.has(part.functionCall.name) ? (runs = true) : (lost = true);
        else if (part.thought !== true && typeof part.text === "string" && part.text !== "") words = true;
      }
      if (!cut && candidate?.finishReason === "MAX_TOKENS") {
        cut = true;
        limit();
      }
      return cut ? words && !runs && !lost : runs || (words && !lost);
    };
  },
};

/** agy's summaries, counted beside its steps: a turn whose summary never came whole has no answer, though agy calls it
 *  complete and says a line of its own. */
const AGY_SUMMARIES: StepApi = {
  isStep: (body) => answersTurn(body) && asksSummary(body),
  inputOf: AGY_STEPS.inputOf,
  ends: AGY_STEPS.ends,
  refusal: AGY_STEPS.refusal!,
  // Its words are the summary: one that ends without any is none.
  reads: () => {
    let words = false;
    return (event) => (words ||= eventParts(event).some((part) => part.thought !== true && typeof part.text === "string" && part.text.trim() !== ""));
  },
};

/** The names of the tools a Gemini body gives its model. */
const toolsGiven = (body: Record<string, unknown>): unknown[] =>
  (Array.isArray(body.tools) ? body.tools : []).flatMap((tool) => (isPlain(tool) && Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations : [])).map((each) => (isPlain(each) ? each.name : undefined));

/** The part of the session's window a conversation may fill before agy sums it up: there a result of 40 000 characters
 *  still comes whole (RESULT_WINDOW_SHARE of what is left). */
export const AGY_SUMMARY_SHARE = 0.55;

/** The part of the window a conversation grows by, at least, between two summaries, and the least one must win: a
 *  conversation that stays large after its summary (long instructions, a long last message) is not summed up after every
 *  step, and one that won less is not asked for again by the same process. */
const AGY_SUMMARY_APART = 0.125;

/**
 * What agy is told of its conversation's size, where the session's window is smaller than the one agy goes by. agy sums
 * its conversation up by the count its last answer reported, and takes no setting for it as a server, so an answer whose
 * prompt has filled AGY_SUMMARY_SHARE of the session's window says AGY_FULL in its place. Below that, and for what is
 * booked, the provider's own count stands. Returns the reader of one answer's events, asked for each streamed answer of
 * the turn's, `asks` for one to a request for a summary: every piece of an answer is told alike. Such a request is the
 * conversation's summary only after an answer told full (or as a process's first, after another one's), and made only once
 * its answer finished: a refused, stopped or broken one leaves the line where it was.
 */
export function toldFull(contextWindow: number): (asks?: boolean) => (data: string) => string | undefined {
  const at = Math.floor(contextWindow * AGY_SUMMARY_SHARE);
  const apart = Math.floor(contextWindow * AGY_SUMMARY_APART);
  /** The prompt from which agy is told. */
  let from = at;
  /** Whether the turn's last answer was told full; undefined before this process's first. */
  let told: boolean | undefined;
  /** The prompt the last summary was made of, until the answer after it. */
  let summed: number | undefined;
  return (asks = false) => {
    const summary = asks && told !== false;
    let full: boolean | undefined;
    let made: number | undefined;
    let finished = false;
    return (data) => {
      if (!data.includes('"promptTokenCount"') && !(summary && data.includes('"finishReason"'))) return undefined;
      let answer: unknown;
      try {
        answer = JSON.parse(data);
      } catch {
        return undefined;
      }
      if (!isPlain(answer)) return undefined;
      const usage = isPlain(answer.usageMetadata) ? answer.usageMetadata : {};
      const prompt = tokenCount(usage.promptTokenCount) ?? 0;
      if (summary) {
        if (prompt > 0) made = prompt;
        finished ||= Array.isArray(answer.candidates) && answer.candidates.some((each) => isPlain(each) && typeof each.finishReason === "string" && each.finishReason !== "");
        if (finished && made !== undefined) summed = made;
        return undefined;
      }
      if (prompt <= 0) return undefined;
      if (full === undefined) {
        // The first answer after a summary read what is left: how much it won says when the next one is due.
        if (summed !== undefined) from = prompt <= summed - apart ? Math.max(at, prompt + apart) : Number.POSITIVE_INFINITY;
        summed = undefined;
        if (prompt < at && from === Number.POSITIVE_INFINITY) from = at;
        full = told = prompt >= from && prompt < AGY_FULL;
      }
      if (!full) return undefined;
      const total = tokenCount(usage.totalTokenCount);
      return JSON.stringify({ ...answer, usageMetadata: { ...usage, promptTokenCount: AGY_FULL, ...(total !== undefined ? { totalTokenCount: total - prompt + AGY_FULL } : {}) } });
    };
  };
}

/** agy's provider policy for one session. */
export function geminiPolicy(options: GeminiPolicyOptions): ProviderPolicy {
  const told = options.contextWindow === undefined ? undefined : toldFull(options.contextWindow);
  /** The turn's requests whose answer is a stream, and whether each asks for a summary: only a stream's events are read to
   *  be changed (ProviderPolicy.rewrite), and a side call's answer says nothing of the conversation. */
  const streamed = new WeakMap<object, boolean>();
  return {
    id: "agy-gemini",
    routes: geminiRoutes(options.model, options.sideModels),
    keyOf: (headers) => String(headers["x-goog-api-key"] ?? ""),
    authHeaders: (credential): Record<string, string> => (options.auth === "x-goog-api-key" ? { "x-goog-api-key": credential } : { authorization: `Bearer ${credential}` }),
    apply: (body, route, context) => {
      if (told && context && route.path.endsWith(":streamGenerateContent") && isPlain(body) && answersTurn(body)) streamed.set(context, asksSummary(body));
      const out = applyGemini(body, options);
      return options.replies && answersTurn(out) ? options.replies.restore(out) : out;
    },
    answers: answersTurn,
    // Each image at what Gemini bills it as by its size, in place of its bytes; with tools, the general tool-prompt figure
    // (Gemini documents none of its own).
    serverInputOverhead: (body) => providerInputOverhead("gemini-generate", { tools: Array.isArray(body.tools) && body.tools.length > 0, images: geminiImages(body), model: options.model }),
    // A step after one Gemini billed, carried whole (its system instruction, tools and earlier contents unchanged): its
    // input bound is that bill and the bytes it adds (geminiInputAfter), where its own bytes bound every earlier step
    // again. Gemini through a gateway counts nothing, and no local count reads its tokenizer.
    inputAfter: geminiInputAfter,
    // The same, for a process with no answer of its own yet, from the records' last one.
    inputMark: geminiInputMark,
    inputAfterMark: geminiInputAfterMark,
    // agy's turn, its title and its tool rater go on one model, interleaved, each with its own system instruction and
    // tools: each step reads the last bill of its own conversation.
    conversationOf: geminiConversation,
    // Beside a bound read from the last bill, on its log line: the thought text and signature bytes it counts, which
    // Gemini may not bill as a prompt (a later, tighter bound is decided on those lines).
    inputAfterParts: geminiAfterParts,
    outputAsked,
    outputLeast: geminiOutputLeast,
    outputShare: AGY_OUTPUT_SHARE,
    limitOutput: limitGeminiOutput,
    addNote,
    usageOf: geminiUsage,
    ...(told ? { rewrite: (context: object) => (streamed.has(context) ? told(streamed.get(context)) : undefined), rewritesUnended: true } : {}),
    inputReadOf: geminiInputRead,
    // A stop has no usage (Gemini says it once a candidate finished): it counts the content that streamed, never the
    // framing, and the thinking it was not shown, at most a Gemini model's speed for the time it was open.
    contentBytesOf: geminiContentBytes,
    contentTokensOf: geminiContentTokens,
    reasoningBytesOf: geminiThoughtBytes,
    reasoningHidden: geminiThinkingHidden,
    outputTokensPerSecondMost: () => GEMINI_OUTPUT_TOKENS_PER_SECOND_MOST,
    filtered,
    cut,
    // A gateway (a bearer key) counts the prompt from `input` and drops it; Google's own API takes no field of its own.
    // A gateway's stop with no usage is billed at the host's figure: its input counted there (geminiStoppedCounter).
    ...(options.auth === "x-goog-api-key" ? {} : { gatewayFields: (body: Record<string, unknown>) => ({ input: gatewayInputOf(body) }), finalError: gatewayFinal, countStoppedInput: geminiStoppedCounter }),
    ...(options.capWords ? { capRefusalAnswer: capAnswer(options.capWords), againOf: againAfterRefusal(options.capWords) } : {}),
    ...(options.capCutWords ? { capCutAnswer: capCutAnswer(options.capCutWords) } : {}),
  };
}

/** One answer object, cut at its limit (a candidate's finishReason MAX_TOKENS), ended clean: STOP, any function call
 *  dropped, and the words added as its last part. Its usage is kept as it came, so it is booked at what was billed.
 *  Undefined: not cut. */
function endedClean(answer: unknown, words: (outputTokens: number | undefined) => string): Record<string, unknown> | undefined {
  if (!isPlain(answer) || !Array.isArray(answer.candidates) || !isPlain(answer.candidates[0]) || answer.candidates[0].finishReason !== "MAX_TOKENS") return undefined;
  const candidate = answer.candidates[0];
  const usage = isPlain(answer.usageMetadata) ? answer.usageMetadata : {};
  const billed = (tokenCount(usage.candidatesTokenCount) ?? 0) + (tokenCount(usage.thoughtsTokenCount) ?? 0);
  const content = isPlain(candidate.content) ? candidate.content : { role: "model" };
  // A call the cut may have left part way (a translated route writes unfinished arguments whole) is never run: the cut
  // answer keeps its words alone.
  const parts = (Array.isArray(content.parts) ? content.parts : []).filter((part) => !(isPlain(part) && part.functionCall !== undefined));
  const said = parts.some((part) => isPlain(part) && typeof part.text === "string" && part.thought !== true);
  const text = `${said ? "\n\n" : ""}${words(billed > 0 ? billed : undefined)}`;
  return { ...answer, candidates: [{ ...candidate, content: { ...content, parts: [...parts, { text }] }, finishReason: "STOP" }, ...answer.candidates.slice(1)] };
}

/** The person's last prompt in a Gemini body: its last user content that carries text and no tool's result. What agy
 *  sends again when its person asks again after the cap stopped a step. */
function promptOf(body: Record<string, unknown> | undefined): unknown {
  const contents = Array.isArray(body?.contents) ? body.contents : [];
  for (let k = contents.length - 1; k >= 0; k--) {
    const content = contents[k];
    if (!isPlain(content) || content.role !== "user" || !Array.isArray(content.parts)) continue;
    if (content.parts.some((part) => isPlain(part) && typeof part.text === "string") && !content.parts.some((part) => isPlain(part) && part.functionResponse !== undefined)) return content;
  }
  return undefined;
}

/** The bytes of `value` as JSON: what geminiInputAfter counts a content it adds at, a token a byte. */
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), "utf8");

/** What agy's next request adds after the cap refused a turn's request for room (ProviderPolicy.againOf), as the pinned
 *  build asks again: the refusal's words (capRefusalAnswer) as the model's turn, then its person's prompt again, each at
 *  its bytes with the local count's margin. The words are the most `words` says: the proxy gives it at most 300
 *  characters of the cap's words, here each the widest a character is in UTF-8 but for an escape, and figures of
 *  $99,999.99. Undefined for a body with no prompt. */
const againAfterRefusal = (words: (refusal: CapRefusalSaid) => string | undefined) => {
  let most: number | undefined;
  return (body: Record<string, unknown>): number | undefined => {
    const prompt = promptOf(body);
    if (prompt === undefined) return undefined;
    if (most === undefined) {
      const said = words({ message: "\u2026".repeat(300), figures: { spentUsd: 99_999.99, needsUsd: 99_999.99, leastCapUsd: 99_999.99 } });
      most = said === undefined ? 0 : jsonBytes({ role: "model", parts: [{ text: said }] });
    }
    return most + jsonBytes(prompt) + LOCAL_COUNT_MARGIN.perItem * 2;
  };
};

/** The cap's cut `cut` of a step agy asks again: agy keeps the cut answer whole in its history (`parts`, every part it
 *  streamed: its thought text, its words, its thought signatures; never the cap's words), and its person sends the prompt
 *  again (the last of `body`'s). The figure counts both at their bytes with the local count's margin (capCutAgain). */
const cutAsked = (cut: CapCut & { again?: CapCutAgain }, parts: readonly unknown[], body: Record<string, unknown> | undefined): CapCut => {
  const prompt = promptOf(body);
  return capCutAgain(cut, jsonBytes({ role: "model", parts }) + (prompt === undefined ? 0 : jsonBytes(prompt)) + LOCAL_COUNT_MARGIN.perItem * 2);
};

/** Each part of the first candidate of a Gemini answer (one streamed event, or the whole answer). */
const partsOf = (answer: unknown): unknown[] => {
  if (!isPlain(answer) || !Array.isArray(answer.candidates) || !isPlain(answer.candidates[0])) return [];
  const content = answer.candidates[0].content;
  return isPlain(content) && Array.isArray(content.parts) ? content.parts : [];
};

/** A turn's answer the run's cap cut (ProviderPolicy.capCutAnswer), ended clean in `words` of the cut: on the streamed
 *  path each whole event is read, and the one whose candidate stopped at MAX_TOKENS is written ended; every other byte
 *  goes as it came. */
const capCutAnswer = (words: (cut: CapCut, outputTokens: number | undefined) => string) => (response: Response, cut: CapCut & { again?: CapCutAgain }, request: { path: string; body?: Record<string, unknown>; cutSaid?: (said: CapCutSaid) => void }): Response => {
  if (!response.ok || !response.body) return response;
  /** Every part the answer streamed, read event by event: what agy keeps of it. */
  const streamed: unknown[] = [];
  const say = (outputTokens: number | undefined) => {
    const asked = cutAsked(cut, streamed, request.body);
    try {
      request.cutSaid?.({ ...(outputTokens === undefined ? {} : { outputTokens }), capUsd: asked.capUsd, raiseToUsd: asked.raiseToUsd });
    } catch {
      /* only the log line: the answer ends in its words */
    }
    return words(asked, outputTokens);
  };
  const headers = response.headers;
  if (!request.path.endsWith(":streamGenerateContent")) {
    const body = response.text().then((text) => {
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        return text;
      }
      streamed.push(...partsOf(answer));
      const ended = endedClean(answer, say);
      return ended ? JSON.stringify(ended) : text;
    });
    return new Response(new ReadableStream({ async start(controller) { controller.enqueue(new TextEncoder().encode(await body)); controller.close(); } }), { status: response.status, statusText: response.statusText, headers });
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let held = "";
  /** One whole event (its blank line included), ended clean when it is the cut. */
  const eventOut = (event: string): string => {
    const lines = event.split(/\r?\n/);
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, ""));
    if (data.length !== 1) return event;
    let answer: unknown;
    try {
      answer = JSON.parse(data[0]!);
    } catch {
      return event;
    }
    streamed.push(...partsOf(answer));
    if (!data[0]!.includes("MAX_TOKENS")) return event;
    const ended = endedClean(answer, say);
    return ended ? `data: ${JSON.stringify(ended)}${event.slice(event.search(/\r?\n\r?\n$/))}` : event;
  };
  const flush = (end: boolean): string => {
    let out = "";
    for (;;) {
      const at = /\r?\n\r?\n/.exec(held);
      if (!at) break;
      out += eventOut(held.slice(0, at.index + at[0].length));
      held = held.slice(at.index + at[0].length);
    }
    if (end) {
      out += held;
      held = "";
    }
    return out;
  };
  const ending = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      held += decoder.decode(chunk, { stream: true });
      const out = flush(false);
      if (out) controller.enqueue(encoder.encode(out));
    },
    flush(controller) {
      held += decoder.decode();
      const out = flush(true);
      if (out) controller.enqueue(encoder.encode(out));
    },
  }));
  return new Response(ending, { status: response.status, statusText: response.statusText, headers });
};
/** A turn's request the run's cap refused, answered as the model's answer in `words` of the refusal
 *  (ProviderPolicy.capRefusalAnswer): agy shows it as it shows any answer, its turn ends, and the person's next prompt
 *  asks again. No words for it: refused as any. */
const capAnswer = (words: (refusal: CapRefusalSaid) => string | undefined) => (refusal: CapRefusalSaid, request: { path: string }) => {
  const text = words(refusal);
  return text ? geminiAnswer(text, request.path) : undefined;
};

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
  /** The upstream is a LiteLLM gateway, as the host's configuration says (ModelProxyOptions.gateway). */
  gateway?: "litellm";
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

/** `base`, each event stream's comment lines (`: ...`) taken out, with the blank line that ends a block of nothing else.
 *  They say only that the stream is open, and agy (1.5.14) takes one for a broken answer: it drops the request. All else
 *  goes on byte for byte as it came. */
export function withoutComments(base: typeof fetch = fetch): typeof fetch {
  return async (input, init) => {
    const response = await base(input, init);
    if (!response.body || !/^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")) return response;
    const [LF, CR, COLON] = [10, 13, 58];
    let lineStart = true;
    /** The line under way is taken out. */
    let out = false;
    /** The block under way: a line of it went on, or a comment of it was taken out. */
    let begun = false;
    let commented = false;
    const lines = new TransformStream<Uint8Array, Uint8Array>({
      transform(piece, controller) {
        for (let at = 0; at < piece.length; ) {
          if (lineStart) {
            const blank = piece[at] === LF || piece[at] === CR;
            const comment = piece[at] === COLON;
            out = comment || (blank && commented && !begun);
            if (comment) commented = true;
            else if (blank) commented = begun = false;
            else begun = true;
          }
          const lf = piece.indexOf(LF, at);
          const end = lf < 0 ? piece.length : lf + 1;
          if (!out) controller.enqueue(piece.subarray(at, end));
          lineStart = lf >= 0;
          at = end;
        }
      },
    });
    return new Response(response.body.pipeThrough(lines), { status: response.status, statusText: response.statusText, headers: response.headers });
  };
}

/** The proxy option for an agy adapter (`acpAdapter`'s `proxy`): each agy process gets a model proxy of its own, on the
 *  session's booking, and is pointed at it with GOOGLE_GEMINI_BASE_URL (plain http on loopback) and GEMINI_API_KEY, the
 *  proxy's own key for the session, never the provider's. A provider stop on its content filter ends the drive, and so
 *  does a step whose answers kept breaking off or giving nothing (failingStep): agy asks for one again and again. */
export function geminiProxy(options: GeminiProxyOptions): AcpProxy {
  return async (session) => {
    const replies = interruptedReplies();
    const policy = geminiPolicy({ model: options.model, tools: session.tools, replies, ...(session.contextWindow ? { contextWindow: session.contextWindow } : {}), ...(session.server ? { server: session.server } : {}), ...(options.maxOutputTokens ? { maxOutputTokens: options.maxOutputTokens } : {}), ...(options.provider.auth ? { auth: options.provider.auth } : {}) });
    // A try that cost nothing is bounded by its count alone (agyGivesUp).
    const steps = failingStep({ api: AGY_STEPS, ...(options.log ? { log: options.log } : {}), ...(session.step ? { told: session.step } : {}), failingMs: Infinity });
    const summaries = failingStep({ api: AGY_SUMMARIES, ...(options.log ? { log: options.log } : {}), failingMs: Infinity });
    const sent = withoutComments(replies.fetch(options.provider.auth === "x-goog-api-key" ? options.fetch : watchTurnFailures((reason) => session.halt(reason), options.fetch)));
    // A gateway's count of a request's input carries the request's own contents and tools, and is no try of it.
    const tried = summaries.fetch(steps.fetch(sent));
    const proxy = await startModelProxy({
      policy: {
        ...policy,
        apply: async (body, route, context) => {
          const applied = await policy.apply(body, route, context);
          // A step after a summary that failed: agy went on without it.
          if (AGY_STEPS.isStep(applied)) summaries.begin();
          const words = steps.refused(applied) ?? summaries.refused(applied);
          return words === undefined ? applied : refuse(402, words);
        },
      },
      hooks: session.models,
      ...(session.turn ? { turn: session.turn } : {}),
      model: options.model,
      origin: options.provider.origin,
      credential: async () => (await options.provider.credential()) ?? "",
      ...(options.price ? { price: options.price } : {}),
      ...(options.provider.headers ? { headers: options.provider.headers } : {}),
      ...(options.provider.gateway ? { gateway: options.provider.gateway } : {}),
      ...(options.log ? { log: options.log } : {}),
      // Behind a gateway: where agy gives up on its turn's request, the run fails (watchTurnFailures).
      // The replies agy cuts off kept for its next requests (interruptedReplies).
      fetch: (input, init) => (generates(input) ? tried : sent)(input, init),
      onFiltered: (message) => session.halt(new Error(message)),
      onFinal: (message) => session.halt(new Error(message)),
      // A turn's request the proxy refuses before it is sent, with or without a gateway: the refusal is the runner's own.
      onRefused: (refusal) => {
        const words = STEP_ENDS.has(refusal.message) ? (summaries.failed() ?? steps.failed()) : turnRefusedWords(refusal);
        if (words) session.halt(new Error(words));
      },
      // Nor does the proxy write one of its own (withoutComments).
      keepAlive: false,
      // The key is in agy's environment, which every process of its user can read: the proxy checks that it comes from
      // the agy process (admit), never from its children (PEER_CHECK_ENV).
      peers: { mode: peerModeOf(process.env), ...(session.runId !== undefined ? { session: session.runId } : {}) },
    }, randomBytes(32).toString("base64url"));
    return { env: { GOOGLE_GEMINI_BASE_URL: proxy.url, GEMINI_API_KEY: proxy.key }, close: () => (steps.close(), summaries.close(), proxy.close()), begin: (kept) => (summaries.begin(), steps.begin(kept)), nothing: () => summaries.nothing() ?? steps.nothing(), admit: (pid) => proxy.admitProcess(pid) };
  };
}
