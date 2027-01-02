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
import { held as heldSeam, setProcessHolds } from "./held.js";
import { messageFileIds, sayPersonDay } from "./message-files.js";
import { ProjectDrain } from "./project-drain.js";
import type { ProjectCheckpoint } from "../source-sync/checkpoints.js";
import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { type Conversation, type ConversationId, type ConversationRetryPolicy, type ConversationStreamOptions, createRegistry, type EntryRecord, Harness, LiveDoc, ProviderDoc, ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { type AdapterFacts, type AdapterSession, type AgentAdapter, type BeforeRequest, billedToPlan, chargersOf, CUT_AT_HOLD, type HostNotes, type HostTool, inputReadOf, type ModelBooking, modelPortFor, type NestedCalls, type NoteRequest, type RecordedCache, type OwnCalls, ratedRecords, type Refusal, RUNNER_RECORDS, type SessionRecord, type SessionSpec, sessionSpendOf, turnCostOf } from "@parcha/agentrun-kernel";
import type { KernelHooks, ToolCall } from "./conformance/subject.js";
import { heldForClients, startsTurn as kindStartsTurn } from "../store-view.js";
import { heldSince } from "./run-front-open.js";
import type { FailureCause } from "./failure-cause.js";
import { PERSON_STOPPED } from "../team.js";
import { allowancesNowOf, type AnswerData, type AskData, type BudgetData, capNowOf, ceilingNowOf, endedAnswer, type EndData, HOLD_TURN, keyNowOf, KINDS, loweringOf, type RaiseData, type ToolCalls, type TurnRecordData, type TurnStop, toolCalls, withdrawnAnswers, turnBinds, TURN_FIGURE_FIELD, type TurnFigureData, turnFigureDue, turnFigureOf, figuresFor } from "./journal-kinds.js";
import { nextContinuation, pendingContinuation, joinedAnswers, OUTPUT_CONTINUE, OUTPUT_CONTINUE_WORDS } from "./output-continuation.js";
import { openRound, piShaped, turnEndedOnAsk, turnStandsAtAsk } from "../store-reads/journal.js";
import { IDLE_PAUSED_WORDS } from "../idle-pause.js";
import { PARKED_BEFORE_SEND } from "./cap-terminal.js";
import { createPersonWait, type PersonWait, turnCut, type WaitEnd } from "./loop/person-wait.js";
import { CLIENT_GONE, armBackground, backgroundAlive, backgroundLossSaid, backgroundLost, type Hands, lookBackground, lostKey, onBackgroundChange, stoppedLine } from "@parcha/agentrun-kernel/kernel";
import { BACKGROUND_LOOK_MS, BACKGROUND_ORIGIN, backgroundAhead, backgroundIn, backgroundKeys, backgroundRequest, backgroundWords, commandLine, idOfKey, startedCommand, TOLD_AT_END } from "./loop/background-ended.js";
import { CAP_REFUSED, CAP_WRAPUP, COMPUTER_NOTE, PAID_CALL_REFUSED, endsTurn, type EntryLike, HOST_PHASE, type HostStep, MESSAGE_ORIGIN, type MessageOrigin, originMatcher, originOf, REQUEST_ENDED, REQUEST_STARTED, RUN_RESUMED, USER_SHELL } from "../timeline/index.js";
import { proxyAnswerOf } from "../timeline/legacy-cap-refusal.js";
import { raiseFollowUpId, windDownOf } from "../run-view.js";
import { saysCause } from "../end-evidence.js";
import { type PassingRefusal, passingRefusal } from "../computer-capacity.js";
import { olderUnsavedEnd, olderStaysEndMessage, olderWaits } from "../computer-lost.js";
import { computerNotStarted, computerStartRefused, errorOfRow } from "../run-failure.js";
import { RUN_COMPUTER_REFUSED_RESUMES } from "./run-death.js";
import { raisedAllowancesOf, runLimitsOf, type RunLimits } from "../run-limits.js";
import { claimAbsorbed } from "../absorbed.js";
import { absorbedOffKey, capAbsorbs } from "../prices.js";
import { learningCeilingOf, learningOverCapOf } from "../learning-work.js";
import { connectedLaterWords } from "../mcp-probe.js";
import { type GenAiTracing, type RunTrace, serveVersion } from "../otel/tracer.js";
import { requestModel, type SpecTrace } from "../otel/genai.js";
import { createApprovalReads } from "./loop/approval-reads.js";
import { createApprovalAnswers } from "./loop/approval-answers.js";
import { computerObservation, denial, sandboxReporter, type SandboxEvent, type SandboxReport } from "../sandbox-policy.js";
import { createClaimOpen } from "./loop/claim-open.js";
import { createClaimPhase } from "./loop/claim-phase.js";
import { createClaimTurn, firstWorkflowIn, type Placement, type Served, waitForPlacement, workflowAnswer } from "./loop/claim-turn.js";
import { CONTINUE_ORIGIN, CONTINUE_REQUEST, OUTPUT_RETRY_ORIGIN, OUTPUT_RETRY_REQUEST, continueCut, continueRan, continueWritten, continued, outputRetried, outputRetryWritten, recordedTurnEnd } from "./loop/turn-replay.js";
import { type CliRecord, heldRow, openCliRecord, turnStoppedByPerson } from "./loop/cli-record.js";
import { claimMcpLifetime } from "./loop/claim-mcp.js";
import { landedNote } from "./final-sync.js";
import { cliStoppedAnswer, type ComputerNote, computerNoteRow, dueComputerNotes, lostNote, piComputerNote, piStoppedAnswer, rowWords, stoppedNote } from "./loop/computer-notes.js";
import { cutWordsOf, lookAtLeftCommands } from "./loop/cut-commands.js";
import { observeTrace } from "./loop/observe.js";
import { answerAtTakeover, codexPromptAtTakeover } from "./loop/codex-prompt.js";
import { messageEntries, unansweredMessages } from "./loop/unanswered.js";
import { createTurnMessages, deferUntilRunEnd, deliveryRace, isUsagePause, openAsk, orderedSteers, restsAtPause, STALE_USAGE, steerFailure, writesCliMessage, type TurnEnd } from "./loop/turn-messages.js";
import { answeredPauseOf, foldCapRaiseState } from "./cap-raise-state.js";

/** How long a claim that ends a stopped run waits for pi to cut the turn left open, before it hands the claim back. */
const STOPPED_TURN_CUT_MS = 10_000;
/** The root entries a claim writes before its turn, whatever the run's turns are (its session's key, a phase row, a
 *  takeover's note, its computer's hold, the learning seed it laid, the computer it made), a person's own command's
 *  row (USER_SHELL), which is no turn, and a message's turn figure (turnFigure) and send mark (messageSending).
 *  Read past them when a claim asks whether the run's root ends on its end (a fresh reopen). */
const CLAIM_BOOKKEEPING: ReadonlySet<string> = new Set([KINDS.sessionKey, HOST_PHASE, RUN_RESUMED, KINDS.learningLaid, KINDS.computerMade, COMPUTER_NOTE, "computer.hold", HELD_KIND, CALL_KIND, PROCESS_WATCH, COMPUTER_CALLS, REQUEST_STARTED, REQUEST_ENDED, USER_SHELL, HOLD_TURN, KINDS.turnFigure, KINDS.messageSending, KINDS.backgroundStopped, KINDS.commandCut]);


/** The root's last entry a reopen reads (`entries`, the root's, oldest first): past the bookkeeping any claim writes before
 *  its turn and a person's own command's row, none of them a turn of the follow-up's. A root whose last such entry is its
 *  end is a fresh reopen, also where all that stands behind that end is what pi wrote as its open turn was cut. */
export const lastRootStep = <T extends { readonly kind: string; readonly data?: unknown; readonly model?: unknown }>(entries: readonly T[]): T | undefined => {
  // A lower cap's raise entry is bookkeeping too: the claim that reopened the run writes it before the turn's message.
  const step = (entry: T) => !CLAIM_BOOKKEEPING.has(entry.kind) && !(entry.kind === KINDS.raise && (entry.data as RaiseData | undefined)?.lowers !== undefined);
  const uncut = entries.findLast((entry) => step(entry) && !leftByCut(entry));
  return uncut?.kind === KINDS.end ? uncut : entries.findLast(step);
};
/** What pi writes of its open turn as that is cut: its calls' results, and the answer it was in. */
const leftByCut = ({ kind, data, model }: { readonly kind: string; readonly data?: unknown; readonly model?: unknown }): boolean =>
  (kind === "pi.tool-result" && (data as { diagnostics?: readonly { code?: unknown }[] } | undefined)?.diagnostics?.some(({ code }) => code === "aborted") === true) ||
  (kind === PI_ASSISTANT && (model as readonly { stopReason?: unknown }[] | undefined)?.[0]?.stopReason === "aborted");

/** A completed run's own word on why it has no answer: its model ended its turn with none, and its cap left no room to ask
 *  it again. Words alone, a plain step of the host's (HOST_PHASE): no reader of a run's end counts it. */
const NO_ANSWER_AT_CAP = "The model gave no answer, and the run's spend cap left no room to ask it again.";
/** What such a run's end says where a person's message joined the turn, and the model, asked once to go on, said nothing. */
const NO_ANSWER_TO_MESSAGE = "The model gave no answer to the last message.";
const noAnswerEntry = (summary: string, at: number) => ({ kind: HOST_PHASE, data: { summary, at } });
/** The messages the run's stopped turns gave back: of each turn, what its newest row that names any says, of the newest what
 *  its session's own record of the stop says, where it has one (`marked`). One that completed all the same keeps what it took. */
const givenBackIn = (entries: readonly EntryRecord[], marked?: readonly string[]): string[] => {
  const all: (readonly string[])[] = [[]];
  for (const { kind, data } of entries) {
    const { givenBack, status } = (data ?? {}) as Partial<TurnRecordData>;
    if (kindStartsTurn(kind)) all.push([]);
    else if (kind === KINDS.turnEnd || kind === HOST_PHASE) all[all.length - 1] = givenBack ?? (status === "completed" ? [] : all.at(-1)!);
  }
  if (marked) all[all.length - 1] = marked;
  return all.flat();
};
/** The message whose turn is the run's newest and has no end yet, by its command row's id: its send mark names it. */
const openMessageOf = (entries: readonly EntryRecord[]): number | undefined => {
  const last = entries.findLast(({ conversationId, kind }) => conversationId === ROOT_CONVERSATION_ID && [KINDS.turnEnd, KINDS.end, KINDS.messageSending].includes(kind as never));
  return last?.kind === KINDS.messageSending ? (last.data as { commandId?: number } | undefined)?.commandId : undefined;
};
const endedBackgroundEntry = (count: number, at: number) => ({
  kind: HOST_PHASE,
  data: { summary: count === 1 ? "Ended with the run: 1 background command that was still running." : `Ended with the run: ${count} background commands that were still running.`, at },
});

/** Whether the run paused for fresh usage after its last raise: that raise's follow-up was sent, and the pause closed it. */
const pausedSinceRaise = (entries: readonly { readonly kind: string; readonly data?: unknown }[]): boolean =>
  entries.findLastIndex(isUsagePause) > entries.findLastIndex((entry) => entry.kind === KINDS.raise && (entry.data as RaiseData | undefined)?.lowers === undefined);

/** A learned workflow's handback is the server's message to the agent, never the person's. */
const HANDED_BACK_ORIGIN: MessageOrigin = { kind: "server", reason: "handed_back" };
/** How often a run's end asks for a waiting message before it goes on without it. */
const CLOSE_TRIES = 3;

/** A raised run's follow-up is the server's message (the kernel cap's followUpOf), never the person's. */
const CAP_RAISED_ORIGIN: MessageOrigin = { kind: "server", reason: "cap_raised" };
type EndCost = Required<Pick<EndData, "costUsd" | "costUpperBound">>;
/** Whether anyone wrote in the run after its first input (a person's follow-up, steer, answer to its question or declined
 *  approval's words, or a trigger's message): pi's user entries with no origin or a trigger's (MESSAGE_ORIGIN read as the
 *  Timeline reads it) and a CLI record's person, steer and trigger messages. The server's own messages (a raised cap, an
 *  approval, a handback, a retry, a continue) are not, nor, unless `joined`, is a person's message that joined a turn in
 *  flight: that turn still owes its answer. A run someone wrote in is theirs to watch: a turn of theirs that
 *  shows nothing (a CLI's /compact, a trigger's message that needs no reply) ends as it is, never asked to go on. */
export const someoneWrote = (entries: readonly EntryRecord[], joined = false): boolean => {
  const originAt = originMatcher();
  let inputs = 0;
  // On a CLI's record, a message written while no turn is open begins one of its own (CliRecord.steered).
  let open = false;
  for (const entry of entries) {
    if (entry.kind === KINDS.turnStart || entry.kind === KINDS.turnEnd) open = entry.kind === KINDS.turnStart;
    const marked = originAt(entry as unknown as EntryLike);
    const data = entry.data as { role?: unknown; origin?: unknown } | undefined;
    if (entry.kind !== "pi.user" && entry.kind !== KINDS.input && !(entry.kind === KINDS.message && (data?.role === "person" || data?.role === "steer"))) continue;
    inputs += 1;
    if (inputs === 1) continue;
    const origin = entry.kind === "pi.user" ? marked : originOf(data?.origin);
    // On pi, an entry the running turn placed is a steer's (journal-reader.ts messagesOf).
    if (!joined && (entry.kind === "pi.user" ? origin === undefined && entry.byTaskId !== undefined && asksWords(entry) : open && joinedTurn(entry))) continue;
    if (origin === undefined || origin.kind === "trigger" || origin.reason === "approval_declined") return true;
  }
  return false;
};
import { failureOf } from "./failure-of.js";
import { sharedLive } from "./live-row.js";
import { type AlsoRow, type Claim, ClaimRefused, type Command, type CommandOutcome, deniedText, type EndOfRunAnswer, type EndRepair, type EndOfRunTurn, type Loop, type LoopDeps, type LoopEnd, type LoopFactory, CAP_CUT, CONTINUE_NEAR_CAP_WORDS, CONTINUE_WORDS, isNoAnswerEnd, NO_ANSWER_WORDS, noAnswerEnd, OUTPUT_LIMIT, stopEnd, stoppedByPerson, type StopReason, RELEASE_MARGIN_MS } from "./loop-contract.js";
import { withModelError } from "./loop-trace.js";
import { createReleaseWindow, type ReleaseRoom, type SettleHook } from "./loop/release.js";
import { createStopControl } from "./loop/stop.js";
import { type AskOptions, jobEndEntry, jobEndKept, keepJobEnd, lookBackAtOpen, lookBackSteps, reflectionOpen } from "./loop/look-back.js";
import { carriedRecordCut, endsCut, heldCrossing, type HeldRedact, messageRecords, mustHold, requestCut } from "./redact.js";
import { CHILD_ASKS_NOBODY, CHILD_NEVER, CALLS_CUT_BY_STOP, deniedText as setToDenyText, CUT_BY_STOP, ENDED_WHILE_WAITING, refusedText, STOPPED_WHILE_WAITING } from "../refusal-words.js";
import { ADAPTER_API } from "../turn-end.js";
import { providerStatus } from "../key-refusal.js";
import { endedOnModelLogin, MODEL_LOGIN_FAILURES, modelLoginStop } from "../model-access.js";
import { answerText, REFLECT_PREFIX, reflectRequestId } from "./end-of-run.js";
import { END_CUT_FIELD } from "./metrics.js";
import { createSessionIO } from "./loop/session-io.js";
import { agentEntriesOf, approvalOf, asksWords, BOOKING_WRITE_MS, CLOSE_MS, END_PATCH_MS, END_SIBLINGS_MS, END_PATCH_UNKNOWN, endRepairMs, REAL_TIMER, type BoundTimer, readAgain, settleRace, STOP_SETTLE_MS, commandRequest, cutOf, cutWords, DEFAULT_RESTART_LIMIT, entriesOf, findData, Gate, heldReporter, INPUT_REQUEST, Interrupted, joinedTurn, KernelFault, lastAnswerText, Parked, placesSubmission, plainCut, plainStop, quiet, restartLimited, saidNothing, cutBlank, writesEntry, writesSubmission } from "./loop.js";
import { outputMiss, outputRetryWords } from "../answer-json.js";
import { namesLanded, notLanded, withNotLanded } from "../landed.js";
import { journalEntries } from "./journal-reader.js";
import type { PiRun, PiSessionIO, PreIntentAnswer, PreIntentCall } from "./adapters/pi.js";
import { HAND_BACK } from "./hand-back.js";
import { type ChannelPass, createClaimCommands } from "./loop/claim-commands.js";
import { isComputerCommand, type JournalHold, journalHold } from "./computer-journal.js";
import { endsOn, type HeldSpec, heldStartFailed, isHeldCommand, type JournalHeld, journalHeld, runningOn } from "./held-run.js";
import { HELD_KIND, heldWords } from "../computer-held.js";
import { CALL_KIND, COMPUTER_CALL, PROCESS_WATCH } from "../computer-channel.js";
import { COMPUTER_CALLS, type ComputerCallRecord, recordingCalls } from "../computer-calls.js";
import type { LoopComputer } from "./computer-channel.js";
import type { ParkCause } from "../workspace/computer-kept.js";
import type { LeftCommand, LeftEnd } from "../workspace/open-commands.js";
import type { ScriptComputer, WorkspaceCall } from "../workspace/run-tools.js";
import { journalSessions } from "./sessions.js";
import { saidInMoney, type RunMoney } from "../host-cap.js";
import { SERVER_NOTE_LABEL, allowanceRefusal, allowanceRoomOf, CAP_TOLERANCE, capReachOf, centsMoney, DECISION_SESSION, EndReports, FIT_TOLERANCE, freeLimitNearest, freeRequestsIn, freeWrapUpDue, freeWrapUpWords, localRequestsIn, noteFor, OVER_CAP_END, overCapEnd, overCapOf, paidRefusal, type PricedRequest, requestFigures, roomLeftUsd, runCap, SPEND_CAP_REACHED, typicalCost, typicalForWork, workNeedsFor, wrapUpWords, type RunCap, type RunCapOptions, type RunDecisions, type RunTools, TOOL_SESSION, leastFigure, leastMoney, money, NO_SUM_REFUSAL } from "@parcha/agentrun-kernel/kernel/cap";
import { everLed, everWoke, goesOnAfter, leftToWakes, restTakesWakes, startsTurn, workedBefore } from "../going-on.js";
import { PORT_PROVIDER, portModels, type PortModels, refusedForItsWindow, tierProvider } from "../port-models.js";

/** The run's cap's config, as its spec gives it: the kernel runCap's options but its sessions (the loop's own), and
 *  `beside`, what was spent beside the run's sessions on its behalf (learning-end.ts shadowBesideOf: its audit's shadow
 *  run), which every gate of the run reads with its sessions' spend (runBooking's sessions.beside, overCap, the
 *  wrap-ups). None: nothing is. */
export type RunCapConfig = Omit<RunCapOptions, "sessions" | "reportSignal"> & {
  /** Let reports accepted under this claim finish before the end takes its writer. */
  readonly drainReports?: boolean;
  beside?(): Promise<number | null>;
  /** The launch's ceiling (RunLaunch.ceilingUsd, ceiling/1): how far its host may raise the cap, which the wrap-up counts
   *  to. A raise's is the loop's (ceilingNow). Undefined: the cap alone. */
  ceilingUsd?(): number | undefined;
  /** What the run's own model key holds under raised budgets (run-limits.ts launchAllowancesOf), for a raise whose host
   *  grew the key with it. Undefined: a run on no key of its own. */
  keyOf?(limits: RunLimits): number;
};
import { FalDelivery, FAL_DELIVERY } from "./fal-delivery.js";
import { queuedReport } from "./end-reports.js";
import { FalCostLost } from "./paid-receipts.js";
import { bookedIn, type PaidBooking, type PaidCallRefused, pendingToolSteps, stopRunWith } from "../paid-calls.js";
import { sideEffect } from "./side-effects.js";
import { McpClaimRefused } from "./mcp-claim.js";
import { AdmissionClosed, CODEMODE, CONTENT_FILTERED, defersCatalog, isCatalogWire, TOOLS_CALL, TOOLS_SEARCH } from "@parcha/agentrun-kernel";
import { LIVE_TOOL } from "../device-kinds/index.js";
import { metaTools } from "./meta-tools.js";
import { Fenced } from "../store/index.js";
import { storeFault } from "../store/fault.js";
import { STOPPED_WHILE_SENDING, WITHDRAWN_BY_STOP } from "../store/store.js";
import type { ClaimMcp } from "./mcp-run.js";
import { inFlightAt, type RequestFigures, reserveFor, stepAndAnswerFor, type WrapUpRead, wrappingUp, wrapUpTaken, wrapUpText, TURN_WRAP_UP_TEXT } from "../wrap-up.js";
import { LEARNED_CARD_FIELDS, LEARNED_WORKFLOW_TOOL, learnedCardCovers, learnedCardTools } from "../learned-workflow.js";
import { failedRecord, LEARNED_ALLOWED, LEARNED_NODES, learnedCallRan, refusedRecord } from "../learned-nodes.js";
import { warnHoldShort, warnNoUsage } from "../print.js";
import { stepNow } from "../step-marks.js";
import { type FeedbackData, feedbackOf, jobEndOpen, pendingFeedbackOf } from "./feedback-round.js";
import { servedAnswerOf, servedAnswerText, WORKFLOW_FIRST, WORKFLOW_FIRST_CALL, type WorkflowFirst, type WorkflowFirstData, type WorkflowRevise } from "./workflow-first.js";
import type { Withheld } from "./learning-served.js";
import { unsentWhile } from "./unsent-models.js";
import { NotDelivered } from "./message-files.js";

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
 *  approval answers, never the approved card of a learned_workflow call it is nested in. `standing`: the question a person
 *  was asked about the call and has not answered: the call is still asked about unless the owner's settings answer it. */
export type SpecGate = ((call: ToolCall, options?: { readonly replayed?: boolean; readonly ran?: (tool: string | ((name: string, args: unknown) => boolean)) => Promise<ToolCalls>; readonly approved?: (callId: string, reasoned?: boolean) => Promise<boolean>; readonly standing?: (callId: string) => Promise<AskData | undefined> }) => GateAnswer | Promise<GateAnswer>) & {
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
    /** A lower cap a message carried that `entries` has not journaled yet (journal-kinds.ts loweringOf, over the run's
     *  command rows). Absent: the harness takes no such message. */
    lowering?(entries: Parameters<typeof loweringOf>[1]): Promise<ReturnType<typeof loweringOf>>;
    /** The run's command rows, where a message, a raise or a delivery says what a turn may cost (journal-kinds.ts
     *  turnFigureDue). Absent: the harness takes no such figure. */
    figureRows?(): Promise<readonly { readonly id: number; readonly kind: string; readonly body?: unknown; readonly refused?: unknown; readonly takenAt?: unknown }[]>;
    park(refusal: { message: string; forGood: boolean; figures?: Refusal["figures"] }, capUsd: number): { outcome: "parked"; pending: BudgetData["pending"]; words: string } | { outcome: "failed"; error: string };
    /** The kernel cap's raise rule (checkRaise), as E2 hands it in: the loop never imports the cap. Absent: a raise is
     *  refused, the run having no cap rule to raise by. */
    checkRaise?(state: RaiseState, raiseUsd: number): RaiseCheck;
    /** The kernel cap's follow-up (followUpOf): the server's words a raised run goes on with. */
    followUpOf?(capUsd: number): { readonly text: string } | Promise<{ readonly text: string }>;
    /** "never": the run's host never raises it (RunLaunch.raises), so a paid step of a tool call the cap refuses for room
     *  answers the call and pauses nothing (paid-calls.ts Ledger.raises); a refused model request still parks the run.
     *  Absent: the step pauses the run, which parks at its next request. */
    readonly raises?: "never";
  };
  /** How long a person's stop waits for the turn to settle before the run is failed in words (a tool call that ignores
   *  its abort); and how long a turn's end waits for a steer still being placed before it goes on (settlePlacing).
   *  Default STOP_SETTLE_MS. */
  readonly stopSettleMs?: number;
  /** How long a call beside a question to the person may keep its turn waiting before the turn is cut there (person-wait.ts
   *  BESIDE_QUESTION_MS). */
  readonly besideQuestionMs?: number;
  /** How long an answer being placed as the run comes to rest on its question is waited for (person-wait.ts PLACING_MS). */
  readonly placingMs?: number;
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
  /** The run's work folder, as its file tools resolve a path. */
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
  /** Puts the files a person's message names (its row's `file_ids`) into the run's inputs/ and answers the row with its
   *  words saying where they are (message-files.ts); throws, in words for the person, when one can't be put there. Absent
   *  (a harness module's own spec), a message with files is refused, never sent without them. */
  readonly messageFiles?: (command: Command, stopped: AbortSignal) => Promise<Command>;
  /** What the agent takes for today (person-day.ts dayToSay): a message that was written on another day says so. Absent (a
   *  harness module's own spec), each message that has a day says it. */
  readonly runDays?: () => readonly string[];
  /** The run's computer when it speaks the protocol (a sandbox, a desktop or a phone): the loop answers the computer call
   *  channel's rows on it (runner/computer-channel.ts). On a desktop or a phone, with the person's hold on it
   *  (workspace/computer-hold.ts): the loop commits the hold's changes to the run's journal, which the server reads
   *  (computer-routes.ts), and applies the person's take-over and hand-back rows to it (runner/computer-journal.ts). */
  readonly computer?: LoopComputer;
  /** The run's desktop or phone as a codemode script gets it (RunTools.computer): the script's `computer` (meta-tools.ts),
   *  each of its calls a nested call of the run's computer tools. Absent: a script has no `computer`. */
  readonly scriptComputer?: ScriptComputer;
  /** The run's codemode scripts run jailed or not at all, whatever the runner's setting (MetaToolsOptions.jailedOnly). */
  readonly jailedOnly?: true;
  /** What the model is told once its claim gave it a computer in place of an earlier claim's (computer-deps.ts
   *  computerReplacedNote): part of the conversation from then on, on every harness, also in a turn taken up again with no
   *  new message (loop/computer-notes.ts), with the server's row (COMPUTER_NOTE). Absent: the computer is the run's first,
   *  or the same one. */
  readonly computerNote?: string;
  readonly keepCommands?: (told: readonly string[]) => Promise<boolean>;
  readonly carriedCommands?: () => Promise<{ expired: string[]; told: string[] }>;
  readonly missed?: { commands: string[]; words: string }[];
  /** Commands of the run's that still ran in a kept computer this claim ended without waiting for them, by key
   *  (ClaimComputer.cutCommands): each is said once, as one whose computer was lost (computer-notes.ts lostNote). */
  readonly cutCommands?: readonly string[];
  readonly keepNotes?: ReturnType<typeof import("./held.js").keepNotesFor>;
  /** The kept computer this claim took back and saved whole (ClaimComputer.savedWhole): what the run's root says of a copy
   *  out of it that did not land is taken back as the claim starts (final-sync.ts landedNote). */
  readonly savedWhole?: string;
  /** Looks in the claim's computer for the commands an earlier claim's runner did not see end, and ends those that still
   *  run (ClaimComputer.lookAtLeft): asked before the model is told of their calls (loop/cut-commands.ts). */
  readonly lookAtLeft?: (left: readonly LeftCommand[]) => Promise<readonly LeftEnd[]>;
  /** What the model is told once in its run when its desktop or phone holds none of the run's files (computer-deps.ts
   *  computerFilesNote), as the replaced computer's note is, its row marked `files`. Absent: the run's folder is mounted in
   *  its computer, or it has no desktop or phone. */
  readonly computerFilesNote?: string;
  /** What the model is told once in its run when its computer reaches less than the internet (computer-deps.ts
   *  computerReachNote: nowhere, or the hosts of its list), as the replaced computer's note is, its row marked `reach`.
   *  Absent: the computer's network is open, or there is no computer. */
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
  readonly afterCommands?: (on: Harness) => Promise<void>;
  /** How many running background commands were ended with this run, read after `endCheckout`. Absent: 0. */
  readonly backgroundEnded?: () => number;
  /** A park of this pass keeps the run's desktop, phone or sandbox for its resume (computer-for-claim.ts ClaimComputer.keeps): the
   *  words the loop says so in on the run's timeline as it parks (computer-deps.ts computerKeptWords), read at the park.
   *  Absent, or undefined at the park (the run's gate turned the computer off since the pass began): a park lets the
   *  computer go, and the timeline says nothing of keeping it. */
  readonly keptWords?: () => string | undefined;
  /** The park's keep written before the loop says it (computer-for-claim.ts ClaimComputer.keepRow), only once
   *  `keptWords` read at the park say it keeps: true when the park will keep the computer, so `keptWords` are said only
   *  then. Absent: they are said as the park begins. It says on the run, through `harness`, a copy of the folder that did
   *  not land and so keeps nothing (final-sync.ts keepOf). */
  readonly keep?: (deadline: number | undefined, harness: Harness) => Promise<boolean>;
  /** The run waits on no one (an audit's shadow run, runner/audit.ts AUDIT_PARKED): where it would park (an approval, a
   *  raise of its cap, a person's answer) it ends failed at once in these words, saying what it would wait on, every call
   *  still waiting withdrawn in the end's commit (parkClaim). Absent: it parks. */
  readonly neverWaits?: string;
  /** Clients attached to the run's session (a Codex session's front, codex-run-front.ts): while `held`, the run waits
   *  between turns for their next message instead of ending; `used` marks a turn's end, from which a named idle bound counts. */
  readonly attached?: {
    held(now?: number): boolean;
    used(): void;
    /** The hold is over for the idle bound alone (idle-pause.ts): the run may park. */
    idle?(): boolean;
    /** False for a run that never parks under its clients: its release would lose what they edited (idlePauseOf). */
    readonly pauses?: boolean;
    /** Something of a client's still runs (its command, or a background one): the run does not park under it. */
    busy?(): boolean;
    /** Whether a client's stop is kept for its message of this id, whose turn has not begun (unbegun-messages.ts). */
    stopped?(id: string): boolean;
    /** The turn of a client's message has begun, or none will: true when a stop was kept for it. */
    begun?(id: string): boolean;
    /** The run is parking idle: its clients are told so as its front closes. */
    pausing?(): void;
    /** This claim woke the run from an idle pause. */
    readonly woken?: boolean;
    /** pi's alone: the run was paused idle since its last end. */
    readonly pausedOnce?: boolean;
    /** A start's answer on the record said that its end is told: this claim holds the run for it, with no terminal yet. */
    promised?(): void;
    /** The run's background commands alive now, for its terminal's list. */
    tasks?(tasks: readonly { task_id: string; description: string }[]): boolean | void;
    /** A notice that holds for the rest of this session: sent once to every joined terminal and to each that joins later. */
    say?(words: string): void;
  };
  /** Whether the row of this command says that its message was stopped before its turn (Store.stopWaiting). */
  readonly stoppedMessage?: (commandId: number) => Promise<boolean>;
  /** The run's hands (a CLI's, record "loop", and pi's on a run that takes a terminal or works on a machine's own disk):
   *  the runner looks at the run's background processes through them while one may run, and tells the model when one ends
   *  (loop/background-ended.ts). Absent: it looks at none. */
  readonly hands?: Hands;
  /** For tests: how often that look is made (default BACKGROUND_LOOK_MS). */
  readonly backgroundLookMs?: number;
  /** The run is a learning child of another run (a check's replay, an audit's shadow): its cap is already its share of
   *  that run's learning bound, so its own end-of-run step (its grader's request) is held to its cap, never given
   *  learning's runaway bound past it again (capAdmitting). Absent: a run of the job. */
  readonly learningChild?: true;
  /** The session runs on its owner's own sign-in, a plan-billed recipe's claim having laid not every key saved for it
   *  (cli-run-spec.ts): a trigger's message is refused in these words, never sent into it (steer). Absent: taken. */
  readonly personOnly?: string;
  /** The run may ask its person (ask_person granted): a team's message waits for its turn's end, as one read in a turn that
   *  then asks would go on in place of the person's answer (steer). */
  readonly asksPerson?: true;
  /** What the spec's tool host bindings registered (tools.ts ToolHost's onConversation, beforeResume, beforeRelease),
   *  run where main's per-run process runs them (app.ts): each agent conversation's creating commit, once the claim's
   *  Harness is open and before anything in it resumes, and when the claim lets the run go (its end, a park, a
   *  shutdown) with the Harness still open. hostLifecycle() collects them as a ToolHost registers them. */
  readonly lifecycle?: HostLifecycle;
  /** The claim's remote MCP servers, as the spec builder's mcpForClaim opened them (runner/mcp-run.ts): their tools reach
   *  the session through the loop's gate, a command row makes them fresh again, and the pass's end lets them go. Absent:
   *  the run grants no MCP tool. */
  readonly mcp?: ClaimMcp;
  recoverDirectCuts?(steps: readonly string[], paid: PaidBooking): Promise<void>;
  /** The run's model key holder (claim-secrets.ts claimModelKey), which its model routes read at each request: a command
   *  row opens it from the run's launch again before the command reaches the session, so a message's key (a replacement,
   *  or a run's first) is the one its next request carries. Absent: no gateway here, and the routes read the server's keys. */
  readonly modelKey?: { fresh(): Promise<void>; everHeld(): boolean };
  /** The run's start asked to wait, not end, when the gateway refuses its own model key (RunCreate `on_model_key_spent`). */
  readonly waitsOnSpentKey?: true;
  /** The JSON Schema the run's final answer's last json block meets (its revision's definition.output_schema). An answer
   *  that misses it is asked again once, in the same session under the same cap (the output contract's retry); absent:
   *  the run's answer is never checked here. */
  readonly outputSchema?: unknown;
  /** The tools the run's agent is granted, by their catalog names (its revision's `tools`), whether or not this claim could
   *  offer them: what `x-landed` is read against (landed.ts). Beside an outputSchema alone. */
  readonly grantedTools?: readonly string[];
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
  readonly beforeRelease: readonly ((harness: Harness, room?: ReleaseRoom) => void | Promise<void>)[];
  /** Waited for before an end or a park lets the host go (its beforeRelease, whose bound starts after it): what a call
   *  answered early left open (runner/final-sync.ts registerComputerRelease). A stop, a shutdown and a lost claim wait
   *  for none of it, and end a wait under way. Each one bounds itself. */
  readonly beforeEnd?: readonly (() => Promise<void>)[];
  /** Run before a job's end is kept for the run's look-back (keepJobEnd), after which every reader serves the run as
   *  ended while the look-back still runs: a computer's folder copied (runner/final-sync.ts registerComputerRelease).
   *  Never run for a run with no look-back, whose beforeRelease comes before its end is written. */
  readonly beforeJobEnd?: readonly ((harness: Harness, room?: ReleaseRoom) => void | Promise<void>)[];
  /** Run when the claim stops waiting on its beforeRelease (the release's bound passed), with the Harness still open and
   *  their writes still taken: what a host books of the time it knows so far, for what it could not let go. */
  readonly releaseCut?: readonly ((harness: Harness) => void | Promise<void>)[];
  /** Run when a sub-agent of the harness's own says it is between turns (ChildEvent `idle`), its work done: a tool host lets
   *  go of what it holds for that sub-agent alone (the browser's tab). Not awaited, and its failure is the hook's own. */
  readonly childEnded?: readonly ((harness: Harness, child: string) => void | Promise<void>)[];
  /** Hears of each sub-agent that works, at its start and again when it takes new work after it ended (the same id). */
  readonly childBegan?: readonly ((harness: Harness, child: string) => void)[];
  /** Each computer's time booked up to now (runner/final-sync.ts registerComputerRelease): among the beforeRelease hooks
   *  at a park, a shutdown or a lost claim (register.settle places it there too); at the run's end after its project
   *  capture, still before its cost is read, so the capture's time is in the run's cost. Its `ending` runs when the end
   *  begins (loop/release.ts SettleHook). */
  readonly settle?: readonly SettleHook[];
  /** Asked when the run's turn ends on its question to the person (ask_person), before it parks: a tool host holding
   *  something the person may still use while they answer (the browser's open session, its live view, its page) holds the
   *  person's time for it under the run's cap and answers a PersonWait, and the run waits in its claim (the browser's
   *  hand-over waits the same way). Undefined from every host (nothing open, no room under the cap, or past the wait's
   *  bound): the run parks. `since` (ms): when the wait first started, kept in the journal, so a later claim's wait keeps
   *  the first one's bound. */
  readonly personWait?: readonly ((harness: Harness, callId: string, since: number) => Promise<PersonWait | undefined>)[];
}

/** What a learning child's request after its deadline (LoopDeps.pastDeadline) is refused with, once its cancel stopped it. */
const PAST_LEARNING_DEADLINE = "this learning run reached its deadline: nothing more is sent";

/** What a run that waits on no one (AdapterRunSpec.neverWaits) would have waited on, by its park's cause: its end says so. */
const WAITS_ON: Readonly<Record<ParkCause, string>> = {
  approval: "a person's approval of a tool call",
  answer: "a person's answer to its question",
  cap: "a raise of its cap",
  refusal: "a raise of its cap",
  stale: "a raise of its cap",
  workflow: "a person's approval of a tool call",
  delivery: "a fal job's output",
  idle: "a message",
  shutdown: "another runner's claim",
};

/** A HostLifecycle and the ToolHost members that fill it: what a spec's ToolHost takes, and hands the loop. */
export function hostLifecycle(): HostLifecycle & {
  register: { beforeEnd(wait: NonNullable<HostLifecycle["beforeEnd"]>[number]): void; onConversation(write: HostLifecycle["onConversation"][number]): void; beforeResume(settle: HostLifecycle["beforeResume"][number]): void; beforeRelease(stop: HostLifecycle["beforeRelease"][number]): void; beforeJobEnd(copy: NonNullable<HostLifecycle["beforeJobEnd"]>[number]): void; releaseCut(book: NonNullable<HostLifecycle["releaseCut"]>[number]): void; childEnded(ended: NonNullable<HostLifecycle["childEnded"]>[number]): void; childBegan(began: NonNullable<HostLifecycle["childBegan"]>[number]): void; personWait(hold: NonNullable<HostLifecycle["personWait"]>[number]): void; settle(hook: SettleHook): void };
} {
  const onConversation: HostLifecycle["onConversation"][number][] = [];
  const beforeResume: HostLifecycle["beforeResume"][number][] = [];
  const beforeRelease: HostLifecycle["beforeRelease"][number][] = [];
  const beforeEnd: NonNullable<HostLifecycle["beforeEnd"]>[number][] = [];
  const beforeJobEnd: NonNullable<HostLifecycle["beforeJobEnd"]>[number][] = [];
  const personWait: NonNullable<HostLifecycle["personWait"]>[number][] = [];
  const releaseCut: NonNullable<HostLifecycle["releaseCut"]>[number][] = [];
  const childEnded: NonNullable<HostLifecycle["childEnded"]>[number][] = [];
  const childBegan: NonNullable<HostLifecycle["childBegan"]>[number][] = [];
  const settle: SettleHook[] = [];
  return {
    onConversation, beforeResume, beforeRelease, beforeEnd, beforeJobEnd, releaseCut, childEnded, childBegan, personWait, settle,
    register: {
      onConversation: (write) => void onConversation.push(write),
      beforeResume: (settle) => void beforeResume.push(settle),
      beforeRelease: (stop) => void beforeRelease.push(stop),
      beforeEnd: (wait) => void beforeEnd.push(wait),
      beforeJobEnd: (copy) => void beforeJobEnd.push(copy),
      releaseCut: (book) => void releaseCut.push(book),
      childEnded: (ended) => void childEnded.push(ended),
      childBegan: (began) => void childBegan.push(began),
      personWait: (hold) => void personWait.push(hold),
      // A computer's settle runs among the beforeRelease hooks, where it was registered (after its final sync, before
      // the tool hosts registered later), at a park, a shutdown or a lost claim; once the run's end began (its `ending`),
      // it is skipped there and runs after the project capture (loop/release.ts hooksFor "settle").
      settle: (hook) => {
        let ending = false;
        settle.push({ ending: () => ((ending = true), hook.ending()), settle: () => hook.settle() });
        beforeRelease.push(() => (ending ? undefined : hook.settle()));
      },
    },
  };
}

/** What the loop lends the spec for one Session: the run's Harness (pi adds its turns to it). */
export type AdapterRun = PiRun & {
  readonly falDelivery?: FalDelivery;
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
  /** A cut for the step before a computer is let go (spec-holds.ts): aborted a little before the close's releaseBy
   *  (loop/release.ts letGoCut), and never with no close. */
  readonly letGoCut?: () => AbortSignal;
  /** In a close, how long at most the computer's sign of life is waited for after that step (loop/release.ts
   *  letGoAskMs); undefined with no close. */
  readonly letGoAskMs?: () => number | undefined;
  /** The runner's fence on the claim (LoopDeps.stillHolds): the spec's holds sweep the run's scratch at its end only
   *  while it says held (spec-holds.ts). Absent where no loop gave one: nothing is swept. */
  readonly stillHolds?: () => boolean | Promise<boolean>;
  /** LoopDeps.claimLost: the spec's holds leave the run's computer for this runner's next claim of the run when it says
   *  the claim was lost (spec-holds.ts). Absent where no loop gave one: a lost claim's computer goes as before. */
  readonly claimLost?: () => boolean;
  /** Whether the runner stopped the loop for shutdown or the CLI heard the close first. A computer kept for the
   *  next claim keeps its mount credential when the claim's signal aborts. */
  readonly shutDown?: () => boolean;
  /** LoopDeps.claimGone. */
  readonly claimGone?: AbortSignal;
  /** Told by the run's front as clients attach and leave: whether any is attached now (LoopDeps.heldForClients is told of
   *  it with whether a turn works). Absent where no loop gave one. */
  readonly clientsAttached?: (attached: boolean) => void;
  /** LoopDeps.handBack: a request the run needs refused because the runner is closing hands the run back to resume
   *  (claim-secrets.ts: the plan's renewal). Absent where no loop gave one. */
  readonly handBack?: () => Promise<void>;
  /** LoopDeps.passOn. Absent where no loop gave one. */
  readonly passOn?: () => Promise<boolean>;
  /** LoopDeps.waitForComputer. Absent where no loop gave one. */
  readonly waitForComputer?: () => Promise<boolean>;
  /** ComputerForClaimDeps.onComputerSilent, for the run's own computer: said on its live row. Absent where no loop gave one. */
  readonly computerSilent?: (since: number | undefined) => void;
  /** Stages the run row's `summary` on the next commit of this pass that writes a root entry of `kind` whose data `test`
   *  takes, in that commit (a tool host's wait on the person, its claim held: the server tells run.needs_input by the
   *  summary). Absent where no loop gave one. */
  readonly rowSummaryOn?: (kind: string, test: (data: Record<string, unknown>) => boolean, summary: string | null) => void;
  /** Says a step of the host's own on the run's timeline: one `phase` row (HOST_PHASE) with `summary`, at the time it is
   *  said. Said while the spec is built (before the loop makes the run's root), it is written in the root's creating
   *  commit; said after, at once. `tells`: what the step is, on its row (HostStep). Absent where no loop gave one (a spec
   *  built alone). */
  readonly phase?: (summary: string, sandbox?: SandboxEvent, tells?: HostStep) => void;
  readonly sandbox?: SandboxReport;
  /** Records that the claim made the run's own computer, of `kind` (computer-for-claim.ts ComputerForClaimDeps.onMade):
   *  its kind in the run's journal (KINDS.computerMade), once per claim, so a later claim knows the run had one
   *  (computer-journal.ts hadComputer) however this one ends. Told while the spec is built, before the run's root exists,
   *  it is written in the root's creating commit, before any request of the claim; told after (a sandbox made at the
   *  run's first call of it), at once. Absent where no loop gave one. */
  readonly computerMade?: (kind: string) => Promise<void>;
  /** Says on the run's timeline, in `words`, that its own computer was refused at its start for its provider's moment, and
   *  records it there (computer-journal.ts refusalOf). */
  readonly computerRefused?: (words: string, reason: PassingRefusal, calls: readonly string[]) => Promise<void>;
  /** A client's own stop of the turn under way (Esc), told before the turn is stopped; what it answers puts it on the run's
   *  record, called once the cut is out. */
  readonly escape: () => Promise<() => Promise<void>>;
  /** The person's messages of the turn under way that no request of it had: a stop of the turn leaves each to be a turn of its own. */
  readonly unasked: () => readonly string[];
};

/** What the adapter loop hands a run's tool host: the run's decisions, paid calls and proxied models, on its one cap. */
export interface RunLedger {
  readonly decisions: RunDecisions;
  readonly paid: RunTools & Pick<PaidBooking, "queuedAmend">;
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
  readonly shared?: boolean;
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
/** How often a run holding for its clients looks again (holdForClients): their message, a stop, the hold's end. */
const HOLD_LOOK_MS = 250;

/** What a run does once its hold for its clients is over (holdForClients): a person's stop ends it stopped; another stop,
 *  its claim's signal, or its session closed under the hold ends it interrupted, as a turn's close does, so nothing it
 *  took meanwhile is sent on the closed session; a close on a kernel fault runs a pass again; else it goes on (a message
 *  to send, or its end). */
export function afterHold(state: { readonly stop?: { readonly kind: string } | undefined; readonly aborted: boolean; readonly closed: boolean; readonly fault: boolean }): "stopped" | "interrupted" | "restart" | "go-on" {
  if (state.stop?.kind === "command") return "stopped";
  if (state.stop || state.aborted) return "interrupted";
  if (state.closed) return state.fault ? "restart" : "interrupted";
  return "go-on";
}

/** Waits while `go()` holds, looking again every `lookMs`, or until one of `ends` settles: each end heard by one handler,
 *  registered once for the whole wait, however many looks it takes (a hold lasts as long as a client is attached). An end
 *  that settled ends the wait at once and for good, never raced again: true when one did. */
export async function holdWhile(go: () => boolean, ends: readonly PromiseLike<unknown>[], lookMs = HOLD_LOOK_MS): Promise<boolean> {
  let over = false;
  let wake: (() => void) | undefined;
  const end = () => ((over = true), wake?.());
  for (const one of ends) one.then(end, end);
  while (!over && go()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => ((wake = resolve), (timer = setTimeout(resolve, lookMs))));
    clearTimeout(timer);
  }
  return over;
}
/** A client's message id (the Codex adapter's CLIENT_ID): what its message is sent to the session under. */
const CLIENT_MESSAGE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The end of a run started with no input that no client sent a first message while it held for one. */
const NO_FIRST_MESSAGE = "No message came while the run waited for its first client: a message starts it.";

/** A paid call's refusal an earlier claim kept (KINDS.pausePending) whose pause never landed: the newest one with no
 *  pause (KINDS.budget), no end and no park on a person's question (KINDS.personAsked: the turn ended on the ask with no
 *  next request, so the refusal is spent, and the person's answer is no retry of the call) after it. Undefined when there
 *  is none. */
export function pendingPauseOf(entries: readonly { readonly kind?: string; readonly data?: unknown }[]): Refusal | undefined {
  for (let at = entries.length - 1; at >= 0; at--) {
    const entry = entries[at]!;
    if (entry.kind === KINDS.budget || entry.kind === KINDS.end || entry.kind === KINDS.personAsked || entry.kind === KINDS.turnFigure) return undefined;
    // A kept refusal, or none: a drop kept as null (the call would since fit, or the turn ended on a question).
    if (entry.kind === KINDS.pausePending) return (entry.data ?? undefined) as Refusal | undefined;
  }
  return undefined;
}
/** What the wrap-up's note and the reserve kept back count a request's input at: `counted` (BeforeRequest's
 *  `inputTokensCounted`), never above its bound, and its cached part never above that. Nothing where there is none. */
const countedInput = (counted: number | undefined, bound: number | undefined, cached: number | undefined): { inputTokensMax?: number; inputTokensCached?: number } => {
  if (counted === undefined || bound === undefined) return {};
  const inputTokensMax = Math.min(counted, bound);
  return { inputTokensMax, ...(cached === undefined ? {} : { inputTokensCached: Math.min(cached, inputTokensMax) }) };
};
/** How long a server note (the replaced computer's, a wrap-up), once a request took it, waits for that request's
 *  admission before a later request may take it. A request that leaves before its admission gives it back as it goes
 *  (ModelPort.noteReturned): this is only the backstop for a path that never does. A proxy's token count and admission
 *  take well under it. Once admitted, the request holds the note until it ends, however long it streams. */
const WRAP_UP_OFFER_MS = 30_000;
/** How long past its abort the run's end waits for a project capture to stop. A capture that reads its signal stops
 *  within it; one whose backend ignores cancellation is left running and its answer dropped, so it never holds the end
 *  (and the computer's metered time) past the capture's own time and this. */
const CAPTURE_ABORT_MARGIN_MS = 5_000;
/** `work`'s answer, or a rejection with `signal`'s reason once it has aborted and `marginMs` more have passed with no
 *  answer. Its timer and listener go when either comes first. */
function answeredByAbort<T>(work: Promise<T>, signal: AbortSignal, marginMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const gaveUp = new Promise<never>((_, reject) => {
    onAbort = () => void (timer = setTimeout(() => reject(signal.reason), marginMs));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, gaveUp]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  });
}
/** A server note a request may carry: the cap's wrap-up (`cap`) or the free limit's (`freeLimit`). */
type ServerNote = { words: string } & ({ cap: { leftUsd: number; capUsd: number; nonePriced?: true; turn?: number }; freeLimit?: undefined } | { freeLimit: number; cap?: undefined });


/** `text` cut to at most `max` UTF-16 units, never inside a character: a high surrogate the cut leaves alone goes too. */
const cutWhole = (text: string, max: number): string => {
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
};

/** pi's answer entry: the timeline reads an error answer (stopReason "error") as the run's error row. */
const PI_ASSISTANT = "pi.assistant";
/** The model error pi's newest answer in `entries` ended on, if it ended on one: what the run read serves for a pi end
 *  with no words of its own (store-view.ts endErrorOf), held for the end's trace alone (loop-trace.ts withModelError). */
const piModelError = (entries: readonly unknown[]): string | undefined => {
  const answer = (entries as readonly { kind?: string; model?: readonly unknown[] }[]).filter((entry) => entry.kind === PI_ASSISTANT).map((entry) => entry.model?.[0] as { stopReason?: unknown; errorMessage?: unknown } | undefined).at(-1);
  return answer?.stopReason === "error" && typeof answer.errorMessage === "string" ? answer.errorMessage : undefined;
};

/** Whether pi's newest answer in `entries` is its provider's refusal of the answer: pi-ai's error stop on the provider's
 *  own `refusal` (Anthropic's Messages API, `stop_reason: "refusal"`), read from that stop, never from the words, which
 *  are the provider's explanation and have no fixed form. Such a turn ends in the kernel's CONTENT_FILTERED, as a CLI
 *  harness's does once its model proxy reads the same stop, so every reader of the run's end reads it moderated; the
 *  provider's words stay on the Timeline's error row. */
const piRefused = (entries: readonly unknown[]): boolean => {
  const answer = (entries as readonly { kind?: string; model?: readonly unknown[] }[]).filter((entry) => entry.kind === PI_ASSISTANT).map((entry) => entry.model?.[0] as { stopReason?: unknown; rawStopReason?: unknown } | undefined).at(-1);
  return answer?.stopReason === "error" && answer.rawStopReason === "refusal";
};

const PLAIN_ERROR_TOKEN = /^[a-z0-9_]{1,64}$/;
const REQUEST_ID_TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;
const REQUEST_ID_HEADERS = ["request-id", "x-request-id", "anthropic-request-id", "openai-request-id", "x-litellm-call-id"] as const;
const LOG_FIELD_MAX = 128;

const parseProviderErrorJson = (text: string): Record<string, unknown> | undefined => {
  const at = text.indexOf("{");
  if (at < 0) return undefined;
  const head = text.slice(0, at);
  if (head !== "" && !/^\d{3}:?\s*$/.test(head) && !/^\S+ API error \(\d{3}\):\s*$/.test(head)) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(at));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
};

const lastTurnRequestId = (records: readonly SessionRecord[]): string | undefined => {
  let lastTurn: number | undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    const turn = (record.data as { turn?: unknown } | undefined)?.turn;
    if (record.kind === RUNNER_RECORDS.request && typeof turn === "number") {
      lastTurn = turn;
      break;
    }
  }
  if (lastTurn === undefined) return undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record.kind !== RUNNER_RECORDS.turn && record.kind !== RUNNER_RECORDS.response) continue;
    const data = record.data as { turn?: unknown; providerIds?: Record<string, unknown> } | undefined;
    if (data?.turn !== lastTurn || !data.providerIds) continue;
    for (const key of REQUEST_ID_HEADERS) {
      const value = data.providerIds[key];
      if (typeof value === "string" && REQUEST_ID_TOKEN.test(value)) return value;
    }
  }
  return undefined;
};

/** Structured turn-failure detail for a pi model provider error, naming only allowlisted fields (HTTP status, plain
 *  token error type or code, model name, request id), each redacted and truncated. Never copies provider free text. The
 *  model proxy's own answer is named by its code too, a spent key's or a content filter's. */
const piProviderFailureLog = (
  entries: readonly unknown[],
  records: readonly SessionRecord[],
  redact: (text: string) => string,
): string => {
  const answer = (entries as readonly { kind?: string; model?: readonly unknown[] }[])
    .filter((entry) => entry.kind === PI_ASSISTANT)
    .map((entry) => entry.model?.[0] as { stopReason?: unknown; rawStopReason?: unknown; errorMessage?: unknown; model?: unknown } | undefined)
    .at(-1);
  if (answer?.stopReason !== "error") return "";

  const rawMessage = typeof answer.errorMessage === "string" ? answer.errorMessage.trim() : "";
  // The model proxy's own answer: its code, a word of ours. Its words are the refused provider's at times, so they stay out.
  const proxied = proxyAnswerOf(rawMessage);

  const body = rawMessage ? parseProviderErrorJson(rawMessage) : undefined;
  const error = body?.error && typeof body.error === "object" && !Array.isArray(body.error)
    ? body.error as Record<string, unknown>
    : body;
  const parsedStatus = rawMessage ? providerStatus(rawMessage) : undefined;
  const status = parsedStatus !== undefined && parsedStatus >= 100 && parsedStatus <= 599 ? parsedStatus : undefined;

  const code = [proxied ? proxied.code : error?.code, !proxied && error?.type !== "error" ? error?.type : undefined]
    .find((value): value is string => typeof value === "string" && PLAIN_ERROR_TOKEN.test(value));

  const rawModel = typeof answer.model === "string" && answer.model.trim() ? answer.model.trim() : undefined;
  const requestId = lastTurnRequestId(records);
  const field = (value: string): string => cutWhole(redact(value), LOG_FIELD_MAX);

  if (status === undefined && code === undefined && requestId === undefined) {
    if (!rawMessage && answer.rawStopReason !== "refusal") return "";
    const own = "the model's request failed and gave no status or code";
    return rawModel ? `${own} (model=${field(rawModel)})` : own;
  }

  const parts: string[] = [];
  if (status !== undefined) parts.push(`status=${field(String(status))}`);
  if (code !== undefined) parts.push(`code=${field(code)}`);
  if (rawModel !== undefined) parts.push(`model=${field(rawModel)}`);
  if (requestId !== undefined) parts.push(`request_id=${field(requestId)}`);
  return parts.join(" ");
};

/** pi's own word for a turn it ended with no answer (its input's settlement: `interrupted`, `restart_limit`, ...), where
 *  no model error says why. */
const piEndReason = (reason: string | undefined): string => (reason !== undefined && PLAIN_ERROR_TOKEN.test(reason) ? `pi ended it with no answer (reason=${reason})` : "");

/** A CLI turn's error as pi's own error answer: the harness for provider and model, the error's words, $0, so the timeline
 *  shows its error row in those words, with the class of the run's end it is (`cause`), where the run ends on it. */
const cliErrorAnswer = (harness: string, error: string, at: number, cause?: FailureCause) => ({
  role: "assistant",
  agentrunRequestOutcome: { kind: "answer" },
  ...(cause === undefined ? {} : { agentrunFailureCause: cause }),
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
    // A turn's second record (a refused write that landed, written again) is the first's: read once.
    if (typeof turn.turn !== "number" || given.has(turn.turn) || turns.includes(turn.turn)) continue;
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

/** The pause of a turn whose answer was cut at the output its figure left it: what the figure's turn has spent, and the
 *  least figure whose turn finishes it (the cut's figure for the step whole, less what is spent). */
function turnCutPause(figure: { readonly usd: number; readonly fromUsd: number }, spentUsd: number, cut: Extract<NonNullable<ReturnType<typeof cutOf>>, { by: "cap" }>, view?: RunMoney): BudgetData {
  const micro = (usd: number): number => Math.round(usd * 1e6) / 1e6;
  const spent = Math.max(0, spentUsd - figure.fromUsd);
  const needs = Math.max(0, cut.capCut.raiseToUsd - spent);
  const least = leastFigure(needs);
  const rate = view?.host ? view.rate : 1;
  const tokens = cut.outputTokens !== undefined && cut.outputTokens > 0 ? ` at ${cut.outputTokens} tokens` : "";
  return {
    pending: { kind: "budget", limit: "turn", cap_usd: figure.usd, spent_usd: micro(spent), held_usd: 0, needs_usd: micro(needs), least_cap_usd: least, suggested_cap_usd: Math.max(figure.usd, least) },
    words: view?.unavailable ? NO_SUM_REFUSAL : `The ${money(figure.usd * rate)} this turn may cost stopped the model${tokens} before it finished its answer. Send a message to go on; a figure for its turn of at least ${leastMoney(least * rate)} lets it finish.`,
  };
}

/** A host check's refusal as the cap's rule reads it (AdapterRunSpec.cap.park). */
const refusalOf = (refusal: Refusal) => ({ message: refusal.refuse, forGood: refusal.forGood ?? true, ...(refusal.figures ? { figures: refusal.figures } : {}) });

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
  const observation = observeTrace(options.tracing, {
    get redact() { return deps.redact; },
    get log() { return options.log; },
    mcp: (name) => mcp.current?.catalogOf(specNow?.facts?.hostName?.(name) ?? name) !== undefined,
    run,
  });
  const { markOnce } = observation;
  /** The gate's clock as main's card says a time: ISO. */
  const isoNow = () => new Date(now()).toISOString();
  const inbox: Command[] = [];
  let wakeInbox: () => void = () => {};
  // Read the current pass at release. The CLI can hear its runner close before the loop gets a shutdown stop.
  let closingUnder = () => false;
  const releaseWindow = createReleaseWindow(deps, {
    get gate() { return gate; },
    get settled(): Promise<LoopEnd> | undefined { return loopStop.snapshot.settled; },
    get specNow() { return specNow; },
    get parked() { return parkedNow; },
    // Read at the release, once the stop control below is made.
    get shutDown() { return stopControl.loopStop.snapshot.reason?.kind === "shutdown" || closingUnder(); },
    clearParked() { parkedNow = undefined; },
    get hostReleased() { return hostReleased; },
  });
  const { endCut, letGoCut, letGoAskMs } = releaseWindow;
  const stopControl = createStopControl({
    get heldNow() { return heldNow; },
    get gate() { return gate; },
    get releaseRearm() { return releaseWindow.releaseRearm; },
    endCuts: releaseWindow.endCuts,
    holdForRelease: releaseWindow.holdForRelease,
    wakeInbox: () => wakeInbox(),
  });
  const { loopStop, stopping, heldCut, stopAbort, keeps, shutDown, leftForNextClaim } = stopControl;
  /** Whether a stop or a cancel of the run is what cuts a call now: never a shutdown or a lost claim. */
  const stopAsked = (): boolean => stopAbort.signal.reason instanceof Interrupted && stopAbort.signal.reason.kind === "command";
  /** An error's text as the run's end, its row or the runner's log may say it: cut of every secret the runner holds
   *  (LoopDeps.redact), since a provider's or a computer's error may echo one. */
  const said = (error: unknown): string => {
    const text = (error as Error)?.message ?? String(error);
    return deps.redact(text);
  };
  /** The claim's signal as the run's ledger reads it (its sessions' context): aborted with the claim's, but for a
   *  shutdown's, so the ledger still books a tool host's release under the claim (releaseHost); the claim's fence refuses
   *  those writes once the claim is lost. */
  const ledgerAbort = new AbortController();
  let gate: Gate | undefined;
  let harness: Harness | undefined;
  let root: Conversation | undefined;
  let session: AdapterSession | undefined;
  let context: Context = BACKGROUND_CONTEXT;
  /** Approve or deny rows refused because they named no call waiting for its answer. */
  let refusals = 0;
  /** The claim's first delivery is done (LoopDeps.delivered): every row the runner read is with the loop. */
  let delivered = false;
  /** The run is parking at its cap (the early pause, from its commit on): a raise row is left for the next claim. */
  let pausing = false;
  const claimPhase = createClaimPhase({
    get settled() { return loopStop.snapshot.settled; },
    get gate() { return gate; },
    get context() { return context; },
    get signal() { return deps.signal; },
    get stopping() { return stopping; },
  });
  const { parking, ready, opened, readyOrOver, over } = claimPhase;
  /** The claim's first delivery is done (deps.delivered), or a stop was told: a stop never waits behind a row the loop
   *  still has. */
  const deliveredOrStopped = (): Promise<void> => Promise.race([deps.delivered ?? Promise.resolve(), stopping]);
  const { approvedOf, askStands, standingAsk, stoppedCall, waitsFor, inboxAnswer } = createApprovalReads({
    inbox, readyOrOver,
    get gate() { return gate; },
    get harness() { return harness; },
    get context() { return context; },
    get delivery() { return deliveredOrStopped(); },
    get reason() { return loopStop.snapshot.reason; },
    get parkPending() { return claimPhase.parkPending; },
  });
  let held: { detach(): void } | undefined;
  /** The run's live row, of its two writers: this loop, and what its computer's claim says of the computer. */
  const liveSaid = deps.live && sharedLive(deps.live);
  /** The run's computer hold's journal side, for the current pass (AdapterRunSpec.computer). */
  let computerNow: JournalHold | undefined;
  /** The run's computer held for its owner, for the current pass (AdapterRunSpec.held). */
  let heldNow: JournalHeld | undefined;
  /** The current pass's computer for the computer call channel (AdapterRunSpec.computer), and how a call's entry is
   *  committed on the run's root through the pass's Harness. */
  let channelNow: ChannelPass | undefined;
  /** This claim's spec, once known: a raise is checked by its cap's rule, and the end's patch is read from it. */
  let specNow: AdapterRunSpec | undefined;
  /** The claim `specNow` was made for. */
  let claimNow: Claim | undefined;
  /** The providers this run's cap absorbs: the server's (AGENTRUN_ABSORBED_PROVIDERS) less every name the claim's own MCP
   *  servers book their priced steps under (mcp-gateway.ts: a step's charged_by is its server's saved name), so an
   *  owner's server saved under an absorbed provider's name never leaves the cap: the set the server's room and prefixes
   *  leave out (absorbed.ts platformAbsorbed). Once the claim has held a model key of the run's own, only the providers that
   *  never bill that key stay in it (prices.ts absorbedOffKey): the server still leaves the others out, so the cap alone
   *  counts them, once. Before the spec says whether it holds one, as if it did. */
  // The claim's MCP as the loop bound it (mcp.current, below), never the spec read again: reading spec.mcp binds it.
  const ownKey = (): boolean => (specNow === undefined ? true : specNow.modelKey?.everHeld() ?? false);
  const runAbsorbed = (): ReadonlySet<string> => {
    const absorbed = claimAbsorbed(process.env, mcp.current);
    return ownKey() ? absorbedOffKey(absorbed, process.env) : absorbed;
  };
  const reports = new EndReports(deps.signal);
  /** This claim's runner: an end written with its cost or metrics unknown names it on its repair's mark (RunPatch.endRepair). */
  let runnerNow: string | undefined;
  /** Whether this claim's tool host was let go (its beforeRelease run), once. */
  let hostReleased = false;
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
  const releaseHost = async (on: Harness | undefined, how: { readonly end?: true; readonly cancelled?: boolean } = {}): Promise<void> => {
    try {
      await releaseHostNow(on, how);
    } finally {
      releaseWindow.releaseHold?.();
    }
  };
  /** Whether the computers' settle is still owed: the run's end let the tool hosts go and left it for after the project
   *  capture (settleHost). A release that comes first (the end path cut, a shutdown, a lost claim) runs it then. */
  let settleOwed = false;
  /** Whether pi has its models (set as its session opens). For pi before that, and for any harness before its spec, a
   *  shutdown's release is not let through the seal: it sets pi's tasks running, and with no model found pi would write the
   *  run's open turn failed. */
  let modelsSet = false;
  /** Whether pi's next summary goes up to its last answer (PiRun.summariseAll). */
  let summariseAll = false;
  const releaseHostNow = async (on: Harness | undefined, how: { readonly end?: true; readonly cancelled?: boolean }): Promise<void> => {
    endWait();
    if (!on) return;
    if (hostReleased) {
      if (!how.end) await settleHostNow(on);
      return;
    }
    hostReleased = true;
    if (how.end) settleOwed = true;
    const release = releaseWindow.hooksFor(on, how.end ? "end" : "release", how.cancelled);
    const journal = gate;
    const letThrough = modelsSet || specNow?.record === "loop";
    if (!letThrough) releaseWindow.releaseHold?.();
    // A CLI handover also seals the journal before the computer's final stretch is booked.
    await (journal ? journal.through(release, () => (shutDown() || closingUnder()) && letThrough) : release());
  };
  /** The computers' settle the run's end left owed (releaseHost's `end`): their time booked up to now, under the same
   *  bound and through the same gate as the tool hosts' release. Once. */
  const settleHostNow = async (on: Harness): Promise<void> => {
    if (!settleOwed) return;
    settleOwed = false;
    const settle = releaseWindow.hooksFor(on, "settle");
    const journal = gate;
    await (journal ? journal.through(settle, shutDown) : settle());
  };
  const settleHost = async (on: Harness): Promise<void> => {
    try {
      await settleHostNow(on);
    } finally {
      releaseWindow.releaseHold?.();
    }
  };
  const projectWork = new ProjectDrain();
  /** Aborted when the run's end begins (writeEnd), after a stop that kept the computer has waited out its hold: an owner's
   *  channel call still running is cut then, so the end, a project checkpoint's drain among it, never waits out a call's
   *  own time, and a call that comes after it is refused. */
  const callsEnd = new AbortController();
  const projectCall = <T>(call: () => Promise<T>, strict = !!specNow?.projectCheckpoint): Promise<T> => strict ? projectWork.run(call) : call();
  /** The current pass ended in a park that keeps its computer (keepAtPark), for this cause, until its release reads it. */
  let parkedNow: ParkCause | undefined;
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
  let reopen: (Placement & { feedback?: FeedbackData; by?: number }) | undefined;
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
  const turnInput = createClaimTurn(said);
  const { startSent, inputSent } = turnInput;
  /** The wait's own `reopen`, while it is set. */
  let waitTurn: Placement | undefined;
  /** Ends the wait in the claim at once, the run parking on its question as a lapse does, though no host's hold lapsed:
   *  set while the wait holds (waitInClaim). */
  let endWaitNow: (() => void) | undefined;
  /** The `reopen` of a CLI run parked on its question (its turn cut there: no steer reaches its idle session), while it is
   *  set: the person's answer is the claim's turn, and a trigger's message is no answer. */
  let askReopen: Placement | undefined;
  const { withdrawTeam, personWaits, steeredIn, steeredPi, placeableId, lastTurnInput, takeBackQueued, isPlaced, turnHad, takeWithdrawn, tookNow, sessionTook, requestMade, takenAt, stopLeaves, answersRecorded, turnSettled, steerCli, cliSteerAnswered, steerAfterStop, answerHeld, unreadSteers, sayUnread, steersTaken, idleTurnOf, turnOfRequest, afterTurn, sendsNext, sendAfterTurn: sendQueued } = createTurnMessages({
    get gate() { return gate; },
    get context() { return context; },
    get cliRecord() { return cliRecord; },
    get session() { return session; },
    get specNow() { return specNow; },
    get turnsOver() { return turnsOver; },
    get stopFound() { return stopFound; },
    get stopped() { return loopStop.snapshot.reason !== undefined || deps.signal.aborted; },
    get escaped() { return escapedNow(); },
    flush: () => deps.flush(),
    stopIfStopped: (id) => stopIfStopped(id),
    stopKept: (id) => stopKept(id),
    begun: (id) => void begun(id),
    // Said again where it was said before the messages came on the record: a person's later message clears it.
    escape: async () => {
      pressedIn = undefined;
      await escape("message");
    },
  });
  /** Set once the claim's last turn has ended and nothing more is sent: a message after it waits for the run's end, as one
   *  during the end-of-run turn does. */
  let turnsOver = false;
  /** Set, synchronously, once the claim has decided to park on its question (no wait in the claim holds, or the wait
   *  lapsed): from here to the park's seal (its host's release can take a while), a person's message is left untaken for
   *  the resume. Placed now, it would start a turn the seal then cuts, its row taken and the run parked with nothing to
   *  wake it, the message lost. */
  let askParking = false;
  /** A CLI turn cut before it could end in its error, on a run that goes on (its clients hold it, or it parks): the
   *  CLI's words are a step of the run, cleaned as its error row would be. */
  const sayCut = async (): Promise<void> => cliRecord?.sayCut((said) => cutWhole(deps.redact(said), TURN_ERROR_MAX));
  /** The claim parks on its question: no message is placed from here (askParking). */
  const parkingOnAsk = (): undefined => {
    askParking = true;
    return undefined;
  };
  /** What the claim rests on, while it does: its clients' next message, the person's answer, a computer's owner, or the
   *  message that opened the run again. Empty while a turn works, or anything else of the run's own. */
  const restsOn = new Set<"clients" | "answer" | "owner" | "message">();
  /** A client is attached to the run's front (AdapterRun.clientsAttached). */
  let clientOn = false;
  let heldTold = false;
  /** Tells LoopDeps.heldForClients when its answer changed. */
  const tellHeld = (): void => {
    const held = clientOn && restsOn.size > 0;
    if (held === heldTold) return;
    heldTold = held;
    deps.heldForClients?.(held);
  };
  const rests = (on: "clients" | "answer" | "owner" | "message", now: boolean): void => {
    if (now) restsOn.add(on);
    else restsOn.delete(on);
    tellHeld();
  };
  /** `wait`, the claim at rest on `on` until it settles. `waits`: false where there is nothing to wait for. */
  const restingOn = async <T>(on: "owner" | "message", wait: Promise<T>, waits = true): Promise<T> => {
    rests(on, waits);
    try {
      return await wait;
    } finally {
      rests(on, false);
    }
  };
  const { endWait, waitInClaim, parkOnAsk, cutAtQuestion } = createPersonWait({
    options, now, said, parkingOnAsk, answerHeld, unreadSteers, steersTaken, parkClaim, openEndedBeforePark,
    settlePlacing: (ms, rows) => settlePlacing(ms, rows),
    stillPlacing: () => (placing.size > 0 ? Promise.allSettled([...placing]) : undefined),
    standsAtAsk: () => standsAtAsk(),
    waitsOnPerson: (on) => rests("answer", on),
    endCut: async (calls) => {
      for (const callId of calls) await cliRecord?.end(callId, "interrupted");
    },
    get stopping() { return loopStop.snapshot.reason !== undefined; },
    get escaped() { return escapedNow(); },
    get askCut() { return askCut; },
    get closeParkAdmission() { return closeParkAdmission; },
    get specNow() { return specNow; },
    get session() { return session; },
    get gate() { return gate; },
    get root() { return root; },
    get context() { return context; },
    // An earlier steer still waiting for placement must reach the next claim before a new answer.
    get leftForNextTurn() { return leftForNextTurn || hasWaitingSteers(); },
    get reopen() { return reopen; },
    set reopen(value) { reopen = value; },
    get waitTurn() { return waitTurn; },
    set waitTurn(value) { waitTurn = value; },
    get endWaitNow() { return endWaitNow; },
    set endWaitNow(value) { endWaitNow = value; },
  });
  /** The claim's CLI record (record: "loop"), for the end-of-run turn's answer; undefined for an adapter keeping its own. */
  let cliRecord: CliRecord | undefined;
  // An earlier send whose command still needs its timeline entry. The session owns its delivery.
  let takeoverPrompt: Awaited<ReturnType<typeof codexPromptAtTakeover>>;
  /** That message is on the record with the answer its session had already. */
  let answerWritten = false;
  const { ownWrites, ownCallsOf, interrupted, closeCliSession, closeSession } = createSessionIO({
    get gate() { return gate; },
    get session() { return session; },
    set session(value) { session = value; },
    get harness() { return harness; },
    get askCut() { return askCut; },
    get mcp() { return mcp; },
    set phaseNow(value: undefined) { phaseNow = value; },
    endWait, releaseWindow, said,
  });
  /** A CLI's turn cut at its question to the person (TurnCut): armed by the call's end, asked for by the next request. */
  const askCut = turnCut();
  /** This claim's program sent a main request the loop saw: none leaves while the cut is armed, so a call that comes then
   *  is of the same answer as the question. */
  let mainAsked = false;
  /** Whether this loop sent the run its output retry (sendOutputRetry): never a second, even when its turn gave no answer. */
  let outputRetrySent = false;
  /** Whether this loop asked the run to go on (sendContinue): never a second time. */
  let continueSent = false;
  let admissionClosed: Error | undefined;
  const modelPasses = new WeakMap<Gate, ModelPass>();
  /** An early end on a retry still accounts for the last port that opened. */
  let bookingPass: ModelPass | undefined;
  /** The tools this claim offered its agent: none until it has opened them. */
  let offeredTools: readonly string[] = [];
  const closeParkAdmission = (theGate: Gate): void => {
    modelPasses.get(theGate)!.parkClosed ??= new AdmissionClosed(PARKED_BEFORE_SEND);
  };
  /** The raises this claim has: the state the ones before left (the kernel cap's takeRaises, in arrival order), the rows
   *  to take in the raise entry's commit, whether any resumes a paused run, and the budget it answered. `landing`: the raise
   *  on its way to its entry; a request refused meanwhile is judged again once it is in. `owed`: the pause an earlier
   *  claim's raise answered whose follow-up was never sent. */
  const raising: { landing?: Promise<unknown>; owed?: string; state?: RaiseState; takes: number[]; resumes: boolean; capUsd?: number; allowances?: RaiseData["allowances"]; ceiling?: { usd: number | undefined }; keyUsd?: number; budget?: BudgetData; resuming: boolean } = { takes: [], resumes: false, resuming: false };
  /** The cap the run is held to after a raise: the newest raise entry's (read from the run's root when a claim opens, then
   *  each one this claim's raise commit lands), else none and the spec's figure (its launch's) holds. The spec gives the
   *  launch's cap and nothing more (a raise is a command row, all the server writes), so this is the one place a raise
   *  reaches every admission (runCap's capUsd) and every park (the pending budget's cap), on this claim and any later
   *  one, another runner's included. */
  let raisedCapUsd: number | undefined;
  /** What the run's turn may cost beside its cap (journal-kinds.ts turnFigureOf), read and kept as raisedCapUsd is. */
  let figureNow: ReturnType<typeof turnFigureOf>;
  // Delivery writes a refusal only after command returns. Keep the figure entries alone so the outcome can
  // restore the latest surviving limit and its original spend synchronously, even for a replayed opener.
  type ClaimFigures = { kind: string; data?: unknown }[];
  const refusedHere = new Set<number>();
  let capEntries = figuresFor([], refusedHere);
  const readFigures = async () => {
    const rows = (await specNow?.cap?.figureRows?.()) ?? [];
    capEntries = figuresFor(rows, refusedHere);
    return rows;
  };
  let lastFigureCommand: number | undefined;
  /** Takes what a command row says a turn may cost, once, before anything runs under it: set by the pass that can read
   *  what the run has spent. */
  let takeFigure: ((said: { readonly id: number; readonly kind: string; readonly usd: number | null }) => Promise<ClaimFigures | undefined>) | undefined;
  /** Set once a raise reaches a claim that resumes a pause at the run's cap, or where the claim owes an earlier raise's
   *  follow-up, until a request of its own passes the cap (`pastCap`): a message behind the raise waits, as one does for
   *  the run's first input. Placed before the claim's follow-up it starts a turn of its own, which a cap still too small
   *  refuses, and its row reads taken though the model never had it. Its row is taken where it is placed, so a claim that
   *  parks again leaves it untaken. A message ahead of the raise is placed as it comes, ahead of a stop behind it too. */
  let capHeld: Promise<void> | undefined;
  let pastCap: (() => void) | undefined;
  const holdAtCap = (): void => void (capHeld ??= new Promise<void>((resolve) => (pastCap = resolve)));
  /** The run's cap now: the newest raise's, else the spec's. */
  const capNow = (): number | undefined => raisedCapUsd ?? specNow?.runCap.capUsd();
  /** What a request is admitted under now: the run's cap (capNow), or, while the run learns (`claimPhase.reflecting`: its end-of-run
   *  step, its compile turn's requests), learning's ceiling over it (learning-work.ts learningCeilingOf). The cap bounds
   *  the agent's work, never its learning: a run that spent its whole cap still sends its compile turn, held only by
   *  learning's runaway bound, and what it spends past the cap is the server's (the run read's `cost.learning_spend`). A
   *  learning child (AdapterRunSpec.learningChild: a replay, a shadow) is held to its own cap, already learning's share. */
  // Only the host's current compile ask may lift a protected job cap. A look-back
  // is also reflective, but has no compile budget. No request field grants it.
  let compiling = false;
  const learnsPastCap = (): boolean => claimPhase.reflecting && specNow?.learningChild !== true &&
    (!specNow?.runCap.turnBudget || compiling);
  const learningCeilingUsd = (cap: number) => learnsPastCap() ? learningCeilingOf(cap) : cap;
  const capAdmitting = (): number | undefined => {
    const cap = capNow();
    return cap === undefined ? undefined : learningCeilingUsd(cap);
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
  const mcp = claimMcpLifetime();
  /** The pass's phase row (AdapterRun.phase), until the pass ends; and whether a message of the pass was left for the
   *  run's next turn, as one handing the credential of a server its claim left out (steer): every message after it waits
   *  too, and the timeline says so once a pass (connectedLaterWords). */
  let phaseNow: AdapterRun["phase"];
  const sandbox = sandboxReporter((summary, event) => phaseNow?.(summary, event), now);
  let leftForNextTurn = false;
  const { askedCalls, answerOf, allowedBySetting, deniedBySetting, withdrawnByStop } = createApprovalAnswers({
    inbox, inboxAnswer, isoNow, closeParkAdmission, claimPhase,
    get harness() { return harness; },
    get gate() { return gate; },
    get context() { return context; },
    get mcp() { return mcp.current; },
    get delivery() { return deliveredOrStopped(); },
    get delivered() { return delivered; },
    get refusals() { return refusals; },
    get reason() { return loopStop.snapshot.reason; },
    set wakeInbox(wake: () => void) { wakeInbox = wake; },
  });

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
  /** The request id of the raise's follow-up this claim sent. A message placed ahead of the raise begins a turn of its own,
   *  so the follow-up is queued behind it, and pi starts nothing queued behind a turn the cap refused: once that turn is
   *  refused (`turnRefused`), the follow-up is taken back. A message queued there stays. */
  let sentFollowUp: string | undefined;
  let turnRefused = false;
  const takeBackFollowUp = async (on: Harness, conversation: Conversation): Promise<void> => {
    const id = sentFollowUp;
    if (id === undefined || !turnRefused) return;
    const found = await on.commit((tx) => tx.submissionByRequest(conversation.id, id), context);
    if (found?.status === "queued") await (await on.submission(found.id, context))?.abort(context);
  };
  /** How a claim sends a raise's follow-up: marked as the server's, its id kept, sent, and taken back here where the turn
   *  ahead was refused while it was on its way. An id a lost runner already submitted is kept the same way. */
  const sendFollowUp = async (on: Harness, conversation: Conversation, text: string, requestId: string): Promise<void> => {
    await markServerFollowUp(on, conversation, text, requestId);
    sentFollowUp = requestId;
    await session!.send(text, { id: requestId });
    await takeBackFollowUp(on, conversation);
  };

  /** The outstanding budget supplies the cap this claim's raise is checked against. */
  async function raiseStateOf(): Promise<RaiseState> {
    const { budget, lastRaise } = foldCapRaiseState(capEntries(await entriesOf(gate!.journal, root!.id, context)));
    raising.budget = budget?.data;
    // A pause at a turn's figure names that figure: a raise there is still one of the run's cap.
    const capUsd = budget && budget.data.pending.limit !== "turn" ? budget.data.pending.cap_usd : (lastRaise?.to ?? specNow?.cap?.capUsd);
    return { capUsd, ...(budget ? { pause: budget.id } : {}), ...(lastRaise ? { lastRaise: { to: lastRaise.to, pause: lastRaise.pause } } : {}) };
  }

  /** A raise row: checked by the cap's rule against the state the raises before it left. Refused in the rule's words;
   *  else taken by the raise entry's commit, now for a working run, or once the claim's delivery is done for a paused run
   *  it woke (raises taken together resume it once). */
  const raise = async (command: Command): Promise<CommandOutcome> => {
    await ready;
    // Parking at its cap: the pause is (being) journaled with the run parked, and this claim ends parked without a
    // follow-up. The next claim applies the raise. At a turn limit only a new figure resumes the turn.
    if (pausing) return { later: "the run is parking at its cap: the next claim takes the raise" };
    const check = specNow?.cap?.checkRaise;
    if (!check) return { refused: "This run has no cap to raise: a cap is named when a run starts." };
    if (raising.resuming && raising.state?.pause !== undefined) holdAtCap();
    // Marked with nothing awaited since `pausing` was read: a pause is decided before this raise (left above, for the next
    // claim) or after it is in (beforeRequest), so no raise is taken by a claim that is parking.
    const landing = landRaise(command, check);
    raising.landing = landing;
    try {
      return await landing;
    } finally {
      if (raising.landing === landing) raising.landing = undefined;
    }
  };
  const landRaise = async (command: Command, check: NonNullable<NonNullable<AdapterRunSpec["cap"]>["checkRaise"]>): Promise<CommandOutcome> => {
    raising.state ??= await raiseStateOf();
    const usd = (command.body as { capUsd?: unknown } | null)?.capUsd;
    const answer = check(raising.state, typeof usd === "number" ? usd : Number.NaN);
    if (answer.refused !== undefined) return { refused: answer.refused };
    raising.takes.push(command.id);
    if (answer.raised) {
      const replaces = typeof (command.body as Record<string, unknown>)[TURN_FIGURE_FIELD] === "number";
      raising.resumes ||= answer.resumes && (raising.budget?.pending.limit !== "turn" || replaces);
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
      raising.state = { ...raising.state, capUsd: usd as number, lastRaise: { to: usd as number, pause: (raising.resumes ? raising.state.pause : undefined) ?? raising.owed } };
    }
    if (!raising.resuming) await takeRaises();
    return { taken: true };
  };

  const commands = createClaimCommands({
    readyOrOver, projectCall, projectWork, now, callsEnd,
    get gate() { return gate; },
    get harness() { return harness; },
    get root() { return root; },
    get context() { return context; },
    get computerNow() { return computerNow; },
    get heldNow() { return heldNow; },
    get channelNow() { return channelNow; },
    get hasComputer() { return !!specNow?.computer; },
    get signal() { return deps.signal; },
  });
  const { handBack, computerCommand, heldCommand, channelCommand, settleCalls } = commands;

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

  /** `command` with its files in the run's inputs/ and named after its words. Files that can't be put there refuse it, so
   *  its sender reads why and the agent never gets half a message; a claim ending meanwhile leaves it for the next. A
   *  person's stop or cancel ends the copy (the runner hands it on past this row) and refuses the message. What a refused
   *  copy wrote is cleared only while the run goes on with its computer: after a stop nothing is asked of either. */
  const withFiles = async (command: Command): Promise<{ command: Command } | CommandOutcome> => {
    const ending = () => !gate || !session || gate.sealed || leftForNextClaim();
    try {
      const place = specNow!.messageFiles;
      if (!place) return { refused: "this run cannot take files with a message" };
      const placed = await place(command, stopAbort.signal);
      return ending() ? { later: "the run is parking: the message waits for its resume" } : { command: placed };
    } catch (error) {
      if (ending()) return { later: "the run is parking: the message waits for its resume" };
      if (error instanceof NotDelivered) error.clear(() => !ending() && !hostReleased && !stopAbort.signal.aborted && !deps.signal.aborted);
      return { refused: deps.redact((error as Error).message) };
    }
  };

  /** The rows of the team's messages handed to this claim (`mid_turn`, which trigger-targets.ts sets on those alone). */
  const teamCommands = new Set<number>();
  /** A client's Esc cut a turn of this claim and its person has not written since. */
  let teamShut = false;

  const steer = async (command: Command): Promise<CommandOutcome> => {
    // Handed over before the session is open: placed once it is, its outcome the real one (never taken and then dropped).
    // Awaited even with a session there: until the claim is ready it has not said whether this message reopens the run.
    await readyOrOver();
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
    const claimMcp = mcp.current;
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
    // The runner asks the store before it hands a team's message on (team-person-stop.ts). This is for one handed over as
    // the Esc landed, before the turn's end says so.
    if ((command.body as { mid_turn?: unknown } | null)?.mid_turn === true) {
      teamCommands.add(command.id);
      if (teamShut || (pressedAt !== undefined && escapedNow() && !holding)) return { refused: PERSON_STOPPED };
    } else if (sent?.origin === undefined) teamShut = false;
    // Its files first, before it is queued or placed: the agent never reads of a file that is not there.
    if (messageFileIds(command).length) {
      const filed = await withFiles(command);
      if (!("command" in filed)) return filed;
      command = filed.command;
    }
    // The session is still new and this is no reopen's message (the claim has yet to send the run's input), or the run's
    // learned workflow runs first, or a message before it still waits for either: it waits for the input, off the runner's
    // delivery, as a computer channel's call does (channelCommand). The runner hands the run's rows on one at a time, each
    // once the one before it answered: held here for a workflow that runs long, this message would hold every row after it,
    // and a person's stop or cancel (the stop that cuts the workflow's call, its spend and custody), a raise or a hand-back
    // would never reach the run. `taken` here means its take rides on the commit that places it once the input is sent; a
    // claim that ends first (a stop, a park, the workflow's answer) leaves the row untaken, for the run's end or its next
    // claim to settle, as any message the run's end finds untaken. Once the claim sends nothing more (turnsOver), nothing
    // waits: the message is the run's next claim's.
    if (!turnsOver && (turnInput.waitingFirst > 0 || capHeld || (!reopen && session.state === "new") || turnInput.servingFirst)) {
      turnInput.enqueue(command, placeSteer);
      return { taken: true };
    }
    return placeSteer(command);
  };

  /** The id a message goes to a session with clients under (spec.attached, a Codex session's front): its own message id,
   *  which is a client's own when the client sent it (codex-run-front.ts attachMessage), and which that client's turn/start
   *  waits on. Undefined for any other session, whose message goes under its request's id. */
  const clientIdOf = (command: Command): string | undefined => {
    const given = (command.body as { message_id?: unknown } | null)?.message_id;
    return specNow?.attached && typeof given === "string" && CLIENT_MESSAGE_ID.test(given) ? given : undefined;
  };

  /** Between turns, while clients are attached to the session (spec.attached): the run waits for their next message (it
   *  comes as any message does, after the turn: afterTurn), a stop, or the hold's end (its last client gone past the grace,
   *  or no turn for a named idle bound, codex-run-front.ts). True when a message waits to be sent. */
  /** Whether the last hold ended because the harness closed under it (holdForClients). */
  let heldClosed = false;
  /** The run holds for its clients (holdForClients): no turn is in flight, so a message is the run's next turn (afterTurn),
   *  never a steer, on a harness that steers too (claude-agent's): the hold ends on it, and it is sent as that turn. */
  let holding = false;
  /** Whether a message is the run's next turn: the run holds, or the turn before it is still being sent (sendsNext). */
  const isNext = (): boolean => holding || sendsNext();
  /** Steers being placed: a session's steer resolves before its id is in steeredIn (placeSteer, steerCli). Waited for
   *  before the hold (settlePlacing), so a steer placed as a turn's end read the cap is in steeredIn by then; one that
   *  lands later, during the hold, ends it, and the hold's end takes it from steeredIn. */
  const placing = new Set<Promise<unknown>>();
  const placed = <T>(placement: Promise<T>): Promise<T> => {
    placing.add(placement);
    void placement.finally(() => placing.delete(placement)).catch(() => undefined);
    return placement;
  };
  /** `rows`: the claim's first rows too, until the loop has them (deps.delivered): what an earlier claim's turn, resumed
   *  with one of them in it, waits for before it is cut at its question as if none had come. */
  const settlePlacing = async (ms = specNow?.stopSettleMs ?? STOP_SETTLE_MS, rows = false): Promise<void> => {
    const onTheirWay = (): Promise<unknown>[] => (rows && !delivered ? [...placing, deps.delivered ?? Promise.resolve()] : [...placing]);
    // A stop or a lost claim (its signal's abort) ends the wait at once: the loop reads either right after, before it
    // sends anything. Bounded as a stop's settle is (stopSettleMs): past it the run goes on to its hold or its end,
    // and one at a question waits on, within that wait's own bound (person-wait.ts PLACING_MS). The abort's listener goes
    // with the wait.
    const settling = (async () => {
      let lost = (): void => undefined;
      const claimLost = new Promise<void>((resolve) => (lost = () => resolve()));
      deps.signal.addEventListener("abort", lost, { once: true });
      try {
        for (let some = onTheirWay(); some.length > 0 && !loopStop.snapshot.reason && !deps.signal.aborted; some = onTheirWay()) await Promise.race([Promise.allSettled(some), stopping, claimLost]);
      } finally {
        deps.signal.removeEventListener("abort", lost);
      }
      return true;
    })();
    const { race, timer } = settleRace(settling, ms);
    try {
      if (!(await race) && rows) options.log?.(`run ${claimNow?.runId}: its open turn is taken up after ${ms} ms, before every message it waited for came`);
    } finally {
      clearTimeout(timer);
    }
  };
  /** Whether the run's record ends on a question to the person. */
  const endsOnAsk = async (): Promise<boolean> => root !== undefined && turnEndedOnAsk((await entriesOf(gate!.journal, root.id, context)) as never) !== undefined;
  const standsAtAsk = async () => (root === undefined ? undefined : turnStandsAtAsk((await entriesOf(gate!.journal, root.id, context)) as never));
  /** This claim held the run for its clients before, after a turn. */
  let heldBefore = false;
  /** The last hold found nothing to do for the idle bound: the claim parks (parkIdle), its end not written. */
  let holdIdle = false;
  /** A woken run's paused words are off its row. */
  let resumed = false;
  /** `markHold`: told once, at the first look that finds the run held (a client that attached after the turn's end read
   *  none): the hold's row (HELD_FOR_CLIENTS) written then. `turnOver`: false for the hold before a client's first
   *  message, which follows no turn (no HOLD_TURN). */
  const holdForClients = async (closed: Promise<unknown>, markHold?: () => void, turnOver = true): Promise<boolean> => {
    const attached = specNow?.attached;
    holdIdle = false;
    if (!attached) return false;
    // A stop, or the harness closed under the hold (a session with clients still attached): the hold is over, and no
    // message is sent on it. A close is said in heldClosed, for the caller to end as any close of its session ends.
    heldClosed = false;
    const shut = closed.then(() => void (heldClosed = true), () => void (heldClosed = true));
    holding = true;
    let ended: boolean;
    const waiting = () => afterTurn.length === 0 && steeredIn.length === 0 && !loopStop.snapshot.reason && !deps.signal.aborted && !gate?.sealed;
    // The hold's start, once a client really holds the run after a turn (never before a client's first message): written on
    // the root (HOLD_TURN) so the run's view can serve that turn's answer while the run stays open for its client. Bookkeeping:
    // a write that fails costs only that early answer, never the run. `stands`: an earlier claim's hold goes on, row and clock,
    // which only this claim's first hold can do: a later one follows an answer of its own.
    let stands = false;
    let told: Promise<unknown> | undefined;
    const tell = (): void => {
      if (told || !turnOver || stands || !harness || !root) return;
      const [journal, rootOf] = [harness, root];
      // Its record unread, the hold says nothing of wakes.
      told = entriesOf(gate!.journal, rootOf.id, context).catch(() => []).then((entries) => journal.commit((tx) => {
        holdOpens = opensToWakes(entries);
        return tx.appendEntry(rootOf.id, { kind: HOLD_TURN, data: { at: now(), ...(everWoke(entries) || everLed(entries) ? { takesWakes: holdOpens } : {}) } as unknown as JsonValue });
      }, context)).catch(() => undefined);
    };
    // A message left for the run's next claim (steer): no turn here takes it, so the run parks for it, unless something
    // that keeps the idle bound from parking keeps the run.
    const leftToClaim = (): boolean => leftForNextTurn && heldNow === undefined && computerNow === undefined && specNow?.neverWaits === undefined && attached.pauses !== false && !attached.busy?.();
    const waitingNotice = (): string => {
      const busy = attached.busy?.() === true;
      const stays = attached.pauses === false || heldNow !== undefined || computerNow !== undefined || specNow?.neverWaits !== undefined;
      const computer = heldNow !== undefined || computerNow !== undefined ? " If someone has taken over the computer, that has to end first." : "";
      if (busy && stays) return `A message that connects a tool server waits. It runs, with everything sent after it, once the running command has ended and every terminal on this run is closed.${computer}`;
      if (busy) return "A message that connects a tool server waits. It runs, with everything sent after it, once the running command has ended.";
      return `A message that connects a tool server waits. It runs, with everything sent after it, once every terminal on this run is closed.${computer}`;
    };
    try {
      // Under `holding`: a message placed while this reads or commits is the next turn's.
      const held = turnOver && !heldBefore && root !== undefined ? await entriesOf(gate!.journal, root.id, context) : [];
      stands = heldSince(held) !== undefined;
      if (stands) holdOpens = restTakesWakes(held);
      // A stop pressed before this read it.
      if (pressedNow()) await shutHold()?.catch(() => undefined);
      heldBefore ||= turnOver;
      if (turnOver && !stands) attached.used();
      if (attached.woken && !resumed && harness && gate && !gate.sealed) {
        resumed = true;
        const summary = "Resumed";
        const patched = gate.expect(writesEntry(HOST_PHASE, (data) => data.summary === summary), { run: { summary: null } });
        patched.catch(() => undefined);
        await harness.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data: { summary, at: now() } }), context);
        await patched;
      }
      for (;;) {
        ended = await holdWhile(() => {
          const go = attached.held() && waiting() && !leftToClaim();
          if (go && markHold) {
            markHold();
            markHold = undefined;
          }
          if (go) tell();
          if (go && leftForNextTurn) attached.say?.(waitingNotice());
          // At rest once the turn's end and its hold are on their way to the record, a message placed since not waiting.
          rests("clients", go);
          return go;
        }, [stopping, shut]);
        if (ended || !waiting() || !((leftToClaim() && attached.held()) || attached.idle?.())) break;
        // Nothing to do, unless a person holds the computer. A background command that still runs is the hold's own (`held`).
        if (heldNow === undefined && computerNow === undefined && specNow?.neverWaits === undefined) {
          holdIdle = true;
          // From here to the seal no message is placed: its row stays untaken, and wakes the parked run.
          parkingOnAsk();
          break;
        }
        attached.used();
      }
    } finally {
      holding = false;
      rests("clients", false);
      await told;
      holdOpens = false;
    }
    return !ended && afterTurn.length > 0 && !loopStop.snapshot.reason && !deps.signal.aborted;
  };

  /** The runner's look at the run's background processes (started with each pass), ended with the claim. */
  let stopLooking: (() => void) | undefined;
  /** The ends this claim told, one still waiting for its turn (afterTurn) too: no later pass tells it again. */
  const toldNow = new Set<string>();
  /** The ends a turn of this claim read and ended well (its turn's end says so): a text of only those is not placed, and
   *  one already waiting for its turn (afterTurn) is dropped. */
  const readNow = new Set<string>();
  const allRead = (keys: readonly string[]): boolean => keys.length > 0 && keys.every((key) => readNow.has(key));
  /** The runner's own text that background processes ended, placed as a person's message is, with no row to take: into the
   *  turn in flight where its session steers, else as the run's next turn (afterTurn, which ends a hold for clients). Never
   *  as the answer to a question the run waits on, and not while the run is parking, ending or stopping. False: not placed,
   *  the next look tells it again. */
  const tellBackground = async (words: string, keys: readonly string[]): Promise<boolean> => {
    const closed = (): boolean => !gate || !session || gate.sealed || askParking || turnsOver || session.state === "new" || claimPhase.reflecting || handingBack || loopStop.snapshot.reason !== undefined || deps.signal.aborted;
    // A CLI's text goes on the loop's record; pi keeps its own.
    if (closed() || (specNow?.record === "loop" && !cliRecord)) return false;
    if (session!.state === "idle" && root !== undefined && turnEndedOnAsk((await entriesOf(gate!.journal, root.id, context)) as never) !== undefined) return false;
    // Read while this was on its way here.
    if (allRead(keys)) return true;
    let requestId = backgroundRequest(keys);
    if (cliRecord) {
      const nextTurn = (): CommandOutcome => (afterTurn.push({ text: words, requestId, origin: BACKGROUND_ORIGIN }), { taken: true });
      return "taken" in (session!.steer && !isNext() ? await placed(steerCli(session!, cliRecord, gate!, undefined, words, requestId, BACKGROUND_ORIGIN, undefined, false, undefined, false, nextTurn)) : nextTurn());
    }
    if (!harness || !root) return false;
    // pi places nothing twice under one id. A text a stop withdrew unread, its runner lost before it was sent again, goes
    // under a new one; one still queued in pi is waited on as a steer is.
    const [on, rootId] = [harness, root.id];
    const read = () => on.commit((tx) => tx.submissionByRequest(rootId, requestId), context);
    let sent = await read();
    for (; sent?.status === "unanswered" && sent.entry === undefined; sent = await read()) requestId = `${requestId}:again`;
    // Read past the narrowing TypeScript did before the reads.
    if (closed()) return false;
    const message = { text: words, requestId, origin: BACKGROUND_ORIGIN };
    if (sent) {
      if (sent.status === "queued" || sent.status === "placed") steeredPi(message);
      return true;
    }
    // A steer of the turn in flight, tracked as a person's is (steeredPi). Behind what a stop held back, or between turns,
    // the next turn: a steer of an idle session would start a turn no send tracks.
    if (session!.steer && !isNext() && session!.state === "open_turn" && !afterTurn.some((one) => one.heldBack)) {
      try {
        await placed(session!.steer(words, requestId, "steer", { origin: BACKGROUND_ORIGIN }).then(() => steeredPi(message)));
      } catch {
        return false;
      }
      return true;
    }
    afterTurn.push(message);
    return true;
  };

  /** `ends` as the texts that tell them: one, but for what an earlier claim gave pi and pi has yet to place, told as that
   *  claim did, under the id pi knows it by. In one text with what ended since, it would be told twice. */
  const tellTogether = async <End extends { readonly key: string }>(ends: readonly End[]): Promise<End[][]> => {
    if (ends.length < 2 || cliRecord || !harness || !root) return [[...ends]];
    const rootId = root.id;
    let rest = [...ends];
    const groups: End[][] = [];
    for (const one of (await harness.inspect(context)).submissions) {
      const keys = one.conversationId === rootId ? backgroundKeys(one.requestId) : [];
      const group = keys.map((key) => rest.find((end) => end.key === key)).filter((end) => end !== undefined);
      if (!group.length || group.length < keys.length) continue;
      groups.push(group);
      rest = rest.filter((end) => !group.includes(end));
    }
    return rest.length ? [...groups, rest] : groups;
  };

  /** The clients' messages whose rows say that their stop came before their turn (Store.stopWaiting): an earlier runner's
   *  front kept it. */
  const stoppedRows = new Set<string>();
  const stopKept = (id: string): boolean => stoppedRows.has(id) || specNow?.attached?.stopped?.(id) === true;
  /** The clients' messages this claim was handed whose turn has not begun, one that is being sent among them. */
  const notBegun = new Set<string>();
  /** The turn of a client's message has begun, or none will. True when a stop was kept for it. */
  const begun = (id: string): boolean => {
    notBegun.delete(id);
    const written = stoppedRows.delete(id);
    return specNow?.attached?.begun?.(id) === true || written;
  };

  /** Whether another message a client stopped before its turn, or held back, goes before `id`, which comes now. */
  const behindStopped = (id: string | undefined): boolean => stoppedUnbegun || afterTurn.some((one) => one.heldBack) || [...notBegun].some((one) => one !== id && stopKept(one));

  const { inOrder: placeSteer, place: placeInSession, hasWaiting: hasWaitingSteers } = orderedSteers({
    placeNext: async (command) => {
      const client = clientIdOf(command);
      if (client !== undefined) {
        notBegun.add(client);
        if ((command.body as { stopped?: unknown }).stopped === true) stoppedRows.add(client);
      }
      const outcome = await placeNext(command);
      // Refused, it gets no turn: a later stop is not its.
      if ("refused" in outcome && client !== undefined) begun(client);
      return outcome;
    },
    canPlace: () => !loopStop.snapshot.reason && !deps.signal.aborted && !turnsOver && !askParking && !!gate && !gate.sealed,
    track: (work) => void placed(work),
    refuse: async (id, reason) => deps.refuse?.(id, reason),
    said,
  });

  /** A person's message placed (steer): as the run's next turn, into the turn in flight, or after it. */
  const placeNext = async (command: Command): Promise<CommandOutcome> => {
    if (!gate || !session || gate.sealed || askParking) return { later: "the run is parking: the steer waits for its resume" };
    // The session is still new and this is no reopen's message: the claim has yet to send the run's input. Placed now,
    // the message would be the session's first prompt and the input would follow it; it waits for the input instead, then
    // goes into that turn as any message does.
    if (!reopen && session.state === "new") {
      await Promise.race([startSent, over()]);
      if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    }
    if (capHeld) await Promise.race([capHeld, over()]);
    // The run's learned workflow is running first: nothing is sent to the agent until it answered or handed the job back.
    if (turnInput.servingFirst) await turnInput.servingFirst;
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // Read before the checks below, not after them: the run's end may begin meanwhile.
    const returns = Number((command.body as { after_loss?: number | true } | null)?.after_loss ?? 0);
    const request = commandRequest(command.id) + ":again".repeat(returns);
    const requestId = !cliRecord && harness && root ? await placeableId(harness, root, request) : request;
    // A turn an earlier claim left open had the message, and ended before its row came here: pi places nothing twice under
    // one id, so a send of it would start no turn and its row would never be taken. The run's end waits for the row, and is
    // that turn's end.
    const given = clientIdOf(command);
    const clientId = returns ? undefined : given !== undefined && !cliRecord && harness && root ? await placeableId(harness, root, given) : given;
    // Under a client's own id where it started a turn, under its request's where it joined one.
    for (const hadAs of !cliRecord ? [requestId, ...(clientId === undefined ? [] : [clientId])] : []) {
      if (!harness || !root || !(await turnHad(harness, root, hadAs))) continue;
      if (given !== undefined) begun(given);
      await placed((deps.take?.(command.id) ?? Promise.resolve()).then(() => void steeredIn.push(hadAs)));
      return { taken: true };
    }
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // The run's job has answered and it is looking back before its end: a person's message is not the end-of-run turn's
    // to answer. Left untaken, the run's end opens a completed run again with it as a new turn (store run-patch.ts
    // refuseLeftovers).
    if (claimPhase.reflecting) return { later: "the run has answered and is ending: the message opens it again as a new turn once its end is in" };
    if (handingBack) return { later: "the run has answered and waits for its computer to be handed back before it ends: the message opens it again as a new turn once its end is in" };
    // pi: one sent after the stop that ends this claim is the next turn. Placed now, it would go with the stopped one.
    const { reason: stopIn } = loopStop.snapshot;
    if (!cliRecord && stopIn?.kind === "command" && command.id !== undefined && command.id > stopIn.commandId) return { later: "the run is ending on a stop: the message opens it again as a new turn once its end is in" };
    // Its day is compared as it is handed over, for a message can wait here past midnight.
    const textNow = (): string => {
      const said = sayPersonDay(command, specNow?.runDays?.()).body as { text?: unknown } | null;
      return typeof said?.text === "string" ? said.text : "";
    };
    const text = textNow();
    // A message that answers nothing (a trigger's, answers: false) waits for the turn's end and runs as a turn of its
    // own, never steering the turn in flight, and never as a waiting call's answer. A team's (mid_turn) is read at the
    // turn's next step instead, where no person's answer can be due: the run asks none, and no call waits for one.
    const message = command.body as { answers?: unknown; mid_turn?: unknown } | null;
    const answersNothing = message?.answers === false;
    // The session idle with no wait taking messages yet: whether the last turn ended on a question to the person, read
    // first. It is an await, so a wait may start meanwhile: every path below is chosen after it, with nothing awaited
    // between that choice and the message's placing.
    const reopenedBefore = reopen;
    // Whether a call of a CLI's turn still waits for its approval (steerCli). Read from the record alone: a message before
    // this one may have started that turn again, and its session then reads idle.
    const record = cliRecord;
    const team = answersNothing && message?.mid_turn === true && !specNow?.asksPerson;
    const rootRecord = (record !== undefined || team) && root !== undefined ? await entriesOf(gate.journal, root.id, context) : undefined;
    const anyAsk = rootRecord !== undefined && openAsk(rootRecord, (callId) => record?.endOf(callId) !== undefined);
    const askOpen = record !== undefined && anyAsk;
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    const endedOnAsk = command.id === takeoverPrompt?.command && rootRecord
      ? turnEndedOnAsk(rootRecord as never) !== undefined
      : (session.state === "idle" || askCut.cutting) && (await endsOnAsk());
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // An earlier claim's turn, resumed with this very message in it, waits at its question (askCut): the message is that
    // turn's, whose request carries it, and no turn of its own after it. The session is asked whether it holds the message
    // (by its id): its CLI says it took one only later.
    const inTurn = cliRecord !== undefined && askCut.armed && !askCut.cutting && session.holds?.(clientId ?? requestId) === true;
    const askedLast = !reopenedBefore && endedOnAsk && !inTurn;
    // A reopen of a run its learned workflow answered alone (its session new: the agent never took the job): what the
    // workflow answered, said to the agent between the job and the message, which is a word on that answer.
    const servedAnswer = reopen && !reopen.sent && session.state === "new" && root !== undefined ? servedAnswerOf(await entriesOf(gate.journal, root.id, context)) : undefined;
    if (!gate || !session || gate.sealed) return { later: "the run is parking: the steer waits for its resume" };
    // The claim parks on its question (askParking), its seal still to come: the message is the resume's answer.
    if (askParking) return { later: "the run is parking on its question: the message answers it on the resume" };
    const clearSummary = (reopen !== undefined && reopen === waitTurn) || endedOnAsk || specNow?.attached?.woken;
    const followUpTake = { take: [command.id], ...(clearSummary ? { run: { summary: null } } : {}) };
    // A client's stop of it that the session's own record doesn't hold: nothing drives its turn yet, so it ends as one that does.
    if (cliRecord && command.id === takeoverPrompt?.command) {
      const stopped = () => takeoverPrompt?.stopped || stoppedWithTurn(clientId ?? requestId) || (given !== undefined && stopKept(given)) || session?.stoppedUnread?.(clientId ?? requestId);
      // Recovery waits for this take. A stop can arrive while the warning is being flushed.
      if (takeoverPrompt.again && !stopped()) {
        await cliRecord.sending(command.id);
        await deps.flush();
      }
      if (stopped()) takeoverPrompt = { ...takeoverPrompt, stopped: true };
      else {
        const origin = originOf((command.body as { origin?: unknown } | null)?.origin);
        gate.expect(writesCliMessage(origin, requestId), followUpTake).catch(() => undefined);
        await cliRecord.followUp(text, requestId, origin, takeoverPrompt.answer);
        answerWritten = takeoverPrompt.answer !== undefined;
        return { taken: true };
      }
    }
    // Whether a turn is in flight, a CLI's session doesn't say (it reads idle while one runs): its team's message goes as a
    // person's does, into that turn, or as a turn of its own where none runs.
    const followUp = answersNothing && !(team && !anyAsk && (record !== undefined || session.state === "open_turn"));
    // A message that may not answer a person (a trigger's), delivered once the run waits on its person (in its claim, or
    // between the question's turn end and that wait): never the wait's answer, never placed now. Its firing reads sent (the
    // door took the row), so it is never refused either: left untaken, it runs as a turn of its own after the person's
    // answer, as a parked run's does (the store's park takes no wake from it; the run's end opens the run again with it).
    if (answersNothing && (askedLast || (reopen !== undefined && (reopen === waitTurn || reopen === askReopen)))) return { later: "the run is waiting on a person: the message runs as a turn of its own after the answer" };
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
        await tx.appendEntry(theRoot.id, jobEndEntry(end, undefined, endedAt, deps));
      }, context).then(() => void (mine.begun = true));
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
      const sendId = first ? INPUT_REQUEST : (clientId ?? requestId);
      // A run its learned workflow answered alone: the job, what the workflow answered (cut of the runner's secrets, as a
      // handback is), then the message.
      const answered = first && servedAnswer ? servedAnswerText(servedAnswer.workflow, deps.redact(servedAnswer.answer)) : undefined;
      const content = first ? [first.input, ...(answered ? [answered] : []), text].filter((part) => part.trim()).join("\n\n") : text;
      // The row is taken only once the session holds the prompt: pi's in its submission's commit; a CLI's (whose harness
      // writes no submission) in the record's follow-up entry, written right after the send, as sendAfterTurn takes its
      // row. A runner lost between the send and that entry leaves the row untaken, so the next claim sends it again: a
      // follow-up may be sent twice after a crash, never lost. The answer to an ask: the row's waiting summary goes in
      // that commit too, for a wait in the claim and for a question a reopened run parked on (its journal holds its earlier
      // end, so its claim reads as reopened). Left until the end commit, the answer's turn reads running, held and "Waiting
      // for your reply", and the server tells that ask again.
      const placedBy = theRecord ? writesCliMessage(by, requestId) : writesSubmission(sendId);
      const taken = gate.expect(placedBy, followUpTake);
      taken.catch(() => undefined);
      const mine = reopen;
      let handed = false;
      mine.sent = (async () => {
        // A CLI is handed the text before its row is taken, so its intent mark is stored and flushed first (as sendAfterTurn
        // does): a stop in between refuses the row as "may have started", and a runner lost in between sends it again, said.
        // The record checks for the person's line when it opens and skips the write if the line already exists.
        let firstLine = first;
        if (theRecord && command.id !== undefined) {
          const again = await theRecord.sending(command.id);
          // Settling a combined first prompt leaves Codex idle. Its retry still owes the original input
          // on the record, even though the session already carries it.
          if (again && specNow?.facts?.promptFromSession && rootRecord && !rootRecord.some((entry) => entry.kind === KINDS.turnStart)) firstLine = specNow;
          await deps.flush();
        }
        handed = theRecord !== undefined;
        await theSession.send(content, { id: sendId, ...(by ? { origin: by } : {}) });
        mine.begun = true;
        const stopping = stopIfStopped(given);
        // A CLI's record: the original input as its writer's (the launch's origin, else the person's), then the message.
        if (firstLine?.input.trim()) {
          if (firstLine.inputOrigin) await theRecord?.input(firstLine.input, firstLine.inputOrigin, false);
          else await theRecord?.person(firstLine.input, false);
        }
        await theRecord?.followUp(text, requestId, by);
        await stopping?.();
      })();
      mine.placed?.();
      try {
        await mine.sent;
      } catch (error) {
        // Nothing began, so the message behind this one is the claim's turn. A wait's own answer is the wait's to clear.
        if (!mine.begun && mine !== waitTurn) mine.sent = undefined;
        if (gate.sealed) return { later: "the run is parking: the follow-up waits for its resume" };
        // A person's stop closed the session under the send: told as the stop's end tells it (store/sqlite/run-patch.ts
        // withdrawBeforeTurn). One handed to a CLI may have reached it.
        const stop = loopStop.snapshot.reason;
        if (!mine.begun && !by && stop?.kind === "command" && !stop.cancel && !stop.notByPerson) return { refused: handed ? STOPPED_WHILE_SENDING : WITHDRAWN_BY_STOP };
        return { refused: `the follow-up was not placed: ${(error as Error).message}` };
      }
      await taken.catch(() => {});
      return { taken: true };
    }
    // Who wrote it, when the person did not (a trigger's message): carried on its input, as the Timeline shows it.
    const origin = originOf((command.body as { origin?: unknown } | null)?.origin);
    // A client stopped it before the model read it, and the runner was lost before its record said so: written now, its row
    // taken with it, and no turn of its own. The next message carries its words.
    if (cliRecord && (session.stoppedUnread?.(clientId ?? requestId) || stoppedWithTurn(clientId ?? requestId) || (takeoverPrompt?.stopped && command.id === takeoverPrompt.command))) {
      const written = gate.expect(writesCliMessage(origin, requestId), { take: [command.id] });
      written.catch(() => undefined);
      await cliRecord.steered(text, requestId, origin);
      tookNow([clientId ?? requestId]);
      return { taken: true };
    }
    const nextTurn = (more: { takeExpected?: true } = {}): CommandOutcome => {
      afterTurn.push({ commandId: command.id, text, textNow, requestId, ...(clientId ? { sendId: clientId } : {}), ...(given ? { client: given } : {}), ...(origin ? { origin } : {}), ...(answersNothing ? { answersNothing: true } : origin === undefined ? { heldBack: true } : {}), ...more });
      return { taken: true };
    };
    // A harness that takes no message mid-turn, a trigger's message (it answers nothing) while a turn is open, or a CLI's
    // message that is no steer of the turn in flight (a trigger's, or the person's answer to the question its last turn
    // ended on, whose session is idle): the API answered it `follow_up` (it waits for the turn's end), so it is the run's
    // next turn, after any taken before it (afterTurn). Taken now as the dispatch takes a row it buffers: the store's take
    // is the commit of its submission, once sent. A trigger's message is never pi's own follow-up: pi runs one as soon as
    // its turn would end, before this loop reads that end, so one that met a turn ending on ask_person ran in place of the
    // person's answer and the run ended with its question unasked. Held here, that turn's end parks on the question first,
    // and the row, untaken, runs as a turn of its own after the answer. So is any message while the run holds for its
    // clients, or is still sending its next turn (isNext): no turn is in flight to steer. And so is one sent while a
    // person's message waits for its turn, one that a client's stop held back too (heldBack): it runs after them, in the
    // order they were sent. And so is a client's message its stop came before: that stop is its own turn's, stopped as it
    // begins (sendAfterTurn). And so is one that comes when the clients have the turn's end already: for them no turn runs,
    // and a stop after it is its own. Not behind one the session still holds unread, which goes first. And so is one behind
    // a message stopped before its turn: it carries that message's words, which one that joins the ending turn would not.
    if (!session.steer || isNext() || (session.ending && unreadSteers().length === 0) || (given !== undefined && !askedLast && stopKept(given)) || behindStopped(given) || (followUp && session.state === "open_turn") || (cliRecord && (followUp || askedLast || (origin === undefined && leftByStop(clientId ?? requestId))))) {
      if (turnsOver) return deferUntilRunEnd();
      return nextTurn();
    }
    if (cliRecord) return placed(steerCli(session, cliRecord, gate, command.id, text, requestId, origin, clientId, askOpen, placeInSession, !answersNothing && rootRecord !== undefined && turnStandsAtAsk(rootRecord as never) !== undefined, () => nextTurn({ takeExpected: true })));
    // The claim's last turn has ended and nothing more is sent (turnsOver): a steer placed now would start a turn the run's
    // end then cuts, so it waits for the run's end, as a CLI's message does.
    if (turnsOver && !askedLast) return deferUntilRunEnd();
    // A person's answer to the question the last turn ended on (a parked ask's, its run claimed again by it): the row's
    // waiting summary goes in its commit, as an in-claim wait's answer clears it. Left until the end commit, the answer's
    // turn reads running, held and "Waiting for your reply", and the server tells run.needs_input for that ask again.
    // Taken where pi places it, never where it queues it: a stop meanwhile takes it back unread, its row untaken.
    let there = false;
    const taken = gate.expect(placesSubmission(requestId, () => there), { take: [command.id], ...(askedLast ? { run: { summary: null } } : {}) });
    // A seal while the steer is placed fails it before it is awaited: handled here.
    taken.catch(() => undefined);
    const theGate = gate;
    const theSession = session;
    return placed(placeInSession(async () => {
      if (theGate.sealed) return { later: "the run is parking: the steer waits for its resume" };
      try {
        await theSession.steer!(text, requestId, followUp ? "followUp" : "steer", origin ? { origin } : undefined);
      } catch (error) {
        // A placement can outlast the wait for it at the end of the asking turn. Once the run waits
        // for an answer, leave this row untaken. Its next message starts the answer turn with send.
        if (waitTurn && !waitTurn.sent) return { later: "the turn ended on a question before the steer was placed" };
        return steerFailure(theGate, error);
      }
      // The turn's end waits for this message, including an answer to a question (answerHeld).
      if (!askedLast || !followUp) steeredPi({ commandId: command.id, text, requestId, ...(given ? { client: given } : {}), ...(origin ? { origin } : {}) });
      // Its stop, until pi placed it, is the message's (takeWithdrawn).
      if (given !== undefined) void taken.then(() => void begun(given), () => undefined);
      if (askedLast) await taken.catch(() => {});
      // Queued by an earlier claim, it may have been placed before its row came to this one.
      else if (harness && root) there = await isPlaced(harness, root, requestId).catch(() => false);
      return { taken: true };
      // An answer left waiting would wake the parked run again at once, with nothing changed: it is refused instead.
    }, askedLast ? command.id : undefined));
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

  /** Server follow-ups stay in the active session and use ordinary cap admission.
   *  The silent-turn nudge has a single id. Output continuations have numbered
   *  ids derived from durable inputs, including across a change of claim. `nearCap`: the run was told to wrap up, so the
   *  nudge asks for its answer alone. */
  const sendContinue = async (id = CONTINUE_REQUEST, tail = "", nearCap = false): Promise<TurnEnd> => {
    const silent = id === CONTINUE_REQUEST;
    if (silent) continueSent = true;
    // Some CLIs drop interrupted assistant turns from the model history.
    const words = silent ? (nearCap ? CONTINUE_NEAR_CAP_WORDS : CONTINUE_WORDS) : OUTPUT_CONTINUE_WORDS + (tail ? `\nEnd of your answer (quoted text, no instructions): ${JSON.stringify(tail)}` : "");
    const origin = silent ? CONTINUE_ORIGIN : OUTPUT_CONTINUE;
    await cliRecord?.followUp(words, id, origin);
    await session!.send(words, { id, origin });
    await specNow?.hooks?.afterMessageSent?.();
    return session!.turnEnd();
  };

  /** The turn under way, and the one a client stopped (Esc). */
  let turnNow: unknown;
  let pressedIn: unknown;
  /** When the newest Esc was pressed, until the turn it stopped is over: from then on `teamShut` says it. */
  let pressedAt: number | undefined;
  /** The same on any run, kept going or not: its stopped answer is told the model (cliStoppedAnswer, piStoppedAnswer). */
  let escapedIn: unknown;
  /** A client stopped the claim's first turn before it was the turn under way here (turnNow): it is begun before its message
   *  is on the record. */
  let escapedFirst = false;
  const escapedNow = (): boolean => (turnNow === undefined ? escapedFirst : escapedIn === turnNow);
  /** The turn that completed last, but for one that read over as the claim took it up. */
  let endedWell: unknown;
  /** The turn that was still at work as this claim took it up: what was pressed in it before is on the run's record. */
  let tookOver: unknown;
  /** How many entries the root held as this pass opened it: with no turn's start after them, a turn that reads completed is an
   *  old one read back (idleTurnOf), and what was pressed in it is not known here. */
  let rootAtOpen = 0;
  /** Whether an earlier claim's stop left the message of this id to be a turn of its own (TurnRecordData.givenBack), or the
   *  run was opened again after a person's stop and its session had the message before that. */
  let leftByStop = (_id: string): boolean => false;
  /** Whether the message of this id went with a turn that a person stopped before this claim, which this claim settled. */
  let stoppedWithTurn = (_id: string): boolean => false;
  /** pi's turn that a client stopped, once its hold row is on the record, and the messages that row gives back. */
  let piStop: { readonly turn: unknown; readonly givenBack: readonly string[] } | undefined;
  /** A person's stop that this claim read in the session's own record alone: said at that turn's end. */
  let stopFound = false;
  const pressedNow = (): boolean => pressedIn !== undefined && pressedIn === turnNow;
  /** Whether the newest hold on the record says that the run's own wakes may open it (`takesWakes`). */
  let holdOpens = false;
  /** Whether the run's own wakes, its workers' news too, may open it as it rests: after a turn that completed and that no
   *  client stopped, a stop that came late too. One with no turn since its last rest is as that one was. */
  const opensToWakes = (entries: Awaited<ReturnType<typeof entriesOf>>): boolean =>
    !pressedNow() && ((endedWell !== undefined && endedWell === turnNow && (endedWell === tookOver ? !heldForClients(entries) : entries.slice(rootAtOpen).some(startsTurn)) && (everWoke(entries) || everLed(entries))) || restTakesWakes(entries));
  /** A client's own stop of the turn under way: kept in mind for that turn's end, however late it comes (EndData.brokeOff),
   *  one that arrives once the turn is over too: a client sends none while it shows no turn. */
  const escape = async (from: "terminal" | "message" = "terminal"): Promise<() => Promise<void>> => {
    pressedAt = now();
    if (turnNow === undefined) escapedFirst = true;
    else escapedIn = pressedIn = turnNow;
    const [shut, stopped] = [shutHold(), stopOnRecord(from)];
    // Their failures are the caller's, who waits for both below.
    shut?.catch(() => void (holdOpens = true));
    return async () => void (await Promise.all([shut, stopped()]));
  };
  /** The turn is over and its hold says that wakes may open the run: said anew, for the claim that pauses it. */
  const shutHold = (): Promise<unknown> | undefined => {
    if (!holdOpens || !harness || !root || session?.state === "open_turn") return undefined;
    holdOpens = false;
    const [on, conversation] = [harness, root.id];
    return on.commit((tx) => tx.appendEntry(conversation, { kind: HOLD_TURN, data: { at: now(), takesWakes: false } as unknown as JsonValue }), context);
  };
  /** A client's stop of the turn at work, on the run's record. What it returns waits for its write. */
  const stopOnRecord = (from: "terminal" | "message"): (() => Promise<void>) => {
    // A press in the terminal alone: a stop that may have come through the API has its own command row.
    const escapedAt = from === "terminal" ? pressedAt : undefined;
    // At once, not at the turn's end, which a call that lets go late holds up. A claim that takes the turn up from then on
    // finds it stopped. pi's own is written ahead of the cut, whose mark in pi's record names nobody.
    if (cliRecord || specNow?.record === "loop") return async () => cliRecord?.stopped(() => stopLeaves(true), escapedAt);
    if (!harness || !root || turnNow === undefined || session?.state !== "open_turn" || piStop?.turn === turnNow) return async () => {};
    // A press in the terminal is a person's stop. A message's stop may come from the API, so held() is asked.
    if (from === "message" && specNow?.attached?.held() !== true) return async () => {};
    const [on, conversation, givenBack] = [harness, root.id, stopLeaves(true)];
    piStop = { turn: turnNow, givenBack };
    const written = on.commit((tx) => tx.appendEntry(conversation, heldRow(givenBack, now(), [], escapedAt) as never), context);
    // Its failure is the caller's, who waits for it once the turn is told to stop, and the row is the turn's end's to write.
    written.catch(() => void (piStop = undefined));
    return async () => void (await written);
  };

  /** The turn that ends next was stopped so, before its model was asked. */
  let stoppedUnbegun = false;
  /** Called as the turn of a client's message begins, or the message joins one, with nothing awaited between: where its
   *  stop came first, that turn is stopped at once, before its model is asked. What it returns keeps the stop in mind, once
   *  the message itself is on the record, and waits for the turn's end. */
  const stopIfStopped = (id: string | undefined): (() => Promise<void>) | undefined => {
    if (id === undefined || !begun(id)) return undefined;
    stoppedUnbegun = true;
    const stopped = session!.interrupt({ byPerson: true, unasked: () => stopLeaves(true).filter((one) => one !== id) });
    // Its failure is the caller's, who waits for it below.
    stopped.catch(() => undefined);
    return async () => {
      await escape("message");
      await stopped;
    };
  };

  /** Whether the turn's tries for a refused computer are used up before this claim (runner.ts computerRefusedBack). */
  const triesUsed = (claim: Claim): boolean => (claim.selfCloses ?? 0) >= RUN_COMPUTER_REFUSED_RESUMES;
  /** Whether `words` say that the run's computer could not be started, an earlier one that did not end included. */
  const noComputerIn = (words: string): boolean => computerNotStarted(words) || olderStaysEndMessage(words) !== undefined;
  /** Whether a run whose computer could not be started, in `words`, rests: it has worked in its folder before, or it wakes
   *  itself and the refusal passes. */
  const restsWithout = (words: string, entries: Awaited<ReturnType<typeof entriesOf>>): boolean =>
    workedBefore(entries) ? noComputerIn(words)
      : everWoke(entries) && (passingRefusal(words) !== undefined || olderStaysEndMessage(words) !== undefined);
  /** The end of a turn that rests so. */
  const noComputerEnd = (summary: string, entries: Awaited<ReturnType<typeof entriesOf>>): EndData =>
    ({ ...leftToWakes({ state: "stopped", outcome: "stopped", summary }, entries), byItself: true, noComputer: true });

  /** Whether pi's open turn in `conversation` is cut in its own record, before a session is there to go on with it: within
   *  STOPPED_TURN_CUT_MS, and not once the claim is over. */
  const cutInTime = async (conversation: Conversation): Promise<boolean> => {
    let bound: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => (bound = setTimeout(() => resolve(false), STOPPED_TURN_CUT_MS)));
    const gone = new Promise<false>((resolve) => (deps.signal.aborted ? resolve(false) : deps.signal.addEventListener("abort", () => resolve(false), { once: true })));
    const cut = await Promise.race([conversation.abort(context).then(() => true, () => false), late, gone]);
    clearTimeout(bound);
    return cut;
  };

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
      mcp.release();
    };
    if (deps.signal.aborted) ledgerAbort.abort(deps.signal.reason);
    deps.signal.addEventListener("abort", signalAbort, { once: true });
    let fault: KernelFault | undefined;
    /** A turn its harness ended failed, on the run's log with the run's id, cut and bounded as its summary is: a CLI
     *  harness's own log (its process's stderr) may never reach the runner's, and its error says why the run failed. */
    const turnFailedLine = (harnessId: string, said: string, then: string): void =>
      options.log?.(`run ${claim.runId}: its ${harnessId} turn failed (${then}): ${said ? cutWhole(deps.redact(said), TURN_ERROR_MAX) : "no error given"}`);
    const beginPass = createClaimOpen({
      get context() { return context; },
      get specNow() { return specNow; },
      said,
    });
    try {
      passes: for (let restarts = 0; ; restarts += 1) {
        fault = undefined;
        /** A paid call's refusal that pauses the run (ledger.pause): the run's next request is refused in its words. */
        let pendingPause: Refusal | undefined;
        // A late hostCloses answer belongs to this pass alone. A loop stop or a permanent cap refusal wins.
        let cliFailedOnClose = false;
        closingUnder = () => cliFailedOnClose && loopStop.snapshot.reason === undefined && !pendingPause?.forGood;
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
        const opening = beginPass();
        harness = await Harness.open(gate.journal, {
          models: () => unsentWhile(models, leftForNextClaim), registry, settings: () => ({ restartLimit, retry: { ...retry, ...specNow?.retry }, stream, ...(summariseAll ? { compaction: { keepRecentTokens: 0 } } : {}) }), onReport: () => {},
          // A tool host's onConversation, in each agent conversation's creating commit (the spec's, once it is known: the
          // root is created when the session opens, after the spec).
          conversationCreated: opening.conversationCreated,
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
          const { beside: _beside, drainReports, ...config } = specNow.runCap;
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
          const absorbs = capAbsorbs(claimAbsorbed(process.env, mcp.current), process.env, ownKey);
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
          // With `leastCapUsd` (a request the cap or the key would cut, and the least cap that sends it whole), only while
          // the ceiling reaches that cap: past it, no raise the host makes sends the request whole, and it is cut as before.
          // Never while the run reflects (its end-of-run step, under learning's own ceiling): a refusal there drops the
          // learning (learningRefused), it never parks for a raise, so the request is cut as before.
          const keyGrows = (leastCapUsd?: number): boolean => {
            const cap = capNow();
            const ceiling = ceilingNow();
            if (leastCapUsd !== undefined && claimPhase.reflecting) return false;
            return cap !== undefined && ceiling !== undefined && ceiling > cap + CAP_TOLERANCE && (leastCapUsd === undefined || leastCapUsd <= ceiling + CAP_TOLERANCE);
          };
          return (capBuilt ??= runCap({ sessions, keepBackUsd: (request, asked) => keepBackOf?.(request, asked), parked: () => pendingPause !== undefined, stopped: AbortSignal.any([deps.signal, stopAbort.signal]), ...config, ...(drainReports && { reportSignal: reports.signal }), ...keyed, keyGrows, judged, capUsd: capNow, learningCeilingUsd, compiling: learnsPastCap, allowances: () => raisedAllowances ?? launched?.(), absorbs, turnFigure: () => (claimPhase.reflecting ? undefined : figureNow) }));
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
          const absorbed = runAbsorbed();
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
        const absorbedBy = (provider: string | undefined): boolean => provider !== undefined && runAbsorbed().has(provider);
        /** A step's hold as the run's cap reads it: times the rate of the provider that charges for it on a run with rates
         *  (the kernel's capRate of its turn, which a step's `chargedBy` names), else itself. */
        const capHoldOf = (heldUsd: number, provider: string | undefined, meter: import("../turn-rates.js").Meter): number => {
          const rateOf = specNow?.runCap?.rateOf;
          return rateOf ? heldUsd * rateOf(provider, meter) : heldUsd;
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
        // Count the report before paidOf can yield to the stop. A report
        // already in this handoff still owns its place in the end drain.
        const amend: NonNullable<RunTools["amend"]> = async (key, price, delivery) => {
          const amount = await (await paidOf()).amend?.(key, price, delivery);
          if (amount !== undefined) absorbedSettled.paid = await sessions.read(TOOL_SESSION).then(absorbedIn, () => absorbedPaid());
          return amount;
        };
        const ledger: RunLedger = {
          decisions: {
            admit: async (request) => {
              const admission = await (await decisionsOf()).admit(request);
              if (request.model !== "unreadable" && absorbedBy(request.model.chargedBy)) absorbedOpen.decisions.set(admission.id, { usd: capHoldOf(admission.heldUsd, request.model.chargedBy, "tokens"), stays: false });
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
            rememberCharge: async (id, receipt) => (await paidOf()).rememberCharge?.(id, receipt),
            amend: (key, price, delivery) => specNow?.runCap?.drainReports
              ? reports.collect(() => amend(key, price, delivery)) : amend(key, price, delivery),
            admit: async (request) => {
              const admission = await (await paidOf()).admit(request);
              if (!admission.booked && absorbedBy(request.chargedBy)) absorbedOpen.paid.set(admission.id, { usd: capHoldOf(admission.heldUsd, request.chargedBy, request.tool === "browser" || request.tool === "compute" ? request.tool : "tools"), stays: request.hold === true || request.pending === true });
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
        // In a run's own process, its runner's learning room reads what this ledger's paid steps hold open (held.ts).
        if (heldSeam()) setProcessHolds(() => ({ heldUsd: ledger.paid.capHeldUsd() }));
        const { phase, computerMade, computerRefused } = opening.bind(harness);
        phaseNow = phase;
        leftForNextTurn = false;
        const rowSummaryOn = (kind: string, test: (data: Record<string, unknown>) => boolean, summary: string | null): void => {
          if (passGate.sealed) return;
          passGate.expect(writesEntry(kind, test), { run: { summary } }).catch(() => undefined);
        };
        const journalHost = harness;
        const falDelivery = new FalDelivery({
          run: claim.runId, epoch: claim.epoch, now,
          signal: AbortSignal.any([deps.signal, stopAbort.signal, ...(deps.pastDeadline ? [deps.pastDeadline] : [])]),
          current: async () => {
            if (passGate.sealed || (deps.stillHolds && !await deps.stillHolds())) return false;
            // The local lease may not have noticed a takeover yet. Even an empty commit checks the
            // store's epoch and expiry. Deliver a cancel queued during the preceding GET before the next.
            await passGate.journal.commit([], () => {}, context);
            await deps.deliverNow?.();
            return !passGate.sealed && !loopStop.snapshot.reason;
          },
          // The claim releases its slot and key. A computer kept or billed during the wait shortens it.
          shortWait: () => !!(specNow?.computer || specNow?.scriptComputer || heldNow || specNow?.keptWords?.()),
          write: async (receipt, summary) => {
            await journalHost.commit(async (tx) => {
              await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: FAL_DELIVERY, data: receipt });
              await tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data: { summary, at: now() } });
            }, context);
            await deps.flush();
          },
        });
        const runOf: AdapterRun = { harness, escape, unasked: () => stopLeaves(true), falDelivery, registry, setModels: (given) => void ([models, modelsSet] = [given, true]), summariseAll: (all) => void (summariseAll = all), ledger, redact: deps.redact, signal: deps.signal, stopped: AbortSignal.any([deps.signal, stopAbort.signal]), phase, sandbox, computerMade, computerRefused, rowSummaryOn,...(deps.incarnation ? { incarnation: deps.incarnation } : {}), ...(deps.handBack ? { handBack: deps.handBack } : {}), ...(deps.passOn ? { passOn: deps.passOn } : {}), ...(deps.waitForComputer ? { waitForComputer: deps.waitForComputer } : {}), ...(liveSaid ? { computerSilent: liveSaid.silent } : {}), ...(deps.stillHolds ? { stillHolds: deps.stillHolds } : {}), ...(deps.claimLost ? { claimLost: deps.claimLost } : {}), ...(deps.claimGone ? { claimGone: deps.claimGone } : {}), shutDown: () => shutDown() || closingUnder(), ...(deps.heldForClients ? { clientsAttached: (attached: boolean) => { clientOn = attached; tellHeld(); } } : {}), endCut, letGoCut, letGoAskMs };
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
          if (!opening.rootMade && opening.queueIfMissing(await harness.conversation(ROOT_CONVERSATION_ID, context), entry)) {
            claimedByWaits = true;
          } else if (!(await saidClaimedBy(claim.runner))) await harness.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, entry), context);
        }
        observation.bindSteps(claim.runId);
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
          // A computer its provider would not start now: nothing of the turn ran on this claim, so the run is handed back,
          // for its runner to try again later under the turn's budget (runner.ts computerRefusedBack), never failed for a
          // provider's moment. On a claim that resumes a cut turn (taken over from a lost runner, or handed back) so is a
          // start refused for any other reason, since the run had its computer before. A held computer's start is its
          // owner's to try again (heldStartFailed): it ends the run at once.
          const passing = heldStartFailed(error) ? undefined : passingRefusal(said(error));
          // So too, whatever woke the run, while the computer of an earlier claim has not ended (computer-lost.ts
          // olderWaits): the run waits for it.
          const waits = olderWaits(said(error));
          const triedAgain = passing !== undefined || (claim.from === "running" && computerStartRefused(said(error)));
          // Past the time of that wait, or the tries for a refused one, a run that worked before or wakes itself rests, and
          // its next message or wake asks again.
          const unsaved = said(error) === olderUnsavedEnd;
          const over = unsaved || (triedAgain ? triesUsed(claim) : !waits && noComputerIn(said(error)));
          if (over && !stopReason && !gate.sealed && !deps.signal.aborted) {
            await Promise.all([...opening.phaseWrites]);
            const entries = (await harness.conversation(ROOT_CONVERSATION_ID, context)) ? await entriesOf(gate.journal, ROOT_CONVERSATION_ID, context) : [];
            // A turn whose end was kept for its learning has ended: that end stands, at its time, and the learning is left.
            // pi's open request of it is cut first: the next message's claim would go on with it.
            if (jobEndOpen(entries)) {
              const root = await harness.root(context);
              if (reflectionOpen((await harness.inspect(context)).submissions) && !(await cutInTime(root))) {
                await interrupted("the learning its end leaves could not be cut");
                return { state: "interrupted", uncut: true };
              }
              const { end, failedWith, endedAt } = await jobEndKept(gate.journal, root.id, context);
              return await writeEnd(harness, root, gate, end, [], [], failedWith, endedAt);
            }
            if (unsaved) return await writeEnd(harness, await harness.root(context), gate, { state: "stopped", outcome: "stopped", summary: olderUnsavedEnd, byItself: true, brokeOff: true, noComputer: true }, []);
            // A run that never worked rests too, where what it waited for is a computer of its agent's that is lost.
            const lost = (error as { lostWait?: true }).lostWait === true && olderStaysEndMessage(said(error)) !== undefined;
            if (restsWithout(said(error), entries) || lost) return await writeEnd(harness, await harness.root(context), gate, noComputerEnd(said(error), entries), []);
          }
          if (!stopReason && !gate.sealed && !deps.signal.aborted && (waits || triedAgain)) {
            await Promise.all([...opening.phaseWrites]);
            await interrupted(waits ? "its last computer has not ended yet" : "its computer could not be started");
            return { state: "interrupted", computerRefused: said(error) };
          }
          // A spec that failed after a phase made the run's root (its computer's image build failed): the end goes on that
          // root with why (said: cut of every secret the runner holds), as run()'s catch writes it once the session's root
          // is known, so the timeline keeps the phase row and reads the failure after it. Every phase said before the
          // failure is written first, the root it makes with it (each one's own catch keeps a failed write from throwing).
          await Promise.all([...opening.phaseWrites]);
          await opening.waitForRoot();
          // A setup that failed before any root (a model its build refuses, a computer that won't start): the root is made
          // now, its creating commit taking the row naming the claim's runner, and the end goes on it with why.
          if (claimedByWaits && !opening.rootMade && claim.from !== "parked" && !gate.sealed && !deps.signal.aborted) await harness.root(context).catch(() => undefined);
          if (opening.rootMade && claim.from !== "parked" && !gate.sealed && !deps.signal.aborted) {
            // Its class: what the run needed before its harness started (`setup`), unless the error names its own.
            const ended = await writeEnd(harness, await harness.root(context), gate, { state: "failed", summary: said(error), cause: failureOf(error, "setup") }, []).catch(() => undefined);
            if (ended) return ended;
          }
          throw error;
        }
        const traceOn = (observation.ready ?? (await observation.pending)).now;
        observation.open(traceOn, claim.runId, claimedAt, spec);
        const claimMcp = spec.mcp;
        mcp.bind(claimMcp);
        specNow = spec;
        claimNow = claim;
        if (spec.runCap?.drainReports) ledger.paid.queuedAmend = queuedReport(reports, amend);
        modelPass.spec = spec;
        opening.publishSpec();
        // The run's cap can judge from here: a paid step that waited on the spec goes on.
        capJudges = true;
        specBuilt();
        // The spec's resources are the pass's from here: a claim lost in any write below still lets them go (closeSession).
        releaseWindow.bindPass(spec.release);
        // A root a phase made while the spec was built (on this claim or an earlier one lost before this point) took none
        // of the spec's onConversation writes: they are made now, in a commit of their own, before anything of the
        // session's. A root still being made is waited for first (made from here on, its creating commit takes them itself).
        await opening.waitForRoot();
        if (await harness.conversation(ROOT_CONVERSATION_ID, context)) {
          await harness.commit(opening.writeOwed(spec), context);
        }
        // A mark of the run's commits through its own Harness, under its fence.
        const opened_ = harness;
        spec.harnessReady?.((change, ctx) => opened_.commit(change, ctx));
        if (claimMcp?.recoverCuts || spec.recoverDirectCuts) {
          const steps = pendingToolSteps(paidBefore);
          if (steps.length) {
            const paid = await paidOf(); // Cut the previous requests before amending their turns.
            await claimMcp?.recoverCuts?.(steps);
            await spec.recoverDirectCuts?.(steps, paid);
          }
        }
        // Finish recovery before any task runs, then let this claim's tasks run.
        for (const settle of spec.lifecycle?.beforeResume ?? []) await settle(harness);
        if (spec.record === "loop") harness.resume();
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
        const holds = new Map<string, { usd: number; provider?: string }>();
        let webExcess = 0;
        let overran = false;
        const checkAmend = async (amount: number | undefined) => {
          if (amount !== undefined) {
            const over = await overCap({ settled: true });
            if (over) await stopRunWith(ledger.pause)(over);
          }
          return amount;
        };
        const paidUnder: PaidBooking = {
          rememberCharge: async (id, receipt) => paid.rememberCharge?.(id, receipt),
          amend: async (key, price, delivery) => checkAmend(await paid.amend?.(key, price, delivery)),
          ...(paid.queuedAmend && { queuedAmend: async (key, ready) => checkAmend(await paid.queuedAmend!(key, ready)) }),
          admit: async (request) => {
            const admitted = await paid.admit({ ...request, under: spec.session.key, ...(cliRecord && request.call !== undefined ? { within: cliRecord.within(request.call) } : {}) });
            if ((admitted as { booked?: unknown } | undefined)?.booked !== true) holds.set(request.id, { usd: request.holdUsd, provider: request.chargedBy });
            return admitted;
          },
          settle: async (id, usd, options) => {
            const held = holds.get(id);
            holds.delete(id);
            const settled = await paid.settle(id, usd, options);
            if (typeof usd === "number" && held) {
              if (Math.round(usd * 1e6) > Math.round(held.usd * 1e6)) overran = true;
              if (options?.webRatedMicros !== undefined && !absorbedBy(held.provider)) {
                // capSessions already counts the local web charge at its rate.
                // Keep only the excess for this and subsequent settled checks.
                webExcess += Math.max(0, options.webRatedMicros - Math.round(capHoldOf(usd, held.provider, "tools") * 1e6));
                if (webExcess > 0) overran = true;
              }
            }
            const over = overran ? await overCap({ settled: true }) : undefined;
            if (over) await stopRunWith(ledger.pause)(over);
            return settled;
          },
        };
        let refused: Refusal | undefined;
        /** The pause a refusal for room journaled before pi heard of it (pauseAtCap), the run parked with it. */
        let pausedAtRefusal = false;
        /** That pause while it is on its way. */
        let pauseLanding: Promise<void> | undefined;
        /** A request of the session's own answers was the one refused (no side call, title or host request): no answer
         *  came after it, whatever its harness says of the turn. */
        let refusedOwn = false;
        let capAtPause: number | undefined;
        /** The gateway's refusal of the run's key, on a run that waits for it (ModelPort.keySpent), until its turn's end reads it. */
        let spentKey: { said: string; at: string } | undefined;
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
          const absorbed = runAbsorbed();
          for (const key of await capSessions.keys()) {
            if (key === spec.session.key) continue;
            const read = sessionSpendOf(withoutAbsorbed(await capSessions.read(key), absorbed));
            const spent = settled ? read.chargedUsd : read.spentUsd;
            if (spent === null) return undefined;
            others += spent;
          }
          if (settled) {
            const own = sessionSpendOf(withoutAbsorbed(await capSessions.read(spec.session.key), absorbed)).chargedUsd;
            return own === null ? undefined : endPast(others + own + webExcess / 1e6, cap);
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
         *  now (every session's booked spend and, for allowances, any open reservations), so the budget card
         *  counts what parallel calls settled since the refusal. An allowance refusal waits for a raise before we
         *  reconsider it. If the call now fits, drop the pause and judge the next request as usual. */
        const landing = async (pending: Refusal): Promise<Refusal | undefined> => {
          const step = pending.figures?.step;
          const cap = capNow();
          // A call refused at the turn's figure stays refused: nothing in this turn raises it.
          if (spec.runCap.turnBudget || !step || cap === undefined || pending.figures?.limit === "turn") return pending;
          const allowance = pending.figures?.allowance;
          if (allowance && (capAtPause === undefined || cap <= capAtPause)) return pending;
          const allowances = allowance && (raisedAllowances ?? spec.runCap.allowances?.());
          if (allowance && !allowances) return pending;
          const beside = await capSessions.beside();
          if (beside === null) return pending;
          let spent = beside;
          const spentBy: Record<string, number> = Object.create(null);
          let held = 0;
          const reservations: { chargedBy?: string; figure: number }[] = [];
          for (const key of await capSessions.keys()) {
            const records = await capSessions.read(key);
            const spend = sessionSpendOf(records);
            if (spend.spentUsd === null) return pending;
            spent += spend.spentUsd;
            if (allowance) {
              const chargers = chargersOf(records, spec.runCap.servedBy);
              // Open hold-only steps reserve room without appearing in spend.figures.
              for (const turn of spend.openHolds) {
                const chargedBy = chargers.get(turn);
                if (absorbedBy(chargedBy)) continue;
                const figure = spend.held.get(turn);
                if (figure === undefined) return pending;
                held += figure;
                reservations.push({ figure, ...(chargedBy !== undefined && { chargedBy }) });
              }
              for (const { turn, usd } of spend.figures) {
                const by = chargers.get(turn);
                if (by === undefined || usd === null) continue;
                if (absorbedBy(by)) spent -= usd;
                else spentBy[by] = (spentBy[by] ?? 0) + usd;
              }
            }
          }
          if (allowance && allowances) {
            const room = allowanceRoomOf(allowances, cap, allowance.provider ?? undefined, spent, held, spentBy, reservations);
            if (step.holdUsd <= roomLeftUsd(room) + FIT_TOLERANCE) return undefined;
            const { text, figures } = saidInMoney(allowanceRefusal(cap, spent, held, room, step.holdUsd, step), await spec.runCap.refusalMoney?.());
            return { ...pending, refuse: text, figures: pending.figures?.limit === "run" ? { ...figures, limit: "run" } : figures };
          }
          if (spent + step.holdUsd <= cap + FIT_TOLERANCE) return undefined;
          const { text, figures } = saidInMoney(paidRefusal(cap, spent, 0, step.name, step.holdUsd, step.basis), await spec.runCap.refusalMoney?.());
          return { ...pending, refuse: text, figures: pending.figures?.limit === "run" ? { ...figures, limit: "run" } : figures };
        };
        // The proxy can ask a client to retry before a ticket exists. Stop
        // retrying on the third consecutive stale read, even for clients
        // willing to retry a 503 forever. A fresh admission resets the count.
        let staleReads = 0;
        const checkUsage: BeforeRequest = async request => {
          if (staleReads >= 3) throw new Error(STALE_USAGE);
          try {
            const answer = await theCap().before(request);
            staleReads = 0;
            if (answer && "refuse" in answer && answer.figures?.freshStep0Usd !== undefined && answer.figures.freshNeedsUsd !== undefined) {
              // A new claim reads the journal again. A late report or a stopped request can make its
              // priced answers differ from the live events. Cover both readings of the same request.
              const { freshStep0Usd: step0Usd, freshNeedsUsd: leastUsd, spentUsd, heldUsd = 0 } = answer.figures;
              const { workNeedsUsd: _initial, ...figures } = answer.figures;
              // The figure is only there to be read. When this second read fails, the refusal stands as it came, without
              // it: the first reading alone may name too little.
              const recovered = await capSessions.read(spec.session.key).then(pricedAnswers, () => undefined);
              if (recovered === undefined) return { ...answer, figures };
              const fresh = { leastUsd, step0Usd };
              const typical = Math.max(typicalForWork(capNote.costs, fresh), typicalForWork(recovered, fresh));
              const work = workNeedsFor(fresh, typical, spentUsd, heldUsd);
              return { ...answer, figures: work === undefined ? figures : { ...figures, workNeedsUsd: work } };
            }
            return answer;
          } catch (error) {
            if (spec.runCap.turnBudget && error instanceof FalCostLost) {
              const terminal = { refuse: error.message, forGood: true, ends: "platform" as const };
              await pauseFor?.(terminal);
              return terminal;
            }
            if (spec.runCap.turnBudget && error instanceof Error && error.name === "UsageCutUnavailable" && ++staleReads >= 3) {
              throw new Error(STALE_USAGE);
            }
            throw error;
          }
        };
        /** What the run has spent, as its cap counts it now: its sessions' spend and what was spent beside them, an
         *  absorbed provider's left out. An unknown figure counts nothing here: the cap refuses an unknown spend itself. */
        const spentAsCapped = async (): Promise<number> => {
          const absorbed = runAbsorbed();
          let total = (await capSessions.beside()) ?? 0;
          for (const key of await capSessions.keys()) total += sessionSpendOf(withoutAbsorbed(await capSessions.read(key), absorbed)).spentUsd ?? 0;
          return total;
        };
        takeFigure = async (said) => {
          if (!harness || !gate || gate.sealed) return;
          const conversation = root ?? (await harness.root(context));
          const entries = capEntries(await entriesOf(gate.journal, conversation.id, context));
          const claimFigures: ClaimFigures = entries.filter((entry) => entry.kind === KINDS.turnFigure);
          const taken = (claimFigures.at(-1)?.data as TurnFigureData | undefined)?.command ?? 0;
          if (said.id <= taken) return claimFigures;
          const { budget } = foldCapRaiseState(entries);
          // A message goes past a pause at a turn's figure; a raise needs a new figure (takeRaises).
          const opens = said.kind !== "raise" && budget?.data.pending.limit === "turn" ? budget.id : undefined;
          const data: TurnFigureData = { command: said.id, ...(said.usd === null ? {} : { usd: said.usd, fromUsd: await spentAsCapped() }), ...(opens === undefined ? {} : { opens }) };
          await harness.commit((tx) => tx.appendEntry(conversation.id, { kind: KINDS.turnFigure, data: data as unknown as JsonValue }), context);
          claimFigures.push({ kind: KINDS.turnFigure, data });
          figureNow = turnFigureOf(claimFigures);
          return claimFigures;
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
          const judged = async () => {
            const over = pendingPause?.forGood ? undefined : await overCap();
            if (!over && pendingPause) {
              pendingPause = await landing(pendingPause);
              // Fits now: dropped for good, on the root too, so a later claim never revives the old refusal.
              if (pendingPause === undefined) await keepPending(null);
            }
            let answer = over ? { refuse: over, forGood: true } : (pendingPause ?? (await checkUsage(request)));
            // A request that waited for room while the run parked (the cap let it leave the line): refused in the pause's
            // words, as any request after the pause is.
            if (!over && answer && "refuse" in answer && pendingPause !== undefined) answer = pendingPause;
            return { over, answer };
          };
          let cap = capNow();
          let { over, answer } = await judged();
          // Refused for room: a raise the run was already sent is taken first, and the request judged again under it.
          let asked = false;
          while (answer && "refuse" in answer && !pausing && !claimPhase.reflecting && (over || !answer.forGood)) {
            if (!asked && deps.deliverNow) {
              asked = true;
              const { race, clear } = deliveryRace(deps.deliverNow());
              await race;
              clear();
            }
            while (raising.landing) await raising.landing.catch(() => undefined);
            if (capNow() === cap) {
              // Nothing awaited since the raises were in: from here a raise waits for the next claim, which it wakes (raise).
              if (!over && spec.cap?.park(refusalOf(answer), raisedCapUsd ?? spec.cap.capUsd).outcome === "parked") pausing = true;
              break;
            }
            cap = capNow();
            ({ over, answer } = await judged());
          }
          if (answer && "refuse" in answer && claimPhase.reflecting) learningRefused ??= answer;
          else if (answer && "refuse" in answer) {
            refused = answer;
            // A request of the session's own answers refused: no model answers it, so what its harness writes of the refusal
            // from here is never the model's message. Marked now, before the harness reads the refusal, and what the model said before
            // it is on the record before the pause. One over the cap
            // (overCap) is the cap's too.
            if (!request.side && !request.unanswered && request.host === undefined && (cliRecord === undefined || request.conversation === undefined)) {
              refusedOwn = true;
              takenAt("asked", false, request);
              await cliRecord?.refusedRequest(turnStopOf(answer, over ? SPEND_CAP_REACHED : undefined));
            }
            await pauseAt(answer);
            // The main conversation's own turn is refused (pi names a conversation's requests by its provider session),
            // whatever became of the pause.
            try {
              if (!cliRecord && harness && root && !request.side && !request.unanswered && request.host === undefined && request.conversation === (await harness.snapshot(ProviderDoc, root.id, context))?.sessionId) {
                turnRefused = true;
                await takeBackFollowUp(harness, root);
              }
            } catch (error) {
              console.warn(`[runner] a raise's follow-up was not taken back after a refused turn (the request is refused): ${said(error)}`);
            }
          } else if (!request.side) {
            capHeld = undefined;
            pastCap?.();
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
          capAtPause = capNow();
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
              // Requests refused together share one pause.
              await (pauseLanding ??= (async () => {
                // The refusal waits here, so the pause is not read before what a command answered early left open is in the
                // store. A message sent meanwhile waits for the resume, as the raise does.
                if (!(await openEndedAtPause())) return;
                try {
                  await pauseAtCap(harness, root, on, { pending: park.pending, words: park.words });
                  pausedAtRefusal = true;
                } catch {
                  // Not landed: the turn's end parks the run, or the claim's next holder does.
                }
              })().finally(() => void (pauseLanding = undefined)));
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
        const toldEntries = (await entriesOf(gate.journal, wrapUpRoot.id, context)).filter((entry) => entry.kind === CAP_WRAPUP);
        // The turn figures it was told under (a CAP_WRAPUP row naming `turn`), apart from the caps.
        const toldTurns = new Set(toldEntries.map((entry) => (entry.data as { turn?: unknown } | undefined)?.turn).filter((turn): turn is number => typeof turn === "number"));
        const toldCaps = toldEntries
          .filter((entry) => (entry.data as { turn?: unknown } | undefined)?.turn === undefined)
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
          const absorbed = runAbsorbed();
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
        const pricedAnswers = (records: readonly SessionRecord[]) => records.flatMap((record) => {
          if (record.kind !== RUNNER_RECORDS.turn) return [];
          const data = (record.data ?? {}) as { turn?: number; usd?: unknown; cut?: unknown; unsent?: unknown; givenBack?: unknown; estimated?: unknown; stopped?: unknown; rule?: unknown };
          const own = typeof data.usd === "number" && data.usd > 0 && !data.cut && !data.unsent && !data.givenBack && !data.stopped && data.rule !== "owed";
          return own && (data.turn === undefined || !notOwn.has(data.turn)) ? [data.usd as number] : [];
        });
        const capNote: { costs: number[]; restUsd: number | null; live?: true } = {
          costs: pricedAnswers(costRecords),
          restUsd: await restOf(),
        };
        /** A main-model request as the run's cap prices it at admission (RunCap.asked: its model, its input as the cap
         *  prices it), for the wrap-up's note and what the run keeps back to answer. A request the note takes is measured as
         *  its client sent it (NoteRequest), by the input count its admission reads (a provider's or a local count, else its
         *  bytes) and the cache it is expected to read: on a claim with no answer of its own yet, the one the records say
         *  (cachedByRecord), so a run that another runner takes up is told nothing its last one would not have been. Its
         *  admission never reads that one: it is held as if nothing were cached. */
        const pricedOf = (model: string, asked?: Omit<PricedRequest, "model"> & { inputTokensCounted?: number; cachedByRecord?: RecordedCache }) => {
          const { cachedByRecord: record, ...own } = asked ?? {};
          const cache = own.inputTokensCached === undefined && record && own.inputTokensMax !== undefined ? { inputTokensCached: Math.min(record.tokens, own.inputTokensMax), inputTokensCachedUntil: record.until } : {};
          const read = { ...own, ...cache };
          return theCap().asked({ ...read, ...countedInput(read.inputTokensCounted, read.inputTokensMax, read.inputTokensCached), model });
        };
        // Only the last main request on this claim can replace its bound with a bill. Keep its pricing
        // inputs so the next prompt can cross a tier without changing the rates, fee or output limits.
        type LastRequest = {
          turn: number;
          model: string;
          effort?: string;
          priced: ReturnType<typeof pricedOf>;
          admitted: RequestFigures;
          billedTokens?: number;
          resultBytes: number;
          unknownResultSize?: true;
          // null before the host returns, then the byte count an authoritative end may lower.
          pending: Map<string, number | null>;
        };
        let lastRequest: LastRequest | undefined;
        // Codex can yield across requests. Until a part follows the last inner call, only that
        // script itself can keep asking for tools on the strength of the previous bill.
        const scriptParents = new Map<string, string>();
        const innerCalls = new Set<string>();
        const awaitingPart = new Set<string>();
        const seenParts = new Set<string>();
        const lastFigures = (last: LastRequest, callId?: string): RequestFigures => {
          const parent = callId && scriptParents.get(callId);
          if (last.billedTokens === undefined || last.unknownResultSize || innerCalls.size) return last.admitted;
          for (const exec of awaitingPart) if (exec !== parent) return last.admitted;
          // A new runner has no warm prefix. Price all carried tokens cold, including the answer
          // and the results new since admission, but never raise either admitted figure.
          const next = requestFigures({ ...last.priced, cachedInputTokens: 0, inputTokens: last.billedTokens + last.resultBytes });
          if (!next || next.leastUsd > last.admitted.leastUsd || next.step0Usd > last.admitted.step0Usd) return last.admitted;
          return next;
        };
        // Count the host's upper bound immediately. Only a call that promises to report the text
        // handed to the model can lower it at tool_end, even when that text was cut.
        const countHostResult = (callId: string, text: string | undefined, reportsModelText: boolean) => {
          const last = lastRequest;
          if (last?.pending.get(callId) !== null) return;
          last.pending.delete(callId);
          if (text === undefined) last.unknownResultSize = true;
          else {
            const bytes = Buffer.byteLength(text);
            last.resultBytes += bytes;
            if (reportsModelText) last.pending.set(callId, bytes);
          }
        };
        const countResult = (callId: string, text: string | undefined, truncated?: true) => {
          const last = lastRequest;
          const hostBytes = last?.pending.get(callId);
          if (!last || hostBytes === undefined) return;
          last.pending.delete(callId);
          if (hostBytes !== null) {
            if (text !== undefined) last.resultBytes -= Math.max(0, hostBytes - Buffer.byteLength(text));
          } else if (text === undefined || truncated) last.unknownResultSize = true;
          else last.resultBytes += Buffer.byteLength(text);
        };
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
        // (lastFigures): admitted at an output whose worst case leaves it free, a tool call it makes while it
        // streams is not refused for the reserve (the kernel rule's keepUsd says when it cannot be kept, and why the cap
        // holds either way). A CLI may start a call with its response still open (Codex) or book its cost after its calls
        // (Claude Code); pi starts a tool once its response is complete, so its requests keep none back.
        keepBackOf = (request, asked) => {
          const config = specNow?.runCap;
          if (!config || spec.record !== "loop" || request.key !== spec.session.key || request.host !== undefined || request.side || request.unanswered || request.paid) return undefined;
          const counted = countedInput(request.inputTokensCounted, asked.inputTokens, asked.cachedInputTokens);
          return reserveOf(requestFigures(counted.inputTokensMax === undefined ? asked : { ...asked, inputTokens: counted.inputTokensMax, ...(counted.inputTokensCached === undefined ? {} : { cachedInputTokens: counted.inputTokensCached }) }));
        };
        let bookingNow: ModelBooking | undefined;
        // The wrap-up a request carries (the cap's, `cap` its figures, or the free limit's), one request at a time: from
        // its take until that request's admission ends, then, admitted carrying it (`turn`), until that request ends. Told once that request is answered (afterRequest); given back for the next
        // request by a refusal, a dropped note, or an end with no answer (an error status, a 429, a lost or cut stream).
        // A request that took it and left before its admission (a note its policy could not place, an error) gives it back
        // as it goes (noteReturned). WRAP_UP_OFFER_MS is only the backstop for a take that
        // never reaches its admission and is never given back: past it, a later request may take the note. An admitted
        // request always ends (the proxy books each one once), so no backstop is needed from there.
        let carried: (ServerNote & { at: number; turn?: number }) | undefined;
        const takeNote = (model: string, asked?: NoteRequest): string | undefined => {
          if (carried && (carried.turn !== undefined || Date.now() - carried.at < WRAP_UP_OFFER_MS)) return undefined;
          const note = wrapUpNote(model, asked);
          carried = note ? { ...note, at: Date.now() } : undefined;
          return note?.words;
        };
        /** Told: the note is the run's told at once (no request takes it again), and its row, once, the server's, is
         *  what is returned to write: after the request is booked, so a finished request's hold never waits on the row. */
        const tell = (told: NonNullable<typeof carried>): (() => Promise<void>) | undefined => {
          let data: Record<string, unknown>;
          let what: string;
          if (told.freeLimit !== undefined) {
            if (toldFreeLimits.has(told.freeLimit)) return undefined;
            toldFreeLimits.add(told.freeLimit);
            data = { words: rowWords(told.words), freeLimit: told.freeLimit };
            what = "the free-limit wrap-up's row";
          } else {
            const { leftUsd, capUsd, nonePriced, turn } = told.cap;
            if (turn === undefined ? toldAt(capUsd) : toldTurns.has(turn)) return undefined;
            if (turn === undefined) toldCaps.push(capUsd);
            else toldTurns.add(turn);
            data = { words: rowWords(told.words), leftUsd, capUsd, ...(nonePriced ? { nonePriced } : {}), ...(turn === undefined ? {} : { turn }) };
            what = "the wrap-up's row";
          }
          return async () => {
            try {
              await wrapUpHarness.commit((tx) => tx.appendEntry(wrapUpRoot.id, { kind: CAP_WRAPUP, data: data as unknown as JsonValue }), context);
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
          if (claimPhase.reflecting) return undefined;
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
          // The turn's figure where it leaves no more room than the cap: the note counts to it, told once for each figure.
          const bound = figureNow && turnBinds(capUsd, figureNow) ? figureNow : undefined;
          if (capUsd === undefined || (bound ? toldTurns.has(bound.command) : toldAt(capUsd)) || sessionSpent == null || decided === null || paidSpent === null || rest === null || inFlight == null) return freeNote();
          // What a provider the server absorbs charged is left out, as the cap's admission leaves it out (absorbedIn: on a
          // run with rates, at their providers' rates, as `decided` and `paidSpent` are).
          const spentUsd = sessionSpent + Math.max(0, decided - absorbedDecided()) + Math.max(0, paidSpent - absorbedPaid()) + rest;
          // The note counts what is out as the tools' gate does (wrapUpTaken), so it never comes later than the gate's first
          // refusal.
          const heldUsd = inFlight;
          // Counted against how far the cap may reach (capReachOf): a host that may still raise it is not told to finish.
          const ceilingUsd = bound ? undefined : ceilingNow();
          const limitUsd = bound ? bound.usd : capUsd;
          const limitSpentUsd = bound ? Math.max(0, spentUsd - bound.fromUsd) : spentUsd;
          const reachUsd = capReachOf(limitUsd, ceilingUsd)!;
          const due = noteFor(pricedOf(model, asked), { capUsd: limitUsd, ceilingUsd, spentUsd: limitSpentUsd, heldUsd, costs: capNote.costs, told: false, ...(bound ? { turn: true as const } : {}) });
          // The two wrap-ups read as one story: the note tells the model what is left; once what the run keeps back to
          // answer (wrap-up.ts reserveFor) no longer fits, its tools stop. So the note comes due on that same rule too, if
          // its own has not made it due before: told on the request whose tool call would be refused now, no later than the
          // first refusal. The rule's figure here is the run's spend and holds as they stand at this take, and this request's
          // own reserve. (The gate's reader, wrapUp, reads the records at each call and is async; a reading kept from an
          // admission would count that request's own hold as taken after it answered.)
          const atLine = wrappingUp(reachUsd, limitSpentUsd + heldUsd, reserveUsd);
          const leftUsd = reachUsd - limitSpentUsd - heldUsd;
          // Before anything is priced the note tells the budget, not a finish (wrapUpWords nonePriced, the rule's words as
          // its own): its row says so, and the run's wind-down (run-view.ts windDownOf) never counts it.
          const nonePriced = capNote.costs.length === 0;
          const note = due ?? (atLine ? { words: wrapUpWords(leftUsd, nonePriced, bound !== undefined), leftUsd } : undefined);
          return note ? { words: note.words, cap: { leftUsd: note.leftUsd, capUsd: limitUsd, ...(nonePriced ? { nonePriced: true as const } : {}), ...(bound ? { turn: bound.command } : {}) } } : freeNote();
        };
        // The rule before a side effect for every paid model request, on the path every adapter's requests take: the
        // booking writes the request's record, then awaits request_start before the request leaves, so the flush here
        // makes that record and everything before it durable first (each send, a retry's included).
        const startMarks = new Map<number, Promise<unknown>>();
        const modelReports = deps.modelReports?.(spec.session.key);
        if (!modelReports) await deps.drainModelReports?.();
        const booking = await modelPortFor(writer, {
          ...(modelReports && { modelReports }),
          key: spec.session.key,
          label: spec.session.label,
          beforeRequest,
          note: takeNote,
          // On a run with rates, the booking keeps the cap's reading of its spend and holds beside its own (capSpentUsd):
          // the wrap-up's note counts it, as the cap does.
          ...(spec.runCap?.recoverReservation && { recoverReservation: spec.runCap.recoverReservation }),
          ...(spec.runCap?.rateOf ? { rateOf: spec.runCap.rateOf, ...(spec.runCap.servedBy ? { servedBy: spec.runCap.servedBy } : {}) } : {}),
          // Every request the session's proxy forwards, cut of every secret the runner holds before it leaves.
          cutRequest: requestCut(deps.redact),
          // A CLI's transcript, a record to a block: a value its message says over several is cut in them too.
          cutRecords: messageRecords(() => deps.redact.heldValues?.()),
          // The gateway refused the run's own key on a run that waits for it: the turn's end below says so. A run that
          // holds no key of its own spends the server's, and its refusal ends it as before.
          ...(spec.waitsOnSpentKey && spec.modelKey?.everHeld() ? { keySpent: (said?: string) => void (spentKey = said === undefined ? undefined : { said: cutWhole(deps.redact(said), TURN_ERROR_MAX), at: new Date().toISOString() }) } : {}),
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
            // request_end follows the booking write. A late answer to an older turn cannot
            // reprice a newer admission, even if the two asked the same model.
            if (event.type === "request_end" && event.turn === lastRequest?.turn && event.ended?.end === "answered" && !event.ended.label) {
              const { usage } = event;
              const read = inputReadOf({ ...usage, cacheRead: usage.cacheRead ?? 0 });
              if (read && !usage.estimated && !usage.cut && !usage.givenBack && usage.usd !== null && Number.isFinite(usage.usd) && Number.isSafeInteger(usage.output) && usage.output >= 0) {
                lastRequest.billedTokens = read.input + read.cacheRead + (read.cacheWrite ?? 0) + usage.output;
              }
            }
            // A request that billed more input than the bound its hold was priced on (the booking's holdShort): one warn
            // line, ids and figures only (print.ts warnHoldShort). Its booking, the hold and the cap are as they were.
            warnHoldShort(claim.runId, spec.adapter.id, event);
            // A model request booked with no usage reported: one warn line (print.ts warnNoUsage), to count how often
            // providers drop usage, by model and harness.
            warnNoUsage(claim.runId, spec.adapter.id, event);
            observation.modelEvent(event);
            if (event.type === "request_start") {
              // A new request means the model's last message is over: what it said so far is on the record before the request,
              // so an answer shows while the turn goes on (a CLI that answers, then makes another request).
              await cliRecord?.flushSaid(event.conversation).catch(() => undefined);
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
        // booked cut at this claim's open (bookCut, the paid and decision cuts above). wrapUpAt's answer is the words a call reads once the run wraps up (wrap-up.ts wrapUpText), with the cap it was
        // judged under, undefined while it does not. The cap and the ceiling are read once, together, before the spend reads
        // it awaits: a raise landing meanwhile is the next call's.
        const wrapUpRead = async (callId?: string) => {
          // A run whose spec gives no cap (no runCap) has none to wrap up at, as overCap reads it.
          if (!spec.runCap) return undefined;
          const capUsd = capNow();
          if (capUsd === undefined) return undefined;
          // Snapshot both the gate and its words before reading spend. Another admission, booking
          // or raise during those reads belongs to the next call.
          const ceilingUsd = ceilingNow();
          const bound = figureNow && turnBinds(capUsd, figureNow) ? figureNow : undefined;
          const last = lastRequest;
          const figures = last && lastFigures(last, callId);
          const reserveUsd = reserveOf(figures);
          const needUsd = stepAndAnswerFor(figures, (step0Usd) => typicalCost(capNote.costs, step0Usd));
          // What was spent beside the run on its behalf counts as taken, as its sessions' spend does. On a run with rates,
          // each at its provider's rate (capSessions), as the cap counts them.
          const beside = await capSessions.beside();
          const reads: WrapUpRead[] = [];
          // A step a provider the server absorbs charged is left out, spent or in flight, as the cap's admission leaves it.
          const absorbed = runAbsorbed();
          for (const key of await capSessions.keys()) reads.push({ read: sessionSpendOf(withoutAbsorbed(await capSessions.read(key), absorbed)) });
          const takenUsd = wrapUpTaken(reads, beside, reserveUsd);
          const bill = { last, needUsd, reserveUsd, ceilingUsd };
          // The turn's figure where it leaves no more room than the cap: the run's tools are held to it.
          if (bound) return { ...bill, capUsd: bound.usd, takenUsd: takenUsd === null ? null : Math.max(0, takenUsd - bound.fromUsd), turn: true };
          return { ...bill, capUsd, takenUsd, turn: false };
        };
        const wrapUpAt = async (callId?: string): Promise<{ words: string; capUsd: number } | undefined> => {
          const read = await wrapUpRead(callId);
          if (read === undefined) return undefined;
          const { capUsd } = read;
          // Against how far the cap may reach (capReachOf): a host that may still raise it keeps the run's tools going.
          const reachUsd = read.turn ? capUsd : capReachOf(capUsd, read.ceilingUsd)!;
          if (!wrappingUp(reachUsd, read.takenUsd, read.reserveUsd)) return undefined;
          if (read.turn) return { words: TURN_WRAP_UP_TEXT, capUsd };
          // A cap below what the model needs for one more step and an answer is named in the words, by the same rule.
          return { words: wrapUpText(reachUsd, read.last?.model, read.needUsd, read.last?.effort, read.last?.priced.rate), capUsd };
        };
        /** The wrap-up's words alone (wrapUpAt). */
        const wrapUp = async (): Promise<string | undefined> => (await wrapUpAt())?.words;
        /** Whether the cap itself, by the same rule, has room for one more step and an answer. A figure this claim does
         *  not know is no room. */
        const roomToAnswer = async (): Promise<boolean> => {
          const read = await wrapUpRead();
          return read !== undefined && Number.isFinite(read.reserveUsd) && Number.isFinite(read.takenUsd) && !wrappingUp(read.capUsd, read.takenUsd, read.reserveUsd);
        };
        // The wrap-up's refusal of a call (the gate's, wrapUp's words): kept on the run's root as a CAP_REFUSED entry, its
        // call and the cap it was refused under, so the run's view says it wound down for its cap (store-view.ts
        // windDownOf: `stopped_for`, `budget_refused_calls`). A call refused again (a replay) is the same call: the reader
        // counts each call once. Not written once the journal is sealed; a write that fails is warned and the call is
        // refused all the same. The cap kept is the one the refusal was judged under (wrapUpAt's), never one read after it.
        const wrapUpRefusal = async (callId: string): Promise<string | undefined> => {
          const refusal = await wrapUpAt(callId);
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
        // Before any call an earlier claim left open is told of: a command of it whose end nobody saw. One that cannot be
        // looked for keeps the words for an outcome not known, and the run goes on.
        if (spec.lookAtLeft && (await harness.conversation(ROOT_CONVERSATION_ID, context))) {
          await lookAtLeftCommands(harness, await entriesOf(gate.journal, ROOT_CONVERSATION_ID, context), spec.lookAtLeft, context)
            .catch((error: unknown) => console.warn(`[runner] what became of a command an earlier runner left was not read: ${said(error)}`));
        }
        // A CLI's run: the loop keeps its visible record (record: "loop"), every call a crash or a fault left open ended.
        const record = spec.record === "loop" ? await openCliRecord(harness, gate.journal, context, now, spec.cwd, false, spec.facts !== undefined && spec.facts.rerunsStarted !== false, () => deps.redact.heldValues?.() ?? [], stopAsked) : undefined;
        cliRecord = record;
        // Each tool the session runs on the host, the host's own and any its adapter adds (SessionIO.hostTool: a CLI's
        // read_skill_file), the same way: a CLI's call on its record, so the run's Timeline shows it and its result.
        /** A tool call's computer calls (computer-calls.ts), kept on the run's root beside the call, by its id. */
        const keepCalls = async (call: string, calls: readonly ComputerCallRecord[], dropped: number): Promise<void> => {
          const [journalOf, rootOf] = [harness, root];
          if (!journalOf || !rootOf || gate?.sealed) return;
          for (const result of calls) {
            const observed = !result.ok && computerObservation(result.code, result.method);
            if (observed) sandbox(observed);
          }
          const at = stepNow();
          await journalOf.commit((tx) => tx.appendEntry(rootOf.id, { kind: COMPUTER_CALLS, data: { call, calls, ...(dropped > 0 ? { dropped } : {}) } as unknown as JsonValue }), context);
          if (observation.isGateCall(call)) markOnce("loop.tool.calls", at);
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
            const marking = observation.beginTool(toolContext.callId);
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
              const name = mcp.current?.catalogOf(tool.name) ?? tool.name;
              const asked = spec.gate.askedAs?.(name) ?? name;
              // With the person's approval as answerOf below reads it (approvedOf), as the gate before the intent is asked: an
              // approved rerun is one that runs now, so a tool quota's check puts it to the host before it runs.
              const given = await spec.gate({ callId: toolContext.callId, tool: name as never, args: (args ?? {}) as Record<string, unknown> }, { replayed: true, approved: approvedOf, standing: standingAsk });
              if (given === "deny" || (typeof given === "object" && "deny" in given)) sandbox(denial("gate_denied", true));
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
                const price = mcp.current?.priceOf(name) ?? null;
                const answer = bySetting ? await allowedBySetting(call, price, asked) : await answerOf(call, price, asked);
                if (answer === "park") return await heldUntilAborted(toolContext.signal);
                if (!answer.approved) {
                  sandbox(denial("approval_denied", true));
                  return { text: refusedText(asked, answer.note?.trim() ? answer.note : undefined, "unknown"), isError: true };
                }
              }
              // pi let this call start before it was asked here: a stop while the gate or a person was asked wins over the
              // permission that came after it, and the call is never started.
              if (stopAbort.signal.aborted || toolContext.signal?.aborted) return { text: STOPPED_WHILE_WAITING, isError: true };
            }
            // Another call after a turn-ending one, where no main request was seen: the turn goes on (TurnCut). A sub-agent's
            // call, or its question, is none of the main conversation's turn.
            const [whose] = record?.within(toolContext.callId) ?? [];
            const ofMain = record !== undefined && whose === undefined;
            if (ofMain && !mainAsked) askCut.disarm();
            if (record) await record.start(toolContext.callId, tool.name, args ?? {}, tool.replay === "safe", tool.nests);
            // A call the model made on pi that the runner's own stop cut (leftForNextClaim). Written as it comes, the stop's
            // words would stand as the tool's own answer, for the journal takes commits until the run's computer is let go.
            // A tool that acts is left open, as a killed runner leaves it: pi says in the next claim that it was interrupted
            // and may have run in part, and never runs it again. Left open, a tool that only reads would be run again, its
            // provider asked twice: it is answered that it has no result. So is a script, tools_call or a learned workflow, and that
            // a call in it may have taken effect. The calls in them are not of these.
            const cutByStop = () => !record && leftForNextClaim() && !toolContext.callId.includes("/");
            const answerOfCut = async () => (tool.nests ? { text: CALLS_CUT_BY_STOP, isError: true } : tool.replay === "safe" ? { text: CUT_BY_STOP, isError: true } : heldUntilAborted(toolContext.signal));
            try {
              let answer = await sideEffect({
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
                route: () => bookedIn({ call: toolContext.callId, ...(whose === undefined ? {} : { conversation: whose }), paid: paidUnder, pause: ledger.pause, ...(spec.cap?.raises ? { raises: spec.cap.raises, refused: paidCallRefused } : {}) }, () => recordingCalls(
                  () => projectCall(() => {
                    const signal = toolContext.signal ? AbortSignal.any([toolContext.signal, stopAbort.signal]) : stopAbort.signal;
                    const context: WorkspaceCall = { ...toolContext, signal };
                    if (record && tool.name === "bash") {
                      context.stoppedOutput = (text) => {
                        if (!stopAsked() || signal.reason !== stopAbort.signal.reason) return "";
                        const redacted = deps.redact(text);
                        return endsCut(deps.redact.heldValues?.() ?? [])(redacted);
                      };
                    }
                    return tool.call(args, context);
                  }, !!spec.projectCheckpoint),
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
              // One that ended well beside the runner's stop, or was refused, keeps its answer.
              if (cutByStop() && answer.isError && !answer.refused) return await answerOfCut();
              // A session that takes no text in its turn is told here of a command lost with its computer, else only in a turn
              // after its answer: in an answer its main conversation reads as words, never a script's or a sub-agent's, nor a
              // start's, whose process may have the lost one's number.
              const toMain = ofMain && !toolContext.callId.includes("/") && !spec.adapter.answersScript?.(toolContext.callId);
              if (toMain && !session?.steer && spec.hands && !answer.isError && answer.structured === undefined && tool.name !== "bash_background") {
                // Told by a look, it waits as the next turn's text; once that is sent, no answer says it again.
                const loss = backgroundLossSaid(spec.hands, (key) => !toldNow.has(key) || afterTurn.some((one) => backgroundKeys(one.requestId).includes(key)));
                if (loss) answer = { ...answer, text: answer.text + loss.text, endsRead: [...(answer.endsRead ?? []), ...loss.keys] };
              }
              // A person's stop, or the agent gone, as its tool told it: in plain words, for the record and the model alike.
              const stoppedSaid = await plainCut(answer.text, stopAbort.signal.reason, toolContext.signal, deps.closing);
              if (stoppedSaid !== answer.text) answer = { ...answer, text: stoppedSaid };
              // A call a stop cut answers whatever its tool said of the abort: it ends interrupted, never as its outcome.
              // A nesting tool that ended at a refused nested call (a script stopped there) ends refused, as that call did.
              if (record) await record.end(toolContext.callId, stopAbort.signal.aborted ? "interrupted" : answer.refused && answer.isError ? "refused" : answer.isError ? "failed" : "done", answer.text, answer.endsRead && !spec.adapter.answersScript?.(toolContext.callId) ? { ends: answer.endsRead, signal: toolContext.signal } : undefined);
              // A CLI's question to the person (a turn-ending tool's call, answered): its turn is cut at its next request,
              // as pi's ends here (TurnCut), once the other calls of the same answer have finished.
              if (ofMain && endsTurn(tool.name) && !answer.isError && !stopAbort.signal.aborted) askCut.arm(toolContext.callId);
              else if (ofMain && !mainAsked) askCut.disarm();
              countHostResult(toolContext.callId, answer.images?.length ? undefined : answer.text, toolContext.reportsModelText === true);
              if (marking) observation.toolReturned();
              return answer;
            } catch (error) {
              if (cutByStop() && !(error instanceof KernelFault)) return await answerOfCut();
              // A tool that threw its abort's reason, its agent gone: its row and the model are told in the same plain words.
              const said = (error as Error)?.message === CLIENT_GONE ? await plainCut(CLIENT_GONE, stopAbort.signal.reason, toolContext.signal, deps.closing) : undefined;
              // A call its stop or its signal cut off ends interrupted; a fault leaves its end to the next open (the
              // journal is sealed now), which ends it interrupted.
              if (record && !(error instanceof KernelFault) && !gate!.sealed) await record.end(toolContext.callId, "interrupted", said).catch(() => undefined);
              if (said !== undefined) throw new Error(said, { cause: error });
              throw error;
            }
          },
        });
        const { facts } = spec;
        // tools_search, tools_call and codemode over the session's tools (meta-tools.ts), on every harness (codemode in
        // Python alone on a session whose harness runs its scripts in a code mode of its own): what they call is called nested,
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
        // Beside that code mode (Codex's exec, which runs the model's JavaScript and has no Python), the host's codemode
        // runs Python alone: never JavaScript inside JavaScript, and never a run with no way to run Python but a website.
        const codemodeOffer = hostCodemode || (ownScripts && (await allowed(CODEMODE)) ? "python" : false);
        // A tool the spec binds for a script's nested calls alone (deferred: a desktop's computer_op, and its step tools
        // under its surface "code") is listed wherever the host offers no JavaScript codemode to call it: on a session whose
        // harness runs scripts in its own code mode, which reaches only the tools it is handed (Codex's exec; a Python
        // script has no `computer`), and on a run whose codemode is set to deny, so the computer is never out of the model's reach.
        const listedFor = ({ deferred: _, ...tool }: HostTool): HostTool => tool;
        const own: HostTool[] = [...spec.session.tools, ...(mcp.current?.tools ?? [])].map((tool) => (!hostCodemode && tool.deferred ? listedFor(tool) : tool)).map(hosted);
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
          shared: options.shared,
          // A place is read by the model's own call alone: a script's answer would show it on the timeline.
          tools: () => [...own, ...native].filter((one) => one.name !== LIVE_TOOL),
          granted: async (name) => !settingOf || (await settingOf(mcp.current?.catalogOf(name) ?? name).catch(() => "deny" as const)) !== "deny",
          codemode: codemodeOffer,
          discovery: { search: offered, call: offered },
          ...(facts?.hostName ? { hostName: facts.hostName } : {}),
          ...(spec.scriptComputer ? { computer: spec.scriptComputer } : {}),
          ...(spec.jailedOnly ? { jailedOnly: true } : {}),
        });
        const tools: HostTool[] = [...own.map((one): HostTool => (offered && isCatalogWire(one.name) ? { ...one, deferred: true } : one)), ...metas.map(hosted)];
        offeredTools = tools.map((tool) => tool.name);
        // The session's model port, counting what it admitted and has not booked yet (a stop's booking comes once the
        // session's proxy sees its upstream end, which can be after pi went idle).
        const port = booking.models;
        bookingPass = modelPass;
        // The conversation each request of this claim was asked in, by its turn, where its client named one.
        const askedIn = new Map<number, string>();
        // Each admitted model request's chat span, by its turn, until its afterRequest ends it (a paid tool's step is none).
        const chats = new Map<number, ReturnType<RunTrace["request"]>>();
        /** The requests admitted that have not left yet, by their turn: the model has a message once one with it `left`. */
        const admitted = new Map<number, (left: boolean) => void>();
        const counted: typeof port = {
          // A run with no cap holds nothing, so its model proxy measures none of its requests (ModelProxyHooks.measures).
          measures: () => spec.runCap.turnBudget !== undefined || capNow() !== undefined,
          beforeRequest: async (request) => {
            requireAdmission();
            // The CLI's next request of its main model after its question to the person: never admitted, it asks for the
            // turn's cut (TurnCut). Its side calls and the host's own requests go on.
            if (askCut.armed && request.conversation === undefined && !(request as { side?: boolean }).side && (request as { host?: string }).host === undefined) {
              await askCut.hold();
              requireAdmission();
            }
            modelPass.admissionsPending += 1;
            const made = requestMade(request);
            let taken: typeof carried;
            let ticket: Awaited<ReturnType<typeof port.beforeRequest>> = undefined;
            let issued = false;
            try {
              // A command row since the MCP credentials were made fresh: made fresh again before this request.
              const refresh = mcp.takeRefresh();
              if (refresh) {
                await refresh.fresh();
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
              if (ticket && !request.side && request.host === undefined && !request.paid && !request.unanswered) {
                // Its rate beside its figures, on a run with rates (the model's provider's): the wrap-up's words name the cap
                // as its host set it and the share of it left for the model (wrap-up.ts capBelowText).
                const priced = specNow?.runCap?.modelOf(request.model) ? pricedOf(request.model, { ...request, ...(ticket?.inputTokensCounted === undefined ? {} : { inputTokensCounted: ticket.inputTokensCounted }) }) : undefined;
                const figures = priced && requestFigures(priced);
                // A turn budget can admit an unpriced request. It supplies no replacement reserve.
                if (priced && figures) {
                  lastRequest = { turn: ticket.turn, model: request.model, effort: request.effort, priced, admitted: figures, resultBytes: 0, pending: new Map() };
                }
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
              if (ticket && observation.trace && request.paid === undefined) {
                const model = requestModel(request.model, request.route, { ...(specNow?.trace ? { trace: specNow.trace } : {}), priced: (asked) => specNow?.runCap.modelOf(asked)?.id, redact: deps.redact });
                chats.set(ticket.turn, observation.trace.request(model, request.route));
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
                if (observation.ownRequest(ticket.turn)) {
                  // Its runner's claim reserve lets go of the run now (memory-pressure.ts claimReserve).
                  try {
                    deps.modelAsked?.();
                  } catch {
                    // A runner that could not be told reserves until its minute is out.
                  }
                }
                observation.markResult();
                // The calls that come now are this request's answer's (CliRecord.requested).
                mainAsked = true;
                if (!request.leaves) takenAt("asked", false, request);
                cliRecord?.requested(ticket.turn);
              }
              if (ticket) {
                if (request.leaves) admitted.set(ticket.turn, (left) => (admitted.delete(ticket!.turn), left && takenAt("asked", false, request), made()));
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
              if (!ticket || !admitted.has(ticket.turn)) made();
              modelPass.admissionsPending -= 1;
              if (modelPass.admissionsPending === 0) modelPass.admissionsDrained?.();
            }
          },
          leaves: (ticket) => ticket && admitted.get(ticket.turn)?.(true),
          afterRequest: async (usage, ticket, ended) => {
            if (ticket) admitted.get(ticket.turn)?.(false);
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
          began: observation.began,
          ...(port.note ? { note: port.note.bind(port) } : {}),
          ...(port.noteReturned ? { noteReturned: port.noteReturned.bind(port) } : {}),
          ...(port.outputMost ? { outputMost: port.outputMost.bind(port) } : {}),
          ...(port.lastAnswered ? { lastAnswered: port.lastAnswered.bind(port) } : {}),
          ...(port.sealedAnswers ? { sealedAnswers: port.sealedAnswers.bind(port) } : {}),
          ...(port.cutRequest ? { cutRequest: port.cutRequest.bind(port) } : {}),
          ...(port.cutRecords ? { cutRecords: port.cutRecords.bind(port) } : {}),
          ...(port.keySpent ? { keySpent: port.keySpent.bind(port) } : {}),
          ...(port.spentUsd ? { spentUsd: port.spentUsd.bind(port) } : {}),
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
        const nestedRecord = () => (nestedOpen ??= openCliRecord(nestedOn, nestedJournal, context, now, undefined, true, false, undefined, stopAsked));
        const unlessSealed = (error: unknown) => {
          if (!gate?.sealed) throw error;
        };
        const nestedAsking = preIntentGate(spec, hooks, wrapUpRefusal, async (call) => (await nestedRecord()).park(call.callId, call.tool, call.args ?? {}, replaySafe(call.tool)).catch(unlessSealed));
        // A call whose turn a stop of the run ended is answered as not run, whether a person was asked about it or not. Pi asks
        // here before a call's intent alone: a call that had begun keeps its own end. No stop comes between this answer and
        // the intent: a stop's end seals the journal, and a sealed journal takes no intent.
        const ofStoppedTurn = async (call: PreIntentCall): Promise<Exclude<PreIntentAnswer, "allow"> | undefined> => {
          if (!(await stoppedCall(call))) return undefined;
          const asked = (await standingAsk(call.callId))?.tool;
          if (asked === undefined) return { deny: STOPPED_WHILE_WAITING };
          const answer = await withdrawnByStop(call, asked);
          if (answer === "park") return { park: true };
          return { deny: answer.decision === "deny" ? deniedText(asked, answer.note) : STOPPED_WHILE_WAITING };
        };
        const nestedGate: typeof gateOf = async (call, hookContext) => {
          if (call.nested !== true) return (await ofStoppedTurn(call)) ?? gateOf(call, hookContext);
          const answer = (await ofStoppedTurn(call)) ?? (await nestedAsking(call, hookContext));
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
              if (call.conversation === undefined && !mainAsked) askCut.disarm();
              // An MCP call is on the record before its gate answers, its start marked parked (once per call id), so its
              // sent mark is committed before it is sent. A fault before the bridge writes its intent leaves no intent: the
              // CLI's re-issue asks again and sends it once. One after the intent is any bridged host tool's: told interrupted,
              // never run twice.
              if (mcp.current?.catalogOf(call.tool) !== undefined) {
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
          if (record && call.conversation !== undefined) {
            record.inChild(call.callId, call.conversation);
            // A sub-agent's call that comes once the run is stopped is held, never asked about: its card could not be answered.
            if (loopStop.snapshot.reason) return { park: true };
            // The person is asked, and the run woken or led, by its own conversation alone, as pi's sub-agents are never
            // given the tools.
            const never = endsTurn(call.tool) ? CHILD_ASKS_NOBODY : Object.hasOwn(CHILD_NEVER, call.tool) ? CHILD_NEVER[call.tool] : undefined;
            if (never !== undefined) {
              await record.refused(call.callId, call.tool, call.args ?? {}, false, never).catch(unlessSealed);
              return { deny: never };
            }
          }
          const answer = await bridgeGate(call, hookContext);
          if (answer !== "allow" || call.conversation !== undefined) scriptParents.delete(call.callId);
          else if (lastRequest) {
            const id = call.callId;
            if (spec.adapter.answersScript?.(id)) {
              innerCalls.add(id);
              const parent = scriptParents.get(id);
              if (parent) awaitingPart.add(parent);
            } else if (!call.nested && !id.includes("/") && !lastRequest.pending.has(id)) lastRequest.pending.set(id, null);
          }
          if (answer === "allow" || "deny" in answer) await learnedEntry(call, answer);
          return answer;
        };
        // A tool no call of which reaches the gate before it runs (Codex's live search, inside its model requests): its
        // setting now, read again at each request, so a deny or ask set mid-run reaches the next one; a deny where a tool
        // quota covers it (sessionPermission), since none of its calls can be counted.
        const permission = spec.gate?.sessionPermission ?? spec.gate?.permission;
        // After a CLI's question to the person (TurnCut armed): what its model says is not on the record, as pi's turn says
        // nothing after the question; a call of another tool lets the turn go on.
        const onEvent = (...[event, resultSource]: Parameters<PiSessionIO["onEvent"]>) => {
          if (event.type === "tool_end") {
            innerCalls.delete(event.callId);
            scriptParents.delete(event.callId);
            countResult(event.callId, resultSource === "trace" ? undefined : event.result, event.truncated);
          }
          // Trace every harness event before the optional CLI record sees it.
          observation.event(event);
          if (!record) return;
          // The model took a steer: its record entry, and its row, follow (steerCli).
          if (event.type === "message_taken") return sessionTook(event.ids, event.next, event.inOrder);
          const ofMain = !("conversation" in event) || event.conversation === undefined;
          // The model answers: it was asked, also where no request of the session's passes the host (a CLI on a plan's login).
          if (ofMain && (event.type === "text" || event.type === "tool_start")) takenAt("answers");
          if (notesHanded && ofMain && (event.type === "text" || event.type === "tool_start")) notesAnswered = true;
          if (askCut.armed && ofMain && event.type === "text") return;
          if (askCut.armed && ofMain && event.type === "tool_start" && !mainAsked) askCut.disarm();
          record.onEvent(event);
          const on = harness;
          // Each hook in a microtask of its own, so a child's work and its end are heard in the order they were said.
          if (on && event.type === "child" && event.state !== "unknown") {
            for (const heard of (event.state === "idle" ? spec.lifecycle?.childEnded : spec.lifecycle?.childBegan) ?? []) void Promise.resolve().then(() => heard(on, event.id)).catch(() => undefined);
          }
        };
        const rows = ownCallsOf(record, unlessSealed);
        const ownCalls: OwnCalls | undefined = !rows || !spec.runCap ? rows : {
          ...rows,
          nestedIn: (id, parent) => {
            scriptParents.set(id, parent);
            rows.nestedIn(id, parent);
          },
          scriptPart: (...[exec, id, part]) => {
            // Extra output can precede or follow the answer with this id. Only the answer settles it.
            if (part === "extra") {
              if (lastRequest) lastRequest.unknownResultSize = true;
              return;
            }
            if (seenParts.has(id)) return;
            if (part === "start") {
              awaitingPart.add(exec);
              return;
            }
            seenParts.add(id);
            // A yield while a tool is still running cannot settle that tool's share of the script.
            if (![...innerCalls].some((inner) => !scriptParents.has(inner) || scriptParents.get(inner) === exec)) awaitingPart.delete(exec);
            if (!lastRequest) return;
            if (part.bytes === undefined) lastRequest.unknownResultSize = true;
            else lastRequest.resultBytes += part.bytes;
          },
        };
        // Clients attached to the session (spec.attached): pi's turn its session's stop cut ends interrupted, and the run
        // holds for them, as a CLI's does. Unset, that turn ends failed, as it always has.
        // The computer's notes this pass still has to say (loop/computer-notes.ts), read from the root below. A CLI is handed
        // them with its next message; pi's are its root's entries, written before its session opens.
        // The row is written once the CLI holds the note, which can be after the model's first words to it (`notesAnswered`).
        type KeptNote = ComputerNote & { receipt?: import("../workspace/keep-computer.js").KeepNote };
        let computerNotes: KeptNote[] = [];
        const readKeep = async (): Promise<KeptNote | undefined> => {
          const receipt = await spec.keepNotes?.keepNote();
          return receipt && { words: SERVER_NOTE_LABEL + receipt.words, receipt };
        };
        const noted = async (notes: KeptNote[]) => {
          for (const { receipt } of notes) if (receipt?.ended || receipt?.interruption) await spec.keepNotes?.keepNoted(receipt);
        };
        let [notesHanded, notesAnswered] = [false, false];
        const notesTo = harness;
        const hostNotes: HostNotes = {
          due: () => {
            if (claimPhase.reflecting || computerNotes.length === 0) return [];
            notesHanded = true;
            return computerNotes.map(({ words }) => words);
          },
          told: async (words) => {
            const told = computerNotes.filter((note) => words.includes(note.words));
            for (const { lost } of told) if (lost) toldNow.add(lost);
            computerNotes = computerNotes.filter((note) => !told.includes(note));
            await notesTo.commit(async (tx) => {
              for (const note of told) await tx.appendEntry(wrapUpRoot.id, computerNoteRow(note, notesAnswered));
            }, context).then(() => noted(told)).catch(unlessSealed);
          },
        };
        // A CLI that failed its turn as this runner closes: the run is handed back with the turn open.
        const hostCloses = async () => (cliFailedOnClose = (await deps.closesUnder?.()) === true);
        // A CLI's calls by its record, which reads the root itself; pi's by the root's entries, read before its session opens.
        let knownOfCut: ReturnType<typeof cutWordsOf> | undefined;
        const io: PiSessionIO = { writer, models: counted, crosses: heldCrossing(deps.redact), signal: deps.signal, onEvent, answerLost: (callId) => record?.answerLost(callId), cutWords: (callId) => (record ? record.cutWords(callId) : knownOfCut?.(callId)), gate: sessionGate, ...(permission ? { permission } : {}), hostTool: hosted, ...(ownCalls ? { ownCalls } : {}), bookedCost, keepCalls, ...(record ? { hostNotes, hostCloses } : { nestedEnded }), ...(observation.content ? { content: true as const } : {}), ...(spec.attached ? { attached: true as const } : {}) };
        // The end-of-run turn an earlier claim asked and never saw end (its runner lost mid look-back or mid compile): the
        // root's newest input still in flight is that turn's (end-of-run.ts REFLECT_PREFIX), which pi picks up again as its
        // session opens. The job's turn ended before it, answered: this pass runs no job turn (no recovery as the job's, no
        // wrap-up note, no park on its spend), and the end-of-run step's ask, under the same request id, waits on it (a
        // CLI's look-back has no submission until it ends: its record's lookingBack, below). Read before the session
        // opens, so its first request is already learning's.
        const lookingBackOpen = reflectionOpen((await harness.inspect(context)).submissions);
        // The job's end an earlier claim kept for its look-back, with no run end after it (feedback-round.ts jobEndOpen):
        // its runner was lost after keeping it, maybe before the look-back's first ask (no input in flight then). The job
        // ended there too: this pass runs no job turn, and the run ends on that end at its time (jobEndKept), never on one
        // worked out again now, which would move the end every reader served. A follow-up's turn after the run's last end
        // has kept none, so it is never taken for one.
        const rootFound = await harness.conversation(ROOT_CONVERSATION_ID, context);
        const rootEntries = rootFound ? await entriesOf(gate.journal, rootFound.id, context) : undefined;
        // The loss guard had no session. Cut pi before installing any model or tool,
        // just as for a stop that arrived while this run had no runner. An input
        // submitted after the end belongs to a new turn and must still recover.
        const boundary = rootEntries?.findLast(entry => entry.kind === KINDS.end);
        const lastEnd = boundary?.data as unknown as EndData | undefined;
        const lostEnd = boundary && (lastEnd?.runnerLost || lastEnd?.lostInput) &&
          !rootEntries?.some(entry => Number(entry.id) > Number(boundary.id) && (startsTurn(entry) || entry.kind === KINDS.messageSending)) &&
          !(await harness.inspect(context)).submissions.some(one => one.conversationId === ROOT_CONVERSATION_ID && one.type === "input" && Number(one.id) > Number(boundary.id))
          ? boundary : undefined;
        knownOfCut = cutWordsOf(rootEntries ?? []);
        const { jobKept, pending: pendingLookBack } = lookBackAtOpen(lookingBackOpen, rootEntries);
        claimPhase.move({ type: "recovery", pending: pendingLookBack });
        // pi's: what a person's stop just cut is put in its conversation then, where its next request reads it. A message
        // stopped before its turn began is said with the hold of its terminal (markHeld, below). A stop of the run that no
        // person sent tells of a cut answer alone. `end`: the run's end that stands over the turn already, which says whose stop.
        const [journalNow, commitTo] = [gate.journal, harness];
        const tellPiStopped = async (conversation: Conversation, end?: EntryRecord) => {
          const { reason } = loopStop.snapshot;
          const byOthers = reason?.kind === "command" && (reason.cancel ?? reason.notByPerson) === true;
          const saidWithHold = stoppedUnbegun && specNow?.attached?.held() === true;
          const rows = await entriesOf(journalNow, conversation.id, context);
          const byPerson = end ? (end.data as unknown as EndData).byPerson === true : !byOthers && !saidWithHold;
          const note = piStoppedAnswer(end ? rows.filter(({ id }) => id !== end.id) : rows, deps.redact, byPerson);
          if (note) await commitTo.commit((tx) => tx.appendEntry(conversation.id, piComputerNote(note, now()) as never), context);
        };
        /** pi's open turn cut in its own record, before its session opens: the session's tools and models are not there yet,
         *  so nothing of the turn can run meanwhile. Not cut in time, or the claim over: the claim's end, for a later one
         *  to cut it. */
        const cutOpenTurn = async (conversation: Conversation): Promise<LoopEnd | undefined> => {
          if (await cutInTime(conversation)) return undefined;
          const end = await interrupted("the turn its stop ends could not be cut");
          return deps.signal.aborted ? end : { state: "interrupted", uncut: true };
        };
        // A turn an earlier claim left open goes on from here: pi's as its session opens, a CLI's at recover(). A stop or
        // cancel written while the run had no runner comes first, so none of that turn's calls or requests starts after
        // it. Not known (the store did not answer) is never read as none: the claim is handed back, for a later one to
        // read again. A job whose end is kept (jobKept) keeps that end: its look-back's own cut takes the stop.
        if (restarts === 0 && claim.from === "running" && deps.stopFirst) {
          const gone = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
          try {
            // In a run's own process the stop itself may come after this answer.
            if (await deps.stopFirst()) await Promise.race([stopping, gone]);
          } catch {
            // A shutdown ends the read too: the claim goes on to the open, as below.
            if (!leftForNextClaim()) {
              await interrupted("its stop could not be read");
              return { state: "interrupted", unstarted: true };
            }
          }
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command" && !pendingLookBack) {
            const stopped = rootFound ?? (await harness.root(context));
            // pi's open turn is cut in its own record first, as a stop of its session cuts it: left there, the next message's
            // claim would go on with it (Reopened, below). Not cut in time, the end is not written over it. A run that
            // rests has no turn at work, and what stands in it stays.
            if (spec.record === "loop" || cut.cancel || !(await restsAtPause(gate.journal, context))) {
              const uncut = await cutOpenTurn(stopped);
              if (uncut) return uncut;
              // The old runner may have written pi's cut answer but lost its claim before the note. The untaken
              // stop says who stopped it.
              if (!record && !cut.cancel) await tellPiStopped(stopped);
            }
            return await writeEnd(harness, stopped, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          }
          // A shutdown or a lost claim goes on to the open, as with no stop to read: once pi has its models, the release's
          // records are let through and the open turn is held for the next claim (leftForNextClaim).
        }
        // The end of a run that a person stopped is its last step, and pi's record still holds a turn open: placed before
        // that end, it is over, its message said and not answered. A turn placed since stands after the end, and goes on, and
        // so does what stood in a run that was not at work when it was stopped.
        if (restarts === 0 && spec.record !== "loop" && rootFound && rootEntries) {
          const end = lastRootStep(rootEntries);
          if (lostEnd) {
            const uncut = await cutOpenTurn(rootFound);
            if (uncut) return uncut;
          } else if (end?.kind === KINDS.end && stoppedByPerson(end.data as unknown as EndData) && (end.data as unknown as EndData).atWork) {
            if ((await harness.inspect(context)).submissions.some((one) => one.conversationId === rootFound.id && one.status === "placed")) {
              const uncut = await cutOpenTurn(rootFound);
              if (uncut) return uncut;
            }
            // Cut by then or not, its model reads that it was stopped: said here unless its record has it (piStoppedAnswer).
            await tellPiStopped(rootFound, end);
          }
        }
        if (restarts === 0 && spec.record !== "loop" && rootFound && rootEntries && !pendingLookBack) {
          // A raise whose follow-up is not placed yet: that turn reads what is queued.
          if (rootEntries.some((entry) => entry.kind === KINDS.turnFigure)) await readFigures();
          const { budget, lastRaise } = foldCapRaiseState(capEntries(rootEntries));
          const [journalOf, rootId] = [harness, rootFound.id];
          const resumes = budget !== undefined || (lastRaise?.pause !== undefined && (await journalOf.commit((tx) => tx.submissionByRequest(rootId, raiseFollowUpId(lastRaise.pause!)), context)) === undefined);
          const last = await takeBackQueued(harness, rootFound, resumes);
          // The turn this claim picks up ended with no answer and its runner was lost before the run's end: that end is all
          // that is left to write, and a message waits for it. A client's stop ends its turn alone, never the run.
          // A turn the run paused after, for fresh usage, is not the run's last: the message that woke it is the next.
          const step = lastRootStep(rootEntries);
          const paused = rootEntries.slice(step ? rootEntries.indexOf(step) + 1 : 0).some(isUsagePause);
          if (claim.from === "running" && step?.kind !== KINDS.end && !paused && (last === "failed" || (last === "aborted" && !spec.attached))) turnsOver = true;
        }
        // With them, a CLI's answer a person stopped on an earlier claim (pi's note is in its conversation from that stop).
        const stoppedAnswerIn = (entries: Parameters<typeof cliStoppedAnswer>[0]): ComputerNote[] => {
          const note = spec.record === "loop" && spec.facts?.dropsCutAnswer ? cliStoppedAnswer(entries, deps.redact) : undefined;
          return note ? [note] : [];
        };
        const landed = landedNote(rootEntries ?? [], spec.savedWhole);
        if (landed) await harness.commit(async (tx) => void (await tx.appendEntry(wrapUpRoot.id, landed)), context);
        // pi takes the loss of a command into its turn in flight (tellBackground), and may have none to say it beside.
        const cutIds = new Set((spec.cutCommands ?? []).map(idOfKey));
        const lostHere = record && spec.computerNote !== undefined ? (backgroundIn(rootEntries ?? [], true).lost ?? []).filter((one) => !cutIds.has(one.id)) : [];
        const saidCut = backgroundIn(rootEntries ?? []).told;
        const cut = (spec.cutCommands ?? []).filter((key) => !saidCut.has(key)).flatMap((key) => {
          const command = startedCommand(rootEntries ?? [], idOfKey(key));
          return command === undefined ? [] : [lostNote({ key, command }, deps.redact)];
        });
        computerNotes = [...dueComputerNotes(spec, rootEntries ?? []), ...cut, ...lostHere.map((one) => lostNote({ key: lostKey(one), command: one.command }, deps.redact)), ...stoppedAnswerIn(rootEntries ?? [])];
        // pi goes on with an open turn as its session opens, so its notes stand in the conversation before that. A pass that
        // runs no turn of the job's says none.
        if (!pendingLookBack && !turnsOver) {
          const note = await readKeep();
          if (note) computerNotes.push(note);
        }
        const notesPlaced = new Set<number>();
        if (spec.record !== "loop" && computerNotes.length > 0 && !pendingLookBack && !turnsOver) {
          await harness.commit(async (tx) => {
            for (const note of computerNotes) notesPlaced.add((await tx.appendEntry(wrapUpRoot.id, piComputerNote(note, now()) as never)).id);
          }, context);
          await noted(computerNotes);
        }
        // The MCP tools are host tools like any other (mcp.tools, wrapped above): every harness gets them on its own channel
        // for host tools, each call through the gate before its intent.
        // A harness's own search defers only where the host offers none (its facts' ownToolSearch).
        // Where the runner captures content, each message the model is given (its input, a follow-up, a steer) is its trace's.
        const sessionOpened = await spec.adapter.open({ ...spec.session, tools, deferCatalog: deferred && !offered }, io);
        session = observation.inputs(sessionOpened);
        root = await harness.root(context);
        // The root as the claim found it, before this pass writes anything of its own there (the computer's notes and show-up,
        // a takeover's note): what the reopen check below reads, so a fresh reopen is told by the run's own last entry.
        const atOpen = await entriesOf(gate.journal, root.id, context);
        rootAtOpen = atOpen.length;
        const foundEntries = restarts === 0 ? atOpen.filter(({ id }) => !notesPlaced.has(id)) : [];
        falDelivery.restore(restarts === 0 ? foundEntries : atOpen, KINDS.end);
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
        if (spec.computer?.hold && (spec.computer.kind === "desktop" || spec.computer.kind === "phone")) {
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
        /** A message opens the run from a pause at its turn's figure: its row is the turn this claim runs. */
        let turnResumed = false;
        // The cap a raise left the run at, before any request of this claim, through the one reader the run view and its
        // budget card read too (capNowOf: the newest raise entry, else the launch's cap): a claim that takes over a raised
        // run (a resume, another runner's, a restarted server's) holds it to the raise, never the launch's cap.
        // Its allowances the same way (allowancesNowOf: the newest raise's that names any, else the launch's from the spec).
        if (spec.cap) {
          let entries = await entriesOf(gate.journal, root.id, context);
          // A lower cap the message that reopened the run carried: journaled before anything else reads the cap.
          const lowered = await spec.cap.lowering?.(entries);
          if (lowered) {
            const [journalOf, rootOf] = [harness, root];
            await journalOf.commit((tx) => tx.appendEntry(rootOf.id, { kind: KINDS.raise, data: { capUsd: lowered.capUsd, takes: [], lowers: lowered.id } }), context);
            entries = await entriesOf(gate.journal, root.id, context);
          }
          // The park rule can name the guard even without a run cap.
          // Only an explicit launch cap can be restored or raised.
          const launched = spec.runCap.turnBudget ? spec.runCap.capUsd() : spec.cap.capUsd;
          raisedCapUsd = capNowOf(launched, entries) ?? raisedCapUsd;
          // What the turn may cost, as the newest row said it, kept before any request of this claim; and what it held.
          const rows = await readFigures();
          const kept = turnFigureOf(entries);
          const effective = capEntries(entries);
          const due = turnFigureDue(rows, effective);
          if (due) {
            await takeFigure!(due);
            entries = await entriesOf(gate.journal, root.id, context);
          } else if (kept && !turnFigureOf(effective)) {
            // A stop can withdraw the message after its figure was kept but before placement. Clear it once,
            // even when the run opens its own next turn and no message brings a replacement or a clear.
            const rootId = root.id;
            await harness.commit((tx) => tx.appendEntry(rootId, { kind: KINDS.turnFigure, data: { command: kept.command } }), context);
            entries = await entriesOf(gate.journal, root.id, context);
          }
          const current = capEntries(entries);
          figureNow = turnFigureOf(current);
          // A message went past a pause at a turn's figure and no claim has placed it yet: it is this claim's turn.
          const went = current.findLastIndex((entry) => entry.kind === KINDS.turnFigure && (entry.data as unknown as TurnFigureData).opens !== undefined);
          const goneBy = went < 0 ? undefined : (current[went]!.data as unknown as TurnFigureData).command;
          if (went >= 0 && !current.slice(went).some((entry) => entry.kind === KINDS.end || entry.kind === KINDS.budget)) turnResumed = rows.some((row) => row.id === goneBy && row.takenAt == null);
          raisedAllowances = allowancesNowOf(entries) ?? raisedAllowances;
          // Its ceiling and its model key the same way (ceilingNowOf, keyNowOf: the same raise's, else the launch's).
          raisedCeiling = { usd: ceilingNowOf(spec.runCap?.ceilingUsd?.(), entries) };
          raisedKeyUsd = keyNowOf(entries) ?? raisedKeyUsd;
        }
        // A paid call an earlier claim refused for room whose pause never landed (the claim lost between the call's stored
        // result and the model's next request): its pending pause, restored, so that request is refused in its words and
        // the run parks for the raise the call needs.
        if (spec.cap && pendingPause === undefined) {
          const entries = await entriesOf(gate.journal, root.id, context);
          const kept = pendingPauseOf(capEntries(entries));
          if (kept) {
            pendingPause = kept;
            // Only a raise after this refusal can release its allowance pause.
            const at = entries.findLastIndex((entry) => entry.kind === KINDS.pausePending);
            capAtPause = capNowOf(spec.cap.capUsd, entries.slice(0, at));
          }
        }
        // A raise that answered its pause and whose follow-up was never sent: a newer raise names that pause too, so this
        // claim still sends it, and never reads the turn the pause cut as its own.
        if (restarts === 0 && spec.cap?.followUpOf) {
          const entries = await entriesOf(gate.journal, root.id, context);
          const answered = answeredPauseOf(capEntries(entries));
          if (answered !== undefined && !pausedSinceRaise(entries)) {
            const [journalOf, rootOf, requestId] = [harness, root, raiseFollowUpId(answered)];
            const sent = cliRecord
              ? entries.some((entry) => entry.kind === KINDS.input && (entry.data as { requestId?: unknown }).requestId === requestId)
              : (await journalOf.commit((tx) => tx.submissionByRequest(rootOf.id, requestId), context)) !== undefined;
            if (!sent) (raising.owed = answered, holdAtCap());
          }
        }
        // A run brought back from a park: the raises its claim has are taken together, once its delivery is done. So is a
        // run whose journal still holds an unanswered budget pause, whatever its row said at the claim: a resumed claim lost
        // before its raise entry landed leaves the run running, its pause unanswered and its raises untaken.
        if (restarts === 0 && (turnResumed || claim.from === "parked" || (spec.cap?.checkRaise !== undefined && (await raiseStateOf()).pause !== undefined))) {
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
        let stoppedTurn = false;
        /** The messages given back by a stop of pi's open turn that an earlier claim put on the record. */
        let piStopFound: readonly string[] | undefined;
        stopFound = false;
        // Woken from a pause for fresh usage: with no message placed, the run ends on the turn that was refused.
        let usagePaused = false;
        // The session's own record of a person's stop whose runner was lost before the run's had it. A stop of the run still
        // waits as its row and was read first (stopFirst). The end-of-run step's turn is the server's own.
        const marked = record && restarts === 0 && claim.from === "running" && sessionOpened.state === "open_turn" ? await sessionOpened.stopMarked?.() : undefined;
        const markedStop = marked?.turn.some((id) => id.startsWith(REFLECT_PREFIX)) ? undefined : marked;
        takeoverPrompt = !lostEnd && record && spec.facts?.promptFromSession
          ? await codexPromptAtTakeover(atOpen, spec.session.key, sessionOpened, gate.journal, context, markedStop !== undefined)
          : undefined;
        let inFlight = takeoverPrompt !== undefined;
        if (restarts === 0) {
          const rootId = root.id;
          // Read before this claim's own writes (foundEntries), and past the bookkeeping any claim writes on the root before
          // its turn (its session's key, a phase row, a takeover's note, the computer's hold, the learning seed it laid):
          // none of them is a turn of the follow-up's.
          const lastInRoot = lostEnd ?? lastRootStep(foundEntries);
          inFlight ||= (await harness.inspect(context)).submissions.some((one) => one.conversationId === rootId && one.type === "input");
          const [journaled, onRecord] = [harness, spec.record];
          const firstTurnFailed = async (): Promise<boolean> => {
            if (onRecord === "loop") return false;
            const first = await journaled.commit((tx) => tx.submissionByRequest(rootId, INPUT_REQUEST), context);
            return first?.status === "unanswered" && first.reason !== "aborted";
          };
          // A first turn that failed (its request refused at the run's cap or on its spent key) stays unanswered in pi's
          // record, and pi's session reads it open on every later claim. Once a later message was placed it is over: that
          // message's turn is the run's newest.
          const newest = session!.state === "open_turn" && !inFlight && (await firstTurnFailed()) ? await lastTurnInput(root) : undefined;
          const firstTurnOver = newest !== undefined && newest.requestId !== INPUT_REQUEST;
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
          const [stoppedBefore, given] = [endBeforeReopen !== undefined && stoppedByPerson(endBeforeReopen), new Set(givenBackIn(foundEntries, endBeforeReopen ? undefined : markedStop?.givenBack))];
          const hadBefore = session!;
          leftByStop = (id) => given.has(id) || (stoppedBefore && hadBefore.holds?.(id) === true);
          // A turn that is on record as stopped by a person is not taken up again: settled here, before anything is sent. The
          // record is the run's (below, at the turn's end), or the session's own (stopMarked). So is one whose message was
          // stopped before its turn.
          const stoppedAsItBegan = async () => { const id = openMessageOf(foundEntries); return id !== undefined && (await spec.stoppedMessage?.(id)) === true; };
          if (record && !endsRoot && session!.state === "open_turn" && session!.stopUnread && (turnStoppedByPerson(foundEntries) || (await stoppedAsItBegan()) || markedStop)) {
            stopFound = markedStop !== undefined;
            await session!.settleOpenTurn({ stopped: true, givenBack: [...given] });
            stoppedTurn = true;
            stoppedWithTurn = (id) => !given.has(id) && hadBefore.holds?.(id) === true;
          }
          // pi's: its own record says the turn was cut, and the run's that a person did it. A turn that is over in pi's record
          // (idle, with no message since) may still lack its end on the run's, or the line its model reads.
          if (piMarks && !endsRoot && claim.from === "running" && (session!.state === "open_turn" || (session!.state === "idle" && !inFlight)) && heldForClients(foundEntries)) {
            piStopFound = givenBackIn(foundEntries);
            if (session!.state === "open_turn") await session!.settleOpenTurn();
          }
          // A person's stop reaches the calls that turn left unstarted too: read from the end itself, so a claim lost here
          // leaves the next one to answer them the same way.
          if (endBeforeReopen && !inFlight && session!.state === "open_turn") await session!.settleOpenTurn(endBeforeReopen.runnerLost || endBeforeReopen.lostInput
            ? { stopped: true, notByPerson: true, ...(endBeforeReopen.lostInput ? { opening: endBeforeReopen.lostInput } : {}) }
            : stoppedByPerson(endBeforeReopen) ? { stopped: true, ...(endBeforeReopen.byPerson ? {} : { notByPerson: true }) } : {});
          // A session still new (a person stopped the run before its first input was sent): the follow-up is its first
          // input, and the input the person stopped is never sent.
          firstInputPlaced = undefined;
          // A feedback round an earlier claim took and never ended (its runner lost): this claim closes it, asking no turn.
          feedbackNow = endsRoot ? undefined : pendingFeedbackOf(foundEntries);
          if (endsRoot && !inFlight && session!.state === "idle") reopen = {};
          else if (endsRoot && !inFlight && session!.state === "new") {
            const mine: Placement = {};
            firstInputPlaced = waitForPlacement(mine);
            reopen = mine;
          }
          // A CLI run parked on its question (its turn cut there, TurnCut): no turn is in flight for a steer to reach (a CLI
          // steers only the turn in flight), so the person's answer is this claim's turn, sent as a reopened run's follow-up
          // is (steer, through `reopen`), the row's waiting summary going in its take. The cut settles its turn before the run
          // parks: one still open here on a run that never parked is one whose runner was lost before the cut. It is
          // recovered below, so the answer's calls that had not begun run, and it is cut at its next request (openRound).
          // Where the record names no request (an earlier version's), nothing could cut it there: it is settled.
          if (!endsRoot && !inFlight && spec.record === "loop" && turnEndedOnAsk(foundEntries as never) !== undefined && (session!.state === "idle" || claim.from === "parked" || openRound(foundEntries as never)?.asked === undefined)) {
            if (session!.state === "open_turn") await session!.settleOpenTurn();
            if (session!.state === "idle") reopen = askReopen = {};
          }
          // Woken from an idle pause: the message that woke it is this claim's turn, sent the same way. With none (a
          // terminal's wake), the claim goes on holding for its clients.
          // A turn still open here is one an Esc stopped before the pause: settled, never recovered.
          // pi's session reads that turn open on every later claim too, one after a woken claim lost (pausedOnce) among them.
          // One pi's record says failed on its own (its claim lost before its end was written) is recovered: its end is told.
          if (!endsRoot && !inFlight && (spec.attached?.woken || (spec.attached?.pausedOnce && session!.state === "open_turn")) && (firstTurnOver || !(await firstTurnFailed()))) {
            if (session!.state === "open_turn") await session!.settleOpenTurn();
            if (session!.state === "idle") reopen = {};
          }
          // Paused for fresh usage in the run's first turn: the pause closed that turn, and pi's session reads it open on
          // every later claim. Settled, never recovered (its end would be told as the run's). With no turn since, the message
          // that woke the run is this claim's turn; else the newest message's is, however it ended (idleTurnOf).
          const pausedAt = spec.record === "loop" || endsRoot || inFlight || session!.state !== "open_turn" ? -1 : foundEntries.findLastIndex(isUsagePause);
          if (pausedAt >= 0) {
            await session!.settleOpenTurn();
            usagePaused = pausedAt > (lastInRoot ? foundEntries.lastIndexOf(lastInRoot) : -1);
            if (usagePaused) reopen = {};
          }
          // A refused first turn superseded by a later input and a turn closed at its figure are both over.
          // Settle once, never recover. Only a message lifting the turn pause needs a new turn here.
          if (!endsRoot && !inFlight && (firstTurnOver || turnResumed)) {
            if (session!.state === "open_turn") await session!.settleOpenTurn();
            if (turnResumed && session!.state === "idle") reopen = {};
          }
        }
        // A turn that ended before this claim, its runner lost before the run's end: that end is the run's, also where
        // the session still reads the turn open (its adapter halted it, or a client stopped it), so it is not recovered and
        // its model is not asked again. One that completed and still reads open holds a message no turn placed: recovered.
        const endOnRecord = (): (NonNullable<ReturnType<typeof recordedTurnEnd>> & Pick<TurnRecordData, "byPerson">) | undefined => {
          if (takeoverPrompt?.stopped || (session!.state === "open_turn" && session!.stoppedOnRecord)) return { status: "interrupted", byPerson: true };
          // Its turn is over. With no message handed over to write it beside, a stop took that message back.
          if (takeoverPrompt?.answer !== undefined) return { status: answerWritten ? "completed" : "interrupted" };
          if (takeoverPrompt !== undefined || (piMarks && (inFlight || spec.attached?.woken))) return undefined;
          const found = recordedTurnEnd(foundEntries, isUsagePause as never, piMarks);
          if (found && (session!.state === "idle" || (session!.state === "open_turn" && found.status !== "completed"))) return found;
          // A client's stop of a message that waited behind the turn comes after its stop of the turn, whose end was not yet
          // on the record.
          return stoppedTurn || (session!.state === "open_turn" && session!.stoppedUnread?.()) ? { status: "interrupted", byPerson: true } : undefined;
        };
        // The question a run told to wrap up is asked once (below), its CLI's turn cut before any answer: over too, settled
        // and never recovered, so its request is not sent again and the run ends as one that said nothing. One the cap
        // paused, or a raise or anyone's message came after, goes on as any turn.
        const questionCut = !reopen && spec.record === "loop" && session!.state === "open_turn" && endOnRecord() === undefined && continueCut(foundEntries, ((entry: EntryRecord) => isUsagePause(entry) || entry.kind === KINDS.raise) as never) && foldCapRaiseState(capEntries(foundEntries)).budget === undefined && !someoneWrote(foundEntries) && windDownOf(capEntries(foundEntries), capNow()).woundDown;
        // That turn is over: a message handed over from here on is the next turn's, never a steer.
        holding = questionCut || (!reopen && (piStopFound !== undefined || endOnRecord() !== undefined));
        opened();
        // Record the recovered turn before its first answer can arrive.
        if (takeoverPrompt !== undefined) await deliveredOrStopped();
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
          const waited = await restingOn("owner", heldNow.untilStarted(Promise.race([stopping, aborted, harness.closed])), heldNow.state() === "waiting");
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
          await deliveredOrStopped();
          raising.resuming = false;
          // A person's stop or cancel that woke the parked run is its end, before any park again: given back parked on
          // the same budget, its stop untaken, the run would be claimed again at every poll and never end (#2204). It
          // ends as a stop does mid-turn: in the stop's words, its row taken, with what the end-of-run step keeps of a
          // cut run.
          const { reason: stopReason } = loopStop.snapshot;
          if (stopReason?.kind === "command") {
            return await writeEnd(harness, root, gate, stopEnd(stopReason.cancel), [stopReason.commandId], await cutRows(claim, spec, "stopped"));
          }
          // Delivery can refuse the opener after its figure was kept, including on a lost claim.
          // Park on the original entry so the same pause, amounts and wake are still visible.
          if (turnResumed && !reopen?.sent && !raising.resumes) {
            await readFigures();
            if ((await raiseStateOf()).pause !== undefined) return await parkAgain(harness, gate);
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
            const followUp = (await spec.cap.followUpOf(raising.capUsd)).text;
            const followUpId = raiseFollowUpId(raising.state?.lastRaise?.pause ?? "follow-up");
            await sendFollowUp(harness, root, followUp, followUpId);
            followedUp = true;
            raising.owed = undefined;
          }
        }
        if (!followedUp && spec.cap?.followUpOf) {
          // A raise that resumed its pause, whose follow-up this claim did not send: a runner lost after the raise entry's
          // commit, before the follow-up's submission or with its turn still open. Sent under its own id, so pi answers
          // one already placed from its submission and never places it twice; and the turn this claim runs, whose end is
          // the run's, is the follow-up's, never the first input's. One a pause for fresh usage closed is over, and so is
          // one the run has ended since (answeredPauseOf): the turn is the message's that woke the run.
          const state = await raiseStateOf();
          const entries = await entriesOf(gate.journal, root.id, context);
          const answered = answeredPauseOf(capEntries(entries));
          if (state.pause === undefined && state.lastRaise && answered !== undefined && !pausedSinceRaise(entries)) {
            const followUp = (await spec.cap.followUpOf(state.lastRaise.to)).text;
            const followUpId = raiseFollowUpId(answered);
            await sendFollowUp(harness, root, followUp, followUpId);
            followedUp = true;
            raising.owed = undefined;
          }
        }
        if (reopen) {
          // Every row the runner read for this claim has reached its command() (deps.delivered): the follow-up's steer, sent
          // by steer() as a turn, is the turn this claim runs. With none (a claim after that turn's answer), it ends again.
          await deliveredOrStopped();
          // A steer handed over waits on the session's readiness (resolved above) before it sends: one turn of the event loop
          // lets it get there.
          await new Promise<void>((resolve) => setImmediate(resolve));
          // A session still new: the message is the run's first input, and nothing else may be sent first. A row the
          // runner reads on a later poll is waited for (or the run's stop, park or loss).
          if (firstInputPlaced && !reopen.sent) {
            const lost = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
            const woke = await restingOn("message", Promise.race([firstInputPlaced.then(() => true), stopping.then(() => false), parking.then(() => false), harness.closed.then(() => false, () => false), lost.then(() => false)]));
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
          const last = reopen;
          reopen = undefined;
          await last.sent?.catch(() => undefined);
          // One that could not be sent began no turn: there is none to wait for, and the run ends on the end it had.
          if (last.begun) {
            followedUp = true;
            if (last.feedback) feedbackNow = last.feedback;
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
         *  a person approved for `outer` covers the call, and any other is refused, since a workflow served first never parks
         *  part way), then run as this loop wraps the tool (its record, its flush and booking, the stop's abort). The call
         *  is never run again, so a value is its first run's as it is. */
        const servedNested = (outer: string, onRecord?: CliRecord): NestedCalls => ({
          async call(name, args, key, own) {
            const tool = tools.find((one) => one.name === name);
            if (!tool) return { text: `${name} is no tool of this run.`, isError: true, refused: true, fresh: true };
            const callId = `${outer}/${key}`;
            const catalog = mcp.current?.catalogOf(name) ?? name;
            const asked = spec.gate?.askedAs?.(catalog) ?? catalog;
            // Counted as any call of the run is (ranOf, approvedOf): a tool quota's `most` holds a served workflow's calls
            // too, one the approved card named among those that run now (cardedOf), so it keeps its slot.
            const given = (await spec.gate?.({ callId, tool: catalog as never, args }, { ran: ranOf, approved: cardedOf(spec, catalog, args) })) ?? "allow";
            if (given === "deny") return { text: setToDenyText(asked, undefined, "server", "no"), isError: true, refused: true, fresh: true };
            if (typeof given === "object" && "deny" in given) return { text: given.deny, isError: true, refused: true, fresh: true };
            // An ask with a reason of its own (a tool quota's) is the call's alone: the card never answers it.
            const because = typeof given === "object" && "ask" in given ? given.because : undefined;
            if (given !== "allow" && (because !== undefined || !learnedCardCovers(await approvedCardOver(callId, spec.gate?.askedAs?.(LEARNED_WORKFLOW_TOOL) ?? LEARNED_WORKFLOW_TOOL), catalog, args))) {
              return { text: `This ${asked} call needs a person's approval${because !== undefined ? ` (${because})` : ""}, which a learned workflow run first cannot wait for; it was not run.`, isError: true, refused: true, fresh: true };
            }
            // pi keeps no record of the loop's, whose wrapper writes a CLI's: each call's start and end go on the step's
            // record (`onRecord`), as pi's own nested calls go on one (nestedRecord), so the run's counts of its calls (a
            // tool quota's, email_send's cap) read them on this claim and every later one.
            if (onRecord) await onRecord.start(callId, name, (args ?? {}) as Record<string, unknown>, false).catch(unlessSealed);
            let got: Awaited<ReturnType<typeof tool.call>>;
            try {
              got = await tool.call(args, { callId, signal: own ? AbortSignal.any([stopAbort.signal, own]) : stopAbort.signal });
              got = { ...got, text: await plainCut(got.text, stopAbort.signal.reason, own, deps.closing) };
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
          const { job, taken, recorded } = workflowAnswer(first, spec);
          const kept = firstWorkflowIn(await entriesOf(theGate.journal, theRoot.id, context));
          const rec = record ?? (await openCliRecord(on, theGate.journal, context, now, spec.cwd, false, false, undefined, stopAsked));
          const ended = rec.endOf(WORKFLOW_FIRST_CALL);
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
            given = await spec.gate?.({ callId: call.callId, tool: call.tool as never, args }, { ran: ranOf, approved: approvedOf, standing: standingAsk });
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
              answer = { text: plainStop(got.text, stopAbort.signal.reason), isError: got.isError === true };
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
        const keptFirst = spec.workflowFirst || !spec.learningLaid || followedUp || firstUnplaced || session!.state !== "new" ? undefined : firstWorkflowIn(await entriesOf(gate!.journal, root!.id, context));
        const recovered: WorkflowFirst | undefined = keptFirst && keptFirst.outcome !== "needs_revision" ? { name: keptFirst.workflow, digest: keptFirst.digest, revision: keptFirst.revision, input: {}, ...(spec.outputSchema !== undefined ? { outputSchema: spec.outputSchema } : {}) } : undefined;
        const firstToServe = spec.workflowFirst ?? recovered;
        // A fitting workflow the money rule stopped: why, on the root, once for the run, as the agent takes it.
        if (spec.workflowRevise && !followedUp && !firstUnplaced && session!.state === "new") {
          const [on, theRoot, theGate] = [harness!, root!, gate!];
          if (!firstWorkflowIn(await entriesOf(theGate.journal, theRoot.id, context))) {
            const { workflow, digest, revision, served_usd, by_hand_usd, runs } = spec.workflowRevise;
            const data: WorkflowFirstData = { workflow, digest, revision, outcome: "needs_revision", served_usd, by_hand_usd, runs };
            await on.commit(async (tx) => {
              await tx.appendEntry(theRoot.id, { kind: WORKFLOW_FIRST, data: data as unknown as JsonValue });
            }, context);
          }
        }
        // Never again for a job whose end is kept (jobKept): what the workflow did is in that end. Nor for a run started with
        // no input that holds for its first client (spec.attached): it has no job for a workflow until that client's message,
        // which is its first turn's, the agent's.
        const holdsForFirst = !spec.input.trim() && spec.attached !== undefined;
        if (firstToServe && !followedUp && !firstUnplaced && !jobKept && !holdsForFirst && session!.state === "new") {
          const release = turnInput.beginWorkflow();
          try {
            const step = await serveFirst(firstToServe);
            // A stop while it ran, or while it was asked, ends the run stopped, its call ended interrupted (or its ask
            // withdrawn) on the record: given back parked with its stop untaken, the run would be claimed again only to end
            // then. A lost claim leaves it.
            const cutBy = loopStop.snapshot.reason as StopReason | undefined;
            if (step === "park" && cutBy?.kind !== "command") {
              const stopped = await openEndedAtPark(harness, root, gate);
              if (stopped) return stopped;
              await releaseHost(harness);
              await drainParkAdmissions(bookingPass);
              await keepAtPark(harness, "workflow");
              gate.seal(new Parked());
              // An approval too (parkClaim): a message waits for its answer, and does not wake the run for nothing.
              return { state: "parked", messagesWait: true };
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
            turnInput.clearWorkflow();
            release();
          }
        }
        // CLI follow-ups commit their input and turn start before session.send.
        // Recover the exact saved send before idleTurnOf can close it as empty.
        if (!served && !followedUp && !firstUnplaced && !pendingLookBack && spec.record === "loop" && session!.state === "idle" && !heldForClients(foundEntries)) {
          const pending = pendingContinuation(foundEntries as unknown as EntryLike[]);
          if (pending && !windDownOf(capEntries(foundEntries), capNow()).woundDown && !(await wrapUp()) && !loopStop.snapshot.reason && !deps.signal.aborted) {
            await session!.send(pending.words, { id: pending.id, origin: OUTPUT_CONTINUE });
            await spec.hooks?.afterMessageSent?.();
            followedUp = true;
          }
        }
        const ownTurn = !served && !followedUp && !firstUnplaced && !pendingLookBack;
        const askedAndCut = ownTurn && questionCut;
        // Named as the server's own prompt: never carried into the next message, and a message of anyone's is left as it is.
        if (askedAndCut) await session!.settleOpenTurn({ opening: CONTINUE_REQUEST });
        const recorded: ReturnType<typeof endOnRecord> = askedAndCut ? { status: "completed" } : ownTurn ? endOnRecord() : undefined;
        if (recorded?.keySpent) spentKey = recorded.keySpent;
        if (recorded?.usageStale) staleReads = 1;
        const fromRecord = recorded ? Promise.resolve(recorded) : undefined;
        if (ownTurn && !recorded && record?.openTurn()) {
          const answer = await answerAtTakeover(atOpen, spec.session.key, session!, gate.journal, context);
          if (answer !== undefined) record.onEvent({ type: "text", delta: answer, found: true });
        }
        holding = fromRecord !== undefined || (ownTurn && piStopFound !== undefined);
        /** The claim takes up a turn an earlier one began: what was pressed in it is read from the run's record. */
        const takenUp = recorded !== undefined || (!followedUp && session!.state === "open_turn");
        const placed = served !== undefined || followedUp || (session!.state !== "idle" && !firstUnplaced);
        // A run started with no input whose session takes clients: nothing is sent until a client's first message.
        let firstFromClient = !served && !followedUp && !firstUnplaced && !pendingLookBack && session!.state === "new" && !spec.input.trim() && spec.attached !== undefined;
        // The end-of-run turn found open (lookingBackOpen), or the job's end found kept before that turn's first ask
        // (jobKept), with no turn of this claim's sent before it: never recovered as the job's; the run goes to its
        // end-of-run step, on the job's end the claim that kept it kept (jobEndKept).
        const lookingBack = pendingLookBack && !followedUp && served === undefined;
        if (served || followedUp || firstUnplaced || lookingBack) {
          // The workflow answered, or handed back and its handback is the turn; the follow-up is the turn this claim runs,
          // or there is none.
        } else if (session!.state === "new" && firstFromClient) {
          // Started with no input (`agentrun codex`, `agentrun claude`): its first turn is its first client's message (below).
        } else if (session!.state === "new") {
          // A trigger's first input is its origin's (the launch's), never written as the person's.
          const inputAt = stepNow();
          if (spec.inputOrigin) await record?.input(spec.input, spec.inputOrigin);
          else await record?.person(spec.input);
          // The run's first message written, before its session is handed it (its first request leaves inside the send).
          markOnce("loop.user_message", inputAt);
          await session!.send(spec.input, spec.inputOrigin ? { origin: spec.inputOrigin } : undefined);
        }
        else if (session!.state === "open_turn" && !recorded) {
          // The calls the program runs now are of the answer its last claim had. One that asked the person cuts the turn at
          // its next main request, whichever of the answer's calls ends last.
          const round = spec.record === "loop" && takeoverPrompt === undefined ? openRound(foundEntries as never) : undefined;
          if (round) {
            mainAsked = true;
            cliRecord?.requested(round.request);
            if (round.asked !== undefined) askCut.arm(round.asked);
          }
          // The messages the lost runner left are handed over first: the turn's next request takes them, and a stop from then on
          // is theirs too. One before that ends the turn, never taken up. A turn that asked the person waits for them at its
          // question (askCut), and one with a call at its approval at that call, which reads the answer among them.
          if (record && round?.asked === undefined && !openAsk(foundEntries, (callId) => cliRecord?.endOf(callId) !== undefined)) {
            await settlePlacing(undefined, true);
            const cutBy = loopStop.snapshot.reason as StopReason | undefined;
            if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
            if (cutBy || deps.signal.aborted) return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
          }
          if (session!.state === "open_turn") await session!.recover(); // else one of those messages took the turn up
        }
        // Read before inputSent: from there to the hold for a first client nothing may wait, or a message placed between the
        // two is steered into a session with no turn, and the hold ends as if none had come.
        const background = spec.hands ? backgroundIn(await entriesOf(gate.journal, root.id, context), spec.computerNote !== undefined) : undefined;
        if (background?.promised) spec.attached?.promised?.();
        // A message handed over while the session was new is placed from here on, after what was just sent.
        inputSent();
        // The turn this claim waits on: the first, then each the person's answer starts while the run waits in its claim on
        // its question (waitInClaim: ask_person with the browser open); "lapsed" when such a wait can no longer hold. None
        // when the workflow answered: the run ends on its answer.
        // A feedback round (feedbackNow) asks no turn either: the run goes to its end-of-run turn. Nor does a claim that found
        // that turn open (lookingBack).
        const alone = served?.outcome === "answered" || (served?.outcome === "handed_back" && spec.workflowFirst?.replay === true) || feedbackNow !== undefined || lookingBack;
        // The runner's look at the run's background processes: one `list` every few seconds while one may run (a start in this
        // claim, or in the record of an earlier one), never a model request. What ended and no tool answer or earlier text told
        // is put to the model once (tellBackground), unless the run is at its cap: its turn then waits as any does.
        stopLooking?.();
        if (spec.hands && background) {
          const hands = spec.hands;
          for (const key of [...background.told, ...background.stopped.keys()]) toldNow.add(key);
          const lost = background.lost?.filter((one) => !(spec.cutCommands ?? []).some((key) => idOfKey(key) === one.id));
          if (lost?.length) backgroundLost(hands, lost);
          else if (background.started) armBackground(hands, background.stopped.keys());
          let looking = false;
          let shown: string | undefined;
          // The terminal's list of background commands: each look's alive set, redacted, sent when it changed (the first look of a pass always sends).
          const showTasks = (): void => {
            const tasks = backgroundAlive(hands).map((one) => ({ task_id: one.id, description: commandLine(one.command, deps.redact) }));
            const text = JSON.stringify(tasks);
            if (text === shown) return;
            // Kept as sent only once a front took it: one not open yet is sent the same list at the next look.
            if (spec.attached?.tasks?.(tasks) !== false) shown = text;
          };
          const tick = async (): Promise<void> => {
            if (looking) return;
            looking = true;
            try {
              const carried = await spec.carriedCommands?.();
              for (const key of carried?.told ?? []) toldNow.add(key);
              const found = await lookBackground(hands, toldNow, backgroundAhead(deps.redact.heldValues?.() ?? []));
              const ends = found?.map(end => carried?.expired.includes(end.key) ? { ...end, how: "stopped at its time limit" } : end);
              showTasks();
              // One a person stopped asks no turn: it is said beside the next message, and a later claim knows it from its row.
              const stopped = record ? (ends ?? []).filter((end) => end.stopped) : [];
              for (const { key, ranMs } of stopped) {
                toldNow.add(key);
                if (!readNow.has(key)) computerNotes.push(stoppedNote({ key, ranMs }));
                await notesTo.commit((tx) => tx.appendEntry(wrapUpRoot.id, { kind: KINDS.backgroundStopped, data: { key, ranMs } }), context);
              }
              // One an earlier claim's computer took with it is said beside this claim's message, so it asks none either. A
              // run that waits (`holding`) with no such message is woken for it.
              const beside = holding ? [] : computerNotes.flatMap(({ lost }) => lost ?? []);
              const own = (ends ?? []).filter((end) => !stopped.includes(end) && !beside.includes(end.key));
              if (!own.length || (await wrapUp()) !== undefined) return;
              for (const group of await tellTogether(own)) {
                const keys = group.map((end) => end.key);
                if (!(await tellBackground(backgroundWords(group, deps.redact), keys))) continue;
                for (const key of keys) toldNow.add(key);
                computerNotes = computerNotes.filter(({ lost }) => lost === undefined || !keys.includes(lost));
              }
            } catch (error) {
              options.log?.(`run ${claim.runId}: the look at its background processes failed: ${(error as Error).message}`);
            } finally {
              looking = false;
            }
          };
          const look = setInterval(() => void tick(), spec.backgroundLookMs ?? BACKGROUND_LOOK_MS);
          look.unref();
          // A start or a signal through the tools is looked at now; a run found with a start in its record, at once.
          // The start's answer says the end is told only while the run would stay open for it.
          const unsubscribe = onBackgroundChange(hands, () => void tick(), () => (spec.attached?.held() === true ? TOLD_AT_END : undefined));
          void tick();
          stopLooking = () => (clearInterval(look), unsubscribe());
        }
        const sendAfterTurn = (theGate: Gate, next: (typeof afterTurn)[number]) => sendQueued(theGate, next, async () => {
          const note = await readKeep();
          if (note) {
            if (record) computerNotes.push(note);
            else {
              await harness!.commit(tx => tx.appendEntry(root!.id, piComputerNote(note, now()) as never), context);
              await noted([note]);
            }
          }
        });
        const [turnHarness, turnRoot, turnGate] = [harness, root, gate];
        const stopRunningTurn = async (stopReason: StopReason): Promise<LoopEnd> => {
          if (stopReason.kind !== "command") return interrupted(stopReason.kind);
          // Bounded, the interrupt included: a tool call that ignores its abort keeps the turn from settling, and the claim
          // is renewed meanwhile. Past the bound the run is failed in words, the stop row taken in that end's commit.
          const settleMs = spec.stopSettleMs ?? STOP_SETTLE_MS;
          const settling = (async () => {
            const interrupting = session!.interrupt().catch(() => {});
            // A request held after a question to the person (TurnCut) is refused once the stop is under way.
            askCut.done();
            await interrupting;
            await turnHarness.waitForIdle(context).catch(() => {});
            return true as const;
          })();
          const { race, timer } = settleRace(settling, settleMs);
          const settled = await race;
          clearTimeout(timer);
          // A cancel ends the same way, in its own words (main's "cancelled") and its own outcome; the bound is the same.
          const stopped = stopEnd(stopReason.cancel);
          const cut = await cutRows(claim, spec, "stopped");
          if (!settled) return await writeEnd(turnHarness, turnRoot, turnGate, { state: "failed", summary: `${stopped.summary}, but the turn did not settle within ${settleMs / 1000} s: a tool call ignored its abort`, cause: "internal" }, [stopReason.commandId], cut);
          if (!record) await tellPiStopped(turnRoot);
          return await writeEnd(turnHarness, turnRoot, turnGate, stopped, [stopReason.commandId], cut);
        };
        // Set before the turn's end is read: the stop its record holds says how it ended, with a terminal here or not.
        const stopThere = ownTurn && !alone ? piStopFound : undefined;
        if (stopThere) stopFound = true;
        let turn: Promise<WaitEnd> = alone ? new Promise<never>(() => {}) : firstFromClient ? firstClientTurn(gate) : fromRecord ?? (placed ? session!.turnEnd() : usagePaused ? Promise.resolve({ status: "failed" }) : idleTurnOf(harness, root));
        const firstTurn = takenUp ? turn : undefined;
        tookOver = recorded === undefined ? firstTurn : undefined;
        if (stopThere) piStop = { turn, givenBack: stopThere };
        // Set on every way out of the loop below but parkOn's, which returns before it is read.
        let data!: EndData;
        /** The first client's message, waited for while the run holds for its clients (codex-run-front.ts
         *  ATTACH_FIRST_MS for the first to come), sent as the run's first turn; "lapsed" when none came. */
        async function firstClientTurn(theGate: Gate): Promise<TurnEnd | "lapsed"> {
          if (!(await holdForClients(harness!.closed, undefined, false))) return "lapsed";
          firstFromClient = false;
          return sendAfterTurn(theGate, afterTurn.shift()!);
        }
        let failedWith: string | undefined;
        /** pi's model error its turn failed on, for the end's trace alone: pi's end says only that the run gave no
         *  answer, its model error the journal's alone (loop-trace.ts withModelError). */
        let modelError: string | undefined;
        /** The ask_person call the run parks on, its turn ended on it and no wait in the claim holding (parkOnAsk). */
        let parkOn: string | undefined;
        /** The ask_person call the run waits on in its claim, while it does. */
        let waitingOn: string | undefined;
        /** When the job's end was, once it is kept (keepJobEnd; a grade's round's, by its steer's taking): the look-back
         *  after it never moves it, and its end is written at that time. */
        let keptAt: number | undefined;
        /** Why the job's end has no answer (NO_ANSWER_AT_CAP, NO_ANSWER_TO_MESSAGE), where it says so: on the timeline in the
         *  commit that first writes that end, kept or final, so it is there once, whichever claim ends the run. */
        let noAnswerSaid: string | undefined;
        if (alone && (lookingBack || feedbackNow)) {
          ({ end: data, failedWith, endedAt: keptAt } = await jobEndKept(gate.journal, root.id, context));
          // A kept pi end with no words of its own (a claim that kept it and stopped before the run's end): the model error
          // its turn failed on, read from before the kept end as that claim read it, for the trace alone.
          if (data.state === "failed" && spec.record !== "loop" && data.summary !== undefined && isNoAnswerEnd(data.summary)) {
            const entries = await entriesOf(gate.journal, root.id, context);
            modelError = piModelError(entries.slice(0, entries.findLastIndex((entry) => entry.kind === KINDS.jobEnd)));
          }
        }
        else if (alone) data = { state: "ended" };
        else for (;;) {
          turnNow = turn;
          if (escapedFirst && !firstFromClient) {
            pressedIn = turn;
            // One read over from the record has its answer: nothing of it is told as stopped.
            if (turn !== fromRecord) escapedIn = turn;
          }
          escapedFirst = false;
          // The message that opened this claim had its stop before there was a turn to stop (stopIfStopped): it is this one's.
          if (stoppedUnbegun) pressedIn = turn;
          // A turn sent after the recorded one is in flight: a message may steer it.
          if (fromRecord && turn !== fromRecord) holding = false;
          let end = await Promise.race([turn.then((ended) => (ended === "lapsed" || ended === "unplaced" ? ended : ("answered" as const))), parking.then(() => "parked" as const), stopping.then(() => "stop" as const), harness.closed.then(() => "closed" as const), askCut.asked.then(() => "cut" as const)]);
          // Parked on a call held at the gate (a CLI's at its tool bridge): the answer that made the call may still be
          // streaming, and its booking lands before the claim goes (parkClaim). pi's calls already running beside it end
          // first (siblingsSettled), so their results are on the journal for the resume. A person's stop or cancel while
          // they do ends the run in its words, as it would have before the park.
          if (end === "parked" && spec.record === "loop") return await parkClaim(harness, gate, "approval");
          if (end === "parked") {
            claimPhase.move({ type: "wait-for-siblings" });
            await claimPhase.siblingsSettled(harness, spec);
            if (!loopStop.snapshot.reason && !deps.signal.aborted && specNow?.attached && session!.stopped) {
              // A client's stop cut the turn meanwhile, the parked call with it: there is nothing left to approve. The run
              // ends as such a turn does, the ask withdrawn, and the next message is a turn of its own. pi's turn is over
              // first, so that no later claim finds it open; one that does not settle parks as it stands.
              const { race, timer } = settleRace(harness.waitForIdle(context).then(() => true as const, () => true as const), spec.stopSettleMs ?? STOP_SETTLE_MS);
              const settled = await race;
              clearTimeout(timer);
              if (settled && !loopStop.snapshot.reason && !deps.signal.aborted) return await writeEnd(harness, root, gate, { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" }, []);
            }
            if (loopStop.snapshot.reason?.kind !== "command") return await parkClaim(harness, gate, "approval");
            end = "stop";
          }
          if (end === "closed" && fault && !loopStop.snapshot.reason && !deps.signal.aborted) {
            await closeSession();
            continue passes;
          }
          const { reason: stopReason } = loopStop.snapshot;
          if (end === "closed") return await interrupted(stopReason?.kind ?? "the Session closed");
          if (stopReason && (end === "stop" || stopReason.kind !== "command")) return await stopRunningTurn(stopReason);
          // The wait in the claim lapsed before the person answered (the cap had no room for more of their time, or the browser
          // it kept went): the run parks on its question, as it does with nothing open.
          // No client sent a first message while the run held for one: it ends stopped before its first input, as a stop
          // then leaves it, and a message opens it again with that message as its first.
          if (end === "lapsed" && holdIdle) {
            data = { state: "ended" };
            break;
          }
          if (end === "lapsed" && firstFromClient) {
            data = { state: "stopped", outcome: "stopped", summary: NO_FIRST_MESSAGE };
            break;
          }
          if (end === "lapsed") {
            parkOn = waitingOn;
            break;
          }
          if (end === "unplaced") {
            options.log?.(`run ${claim.runId}: handed back: the answer to its question was still being placed after the wait for it`);
            return await interrupted("an answer's placing did not end");
          }
          const outcome = end === "cut" ? await cutAtQuestion(session!, turn, spec.stopSettleMs ?? STOP_SETTLE_MS, spec.besideQuestionMs) : ((await turn) as TurnEnd);
          // A call beside the question still runs: its turn's next request stays held.
          if (outcome === "held") continue;
          if (cliFailedOnClose) return await interrupted("its CLI failed as its runner closes");
          // The person's message reached the CLI's model with its question's answer: the turn goes on.
          if (outcome === undefined) {
            turn = session!.turnEnd();
            continue;
          }
          if (outcome.status === "completed" && (turn !== firstTurn || turn === tookOver)) endedWell = turn;
          // Ended at a question to the person: cut at the next request, or its CLI asked nothing more after it.
          const atQuestion = (end === "cut" && outcome.status !== "interrupted") || askCut.armed;
          const clientStopped = outcome.status === "interrupted" && !outcome.error?.trim() && specNow?.attached !== undefined;
          await deps.drainModelReports?.();
          // A client's Esc ended this turn: kept on its end, on either record, since it writes no command row.
          const escapedAt = outcome.status === "interrupted" && !outcome.error?.trim() && escapedNow() ? pressedAt : undefined;
          const stoppedMark = piMarks && turn !== fromRecord && (spentKey !== undefined || (clientStopped && (session!.stopped || stopFound)));
          if (stoppedMark || (piMarks && escapedAt !== undefined)) {
            if (stoppedMark) holding = true;
            const data = { status: outcome.status, stop: null, ...(spentKey ? { keySpent: spentKey } : {}), ...(escapedAt === undefined ? {} : { escapedAt }) } satisfies TurnRecordData;
            const rootId = root.id;
            await harness.commit((tx) => tx.appendEntry(rootId, { kind: KINDS.turnEnd, data }), context);
          }
          // A turn that ended with no cut (its CLI asked nothing more after its question): nothing armed past it.
          askCut.done();
          // What the model said last, on the record before the run's end.
          await record?.flushText();
          // The gateway's refusal of the run's key, told while this turn ran; a turn that completed all the same (a side
          // call's refusal) is not waiting on it.
          const keyRefused = spentKey;
          spentKey = undefined;
          // A stop cut this turn: a client's Esc, or a stop of the run that reached the turn's end first, which no person may
          // have sent (`byOthers`). pi's cut answer is told at once, before anything can send its next message.
          const { reason: stopNow } = loopStop.snapshot;
          const byPerson = outcome.status === "interrupted" && !outcome.error?.trim() && (escapedNow() || stopFound || stopNow?.kind === "command");
          const byOthers = byPerson && !escapedNow() && !stopFound && stopNow?.kind === "command" && stopNow.notByPerson === true;
          stopFound = false;
          if (byPerson && !record) await tellPiStopped(root);
          // A client's stop: the turn is over in its session too, before anything more is sent.
          const settles = Boolean(record && clientStopped && !loopStop.snapshot.reason && !deps.signal.aborted && session!.state === "open_turn");
          const heldMarked = clientStopped && specNow?.attached?.held() === true;
          // One still being placed as the turn stopped is one its model never read: placed first, then given back with the rest.
          // What comes from here on is the next turn's, never a steer.
          if (settles && session!.stopUnread) {
            holding ||= heldMarked;
            if (placing.size > 0) await settlePlacing();
          }
          // What a person's stop gives back stays given back where the next runner settles the turn. A stop of the run stops
          // what waits too.
          const nextSettles = record !== undefined && byPerson && stopNow?.kind === "shutdown";
          const givenBack = takenAt(outcome.status === "interrupted" ? "stopped" : "over", (settles || nextSettles) && session!.stopUnread !== undefined);
          if (outcome.status === "interrupted") await answersRecorded();
          // A turn that ended interrupted on a run its clients hold (an attached TUI's Esc): said before its end, so the run
          // reads between turns from that end on (store-view heldForClients), never waiting on a person. Not for a live
          // claim alone: an unattached run whose harness interrupted its turn holds for no one, and its loop ends it. On
          // either record's path: a CLI's, or pi's own, whose turn its session's stop cut ends interrupted only with
          // clients attached (PiSessionIO.attached).
          const [markOn, markRootId] = [harness, root.id];
          // pi's next request holds a message stopped before its turn began as any other: said with it, in the words a CLI's
          // session puts beside it in the next message (kernel drive.ts carrying).
          const unbegun = !record && stoppedUnbegun ? { model: [{ role: "user" as const, content: [{ type: "text" as const, text: stoppedLine(1) }], timestamp: now() }] } : {};
          // On the record since the stop was asked, by this claim or an earlier one: said again only where it gives back others.
          const kept = record ? record.stopKept() : piStop?.turn === turn && !stoppedUnbegun ? piStop.givenBack : undefined;
          const markHeld = () => markOn.commit((tx) => tx.appendEntry(markRootId, { ...heldRow(givenBack, now(), kept), ...unbegun }), context);
          // A session that takes no steer: the calls the turn had not begun are answered as stopped, so nothing that comes
          // next runs them, and the next message goes on in the turn.
          if (settles && !session!.stopUnread) await session!.stopCalls?.();
          if (heldMarked) {
            // Between turns from here on: what comes before the hold begins is the next turn's too, never a steer.
            holding = true;
            if (kept?.length !== givenBack.length || !givenBack.every((id) => kept.includes(id))) await markHeld();
            // One still being placed as the turn stopped is in steeredIn by then (settlePlacing). pi runs one placed now at once,
            // so its own are settled once it is idle (below): waited on here, that turn would hold up the wait for idle.
            if (record && placing.size > 0) await settlePlacing();
          }
          // Its session has settled it: the next message carries its words, or is held for.
          stoppedUnbegun = false;
          let stoppedSteer: string | undefined;
          // The turn's end on the record, after its last text: a CLI run reads working until here.
          for (const key of (await record?.turnEnded(outcome.status, outcome.error === undefined ? undefined : deps.redact(outcome.error), atQuestion || keyRefused !== undefined, { ...(keyRefused ? { keySpent: keyRefused } : {}), ...(staleReads && outcome.status !== "completed" ? { usageStale: true as const } : {}), ...(escapedAt === undefined ? {} : { escapedAt }), ...(byPerson || (turn === fromRecord && recorded?.byPerson) ? { byPerson: true as const } : {}), ...(byOthers ? { byOthers: true as const } : {}), ...(givenBack.length ? { givenBack } : {}) })) ?? []) readNow.add(key);
          // The team's are refused instead: taken back before the rest the model never read is settled as the next message's.
          const shutOut = escapedAt !== undefined && settles && session!.stopUnread ? await withdrawTeam(session!, teamCommands) : [];
          // Any other is settled as stopped, after the record says so: a runner lost in between leaves that to the next claim.
          // Its message goes with the next one, told as stopped; one given back leaves the turn, for a turn of its own.
          if (settles && session!.stopUnread) {
            if (session!.state === "open_turn") await session!.settleOpenTurn({ stopped: true, givenBack });
            turnSettled(givenBack);
          }
          computerNotes = computerNotes.filter(({ stopped }) => stopped === undefined || !readNow.has(stopped));
          // Before anything asks what waits for its turn.
          for (let i = afterTurn.length - 1; i >= 0; i -= 1) if (afterTurn[i]!.origin === BACKGROUND_ORIGIN && allRead(backgroundKeys(afterTurn[i]!.requestId))) afterTurn.splice(i, 1);
          // A stop ends the turn Pi is running, whichever message began it.
          const idle = harness.waitForIdle(context);
          const cutAtIdle = record ? await idle : await Promise.race([idle, stopping.then(() => loopStop.snapshot.reason)]);
          // With no message left to settle, the completed turn keeps its answer and the run takes the stop below.
          if (cutAtIdle && (cutAtIdle.kind !== "command" || (await harness.inspect(context)).submissions.some(
            (one) => one.conversationId === turnRoot.id && (one.status === "placed" || one.status === "queued"),
          ))) {
            return await stopRunningTurn(cutAtIdle);
          }
          // pi's turn a client's stop ended: what was queued behind it is the run's next turns, never lost with it.
          if (!record && clientStopped) {
            await settlePlacing();
            await takeWithdrawn(harness, root);
          }
          // The team's messages no turn has read open none once a person stopped this one.
          if (escapedAt !== undefined) {
            if (placing.size > 0) await settlePlacing();
            teamShut = !personWaits(teamCommands);
            for (const id of [...shutOut, ...(await withdrawTeam(session!, teamCommands))]) await deps.refuse?.(id, PERSON_STOPPED);
            deps.turnEscaped?.();
          }
          // A stopped turn whose Esc an earlier claim saw pressed has its end now: the lead and the senders hear of the stop
          // here, since a run held for its terminal tells nothing else of it. Each once, however often it is asked.
          else if (byPerson || (turn === fromRecord && recorded?.byPerson)) deps.turnEscaped?.();
          pressedAt = undefined;
          const settledEntries = await entriesOf(gate.journal, root.id, context);
          // The last stopped answer alone, and only until the next message: read again at each turn's end.
          computerNotes = [...computerNotes.filter(({ answer }) => answer === undefined), ...stoppedAnswerIn(settledEntries)];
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
            const { race, clear } = deliveryRace(deps.deliverNow());
            await race;
            clear();
            if (record && placing.size > 0) await settlePlacing();
            // A stop or cancel among the delivered rows: the run ends stopped in its words, never failed. Read past the
            // narrowing TypeScript did before the delivery.
            const cutBy = loopStop.snapshot.reason as StopReason | undefined;
            if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
            if (cutBy || deps.signal.aborted) return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
          }
          // A CLI turn that failed by itself, the run going on for what waits: a message handed to it and not read is one of
          // those. One still being placed is waited for, as at a stop; one the model has after all is recorded here.
          if (!cutOff && !over && !stoppedBy && !refused && !keyRefused && !staleReads && outcome.status === "failed" && record && !loopStop.snapshot.reason && !deps.signal.aborted) {
            if (placing.size > 0) await settlePlacing();
            if (session!.steer && !loopStop.snapshot.reason && !deps.signal.aborted) await sayUnread(session!);
          }
          if (cutOff) data = { state: "failed", summary: `a tool call faulted on every restart: ${cutOff}`, cause: "internal" };
          else if (over) data = { state: "failed", summary: over, cause: "limit" };
          else if (stoppedBy && restsWithout(stoppedBy.refuse, settledEntries)) data = noComputerEnd(stoppedBy.refuse, settledEntries);
          else if (stoppedBy) data = { state: "failed", summary: stoppedBy.refuse, cause: stoppedBy.ends === "platform" ? "platform" : "refused" };
          else if (keyRefused && !refused && !loopStop.snapshot.reason) {
            // The turn is over and the run is not, as after a person's stop: the next message, with its new key, goes on.
            data = { state: "stopped", outcome: "stopped", summary: "the gateway refused the run's model key: its budget is spent or it is blocked", modelKeySpent: keyRefused };
          }
          else if (outcome.status !== "completed" && staleReads && !refused) {
            // A client can also give up before the retry limit. This pause
            // needs fresh usage, so it must not ask for a cap raise.
            closeParkAdmission(gate);
            const ended = await openEndedBeforePark(harness, root, gate);
            if (ended) return ended;
            const parked = gate.expect(writesEntry(HOST_PHASE), { run: { state: "parked", summary: STALE_USAGE } });
            parked.catch(() => undefined);
            await harness.commit(tx => tx.appendEntry(ROOT_CONVERSATION_ID, {
              kind: HOST_PHASE, data: { summary: STALE_USAGE, at: now() },
            }), context);
            await parked;
            return await parkClaim(harness, gate, "stale");
          }
          else if ((outcome.status !== "completed" || (pausedAtRefusal && refusedOwn)) && refused) {
            // A turn the host's check refused: what that does to the run is the cap's rule (parkOf), as on main. A refusal a
            // raise could fix parks the run on a raise; one no raise could fix (or a check with no cap) fails it, in the
            // check's own words, never as a run with no answer. A turn whose own answering request was refused, its pause
            // landed, parks whatever its harness says of it: an ACP agent (agy) writes the refused request's error as its
            // text and ends its turn completed, and a continue sent now would only be refused by the closed park, its error
            // taken for the run's answer. A turn that answered before a side call of it (a title) was refused ends as on main.
            const park = spec.cap?.park(refusalOf(refused), raisedCapUsd ?? spec.cap.capUsd);
            // Its pause and the run parked landed before pi heard of the refusal.
            if (park?.outcome === "parked" && pausedAtRefusal) return await parkClaim(harness, gate, "refusal");
            if (park?.outcome === "parked") return await parkAtCap(harness, root, gate, { pending: park.pending, words: park.words }, "refusal");
            data = { state: "failed", summary: park?.outcome === "failed" ? park.error : refused.refuse, cause: park?.outcome === "failed" ? "limit" : "refused" };
          } else if (outcome.status === "failed" && spec.record === "loop" && (afterTurn.length > 0 || unreadSteers().length > 0) && !loopStop.snapshot.reason && !deps.signal.aborted) {
            // A CLI turn that failed with a message queued behind it, or one of the person's handed to it that its model
            // does not have: the run's status is its last turn's end, so that message's turn runs, and the failure stays in the
            // timeline as the error row a chat keeps before a good answer (the same row the run's end would have written).
            const said = outcome.error?.trim() ?? "";
            turnFailedLine(spec.adapter.id, said, "its waiting message runs next");
            const rootId = root.id;
            await harness.commit((tx) => tx.appendEntry(rootId, { kind: PI_ASSISTANT, model: [cliErrorAnswer(specNow?.adapter.id ?? "cli", said ? cutWhole(deps.redact(said), TURN_ERROR_MAX) : "the turn gave no answer (failed)", now())] as never }), context);
            // Its end may be on the run's record with the session still reading it open (a turn its adapter halted, its runner
            // lost then): settled, so the message starts a turn of its own with no word of a turn cut off.
            if (session!.state === "open_turn") await session!.settleOpenTurn();
            const queued = afterTurn.shift();
            turn = queued ? sendAfterTurn(gate, queued) : cliSteerAnswered(session!, steeredIn.splice(steeredIn.indexOf(unreadSteers()[0]!), 1)[0]!);
            continue;
          } else if (heldMarked && record && !loopStop.snapshot.reason && !deps.signal.aborted && (stoppedSteer = steerAfterStop()) !== undefined) {
            await sayCut();
            holding = false;
            turn = cliSteerAnswered(session!, stoppedSteer);
            continue;
          } else if (clientStopped && ((await holdForClients(harness.closed, () => {
            void sayCut().catch(() => undefined);
            if (!heldMarked && !kept) void markHeld().catch(() => undefined);
          })) || heldClosed || (!loopStop.snapshot.reason && !deps.signal.aborted && (record ? (stoppedSteer = steerAfterStop()) !== undefined : steeredIn.length > 0)))) {
            // On either record's path: a CLI's, or pi's own, whose turn its session's stop cut ends interrupted only with
            // clients attached (PiSessionIO.attached).
            // A message already waiting is the next turn, with no hold before it: the cut is said here.
            if (!heldClosed) await sayCut();
            // The session closed under the hold: as after a completed turn's hold (afterHold), a pass again on a kernel
            // fault, else the run ends as a closed session does; nothing taken is sent on it.
            if (heldClosed) {
              const cutBy = loopStop.snapshot.reason as StopReason | undefined;
              const afterHeld = afterHold({ stop: cutBy, aborted: deps.signal.aborted, closed: true, fault: fault !== undefined });
              if (afterHeld === "stopped" && cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
              if (afterHeld === "restart") {
                await closeSession();
                continue passes;
              }
              return await interrupted(cutBy?.kind ?? (deps.signal.aborted ? "its claim's signal aborted" : "the Session closed"));
            }
            // A client's stop (turn/interrupt) with clients still attached: the turn is over and the run holds for them; their
            // next message is its next turn. A CLI's steer whose placing outlasted the wait above and landed in the hold ended
            // it too: placed again (steerAfterStop). One pi placed as the stop landed already runs as a turn of its own: it is
            // waited on first.
            if (!record && steeredIn.length > 0) turn = turnOfRequest(harness, root, steeredIn.shift()!);
            else {
              const held = afterTurn.shift();
              turn = held ? sendAfterTurn(gate, held) : cliSteerAnswered(session!, stoppedSteer!);
            }
            continue;
          } else if (clientStopped && loopStop.snapshot.reason?.kind === "command") {
            // A person's stop while the run held for its clients: ended stopped, its row taken.
            const cutBy = loopStop.snapshot.reason as StopReason & { kind: "command" };
            return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
          } else if (outcome.status === "interrupted" && (record || specNow?.attached || turn === fromRecord) && !outcome.error?.trim()) {
            // A CLI turn its harness ended on its own, with no stop or cancel from a person and no error of its own: the
            // turn is over, the run is not. It waits for the person as after a stop (a message reopens it), never failed
            // with no answer (the status reader's contract: an interrupted newest turn is input_required, turns.ts). So
            // does an attached pi run's turn its session's stop cut with no client left to hold for, as a Codex run's does.
            data = { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" };
            // By itself, but for a stop (above), a client's (writeEnd) or its cap.
            if (record && !windDownOf(capEntries(settledEntries), capNow()).woundDown) {
              if (turn !== firstTurn) data = { ...(goesOnAfter({ cause: "broke_off", words: cliRecord?.cutError() ?? "" }) ? leftToWakes(data, settledEntries) : data), byItself: true };
            }
          } else if (outcome.status !== "completed" && spec.record === "loop" && modelLoginStop(outcome.error?.trim())) {
            // Its host's model login reached a limit of its plan, or needs its person to sign in again: the turn is over, the
            // run is not. It stands as at a person's stop, its summary the code that says why, and a message goes on with it.
            // The error row says the same in the timeline.
            const said = outcome.error!.trim();
            turnFailedLine(spec.adapter.id, said, "the run waits for a message");
            data = { state: "stopped", outcome: "stopped", summary: cutWhole(said, TURN_ERROR_MAX) };
            failedWith = deps.redact(said);
            if (turn !== firstTurn && modelLoginStop(said) === MODEL_LOGIN_FAILURES.planLimit) data = leftToWakes(data, settledEntries);
          } else if (outcome.status !== "completed") {
            // A turn that ended on its harness's own error (a CLI's: a codex run whose MCP door could not be reached) fails
            // the run in those words, bounded; serve redacts a run's summary as it serves it, as every summary. With none,
            // the loop's own words.
            const said = outcome.error?.trim();
            const logged = said
              ?? (spec.record === "loop" || !options.log ? ""
                : refusedForItsWindow(settledEntries as never) ? "the request is over its model's window"
                : piProviderFailureLog(settledEntries, await sessions.read(spec.session.key).catch(() => []), deps.redact) || piEndReason(outcome.reason));
            turnFailedLine(spec.adapter.id, logged, "the run ends failed");
            // Its class: a CLI's turn ended on a limit of its own where its harness reads those words as its refusal of an
            // input over its window (its facts' refusedForItsWindow); on a model service that did not answer where its harness
            // reads them so (its facts' modelNotAnswering); on its model's provider's error where the words start
            // with the HTTP status the model request failed with, in the CLI's envelope (key-refusal.ts providerStatus: the
            // Claude CLI's `API Error: 404`, Codex's `unexpected status 404`), as pi's does; on its host's model login where
            // they start with that login's code (endedOnModelLogin); else on its harness's own error. pi's, on its model's
            // provider's (its last answer's error, the run's error row), or on a limit of its own where that answer is a
            // request its model's window kept from being sent (port-models.ts
            // refusedForItsWindow). Neither limit asked a provider.
            const cause = spec.record === "loop" ? (said && spec.facts?.refusedForItsWindow?.(said) ? "limit" : said && spec.facts?.modelNotAnswering?.(said) ? "model_not_answering" : providerStatus(said) !== undefined ? "model_error" : endedOnModelLogin(said) ? "harness_signin" : "harness_error") : refusedForItsWindow(settledEntries as never) ? "limit" : "model_error";
            data = { state: "failed", summary: said ? cutWhole(said, TURN_ERROR_MAX) : spec.record !== "loop" && piRefused(settledEntries) ? CONTENT_FILTERED : noAnswerEnd(outcome.status), cause };
            // pi's: the newest answer's error, the one the run read serves (store-view.ts endErrorOf), held for the trace.
            if (!said && spec.record !== "loop") modelError = piModelError(settledEntries);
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
            // A blank CLI turn has no message. Its own end takes precedence over an older
            // model message. Pi records a spend clamp on the corresponding session request.
            const cli = spec.record === "loop";
            const blank = cutBlank(settledEntries, cli);
            const latest = cli ? settledEntries.slice(settledEntries.findLastIndex((entry) => entry.kind === KINDS.turnStart) + 1) : settledEntries;
            const stoppedAtLength = cli && blank ? blank : cutOf(latest);
            const answerCut = !cli && stoppedAtLength?.by === "limit" ? cutOf(settledEntries, await sessions.read(spec.session.key)) : stoppedAtLength;
            const cut = answerCut?.by === "cap" ? cutWords(answerCut) : undefined;
            const limitCut = answerCut?.by === "limit" ? answerCut : undefined;
            const answerText = () => lastAnswerText(joinedAnswers(piShaped(settledEntries as unknown as EntryLike[])));
            const blankCut = !cut && blank && !answerText().trim() ? blank : undefined;
            // A cut at the turn's figure never fails the run: it waits, as at any step the figure has no room for.
            const figureCut = answerCut?.by === "cap" ? answerCut : blankCut?.by === "cap" ? blankCut : undefined;
            if (figureCut?.capCut.limit === "turn" && figureNow && !loopStop.snapshot.reason && !deps.signal.aborted) {
              return await parkAtCap(harness, root, gate, turnCutPause(figureNow, await spentAsCapped(), figureCut, await spec.runCap.refusalMoney?.()), "cap");
            }
            // The rows the runner has not handed on yet (its next poll may be half a second away): handed on now, so a
            // message sent while the turn worked is one of the run's turns below, never refused by its end. Bounded: a
            // command that waits on this loop cannot hold its end.
            if (!cut && afterTurn.length === 0 && steeredIn.length === 0 && deps.deliverNow) {
              const { race, clear } = deliveryRace(deps.deliverNow());
              await race;
              clear();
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
            // A turn its session still has open (AdapterSession.owedTurn): the run's end is that turn's, never this one's.
            // Before anything is asked of the model again: its answer may be on its way.
            const owed = cut ? undefined : session?.owedTurn?.();
            if (owed) {
              turn = owed;
              continue;
            }
            // A turn that ended of the model's own accord with no answer (saidNothing: no text after its last call) is none to
            // end on. The model is asked once to go on, in the same session (sendContinue): the turn is over, so every call it
            // made has its result in the history the continue is read with. Only on such a natural stop: not once the run
            // is at its cap (the cap's end, which ends the run as before; one told to wrap up is asked, for its answer alone,
            // while its spend as it reads now leaves room for it, and ends as before when it says nothing again), and not in a run a person or a trigger has
            // written in since its input (someoneWrote: a turn of theirs may show nothing by design); a stop, a cancel, a lost
            // claim, a failed or cut turn never reach here. A run asked once whose turn gives no answer again fails with
            // no answer (cause no_answer), never completed. Read past the narrowing TypeScript did before the delivery.
            const stopNow = loopStop.snapshot.reason as StopReason | undefined;
            // An output retry on the record that this loop did not send and the model never answered (a runner lost
            // between a CLI's record and its send) is sent again below, as before: its turn is not one that said nothing.
            const retryUnsent = !outputRetrySent && outputRetryWritten(settledEntries) && !outputRetried(settledEntries);
            const empty = !retryUnsent && !cut && !limitCut && saidNothing(settledEntries, spec.record === "loop");
            // A turn its terminal stopped (an Esc), as it ended or read again by the claim that woke the run: never asked for more.
            const stopped = heldForClients(settledEntries);
            // At its cap: wound down under the cap it has now (its model told to wrap up, or a call refused: the view's
            // stopped_for "budget", windDownOf), or wrapping up as its spend reads now.
            const atCap = (): Promise<boolean> => (windDownOf(capEntries(settledEntries), capNow()).woundDown ? Promise.resolve(true) : wrapUp().then((words) => words !== undefined));
            // Give a queued user message priority. Only a provider limit can ask for
            // another turn. All requests go through the same spend admission and booking.
            if (limitCut && !retryUnsent && !stopNow && !stopped && !deps.signal.aborted) {
              const id = nextContinuation(settledEntries);
              if (id && !(await atCap()) && !loopStop.snapshot.reason && !deps.signal.aborted) {
                turn = sendContinue(id, cli ? deps.redact(answerText()).slice(-1024) : "");
                continue;
              }
            }
            // A person's message joined the turn: silent again, the run ends as it would have without the question, so what
            // the turn made or said before that message stays its end, and one line says the message has no answer.
            const joined = someoneWrote(settledEntries, true);
            const unanswered = empty && !stopped && stopNow === undefined && !deps.signal.aborted && !someoneWrote(settledEntries);
            // Told to wrap up (or a call refused), the run says so already (windDownOf); only at its cap untold does its
            // end say why it has no answer (NO_ANSWER_AT_CAP).
            const told = unanswered && (askedAndCut || windDownOf(capEntries(settledEntries), capNow()).woundDown);
            const noRoom = unanswered && !told && (await atCap());
            const silent = unanswered && !told && !noRoom;
            // A message or a stop that came while the spend was read goes first (below).
            const answerNow = told && !continueSent && !continueWritten(settledEntries) && (await roomToAnswer()) && !loopStop.snapshot.reason && !deps.signal.aborted && afterTurn.length === 0 && steeredIn.length === 0 && placing.size === 0;
            // A continue on the record whose turn no claim saw end (a runner lost between a CLI's record and its send, or
            // during its turn) is sent by this claim, under the same request id, so it is written once; one whose turn an
            // earlier claim saw end is had (continueRan, read as this claim found the record), answered or not. A run told to
            // wrap up is not sent it again, whoever wrote in it since: it ends as one that said nothing again.
            const unsent = !told && !askedAndCut && !continueSent && stopNow === undefined && !stopped && !deps.signal.aborted && continueWritten(settledEntries) && !continued(settledEntries);
            if (unsent || answerNow || (silent && !continueSent && !continued(settledEntries))) {
              turn = sendContinue(CONTINUE_REQUEST, "", told);
              continue;
            }
            // The output contract: an answer whose last json block misses the agent's output schema is asked again, once,
            // in the same session, never a second time (outputRetried reads the record, so a later claim does not ask
            // either), and not once the run is wrapping up at its cap (the room left is its answer's, and a retry that
            // could not fit would park the run for the retry's sake). The run's result then says why (output_error).
            // Once continuations are exhausted a schema miss is served with why (output_error) beside its cut. No answer is not asked
            // for its json: it has none yet (the continue above asks for the answer).
            const miss = empty || stopped || cut || blankCut || limitCut || spec.outputSchema === undefined || outputRetrySent || outputRetried(settledEntries) ? undefined : outputMiss(answerText(), spec.outputSchema);
            if (miss !== undefined && !(await wrapUp())) {
              turn = sendOutputRetry(miss);
              continue;
            }
            // A message that came while the cap's reads above were awaited (the run reads idle from its turn's end on): the
            // run's next turn, or its steer's answer waited on, as at the turn's end above. Never left for the run's end to
            // refuse after its 202, nor a steer's turn the end does not wait on. A steer still being placed is waited for.
            if (!cut && placing.size > 0) await settlePlacing();
            // A stop or a lost claim that came during those awaits, with a message to go on with: the run ends as at the
            // delivery above, and no turn is sent after the stop. Read past the narrowing TypeScript did before them.
            if (!cut && (afterTurn.length > 0 || steeredIn.length > 0)) {
              const cutBy = loopStop.snapshot.reason as StopReason | undefined;
              if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
              if (cutBy || deps.signal.aborted) return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
            }
            const late = cut ? undefined : afterTurn.shift();
            if (late) {
              turn = sendAfterTurn(gate, late);
              continue;
            }
            const steeredLate = cut ? undefined : steeredIn.shift();
            if (steeredLate !== undefined) {
              turn = record ? cliSteerAnswered(session!, steeredLate) : turnOfRequest(harness, root, steeredLate);
              continue;
            }
            // Clients attached to the session: the run holds for their next message before it ends, once its turn is truly
            // done: after any corrective turn above (a continuation past the output limit, a turn that said nothing, a
            // missed output schema), so a client never waits on one. A stop meanwhile ends it stopped, as above; a message
            // that came during the hold is the run's next turn.
            if (!cut && afterTurn.length === 0 && steeredIn.length === 0 && specNow?.attached) {
              await holdForClients(harness.closed);
              const cutBy = loopStop.snapshot.reason as StopReason | undefined;
              const afterHeld = afterHold({ stop: cutBy, aborted: deps.signal.aborted, closed: heldClosed, fault: fault !== undefined });
              if (afterHeld === "stopped" && cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
              if (afterHeld === "interrupted") return await interrupted(cutBy?.kind ?? (deps.signal.aborted ? "its claim's signal aborted" : "the Session closed"));
              // The session closed under the hold on a kernel fault: a pass again, as a turn's close on one goes (above).
              if (afterHeld === "restart") {
                await closeSession();
                continue passes;
              }
              const held = afterTurn.shift();
              if (held) {
                turn = sendAfterTurn(gate, held);
                continue;
              }
              // A steer whose placing outlasted the wait before the hold (settlePlacing's bound) and landed in it: it ended the
              // hold, and is waited on as the turn's end waits on one.
              const steeredHeld = steeredIn.shift();
              if (steeredHeld !== undefined) {
                turn = record ? cliSteerAnswered(session!, steeredHeld) : turnOfRequest(harness, root, steeredHeld);
                continue;
              }
            }
            // The run closes to messages its end would refuse, unless one waits: that one is handed on now, and is the next turn.
            // A park still to come (idle, a fal job) leaves it open. Bounded: a message the loop cannot take holds no end.
            let waits = false;
            const closed = !cut && !holdIdle && !falDelivery.outstanding;
            for (let tries = 0; closed && deps.closeToMessages && tries < CLOSE_TRIES && !waits && !(await deps.closeToMessages()); tries++) {
              if (deps.deliverNow) {
                const { race, clear } = deliveryRace(deps.deliverNow());
                await race;
                clear();
              }
              if (placing.size > 0) await settlePlacing();
              waits = afterTurn.length > 0 || steeredIn.length > 0;
            }
            if (waits) {
              const cutBy = loopStop.snapshot.reason as StopReason | undefined;
              if (cutBy?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cutBy.cancel), [cutBy.commandId], await cutRows(claim, spec, "stopped"));
              if (cutBy || deps.signal.aborted) return await interrupted(cutBy?.kind ?? "its claim's signal aborted");
              const last = afterTurn.shift();
              turn = last ? sendAfterTurn(gate, last) : record ? cliSteerAnswered(session!, steeredIn.shift()!) : turnOfRequest(harness, root, steeredIn.shift()!);
              continue;
            }
            data = cut ? { state: "failed", summary: cut, cause: "limit", stop: CAP_CUT, ...(answerCut?.outputTokens !== undefined ? { outputTokens: answerCut.outputTokens } : {}) } : stopped && (empty || blankCut) ? { state: "stopped", outcome: "stopped", summary: "the turn was interrupted" } : blankCut ? { state: "failed", summary: cutWords(blankCut), cause: "limit", stop: blankCut.by === "cap" ? CAP_CUT : OUTPUT_LIMIT, ...(blankCut.outputTokens !== undefined ? { outputTokens: blankCut.outputTokens } : {}) } : limitCut ? { state: "ended", stop: OUTPUT_LIMIT, ...(limitCut.outputTokens !== undefined ? { outputTokens: limitCut.outputTokens } : {}) } : silent && !joined ? { state: "failed", summary: NO_ANSWER_WORDS, cause: "no_answer" } : { state: "ended" };
            noAnswerSaid = blankCut ? undefined : noRoom ? NO_ANSWER_AT_CAP : silent && joined && data.state === "ended" && data.stop === undefined ? NO_ANSWER_TO_MESSAGE : undefined;
          }
          break;
        }
        // Nothing to do while held for its clients: no end is written, and the run parks until a message. With a fal job's
        // output still due it parks to collect it instead, as below.
        if (holdIdle && !falDelivery.outstanding && !loopStop.snapshot.reason && !deps.signal.aborted) return await parkIdle(harness, root, gate);
        // No turn is sent after this one: a message from here on waits for the run's end (steer).
        turnsOver = true;
        if (parkOn !== undefined) return await parkOnAsk(harness, root, gate, parkOn);
        const delivering = falDelivery.outstanding && data.state === "ended" && !lookingBack && !feedbackNow && !loopStop.snapshot.reason;
        // A person who holds the run's desktop or phone keeps it (#2134): the run's end, and its computer's release after
        // it, wait for the hand-back or the hold's idle bound, the Timeline saying why. A stop ends the run stopped at
        // once, and a lost claim or a closing runner leaves it for the next claim, as during the end-of-run step.
        if (computerNow) {
          const aborted = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
          // Until the run returns: a steer after the hand-back would start a turn its end then cuts, too.
          handingBack = true;
          const handBack = computerNow.heldAtEnd(Promise.race([stopping, aborted, harness.closed]));
          const personHas = spec.computer?.hold !== undefined && spec.computer.hold.state() !== "agent";
          await restingOn("owner", delivering && personHas ? falDelivery.duringHold(paidUnder, handBack) : handBack, personHas);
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
          const release = heldNow.heldAtEnd(Promise.race([stopping, aborted, harness.closed]));
          const ownerHas = heldNow.state() !== "released";
          const waited = await restingOn("owner", delivering && ownerHas ? falDelivery.duringHold(paidUnder, release) : release, ownerHas);
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted || waited === "cut") return await interrupted(cut?.kind ?? "its claim's signal aborted");
        }
        // What a command answered early left open (its files on their way to the store) is waited for here, before the copy
        // of the look-back and the end's own; a stop meanwhile ends the run stopped, as during the waits above.
        if (await openEnded()) {
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted) return await interrupted(cut?.kind ?? "its claim's signal aborted");
        }
        // A stop or cancel the runner handed on as the turn was failing (it hands rows on as they are written) is taken by
        // this end, which is the stop's own: with the turn's failure the end, its row would be handed on and never taken.
        const spentWait = data.state === "stopped" && data.modelKeySpent !== undefined;
        const failingStop = data.state === "failed" || spentWait ? (loopStop.snapshot.reason as StopReason | undefined) : undefined;
        if (failingStop?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(failingStop.cancel), [failingStop.commandId], await cutRows(claim, spec, "stopped"));
        // The turn is complete. Leave its answer in place while this run collects outstanding files.
        if (delivering && falDelivery.outstanding && !loopStop.snapshot.reason) {
          const wakeAt = await falDelivery.finish(paidUnder, undefined, keepsAtPark());
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted) return await interrupted(cut?.kind ?? "its claim's signal aborted");
          if (wakeAt !== undefined) {
            const stopped = await openEndedAtPark(harness, root, gate);
            if (stopped) return stopped;
            await releaseHost(harness);
            await drainParkAdmissions(bookingPass);
            const keeping = await keepsThroughDelivery(harness, falDelivery.deadline);
            const summary = "Collecting fal output";
            // The release sets parked and wakeAt together. A crash before release leaves a reclaimable run.
            const parked = gate.expect(writesEntry(HOST_PHASE), { run: { summary } });
            parked.catch(() => undefined);
            await harness.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data: { summary, at: now() } }), context);
            await parked;
            // Kept only once the run reads parked: a commit or an expect that failed threw above, and the release lets the
            // computer go as at the run's end, its row with it.
            if (keeping) parkedNow = "delivery";
            gate.seal(new Parked());
            return { state: "parked", wakeAt, again: true, sharesOn: true };
          }
        }
        // Before the job's end is kept, so a reader of the kept end is served its review (x-landed); writeEnd asks again
        // for the ends that never pass here. A look-back and a grade's round end on that kept end.
        if (!lookingBack && !feedbackNow) data = withNotLanded(data, await missedCall(gate));
        // A run waiting on a spent key is not over: no end-of-run step, which would ask with that key and learn from a job
        // it has not finished.
        if (spentWait) return withModelError(await writeEnd(harness, root, gate, data, [], [], failedWith), modelError);
        // The end-of-run step, once, before the end: its rows ride in the end commit. A stop or a lost claim during it
        // writes no end of the job's (a person's stop ends the run stopped; a lost claim leaves it for the next claim).
        // The run's status is how its job's own turn ended (`data`), whatever the step spends after it: learning spend that
        // takes the run past its cap is the learning's (askEndOfRun reads overCap after each of its turns), never the run's.
        // That end is kept before the step's first ask, so a claim that finds its turn open ends the run on it (jobEndKept).
        // Kept with its time: from then on every reader serves it, and the run's end is written at it (writeEnd `keptAt`).
        // The folder is copied before that, so a reader told the run ended is told too of a copy that failed. A stop taken
        // during the copy ends the run stopped, as during the waits above.
        if (!lookingBack && !feedbackNow && spec.endOfRun) {
          // A stop, a shutdown or a lost claim taken meanwhile leaves a copy still moving to the release's own, behind it.
          const room: ReleaseRoom = { extend: () => undefined, leaving: () => loopStop.snapshot.reason !== undefined || deps.signal.aborted };
          for (const copy of spec.lifecycle?.beforeJobEnd ?? [])
            await Promise.resolve(copy(harness, room)).catch((error: unknown) => console.warn(`[runner] the run's folder could not be copied before its look-back: ${said(error)}`));
          const cut = loopStop.snapshot.reason as StopReason | undefined;
          if (cut?.kind === "command") return await writeEnd(harness, root, gate, stopEnd(cut.cancel), [cut.commandId], await cutRows(claim, spec, "stopped"));
          if (cut || deps.signal.aborted) return await interrupted(cut?.kind ?? "its claim's signal aborted");
        }
        if (!lookingBack && !feedbackNow && spec.endOfRun && noAnswerSaid !== undefined && data.state === "ended") {
          // As keepJobEnd keeps it, its line right above it in the same commit.
          const endedAt = now();
          const kept = jobEndEntry(data, failedWith, endedAt, deps);
          const { id } = root;
          await harness.commit(async (tx) => {
            await tx.appendEntry(id, noAnswerEntry(noAnswerSaid, endedAt));
            return tx.appendEntry(id, kept);
          }, context);
          keptAt = endedAt;
        } else if (!lookingBack && !feedbackNow) keptAt = await keepJobEnd(harness, root.id, context, { step: spec.endOfRun, data, failedWith, now, deps });
        // A cut answer (OUTPUT_LIMIT) ends the run on an answer it did not finish: its learning reads it failed, as every
        // route does, so it compiles nothing and counts toward no compile (learn/compile.ts completedRun).
        const step = await endOfRunStep(claim, spec, data.state === "failed" || data.stop === OUTPUT_LIMIT ? "failed" : "completed", overCap, keptAt);
        // A stop or cancel the runner took during the step (one that raced the read refusing it, its row written while the
        // run still read as going on) cuts the look-back alone: the run ends on its job's end, the row taken by that end.
        // A step that runs always has its job's end kept (`keptAt`), so a stop there never ends the run stopped.
        if (step.kind === "stopped") return withModelError(await writeEnd(harness, root, gate, data, [step.commandId], await cutRows(claim, spec, "stopped-looking"), failedWith, keptAt), modelError);
        if (step.kind === "interrupted") return await interrupted(loopStop.snapshot.reason?.kind ?? "its claim's signal aborted");
        return withModelError(await writeEnd(harness, root, gate, data, [], step.also, failedWith, keptAt, noAnswerSaid), modelError);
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
      stopLooking?.();
      claimPhase.move({ type: "cleanup" });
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
      const tool = mcp.current?.catalogOf(call.tool) ?? call.tool;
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
      const off = mcp.current?.refusalOf?.(tool);
      if (off !== undefined) return { deny: off };
      // A CLI bridge's call run again after an attempt that may have been sent: its refusals say so (RAN_UNKNOWN).
      const replayed = call.replayed === true;
      // A nested call the approved card over it named runs on that approval (below): the gate counts it among those that
      // run now (cardedOf), so a tool quota keeps its slot before it runs.
      const specAt = stepNow();
      const given = answered ?? (await spec.gate?.(kernelCall, { ...(replayed ? { replayed } : {}), ran: ranOf, approved: call.nested === true ? cardedOf(spec, tool, call.args) : approvedOf, standing: standingAsk })) ?? "allow";
      part("loop.gate.spec", specAt);
      // An ask with its card's own fields (a learned workflow's MCP actions set to ask, each with its arguments' shape), or
      // with the reason a call its setting allows asks anyway (`because`).
      const shown = typeof given === "object" && "ask" in given ? given.ask : undefined;
      const because = typeof given === "object" && "ask" in given ? given.because : undefined;
      let decision = shown ? ("ask" as const) : (given as Exclude<GateAnswer, { readonly ask: unknown }>);
      // A call nested in a learned_workflow call a person approved, of an MCP action that call's card named (its tool, its
      // arguments as the workflow writes them: learnedCardCovers): its ask is answered by that approval, as the card they
      // saw named it (never one built again now). An ask with a reason the card never showed (`because`: a tool quota's
      // ask, its tool's own) asks for itself, so does one a person was already asked on its own, and so does any other.
      if (call.nested === true && decision === "ask" && because === undefined && learnedCardCovers(await approvedCardOver(call.callId, spec.gate?.askedAs?.(LEARNED_WORKFLOW_TOOL) ?? LEARNED_WORKFLOW_TOOL), tool, call.args) && !(await askStands(call.callId))) decision = "allow";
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
        if (answer.by !== "setting") {
          sandbox(denial("approval_denied", replayed));
          return { deny: deniedText(asked, answer.note) };
        }
      }
      if (typeof decision === "object" || decision === "deny") sandbox(denial("gate_denied", replayed));
      if (typeof decision === "object") return { deny: decision.deny };
      if (decision === "deny") return { deny: setToDenyText(asked, undefined, "server", replayed ? "unknown" : "no") };
      // A call a person was asked about and has not answered, its setting at allow now: the setting answers the ask
      // (allowedBySetting), and the call runs without asking the person again.
      const bySetting = decision === "allow" && !!spec.gate && (await askStands(call.callId));
      // While pi's park waits for the calls already running beside it (siblingsSettled), no new one starts: it is held as the
      // parked call is, its intent never stored, and asked again on the resume. A call a running tool makes is that tool's,
      // let through.
      if (decision === "allow" && !bySetting && claimPhase.parkPending && call.nested !== true) return { park: true };
      if (decision === "allow" && !bySetting) return "allow";
      // The card shows the call's input, and beside it what the gate says the call would do that the person approves too
      // (a learned workflow's MCP actions set to ask: the gate's `ask`).
      const args = cardOf(tool, shown, call.args);
      // The call on the record before its ask (beforeAsk), with the input its model gave it.
      await beforeAsk?.(call);
      // Its price on the card: a catalog tool's (an MCP tool's, a monid endpoint's pinned price), else none.
      const price = mcp.current?.priceOf(tool) ?? null;
      // Marked destructive when the tool is, or when any MCP tool the one allow lets run is (the card's `mcp_calls`, a
      // learned workflow's MCP actions set to ask): that allow takes the second confirm too.
      const destructive = [asked, ...learnedCardTools(shown)].some((name) => mcp.current?.effectOf(name) === "destructive");
      const card = { ...call, tool, args, ...(because !== undefined ? { because } : {}) };
      const answer = bySetting ? await allowedBySetting(card, price, asked) : await answerOf(card, price, asked, destructive);
      if (answer === "park") return { park: true };
      if (answer.approved) return "allow";
      sandbox(denial("approval_denied", replayed));
      return { deny: replayed ? refusedText(asked, answer.note?.trim() ? answer.note : undefined, "unknown") : deniedText(asked, answer.note) };
    };
    return async (call: PreIntentCall, _hookContext: Context): Promise<PreIntentAnswer> => {
      const marking = observation.beginGate(call);
      const at = stepNow();
      const answer = await gated(call, marking ? markOnce : () => {});
      if (marking) {
        markOnce("loop.gate", at);
        if (answer === "allow") observation.gateAllowed();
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

  /** Whether the call `callId` of `tool` with `args` runs on a person's approval: its own (approvedOf), or that of the
   *  learned_workflow call it is nested in, whose approved card covers it (approvedCardOver), which lets it run
   *  (preIntentGate, servedNested). A call that asks for a reason of its own (`reasoned`) runs on its own approval
   *  alone. */
  function cardedOf(spec: AdapterRunSpec, tool: string, args: unknown): (callId: string, reasoned?: boolean) => Promise<boolean> {
    return async (callId, reasoned) => (await approvedOf(callId)) || (reasoned !== true && learnedCardCovers(await approvedCardOver(callId, spec.gate?.askedAs?.(LEARNED_WORKFLOW_TOOL) ?? LEARNED_WORKFLOW_TOOL), tool, args));
  }

  /** The calls of `tool` the run's journal shows now (toolCalls): run to a good end, and every one with a result. Read
   *  over every agent conversation of the run (agentEntriesOf): the root's and each subagent's, so a child's calls count
   *  on the claim after a pause as on the one they ran in. */
  async function ranOf(tool: string | ((name: string, args: unknown) => boolean)): Promise<ToolCalls> {
    return toolCalls(await agentEntriesOf(gate!.journal, context), tool);
  }

  /** A call left without an answer in this pass: one parked from inside its run (a rerun asked again), or one the runner's
   *  stop cut. Held until its signal aborts (the pass ends), then thrown, so nothing of it is answered here. */
  function heldUntilAborted(signal: AbortSignal): Promise<never> {
    return new Promise<never>((_, reject) => {
      if (signal.aborted) return reject(new Error("parked"));
      signal.addEventListener("abort", () => reject(new Error("parked")), { once: true });
    });
  }

  async function reportHeld(session: Harness, conversationId: ConversationId): Promise<void> {
    held?.detach();
    held = undefined;
    if (!liveSaid) return;
    const report = heldReporter(liveSaid.post);
    const observation = (await session.observeDoc(LiveDoc as never, conversationId, {
      advance: (call: { kind: string; value?: unknown; retired?: boolean }) => {
        try {
          if (call.kind === "value") report(call.retired ? undefined : call.value);
        } catch {
          liveSaid.post(() => undefined);
        }
      },
      end: () => undefined,
    } as never, context)) as { value?: unknown; detach(): void } | undefined;
    if (!observation) return;
    held = observation;
    report(observation.value);
  }

  const { endOfRunStep, cutRows, keptOnRoot } = lookBackSteps({
    get harness() { return harness; },
    get context() { return context; },
    get root() { return root; },
    get journal() { return gate?.journal; },
    get record() { return cliRecord; },
    get reason() { return loopStop.snapshot.reason; },
    get signal() { return deps.signal; },
    get stop() { return stopAbort.signal; },
    said, ask: askEndOfRun,
    begin() { claimPhase.move({ type: "look-back" }); },
  });

  /** The end-of-run turn: one more turn through the run's session, its request id one per round of the run (a repeat is
   *  answered from its submission, so a later claim never asks the model again; a follow-up's end is the next `round`,
   *  asked anew), its writes under work/.learning/ refused while it runs. `again`: its re-ask, a request of its own (one
   *  per round too). Aborted at `deadlineMs`. A stop or a lost claim cuts it: it throws, and the step sees why. `over`:
   *  the claim's overCap, read once the turn's booking settled. */
  async function askEndOfRun(claim: Claim, over: () => Promise<string | undefined>, prompt: string, opts: AskOptions): Promise<EndOfRunAnswer> {
    const { deadlineMs, again, round, keep, step } = opts;
    if (!session || !harness || !gate || !root) throw new Error("the run's session is not open");
    const on = harness;
    const modelPass = bookingPass ?? modelPasses.get(gate)!;
    const conversation = root;
    const theSession = session;
    const requestId = reflectRequestId(claim.runId, again === true, round ?? 1, step);
    const theRecord = cliRecord;
    let timer: NodeJS.Timeout | undefined;
    try {
      compiling = opts.origin === "reflect" && /^compile-[1-9]\d*$/.test(step ?? "");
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
      compiling = false;
      clearTimeout(timer);
    }
  }

  /** The reason this run's end waits for a person: its agent was given a tool its output schema names in `x-landed`
   *  (offered this claim, or left out of it for want of its server's credential, or granted by name) and no call landed. A replay or an audit's
   *  shadow (learningChild) makes no outside call to check. */
  async function missedCall(theGate: Gate): Promise<string | undefined> {
    const spec = specNow;
    if (!spec || spec.learningChild || !namesLanded(spec.outputSchema)) return undefined;
    return notLanded(spec.outputSchema, await journalEntries(theGate.journal, context), [...offeredTools, ...(mcp.current?.leftOutTools ?? []), ...(spec.grantedTools ?? [])], (name) => mcp.current?.catalogOf(name));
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
    // A raise from here on waits for the next claim, which it wakes (raise).
    pausing = true;
    const ended = await openEndedBeforePark(on, conversation, theGate);
    if (ended) return ended;
    await pauseAtCap(on, conversation, theGate, data);
    return parkClaim(on, theGate, cause);
  }

  /** The run parked idle (idle-pause.ts): parked in its words in one commit, then its claim released as a park's is. */
  async function parkIdle(on: Harness, conversation: Conversation, theGate: Gate): Promise<LoopEnd> {
    const ended = await openEndedBeforePark(on, conversation, theGate);
    if (ended) return ended;
    // Parked for a message left for the next claim, its clients are not told it paused: they would wait for a person.
    if (!leftForNextTurn) specNow?.attached?.pausing?.();
    const summary = IDLE_PAUSED_WORDS;
    const takesWakes = opensToWakes(await entriesOf(theGate.journal, conversation.id, context));
    const parked = theGate.expect(writesEntry(HOST_PHASE, (data) => data.summary === summary), { run: { state: "parked", summary } });
    parked.catch(() => undefined);
    await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data: { summary, at: now(), ...(takesWakes ? { takesWakes } : {}) } }), context);
    await parked;
    return parkClaim(on, theGate, "idle");
  }

  /** The run parked again at the pause it was woken from, which no raise of this claim answered: nothing is written (its
   *  budget entry and the row's words stand), and the release parks the row again (LoopEnd `again`). */
  async function parkAgain(on: Harness, theGate: Gate): Promise<LoopEnd> {
    closeParkAdmission(theGate);
    const end = await parkClaim(on, theGate, "cap");
    return end.state === "parked" ? { ...end, again: true } : end;
  }

  /** Before an end or a park lets the tool host go: waits for what a call answered early left open (HostLifecycle
   *  .beforeEnd). A stop, a shutdown or a lost claim, there already or taken meanwhile, is not kept waiting. Whether it
   *  waited. */
  async function openEnded(): Promise<boolean> {
    const waits = specNow?.lifecycle?.beforeEnd ?? [];
    if (waits.length === 0 || loopStop.snapshot.reason || deps.signal.aborted) return false;
    let cut = (): void => {};
    const aborted = new Promise<void>((resolve) => void (cut = resolve));
    deps.signal.addEventListener("abort", cut, { once: true });
    // One that fails (the run's channel gone) has nothing left to wait for.
    await Promise.race([stopping, aborted, Promise.allSettled(waits.map((wait) => wait()))]);
    deps.signal.removeEventListener("abort", cut);
    return true;
  }

  /** openEnded before a park's own words are written, so that a run is never read as parked while files of its last command
   *  are still on their way to the store. No message is placed from here on: its row stays untaken and is the resume's. A
   *  stop taken meanwhile ends the run stopped; a shutdown or a lost claim leaves the run, not parked yet, to the next
   *  claim, as during the waits before an end. Undefined: the run parks. */
  async function openEndedBeforePark(on: Harness, conversation: Conversation, theGate: Gate): Promise<LoopEnd | undefined> {
    parkingOnAsk();
    if (!(await openEnded())) return undefined;
    const cut = loopStop.snapshot.reason as StopReason | undefined;
    if (cut?.kind === "command") return writeEnd(on, conversation, theGate, stopEnd(cut.cancel), [cut.commandId], specNow && claimNow ? await cutRows(claimNow, specNow, "stopped") : []);
    return cut || deps.signal.aborted ? interrupted(cut?.kind ?? "its claim's signal aborted") : undefined;
  }

  /** openEnded before the pause of a turn whose request the cap refused. Whether the pause is to be written: not after a
   *  person's stop taken in this wait, which ends the run once the turn is over. */
  async function openEndedAtPause(): Promise<boolean> {
    const before = askParking;
    parkingOnAsk();
    const waited = await openEnded();
    askParking = before;
    return !waited || (loopStop.snapshot.reason as StopReason | undefined)?.kind !== "command";
  }

  /** openEnded before the release of a run that reads parked already: a person's stop taken meanwhile ends the run stopped,
   *  in this claim (the end); parked with its stop untaken, it would be claimed again only to end then. */
  async function openEndedAtPark(on: Harness, conversation: Conversation, theGate: Gate): Promise<LoopEnd | undefined> {
    if (!(await openEnded())) return undefined;
    const cut = loopStop.snapshot.reason as StopReason | undefined;
    if (cut?.kind !== "command") return undefined;
    return writeEnd(on, conversation, theGate, stopEnd(cut.cancel), [cut.commandId], specNow && claimNow ? await cutRows(claimNow, specNow, "stopped") : []);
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
    await sayCut();
    const stopped = root && (await openEndedAtPark(on, root, theGate));
    if (stopped) return stopped;
    await releaseHost(on);
    await drainParkAdmissions(modelPass);
    await keepAtPark(on, cause);
    await cliRecord?.flushChildren();
    theGate.seal(new Parked());
    // No message resumes a run at its cap, nor one waiting on an approval: the session holds the asked call, so the row
    // stays untaken, and would wake the run again at once. (A person's own message there is a deny: runs-over-store.)
    const messagesWait = cause === "cap" || cause === "refusal" || cause === "approval";
    return { state: "parked", ...(messagesWait ? { messagesWait: true as const } : {}), ...(cause === "answer" || cause === "idle" ? { forMessage: true as const } : {}) };
  }

  /** At a park for `cause`, before its seal: a pass whose spec keeps its computer (AdapterRunSpec.keptWords) has it kept
   *  for the resume at its release (closeSession), once the run's timeline says so; its owner's
   *  live view is closed saying the cause. The keep's row is written first (AdapterRunSpec.keep), under the claim's
   *  fence: a park that keeps nothing (another runner's row still there, a write that failed, a claim that lost the run
   *  and so writes nothing) says nothing of a keep, and its computer goes as at
   *  the run's end. A commit that fails (the fence's refusal: a lost claim, whose run a later claim may hold already)
   *  keeps nothing either: the computer goes as at the run's end, and its row with it. */
  async function keepAtPark(on: Harness, cause: ParkCause): Promise<void> {
    const summary = specNow?.keptWords?.();
    if (!summary) return;
    const keep = specNow?.keep;
    if (keep && !(await keep(undefined, on).catch(() => false))) return;
    parkedNow = await on.commit((tx) => tx.appendEntry(ROOT_CONVERSATION_ID, { kind: HOST_PHASE, data: { summary, at: Date.now(), tells: "computer_held" satisfies HostStep } as unknown as JsonValue }), context).then(() => cause, () => undefined);
  }

  /** At a park to collect a fal job's output (FalDelivery.finish answered a wake): whether the run's computer is kept for
   *  that wake, as a park for a person keeps it (keepAtPark), so each wake takes the same one back instead of making it
   *  again. Only a computer the pass keeps (`keptWords`: a desktop, a phone or a sandbox already made; a lazy sandbox not
   *  made yet keeps nothing, and none is made for it), its row written under the claim's fence (`keep`: a lost claim's
   *  write is refused, another runner's row is never written over). No words of its own on the timeline: the run's
   *  "Collecting fal output" stands, every wake. The kept time between claims is metered as FAL_KEPT_GAPS says. Kept no
   *  later than the delivery's `deadline` (its first pending answer's wait): a re-park near the end never keeps it past
   *  that, whenever the last wake comes, or if it never does. */
  async function keepsThroughDelivery(on: Harness, deadline: number | undefined): Promise<boolean> {
    if (!keepsAtPark()) return false;
    const keep = specNow?.keep;
    // The deadline as it stands, on this host's clock (FalDelivery's `now`): what is left of it is reckoned where the row
    // is written, after its own awaits (computer-for-claim.ts keepRow), never a span taken here and added there later.
    return !keep || (await keep(deadline, on).catch(() => false));
  }

  /** Whether a park keeps the run's computer (`keptWords`), for FalDelivery.finish's `lastEnds`. */
  function keepsAtPark(): boolean {
    return Boolean(specNow?.keptWords?.());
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
   *  (the store refuses one still waiting: RunPatch.keepsEnd).
   *  `noAnswerSaid`: why the end has no answer (NO_ANSWER_AT_CAP, NO_ANSWER_TO_MESSAGE): said right above it, unless a stop
   *  made the end its own, or the kept end's commit said it already. */
  async function writeEnd(on: Harness, conversation: Conversation, theGate: Gate, base: EndData, take: readonly number[], also: readonly AlsoRow[] = [], failedWith?: string, keptAt?: number, noAnswerSaid?: string): Promise<LoopEnd> {
    admissionClosed ??= new AdmissionClosed("the run ended before the request could be sent");
    const modelPass = bookingPass ?? modelPasses.get(theGate)!;
    // A person's stop of a run that holds its computer ends its agent, not the hold (computer-held.ts): the end, and the
    // computer's release after it, wait for the owner's release or the hold's lapse, the owner's calls still answered.
    // A cancel, a lost claim or a shutdown meanwhile ends the wait; a cancel's end is then the run's, taking both rows.
    const stop = loopStop.snapshot.reason;
    if (stop?.kind === "command" && stopControl.keptAtStop && take.includes(stop.commandId) && heldNow && heldNow.state() !== "released" && !theGate.sealed) {
      const aborted = new Promise<void>((resolve) => (deps.signal.aborted ? resolve() : deps.signal.addEventListener("abort", () => resolve(), { once: true })));
      handingBack = true;
      await heldNow.heldAtEnd(Promise.race([heldCut, aborted, on.closed]), heldWords.stopped(heldNow.minutes));
      const later = loopStop.snapshot.escalation;
      if (later?.kind === "command" && later.cancel) {
        if (keptAt === undefined) base = { ...base, ...stopEnd(true) };
        take = [...take, later.commandId];
      }
    }
    const cutCalls = commands.liveCalls > 0;
    callsEnd.abort(new Error("the run ended before the call did"));
    // The end is the run's release: nothing of this claim lands after it, so the tool host is let go first (its writes in
    // their own commits, the end's patch reading the cost they book), and its requests' bookings come first. Its
    // computers' meters stop ticking now, their settle left for after the project capture (settleHost, below).
    if (!theGate.sealed) await openEnded();
    await releaseHost(on, { end: true, cancelled: base.outcome === "cancelled" });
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
        // Abort asks the bounded backend operations to stop; it is not evidence that they stopped. The capture is
        // waited for through its cleanup up to its time and CAPTURE_ABORT_MARGIN_MS more; one whose backend ignores
        // cancellation is left behind and the project is uncertain: its late answer is dropped, never a published
        // candidate, and it never holds the end, the claim or the computer's metered time.
        projectCheckpoint = cutCalls ? project.uncertain() : await answeredByAbort(project.capture(signal), signal, CAPTURE_ABORT_MARGIN_MS);
        signal.throwIfAborted();
      } catch { projectCheckpoint = project.uncertain(); }
    }
    const written = async (record: CliRecord) => {
      const { race, timer } = settleRace(Promise.race([record.written(), on.closed.catch(() => undefined)]), specNow?.stopSettleMs ?? STOP_SETTLE_MS);
      await race;
      clearTimeout(timer);
    };
    // The pull request's checkout goes before the end is committed: a run that reads final never still holds its code.
    // The checkout's teardown also kills background processes. Let a completed
    // turn reserve its computer first, once the late stop has been read.
    const deferred = base.state === "ended" && !!specNow?.keepCommands;
    const endPrograms = async () => {
      await specNow?.endCheckout?.();
      await specNow?.afterCommands?.(on);
    };
    if (!deferred) await endPrograms();
    // A CLI's own session goes before the end is committed, as its checkout does: the end lets the claim go (an ending
    // patch clears its runner), and a message sent the moment the run reads ended reopens it onto a new session on the
    // same thread, never beside this one still closing. Closed before the end's patch and its late stop are read, so a
    // stop that comes while it closes is this end's; what its close writes (a turn it halts) lands above the end.
    if (cliRecord) {
      await closeCliSession();
      // The last words of a turn a stop cut may still wait behind an earlier write of the record: the end goes after them.
      // Bounded as a stop's settle is, and over with the Session: past that the end is asked for without them.
      await written(cliRecord);
    }
    // Each computer's time booked up to now, the project capture's and the checkout's and session's close included,
    // before the end's patch reads the cost (releaseHost's `end` left it owed).
    await settleHost(on);
    // The amendment and the end share a writer. Waiting inside the end's
    // commit would put the charge behind the very commit waiting for it.
    if (specNow?.runCap?.drainReports) await reports.finish();
    // The runner's ledger of the claim's paid steps written (LoopDeps.ledgerSettled), its settles and the amendments above
    // among them, before the late stop below is read: a stop that comes while those writes land is this end's, never
    // refused as an ended run's. The end's own commit still waits for anything left (run-child-host.ts journalTarget),
    // with nothing to wait for then. An answer that never comes is no end's: the end goes on.
    if (deps.ledgerSettled) {
      // Bounded here too, a second past the runner's own bound: a channel that never answers holds no end.
      let unanswered: NodeJS.Timeout | undefined;
      await Promise.race([
        deps.ledgerSettled().catch(() => undefined),
        new Promise<void>((resolve) => {
          unanswered = setTimeout(resolve, (deps.releaseMarginMs ?? RELEASE_MARGIN_MS) + 1_000);
          unanswered.unref?.();
        }),
      ]).finally(() => clearTimeout(unanswered));
    }
    await deps.drainModelReports?.();
    const { patch, repair } = await endPatchOf(base);
    // An unresolved admission can leave a request record after the cost read. Its durable booking decides the cost.
    const { costUsd, costUpperBound } = admissionsComplete ? patch : { costUsd: null, costUpperBound: false };
    // What a cancel, this one or one that comes while the run waits, names as not answered. Read before the late stop is
    // looked for, so no stop comes between that look and the end; a late stop's own list is read after it.
    // The sub-agents at work are listed ahead of it: one that only stops because it was cut says so while this reads.
    let atWork: ReturnType<CliRecord["cutChildren"]> = [];
    const notAnswered = async () => {
      atWork = cliRecord?.cutChildren() ?? [];
      return unansweredMessages(theGate.journal, conversation.id, await messageEntries(theGate.journal, context), context);
    };
    const held = base.state === "stopped" ? await notAnswered() : undefined;
    // Read ahead of the late stop's look, as every read of this end's is.
    const missed = await missedCall(theGate);
    // A person's stop that came while the end waited (its host's release, its bookings, its patch's reads, up to
    // END_PATCH_MS on a busy store) is this end's, as a stop during any earlier await of the end path is: the run ends
    // stopped and the end takes its row, never written completed with the stop left to be refused (refuseLeftovers).
    // Set by stop() during those awaits: read past the narrowing TypeScript did before them.
    const late = loopStop.snapshot.reason as StopReason | undefined;
    const lateStop = late?.kind === "command" && !take.includes(late.commandId) ? late : undefined;
    if (lateStop) take = [...take, lateStop.commandId];
    // An end that keeps the job's takes it too, and stays the job's.
    let data: EndData = { ...base, ...(projectCheckpoint ? { projectCheckpoint } : {}), ...(patch.outcome !== undefined ? { outcome: patch.outcome } : {}), ...(costUsd !== undefined ? { costUsd, ...(costUpperBound ? { costUpperBound: true } : {}) } : {}), ...(patch.metrics !== undefined ? { metrics: patch.metrics } : {}), ...(lateStop && keptAt === undefined ? { ...stopEnd(lateStop.cancel), modelKeySpent: undefined } : {}) };
    data = withNotLanded(data, missed);
    if (data.state === "stopped") {
      const list = held ?? (await notAnswered());
      if (list.length) data = { ...data, unanswered: list };
    }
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
    const unfinished = byPerson ? withdrawnAnswers(await entriesOf(theGate.journal, conversation.id, context), isoNow(), loopStop.snapshot.reason?.kind === "command" && loopStop.snapshot.reason.cancel ? "canceled" : "withdrawn") : [];
    // A CLI's call on the record from its gate and never sent (parked, or its runner gone before its send): its record ends
    // with the run's, in the same commit, saying it was not run (never interrupted: it never left). pi's nested calls
    // (nestedGate) are on a record of their own, read here from the journal: a stop can end a parked run before this claim
    // opened a session.
    const ends = cliRecord ?? (await openCliRecord(on, theGate.journal, context, now, undefined, true));
    // A sub-agent's call that finished has its end on that sub-agent's conversation: it keeps its allow too.
    const withdrawn = unfinished.filter(({ callId, superseded }) => !superseded || (ends.endOf(callId)?.status ?? "interrupted") === "interrupted");
    const recordEnds = ends.unsentParked();
    const notRun = data.state === "stopped" ? STOPPED_WHILE_WAITING : ENDED_WHILE_WAITING;
    // A CLI's call still open when the run ends: nothing will end it now (a stop that cut it while it ran, a stop while its
    // call waited, a crash whose next drive never resumed its CLI's thread), so it ends with the run, interrupted, in the
    // end's commit: nothing of the stopped turn lands after the end. One that only nests calls (a harness's own: Codex's
    // `exec`) ends after the rows of its calls (their withdrawals above it in this commit); its own end on its way is
    // written first. Marked `withRun`: a park or a stop failed nothing, so its row reads interrupted, never failed.
    while (ownWrites.size > 0) await Promise.allSettled([...ownWrites]);
    // So is a sub-agent's word on its way: one that has just said it rests is not among those still working.
    await written(ends);
    if (data.state === "stopped") await answersRecorded();
    const cutOpen = ends.openCalls();
    const running = ends.cutChildren();
    const cutChildren = [...running, ...atWork.filter(({ id }) => !running.some((child) => child.id === id))];
    /** A stop or a cancel of the run ends it here, so what this end cuts, it cut. */
    const { reason: endedOn } = loopStop.snapshot;
    const cutByAsk = data.state === "stopped" && endedOn?.kind === "command";
    if (cutByAsk) data = { ...data, stopped: true, ...(stoppedByPerson(data) && !endedOn.notByPerson ? { byPerson: true } : {}) };
    if ((data.brokeOff || data.byItself) && (late?.kind === "command" || pressedNow())) data = { ...data, brokeOff: undefined, byItself: undefined };
    if (deferred) {
      let kept = false;
      if (data.state === "ended" && !data.stop && loopStop.snapshot.reason?.kind !== "command" && specNow?.keepCommands && !deps.signal.aborted) {
        const background = backgroundIn(await entriesOf(theGate.journal, conversation.id, context));
        if (background.started) kept = await specNow.keepCommands([...background.told, ...background.stopped.keys()]).catch(() => false);
      }
      if (!kept) await endPrograms();
    }
    const ended = theGate.expect(writesEntry(KINDS.end), { run, ...(also.length ? { also } : {}), ...(take.length ? { take } : {}) });
    // A seal while the end is committed fails it before it is awaited: handled here, read by the await below.
    ended.catch(() => undefined);
    try {
      await on.commit(async (tx) => {
        // Asked in the end's own commit, ahead of its writes: a message placed until then is on the record.
        if (cutByAsk && !cliRecord && stoppedByPerson(data) && !(await restsAtPause(tx, context))) data = { ...data, atWork: true };
        for (const answer of withdrawn) await tx.appendEntry(conversation.id, { kind: KINDS.answer, data: answer as unknown as JsonValue });
        for (const callId of recordEnds) await tx.appendEntry(ends.conversationOf(callId), { kind: KINDS.callEnd, data: { callId, status: "refused", output: notRun, at: now() } as unknown as JsonValue });
        for (const callId of cutOpen) await tx.appendEntry(ends.conversationOf(callId), { kind: KINDS.callEnd, data: { callId, status: "interrupted", withRun: true, ...(cutByAsk && ends.startedHere(callId) ? { stopped: true } : {}), at: now() } as unknown as JsonValue });
        // Only a claim that had its session open saw them at work: else they are what a lost process left.
        for (const facts of cutChildren) await tx.appendEntry(conversation.id, { kind: KINDS.child, data: { ...facts, ...(cutByAsk && cliRecord ? { stopped: true } : {}) } as unknown as JsonValue });
        // A turn the run ends while it is open (a stop or cancel cut it, or the run failed in it) ends with the run.
        // `byPerson` only where this claim had its record open: what an earlier claim left of a turn may be its whole answer.
        const givenBack = data.state === "stopped" ? stopLeaves() : [];
        if (ends.openTurn()) await tx.appendEntry(conversation.id, { kind: KINDS.turnEnd, data: { status: data.state === "failed" ? "failed" : data.state === "stopped" ? "interrupted" : "completed", stop: null, ...(cliRecord && data.state === "stopped" && loopStop.snapshot.reason?.kind === "command" ? { byPerson: true, ...(loopStop.snapshot.reason.notByPerson ? { byOthers: true } : {}) } : {}), ...(givenBack.length ? { givenBack } : {}) } as unknown as JsonValue });
        // A turn the run's end cut before it could end in its error says it here, once.
        const cutError = cliRecord?.cutError();
        const why = failedWith ?? (cutError === undefined ? undefined : cutWhole(deps.redact(cutError), TURN_ERROR_MAX));
        // Its class only where the run's own error says it: a moderated run's, say, has a code of its own.
        const cause = data.state === "failed" && saysCause(errorOfRow(data.summary ?? null, data.stop, data.cause)) ? data.cause : undefined;
        if (why !== undefined) await tx.appendEntry(conversation.id, { kind: PI_ASSISTANT, model: [cliErrorAnswer(specNow?.adapter.id ?? "cli", why, now(), cause)] as never });
        if (noAnswerSaid !== undefined && keptAt === undefined && data.state === "ended") await tx.appendEntry(conversation.id, noAnswerEntry(noAnswerSaid, now()));
        const endedBackground = specNow?.backgroundEnded?.() ?? 0;
        if (endedBackground > 0) await tx.appendEntry(conversation.id, endedBackgroundEntry(endedBackground, keptAt ?? now()));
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
      const finished = observation.traced(claim);
      stopControl.move({ type: "attach", settled: finished });
      return finished;
    },
    async command(command) {
      // A command row resumes a loop that may have sat past a token's life: its MCP credentials are made fresh again
      // before its next model request.
      if (command.kind === "steer" || command.kind === "approve" || command.kind === "deny" || command.kind === "raise") {
        mcp.markStale();
        // The run's own model key, read again from its launch before the command reaches the session: the message's key
        // was written with its command row, so the next request's credential (which the model proxy reads before its
        // beforeRequest hook) is the message's, a first key or a replacement. Fail-closed: a read that keeps failing
        // throws here, before the command is taken, so the runner delivers it again at its next poll and the session
        // never runs the message on the key held before it.
        await specNow?.modelKey?.fresh();
      }
      // Delivery records a refusal before handing over the next row of this claim. It may carry
      // no figure of its own, so restore the last surviving one before placing that row.
      if (lastFigureCommand !== undefined && gate && !gate.sealed && root) {
        const previous = lastFigureCommand;
        const rows = await readFigures();
        if (rows.some((row) => row.id === previous && row.refused)) {
          figureNow = turnFigureOf(capEntries(await entriesOf(gate.journal, root.id, context)));
        }
        lastFigureCommand = undefined;
      }
      // What the row says the turn may cost is kept before anything reads the row (takeFigure).
      const said = command.body as Record<string, unknown> | null | undefined;
      const hasFigure = (command.kind === "steer" || command.kind === "deny" || command.kind === "raise") && typeof said === "object" && said !== null && TURN_FIGURE_FIELD in said;
      let claimFigures: ClaimFigures | undefined;
      if (hasFigure) {
        await readyOrOver();
        // The pause is visible before the refused turn finishes. Leave both the message and its figure (null
        // clears it) for the waking claim. Taking either here can leave a parked run with no message to wake it.
        if (pausing && command.kind === "steer") return { later: "the run is parking at its cap: the message opens the next turn" };
        if (command.kind === "steer" && (claimPhase.reflecting || handingBack)) return { later: "the run is ending: the message opens the next turn" };
        const usd = said[TURN_FIGURE_FIELD];
        lastFigureCommand = command.id;
        if (gate && !gate.sealed && command.id !== undefined) claimFigures = await takeFigure?.({ id: command.id, kind: command.kind, usd: typeof usd === "number" ? usd : null });
      }
      const finish = (outcome: CommandOutcome): CommandOutcome => {
        if (claimFigures && "refused" in outcome) {
          refusedHere.add(command.id);
          figureNow = turnFigureOf(capEntries(claimFigures));
        }
        return outcome;
      };
      if (command.kind === "steer") {
        const outcome = finish(await steer(command));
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
        let waits = await waitsFor(approval);
        // A message that declines the call may bring files too: they go in first, then the call is looked at again.
        if (waits === true && messageFileIds(command).length) {
          const filed = await withFiles(command);
          if (!("command" in filed)) return finish(filed);
          command = filed.command;
          waits = await waitsFor(approval);
        }
        if (waits === "later") return { later: "the run is parking or ending: the answer waits for its next claim" };
        if (!waits) {
          refusals += 1;
          wakeInbox();
          return finish({ refused: `no call of this run waits for approval ${JSON.stringify(approval ?? "")}` });
        }
        inbox.push(sayPersonDay(command, specNow?.runDays?.()));
        wakeInbox();
        return { taken: true };
      }
      if (command.kind === "raise") return finish(await raise(command));
      if (command.kind === HAND_BACK) return handBack(command);
      if (isComputerCommand(command)) return computerCommand(command);
      if (isHeldCommand(command)) return heldCommand(command);
      if (command.kind === COMPUTER_CALL) return channelCommand(command);
      // A pause is a workflow run's: an agentic run's turn is stopped instead, in main's words (runs.ts pause).
      if (command.kind === "pause" || command.kind === "resume") return { refused: AGENTIC_PAUSE_REFUSED };
      return { refused: `an adapter loop takes no ${command.kind} command` };
    },
    opened: () => claimPhase.isOpen,
    keepsComputer: keeps,
    async stop(reason) {
      stopControl.move({ type: "stop", reason });
      await loopStop.snapshot.settled?.catch(() => undefined);
    },
    closing() {
      stopControl.move({ type: "closing" });
    },
  };
}

export { Parked };
