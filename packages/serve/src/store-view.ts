import { commandState, missedCopy } from "./workspace/command-watch.js";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import {cliPolicyOf} from "./sdk/runs.js";
// A run's served view, built from the one store (design 2.1): the same object GET /runs/{id} answered from the per-run
// files, now composed from the store's row (store-reads/runs.ts), its journal (store-reads/journal.ts) and its learning end
// (store-reads/learning.ts), fed through the run view's pure functions (run-view.ts) so the figures and words a person or a
// model sees do not change. runs.ts still answers the API from files; this is the store-backed path the server cut switches
// onto. viewOverStore answers the run read, summaryOverStore the run list, momentOverStore the one acceptance each act reads.
import { offeredTo, offersLive } from "./device-answers.js";
import { launchNow } from "./given-untold.js";
import { type Offer, STAYING } from "./device-kinds/index.js";
import { FILES_INCOMPLETE, filesUnfinished } from "./earlier-run.js";
import { showsPlace } from "./given-place.js";
import { ASK_TOOL } from "./tools.js";
import { restTakesWakes } from "./going-on.js";
import { idlePaused } from "./idle-pause.js";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { budgetStopOf, cutTurnRowOf, keptFailureCause, loginStopOf, planLimitBody, recordedCapRow, rootModelError, showsCapAnswer, type StopEvidence, stopEvidenceOf, wentOnFrom, withFailureReason } from "./end-evidence.js";
import { CAPS, type EntryLike, HOST_PHASE, isMessageRow, rootAnswerRow, type TimelineEvent } from "./timeline/index.js";
import { runLink } from "./console-links.js";
import { redacted, redactedAnswer, redactedOutput, redactedOutputWhole, withoutLoopback } from "./key-refusal.js";
import { structuredAnswer } from "./answer-json.js";
import { isObject } from "./validate.js";
import { currentLearning, holdsForOk, type ItemStatus, type Learning, learningView, LEARNING_LABEL, secretsShown, shortOf, type Shown } from "./learning.js";
import { said } from "./learning-words.js";
import { COMPUTER_UNAVAILABLE_CODE } from "./computer-lost.js";
import { errorOfRow, noComputerStop } from "./run-failure.js";
import { mediaRunError } from "./runner/media-failure.js";
import { cutAnswerEnd, cutNote, isNoAnswerEnd, OUTPUT_LIMIT, RELEASE_MARGIN_MS } from "./runner/loop-contract.js";
import { launchOf } from "./handed-values.js";
import { limitsAfterRaisesOf, limitsBody, limitsNowOf, rateOfLimits } from "./run-limits.js";
import { turnRate } from "./turn-rates.js";
import { webRankingOf } from "./tool-plane.js";
import { modelPayerOf } from "./model-access-move.js";
import { GO_HOST_LOGIN } from "./opencode-go.js";
import type { PlanLimit } from "@parcha/agentrun-kernel";
import { learningStartOf, RUN_TITLE_CHARS, type RunLaunch, seedFailed } from "./run-launch.js";
import { forgetGraphReceipts } from "./graph-view.js";
import { forgetKeptAnswers } from "./kept-answers.js";
import { forgetPersonText, PERSON_CUT, personClean, titleHeadHeld } from "./person-text.js";
import {
  momentOf,
  type Pending,
  pendingOf,
  stoppedTurn,
  type RunFacts,
  type RunMoment,
  type RunView,
  type RunViewMeta,
  type SignInReader,
  type Status,
  type WaitsFor,
  approvalOf,
  asksOf,
  answersOf,
  activePauseOf,
  budgetOf,
  stoppedAtCapOf,
  browserPending,
  type ComputerAsk,
  computerPending,
  redactorOf,
  servedRunErrorWith,
  servedReviewWith,
  statusOf,
  WITHHELD_SIGN_IN,
  WITHHELD_TITLE,
  costWordsOfView,
  freeOf,
  stopAsked,
  usersOf,
  withAsks,
  withApprovalRows,
  windDownOf,
  paidCallsRefusedOf,
  folderSyncFailedOf,
} from "./run-view.js";
import { isTerminalStatus } from "./run-status.js";
import { reflects, type Reflect } from "./reflect-range.js";
import { billAtBound, computeCovered, gapPricedEntries, includeOperatorDecisions, infraUsdOf, paidForCost, retriesPriced, usageLinesOf, unpricedPaidCalls, receiptProjection, usageReports, withoutAbsorbed, withoutModelKeyed, type OperatorOverlap, displayReceipts, mayHaveRedelivered, redirectPricesGap, reportedEntries } from "./run-usage.js";
import type { ReceiptReports } from "./runner/runner-ledger.js";
import { readReceiptReports } from "./runner/end-reports.js";
import { operatorDecisions } from "./runner/jev-allowance.js";
import { overCapMessage, SPEND_CAP_REACHED } from "@parcha/agentrun-kernel/kernel/cap";
import { idleBooking, inFlightBooking } from "./store-reads/cap.js";
import { booksDecisions, decisionsOverStore, parallelChargedDecisions, receiptIdOf } from "./store-reads/decisions.js";
import { allowancesUsedOf, type BookedSpend, bookedDecisionsOf, bookedSpend, cliModelWorked, type CostBasis, type CostWords, costBasisOf, costWordsOf, endCostOf, endCutsOf, type RunCost, runCostOf, storedBasisOf } from "./runner/metrics.js";
import { journalEmpty, journalRecords, recordOf, sessionEntriesOf } from "./runner/journal-reader.js";
import { capNowOf, type EndData, HELD_FOR_CLIENTS, HOLD_TURN, KINDS, loweringOf, figuresFor, TURN_FIGURE_FIELD, paneBudgetNowOf, PANE_TURN, planLimitNowOf, toolCalls } from "./runner/journal-kinds.js";
import { type FailureCause, isFailureCause } from "./runner/failure-cause.js";
import { olderComputerKeyOf } from "./store/older-computer-key.js";
import { computerWaitOf } from "./runner/computer-journal.js";
import { agentEntriesOf } from "./runner/loop.js";
import { builtinHarness } from "./harness-table.js";
import { wireName } from "./catalog.js";
import { mcpToolName } from "./tool-names.js";
import { heldAs, nameMapOf, pinnedEffect, settingsKeyOf, shellToolOf } from "./tool-gate.js";
import { quotaCovers, quotaKeysOf, quotasView } from "./tool-quotas.js";
import { laidOf, pathViewOf, type RunAllIn, runAllInOf, runLearningEnd, runOwnOverStore, usedOnly } from "./store-reads/learning.js";
import { inReflect, reflectRanges } from "./runner/end-of-run.js";
import { correctionCount } from "./learn/corrections.js";
import { FIRST_READ_CHARS, FirstReadUnserved, inputWholeOffLoop } from "./first-read-pool.js";
import { ScrubFailed, wholeUnder } from "./first-read.js";
import { answerBudget, childRow, CUT_ENTRY, forgetServedAnswers, isCliRecord, LIGHT_JOURNAL, lightJournalOf, reflectOf, rowCutsOnce, servedSince, runTimeline, wholeAnswerFor, wholeAnswers, wholeOfRecords, withoutFeedbackRounds, paneReadsAhead, SERVED_JOURNAL } from "./store-reads/journal.js";
import type { EndedBuildSteps } from "./ended-builds.js";
import { buildsOutside, outsideSnapshot, readAheadSaid } from "./read-ahead.js";
import { costOfRun, type RunReadState, readRun, readRunReads, runReadState } from "./store-reads/runs.js";
import { feedbackOf, type KeptEnd, keptEndOf } from "./runner/feedback-round.js";
import type { MadeAt } from "./token-made.js";
import { CutNotReadYet, type RunCut, runCutValues, runErrorWordsOf, underCut } from "./run-cut.js";
import { RowCutUnserved } from "./row-cut-pool.js";
import { Turns } from "./turns.js";
import { harnessOfBody } from "./harness.js";
import { LOGIN_HARNESS } from "./claude-login.js";
import { browserAsk as browserAskOf, BROWSER_HANDOVER_KIND } from "./browser-commands.js";
import { computerAsk as computerAskOf, COMPUTER_HANDOVER_KIND, holdFinishingIn } from "./computer-commands.js";
import { heldIn } from "./computer-held.js";
import type { PendingAsk } from "./browser-person.js";
import { approvalsOf, type Approvals } from "./approvals.js";
import { type Command, FINAL_STATES, type KeptListing, lastMessageId, type RunListing, type RunRow, stopHolds, stoppedByPerson, type Store, TOLD_AT_NEXT_OPENING } from "./store/store.js";
import { LISTING_HELD, LISTING_KEYED } from "./store/schema.js";
import { createHash } from "node:crypto";
import { type RecordingView, shownRecordings } from "./run-recordings.js";
import { workflowReport, type WorkflowBody } from "./workflow-run.js";
import { stoppedAtComputer, stoppedByTeam } from "./team.js";
import { byHostAlone, pausedFor as pausedForOf, stopsStanding } from "./host-pause.js";
import { runArtifactOf, withArtifactFile } from "./run-artifact.js";
import { learningWorkOf, type OwnLearning } from "./learning-work.js";
import { readAudits } from "./learn/audit.js";
import { COMPILE_TIMEOUT_MS } from "./learn/compile.js";
import { factoryChildren, factoryGithub, factoryLastActivity, factoryObservation, factoryObserved, factorySource, type FactoryActivity, type FactoryObserved } from "./factory-activity.js";
import { ByteLru } from "./byte-lru.js";
import { type Answer, withoutServerLines } from "./questions.js";
import { WITHDRAWN_BY_STOP } from "./store/store.js";
import { endRepairKey, endRepairMarkOf, endRepairStateOf } from "./runner/end-repair.js";
import { appliedPause, pauseState, type PauseState } from "./run-pause-state.js";
import { savesSince } from "./workspace/computer-kept.js";

/** What the store-backed view needs beside the store: where its console lives, every secret it never shows (read now, so
 *  one rotated is cut at once), and the agents' saved sign-ins (for the handed-pointer cut). The server passes the same it
 *  passes the file path. */
export interface ViewDeps {
  readonly steps?: EndedBuildSteps;
  /** Scoped factory lists ask for source/provenance metadata. Ordinary run reads keep their existing shape and cost.
   *  "kept": all of it but who observes the run now, for a listing (KeptFactory): that is read when it is listed. */
  readonly factory?: boolean | "kept";
  readonly origin: string;
  /** TimelineOptions.deviceAnswers. */
  readonly deviceAnswers?: readonly Offer[];
  readonly serverSecrets: () => string[];
  /** Those of serverSecrets that are made while the server runs and soon stop working (ServerSecrets.passingValues). */
  readonly passingSecrets?: () => string[];
  /** When one of them was made (token-made.ts). */
  readonly madeAt?: MadeAt;
  readonly signIns?: SignInReader;
  /** The server's seal key, which opens what a run's caller handed it while its launch holds it (run-cut.ts runCutValues);
   *  undefined when it has none, and a run that holds some is then withheld. */
  readonly sealKey: Buffer | undefined;
  /** The server's clock (ms), for the claim-lease check that decides a run is live; defaults to Date.now. The server
   *  passes the same clock the store uses, so a test on a moved clock reads a fresh claim as live. */
  readonly now?: () => number;
  /** The environment a run's model key is read from, with the keys a person saved (run-cut.ts runErrorWordsOf): a failed
   *  run's error names a refused key in plain words, as its Timeline's error row does. Default: this process's
   *  environment (the server passes it with the keys a person saved). */
  readonly keyEnv?: () => NodeJS.ProcessEnv;
  /** Each learned item's status at agent `agentId`'s newest learning save (learning-routes.ts statusesOf): what a run held
   *  for its owner's OK reads as it stands there. None: as the merge wrote it. */
  readonly statuses?: (agentId: string) => Promise<ReadonlyMap<string, ItemStatus> | undefined>;
  /** Run `runId`'s screen recordings (run-recordings.ts recordingsOf), the run ended at `endedAt` (null: it has not). Only
   *  the reads that answer a run as a whole pass it (a run's own read, its archive): absent, the view has no `recordings`,
   *  so a list, a poll or a status read opens no file. */
  readonly recordings?: (agentId: string, runId: string, endedAt: number | null) => Promise<RecordingView[]>;
  /** What is at `path` in run `runId`'s folder (its server-side Workspace's stat), for its main artifact's file
   *  (run-artifact.ts withArtifactFile). Only a run's own read passes it, as `recordings`: absent, `result.artifact` names
   *  its file by its path alone, so a list, a poll or a status read opens no folder. */
  readonly artifactFile?: (runId: string, path: string) => Promise<{ readonly kind: string; readonly size: number } | undefined>;
}

/** A run that has ended reads one of these (the old RunRow state → the v2 status: an escalation is a completion with a
 *  review; a stopped run is a cancellation), as runs.ts's STATUS_OF mapped them. A running run reads its status from the
 *  journal, and so does an agentic run a person stopped, which reads running (runReadState). */
const STATUS_OF: Record<Exclude<RunReadState, "running">, Status> = { completed: "completed", failed: "failed", escalated: "completed", stopped: "cancelled" };
type HoldEntry = { readonly kind: string; readonly conversationId?: unknown; readonly data?: unknown };
/** Whether an entry of `kind` starts a turn: a CLI's turn start, or the message pi opens each of its turns with (a
 *  trigger's under the host's kind, KINDS.input). */
export const startsTurn = (kind: string): boolean => kind === KINDS.turnStart || kind === "pi.user" || kind === KINDS.input;
/** Whether the newest hold `isHold` finds is still in force: no entry `ends` it later in its own conversation, the
 *  root's. A run's entries come a conversation at a time, so a subagent's come after every one of the root's. */
const holdStands = (entries: readonly HoldEntry[], isHold: (entry: HoldEntry) => boolean, ends: (kind: string) => boolean): boolean => {
  const at = entries.findLastIndex(isHold);
  return at >= 0 && !entries.slice(at + 1).some((entry) => entry.conversationId === entries[at]!.conversationId && ends(entry.kind));
};
/** A settled run's v2 status from its row alone (STATUS_OF), the status its view reads (statusOf returns the outcome
 *  first); undefined for a run still going, whose status only its journal says. */
/** Whether the run's loop holds it for its attached clients after its newest turn (adapter-loop.ts HELD_FOR_CLIENTS, written
 *  just before that turn's end): a live claim alone is no hold (the loop ending an unattached run's interrupted turn). A
 *  turn after it ends it (startsTurn). */
export const heldForClients = (entries: readonly HoldEntry[]): boolean =>
  holdStands(entries, (entry) => entry.kind === HOST_PHASE && (entry.data as { summary?: unknown } | undefined)?.summary === HELD_FOR_CLIENTS, startsTurn);
export const settledStatusOf = (state: RunReadState): Status | undefined => (state === "running" ? undefined : STATUS_OF[state]);
/** How long to wait before rebuilding a listing after an unreadable sign-in or tool report
 *  (listingOverStore), or a failed build (run-listing.ts). */
export const LISTING_RETRY_MS = 30_000;

const iso = (ms: number): string => new Date(ms).toISOString();

/** What a view last made of a run's text, by store and slot (a run's answer, or its input): the text it read (`input`),
 *  the digest of the values it was redacted of (`key`) and what that gave (`out`), so a second view of the same text and
 *  values reads nothing again (main's runs.ts servedOnce: a console polls a run's view, and an answer, an output or an
 *  input can be large). Kept by store, bounded in bytes (answerBudget), the least recently used first: each run takes three slots and
 *  every reader of a store reads its runs in turn, so a bound by count would drop each run's slots before it came round
 *  again. A slot costs 2 bytes per UTF-16 unit of its name, its text, its key and a string it made, and CUT_ENTRY. What a
 *  read made is kept only while no run's text was forgotten since `since` (servedSince, taken before the read began), so
 *  a read a purge overtook never keeps the purged text. */
type Served = { readonly input: string; readonly key: string; readonly out: unknown };
const servedByStore = new WeakMap<Store, ByteLru<Served>>();
const servedCost = (slot: string, { input, key, out }: Served): number => CUT_ENTRY + 2 * (slot.length + input.length + key.length + (typeof out === "string" ? out.length : 0));
function keptOnce<T>(store: Store, slot: string, input: string, values: readonly string[], since: number, make: () => T): T {
  const kept = keptOf<T>(store, slot, input, values);
  if (kept.found) return kept.out;
  const out = make();
  keep(store, slot, input, kept.key, since, out);
  return out;
}
/** What `slot` keeps of `input` under `values` (keptOnce): `found` and what was made, else the key to keep it by. */
function keptOf<T>(store: Store, slot: string, input: string, values: readonly string[]): { found: true; out: T } | { found: false; key: string } {
  const key = wholeAnswerFor(values).key;
  const last = servedByStore.get(store.origin)?.get(slot);
  return last && last.key === key && last.input === input ? { found: true, out: last.out as T } : { found: false, key };
}
/** `out` kept in `slot` (keptOnce), unless a run's text was forgotten since `since`. */
function keep(store: Store, slot: string, input: string, key: string, since: number, out: unknown): void {
  if (servedSince(store) !== since) return;
  let served = servedByStore.get(store.origin);
  if (!served) servedByStore.set(store.origin, (served = new ByteLru<Served>(() => answerBudget.bytes, servedCost)));
  served.set(slot, { input, key, out });
}
/** Run `runId`'s text dropped from what the readers of `store` last served: its view's slots (its answer's, its input's, its output's),
 *  the decision receipts its graph keeps (graph-view.ts forgetGraphReceipts), its kept answers (kept-answers.ts) and its
 *  whole answer rows (store-reads/journal.ts forgetServedAnswers), so a purged or deleted run's text stays in no memory of
 *  this process (agent-delete.ts). What it dropped, by slot and key. */
export function forgetServed(store: Store, runId: string): string[] {
  const served = servedByStore.get(store.origin);
  const dropped = [`answer ${runId}`, `input ${runId}`, `output ${runId}`].filter((slot) => served?.has(slot));
  for (const slot of dropped) served!.delete(slot);
  wholeReading.get(store.origin)?.delete(`input ${runId}`);
  const person = forgetPersonText(store, runId) ? [`person ${runId}`] : [];
  const receipts = forgetGraphReceipts(store, runId) ? [`receipts ${runId}`] : [];
  const answers = forgetKeptAnswers(store, runId) ? [`answers ${runId}`] : [];
  return [...dropped, ...person, ...receipts, ...answers, ...forgetServedAnswers(store, runId)];
}
/** A run's answer as served: redactedAnswer's, once per answer and held value set. */
const servedOnce = (store: Store, runId: string, input: string, values: readonly string[], since: number): string =>
  keptOnce(store, `answer ${runId}`, input, values, since, () => redactedAnswer(input, values));
/** A run's output as served: redactedOutputWhole's, once per output and held value set. Kept as its JSON, and read back
 *  anew each time, so no reader of one view changes what the next is served. */
const outputOnce = (store: Store, runId: string, output: unknown, values: readonly string[], since: number): unknown =>
  JSON.parse(keptOnce(store, `output ${runId}`, JSON.stringify(output), values, since, () => JSON.stringify(redactedOutputWhole(output, values))));
/** Whether a run's input is served (store-view's `input`): only when the cut a run's words get, read whole first
 *  (redactedOutputWhole: a held value split across two of its fields withholds it), leaves it exactly as given, so "Run
 *  again" never sends an altered task. Read once per run and held value set: a run's input never changes once its launch
 *  is written, so its slot keeps no text of it (`input` ""), and a read neither serializes nor compares the input. */
async function inputWhole(store: Store, runId: string, input: Record<string, unknown>, values: readonly string[], since: number): Promise<boolean> {
  const slot = `input ${runId}`;
  const kept = keptOf<boolean>(store, slot, "", values);
  if (kept.found) return kept.out;
  // A read of the same run and held value set already in the worker is waited on, never asked again.
  let reading = wholeReading.get(store.origin);
  const already = reading?.get(slot);
  if (already?.key === kept.key) return already.read;
  inputPasses.count++;
  if (JSON.stringify(input).length < FIRST_READ_CHARS) {
    const whole = wholeUnder(input, values);
    keep(store, slot, "", kept.key, since, whole);
    return whole;
  }
  // A long input is read in the first-read worker (first-read-pool.ts), so its first read holds no other request. A read
  // the worker refuses (its deadline, its failure) withholds the input for this read alone, and for those that waited on
  // it, and keeps nothing: the next read asks again.
  const read = inputWholeOffLoop(input, values).then(
    (whole) => {
      keep(store, slot, "", kept.key, since, whole);
      return whole;
    },
    (error: unknown) => {
      if (error instanceof FirstReadUnserved || error instanceof ScrubFailed) return false;
      throw error;
    },
  );
  if (!reading) wholeReading.set(store.origin, (reading = new Map()));
  const entry = { key: kept.key, read };
  reading.set(slot, entry);
  try {
    return await read;
  } finally {
    if (reading.get(slot) === entry) reading.delete(slot);
  }
}
/** Each run's input read under way in the first-read worker (inputWhole), by store and slot: the held value set's key and
 *  its answer to come. Dropped when it settles, or when the run is forgotten (forgetServed). */
const wholeReading = new WeakMap<object, Map<string, { readonly key: string; readonly read: Promise<boolean> }>>();
/** How many times a run's input has been read whole under its cut (inputWhole) in this process: for a test that a read
 *  again reads none. */
export const inputPasses = { count: 0 };
/** A run's cut not read in time (run-cut.ts CutNotReadYet), or its rows not cut (row-cut-pool.ts RowCutUnserved), read as
 *  withheld: a run's view is served withheld, never refused, since a run's start answers with its view
 *  and a refusal there would read as a start that failed. */
const withheldWhenNotRead = (error: unknown): "unreadable" => {
  if (error instanceof CutNotReadYet || error instanceof RowCutUnserved) return "unreadable";
  throw error;
};

/** Whether a run's stored title was cut at its cap (runs-over-store.ts: clip, its last character an ellipsis). */
const titleClipped = (title: string): boolean => title.length >= RUN_TITLE_CHARS - 1 && title.endsWith("…");

/** A run's whole answer as answerOfRun read it from the rows: its root's newest final-answer row (rootAnswerRow: a
 *  subagent's prompt and answer are its own, never the run's), never the learning turn's, and
 *  never an earlier turn's: a final answer row before the person's last message belongs to the turn that message
 *  followed, so a follow-up whose own stop said nothing (no text block: a thinking-only stop) has no answer, null, not
 *  the answer before it. Read on the job's turns (withoutFeedbackRounds): a grade's feedback round asks no turn of the
 *  job's, so its words never cut the answer off. */
export const answerOf = (timeline: readonly TimelineEvent[]): string | null => {
  const rows = withoutFeedbackRounds(timeline);
  const asked = rows.findLastIndex((r) => isMessageRow(r) && r.agent_label === null && r.text !== null && !r.parent_tool_use_id);
  const row = rootAnswerRow(rows, (r) => r.agent_label !== LEARNING_LABEL);
  return row && rows.lastIndexOf(row) > asked ? row.text ?? null : null;
};

/** The model error a failed agentic run ended on: its root's newest row of these, when that is an error. One the run went
 *  on from (an earlier turn's) or a subagent's, its call answered or not, is none. A CLI's error row is written in its
 *  end's own commit, or before the message whose turn followed it, so as the newest it says why whatever the summary (the
 *  same error, cut short); an end-of-run turn's label, which runs up to the end, may be on it. pi's says why only where
 *  the summary doesn't (isNoAnswerEnd): a run stopped in its own words (its sandbox could not be started) may have had a
 *  model error too. */
const endErrorOf = (run: Pick<StoreRun, "rows" | "harness" | "wentOnFrom">, summary: string | null): TimelineEvent | undefined => {
  // pi alone is a built-in harness with no adapter's facts: any other, one this server no longer has too, reads as a CLI's.
  const entry = builtinHarness(run.harness);
  const cli = entry === undefined || entry.facts !== undefined;
  if (!cli && summary !== null && !isNoAnswerEnd(summary)) return undefined;
  const rows = cli ? run.rows : withoutFeedbackRounds(run.rows).filter((r) => r.agent_label !== LEARNING_LABEL);
  return rootModelError(rows, run.wentOnFrom);
};

/** An escalated run's review: as its end kept it (`kept`, the escalate node's kind, label and summary), else its row's
 *  summary as the reason. A failed run serves the one its end kept (landed.ts: its call never landed). */
type SavedReview = { kind: string | null; node: string | null; reason: string };
const reviewOfRow = (state: RunReadState, summary: string | null, kept?: SavedReview): SavedReview | null => (state === "failed" ? (kept ?? null) : state !== "escalated" ? null : (kept ?? { kind: null, node: null, reason: summary ?? "The workflow escalated." }));
const reviewAt = (review: SavedReview | null, endedAt: string): (SavedReview & { at: string }) | null => (review ? { kind: review.kind, node: review.node, reason: review.reason, at: endedAt } : null);

/** A run's facts as statusOf and momentOf read them, built from the run's journal: whether it stands parked at its cap
 *  (an active agentrun.budget park), and the browser ask it waits on (wired next). A terminal run reaches none of them
 *  (its outcome answers first). */
const factsOf = (run: StoreRun): RunFacts => ({ budgetWaiting: () => run.budget !== undefined, paused: () => run.pause.applied === "paused", browserAsk: () => run.browserAsk, computerAsk: () => run.computerAsk, holdFinishing: () => run.holdFinishing });

/** The run read from the store: the row, its launch, its timeline, its agent's revision count for the version, its
 *  learning end, and the sign-in cut it serves through. Undefined for an unknown run. */
// Shared only within one GET. A follow-up claim must read its own reports.
export type CheckedReceipts = { readonly epoch: number; readonly reports: ReceiptReports | null; readonly storedCeiling: boolean };

const hasRedirect = (reports: ReceiptReports) =>
  Boolean(reports.pendingRedirects?.length || reports.mismatches.some(m => m.intended !== m.observed));

// Undefined needs a read. Null preserves a failed check in this epoch.
function reportsFor(row: RunRow, checked?: CheckedReceipts): ReceiptReports | null | undefined {
  return checked && checked.epoch === row.epoch ? checked.reports : undefined;
}

interface StoreRun {
  readonly factory?: Omit<FactoryActivity, "controls" | "observation"> & { readonly observation?: FactoryActivity["observation"] };
  readonly native?: Record<string, unknown>;
  readonly sdk?: Record<string, unknown>;
  readonly cli_learning?: Record<string,unknown>;
  readonly row: NonNullable<Awaited<ReturnType<typeof readRun>>>;
  readonly runRow: RunRow;
  readonly launch: RunLaunch | undefined;
  readonly paneCeilingUsd: number | undefined;
  readonly rows: TimelineEvent[];
  readonly version: number;
  readonly harness: string;
  readonly learningEnd: Learning | null;
  readonly view: RunView;
  /** The run's error text is withheld while this server can't read the sign-in it was handed. */
  readonly unshown: boolean;
  /** The messages the run refused after their 202 (store.refusedMessages), read in its snapshot on the run read alone
   *  (runViewOverStore): undefined on every other read, which serves none. */
  readonly refusedMessages?: readonly Command[];
  readonly lostTurns?: readonly { id: string; turn_message_id: string | null; at: string }[];
  /** The last sign of life of the run's computer, in ms, while the runner that holds the run has none from it (its live
   *  row's computerSilentSince): on the run read alone. */
  readonly computerSilentSince?: number;
  /** What a message or a raise names as `after_message_id` (store.ts lastMessageId). */
  readonly afterMessageId: string | null;
  readonly lastCommandId: number;
  /** The values every served text is cut of (serverSecrets + the handed pointers that open). */
  readonly values: string[];
  /** A runner holds the run's claim now (not final, a runner named, its lease unexpired). */
  readonly live: boolean;
  /** The run's updated_at (ms): its latest change in the store — the runner's live tick while it runs, its end once ended,
   *  its start before either. */
  readonly updatedAtMs: number;
  /** When the turn of a message still open last wrote (the live tick), as ISO; null when none is open. */
  readonly lastProgressAt: string | null;
  /** The budget card the run shows while it stands parked at its cap (pending, kind budget), or undefined when it is not
   *  parked there. Also the source of the `budgetWaiting` fact. */
  readonly budget: Pending | undefined;
  /** The cap a stopped run stood paused at (run-view.ts stoppedAtCapOf). */
  readonly stoppedAtCap?: { readonly cap_usd: number };
  /** How the run wound down for its cap (run-view.ts windDownOf): its `stopped_for` and `budget_refused_calls`. */
  readonly windDown: ReturnType<typeof windDownOf>;
  /** The paid calls it went on without, on a run no raise will come to (run-view.ts paidCallsRefusedOf). */
  readonly paidCallsRefused: ReturnType<typeof paidCallsRefusedOf>;
  /** The newest final copy of its folder that did not land (run-view.ts folderSyncFailedOf), or undefined. */
  readonly folderSyncFailed: ReturnType<typeof folderSyncFailedOf>;
  /** The newest accepted pause control and the pause the workflow runner has applied, read in one snapshot. */
  readonly pause: PauseState;
  /** The browser hand-over the run's agent waits on (the newest ask still waiting), or undefined. Also the `browserAsk`
   *  fact. */
  readonly browserAsk: PendingAsk | undefined;
  /** The agent's ask on its desktop or phone the run waits on (computer-commands.ts), or undefined. Also the `computerAsk`
   *  fact. */
  readonly computerAsk: ComputerAsk | undefined;
  /** The run waits on its model key: its newest end's refusal (EndData.modelKeySpent). */
  readonly keySpent?: { readonly said: string; readonly at: string };
  readonly holdFinishing: boolean;
  /** Whether the run ran unattended, as its revision kept it (approvals "never"), else the default (ask): the run read's
   *  `approvals` field, as runs.ts serves it. Named to stand apart from the approval-request map on the view. */
  readonly approvalsMode: Approvals;
  /** Output recorded on the end of a workflow or media program, or null when absent. */
  readonly output: unknown;
  /** The review its end kept (EndData.review: an escalated run's, or a failed one's whose call never landed); undefined
   *  when it kept none. */
  readonly review?: EndData["review"];
  /** The answer stop from the served job end, including a kept end during look-back. */
  readonly stop?: StopEvidence;
  /** A failed run's class, as the end it is served by kept it (EndData.cause): undefined when it kept none. */
  readonly failureCause?: FailureCause;
  readonly runnerLost?: boolean;
  /** The journal entry of the end a message opened the run again after (end-evidence.ts wentOnFrom). */
  readonly wentOnFrom?: number;
  readonly mediaFailure?: EndData["mediaFailure"];
  readonly cutTokens?: number;
  /** Where the plan of a run on its host's model login stands, as its newest turn that said kept it (planLimitNowOf). */
  readonly planLimit?: PlanLimit;
  /** An ended agentic run's structured answer against its revision's output schema (definition.output_schema), read off
   *  its final answer as the journal keeps it, whole and uncut (answer-json.ts structuredAnswer), or why it has none (a
   *  run with no final answer among them: result.output_error): undefined when the agent has no schema or the run has not
   *  ended. Cut of held values only when served (redactedOutput). */
  readonly structured: { value: unknown } | { why: string } | undefined;
  /** An agentic run's output schema, as its revision keeps it (definition.output_schema): undefined for none and for a
   *  workflow. What names its main artifact (run-artifact.ts). */
  readonly outputSchema: unknown;
  /** A workflow run's `output.path`, the state its output selects (`artifact`: its artifact node's file); else undefined. */
  readonly outputSelects: string | undefined;
  readonly writesReport?: boolean;
  /** What the run's decisions booked (their own session, metrics.ts bookedSpend), undefined when it booked none: the run's cost
   *  adds it to its usage row's, as the timeline adds their receipts. */
  readonly decisions: BookedSpend | undefined;
  /** What its model requests booked (metrics.ts bookedSpend "model": every session but its paid tools' and its
   *  decisions'): their tokens and how they were priced, for its cost's `tokens` and `basis`. */
  readonly model: BookedSpend;
  /** An ended run's cost from its booking (metrics.ts runCostOf, the rule its end stored it by), read in the same snapshot
   *  as its state; undefined for a run still going, imported, native, or that booked no request. */
  readonly endCost?: RunCost;
  /** Whether the run's last end wrote its cost (EndData.costUsd present: a figure or null), so the stored column holds the
   *  end's answer. False for an end whose spec reads no cost, which leaves the column as it was. */
  readonly endSaidCost?: boolean;
  /** Whether its end stored its cost unknown while this read, which reads its cost from its booking (an ended agentic run
   *  not native, or workflow, not imported), found no booked request: the end could not read the booking, nor can this. */
  readonly endUnread?: boolean;
  /** How many of its model requests its end booked cut (metrics.ts endCutsOf): still out when the end could wait no
   *  longer, each counted at its hold, or unknown with none. Absent for none. */
  readonly endCuts?: number;
  /** Recheck a priced receipt after the snapshot, before showing or storing its booking. */
  readonly checkCost?: (store: Store) => Promise<{ endCost: RunCost; checked: CheckedReceipts }>;
  readonly checked?: CheckedReceipts;
  /** Its runner's repair of what its end wrote unknown for want of an answer (runner/end-repair.ts endRepairStateOf):
   *  `pending` while it reads them again, `gave_up` once it stopped with one still unknown; undefined otherwise. */
  readonly repair?: "pending" | "gave_up";
  /** The run looks back after its job's end (`row` and `runRow` read as that end): nothing of it is settled until the
   *  look-back's own end is in (poll_after_ms 1000, the timeline not final). */
  readonly lookingBack?: true;
  /** A runner holds the run for its attached client after a turn: the newest HOLD_TURN entry is newer than the newest turn
   *  start. Read with `working` and `idle` as the one case a working run has a result (viewOfRun). */
  readonly turnHeld?: true;
  /** What its view's learning_work reads of the run's own learning (learning-work.ts learningWorkOf), from the reads above. */
  readonly ownLearning: OwnLearning;
  /** While the run is at work: the non-billable part of its cost (nonBillableOfRecords), read from the same journal records
   *  as its cost's `usd`, so the run read's `billable_usd` subtracts only costs that `usd` holds. Undefined once it ended. */
  readonly absorbedAtWork?: number | null;
}

/** A runner holds the run's claim now: it is not in a final state, a runner is named on its row, and its lease has not run
 *  out (claimed_until >= now, the predicate the claimable query's `claimed_until < ?` is the negation of). `now` is the
 *  server's clock, so a test on a moved clock reads a fresh claim as live. */
export function liveOf(runRow: RunRow, now: number): boolean {
  return !FINAL_STATES.includes(runRow.state) && runRow.runner !== null && runRow.claimedUntil !== null && runRow.claimedUntil >= now;
}

/** The instant each read of a run's row was taken at (the promise store.runs.get handed back), on the view's clock. */
const rowReadAt = new WeakMap<Promise<RunRow | undefined>, number>();

/** Run `runId`'s row, and the instant it was read at: the clock (`now`) when storedAt first sees that read. A view's
 *  read-ahead hands its build the very promise it read (outsideSnapshot), so the build judges the lease (liveOf) at the
 *  read, never at the end of a build that can take longer than the lease has left; a read made in the build (the old
 *  path, inside one snapshot) is judged at its own read. */
async function storedAt(store: Store, runId: string, now: () => number): Promise<{ readonly stored: RunRow | undefined; readonly at: number }> {
  const read = store.runs.get(runId);
  let at = rowReadAt.get(read);
  if (at === undefined) rowReadAt.set(read, (at = now()));
  return { stored: await read, at };
}

/** Whether the run's turn stands on a person: a tool call asked for their approval with no answer in its journal (the
 *  view's `approvals`, asksOf), or a browser or desktop hand-over neither answered in its journal nor by a hand-back row.
 *  By the journal alone, never by the clock: a hand-over past its expiry still holds the turn until its expiry is written
 *  as its answer, and only then does the turn go on. Such a turn has no model request in flight. */
export function standsOnPerson(approvals: ReadonlyMap<string, { readonly resolved?: true }>, entries: readonly { kind: string; data?: unknown }[], commands: Awaited<ReturnType<Store["commands"]>>): boolean {
  return [...approvals.values()].some((approval) => !approval.resolved) ||
    browserAskOf(entries as unknown as Parameters<typeof browserAskOf>[0], commands, Number.NEGATIVE_INFINITY) !== undefined ||
    computerAskOf(entries as unknown as Parameters<typeof computerAskOf>[0], commands, Number.NEGATIVE_INFINITY) !== undefined;
}


/** Read the row anew for each cut. A store deadline must reach the caller, not look like a missing sign-in. */
async function viewCut(store: Store, runId: string, deps: ViewDeps, seen?: (launch: RunLaunch | undefined) => void) {
  const runRow = await store.runs.get(runId);
  if (!runRow) return "unreadable" as const;
  const launch = await launchOf(store, runId);
  seen?.(launch);
  return runCutValues(deps, store, runId, { runRow, launch });
}

/** Reads the run from the store and builds the RunView the view functions read. Every read of the run (its row, launch,
 *  journal, live tick and commands) is made in one snapshot of the store (Store.snapshot), so the view is of one moment: a
 *  runner's commit that lands while it is built is in all of it or in none. What is read through the server's own handles
 *  (the run's cut, which reads the agent's sign-ins, and the learning statuses of its folder) is read outside the snapshot,
 *  before and after it: neither is part of the run's moment, and neither may wait on the snapshot's connection. `since`
 *  is what the run's text was forgotten as before anything was read (servedSince): what the read made of that text is
 *  kept only while it is the same (keptOnce, wholeAnswers), so a read a purge overtook keeps none of it. `readAgain`: rows
 *  whose cut is refused refuse the read (503), for a reader that takes the run's result from it and reads it again. */
async function storeRunOf(store: Store, runId: string, deps: ViewDeps, withPauseRequest = false, withRefused = false, readAgain = false): Promise<(StoreRun & { readonly shownEnd: Learning | null; readonly since: number }) | undefined> {
  const since = servedSince(store);
  // The run's one cut (run-cut.ts): the pointers it was handed read back and every secret this server never shows, so a
  // run whose words could repeat one is cut of it, rows and all, or withheld when this server cannot read back what it
  // was handed (rowShown's choke point). The snapshot renders under it, so it is read first, and read again after: the cut
  // only grows, so one that is the same after the snapshot holds every value saved before the rows were read (underCut
  // builds again under a cut that grew meanwhile).
  const initial = await store.runs.get(runId);
  if (!initial) return undefined;
  const under = (cut: RunCut) =>
    outsideSnapshot(store, (snapshot) => viewReadsAhead(snapshot, runId, deps, cut, withPauseRequest, withRefused), (snapshot) => storeRunIn(snapshot, runId, deps, cut, since, withPauseRequest, withRefused), readAheadSaid("view", runId),
      FINAL_STATES.includes(initial.state) ? undefined : { runId, since, keep: lightJournalOf(cut).keep });
  const snapshotRun = await underCut(() => viewCut(store, runId, deps).catch(withheldWhenNotRead), (cut) =>
    under(cut).catch((error: unknown) => {
      if (readAgain) throw error;
      return under(withheldWhenNotRead(error));
    }));
  const run = snapshotRun?.checkCost ? { ...snapshotRun, ...await snapshotRun.checkCost(store) } : snapshotRun;
  // An ended run whose end stored its cost unknown while its booking is priced: its store is healed now, after the
  // snapshot (which may not write), so every reader of the stored cost (the list, /stats, /usage, the learning bill)
  // reads the figure this read shows. One conditional write (Runs.healCost); a failure is said and the next read tries again.
  const heal = run && !run.lookingBack && run.row.state !== "running" ? healOf(run.endCost, run.runRow) : undefined;
  const healed = heal ? await healStoredCost(store, runId, heal) : false;
  // Its runner's repair of an end written with its cost or metrics unknown (runner/end-repair.ts), read outside the
  // snapshot (a setting, not the run's moment), and only for an ended run whose stored cost or metrics is unknown.
  const repair = run && (await repairOf(store, run.runRow, healed, deps.now ?? Date.now));
  const repaired = run && repair ? { ...run, repair } : run;
  if (!repaired?.shownEnd || !holdsForOk(repaired.shownEnd as Learning) || !deps.statuses) return repaired && { ...repaired, learningEnd: repaired.shownEnd, since };
  // What the learning end held for its owner's OK reads as it stands now at its agent's newest save (learning.ts
  // currentLearning); its record stays as the merge wrote it.
  return { ...repaired, learningEnd: currentLearning(repaired.shownEnd, await deps.statuses(repaired.row.agent)), since };
}

/** The state of run `runRow`'s end repair (runner/end-repair.ts endRepairStateOf), when it ended with its stored cost or
 *  metrics unknown: `healed`, this read wrote its cost (healStoredCost). A mark that can't be read says nothing: the
 *  stored cost still reads unknown, as on any null. */
async function repairOf(store: Store, runRow: RunRow, healed: boolean, now: () => number): Promise<StoreRun["repair"]> {
  if (!FINAL_STATES.includes(runRow.state) || runRow.endedAt === null) return undefined;
  if (!(runRow.costUsd === null && runRow.costAtMostUsd === null) && runRow.metrics !== null) return undefined;
  const mark = await store.settings.get(endRepairKey(runRow.id)).catch(() => undefined);
  return endRepairStateOf(endRepairMarkOf(mark), runRow, now(), healed);
}

/** Heals run `runId`'s stored unknown cost to the figure its booking gives (Runs.healCost), at the end it was read at.
 *  True when written; false when another write got there first, or when the write failed (said, never thrown: a read
 *  never fails on its heal, and the next read or start sweep writes it again). */
export async function healStoredCost(store: Store, runId: string, heal: CostHeal): Promise<boolean> {
  try {
    return await store.runs.healCost(runId, heal, heal);
  } catch (error) {
    console.warn(`[serve] an ended run's cost read from its booking could not be stored: ${(error as Error).message}; the next read stores it`);
    return false;
  }
}

/** A person's message not taken yet: a steer that is no grade's round (feedback-round.ts feedbackOf). */
const waitingMessage = (command: Command): boolean => command.kind === "steer" && command.takenAt === null && command.refused === null && feedbackOf(command.body) === undefined;

/** The end run `stored` keeps while it looks back after its job ended (its end-of-run step: a fresh run's, or a grade's
 *  feedback round), from its root `entries` and its command rows (`commands`), else undefined. Every reader serves that
 *  end: completed (or as its job ended), its answer, its end time, its learning reflecting, while its runner still holds
 *  it. A person's message waiting (not taken yet) makes it a run going on again, as a completed run a message opens again
 *  reads: its end is the message's turn's to write. */
export async function lookingBackOf(stored: RunRow, entries: Awaited<ReturnType<typeof journalRecords>>["entries"], commands: () => Promise<readonly Command[]>): Promise<KeptEnd | undefined> {
  if (stored.state !== "running") return undefined;
  const rows = await commands();
  const kept = keptEndOf(entries, rows);
  return kept !== undefined && !rows.some(waitingMessage) ? kept : undefined;
}

/** The end run `stored` (its row as the caller read it) keeps while it looks back after its job ended, as every reader
 *  serves it (lookingBackOf), else undefined: a run that reads ended while it is still learning from that end. */
export async function lookingBackEnd(store: Store, stored: RunRow): Promise<KeptEnd | undefined> {
  if (stored.state !== "running") return undefined;
  return lookingBackOf(stored, (await journalRecords(store.readJournal(stored.id, SERVED_JOURNAL), BACKGROUND_CONTEXT)).entries, () => store.commands(stored.id, 0));
}

/** The reads storeRunIn makes of run `runId` for `deps`, made in its snapshot ahead of the build (outsideSnapshot): the
 *  same read helpers over the same arguments, so the build finds each kept. A read the build makes that is not here (a
 *  branch this misses) costs the build its way outside the snapshot, never its answer: it is made again inside one. */
async function viewReadsAhead(store: Store, runId: string, deps: ViewDeps, cut: Awaited<ReturnType<typeof runCutValues>>, withPauseRequest: boolean, withRefused = false): Promise<void> {
  // The row first, kept with the instant it was read: the build judges its lease at that instant (storedAt), however
  // long the reads after it take (a running run's whole journal among them).
  const { at } = await storedAt(store, runId, deps.now ?? Date.now);
  const context = BACKGROUND_CONTEXT;
  // readRun's reads alone: a running run's spend is summed by the build, after the snapshot commits.
  const read = await readRunReads(store, runId, context, lightJournalOf(cut));
  const stored = await store.runs.get(runId);
  if (!read || !stored) return;
  // The run's journal, read once, light by the build's cut (lightJournalOf): the build reads it again by the same calls,
  // which find it kept.
  const records = await viewJournal(store, runId, cut, deps.steps);
  await paneReadsAhead(store, runId, records.entries);
  // Its command rows: a running run's look back and asks read them, and so do a launch's limits and a hand-over's answers
  // in any state, so they are read for every run (one indexed read).
  const rows = await store.commands(runId, 0);
  // With a stop waiting, what its end will open the run for.
  if (!FINAL_STATES.includes(stored.state) && rows.some((row) => row.kind === "stop" && row.takenAt === null && row.refused === null)) await store.opensAfterStop(runId);
  if (withPauseRequest) await store.pauseRequest(runId);
  if (withRefused) await store.refusedMessages(runId);
  // The at-work non-billable read (nonBillableOfRecords): its claims' attempts and the operator's decisions.
  if (!FINAL_STATES.includes(stored.state)) await nonBillableOfRecords(store, runId, records);
  const launch = await launchOf(store, runId);
  // Whether its files are on a disk by now, which what it may still ask for hangs on.
  if (launch) await launchNow(store, runId, launch, process.env);
  // An ended run's computer time still owed, which its allowances' use reads.
  if (launch?.limits && FINAL_STATES.includes(stored.state)) await store.computerIntervals?.owedForRun?.(runId);
  await store.agents.revision(read.revision);
  await store.agents.revisions(read.agent);
  await runLearningEnd(store, runId);
  const [liveRow] = await store.live.read([runId]);
  // runTimeline's catalog (its MCP pins and its revision's monid pin, when a row names an MCP tool).
  await store.mcp.pin(runId);
  await store.agents.revision(stored.revisionId);
  if (!deps.factory) return;
  await store.runs.changesHead();
  if (deps.factory !== "kept") await factoryObservation(store, launch, liveOf(stored, at), liveRow?.updatedAt, deps.now ?? Date.now);
  if (stored.state === "running") await factoryChildren(store, runId, records, (text) => text);
}

/** Run `runId`'s journal as its view reads it under `cut`: light, each end of a long string of a call's input sized for
 *  the longest value the cut holds (lightJournalOf), so each holds whole every value a whole read would cut there; whole
 *  when the cut can't be read or holds none. The read-ahead and the build read it by the same call. */
const viewJournal = async (store: Store, runId: string, cut: Awaited<ReturnType<typeof runCutValues>>, steps?: EndedBuildSteps) => {
  // Time both the snapshot read and its replay, but count the same entries just once.
  steps?.next("journal_ms");
  try {
    const records = await journalRecords(store.readJournal(runId, lightJournalOf(cut)), BACKGROUND_CONTEXT);
    if (steps) steps.entries = records.entries.length;
    return records;
  } finally {
    steps?.next("view_ms");
  }
};

/** `storeRunOf`'s reads, over `store` (a snapshot) and the run's cut, begun at `since` (servedSince). */
async function storeRunIn(store: Store, runId: string, deps: ViewDeps, cut: Awaited<ReturnType<typeof runCutValues>>, since: number, withPauseRequest: boolean, withRefused = false): Promise<(StoreRun & { readonly shownEnd: Learning | null }) | undefined> {
  const context = BACKGROUND_CONTEXT;
  // The row first, with the instant it was read (storedAt): the read-ahead's own, or, built inside one snapshot, this one.
  const { stored, at: readAt } = await storedAt(store, runId, deps.now ?? Date.now);
  // A running run's spend read through the view's own read of its journal (viewJournal), never a second one.
  const read = await readRun(store, runId, context, lightJournalOf(cut));
  if (!read) return undefined;
  if (!stored) return undefined;
  // The run's root records (the turns it took, its asks, its ends), and its command rows, read once for what needs them:
  // the end it keeps while it looks back, a stop or a cancel asked for, a hand-over's answers, the person's messages not
  // yet taken. Read light, each end held long enough for the longest value the cut holds (viewJournal): nothing here
  // shows a call's input whole, and every row is cut of those values.
  const records = await viewJournal(store, runId, cut, deps.steps);
  let commandRows: Awaited<ReturnType<Store["commands"]>> | undefined;
  const commandsNow = async () => (commandRows ??= await store.commands(runId, 0));
  // A run looking back after its job ended is that end, as every reader serves it (lookingBackOf).
  const lookingBack = await lookingBackOf(stored, records.entries, commandsNow);
  const absorbedAtWork = FINAL_STATES.includes(stored.state) ? undefined : await nonBillableOfRecords(store, runId, records);
  const runRow: RunRow = lookingBack ? { ...stored, state: lookingBack.state, summary: lookingBack.summary ?? null, outcome: lookingBack.outcome ?? null, endedAt: lookingBack.endedAt } : stored;
  const row: typeof read = lookingBack ? keptRead(read, runRow) : read;
  const launch = await launchOf(store, runId);
  const unshown = cut === "unreadable";
  const values = cut === "unreadable" ? [] : cut.values;
  // One immutable phase entry supplies both reads, even if another turn
  // has already ended by the time the host reads this run.
  const lostTurns = withRefused ? records.entries.flatMap(entry => {
    if (entry.kind !== HOST_PHASE || entry.conversationId !== ROOT_CONVERSATION_ID) return [];
    const phase = entry.data as { tells?: unknown; at?: unknown; messageId?: unknown } | undefined;
    if (phase?.tells !== "turn_lost" || typeof phase.at !== "number") return [];
    return [{ id: `${entry.conversationId}:${entry.id}`, turn_message_id: typeof phase.messageId === "string" ? phase.messageId : null, at: iso(phase.at) }];
  }).slice(-50) : undefined;
  // The messages it refused after their 202, read in the snapshot with the rest, so its status and its refusals are one
  // moment's: the run read's alone (runViewOverStore), every other read skips the query.
  const refusedMessages = withRefused ? await store.refusedMessages(runId) : undefined;
  const revision = await store.agents.revision(row.revision);
  const harness = launch?.harness ?? harnessOfBody((revision?.body ?? {}) as { harness?: string });
  // Whether the run ran unattended, from the revision it is pinned to (approvals "never"), else the default (ask).
  const approvalsMode = approvalsOf((revision?.body as { approvals?: unknown } | undefined)?.approvals);
  const outputSchema = row.kind === "agentic" && !launch?.mediaProgram ? (revision?.body as { outputSchema?: unknown } | undefined)?.outputSchema : undefined;
  const workflow = row.kind === "workflow" ? (revision?.body as WorkflowBody | undefined)?.workflow : undefined;
  const selects = workflow?.output?.path;
  const last = workflow?.root?.node === "chain" ? workflow.root.steps?.at(-1) : workflow?.root;
  const writesReport = last?.node === "report" || (last?.node === "artifact" && (last.type === "markdown" || last.type === "report"));
  const outputSelects = typeof selects === "string" ? selects : undefined;
  const terminal = row.state !== "running";
  // Its structured answer, from the final answer as the journal keeps it: never the served text, which a held value
  // (a number among them) or a long answer's cut would have changed, so a block that meets the schema reads as written.
  // Rendered whole (no text cap, no redactor) at most once per rendering, over the records above: the structured answer
  // and a cut final answer read the same Whole when they ask for the same rendering.
  const wholeOf = wholeOfRecords(store, runId, context, records);
  const rawAnswer = outputSchema !== undefined && terminal ? (await wholeOf({ settled: true })).readWith(answerOf) : null;
  const structured = outputSchema !== undefined && terminal ? (rawAnswer !== null ? structuredAnswer(rawAnswer, outputSchema) : { why: "the run gave no final answer" }) : undefined;
  // The timeline, then the waiting row a run asking a question shows (withAsks), as the file path's rows carried it, so a
  // run waiting on a question reads the same status and pending.
  // Its final answer whole (store-reads/journal.ts wholeAnswers), as main served a run's answer: a row's cut is no answer's.
  // A run that ended reads settled, and its usage row says its cost ("Cost: …"), never what it has cost so far. One
  // looking back is still going: its look-back's rows come yet.
  // A call's arguments, or a web call's output, split across two strings are withheld whole (TimelineOptions.holds).
  // Each text cut once per held value set (rowCutsOnce): a polled view cuts only what an earlier read had not.
  const timelineOptions = { settled: terminal && !lookingBack, ended: terminal && !lookingBack, ...rowCutsOnce(store, runId, cut, since), ...(offersLive(launch) ? { live: true } : {}), deviceAnswers: offeredTo(deps.deviceAnswers, launch && (await launchNow(store, runId, launch, process.env))) };
  // Rendered from the records read above, so its usage row and the cost's `plan` (bookedSpend over the same entries) are
  // of one read.
  let timeline;
  deps.steps?.next("rows_ms");
  try {
    timeline = withAsks(await wholeAnswers(store, runId, context, await runTimeline(store, runId, context, timelineOptions, records), timelineOptions, wholeAnswerFor(values, unshown), since, wholeOf));
  } finally {
    deps.steps?.next("view_ms");
  }
  const revisions = await store.agents.revisions(row.agent);
  const version = revisions.findIndex((r) => r.id === row.revision) + 1;
  const ended = await runLearningEnd(store, runId);

  // Whether a runner holds the run now, and the time of its latest change: the live tick while it runs (store.live, the
  // runner's own tick), its end once ended, its start before either.
  const [liveRow] = await store.live.read([runId]);
  // A run looking back is held by the runner that looks back: its claim is served as such. Judged at the instant its row
  // was read (storedAt): the build above can take longer than the lease the row carries has left.
  const live = liveOf(stored, readAt);
  const updatedAtMs = liveRow?.updatedAt ?? runRow.endedAt ?? runRow.startedAt;
  const toldAt = (liveRow?.state as { toldAt?: unknown } | null | undefined)?.toldAt;
  /** The run's own latest tick: a row its runner wrote for its computer alone says when that was. */
  const tickAt = liveRow && (typeof toldAt === "number" ? Math.min(toldAt, liveRow.updatedAt) : liveRow.updatedAt);
  const silentSince = withRefused && live ? (liveRow?.state as { computerSilentSince?: unknown } | null | undefined)?.computerSilentSince : undefined;
  const computerSilentSince = typeof silentSince === "number" ? silentSince : undefined;

  // The turns the run took, rebuilt from the journal the same way the file path's noteTurns fed Turns: the root's records
  // (a CLI session's own conversation skipped) and the input submissions, with the end-of-run turn's entries left out
  // (runReflect). progressAt reads the latest tick, so a working run's last_progress_at advances as today.
  const sdkCompletion = records.entries.findLast(entry => entry.kind === "agentrun.sdk.completion")?.data as import("./sdk/runs.js").SdkCompletion | undefined;
  const sdkSession = records.entries.findLast(entry => entry.kind === "agentrun.sdk.session")?.data as {session_id:string} | undefined;
  const sdk = launch?.sdk ? {runtime:launch.sdk.runtime,...(launch.sdk.runtime === "external" ? {platform:launch.sdk.platform} : {}),model:sdkCompletion?.model??launch.sdk.model??null,session_id:sdkCompletion?.session_id??sdkSession?.session_id??null,learning_revision:launch.learning?.seed??null,usage:sdkCompletion?.usage??null} : undefined;
  const cliCompletion = records.entries.findLast(entry => entry.kind === "agentrun.cli.completion")?.data as import("./sdk/runs.js").SdkCompletion | undefined;
  const cli_learning = launch?.cli_learning ? {runtime:launch.cli_learning.runtime,session_id:launch.cli_learning.session_id,turn_id:launch.cli_learning.turn_id,model:cliCompletion?.model??launch.cli_learning.model??null,learning_revision:launch.learning?.seed??null,seed_observed:cliCompletion?.seed_observed??false,policy_complete:cliPolicyOf(launch,cliCompletion)?.complete??false,evidence_complete:cliCompletion?.evidence_complete??false,usage:cliCompletion?.usage??null} : undefined;
  const nativeConfiguration = records.entries.findLast(e=>e.kind === "agentrun.native.configuration")?.data as Record<string,unknown>|undefined;
  const nativeEvents = records.entries.filter(e=>e.kind === "agentrun.native.usage").map(e=>e.data as {phase:string;model?:string;usage:import("./native/types.js").NativeUsage;session_id:string});
  const reflectRange = reflectOf(records) as Reflect | undefined;
  const taskUsage = nativeEvents.filter(e=>e.phase==="task").map(e=>e.usage);
  // A native retry may fail before reporting usage. Do not present earlier attempts as the complete task total.
  // Reflection requests have their own usage and must not make otherwise complete task counters unknown.
  const taskRequests = records.entries.filter(e=>e.kind === "runner.request" && (e.data as {aggregate?:unknown})?.aggregate === true && !reflects(reflectRange,e.id)).length;
  const nativeTaskUsage = taskUsage.length ? Object.fromEntries(Object.keys(taskUsage[0]!).map(key=>{
    const counters=taskUsage.map(usage=>usage[key as keyof typeof usage]);
    return [key,taskUsage.length<taskRequests || counters.some(value=>value===null)?null:counters.reduce<number>((total,value)=>total+(value??0),0)];
  })) : null;
  const nativeSession = records.entries.findLast(e=>e.kind === "agentrun.native.session")?.data as {session_id:string}|undefined;
  const native = launch?.native ? {runtime:launch.native.runtime,project:launch.native.project,selector:launch.native.selector,machine_id:launch.native.machine_id,fingerprint:nativeConfiguration?.fingerprint ?? launch.native.fingerprint,session_id:nativeSession?.session_id??null,model:nativeEvents.at(-1)?.model??launch.native.model,learning_revision:launch.learning?.seed??null,usage:{task:nativeTaskUsage,reflection:nativeEvents.filter(e=>e.phase==="reflection").map(e=>e.usage)},model_requests:null} : undefined;
  const skip = reflectRange ? (id: number) => reflects(reflectRange, id) : undefined;
  // The run's learning end. Before its end, a run that learns is seeded, then looking back once its end-of-run turn starts
  // (main's seeded and reflecting).
  const started = launch ? learningStartOf(launch) : undefined;
  const under = !ended && started && started.use ? usedOnly(started, terminal, iso(runRow.endedAt ?? runRow.startedAt)) : !ended && started && !seedFailed(started) ? underWay(started, laidOf(records.entries), reflectRange, iso(runRow.startedAt)) : null;
  // A run looking back after its job's end reads reflecting from that end on, a graded one too (its last end's learning
  // is the earlier round's).
  const shownEnd = lookingBack && started && !started.use ? { state: "reflecting" as const, reason: null, detail: said.reflecting, at: iso(lookingBack.endedAt) } : ended ?? under;
  // Its own learning, as learning_work reads it: a run that learns (a learning start, and no replay or shadow run), its
  // compile turn going (it looks back), one begun (its job's end kept for an end-of-run step), and, once its end is in,
  // when that learning ended (its learning end's time, else its end's). While it looks back, its compile turn's bound as
  // far as the view knows it: the job's end + the turn's timeout (the turn's own start, later, is kept with its children).
  const learnedAt = !lookingBack && stored.state !== "running" ? Math.max(stored.endedAt ?? 0, ended ? Date.parse(ended.at) || 0 : 0) : 0;
  const ownLearning: OwnLearning = {
    learns: started !== undefined && !launch?.replay && !launch?.audit,
    compiling: lookingBack !== undefined,
    compiled: records.entries.some((entry) => entry.kind === KINDS.jobEnd),
    endedAt: learnedAt > 0 ? learnedAt : null,
    compileBy: lookingBack ? lookingBack.endedAt + COMPILE_TIMEOUT_MS : null,
  };
  const turns = new Turns();
  turns.note(recordOf(records.entries), records.submissions ?? [], skip, tickAt ?? deps.now?.() ?? Date.now());
  // A CLI turn's model requests are its progress too, though its record says nothing while one long call runs.
  turns.noteRequests(sessionEntriesOf(records.entries), skip);
  // Working: a runner holds it and a turn is open. A workflow run takes no turns (its nodes are its work), so a runner
  // holding it is its work going: it reads working, never queued, until it pauses or ends (statusOf reads those first).
  // The program stays active between claims. A queued launch has no start entry yet.
  const working = launch?.mediaProgram
    ? !terminal && records.entries.some((entry) => entry.kind === "agentrun.media")
    : !lookingBack && live && (row.kind === "workflow" || turns.open > 0);
  const progress = terminal || row.kind === "workflow" ? undefined : turns.progressAt();
  const lastProgressAt = progress === undefined ? null : iso(progress);

  // The tool-call approvals the run waits (or waited) on, from its journal: each call the gate parked for a person, and
  // the answers given, which the status, pending and moment views read the same as the file path read them from the run's
  // store entries.
  const approvals = asksOf(records.entries);
  // A person's stop of an agentic run (stoppedByPerson: its row reads running, readRun) is main's stop mark: the run is
  // stopped while no message is newer than the stop (statusOf: input_required and idle), and a message reopens it. A stop
  // asked for and not yet taken (stopAsked) is the mark too once nothing works: between the turn's cut and the end that
  // takes the stop, a read would otherwise see the cut turn's input_required with nothing pending; a run waiting (on an
  // approval, a person, a browser) reads stopped from the stop's answer on. While its turn still works it reads working:
  // the cut is what books the request it cuts (its cost unknown), so a run read stopped before the cut would say the known
  // sum as its cost. A turn that stands on a person (standsOnPerson) has no request in flight to book: the runner that takes
  // the stop claims the run with that turn still open, and it reads stopped under that claim too, never working between the
  // stop's answer and its end.
  const commands = terminal ? [] : await commandsNow();
  // A host's pause is asked of a run at its question alone, so such a turn has none in flight either.
  const asked = !terminal && stopAsked(row, runRow, commands) && (!working || standsOnPerson(approvals, records.entries, commands) || pausedForOf(commands) !== undefined);
  const pausedFor = stoppedByPerson(runRow, row.kind) || asked ? pausedForOf(commands) : undefined;
  const afterMessageId = lastMessageId(await commandsNow()); // an ended run says it too
  // A call asked before an end in the journal reads withdrawn in that end's words; a stopped or failed run's (states no
  // reopen leaves) whose journal holds no end, by its row (answersOf `final`); every call still waiting once a stop is
  // asked (stopAsked).
  const answers = answersOf(records.entries, { final: runRow.state === "stopped" || runRow.state === "failed" ? runRow.state : asked ? "stopped" : undefined });
  // The rows a person reads: each call that waited for approval in order (held, your approval, what came of it), its
  // arguments and the person's notes through the run's redactor, as the file path's withApprovals served them.
  const rows = withApprovalRows(timeline, approvals, answers, redactorOf(values));

  // The run's cap as it stands, through the one reader the runner's gate reads too (capNowOf): a raise taken shows in the
  // run's cost.cap_usd and its budget card, never the old cap.
  const paneBudget = launch?.pane ? paneBudgetNowOf(launch, records.entries) : undefined;
  // A lower cap a message carried reads from that message's write, before the claim journals it.
  // A raise that cannot wake the turn takes effect on the card immediately, before another message can land it.
  const heldRaise = commands.findLast((c) => c.kind === "raise" && !c.refused && c.takenAt === null && (c.body as { wakes?: boolean })?.wakes === false)?.body as { capUsd: number } | undefined;
  const capUsd = paneBudget ? paneBudget.capUsd : (loweringOf(commands, records.entries)?.capUsd ?? heldRaise?.capUsd ?? capNowOf(launch?.maxCostUsd, records.entries));
  // The budgets that cap is split into, as its newest raise its runner took left them (read only for a run that has them).
  const limits = launch?.limits ? (heldRaise ? limitsAfterRaisesOf : limitsNowOf)(launch.limits, await commandsNow()) : undefined;
  // Ended, with a computer's time its ledger refused still to be booked by the run's next claim: who charges it.
  const rest = limits && FINAL_STATES.includes(stored.state) ? { owed: ((await store.computerIntervals?.owedForRun?.(runId)) ?? []).map((one) => one.provider) } : undefined;
  const meta: RunViewMeta = {
    ...(capUsd !== undefined ? { max_cost_usd: capUsd } : {}),
    ...(limits ? { limits, allowances_used: allowancesUsedOf(limits, records.entries as readonly EntryLike[], launch!.features?.turn_budget_v1 ? turnRate(launch!.turnRates, runId) : rateOfLimits(launch!.limits), process.env, rest) } : {}),
    ...(Object.keys(answers).length ? { approvals: answers } : {}),
    ...(stoppedByPerson(runRow, row.kind) ? { stop_ended: true as const } : {}),
    ...(stoppedByPerson(runRow, row.kind) || asked ? { stopped_after: usersOf(rows), ...(stoppedByTeam(commands) ? { stopped_by_team: true as const } : {}), ...(pausedFor ? { paused_for: pausedFor } : {}), stopped_at_computer: stoppedAtComputer(commands) } : {}),
  };
  // The budget card the run shows while it stands parked at its cap, from its journal's agentrun.budget park (none once a
  // raise clears it). Read over the same meta cap and rows the card's figures and time come from.
  const capEntries = figuresFor(await commandsNow())(records.entries);
  const budget = budgetOf(capEntries, { meta, rows, updatedAt: iso(updatedAtMs) },
    () => launch?.features?.turn_budget_v1 ? turnRate(launch.turnRates, runId) : rateOfLimits(launch?.limits));
  const stoppedAtCap = runRow.state === "stopped" && !lookingBack ? stoppedAtCapOf(capEntries, { meta }) : undefined;
  // How it wound down for its cap (run-view.ts windDownOf), under the cap it has now; its end-of-run turns' entries are
  // learning's, never the job's.
  const reflectTurns = reflectRanges(records.submissions ?? [], records.entries);
  const windDown = windDownOf(capEntries, capUsd, (id) => inReflect(reflectTurns, id));
  const paidCallsRefused = paidCallsRefusedOf(records.entries, (id) => inReflect(reflectTurns, id));
  const folderSyncFailed = folderSyncFailedOf(records.entries);
  const budgetPause = activePauseOf(capEntries);
  const pause = pauseState(withPauseRequest ? await store.pauseRequest(runId) : "none", appliedPause(runRow, records.entries), terminal);
  // The browser hand-over the agent waits on (E2c's reader over the run's hand-over entries and hand-back commands), read
  // against the server's clock. Only a run with a hand-over entry fetches its commands, so a run with none reads none and
  // makes no extra store read beyond the one a running run's stop and cancel already make.
  const browserAsk = records.entries.some((e) => e.kind === BROWSER_HANDOVER_KIND)
    ? browserAskOf(records.entries as unknown as Parameters<typeof browserAskOf>[0], await commandsNow(), deps.now?.() ?? Date.now())
    : undefined;
  // The agent's ask on its desktop or phone, read the same way (computer-commands.ts): only a run with one fetches its rows.
  const computerAsk = records.entries.some((e) => e.kind === COMPUTER_HANDOVER_KIND)
    ? computerAskOf(records.entries as unknown as Parameters<typeof computerAskOf>[0], await commandsNow(), deps.now?.() ?? Date.now())
    : undefined;
  // The person's messages its runner has not taken yet (steer rows neither taken nor refused): the file path's `submitted`.
  // A run that waits on its person (a parked question) and has just been answered reads as going on from the answer's
  // row, never input_required again until its runner places it, as main's run read once the message was submitted.
  // Read only for a run not working now (a working run reads working anyway), so a run list adds no read for those; and
  // only a message that may answer a person counts (a trigger's, answers: false, never does: it waits, untaken, for a turn of its own after the answer).
  // A run paused idle waits on no answer, so there a trigger's message counts too: it wakes the run (claimableIn).
  // A run parked at its cap counts its raises not taken yet the same way: raised, it reads as going on from the raise's
  // row, never input_required again until its runner takes it (and parks it anew if the raise falls short). A message
  // can open a turn limit too, unless marked to wait out this park (`wakes: false`, as claimableIn reads it).
  // A run opened again since a turn of it was stopped or broke off asks nobody, so there a trigger's message counts too: it
  // is the one that opened it. Not once it parked since, for what no message answers. A subagent's entries, which come after
  // the root's, say nothing here.
  // While a stop is asked for and its end isn't written, that end decides instead of the above: a message counts exactly
  // when the end will open the run for it (opensAfterStop), one whose turn stands on a person included.
  const opens = asked ? new Set(await store.opensAfterStop(runId)) : undefined;
  const lastOfRoot = records.entries.findLast(({ kind, conversationId }) => conversationId === ROOT_CONVERSATION_ID && (kind === KINDS.end || startsTurn(kind)));
  const openedAgain = stored.state === "running" && lastOfRoot?.kind === KINDS.end && (lastOfRoot.data as { state?: unknown } | undefined)?.state === "stopped";
  const pending = (command: { id: number; kind: string; takenAt: number | null; refused: string | null; body: unknown }) => {
    if (opens) return opens.has(command.id);
    const body = command.body as { answers?: unknown; wakes?: unknown; max_turn_cost_usd?: unknown } | null;
    return command.takenAt === null && command.refused === null &&
    ((command.kind === "steer" && (budget?.kind !== "budget" ? idlePaused(stored) || ((openedAgain || body?.answers !== false) && body?.wakes !== false) : budget.limit === "turn" && (body?.answers !== false || typeof body[TURN_FIGURE_FIELD] === "number") && body?.wakes !== false)) || (command.kind === "raise" && budget?.kind === "budget" && (budget.limit !== "turn" || typeof body?.[TURN_FIGURE_FIELD] === "number")));
  };
  const submitted = terminal || row.kind !== "agentic" || (working && !opens) ? 0 : (await commandsNow()).filter(pending).length;
  // What a person answered that its runner has not taken yet (RunView.answersSent): the one place that says so.
  const untaken = commands.filter((command) => command.takenAt === null && command.refused === null);
  // At a turn limit, the first opener decides. A steer left from the refused turn has no figure field
  // even before release marks it wakes: false. A new opener has a number or an explicit clear (messageAtWrite).
  const opener = budget?.kind === "budget" && budget.limit === "turn" && !asked
    ? untaken.find((command) => (command.kind === "raise" && pending(command)) || (command.kind === "steer" && pending(command) && typeof command.body === "object" && command.body !== null && TURN_FIGURE_FIELD in command.body))
    : undefined;
  const answersSent = {
    turnOpened: opener?.kind === "steer",
    calls: new Set(untaken.flatMap((command) => {
      const call = command.kind === "approve" || command.kind === "deny" ? (command.body as { approval?: unknown } | null)?.approval : undefined;
      return typeof call === "string" ? [call] : [];
    })),
    raise: budget?.kind === "budget" && untaken.some((command) => command.kind === "raise" && pending(command)),
  };
  const outcome = terminal ? STATUS_OF[row.state as Exclude<RunReadState, "running">] : undefined;
  // A cancel the person asked for reads cancelled from the 202 on, while the runner is still cutting the turn: its command
  // row (not refused) is the request, so a poll never reads working or completed between the request and the end.
  const cancelling = !terminal && (await commandsNow()).some((command) => command.kind === "cancel" && command.refused === null);
  const view: RunView = {
    ...(launch?.mediaProgram ? { mediaProgram: true } : {}),
    id: row.id,
    agentId: row.agent,
    harness,
    ...(launch?.modelAccess || launch?.modelAccessMoves ? { modelLogin: (launch.modelAccess ?? launch.modelAccessMoves!.login).provider } : {}),
    ...(launch?.existingComputer ? { existingComputer: true as const } : {}),
    ...(row.importedFrom ? { imported: { source: row.importedFrom.source, session: row.importedFrom.session } } : {}),
    kind: row.kind,
    ...(outcome ? { outcome } : {}),
    ...(cancelling ? { finishing: "cancelled" as const } : {}),
    // A cancel is the run's outcome 'cancelled', never its state alone: a person's stop is stopped too, and is no cancel.
    cancel: runRow.outcome === "cancelled" || cancelling,
    working,
    ...(!terminal && live && heldForClients(records.entries) ? { held: true } : {}),
    submitted,
    ...(answersSent.calls.size || answersSent.raise || answersSent.turnOpened ? { answersSent } : {}),
    ...(untaken.some((command) => command.kind === "steer") ? { messageSent: true as const } : {}),
    updatedAt: iso(updatedAtMs),
    rows,
    ofChild: childRow(records.entries as never),
    turns,
    ...(approvals.size ? { approvals } : {}),
    // The cap pause's words, so the moment reads paused for a store budget park (the write half's raiseCap/sendMessage read
    // moment.paused/pausedWords); the file path's turns-based pausedAt gives nothing over the store. A stopped run is not
    // paused: a raise is refused until a message opens it again, so that message must not be refused for the cap.
    ...(budget?.kind === "budget" && runRow.state !== "stopped" ? { pausedWords: budget.said } : {}),
    ...(budget?.kind === "budget" && budget.limit === "turn" && runRow.state !== "stopped" ? { turnPaused: true as const } : {}),
    // The park's own id: a raise's answer names the follow-up the runner sends for this pause (raiseFollowUpId).
    ...(budget?.kind === "budget" && budgetPause !== undefined && runRow.state !== "stopped" ? { pause: budgetPause } : {}),
    // The pause and the turns after it are the root's: a subagent's own messages, listed after them, are none.
    ...(idlePaused(stored) ? { idlePaused: true, ...(restTakesWakes(records.entries.filter(({ conversationId }) => conversationId === ROOT_CONVERSATION_ID)) ? { takesWakes: true } : {}) } : {}),
    ...(launch?.pane ? { pane: stored.state === "parked" ? ("parked" as const) : live ? ("live" as const) : ("waiting" as const) } : {}),
    // A live pane's turn, as its loop told it last (PANE_TURN): busy, it works; idle or untold, it is between turns.
    ...(launch?.pane && live && (records.entries.findLast((entry) => entry.kind === PANE_TURN)?.data as { busy?: unknown } | undefined)?.busy === true ? { paneBusy: true } : {}),
    meta,
  };
  // Workflows and media programs record their structured output on the end entry.
  const end = row.kind === "workflow" || launch?.mediaProgram ? records.entries.findLast((entry) => entry.kind === KINDS.end) : undefined;
  const output = (end?.data as EndData | undefined)?.output ?? null;
  // Why a failed run failed, as the end it is served by kept it: a look-back's kept end (its job's), else its newest end.
  const servedEnd: Pick<EndData, "state" | "stop" | "outputTokens" | "cause" | "runnerLost" | "modelKeySpent" | "review" | "byItself" | "brokeOff" | "noComputer"> | undefined = lookingBack ?? (records.entries.findLast((entry) => entry.kind === KINDS.end)?.data as EndData | undefined);
  // Its newest turn broke off by itself, and nobody has asked the run to stop since. A run no wake of its own may open
  // (no `brokeOff`) is held for its person, and its host's stop leaves it so (store/own-wake.ts heldBackAt).
  if (servedEnd?.byItself === true && stopsStanding(commands).every(({ body }) => servedEnd.brokeOff !== true && byHostAlone(body))) {
    meta.broke_off = true;
    if (servedEnd.noComputer === true) meta.no_computer = true;
  }
  // An escalated run's review, as that end kept it (a workflow's escalate node, or an agentic run's x-landed).
  const review = servedEnd?.review;
  const stop = stopEvidenceOf(records.entries, servedEnd, lookingBack !== undefined);
  // Its class, when its end kept one this server knows (a run's process writes its end: anything else is not served).
  const failureCause = isFailureCause(servedEnd?.cause) ? servedEnd.cause : undefined;
  const runnerLost = servedEnd?.runnerLost === true;
  const wentOn = wentOnFrom(records.entries);
  const cutTokens = stop ? servedEnd?.outputTokens : undefined;
  const planLimit = launch?.modelAccess ? planLimitNowOf(records.entries) : undefined;
  // What its decisions booked (their own session, never on the usage row, which counts its model requests and paid tools).
  const booked = bookedSpend(records.entries as never, "decisions");
  const decisions = booked.requests ? booked : undefined;
  const model = bookedSpend(records.entries as never, "model");
  // An ended run's booking by the one rule its end stored its cost by (metrics.ts runCostOf), read in the same snapshot as
  // its state: its so-far figures beside a stored unknown (costOfView reads the figure itself from the stored column). A
  // workflow's end stores it by the same rule (workflow-spec.ts); a native run's end reads its own, so it keeps the
  // reading below.
  // A pane's too while it goes on: its turns are its session's, so it has no usage row to read its cost from.
  const idleCost = idleBooking(records.entries as never, model, !lookingBack && stoppedByPerson(runRow, row.kind));
  const liveCost = !lookingBack && runRow.state === "running" ? inFlightBooking(records.entries as never, turns.cut) : undefined;
  const bookedCost = idleCost ?? liveCost ?? bookedCostOf(row, native !== undefined, records.entries, launch?.pane !== undefined);
  const endCost = bookedCost?.requests ? bookedCost : undefined;
  const endSaid = (records.entries.findLast((entry) => entry.kind === KINDS.end)?.data as EndData | undefined)?.costUsd;
  // A run looking back has no end of its own stored yet (its job's is kept apart): its cost is its booking so far, by the
  // rule its end will store it by, and nothing is healed.
  const endSaidCost = endCost && !lookingBack ? endSaid !== undefined : false;
  const endUnread = !lookingBack && bookedCost !== undefined && !endCost && endSaid === null;
  // The requests its end booked cut, read where its cost is its booking's (endCost).
  const endCuts = endCost ? endCutsOf(records.entries as never) : 0;
  // A person's stopped turn reads as running. It skips both the report check and the heal.
  const checkCost = lookingBack || row.state === "running" ? undefined : reportCheck(endCost, runRow, records.entries as never);
  const factory: StoreRun["factory"] = deps.factory ? {
    lifecycle_version: await store.runs.changesHead(),
    ...factorySource(launch, harness),
    ...(deps.factory === "kept" ? {} : { observation: await factoryObservation(store, launch, live, liveRow?.updatedAt, deps.now ?? Date.now) }),
    last_activity_at: factoryLastActivity(records),
    github: unshown ? null : factoryGithub(launch, (text) => withoutLoopback(redacted(text, values))),
    children: terminal || FINAL_STATES.includes(runRow.state) || unshown ? [] : await factoryChildren(store, runId, records, (text) => withoutLoopback(redacted(text, values))),
  } : undefined;
  // A stop given as that end was committed is refused by it, though answered as having stopped: the run reads stopped, so no
  // host hands it a key on its own. A person's later message is newer than the stop.
  const stopRefused = servedEnd?.modelKeySpent !== undefined && stopHolds(await commandsNow());
  const holdEntries = records.entries.map(({ kind, data }) => ({ kind, data }));
  const holdFinishing = heldIn(holdEntries)?.state === "ended" || holdFinishingIn(holdEntries);
  // A turn's hold lasts until the next turn starts or the run ends: a message that reopens an ended run is not answered by
  // the turn held before that end. A run paused idle keeps it: no runner holds the run then, and nothing came after the turn.
  const turnHeld = (live || idlePaused(stored)) && !lookingBack && !launch?.pane && row.kind === "agentic" && holdStands(records.entries, ({ kind }) => kind === HOLD_TURN, (kind) => startsTurn(kind) || kind === KINDS.end);
  const mediaFailure = launch?.mediaProgram && !lookingBack ? (end?.data as EndData | undefined)?.mediaFailure : undefined;
  return { ...(factory ? { factory } : {}), ...(cli_learning ? {cli_learning}:{}), ...(sdk ? {sdk}:{}), ...(native ? {native}:{}), row, runRow, launch, paneCeilingUsd: paneBudget?.ceilingUsd, rows, version, harness, learningEnd: shownEnd, shownEnd, view, unshown, ...(refusedMessages ? { refusedMessages, lostTurns } : {}), ...(computerSilentSince === undefined ? {} : { computerSilentSince }), afterMessageId, lastCommandId: (await commandsNow()).at(-1)?.id ?? 0, values, live, updatedAtMs, lastProgressAt, budget, ...(stoppedAtCap ? { stoppedAtCap } : {}), pause, browserAsk, computerAsk, ...(!asked && !stopRefused && servedEnd?.modelKeySpent ? { keySpent: servedEnd.modelKeySpent } : {}), holdFinishing, approvalsMode, output, ...(review ? { review } : {}), ...(stop ? { stop } : {}), ...(mediaFailure ? { mediaFailure } : {}), ...(failureCause ? { failureCause } : {}), ...(runnerLost ? { runnerLost } : {}), ...(wentOn === undefined ? {} : { wentOnFrom: wentOn }), ...(cutTokens !== undefined ? { cutTokens } : {}), ...(planLimit ? { planLimit } : {}), structured, outputSchema, outputSelects, writesReport, decisions, model, windDown, paidCallsRefused, folderSyncFailed, ...(endCost ? { endCost, endSaidCost } : {}), ...(endUnread ? { endUnread } : {}), ...(endCuts ? { endCuts } : {}),...(checkCost ? { checkCost } : {}), ...(lookingBack ? { lookingBack: true } : {}), ...(turnHeld ? { turnHeld: true as const } : {}), ownLearning, ...(absorbedAtWork === undefined ? {} : { absorbedAtWork }) };
}

/** Run read `read` (a run still going, as the store holds it) as the end `ended` keeps (its state, summary and end time:
 *  the end a run looking back keeps), its cost as read. */
function keptRead<T extends NonNullable<Awaited<ReturnType<typeof readRun>>>>(read: T, ended: RunRow): T {
  const { endedAt: _endedAt, summary: _summary, ...rest } = read;
  return { ...rest, state: runReadState(ended, read.kind), ...(ended.endedAt !== null ? { endedAt: iso(ended.endedAt) } : {}), ...(ended.summary !== null ? { summary: ended.summary } : {}) } as T;
}

/** A run's learning as the view shows it: its end from the store (what it held for the owner's OK as it reads now), in a
 *  person's words cut of the host's secrets now. */
function learningViewOf(learningEnd: Learning | null, shown: Shown): unknown {
  if (!learningEnd) return null;
  return learningView(learningEnd, shown);
}

/** A run's learning before its end: the corrections its # Learned section holds and the learned workflows its claims
 *  laid, until its end-of-run turn starts; then looking back. */
function underWay(started: NonNullable<RunLaunch["learning"]>, laid: ReturnType<typeof laidOf>, reflect: Reflect | undefined, at: string): Learning {
  return reflect ? { state: "reflecting", reason: null, detail: said.reflecting, at } : { state: "seeded", reason: null, detail: said.seeded(correctionCount(started.section), laid.workflows.length), at };
}

/** The cost a run's view shows (runs.ts cost): its rows' cost, else what the store kept, and its cap. */
function costOfView(run: StoreRun): Record<string, unknown> {
  const imported = Boolean(run.row.importedFrom);
  // The stored cost the view folds with the rows' usage: an ended run's is its row's column (number or null, so a run the
  // store kept no cost for reads null, not 0, as the file path's run.costUsd = row.costUsd ?? null did). A run still going has
  // no stored cost (its column is written only at the end), so it reads undefined, which costView turns into 0 before any
  // request — never null.
  const stored = run.row.state === "running" ? undefined : run.runRow.costUsd;
  // The most it can have cost, when that is what its end stored (RunRow.costAtMostUsd): the view is a reader that says
  // "at most", so it shows that figure, marked upper_bound.
  const storedAtMost = run.row.state === "running" ? null : run.runRow.costAtMostUsd;
  // Its decisions' booked cost joins its usage row's (costView), one unknown making it unknown.
  const decisions = run.decisions;
  // An ended run that booked its requests reads the cost its end stored by its booking (runCostOf), the answer the list,
  // usage and stats read too. Its end reads that cost again when a read fails (loop.ts readAgain), and stores it unknown
  // only when the booking could not be read within the end's bound: then this read, which reads the booking in the
  // snapshot that read its state, says what the booking says (a figure, or unknown with what is known so far), so a late
  // read heals on the next GET and never reads as a null with no reason. An end that wrote no cost (a spec that reads
  // none) left the column alone: the booking is the answer then too.
  const booked = run.endCost;
  const said = booked !== undefined && run.endSaidCost === true && !run.checked?.storedCeiling;
  // Its cost in the Cost's words (CostWords), each figure by the one rule (costWordsOf): a hold is never spend, so while
  // the total is unknown each held request counts as not priced, and a bound says its exact part and held count beside it.
  // A run still going or ended unbooked: its usage row joined with its decisions' booking (costWordsOfView). An imported
  // run: what the import stored, exact, else the catalog's estimate it kept beside it (costOfRun). An ended run that
  // booked its requests: its booking's words, or, where its end stored a figure, that figure, with what the booking says
  // beside it only where the two agree (the same unknown, the same bound); a bound its end stored is said so
  // (cost_upper_bound), the bound the list and the column read too.
  const bookedWords = booked ? costWordsOf([booked]) : undefined;
  // The end's bound stays fixed. Its exact subtotal and unpriced count follow
  // the same receipt check as the tool lines, even when that check failed.
  const words = storedAtMost !== null && run.checked && bookedWords
    ? { ...bookedWords, usd: storedAtMost, upper_bound: true as const }
    : !booked ? (imported ? { usd: costOfRun(run.runRow) } : costWordsOfView(run.rows, stored, decisions)) : !said ? bookedWords! : stored !== null && stored !== undefined ? { usd: stored } : storedAtMost !== null ? { ...(bookedWords!.upper_bound ? bookedWords : {}), usd: storedAtMost, upper_bound: true as const } : bookedWords!;
  const usd = words.usd;
  // A run whose end stored its cost unknown and whose booking this read finds no request in, its cost unknown with
  // nothing else to say why (no charge counted unpriced, no bound): the booking could not be read. Said in `unknown`,
  // never a bare null.
  const unread = run.endUnread && usd === null && words.unpriced === undefined && !words.upper_bound ? { unknown: "booking_unread" as const } : undefined;
  const counted = words.so_far_usd !== undefined && words.unpriced !== undefined ? { so_far_usd: words.so_far_usd, unpriced: words.unpriced } : undefined;
  const upper = words.upper_bound ? { upper_bound: true as const } : undefined;
  // The requests its end booked cut (still out when it could wait no longer): counted at their hold in a bound, or among
  // the unpriced with none, and said, so neither reads as a figure with no reason.
  const endCut = run.endCuts ? { cut_at_end: run.endCuts } : undefined;
  // A request billed to a person's plan costs no dollars, however it ended (the kernel's turnCostOf): every reader counts it
  // $0, so it is in no unpriced count; what it used on the plan is said beside the figure, and which plan: a run on an
  // OpenCode Go login its host supplies, on that plan; else one on the login's harness, on Claude Code's login
  // (claude-login.ts), and any other, on the ChatGPT sign-in. Read with its model
  // requests (bookedSpend "model"): a request booked twice is one, as it is one request.
  const plan = run.model.plan.requests ? run.model.plan : undefined;
  const on = run.view.modelLogin === GO_HOST_LOGIN ? "opencode_go" : run.harness === LOGIN_HARNESS ? "claude_code" : "chatgpt";
  // Beside its figure: while it is unknown, what is known so far; at $0 with every model request on a free model (and no
  // decision of its own), that it is free.
  const soFar = counted ?? (imported || decisions?.requests ? undefined : freeOf(run.rows, usd));
  // The run's cap as it stands (its view's meta: the newest raise's, else the launch's).
  const cap = run.view.meta.max_cost_usd;
  const tokens = tokensOfView(run);
  // The budgets the cap is split into, as given (run-limits.ts): none on a run started without them.
  const limits = run.view.meta.limits;
  // What each has paid, unknown whenever the run's cost is: a booking no read found is in no sum here either.
  const used = run.view.meta.allowances_used?.map((one) => (usd === null ? { provider: one.provider, usd: null } : one));
  // An end written with its cost or metrics unknown for want of an answer: whether its runner still reads them again
  // (`pending`) or gave up (`gave_up`), so a reader of the stored figure (the list, usage, the learning bill, the money
  // rule) knows a null there is not for good, or is.
  const repair = run.repair ? { repair: run.repair } : undefined;
  return { usd, basis: basisOfView(run, words), charge_state: null, cap_usd: cap ?? null, ...(limits ? { limits: limitsBody(limits) } : {}), ...(used ? { allowances_used: used } : {}), ...(soFar ?? {}), ...(upper ?? {}), ...(unread ?? {}), ...(endCut ?? {}), ...(repair ?? {}), ...(plan ? { plan: { requests: plan.requests, tokens: plan.tokens, on } } : {}), ...(tokens ? { tokens } : {}) };
}

/** What run `runId`'s paid tool calls cost, the run read's `cost.tools_usd` (server.ts allInViewOf): the charges its
 *  paid-tools session booked (a monid endpoint's, a priced MCP tool's, Parallel's behind the web tools, the browser's
 *  time) and the decisions Parallel charged on its own API (store-reads/decisions.ts chargedByParallel), joined and rounded by the one rule its `usd` is (costWordsOf), less those in its end-of-run turn, which are
 *  learning's as that turn's model requests are (runCostOf). A part of `usd`, never added to it; 0 with none. Null when
 *  a charge left in it is unknown or counted at its hold; while the run is at work
 *  (not ended, stopped or failed), as its `usd` is the view's snapshot and a paid call booked after it would be read here
 *  and not there (an ended run's record no longer moves); and for an imported, native or SDK run, whose `usd` is its import's or its
 *  harness's own figure, with no booking of its paid tool calls (a native or SDK run never opens the paid-tools session),
 *  and for an unknown run. A browser a create race left running that the run never held is in none of it: its time is
 *  absorbed (run-usage.ts withoutAbsorbed), booked in `usd` and never billed. Nor is a charge sent on the run's own model
 *  key (a fal job through the model gateway, run-usage.ts withoutModelKeyed): the gateway bills that key for it beside the
 *  run's model requests, so it is in `usd` with them. Nor is a paid call the run ended with no figure for (cut or still
 *  out, or settled with none: run-usage.ts unpricedPaidCalls): it is absorbed (`cut_unpriced`), its cost unknown in `usd`
 *  and never billed. On live usage a pending report instead keeps `tools_usd` unknown until priced. */
export async function toolsUsdOverStore(store: Store, runId: string): Promise<number | null> {
  return (await paidPartsOverStore(store, runId)).tools_usd;
}

type PaidParts = { tools_usd: number | null; absorbed_usd: number | null; exactBill?: { usd: number; billable_usd: number }; exactKnownUsd?: number };

/** The job's tool cost and its non-billable cost. The internal absorbed_usd includes every line
 *  with billable false, including retries without an absorbed tag. An unknown excluded cost makes
 *  the deduction unknown. Imported, native and SDK runs have no such lines. */
export async function paidPartsOverStore(store: Store, runId: string, atWork?: number | null, bound?: CostWords, checked?: CheckedReceipts): Promise<PaidParts> {
  const runRow = await store.runs.get(runId);
  if (!runRow) return { tools_usd: null, absorbed_usd: null };
  const launch = await launchOf(store, runId);
  if (runRow.importedFrom || launch?.native || launch?.sdk) return { tools_usd: null, absorbed_usd: 0 };
  const ended = FINAL_STATES.includes(runRow.state);
  // At work, the view's `usd` is the one this subtracts from: what its own read found absorbed, when the caller has it.
  if (!ended && atWork !== undefined) return { tools_usd: null, absorbed_usd: atWork };
  // Light (LIGHT_JOURNAL): a charge and a booking are entries of their own, never a call's input, and no figure here is
  // cut of a held value, so its ends are the fixed floor's, never the view's.
  const records = await journalRecords(store.readJournal(runId, LIGHT_JOURNAL), BACKGROUND_CONTEXT);
  const entries = jobEntriesOf(records);
  const attempts = store.runAttempts ? await store.runAttempts.forRun(runId) : [];
  if (!ended) return { tools_usd: null, absorbed_usd: (await paidForCost(store, runId, entries, launch, { ended, attempts })).absorbed_usd };
  // The job, its full bound and the tools split must use the same checked receipts.
  const full = records.entries as unknown as EntryLike[];
  const atBound = bound && runRow.costAtMostUsd === bound.usd;
  const checkedReports = reportsFor(runRow, checked);
  const reports = checkedReports === undefined ? await usageReports(store, runId, atBound ? full : entries) : checkedReports;
  const rawGap = unpricedPaidCalls(entries).size > 0;
  const priced = (rows: EntryLike[]) => reports ? gapPricedEntries(rows, reports, entries) : rows;
  const paid = priced(entries);
  const checkBound = reports && atBound;
  const decisions = booksDecisions(checkBound ? full : entries) ? await decisionsOverStore(store, runId, BACKGROUND_CONTEXT, LIGHT_JOURNAL) : [];
  // The same decision receipt and claim payer as /usage apply to both sides of the bound.
  const receipts = new Map(decisions.map(receipt => [receiptIdOf(receipt), receipt]));
  const operator = checkBound ? await operatorDecisions(store, runId) : undefined;
  const rows = checkBound && store.computerIntervals ? await store.computerIntervals.forRun(runId) : [];
  const computers = { rows, at: Date.now() };
  const book = (journal: EntryLike[], bookedOnly = false) => {
    const overlap: OperatorOverlap = { rankTags: new Map(), pending: new Set() };
    return { ...overlap, ...usageLinesOf(journal, launch, receipts, { ...computers, bookedOnly }, attempts, full, { ended, operator, overlap }) };
  };
  const split = entries.length !== full.length;
  // Price the bound once, then remove learning. A learning call with no price takes the runner's amount, but the job's
  // receipts follow the job's own gap, as the tools split prices them (gapPricedEntries).
  const fullGap = checkBound && split ? unpricedPaidCalls(full).size > 0 : rawGap;
  const pricedFull = checkBound && split ? priced(full) : undefined;
  const job = pricedFull ? jobEntriesOf(records, pricedFull) : paid;
  const covered = !pricedFull || computeCovered(pricedFull, rows);
  const booked = checkBound ? book(job, split && covered) : undefined;
  const whole = pricedFull ? book(pricedFull) : booked;
  // The host settles a whole claim, including learning. Only the full journal can
  // match that total. Without a booking we cannot assign the excess to either part.
  const before = whole && { usd: whole.total.usd, unpriced: whole.total.unpriced };
  if (whole) includeOperatorDecisions(whole, operator, attempts);
  const unassigned = split && (whole?.total.usd !== before?.usd || whole?.total.unpriced !== before?.unpriced);
  const bill = covered && !unassigned && booked && bound && bound.unpriced && retriesPriced(entries, attempts, bound.unpriced)
    ? billAtBound(bound, booked, whole) : undefined;
  const exactBill = bill !== undefined && booked && booked.total.usd !== null
    ? { usd: booked.total.usd, billable_usd: bill } : undefined;
  const parallel = parallelChargedDecisions(decisions);
  // A charge sent on the run's own model key (a fal job through the model gateway) is the key's: its gateway bills it beside
  // the run's model requests, so it is in `usd` and never in `tools_usd` (run-usage.ts withoutModelKeyed).
  // The tools split reads the same corrected receipts as the bill (gapPricedEntries): a confirmed redirect prices its
  // source at the runner's amount and undoes only its copy, so unrelated acknowledgements keep their journaled prices.
  const tools = paid;
  // The host's ranked prices and its payer rule apply to the split; a pending report leaves it unknown.
  // The raw journal owns the non-billable sum: a call whose source price only a redirect report holds stays unknown there.
  // A confirmed redirect from a call the raw journal has no price for prices that call: count non-billable time on the
  // corrected lines so the original gap cannot hide a known bill. Otherwise (no redirect, a refused or pending one, or
  // one from another receipt) the raw journal owns that sum.
  const raw = rawGap && reports && redirectPricesGap(entries, reports) ? paid : entries;
  const cost = await paidForCost(store, runId, exactBill && fullGap ? job : tools, launch, { raw, attempts });
  const absorbed_usd = booked ? infraUsdOf(booked.lines) : cost.absorbed_usd;
  const billable = cost.billable;
  if (!billable) return { tools_usd: null, absorbed_usd };
  const words = costWordsOf([bookedSpend(withoutModelKeyed(billable), "paid"), ...(parallel.size ? [bookedDecisionsOf(entries, parallel)] : [])]);
  // The job's own known part: the view's subtotal also counts learning turns.
  const exactKnownUsd = exactBill !== undefined ? booked?.total.so_far_usd : undefined;
  return { tools_usd: words.upper_bound ? null : words.usd, absorbed_usd, ...(exactBill !== undefined ? { exactBill } : {}), ...(exactKnownUsd !== undefined ? { exactKnownUsd } : {}) };
}

/** A run's job and follow-up turns (each round's end-of-run turn left out), as its `usd` reads them (learn/ledger.ts
 *  roundsLooked). */
function jobEntriesOf(records: Awaited<ReturnType<typeof journalRecords>>, entries = records.entries as unknown as EntryLike[]): EntryLike[] {
  const turns = reflectRanges(records.submissions ?? [], records.entries);
  return entries.filter((entry) => !inReflect(turns, Number(entry.id)));
}

/** Read the attempts in the same snapshot as the job entries. A later attempt on the same turn
 *  determines whether to exclude the cost of an unfinished request. */
async function nonBillableOfRecords(store: Store, runId: string, records: Awaited<ReturnType<typeof journalRecords>>, ended = false, launch?: RunLaunch): Promise<number | null> {
  return (await paidForCost(store, runId, jobEntriesOf(records), launch, { ended })).absorbed_usd;
}

/** Only paid calls marked cut_unpriced may be unknown. Reconstruct the known job cost for
 * learning room, then deduct every known non-billable line once. Bounds are not exact. */
export async function knownLinesOverStore(store: Store, runId: string, checked?: CheckedReceipts): Promise<{ usd: number; billable_usd: number } | undefined> {
  const runRow = await store.runs.get(runId);
  if (!runRow || !FINAL_STATES.includes(runRow.state)) return undefined;
  const launch = await launchOf(store, runId);
  if (runRow.importedFrom || launch?.native || launch?.sdk) return undefined;
  const records = await journalRecords(store.readJournal(runId, LIGHT_JOURNAL), BACKGROUND_CONTEXT);
  const entries = jobEntriesOf(records);
  // Its calls as /usage bills them (billedEntries): a source whose redirect was refused at the runner's recorded amount,
  // never left out as a call with no figure, so these lines are never below what /usage bills.
  const checkedReports = reportsFor(runRow, checked);
  const reports = checkedReports === undefined ? await usageReports(store, runId, entries) : checkedReports;
  // The tools line retains an unchecked receipt, but its ceiling cannot establish a bill.
  if (reports === null) return undefined;
  // As on the tools line, a redirect alone must leave unrelated
  // acknowledgements at their journaled prices.
  const rawGap = unpricedPaidCalls(entries).size > 0;
  const billed = gapPricedEntries(entries, reports);
  // A missing acknowledgement withholds the destination from the display
  // only. The known lines still include its durable charge.
  if (!reports.pendingRedirects?.length && !rawGap && !unpricedPaidCalls(billed).size) return undefined;
  const { billable, absorbed_usd: absorbed, lines, priced } = await paidForCost(store, runId, billed, launch, { leaving: "cut_unpriced" });
  if (!billable) return undefined;
  // A CLI run whose model worked with nothing booked (its requests went past its proxy) has no known model cost, as its
  // booking reads it (bookedCostOf): never a known bill without it.
  const known = runCostOf(billable, { unbooked: isCliRecord(records.entries as never) && cliModelWorked(records.entries as never) });
  // Any other part with no figure leaves the booking unknown (usd null); a bound leaves it a bound (atMost).
  if (known.usd === null || known.atMost > 0) return undefined;
  // The gross keeps every priced line but the unpriced calls and unheld browser time: the operator's turns and untagged
  // retries are in it once each, whatever their charger. Unheld browser time is restored from its own lines.
  const gross = runCostOf(withoutAbsorbed(priced, true), { unbooked: isCliRecord(records.entries as never) && cliModelWorked(records.entries as never) });
  const restored = infraUsdOf(lines.filter(line => line.absorbed === "create_race"));
  if (gross.usd === null || gross.atMost > 0 || restored === null || absorbed === null) return undefined;
  const usd = Math.round((gross.usd + restored) * 1e12) / 1e12;
  const billable_usd = billableUsdOf(usd, absorbed);
  // Removing a copied charge or overriding a stored figure can leave
  // nothing priced. A newly partial total cannot establish a zero bill.
  // An existing journal gap with no stored figure keeps its known lines.
  if (billable_usd === 0 && hasRedirect(reports) && (!rawGap || runRow.costUsd !== null)) return undefined;
  return billable_usd === null ? undefined : { usd, billable_usd };
}

/** Keep learning room on the job's gross cost even when some lines are excluded from its bill. */
export function billableOfRead(usd: unknown, jobUsd: number | null, absorbed: number | null, known?: { readonly usd: number; readonly billable_usd: number }): { billable_usd: number | null; usd: number | null } {
  return { billable_usd: billableUsdOf(usd, absorbed) ?? known?.billable_usd ?? null, usd: jobUsd ?? known?.usd ?? null };
}

/** Deduct each non-billable line once. An unknown split leaves the bill unknown. */
export function billableUsdOf(usd: unknown, nonBillable: number | null): number | null {
  if (typeof usd !== "number" || nonBillable === null) return null;
  return nonBillable === 0 ? usd : Math.max(0, Math.round((usd - nonBillable) * 1e12) / 1e12);
}

/** Run `runId`'s costs as GET /runs/{id} reads them (server.ts allInViewOf): its path and figures (`all`,
 *  store-reads/learning.ts runAllInOverStore; undefined for an unknown run) with `own`, the cost its view read, and its
 *  `tools_usd` and `absorbed_usd` (paidPartsOverStore). The run's own reads (runOwnOverStore: its row, its ledger row) and its journal are in
 *  one snapshot of the store: a follow-up that opens the run again between the two reads never puts its paid calls
 *  beside the previous end's `usd` (run-usage.ts reads a run's lines the same way). A served run's share of its
 *  revision's spend is read after, over the agent's ledger (runAllInOf), so the snapshot, which holds SQLite's one
 *  connection, never grows with the agent's runs. `atWork`: what the view's own read found absorbed while the run was
 *  at work (StoreRun.absorbedAtWork), the `absorbed_usd` of a run still at work here, so it is read with `own`; a run
 *  that ended since reads both from the snapshot. */
export async function runCostOverStore(store: Store, runId: string, own: number | null, atWork?: number | null, unpriced = false, checked?: CheckedReceipts, bound?: CostWords): Promise<PaidParts & { all: RunAllIn | undefined; known_lines?: { usd: number; billable_usd: number } }> {
  // Read in one snapshot, built after it commits (read-ahead.ts outsideSnapshot): a long run's paid parts are summed with
  // no transaction open.
  const read = await outsideSnapshot(store, (snapshot) => costReadsAhead(snapshot, runId, own, atWork, checked, bound), async (snapshot) => {
    buildsOutside.seen?.("cost");
    const mine = await runOwnOverStore(snapshot, runId, own);
    const parts = mine ? await paidPartsOverStore(snapshot, runId, atWork, bound, checked) : { tools_usd: null, absorbed_usd: null };
    // The journal can lack a figure even when the runner priced the source of a refused redirect.
    // Live usage treats that raw gap as pending, so it need not have an absorbed line.
    const known_lines = unpriced && (parts.absorbed_usd === null || parts.tools_usd !== null)
      ? await knownLinesOverStore(snapshot, runId, checked) : undefined;
    // An ended run's ledger falls back to its stored cost for a null view.
    // A failed ceiling check or a partial redirect supersedes that amount.
    const unchecked = checked && (checked.reports === null ? checked.storedCeiling : unpriced && hasRedirect(checked.reports))
      && (await snapshot.runs.get(runId))?.epoch === checked.epoch;
    return { mine, unchecked, ...parts, ...(known_lines ? { known_lines } : {}) };
  }, readAheadSaid("cost", runId));
  const { mine, unchecked, ...parts } = read;
  const all = mine && await runAllInOf(store, mine);
  return { all: all && unchecked ? { ...all, usd: null, all_in_usd: null } : all, ...parts };
}

/** The reads runCostOverStore's build makes of run `runId`, made in its snapshot ahead of it: the run's own figures
 *  (runOwnOverStore: its row, revision, launch and ledger rows, read and summed as they are, a few rows each), then what
 *  paidPartsOverStore reads (its row, launch, journal, claims' attempts and decisions), read and not summed, past the same
 *  early returns: a run at work whose view gave `atWork` reads no journal. */
async function costReadsAhead(store: Store, runId: string, own: number | null, atWork: number | null | undefined, checked?: CheckedReceipts, bound?: CostWords): Promise<void> {
  if (!(await runOwnOverStore(store, runId, own))) return;
  const runRow = await store.runs.get(runId);
  if (!runRow) return;
  const launch = await launchOf(store, runId);
  if (runRow.importedFrom || launch?.native || launch?.sdk) return;
  const ended = FINAL_STATES.includes(runRow.state);
  if (!ended && atWork !== undefined) return;
  const records = await journalRecords(store.readJournal(runId, LIGHT_JOURNAL), BACKGROUND_CONTEXT);
  // Read whether the build asks for them or not: a read the build makes and this did not is a miss.
  if (store.runAttempts) await store.runAttempts.forRun(runId);
  // The runner ledger row's mismatches (run-usage.ts usageReports), which billedEntries reads.
  const atBound = ended && bound && runRow.costAtMostUsd === bound.usd;
  if (ended && reportsFor(runRow, checked) === undefined) {
    await usageReports(store, runId, atBound ? records.entries as readonly EntryLike[] : jobEntriesOf(records));
  }
  const operator = await operatorDecisions(store, runId);
  if (atBound && store.computerIntervals) await store.computerIntervals.forRun(runId);
  if (ended || operator) await decisionsOverStore(store, runId, BACKGROUND_CONTEXT, LIGHT_JOURNAL).catch(() => undefined);
}

/** How a run's cost was reached (metrics.ts CostBasis): by how its model requests were priced, as its booking says, while
 *  it booked one; else as its end stored it, or, where nothing says, an `estimate` when it cost anything (a native, SDK or
 *  imported run's figure is its harness's or the catalog's), `unpriced` when nothing was priced. */
function basisOfView(run: StoreRun, words: { readonly usd: number | null; readonly so_far_usd?: number }): CostBasis {
  if (run.model.requests > 0) return costBasisOf(run.model);
  return storedBasisOf(run.row.state === "running" ? undefined : run.runRow.metrics, words.usd ?? words.so_far_usd);
}

/** A run's tokens as its cost says them: its model requests' input (cached input apart), output, cache reads and writes,
 *  how many requests it booked, and how many of those reported no tokens (`unmetered`). From its booking while it booked a
 *  request; else from the metrics its end stored (an imported run's); undefined when neither says. A native or SDK run
 *  books one record for its whole task (`aggregate`), not one per request, so its tokens are its stored metrics' alone,
 *  with its request count unknown (left out), and none while any count is unknown (stored null), never a 0 for one. */
function tokensOfView(run: StoreRun): Record<string, number> | undefined {
  const booked = run.model;
  const aggregate = run.native !== undefined || run.sdk !== undefined;
  if (booked.requests > 0 && !aggregate) return { input: booked.tokens.input, output: booked.tokens.output, cache_read: booked.tokens.cacheRead, cache_write: booked.tokens.cacheWrite, requests: booked.requests, unmetered: booked.unmetered };
  const stored = (run.row.state === "running" ? undefined : run.runRow.metrics) as Partial<Record<"input" | "output" | "cacheRead" | "cacheWrite" | "requests" | "unmetered", unknown>> | null | undefined;
  if ([stored?.input, stored?.output, stored?.cacheRead, stored?.cacheWrite].some((value) => value === null)) return undefined;
  const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined);
  const [input, output] = [count(stored?.input), count(stored?.output)];
  if (input === undefined || output === undefined) return undefined;
  const requests = count(stored?.requests);
  if (requests === 0 && input + output === 0) return undefined;
  return { input, output, cache_read: count(stored?.cacheRead) ?? 0, cache_write: count(stored?.cacheWrite) ?? 0, ...(requests === undefined ? {} : { requests }), ...(count(stored?.unmetered) === undefined ? {} : { unmetered: count(stored?.unmetered)! }) };
}

/** An ended run's booking by the one rule its end stored its cost by (metrics.ts runCostOf). Undefined for a run still
 *  going (a pane's, `pane`, read all along), a native run (its end reads its own), or an imported one. */
function bookedCostOf(row: { readonly state: string; readonly kind: string; readonly importedFrom?: unknown }, native: boolean, entries: readonly unknown[], pane = false): RunCost | undefined {
  if ((row.state === "running" && !pane) || !(row.kind === "workflow" || (row.kind === "agentic" && !native)) || row.importedFrom) return undefined;
  return bookingTotal(entries as readonly EntryLike[]);
}

// A lower receipt cannot price work that bypassed the CLI model proxy.
function bookingTotal(entries: readonly EntryLike[]): RunCost {
  return runCostOf(entries, { unbooked: isCliRecord(entries) && cliModelWorked(entries) });
}

/** A runner can commit a lower price and lose delivery before its end. Only a
 *  priced receipt still carrying its ceiling can take that reduction. The
 *  journal reader already folded delivered charges and removed their ceilings.
 *  Recheck on a later view too: the row can have healed while the journal has
 *  stayed at the original price. */
function reportCheck(cost: RunCost | undefined, row: RunRow, entries: readonly EntryLike[]): StoreRun["checkCost"] {
  if (!cost || row.endedAt === null) return;
  // A stored total can match the journal because both still include the
  // ceiling. In that case the checked projection supersedes both figures.
  const storedCeiling = cost.usd !== null && row.costUsd === cost.usd;
  const project = receiptProjection(entries);
  if (!project && !mayHaveRedelivered(entries)) return;
  return async store => {
    const reports = await readReceiptReports(store.settings, row.id, RELEASE_MARGIN_MS).catch(error => {
      // Without an outstanding ceiling, a failed ledger read still rejects.
      if (!project) throw error;
      return null;
    });
    const redirects = reports !== null && hasRedirect(reports);
    const endCost = reports === null ? bookingTotal(project!(null))
      : !reports.committed.length && !redirects ? cost
      : bookingTotal(displayReceipts(reportedEntries(entries.slice(), reports, false), reports.pendingRedirects));
    return { endCost, checked: { epoch: row.epoch, reports, storedCeiling: storedCeiling || redirects } };
  };
}

type CostHeal = { readonly epoch: number; readonly endedAt: number; readonly costUsd: number; readonly costUpperBound: boolean };

/** What an ended run's stored cost heals to (Runs.healCost), at the end it was read at: what its end would have stored
 *  had it read its booking (endCostOf, the one rule every end writes by: its figure, a bound when a cut request's hold is
 *  counted in it), when that booking has a request and a figure while the stored cost is null with no bound. */
function healOf(endCost: RunCost | undefined, runRow: RunRow): CostHeal | undefined {
  if (!endCost || endCost.usd === null) return undefined;
  if (runRow.costUsd !== null || runRow.costAtMostUsd !== null || runRow.endedAt === null) return undefined;
  const { costUpperBound } = endCostOf(endCost);
  return { epoch: runRow.epoch, endedAt: runRow.endedAt, costUsd: endCost.usd, costUpperBound };
}

/** The start sweep's heal of run `runId` (cost-heal.ts): the same rule as its run read's (bookedCostOf, healOf), from its
 *  row, its launch and its journal alone, so a sweep over many runs reads no timeline and no learning. True when
 *  it wrote the booking's figure; a failed read or write throws, for the sweep to count. */
export async function healedOverStore(store: Store, runId: string): Promise<boolean> {
  // Read in one snapshot, its booking summed after it commits (read-ahead.ts outsideSnapshot), so the start sweep over
  // many runs never holds a transaction open while it sums one.
  const candidate = await outsideSnapshot(store, async (snapshot) => {
    const runRow = await snapshot.runs.get(runId);
    // readRun's reads alone (readRunReads): a running run's spend is summed by the build, after the snapshot commits.
    const row = runRow && (await readRunReads(snapshot, runId, BACKGROUND_CONTEXT));
    if (!runRow || !row) return;
    await launchOf(snapshot, runId);
    await journalRecords(snapshot.readJournal(runId, SERVED_JOURNAL), BACKGROUND_CONTEXT);
  }, async (snapshot) => {
    const runRow = await snapshot.runs.get(runId);
    const row = runRow && (await readRun(snapshot, runId, BACKGROUND_CONTEXT));
    if (!runRow || !row) return undefined;
    const launch = await launchOf(snapshot, runId);
    const records = await journalRecords(snapshot.readJournal(runId, SERVED_JOURNAL), BACKGROUND_CONTEXT);
    buildsOutside.seen?.("heal");
    const booked = bookedCostOf(row, Boolean(launch?.native), records.entries);
    // A partial total can show a different subtotal, but the sweep cannot heal it.
    if (!booked?.requests || booked.usd === null) return;
    return { booked, runRow, check: reportCheck(booked, runRow, records.entries as never) };
  }, readAheadSaid("heal", runId));
  if (!candidate) return false;
  const heal = healOf(candidate.check ? (await candidate.check(store)).endCost : candidate.booked, candidate.runRow);
  return heal !== undefined && (await store.runs.healCost(runId, heal, heal));
}

/** GET /runs/{id}'s answer from the store, byte-identical to runs.ts's view for the same run. Undefined for an unknown run.
 *  `readAgain`, for a reader that takes the run's result from it: a refused row cut is thrown (503), never a view with no
 *  result in it. */
export async function viewOverStore(store: Store, runId: string, deps: ViewDeps, readAgain = false): Promise<Record<string, unknown> | undefined> {
  const run = await storeRunOf(store, runId, deps, false, false, readAgain);
  return run && viewOfRun(store, runId, deps, run);
}

/** A run's status alone, for GET /v2/stats: what viewOverStore's `status` reads for the same run. An agentic run not ended,
 *  with nothing in its journal and no command row, reads queued without its view being built. Every other run is its view's:
 *  one with a cancel asked before its first claim reads cancelled from the cancel's 202 on, with its journal still empty. */
export async function statusOverStore(store: Store, runId: string, deps: ViewDeps): Promise<Status | undefined> {
  const stored = await store.runs.get(runId);
  if (!stored) return undefined;
  const kind = (await store.agents.revision(stored.revisionId))?.kind === "workflow" ? "workflow" : "agentic";
  if (kind === "agentic" && !FINAL_STATES.includes(stored.state)) {
    const [launch, empty, commands] = await Promise.all([
      launchOf(store, runId),
      journalEmpty(store.readJournal(runId, SERVED_JOURNAL), BACKGROUND_CONTEXT),
      store.commands(runId, 0),
    ]);
    if (empty && commands.length === 0 && !launch?.mediaProgram && !launch?.pane) return "queued";
  }
  const view = await viewOverStore(store, runId, deps);
  return typeof view?.status === "string" ? (view.status as Status) : undefined;
}

/** viewOverStore's answer with, while the run is at work, the non-billable cost as that read found it
 *  (StoreRun.absorbedAtWork), for the run read's cost (runCostOverStore), and whether it withholds the run (its sign-in
 *  can't be read back here), so nothing of its learning is said beside it. Rows whose cut is refused answer 503, read it
 *  again (row-cut-pool.ts RowCutUnserved): a run that ended is never read as ended with no answer for it. `readAgain`
 *  false: the run is withheld instead, for a reader that takes no result from it. */
export async function runViewOverStore(store: Store, runId: string, deps: ViewDeps, readAgain = true): Promise<{ view: Record<string, unknown>; withheld: boolean; absorbedAtWork?: number | null; checked?: CheckedReceipts } | undefined> {
  const run = await storeRunOf(store, runId, deps, false, true, readAgain);
  if (!run) return undefined;
  const read = { withheld: false };
  const view = await viewOfRun(store, runId, deps, run, read);
  return { view, withheld: read.withheld, ...(run.checked && { checked: run.checked }),
    ...(run.absorbedAtWork === undefined ? {} : { absorbedAtWork: run.absorbedAtWork }) };
}

/** Why run `runId` can't be exported, as its view says it (`not_exportable`): what a person gave it or a run of its team
 *  that stays with it, else that it does not have all the files it was started with. Undefined for a run that can. */
export async function notExportableOf(store: Store, runId: string, labels: RunRow["labels"], launch: RunLaunch | undefined): Promise<string | undefined> {
  const asks = STAYING.some((kind) => launch?.deviceAnswers?.includes(kind) || launch?.toldAnswers?.includes(kind));
  return (await showsPlace(store, runId, labels, asks)) ?? ((await filesUnfinished(store, runId, launch)) ? FILES_INCOMPLETE : undefined);
}

/** GET /runs/{id}'s answer for a run already read (storeRunOf). `read.withheld` is set to whether the answer withholds the
 *  run because this server could not read back the sign-in it was handed (its cut, or its error's words). `part`
 *  "summary": the view only a summary is taken of (summaryOfView: a listing, an end's notice), its `result` and `input`
 *  null: they are never cut or read, as the summary keeps neither. A listing and a notice are built on the server's
 *  event loop on each change of a run, and a large output read whole for each held value held it for seconds. */
async function viewOfRun(store: Store, runId: string, deps: ViewDeps, run: StoreRun & { readonly since: number }, read?: { withheld: boolean }, part: "view" | "summary" = "view"): Promise<Record<string, unknown>> {
  const { row, runRow, launch, view, unshown, values, output, review: kept, structured, outputSchema, outputSelects } = run;
  const { status, state } = statusOf(view, factsOf(run));
  const commands = part === "view" && launch?.commandSeconds && status === "completed";
  const folderFailure = run.folderSyncFailed ?? (commands ? await missedCopy(store, runId) : undefined);
  const terminal = isTerminalStatus(status);
  // A cancel reads cancelled from its 202 (status terminal) while the runner is still cutting the turn: the run is settled
  // only once the store holds its end (its row no longer running), so its end time, poll hint, timeline `final` and learning
  // come from that end, never from the optimistic status. Later tool results, withdrawals and charges still stream in.
  const ended = row.state !== "running";
  const endedAtMs = terminal && ended ? (runRow.endedAt ?? runRow.startedAt) : null;
  const shownWords = (text: string): string => withoutLoopback(redacted(text, values));
  // The answer row's text is the answer as served (whole, through redactedAnswer, once per held value set, when the row
  // was cut; else the rows' redactor over what was never cut): served again through redactedAnswer once per that set.
  const servedAnswer = (text: string | null): string | null => (text ? servedOnce(store, runId, text, values, run.since) : text);

  const finalAnswer = part !== "view" || status !== "completed" || unshown ? null
    : row.kind !== "workflow" ? answerOf(run.rows) ?? row.summary ?? null
    : run.writesReport ? await workflowReport(store.readJournal(runId, SERVED_JOURNAL), runId, BACKGROUND_CONTEXT) : null;
  // A workflow or media program's output, as its end kept it; an agentic run's, its final answer's structured part when its agent has
  // an output schema and the answer's json block (answer-json.ts jsonBlockOf) meets it (storeRunOf's `structured`), else none. Served as
  // runs.ts serves it (servedOutput): read whole first, so a held value split across two of its fields withholds it as
  // "[redacted]" (redactedOutputWhole), else each string in it cut of the values the run holds, its shape kept; none
  // while the run's sign-in can't be read back.
  const ownOutput = row.kind === "workflow" || launch?.mediaProgram ? output : status === "completed" && structured && "value" in structured ? structured.value : null;
  const served = part === "view";
  const savesFrom = served && run.folderSyncFailed ? await savesSince(store.settings, run.runRow, await store.sealedKeys.clock()) : undefined;
  const servedOutput = served && !unshown && ownOutput !== null && ownOutput !== undefined ? outputOnce(store, runId, ownOutput, values, run.since) : null;
  // A run its cap ended once its cost passed it (spend_cap_reached) keeps the answer it paid for, as main kept it: the
  // response that crossed the cap was answered and billed, so its text is the run's answer, cut as it came. So does a run
  // whose answer was cut at the model's output limit, or at the output its cap left (loop-contract's cutAnswerEnd): the
  // model wrote it and never finished, and the run still reads failed in the cut's words, so it is never taken for done.
  // Its answer is its last turn's (cutTurnRowOf), never the row's summary, which holds the cap's or the cut's words.
  // A completed run that ended on an answer the model's output limit cut (its end's stop) serves that answer the same way.
  const limitCut = status === "completed" && run.stop?.reason === OUTPUT_LIMIT;
  const keepsCut = (status === "failed" && (overCapMessage(row.summary ?? null) !== undefined || cutAnswerEnd(row.summary))) || limitCut;
  // A text the timeline cut at its cap is read whole from the journal and served as an answer row is (wholeAnswerFor).
  // Keep the legacy read exactly as it was, including a cut with no text.
  // Only a full run read can recover more text from a recorded cap cut.
  const capRow = !served || unshown ? undefined
    : keepsCut ? cutTurnRowOf(run.rows)
    : status === "failed" && run.stop?.capCutAt !== undefined ? recordedCapRow(run.rows, run.stop.capCutAt)
    : undefined;
  let capAnswer = capRow?.text ?? null;
  if (capRow?.kind === "text_block" && capAnswer !== null && (capAnswer.length >= CAPS.text || capAnswer.endsWith("...") || capAnswer === "[redacted]")) {
    const whole = (await runTimeline(store, runId, BACKGROUND_CONTEXT, { settled: true, caps: { text: Number.POSITIVE_INFINITY } }, undefined, values)).find((r) => r.id === capRow.id)?.text;
    if (typeof whole === "string") capAnswer = wholeAnswerFor(values).serve(whole);
  }
  // Why a completed agentic run with an output schema has no output (its answer still missed the schema after the runner's
  // one retry), in shown words: a JSON parse error can quote the answer.
  const outputError = row.kind === "agentic" && !unshown && structured && "why" in structured ? { output_error: shownWords(structured.why) } : {};
  // A completed run whose answer the model's output limit cut says so beside it (its end's stop, never words): the answer
  // is the model's own text as it came, and `cut` names the limit and what the answer used (openapi cutanswer/1).
  const cut = limitCut ? { cut: { reason: OUTPUT_LIMIT, output_tokens: typeof run.cutTokens === "number" && Number.isSafeInteger(run.cutTokens) && run.cutTokens > 0 ? run.cutTokens : null, message: cutNote(run.cutTokens) } } : {};
  const servedFinal = served && status === "completed" ? servedAnswer(limitCut ? capAnswer ?? finalAnswer : finalAnswer) : null;
  // What a console shows first (run-artifact.ts, openapi artifact/1): named by the run's output schema, its workflow's
  // output, or its answer, read off what is served here, so nothing a cut withheld is named. Its file is looked at only on
  // a run's own read (deps.artifactFile).
  const named = served && status === "completed" && !unshown ? runArtifactOf({ kind: row.kind === "workflow" ? "workflow" : "agentic", schema: outputSchema, output: servedOutput, finalAnswer: servedFinal, selects: outputSelects }) : undefined;
  const artifact = named && deps.artifactFile ? await withArtifactFile(named, (path) => deps.artifactFile!(runId, path)) : named;
  // A failed run's reason: the model error it ended on, in the model's own words (endErrorOf: a provider's refusal, rendered
  // from its pi.assistant error entry), else the run row's summary. A workflow's is its newest model error, when it has one.
  // It reads as the run's Timeline error row does (run-cut.ts runErrorWordsOf, main's errorWords): a refused key in plain
  // words, else cut of every secret (the view's values) and of any loopback address, so a key or a pointer the provider
  // quoted never shows, as main serves the run's error.
  const errorRow = status !== "failed" ? undefined : row.kind === "workflow" ? run.rows.findLast((r) => r.kind === "error") : endErrorOf(run, row.summary ?? null);
  const failedReason = errorRow?.text ?? row.summary ?? null;
  const errorWords = status === "failed" && !unshown ? await runErrorWordsOf({ ...deps, keyEnv: deps.keyEnv ?? (() => process.env) }, store, runId, { workflow: row.kind === "workflow" }).catch(withheldWhenNotRead) : undefined;
  const withheld = unshown || errorWords === "unreadable";
  if (read) read.withheld = withheld;
  const rowError = mediaRunError(run.mediaFailure) ?? errorOfRow(failedReason, run.stop?.reason, keptFailureCause(row.kind === "workflow", errorRow, run));
  const ownError = withFailureReason(rowError, row.kind === "workflow", errorRow, run, failedReason);
  const error = status === "failed" ? (withheld ? { code: "run_failed", message: WITHHELD_SIGN_IN, retryable: false } : servedRunErrorWith(errorWords ?? shownWords, ownError)) : null;
  // Check the served failure after the specific decoders and the sign-in cut.
  // A changed summary with no paid text still has a null result.
  const keepsAnswer = keepsCut || showsCapAnswer(error, capAnswer);
  // A turn that ended while the run stays open for its attached client: its answer is served as a completed run's is, the
  // run still working and idle. A run's next turn (a newer turn start) or its end takes the hold away.
  const heldResult = served && !withheld && run.turnHeld && status === "working" && state === "idle" ? { output: null, final_answer: servedAnswer(answerOf(run.rows)) } : null;
  const result = !served ? null : status === "completed" ? { output: servedOutput, final_answer: servedFinal, ...outputError, ...cut, ...(artifact ? { artifact } : {}) } : keepsAnswer ? { output: null, final_answer: servedAnswer(capAnswer) } : heldResult;
  const review = endedAtMs === null ? null : servedReviewWith(shownWords, unshown, reviewAt(reviewOfRow(row.state, row.summary ?? null, kept), iso(endedAtMs)));
  // The card the run shows while it waits, in the order the file-backed view (runs.ts) picks them: a tool call parked for a
  // person's approval (approvalOf, its arguments shown through the run's redactor), else a run parked at its cap (the budget
  // card), else its agent waiting on a person in its browser (browserPending), else the question its turn ended on (pendingOf).
  // A turn a person stopped reads kind stopped (stoppedTurn, which the run.needs_input webhook reads through this field):
  // it holds none of the run's words, so a withheld run says it too. One the run's model login stopped says why beside it
  // (loginStopOf), its code alone on a withheld run.
  const redactor = redactorOf(values);
  const loginStop = stoppedTurn(view, { status, state }) ? loginStopOf(run, runRow.summary, unshown || !runRow.summary ? undefined : shownWords(runRow.summary)) : {};
  const noComputer = run.view.meta.no_computer ? noComputerStop(runRow.summary, unshown ? undefined : shownWords) : {};
  const pending: Pending = !unshown && status === "input_required" && state === "waiting" ? (approvalOf(view, redactor) ?? run.budget ?? browserPending(run.browserAsk, redactor) ?? computerPending(run.computerAsk, redactor) ?? pendingOf(run.rows, view.ofChild)) : stoppedTurn(view, { status, state }) ? (run.keySpent ? { kind: "model_key_spent", said: redactor(run.keySpent.said), at: run.keySpent.at } : { kind: "stopped", ...loginStop, ...(!loginStop.reason && run.view.meta.stopped_at_computer !== undefined ? { at_computer: true as const, at: iso(run.view.meta.stopped_at_computer) } : {}), ...(loginStop.reason ? {} : run.view.meta.stopped_by_team ? { by_team: true as const } : run.view.meta.paused_for ? { pause: run.view.meta.paused_for, ...(unshown ? {} : askedAtPause(view)) } : run.view.meta.broke_off ? { broke_off: true as const, ...noComputer } : {}) }) : null;
  // A run looking back reads its job's end, and is settled only once its look-back's end is in.
  const settled = terminal && ended && !run.lookingBack;

  // A run no runner may take yet: its journal says whether it waits for a computer.
  const waits = served && runRow.state === "running" && runRow.runner === null && runRow.backoffUntil !== null && runRow.backoffUntil > (deps.now ?? Date.now)()
    ? await (async next => {
      const older = await store.settings.get(olderComputerKeyOf(runId)) as { unsaved?: boolean; since?: number } | undefined;
      if (older?.unsaved && typeof older.since === "number") return { reason: "unsaved", since: iso(older.since), next_try_at: iso(next) };
      return computerWaitOf(store.readJournal(runId, SERVED_JOURNAL), next, BACKGROUND_CONTEXT);
    })(runRow.backoffUntil) : undefined;
  const holds = await notExportableOf(store, runId, runRow.labels, launch);
  return {
    ...(run.cli_learning && !unshown ? {cli_learning:redactedOutput(run.cli_learning,values)}:{}),
    ...(run.factory ? { factory: { ...run.factory, controls: {
      stop: run.factory.control === "managed" && row.kind === "agentic" && status === "working" && state === "working",
      cancel: run.factory.control === "managed" && !terminal && !FINAL_STATES.includes(runRow.state),
      approve: run.factory.control === "managed" && !FINAL_STATES.includes(runRow.state) && pending?.kind === "approval",
    } } } satisfies { factory: Omit<FactoryActivity, "observation"> } : {}),
    ...(run.sdk && !unshown ? {sdk:redactedOutput(run.sdk,values)}:{}),
    ...(run.native && !unshown ? {native:redactedOutput(run.native,values)}:{}),
    run_id: row.id,
    agent_id: row.agent,
    agent_version: run.version,
    console_url: runLink(deps.origin, row.id),
    revision: row.revision,
    kind: row.kind,
    sha: null,
    status,
    state,
    // A withheld run's title is a short fixed line (WITHHELD_TITLE), never its stored title: the title can repeat the
    // sign-in this server can't read back to cut, so it is not served. The full withheld sentence is in error and review.
    // A title its cap cut holds back the head of a held value the cap split (person-text.ts titleHeadHeld): what a person
    // said is held, and their first message is the title.
    title: unshown ? WITHHELD_TITLE : shownWords(titleHeadHeld(launch?.title ?? "", titleClipped(launch?.title ?? ""), values)),
    // The input the run was started with, as its launch keeps it, whole (never the first message the timeline caps): what
    // "Run again" sends again. Null when the cut a run's words get would change it (inputWhole: a held value, a long run
    // with no whitespace), or when the scrubber would cut any of it (personClean: a run whose message held a secret-shaped
    // value offers no input back), for a withheld run, and for one whose launch holds no input object.
    input: served && !unshown && isObject(launch?.input) && (await inputWhole(store, runId, launch?.input, values, run.since)) && (await personClean(store, runId, launch?.input, run.since)) ? launch?.input : null,
    file_ids: [...(launch?.files ?? [])],
    ...(waits ? { computer_wait: waits } : {}),
    ...(launch?.oneFileSystem ? { one_file_system: launch.oneFileSystem } : launch?.oneFileSystemUnread ? { one_file_system: "unknown" as const } : {}),
    ...(holds ? { not_exportable: holds } : {}),
    place: launch?.place ?? { mode: "runner" },
    // The runner holding the run now, when one does (a running run with a live claim): its id, the claim's count (up one each
    // claim, carried on every write the runner makes), and when the claim runs out. Null when no runner holds the run, so a
    // reclaim shows a new runner and a higher epoch. Additive on the Run (openapi claim/1).
    claim: run.live ? { runner: runRow.runner!, epoch: runRow.epoch, until: iso(runRow.claimedUntil!) } : null,
    ...(run.view.idlePaused && status === "working" && state === "idle" ? { idle_paused: true, ...(run.view.takesWakes ? { takes_wakes: true } : {}) } : {}),
    ...(launch?.effort ? { effort: launch.effort } : {}),
    // The CLI a pane run is a session of (its launch's `pane`), so a client offers what a pane takes: its messages go in
    // that CLI, never POST /runs/{id}/messages (409 not_continuable, paneMessageRefusal). Absent on any other run.
    ...(launch?.pane ? { pane: launch.pane } : {}),
    created_at: iso(runRow.startedAt),
    updated_at: iso(run.updatedAtMs),
    ...(((settled && status === "completed") || loginStop.reason !== undefined) && runRow.endedAt !== null ? { completed_turn: `${runRow.epoch}.${runRow.endedAt}` } : {}),
    ended_at: endedAtMs === null ? null : iso(endedAtMs),
    result,
    error,
    review,
    pending,
    // Its own spend: an audit's shadow run of it is learning (GET /runs/{id}'s cost.learning_usd), never its cost.usd.
    cost: costOfView(run),
    ...budgetStopOf(status, run.windDown),
    // The paid calls it went on without, on a run no raise will come to (paidrefused/1): no wind-down for its cap.
    paid_calls_refused: run.paidCallsRefused,
    ...(savesFrom === undefined ? {} : { saving: { state: "saving", since: iso(savesFrom) } }),
    // The newest final copy of its folder that did not land (foldersync/1): its status and result stay the run's own.
    ...(commands ? await commandState(store.settings, runId, () => store.sealedKeys.clock()) : {}),
    ...(folderFailure ? { folder_sync_failed: folderFailure } : {}),
    // The messages it refused after their 202 said they were written (refusedMessagesOf), on the run read alone: each reason
    // cut as the run's other words are, and fixed words for a withheld run (refusedmessages/1).
    ...(run.lostTurns ? { lost_turns: run.lostTurns } : {}),
    ...(run.refusedMessages ? { refused_messages: refusedMessagesOf(run.refusedMessages, withheld ? () => REFUSED_WITHHELD : shownWords, withheld) } : {}),
    // Its computer gives no sign of life and is tried again (computersilent/1): on the run read alone, while it works.
    ...(status === "working" && run.computerSilentSince !== undefined ? { computer_silent: { since: iso(run.computerSilentSince) } } : {}),
    after_message_id: run.afterMessageId,
    // The run an audit's shadow run audits (launch.audit, runner/audit.ts); null for any other run.
    audit_of: launch?.audit?.of ?? null,
    // The learning work the run started beside its turn (its compile turn, its check's replays, its audit's shadow), what
    // a caller revokes the run's own key on once the run is terminal and this is not running (learning-work.ts).
    // Its audit's shadow listed from its start, its verdict the ledger's row of this run once written.
    learning_work: await learningWorkOf(store, runId, run.ownLearning, async (shadowRun) => (await readAudits(store.learning, row.agent)).findLast((one) => one.source === "shadow" && one.run === runId && one.shadow_run === shadowRun)?.agreed ?? null),
    // The path it took and the learned workflow that served it, as its record keeps them: the read the cost per run makes
    // (store-reads/learning.ts pathViewOf).
    ...pathViewOf(runRow, row.kind, launch ? learningStartOf(launch) : undefined),
    // Whether it ran unattended (its revision's approvals, as it started): never, an ask allowed at its gate; ask, the default.
    approvals: run.approvalsMode,
    archived_at: row.archivedAt ?? null,
    ...(row.archivedWith !== undefined ? { archived_with: row.archivedWith } : {}),
    // Only what an imported run shows: never the server's internal file stamp (importedFrom.file).
    imported_from: runRow.importedFrom ? { source: runRow.importedFrom.source, session: runRow.importedFrom.session } : null,
    trigger: launch?.trigger ? { id: launch.trigger.id, firing_key: launch.trigger.firing_key } : null,
    // The caller's labels, as given at the start ({} when none): its own strings, never cut.
    labels: runRow.labels,
    // Its tool quotas, as its start gave them, each with how many covered calls have run (toolQuotasRead); absent for none.
    ...(launch?.toolQuotas?.length ? { tool_quotas: await toolQuotasRead(store, runId, launch, runRow.revisionId) } : {}),
    // Its own denies, as its start gave them (RunCreate tool_settings); absent for none.
    ...(launch?.toolSettings && Object.keys(launch.toolSettings).length ? { tool_settings: Object.fromEntries(Object.keys(launch.toolSettings).map((key) => [key, { permission: "deny" }])) } : {}),
    // That Jev ranks nothing for its web tools, and why, where its model login says so; absent for any other run.
    ...(webRankingOf(launch) ? { web_ranking: webRankingOf(launch) } : {}),
    // Each version of its agent it went on with, in order; absent for a run that stayed on its first.
    ...(launch?.revisionMoves ? { revision_moves: launch.revisionMoves.map((one) => ({ from: one.from, to: one.to, after_turn: one.afterTurn, message_id: one.messageId, at: new Date(one.at).toISOString() })) } : {}),
    // Which payer its turns ran on, where its start put it on its host's model login; absent for any other run.
    ...(modelPayerOf(launch) ? { model_payer: modelPayerOf(launch) } : {}),
    // Where the plan its host's model login is on stands; absent until a turn's end said.
    ...(run.planLimit ? { plan_limit: planLimitBody(run.planLimit) } : {}),
    // Whether its start said no raise will come (RunCreate `raises`), so a paid tool call refused for room answers the agent;
    // absent when it did not.
    ...(launch?.raises ? { raises: launch.raises } : {}),
    // That the run waits when the gateway refuses its own key (RunCreate `on_model_key_spent`); absent when its start did
    // not ask, or asked of a run that cannot wait.
    ...(launch?.onModelKeySpent ? { on_model_key_spent: launch.onModelKeySpent } : {}),
    // Whether its start priced its model requests at what their cache is expected to make them cost (RunCreate
    // `cap_pricing`); absent when it did not.
    ...(launch?.capPricing ? { cap_pricing: launch.capPricing } : {}),
    // Whether its start asked its operator's launch hook for its shell commands' GitHub token (RunCreate `github`);
    // absent when it did not. Never the token.
    ...(launch?.github ? { github: launch.github } : {}),
    // Whether its start opened its computer's egress (RunCreate `egress`, a server token's alone); absent when it did not.
    ...(launch?.egress ? { egress: launch.egress } : {}),
    // Cut by the run's one cut (the pointers it was handed among them), and none for a withheld run, as its words.
    learning: unshown ? null : learningViewOf(run.learningEnd, secretsShown(values)),
    // Its screen recordings (computer.record), from the files on this machine, where its read asks for them; none for a
    // withheld run, whose files are refused. A run that left running with no end stamped (parked) ends now, each read: only
    // a file's trailer finishes it there.
    ...(deps.recordings ? { recordings: unshown ? [] : shownRecordings(await deps.recordings(row.agent, row.id, ended ? (runRow.endedAt ?? Date.now()) : null), values) } : {}),
    poll_after_ms: settled ? 0 : 1000,
    last_progress_at: run.lastProgressAt,
  };
}

/** A run's tool quotas as its read serves them (Run.tool_quotas, tool-quotas.ts): each with `used`, the covered calls its
 *  journal shows run to a good end in any of its agent's conversations, matched as its gate matches them (adapter-run-
 *  spec.ts adapterRunGate): a wire name read back to its catalog name by the run's MCP and monid pins, then the settings
 *  keys its tool is set by. A call let through and not ended yet is the gate's alone; it is counted here once it ends, so
 *  every read after a turn's end holds that turn's calls. */
async function toolQuotasRead(store: Store, runId: string, launch: RunLaunch, revisionId: string): Promise<Record<string, unknown>[]> {
  const quotas = launch.toolQuotas ?? [];
  const [pinRow, revision, entries] = await Promise.all([store.mcp.pin(runId), store.agents.revision(revisionId), agentEntriesOf(store.readJournal(runId, SERVED_JOURNAL) as never, BACKGROUND_CONTEXT)]);
  const pin = isObject(pinRow?.body) ? (pinRow.body as Parameters<typeof pinnedEffect>[0]) : undefined;
  const catalog = new Map<string, string>();
  for (const [server, held] of Object.entries(pin ?? {})) for (const tool of Array.isArray(held?.tools) ? held.tools : []) catalog.set(wireName(mcpToolName(server, tool.name)), mcpToolName(server, tool.name));
  for (const name of Object.keys(revision?.monidPin ?? {})) catalog.set(wireName(name), name);
  const harness = launch.harness ?? harnessOfBody((revision?.body ?? {}) as { harness?: string });
  const names = nameMapOf(harness, builtinHarness(harness)?.facts);
  // A call's settings keys as its gate asks it (RunGate.askedAs): a script's computer op by the tool its arguments hold it
  // to (heldAs: bash for its shell, write or read for its files), any other by its own name's key.
  const covered = (i: number) => (recorded: string, args: unknown): boolean => {
    const name = catalog.get(recorded) ?? recorded;
    const asked = heldAs(name, args)?.tool ?? name;
    return quotaCovers(quotas[i]!, quotaKeysOf([name, shellToolOf(asked) ?? settingsKeyOf(harness, asked, names) ?? asked]), pin ? pinnedEffect(pin, name) : undefined);
  };
  return quotasView(quotas, quotas.map((_, i) => {
    const calls = toolCalls(entries, covered(i));
    return calls.ran.size + calls.unnamed;
  }));
}

/** The run list's answer from the store, byte-identical to runs.ts's summary: the view's subset a list shows.
 *  With `readAgain`, an end notice can retry a summary read that can't be served yet. */
export async function summaryOverStore(store: Store, runId: string, deps: ViewDeps, readAgain = false): Promise<Record<string, unknown> | undefined> {
  const run = await storeRunOf(store, runId, deps, false, false, readAgain);
  return run && summaryOfView(await viewOfRun(store, runId, deps, run, undefined, "summary"));
}

/** The question a run its host paused was paused at, as `pending` shows an open one. */
function askedAtPause(view: RunView) {
  const asked = pendingOf(view.rows, view.ofChild);
  if (asked?.kind !== "question") return {};
  const { kind: _, ...question } = asked;
  return question;
}

function listedPending(pending: Pending) {
  if ((pending?.kind !== "question" && pending?.kind !== "stopped") || !pending.questions) return pending;
  const { questions, ...rest } = pending;
  const [q] = questions;
  if (!q) return rest;
  const single = questions.length === 1 && q.options && !q.multiSelect && q.options.every(o => !o.preview && !o.left_out);
  return { ...rest, first_question: q.question, ...(single ? { questions } : { question_count: questions.length }) };
}

/** What a list shows of a run's view (summaryOverStore). */
export function summaryOfView(view: Record<string, unknown>): Record<string, unknown> {
  const { run_id, agent_id, agent_version, console_url, revision, kind, sha, status, state, title, effort, created_at, ended_at, error, review, pending, cost, stopped_for, budget_refused_calls, archived_at, imported_from, trigger, labels, learning } = view as Record<string, unknown>;
  return {
    run_id, agent_id, agent_version, console_url, revision, kind, sha, status, state, title,
    ...(view.cli_learning ? {cli_learning:view.cli_learning} : {}),
    ...(view.factory ? { factory: view.factory, ...(view.computer ? { computer: view.computer } : {}) } : {}),
    ...(view.sdk ? {sdk:view.sdk} : {}),
    ...(view.native ? {native:view.native} : {}),
    ...(view.pane ? { pane: view.pane } : {}),
    ...(effort ? { effort } : {}),
    ...(view.idle_paused ? { idle_paused: true } : {}),
    created_at, ended_at, error, review, pending: listedPending(pending as Pending), cost, stopped_for, budget_refused_calls, archived_at, imported_from, trigger, labels,
    learning: learning ? shortOf(learning as Parameters<typeof shortOf>[0]) : null,
    // Read off the run's record, so a list carries it with no read of the run's journal.
    path: view.path, workflow: view.workflow,
  };
}

/** A runs list's item for a run, as its listing keeps it on the run's row (store/schema.ts RUN_LISTING_COLUMNS), built from
 *  the run's view once per change and read by every list after: its list item (summaryOverStore's) with the parts a list
 *  fills in when it reads it (console_url: the origin the request reached; archived_at: the run's or its agent's archive
 *  now) kept empty; the digest of the server's secrets it was cut of (`cut`, so a list cuts it again of any saved since);
 *  its status; whether a runner held the run (its status reads otherwise once that claim runs out); when it goes stale by
 *  the clock alone (the ask it waits on expires, or LISTING_RETRY_MS after a build that could not read a sign-in
 *  or a tool report);
 *  and what outside the run it read (LISTING_HELD, LISTING_KEYED). Undefined for an unknown run. */
export async function listingOverStore(store: Store, runId: string, deps: ViewDeps): Promise<(RunListing & { readonly questionInFlight?: true }) | undefined> {
  // Read before the passing ones: a token made between the two is then in the second list alone, which changes no digest.
  const lasting = deps.serverSecrets();
  const cut = listingDigest(lasting, deps.passingSecrets?.() ?? []);
  // The same read gives what a scoped list shows beside the item (KeptFactory), so that list reads rows alone too.
  const run = await storeRunOf(store, runId, { ...deps, factory: "kept" });
  if (!run) return undefined;
  const read = { withheld: false };
  // A listing is kept on the row and built again only when the row moves (list_mark): an end repair's state is a setting
  // that moves no row (its pending, its giving up), so the list leaves it out, never showing one it no longer is. The
  // repaired cost and path themselves move the row, and the list shows them.
  const { repair: _repair, ...listed } = run;
  const { factory: activity, computer: _computer, ...summary } = summaryOfView(await viewOfRun(store, runId, deps, listed, read, "summary"));
  const status = String(summary.status);
  const terminal = isTerminalStatus(status);
  const asks = terminal ? [] : [run.browserAsk?.expires_at, run.computerAsk?.expires_at].map((at) => (typeof at === "string" ? Date.parse(at) : Number.NaN)).filter((at) => Number.isFinite(at));
  // A report can recover the known subtotal while the total stays unknown, leaving the row's mark unchanged.
  const expiries = read.withheld || run.checked?.reports === null ? [...asks, (deps.now ?? Date.now)() + LISTING_RETRY_MS] : asks;
  const flags = (run.shownEnd && holdsForOk(run.shownEnd as Learning) ? LISTING_HELD : 0) | (status === "failed" && run.row.kind !== "workflow" ? LISTING_KEYED : 0);
  // The result can precede settlement of the input, even while other calls in its round are still running.
  // Settlement alone can then expose the question without a new entry. Only the in-memory lister needs this hint.
  const questionInFlight = status === "working" && run.rows.findLast((row) =>
    isMessageRow(row) || (row.kind === "tool_result" && row.tool_name === ASK_TOOL && row.tool_status === "success"),
  )?.tool_name === ASK_TOOL;
  return {
    ...(questionInFlight ? { questionInFlight: true } : {}),
    item: { ...summary, console_url: null, archived_at: null },
    cut,
    status,
    live: run.live,
    until: expiries.length ? Math.min(...expiries) : null,
    flags,
    version: LISTING_VERSION,
    factory: { activity, observed: factoryObserved(run.launch), existingComputer: run.launch?.existingComputer !== undefined } satisfies Record<keyof KeptFactory, unknown>,
  };
}

/** What a listing keeps for the Agent Factory (RunListing.factory): the run's factory projection as the build's view gave
 *  it (`activity`: its watermark of that build's snapshot, its source, controls, last activity, GitHub work and children,
 *  all of which move only with a write that moves the run's mark), and who the run is observed through (`observed`), which
 *  a scoped list reads at each request (factory-activity.ts observationOf): a lease renewed writes nothing to the run.
 *  `existingComputer`: whether its start named its computer (RunCreate `computer`), so that list reads no other run's launch. */
export type KeptFactory = { readonly activity: Omit<FactoryActivity, "observation">; readonly observed: FactoryObserved; readonly existingComputer: boolean };

/** What `listing` keeps for the Agent Factory, cut again of the server's secrets as `listedItem` cuts its item when they
 *  moved since its build; undefined for a listing built before one was kept, which a scoped list builds again, once. */
export function keptFactory(listing: KeptListing, page: PageCut): KeptFactory | undefined {
  const kept = listing.factory;
  if (!isObject(kept) || !isObject(kept.activity) || !isObject(kept.observed)) return undefined;
  const { activity, observed, existingComputer } = kept as unknown as KeptFactory;
  return { activity: cutAtServe(listing, activity, page) as KeptFactory["activity"], observed, existingComputer: existingComputer === true };
}

/** What a listing was cut of: the server's secrets but for the `passing` ones among them (ViewDeps.passingSecrets). A
 *  listing built before a token was made cannot hold it, and a run that writes one later moves its own mark, so no token
 *  made or gone has a list build every run's view again. */
const listingDigest = (serverSecrets: readonly string[], passing: readonly string[]): string => {
  const short = new Set(passing);
  return secretsDigest(serverSecrets.filter((value) => !short.has(value)));
};

/** One of a page's value lists: its own copy of the values, and `cover`, redactedAnswer over them, asked once per text. */
type Covering = { readonly values: readonly string[]; readonly cover: (text: string) => string };

const coveringOf = (values: readonly string[]): Covering => {
  // Its own copy, which never changes: never the caller's list.
  const own = [...values];
  const covered = new Map<string, string>();
  return {
    values: own,
    cover: (text) => {
      let shown = covered.get(text);
      if (shown === undefined) covered.set(text, (shown = redactedAnswer(text, own)));
      return shown;
    },
  };
};

/** What one page of a list covers its rows by: the server's secrets and the passing ones among them as the page read them,
 *  and the digest of the lasting ones (listingDigest). It lives for that one request and is kept nowhere. */
export type PageCut = { readonly digest: string; readonly all: Covering; readonly passing: Covering };

export const pageCut = (serverSecrets: readonly string[], passing: readonly string[] = []): PageCut =>
  ({ digest: listingDigest(serverSecrets, passing), all: coveringOf(serverSecrets), passing: coveringOf(passing) });

/** `value` of `listing` as a list serves it: cut of every secret when the lasting ones moved since its build, else of the
 *  passing ones alone, for a token made and written while the listing was being built. */
function cutAtServe(listing: KeptListing, value: unknown, page: PageCut): unknown {
  const { values, cover } = listing.cut === page.digest ? page.passing : page.all;
  return values.length > 0 ? redactedOutput(value, values, cover) : value;
}

/** What listingOverStore stamps its listings with. It tells apart listings whose items alone read alike. 1: a held run that
 *  its host stopped says `broke_off`. 2: a session in a CLI carries `pane`. */
const LISTING_VERSION = 2;

/** Whether `listing` says only that its run was stopped, with no version: a held run that its host stopped may read so,
 *  and the list of runs that need a person leaves such a row out. */
const unversionedStop = ({ item, version }: KeptListing): boolean =>
  version === undefined && isObject(item.pending) && item.pending.kind === "stopped" && Object.keys(item.pending).length === 1;

/** Whether `listing` may be a resting session in a CLI kept without its `pane`, which is what a client says such a run's
 *  rest by: one that rests, names no pending, and is not stamped by a build that knows `pane` (version 2). */
const restUnpaned = ({ item, version }: KeptListing): boolean =>
  (version ?? 0) < 2 && item.status === "input_required" && item.state === "idle" && item.pending === null;

/** Whether `listing` is cut of the server's secrets as they are now, but for the passing ones (listingDigest), and built
 *  by a server that knew every field its item carries now, is no plain stop without a version, and is no rest that may lack its `pane`. A list builds any
 *  other again before it shows it (routes/run-list.ts runsPage): the run's view cuts a value whole where it holds a secret (a note's name reads
 *  [redacted]), which cutting the built item again could not do. */
export function builtOfNow(listing: KeptListing, page: PageCut): boolean {
  return listing.cut === page.digest && LISTING_SINCE.every((field) => field in listing.item) && !capEndUnnamed(listing.item) && !unversionedStop(listing) && !restUnpaned(listing);
}

/** Whether a list item is a run a limit ended, listed by an earlier server without the limit that ended it
 *  (caplimit/1): every spend_cap_reached this server builds names one (errorOfRow). Such an item, of any kind of run, is
 *  built again, once; a workflow's failure is not rebuilt when the server's keys move (LISTING_KEYED). */
const capEndUnnamed = (item: Record<string, unknown>): boolean => isObject(item.error) && item.error.code === SPEND_CAP_REACHED && !("limit" in item.error);

/** List item fields an earlier server's listing was built without: a listing that lacks one is built again, once, so
 *  every list item carries them (stoppedfor/1). */
const LISTING_SINCE = ["stopped_for", "budget_refused_calls"] as const;

/** The kept listing of `read` (a row as Runs.listed or Runs.listings gives it) where it is current: built since the
 *  run's latest write that moved what its view shows, and of what this server shows now (builtOfNow). Else undefined. */
export function currentListing(read: { readonly listing: KeptListing | null; readonly behind: boolean }, page: PageCut): KeptListing | undefined {
  return read.listing !== null && !read.behind && builtOfNow(read.listing, page) ? read.listing : undefined;
}

/** A listing's list item as a list serves it (listingOverStore): its console link at `origin`, its archive time now
 *  (`archivedAt`, ms, the run's or its agent's), and, when the server's secrets moved between its build and this (within
 *  one list), every string in it cut again of them (cutAtServe), so a secret saved since never shows. */
export function listedItem(listing: KeptListing, origin: string, archivedAt: number | null, page: PageCut, agentName = ""): Record<string, unknown> {
  const item = { ...listing.item, console_url: runLink(origin, String(listing.item.run_id)), archived_at: archivedAt === null ? null : iso(archivedAt) };
  const served = cutAtServe(listing, item, page) as Record<string, unknown>;
  // The name is read now and is in no listing, so it is cut here of everything, whatever the listing was built of.
  return agentName ? { ...served, agent_name: page.all.cover(agentName) } : served;
}

/** A set of secrets' digest, the same for the same set in any order: what a listing was cut of. Of the sorted values'
 *  JSON, which escapes a lone surrogate and a NUL as written, so no two sets share it: as UTF-8 every lone surrogate is
 *  the one replacement character, and values joined by a NUL read as one value that holds it. Then what a person's words
 *  are cut by (person-text.ts PERSON_CUT): a listing built under another cut (its title cut by none) is built again. */
const secretsDigest = (values: readonly string[]): string => createHash("sha256").update(JSON.stringify([...new Set(values)].sort())).update(`\0${PERSON_CUT}`).digest("hex");

/** A run's facts as its view states them, and none of its words: its kind, revision, agent, status and times, and whether
 *  its output is withheld (`unshown`). What a read that serves its own parts (the graph) needs of the run: read off the
 *  run as viewOverStore reads it, with nothing of it served, so nothing is redacted here. Undefined for an unknown run. */
export async function factsOverStore(store: Store, runId: string, deps: ViewDeps): Promise<RunStated | undefined> {
  const run = await storeRunOf(store, runId, deps, true);
  if (!run) return undefined;
  const { status } = statusOf(run.view, factsOf(run));
  const endedAtMs = isTerminalStatus(status) && run.row.state !== "running" ? (run.runRow.endedAt ?? run.runRow.startedAt) : null;
  return { kind: run.row.kind, revision: run.row.revision, agentId: run.row.agent, status, pause: pauseState(run.pause.requested, run.pause.applied, isTerminalStatus(status)), createdAt: iso(run.runRow.startedAt), endedAt: endedAtMs === null ? null : iso(endedAtMs), unshown: run.unshown, folderSyncFailed: run.folderSyncFailed };
}

/** A run's facts as its view states them (factsOverStore): no word of it, so nothing in it is redacted. */
export type RunStated = { readonly kind: string; readonly revision: string; readonly agentId: string; readonly status: string; readonly pause: PauseState; readonly createdAt: string; readonly endedAt: string | null; readonly unshown: boolean; readonly folderSyncFailed?: ReturnType<typeof folderSyncFailedOf> };

/** A message the run refused after its 202 (refused_messages): the id that 202 answered, why it was refused, and when.
 *  `content` holds the person's words on a withdrawn message unless it gave something from their device or the run's words are withheld. */
export interface RefusedMessage {
  readonly message_id: string;
  readonly reason: string;
  readonly content?: string;
  readonly refused_at: string;
}

/** What a withheld run says of a message it refused: its reason is the run's own words, which may repeat the sign-in this
 *  server can't read back to cut, so none of them is served. */
export const REFUSED_WITHHELD = "The run refused this message before taking it.";

/** The messages the run refused after it wrote them (store.refusedMessages): a steer untaken at the run's end, which that
 *  end refuses rather than open the run again for it (a steer sent alone, `expect_mode` steer or answer), one its runner
 *  could not place, and a person's message that declined a parked approval (a deny `by` message) or a steer, refused by a
 *  cancel that won the run. Each by the `message_id` its 202 answered, in the order they were written, its reason through
 *  `words` (the view's cut); a row written before messages kept their id is not listed. A message that opened the run
 *  again was taken, never refused. On a withdrawn message, omit the whole text if any answer gave something from the
 *  person's device. Otherwise show their own words through `words` unless the run's words are withheld. */
export function refusedMessagesOf(commands: readonly Command[], words: (text: string) => string, withheld = false): RefusedMessage[] {
  const refused: RefusedMessage[] = [];
  for (const command of commands) {
    if (!isObject(command.body) || command.refused === null || command.refused === TOLD_AT_NEXT_OPENING) continue;
    if (command.kind !== "steer" && !(command.kind === "deny" && command.body.by === "message")) continue;
    const id = command.body.message_id;
    if (typeof id !== "string" || !id) continue;
    const { answers } = command.body;
    const gave = Array.isArray(answers) && answers.some((answer) => isObject(answer) && "given" in answer);
    const content = !withheld && !gave && command.refused === WITHDRAWN_BY_STOP ? words(ownWords(command.body)) : "";
    refused.push({ message_id: id, reason: words(command.refused), ...(content ? { content } : {}), refused_at: iso(command.takenAt ?? command.createdAt) });
  }
  return refused;
}

/** What the person wrote, of a message's row, as a row of the timeline shows it: none of what a host wrote around it (`said`),
 *  or the server after it (`added`) or between its answers. Of answers to questions, what they picked and wrote alone. */
function ownWords({ text, said, added, answers }: { readonly text?: unknown; readonly said?: unknown; readonly added?: unknown; readonly answers?: unknown }): string {
  if (typeof said === "string") return said;
  if (Array.isArray(answers)) return [...(answers as Answer[])].sort((a, b) => a.question - b.question).flatMap((one) => [...(one.picked ?? []), one.text?.trim(), one.note?.trim()]).filter(Boolean).join("\n");
  if (typeof text !== "string") return "";
  return typeof added === "string" && added && text.endsWith(added) ? text.slice(0, -added.length) : withoutServerLines(text);
}

/** RunMoment.waitsFor: the card `pending` shows (runViewOverStore), by its kind and what stands for this one wait alone. A
 *  pause is marked by the cap it stands at: only a raise moves it. One whose card can't be read (a pause whose row was lost)
 *  has no kind, and is marked by its turn's end and the newest message: only another turn moves those. */
export function waitsForOf(
  run: Pick<StoreRun, "budget" | "stoppedAtCap" | "browserAsk" | "computerAsk" | "keySpent" | "afterMessageId"> & { readonly runRow: Pick<StoreRun["runRow"], "endedAt"> },
  moment: Pick<RunMoment, "awaitingAnswer" | "waitingApprovalId" | "asksSince" | "waitsOnPerson" | "working">, loginStopped: boolean,
): WaitsFor | undefined {
  if (moment.awaitingAnswer) {
    if (moment.waitingApprovalId !== undefined) return { kind: "approval", mark: moment.waitingApprovalId };
    if (run.budget?.kind === "budget") return { kind: "budget", mark: String(run.budget.cap_usd) };
    if (run.browserAsk) return { kind: "browser", mark: run.browserAsk.id };
    if (run.computerAsk) return { kind: "computer", mark: run.computerAsk.asked_at };
    if (moment.asksSince !== undefined) return { kind: "question", mark: moment.asksSince };
  }
  if (run.keySpent) return { kind: "model_key_spent", mark: run.keySpent.at };
  if (loginStopped) return { kind: "model_login", mark: String(run.runRow.endedAt) };
  // Stopped as it stood at its cap, it waits for the raise still: the same wait as before.
  if (run.stoppedAtCap) return { kind: "budget", mark: String(run.stoppedAtCap.cap_usd) };
  // An approval just answered still reads as parked until its run writes the answer down: that run works.
  return moment.waitsOnPerson && !moment.working ? { mark: `${run.runRow.endedAt ?? ""} ${run.afterMessageId ?? ""}` } : undefined;
}

/** A run's live moment from the store (momentOf), for the one acceptance each act a run takes reads. A run no runner holds
 *  (ended, or running with no live claim) reads live false. */
export async function momentOverStore(store: Store, runId: string, deps: ViewDeps = { origin: "", serverSecrets: () => [], sealKey: undefined }): Promise<RunMoment | undefined> {
  const run = await storeRunOf(store, runId, deps);
  if (!run) return undefined;
  // What is archived of it: its agent (whose archive holds its runs too, so it is said first: unarchiving the run alone would
  // not open it), else the run's own archive time.
  const archived = (await store.agents.get(run.row.agent))?.archivedAt ? "agent" : run.row.archivedAt ? "run" : undefined;
  const moment = momentOf(run.view, factsOf(run), run.live, !run.unshown);
  const stopped = stoppedTurn(run.view, statusOf(run.view, factsOf(run)));
  const loginStopped = stopped && loginStopOf(run, run.runRow.summary, undefined).reason !== undefined;
  const pausedFor = stopped ? run.view.meta.paused_for : undefined;
  const waitsFor = waitsForOf(run, moment, loginStopped);
  return { ...moment, ...(!moment.working ? { lastCommandId: run.lastCommandId } : {}), ...(run.launch?.commandSeconds ? { commandSeconds: run.launch.commandSeconds } : {}), ...(waitsFor ? { waitsFor } : {}), ...(loginStopped ? { loginStopped } : {}), ...(pausedFor ? { pausedFor } : {}), ...(run.keySpent ? { keySpent: true as const } : {}), ...(run.paneCeilingUsd !== undefined ? { paneCeilingUsd: run.paneCeilingUsd } : {}), ...(archived ? { archived } : {}) };
}

/** A run's timeline rows as the VIEW renders them (storeRunOf's view.rows: withAsks, so a run waiting on a question carries
 *  its `:waiting` row). The run-ended/run-needs-input follower reads these for its wait marker, main's marker and webhook-id.
 *  The served `/timeline` route uses run-timeline-served.ts (servedTimelineRows) instead; this is the internal view's rows.
 *  Undefined for an unknown run. `readAgain`: a refused row cut is thrown (503), never rows withheld. */
export async function timelineOverStore(store: Store, runId: string, deps: ViewDeps, readAgain = false): Promise<readonly TimelineEvent[] | undefined> {
  return (await storeRunOf(store, runId, deps, false, false, readAgain))?.view.rows;
}

/** Whether a run's served output is withheld: this server can't read the browser sign-in it was handed, so nothing it said
 *  is shown (storeRunOf's `unshown`). The run read routes refuse a withheld run's graph, as the file-backed route did; a
 *  run with no such mark, or no such run, is not withheld. Reads anew on each call: a run withheld while its key was missing
 *  is shown once it opens, as the view is. A cut not read in time throws CutNotReadYet (503, retryable), as the run's
 *  other reads answer it, never read as withheld here: a guard that said withheld would refuse it as a sign-in's 403. */
export async function withheldOverStore(store: Store, runId: string, deps: ViewDeps, seen?: (launch: RunLaunch | undefined) => void): Promise<boolean> {
  if (!(await store.runs.get(runId))) return false;
  // The view's unshown bit depends only on the cut. Keep its stability check and propagate CutNotReadYet
  // without building the timeline, spend and turns. Imported runs still need their journal for person text.
  return underCut(() => viewCut(store, runId, deps, seen), async (cut) => cut === "unreadable");
}

/** Re-export so a caller need not reach into run-view for the type. */
export type { RunMoment } from "./run-view.js";
