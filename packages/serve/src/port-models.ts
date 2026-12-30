// A CLI harness run's own model requests beside the harness's (a learned workflow's model nodes and `llm` call nodes, a
// call node's native search) on the run's one route: the session's model proxy (AdapterSession.port), under a side key
// minted for LEARNED_WORKFLOW_TOOL. Through it each request gets what the harness's own get: the policy that shapes and
// checks its body, the provider's origin and credential (the operator's gateway, OpenRouter, the vendor's API: whatever
// the harness's requests use), the harness's price and the session's booking under the same run cap.
// The runner.request record labels the request. The side key adds no second meter.
//
// The models here are pi-ai's (the learned node runner and the completer take a pi-ai registry), with one model: the
// session's, at the proxy, in the API the proxy serves, with the side key as its bearer token. pi-ai's own cost on an
// answer is the catalog's reading of its usage, for the call's own report (llm.ts); what the run is charged is the
// session's booking.
import type { Api, AssistantMessage, AssistantMessageEventStream, Context, Model, ProviderStreams, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createProvider } from "@earendil-works/pi-ai/models";
import type { SessionPort } from "@parcha/agentrun-kernel";
import { CONVERSATION_HEADER, conversationLabel, REQUEST_OUTCOME_HEADER } from "@parcha/agentrun-kernel/host";
import { ANSWER_TOKENS_LEAST } from "@parcha/agentrun-kernel/kernel/cap";
import { attachingImages } from "./attach-images.js";
import { toolsAsTextStream } from "./text-tools-session.js";
import { HEADERS_GRACE_MS, uncutFetch } from "./uncut-fetch.js";

/** The provider id the port's one model is listed under. */
export const PORT_PROVIDER = "agentrun-session";
/** The provider id a tier's port model is listed under (tieredModels): the run's model of that tier, on a proxy of its
 *  own beside the session's (AdapterSession.port's `tier`). */
export const tierProvider = (tier: string): string => `${PORT_PROVIDER}-${tier}`;

/** Anthropic appends /v1/messages to the proxy URL. OpenAI appends /responses, so its base includes /v1.
 *  Pi and the port use the same base for each API. */
export const sessionBaseUrl = (api: SessionPort["api"], url: string): string => (api === "anthropic-messages" ? url : `${url}/v1`);

/** The effort a model asks for at each thinking level, as pi-ai's catalog says (null: no effort sent). */
export type ThinkingLevelMap = NonNullable<Model<Api>["thinkingLevelMap"]>;

/** The catalog's entry for a session's model, as its route carries it (model-route.ts `like`): its reasoning, price,
 *  window and ceiling, the effort each thinking level asks for, and what it takes as input with its input limits. */
/** `developerRole`: on Responses, the instructions go as a developer message, not a system one (a ChatGPT plan's route,
 *  which takes no system message). `adaptiveThinking`: on Messages, the session asks its thinking level as an adaptive
 *  effort (pi-ai's `forceAdaptiveThinking`), never a token budget: the route's own translation reads that level back
 *  (model-route.ts LEVELS_BY_NAME). `translatedChatCompletions`: the Messages hop carries native Chat Completions
 *  reasoning and a conversation cache key; its thinking blocks may have no signature. `unsignedThinking`: the route
 *  streams thinking with no signature, so the session sends it back as thinking (pi-ai's `allowEmptySignature`), which
 *  the route drops, never as the assistant's text, pi-ai's choice for an unsigned block otherwise. */
export type SessionLike = Partial<Pick<Model<Api>, "reasoning" | "cost" | "contextWindow" | "maxTokens" | "thinkingLevelMap">> & { readonly input?: readonly string[]; readonly inputLimits?: unknown; readonly developerRole?: boolean; readonly adaptiveThinking?: boolean; readonly translatedChatCompletions?: boolean; readonly unsignedThinking?: boolean; /** The model takes its tools as text (text-tools-session.ts): a request with tools has them in its system prompt and its calls read back from its reply. */ readonly toolsAsText?: boolean };

/** Pi's side port with its route's catalog metadata. A plain harness port remains valid; the kernel needs only the
 *  proxy coordinates, while the host's model client also keeps its reasoning, limits and translation settings. */
export type SessionModelPort = SessionPort & { readonly like?: SessionLike };

/** The context window pi's session takes for a model whose route names none. */
export const STAND_IN_WINDOW = 200_000;

/** Pi and the port share the route's model definition in pi-ai. It lists
 *  `model` in `api` at the proxy `url` (sessionBaseUrl), under `provider`, with `headers` (the session key as the proxy
 *  reads one, a bearer token), its reasoning, limits, price, input and input limits from `like` (the catalog's entry),
 *  `reasoning` when it says none. With no input said it takes images on either wire: a host tool's images (a screenshot)
 *  reach the model in its tool result. OpenAI's Responses through a gateway takes no developer role (pi-ai sends its
 *  system prompt as a system message). */
export function sessionModel(api: SessionPort["api"], url: string, model: string, options: { provider: string; headers?: Readonly<Record<string, string | null>>; like?: SessionLike; reasoning: boolean }): Model<Api> {
  const { like } = options;
  return {
    id: model, name: model, api, provider: options.provider, baseUrl: sessionBaseUrl(api, url), ...(options.headers ? { headers: options.headers } : {}),
    // What the model takes as input and its input limits, as the catalog says (the route's `like`): a model that takes no
    // images is sent pi-ai's placeholder in place of one, and pi's read holds an image to its limits. Unsaid, text and
    // images within pi's defaults.
    // The effort each thinking level asks for, as the catalog says: a level it maps to null sends none, so pi's thinking
    // off sends no "none" to a model that refuses it (gpt-6.1-sol). Unsaid, pi-ai's defaults.
    reasoning: like?.reasoning ?? options.reasoning, ...(like?.thinkingLevelMap ? { thinkingLevelMap: like.thinkingLevelMap } : {}),
    input: like?.input ? [...like.input] : ["text", "image"],
    ...(like?.inputLimits ? { inputLimits: like.inputLimits } : {}),
    cost: like?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: like?.contextWindow ?? STAND_IN_WINDOW, maxTokens: like?.maxTokens ?? 32_000,
    ...(api === "openai-responses" ? { compat: { supportsDeveloperRole: like?.developerRole === true } } : {}),
    ...(api === "anthropic-messages" && (like?.adaptiveThinking || like?.translatedChatCompletions || like?.unsignedThinking) ? { compat: { ...(like.adaptiveThinking || like.translatedChatCompletions ? { forceAdaptiveThinking: true } : {}), ...(like.translatedChatCompletions || like.unsignedThinking ? { allowEmptySignature: true } : {}) } } : {}),
  } as unknown as Model<Api>;
}

/** pi-ai's provider for the one model of a session's proxy on its wire: pi-ai's client of `api` (Anthropic's Messages or
 *  OpenAI's Responses) at the proxy (sessionBaseUrl), its one model `model` (sessionModel), the proxy's session key its
 *  credential (named `keyName`). The proxy knows a request by `authorization: Bearer <key>`: on Messages that header is set
 *  on the model, since pi-ai's Anthropic client sends its key as x-api-key, which the proxy does not forward; on Responses
 *  pi-ai sends the key as that bearer token itself. The one client every runner caller of a session proxy builds: pi's
 *  sessions and a workflow's model nodes. Each request's images are checked as they are attached
 *  (attach-images.ts): one a provider would refuse goes as a text saying why. `wait`: the proxy's own stall bound, when
 *  it was given one (ModelProxyOptions.stallMs; a local model's 30 minutes): the client then waits on the proxy that
 *  long and no less (sessionApi). `dropsOldThinking`: pi's own sessions, whose proxy admits THINKING_BINDING_BETA. */
export function sessionProvider(api: SessionPort["api"], proxy: { readonly url: string; readonly key: string }, model: string, options: { provider: string; keyName: string; like?: SessionLike; reasoning: boolean; wait?: number; keepOutcome?: true; dropsOldThinking?: true }): ReturnType<typeof createProvider> {
  // A model on the list thinks adaptively only and refuses a thinking budget, which pi-ai sends for one its catalog does
  // not list (Mythos on a gateway): pi's session is told so, and asks the run's effort by name.
  const like = options.dropsOldThinking && DROPS_OLD_THINKING.has(model) ? { ...options.like, adaptiveThinking: true } : options.like;
  return createProvider({
    id: options.provider,
    baseUrl: sessionBaseUrl(api, proxy.url),
    auth: { apiKey: { name: options.keyName, resolve: async () => ({ auth: { apiKey: proxy.key }, source: "session" }) } },
    models: [sessionModel(api, proxy.url, model, { provider: options.provider, ...(api === "anthropic-messages" ? { headers: { authorization: `Bearer ${proxy.key}` } } : {}), ...(like ? { like } : {}), reasoning: options.reasoning })],
    api: sessionApi(api, like, options.wait, options.keepOutcome, options.dropsOldThinking),
  } as never);
}

/** The Claude models that check older thinking against what stands before it, by the id sent: a session asks each to
 *  drop the blocks that do not match, in place of refusing the request or taking them as they are. The one list, of both
 *  kinds: those that refuse such a request (Fable 5.2, Mythos 5.2 and 5.1, Opus 5.6, Sonnet 5.6) and those that may
 *  refuse it or pass the thinking on (Fable 5.1, Opus 5.5, Sonnet 5.5, Haiku 5.5). Claude 4.6 models refuse the field.
 *  https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks */
export const DROPS_OLD_THINKING: ReadonlySet<string> = new Set([
  "claude-fable-5-2", "claude-mythos-5-2", "claude-mythos-5-1", "claude-opus-5-6", "claude-sonnet-5-6",
  "claude-fable-5-1", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
]);

/** The `anthropic-beta` value `thinking.block_binding` needs, and the answer's `input_transformations` with it. */
export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

/** A Messages body that asks the provider to drop such thinking (`thinking.block_binding`, with its beta), its token
 *  count with it: the proxy counts a request with its own thinking field and beta header. A request with thinking
 *  switched off is left alone, as the provider refuses the field there. One that says nothing of thinking thinks
 *  adaptively already on these models, so naming that changes nothing else. */
function droppingOldThinking<B extends object>(body: B & { thinking?: { type?: string }; betas?: readonly string[] }): B {
  if (body.thinking !== undefined && body.thinking.type !== "adaptive") return body;
  return { ...body, thinking: { ...(body.thinking ?? { type: "adaptive" }), block_binding: { prefix_mismatch_behavior: "drop_block" } }, betas: [...(body.betas ?? []), THINKING_BINDING_BETA] };
}

/** A request's `body` and `headers` without `thinking.block_binding` and its beta (droppingOldThinking's two), everything
 *  else as it was; undefined where the body asks no such thing. */
export function withoutOldThinkingDrop(body: Record<string, unknown>, headers: Readonly<Record<string, string>>): { body: Record<string, unknown>; headers: Record<string, string> } | undefined {
  const thinking = body.thinking as Record<string, unknown> | undefined;
  if (thinking?.block_binding === undefined) return undefined;
  const { block_binding: _, ...rest } = thinking;
  const kept = Object.entries(headers).flatMap(([name, value]): [string, string][] => {
    if (name.toLowerCase() !== "anthropic-beta") return [[name, value]];
    const values = value.split(",").map((one) => one.trim()).filter((one) => one !== "" && one !== THINKING_BINDING_BETA);
    return values.length > 0 ? [[name, values.join(",")]] : [];
  });
  return { body: { ...body, thinking: rest }, headers: Object.fromEntries(kept) };
}

/** Whether a 400 in the provider's `words` refuses that field or that beta value. The refusal of a signature names the
 *  field too, as advice, and is no such refusal: without the field the request is only refused again. */
export const refusesOldThinkingDrop = (words: string): boolean =>
  (words.includes("block_binding") || words.includes(THINKING_BINDING_BETA)) && !/signature|bound to a different conversation/i.test(words);

interface WireItem { readonly role?: string; readonly content?: string | readonly unknown[] }

/** `items`, a request's messages as its wire has them, with a server's note (computer-notes.ts) in one message with the
 *  user's before and after it, the parts in their order: a call's results, the note, the person's words. A provider may
 *  refuse two of the user's in a row (Messages asks for roles in turn). `text`: the wire's own type for a text part. */
function notesInTheirTurn(items: readonly WireItem[], text: "text" | "input_text"): WireItem[] {
  const parts = ({ content = [] }: WireItem) => (typeof content === "string" ? [{ type: text, text: content }] : content);
  const isNote = (item?: WireItem) => item?.role === "user" && (parts(item)[0] as { text?: string } | undefined)?.text?.startsWith("<system-reminder>") === true;
  const joined: WireItem[] = [];
  items.forEach((item, at) => {
    const last = joined.at(-1);
    if (item.role === "user" && last?.role === "user" && (isNote(item) || isNote(items[at - 1]))) joined[joined.length - 1] = { ...last, content: [...parts(last), ...parts(item)] };
    else joined.push(item);
  });
  return joined;
}

/** The session's client of `api`. Each request names its conversation to the proxy (CONVERSATION_HEADER: pi's own id for
 *  it, the request's `sessionId`, one per conversation), so the host knows which of several conversations asking at once
 *  a booking is; the proxy sends that header no further. A translated Chat Completions session also carries its cache
 *  identity in Messages' existing metadata field: the proxy preserves it without forwarding extra headers. The
 *  translation uses it only for provider cache affinity. With `wait` (the proxy's own bound), the client goes through a
 *  fetch with no transport bounds and waits that long and a minute for the proxy's headers: Node's fetch would cut a
 *  request the proxy is still waiting on after 5 minutes, as "terminated", which pi asks again on, so a local model's
 *  30 minutes never ended in the proxy's words. */
function sessionApi(api: SessionPort["api"], like?: SessionLike, wait?: number, keepOutcome?: true, dropsOldThinking?: true): ProviderStreams {
  const own = attachingImages(api === "anthropic-messages" ? anthropicMessagesApi() : openAIResponsesApi());
  const translated = api === "anthropic-messages" && like?.translatedChatCompletions === true;
  const waiting = wait === undefined ? undefined : { fetch: proxyNetwork(), timeoutMs: wait + HEADERS_GRACE_MS };
  type OnPayload = NonNullable<SimpleStreamOptions["onPayload"]>;
  const sentAs = (given?: OnPayload): OnPayload => async (payload, model) => {
    const body = ((await given?.(payload, model)) ?? payload) as { messages?: WireItem[]; input?: WireItem[] };
    if (api !== "anthropic-messages") return { ...body, input: notesInTheirTurn(body.input ?? [], "input_text") };
    const sent = { ...body, messages: notesInTheirTurn(body.messages ?? [], "text") };
    return dropsOldThinking && DROPS_OLD_THINKING.has(model.id) ? droppingOldThinking(sent as typeof sent & { thinking?: { type?: string }; betas?: readonly string[] }) : sent;
  };
  const withSession = <O extends { onPayload?: OnPayload; sessionId?: string; cacheRetention?: "none" | "short" | "long"; metadata?: Record<string, unknown>; headers?: Record<string, string | null>; fetch?: typeof fetch; timeoutMs?: number }>(options?: O) => {
    const conversation = conversationLabel(options?.sessionId);
    return {
      ...options,
      onPayload: sentAs(options?.onPayload),
      // The caller's own fetch or wait, when it gives one, holds.
      ...(waiting ? { fetch: options?.fetch ?? waiting.fetch, timeoutMs: options?.timeoutMs ?? waiting.timeoutMs } : {}),
      ...(conversation === undefined ? {} : { headers: { ...options?.headers, [CONVERSATION_HEADER]: conversation } }),
      // The upstream can have accepted a paid request before this hop fails. Never replay it implicitly.
      ...(translated ? { maxRetries: 0 } : {}),
      ...(!translated ? {} : options?.cacheRetention === "none" ? { metadata: { ...options.metadata, user_id: "" } } : options?.sessionId ? { metadata: { ...options.metadata, user_id: options.sessionId } } : {}),
    };
  };
  const sent: ProviderStreams["stream"] = (model, context, options) =>
    keepOutcome ? withRequestOutcome(own.stream, model, context, withSession(options)) : own.stream(model, context, withSession(options));
  const sentSimple: ProviderStreams["streamSimple"] = (model, context, options) =>
    keepOutcome ? withRequestOutcome(own.streamSimple, model, context, withSession(options)) : own.streamSimple(model, context, withSession(options));
  // pi's requests held to the room they leave for an answer (roomRefusal), as they will be sent.
  const roomed = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => {
    const refusal = roomRefusal(model, context, options);
    return refusal === undefined ? undefined : unsent(model, refusal, CONTEXT_WINDOW_REFUSAL);
  };
  // A model that takes its tools as text: each request's tools written into it, and its reply's calls read back. Its
  // room is checked on the request as rewritten, which its tools and calls written as text make longer.
  const stream = like?.toolsAsText ? toolsAsTextStream(sent) : sent;
  const streamSimple: ProviderStreams["streamSimple"] = like?.toolsAsText ? toolsAsTextStream(sentSimple, roomed) : (model, context, options) => roomed(model, context, options) ?? sentSimple(model, context, options);
  return { ...own, stream, streamSimple };
}

const refusedByCap = new WeakSet<AssistantMessage>();

/** Request provenance for the journal writer, observed on this message's session-proxy response. */
export const sessionRequestOutcome = (message: AssistantMessage) =>
  refusedByCap.has(message) ? { kind: "refused", category: "cap" } as const : { kind: "answer" } as const;

function withRequestOutcome<O extends { fetch?: typeof fetch }>(
  start: (model: Model<Api>, context: TranscriptContext, options?: O) => AssistantMessageEventStream,
  model: Model<Api>, context: TranscriptContext, options: O,
): AssistantMessageEventStream {
  const network = options.fetch ?? globalThis.fetch;
  let cap = false;
  const stream = start(model, context, {
    ...options,
    fetch: async (...args: Parameters<typeof fetch>) => {
      cap = false;
      const response = await network(...args);
      cap = !response.ok && response.headers.get(REQUEST_OUTCOME_HEADER) === "cap";
      return response;
    },
  });
  // Pi persists the result after consuming the stream. Keep the verdict on that result before its hook runs.
  const result = stream.result().then((message) => {
    if (cap && message.stopReason === "error") refusedByCap.add(message);
    return message;
  });
  stream.result = () => result;
  return stream;
}

/**
 * Why a request of pi's is not sent, or undefined to send it: pi-ai sizes its output to what `model`'s window leaves past
 * the conversation (clampMaxTokensToContext), down to 1 token, which the Responses client sends as 16. A request left
 * less than an answer's 1,024 tokens (the cap's ANSWER_TOKENS_LEAST), or less than it asks where it asks fewer, would be
 * charged for its whole input and cut before its answer. It ends as the context overflow a provider answers with (its
 * words read as one: pi-ai's isContextOverflow), so pi handles it as it handles theirs: it compacts the conversation and
 * asks again where it can (pi-durable's generation), and a run it cannot compact ends in these words. Nothing is sent, so
 * nothing is held or booked.
 */
export function roomRefusal(model: Pick<Model<Api>, "id" | "contextWindow" | "maxTokens">, context: TranscriptContext, options: Pick<SimpleStreamOptions, "maxTokens"> | undefined): string | undefined {
  const asked = options?.maxTokens ?? model.maxTokens;
  const least = Math.min(asked, ANSWER_TOKENS_LEAST);
  const room = clampMaxTokensToContext(model as Model<Api>, context, asked);
  if (room >= least) return undefined;
  const count = (tokens: number) => tokens.toLocaleString("en-US");
  return `Not sent: the input fills ${model.id}'s context window of ${count(model.contextWindow)} tokens: it leaves ${count(room)} token${room === 1 ? "" : "s"} for the answer, under the least of ${count(least)}, so the request exceeds the context window. Send a shorter input or pick a model with a larger window.`;
}

/** The mark on the answer of a request roomRefusal kept from being sent: the journal keeps it with the answer, and the
 *  runner reads it (refusedForItsWindow) to end the run's turn as a limit of its own (failure-cause.ts `limit`), never its
 *  model provider's error, since no provider was asked. */
export const CONTEXT_WINDOW_REFUSAL = "context_window";

/** Whether the newest error answer among `entries` (a conversation's journal) is a request roomRefusal kept from being
 *  sent, by its mark (CONTEXT_WINDOW_REFUSAL), never its words. */
export function refusedForItsWindow(entries: readonly { kind?: string; model?: readonly unknown[] }[]): boolean {
  const answer = entries
    .filter((entry) => entry.kind === "pi.assistant")
    .map((entry) => entry.model?.[0] as { stopReason?: unknown; refusal?: unknown } | undefined)
    .findLast((message) => message?.stopReason === "error");
  return answer?.refusal === CONTEXT_WINDOW_REFUSAL;
}

/** A request not sent: its answer, at once, an error in `words` with no usage, as pi-ai ends a request that failed, with
 *  `refusal` as its mark when one is given. */
function unsent(model: Model<Api>, words: string, refusal?: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const error = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, stopReason: "error", errorMessage: words, ...(refusal ? { refusal } : {}), timestamp: Date.now(), usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } } } as unknown as AssistantMessage;
  stream.push({ type: "error", reason: "error", error } as never);
  stream.end(error);
  return stream;
}

/** The direct network to a session's proxy on this host with no transport bounds (uncut-fetch.ts): one pool for every
 *  session client that waits on its proxy's own bound. */
let proxyPool: typeof fetch | undefined;
const proxyNetwork = (): typeof fetch => (proxyPool ??= uncutFetch(false));

/** The run's models over a session's port, as learned-workflow.ts, llm.ts and hosted-search.ts take them. */
export type PortModels = {
  getModel(provider: string, id: string): Model<Api> | undefined;
  getModels(): readonly Model<Api>[];
  streamSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream;
  completeSimple(model: Model<Api>, context: Context, options?: SimpleStreamOptions): Promise<AssistantMessage>;
};

/** Models over `port` (the session's, read at each request: undefined until a drive has attached a proxy, and anew for
 *  each drive), one model named by any provider and id: the session's own, listed under `provider`. `like`: the
 *  catalog's entry for the model the run is priced by, whose reasoning, limits and price the port's model takes; absent,
 *  the current port's own metadata, when supplied by Pi. */
export async function portModels(port: () => SessionModelPort | undefined, like?: SessionLike, provider: string = PORT_PROVIDER): Promise<PortModels> {
  const { createModels } = await import("@earendil-works/pi-ai/models");
  // One registry per proxy and key: a later drive's proxy is a new address.
  let built: { at: string; models: ReturnType<typeof createModels>; model: Model<Api> } | undefined;
  const current = () => {
    const now = port();
    if (!now) return undefined;
    const at = `${now.url} ${now.key} ${now.model} ${now.api}`;
    if (built?.at === at) return built;
    const baseUrl = sessionBaseUrl(now.api, now.url);
    // Read the current drive's metadata with its port. An explicit caller description still takes precedence.
    const description = like ?? now.like;
    // The side key as the proxy reads a key (a bearer token), and no beta header pi-ai would add of its own: the session's
    // policy admits the betas its harness sends, and these requests need none.
    const headers = { authorization: `Bearer ${now.key}`, ...(now.api === "anthropic-messages" ? { "anthropic-beta": null } : {}) };
    const model = sessionModel(now.api, now.url, now.model, { provider, headers, ...(description ? { like: description } : {}), reasoning: true });
    const models = createModels({});
    models.setProvider(createProvider({
      id: provider, baseUrl,
      auth: { apiKey: { name: "the session's side key", resolve: async () => ({ auth: { apiKey: now.key }, source: "session" }) } },
      models: [model as never],
      api: sessionApi(now.api, description),
    } as never));
    built = { at, models, model: models.getModel(provider, now.model) as Model<Api> };
    return built;
  };
  const registry = (model: Model<Api>) => {
    const at = current();
    if (!at || at.model !== model) throw new Error("the session's model route is not up: no turn holds its proxy");
    return at.models;
  };
  return {
    getModel: () => current()?.model,
    getModels: () => {
      const at = current();
      return at ? [at.model] : [];
    },
    streamSimple: (model, context, options) => registry(model).streamSimple(model as never, context, options) as AssistantMessageEventStream,
    completeSimple: (model, context, options) => registry(model).completeSimple(model as never, context, options) as Promise<AssistantMessage>,
  };
}

/** Port models of several ports as one registry (learned-workflow.ts takes one): each listed under its own provider id
 *  (PORT_PROVIDER for the session's, tierProvider(tier) for a tier's), a model's request sent through the port it came
 *  from. */
export function tieredModels(byProvider: ReadonlyMap<string, PortModels>): PortModels {
  const of = (model: Model<Api>): PortModels => {
    const port = byProvider.get(model.provider);
    if (!port) throw new Error(`no port of the run lists the model ${model.provider}/${model.id}`);
    return port;
  };
  return {
    getModel: (provider, id) => byProvider.get(provider)?.getModel(provider, id),
    getModels: () => [...byProvider.values()].flatMap((port) => port.getModels()),
    streamSimple: (model, context, options) => of(model).streamSimple(model, context, options),
    completeSimple: (model, context, options) => of(model).completeSimple(model, context, options),
  };
}
