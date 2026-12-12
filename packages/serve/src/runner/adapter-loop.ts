// The kernel's loop for any harness on the adapter contract (AgentAdapter: claude-agent, codex, opencode, and pi through
// runner/adapters/pi.ts): one claimed run, one Harness on the claim's journal (behind the loop's Gate), one session.
// What the loop owns, the same for every harness:
// - the claim and its journal: every commit the loop stages is matched to the commit that carries it (Gate);
// - the run's end: an `agentrun.end` entry with the run row's patch (ended, stopped with why, failed with why) and a
//   stop's take; a park (an ask with the run parked); an interrupt on a lost claim or a shutdown (nothing more written;
//   the session ended with the adapter's interrupt() and then close(), the path a CLI adapter's kill rides);
// - a restart of the Session on the kernel's own fault between a call and its result, under a finite restart limit;
// - the gate before a call's intent (io.gate: the kernel's beforeIntent point, then allow, deny or ask), and the rule
//   before a side effect around every host tool (side-effects.ts: a flush unless the tool is replay-safe, the call, the
//   beforeResult point), on the host-tool path every adapter's calls take;
// - the paid model requests: the runner's booking (modelPortFor), the one ledger, every request through it;
// - the held state (pi.live) reported through deps.live; the commands (steer, approve, deny).
import { ProjectDrain } from "./project-drain.js";
import type { ProjectCheckpoint } from "../source-sync/checkpoints.js";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { type Conversation, type ConversationId, type ConversationRetryPolicy, type ConversationStreamOptions, createRegistry, defineDoc, type EntryId, type EntryRecord, Harness, LiveDoc, ROOT_CONVERSATION_ID, type SubmissionRecord, ToolTask, type Tx } from "@earendil-works/pi-durable";
import { type AdapterFacts, type AdapterSession, type AgentAdapter, type BeforeRequest, billedToPlan, CUT_AT_HOLD, type HostTool, type ModelBooking, modelPortFor, type NestedCalls, type NoteRequest, type OwnCalls, ratedRecords, type Refusal, RUNNER_RECORDS, type SessionRecord, type SessionSpec, sessionSpendOf, turnCostOf } from "@parcha/agentrun-kernel";
import type { KernelHooks, ToolCall } from "./conformance/subject.js";
import { allowancesNowOf, type AnswerData, type ApprovalPrice, ASK_PERSON_WAITING, type AskData, type BudgetData, type CallEndData, type CallStartData, type CallStatus, capNowOf, ceilingNowOf, endedAnswer, type EndData, type JobEndData, keyNowOf, KINDS, MESSAGE_SENT_AGAIN, type MessageData, type RaiseData, type ToolCalls, type TurnStop, toolCalls, withdrawnAnswers } from "./journal-kinds.js";
import { turnEndedOnAsk } from "../store-reads/journal.js";
import { answersQuestion, holdsQuestion, questionWait } from "./wait-cause.js";
import { CAP_REFUSED, CAP_WRAPUP, COMPUTER_NOTE, PAID_CALL_REFUSED, endsTurn, type EntryLike, HOST_PHASE, MESSAGE_ORIGIN, type MessageOrigin, originMatcher, originOf, REQUEST_ENDED, REQUEST_STARTED, RUN_RESUMED } from "../timeline/index.js";
import { raiseFollowUpId, windDownOf } from "../run-view.js";
import { raisedAllowancesOf, runLimitsOf, type RunLimits } from "../run-limits.js";
import { absorbedProviders } from "../prices.js";
import { learningCeilingOf, learningOverCapOf } from "../learning-work.js";
import { connectedLaterWords } from "../mcp-probe.js";
import { durableWait } from "../workflow/pi-versions.js";
import { genAiTracing, type GenAiTracing, type RunTrace, serveVersion } from "../otel/tracer.js";
import { inputSaid } from "../otel/content.js";
import { requestModel, type SpecTrace, tracedEvent, tracedOwner } from "../otel/genai.js";
import { foldCapRaiseState } from "./cap-raise-state.js";

/** The root entries a claim writes before its turn, whatever the run's turns are (its session's key, a phase row, a
 *  takeover's note, its computer's hold, the learning seed it laid, the computer it made): read past when a claim asks
 *  whether the run's root ends on its end (a fresh reopen). */
const CLAIM_BOOKKEEPING: ReadonlySet<string> = new Set([KINDS.sessionKey, HOST_PHASE, RUN_RESUMED, KINDS.learningLaid, KINDS.computerMade, "computer.hold", HELD_KIND, CALL_KIND, PROCESS_WATCH, COMPUTER_CALLS, REQUEST_STARTED, REQUEST_ENDED]);

/** What the run's learned workflow did when it ran first: answered (`text` its answer) or handed the job back (`text`
 *  the agent's first input, runner/workflow-first.ts handbackText). */
type Served = { readonly outcome: "answered" | "handed_back"; readonly text: string };
/** A learned workflow's handback is the server's message to the agent, never the person's. */
const HANDED_BACK_ORIGIN: MessageOrigin = { kind: "server", reason: "handed_back" };
/** A raised run's follow-up is the server's message (the kernel cap's followUpOf), never the person's. */
const CAP_RAISED_ORIGIN: MessageOrigin = { kind: "server", reason: "cap_raised" };
/** The output contract's one retry turn is the server's message too, under one request id per run: pi places it once from
 *  its submission, a CLI's record writes it once, and a claim that finds it on the record never asks again. */
const OUTPUT_RETRY_ORIGIN: MessageOrigin = { kind: "server", reason: "output_retry" };
const OUTPUT_RETRY_REQUEST = "agentrun:output-retry";
type EndCost = Required<Pick<EndData, "costUsd" | "costUpperBound">>;
/** Whether the output retry is on the record at all, answered or not. */
const outputRetryWritten = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): boolean =>
  entries.some((entry) => entry.kind === KINDS.input && (originOf((entry.data as { origin?: unknown } | undefined)?.origin) as { reason?: string } | undefined)?.reason === OUTPUT_RETRY_ORIGIN.reason);
/** Whether the run had its one retry: the input entry the retry wrote (pi's submission, a CLI's record) with the model's
 *  answer after it. One written and never answered (a runner lost between a CLI's record and its send) is not had: the
 *  claim that opens the session again sends it, under the same request id, so it is written once. */
const outputRetried = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): boolean => {
  const at = entries.findLastIndex((entry) => entry.kind === KINDS.input && (originOf((entry.data as { origin?: unknown } | undefined)?.origin) as { reason?: string } | undefined)?.reason === OUTPUT_RETRY_ORIGIN.reason);
  return at >= 0 && entries.slice(at + 1).some((entry) => entry.kind === "pi.assistant" || (entry.kind === KINDS.message && (entry.data as { role?: unknown } | undefined)?.role === "model"));
};
/** The one turn a run is asked to go on when its model ended a turn with no answer (CONTINUE_WORDS) is the server's
 *  message, under one request id per run, as the output contract's retry is. */
const CONTINUE_ORIGIN: MessageOrigin = { kind: "server", reason: "continue" };
const CONTINUE_REQUEST = "agentrun:continue";
/** Whether the run had its one continue: the input entry it wrote (pi's submission, a CLI's record) with the model's
 *  answer after it (pi's, empty or not; a CLI's text). One written and never answered (a runner lost between a CLI's
 *  record and its send) is not had: the claim that opens the session again sends it, under the same request id, so it
 *  is written once, as the output retry is (outputRetried). */
const continueAt = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): number =>
  entries.findLastIndex((entry) => entry.kind === KINDS.input && (originOf((entry.data as { origin?: unknown } | undefined)?.origin) as { reason?: string } | undefined)?.reason === CONTINUE_ORIGIN.reason);
/** Whether the continue is on the record at all, answered or not. */
const continueWritten = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): boolean => continueAt(entries) >= 0;
const continued = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): boolean => {
  const at = continueAt(entries);
  return at >= 0 && entries.slice(at + 1).some((entry) => entry.kind === "pi.assistant" || (entry.kind === KINDS.message && (entry.data as { role?: unknown } | undefined)?.role === "model"));
};
/** Whether the continue's turn ran to its end on the record a claim finds (read before it writes anything): the model's
 *  answer after it, or its turn's end on a CLI's record. A claim that finds it so never sends it again, even when that
 *  turn gave no answer: the model was asked once. */
const continueRan = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): boolean => {
  const at = continueAt(entries);
  return continued(entries) || (at >= 0 && entries.slice(at + 1).some((entry) => entry.kind === KINDS.turnEnd));
};
/** Whether anyone wrote in the run after its first input (a person's follow-up, steer, answer to its question or declined
 *  approval's words, or a trigger's message): pi's user entries with no origin or a trigger's (MESSAGE_ORIGIN read as the
 *  Timeline reads it) and a CLI record's person, steer and trigger messages. The server's own messages (a raised cap, an
 *  approval, a handback, a retry, a continue) are not. A run someone wrote in is theirs to watch: a turn of theirs that
 *  shows nothing (a CLI's /compact, a trigger's message that needs no reply) ends as it is, never asked to go on. */
const someoneWrote = (entries: readonly EntryRecord[]): boolean => {
  const originAt = originMatcher();
  let inputs = 0;
  for (const entry of entries) {
    const marked = originAt(entry as unknown as EntryLike);
    const data = entry.data as { role?: unknown; origin?: unknown } | undefined;
    if (entry.kind !== "pi.user" && entry.kind !== KINDS.input && !(entry.kind === KINDS.message && (data?.role === "person" || data?.role === "steer"))) continue;
    inputs += 1;
    if (inputs === 1) continue;
    const origin = entry.kind === "pi.user" ? marked : originOf(data?.origin);
    if (origin === undefined || origin.kind === "trigger" || origin.reason === "approval_declined") return true;
  }
  return false;
};
import { failureOf } from "./failure-of.js";
import { type AlsoRow, type Claim, ClaimRefused, type Command, type CommandOutcome, deniedText, type EndOfRunAnswer, type EndRepair, type EndOfRunKept, type EndOfRunTurn, type Loop, type LoopDeps, type LoopEnd, type LoopFactory, CAP_CUT, CONTINUE_WORDS, NO_ANSWER_WORDS, noAnswerEnd, noteOf, OUTPUT_LIMIT, RELEASE_MARGIN_MS, releaseBoundMs, stopEnd, type StopReason } from "./loop-contract.js";
import { LoopStop } from "./loop/loop-stop.js";
import { carriedRecordCut, type HeldRedact, mustHold, requestCut } from "./redact.js";
import { deniedText as setToDenyText, ENDED_WHILE_WAITING, refusedText, STOPPED_WHILE_WAITING } from "../refusal-words.js";
import { ADAPTER_API } from "../turn-end.js";
import { providerStatus } from "../key-refusal.js";
import { answerText, REFLECT_PREFIX, reflectRequestId } from "./end-of-run.js";
import { END_CUT_FIELD } from "./metrics.js";
import { agentEntriesOf, approvalOf, BOOKING_WRITE_MS, CLOSE_MS, CUT_STEP_MS, END_PATCH_MS, END_SIBLINGS_MS, END_PATCH_UNKNOWN, endRepairMs, PARK_SIBLINGS_MS, REAL_TIMER, type BoundTimer, readAgain, STOP_SETTLE_MS, commandRequest, cutOf, cutWords, DEFAULT_RESTART_LIMIT, entriesOf, findData, Gate, heldReporter, INPUT_REQUEST, Interrupted, KernelFault, lastAnswerText, Parked, quiet, restartLimited, saidNothing, cutBlank, writesEntry, writesSubmission } from "./loop.js";
import { outputMiss, outputRetryWords } from "../answer-json.js";
import type { PiRun, PiSessionIO, PreIntentAnswer, PreIntentCall } from "./adapters/pi.js";
import { answerOnce, HAND_BACK, handBackOf } from "./hand-back.js";
import { isComputerCommand, type JournalHold, journalHold } from "./computer-journal.js";
import { endsOn, type HeldSpec, isHeldCommand, type JournalHeld, journalHeld, runningOn } from "./held-run.js";
import { HELD_KIND, heldWords } from "../computer-held.js";
import { CALL_KIND, COMPUTER_CALL, PROCESS_WATCH, callBudgetMs } from "../computer-channel.js";
import { COMPUTER_CALLS, type ComputerCallRecord, recordingCalls } from "../computer-calls.js";
import { channelCallOf, type LoopComputer, runChannelCall } from "./computer-channel.js";
import type { ParkCause } from "../workspace/computer-kept.js";
import type { ScriptComputer } from "../workspace/run-tools.js";
import { COMPUTER_HANDOVER_KIND, COMPUTER_HOLD_KIND } from "../computer-commands.js";
import { journalSessions } from "./sessions.js";
import { CAP_TOLERANCE, capReachOf, centsMoney, DECISION_SESSION, FIT_TOLERANCE, freeLimitNearest, freeRequestsIn, freeWrapUpDue, freeWrapUpWords, localRequestsIn, noteFor, OVER_CAP_END, overCapEnd, overCapOf, paidRefusal, type PricedRequest, requestFigures, runCap, SERVER_NOTE_LABEL, SPEND_CAP_REACHED, typicalCost, wrapUpWords, type RunCap, type RunCapOptions, type RunDecisions, type RunTools, TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { PORT_PROVIDER, portModels, type PortModels, refusedForItsWindow, tierProvider } from "../port-models.js";

/** The run's cap's config, as its spec gives it: the kernel runCap's options but its sessions (the loop's own), and
 *  `beside`, what was spent beside the run's sessions on its behalf (learning-end.ts shadowBesideOf: its audit's shadow
 *  run), which every gate of the run reads with its sessions' spend (runBooking's sessions.beside, overCap, the
 *  wrap-ups). None: nothing is. */
export type RunCapConfig = Omit<RunCapOptions, "sessions"> & {
  beside?(): Promise<number | null>;
  /** The launch's ceiling (RunLaunch.ceilingUsd, ceiling/1): how far its host may raise the cap, which the wrap-up counts
   *  to. A raise's is the loop's (ceilingNow). Undefined: the cap alone. */
  ceilingUsd?(): number | undefined;
  /** What the run's own model key holds under raised budgets (run-limits.ts launchAllowancesOf), for a raise whose host
   *  grew the key with it. Undefined: a run on no key of its own. */
  keyOf?(limits: RunLimits): number;
};
import { bookedIn, type PaidBooking, type PaidCallRefused, stopRunWith } from "../paid-calls.js";
import { sideEffect } from "./side-effects.js";
import { McpClaimRefused } from "./mcp-claim.js";
import { CODEMODE, defersCatalog, isCatalogWire, TOOLS_CALL, TOOLS_SEARCH } from "@parcha/agentrun-kernel";
import { metaTools } from "./meta-tools.js";
import { Fenced } from "../store/index.js";
import { storeFault } from "../store/fault.js";
import { answerAsServed } from "../answer-json.js";
import type { ClaimMcp } from "./mcp-run.js";
import { inFlightAt, type RequestFigures, reserveFor, stepAndAnswerFor, type WrapUpRead, wrappingUp, wrapUpTaken, wrapUpText } from "../wrap-up.js";
import { LEARNED_CARD_FIELDS, LEARNED_CLIP, LEARNED_WORKFLOW_TOOL, learnedApprovedTools } from "../learned-workflow.js";
import { failedRecord, LEARNED_ALLOWED, LEARNED_NODES, learnedCallRan, refusedRecord } from "../learned-nodes.js";
import { warnHoldShort, warnNoUsage } from "../print.js";
import { type StepMarks, stepMarks, stepNow } from "../step-marks.js";
import { type FeedbackData, feedbackOf, jobEndOpen, pendingFeedbackOf } from "./feedback-round.js";
import { handbackText, servedAnswerOf, servedAnswerText, WORKFLOW_FIRST, WORKFLOW_FIRST_CALL, type WorkflowFirst, type WorkflowFirstData, type WorkflowRevise } from "./workflow-first.js";
import type { Withheld } from "./learning-served.js";
import { unsentWhile } from "./unsent-models.js";

/** The end of a harness's own call (Claude Code's WebSearch) the gate held and then let run: the host ran nothing of it,
 *  and the harness's next call runs it. */
export const OWN_TOOL_RELEASED = "Allowed after it waited; the agent's own tool runs it on its next call.";

/** A pause or resume row on an agentic run, refused in main's words (runs.ts pause): only a workflow run pauses. */
export const AGENTIC_PAUSE_REFUSED = "Only a workflow run pauses here: an agentic run's turn is stopped with POST /runs/{id}/stop.";

/** What a raise meets, as the kernel cap's checkRaise reads it (run-adapters/src/kernel/cap/park.ts): the run's cap, the
 *  pause it waits at (none while it works) and its last raise, with the pause that one answered. */
export type RaiseState = { capUsd: number | undefined; final?: boolean; pause?: string | undefined; lastRaise?: { to: number; pause?: string | undefined } };
/** The kernel cap's answer to a raise: raised (and whether it resumes a paused run), a retry of the last, or refused. */
export type RaiseCheck =
  | { raised: true; resumes: boolean; pause?: string; refused?: undefined; retry?: undefined }
  | { retry: true; resumed: boolean; raised?: undefined; refused?: undefined }
  | { refused: string; raised?: undefined; retry?: undefined };

/** The gate's answer for a call: run it, ask a person (`ask` with fields its card shows before the call's input: a
 *  learned workflow's MCP actions; `because`, why a call its setting allows asks anyway, its ask's own field and never
 *  one of the call's arguments), or refuse it (with the words the model reads, or generic ones). */
export type GateAnswer = "allow" | "ask" | "deny" | { readonly deny: string } | { readonly ask: Readonly<Record<string, unknown>>; readonly because?: string };

/** A call put to a person: its card's input, and the gate's reason when a call its setting allows asks anyway. */
type AskedCall = PreIntentCall & { readonly because?: string };

/** An asked call's card: the gate's own fields (`shown`) first, so a card cut at its preview's bound (ARGS_PREVIEW_BYTES)
 *  still names them whatever the input's size, then the call's input, which the model wrote, without any field of
 *  theirs; a learned_workflow call's card fields (LEARNED_CARD_FIELDS) are only ever the gate's. */
function cardOf<A extends Record<string, unknown> | undefined>(tool: string, shown: Readonly<Record<string, unknown>> | undefined, args: A): A | Record<string, unknown> {
  if (!shown && tool !== LEARNED_WORKFLOW_TOOL) return args;
  return { ...shown, ...Object.fromEntries(Object.entries(args ?? {}).filter(([key]) => !(shown && Object.hasOwn(shown, key)) && !(tool === LEARNED_WORKFLOW_TOOL && LEARNED_CARD_FIELDS.has(key)))) };
}
/** The gate before a call's intent; `askedAs`, when it has one, names a call as a person is asked about it (its settings
 *  key, as main's pending approval names it), else the call is asked about by its own name. `replayed`: asked again for a
 *  call run again after an earlier attempt that may have been sent, so a refusal's words never say nothing was sent. */
/** `ran`: the calls of a tool the run's journal shows (toolCalls: run to a good end, and every one with a result), read
 *  now (a tool's own ask counts by it, with the calls its gate let through that have no result yet). `approved`: whether
 *  a person has approved the call by its id (its answer in the journal an allow, or their approve for it waiting to be
 *  taken), so a call its tool asks about that a person approved is counted with those let through before it runs; with
 *  `reasoned`, the call asks for a reason of its own (`because`: a tool quota's ask, its tool's own), which only its own
 *  approval answers, never the approved card of a learned_workflow call it is nested in. */
export type SpecGate = ((call: ToolCall, options?: { readonly replayed?: boolean; readonly ran?: (tool: string | ((name: string, args: unknown) => boolean)) => Promise<ToolCalls>; readonly approved?: (callId: string, reasoned?: boolean) => Promise<boolean> }) => GateAnswer | Promise<GateAnswer>) & {
  readonly askedAs?: (tool: string, args?: unknown) => string;
  /** A tool's setting now, by any name a call reaches the gate by (a harness's own, Codex's `web_search`), read again at
   *  each ask: what the session reads (SessionIO.permission) for a tool no call of which reaches the gate before it runs. */
  readonly permission?: (tool: string) => Promise<"allow" | "ask" | "deny">;
  /** What the session reads (SessionIO.permission) for a tool no call of which reaches the gate (Codex's live search):
   *  `permission`, but a deny for a tool a run's tool quota covers, since no such call can be counted or put to a person.
   *  None: `permission`. */
  readonly sessionPermission?: (tool: string) => Promise<"allow" | "ask" | "deny">;
  /** The run's learned workflow a learned_workflow call's arguments name (its name and its digest, workflow-first.ts
   *  workflowDigest), or undefined for a name the run has none of: what the record of such a call the gate refuses
   *  names (learnedEntry). */
  readonly learnedOf?: (args: unknown) => { readonly workflow: string; readonly digest: string } | undefined;
};

/** What one claimed run's adapter loop runs. */
export interface AdapterRunSpec {
  readonly adapter: AgentAdapter;
  /** The adapter's facts on the owner's table (harness-table.ts factsOf: a module's harness's too); undefined for one with
   *  none. Always given: what codemode and tool search read, so a caller names them. */
  readonly facts: AdapterFacts | undefined;
  readonly session: SessionSpec;
  /** The person's first message, sent once, on the run's first claim. */
  readonly input: string;
  /** Who wrote the first message when the person did not: a trigger's (its launch's inputOrigin, with the launch's own
   *  owner flag). The first input is then written as that origin's, never the person's. */
  readonly inputOrigin?: MessageOrigin;
  /** Who keeps the run's visible record (its calls and messages, as the one reader reads them). Absent: the adapter
   *  (pi's own tasks and entries). "loop": a harness whose records are resume log only (a CLI's session): the loop writes
   *  the person's input, each host-tool call's start (after the gate, before the call) and end, and what the model said
   *  (its text events, at each call and turn boundary), and ends interrupted a call a crash or a fault left open. */
  readonly record?: "loop";
  readonly hooks?: KernelHooks;
  /** The gate's answer for a call, before its intent: run it, refuse it, or ask a person (the run parks). A refusal may
   *  carry the words the model reads (`{ deny }`: where the deny was set, a pin's words); a bare "deny" gets generic ones. */
  readonly gate?: SpecGate;
  /** The run's one cap (the kernel's runCap, built by the loop from the run's own sessions): every paid request of the
   *  run, its model requests, its paid tool calls and its decisions, is admitted and booked through it. An uncapped run
   *  gives capUsd: () => undefined. */
  readonly runCap: RunCapConfig;
  /** This claim's model-request retry policy over the loop's defaults. A provider whose failed request may already be
   *  billed can disable automatic retries for every conversation in the claim, including its subagents. */
  readonly retry?: Partial<ConversationRetryPolicy>;
  /** The run's cap, when it has one (filled from the run's launch): its figure, and what a refusal does to the run (the
   *  kernel cap's parkOf: parked with a pending budget for a refusal a raise could fix, else failed in its words), at the
   *  cap the run is held to when it parks (`capUsd`: the newest raise's, else the launch's), which its pending budget
   *  names and the next raise is checked against. */
  readonly cap?: {
    readonly capUsd: number;
    park(refusal: { message: string; forGood: boolean; figures?: Refusal["figures"] }, capUsd: number): { outcome: "parked"; pending: BudgetData["pending"]; words: string } | { outcome: "failed"; error: string };
    /** The kernel cap's raise rule (checkRaise), as E2 hands it in: the loop never imports the cap. Absent: a raise is
     *  refused, the run having no cap rule to raise by. */
    checkRaise?(state: RaiseState, raiseUsd: number): RaiseCheck;
    /** The kernel cap's follow-up (followUpOf): the server's words a raised run goes on with. */
    followUpOf?(capUsd: number): { readonly text: string };
    /** "never": the run's host never raises it (RunLaunch.raises), so a paid step of a tool call the cap refuses for room
     *  answers the call and pauses nothing (paid-calls.ts Ledger.raises); a refused model request still parks the run.
     *  Absent: the step pauses the run, which parks at its next request. */
    readonly raises?: "never";
  };
  /** How long a person's stop waits for the turn to settle before the run is failed in words (a tool call that ignores
   *  its abort). Default STOP_SETTLE_MS. */
  readonly stopSettleMs?: number;
  /** How long a park waits for the calls pi started beside the parked one (siblingsSettled) before it seals. Default
   *  PARK_SIBLINGS_MS. */
  readonly parkSiblingsMs?: number;
  /** How long the run's end waits for the model requests still out beside its last answer (endSiblingsSettled) before it
   *  books each cut at its hold (cutAtEnd). Default END_SIBLINGS_MS. */
  readonly endSiblingsMs?: number;
  /** The run's agent: named to the end-of-run step (endOfRun, below), which a spec without it cannot be asked. */
  readonly agentId?: string;
  /** The learned workflow the run starts on, before its agent's first turn (runner/workflow-first.ts workflowFirstOf):
   *  run once through the session's own learned_workflow tool (its gate, record, ledger and cap), its answer the run's
   *  answer, or its handback the agent's first input. Absent: the agent takes the run from its first turn. */
  readonly workflowFirst?: WorkflowFirst;
  /** The learned workflow the money rule stopped (workflow-first.ts costLineOf): one that fits the run, or one the
   *  agent's own tool would run (toolStopsOf), which its tool then leaves out: the loop keeps why on the root
   *  (WORKFLOW_FIRST, outcome needs_revision, the two numbers) as the agent takes the run. The stop asks for no compile. */
  readonly workflowRevise?: WorkflowRevise;
  /** The run's end-of-run step, when its spec builds one (over the per-claim resources it holds, its Archil claim among
   *  them), the run's only one (none without it): asked in the end turn while the claim is held, before
   *  a tool host's beforeRelease and the run's release, its rows in the end's commit. */
  readonly endOfRun?: EndOfRunTurn;
  /** What the claim laid of the run's learning seed (runner/learning-seed.ts): the learned workflows it was given, by
   *  name, and what the launch hook's host withheld of it (runner/learning-served.ts), by item, with why. The loop writes
   *  it on the root (KINDS.learningLaid) as this claim opens. Absent for a run that does not learn. */
  readonly learningLaid?: { readonly workflows: readonly string[]; readonly withheld?: readonly Withheld[] };
  /** The run's work folder, as its file tools resolve a path: what the end-of-run turn's refusal under work/.learning/
   *  reads an absolute path against. Absent: a relative path, or the box's, still counts. */
  readonly workRoot?: string;
  /** The harness's working directory (a CLI's, SessionIO.cwd), which the absolute paths its calls name are built from:
   *  kept on each call's start in the record (CallStartData.cwd), so the run's rows name such a path by its name in the
   *  workspace (store-reads/journal.ts runTimeline). */
  readonly cwd?: string;
  /** The end's patch beside its state: the run's outcome, cost and metrics, read when the end is written and carried in
   *  its commit. Bounded (END_PATCH_MS): a reader that stalls gives no patch, and the end is still written, its cost and
   *  metrics unknown (END_PATCH_UNKNOWN), and its runner reads it again after the end (end-repair.ts) with `after` set:
   *  the claim is let go by then, so the run's journal is read apart from it (Store.readJournal), never through it. */
  readonly endPatch?: (end: EndData, after?: true) => Promise<Pick<EndData, "outcome" | "costUsd" | "metrics">>;
  /** The run's cost for its end, read apart from the end's patch and in place of the patch's own `costUsd`: one cheap
   *  read of its booking (metrics.ts runCostOf), so a patch whose metrics run past END_PATCH_MS never takes the cost with
   *  them. Bounded by END_PATCH_MS too: a read that fails is read again (END_COST_TRIES in all, within the bound), and
   *  late or failing every time, the cost is unknown (null), the answer every reader of the ended run then gives. */
  readonly endCost?: () => Promise<EndCost>;
  /** For tests: the timer the end's bound (END_PATCH_MS) on its patch and cost is armed on. Default: the real one
   *  (REAL_TIMER). */
  readonly endPatchTimer?: BoundTimer;
  /** Optional moved-project capture, only after actual dispatch has drained. Failure remains an explicit terminal receipt. */
  readonly projectCheckpoint?: { capture(signal: AbortSignal): Promise<ProjectCheckpoint>; uncertain(): ProjectCheckpoint; readonly timeoutMs?: number };
  /** The most a booking whose write has begun is waited for before an answer's cost, a park or the end goes on without
   *  it. Default BOOKING_WRITE_MS. */
  readonly bookingWriteMs?: number;
  /** For tests: the end has closed admission and is about to wait for pending requests to withdraw. */
  readonly endWaitForAdmissions?: () => void;
  /** For tests: awaited once the end's cut of the requests still out (cutAtEnd) has read the session's bookings, before
   *  it claims them: what lets a request answer in between. */
  readonly endCutRead?: () => Promise<void>;
  /** Handed the run's own Harness commit once it opens (and after each restart's re-open): what a mark of the run's
   *  commits through, so a commit after the claim is lost is refused by the fence like any other. */
  readonly harnessReady?: (commit: Harness["commit"]) => void;
  /** The run's computer when it speaks the protocol (a sandbox, a desktop or a phone): the loop answers the computer call
   *  channel's rows on it (runner/computer-channel.ts). On a desktop or a phone, with the person's hold on it
   *  (workspace/computer-hold.ts): the loop commits the hold's changes to the run's journal, which the server reads
   *  (computer-routes.ts), and applies the person's take-over and hand-back rows to it (runner/computer-journal.ts). */
  readonly computer?: LoopComputer;
  /** The run's desktop or phone as a codemode script gets it (RunTools.computer): the script's `computer` (meta-tools.ts),
   *  each of its calls a nested call of the run's computer tools. Absent: a script has no `computer`. */
  readonly scriptComputer?: ScriptComputer;
  /** What the model is told once its claim gave it a computer in place of an earlier claim's (computer-deps.ts
   *  computerReplacedNote): placed in this pass's first main-model request that can carry a note, as the cap's wrap-up
   *  is (ModelPort.note), so it reaches every harness mid-turn, and written as the server's row (COMPUTER_NOTE) once a
   *  request carrying it is answered (one that fails gives it back to the next). Absent: the computer is the run's first,
   *  or the same one. */
  readonly computerNote?: string;
  /** What the model is told once in its run when its desktop or phone holds none of the run's files (computer-deps.ts
   *  computerFilesNote): placed as the replaced computer's note is, after it when both are due, and written as the
   *  server's row (COMPUTER_NOTE, marked `files`) once a request carrying it is answered; read at each claim, so a resume
   *  never tells it again. Absent: the run's folder is mounted in its computer, or it has no desktop or phone. */
  readonly computerFilesNote?: string;
  /** What the model is told once in its run when its computer reaches less than the internet (computer-deps.ts
   *  computerReachNote: nowhere, or the hosts of its list): placed as the replaced computer's note is, after it and before
   *  the files note, so the first request carries it, and written as the server's row (COMPUTER_NOTE, marked `reach`) once
   *  a request carrying it is answered; read at each claim, so a resume never tells it again. Absent: the computer's
   *  network is open, or there is no computer. */
  readonly computerReachNote?: string;
  /** The run's computer held for its owner (a run started with `hold: true`, computer-held.ts): the agent's first input
   *  waits for the owner's start, and the run's end waits for the owner's release (runner/held-run.ts). */
  readonly held?: HeldSpec;
  /** Lets this spec's resources go once the loop writes nothing more through them: called once, after its Session and
   *  Harness are closed, when its pass ends (a restart's included) and at the run's end. Never throws out: a failure is
   *  logged, and the end stands. `parked`: the pass ended in a park, for that cause, which keeps the run's computer
   *  (`keptWords`) and says the cause on its owner's live view. */
  readonly release?: (how?: { readonly parked?: ParkCause }) => Promise<void>;
  /** The run's pull request checkout removed from its folder (pr-checkout.ts), once; the release finds it done. The run's
   *  end calls it before its commit, so no run reads final while its folder still holds the pull request's code. Never
   *  throws out: a failure is logged. Absent: the run has no checkout. */
  readonly endCheckout?: () => Promise<void>;
  /** A park of this pass keeps the run's desktop, phone or sandbox for its resume (computer-for-claim.ts ClaimComputer.keeps): the
   *  words the loop says so in on the run's timeline as it parks (computer-deps.ts computerKeptWords), read at the park.
   *  Absent, or undefined at the park (the run's gate turned the computer off since the pass began): a park lets the
   *  computer go, and the timeline says nothing of keeping it. */
  readonly keptWords?: () => string | undefined;
  /** The park's keep written before the loop says it (computer-for-claim.ts ClaimComputer.keepRow), only once
   *  `keptWords` read at the park say it keeps: true when the park will keep the computer, so `keptWords` are said only
   *  then. Absent: they are said as the park begins. */
  readonly keep?: () => Promise<boolean>;
  /** The run waits on no one (an audit's shadow run, runner/audit.ts AUDIT_PARKED): where it would park (an approval, a
   *  raise of its cap, a person's answer) it ends failed at once in these words, saying what it would wait on, every call
   *  still waiting withdrawn in the end's commit (parkClaim). Absent: it parks. */
  readonly neverWaits?: string;
  /** The run is a learning child of another run (a check's replay, an audit's shadow): its cap is already its share of
   *  that run's learning bound, so its own end-of-run step (its grader's request) is held to its cap, never given
   *  learning's runaway bound past it again (capAdmitting). Absent: a run of the job. */
  readonly learningChild?: true;
  /** The session runs on its owner's own sign-in, a plan-billed recipe's claim having laid not every key saved for it
   *  (cli-run-spec.ts): a trigger's message is refused in these words, never sent into it (steer). Absent: taken. */
  readonly personOnly?: string;
  /** What the spec's tool host bindings registered (tools.ts ToolHost's onConversation, beforeResume, beforeRelease),
   *  run where main's per-run process runs them (app.ts): each agent conversation's creating commit, once the claim's
   *  Harness is open and before anything in it resumes, and when the claim lets the run go (its end, a park, a
   *  shutdown) with the Harness still open. hostLifecycle() collects them as a ToolHost registers them. */
  readonly lifecycle?: HostLifecycle;
  /** The claim's remote MCP servers, as the spec builder's mcpForClaim opened them (runner/mcp-run.ts): their tools reach
   *  the session through the loop's gate, a command row makes them fresh again, and the pass's end lets them go. Absent:
   *  the run grants no MCP tool. */
  readonly mcp?: ClaimMcp;
  /** The run's model key holder (claim-secrets.ts claimModelKey), which its model routes read at each request: a command
   *  row opens it from the run's launch again before the command reaches the session, so a message's key (a replacement,
   *  or a run's first) is the one its next request carries. Absent: no gateway here, and the routes read the server's keys. */
  readonly modelKey?: { fresh(): Promise<void> };
  /** The JSON Schema the run's final answer's last json block meets (its revision's definition.output_schema). An answer
   *  that misses it is asked again once, in the same session under the same cap (the output contract's retry); absent:
   *  the run's answer is never checked here. */
  readonly outputSchema?: unknown;
  /** The model route its requests take, as the run's GenAI trace names it (otel/genai.ts TracedRun): the provider id its
   *  model is named by, the host its requests go to, its model. Each where the spec knows it; absent, its spans name none.
   *  `routes`: the session's other routes (a subagent's tier), by the name its requests carry (ModelRequest.route).
   *  `agent`: the agent the run is of, its id and its name as its row has them; `caller`: who the run was started for, its
   *  launch's (RunLaunch.caller). The loop cuts both (tracedOwner). */
  readonly trace?: SpecTrace;
}

/** A tool host's lifecycle, as its bindings registered it: run by the adapter loop (AdapterRunSpec.lifecycle). */
export interface HostLifecycle {
  readonly onConversation: readonly ((tx: Tx, conversationId: number) => void | Promise<void>)[];
  readonly beforeResume: readonly ((harness: Harness) => void | Promise<void>)[];
  readonly beforeRelease: readonly ((harness: Harness) => void | Promise<void>)[];
  /** Run when the claim stops waiting on its beforeRelease (the release's bound passed), with the Harness still open and
   *  their writes still taken: what a host books of the time it knows so far, for what it could not let go. */
  readonly releaseCut?: readonly ((harness: Harness) => void | Promise<void>)[];
  /** Asked when the run's turn ends on its question to the person (ask_person), before it parks: a tool host holding
   *  something the person may still use while they answer (the browser's open session, its live view, its page) holds the
   *  person's time for it under the run's cap and answers a PersonWait, and the run waits in its claim (the browser's
   *  hand-over waits the same way). Undefined from every host (nothing open, no room under the cap, or past the wait's
   *  bound): the run parks. `since` (ms): when the wait first started, kept in the journal, so a later claim's wait keeps
   *  the first one's bound. */
  readonly personWait?: readonly ((harness: Harness, callId: string, since: number) => Promise<PersonWait | undefined>)[];
}

/** The request ids of the person's messages placed as turns (loop.ts commandRequest). */
const COMMAND_REQUEST_PREFIX = commandRequest(0).replace(/0$/, "");
/** How a session's turn ended (AdapterSession.turnEnd). */
type TurnEnd = Awaited<ReturnType<AdapterSession["turnEnd"]>>;

/** What a CLI's request held at a cut turn (TurnCut) is refused with: the turn ended at the person's question. */
const TURN_CUT_AT_QUESTION = "the turn ended at its question to the person";

/** What a learning child's request after its deadline (LoopDeps.pastDeadline) is refused with, once its cancel stopped it. */
const PAST_LEARNING_DEADLINE = "this learning run reached its deadline: nothing more is sent";

/** What a run that waits on no one (AdapterRunSpec.neverWaits) would have waited on, by its park's cause: its end says so. */
const WAITS_ON: Readonly<Record<ParkCause, string>> = {
  approval: "a person's approval of a tool call",
  answer: "a person's answer to its question",
  cap: "a raise of its cap",
  refusal: "a raise of its cap",
  workflow: "a person's approval of a tool call",
};

/** A CLI's turn cut at a turn-ending host tool's call (ask_person; timeline endsTurn). pi ends its turn on the tool's
 *  control.terminate; a CLI hands the tool's answer to its model and goes on. So once the call's end is on the record
 *  (arm), the CLI's next request of its main model is held, never admitted or booked, and asks for the cut: the CLI has
 *  the answer by then, so the loop stops the turn there and reads it as ended on the question, as pi's is (the run parks
 *  on the person, or waits for them in its claim). While armed, what the model says is not on the record: pi's turn says
 *  nothing after the call either. Another call after it (one answer's several calls) disarms it, and the turn goes on, as
 *  pi's does when not every call of a round ends it. */
interface TurnCut {
  /** The turn-ending call `callId` ended on the record: the next main request cuts the turn. */
  arm(callId: string): void;
  /** Another call came after it: the turn goes on. */
  disarm(): void;
  readonly armed: boolean;
  /** A main request while armed: held until the cut is done, then refused (TURN_CUT_AT_QUESTION). Asks for the cut. */
  hold(): Promise<never>;
  /** Resolves once a held request asks for the cut. */
  readonly asked: Promise<void>;
  /** The cut is done, or the turn ended without one: held requests refused, and the cut unarmed for the next turn. */
  done(): void;
}

function turnCut(): TurnCut {
  let armedAt: string | undefined;
  let ask!: () => void;
  let asked = new Promise<void>((resolve) => (ask = resolve));
  const held: ((error: Error) => void)[] = [];
  return {
    arm: (callId) => void (armedAt = callId),
    disarm: () => void (armedAt = undefined),
    get armed() {
      return armedAt !== undefined;
    },
    hold() {
      ask();
      return new Promise<never>((_, reject) => held.push(reject));
    },
    get asked() {
      return asked;
    },
    done() {
      armedAt = undefined;
      for (const reject of held.splice(0)) reject(new Error(TURN_CUT_AT_QUESTION));
      asked = new Promise<void>((resolve) => (ask = resolve));
    },
  };
}

/** A tool host's hold while the run waits in its claim on the person's answer (HostLifecycle.personWait): the person's
 *  time it holds goes with drop(), once the answer comes or the run ends or parks; `lapsed` settles, in words, when the
 *  hold can no longer stand (the cap refused more of the person's time, or what it kept is gone), and the run parks. */
export interface PersonWait {
  readonly lapsed: Promise<string>;
  /** The run parked on this hold's lapse (not a lapse the answer's placement overrode): the host records why it let go. */
  confirmed?(): void;
  drop(): void;
}

/** A HostLifecycle and the ToolHost members that fill it: what a spec's ToolHost takes, and hands the loop. */
export function hostLifecycle(): HostLifecycle & {
  register: { onConversation(write: HostLifecycle["onConversation"][number]): void; beforeResume(settle: HostLifecycle["beforeResume"][number]): void; beforeRelease(stop: HostLifecycle["beforeRelease"][number]): void; releaseCut(book: NonNullable<HostLifecycle["releaseCut"]>[number]): void; personWait(hold: NonNullable<HostLifecycle["personWait"]>[number]): void };
} {
  const onConversation: HostLifecycle["onConversation"][number][] = [];
  const beforeResume: HostLifecycle["beforeResume"][number][] = [];
  const beforeRelease: HostLifecycle["beforeRelease"][number][] = [];
  const personWait: NonNullable<HostLifecycle["personWait"]>[number][] = [];
  const releaseCut: NonNullable<HostLifecycle["releaseCut"]>[number][] = [];
  return {
    onConversation, beforeResume, beforeRelease, releaseCut, personWait,
    register: {
      onConversation: (write) => void onConversation.push(write),
      beforeResume: (settle) => void beforeResume.push(settle),
      beforeRelease: (stop) => void beforeRelease.push(stop),
      releaseCut: (book) => void releaseCut.push(book),
      personWait: (hold) => void personWait.push(hold),
    },
  };
}

/** The conversations a tool host sees (onConversation), as main's harness gives them: the agent's, the root and any
 *  subagent's pi opens (its record names its owner: the task, and the conversation it ran in), never the loop's own
 *  session records (no owner, and not the root). */
export function agentConversation(record: { readonly id: number | ConversationId; readonly owner?: { readonly taskId: unknown } }): boolean {
  return Number(record.id) === Number(ROOT_CONVERSATION_ID) || record.owner !== undefined;
}

/** On the run's root: the spec's onConversation writes for it are owed (a phase made the root while the spec was built,
 *  before the spec's lifecycle was known). Set in the root's creating commit, cleared in the commit that makes them, so a
 *  claim lost in between leaves them to the next claim. */
const RootWritesOwed = defineDoc<{ owed: boolean }>({ kind: "agentrun.root-writes-owed", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({ owed: false }), checkpointWhen: () => false });

/** What the loop lends the spec for one Session: the run's Harness (pi adds its turns to it). */
export type AdapterRun = PiRun & {
  /** The run's one cap's handles, made before the spec is (so a tool host binds them at its bind): its decisions, its
   *  paid calls (a charge outside any call, a browser release's, books here too) and its proxied models by label (a
   *  learned workflow's model nodes). Read from the spec's runCap once the spec is known. */
  readonly ledger: RunLedger;
  /** The runner's one redactor (LoopDeps.redact; runner.ts), the same instance: the spec gives it to every place a secret
   *  could reach text (the session's model proxy, the model route's translation, its log lines), and its claim carries the
   *  run's own tool keys into (claim-secrets.ts). */
  readonly redact: HeldRedact;
  /** The claim's signal (LoopDeps.signal): aborted on a lost claim or the runner's shutdown, never on a person's stop. A
   *  spec's per-claim resources let go of what they hold at once on it (the run's Archil mount credential). Absent where
   *  no loop gave one (a spec built alone). */
  readonly signal?: AbortSignal;
  /** The claim's signal, also aborted by any stop of the run (a person's stop or cancel among them): what a spec waits on
   *  while it is built (a CLI harness's first-use install), so a stop ends that wait at once and never the work it waits
   *  for. Absent where no loop gave one. */
  readonly stopped?: AbortSignal;
  /** The runner's presence incarnation (LoopDeps.incarnation): with the claim's runner, who keeps a computer a park pins
   *  to its runner (computer-for-claim.ts ClaimLaunch.holder). Absent where no loop gave one. */
  readonly incarnation?: string;
  /** A cut for the run's end's computer calls (RunTools.end, its endCut), made as the end begins: aborted when the
   *  runner's close cuts the tool hosts' release (LoopDeps.releaseBy: its window less its reserve), or, with no close,
   *  at the release's own bound from then (releaseBoundMs). Absent where no loop gave one. */
  readonly endCut?: () => AbortSignal;
  /** The runner's fence on the claim (LoopDeps.stillHolds): the spec's holds sweep the run's scratch at its end only
   *  while it says held (spec-holds.ts). Absent where no loop gave one: nothing is swept. */
  readonly stillHolds?: () => boolean | Promise<boolean>;
  /** LoopDeps.claimLost: the spec's holds leave the run's computer for this runner's next claim of the run when it says
   *  the claim was lost (spec-holds.ts). Absent where no loop gave one: a lost claim's computer goes as before. */
  readonly claimLost?: () => boolean;
  /** LoopDeps.handBack: a request the run needs refused because the runner is closing hands the run back to resume
   *  (claim-secrets.ts: the plan's renewal). Absent where no loop gave one. */
  readonly handBack?: () => Promise<void>;
  /** Stages the run row's `summary` on the next commit of this pass that writes a root entry of `kind` whose data `test`
   *  takes, in that commit (a tool host's wait on the person, its claim held: the server tells run.needs_input by the
   *  summary). Absent where no loop gave one. */
  readonly rowSummaryOn?: (kind: string, test: (data: Record<string, unknown>) => boolean, summary: string | null) => void;
  /** Says a step of the host's own on the run's timeline: one `phase` row (HOST_PHASE) with `summary`, at the time it is
   *  said. Said while the spec is built (before the loop makes the run's root), it is written in the root's creating
   *  commit; said after, at once. Absent where no loop gave one (a spec built alone). */
  readonly phase?: (summary: string) => void;
  /** Records that the claim made the run's own computer, of `kind` (computer-for-claim.ts ComputerForClaimDeps.onMade):
   *  its kind in the run's journal (KINDS.computerMade), once per claim, so a later claim knows the run had one
   *  (computer-journal.ts hadComputer) however this one ends. Told while the spec is built, before the run's root exists,
   *  it is written in the root's creating commit, before any request of the claim; told after (a sandbox made at the
   *  run's first call of it), at once. Absent where no loop gave one. */
  readonly computerMade?: (kind: string) => Promise<void>;
};

/** What the adapter loop hands a run's tool host: the run's decisions, paid calls and proxied models, on its one cap. */
export interface RunLedger {
  readonly decisions: RunDecisions;
  readonly paid: RunTools;
  /** The session's proxied models for a request the host sends beside the harness's own, under `label` (portModels on
   *  the session's port), read at each request: a spec may take them at its build, before the session opens; a request
   *  made while no port is up (no session, or a harness with none) finds no model. `tier`: the run's model of that tier
   *  (AdapterSession.port's `tier`), listed under tierProvider(tier). */
  models(label: string, tier?: string): Promise<PortModels>;
  /** A paid call the run's cap refused that pauses the run (an agent's ask for a person's browser time: main's paidCall
   *  pause): its pause is journaled at once, as a refused request's is (pauseAtCap), and the run's next request is refused
   *  in its words, so the run parks there with the cap's figures. A take-over's refusal pauses nothing: it is not called. */
  pause(refusal: Refusal): Promise<void>;
  /** A paid call of the agent's own its cap had no room for, on a run no raise will come to, which the run went on without
   *  (paid-calls.ts Ledger.refused): kept on the run's root for its view (PAID_CALL_REFUSED). A native tool task (the
   *  browser's) runs in no host tool call's ledger, so it is told here. Absent: none is kept. */
  refused?(refusal: PaidCallRefused): Promise<void>;
  /** The store's flush (what the runner's flush before a side effect runs): a record a tool writes during its call that
   *  must be on disk before the call's next step leaves the box (a browser session's open, before its vendor is asked). */
  flush(): Promise<void>;
  /** Whether the run's cap can judge a paid step now. False while the run's spec is built (its cap is the spec's): a paid
   *  step asked then waits for the spec, so a step the build itself waits on (a computer's hold before its create,
   *  compute-cost.ts) is not asked until this is true. Absent: it always can. */
  judges?(): boolean;
  /** Settles once `judges` is true (the spec built), and fails as the spec's build fails: how a reader in another process
   *  (the runner's computer meter for a run's own process, run-child-deps.ts) learns it, where `judges` can't be asked at
   *  once. Absent: it always can. */
  judged?(): Promise<void>;
}

/** pi's retry of a model request that failed in a way it retries (a provider's 429, overload or 5xx, a dropped connection,
 *  a stream cut mid-answer): up to 8 more attempts, 2s doubling to at most 30s apart (about two and a half minutes in all),
 *  so a provider's capacity outage of a minute or two is waited out, not the run's end. Each wait is the harness's own
 *  durable sleep; a subagent's conversation runs on the same settings. */
export const MODEL_RETRY: ConversationRetryPolicy = { enabled: true, maxRetries: 8, baseDelayMs: 2_000, maxAgentDelayMs: 30_000 };
/** pi-ai's retries inside one attempt, of a request the provider refused before any output (a 429 or a 5xx, through the
 *  session's proxy, which passes on its retry-after): after the wait the provider asked for, up to 30s, else its own short
 *  backoff. Each is a new request through the proxy, judged by the cap and booked as any other: a refusal books nothing. */
export const MODEL_STREAM: ConversationStreamOptions = { maxRetries: 2, maxRetryDelayMs: 30_000 };

export interface AdapterLoopOptions {
  /** How many times pi restarts a call's task cut off without progress before it ends it (restart_limit); finite.
   *  Default DEFAULT_RESTART_LIMIT. */
  readonly restartLimit?: number;
  /** pi's retry of a model request that failed retryably. Default MODEL_RETRY. */
  readonly retry?: ConversationRetryPolicy;
  /** pi-ai's retries inside one attempt. Default MODEL_STREAM. */
  readonly stream?: ConversationStreamOptions;
  /** The gate's clock (epoch ms): when an ask was asked and answered, and when a wait in the claim on the person's answer
   *  started. Default Date.now. */
  readonly now?: () => number;
  /** For tests: awaited once a turn ended on its question to the person, before the wait in the claim (or the park, with
   *  nothing to hold open) takes their messages. */
  readonly beforePersonWait?: () => Promise<void>;
  /** The runs' GenAI tracing (otel/tracer.ts). Default the process's, from its OTEL_* env: none unless an OTLP endpoint is
   *  set. A run in its own process is given its channel's (tracer.ts postedTracing), its runner exporting; a test gives
   *  its own, over an in-memory exporter. */
  readonly tracing?: Promise<GenAiTracing | undefined>;
  /** The run's log, for its loop's step marks (step-marks.ts); none says none. In a run's own process, its runner's. */
  readonly log?: (line: string) => void;
}

/** The most of a harness's own turn error a failed run's summary keeps. */
const TURN_ERROR_MAX = 500;

/** A paid call's refusal an earlier claim kept (KINDS.pausePending) whose pause never landed: the newest one with no
 *  pause (KINDS.budget), no end and no park on a person's question (KINDS.personAsked: the turn ended on the ask with no
 *  next request, so the refusal is spent, and the person's answer is no retry of the call) after it. Undefined when there
 *  is none. */
export function pendingPauseOf(entries: readonly { readonly kind?: string; readonly data?: unknown }[]): Refusal | undefined {
  for (let at = entries.length - 1; at >= 0; at--) {
    const entry = entries[at]!;
    if (entry.kind === KINDS.budget || entry.kind === KINDS.end || entry.kind === KINDS.personAsked) return undefined;
    // A kept refusal, or none: a drop kept as null (the call would since fit, or the turn ended on a question).
    if (entry.kind === KINDS.pausePending) return (entry.data ?? undefined) as Refusal | undefined;
  }
  return undefined;
}
/** How long a turn's end waits for the runner to hand on the rows it has not yet (LoopDeps.deliverNow). */
const DELIVER_NOW_MS = 5_000;
/** How long a server note (the replaced computer's, a wrap-up), once a request took it, waits for that request's
 *  admission before a later request may take it. A request that leaves before its admission gives it back as it goes
 *  (ModelPort.noteReturned): this is only the backstop for a path that never does. A proxy's token count and admission
 *  take well under it. Once admitted, the request holds the note until it ends, however long it streams. */
const WRAP_UP_OFFER_MS = 30_000;
/** A server note a request may carry: the replaced computer's (no field), where the computer reaches (`reach`), where
 *  the run's files are (`files`), the cap's wrap-up (`cap`) or the free limit's (`freeLimit`). */
type ServerNote = { words: string; reach?: true; files?: true; cap?: { leftUsd: number; capUsd: number; nonePriced?: true }; freeLimit?: number };

/** A note the model was told (it begins with SERVER_NOTE_LABEL) as the server's row for it says it: the words after the
 *  label, their first letter a capital, since the row is the server's already ("AgentRun: …", timeline.ts CAP_WRAPUP). */
const rowWords = (told: string): string => {
  const words = told.startsWith(SERVER_NOTE_LABEL) ? told.slice(SERVER_NOTE_LABEL.length) : told;
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
};

/** `text` cut to at most `max` UTF-16 units, never inside a character: a high surrogate the cut leaves alone goes too. */
const cutWhole = (text: string, max: number): string => {
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/** pi's answer entry: the timeline reads an error answer (stopReason "error") as the run's error row. */
const PI_ASSISTANT = "pi.assistant";

/** A CLI turn's error as pi's own error answer, the one main's harness writes for it (harness-app.ts assistantMessage):
 *  the harness for provider and model, the error's words, $0, so the timeline shows its error row in those words. */
const cliErrorAnswer = (harness: string, error: string, at: number) => ({
  role: "assistant",
  agentrunRequestOutcome: { kind: "answer" },
  content: [],
  api: ADAPTER_API,
  provider: harness,
  model: harness,
  stopReason: "error",
  errorMessage: error,
  timestamp: at,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
});

/** The turns a session's records booked (its runner.turn records), in order. */
/** `records` less the requests a provider the server absorbs charged (prices.ts absorbedProviders) and their turns: what
 *  the run's own cap counts, as the kernel cap's `absorbs` leaves them out of its figures. */
export function withoutAbsorbed(records: readonly SessionRecord[], absorbed: ReadonlySet<string>): readonly SessionRecord[] {
  const turns = new Set<unknown>();
  for (const record of records) {
    const data = (record.data ?? {}) as { turn?: unknown; charged_by?: unknown };
    if (record.kind === RUNNER_RECORDS.request && typeof data.charged_by === "string" && absorbed.has(data.charged_by)) turns.add(data.turn);
  }
  return turns.size === 0 ? records : records.filter((record) => !((record.kind === RUNNER_RECORDS.request || record.kind === RUNNER_RECORDS.turn) && turns.has((record.data as { turn?: unknown } | undefined)?.turn)));
}

export function turnsOf(records: readonly SessionRecord[]): number[] {
  return records.filter((record) => record.kind === RUNNER_RECORDS.turn).map((record) => (record.data as { turn?: unknown }).turn).filter((turn): turn is number => typeof turn === "number");
}

/** The turns whose requests were side requests (their runner.request record marked `side`, or under a `host` label):
 *  a client's call on another model, a summary, or the host's own request beside the harness's (a learned workflow's
 *  model node). They are no answer's own. */
function sideTurnsOf(records: readonly SessionRecord[]): Set<number> {
  const side = new Set<number>();
  for (const record of records) {
    if (record.kind !== RUNNER_RECORDS.request) continue;
    const data = record.data as { turn?: unknown; side?: unknown; host?: unknown };
    if (typeof data.turn === "number" && (data.side === true || typeof data.host === "string")) side.add(data.turn);
  }
  return side;
}

/** What the request that just answered cost, from the session's records, and the bookings that answer gives (`turns`),
 *  among the runner.turn records no answer was given yet (`given`). The answer reads its own conversation's (`own`: the
 *  turns its conversation asked; absent, every turn): a booking of a conversation asking beside it (a subagent's child,
 *  answering at about the same time) is left for that conversation's answer, neither read nor given. A side request's
 *  booking (sideTurnsOf) is given and never read: it is no answer's, and it stays on the run's ledger and cap. The answer
 *  reads its conversation's requests booked since the answer before it, their booked figures summed (a conversation asks
 *  one at a time, so that is its own; were a retry ever booked without an answer of its own, it would be summed in), null
 *  when any is unknown; undefined when none is booked. Each booking is given once, so one unknown figure stays that
 *  answer's, never every later answer's. */
export function bookingOfAnswer(records: readonly SessionRecord[], given: ReadonlySet<number>, own: (turn: number) => boolean = () => true): { turns: number[]; usd: number | null | undefined } {
  const side = sideTurnsOf(records);
  const turns: number[] = [];
  let usd: number | null | undefined;
  for (const record of records) {
    if (record.kind !== RUNNER_RECORDS.turn) continue;
    const turn = record.data as { turn?: unknown; usd?: unknown; bookedUsd?: unknown; rule?: unknown; billing?: unknown };
    if (typeof turn.turn !== "number" || given.has(turn.turn)) continue;
    if (side.has(turn.turn)) {
      turns.push(turn.turn);
      continue;
    }
    if (!own(turn.turn)) continue;
    turns.push(turn.turn);
    // By the kernel's one rule (turnCostOf): an answer with no price of its own is unknown, never the hold it was booked at
    // for the cap; one billed to a person's plan is $0 to the run.
    const figure = turn.usd === undefined && turn.bookedUsd === undefined ? undefined : turnCostOf(turn).usd;
    usd = usd !== null && typeof figure === "number" && Number.isFinite(figure) ? (usd ?? 0) + figure : null;
  }
  return { turns, usd };
}

/** How often a park's wait for the calls beside it (siblingsSettled) reads whether they ended. */
const SIBLINGS_POLL_MS = 50;
/** A host's refusal of a model request as the turn's stop (CliRecord.refusedRequest): its code (`kind` when the caller
 *  knows it better), else `refused`, and the cap's figures as numbers. The step's name and basis are words: left out. */
function turnStopOf(refusal: Refusal, kind?: string): TurnStop {
  const figures = refusal.figures;
  return {
    kind: kind ?? refusal.code ?? "refused",
    forGood: refusal.forGood ?? true,
    ...(refusal.limit ? { limit: refusal.limit } : {}),
    ...(figures ? { spentUsd: figures.spentUsd, ...(figures.heldUsd === undefined ? {} : { heldUsd: figures.heldUsd }), needsUsd: figures.needsUsd, leastCapUsd: figures.leastCapUsd } : {}),
  };
}

/** A host check's refusal as the cap's rule reads it (AdapterRunSpec.cap.park). */
const refusalOf = (refusal: Refusal) => ({ message: refusal.refuse, forGood: refusal.forGood ?? true, ...(refusal.figures ? { figures: refusal.figures } : {}) });

/** The run's visible record, as the loop keeps it for a harness whose own records are resume log only (record: "loop"):
 *  the KINDS entries the one reader reads, on the run's root conversation, each its own commit through the run's Harness
 *  (so the claim fences it like every journal write). */
interface CliRecord {
  /** The adapter's event: text accumulates; a call's start and the turn's end write what was said so far. */
  onEvent(event: Parameters<PiSessionIO["onEvent"]>[0]): void;
  /** What the model said since the last boundary, written now. */
  flushText(): Promise<void>;
  /** The same, only when there is text to show (a whitespace-only gap between two requests stays with what follows). */
  flushSaid(): Promise<void>;
  /** The person's input, written once for the run (a resumed claim that finds it writes it again never). */
  person(text: string, opens?: boolean): Promise<void>;
  /** The first input when someone other than the person wrote it (a trigger's): the host's input entry with its origin, as
   *  pi's steer writes one, once for the run like the person's. Both open a turn (KINDS.turnStart) unless `opens` is false:
   *  an input a stopped run's follow-up carries into its one request, which is the follow-up's turn. */
  input(text: string, origin: MessageOrigin, opens?: boolean): Promise<void>;
  /** The turn in flight is over (KINDS.turnEnd): written once its last text is on the record. */
  turnEnded(status: "completed" | "failed" | "interrupted", error?: string): Promise<void>;
  /** The host refused the model's request (the loop's beforeRequest), before the harness hears of it: what the model said
   *  before it is written now, and what the harness says from here to the turn's end is no model's
   *  (Claude Code writes the proxy's 400 as an assistant message), so it is never written. The turn's end carries `stop`. */
  refusedRequest(stop: TurnStop): Promise<void>;
  /** Whether a turn the record opened has not ended: the run's end closes it in its own commit (writeEnd). */
  openTurn(): boolean;
  /** A message that opened a finished run again (a reopen's follow-up, request id `requestId`): its own person entry, or
   *  input entry with its origin when someone other than the person wrote it, carrying the request id, once per request
   *  id (a claim taken over after it was written writes none). Its commit is the one the follow-up's command row is taken
   *  in, as pi's submission is. */
  followUp(text: string, requestId: string, origin?: MessageOrigin): Promise<void>;
  /** A message the run took after its first input (one a CLI harness could not take mid-turn, sent as a turn of its own
   *  once the turn in flight ended): the person's message, or, with `origin`, the host's input entry naming who wrote it.
   *  Written every time, never once for the run as the first input is. */
  message(text: string, origin?: MessageOrigin): Promise<void>;
  /** A message steered into the turn in flight, once the model took it (its adapter's message_taken): the person's steer
   *  entry, or, with `origin`, the host's input entry naming who wrote it, carrying the request id, once per request id. Its
   *  commit is the one the steer's command row is taken in. It opens a turn on the record only when none is open (a steer
   *  placed as the turn ended, which its adapter sent as the next turn). */
  steered(text: string, requestId: string, origin?: MessageOrigin): Promise<void>;
  /** A message taken mid-turn is about to be sent as a turn of its own (sendAfterTurn): its intent mark (KINDS
   *  messageSending, by its command row's id), in its own commit, for the flush before the send. A row that already has
   *  one was sent by a runner lost before its row was taken, so this send is a second turn the model may read twice: a
   *  phase row says so (MESSAGE_SENT_AGAIN), and this gives true. */
  sending(commandId: number): Promise<boolean>;
  /** A call's start, before it runs (once per call id). A call parked at its gate (park) gets its sent mark here instead,
   *  committed before the send: only a parked call with that mark may have been sent. `nests`: a tool that only nests
   *  calls (tools_call, codemode), whose start a crash leaves open, since it runs again whole. */
  start(callId: string, tool: string, input: unknown, replaySafe: boolean, nests?: true): Promise<void>;
  /** A call its tool bridge's gate asks about: its start, marked parked (nothing sent until start() writes its sent mark),
   *  so it shows on the record while it waits (once per call id). */
  park(callId: string, tool: string, input: unknown, replaySafe: boolean): Promise<void>;
  /** A call its tool bridge's gate refused (a deny set, no one to approve, or a person's deny of its ask): its start and
   *  its end, refused in the gate's words, in one commit, as pi writes a refused call and its error result (once per call
   *  id). The same entries a parked call refused ends with (park, then end refused), with no wait between. */
  refused(callId: string, tool: string, input: unknown, replaySafe: boolean, words: string): Promise<void>;
  /** The call `callId` runs inside the harness's own call `parent` (SessionIO.ownCalls.nestedIn): its start, written after
   *  this, names it (CallStartData.parent). */
  nestedIn(callId: string, parent: string): void;
  /** The calls parked at their gate and never sent, still with no end: what a stop withdraws on the record. */
  unsentParked(): string[];
  /** The calls started with no end, an unsent park aside (the stop refuses those): what a run's end closes, interrupted,
   *  a call that only nests calls (its start marked `nests`: Codex's `exec`) after the rows of the calls it made. None on
   *  a record whose harness says each call's end itself (`endsItsCalls`). */
  openCalls(): string[];
  /** An end written elsewhere in a commit of the loop's own (the stop's withdrawal, in its end's commit): kept as this
   *  record's. */
  noteEnd(callId: string, status: CallStatus, output?: string): void;
  /** The end the record holds for a call, if any: a call issued again under its id is answered from it, never run. */
  endOf(callId: string): { status: CallStatus; output?: string } | undefined;
  /** A started call's end (once). */
  end(callId: string, status: CallStatus, output?: string): Promise<void>;
  /** The end-of-run turn starts: what the model says from now on is that turn's answer, never a message on the record;
   *  and its prompt is written now (once per `requestId`), so the run reads as looking back while the turn runs
   *  (end-of-run.ts reflectRanges), as a pi run's placed input does. */
  answering(requestId: string, prompt: string, keep?: EndOfRunKept): Promise<EndOfRunKept | undefined>;
  /** What the end-of-run turn `requestId` kept as it was first asked (answering's `keep`), this claim's or an earlier one's. */
  keptOf(requestId: string): EndOfRunKept | undefined;
  /** Whether the session's last turn is an end-of-run turn with no submission: its prompt the last turn the record opened
   *  (no job turn, follow-up or message after it), sent on this claim or an earlier one and never seen to end (a crash or
   *  a lost claim cut it). An older one a person stopped, with a turn of the job's after it, is not. */
  lookingBack(): Promise<boolean>;
  /** The end-of-run turn ended (`status`, its turn's): its prompt and answer as the submission `requestId` names, the same
   *  record pi's adapter writes (done with its answer entry, or unanswered with why), written once. */
  answered(requestId: string, prompt: string, status: string): Promise<void>;
}

/** The record on `root` of the run's Harness: what the journal holds already read once, and every call a crash or a
 *  fault left with a start and no end ended interrupted (the CLI never runs it again: its own resume says so). Each entry
 *  it writes carries when it was written (`at`, ms, from the loop's clock `now`), as pi's own entries carry their
 *  message's timestamp: the Timeline dates its rows by them. `endsItsCalls`: a harness that says each call's end itself
 *  (pi, of the calls its tools nest: it reruns a replay-safe one a crash cut), so none is ended interrupted here.
 *  `rerunsSafe`: a CLI whose resume runs a replay-safe call a crash or a lapse cut again (its facts do not say
 *  rerunsStarted false: resumeUnstartedCalls), so that call's end is its run's, never interrupted here. */
async function openCliRecord(harness: Harness, journal: Gate["journal"], context: Context, now: () => number, cwd?: string, endsItsCalls = false, rerunsSafe = false): Promise<CliRecord> {
  const root = await harness.root(context);
  const append = async (kind: string, data: CallStartData | CallEndData | MessageData): Promise<void> => {
    await harness.commit((tx) => tx.appendEntry(root.id, { kind, data: { ...data, at: now() } as unknown as JsonValue }), context);
  };
  /** A message that starts a turn: its entry and the turn's start (KINDS.turnStart), one commit, so the turn is open from
   *  the commit that holds its message. `entry` is the whole message entry when it is the host's input (with its origin). */
  const startsTurn = async (message: { kind: string; data: CallStartData | CallEndData | MessageData } | { entry: Record<string, unknown> }): Promise<void> => {
    await harness.commit(async (tx) => {
      await tx.appendEntry(root.id, ("entry" in message ? message.entry : { kind: message.kind, data: { ...message.data, at: now() } as unknown as JsonValue }) as never);
      await tx.appendEntry(root.id, { kind: KINDS.turnStart, data: { at: now() } as unknown as JsonValue });
    }, context);
    turnsOpen += 1;
    lastAsked = undefined;
  };
  // Each call started on the record: whether it has its end; and each end, by call id.
  const started = new Map<string, boolean>();
  const ends = new Map<string, { status: CallStatus; output?: string }>();
  // A call parked at its gate (its start marked parked) and its sent mark: one parked and never marked never left, so it
  // is never ended interrupted; it waits for its answer, which ends it (run once, refused, or withdrawn).
  const parked = new Set<string>();
  const sent = new Set<string>();
  // A call of a tool that only nests calls (its start marked `nests`): never ended interrupted at a record's open, as it
  // runs again whole; only the run's end ends it (openCalls).
  const nesting = new Set<string>();
  // A replay-safe call (its start marked replaySafe), on a CLI that reruns one (rerunsSafe): never ended interrupted at a
  // record's open either. Its kernel effect, cut before its end, was released to run again (kernel.retry), and the CLI's
  // resume runs it again through its tool bridge (resumeUnstartedCalls), so its end is that run's; one never run again
  // is ended by the run's end (openCalls).
  const safe = new Set<string>();
  // The calls still open: no end, and not parked unsent. None for a harness that says each call's end (endsItsCalls).
  const openNow = (): string[] => (endsItsCalls ? [] : [...started].filter(([callId, ended]) => !ended && !(parked.has(callId) && !sent.has(callId))).map(([callId]) => callId));
  // The call of the harness's own each call runs inside (nestedIn), named on the call's start.
  const parents = new Map<string, string>();
  const parentOf = (callId: string): { parent: string } | Record<string, never> => {
    const parent = parents.get(callId);
    return parent === undefined ? {} : { parent };
  };
  // The command rows a message was about to be sent for (their intent marks): one sent again is a retry.
  const sending = new Set<number>();
  let personWritten = false;
  // The turns the record opened (KINDS.turnStart) and has not ended (KINDS.turnEnd): what the journal says on open, then kept.
  let turnsOpen = 0;
  // The request ids of the follow-ups written (followUp): each is written once.
  const followUps = new Set<string>();
  // Each end-of-run turn's prompt the record wrote as it asked the turn, by its request id: a turn asked again (a later
  // claim, after a crash in the turn) reuses it, never writes a second. And what each kept as it was first asked.
  const askedAt = new Map<string, EntryId>();
  const askedKept = new Map<string, EndOfRunKept>();
  // The end-of-run turn asked last, while no turn of the job's (its input, a message, a follow-up) opened after it.
  let lastAsked: string | undefined;
  for (const entry of await entriesOf(journal, root.id, context)) {
    const data = (entry.data ?? {}) as { callId?: unknown; role?: unknown; status?: CallStatus; output?: unknown; parked?: unknown; nests?: unknown; replaySafe?: unknown; requestId?: unknown; commandId?: unknown; kept?: unknown };
    if (entry.kind === KINDS.messageSending && typeof data.commandId === "number") sending.add(data.commandId);
    if (entry.kind === KINDS.endOfRunTurn && data.role === "person" && typeof data.requestId === "string") {
      askedAt.set(data.requestId, entry.id as EntryId);
      lastAsked = data.requestId;
      if (data.kept && typeof data.kept === "object" && !Array.isArray(data.kept)) askedKept.set(data.requestId, data.kept as EndOfRunKept);
    }
    if (entry.kind === KINDS.turnStart || (entry.kind === KINDS.message && data.role === "person") || entry.kind === KINDS.input) lastAsked = undefined;
    if (entry.kind === KINDS.callEnd && typeof data.callId === "string") ends.set(data.callId, { status: data.status ?? "done", ...(typeof data.output === "string" ? { output: data.output } : {}) });
    if (entry.kind === KINDS.callStart && typeof data.callId === "string" && data.parked === true) parked.add(data.callId);
    if (entry.kind === KINDS.callStart && typeof data.callId === "string" && data.nests === true) nesting.add(data.callId);
    if (entry.kind === KINDS.callStart && typeof data.callId === "string" && data.replaySafe === true) safe.add(data.callId);
    if (entry.kind === KINDS.callSent && typeof data.callId === "string") sent.add(data.callId);
    if (entry.kind === KINDS.callStart && typeof data.callId === "string") started.set(data.callId, started.get(data.callId) ?? false);
    else if (entry.kind === KINDS.callEnd && typeof data.callId === "string") started.set(data.callId, true);
    else if ((entry.kind === KINDS.message && data.role === "person") || entry.kind === KINDS.input) personWritten = true;
    if (entry.kind === KINDS.turnStart) turnsOpen += 1;
    else if (entry.kind === KINDS.turnEnd && turnsOpen > 0) turnsOpen -= 1;
    if ((entry.kind === KINDS.message || entry.kind === KINDS.input) && typeof data.requestId === "string") followUps.add(data.requestId);
  }
  for (const callId of openNow()) {
    if (nesting.has(callId) || (rerunsSafe && safe.has(callId))) continue;
    await append(KINDS.callEnd, { callId, status: "interrupted" });
    started.set(callId, true);
    ends.set(callId, { status: "interrupted" });
  }
  let text = "";
  /** The host refused a request of the model's in this turn (refusedRequest): the turn's stop. A refusal parks the run or
   *  ends it, so none of the turn's requests is admitted after it. */
  let stopped: TurnStop | undefined;
  /** A model message was written at a request's start (flushSaid) and no other flush has come since. */
  let flushedAtRequest = false;
  /** The end-of-run turn's answer while that turn runs (answering), else undefined: its last message, as pi's answer is,
   *  the text since the turn's last message boundary. */
  let answer: string | undefined;
  /** A message boundary (text_end, a call) came in the end-of-run turn: its next text starts the answer anew. A partial
   *  stream the CLI asked again for whole is never read with the whole answer after it. */
  let answerCut = false;
  /** Whether the turn in flight was cut at its model's output limit (its turn_end's stop reason "length"): kept on the
   *  turn's end (TurnRecordData.cut), where a turn that said nothing has no model message to carry it. */
  let turnCut = false;
  /** What the turn in flight's cut said of itself (its turn_end's outputTokens and capCut), kept on the turn's end beside the
   *  cut: a turn cut before it said anything has no model message to carry them, and its cut may be the cap's. */
  let turnCutSaid: { outputTokens?: number; capCut?: { capUsd: number; raiseToUsd: number } } = {};
  // One write at a time, in the order they were asked for, a failed one never stopping the next.
  let chain: Promise<void> = Promise.resolve();
  const inTurn = (work: () => Promise<void>): Promise<void> => (chain = chain.then(work, work));
  /** What was said since the last boundary as a model message; at a turn's end, with the cut its adapter reported. */
  const flushText = (cut?: { stopReason?: "length"; outputTokens?: number; capCut?: { capUsd: number; raiseToUsd: number } }, atRequest = false) => {
    // Taken at the boundary, not when its write's turn comes: text said after it is the next message's.
    const said = text;
    text = "";
    return inTurn(async () => {
      if (said === "") return;
      // Whitespace after a message flushed at the request before it joined that message's row, as the turn's text up to its
      // call always has: it is no message of its own.
      const joined = flushedAtRequest && said.trim() === "";
      flushedAtRequest = atRequest;
      if (joined) return;
      const length = cut?.stopReason === "length" ? { stopReason: "length" as const, ...(cut.outputTokens === undefined ? {} : { outputTokens: cut.outputTokens }), ...(cut.capCut === undefined ? {} : { capCut: { capUsd: cut.capCut.capUsd, raiseToUsd: cut.capCut.raiseToUsd } }) } : {};
      await append(KINDS.message, { role: "model", text: said, ...length });
    });
  };
  return {
    onEvent(event) {
      if (event.type === "text") {
        if (answer === undefined) {
          if (stopped === undefined) text += event.delta;
        }
        else {
          if (answerCut) answer = "";
          answerCut = false;
          answer += event.delta;
        }
      } else if (event.type === "tool_start" || event.type === "text_end") {
        if (answer !== undefined) answerCut = true;
        void flushText().catch(() => undefined);
      }
      else if (event.type === "turn_end") {
        turnCut = event.stopReason === "length";
        turnCutSaid = turnCut ? { ...(event.outputTokens === undefined ? {} : { outputTokens: event.outputTokens }), ...(event.capCut === undefined ? {} : { capCut: { capUsd: event.capCut.capUsd, raiseToUsd: event.capCut.raiseToUsd } }) } : {};
        void flushText(event).catch(() => undefined);
      }
      else if (event.type === "notice") {
        // The adapter's own words (the ACP mirror past its budget): a phase row after what the model said before it.
        void flushText().catch(() => undefined);
        void inTurn(async () => {
          await harness.commit((tx) => tx.appendEntry(root.id, { kind: HOST_PHASE, data: { summary: event.text, at: now() } as unknown as JsonValue }), context);
        }).catch(() => undefined);
      }
    },
    flushText,
    flushSaid: () => (answer === undefined && text.trim() !== "" ? flushText(undefined, true) : Promise.resolve()),
    refusedRequest: (stop) => {
      // What was said is taken now (flushText reads it at once), so the harness's words after this are never in it.
      const said = flushText();
      stopped = stop;
      return said.catch(() => undefined);
    },
    person: (input, opens = true) =>
      inTurn(async () => {
        if (personWritten) return;
        if (opens) await startsTurn({ kind: KINDS.message, data: { role: "person", text: input } });
        else await append(KINDS.message, { role: "person", text: input });
        lastAsked = undefined;
        personWritten = true;
      }),
    input: (input, origin, opens = true) =>
      inTurn(async () => {
        if (personWritten) return;
        const entry = { kind: KINDS.input, data: { origin } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] };
        if (opens) await startsTurn({ entry });
        else await harness.commit((tx) => tx.appendEntry(root.id, entry as never), context);
        lastAsked = undefined;
        personWritten = true;
      }),
    followUp: (input, requestId, origin) =>
      inTurn(async () => {
        if (followUps.has(requestId)) return;
        if (origin) await startsTurn({ entry: { kind: KINDS.input, data: { origin, requestId } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] } });
        else await startsTurn({ kind: KINDS.message, data: { role: "person", text: input, requestId } as MessageData });
        followUps.add(requestId);
        personWritten = true;
      }),
    steered: (input, requestId, origin) =>
      inTurn(async () => {
        if (followUps.has(requestId)) return;
        const entry = origin
          ? { entry: { kind: KINDS.input, data: { origin, requestId, at: now() } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] } }
          : { kind: KINDS.message, data: { role: "steer", text: input, requestId } as MessageData };
        if (turnsOpen === 0) await startsTurn(entry);
        else if ("entry" in entry) await harness.commit((tx) => tx.appendEntry(root.id, entry.entry as never), context);
        else await append(entry.kind, entry.data);
        followUps.add(requestId);
      }),
    message: (input, origin) =>
      inTurn(async () => {
        if (origin) await startsTurn({ entry: { kind: KINDS.input, data: { origin } as unknown as JsonValue, model: [{ role: "user", content: input, timestamp: now() }] } });
        else await startsTurn({ kind: KINDS.message, data: { role: "person", text: input } });
      }),
    turnEnded: (status, error) => {
      // Taken now, as the turn ends: a request admitted after this is the next turn's.
      const stop = stopped;
      stopped = undefined;
      const cut = turnCut;
      const cutSaid = turnCutSaid;
      turnCut = false;
      turnCutSaid = {};
      return inTurn(async () => {
        if (turnsOpen === 0) return;
        const why = stop ? { stop } : { stop: null, ...(error === undefined ? {} : { error }) };
        await harness.commit((tx) => tx.appendEntry(root.id, { kind: KINDS.turnEnd, data: { status, ...why, ...(cut ? { cut: "length", ...cutSaid } : {}) } as unknown as JsonValue }), context);
        turnsOpen -= 1;
      });
    },
    openTurn: () => turnsOpen > 0,
    async sending(commandId) {
      let again = false;
      await inTurn(async () => {
        again = sending.has(commandId);
        if (again) await harness.commit((tx) => tx.appendEntry(root.id, { kind: HOST_PHASE, data: { summary: MESSAGE_SENT_AGAIN, at: now() } as unknown as JsonValue }), context);
        else await harness.commit((tx) => tx.appendEntry(root.id, { kind: KINDS.messageSending, data: { commandId, at: now() } as unknown as JsonValue }), context);
        sending.add(commandId);
      });
      return again;
    },
    async start(callId, tool, input, replaySafe, nests) {
      await flushText();
      await inTurn(async () => {
        if (started.has(callId)) {
          // Parked at its gate and now sent: its mark first, in its own commit (the flush before the send makes it last).
          if (parked.has(callId) && !sent.has(callId) && started.get(callId) === false) {
            await harness.commit((tx) => tx.appendEntry(root.id, { kind: KINDS.callSent, data: { callId } as unknown as JsonValue }), context);
            sent.add(callId);
          }
          return;
        }
        await append(KINDS.callStart, { callId, tool, input, replaySafe, ...(nests ? { nests } : {}), ...parentOf(callId), ...(cwd ? { cwd } : {}) });
        started.set(callId, false);
        if (nests) nesting.add(callId);
      });
    },
    async park(callId, tool, input, replaySafe) {
      await flushText();
      await inTurn(async () => {
        if (started.has(callId)) return;
        await append(KINDS.callStart, { callId, tool, input, replaySafe, parked: true, ...parentOf(callId), ...(cwd ? { cwd } : {}) });
        started.set(callId, false);
        parked.add(callId);
      });
    },
    async refused(callId, tool, input, replaySafe, words) {
      await flushText();
      await inTurn(async () => {
        if (started.get(callId) === true) return;
        const at = now();
        const start: CallStartData = { callId, tool, input, replaySafe, ...parentOf(callId), at };
        const end: CallEndData = { callId, status: "refused", output: words, at };
        await harness.commit(async (tx) => {
          if (!started.has(callId)) await tx.appendEntry(root.id, { kind: KINDS.callStart, data: start as unknown as JsonValue });
          await tx.appendEntry(root.id, { kind: KINDS.callEnd, data: end as unknown as JsonValue });
        }, context);
        started.set(callId, true);
        ends.set(callId, { status: "refused", output: words });
      });
    },
    nestedIn: (callId, parent) => void parents.set(callId, parent),
    unsentParked: () => [...parked].filter((callId) => !sent.has(callId) && started.get(callId) === false),
    openCalls: () => openNow().sort((a, b) => Number(nesting.has(a)) - Number(nesting.has(b))),
    noteEnd(callId, status, output) {
      started.set(callId, true);
      ends.set(callId, { status, ...(output === undefined ? {} : { output }) });
    },
    endOf: (callId) => ends.get(callId),
    end: (callId, status, output) =>
      inTurn(async () => {
        if (started.get(callId) !== false) return;
        await append(KINDS.callEnd, { callId, status, ...(output === undefined ? {} : { output }) });
        started.set(callId, true);
        ends.set(callId, { status, ...(output === undefined ? {} : { output }) });
      }),
    answering: async (requestId, prompt, keep) => {
      answer = "";
      answerCut = false;
      await inTurn(async () => {
        if (askedAt.has(requestId)) return;
        await harness.commit(async (tx) => {
          if (await tx.submissionByRequest(root.id, requestId)) return;
          // What the step keeps as the turn is first asked, with its prompt: durable before the turn's first request leaves
          // (that request's flush), so a later claim that asks the turn again reads the first ask's, never its own.
          const asked = await tx.appendEntry(root.id, { kind: KINDS.endOfRunTurn, data: { role: "person", text: prompt, requestId, ...(keep ? { kept: keep } : {}) }, model: [{ role: "user", content: prompt, timestamp: now() }] as never });
          askedAt.set(requestId, asked.id);
          lastAsked = requestId;
          if (keep) askedKept.set(requestId, keep);
        }, context);
      });
      return askedKept.get(requestId);
    },
    keptOf: (requestId) => askedKept.get(requestId),
    async lookingBack() {
      const requestId = lastAsked;
      return requestId !== undefined && !(await harness.commit((tx) => tx.submissionByRequest(root.id, requestId), context));
    },
    answered: (requestId, prompt, status) =>
      inTurn(async () => {
        const said = answer ?? "";
        answer = undefined;
        await harness.commit(async (tx) => {
          if (await tx.submissionByRequest(root.id, requestId)) return;
          // The prompt answering wrote as the turn was asked, else written now.
          const written = askedAt.get(requestId);
          const asked = written !== undefined ? { id: written } : await tx.appendEntry(root.id, { kind: KINDS.endOfRunTurn, data: { role: "person", text: prompt, requestId }, model: [{ role: "user", content: prompt, timestamp: now() }] as never });
          if (status !== "completed") {
            await tx.createSubmission({ type: "input", conversationId: root.id, requestId, status: "unanswered", entry: asked.id, reason: `the end-of-run turn ended ${status}` });
            return;
          }
          const answered = await tx.appendEntry(root.id, { kind: KINDS.endOfRunTurn, data: { role: "model", text: said }, model: [{ role: "assistant", content: [{ type: "text", text: said }], timestamp: now() }] as never });
          await tx.createSubmission({ type: "input", conversationId: root.id, requestId, status: "done", entry: asked.id, answer: answered.id });
        }, context);
      }),
  };
}

/** Loops for runs on the adapter contract: `spec(claim, run)` gives each Session what it runs. */
export function createAdapterLoop(spec: (claim: Claim, run: AdapterRun) => AdapterRunSpec | Promise<AdapterRunSpec>, options: AdapterLoopOptions = {}): LoopFactory {
  return (deps) => adapterLoop(spec, options, deps);
}

type ModelPass = {
  spec?: AdapterRunSpec;
  parkClosed?: Error;
  booking?: ModelBooking;
  /** Issued tickets, including ones whose spend read is still pending. */
  unbooked: number;
  readonly bookedAll: (() => void)[];
  /** Admissions can have a durable request before they are ready to send. */
  admissionsPending: number;
  admissionsDrained?: () => void;
  /** Bookings already writing get the store's booking bound. */
  bookingsWriting: number;
  readonly writtenAll: (() => void)[];
  /** Only ready requests can be cut at the end. A failed booking returns its turn for a recut. */
  readonly openTurns: Set<number>;
  readonly endCutTurns: Set<number>;
  readonly returnedTurns: Set<number>;
  cutOpen?: (on: Harness, conversation: Conversation) => Promise<number>;
  cutLate: boolean;
};

function adapterLoop(specOf: (claim: Claim, run: AdapterRun) => AdapterRunSpec | Promise<AdapterRunSpec>, options: AdapterLoopOptions, deps: LoopDeps): Loop {
  mustHold(deps.redact, "An adapter loop");
  const restartLimit = options.restartLimit ?? DEFAULT_RESTART_LIMIT;
  const retry = options.retry ?? MODEL_RETRY;
  const stream = options.stream ?? MODEL_STREAM;
  const now = options.now ?? Date.now;
  /** The runs' GenAI tracing (none unless the env turns it on), and this claim's trace of its run, open once its spec is
   *  known: its chat spans from the session's model port (counted), its tool spans from the session's events (io.onEvent),
   *  ended with the claim (traced). */
  let tracing: { readonly now: GenAiTracing | undefined } | undefined;
  const tracingMade = (options.tracing ?? genAiTracing()).then(
    (now) => (tracing = { now }),
    () => (tracing = { now: undefined }),
  );
  let trace: RunTrace | undefined;
  /** The gate's clock as main's card says a time: ISO. */
  const isoNow = () => new Date(now()).toISOString();
  const inbox: Command[] = [];
  let wakeInbox: () => void = () => {};
  const loopStop = new LoopStop("escalate");
  /** An error's text as the run's end, its row or the runner's log may say it: cut of every secret the runner holds
   *  (LoopDeps.redact), since a provider's or a computer's error may echo one. */
  const said = (error: unknown): string => {
    const text = (error as Error)?.message ?? String(error);
    return deps.redact(text);
  };
  let stopped: () => void = () => {};
  const stopping = new Promise<void>((resolve) => (stopped = resolve));
  /** Whether the run's first stop kept its computer (keeps), as the runner was told when it chose to go on handing the
   *  run's rows on: a stop that came before the hold was up (the computer still coming up) did not, so its end lets the
   *  computer go, never waiting for a release no row can bring. */
  let keptAtStop = false;
  const keeps = (reason: StopReason): boolean => reason.kind === "command" && !reason.cancel && heldNow !== undefined && heldNow.state() !== "released" && !gate?.sealed;
  let cutHeld: () => void = () => {};
  const heldCut = new Promise<void>((resolve) => (cutHeld = resolve));
  /** Aborted by any stop of the run (AdapterRun.stopped, with the claim's signal): a host tool call in flight (a CLI's door
   *  call among them, whose own request signal its CLI may never abort) is cut with it, as pi's own abort cuts pi's calls.
   *  stop() aborts it first, with the stop's Interrupted, so the reason a cut call reads is the stop's. */
  const stopAbort = new AbortController();
  void stopping.then(() => stopAbort.abort(new Error("the run was stopped")));
  /** The loop was stopped for its runner's shutdown (first, or after a person's stop): the runner still holds the claim
   *  until the loop ends, though its close seals the journal and aborts the claim's signal at once. */
  const shutDown = (): boolean => loopStop.snapshot.reason?.kind === "shutdown" || loopStop.snapshot.escalation?.kind === "shutdown";
  /** The loop was stopped where the run resumes (a shutdown or a lost claim, not a person's stop): what is left of the
   *  run's turn is the next claim's. pi's requests are not sent from then on (unsentWhile): a task pi runs after the stop
   *  (the turn's recovery, which a tool host's release drain sets running) would find the session's model proxy closing
   *  under it, and its failure would be written as the turn's answer. */
  const leftForNextClaim = (): boolean => {
    const { reason } = loopStop.snapshot;
    return reason !== undefined && reason.kind !== "command";
  };
  /** The claim's signal as the run's ledger reads it (its sessions' context): aborted with the claim's, but for a
   *  shutdown's, so the ledger still books a tool host's release under the claim (releaseHost); the claim's fence refuses
   *  those writes once the claim is lost. */
  const ledgerAbort = new AbortController();
  let parked: () => void = () => {};
  const parking = new Promise<void>((resolve) => (parked = resolve));
  /** The claim is parking: it waits for the calls already running beside the parked one (siblingsSettled), and no call
   *  starts meanwhile, nor is an answer taken (it waits for the next claim, as once the journal is sealed). */
  let parkPending = false;
  /** The calls this claim parked the run on (their ask landed with the run parked): what siblingsSettled waits beside. */
  const parkedCalls = new Set<string>();
  let gate: Gate | undefined;
  let harness: Harness | undefined;
  let root: Conversation | undefined;
  let session: AdapterSession | undefined;
  let context: Context = BACKGROUND_CONTEXT;
  /** Approve or deny rows refused because they named no call waiting for its answer. */
  let refusals = 0;
  /** The claim's first delivery is done (LoopDeps.delivered): every row the runner read is with the loop. */
  let delivered = false;
  /** The calls this run's journal had asked about and not answered when the claim first read it (askStands). */
  let standing: Promise<ReadonlySet<string>> | undefined;
  /** The run is parking at its cap (the early pause, from its commit on): a raise row is left for the next claim. */
  let pausing = false;
  /** Resolved once the claim's Harness is open and its root known: a command's check reads the journal through it. */
  let opened: () => void = () => {};
  const ready = new Promise<void>((resolve) => (opened = resolve));
  let held: { detach(): void } | undefined;
  /** The run's computer hold's journal side, for the current pass (AdapterRunSpec.computer). */
  let computerNow: JournalHold | undefined;
  /** The run's computer held for its owner, for the current pass (AdapterRunSpec.held). */
  let heldNow: JournalHeld | undefined;
  /** The current pass's computer for the computer call channel (AdapterRunSpec.computer), and how a call's entry is
   *  committed on the run's root through the pass's Harness. */
  let channelNow: { readonly computer: LoopComputer; readonly commit: (entries: readonly { kind: string; data: Record<string, unknown> }[]) => Promise<void> } | undefined;
  /** Channel calls done on the computer whose record (and row's take) is still to be written: each answers whether it
   *  wrote (settleCalls). */
  const unsettledCalls = new Set<() => Promise<boolean>>();
  /** This claim's spec, once known: a raise is checked by its cap's rule, and the end's patch is read from it. */
  let specNow: AdapterRunSpec | undefined;
  /** This claim's runner: an end written with its cost or metrics unknown names it on its repair's mark (RunPatch.endRepair). */
  let runnerNow: string | undefined;
  /** This claim's step marks (step-marks.ts) on the run's log, once its claim is known: its spec, its first input, and
   *  its session's first model request, first token and first answer, each said once (`marked`). */
  let loopMarks: StepMarks = () => {};
  const marked = new Set<string>();
  const markOnce = (step: string, startedAt: number): void => {
    if (marked.has(step)) return;
    marked.add(step);
    loopMarks(step, startedAt);
  };
  /** When the session's first model request left (stepNow()), its token's and answer's marks measured from it. */
  let firstRequestAt: number | undefined;
  /** The claim's first call the gate before the intent asks about (its id, a nested one never), whose way from the gate to
   *  its result is marked once: the gate whole (loop.gate) and its parts, from its allow (`gateAllowedAt`) to the host's
   *  call (loop.tool.checkpoint), the flush, its computer calls' commit, the beforeResult point, and from the host's answer
   *  (`resultAt`) to the next model request of the session's own (loop.tool.result). */
  let gateCall: string | undefined;
  let gateAllowedAt: number | undefined;
  let resultAt: number | undefined;
  /** The turns of the session's own model requests in flight, as the counted port admits them: never a side call, the
   *  host's, a paid step or one no answer of the turn's (a title on the session's model): whose first token and answer
   *  the marks read. */
  const ownTurns = new Set<number>();
  /** Whether this claim's tool host was let go (its beforeRelease run), once. */
  let hostReleased = false;
  /** While the tool hosts' release runs: sets its cut again by its bound and LoopDeps.releaseBy as they read now (a
   *  shutdown that comes while it runs, its close's window then known). */
  let releaseRearm: (() => void) | undefined;
  /** Each end's cut not yet come (endCut), set again when the close's window becomes known. */
  const endCuts = new Set<() => void>();
  /** A cut for the run's end's computer calls (AdapterRun.endCut), from now: at the close's releaseBy (its window less
   *  its reserve, the point the tool hosts' release is cut by), or with no close the release's bound from now
   *  (releaseBoundMs). A shutdown or a close that comes while the end runs sets it again by the window (stop, closing), as it does
   *  the release's (releaseRearm). So an end on a daemon that never answers (it died mid-run) stops there, and the
   *  claim's release after it (its cut written, the run handed back, the computer let go) lands inside the window. */
  const endCut = (): AbortSignal => {
    const began = Date.now();
    const cut = new AbortController();
    const by = (): number => deps.releaseBy?.() ?? began + (deps.releaseBoundMs ?? releaseBoundMs());
    let timer: NodeJS.Timeout | undefined;
    const arm = (): void => {
      clearTimeout(timer);
      if (Date.now() < by()) {
        timer = setTimeout(arm, by() - Date.now());
        timer.unref();
        return;
      }
      endCuts.delete(arm);
      cut.abort(new Error(`the run's end did not finish within ${by() - began} ms`));
    };
    endCuts.add(arm);
    arm();
    return cut.signal;
  };
  /** Ends the hold a shutdown's stop puts on the claim's journal (holdForRelease), while it stands. */
  let releaseHold: (() => void) | undefined;
  /** A tool host's beforeRelease, once per claim: before a park's seal and before the end's commit (the end is the
   *  claim's release), so what it writes (a browser release's charge, its paid booking on run.ledger.paid) lands in its
   *  own commits under the live claim, just before. A shutdown seals the journal first, while the runner still holds the
   *  claim: the hooks' commits are taken through the seal then (Gate.through), so the runner's close resolves only once
   *  they have landed. A hook that throws is logged; the run's end or park stands. The hooks run in the order they were
   *  registered, all of them within the release's bound (releaseBoundMs): past it the loop goes on without the hook under
   *  way and those after it, and writes the cut on the run's root (KINDS.releaseCut), so a release that did not finish is
   *  never silent. What the hooks booked before the cut stands; a hook still running then writes nothing more on a
   *  shutdown (the seal stands again). Before the cut is written each host's releaseCut books what it knows of the time
   *  it could not let go (a browser session's, through now), within the release's margin (LoopDeps.releaseMarginMs). A
   *  runner's close bounds the release by its own window too (LoopDeps.releaseBy), whichever ends first, and a release
   *  already under way when the shutdown comes (one a run began in the close's drain) takes both from then: its cut is set
   *  again by the window, and its commits, the cut's charge and record among them, are taken through the seal the
   *  shutdown makes. */
  const releaseHost = async (on: Harness | undefined): Promise<void> => {
    try {
      await releaseHostNow(on);
    } finally {
      releaseHold?.();
    }
  };
  const releaseHostNow = async (on: Harness | undefined): Promise<void> => {
    endWait();
    if (hostReleased || !on) return;
    hostReleased = true;
    const release = async (): Promise<void> => {
      const hooks = specNow?.lifecycle?.beforeRelease ?? [];
      if (hooks.length === 0) return;
      const began = Date.now();
      const boundMs = (): number => Math.max(0, Math.min(deps.releaseBoundMs ?? releaseBoundMs(), (deps.releaseBy?.() ?? Infinity) - began));
      let finished = 0;
      let cut = false;
      const running = (async () => {
        for (const stop of hooks) {
          if (cut) return;
          await Promise.resolve().then(() => stop(on)).catch((error: unknown) => console.warn(`[runner] a tool host's beforeRelease failed: ${(error as Error)?.message ?? String(error)}`));
          finished += 1;
        }
      })();
      let timer: NodeJS.Timeout | undefined;
      // The cut comes once Date.now() reads the bound passed, the clock its record reads: a timer runs on the monotonic
      // clock, which Date.now() may read behind when the timer comes, and the rest is waited for then.
      const late = new Promise<"late">((resolve) => {
        const arm = (): void => {
          clearTimeout(timer);
          timer = setTimeout(() => (Date.now() - began >= boundMs() ? resolve("late") : arm()), Math.max(0, began + boundMs() - Date.now()));
        };
        releaseRearm = arm;
        arm();
      });
      const ended = await Promise.race([running.then(() => "done" as const), late]);
      clearTimeout(timer);
      releaseRearm = undefined;
      if (ended === "done") return;
      cut = true;
      const bound = boundMs();
      const data = { bound_ms: bound, after_ms: Date.now() - began, hooks: hooks.length, finished };
      console.warn(`[runner] the run's tool hosts did not let it go within ${bound} ms (${finished} of ${hooks.length} finished): the loop goes on without them`);
      const books = specNow?.lifecycle?.releaseCut ?? [];
      if (books.length > 0) {
        let bookTimer: NodeJS.Timeout | undefined;
        const booking = Promise.all(books.map((book) => Promise.resolve().then(() => book(on)).catch((error: unknown) => console.warn(`[runner] a tool host's releaseCut failed: ${(error as Error)?.message ?? String(error)}`))));
        await Promise.race([booking, new Promise<void>((resolve) => (bookTimer = setTimeout(resolve, deps.releaseMarginMs ?? RELEASE_MARGIN_MS)))]);
        clearTimeout(bookTimer);
      }
      await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: KINDS.releaseCut, data }), BACKGROUND_CONTEXT).catch((error: unknown) => console.warn(`[runner] the release's cut could not be written: ${(error as Error)?.message ?? String(error)}`));
    };
    const journal = gate;
    await (journal ? journal.through(release, shutDown) : release());
  };
  /** A shutdown's stop seals the claim's journal while the run may still be making a commit it began before (its claim's
   *  open booking what an earlier claim left, a turn's step): a commit refused there fails the run's Session, and its tool
   *  hosts' release with it. So the stop holds the journal open (Gate.through) from the seal until the release has run
   *  (releaseHost returns) or the close's window ends (LoopDeps.releaseBy; the release's bound from the stop when no close
   *  set one), whichever comes first, and once the loop has ended in any case: the seal refuses every commit after that.
   *  Only while the release is still owed: one already under way takes its own commits through the seal. */
  const holdForRelease = (): void => {
    const journal = gate;
    const finished = loopStop.snapshot.settled;
    if (!journal || journal.sealed || hostReleased || releaseHold || !finished) return;
    const by = deps.releaseBy?.() ?? Date.now() + (deps.releaseBoundMs ?? releaseBoundMs());
    let end = (): void => {};
    const ended = new Promise<void>((resolve) => (end = resolve));
    const timer = setTimeout(() => releaseHold?.(), Math.max(0, by - Date.now()));
    timer.unref();
    releaseHold = () => {
      clearTimeout(timer);
      releaseHold = undefined;
      end();
    };
    void journal.through(() => ended);
    const over = (): void => releaseHold?.();
    void finished.then(over, over);
  };
  /** The current pass's spec's release, until it is called (closeSession). */
  let releaseNow: AdapterRunSpec["release"];
  const projectWork = new ProjectDrain();
  /** Aborted when the run's end begins (writeEnd), after a stop that kept the computer has waited out its hold: an owner's
   *  channel call still running is cut then, so the end, a project checkpoint's drain among it, never waits out a call's
   *  own time, and a call that comes after it is refused. */
  const callsEnd = new AbortController();
  /** Channel calls in flight now: a call the end cuts may still be stopping on the computer (its client answers the
   *  cancel at once), so an end that cut one keeps an uncertain project checkpoint rather than a snapshot. */
  let liveCalls = 0;
  const projectCall = <T>(call: () => Promise<T>, strict = !!specNow?.projectCheckpoint): Promise<T> => strict ? projectWork.run(call) : call();
  /** The current pass ended in a park that keeps its computer (keepAtPark), for this cause, until its release reads it. */
  let parkedNow: ParkCause | undefined;
  /** From the end-of-run step's start (or a claim that found its turn open: lookingBackOpen, from its session's open)
   *  until the claim ends: a steer is left for the end, and every request is learning's, never the job's: the cap's wrap-up note is never told to it,
   *  and a refusal of one never parks the run (learningRefused). Held between the step's asks too: a turn a takeover
   *  resumed may send its next request while the step still reads an earlier answer. */
  let reflecting = false;
  /** A cap refusal of a request of the end-of-run turn, until that turn's ask reads it: the run has answered, so it parks
   *  nothing; the ask fails in the refusal's words, and the learning is dropped visibly (reflect-hook.ts CAP_REFUSAL:
   *  learning_bound). Its requests are admitted under learning's ceiling (capAdmitting), never the run's cap alone. An
   *  answered run never parks on learning spend. */
  let learningRefused: Refusal | undefined;
  /** While the run's end waits for a person to hand its desktop or phone back (#2134): a steer is left for the end, as
   *  in the end-of-run turn, so no turn starts that the end, written after the hand-back, would cut. */
  let handingBack = false;
  /** A run a person's follow-up reopened (the store's runs.reopen: its journal holds the end of its last turn, its session
   *  opens idle): the follow-up's steer is this claim's turn, sent by steer() as a tracked turn (`sent`), and the claim waits
   *  for it, so the run's next end comes after that turn's answer. Undefined once the claim has read its delivered rows.
   *  Also set while the run waits in its claim on the person's answer to its question (waitInClaim): their message is sent
   *  the same way, as the claim's next turn, and `placed` wakes the wait once it is sent. */
  let reopen: { sent?: Promise<void>; placed?: () => void; feedback?: FeedbackData; by?: number } | undefined;
  /** A grade's feedback round this claim closes (runner/feedback-round.ts): the run opened again on a grade's words (its
   *  steer, taken with a FEEDBACK entry and never sent as a turn), or a claim that finds such an entry with no end after it.
   *  The agent is asked no turn of the job's: the run goes to its end-of-run step, whose compile, when one is due, is told
   *  the grade's words as a correction (reflect-hook.ts `taken`). */
  let feedbackNow: FeedbackData | undefined;
  /** A reopen of a run whose session is still new (a person stopped it before its first input was sent): resolved once the
   *  person's message is placed as that first input, or once the reopen's own message was answered unplaced (command):
   *  then no message places it, and the claim ends the run on the end it had before, sending nothing. The claim waits on
   *  it, never sending the input they stopped, however late the runner hands the message over. */
  let firstInputPlaced: Promise<void> | undefined;
  /** Resolved once a pass of this claim has sent what its session starts on (the run's input, a follow-up, a recovery),
   *  or found nothing to send: a message handed over while the session is still new waits for it, so it lands after the
   *  run's input, never as the session's first prompt (a message sent as soon as the run's 202 came back). */
  let inputSent: () => void = () => {};
  const startSent = new Promise<void>((resolve) => (inputSent = resolve));
  /** The tool hosts' holds while the run waits in its claim on the person's answer (HostLifecycle.personWait): dropped
   *  once the wait is over, whichever way it ends. */
  let waitHolds: PersonWait[] = [];
  /** The wait's own `reopen`, while it is set. */
  let waitTurn: { sent?: Promise<void>; placed?: () => void } | undefined;
  /** Ends the wait in the claim at once, the run parking on its question as a lapse does, though no host's hold lapsed:
   *  set while the wait holds (waitInClaim). */
  let endWaitNow: (() => void) | undefined;
  /** The `reopen` of a CLI run parked on its question (its turn cut there: no steer reaches its idle session), while it is
   *  set: the person's answer is the claim's turn, and a trigger's message is no answer. */
  let askReopen: { sent?: Promise<void>; placed?: () => void } | undefined;
  /** A person's message placed as a steer while the session was idle and no wait took it (its turn tracked by no one): the
   *  answer to a question that landed between the question's turn end and the wait's start. The wait takes it as its
   *  answer (waitInClaim), once. */
  let idleSteer: { requestId: string; placed: Promise<boolean> } | undefined;
  /** The messages a harness with no mid-turn steer (a CLI's: claude-agent, codex, opencode) took while its turn ran, in the
   *  order they came: each is sent as a turn of its own once the turn in flight ends, its row taken once the session holds
   *  it (sendAfterTurn) (#2174: refused here, a message the API had accepted was lost). Kept across a pass's restart; a row still here
   *  when the claim ends is untaken, so the run's next claim takes it again, or the run's end refuses it in the end's words. */
  const afterTurn: { commandId: number; text: string; requestId: string; origin?: MessageOrigin }[] = [];
  /** The request ids of the messages placed as steers into a turn in flight (a harness that steers: pi), in order. pi
   *  answers one in the turn it steered, or, placed as that turn answered, in a run of its own right after it: the turn's
   *  end waits on each one's submission (turnOfRequest) before the run may end, so the run never reads completed with a
   *  message it took still unanswered, and its session is never closed under that answer. */
  const steeredIn: string[] = [];
  /** A CLI's steers (a harness whose record the loop keeps, and whose session steers: claude-agent), by request id: the
   *  model took it (its adapter's message_taken, `takenIds`), then its record entry, the commit its row is taken in
   *  (`recorded`). The record says where the model read it, after the tool calls in flight, never where it was queued. */
  const cliSteers = new Map<string, { text: string; origin?: MessageOrigin; recorded: Promise<void> }>();
  /** The submissions a CLI's adapter said its model took (message_taken), and who waits on one of them. */
  const takenIds = new Set<string>();
  const takenWaiters = new Map<string, (() => void)[]>();
  const modelTook = (id: string): Promise<void> =>
    takenIds.has(id) ? Promise.resolve() : new Promise<void>((resolve) => takenWaiters.set(id, [...(takenWaiters.get(id) ?? []), resolve]));
  const tookNow = (ids: readonly string[]): void => {
    for (const id of ids) {
      takenIds.add(id);
      for (const resolve of takenWaiters.get(id) ?? []) resolve();
      takenWaiters.delete(id);
    }
  };
  /** Set once the claim's last turn has ended and nothing more is sent: a message after it waits for the run's end, as one
   *  during the end-of-run turn does. */
  let turnsOver = false;
  /** Set, synchronously, once the claim has decided to park on its question (no wait in the claim holds, or the wait
   *  lapsed): from here to the park's seal (its host's release can take a while), a person's message is left untaken for
   *  the resume. Placed now, it would start a turn the seal then cuts, its row taken and the run parked with nothing to
   *  wake it, the message lost. */
  let askParking = false;
  /** The claim parks on its question: no message is placed from here (askParking). */
  const parkingOnAsk = (): undefined => {
    askParking = true;
    return undefined;
  };
  /** While the run's learned workflow runs first (AdapterRunSpec.workflowFirst): a message waits for it, then goes the way
   *  any message goes once the workflow answered (the run is ending) or handed the job back (the agent's turn runs). */
  let servingFirst: Promise<void> | undefined;
  /** The messages waiting for the run's first input (steer: the session still new, or its learned workflow running first),
   *  placed one after another, in the order they came, once it is sent; `waitingFirst` counts those not placed yet, so a
   *  message after them waits its turn behind them. */
  let afterFirst: Promise<void> = Promise.resolve();
  let waitingFirst = 0;
  /** The wait in the claim is over (an answer placed, a lapse, the run's end, park, restart or loss): its holds go. `of`:
   *  only while it is that wait's (a wait that settles late never ends a later one). */
  const endWait = (of?: object): void => {
    if (of !== undefined && of !== waitTurn) return;
    if (reopen === waitTurn) reopen = undefined;
    waitTurn = undefined;
    endWaitNow = undefined;
    for (const hold of waitHolds.splice(0)) {
      try {
        hold.drop();
      } catch (error) {
        console.warn(`[runner] a tool host's person-wait hold failed to drop: ${(error as Error)?.message ?? String(error)}`);
      }
    }
  };
  /** The claim's CLI record (record: "loop"), for the end-of-run turn's answer; undefined for an adapter keeping its own. */
  let cliRecord: CliRecord | undefined;
  /** The writes of the harness's own calls (SessionIO.ownCalls) not yet settled: the run's end waits for them, so it never
   *  closes interrupted an exec whose own end is on its way. */
  const ownWrites = new Set<Promise<void>>();
  const ownWrite = (write: Promise<void>): Promise<void> => {
    ownWrites.add(write);
    const settled = () => void ownWrites.delete(write);
    write.then(settled, settled);
    return write;
  };
  /** A CLI's turn cut at its question to the person (TurnCut): armed by the call's end, asked for by the next request. */
  const askCut = turnCut();
  /** Whether this loop sent the run its output retry (sendOutputRetry): never a second, even when its turn gave no answer. */
  let outputRetrySent = false;
  /** Whether this loop asked the run to go on (sendContinue): never a second time. */
  let continueSent = false;
  let admissionClosed: Error | undefined;
  const modelPasses = new WeakMap<Gate, ModelPass>();
  /** An early end on a retry still accounts for the last port that opened. */
  let bookingPass: ModelPass | undefined;
  const closeParkAdmission = (theGate: Gate): void => {
    modelPasses.get(theGate)!.parkClosed ??= new Error("the run parked before the request could be sent");
  };
  /** The raises this claim has: the state the ones before left (the kernel cap's takeRaises, in arrival order), the rows
   *  to take in the raise entry's commit, whether any resumes a paused run, and the budget it answered. */
  const raising: { state?: RaiseState; takes: number[]; resumes: boolean; capUsd?: number; allowances?: RaiseData["allowances"]; ceiling?: { usd: number | undefined }; keyUsd?: number; budget?: BudgetData; resuming: boolean } = { takes: [], resumes: false, resuming: false };
  /** The cap the run is held to after a raise: the newest raise entry's (read from the run's root when a claim opens, then
   *  each one this claim's raise commit lands), else none and the spec's figure (its launch's) holds. The spec gives the
   *  launch's cap and nothing more (a raise is a command row, all the server writes), so this is the one place a raise
   *  reaches every admission (runCap's capUsd) and every park (the pending budget's cap), on this claim and any later
   *  one, another runner's included. */
  let raisedCapUsd: number | undefined;
  /** The run's cap now: the newest raise's, else the spec's. */
  const capNow = (): number | undefined => raisedCapUsd ?? specNow?.runCap.capUsd();
  /** What a request is admitted under now: the run's cap (capNow), or, while the run learns (`reflecting`: its end-of-run
   *  step, its compile turn's requests), learning's ceiling over it (learning-work.ts learningCeilingOf). The cap bounds
   *  the agent's work, never its learning: a run that spent its whole cap still sends its compile turn, held only by
   *  learning's runaway bound, and what it spends past the cap is the server's (the run read's `cost.learning_spend`). A
   *  learning child (AdapterRunSpec.learningChild: a replay, a shadow) is held to its own cap, already learning's share. */
  const learnsPastCap = (): boolean => reflecting && specNow?.learningChild !== true;
  const capAdmitting = (): number | undefined => {
    const cap = capNow();
    return cap !== undefined && learnsPastCap() ? learningCeilingOf(cap) : cap;
  };
  /** The ceiling the run goes on under after a raise (ceiling/1, journal-kinds.ts ceilingNowOf): the newest raise's, none
   *  when it named none; read and kept as raisedCapUsd is. Undefined until a raise or a claim's read: the spec's (its
   *  launch's) holds. */
  let raisedCeiling: { usd: number | undefined } | undefined;
  /** The run's ceiling now, which the wrap-up counts to (kernel cap capReachOf): the newest raise's, else the spec's. */
  const ceilingNow = (): number | undefined => (raisedCeiling ? raisedCeiling.usd : specNow?.runCap.ceilingUsd?.());
  /** What the run's own model key holds after a raise whose host grew it (RaiseData.keyUsd, keyNowOf), read and kept as
   *  raisedCapUsd is; else the spec's (its launch's) figure. */
  let raisedKeyUsd: number | undefined;
  /** The allowances the run is held to after a raise of its budgets that names them (RaiseData.allowances), read and kept
   *  as raisedCapUsd is, else none and the spec's (its launch's) hold. */
  let raisedAllowances: RaiseData["allowances"];
  /** The pass's MCP (spec.mcp), until the pass ends; and whether a command row came since its credentials were last made
   *  fresh (a parked token may have expired meanwhile). */
  let mcp: ClaimMcp | undefined;
  /** The pass's phase row (AdapterRun.phase), until the pass ends; and whether a message of the pass was left for the
   *  run's next turn, as one handing the credential of a server its claim left out (steer): every message after it waits
   *  too, and the timeline says so once a pass (connectedLaterWords). */
  let phaseNow: ((summary: string) => void) | undefined;
  let leftForNextTurn = false;
  /** The calls of this run a person was asked about (their ask in the journal, on this claim or read on a resume), set as
   *  the ask is read: one of them the gate lets through was let through by a person's answer. */
  const askedCalls = new Set<string>();
  let mcpStale = false;

  /** Marks the raise's follow-up the server's (MESSAGE_ORIGIN, timeline/origin.ts) before it is sent: its own commit, the
   *  input's user entry left as pi writes it (its submission, which a re-claim answers from, unchanged), so the Timeline
   *  shows the next user entry with exactly this text as "AgentRun: …". Once per follow-up: the marker names its request
   *  id, and a re-claim that finds one under it writes none (a second would stay open, and could take a person's later
   *  message of the same words for the server's). A CLI's run records its follow-up in its own record, written here with
   *  the origin (once under its request id, as the output retry's is), since the CLI's session keeps no user entry. */
  const markServerFollowUp = async (theHarness: Harness, theRoot: Conversation, text: string, requestId: string): Promise<void> => {
    if (cliRecord) return await cliRecord.followUp(text, requestId, CAP_RAISED_ORIGIN);
    const marked = (await entriesOf(gate!.journal, theRoot.id, context)).some((entry) => entry.kind === MESSAGE_ORIGIN && (entry.data as { requestId?: unknown } | undefined)?.requestId === requestId);
    if (marked) return;
    await theHarness.commit((tx) => tx.appendEntry(theRoot.id, { kind: MESSAGE_ORIGIN, data: { origin: CAP_RAISED_ORIGIN, text, requestId } as unknown as JsonValue }), context);
  };

  /** The outstanding budget supplies the cap this claim's raise is checked against. */
  async function raiseStateOf(): Promise<RaiseState> {
    const { budget, lastRaise } = foldCapRaiseState(await entriesOf(gate!.journal, root!.id, context));
    raising.budget = budget?.data;
    const capUsd = budget ? budget.data.pending.cap_usd : (lastRaise?.to ?? specNow?.cap?.capUsd);
    return { capUsd, ...(budget ? { pause: budget.id } : {}), ...(lastRaise ? { lastRaise: { to: lastRaise.to, pause: lastRaise.pause } } : {}) };
  }

  /** A raise row: checked by the cap's rule against the state the raises before it left. Refused in the rule's words;
   *  else taken by the raise entry's commit, now for a working run, or once the claim's delivery is done for a paused run
   *  it woke (raises taken together resume it once). */
  const raise = async (command: Command): Promise<CommandOutcome> => {
    await ready;
    // Parking at its cap: the pause is (being) journaled with the run parked, and this claim ends parked without a
    // follow-up. The row is left untaken, so it wakes the run and the next claim resumes it from the pause.
    if (pausing) return { later: "the run is parking at its cap: the raise resumes it on its next claim" };
    const check = specNow?.cap?.checkRaise;
    if (!check) return { refused: "This run has no cap to raise: a cap is named when a run starts." };
    raising.state ??= await raiseStateOf();
    const usd = (command.body as { capUsd?: unknown } | null)?.capUsd;
    const answer = check(raising.state, typeof usd === "number" ? usd : Number.NaN);
    if (answer.refused !== undefined) return { refused: answer.refused };
    raising.takes.push(command.id);
    if (answer.raised) {
      raising.resumes ||= answer.resumes;
      raising.capUsd = usd as number;
      // A raise of the run's budgets carries them whole (its `limits`): its allowances, when it names any, hold with its cap.
      raising.allowances = raisedAllowancesOf(command.body) ?? raising.allowances;
      // Its ceiling (ceiling/1): the one it names, else none (the raised cap alone). A row that names one says its host grew
      // the run's own model key with it: the key then holds what the raised budgets give it, by the launch's rule.
      const ceiling = (command.body as { ceilingUsd?: unknown } | null)?.ceilingUsd;
      const named = typeof ceiling === "number" && Number.isFinite(ceiling) && ceiling > 0 ? ceiling : undefined;
      raising.ceiling = { usd: named };
      const limits = runLimitsOf((command.body as { limits?: unknown } | null)?.limits);
      const keyOf = specNow?.runCap?.keyOf;
      if (named !== undefined && limits && keyOf) raising.keyUsd = keyOf(limits);
      raising.state = { ...raising.state, capUsd: usd as number, lastRaise: { to: usd as number, pause: raising.state.pause } };
    }
    if (!raising.resuming) await takeRaises();
    return { taken: true };
  };

  /** A hand-back that reaches a loop whose pass is over, or never opened, waits for the run's next claim. */
  const HAND_BACK_LATER = "the run is parking or ending: the hand-back waits for its next claim";
  /** Hand-backs one at a time: each decides on the journal the one before it left, so a second answer meets the first. */
  let handing: Promise<unknown> = Promise.resolve();
  /** A person's answer to the agent's browser hand-over (hand-back.ts): the first for an ask is its answer, committed as
   *  the answered hand-over entry at the row's own time, the row taken in that commit. A row after the ask lapsed writes
   *  the expiry (at the expiry's time) and is refused; one for an ask answered already, or never made, is refused. `later`
   *  when this claim can no longer say, as an approval's (waitsFor): its Harness never opened, or its pass is over. */
  const handBack = (command: Command): Promise<CommandOutcome> => {
    const turn = handing.then(async (): Promise<CommandOutcome> => {
      await Promise.race([ready, (loopStop.snapshot.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined)]);
      const [theGate, theHarness, theRoot] = [gate, harness, root];
      if (!theGate || !theHarness || !theRoot || theGate.sealed) return { later: HAND_BACK_LATER };
      try {
        return await handBackThrough(command, theGate, theHarness, theRoot);
      } catch (error) {
        // Sealed while it read or wrote: closeSession seals, then closes the Harness the answer went through.
        if (theGate.sealed) return { later: HAND_BACK_LATER };
        throw error;
      }
    });
    handing = turn.catch(() => undefined);
    return turn;
  };
  /** A hand-back's answer, decided and written through the pass's open Harness. */
  const handBackThrough = async (command: Command, theGate: Gate, theHarness: Harness, theRoot: Conversation): Promise<CommandOutcome> => {
    // The person's answer takes its row in the commit that writes it: staged for the answer this row would write (its ask,
    // its outcome, at its own time). Decided and written in one commit (answerOnce), so no other writer's answer (the
    // browser host's give or expiry) lands between: a row whose commit writes nothing, or the ask's expiry, takes none,
    // and the staging matches nothing (an answered ask is never answered again).
    const { ask, outcome } = (command.body ?? {}) as { ask?: unknown; outcome?: unknown };
    const at = new Date(command.createdAt).toISOString();
    const landed = typeof ask === "string" ? theGate.expect(writesEntry(KINDS.handover, (data) => data.id === ask && data.state === outcome && data.at === at), { take: [command.id] }) : undefined;
    landed?.catch(() => undefined);
    const { write, refused } = await answerOnce((change) => theHarness.commit(change, context), theRoot.id, (entries) => handBackOf(entries, command.body, command.createdAt));
    if (write && refused === undefined) await landed;
    return refused === undefined ? { taken: true } : { refused };
  };

  /** A person's take-over or hand-back of the run's desktop or phone (computer-journal.ts): applied to the hold, and taken
   *  by the commit that writes the change it made (its entries carry the row's id); refused in words when it changed
   *  nothing, or the run has no desktop or phone. `later` when this claim can no longer say, as a hand-back's: its pass
   *  never opened (a resume that threw), or is over. One at a time, behind the browser's hand-backs' turn: each meets the
   *  hold the one before it left. */
  const computerCommand = (command: Command): Promise<CommandOutcome> => {
    const turn = handing.then(async (): Promise<CommandOutcome> => {
      await Promise.race([ready, (loopStop.snapshot.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined)]);
      const [theGate, journal] = [gate, computerNow];
      if (!theGate || theGate.sealed) return { later: "the run is parking or ending: the row waits for its next claim" };
      if (!journal) return { refused: "This run has no desktop or phone up now." };
      const outcome = journal.apply(command);
      if (!("taken" in outcome)) return outcome;
      // Registered before the change's commit runs (the hold's writes go out one at a time, after this turn).
      const madeBy = (data: Record<string, unknown>) => journal.madeBy(data, command.id);
      const landed = theGate.expect((batches) => writesEntry(COMPUTER_HOLD_KIND, madeBy)(batches) ?? writesEntry(COMPUTER_HANDOVER_KIND, madeBy)(batches), { take: [command.id] });
      landed.catch(() => undefined);
      await landed;
      return outcome;
    });
    handing = turn.catch(() => undefined);
    return turn;
  };

  /** The owner's start or release of a held computer (runner/held-run.ts): taken by the commit that writes what came of it
   *  (its entry carries the row's id); refused in words when it changed nothing. One at a time, in the take-over's turn. */
  const heldCommand = (command: Command): Promise<CommandOutcome> => {
    const turn = handing.then(async (): Promise<CommandOutcome> => {
      await Promise.race([ready, (loopStop.snapshot.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined)]);
      const [theGate, theHeld] = [gate, heldNow];
      if (!theGate || theGate.sealed) return { later: "the run is parking or ending: the row waits for its next claim" };
      if (!theHeld) return { refused: "This run does not hold its computer: start it with hold: true." };
      const decided = theHeld.decide(command);
      if ("refused" in decided) return decided;
      const madeBy = (data: Record<string, unknown>) => theHeld.madeBy(data, command.id);
      const landed = theGate.expect(writesEntry(HELD_KIND, madeBy), { take: [command.id] });
      landed.catch(() => undefined);
      await decided.write();
      await landed;
      return { taken: true };
    });
    handing = turn.catch(() => undefined);
    return turn;
  };

  /**
   * A call through the computer call channel (runner/computer-channel.ts): run on the pass's computer, behind the
   * person's hold, and taken with its answer by the commit that writes its computer.call entry. It runs off the take-over's
   * turn and off the runner's delivery, which goes on to the next row at once: a call may wait for a person's hand-back,
   * and the hand-back is a later row. So `taken` here means its take rides on that entry's commit once the call is done
   * (settleCalls): a fault's restart meanwhile writes it through the claim's next pass, and a claim that ends first leaves
   * the row untaken for the run's end, or its next claim, to settle. Refused in words when the run has no
   * computer that takes calls, is parking or ending, or held its computer and let it go.
   */
  const channelCommand = async (command: Command): Promise<CommandOutcome> => {
    await Promise.race([ready, (loopStop.snapshot.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined)]);
    const [theGate, pass, theHeld] = [gate, channelNow, heldNow];
    if (!theGate || theGate.sealed || projectWork.closed || callsEnd.signal.aborted) return { refused: "The run's computer is not up now: the run is starting, parking or ending." };
    if (!pass) return { refused: specNow?.computer ? "The run's computer is not up now: the run is starting, parking or ending." : "This run has no computer that takes protocol calls: none, or a browser." };
    const refusal = theHeld?.refusesCall();
    if (refusal) return { refused: refusal };
    const call = channelCallOf(command);
    if ("refused" in call) return call;
    // The server follows an exit without making an owner's call, so a webhook never resets the idle
    // clock or holds a release open. The wait completes off the delivery turn, as a call does below.
    if (call.method === "process.wait" && (command.body as { watchExit?: boolean }).watchExit) {
      void runChannelCall(pass.computer, call, AbortSignal.any([deps.signal, AbortSignal.timeout(callBudgetMs(call))]), now, callsEnd.signal).then(async ({ answer }) => {
        if (theGate.sealed) return;
        const landed = theGate.expect(writesEntry(PROCESS_WATCH, (data) => data.by === command.id), { take: [command.id], answer: { command: command.id, value: answer } });
        landed.catch(() => undefined);
        await pass.commit([{ kind: PROCESS_WATCH, data: { by: command.id } }]);
        await landed;
      }).catch(() => undefined);
      return { taken: true };
    }
    void (async () => {
      // The hold's idle count stands still while the call runs, and starts again when the last one ends.
      theHeld?.callStarted();
      liveCalls += 1;
      let done: Awaited<ReturnType<typeof runChannelCall>>;
      try {
        done = await projectCall(() => runChannelCall(pass.computer, call, AbortSignal.any([deps.signal, AbortSignal.timeout(callBudgetMs(call))]), now, callsEnd.signal));
        // A process the owner started in the background keeps a held computer while it runs (runner/held-run.ts).
        const started = done.answer.ok && call.method === "process.start" ? (done.answer.value as { id?: unknown } | undefined)?.id : undefined;
        const argv = (call.params as { argv?: unknown } | undefined)?.argv;
        if (typeof started === "string") theHeld?.ownerStarted(started, Array.isArray(argv) ? argv.filter((one): one is string => typeof one === "string") : []);
      } finally {
        liveCalls -= 1;
        theHeld?.callEnded(now());
      }
      unsettledCalls.add(async () => {
        // Written through the pass open now: the one the call ran in, or, when a fault closed that one meanwhile, the
        // claim's next. None open (between passes): it waits for the next pass to open.
        const [liveGate, livePass] = [gate, channelNow];
        if (!liveGate || liveGate.sealed || !livePass) return false;
        const landed = liveGate.expect(writesEntry(CALL_KIND, (data) => data.by === command.id), { take: [command.id], answer: { command: command.id, value: done.answer } });
        landed.catch(() => undefined);
        await livePass.commit([{ kind: CALL_KIND, data: { by: command.id, at: done.at, ...done.record } }]);
        await landed;
        return true;
      });
      settleCalls();
    })().catch(() => undefined);
    return { taken: true };
  };

  /** Writes each finished channel call whose record is not written yet, through the pass open now. One the pass's seal
   *  failed stays for the next pass; one the claim ends with stays untaken, and the run's end (or its next claim) settles
   *  its row. */
  function settleCalls(): void {
    for (const settle of [...unsettledCalls]) {
      unsettledCalls.delete(settle);
      settle().then((written) => {
        if (!written) unsettledCalls.add(settle);
      }, () => unsettledCalls.add(settle));
    }
  }

  /** The raise entry, taking every raise row this claim has in its one commit (each take keyed to the entry). */
  async function takeRaises(): Promise<void> {
    const takes = raising.takes.splice(0);
    if (takes.length === 0) return;
    // The ceiling the newest raise named; a take of retries alone keeps the run's.
    const ceilingUsd = raising.ceiling ? raising.ceiling.usd : ceilingNow();
    const data: RaiseData & { pause?: string } = { capUsd: raising.state?.capUsd ?? raising.capUsd ?? 0, takes, ...(raising.allowances ? { allowances: raising.allowances } : {}), ...(ceilingUsd !== undefined ? { ceilingUsd } : {}), ...(raising.keyUsd !== undefined ? { keyUsd: raising.keyUsd } : {}), ...(raising.state?.lastRaise?.pause ? { pause: raising.state.lastRaise.pause } : {}) };
    // A raise that resumes the pause answers it: the run's row no longer says the cap's words, in the same commit.
    const landed = gate!.expect(writesEntry(KINDS.raise), { take: takes, ...(raising.resumes ? { run: { summary: null } } : {}) });
    // A seal while the commit is in flight (the claim lost) fails it before it is awaited: handled here, read below.
    landed.catch(() => undefined);
    try {
      await harness!.commit((tx) => tx.appendEntry(root!.id, { kind: KINDS.raise, data: data as unknown as JsonValue }), context);
    } catch (error) {
      landed.catch(() => undefined);
      throw error;
    }
    await landed;
    // The raise holds from here, at every admission and park: once its entry is in, never before.
    if (data.capUsd > 0) raisedCapUsd = data.capUsd;
    if (data.capUsd > 0 && data.allowances) raisedAllowances = data.allowances;
    if (data.capUsd > 0) raisedCeiling = { usd: data.ceilingUsd };
    if (data.capUsd > 0 && data.keyUsd !== undefined) raisedKeyUsd = data.keyUsd;
  }

  const over = () => (loopStop.snapshot.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined);
  const steer = async (command: Command): Promise<CommandOutcome> => {
    // Handed over before the session is open: placed once it is, its outcome the real one (never taken and then dropped).
    // Awaited even with a session there: until the claim is ready it has not said whether this message reopens the run.
    await Promise.race([ready, over()]);
    // The session never opened, or the run is parking or stopping (its journal sealed, its session closed): left
    // untaken for the next claim, which hands it on again; never refused for good.
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // A message that hands the credential of a server whose tools this claim left out (mcpWhereHeld, ClaimMcp.leftOut):
    // the session's tools are fixed for the claim, so a turn it reached could not call them. Left untaken, it runs as
    // the run's next turn, on a claim that lists them: the run's end opens it again with the message (as for a message
    // that comes while the run ends), and a park's resume takes it. Every message after it waits the same way, whatever
    // the credentials say at its own check (a later message may hand them no longer), so none runs before it. Said once
    // on the timeline, since the API answered the message as steered. A reopen's own message (the claim's turn, not yet
    // sent; never a wait's answer) came before the claim opened, so whatever it handed, the claim opened with: a
    // credential handed since is a later message's, and this one is still the claim's turn. Held, a reopen of a session
    // still new would wait for a first input that never comes. It is the first message to reach here while the reopen
    // is unsent (`by`): one after it, though that message was refused or left, is no reopen's and is checked.
    if (leftForNextTurn) return { later: "a message before this one runs as the run's next turn: this one runs after it" };
    const claimMcp = mcp;
    const leftOut = claimMcp?.leftOut;
    const claimTurn = reopen !== undefined && !reopen.sent && reopen !== waitTurn ? reopen : undefined;
    if (claimTurn) claimTurn.by ??= command.id;
    if (claimMcp && leftOut?.length && claimTurn?.by !== command.id) {
      const still = new Set(await claimMcp.fresh());
      const handed = leftOut.filter((server) => !still.has(server));
      if (handed.length) {
        phaseNow?.(connectedLaterWords(handed));
        leftForNextTurn = true;
        // A wait in the claim on the person's answer (waitInClaim) ends here: no message reaches it from now on, the
        // answer included, so the run parks on its question and its next claim takes them in the order they came.
        endWaitNow?.();
        return { later: "the message hands the credential of a server this claim left out: it runs as the run's next turn, which lists its tools" };
      }
    }
    // A trigger's message into a session on its owner's sign-in (personOnly): refused for good, before it is queued or
    // placed, so no turn of it reaches the vendor on that sign-in. Known by its origin's kind as written (an origin whose
    // source originOf does not know is still a trigger's), or by answering nothing (answers: false, a trigger's message).
    const sent = command.body as { origin?: { kind?: unknown } | null; answers?: unknown } | null;
    if (specNow?.personOnly && (sent?.origin?.kind === "trigger" || sent?.answers === false)) return { refused: specNow.personOnly };
    // The session is still new and this is no reopen's message (the claim has yet to send the run's input), or the run's
    // learned workflow runs first, or a message before it still waits for either: it waits for the input, off the runner's
    // delivery, as a computer channel's call does (channelCommand). The runner hands the run's rows on one at a time, each
    // once the one before it answered: held here for a workflow that runs long, this message would hold every row after it,
    // and a person's stop or cancel (the stop that cuts the workflow's call, its spend and custody), a raise or a hand-back
    // would never reach the run. `taken` here means its take rides on the commit that places it once the input is sent; a
    // claim that ends first (a stop, a park, the workflow's answer) leaves the row untaken, for the run's end or its next
    // claim to settle, as any message the run's end finds untaken. Once the claim sends nothing more (turnsOver), nothing
    // waits: the message is the run's next claim's.
    if (!turnsOver && (waitingFirst > 0 || (!reopen && session.state === "new") || servingFirst)) {
      waitingFirst += 1;
      const placing = afterFirst.then(() => placeSteer(command));
      afterFirst = placing.then(
        () => void (waitingFirst -= 1),
        (error: unknown) => {
          waitingFirst -= 1;
          console.warn(`[runner] a message that waited for the run's first input was not placed: ${said(error)}`);
        },
      );
      return { taken: true };
    }
    return placeSteer(command);
  };

  /** A person's message placed (steer): as the run's next turn, into the turn in flight, or after it. */
  const placeSteer = async (command: Command): Promise<CommandOutcome> => {
    if (!gate || !session || gate.sealed || askParking) return { later: "the run is parking: the steer waits for its resume" };
    // The session is still new and this is no reopen's message: the claim has yet to send the run's input. Placed now,
    // the message would be the session's first prompt and the input would follow it; it waits for the input instead, then
    // goes into that turn as any message does.
    if (!reopen && session.state === "new") {
      await Promise.race([startSent, over()]);
      if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    }
    // The run's learned workflow is running first: nothing is sent to the agent until it answered or handed the job back.
    if (servingFirst) await servingFirst;
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // The run's job has answered and it is looking back before its end: a person's message is not the end-of-run turn's
    // to answer. Left untaken, the run's end opens a completed run again with it as a new turn (store run-patch.ts
    // refuseLeftovers).
    if (reflecting) return { later: "the run has answered and is ending: the message opens it again as a new turn once its end is in" };
    if (handingBack) return { later: "the run has answered and waits for its computer to be handed back before it ends: the message opens it again as a new turn once its end is in" };
    const text = typeof (command.body as { text?: unknown } | null)?.text === "string" ? (command.body as { text: string }).text : "";
    const requestId = commandRequest(command.id);
    // A message that answers nothing (a trigger's, answers: false) waits for the turn's end and runs as a turn of its
    // own, never steering the turn in flight, and never as a waiting call's answer.
    const followUp = (command.body as { answers?: unknown } | null)?.answers === false;
    // The session idle with no wait taking messages yet: whether the last turn ended on a question to the person, read
    // first. It is an await, so a wait may start meanwhile: every path below is chosen after it, with nothing awaited
    // between that choice and the message's placing.
    const reopenedBefore = reopen;
    const endedOnAsk = session.state === "idle" && root !== undefined && turnEndedOnAsk((await entriesOf(gate.journal, root.id, context)) as never) !== undefined;
    const askedLast = !reopenedBefore && endedOnAsk;
    // A reopen of a run its learned workflow answered alone (its session new: the agent never took the job): what the
    // workflow answered, said to the agent between the job and the message, which is a word on that answer.
    const servedAnswer = reopen && !reopen.sent && session.state === "new" && root !== undefined ? servedAnswerOf(await entriesOf(gate.journal, root.id, context)) : undefined;
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // The claim parks on its question (askParking), its seal still to come: the message is the resume's answer.
    if (askParking) return { later: "the run is parking on its question: the message answers it on the resume" };
    // A message that may not answer a person (a trigger's), delivered once the run waits on its person (in its claim, or
    // between the question's turn end and that wait): never the wait's answer, never placed now. Its firing reads sent (the
    // door took the row), so it is never refused either: left untaken, it runs as a turn of its own after the person's
    // answer, as a parked run's does (the store's park takes no wake from it; the run's end opens the run again with it).
    if (followUp && (askedLast || (reopen !== undefined && (reopen === waitTurn || reopen === askReopen)))) return { later: "the run is waiting on a person: the message runs as a turn of its own after the answer" };
    // A grade's feedback round (feedback-round.ts): the run opened again on the grade's words, which are never a turn of
    // the job's. Kept on the root as a FEEDBACK entry, whose commit takes the row; the claim goes to its end-of-run turn.
    // The same commit keeps the end the run had when the grade opened it as its job's end (KINDS.jobEnd): from the taking
    // on, the round is a look-back with its job's end kept, which every reader serves and its claim ends on (jobEndKept).
    const fed = reopen && !reopen.sent && (session.state === "idle" || session.state === "new") ? feedbackOf(command.body) : undefined;
    if (fed && reopen && harness && root) {
      const [on, theRoot, mine] = [harness, root, reopen];
      const taken = gate.expect(writesEntry(KINDS.feedback, (data) => data.requestId === requestId), { take: [command.id] });
      taken.catch(() => undefined);
      const { kept: { endedAt, ...end }, ...round } = fed;
      mine.feedback = round;
      mine.sent = on.commit(async (tx) => {
        await tx.appendEntry(theRoot.id, { kind: KINDS.feedback, data: { ...round, requestId, at: now() } as unknown as JsonValue });
        await tx.appendEntry(theRoot.id, { kind: KINDS.jobEnd, data: jobEndOf(end, undefined, endedAt) as unknown as JsonValue });
      }, context).then(() => undefined);
      mine.placed?.();
      try {
        await mine.sent;
      } catch (error) {
        if (gate.sealed) return { later: "the run is parking: the feedback waits for its resume" };
        return { refused: `the feedback was not kept: ${(error as Error).message}` };
      }
      await taken.catch(() => {});
      return { taken: true };
    }
    // A reopened run's follow-up, its session idle: sent as a turn of its own, tracked to its end (as the input and a raise's
    // follow-up are), its row taken in its submission's commit; the claim waits on it before the run's next end.
    if (reopen && !reopen.sent && (session.state === "idle" || session.state === "new")) {
      const theSession = session;
      const theRecord = cliRecord;
      // Who wrote it, when the person did not (a trigger's message that reopened the run): its input is that origin's.
      const by = originOf((command.body as { origin?: unknown } | null)?.origin);
      // A run a person stopped before its first input was sent (a stop during a harness's first-use install): its session
      // is new. A stop then means "don't start yet", never "forget what I asked": the run's first turn is one request
      // carrying the original input and then the person's message, under the first input's id. The original input is
      // never sent, or answered, as a turn of its own.
      const first = theSession.state === "new" ? specNow : undefined;
      const sendId = first ? INPUT_REQUEST : requestId;
      // A run its learned workflow answered alone: the job, what the workflow answered (cut of the runner's secrets, as a
      // handback is), then the message.
      const answered = first && servedAnswer ? servedAnswerText(servedAnswer.workflow, deps.redact(servedAnswer.answer)) : undefined;
      const content = first ? [first.input, ...(answered ? [answered] : []), text].join("\n\n") : text;
      // The row is taken only once the session holds the prompt: pi's in its submission's commit; a CLI's (whose harness
      // writes no submission) in the record's follow-up entry, written right after the send, as sendAfterTurn takes its
      // row. A runner lost between the send and that entry leaves the row untaken, so the next claim sends it again: a
      // follow-up may be sent twice after a crash, never lost. The answer to an ask: the row's waiting summary goes in
      // that commit too, for a wait in the claim and for a question a reopened run parked on (its journal holds its earlier
      // end, so its claim reads as reopened). Left until the end commit, the answer's turn reads running, held and "Waiting
      // for your reply", and the server tells that ask again.
      const placedBy = theRecord ? writesEntry(by ? KINDS.input : KINDS.message, (data) => data.requestId === requestId) : writesSubmission(sendId);
      const taken = gate.expect(placedBy, { take: [command.id], ...(reopen === waitTurn || endedOnAsk ? { run: { summary: null } } : {}) });
      taken.catch(() => undefined);
      reopen.sent = (async () => {
        await theSession.send(content, { id: sendId, ...(by ? { origin: by } : {}) });
        // A CLI's record: the original input as its writer's (the launch's origin, else the person's), then the message.
        if (first) {
          if (first.inputOrigin) await theRecord?.input(first.input, first.inputOrigin, false);
          else await theRecord?.person(first.input, false);
        }
        await theRecord?.followUp(text, requestId, by);
      })();
      reopen.placed?.();
      try {
        await reopen.sent;
      } catch (error) {
        if (gate.sealed) return { later: "the run is parking: the follow-up waits for its resume" };
        return { refused: `the follow-up was not placed: ${(error as Error).message}` };
      }
      await taken.catch(() => {});
      return { taken: true };
    }
    // Who wrote it, when the person did not (a trigger's message): carried on its input, as the Timeline shows it.
    const origin = originOf((command.body as { origin?: unknown } | null)?.origin);
    // A harness that takes no message mid-turn, a trigger's message (it answers nothing) while a turn is open, or a CLI's
    // message that is no steer of the turn in flight (a trigger's, or the person's answer to the question its last turn
    // ended on, whose session is idle): the API answered it `follow_up` (it waits for the turn's end), so it is the run's
    // next turn, after any taken before it (afterTurn). Taken now as the dispatch takes a row it buffers: the store's take
    // is the commit of its submission, once sent. A trigger's message is never pi's own follow-up: pi runs one as soon as
    // its turn would end, before this loop reads that end, so one that met a turn ending on ask_person ran in place of the
    // person's answer and the run ended with its question unasked. Held here, that turn's end parks on the question first,
    // and the row, untaken, runs as a turn of its own after the answer.
    if (!session.steer || (followUp && session.state === "open_turn") || (cliRecord && (followUp || askedLast))) {
      if (turnsOver) return { later: "the run has answered and is ending: the message waits for the run's end" };
      afterTurn.push({ commandId: command.id, text, requestId, ...(origin ? { origin } : {}) });
      return { taken: true };
    }
    if (cliRecord) return steerCli(session, cliRecord, gate, command.id, text, requestId, origin);
    // The claim's last turn has ended and nothing more is sent (turnsOver): a steer placed now would start a turn the run's
    // end then cuts, so it waits for the run's end, as a CLI's message does.
    if (turnsOver && !askedLast) return { later: "the run has answered and is ending: the message waits for the run's end" };
    // A person's answer to the question the last turn ended on (a parked ask's, its run claimed again by it): the row's
    // waiting summary goes in its commit, as an in-claim wait's answer clears it. Left until the end commit, the answer's
    // turn reads running, held and "Waiting for your reply", and the server tells run.needs_input for that ask again.
    const taken = gate.expect(writesSubmission(requestId), { take: [command.id], ...(askedLast ? { run: { summary: null } } : {}) });
    // A seal while the steer is placed fails it before it is awaited: handled here.
    taken.catch(() => undefined);
    const theGate = gate;
    // The session idle after a question (askedLast), no wait taking messages yet: this places a turn no one tracks.
    const steering = session.steer(text, requestId, followUp ? "followUp" : "steer", origin ? { origin } : undefined);
    // A person's message (never a trigger's) answering the question the last turn ended on, placed so: kept, so the wait
    // on that question, starting next, takes it as its answer. Any other idle steer is no answer to a wait.
    if (askedLast && !followUp) idleSteer = { requestId, placed: steering.then(() => true, () => false) };
    try {
      await steering;
    } catch (error) {
      // Sealed while it was placed (the run parked meanwhile): left for the resume, as above.
      if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
      return { refused: `the steer was not placed: ${(error as Error).message}` };
    }
    // Placed in the turn in flight: the turn's end waits for it to be answered (steeredIn), never ending the run first.
    if (!askedLast) steeredIn.push(requestId);
    await taken.catch(() => {});
    return { taken: true };
  };

  /** A person's message steered into a CLI's turn in flight (claude-agent): its session places it (its harness sends it to the
   *  CLI at once, which hands it to the model at its next step); once the model took it, the record's steer entry is written
   *  and the row is taken in that commit (cliSteers). A runner lost before that leaves the row untaken, and the session holds
   *  the steer under the row's request id: the next claim's steer() of the same row places nothing again, its resumed turn
   *  carries the steer if the CLI never had it, and the record is written once. Neither lost nor sent twice. */
  const steerCli = async (theSession: AdapterSession, theRecord: CliRecord, theGate: Gate, commandId: number, text: string, requestId: string, origin?: MessageOrigin): Promise<CommandOutcome> => {
    if (turnsOver) return { later: "the run has answered and is ending: the message waits for the run's end" };
    const taken = theGate.expect(writesEntry(origin ? KINDS.input : KINDS.message, (data) => data.requestId === requestId), { take: [commandId] });
    taken.catch(() => undefined);
    // Waited on before it is placed: the model may take it before steer() resolves.
    const took = modelTook(requestId);
    try {
      await theSession.steer!(text, requestId, "steer", origin ? { origin } : undefined);
    } catch (error) {
      if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
      return { refused: `the steer was not placed: ${(error as Error).message}` };
    }
    await specNow?.hooks?.afterSteerPlaced?.();
    const recorded = took.then(() => theRecord.steered(text, requestId, origin));
    recorded.catch(() => undefined);
    cliSteers.set(requestId, { text, ...(origin ? { origin } : {}), recorded });
    // Placed in the turn in flight: the turn's end waits for it to be answered (steeredIn), never ending the run first.
    steeredIn.push(requestId);
    return { taken: true };
  };

  /** The end of the turn that answers a CLI's steer (steerCli): the turn in flight, or the next one its session started for
   *  it. One the turn that ended never took (it ended as the steer was placed) is placed again, which writes nothing twice
   *  and starts the session's next turn. A turn that ends without the model taking it is that end: its row stays untaken. */
  const cliSteerAnswered = async (theSession: AdapterSession, requestId: string): Promise<TurnEnd> => {
    const steer = cliSteers.get(requestId);
    if (!steer) return theSession.turnEnd();
    if (!takenIds.has(requestId)) await theSession.steer!(steer.text, requestId, "steer", steer.origin ? { origin: steer.origin } : undefined);
    const end = await Promise.race([steer.recorded.then(() => undefined), theSession.turnEnd()]);
    if (end !== undefined && !takenIds.has(requestId)) return end;
    await steer.recorded;
    cliSteers.delete(requestId);
    return theSession.turnEnd();
  };

  /** A message the turn in flight could not take (afterTurn), sent as a turn of its own. Its row is taken only once the
   *  session holds the prompt (send resolves once it is placed): in the commit that writes it on the run's record, right
   *  after the send (a CLI's session writes no submission to the run's journal), or, for an adapter keeping its own record,
   *  in its submission's commit. A runner lost before that leaves the row untaken, so the next claim sends it again: a
   *  message may be sent twice after a crash, never lost. Its turn's end is what this gives. */
  const sendAfterTurn = async (theGate: Gate, next: (typeof afterTurn)[number]): Promise<TurnEnd> => {
    // Its intent mark, durable before the send (the flush): a runner lost between the send and the take leaves the mark,
    // and the next claim's send of the same row says it is sent again (CliRecord.sending), never silently paid twice.
    if (cliRecord) {
      await cliRecord.sending(next.commandId);
      await deps.flush();
    }
    const origin = next.origin === undefined ? undefined : JSON.stringify(next.origin);
    const match = !cliRecord
      ? writesSubmission(next.requestId)
      : origin !== undefined
        ? writesEntry(KINDS.input, (data) => JSON.stringify(data.origin) === origin)
        : writesEntry(KINDS.message, (data) => data.role === "person" && data.text === next.text);
    const taken = theGate.expect(match, { take: [next.commandId] });
    taken.catch(() => undefined);
    await session!.send(next.text, { id: next.requestId, ...(next.origin ? { origin: next.origin } : {}) });
    await specNow?.hooks?.afterMessageSent?.();
    await cliRecord?.message(next.text, next.origin);
    return session!.turnEnd();
  };

  /** The output contract's one retry (AdapterRunSpec.outputSchema): the server's message saying why the answer missed the
   *  schema, sent as a turn of its own on the same session, its requests admitted and booked by the run's one cap as any
   *  turn's. A CLI's record writes it first (once, under its request id); pi's submission carries its origin and is placed
   *  once under that id. Sent at most once by this loop (outputRetrySent), and by a later claim only when the record has
   *  it unanswered (outputRetried). Its turn's end is what this gives. */
  const sendOutputRetry = async (why: string): Promise<TurnEnd> => {
    outputRetrySent = true;
    const text = outputRetryWords(deps.redact(why));
    await cliRecord?.followUp(text, OUTPUT_RETRY_REQUEST, OUTPUT_RETRY_ORIGIN);
    await session!.send(text, { id: OUTPUT_RETRY_REQUEST, origin: OUTPUT_RETRY_ORIGIN });
    await specNow?.hooks?.afterMessageSent?.();
    return session!.turnEnd();
  };

  /** The one continue (CONTINUE_WORDS): the server's message to a model whose turn ended of its own accord with no
   *  answer, sent once the turn is over (every call's result in the session's history) as a turn of its own on the same
   *  session, its requests admitted and booked by the run's one cap as any turn's. Written and placed once under its
   *  request id, as the output retry is: sent at most once by this loop (continueSent), and by a later claim only when
   *  the record it found has the continue's turn never ended (continueRan). Its turn's end is what this gives. */
  const sendContinue = async (): Promise<TurnEnd> => {
    continueSent = true;
    await cliRecord?.followUp(CONTINUE_WORDS, CONTINUE_REQUEST, CONTINUE_ORIGIN);
    await session!.send(CONTINUE_WORDS, { id: CONTINUE_REQUEST, origin: CONTINUE_ORIGIN });
    await specNow?.hooks?.afterMessageSent?.();
    return session!.turnEnd();
  };

  /** run(claim), its trace ended with it: every span still open ends, with the claim's failure where it failed, handed to
   *  the exporter, which sends it in the background (tracer.ts: the claim's end never waits on a collector, and never
   *  throws). In a run's own process the end is posted to its runner, which exports; neither side flushes for it. */
  async function traced(claim: Claim): Promise<LoopEnd> {
    try {
      const end = await run(claim);
      await trace?.end(end.state === "failed" ? end.error.code : undefined);
      return end;
    } catch (error) {
      await trace?.end("run-error");
      throw error;
    } finally {
      trace = undefined;
    }
  }

  async function run(claim: Claim): Promise<LoopEnd> {
    const claimedAt = Date.now();
    runnerNow = claim.runner;
    context = withAbortSignal(deps.signal, BACKGROUND_CONTEXT);
    // Every row the runner read for this claim is with the loop once delivered resolves (at once without a runner's).
    void (deps.delivered ?? Promise.resolve()).then(() => {
      delivered = true;
      wakeInbox();
    });
    const signalAbort = () => {
      gate?.seal(new Interrupted("its claim's signal aborted"));
      if (!shutDown()) ledgerAbort.abort(deps.signal.reason);
      // A lost claim's MCP credentials go at once, a call still out among them.
      mcp?.release();
    };
    if (deps.signal.aborted) ledgerAbort.abort(deps.signal.reason);
    deps.signal.addEventListener("abort", signalAbort, { once: true });
    let fault: KernelFault | undefined;
    /** A turn its harness ended failed, on the run's log with the run's id, cut and bounded as its summary is: a CLI
     *  harness's own log (its process's stderr) may never reach the runner's, and its error says why the run failed. */
    const turnFailedLine = (harnessId: string, said: string, then: string): void =>
      options.log?.(`run ${claim.runId}: its ${harnessId} turn failed (${then}): ${said ? cutWhole(deps.redact(said), TURN_ERROR_MAX) : "no error given"}`);
    /** The run's own computer was recorded in its journal on this claim (AdapterRun.computerMade): once per claim. */
    let computerTold = false;
    try {
      passes: for (let restarts = 0; ; restarts += 1) {
        fault = undefined;
        const passGate = new Gate(deps.journal(claim));
        gate = passGate;
        // A callback can finish after a fault restarts the pass. Its admission and booking still belong to the old pass.
        const modelPass: ModelPass = {
          unbooked: 0, bookedAll: [], admissionsPending: 0, bookingsWriting: 0, writtenAll: [],
          openTurns: new Set(), endCutTurns: new Set(), returnedTurns: new Set(), cutLate: false,
        };
        modelPasses.set(passGate, modelPass);
        const stoppedAdmission = () => admissionClosed ?? modelPass.parkClosed;
        const requireAdmission = () => {
          const closed = stoppedAdmission();
          if (closed) throw closed;
        };
        if (deps.signal.aborted) gate.seal(new Interrupted("its claim's signal aborted"));
        const registry = createRegistry();
        let models: Models = createModels();
        // The root entries told before the run's root exists (AdapterRun.phase, computerMade), written in the root's
        // creating commit.
        const beforeRoot: { kind: string; data: JsonValue }[] = [];
        let rootMade = false;
        // A root made by a phase while the spec was built (below), before the spec's own lifecycle was known: its
        // onConversation writes for the root are owed (RootWritesOwed, on the root), made once the spec is (after specOf).
        let specKnown = false;
        /** The root a phase is making, awaited before the owed writes are read. */
        let rootMaking: Promise<unknown> | undefined;
        /** The phases still being written: a spec that fails waits for them, so its end lands after them, on the root the
         *  first made (a computer that could not start says why on a phase the moment before). */
        const phaseWrites = new Set<Promise<void>>();
        harness = await Harness.open(gate.journal, {
          models: () => unsentWhile(models, leftForNextClaim), registry, settings: () => ({ restartLimit, retry: { ...retry, ...specNow?.retry }, stream }), onReport: () => {},
          // A tool host's onConversation, in each agent conversation's creating commit (the spec's, once it is known: the
          // root is created when the session opens, after the spec).
          conversationCreated: async (tx, record) => {
            if (!agentConversation(record)) return;
            if (Number(record.id) === Number(ROOT_CONVERSATION_ID)) {
              rootMade = true;
              for (const entry of beforeRoot.splice(0)) await tx.appendEntry(record.id, entry);
              if (!specKnown) {
                (await tx.doc(RootWritesOwed, record.id)).owed = true;
                return;
              }
            }
            for (const write of specNow?.lifecycle?.onConversation ?? []) await write(tx, Number(record.id));
          },
        }, context);
        // The run's one cap, on its own sessions, built once its spec gives the cap's config (spec.runCap); its handles are
        // made here, before the spec, so the spec's tool host binds them at its bind (a browser release's charge comes
        // outside any call). Each session is opened at its first step: a run that makes none writes nothing for it. A
        // handle not opened on this claim reads what the run's records held when the claim began.
        // What was spent beside them on the run's behalf (its spec's runCap.beside) is read with them at each admission
        // (runBooking), the spec's once it is known.
        const besideNow = async (): Promise<number | null> => (specNow?.runCap?.beside ? await specNow.runCap.beside() : 0);
        // A CLI's native journal on these sessions cuts what the run carries before it names a record (carriedRecordCut).
        const sessions = Object.assign(journalSessions(harness, withAbortSignal(ledgerAbort.signal, BACKGROUND_CONTEXT), { flush: () => deps.flush(), claim, cut: carriedRecordCut(deps.redact, claim.runId) }), { beside: besideNow });
        // The same sessions as the run's cap reads them, for the readers of the spend it judges beside it (the end past the
        // cap, a paid call's pause as it lands, the wrap-up's gate and its note's rest): on a run with rates (its spec's runCap.rateOf, limits.rates), each charge
        // at its provider's rate and what was spent beside them at the rate of a charge naming none (the kernel's
        // ratedSessions, which runCap reads its own booking through). Without rates, `sessions` itself. What is booked and
        // reported reads `sessions`.
        const capSessions = {
          keys: () => sessions.keys(),
          read: async (key: string) => {
            const rateOf = specNow?.runCap?.rateOf;
            const records = await sessions.read(key);
            return rateOf ? ratedRecords(records, rateOf, specNow?.runCap?.servedBy) : records;
          },
          beside: async () => {
            const rateOf = specNow?.runCap?.rateOf;
            const usd = await besideNow();
            return rateOf && typeof usd === "number" ? usd * rateOf(undefined) : usd;
          },
        };
        let capBuilt: RunCap | undefined;
        /** What the run keeps back beside a request of its own session while it streams (RunCapOptions.keepBackUsd), set
         *  once the wrap-up's reserve is known (below): a tool call it makes mid-stream finds room for the steps after it. */
        let keepBackOf: RunCapOptions["keepBackUsd"];
        /** The run's requests counted toward the free limit (free.ts freeRequestsIn) as of its last admission, in every
         *  session: read from its records at the claim (below), then taken from each admission the cap judges, the count it
         *  was judged with (runBooking's freeRequestsMade) and itself when it counts. Never a read of the run's records
         *  between a request's admission and its leaving: that wait let a cancel close the session before the request was
         *  booked, its cost left unknown. */
        let freeMade = 0;
        /** Its requests on local models (free.ts localRequestsIn), kept the same way: the agent's own limit adds them. */
        let localMade = 0;
        const theCap = (): RunCap => {
          if (!specNow?.runCap) throw new Error("the run's spec gives no cap (AdapterRunSpec.runCap)");
          // The cap each admission reads is the run's now (capNow): a raise taken on this claim or an earlier one.
          const { beside: _beside, ...config } = specNow.runCap;
          // runCap tells `judged` only the verdict a request goes by: a refusal that waits is asked again, told then, so a
          // request admitted after waiting sets freeMade from the count it was admitted at.
          const judged: RunCapOptions["judged"] = (request, answer) => {
            config.judged?.(request, answer);
            if (request.freeRequestsMade !== undefined) freeMade = request.freeRequestsMade + (answer && !("refuse" in answer) && answer.freeRequest === true ? 1 : 0);
            if (request.localRequestsMade !== undefined) localMade = request.localRequestsMade + (answer && !("refuse" in answer) && answer.localRequest === true ? 1 : 0);
          };
          // A step waiting for room leaves once the run has a pause (pendingPause, below): nothing more is sent until a
          // raise, and it is refused in the pause's words (beforeRequest). It leaves at the run's stop too, unsent.
          // Its allowances are the run's now too: a raise's (raisedAllowances), else the spec's (its launch's).
          const launched = config.allowances;
          const absorbed = absorbedProviders(process.env);
          // Its model key the run's now too: one a raise's host grew (raisedKeyUsd), else the spec's, and none while the run
          // holds no key of its own (the spec's reads undefined). A host that grows the key with a raise (a ceiling above
          // the cap) has a request the key cannot hold park the run for that raise.
          const launchedKey = config.modelKeyUsd;
          // While the run learns, the key holds learning's runaway bound past what it holds for the job (the host's side of
          // the same rule: a run's key is minted with that room, never only the cap).
          const keyNow = (): number | undefined => {
            const key = launchedKey!() === undefined ? undefined : (raisedKeyUsd ?? launchedKey!());
            const cap = capNow();
            return key !== undefined && cap !== undefined && learnsPastCap() ? key + learningOverCapOf(cap) : key;
          };
          const keyed = launchedKey ? { modelKeyUsd: keyNow } : {};
          const keyGrows = (): boolean => {
            const cap = capNow();
            const ceiling = ceilingNow();
            return cap !== undefined && ceiling !== undefined && ceiling > cap + CAP_TOLERANCE;
          };
          return (capBuilt ??= runCap({ sessions, keepBackUsd: (request, asked) => keepBackOf?.(request, asked), parked: () => pendingPause !== undefined, stopped: AbortSignal.any([deps.signal, stopAbort.signal]), ...config, ...keyed, keyGrows, judged, capUsd: capAdmitting, allowances: () => raisedAllowances ?? launched?.(), absorbs: (provider) => absorbed.has(provider) }));
        };
        const flushed = { flush: () => deps.flush() };
        const decisionsBefore = await sessions.read(DECISION_SESSION);
        const paidBefore = await sessions.read(TOOL_SESSION);
        const earlierDecisions = sessionSpendOf(decisionsBefore).spentUsd;
        const earlierPaid = sessionSpendOf(paidBefore).spentUsd;
        // The same as the run's cap reads them: on a run with rates, at their providers' rates (ratedRecords), read once
        // the spec gives the rates. Before it, or without rates, the figures above.
        let earlierAtCap: { decisions: number | null; paid: number | null } | undefined;
        const earlierCapOf = (): { decisions: number | null; paid: number | null } => {
          const config = specNow?.runCap;
          if (!config) return { decisions: earlierDecisions, paid: earlierPaid };
          const rateOf = config.rateOf;
          return (earlierAtCap ??= rateOf
            ? { decisions: sessionSpendOf(ratedRecords(decisionsBefore, rateOf, config.servedBy)).spentUsd, paid: sessionSpendOf(ratedRecords(paidBefore, rateOf, config.servedBy)).spentUsd }
            : { decisions: earlierDecisions, paid: earlierPaid });
        };
        /** What the steps in `records` (a session of the run's decisions or of its paid calls) a provider the server
         *  absorbs charged have cost (absorbed.ts), as the run's cap reads them: on a run with rates, each at its provider's
         *  rate, as the note's figures it is taken from are (capSpentUsd). Never the run's to wind down for, as the cap's
         *  admission never holds it. 0 with none absorbed, and where a figure is unknown (the note then counts it, never
         *  less). */
        const absorbedIn = (records: readonly SessionRecord[]): number => {
          const absorbed = absorbedProviders(process.env);
          if (absorbed.size === 0) return 0;
          const config = specNow?.runCap;
          const read = config?.rateOf ? ratedRecords(records, config.rateOf, config.servedBy) : records;
          const all = sessionSpendOf(read).spentUsd;
          const own = sessionSpendOf(withoutAbsorbed(read, absorbed)).spentUsd;
          return all === null || own === null ? 0 : Math.max(0, all - own);
        };
        // Kept for the wrap-up's note, which is read at once before each model request: the claim's records, read once the
        // spec gives the rates (as earlierCapOf), then a fresh read after each decision and paid call settles. A read that
        // fails keeps the last figure.
        let absorbedAtClaim: { decisions: number; paid: number } | undefined;
        const absorbedClaimOf = (): { decisions: number; paid: number } => {
          const read = () => ({ decisions: absorbedIn(decisionsBefore), paid: absorbedIn(paidBefore) });
          return specNow?.runCap ? (absorbedAtClaim ??= read()) : read();
        };
        const absorbedSettled: { decisions?: number; paid?: number } = {};
        const absorbedDecided = (): number => absorbedSettled.decisions ?? absorbedClaimOf().decisions;
        const absorbedPaid = (): number => absorbedSettled.paid ?? absorbedClaimOf().paid;
        /** The decisions and paid steps under way that a provider the server absorbs charges for, by id, at their holds as
         *  the run's cap reads them (`usd`: on a run with rates, its hold times its provider's rate, the figure capHeldUsd
         *  gives its flight; `stays`: a hold-only or pending step, counted at its hold whatever the flights count at). The
         *  note leaves them out of what the run holds, as the tools' gate leaves them out (wrapUpTaken reads each session
         *  withoutAbsorbed) and the cap's admission never counts them. */
        const absorbedOpen = { decisions: new Map<string, { usd: number; stays: boolean }>(), paid: new Map<string, { usd: number; stays: boolean }>() };
        const absorbedBy = (provider: string | undefined): boolean => provider !== undefined && absorbedProviders(process.env).has(provider);
        /** A step's hold as the run's cap reads it: times the rate of the provider that charges for it on a run with rates
         *  (the kernel's capRate of its turn, which a step's `chargedBy` names), else itself. */
        const capHoldOf = (heldUsd: number, provider: string | undefined): number => {
          const rateOf = specNow?.runCap?.rateOf;
          return rateOf ? heldUsd * rateOf(provider) : heldUsd;
        };
        let decisionsReady: RunDecisions | undefined;
        let decisionsOpen: Promise<RunDecisions> | undefined;
        const decisionsOf = () => (decisionsOpen ??= sessions.open(DECISION_SESSION).then((w) => theCap().decisions(w, flushed)).then((d) => (decisionsReady = d)));
        let paidReady: RunTools | undefined;
        let paidOpen: Promise<RunTools> | undefined;
        // The run's cap is its spec's (theCap): a paid step asked while the spec is still built (a computer's time, metered
        // from its create, compute-cost.ts) waits for it, and fails as the spec's build does. `capJudges` says whether it
        // can judge now, so a caller inside the build never waits on itself.
        let capJudges = false;
        let specBuilt!: () => void;
        let specFailed!: (error: unknown) => void;
        const specSet = new Promise<void>((resolve, reject) => ((specBuilt = resolve), (specFailed = reject)));
        specSet.catch(() => undefined);
        const paidOf = () => (paidOpen ??= specSet.then(() => sessions.open(TOOL_SESSION)).then((w) => theCap().tools(w, flushed)).then((p) => (paidReady = p)));
        /** The pause of a paid call the cap refused (ledger.pause), set once the claim's booking is: below. */
        let pauseFor: ((refusal: Refusal) => Promise<void>) | undefined;
        /** The keeping of a paid call the run went on without (ledger.refused), set once the claim's journal is: below. */
        let refusedFor: ((refusal: PaidCallRefused) => Promise<void>) | undefined;
        const ledger: RunLedger = {
          decisions: {
            admit: async (request) => {
              const admission = await (await decisionsOf()).admit(request);
              if (request.model !== "unreadable" && absorbedBy(request.model.chargedBy)) absorbedOpen.decisions.set(admission.id, { usd: capHoldOf(admission.heldUsd, request.model.chargedBy), stays: false });
              return admission;
            },
            settle: async (id, settled) => {
              const decisions = await decisionsOf();
              // Out of the note's holds as the cap lets go of it (its settle marks it at once).
              absorbedOpen.decisions.delete(id);
              const usd = await decisions.settle(id, settled);
              absorbedSettled.decisions = await sessions.read(DECISION_SESSION).then(absorbedIn, () => absorbedDecided());
              return usd;
            },
            spentUsd: () => (decisionsReady ? decisionsReady.spentUsd() : earlierDecisions),
            heldUsd: (flying) => decisionsReady?.heldUsd(flying) ?? 0,
            capSpentUsd: () => (decisionsReady ? decisionsReady.capSpentUsd() : earlierCapOf().decisions),
            capHeldUsd: (flying) => decisionsReady?.capHeldUsd(flying) ?? 0,
          },
          paid: {
            admit: async (request) => {
              const admission = await (await paidOf()).admit(request);
              if (!admission.booked && absorbedBy(request.chargedBy)) absorbedOpen.paid.set(admission.id, { usd: capHoldOf(admission.heldUsd, request.chargedBy), stays: request.hold === true || request.pending === true });
              return admission;
            },
            settle: async (id, usd, options) => {
              const paid = await paidOf();
              absorbedOpen.paid.delete(id);
              const settled = await paid.settle(id, usd, options);
              absorbedSettled.paid = await sessions.read(TOOL_SESSION).then(absorbedIn, () => absorbedPaid());
              return settled;
            },
            spentUsd: () => (paidReady ? paidReady.spentUsd() : earlierPaid),
            heldUsd: (flying) => paidReady?.heldUsd(flying) ?? 0,
            capSpentUsd: () => (paidReady ? paidReady.capSpentUsd() : earlierCapOf().paid),
            capHeldUsd: (flying) => paidReady?.capHeldUsd(flying) ?? 0,
          },
          // Lazy, as main's process takes them (portModels(() => sessionPort?.(...))): a spec takes them at its build, and
          // each request reads the session's port then, there once the session is open.
          models: (label, tier) => portModels(() => session?.port?.(label, tier), undefined, tier === undefined ? PORT_PROVIDER : tierProvider(tier)),
          pause: async (refusal) => {
            await pauseFor?.(refusal);
          },
          refused: async (refusal) => {
            await refusedFor?.(refusal);
          },
          flush: () => deps.flush(),
          judges: () => capJudges,
          judged: () => specSet,
        };
        // A phase of the host's, on the run's timeline while its step runs. Said before the root exists (the claim's computer
        // waiting on its image build, inside specOf), it makes the root then, the row in its creating commit (above), so a
        // person sees the row during the wait, and a failed step keeps it (run()'s catch writes the end on that root). The
        // session opens onto that root later and sets its agent there (pi.ts configures it on every open). Else at once.
        const phasing = harness;
        const phase = (summary: string): void => {
          const data = { summary, at: Date.now() };
          const write = (async () => {
            if (!rootMade && !(await phasing.conversation(ROOT_CONVERSATION_ID, context)) && !rootMade) {
              beforeRoot.push({ kind: HOST_PHASE, data });
              rootMaking = phasing.root(context);
              await rootMaking;
              // The root was made by another write meanwhile (its creating commit took none of these): written now.
              const left = beforeRoot.splice(0);
              if (left.length === 0) return;
              await phasing.commit(async (tx) => {
                for (const one of left) await tx.appendEntry(ROOT_CONVERSATION_ID, one);
              }, context);
              return;
            }
            await phasing.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data }), context);
          })().catch((error: unknown) => console.warn(`[runner] a phase row was not written: ${said(error)}`));
          phaseWrites.add(write);
          void write.finally(() => phaseWrites.delete(write));
        };
        // The claim's own computer, recorded once per claim (AdapterRun.computerMade): in the root's creating commit when
        // there is no root yet (each request's flush makes it durable first), else at once.
        const computerMade = async (kind: string): Promise<void> => {
          if (computerTold) return;
          computerTold = true;
          const entry = { kind: KINDS.computerMade, data: { computer: kind } };
          if (!rootMade && !(await phasing.conversation(ROOT_CONVERSATION_ID, context)) && !rootMade) {
            beforeRoot.push(entry);
            return;
          }
          await phasing.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, entry), context);
        };
        phaseNow = phase;
        leftForNextTurn = false;
        const rowSummaryOn = (kind: string, test: (data: Record<string, unknown>) => boolean, summary: string | null): void => {
          if (passGate.sealed) return;
          passGate.expect(writesEntry(kind, test), { run: { summary } }).catch(() => undefined);
        };
        const runOf: AdapterRun = { harness, registry, setModels: (given) => (models = given), ledger, redact: deps.redact, signal: deps.signal, stopped: AbortSignal.any([deps.signal, stopAbort.signal]), phase, computerMade, rowSummaryOn,...(deps.incarnation ? { incarnation: deps.incarnation } : {}), ...(deps.handBack ? { handBack: deps.handBack } : {}), ...(deps.stillHolds ? { stillHolds: deps.stillHolds } : {}), ...(deps.claimLost ? { claimLost: deps.claimLost } : {}), endCut };
        // The spec, its MCP claim step among it (mcpForClaim, before the session opens). A refusal there ends the run in its
        // words with nothing sent; a claim lost during its refresh ends the loop with nothing more written. A claim the spec
        // refuses (ClaimRefused: a handed sign-in that won't read back) ends the run in its words too.
        let spec: AdapterRunSpec;
        // Which runner works this claim, and on which build, told before the spec is built: a run a stray runner took (an
        // earlier build still claiming from the store) says so on its timeline. With no root yet it waits for the root's
        // creating commit, as computerMade does (a spec that fails first makes the root for it, below); on a root a claim
        // before this one made, it is written at once, unless the last such row names this runner and build.
        let claimedByWaits = false;
        if (restarts === 0) {
          const entry = claimedByEntry(claim.runner);
          if (!rootMade && !(await harness.conversation(ROOT_CONVERSATION_ID, context)) && !rootMade) {
            beforeRoot.push(entry);
            claimedByWaits = true;
          } else if (!(await saidClaimedBy(claim.runner))) await harness.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, entry), context);
        }
        loopMarks = stepMarks(claim.runId, options.log);
        const specAt = stepNow();
        try {
          spec = await specOf(claim, runOf);
          // The whole spec (its child.* marks inside it).
          markOnce("loop.spec", specAt);
        } catch (error) {
          // A paid step that waited on the spec (paidOf) fails with it: nothing was booked.
          specFailed(error);
          const { reason: stopReason } = loopStop.snapshot;
          if (error instanceof Fenced) return await interrupted("its claim was lost while its MCP credentials were made fresh");
          if (error instanceof McpClaimRefused) return await writeEnd(harness, await harness.root(context), gate, { state: "failed", summary: error.message, cause: failureOf(error) }, []);
          if (error instanceof ClaimRefused) return await writeEnd(harness, await harness.root(context), gate, { state: "failed", summary: error.message, cause: failureOf(error) }, []);
          // A person's stop while the spec was built (it waited on a harness's install): the run ends stopped, in the stop's
          // words, its row taken; the work it waited on goes on for the next run. A stop wins over the build's own failure.
          if (stopReason?.kind === "command") return await writeEnd(harness, await harness.root(context), gate, stopEnd(stopReason.cancel), [stopReason.commandId]);
          // A spec that failed after a phase made the run's root (its computer's image build failed): the end goes on that
          // root with why (said: cut of every secret the runner holds), as run()'s catch writes it once the session's root
          // is known, so the timeline keeps the phase row and reads the failure after it. Every phase said before the
          // failure is written first, the root it makes with it (each one's own catch keeps a failed write from throwing).
          await Promise.all([...phaseWrites]);
          await rootMaking?.catch(() => undefined);
          // A setup that failed before any root (a model its build refuses, a computer that won't start): the root is made
          // now, its creating commit taking the row naming the claim's runner, and the end goes on it with why.
          if (claimedByWaits && !rootMade && claim.from !== "parked" && !gate.sealed && !deps.signal.aborted) await harness.root(context).catch(() => undefined);
          if (rootMade && claim.from !== "parked" && !gate.sealed && !deps.signal.aborted) {
            // Its class: what the run needed before its harness started (`setup`), unless the error names its own.
            const ended = await writeEnd(harness, await harness.root(context), gate, { state: "failed", summary: said(error), cause: failureOf(error, "setup") }, []).catch(() => undefined);
            if (ended) return ended;
          }
          throw error;
        }
        // The run's trace, from its claim's start, once its spec says what runs (a restart's spec changes nothing of it).
        // The tracing is made long before (as the loop is): waited for only on the rare claim whose spec beat it.
        // Its content (otel/content.ts, where the runner captures it) goes through the runner's redactor first.
        const traceOn = (tracing ?? (await tracingMade)).now;
        trace ??= traceOn?.open({ startedAt: claimedAt, redact: deps.redact });
        // Its agent and its caller, as the spec read them, cut by the runner's redactor and of every secret shape (tracedOwner).
        const { agent, caller, ...route } = spec.trace ?? {};
        trace?.known({ runId: claim.runId, ...tracedOwner({ agent, caller }, deps.redact), harness: spec.adapter.id, ...(spec.facts?.wire === "plan" ? { plan: true } : {}), ...route });
        if (traceOn?.content && spec.session.system.length) trace?.event({ type: "instructions", parts: spec.session.system });
        mcp = spec.mcp;
        specNow = spec;
        modelPass.spec = spec;
        specKnown = true;
        // The run's cap can judge from here: a paid step that waited on the spec goes on.
        capJudges = true;
        specBuilt();
        // The spec's resources are the pass's from here: a claim lost in any write below still lets them go (closeSession).
        releaseNow = spec.release;
        // A root a phase made while the spec was built (on this claim or an earlier one lost before this point) took none
        // of the spec's onConversation writes: they are made now, in a commit of their own, before anything of the
        // session's. A root still being made is waited for first (made from here on, its creating commit takes them itself).
        await rootMaking?.catch(() => undefined);
        if (await harness.conversation(ROOT_CONVERSATION_ID, context)) {
          await harness.commit(async (tx) => {
            const owed = await tx.doc(RootWritesOwed, ROOT_CONVERSATION_ID);
            if (!owed.owed) return;
            owed.owed = false;
            for (const write of spec.lifecycle?.onConversation ?? []) await write(tx, Number(ROOT_CONVERSATION_ID));
          }, context);
        }
        // A mark of the run's commits through its own Harness, under its fence.
        const opened_ = harness;
        spec.harnessReady?.((change, ctx) => opened_.commit(change, ctx));
        // A tool host's beforeResume: the Harness is open and nothing in it has resumed (pi schedules a task only once a
        // submit, a wait or the session's open asks for progress, all below).
        for (const settle of spec.lifecycle?.beforeResume ?? []) await settle(harness);
        const hooks = spec.hooks ?? quiet;
        const writer = await sessions.open(spec.session.key);
        // Every paid request of the run is asked of its one cap (theCap: one rule, one admission queue, the run's totals
        // over every session of it): its model requests here, its paid tool calls (ledger.paid, under each call below and
        // outside any) and its decisions (ledger.decisions). Its last refusal is kept: a turn it ended ends the run in its
        // words.
        const paid = ledger.paid;
        // A host tool call's paid requests name the session the call runs in (RunTools.admit `under`): a request of it still
        // in flight may be the one that asked for the call (Claude Code books its cost after its calls; Codex starts a call
        // with its response open), so the call is judged beside it and never waits on it. pi's request has answered by then.
        // A call settled above its hold (a fal job whose output states more than its input asked, a monid call charged above
        // its maxCost) can take the run's charges past its cap: from then on, a settle that leaves them over it stops the run
        // in the cap's words (overCap, settled charges only; paid-calls.ts stopRun). A call still in flight counts only
        // toward admissions. Its hold, kept from its admission until it settles, tells an overrun (a host tool call's paid
        // steps, bookedIn below). An admit its ref had booked already opens no step and is never settled, so it keeps
        // nothing.
        const holds = new Map<string, number>();
        let overran = false;
        const paidUnder: PaidBooking = {
          admit: async (request) => {
            const admitted = await paid.admit({ ...request, under: spec.session.key });
            if ((admitted as { booked?: unknown } | undefined)?.booked !== true) holds.set(request.id, request.holdUsd);
            return admitted;
          },
          settle: async (id, usd, options) => {
            const held = holds.get(id);
            holds.delete(id);
            const settled = await paid.settle(id, usd, options);
            if (typeof usd === "number" && held !== undefined && Math.round(usd * 1e6) > Math.round(held * 1e6)) overran = true;
            const over = overran ? await overCap({ settled: true }) : undefined;
            if (over) await stopRunWith(ledger.pause)(over);
            return settled;
          },
        };
        let refused: Refusal | undefined;
        /** The pause a refusal for room journaled before pi heard of it (pauseAtCap), the run parked with it. */
        let pausedAtRefusal = false;
        /** A paid call's refusal that pauses the run (ledger.pause): the run's next request is refused in its words. */
        let pendingPause: Refusal | undefined;
        /** How the run ends once its booked spend passed its cap (the kernel's overCapEnd, main's run end): every session's
         *  booked spend summed, as the cap reads it; the bound, its model session's requests' since the cost last fit, so a
         *  cache miss within that bound pauses the run at its next request instead. Undefined while it fits, with no cap, or
         *  with a spend unknown. `settled`: what its sessions were charged only, never a request still in flight at its hold. */
        const overCap = async ({ settled = false } = {}): Promise<string | undefined> => {
          // A run whose spec gives no cap (no runCap, or no cap's rule) has none to pass.
          if (!spec.cap || !spec.runCap) return undefined;
          // A run whose cap prices "expected" (RunCapConfig.capPricing): a cache miss can take its booked spend past its cap,
          // as that pricing allows, and the run is not ended for it. Its next model request finds no room and parks it for a
          // raise (the rule's refusal for room, with its figures), and a turn that ended with its answer ends as it ended.
          // A paid call settled above its hold (`settled`) still stops it, as on any run.
          if (spec.runCap.capPricing === "expected" && !settled) return undefined;
          // While the run learns, learning's ceiling (capAdmitting): its compile turn passing the cap is never over it.
          const cap = capAdmitting();
          if (cap === undefined) return undefined;
          // What was spent beside the run on its behalf counts as its other sessions' spend does. On a run with rates, every
          // figure at its provider's rate (capSessions), as the cap counts it.
          const beside = await capSessions.beside();
          if (beside === null) return undefined;
          let others = beside;
          const absorbed = absorbedProviders(process.env);
          for (const key of await capSessions.keys()) {
            if (key === spec.session.key) continue;
            const read = sessionSpendOf(withoutAbsorbed(await capSessions.read(key), absorbed));
            const spent = settled ? read.chargedUsd : read.spentUsd;
            if (spent === null) return undefined;
            others += spent;
          }
          if (settled) {
            const own = sessionSpendOf(withoutAbsorbed(await capSessions.read(spec.session.key), absorbed)).chargedUsd;
            return own === null ? undefined : endPast(others + own, cap);
          }
          // Its model session read as the cap reads it (the kernel's overCapOf: a request cut by a crash at its hold plus its
          // bound, and that bound kept, so a possible cache miss pauses the run, never fails it).
          const records = withoutAbsorbed(await capSessions.read(spec.session.key), absorbed);
          if (!learnsPastCap()) return overCapOf(records, others, cap);
          const own = sessionSpendOf(records).spentUsd;
          return own === null ? undefined : endPast(others + own, cap);
        };
        /** overCapEnd of `spentUsd` at `ceiling`; while the run learns past its cap (learnsPastCap), said as learning's
         *  bound, never "its cap": `ceiling` is then its cap and learning's runaway bound past it, and the cap a reader set
         *  is the run's own. Same code, spend_cap_reached; the end-of-run step drops it as `learning_bound`. */
        const endPast = (spentUsd: number, ceiling: number): string | undefined => {
          const words = overCapEnd(spentUsd, ceiling);
          const runCapUsd = capNow();
          if (words === undefined || !learnsPastCap() || runCapUsd === undefined) return words;
          return `${OVER_CAP_END}${centsMoney(spentUsd)}, past learning's safety bound of ${centsMoney(ceiling)}: its cap of ${centsMoney(runCapUsd)} and ${centsMoney(learningOverCapOf(runCapUsd))} past it.`;
        };
        /** A paid call's pending pause as it lands, at the model's next request: said again with the run's spend as it is
         *  now (every session's booked spend; the turn's calls have all ended, so nothing else is held), so the budget card
         *  counts what parallel calls settled since the refusal. Undefined when the call would now fit (one of them settled
         *  for less than it held): no pause, and the request goes to the cap as any does. A refusal with no call named on
         *  it, one under the run's allowances (its words say what its provider's allowance and the pool left, which the
         *  run's total spend does not), or a spend unknown, lands as it was. */
        const landing = async (pending: Refusal): Promise<Refusal | undefined> => {
          const step = pending.figures?.step;
          const cap = capNow();
          if (!step || cap === undefined || pending.figures?.allowance) return pending;
          const beside = await capSessions.beside();
          if (beside === null) return pending;
          let spent = beside;
          for (const key of await capSessions.keys()) {
            const spend = sessionSpendOf(await capSessions.read(key)).spentUsd;
            if (spend === null) return pending;
            spent += spend;
          }
          if (spent + step.holdUsd <= cap + FIT_TOLERANCE) return undefined;
          const { text, figures } = paidRefusal(cap, spent, 0, step.name, step.holdUsd, step.basis);
          return { ...pending, refuse: text, figures };
        };
        const beforeRequest: BeforeRequest = async (request) => {
          // A learning child past its deadline (LoopDeps.pastDeadline) sends nothing more on its run's key: the request
          // waits here, unsent, for the cancel its runner hands the loop at that deadline, and leaves refused at that stop.
          if (deps.pastDeadline?.aborted) {
            const stop = AbortSignal.any([deps.signal, stopAbort.signal]);
            if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
            return { refuse: PAST_LEARNING_DEADLINE, forGood: true };
          }
          // A run whose booked spend passed its cap sends nothing more: it ends in the cap's words (overCap), never paused,
          // whatever else would pause it (a paid call's refusal, pendingPause). One a paid call stopped for good
          // (paid-calls.ts stopRun) ends in that call's words, which say why, past its cap too.
          const over = pendingPause?.forGood ? undefined : await overCap();
          if (!over && pendingPause) {
            pendingPause = await landing(pendingPause);
            // Fits now: dropped for good, on the root too, so a later claim never revives the old refusal.
            if (pendingPause === undefined) await keepPending(null);
          }
          let answer = over ? { refuse: over, forGood: true } : (pendingPause ?? (await theCap().before(request)));
          // A request that waited for room while the run parked (the cap let it leave the line): refused in the pause's
          // words, as any request after the pause is.
          if (!over && answer && "refuse" in answer && pendingPause !== undefined) answer = pendingPause;
          if (answer && "refuse" in answer && reflecting) learningRefused ??= answer;
          else if (answer && "refuse" in answer) {
            refused = answer;
            // A request of the session's own answers refused: no model answers it, so what its harness writes of the refusal
            // from here is never the model's message. Marked now, before the harness reads the refusal, and what the model said before
            // it is on the record before the pause. One over the cap
            // (overCap) is the cap's too.
            if (!request.side && !request.unanswered && request.host === undefined) await cliRecord?.refusedRequest(turnStopOf(answer, over ? SPEND_CAP_REACHED : undefined));
            await pauseAt(answer);
          }
          return answer;
        };
        // A paid call's refusal is the call's result first: its pause is journaled at the model's next request (beforeRequest,
        // pendingPause), once the harness has stored that result, so the run never reads waiting on a raise before its
        // Timeline says why. The refusal is kept on the root at once (KINDS.pausePending, no run patch, nothing a person
        // reads), so a claim lost in between restores it (pendingPauseOf) and the next claim's request parks the run. A stop
        // for good (paid-calls.ts stopRun) stays: a refusal after it (a call admitted after the stop, refused for room) never
        // replaces it, so no tool runs after the stop.
        pauseFor = async (refusal) => {
          if (pendingPause?.forGood) return;
          pendingPause = refusal;
          await keepPending(refusal);
        };
        /** The pending pause kept on the root (KINDS.pausePending): a refusal, or null once it is dropped for good (the call
         *  would now fit, or the turn ended on a question), which pendingPauseOf reads as none. */
        async function keepPending(refusal: Refusal | null): Promise<void> {
          if (!harness || !gate || gate.sealed) return;
          const on = harness;
          try {
            const conversation = root ?? (await on.root(context));
            await on.commit(async (tx) => void (await tx.appendEntry(conversation.id, { kind: KINDS.pausePending, data: refusal as unknown as JsonValue })), context);
          } catch {
            // Not kept (the journal sealed: the claim lost or the run parking): a refusal still parks this claim's own
            // request; a drop leaves the next claim to judge the old refusal again when it lands (landing).
          }
        }
        async function pauseAt(answer: Refusal): Promise<void> {
          {
            // A refusal a raise could fix (the cap's rule, parkOf) journals its pause, the run parked, before the refusal
            // reaches pi: pi stores the refused turn only after it, so a claim lost in between leaves the pause, and the next
            // claim resumes the run parked (an unanswered pause), never ends it as a failed turn. One that cannot land (the
            // journal sealed) is left to the turn's end, as before.
            const park = spec.cap?.park(refusalOf(answer), raisedCapUsd ?? spec.cap.capUsd);
            // Parking: every later request of this claim is refused in the same words, so nothing more is sent until a raise
            // (on the next claim) resumes the run. A run's other conversations (a subagent's children) ask in their own
            // turns; one refused request parks them all, never one alone.
            if (park?.outcome === "parked") pendingPause ??= answer;
            if (park?.outcome === "parked" && !pausedAtRefusal && harness && gate && !gate.sealed) {
              const on = gate;
              // From here a raise row waits for the next claim (raise): one taken now would answer no pause this claim
              // resumes, and the run would be left parked with nothing to wake it.
              pausing = true;
              try {
                await pauseAtCap(harness, root, on, { pending: park.pending, words: park.words });
                pausedAtRefusal = true;
              } catch {
                // Not landed: the turn's end parks the run, or the claim's next holder does.
              }
            }
          }
        }
        // The cap's wrap-up note (#2080): near its cap the run's next main-model request is told once, inside its own body
        // (the session's model proxy places it: ModelPort.note), to finish now, by the kernel cap's rule (noteFor) over the
        // run's cap now, what it spent and holds, and its own priced answers. Once per cap, as main's process told it
        // (cap.ts wrapUpSentIn): a CAP_WRAPUP entry names the cap it was told under, read at each claim, so a raise's new
        // cap is told again when it too comes near; written as the server's row only once a request carrying the note is
        // answered.
        const wrapUpHarness = harness;
        const wrapUpRoot = root ?? (await harness.root(context));
        const toldCaps = (await entriesOf(gate.journal, wrapUpRoot.id, context))
          .filter((entry) => entry.kind === CAP_WRAPUP)
          .map((entry) => (entry.data as { capUsd?: unknown } | undefined)?.capUsd)
          .filter((capUsd): capUsd is number => typeof capUsd === "number");
        // The free limits it was told under (a CAP_WRAPUP row naming `freeLimit`), read at each claim, so a restart never tells
        // one twice.
        const toldFreeLimits = new Set<number>(
          (await entriesOf(gate.journal, wrapUpRoot.id, context))
            .filter((entry) => entry.kind === CAP_WRAPUP)
            .map((entry) => (entry.data as { freeLimit?: unknown } | undefined)?.freeLimit)
            .filter((limit): limit is number => typeof limit === "number"),
        );
        const toldAt = (capUsd: number | undefined): boolean => capUsd !== undefined && toldCaps.some((told) => Math.abs(told - capUsd) <= 1e-9);
        // What the run spent on its sessions other than this claim's model session, its decisions' and its paid calls' (an
        // earlier session's, a grade's), summed as overCap sums them; null while any is unknown. Read at the claim and again
        // after each request is admitted (the note is placed before its own request's admission, so it reads the last).
        // On a run with rates, each charge at its provider's rate (capSessions), as the cap and the ledgers' cap readers
        // (capSpentUsd) count them.
        const restOf = async (): Promise<number | null> => {
          // And what was spent beside the run on its behalf (its audit's shadow run).
          const beside = await capSessions.beside();
          if (beside === null) return null;
          let rest = beside;
          const absorbed = absorbedProviders(process.env);
          for (const key of await capSessions.keys()) {
            // The decisions' and paid calls' spend is their ledgers', added beside this as it stands, what an absorbed
            // provider charged there taken out at once (absorbedIn): never here too, read at the last admission.
            if (key === DECISION_SESSION || key === TOOL_SESSION || key === spec.session.key) continue;
            const records = await capSessions.read(key);
            const spent = sessionSpendOf(withoutAbsorbed(records, absorbed)).spentUsd;
            if (spent === null) return null;
            rest += spent;
          }
          return rest;
        };
        // The typical cost is of the harness's own main-model answers at what they cost: never a request the host sent beside
        // them (`host`), nor the harness's own side call on a smaller model (`side`, a title request), nor one a crash cut
        // (booked at its hold, the worst case), one never sent, given back, owed or stopped.
        const claimRecords = await writer.read();
        const claimHosts = sessionSpendOf(claimRecords).hosts;
        /** The turns of requests that are no main-model request of the harness's own: read from the records, then each
         *  admitted side call's (its ticket's turn), so a live answer's cost is judged the same as a restart's. */
        const notOwn = new Set<number>(claimHosts.keys());
        for (const record of claimRecords) {
          const data = (record.data ?? {}) as { turn?: unknown; side?: unknown };
          if (record.kind === RUNNER_RECORDS.request && data.side === true && typeof data.turn === "number") notOwn.add(data.turn);
        }
        // The free requests the run made before this claim, in every session (freeMade: each admission's from here on).
        let madeBefore = 0;
        let localBefore = 0;
        for (const key of await sessions.keys()) {
          const records = await sessions.read(key);
          madeBefore += freeRequestsIn(records);
          localBefore += localRequestsIn(records);
        }
        freeMade = madeBefore;
        localMade = localBefore;
        // The typical cost is the cap's: on a run with rates, each answer at its provider's rate (ratedRecords; a live one at
        // its booking's capRate), as the reserve's other figures (requestFigures) are.
        const claimRateOf = specNow?.runCap?.rateOf;
        const costRecords = claimRateOf ? ratedRecords(claimRecords, claimRateOf, specNow?.runCap?.servedBy) : claimRecords;
        const capNote: { costs: number[]; restUsd: number | null; live?: true; lastFigures?: RequestFigures; lastModel?: string; lastEffort?: string } = {
          costs: costRecords.flatMap((record) => {
            if (record.kind !== RUNNER_RECORDS.turn) return [];
            const data = (record.data ?? {}) as { turn?: number; usd?: unknown; cut?: unknown; unsent?: unknown; givenBack?: unknown; estimated?: unknown; stopped?: unknown; rule?: unknown };
            const own = typeof data.usd === "number" && data.usd > 0 && !data.cut && !data.unsent && !data.givenBack && !data.stopped && data.rule !== "owed";
            return own && (data.turn === undefined || !notOwn.has(data.turn)) ? [data.usd as number] : [];
          }),
          restUsd: await restOf(),
        };
        /** A main-model request as the run's cap prices it at admission (RunCap.asked: its model, its input as the cap
         *  prices it), for the wrap-up's note and what the run keeps back to answer. A request the note takes is measured as
         *  its client sent it (NoteRequest), by the input count its admission reads (a provider's or a local count, else its
         *  bytes) and the cache it is expected to read. */
        const pricedOf = (model: string, asked?: Omit<PricedRequest, "model">) => theCap().asked({ ...asked, model });
        /** A main-model request's figures as the run's cap prices them (kernel cap requestFigures), for what it keeps back. */
        const figuresOf = (model: string, asked?: Omit<PricedRequest, "model">): RequestFigures | undefined => {
          const config = specNow?.runCap;
          if (!config?.modelOf(model)) return undefined;
          return requestFigures(pricedOf(model, asked));
        };
        /** What the run keeps back to answer (wrap-up.ts reserveFor), its typical step the run's own priced answers'. */
        const reserveOf = (figures: RequestFigures | undefined): number | undefined => reserveFor(figures, (step0Usd) => typicalCost(capNote.costs, step0Usd));
        // A CLI harness's request of the session's own (no side call, no host's, no unanswered one, no paid step) keeps
        // back that same reserve, priced on itself as the wrap-up's gate prices it once it is admitted
        // (capNote.lastFigures): admitted at an output whose worst case leaves it free, a tool call it makes while it
        // streams is not refused for the reserve (the kernel rule's keepUsd says when it cannot be kept, and why the cap
        // holds either way). A CLI may start a call with its response still open (Codex) or book its cost after its calls
        // (Claude Code); pi starts a tool once its response is complete, so its requests keep none back.
        keepBackOf = (request, asked) => {
          const config = specNow?.runCap;
          if (!config || spec.record !== "loop" || request.key !== spec.session.key || request.host !== undefined || request.side || request.unanswered || request.paid) return undefined;
          return reserveOf(requestFigures(asked));
        };
        let bookingNow: ModelBooking | undefined;
        // The computer's notes, in order, each until a request carrying it is answered: the replaced computer's
        // (spec.computerNote), then where it reaches (spec.computerReachNote), then where the run's files are
        // (spec.computerFilesNote); the last two unless a COMPUTER_NOTE row marked `reach` or `files` says an earlier claim
        // told it. One note per request: the replaced computer's and the reach note go before the wrap-up, so the wrap-up
        // waits a request; the files note goes after a wrap-up that is due, so it never holds one back.
        const toldRows = spec.computerReachNote !== undefined || spec.computerFilesNote !== undefined
          ? (await entriesOf(gate.journal, wrapUpRoot.id, context)).filter((entry) => entry.kind === COMPUTER_NOTE).map((entry) => entry.data as { files?: unknown; reach?: unknown } | undefined)
          : [];
        const filesTold = toldRows.some((data) => data?.files === true);
        const reachTold = toldRows.some((data) => data?.reach === true);
        const computerNotes: ServerNote[] = [
          ...(spec.computerNote !== undefined ? [{ words: spec.computerNote }] : []),
          ...(spec.computerReachNote !== undefined && !reachTold ? [{ words: spec.computerReachNote, reach: true as const }] : []),
          ...(spec.computerFilesNote !== undefined && !filesTold ? [{ words: spec.computerFilesNote, files: true as const }] : []),
        ];
        // The server's note a request carries (the replaced computer's, else the cap's wrap-up; `cap` says the wrap-up's
        // figures), one request at a time: from its take until that request's admission ends, then, admitted carrying it
        // (`turn`), until that request ends. Told once that request is answered (afterRequest); given back for the next
        // request by a refusal, a dropped note, or an end with no answer (an error status, a 429, a lost or cut stream).
        // A request that took it and left before its admission (a note its policy could not place, an error) gives it back
        // as it goes (noteReturned). WRAP_UP_OFFER_MS is only the backstop for a take that
        // never reaches its admission and is never given back: past it, a later request may take the note. An admitted
        // request always ends (the proxy books each one once), so no backstop is needed from there.
        let carried: (ServerNote & { at: number; turn?: number }) | undefined;
        const takeNote = (model: string, asked?: NoteRequest): string | undefined => {
          if (carried && (carried.turn !== undefined || Date.now() - carried.at < WRAP_UP_OFFER_MS)) return undefined;
          const first = reflecting ? undefined : computerNotes[0];
          const note = first !== undefined && !first.files ? first : (wrapUpNote(model, asked) ?? first);
          carried = note ? { ...note, at: Date.now() } : undefined;
          return note?.words;
        };
        /** Told: the note is the run's told at once (no request takes it again), and its row, once, the server's, is
         *  what is returned to write: after the request is booked, so a finished request's hold never waits on the row. */
        const tell = (told: NonNullable<typeof carried>): (() => Promise<void>) | undefined => {
          let kind = CAP_WRAPUP;
          let data: Record<string, unknown>;
          let what: string;
          if (told.freeLimit !== undefined) {
            if (toldFreeLimits.has(told.freeLimit)) return undefined;
            toldFreeLimits.add(told.freeLimit);
            data = { words: rowWords(told.words), freeLimit: told.freeLimit };
            what = "the free-limit wrap-up's row";
          } else if (told.cap === undefined) {
            if (computerNotes[0]?.words === told.words) computerNotes.shift();
            kind = COMPUTER_NOTE;
            data = { words: rowWords(told.words), ...(told.files ? { files: true } : {}), ...(told.reach ? { reach: true } : {}) };
            what = told.files ? "the computer files note's row" : told.reach ? "the computer reach note's row" : "the replaced computer's note row";
          } else {
            const { leftUsd, capUsd, nonePriced } = told.cap;
            if (toldAt(capUsd)) return undefined;
            toldCaps.push(capUsd);
            data = { words: rowWords(told.words), leftUsd, capUsd, ...(nonePriced ? { nonePriced } : {}) };
            what = "the wrap-up's row";
          }
          return async () => {
            try {
              await wrapUpHarness.commit((tx) => tx.appendEntry(wrapUpRoot.id, { kind, data: data as unknown as JsonValue }), context);
              await deps.flush();
            } catch (error) {
              console.warn(`[runner] ${what} was not written (the note was answered): ${said(error)}`);
            }
          };
        };
        /** The wrap-up due for a request about to be sent: the cap's, with what is left and the cap it is told under, else
         *  the free limit's. */
        const wrapUpNote = (model: string, asked?: NoteRequest): ServerNote | undefined => {
          // The end-of-run turn comes after the run's answer: "finish now with your answer" is the job's note, never its.
          if (reflecting) return undefined;
          const config = specNow?.runCap;
          const capModel = config?.modelOf(model);
          // Each as the cap reads it: on a run with rates, every charge at its provider's rate (capSpentUsd, capHeldUsd).
          const sessionSpent = bookingNow?.capSpentUsd();
          const decided = ledger.decisions.capSpentUsd();
          const paidSpent = ledger.paid.capSpentUsd();
          const rest = capNote.restUsd;
          const capUsd = capNow();
          if (!config || !capModel) return undefined;
          // What the run keeps back to answer, priced on this request (wrap-up.ts reserveFor).
          const reserveUsd = reserveOf(figuresOf(model, asked));
          // What is out as the tools' gate counts it (wrap-up.ts inFlightAt, wrapUpTaken): the model session's requests in
          // flight and the decisions' and paid calls' still out, one pool, each at the lesser of its hold and that reserve,
          // plus one reserve for the conversation waiting while any is out, never more than their holds; a step that stays
          // held (hold-only or pending) at its hold. Unknown gives none.
          const pool: number[] = [];
          const into = (holdsUsd: readonly number[]): number => (pool.push(...holdsUsd), 0);
          // A step an absorbed provider charges for is left out (absorbedOpen): its stay off the sum, its flight's hold off
          // the pool, so it neither counts nor brings on a reserve, as the gate reads it.
          const ownHeld = (held: RunTools["heldUsd"], out: ReadonlyMap<string, { usd: number; stays: boolean }>): number => {
            const holds: number[] = [];
            let stayed = held((flying) => (holds.push(...flying), 0));
            for (const step of out.values()) {
              if (step.stays) stayed -= step.usd;
              else if (holds.includes(step.usd)) holds.splice(holds.indexOf(step.usd), 1);
            }
            into(holds);
            return Math.max(0, stayed);
          };
          const stays = bookingNow?.capHeldUsd(into);
          const inFlight = stays == null ? stays : stays + ownHeld(ledger.decisions.capHeldUsd, absorbedOpen.decisions) + ownHeld(ledger.paid.capHeldUsd, absorbedOpen.paid) + inFlightAt(pool, reserveUsd);
          // The free-model limit's wrap-up (free.ts): the same note and offer, one per run and limit, on a request of a free
          // model. The dollar cap's note, when it is due on this request, goes first: one note per request, and it is told
          // once, so the free one waits for the next request (or never comes, the run having answered).
          // It counts down to the nearer limit (freeLimitNearest): the agent's own over its free and local requests together,
          // the run's free limit over its free ones alone (none on a local model, CapModel.local).
          const freeNote = (): ServerNote | undefined => {
            const near = freeLimitNearest(capModel, { ...(config.maxRequests !== undefined ? { own: config.maxRequests } : {}), ...(config.freeRequests !== undefined ? { server: config.freeRequests } : {}) }, { free: freeMade, local: localMade });
            if (near === undefined || toldFreeLimits.has(near.limit)) return undefined;
            const due = freeWrapUpDue(near.limit, near.made);
            return due ? { words: freeWrapUpWords(due.left), freeLimit: near.limit } : undefined;
          };
          if (capUsd === undefined || toldAt(capUsd) || sessionSpent == null || decided === null || paidSpent === null || rest === null || inFlight == null) return freeNote();
          // What a provider the server absorbs charged is left out, as the cap's admission leaves it out (absorbedIn: on a
          // run with rates, at their providers' rates, as `decided` and `paidSpent` are).
          const spentUsd = sessionSpent + Math.max(0, decided - absorbedDecided()) + Math.max(0, paidSpent - absorbedPaid()) + rest;
          // The note counts what is out as the tools' gate does (wrapUpTaken), so it never comes later than the gate's first
          // refusal.
          const heldUsd = inFlight;
          // Counted against how far the cap may reach (capReachOf): a host that may still raise it is not told to finish.
          const ceilingUsd = ceilingNow();
          const reachUsd = capReachOf(capUsd, ceilingUsd)!;
          const due = noteFor(pricedOf(model, asked), { capUsd, ceilingUsd, spentUsd, heldUsd, costs: capNote.costs, told: false });
          // The two wrap-ups read as one story: the note tells the model what is left; once what the run keeps back to
          // answer (wrap-up.ts reserveFor) no longer fits, its tools stop. So the note comes due on that same rule too, if
          // its own has not made it due before: told on the request whose tool call would be refused now, no later than the
          // first refusal. The rule's figure here is the run's spend and holds as they stand at this take, and this request's
          // own reserve. (The gate's reader, wrapUp, reads the records at each call and is async; a reading kept from an
          // admission would count that request's own hold as taken after it answered.)
          const atLine = wrappingUp(reachUsd, spentUsd + heldUsd, reserveUsd);
          const leftUsd = reachUsd - spentUsd - heldUsd;
          // Before anything is priced the note tells the budget, not a finish (wrapUpWords nonePriced, the rule's words as
          // its own): its row says so, and the run's wind-down (run-view.ts windDownOf) never counts it.
          const nonePriced = capNote.costs.length === 0;
          const note = due ?? (atLine ? { words: wrapUpWords(leftUsd, nonePriced), leftUsd } : undefined);
          return note ? { words: note.words, cap: { leftUsd: note.leftUsd, capUsd, ...(nonePriced ? { nonePriced: true as const } : {}) } } : freeNote();
        };
        // The rule before a side effect for every paid model request, on the path every adapter's requests take: the
        // booking writes the request's record, then awaits request_start before the request leaves, so the flush here
        // makes that record and everything before it durable first (each send, a retry's included).
        const startMarks = new Map<number, Promise<unknown>>();
        const booking = await modelPortFor(writer, {
          key: spec.session.key,
          label: spec.session.label,
          beforeRequest,
          note: takeNote,
          // On a run with rates, the booking keeps the cap's reading of its spend and holds beside its own (capSpentUsd):
          // the wrap-up's note counts it, as the cap does.
          ...(spec.runCap?.rateOf ? { rateOf: spec.runCap.rateOf, ...(spec.runCap.servedBy ? { servedBy: spec.runCap.servedBy } : {}) } : {}),
          // Every request the session's proxy forwards, cut of every secret the runner holds before it leaves.
          cutRequest: requestCut(deps.redact),
          // A request that took it and left before its admission gives it back: the next request may take it at once.
          noteReturned: (note) => {
            if (carried?.turn === undefined && carried?.words === note) carried = undefined;
          },
          onEvent: async (event) => {
            // The run's own priced answers, the typical cost the wrap-up is worked out by (a request the host sent beside
            // the harness's own is not one of them).
            // (A price from the host's table, `estimated`, is a cost; what bookCut tells of an earlier claim's requests, owed
            // at their hold or cut, comes before `capNote.live` and is never one.)
            if (capNote.live && event.type === "request_end" && event.host === undefined && !notOwn.has(event.turn) && typeof event.usage.usd === "number" && event.usage.usd > 0 && !event.usage.cut && !event.usage.givenBack) capNote.costs.push(event.usage.usd * (bookingNow?.capRate(event.turn) ?? 1));
            // A request that billed more input than the bound its hold was priced on (the booking's holdShort): one warn
            // line, ids and figures only (print.ts warnHoldShort). Its booking, the hold and the cap are as they were.
            warnHoldShort(claim.runId, spec.adapter.id, event);
            // A model request booked with no usage reported: one warn line (print.ts warnNoUsage), to count how often
            // providers drop usage, by model and harness.
            warnNoUsage(claim.runId, spec.adapter.id, event);
            // The session's first answer the model gave to one of its own requests (ownTurns, as the counted port admits them,
            // below), never the provider's error inside one (the client drops it and asks again; the answer note's rule):
            // measured from its first request.
            if (event.type === "request_end" && ownTurns.delete(event.turn) && firstRequestAt !== undefined && event.ended?.end === "answered" && event.ended.label !== "error") markOnce("loop.model.response", firstRequestAt);
            if (event.type === "request_start") {
              // A new request means the model's last message is over: what it said so far is on the record before the request,
              // so an answer shows while the turn goes on (a CLI that answers, then makes another request).
              await cliRecord?.flushSaid().catch(() => undefined);
              if (stoppedAdmission()) return;
              // A pi run's answers are its own entries, so a request that leaves is marked on the root before it does: one
              // with no answer by the time the run settles (a stop or cancel cut it mid-answer) was cut, and a cut request's
              // cost is unknown, never the $0 an unmarked one reads (timeline REQUEST_STARTED). The other harnesses' requests
              // are read from the booking (spec.record "loop"), and a host's own side request (event.host: a learned node's, a
              // web search's) is marked and costed by its own path, never as one of the run's answers.
              if (spec.record !== "loop" && event.host === undefined && event.label === spec.session.label && harness && gate && !gate.sealed) {
                const on = harness;
                const conversation = root ?? (await on.root(context));
                if (stoppedAdmission()) return;
                const starting = on.commit((tx) => tx.appendEntry(conversation.id, { kind: REQUEST_STARTED, data: {} as unknown as JsonValue }), context);
                startMarks.set(event.turn, starting);
                await starting;
              }
              await deps.flush();
            }
            const starting = event.type === "request_end" ? startMarks.get(event.turn) : undefined;
            if (event.type === "request_end") startMarks.delete(event.turn);
            // Its end, when the request did not answer at a price: the stream ended with no answer or none priced (a stop cut
            // it), which reads cut and unknown once the run's answer entries are counted; or it never left (a stop landed as it was marked), which withdraws the mark (`unsent`), at no cost.
            if (event.type === "request_end" && event.ended && (event.ended.end !== "answered" || event.ended.usd === null) && spec.record !== "loop" && event.host === undefined && event.label === spec.session.label && harness && gate && !gate.sealed) {
              const on = harness;
              const unsent = event.ended.end === "nothing" && event.ended.label === "never_left";
              if (unsent && !(await starting?.then(() => true, () => false))) return;
              const conversation = root ?? (await on.root(context));
              // One on a free model (`free`: booked a known $0) is no cost unknown: its mark says so, and the usage row counts
              // it at $0, never cut.
              // One cut with no answer and booked at its hold (bookCut's CUT_AT_HOLD) is that figure, the most it can have
              // cost: its mark says so, and the usage row counts it there, never as a cost no one knows.
              // So is one our side stopped part way: at its hold, so marked; booked at what streamed, that figure (`usd`), its
              // cost, known.
              const atMost = typeof event.usage.atMostUsd === "number" && Number.isFinite(event.usage.atMostUsd) ? { atMostUsd: event.usage.atMostUsd } : {};
              const stopped = typeof event.usage.stoppedBookedUsd === "number" && Number.isFinite(event.usage.stoppedBookedUsd) ? { usd: event.usage.stoppedBookedUsd } : {};
              const data = unsent ? { unsent: true } : event.usage.free ? { free: true } : { ...stopped, ...atMost };
              // Not written when the journal sealed under it (the run's end landed first): a settled run reads its unanswered
              // mark cut all the same.
              await on.commit((tx) => tx.appendEntry(conversation.id, { kind: REQUEST_ENDED, data: data as unknown as JsonValue }), context).catch(() => undefined);
            }
          },
          stopped: stoppedAdmission,
          deferRequestReady: true,
        });
        bookingNow = booking;
        modelPass.booking = booking;
        // A paid request an earlier claim admitted and never saw answered (its runner lost while the request was out): the
        // provider may have billed it, so it is booked once, as cut, at its hold and bound, and told as any answered request
        // is, before this claim sends anything (the harness runner's bookCut, main's cut booking).
        await booking.bookCut();
        // This claim's own answers count toward the typical cost from here (bookCut's owed and cut bookings came before).
        capNote.live = true;
        // A paid tool call an earlier claim admitted and never saw settled is booked the same way, cut, at its hold, its
        // charge unknown: it may have run and been charged before the claim was lost. Its session opens only for a paid call
        // of this claim, and a replay the gate refuses makes none, so it is opened here for the cut alone, never read as free.
        const toolsAtOpen = sessionSpendOf(await sessions.read(TOOL_SESSION));
        if (spec.runCap && toolsAtOpen.turns.some((turn) => !toolsAtOpen.answered.has(turn))) await paidOf();
        // A decision an earlier claim admitted and never saw answered is booked the same way, cut at its hold, before the
        // wrap-up reads it: its session too opens only for a decision of this claim, and a learned workflow the lost claim
        // was in may hand the run back to the model with none, which would leave it read as a request still in flight.
        const decisionsAtOpen = sessionSpendOf(await sessions.read(DECISION_SESSION));
        if (spec.runCap && decisionsAtOpen.turns.some((turn) => !decisionsAtOpen.answered.has(turn))) await decisionsOf();
        // The cap's wrap-up (wrap-up.ts wrappingUp): what every session of the run has taken (wrapUpTaken), read from the
        // run's records at each call: its spend, each request in flight in any of its sessions at the lesser of its hold and
        // the reserve, a step that stays held at its hold (a hold-only step still open, a browser session's reserve, is no
        // spend in its records, but the cap holds it; a pending paid step). One a lost claim left open was given back or
        // booked cut at this claim's open (bookCut, the paid and decision cuts above). Its answer is the words a call reads once the run wraps up (wrap-up.ts wrapUpText), with the cap it was
        // judged under (read once, before the spend reads it awaits: a raise landing meanwhile is the next call's),
        // undefined while it does not.
        const wrapUpAt = async (): Promise<{ words: string; capUsd: number } | undefined> => {
          // A run whose spec gives no cap (no runCap) has none to wrap up at, as overCap reads it.
          if (!spec.runCap) return undefined;
          const capUsd = capNow();
          if (capUsd === undefined) return undefined;
          // What the run keeps back to answer, priced on the main model's last request admitted on this claim (its next one
          // is priced at least as high): none yet, no wrap-up, as no tool call comes before a request.
          const reserveUsd = reserveOf(capNote.lastFigures);
          // What was spent beside the run on its behalf counts as taken, as its sessions' spend does. On a run with rates,
          // each at its provider's rate (capSessions), as the cap counts them.
          const beside = await capSessions.beside();
          const reads: WrapUpRead[] = [];
          // A step a provider the server absorbs charged is left out, spent or in flight, as the cap's admission leaves it.
          const absorbed = absorbedProviders(process.env);
          for (const key of await capSessions.keys()) reads.push({ read: sessionSpendOf(withoutAbsorbed(await capSessions.read(key), absorbed)) });
          // Against how far the cap may reach (capReachOf): a host that may still raise it keeps the run's tools going.
          const reachUsd = capReachOf(capUsd, ceilingNow())!;
          if (!wrappingUp(reachUsd, wrapUpTaken(reads, beside, reserveUsd), reserveUsd)) return undefined;
          // A cap below what the model needs for one more step and an answer is named in the words, by the same rule.
          return { words: wrapUpText(reachUsd, capNote.lastModel, stepAndAnswerFor(capNote.lastFigures, (step0Usd) => typicalCost(capNote.costs, step0Usd)), capNote.lastEffort), capUsd };
        };
        /** The wrap-up's words alone (wrapUpAt). */
        const wrapUp = async (): Promise<string | undefined> => (await wrapUpAt())?.words;
        // The wrap-up's refusal of a call (the gate's, wrapUp's words): kept on the run's root as a CAP_REFUSED entry, its
        // call and the cap it was refused under, so the run's view says it wound down for its cap (store-view.ts
        // windDownOf: `stopped_for`, `budget_refused_calls`). A call refused again (a replay) is the same call: the reader
        // counts each call once. Not written once the journal is sealed; a write that fails is warned and the call is
        // refused all the same. The cap kept is the one the refusal was judged under (wrapUpAt's), never one read after it.
        const wrapUpRefusal = async (callId: string): Promise<string | undefined> => {
          const refusal = await wrapUpAt();
          if (refusal === undefined) return undefined;
          const { words, capUsd } = refusal;
          if (gate?.sealed) return words;
          try {
            await wrapUpHarness.commit((tx) => tx.appendEntry(wrapUpRoot.id, { kind: CAP_REFUSED, data: { callId, capUsd } as unknown as JsonValue }), context);
            await deps.flush();
          } catch (error) {
            console.warn(`[runner] the wrap-up's refusal of a call was not kept (the call is refused): ${said(error)}`);
          }
          return words;
        };
        // A paid call of the agent's own its cap had no room for, on a run no raise will come to (paid-calls.ts
        // Ledger.refused): the run went on without it. Kept on the run's root as a PAID_CALL_REFUSED entry, its call, who
        // charges for it and what its allowance lacked, for the run's view (run-view.ts paidCallsRefusedOf:
        // `paid_calls_refused`). No wind-down for the cap: windDownOf never reads it. Not written once the journal is
        // sealed; a write that fails throws to the call's ledger, which warns, and the call is refused all the same.
        const paidCallRefused = async (refusal: PaidCallRefused): Promise<void> => {
          if (gate?.sealed) return;
          await wrapUpHarness.commit((tx) => tx.appendEntry(wrapUpRoot.id, { kind: PAID_CALL_REFUSED, data: { call: refusal.call, provider: refusal.provider, allowance: refusal.allowance } as unknown as JsonValue }), context);
          await deps.flush();
        };
        refusedFor = paidCallRefused;
        const gateOf = preIntentGate(spec, hooks, wrapUpRefusal);
        // A CLI's run: the loop keeps its visible record (record: "loop"), every call a crash or a fault left open ended.
        const record = spec.record === "loop" ? await openCliRecord(harness, gate.journal, context, now, spec.cwd, false, spec.facts !== undefined && spec.facts.rerunsStarted !== false) : undefined;
        cliRecord = record;
        // Each tool the session runs on the host, the host's own and any its adapter adds (SessionIO.hostTool: a CLI's
        // read_skill_file), the same way: a CLI's call on its record, so the run's Timeline shows it and its result.
        /** A tool call's computer calls (computer-calls.ts), kept on the run's root beside the call, by its id. */
        const keepCalls = async (call: string, calls: readonly ComputerCallRecord[], dropped: number): Promise<void> => {
          const [journalOf, rootOf] = [harness, root];
          if (!journalOf || !rootOf || gate?.sealed) return;
          const at = stepNow();
          await journalOf.commit((tx) => tx.appendEntry(rootOf.id, { kind: COMPUTER_CALLS, data: { call, calls, ...(dropped > 0 ? { dropped } : {}) } as unknown as JsonValue }), context);
          if (call === gateCall) markOnce("loop.tool.calls", at);
        };
        const hosted = (tool: HostTool): HostTool => ({
          ...tool,
          // The rule before a side effect, on the host-tool path every adapter's calls take: after the call's intent, a
          // flush unless the tool is replay-safe, the call, then the beforeResult point. A throw there is the kernel's own
          // fault: the journal is sealed before the harness's result commit, so the Session fails with the call before
          // its result, and the loop restarts it. A CLI's call reaches here only once the gate allowed it (its tool
          // bridge asks first; one refused is on the record from the gate, bridgeGate), so its record's start is written
          // here, before the flush and the call, and its end after.
          call: async (args, toolContext) => {
            // The claim's first gated call: from its gate's allow to here (pi's execute checkpoint commit among it).
            const marking = toolContext.callId === gateCall;
            if (marking && gateAllowedAt !== undefined) markOnce("loop.tool.checkpoint", gateAllowedAt);
            // A tool that only nests calls (tools_call, codemode) has its row on a CLI's record as pi's does, its start marked
            // `nests`; each call it makes is on the record after it as its own tool's (its id `<callId>/<key>`). It runs again
            // whole after a crash, its recorded calls answered from their records, so its own end never answers it.
            const record = cliRecord;
            // A call its CLI issues again under an id the record already ended (after the CLI's own resume) is answered
            // from that end, never run again.
            const ended = tool.nests ? undefined : record?.endOf(toolContext.callId);
            if (ended) return endedAnswer(tool.name, ended);
            // A run a paid call stopped for good (paid-calls.ts stopRun) runs no tool after it, a script's own calls
            // included: each is refused in the stop's words, never run.
            if (pendingPause?.forGood) return { text: pendingPause.refuse, isError: true };
            // A call run again after an earlier attempt (the harness's rerun of a replay-safe call after a crash: its
            // attempt above 0) never passed the gate before its intent this time: the gate is asked again here, so a deny
            // set since the first attempt refuses the rerun, in words saying the earlier attempt may have taken effect.
            if ((toolContext.attempt ?? 0) > 0 && spec.gate) {
              // By the name the gate before the intent asks it by: an MCP tool by its catalog name.
              const name = mcp?.catalogOf(tool.name) ?? tool.name;
              const asked = spec.gate.askedAs?.(name) ?? name;
              // With the person's approval as answerOf below reads it (approvedOf), as the gate before the intent is asked: an
              // approved rerun is one that runs now, so a tool quota's check puts it to the host before it runs.
              const given = await spec.gate({ callId: toolContext.callId, tool: name as never, args: (args ?? {}) as Record<string, unknown> }, { replayed: true, approved: approvedOf });
              if (given === "deny") return { text: setToDenyText(asked, undefined, "server", "unknown"), isError: true };
              if (typeof given === "object" && "deny" in given) return { text: given.deny, isError: true };
              // An ask with its card's own fields is an ask, its card as the gate shows it.
              const shown = typeof given === "object" ? given.ask : undefined;
              const because = typeof given === "object" ? given.because : undefined;
              const now = shown ? "ask" : (given as "allow" | "ask");
              // Set to ask since (or asked, and answered before the crash): asked as any call is, as main's gate parked a
              // replayed call as a request of its own. Its answer stands; else the run parks on it, the call held unrun until
              // the claim lets it go; a deny says the earlier attempt may have taken effect. Asked and not answered yet, with
              // the setting at allow now: the setting answers the ask (allowedBySetting).
              const bySetting = now === "allow" && (await askStands(toolContext.callId));
              if (now === "ask" || bySetting) {
                const call = { callId: toolContext.callId, tool: name, args: cardOf(name, shown, (args ?? {}) as Record<string, unknown>), ...(because !== undefined ? { because } : {}) };
                const price = mcp?.priceOf(name) ?? null;
                const answer = bySetting ? await allowedBySetting(call, price, asked) : await answerOf(call, price, asked);
                if (answer === "park") return await heldUntilAborted(toolContext.signal);
                if (!answer.approved) return { text: refusedText(asked, answer.note?.trim() ? answer.note : undefined, "unknown"), isError: true };
              }
              // pi let this call start before it was asked here: a stop while the gate or a person was asked wins over the
              // permission that came after it, and the call is never started.
              if (stopAbort.signal.aborted || toolContext.signal?.aborted) return { text: STOPPED_WHILE_WAITING, isError: true };
            }
            // Another call after a turn-ending one: the turn goes on (TurnCut).
            if (record) askCut.disarm();
            if (record) await record.start(toolContext.callId, tool.name, args ?? {}, tool.replay === "safe", tool.nests);
            try {
              const answer = await sideEffect({
                replaySafe: tool.replay === "safe",
                flush: marking
                  ? async () => {
                      const at = stepNow();
                      await deps.flush();
                      markOnce("loop.tool.flush", at);
                    }
                  : () => deps.flush(),
                // Its paid requests booked under this call, on the run's one ledger (paid-calls.ts bookedIn, Ledger.paid); one
                // refused for room pauses the run (Ledger.pause, the run's pause), as main's paidCall does, or on a run no raise
                // will come to answers the call (Ledger.raises, the cap's `raises`).
                // The computer protocol calls it makes, kept beside it on the run's root (COMPUTER_CALLS) for its result
                // row's computer_calls, before its result is written.
                route: () => bookedIn({ call: toolContext.callId, paid: paidUnder, pause: ledger.pause, ...(spec.cap?.raises ? { raises: spec.cap.raises, refused: paidCallRefused } : {}) }, () => recordingCalls(
                  () => projectCall(() => tool.call(args, { ...toolContext, signal: toolContext.signal ? AbortSignal.any([toolContext.signal, stopAbort.signal]) : stopAbort.signal }), !!spec.projectCheckpoint),
                  (calls, dropped) => keepCalls(toolContext.callId, calls, dropped),
                )),
                beforeResult: async (answer) => {
                  const call: ToolCall = { callId: toolContext.callId, tool: tool.name as never, args: (args ?? {}) as Record<string, unknown> };
                  try {
                    const at = stepNow();
                    await hooks.beforeResult(call, answer.text);
                    if (marking) markOnce("loop.tool.before_result", at);
                  } catch (error) {
                    fault = new KernelFault(call, error);
                    gate!.seal(fault);
                    throw fault;
                  }
                },
              });
              // A call a stop cut answers whatever its tool said of the abort: it ends interrupted, never as its outcome.
              // A nesting tool that ended at a refused nested call (a script stopped there) ends refused, as that call did.
              if (record) await record.end(toolContext.callId, stopAbort.signal.aborted ? "interrupted" : answer.refused && answer.isError ? "refused" : answer.isError ? "failed" : "done", answer.text);
              // A CLI's question to the person (a turn-ending tool's call, answered): its turn is cut at its next request,
              // as pi's ends here (TurnCut). Any other call's end after it lets the turn go on.
              if (record && endsTurn(tool.name) && !answer.isError && !stopAbort.signal.aborted) askCut.arm(toolContext.callId);
              else if (record) askCut.disarm();
              if (marking && !marked.has("loop.tool.result")) resultAt = stepNow();
              return answer;
            } catch (error) {
              // A call its stop or its signal cut off ends interrupted; a fault leaves its end to the next open (the
              // journal is sealed now), which ends it interrupted.
              if (record && !(error instanceof KernelFault) && !gate!.sealed) await record.end(toolContext.callId, "interrupted").catch(() => undefined);
              throw error;
            }
          },
        });
        const { facts } = spec;
        // tools_search, tools_call and codemode over the session's tools (meta-tools.ts), on every harness (codemode on
        // each session but one whose harness runs its scripts in a code mode of its own): what they call is called nested,
        // each call asked about and recorded as its own tool's. A search finds a tool whose setting is not deny; an MCP
        // tool's setting is its catalog name's.
        const settingOf = spec.gate?.permission;
        // A meta tool whose setting is deny is not offered at all, rather than offered and refused.
        const allowed = async (name: string) => !settingOf || (await settingOf(name).catch(() => "deny" as const)) !== "deny";
        // A harness with a code mode of its own (its facts' ownCodemode) runs this session's scripts there unless its
        // adapter says it does not for this session (Codex: on a model its catalog runs no code mode for, which then has
        // no way to run code but the host's codemode). The same engine, gate and journal as every other harness's.
        const ownScripts = facts?.ownCodemode === true && (spec.adapter.ownCodemode?.(spec.session) ?? true);
        const hostCodemode = !ownScripts && (await allowed(CODEMODE));
        // A tool the spec binds for a script's nested calls alone (deferred: a desktop's computer_op, and its step tools
        // under its surface "code") is listed wherever the host offers no codemode to call it: on a session whose harness
        // runs scripts in its own code mode, which reaches only the tools it is handed (Codex's exec), and on a run whose
        // codemode is set to deny, so the computer is never out of the model's reach.
        const listedFor = ({ deferred: _, ...tool }: HostTool): HostTool => tool;
        const own: HostTool[] = [...spec.session.tools, ...(mcp?.tools ?? [])].map((tool) => (!hostCodemode && tool.deferred ? listedFor(tool) : tool)).map(hosted);
        // The harness's own tools beside them (pi's subagent, its browser's): found and called by name as the host's are,
        // run by the harness as its own nested calls. Never called here: a nested call reaches them through the harness.
        const native: HostTool[] = (spec.adapter.ownTools ?? []).filter((one) => !own.some((tool) => tool.name === one.name)).map((one) => ({
          name: one.name,
          description: one.description,
          inputSchema: one.inputSchema,
          replay: "never",
          call: async () => ({ text: `${one.name} is run by the harness itself, as a nested call of tools_call or a script.`, isError: true }),
        }));
        // One discovery system (tool-deferral.ts): a run whose catalog tools pass DEFER_CATALOG_OVER does not list them; the
        // model finds them with tools_search and runs them with tools_call (still the tool's own call at the gate). Claude
        // Code defers them itself (its ToolSearch, on under the same test), so it is offered neither. Under the threshold
        // every tool is listed and there is no search or call. codemode is offered as it always was.
        // Deferred only when the model can both find and run what it hid: with either helper denied every tool stays listed,
        // so denying a helper never takes an otherwise allowed tool out of reach.
        // The one verdict for every harness: one with a tool search of its own (Claude Code's) follows it too, handed it as
        // `deferCatalog` below, and so lists every tool when either helper is set to deny.
        const deferred = defersCatalog(own.map((one) => one.name)) && (await allowed(TOOLS_SEARCH)) && (await allowed(TOOLS_CALL));
        const offered = deferred && !facts?.ownToolSearch;
        const metas = metaTools({
          tools: () => [...own, ...native],
          granted: async (name) => !settingOf || (await settingOf(mcp?.catalogOf(name) ?? name).catch(() => "deny" as const)) !== "deny",
          codemode: hostCodemode,
          discovery: { search: offered, call: offered },
          ...(facts?.hostName ? { hostName: facts.hostName } : {}),
          ...(spec.scriptComputer ? { computer: spec.scriptComputer } : {}),
        });
        const tools: HostTool[] = [...own.map((one): HostTool => (offered && isCatalogWire(one.name) ? { ...one, deferred: true } : one)), ...metas.map(hosted)];
        // The session's model port, counting what it admitted and has not booked yet (a stop's booking comes once the
        // session's proxy sees its upstream end, which can be after pi went idle).
        const port = booking.models;
        bookingPass = modelPass;
        // The conversation each request of this claim was asked in, by its turn, where its client named one.
        const askedIn = new Map<number, string>();
        // Each admitted model request's chat span, by its turn, until its afterRequest ends it (a paid tool's step is none).
        const chats = new Map<number, ReturnType<RunTrace["request"]>>();
        const counted: typeof port = {
          // A run with no cap holds nothing, so its model proxy measures none of its requests (ModelProxyHooks.measures).
          measures: () => capNow() !== undefined,
          beforeRequest: async (request) => {
            requireAdmission();
            // The CLI's next request of its main model after its question to the person: never admitted, it asks for the
            // turn's cut (TurnCut). Its side calls and the host's own requests go on.
            if (askCut.armed && !(request as { side?: boolean }).side && (request as { host?: string }).host === undefined) return askCut.hold();
            modelPass.admissionsPending += 1;
            let taken: typeof carried;
            let ticket: Awaited<ReturnType<typeof port.beforeRequest>> = undefined;
            let issued = false;
            try {
              // A command row since the MCP credentials were made fresh: made fresh again before this request.
              if (mcpStale && mcp) {
                mcpStale = false;
                await mcp.fresh();
                requireAdmission();
              }
              // The request holds its note until it ends. A refusal or a dropped note gives it back.
              taken = (request as { noted?: boolean }).noted === true && carried?.turn === undefined ? carried : undefined;
              ticket = await port.beforeRequest(request);
              if (modelPass.parkClosed) throw modelPass.parkClosed;
              // Park waits for an issued ticket, including one still reading the wrap-up's spend.
              modelPass.unbooked += 1;
              issued = true;
              if (taken && carried === taken) {
                if (ticket && !(ticket as { noteDropped?: true }).noteDropped) taken.turn = ticket.turn;
                else carried = undefined;
              }
              // Refresh the wrap-up's reading outside serialized admission, before the last check and registration.
              if (!request.side && request.host === undefined) {
                const figures = figuresOf(request.model, request);
                if (figures) Object.assign(capNote, { lastFigures: figures, lastModel: request.model, lastEffort: request.effort });
              }
              try {
                capNote.restUsd = await restOf();
              } catch (error) {
                capNote.restUsd = null;
                console.warn(`[runner] the run's other sessions' spend was not read; no wrap-up until it is: ${said(error)}`);
              }
              requireAdmission();
              // Register after the last check. The synchronous work below can still throw before a ticket is returned.
              // Its chat span names the model asked only when the run knows it (a route's model, or one its price table names by
              // that same id: a CLI's table prices every id as the session's model, so a priced id alone proves nothing, and a
              // body's model is the client's words), else its route's model; whichever, cut (genai.ts requestModel).
              if (ticket && trace && request.paid === undefined) {
                const model = requestModel(request.model, request.route, { ...(specNow?.trace ? { trace: specNow.trace } : {}), priced: (asked) => specNow?.runCap.modelOf(asked)?.id, redact: deps.redact });
                chats.set(ticket.turn, trace.request(model, request.route));
              }
              // The conversation that asked, as its client named it (pi's, one of several asking at once): whose answer reads
              // this request's booking (bookedCost).
              const conversation = (request as { conversation?: string }).conversation;
              if (ticket && conversation !== undefined) askedIn.set(ticket.turn, conversation);
              // The harness's own side call (a title request on its smaller model): never a typical cost of its main requests.
              if (ticket && (request as { side?: boolean }).side) notOwn.add(ticket.turn);
              // The session's own requests, read off the request as it is admitted, where a side call or the host's is known
              // (never off the booking's start event, which comes before notOwn has a side one); its first is a point, as its
              // booking lets it leave.
              if (ticket && !request.side && request.host === undefined && request.paid === undefined && !request.unanswered) {
                ownTurns.add(ticket.turn);
                if (firstRequestAt === undefined) {
                  firstRequestAt = stepNow();
                  markOnce("loop.model.request", firstRequestAt);
                  // Its runner's claim reserve lets go of the run now (memory-pressure.ts claimReserve).
                  try {
                    deps.modelAsked?.();
                  } catch {
                    // A runner that could not be told reserves until its minute is out.
                  }
                }
                if (resultAt !== undefined) {
                  markOnce("loop.tool.result", resultAt);
                  resultAt = undefined;
                }
              }
              if (ticket) {
                booking.requestReady(ticket.turn);
                modelPass.openTurns.add(ticket.turn);
              }
              return ticket;
            } catch (error) {
              if (taken && carried === taken) carried = undefined;
              if (ticket) await booking.withdrawRequest(ticket.turn).catch(() => undefined);
              if (issued) finishedBooking(modelPass);
              throw error;
            } finally {
              modelPass.admissionsPending -= 1;
              if (modelPass.admissionsPending === 0) modelPass.admissionsDrained?.();
            }
          },
          afterRequest: async (usage, ticket, ended) => {
            // The note this request carried: told once the model answered it, else given back. Settled before anything here
            // waits: the proxy calls this as its client has the end, so a client's retry finds the note told or on offer.
            const held = carried?.turn !== undefined && carried.turn === ticket?.turn ? carried : undefined;
            if (held) carried = undefined;
            const chat = ticket ? chats.get(ticket.turn) : undefined;
            if (chat) {
              chats.delete(ticket!.turn);
              chat(usage, ended);
            }
            // An answer the model gave, not the provider's error inside one (a stream ended in an error event, a translated
            // route's failure in words included: the client drops it and asks again).
            const row = held && ended?.end === "answered" && ended.label !== "error" ? tell(held) : undefined;
            // One the run's end booked cut already (cutAtEnd) is booked once: its own booking is never written beside that one.
            const cutByEnd = ticket !== undefined && modelPass.endCutTurns.has(ticket.turn);
            if (ticket) modelPass.openTurns.delete(ticket.turn);
            // Its booking has begun: waited for past CLOSE_MS, as long as its write takes (bookingsSettled).
            modelPass.bookingsWriting += 1;
            try {
              if (!cutByEnd) {
                await hooks.beforeBooking?.();
                await port.afterRequest(usage, ticket, ended);
                if (ticket) modelPass.returnedTurns.delete(ticket.turn);
              }
            } catch (error) {
              // Its own booking did not land. Give the turn back to the end's cut; the cut that raced this write may have
              // read while it was absent, so cutAtEnd checks returned turns again after every writer settles.
              if (ticket && !modelPass.endCutTurns.has(ticket.turn)) {
                modelPass.openTurns.add(ticket.turn);
                modelPass.returnedTurns.add(ticket.turn);
              }
              throw error;
            } finally {
              modelPass.bookingsWriting = Math.max(0, modelPass.bookingsWriting - 1);
              if (row) await row();
              if (modelPass.bookingsWriting === 0) for (const wake of modelPass.writtenAll.splice(0)) wake();
              finishedBooking(modelPass);
            }
          },
          ...(port.responded ? { responded: port.responded.bind(port) } : {}),
          // The session's first streamed output (a step mark, measured from its first request), never a side call's.
          began: (ticket) => {
            if (firstRequestAt === undefined || !ticket || !ownTurns.has(ticket.turn)) return;
            markOnce("loop.model.first_token", firstRequestAt);
          },
          ...(port.note ? { note: port.note.bind(port) } : {}),
          ...(port.noteReturned ? { noteReturned: port.noteReturned.bind(port) } : {}),
          ...(port.cutRequest ? { cutRequest: port.cutRequest.bind(port) } : {}),
        };
        // What the request that just answered cost, once the session's requests are booked (bookingOfAnswer): its own
        // booking's figure, null when unknown; a side request's is given and never read. A refused request's record is its $0.
        // Its own is its conversation's (`conversation`, as the answer's harness names it and as its requests named it:
        // askedIn): with several conversations asking at once (pi's subagents), each answer reads the bookings of its
        // own conversation's requests, never one a conversation beside it is still to read. An answer that names no
        // conversation reads those of the requests that named none.
        // The bookings already given to an answer: every one the session holds when it opens (an earlier claim's), then each
        // this claim gives.
        const given = new Set(turnsOf(await writer.read().catch(() => [] as SessionRecord[])));
        const bookedCost = async (conversation?: string): Promise<number | null | undefined> => {
          await bookingsSettled(modelPass);
          const booking = bookingOfAnswer(await writer.read().catch(() => [] as SessionRecord[]), given, (turn) => askedIn.get(turn) === conversation);
          for (const turn of booking.turns) {
            given.add(turn);
            askedIn.delete(turn);
          }
          return booking.usd;
        };
        // The run's end, for each request of this claim still out once it can wait no longer (cutAtEnd): booked cut, at
        // its hold, the most it can have cost (the kernel's CUT_AT_HOLD, as a lost claim's request is booked), and marked
        // as the end's (END_CUT_FIELD), before the end reads the run's cost. The provider may well have billed it (a pi
        // compaction cut at the end had its answer's headers), so it is never left open, read unpriced with no word of
        // why, and never $0. One with no hold (a run with no cap, or a model listed at $0, which may still bill: a stop's
        // own booking reads it unknown too) is booked cut at no known cost, said the same way; one billed to a plan at the
        // plan's $0, as bookCut books it. Its own
        // booking, should its answer come after all, is never written (endCutTurns). A pi run's request marked on the
        // root as it left gets its end mark there too, as the booking's request_end would write it.
        const sessionWriter = writer;
        const runId = claim.runId;
        const piMarks = spec.record !== "loop";
        modelPass.cutOpen = async (on, conversation): Promise<number> => {
          const turns = [...modelPass.openTurns].filter((turn) => !modelPass.endCutTurns.has(turn));
          if (turns.length === 0) return 0;
          const records = await sessionWriter.read();
          const requests = new Map<number, Record<string, unknown>>();
          const answered = new Set<number>();
          for (const record of records) {
            const data = (record.data ?? {}) as Record<string, unknown>;
            if (typeof data.turn !== "number") continue;
            if (record.kind === RUNNER_RECORDS.request) requests.set(data.turn, data);
            if (record.kind === RUNNER_RECORDS.turn) answered.add(data.turn);
          }
          await spec.endCutRead?.();
          // Checked again after the read, and claimed with no await between the check and the claim: a request that
          // answered during the read has left openTurns (its own booking begun), and one still in it finds endCutTurns
          // when it answers, so its booking is never written beside this one.
          const cut = modelPass.cutLate ? [] : turns.filter((turn) => modelPass.openTurns.has(turn) && !modelPass.endCutTurns.has(turn) && !answered.has(turn));
          if (cut.length === 0) return 0;
          for (const turn of cut) modelPass.endCutTurns.add(turn);
          const holdOf = (data: Record<string, unknown> | undefined): number | undefined => {
            const hold = data?.heldUsd;
            return typeof hold === "number" && Number.isFinite(hold) && hold > 0 && data?.paid !== true ? hold : undefined;
          };
          const booked = cut.map((turn) => {
            const data = requests.get(turn);
            const own = { turn, cut: true, [END_CUT_FIELD]: true };
            const host = data?.host;
            if (billedToPlan(data)) return { host, mark: {}, data: { ...own, usd: null, bookedUsd: 0, rule: CUT_AT_HOLD, billing: "plan" } };
            const hold = holdOf(data);
            return hold === undefined ? { host, mark: {}, data: { ...own, usd: null } } : { host, hold, mark: { atMostUsd: hold }, data: { ...own, usd: null, bookedUsd: hold, rule: CUT_AT_HOLD, atMost: true } };
          });
          try {
            await sessionWriter.append(booked.map((one) => ({ kind: RUNNER_RECORDS.turn, data: one.data as unknown as SessionRecord["data"] })));
            for (const turn of cut) modelPass.returnedTurns.delete(turn);
          } catch (error) {
            // Not booked: an answer that still comes books itself.
            for (const turn of cut) modelPass.endCutTurns.delete(turn);
            throw error;
          }
          const unheld = booked.filter((one) => !("bookedUsd" in one.data)).length;
          console.warn(`[runner] ${runId}: ${cut.length} model request(s) still out at the run's end, booked cut${unheld ? `, ${unheld} with no hold at no known cost` : " at their hold"}`);
          if (piMarks && !passGate.sealed && !modelPass.cutLate) {
            const marks = booked.filter((one) => one.host === undefined).map((one) => one.mark);
            if (marks.length) await on.commit(async (tx) => {
              for (const data of marks) await tx.appendEntry(conversation.id, { kind: REQUEST_ENDED, data: data as unknown as JsonValue });
            }, context).catch(() => undefined);
          }
          return cut.length;
        };
        // The gate a CLI's tool bridge asks before anything of a call: a call it refuses never reaches its host tool, so its
        // start and its end, refused in the gate's words, go on the record here, as pi writes a refused call and its error
        // result (a deny set, no one to approve, or a person's deny of its ask on the claim that resumes it). A call it asks
        // about goes on the record first, its start marked parked (once per call id): the bridge hands the CLI nothing while it
        // waits, so no waiting result shows, as on pi. Its row shows while it waits, before its approval; the claim that runs
        // it once allowed writes its sent mark on that one start (start()), and a stop withdraws it never sent
        // (unsentParked). A start refused because another call of the round parked the run first (the journal sealed) leaves
        // this call held as that one is.
        const replaySafe = (name: string) => tools.find((one) => one.name === name)?.replay === "safe";
        // A call a tool of pi's nests (a script's, tools_call's) is pi's own tool task, of which pi's record keeps no row: it
        // goes on the loop's record as a CLI's call does, so the Timeline shows it as its own call, and an ask for it beside
        // it. Its start at its gate (marked parked while it waits for a person; refused, with its end, in the gate's words),
        // its end once pi has its outcome (nestedEnded). The record opens at the claim's first such call, and never ends a
        // call itself: pi says each one's end, a replay-safe one a crash cut run again first (endsItsCalls).
        const [nestedOn, nestedJournal] = [harness, gate.journal];
        let nestedOpen: Promise<CliRecord> | undefined;
        const nestedRecord = () => (nestedOpen ??= openCliRecord(nestedOn, nestedJournal, context, now, undefined, true));
        const unlessSealed = (error: unknown) => {
          if (!gate?.sealed) throw error;
        };
        const nestedAsking = preIntentGate(spec, hooks, wrapUpRefusal, async (call) => (await nestedRecord()).park(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool)).catch(unlessSealed));
        const nestedGate: typeof gateOf = async (call, hookContext) => {
          if (call.nested !== true) return gateOf(call, hookContext);
          const answer = await nestedAsking(call, hookContext);
          const nests = await nestedRecord();
          if (answer === "allow") await nests.start(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool)).catch(unlessSealed);
          else if ("deny" in answer) await nests.refused(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool), answer.deny).catch(unlessSealed);
          return answer;
        };
        const nestedEnded: PiSessionIO["nestedEnded"] = async (callId, status, output) => (await nestedRecord()).end(callId, status, output).catch(unlessSealed);
        const askingGate = record
          ? preIntentGate(spec, hooks, wrapUpRefusal, (call) =>
              record.park(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool)).catch((error: unknown) => {
                if (!gate?.sealed) throw error;
              }),
            )
          : gateOf;
        const bridgeGate: typeof gateOf = record
          ? async (call, hookContext) => {
              askCut.disarm();
              // An MCP call is on the record before its gate answers, its start marked parked (once per call id), so its
              // sent mark is committed before it is sent. A fault before the bridge writes its intent leaves no intent: the
              // CLI's re-issue asks again and sends it once. One after the intent is any bridged host tool's: told interrupted,
              // never run twice.
              if (mcp?.catalogOf(call.tool) !== undefined) {
                await record.park(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool)).catch((error: unknown) => {
                  if (!gate?.sealed) throw error;
                });
              }
              const answer = await askingGate(call, hookContext);
              if (answer !== "allow" && "deny" in answer) await record.refused(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool), answer.deny);
              // A harness's own tool (Claude Code's WebSearch, which its provider runs) the gate held and a person now lets
              // run: the host runs nothing of this call, so the start it parked ends here; the harness's next call runs it.
              else if (answer === "allow" && askedCalls.has(call.callId) && !tools.some((one) => one.name === call.tool)) await record.end(call.callId, "done", OWN_TOOL_RELEASED);
              return answer;
            }
          : nestedGate;
        // An agent's learned_workflow call the gate refuses (a deny set, a person's deny of its ask, the cap's wrap-up)
        // never reaches the tool, which keeps every other call's record: its record is kept here, as serveFirst keeps the
        // platform's (learned-nodes.ts refusedRecord), so the run's workflow_calls name it, refused, on pi and on every
        // CLI alike. A name the run has no workflow of keeps none, as the tool keeps none for it. Each attempt the gate lets
        // go is marked first (LEARNED_ALLOWED), committed before the tool runs: a call issued again after a crash cut it may
        // have run nodes and spent on such an attempt, so its refusal is then no proof it ran nothing, and it is kept
        // `failed`, never `refused`, priced from what its call id booked (failedRecord). The newest of the call's marks and
        // records says which (learned-nodes.ts learnedCallRan): its bridge can't alone (a tool that nests is asked as
        // `replayed` only once an earlier attempt fixed a value or nested a call: process/tools.ts runNesting), nor can the
        // call's start on the CLI record, which a refusal writes too. With neither, the bridge's `replayed` stands in: a
        // run begun before the marks existed has none. Whatever is
        // kept, a refusal reads `failed` once anything was booked under the call id, or while an attempt let go was closed
        // by no refusal (workflow-calls.ts workflowCallsOf).
        const learnedEntry = async (call: Parameters<typeof gateOf>[0], answer: Awaited<ReturnType<typeof gateOf>>): Promise<void> => {
          const named = call.tool === LEARNED_WORKFLOW_TOOL ? spec.gate?.learnedOf?.(call.args) : undefined;
          const [journalOf, rootOf] = [harness, root];
          if (!named || !journalOf || !rootOf || !gate || gate.sealed) return;
          const [kind, data] = answer === "allow"
            ? [LEARNED_ALLOWED, { call: call.callId, workflow: named.workflow, digest: named.digest }]
            : [LEARNED_NODES, (learnedCallRan(await entriesOf(gate.journal, rootOf.id, context), call.callId, call.replayed === true) ? failedRecord : refusedRecord)(call.callId, named.workflow, named.digest, "agent")];
          await journalOf.commit((tx) => tx.appendEntry(rootOf.id, { kind, data: data as unknown as JsonValue }), context).catch(unlessSealed);
        };
        const sessionGate: typeof gateOf = async (call, hookContext) => {
          const answer = await bridgeGate(call, hookContext);
          if (answer === "allow" || "deny" in answer) await learnedEntry(call, answer);
          return answer;
        };
        // A tool no call of which reaches the gate before it runs (Codex's live search, inside its model requests): its
        // setting now, read again at each request, so a deny or ask set mid-run reaches the next one; a deny where a tool
        // quota covers it (sessionPermission), since none of its calls can be counted.
        const permission = spec.gate?.sessionPermission ?? spec.gate?.permission;
        // After a CLI's question to the person (TurnCut armed): what its model says is not on the record, as pi's turn says
        // nothing after the question; a call of another tool lets the turn go on.
        const onEvent = (theRecord: CliRecord) => (event: Parameters<PiSessionIO["onEvent"]>[0]) => {
          // The model took a steer: its record entry, and its row, follow (steerCli).
          if (event.type === "message_taken") return tookNow(event.ids);
          if (askCut.armed && event.type === "text") return;
          if (askCut.armed && event.type === "tool_start") askCut.disarm();
          theRecord.onEvent(event);
        };
        // A call of the CLI's own that its host tool calls run inside (Codex's code-mode `exec`): on its record as a call, and
        // each call it makes named under it, so its rows read as a codemode script's do on every other harness. Its start is
        // marked `nests`, so a crash leaves it open: its harness ends it (ownCalls.ended) from its CLI's own answer to it after
        // the resume, which comes after the rows of the calls it made, never as an interrupted end ahead of them. One no answer
        // of its CLI ends (a stop while it waits, a crash no resume follows) the run's end closes, interrupted (openCalls).
        const ownCalls: OwnCalls | undefined = record
          ? {
              opened: (callId, name, input) => ownWrite(record.start(callId, name, input, false, true).catch(unlessSealed)),
              nestedIn: (callId, parent) => record.nestedIn(callId, parent),
              ended: (callId, output, failed) => ownWrite(record.end(callId, failed ? "failed" : "done", output).catch(unlessSealed)),
            }
          : undefined;
        // Every harness's events reach its trace first (its tool calls, a plan harness's turns), with a record or without.
        const recorded = record ? onEvent(record) : undefined;
        const traceAnd = (event: Parameters<PiSessionIO["onEvent"]>[0]) => {
          trace?.event(tracedEvent(event, { mcp: (name) => mcp?.catalogOf(specNow?.facts?.hostName?.(name) ?? name) !== undefined, redact: deps.redact, ...(tracing?.now?.content ? { content: true } : {}) }));
          recorded?.(event);
        };
        const io: PiSessionIO = { writer, models: counted, signal: deps.signal, onEvent: traceAnd, gate: sessionGate, ...(permission ? { permission } : {}), hostTool: hosted, ...(ownCalls ? { ownCalls } : {}), bookedCost, keepCalls, ...(record ? {} : { nestedEnded }), ...(tracing?.now?.content ? { content: true as const } : {}) };
        // The end-of-run turn an earlier claim asked and never saw end (its runner lost mid look-back or mid compile): the
        // root's newest input still in flight is that turn's (end-of-run.ts REFLECT_PREFIX), which pi picks up again as its
        // session opens. The job's turn ended before it, answered: this pass runs no job turn (no recovery as the job's, no
        // wrap-up note, no park on its spend), and the end-of-run step's ask, under the same request id, waits on it (a
        // CLI's look-back has no submission until it ends: its record's lookingBack, below). Read before the session
        // opens, so its first request is already learning's.
        const lookingBackOpen = (await harness.inspect(context)).submissions.filter((one) => one.type === "input" && Number(one.conversationId) === Number(ROOT_CONVERSATION_ID)).at(-1)?.requestId?.startsWith(REFLECT_PREFIX) === true;
        // The job's end an earlier claim kept for its look-back, with no run end after it (feedback-round.ts jobEndOpen):
        // its runner was lost after keeping it, maybe before the look-back's first ask (no input in flight then). The job
        // ended there too: this pass runs no job turn, and the run ends on that end at its time (jobEndKept), never on one
        // worked out again now, which would move the end every reader served. A follow-up's turn after the run's last end
        // has kept none, so it is never taken for one.
        const rootFound = await harness.conversation(ROOT_CONVERSATION_ID, context);
        const jobKept = rootFound ? jobEndOpen(await entriesOf(gate.journal, rootFound.id, context)) : false;
        reflecting = lookingBackOpen || jobKept;
        // The MCP tools are host tools like any other (mcp.tools, wrapped above): every harness gets them on its own channel
        // for host tools, each call through the gate before its intent.
        // A harness's own search defers only where the host offers none (its facts' ownToolSearch).
        // Where the runner captures content, each message the model is given (its input, a follow-up, a steer) is its trace's.
        const sessionOpened = await spec.adapter.open({ ...spec.session, tools, deferCatalog: deferred && !offered }, io);
        session = tracing?.now?.content ? inputSaid(sessionOpened, (text) => trace?.event({ type: "input", text })) : sessionOpened;
        root = await harness.root(context);
        // The root as the claim found it, before this pass writes anything of its own there (the computer's show-up, a
        // takeover's note): what the reopen check below reads, so a fresh reopen is told by the run's own last entry.
        const foundEntries = restarts === 0 ? await entriesOf(gate.journal, root.id, context) : [];
        // A continue whose turn an earlier claim saw end is had: this claim never asks again (continueRan).
        if (continueRan(foundEntries)) continueSent = true;
        // The run's desktop or phone: its hold's changes go to the run's journal, through this pass's Harness (under its
        // fence), and the computer shows up, the agent driving.
        computerNow?.detach();
        computerNow = undefined;
        channelNow = undefined;
        if (spec.computer) {
          const [journalOf, rootOf] = [harness, root];
          channelNow = { computer: spec.computer, commit: (entries) => journalOf.commit(async (tx) => {
            for (const entry of entries) await tx.appendEntry(rootOf.id, { kind: entry.kind, data: entry.data as unknown as JsonValue });
          }, context) };
        }
        if (spec.computer?.hold && spec.computer.kind !== "sandbox") {
          const [journalOf, rootOf] = [harness, root];
          computerNow = journalHold(claim.runId, { kind: spec.computer.kind, hold: spec.computer.hold }, (entries) => journalOf.commit(async (tx) => {
            for (const entry of entries) await tx.appendEntry(rootOf.id, { kind: entry.kind, data: entry.data as unknown as JsonValue });
          }, context), now);
          // The run's journal so far: a take an earlier claim's computer left in force ends released here (computer-journal.ts).
          await computerNow.up(await entriesOf(gate.journal, root.id, context));
        }
        // The run's computer held for its owner: the hold starts waiting on the run's first pass. A later pass's computer
        // (a new claim's, or a restart's after a fault: closeSession let the last one go) is not the one an open hold held,
        // nor has what the owner set up on it: the run ends in those words.
        heldNow = undefined;
        // This pass's hold began waiting for the start: an owner's row may move it on (start, release) as soon as the pass
        // opens, before the wait below begins, so a release there still ends the run before its agent runs.
        let heldBeforeStart = false;
        if (spec.held) {
          const [journalOf, rootOf] = [harness, root];
          heldNow = journalHeld(spec.held, (entries) => journalOf.commit(async (tx) => {
            for (const entry of entries) await tx.appendEntry(rootOf.id, { kind: entry.kind, data: entry.data as unknown as JsonValue });
          }, context), now, spec.computer ? runningOn(spec.computer.client) : undefined, spec.computer ? endsOn(spec.computer.client) : undefined);
          const up = await heldNow.up(await entriesOf(gate.journal, root.id, context));
          if (up === "lost") return await writeEnd(harness, root, gate, { state: "failed", summary: heldWords.lost, cause: "setup" }, []);
          heldBeforeStart = up === "held";
        }
        // The cap a raise left the run at, before any request of this claim, through the one reader the run view and its
        // budget card read too (capNowOf: the newest raise entry, else the launch's cap): a claim that takes over a raised
        // run (a resume, another runner's, a restarted server's) holds it to the raise, never the launch's cap.
        // Its allowances the same way (allowancesNowOf: the same raise's, else the launch's from the spec).
        if (spec.cap) {
          const entries = await entriesOf(gate.journal, root.id, context);
          raisedCapUsd = capNowOf(spec.cap.capUsd, entries) ?? raisedCapUsd;
          raisedAllowances = allowancesNowOf(entries) ?? raisedAllowances;
          // Its ceiling and its model key the same way (ceilingNowOf, keyNowOf: the same raise's, else the launch's).
          raisedCeiling = { usd: ceilingNowOf(spec.runCap?.ceilingUsd?.(), entries) };
          raisedKeyUsd = keyNowOf(entries) ?? raisedKeyUsd;
        }
        // A paid call an earlier claim refused for room whose pause never landed (the claim lost between the call's stored
        // result and the model's next request): its pending pause, restored, so that request is refused in its words and
        // the run parks for the raise the call needs.
        if (spec.cap && pendingPause === undefined) pendingPause = pendingPauseOf(await entriesOf(gate.journal, root.id, context)) ?? pendingPause;
        // A run brought back from a park: the raises its claim has are taken together, once its delivery is done. So is a
        // run whose journal still holds an unanswered budget pause, whatever its row said at the claim: a resumed claim lost
        // before its raise entry landed leaves the run running, its pause unanswered and its raises untaken.
        if (restarts === 0 && (claim.from === "parked" || (spec.cap?.checkRaise !== undefined && (await raiseStateOf()).pause !== undefined))) {
          raising.resuming = true;
          raising.state ??= await raiseStateOf();
        }
        // Taken over from a runner whose lease ran out mid-run: said on the run's timeline once, at this claim's first pass.
        if (restarts === 0 && claim.lost) await noteTakenOver(harness, root, claim.lost.runner);
        // What this claim laid of the run's learning seed, once per claim: the newest is what the run was given.
        if (restarts === 0 && spec.learningLaid) {
          const [journalOf, rootOf, laid] = [harness, root, spec.learningLaid];
          await journalOf.commit((tx) => tx.appendEntry(rootOf.id, { kind: KINDS.learningLaid, data: { workflows: [...laid.workflows], ...(laid.withheld?.length ? { withheld: laid.withheld.map(({ item, why }) => ({ item, why })) } : {}) } as unknown as JsonValue }), context);
        }
        // Reopened by a person's follow-up (runs.reopen, or the end's own reopen): a fresh reopen is a claim whose journal's
        // root ends on an end entry, with no input of the root in flight. Then any turn its session still reads open is one
        // that end already closed (a person's stop leaves the turn they stopped open in the session: an interrupt writes no
        // end there), done and never resumed, so it is settled (settleOpenTurn, as a host done with a stopped turn settles
        // it), and the session, idle, takes the follow-up as this claim's turn: set before the session is ready, so the
        // follow-up's steer, handed over once it is, is sent as that turn. A claim that finds the follow-up already under way
        // (anything on the root after the end, or a root input in flight: a takeover or a drain mid follow-up) is no reopen:
        // its session recovers that turn as any open turn.
        let endBeforeReopen: EndData | undefined;
        if (restarts === 0) {
          const rootId = root.id;
          // Read before this claim's own writes (foundEntries), and past the bookkeeping any claim writes on the root before
          // its turn (its session's key, a phase row, a takeover's note, the computer's hold, the learning seed it laid):
          // none of them is a turn of the follow-up's.
          const lastInRoot = foundEntries.findLast((entry) => !CLAIM_BOOKKEEPING.has(entry.kind));
          const inFlight = (await harness.inspect(context)).submissions.some((one) => one.conversationId === rootId && one.type === "input");
          if (lastInRoot?.kind === KINDS.end) endBeforeReopen = lastInRoot.data as unknown as EndData;
          // Old queued stops wrote their only end on a non-root, ownerless conversation. Remove this lookup when the
          // count of runs with that old stopped layout is zero on every store that can reopen them.
          if (!lastInRoot && !inFlight && claim.from === "running" && session!.state === "new") {
            const [, previous] = (await gate.journal.scanConversations({ order: "ascending" }, 2, undefined, context)).items;
            if (previous && !previous.owner && !previous.parent) {
              const { items } = await gate.journal.scanEntries({ conversationId: previous.id, order: "ascending" }, 2, undefined, context);
              const [entry] = items;
              const end = entry?.data as unknown as EndData | undefined;
              if (items.length === 1 && entry?.kind === KINDS.end && end?.state === "stopped" && end.outcome === "stopped") endBeforeReopen = end;
            }
          }
          const endsRoot = endBeforeReopen !== undefined;
          if (endsRoot && !inFlight && session!.state === "open_turn") await session!.settleOpenTurn();
          // A session still new (a person stopped the run before its first input was sent): the follow-up is its first
          // input, and the input the person stopped is never sent.
          firstInputPlaced = undefined;
          // A feedback round an earlier claim took and never ended (its runner lost): this claim closes it, asking no turn.
          feedbackNow = endsRoot ? undefined : pendingFeedbackOf(foundEntries);
          if (endsRoot && !inFlight && session!.state === "idle") reopen = {};
          else if (endsRoot && !inFlight && session!.state === "new") {
            const mine: { sent?: Promise<void>; placed?: () => void } = {};
            firstInputPlaced = new Promise<void>((resolve) => (mine.placed = resolve));
            reopen = mine;
          }
          // A CLI run parked on its question (its turn cut there, TurnCut): no turn is in flight for a steer to reach (a CLI
          // steers only the turn in flight), so the person's answer is this claim's turn, sent as a reopened run's follow-up
          // is (steer, through `reopen`), the row's waiting summary going in its take. A turn the session still reads open is
          // the one the cut stopped: settled first, never recovered (recovered, the CLI would go on past its question).
          if (!endsRoot && !inFlight && spec.record === "loop" && turnEndedOnAsk(foundEntries as never) !== undefined) {
            if (session!.state === "open_turn") await session!.settleOpenTurn();
            if (session!.state === "idle") reopen = askReopen = {};
          }
        }
        opened();
        // A channel call a fault's restart cut off from its pass: its record is written through this one.
        settleCalls();
        await reportHeld(harness, root.id);
        // pi counts its own task's restarts (restart_limit) and ends the run at its limit first; this is its backstop, one
        // past it. A CLI has no count of its own, and its resume runs a replay-safe call a fault cut again
        // (resumeUnstartedCalls): this is its bound, at the limit.
        if (restarts > restartLimit + (spec.record === "loop" ? 0 : 1)) {
          return await writeEnd(harness, root, gate, { state: "failed", summary: `the kernel faulted on every restart (${restarts} restarts)`, cause: "internal" }, [], await cutRows(claim, spec, "faulted"));
        }
        // A held computer waits for its owner's start before the agent's first input; the owner's calls set the task up
        // meanwhile. A release, or no call for the hold's minutes, ends the run before its agent ever ran. A stop ends it
        // stopped, and a lost claim leaves it for the next claim.
        if (heldNow && (heldNow.state() === "waiting" || (heldBeforeStart && heldNow.state() === "released"))) {
          const aborted = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
          const waited = await heldNow.untilStarted(Promise.race([stopping, aborted, harness.closed]));
          // Set by stop() during the wait: read past the narrowing TypeScript did before it.
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted || waited === "cut") return await interrupted(cut?.kind ?? "its claim's signal aborted");
          if (heldNow.state() === "released") {
            const lapse = heldNow.lapse();
            const why = lapse === "timeout" ? heldWords.timeout(spec.held!.minutes) : lapse === "cap" ? heldWords.cap(spec.held!.cap!.seconds) : "The owner released the computer before the agent started";
            return await writeEnd(harness, root, gate, { state: "stopped", outcome: "cancelled", summary: why }, []);
          }
        }
        // A feedback round an earlier claim took (feedbackNow): its words are this claim's turn, never the job's input.
        let followedUp = feedbackNow !== undefined;
        if (raising.resuming) {
          // Every row that woke it has reached its command() first (deps.delivered), so raises sent together are taken
          // together: one raise entry, and the run resumes once, at the latest cap, with one follow-up in the server's
          // words (the kernel cap's takeRaises and followUpOf). Parked at its cap with no raise that resumes it, it parks
          // again on the same budget; its next refusal (a raise short of the need) parks it anew through the cap's rule.
          await deps.delivered;
          raising.resuming = false;
          // A person's stop or cancel that woke the parked run is its end, before any park again: given back parked on
          // the same budget, its stop untaken, the run would be claimed again at every poll and never end (#2204). It
          // ends as a stop does mid-turn: in the stop's words, its row taken, with what the end-of-run step keeps of a
          // cut run.
          const { reason: stopReason } = loopStop.snapshot;
          if (stopReason?.kind === "command") {
            return await writeEnd(harness, root, gate, stopEnd(stopReason.cancel), [stopReason.commandId], await cutRows(claim, spec, "stopped"));
          }
          const paused = raising.budget;
          const resumes = raising.resumes;
          // Parking again from here (no raise of this claim resumed it, or no follow-up can be sent), decided on what the
          // claim read before its raise entry's commit: a raise row that reaches it from now on, that commit's wait
          // included, waits for the run's next claim (raise), never taken by a claim that is parking, which would leave the
          // run parked with nothing to wake it.
          if (paused && (!resumes || raising.capUsd === undefined || !spec.cap?.followUpOf)) pausing = true;
          await takeRaises();
          if (paused) {
            // No raise resumed it (each refused, or a retry of one before): its pause stands as it was, its budget entry
            // unanswered, so it parks again on that entry with nothing written, never a second entry at the same cap.
            if (!resumes && (await raiseStateOf()).pause !== undefined) return await parkAgain(harness, gate);
            if (!resumes || raising.capUsd === undefined || !spec.cap?.followUpOf) return await parkAtCap(harness, root, gate, paused, "cap");
            // The server's words, shown as its row ("AgentRun: …"), never as the person's; under the id a raise's answer named.
            const followUp = spec.cap.followUpOf(raising.capUsd).text;
            const followUpId = raiseFollowUpId(raising.state?.lastRaise?.pause ?? "follow-up");
            await markServerFollowUp(harness, root, followUp, followUpId);
            await session!.send(followUp, { id: followUpId });
            followedUp = true;
          }
        }
        if (!followedUp && spec.cap?.followUpOf) {
          // A raise that resumed its pause, whose follow-up this claim did not send: a runner lost after the raise entry's
          // commit, before the follow-up's submission or with its turn still open. Sent under its own id, so pi answers
          // one already placed from its submission and never places it twice; and the turn this claim runs, whose end is
          // the run's, is the follow-up's, never the first input's.
          const state = await raiseStateOf();
          if (state.pause === undefined && state.lastRaise?.pause !== undefined) {
            const followUp = spec.cap.followUpOf(state.lastRaise.to).text;
            const followUpId = raiseFollowUpId(state.lastRaise.pause);
            await markServerFollowUp(harness, root, followUp, followUpId);
            await session!.send(followUp, { id: followUpId });
            followedUp = true;
          }
        }
        if (reopen) {
          // Every row the runner read for this claim has reached its command() (deps.delivered): the follow-up's steer, sent
          // by steer() as a turn, is the turn this claim runs. With none (a claim after that turn's answer), it ends again.
          await deps.delivered;
          // A steer handed over waits on the session's readiness (resolved above) before it sends: one turn of the event loop
          // lets it get there.
          await new Promise<void>((resolve) => setImmediate(resolve));
          // A session still new: the message is the run's first input, and nothing else may be sent first. A row the
          // runner reads on a later poll is waited for (or the run's stop, park or loss).
          if (firstInputPlaced && !reopen.sent) {
            const lost = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
            const woke = await Promise.race([firstInputPlaced.then(() => true), stopping.then(() => false), parking.then(() => false), harness.closed.then(() => false, () => false), lost.then(() => false)]);
            // Woken with nothing placed (the reopen's own message refused or left): the claim sends nothing into the
            // session that never started, asks nothing of it, and ends the run on the end it had before (a stop's, or its
            // learned workflow's answer). A message handed over from here on is the run's next claim's (`later`), never
            // queued for a first input that is never sent.
            if (woke && !reopen.sent && endBeforeReopen) {
              turnsOver = true;
              reopen = undefined;
              inputSent();
              const { projectCheckpoint: _, ...before } = endBeforeReopen;
              return await writeEnd(harness, root, gate, before, []);
            }
          }
          const sent = reopen.sent;
          const fed = reopen.feedback;
          reopen = undefined;
          if (sent) {
            await sent.catch(() => undefined);
            followedUp = true;
            if (fed) feedbackNow = fed;
          }
        }
        // A claim that starts a turn (the input, a recovery, a follow-up) waits for that turn's end: state is the session as
        // open found it, and a CLI adapter reads idle once its turn is sent, so state read after a send says nothing.
        // A reopen of a session still new whose message was never placed (the run stopped, parked or was lost meanwhile):
        // nothing is sent, least of all the input the person stopped.
        const firstUnplaced = firstInputPlaced !== undefined && !followedUp;
        // A CLI's end-of-run turn an earlier claim sent and never saw end (its prompt the last turn on the record, no
        // submission): the job's turn had ended before it, so the session's open turn is that look-back. One a person
        // stopped with a follow-up after it is not: the open turn is the follow-up's, recovered as the job's. It is settled, never recovered:
        // recovered, it ran as the job's turn, its answer lost, and the end-of-run step then asked the CLI again, a paid
        // look-back twice on one claim. The step asks it again once, under the run's cap (an earlier request of it booked
        // at its hold, bookCut), or skips it, reading what the first ask kept (EndOfRunTurn ask's `kept`). A feedback round
        // (feedbackNow) sends no turn of its own before its look-back, so its open look-back is settled the same way.
        if ((!followedUp || feedbackNow !== undefined) && !firstUnplaced && session!.state === "open_turn" && (await record?.lookingBack())) await session!.settleOpenTurn();
        /** The run's learned workflow, run first (AdapterRunSpec.workflowFirst), once for the run: the person's input on the
         *  record, then the workflow's call through the session's own learned_workflow tool as the loop wrapped it (its gate
         *  with its ask, its record, its flush and booking, the stop's abort), under one call id (replay never: a call a
         *  crash cut is ended interrupted and handed back, never run again), then the WORKFLOW_FIRST entry saying how it
         *  ended, with its answer as the model's message when it answered, in one commit. pi keeps no record of the loop's
         *  (its own entries are its record): its call goes on a record of its own for this step, the same entries. A claim
         *  that finds the entry or the call's end takes it as it is. Undefined: the run is its agent's (the tool is not the
         *  run's, or the gate denies it before anything is written); "park": the call waits for a person's approval. */
        /** The session's tools as calls nested in the workflow served first (`outer`), with no harness to nest them: each
         *  asked at the gate as its own tool under `<outer>/<key>` (a deny, its argument pins; an ask passes when the card
         *  a person approved for `outer` named the tool, and any other is refused, since a workflow served first never parks
         *  part way), then run as this loop wraps the tool (its record, its flush and booking, the stop's abort). The call
         *  is never run again, so a value is its first run's as it is. */
        const servedNested = (outer: string, onRecord?: CliRecord): NestedCalls => ({
          async call(name, args, key, own) {
            const tool = tools.find((one) => one.name === name);
            if (!tool) return { text: `${name} is no tool of this run.`, isError: true, refused: true, fresh: true };
            const callId = `${outer}/${key}`;
            const catalog = mcp?.catalogOf(name) ?? name;
            const asked = spec.gate?.askedAs?.(catalog) ?? catalog;
            // Counted as any call of the run is (ranOf, approvedOf): a tool quota's `most` holds a served workflow's calls
            // too, one the approved card named among those that run now (cardedOf), so it keeps its slot.
            const given = (await spec.gate?.({ callId, tool: catalog as never, args }, { ran: ranOf, approved: cardedOf(spec, catalog) })) ?? "allow";
            if (given === "deny") return { text: setToDenyText(asked, undefined, "server", "no"), isError: true, refused: true, fresh: true };
            if (typeof given === "object" && "deny" in given) return { text: given.deny, isError: true, refused: true, fresh: true };
            // An ask with a reason of its own (a tool quota's) is the call's alone: the card never answers it.
            const because = typeof given === "object" && "ask" in given ? given.because : undefined;
            if (given !== "allow" && (because !== undefined || !learnedApprovedTools(await approvedCardOver(callId, spec.gate?.askedAs?.(LEARNED_WORKFLOW_TOOL) ?? LEARNED_WORKFLOW_TOOL)).has(catalog))) {
              return { text: `This ${asked} call needs a person's approval${because !== undefined ? ` (${because})` : ""}, which a learned workflow run first cannot wait for; it was not run.`, isError: true, refused: true, fresh: true };
            }
            // pi keeps no record of the loop's, whose wrapper writes a CLI's: each call's start and end go on the step's
            // record (`onRecord`), as pi's own nested calls go on one (nestedRecord), so the run's counts of its calls (a
            // tool quota's, email_send's cap) read them on this claim and every later one.
            if (onRecord) await onRecord.start(callId, name, (args ?? {}) as Record<string, unknown>, false).catch(unlessSealed);
            let got: Awaited<ReturnType<typeof tool.call>>;
            try {
              got = await tool.call(args, { callId, signal: own ? AbortSignal.any([stopAbort.signal, own]) : stopAbort.signal });
            } catch (error) {
              if (onRecord && !gate?.sealed) await onRecord.end(callId, "interrupted").catch(() => undefined);
              throw error;
            }
            if (onRecord) await onRecord.end(callId, stopAbort.signal.aborted ? "interrupted" : got.refused && got.isError ? "refused" : got.isError ? "failed" : "done", got.text).catch(unlessSealed);
            return { text: got.text, ...(got.isError ? { isError: true } : {}), ...(got.images?.length ? { images: got.images } : {}), ...(got.structured !== undefined ? { structured: got.structured } : {}), fresh: true };
          },
          memo: async (_key, value) => (typeof value === "function" ? value() : value),
        });
        const serveFirst = async (first: WorkflowFirst): Promise<Served | "park" | undefined> => {
          const [on, theRoot, theGate] = [harness!, root!, gate!];
          const args = { name: first.name, input: first.input };
          const call = { callId: WORKFLOW_FIRST_CALL, tool: LEARNED_WORKFLOW_TOOL, args };
          const job = (text: string): Served => ({ outcome: "handed_back", text: handbackText(first.name, text, spec.input) });
          const kept = findData<WorkflowFirstData>(await entriesOf(theGate.journal, theRoot.id, context), WORKFLOW_FIRST, () => true);
          const rec = record ?? (await openCliRecord(on, theGate.journal, context, now, spec.cwd));
          const ended = rec.endOf(WORKFLOW_FIRST_CALL);
          /** The call's answer as the run takes it: one the agent could not stand behind goes back to it, either one the
           *  tool cut (learnedText: no agent turn could recover its ending) or, for an agent with an output schema, one that
           *  cannot be shaped to it (answerAsServed: the answer as the run serves it, the one replay and grading read; why
           *  goes back with it). Pure in the call's end, so a claim that recovers a handback rebuilds the same words. */
          const taken = (got: { text: string; isError: boolean }): { text: string; isError: boolean } => {
            if (got.isError) return got;
            if (got.text.length > LEARNED_CLIP) return { ...got, isError: true };
            const asServed = answerAsServed(got.text, first.outputSchema);
            return "why" in asServed ? { text: `${got.text}\n\n[${asServed.why}]`, isError: true } : { ...got, text: asServed.text };
          };
          const recorded = (end: NonNullable<typeof ended>) => ({ text: end.output ?? (end.status === "interrupted" ? endedAnswer(LEARNED_WORKFLOW_TOOL, end).text : ""), isError: end.status !== "done" });
          if (kept?.outcome === "answered") return { outcome: "answered", text: ended?.output ?? "" };
          // Handed back on an earlier claim whose handback never reached the agent (the session is still new): sent now, in
          // the words that claim would have sent (its why included), with or without the tool now (the money rule may have
          // taken the workflow off it since: workflow-first.ts toolStopsOf).
          if (kept) return job(ended ? taken(recorded(ended)).text : "");
          // The session's learned_workflow as this loop wraps a tool, but nesting nothing of the harness's: a call a crash
          // cut is ended interrupted and handed back, never run again (its record's start is not marked `nests`).
          const bare = spec.session.tools.find((tool) => tool.name === LEARNED_WORKFLOW_TOOL);
          if (!bare || !tools.some((tool) => tool.name === LEARNED_WORKFLOW_TOOL)) return undefined;
          const { nests: _nests, ...plain } = bare;
          const learned = hosted(plain);
          // The gate's answer for the call, asked once a claim before anything is written, with the run's counts and its
          // approvals as the agent's own call of the tool is asked (preIntentGate): a tool quota counts it (asked with no
          // count, a `most` naming learned_workflow refused it), and the call runs on this answer, the gate never asked
          // again (a quota's check puts it to the host once).
          let given: GateAnswer | undefined;
          if (!ended) {
            // A deny before anything is written leaves the run its agent's, as if the workflow were not there.
            given = await spec.gate?.({ callId: call.callId, tool: call.tool as never, args }, { ran: ranOf, approved: approvedOf });
            if (given === "deny" || (typeof given === "object" && "deny" in given)) return undefined;
            if (spec.inputOrigin) await rec.input(spec.input, spec.inputOrigin);
            else await rec.person(spec.input);
          }
          let answer: { text: string; isError: boolean };
          // Refused at its gate, on this claim or the one before: it ran nothing.
          let refused = ended?.status === "refused";
          if (ended) answer = recorded(ended);
          else {
            const verdict = await preIntentGate(spec, hooks, wrapUpRefusal, (asked) => rec.park(asked.callId, asked.tool, asked.args ?? {}, false), given)(call, context);
            if (verdict !== "allow" && "park" in verdict) return "park";
            if (verdict !== "allow") {
              // Refused at its gate once the job was on the record (its ask declined, the cap's wrap-up): handed back in
              // the gate's words, the call ended refused.
              if (rec.unsentParked().includes(WORKFLOW_FIRST_CALL)) await rec.end(WORKFLOW_FIRST_CALL, "refused", verdict.deny);
              else await rec.refused(WORKFLOW_FIRST_CALL, LEARNED_WORKFLOW_TOOL, args, false, verdict.deny);
              answer = { text: verdict.deny, isError: true };
              refused = true;
            } else {
              // A CLI's record takes the call's start and end inside the wrapper; pi's step record here.
              if (!record) await rec.start(WORKFLOW_FIRST_CALL, LEARNED_WORKFLOW_TOOL, args, false);
              const got = await learned.call(args, { callId: WORKFLOW_FIRST_CALL, signal: stopAbort.signal, nested: servedNested(WORKFLOW_FIRST_CALL, record ? undefined : rec) } as never);
              answer = { text: got.text, isError: got.isError === true };
              if (!record) await rec.end(WORKFLOW_FIRST_CALL, stopAbort.signal.aborted ? "interrupted" : answer.isError ? "failed" : "done", answer.text);
            }
          }
          if (stopAbort.signal.aborted) return undefined;
          answer = taken(answer);
          const outcome = answer.isError ? "handed_back" : "answered";
          const data: WorkflowFirstData = { workflow: first.name, digest: first.digest, ...(first.promotion !== undefined ? { promotion: first.promotion } : {}), revision: first.revision, call: WORKFLOW_FIRST_CALL, outcome };
          // A call refused at its gate keeps its record as one the tool refused does (learned-nodes.ts refusedRecord): no
          // workflow ran it, so the money rule charges none and the run names none.
          const refusal = refused ? refusedRecord(WORKFLOW_FIRST_CALL, first.name, first.digest, "platform") : undefined;
          await on.commit(async (tx) => {
            if (outcome === "answered") await tx.appendEntry(theRoot.id, { kind: KINDS.message, data: { role: "model", text: answer.text, at: now() } as unknown as JsonValue });
            if (refusal) await tx.appendEntry(theRoot.id, { kind: LEARNED_NODES, data: refusal as unknown as JsonValue });
            await tx.appendEntry(theRoot.id, { kind: WORKFLOW_FIRST, data: data as unknown as JsonValue });
          }, context);
          return outcome === "answered" ? { outcome, text: answer.text } : job(answer.text);
        };
        // The run's learned workflow first, before anything is sent to its agent (runner/workflow-first.ts): its answer is
        // the run's, or its handback is the agent's first input. Only while the session is new: a claim that finds a turn
        // under way (the handback sent) never runs it again.
        let served: Served | undefined;
        // A workflow this run already served or handed back on an earlier claim (its end on the root): recovered whatever the
        // money rule says now (its stop, or its fail-closed read of an unreadable past), so a crash before the handback never
        // makes the agent redo finished work. Only a run that learns keeps one.
        const keptFirst = spec.workflowFirst || !spec.learningLaid || followedUp || firstUnplaced || session!.state !== "new" ? undefined : findData<WorkflowFirstData>(await entriesOf(gate!.journal, root!.id, context), WORKFLOW_FIRST, () => true);
        const recovered: WorkflowFirst | undefined = keptFirst && keptFirst.outcome !== "needs_revision" ? { name: keptFirst.workflow, digest: keptFirst.digest, revision: keptFirst.revision, input: {}, ...(spec.outputSchema !== undefined ? { outputSchema: spec.outputSchema } : {}) } : undefined;
        const firstToServe = spec.workflowFirst ?? recovered;
        // A fitting workflow the money rule stopped: why, on the root, once for the run, as the agent takes it.
        if (spec.workflowRevise && !followedUp && !firstUnplaced && session!.state === "new") {
          const [on, theRoot, theGate] = [harness!, root!, gate!];
          if (!findData<WorkflowFirstData>(await entriesOf(theGate.journal, theRoot.id, context), WORKFLOW_FIRST, () => true)) {
            const { workflow, digest, revision, served_usd, by_hand_usd, runs } = spec.workflowRevise;
            const data: WorkflowFirstData = { workflow, digest, revision, outcome: "needs_revision", served_usd, by_hand_usd, runs };
            await on.commit(async (tx) => {
              await tx.appendEntry(theRoot.id, { kind: WORKFLOW_FIRST, data: data as unknown as JsonValue });
            }, context);
          }
        }
        // Never again for a job whose end is kept (jobKept): what the workflow did is in that end.
        if (firstToServe && !followedUp && !firstUnplaced && !jobKept && session!.state === "new") {
          let release!: () => void;
          servingFirst = new Promise<void>((resolve) => (release = resolve));
          try {
            const step = await serveFirst(firstToServe);
            // A stop while it ran, or while it was asked, ends the run stopped, its call ended interrupted (or its ask
            // withdrawn) on the record: given back parked with its stop untaken, the run would be claimed again only to end
            // then. A lost claim leaves it.
            const cutBy = loopStop.snapshot.reason as StopReason | undefined;
            if (step === "park" && cutBy?.kind !== "command") {
              await releaseHost(harness);
              await drainParkAdmissions(bookingPass);
              await keepAtPark(harness, "workflow");
              gate.seal(new Parked());
              return { state: "parked" };
            }
            if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
            if (cutBy || deps.signal.aborted || step === "park") return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
            served = step;
            // A replay run (runner/promotion.ts) ends on its workflow's step whichever way it ended: its hand-back is the
            // agent's recorded answer for that input, read from the graded run, never asked of the agent again.
            if (served?.outcome === "answered" || (served?.outcome === "handed_back" && spec.workflowFirst?.replay)) turnsOver = true;
            else if (served?.outcome === "handed_back") {
              // The agent's first input: the handback, the server's (its row "AgentRun: …"), the job whole after it. Cut of
              // every secret the runner holds: the workflow's words may quote what its steps read.
              const text = deps.redact(served.text);
              await record?.message(text, HANDED_BACK_ORIGIN);
              await session!.send(text, { origin: HANDED_BACK_ORIGIN });
            }
          } finally {
            servingFirst = undefined;
            release();
          }
        }
        const placed = served !== undefined || followedUp || (session!.state !== "idle" && !firstUnplaced);
        // The end-of-run turn found open (lookingBackOpen), or the job's end found kept before that turn's first ask
        // (jobKept), with no turn of this claim's sent before it: never recovered as the job's; the run goes to its
        // end-of-run step, on the job's end the claim that kept it kept (jobEndKept).
        const lookingBack = (lookingBackOpen || jobKept) && !followedUp && served === undefined;
        if (served || followedUp || firstUnplaced || lookingBack) {
          // The workflow answered, or handed back and its handback is the turn; the follow-up is the turn this claim runs,
          // or there is none.
        } else if (session!.state === "new") {
          // A trigger's first input is its origin's (the launch's), never written as the person's.
          const inputAt = stepNow();
          if (spec.inputOrigin) await record?.input(spec.input, spec.inputOrigin);
          else await record?.person(spec.input);
          // The run's first message written, before its session is handed it (its first request leaves inside the send).
          markOnce("loop.user_message", inputAt);
          await session!.send(spec.input, spec.inputOrigin ? { origin: spec.inputOrigin } : undefined);
        }
        else if (session!.state === "open_turn") await session!.recover();
        // A message handed over while the session was new is placed from here on, after what was just sent.
        inputSent();
        // The turn this claim waits on: the first, then each the person's answer starts while the run waits in its claim on
        // its question (waitInClaim: ask_person with the browser open); "lapsed" when such a wait can no longer hold. None
        // when the workflow answered: the run ends on its answer.
        // A feedback round (feedbackNow) asks no turn either: the run goes to its end-of-run turn. Nor does a claim that found
        // that turn open (lookingBack).
        const alone = served?.outcome === "answered" || (served?.outcome === "handed_back" && spec.workflowFirst?.replay === true) || feedbackNow !== undefined || lookingBack;
        let turn: Promise<TurnEnd | "lapsed"> = alone ? new Promise<never>(() => {}) : placed ? session!.turnEnd() : idleTurnOf(harness, root);
        // Set on every way out of the loop below but parkOn's, which returns before it is read.
        let data!: EndData;
        let failedWith: string | undefined;
        /** The ask_person call the run parks on, its turn ended on it and no wait in the claim holding (parkOnAsk). */
        let parkOn: string | undefined;
        /** The ask_person call the run waits on in its claim, while it does. */
        let waitingOn: string | undefined;
        /** When the job's end was, once it is kept (keepJobEnd; a grade's round's, by its steer's taking): the look-back
         *  after it never moves it, and its end is written at that time. */
        let keptAt: number | undefined;
        if (alone && (lookingBack || feedbackNow)) ({ end: data, failedWith, endedAt: keptAt } = await jobEndKept(root));
        else if (alone) data = { state: "ended" };
        else for (;;) {
          let end = await Promise.race([turn.then((ended) => (ended === "lapsed" ? ("lapsed" as const) : ("answered" as const))), parking.then(() => "parked" as const), stopping.then(() => "stop" as const), harness.closed.then(() => "closed" as const), askCut.asked.then(() => "cut" as const)]);
          // Parked on a call held at the gate (a CLI's at its tool bridge): the answer that made the call may still be
          // streaming, and its booking lands before the claim goes (parkClaim). pi's calls already running beside it end
          // first (siblingsSettled), so their results are on the journal for the resume. A person's stop or cancel while
          // they do ends the run in its words, as it would have before the park.
          if (end === "parked" && spec.record === "loop") return await parkClaim(harness, gate, "approval");
          if (end === "parked") {
            parkPending = true;
            await siblingsSettled(harness, spec);
            if (loopStop.snapshot.reason?.kind !== "command") return await parkClaim(harness, gate, "approval");
            end = "stop";
          }
          if (end === "closed" && fault && !loopStop.snapshot.reason && !deps.signal.aborted) {
            await closeSession();
            continue passes;
          }
          const { reason: stopReason } = loopStop.snapshot;
          if (end === "closed" || (stopReason && stopReason.kind !== "command")) return await interrupted(stopReason?.kind ?? "the Session closed");
          if (end === "stop" && stopReason?.kind === "command") {
            // Bounded, the interrupt included: a tool call that ignores its abort keeps the turn from settling, and the claim
            // is renewed meanwhile. Past the bound the run is failed in words, the stop row taken in that end's commit.
            const settleMs = spec.stopSettleMs ?? STOP_SETTLE_MS;
            const settling = (async () => {
              const interrupting = session!.interrupt().catch(() => {});
              // A request held after a question to the person (TurnCut) is refused once the stop is under way.
              askCut.done();
              await interrupting;
              await harness!.waitForIdle(context).catch(() => {});
              return true as const;
            })();
            let timer: NodeJS.Timeout | undefined;
            const settled = await Promise.race([settling, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), settleMs)))]);
            clearTimeout(timer);
            // A cancel ends the same way, in its own words (main's "cancelled") and its own outcome; the bound is the same.
            const stopped = stopEnd(stopReason.cancel);
            const cut = await cutRows(claim, spec, "stopped");
            if (!settled) return await writeEnd(harness, root, gate, { state: "failed", summary: `${stopped.summary}, but the turn did not settle within ${settleMs / 1000} s: a tool call ignored its abort`, cause: "internal" }, [stopReason.commandId], cut);
            return await writeEnd(harness, root, gate, stopped, [stopReason.commandId], cut);
          }
          // The wait in the claim lapsed before the person answered (the cap had no room for more of their time, or the browser
          // it kept went): the run parks on its question, as it does with nothing open.
          if (end === "lapsed") {
            parkOn = waitingOn;
            break;
          }
          const outcome = end === "cut" ? await cutAtQuestion(session!, turn, spec.stopSettleMs ?? STOP_SETTLE_MS) : ((await turn) as TurnEnd);
          // A turn that ended with no cut (its CLI asked nothing more after its question): nothing armed past it.
          askCut.done();
          // What the model said last, on the record before the run's end.
          await record?.flushText();
          // The turn's end on the record, after its last text: a CLI run reads working until here.
          await record?.turnEnded(outcome.status, outcome.error === undefined ? undefined : deps.redact(outcome.error));
          await harness.waitForIdle(context);
          const settledEntries = await entriesOf(gate.journal, root.id, context);
          const cutOff = restartLimited(settledEntries);
          // A turn whose booked spend passed the run's cap ends the run failed in the cap's words (overCap), its crossing
          // answer booked: main's end of a run over its cap, before any pause (a question to the person, a cap refusal).
          await bookingsSettled(modelPass);
          // A run a paid call stopped for good (paid-calls.ts stopRun) ends in that call's words, past its cap too.
          const stoppedBy = pendingPause?.forGood ? pendingPause : undefined;
          const over = cutOff || stoppedBy ? undefined : await overCap();
          // A failed CLI turn: a message the person sent while it ran may not have reached the loop yet (the runner's next
          // poll), and the run's status is its last turn's end, so it is handed on now (bounded), as a finished turn's is.
          if (!cutOff && !over && !refused && outcome.status === "failed" && spec.record === "loop" && afterTurn.length === 0 && steeredIn.length === 0 && deps.deliverNow && !loopStop.snapshot.reason) {
            let bound: NodeJS.Timeout | undefined;
            await Promise.race([deps.deliverNow().catch(() => undefined), new Promise<void>((resolve) => (bound = setTimeout(resolve, DELIVER_NOW_MS)))]);
            clearTimeout(bound);
            // A stop or cancel among the delivered rows: the run ends stopped in its words, never failed. Read past the
            // narrowing TypeScript did before the delivery.
            const cutBy = loopStop.snapshot.reason as StopReason | undefined;
            if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
            if (cutBy || deps.signal.aborted) return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
          }
          if (cutOff) data = { state: "failed", summary: `a tool call faulted on every restart: ${cutOff}`, cause: "internal" };
          else if (over) data = { state: "failed", summary: over, cause: "limit" };
          else if (stoppedBy) data = { state: "failed", summary: stoppedBy.refuse, cause: stoppedBy.ends === "platform" ? "platform" : "refused" };
          else if (outcome.status !== "completed" && refused) {
            // A turn the host's check refused: what that does to the run is the cap's rule (parkOf), as on main. A refusal a
            // raise could fix parks the run on a raise; one no raise could fix (or a check with no cap) fails it, in the
            // check's own words, never as a run with no answer.
            const park = spec.cap?.park(refusalOf(refused), raisedCapUsd ?? spec.cap.capUsd);
            // Its pause and the run parked landed before pi heard of the refusal.
            if (park?.outcome === "parked" && pausedAtRefusal) return await parkClaim(harness, gate, "refusal");
            if (park?.outcome === "parked") return await parkAtCap(harness, root, gate, { pending: park.pending, words: park.words }, "refusal");
            data = { state: "failed", summary: park?.outcome === "failed" ? park.error : refused.refuse, cause: park?.outcome === "failed" ? "limit" : "refused" };
          } else if (outcome.status === "failed" && spec.record === "loop" && afterTurn.length > 0 && !loopStop.snapshot.reason && !deps.signal.aborted) {
            // A CLI turn that failed with a message queued behind it: the run's status is its last turn's end, so the
            // queued message's turn runs, and the failure stays in the timeline as the error row a chat keeps before a good
            // answer (the same row the run's end would have written).
            const said = outcome.error?.trim() ?? "";
            turnFailedLine(spec.adapter.id, said, "its queued message runs next");
            const rootId = root.id;
            await harness.commit((tx) => tx.appendEntry(rootId, { kind: PI_ASSISTANT, model: [cliErrorAnswer(specNow?.adapter.id ?? "cli", said ? cutWhole(deps.redact(said), TURN_ERROR_MAX) : "the turn gave no answer (failed)", now())] as never }), context);
            turn = sendAfterTurn(gate, afterTurn.shift()!);
            continue;
          } else if (outcome.status === "interrupted" && spec.record === "loop" && !outcome.error?.trim()) {
            // A CLI turn its harness ended on its own, with no stop or cancel from a person and no error of its own: the
            // turn is over, the run is not. It waits for the person as after a stop (a message reopens it), never failed
            // with no answer (the status reader's contract: an interrupted newest turn is input_required, turns.ts).
            data = { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" };
          } else if (outcome.status !== "completed") {
            // A turn that ended on its harness's own error (a CLI's: a codex run whose MCP door could not be reached) fails
            // the run in those words, bounded; serve redacts a run's summary as it serves it, as every summary. With none,
            // the loop's own words.
            const said = outcome.error?.trim();
            turnFailedLine(spec.adapter.id, said ?? "", "the run ends failed");
            // Its class: a CLI's turn ended on a limit of its own where its harness reads those words as its refusal of an
            // input over its window (its facts' refusedForItsWindow); on its model's provider's error where the words start
            // with the HTTP status the model request failed with, in the CLI's envelope (key-refusal.ts providerStatus: the
            // Claude CLI's `API Error: 404`, Codex's `unexpected status 404`), as pi's does; else on its harness's own
            // error. pi's, on its model's provider's (its last answer's error, the run's error row), or on a limit of its
            // own where that answer is a request its model's window kept from being sent (port-models.ts
            // refusedForItsWindow). Neither limit asked a provider.
            const cause = spec.record === "loop" ? (said && spec.facts?.refusedForItsWindow?.(said) ? "limit" : providerStatus(said) !== undefined ? "model_error" : "harness_error") : refusedForItsWindow(settledEntries as never) ? "limit" : "model_error";
            data = { state: "failed", summary: said ? cutWhole(said, TURN_ERROR_MAX) : noAnswerEnd(outcome.status), cause };
            // A CLI's turn (record "loop"; pi journals its own): its error is also main's error row, pi's error answer in the
            // end's commit, cut of every secret the runner holds, so the timeline shows it as an error row with no key in it.
            if (said && spec.record === "loop") failedWith = deps.redact(said);
          }
          else if (turnEndedOnAsk(settledEntries as never) !== undefined) {
            // The turn ended on a tool that waits on the person (ask_person ended its turn). With something a tool host keeps
            // open for them meanwhile (the browser's session, its live view and its page), the run waits for their answer in
            // its claim, as the browser's hand-over does, the person's time held under its cap (waitInClaim); their answer is
            // its next turn, on the same session. With nothing open, it parks (parkOnAsk).
            const callId = turnEndedOnAsk(settledEntries as never)!;
            // Ended on the question with no next request: a paid call's pending pause from this turn is spent, so the
            // person's answer is never refused in that call's words (pendingPauseOf stops at the ask's park too).
            if (pendingPause) {
              pendingPause = undefined;
              await keepPending(null);
            }
            const waited = await waitInClaim(harness, callId);
            if (waited) {
              turn = waited.next;
              waitingOn = callId;
              continue;
            }
            parkOn = callId;
          }
          else {
            // An answer cut at the output the run's cap left it is unfinished for the cap: the run fails in the cap's words
            // (loop.ts cutOf `cap`, cutWords), never ended. One the model's own output limit cut is the run's answer as it
            // came: the run ends on it, its end keeping the cut (EndData.stop, the cut's output), so the run's read says so
            // by the answer's stop, never by words (result.cut). Either is the last answer: one the run went on from is none.
            // pi keeps no cut of its own: for an answer stopped at its length, its root session's records say whether the
            // cap limited the answer's request (read only then).
            const stoppedAtLength = cutOf(settledEntries);
            const answerCut = stoppedAtLength?.by === "limit" ? cutOf(settledEntries, await sessions.read(spec.session.key)) : stoppedAtLength;
            const cut = answerCut?.by === "cap" ? cutWords(answerCut) : undefined;
            const limitCut = answerCut?.by === "limit" ? answerCut : undefined;
            // A cut the model's output limit made before it wrote any text (cutBlank: all its output went to thinking) is no
            // answer to end on: the run fails at that limit, in the cut's words, never completed with nothing. Not asked to
            // go on, as no cut is: what it would ask for is the same long turn, which the limit would cut again.
            const blankCut = cut ? undefined : cutBlank(settledEntries, spec.record === "loop");
            // The rows the runner has not handed on yet (its next poll may be half a second away): handed on now, so a
            // message sent while the turn worked is one of the run's turns below, never refused by its end. Bounded: a
            // command that waits on this loop cannot hold its end.
            if (!cut && afterTurn.length === 0 && steeredIn.length === 0 && deps.deliverNow) {
              let bound: NodeJS.Timeout | undefined;
              await Promise.race([deps.deliverNow().catch(() => undefined), new Promise<void>((resolve) => (bound = setTimeout(resolve, DELIVER_NOW_MS)))]);
              clearTimeout(bound);
              // A stop or cancel among them: the run ends stopped in its words, its row taken, never completed. Its turn
              // has ended, so there is nothing to settle. Read past the narrowing TypeScript did before the delivery.
              const cutBy = loopStop.snapshot.reason as StopReason | undefined;
              if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
              if (cutBy || deps.signal.aborted) return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
            }
            // A message taken while the turn ran (afterTurn): the run's next turn, on the same session, before its end.
            const next = cut ? undefined : afterTurn.shift();
            if (next) {
              turn = sendAfterTurn(gate, next);
              continue;
            }
            // A message steered into the turn (steeredIn): its answer, in that turn or a run of its own after it, before
            // the run's end. One already answered settles at once.
            const steered = cut ? undefined : steeredIn.shift();
            if (steered !== undefined) {
              turn = record ? cliSteerAnswered(session!, steered) : turnOfRequest(harness, root, steered);
              continue;
            }
            // A turn that ended of the model's own accord with no answer (saidNothing: no text after its last call) is none to
            // end on. The model is asked once to go on, in the same session (sendContinue): the turn is over, so every call it
            // made has its result in the history the continue is read with. Only on such a natural stop: not once the run
            // is at its cap (the cap's end, which ends the run as before), and not in a run a person or a trigger has
            // written in since its input (someoneWrote: a turn of theirs may show nothing by design); a stop, a cancel, a lost
            // claim, a failed or cut turn never reach here. A run asked once whose turn gives no answer again fails with
            // no answer (cause no_answer), never completed. Read past the narrowing TypeScript did before the delivery.
            const stopNow = loopStop.snapshot.reason as StopReason | undefined;
            // An output retry on the record that this loop did not send and the model never answered (a runner lost
            // between a CLI's record and its send) is sent again below, as before: its turn is not one that said nothing.
            const retryUnsent = !outputRetrySent && outputRetryWritten(settledEntries) && !outputRetried(settledEntries);
            const empty = !retryUnsent && !cut && !limitCut && saidNothing(settledEntries, spec.record === "loop");
            // At its cap: wound down under the cap it has now (its model told to wrap up, or a call refused: the view's
            // stopped_for "budget", windDownOf), or wrapping up as its spend reads now.
            const atCap = (): Promise<boolean> => (windDownOf(settledEntries, capNow()).woundDown ? Promise.resolve(true) : wrapUp().then((words) => words !== undefined));
            const silent = empty && stopNow === undefined && !deps.signal.aborted && !someoneWrote(settledEntries) && !(await atCap());
            // A continue on the record whose turn no claim saw end (a runner lost between a CLI's record and its send, or
            // during its turn) is sent by this claim, under the same request id, so it is written once; one whose turn an
            // earlier claim saw end is had (continueRan, read as this claim found the record), answered or not.
            const unsent = !continueSent && stopNow === undefined && !deps.signal.aborted && continueWritten(settledEntries) && !continued(settledEntries);
            if (unsent || (silent && !continueSent && !continued(settledEntries))) {
              turn = sendContinue();
              continue;
            }
            // The output contract: an answer whose last json block misses the agent's output schema is asked again, once,
            // in the same session, never a second time (outputRetried reads the record, so a later claim does not ask
            // either), and not once the run is wrapping up at its cap (the room left is its answer's, and a retry that
            // could not fit would park the run for the retry's sake). The run's result then says why (output_error).
            // A cut answer is not asked again: what a retry would ask for is the same long answer, which the limit would cut
            // again. One that misses the schema is served with why (output_error) beside its cut. No answer is not asked
            // for its json: it has none yet (the continue above asks for the answer).
            const miss = empty || cut || blankCut || limitCut || spec.outputSchema === undefined || outputRetrySent || outputRetried(settledEntries) ? undefined : outputMiss(lastAnswerText(settledEntries), spec.outputSchema);
            if (miss !== undefined && !(await wrapUp())) {
              turn = sendOutputRetry(miss);
              continue;
            }
            data = cut ? { state: "failed", summary: cut, cause: "limit", stop: CAP_CUT, ...(answerCut?.outputTokens !== undefined ? { outputTokens: answerCut.outputTokens } : {}) } : blankCut ? { state: "failed", summary: cutWords(blankCut), cause: "limit", stop: blankCut.by === "cap" ? CAP_CUT : OUTPUT_LIMIT, ...(blankCut.outputTokens !== undefined ? { outputTokens: blankCut.outputTokens } : {}) } : limitCut ? { state: "ended", stop: OUTPUT_LIMIT, ...(limitCut.outputTokens !== undefined ? { outputTokens: limitCut.outputTokens } : {}) } : silent ? { state: "failed", summary: NO_ANSWER_WORDS, cause: "no_answer" } : { state: "ended" };
          }
          break;
        }
        // No turn is sent after this one: a message from here on waits for the run's end (steer).
        turnsOver = true;
        if (parkOn !== undefined) return await parkOnAsk(harness, root, gate, parkOn);
        // A person who holds the run's desktop or phone keeps it (#2134): the run's end, and its computer's release after
        // it, wait for the hand-back or the hold's idle bound, the Timeline saying why. A stop ends the run stopped at
        // once, and a lost claim or a closing runner leaves it for the next claim, as during the end-of-run step.
        if (computerNow) {
          const aborted = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
          // Until the run returns: a steer after the hand-back would start a turn its end then cuts, too.
          handingBack = true;
          await computerNow.heldAtEnd(Promise.race([stopping, aborted, harness.closed]));
          // Set by stop() during the wait: read past the narrowing TypeScript did before it.
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted) return await interrupted(cut?.kind ?? "its claim's signal aborted");
        }
        // A held computer stays the owner's after the agent's end, for their checks: the run's end, and its computer's
        // release after it, wait for the owner's release or the hold's lapse. A person's stop keeps waiting (writeEnd), the
        // run then ending stopped; a cancel ends it at once, and a lost claim leaves it for the next claim.
        if (heldNow) {
          const aborted = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
          handingBack = true;
          const waited = await heldNow.heldAtEnd(Promise.race([stopping, aborted, harness.closed]));
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted || waited === "cut") return await interrupted(cut?.kind ?? "its claim's signal aborted");
        }
        // A stop or cancel the runner handed on as the turn was failing (it hands rows on as they are written) is taken by
        // this end, which is the stop's own: with the turn's failure the end, its row would be handed on and never taken.
        const failingStop = data.state === "failed" ? (loopStop.snapshot.reason as StopReason | undefined) : undefined;
        if (failingStop?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(failingStop.cancel), [failingStop.commandId], await cutRows(claim, spec, "stopped"));
        // The end-of-run step, once, before the end: its rows ride in the end commit. A stop or a lost claim during it
        // writes no end of the job's (a person's stop ends the run stopped; a lost claim leaves it for the next claim).
        // The run's status is how its job's own turn ended (`data`), whatever the step spends after it: learning spend that
        // takes the run past its cap is the learning's (askEndOfRun reads overCap after each of its turns), never the run's.
        // That end is kept before the step's first ask, so a claim that finds its turn open ends the run on it (jobEndKept).
        // Kept with its time: from then on every reader serves it, and the run's end is written at it (writeEnd `keptAt`).
        if (!lookingBack && !feedbackNow) keptAt = await keepJobEnd(harness, root, spec, data, failedWith);
        // A cut answer (OUTPUT_LIMIT) ends the run on an answer it did not finish: its learning reads it failed, as every
        // route does, so it compiles nothing and counts toward no compile (learn/compile.ts completedRun).
        const step = await endOfRunStep(claim, spec, data.state === "failed" || data.stop === OUTPUT_LIMIT ? "failed" : "completed", overCap, keptAt);
        // A stop or cancel the runner took during the step (one that raced the read refusing it, its row written while the
        // run still read as going on) cuts the look-back alone: the run ends on its job's end, the row taken by that end.
        // A step that runs always has its job's end kept (`keptAt`), so a stop there never ends the run stopped.
        if (step.kind === "stopped") return await writeEnd(harness, root, gate, data, [step.commandId], await cutRows(claim, spec, "stopped-looking"), failedWith, keptAt);
        if (step.kind === "interrupted") return await interrupted(loopStop.snapshot.reason?.kind ?? "its claim's signal aborted");
        return await writeEnd(harness, root, gate, data, [], step.also, failedWith, keptAt);
      }
    } catch (error) {
      if (gate?.sealed || deps.signal.aborted) return await interrupted("its claim's signal aborted");
      // A store fault a retry can mend (store/fault.ts: a deadline, a lock, a lost connection, here or wrapped in pi's
      // SessionFailed) writes no end: thrown as it is, its runner hands the run back to resume from its journal, under the
      // turn's budget of such resumes (runner.ts storeFaulted), and ends it there in the store's words.
      if (storeFault(error) === "transient") throw error;
      // A failure with no end written yet. While the journal still takes a commit, the run's end is written with why (the
      // run patch in that commit), so the journal and the live view read it failed too. A parked run brought back is never
      // failed by its resume: thrown, it stays parked and is tried again after a backoff, as is any failure whose end could
      // not be written (pi's Harness could not open): the runner stores that one failed with why. Returning "failed" with
      // no end would leave it running, released and claimed again at once.
      if (claim.from !== "parked" && harness && root && gate && !gate.sealed) {
        // Why, cut of every secret the runner holds (said): it is stored in the end and the row.
        const ended = await writeEnd(harness, root, gate, { state: "failed", summary: said(error), cause: failureOf(error) }, [], specNow ? await cutRows(claim, specNow, "faulted") : []).catch(() => undefined);
        if (ended) return ended;
      }
      throw error;
    } finally {
      deps.signal.removeEventListener("abort", signalAbort);
      held?.detach();
      computerNow?.detach();
      computerNow = undefined;
      heldNow = undefined;
      channelNow = undefined;
      handingBack = false;
      reflecting = false;
      learningRefused = undefined;
      deps.live?.(() => undefined);
      // A tool host's beforeRelease, when no end or park let it go first (a shutdown, a lost claim): the Harness still open.
      // A restart within the claim is no release. What it writes after a lost claim is refused by the fence, as any write.
      await releaseHost(harness);
      await closeSession();
    }
  }

  /** The gate before a call's intent: the kernel's beforeIntent point, then allow, deny, or ask (answered, or park).
   *  `wrapUp`: once the run has taken its share of the cap, the words every call the model makes is refused in (wrapUpText),
   *  each refusal kept on the run (wrapUpRefusal).
   *  `beforeAsk`: what goes on the record of a call the gate asks about, before its ask is written or read (a CLI's call
   *  through its tool bridge: its start, marked parked, so its row shows while it waits and reads before its approval).
   *  `answered`: the gate's answer the call was given already, asked with the same counts and approvals (serveFirst's,
   *  before anything was written): the call goes on it, and the gate is not asked about it again. */
  function preIntentGate(spec: AdapterRunSpec, hooks: KernelHooks, wrapUp: (callId: string) => Promise<string | undefined>, beforeAsk?: (call: PreIntentCall) => Promise<void>, answered?: GateAnswer) {
    // The claim's first call it asks about (gateCall): its gate marked whole (loop.gate), and each of its parts by `part`.
    const gated = async (call: PreIntentCall, part: (step: string, startedAt: number) => void): Promise<PreIntentAnswer> => {
      if (projectWork.closed) return { deny: "The project is finishing its checkpoint; no new call can start." };
      // An MCP tool is asked about by its catalog name (`mcp:<server>/<tool>`), as its settings and its card name it.
      const tool = mcp?.catalogOf(call.tool) ?? call.tool;
      const kernelCall: ToolCall = { callId: call.callId, tool: tool as never, args: call.args };
      const intentAt = stepNow();
      await hooks.beforeIntent(kernelCall);
      part("loop.gate.intent", intentAt);
      // The cap's wrap-up, the same way: once the run has taken its share of the cap, every call the model makes is refused
      // in its fixed words, and the model answers from what it has. A call a running tool makes is that tool's, let through.
      const wrapUpFrom = stepNow();
      const wrapUpDeny = call.nested !== true ? await wrapUp(call.callId) : undefined;
      part("loop.gate.wrap_up", wrapUpFrom);
      if (wrapUpDeny !== undefined) return { deny: wrapUpDeny };
      // A catalog tool the run will not send now (a monid endpoint off for its provider's long rate limit:
      // ClaimMcp.refusalOf) is refused in its words before the gate is asked, so no one is asked to approve a call that
      // would not be sent.
      const off = mcp?.refusalOf?.(tool);
      if (off !== undefined) return { deny: off };
      // A CLI bridge's call run again after an attempt that may have been sent: its refusals say so (RAN_UNKNOWN).
      const replayed = call.replayed === true;
      // A nested call the approved card over it named runs on that approval (below): the gate counts it among those that
      // run now (cardedOf), so a tool quota keeps its slot before it runs.
      const specAt = stepNow();
      const given = answered ?? (await spec.gate?.(kernelCall, { ...(replayed ? { replayed } : {}), ran: ranOf, approved: call.nested === true ? cardedOf(spec, tool) : approvedOf })) ?? "allow";
      part("loop.gate.spec", specAt);
      // An ask with its card's own fields (a learned workflow's MCP actions set to ask, each with its arguments' shape), or
      // with the reason a call its setting allows asks anyway (`because`).
      const shown = typeof given === "object" && "ask" in given ? given.ask : undefined;
      const because = typeof given === "object" && "ask" in given ? given.because : undefined;
      let decision = shown ? ("ask" as const) : (given as Exclude<GateAnswer, { readonly ask: unknown }>);
      // A call nested in a learned_workflow call a person approved, of an MCP tool that call's card named: its ask is
      // answered by that approval, as the card they saw named it (never one built again now). An ask with a reason the
      // card never showed (`because`: a tool quota's ask, its tool's own) asks for itself, and so does any other.
      if (call.nested === true && decision === "ask" && because === undefined && learnedApprovedTools(await approvedCardOver(call.callId, spec.gate?.askedAs?.(LEARNED_WORKFLOW_TOOL) ?? LEARNED_WORKFLOW_TOOL)).has(tool)) decision = "allow";
      // Asked about by the name the gate gives (its settings key, as main's pending approval is named), else the call's own;
      // an MCP call by its catalog name (tool) either way, never pi's wire name, and so are its call and its price.
      // A script's computer op is asked about by the tool it is held to (RunGate.askedAs with its arguments: bash for its
      // shell, write or read for its files).
      const asked = spec.gate?.askedAs?.(tool, call.args) ?? tool;
      // A call a person was asked about and has not answered, refused now because its tool is set to deny (a bare "deny",
      // or the gate's own words for it): the deny answers the ask first (deniedBySetting), a deny of theirs standing. The
      // model reads the gate's words (main's, from refusal-words.ts) either way.
      // The ask is read first: it is the claim's one journal read, the setting a store read.
      if (decision !== "allow" && decision !== "ask" && spec.gate && (await askStands(call.callId)) && (decision === "deny" || (await spec.gate.permission?.(tool)) === "deny")) {
        const answer = await deniedBySetting({ ...call, tool }, asked);
        if (answer === "park") return { park: true };
        if (answer.by !== "setting") return { deny: deniedText(asked, answer.note) };
      }
      if (typeof decision === "object") return { deny: decision.deny };
      if (decision === "deny") return { deny: setToDenyText(asked, undefined, "server", replayed ? "unknown" : "no") };
      // A call a person was asked about and has not answered, its setting at allow now: the setting answers the ask
      // (allowedBySetting), and the call runs without asking the person again.
      const bySetting = decision === "allow" && !!spec.gate && (await askStands(call.callId));
      // While pi's park waits for the calls already running beside it (siblingsSettled), no new one starts: it is held as the
      // parked call is, its intent never stored, and asked again on the resume. A call a running tool makes is that tool's,
      // let through.
      if (decision === "allow" && !bySetting && parkPending && call.nested !== true) return { park: true };
      if (decision === "allow" && !bySetting) return "allow";
      // The card shows the call's input, and beside it what the gate says the call would do that the person approves too
      // (a learned workflow's MCP actions set to ask: the gate's `ask`).
      const args = cardOf(tool, shown, call.args);
      // The call on the record before its ask (beforeAsk), with the input its model gave it.
      await beforeAsk?.(call);
      // Its price on the card: a catalog tool's (an MCP tool's, a monid endpoint's pinned price), else none.
      const price = mcp?.priceOf(tool) ?? null;
      // Marked destructive when the tool is, or when any MCP tool the one allow lets run is (the card's `mcp_calls`, a
      // learned workflow's MCP actions set to ask): that allow takes the second confirm too.
      const destructive = [asked, ...learnedApprovedTools(shown)].some((name) => mcp?.effectOf(name) === "destructive");
      const card = { ...call, tool, args, ...(because !== undefined ? { because } : {}) };
      const answer = bySetting ? await allowedBySetting(card, price, asked) : await answerOf(card, price, asked, destructive);
      if (answer === "park") return { park: true };
      if (answer.approved) return "allow";
      return { deny: replayed ? refusedText(asked, answer.note?.trim() ? answer.note : undefined, "unknown") : deniedText(asked, answer.note) };
    };
    return async (call: PreIntentCall, _hookContext: Context): Promise<PreIntentAnswer> => {
      if (call.nested !== true) gateCall ??= call.callId;
      const marking = call.callId === gateCall && !marked.has("loop.gate");
      const at = stepNow();
      const answer = await gated(call, marking ? markOnce : () => {});
      if (marking) {
        markOnce("loop.gate", at);
        if (answer === "allow") gateAllowedAt = stepNow();
      }
      return answer;
    };
  }

  /** The card a person approved for the learned_workflow call that `callId` (`<outer>/<key>`, its key never holding a
   *  "/") is nested in: the ask journaled under that call's own id, answered with an allow. Keyed to that one call, so a
   *  card approved for any other call (an earlier call of the same workflow among them) never passes it. None when its
   *  outer call was not asked as learned_workflow, or its ask was denied or not answered. */
  async function approvedCardOver(callId: string, learnedAs: string): Promise<unknown> {
    const at = callId.lastIndexOf("/");
    if (at <= 0) return undefined;
    const outer = callId.slice(0, at);
    const conversation = await harness!.root(context);
    const entries = await entriesOf(gate!.journal, conversation.id, context);
    const ask = findData<AskData>(entries, KINDS.ask, (data) => data.callId === outer);
    const answer = ask && findData<AnswerData>(entries, KINDS.answer, (data) => data.callId === outer);
    return ask?.tool === learnedAs && answer?.approved === true ? ask.args : undefined;
  }

  /** Whether the call `callId` of `tool` runs on a person's approval: its own (approvedOf), or that of the
   *  learned_workflow call it is nested in, whose approved card named `tool` (approvedCardOver), which lets it run
   *  (preIntentGate, servedNested). A call that asks for a reason of its own (`reasoned`) runs on its own approval
   *  alone. */
  function cardedOf(spec: AdapterRunSpec, tool: string): (callId: string, reasoned?: boolean) => Promise<boolean> {
    return async (callId, reasoned) => (await approvedOf(callId)) || (reasoned !== true && learnedApprovedTools(await approvedCardOver(callId, spec.gate?.askedAs?.(LEARNED_WORKFLOW_TOOL) ?? LEARNED_WORKFLOW_TOOL)).has(tool));
  }

  /** An ask's answer: one in the journal stands; else the approve or deny the runner hands over on a resume; else ask and
   *  park (the ask entry with the run parked, in one commit). The ask is main's approval card: the call's input, when it
   *  was asked and its `price`; asked again on a resume, it is the same request. */
  async function answerOf(call: AskedCall, price: ApprovalPrice | null, asked: string = call.tool, destructive = mcp?.effectOf(asked) === "destructive"): Promise<AnswerData | "park"> {
    const [on, theGate] = [harness!, gate!];
    const conversation = await on.root(context);
    const entries = await entriesOf(theGate.journal, conversation.id, context);
    const first = findData<AskData>(entries, KINDS.ask, (data) => data.callId === call.callId);
    if (first) askedCalls.add(call.callId);
    const known = findData<AnswerData>(entries, KINDS.answer, (data) => data.callId === call.callId);
    if (known) return known;
    // The ask names the call as the person is asked about it (`asked`: its settings key), so every reader of the ask (the
    // run's pending approval, its approval row, an "always" answer pinned by it) has the one name main gives it.
    // An MCP tool its run's pin marks destructive (ClaimMcp.effectOf), or a call whose allow covers one (`destructive`):
    // its card asks a second confirm of an allow.
    const ask: AskData = first ?? { callId: call.callId, tool: asked, args: call.args ?? null, ...(call.because !== undefined ? { because: call.because } : {}), requestedAt: isoNow(), price, ...(destructive ? { destructive: true as const } : {}) };
    const parkLands = () => {
      closeParkAdmission(theGate);
      return landEntry(conversation, KINDS.ask, ask, { run: { state: "parked" } }, on, theGate);
    };
    if (first === undefined) {
      // Asked and parked; or held as the parked call is, when another call of the round parked the run first.
      if (await parkLands()) {
        parkedCalls.add(call.callId);
        parked();
      }
      return "park";
    }
    for (;;) {
      const row = inbox.find((command) => (command.kind === "approve" || command.kind === "deny") && approvalOf(command) === call.callId);
      if (row) {
        inbox.splice(inbox.indexOf(row), 1);
        const approved = row.kind === "approve";
        const data: AnswerData = { callId: call.callId, approved, decision: approved ? "allow" : "deny", answeredAt: isoNow(), ...noteOf(row), ...((row.body as { by?: unknown } | null)?.by === "message" && !approved ? { by: "message" as const } : {}) };
        if (!(await landEntry(conversation, KINDS.answer, data, { take: [row.id] }, on, theGate))) return "park";
        return data;
      }
      if (loopStop.snapshot.reason) return "park";
      // No answer for this call came with the claim's first delivery (a steer woke the run, or the row that woke it named
      // no waiting call and was refused): the call is asked again and the run parks on it, so it never waits here
      // holding the claim while it reads running.
      if (delivered || refusals > 0) {
        if (await parkLands()) {
          parkedCalls.add(call.callId);
          parked();
        }
        return "park";
      }
      await new Promise<void>((resolve) => (wakeInbox = resolve));
    }
  }

  /** Commits the root's entry of `kind`, staging `staged` with it. False when the journal is sealed first (another call
   *  of the round parked the run): nothing landed, and the expectation's failure is no one's to wait on. */
  async function landEntry(conversation: { readonly id: ConversationId }, kind: string, data: AskData | AnswerData, staged: Parameters<Gate["expect"]>[1], on = harness!, theGate = gate!): Promise<boolean> {
    const landed = theGate.expect(writesEntry(kind, (entry) => entry.callId === data.callId), staged);
    // A seal while the commit is in flight fails it before it is awaited: handled here, read by the await below.
    landed.catch(() => undefined);
    try {
      await on.commit((tx) => tx.appendEntry(conversation.id, { kind, data: data as unknown as JsonValue }), context);
      await landed;
      return true;
    } catch (error) {
      if (theGate.sealed) return false;
      throw error;
    }
  }

  /** The answer to an ask a person was shown and has not answered, once its tool's setting reads allow: the setting
   *  answers it. The ask closes with an allow row of its own (by "setting": "Allowed by the tool's setting"), the call
   *  runs, and the person is never asked again. A person's answer already in the inbox for the call stands over it when it
   *  is a deny; an allow of theirs is taken with the setting's answer, so no row is left untaken. */
  async function allowedBySetting(call: AskedCall, price: ApprovalPrice | null, asked: string): Promise<AnswerData | "park"> {
    // Decided only once the claim's stored commands are with the loop (deps.delivered): pi's recovery starts tool tasks while
    // the session opens, before command() can put a person's stored deny into the inbox, and the setting must not win over it.
    await (deps.delivered ?? Promise.resolve());
    const row = inbox.find((command) => (command.kind === "approve" || command.kind === "deny") && approvalOf(command) === call.callId);
    if (row?.kind === "deny") return answerOf(call, price, asked);
    const conversation = await harness!.root(context);
    const data: AnswerData = { callId: call.callId, approved: true, decision: "allow", answeredAt: isoNow(), by: "setting" };
    if (row) inbox.splice(inbox.indexOf(row), 1);
    if (!(await landEntry(conversation, KINDS.answer, data, { take: row ? [row.id] : [] }))) return "park";
    // A call whose ask stands (askStands): a person was asked about it.
    askedCalls.add(call.callId);
    return data;
  }

  /** The answer to an ask a person was shown and has not answered, once its tool's setting reads deny: the deny answers it
   *  (by "setting"), so its rows say it was refused for that deny and the run's end never reads it withdrawn. A person's
   *  allow already in the inbox for the call is taken with it and kept as the allow the deny overrode (`superseded`); a
   *  deny of theirs stands, answered as any (answerOf). */
  async function deniedBySetting(call: PreIntentCall, asked: string): Promise<AnswerData | "park"> {
    // As allowedBySetting: decided only once the claim's stored commands are with the loop.
    await (deps.delivered ?? Promise.resolve());
    const row = inbox.find((command) => (command.kind === "approve" || command.kind === "deny") && approvalOf(command) === call.callId);
    if (row?.kind === "deny") return answerOf(call, null, asked);
    const conversation = await harness!.root(context);
    const answeredAt = isoNow();
    const data: AnswerData = { callId: call.callId, approved: false, decision: "deny", answeredAt, by: "setting", ...(row ? { superseded: { decision: "allow" as const, answeredAt } } : {}) };
    if (row) inbox.splice(inbox.indexOf(row), 1);
    if (!(await landEntry(conversation, KINDS.answer, data, { take: row ? [row.id] : [] }))) return "park";
    return data;
  }

  /** Whether a person was asked about this call and has not answered yet (an ask in the journal, no answer): its card is
   *  theirs, so the call waits for that answer (answerOf) even when its tool's setting reads allow by now, and runs on
   *  their allow, its rows reading so. Let through on the setting alone, it ran with its ask unanswered, which the run's
   *  end reads withdrawn: its rows said "Not run: the run ended while it waited" of a call that ran. A deny set since still
   *  refuses it first. Read from the journal once a claim: an ask written later in the claim parks it, and an answer
   *  written later is read by answerOf itself. */
  /** The calls of `tool` the run's journal shows now (toolCalls): run to a good end, and every one with a result. Read
   *  over every agent conversation of the run (agentEntriesOf): the root's and each subagent's, so a child's calls count
   *  on the claim after a pause as on the one they ran in. */
  async function ranOf(tool: string | ((name: string, args: unknown) => boolean)): Promise<ToolCalls> {
    return toolCalls(await agentEntriesOf(gate!.journal, context), tool);
  }

  /** Whether a person approved the call `callId`, as answerOf reads it: its answer in the journal stands; else the
   *  approve or deny for it among the claim's commands (read once they are all with the loop, deps.delivered), which
   *  answerOf takes next. */
  async function approvedOf(callId: string): Promise<boolean> {
    const conversation = await harness!.root(context);
    const known = findData<AnswerData>(await entriesOf(gate!.journal, conversation.id, context), KINDS.answer, (data) => data.callId === callId);
    if (known) return known.approved;
    await (deps.delivered ?? Promise.resolve());
    return inbox.find((command) => (command.kind === "approve" || command.kind === "deny") && approvalOf(command) === callId)?.kind === "approve";
  }

  async function askStands(callId: string): Promise<boolean> {
    standing ??= (async () => {
      const conversation = await harness!.root(context);
      const entries = await entriesOf(gate!.journal, conversation.id, context);
      const answered = new Set(entries.filter((entry) => entry.kind === KINDS.answer).map((entry) => (entry.data as unknown as AnswerData).callId));
      return new Set(entries.filter((entry) => entry.kind === KINDS.ask).map((entry) => (entry.data as unknown as AskData).callId).filter((id) => !answered.has(id)));
    })();
    // A read that failed (a seal while it ran) is read again by the next call, never kept.
    const read = standing;
    return (await read.catch((error: unknown) => {
      if (standing === read) standing = undefined;
      throw error;
    })).has(callId);
  }

  /** A call parked from inside its run (a rerun asked again): held unrun until its signal aborts (the pass ends on the
   *  park), then thrown, so nothing of it is answered in this pass. */
  function heldUntilAborted(signal: AbortSignal): Promise<never> {
    return new Promise<never>((_, reject) => {
      if (signal.aborted) return reject(new Error("parked"));
      signal.addEventListener("abort", () => reject(new Error("parked")), { once: true });
    });
  }

  /** Whether a call of this run waits for the answer `approval` names: asked, and not answered yet. `later` when this
   *  claim can no longer say: its Harness never opened, or its pass is parking, ending or stopping (the journal sealed,
   *  closeSession closing the Harness behind the seal). The row is left untaken and the run's next claim checks it, as a
   *  steer that comes as the run parks is (#2292: the read went through the closed Harness and threw). */
  async function waitsFor(approval: string | undefined): Promise<boolean | "later"> {
    if (approval === undefined) return false;
    await Promise.race([ready, (loopStop.snapshot.settled ?? new Promise<never>(() => {})).then(() => undefined, () => undefined)]);
    const [theGate, theHarness] = [gate, harness];
    if (!theGate || !theHarness || theGate.sealed || parkPending) return "later";
    try {
      const conversation = await theHarness.root(context);
      const entries = await entriesOf(theGate.journal, conversation.id, context);
      const asked = findData<AskData>(entries, KINDS.ask, (data) => data.callId === approval) !== undefined;
      return asked && findData<AnswerData>(entries, KINDS.answer, (data) => data.callId === approval) === undefined;
    } catch (error) {
      // Sealed while it read: closeSession seals, then closes the Harness the read went through.
      if (theGate.sealed) return "later";
      throw error;
    }
  }

  async function reportHeld(session: Harness, conversationId: ConversationId): Promise<void> {
    held?.detach();
    held = undefined;
    if (!deps.live) return;
    const report = heldReporter(deps.live);
    const observation = (await session.observeDoc(LiveDoc as never, conversationId, {
      advance: (call: { kind: string; value?: unknown; retired?: boolean }) => {
        try {
          if (call.kind === "value") report(call.retired ? undefined : call.value);
        } catch {
          deps.live?.(() => undefined);
        }
      },
      end: () => undefined,
    } as never, context)) as { value?: unknown; detach(): void } | undefined;
    if (!observation) return;
    held = observation;
    report(observation.value);
  }

  /** An interrupted end (a lost claim, a shutdown, the Session closed): the journal sealed first, so nothing written after
   *  reaches the store, then the adapter's interrupt() (where a CLI adapter stops its process), bounded; the session's
   *  close() follows in run()'s finally. */
  async function interrupted(reason: string): Promise<LoopEnd> {
    gate?.seal(new Interrupted(reason));
    if (session) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([session.interrupt().catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]);
      clearTimeout(timer);
    }
    return { state: "interrupted" };
  }

  /** The run parks on its question to the person (ask_person ended its turn), nothing open for them meanwhile: a
   *  KINDS.personAsked entry naming that call carries the run patch to "parked" (as the cap park commits its pause on a
   *  budget entry), so the runner leaves it for the person's message and never claims it again with nothing to answer; the
   *  reader passes the entry over, and input_required with its question is the view's to read (the same
   *  endedOnTurnEndingTool rule, over the ask_person call pi wrote). First write wins, so a second claim finding it does
   *  not write it again. Then the cap park's move: the claim released, nothing more booked. The person's reply arrives as
   *  the run's next user message and resumes it on the next claim, as on main: the ask_person tool result stays what pi
   *  wrote, so nothing is re-asked or re-billed. The summary is plain words, never the question. */
  async function parkOnAsk(on: Harness, conversation: Conversation, theGate: Gate, callId: string): Promise<LoopEnd> {
    parkingOnAsk();
    closeParkAdmission(theGate);
    const parkedAt = theGate.expect(writesEntry(KINDS.personAsked, (entry) => entry.callId === callId), { run: { state: "parked", summary: ASK_PERSON_WAITING } });
    parkedAt.catch(() => undefined);
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId } }), context);
    await parkedAt;
    return parkClaim(on, theGate, "answer");
  }

  /** A CLI's turn cut at its question to the person (TurnCut): its request after the question held, the turn is stopped
   *  (interrupt), the held request refused once the stop is under way, and the turn the session still reads open settled,
   *  as a host done with a stopped turn settles it. The turn reads completed, ended on the question, as pi's does. Bounded
   *  as a stop is: a turn that does not settle in time fails the run in words. */
  async function cutAtQuestion(theSession: AdapterSession, turn: Promise<unknown>, settleMs: number): Promise<TurnEnd> {
    const settling = (async () => {
      const stopped = theSession.interrupt().catch(() => {});
      askCut.done();
      await stopped;
      await turn.catch(() => undefined);
      if (theSession.state === "open_turn") await theSession.settleOpenTurn();
      return true as const;
    })().catch((error: unknown) => {
      console.warn(`[runner] the turn cut at its question did not settle: ${said(error)}`);
      return false as const;
    });
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([settling, new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), settleMs)))]);
    clearTimeout(timer);
    return settled ? { status: "completed" } : { status: "failed", error: `the turn did not stop at its question to the person within ${settleMs / 1000} s` };
  }

  /** The row's waiting summary of a wait in the claim, gone: its answer came by a way whose commit did not clear it. */
  async function notWaiting(on: Harness, theGate: Gate, conversation: Conversation, callId: string): Promise<void> {
    const cleared = theGate.expect(writesEntry(KINDS.personAsked, (data) => answersQuestion(data, callId)), { run: { summary: null } });
    cleared.catch(() => undefined);
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId, inClaim: true, answered: true } }), context);
    await cleared;
  }

  /** How the claim's turn ended when its session opened idle: a person's message the run took as a turn of its own (a
   *  wait's answer, a reopened run's follow-up, a parked question's answer: request ids commandRequest makes) that an
   *  earlier claim placed, whose turn this claim resumed, ends as that submission ended, never read as completed when it
   *  failed; with none such newest, completed, as before. */
  async function idleTurnOf(on: Harness, conversation: Conversation): Promise<TurnEnd> {
    // The newest input among its newest 10 submissions, over as many pages as they come in: a page holds fewer than
    // asked when its submissions are big.
    let last: SubmissionRecord | undefined;
    for (let seen = 0, cursor: unknown = undefined; seen < 10 && last === undefined; ) {
      const page = await gate!.journal.scanSubmissions({ conversationId: conversation.id, order: "descending" }, 10 - seen, cursor as never, context);
      last = page.items.find((submission) => submission.type === "input");
      if (page.next === undefined || page.items.length === 0) break;
      seen += page.items.length;
      cursor = page.next;
    }
    if (!last?.requestId?.startsWith(COMMAND_REQUEST_PREFIX)) return { status: "completed" };
    return turnOfRequest(on, conversation, last.requestId);
  }

  /** How the job's own turn ended (`data`, and a CLI's error answer `failedWith`), as this claim decided it, kept on the
   *  root before the end-of-run step asks its first turn (KINDS.jobEnd), for a run with a step to ask (its spec's endOfRun).
   *  Kept with its time, now, which it answers; with no step to ask, nothing is kept. */
  async function keepJobEnd(on: Harness, conversation: Conversation, spec: AdapterRunSpec, data: EndData, failedWith: string | undefined): Promise<number | undefined> {
    if (!spec.endOfRun) return undefined;
    const kept = jobEndOf(data, failedWith, now());
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.jobEnd, data: kept as unknown as JsonValue }), context);
    return kept.endedAt;
  }

  /** A job's end as KINDS.jobEnd keeps it: its summary cut of every secret the runner holds, as every summary is when
   *  served. */
  function jobEndOf(data: EndData, failedWith: string | undefined, endedAt: number): JobEndData {
    const end = data.summary !== undefined ? { ...data, summary: deps.redact(data.summary) } : data;
    return { end, ...(failedWith !== undefined ? { failedWith } : {}), endedAt };
  }

  /** The job's end for a claim that found the end-of-run turn open (lookingBackOpen), or a grade's round (its steer's
   *  taking kept it): the newest one kept (a follow-up's round keeps its own), never worked out again. */
  async function jobEndKept(conversation: Conversation): Promise<JobEndData> {
    const kept = (await entriesOf(gate!.journal, conversation.id, context)).filter((entry) => entry.kind === KINDS.jobEnd).at(-1);
    if (!kept) throw new Error("the end-of-run turn is open, but the job's end was never kept before it");
    return kept.data as unknown as JobEndData;
  }

  /** How the turn of the root's submission `requestId` ended (a steer of the idle session, which no session tracks). */
  async function turnOfRequest(on: Harness, conversation: Conversation, requestId: string): Promise<TurnEnd> {
    const found = await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), context);
    if (!found) {
      await on.waitForIdle(context);
      return { status: "completed" };
    }
    const submission = await on.submission(found.id, context);
    // Never on the claim's signal (durableWait): an abort while it registers is this wait's rejection, never one unhandled.
    const record = submission ? await durableWait((at) => submission.wait(at), context) : undefined;
    return { status: !record || record.status === "done" ? "completed" : "failed" };
  }

  /** The run waits in its claim on the person's answer to its question (ask_person `callId` ended its turn) when a tool
   *  host keeps something open for them meanwhile (HostLifecycle.personWait: the browser's session, whose live view the
   *  person may watch or take over, and whose page the agent goes on from), as the browser's hand-over waits in the claim.
   *  Each host's hold holds the person's time under the run's cap. The run reads input_required, waiting on the question,
   *  from its journal as a parked one does; its claim, its session and its viewer stay. The person's message is sent as the
   *  claim's next turn (steer, through `reopen`), the holds dropped as it is placed: the turn's end is what this gives. It
   *  gives "lapsed" when a hold can no longer stand before the answer is placed (the cap refused more of the person's time,
   *  or the session went), and the run parks on its question. Undefined when no host holds anything: the run parks. */
  async function waitInClaim(on: Harness, callId: string): Promise<{ next: Promise<TurnEnd | "lapsed"> } | undefined> {
    const holders = specNow?.lifecycle?.personWait ?? [];
    await options.beforePersonWait?.();
    if (!session || !gate || gate.sealed || !root) return parkingOnAsk();
    if (!holders.length || leftForNextTurn) {
      // Nothing to hold open, or a message of this claim is left for the run's next turn (steer), so none, the answer
      // included, would reach the wait: the run parks, unless the answer already came, between the question's turn end
      // and here, placed as a steer of the idle session (steer): then its turn is the next, at once, never cut by the
      // park's seal.
      const early = idleSteer;
      idleSteer = undefined;
      if (early && (await early.placed)) return { next: turnOfRequest(on, root, early.requestId) };
      return parkingOnAsk();
    }
    // Set before anything else: an answer sent from here is the claim's next turn, never a steer into no turn.
    const [theSession, theGate, conversation] = [session, gate, root];
    const mine: { sent?: Promise<void>; placed?: () => void } = {};
    let placing: Promise<void> = new Promise<void>((resolve) => (mine.placed = resolve));
    reopen = mine;
    waitTurn = mine;
    // The wait as the journal has it: an earlier claim's (its start, so its bound never restarts), or none.
    const entries = await entriesOf(theGate.journal, conversation.id, context);
    const wait = questionWait(entries, callId);
    // The answer already came, between the question's turn end and here, placed as a steer of the idle session (steer):
    // its turn is the next, at once; the row's waiting summary goes.
    const early = idleSteer;
    idleSteer = undefined;
    if (early && (await early.placed)) {
      endWait(mine);
      if (wait.state === "open") await notWaiting(on, theGate, conversation, callId);
      return { next: turnOfRequest(on, conversation, early.requestId) };
    }
    const since = wait.since ?? now();
    for (const holder of holders) {
      const hold = await Promise.resolve().then(() => holder(on, callId, since)).catch((error: unknown) => {
        console.warn(`[runner] a tool host's person-wait failed: ${said(error)}`);
        return undefined;
      });
      if (hold) waitHolds.push(hold);
    }
    // Nothing held, and no answer placed meanwhile: the run parks.
    if (!waitHolds.length && !mine.sent) {
      endWait(mine);
      return parkingOnAsk();
    }
    // The wait's start, once, in the journal, with the row's waiting summary (the server tells run.needs_input by it).
    if (wait.since === undefined && !mine.sent) {
      const shown = theGate.expect(writesEntry(KINDS.personAsked, (data) => holdsQuestion(data, callId)), { run: { summary: ASK_PERSON_WAITING } });
      shown.catch(() => undefined);
      await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.personAsked, data: { callId, inClaim: true, at: since } }), context);
      await shown;
    }
    const next = new Promise<TurnEnd | "lapsed">((resolve, reject) => {
      let done = false;
      let lapsed = false;
      /** Ended by a message left for the run's next turn (endWaitNow), no hold having lapsed. */
      let cut = false;
      const finish = (value: Promise<TurnEnd> | "lapsed") => {
        if (done) return;
        done = true;
        if (value === "lapsed") {
          if (lapsed) for (const hold of waitHolds) hold.confirmed?.();
          // The run parks on its question (the turn loop's "lapsed"): the person's next message is the resume's.
          parkingOnAsk();
        }
        endWait(mine);
        resolve(value);
      };
      // A hold that lapses ends the wait, unless the person's answer is being placed: then the answer's turn stands.
      for (const hold of waitHolds) void hold.lapsed.then(() => {
        lapsed = true;
        if (!mine.sent) finish("lapsed");
      }, () => undefined);
      // So does a message left for the run's next turn (steer), the same way; one left while the wait was starting ends it
      // as soon as it holds. One left while an answer is placed (a message that waited for the run's first input is placed
      // off the runner's delivery, so the next row can arrive meanwhile) ends it once that answer is refused: no message
      // reaches the wait after it.
      endWaitNow = () => {
        cut = true;
        if (!mine.sent) finish("lapsed");
      };
      if (leftForNextTurn) endWaitNow();
      void (async () => {
        for (;;) {
          await placing;
          try {
            await mine.sent;
            return finish(theSession.turnEnd());
          } catch {
            // Not placed (the steer was refused): the next message may be.
            mine.sent = undefined;
            placing = new Promise<void>((resolve) => (mine.placed = resolve));
            if (lapsed || cut) return finish("lapsed");
          }
        }
      })().catch(reject);
    });
    return { next };
  }

  /** The session and its Harness closed behind the journal's seal: nothing they write after reaches the store. */
  /** The CLI's session closed, at most CLOSE_MS, before its run's end lets the claim go (writeEnd); closeSession then
   *  finds none to close. A message taken after it waits for the next claim, as one taken while the run stops does. */
  async function closeCliSession(): Promise<void> {
    const open = session;
    if (!open) return;
    session = undefined;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([open.close().catch(() => {}), new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]);
    clearTimeout(timer);
  }

  async function closeSession(): Promise<void> {
    gate?.seal(new Interrupted("the Session is closing"));
    endWait();
    // A request held at a cut turn goes with its session, refused, never left pending.
    askCut.done();
    const closing = Promise.all([session?.close().catch(() => {}), harness?.close(BACKGROUND_CONTEXT).catch(() => {})]);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closing, new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]);
    clearTimeout(timer);
    session = undefined;
    // The pass's MCP credentials go with it.
    mcp?.release();
    mcp = undefined;
    phaseNow = undefined;
    // The pass's resources go once nothing more is written through them (AdapterRunSpec.release), once each.
    // A park's keeps the run's computer (keepAtPark).
    const release = releaseNow;
    const parked = parkedNow;
    releaseNow = undefined;
    parkedNow = undefined;
    await release?.(parked ? { parked } : {}).catch((error: unknown) => console.warn(`[runner] its run's release failed: ${said(error)}`));
  }

  /** What a round's first ask kept, read before the hook can skip or close its resumed turn: the CLI's record, or pi's
   *  durable root entry. A different round's snapshot never prices this one. */
  async function keptOf(claim: Claim): Promise<(round: number) => EndOfRunKept | undefined> {
    const record = cliRecord;
    const entries = !record && gate && root ? await entriesOf(gate.journal, root.id, context) : [];
    return (round) => {
      const requestId = reflectRequestId(claim.runId, false, round);
      if (record) return record.keptOf(requestId);
      const first = entries.find((entry) => entry.kind === KINDS.endOfRunKept && (entry.data as { requestId?: unknown } | undefined)?.requestId === requestId);
      const kept = (first?.data as { kept?: unknown } | undefined)?.kept;
      return kept && typeof kept === "object" && !Array.isArray(kept) ? kept as EndOfRunKept : undefined;
    };
  }

  /** The end-of-run step (its spec's endOfRun; none without one), asked once: the rows to stage with the end; `stopped` when a person's stop
   *  came during it; `interrupted` when the claim was lost or the runner is closing (no end is written, and the next claim
   *  asks it again). A step that throws on its own writes the end without rows: the run's end never waits on it. `over`:
   *  the claim's overCap, read after each turn the step asks (askEndOfRun). */
  async function endOfRunStep(claim: Claim, spec: AdapterRunSpec, outcome: "completed" | "failed", over: () => Promise<string | undefined>, endedAt?: number): Promise<{ kind: "rows"; also: readonly AlsoRow[] } | { kind: "stopped"; commandId: number } | { kind: "interrupted" }> {
    const cut = (): { kind: "stopped"; commandId: number } | { kind: "interrupted" } | undefined => {
      const { reason: stopReason } = loopStop.snapshot;
      if (stopReason?.kind === "command") return { kind: "stopped", commandId: stopReason.commandId };
      if (stopReason || deps.signal.aborted) return { kind: "interrupted" };
      return undefined;
    };
    const step = spec.endOfRun;
    if (!step) return { kind: "rows", also: [] };
    if (!spec.agentId) throw new Error("the run's spec names no agent, so its end-of-run step cannot be asked");
    // Every request from here is learning's, between the step's asks too, until the claim ends (reflecting).
    reflecting = true;
    // The step's signal, as its contract says (loop-contract.ts EndOfRunTurn): aborted by what cuts askEndOfRun's turn, a
    // person's stop or cancel (stopAbort), a lost claim or a shutdown (deps.signal) and the session closing, so a request
    // the step sends of its own (a replay's grader, compare-end.ts) is cut with the run, never waited on.
    const closed = new AbortController();
    void harness?.closed.then(() => closed.abort(new Error("the Session closed")), () => closed.abort(new Error("the Session closed")));
    const signal = AbortSignal.any([deps.signal, stopAbort.signal, closed.signal]);
    try {
      const rows = await step({ runId: claim.runId, agentId: spec.agentId, claim, outcome, ...(endedAt !== undefined ? { endedAt } : {}), signal, ask: (prompt, opts) => askEndOfRun(claim, over, prompt, opts.deadlineMs, opts.again === true, opts.round ?? 1, opts.keep, opts.step), keptOf: await keptOf(claim) });
      // A replay's or a shadow's grader verdict (runner/compare-end.ts), on its root before its end: its metrics carry it
      // (workflow-first.ts pathMetrics), where the check and the audit read it.
      const on = harness;
      if (rows?.compared && !cut() && on) await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: KINDS.compared, data: rows.compared as unknown as JsonValue }), context);
      return cut() ?? { kind: "rows", also: rows?.also ?? [] };
    } catch (error) {
      return cut() ?? (console.warn(`[runner] ${claim.runId}: its end-of-run step failed: ${said(error)}`), { kind: "rows", also: [] });
    }
  }

  /** What a run cut before it could look back keeps beside its end (its spec's endOfRun with `cut`, never asking): a
   *  person's stop, before or during the end-of-run turn, or a fault. Bounded (CUT_STEP_MS): a step that reads a stalled
   *  store, or throws, keeps nothing, and the end is never held up by it. */
  async function cutRows(claim: Claim, spec: AdapterRunSpec, cut: "stopped" | "stopped-looking" | "faulted"): Promise<readonly AlsoRow[]> {
    const step = spec.endOfRun;
    if (!step || !spec.agentId) return [];
    const refuse = () => Promise.reject(new Error("a cut run's end-of-run step asks nothing"));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), CUT_STEP_MS)));
    try {
      const pending = async () => step({ runId: claim.runId, agentId: spec.agentId!, claim, outcome: "failed", cut, signal: deps.signal, ask: refuse, keptOf: await keptOf(claim) });
      const rows = await Promise.race([pending(), late]);
      if (rows === "late") {
        console.warn(`[runner] ${claim.runId}: its end-of-run step gave no answer within ${CUT_STEP_MS / 1000} s; the end is written without it`);
        return [];
      }
      return rows?.also ?? [];
    } catch (error) {
      console.warn(`[runner] ${claim.runId}: its end-of-run step failed: ${said(error)}`);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** What end-of-run turn `requestId` kept as it was first asked, for a harness that keeps its own record (pi): the first
   *  ask's `keep` on the run's root (KINDS.endOfRunKept), an earlier claim's when it asked first, else `keep`, written
   *  there now, before the turn's first request leaves. A CLI's record keeps it with the turn's prompt (answering). */
  async function keptOnRoot(on: Harness, journal: Gate["journal"], conversation: Conversation, requestId: string, keep: EndOfRunKept | undefined): Promise<EndOfRunKept | undefined> {
    const first = (await entriesOf(journal, conversation.id, context)).find((entry) => entry.kind === KINDS.endOfRunKept && (entry.data as { requestId?: unknown } | undefined)?.requestId === requestId);
    if (first) {
      const kept = (first.data as { kept?: unknown }).kept;
      return kept && typeof kept === "object" && !Array.isArray(kept) ? (kept as EndOfRunKept) : undefined;
    }
    if (!keep) return undefined;
    await on.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.endOfRunKept, data: { requestId, kept: keep } as unknown as JsonValue }), context);
    return keep;
  }

  /** The end-of-run turn: one more turn through the run's session, its request id one per round of the run (a repeat is
   *  answered from its submission, so a later claim never asks the model again; a follow-up's end is the next `round`,
   *  asked anew), its writes under work/.learning/ refused while it runs. `again`: its re-ask, a request of its own (one
   *  per round too). Aborted at `deadlineMs`. A stop or a lost claim cuts it: it throws, and the step sees why. `over`:
   *  the claim's overCap, read once the turn's booking settled. */
  async function askEndOfRun(claim: Claim, over: () => Promise<string | undefined>, prompt: string, deadlineMs: number, again = false, round = 1, keep?: EndOfRunKept, step?: string): Promise<EndOfRunAnswer> {
    if (!session || !harness || !gate || !root) throw new Error("the run's session is not open");
    const on = harness;
    const modelPass = bookingPass ?? modelPasses.get(gate)!;
    const conversation = root;
    const theSession = session;
    const requestId = reflectRequestId(claim.runId, again, round, step);
    const theRecord = cliRecord;
    let timer: NodeJS.Timeout | undefined;
    try {
      // A turn already answered (an earlier claim's) is read from its submission; a CLI's record answers one it already
      // wrote from it too, as pi does: its CLI is never asked twice.
      const prior = await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), context);
      const known = theRecord ? prior : undefined;
      // How this claim's turn ended; a turn answered before reads as its submission says.
      let turnStatus = "completed";
      // What the turn's first ask kept (`keep`), an earlier claim's when it asked first: every answer carries it.
      let kept = theRecord?.keptOf(requestId);
      const withKept = <T extends EndOfRunAnswer>(answer: T): EndOfRunAnswer => (kept ? { ...answer, kept } : answer);
      if (!known) {
        kept = theRecord ? await theRecord.answering(requestId, prompt, keep) : await keptOnRoot(on, gate.journal, conversation, requestId, keep);
        await theSession.send(prompt, { id: requestId });
        const turn = theSession.turnEnd();
        const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), deadlineMs)));
        const end = await Promise.race([turn, timeout, stopping.then(() => "stop" as const), on.closed.then(() => "closed" as const)]);
        if (end === "stop" || end === "closed") throw new Interrupted(loopStop.snapshot.reason?.kind ?? "the Session closed");
        if (end === "timeout") {
          await theSession.interrupt().catch(() => {});
          await on.waitForIdle(context).catch(() => {});
          await theRecord?.answered(requestId, prompt, "timed out");
          return withKept({ timedOut: true });
        }
        // The CLI's turn, as the submission pi's adapter writes: what the step reads next, one reader for both.
        turnStatus = end.status;
        await theRecord?.answered(requestId, prompt, end.status);
      }
      // A turn the cap rule refused a request of (this claim's, or the one a takeover found open: lookingBackOpen), at
      // learning's ceiling (capAdmitting), the run's key or its free-request limit, fails in the refusal's words: the
      // learning is dropped visibly (reflect-hook.ts CAP_REFUSAL: learning_bound), the run never parked.
      const capped = prior?.status === "done" ? undefined : learningRefused;
      if (capped) {
        learningRefused = undefined;
        return withKept({ failed: { code: "refused", message: capped.refuse } });
      }
      // The run's booked spend once this turn's settled (its cut requests at their worst case, an earlier claim's too): past
      // learning's ceiling (overCap reads capAdmitting while the run learns, never the run's cap), the turn fails in the
      // cap's words, and the learning is dropped as a refusal drops it (reflect-hook.ts CAP_REFUSAL: learning_bound), its
      // spend still booked. The run keeps the end its job's turn gave it.
      await bookingsSettled(modelPass);
      const passed = await over();
      if (passed) return withKept({ failed: { code: "refused", message: passed } });
      const record = await on.commit((tx) => tx.submissionByRequest(conversation.id, requestId), context);
      if (turnStatus !== "completed" || record?.status !== "done") return withKept({ failed: { code: "unanswered", message: "the end-of-run turn gave no answer" } });
      const answer = (await entriesOf(gate.journal, conversation.id, context)).find((entry) => entry.id === record.answer);
      return withKept({ ended: true, answer: answerText(answer) });
    } finally {
      clearTimeout(timer);
    }
  }

  /** The end's patch from the run's spec (AdapterRunSpec.endPatch), bounded (END_PATCH_MS): late or failing, the end says
   *  its cost and metrics are unknown (END_PATCH_UNKNOWN), and `repair` says which (EndRepair), for the runner to read
   *  them again after the end (end-repair.ts), with the spec's own metrics read (`metricsRead`). */
  async function endPatchOf(data: EndData): Promise<{ patch: Pick<EndData, "outcome" | "costUsd" | "costUpperBound" | "metrics">; repair?: EndRepair }> {
    const spec = specNow;
    if (!spec?.endPatch && !spec?.endCost) return { patch: {} };
    const bound = spec.endPatchTimer ?? REAL_TIMER;
    let timer: unknown;
    const late = new Promise<"late">((resolve) => (timer = bound.setTimeout(() => resolve("late"), END_PATCH_MS)));
    // What the end writes unknown for want of an answer (late, or failed every time), never for the booking's own rule.
    let costLate = false;
    let metricsLate = false;
    // The cost, read apart (AdapterRunSpec.endCost): a patch whose metrics run late or fail never takes it with them. A
    // read that fails is read again within the same bound (END_COST_TRIES): the stored cost is every reader's answer
    // (the list, the view, usage), so a null there is kept only when the booking could not be read at all.
    const endCost = spec.endCost;
    const cost = endCost
      ? readAgain(endCost, late, (error, tries, last) =>
          console.warn(last ? `[runner] its end's cost failed ${tries} times, last: ${said(error)}; the end is written with its cost unknown` : `[runner] its end's cost failed: ${said(error)}; read again`),
        ).then((answer): EndCost => {
          if (answer === "late") console.warn(`[runner] its end's cost gave no answer within ${END_PATCH_MS / 1000} s; the end is written with its cost unknown`);
          if (answer === "late" || answer === "failed") costLate = true;
          return answer === "late" || answer === "failed" ? { costUsd: null, costUpperBound: false } : answer;
        })
      : undefined;
    // A cut end's metrics keep its stop, which learning reads off the run's row (learn/compile.ts cutRun); metrics
    // unknown (null) or absent are left as they are.
    const stopKept = <T extends Pick<EndData, "metrics">>(answered: T): T => {
      const metrics = answered.metrics;
      return data.stop === OUTPUT_LIMIT && metrics !== null && typeof metrics === "object" && !Array.isArray(metrics) ? { ...answered, metrics: { ...metrics, stop: OUTPUT_LIMIT } } : answered;
    };
    const unknown = () => {
      metricsLate = true;
      if (!cost) costLate = true;
      return END_PATCH_UNKNOWN;
    };
    const patched = async (): Promise<Pick<EndData, "outcome" | "costUsd" | "metrics">> => {
      if (!spec.endPatch) return {};
      try {
        const patch = await Promise.race([spec.endPatch(data), late]);
        if (patch === "late") {
          console.warn(`[runner] its end's patch gave no answer within ${END_PATCH_MS / 1000} s; the end is written with its ${cost ? "metrics" : "cost and metrics"} unknown`);
          return unknown();
        }
        return patch ?? {};
      } catch (error) {
        console.warn(`[runner] its end's patch failed: ${said(error)}; the end is written with its ${cost ? "metrics" : "cost and metrics"} unknown`);
        return unknown();
      }
    };
    try {
      const [answered, read] = await Promise.all([patched(), cost]);
      const patch = stopKept(answered);
      const endPatch = spec.endPatch;
      // The same read of its metrics, made again by the runner after the end (end-repair.ts): its own bound is the runner's.
      const repair: EndRepair | undefined = costLate || metricsLate
        ? { cost: costLate, metrics: metricsLate, ...(metricsLate && endPatch ? { metricsRead: async () => stopKept(await endPatch(data, true)).metrics } : {}) }
        : undefined;
      return { patch: read ? { ...patch, ...read } : patch, ...(repair ? { repair } : {}) };
    } finally {
      bound.clearTimeout(timer);
    }
  }

  /** The run parked at its cap: its pending budget as an agentrun.budget entry, in one commit with the run parked in the
   *  cap's words (as the ask park's entry and state), and the loop ends parked: a raise row wakes it. `cause`: parked again
   *  at the cap on a resume, or at a refusal the turn ended on. */
  async function parkAtCap(on: Harness, conversation: Conversation, theGate: Gate, data: BudgetData, cause: "cap" | "refusal"): Promise<LoopEnd> {
    await pauseAtCap(on, conversation, theGate, data);
    return parkClaim(on, theGate, cause);
  }

  /** The run parked again at the pause it was woken from, which no raise of this claim answered: nothing is written (its
   *  budget entry and the row's words stand), and the release parks the row again (LoopEnd `again`). */
  async function parkAgain(on: Harness, theGate: Gate): Promise<LoopEnd> {
    closeParkAdmission(theGate);
    const end = await parkClaim(on, theGate, "cap");
    return end.state === "parked" ? { ...end, again: true } : end;
  }

  /** Waits, at most the spec's parkSiblingsMs (PARK_SIBLINGS_MS), until no call pi started beside a parked one is still
   *  running: a model call of the same answer (its assistant entry) past its stored intent. Each one's result is then on the
   *  journal before the park seals it, and the resume hands it to the model with the parked call's answer, never as a call
   *  cut short. Not waited on: a call held before its intent (the parked one, any held with it), the parked call itself
   *  when it was asked after its intent (a replay-safe rerun), and every call it is nested in (a script or a workflow node
   *  waiting on it), nor any call of another answer. A stop, a lost claim or a closed Harness ends the wait at once. Past
   *  the bound the seal cuts what still runs, as before, and the model reads it interrupted. pi's alone: a CLI's park
   *  (spec.record "loop") lets its claim go at once, and its resume settles a call that ended (resumeUnstartedCalls). */
  async function siblingsSettled(on: Harness, spec: AdapterRunSpec): Promise<void> {
    const until = Date.now() + (spec.parkSiblingsMs ?? PARK_SIBLINGS_MS);
    let over = false;
    let end: () => void = () => {};
    const ended = new Promise<void>((resolve) => (end = resolve)).then(() => {
      over = true;
    });
    // Its own listener on the claim's signal, taken off on every way out (settled, past the bound, sealed): a loop leaves
    // nothing on the signal it was lent. The stop and the Harness's close are promises, which hold nothing on it.
    const onAbort = () => end();
    if (deps.signal.aborted) end();
    else deps.signal.addEventListener("abort", onAbort, { once: true });
    void stopping.then(() => end());
    void on.closed.then(() => end(), () => end());
    try {
      while (!over && !gate?.sealed && Date.now() < until) {
        let tasks: Awaited<ReturnType<Harness["inspect"]>>["tasks"];
        try {
          ({ tasks } = await on.inspect(context));
        } catch {
          return;
        }
        if (siblingsRunning(tasks).length === 0) return;
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([ended, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, Math.min(SIBLINGS_POLL_MS, until - Date.now())))))]);
        clearTimeout(timer);
      }
    } finally {
      deps.signal.removeEventListener("abort", onAbort);
    }
  }

  /** siblingsSettled's read of the Harness's live tasks: the model calls past their intent that share an answer with a
   *  call this claim parked on, less that call and every call it is nested in. */
  function siblingsRunning(tasks: Awaited<ReturnType<Harness["inspect"]>>["tasks"]): readonly string[] {
    type Input = { kind?: string; callId?: string; assistant?: string; parent?: string; call?: { id?: string } };
    const calls = tasks.map((task) => task.record).filter((record) => record.kind === ToolTask.definition.name);
    const byId = new Map(calls.map((record) => [String(record.id), record]));
    const inputOf = (record: (typeof calls)[number]) => (record.input ?? {}) as Input;
    const answers = new Set<string>();
    const holding = new Set<string>();
    for (const record of calls) {
      const input = inputOf(record);
      if (!parkedCalls.has((input.kind === "nested" ? input.call?.id : input.callId) ?? "")) continue;
      // The parked call and each call it is nested in, up to the model's call that holds it, whose answer it shares.
      for (let at: typeof record | undefined = record; at; at = byId.get(String(inputOf(at).parent ?? at.owner ?? ""))) {
        holding.add(String(at.id));
        const own = inputOf(at);
        if (own.kind !== "nested" && own.assistant !== undefined) answers.add(own.assistant);
      }
    }
    return calls
      .filter((record) => {
        const input = inputOf(record);
        const phase = (record.state as { checkpoint?: { phase?: unknown } }).checkpoint?.phase;
        return input.kind !== "nested" && input.assistant !== undefined && answers.has(input.assistant) && !holding.has(String(record.id)) && phase === "execute";
      })
      .map((record) => String(record.id));
  }

  /** A park's release of the claim, as the end's: the tool host let go first (a browser's release, booked under the live
   *  claim), then every paid request the session admitted booked (bookingsSettled), then the journal sealed. A CLI turn
   *  the park cuts (its call held at the tool bridge) may still be streaming its answer: closed under it, its booking
   *  would be lost and the next claim would book the turn cut, at an unknown price. Past the bound, it is that cut. */
  async function parkClaim(on: Harness, theGate: Gate, cause: ParkCause): Promise<LoopEnd> {
    const modelPass = bookingPass ?? modelPasses.get(theGate)!;
    // A run that waits on no one (AdapterRunSpec.neverWaits) ends here instead: its park's entry (the ask, the budget, the
    // question) landed with it parked, and this end, in the same claim, withdraws what waits (writeEnd), books what it
    // spent, and lets nothing go parked.
    const never = specNow?.neverWaits;
    if (never !== undefined && root) return writeEnd(on, root, theGate, { state: "failed", summary: `${never}: it would wait on ${WAITS_ON[cause]}`, cause: "refused" }, []);
    await releaseHost(on);
    await drainParkAdmissions(modelPass);
    await keepAtPark(on, cause);
    theGate.seal(new Parked());
    return { state: "parked" };
  }

  /** At a park for `cause`, before its seal: a pass whose spec keeps its computer (AdapterRunSpec.keptWords) has it kept
   *  for the resume at its release (closeSession), once the run's timeline says so, for the person deciding; its owner's
   *  live view is closed saying the cause. The keep's row is written first (AdapterRunSpec.keep), under the claim's
   *  fence: a park that keeps nothing (another runner's row still there, a write that failed, a claim that lost the run
   *  and so writes nothing) says nothing of a keep, and its computer goes as at
   *  the run's end. A commit that fails (the fence's refusal: a lost claim, whose run a later claim may hold already)
   *  keeps nothing either: the computer goes as at the run's end, and its row with it. */
  async function keepAtPark(on: Harness, cause: ParkCause): Promise<void> {
    const summary = specNow?.keptWords?.();
    if (!summary) return;
    const keep = specNow?.keep;
    if (keep && !(await keep().catch(() => false))) return;
    parkedNow = await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data: { summary, at: Date.now() } as unknown as JsonValue }), context).then(() => cause, () => undefined);
  }

  /** The run's pause at its cap: its agentrun.budget entry, in one commit with the run parked in the cap's words. */
  async function pauseAtCap(on: Harness, conversation: Conversation | undefined, theGate: Gate, data: BudgetData): Promise<void> {
    closeParkAdmission(theGate);
    const target = conversation ?? (await on.root(context));
    const parkedAt = theGate.expect(writesEntry(KINDS.budget), { run: { state: "parked", summary: data.words } });
    // A seal while the commit is in flight fails it before it is awaited: handled here, read below.
    parkedAt.catch(() => undefined);
    try {
      await on.commit((tx) => tx.appendEntry(target.id, { kind: KINDS.budget, data: data as unknown as JsonValue }), context);
    } catch (error) {
      parkedAt.catch(() => undefined);
      throw error;
    }
    await parkedAt;
  }

  function finishedBooking(pass: ModelPass): void {
    pass.unbooked = Math.max(0, pass.unbooked - 1);
    if (pass.unbooked === 0) for (const wake of pass.bookedAll.splice(0)) wake();
  }

  /** Waits, at most CLOSE_MS, until every paid request the session admitted is booked: a person's stop is booked at what
   *  streamed once the session's proxy sees its upstream end. Then, for a booking whose write has begun, as long as that
   *  write takes (bookingWriteMs). Past the bounds the end is written anyway, and a request left unbooked reads at its
   *  hold and bound, the worst it can have cost, and the run's cost unknown: never a known figure that leaves it out. */
  async function bookingsSettled(pass: ModelPass): Promise<void> {
    if (pass.unbooked === 0) return;
    pass.spec?.hooks?.awaitingBookings?.();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([new Promise<void>((resolve) => pass.bookedAll.push(resolve)), new Promise<void>((resolve) => (timer = setTimeout(resolve, CLOSE_MS)))]);
    clearTimeout(timer);
    await bookingWritesSettled(pass);
  }

  /** A booking whose write has begun (its request answered) is waited for as long as its write takes, bounded
   *  (bookingWriteMs, BOOKING_WRITE_MS): written after the end, it would be fenced and lost, and the run's cost read
   *  unknown for good. */
  async function bookingWritesSettled(pass: ModelPass): Promise<void> {
    if (pass.bookingsWriting === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const boundMs = pass.spec?.bookingWriteMs ?? BOOKING_WRITE_MS;
    const written = await Promise.race([new Promise<boolean>((resolve) => pass.writtenAll.push(() => resolve(true))), new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), boundMs)))]);
    clearTimeout(timer);
    if (!written) console.warn(`[runner] ${pass.bookingsWriting} paid request booking(s) still being written after ${boundMs / 1000} s; going on without them: each reads at its hold, and the run's cost unknown`);
  }

  /** After admission closes, let pending requests withdraw their durable records while the journal is still writable. */
  async function admissionsSettled(pass: ModelPass): Promise<void> {
    if (pass.admissionsPending === 0) return;
    pass.spec?.endWaitForAdmissions?.();
    const boundMs = pass.spec?.bookingWriteMs ?? BOOKING_WRITE_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        new Promise<void>((resolve) => (pass.admissionsDrained = resolve)),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, boundMs))),
      ]);
    } finally {
      pass.admissionsDrained = undefined;
      clearTimeout(timer);
    }
    if (pass.admissionsPending > 0) console.warn(`[runner] model request admission did not settle within the booking bound (${boundMs / 1000} s)`);
  }

  async function drainParkAdmissions(pass: ModelPass): Promise<void> {
    await Promise.all([bookingsSettled(pass), admissionsSettled(pass)]);
    await withdrawAdmissions(pass, "park");
  }

  async function withdrawAdmissions(pass: ModelPass, at: "end" | "park" = "end"): Promise<boolean> {
    if (!pass.booking) return true;
    const boundMs = pass.spec?.bookingWriteMs ?? BOOKING_WRITE_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        pass.booking.withdrawPending(),
        new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), boundMs))),
      ]);
    } catch (error) {
      console.warn(`[runner] an unsent model request could not be withdrawn at the run's ${at}: ${said(error)}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The run's end, before it reads the run's cost: every model request of the session still out beside the last answer
   *  (pi's context compaction, which pi starts with a turn's request and does not wait on, so the final answer can come
   *  while it streams) is waited for, at most the spec's endSiblingsMs (END_SIBLINGS_MS), and booked as it answers, at
   *  what it reported. A person's stop or cancel, a lost claim or a shutdown waits for none (nor cuts this wait short
   *  only to wait again): what they leave out is booked cut by cutAtEnd. */
  async function endSiblingsSettled(pass: ModelPass): Promise<void> {
    const cutting = AbortSignal.any([deps.signal, stopAbort.signal]);
    if (pass.unbooked === 0 || cutting.aborted) return;
    pass.spec?.hooks?.awaitingBookings?.();
    let timer: NodeJS.Timeout | undefined;
    let onCut: (() => void) | undefined;
    await Promise.race([
      new Promise<void>((resolve) => pass.bookedAll.push(resolve)),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, pass.spec?.endSiblingsMs ?? END_SIBLINGS_MS))),
      new Promise<void>((resolve) => cutting.addEventListener("abort", (onCut = () => resolve()), { once: true })),
    ]);
    clearTimeout(timer);
    if (onCut) cutting.removeEventListener("abort", onCut);
  }

  /** The run's end, once it can wait no longer (endSiblingsSettled, then bookingsSettled): each model request of the
   *  session still out is booked cut at its hold before the end reads the run's cost, so the run's cost is
   *  a bound that says so (`upper_bound`, `cut_at_end`), never an unpriced request left open with no word of why, nor $0.
   *  A booking that fails returns its request to the cut, which checks again after the writers settle. Bounded as a
   *  booking's write is (the spec's bookingWriteMs, BOOKING_WRITE_MS): past it the end goes on, and a cut not yet claimed
   *  is never written (cutLate); one whose write is under way lands before the end or is fenced with the claim. */
  async function cutAtEnd(on: Harness, conversation: Conversation, pass: ModelPass): Promise<void> {
    const { cutOpen } = pass;
    if (pass.openTurns.size === 0 || !cutOpen) return;
    const boundMs = pass.spec?.bookingWriteMs ?? BOOKING_WRITE_MS;
    const cutWithinBound = async (): Promise<void> => {
      let timer: NodeJS.Timeout | undefined;
      const cutting = cutOpen(on, conversation).then(
        () => true,
        (error: unknown) => (console.warn(`[runner] the requests still out at the run's end could not be booked cut: ${said(error)}`), true),
      );
      const done = await Promise.race([cutting, new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), boundMs)))]);
      clearTimeout(timer);
      if (!done) {
        pass.cutLate = true;
        console.warn(`[runner] the requests still out at the run's end not booked cut after ${boundMs / 1000} s; going on without them: the run's cost reads unknown`);
      }
    };
    await cutWithinBound();
    // A request that answered while the cut read the bookings was left to its own booking: its write is
    // waited for as any other.
    await bookingWritesSettled(pass);
    // A writer that failed after taking its turn out of openTurns returned it. The first cut may already have read past it;
    // claim that returned turn now, before the end seals the journal.
    if (!pass.cutLate && pass.returnedTurns.size > 0) await cutWithinBound();
  }

  /** The phase row naming a claim's runner and its build (HOST_PHASE, its data's `runner` and `version` kept beside the
   *  words), its name cut as the takeover row cuts the lost runner's. */
  function claimedByEntry(runner: string): { kind: string; data: JsonValue } {
    const version = serveVersion();
    const said = runner.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 100) || "unnamed";
    return { kind: HOST_PHASE, data: { summary: `Run by runner ${said} (agentrun ${version})`, runner, version, at: Date.now() } };
  }

  /** Whether the last row naming a runner on the run's root names this runner on this build: a run worked by one runner
   *  says it once, and a claim by another (or by the same one on another build) says it again. */
  async function saidClaimedBy(runner: string): Promise<boolean> {
    const named = (await entriesOf(gate!.journal, ROOT_CONVERSATION_ID, context)).findLast((entry) => entry.kind === HOST_PHASE && typeof (entry.data as { runner?: unknown } | undefined)?.runner === "string");
    const last = named?.data as { runner?: unknown; version?: unknown } | undefined;
    return last?.runner === runner && last?.version === serveVersion();
  }

  /** The run's timeline says it went on after its runner was lost (RUN_RESUMED, `after: runner_lost`): one root entry,
   *  no run patch. A journal sealed meanwhile (the claim lost again, a shutdown) refuses it, and the loop goes on as it
   *  would: the next claim says it. */
  async function noteTakenOver(on: Harness, conversation: Conversation, runner: string): Promise<void> {
    try {
      await on.commit((tx) => tx.appendEntry(conversation.id, { kind: RUN_RESUMED, data: { after: "runner_lost", runner, at: Date.now() } }), context);
    } catch (error) {
      if (!gate?.sealed) throw error;
    }
  }

  /** The end commit: an `agentrun.end` entry carrying the run row's final patch (the spec's end patch in it), the rows
   *  staged with it (the end-of-run step's), and the rows it takes. */
  /** `failedWith`: a CLI turn's own error (record "loop"), cut of every secret the runner holds: written in the end's
   *  commit, right before the end, as pi's own error answer (cliErrorAnswer), main's error row for a CLI's turn.
   *  `keptAt`: the end is the job's, kept before its look-back (keepJobEnd), and every reader served it while the run
   *  looked back: it is written at that time, and a stop or cancel taken here cut the look-back alone, never the end
   *  (the store refuses one still waiting: RunPatch.keepsEnd). */
  async function writeEnd(on: Harness, conversation: Conversation, theGate: Gate, base: EndData, take: readonly number[], also: readonly AlsoRow[] = [], failedWith?: string, keptAt?: number): Promise<LoopEnd> {
    admissionClosed ??= new Error("the run ended before the request could be sent");
    const modelPass = bookingPass ?? modelPasses.get(theGate)!;
    // A person's stop of a run that holds its computer ends its agent, not the hold (computer-held.ts): the end, and the
    // computer's release after it, wait for the owner's release or the hold's lapse, the owner's calls still answered.
    // A cancel, a lost claim or a shutdown meanwhile ends the wait; a cancel's end is then the run's, taking both rows.
    const stop = loopStop.snapshot.reason;
    if (stop?.kind === "command" && keptAtStop && take.includes(stop.commandId) && heldNow && heldNow.state() !== "released" && !theGate.sealed) {
      const aborted = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
      handingBack = true;
      await heldNow.heldAtEnd(Promise.race([heldCut, aborted, on.closed]), heldWords.stopped(heldNow.minutes));
      const later = loopStop.snapshot.escalation;
      if (later?.kind === "command" && later.cancel) {
        if (keptAt === undefined) base = { ...base, ...stopEnd(true) };
        take = [...take, later.commandId];
      }
    }
    const cutCalls = liveCalls > 0;
    callsEnd.abort(new Error("the run ended before the call did"));
    // The end is the run's release: nothing of this claim lands after it, so the tool host is let go first (its writes in
    // their own commits, the end's patch reading the cost they book), and its requests' bookings come first.
    await releaseHost(on);
    // A request still out beside the last answer (pi's compaction) is waited for and booked; one that is not, by the
    // bound or a stop, is booked cut at its hold, before the end's patch reads the cost.
    await endSiblingsSettled(modelPass);
    await Promise.all([bookingsSettled(modelPass), admissionsSettled(modelPass)]);
    const admissionsComplete = await withdrawAdmissions(modelPass);
    await cutAtEnd(on, conversation, modelPass);
    let projectCheckpoint: ProjectCheckpoint | undefined;
    if (specNow?.projectCheckpoint) {
      const project = specNow.projectCheckpoint;
      const signal = AbortSignal.any([deps.signal, AbortSignal.timeout(project.timeoutMs ?? 60_000)]);
      try {
        await projectWork.close(signal);
        // A channel call the end cut may still be writing on the computer: its outcome is unknown, so no snapshot.
        // Abort asks the bounded backend operations to stop; it is not evidence that they stopped. Keep the actual
        // capture promise through its cleanup before teardown/end. A capability that ignores cancellation leaves
        // this claim unresolved, never a published candidate or a falsely completed release.
        projectCheckpoint = cutCalls ? project.uncertain() : await project.capture(signal);
        signal.throwIfAborted();
      } catch { projectCheckpoint = project.uncertain(); }
    }
    // The pull request's checkout goes before the end is committed: a run that reads final never still holds its code.
    await specNow?.endCheckout?.();
    // A CLI's own session goes before the end is committed, as its checkout does: the end lets the claim go (an ending
    // patch clears its runner), and a message sent the moment the run reads ended reopens it onto a new session on the
    // same thread, never beside this one still closing. Closed before the end's patch and its late stop are read, so a
    // stop that comes while it closes is this end's; what its close writes (a turn it halts) lands above the end.
    if (cliRecord) await closeCliSession();
    const { patch, repair } = await endPatchOf(base);
    // An unresolved admission can leave a request record after the cost read. Its durable booking decides the cost.
    const { costUsd, costUpperBound } = admissionsComplete ? patch : { costUsd: null, costUpperBound: false };
    // A person's stop that came while the end waited (its host's release, its bookings, its patch's reads, up to
    // END_PATCH_MS on a busy store) is this end's, as a stop during any earlier await of the end path is: the run ends
    // stopped and the end takes its row, never written completed with the stop left to be refused (refuseLeftovers).
    // Set by stop() during those awaits: read past the narrowing TypeScript did before them.
    const late = loopStop.snapshot.reason as StopReason | undefined;
    const lateStop = late?.kind === "command" && !take.includes(late.commandId) ? late : undefined;
    if (lateStop) take = [...take, lateStop.commandId];
    // An end that keeps the job's takes it too, and stays the job's.
    const data: EndData = { ...base, ...(projectCheckpoint ? { projectCheckpoint } : {}), ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}), ...(costUsd !== undefined ? { costUsd, ...(costUpperBound ? { costUpperBound: true } : {}) } : {}), ...(patch.metrics !== undefined ? { metrics: patch.metrics } : {}), ...(lateStop && keptAt === undefined ? stopEnd(lateStop.cancel) : {}) };
    // An end written with its cost or metrics unknown for want of an answer: its runner reads them again (end-repair.ts),
    // its repair's mark pending in the end's own commit (RunPatch.endRepair).
    const unread = {
      ...repair,
      cost: data.costUsd === null && (!admissionsComplete || repair?.cost === true),
      metrics: data.metrics === null && repair?.metrics === true,
    };
    const endRepair = unread.cost || unread.metrics ? unread : undefined;
    const run = {
      ...(endRepair && runnerNow !== undefined ? { endRepair: { runner: runnerNow, cost: endRepair.cost, metrics: endRepair.metrics, forMs: endRepairMs() } } : {}),
      state: data.state,
      ...(keptAt !== undefined ? { endedAt: keptAt, keepsEnd: true } : {}),
      // An end's summary is its own: with none, a wait's summary the row still says (a question's, a hand-over's: HELD_WAITS
      // and the park's) goes, so an ended run never reads as waiting on its person.
      ...(data.summary ? { summary: data.summary } : {}),
      ...(!data.summary ? { summary: null } : {}),
      ...(data.outcome !== undefined ? { outcome: data.outcome } : {}),
      ...(data.costUsd !== undefined ? { costUsd: data.costUsd, costUpperBound: data.costUpperBound === true } : {}),
      ...(data.metrics !== undefined ? { metrics: data.metrics } : {}),
    };
    // A person's stop or cancel withdraws every call still waiting for its answer, in the end's own commit: the approval
    // card reads answered (withdrawn), never waiting for good on a final run. So does the end of a run that waits on no one
    // (neverWaits): the ask its park wrote is withdrawn with it.
    const byPerson = data.state === "stopped" || loopStop.snapshot.reason?.kind === "command" || specNow?.neverWaits !== undefined;
    // A cancel's calls read cancelled with their run; a stop's, withdrawn.
    const withdrawn = byPerson ? withdrawnAnswers(await entriesOf(theGate.journal, conversation.id, context), isoNow(), loopStop.snapshot.reason?.kind === "command" && loopStop.snapshot.reason.cancel ? "canceled" : "withdrawn") : [];
    // A CLI's call on the record from its gate and never sent (parked, or its runner gone before its send): its record ends
    // with the run's, in the same commit, saying it was not run (never interrupted: it never left). pi's nested calls
    // (nestedGate) are on a record of their own, read here from the journal: a stop can end a parked run before this claim
    // opened a session.
    const ends = cliRecord ?? (await openCliRecord(on, theGate.journal, context, now, undefined, true));
    const recordEnds = ends.unsentParked();
    const notRun = data.state === "stopped" ? STOPPED_WHILE_WAITING : ENDED_WHILE_WAITING;
    // A CLI's call still open when the run ends: nothing will end it now (a stop that cut it while it ran, a stop while its
    // call waited, a crash whose next drive never resumed its CLI's thread), so it ends with the run, interrupted, in the
    // end's commit: nothing of the stopped turn lands after the end. One that only nests calls (a harness's own: Codex's
    // `exec`) ends after the rows of its calls (their withdrawals above it in this commit); its own end on its way is
    // written first. Marked `withRun`: a park or a stop failed nothing, so its row reads interrupted, never failed.
    while (ownWrites.size > 0) await Promise.allSettled([...ownWrites]);
    const cutOpen = ends.openCalls();
    const ended = theGate.expect(writesEntry(KINDS.end), { run, ...(also.length ? { also } : {}), ...(take.length ? { take } : {}) });
    // A seal while the end is committed fails it before it is awaited: handled here, read by the await below.
    ended.catch(() => undefined);
    try {
      await on.commit(async (tx) => {
        for (const answer of withdrawn) await tx.appendEntry(conversation.id, { kind: KINDS.answer, data: answer as unknown as JsonValue });
        for (const callId of recordEnds) await tx.appendEntry(conversation.id, { kind: KINDS.callEnd, data: { callId, status: "refused", output: notRun, at: now() } as unknown as JsonValue });
        for (const callId of cutOpen) await tx.appendEntry(conversation.id, { kind: KINDS.callEnd, data: { callId, status: "interrupted", withRun: true, at: now() } as unknown as JsonValue });
        // A turn the run ends while it is open (a stop or cancel cut it, or the run failed in it) ends with the run.
        if (cliRecord?.openTurn()) await tx.appendEntry(conversation.id, { kind: KINDS.turnEnd, data: { status: data.state === "failed" ? "failed" : data.state === "stopped" ? "interrupted" : "completed", stop: null } as unknown as JsonValue });
        if (failedWith !== undefined) await tx.appendEntry(conversation.id, { kind: PI_ASSISTANT, model: [cliErrorAnswer(specNow?.adapter.id ?? "cli", failedWith, now())] as never });
        return tx.appendEntry(conversation.id, { kind: KINDS.end, data: data as unknown as JsonValue });
      }, context);
    } catch (error) {
      // The end was not written: its expectation fails when the journal is sealed, and nothing waits on it.
      ended.catch(() => undefined);
      throw error;
    }
    await ended;
    for (const callId of recordEnds) ends.noteEnd(callId, "refused", notRun);
    for (const callId of cutOpen) ends.noteEnd(callId, "interrupted");
    const repairing = endRepair ? { endRepair } : {};
    return data.state === "failed" ? { state: "failed", error: { code: "run-failed", message: data.summary ?? "the run failed", ...(data.cause ? { cause: data.cause } : {}) }, ...repairing } : { state: data.state, ...repairing };
  }

  return {
    start(claim) {
      const finished = traced(claim);
      loopStop.move({ type: "attach", settled: finished });
      return finished;
    },
    async command(command) {
      // A command row resumes a loop that may have sat past a token's life: its MCP credentials are made fresh again
      // before its next model request.
      if (command.kind === "steer" || command.kind === "approve" || command.kind === "deny" || command.kind === "raise") {
        mcpStale = true;
        // The run's own model key, read again from its launch before the command reaches the session: the message's key
        // was written with its command row, so the next request's credential (which the model proxy reads before its
        // beforeRequest hook) is the message's, a first key or a replacement. Fail-closed: a read that keeps failing
        // throws here, before the command is taken, so the runner delivers it again at its next poll and the session
        // never runs the message on the key held before it.
        await specNow?.modelKey?.fresh();
      }
      if (command.kind === "steer") {
        const outcome = await steer(command);
        // The reopen's own message refused or left (a trigger's in a session on its owner's sign-in): no message is the
        // claim's turn now, and a message after it is checked as any other, so a reopen of a session still new stops
        // waiting for its first input (firstInputPlaced); a message left meanwhile reopens the run on its next claim.
        if (!("taken" in outcome) && reopen !== undefined && reopen !== waitTurn && !reopen.sent && reopen.by === command.id) reopen.placed?.();
        return outcome;
      }
      if (command.kind === "approve" || command.kind === "deny") {
        // An answer names its approval: the asked call's id. One that names no call waiting for its answer (an old
        // approval, another run's) is refused, never applied to the call that waits now.
        const approval = approvalOf(command);
        const waits = await waitsFor(approval);
        if (waits === "later") return { later: "the run is parking or ending: the answer waits for its next claim" };
        if (!waits) {
          refusals += 1;
          wakeInbox();
          return { refused: `no call of this run waits for approval ${JSON.stringify(approval ?? "")}` };
        }
        inbox.push(command);
        wakeInbox();
        return { taken: true };
      }
      if (command.kind === "raise") return raise(command);
      if (command.kind === HAND_BACK) return handBack(command);
      if (isComputerCommand(command)) return computerCommand(command);
      if (isHeldCommand(command)) return heldCommand(command);
      if (command.kind === COMPUTER_CALL) return channelCommand(command);
      // A pause is a workflow run's: an agentic run's turn is stopped instead, in main's words (runs.ts pause).
      if (command.kind === "pause" || command.kind === "resume") return { refused: AGENTIC_PAUSE_REFUSED };
      return { refused: `an adapter loop takes no ${command.kind} command` };
    },
    keepsComputer: keeps,
    async stop(reason) {
      // The runner asked keepsComputer right before this call: the first stop's answer is the one its end keeps to.
      if (loopStop.snapshot.reason === undefined) keptAtStop = keeps(reason);
      const before = loopStop.snapshot;
      loopStop.move({ type: "stop", reason });
      // Only the first escalation decides the end in writeEnd. Every later distinct cancel, loss or shutdown
      // still cuts the held wait, even when the escalation is already set.
      const cutsHold = before.escalation
        ? reason !== before.reason && (reason.kind !== "command" || reason.cancel)
        : loopStop.snapshot.escalation !== undefined;
      if (cutsHold) cutHeld();
      if (reason.kind === "shutdown") holdForRelease();
      if (reason.kind !== "command") gate?.seal(new Interrupted(reason.kind));
      // A release under way takes the close's window as its cut from now (releaseHost), and so does an end under way
      // (endCut).
      if (reason.kind === "shutdown") {
        releaseRearm?.();
        for (const arm of endCuts) arm();
      }
      stopped();
      stopAbort.abort(new Interrupted(reason.kind));
      wakeInbox();
      await loopStop.snapshot.settled?.catch(() => undefined);
    },
    closing() {
      // A release under way takes the close's window as its cut from now, its stop left as it was (releaseHost), and so
      // does an end under way (endCut).
      releaseRearm?.();
      for (const arm of endCuts) arm();
    },
  };
}

export { Parked };
