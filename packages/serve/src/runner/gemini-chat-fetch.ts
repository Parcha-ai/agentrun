// The route's translation onto Gemini's API (wires.ts TRANSLATED: an OpenRouter model on the gemini-generate wire): a
// fetch that answers Gemini's `POST /v1beta/models/<id>:streamGenerateContent?alt=sse` and `:generateContent` by sending
// OpenRouter's chat completions (`<OPENROUTER_BASE>/v1/chat/completions`, streamed) on the server's OpenRouter key, read
// per request. A harness that speaks Gemini's API alone (agy) runs a Gemini model OpenRouter serves this way, its proxy
// forwarding with this fetch (provider.ts routedProvider), and holds no key of OpenRouter's.
//
// What crosses, each way:
//  - the system instruction, text, inline images (as data: URLs), function declarations (`parameters`, Gemini's OpenAPI
//    schema with its upper-case types, or `parametersJsonSchema`), the function calling mode (AUTO, ANY, NONE, and the
//    names it allows), and the generation settings OpenRouter takes (temperature, top_p, top_k, max_tokens, stop, a JSON
//    answer, thinking as a reasoning effort or budget);
//  - a function call is an assistant tool call under the call's own id, else one made from its place; a function's
//    response is a `tool` message, matched to its call by id, else by name in the order the calls came;
//  - the answer streams back as Gemini's chunks: text as it comes, the model's reasoning as thought parts (only where
//    thinkingConfig.includeThoughts asks for them), each tool call whole once its arguments are, and a last chunk with the
//    finish reason and `usageMetadata` (the prompt, the cache read, the answer and its thoughts), the fields the Gemini
//    proxy books from by their place (run-adapters-acp host/gemini-proxy.ts), and, where OpenRouter stated what the
//    answer cost, that figure as `usage.cost` beside them, where the kernel's model proxy reads an answer's own cost
//    (usageCostOf), as the route's Messages and Responses translations pass it on;
//  - OpenRouter's `reasoning_details` (Gemini's own thought signatures, which a Gemini model needs back with its tool
//    calls on the next request) ride in the answer's `thoughtSignature`, base64 of their JSON, and are put back on the
//    assistant message when the client sends that part again: nothing is kept here between requests;
//  - an OpenRouter refusal answers as Gemini's error (`{error: {code, message, status}}`) at the same status, its words
//    with the key and the server's secrets cut; an error inside OpenRouter's stream ends the stream with one.
// The client's abort ends the request to OpenRouter.
import type { ProviderAnswer } from "@parcha/agentrun-kernel/host";
import { applyOpenRouterReportedCost } from "@earendil-works/pi-ai/utils/openrouter-cost";
import { OPENROUTER_BASE } from "../provider.js";

export type GeminiChatOptions = {
  /** The model as OpenRouter names it (`google/gemini-4-neon`). */
  readonly model: string;
  /** The OpenRouter key, read per request. */
  readonly key: () => string | undefined;
  /** OpenRouter's API base (OPENROUTER_BASE); tests point it at a loopback stand-in. */
  readonly base?: string;
  /** Headers every request carries (AgentRun's attribution). */
  readonly headers?: Readonly<Record<string, string>>;
  /** What the request is sent with (fetch). */
  readonly fetch?: typeof fetch;
  /** Cuts the server's secrets from words that go back to the client. */
  readonly redact?: (text: string) => string;
};

type Json = Record<string, unknown>;
const isPlain = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

/** The paths answered: a model's streamed and whole generateContent. */
const PATH = /\/v1beta\/models\/([^/:]+):(streamGenerateContent|generateContent)$/;

/** What marks a thought signature as this translation's: base64 of `{"agentrun":1,"reasoning_details":[...]}`. */
const SIGNATURE_MARK = 1;

/** Gemini's status words for an HTTP status. */
function statusWord(status: number): string {
  if (status === 400) return "INVALID_ARGUMENT";
  if (status === 401) return "UNAUTHENTICATED";
  if (status === 402 || status === 403) return "PERMISSION_DENIED";
  if (status === 404) return "NOT_FOUND";
  if (status === 408 || status === 504) return "DEADLINE_EXCEEDED";
  if (status === 409) return "ABORTED";
  if (status === 429) return "RESOURCE_EXHAUSTED";
  if (status === 502 || status === 503) return "UNAVAILABLE";
  if (status >= 400 && status < 500) return "FAILED_PRECONDITION";
  return "INTERNAL";
}

const geminiError = (status: number, message: string) => ({ error: { code: status, message, status: statusWord(status) } });
const errorResponse = (status: number, message: string): Response => Response.json(geminiError(status, message), { status });

/** Gemini's finish reason for OpenRouter's. */
export function finishOf(reason: unknown): string {
  if (reason === "length") return "MAX_TOKENS";
  if (reason === "content_filter") return "SAFETY";
  if (reason === "error") return "OTHER";
  return "STOP";
}

/** A thought signature holding `details` (OpenRouter's reasoning_details). */
export function signatureOf(details: readonly unknown[]): string {
  return Buffer.from(JSON.stringify({ agentrun: SIGNATURE_MARK, reasoning_details: details }), "utf8").toString("base64");
}

/** The reasoning_details a thought signature of this translation's holds; none for any other. */
export function detailsOf(signature: unknown): unknown[] | undefined {
  if (typeof signature !== "string" || !signature) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(signature, "base64").toString("utf8")) as unknown;
    return isPlain(parsed) && parsed.agentrun === SIGNATURE_MARK && Array.isArray(parsed.reasoning_details) ? parsed.reasoning_details : undefined;
  } catch {
    return undefined;
  }
}

/** Gemini's OpenAPI schema as JSON Schema: its upper-case types lower-cased, `nullable` as a null type, the rest kept. */
export function jsonSchemaOf(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(jsonSchemaOf);
  if (!isPlain(schema)) return schema;
  const out: Json = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "nullable") continue;
    if (key === "type" && typeof value === "string") out.type = value.toLowerCase();
    else if (key === "properties" && isPlain(value)) out.properties = Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, jsonSchemaOf(inner)]));
    else if (key === "items" || key === "anyOf" || key === "oneOf" || key === "allOf" || key === "not" || key === "additionalProperties") out[key] = jsonSchemaOf(value);
    else if (key === "propertyOrdering") continue;
    else out[key] = value;
  }
  if (schema.nullable === true && typeof out.type === "string") out.type = [out.type, "null"];
  return out;
}

/** The chat completion request for a Gemini generateContent body. */
export function chatRequestOf(body: Json, model: string): Json {
  const messages: Json[] = [];
  const system = isPlain(body.systemInstruction) && Array.isArray(body.systemInstruction.parts) ? body.systemInstruction.parts : [];
  const systemText = system.filter(isPlain).map((part) => (typeof part.text === "string" ? part.text : "")).filter(Boolean).join("\n\n");
  if (systemText) messages.push({ role: "system", content: systemText });

  // The calls not yet answered, in order: a response with no id takes the first of its name.
  const pending: { id: string; name: string }[] = [];
  /** A function response as a tool message right after the calls it answers; one that answers none, its words for the
   *  next user message (`late`), with its media. */
  const answer = (response: Json, late: Json[]) => {
    const name = typeof response.name === "string" ? response.name : "";
    const byId = typeof response.id === "string" ? pending.findIndex((call) => call.id === response.id) : -1;
    const at = byId >= 0 ? byId : pending.findIndex((call) => call.name === name);
    const { parts: media, ...rest } = response;
    const said = JSON.stringify(rest.response ?? {});
    if (at >= 0) {
      const [call] = pending.splice(at, 1);
      messages.push({ role: "tool", tool_call_id: call!.id, content: said });
    } else {
      late.push({ type: "text", text: `The function ${name} returned: ${said}` });
    }
    for (const inner of Array.isArray(media) ? media.filter(isPlain) : []) if (isPlain(inner.inlineData)) late.push(imagePart(inner.inlineData));
  };
  const contents = Array.isArray(body.contents) ? body.contents : [];
  contents.forEach((content, at) => {
    if (!isPlain(content)) return;
    const parts = (Array.isArray(content.parts) ? content.parts : []).filter(isPlain);
    if (content.role === "model") {
      const text: string[] = [];
      const calls: Json[] = [];
      let details: unknown[] | undefined;
      parts.forEach((part, index) => {
        const signed = detailsOf(part.thoughtSignature);
        if (signed && !details) details = signed;
        if (typeof part.text === "string" && part.thought !== true) text.push(part.text);
        if (isPlain(part.functionCall)) {
          const call = part.functionCall;
          const name = typeof call.name === "string" ? call.name : "";
          const id = typeof call.id === "string" && call.id ? call.id : `call_${at}_${index}`;
          pending.push({ id, name });
          calls.push({ id, type: "function", function: { name, arguments: JSON.stringify(call.args ?? {}) } });
        }
      });
      const joined = text.join("");
      if (joined || calls.length || details) messages.push({ role: "assistant", content: joined || (calls.length ? null : ""), ...(calls.length ? { tool_calls: calls } : {}), ...(details ? { reasoning_details: details } : {}) });
      // A function response in the model's own turn (agy sends its tool results so): each a tool message after its call.
      const late: Json[] = [];
      for (const part of parts) if (isPlain(part.functionResponse)) answer(part.functionResponse, late);
      if (late.length) messages.push({ role: "user", content: late.every((p) => p.type === "text") ? late.map((p) => p.text).join("") : late });
      return;
    }
    // The user's: function responses first (each right after the calls it answers), then the rest as one message.
    const said: Json[] = [];
    const late: Json[] = [];
    for (const part of parts) {
      if (isPlain(part.functionResponse)) {
        answer(part.functionResponse, late);
        continue;
      }
      if (typeof part.text === "string" && part.thought !== true) said.push({ type: "text", text: part.text });
      if (isPlain(part.inlineData)) said.push(imagePart(part.inlineData));
    }
    const all = [...late, ...said];
    if (!all.length) return;
    messages.push({ role: "user", content: all.every((p) => p.type === "text") ? all.map((p) => p.text).join("") : all });
  });

  const request: Json = { model, messages, stream: true, stream_options: { include_usage: true }, usage: { include: true } };
  const declared = (Array.isArray(body.tools) ? body.tools : []).filter(isPlain).flatMap((tool) => (Array.isArray(tool.functionDeclarations) ? tool.functionDeclarations.filter(isPlain) : []));
  const calling = isPlain(body.toolConfig) && isPlain(body.toolConfig.functionCallingConfig) ? body.toolConfig.functionCallingConfig : undefined;
  const mode = typeof calling?.mode === "string" ? calling.mode.toUpperCase() : "AUTO";
  const allowed = Array.isArray(calling?.allowedFunctionNames) ? new Set(calling.allowedFunctionNames.filter((n): n is string => typeof n === "string")) : undefined;
  const offered = declared.filter((d) => typeof d.name === "string" && (!allowed?.size || allowed.has(d.name)));
  if (offered.length) {
    request.tools = offered.map((d) => ({
      type: "function",
      function: {
        name: d.name,
        ...(typeof d.description === "string" ? { description: d.description } : {}),
        parameters: d.parametersJsonSchema ?? (d.parameters !== undefined ? jsonSchemaOf(d.parameters) : { type: "object", properties: {} }),
      },
    }));
    if (mode === "NONE") request.tool_choice = "none";
    else if (mode === "ANY") request.tool_choice = offered.length === 1 ? { type: "function", function: { name: offered[0]!.name } } : "required";
    else request.tool_choice = "auto";
  }

  const config = isPlain(body.generationConfig) ? body.generationConfig : {};
  if (typeof config.temperature === "number") request.temperature = config.temperature;
  if (typeof config.topP === "number") request.top_p = config.topP;
  if (typeof config.topK === "number") request.top_k = config.topK;
  if (typeof config.maxOutputTokens === "number") request.max_tokens = config.maxOutputTokens;
  if (typeof config.seed === "number") request.seed = config.seed;
  if (typeof config.presencePenalty === "number") request.presence_penalty = config.presencePenalty;
  if (typeof config.frequencyPenalty === "number") request.frequency_penalty = config.frequencyPenalty;
  if (Array.isArray(config.stopSequences) && config.stopSequences.length) request.stop = config.stopSequences;
  const schema = config.responseJsonSchema ?? (config.responseSchema !== undefined ? jsonSchemaOf(config.responseSchema) : undefined);
  if (schema !== undefined) request.response_format = { type: "json_schema", json_schema: { name: "response", schema } };
  else if (config.responseMimeType === "application/json") request.response_format = { type: "json_object" };
  const thinking = isPlain(config.thinkingConfig) ? config.thinkingConfig : undefined;
  if (thinking) {
    const level = typeof thinking.thinkingLevel === "string" ? thinking.thinkingLevel.toLowerCase() : undefined;
    const budget = typeof thinking.thinkingBudget === "number" ? thinking.thinkingBudget : undefined;
    if (level && ["minimal", "low", "medium", "high"].includes(level)) request.reasoning = { effort: level };
    else if (budget !== undefined && budget > 0) request.reasoning = { max_tokens: budget };
    else if (budget === 0) request.reasoning = { effort: "minimal" };
    else if (budget !== undefined) request.reasoning = { enabled: true };
  }
  return request;
}

function imagePart(data: Json): Json {
  const mime = typeof data.mimeType === "string" ? data.mimeType : "application/octet-stream";
  return { type: "image_url", image_url: { url: `data:${mime};base64,${typeof data.data === "string" ? data.data : ""}` } };
}

/** OpenRouter's reasoning_details pieces, as a stream sends them, joined: pieces of one detail (its type and index) have
 *  their text, summary and data joined and their other fields taken from the last that has one. */
function joinDetails(pieces: readonly Json[]): Json[] {
  const out: Json[] = [];
  const by = new Map<string, Json>();
  for (const piece of pieces) {
    const key = `${String(piece.type)}#${String(piece.index ?? out.length)}`;
    const had = by.get(key);
    if (!had) {
      const fresh = { ...piece };
      by.set(key, fresh);
      out.push(fresh);
      continue;
    }
    for (const [name, value] of Object.entries(piece)) {
      if ((name === "text" || name === "summary" || name === "data") && typeof value === "string") had[name] = `${typeof had[name] === "string" ? had[name] : ""}${value}`;
      else if (value !== undefined && value !== null) had[name] = value;
    }
  }
  return out;
}

/** An answer as it streams in: its text, reasoning, tool calls, finish and usage. */
class Answer {
  calls: { id?: string; name?: string; args: string }[] = [];
  details: Json[] = [];
  finish: unknown;
  usage: Json | undefined;
  id: string | undefined;
  failed: { status: number; message: string } | undefined;
  /** Whether the model began its answer: any text, reasoning or tool call came, or a usage counting output. A failure
   *  after it is the model's work cut short, never a refusal. */
  began = false;

  /** One chunk of OpenRouter's stream: the Gemini parts to send now (text, and thoughts when asked). */
  add(chunk: Json, thoughts: boolean): Json[] {
    if (typeof chunk.id === "string") this.id = chunk.id;
    if (isPlain(chunk.usage)) {
      this.usage = chunk.usage;
      if (typeof chunk.usage.completion_tokens === "number" && chunk.usage.completion_tokens > 0) this.began = true;
    }
    if (isPlain(chunk.error)) {
      const status = typeof chunk.error.code === "number" && chunk.error.code >= 400 && chunk.error.code < 600 ? chunk.error.code : 502;
      this.failed = { status, message: typeof chunk.error.message === "string" ? chunk.error.message : "the model's answer failed" };
    }
    const parts: Json[] = [];
    const choice = Array.isArray(chunk.choices) && isPlain(chunk.choices[0]) ? chunk.choices[0] : undefined;
    if (!choice) return parts;
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) this.finish = choice.finish_reason;
    const delta = isPlain(choice.delta) ? choice.delta : isPlain(choice.message) ? choice.message : {};
    const filled = (value: unknown) => (typeof value === "string" && value.length > 0) || (Array.isArray(value) && value.length > 0);
    if (["content", "reasoning", "reasoning_details", "tool_calls"].some((field) => filled(delta[field]))) this.began = true;
    if (Array.isArray(delta.reasoning_details)) this.details.push(...delta.reasoning_details.filter(isPlain));
    if (thoughts && typeof delta.reasoning === "string" && delta.reasoning) parts.push({ text: delta.reasoning, thought: true });
    if (typeof delta.content === "string" && delta.content) parts.push({ text: delta.content });
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.filter(isPlain).forEach((call, order) => {
        const index = typeof call.index === "number" ? call.index : order;
        const into = (this.calls[index] ??= { args: "" });
        if (typeof call.id === "string" && call.id) into.id = call.id;
        const fn = isPlain(call.function) ? call.function : {};
        if (typeof fn.name === "string" && fn.name) into.name = fn.name;
        if (typeof fn.arguments === "string") into.args += fn.arguments;
      });
    }
    return parts;
  }

  /** The last parts: each tool call whole, the first carrying the reasoning's signature (else a part of its own does). */
  end(): Json[] {
    const parts: Json[] = this.calls.filter(Boolean).map((call) => {
      let args: unknown = {};
      if (call.args.trim()) {
        try {
          args = JSON.parse(call.args);
        } catch {
          args = { arguments: call.args };
        }
      }
      return { functionCall: { name: call.name ?? "", args, ...(call.id ? { id: call.id } : {}) } };
    });
    const details = joinDetails(this.details);
    if (details.length) {
      if (parts[0]) parts[0] = { ...parts[0], thoughtSignature: signatureOf(details) };
      else parts.push({ text: "", thoughtSignature: signatureOf(details) });
    }
    return parts;
  }

  /** What OpenRouter said the answer cost, by pi-ai's rule for its usage accounting (applyOpenRouterReportedCost), the
   *  one the route's Messages and Responses translations pass on (model-route.ts reportedOf): its `cost`, the provider's
   *  charge added on a person's own key (`is_byok`); undefined when it said none, or not all of it. Only a figure above
   *  0, as there. */
  statedCost(): number | undefined {
    if (!this.usage) return undefined;
    // From $0: only the rule sets a total, and only from OpenRouter's own figures.
    const priced = { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    applyOpenRouterReportedCost(priced as never, this.usage as never);
    const total = priced.cost.total;
    return Number.isFinite(total) && total > 0 ? total : undefined;
  }

  /** The usage fields of the answer's last chunk: Gemini's `usageMetadata`, and OpenRouter's stated cost as
   *  `usage.cost` where it stated one (statedCost). */
  usageFields(): Json {
    const metadata = this.usageMetadata();
    const cost = this.statedCost();
    return { ...(metadata ? { usageMetadata: metadata } : {}), ...(cost === undefined ? {} : { usage: { cost } }) };
  }

  usageMetadata(): Json | undefined {
    const usage = this.usage;
    if (!usage) return undefined;
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);
    const prompt = n(usage.prompt_tokens);
    const completion = n(usage.completion_tokens);
    const thoughts = Math.min(completion, n(isPlain(usage.completion_tokens_details) ? usage.completion_tokens_details.reasoning_tokens : 0));
    const cached = Math.min(prompt, n(isPlain(usage.prompt_tokens_details) ? usage.prompt_tokens_details.cached_tokens : 0));
    return {
      promptTokenCount: prompt,
      candidatesTokenCount: completion - thoughts,
      totalTokenCount: n(usage.total_tokens) || prompt + completion,
      ...(thoughts ? { thoughtsTokenCount: thoughts } : {}),
      ...(cached ? { cachedContentTokenCount: cached } : {}),
    };
  }
}

/** A Gemini answer object of `parts`, `finish` and the usage fields where given (Answer.usageFields). */
function chunkOf(parts: readonly Json[], modelVersion: string, id: string | undefined, finish?: string, usage?: Json): Json {
  return {
    candidates: [{ content: { role: "model", parts }, ...(finish ? { finishReason: finish } : {}), index: 0 }],
    ...usage,
    modelVersion,
    ...(id ? { responseId: id } : {}),
  };
}

/** The JSON objects of OpenRouter's stream, as they come: each `data:` line but `[DONE]`; its comments skipped. */
async function* chunksOf(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const decoder = new TextDecoder();
  let pending = "";
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let at: number;
      while ((at = pending.indexOf("\n")) >= 0 || (done && pending)) {
        const line = (at >= 0 ? pending.slice(0, at) : pending).replace(/\r$/, "");
        pending = at >= 0 ? pending.slice(at + 1) : "";
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(data);
        } catch {
          continue;
        }
        if (isPlain(parsed)) yield parsed;
      }
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

/** The fetch: Gemini's generateContent, streamed or whole, answered through OpenRouter's chat completions. */
/** The words of an answer OpenRouter ended before it said why it finished. */
const UNFINISHED = "OpenRouter ended the answer before finishing it (no finish_reason), so it is not taken as whole";
/** A whole answer that failed after the model began it: answered 504, as a gateway that gave up on a provider still at
 *  work, so the proxy books it at an unknown cost (the provider bills what it ran), never at nothing. */
const BEGAN_THEN = "OpenRouter failed after the model began its answer, so what it cost is unknown:";

export function geminiChatFetch(options: GeminiChatOptions): typeof fetch {
  const send = options.fetch ?? fetch;
  const base = (options.base ?? OPENROUTER_BASE).replace(/\/+$/, "");
  const version = options.model.slice(options.model.lastIndexOf("/") + 1);
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : String(input));
    const signal = init?.signal ?? request?.signal ?? undefined;
    // The model proxy's stall bound (ProviderHeard): told of every chunk OpenRouter sends, the ones held back from the
    // client too (a whole answer's, a tool call's arguments, hidden reasoning), so an answer still coming is never cut.
    const heard = (init as { heard?: () => void } | undefined)?.heard;
    const providerAnswer = (init as { providerAnswer?: ProviderAnswer } | undefined)?.providerAnswer;
    const key = options.key();
    const cut = (text: string) => {
      let out = key ? text.split(key).join("[redacted]") : text;
      if (options.redact) out = options.redact(out);
      return out.slice(0, 2000);
    };
    const matched = PATH.exec(url.pathname);
    if ((init?.method ?? request?.method ?? "GET").toUpperCase() !== "POST" || !matched) return errorResponse(404, `${url.pathname} is not served on this route`);
    const streamed = matched[2] === "streamGenerateContent";
    let body: unknown;
    try {
      body = JSON.parse(typeof init?.body === "string" ? init.body : init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : request ? await request.text() : "");
    } catch {
      return errorResponse(400, "the request body is not JSON");
    }
    if (!isPlain(body)) return errorResponse(400, "the request body is not an object");
    if (!key) return errorResponse(401, "OpenRouter's key (OPENROUTER_API_KEY) is not set on the server");
    const generation = isPlain(body.generationConfig) ? body.generationConfig : {};
    const thoughts = isPlain(generation.thinkingConfig) && generation.thinkingConfig.includeThoughts === true;

    let upstream: Response;
    try {
      upstream = await send(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { ...options.headers, authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(chatRequestOf(body, options.model)),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      return errorResponse(502, cut(`OpenRouter could not be reached: ${(error as Error).message}`));
    }
    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => "");
      let words = text;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (isPlain(parsed) && isPlain(parsed.error) && typeof parsed.error.message === "string") words = parsed.error.message;
      } catch {
        /* the text as it came */
      }
      const status = upstream.ok ? 502 : upstream.status;
      return errorResponse(status, cut(`OpenRouter answered ${upstream.status}: ${words || upstream.statusText}`));
    }

    const answer = new Answer();
    const chunks = chunksOf(upstream.body);
    if (!streamed) {
      const parts: Json[] = [];
      for await (const chunk of chunks) {
        heard?.();
        parts.push(...answer.add(chunk, thoughts));
        if (answer.failed) return answer.began ? errorResponse(504, cut(`${BEGAN_THEN} ${answer.failed.message}`)) : errorResponse(answer.failed.status, cut(answer.failed.message));
      }
      // Text pieces joined into one part, as a whole answer has them.
      const joined: Json[] = [];
      for (const part of parts) {
        const last = joined.at(-1);
        if (last && typeof last.text === "string" && typeof part.text === "string" && Boolean(last.thought) === Boolean(part.thought)) last.text += part.text;
        else joined.push({ ...part });
      }
      // An answer OpenRouter ended before its finish is no answer: its text may be cut and a tool call's arguments partial.
      if (answer.finish === undefined) return answer.began ? errorResponse(504, `${BEGAN_THEN} ${UNFINISHED}`) : errorResponse(502, UNFINISHED);
      return Response.json(chunkOf([...joined, ...answer.end()], version, answer.id, finishOf(answer.finish), answer.usageFields()));
    }

    const encoder = new TextEncoder();
    const line = (object: Json) => encoder.encode(`data: ${JSON.stringify(object)}\r\n\r\n`);
    let sent = false;
    // The answer's end in Gemini's error event (what agy and the turn's watch read as a failure), with the usage OpenRouter
    // reported before it, its stated cost too (the proxy books it). A model that began with nothing sent yet (reasoning
    // agy did not ask to see, a tool call's arguments) is told by a thought of no text first, so the proxy books it as
    // work cut short, never a free refusal.
    const fail = (controller: ReadableStreamDefaultController<Uint8Array>, status: number, message: string) => {
      if (answer.began && !sent) controller.enqueue(line(chunkOf([{ text: "", thought: true }], version, answer.id)));
      controller.enqueue(line({ ...geminiError(status, message), ...answer.usageFields() }));
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          for (;;) {
            const next = await chunks.next();
            if (next.done) {
              if (answer.finish === undefined) {
                providerAnswer?.broke("closed");
                fail(controller, 502, UNFINISHED);
              }
              else controller.enqueue(line(chunkOf(answer.end(), version, answer.id, finishOf(answer.finish), answer.usageFields())));
              controller.close();
              return;
            }
            heard?.();
            const parts = answer.add(next.value, thoughts);
            if (answer.failed) {
              fail(controller, answer.failed.status, cut(answer.failed.message));
              controller.close();
              await chunks.return(undefined);
              return;
            }
            if (parts.length) {
              sent = true;
              controller.enqueue(line(chunkOf(parts, version, answer.id)));
              return;
            }
          }
        } catch (error) {
          controller.error(error);
        }
      },
      async cancel() {
        await chunks.return(undefined).catch(() => undefined);
        await upstream.body?.cancel().catch(() => undefined);
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;
}
