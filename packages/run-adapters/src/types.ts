// The seam between AgentRun's hosts and an agent harness that is not Pi, starting with Codex. It is harness-neutral.
// One interface serves both hosts: a DSL host's `runNode` (createHarnessRunner) and serve's runs. Nothing here
// imports a host.
import type { ProviderPolicy } from "./host/proxy.js";
import type { WorkflowDeps } from "@parcha/agentrun-dsl";
import type { Ended } from "./booking.js";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** What a node runner is asked, with the step it runs as under recovery and the node's own turn limit (#1061). */
export type NodeRequest = Parameters<NonNullable<WorkflowDeps["runNode"]>>[0] & {
  step?: { sessionId: string; attempt: number; earlierSessionIds: readonly string[] };
  /** An `agent` node's `max_turns`; applied within the runner's own cap. */
  maxTurns?: number;
};

/** An image a tool answers with: its media type (`image/png`) and its bytes, base64. */
export interface ToolImage {
  mimeType: string;
  data: string;
}

/** One hunk of a file edit, numbered as a unified patch numbers it, each line starting " ", "-" or "+". For a person's
 *  display alone: no model is told it. */
export type EditHunk = { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] };

/**
 * The most characters a host tool's result reaches a harness with: its text as the model reads it (`text.length`). The
 * kernel's tool bridge, which every host tool's result passes on its way to a harness, cuts every result past it: its
 * start, cut where a character ends, then a line saying where it was cut (`[cut at N of M characters]`), the call's end
 * flagged `truncated`; the call's record keeps it whole. A model whose context window the harness knows gets less, its
 * window's share (process/tools.ts resultMaxChars, boundResult): this is the ceiling, never raised by a large window. Each harness tells its CLI to pass a result this long to the
 * model whole: the Claude Agent CLI otherwise saves one past 50,000 characters to a file and tells the model to read it
 * (which a confined session cannot), and Codex cuts the middle of one past its truncation policy. The Claude Agent CLI
 * takes at most 500,000 here.
 */
export const HOST_RESULT_MAX_CHARS = 120_000;

/**
 * How long a harness's end waits for the host calls still running in it once they were told to stop (their signal
 * aborted): a stop, an interrupt, a close. A paid call told to stop may read back what its provider charged before it
 * settles (monid reads a stopped run for up to 15 s), so an end that let it go sooner would leave it unbooked. A call
 * still running past this is let go. No wait at all when no call is running.
 */
export const HOST_CALL_STOP_MS = 20_000;

/** What a host call told to stop is answered with once it ignored the stop for HOST_CALL_STOP_MS (letGoAfter). */
export const LET_GO_TEXT = `let go: it did not stop within ${HOST_CALL_STOP_MS / 1000} s of the stop, so it may or may not have taken effect`;

/**
 * `work`'s own outcome, or `letGo` once `signal` has been aborted for `ms` (HOST_CALL_STOP_MS): a host call told to stop
 * that ignores it is answered here and let go, and its own outcome, if it ever comes, goes nowhere. With no abort it
 * waits for `work` as long as that takes, so only a stop bounds it.
 */
export function letGoAfter<T>(signal: AbortSignal, work: Promise<T>, letGo: T, ms: number = HOST_CALL_STOP_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      timer = setTimeout(() => resolve(letGo), ms);
    };
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", start);
    };
    work.then((value) => (done(), resolve(value)), (error: unknown) => (done(), reject(error)));
    if (signal.aborted) start();
    else signal.addEventListener("abort", start, { once: true });
  });
}

/**
 * The error a turn ends with when its provider stopped the answer on its content filter (Anthropic's `refusal` stop, an
 * OpenAI answer `incomplete` for `content_filter`): a harness's model proxy reads the stop in the answer it passes
 * (`ProviderPolicy.filtered`) and the harness halts the turn with this text at once, so its CLI never asks for the refused
 * answer again. A host reads a run's end by it (agentrun-serve's `moderated`).
 */
export const CONTENT_FILTERED = "content_filter: the model provider stopped this answer";

/**
 * The error codes a provider refuses an answer with on its safety policies, read the same way as a content-filter stop
 * (CONTENT_FILTERED): OpenAI's `cyber_policy` and `bio_policy` (the two Codex 0.164's own client reads), on a Responses
 * stream that ends `response.failed` (`response.error.code`) or on a 400's body (`error.code`). The provider's words with
 * them tell the reader to apply for an access program of the provider's, so a run never ends in them. Every reader uses
 * this list: a harness's model proxy (host/responses-end.ts) and a host that reads a run's end (agentrun-serve's
 * content-filter.ts, from pi-ai's `<code>: <message>`).
 */
export const PROVIDER_REFUSAL_CODES: readonly string[] = Object.freeze(["cyber_policy", "bio_policy"]);

/**
 * What a run on a person's ChatGPT plan ends with once the plan's limit is reached (its 429): the plan's own limit, never
 * the run's spend cap, so nothing here can raise it and nothing tries again. A harness's model proxy answers its client
 * these words (`ProviderPolicy.finalError`) and the harness halts the turn with them; a host shows them as they are.
 */
export const PLAN_LIMIT_WORDS = "Your ChatGPT plan's limit is reached. Manage usage in your ChatGPT settings, then run it again.";
/** The code the proxy's answer carries beside PLAN_LIMIT_WORDS. */
export const PLAN_LIMIT_CODE = "plan_limit_reached";

/** A tool the host gives a session. */
export interface HostTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** `safe`: may run again after a crash. `never`: at most once; a call a crash cut off is reported, never repeated. */
  replay: "safe" | "never";
  /** The tool's answer: its text (cut at HOST_RESULT_MAX_CHARS on its way to the harness), and any images it shows (a
   *  screenshot), which a harness that can show them sends the model with the text; `parked`: the host parked the call
   *  for a person's approval, so it did not run, and the text says it waits. `sessionDir` is the runner's own,
   *  when it has one: a tool that runs a node of its own (the delegate) gives its child a private directory the same
   *  way, by the child's key. `model`: the calling session's model as its harness resolves it (pi's: a pi-ai Model, whose
   *  input and input limits a file read sizes an image by); `output`: where the call's output goes while it runs (the
   *  session's live view of the running tool). Each is absent where a harness has none to give. */
  call(args: unknown, context: { callId: string; signal: AbortSignal; /** The bridge reports the text handed to the harness in tool_end, including any cut at its bound. */ reportsModelText?: true; sessionDir?: (key: string) => string; /** The kernel's attempt at this call: 0 the first time; above 0 when a crash cut an earlier attempt of a replay-safe tool and this one runs it again, so the earlier one may have been sent. */ attempt?: number; model?: unknown; output?(chunk: string): void; /** The session's other tools, called as calls of their own nested in this one (NestedCalls): given to a tool that `nests`, where the harness has a way to. */ nested?: NestedCalls }): Promise<{ text: string; isError?: boolean; images?: readonly ToolImage[]; /** The background processes whose end `text` says, for the call's record (the kernel's ToolAnswer). */ endsRead?: readonly string[]; /** The answer as a value (a computer tool's), its images' data left out: what a script's nested call reads (Codex's code mode) and an MCP client's structuredContent. */ structured?: JsonValue; /** A file edit's changed lines, beside `text`, for a person's display (a joined Claude Code terminal draws them): kept with the call's recorded outcome, read by no model and no script. */ hunks?: EditHunk[]; parked?: true; /** A tool that `nests` ended at a nested call the gate refused (a script that stopped there): an error whose Timeline rows read refused, as the nested call's do, never as a call that ran and failed. */ refused?: true }>;
  /** The tool only calls the session's other tools (tools_call, codemode), each as a call of its own nested in this one
   *  (`context.nested`): each nested call passes the gate as itself and is recorded under its own id, so this call writes
   *  no intent or outcome of its own. A harness runs it again after a crash, its recorded nested calls answered from their
   *  records, never run twice. */
  nests?: true;
  /** Registered and callable (by the gate, and by a nested call: tools_call, a script), but not listed to the model: a
   *  catalog tool of a run whose catalog is deferred (tool-deferral.ts), which the model finds with tools_search. */
  deferred?: true;
}

/**
 * A tool's calls of the session's other tools, each a call of its own nested in the calling one: asked about at the gate
 * as itself (GateCall `nested`), its intent and outcome recorded under `<callId>/<key>` before and after it runs, as a
 * call the model made is. A call the record finished answers from the record, never runs again.
 */
export interface NestedCalls {
  /** Call tool `name` (a session tool, by its host name) with `args`, under `key`: stable for the same call in a rerun
   *  of the calling one. A deny answers `refused` with the gate's words; a park holds until the session lets go, then
   *  rejects. Given `signal`, the call runs on it as well as on the calling one's: a caller that cuts one part of its work
   *  (a learned workflow's node whose sibling failed) cuts that part's call. */
  call(name: string, args: Record<string, unknown>, key: string, signal?: AbortSignal): Promise<NestedResult>;
  /** `value` the first time `key` is asked in this call, and that first value again in every rerun of the call. Given a
   *  function, it is called only the first time: a rerun reads the recorded value and never calls it, so work it does (a
   *  model's request, a paid decision) is done and paid for once. */
  memo<T extends JsonValue>(key: string, value: T | (() => T | Promise<T>)): Promise<T>;
}

/** A nested call's answer. */
export interface NestedResult {
  text: string;
  isError?: boolean;
  images?: readonly ToolImage[];
  structured?: JsonValue;
  /** The gate refused it: `text` is the gate's words, and nothing of it ran. */
  refused?: true;
  /** Its intent was recorded and its outcome lost (a crash cut it): it may or may not have taken effect. */
  interrupted?: true;
  /** It was asked and run (or refused) now, in this attempt of the calling call; false when its answer came from the record. */
  fresh: boolean;
}

/** A tool of a remote MCP server, as the server listed it when its owner saved it (the run's pinned copy). */
export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

/** What an MCP tool call answers: its text, and whether the tool said it failed. */
export interface McpCallResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** One durable record of a session, in the order it was appended. */
export interface SessionRecord {
  kind: string;
  data: JsonValue;
}

/** Where a session's records live: the run's store, written through whoever owns it. A key is one session for its
 *  whole life, across processes. Records are written only through a writer, and one writer holds a session at a time:
 *  `open` takes the session, and from the moment it resolves every writer opened earlier for that key is fenced, whether
 *  or not the new one has written anything. A process whose lease lapsed while it was still alive therefore cannot write
 *  into a session a newer process holds. */
export interface SessionStore {
  read(key: string): Promise<SessionRecord[]>;
  /** Take the session. Resolves once the new holder is durable: every earlier writer of `key` is fenced from then on. */
  open(key: string): Promise<SessionWriter>;
}

/** The one holder that may write a session. */
export interface SessionWriter {
  readonly key: string;
  /** The session's identity across the claims of one holder (a runner's name and a run's id beside the key), for a store
   *  whose claims a holder can lose and take again. A booking of the session whose cost write is refused (its claim lost
   *  as its request answered) hands that booking to the next booking of the same scope in this process, which writes it
   *  before it books any request cut (ModelBooking.bookCut). Absent: nothing is handed on, and such a request is booked
   *  cut. Never shared by two holders: another runner, as one that died, takes nothing of it. */
  readonly scope?: string;
  read(): Promise<SessionRecord[]>;
  /** Resolves once the records are durable, in order. Rejects with `SessionFenced`, writing none of them, once a newer
   *  `open` of the key has resolved. */
  append(records: readonly SessionRecord[]): Promise<void>;
  /** Make every record appended so far survive a lost box, not only a dead process: the kernel calls it after an
   *  effect's start and before the effect runs. A writer whose appends are durable already resolves at once. A wrapper
   *  passes it on (serialWriter): a writer without one is refused at the first effect that needs it. */
  sync(): Promise<void>;
  /** The cut of a record's data before a native journal on this session names and writes it (NativeJournal): each string
   *  in it as the store will keep it. A writer whose store cuts what it is handed (a run's own tool keys, cut from every
   *  write of its journal) hands the same cut here, so a record kept as pieces is named by the text the store holds and
   *  reads back under that name. Absent: records are written as they come. */
  cut?(data: unknown): unknown;
}

/** What one session is. */
export interface SessionSpec {
  /** The session's durable identity: a node step's `sessionId`, or a key of the runner's own for a call with no step. */
  key: string;
  label: string;
  executionPath?: string;
  system: string[];
  /** `system` may lose text from one claim to the next. A learning run's learned text is the case: the launch hook's host
   *  judges it at each claim. A harness that would resend an earlier launch's system prompt on a resume sends this
   *  claim's instead (claude-agent's `systemSnapshot: false`). */
  systemEachClaim?: boolean;
  /** Digests of the parts of `system` that a later claim may withdraw: what a learning run is given of its learned
   *  corrections, which the launch hook's host judges at each claim. Absent when nothing in `system` can be withdrawn.
   *  Some harnesses keep the system text a thread started with in the thread itself: Codex, and an ACP agent with no
   *  system prompt of its own. Such a harness records these digests when it starts a thread, and starts a new thread
   *  (`withdrawnSince`) when one of them is missing from this list. */
  withdrawable?: readonly string[];
  /** Names what the session's agent is told, once the host changed its instructions or tools for good (a run's move to
   *  another version of its agent). Absent until then. A harness that keeps those in the thread records it when it starts
   *  one, and starts a new thread (`startsOver`) once it differs. */
  conversation?: string;
  /** Exactly these tools (a run's remote MCP tools among them, as host tools); the harness's own stay off. */
  tools: HostTool[];
  context: "fresh" | "fork";
  /** The host's one verdict on whether the run's catalog tools are deferred (tool-deferral.ts defersCatalog, and both
   *  tools_search and tools_call allowed). A harness with a tool search of its own (`ownToolSearch`) turns it on exactly
   *  when this is true; absent, it decides by the names alone. */
  deferCatalog?: boolean;
  tier?: NodeRequest["tier"];
  effort?: NodeRequest["effort"];
  thinking?: NodeRequest["thinking"];
  /** The session model's context window in tokens, when the host knows it (its catalog's). Each harness holds every tool
   *  result to its share of it (process/tools.ts resultMaxChars), under HOST_RESULT_MAX_CHARS; a harness that tells its
   *  CLI a window tells it this one. Absent: the harness's own (its adapter's option), else the host's bound alone. */
  contextWindow?: number;
}

/** A paid model request, as the session is about to send it. */
/** A harness's output share (a model proxy's ProviderPolicy.outputShare): how many of a turn's requests on its session's
 *  model it may have in flight at once (`inFlight`), the least output each is sent with so a turn can still finish
 *  (`least`), and the most (`most`: its own clamp, which stands for its model's ceiling where the host lists a lower
 *  one). The cap asks each such request for its share of what the run has left (kernel/cap port.ts sharedOutput).
 *  `beside`: the output tokens a request keeps back, when it is the session's only request in flight, for one side
 *  request its harness may send while it runs (agy's title, held at its own least): priced at the request's output
 *  price, so the side request still fits under the cap after it. Absent: none kept back. */
export type OutputShare = { readonly inFlight: number; readonly least: number; readonly most: number; readonly beside?: number };

/** A request's bounds by itself, where the session's earlier bills may have set its own lower. Its input's (its bytes or
 *  a count of it, sealed reasoning at its answer's output where that is on record), the least output it may be limited to, and
 *  what it asks where that is not what the request itself asks (a share of what the run has left). */
export interface RequestAlone {
  readonly inputTokensMax: number;
  readonly outputTokensLeast?: number;
  readonly outputTokensAsked?: number;
}

/** Of a request's input, the tokens its provider is expected to read from the cache its last recorded answer left, and
 *  when that cache is no longer expected warm, in ms since the epoch. */
export interface RecordedCache { readonly tokens: number; readonly until: number }

export interface ModelRequest {
  model: string;
  /** The most input tokens the request can be billed for (the model proxy's `inputTokensMaxOf`: the body's UTF-8 bytes
   *  plus what the provider adds), undefined when it was not measured. */
  inputTokensMax?: number;
  /** Of `inputTokensMax`, the tokens its provider is expected to read from its cache (the model proxy's
   *  `cachedAfter`): an expectation, never a bound. Absent: none expected. */
  inputTokensCached?: number;
  /** When that cache is no longer expected warm, in ms since the epoch (the earlier answer's read and CACHE_WARM_MS): a
   *  host that admits the request later (a wait for room) prices it uncached from then. Absent: no expiry. */
  inputTokensCachedUntil?: number;
  /** The same, as the session's records say it, on a process with no answer of its own yet: for what a host tells the
   *  model and keeps back, never for what it admits or holds. Absent: none. */
  cachedByRecord?: RecordedCache;
  /** The most output tokens the request asks for, when its body says (the proxy's policy reads it). */
  outputTokensAsked?: number;
  /** The least output it may be limited to and still answer: its answer's 1,024 tokens, plus the least thinking its
   *  provider takes when it thinks (the proxy's policy says). Absent: 1,024. */
  outputTokensLeast?: number;
  /** Its harness's output share (OutputShare), on a request on the session's own model. Absent: none. */
  outputShare?: OutputShare;
  /** What it charges beside its tokens (a decision's per-request and per-image prices), in USD: held with them. */
  feeUsd?: number;
  /** A paid tool call, no model request (a web search's request, a monid call): held at `feeUsd` alone by the cap's tool
   *  rule, `name` and `basis` in a refusal's words. `call`: the tool call it was booked under, written on its
   *  runner.request so the run view puts its charge under that call. `charged_by`: who charges for it (the tool's
   *  provider: parallel, monid, an MCP server, a browser vendor), written there too, as main's charge row names it.
   *  `tool` and `tag`: the tool whose charge it is (a browser's, "browser") and its session, written there for the run
   *  view to place it as main's charge of that tool. `owed`: money its provider is already owed (a browser session's
   *  release, the time a person used): held at `feeUsd` and booked, never asked of the cap's rule, so a run past its cap
   *  or of unknown spend still counts it (main keeps it so: keepHold). `hold`: a hold-only step: money reserved, not
   *  spent; given back on a lost claim, never booked as cut (its holder's charges book the money, each its own step).
   *  `pending`: a step that may settle after its call returns (a fal job its submit left running, settled by a later
   *  answer that names it): judged by the cap's rule like any paid step, held while open and never waited on (no request
   *  waits for it: only a later call settles it). On recovery the hold is booked as the price unless
   *  `pendingEstimate` is set. An estimate counts against the cap while its charge stays unknown.
   *  `ref`: the one booking it names (a browser charge's session and time): a second admit of the same ref is not booked.
   *  `under`: the key of the model session whose tool call it runs in (the CLI's session): a request of that session
   *  still in flight may be the one that asked for the call, unbooked until the call returns (Claude Code books its
   *  cost after its calls, Codex starts a call with its response open), so the call never waits on it (runBooking).
   *  Not written on its record. `within`: the conversations of that session the call runs in (InConversation): its own
   *  and each it descends from, none for the main one; the call then waits on the session's other conversations' requests,
   *  never on these or the main one's. Absent: on none of the session's. `reported`: what it is settled at is the provider's own figure for the call (its answer
   *  says what it charged), not a price this server set; written on its record, so a read of the booking can say how a
   *  charge's figure was reached. `on_model_key`: it was sent on the run's own model key (a fal job through the model
   *  gateway on model_key), whose gateway bills that key for it: written on its record, so the run's usage marks its line
   *  and leaves it out of the paid tools' figure. `least`: the least it may be sent at (a scrape asking fewer pages) and why: a fee
   *  that does not fit is held at what the cap has left when that holds the least (its admission's fitUsd says what was
   *  held), and its sender asks no more than that buys. Not written on its record: the record's hold is the hold.
   *  `reserve`: a call's reserve that its own model request takes over (a workflow `llm` call node's hold, given back
   *  before that request is written): nothing is ever sent under it, so a lost claim's is given back, never booked as
   *  cut, as a hold-only step's is; judged in flight like any step (never `stays`). Written on its record. */
  paid?: { name: string; basis: string; ledgerId?: string; call?: string; charged_by?: string; tool?: string; tag?: string; owed?: true; hold?: true; reserve?: true; pending?: true; pendingEstimate?: true; pendingReceiptKey?: string; ref?: string; under?: string; within?: readonly string[]; reported?: true; on_model_key?: true; least?: { usd: number; basis: string } };
  /** A side call, never its turn's own: on another model than the session's (a client's title, a summary), or the
   *  host's own request beside the harness's (`host`). */
  side?: true;
  /** On the session's model but no answer of the turn (a title, a summary, a child's request): booked as any request, but
   *  no answer the host keeps its wrap-up's reserve back for. */
  unanswered?: true;
  /** It carries the host's note (ModelPort.note) in its body: admitted, it holds the note until it ends, and the note is
   *  told once it is answered (its afterRequest's `ended`), else the host gives it to a later request.
   *  `inputTokensMaxWithoutNote`: its input measured as its client sent it, before the note was placed. */
  noted?: true;
  inputTokensMaxWithoutNote?: number;
  /** Its bounds by itself (RequestAlone). Only a refusal's figures read them (RefusalFigures.freshNeedsUsd), never what is
   *  admitted or held. Absent: not known. */
  alone?: RequestAlone;
  /** Its size as it left (booking.ts InputSize), and the same without the note: kept on its record, a number and its
   *  kind, for a stop's own cost. */
  inputSize?: import("./booking.js").InputSize;
  inputSizeWithoutNote?: import("./booking.js").InputSize;
  /** Its provider counted this request's input: that count stands, and none is taken from an earlier answer's bill
   *  (BeforeRequest.inputTokensCounted). */
  inputByProvider?: true;
  /** What tells a later request that carries this one's input whole (ProviderPolicy.inputMark): kept on its record. */
  inputMark?: import("./host/overhead.js").InputMark;
  /** The conversation the proxy's policy tells it apart by, where the client names none (ProviderPolicy.conversationOf). */
  thread?: string;
  /** The share of a follow-up's input its provider reads from its cache (ProviderPolicy.cachedAcrossTurns). */
  cachedAcrossTurns?: number;
  /** Whether what the last answer reported cached counts where it is more (ProviderPolicy.cachedAsReported). */
  cachedAsReported?: true;
  /** What its client's next request adds to its input when this one is refused for the cap's room and asked again
   *  (ProviderPolicy.againOf: agy keeps the refusal's words as the model's turn, and its person sends the prompt again):
   *  the refusal names the cap that sends that next request, not this one. */
  inputTokensAgain?: number;
  /** A request the host sent beside the harness's own, on the session's own route (its model proxy, under a side key
   *  the proxy minted for this label: ModelProxy.sideKey): a learned workflow's model node, say. The harness's own
   *  requests carry none, and it cannot send one that does: it holds only the session's key. */
  host?: string;
  /** The conversation its client says it is asked in (the model proxy's CONVERSATION_HEADER), when it names one: the
   *  client's own label, opaque to the booking and not written on its record. A host whose harness runs several
   *  conversations at once (pi's subagents) reads it to know whose request a booking is. */
  conversation?: string;
  /** Which of the session's routes it came by, when the session has more than one (ModelProxyOptions.route: a proxy beside
   *  the session's, for a model of another tier): the host prices it by its model and this route, so one model id two
   *  routes price apart is held at the price its route books it at. Absent: the session's own route. */
  route?: string;
  /** The reasoning effort its body asks its model at, as its provider names it (the proxy's policy reads it:
   *  ProviderPolicy.effortOf), when the body names one. What its least output was read at, so words that name its
   *  figures can name it too. */
  effort?: string;
  /** The names of the tools its body offers (host/offered.ts), names alone: kept on its record when they are not its
   *  conversation's last ones. Null: they cannot be said (offeredTools). Absent: not read (a paid step). */
  offered?: readonly string[] | null;
  /** The messages its client says were sent into a turn as it ran, in the conversation it holds, in their words and order
   *  (ProviderPolicy.sentInto): for the harness that sent them, never written on its record. */
  sentInto?: readonly string[];
  /** Its proxy says when it leaves (ModelPort.leaves): admitted, it may still wait, and never leave. */
  leaves?: true;
  /** Aborted when the request's client goes (a stop, a cancel, a lost claim): a request still waiting for room under the
   *  run's cap (runBooking) leaves its line then, admitted for nothing and holding nothing. */
  signal?: AbortSignal;
}

/** What a paid request cost, once it completed. */
export interface ModelUsage {
  /** Only a paid step answered at unknown cost can carry a later charge. */
  awaitingCharge?: import("./reported-charge.js").AwaitingCharge;
  /** A paid step that finished and whose result states no price at all: booked at $0 for the cap, its cost unknown
   *  (`usd` null). A charge reported later still takes its place. */
  unstated?: true;
  /** Record any amount the provider stated above the admission hold. */
  trackOverage?: true;
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
  /** Null when the price is unknown; `estimated` when it is not the provider's own figure (the host's price table's). */
  usd: number | null;
  estimated?: boolean;
  /** Beside the provider's own figure, what the host's price table makes of the same usage: kept to audit the table. */
  tableUsd?: number | null;
  /** `plan`: billed to a person's subscription plan (a ChatGPT plan's token), not by the token: `usd` is null. */
  billing?: "plan";
  /** A request a crash cut off: it left, and no answer came back to this run. Its tokens are unknown (0 here) and its
   *  price is null; the provider may have billed it. */
  cut?: boolean;
  /** A cut request its host held a figure for: booked at that hold (runner.ts CUT_AT_HOLD), the most it can have cost.
   *  Also a request our side stopped part way and booked at its hold (runner.ts STOPPED_RULE, `atMost`). */
  atMostUsd?: number;
  /** A request our side stopped part way, told with its end: the figure it was booked at by what streamed (runner.ts
   *  STOPPED_RULE), its cost, an estimate below its hold. */
  stoppedBookedUsd?: number;
  /** A paid step's hold given back unused (a workflow call node's, its effect never sent the paid request it held for):
   *  nothing was sent and nothing charged, at usd 0. Its record says so, so no reader takes it for a $0 charge or an
   *  unpriced one. */
  givenBack?: true;
  /** On a free model (its known price $0 for every token): booked a known $0 however it ended, `usd` 0, set by the
   *  runner's booking (Admitted.free) on what it tells of the request's end, for a reader to say why it cost nothing. */
  free?: true;
  /** The ids the provider's response gave the request, by header name (the provider's `request-id`, a gateway's call
   *  id such as LiteLLM's `x-litellm-call-id`): what joins this booking to the provider's own log. A cut request has
   *  them only if its response had begun. */
  providerIds?: Record<string, string>;
  /** The host of the deployment the response's gateway says served the request (LiteLLM's api_base, the model proxy's
   *  `servedHostOf`): kept on its booking so a reader can say whose money it drew. */
  servedHost?: string;
  /** The hashes of the sealed reasoning items the answer made, for its booking alone (ModelPort.sealedAnswers). */
  sealed?: readonly string[];
  /** A response its client stopped part way, its cost unknown, with what of it the client was sent (the model proxy's
   *  `stoppedAfterBytes`: its content's UTF-8 bytes where the policy reads it): the host counts it by what streamed
   *  (`Admission.stoppedUsd`), never more than its hold. */
  stoppedAfterBytes?: number;
  /** A stopped response's reasoning budget (the proxy's `stoppedHiddenTokens`): the part of it the reasoning it sent
   *  did not cover, max(0, budget - `stoppedReasoningBytes`), counts beside `stoppedAfterBytes`, never past the hold. */
  stoppedHiddenTokens?: number;
  /** The bytes of reasoning a stopped response sent (the proxy's `stoppedReasoningBytes`). */
  stoppedReasoningBytes?: number;
}

/** The session's model requests, through the runner: every paid request is announced before it is sent, and may be
 *  refused there (a turn cap, the host's budget); its usage is reported when it completes. */
export interface ModelPort {
  /** Admits a paid request, or throws to refuse it. It may return the request's ticket, which names the turn it was admitted as. */
  beforeRequest(request: ModelRequest): Promise<ModelTicket | void>;
  /** Books a completed request. `ticket` is what its own `beforeRequest` returned: requests may be in flight together, so
   *  an answer is booked under the turn it was admitted as, not the latest one. */
  /** `ended`: how the request ended, as the model proxy saw it (booking.ts), what it is booked by; absent (a host from
   *  before it), booked as before, by `usd` and `stoppedAfterBytes`. */
  afterRequest(usage: ModelUsage, ticket?: ModelTicket, ended?: Ended): Promise<void>;
  /** An admitted request leaves for its provider now (ModelRequest.leaves). */
  leaves?(ticket?: ModelTicket): void;
  /** Set by a host whose run waits when the gateway refuses its own key for a spent budget (ModelProxyHooks.keySpent). */
  keySpent?(said?: string): void;
  /** What the session's answered requests have cost; null when one's price is unknown (ModelProxyHooks.spentUsd). */
  spentUsd?(): number | null;
  /** Records the ids a paid request's response gave it, as its headers arrive and before its answer is read. */
  responded?(ids: Record<string, string>, ticket?: ModelTicket): Promise<void>;
  /** Told once per request, as its stream first shows the model's output (ModelProxyHooks.began): a timing mark only. */
  began?(ticket?: ModelTicket): void;
  /** A note its host has for the session's next main-model request (the spend cap's wrap-up), taken by this call; the
   *  session's model proxy adds it to that request's body (ModelProxyHooks.note). `request`: that request as its client
   *  sent it, measured before the note is placed (NoteRequest), so the host prices it as its admission will. */
  note?(model: string, request?: NoteRequest): string | undefined;
  /** The most output one of the session's own answers was billed, as earlier processes recorded them, on this model,
   *  conversation and thread; none where they recorded none. The session's model proxy takes the least output a request
   *  can be limited to from it until it has read an answer itself. */
  outputMost?(model: string, of: { conversation?: string; thread?: string }): number | undefined;
  /** The last of the session's own requests on this model, conversation and thread that was answered with a bill: its mark
   *  and the input billed. None where that request's record has no mark. */
  lastAnswered?(model: string, of: { conversation?: string; thread?: string }): import("./host/overhead.js").RecordedRequest | undefined;
  /** The sealed reasoning items of the session's recorded answers, by hash, each with the output its answer was billed. */
  sealedAnswers?(): Iterable<import("./host/overhead.js").RecordedSealed>;
  /** The note `note` gave back: the request that took it left before its admission (its client gone, a refusal or an
   *  error before `beforeRequest`), so it was never sent, and the host may give it to the next request at once. */
  noteReturned?(note: string): void;
  /** Whether the host judges this session's requests against a spend cap (ModelProxyHooks.measures): false, its model
   *  proxy measures none of them. Absent: measured. */
  measures?(): boolean;
  /** The host's cut of what its session's model requests carry (ModelProxyHooks.cutRequest): each string of every request
   *  body the session's model proxy forwards, given here before the body is measured or sent, comes back with every
   *  secret the host holds cut out of it. Absent: the body goes as its policy shaped it. */
  cutRequest?(text: string): string;
  /** The host's cut of a value that a message says over several of a CLI's transcript records, one to a block under the
   *  message's one id: `records`, handed over in the order they are written, with what each holds of it cut, from the
   *  second on where the first went before. Each string is still `cutRequest`'s to cut. Absent: each record is cut alone. */
  cutRecords?<T>(records: readonly T[]): readonly T[];
}

/** A request about to take its host's note, as its client sent it: its input bound (the provider's count or the local
 *  count where the proxy took one, else its bytes) and the output it asks for and needs at least, as the model proxy reads
 *  them: ModelRequest's figures without the note (its `inputTokensMaxWithoutNote`), the same ones the cap admits it by.
 *  `inputSize`, `conversation` and `thread` as its record would keep them; `inputTokensCounted` as BeforeRequest's, which
 *  the booking adds; `cachedByRecord` and `inputByProvider` as ModelRequest's. */
export type NoteRequest = { inputByProvider?: true; inputTokensMax?: number; inputTokensCached?: number; inputTokensCachedUntil?: number; outputTokensAsked?: number; outputTokensLeast?: number; inputSize?: import("./booking.js").InputSize; conversation?: string; thread?: string; inputTokensCounted?: number; cachedByRecord?: RecordedCache };

/** The USD limit that sized a cut answer at admission, and the least amount that sends its whole request.
 *  With `limit: "turn"` both amounts refer to the turn and its own spend. Equal room counts as the turn.
 *  An absent marker means the run cap, including on records written before the marker existed. */
export type CapCut = { capUsd: number; raiseToUsd: number; limit?: "turn" };

/** A cap's cut figure (CapCut.raiseToUsd) for its step asked again with `tokens` more input than it had (agy keeps the
 *  cut answer whole in its history, and its person sends the prompt again): the same figure before its rounding up to
 *  the cent, the step priced at that input. Undefined when it cannot be priced. Held with the cut on its admission
 *  (ModelTicket.capCut), never recorded. */
export type CapCutAgain = (tokens: number) => number | undefined;

/** A paid request's admission: the turn it was admitted as, which its answer is booked under. */
export interface ModelTicket {
  turn: number;
  /** The most output tokens, thinking included, the request may be sent with: what is left of its host's spend cap can
   *  buy. The session's model proxy writes it into the body; absent, the request goes as asked. */
  outputTokensMax?: number;
  /** Admitted only without its host's note (ModelRequest.noted): its bytes did not fit what is left of the cap. The
   *  request goes as its client sent it, and the note waits for another request. */
  noteDropped?: true;
  /** The input the last billed answer says this request is (BeforeRequest.inputTokensCounted): what the run keeps back
   *  is counted from it. Admission and its hold read the bound. */
  inputTokensCounted?: number;
  /** Limited below the output it asked (`outputTokensMax`) by what is left of its host's spend cap: an answer the provider
   *  cuts at that limit is the cap's cut, said with these figures (turn_end's capCut), never a normal answer. `again`:
   *  what its figure grows by when the step is asked again with more input (CapCutAgain). */
  capCut?: CapCut & { again?: CapCutAgain };
}

/** What the host lends a session. */
export interface SessionIO {
  /** The session's writer, opened by the runner for this attempt. The adapter writes through it and never opens the
   *  session itself, so a drive it restarts cannot take the session back from a newer process. */
  writer: SessionWriter;
  models: ModelPort;
  signal: AbortSignal;
  /** The session's private directory, when the host gives one: its HOME and the harness's own files. */
  dir?: string;
  /** The session's working directory, when the host gives one: the workspace its file tools confine to, absolute. A
   *  harness runs there, so a path the model builds from its working directory is one the host's tools take. Without it,
   *  a harness works in an empty directory of its own. */
  cwd?: string;
  onEvent(event: AdapterEvent): void;
  /** The model may lack the answer of call `callId` (given up on), or with none every answer of the turn (a rebuilt drive). */
  answerLost?(callId?: string): void;
  /** What the host knows of call `callId`, which an earlier process of the run left with no outcome (its command was ended
   *  as the run's runner stopped), in words the model reads in place of "it may or may not have taken effect". An adapter
   *  hands it to each drive it opens (OpenDriveOptions.cutWords). Undefined, or absent: nothing is known. */
  cutWords?(callId: string): string | undefined;
  /** The host's gate, asked about a call of a host tool before anything of it is written (before its intent, and before
   *  the flush a call that runs at most once takes): "allow" runs it; a deny answers the model with the host's words and
   *  runs nothing; a park holds the call, writing nothing, until the session's signal is aborted (the run parks on a
   *  person). Absent: every call runs. */
  gate?(call: GateCall, context?: unknown): Promise<GateAnswer>;
  /** The host's setting now for one of the harness's own tools, by the harness's name for it (Codex's `web_search`), read
   *  again at each ask, so a permission set while the session runs reaches its next request. For a tool no call of which
   *  reaches the gate before it runs: a provider-hosted search runs inside a model request, so the session offers it only
   *  while this says "allow" (a throw reads as "deny"). Absent: the host keeps no per-tool permissions, and what the
   *  session was opened with stands. */
  permission?(tool: string): Promise<ToolPermission>;
  /** A tool the adapter adds of its own (read_skill_file over the session's skills), made the host's: its calls go the
   *  way the host's own tools' do (the run's record of the call and its result, which its Timeline shows, the rule before
   *  a side effect, the host's hooks on the result). An adapter hands every tool it adds through it. Absent: the host
   *  keeps no record of calls, and the tool runs as it is. */
  hostTool?(tool: HostTool): HostTool;
  /** The host's record of a call of the harness's own that runs host tools inside it (Codex's code-mode `exec`): its row,
   *  and each host tool call it makes nested under it, as a host tool that `nests` (codemode) has its calls on every other
   *  harness. Absent: the host keeps no record of calls. */
  ownCalls?: OwnCalls;
  /** What the host has to say to the model beside the session's next message. A harness that keeps its own conversation
   *  reads it whenever it sends one (a person's, or its own that takes a cut turn up again). Absent: nothing. */
  hostNotes?: HostNotes;
  /** Where no cut of a tool result may stand (CutSpan): inside the values the host keeps secret. A harness's tool bridge
   *  takes it (ToolBridgeOptions.crosses). Absent: a result is cut at its bound. */
  crosses?: CutSpan;
  /** Asked when the harness's own process failed a turn with nobody stopping it: whether the host closes, or begins to at
   *  once. A platform that stops a machine may signal every process in it, the harness's beside the host's. Yes: the host
   *  hands the session on, so the turn is left open for its next opening to recover, never ended failed. Absent: no. */
  hostCloses?(): Promise<boolean>;
}

/** The span of `text` no cut may stand inside that covers place `at` (its start < `at` < its end), undefined when none
 *  does, or 'unread' when the host could not read there. */
export type CutSpan = (text: string, at: number) => readonly [number, number] | undefined | 'unread';

/** The host's own words to the model, said once and kept in the conversation (SessionIO.hostNotes). */
export interface HostNotes {
  /** The words still to be said, oldest first. Each goes with the message as a block of its own, never joined to a
   *  person's words, and the session's records hold it as the host's (process/host-notes.ts). */
  due(): readonly string[];
  /** The conversation holds these words, and so does any that later stands in its place: they are due no more. */
  told(words: readonly string[]): Promise<void>;
}

/** The record of a call of the harness's own that host tool calls nest in (SessionIO.ownCalls). Each is said from what the
 *  harness's own stream holds (the call's id, its input, its output), never a made-up id. */
export interface OwnCalls {
  /** A live exec or wait and the part it returned to the model. A missing byte count on an end
   *  means the output was absent or included non-text content. An extra output shares a call id
   *  but has unknown size and answers no script. Independent of the script's one recorded row. */
  scriptPart?(...args: [exec: string, callId: string, part: "start" | { bytes?: number }] | [exec: undefined, callId: string, part: "extra"]): void;
  /** The call started, `input` what it was given (once per call id: a second says nothing). `conversation`: the sub-agent
   *  whose call it is, when it is one's. */
  opened(callId: string, name: string, input: unknown, conversation?: string): Promise<void>;
  /** The host tool call `callId` runs inside the harness's call `parent`: said before the call reaches the gate, so its
   *  row (a refused or parked one's too) names its parent. */
  nestedIn(callId: string, parent: string): void;
  /** The call ended with `output`, `failed` when the harness's stream says it did not do its work (Codex's "Script failed"),
   *  so its row reads failed as a failed call's does (once: a call already ended says nothing). A crash leaves an opened call
   *  open on the host's record: the harness ends it after the resume, from its CLI's answer to it (Codex's recovered exec
   *  output), so its end comes after the rows of the calls it made. */
  ended(callId: string, output: string, failed: boolean): Promise<void>;
}

/** `tool`, a tool the adapter adds of its own, made the host's (SessionIO.hostTool). */
/** Whether a thread started with the `withdrawable` digests `started` holds text this claim withdrew (`now`, this claim's
 *  SessionSpec.withdrawable). A session with nothing to withdraw (`now` absent) never does. A thread with no record of its
 *  digests (started by an earlier build) may hold any of them: it does when this claim offers none. */
export function withdrawnSince(started: readonly string[] | undefined, now: readonly string[] | undefined): boolean {
  if (now === undefined) return false;
  return started === undefined ? now.length === 0 : started.some((digest) => !now.includes(digest));
}

/** Whether a harness that keeps a thread's first instructions and tools starts a new one in place of the thread `started`
 *  records: what it holds was withdrawn (`withdrawnSince`), or the session's agent was changed since. */
export const startsOver = (started: Pick<SessionSpec, "withdrawable" | "conversation">, now: Pick<SessionSpec, "withdrawable" | "conversation">): boolean =>
  started.conversation !== now.conversation || withdrawnSince(started.withdrawable, now.withdrawable);

export const hostedTool = (io: Pick<SessionIO, "hostTool">, tool: HostTool): HostTool => (io.hostTool ? io.hostTool(tool) : tool);

/** Whose it is, in a session whose harness runs sub-agents: the harness's own id for the child's conversation. Absent: the
 *  session's main conversation. The host compares it and shows it, and reads nothing else in it. */
export interface InConversation {
  readonly conversation?: string;
}

/** A sub-agent's conversation: working; between turns, its work done or its next message awaited; or cut off by a lost
 *  process, a stop or a crash, so what it last did is not known. */
export type ChildState = "running" | "idle" | "unknown";

/** A sub-agent the harness started itself, said at its start and at each change of its state or its facts (the same `id`:
 *  the same child). Its text and calls carry its id (InConversation). A harness's turn ends only once every child it
 *  started has stopped running, or the turn was stopped with them. */
export interface ChildEvent {
  readonly type: "child";
  /** The harness's own id for the child's conversation. */
  readonly id: string;
  /** The child that started it; absent, the main conversation did. */
  readonly parent?: string;
  /** The harness's call that started it, when it names one. */
  readonly callId?: string;
  readonly title?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly state: ChildState;
  /** Said with `idle`: its last work failed or was stopped, so what it said last is no answer. */
  readonly failed?: boolean;
}

/** What a harness's own sub-agents support (AdapterFacts.subagents). */
export interface SubagentFacts {
  /** Whether one child can be stopped while the others go on. */
  readonly stopsOne: boolean;
  /** The limits the harness's own settings hold: how many children run at once, and how deep they nest. */
  readonly limits: { readonly number: boolean; readonly depth: boolean };
}

/** A call as the host's gate is asked about it. */
export interface GateCall extends InConversation {
  readonly callId: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** The call runs again after an earlier attempt whose start the log holds (a replay-safe call a crash cut): that
   *  attempt may have been sent, so a refusal never says nothing was. */
  readonly replayed?: true;
  /** A call a running tool made (NestedCalls: a script's, tools_call's), part of a call already let through: the cap's
   *  wrap-up never refuses one, so a call in flight is never cut short, as pi's nested call is not. */
  readonly nested?: true;
}

/** The host's answer before a call's intent: run it, refuse it in these words, or park the run on it. */
export type GateAnswer = "allow" | { readonly deny: string } | { readonly park: true };

/** A tool's setting on the host (SessionIO.permission): it runs, it waits for a person's answer, or it is refused. */
export type ToolPermission = "allow" | "ask" | "deny";

/** Where the person's plan a turn's model requests ran on stands with one of its limits, as its provider last said during
 *  that turn. Only `status` is sure to be there. */
export interface PlanLimit {
  /** The limit, by the provider's name for it (`five_hour`, `seven_day`). An open set. */
  limit?: string;
  /** `rejected`: the limit is reached, and a request was refused on it. */
  status: "allowed" | "allowed_warning" | "rejected";
  /** How much of the limit is used, in percent, from 0 to 100. Absent when the provider did not say. */
  usedPercent?: number;
  /** When the limit resets, in milliseconds since the epoch. */
  resetsAt?: number;
  /** What paid for an answer in the plan's place once the limit was reached, where the provider goes on past it: the
   *  person's own `balance` with it. */
  paidFrom?: "balance";
}

/** Why a provider refused a request made on a person's plan, where its credential was not the reason:
 *  - `plan_limit`: a limit of the plan is reached;
 *  - `forbidden`: HTTP 403. The answer does not say whether the login may not make the request or the plan does not
 *    include the model, so neither is guessed;
 *  - `model_unavailable`: no such model, or none this login has (`status`, where it was not 404). */
export type PlanRefusal = { readonly why: "plan_limit"; readonly limit: PlanLimit } | { readonly why: "forbidden" } | { readonly why: "model_unavailable"; readonly status?: number };

/** An event of a session, as the adapter reports it. The runner adds the node it belongs to. A call's `tool_end` is sent
 *  only once its outcome is durable in the session's records, so a host never shows a result its store does not have;
 *  `result` is the text recorded, when the adapter reports it. A call stopped before its outcome was recorded gets no
 *  `tool_end`: its turn's `turn_end` closes it. */
export type AdapterEvent =
  | ChildEvent
  /** `found`: the open turn's last message, whole, read back from the session's records as another process takes the turn
   *  over. The host may have it from the process before. */
  | ({ type: "text"; delta: string; found?: true } & InConversation)
  /** The model's message ended inside the turn, and another may follow in it (a CLI that resumes a cut answer itself):
   *  what it said so far is one message. */
  | ({ type: "text_end" } & InConversation)
  /** `refused`: the harness turned the call down itself (a tool the session does not have), so `name` is only the
   *  model's words, never a tool of the session's. */
  | ({ type: "tool_start"; callId: string; name: string; args: unknown; parent?: string; refused?: true } & InConversation)
  | ({ type: "tool_end"; callId: string; name: string; isError: boolean; result?: string; truncated?: true } & InConversation)
  /** `stopReason: "length"` only when the turn's final answer was cut at the model's output limit (unfinished), with that
   *  answer's output tokens when the adapter knows them: a host reads the answer as cut, never as the run's end. `capCut`:
   *  the limit at admission and the least amount that finishes the step (ModelTicket.capCut).
   *  `planLimit`: what the provider last said in the turn of the person's plan it ran on, when it said any. */
  | { type: "turn_end"; status: TurnStatus; stopReason?: "length"; outputTokens?: number; capCut?: CapCut; planLimit?: PlanLimit }
  /** The model was given these submissions (the ids `send` or `steer` placed them under): a steer placed mid-turn reaches
   *  it at the turn's next step, after the tool calls in flight. An adapter that records nothing of its own says it, so
   *  its host records the message where the model read it. `next`: no request made so far holds them, the next one does.
   *  `inOrder`: said among the model's words where it took them, so every word before it was said before the message. */
  | { type: "message_taken"; ids: readonly string[]; next?: true; inOrder?: true }
  /** Something of the adapter's own the person should read on the run, in its words (the ACP mirror past its budget): a
   *  host shows it as a step of the run, never as the model's text. `error`: the words are an error the harness reported
   *  on a turn cut before it could end in it, which a host that ends the run on that cut shows as the run's error. */
  | ({ type: "notice"; text: string; error?: true } & InConversation);

/** An event as a host receives it: the adapter's, the runner's own, and the node each belongs to. */
export type HarnessEvent = (AdapterEvent
  | { type: "request_start"; turn: number; model: string }
  | { type: "request_end"; turn: number; usage: ModelUsage; ended?: Ended }) & { key: string; label: string; executionPath?: string };

export type TurnStatus = "completed" | "interrupted" | "failed";

/** A session as `open` found it: new, cut off inside a turn (the adapter owes a recovery turn), or between turns. */
export type SessionState = "new" | "open_turn" | "idle";

/** How a turn no process answers any more ends (AdapterSession.owedTurn), as the run's person reads it. */
export const TURN_UNANSWERED = "The last message may not have been answered.";

export interface AdapterSession {
  readonly state: SessionState;
  /** Whether a turn runs now and no stop has reached it: a stop that comes while none does is no running turn's. Absent:
   *  the session cannot tell. */
  readonly turning?: boolean;
  /** Whether the session's clients were sent its last turn's end and no turn has begun since, the session done with that turn
   *  or not yet: for them no turn runs (`turning` is false), so what they send now is the next turn's, never that one's. */
  readonly ending?: boolean;
  /** Place the input, then send it: a new turn. `id`: the input's own request id (a follow-up's, such as a raised run's
   *  turn), so placing it again is the same input, never the run's first one. `origin`: who wrote it when the person did
   *  not (a trigger's first input, its launch's): an adapter that keeps the run's record writes it with the input. */
  send(text: string, options?: { id?: string; origin?: { readonly [key: string]: unknown } }): Promise<void>;
  /** Resume the turn a crash cut off, from the session's records. Only when `state` is `open_turn`. */
  recover(): Promise<void>;
  /** Record the open turn as ended, interrupted, and send nothing: the turn is not to be resumed (a person stopped it, and
   *  an interrupt writes no end in the session). Only when `state` is `open_turn`; the session is `idle` after, here and
   *  when a later process opens it, and the next `send` is a turn of its own. A host that closes a cut turn of its own
   *  prompt names it (`opening`): that one is withdrawn and never carried. With both `opening` and `stopped`, the host
   *  takes back queued steers, so the session drops its copies. With `opening` alone it leaves them pending. `stopped`: a
   *  person stopped the run, so each call the turn left with no answer is answered as stopped before the turn's end is
   *  written, its sub-agents' too, and the next turn runs none of them. An adapter whose next turn never runs a call an
   *  ended turn left has nothing to do for it. `notByPerson`: that stop was the host's or not known to be a person's, so
   *  the model is told of none. `givenBack`: the messages of the turn (steer) that the host sends again, each
   *  as a turn of its own. They leave the turn, and every other one its harness never had is carried by the next prompt, told
   *  as stopped. Read by an adapter that has `stopUnread`. */
  settleOpenTurn(options?: { opening?: string; stopped?: boolean; notByPerson?: boolean; givenBack?: readonly string[] }): Promise<void>;
  /** Answer as stopped each call the open turn left with no answer, its sub-agents' too, and leave the turn open: a person
   *  stopped the turn and the session goes on, so what comes next runs none of them. A call whose end is recorded keeps it.
   *  A turn stopped before its harness had the person's message is settled instead, the session `idle` after: the message
   *  is no turn of its own any more, and the next prompt carries its words. Only when `state` is `open_turn`. Absent: the harness's next turn never runs a call an earlier turn left. */
  stopCalls?(): Promise<void>;
  /** A client stopped the messages of these ids (steer) before the model read them: none is sent again, and the next
   *  prompt carries their words, told as stopped. The turn stays open. The same id steered again is told as taken. Absent:
   *  the harness keeps no message a stop left unread. `unquoted`: none of their words is carried. */
  stopUnread?(ids: readonly string[], options?: { readonly unquoted?: boolean }): Promise<void>;
  /** Whether a client stopped the message of this id so (stopUnread), in this process or one before it: a host whose
   *  runner was lost before it wrote that down sends it to no turn. Without an id: whether nothing came after the last
   *  message stopped so, so the turn still open was stopped before it, and is not to be recovered. Absent as stopUnread is. */
  stoppedUnread?(id?: string): boolean;
  /** Whether the turn last sent was told to stop here (interrupt), so a host that parks on one of its calls can tell that
   *  the call goes with the turn. Absent: the harness's calls never park beside others that still run. */
  readonly stopped?: boolean;
  /** Whether a client stopped the open turn, by the session's own record and in whichever process: a host that takes the run
   *  over leaves that turn stopped. Absent: its record doesn't say. */
  readonly stoppedOnRecord?: boolean;
  /** Where the program's own log says a person stopped the open turn (interrupt's `byPerson`) and nothing of it ran since: the turn's messages (`turn`),
   *  by which the host knows a turn of its own, and those it had not read (`givenBack`), each the next turn's. The host
   *  settles that turn (settleOpenTurn). Undefined where the log says no such stop. Absent: the program keeps none. */
  stopMarked?(): Promise<{ readonly turn: readonly string[]; readonly givenBack: readonly string[] } | undefined>;
  /** Resolves when the turn in flight ends. `reason`: its engine's own word for a failed end, for the host's log alone:
   *  it is no error of the turn's, so the run's end never reads it. */
  turnEnd(): Promise<{ status: TurnStatus; error?: string; reason?: string }>;
  /** Asked once a turn ended: the end of a turn the session's records still hold open, or whose input they hold with no
   *  turn for it yet; undefined when they hold none. It sends nothing: a turn already running is waited for, and one that
   *  nothing runs ends failed (TURN_UNANSWERED). Absent: the harness cannot tell, and the host ends as the last turn did. */
  owedTurn?(): Promise<{ status: TurnStatus; error?: string }> | undefined;
  /** Stop the turn in flight; calls it left open end interrupted. With `drainMs`, a pause: no new turn is sent, and the
   *  calls in flight run on until their outcomes are recorded, for at most `drainMs`, before the turn stops; the host
   *  refuses new calls and paid requests meanwhile (the runner's `stop` does). An adapter that cannot drain stops at
   *  once, as with no `drainMs`. It only stops the turn: the turn stays open in the session's records, and an adapter
   *  whose session can tell reads `open_turn` after it while it does, so a host that is done with the turn (a person's
   *  stop) settles it with `settleOpenTurn()`, and one that is not (a pause) leaves it for the next process. `byPerson`: the
   *  stop is a person's own, which a session that keeps stops on its record says there (stopMarked), with the turn's
   *  messages that no request of it had (`unasked`, asked at the stop and again as it is written). */
  interrupt(options?: { drainMs?: number; byPerson?: boolean; unasked?: () => readonly string[] }): Promise<void>;
  /** Stop the harness's processes and let go of the session. */
  close(): Promise<void>;
  /** A person's message placed in the turn in flight, at its next boundary, for a harness that takes one mid-turn (pi).
   *  `id`: the request id the placement carries (the host's command), so the host can tell the commit that placed it.
   *  `mode`: "steer" (the default) steers the turn in flight; "followUp" waits for the turn's end and runs as a turn of
   *  its own (a message that answers nothing, such as a trigger's). `origin`: who wrote it when the person did not (a
   *  trigger's message), kept on the message the harness records, as the Timeline shows it. Absent when the harness takes
   *  no message mid-turn: the host refuses the steer in words. A host that lost its runner after the placement hands the
   *  same message on again under the same `id`: an adapter that can tell (claude-agent's) places nothing again. An adapter
   *  whose host keeps the record (a CLI's) says when the model took it (`message_taken`). */
  steer?(text: string, id?: string, mode?: "steer" | "followUp", options?: { readonly origin?: { readonly [key: string]: unknown } }): Promise<void>;
  /** Whether the session holds the message of this id, whether or not its model has it yet: `steer` under that id places
   *  nothing again. One withdrawn before it was placed is not held. Absent: the adapter cannot tell. */
  holds?(id: string): boolean;
  /** Whether the message placed under `id` will never reach the model: its turn is over and the program's history does not
   *  have it (it was handed to the program, which ended before it wrote it). `steer` under the same id places nothing, so
   *  only a new turn delivers it. False while a turn runs or is open. */
  lost?(id: string): Promise<boolean>;
  /** Whether recovering the open turn will carry a previously placed message again. A pending message
   *  awaits its first delivery. Absent when the session cannot tell. */
  resendsOnRecovery?(id: string): Promise<boolean>;
  /** The answer of the session's last turn, where that turn was the message of this id alone, the program's history has the
   *  message, and the turn completed with an answer. Undefined where any of that is missing. Absent when the session
   *  cannot tell. `joined`: other messages may have joined that turn. */
  finished?(id: string, options?: { readonly joined?: boolean }): Promise<string | undefined>;
  /** The session's own model route, for a request the host sends beside the harness's own (a learned workflow's model
   *  node): its model proxy's address with a side key minted for `label` (ModelProxy.sideKey), the model its policy
   *  takes and the API it speaks. Undefined while no proxy is up (no turn has attached one yet). Every model request of
   *  a session goes through that one proxy: the same policy, origin, credential, price and booking. `tier`: the run's
   *  model of that tier instead (a learned workflow's node of a tier), on a proxy of its own beside the session's, with
   *  that model's origin, credential and price and the session's booking; undefined when the session has none for it. */
  port?(label: string, tier?: string): SessionPort | undefined;
}

/** The API a harness's model proxy speaks: what its provider, its keys and its catalog follow from. */
export type Wire = "anthropic-messages" | "openai-responses";
/** A wire a harness's proxy speaks: a Wire, or `gemini-generate`, Google's Gemini API
 *  (`/v1beta/models/<model>:streamGenerateContent`), which only a harness speaks, on serve's gateway alone. */
export type ProxyWire = Wire | "gemini-generate";
/** What a harness's facts say its model is reached on: a ProxyWire of the host's proxy, or `plan`: none, its model is its
 *  vendor's, billed to its owner's plan on the owner's own key (Cursor), so no request of it reaches a proxy of the host's
 *  and no provider, key or catalog of the host's is its. */
export type HarnessWire = ProxyWire | "plan";

/** What a harness is, as its adapter states it: the host reads these and never branches on a harness's name. They
 *  describe the harness; none renames or reshapes what its model sees, and none turns its own built-ins, sandbox or
 *  session machine on. */
export interface AdapterFacts {
  /** The harness's id ("claude-agent", "codex", "opencode"). */
  readonly id: string;
  /** Its name in a sentence ("Claude", "Codex", "OpenCode"). */
  readonly label: string;
  /** The API its model proxy speaks, or `plan` where none of the host's is its (HarnessWire). */
  readonly wire: HarnessWire;
  /** Whether it takes a message mid-turn (else a message waits for the turn's end). */
  readonly steer: boolean;
  /** False when a tool call that started is never run again by a restart, replay-safe or not: the harness's own process
   *  holds the turn, and only its model calls again (a CLI). Absent: a restart reruns a replay-safe call, by the
   *  kernel's rule. */
  readonly rerunsStarted?: false;
  /** An answer a stop cuts while it is written is not in its conversation afterwards: a host tells the model what it had
   *  written. Absent: it keeps the cut answer, or nothing says it drops it. */
  readonly dropsCutAnswer?: true;
  /** A message handed to it before its runner was lost is looked for in its saved session by the next one, which sends it no
   *  second time. Absent: the host goes by its own record alone. */
  readonly promptFromSession?: true;
  /** Its own sub-agents, which the host counts, checks, saves and shows. Absent: it has none, and the host offers none. */
  readonly subagents?: SubagentFacts;
  /** How many times the harness resumes an answer its model's output limit cut, itself, inside one turn (a CLI's own
   *  recovery): above 0, a turn never ends on such a cut until those run out; 0, a cut ends its turn, as pi's does.
   *  Absent: not declared. */
  readonly recoversCutAnswers?: number;
  /** What one run of it holds in memory, in MiB: the host admits runs by it. */
  readonly runMib: number;
  /** The most UTF-8 bytes of one tool result it hands its model: a longer one is cut at its bound (boundResult), so a
   *  host that ends a result with words the model needs keeps the whole within it. Absent: the host's bound alone. */
  readonly resultMaxBytes?: number;
  /** The thinking levels it takes, lowest first: a run's level above its highest runs at that highest. */
  readonly thinking: readonly ("low" | "medium" | "high" | "xhigh" | "max")[];
  /** Its own web search, when the provider runs it: `native`, the provider's search through the session's proxy (its
   *  input read at an allowance); `live`, the harness's own live search, booked per call. None: it has no search of
   *  its own. */
  readonly webSearch?: "native" | "live";
  /** Why its own search (`webSearch`) is not offered to `model` (the run's model as the host names it), in a sentence;
   *  undefined where it is. A host never picks that search for such a model. Absent: offered on every model. */
  readonly webSearchOff?: (model: string) => string | undefined;
  /** Its model is its own, chosen on its own wire's settings, never the host's default for the other harnesses. */
  readonly ownModel: boolean;
  /** It summarises its own conversation as the window it is told fills, and holds that window to one it works well in: on
   *  the host's gateway a model of its wire's vendor has the vendor's own window, up to the input its price first rises at,
   *  never the gateway's stand-in for a window it does not raise. Absent: the window the host's model list says. */
  readonly vendorWindow?: true;
  /** It runs the model's scripts itself (Codex's code mode, its nested calls the host's tools): the host's `codemode`
   *  beside it runs Python alone (the harness's own runs the JavaScript), on every session its adapter's `ownCodemode`
   *  does not answer false for (Codex's runs its code mode on some models only). Absent: the host's codemode is offered
   *  in both languages. */
  readonly ownCodemode?: true;
  /** It defers a run's MCP tools behind a tool search of its own (Claude Code's ToolSearch), so the host offers no
   *  `tools_search` or `tools_call` beside it. Absent: the host's are offered when a run's catalog tools are deferred. */
  readonly ownToolSearch?: true;
  /** Its tool list is the one its thread was started with: a resume takes no new one (Codex's app-server takes
   *  `dynamicTools` on thread/start alone; thread/resume and its settings updates take none). So the host never leaves a
   *  tool out at a claim for a reason a later claim of the same run may lift (a per_run MCP server's credential, handed
   *  with a message): that tool would never come back. Absent: it takes the host's tools again at every claim. */
  readonly toolsFixedAtStart?: true;
  /** Its model proxy forwards with the fetch its launch hands it (ModuleLaunch.fetch, a provider's `fetch`), so a model
   *  only that fetch reaches (one the host's route translates onto its wire: an Ollama model on Messages or Responses) is
   *  its to run. Absent: the host offers it no such model, names none as its default, and refuses one a run names. */
  readonly forwardsRoute?: true;
  /** Whether `error`, the words a turn of it failed in (a host may name the harness before them), are its own refusal of an input too long for the context window
   *  it allows the run's model, before any request is sent: the host ends such a run at a limit of its own, never at
   *  its harness's error. Absent: no failure of it is read as one. */
  readonly refusedForItsWindow?: (error: string) => boolean;
  /** Whether `error`, the words a turn of it failed in (a host may name the harness before them), say that the model's
   *  service gave its step no answer though it was tried again, or sent nothing for the proxy's bound: the host names
   *  that as the failure's class, never the harness's error. Absent: no failure of it is read as one. */
  readonly modelNotAnswering?: (error: string) => boolean;
  /** The model as the harness names it (Anthropic's id has no dot). */
  normalizeModel(model: { provider: string; modelId: string }): { provider: string; modelId: string };
  /** How it is installed and pinned: the line that installs it into a project, the package it pins, and the codes its
   *  own setup errors carry when installing (`install`) or the pinned build (`pins`) is the fix. */
  readonly install: { npmLine: string; spec: string; codes: { install: string; pins: string } };
  /** The problems it has with a host tool's input schema (`tool` by its name, a run's MCP tool's `mcp__<server>__<tool>`):
   *  shapes it drops or retypes, measured on its pinned build, so a grant of an MCP tool would offer the model another
   *  tool than the one granted. None: it takes any schema the kernel's check does. */
  schemaProblems?(tool: string, schema: Record<string, unknown>): string[];
  /** The host's name for a host tool the model names its own way on this harness's tool channel (Claude's
   *  `mcp__hands__<name>`, OpenCode's `hands_<name>`, Codex's `mcp_<server>__<tool>`). Absent: the model's name is the
   *  host's (pi's). A name already the host's comes back as it is. */
  readonly hostName?: (given: string) => string;
  /** Its CLI's own tools, by the name a call reaches the host by, each with the host's table tool it is (Claude's
   *  `Bash` is `bash`): a host holds such a call to that tool's setting. None: its CLI calls only the host's tools. */
  readonly nativeTools?: Readonly<Record<string, string>>;
  /** The input tokens its first model request carries before the agent's own prompt and the person's message: its own
   *  system prompt and tool definitions, as measured on its pinned build (the constant beside its pin says how). A host
   *  prices a cap's least step on it before any run (a save's warning that a cap is below one step and an answer). A
   *  count of what was measured, with o200k_base or from billing (the constant says which). Absent: not measured, read
   *  as 0 (a floor). */
  readonly baseInputTokens?: number;
  /** The policy its model proxy applies, for a host that serves the same route itself (a test's faux harness). */
  policy(options: { model: string; tools: readonly string[]; auth?: "bearer" | "x-api-key"; webSearch?: true | "live"; webSearchAllowance?: number; maxOutputTokens?: number }): ProviderPolicy;
}

/** A session's model proxy, as the host reaches it for its own requests beside the harness's (AdapterSession.port). */
export interface SessionPort {
  /** The proxy's origin, on the loopback interface with a port of its own (ModelProxy.url). */
  url: string;
  /** The side key the request presents, as a bearer token. */
  key: string;
  /** The model the session's policy takes (its own id, as the harness sends it). */
  model: string;
  /** The API the proxy serves: Anthropic's Messages (claude-agent) or OpenAI's Responses (codex, opencode). */
  api: "anthropic-messages" | "openai-responses";
}

export interface AgentAdapter {
  readonly id: string;
  /** Tools the harness runs itself beside the session's host tools (pi's subagent tool, its browser's): offered to the
   *  model as the host tools are, so the host's tools_search lists them and a nested call reaches one by its name. */
  readonly ownTools?: readonly { readonly name: string; readonly description: string; readonly inputSchema: Record<string, unknown> }[];
  /** Problems with a session before anything is spent; an empty list opens it. */
  check(spec: SessionSpec): string[];
  /** Opens the session, restoring it from `io.writer` when its key has records. */
  open(spec: SessionSpec, io: SessionIO): Promise<AdapterSession>;
  /** Whether it runs this session's scripts itself, for a harness whose facts say it has a code mode of its own
   *  (AdapterFacts.ownCodemode) that runs on some models only (Codex's: a model its catalog marks code-mode only). True:
   *  the host's codemode beside it runs Python alone; false: it runs both languages, as on every harness with none. The same
   *  answer for the same spec at every claim, as a harness whose tools are fixed at start keeps them. Absent: the facts
   *  decide alone. */
  ownCodemode?(spec: SessionSpec): boolean;
  /** Whether call `callId` answers a script of the harness's own (Codex's code mode), not the model. */
  answersScript?(callId: string): boolean;
}
