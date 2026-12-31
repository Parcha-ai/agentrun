// pi as an AgentAdapter (the one-ledger ruling, B2c; kernel page tangle 3): pi-durable's own engine inside, on the
// same contract as claude-agent, codex and opencode. The adapter loop (runner/adapter-loop.ts) opens the run's one
// Harness on the claim's journal and lends it here (`PiRun`); this adapter adds pi's tools and turns to it.
//
// pi's model requests go through the session's model proxy (the kernel's startModelProxy), as the CLI harnesses' do:
// pi-ai's provider points at the proxy, so every paid request is admitted and booked by the runner's booking (io.models),
// the one ledger; pi's own createCap is not used. The proxy speaks the provider's wire (provider.api, main's set: Anthropic's
// Messages or OpenAI's Responses), under that wire's CLI policy, and pi-ai's client speaks the same. The host's tools run through HostTool.call, where the kernel's rule
// before a side effect sits (runner/adapter-loop.ts); the gate is asked before pi stores a call's intent (pi's beforeTool
// hook), through io.gate.
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { clampThinkingLevel, createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { AgentDoc, AssistantEntry, CompactionEntry, CompactionTask, type Conversation, type Cursor, DEFAULT_COMPACTION_POLICY, defineDoc, defineExtension, type EntryId, type EntryRecord, defineTool, type Extension, GenerationTask, type Harness, hook, InboxDoc, type JsonObject, LiveDoc, ProviderDoc, type Registry, ROOT_CONVERSATION_ID, type Submission, type ToolExecutionApi, ToolResultEntry, ToolTask, type ToolRegistration } from "@earendil-works/pi-durable";
// The policy alone, not the package's entry, which would load the Claude adapter (and yaml) into every pi run's process.
import { anthropicPolicy, withWebSearches } from "@parcha/agentrun-harness-claude/policy";
import { type AdapterSession, type AgentAdapter, HOST_RESULT_MAX_CHARS, type HostTool, type InConversation, LET_GO_TEXT, letGoAfter, type NestedCalls, type SessionIO, type SessionSpec, type ToolImage, type TurnStatus, type Wire } from "@parcha/agentrun-kernel";
import { conversationLabel, LOCAL_MODEL_STALL_MS, messagesBrokenRow, type ModelProxy, type ModelProxyOptions, NATIVE_SEARCH_USD, type OptionalSetting, peerModeOf, type ProviderPolicy, responsesBrokenRow, startModelProxy } from "@parcha/agentrun-kernel/host";
import { INTERRUPTED_TEXT } from "@parcha/agentrun-kernel/kernel";
import { boundTo, type CutRule, cutRuleOf, resultMaxChars, TurnBudget, type TurnRecord } from "@parcha/agentrun-kernel/process";
import { randomBytes } from "node:crypto";
import { harnessLog } from "../../adapters.js";
import { DEFAULT_HARNESS } from "../../harness.js";
import { durableWait } from "../../workflow/pi-versions.js";
import { HOSTED_SEARCH_ALLOWANCE_TOKENS } from "../../hosted-search.js";
import { sessionProvider, sessionRequestOutcome, THINKING_BINDING_BETA, type SessionLike, type SessionModelPort, tierProvider, refusesOldThinkingDrop, withoutOldThinkingDrop } from "../../port-models.js";
import { type CallStatus, KINDS } from "../journal-kinds.js";
import { CALL_REFUSED, CAP_WRAPUP, resultCut } from "../../timeline/index.js";
import { ENDS_READ, withoutEndsRead } from "../loop/background-ended.js";
import { type ComputerCallRecord, recordingCalls } from "../../computer-calls.js";
import { TOOL_VALUE } from "../../result.js";
import { NESTED_TOO_DEEPLY, omitNestedArguments, omittedArguments } from "../tool-input-depth.js";
import { type HeldRedact, mustHold } from "../redact.js";
import type { KeyWatch } from "../../key-refusals.js";
import { preparedEdit } from "../../workspace/pi-env.js";
import type { UserShellRow } from "../codex-run-front.js";
import { piAttachHub } from "./pi-attach.js";

/** What the adapter loop lends pi for one claim: the run's Harness, its registry, and where pi's models go. */
export interface PiRun {
  /** Make a command's intent durable before the computer can see it. */
  readonly ledger?: { flush(): Promise<void> };
  readonly harness: Harness;
  readonly registry: Registry;
  /** The Harness reads its models through this (HarnessOptions.models as a function): the adapter sets them at open. */
  setModels(models: Models): void;
  /** Whether the next summary goes up to the last answer, as after a request refused as too long. The Harness
   *  reads it as pi picks what to summarise (HarnessOptions.settings as a function). */
  summariseAll?(all: boolean): void;
}

/** A call as the gate is asked about it, before pi stores its intent. */
export interface PreIntentCall extends InConversation {
  readonly callId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** An earlier attempt of the call may have been sent (a CLI's kernel bridge, asking about a replay-safe call a crash
   *  cut: GateCall's `replayed`), so a refusal never says nothing was. */
  readonly replayed?: true;
  /** A call a running tool made (pi's nested call), part of a call already let through: the cap's wrap-up never refuses
   *  one (wrap-up.ts), so a tool in flight is never cut short. */
  readonly nested?: true;
}

/** The host's answer before a call's intent: run it, refuse it, or park the run on it (the call never moves on here). */
export type PreIntentAnswer = "allow" | { readonly deny: string } | { readonly park: true };

/** SessionIO with the gate asked before a call's intent (SessionIO.gate in the adapter contract: "allow", a deny, or a park). */
export type PiSessionIO = SessionIO & {
  gate?: (call: PreIntentCall, context: Context) => Promise<PreIntentAnswer>;
  /** What the request that just answered cost, as the runner's booking wrote it (the session's ledger): its figure, null
   *  when unknown, undefined when none was booked. pi's own price for the model is none (the adapter does not know it).
   *  `conversation`: the answer's conversation, as each of its requests named it to the session's proxy (pi's own id for
   *  it: port-models.ts sessionApi), so an answer reads its own conversation's bookings, never those of a conversation
   *  asking beside it (a subagent's child). */
  bookedCost?: (conversation?: string) => Promise<number | null | undefined>;
  /** Keeps a tool call's computer calls beside it on the run's root, by the call's id (the loop's, as its host tools'
   *  are kept): each run's pi-native tool (code mode's script among them) runs inside recordingCalls with it, so its row
   *  carries the calls it made as a host tool's does. */
  keepCalls?: (call: string, calls: readonly ComputerCallRecord[], dropped: number) => Promise<void>;
  /** A nested call's end (a script's or tools_call's, its id `<callId>/<key>`), once pi has its outcome, run now or read
   *  from its record: the host keeps it beside the call's start, which its gate wrote, so the call's rows show its result. */
  nestedEnded?: (callId: string, status: CallStatus, output: string) => Promise<void>;
  /** The runner's trace captures content (otel/content.ts): the session reports what pi keeps in its own record and
   *  never says as an event otherwise, the turn's answer (a `text` per message of it, then its `text_end`, read from pi's
   *  record before the turn's end) and a pi-native tool's result text (on its `tool_end`). Unset, neither is read. */
  content?: true;
  /** Clients are attached to the run's session (AdapterRunSpec.attached): a turn this session's own stop cut (interrupt),
   *  its input settled unanswered as aborted, ends interrupted with no error, as a CLI's turn does, and the run holds for
   *  them (adapter-loop.ts). Unset, it ends failed, as every turn pi left unanswered does. */
  attached?: true;
};

/** `extension` with each of its tools run inside recordingCalls, its calls kept by `keep` under the call's id. A call pi
 *  runs again after a restart keeps what that attempt makes: a code mode script's replay hands back the results of the
 *  calls its earlier attempt made, never making them again, so none is kept twice. The earlier attempt's own record goes
 *  with it, as a host tool's cut attempt's does: the shutdown seals the journal before its call ends. */
function recordingExtension(extension: Extension, keep: NonNullable<PiSessionIO["keepCalls"]>): Extension {
  if (!extension.tools?.length) return extension;
  return {
    ...extension,
    tools: extension.tools.map((tool) => ({
      ...tool,
      execute: (args: never, api: { readonly callId: string }, context: never) => recordingCalls(async () => tool.execute(args, api as never, context), (calls, dropped) => keep(api.callId, calls, dropped)),
    })) as typeof extension.tools,
  };
}

/** A pi-native tool (options.tools, an extension's: ask_person, subagent, the browser's) whose calls the session reports
 *  as piTool reports a host tool's: its start before it runs, its end (an error when it says so or throws) after, with
 *  its result's text only where the runner captures content (io.content). A host tool is never one of these (piTool
 *  reports its own), so no call is reported twice. */
function announcing<T extends ToolRegistration>(tool: T, io: PiSessionIO): T {
  return {
    ...tool,
    execute: async (args: never, api: { readonly callId: string }, context: never) => {
      io.onEvent({ type: "tool_start", callId: api.callId, name: tool.name, args });
      let failed = true;
      let result: string | undefined;
      try {
        const answer = await tool.execute(args, api as never, context);
        failed = Boolean((answer as { isError?: boolean } | undefined)?.isError);
        if (io.content) result = textOf((answer as { output?: unknown } | undefined)?.output);
        return answer;
      } finally {
        io.onEvent({ type: "tool_end", callId: api.callId, name: tool.name, isError: failed, ...(result === undefined ? {} : { result }) });
      }
    },
  } as T;
}

/** The text parts of `content` (a tool result's output, a model message's content), joined; a string as it is. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => ((part as { type?: unknown } | null)?.type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("");
}

/** The model's text in `entry` (a turn's answer, as pi keeps it): each assistant message's text, those with none left
 *  out. */
function answerMessages(entry: { readonly model?: readonly unknown[] } | undefined): string[] {
  return (entry?.model ?? []).flatMap((message) => {
    const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
    const text = role === "assistant" ? textOf(content) : "";
    return text ? [text] : [];
  });
}

/** `extension` with each of its tools announcing (announcing). */
const announcingExtension = (extension: Extension, io: PiSessionIO): Extension =>
  extension.tools?.length ? { ...extension, tools: extension.tools.map((tool) => announcing(tool, io)) as typeof extension.tools } : extension;

export interface PiAdapterOptions {
  readonly run: PiRun;
  /** The run's id, which its proxies' log lines name (ModelProxyOptions.peers' `session`): a runner holds many runs. */
  readonly runId?: string;
  /** The provider the session's proxy forwards to: the API it speaks (a wire main's pi speaks, provider.ts: Anthropic's
   *  Messages or OpenAI's Responses) at `origin`, its credential, sent as `auth` says (Messages' default x-api-key;
   *  Responses' is always a bearer token). `api` is the one source of the session's wire: its policy, pi-ai's client and
   *  its port all read it. `maxOutputTokens`: the most output its policy lets a request ask on Responses (a gateway
   *  model's ceiling: model-route.ts); absent, the policy's own. */
  readonly provider: { readonly api: Wire; readonly origin: string; readonly credential: () => string | Promise<string>; readonly headers?: Readonly<Record<string, string>>; readonly gateway?: "litellm"; readonly auth?: "bearer" | "x-api-key"; readonly plan?: boolean; readonly refused?: ModelProxyOptions["credentialRefused"]; readonly watch?: KeyWatch; readonly maxOutputTokens?: number };
  /** The model pi asks for. */
  readonly model: string;
  /** The catalog's entry for the model: whether it reasons, its window and its output ceiling, as pi-ai's model of it. */
  readonly like?: SessionLike;
  /** The price of a request's usage, for the proxy's booking. */
  readonly price?: (model: string, usage: never) => number | null;
  /** The proxy's upstream fetch (a test's scripted origin). */
  readonly fetch?: typeof fetch;
  /** How long the provider may send nothing on a request before the session's proxy stops it (ModelProxyOptions.stallMs).
   *  Default the kernel's MODEL_STALL_MS. Given, pi's client waits on the proxy that long too (port-models.ts
   *  sessionProvider's `wait`), past the transport's own 5 minutes. */
  readonly stallMs?: number;
  /** The runner's one redactor, which a provider's error passes through in the session's proxy before pi has it
   *  (ModelProxyOptions.redact; the proxy's own cut of the credential comes first). */
  readonly redact: HeldRedact;
  /** pi-native extensions the run's root agent carries beside the session's own (the browser's durable extension, as a
   *  pi DurableRun on main installs it): installed in the claim's registry, so their tools run as pi's own tool tasks (a
   *  taskId, a memo, conversations they own) and their own task kinds (a browser.release) under pi's recovery, all in the
   *  claim's Harness. Their tools pass the session's gate (its beforeTool hook), and every conversation they open takes
   *  its model from the root's agent, through this session's proxy and its booking. */
  readonly extensions?: readonly Extension[];
  /** The run's web_search is its provider's own hosted search (its plane resolves it "native", hosted-search.ts): the
   *  session's policy admits that hosted tool, a request carrying it held at its search allowance, and the proxy prices
   *  each search the provider reports at its fee, so the search's one request is booked once with its searches. */
  readonly webSearch?: boolean;
  /** pi-native tools the session's own extension carries beside its host tools (the subagent tool: runner/subagent.ts):
   *  pi's own tool tasks, under the session's gate like every call. Read when the session opens. A conversation one of
   *  them opens keeps the session's extension, so its calls pass the same gate; its own `tools` say which it is offered. */
  readonly tools?: readonly ToolRegistration[];
  /** The run's models of other tiers than its own (a learned workflow's node of a tier: AGENT_MODEL_FAST,
   *  AGENT_MODEL_STRONG), by tier, each a model route as the session's is: read when the session opens, each on a proxy of
   *  its own beside the session's (its origin, credential, price and fetch), on the session's booking (io.models), so its
   *  requests are the run's, under its one cap, each priced at its own model. Reached through `port(label, tier)`. */
  readonly tiers?: ReadonlyMap<string, TierModel>;
  /** Clients on the run's root conversation (pi-attach.ts): each session gets `attach(client, door)`, which sends a client
   *  the conversation and each commit to it, and hands its turns to the run's door. Off: a session has no `attach`. */
  readonly attach?: boolean;
}

const PROVIDER = "agentrun-session";

/** The input tokens pi (the @earendil-works/pi-* packages serve pins; measured on 1.5.2, the same on 1.12.0) sends in a
 *  run's first model request before the agent's own prompt: pi writes no system prompt of its own, so it is serve's (the
 *  environment line and the wrapper around the agent's instructions) and the host's code mode tool, which every run is
 *  offered, with no tool granted.
 *  Counted with o200k_base on the first request a run sent through its spec to a scripted provider on gpt-6.1-sol, 396
 *  tokens (code mode's Python sentence, its `language` field and its words for a run with no shell among them), stated
 *  at 390 so its date line never puts it over (test/cap-save-warning.test.mjs keeps it at or under that count). A save
 *  under a cap prices a least step on it (cap-short.ts). */
export const PI_BASE_INPUT_TOKENS = 390;

const INPUT_REQUEST = "agentrun:input";

/** pi as an AgentAdapter for one claim's run. */
export function piAdapter(options: PiAdapterOptions): AgentAdapter {
  mustHold(options.redact, "A pi adapter");
  return {
    // pi is the default harness: its id is the harness table's, never a literal of its own.
    id: DEFAULT_HARNESS,
    // Its native tools (the subagent tool, the browser's): the host's tools_search lists them, and tools_call or a script
    // calls one as pi's own nested tool task (piNested).
    ownTools: [...(options.extensions ?? []).flatMap((extension) => extension.tools ?? []), ...(options.tools ?? [])].map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters as unknown as Record<string, unknown> })),
    check: () => [],
    open: (spec, io) => openPi(options, spec, io as PiSessionIO),
  };
}

/** The names of the run's pi-native tools (options.extensions' and options.tools): the model is offered them beside the session's
 *  own (so it may call one), and pi runs it. Offered and run by one mechanism; sessionOn never also piTool-wraps a session
 *  tool a native extension already owns, so the name is in the request's tools exactly once. */
const nativeToolNames = (options: PiAdapterOptions): readonly string[] =>
  [...(options.extensions ?? []).flatMap((extension) => extension.tools ?? []), ...(options.tools ?? [])].map((tool) => tool.name);

async function openPi(options: PiAdapterOptions, spec: SessionSpec, io: PiSessionIO): Promise<AdapterSession> {
  const context = withAbortSignal(io.signal, BACKGROUND_CONTEXT);
  // The session's route: pi-ai's requests reach the provider only through this proxy, which admits and books each one
  // through the runner's booking (io.models).
  // Its web_search native (options.webSearch): the session's own proxy admits the hosted search and prices its searches.
  /** The calls whose arguments did not parse, by id: pi sends them back empty. */
  const broken = new Set<string>();
  const binding = thinkingBinding(options);
  const proxy = await routeProxy(options, io.models, [...spec.tools.map((tool) => tool.name), ...nativeToolNames(options)], options.redact, undefined, options.webSearch === true, broken, options.runId, binding);
  // An open that fails from here (the claim lost while the session opened) closes the proxies: their servers would hold
  // the runner's process open.
  let tiers: TierProxies | undefined;
  try {
    // A tier's proxy admits the session's tools too: a subagent's child on the tier offers them (runner/subagent.ts).
    tiers = await openTierProxies(options.tiers ?? new Map(), io.models, options.redact, [...spec.tools.map((tool) => tool.name), ...nativeToolNames(options)], broken, options.runId, binding);
    return await sessionOn(proxy, options, spec, io, context, tiers, broken);
  } catch (error) {
    await proxy.close().catch(() => undefined);
    await tiers?.close();
    throw error;
  }
}

/** A tier's model as its proxy takes it: its route's provider, model, catalog entry, price and fetch (model-route.ts), its
 *  catalog's context window, which a conversation on the tier holds each tool result to (boundPiResult), and whether the
 *  model is on the host's own machine (the route's `local`), which sets its stall bound (tierStallMs). */
export type TierModel = Pick<PiAdapterOptions, "provider" | "model" | "like" | "price" | "fetch" | "stallMs"> & { readonly contextWindow?: number; readonly local?: boolean };

/** An explicit tier stallMs wins. Local models otherwise get LOCAL_MODEL_STALL_MS while they load.
 *  Other tiers default to the proxy's timeout. Pi waits for the proxy for the same interval. */
export const tierStallMs = (route: TierModel): number | undefined => route.stallMs ?? (route.local ? LOCAL_MODEL_STALL_MS : undefined);

/** The tier proxies a session holds (openTierProxies): each tier's port for a side request under `label`, and their close. */
export interface TierProxies {
  port(label: string, tier: string): SessionModelPort | undefined;
  /** Each tier, its route and its proxy: a subagent's child on the tier is sent there on the proxy's own key. */
  readonly each: readonly (readonly [string, TierModel, ModelProxy])[];
  close(): Promise<void>;
}

/** A proxy on `hooks` (the session's booking: its requests are the run's, under its one cap) for `route`'s model, with its
 *  origin, credential, price and fetch, its provider's errors through `redact`. `tools`: the tool names its policy admits
 *  by name on a request of the session's own key (none for a tier's: only side keys reach it). `webSearch`: the session's
 *  own proxy admits its provider's hosted search and prices each search it ran (policyFor, withSearches).
 *
 *  pi calls it from this process, so this process alone may send its key (peer.ts): any other of the user's that has the
 *  key is refused, as every other harness's proxy refuses it. The check's lines go to the harness's log. */
async function routeProxy(route: TierModel, hooks: SessionIO["models"], tools: readonly string[], redact: (text: string) => string, tier?: string, webSearch = false, broken?: ReadonlySet<string>, runId?: string, optional?: OptionalSetting): Promise<ModelProxy> {
  const price = route.price && webSearch ? await withSearches(route.provider.api, route.price) : route.price;
  const log = harnessLog(DEFAULT_HARNESS, process.env, undefined, redact);
  const proxy = await startModelProxy({
    peers: { mode: peerModeOf(process.env), ...(runId !== undefined ? { session: runId } : {}) },
    log: (message, detail) => {
      if (detail?.event === "model_proxy.peer") log(message, detail);
    },
    // A tier's proxy names its tier on each request (ModelRequest.route), so the run's cap prices it as this route books it.
    ...(tier === undefined ? {} : { route: tier }),
    policy: { ...(await policyFor(route.provider, route.model, tools, webSearch)), brokenCalls: broken && brokenRowOf(route.provider.api, broken) },
    hooks,
    ...(optional ? { optional } : {}),
    model: route.model,
    origin: route.provider.origin,
    credential: async () => (await route.provider.credential()) ?? "",
    ...(route.provider.refused ? { credentialRefused: route.provider.refused } : {}),
    // What its provider says of the server's own key the route sends (model-route.ts watchedRoute): a refusal, a request taken.
    ...(route.provider.watch ? { providerError: route.provider.watch.providerError, onResponse: route.provider.watch.onResponse } : {}),
    ...(price ? { price: price as never } : {}),
    ...(route.provider.headers ? { headers: route.provider.headers } : {}),
    ...(route.provider.gateway ? { gateway: route.provider.gateway } : {}),
    ...(route.fetch ? { fetch: route.fetch } : {}),
    ...(tierStallMs(route) === undefined ? {} : { stallMs: tierStallMs(route) }),
    redact,
  }, randomBytes(32).toString("base64url"));
  proxy.admitProcess(process.pid);
  return proxy;
}

/** The row of broken calls at a request's end (ProviderPolicy.brokenCalls), on pi's wire: those `broken` names by id that
 *  went back empty. Neither alone says it: a model may use an id again, and a tool may take no arguments. */
const brokenRowOf = (api: Wire, broken: ReadonlySet<string>): ProviderPolicy["brokenCalls"] =>
  api === "anthropic-messages"
    ? (body) => messagesBrokenRow(body, (call) => broken.has(String(call.id)) && JSON.stringify(call.input) === "{}")
    : (body) => responsesBrokenRow(body, (call) => broken.has(String(call.call_id)) && call.arguments === "{}");

/** The ids, as its wire sends them back, of an answer's calls whose arguments pi could not parse. On Responses pi joins the
 *  call's id and its item's with a bar. */
function brokenCallsOf(message: { readonly content?: unknown }): string[] {
  const calls = Array.isArray(message.content) ? (message.content as { type?: unknown; id?: unknown; argumentsError?: unknown }[]) : [];
  return calls.filter((call) => call.type === "toolCall" && call.argumentsError !== undefined).map((call) => String(call.id).split("|")[0]!);
}

/** A run's models of other tiers than its own (a learned workflow's node of a tier: AGENT_MODEL_FAST, AGENT_MODEL_STRONG),
 *  each on a proxy of its own beside the session's, on the session's booking (`hooks`, io.models): the one way every
 *  harness serves them, pi's session and a CLI harness's (cli-run-spec.ts). Only the host's own requests reach them (side
 *  keys, AdapterSession.port's `tier`), sent by pi-ai's client of the tier model's own wire (port-models.ts), so a tier
 *  proxy speaks its model's route (model-route.ts routeOf, its translation fetch for a model of neither wire), never the
 *  harness's. One that fails to start closes those started. */
export async function openTierProxies(tiers: ReadonlyMap<string, TierModel>, hooks: SessionIO["models"], redact: (text: string) => string, tools: readonly string[] = [], broken?: ReadonlySet<string>, runId?: string, optional?: OptionalSetting): Promise<TierProxies> {
  const open = new Map<string, { proxy: ModelProxy; route: TierModel }>();
  const close = async () => {
    for (const { proxy } of open.values()) await proxy.close().catch(() => undefined);
  };
  try {
    for (const [tier, route] of tiers) open.set(tier, { proxy: await routeProxy(route, hooks, tools, redact, tier, false, broken, runId, optional), route });
  } catch (error) {
    await close();
    throw error;
  }
  return {
    port: (label, tier) => {
      const at = open.get(tier);
      return at ? { url: at.proxy.url, key: at.proxy.sideKey(label), model: at.route.model, api: at.route.provider.api, ...(at.route.like ? { like: at.route.like } : {}) } : undefined;
    },
    each: [...open].map(([tier, { proxy, route }]) => [tier, route, proxy] as const),
    close,
  };
}

/** The session proxy's policy on Messages: claude-agent's (no fork), with pi's tools, the host's own names (`tools`), as
 *  the names its client offers by themselves (its builtins). The CLI's own `mcp__hands__` prefix is not pi's: under it
 *  every one of pi's tool definitions would be dropped and the model offered none. Every other tool definition is
 *  dropped, and a request that offers the session's tools is the turn's answer request. `auth`: how the provider takes
 *  its credential (default x-api-key). */
export function piPolicy(model: string, tools: readonly string[], auth?: "bearer" | "x-api-key", webSearch = false): ProviderPolicy {
  const policy = anthropicPolicy({ model, tools: [], builtins: tools, betas: [THINKING_BINDING_BETA], ...(auth ? { auth } : {}), ...(webSearch ? { webSearch: true, webSearchAllowance: HOSTED_SEARCH_ALLOWANCE_TOKENS } : {}) });
  if (!webSearch) return policy;
  // The hosted search's fees held with its tokens: each use its tool's max_uses allows, at the search's fee. One with no
  // max_uses has no bound, and its worst case is unknown (the proxy's feeMaxUsd).
  return { ...policy, feeMaxUsd: (body) => searchesAllowed(body, (tool) => typeof tool.type === "string" && tool.type.startsWith("web_search_"), "max_uses") * NATIVE_SEARCH_USD } as ProviderPolicy;
}

/** The most searches `body` allows its hosted search tool (the one `isSearch` picks): its `limit` (the tool's own key, or
 *  the body's on Responses), Infinity when it states none, 0 when the body offers no search. */
function searchesAllowed(body: Record<string, unknown>, isSearch: (tool: Record<string, unknown>) => boolean, limit: string, bodyLimit = false): number {
  const search = Array.isArray(body.tools) ? body.tools.find((tool): tool is Record<string, unknown> => typeof tool === "object" && tool !== null && isSearch(tool as Record<string, unknown>)) : undefined;
  if (!search) return 0;
  const most = bodyLimit ? body[limit] : search[limit];
  return typeof most === "number" && Number.isInteger(most) && most >= 0 ? most : Infinity;
}

/** The policy of the session's wire, the one each CLI harness of that wire applies (no fork of either): Anthropic's
 *  Messages as claude-agent's (piPolicy), OpenAI's Responses as codex's, which takes pi's tools as the session's own by
 *  name. Either way every other tool definition is dropped and the request that offers them is the turn's answer
 *  request. `webSearch`: the run's web_search is the provider's hosted search, whose one tool each wire's policy admits
 *  as its CLI's own search (claude-agent's on Messages, codex's live search on Responses). On Responses, a request asks
 *  at most the provider's `maxOutputTokens` (a gateway model's ceiling), else codex's own 32,000. */
export async function policyFor(provider: PiAdapterOptions["provider"], model: string, tools: readonly string[], webSearch = false): Promise<ProviderPolicy> {
  if (provider.api === "anthropic-messages") return piPolicy(model, tools, provider.auth, webSearch);
  // Loaded when a session of its wire opens, as the runner loads the codex harness.
  const { codexPolicy, webSearchUsd } = (await import("@parcha/agentrun-harness-codex")) as { codexPolicy(options: { model: string; tools: readonly string[]; webSearch?: "live"; plan?: boolean; maxOutputTokens?: number }): ProviderPolicy; webSearchUsd(model: string): number | undefined };
  // A ChatGPT plan's route keeps the plan's rules (codexPolicy's `plan`); a gateway model's asks up to its ceiling.
  const own = { ...(provider.plan ? { plan: true } : {}), ...(provider.maxOutputTokens ? { maxOutputTokens: provider.maxOutputTokens } : {}) };
  // Codex's cached share across turns is its CLI's: pi's requests claim none.
  const unshared = ({ cachedAcrossTurns: _, ...policy }: ProviderPolicy): ProviderPolicy => policy;
  if (!webSearch) return unshared(codexPolicy({ model, tools, ...own }));
  return unshared(searchOnce(codexPolicy({ model, tools, webSearch: "live", ...own }), codexPolicy({ model, tools, ...own }), webSearchUsd(model)));
}

/** Codex's live-search policy (`live`) as pi's session takes it. The Codex CLI offers its search on every request; pi
 *  offers it on one request alone, its web_search's hosted search (hosted-search.ts), so two of its rules are pi's here:
 *  - a request that offered no search ran none (0), read from the request's body, where codex's reads every answer that
 *    does not state its count as unknown; the search's own request is read as codex reads it;
 *  - the hosted search's request has an input bound, its body's (`plain`, the policy with no search) plus the input
 *    HOSTED_SEARCH_ALLOWANCE_TOKENS allows its at most HOSTED_MAX_USES searches, as claude-agent's policy bounds Claude's
 *    search, so a capped run holds it and does not refuse it as unmeasured; and its fees are held with its tokens, each
 *    call its `max_tool_calls` allows at `searchUsd`, the model's price of one (none known: its worst case is unknown). */
function searchOnce(live: ProviderPolicy, plain: ProviderPolicy, searchUsd: number | undefined): ProviderPolicy {
  const offersSearch = (body: Record<string, unknown>) => Array.isArray(body.tools) && body.tools.some((tool) => typeof tool === "object" && tool !== null && (tool as { type?: unknown }).type === "web_search");
  return {
    ...live,
    usageOf: (text, body) => {
      if (!body || offersSearch(body)) return live.usageOf(text, body);
      const usage = plain.usageOf(text, body);
      return usage && { ...usage, webSearches: 0 };
    },
    feeMaxUsd: (body) => {
      const most = searchesAllowed(body, (tool) => tool.type === "web_search", "max_tool_calls", true);
      return most === 0 ? 0 : most * (searchUsd ?? Number.NaN);
    },
    serverInputOverhead: (body) => {
      if (!offersSearch(body)) return live.serverInputOverhead?.(body);
      const base = plain.serverInputOverhead?.({ ...body, tools: (body.tools as unknown[]).filter((tool) => !(typeof tool === "object" && tool !== null && (tool as { type?: unknown }).type === "web_search")) });
      return base === undefined ? undefined : base + HOSTED_SEARCH_ALLOWANCE_TOKENS;
    },
  } as ProviderPolicy;
}

/** `price` with each web search a response reports added at its provider's fee, as the wire's CLI prices its own search
 *  (claude-agent's flat fee on Messages, codex's per model on Responses). */
async function withSearches(api: Wire, price: NonNullable<PiAdapterOptions["price"]>): Promise<NonNullable<PiAdapterOptions["price"]>> {
  if (api === "anthropic-messages") return withWebSearches(price as never) as never;
  const codex = (await import("@parcha/agentrun-harness-codex")) as unknown as { withWebSearches(price: unknown): NonNullable<PiAdapterOptions["price"]> };
  return codex.withWebSearches(price);
}

/** The session's thinking level: the one asked (the run's effort), except that a model whose catalog says it can't stop
 *  reasoning (its thinkingLevelMap's `off` is null: Claude Sonnet 5.5) is never left at off, pi's default. OpenRouter
 *  refuses such a request ("Reasoning is mandatory"), so with none asked, or off, it thinks at its lowest supported level.
 *  A model that can stop keeps none (pi's off). */
function mandatoryThinking(own: Parameters<typeof getSupportedThinkingLevels>[0] | undefined, asked: SessionSpec["thinking"]): SessionSpec["thinking"] {
  if ((asked && (asked as string) !== "off") || !own || getSupportedThinkingLevels(own).includes("off")) return asked;
  return clampThinkingLevel(own, "off") as SessionSpec["thinking"];
}

/** The reasoning settings of the first request a pi session on `route` sends at thinking `level` (the run's effort; none,
 *  pi's default): on Messages its `thinking` block (budgeted where the session's model reasons, which puts Claude's
 *  thinking minimum in its least output) and any `output_config`, on Responses its `reasoning`. Read from the body pi-ai
 *  builds for the session's own model (sessionOn's, at the same level), which is never sent: its payload hook stops it
 *  before any request. A save under a cap prices its least output on these (cap-short.ts). */
export async function piReasoningOf(route: { readonly provider: { readonly api: Wire }; readonly model: string; readonly like?: PiAdapterOptions["like"] }, level: string | undefined): Promise<Record<string, unknown>> {
  const models = createModels();
  models.setProvider(sessionProvider(route.provider.api, { url: "https://pi-reasoning.invalid", key: "unsent" }, route.model, { provider: PROVIDER, keyName: "AGENTRUN_SESSION_KEY", ...(route.like ? { like: route.like } : {}), reasoning: false }));
  const model = models.getModel(PROVIDER, route.model);
  if (!model) throw new Error(`no session model ${route.model}`);
  // A run's spec carries its level as the session's thinking (adapter-run-spec.ts), as here.
  const thinking = mandatoryThinking(model, level as SessionSpec["thinking"]);
  let built: Record<string, unknown> | undefined;
  const unsent = new Error("built, never sent");
  const options = { ...(thinking && (thinking as string) !== "off" ? { reasoning: thinking } : {}), onPayload: (payload: unknown) => { built = payload as Record<string, unknown>; throw unsent; } };
  await models.completeSimple(model, { messages: [{ role: "user", content: "", timestamp: 0 }] } as never, options as never).catch(() => undefined);
  if (!built) throw new Error(`pi-ai built no request for ${route.model}`);
  return Object.fromEntries(["thinking", "output_config", "reasoning"].filter((key) => built![key] !== undefined).map((key) => [key, built![key]]));
}

/** Appended to every compaction summary request Pi sends through `models.completeSimple`. Pi 1.12.0's compaction
 *  shortens long tool results in the summary copy to 2,000 characters with `[... N more characters truncated]`, without
 *  saying that only the summary copy was shortened, so summaries can wrongly describe tool results as truncated or
 *  values the assistant reported as unverified or not seen. Drop this once Pi's own note says the assistant read past
 *  the summary cut. */
const SUMMARY_COPY_NOTE =
  'Additional focus: Long tool results are shortened in this copy only, at each note "[... N more characters truncated]". The assistant read on past every such note. Record what it said about a result as it said it: the values it reported, and also where it said that a result was cut or incomplete. Never describe a result as truncated, or a value as unverified or not seen, because of such a note.';

type SimpleContext = Parameters<Models["completeSimple"]>[1];

/** Return a shallow copy of `context` with `SUMMARY_COPY_NOTE` appended to its trailing single-text user message,
 *  without mutating `context`. Returns `context` unchanged for any other shape. */
function withSummaryCopyNote(context: SimpleContext): SimpleContext {
  const { messages } = context;
  const last = messages.at(-1);
  if (last?.role !== "user" || !Array.isArray(last.content) || last.content.length !== 1) return context;
  const [part] = last.content;
  if (part?.type !== "text") return context;
  return {
    ...context,
    messages: [...messages.slice(0, -1), { ...last, content: [{ ...part, text: `${part.text}\n\n${SUMMARY_COPY_NOTE}` }] }],
  };
}

/** Only starts without a durable result. Even a result queued behind a tool call is durable. */
type ShellIntent = { id: string; command: string; at: number };
const PendingShellsDoc = defineDoc<{ commands: Record<string, ShellIntent> }>({
  kind: "agentrun.pending_shells", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ commands: {} }), checkpointWhen: () => true,
});

/** The most dropped thinking blocks a line has said of a conversation (sayDropped). */
const DroppedThinkingDoc = defineDoc<{ dropped: number }>({ kind: "agentrun.dropped_thinking", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ dropped: 0 }), checkpointWhen: () => true });

/** The conversations, by the id each names to the proxy, whose requests go without `thinking.block_binding` because the
 *  server refused it: on the root, so a next runner sends none either. */
const RefusedBindingDoc = defineDoc<{ conversations: string[] }>({ kind: "agentrun.refused_thinking_binding", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ conversations: [] }), checkpointWhen: () => true });

/** `thinking.block_binding` as a setting a request can do without (OptionalSetting), for the session's proxy and its
 *  tiers': one memory between them. A server between that leaves out the beta value, or knows no such field, answers every
 *  request that carries it 400. A read or a write that fails leaves this process's own memory, and at worst a next runner
 *  is refused once. */
function thinkingBinding({ run, redact }: PiAdapterOptions): OptionalSetting {
  const log = harnessLog(DEFAULT_HARNESS, process.env, undefined, redact);
  const refused = new Set<string>();
  let read: Promise<void> | undefined;
  const readOnce = () => (read ??= (async () => {
    const said = await run.harness.snapshot(RefusedBindingDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    for (const conversation of said?.conversations ?? []) refused.add(conversation);
  })().catch(() => {
    read = undefined;
  }));
  return {
    without: withoutOldThinkingDrop,
    refusedBy: refusesOldThinkingDrop,
    wasRefused: async (conversation = "") => {
      await readOnce();
      return refused.has(conversation);
    },
    refused: async (conversation = "", of) => {
      if (refused.has(conversation)) return;
      refused.add(conversation);
      log("the server refused the setting that drops older thinking; the conversation's requests go without it from here", { model: of.model, status: of.status });
      await run.harness.commit(async (tx) => {
        const doc = await tx.doc(RefusedBindingDoc, ROOT_CONVERSATION_ID);
        if (!doc.conversations.includes(conversation)) doc.conversations = [...doc.conversations, conversation];
      }, BACKGROUND_CONTEXT).catch(() => undefined);
    },
  };
}

/** The session on its proxy: pi's models through it, the host's tools and the gate as pi's extension, the root's state. */
async function sessionOn(proxy: ModelProxy, options: PiAdapterOptions, spec: SessionSpec, io: PiSessionIO, context: Context, tiers: TierProxies, broken: Set<string>): Promise<AdapterSession> {
  const { run, model, like } = options;
  const { api } = options.provider;
  const models = createModels();
  // pi-ai's client of the session's wire at its proxy (port-models.ts sessionProvider). pi prices nothing itself (the
  // proxy's booking does), so the model's cost stays $0. Image input on either wire (sessionModel): a host tool's images
  // (a screenshot) reach the model in its tool result. A proxy given its own stall bound (a local model's) is waited on
  // that long: the transport's 5 minutes would cut first.
  models.setProvider(sessionProvider(api, proxy, model, { provider: PROVIDER, keyName: "AGENTRUN_SESSION_KEY", ...(like ? { like } : {}), reasoning: false, keepOutcome: true, dropsOldThinking: true, ...(options.stallMs === undefined ? {} : { wait: options.stallMs }) }));
  // Each tier's model at its own proxy, under its own provider id (tierProvider): a conversation whose agent names it
  // (a subagent's) is sent there, and booked as the session's own requests are.
  for (const [tier, route, at] of tiers.each) models.setProvider(sessionProvider(route.provider.api, at, route.model, { provider: tierProvider(tier), keyName: "AGENTRUN_SESSION_KEY", ...(route.like ? { like: route.like } : {}), reasoning: false, keepOutcome: true, dropsOldThinking: true, ...(tierStallMs(route) === undefined ? {} : { wait: tierStallMs(route) }) }));
  // A child made on an earlier claim keeps the tier's model it was made on; when the tier's model has changed since (the
  // server's AGENT_MODEL_STRONG, say), that one is not here, and the child resumes on the tier's model now, as a new call
  // on the tier would run. Compaction summaries (`completeSimple`) also append `SUMMARY_COPY_NOTE` here, covering both
  // the root session and every tier model in one place.
  const tierModel = new Map(tiers.each.map(([tier, route]) => [tierProvider(tier), route.model]));
  run.setModels(new Proxy(models, {
    get(target, key) {
      if (key === "getModel" && tierModel.size > 0) return (provider: string, id: string) => target.getModel(provider, id) ?? (tierModel.has(provider) ? target.getModel(provider, tierModel.get(provider)!) : undefined);
      if (key === "completeSimple") return (m: Parameters<Models["completeSimple"]>[0], c: SimpleContext, o?: Parameters<Models["completeSimple"]>[2]) => target.completeSimple(m, withSummaryCopyNote(c), o);
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }));

  // A session tool whose name a native extension already owns is run by that extension (pi's own tool task), so it is not
  // piTool-wrapped here too: one tool by that name on the agent, offered once.
  const owned = new Set(nativeToolNames(options));
  // The calls the gate let through in this session, before their intent. pi runs a call's beforeTool only before its
  // intent: a call it runs with no pass here is one it reruns after a crash (a replay-safe call whose intent an earlier
  // attempt stored), told to the host tool as an attempt above 0, so the loop asks the gate about it again.
  const passed = new Set<string>();
  // The calls asked at the gate or run in this session: a nested call among them is fresh (NestedResult), not one its
  // record answered.
  const touched = new Set<string>();
  // A refused nested call's words, by its id (pi's nested result keeps none of a refused call's output).
  const nestedRefusals = new Map<string, string>();
  // The context window of the model a conversation runs on, when the host knows it: the session's own model's (the
  // session's, from its catalog), or a tier's (its route's). None: the host's bound alone holds each result.
  const tierWindows = new Map(tiers.each.map(([tier, route]) => [tierProvider(tier), route.contextWindow] as const));
  const windowOf = (ref: { readonly provider: string } | undefined): number | undefined => (ref === undefined || ref.provider === PROVIDER ? spec.contextWindow : tierWindows.get(ref.provider));
  // Pi reports each answer's usage and calls to the conversation's turn budget (afterResponse).
  // With input usage, calls share a fixed part of a large window or the room left in a smaller window.
  const turns = new Map<string, TurnBudget>();
  const turnOf = (conversationId: unknown): TurnBudget => {
    const key = String(conversationId);
    let turn = turns.get(key);
    if (!turn) turns.set(key, (turn = new TurnBudget(spec.system)));
    return turn;
  };
  // A session opened again in a turn (a park, a lost claim) has a budget that has read no answer: before its first call
  // runs (beforeTool; piTool's execute for a call pi reruns without it) it takes the turn back from the conversation's
  // own entries (turnRecordsOf), once per conversation, so the calls still waiting share the room left
  // after earlier results. A conversation whose answer this process read (afterResponse) has its turn
  // already and reads nothing. A read that fails is not the turn: it rejects in plain words (the store's own error is its
  // cause, never the model's to read) and is not kept, so the next call reads again; the call that met it never runs.
  const restoring = new Map<string, Promise<void>>();
  const answered = new Set<string>();
  const restoreOf = (conversationId: unknown, context: Context): Promise<void> => {
    const key = String(conversationId);
    if (answered.has(key)) return Promise.resolve();
    const known = restoring.get(key);
    if (known) return known;
    const restored = (async () => {
      const conversation = await run.harness.conversation(conversationId as never, context);
      if (conversation) turnOf(key).restore(await turnRecordsOf((cursor) => conversation.entries({}, TURN_PAGE, cursor as Cursor | undefined, context), windowOf));
    })().catch((error: unknown) => {
      if (restoring.get(key) === restored) restoring.delete(key);
      throw new Error(TURN_UNREAD, { cause: error });
    });
    restoring.set(key, restored);
    return restored;
  };
  // A call whose turn could not be read before it ran, blocked (beforeTool): its result is these words alone, an error.
  const unread = new Set<string>();
  // Whether the session is stopping its turn (interrupt, settleOpenTurn) until the next send: a call let go then is closed
  // by the stopped turn's end, as interrupted (piTool).
  let stopping = false;
  const hostTools = spec.tools.filter((tool) => !owned.has(tool.name));
  const tools = [...hostTools.map((tool) => piTool(tool, io, (callId) => (io.gate ? (passed.has(callId) ? 0 : 1) : undefined), touched, nestedRefusals, windowOf, turnOf, restoreOf, () => stopping)), ...(options.tools ?? []).map((tool) => announcing(tool, io))];
  // A refused call's words (the gate's deny, main's), by call: its result is those words alone, as main gives them.
  const refusals = refusalWords();
  // A line when the provider dropped older thinking from a request (droppingOldThinking), with no text of the
  // conversation: once for a conversation, and again only when more blocks are dropped than any line of it has said
  // (DroppedThinkingDoc, so a next runner knows too), since a block that does not match stays so in every later request.
  // Why, from the conversation's newest entries, read only for a line: a summary since the last answer (in place of the
  // messages before the thinking it kept), or the run's note in the request of that answer (and in no later one). An
  // older one explains no new drop. Neither is a history changed by something else, a fault to find.
  const log = harnessLog(DEFAULT_HARNESS, process.env, undefined, options.redact);
  const sayDropped = async (message: unknown, conversationId: unknown, context: Context): Promise<void> => {
    const { model: answeredBy, diagnostics } = message as { model?: string; diagnostics?: readonly { type?: string; details?: { transformations?: readonly { type?: string; reason?: string }[] } }[] };
    const dropped = (diagnostics ?? [])
      .filter((diagnostic) => diagnostic.type === "anthropic_input_transformations")
      .flatMap((diagnostic) => diagnostic.details?.transformations ?? [])
      .filter((entry) => entry.type === "thinking_dropped" && entry.reason === "prefix_binding_mismatch").length;
    if (dropped === 0) return;
    let why: "note" | "summary" | "neither" | "unread" = "neither";
    try {
      const conversation = await run.harness.conversation(conversationId as never, context);
      if (!conversation) return;
      const said = await run.harness.snapshot(DroppedThinkingDoc, conversation.id, context);
      if (dropped <= (said?.dropped ?? 0)) return;
      await run.harness.commit(async (tx) => void ((await tx.doc(DroppedThinkingDoc, conversation.id)).dropped = dropped), context);
      // The answer this reads is not stored yet (afterResponse), so the first one met is the last answer. A note's row is
      // written once its request is booked, just before or after that request's answer.
      let answers = 0;
      for (let cursor: Cursor | undefined, more = true; more && why === "neither" && answers < 2; more = cursor !== undefined) {
        const page = await conversation.entries({ order: "descending" }, TURN_PAGE, cursor, context);
        for (const entry of page.items) {
          if (answers === 0 && entry.kind === CompactionEntry.kind) why = "summary";
          else if (entry.kind === CAP_WRAPUP) why = "note";
          else if (entry.kind === AssistantEntry.kind && entry.model?.some((one) => one.role === "assistant" && one.stopReason !== "error" && one.stopReason !== "aborted")) answers += 1;
          if (why !== "neither" || answers === 2) break;
        }
        cursor = page.next as Cursor | undefined;
      }
    } catch {
      why = "unread";
    }
    log("the provider dropped older thinking from a request it answered", { model: answeredBy, dropped, why, ...(why === "neither" || why === "unread" ? { level: "warn" } : {}) });
  };
  // The conversations whose next summary goes up to the last answer: from a request refused as too long to that summary's
  // choice of what it covers, or to the end of the conversation's turn, however it ends (a subagent's too).
  const tooLong = new Set<string>();
  const summariseAll = (conversationId: unknown, all: boolean): void => {
    if (all) tooLong.add(String(conversationId));
    else tooLong.delete(String(conversationId));
    run.summariseAll?.(tooLong.size > 0);
  };
  // Failed background summary task ids seen in the current turn of each conversation, capped at two tries; kept in
  // memory for the turn, so a new runner that takes over the run may try twice more.
  const FAILED_BACKGROUND_SUMMARY_TRIES = 2;
  const startedBackgroundSummaries = new Map<string, Set<string>>();
  const failedBackgroundSummaries = new Map<string, Set<string>>();
  const clearBackgroundSummaries = (conversationId: unknown): void => {
    const key = String(conversationId);
    startedBackgroundSummaries.delete(key);
    failedBackgroundSummaries.delete(key);
  };
  const extension = defineExtension({
    name: `agentrun-session-${spec.key}`,
    tools,
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, hookContext: Context) => {
          touched.add(call.id);
          // A call whose arguments nested too deeply (afterResponse) is never run, even by a tool whose schema takes the
          // marker that replaced them: its result is the words alone (afterTool).
          if (omittedArguments(call.arguments)) return { block: NESTED_TOO_DEEPLY };
          // A call the model made takes its turn back before it runs (restoreOf): a pi-native tool (bash, web_fetch, a
          // subagent) has no execute of the host's to read it in, and a read after its run could only lose what it did.
          // A read that fails blocks the call before its intent, so nothing ran and the model may ask again.
          if (call.parent === undefined) {
            const failed = await restoreOf(api.conversationId, hookContext).then(() => false, () => true);
            if (failed) {
              unread.add(call.id);
              return { block: TURN_UNREAD };
            }
          }
          if (!io.gate) return undefined;
          // A nested call (one a tool made) is marked so: the cap's wrap-up lets it through, as its parent's part.
          const answer = await io.gate({ callId: call.id, tool: call.name, args: (call.arguments ?? {}) as Record<string, unknown>, ...(call.parent === undefined ? {} : { nested: true as const }), ...(api.conversationId === ROOT_CONVERSATION_ID ? {} : { conversation: String(api.conversationId) }) }, hookContext);
          if (answer === "allow") {
            passed.add(call.id);
            return undefined;
          }
          if ("deny" in answer) {
            refusals.refuse(call.id, answer.deny);
            // A nested call's words for the tool that made it: pi keeps no output of a refused nested call.
            if (call.parent !== undefined) nestedRefusals.set(call.id, answer.deny);
            return { block: answer.deny };
          }
          // Parked: held until pi closes the Session, so the call never reaches its intent in this process.
          return new Promise<never>((_, reject) => {
            const signal = hookContext.abortSignal;
            if (signal?.aborted) return reject(new Error("parked"));
            signal?.addEventListener("abort", () => reject(new Error("parked")), { once: true });
          });
        },
        // A call the gate refused: its result is main's words alone, an error, never pi's framing of a blocked call (its
        // diagnostic, which the model reads as "<harness>[error] Tool call blocked: ..."). Every other result is pi's,
        // held to the kernel's bound for the conversation's model (boundPiResult): every tool's, a host tool's and a
        // pi-native one's (web_fetch, web_search, the browser's, a subagent's) alike, as every bridged harness's tool
        // bridge holds each result. This hook runs on every result pi's tool task writes, so no result reaches the model
        // around it. A call the model made (not one nested in a tool's) is held to its share of its turn as well.
        afterTool: async (call, result, api, hookContext: Context) => {
          // A call whose arguments nested too deeply: its result is the words alone, an error, whether pi refused the
          // marker against the tool's schema or beforeTool blocked it.
          if (omittedArguments(call.arguments)) return { output: [{ type: "text", text: NESTED_TOO_DEEPLY }], isError: true } as never;
          const refused = refusals.resultOf(call.id, result, call.parent !== undefined);
          if (refused) return refused as never;
          if (unread.delete(call.id) && result.diagnostics?.some((diagnostic) => diagnostic.code === "blocked")) return { output: [{ type: "text", text: TURN_UNREAD }], isError: true } as never;
          const agent = (await api.snapshot(AgentDoc, api.conversationId, hookContext).catch(() => undefined)) as { readonly model?: { readonly provider: string } } | undefined;
          // A call pi reran without its beforeTool (its intent stored before a crash) reads its turn here. One that
          // cannot be read keeps what the tool did, held to the window's bound alone: a run that may have spent is never
          // replaced by an error the model would answer by running it again.
          const turn = call.parent === undefined && (await restoreOf(api.conversationId, hookContext).then(() => true, () => false)) ? turnOf(api.conversationId) : undefined;
          const schema = hostTools.find((tool) => tool.name === call.name)?.inputSchema;
          return (await boundPiResult(result, windowOf(agent?.model), turn ? { turn, callId: call.id } : undefined, { ...cutRuleOf(schema, call.arguments), ...(io.crosses ? { crosses: io.crosses } : {}) })) as never;
        },
      }),
      // An answer's cost is the runner's booking of its request, never pi's $0 for a model it has no price for: set on
      // the answer before pi stores it, so the answer, pi.usage and the live timeline carry it; unknown stays unknown.
      hook(GenerationTask, {
        // What pi says of a call that was cut off leaves out that its work may go on: said in full in every request, one
        // from before an upgrade and one pi settled with no afterTool hook (at its restart limit) alike.
        beforeRequest: async ({ messages }) => ({ messages: messages.map((message) => cutOffTold(message, io.cutWords)) }) as never,
        afterResponse: async (message, api, hookContext: Context) => {
          // A call whose arguments nest deeper than a request can carry them back (tool-input-depth.ts): its arguments
          // replaced before the answer is stored, so neither the history every later request replays nor the journal
          // holds them, and that call alone fails (beforeTool, afterTool).
          omitNestedArguments(message);
          // After a request refused as too long, by the model or before it is sent (its input fills the window), pi
          // summarises up to its last answer, and goes on.
          if (message.stopReason === "error" && isContextOverflow(message)) summariseAll(api.conversationId, true);
          Object.assign(message, { agentrunRequestOutcome: sessionRequestOutcome(message) });
          // The turn's facts, for its calls' results: the input its request held (cached input included), the answer's
          // output, and the calls it made.
          turnOf(api.conversationId).open(turnFactsOf(message));
          await sayDropped(message, api.conversationId, hookContext);
          answered.add(String(api.conversationId));
          for (const id of brokenCallsOf(message)) broken.add(id);
          if (!io.bookedCost) return;
          // The conversation that asked, by the id pi sends with each of its requests (its pi.provider document's), as
          // the session's client names it to the proxy (port-models.ts sessionApi).
          const asked = await api.snapshot(ProviderDoc, api.conversationId, hookContext);
          const usd = await io.bookedCost(conversationLabel(asked?.sessionId));
          if (usd === undefined) return;
          const cost = (message.usage as { cost?: Record<string, unknown> } | undefined)?.cost;
          if (cost) cost.total = usd;
        },
        // One summary at a time: when a background summary is still on its way and the next request after this tool
        // round would pass the reserve line, wait for it before pi asks for a blocking second one.
        afterTools: async (assistant, results, api, hookContext: Context) => {
          const live = await api.snapshot(LiveDoc, api.conversationId, hookContext);
          const pending = live?.compactions?.filter((compaction) => !compaction.blocking) ?? [];
          if (pending.length === 0) return undefined;
          const agent = await api.agent(hookContext);
          const contextWindow = agent?.model
            ? (api.models.getModel(agent.model.provider, agent.model.modelId)?.contextWindow ?? windowOf(agent.model))
            : windowOf(undefined);
          if (!contextWindow || contextWindow <= 0) return undefined;
          const reserveTokens = agent?.compaction?.reserveTokens ?? DEFAULT_COMPACTION_POLICY.reserveTokens;
          const assistantEntry = await api.entry(assistant, hookContext);
          const [assistantMessage] = assistantEntry?.model ?? [];
          if (!assistantMessage) return undefined;
          const { inputTokens, outputTokens } = turnFactsOf(assistantMessage as never);
          let nextTokens = inputTokens === undefined ? estimateMessageTokens(assistantMessage as never) : inputTokens + (outputTokens ?? 0);
          for (const id of results) {
            const entry = await api.entry(id, hookContext);
            for (const message of entry?.model ?? []) nextTokens += estimateMessageTokens(message as never);
          }
          if (nextTokens <= contextWindow - reserveTokens) return undefined;
          for (const compaction of pending) await durableWait((at) => run.harness.waitForTask(compaction.taskId, at), hookContext);
          return undefined;
        },
        onRunEnd: (_end, api) => {
          summariseAll(api.conversationId, false);
          clearBackgroundSummaries(api.conversationId);
        },
      }),
      hook(CompactionTask, {
        // A background summary that finished between a tool round and the next request waits in pi's inbox for the next
        // round, and that request still looks long: pi would start a second one of the same messages beside it. It is
        // declined. After two failed background summaries in one turn of a conversation, further background summaries are
        // also declined until the turn ends or a summary is written. One a request waits for (blocking), one after a
        // request refused as too long and one asked for by hand are never declined.
        beforeCompact: async ({ reason }, api, hookContext: Context) => {
          if (reason === "threshold") {
            const key = String(api.conversationId);
            const live = await api.snapshot(LiveDoc, api.conversationId, hookContext);
            const inbox = await api.snapshot(InboxDoc, api.conversationId, hookContext);
            const waits = inbox?.items.some((item) => item.mode === "write" && item.entry.kind === CompactionEntry.kind);
            const own = live?.compactions?.find((compaction) => compaction.taskId === api.taskId);
            const background = own?.blocking === false;
            const failedId = live?.compactionFailure ? String(live.compactionFailure.taskId) : undefined;
            if (!failedId) {
              failedBackgroundSummaries.delete(key);
            } else if (startedBackgroundSummaries.get(key)?.has(failedId)) {
              let seen = failedBackgroundSummaries.get(key);
              if (!seen) {
                seen = new Set();
                failedBackgroundSummaries.set(key, seen);
              }
              seen.add(failedId);
            }
            if (waits && !live?.compactions?.some((compaction) => compaction.blocking)) return { kind: "decline" };
            if (background && (failedBackgroundSummaries.get(key)?.size ?? 0) >= FAILED_BACKGROUND_SUMMARY_TRIES) {
              return { kind: "decline" };
            }
            if (background) {
              let started = startedBackgroundSummaries.get(key);
              if (!started) {
                started = new Set();
                startedBackgroundSummaries.set(key, started);
              }
              started.add(String(api.taskId));
            }
          }
          summariseAll(api.conversationId, false);
          return undefined;
        },
      }),
    ],
  });
  run.registry.install(extension);
  // The run's pi-native extensions (options.extensions), in the claim's registry beside the session's: each tool's computer
  // calls recorded on its row (io.keepCalls), as the loop records its host tools', and each call's start and end reported.
  const native = (options.extensions ?? []).map((each) => announcingExtension(io.keepCalls ? recordingExtension(each, io.keepCalls) : each, io));
  for (const each of native) run.registry.install(each);
  // The root conversation may exist already (the loop's session records live beside it, under it): its agent is set here,
  // the session's model, the run's system text (pi's instructions, its parts as the CLI adapters join them), this
  // session's tools and the run's native extensions, on every open. A conversation a native tool opens takes this agent's
  // model (pi copies its owner's), so its requests go through this session's proxy.
  const instructions = spec.system.join("\n\n");
  // Its thinking level, the session's (the run's effort), on every open; none leaves pi's default (off).
  const thinking = mandatoryThinking(models.getModel(PROVIDER, model), spec.thinking);
  const agent = { model: { provider: PROVIDER, modelId: model }, extensions: [extension, ...native], ...(instructions ? { instructions } : {}), ...(thinking ? { thinkingLevel: thinking } : {}) };
  const root: Conversation = await run.harness.root(context, { agent } as never);
  await root.configure(agent as never, context);

  // The run's input submission, if one was placed: its state says where the session is. Answered: idle. Open, or settled
  // unanswered (a failed turn whose end the loop never read: a claim lost before the run's end landed): an open turn,
  // whose end recover() reads, so a failed turn ends the run failed, never as a completed one.
  let input: Submission | undefined;
  /** The session closed (its proxy with it): its port gives no route. */
  let closed = false;
  const existing = await run.harness.commit((tx) => tx.submissionByRequest(root.id, INPUT_REQUEST), context);
  if (existing) input = await run.harness.submission(existing.id, context);
  // Once that first input is settled, a later input of the root still in flight (a follow-up a reopen sent, its turn cut by
  // a lost claim or a drain) is the turn the session is in: its end is the one recover() reads, never the first input's.
  // A run started blank has no first input: one still in flight is a terminal's or a message's turn, cut the same way.
  const later = !existing || existing.status === "done" || existing.status === "unanswered"
    ? (await run.harness.inspect(context)).submissions.filter((one) => one.conversationId === root.id && one.type === "input").at(-1)
    : undefined;
  if (later) input = await run.harness.submission(later.id, context);
  /** Whether the root ever took an input: a run started blank that had its turns is idle, never new, on a later claim. An
   *  input entry with no request id is the job as the run's learned workflow took it first, which its agent never had. */
  const hadTurn = async (): Promise<boolean> => {
    let cursor: Cursor | undefined;
    do {
      const page = await root.entries({ order: "ascending" }, TURN_PAGE, cursor, context);
      if (page.items.some((entry) => entry.kind === "pi.user" || (entry.kind === KINDS.input && typeof (entry.data as { requestId?: unknown } | undefined)?.requestId === "string"))) return true;
      cursor = page.next;
    } while (cursor !== undefined);
    return false;
  };
  let state: AdapterSession["state"] = later ? "open_turn" : existing === undefined ? ((await hadTurn()) ? "idle" : "new") : existing.status === "done" ? "idle" : "open_turn";
  let running: Promise<{ status: TurnStatus; error?: string; reason?: string }> | undefined;
  /** The turn's answer (its entry, `answer`), as pi kept it: a `text` and `text_end` per message of the model's in it. */
  const answerSaid = async (answer: EntryId): Promise<void> => {
    try {
      const entry = await run.harness.commit((tx) => tx.entry(answer), context);
      for (const text of answerMessages(entry)) {
        io.onEvent({ type: "text", delta: text });
        io.onEvent({ type: "text_end" });
      }
    } catch {
      // A trace's read is never the turn's failure.
    }
  };
  const watch = (submission: Submission) => {
    // Its wait never holds the claim's signal (durableWait): an abort while it registers (a close, a lost claim, as a
    // resumed loop opens) ends the turn interrupted here, never as a rejection nothing handles, which ends the process.
    running = durableWait((at) => submission.wait(at), context).then(
      (record) => {
        const ended = () => {
          state = "idle";
          // Cut by this session's own stop with clients attached: interrupted only where pi's record says the stop is why
          // (its input settled unanswered as aborted), never for a turn that failed on its own as the stop came.
          const stopped = io.attached && stopping && record.status === "unanswered" && record.reason === "aborted";
          const status: TurnStatus = record.status === "done" ? "completed" : stopped ? "interrupted" : "failed";
          io.onEvent({ type: "turn_end", status });
          return { status, ...(status === "failed" && record.status === "unanswered" && record.reason !== undefined ? { reason: record.reason } : {}) };
        };
        // Where the runner captures content, the answer pi kept is said first, inside the turn; a read that fails says
        // nothing and never fails the turn. Unset, the turn ends as it always did.
        return io.content && record.status === "done" && record.answer !== undefined ? answerSaid(record.answer).then(ended) : ended();
      },
      (error: Error) => {
        io.onEvent({ type: "turn_end", status: "interrupted" });
        return { status: "interrupted" as TurnStatus, error: error.message };
      },
    );
  };
  // No watch here: recover() starts it. A watch from open would set state idle as soon as a settled (or fast-recovered)
  // turn's wait returned, before the loop read state, and the loop would take the turn as never placed and so completed.

  // The session's attach point (options.attach), following the root from here, before the loop places any input of this
  // open: a client is sent the conversation up to where the hub stands, and every commit after it. It ends with the session.
  const hub = options.attach ? await piAttachHub(root, context) : undefined;
  const interruptedShells = hub ? Object.values((await run.harness.snapshot(PendingShellsDoc, root.id, context))?.commands ?? {}) : [];
  // admit is submit inside the caller's transaction. The command and its recovery state
  // commit together, including when Pi queues the model write for the next boundary.
  const shellStarted = async (id: string, command: string) => {
    const data = { id, command, at: Date.now() };
    await root.commit(async (tx) => {
      const pending = await tx.doc(PendingShellsDoc, root.id);
      await root.admit(tx, { type: "write", requestId: "user-shell-start:" + id, entry: { kind: KINDS.shellStart, data } });
      pending.commands[id] = data;
    }, context);
    await run.ledger?.flush();
  };
  const record = async (text: string, row: UserShellRow, id: string) => {
    const at = Date.now();
    const data = { id, command: row.command, output: row.output, ...(row.exitCode !== undefined ? { exit_code: row.exitCode } : {}), duration_ms: row.durationMs, at };
    await root.commit(async (tx) => {
      const pending = await tx.doc(PendingShellsDoc, root.id);
      await root.admit(tx, { type: "write", requestId: "user-shell-result:" + id, entry: {
        kind: KINDS.userShell, data, model: [{ role: "user", content: text, timestamp: at }],
      } });
      delete pending.commands[id];
    }, context);
    await run.ledger?.flush();
  };

  /** A message for this session: the broken tool calls before it do not count, on any of its proxies. */
  const messaged = () => {
    for (const each of [proxy, ...tiers.each.map(([, , at]) => at)]) each.message();
  };

  return {
    get state() {
      return state;
    },
    get stopped() {
      return stopping;
    },
    get turning() {
      return state === "open_turn" && !stopping;
    },
    ...(hub ? { attach: hub.attach, background: hub.background, shellStarted, record, interruptedShells } : {}),
    async send(text, options) {
      stopping = false;
      messaged();
      // The run's first input under INPUT_REQUEST; a follow-up (a raised run's turn) under its own id, a turn of its own.
      // With `origin` (a trigger's first input), the host's input entry carries it, as a trigger's steer's does.
      const entry = options?.origin ? inputEntry(options.origin, options.id) : {};
      input = await root.submit({ type: "input", content: text, requestId: options?.id ?? INPUT_REQUEST, ...entry } as never, context);
      state = "open_turn";
      watch(input);
    },
    async recover() {
      // pi recovers its own tasks when its Harness opens; the turn is the input's.
      if (input) watch(input);
    },
    async settleOpenTurn() {
      stopping = true;
      await root.abort(context).catch(() => undefined);
      await run.harness.waitForIdle(context).catch(() => undefined);
      state = "idle";
    },
    async turnEnd() {
      if (!running) throw new Error("pi: no turn is in flight");
      return running;
    },
    async interrupt() {
      stopping = true;
      await root.abort(context).catch(() => undefined);
    },
    async close() {
      closed = true;
      await hub?.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      await tiers.close();
    },
    // The session's own model route for a request the host sends beside pi's (a learned workflow's model node): its proxy
    // with a side key minted for `label`, pi's model and the provider's wire (never a literal), so the request goes through
    // the same policy, origin, credential, price and booking as pi's own, labelled. `tier`: that tier's proxy and model
    // instead (options.tiers), on the same booking; none for a tier the session has no proxy of. None once closed.
    port: (label: string, tier?: string): SessionModelPort | undefined => {
      if (closed) return undefined;
      return tier === undefined ? { url: proxy.url, key: proxy.sideKey(label), model, api, ...(like ? { like } : {}) } : tiers.port(label, tier);
    },
    // A steer: pi places it in the turn in flight, at its next boundary. `id`: its request id (the command's), so the
    // commit that places it is the one that takes its row. `origin` (a trigger's message): its input is the host's user
    // entry (KINDS.input) with that origin, in the same submission, so the attribution lands with the message or not at all.
    async steer(text: string, id?: string, mode: "steer" | "followUp" = "steer", options?: { readonly origin?: { readonly [key: string]: unknown } }) {
      messaged();
      const entry = options?.origin ? inputEntry(options.origin, id) : {};
      await root.submit({ type: "input", content: text, whenBusy: mode, ...(id ? { requestId: id } : {}), ...entry } as never, context);
    },
  } satisfies AdapterSession;
}

/** The host's input entry for a message with an origin: its origin, and its request id when it has one, which says what a
 *  server's text told (runner/loop/background-ended.ts backgroundIn). */
const inputEntry = (origin: unknown, requestId: string | undefined) => ({ entry: { kind: KINDS.input, data: { origin, ...(requestId ? { requestId } : {}) } as JsonValue } });

/** A refused call's words by call (the gate's deny, main's words), held from the refusal (beforeTool's block) to the
 *  call's result (afterTool): a blocked result becomes those words alone, an error, as main gives a refused call's
 *  result, never pi's framing of a blocked call. Every other result is pi's own. `held`: the words still held. */
export function refusalWords() {
  const words = new Map<string, string>();
  return {
    refuse(callId: string, text: string): void {
      words.set(callId, text);
    },
    resultOf(callId: string, result: { readonly diagnostics?: readonly { readonly code?: string }[] }, nested = false): { output: { type: "text"; text: string }[]; isError: true; details: { [CALL_REFUSED]: true }; diagnostics?: { severity: "error"; code: "blocked"; message: string }[] } | undefined {
      const text = words.get(callId);
      // Let go on every result: the call has its one result now, whatever it is.
      words.delete(callId);
      const blocked = result.diagnostics?.some((diagnostic) => diagnostic.code === "blocked");
      if (text === undefined || !blocked) return undefined;
      // Marked refused in its details (which the model never reads): its Timeline rows say it was refused, never that it
      // ran and failed. A nested call's words ride its error diagnostic too, which a script's failed call reads (pi's code
      // mode throws its message): never "Tool <name> failed".
      return { output: [{ type: "text", text }], isError: true, details: { [CALL_REFUSED]: true }, ...(nested ? { diagnostics: [{ severity: "error" as const, code: "blocked" as const, message: text }] } : {}) };
    },
    get held(): number {
      return words.size;
    },
  };
}

/** What the model reads of a call that was cut off before it reported an outcome. */
export const CUT_OFF_TEXT = "This call was interrupted before it reported an outcome, and it is not run again by itself. What it started may still be running, or may have ended with some or all of it done. Look first (is its process still there, what is in its files, what is the state it was to change) before repeating any of it.";
/** pi's own words for that call: one line of the block it ends a result with, after what the call had put out. */
const PI_CUT_OFF = /^\[error\] Tool \S+ was interrupted(?: by a restart)?(?: and may have partially run| (?:once|\d+ times in a row); it is not run again)$/m;

/** A message as the model is sent it: a cut-off call's result says what is `known` of its end (SessionIO.cutWords), else
 *  CUT_OFF_TEXT, its output before that kept. */
export function cutOffTold<M extends { readonly role: string; readonly content?: unknown }>(message: M, known?: (callId: string) => string | undefined): M {
  if (message.role !== "toolResult" || !Array.isArray(message.content)) return message;
  const last = message.content.at(-1) as { type?: string; text?: string } | undefined;
  if (last?.type !== "text" || !last.text?.startsWith("<harness>\n") || !PI_CUT_OFF.test(last.text)) return message;
  const { toolCallId: callId } = message as { toolCallId?: unknown };
  return { ...message, content: [...message.content.slice(0, -1), { ...last, text: last.text.replace(PI_CUT_OFF, () => `[error] ${(typeof callId === "string" ? known?.(callId) : undefined) ?? CUT_OFF_TEXT}`) }] };
}

/** pi's output limits for a host tool, from the host's result bound: a result within it holds at most that many
 *  characters (UTF-16 units), so at most that many lines plus one, and three bytes of UTF-8 to a character. pi's own
 *  default (50 KB or 2,000 lines, its head kept) would cut the end off a host tool's answer, where the answer says how to
 *  go on: an MCP answer's "[cut at ...; the whole answer is in the run's files at <path>]", a read's "Use offset=<n> to
 *  continue". Each CLI adapter is told the same bound (harness-opencode/config.ts TOOL_OUTPUT, Claude's maxResultSizeChars,
 *  Codex's tool_output_token_limit); each host tool keeps its own answer within it (test/host-bounds.test.mjs). */
export const HOST_TOOL_OUTPUT = Object.freeze({ maxLines: HOST_RESULT_MAX_CHARS + 1, maxBytes: HOST_RESULT_MAX_CHARS * 3 });

/** pi's nested calls as a host tool's (NestedCalls): each the session's tool by its name, run as pi's own nested tool task
 *  (`executeTool`, its call id `<callId>/<key>`), whose ToolTask hooks ask the gate as the tool itself (`nested`), and
 *  whose rerun by the same key gets the recorded call back, finished or still running, never a second one. Fresh: asked
 *  at the gate or run in this session (`touched`). A refused one is the gate's words (CALL_REFUSED, from refusalWords).
 *  Each one's end goes to the host (`ended`: PiSessionIO.nestedEnded), which keeps it on the run's record. */
function piNested(api: ToolExecutionApi, context: Context, touched: ReadonlySet<string>, refusals: ReadonlyMap<string, string>, ended?: PiSessionIO["nestedEnded"], known?: PiSessionIO["cutWords"]): NestedCalls {
  return {
    async call(name, args, key, signal) {
      const result = await api.executeTool(name, args as JsonObject, signal ? withAbortSignal(signal, context) : context, { key });
      const callId = `${api.callId}/${key}`;
      const codes = result.diagnostics.map((one) => one.code);
      const refused = (result.details as { [CALL_REFUSED]?: unknown } | undefined)?.[CALL_REFUSED] === true || codes.includes("blocked") || codes.includes("tool_unavailable");
      const interrupted = codes.some((code) => code === "interrupted" || code === "abandoned" || code === "restart_limit");
      // A schema-less tool's output for programs is its output parts: its text, and the images it shows.
      const value = result.structuredOutput;
      const parts = Array.isArray(value) ? (value as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown }[]) : [];
      const said = typeof value === "string" ? value : parts.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("");
      const images: ToolImage[] = parts.flatMap((part) => (part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string" ? [{ data: part.data, mimeType: part.mimeType }] : []));
      // A host tool's value rides its result's details (piTool), recorded with it: a script's call is answered it.
      const structured = (result.details as { [TOOL_VALUE]?: JsonValue } | undefined)?.[TOOL_VALUE];
      // A refusal in the gate's words (this session's), or, answered from an earlier session's record, said so.
      const words = refused ? (refusals.get(callId) ?? `${name} was refused (the run's tool settings or a person's answer), and it did not run.`) : undefined;
      // A call a crash cut off says what is `known` of its end (SessionIO.cutWords), else the kernel's words for an outcome
      // not known (INTERRUPTED_TEXT), as a CLI's call cut off does on every other harness, never pi's own "Tool <name> was
      // interrupted and may have partially run".
      const text = words ?? (interrupted ? (known?.(callId) ?? INTERRUPTED_TEXT) : said || result.diagnostics.map((one) => one.message).join("\n"));
      await ended?.(callId, refused ? "refused" : interrupted ? "interrupted" : result.isError ? "failed" : "done", text);
      return {
        text,
        ...(result.isError ? { isError: true } : {}),
        ...(!refused && images.length ? { images } : {}),
        ...(!refused && structured !== undefined ? { structured } : {}),
        ...(refused ? { refused: true as const } : {}),
        ...(interrupted ? { interrupted: true as const } : {}),
        fresh: touched.has(callId),
      };
    },
    // A value given as a function is called only while the task holds none for `key`, so a rerun never calls it again.
    async memo<T extends JsonValue>(key: string, value: T | (() => T | Promise<T>)): Promise<T> {
      if (typeof value !== "function") return api.memo(`nested:${key}`, value, context) as Promise<T>;
      const held = await api.memo(`nested:${key}`, context);
      return (held !== undefined ? held : await api.memo(`nested:${key}`, await value(), context)) as T;
    },
  };
}

/** An answer's facts for its turn's budget: the input its request held (cached input included), the answer's output, and
 *  the calls it made (pi's AssistantMessage: its usage, its toolCall parts). */
function turnFactsOf(message: { readonly usage?: unknown; readonly content?: unknown }): { inputTokens?: number; outputTokens?: number; calls?: number } {
  const usage = message.usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;
  const held = usage ? (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) : 0;
  const calls = Array.isArray(message.content) ? message.content.filter((part) => (part as { type?: string }).type === "toolCall").length : undefined;
  return { ...(held > 0 ? { inputTokens: held, outputTokens: usage?.output ?? 0 } : {}), ...(calls === undefined ? {} : { calls }) };
}

/** Entries read a page at a time when a session takes its turn back. */
const TURN_PAGE = 32;

/** A call's words when its turn could not be read back from its conversation (restoreOf): plain, the store's own error
 *  kept off the model's transcript, and within RESULT_ALWAYS_WHOLE_CHARS, so no bound cuts them. */
const TURN_UNREAD = "This call did not run: its turn could not be read back from its conversation, so what the turn has left for its result is unknown. Nothing it would do was done; it may be called again.";
/** The same for a call pi runs again after a crash (piTool's execute, no beforeTool): this run of it did nothing, but an
 *  earlier attempt may have taken effect before the crash, so it is never told it is free to call again. */
const TURN_UNREAD_RESUMED = "This call stopped before running again: it was resuming after a restart, and its turn could not be read back from its conversation. An earlier attempt of it may already have taken effect; check what it did before calling it again.";

// A cut can reserve more than the kept text uses. Save the charge so a reopened turn keeps the same shares.
const TURN_CHARGE = "agentrunTurnCharge";

/**
 * A conversation's turn as its entries keep it (newest first, a page at a time from `page`): its last answer's facts and
 * the charge of each result handed since, in the order they were, as TurnBudget.restore takes them. pi writes an
 * answer's entry before any of its calls runs and a result's entry as afterTool held it, so a stop anywhere in the turn
 * leaves both. No answer: nothing.
 */
export async function turnRecordsOf(
  page: (cursor: unknown) => Promise<{ readonly items: readonly EntryRecord[]; readonly next?: unknown }>,
  windowOf?: (ref: { readonly provider: string } | undefined) => number | undefined,
): Promise<TurnRecord[]> {
  const results: { callId: string; text: string; charge?: number }[] = [];
  let cursor: unknown;
  do {
    const { items, next } = await page(cursor);
    for (const entry of items) {
      const [message] = entry.model ?? [];
      if (AssistantEntry.is(entry) && message) {
        const { inputTokens, outputTokens, calls } = turnFactsOf(message as never);
        const contextWindow = windowOf?.("provider" in message ? message : undefined);
        const records: TurnRecord[] = [{ open: inputTokens === undefined ? null : { inputTokens, outputTokens: outputTokens ?? 0, ...(calls === undefined ? {} : { calls }) } }];
        for (const { callId, text, charge } of results.reverse()) {
          // An older entry or a result written without the hook has only its text.
          const chars = contextWindow !== undefined && contextWindow >= HALF_WINDOW_MIN_TOKENS
            ? charge ?? await TurnBudget.resultCharge(text.slice(0, resultMaxChars({ contextWindow })))
            : text.length;
          records.push({ settled: { callId, chars } });
        }
        return records;
      }
      if (ToolResultEntry.is(entry) && message && "toolCallId" in message) {
        const text = (message.content as readonly { type: string; text?: string }[]).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
        const charge = (message.details as { [TURN_CHARGE]?: unknown } | undefined)?.[TURN_CHARGE];
        results.push({ callId: message.toolCallId, text, ...(typeof charge === "number" && Number.isSafeInteger(charge) && charge >= text.length ? { charge } : {}) });
      }
    }
    cursor = next;
  } while (cursor !== undefined);
  return [];
}

/**
 * Hold the result's text to its own limit and, for model calls, the call's share of the turn.
 * Return undefined when neither text nor details change. Join cut text parts and include the cut note or, where
 * too little fits, a refusal. Keep the images after the text.
 */
export async function boundPiResult<R extends { readonly output?: readonly { readonly type: string; readonly text?: string }[]; readonly isError?: boolean; readonly details?: unknown }>(result: R, contextWindow: number | undefined, claim?: { readonly turn: TurnBudget; readonly callId: string }, rule: CutRule = {}): Promise<R | undefined> {
  const parts = result.output;
  if (!parts) return undefined;
  const whole = parts.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
  const max = await maxOf(contextWindow, claim);
  const { text, truncated, charge, bound } = await boundText(whole, max, Boolean(result.isError), claim, rule);
  claim?.turn.settle(claim.callId, charge);
  const changed = truncated ? withoutEndsRead({ ...result, output: [{ type: "text", text }, ...parts.filter((part) => part.type !== "text")] }) : undefined;
  const details = (changed ?? result).details;
  if ((bound || charge !== text.length) && (details === undefined || (details && typeof details === "object" && !Array.isArray(details)))) {
    // A host tool may already have cut its answer. Never count any of its notice as original text.
    const first = resultCut((details as { agentrunResultCut?: unknown } | undefined)?.agentrunResultCut);
    const cut = bound && { kept: Math.min(bound.kept, first?.kept ?? bound.kept), whole: first?.whole ?? bound.whole };
    return { ...(changed ?? result), details: {
      ...details,
      ...(cut ? { agentrunResultCut: cut } : {}),
      ...(charge !== text.length ? { [TURN_CHARGE]: charge } : {}),
    } } as R;
  }
  return changed as R | undefined;
}

async function boundText(text: string, max: number, error: boolean, claim?: { readonly turn: TurnBudget; readonly callId: string }, rule: CutRule = {}) {
  if (claim) return claim.turn.bound(claim.callId, text, max, error, rule);
  const result = boundTo(text, max, { error, ...rule });
  return { ...result, charge: result.text.length };
}

// Pi summarises earlier messages, so on large windows the latest results can share a fixed part of the window.
const HALF_WINDOW_MIN_TOKENS = 100_000;

/** On smaller windows both the result limit and the turn's room depend on what the conversation already holds. */
async function maxOf(contextWindow: number | undefined, claim?: { readonly turn: TurnBudget; readonly callId: string }): Promise<number> {
  const max = resultMaxChars(contextWindow === undefined ? undefined : { contextWindow });
  if (!claim || contextWindow === undefined) return max;
  await claim.turn.ready();
  const options = contextWindow >= HALF_WINDOW_MIN_TOKENS ? { windowShare: 0.5 } : undefined;
  return Math.min(max, claim.turn.claim(claim.callId, contextWindow, options));
}

/** The line a tool's live output ends with where boundedProgress stopped passing it on. */
const progressCutNote = (kept: number): string => `\n[live output cut at ${kept} characters: the rest is not kept, past what this model's context window takes]`;

/**
 * `forward` passing on at most `max` characters of a tool's live output in all (the kernel's resultMaxChars for the calling
 * agent's model), the line saying where it stopped counted in them; nothing past that, and nothing at all for a bound too
 * small for that line. pi keeps what a tool streams in its slot, and the one result it writes without its afterTool hook
 * (a call cut off its restart limit times: pi-durable's tool task, endCutOff and abort's last attempt, from the slot) is
 * that text, so this is what holds that result to the bound. A chunk is never cut between the halves of a surrogate pair.
 */
export function boundedProgress(forward: (chunk: string) => void, max: number): (chunk: string) => void {
  const room = max - progressCutNote(max).length;
  let sent = 0;
  let stopped = false;
  return (chunk) => {
    if (stopped) return;
    // Only within the room.
    if (sent + chunk.length <= room) {
      sent += chunk.length;
      forward(chunk);
      return;
    }
    stopped = true;
    if (room <= 0) return;
    let take = room - sent;
    if (take > 0 && (chunk.charCodeAt(take - 1) & 0xfc00) === 0xd800 && (chunk.charCodeAt(take) & 0xfc00) === 0xdc00) take -= 1;
    forward(`${chunk.slice(0, take)}${progressCutNote(sent + take)}`);
  };
}

/** A host tool as a pi tool: replay-safe or at most once, its answer the host's text and any images it shows, its text
 *  held to the kernel's bound for the calling agent's model (boundResult, at `windowOf` its model: the window's share,
 *  under the host's bound, HOST_TOOL_OUTPUT), as every bridged harness's tool bridge holds it. Each call gets what pi's
 *  own tool task gives a tool: the calling agent's model, resolved in the session's models (its input and input limits,
 *  which a file read sizes an image by), and pi's output stream (the running tool's live slot); and its attempt
 *  (`attemptOf`: above 0 for a call the gate did not pass in this session, pi's rerun after a crash). Exported for the
 *  test of what its tool streams to pi (test/pi-tool-progress.test.mjs); the session builds it (sessionOn). */
export function piTool(tool: HostTool, io: PiSessionIO, attemptOf: (callId: string) => number | undefined = () => undefined, touched: Set<string> = new Set(), nestedRefusals: ReadonlyMap<string, string> = new Map(), windowOf: (ref: { readonly provider: string } | undefined) => number | undefined = () => undefined, turnOf?: (conversationId: unknown) => TurnBudget, restoreOf?: (conversationId: unknown, context: Context) => Promise<void>, stopping: () => boolean = () => false) {
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema as never,
    // A tool that nests calls runs again after a crash: its nested calls are pi's own tool tasks, each answered from its
    // record by its key (executeTool), never run twice.
    replay: tool.replay === "safe" || tool.nests ? "safe" : "unsafe",
    outputLimits: HOST_TOOL_OUTPUT,
    ...(tool.name === "edit" ? { prepareArguments: preparedEdit as never } : {}),
    // A catalog tool the run defers: pi never offers it, and a nested call (tools_call, a script) runs it by its name.
    ...(tool.deferred ? { deferred: true as const } : {}),
    execute: async (args: unknown, api, toolContext: Context) => {
      touched.add(api.callId);
      io.onEvent({ type: "tool_start", callId: api.callId, name: tool.name, args });
      const attempt = attemptOf(api.callId);
      const ref = (await api.agent(toolContext)).model;
      const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
      const window = windowOf(ref);
      // Only model calls share the turn. A nested result goes to the tool that called it.
      const claim = turnOf && !api.callId.includes("/") ? { turn: turnOf(api.conversationId), callId: api.callId } : undefined;
      // A first run read its turn in beforeTool (or was blocked there), so a read that fails here is a call pi runs again
      // after a crash, with no beforeTool: an earlier attempt of it may have acted, and its words say so (TURN_UNREAD_RESUMED).
      if (claim) await restoreOf?.(api.conversationId, toolContext).catch((error: unknown) => {
        throw new Error(TURN_UNREAD_RESUMED, { cause: error instanceof Error && error.cause !== undefined ? error.cause : error });
      });
      const max = await maxOf(window, claim);
      const signal = toolContext.abortSignal ?? io.signal;
      // A call told to stop (an interrupt aborts pi's task) has HOST_CALL_STOP_MS to settle, so a paid one reads back what
      // it was charged; one that ignores its stop longer is answered as let go, so the turn settles and the stop ends it.
      const letGo = { text: LET_GO_TEXT, isError: true };
      const answer = await letGoAfter(signal, tool.call(args ?? {}, {
        callId: api.callId, signal,
        ...(model ? { model } : {}),
        // What the tool streams is what pi's slot keeps, and the result pi writes without its hooks (past its restart
        // limit) is that text: held to the same bound as the answer (boundedProgress).
        output: boundedProgress((chunk) => api.output(chunk), max),
        ...(attempt === undefined ? {} : { attempt }),
        ...(tool.nests ? { nested: piNested(api, toolContext, touched, nestedRefusals, io.nestedEnded, io.cutWords) } : {}),
      }), letGo);
      // The answer's text within the bound for the calling agent's model (its window, when the host knows it), as the
      // tool bridge holds a bridged harness's; the host's record of the call (its tool_end) carries the same text.
      const { text, truncated, bound } = await boundText(answer.text, max, Boolean(answer.isError), claim, { ...cutRuleOf(tool.inputSchema, args), ...(io.crosses ? { crosses: io.crosses } : {}) });
      // A call let go while the session stops its turn has no outcome: it gets no tool_end, so the stopped turn's end closes
      // it as interrupted, never as failed. One let go while the turn goes on (a script's deadline cut a nested call) ends
      // here, an error in the let-go words, so its record closes.
      if (answer !== letGo || !stopping()) io.onEvent({ type: "tool_end", callId: api.callId, name: tool.name, isError: Boolean(answer.isError), result: text, ...(truncated ? { truncated } : {}) });
      const images = (answer.images ?? []).map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }));
      // A nested call's (its id `<callId>/<key>`) value in the result's details (which the model never reads), recorded
      // with it: what tools_call or a script reads (piNested). A call the model made itself keeps its result as it was.
      // A nesting tool that ended at a refused nested call (a script stopped there) carries the refusal mark, as the
      // nested call's result does (refusalWords): its rows read refused, never as a call that ran and failed.
      const details = { ...(bound && !api.callId.includes("/") ? { agentrunResultCut: resultCut(bound) } : {}), ...(answer.endsRead && !truncated && !api.callId.includes("/") ? { [ENDS_READ]: answer.endsRead } : {}), ...(answer.structured !== undefined && api.callId.includes("/") ? { [TOOL_VALUE]: answer.structured } : {}), ...(answer.refused && answer.isError ? { [CALL_REFUSED]: true } : {}) };
      return { output: [{ type: "text" as const, text }, ...images], ...(answer.isError ? { isError: true } : {}), ...(Object.keys(details).length ? { details } : {}) } as never;
    },
  });
}
