// A session's model proxy, written for AgentRun: the provider a harness is pointed at, on the loopback interface. The
// harness holds only the session's own key; the provider's credential never reaches it. The proxy is provider-neutral,
// and a `ProviderPolicy` says what one provider's API may carry (its routes, how its client sends a key, the body it may
// forward, where a response reports its usage). The core:
//  - admits a request only with the session's key (compared in constant time), on a route the policy lists, by exact
//    path text, with no query or one the route lists exactly: an absolute URL, `..`, `//` or `%` escapes never match. A
//    route may be answered here with a status alone, with no key (a client's connectivity check), or with a body the
//    policy fixed, with the key (a client's list of models), or be free (a token count, which the runner never pays);
//  - parses the body strictly (one JSON value, no duplicate key at any depth, so a check on one `model` cannot pass while
//    the provider reads another), then has the policy shape it (or refuse it);
//  - asks the runner before every paid request (`beforeRequest`, where a turn cap or the host's budget refuses it) and
//    answers a refusal with a status the client does not retry, adds the provider's credential, forwards to the
//    provider's origin and the route's own path (never text from the request), streams the answer back, and reports the
//    response's usage once it completes (`afterRequest`). Every paid request forwarded is booked exactly once: a response
//    cut short, or one that says no usage, is booked at an unknown cost.
// Model spend is accounted only there, by the runner: the proxy keeps no ledger of its own.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { CONTENT_FILTERED, type CapCut, type CapCutAgain, type NoteRequest, type OutputShare, type PlanLimit, type PlanRefusal, type RecordedCache, type RequestAlone } from "../types.js";
import { type Ended, type InputRead, type InputSize, inputReadOf, isConnectCode, isGatewayTimeout, rejectionCode } from "../booking.js";
import { CAP_FINAL, SPEND_CAP_REACHED } from "../kernel/cap/words.js";
import { BROKEN_CALLS, BROKEN_CALLS_CODE, BROKEN_CALLS_MOST, brokenCallCount } from "./broken-calls.js";
import { offeredTools } from "./offered.js";
import { type BilledRequest, CACHE_WARM_MS, type InputMark, type PromptChangedBound, type RecordedRequest, type RecordedSealed, sealedMemory, type SealedTally, type SealedAnswer } from "./overhead.js";
import { textInputSize } from "./input-size.js";
import type { FitReport } from "./fit.js";
import { onOpenRouter, openRouterAttribution } from "./openrouter-attribution.js";
import { providerRefusalOf } from "./responses-end.js";
import { holderNote, peerCheckable, peerOf, peerOutcome, pinOf, socketInodeNow, type PeerMode, type PeerVerdict, type ProcessPin } from "./peer.js";
import { toolCallsIn, toolCallsInBody, type ChildTurns, type TurnBudget, type TurnSpan } from "../process/turn-budget.js";
import { capCutOf, capCutTicketOf, capRefusal } from "../process/cap-cuts.js";
import { type FinishEvent, initialFinish, moveFinish } from "./proxy-finish.js";
import { askLineOf, mayAskLater } from "./ask-again.js";

/** The session proxy's own before-send verdict. Provider headers never pass it through. */
export const REQUEST_OUTCOME_HEADER = "x-agentrun-request-outcome";

/** A route a policy admits: its method, its exact path, and the request headers forwarded with it. */
export interface ProxyRoute {
  readonly method: string;
  readonly path: string;
  /** Exact query strings it admits besides none (`beta=true`); forwarded as the table has them. */
  readonly query?: readonly string[];
  readonly headers?: readonly string[];
  /** Answered here with this status and an empty body, never forwarded (a client's connectivity check). */
  readonly local?: number;
  /** With `local`: the JSON text it is answered with in place of an empty body (a client's list of models, answered
   *  with the session's own so the provider's list is never asked for), and then only to the session's key or a side
   *  key. */
  readonly localJson?: string;
  /** Not a paid request (a token count): forwarded without asking the runner, and no usage is reported. */
  readonly free?: boolean;
  /** The path it is forwarded to in place of `path`: for an API that names the model in its path (Gemini's
   *  `/v1beta/models/<model>:streamGenerateContent`), a request on a model the session does not run is sent on the
   *  session's own. Default: `path`. */
  readonly upstreamPath?: string;
}

/** Token counts a response reports. */
export interface ProxyUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite?: number;
  /** The reasoning tokens of its output, when the response reports them (Responses' output_tokens_details): what the
   *  run has seen its model reason (ReasoningSeen, `ProviderPolicy.outputLeast`). Never booked: `output` has them. */
  reasoning?: number;
  /** `plan`: the policy's route bills a person's subscription plan, not the tokens (ModelUsage.billing). */
  billing?: "plan";
}

/** A provider credential its host can't give now, for good until a person acts (a sign-in signed out or expired): thrown
 *  by `ModelProxyOptions.credential`, its message (words for a person, never a credential) is the request's refusal.
 *  `endsTurn`: the harness is told it too (`onFinal`), so its turn ends in these words whatever its client makes of the
 *  refusal; and thrown by `credentialRefused`, it is the answer to the request the provider refused. */
export class CredentialUnavailable extends Error {
  readonly endsTurn: boolean;
  constructor(message?: string, options: { readonly endsTurn?: boolean } = {}) {
    super(message);
    this.endsTurn = options.endsTurn === true;
  }
}

/** The code a request is refused with where its credential is gone (CredentialUnavailable). */
export const CREDENTIAL_UNAVAILABLE = "credential_unavailable";

/** What one provider-native web search costs, in USD, beside the tokens: $10 per 1,000 searches (Anthropic's "Web search tool"
 *  and OpenAI's "Web search (all models)" list the same price). The one figure every fee reads: the proxy policies of the
 *  Claude and Codex harnesses and the runner's hosted search. */
export const NATIVE_SEARCH_USD = 0.01;

/** What a session's model proxy has seen its model reason in this run: the most reasoning tokens one of its answers
 *  reported (ProxyUsage.reasoning), undefined before any answer reported its own. */
export interface ReasoningSeen {
  readonly most?: number;
}

/** What one provider's API may carry through the proxy. */
export interface ProviderPolicy {
  /** A name for messages. */
  readonly id: string;
  readonly routes: readonly ProxyRoute[];
  /** The key the client sent, from its headers ("" when it sent none). */
  keyOf(headers: IncomingHttpHeaders): string;
  /** The headers that carry the provider's credential. */
  authHeaders(credential: string): Record<string, string>;
  /** A listed request header's value as forwarded, or undefined to drop it; a `ProxyRefusal` refuses the request before
   *  the runner is asked (a beta the policy does not know). Default: as sent. */
  header?(name: string, value: string): string | undefined;
  /** The body the provider gets for a request on `route`: throw a `ProxyRefusal` to refuse it. `context.host`: the
   *  request is the host's own, beside the harness's (ModelProxy.sideKey), whose tools are its own client-side ones, not
   *  the session's. A policy that reads something of the host's first (a tool's permission now) answers with a promise,
   *  which may reject the same way. */
  apply(body: unknown, route: ProxyRoute, context?: ProxyRequestContext): Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The body `apply` returned, made to fit within `max` bytes when it is larger (fit.ts fitResponsesBody): what of it was
   *  left out, said in the proxy's log, or undefined when it can't be made to fit, which refuses it 413. Absent: a body
   *  over the bound is refused 413 as it is. A policy with one reads a body up to MAX_READ_FITTED bytes. */
  fit?(body: Record<string, unknown>, max: number): { body: Record<string, unknown>; report?: FitReport } | undefined;
  /** The usage a completed response reports, if it reports one: from its whole text, or, for a long one, its first and
   *  last 64 KiB (`usageWindow` keeps more of the end; a provider may report input
   *  tokens as a stream starts and output tokens as it ends). `body`: the body
   *  its request was sent with (`apply`'s), so what the request offered (a hosted tool it did not offer never ran) is
   *  read from the request, never guessed from the answer's words. */
  usageOf(text: string, body?: Record<string, unknown>): ProxyUsage | undefined;
  /** How many characters of an answer's end the proxy keeps for `usageOf`, `filtered` and `cut`: for a policy that reads
   *  its terminal event whole, where a provider repeats the request's instructions and tools in it. Default 64 KiB. */
  usageWindow?: number;
  /** Whether the text read of an answer, given as `usageOf` is, holds the event that ends it: an answer its client left
   *  then (Codex leaves at that event, before the provider closes the stream) was finished, not stopped, and is kept for
   *  the session's next request (`inputAfter`, `cachedAfter`) as one read to its close. Absent: only an answer read to
   *  its close is kept. */
  ended?(text: string): boolean;
  /** Whether the provider stopped a completed answer on its content filter (a refusal), read from its text as `usageOf`
   *  reads it, never by matching its words, and from `lineStarts`, the start of each of its last whole lines (16 KiB of
   *  each, for a line longer than the text kept). Absent: the policy cannot tell, and no answer is read as stopped. */
  filtered?(text: string, lineStarts: readonly string[]): boolean;
  /** Whether the provider cut an answer at its output limit (stopReason "length"), read as `filtered` reads its stop, with
   *  the output tokens the answer reports when it says them. Absent: the policy cannot tell, and no answer is read as cut. */
  cut?(text: string, lineStarts: readonly string[]): { outputTokens?: number } | undefined;
  /** Whether a request is the turn's answer request (the client's own turn, which offers the model the session's tools),
   *  and not a side call its client makes beside the turn (a title, a summary): only an answer request's content-filter
   *  stop ends the turn; a side call's is logged and left to the client. Absent: every request is the turn's. */
  answers?(body: Record<string, unknown>): boolean;
  /** Whether an answer request is the client's own for a summary of the conversation, sent with the session's tools as the
   *  turn's are: it takes no note of the host's, which waits for the next answer request. Read once for each, where its
   *  note would be placed. Absent: none is. */
  summarises?(body: Record<string, unknown>): boolean;
  /** The messages the client sent the model while a turn ran, as `body` holds them, in their words (ModelRequest.sentInto).
   *  Asked of an answer request alone. Absent: not told apart. */
  sentInto?(body: Record<string, unknown>): readonly string[];
  /** The answers in a row at the end of the conversation in `body`, as its client sent it, whose tool calls all broke off
   *  (broken-calls.ts): past BROKEN_CALLS_MOST the request is refused unsent, and a turn's ends in BROKEN_CALLS. Absent:
   *  the client does not say which of its calls broke off, and none is counted. */
  brokenCalls?(body: Record<string, unknown>): number;
  /** What that refusal says, where its client's calls were not all broken off. Absent: BROKEN_CALLS. */
  brokenWords?(body: Record<string, unknown>): string;
  /** The work a sub-agent does now, as its client names it in each request it asks for it. Absent: the harness says when
   *  one is given new work (ModelProxy.message). */
  taskOf?(context: ProxyRequestContext): string | undefined;
  /** Called once for each request the proxy forwards that the provider answers, as the answer starts. Requests overlap (a
   *  client's background calls run beside its turn), so what it keeps is for the sink to tell apart: each call returns its own
   *  observer. The observer is given each piece of the answer as text, BEFORE that piece is written to the client, so what it
   *  saw of an answer, the client has not yet acted on: the one thing the proxy can say causally about what a client does
   *  next. `end` is called when the answer is over, however it ended. It only reads; one that throws is reported, `failed` is
   *  called (the answer was not watched to its end) and the answer goes on. A `watch` must not throw after it has told its
   *  sink the answer started (its sink counts open answers, and only `end` closes one): do that last. `conversation`: the
   *  sub-agent's the answer is given in (`conversationFrom`); absent for the main one's. `body`: the request answered, as
   *  its client sent it. */
  watch?(conversation?: string, body?: Record<string, unknown>): { chunk(text: string): void; failed?(): void; end?(): void } | undefined;
  /** Asked for each answer to a request of the harness's own, with the context `apply` had: what the answer's
   *  events are changed by before anything reads them for the client (`watch`, the relay), or undefined, and the answer
   *  passes as it came. The function is given each event's data and returns what goes in its place, or undefined to leave
   *  the event as it is. The answer's usage, stops and booking are read from what the provider sent, never from this. What
   *  cannot be read as a whole event is not passed on, nor anything after it, whatever type the answer says it is. */
  rewrite?(context: ProxyRequestContext): ((data: string) => string | undefined) | undefined;
  /** For a client that reads an answer's last event without the blank line after it: where the provider ends the answer
   *  whole on such an event, `rewrite` is given it as any other and it is passed on, ended. Absent: it is held back. */
  rewritesUnended?: boolean;
  /** Called when `watch` threw: this answer is not watched, so nothing the policy knew of an earlier one may stand for it. */
  unwatched?(conversation?: string): void;
  /** The model the body `apply` returned asks for, once `apply` checked it is one this session may use (its own, or a
   *  smaller one for a client's background calls). The runner is asked about, and the price taken for, that model.
   *  Absent, or undefined for a body: the session's model. */
  modelOf?(body: Record<string, unknown>): string | undefined;
  /** The input tokens the provider bills for the body `apply` returned beyond its bytes: a prompt it adds itself, such as
   *  a tool-use system prompt, and each image at what it is billed as in place of the bytes its data takes in the body
   *  (`providerInputOverhead`), which can make it less than 0. Added to the body's bytes for `inputTokensMax`; the sum
   *  below 0 is no bound (unmeasured). Undefined: the body has no input bound the policy can state (a hosted tool that
   *  reads pages into the input), so `inputTokensMax` is undefined, never 0 or the body's bytes alone. Absent: none. */
  serverInputOverhead?(body: Record<string, unknown>): number | undefined;
  /** What the body `apply` returned may charge beside its tokens at most, in USD: a hosted tool's per-use fees, at the
   *  most uses the body allows it. Held with its tokens (ProxyRequest.feeUsd), so a cap reserves the fees before the
   *  request leaves, not only once its answer reports them. A figure that is not finite (the body allows its tool any
   *  number of uses), or a throw: the request's worst case is unknown, as an unmeasured input's is. Absent: none. */
  feeMaxUsd?(body: Record<string, unknown>): number;
  /** The output tokens the body `apply` returned asks for at most (its own limit, as `apply` shaped it). Absent or
   *  undefined: the body does not say. */
  outputAsked?(body: Record<string, unknown>): number | undefined;
  /** The provider's own count of a request's input tokens (Anthropic's free count_tokens), which the proxy asks before
   *  each of the session's answer requests (`countedInputOf`) when its upstream is exactly `origin`, the provider's own: never
   *  through a gateway or any other base, so the key and the request go nowhere the request itself would not. Its count,
   *  plus `margin`, is that request's input bound when it is below the byte bound. Absent: never counted. */
  countInput?: InputCounter;
  /** The count, at the session's upstream (its gateway), of the input of a request its client stopped that reported none
   *  and whose gateway keeps no record of it (gatewayKeepsNoStop): asked once, after the stop, to the base the request
   *  itself went to with its own credential, so the stop's input is priced at its provider's count, not its bound.
   *  Undefined, failed, or a count its provider did not make: the stop keeps its bound, and says so. Absent: never asked. */
  countStoppedInput?: StoppedInputCounter;
  /** A local count of the body `apply` returned, its margin included (`responsesLocalInputTokens`), for a request the
   *  provider did not count: no `countInput`, an upstream that is not its origin (a gateway), a side or host request, or a
   *  count that failed or said none. That request's input bound when it is below the byte bound. Undefined: the body has
   *  no local count (a model whose tokenizer the policy does not have), and keeps its byte bound. Absent: never counted. */
  countInputLocally?(body: Record<string, unknown>, sealedOf?: (content: string) => SealedAnswer | undefined, tally?: SealedTally): Promise<number | undefined> | number | undefined;
  /** The sealed reasoning one event of an answer ends, by the event's data (`responsesSealedIn`): the proxy remembers it
   *  with the answer's output tokens and tells `countInputLocally` of it (`sealedMemory`). Absent: never remembered. */
  sealedIn?(data: string): string | undefined;
  /** What the session's first request would otherwise wait on (the local count's vocabulary: o200kLoad), started when
   *  the proxy starts. Never awaited and never throws: a failure is left for that request, which meets it as before. */
  prepare?(): void;
  /** The most input tokens the body `apply` returned can be billed for, from `earlier`, the session's last request on
   *  the same model whose answer reported what its whole input billed (`messagesInputAfter`, `responsesInputAfter`): for a request the provider
   *  did not count, its input bound when it is below its other bounds. Undefined: the earlier request says nothing of this
   *  one (they differ in more than what this one adds). Absent: never used. */
  inputAfter?(earlier: BilledRequest, body: Record<string, unknown>): number | undefined;
  /** The mark kept on the record of a request with this body (`messagesInputMark`, `responsesInputMark`), and `inputAfter`
   *  by the mark and the bill of the last request an earlier process recorded: for a session's request before this process
   *  has an answer of its own to go by. A figure reached under another system prompt says so (PromptChangedBound), for its
   *  log line. Undefined, or absent: its other bounds stand. */
  inputMark?(body: Record<string, unknown>): InputMark | undefined;
  inputAfterMark?(recorded: RecordedRequest, body: Record<string, unknown>): number | PromptChangedBound | undefined;
  /** The conversation the body `apply` returned is a request of, where a client sends several on one model (agy: its turn,
   *  its title and its tool rater, each with its own system prompt and tools): the earlier billed request `inputAfter` and
   *  `cachedAfter` read is the last of the same model and conversation. Undefined, or absent: the last of the same model. */
  conversationOf?(body: Record<string, unknown>): string | undefined;
  /** The sub-agent's conversation a request of the harness's is asked in (InConversation), read from what its CLI sends
   *  with it, where no CONVERSATION_HEADER names one; undefined for the main conversation's. A throw refuses the request,
   *  as `apply`'s does: one whose conversation cannot be told is never taken for the main one's. A child's request is no
   *  answer of the turn, whatever `answers` says. */
  conversationFrom?(body: Record<string, unknown>, context: ProxyRequestContext): string | undefined;
  /** Numbers about what the body `apply` returned adds after `earlier`, where `inputAfter` set its input bound: reported
   *  beside that bound on its log line, numbers only (agy: the bytes of thought text and thought signatures it adds). */
  inputAfterParts?(earlier: BilledRequest, body: Record<string, unknown>): Readonly<Record<string, number>> | undefined;
  /** What the client's next request adds to the input of the turn's own request (`answers`) `body`, when the run's cap
   *  refuses it for room and the client asks again (ModelRequest.inputTokensAgain), in tokens: for agy, which keeps the
   *  refusal's words (capRefusalAnswer) as the model's turn, those words and the prompt its person sends again. The cap
   *  then names what sends that next request. Undefined, or absent: the refusal names what sends this one. */
  againOf?(body: Record<string, unknown>): number | undefined;
  /** Of the input of the body `apply` returned, the tokens its provider is expected to read from its cache after
   *  `earlier`, the session's last request on the same model whose answer reported its whole input and the part of it
   *  read from and written to the cache (`messagesCachedAfter`, `responsesCachedAfter`). Undefined: none expected (the
   *  body does not carry all of `earlier`, or the provider cached none of it). Absent: never used. The proxy asks it only
   *  within CACHE_WARM_MS of `earlier`'s answer, and hands its figure to the host (ProxyRequest.inputTokensCached). */
  cachedAfter?(earlier: BilledRequest, body: Record<string, unknown>): number | undefined;
  /** The same after the last request an earlier process recorded, which the body carries whole under the same prompt.
   *  Absent: what that request's answer reported read from and written to the cache. */
  cachedAfterRecord?(recorded: RecordedRequest): number | undefined;
  /** The share of a follow-up's input its provider reads from its cache, above 0 and at most 1: what a stopped request's
   *  own cost counts as cached when its conversation's last bill is recent (runner.ts). No hold reads it. Absent: none. */
  cachedAcrossTurns?: number;
  /** With `cachedAcrossTurns`: that stop counts as cached what the conversation's last answer reported read from and
   *  written to the cache, where that is more than the share. Absent: the share alone. */
  cachedAsReported?: true;
  /** The least output the body may be limited to and still answer: 1,024 tokens for the answer, plus the least thinking
   *  its provider takes when it thinks. Absent: 1,024. `seen`: what the session's model has reasoned in this run, given for
   *  a request on it (ReasoningSeen.most). */
  outputLeast?(body: Record<string, unknown>, seen?: ReasoningSeen): number;
  /** How its harness sends a turn's requests on the session's model: up to `inFlight` at once, each asked for its share of
   *  what the run has left (OutputShare), never less than `least` output tokens. A gateway that holds each request's
   *  output asked against the run's key before sending it then has room for all of them. Absent: each request asks what
   *  its body asks, cut only to what the run has left. */
  outputShare?: OutputShare;
  /** The reasoning effort the body asks its model at, as its provider names it (Responses' `reasoning.effort`,
   *  Messages' `output_config.effort`): what `outputLeast` read it at, handed to the host beside it (ProxyRequest.effort).
   *  Absent, or undefined for a body: it names none. */
  effortOf?(body: Record<string, unknown>): string | undefined;
  /** The reasoning tokens the body's request may bill that its response does not stream (a provider that streams only a
   *  summary of its reasoning, or none): its effort's or its thinking's budget, else its output limit when it reasons at
   *  an effort the body does not say. A stopped request counts them beside what streamed. Absent or 0: none. */
  reasoningHidden?(body: Record<string, unknown>): number | undefined;
  /** The most output tokens a second, reasoning included, the body's model can stream (read from each request's own
   *  model: a session's small model may be another's): a stopped request, or an answer that ended with no usage, counts
   *  of its reasoning budget that never streamed at most this many for each second it was open (sent to the provider until
   *  its client left, or its answer ended), never past the budget. Only while none of its content streamed: once some did
   *  (`contentBytesOf`), it counts that content and none of the budget. Absent, or undefined for a body: the proxy's own
   *  figure for any model (OUTPUT_TOKENS_PER_SECOND_MOST). */
  outputTokensPerSecondMost?(body: Record<string, unknown>): number | undefined;
  /** The bytes of reasoning one whole server-sent event of the response carries (a reasoning summary's or a thinking
   *  delta's text, UTF-8), 0 for any other event. A stopped request subtracts what reached its client from the budget
   *  `reasoningHidden` reads, so reasoning that streamed is not counted twice, and answer text never stands in for it. */
  reasoningBytesOf?(event: string): number;
  /** The bytes of content one whole server-sent event of the response carries: its text, reasoning and tool-call
   *  arguments, UTF-8, never the framing around them (ids, indexes, sequence numbers). A stopped request counts what of
   *  this reached its client, as pi counts the blocks it streamed. Absent: the bytes as sent. */
  contentBytesOf?(event: string): number;
  /** The estimated tokens of the content `contentBytesOf` counts in one event (`estimatedTokens` of the same text): what
   *  a stopped request's own cost counts it at (`Ended.writtenTokens`). Absent beside `contentBytesOf`: no such cost. */
  contentTokensOf?(event: string): number;
  /** The input the response reported before its end (Anthropic's message_start usage, Gemini's usageMetadata): its
   *  uncached input and its cache reads and writes, from the response's text as kept (its start and its end). A stopped
   *  request's input is priced by it (InputRead), its cache reads at the cache-read rate; none, or every count 0: its
   *  whole input bound uncached. */
  inputReadOf?(text: string): InputRead | undefined;
  /** The body `apply` returned with its output limited to `max` tokens, thinking included (what is left of a spend cap
   *  can buy): never more than it asked for, and never longer as sent, since its input bound was measured on it. A host
   *  that limits a request's output needs it: without it such a request is refused, never sent unlimited. */
  limitOutput?(body: Record<string, unknown>, max: number): Record<string, unknown>;
  /** `body` with `text` added as a note the provider reads after everything the client sent (the spend cap's wrap-up),
   *  carrying no cache marker of its own, so the prefix the client built, and cached, stays byte for byte as sent. Absent:
   *  the policy cannot place one, and a note waits for a request whose policy can. */
  addNote?(body: Record<string, unknown>, text: string): Record<string, unknown>;
  /** Fields a gateway reads off a request and does not send on to its provider, added to the body as it leaves: after its
   *  input bound, its hold and its output limit were fixed on the body without them, so they bill nothing and hold
   *  nothing here. Read from the body as it leaves (a note and an output limit in it); a key the body has is never
   *  replaced. A LiteLLM gateway's budget reservation reads a native Gemini request's prompt from `input`
   *  (gemini-proxy.ts). Absent or undefined: the body leaves as it is. */
  gatewayFields?(body: Record<string, unknown>): Record<string, unknown> | undefined;
  /** The status a request the runner refused gets: one the client does not retry. Default 400. */
  readonly refusedStatus?: number;
  /** An error answer of the provider's that no retry can mend (a subscription plan's limit reached), read from its status
   *  and its body: the words and code its client is answered with instead, at `refusedStatus`, so the client never asks
   *  again and its run ends in those words. Undefined: the provider's answer goes through as it came. `request.answering`:
   *  whether the request is the turn's answer request (`answers`) or a side call beside it. `planLimit`: it is a limit of
   *  the person's plan the request was made on, and what the provider said of it (ModelProxyOptions.planRefused). */
  finalError?(status: number, body: string, request: { answering: boolean }): { message: string; code: string; planLimit?: PlanLimit } | undefined;
  /** The event a successful answer's client is sent in place of the provider's own error in it, where the host has words
   *  for that error (ModelProxyOptions.planRefused): one that ends its turn in `message`, and that it never asks again
   *  on. Absent: such an event reaches the client as it came. */
  finalEvent?(final: { message: string; code: string }): string;
  /** A successful answer the person's plan did not pay for (the provider went on past the plan's limit on the person's own
   *  money), read from one event's data, or from a whole JSON answer: the turn ends on it as on the plan's limit
   *  (`finalError`), before its client has that event. The answer is booked as any other. Asked only where the host has
   *  words for it (ModelProxyOptions.planRefused) and the policy an event to end on (`finalEvent`), of every event: cheap
   *  for one that says nothing of it. */
  pastPlan?(data: string): { message: string; code: string; planLimit: PlanLimit } | undefined;
  /** The words a request's client is told, at `refusedStatus`, in place of a failed answer (the provider's error status,
   *  with its error's type on a 400 that gave one; 502 where it gave none, or one that broke off), for a client that would
   *  ask that request again and again where it can go on without it. Only the client's answer: the log and the booking read
   *  the provider's own. Never asked of an answer that ends the run (`finalError`) or refuses the key. A request it has
   *  words for at 502 is sent no head before its answer's first piece, unless the answer is an event stream: that one's
   *  head goes at once (its keepalive may write first), so its breaking off goes through. Undefined: the failure goes
   *  through as it came. */
  failedAnswer?(status: number, body: Record<string, unknown>, errorType?: string): string | undefined;
  /** The turn's own request (`answers`) the runner refused for the run's spend cap, answered to its client as this, at
   *  200, in place of the refusal at `refusedStatus`: for a client that shows a provider's error only inside its own frame
   *  (agy: "Error 400, Message: …, Status: …, Details: []") and an answer's text as it is. `refusal`: the cap's words, and
   *  its figures when a raise sends the request; `request.path`: the path its client called. Nothing is sent or booked.
   *  Undefined: refused at `refusedStatus`, as any refusal. */
  capRefusalAnswer?(refusal: CapRefusalSaid, request: { path: string }): { contentType: string; body: string } | undefined;
  /** The provider's answer to the turn's own request (`answers`) that the run's cap sent with less output than it asked
   *  (ModelTicket.capCut), as its client gets it: for a client that discards an answer cut at its limit and asks again
   *  (agy), one that ends it in the cut's words. Its usage must be the provider's, as it came: the answer is booked from
   *  what this returns. `cut.again`: what its figure grows by when the step is asked again with more input (CapCutAgain:
   *  agy keeps the cut answer whole in its history, and its person sends the prompt again), for a policy whose words name
   *  the cap that sends that (capCutAgain); `request.body`: the body its client sent; `request.cutSaid`: told the cut's
   *  figures, in numbers, as the answer is ended in its words (the run's log line, CapCutSaid). Absent: the answer goes as
   *  it came. */
  capCutAnswer?(response: Response, cut: CapCut & { again?: CapCutAgain }, request: { path: string; body?: Record<string, unknown>; cutSaid?: (said: CapCutSaid) => void }): Response;
}

/** A cut answer's figures as its policy ended it in the cut's words (ProviderPolicy.capCutAnswer): the output it
 *  reported at the cut, when it did, and the limit and amounts named. */
export interface CapCutSaid {
  readonly limit?: "turn";
  readonly outputTokens?: number;
  readonly capUsd: number;
  readonly raiseToUsd: number;
}

/** A cap's refusal as the proxy read it from the admission's error (ProviderPolicy.capRefusalAnswer). */
export interface CapRefusalSaid {
  /** The sentence uses host dollars. Do not quote the server minimum beside it. */
  readonly hostAmounts?: true;
  /** The cap's words, its code first ("spend_cap_reached (out of budget): Not sent: …"). */
  readonly message: string;
  /** What the run had spent, what the request needs at the least, and the least cap that sends it: present only when all
   *  three are figures, as on a refusal a raise sends. */
  readonly figures?: { readonly spentUsd: number; readonly needsUsd: number; readonly leastCapUsd: number };
}

/** The figures of a cap's refusal, read from its error's `figures` (CapRefused's, or the runner's Refusal's): only when
 *  each is a finite figure. */
const capFiguresOf = (error: unknown): CapRefusalSaid["figures"] => {
  const figures = (error as { figures?: unknown } | undefined)?.figures as { spentUsd?: unknown; needsUsd?: unknown; leastCapUsd?: unknown } | undefined;
  const figure = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
  return figures && figure(figures.spentUsd) && figure(figures.needsUsd) && figure(figures.leastCapUsd) ? { spentUsd: figures.spentUsd, needsUsd: figures.needsUsd, leastCapUsd: figures.leastCapUsd } : undefined;
};

export interface ModelUsageReport extends ProxyUsage {
  /** The provider's (or its gateway's) own figure when the response gave one (`reportedCostOf`); else the price table's,
   *  `estimated`; null when neither is known. */
  usd: number | null;
  estimated?: boolean;
  /** Beside a reported figure, what the price table makes of the same usage: kept to audit the table. */
  tableUsd?: number | null;
  /** The ids the response's headers gave it (`providerIdsOf`), when they came. */
  providerIds?: Record<string, string>;
  /** The host of the deployment its gateway says served it (`servedHostOf`), when the response named one. */
  servedHost?: string;
  /** The hashes of the sealed reasoning items the answer made (`sealedMemory`), when it ended and said its usage. */
  sealed?: readonly string[];
  /** A response its client left before its end (a stop), with what of it the client was sent: the content of its events
   *  (text, reasoning, tool arguments, UTF-8 bytes) where the policy reads it (`contentBytesOf`), else the bytes as sent.
   *  Not set for one the provider ended early (an error part way), nor for one the client read whole. */
  stoppedAfterBytes?: number;
  /** A stopped response's reasoning budget, as the policy reads it from the body (`reasoningHidden`): reasoning that
   *  streams only as a summary, or not at all. Set only with `stoppedAfterBytes`, and only when above 0. */
  stoppedHiddenTokens?: number;
  /** The bytes of reasoning the client was sent of a stopped response (its summary or thinking deltas, by the policy's
   *  `reasoningBytesOf`), set with `stoppedHiddenTokens`. The host counts the budget less these, max(0, budget - these),
   *  beside `stoppedAfterBytes`. */
  stoppedReasoningBytes?: number;
  /** A stopped response's id at OpenRouter (`openRouterGenerationOf`, read from the start of its body, which the proxy
   *  keeps to read its usage), on an origin whose answers state their cost (`statesUsageCost`): the host may ask
   *  OpenRouter what the stopped request cost by it. Set only with `stoppedAfterBytes`. */
  stoppedGeneration?: string;
}

/** The longest a response's text may run with no event boundary before the reasoning count lets it go (a body that is
 *  not a stream of events, read whole as one). */
const EVENT_MAX_CHARS = 1 << 22;

/** What of a response reached its client, event by event: each whole server-sent event (up to a blank line) read by
 *  each of `readers`, its bytes added to that reader's sum; a reader the policy does not have counts none. */
/** What a secret this proxy sent reads as in a provider's error the harness gets. */
export const REDACTED = "[redacted]";

/** The forms a provider may echo `secrets` in: as sent, JSON-escaped, with "/" escaped as "\/" (some JSON encoders do), and
 *  both at once, the longest first, so a form that holds a shorter one is cut whole. */
export function echoForms(secrets: readonly string[]): string[] {
  const slashed = (text: string) => text.replaceAll("/", "\\/");
  const forms = secrets.filter((secret) => secret.length > 0).flatMap((secret) => {
    const escaped = JSON.stringify(secret).slice(1, -1);
    return [secret, escaped, slashed(secret), slashed(escaped)];
  });
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
}

/** The most of an error the cut holds back while the host's redactor may still be reading a value it knows across the
 *  pieces: no secret it holds is longer. */
export const REDACT_WINDOW = 4096;
/** The most of an event the relay holds while it cannot yet tell whether the event is an error's: past it, the event is
 *  told from what came of it, and nothing of it is held whole. */
export const EVENT_HOLD = 64 * 1024;
/** The names, and data types, an error event has: Messages' and Responses' `error`, Responses' `response.failed`. */
const ERROR_TYPES: ReadonlySet<string> = new Set(["error", "response.failed"]);
/** A data line's JSON whose type comes first, as most providers write it: its type, readable before the line ends. */
const TYPE_FIRST = /^\s*\{\s*"type"\s*:\s*"([^"]*)"/;
/** Whether a UTF-16 code unit is the second half of a character written as two. */
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;
/** The shortest form a healthy event is cut of: a shorter one (a test's one-letter credential) matches its text by chance,
 *  and cutting it there breaks the answer. An error is cut of every form. */
const MIN_ECHO = 8;
/** What may stand beside a short value inside a token of its own: past one of these, it is part of a longer word. */
const WORD_CHAR = /[A-Za-z0-9_-]/;
/** A line's end in an event stream: LF, CRLF or a bare CR, as the format has them. */
const LINE_END = /\r\n|\r|\n/;
/** The next line end of a piece, searched from `lastIndex`. */
const LINE_BREAK = /\r\n|\r|\n/g;

/** Match a JSON account field, including an unfinished string or number. A line end never belongs to a string. */
const ACCOUNT_FIELD = /("(?:user_id|user|account_id|org_id|organization_id|organization|project_id|api_key_id)"\s*:\s*)(?:"(?:[^"\\\r\n]|\\[^\r\n])*(?:(")|(\\?)(?=[\r\n]|$))|([-\d][\d.eE+-]*))/g;

/** A key can straddle pieces. Keep its possible start for the next match, without delaying the key itself.
 *  Once a value starts, send the mark once and consume its continuation with the same pattern. Only the
 *  opening token and a pending escape are needed, even for a value longer than REDACT_WINDOW. */
function cutAccounts(event: boolean) {
  let prefix = "";
  let open = false;
  const escapedAt = (text: string, at: number): boolean => {
    let start = at;
    while (text[start - 1] === "\\") start--;
    return (at - start) % 2 === 1;
  };
  const fields = (piece: string): string => {
    const text = prefix + piece;
    const skip = open ? 0 : prefix.length;
    const continuing = open;
    open = false;
    const out = text.replace(ACCOUNT_FIELD, (match, key, closed, escape, number, at) => {
      if (escapedAt(text, at)) return match;
      if (!closed && at + match.length === text.length) {
        open = true;
        prefix = key.replace(/\s/g, "") + (number ? "0" : '"' + escape);
      }
      return continuing && at === 0 ? "" : key + JSON.stringify(REDACTED);
    });
    if (!open) {
      // Keep only the parity of the backslashes before a possible key or a quote in the next piece.
      const key = /"[a-z_]{0,15}(?:"\s*(?::\s*)?)?$/.exec(out);
      const slash = escapedAt(out, key?.index ?? out.length) ? "\\" : "";
      prefix = slash + (key?.[0].replace(/\s/g, "") ?? "");
    }
    return out.slice(skip);
  };
  if (!event) return fields;

  // Only data lines carry JSON. Keep their field name across chunks and pass every line end intact.
  let head = "";
  return (piece: string) => piece.replace(/[^\r\n]+|[\r\n]+/g, (part) => {
    if (LINE_END.test(part)) {
      head = "";
      if (open || prefix === "\\") prefix = "";
      open = false;
      return part;
    }
    const name = part.slice(0, 5 - head.length);
    head += name;
    return head === "data:" ? name + fields(part.slice(name.length)) : part;
  });
}

/**
 * What the harness gets of a provider's answer: as it came, but for the provider's own words in an error, where a secret
 * this proxy sent (`forms`, echoForms) and account fields are cut out and then the host's `redact` runs.
 *   - `error` (an answer with an error status): cut as it comes. What goes out is what can no longer change: the end that
 *     could still begin a form is held, and, with a host redactor, the last REDACT_WINDOW characters too, so a value it
 *     knows is never split between two of its readings. An error body the provider never finishes still reaches the
 *     client as it comes, past what is held. The body's end is cut, and a start of a form it ends on is cut too.
 *   - `events` (a successful streamed answer): each event is told from its fields, whatever their order: an `event:` name
 *     of an error, or its data's JSON (a type of `error` or `response.failed`, or an `error`), an `id:`, `retry:` or
 *     comment line read past; a healthy name exempts nothing, its data is still read. An error event is cut as an error
 *     answer is, as it comes; every other event has the credential's forms of MIN_ECHO characters or more cut and passes
 *     otherwise byte for byte, only
 *     the start of a form held back (never past a line end). An event is held only until it can be told (an error's
 *     name, or its data line whole), and at most EVENT_HOLD of it: past that it is told from what came (a data line whose
 *     type comes first), and one that still cannot be is cut as an error's. Nothing a healthy event sent is kept.
 *   - `as-is`: every piece as it came.
 * `tokens` (the forms of values too short to tell from text by chance) are cut in an error alone, and only as a whole
 * token: in an error body anywhere, in an error event only inside a data line's value, never a field's name.
 * A `redact` that throws leaves the cut, and is said.
 */
export function errorCut(mode: "error" | "events" | "as-is", forms: readonly string[], redact: ((text: string) => string) | undefined, say: (message: string) => void, tokens: readonly string[] = []): { push(text: string): string; end(): string } {
  /** `text` with every one of `of` cut out. */
  const cutOf = (of: readonly string[], text: string): string => of.reduce((out, form) => out.split(form).join(REDACTED), text);
  /** `text` with each of `tokens` (short values' forms, longest first) cut where it stands as a whole token: no letter,
   *  digit, "_" or "-" beside it, and, in an event stream, inside a data line's value, never a field's name or another
   *  line. `before` is the character just before `text`, `lineHead` the start of its line that came before it; a token
   *  the text ends on is cut only when `final` (more may follow it), and is otherwise left for the caller to hold. */
  const cutTokens = (text: string, before: string, lineHead: string, final: boolean): string => {
    if (!tokens.some((token) => text.includes(token))) return text;
    let out = "";
    for (let i = 0; i < text.length; ) {
      const hit = tokens.find((token) => {
        if (!text.startsWith(token, i)) return false;
        const end = i + token.length;
        if (end === text.length && !final) return false;
        if (WORD_CHAR.test(i > 0 ? text[i - 1]! : before) || WORD_CHAR.test(text[end] ?? "")) return false;
        if (mode !== "events") return true;
        const lineAt = Math.max(text.lastIndexOf("\n", i - 1), text.lastIndexOf("\r", i - 1));
        return (i > 0 && lineAt >= 0 ? text.slice(lineAt + 1, i) : lineHead + text.slice(0, i)).startsWith("data:");
      });
      if (hit) {
        out += REDACTED;
        i += hit.length;
      } else {
        out += text[i];
        i += 1;
      }
    }
    return out;
  };
  const cut = (text: string): string => cutOf(forms, text);
  /** The forms a healthy event is cut of: those long enough not to match its text by chance. */
  const healthyForms = forms.filter((form) => form.length >= MIN_ECHO);
  const redacted = (text: string): string => {
    if (!text || !redact) return text;
    try {
      return redact(text);
    } catch (error) {
      say(`the host's redactor threw (${String((error as Error)?.message ?? error).slice(0, 200)}): the error is sent with the proxy's own cut only`);
      return text;
    }
  };
  if (mode === "as-is") return { push: (text) => text, end: () => "" };
  /** The length of the longest end of `text` that is a proper start of one of `of` (default every form). */
  const startOfForm = (text: string, of: readonly string[] = forms): number => {
    let longest = 0;
    for (const form of of) for (let n = Math.min(form.length - 1, text.length); n > longest; n--) if (text.endsWith(form.slice(0, n))) longest = n;
    return longest;
  };
  /** An error's text cut as it comes: all that came, cut and redacted again each time (both leave cut text as it is), less
   *  the end that could still change: the start of a form, and with a host redactor the last REDACT_WINDOW characters.
   *  `host` false: a healthy event's, cut of healthyForms alone, holding back only the start of one. */
  const cutter = (host = true) => {
    const fields = host ? cutAccounts(mode === "events") : undefined;
    let json = mode === "events" ? true : undefined;
    const of = host ? forms : healthyForms;
    const startOf = (text: string) => startOfForm(text, of);
    /** The longest end of `text` that is a short value's token, or the start of one, not yet told whole (host only). */
    const tokenEnd = (text: string): number => {
      if (!host) return 0;
      let longest = 0;
      for (const token of tokens) for (let n = Math.min(token.length, text.length); n > longest; n--) if (text.endsWith(token.slice(0, n))) longest = n;
      return longest;
    };
    let held = "";
    // What came out before `held`: its last character, and the start of the line it ends on (a data line's "data:").
    let before = "";
    let lineHead = "";
    const sent = (out: string): string => {
      if (!out) return out;
      before = out.at(-1)!;
      const lineAt = Math.max(out.lastIndexOf("\n"), out.lastIndexOf("\r"));
      lineHead = (lineAt >= 0 ? out.slice(lineAt + 1) : lineHead + out).slice(0, 8);
      return out;
    };
    return {
      push(text: string): string {
        if (fields) {
          if (json === undefined && text.trimStart()) json = /^\s*(?:\{|\[)/.test(text);
          if (json) text = fields(text);
        }
        const all = host ? redacted(cutTokens(cut(held + text), before, lineHead, false)) : cutOf(of, held + text);
        let at = all.length - Math.min(all.length, Math.max(startOf(all), tokenEnd(all), host && redact ? REDACT_WINDOW : 0));
        // Never between the two UTF-16 halves of a character: each half written alone is two U+FFFD to the client.
        if (at > 0 && at < all.length && isLowSurrogate(all.charCodeAt(at))) at -= 1;
        held = all.slice(at);
        return sent(all.slice(0, at));
      },
      end(): string {
        const rest = host ? cutTokens(held, before, lineHead, true) : held;
        held = "";
        // Text that ends on the start of a form ends on part of a secret: cut too.
        const part = startOf(rest);
        return part ? `${rest.slice(0, rest.length - part)}${REDACTED}` : rest;
      },
    };
  };
  if (mode === "error") return cutter();

  /** An event's field lines, `id:`, `retry:`, comments and unknown fields read past: its name, and its data's lines. */
  const fieldsOf = (lines: readonly string[]): { name?: string; data: string[] } => {
    const out: { name?: string; data: string[] } = { data: [] };
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      const at = line.indexOf(":");
      const field = at === -1 ? line : line.slice(0, at);
      const value = at === -1 ? "" : line.slice(at + 1).replace(/^ /, "");
      if (field === "event") out.name = value.trim();
      else if (field === "data") out.data.push(value);
    }
    return out;
  };
  /** Whether a data payload is an error's: its JSON's type is one, or it carries an `error`. Undefined when it does not
   *  read as JSON (yet). */
  const dataSays = (data: string): "error" | "raw" | undefined => {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      return undefined;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) return "raw";
    const json = value as Record<string, unknown>;
    return (typeof json.type === "string" && ERROR_TYPES.has(json.type)) || (json.error !== undefined && json.error !== null) ? "error" : "raw";
  };
  /** What an event not yet whole is, from its whole lines (`whole`) and the line still coming (`part`), if it can be told:
   *  an error's name, else its first data line once that reads (a healthy name exempts nothing: its data may still be an
   *  error's); past EVENT_HOLD, from a data line whose type comes first, else an error's (a data line that cannot be told
   *  is cut) or a healthy event's (no data yet). */
  const verdict = (whole: readonly string[], part: string, held: number): "error" | "raw" | undefined => {
    const fields = fieldsOf(whole);
    if (fields.name !== undefined && ERROR_TYPES.has(fields.name)) return "error";
    for (const data of fields.data) {
      const said = dataSays(data);
      if (said) return said;
    }
    if (held <= EVENT_HOLD) return undefined;
    const coming = part;
    if (coming.startsWith("data:")) {
      const type = TYPE_FIRST.exec(coming.slice(5))?.[1];
      return type === undefined ? "error" : ERROR_TYPES.has(type) ? "error" : "raw";
    }
    return fields.data.length ? "error" : "raw";
  };
  /** A whole event that was never told: an error's when its name or its data says so, or it holds a form long enough to
   *  be told from its text. */
  const wholeIsError = (event: string): boolean => {
    const fields = fieldsOf(event.split(LINE_END));
    if (fields.name !== undefined && ERROR_TYPES.has(fields.name)) return true;
    if (fields.data.length && dataSays(fields.data.join("\n")) === "error") return true;
    return healthyForms.some((form) => event.includes(form));
  };

  /** The event's state: `hold` until it can be told (its text so far in `held`, at most EVENT_HOLD and a piece), then
   *  `raw` (passed as it comes with the credential's forms cut, only the start of a form held back) or `error` (cut as it
   *  comes, the host's redactor too). `lineChars`: the characters of the line coming, for telling a blank line, which ends
   *  the event; nothing a raw event sent is kept. */
  let state: "hold" | "raw" | "error" = "hold";
  let held = "";
  let lineChars = 0;
  let eventCutter: ReturnType<typeof cutter> | undefined;
  const decide = (to: "error" | "raw"): string => {
    const text = held;
    held = "";
    state = to;
    eventCutter = cutter(to === "error");
    return eventCutter.push(text);
  };
  const eventEnds = (): string => {
    const out = state === "hold" ? (wholeIsError(held) ? redacted(cutTokens(cut(cutAccounts(true)(held)), "", "", true)) : cutOf(healthyForms, held)) : eventCutter!.end();
    state = "hold";
    held = "";
    eventCutter = undefined;
    return out;
  };
  /** Whether the last piece ended on a CR: its line ended there, and a LF that begins the next piece is that CR's (a CRLF
   *  split between pieces), not a line of its own. */
  let afterCr = false;
  const feed = (piece: string): string => {
    if (state !== "hold") return eventCutter!.push(piece);
    held += piece;
    return "";
  };
  return {
    push(text) {
      let out = "";
      let at = 0;
      if (afterCr && text.startsWith("\n")) {
        // The rest of a line end that came already: a blank line's goes out with the event it ended; any other's is the
        // event's, as it is now.
        out += state === "hold" && !held ? "\n" : feed("\n");
        at = 1;
      }
      afterCr = false;
      while (at < text.length) {
        // A line ends at LF, CRLF or a bare CR, as the format has them; a CR that ends the piece ends its line now.
        LINE_BREAK.lastIndex = at;
        const found = LINE_BREAK.exec(text);
        let end = -1;
        let content = text.length - at;
        if (found) {
          content = found.index - at;
          end = found.index + found[0].length;
          if (found[0] === "\r" && end === text.length) afterCr = true;
        }
        const piece = end === -1 ? text.slice(at) : text.slice(at, end);
        at += piece.length;
        lineChars += content;
        out += feed(piece);
        if (end !== -1) {
          const blank = lineChars === 0;
          lineChars = 0;
          if (blank) {
            out += eventEnds();
            continue;
          }
        }
        if (state === "hold" && (end !== -1 || held.length > EVENT_HOLD)) {
          const lines = held.split(LINE_END);
          const part = lines.pop() ?? "";
          const told = verdict(lines, part, held.length);
          if (told) out += decide(told);
        }
      }
      return out;
    },
    end() {
      return eventEnds();
    },
  };
}

/** A whole server-sent event, as the format reads one
 *  (https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation): `text`, its lines as they
 *  came joined with a line feed (whatever ended them), and `data`, its `data:` lines' values (the one space after the
 *  colon dropped), which the format joins with a line feed. An event longer than its reader's limit has no text and no
 *  data: it is read past whole, never in part. */
export interface StreamEvent {
  text?: string;
  data: string[];
}

/** Reads a stream's whole events from its pieces as they come: lines end in LF, CRLF or a bare CR (a CRLF split between
 *  two pieces is one line end), and a blank line ends an event, never a line alone, so an event whose data spans several
 *  lines, or several pieces part way through a line, is read once it is whole. `max`: the most of an event kept. */
export function eventReader(max: number): { push(text: string): StreamEvent[] } {
  const breaks = /\r\n|\r|\n/g;
  /** The event's whole lines, and their length with their line ends (past `max`: Infinity, and its lines dropped). */
  let lines: string[] = [];
  let size = 0;
  /** The line coming: what of it is kept, and its length, which tells a blank line. */
  let line = "";
  let lineChars = 0;
  /** That the last piece ended on a CR: a LF the next one begins with is that CR's line end, not a line of its own. */
  let afterCr = false;
  const ended = (): StreamEvent | undefined => {
    const blank = lineChars === 0;
    if (!blank && size !== Infinity) {
      lines.push(line);
      size += line.length + 1;
    }
    line = "";
    lineChars = 0;
    if (!blank) return undefined;
    const event = size === Infinity ? { data: [] } : lines.length ? { text: lines.join("\n"), data: lines.filter((each) => each.startsWith("data:")).map((each) => each.slice(5).replace(/^ /, "")) } : undefined;
    lines = [];
    size = 0;
    return event;
  };
  return {
    push(text) {
      const out: StreamEvent[] = [];
      let at = afterCr && text.startsWith("\n") ? 1 : 0;
      afterCr = false;
      while (at < text.length) {
        breaks.lastIndex = at;
        const found = breaks.exec(text);
        const end = found ? found.index : text.length;
        lineChars += end - at;
        if (size !== Infinity) {
          line += text.slice(at, end);
          if (size + line.length > max) {
            size = Infinity;
            lines = [];
            line = "";
          }
        }
        if (!found) break;
        at = end + found[0].length;
        if (found[0] === "\r" && at === text.length) afterCr = true;
        const event = ended();
        if (event) out.push(event);
      }
      return out;
    },
  };
}

/** The text of an event stream with each event's data passed through `change` (ProviderPolicy.rewrite), whole events at a
 *  time: an event still coming is held until its blank line, or until `end`, which ends it. From an event that cannot be
 *  read (past EVENT_MAX_CHARS, or one `change` throws on) nothing more is passed, so its client has an answer cut short and
 *  never the event; `unread` is told. */
function eventRewriter(change: (data: string) => string | undefined, unread: (error: unknown) => void): { push(text: string): string; end(): string } {
  const events = eventReader(EVENT_MAX_CHARS);
  let over = false;
  const push = (text: string): string => {
    if (over) return "";
    let out = "";
    try {
      for (const event of events.push(text)) {
        if (event.text === undefined) throw new Error("an event was too long to read");
        const changed = event.data.length ? change(event.data.join("\n")) : undefined;
        out += changed === undefined ? `${event.text}\n\n` : `${[...event.text.split("\n").filter((line) => !line.startsWith("data:")), `data: ${changed}`].join("\n")}\n\n`;
      }
    } catch (error) {
      over = true;
      unread(error);
    }
    return out;
  };
  return { push, end: () => push("\n\n") };
}

function eventCounter<K extends string>(readers: Record<K, ((event: string) => number) | undefined>): { push(text: string): void; bytes(of: K): number } {
  const keys = (Object.keys(readers) as K[]).filter((key) => readers[key] !== undefined);
  const sums = Object.fromEntries(keys.map((key) => [key, 0])) as Record<K, number>;
  const events = eventReader(EVENT_MAX_CHARS);
  return {
    push(text) {
      if (!keys.length) return;
      for (const event of events.push(text)) {
        if (event.text === undefined) continue;
        for (const key of keys) {
          try {
            const n = readers[key]!(event.text);
            if (typeof n === "number" && Number.isFinite(n) && n > 0) sums[key] += n;
          } catch {
            // An event the policy cannot read carries nothing it counts.
          }
        }
      }
    },
    bytes: (of) => sums[of] ?? 0,
  };
}

/** A paid request as the host is asked about it, before it leaves. */
export interface ProxyRequest {
  model: string;
  /** The most input tokens it can be billed for (see `inputTokensMaxOf`), undefined when that could not be measured. */
  inputTokensMax?: number;
  /** Its bounds by itself, never lowered by an earlier answer of the session (ModelRequest.alone). */
  alone?: RequestAlone;
  /** Of `inputTokensMax`, the tokens its provider is expected to read from its cache (the policy's `cachedAfter`), never
   *  more than it: an expectation, never a bound. Absent: none expected. */
  inputTokensCached?: number;
  /** The same by the session's records, on a proxy with no answer of its own yet (ModelRequest.cachedByRecord). */
  cachedByRecord?: RecordedCache;
  /** Its size as it left (InputSize), for a stop's own cost, and the same without the host's note; absent: unknown. */
  inputSize?: InputSize;
  inputSizeWithoutNote?: InputSize;
  /** What tells a later request that carries this one's input whole (ProviderPolicy.inputMark). */
  inputMark?: InputMark;
  /** The conversation the policy tells it apart by (`conversationOf`), beside the client's own label. */
  thread?: string;
  /** The policy's `cachedAcrossTurns`. */
  cachedAcrossTurns?: number;
  /** The policy's `cachedAsReported`. */
  cachedAsReported?: true;
  /** When that cache is no longer expected warm, in ms since the epoch: CACHE_WARM_MS after the earlier answer was read,
   *  told on the wall clock (Date.now) so a host that admits the request later reads it against its own. */
  inputTokensCachedUntil?: number;
  /** The most output tokens it asks for (the policy's `outputAsked`), when the body says. */
  outputTokensAsked?: number;
  /** The least output it may be limited to and still answer (the policy's `outputLeast`). */
  outputTokensLeast?: number;
  /** Its harness's output share (the policy's `outputShare`), on a request on the session's own model. */
  outputShare?: OutputShare;
  /** The reasoning effort its body names (the policy's `effortOf`), when it names one. */
  effort?: string;
  /** What it may charge beside its tokens at most (the policy's `feeMaxUsd`), in USD: held with them. */
  feeUsd?: number;
  /** A side call, never its turn's own: on another model than the session's (a client's small-model call: a title, a
   *  summary), or the host's own request beside the harness's (`host`). */
  side?: true;
  /** On the session's model but no answer of the turn (the policy's `answers` reads it so: a title, a summary, a child's
   *  request). Still the turn's to book, but no answer the host keeps its wrap-up's reserve back for. */
  unanswered?: true;
  /** It carries the host's note (`ModelProxyHooks.note`), placed in its body: the host's to record once it is answered. */
  noted?: true;
  /** The label of the side key it came under (ModelProxy.sideKey): the host's own request, beside the harness's. */
  host?: string;
  /** The conversation its client says it is asked in (CONVERSATION_HEADER), when it names one: its client's own label. */
  conversation?: string;
  /** Aborted when its client goes before it is admitted (ModelRequest.signal): a wait for room ends then. */
  signal?: AbortSignal;
}

/** Whether a gateway's 4xx error body says the key's budget is spent: its error's `type` is `budget_exceeded`, or LiteLLM's
 *  `litellm_error_type` beside another type says so (a 422 `invalid_request_error`). Read from those fields alone. */
export function gatewayBudgetSpent(status: number, body: string): boolean {
  if (status < 400 || status >= 500) return false;
  try {
    const error = (JSON.parse(body) as { error?: { type?: unknown; litellm_error_type?: unknown } } | null)?.error;
    return error?.type === "budget_exceeded" || error?.litellm_error_type === "budget_exceeded";
  } catch {
    return false;
  }
}

/** Whether a gateway's words, at `status`, refuse the key for a block on it or its team. */
const keyBlocked = (status: number, words: string): boolean => status !== 429 && /^(?:authentication error, )?(?:team=\S+|key) is blocked\b/i.test(words);

/** The gateway's own words when its error answer refuses the request's key for a spent budget or a block (LiteLLM's shapes),
 *  before any provider was called; undefined for every other answer: an upstream provider's refusal (LiteLLM passes one on
 *  under its own exception's name), a rate limit, a revoked key. */
export function gatewayKeyRefusalOf(status: number, body: string): string | undefined {
  if (status < 400 || status >= 500) return undefined;
  const { words, type } = providerErrorOf(body);
  if (words.startsWith("litellm.")) return undefined;
  // Its words are read from their start only: an answer that merely mentions a budget or a block is someone else's.
  const spent = type === "budget_exceeded" || gatewayBudgetSpent(status, body) || /^(?:authentication error, )?budget has been exceeded/i.test(words);
  return spent || keyBlocked(status, words) ? words || "Budget has been exceeded" : undefined;
}

export interface ModelProxyHooks {
  /** Given by a host whose run waits, rather than ends, when the gateway refuses the run's own key (gatewayKeyRefusalOf):
   *  told the gateway's words, the key cut from them. The refusal is then final: its client is answered those words and
   *  never asks again. Only the turn's own requests tell it, never a side call's; told nothing (undefined) when an answer to
   *  one of them completes without an error, as a refusal before that answer no longer stands. On every host a refusal
   *  while other requests of the run are open waits for them and is asked once more first, and one the
   *  words and the run's spend (spentUsd) allow is asked again a few times (ask-again.ts mayAskLater); a block is neither. */
  keySpent?(said?: string): void;
  /** What the run's answered requests have cost (ModelPort.spentUsd); null when one's price is unknown. Read when the
   *  gateway refuses the key (above). Absent: as unknown. */
  spentUsd?(): number | null;
  /** Before a paid request leaves; a throw refuses it. What it returns (a ticket) is handed back to this request's
   *  `afterRequest`, since requests may be in flight together. A ticket's `outputTokensMax` limits the request's output
   *  (thinking included) to that many tokens, written into its body by the policy's `limitOutput` before it is sent. */
  beforeRequest(request: ProxyRequest): Promise<unknown>;
  /** When a request's response has completed, with its usage, the ticket its `beforeRequest` returned, and how it ended
   *  (booking.ts), which the runner books it by: one rule for every path. */
  afterRequest(usage: ModelUsageReport, ticket?: unknown, ended?: Ended): Promise<void>;
  /** As an admitted request leaves (ModelPort.leaves). */
  leaves?(ticket?: unknown): void;
  /** When a paid request's response headers arrive, before its body: the ids they give it (`providerIdsOf`), so a
   *  request a crash cuts off after this point is known to have reached the provider, under those ids. */
  responded?(ids: Record<string, string>, ticket?: unknown): Promise<void>;
  /** Once per paid request of the harness's own (never the host's side request), as its successful stream first shows
   *  the model's output (outputBeganIn), read of each whole event (eventReader), before the client has the piece that
   *  ends it: a timing mark, never awaited; a throw is dropped. */
  began?(ticket?: unknown): void;
  /** A note the host has for the session's next main-model request (the spend cap's wrap-up), taken by this call: the
   *  proxy asks only for a paid request on the session's model whose policy can place one (`addNote`), with that request
   *  as its client sent it (NoteRequest: its input bound and output asks, measured before the note is placed). */
  note?(model: string, request?: NoteRequest): string | undefined;
  /** The most output a recorded answer of the session's own was billed (ModelPort.outputMost), read for a request on
   *  the session's model. */
  outputMost?(model: string, of: { conversation?: string; thread?: string }): number | undefined;
  /** The session's last answered request on this model as its records say it (ModelPort.lastAnswered). */
  lastAnswered?(model: string, of: { conversation?: string; thread?: string }): RecordedRequest | undefined;
  /** The sealed reasoning of the session's recorded answers (ModelPort.sealedAnswers), read once, before the first request they count for. */
  sealedAnswers?(): Iterable<RecordedSealed>;
  /** The note `note` gave back (ModelPort.noteReturned): the request that took it left before `beforeRequest`. */
  noteReturned?(note: string): void;
  /** Whether the host judges this session's requests against a spend cap, asked once per paid request. False: the proxy
   *  measures nothing of the request (no input bound, no provider or local token count, no comparison with the session's
   *  last billed request; a host's note still goes, unmeasured) and keeps no earlier body; `beforeRequest` is asked with no
   *  `inputTokensMax`.
   *  A run without a cap holds nothing, so those figures would only cost the runner CPU that grows with the transcript.
   *  Absent: measured, as before. */
  measures?(): boolean;
  /** The host's cut of what a request carries (ModelPort.cutRequest): every string of the body its policy shaped (each
   *  value, each object's name, and a number's digits) passes through it before anything reads the body (cutBody), so
   *  the provider is sent, and the request is measured, counted and booked on, the cut body alone. A cut that throws
   *  refuses the request unsent: a body is never sent uncut. Absent: the body goes as its policy shaped it. */
  cutRequest?(text: string): string;
}

/** The text block an image whose data holds a value the cut changes is sent as, in its place; a document's, a file's
 *  and an audio clip's, each named for what it was; and the one a turn whose every block was dropped keeps (blockOf). */
export const IMAGE_REMOVED = "[an image was removed here: it held a secret the runner holds]";
export const DOCUMENT_REMOVED = "[a document was removed here: it held a secret the runner holds]";
export const FILE_REMOVED = "[a file was removed here: it held a secret the runner holds]";
export const AUDIO_REMOVED = "[an audio clip was removed here: it held a secret the runner holds]";
export const THINKING_REMOVED = "[a thinking block was removed here: it held a secret the runner holds]";

/** What cutBody sends for a content block it reads whole (`block` as it came, `walked` each of its strings cut), or
 *  undefined for any other object, which is sent as walked:
 *  - an image, a document, a file or an audio clip whose base64 the cut changes (Messages' `source.data`; Responses'
 *    `input_image` data URL and `input_file` `file_data`; Chat Completions' `image_url.url`, `file.file_data` and
 *    `input_audio.data`): a text block in its place, named for what it was, since "[redacted]" inside base64 is no
 *    image or file and its conversation fails at every later turn;
 *  - a thinking block (Messages' `thinking` with its `signature`) whose text or signature the cut changes, a
 *    `redacted_thinking` block whose data it changes, or a reasoning item (Responses' `reasoning`) whose summary,
 *    content or encrypted content it changes: DROPPED whole, since none may change under the signature it was signed
 *    with. A turn left with no block keeps THINKING_REMOVED (cutBody), as no API takes an empty content array.
 *  A block whose data or text the cut keeps is sent as it came. */
function blockOf(block: Record<string, unknown>, walked: Record<string, unknown>): unknown {
  const changed = (path: string[]): boolean => {
    let a: unknown = block;
    let b: unknown = walked;
    for (const key of path) {
      a = (a as Record<string, unknown> | undefined)?.[key];
      b = (b as Record<string, unknown> | undefined)?.[key];
    }
    return typeof a === "string" && a !== b;
  };
  switch (block.type) {
    case "image":
      return changed(["source", "data"]) ? { type: "text", text: IMAGE_REMOVED } : undefined;
    case "document":
      return changed(["source", "data"]) ? { type: "text", text: DOCUMENT_REMOVED } : undefined;
    case "input_image":
      return changed(["image_url"]) ? { type: "input_text", text: IMAGE_REMOVED } : undefined;
    case "input_file":
      return changed(["file_data"]) ? { type: "input_text", text: FILE_REMOVED } : undefined;
    case "image_url":
      return changed(["image_url", "url"]) ? { type: "text", text: IMAGE_REMOVED } : undefined;
    case "file":
      return changed(["file", "file_data"]) ? { type: "text", text: FILE_REMOVED } : undefined;
    case "input_audio":
      return changed(["input_audio", "data"]) ? { type: "text", text: AUDIO_REMOVED } : undefined;
    case "thinking":
      return typeof block.signature === "string" && (changed(["thinking"]) || changed(["signature"])) ? DROPPED : undefined;
    case "redacted_thinking":
      return changed(["data"]) ? DROPPED : undefined;
    case "reasoning":
      return JSON.stringify(block.summary) !== JSON.stringify(walked.summary) || JSON.stringify(block.content) !== JSON.stringify(walked.content) || changed(["encrypted_content"]) ? DROPPED : undefined;
    default:
      return undefined;
  }
}

/** A block cutBody leaves out of the array it stood in (blockOf). */
const DROPPED = Symbol("dropped");

/** `body` with every string in it given to `cut` and sent as it returns it: each value, and each object's name (two
 *  names cut to one are both kept, the later ones numbered " (2)", " (3)"). A number whose digits `cut` changes is sent
 *  as REDACTED, a string (a held value of digits alone, written as a JSON number). A content block that cannot be sent
 *  cut (an image's base64, a thinking block's signed text) is sent in another form, or left out (blockOf); a `content`
 *  array left with no block that had some keeps one text block, THINKING_REMOVED. A tool call's arguments (`tool_use`,
 *  `server_tool_use` and `mcp_tool_use` blocks' `input`) are never read as blocks. Everything else is as it was. */
export function cutBody(body: unknown, cut: (text: string) => string): unknown {
  // `args`: inside a tool call's arguments (a `tool_use` block's `input`), which are the model's own data, not content
  // blocks: an argument shaped like one keeps its shape, and only its strings are cut.
  const walk = (one: unknown, args: boolean): unknown => {
    if (typeof one === "string") return cut(one);
    if (typeof one === "number") {
      const digits = String(one);
      return cut(digits) === digits ? one : REDACTED;
    }
    if (Array.isArray(one)) return one.map((item) => walk(item, args)).filter((item) => item !== DROPPED);
    if (one === null || typeof one !== "object") return one;
    const type = (one as Record<string, unknown>).type;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(one)) {
      const once = cut(key);
      let name = once;
      for (let n = 2; Object.hasOwn(out, name); n++) name = `${once} (${n})`;
      const value = (one as Record<string, unknown>)[key];
      let walked = walk(value, args || (key === "input" && typeof type === "string" && type.endsWith("tool_use")));
      // Every block of a turn dropped (a thinking block alone): one text block, as no API takes an empty content array.
      if (!args && key === "content" && Array.isArray(value) && value.length > 0 && Array.isArray(walked) && walked.length === 0) walked = [{ type: "text", text: THINKING_REMOVED }];
      // Defined, not assigned: a name such as `__proto__` stays a name of the body's.
      Object.defineProperty(out, name, { value: walked, enumerable: true, writable: true, configurable: true });
    }
    const block = !args && typeof type === "string" ? blockOf(one as Record<string, unknown>, out) : undefined;
    return block === undefined ? out : block;
  };
  return walk(body, false);
}

/** A setting the host's requests carry and can do without, which a server between the proxy and the provider may not take
 *  (ModelProxyOptions.optional). A 400 that refuses it is followed by one more try of the same request without it, under
 *  the same admission: booked once, by the answer that try gets. */
export interface OptionalSetting {
  /** `body` and `headers` without it; undefined where they carry none of it. */
  without(body: Record<string, unknown>, headers: Readonly<Record<string, string>>): { body: Record<string, unknown>; headers: Record<string, string> } | undefined;
  /** Whether a 400 in these words of the provider's refuses the setting itself. */
  refusedBy(words: string): boolean;
  /** Whether it was refused in this conversation before: its requests then go without it. Never rejects. */
  wasRefused(conversation: string | undefined): Promise<boolean>;
  /** It was just refused, awaited before the request goes once more. Never rejects. */
  refused(conversation: string | undefined, of: { status: number; model: string }): Promise<void>;
}

export interface ModelProxyOptions {
  policy: ProviderPolicy;
  hooks: ModelProxyHooks;
  /** A setting the host's requests carry and can do without (OptionalSetting): one refused is tried once more without it. */
  optional?: OptionalSetting;
  /** The proxy's clock, in ms since the epoch: when a request's answer was read, against CACHE_WARM_MS. Default Date.now. */
  now?: () => number;
  /** The session's turn budget (the harness's ResultBudget.turn): each answer of the turn's (ProviderPolicy.answers, the
   *  harness's own, never the host's) opens it with its facts, the input tokens its request held (the provider's usage,
   *  cached input included, else the request's input bound), its output, and the client tool calls it made, read from its
   *  stream. A tool call waits while an answer is read (TurnBudget.ready), so its result is never bound on the turn before. */
  turn?: TurnBudget;
  /** The turn budgets of the session's sub-agents (ProviderPolicy.conversationFrom): each answer to one opens its own, as
   *  an answer of the turn's opens `turn`. */
  childTurns?: ChildTurns;
  /** The session's model, as the runner names it to `beforeRequest`. The policy fixes the body's model. */
  model: string;
  /** This proxy's route among the session's, told to `beforeRequest` with each request (ModelRequest.route) so the host
   *  prices it at this proxy's price: a proxy beside the session's for another tier's model names its tier. Absent: the
   *  session's own. */
  route?: string;
  /** The provider's base: its origin and, for a gateway that serves the API under a path, that path
   *  (`https://api.example.com`, `https://gateway.example/api`). A route's path is appended to it. A base with userinfo, a
   *  query or a fragment is refused, so the key goes only where the base reads. */
  origin: string;
  /** The provider's credential, read for each request. */
  credential: () => string | Promise<string>;
  /** The host's redactor, for a provider's own words in an error (an answer with an error status, or an error event inside
   *  a streamed answer): the harness keeps them, so they pass through it. Before it, and whatever it does, the credential
   *  this proxy sent and the values of the headers it added are cut out of them (a provider echoes a wrong key back):
   *  the harness never holds the provider's credential. */
  redact?: (text: string) => string;
  /** The price of a response, or null when it is unknown. */
  price?: (model: string, usage: ProxyUsage) => number | null;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  /** Told how many requests this proxy has taken and not yet finished answering, each time that changes: one arrives, or
   *  its answer ends (read whole, cut, or refused). A request waiting on the host (`beforeRequest`, for room under a cap)
   *  counts from its arrival. A harness that bounds its client's silence counts each as work, not silence. `own`: how many
   *  of them are not a sub-agent's (`ofSubagent`). A throw is dropped. */
  onInflight?: (open: number, own: number) => void;
  /** Whether a request is a sub-agent's, by its headers, for `onInflight`'s `own`. Absent: none is. */
  ofSubagent?: (headers: IncomingMessage["headers"]) => boolean;
  /** Told each forwarded request's route and the provider's status once it answers: what a route does on this
   *  provider (a free route it may not serve), as a status code only, never a body or a key. */
  onResponse?: (response: { method: string; path: string; free: boolean; status: number }) => void;
  /** Told the credential a request was sent with when the provider answered 401 to it, so a host whose credential
   *  renews (a sign-in's token) can renew it before the next request. Never logged. A host that answers another
   *  credential has the same request sent once more on it, before the client hears anything: the 401 was not paid, and
   *  the request keeps its one admission. `again`: the credential refused is that second one, and no answer sends the
   *  request a third time. A CredentialUnavailable that `endsTurn` is the request's answer, in the host's words; with
   *  nothing answered, or any other error, the 401 reaches the client as the provider said it. */
  credentialRefused?: (credential: string, refusal: { readonly again: boolean }) => string | void | Promise<string | void>;
  /** The credential is a person's plan, and the provider refused a request on it for the plan or the model (PlanRefusal),
   *  not for the credential: the words the turn ends in (`onFinal`) and the request's client is answered, in place of the
   *  policy's or the provider's. A limit reached after the answer began, as its stream's error, is told too, and the client
   *  is sent the policy's `finalEvent` in place of that event and of whatever follows it. Undefined: the refusal goes as it
   *  would without this. */
  planRefused?: (refusal: PlanRefusal) => string | undefined;
  /** Told, once per paid request the provider answered with an error status (never a gateway's 504 or 524, which says
   *  only that the gateway gave up), after its client has the answer: the status, the provider's own words (its error's
   *  message, else the body's first words) as the harness was sent them (the credential and the host's header values
   *  cut, then `redact`), and its error's `type` (else its `code`) when the body names one, cut as its words are. An
   *  answer that says no words (an empty body, a page, an error with no message) is told too, its words empty: its
   *  status alone can say the credential was refused. So a host can tell what the provider said of the credential
   *  (refused, out of credit) from the answer itself. A throw is logged, never the request's. */
  providerError?: (error: ProviderError) => void;
  /** Headers the host adds to every request it forwards (a gateway's spend tags, LiteLLM's `x-litellm-tags`, say):
   *  after the client's, so the client can neither set nor override them, and before the credential's. Checked when the
   *  proxy starts (`hostHeaderProblems`). */
  headers?: Readonly<Record<string, string>>;
  /** What the upstream is, as the host's configuration says at start: `litellm`, a LiteLLM gateway, which keeps no
   *  record of a stream its client stopped, so a stop counts what was seen of it (gatewayKeepsNoStop), a stop before the
   *  first token included. Absent: only a response's own LiteLLM call id says so. */
  gateway?: "litellm";
  /** The fetch the proxy forwards with: the host's route for a model it translates onto the wire (a test's recorder,
   *  too); absent, the network. Each request's init carries `heard` (ProviderHeard), for a route that holds back what its
   *  provider sends, and `inputRead` (ProviderInputRead), for a route that writes its own start before its provider's. */
  fetch?: typeof fetch;
  /** Told, with CONTENT_FILTERED, once an answer the provider stopped on its content filter has been passed and booked
   *  (`ProviderPolicy.filtered`): the harness halts the turn with it, before its client asks for the answer again. */
  onFiltered?: (message: string) => void;
  /** Told, once an answer request's answer, once its stop says the provider cut it at its output limit
   *  (`ProviderPolicy.cut`), before its client has the piece that carries the stop: a harness whose client would ask for
   *  the answer again (Codex retries an incomplete stream) ends the turn there, the answer cut ("length"). `capCut`: the
   *  request went with less output than it asked, limited to what the run's cap left (ModelTicket.capCut), so the cut is
   *  the cap's, never a normal answer: the cap, and the least cap that sends it whole. */
  onCut?: (stop: { outputTokens?: number; capCut?: CapCut }) => void;
  /** Told, with its words and code, once the provider's error answer is one no retry mends (`ProviderPolicy.finalError`:
   *  a plan's limit reached), or once the proxy stopped an answer request the provider sent nothing on for `stallMs`
   *  (MODEL_STALLED), as its client is answered those words: the harness ends the turn in them. Given, the turn's next
   *  answer request after a stall is refused until the harness opens its next turn. */
  onFinal?: (message: string, code: string) => void;
  /** Told when the policy refuses a request of the session's own before it is sent (`ProviderPolicy.apply` threw), with
   *  the status and words its client is answered, and the body as its client sent it (parsed; undefined when it was no
   *  JSON): a host whose harness writes such a refusal up as its answer ends the turn on it. Only once the request is the
   *  session's: its key, from a process the peer check admits. A side key's request, or one the check refuses (another
   *  process that read the key), tells nothing. A throw is logged, never the request's. */
  onRefused?: (refusal: { status: number; message: string; body: unknown }) => void;
  /** How long a forwarded request may go with nothing from the provider, before its answer begins or between two pieces
   *  of it, before this proxy stops it (MODEL_STALLED). Default MODEL_STALL_MS. */
  stallMs?: number;
  /** Check who sends the session's key: only the exact processes the host names (`ModelProxy.admitProcess`, the harness
   *  process that calls the provider), read from Linux's /proc by the connection's socket (peer.ts). The key alone can't
   *  tell them from another process of the same user, which can read the harness's environment. `mode`: `enforce` (the
   *  default, peerModeOf) refuses each connection the check refuses with a 403; `log` admits and logs it
   *  (`would_refuse`); `off` checks nothing. A connection the check can't attribute (no holder can be read, and another
   *  process of the user hides its files too) is admitted under `enforce` and `log` and logged `unattributed`
   *  (peerOutcome). Under `enforce` and `log` each such connection is logged once, with `session`, and never with a key.
   *  `runUid`: the user the
   *  session's processes run as when the host starts them as another user than its own; a socket of that user is admitted
   *  on the key alone (its open files can't be read from here), and one of any other user but the host's is refused (under
   *  `log`, logged and admitted). A host that runs its proxy as one user and the harness as another must name that user
   *  here, or under `enforce` every request is refused. A host whose /proc can't be read: under `enforce` on Linux the
   *  proxy refuses to start; otherwise it logs once that the check is off and admits on the key alone. Side keys are the
   *  host's own, never in a child's environment: not checked. */
  peers?: { mode: PeerMode; session?: string; runUid?: number };
  /** False for a client that reads no SSE comment (Antigravity drops an answer at one): a silent stream is written no
   *  keepalive. The stall bound still ends it. */
  keepAlive?: false;
}

/** How long the provider may send nothing on a request before the proxy stops it: 4 minutes, under the 5 minutes Node's
 *  fetch waits for headers and between body pieces, so the proxy, not the transport, ends a stalled request and names
 *  it. A transport's cut reads as "terminated", which every client retries; a stall the proxy names ends the turn. */
export const MODEL_STALL_MS = 240_000;
/** The most output tokens a second any model streams, for a model whose policy states no speed of its own
 *  (ProviderPolicy.outputTokensPerSecondMost): above the fastest published. Artificial Analysis measured Cerebras at
 *  2,522 a second on Llama 4 Maverick (2025-05), the highest it has reported; GPU providers and the frontier models
 *  (Claude, GPT, Gemini) stream well under 1,000. A stopped request, or an answer with no usage, counts of its unseen
 *  reasoning budget at most this many tokens for each second it was open: an Esc 1.5 s in counts 4,500, never a
 *  128,000-token budget. */
export const OUTPUT_TOKENS_PER_SECOND_MOST = 3_000;

/** Why a Linux host whose /proc can't be read starts no proxy that enforces the check of its callers. */
export const PROC_UNREADABLE = "agentrun-kernel: the model proxy can't read /proc/self/net/tcp or /proc/self/stat, so it can't tell the session's process from another; it won't start without them (AGENTRUN_MODEL_PROXY_PEER_CHECK=log or off runs it on the session's key alone)";

/** What a client the peer check refuses is told: no step, no pid (those are in the host's log). */
const NOT_THE_SESSION = "the session's key is admitted only from the session's own process";

/** `res` with its end (its last bytes and its close) held until `first` settles; what is written before it goes out at
 *  once. An answer cut off (`destroy`) is not held. */
function endAfter(res: ServerResponse, first: Promise<unknown>): void {
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  res.end = ((...args: unknown[]) => {
    void first.then(() => end(...args), () => end(...args));
    return res;
  }) as ServerResponse["end"];
}
/** The stall bound for a model on the host's own machine (an Ollama model), which says nothing while it loads or reads a
 *  long prompt: 30 minutes, as long as the CLIs wait on one (their LOCAL_STREAM_IDLE_MS). Its route's own fetch must not
 *  cut it sooner. */
export const LOCAL_MODEL_STALL_MS = 30 * 60_000;
/** The code of the proxy's answer to a request it stopped because the provider sent nothing for its stall bound. */
export const MODEL_STALLED = "model_stalled";
/** The model id a body forwarded to the provider names (its `model`), or "" when it names none or does not parse. */
const forwardedModelOf = (sent: string): string => {
  try {
    const model = (JSON.parse(sent) as { model?: unknown }).model;
    return typeof model === "string" ? model : "";
  } catch {
    return "";
  }
};
/** The code of the proxy's answer to a request whose provider refused its model (modelRefusalOf). */
export const MODEL_REFUSED = "model_refused";
/** The words of that answer: the model and the provider's status, never the provider's body (a gateway's JSON, its user
 *  id), so the run's events, its error and its log carry this server's words alone. */
export const modelRefusedWords = (model: string, status: number): string => `the model provider does not serve ${model} (HTTP ${status}): name a model it serves`;
/** Whether a provider's error answer refuses the request's model: a 400 or 404 whose JSON `error` (or the body itself)
 *  names `model` as the parameter it refuses, has the code model_not_found, or whose message names one of `models` as a
 *  whole id (namesId: the ids this request asked for and sent, never another's, nor one inside a longer word), as
 *  OpenRouter's "<id> is not a valid model ID" does. Read by its fields first: a `param` other than model, or a word
 *  code (unsupported_value), refuses something else. Its message counts only when it refuses a model in words
 *  (MODEL_REFUSAL_WORDS) and names an id the request itself carried. */
export function modelRefusalOf(status: number, body: string, models: readonly string[]): boolean {
  if (status !== 400 && status !== 404) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const top = parsed as Record<string, unknown>;
  const error = (top.error && typeof top.error === "object" ? top.error : top) as Record<string, unknown>;
  if (error.param === "model" || error.code === "model_not_found" || error.type === "model_not_found") return true;
  const message = typeof error.message === "string" ? error.message : "";
  // Anthropic's 404 for a model: not_found_error, its message `model: <id>` (its 404 for a route says "Not Found").
  if (status === 404 && error.type === "not_found_error" && /^model: \S/.test(message)) return true;
  // A refusal of another parameter (OpenAI's "'none' is not supported with the '<id>' model", param reasoning.effort) or
  // another problem by its code names the model too, and is the provider's own answer to keep. A 404's code that says
  // only "not found" (Fireworks' NOT_FOUND) names no other problem: its words say what was not.
  if (typeof error.param === "string" && error.param) return false;
  if (typeof error.code === "string" && !/^\d+$/.test(error.code) && !(status === 404 && /^not_found$/i.test(error.code))) return false;
  if (MODEL_REFUSAL_WORDS.test(message) && models.some((model) => namesId(message, model))) return true;
  // A 404 whose words say the model itself is not served, whether or not they name its id: Fireworks' "Model not found,
  // inaccessible, and/or not deployed", OpenAI's "The model `<id>` has been deprecated", as LiteLLM passes either on.
  return status === 404 && MODEL_NOT_SERVED.test(message);
}
/** Words whose subject is the model and that say it is not served: "model" (or "model <id>"), then the refusal. A 404 for
 *  anything else (a route, a page, an agent, a file) says it of that, and "the model's route" is no refusal of it. */
const MODEL_NOT_SERVED = /\bmodel(?:\s+[`'"]?[\w./:@+-]+[`'"]?)?\s+(?:(?:is\s+|was\s+)?not\s+found|does\s+not\s+exist|(?:is\s+)?not\s+deployed|has\s+been\s+(?:deprecated|retired|removed)|is\s+(?:deprecated|retired)|is\s+no\s+longer\s+(?:available|served|supported))\b/i;
/** Words that refuse a model itself, for an answer that says so only in its message (OpenRouter's "<id> is not a valid
 *  model ID"); words that only name the model ("not supported with the <id> model") are not among them. */
const MODEL_REFUSAL_WORDS = /not a valid model|invalid model|unknown model|no such model|does not exist|not found|no endpoints found|is not available|not served/i;
/** The characters a model id is made of: an id named in words stands between characters outside them (a space, a quote). */
const ID_CHAR = /[A-Za-z0-9._:/@+-]/;
/** Whether `text` names `id` as a whole id, not inside a longer word or id ("m" is not named by "dummy", nor "gpt-x" by
 *  "gpt-x-2"). */
function namesId(text: string, id: string): boolean {
  if (!id) return false;
  for (let at = text.indexOf(id); at !== -1; at = text.indexOf(id, at + 1)) {
    const before = at === 0 ? "" : text[at - 1]!;
    const after = text[at + id.length] ?? "";
    if (!ID_CHAR.test(before) && !ID_CHAR.test(after)) return true;
  }
  return false;
}
/** How long the client of an event stream goes with nothing written before this proxy writes it a keepalive comment
 *  (KEEPALIVE): a client's own transport may drop a stream that sends nothing for 5 minutes (Claude Code's does, whatever
 *  its own idle wait) and ask again, so on a stall bound longer than that (a local model's) each request would be new and
 *  the bound would never end one. The comment is no event: every SSE client reads past it, and the stall bound still
 *  counts the provider's silence alone. */
export const KEEPALIVE_MS = 60_000;
/** The keepalive: an SSE comment line, which no client reads as an event. */
const KEEPALIVE = ": keepalive\n\n";
/** The words of that answer: none of the words a client takes as worth asking again (a status, "timeout", "terminated"),
 *  so the client ends the turn in them, where a transport's cut would have it ask again. */
export const stalledWords = (ms: number): string => `the model sent nothing for ${Math.round(ms / 1000)} s, so the request was stopped. Try again in a few minutes`;
/** That answer as the last event of a stream already begun, an error to a client of either API: Messages' `error` event
 *  reads its `error` object, Responses' `error` event its `code` and `message`. */
const stalledEvent = (words: string): string =>
  `event: error\ndata: ${JSON.stringify({ type: "error", code: MODEL_STALLED, message: words, error: { type: "agentrun_proxy", code: MODEL_STALLED, message: words } })}\n\n`;

/** What closes the event a client was left in, from the last characters it was written (`sentEnd`), so an event of the
 *  proxy's own after it is read as one of its own: nothing between two events (or before any), the blank line after an
 *  event's whole lines, and a line end and the blank line inside a line. The relay (errorCut) passes a healthy event's
 *  lines as they come, so a stall can leave the client after a data line, or inside one. */
const eventClose = (sentEnd: string): string =>
  sentEnd === "" || sentEnd.endsWith("\n\n") || sentEnd.endsWith("\r\n\r\n") || sentEnd.endsWith("\r\r") ? "" : /\r?\n$|\r$/.test(sentEnd) ? "\n" : "\n\n";

/** Called by a host's route (ModelProxyOptions.fetch), given it on the request's init as `heard`, each time its provider
 *  sends something the route holds back from the stream it answers (a thinking block it sends whole at its end, a reply
 *  it reads whole): the proxy's stall bound counts the provider's silence, not the route's. A network fetch never calls
 *  it. */
export type ProviderHeard = () => void;

/** Called by a host's route (ModelProxyOptions.fetch), given it on the request's init as `inputRead`, with the input its
 *  provider reported at its answer's start (a translation that writes its own start, its usage 0, before the provider's
 *  came). A stop of that request prices its input by it, as the policy's `inputReadOf` reads a provider's own start. The
 *  last call stands. A network fetch never calls it, so a provider cannot set it. */
export type ProviderInputRead = (read: InputRead) => void;

/** What a host's route read of an answer that ended in an error (ProviderAnsweredError): the usage its provider reported
 *  before the error, and the cost it stated. */
export interface AnsweredErrorRead {
  usage?: { input: number; output: number; cacheRead: number; cacheWrite?: number };
  usd?: number;
}

/** Called by a host's route (ModelProxyOptions.fetch), given it on the request's init as `answeredError`, when the error
 *  answer it returns (a status that is not ok) stands for a request its provider answered and may have billed: a model
 *  that ran, then failed in a way the route answers its client as an error whole (a request not streamed). With what the
 *  route read of that answer (`read`). The proxy books the error answer as one that ended in its error, in its words: at
 *  the cost stated, else the usage reported at the table's price, else at an unknown cost. Never a provider's error status
 *  at nothing, nor a gateway's timeout. A network fetch never calls it. */
export type ProviderAnsweredError = (read?: AnsweredErrorRead) => void;

/** A header a host may not set on forwarded requests: the credential's, the transport's, and the provider's protocol. */
const RESERVED_HEADER = /^(?:authorization|proxy-authorization|x-api-key|host|content-length|content-type|transfer-encoding|connection|cookie|anthropic-.*)$/i;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

/** What is wrong with headers a host would add to forwarded requests: a name that is not a token or is reserved, a value
 *  an HTTP header cannot carry (a line break or other control character, or a character beyond Latin-1, which the fetch
 *  the proxy forwards with refuses) or over 1 KiB. Empty when they are fine. */
export function hostHeaderProblems(headers: Readonly<Record<string, unknown>> | undefined): string[] {
  const problems: string[] = [];
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (!HEADER_NAME.test(name)) problems.push(`the header name ${JSON.stringify(name.slice(0, 80))} is not a token`);
    else if (RESERVED_HEADER.test(name)) problems.push(`the header ${name} is the proxy's own (credential, transport or protocol), not a host's`);
    if (typeof value !== "string" || /[^\t\x20-\x7e\x80-\xff]/.test(value) || value.length > 1024) problems.push(`the header ${name.slice(0, 80)}'s value must be one line of text an HTTP header can carry (Latin-1, no control characters), at most 1024 characters`);
  }
  return problems;
}

export interface ModelProxy {
  /** The proxy's origin, `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** The key the harness sends, which the proxy admits. */
  readonly key: string;
  /** A key of the host's own for the requests it sends beside the harness's on this session's route (a learned
   *  workflow's model node, `label` "learned_workflow"): one per label, random, minted here and never handed to the
   *  harness. A request under it goes through the same policy, origin, credential, price and hooks as the harness's;
   *  its admission names the label (ModelRequest.host), the policy applies it as the host's (`ProxyRequestContext`),
   *  it is never the turn's answer request (a content-filter stop on it never halts the turn) and never watched. It opens
   *  the model routes only. */
  sideKey(label: string): string;
  /** A process of the session's that calls the provider (the harness process the host started): with `peers`, a request
   *  under the session's key is admitted only from such processes, never from their children. Pinned by its start time
   *  when called, so a later process that takes its pid is not it. Call it as soon as the process is spawned, before it can
   *  connect: a check waits for every pin asked before it. A pid the host learns only after it spawns something (the
   *  harness a wrapper it started forks) is given as a promise, asked as soon as the wrapper is spawned: each check waits
   *  for it too, so it must settle (undefined: no process). */
  admitProcess(pid: number | Promise<number | undefined>): void;
  /** The harness opened its next turn: once the proxy has told it a turn's answer stopped (onCut, onFiltered), it refuses
   *  the session's answer requests, unsent and unbooked, until this is called. */
  openTurn(): void;
  /** The harness gave its client a message in the turn it is in: the broken tool calls before it are not counted
   *  (ProviderPolicy.brokenCalls). A next turn's opening says so by itself. With `conversation`, it was given to that
   *  sub-agent alone. */
  message(conversation?: string): void;
  close(): Promise<void>;
}

/** What a policy is told of the request it applies: the label of the side key it came under (ModelProxy.sideKey), when
 *  it is the host's own request, and the headers its client sent, to read (a client's word for which of its threads
 *  sent it). Which of them are forwarded is the policy's header list alone, as before. */
export interface ProxyRequestContext {
  readonly host?: string;
  readonly headers?: IncomingHttpHeaders;
}

// A colon is path text (Gemini's `/v1beta/models/<model>:generateContent`); a path still starts with one `/`, so a
// scheme (`http:`) never matches.
const UNSAFE_PATH = /[^A-Za-z0-9/_.\-?=&:]|\.\.|\/\/|^[^/]|\?.*\?/;
/** The most a request's body may be, as it is sent. */
const MAX_BODY = 32 * 1024 * 1024;
/** The most a request's body may be, as it is read, for a policy that fits a larger one (ProviderPolicy.fit). */
const MAX_READ_FITTED = 96 * 1024 * 1024;
/** How much of a response's start and end the proxy keeps to read its usage from. */
const USAGE_WINDOW = 64 * 1024;

/** The last `"<key>": {...}` object in `text`, parsed: how a policy reads a field of an answer's terminal event when the
 *  event's line was longer than USAGE_WINDOW, so the proxy kept only its end. JSON may put whitespace on either side of
 *  the colon (a Python gateway's `json.dumps` writes `"usage": {`), and the client parses the event whatever its spacing,
 *  so this reads it too: a usage the harness counted is never booked at an unknown cost for its spacing. A key's quoted
 *  name inside a JSON string is escaped (`\"usage\"`), so it never reads as one. Undefined when there is none, or the
 *  last one does not close in `text` or does not parse. */
export function lastObjectOf(text: string, key: string): unknown {
  const marks = new RegExp(`"${key.replace(/[^A-Za-z0-9_]/g, "")}"\\s*:\\s*\\{`, "g");
  let open = -1;
  for (let found = marks.exec(text); found; found = marks.exec(text)) open = found.index + found[0].length - 1;
  if (open < 0) return undefined;
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === "\"") {
      for (i++; i < text.length && text[i] !== "\""; i++) if (text[i] === "\\") i++;
    } else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return JSON.parse(text.slice(open, i + 1)) as unknown;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
/** How long an answer the provider stopped on its content filter is still read after its client left, or the proxy began
 *  to close, so the request is booked at the usage its end reports; past it, it is cut off as any other. */
const FILTERED_DRAIN_MS = 5_000;
/** How much of the start of each line of an answer the proxy keeps, for its last LINE_STARTS whole lines: an event's name
 *  and the first fields of its data, which a stop can be read from when the event's line is longer than either window. */
const LINE_START = 16 * 1024;
const LINE_STARTS = 4;
/** The provider's word on asking again that an error answer passes on to the client (pi-ai's provider retry reads them,
 *  as the OpenAI and Anthropic SDKs do): how long to wait, and whether to retry at all. */
const RETRY_HEADERS = ["retry-after", "retry-after-ms", "x-should-retry"] as const;

/** A response header that names the request: the provider's `request-id` (`x-request-id`), or a gateway's own call id
 *  (LiteLLM's `x-litellm-call-id`, the id its spend log records; `llm_provider-request-id`, the provider's passed on). */
const ID_HEADER = /^(?:[a-z0-9]+[-_])*(?:request|call)[-_]id$/;
/** What an id looks like: nothing else (a cookie, a token, prose) is ever kept. */
const ID_VALUE = /^[A-Za-z0-9_.:-]{1,200}$/;

/** The request header by which a session's client names the conversation a request is asked in: its own label for it,
 *  opaque here. The host is told it with the request (ProxyRequest.conversation), so it knows which of several
 *  conversations asking at once a booking is; it is never forwarded to the provider. */
export const CONVERSATION_HEADER = "x-agentrun-conversation";
/** A conversation's label as CONVERSATION_HEADER carries it: id-shaped (ID_VALUE), else undefined (never sent, never told). */
export function conversationLabel(value: unknown): string | undefined {
  return typeof value === "string" && ID_VALUE.test(value) ? value : undefined;
}

/** The ids a response's headers give its request, by header name, so a run's books can be joined to the provider's (or
 *  a gateway's) request by request; undefined when there are none. Only id-named headers with id-shaped values. */
export function providerIdsOf(headers: Headers): Record<string, string> | undefined {
  const ids: Record<string, string> = {};
  headers.forEach((value, name) => {
    if (ID_HEADER.test(name) && ID_VALUE.test(value)) ids[name] = value;
  });
  return Object.keys(ids).length ? ids : undefined;
}

/** LiteLLM's own call id, the id its spend log records a request by (providerIdsOf keeps it). */
const LITELLM_CALL_ID = "x-litellm-call-id";

/** Whether a request went through a gateway that keeps no record of a stream its client stopped: LiteLLM, which writes
 *  no spend row for a stream cut part way, so the host's figure for the stop is the one billed. Such a stop counts what was
 *  seen of it (booking.ts `seenOnly`), never the stop's bound. Known by the host's configuration (`litellm`, the proxy's
 *  `gateway` option), or by LiteLLM's call id among the response's ids. LiteLLM holds a stream's headers back until its
 *  first chunk, so a stop before the first token has no ids to read: only the configuration knows it. */
export function gatewayKeepsNoStop(ids: Record<string, string> | undefined, litellm = false): boolean {
  return litellm || (ids !== undefined && Object.hasOwn(ids, LITELLM_CALL_ID));
}

/** The header in which LiteLLM names the api_base of the deployment that served a response. */
const API_BASE_HEADER = "x-litellm-model-api-base";
/** A host as DNS writes one, lowercased: letters, digits, dots and dashes, at most 253 characters. */
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

/** The host of the deployment a response's gateway says served it (LiteLLM's `x-litellm-model-api-base`: a URL, or a
 *  bare host), lowercased, so the host can say whose money the request drew. Only the host is kept, never a path or a
 *  query; a value with credentials in it, or that is no host, is none. */
export function servedHostOf(headers: Headers): string | undefined {
  const value = headers.get(API_BASE_HEADER)?.trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `https://${value}`);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  return HOST_NAME.test(host) ? host : undefined;
}

/** LiteLLM's figures for what a response cost: its own (`x-litellm-response-cost`), and the figure before its discount
 *  and margin (`-original`), which is the same only when both are reported 0. */
const COST_HEADER = "x-litellm-response-cost";
const COST_PARTS = ["x-litellm-response-cost-discount-amount", "x-litellm-response-cost-margin-amount"] as const;
/** A cost as a gateway writes it: a decimal number, an exponent allowed (`3.7e-06`); nothing else is read as one. */
const COST_VALUE = /^\d{1,9}(?:\.\d{1,30})?(?:[eE][-+]?\d{1,3})?$/;
/** No one request costs this much: a figure above it is not believed. */
const MAX_REQUEST_USD = 1000;

const costOf = (value: string | null): number | undefined => {
  if (value === null || !COST_VALUE.test(value.trim())) return undefined;
  const usd = Number(value.trim());
  return Number.isFinite(usd) && usd > 0 && usd <= MAX_REQUEST_USD ? usd : undefined;
};

/** What a response's headers say it cost, when they say so: LiteLLM's `x-litellm-response-cost`, or its `-original` when
 *  the discount and margin it reports are both exactly 0. Only a positive number counts. A missing, malformed or zero
 *  figure is unknown, never $0: a streamed answer's headers leave before it is priced, and LiteLLM writes 0.0 there. */
export function reportedCostOf(headers: Headers): number | undefined {
  const own = costOf(headers.get(COST_HEADER));
  if (own !== undefined) return own;
  if (!COST_PARTS.every((name) => /^0(?:\.0+)?$/.test(headers.get(name)?.trim() ?? ""))) return undefined;
  return costOf(headers.get(`${COST_HEADER}-original`));
}

/** A cost a provider states in its answer's usage: a number, finite, above 0 and below MAX_REQUEST_USD. */
const usageFigure = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_REQUEST_USD ? value : undefined);

/** The origin a route with its own fetch names (serve's translation to a model that speaks neither API): nothing is ever
 *  sent there, its fetch answers every request, and it writes an answer's cost in its usage only where the provider
 *  stated one (OpenRouter's). */
export const ROUTE_ORIGIN = "https://model-route.invalid";

/** Whether every answer from `origin` states what it cost in its usage's `cost`, in USD (`usageCostOf`): OpenRouter's
 *  (https://openrouter.ai/docs/use-cases/usage-accounting, on every API it serves), and a translation route's
 *  (`ROUTE_ORIGIN`), which passes OpenRouter's figure on. No other origin's usage is read for a cost. */
export function statesUsageCost(origin: string): boolean {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return url.hostname === "openrouter.ai" || url.origin === ROUTE_ORIGIN;
}

/** What an answer says it cost in its own usage, when it says so (OpenRouter's usage accounting, on every answer of every
 *  API it serves: https://openrouter.ai/docs/use-cases/usage-accounting): the answer's last `usage` object (a stream's
 *  terminal event, a whole body's own), its `cost` in USD. With the person's own provider key (`is_byok`), `cost` is
 *  OpenRouter's fee alone and the provider's charge is `cost_details.upstream_inference_cost` (or its prompt and
 *  completion parts): the two together, else unknown. Only a positive figure counts, as for a gateway's header
 *  (reportedCostOf): a missing, malformed or zero one is unknown, never $0. */
export function usageCostOf(text: string): number | undefined {
  const usage = lastObjectOf(text, "usage") as { cost?: unknown; is_byok?: unknown; cost_details?: Record<string, unknown> | null } | undefined;
  if (typeof usage !== "object" || usage === null) return undefined;
  const cost = usageFigure(usage.cost);
  if (cost === undefined || usage.is_byok !== true) return cost;
  const details = usage.cost_details;
  if (typeof details !== "object" || details === null) return undefined;
  const part = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  const prompt = part(details.upstream_inference_prompt_cost);
  const completion = part(details.upstream_inference_completions_cost);
  const upstream = part(details.upstream_inference_cost) ?? (prompt !== undefined && completion !== undefined ? prompt + completion : undefined);
  return upstream === undefined ? undefined : usageFigure(cost + upstream);
}

/** An OpenRouter generation id (`gen-` and its time and letters), as every answer OpenRouter serves names itself. */
const GENERATION_ID = /"(?:id|responseId)"\s*:\s*"(gen-[A-Za-z0-9_-]{4,120})"/;

/** The id OpenRouter gave an answer, from the start of its body (`text`): a chat completion's chunks and a Responses
 *  stream's `response` name it `id`, and serve's translation onto Gemini's API passes it on as `responseId`
 *  (gemini-chat-fetch.ts). The first one found; undefined when none is there. Only an id of OpenRouter's form is taken. */
export function openRouterGenerationOf(text: string): string | undefined {
  return GENERATION_ID.exec(text)?.[1];
}

/** A provider's error inside a stream it began with a 200: its words, and whether it is a rate limit. */
export type StreamError = { words: string; rateLimit: boolean };

/** An event's end: its last line's and the blank line's. A CR may be the first half of a CRLF, never a line end beside it. */
const EVENT_END = String.raw`(?:\r\n|\n|\r(?!\n))(?:\r\n|\n|\r)`;
/** The longest event an eventGate holds, in characters: far past any event of an answer, and short of the runner's memory. */
const GATE_MAX_CHARS = 1 << 25;
/** The word every error event has in its JSON, or an escape that may write a letter of it. */
const MAY_BE_ERROR = /error|\\u00/;
/** Passes a successful answer's text on as it came, byte for byte, an event at a time: `instead` reads each event's data
 *  before anything of it is passed, and what it answers is passed in the event's place and nothing after it. An answer that
 *  is JSON and no stream is one event, whatever its content type says. Past an event of GATE_MAX_CHARS nothing more is
 *  passed, as where the provider's connection breaks. `end`: what the answer ended on with no blank line. An answer that
 *  breaks off is never ended, and what was held of its last event never passed. */
function eventGate(instead: (data: string) => string | undefined, every = false): { push(text: string): string; end(): string } {
  const ends = new RegExp(EVENT_END, "g");
  /** What came of the event still coming, in pieces, how long it is, and its last characters, which may begin its end. */
  let held: string[] = [];
  let size = 0;
  let last = "";
  /** The answer is JSON and no stream: told by its first character. */
  let json: boolean | undefined;
  let over = false;
  const hold = (text: string): void => {
    held.push(text);
    size += text.length;
    last = (last + text.slice(-3)).slice(-3);
  };
  const taken = (): string => {
    const event = held.join("");
    held = [];
    size = 0;
    last = "";
    return event;
  };
  const judged = (event: string): string => {
    if (!every && !MAY_BE_ERROR.test(event)) return event;
    const other = instead(json ? event : event.split(/\r\n|\r|\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n"));
    if (other !== undefined) over = true;
    return other ?? event;
  };
  return {
    push(text) {
      if (over) return "";
      const first = json === undefined ? /\S/.exec(text)?.[0] : undefined;
      if (first !== undefined) json = first === "{";
      let out = "";
      let from = 0;
      if (!json) {
        const before = last.length;
        const seen = last + text;
        ends.lastIndex = 0;
        while (!over && ends.test(seen)) {
          const to = ends.lastIndex - before;
          hold(text.slice(from, to));
          out += judged(taken());
          from = to;
        }
      }
      if (over) return out;
      hold(text.slice(from));
      if (size > GATE_MAX_CHARS) {
        over = true;
        taken();
      }
      return out;
    },
    end: () => (over || size === 0 ? "" : judged(taken())),
  };
}

/** A provider's error answer as the host is told it (ModelProxyOptions.providerError). */
export type ProviderError = { status: number; words: string; type?: string };

/** The provider's words and error type in an error answer's body `text`: a whole JSON body's error object (its
 *  `message`, and its `type`, else its `code`, as Messages and the OpenAI APIs write one), else an event stream's last
 *  error event (streamErrorOf), else the body's first line of plain words (never a page). Its words are empty when it
 *  says none (an empty body, a page, an error object with no message, whose type is still read). */
export function providerErrorOf(text: string): { words: string; type?: string } {
  const body = text.trim();
  if (body.startsWith("{")) {
    try {
      const json = JSON.parse(body) as unknown;
      if (typeof json === "object" && json !== null && !Array.isArray(json)) {
        const error = (json as { error?: unknown }).error;
        const said = typeof error === "object" && error !== null ? error as { message?: unknown; type?: unknown; code?: unknown } : undefined;
        const type = said && typeof said.type === "string" && said.type ? said.type : said && typeof said.code === "string" && said.code ? said.code : undefined;
        const words = said && typeof said.message === "string" && said.message ? said.message : typeof error === "string" && error ? error : typeof (json as { message?: unknown }).message === "string" ? String((json as { message: string }).message) : "";
        return { words: words.trim(), ...(type ? { type } : {}) };
      }
    } catch {
      // A body cut part way: read as words below.
    }
  }
  const streamed = streamErrorOf(body);
  if (streamed) return { words: streamed.words };
  if (body.startsWith("<")) return { words: "" };
  return { words: body.split("\n")[0]!.trim() };
}

/** A parsed event's error, read from its fields alone, never its words, as each API writes one inside a stream and as
 *  OpenRouter writes one on each API it serves (https://openrouter.ai/docs/api-reference/errors, "Mid-stream errors" and
 *  "Skin-specific error formats"): Messages' `error` event (`error.type` `overloaded_error`, `api_error`,
 *  `rate_limit_error`, ...), Chat Completions' chunk with an `error` object (`code` 429 for a rate limit, its
 *  `metadata.error_type` "rate_limit_exceeded"), Responses' `response.failed` (its `response.error`) or `error` event (its
 *  `code`). A rate limit is told by its fields too. Undefined for an event that is no error. */
function streamErrorIn(event: Record<string, unknown>): StreamError | undefined {
  const response = event.response as { error?: unknown; error_type?: unknown } | undefined;
  const error = (typeof response === "object" && response !== null && typeof response.error === "object" && response.error !== null ? response.error : typeof event.error === "object" && event.error !== null ? event.error : event.type === "error" ? event : undefined) as Record<string, unknown> | undefined;
  if (!error) return undefined;
  const metadata = error.metadata as { error_type?: unknown } | undefined;
  const rateLimit = error.code === 429 || error.code === "rate_limit_exceeded" || error.type === "rate_limit_error" || error.error_type === "rate_limit_exceeded"
    || metadata?.error_type === "rate_limit_exceeded" || event.error_type === "rate_limit_exceeded" || response?.error_type === "rate_limit_exceeded";
  const words = typeof error.message === "string" && error.message ? error.message : rateLimit ? "rate limited" : "the provider ended its answer in an error";
  return { words, rateLimit };
}

/** The provider's error its answer, a stream it began with a 200, ends in: a provider answers 200 once it takes the
 *  request, before the model's first token (OpenRouter; Anthropic's stream too), so an overload, a rate limit or a failure
 *  met after that comes inside the stream, and the status could not say so. Read from the stream's last event that carries
 *  data (`[DONE]` read past), and only that one, parsed: an event whose data is not JSON (words a translation wrote) is
 *  none. Undefined for any other answer, a whole JSON body's included. */
export function streamErrorOf(text: string): StreamError | undefined {
  const events = text.replace(/\r\n|\r/g, "\n").split("\n\n");
  for (let at = events.length - 1; at >= 0; at--) {
    const data = events[at]!.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data.trim() || data.trim() === "[DONE]") continue;
    try {
      const event = JSON.parse(data) as unknown;
      return typeof event === "object" && event !== null && !Array.isArray(event) ? streamErrorIn(event as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** The words of a stream's last event that carries data when it is an error event (`event: error`) whose data is words,
 *  not JSON: how a translation sends a failure it cannot read for the provider's error event (serve's model-route
 *  messagesFetch: a provider's error status, a transport error), for its client to throw as the request's error. Never
 *  read for a refusal: what such a failure cost is unknown. Undefined for any other stream. */
export function wordsErrorOf(text: string): string | undefined {
  const events = text.replace(/\r\n|\r/g, "\n").split("\n\n");
  for (let at = events.length - 1; at >= 0; at--) {
    const lines = events[at]!.split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n").trim();
    if (!data || data === "[DONE]") continue;
    if (!lines.some((line) => /^event:\s*error\s*$/.test(line))) return undefined;
    try {
      JSON.parse(data);
      return undefined;
    } catch {
      return data;
    }
  }
  return undefined;
}

/** The error a successful answer ends in, from what was kept of it: the provider's error event (streamErrorOf), else a
 *  translation's failure in words (wordsErrorOf). The booking and the take-back of a key refusal both read it here. */
function answerErrorOf(kept: string): { failed: StreamError | undefined; translated: string | undefined } {
  const failed = streamErrorOf(kept);
  return { failed, translated: failed === undefined ? wordsErrorOf(kept) : undefined };
}

/** Whether a stream shows the model began its output, read from each event's data by its fields, never its words: a
 *  Messages block it opened (`content_block_start`), a Responses output item (`response.output_item.added`) or a
 *  Responses delta with something in it, a Chat Completions chunk whose delta holds content, reasoning, a refusal or a
 *  tool call, a Gemini candidate's part with text, a function call or a thought signature, or a thought (hidden
 *  reasoning, its text empty: what a translation sends for reasoning its client did not ask to see). Its content need not
 *  have streamed: a model's hidden reasoning (a Responses reasoning item) shows none, and neither does a block a
 *  translation held until its end. An empty delta (a first chunk's `content: ""`, the one a mid-stream error comes in)
 *  is no output, and nor is a Gemini part of empty text alone. */
export function outputBeganIn(text: string): boolean {
  const filled = (value: unknown) => (typeof value === "string" && value.length > 0) || (Array.isArray(value) && value.length > 0);
  for (const raw of text.replace(/\r\n|\r/g, "\n").split("\n\n")) {
    const data = raw.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n").trim();
    if (!data.startsWith("{")) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const type = event.type;
    if (type === "content_block_start" || type === "response.output_item.added") return true;
    if (typeof type === "string" && type.startsWith("response.") && type.endsWith(".delta") && filled(event.delta)) return true;
    const choices = Array.isArray(event.choices) ? (event.choices as { delta?: Record<string, unknown> }[]) : [];
    if (choices.some((choice) => ["content", "reasoning", "reasoning_content", "reasoning_text", "refusal", "tool_calls"].some((field) => filled(choice?.delta?.[field])))) return true;
    const candidates = Array.isArray(event.candidates) ? (event.candidates as { content?: { parts?: unknown } }[]) : [];
    const parts = candidates.flatMap((candidate) => (Array.isArray(candidate?.content?.parts) ? (candidate.content.parts as Record<string, unknown>[]) : []));
    if (parts.some((part) => typeof part === "object" && part !== null && (part.thought === true || filled(part.text) || filled(part.thoughtSignature) || (typeof part.functionCall === "object" && part.functionCall !== null)))) return true;
  }
  return false;
}

export class ProxyRefusal extends Error {
  /** `unlisted`: the values a policy's list lacked, for the proxy's own log alone (unlistedNames), never its answer. */
  constructor(readonly status: number, message: string, readonly unlisted?: readonly string[]) { super(message); this.name = "ProxyRefusal"; }
}

/** A dated capability name, as a provider names its betas: lowercase words joined by hyphens, then a date. */
const DATED_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*-(?:\d{4}-\d{2}-\d{2}|\d{8})$/;

/** `values` as a log may name them: a dated capability name whole, up to 60 characters, and at most eight. Anything else
 *  is the client's own text and is only counted, so a refusal's log line never carries a request's content. */
export function unlistedNames(values: readonly string[]): string {
  const names = values.filter((v) => v.length <= 60 && DATED_NAME.test(v)).slice(0, 8);
  const rest = values.length - names.length;
  return [...names, ...(rest ? [`${rest} not named here`] : [])].join(", ");
}

/** Match a request's method and path text against the routes, never parsing the path as a URL: the route, and the
 *  query it carried, which is one the route lists exactly, or none. */
export function matchRoute(routes: readonly ProxyRoute[], method: string, path: string): { route: ProxyRoute; query: string } {
  if (typeof path !== "string" || path.length === 0 || path.length > 2048 || UNSAFE_PATH.test(path)) throw new ProxyRefusal(403, "the path is not one the table can match");
  const at = path.indexOf("?");
  const pathname = at < 0 ? path : path.slice(0, at);
  const query = at < 0 ? "" : path.slice(at + 1);
  const route = routes.find((r) => r.method === method && r.path === pathname);
  if (!route) throw new ProxyRefusal(403, `${method.slice(0, 16)} ${pathname.slice(0, 128)} is not in the table`);
  if (at >= 0 && !route.query?.includes(query)) throw new ProxyRefusal(403, `the query on ${pathname.slice(0, 128)} is not in the table`);
  return { route, query };
}

/** The deepest a request body's JSON may nest, its root at 0 and every value (a scalar too) one below its container's:
 *  parseStrict refuses a body past it. */
export const STRICT_JSON_MAX_DEPTH = 64;

/** Parse one JSON value, refusing a duplicate key at any depth and nesting past STRICT_JSON_MAX_DEPTH levels. */
export function parseStrict(text: string): unknown {
  let i = 0;
  const fail = (why: string): never => { throw new ProxyRefusal(400, `the body is not strict JSON: ${why}`); };
  const ws = () => { while (i < text.length && /[ \t\n\r]/.test(text[i]!)) i++; };
  const str = (): string => {
    const start = i;
    i++;
    while (i < text.length && text[i] !== '"') { if (text[i] === "\\") i++; i++; }
    if (text[i] !== '"') fail("an unterminated string");
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (depth: number): unknown => {
    if (depth > STRICT_JSON_MAX_DEPTH) fail("nested too deep");
    ws();
    const c = text[i];
    if (c === "{") {
      i++;
      const out: Record<string, unknown> = {};
      const seen = new Set<string>();
      ws();
      if (text[i] === "}") { i++; return out; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("an object key");
        const key = str();
        if (seen.has(key)) fail(`the key ${JSON.stringify(key).slice(0, 40)} appears twice`);
        seen.add(key);
        ws();
        if (text[i] !== ":") fail("a colon");
        i++;
        // Defined, never assigned: a "__proto__" key is an own field like any other, and the prototype stays put.
        Object.defineProperty(out, key, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return out; }
        fail("an object");
      }
    }
    if (c === "[") {
      i++;
      const out: unknown[] = [];
      ws();
      if (text[i] === "]") { i++; return out; }
      for (;;) {
        out.push(value(depth + 1));
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return out; }
        fail("an array");
      }
    }
    if (c === '"') return str();
    const m = /^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i));
    if (!m) fail("a value");
    i += m![0].length;
    return JSON.parse(m![0]);
  };
  const out = value(0);
  ws();
  if (i !== text.length) fail("more than one value");
  return out;
}

/** Whether `given` is `key`, in time that does not depend on where they differ. */
export const sameKey = (given: string, key: string): boolean => {
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(key).digest();
  return timingSafeEqual(a, b);
};

/** `base` as the proxy joins a route's path to it: its origin and its path, without a trailing slash. */
function baseOf(base: string): string {
  const url = new URL(base);
  // A backslash is a path separator to the URL parser, so it could move the base to a path the text does not read as.
  if (url.username || url.password || url.search || url.hash || base.includes("\\")) throw new Error("agentrun-kernel: a model proxy's base is an origin and a path, with no userinfo, query, fragment or backslash");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/** The output share of a side request on a session whose turn requests share what the run has left (a request on the
 *  session's model that is no answer of the turn: agy's title): one request, sent with its own least (`least`, the
 *  policy's outputLeast for its body, at least the share's) and no more, so it holds only that. */
export function sideShareOf(share: OutputShare, least: number | undefined): OutputShare {
  const own = Math.max(share.least, typeof least === "number" && Number.isSafeInteger(least) ? least : 0);
  return { inFlight: 1, least: share.least, most: Math.min(own, share.most) };
}

/** A provider's endpoint that counts a request's input tokens (ProviderPolicy.countInput). */
export interface InputCounter {
  /** The provider's own base (`https://api.anthropic.com`): counted only when the session's upstream is exactly it. */
  readonly origin: string;
  /** The counting endpoint's path under it (`/v1/messages/count_tokens`). */
  readonly path: string;
  /** The body to count, from the request's (the fields the endpoint takes). */
  body(body: Record<string, unknown>): Record<string, unknown>;
  /** The headers to send it, from the request's as the proxy sends them (its credential and version headers among them). */
  headers(sent: Record<string, string>): Record<string, string>;
  /** The input tokens its answer says, or undefined when it says none. */
  tokensOf(answer: unknown): number | undefined;
  /** What the provider bills beside the count, which the count may leave out (a tool-use system prompt): added to it. */
  margin?(body: Record<string, unknown>): number;
}

/** How long a count may take before the request goes on its byte bound: a count never holds a request up for long. */
export const COUNT_TIMEOUT_MS = 3_000;
/** How long a stopped request's count may take (stoppedInputOf): short, as its booking settles after it, and a host
 *  waits a little for a stopped turn's bookings before it books what is left at its hold. */
export const STOP_COUNT_TIMEOUT_MS = 1_000;
/** How long a stopped request's count may take when it was asked ahead, as the request left or its first answer came
 *  (countAheadOf): the stop then waits for it at most STOP_COUNT_TIMEOUT_MS more, so its booking still settles in time. */
export const COUNT_AHEAD_TIMEOUT_MS = 60_000;

/**
 * The exact input tokens of a request with body `body`, by its provider's own count (`policy.countInput`), plus its
 * margin; undefined (the request keeps its byte bound) when the policy has no counter, the upstream `origin` is not
 * the counter's own, or the count fails, times out or says no count. Never throws: a count is only ever a tighter bound.
 */
/** How a policy has a stopped request's input counted at its gateway (ProviderPolicy.countStoppedInput). */
export interface StoppedInputCounter {
  /** The counting endpoint's path for a request sent upstream at `path`; undefined: that request has none. */
  path(path: string): string | undefined;
  /** The body to count, from the request's as it was sent (the fields the endpoint takes). */
  body(body: Record<string, unknown>): Record<string, unknown>;
  /** The input tokens its answer says, only when the provider itself counted them; undefined otherwise (an estimate of
   *  the gateway's own, or no count), so a stop is never priced below its bound on a guess. */
  tokensOf(answer: unknown): number | undefined;
}

/**
 * The input tokens of a request its client stopped, counted at its upstream by `policy.countStoppedInput` (the request
 * sent at `path` with body `sent` and `headers`), or undefined: none to ask, or a count that failed, timed out or was
 * not its provider's. Each outcome is said, the count beside its bound. Never throws.
 */
export async function stoppedInputOf(policy: ProviderPolicy, origin: string, path: string, sent: string, headers: Record<string, string>, bound: number | undefined, fetch: typeof globalThis.fetch, say: (message: string, detail?: Record<string, unknown>) => void = () => {}, timeoutMs = STOP_COUNT_TIMEOUT_MS, signal?: AbortSignal): Promise<number | undefined> {
  const counter = policy.countStoppedInput;
  if (!counter) return undefined;
  const keeps = "the stop counts its input bound";
  try {
    const at = counter.path(path);
    if (at === undefined) return undefined;
    // Cut at its timeout, or when `signal` aborts (a count asked ahead for a request that was not stopped).
    const cut = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${origin}${at}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(counter.body(JSON.parse(sent) as Record<string, unknown>)), signal: cut });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      say(`model proxy (${policy.id}): the gateway's count of a stopped request's input answered ${response.status}; ${keeps}`, { bound: bound ?? null });
      return undefined;
    }
    const tokens = counter.tokensOf(await response.json());
    if (!Number.isSafeInteger(tokens) || tokens! <= 0) {
      say(`model proxy (${policy.id}): the gateway gave no provider count of a stopped request's input; ${keeps}`, { bound: bound ?? null });
      return undefined;
    }
    say(`model proxy (${policy.id}): a stopped request's input, counted by its provider through the gateway`, { tokens: tokens!, bound: bound ?? null });
    return tokens!;
  } catch (error) {
    if (signal?.aborted) return undefined;
    say(`model proxy (${policy.id}): the gateway's count of a stopped request's input failed; ${keeps}`, { bound: bound ?? null, error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

/**
 * A stopped request's count asked ahead (stoppedInputOf): `start` asks it once, the first time it is called (as the
 * request leaves on a gateway the host's configuration names, or as its first answer shows one), with its own longer
 * timeout (COUNT_AHEAD_TIMEOUT_MS) and quiet until it is used; `atStop` reads it, waiting at most `waitMs` from the stop
 * (asked then, within `waitMs`, where none was asked ahead), and says what the count said; `drop` cuts one no stop needs.
 * A count that came back with none keeps the bound, as one asked at the stop does. A count asked only after the stop had
 * a second at most, and a gateway's count of a long prompt can take longer: the stop then counted its whole input bound.
 */
export function countAheadOf(ask: (say: (message: string, detail?: Record<string, unknown>) => void, timeoutMs: number, signal?: AbortSignal) => Promise<number | undefined>, say: (message: string, detail?: Record<string, unknown>) => void, policyId: string, waitMs = STOP_COUNT_TIMEOUT_MS) {
  const cut = new AbortController();
  let ahead: Promise<number | undefined> | undefined;
  const heard: [string, Record<string, unknown> | undefined][] = [];
  return {
    start(): void {
      if (ahead || cut.signal.aborted) return;
      ahead = ask((message, detail) => void heard.push([message, detail]), COUNT_AHEAD_TIMEOUT_MS, cut.signal);
    },
    async atStop(): Promise<number | undefined> {
      if (!ahead) return ask(say, waitMs);
      let timer: NodeJS.Timeout | undefined;
      const late = Symbol("late");
      const got = await Promise.race([ahead, new Promise<typeof late>((resolve) => { timer = setTimeout(() => resolve(late), waitMs); })]);
      clearTimeout(timer);
      for (const [message, detail] of heard.splice(0)) say(message, detail);
      if (got === late) {
        cut.abort();
        say(`model proxy (${policyId}): the gateway's count of a stopped request's input, asked as it left, had not come back ${waitMs} ms after the stop; the stop counts its input bound`);
        return undefined;
      }
      return got;
    },
    drop(): void {
      cut.abort();
    },
  };
}

export async function countedInputOf(policy: ProviderPolicy, origin: string, body: Record<string, unknown>, headers: Record<string, string>, fetch: typeof globalThis.fetch, say: (message: string, detail?: Record<string, unknown>) => void = () => {}, timeoutMs = COUNT_TIMEOUT_MS, signal?: AbortSignal): Promise<number | undefined> {
  const counter = policy.countInput;
  if (!counter) return undefined;
  try {
    if (baseOf(counter.origin) !== origin) return undefined;
    // Cut at its timeout, or when `signal` aborts (its client went).
    const cut = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${origin}${counter.path}`, { method: "POST", headers: { ...counter.headers(headers), "content-type": "application/json" }, body: JSON.stringify(counter.body(body)), signal: cut });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      say(`model proxy (${policy.id}): the provider's token count answered ${response.status}; the request keeps its byte bound or its local count`);
      return undefined;
    }
    const tokens = counter.tokensOf(await response.json());
    const margin = counter.margin ? counter.margin(body) : 0;
    if (!Number.isSafeInteger(tokens) || tokens! < 0 || !Number.isSafeInteger(margin) || margin < 0) {
      say(`model proxy (${policy.id}): the provider's token count said no count; the request keeps its byte bound or its local count`);
      return undefined;
    }
    return tokens! + margin;
  } catch (error) {
    say(`model proxy (${policy.id}): the provider's token count failed; the request keeps its byte bound or its local count`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

/**
 * The local count of a request with body `body`, its margin included (`policy.countInputLocally`); undefined (the request
 * keeps its byte bound) when the policy has none, says none for this body, or its count throws or is not a whole number
 * of tokens. Never throws.
 */
export async function localInputOf(policy: ProviderPolicy, body: Record<string, unknown>, say: (message: string, detail?: Record<string, unknown>) => void = () => {}, sealedOf?: (content: string) => SealedAnswer | undefined, tally?: SealedTally): Promise<number | undefined> {
  if (!policy.countInputLocally) return undefined;
  try {
    const tokens = await policy.countInputLocally(body, sealedOf, tally);
    if (tokens === undefined) return undefined;
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new Error(`not a token count: ${String(tokens).slice(0, 40)}`);
    return tokens;
  } catch (error) {
    say(`model proxy (${policy.id}): the local token count failed; the request keeps its byte bound`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

/** Start a session's model proxy on the loopback interface, admitting `key`. */

/** `sent` with the policy's gateway fields (ProviderPolicy.gatewayFields) added beside the body's own, read from the body
 *  as it leaves; `sent` itself when the policy has none for it, or they cannot be read (reported), so a gateway's hint
 *  never stops a request. A key the body has already is never replaced. */
export function withGatewayFields(policy: ProviderPolicy, sent: string, say: (message: string, detail?: Record<string, unknown>) => void = () => {}): string {
  if (!policy.gatewayFields) return sent;
  try {
    const body: unknown = JSON.parse(sent);
    if (typeof body !== "object" || body === null || Array.isArray(body)) return sent;
    const fields = policy.gatewayFields(body as Record<string, unknown>);
    if (fields === undefined) return sent;
    const added = Object.entries(fields).filter(([key]) => !Object.prototype.hasOwnProperty.call(body, key));
    return added.length ? JSON.stringify({ ...(body as Record<string, unknown>), ...Object.fromEntries(added) }) : sent;
  } catch (error) {
    say(`model proxy (${policy.id}): the gateway's fields could not be added; the body leaves without them`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return sent;
  }
}
/**
 * The most input tokens a request with body `sent` (the body `apply` returned, as it is sent) can be billed for: its UTF-8
 * byte count, plus the input the policy says the provider adds that the body does not carry. A provider's tokenizer is a
 * byte-level BPE, whose every token covers at least one byte of what it encodes, so the text the body carries can never
 * be more tokens than bytes, however dense (CJK, emoji, base64). It is not an average of characters per token, which
 * undercounts dense text. Undefined, never 0, when the policy says the body has no bound (its undefined) or its figure
 * cannot be read (a throw, or no count, which is reported): the input is then unmeasured.
 */
export function inputTokensMaxOf(policy: ProviderPolicy, body: Record<string, unknown>, sent: string, say: (message: string, detail?: Record<string, unknown>) => void = () => {}): number | undefined {
  try {
    // Only a policy with no hook adds nothing. A hook's undefined is its word that the body has no bound: unmeasured,
    // never 0, and no failure to report. Anything else that is not a count (null, a throw) is reported, and unmeasured too.
    const overhead: unknown = policy.serverInputOverhead ? policy.serverInputOverhead(body) : 0;
    if (overhead === undefined) return undefined;
    if (typeof overhead !== "number" || !Number.isSafeInteger(overhead)) throw new Error(`not a token count: ${String(overhead).slice(0, 40)}`);
    // Below 0 only by images' data the body carries (counted at what they are billed as instead): never past the bytes.
    const bound = Buffer.byteLength(sent, "utf8") + overhead;
    if (bound < 0) throw new Error(`the policy counted ${-overhead} more bytes as billed apart than the body's ${Buffer.byteLength(sent, "utf8")}`);
    return bound;
  } catch (error) {
    say(`model proxy (${policy.id}): the policy could not say what the provider adds to the body's input; its input is unmeasured`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

function readEarlyBooking(
  status: number | undefined, failedCode: string | undefined, answeredErrorRead: AnsweredErrorRead | undefined,
  asked: string, policy: Pick<ProviderPolicy, "id">, options: Pick<ModelProxyOptions, "price" | "providerError">,
  keptBody: () => string, wordsOf: (words: string) => string, say: NonNullable<ModelProxyOptions["log"]>,
) {
  let usage: ProxyUsage = { input: 0, output: 0, cacheRead: 0 };
  let usd: number | null = null;
  let own = false;
  let tableUsd: number | null | undefined;
  let erredIn: string | undefined;
  if (status === undefined) {
    // A request refused at connect never left: it costs nothing. Anything else may have reached the provider.
    if (isConnectCode(failedCode)) {
      usd = 0;
      own = true;
    }
  } else {
    // A provider's error answer was not a paid response: it costs nothing. But a gateway's 504 or 524 says only that
    // the gateway gave up: the provider was still at work, and bills it.
    // An error answer the host's route said its provider answered (ProviderAnsweredError): an answer that ended in its
    // error, in its words, at the cost the route read (stated, else its usage at the table's price), else unknown.
    if (answeredErrorRead !== undefined) {
      erredIn = wordsOf(providerErrorOf(keptBody()).words ?? "");
      const read = answeredErrorRead.usage;
      const counts = read ? [read.input, read.output, read.cacheRead, read.cacheWrite ?? 0] : [];
      if (read && counts.every((count) => Number.isSafeInteger(count) && count >= 0) && counts.some((count) => count > 0)) {
        usage = { input: read.input, output: read.output, cacheRead: read.cacheRead, ...(read.cacheWrite === undefined ? {} : { cacheWrite: read.cacheWrite }) };
        try {
          const priced = options.price?.(asked, usage);
          usd = typeof priced === "number" && Number.isFinite(priced) ? priced : null;
        } catch (error) {
          say(`model proxy (${policy.id}): the price could not be computed; the request is booked at an unknown cost`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
          usd = null;
        }
      }
      const stated = answeredErrorRead.usd;
      if (typeof stated === "number" && Number.isFinite(stated) && stated > 0) {
        tableUsd = usd;
        usd = stated;
        own = true;
      }
    }
    if (!isGatewayTimeout(status) && answeredErrorRead === undefined) {
      usd = 0;
      own = true;
      // What the provider said, told to the host (providerError): from the body as it was read, whole or its ends.
      // An answer that says no words is told too, its words empty: a 401's status alone says the credential was refused.
      // Its type is cut as its words are: a provider that echoes the credential as its error's code hands the host none.
      if (options.providerError) {
        const said = providerErrorOf(keptBody());
        const type = said.type ? wordsOf(said.type) : "";
        try {
          options.providerError({ status, words: said.words ? wordsOf(said.words) : "", ...(type ? { type } : {}) });
        } catch (error) {
          say(`model proxy (${policy.id}): providerError threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
      }
    }
  }
  return { usage, usd, own, tableUsd, erredIn };
}

function bookingEndOf(evidence: {
  seen: { readonly ok: boolean; readonly status: number } | undefined;
  answered: boolean;
  failedCode: string | undefined;
  routeAnsweredError: boolean;
  refusedIn: string | undefined;
  erredIn: string | undefined;
  filtered: boolean;
  usd: number | null;
  tableUsd: number | null | undefined;
  noUsage: boolean;
  stoppedByClient: boolean;
  streamed: number;
  /** The content of `streamed` as estimated tokens; undefined where no reader gives them. */
  written: number | undefined;
  hiddenTokens: number;
  reasonedBytes: number;
  contentSeen: boolean;
  openMs: number | undefined;
  wholeBody: boolean | undefined;
  rate: number;
  stopInput: InputRead | undefined;
  /** `stopInput` is a count asked at the gateway. */
  inputCounted: boolean;
  /** With no `stopInput`: of its input bound, what its provider was expected to read from its cache as it left. */
  stoppedCachedInput: number | undefined;
  /** Answered through a gateway that keeps no record of a stopped stream (gatewayKeepsNoStop): a stop counts what was
   *  seen of it, its input and its content, never reasoning it did not show nor the stop's allowance (booking.ts). */
  seenOnly: boolean;
}) {
  const {
    seen, answered, failedCode, routeAnsweredError, refusedIn, erredIn, filtered, usd, tableUsd, noUsage,
    stoppedByClient, streamed, written, hiddenTokens, reasonedBytes, contentSeen, openMs, wholeBody, rate, stopInput, stoppedCachedInput, inputCounted, seenOnly,
  } = evidence;
  // Only streamed answers contribute measured content. A whole JSON body keeps its budget and its hold.
  const bounded = openMs !== undefined && wholeBody !== true;
  const unseen = Math.max(0, hiddenTokens - reasonedBytes);
  // A millisecond more than the clock read keeps the bound above what could have streamed. Once content arrived,
  // use its measured bytes without adding part of the model's hidden reasoning budget.
  const unseenCounted = contentSeen ? 0 : bounded ? Math.min(unseen, Math.ceil((rate * (openMs + 1)) / 1000)) : unseen;
  const stoppedSeenOnly = stoppedByClient && usd === null && seenOnly;
  const stopped = stoppedByClient && usd === null ? {
    stoppedAfterBytes: streamed,
    ...(hiddenTokens > 0 && !stoppedSeenOnly ? {
      stoppedHiddenTokens: Math.min(hiddenTokens, reasonedBytes + unseenCounted),
      stoppedReasoningBytes: reasonedBytes,
    } : {}),
  } : {};
  const ended: Ended = refusedIn !== undefined ? { end: "nothing", label: "refused", reason: refusedIn }
    : stoppedByClient && usd === null ? { end: "stopped", streamedTokens: streamed + (stoppedSeenOnly ? 0 : unseenCounted), ...(written === undefined ? {} : { writtenTokens: written + (stoppedSeenOnly ? 0 : unseenCounted) }), ...(stopInput === undefined ? (stoppedCachedInput === undefined ? {} : { cachedInput: stoppedCachedInput }) : { input: stopInput, ...(inputCounted ? { inputCounted: true as const } : {}) }), ...(stoppedSeenOnly ? { seenOnly: true as const } : {}) }
    : !seen ? (isConnectCode(failedCode) ? { end: "nothing", label: "never_left" } : { end: "lost", label: "error_before" })
    : !seen.ok ? (routeAnsweredError ? { end: "answered", usd, label: "error" as const, reason: erredIn ?? "", ...(tableUsd === undefined ? {} : { tableUsd }) } : isGatewayTimeout(seen.status) ? { end: "lost", label: "gateway_timeout" } : { end: "nothing", label: "status" })
    : !answered && usd === null ? { end: "lost", label: "error_after", began: true }
    : { end: "answered", usd, ...(erredIn !== undefined ? { label: "error" as const, reason: erredIn } : filtered ? { label: "filtered" as const } : {}), ...(tableUsd === undefined ? {} : { tableUsd }), ...(usd === null && noUsage && bounded ? { streamedTokens: streamed + unseenCounted } : {}) };
  return { stopped, ended };
}

/** Downstream response writes and the timers that pace them and the upstream read. */
function downstreamOf(res: ServerResponse, stallMs: number, onStall: (reason: Error) => void) {
  /** Set once the provider sent nothing for `stallMs` and this proxy stopped the request (MODEL_STALLED). */
  let stalled = false;
  let stallTimer: NodeJS.Timeout | undefined;
  /** Set once the client was sent the provider's event stream (a 200 one): a stall after is told as its last event. */
  let eventStream = false;
  /** The keepalive's timer (keepAlive), and whether a write is waiting on the client. */
  let keepaliveTimer: NodeJS.Timeout | undefined;
  let writing = false;
  /** Starts the keepalive again: after KEEPALIVE_MS with nothing written to the client of an event stream, it is
   *  written a keepalive comment, only between two events (eventClose: nothing to close) and never during a write, and
   *  again each KEEPALIVE_MS on. The timer holds no process open: the proxy's server does while it listens, and a
   *  closed proxy has no client left to write to. */
  const keepAlive = (): void => {
    clearTimeout(keepaliveTimer);
    if (!eventStream) return;
    keepaliveTimer = setTimeout(() => {
      if (res.destroyed || res.writableEnded || stalled) return;
      if (!writing && eventClose(sentEnd) === "") res.write(KEEPALIVE);
      keepAlive();
    }, KEEPALIVE_MS);
    keepaliveTimer.unref();
  };
  /** Whether the bound runs: from the request's leaving to its answer's end, but for each wait on its client. */
  let stallRuns = false;
  /** Starts the stall bound again: as the request leaves, as its answer's headers come, and after each piece of the
   *  answer the client has taken. A wait on a client that reads slowly is the client's, never counted. The timer holds
   *  no process open: the proxy's server does while it listens, and close() has already stopped every request, so a
   *  provider that never ends a stopped answer delays its host's exit by nothing. */
  const waitProvider = (): void => {
    clearTimeout(stallTimer);
    stallRuns = true;
    stallTimer = setTimeout(() => {
      stalled = true;
      onStall(new Error(stalledWords(stallMs)));
    }, stallMs);
    stallTimer.unref();
  };
  /** Stops the bound while the client is written a piece (its wait is its own), or at the answer's end. */
  const holdStall = (): void => {
    clearTimeout(stallTimer);
    stallRuns = false;
  };
  /** A host route's word that its provider sent something the route holds back (a translation that sends a thinking
   *  block whole at its end, or a reply it reads whole): the provider is not silent, so the bound starts again, unless
   *  it is held for the client. ProviderHeard. */
  const heard: ProviderHeard = () => {
    if (stallRuns && !stalled) waitProvider();
  };
  /** The last characters the client was written: whether it stands between two events, for the stall's own event. */
  let sentEnd = "";
  /** Bytes of the answer queued to the client, excluding keepalives. */
  let sentBytes = 0;

  const write = async (out: string): Promise<void> => {
    if (!out || res.destroyed) return;
    const bytes = Buffer.from(out, "utf8");
    sentBytes += bytes.byteLength;
    sentEnd = (sentEnd + out).slice(-4);
    // A client that reads slowly holds the provider back: nothing more is read until what was written drains.
    if (!res.write(bytes)) {
      writing = true;
      // One wait, and nothing left behind: whichever comes first takes both listeners off.
      await new Promise<void>((resolve) => {
        const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
        res.on("drain", done);
        res.on("close", done);
      });
      writing = false;
    }
    keepAlive();
  };

  return {
    get stalled() { return stalled; },
    get sentBytes() { return sentBytes; },
    eventSuffix: () => eventClose(sentEnd),
    startKeepAlive: (events: boolean) => {
      eventStream = events;
      keepAlive();
    },
    stopKeepAlive: () => clearTimeout(keepaliveTimer),
    holdStall,
    waitProvider,
    heard,
    write,
  };
}

type MeasureLog = NonNullable<ModelProxyOptions["log"]>;

/** Read the body's limits before counting or taking a note. Undefined input means the cap has no worst-case bound. */
/** What the session's records say its model writes at most (ModelProxyHooks.outputMost): a request's least output is
 *  taken from it until this process has read more itself. Nothing where the host or the policy cannot say. */
function recordedOutputMost(hooks: ModelProxyHooks, policy: ProviderPolicy, body: Record<string, unknown>, model: string, conversation: string | undefined, say: (message: string, extra?: Record<string, unknown>) => void): number | undefined {
  if (!hooks.outputMost) return undefined;
  try {
    const thread = policy.conversationOf?.(body);
    const most = hooks.outputMost(model, { ...(conversation === undefined ? {} : { conversation }), ...(typeof thread === "string" ? { thread } : {}) });
    return typeof most === "number" && Number.isSafeInteger(most) && most > 0 ? most : undefined;
  } catch (error) {
    say(`model proxy (${policy.id}): the recorded answers could not be read; the request's least output is its effort's`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

/** The input bound the session's last recorded answer gives a request (ModelProxyHooks.lastAnswered,
 *  ProviderPolicy.inputAfterMark), for a process with no answer of its own yet. Undefined: its other bounds stand. */
function recordedInputAfter(hooks: ModelProxyHooks, policy: ProviderPolicy, body: Record<string, unknown>, model: string, conversation: string | undefined, say: MeasureLog): { tokens: number; by: "recorded" | "recorded_prompt_changed"; cache?: RecordedCache } | undefined {
  if (!hooks.lastAnswered || !policy.inputAfterMark) return undefined;
  try {
    const thread = policy.conversationOf?.(body);
    const recorded = hooks.lastAnswered(model, { ...(conversation === undefined ? {} : { conversation }), ...(typeof thread === "string" ? { thread } : {}) });
    const after = recorded && policy.inputAfterMark(recorded, body);
    if (after === undefined) return undefined;
    const count = typeof after === "object" && after !== null ? after.atMost : after;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error(`not a token count: ${String(count).slice(0, 40)}`);
    if (typeof after === "object") return { tokens: count, by: "recorded_prompt_changed" };
    // The conversation goes on whole under the same prompt, so what that answer left in the cache is read again while warm.
    const cached = policy.cachedAfterRecord ? policy.cachedAfterRecord(recorded!) : recorded!.cached;
    const { at } = recorded!;
    const until = (at ?? Number.NaN) + CACHE_WARM_MS;
    return { tokens: count, by: "recorded", ...(cached !== undefined && Number.isSafeInteger(cached) && cached > 0 && until > Date.now() ? { cache: { tokens: cached, until } } : {}) };
  } catch (error) {
    say(`model proxy (${policy.id}): the bound from the recorded answer failed; the request keeps its bound`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

/** What tells a later process's request that carries this one whole (ProviderPolicy.inputMark). Never breaks a request. */
function inputMarkOf(policy: ProviderPolicy, body: Record<string, unknown>, say: MeasureLog): InputMark | undefined {
  try {
    return policy.inputMark?.(body);
  } catch (error) {
    say(`model proxy (${policy.id}): the request's mark could not be made; a later process counts without it`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    return undefined;
  }
}

function initialMeasurement({ policy, body, sent, measuring, ownModel, reasoningMost, say }: {
  policy: ProviderPolicy;
  body: Record<string, unknown>;
  sent: string;
  measuring: boolean;
  ownModel: boolean;
  reasoningMost: () => number | undefined;
  say: MeasureLog;
}) {
  let inputTokensMax = measuring ? inputTokensMaxOf(policy, body, sent, say) : undefined;
  /** Its byte bound, kept: a note adds to the bound what it adds to this. */
  const byteBound = inputTokensMax;
  // What the body asks for at most, and the least it may be limited to, as the policy reads them. One the policy cannot
  // read leaves the request's worst case unknown: its input is unmeasured.
  const figure = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined);
  let outputTokensAsked: number | undefined;
  let outputTokensLeast: number | undefined;
  /** The same with none of the session's reasoning seen. */
  let outputTokensLeastAlone: number | undefined;
  /** The effort the body names (the policy's `effortOf`): words only, never a figure, so one it cannot read is none. */
  let effort: string | undefined;
  try {
    const named = policy.effortOf?.(body);
    effort = typeof named === "string" && named.length > 0 && named.length <= 32 ? named : undefined;
  } catch {
    effort = undefined;
  }
  /** The reasoning a stop of this request leaves unseen (the policy's `reasoningHidden`), in tokens. */
  let hiddenTokens = 0;
  /** The content and the reasoning the client was sent, by the policy's reading of each event (content: text,
   *  reasoning and tool arguments; reasoning: what of its reasoning streamed). */
  const sentOf = eventCounter({ content: policy.contentBytesOf?.bind(policy), reasoning: policy.reasoningBytesOf?.bind(policy), tokens: policy.contentTokensOf?.bind(policy) });
  try {
    outputTokensAsked = figure(policy.outputAsked?.(body));
    const most = ownModel ? reasoningMost() : undefined;
    outputTokensLeast = figure(ownModel ? policy.outputLeast?.(body, { most }) : policy.outputLeast?.(body));
    outputTokensLeastAlone = most === undefined ? outputTokensLeast : figure(policy.outputLeast?.(body));
    hiddenTokens = figure(policy.reasoningHidden?.(body)) ?? 0;
  } catch (error) {
    say(`model proxy (${policy.id}): the policy could not read the body's output; its worst case is unmeasured`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    inputTokensMax = undefined;
  }
  // What it may charge beside its tokens (a hosted tool's per-use fees), held with them. One the policy cannot bound
  // leaves its worst case unknown, as an unmeasured input does.
  let feeUsd = 0;
  try {
    const fee = policy.feeMaxUsd ? policy.feeMaxUsd(body) : 0;
    if (figure(fee) === undefined) throw new Error(`no bound on its fees (${String(fee)})`);
    feeUsd = fee;
  } catch (error) {
    say(`model proxy (${policy.id}): the request's fees have no bound; its worst case is unmeasured`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    inputTokensMax = undefined;
  }
  return { inputTokensMax, byteBound, outputTokensAsked, outputTokensLeast, outputTokensLeastAlone, effort, hiddenTokens, sentOf, feeUsd };
}

/** Read the earlier measured request for this conversation and any tighter input bound it gives. */
function earlierMeasurement({ policy, route, body, host, asked, measuring, counted, inputTokensMax, billed, say }: {
  policy: ProviderPolicy;
  route: ProxyRoute;
  body: Record<string, unknown>;
  host: string | undefined;
  asked: string;
  measuring: boolean;
  counted: number | undefined;
  inputTokensMax: number | undefined;
  billed: ReadonlyMap<string, BilledRequest>;
  say: MeasureLog;
}) {
  // A request its provider did not count that carries an earlier one the provider billed (a session's next step, on a
  // model no local count reads: Claude through a gateway): its input bound is that bill and the bytes it adds
  // (policy.inputAfter), when that is below its bound so far.
  // The session's last billed request on this model, of this request's conversation where the policy names one.
  let billedKey = asked;
  // Read only for a measured request: an unmeasured one neither reads nor keeps a billed body.
  if (measuring) try {
    const conversation = host === undefined ? policy.conversationOf?.(body) : undefined;
    if (typeof conversation === "string") billedKey = `${asked}\u0000${conversation}`;
  } catch (error) {
    say(`model proxy (${policy.id}): the request's conversation could not be read; the model's last bill is read`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
  }
  const earlier = billed.get(billedKey);
  let lowerBound: number | undefined;
  /** What the policy reports of a bound read from an earlier bill (policy.inputAfterParts), for its log line. */
  let afterParts: Readonly<Record<string, number>> | undefined;
  if (counted === undefined && !route.free && inputTokensMax !== undefined && earlier && policy.inputAfter) {
    try {
      const after = policy.inputAfter(earlier, body);
      if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new Error(`not a token count: ${String(after).slice(0, 40)}`);
      if (after !== undefined && after < inputTokensMax) {
        lowerBound = after;
        try {
          afterParts = policy.inputAfterParts?.(earlier, body);
        } catch {
          /* only a log line's numbers: the bound stands */
        }
      }
    } catch (error) {
      say(`model proxy (${policy.id}): the bound from the earlier billed request failed; the request keeps its bound`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }
  return { billedKey, earlier, lowerBound, afterParts };
}

/** Read what retrying may add and how much of the existing bound may be read from cache. */
function retryAndCacheMeasurement({ policy, route, body, host, answering, earlier, inputTokensMax, clock, say }: {
  policy: ProviderPolicy;
  route: ProxyRoute;
  body: Record<string, unknown>;
  host: string | undefined;
  answering: boolean;
  earlier: BilledRequest | undefined;
  inputTokensMax: number | undefined;
  clock: () => number;
  say: MeasureLog;
}) {
  // What the client's next request adds to this one's input when the cap refuses it for room and the client asks again
  // (policy.againOf), read from the body its client sent: the turn's own request's alone.
  let inputTokensAgain: number | undefined;
  if (!route.free && host === undefined && answering && policy.againOf) {
    try {
      const grows = policy.againOf(body);
      if (grows !== undefined && (!Number.isSafeInteger(grows) || grows < 0)) throw new Error(`not a token count: ${String(grows).slice(0, 40)}`);
      inputTokensAgain = grows;
    } catch (error) {
      say(`model proxy (${policy.id}): what asking again adds could not be read; a refusal names the cap that sends this request`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }
  // Of its input bound, what its provider is expected to read from its cache (policy.cachedAfter): the earlier billed
  // request it carries whole left that much in the cache, within CACHE_WARM_MS of its answer. Handed to the host, whose
  // cap prices it at the cache-read rate where it prices "expected" (kernel/cap price.ts); never a bound, so the input
  // bound above stays as it is. Only the harness's own request on its model: a host's (`host`) is never in `billed`.
  let inputTokensCached: number | undefined;
  let inputTokensCachedUntil: number | undefined;
  const age = earlier?.at === undefined ? undefined : clock() - earlier.at;
  if (!route.free && host === undefined && inputTokensMax !== undefined && earlier && policy.cachedAfter && age !== undefined && age >= 0 && age < CACHE_WARM_MS) {
    try {
      const cached = policy.cachedAfter(earlier, body);
      if (cached !== undefined && (!Number.isSafeInteger(cached) || cached < 0)) throw new Error(`not a token count: ${String(cached).slice(0, 40)}`);
      if (cached !== undefined && cached > 0) {
        inputTokensCached = Math.min(cached, inputTokensMax);
        // The host may admit it later (a wait for room under the run's cap): from then it prices the request uncached.
        inputTokensCachedUntil = Date.now() + (CACHE_WARM_MS - age);
      }
    } catch (error) {
      say(`model proxy (${policy.id}): the cache expected from the earlier billed request failed; the request is priced uncached`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  }
  return { inputTokensAgain, inputTokensCached, inputTokensCachedUntil };
}

type RequestBody = { readonly body: Record<string, unknown>; readonly sent: string };

/** Prepare the note on the same bounds that admission reads. Keep the plain request for a ticket that drops the note. */
function prepareNote({
  policy, hooks, asked, eligible, body, sent, measuring, byteBound, inputTokensMax, inputTokensCached,
  inputTokensCachedUntil, outputTokensAsked, outputTokensLeast, recorded, taken, say,
}: {
  policy: ProviderPolicy;
  hooks: ModelProxyHooks;
  asked: string;
  eligible: boolean;
  body: Record<string, unknown>;
  sent: string;
  measuring: boolean;
  byteBound: number | undefined;
  inputTokensMax: number | undefined;
  inputTokensCached: number | undefined;
  inputTokensCachedUntil: number | undefined;
  outputTokensAsked: number | undefined;
  outputTokensLeast: number | undefined;
  /** What the request's record would keep of its size and where it was asked (NoteRequest). */
  recorded: Pick<NoteRequest, "inputSize" | "inputByProvider" | "conversation" | "thread" | "cachedByRecord">;
  taken: { note?: string };
  say: MeasureLog;
}) {
  if (!eligible || !policy.addNote || !hooks.note) return undefined;
  const note = hooks.note(asked, {
    ...(inputTokensMax === undefined ? {} : { inputTokensMax }),
    ...(inputTokensCached === undefined ? {} : { inputTokensCached, ...(inputTokensCachedUntil === undefined ? {} : { inputTokensCachedUntil }) }),
    ...(outputTokensAsked === undefined ? {} : { outputTokensAsked }),
    ...(outputTokensLeast === undefined ? {} : { outputTokensLeast }),
    ...recorded,
  });
  if (!note) return undefined;
  // Until admission takes it, the request wrapper returns the note if the request leaves.
  taken.note = note;
  try {
    const withNote = policy.addNote(body, note);
    const withNoteSent = JSON.stringify(withNote);
    let inputTokensMaxWithoutNote: number | undefined;
    // A host with a cap adds the note's byte growth to the bound it already measured.
    if (measuring) {
      const grown = inputTokensMaxOf(policy, withNote, withNoteSent, say);
      if (grown === undefined || byteBound === undefined || grown < byteBound) throw new Error("the body with the note could not be measured");
      if (inputTokensMax !== undefined) {
        inputTokensMaxWithoutNote = inputTokensMax;
        inputTokensMax += grown - byteBound;
      }
    }
    return { body: withNote, sent: withNoteSent, plainPair: { body, sent }, inputTokensMax, inputTokensMaxWithoutNote };
  } catch (error) {
    say(`model proxy (${policy.id}): the host's note could not be placed; the request goes without it`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    // Clear the wrapper's copy before invoking the hook, which can throw.
    taken.note = undefined;
    try { hooks.noteReturned?.(note); } catch { /* the host's to say */ }
    return undefined;
  }
}

export async function startModelProxy(options: ModelProxyOptions, key: string): Promise<ModelProxy> {
  const { policy, hooks, model } = options;
  if (!key) throw new Error("agentrun-kernel: a model proxy needs the session's key");
  const wrongHeaders = hostHeaderProblems(options.headers);
  if (wrongHeaders.length) throw new Error(`agentrun-kernel: ${wrongHeaders.join("; ")}`);
  policy.prepare?.();
  const hostHeaders = { ...options.headers };
  const forward = options.fetch ?? fetch;
  const origin = baseOf(options.origin);
  /** AgentRun's app attribution, on a proxy whose upstream is OpenRouter's and on no other (openrouter-attribution.ts).
   *  Not the host's headers: no error is cut for echoing its public values. */
  const attribution = onOpenRouter(origin) ? openRouterAttribution() : {};
  /** Whether each answer states what it cost in its usage (`statesUsageCost`): read as the request's reported figure when
   *  no header gave one, the price's figure kept beside it. */
  const costStated = statesUsageCost(origin);
  const refusedStatus = policy.refusedStatus ?? 400;
  const stallMs = options.stallMs ?? MODEL_STALL_MS;
  /** Why the turn's answer stopped, once the harness was told (onCut, onFiltered, onFinal): the session's answer requests are
   *  refused, unsent and unbooked, until it opens its next turn (openTurn). A client that asks again (Codex retries an
   *  incomplete stream) is never paid for, whether or not the harness's own stop beat it. */
  let stopTold: string | undefined;
  const brokenCalls = brokenCallCount();
  /** The conversations one of whose requests carried the host's note to the provider. */
  const noteSent = new Set<string | undefined>();
  /** The conversations whose last request the provider answered 400, each with whether a request before that one had
   *  carried the host's note: said once its client asks again. */
  const answered400 = new Map<string | undefined, boolean>();
  const inflight = new Set<AbortController>();
  /** The run's requests at the gateway, whose refusal of its key waits for the others open there (ask-again.ts). */
  const atGateway = askLineOf(hooks);
  /** The requests taken and not yet answered to their end, each from its arrival (onInflight). */
  let taking = 0;
  let takingOwn = 0;
  /** The host's count of them, which must never break a request. */
  const tellInflight = () => {
    try { options.onInflight?.(taking, takingOwn); } catch { /* the host's count failed; the request goes on */ }
  };
  /** By model, the last request whose answer reported what its whole input billed: the body it was sent with, that
   *  count, the part of it read from and written to the cache, and when it was read (`policy.inputAfter` bounds a later
   *  request by it; `policy.cachedAfter` says what of a later request its provider is expected to read from the cache). */
  const billed = new Map<string, BilledRequest>();
  /** The sealed reasoning of the answers this proxy read, for the local count (`policy.sealedIn`). */
  const sealed = sealedMemory();
  /** The longest event read for its sealed reasoning, which runs past the usage window at a high effort. */
  const SEALED_EVENT_MAX = 2 * 1024 * 1024;
  /** The most conversations kept a billed request for: the oldest is let go past it. */
  const BILLED_KEPT = 16;
  /** The session's requests on its own model this proxy admitted, numbered from 1 for the input bound's log line. */
  let ownRequests = 0;
  const clock = options.now ?? Date.now;
  /** The most reasoning tokens one answer of the session's model reported in this run (ProxyUsage.reasoning): a later
   *  request's least output is read from it (`policy.outputLeast`). Only the session's own answers, never a side call's or
   *  the host's. */
  let reasoningMost: number | undefined;
  /** The requests whose answer the provider stopped on its content filter, read on for their usage, each until booked. */
  const draining = new Map<AbortController, Promise<void>>();
  /** Set by close(): nothing is admitted or sent after it. */
  let closing = false;
  /** The side keys minted (sideKey), each with its label. */
  const sideKeys = new Map<string, string>();
  /** The label of the side key `sent`, compared in constant time against each minted one; undefined for any other. */
  const sideOf = (sent: string): string | undefined => {
    let found: string | undefined;
    for (const [label, minted] of sideKeys) if (sameKey(sent, minted)) found = label;
    return found;
  };

  /** With `peers`: the session's processes (admitProcess), each pinned once read, and the connections already checked. */
  // `off`: no check at all, as if the host named no peers.
  const peers = options.peers?.mode === "off" ? undefined : options.peers;
  const peerCheck = peers !== undefined && (await peerCheckable());
  // Enforcing on Linux, a /proc the check can't read is refused, not passed over. Log-only, the check is off (said below).
  if (peers?.mode === "enforce" && !peerCheck && process.platform === "linux") throw new Error(PROC_UNREADABLE);
  const pins: Promise<ProcessPin | undefined>[] = [];
  const checked = new WeakMap<Socket, Promise<boolean>>();
  const accepted = new WeakMap<Socket, string | undefined>();
  const uid = process.getuid?.() ?? -1;
  /** Whether the client of `req` may send the session's key: checked, and a refusal logged, once per connection. Under
   *  `log` every connection is admitted at once: the check runs, and its line is said when its verdict lands, after its
   *  request may have been sent on; only the end of the answer, `res`, waits for it. */
  const fromSession = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    if (!peerCheck || !peers) return true;
    const { mode, runUid } = peers;
    const socket = req.socket;
    let admitted = checked.get(socket);
    if (!admitted) {
      admitted = (async () => {
        const own = (await Promise.all(pins)).filter((pin): pin is ProcessPin => pin !== undefined);
        const verdict: PeerVerdict = socket.localPort === undefined || socket.remotePort === undefined || !socket.localAddress || !socket.remoteAddress
          ? { ok: false, step: "inode-not-found", holders: [], unknown: [] }
          : await peerOf({ socket: accepted.get(socket), proxy: { address: socket.localAddress, port: socket.localPort }, client: { address: socket.remoteAddress, port: socket.remotePort } }, own, uid, runUid ?? uid)
            .catch((): PeerVerdict => ({ ok: false, step: "inode-not-found", holders: [], unknown: [] }));
        const outcome = peerOutcome(verdict, mode);
        if (outcome === "admitted") return true;
        // One line per connection: the outcome and its step, and what /proc said (say adds the session). No key, no header,
        // no body.
        say(outcome === "unattributed"
          ? `model proxy (${policy.id}): admitted the session's key from a process the check can't name (${verdict.step})`
          : `model proxy (${policy.id}): ${outcome === "refused" ? "refused" : "would refuse"} the session's key from a process that is not the session's (${verdict.step})`, {
          event: "model_proxy.peer", verdict: outcome, reason: verdict.step,
          ...(verdict.inode !== undefined ? { inode: verdict.inode } : {}), ...(verdict.uid !== undefined ? { uid: verdict.uid } : {}),
          holders: await Promise.all(verdict.holders.map(holderNote)),
          ...(verdict.childChecks ? { childChecks: verdict.childChecks } : {}),
          // Each unknown process and the host by their parent and name (/proc/<pid>/stat and comm, which a process that
          // hides its files still shows), so the line places them: never their command line or environment.
          ...(verdict.unknown.length > 0 ? { unknown: await Promise.all(verdict.unknown.map(holderNote)) } : {}),
          ...(verdict.host ? { host: await Promise.all(verdict.host.map(holderNote)) } : {}),
          ...(verdict.rescans !== undefined ? { rescans: verdict.rescans } : {}),
        });
        return outcome !== "refused";
      })();
      checked.set(socket, admitted);
    }
    if (mode === "enforce") return admitted;
    // Log-only, nothing waits for the verdict (it never refuses) but the answer's end: its head and its stream go out at
    // once, its last bytes and its close once the verdict is in. A client that exits as soon as it has its answer is still
    // there when its socket is read, so the line names it.
    endAfter(res, admitted);
    return true;
  };

  /** The host's log, which must never break a request (a throw from it is dropped). Every line names the session the
   *  host named (`peers.session`, under any peer mode, `off` included): a runner holds many sessions' proxies in one
   *  process, and a line without it can't be told from another run's. */
  const sessionNamed = options.peers?.session;
  const say = (message: string, detail?: Record<string, unknown>) => {
    try { options.log?.(message, sessionNamed === undefined ? detail : { ...detail, session: sessionNamed }); } catch { /* the host's log failed; the request goes on */ }
  };
  /** Takes the recorded answers' sealed reasoning over, once, before the first request is counted by it. */
  let sealedRead = false;
  const readSealed = () => {
    if (sealedRead) return;
    sealedRead = true;
    try {
      for (const { hashes, outputTokens } of hooks.sealedAnswers?.() ?? []) sealed.keep(hashes, outputTokens);
    } catch (error) {
      say(`model proxy (${policy.id}): the recorded sealed reasoning could not be read; it counts at its bytes`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  };
  /** `code`: the refusal's own code, when it has one (the run's spend cap: `spend_cap_reached`), in the body beside the
   *  message, so a reader tells the proxy's refusal by its fields, never by its words. */
  const refuse = (res: ServerResponse, status: number, message: string, req?: IncomingMessage, code?: string, unlisted?: readonly string[]) => {
    // Every refusal is reported, so a client that calls something the table does not hold is seen, not silently refused.
    // The client's user-agent names who called: the session's own harness, or another local process that found the port.
    const agent = req?.headers["user-agent"];
    say(`model proxy (${policy.id}): refused`, {
      status, method: String(req?.method ?? "").slice(0, 16), path: String(req?.url ?? "").slice(0, 200), ...(code ? { code } : {}), reason: message.slice(0, 200),
      ...(unlisted?.length ? { unlisted: unlistedNames(unlisted) } : {}),
      ...(typeof agent === "string" && agent ? { userAgent: agent.slice(0, 120) } : {}),
    });
    // Only the typed admission refusal supplies this code to refuse(). Upstream replies use the relay below.
    res.writeHead(status, { "content-type": "application/json", connection: "close", ...(code === SPEND_CAP_REACHED ? { [REQUEST_OUTCOME_HEADER]: "cap" } : {}) });
    res.end(JSON.stringify({ error: { message, type: "agentrun_proxy", ...(code ? { code } : {}) } }));
  };

  /** Tells the harness, which ends its turn in `message` (onFinal). */
  const tellFinal = (message: string, code: string) => {
    try {
      options.onFinal?.(message, code);
    } catch (error) {
      say(`model proxy (${policy.id}): onFinal threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
  };

  /** Serves one request. A note it took and did not bring to its admission (it left before `beforeRequest`: a body with
   *  the note that could not be serialized, an error) is given back to the host then, however it left, so the next
   *  request can take it at once. A request is counted before it takes one, so a client that goes while its request is
   *  counted never holds the note. From its admission on the note is the admission's: given back by its refusal, else held by the
   *  request until its end (afterRequest), which tells it if answered and gives it back if not. */
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const taken: { note?: string } = {};
    const own = options.ofSubagent?.(req.headers) === true ? 0 : 1;
    taking += 1;
    takingOwn += own;
    tellInflight();
    try {
      await serveRequest(req, res, taken);
    } finally {
      taking -= 1;
      takingOwn -= own;
      tellInflight();
      if (taken.note !== undefined) {
        const note = taken.note;
        taken.note = undefined;
        try {
          hooks.noteReturned?.(note);
        } catch (error) {
          say(`model proxy (${policy.id}): the host's note could not be given back`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
      }
    }
  };
  const serveRequest = async (req: IncomingMessage, res: ServerResponse, taken: { note?: string }) => {
    // A request refused before its body is read is drained, so its client gets the answer instead of a reset.
    res.once("finish", () => { if (!req.complete) req.resume(); });
    let route: ProxyRoute;
    let query: string;
    try { ({ route, query } = matchRoute(policy.routes, req.method ?? "", req.url ?? "")); } catch (error) {
      // Without the key every request that is not a local route gets the same answer, so the table can't be mapped.
      if (!sameKey(policy.keyOf(req.headers), key)) return refuse(res, 401, "this session's key is required", req);
      const e = error as ProxyRefusal;
      return refuse(res, e.status ?? 403, e.message, req);
    }
    // A local route forwards nothing. One that answers only a status needs no key: a client's connectivity check (the
    // Claude Agent CLI's `HEAD /api/hello`) is sent without one. One that answers a body says something of the session
    // (its model, to Goose's `GET /v1/models`), so it takes a key as every other route does.
    if (route.local !== undefined) {
      if (route.localJson === undefined) {
        res.writeHead(route.local, { "content-length": "0" });
        return res.end();
      }
      const sent = policy.keyOf(req.headers);
      if (!sameKey(sent, key) && sideOf(sent) === undefined) return refuse(res, 401, "this session's key is required", req);
      if (sameKey(sent, key) && !(await fromSession(req, res))) return refuse(res, 403, NOT_THE_SESSION, req);
      res.writeHead(route.local, { "content-type": "application/json", "content-length": String(Buffer.byteLength(route.localJson)) });
      return res.end(route.localJson);
    }
    // The session's key (the harness's requests), or a side key the host holds (its own, labelled).
    const sentKey = policy.keyOf(req.headers);
    const host = sameKey(sentKey, key) ? undefined : sideOf(sentKey);
    if (host === undefined && !sameKey(sentKey, key)) return refuse(res, 401, "this session's key is required", req);
    // The session's key, from a process of the session's: another process of the same user can read it in the harness's
    // environment, so the key alone is not the session. Enforced, the check runs while the body is read and read by the
    // policy, and is awaited before the provider's credential is read: a request it refuses reads no credential and sends
    // nothing, not even its count.
    const admitted = host === undefined ? fromSession(req, res) : undefined;
    /** A refusal before the verdict is awaited: a client the check refuses is told only that. */
    const refuseChecked = async (status: number, message: string, unlisted?: readonly string[]) =>
      admitted !== undefined && !(await admitted) ? refuse(res, 403, NOT_THE_SESSION, req) : refuse(res, status, message, req, undefined, unlisted);
    // The conversation its client names for it, told to the host with its admission; no header sent on carries it.
    let conversation = conversationLabel(req.headers[CONVERSATION_HEADER]);
    let ofChild = false;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      if (size > (policy.fit ? MAX_READ_FITTED : MAX_BODY)) return refuseChecked(413, "the body is too large");
      chunks.push(chunk as Buffer);
    }
    let body: Record<string, unknown>;
    /** The body as its client sent it, parsed: what a refusal of the policy's is told with (onRefused). */
    let sentBody: unknown;
    const headers: Record<string, string> = { "content-type": "application/json" };
    const context: ProxyRequestContext = { ...(host === undefined ? {} : { host }), headers: req.headers };
    try {
      sentBody = parseStrict(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      body = await policy.apply(sentBody, route, context);
      if (host === undefined && conversation === undefined) {
        const child = policy.conversationFrom?.(body, context);
        conversation = conversationLabel(child);
        ofChild = child !== undefined;
        if (ofChild && conversation === undefined) throw new ProxyRefusal(400, "the request names its conversation by no id");
      }
      // The listed headers, as the policy keeps them (or refuses them), before the runner is asked.
      for (const name of route.headers ?? []) {
        const value = req.headers[name.toLowerCase()];
        const kept = typeof value === "string" ? (policy.header ? policy.header(name, value) : value) : undefined;
        if (kept !== undefined) headers[name] = kept;
      }
    } catch (error) {
      const e = error as ProxyRefusal;
      const status = e instanceof ProxyRefusal ? e.status : 400;
      const message = e instanceof ProxyRefusal ? e.message : "the body was refused";
      // The session's own request alone, once the peer check admitted it: another process that read the key ends nothing.
      if (options.onRefused && admitted !== undefined && (await admitted)) {
        try {
          options.onRefused({ status, message, body: sentBody });
        } catch (thrown) {
          say(`model proxy (${policy.id}): onRefused threw`, { error: String((thrown as Error)?.message ?? thrown).slice(0, 200) });
        }
      }
      return refuseChecked(status, message, e instanceof ProxyRefusal ? e.unlisted : undefined);
    }
    /** `headers` as `kept` has them, in place: the request is sent from this object. */
    const keepHeaders = (kept: Readonly<Record<string, string>>) => {
      for (const name of Object.keys(headers)) delete headers[name];
      Object.assign(headers, kept);
    };
    const { optional } = options;
    if (optional && await optional.wasRefused(conversation)) {
      const left = optional.without(body, headers);
      if (left) {
        body = left.body;
        keepHeaders(left.headers);
      }
    }
    // The body cut by the host (ModelProxyHooks.cutRequest) before anything reads it: what it is measured, counted, noted
    // and booked on below is what is sent. A cut that fails refuses the request unsent, in words that carry none of it.
    if (hooks.cutRequest) {
      let heldHeader: string | undefined;
      try {
        body = cutBody(body, hooks.cutRequest) as Record<string, unknown>;
        // A listed header the client sent (a version, an accept) is the client's text too. A header has no place to put
        // "[redacted]" a provider reads, so one the cut changes refuses the request; its name alone is said.
        heldHeader = Object.keys(headers).find((name) => name !== "content-type" && hooks.cutRequest!(headers[name]!) !== headers[name]);
      } catch (error) {
        say(`model proxy (${policy.id}): the host could not cut the request's body; it was not sent`, { error: String((error as Error)?.name ?? "Error") });
        return refuseChecked(refusedStatus, "refused before it was sent: the runner could not cut its secrets from the request");
      }
      if (heldHeader !== undefined) {
        say(`model proxy (${policy.id}): the request's ${heldHeader} header holds a secret the runner holds; it was not sent`);
        return refuseChecked(refusedStatus, `refused before it was sent: the request's ${heldHeader} header holds a secret the runner holds`);
      }
    }
    // The model this request is for, as the policy read it from the body it checked: the runner is asked about it, and
    // it is priced at its rate.
    let asked = model;
    try {
      const named = policy.modelOf?.(body);
      if (typeof named === "string" && named) asked = named;
    } catch (error) {
      say(`model proxy (${policy.id}): the policy could not name the request's model; it is booked as the session's`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
    // The body as its client sent it, and the most input tokens it can be billed for, measured before the runner is asked:
    // its bytes here, then the provider's count or the policy's local count below, and only then a note (the wrap-up's),
    // which is decided on that same figure.
    // A body over the bound, fitted by the policy (fit.ts): what it left out is said, never what it was. One it can't fit,
    // or a policy with no fit, is refused as before.
    if (policy.fit && size > MAX_BODY) {
      // Fitting reads every item of a body up to MAX_READ_FITTED: only for the session's own process, once the peer check
      // has said so, never for another process that read the key.
      if (admitted !== undefined && !(await admitted)) return refuse(res, 403, NOT_THE_SESSION, req);
      let fitted: ReturnType<NonNullable<ProviderPolicy["fit"]>>;
      try {
        fitted = policy.fit(body, MAX_BODY);
      } catch (error) {
        say(`model proxy (${policy.id}): the policy could not fit the body`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        fitted = undefined;
      }
      if (fitted === undefined) return refuseChecked(413, `the body is too large: over ${MAX_BODY} bytes even with its older reasoning, images and files left out`);
      body = fitted.body;
      if (fitted.report) say(`model proxy (${policy.id}): the body was over ${MAX_BODY} bytes, so its oldest part was fitted`, { ...fitted.report });
    }
    let sent: string;
    try {
      sent = JSON.stringify(body);
    } catch (error) {
      say(`model proxy (${policy.id}): the body could not be serialized`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      return refuseChecked(500, "the body could not be serialized");
    }
    /** Whether the host has a cap to judge this request against (`ModelProxyHooks.measures`). Without one nothing below
     *  measures the body: no input bound, no count, no comparison with the session's last billed request. */
    const measuring = hooks.measures?.() ?? true;
    /** Only the session's own model request reads and contributes its reasoning maximum. */
    const ownModel = asked === model && host === undefined;
    const recordedMost = ownModel && measuring ? recordedOutputMost(hooks, policy, body, asked, conversation, say) : undefined;
    const initial = initialMeasurement({ policy, body, sent, measuring, ownModel, reasoningMost: () => (recordedMost === undefined ? reasoningMost : Math.max(recordedMost, reasoningMost ?? 0)), say });
    const { byteBound, outputTokensAsked, outputTokensLeast, outputTokensLeastAlone, effort, hiddenTokens, sentOf, feeUsd } = initial;
    let inputTokensMax = initial.inputTokensMax;
    /** What set the input bound: its bytes, the provider's count, the local count, or an earlier billed request. */
    let boundBy: "bytes" | "count" | "local" | "earlier" | "recorded" | "recorded_prompt_changed" = "bytes";
    /** The local count, when one was taken, whatever then set the bound: for the input bound's log line. */
    let localCount: number | undefined;
    /** What that count says of the body's sealed reasoning items, where it says. */
    let tally: SealedTally = {};
    /** The input bound with none of the session's earlier answers known. */
    let inputTokensMaxAlone = inputTokensMax;
    /** The hashes of the sealed reasoning its answer made, kept for the requests that carry it back. */
    let sealedMade: readonly string[] | undefined;
    // The check's verdict, before anything of the credential's (above).
    if (admitted !== undefined && !(await admitted)) return refuse(res, 403, NOT_THE_SESSION, req);
    // The provider's credential and its headers come before the runner is asked: a request that could not be sent is
    // refused without being admitted, so it is never booked and spends no turn.
    let credential = "";
    const setHeader = (name: string, value: string) => {
      for (const sent of Object.keys(headers)) if (sent.toLowerCase() === name.toLowerCase()) delete headers[sent];
      headers[name] = value;
    };
    try {
      credential = await options.credential();
    } catch (error) {
      say(`model proxy (${policy.id}): the provider credential could not be read`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      // A credential its host says is gone (signed out, expired) is refused in the host's words, which the client does
      // not try again.
      if (error instanceof CredentialUnavailable) {
        refuse(res, refusedStatus, error.message, req, CREDENTIAL_UNAVAILABLE);
        if (error.endsTurn) tellFinal(error.message, CREDENTIAL_UNAVAILABLE);
        return;
      }
    }
    if (!credential) return refuse(res, 500, "the session has no provider credential", req);
    /** Every credential this request went on, each cut from the provider's words. */
    const credentials = [credential];
    try {
      // OpenRouter's attribution, then the host's own headers, over any the client sent by those names; then the
      // credential's, over everything. A name replaces any other spelling of it, so no two headers of one name reach the
      // provider combined.
      for (const [name, value] of Object.entries(attribution)) setHeader(name, value);
      for (const [name, value] of Object.entries(hostHeaders)) setHeader(name, value);
      for (const [name, value] of Object.entries(policy.authHeaders(credential))) setHeader(name, value);
    } catch (error) {
      say(`model proxy (${policy.id}): the policy could not build the provider's credential headers`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      return refuse(res, 500, "the provider's credential headers could not be built", req);
    }
    if (closing) return refuse(res, 503, "the model proxy is closing", req);
    /** Whether this request is the turn's answer request (`ProviderPolicy.answers`): a side call's stop ends nothing, and
     *  a side call is never refused for the turn's. */
    let answering = host === undefined;
    try {
      if (host === undefined) answering = ofChild ? false : policy.answers ? policy.answers(body) : true;
    } catch (error) {
      say(`model proxy (${policy.id}): whether the request is the turn's could not be read; taken as the turn's`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
    /** A request of a conversation's own (the turn's, or a child's): no side call, no request of the host's. */
    const conversational = !route.free && host === undefined && (answering || ofChild);
    // The client asks again after the provider's 400: said before anything can refuse this request, with no text of the
    // provider's or the request's.
    const after400 = conversational ? answered400.get(conversation) : undefined;
    if (after400 !== undefined) {
      answered400.delete(conversation);
      say(`model proxy (${policy.id}): a request the provider answered 400 was tried again`, { status: 400, model: asked === model ? asked : "another", triedAgain: true, noteBefore: after400 });
    }
    // The turn's answer stopped and the harness was told: its client asking again is refused (no retry), never sent, never
    // admitted or booked, until the harness opens its next turn.
    if (answering && !route.free && stopTold !== undefined) return refuse(res, refusedStatus, `refused: the turn's answer was ${stopTold}, and the turn ends there`, req);
    // The model's last answers held only broken tool calls, too many in a row: asking again is not sent, and nothing is
    // admitted or booked. The main conversation's ends the turn; a sub-agent's is its own, and the turn goes on.
    if (policy.brokenCalls && host === undefined && !route.free && (answering || ofChild)) {
      let over = false;
      let words = BROKEN_CALLS;
      try {
        over = brokenCalls.refuses(conversation, policy.brokenCalls(sentBody as Record<string, unknown>), ofChild ? policy.taskOf?.({ headers: req.headers }) : undefined);
        if (over) words = policy.brokenWords?.(sentBody as Record<string, unknown>) ?? words;
      } catch (error) {
        say(`model proxy (${policy.id}): the broken tool calls could not be counted; the request goes on`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
      if (over) {
        say(`model proxy (${policy.id}): the model kept sending a broken tool call; the next request is not sent`, { answers: BROKEN_CALLS_MOST });
        if (answering && options.onFinal) {
          stopTold = "a broken tool call, again and again";
          try {
            options.onFinal(words, BROKEN_CALLS_CODE);
          } catch (error) {
            say(`model proxy (${policy.id}): onFinal threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
          }
        }
        return refuse(res, refusedStatus, words, req, BROKEN_CALLS_CODE);
      }
    }
    // An answer request on an upstream that is its provider's own (policy.countInput): its input bound is the provider's
    // exact count when that is below its bytes, so a small cap admits a turn its bytes would not: the cap holds each
    // request at its whole input uncached, and the count is that input to the token. A count that fails or times out
    // leaves the byte bound, and never holds the request up for long. The body is counted as its client sent it, before
    // any note (below).
    // Only a bound that is a number is lowered: an unmeasured one (a fee with no bound, a hosted tool's reads) stays so.
    /** The provider's count, when it gave one: then no local count is taken, even when the provider's is the higher. */
    let counted: number | undefined;
    if (answering && !route.free && host === undefined && inputTokensMax !== undefined && policy.countInput) {
      // A client that goes while its request is counted is gone before anything is admitted: the count is cut, and the
      // request is neither admitted nor sent (nothing is booked, and no paid answer starts for no one).
      const gone = new AbortController();
      const onGone = () => gone.abort(new Error("the client went while its request was counted"));
      res.once("close", onGone);
      try {
        counted = await countedInputOf(policy, origin, body, headers, forward, say, COUNT_TIMEOUT_MS, gone.signal);
      } finally {
        res.off("close", onGone);
      }
      if (gone.signal.aborted || res.destroyed) return;
      if (counted !== undefined && inputTokensMax !== undefined && counted < inputTokensMax) {
        inputTokensMax = counted;
        inputTokensMaxAlone = counted;
        boundBy = "count";
      }
    }
    // A request its provider did not count (no counter, a gateway, a side or host request, a count that failed): its input
    // bound is the policy's local count (countInputLocally, its margin included) when that is below its bytes.
    if (counted === undefined && !route.free && inputTokensMax !== undefined && policy.countInputLocally) {
      if (policy.sealedIn) readSealed();
      const local = await localInputOf(policy, body, say, policy.sealedIn ? sealed.of : undefined, tally);
      if (res.destroyed) return;
      localCount = local;
      if (local !== undefined && inputTokensMax !== undefined && local < inputTokensMax) {
        inputTokensMaxAlone = local;
        inputTokensMax = local;
        boundBy = "local";
      }
    }
    // Its size, before any earlier bill lowers its bound: the local count where that is its bound, else an estimate.
    let inputSize: InputSize | undefined = route.free || inputTokensMax === undefined ? undefined
      : boundBy === "local" ? { by: "local", n: inputTokensMax } : textInputSize(policy, body, sent, byteBound);
    let inputSizeWithoutNote: InputSize | undefined;
    /** Its bounds by itself, none lowered by an earlier answer: what a run with no such answer is held at. */
    const alone: RequestAlone | undefined = inputTokensMaxAlone === undefined ? undefined
      : { inputTokensMax: inputTokensMaxAlone, ...(outputTokensLeastAlone === undefined ? {} : { outputTokensLeast: outputTokensLeastAlone }) };
    const { billedKey, earlier, lowerBound, afterParts } = earlierMeasurement({
      policy, route, body, host, asked, measuring, counted, inputTokensMax, billed, say,
    });
    if (lowerBound !== undefined) {
      inputTokensMax = lowerBound;
      boundBy = "earlier";
    }
    /** What the last answer an earlier process recorded left in the cache, where this proxy has no answer of its own yet. */
    let cachedByRecord: RecordedCache | undefined;
    if (earlier === undefined && ownModel && !route.free && inputTokensMax !== undefined) {
      const recorded = recordedInputAfter(hooks, policy, body, asked, conversation, say);
      if (answering && host === undefined && policy.cachedAfter) cachedByRecord = recorded?.cache;
      // A provider's own count is the input to the token: no bound from a bill is taken over it.
      if (counted === undefined && recorded !== undefined && recorded.tokens < inputTokensMax) {
        inputTokensMax = recorded.tokens;
        boundBy = recorded.by;
      }
    }
    // Of the body its client sent, before any note: the note is not in the client's next request.
    const inputMark = ownModel && !route.free && inputTokensMax !== undefined ? inputMarkOf(policy, body, say) : undefined;
    /** Its place among the session's requests on its own model, for the input bound's log line (below). */
    const ownIndex = ownModel ? ++ownRequests : undefined;
    const { inputTokensAgain, inputTokensCached, inputTokensCachedUntil } = retryAndCacheMeasurement({
      policy, route, body, host, answering, earlier, inputTokensMax, clock, say,
    });
    /** The original body and bytes while the request carries a note. */
    let plainPair: RequestBody | undefined;
    let inputTokensMaxWithoutNote: number | undefined;
    {
      // A note is for the harness's own paid answer, after measuring its request.
      const prepared = prepareNote({
        policy, hooks, asked, eligible: !route.free && asked === model && host === undefined && answering && !policy.summarises?.(body),
        body, sent, measuring, byteBound, inputTokensMax, inputTokensCached, inputTokensCachedUntil,
        outputTokensAsked, outputTokensLeast, taken, say,
        recorded: { ...(cachedByRecord === undefined ? {} : { cachedByRecord }), ...(counted === undefined ? {} : { inputByProvider: true as const }), ...(inputSize === undefined ? {} : { inputSize }), ...(conversation === undefined ? {} : { conversation }), ...(billedKey === asked ? {} : { thread: billedKey.slice(asked.length + 1) }) },
      });
      if (prepared) ({ body, sent, plainPair, inputTokensMax, inputTokensMaxWithoutNote } = prepared);
      // With a note, its size is the body's as sent; a local count grows by the bytes the note adds to the bound.
      if (prepared && inputSize) {
        inputSizeWithoutNote = inputSize;
        inputSize = inputSize.by === "local" ? { by: "local", n: inputSize.n + (inputTokensMax! - inputTokensMaxWithoutNote!) } : textInputSize(policy, body, sent, byteBound! + (inputTokensMax! - inputTokensMaxWithoutNote!));
      }
    }
    // This request's own admission, handed back to its booking (requests may be in flight together).
    let ticket: unknown;
    // The note, if this request carries it, is its admission's from here: given back by a refusal, else told if it is answered.
    if (plainPair) taken.note = undefined;
    // A client that goes while its request waits for room under the run's cap (runBooking) takes it out of the line: it
    // is never admitted, nothing is held or booked for it.
    const left = new AbortController();
    const onLeft = () => left.abort(new Error("the client went while its request waited for room under the run's cap"));
    res.once("close", onLeft);
    if (res.destroyed) onLeft();
    const offered = offeredTools(body);
    const sentInto = answering && host === undefined ? policy.sentInto?.(body) : undefined;
    try {
      if (!route.free) ticket = await hooks.beforeRequest({
        signal: left.signal,
        // A side call: on another model than the session's, or the host's own (it counts toward no typical request). One on
        // the session's model that is no answer of the turn (a title, a summary, a child's: `answering`, the policy's
        // answers) is `unanswered`: booked as any request, but no answer the host keeps its reserve back for.
        model: asked, inputTokensMax, ...(inputTokensCached === undefined ? {} : { inputTokensCached, ...(inputTokensCachedUntil === undefined ? {} : { inputTokensCachedUntil }) }), ...(asked !== model || host !== undefined ? { side: true as const } : {}), ...(!answering && host === undefined ? { unanswered: true as const } : {}),
        ...(cachedByRecord === undefined ? {} : { cachedByRecord }),
        ...(plainPair ? { noted: true as const, ...(inputTokensMaxWithoutNote === undefined ? {} : { inputTokensMaxWithoutNote }) } : {}),
        ...(inputSize === undefined ? {} : { inputSize }),
        ...(counted === undefined ? {} : { inputByProvider: true as const }),
        ...(plainPair && inputSizeWithoutNote ? { inputSizeWithoutNote } : {}),
        ...(inputMark === undefined ? {} : { inputMark }),
        ...(billedKey === asked ? {} : { thread: billedKey.slice(asked.length + 1) }),
        ...(policy.cachedAcrossTurns === undefined ? {} : { cachedAcrossTurns: policy.cachedAcrossTurns }),
        ...(policy.cachedAsReported === true ? { cachedAsReported: true as const } : {}),
        ...(inputTokensAgain === undefined ? {} : { inputTokensAgain }),
        ...(alone === undefined ? {} : { alone }),
        ...(outputTokensAsked === undefined ? {} : { outputTokensAsked }),
        ...(outputTokensLeast === undefined ? {} : { outputTokensLeast }),
        // A turn's own request asks for its share of what the run has left; a side request beside it (a title: no answer
        // of the turn) asks only its own least (sideShareOf), so it never holds a share the turn's next request needs.
        ...(policy.outputShare && asked === model && host === undefined ? { outputShare: answering ? policy.outputShare : sideShareOf(policy.outputShare, outputTokensLeast) } : {}),
        ...(effort === undefined ? {} : { effort }),
        ...(feeUsd > 0 ? { feeUsd } : {}),
        ...(host === undefined ? {} : { host }),
        ...(conversation === undefined ? {} : { conversation }),
        ...(offered === undefined ? {} : { offered }),
        ...(sentInto === undefined ? {} : { sentInto }),
        ...(hooks.leaves ? { leaves: true as const } : {}),
        ...(options.route === undefined ? {} : { route: options.route }),
      });
    } catch (error) {
      const words = String((error as Error)?.message ?? error).slice(0, 300);
      // The bound the cap refused it at, on the same line an answered request gets: numbers only.
      if (ownIndex !== undefined && inputTokensMax !== undefined && capRefusal(error)) {
        say(`model proxy (${policy.id}): input bound`, { request: ownIndex, bound: inputTokensMax, by: boundBy, refused: true, ...(localCount === undefined ? {} : { local: localCount, ...tally }) });
      }
      if (error instanceof Error && error.name === "UsageCutUnavailable") {
        res.setHeader("Retry-After", "1");
        return refuse(res, 503, "Usage is stale. Retry after a fresh reading.", req);
      }
      // The turn's own request refused for the cap, on a policy that answers that in its client's words: answered so.
      if (answering && host === undefined && capRefusal(error) && policy.capRefusalAnswer) {
        let answer: { contentType: string; body: string } | undefined;
        try {
          const figures = capFiguresOf(error);
          const hostAmounts = (error as { hostAmounts?: unknown })?.hostAmounts === true;
          answer = policy.capRefusalAnswer({ message: words, ...(hostAmounts && { hostAmounts }), ...(figures ? { figures } : {}) }, { path: route.path });
        } catch (failed) {
          say(`model proxy (${policy.id}): the cap's refusal could not be put in the client's words; it is refused as it is`, { error: String((failed as Error)?.message ?? failed).slice(0, 200) });
        }
        if (answer) {
          // Its figures in numbers first, and the input it was judged at (its bound, and what asking again adds), so the
          // line reads whole however a host shortens it; the words last.
          const figures = capFiguresOf(error);
          say(`model proxy (${policy.id}): refused, answered in the client's words`, {
            status: 200, code: SPEND_CAP_REACHED, request: ownIndex, bound: inputTokensMax, by: boundBy, ...(inputTokensAgain === undefined ? {} : { again: inputTokensAgain }),
            ...(figures ? { spentUsd: figures.spentUsd, needsUsd: figures.needsUsd, leastCapUsd: figures.leastCapUsd } : {}),
            method: String(req.method ?? "").slice(0, 16), path: String(req.url ?? "").slice(0, 200), reason: words,
          });
          res.writeHead(200, { "content-type": answer.contentType, connection: "close" });
          res.end(answer.body);
          return;
        }
      }
      // Not 429: clients retry that, and the runner already refused this request (a turn cap, the host's budget). A cap's
      // refusal ends in CAP_FINAL whatever its words hold, so its client never asks it again (pi-ai's retry): the words of
      // a stop for good (stopRun's, a computer that could not start) are often a provider's, with a status or a timeout.
      const cap = capRefusal(error);
      return refuse(res, refusedStatus, `refused before it was sent: ${words}${cap ? CAP_FINAL : ""}`, req, cap ? SPEND_CAP_REACHED : undefined);
    } finally {
      res.off("close", onLeft);
    }
    // Behind a request that waits to be asked again: a client that leaves meanwhile is released below, never sent.
    if (!route.free) {
      const gone = new AbortController();
      const onGone = () => gone.abort();
      res.once("close", onGone);
      if (res.destroyed) onGone();
      await atGateway.turn(gone.signal);
      res.off("close", onGone);
    }
    /** What its provider was expected to read from its cache as it left (inputTokensCached), when it was admitted while
     *  that cache was warm (inputTokensCachedUntil): a stop whose answer reported no input prices that share of its input
     *  at the cache-read rate, on every run: the same expectation its admission reads. */
    const cachedAtSend = inputTokensCached !== undefined && !(inputTokensCachedUntil !== undefined && Date.now() >= inputTokensCachedUntil) ? inputTokensCached : undefined;
    let finish = initialFinish;
    const move = (event: FinishEvent): void => {
      finish = moveFinish(finish, event) ?? finish;
    };
    /** An admitted request that is not sent after all: refused to its client, and released, booked at nothing, so the
     *  runner's count agrees. */
    const release = async (status: number, message: string) => {
      move({ kind: "never-sent" });
      if (!res.destroyed) refuse(res, status, message, req);
      if (!route.free) {
        try {
          await hooks.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 0 }, ticket, { end: "nothing", label: "never_left" });
        } catch (error) {
          say(`model proxy (${policy.id}): afterRequest threw; the request was not sent and not booked`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
      }
      move({ kind: "settled" });
    };
    // Admitted while the proxy was closing, and never sent.
    if (closing) return release(503, "the model proxy is closing");
    // Admitted after its client left (a stop or a cancel while its hold was made durable): never sent, booked at nothing.
    // Sent anyway it would be a paid answer for no one, and one never stopped (its client's close came before the proxy
    // listened for it, below), booked only once the provider ended it: past the run's end, which then read the request as
    // cut at an unknown cost. Nothing from here to that listener waits, so a client that leaves later is heard there.
    if (res.destroyed || req.socket.destroyed) return release(499, "the client left before its request was sent");
    // Admitted only without the note (its bytes did not fit what is left of the cap): the body as the client sent it.
    if (typeof ticket === "object" && ticket !== null && (ticket as { noteDropped?: unknown }).noteDropped === true) {
      if (!plainPair?.body || plainPair.sent === undefined) return release(500, "the request was admitted without its note, which this proxy cannot take back out");
      ({ body, sent } = plainPair);
      plainPair = undefined;
    }
    // Admitted with an output limit (what is left of a spend cap can buy): written into the body, which is never sent
    // unlimited, nor longer than the body its input bound was measured on.
    const limit = typeof ticket === "object" && ticket !== null ? (ticket as { outputTokensMax?: unknown }).outputTokensMax : undefined;
    if (limit !== undefined) {
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || !policy.limitOutput) return release(500, "the request's output could not be limited to what its spend cap leaves");
      let limited: string;
      try {
        limited = JSON.stringify(policy.limitOutput(body, limit));
      } catch (error) {
        say(`model proxy (${policy.id}): the policy could not limit the body's output`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        return release(500, "the request's output could not be limited to what its spend cap leaves");
      }
      if (Buffer.byteLength(limited, "utf8") > Buffer.byteLength(sent, "utf8")) return release(500, "the request's limited body is longer than the one its input was measured on");
      sent = limited;
    }
    // As it goes: with its note, or without one the admission dropped (plainPair).
    const noteBefore = noteSent.has(conversation);
    if (plainPair) noteSent.add(conversation);
    const controller = new AbortController();
    inflight.add(controller);
    const downstream = downstreamOf(res, stallMs, (reason) => controller.abort(reason));
    let eventStream = false;
    /** The input the host's route said its provider reported at its answer's start (ProviderInputRead). */
    let routeInput: InputRead | undefined;
    const inputRead: ProviderInputRead = (read) => {
      routeInput = inputReadOf(read) ?? routeInput;
    };
    /** What the host's route said of its error answer (ProviderAnsweredError), once it said it. */
    let answeredErrorRead: AnsweredErrorRead | undefined;
    const answeredError: ProviderAnsweredError = (read) => {
      answeredErrorRead = read ?? {};
    };
    /** Whether the client closed before its answer was all written: a request cut by its client, not its provider. */
    let clientLeft = false;
    res.on("close", () => {
      if (!res.writableEnded) clientLeft = true;
      move({ kind: "client-close", at: clock });
      if (finish.filter.kind !== "draining") controller.abort();
    });
    let head = "";
    /** How much of the answer's end is kept (policy.usageWindow), and the longest line and event read whole. */
    const window = policy.usageWindow ?? USAGE_WINDOW;
    /** At least the answer's last `window` characters, at most twice that: cut back only once it doubles, so keeping
     *  it costs each piece its own length, never a copy of the window (`lastOf` reads the window from it). */
    let tail = "";
    /** The provider's error body where its client is told the policy's words instead (ProviderPolicy.failedAnswer). */
    let providerSaid: string | undefined;
    const lastOf = (text: string): string => (text.length > window ? text.slice(-window) : text);
    let length = 0;
    /** The error the answer ends in (answerErrorOf), read once, when nothing more comes of it: by the take-back of a key
     *  refusal and by the booking, so the two never disagree. */
    let answerEnd: ReturnType<typeof answerErrorOf> | undefined;
    const answerError = () => (answerEnd ??= answerErrorOf(length <= window ? tail : `${head}\n${lastOf(tail)}`));
    /** Whether the host's `began` is still to be told of this request's first output (a paid stream of the harness's). */
    let outputUntold = hooks.began !== undefined;
    let watchEnd: (() => void) | undefined;
    /** The ids its headers gave it. */
    let ids: Record<string, string> | undefined;
    /** Its input's count at its gateway for a stop, asked ahead where the gateway keeps no record of a stop (countAheadOf):
     *  as it leaves on one the host's configuration names, else as its first answer's headers show one. */
    const stopCount = !route.free && policy.countStoppedInput ? countAheadOf((heard, timeoutMs, signal) => stoppedInputOf(policy, origin, route.upstreamPath ?? route.path, sent, headers, inputTokensMax, forward, heard, timeoutMs, signal), say, policy.id) : undefined;
    /** The host of the deployment its gateway says served it. */
    let served: string | undefined;
    let reported: number | undefined;
    /** The turn this answer opens (ModelProxyOptions.turn), while it is read; and the client tool calls its stream started. */
    let turnSpan: TurnSpan | undefined;
    let toolCalls = 0;
    const settled = (): void => {
      turnSpan?.end();
      move({ kind: "settled" });
      if (finish.filter.kind !== "draining") return;
      draining.delete(controller);
      finish.filter.resolve();
    };
    /** The start of the line being read (LINE_START) and of the last whole lines (LINE_STARTS). */
    let lineStart = "";
    let lineLength = 0;
    /** The line being read, whole while it is no longer than the window (a longer one is read from the window as it ends). */
    let line = "";
    /** Whether the answer is a whole JSON body rather than an event stream, once its first character says so. */
    let wholeBody: boolean | undefined;
    const starts: string[] = [];
    /** Tells the harness the provider stopped this answer on its content filter, when `text` (the answer so far, or the
     *  kept window of it) says so: once, and never failing the answer. */
    const tellFiltered = (text: string): void => {
      if (finish.filter.kind !== "none" || !policy.filtered) return;
      let stopped = false;
      try {
        stopped = policy.filtered(text, starts);
      } catch (error) {
        say(`model proxy (${policy.id}): whether the provider's content filter stopped the answer could not be read`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
      if (!stopped) return;
      move({ kind: "filter" });
      if (!answering) {
        say(`model proxy (${policy.id}): the provider stopped a side call on its content filter; left to the client`);
        return;
      }
      say(`model proxy (${policy.id}): the provider stopped the answer on its content filter`);
      // The harness ends the turn: until it opens its next, the session's answer requests are refused.
      if (options.onFiltered) stopTold = "stopped on the provider's content filter";
      // Read on to the answer's end for its usage, though the client goes; the proxy's close waits for it, bounded.
      draining.set(controller, new Promise<void>((resolve) => move({ kind: "filter-drain", resolve })));
      try {
        options.onFiltered?.(CONTENT_FILTERED);
      } catch (error) {
        say(`model proxy (${policy.id}): onFiltered threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    };
    /** Tells the harness the provider cut this answer at its output limit, when `text` says so: once, an answer request's
     *  only, and never failing the answer (it is passed and booked as any answer). */
    const tellCut = (text: string): void => {
      if (finish.cut || !answering || !policy.cut || !options.onCut) return;
      let stop: { outputTokens?: number; capCut?: CapCut } | undefined;
      try {
        stop = policy.cut(text, starts);
      } catch (error) {
        say(`model proxy (${policy.id}): whether the provider cut the answer at its output limit could not be read`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
      if (!stop) return;
      move({ kind: "cut" });
      // Sent with less output than it asked, limited to what the run's cap left: the cut is the cap's.
      const capCut = limit !== undefined && typeof ticket === "object" && ticket !== null ? capCutOf((ticket as { capCut?: unknown }).capCut) : undefined;
      if (capCut) stop = { ...stop, capCut };
      say(`model proxy (${policy.id}): the provider cut the answer at its output limit${capCut?.limit === "turn" ? " the turn limited it to" : capCut ? " the run's cap limited it to" : ""}`);
      // The harness ends the turn: until it opens its next, the session's answer requests are refused.
      stopTold = "cut at the model's output limit";
      try {
        options.onCut(stop);
      } catch (error) {
        say(`model proxy (${policy.id}): onCut threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    };
    /** What the client is told in place of a failed answer of `status` (ProviderPolicy.failedAnswer), said in the log. */
    const failedAnswerOf = (status: number, errorType?: string): string | undefined => {
      const words = policy.failedAnswer?.(status, body, errorType);
      if (words !== undefined) say(`model proxy (${policy.id}): a failed answer is told its client in the policy's words`, { request: ownIndex, status, told: refusedStatus });
      return words;
    };
    /** The answer's stops, read from what has come of it so far: its content-filter stop, and its cut. */
    const tellStops = (text: string): void => {
      tellFiltered(text);
      tellCut(text);
    };
    /** The host's callback for the provider's status: one that throws must not lose the answer or its booking. */
    const tellResponse = (status: number): void => {
      try {
        options.onResponse?.({ method: route.method, path: route.path, free: route.free === true, status });
      } catch (error) {
        say(`model proxy (${policy.id}): onResponse threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
    };
    /** The answer's events, whole, at most a window of each: what tellEvent reads. */
    const events = eventReader(window);
    /** The hashes of the sealed reasoning this answer ends an item with, and what reads its events for them. */
    const made: string[] = [];
    const sealing = policy.sealedIn ? eventReader(SEALED_EVENT_MAX) : undefined;
    /** The host's words for a refusal on a person's plan (`planRefused`); one that throws has none. */
    const planWords = (refusal: PlanRefusal): string | undefined => {
      try {
        return options.planRefused?.(refusal);
      } catch (error) {
        say(`model proxy (${policy.id}): planRefused threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        return undefined;
      }
    };
    /** The host's words for the plan's limit this request met after its answer began: its booking keeps them in place of
     *  the provider's own, which may name the person or their account. */
    let planSaid: string | undefined;
    /** The event the client is sent in place of the one with this `data`, where that is a plan's limit the provider met
     *  after its answer began: the turn ends on it before the client has it, and until the harness opens its next turn no
     *  other request is sent. Nothing of the provider's own event is passed on. */
    const planEnd = (data: string): string | undefined => {
      let final: ReturnType<NonNullable<ProviderPolicy["finalError"]>>;
      let past = false;
      try {
        final = policy.pastPlan?.(data);
        past = final !== undefined;
        if (!final && MAY_BE_ERROR.test(data)) {
          const event = JSON.parse(data) as { type?: unknown; error?: unknown; response?: { error?: unknown } | null };
          const error = event.response?.error ?? event.error ?? (event.type === "error" ? event : undefined);
          // The status such an error has where no answer began.
          final = error ? policy.finalError!(429, JSON.stringify({ error }), { answering }) : undefined;
        }
      } catch {
        return undefined;
      }
      const words = final?.planLimit && planWords({ why: "plan_limit", limit: final.planLimit });
      if (!final || words === undefined) return undefined;
      planSaid = words;
      if (stopTold === undefined) {
        say(`model proxy (${policy.id}): ${past ? "an answer the plan did not pay for" : "the provider's error answer"} ends the run`, { status: 200, code: final.code });
        stopTold = "stopped at a limit of the plan it runs on";
        tellFinal(words, final.code);
      }
      return policy.finalEvent!({ message: words, code: final.code });
    };
    /** One whole event of a successful answer: whether it is the provider's error, read by streamErrorOf as the booking
     *  reads the answer's end, so the two never disagree on an event, and whether this proxy had aborted then. And when its
     *  data came on several lines, its stops, from its data on one `data:` line (a space where the format joins with a
     *  line feed: JSON reads both alike): a policy reads each `data:` line on its own, and no one line of such an event
     *  holds it. */
    const tellEvent = (event: StreamEvent): void => {
      if (event.text === undefined) return;
      const phase = finish.phase;
      if (phase.kind === "reading" && phase.read.firstError === undefined && event.text.includes("error") && streamErrorOf(event.text) !== undefined) {
        move({ kind: "stream-error", aborted: controller.signal.aborted });
      }
      if (event.data.length > 1) tellStops([...event.text.split("\n").filter((each) => !each.startsWith("data:")), `data: ${event.data.join(" ")}`].join("\n"));
    };
    try {
      // From here a paid request may be paid, so every way out below books it exactly once.
      // The turn's answer is read from here: a tool call the client makes on it waits for its facts.
      if (answering && host === undefined && !route.free && options.turn) turnSpan = options.turn.begin();
      else if (ofChild && conversation !== undefined && !route.free) turnSpan = options.childTurns?.begin(conversation);
      downstream.waitProvider();
      move({ kind: "send", at: clock() });
      if (options.gateway === "litellm") stopCount?.start();
      // A gateway's own fields go on the body only as it leaves: its bound, hold and limit above were fixed without them.
      const send = () => forward(`${origin}${route.upstreamPath ?? route.path}${query ? `?${query}` : ""}`, { method: route.method, headers, body: withGatewayFields(policy, sent, say), signal: controller.signal, heard: downstream.heard, inputRead, answeredError } as RequestInit);
      if (!route.free) atGateway.sent(controller);
      if (!route.free) hooks.leaves?.(ticket);
      let upstream = await send();
      downstream.waitProvider();
      /** The host's words where it has no credential in a refused one's place (CredentialUnavailable that endsTurn). */
      let gone: string | undefined;
      /** The host's answer to a 401 on `refused`: another credential to send this request on, if it gave one. */
      const renewedAfter = async (refused: string, again: boolean): Promise<string | undefined> => {
        try {
          const next = await options.credentialRefused!(refused, { again });
          return typeof next === "string" && next !== "" ? next : undefined;
        } catch (error) {
          if (error instanceof CredentialUnavailable && error.endsTurn) gone = error.message;
          say(`model proxy (${policy.id}): the host could not renew a refused credential`);
          return undefined;
        }
      };
      if (upstream.status === 401 && options.credentialRefused) {
        const next = await renewedAfter(credential, false);
        if (next !== undefined && !controller.signal.aborted) {
          tellResponse(upstream.status);
          await upstream.body?.cancel().catch(() => {});
          credentials.push(next);
          for (const [name, value] of Object.entries(policy.authHeaders(next))) setHeader(name, value);
          downstream.waitProvider();
          upstream = await send();
          downstream.waitProvider();
          if (upstream.status === 401) await renewedAfter(next, true);
        }
      }
      // A 400 that refuses a setting this request can do without (ModelProxyOptions.optional): the same request goes once
      // more without it. Nothing of the refusal has reached the client, and nothing is booked for it.
      if (optional && upstream.status === 400) {
        const left = optional.without(JSON.parse(sent) as Record<string, unknown>, headers);
        if (left && optional.refusedBy(providerErrorOf(await upstream.clone().text().catch(() => "")).words)) {
          downstream.holdStall();
          await optional.refused(conversation, { status: upstream.status, model: asked === model ? asked : "another" });
          tellResponse(upstream.status);
          await upstream.body?.cancel().catch(() => {});
          // A client that left meanwhile leaves a refused request, booked at nothing.
          if (controller.signal.aborted) {
            move({ kind: "headers", reply: { ok: false, status: upstream.status } });
            throw controller.signal.reason;
          }
          body = left.body;
          sent = JSON.stringify(body);
          keepHeaders(left.headers);
          move({ kind: "send", at: clock() });
          downstream.waitProvider();
          upstream = await send();
          downstream.waitProvider();
        }
      }
      // The gateway refused the run's key, spent: asked once more after what else of the run is open, and then, where its
      // words allow it (ask-again.ts mayAskLater, read of each refusal anew), a few times more.
      /** The gateway's words where it refused this request for the key's budget, and not for a block. */
      const refusedSpent = async (): Promise<string | undefined> => {
        if (route.free || upstream.ok || upstream.status >= 500) return undefined;
        const words = gatewayKeyRefusalOf(upstream.status, await upstream.clone().text().catch(() => ""));
        return words === undefined || keyBlocked(upstream.status, words) ? undefined : words;
      };
      let spentKeyWords = await refusedSpent();
      if (spentKeyWords !== undefined) {
        const { status } = upstream;
        /** After a wait: a client that left during it leaves a refused request, booked at nothing. */
        const stopHere = (): void => {
          if (!controller.signal.aborted) return;
          move({ kind: "headers", reply: { ok: false, status } });
          throw controller.signal.reason;
        };
        const askAgain = async (): Promise<void> => {
          tellResponse(upstream.status);
          await upstream.body?.cancel().catch(() => {});
          move({ kind: "send", at: clock() });
          downstream.waitProvider();
          upstream = await send();
          spentKeyWords = await refusedSpent();
          downstream.holdStall();
        };
        downstream.holdStall();
        const after = await atGateway.again(controller, controller.signal);
        stopHere();
        const of = ownIndex === undefined ? {} : { request: ownIndex };
        if (after) {
          say(`model proxy (${policy.id}): refused while others of the run were open; asked once more after them`, { status, ...of });
          await askAgain();
        }
        const since = clock();
        let asks = 0;
        while (spentKeyWords !== undefined && mayAskLater(spentKeyWords, hooks.spentUsd?.()) && await atGateway.later(controller, controller.signal)) {
          asks += 1;
          await askAgain();
        }
        const waitedMs = Math.round(clock() - since);
        if (asks > 0) say(`model proxy (${policy.id}): asked again after gaps`, { status: upstream.status, asks, waited_ms: waitedMs, ...of });
        stopHere();
        atGateway.answered(controller);
        downstream.waitProvider();
      }
      if (!route.free && upstream.ok) atGateway.accepted();
      const turnsOwn = answering && host === undefined && !route.free && asked === model;
      // The turn's answer to a request the run's cap limited, on a policy that ends such an answer in its client's words.
      const capCut = answering && host === undefined && upstream.ok && limit !== undefined && policy.capCutAnswer && typeof ticket === "object" && ticket !== null ? capCutTicketOf((ticket as { capCut?: unknown }).capCut) : undefined;
      if (capCut && policy.capCutAnswer) {
        try {
          // The cut, in numbers only, in the run's log: the request, the output limit the cap set, the output at the cut,
          // the cap and the cap the words name.
          const cutSaid = (said: CapCutSaid) => {
            const figure = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
            say(`model proxy (${policy.id}): cut`, { request: ownIndex, limit, ...(said?.limit === "turn" ? { cutLimit: said.limit } : {}), ...(figure(said?.outputTokens) ? { outputTokens: said.outputTokens } : {}), ...(figure(said?.capUsd) ? { capUsd: said.capUsd } : {}), ...(figure(said?.raiseToUsd) ? { raiseToUsd: said.raiseToUsd } : {}) });
          };
          upstream = policy.capCutAnswer(upstream, capCut, { path: route.path, body: plainPair?.body ?? body, cutSaid });
        } catch (error) {
          say(`model proxy (${policy.id}): the cap's cut could not be put in the client's words; the answer goes as it came`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
      }
      // The provider answered (and a paid request was paid): a host callback that throws must not lose the answer or
      // its booking.
      tellResponse(upstream.status);
      if (conversational && upstream.status === 400) answered400.set(conversation, noteBefore);
      // An error no retry mends (ProviderPolicy.finalError, a plan's limit reached): its client is answered the policy's
      // words at refusedStatus, a status it never asks again on, in place of the provider's. It was not paid: booked as
      // the provider's error answer is, at nothing.
      // A refusal of the request's model is one too, whatever the policy (modelRefusalOf): its client is answered this
      // proxy's words naming the model, so the provider's body (a gateway's JSON, its user id) never reaches the run. So is
      // the provider's refusal of the request on its safety policies (providerRefusalOf), in CONTENT_FILTERED.
      // And so is a refused credential its host has none in place of (`gone`), in the host's words.
      // And so is a spent key's refusal at 429, in the gateway's words: a client reads that status as a rate limit, asks
      // again, and may end on the status alone.
      /** An error answer that ends the run or refuses the key: its client gets that, never `failedAnswer`'s words. */
      let ends = false;
      let errorType: string | undefined;
      const spentAt429 = spentKeyWords !== undefined && upstream.status === 429;
      if (!upstream.ok && (policy.finalError || gone !== undefined || hooks.keySpent || spentAt429 || upstream.status === 400 || upstream.status === 404)) {
        const text = await upstream.text();
        let final: { message: string; code: string; planLimit?: PlanLimit } | undefined = gone === undefined ? undefined : { message: gone, code: CREDENTIAL_UNAVAILABLE };
        try {
          // Only the turn's own request: a side call's refusal is its client's, and ends no turn.
          const refusedKey = final === undefined && (hooks.keySpent || spentAt429) && turnsOwn ? gatewayKeyRefusalOf(upstream.status, text) : undefined;
          if (refusedKey !== undefined) {
            final = { message: credentials.filter(Boolean).reduce((words, one) => words.split(one).join("[redacted]"), refusedKey), code: "model_key_spent" };
            hooks.keySpent?.(final.message);
          } else final ??= policy.finalError?.(upstream.status, text, { answering });
        } catch (error) {
          say(`model proxy (${policy.id}): whether an error answer is final could not be read`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
        if (!final && modelRefusalOf(upstream.status, text, [asked, forwardedModelOf(sent)])) final = { message: modelRefusedWords(asked, upstream.status), code: MODEL_REFUSED };
        // The provider's refusal of the turn's own request on its safety policies (PROVIDER_REFUSAL_CODES), whatever the
        // policy: the turn ends as a content-filter stop does, never in the provider's words. A side call's is its client's.
        if (!final && answering && providerRefusalOf(upstream.status, text)) final = { message: CONTENT_FILTERED, code: "content_filter" };
        // A refusal on a person's plan, in its host's words: its limit, its model, or the request itself (a 403).
        if (options.planRefused && gone === undefined && !route.free) {
          const why: PlanRefusal | undefined = final?.planLimit ? { why: "plan_limit", limit: final.planLimit }
            : final?.code === MODEL_REFUSED ? { why: "model_unavailable", ...(upstream.status === 404 ? {} : { status: upstream.status }) }
              : final === undefined && upstream.status === 403 ? { why: "forbidden" } : undefined;
          const words = why && planWords(why);
          if (words !== undefined) final = { message: words, code: final?.code ?? CREDENTIAL_UNAVAILABLE };
        }
        if (final) say(`model proxy (${policy.id}): the provider's error answer ends the run`, { status: upstream.status, code: final.code });
        if (policy.failedAnswer) {
          ends = final !== undefined || gatewayKeyRefusalOf(upstream.status, text) !== undefined;
          errorType = providerErrorOf(text).type;
        }
        // The body read is decoded: passed on, it carries no encoding or length of the provider's.
        const headers = new Headers(upstream.headers);
        headers.delete("content-encoding");
        headers.delete("content-length");
        // The policy's answer keeps the provider's request ids (providerIdsOf reads them below), so the request's records
        // still name it at the provider.
        upstream = final
          ? new Response(JSON.stringify({ error: { message: final.message, type: "agentrun_proxy", code: final.code } }), { status: refusedStatus, headers: { ...providerIdsOf(upstream.headers), "content-type": "application/json" } })
          : new Response(text, { status: upstream.status, headers });
        // The harness ends the turn in the policy's words, whatever its client makes of the answer.
        if (final) tellFinal(final.message, final.code);
      }
      // Its ids are kept before its body is read: from here the provider has seen it, whatever cuts it off.
      ids = route.free ? undefined : providerIdsOf(upstream.headers);
      served = route.free ? undefined : servedHostOf(upstream.headers);
      reported =route.free ? undefined : reportedCostOf(upstream.headers);
      if (upstream.ok && gatewayKeepsNoStop(ids, options.gateway === "litellm")) stopCount?.start();
      if (ids && hooks.responded) {
        try {
          await hooks.responded(ids, ticket);
        } catch (error) {
          say(`model proxy (${policy.id}): responded threw; the request's ids are kept with its booking only`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
      }
      move({ kind: "headers", reply: { ok: upstream.ok, status: upstream.status } });
      const instead = upstream.ok || ends ? undefined : failedAnswerOf(upstream.status, errorType);
      if (instead !== undefined) {
        providerSaid = await upstream.text().catch((error: unknown) => {
          if (controller.signal.aborted) throw error;
          return "";
        });
        upstream = new Response(JSON.stringify({ error: { message: instead, type: "agentrun_proxy" } }), { status: refusedStatus, headers: { "content-type": "application/json" } });
      }
      const contentType = upstream.headers.get("content-type") ?? "application/json";
      const sentHeaders: Record<string, string> = { "content-type": contentType };
      // An error answer keeps the provider's word on asking again (RETRY_HEADERS): the client's own retry of a 429 or a
      // 5xx waits as long as the provider asked, not its own guess.
      if (!upstream.ok) {
        for (const name of RETRY_HEADERS) {
          const value = upstream.headers.get(name);
          if (value !== null) sentHeaders[name] = value;
        }
      }
      const writeHead = () => {
        if (!res.headersSent) res.writeHead(upstream.status, sentHeaders);
      };
      const decoder = new TextDecoder();
      // The provider's own words in an error reach the harness with the credential this proxy sent, and the values of the
      // headers it added, cut out, then the host's redactor (errorCut): an error answer, or an error event in a stream. The
      // credential and a header value of MIN_ECHO or more are cut wherever they stand; a shorter header value only in an
      // error's payload, and only as a whole token, so "1" never cuts "401" and "data" never cuts a data: field.
      const hostValues = Object.values(hostHeaders);
      eventStream = upstream.ok && /^text\/event-stream\b/i.test(contentType);
      if (!upstream.ok || eventStream || policy.failedAnswer?.(502, body) === undefined) writeHead();
      const relay = errorCut(
        !upstream.ok ? "error" : eventStream ? "events" : "as-is",
        echoForms([...credentials, ...hostValues.filter((value) => value.length >= MIN_ECHO)]),
        options.redact,
        (message) => say(`model proxy (${policy.id}): ${message}`),
        echoForms(hostValues.filter((value) => value.length < MIN_ECHO)),
      );
      const change = host === undefined && upstream.ok ? policy.rewrite?.(context) : undefined;
      const rewritten = change && eventRewriter(change, (error) => say(`model proxy (${policy.id}): an answer's event could not be read to be changed; the rest of the answer is not passed on`, { error: String((error as Error)?.message ?? error).slice(0, 200) }));
      // An answer on a person's plan is passed an event at a time, so an error event is read before any of it is passed.
      const gate = upstream.ok && !route.free && options.planRefused && policy.finalError && policy.finalEvent ? eventGate(planEnd, policy.pastPlan !== undefined) : undefined;
      let watcher: { chunk(text: string): void; failed?(): void; end?(): void } | undefined;
      try {
        // The host's own side requests are never the harness's to watch.
        watcher = host === undefined ? policy.watch?.(ofChild ? conversation : undefined, sentBody as Record<string, unknown>) : undefined;
        watchEnd = watcher?.end?.bind(watcher);
      } catch (error) {
        say(`model proxy (${policy.id}): the response watcher could not start`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        try { policy.unwatched?.(ofChild ? conversation : undefined); } catch {}
      }
      const watched = (passed: string): void => {
        try {
          watcher?.chunk(passed);
        } catch (error) {
          say(`model proxy (${policy.id}): the response watcher failed`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
          try { watcher?.failed?.(); } catch {}
          watcher = undefined;
        }
      };
      downstream.startKeepAlive(eventStream && options.keepAlive !== false);
      if (upstream.body) {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
          // A route's own fetch may end its answer on the stall's abort with an event of its own ("aborted"): never
          // passed on, the stall's answer below is the client's.
          if (downstream.stalled) throw controller.signal.reason;
          downstream.holdStall();
          // What the watcher reads of a piece, it reads before the client has the piece.
          const text = decoder.decode(chunk, { stream: true });
          const allowed = gate ? gate.push(text) : text;
          const passed = rewritten ? rewritten.push(allowed) : allowed;
          watched(passed);
          // The provider's content-filter stop, and its cut at the output limit, read before the client has the piece that
          // carries it: the harness ends the turn before its client acts on the stop (asks for the answer again, or ends
          // the turn its own way).
          // Each line is read once, as it ends, never the window again for every piece: a long answer comes in tens of
          // thousands of pieces, and reading the window for each held the runner's one thread for most of a minute.
          // A line longer than the window is read as it ends, from the window, its start among the last starts kept
          // while the lines just before it (an event's name) still are: a piece may carry the lines after it too.
          const lines = text.split("\n");
          for (let at = 0; at < lines.length; at++) {
            const part = lines[at]!;
            if (lineStart.length < LINE_START) lineStart += part.slice(0, LINE_START - lineStart.length);
            lineLength += part.length;
            line = lineLength <= window ? line + part : "";
            if (at < lines.length - 1) {
              if (turnSpan && upstream.ok && lineLength <= window) toolCalls += toolCallsIn(line);
              starts.push(lineStart);
              if (starts.length > LINE_STARTS) starts.shift();
              if (upstream.ok && lineLength > 0) tellStops(lineLength > window ? lastOf(tail + text) : line);
              lineStart = "";
              lineLength = 0;
              line = "";
            }
          }
          // Then each event this piece ends, whole: an error event, a stop whose data spans several lines, and the model's
          // first output, told once (a timing mark) of a paid stream of the harness's only: an event cut across pieces,
          // mid-JSON included, is read once its last piece is here.
          if (upstream.ok) {
            for (const event of sealing?.push(text) ?? []) {
              const content = policy.sealedIn!(event.data.join("\n"));
              if (content !== undefined) made.push(sealed.hash(content));
            }
            for (const event of events.push(text)) {
              tellEvent(event);
              if (outputUntold && eventStream && !route.free && host === undefined && event.text !== undefined && outputBeganIn(event.text)) {
                outputUntold = false;
                try {
                  hooks.began?.(ticket);
                } catch {}
              }
            }
          }
          // A whole JSON body (no event stream) may be printed across lines, so no one line holds its stop: while it fits the
          // window, it is read whole at each piece that may close it (ends in "}"), which is a few pieces, never one each.
          if (wholeBody === undefined && text.trimStart() !== "") wholeBody = (tail + text).trimStart().startsWith("{");
          if (upstream.ok && wholeBody && length + text.length <= window && text.trimEnd().endsWith("}")) tellStops(tail + text);
          // A client gone after the stop was told is written nothing more: the answer is read on for its usage alone.
          const out = relay.push(passed);
          if (out !== "") writeHead();
          await downstream.write(out);
          downstream.waitProvider();
          // The usage is at the start, the end, or both: keep those, not the whole answer.
          length += text.length;
          // What the provider wrote is what it bills, whatever the client was given in its place.
          sentOf.push(rewritten || gate ? text : out);
          if (head.length < USAGE_WINDOW) head += text.slice(0, USAGE_WINDOW - head.length);
          tail += text;
          if (tail.length > 2 * window) tail = tail.slice(-window);
        }
        if (downstream.stalled) throw controller.signal.reason;
        downstream.holdStall();
        const last = gate?.end() ?? "";
        if (last !== "") {
          const passed = rewritten ? rewritten.push(last) : last;
          watched(passed);
          await downstream.write(relay.push(passed));
        }
        const unended = policy.rewritesUnended ? rewritten?.end() : undefined;
        if (unended) {
          watched(unended);
          await downstream.write(relay.push(unended));
        }
        // What the relay held at the answer's end: an error event's or an error body's rest, cut.
        const rest = relay.end();
        writeHead();
        await downstream.write(rest);
        if (!rewritten && !gate) sentOf.push(rest);
      }
      downstream.stopKeepAlive();
      writeHead();
      // Only a whole answer takes a refusal back: one that fails after its headers leaves the run waiting for its key.
      // Read from the answer as the booking reads it: its last event may be one no blank line ended, or an error in words.
      if (upstream.ok && turnsOwn && finish.phase.kind === "reading" && finish.phase.read.firstError === undefined && answerError().failed === undefined && answerError().translated === undefined) {
        try {
          hooks.keySpent?.(undefined);
        } catch (error) {
          say(`model proxy (${policy.id}): keySpent threw`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
      }
      res.end();
      move({ kind: "finish-read", end: "eof", aborted: controller.signal.aborted });
    } catch (error) {
      const phase = finish.phase;
      const failedCode = phase.kind !== "reading" || !phase.read.reply ? rejectionCode(error) : undefined;
      move({ kind: "finish-read", end: "interrupted", aborted: controller.signal.aborted, failedCode });
      downstream.stopKeepAlive();
      // What ended it: this proxy's stall bound (a provider gone silent), its client (which stopped its own request), or an
      // error on the way (the provider's, the network's, a host hook's: `error` says which). A client's stop and many of
      // those errors read alike in their words ("This operation was aborted").
      const endedBy = downstream.stalled ? "stall" : clientLeft ? "client" : "error";
      say(`model proxy (${policy.id}): the request did not complete`, {
        error: String((error as Error)?.message ?? error).slice(0, 200), ended_by: endedBy, ...(ownIndex !== undefined ? { request: ownIndex } : {}),
      });
      if (downstream.stalled && finish.delivery.kind === "attached") {
        // The provider sent nothing for the stall bound: the client is told in words it does not ask again on, at
        // refusedStatus before the answer began, or as the stream's last event after (both APIs' error shapes in one), and
        // a host that ends turns (onFinal) ends this one, its client's next answer request refused until its next turn.
        const words = stalledWords(stallMs);
        if (!res.headersSent) refuse(res, refusedStatus, words, req, MODEL_STALLED);
        else if (eventStream) res.end(`${downstream.eventSuffix()}${stalledEvent(words)}`);
        else res.destroy();
        if (answering && options.onFinal) {
          stopTold = `stopped after ${Math.round(stallMs / 1000)} s with nothing from the model`;
          tellFinal(words, MODEL_STALLED);
        }
      } else if (!res.headersSent) {
        // A client that left is told nothing.
        const words = clientLeft ? undefined : failedAnswerOf(502);
        if (words !== undefined) refuse(res, refusedStatus, words, req);
        else refuse(res, 502, "the provider did not answer", req);
      } else res.destroy();
    } finally {
      downstream.holdStall();
      downstream.stopKeepAlive();
      inflight.delete(controller);
      atGateway.ended(controller);
      try { watchEnd?.(); } catch {}
    }
    // Every paid request the proxy forwarded is booked exactly once, after the client has its answer (or lost it):
    // nothing here can turn an answer into an error the client sees and might pay again for. Its usage and price
    // when the answer is whole and says them; nothing for a provider's error answer; an unknown cost for an answer
    // cut short, one that said no usage, or a usage or a price that could not be read. A booking that fails is
    // reported (the runner stops the node on it).
    if (route.free) return settled();
    const phase = finish.phase;
    const result = phase.kind === "settling" && phase.result.kind !== "never-sent" ? phase.result : undefined;
    const began = result?.read.reply;
    const answered = result?.kind === "eof" ? began : undefined;
    const stoppedByClient = result?.stoppedByClient === true;
    const failedCode = result?.failedCode;
    let usage: ProxyUsage | undefined;
    let usd: number | null = null;
    // Whether `usd` is a figure the provider gave (an error answer's nothing included), not one this proxy made up.
    let own = false;
    let tableUsd: number | null | undefined;
    /** The provider's words when it refused the request inside a successful answer (streamErrorOf, no tokens reported):
     *  booked at nothing. */
    let refusedIn: string | undefined;
    /** The provider's words when its successful answer ended in its error after it reported tokens (or a cost, or after
     *  the model's content streamed): booked at what it reported, as an answer. */
    let erredIn: string | undefined;
    /** That a successful answer said no usage it could read (`unread`): its cost unknown, as for an answer cut short. */
    let noUsage = false;
    // A client may leave once it has read the response's usage (Codex does, at the completion event) while the provider
    // still holds the stream open: what was read of a successful answer is read for its usage as a whole one is. With none
    // in it, the cost is unknown, as for any answer cut short.
    // In the provider's words, the credential and the host's header values cut, then the host's redactor, as its client
    // was sent them.
    const wordsOf = (said: string) => {
      const words = errorCut("error", echoForms([...credentials, ...Object.values(hostHeaders)]), options.redact, (message) => say(`model proxy (${policy.id}): ${message}`));
      return `${words.push(said)}${words.end()}`.slice(0, 300);
    };
    // An error answer cut part way is still an error answer: its status says it was not paid.
    const seen = answered ?? began;
    if (!seen?.ok) {
      ({ usage, usd, own, tableUsd, erredIn } = readEarlyBooking(
        seen?.status, failedCode, answeredErrorRead, asked, policy, options,
        () => providerSaid ?? (length <= window ? tail : `${head}\n${lastOf(tail)}`), wordsOf, say,
      ));
    } else {
      let unread = false;
      const kept = length <= window ? tail : `${head}\n${lastOf(tail)}`;
      try {
        usage = policy.usageOf(kept, body);
      } catch (error) {
        say(`model proxy (${policy.id}): the usage could not be read; the request is booked at an unknown cost`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        usage = { input: 0, output: 0, cacheRead: 0 };
        unread = true;
      }
      // A stream the provider ended in its error event (an overload, a rate limit, a failure, at any point): what it reported
      // before the error is booked at the table's price (or at the cost it stated), a known figure, never the hold. Usage
      // whose every count is 0 (a translation's start, written before the provider said any) reports no tokens.
      const { failed, translated } = answerError();
      if (failed !== undefined && usage && usage.input + usage.output + usage.cacheRead + (usage.cacheWrite ?? 0) === 0) usage = undefined;
      // What the answer's own usage says it cost (OpenRouter's), when no header said: what was paid, as a gateway's header.
      if (reported === undefined && costStated) reported = usageCostOf(kept);
      if (!usage) {
        usage = { input: 0, output: 0, cacheRead: 0 };
        unread = true;
        // A stream that ends in the provider's error with no tokens and no cost reported (a 200 the provider sent before
        // the model's first token, then a rate limit or an overload as an error event): refused, never run, so it cost
        // nothing. Never once the model's content streamed with no usage said, nor once the stream shows it began its
        // output with none of it streamed (outputBeganIn: hidden reasoning, a block a translation held): that was run,
        // and is booked at an unknown cost as any answer cut short. Missing content is no proof of a refusal, and the error
        // a stop's abort ends a stream in (stoppedByClient) is ours, never the provider's refusal: the stop counts it.
        if (!stoppedByClient && failed !== undefined && reported === undefined && !(policy.contentBytesOf && sentOf.bytes("content") > 0) && !outputBeganIn(kept)) {
          refusedIn = planSaid ?? wordsOf(failed.words);
          say(`model proxy (${policy.id}): the provider refused the request inside its answer (${failed.rateLimit ? "a rate limit" : "an error"}); booked at nothing`);
        }
      }
      if (failed !== undefined && refusedIn === undefined) {
        erredIn = planSaid ?? wordsOf(failed.words);
        say(`model proxy (${policy.id}): the provider ended its answer in an error; booked at what it reported${unread && reported === undefined ? " (none: an unknown cost)" : ""}`);
      }
      // A translation's failure in words (wordsErrorOf): an answer that ended in an error all the same, its client asking
      // again. Booked as before, as any answer cut short; only its end says the error.
      noUsage = unread;
      if (translated !== undefined) erredIn = wordsOf(translated);
      // An answer of the client's own that reached it whole and reported its usage: what its whole input billed, kept
      // with the body it was sent with, for the session's next request on its model (policy.inputAfter).
      const billedInput = usage.input + usage.cacheRead + (usage.cacheWrite ?? 0);
      // Under a policy that bounds a request by an earlier bill (policy.inputAfter), each request's bound beside what it
      // billed, numbers only, so a session's log shows the bound never under the bill.
      if (ownIndex !== undefined && policy.inputAfter && !unread && Number.isSafeInteger(billedInput) && billedInput > 0 && inputTokensMax !== undefined) {
        const parts = Object.entries(afterParts ?? {}).filter(([, value]) => typeof value === "number" && Number.isFinite(value));
        // The local count of the body as sent: with a note's bytes where the request carried one, as its bound has them.
        const noted = plainPair && inputTokensMaxWithoutNote !== undefined ? inputTokensMax - inputTokensMaxWithoutNote : 0;
        say(`model proxy (${policy.id}): input bound`, { request: ownIndex, bound: inputTokensMax, by: boundBy, billed: billedInput, ...(localCount === undefined ? {} : { local: localCount + noted, ...tally }), ...Object.fromEntries(parts) });
      }
      // The turn's facts, from an answer that reached its client whole: its input as billed (else the request's bound, the
      // provider's or the local count), its output, and its calls (a whole JSON body's read from it whole).
      if (turnSpan && answered?.ok && failed === undefined && translated === undefined && refusedIn === undefined) {
        const calls = wholeBody ? (length <= window ? toolCallsInBody(tail) : undefined) : toolCalls;
        const read = !unread && Number.isSafeInteger(billedInput) && billedInput > 0;
        turnSpan.open({ ...(read ? { inputTokens: billedInput, outputTokens: usage.output } : inputTokensMax === undefined ? {} : { inputTokens: inputTokensMax }), ...(calls === undefined ? {} : { calls }) });
      }
      // One its client left is kept only when it had ended (policy.ended): a stopped one never is, as what its provider
      // holds of it is not known.
      let finished = answered !== undefined;
      if (stoppedByClient) try {
        finished = policy.ended?.(kept) === true;
      } catch (error) {
        finished = false;
        say(`model proxy (${policy.id}): whether the answer its client left had ended could not be read; it is not kept`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
      }
      // The sealed reasoning of an answer that ended and said its usage, a side or host request's too: whoever carries it
      // back is billed for the same reasoning.
      if (finished && !unread && failed === undefined && translated === undefined && refusedIn === undefined) {
        sealed.keep(made, usage.output);
        if (made.length > 0) sealedMade = made;
      }
      if (measuring && finished && !unread && failed === undefined && translated === undefined && refusedIn === undefined && host === undefined && Number.isSafeInteger(billedInput) && billedInput > 0) {
        billed.delete(billedKey);
        billed.set(billedKey, { body, inputTokens: billedInput, cacheRead: usage.cacheRead, ...(usage.cacheWrite === undefined ? {} : { cacheWrite: usage.cacheWrite }), at: clock(), ...(plainPair?.body ? { clientBody: plainPair.body, ...(inputTokensMax === undefined ? {} : { atMost: inputTokensMax }) } : {}) });
        if (billed.size > BILLED_KEPT) billed.delete(billed.keys().next().value as string);
      }
      // The reasoning an answer of the session's model reported: the most one answer reasoned is what a later request's
      // least output is read from.
      const reasoned = usage.reasoning;
      if (ownModel && !unread && typeof reasoned === "number" && Number.isSafeInteger(reasoned) && reasoned >= 0) reasoningMost = Math.max(reasoningMost ?? 0, reasoned);
      try {
        usd = refusedIn !== undefined ? 0 : unread ? null : options.price?.(asked, usage) ?? null;
        if (refusedIn !== undefined) own = true;
        // A price that is not a number (NaN from a usage it could not sum) is no price: said, and booked as unknown.
        if (typeof usd === "number" && !Number.isFinite(usd)) {
          say(`model proxy (${policy.id}): the price is not a number; the request is booked at an unknown cost`, { usage: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite ?? null } });
          usd = null;
        }
      } catch (error) {
        say(`model proxy (${policy.id}): the price could not be computed; the request is booked at an unknown cost`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        usd = null;
      }
      // What the gateway says it cost is what was paid; the table's figure stays beside it, to audit the table.
      if (reported !== undefined && refusedIn === undefined) {
        tableUsd = usd;
        usd = reported;
        own = true;
      }
    }
    try {
      // A response its client stopped and whose cost is unknown says what streamed of it, for the host to count it by.
      // With the reasoning it never streamed, which the provider can have billed too.
      // What it streamed: its content where the policy reads it, never the provider's framing; else the bytes as sent.
      const streamed = policy.contentBytesOf ? sentOf.bytes("content") : downstream.sentBytes;
      const reasonedBytes = sentOf.bytes("reasoning");
      // The same content as estimated tokens, rounded up once; the bytes as sent count 4 a token.
      const written = !policy.contentBytesOf ? Math.ceil(downstream.sentBytes / 4) : policy.contentTokensOf ? Math.ceil(sentOf.bytes("tokens")) : undefined;
      const stated = policy.outputTokensPerSecondMost?.(body);
      const rate = typeof stated === "number" && Number.isFinite(stated) && stated > 0 ? stated : OUTPUT_TOKENS_PER_SECOND_MOST;
      const sentAt = result?.read.sentAt;
      const openMs = sentAt === undefined ? undefined : Math.max(0, (finish.delivery.kind === "left" ? finish.delivery.at : clock()) - sentAt);
      const contentSeen = policy.contentBytesOf !== undefined && wholeBody !== true && streamed > 0;
      // The input a stopped answer reported at its start (its route's word, else the policy's reading of what was kept):
      // the stop's input is priced by it, its cache reads at their rate, never its whole bound uncached.
      let stopInput: InputRead | undefined;
      let stoppedCachedInput: number | undefined;
      let inputCounted = false;
      if (stoppedByClient && usd === null) {
        try {
          stopInput = routeInput ?? inputReadOf(policy.inputReadOf?.(length <= window ? tail : `${head}\n${lastOf(tail)}`));
        } catch (error) {
          say(`model proxy (${policy.id}): the input its answer reported could not be read; the stop counts its whole input bound`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
        }
        // None reported, behind a gateway that keeps no record of the stop (its figure is the one billed): its input as
        // its provider counts it, asked at the gateway, in place of its bound. A count that fails keeps the bound.
        // Asked ahead where it could be (stopCount), so a slow count still lands within the stop's wait.
        let counted: number | undefined;
        const unread = stopInput === undefined;
        if (unread && gatewayKeepsNoStop(ids, options.gateway === "litellm") && stopCount) counted = await stopCount.atStop();
        // Its input unread, the part its provider was expected to read from its cache (cachedAtSend) at the cache-read
        // rate: of its count where one came back, else of its bound (the cap prices it, stoppedCachedInput below). Said
        // in numbers, so a stop's booking can be read back from its log.
        const cacheRead = counted === undefined ? cachedAtSend : Math.min(cachedAtSend ?? 0, counted);
        if (counted !== undefined) {
          stopInput = { input: counted - (cacheRead ?? 0), cacheRead: cacheRead ?? 0 };
          inputCounted = true;
        }
        if (unread) {
          stoppedCachedInput = counted === undefined ? cachedAtSend : undefined;
          say(`model proxy (${policy.id}): a stopped request's input, its answer having reported none`, { counted: counted ?? null, bound: inputTokensMax ?? null, cacheRead: cacheRead ?? 0 });
        }
      }
      stopCount?.drop();
      const { stopped: bound, ended } = bookingEndOf({
        seen, answered: answered !== undefined, failedCode, routeAnsweredError: answeredErrorRead !== undefined,
        refusedIn, erredIn, filtered: finish.filter.kind !== "none", usd, tableUsd, noUsage,
        stoppedByClient, streamed, written, hiddenTokens, reasonedBytes, contentSeen, openMs, wholeBody, rate, stopInput, stoppedCachedInput, inputCounted,
        seenOnly: gatewayKeepsNoStop(ids, options.gateway === "litellm"),
      });
      // On an origin whose answers state their cost (OpenRouter's, a translation's), the answer's id there, from the start
      // of its body (kept to read its usage, nothing more): the host may ask OpenRouter what it cost by it.
      const generation = stoppedByClient && usd === null && costStated ? openRouterGenerationOf(head) : undefined;
      const stopped = generation ? { ...bound, stoppedGeneration: generation } : bound;
      // The reasoning it reported is the proxy's own reading (reasoningMost), never a booked figure: its output has it.
      const { reasoning: _reasoning, ...tokens } = usage;
      await hooks.afterRequest({ ...tokens, usd, ...(own ? {} : { estimated: true }), ...(tableUsd === undefined ? {} : { tableUsd }), ...(ids ? { providerIds: ids } : {}), ...(served ? { servedHost: served } : {}), ...(sealedMade ? { sealed: sealedMade } : {}), ...stopped }, ticket, ended);
    } catch (error) {
      say(`model proxy (${policy.id}): afterRequest threw; the request was answered and not booked`, { error: String((error as Error)?.message ?? error).slice(0, 200) });
    }
    // An answer whose stop no piece showed before it ended (a whole JSON body): read whole once it is booked.
    if (seen?.ok) tellStops(length <= window ? tail : `${head}\n${lastOf(tail)}`);
    settled();
  };

  const server = createServer((req, res) => { void serve(req, res).catch(() => { if (!res.headersSent) refuse(res, 500, "the proxy failed", req); else res.destroy(); }); });
  // Each connection's own socket, read as it is accepted: a later read by its fd could meet another connection that took
  // the closed fd's number and the same ends.
  if (peerCheck) server.on("connection", (socket: Socket) => accepted.set(socket, socketInodeNow(socket)));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("agentrun-kernel: the model proxy has no port");
  if (peers !== undefined && !peerCheck) say(`model proxy (${policy.id}): peer check off: this host's /proc can't be read for a caller; the session's key alone admits`);
  return {
    url: `http://127.0.0.1:${address.port}`,
    key,
    sideKey: (label: string) => {
      if (!label) throw new Error("agentrun-kernel: a side key needs a label");
      let minted = sideKeys.get(label);
      if (!minted) sideKeys.set(label, (minted = randomBytes(32).toString("base64url")));
      return minted;
    },
    admitProcess: (pid: number | Promise<number | undefined>) => {
      // No check (`off`, no peers, or a /proc it can't read): nothing to pin. A pid still to come may fail: dropped.
      if (!peerCheck) return void Promise.resolve(pid).catch(() => undefined);
      pins.push(Promise.resolve(pid).then((known) => (known === undefined ? undefined : pinOf(known))).catch(() => undefined));
    },
    openTurn: () => {
      stopTold = undefined;
      answered400.clear();
      brokenCalls.given();
    },
    message: (conversation) => brokenCalls.given(conversation),
    close: async () => {
      closing = true;
      for (const c of inflight) if (!draining.has(c)) c.abort();
      // An answer the provider stopped on its content filter is read on to its end and booked first, for FILTERED_DRAIN_MS.
      if (draining.size) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([Promise.all(draining.values()), new Promise<void>((resolve) => (timer = setTimeout(resolve, FILTERED_DRAIN_MS)))]);
        clearTimeout(timer);
        for (const c of inflight) c.abort();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
