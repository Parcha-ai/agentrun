import { closeCommands } from "../workspace/command-watch.js";
// A runner: one long-lived process that carries many loops (design: "Runners carry many loops and hold the whole
// kernel"). It polls the store for claimable runs (and claims a run queued in this process at once, on the store's wake)
// and claims up to `loops` of them, renews its claims on one timer,
// hands each run's command rows to its loop, and at a run's end flushes and then releases the claim.
//
// Two guards keep a runner that lost a claim from writing (Solid Queue's rule, then the store's fence):
// - a claim that cannot be renewed before it runs out (less a margin) is lost here: the loop is told to stop, its
//   signal aborted, and the journal handed to it refuses every later commit (ClaimLost) before it reaches the store;
// - the store refuses any write under an epoch another claim moved past (Fenced): the backstop for a runner that froze.
import { IDLE_PAUSED_WORDS } from "../idle-pause.js";
import { randomUUID } from "node:crypto";
import { dropLease } from "../onepassword/lease.js";
import { hostname } from "node:os";
import type { JsonValue } from "@earendil-works/chord/json";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { type EntryId, ROOT_CONVERSATION_ID, type StorageWrite } from "@earendil-works/pi-durable";
import { COMMAND_KINDS, type CommandSink, refusedByEnd, sendCommand } from "./commands.js";
import { COMPUTER_CALL } from "../computer-channel.js";
import { openedCall } from "../computer-channel.js";
import { COMPUTER_HAND_BACK, COMPUTER_TAKE_OVER } from "../computer-commands.js";
import { HELD_COMMANDS } from "../computer-held.js";
import { HAND_BACK } from "./hand-back.js";
import { type EndData, KINDS, TURN_FIGURE_FIELD, withdrawnAnswers } from "./journal-kinds.js";
import { unansweredMessages } from "./loop/unanswered.js";
import { TOOL_SESSION } from "@parcha/agentrun-kernel/kernel/cap";
import { journalEntries, newestRootEntryOf } from "./journal-reader.js";
import { restsAtPause } from "./loop/turn-messages.js";
import { keptValuesSettled } from "./kept-values.js";
import { cliModelWorked, type EndCost, endCostOf, runCostOf } from "./metrics.js";
import { inLogOrder, isCliRecord } from "../store-reads/journal.js";
import { bookCutRequests, bookOwedComputers, bookToolReceipts } from "./book-cut.js";
import { drainReportsFor, readToolReports } from "./end-reports.js";
import { readLaunchBody } from "../run-launch.js";
import { type BoundTimer, END_PATCH_MS, REAL_TIMER } from "./loop.js";
import { type Claim, ClaimRefused, closeMayHandBack, endTraceAfter, PlatformEnded, RunProcessDied, RunProcessGone, type Command, type Journal, type Loop, type LoopEnd, type LoopFactory, RELEASE_MARGIN_MS, recoveriesDone, releaseBoundMs, stopEnd, stoppedByPerson, type StopReason } from "./loop-contract.js";
import { monotonicAt, ProcessClose, runnerReserveMs, runnerStopBy } from "./process-close.js";
import { type ClaimEvent, type ClaimState, initialClaim, move, renewalDue } from "./claim-state.js";
import { ReadsBusy } from "./big-reads.js";
import { FrameTooLarge, TurnTooLarge } from "./run-channel.js";
import type { EndableRun, StartingRun } from "./memory-pressure.js";
import { startTimeSampler, watchReleasedTime } from "../usage-sampler.js";
import { isFenced, type RunnerStore } from "./store-port.js";
import { EndCommandChanged, KEPT_PREFIX, NEVER_DELIVERED, RunFinal, StoreLaunchMissing, type RunAttemptRow, type RunPatch, type RunState } from "../store/store.js";
import type { CensusTally, CensusWatch } from "../run-census.js";
import { Unanswered } from "../store/postgres/connection.js";
import { isFinalRunState } from "../store/run-states.js";
import { markStoreFault, storeFault, type StoreFaultKind } from "../store/fault.js";
import { HOST_PHASE, FOLDER_SYNC_FAILED } from "../timeline/index.js";
import { olderWaits } from "../computer-lost.js";
import { olderComputerKeyOf } from "../store/older-computer-key.js";
import { olderPause } from "../workspace/older-computer.js";
import { closedForGood, COMPUTER_REFUSED_BACKOFF_MS, RUN_COMPUTER_REFUSED_RESUMES, RUN_SELF_CLOSE_RESUMES, RUN_STORE_FAULT_RESUMES, RunDeaths, storeFailedForGood, storeRefused, turnCount } from "./run-death.js";
import { clearWaitEnded, waitForBrowserWait } from "../browser-wait-ended.js";
import { clearBrowserHeld } from "../browser-hold.js";
import { wasPassedOn } from "../store/new-runner-wait.js";
import { stoppedOnItsWay } from "../team-stop.js";
import { BY_TEAM, PERSON_STOPPED } from "../team.js";
import { shutToTeam } from "../team-person-stop.js";
import { tellPersonStopped } from "../team-workers.js";
import { isObject } from "../validate.js";
import type { Store } from "../store/index.js";
import { RunnerClosing } from "../workspace/archil-claim.js";
import { keptBy, keptOf, parkedAtCap, readKept } from "../workspace/computer-kept.js";
import { causeOfEnd, type FailureCause, isFailureCause } from "./failure-cause.js";
import { type LostTurn, lostTurn } from "./lost-turn.js";
import { lostTooOftenWords } from "./lost-too-often.js";
import { hostedOutcomeFields, outcomeModelPhase, type ModelPhase, type OutcomeFields } from "./outcome-fields.js";
import { failureOf } from "./failure-of.js";
import { errorOfRow } from "../run-failure.js";
import { cutCarriedWrites, headCut, heldRedactor, mustSeed, processSecretRedactor, type Redact, SHOWN_HEAD_CHARS } from "./redact.js";
import { carriedCutAlready, carriedUse, cutOffLoop } from "./run-cut-pool.js";
import { type LiveTickerOptions, withLiveTicker } from "./live-ticker.js";
import { keepPresence, type Presence } from "./presence.js";
import { endRepairs } from "./end-repair.js";
import { flushTraces, genAiTracing } from "../otel/tracer.js";
import { type StepFields, stepNow, stepSpan } from "../step-marks.js";
import type { RenewKeeper } from "./renew-keeper.js";

/** Tries of the re-read after a claim or release commit was answered Unanswered (the commit may have landed). */
const UNKNOWN_READS = 5;
/** Passes of the sweep after a claim answered Unanswered: the commit may still be on its way when the first read comes back
 *  empty, so the read is repeated, waiting twice as long each time, before the lease is left to settle it. */
const UNKNOWN_SWEEPS = 4;
/** The longest wait one timer takes (a 32-bit signed count of ms): a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Most runs a runner holds at once, unless told (RunnerOptions.loops). */
/** A final run's status as its end line says it: the store holds a cancel as state 'stopped' with outcome 'cancelled', so
 *  the outcome tells a cancel from a person's resumable stop. */
export const endedStatus = (run: { state: RunState; outcome?: string | null }): RunState | "cancelled" => (run.state === "stopped" && run.outcome === "cancelled" ? "cancelled" : run.state);

export const RUNNER_LOOPS = 300;
/** How long a claim lasts unless renewed, unless told (RunnerOptions.leaseMs). */
export const RUNNER_LEASE_MS = 30_000;
/** A claim not renewed by its until less this is lost here, unless told (RunnerOptions.stopMarginMs). */
export const RUNNER_STOP_MARGIN_MS = 5_000;
/** A claim's loss deadline that fires later than this past its time fired late: this process was held, its renews with
 *  it, and the claim can try to renew before it is lost, unless told (RunnerOptions.lateMarginMs). A
 *  timer on a loop that is not held fires within a few ms. */
export const RUNNER_LATE_MARGIN_MS = 1_000;
export { runnerReserveMs, runnerStopBy } from "./process-close.js";
/** A draining runner goes on with a run kept on it (Runner.close) only while this much of its drain is left: with less, the
 *  turn would likely be cut at the drain's end and part of it paid again, so the run waits for the next runner instead. */
export const DRAIN_CLAIM_LEFT_MS = 60_000;
/** The longest close() takes with the default lease and cleanup bound (Runner.close, runnerStopBy): its drain and the
 *  lease less its margin, or the providers' cleanup bound and its margins, whichever is longer (40 s with the default
 *  6 s drain). A claim in flight at the close is waited for inside them, never in a window of its own. A stop deadline that cuts the process sooner cuts a run's end or release short, and the run waits out its
 *  lease before another runner resumes it. */
export const runnerCloseBoundMs = (drainMs: number): number => runnerStopBy(0, drainMs, RUNNER_LEASE_MS, RUNNER_STOP_MARGIN_MS);
/** How long into its close a runner goes on serving what its caller stops when told (Runner.close's loopsStopping: a
 *  ChatGPT renewal), unless its drain ends first: the least stop grace a shipped target gives (Render's fixed 30 s), less
 *  the 25 s a renewal sent then may take to save its pair (chatgpt-plan.ts RENEWAL_DRAIN_MS), less 1 s. */
export const RUNNER_RENEWALS_SERVED_MS = 4_000;
/** How long a run whose process is gone (RunProcessGone) waits for its runner's close to begin before it ends failed. A
 *  machine that stops may signal the run's process and its runner at once, and the run's death can be heard first: the
 *  runner's own signal is handled a moment later, and then the run is handed back, not failed. */
export const RUN_GONE_CLOSE_WAIT_MS = 2_000;
/** From a runner's close until what it tells at loopsStopping is over, with the default lease, whatever its drain: the
 *  tell comes RUNNER_RENEWALS_SERVED_MS in at the latest, with a whole window from then (the lease less its margin, 25 s).
 *  Every shipped stop grace holds it (runner-beside-flags.test.mjs scans them). */
export const RUNNER_RENEWAL_BOUND_MS = RUNNER_RENEWALS_SERVED_MS + RUNNER_LEASE_MS - RUNNER_STOP_MARGIN_MS;

/** How often a runner renews the claims it holds, unless told (RunnerOptions.renewEveryMs). */
export const RUNNER_RENEW_EVERY_MS = 10_000;
/** How often a free runner asks the store for claimable runs, on average, unless told (RunnerOptions.pollMs). */
export const RUNNER_POLL_MS = 1_000;
/** What a woken runner waits per share of its capacity held (wakeWait): with 4 loops, 50 ms a run. */
export const RUNNER_WAKE_SPREAD_MS = 200;
/** The random part of a woken runner's wait (wakeWait): a loop's share of the spread at 4 loops, well above the few ms
 *  by which one runner's path to the store is shorter than another's, so equally loaded runners win about equally. */
export const RUNNER_WAKE_JITTER_MS = 50;

/** The wait before a runner's next poll, `load` its share of its capacity held (0 to 1): pollMs times a random factor
 *  from 0.5 to 1.5, plus up to half a pollMs more as it fills. Never a fixed period: runners that started at different
 *  times and each polled pollMs after its last poll ended kept their order for as long as they ran, and the runner
 *  behind the widest gap claimed most runs (4 runners split 26 runs 16/7/2/1). A random wait makes each runner as likely
 *  as any other to poll first; a fuller runner polls less often, so a runner with room claims more. */
export function pollWait(pollMs: number, load: number, random: () => number = Math.random): number {
  return Math.round(pollMs * (0.5 + load / 2 + random()));
}

/** The wait before a runner woken by a queued run claims (store.watchCommands' "queued", Postgres NOTIFY), `load` its share
 *  of its capacity held (0 to 1). Every runner hears the wake at once and the first to reach the store claims, so without
 *  it the runner nearest the database won however much it held. The least loaded runner goes first; the random part
 *  orders runners equally loaded. */
export function wakeWait(load: number, random: () => number = Math.random): number {
  return Math.round(RUNNER_WAKE_SPREAD_MS * load + RUNNER_WAKE_JITTER_MS * random());
}
/** The wait after a parked run's resume first fails, each later one twice the one before, unless told
 *  (RunnerOptions.resumeBackoffMs). */
export const RESUME_BACKOFF_MS = 5_000;
/** The wait before a run whose loop ended interrupted on its own is claimable again, doubling for each such end in a
 *  row, unless told (RunnerOptions.interruptBackoffMs). */
export const INTERRUPT_BACKOFF_MS = 1_000;
/** How many claims of a run in a row on one runner may end with a read that found no room for its answer (big-reads.ts
 *  ReadsBusy) before the run ends failed (READS_BUSY), unless told (RunnerOptions.readsBusyTries). Each such claim
 *  waited READ_ROOM_MS for room, and each is released with the interrupted backoff, doubling: about ten minutes in all. */
export const READS_BUSY_TRIES = 5;
/** A runner's name when none is given: its host, its process and a part of a random id. */
export const runnerName = (): string => `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

/** A failed end's code when the claim was refused for good before any loop started (loop-contract's ClaimRefused). */
const CLAIM_REFUSED = "claim-refused";
/** A failed end's code when a record of the run does not cross the channel to its process (run-channel's FrameTooLarge:
 *  its journal is read in pages that fit, so it is one record larger than a frame): every try reads the same record, so
 *  none can go on. */
const TOO_LARGE = "frame-too-large";
/** A failed end's code when a turn's journal commit was past the channel's frame (run-channel's TurnTooLarge): it failed
 *  the run's Session, nothing of the commit written, so the run ends saying what was too large. */
const TURN_TOO_LARGE = "turn-too-large";
/** A failed end's code when READS_BUSY_TRIES claims of the run in a row found no room for a read's answer on this runner:
 *  the run would hold its claim and its hold for as long as the runner stays that busy, so it ends in words instead. */
const READS_BUSY = "reads-busy";
/** The failed ends no resume can mend: a parked run that ends with one of these fails, never tries again. */
/** A failed end's code when the runner ended the run for the machine's cause (PlatformEnded: memory-pressure.ts
 *  memoryEnder): a resume would start the run the runner just ended. */
const PLATFORM_ENDED = "platform-ended";
/** A failed end's code when the run's process died once more than its runner resumes it (RunProcessDied): resumed after
 *  each death before, it ends here rather than start again. */
const PROCESS_DIED = "process-died";
/** A failed end's code when the store failed the run's step with a fault no retry mends, or with one a retry can mend once
 *  more than its runner resumes it (store/fault.ts, run-death.ts RUN_STORE_FAULT_RESUMES): it ends in the store's words. */
const STORE_FAULT = "store-fault";
/** A failed end's code when the run's harness Session closed itself once more than its runner resumes it (selfClosed,
 *  run-death.ts RUN_SELF_CLOSE_RESUMES): resumed after each close before, it ends here rather than start again. */
const SESSION_CLOSED = "session-closed";
/** A failed end's code when a resumed claim's computer could not be started once more than its runner hands it back
 *  (computerRefusedBack, run-death.ts RUN_COMPUTER_REFUSED_RESUMES): it ends in the computer's words. */
const COMPUTER_REFUSED = "computer-refused";
const FOR_GOOD: ReadonlySet<string> = new Set([CLAIM_REFUSED, TOO_LARGE, TURN_TOO_LARGE, READS_BUSY, PLATFORM_ENDED, PROCESS_DIED, STORE_FAULT, SESSION_CLOSED, COMPUTER_REFUSED]);

/** The untaken row a run ends on when no loop can: a cancel before a stop (it ends the run for good, in its words). */
const endingRow = (untaken: readonly Command[]): Command | undefined => untaken.find((row) => row.kind === "cancel") ?? untaken.find((row) => row.kind === "stop");
/** What `row`, a run's stop or cancel, tells its loop. */
const stopOf = ({ id, kind, body }: Command): StopReason => {
  const { by_host: host, by_team: team, pause } = isObject(body) ? body : {};
  return { kind: "command", commandId: id, ...(kind === "cancel" ? { cancel: true as const } : host || team || pause ? { notByPerson: true as const } : {}) };
};
/** LoopDeps.stopFirst's bounds: how often the read is tried, how long each try may take, and the wait after the first that
 *  failed (longer after each). Past them the claim is handed back. */
const STOP_FIRST_TRIES = 3;
const STOP_FIRST_MS = 5_000;
const STOP_FIRST_WAIT_MS = 250;

/** A commit by a loop whose claim this runner gave up: refused before it reaches the store. */
export class ClaimLost extends Error {
  override name = "ClaimLost";
}

/** A stopped end that may withdraw a call, which the journal would not take or could not be read for: not written. */
class EndNotWithdrawn extends Error {
  override name = "EndNotWithdrawn";
  constructor(runId: string, cause: unknown) {
    super(`run ${runId}: its stopped end was not written with its withdrawal`, { cause });
  }
}

/** What a census line says of why a count failed: the error's code or name, never its message, which may name a file of
 *  the run's. */
const causeOf = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : error instanceof Error ? error.name : "unknown";
};

/** The first wait after a stopped end that withdraws a call is refused; each later one doubles (RunnerOptions). */
export const END_RETRY_BACKOFF_MS = 5_000;
/** The command rows a row that cannot be delivered yet does not hold back (runner.ts deliver), beside a stop and a cancel:
 *  those that act on the run's computer for its owner, so a stop that kept the computer can still let it go. */
const PASSES_A_BLOCKED_ROW: ReadonlySet<string> = new Set([...HELD_COMMANDS, COMPUTER_CALL, HAND_BACK, COMPUTER_TAKE_OVER, COMPUTER_HAND_BACK]);
/** How long the loop may have one row before a stop or a cancel behind it no longer waits its turn (runner.ts stopBeside). */
const STANDING_ROW_MS = 2_000;

/** The longest wait between those tries: 5 min. */
export const END_RETRY_CAP_MS = 300_000;
/** The tries at that cap before the run ends stopped on its row alone (about an hour of retries in all; endRefused). */
export const END_RETRY_AT_CAP = 11;
/** The most a run's end waits for its census (RunnerOptions.census): 60 s, for up to CENSUS_BYTES_MAX (64 MiB) read
 *  over the run's Workspace (an Archil disk's included). Past it the end goes on without one. */
export const CENSUS_MS = 60_000;
/** The most the one census retry after an end that made none takes (censusRetry), when it is longer than censusMs: 5
 *  min. No end waits for it, so it gets the time a run of many files on a slow disk needs, which an end's wait can't. */
export const CENSUS_RETRY_MS = 300_000;

/** How many times in a row a run's turn may lose its runner before the next claim ends the turn (RunnerOptions
 *  maxLostRunners). Three: one lost runner is a crash, two a coincidence; a third on the same turn is the turn. */
export const MAX_LOST_RUNNERS = 3;
/** The reads of a batch's lost runners (lostRunnersOf) before its lost claims are left unread, and the wait before the
 *  first retry (doubled after each). */
export const LOST_READS = 3;
const LOST_READ_BACKOFF_MS = 200;

/** The release of a claim given back before its loop started (a closing runner's batch, a claim gate that closed, a
 *  give-back): cut `drain` when its turn has deaths (Claim.deaths), so the next claim works the same turn again and carries
 *  them. Released with nothing cut, the next claim would start a new turn at none, and a run whose process keeps dying
 *  would get the turn's resumes again from each give-back. So too when its turn has store faults (Claim.storeFaults) or
 *  self-closes (Claim.selfCloses). */
const keepsDeaths = (claim: Claim): { cut?: "drain" } => ((claim.deaths ?? 0) > 0 || (claim.storeFaults ?? 0) > 0 || (claim.selfCloses ?? 0) > 0 ? { cut: "drain" } : {});

/** How many claims in a row, ending with `claim`'s own (run_attempts rows by epoch), took `claim`'s turn over from a
 *  runner that was lost: cause `crash` (its runner died) or `lease_lapse` (it could not renew). A cut it handed back
 *  (`drain`, a deploy; `retry`) ends the count, as does another turn. 0 for a claim with no turn (a store keeping no
 *  rows) or no row of its own. */
export function lostInARow(rows: readonly RunAttemptRow[], claim: Pick<Claim, "epoch" | "turn">): number {
  if (claim.turn === undefined) return 0;
  const upTo = rows.filter((row) => row.epoch <= claim.epoch).sort((a, b) => a.epoch - b.epoch);
  if (upTo.at(-1)?.epoch !== claim.epoch) return 0;
  let lost = 0;
  for (let i = upTo.length - 1; i >= 0; i--) {
    const row = upTo[i]!;
    if (row.turn !== claim.turn || (row.cause !== "crash" && row.cause !== "lease_lapse")) break;
    lost += 1;
  }
  return lost;
}

export { lostTooOftenWords } from "./lost-too-often.js";

export interface RunnerOptions {
  store: RunnerStore;
  /** The server's seal key, which opens a computer call whose params the server sealed (computer-channel.ts openedCall).
   *  Without it such a call is refused in words. */
  sealKey?: Buffer;
  createLoop: LoopFactory;
  /** Whether this runner is told that its server offers a place shared while the agent works (AdapterSpecDeps.serverFacts),
   *  asked at each claim and each command. False: a sharing that is on ends as this runner claims its run, and an answer
   *  that shares one gives the run its one place alone (live-place.ts endUnread, asOnePlace). */
  livePlaces?: () => boolean;
  /** The runs' live view (live-ticker.ts): each loop's held state written to the store once a tick, by this runner's one
   *  ticker, until close() has let every loop end. On by default where the store has a live view; its options (the tick),
   *  or false for a test that wraps its loops in a ticker of its own or wants none. */
  live?: false | LiveTickerOptions;
  /** This runner's name in the runs it claims (runs.runner). Default: host, pid and a random part. */
  name?: string;
  /** Its word in the store that it is there (presence.ts), kept by its caller (runner/main.ts, whose relay says where it
   *  answers on the same row, under the same incarnation): used as is, never closed here. Default: one of its own,
   *  removed at its close. */
  presence?: Presence;
  /** The incarnation its own presence says (no `presence` given): the runner beside a server runs under the one the
   *  server gave it (Serve.beside), which its paired computers' routes name. Default: a new one. */
  incarnation?: string;
  /** How its runs are kept apart (run-child-host.ts RunIsolation's kind), which its own presence says. */
  runsAs?: "uid" | "process";
  /** Most runs held at once. */
  loops?: number;
  /** How long a claim lasts unless renewed. */
  leaseMs?: number;
  renewEveryMs?: number;
  /** A claim not renewed by its until less this margin is lost here, and its loop stopped. */
  stopMarginMs?: number;
  /** How late that loss deadline may fire and still lose the claim at once; later, one renew goes first (revive). */
  lateMarginMs?: number;
  /** How often the store is asked for claimable runs, on average (pollWait). */
  pollMs?: number;
  /** For tests: the random source of the waits before a poll and after a wake (pollWait, wakeWait). */
  random?: () => number;
  /** How often each held run's command rows are read: a command reaches its loop within one of these. */
  commandPollMs?: number;
  /** How many times a parked run brought back by a row is tried when its loop cannot start, before that row is refused. */
  resumeTries?: number;
  /** The wait after a resume's first failed try; each later one waits twice the one before. */
  resumeBackoffMs?: number;
  /** The wait before a run whose loop ended interrupted on its own (no stop asked of it: its Session closed itself) is
   *  claimable again; each such end of the run in a row waits twice the one before, up to 64 times this. */
  interruptBackoffMs?: number;
  /** The wait before a run handed back because a resumed claim's computer could not be started is claimable again; each
   *  such hand-back of its turn waits twice the one before (COMPUTER_REFUSED_BACKOFF_MS). */
  computerBackoffMs?: number;
  /** How many claims of a run in a row may end on a read with no room for its answer before the run ends failed
   *  (READS_BUSY_TRIES). */
  readsBusyTries?: number;
  /** After a claim or release commit answered Unanswered (it may have landed), the wait before the first re-read of what
   *  this runner holds; each retry of that re-read waits twice the one before, up to UNKNOWN_READS tries, then the lease
   *  settles it. */
  unknownBackoffMs?: number;
  /** How long a run's end waits for a command still with its loop before it writes its end; an answer after that is
   *  dropped (nothing written, nothing said). */
  endWaitMs?: number;
  /** How long close() lets each held run go on to its own end (a turn in flight finishes, its outcome journaled, as a
   *  run's own process drained on the server's stop) before it stops the rest for a shutdown, to resume. Its commands
   *  still reach it meanwhile (a person's stop ends it at once). One its clients hold open with no turn working is not
   *  waited for (Loop.heldForClients). Default 0: every loop stopped at once. */
  drainMs?: number;
  /** For tests: DRAIN_CLAIM_LEFT_MS. */
  drainClaimLeftMs?: number;
  /** How many times in a row a run's turn may lose its runner before the claim that takes it over next ends the turn
   *  instead of resuming it (lostInARow; default MAX_LOST_RUNNERS; 0: never). */
  maxLostRunners?: number;
  /** A computer provider's own cleanup bound (its cleanupMs; default the providers' RECOVER_MS): each loop waits that and
   *  a margin for its tool hosts to let its run go (releaseBoundMs), and close() gives the loops' stop that long. */
  cleanupMs?: number;
  /** That margin (default RELEASE_MARGIN_MS): what a claim's tool hosts get beyond the cleanup bound to let the run go,
   *  what a release's cut gets to book what it could not let go (LoopDeps.releaseMarginMs), and what close() gives a lost
   *  create's recovery under way to book its release (recoveriesDone). close() keeps it at its window's end, after the
   *  loops' release is cut, when it is longer than the stop's margin (runnerReserveMs). A finite number, 0 or more. */
  releaseMarginMs?: number;
  /** Claiming by memory as well as by count: a waiting run is claimed only while the runs this runner holds and it weigh
   *  no more than `budgetMib` together (each run's weight, `weigh`'s, is what a run of its harness reserves:
   *  runner/memory-claim.ts). Waiting runs are taken oldest first, and one that does not fit stops the claim there, so the
   *  runs behind it wait too and a heavy run is never passed over for ever by light ones. A run heavier than the whole
   *  budget is claimed when the runner holds nothing, so it never waits for ever. Absent: by count alone (`loops`). */
  memory?: RunnerMemory;
  /** The census a run's end writes in the place of the secrets its caller handed it, which that end erases
   *  (run-census.ts; RunPatch.census): made just before each final patch this runner writes, while the run's launch
   *  still holds them, and undefined for a run that holds none. One not made within censusMs, or that fails, is left
   *  out, said as an error event (step "census", the run's id and why): the end then writes the marker "unscanned", and
   *  the run's files are withheld from a cut read after it. Absent: no census (every such end writes the marker).
   *  `watch` (run-census.ts CensusWatch) is filled as it goes: its tally (each census line's counts), the recoverable
   *  marker the end writes in place of the bare one when none comes in time, and `retry`, which the runner runs once in
   *  the background after that end (censusRetry). */
  census?: (runId: string, watch: CensusWatch) => Promise<RunPatch["census"] | undefined>;
  /** The most a run's end waits for its census. Default CENSUS_MS. */
  censusMs?: number;
  /** The most the one retry after an end that made no census takes (censusRetry). Default the longer of CENSUS_RETRY_MS
   *  and censusMs. */
  censusRetryMs?: number;
  /** A refused stopped end that withdraws a call (endRefused): the first wait, its cap, and the tries at the cap before
   *  the run ends on its row alone. Defaults END_RETRY_BACKOFF_MS, END_RETRY_CAP_MS, END_RETRY_AT_CAP. */
  endRetryBackoffMs?: number;
  endRetryCapMs?: number;
  endRetryAtCap?: number;
  onEvent?: (event: RunnerEvent) => void;
  /** Called once a run this runner ended is final, before its end is said (the "ended" event), with the claim that ended
   *  it: what the run's earlier claims left is let go (workspace/run-end-computers.ts, their computers). A throw is said
   *  as an error; the run's end stands. Absent: nothing. */
  runEnded?: (claim: Claim) => Promise<void>;
  /** The pauses before each read again of what an end wrote unknown for want of an answer (end-repair.ts). Default
   *  END_REPAIR_DELAYS_MS. */
  endRepairDelaysMs?: readonly number[];
  /** For tests: the timer the end repairs' pauses and read bounds are armed on. Default: the real one (REAL_TIMER). */
  endRepairTimer?: BoundTimer;
  /** For tests: schedule only the background search for released resources.
   *  The claim deadline and active usage sampling keep their own timers. */
  releasedTimeTimer?: BoundTimer;
  /** The same provider price settings the computer and browser meters use. */
  usageEnv?: NodeJS.ProcessEnv;
  /** For tests: how often the runner sweeps again for a gone runner's pending end repairs (end-repair.ts). Default
   *  RUNNER_STALE_MS. */
  endRepairSweepMs?: number;
  /** The runner's clock (epoch ms) for what it writes itself: a withdrawn answer's time in an end it writes, and every
   *  backoff it releases a run with (the store reads them on its own clock, the same one). Default Date.now. */
  now?: () => number;
  /** The one redactor (redact.ts secretRedactor over the secrets the runner holds): every error text this runner writes
   *  to a run's row or end, or emits, passes through it, and each loop gets it (LoopDeps.redact). Default: the one over every secret this process's environment holds (runnerSecrets), so a runner
   *  started with none (runner/main.ts) still cuts the keys it was started with. */
  redact?: Redact;
  /** Called at each poll for runs (every pollMs, whether or not it holds any) and each renewal pass: the runner's own
   *  loop is turning. The runner process writes its heartbeat from it (runner/main.ts), so a check sees a runner that is
   *  idle and well, and not one whose loop has stopped. A throw is the caller's. */
  onBeat?: () => void;
  /** Renews this runner's claims while its event loop is held (renew-keeper.ts): told the claims it holds at each renew
   *  tick and at each claim taken or lost, and asked at a loss deadline whether it renewed them meanwhile. */
  keeper?: RenewKeeper;
  /** Whether this runner may claim now: undefined while it may, else why not, in words a person can act on (runner/main.ts
   *  diskFreeGate: a runner whose data directory is not the server's, while the server keeps runs' folders on its own
   *  disk; a runner given an Archil region whose S3 URL may not be the server's). Asked before each poll's claims (`fresh` false: an answer a few seconds old will do) and again, fresh, once a
   *  poll claimed any, before a loop starts on them: a run claimed as the answer changed is released at once, untouched,
   *  for a runner that can serve it. While it refuses, the runner claims nothing and says why on its presence row, where
   *  the server reads it (presence.ts runnersRefused); a throw is said as an error and that poll claims nothing. Absent:
   *  always. */
  claimGate?: (fresh: boolean) => Promise<string | undefined>;
  /** Whether this runner may claim now, for a while only: undefined while it may, else why not (runner/main.ts: its
   *  container near its memory limit, memory-pressure.ts memoryGate). Asked as claimGate is, before it. While it answers,
   *  the runner claims nothing and says why once at each change (a `pausing` event), but its presence row stays as it is:
   *  a pause is no refusal, so the server neither refuses a launch nor fails the runs queued (presence.ts runnersRefused),
   *  and messages to the runs it holds go on. The runs queued wait for a runner with room, this one once it has some. A
   *  throw is said as an error and that poll claims nothing. Absent: never. */
  claimPause?: (fresh: boolean) => Promise<string | undefined>;
  /** For tests: the claim deadline's clock (the deadline a claim not renewed in time is lost at, and the time its claimed
   *  until is reckoned from). Default: the real one. Nothing else in the runner reads it. */
  clock?: BoundTimer & { now(): number };
  /** For tests: the clock (epoch ms) a held learning child's deadline is read on (its launch's replay or audit
   *  deadline_at, store.runs.learningDeadlines): one still held at it is cancelled, as a person's cancel is. Default
   *  Date.now. */
  learningClock?: () => number;
}

/** A runner's memory budget and its runs' weights, in MiB (RunnerOptions.memory). `weigh` answers each id it is given; an
 *  id it leaves out weighs nothing. `room` and `claimed`, the claim reserve (memory-pressure.ts claimReserve): read once a
 *  poll, `room` is how many MiB the runner may still claim against what its container holds, its runs still starting
 *  counted at what they have still to grow (`held`: the runs it holds, each with its loop's Loop.starting; undefined when
 *  it can't tell), and each run claimed is told to `claimed` with its weight. A claim past that room waits as one past
 *  the budget does, unless the runner holds nothing. */
export interface RunnerMemory {
  readonly budgetMib: number;
  weigh(runIds: readonly string[]): Promise<ReadonlyMap<string, number>>;
  room?(held: ReadonlyMap<string, StartingRun | undefined>): number | undefined;
  claimed?(runId: string, mib: number): void;
}

export type RunnerEvent =
  | { type: "claimed"; claim: Claim }
  /** A run's start, once: its first claim (from queued). `agent` and `kind` are ids, never a secret. */
  | { type: "started"; runId: string; agent: string; kind: string; hosted?: OutcomeFields }
  /** A run's end, once it is final (ended, stopped, failed): its state and the cost its row holds, exact (null when
   *  unknown or only a bound), and `costAtMostUsd` when what it holds is the most the run can have cost. */
  /** `cause` on a failed run's: the failure's class (failure-cause.ts). Never the run's words: the runner's cut is not
   *  the run's own (run-cut.ts), which its error is served under. */
  | { type: "ended"; runId: string; agent: string; status: RunState | "cancelled"; costUsd: number | null; costAtMostUsd?: number; cause?: FailureCause; hosted?: OutcomeFields; modelPhase?: ModelPhase; failureCode?: string }
  /** `lateMs`: for a claim lost to its deadline (not-renewed), how late that deadline fired, in ms (0 on time). `revive`:
   *  for one whose late deadline's renew gave up (revive), why: its window ran out, its renew threw, or it was fenced. */
  | { type: "claim-lost"; runId: string; epoch: number; why: "fenced" | "not-renewed"; lateMs?: number; revive?: ReviveGaveUp }
  /** A claim whose loss deadline fired `lateMs` late (this process was held), kept by the one renew that followed. */
  | { type: "claim-revived"; runId: string; epoch: number; lateMs: number }
  | { type: "released"; runId: string; epoch: number; end: LoopEnd["state"] }
  /** A release that left the run running for another claim (the store keeps it: hand_backs), after its `released`, and
   *  why (HandBackCause). */
  | { type: "handed-back"; runId: string; epoch: number; cause: HandBackCause }
  /** close()'s drain is over: how long it took (`ms`), how many runs it held (`held`: those it began with, and those kept
   *  here that were answered meanwhile) and how many were still
   *  going at its end (`left`: stopped for the shutdown and handed back). Said once per close that held a run, a drain of
   *  0 ms (no --drain-timeout) included. */
  | { type: "drained"; ms: number; held: number; left: number }
  | { type: "refused"; runId: string; commandId: number; reason: string }
  /** The runner stopped claiming (`reason`, its claimGate's words) or claims again (null): said once at each change. */
  | { type: "refusing"; reason: string | null }
  /** The runner stopped claiming for a while (`reason`, its claimPause's words) or claims again (null): said once at each
   *  change. Not on its presence row. */
  | { type: "pausing"; reason: string | null }
  /** A learning child (a check's replay run, an audit's shadow run) held at its deadline: its cancel is written. */
  | { type: "learning-deadline"; runId: string }
  /** A claim that took over a turn which had lost its runner `lost` times in a row (lostInARow): the turn ends,
   *  its loop never started. */
  | { type: "lost-too-often"; runId: string; epoch: number; lost: number }
  /** A run's end made no census (RunnerOptions.census failed, or none came within censusMs): its end writes "unscanned",
   *  and the run's files are withheld from a cut read after it. `cause`: the error's code or name, or "timeout". Said
   *  beside the error event (step "census"), as its metric line (runner-metrics.ts): a runner whose every end fails it
   *  withholds every run's files. */
  | { type: "census-failed"; runId: string; cause: string; ms: number; files: number; bytes: number }
  /** A census made: at a run's end, or (`retry`) by the one retry after an end that made none, written in the marker's
   *  place. `ms` its time, `files` and `bytes` what it read, `capped` when a cap cut the walk short (run-census.ts
   *  CensusTally). */
  | { type: "census"; runId: string; ms: number; files: number; bytes: number; capped: boolean; retry?: true }
  /** The one retry after an end that made no census made none either, or could not write it (`cause`: "timeout", an
   *  error's code or name, or "moved": the launch's census is no longer the marker it was made for). The run's files stay
   *  withheld until an operator's `agentrun-serve recensus` or a continued run's next end counts them. */
  | { type: "census-retry-failed"; runId: string; cause: string; ms: number; files: number; bytes: number }
  /** One of a run's step marks (step-marks.ts) the runner itself says: `runner.wake`, it heard the run queued in this
   *  process; `runner.claim`, its claim of the run answered (`ms` from its poll's start); `runner.claim.reads`, the
   *  reads between the claim and the run's loop start. Said as its line (runner-metrics.ts metricLine). */
  | { type: "step"; runId: string; step: string; ms: number; at: number; fields?: StepFields }
  | { type: "error"; runId?: string; step: string; message: string };

/** Why a runner handed a run back, still running, for another claim: `drain`, its close stopped the run's loop after the
 *  drain; `interrupted`, the run's loop ended interrupted with the runner not closing (its Session closed itself: its
 *  backoff doubles in a row); `end_retry`, a stopped end refused
 *  (EndNotWithdrawn), tried again after a backoff; `give_back`, a claim nothing here holds, given back at once (an
 *  Unanswered claim that had landed, or one made as the runner closed). A lost claim is no hand-back: it is said as
 *  `claim-lost`, and the store moves the run without the runner. */
export type HandBackCause = "drain" | "interrupted" | "end_retry" | "give_back";

/** Why the renew after a late loss deadline (runner.ts revive) gave the claim up: `window`, no renewal came within its
 *  window; `threw`, its renew failed; `fenced`, the store refused it (another runner's claim, or the run moved on). */
export type ReviveGaveUp = "window" | "threw" | "fenced";

export interface Runner {
  readonly name: string;
  /** The incarnation of its word in the store (presence.ts: its caller's, else its own), which its loops hand each claim's
   *  computer (LoopDeps.incarnation): a computer a park keeps pinned to this runner names it. Absent with no store
   *  runners, where no word is kept. */
  readonly incarnation?: string;
  /** The claims this runner holds and has not lost. */
  held(): Claim[];
  /** How many values its redactor holds (redact.ts heldRedactor): every key a claim opened, never dropped, so each held
   *  text is searched for more of them as it serves runs. A count, never a value. */
  heldValueCount(): number;
  /** The runs it holds that it may end for its machine's memory (memory-pressure.ts memoryEnder): each held run, not lost,
   *  stopping or ending, whose loop knows its own processes (Loop.processes). A run's `end` resolves once its end is done, its
   *  processes gone: true when it ended for the machine's cause, false when it ended on its own terms first. */
  endable(): EndableRun[];
  /** Stops claiming (but for a run whose computer is kept here and that is answered during the drain:
   *  DRAIN_CLAIM_LEFT_MS), lets each held run go on to its own end for up to drainMs (one that only its clients hold is
   *  stopped as soon as no turn of it works, at once or in the drain: Loop.heldForClients), then stops every loop left
   *  where it can resume, flushes and releases their runs. `loopsStopping`: told once, RUNNER_RENEWALS_SERVED_MS into the
   *  close or once the drain is over and every loop left has been told to stop, whichever comes first, with the end of a whole
   *  window from then (epoch ms; none told on a close already made): a run that drain lets finish may still need what
   *  its caller stops there (a ChatGPT renewal: stopRenewals), and what the caller waits for from then ends by that end,
   *  inside RUNNER_RENEWAL_BOUND_MS. */
  close(loopsStopping?: (by: number) => void): Promise<void>;
  /** As if the process froze or died: every timer stops, nothing is stopped, flushed or released (a test's crash). */
  kill(): void;
}

/** The journal and runner share one reference to the current snapshot. */
interface Fence {
  /** A final journal patch changes epoch. Let the opening samples land first. */
  initialSample?: Promise<unknown>;
  state: ClaimState;
}

/** The commands that answer what a parked run waits on: a person's message, an approval's answer, a raise. */
const ANSWERS_A_PAUSE: ReadonlySet<string> = new Set(["steer", "approve", "deny", "raise"]);

/** Install the next snapshot before any caller effects. An ignored loss leaves the old one in place. */
function advance(fence: Fence, event: ClaimEvent): boolean {
  const next = move(fence.state, event);
  if (next === fence.state) return false;
  fence.state = next;
  return true;
}

/** The first store fault a claim's journal (fenced) threw, as store/fault.ts judges it: the store's own error, seen where it
 *  was thrown, in this process, for a loop of its own and a run's process alike (that one's journal is this one,
 *  run-child-host.ts journalTarget). A commit's fault fails pi's Session, so it stands. A read's fails that read alone
 *  (`read`): a commit that lands after it forgets it, the store having taken the run's next step. */
interface FaultSeen {
  seen?: { readonly kind: StoreFaultKind; readonly error: unknown; readonly read?: true };
}

interface Held {
  /** The rows handed on past a blocked row (PASSES_A_BLOCKED_ROW), by id: the cursor stays before the blocked row, so a
   *  later delivery reads them again and must not hand them on twice. */
  passed: Set<number>;
  /** The row the loop has now, and when it was handed on (a clock that only goes forward): one it stands on holds back
   *  every row behind it, but a stop or a cancel (stopBeside). */
  handing?: { readonly id: number; readonly at: number };
  readonly claim: Claim;
  loop: Loop;
  fence: Fence;
  /** The store fault its journal threw, read when its loop ends (storeFaulted). */
  faults: FaultSeen;
  /** Its loop's end was a store fault's, handed back to resume (storeFaulted): its release says so (run_attempts.fault). */
  faultedBack?: boolean;
  /** Its loop's end was a resumed claim's computer refused its start, handed back to try again (computerRefusedBack): its
   *  release waits this long before the run is claimable again. */
  computerBackoffMs?: number;
  /** Its loop's end was the wait for an earlier claim's computer to end: how long until the next try (olderPause). */
  olderPauseMs?: number;
  /** Its claim is handed back for this runner's own cause, with no stop asked of its loop: a read with no room for its
   *  answer (ReadsBusy, under READS_BUSY_TRIES), or a run its loop handed back before its harness started (LoopEnd
   *  `unstarted`: no free slot). Cut drain, so it never counts as a Session that closed itself (Claim.selfCloses). */
  givenBack?: boolean;
  /** Its stopped run's open turn could not be cut in any claim of the turn's budget (LoopEnd `uncut`, selfClosed): the run
   *  ends on its row alone (finish), so it is never reopened and that turn never goes on. */
  neverCut?: boolean;
  abort: AbortController;
  /** LoopDeps.claimGone's: aborted when the claim is lost, or the close's window is over. */
  gone: AbortController;
  /** Rows above this id have not been read for this claim. */
  cursor: number;
  /** The rows handed to its loop that answer a pause (ANSWERS_A_PAUSE), by id (resumeFailed). */
  answers: Set<number>;
  /** A hand-back under way (LoopDeps.handBack): its read of the run's untaken stop rows, then its stop. */
  handingBack?: Promise<void>;
  /** Its hand-back is for a computer its provider refused at the run's first call of it (LoopDeps.waitForComputer). */
  computerRefused?: string;
  /** Its hand-back is for a runner of another daemon (LoopDeps.passOn): its release says so. */
  passedOn?: true;
  /** Its computer was refused for its daemon after a runner of this build passed the run on already: its end is that
   *  refusal, not tried again (computerRefusedBack). */
  passedOnBefore?: true;
  /** When its release is cut, for a run a close handed on ahead of its own stop's window (heldForClients): a whole window
   *  from that hand-off, until the close's own begins (ProcessClose.releaseByNow). */
  handedOnBy?: () => number;
  /** The stop or cancel row a close found for it when its process was gone (closesUnder): its end, if its loop writes
   *  none (finish). */
  closeStop?: Command;
  /** Its start threw PlatformEnded (the runner killed its processes for its machine's memory, endable) and its end was
   *  written: `failed` in the cause's words, or `stopped`/`cancelled` for a person's stop or cancel that was waiting.
   *  Unset when it ended on its own terms. */
  platformEnded?: "failed" | "stopped" | "cancelled";
  /** The claim's first delivery has begun (hold): no delivery before it. A reopened run's claim waits for its earlier hold
   *  to settle before its loop starts, while polls and written rows come due: a loop not started yet cannot take a row
   *  (a run process's host answers { later }, which moves the cursor past it for the whole claim; the adapter loop holds a
   *  steer until it opens, so the first delivery, finding one under way, answered at once and deps.delivered resolved with
   *  a reopen's follow-up still on its way: the claim read it unsent, and a grade's words ran as a plain turn). */
  opened: boolean;
  delivering: boolean;
  /** A command was written while a delivery was in flight: one more delivery follows its end. */
  deliverAgain: boolean;
  /** The delivery under way, which the end waits for (up to endWaitMs) before it writes. */
  inFlight?: Promise<void>;
  deadline?: unknown;
  done?: Promise<void>;
  /** What the run weighs against the memory budget (RunnerOptions.memory), in MiB; 0 without one. */
  mib: number;
  /** Whether the run's session has sent its first model request of this claim (LoopDeps.modelAsked): the claim reserve
   *  (RunnerMemory.room) reserves nothing more for it. */
  asked(): boolean;
  /** A learning child's deadline (ms), read from its launch at its claim; undefined for any other run. */
  learningDeadline?: number;
  /** Aborted at that deadline: its loop's request gate sends no model request after it (LoopDeps.pastDeadline). */
  pastDeadline?: AbortController;
  /** The timer that cancels it at that deadline (armLearningDeadline). */
  learningTimer?: NodeJS.Timeout;
  /** Its cancel at that deadline is written (or being written): never twice. */
  overdue?: boolean;
}

/** A claim that only ends its run, with no loop (endRetried), or one a batch claimed and its loop has not taken up yet
 *  (claimMore's `waiting`): renewed with the held claims until its end lands, or until it is taken up. A renew's answer
 *  is kept for the one taken up: `renewedAt`, when that renew was asked, and `claim`, the renewed lease; `fenced`, the
 *  claim was lost meanwhile. `answered`: settles once a renew of it still out has answered, which a batch's hand-off
 *  waits for, so the hold takes that renew's claim, never the one before it. */
type EndOnly = { claim: Claim; landed: boolean; renewing: boolean; renewedAt?: number; fenced?: boolean; answered?: Promise<void> };

/** The pauses before each try again of a commit that says files of a run's folder were lost, after a store fault a retry
 *  can mend, and how long after the first fault a try may still begin: a store that stalls each try holds a park or an
 *  end no longer than that and one try more. */
const LOST_FILES_RETRY_MS: readonly number[] = [100, 500, 2_000];
const LOST_FILES_RETRY_WITHIN_MS = 5_000;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function startRunner(options: RunnerOptions): Runner {
  const {
    store,
    createLoop,
    name = runnerName(),
    loops = RUNNER_LOOPS,
    leaseMs = RUNNER_LEASE_MS,
    renewEveryMs = RUNNER_RENEW_EVERY_MS,
    stopMarginMs = RUNNER_STOP_MARGIN_MS,
    lateMarginMs = RUNNER_LATE_MARGIN_MS,
    pollMs = RUNNER_POLL_MS,
    random = Math.random,
    commandPollMs = 500,
    resumeTries = 3,
    resumeBackoffMs = RESUME_BACKOFF_MS,
    interruptBackoffMs = INTERRUPT_BACKOFF_MS,
    computerBackoffMs = COMPUTER_REFUSED_BACKOFF_MS,
    readsBusyTries = READS_BUSY_TRIES,
    unknownBackoffMs = 200,
    endWaitMs = 5_000,
    drainMs = 0,
    drainClaimLeftMs = DRAIN_CLAIM_LEFT_MS,
    maxLostRunners = MAX_LOST_RUNNERS,
    cleanupMs,
    releaseMarginMs = RELEASE_MARGIN_MS,
    memory,
    census,
    censusMs = CENSUS_MS,
    censusRetryMs = Math.max(CENSUS_RETRY_MS, censusMs),
    endRetryBackoffMs = END_RETRY_BACKOFF_MS,
    endRetryCapMs = END_RETRY_CAP_MS,
    endRetryAtCap = END_RETRY_AT_CAP,
    onEvent = () => {},
    runEnded,
    redact: given = processSecretRedactor(),
    now = Date.now,
    learningClock = Date.now,
    onBeat = () => {},
    clock = { now: () => Date.now(), ...REAL_TIMER },
    keeper,
  } = options;
  // The one instance every run's loop gets (LoopDeps.redact), able to hold what each claim opens from the store
  // (redact.ts holdClaimed): a stored key is cut wherever a key of the runner's environment is.
  const redact = heldRedactor(given);
  // What an end wrote unknown for want of an answer, read again after it (end-repair.ts); this runner's own left pending
  // by its last process, and a gone runner's (a restart runs under a new name), are taken up now and at each sweep. A run
  // this runner holds, or whose end it is still handing to repairs.start() (`handing`), is never swept: its own repair,
  // with its metrics' reader, is about to begin. (`runs` is read only after the first sweep's store read.)
  const handing = new Set<string>();
  const repairs = endRepairs({ store, runner: name, redact, holds: (runId) => runs.has(runId) || handing.has(runId), ...(options.endRepairDelaysMs ? { delaysMs: options.endRepairDelaysMs } : {}), ...(options.endRepairTimer ? { timer: options.endRepairTimer } : {}), ...(options.endRepairSweepMs ? { sweepMs: options.endRepairSweepMs } : {}) });
  void repairs.resume();
  // The process's tracing, made at its runner's start rather than at its first claim: on, it says so then, and where its
  // spans go (otel/tracer.ts); off (no OTLP endpoint), nothing of OpenTelemetry loads and nothing is said.
  void genAiTracing().catch(() => undefined);
  /** The first try whose wait is the cap (endRefused): 7 with the defaults (5 s × 2^6 = 320 s, over the 300 s cap). */
  const endRetryCapFrom = 1 + Math.ceil(Math.log2(endRetryCapMs / endRetryBackoffMs));
  const beat = () => {
    try {
      onBeat();
    } catch {
      // The caller's: a heartbeat it could not write never stops the runner.
    }
  };
  if (!(stopMarginMs < leaseMs && renewEveryMs < leaseMs - stopMarginMs)) {
    throw new RangeError(`a claim of ${leaseMs} ms must be renewed (every ${renewEveryMs} ms) before its stop margin (${stopMarginMs} ms)`);
  }
  if (!(Number.isFinite(releaseMarginMs) && releaseMarginMs >= 0)) {
    throw new RangeError(`a release margin must be a finite number of ms, 0 or more: ${releaseMarginMs}`);
  }
  // The runs' live view: every loop this runner makes reports its run's held state to the one ticker, which writes it
  // once a tick and is closed at the end of close(), after the drain and the loops' stop.
  const { live = {} } = options;
  const ticker = live !== false && store.live ? withLiveTicker({ live: store.live }, createLoop, live) : undefined;
  const loopsOf: LoopFactory = ticker?.createLoop ?? createLoop;
  const emit = (event: RunnerEvent) => {
    try {
      // An error's text is cut of every secret the runner holds before anyone hears it.
      onEvent(event.type === "error" ? { ...event, message: headCut(redact, event.message, SHOWN_HEAD_CHARS) } : event);
    } catch {
      // A listener's throw is its own.
    }
  };
  /** Run `runId`'s step `step`, begun at `startedAt` (stepNow()) and ended now, or at `endedAt` (step-marks.ts). */
  const stepped = (runId: string, step: string, startedAt: number, fields?: StepFields, endedAt?: number) => emit({ type: "step", runId, step, ...stepSpan(startedAt, endedAt), ...(fields ? { fields } : {}) });
  /** Each run's start line in flight, so its end line (announceEnd) never comes before it. */
  const startLines = new Map<string, Promise<void>>();
  /** A run's start, said once: only its first claim (from queued) says it, so a claim taken over after a lost one, or a
   *  resume of a parked run, says nothing. Said with the run's agent and its revision's kind, read now. */
  const announceStart = (claim: Claim): Promise<void> => {
    if (claim.from !== "queued" || !store.runs.get || !store.agents) return Promise.resolve();
    const said = (async () => {
      const run = await store.runs.get!(claim.runId);
      if (!run) return;
      const revision = await store.agents!.revision(run.revisionId);
      const { made: hosted } = await within(hostedOutcomeFields(store, run, revision), 500);
      emit({ type: "started", runId: claim.runId, agent: run.agentId, kind: revision?.kind ?? "unknown", ...(hosted ? { hosted } : {}) });
    })().catch(() => undefined);
    startLines.set(claim.runId, said);
    // Once said the entry has done its work: a run another runner ends would otherwise leave it here for good.
    void said.then(() => { if (startLines.get(claim.runId) === said) startLines.delete(claim.runId); });
    return said;
  };
  /** A run's end, said once its row is final: read after the run's release, so a stop that only released it (a shutdown,
   *  a lost claim: the run still running) says nothing. What its earlier claims left goes first (runEnded). */
  const announceEnd = async (claim: Claim, cause?: FailureCause, asked?: boolean): Promise<void> => {
    if (!store.runs.get) return;
    try {
      await startLines.get(claim.runId);
      const run = await store.runs.get(claim.runId);
      if (!run || !isFinalRunState(run.state) || (claim.startedAt !== undefined && run.startedAt !== claim.startedAt)) return;
      await runEnded?.(claim).catch((error: unknown) => emit({ type: "error", runId: claim.runId, step: "run end", message: message(error) }));
      // A failed run's class, as its loop or this runner knew it (internal when neither did, or one a run's process told
      // that is no class).
      const failed = run.state === "failed" ? { cause: isFailureCause(cause) ? cause : ("internal" as const) } : {};
      const { made: hosted } = await within(
        Promise.resolve().then(async () => hostedOutcomeFields(store, run, await store.agents?.revision(run.revisionId))),
        500,
      );
      const dimensions = !hosted ? {} : run.state !== "failed" ? { hosted } : {
        hosted,
        failureCode: errorOfRow(run.summary).code,
        modelPhase: outcomeModelPhase(hosted, asked, claim.from === "queued" && claim.epoch === 1),
      };
      emit({ type: "ended", runId: claim.runId, agent: run.agentId, status: endedStatus(run), costUsd: run.costUsd === null || run.costUsd === undefined ? null : Number(run.costUsd.toFixed(6)), ...(typeof run.costAtMostUsd === "number" ? { costAtMostUsd: Number(run.costAtMostUsd.toFixed(6)) } : {}), ...failed, ...dimensions });
    } catch {
      // A line that could not be read is not said; the run's end stands.
    }
  };
  /** Every run this runner claimed whose loop has not settled, lost ones included (they still take a loop's place). */
  const runs = new Map<string, Held>();
  /** A lost claim's loop that had not settled when its run was claimed again (its place in `runs` taken by the new one):
   *  still counted against `loops` until it settles, so a loop that ignores its stop never lets the runner hold more. */
  const replaced = new Set<Held>();
  /** The ends this runner writes with no loop (endRetried, endLost): close() waits for them, and each holds one of `loops`
   *  until it settles, as its reads and scans (what the run spent, its files) are work a claimed run would also do. */
  const endings = new Set<Promise<void>>();
  /** The claims those ends hold, renewed (renewAll) until each end lands. */
  const endOnly = new Set<EndOnly>();
  /** Each run's ends in a row, on this runner, as interrupted on its own: its next release's backoff doubles with them. */
  const interruptedInARow = new Map<string, number>();
  /** Each run's store faults on this runner, its resumes' budget only on a store that keeps no attempts (no
   *  Claim.storeFaults), as run-child-host.ts counts deaths there: where the store counts, its per-turn count alone decides. */
  const storeFaults = new RunDeaths(RUN_STORE_FAULT_RESUMES);
  /** Each run's self-closed Sessions on this runner (selfClosed), the same way: only on a store that keeps no attempts. */
  const selfCloses = new RunDeaths(RUN_SELF_CLOSE_RESUMES);
  const computerRefusals = new RunDeaths(RUN_COMPUTER_REFUSED_RESUMES);
  /** Each run's claims in a row, on this runner, that ended on a read with no room for its answer (ReadsBusy). */
  const busyInARow = new Map<string, number>();
  const shutdown = new ProcessClose();
  /** Resolves once close() begins (RUN_GONE_CLOSE_WAIT_MS). */
  let closeBegan: () => void = () => {};
  const closeBegins = new Promise<void>((resolve) => (closeBegan = resolve));
  /** Whether this runner is closing, or begins to within `ms`. */
  const closingWithin = async (ms: number): Promise<boolean> => {
    if (shutdown.closed) return true;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([closeBegins, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]);
    clearTimeout(timer);
    return shutdown.closed && !shutdown.killed;
  };
  /** Whether `held`'s run, whose process is gone, is handed back for this runner's close: the runner closes, or begins
   *  to within RUN_GONE_CLOSE_WAIT_MS, and the claim is neither lost nor killed nor stopped by any stop but the
   *  shutdown's, before the wait or in it (a person's stop that lands then is the run's end, never a resume). A stop or
   *  cancel a person sent that no delivery has handed on yet is one too, read as the close reads it (closingEnds), since
   *  the close reads none for a run already stopping: it stops the loop as its delivery would, and the run is not handed
   *  back; a loop whose process is gone writes no end, so its end is that row's (finish). Else it is marked stopped for
   *  the shutdown, so its release cuts it drain. */
  const closesUnder = async (held: Held): Promise<boolean> => {
    const endsOtherwise = () => shutdown.killed || held.fence.state.lost || (held.fence.state.stopping && held.fence.state.stoppedFor !== "shutdown");
    if (endsOtherwise()) return false;
    if (!(await closingWithin(RUN_GONE_CLOSE_WAIT_MS)) || endsOtherwise()) return false;
    const end = (await closingEnds([held])).get(held.claim.runId);
    if (endsOtherwise()) return false;
    if (end && !held.fence.state.stopping) {
      held.cursor = Math.max(held.cursor, end.id);
      held.closeStop = end;
      stopLoop(held, stopOf(end));
      return false;
    }
    advance(held.fence, { type: "stop", reason: "shutdown" });
    return true;
  };
  let pollTimer: NodeJS.Timeout | undefined;
  let commandTimer: NodeJS.Timeout | undefined;
  /** Stops listening for written commands (store.watchCommands); set once the runner has started. */
  let unwatchCommands: (() => void) | undefined;
  let polling = false;

  /** Store.closeToMessages, never rejecting: a run that cannot be closed ends as it would have. */
  const closeToMessages = async (claim: Pick<Claim, "runId" | "epoch">, options?: { readonly now?: true }): Promise<boolean> => {
    try {
      return (await store.closeToMessages?.(claim, options)) ?? true;
    } catch (error) {
      if (isFenced(error)) return true;
      emit({ type: "error", runId: claim.runId, step: "close to messages", message: message(error) });
      return true;
    }
  };

  /** The census of `claim`'s run for its end (RunnerOptions.census), as a patch's part: none past censusMs, or when it fails.
   *  Either is said as an error event (step "census") with the run's id and why, so a 403 on the run's files after its
   *  end can be traced, and as a census-failed event, which a log-based alert counts: an error's code or name only,
   *  never its message, which may name a file of the run's. */
  const censusFor = async (claim: Pick<Claim, "runId" | "epoch">): Promise<Pick<RunPatch, "census">> => {
    const { runId } = claim;
    // First: a message taken from here on would have its values left out of the count, and be refused by the end.
    await closeToMessages(claim, { now: true });
    if (!census) return {};
    // And a value a command is being handed (kept-values.ts) lands first, or it would change the launch under the count.
    await keptValuesSettled(runId);
    const watch: CensusWatch = { files: 0, bytes: 0, capped: false };
    const began = performance.now();
    const counting = census(runId, watch);
    const { made, cause } = await within(counting, censusMs);
    const ms = Math.round(performance.now() - began);
    if (made && !watch.refused) {
      emit({ type: "census", runId, ms, files: watch.files, bytes: watch.bytes, capped: watch.capped });
      return { census: made };
    }
    // No count could be made (run-census.ts countBase): an earlier end left the bare marker, or a marker of values this
    // launch doesn't hold. The end writes the marker it answered (or the bare one), and no retry can do better.
    const why = watch.refused !== undefined ? `no census can be made (${watch.refused})` : cause === "timeout" ? `none within ${censusMs} ms` : cause !== undefined ? `it failed (${cause})` : undefined;
    if (why === undefined) return {};
    emit({ type: "error", runId, step: "census", message: `${why}: the end writes "unscanned", and the run's files are withheld from a cut read after it` });
    emit({ type: "census-failed", runId, cause: watch.refused ?? cause ?? "unknown", ms, files: watch.files, bytes: watch.bytes });
    if (watch.refused !== undefined) return made ? { census: made } : {};
    if (!watch.marker) return {};
    if (cause === "timeout") censusRetry(runId, watch.marker, () => counting, watch);
    else if (watch.retry) {
      const tally: CensusTally = { files: 0, bytes: 0, capped: false };
      const again = watch.retry;
      censusRetry(runId, watch.marker, () => again(tally), tally);
    }
    return { census: watch.marker };
  };

  /** `counting`'s answer within `ms`, or none: `cause` "timeout" past it, or the error's code or name when it fails (never
   *  its message, which may name a file of the run's). The count itself is left to go on. `background`: its timer holds
   *  no process open (the retry's, which no end waits for). */
  const within = async <T>(counting: Promise<T>, ms: number, { background = false }: { background?: boolean } = {}): Promise<{ made?: T; cause?: string }> => {
    let stop = () => {};
    const late = new Promise<{ cause: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ cause: "timeout" }), ms);
      if (background) timer.unref();
      stop = () => clearTimeout(timer);
    });
    return Promise.race([counting.then((made) => ({ made }), (error: unknown) => ({ cause: causeOf(error) })), late]).finally(() => stop());
  };

  /** The runs whose one census retry is under way: never two for a run. */
  const censusRetries = new Set<string>();

  /**
   * The one retry after run `runId`'s end wrote `marker` (run-census.ts CensusMarker) with no census, in the background,
   * within censusRetryMs. `count`: the end's count still going when it ran out of time (no second walk over the same
   * files), else the same count again when the end's failed; `tally` fills as it reads. Its census is written in the
   * marker's place (store.runs.recensus) only while the launch still holds that marker and no sealed secrets: until the
   * end lands (the launch still holds `marker.sealed`) it tries again every 200 ms within its time; a message that seals
   * secrets again, or any later census, leaves it nothing to write. Said as a census line (`retry`), or as
   * census-retry-failed. The values it counts with are in this process alone, opened before the end erased them.
   */
  const censusRetry = (runId: string, marker: NonNullable<RunPatch["census"]>, count: () => Promise<RunPatch["census"] | undefined>, tally: CensusTally): void => {
    if (!store.runs.recensus || censusRetries.has(runId) || shutdown.closed) return;
    const recensus = store.runs.recensus;
    censusRetries.add(runId);
    const began = performance.now();
    const deadline = began + censusRetryMs;
    const failed = (cause: string) => emit({ type: "census-retry-failed", runId, cause, ms: Math.round(performance.now() - began), files: tally.files, bytes: tally.bytes });
    void (async () => {
      const { made, cause } = await within(count(), censusRetryMs, { background: true });
      if (!made) return failed(cause ?? "empty");
      for (;;) {
        if (shutdown.closed) return failed("closed");
        const wrote = await recensus(runId, made.json, marker);
        if (wrote === "written") {
          emit({ type: "census", runId, ms: Math.round(performance.now() - began), files: tally.files, bytes: tally.bytes, capped: tally.capped, retry: true });
          return;
        }
        if (wrote === "moved") return failed("moved");
        if (performance.now() + 200 > deadline) return failed("timeout");
        await new Promise((resolve) => setTimeout(resolve, 200).unref());
      }
    })()
      .catch((error: unknown) => failed(causeOf(error)))
      .finally(() => censusRetries.delete(runId));
  };

  /** Whether a commit says files of the run's folder were lost (FOLDER_SYNC_FAILED): the computer that held them is let go
   *  soon after, so no later claim could find out and say it. */
  const tellsLostFiles = (batches: readonly unknown[]): boolean =>
    batches.some((batch) => (Array.isArray(batch) ? batch : [batch]).some((write) => (write as { type?: string } | undefined)?.type === "entry" && (write as { value?: { kind?: string } }).value?.kind === FOLDER_SYNC_FAILED));

  /** `send`, a commit, sent again after a store fault a retry can mend (LOST_FILES_RETRY_MS), before pi sees the fault and
   *  fails its Session on it. Never written twice: a first one that landed unanswered holds its ids, so the store refuses
   *  the second, and the fault stands. The last fault stands too, and a lost claim ends the tries. */
  const sentAgain = async <T extends { kind?: string }>(send: () => Promise<T>, lost: () => boolean): Promise<T> => {
    let fault: unknown;
    try {
      return await send();
    } catch (error) {
      fault = error;
    }
    const began = performance.now();
    for (const pause of LOST_FILES_RETRY_MS) {
      if (storeFault(fault) !== "transient" || performance.now() - began > LOST_FILES_RETRY_WITHIN_MS) break;
      await new Promise((resolve) => setTimeout(resolve, pause));
      if (lost()) break;
      try {
        const result = await send();
        if (result?.kind === "refused") break;
        return result;
      } catch (error) {
        fault = error;
      }
    }
    throw fault;
  };

  /** The run's journal with this runner's fence on its one write: after the claim is lost, commit throws ClaimLost. A
   *  commit that lands a final run patch (the loop's own end, which is the run's release) calls `ended` at once: from
   *  then the run is ending, before the loop's teardown, so a renew answered Fenced by that end's epoch is never a lost
   *  claim. The patch lands exactly when the batch that writes its effect (the record it is staged with) is stored
   *  (RunStorage.commit): a group commit stores its batches in order up to the first it refuses, so the end's batch can
   *  land while a later sibling is refused, and an end whose own batch is refused has not landed. What it writes and
   *  stages is cut of the run's own tool keys (redact.ts carry), its names too: they are erased at its turn's end, so no
   *  read could. A store fault its calls throw, a commit's or a read's, is noted in `faults` as it passes, never changed
   *  (FaultSeen): pi fails its Session on a commit's and says so in words of its own, so only here is the store's own
   *  error seen. */
  const fenced = (journal: Journal, fence: Fence, claim: Pick<Claim, "runId" | "epoch">, ended: () => void, lost: () => void, faults: FaultSeen): Journal => {
    const { runId } = claim;
    // A commit's fault: the first stands (pi's Session failed on it), over any read's before it. Each is marked with its
    // kind as it passes (markStoreFault), so a run's process, past which its class and cause do not cross, judges it so too.
    const noted = (error: unknown) => {
      const kind = storeFault(error);
      if (kind !== undefined) markStoreFault(error, kind);
      if (faults.seen !== undefined && faults.seen.read !== true) return;
      if (kind !== undefined) faults.seen = { kind, error };
    };
    // A read's refusal fails that read alone, never pi's Session (its StorageRequestError): only a fault a retry can mend
    // is noted from one, for a loop that throws it on (adapter-loop.ts). Any other is the loop's to end in its own words.
    const notedRead = (error: unknown) => {
      if (storeFault(error) !== "transient") return;
      markStoreFault(error, "transient");
      if (faults.seen === undefined) faults.seen = { kind: "transient", error, read: true };
    };
    /** The effect of the final patch staged and not yet landed, as the store keeps it until a commit stores it. */
    let finalEffect: number | undefined;
    /** That final patch's stage as given to the store, and its census, begun when it was staged: the commit that writes
     *  its effect stages it again with the census, so the end's commit writes it (refuseLeftovers). */
    let finalStaged: { readonly staged: { run?: Record<string, unknown> } & Record<string, unknown>; readonly census: Promise<Pick<RunPatch, "census">> } | undefined;
    /** The commit that carries the final patch, while it waits for its census: a commit asked after it waits for it, so
     *  the run's commits land in the order they were asked. */
    let ending: Promise<unknown> | undefined;
    // A stage the runner makes itself (its run's end, a summary cut to a head, headCut) is small, and cut here; a stage
    // from the run's process comes cut already (carriedCutAlready), and a commit is cut off the event loop
    // (run-cut-pool.ts cutOffLoop): a commit holds what the run's tools returned, megabytes of it at times.
    const carriedOut = <T>(given: T): T => {
      const carried = redact.carried(runId);
      return carried && !carriedCutAlready(given) ? cutCarriedWrites(given, carried) : given;
    };
    const carriedOffLoop = async <T>(given: T): Promise<T> => {
      const carried = redact.carried(runId);
      return carried ? cutOffLoop([carriedUse(carried)], ([cut]) => cutCarriedWrites(given, cut!)) : given;
    };
    return new Proxy(journal, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        if (property === "stage") {
          return (staged: { run?: { state?: string }; also?: unknown; effect?: unknown } | undefined, ...rest: unknown[]) => {
            const given = carriedOut(staged);
            const result = value.call(target, given, ...rest);
            // As the store keeps it: a run patch or rows staged again replace the one staged before.
            if (staged?.run !== undefined || staged?.also !== undefined) {
              finalEffect = isFinalRunState(staged.run?.state) ? Number(staged.effect) : undefined;
              finalStaged = finalEffect !== undefined && given ? { staged: given as never, census: censusFor(claim) } : undefined;
            }
            return result;
          };
        }
        if (property !== "commit") {
          // A read (or any call but a commit): its answer or its refusal as it was, a store fault noted on its way.
          return (...args: unknown[]) => {
            let result: unknown;
            try {
              result = value.apply(target, args);
            } catch (error) {
              notedRead(error);
              throw error;
            }
            if (result instanceof Promise) result.catch(notedRead);
            return result;
          };
        }
        // pi's commit is async and pi chains on it (group commit, the publish queue): the refusal is a rejected promise,
        // so it fails that commit on the path pi already handles, never a throw out of a caller that is not async.
        return (...args: unknown[]) => {
          if (fence.state.lost) return Promise.reject(new ClaimLost(`run ${runId}: this runner lost its claim; the commit is not written`));
          const effect = finalEffect;
          const batches = (Array.isArray(args[0]) ? args[0] : [args[0]]) as unknown[];
          const at = effect === undefined ? -1 : batches.findIndex((batch) => (Array.isArray(batch) ? batch : [batch]).some((write) => Number((write as { value?: { id?: unknown } } | undefined)?.value?.id) === effect));
          const before = ending;
          const carrying = at >= 0 ? finalStaged : undefined;
          const applied = (before?.catch(() => undefined) ?? Promise.resolve()).then(async () => {
            if (carrying) {
              if (fence.initialSample) await fence.initialSample;
              const { census: made } = await carrying.census;
              // Staged again only while it is still the final patch staged, with its census beside it.
              if (made && finalStaged === carrying) (Reflect.get(target, "stage", target) as (staged: unknown) => void).call(target, { ...carrying.staged, run: { ...carrying.staged.run, census: made } });
            }
            // A late deadline's renew on its way (revive): the store would refuse the commit on the lease that ran out, so
            // it waits for the renew's answer, and is written under the claim it keeps, or refused with the claim lost.
            while (fence.state.reviving) await fence.state.reviving;
            if (fence.state.lost) throw new ClaimLost(`run ${runId}: this runner lost its claim; the commit is not written`);
            const sent = [await carriedOffLoop(args[0]), ...args.slice(1)];
            const revives = fence.state.revives;
            if (carrying) advance(fence, { type: "final-sent", pending: committed });
            const send = async () => (await value.apply(target, sent)) as { stored?: number; kind?: string };
            try {
              return await (tellsLostFiles(batches) ? sentAgain(send, () => fence.state.lost) : send());
            } catch (error) {
              // Refused by the fence (nothing written) with a late deadline's renew sent after this commit was: the process
              // was held while it was on its way, and it reached the store after the lease ran out. The renew's answer
              // decides: written once more under the claim it keeps, or refused with the claim lost.
              if (!isFenced(error)) throw error;
              // No revival began after this commit was sent: the refusal itself proves this claim is gone. Record that
              // in memory now, before the loop can turn the storage refusal into a failed run under a later renewal.
              if (fence.state.revives === revives) {
                lost();
                throw error;
              }
              while (fence.state.reviving) await fence.state.reviving;
              if (fence.state.lost) throw new ClaimLost(`run ${runId}: this runner lost its claim; the commit is not written`);
              try {
                return (await value.apply(target, sent)) as { stored?: number };
              } catch (again) {
                // Refused again under the claim the revive kept: its renewal was read after the lease it granted ran out,
                // and another runner claimed the run meanwhile. This refusal proves the claim gone, as the first would have.
                if (isFenced(again)) lost();
                throw again;
              }
            }
          }).then((result) => {
            // The store took the run's next step: a read's fault seen before it ended nothing.
            if (faults.seen?.read === true) faults.seen = undefined;
            return result;
          }, (error: unknown) => {
            noted(error);
            throw error;
          });
          if (carrying || before) ending = applied;
          const committed = applied.then((result) => {
            if (at >= 0 && at < (result?.stored ?? 0) && finalEffect === effect) {
              finalEffect = undefined;
              ended();
            }
            return result;
          });
          if (!carrying) return committed;
          return committed.finally(() => {
            advance(fence, { type: "final-answered", pending: committed });
          });
        };
      },
    });
  };

  /** When a claim answered now (a claim's, or a renew's, asked at `sentAt`) is lost unless renewed, on `clock`: its
   *  lease less the stop margin. On a store whose lease clock is this process's own (Store.leaseClock: SQLite) that is
   *  the claim's `until`, read on that clock now, less the margin: the store granted the lease from when the call held
   *  the writer lock, so a call that waited in line for it (another write holding the lock, this runner's own calls
   *  before it on a loaded disk) keeps what it was granted. Otherwise (Postgres: the database's clock) it is reckoned
   *  from when the call was asked, which is never later than its lock. Either way it falls the margin before the
   *  store's lease runs out, and another runner may claim the run. */
  const deadlineOf = (claim: Claim, sentAt: number): number => {
    const leaseNow = store.leaseClock?.();
    return leaseNow === undefined ? sentAt + leaseMs - stopMarginMs : clock.now() + (claim.until - leaseNow) - stopMarginMs;
  };

  /** The claims the keeper renews while this loop is held (renew-keeper.ts): those a renew tick would send, the ones with
   *  a renew or a revive on its way included. Told from this loop, so each telling is also its heartbeat. */
  const keepClaims = () => {
    if (!keeper) return;
    const held = [...runs.values()].filter((one) => !one.fence.state.lost && !one.fence.state.renewalFenced && !one.fence.state.landed).map((one) => one.claim);
    const ends = [...endOnly].filter((only) => !only.landed && !only.fenced).map((only) => only.claim);
    keeper.hold(shutdown.killed ? [] : [...held, ...ends]);
  };

  const armDeadline = (held: Held, at: number) => {
    clock.clearTimeout(held.deadline);
    held.deadline = clock.setTimeout(() => deadlineFired(held, at), Math.max(0, at - clock.now()));
  };

  /** The claim's loss deadline, due at `at`, fired. On time (within lateMarginMs) no renew landed in the lease: the claim
   *  is lost. Later than that, this process was held (its event loop: a stalled disk's write, a long pause), and its renews
   *  with it: a renew goes out at once (revive) before the claim is given up. */
  const deadlineFired = (held: Held, at: number) => {
    const lateMs = Math.max(0, clock.now() - at);
    if (held.fence.state.renewalFenced) return loseClaim(held, "fenced");
    // On time, no renew landed in the lease, unless the keeper renewed it while this loop was held (renew-keeper.ts):
    // then its renew goes out at once, as for a late deadline, and the store's answer decides.
    const kept = keeper?.renewedWithin(leaseMs - stopMarginMs) ?? false;
    if ((lateMs <= lateMarginMs && !kept) || held.fence.state.lost || held.fence.state.ending || shutdown.killed) return loseClaim(held, "not-renewed", lateMs);
    void revive(held, lateMs);
  };

  /** Another runner's claim in the gap wins because the revive fence requires this claim's epoch and runner: a fenced
   *  answer loses the claim at once. For a lease on the database clock, the runner arms the deadline from the send time
   *  of the renew that landed. Commits wait for a confirmed renewal. Busy retries within the same window. A renewal the
   *  store granted stands however late this loop reads it: the revive fence already proved no one took the run.
   *
   *  A window that ran out, or a renew that failed, loses the claim, unless the keeper renewed it within the window
   *  (renew-keeper.ts). Then the store's lease did not run out; this loop's own timers did, while it was held again
   *  (a renew still waiting on the loop when the hold began runs past its store bound, and a window timer fires before a
   *  held loop reads the answer that came meanwhile). The revive goes on in a new window, its renew still out waited
   *  for, never sent twice at once. The keeper covers a held loop only up to KEEPER_MAX_HOLD_MS, so a longer hold still
   *  loses the claim. */
  const revive = async (held: Held, lateMs: number) => {
    let answered!: () => void;
    const pending = new Promise<void>((resolve) => (answered = resolve));
    advance(held.fence, { type: "revive", pending });
    const windowMs = leaseMs - stopMarginMs;
    const inactive = () => held.fence.state.lost || held.fence.state.ending || shutdown.killed;
    const renew = async (reviveBy: number): Promise<{ claim: Claim; sentAt: number } | "fenced" | undefined> => {
      while (!inactive()) {
        const sentAt = clock.now();
        const deadlineMs = reviveBy - sentAt;
        if (deadlineMs <= 0) return;
        const [result] = await store.renewMany([held.claim], { leaseMs, revive: true, deadlineMs });
        if (inactive() || result === undefined) return;
        switch (result.kind) {
          case "renewed": return { claim: result, sentAt };
          case "fenced": return "fenced";
          case "busy":
            if (clock.now() >= reviveBy) return;
            await new Promise<void>((resolve) => clock.setTimeout(resolve, Math.min(250, reviveBy - clock.now())));
            break;
          default: throw new TypeError(`Unknown lease renewal result ${result satisfies never}`);
        }
      }
    };
    let renewed: { claim: Claim; sentAt: number } | undefined;
    let gaveUp: ReviveGaveUp = "window";
    let attempt: ReturnType<typeof renew> | undefined;
    while (!inactive()) {
      attempt ??= renew(clock.now() + windowMs);
      let bound: unknown;
      let outcome: Awaited<ReturnType<typeof renew>> | "window" | "threw";
      try {
        outcome = await Promise.race([attempt, new Promise<"window">((resolve) => (bound = clock.setTimeout(() => resolve("window"), windowMs)))]);
      } catch (error) {
        emit({ type: "error", runId: held.claim.runId, step: "renew", message: message(error) });
        outcome = "threw";
      } finally {
        clock.clearTimeout(bound);
      }
      if (typeof outcome === "object") {
        renewed = outcome;
        break;
      }
      gaveUp = outcome ?? "window";
      if (inactive() || gaveUp === "fenced" || !(keeper?.renewedWithin(windowMs) ?? false)) break;
      if (outcome === "window") continue;
      attempt = undefined;
      // A renew that failed, or a window of busy answers, is not sent again at once.
      await new Promise<void>((resolve) => clock.setTimeout(resolve, 250));
    }
    // The claim is settled before its waiting commits go on: written under the renewed claim, or refused as lost.
    if (!inactive()) {
      if (renewed !== undefined) {
        advance(held.fence, { type: "renewed", claim: renewed.claim });
        armDeadline(held, deadlineOf(held.claim, renewed.sentAt));
        emit({ type: "claim-revived", runId: held.claim.runId, epoch: held.claim.epoch, lateMs });
      } else {
        advance(held.fence, { type: "revival-done" });
        loseClaim(held, "not-renewed", lateMs, gaveUp);
      }
    }
    advance(held.fence, { type: "revival-done" });
    answered();
  };

  /** The claim is gone (fenced) or about to run out unrenewed: write nothing more, and stop the loop. `lateMs`: how late
   *  its loss deadline fired (not-renewed). `revive`: why the renew after a late deadline gave up (revive). */
  const loseClaim = (held: Held, why: "fenced" | "not-renewed", lateMs?: number, revive?: ReviveGaveUp) => {
    // A run that is ending gave its claim up itself (or is about to): a Fenced answer to a call that was in flight then
    // is no lost claim, and its loop has already stopped. A write refused while a late deadline's renew is on its way was
    // refused on the lease that ran out: that renew's answer says whether the claim is lost.
    if (shutdown.killed || (why === "fenced" && held.fence.state.reviving)) return;
    if (!advance(held.fence, { type: "lose" })) return;
    clock.clearTimeout(held.deadline);
    keepClaims();
    emit({ type: "claim-lost", runId: held.claim.runId, epoch: held.claim.epoch, why, ...(lateMs === undefined ? {} : { lateMs }), ...(revive === undefined ? {} : { revive }) });
    // Its attempt was cut by the lapse, said while this runner is still there (run_attempts); a store it cannot reach
    // leaves it unsaid, and the claim that takes the run over reads a crash.
    store.runAttempts?.lapsed(held.claim.runId, held.claim.epoch).catch(() => undefined);
    stopLoop(held, { kind: "claim-lost" });
    held.gone.abort();
    held.abort.abort(new ClaimLost(`run ${held.claim.runId}: claim lost (${why})`));
  };

  const stopLoop = (held: Held, reason: StopReason) => {
    // A person's stop of a run that keeps its computer for its owner ends its agent only: its rows (the owner's calls,
    // the release, a cancel) are still handed on until the computer is let go.
    const keeping = held.loop.keepsComputer?.(reason) ?? false;
    advance(held.fence, { type: "stop", reason: reason.kind, keeping });
    held.loop.stop(reason).catch((error: unknown) => emit({ type: "error", runId: held.claim.runId, step: "stop", message: message(error) }));
  };

  /** Stops the loop of `now` for a shutdown and aborts its signal, once: by a person's stop or cancel no delivery had
   *  handed on yet, when there is one, else handed back cut drain, its turn resumed on the next claim. */
  const handBackNow = (now: Held): Promise<void> => {
    if (now.fence.state.ending || now.fence.state.stopping || now.fence.state.lost) return now.handingBack ?? Promise.resolve();
    now.handingBack ??= (async () => {
      const end = (await closingEnds([now])).get(now.claim.runId);
      if (now.fence.state.ending || now.fence.state.stopping || now.fence.state.lost) return;
      if (end) {
        now.cursor = Math.max(now.cursor, end.id);
        stopLoop(now, stopOf(end));
        if (now.fence.state.stopping) return;
      }
      stopLoop(now, { kind: "shutdown" });
      now.abort.abort(new RunnerClosing());
    })();
    return now.handingBack;
  };

  /** Held claims renew in batches (store.renewMany). Fenced loses a claim. Busy leaves its lease alone so the
   *  next tick can try it. A store failure is tried at the next renew too. Each run's deadline stops its loop
   *  if none lands. An ending claim is renewed too, until the write that ends its run lands (ClaimState.landed): its end waits
   *  for the run's census (up to censusMs, longer than a lease), and a claim that ran out meanwhile would have that write
   *  refused (Fenced), the run left unfinished and claimed again. Its renew's answer is not read: an ending claim is never
   *  lost (loseClaim) and has no deadline. So are the claims that only end a run (endRetried), until theirs lands. Once an
   *  end lands its claim is spent: no renew races the release that follows. */
  const renewAll = async () => {
    if (shutdown.killed) return;
    beat();
    keepClaims();
    // A claim a late deadline is renewing (revive) waits for that renew's answer.
    const due = [...runs.values()].filter((held) => renewalDue(held.fence.state));
    const ends = [...endOnly].filter((only) => !only.renewing && !only.landed);
    if (due.length === 0 && ends.length === 0) return;
    for (const held of due) advance(held.fence, { type: "renewing", active: true });
    for (const only of ends) only.renewing = true;
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    for (const only of ends) only.answered = answered;
    const sentAt = clock.now();
    try {
      const results = await store.renewMany([...due, ...ends].map((one) => one.claim), { leaseMs });
      results.slice(0, due.length).forEach((result, i) => {
        const held = due[i]!;
        // A late deadline fired while this renew was out (its lease ran out first): its own renew decides (revive).
        if (held.fence.state.lost || held.fence.state.ending || held.fence.state.reviving || shutdown.killed) return;
        switch (result.kind) {
          case "renewed":
            advance(held.fence, { type: "renewed", claim: result });
            armDeadline(held, deadlineOf(held.claim, sentAt));
            break;
          case "fenced": {
            // The store can renew after the final commit lands but before it replies to that commit.
            // Let the commit confirm its own end first. The claim's existing expiry still applies.
            const finalCommit = held.fence.state.finalCommit;
            if (finalCommit) {
              advance(held.fence, { type: "defer-fence" });
              const lose = () => loseClaim(held, "fenced");
              void finalCommit.then(lose, lose);
            } else loseClaim(held, "fenced");
            break;
          }
          case "busy": break;
          default: throw new TypeError(`Unknown lease renewal result ${result satisfies never}`);
        }
      });
      // An end-only claim is never lost here (see above); its answer is kept for a batch claim its loop takes up later.
      results.slice(due.length).forEach((result, i) => {
        const only = ends[i]!;
        switch (result.kind) {
          case "renewed":
            only.claim = result;
            only.renewedAt = sentAt;
            break;
          case "fenced": only.fenced = true; break;
          case "busy": break;
          default: throw new TypeError(`Unknown lease renewal result ${result satisfies never}`);
        }
      });
    } catch (error) {
      for (const one of [...due, ...ends]) emit({ type: "error", runId: one.claim.runId, step: "renew", message: message(error) });
    } finally {
      for (const held of due) advance(held.fence, { type: "renewing", active: false });
      for (const only of ends) only.renewing = false;
      answer();
    }
  };
  const renewTimer = setInterval(() => void renewAll(), renewEveryMs);
  const usageClock = { now, ...REAL_TIMER };
  const stopSampling = new AbortController();
  const releasedTimer = options.releasedTimeTimer ?? REAL_TIMER;
  const stopTimeWatch = watchReleasedTime(store, { now, ...releasedTimer }, options.usageEnv,
    error => emit({ type: "error", step: "released usage time", message: message(error) }));

  /** LoopDeps.stopFirst: the run's untaken stop or cancel, handed to its loop. Its own read, never a wait for the delivery
   *  under way: that one hands the rows on in order, and a message before the stop may wait for the session this read
   *  comes before. */
  const stopFirst = async (held: Held): Promise<boolean> => {
    // The delivery beside it may hand the same row on meanwhile.
    const told = () => held.fence.state.stopping || held.fence.state.ending || held.fence.state.lost || shutdown.killed;
    for (let tries = 1; !told(); tries += 1) {
      let bound: NodeJS.Timeout | undefined;
      try {
        const late = new Promise<never>((_, reject) => (bound = setTimeout(() => reject(new Error(`the read of the run's stop took longer than ${STOP_FIRST_MS} ms`)), STOP_FIRST_MS)));
        const rows = await Promise.race([store.commands(held.claim.runId, 0), late]);
        const end = endingRow(rows.filter((row) => row.takenAt === null));
        if (!end) return told();
        if (!told()) stopLoop(held, stopOf(end));
        return true;
      } catch (error) {
        emit({ type: "error", runId: held.claim.runId, step: "commands", message: message(error) });
        if (tries >= STOP_FIRST_TRIES) throw error;
      } finally {
        clearTimeout(bound);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, STOP_FIRST_WAIT_MS * tries));
    }
    return true;
  };

  /** Hands `row` to the run's loop, a computer call whose params the server sealed opened first (openedCall): the seal key
   *  stays with the runner, never the loop. */
  const handed = async (held: Held, row: Command): Promise<Awaited<ReturnType<Held["loop"]["command"]>>> => {
    const opened = openedCall(held.claim.runId, row, options.sealKey);
    if ("refused" in opened && !("id" in opened)) return { refused: opened.refused };
    if (ANSWERS_A_PAUSE.has(row.kind)) held.answers.add(row.id);
    const command = opened as Command;
    if (options.livePlaces?.() !== false || !store.settings) return held.loop.command(command);
    return held.loop.command(await (await import("../live-place.js")).asOnePlace({ settings: store.settings }, held.claim.runId, command));
  };

  /** Hands on a row that goes past one its loop can't take or has not answered (PASSES_A_BLOCKED_ROW), once (held.passed),
   *  the cursor still before that one. */
  const handPast = async (held: Held, row: Command): Promise<void> => {
    held.passed.add(row.id);
    try {
      const passed = await handed(held, row);
      if ("refused" in passed && !held.fence.state.sealed && !shutdown.killed) {
        await store.take(held.claim, row.id, "refused", passed.refused);
        emit({ type: "refused", runId: held.claim.runId, commandId: row.id, reason: passed.refused });
      }
    } catch (error) {
      // Handed on only once its answer is kept: a refusal whose write fails is asked of the loop again at the next delivery,
      // so its caller hears it once the store answers, never a silence.
      held.passed.delete(row.id);
      throw error;
    }
  };

  /** A delivery that threw: the claim is gone, or it is said and the next poll delivers again. */
  const notHanded = (held: Held, error: unknown): void => {
    if (held.fence.state.sealed || shutdown.killed) return;
    if (isFenced(error)) loseClaim(held, "fenced");
    else emit({ type: "error", runId: held.claim.runId, step: "commands", message: message(error) });
  };

  /** The run's stop or cancel among `rows`, handed to its loop while the delivery under way stands on an earlier row: a
   *  row the loop does not answer (a message whose turn never comes) never keeps a run from being ended. In its order as
   *  long as that row has only just been handed on. After a stop that kept the run's computer, what its owner sends for it
   *  goes on too, as past a row the loop can't take. */
  const stopBeside = (held: Held, rows: readonly Command[]): void => {
    const { handing } = held;
    if (handing === undefined || performance.now() - handing.at < STANDING_ROW_MS) return;
    if (held.fence.state.stopping || held.fence.state.ending || held.fence.state.lost || shutdown.killed) return;
    const waiting = rows.filter((row) => row.takenAt === null && row.id > held.cursor && row.id !== handing.id && !held.passed.has(row.id));
    const end = endingRow(waiting);
    // The delivery under way reads each of these too, once its own row is answered: that one the loop has already.
    if (end) {
      held.passed.add(end.id);
      stopLoop(held, stopOf(end));
    }
    if (held.fence.state.stopping || held.fence.state.stoppedFor !== "command") return;
    for (const row of waiting) {
      if (PASSES_A_BLOCKED_ROW.has(row.kind)) handPast(held, row).catch((error: unknown) => notHanded(held, error));
    }
  };

  /** A team's message (`mid_turn`, trigger-targets.ts) to a run its person stopped is never handed to its loop. */
  const shutTeamRow = async (row: Command): Promise<boolean> =>
    row.kind === "steer" && (row.body as { mid_turn?: unknown } | null)?.mid_turn === true && store.readJournal !== undefined && (await shutToTeam(store as Store, row.runId, row.createdAt));
  /** Who hears of a person's stop of worker run `runId` (team-workers.ts). News: a failure ends no claim. */
  const tellStopped = (runId: string): Promise<void> =>
    tellPersonStopped(store as unknown as Store, runId, Date.now()).catch((error: Error) => emit({ type: "error", runId, step: "team news", message: error.message }));

  /** Hands the run's new command rows to its loop: stop as stop(), the other kinds as command(); refusals are taken. The
   *  run's end waits for it (finish), so a refusal of a command the loop had when it ended is written before the release;
   *  once the end has sealed the claim, an answer still to come is dropped: nothing written, nothing said. `given`: the
   *  rows the runner's one read of every run found for it (deliverAll), else it reads its own. */
  const deliver = (held: Held, given?: readonly Command[]): Promise<void> => {
    if (!held.opened || held.delivering || held.fence.state.stopping || held.fence.state.ending || held.fence.state.lost || shutdown.killed) return Promise.resolve();
    held.delivering = true;
    // Declared before it is assigned: its own finally reads it.
    let delivery: Promise<void> | undefined;
    delivery = (async () => {
      try {
        const rows = given ?? (await store.commands(held.claim.runId, held.cursor));
        // A row whose delivery threw (its loop could not take it yet: a message whose model key cannot be read, adapter-
        // loop.ts command) blocks the rows after it, which wait in order behind it, but a stop or a cancel: those still
        // reach the loop, so a run is never kept turning and spending behind a row it cannot take. The cursor stays before
        // the blocked row, which the next poll delivers again; the error is said once the rows are read.
        let blocked: { error: unknown } | undefined;
        for (const row of rows) {
          if (held.fence.state.stopping || held.fence.state.ending || held.fence.state.lost || shutdown.killed) break;
          // A row another delivery handed on since the runner's read is not handed on again.
          if (row.id <= held.cursor) continue;
          // The cursor moves past a row only once its delivery went through (handed to the loop, and any refusal written):
          // a delivery that throws leaves the row for the next poll, never skipped for the rest of the claim.
          if (row.takenAt !== null) {
            if (!blocked) held.cursor = Math.max(held.cursor, row.id);
            continue;
          }
          // A row handed on past a blocked row earlier (PASSES_A_BLOCKED_ROW) is never handed on again.
          if (held.passed.has(row.id)) {
            if (!blocked) held.cursor = Math.max(held.cursor, row.id);
            continue;
          }
          if (row.kind === "stop" || row.kind === "cancel") {
            if (!blocked) held.cursor = Math.max(held.cursor, row.id);
            stopLoop(held, stopOf(row));
            // A stop that keeps the run's computer leaves the rows after it to be handed on (the loop head ends the rest).
            continue;
          }
          // Past a blocked row, the commands that act on the run's computer for its owner go on too (a release, a start,
          // a call, a take-over and a hand-back): a stop that kept the computer must still be able to let it go. Each is
          // handed on once (held.passed), the cursor still before the blocked row; the message itself is never handed on.
          if (blocked) {
            if (!PASSES_A_BLOCKED_ROW.has(row.kind) || held.passed.has(row.id)) continue;
            held.handing = { id: row.id, at: performance.now() };
            try {
              await handPast(held, row);
            } catch (error) {
              if (isFenced(error) || held.fence.state.sealed || shutdown.killed) throw error;
            } finally {
              held.handing = undefined;
            }
            continue;
          }
          let outcome: Awaited<ReturnType<typeof held.loop.command>>;
          try {
            held.handing = { id: row.id, at: performance.now() };
            outcome = !COMMAND_KINDS.has(row.kind) ? { refused: `no command is of kind ${JSON.stringify(row.kind)}` }
              : (await shutTeamRow(row)) ? { refused: PERSON_STOPPED }
              : await handed(held, row);
          } catch (error) {
            if (isFenced(error) || held.fence.state.sealed || shutdown.killed) throw error;
            blocked = { error };
            continue;
          } finally {
            held.handing = undefined;
          }
          if (held.fence.state.sealed || shutdown.killed) return;
          // `taken`: the loop's commit took it. `later`: left untaken for the run's next claim. Only a refusal is written here.
          if ("refused" in outcome) {
            await store.take(held.claim, row.id, "refused", outcome.refused);
            emit({ type: "refused", runId: held.claim.runId, commandId: row.id, reason: outcome.refused });
            if (outcome.refused === PERSON_STOPPED) await tellStopped(held.claim.runId);
          }
          held.cursor = Math.max(held.cursor, row.id);
        }
        if (blocked) throw blocked.error;
      } catch (error) {
        notHanded(held, error);
      } finally {
        held.delivering = false;
        if (held.inFlight === delivery) held.inFlight = undefined;
        // A row written while this delivery ran: read again now (deliver itself checks the run still takes rows).
        if (held.deliverAgain) {
          held.deliverAgain = false;
          if (shutdown.delivering) void deliver(held);
        }
      }
    })();
    held.inFlight = delivery;
    return delivery;
  };
  /** One read of every held run's new command rows a tick (store.commandsOf), never one per run, each run's then handed
   *  to its loop; the next tick is set once this read is done. */
  const deliverAll = () => {
    if (!shutdown.delivering) return;
    void (async () => {
      const due = [...runs.values()].filter((held) => held.opened && !((held.delivering && held.handing === undefined) || held.fence.state.stopping || held.fence.state.ending || held.fence.state.lost));
      if (due.length === 0) return;
      try {
        const rows = await store.commandsOf(due.map((held) => ({ runId: held.claim.runId, after: held.cursor })));
        for (const held of due) {
          const own = rows.get(held.claim.runId) ?? [];
          if (held.delivering) stopBeside(held, own);
          else void deliver(held, own);
        }
      } catch (error) {
        for (const held of due) emit({ type: "error", runId: held.claim.runId, step: "commands", message: message(error) });
      }
    })().finally(() => {
      if (shutdown.delivering) commandTimer = setTimeout(deliverAll, commandPollMs);
    });
  };

  /** After start() settles: a final run's leftover rows refused, then one flush, then the release. A lost claim writes
   *  nothing; a killed runner does nothing. */
  /**
   * Ends the run under `claim` in its journal, for a loop that could not write its own end: an agentrun.end entry on the
   * run's root conversation (one made for it when the run has none yet), with the run row's patch and the commands in
   * `take` keyed to that entry, so they land in its one commit or not at all. When the journal cannot take that commit,
   * the run row alone (runs.update, the same take in its one transaction), unless the end is a stop that may withdraw a
   * call (one waits, or the journal could not be read to say none does): that end is never written without its withdrawal,
   * so it throws EndNotWithdrawn and the run is left as it stands, not final, its stop untaken (endRefused retries it). A
   * lost claim (Fenced) writes neither. A person's stop written on the row alone keeps no outcome 'stopped': with no end
   * in its journal, a reopen would find no turn to follow (its next claim would read the run as never started), so it
   * reads as a stop that is over (cancelled), as it read before a stop and a cancel were told apart.
   */
  const endRun = async (claim: Claim, given: { state: "stopped" | "failed"; summary: string; outcome?: "stopped" | "cancelled"; byPerson?: true; cause?: FailureCause; runnerLost?: true; lostInput?: string; byItself?: true; brokeOff?: true }, take: readonly number[], withdrawnAs: "withdrawn" | "canceled" = "withdrawn", landed: () => void = () => {}, cost?: EndCost, later?: { turn: LostTurn; stop?: number }) => {
    // Why the run ended, as its end and its row say it: cut of every secret the runner holds (an error's text may echo one).
    // A failed end always keeps a class: the one given, else internal, the class its run_ended line says for it
    // (announceEnd), so its served error names one (details.reason) as that line does.
    const data = { ...given, summary: headCut(redact, given.summary, SHOWN_HEAD_CHARS), ...(given.state === "failed" ? { cause: isFailureCause(given.cause) ? given.cause : ("internal" as const) } : {}) };
    // Unknown means it may withdraw: false only once the journal was read and no call of it waits.
    let mayWithdraw = data.state === "stopped";
    // A run whose journal holds no conversation never sent a request: its end carries a cost of $0, as a loop's end does.
    let neverSent = false;
    // Where in the run's files what its caller handed it sits, written in its place as this end erases it.
    const counted = await censusFor(claim);
    try {
      const journal = store.journal(claim);
      const [root] = (await journal.scanConversations({}, 1, undefined, BACKGROUND_CONTEXT)).items;
      if (!root) mayWithdraw = false;
      neverSent = !root;
      const writes: StorageWrite[] = [];
      const conversationId = root?.id ?? ROOT_CONVERSATION_ID;
      if (root === undefined) writes.push({ type: "conversation", value: { id: conversationId } });
      // A stopped end withdraws every call still waiting for its answer (an ask with no answer), in this commit: the
      // approval card of a run whose loop could not start reads answered, never waiting for good.
      let unanswered: EndData["unanswered"];
      let atWork = false;
      if (data.state === "stopped" && root) {
        const entries = await journalEntries(journal, BACKGROUND_CONTEXT);
        unanswered = await unansweredMessages(journal, conversationId, entries, BACKGROUND_CONTEXT);
        atWork = stoppedByPerson(data) && !(await restsAtPause(journal, BACKGROUND_CONTEXT));
        const withdrawn = withdrawnAnswers(entries, new Date(now()).toISOString(), withdrawnAs);
        mayWithdraw = withdrawn.length > 0;
        for (const answer of withdrawn) {
          const answerId = (await journal.mintId()) as unknown as EntryId;
          writes.push({ type: "entry", value: { id: answerId, conversationId, kind: KINDS.answer, data: answer as unknown as JsonValue } } as StorageWrite);
        }
      }
      if (later?.turn.open) {
        const id = (await journal.mintId()) as unknown as EntryId;
        writes.push({ type: "entry", value: { id, conversationId, kind: KINDS.turnEnd, data: { status: "interrupted", stop: null, ...(data.byPerson ? { byPerson: true } : {}) } } });
      }
      if (data.runnerLost) {
        const id = (await journal.mintId()) as unknown as EntryId;
        writes.push({ type: "entry", value: { id, conversationId, kind: HOST_PHASE, data: {
          tells: "turn_lost", summary: data.summary, at: now(), messageId: later?.turn.id ?? null,
        } } });
      }
      const id = (await journal.mintId()) as unknown as EntryId;
      writes.push({ type: "entry", value: { id, conversationId, kind: KINDS.end, data: { ...data, ...(later || data.runnerLost ? cost : {}), ...(unanswered?.length ? { unanswered } : {}), ...(atWork ? { atWork: true } : {}) } as unknown as JsonValue } } as StorageWrite);
      const effect = Number(id);
      journal.stage({
        ...(later ? { lostTurn: { stop: later.stop, unread: data.runnerLost ? later.turn.unread : [] } } : {}),
        run: { state: data.state, summary: data.summary, ...(data.outcome ? { outcome: data.outcome } : {}), ...(cost ?? (neverSent ? { costUsd: 0 } : {})), ...counted },
        effect, take: take.map(command => ({ command, effect })),
      });
      const result = await journal.commit([writes], () => {}, BACKGROUND_CONTEXT);
      if (result.stored !== 1) throw (result.kind === "refused" ? result.refused : undefined) ?? new Error("the run's end was not stored");
      landed();
    } catch (error) {
      if (later || isFenced(error)) throw error;
      if (mayWithdraw) throw new EndNotWithdrawn(claim.runId, error);
      await store.runs.update(claim, { state: data.state, summary: data.summary, ...(data.outcome === "cancelled" ? { outcome: data.outcome } : {}), ...cost, ...counted }, take.length ? { take } : undefined);
      landed();
    }
    // An ended run's Screen has no ended-while-waiting state to keep (browser-wait-ended.ts): its row goes with the end.
    if (store.settings) await clearWaitEnded(store.settings, claim.runId, claim.epoch).catch(() => undefined);
    // Nor a take of its browser (browser-hold.ts).
    if (store.settings) await clearBrowserHeld(store.settings, claim.runId, claim.epoch).catch(() => undefined);
  };

  /** Ends the run under `claim` stopped on its untaken `stop` (or cancel) row (endRun). False when that end may withdraw a
   *  call and the journal would not take it or could not be read: the refusal is then the run's (endRefused). */
  const endStopped = async (claim: Claim, stop: Command, landed: () => void, cost: EndCost): Promise<boolean> => {
    try {
      const { cancel, notByPerson } = stopOf(stop) as Extract<StopReason, { kind: "command" }>;
      await endRun(claim, { ...stopEnd(cancel), ...(cancel || notByPerson ? {} : { byPerson: true }) }, [stop.id], stop.kind === "cancel" ? "canceled" : "withdrawn", landed, cost);
      return true;
    } catch (error) {
      if (!(error instanceof EndNotWithdrawn)) throw error;
      await endRefused(claim, stop, error, landed, cost);
      return false;
    }
  };

  /** By claim (`runId:epoch`), the rows already refused when it was taken. The write that refused each one was to report
   *  it, so this claim's end does not. */
  const refusedBefore = new Map<string, ReadonlySet<number>>();
  const keepRefused = (claim: Claim, rows: readonly Command[]) =>
    refusedBefore.set(`${claim.runId}:${claim.epoch}`, new Set(rows.filter((row) => row.refused !== null).map((row) => row.id)));
  const wasRefused = (claim: Claim, commandId: number) => refusedBefore.get(`${claim.runId}:${claim.epoch}`)?.has(commandId) === true;

  /** A stopped run's end, written (its stop row taken) or written row-only at the give-up: every other untaken row was
   *  refused in that same write, which released the run (the store's rule for a write that makes a run final), said here
   *  from what the end refused. Nothing is taken after it (its claim is spent). */
  const releaseStopped = async (claim: Claim, stop: Command) => {
    for (const row of await store.commands(claim.runId, 0)) {
      if (row.id !== stop.id && row.refused !== null && !wasRefused(claim, row.id) && refusedByEnd(row.refused, "stopped")) emit({ type: "refused", runId: claim.runId, commandId: row.id, reason: row.refused });
    }
    await store.flush();
    await release(claim, {});
    emit({ type: "released", runId: claim.runId, epoch: claim.epoch, end: "stopped" });
    await announceEnd(claim);
  };

  /** Ends the run stopped on its row alone, its stop row taken: no outcome 'stopped' (endRun), since a run whose journal
   *  never took its end is never reopened. */
  const endOnRow = async (claim: Claim, stop: Command, landed: () => void, cost: EndCost) => {
    const end = stopEnd(stop.kind === "cancel");
    await store.runs.update(claim, { state: end.state, summary: headCut(redact, end.summary, SHOWN_HEAD_CHARS), ...(end.outcome === "cancelled" ? { outcome: end.outcome } : {}), ...cost, ...(await censusFor(claim)) }, { take: [stop.id] });
    landed();
    await releaseStopped(claim, stop);
  };

  /**
   * A stopped end that may withdraw a call, refused (EndNotWithdrawn): counted on its stop row's tries, said by the run's
   * name, and the claim released with the run still running (not final) and a backoff that doubles from
   * endRetryBackoffMs up to endRetryCapMs; the next claim only ends it (claimMore: endRetried), never runs a turn. Once the
   * backoff has sat at its cap for endRetryAtCap tries, the run ends stopped on its row alone, said as an error by name:
   * a journal that never takes the end never keeps a stopped run alive. With the defaults (5 s doubling to a 5 min cap,
   * 11 tries at the cap): 6 growing waits (5 s to 160 s, 315 s in all), then 11 of 5 min, so about an hour (3,615 s) of
   * retries, and the 18th refusal gives up.
   */
  const endRefused = async (claim: Claim, stop: Command, refused: EndNotWithdrawn, landed: () => void, cost: EndCost) => {
    const tries = await store.retry(claim, stop.id);
    const why = message(refused.cause);
    if (tries >= endRetryCapFrom + endRetryAtCap) {
      emit({ type: "error", runId: claim.runId, step: "end", message: `run ${claim.runId} ended without withdrawing: journal unreadable or refusing (after ${tries} tries; the last: ${why})` });
      await endOnRow(claim, stop, landed, cost);
      return;
    }
    const wait = Math.min(endRetryBackoffMs * 2 ** (tries - 1), endRetryCapMs);
    emit({ type: "error", runId: claim.runId, step: "end", message: `run ${claim.runId}: its end with a withdrawal was refused (try ${tries}); retrying in ${wait} ms: ${why}` });
    await store.flush();
    // Running, said: a stop that reached the loop while it parked (its ask landed with the run parked, under this claim)
    // leaves the row parked, and a release with no state keeps it so; the store's parked rule admits an untaken stop
    // whatever its backoff (a person's stop never waits on a failed resume's), so the run would be claimed again at once.
    // No cut: the next claim only retries the end (endRetried), never the turn, so it redoes no request or paid call, and
    // the work before the stop stays billable (run-usage.ts attemptTags reads a redo only after a cut).
    await release(claim, { state: "running", backoffUntil: now() + wait });
    emit({ type: "released", runId: claim.runId, epoch: claim.epoch, end: "interrupted" });
    emit({ type: "handed-back", runId: claim.runId, epoch: claim.epoch, cause: "end_retry" });
  };

  /** Whether the run under `claim` never started: its journal has no conversation yet, so no input of it went out. A
   *  journal that cannot be read says no (the claim's loop applies the stop as it would). */
  const noInputYet = async (claim: Claim): Promise<boolean> => (await store.journal(claim).scanConversations({}, 1, undefined, BACKGROUND_CONTEXT)).items.length === 0;
  const neverStarted = async (claim: Claim): Promise<boolean> => {
    try {
      return await noInputYet(claim);
    } catch {
      return false;
    }
  };

  /** Whether the run under `claim` has a computer its park kept pinned to a runner other than this one, this process
   *  (computer-kept.ts: the row names a runner and incarnation, keptBy). A row that cannot be read says yes: a loop
   *  started on a guess would read the row again in its claim's computer, take it and try the machine from here,
   *  dropping the row that runner's timer ends it by. Ending the stop with no loop touches no computer, and the row's
   *  runner (or any janitor, once that runner is gone) still ends it. */
  const keptElsewhere = async (claim: Claim): Promise<boolean> => {
    if (!store.settings) return false;
    try {
      const kept = await readKept(store.settings, claim.runId);
      return kept?.runner !== undefined && !keptBy(kept, incarnation ? { runner: name, incarnation } : undefined);
    } catch {
      return true;
    }
  };

  /** Whether the run parked at its cap on the computer its row keeps. A read that fails says no: the loop takes the stop,
   *  as before. */
  const keptAtCap = async (claim: Claim): Promise<boolean> => {
    const { settings } = store;
    if (!settings) return false;
    try {
      const kept = await readKept(settings, claim.runId);
      return kept !== undefined && !kept.ending && !kept.ended && (await parkedAtCap(settings, claim.runId, kept));
    } catch {
      return false;
    }
  };

  // Omitting the cost from a run patch would keep the previous end's price on a reopened run.
  // An explicit null clears both that price and any upper bound for all readers of the row.
  const costUnread: EndCost = { costUsd: null, costUpperBound: false };

  // A late report can improve the end's cost. Losing access to it must not
  // change how the loop ends or prevent the usual journal cost read.
  const drainModelReports = async (claim: Claim, gone?: AbortSignal) => {
    const reports = store.modelReports;
    if (!reports || shutdown.killed || gone?.aborted) return;
    const context = gone ? withAbortSignal(gone, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
    try {
      await bookCutRequests(() => store.journal(claim), context, () => store.flush(claim),
        { reports, claim, reportsOnly: true });
    } catch {
      if (!shutdown.killed && !gone?.aborted)
        emit({ type: "error", runId: claim.runId, step: "model reports", message: "model_report_drain_failed" });
    }
  };

  /** What the run under `claim` booked in its journal, as an end stores its cost (metrics.ts endCostOf, the rule every end
   *  stores by, over its booking as learning-end.ts reads it): a figure, or a bound when a cut request's hold is counted
   *  in it. A request an earlier claim left out is booked first, cut at its hold, as a loop's booking books it before it
   *  sends anything (book-cut.ts). An unreadable journal gives costUnread. */
  const bookedOf = async (claim: Claim, cutModels = true, requireRead = false): Promise<EndCost> => {
    try {
      if (cutModels) await bookCutRequests(store.journal(claim), BACKGROUND_CONTEXT, () => store.flush(),
        { reports: store.modelReports, claim });
      else await drainModelReports(claim);
      await bookOwedComputers(store.journal(claim), BACKGROUND_CONTEXT, () => store.flush(), { intervals: store.computerIntervals, runId: claim.runId });
      const read = () => journalEntries(store.journal(claim), BACKGROUND_CONTEXT);
      // Retry only the queued claim's read, once inside the same deadline. Never repeat a cut.
      const entries = inLogOrder(await read().catch(error => {
        if (cutModels || claim.from !== "queued" || isFenced(error)) throw error;
        return read();
      }));
      // An external job runs outside this journal. Its completion and booking land together
      // (sdk-loop.ts). Until then, an empty booking says nothing about the application's spend.
      for (const source of ["agentrun.sdk", "agentrun.cli"]) {
        if (entries.some(e => e.kind === `${source}.started`) && !entries.some(e => e.kind === `${source}.completion`)) return costUnread;
      }
      // A failed inbox read can prevent even the start marker from landing before the retries run out.
      if (!cutModels && !entries.length && claim.selfCloses) {
        const launch = readLaunchBody((await store.runs.launch?.(claim.runId))?.body);
        if (!launch || launch.sdk || launch.cli_learning) return costUnread;
      }
      return endCostOf(runCostOf(entries, { unbooked: isCliRecord(entries) && cliModelWorked(entries) }));
    } catch (error) {
      if (requireRead) throw error;
      return costUnread;
    }
  };

  // The runner can commit a lower tool price before its journal amendment lands.
  // Replay those reports under either usage mode. Only a live stop retry also
  // settles pending receipts that have no report.
  const applyToolReports = async (claim: Claim, path: "failure" | "retry") => {
    const context = path === "failure" ? withAbortSignal(AbortSignal.timeout(END_PATCH_MS), BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
    const journal = store.journal(claim);
    const tools = await newestRootEntryOf(journal, [KINDS.sessionKey], context,
      entry => (entry.data as { key?: unknown } | undefined)?.key === TOOL_SESSION);
    if (!tools) return;
    const launch = path === "retry" ? await store.runs.launch?.(claim.runId).catch(error => {
      if (!(error instanceof StoreLaunchMissing)) throw error;
      return undefined;
    }) : undefined;
    const pending = drainReportsFor(readLaunchBody(launch?.body)?.features);
    const reports = await readToolReports(store.settings, claim.runId, path === "retry" && !pending ? releaseMarginMs : undefined);
    if (pending || reports.length) await bookToolReceipts(journal, context, () => store.flush(), reports, { pending });
  };

  // A stop retry already applied the reports before its optional model cut.
  // A failed loop must apply them inside the same deadline as the cost read.
  const readEndCost = async (claim: Claim, path: "failure" | "retry"): Promise<EndCost> => {
    const read = async () => {
      if (path === "failure") await applyToolReports(claim, path);
      return bookedOf(claim, false);
    };
    return (await within(read(), END_PATCH_MS)).made ?? costUnread;
  };

  const sampleClaim = (claim: Claim, liveUsage: boolean) => {
    if (!liveUsage || !store.usageSnapshots) return;
    const failed = (error: unknown) => emit({ type: "error", runId: claim.runId, step: "usage time", message: message(error) });
    return startTimeSampler(store, claim, usageClock, options.usageEnv, failed, stopSampling.signal).catch(failed);
  };

  /** A claim of a run whose stopped end was refused (its untaken stop row has tries): it only ends the run, with no loop,
   *  so no turn, model request or tool runs on a run that is stopping. `booked`: a learning child past its deadline, which
   *  an earlier claim's loop may have spent on before its runner went (its spend booked in its journal): its end stores
   *  that booking as its cost (bookedOf) when the journal can be read. */
  const endRetried = async (claim: Claim, stop: Command, booked: boolean, liveUsage: boolean) => {
    // Renewed with the held claims (renewAll) until its end lands: its end waits for the run's census too.
    const only: EndOnly = { claim, landed: false, renewing: false };
    endOnly.add(only);
    // Even a queued cancellation can inherit resources from an earlier turn.
    const sampling = sampleClaim(claim, liveUsage);
    try {
      if (sampling) await within(sampling, 1000);
      // A run stopped before any loop started still has its one start line, ahead of its end.
      await announceStart(claim);
      const landed = () => (only.landed = true);
      let cost: EndCost;
      try {
        await applyToolReports(claim, "retry");
        // Only overdue learning runs also cut model requests. An ordinary
        // stop reads the resulting cost without cutting the other sessions.
        cost = booked ? await bookedOf(claim) : await readEndCost(claim, "retry");
      } catch (error) {
        if (isFenced(error)) throw error;
        // An unreadable receipt is a refused end. Count it on the same
        // stop row so a bad journal cannot defeat the bounded fallback.
        await endRefused(claim, stop, new EndNotWithdrawn(claim.runId, error), landed, costUnread);
        return;
      }
      if (await endStopped(claim, stop, landed, cost)) await releaseStopped(claim, stop);
    } catch (error) {
      emit({ type: "error", runId: claim.runId, step: isFenced(error) ? "end (fenced)" : "end", message: message(error) });
    } finally {
      endOnly.delete(only);
      if (sampling) await within(sampling.then(sampler => sampler?.finish()), 1000);
    }
  };

  /** How many runners in a row the turn of each lost claim in a batch lost (lostInARow), read for the whole batch in one
   *  store call (runAttempts.forRuns) while the batch is renewed (claimMore's `waiting`): a read per claim, in turn, would
   *  hold the batch's later claims past their lease. A failed read is tried again (LOST_READS in all); a claim still
   *  unread after that is "unread", and is never started: its turn may be one that takes runners down. */
  const lostRunnersOf = async (claims: readonly Claim[]): Promise<Map<string, number | "unread">> => {
    const out = new Map<string, number | "unread">();
    const attempts = store.runAttempts;
    const lost = claims.filter((claim) => claim.lost && !liveHold(runs.get(claim.runId)));
    if (maxLostRunners <= 0 || !attempts?.forRuns || lost.length === 0) return out;
    for (let read = 1; ; read++) {
      try {
        const rows = await attempts.forRuns(lost.map((claim) => claim.runId));
        for (const claim of lost) out.set(claim.runId, lostInARow(rows.get(claim.runId) ?? [], claim));
        return out;
      } catch (error) {
        if (read >= LOST_READS || shutdown.closed) {
          for (const claim of lost) {
            emit({ type: "error", runId: claim.runId, step: "lost runners", message: message(error) });
            out.set(claim.runId, "unread");
          }
          return out;
        }
        emit({ type: "error", step: "lost runners", message: message(error) });
        await new Promise<void>((resolve) => setTimeout(resolve, LOST_READ_BACKOFF_MS * 2 ** (read - 1)));
      }
    }
  };

  /** Only the end runs under this claim. A lapse keeps the turn's loss count for the retry. */
  const endLost = (claim: Claim, lost: number, stopWaits: boolean) => {
    emit({ type: "lost-too-often", runId: claim.runId, epoch: claim.epoch, lost });
    const key = `${claim.runId}:${claim.epoch}`;
    endingClaims.add(key);
    const ending = lostEnded(claim, lost, stopWaits);
    endings.add(ending);
    void ending.finally(() => {
      endings.delete(ending);
      endingClaims.delete(key);
    });
  };

  /** Write the later end, or return the reason to retry a wake that never answered its budget pause. */
  const endLater = async (claim: Claim, commands: readonly Command[], lost: number, landed: () => void) => {
    const turn = await lostTurn(store.journal(claim), commands, lost);
    let stop = endingRow(commands.filter(row => row.takenAt === null));
    if (turn.budget && !stop && !turn.stopped) return turn.end.summary;
    await applyToolReports(claim, "retry");
    const cost = await bookedOf(claim, true, true);
    for (;;) {
      const reason = stop && stopOf(stop);
      const end = reason?.kind === "command"
        ? { ...stopEnd(reason.cancel), ...(reason.cancel || reason.notByPerson ? {} : { byPerson: true as const }) }
        : turn.stopped ? { ...stopEnd(false), byPerson: true as const } : turn.end;
      try {
        await endRun(claim, end,
          stop ? [stop.id] : turn.take, stop?.kind === "cancel" ? "canceled" : "withdrawn", landed, cost, { turn, stop: stop?.id });
        return;
      } catch (error) {
        if (!(error instanceof EndCommandChanged)) throw error;
        const next = endingRow((await store.commands(claim.runId, 0)).filter(row => row.takenAt === null));
        if (!next || next.id === stop?.id) throw error;
        stop = next;
      }
    }
  };

  const lostEnded = async (claim: Claim, lost: number, stopWaits: boolean) => {
    const only: EndOnly = { claim, landed: false, renewing: false };
    endOnly.add(only);
    try {
      const landed = () => void (only.landed = true);
      if ((claim.turn ?? 1) === 1) {
        // Preserve the failed run's class and its row-only fallback.
        const cost = await bookedOf(claim);
        await endRun(claim, { state: "failed", summary: lostTooOftenWords(lost), cause: "platform", ...(stopWaits ? {} : { runnerLost: true as const }) }, [], "withdrawn", landed, cost);
      } else {
        const commands = await store.commands(claim.runId, 0);
        let pause: string | undefined;
        try {
          pause = await endLater(claim, commands, lost, landed);
        } catch (error) {
          if (only.landed || isFenced(error)) throw error;
          // A stop may have arrived during the read or commit. Its own retry limit takes precedence.
          const stop = endingRow((await store.commands(claim.runId, 0)).filter(row => row.takenAt === null));
          if (stop) {
            await endRefused(claim, stop, new EndNotWithdrawn(claim.runId, error), landed, costUnread);
            return;
          }
          // Let the first failure lapse. The next claim tries the journal again before falling back
          // to the row alone, with no claim that the work cost nothing.
          if (lost <= maxLostRunners) throw error;
          await store.runs.update(claim, { state: "failed", summary: lostTooOftenWords(lost), ...costUnread, ...(await censusFor(claim)) });
          landed();
        }
        if (pause !== undefined) {
          // Match wakesPark: a message waiting behind the pause must not spend the waking row's tries.
          const woke = commands.find(row => {
            const body = row.body as Record<string, unknown> | null;
            return row.takenAt === null && body?.wakes !== false && (body?.answers !== false || typeof body?.[TURN_FIGURE_FIELD] === "number");
          });
          await retryParked(claim, woke, pause);
          return;
        }
      }
      await store.flush();
      await announceEnd(claim, "platform");
    } catch (error) {
      emit({ type: "error", runId: claim.runId, step: isFenced(error) ? "lost runners (fenced)" : "lost runners", message: message(error) });
    } finally {
      endOnly.delete(only);
    }
  };

  /** A loop's end as the store fault its journal threw makes it (Held.faults, store/fault.ts), on both of pi's ways out of
   *  a Session a storage error failed: the loop threw (the turn's own end won: `loop-threw`, in pi's words), or it ended
   *  interrupted on its own (the Session's close won), which was handed back for ever before, fatal faults too. Neither a
   *  stop asked of the loop nor a lost claim is a store fault's end: those keep their own. A fault a retry can mend hands
   *  the run back, cut retry with the interrupted backoff, said on its attempt (run_attempts.fault), for the next claim to
   *  resume from its journal (an intent with no outcome is never run again), RUN_STORE_FAULT_RESUMES times a turn across
   *  every runner (Claim.storeFaults); the next ends the run failed in words that name the store and the count. A fault
   *  no retry mends ends the run at once, in the store's words. A parked run brought back whose loop threw on a fault a
   *  retry can mend is a failed resume's (resumeFailed: parked again, its waking row's tries bounding it, or running once the
   *  loop took what answers the pause). */
  const storeFaulted = (held: Held, end: LoopEnd, threw: boolean): { end: LoopEnd; threw: boolean } => {
    const { claim } = held;
    const seen = held.faults.seen;
    const loopThrew = threw && end.state === "failed" && end.error.code === "loop-threw";
    const closedItself = !threw && end.state === "interrupted" && end.died === undefined;
    if (!seen || shutdown.killed || held.fence.state.lost || held.fence.state.stopping || !(loopThrew || closedItself)) {
      if (end.state !== "interrupted") storeFaults.lived(claim.runId);
      return { end, threw };
    }
    const words = message(seen.error);
    if (seen.kind === "fatal") {
      emit({ type: "error", runId: claim.runId, step: "store fault", message: `the store failed the run's step with a fault no retry mends, so the run ends: ${words}` });
      return { end: { state: "failed", error: { code: STORE_FAULT, message: storeRefused(words), cause: "platform" } }, threw: true };
    }
    if (loopThrew && claim.from === "parked") return { end, threw };
    const count = turnCount(claim.storeFaults, storeFaults.died(claim.runId));
    if (count <= RUN_STORE_FAULT_RESUMES) {
      emit({ type: "error", runId: claim.runId, step: "store fault", message: `handed back to resume from its journal (resume ${count} of ${RUN_STORE_FAULT_RESUMES} this turn): ${words}` });
      held.faultedBack = true;
      return { end: { state: "interrupted" }, threw: false };
    }
    emit({ type: "error", runId: claim.runId, step: "store fault", message: `the turn's store fault ${count}, past its ${RUN_STORE_FAULT_RESUMES} resumes, so the run ends: ${words}` });
    return { end: { state: "failed", error: { code: STORE_FAULT, message: storeFailedForGood(words, count, RUN_STORE_FAULT_RESUMES), cause: "platform" } }, threw: true };
  };

  /** A loop's end, after storeFaulted, as a resumed claim whose computer could not be started makes it (LoopEnd
   *  `computerRefused`: the adapter loop wrote nothing of the turn): handed back cut retry, for a later claim to start it
   *  again, RUN_COMPUTER_REFUSED_RESUMES times a turn across every runner, each after COMPUTER_REFUSED_BACKOFF_MS doubling
   *  (30 s, 60 s, 120 s), so a provider's short outage or rate limit passes before the run ends. The turn's count is its
   *  hand-backs cut retry with neither a death nor a store fault (Claim.selfCloses), which a self-closed Session counts in
   *  too. The next ends the run failed in the computer's own words, computer_unavailable as a first claim's refused start
   *  ends it (run-failure.ts errorOfRow), and so does the first after a wait for a runner of another daemon that none took
   *  (Held.passedOnBefore). A stop asked of the loop, a lost claim or a killed runner keeps its own end. */
  const computerRefusedBack = (held: Held, end: LoopEnd, threw: boolean): { end: LoopEnd; threw: boolean } => {
    const { claim } = held;
    const words = end.state === "interrupted" ? end.computerRefused ?? held.computerRefused : undefined;
    if (threw || end.state !== "interrupted" || words === undefined) {
      if (end.state !== "interrupted") computerRefusals.lived(claim.runId);
      return { end, threw };
    }
    if (shutdown.killed || held.fence.state.lost || (held.fence.state.stopping && held.computerRefused === undefined)) return { end: { state: "interrupted" }, threw };
    // The computer of an earlier claim has not ended (workspace/older-computer.ts): a wait, never a refused start, so it is
    // cut drain and counts for nothing. Its own time ends it.
    if (held.olderPauseMs !== undefined) {
      emit({ type: "error", runId: claim.runId, step: "older computer", message: `handed back to wait ${Math.round(held.olderPauseMs / 1000)} s for the computer of an earlier claim to end` });
      held.computerBackoffMs = held.olderPauseMs;
      held.givenBack = true;
      return { end, threw };
    }
    const count = turnCount(claim.selfCloses, computerRefusals.died(claim.runId));
    if (count <= RUN_COMPUTER_REFUSED_RESUMES && !held.passedOnBefore) {
      // Spread by chance, so that runs refused in one second don't all ask again in one.
      const waitMs = Math.round(computerBackoffMs * 2 ** (count - 1) * (1 + Math.random() / 4));
      emit({ type: "error", runId: claim.runId, step: "computer refused", message: `handed back to start its computer again in ${Math.round(waitMs / 1000)} s (try ${count} of ${RUN_COMPUTER_REFUSED_RESUMES} this turn): ${words}` });
      held.computerBackoffMs = waitMs;
      return { end, threw };
    }
    const why = held.passedOnBefore ? "no runner with the server's daemon took the run" : `the turn's refused computer start ${count}, past its ${RUN_COMPUTER_REFUSED_RESUMES} tries again`;
    emit({ type: "error", runId: claim.runId, step: "computer refused", message: `${why}, so the run ends: ${words}` });
    return { end: { state: "failed", error: { code: COMPUTER_REFUSED, message: words, cause: "setup" } }, threw: true };
  };

  /** A loop's end, after storeFaulted, as a Session that closed itself makes it: interrupted on its own, with no stop asked
   *  of it, no death of its process (LoopEnd `died`, run-child-host.ts's budget), no store fault seen (storeFaulted's
   *  budget) and no give-back of this runner's own (Held.givenBack). Handed back cut retry with the interrupted backoff, as before,
   *  RUN_SELF_CLOSE_RESUMES times a turn across every runner (Claim.selfCloses: the turn's hand-backs cut retry with
   *  neither a death nor a store fault, counted in the statement that counts those); the next ends the run failed in
   *  words that say its harness session closed itself that many times. Before, such a run was handed back for ever. A
   *  stopped run whose open turn could not be cut (LoopEnd `uncut`) is counted the same way, its stop asked or not. */
  const selfClosed = (held: Held, end: LoopEnd, threw: boolean): { end: LoopEnd; threw: boolean } => {
    const { claim } = held;
    const uncut = end.state === "interrupted" && end.uncut === true;
    if (threw || end.state !== "interrupted" || end.died !== undefined || end.computerRefused !== undefined || held.faultedBack || held.givenBack || shutdown.killed || held.fence.state.lost || (held.fence.state.stopping && !uncut)) {
      if (end.state !== "interrupted") selfCloses.lived(claim.runId);
      return { end, threw };
    }
    const count = turnCount(claim.selfCloses, selfCloses.died(claim.runId));
    if (count <= RUN_SELF_CLOSE_RESUMES) {
      emit({ type: "error", runId: claim.runId, step: "self close", message: `handed back to resume from its journal (resume ${count} of ${RUN_SELF_CLOSE_RESUMES} this turn): ${uncut ? "the turn its stop ends could not be cut" : "its harness session closed itself"}` });
      return { end, threw };
    }
    if (uncut) {
      held.neverCut = true;
      emit({ type: "error", runId: claim.runId, step: "end", message: `run ${claim.runId} ended on its row alone: the turn its stop ends could not be cut in ${count} claims` });
      return { end, threw };
    }
    emit({ type: "error", runId: claim.runId, step: "self close", message: `the turn's self-closed session ${count}, past its ${RUN_SELF_CLOSE_RESUMES} resumes, so the run ends` });
    return { end: { state: "failed", error: { code: SESSION_CLOSED, message: closedForGood(count, RUN_SELF_CLOSE_RESUMES) } }, threw: true };
  };

  const finish = async (held: Held, end: LoopEnd, threw: boolean, loopClaim: Claim) => {
    // Whether the runner asked the loop to stop before it ended.
    const stoppedBefore = held.fence.state.stopping;
    advance(held.fence, { type: "begin-end" });
    clock.clearTimeout(held.deadline);
    clearTimeout(held.learningTimer);
    const { claim } = held;
    // The runner's own end of the run, once its write lands: the claim is renewed until then (renewAll), no further.
    const landed = () => {
      advance(held.fence, { type: "land" });
    };
    // A command still with the loop: its refusal is written before anything of the end, never after the release. A loop
    // that does not answer within endWaitMs has its answer dropped (the claim is sealed first).
    if (held.inFlight) {
      let waited: NodeJS.Timeout | undefined;
      await Promise.race([held.inFlight, new Promise<void>((resolve) => (waited = setTimeout(resolve, endWaitMs)))]);
      clearTimeout(waited);
    }
    advance(held.fence, { type: "seal" });
    // The loop's own final end, which gives the claim up: a refusal after it is expected.
    const endedItself = !threw && isFinalRunState(end.state);
    try {
      if (shutdown.killed) return;
      // A loop that came back with a final end wrote it: its end commit landed, and a write that makes the run final is its
      // release (the store's rule). A renew answered Fenced after that commit is expected, never a lost claim: the end goes
      // on as any end does, made durable (a flush) before the runner says released. Any other lost claim writes nothing.
      if (held.fence.state.lost && !endedItself) return;
      // A parked run brought back (a raise, an approval) whose loop threw before it could start stays parked: its waking
      // row keeps one more try, and the run is claimable again after a backoff; after the last try that row is refused
      // with why, and a person can raise again or stop it (#1944-5). A claim its spec refuses (ClaimRefused: a handed
      // sign-in that won't read back, an MCP pin refused) never comes here: the loop writes that end itself, final, the run
      // failed in the refusal's words.
      // A claim refused for good (CLAIM_REFUSED), or a run whose records no longer cross to its process (TOO_LARGE), is no
      // resume to try again: it fails the run below, parked or not, and the row that woke it (an approval already answered
      // 204) is refused as a failed run's, never left to wait.
      if (threw && end.state === "failed" && claim.from === "parked" && !FOR_GOOD.has(end.error.code)) return await resumeFailed(held, end.error.message);
      if (threw && end.state === "failed") {
        // A loop that failed with no end written: a person's stop waiting now is the run's end (stopped, its row taken),
        // never refused as a failed run's; else the run ends failed with why. Either way its end is in the journal.
        const cost = await readEndCost(claim, "failure");
        // Delivery is sealed. Include a stop or cancel that arrived during the booking read.
        const stop = endingRow((await store.commands(claim.runId, 0)).filter((row) => row.takenAt === null));
        const platform = end.error.code === PLATFORM_ENDED;
        if (stop) {
          if (!(await endStopped(claim, stop, landed, cost))) return;
          end = { state: "stopped" };
          if (platform) held.platformEnded = stop.kind === "cancel" ? "cancelled" : "stopped";
        } else {
          await endRun(claim, { state: "failed", summary: end.error.message, cause: causeOfEnd(end) }, [], "withdrawn", landed, cost);
          if (platform) held.platformEnded = "failed";
        }
      }
      // A loop that ended with no end written after a close found a person's stop or cancel for it (closesUnder: its
      // process was gone, so the stop reached nothing that could write it): the run ends stopped on that row here, as a
      // failed loop's waiting stop does above. Never handed back: a machine's stop counts no death and cuts no retry. No
      // next claim books what the process left out, so this end books it and keeps the run's booking as its cost
      // (bookedOf), as every end with no loop does.
      if (!threw && end.state === "interrupted" && held.closeStop) {
        if (!(await endStopped(claim, held.closeStop, landed, await bookedOf(claim)))) return;
        end = { state: "stopped" };
      }
      // A stopped run whose open turn was never cut (selfClosed): what it owes is booked, and it ends on its row alone, as
      // an end its journal never takes does (endRefused).
      if (held.neverCut) {
        const stop = endingRow((await store.commands(claim.runId, 0)).filter((row) => row.takenAt === null));
        if (stop) return await endOnRow(claim, stop, landed, await bookedOf(claim));
      }
      if (isFinalRunState(end.state)) {
        // The write that made the run final refused its untaken rows itself, in that transaction (the store's rule), and
        // released the run: said here as the runner always said them. Nothing is taken after it (its claim is spent).
        for (const row of await store.commands(claim.runId, 0)) {
          if (row.refused !== null && !wasRefused(claim, row.id) && refusedByEnd(row.refused, end.state)) emit({ type: "refused", runId: claim.runId, commandId: row.id, reason: row.refused });
        }
        // The run's end (a normal completion among them) leaves no browser-released message behind for a follow-up (browser-wait-ended.ts).
        if (store.settings) await clearWaitEnded(store.settings, claim.runId, claim.epoch).catch(() => undefined);
        if (store.settings) await clearBrowserHeld(store.settings, claim.runId, claim.epoch).catch(() => undefined);
      }
      await store.flush();
      // A loop that ended interrupted with no stop asked of it (its Session closed itself) is released with a backoff that
      // doubles each time in a row, so a Harness that keeps closing is not claimed again every poll, until the turn's
      // budget ends it (selfClosed). A stopped loop (a
      // shutdown, a lost claim) is released at once, for another runner to take over.
      const closedItself = end.state === "interrupted" && (!stoppedBefore || end.uncut === true);
      const inARow = closedItself ? (interruptedInARow.get(claim.runId) ?? 0) + 1 : 0;
      if (inARow > 0) interruptedInARow.set(claim.runId, inARow);
      else interruptedInARow.delete(claim.runId);
      // A run let go unfinished says why on its claim's attempt (run_attempts cut): a runner's close drained it, or its
      // loop ended interrupted on its own and the run is tried again. The next claim works its turn again. A loop whose
      // run's process died (LoopEnd `died`) is a retry whatever was asked of it meanwhile: a close that stopped it after
      // the death still has the death counted (a lost claim's release is fenced and writes nothing). A claim handed back
      // for this runner's own cause (givenBack: a read with no room, a run handed back unstarted) is cut drain: a retry
      // with neither a death nor a store fault is a Session that closed itself alone, which the turn's next claim counts
      // (selfClosed).
      const died = end.state === "interrupted" ? end.died : undefined;
      const cut = end.state !== "interrupted" ? undefined : died !== undefined || (held.computerBackoffMs !== undefined && held.olderPauseMs === undefined) ? "retry" as const : closedItself ? (held.givenBack ? "drain" as const : "retry" as const) : held.fence.state.stoppedFor === "shutdown" ? "drain" as const : undefined;
      if (end.state === "parked") {
        // Renewal replaces held.claim. The binding registered its queue with the object passed to loop.start.
        const wait = waitForBrowserWait(loopClaim, releaseBoundMs(cleanupMs, releaseMarginMs));
        if (wait) await wait;
      }
      const wakeAt = end.state === "parked" ? parkedWake(held, end.wakeAt) : undefined;
      // A reopen since this end's commit (the run's release) has moved the epoch: this release has nothing left to write.
      const refusedAtPark = await release(claim, {
        // Parked again with nothing written (LoopEnd `again`): the release parks the row, its words left as they stood.
        ...(end.state === "parked" && end.again ? { state: "parked" as const, ...(end.sharesOn ? { sharesOn: true as const } : {}) } : {}),
        ...(end.state === "parked" && end.messagesWait ? { messagesWait: true as const } : {}),
        ...(end.state === "parked" && end.forMessage ? { forMessage: true as const } : {}),
        ...(wakeAt !== undefined ? { wakeAt }
        : held.passedOn && end.state === "interrupted" ? { passOn: true as const }
        : held.computerBackoffMs !== undefined && end.state === "interrupted" ? { backoffUntil: now() + held.computerBackoffMs, unlessStopped: true as const }
        : inARow > 0 ? { backoffUntil: now() + interruptBackoffMs * 2 ** Math.min(inARow - 1, 6) }
        : {}),
        ...(cut ? { cut } : {}),
        // Its process died (run-child-host.ts): said on the claim's attempt in this release's own write, for the next
        // claim's count of the run's deaths across every runner (Claim.deaths).
        ...(died !== undefined ? { died } : {}),
        // Handed back for a store fault a retry can mend (storeFaulted): said the same way, for the next claim's count of
        // the turn's store faults (Claim.storeFaults). A death, when there is one, is the cause instead.
        ...(held.faultedBack && died === undefined && end.state === "interrupted" ? { fault: "store" as const } : {}),
      }).catch((error: unknown) => {
        if (!held.fence.state.landed || !isFenced(error)) throw error;
        return [];
      });
      for (const commandId of refusedAtPark) emit({ type: "refused", runId: claim.runId, commandId, reason: NEVER_DELIVERED });
      emit({ type: "released", runId: claim.runId, epoch: claim.epoch, end: end.state });
      // Left running for another claim: a hand-back, by its cause (this runner's close stopped its loop, or it ended so).
      if (end.state === "interrupted") emit({ type: "handed-back", runId: claim.runId, epoch: claim.epoch, cause: shutdown.closed && !closedItself ? "drain" : "interrupted" });
      if (isFinalRunState(end.state)) await announceEnd(claim, end.state === "failed" ? causeOfEnd(end) : undefined, held.asked());
    } catch (error) {
      // The claim was lost while its loop was ending: its lease ran out, whether or not another runner has the run by now.
      // A renewal's refusal is not read then (loseClaim), so the loss is said here, once, and only said: the next claim
      // reads this one's attempt as before.
      const { lost, landed: over } = held.fence.state;
      if (isFenced(error) && !lost && !over && !endedItself && !shutdown.closed) emit({ type: "claim-lost", runId: claim.runId, epoch: claim.epoch, why: "fenced" });
      emit({ type: "error", runId: claim.runId, step: isFenced(error) ? "release (fenced)" : "release", message: message(error) });
    } finally {
      // Only its own entry: a run this runner lost and claimed again holds a new one under the same id. Its own keys go
      // with it: a next claim opens them again.
      if (runs.get(claim.runId) === held) {
        runs.delete(claim.runId);
        redact.dropCarried(claim.runId);
        keepClaims();
      }
      // Its 1Password lease, by its own epoch, whether or not the run was claimed again meanwhile: every value it read
      // is forgotten, and a later claim's lease is its own.
      dropLease(claim);
    }
  };

  /** When parked run `held` wakes: its loop's `wakeAt`, or a learning child's deadline when sooner, so a child parked
   *  (for an approval, a raise) is claimed again at its deadline and ends there (claimMore's overdue claim), never left
   *  parked past it holding its copy of its run's key, its run's learning_work running. The learning clock is the store's
   *  but in a test. */
  const parkedWake = (held: Held, wakeAt: number | undefined): number | undefined =>
    held.learningDeadline === undefined ? wakeAt : wakeAt === undefined ? held.learningDeadline : Math.min(wakeAt, held.learningDeadline);

  /** A parked run's resume that threw. Once its loop took a row that answers the pause (ANSWERS_A_PAUSE), the run is no
   *  longer waiting on anyone, and nothing untaken is left to wake it: it is released running, cut retry with a backoff, for
   *  the next claim to go on from its journal as after any claim that was lost. That claim's own fault is a running run's
   *  (storeFaulted, finish), so the tries end. Before a take: one more try on the row that woke it, released parked with a backoff; after
   *  `resumeTries`, that row refused with why and the run released parked with nothing to wake it but a learning child's
   *  deadline (parkedWake). */
  const resumeFailed = async (held: Held, why: string) => {
    const { claim } = held;
    const wake = parkedWake(held, undefined);
    const wakeAt = wake === undefined ? {} : { wakeAt: wake };
    const rows = await store.commands(claim.runId, 0);
    const untaken = rows.filter((row) => row.takenAt === null);
    const stop = endingRow(untaken);
    const woke = untaken[0];
    const taken = rows.some((row) => held.answers.has(row.id) && row.takenAt !== null && row.refused === null);
    if (stop) {
      // A stop never waits on a loop that cannot start: the run ends stopped here, its stop row taken, and every other
      // untaken row refused as a stopped run's.
      // One write: the run ends stopped with its stop row taken, or neither (a final run never keeps its stop untaken).
      if (await endStopped(claim, stop, () => advance(held.fence, { type: "land" }), await readEndCost(claim, "failure"))) await releaseStopped(claim, stop);
      return;
    }
    if (taken) {
      emit({ type: "error", runId: claim.runId, step: "resume", message: `handed back to go on from its journal: ${why}` });
      await store.flush();
      await release(claim, { state: "running", backoffUntil: now() + resumeBackoffMs, cut: "retry", ...(held.faults.seen ? { fault: "store" as const } : {}) });
      emit({ type: "released", runId: claim.runId, epoch: claim.epoch, end: "interrupted" });
      emit({ type: "handed-back", runId: claim.runId, epoch: claim.epoch, cause: "interrupted" });
      return;
    }
    await retryParked(claim, woke, why, wakeAt);
  };

  /** A wake that never reached its take keeps its tries on the command across releases. */
  const retryParked = async (claim: Claim, woke: Command | undefined, why: string, wakeAt: { wakeAt?: number } = {}) => {
    if (woke) {
      const tries = await store.retry(claim, woke.id);
      if (tries >= resumeTries) {
        const reason = `the run could not go on after ${tries} tries; the last: ${why}`;
        await store.take(claim, woke.id, "refused", reason);
        emit({ type: "refused", runId: claim.runId, commandId: woke.id, reason });
        await store.flush();
        await release(claim, { state: "parked", ...wakeAt });
      } else {
        await store.flush();
        await release(claim, { state: "parked", sharesOn: true, ...wakeAt, backoffUntil: now() + resumeBackoffMs * 2 ** (tries - 1) });
      }
    } else {
      await store.flush();
      await release(claim, { state: "parked", ...wakeAt });
    }
    emit({ type: "released", runId: claim.runId, epoch: claim.epoch, end: "parked" });
  };

  /** Holds `claim` and starts its loop. `learningDeadline`: a learning child's deadline, read at its claim
   *  (learningDeadlinesOf), at which its loop sends no model request more and the runner cancels it if still at work
   *  (cancelOverdue). */
  /** Holds `claim` and starts its loop. `after`: an earlier hold of the same run still settling (its end landed and a
   *  message reopened the run, or its claim was lost), whose process may still be cleaning up the run's folders and its
   *  slot: this claim is held and renewed meanwhile, and its loop starts, and its rows are delivered, only once that
   *  hold has settled. */
  const hold = (claim: Claim, sentAt: number, mib = 0, learningDeadline?: number, after?: Promise<void>, liveUsage = false) => {
    const fence: Fence = { state: initialClaim(claim) };
    const abort = new AbortController();
    const gone = new AbortController();
    const pastDeadline = learningDeadline === undefined ? undefined : new AbortController();
    let firstDelivered!: () => void;
    const delivered = new Promise<void>((resolve) => (firstDelivered = resolve));
    // Set below, once held is made: the loop's end commit lands only after start(), well after.
    let ending: () => void = () => {};
    // Set below, once held is made: the loop asks deliverNow only once its first turn has ended, well after.
    let heldNow: Held | undefined;
    // A row the loop took for now and refused later (the dispatch's replay), with its reason, or one a turn before this
    // claim had: written under the claim held now (its last renew's), as deliver writes a refusal the loop answered at
    // once. As there, nothing is written once the end sealed the claim, and a fenced write loses the claim. As a commit
    // (fenced), it waits for a late deadline's renew on its way (revive), and one the store refused on the lease that ran
    // out while that renew was sent is written once more under the claim it keeps: the row's cursor is past it, so one
    // dropped here is not asked again.
    const settle = async (commandId: number, refused?: string): Promise<void> => {
      const held = heldNow;
      if (!held || held.fence.state.sealed || shutdown.killed) return;
      for (let tries = 0; ; tries += 1) {
        while (held.fence.state.reviving) await held.fence.state.reviving;
        if (held.fence.state.lost || held.fence.state.sealed || shutdown.killed) return;
        const revives = held.fence.state.revives;
        try {
          await store.take(held.claim, commandId, refused === undefined ? "taken" : "refused", refused);
          break;
        } catch (error) {
          if (held.fence.state.sealed || shutdown.killed) return;
          if (!isFenced(error)) throw error;
          if (tries > 0 || held.fence.state.revives === revives) return void loseClaim(held, "fenced");
        }
      }
      if (refused !== undefined) emit({ type: "refused", runId: held.claim.runId, commandId, reason: refused });
    };
    // The run's session sent its first model request (LoopDeps.modelAsked): the claim reserve lets go of it.
    let asked = false;
    // The store fault the claim's journal threw (fenced), read at its loop's end (storeFaulted).
    const faults: FaultSeen = {};
    // This runner's process as its word in the store names it (presence.ts), for the claim's computer: a park that keeps one
    // only this runner can reach again pins it to this runner and this incarnation (computer-kept.ts pinnedOf).
    const reports = store.modelReports;
    const loop = loopsOf({
      ...(reports && {
        modelReports: (key: string) => reports.session(claim, key),
        drainModelReports: () => drainModelReports(claim, gone.signal),
      }),
      ...(incarnation ? { incarnation } : {}),
      modelAsked: () => void (asked = true),
      journal: (forClaim) => fenced(store.journal(forClaim), fence, forClaim, () => ending(), () => heldNow && loseClaim(heldNow, "fenced"), faults),
      // The claim's own: its journal's lazy commits proven held by the store (Store.flush's claim).
      flush: () => store.flush(claim),
      signal: abort.signal,
      claimGone: gone.signal,
      // The claim's own fence (loseClaim), read at the run's end: a shutdown's abort leaves it held while its claim is
      // renewed, and a loss after it still says lost.
      stillHolds: () => !fence.state.lost && !shutdown.killed,
      // Lost while this runner goes on claiming: its next poll may take the run back, and its computer with it.
      claimLost: () => fence.state.lost && !shutdown.closed,
      ...(pastDeadline ? { pastDeadline: pastDeadline.signal } : {}),
      delivered,
      stopFirst: async () => {
        if (!heldNow) throw new Error("the claim is not held yet");
        return stopFirst(heldNow);
      },
      // A delivery under way first (its rows are the loop's already), then one more read of the run's new rows.
      deliverNow: async () => {
        if (!heldNow) return;
        await heldNow.inFlight?.catch(() => undefined);
        await deliver(heldNow);
      },
      closeToMessages: () => closeToMessages(claim),
      refuse: (commandId, reason) => settle(commandId, reason),
      take: (commandId) => settle(commandId),
      redact,
      releaseBoundMs: releaseBoundMs(cleanupMs, releaseMarginMs),
      releaseMarginMs,
      // The release's cut on the close's monotonic window, read onto the wall clock as it reads now (releaseByNow).
      releaseBy: () => shutdown.releaseByNow() ?? held.handedOnBy?.(),
      stopLeftMs: () => shutdown.stopLeftMs(),
      // Only in a close, and once (every reader that asks meanwhile waits on the one answer): a stop or cancel a person
      // sent that no delivery has handed on yet is the run's end, read as the close reads it (closingEnds), since a loop
      // stopping is handed no more rows and the close reads none for it. Else, or past it (a stop that keeps the run's
      // computer), the loop is stopped for a shutdown and its signal aborted, as at the drain's end, so the run is handed
      // back (cut "drain") and its turn resumes on the next claim.
      handBack: () => {
        const now = heldNow;
        return shutdown.closed && now ? handBackNow(now) : (now?.handingBack ?? Promise.resolve());
      },
      passOn: async () => {
        const now = heldNow;
        if (!now || !store.settings) return false;
        if (await wasPassedOn(store.settings, now.claim.runId)) {
          now.passedOnBefore = true;
          return false;
        }
        if (!now.passedOn) emit({ type: "error", runId: now.claim.runId, step: "computer daemon", message: "the server serves another daemon than this runner's, so the run is handed back for a runner that has it" });
        now.passedOn = true;
        await handBackNow(now);
        return true;
      },
      waitForComputer: async () => {
        const now = heldNow;
        if (!now || shutdown.closed || now.passedOnBefore || (now.claim.selfCloses ?? 0) >= RUN_COMPUTER_REFUSED_RESUMES) return false;
        now.computerRefused = "refused at the run's first call of it";
        await handBackNow(now);
        return true;
      },
      // A loop whose CLI ended with nobody stopping it (a pane's) asks whether this runner's close is why, as a run whose
      // process is gone does (closesUnder): handed back cut drain if so, else it ends failed as before.
      closesUnder: async () => (heldNow ? closesUnder(heldNow) : false),
      closing: () => closingWithin(RUN_GONE_CLOSE_WAIT_MS),
      turnEscaped: () => {
        if (heldNow) void tellStopped(heldNow.claim.runId);
      },
      // At rest with a client attached (Loop.heldForClients): a runner that drains hands the run on now (Runner.close).
      heldForClients: (on) => {
        if (on && heldNow) cameToRest(heldNow);
      },
    });
    const held: Held = {
      passed: new Set(),
      get claim() { return fence.state.claim; },
      loop, fence, faults, abort, gone, cursor: 0, answers: new Set(), opened: false, delivering: false, deliverAgain: false,
      mib, asked: () => asked,
      ...(learningDeadline !== undefined && pastDeadline ? { learningDeadline, pastDeadline } : {}),
    };
    heldNow = held;
    // The loop's own end landed: the run is ending from here, its teardown included (no renew, no lost claim).
    ending = () => {
      advance(held.fence, { type: "committed" });
      clock.clearTimeout(held.deadline);
      clearTimeout(held.learningTimer);
    };
    runs.set(claim.runId, held);
    keepClaims();
    armDeadline(held, deadlineOf(claim, sentAt));
    armLearningDeadline(held);
    emit({ type: "claimed", claim });
    void announceStart(claim);
    if (options.livePlaces?.() === false && store.settings) {
      const { settings } = store;
      // Tried until it is done, as long as this runner has the run: the person's client is told that it is on till then.
      const endIt = (): void => void import("../live-place.js").then(({ endUnread }) => endUnread({ settings }, claim.runId)).catch((error) => {
        emit({ type: "error", runId: claim.runId, step: "shared place", message: message(error) });
        if (runs.get(claim.runId) === held && !shutdown.killed) setTimeout(endIt, commandPollMs).unref();
      });
      endIt();
    }
    const settled = after?.then(() => undefined, () => undefined);
    held.done = (async () => {
      if (settled) await settled;
      // Start the loop without yielding to the sampler. A memory stop can
      // reach it as soon as the claim is announced.
      const sampling = sampleClaim(claim, liveUsage);
      // A pool wait can outlive the transaction deadline. Give the opening
      // observation a head start without making a final journal write depend on it.
      if (sampling) fence.initialSample = within(sampling, 1000);
      let end: LoopEnd;
      let threw = false;
      try {
        // A claim lost, or stopped by the runner's close, while it waited starts nothing: its process would take the run's
        // folders back from under whoever holds the run now. Its end is a stopped loop's, with nothing written.
        // A runner that holds secrets its redactor cuts none of (each shorter than MIN_SECRET) runs no claim: refused for
        // good, in words (redact.ts mustSeed). A claim's spec checks again once it has opened the claim's own (holdClaimed).
        if (!(settled && (held.fence.state.lost || held.fence.state.stopping || held.abort.signal.aborted || shutdown.killed))) mustSeed(redact);
        end = settled && (held.fence.state.lost || held.fence.state.stopping || held.abort.signal.aborted || shutdown.killed) ? { state: "interrupted" } : await loop.start(claim);
        // Handed back before its harness started, for its host's own cause (no free slot): this runner's give-back.
        if (end.state === "interrupted" && end.unstarted) held.givenBack = true;
        busyInARow.delete(claim.runId);
      } catch (error) {
        threw = true;
        // A read that found no room for its answer (the runner's held answers full for now): the claim ends interrupted,
        // released with the interrupted backoff, and its next claim reads again; the READS_BUSY_TRIES-th in a row ends
        // the run failed in words, so a runner that stays busy never holds it (and its hold) for good.
        const busy = error instanceof ReadsBusy ? (busyInARow.get(claim.runId) ?? 0) + 1 : 0;
        if (busy > 0 && busy < readsBusyTries) busyInARow.set(claim.runId, busy);
        else busyInARow.delete(claim.runId);
        // A claim refused before any loop could start (the dispatch's ClaimRefused: a harness this host never holds) is
        // for good: the run fails in its words, whatever woke it.
        if (busy > 0 && busy < readsBusyTries) {
          threw = false;
          held.givenBack = true;
        }
        end = busy > 0 && busy < readsBusyTries
          ? { state: "interrupted" }
          : busy > 0
          ? { state: "failed", error: { code: READS_BUSY, message: `${message(error)}; ${busy} claims in a row found no room for a read's answer, so the run ends`, cause: "platform" } }
          : error instanceof TurnTooLarge
          ? { state: "failed", error: { code: TURN_TOO_LARGE, message: error.message, cause: "protocol" } }
          : error instanceof FrameTooLarge
          ? { state: "failed", error: { code: TOO_LARGE, message: `a record of the run does not fit the channel to its process (${error.message}), so it cannot go on`, cause: "protocol" } }
          : { state: "failed", error: { code: error instanceof ClaimRefused ? CLAIM_REFUSED : error instanceof PlatformEnded ? PLATFORM_ENDED : error instanceof RunProcessDied ? PROCESS_DIED : "loop-threw", message: message(error), cause: failureOf(error) } };
        // A run whose process is gone while this runner closes, or whose close begins within RUN_GONE_CLOSE_WAIT_MS: the
        // machine stopping, which may signal every process in it, the run's beside the runner's. Handed back as a run the
        // close stopped for the shutdown is (cut drain), for the next claim to resume, never failed for the machine's stop.
        // The loop throws once the process's cleanup is done, and the close may have stopped it for the shutdown
        // meanwhile (the drain's bound): that stop counts as one. A person's stop or a lost claim never does. So does a
        // death past the turn's budget (RunProcessDied) by a signal a machine's stop sends (run-death.ts stopDeath): never
        // a SIGKILL, an OOM kill, a crash or a hang, which are no stop's.
        if (closeMayHandBack(error) && (await closesUnder(held))) {
          threw = false;
          end = { state: "interrupted" };
        }
        // The trace its loop left to this decision (run-child-host.ts): no error for a run handed back, a run error else.
        await endTraceAfter(error, threw ? "run-error" : undefined);
      }
      // A death the loop handed back itself, under the turn's budget (LoopEnd `died`), by a signal a machine's stop sends
      // (`byStop`), while this runner closes (or within RUN_GONE_CLOSE_WAIT_MS of its close): the machine's stop, as above,
      // so it is handed back cut drain and counted as no death of the run's. Any other death stays counted, whenever it
      // comes, a runner's close after it included.
      if (!threw && end.state === "interrupted" && end.byStop === true && (await closesUnder(held))) end = { state: "interrupted" };
      ({ end, threw } = storeFaulted(held, end, threw));
      if (end.state === "interrupted" && olderWaits(end.computerRefused)) held.olderPauseMs = await olderPause(store.settings, { runId: claim.runId, turn: claim.turn, now: now() }, computerBackoffMs);
      ({ end, threw } = computerRefusedBack(held, end, threw));
      ({ end, threw } = selfClosed(held, end, threw));
      // Finish the first observation under this claim before giving it back.
      if (fence.initialSample) await fence.initialSample;
      // Held for the repairs' sweep from here until its end's repair is handed over: finish() lets the run go first.
      handing.add(claim.runId);
      try {
        await finish(held, end, threw, claim);
        // An end the loop wrote with its cost or metrics unknown for want of an answer: read again after it, never waited
        // on. The ended row's epoch is the claim's one on (an ending patch moves it, store/sqlite/run-patch.ts): the repair
        // writes only while the row is still that end's.
        if (!threw && !shutdown.killed && "endRepair" in end && end.endRepair) repairs.start({ runId: claim.runId, epoch: claim.epoch + 1 }, end.endRepair);
      } finally {
        handing.delete(claim.runId);
        refusedBefore.delete(`${claim.runId}:${claim.epoch}`);
        // Finish may have committed an end, parked, or released the claim.
        // All three need a new read under the epoch left by the transition.
        if (sampling) await within(sampling.then(sampler => sampler?.finish()), 1000);
      }
    })();
    // The claim's first delivery, after its loop started: deps.delivered resolves once it has handed on every untaken row
    // it read. It opens the claim to deliveries (deliver): none reaches the loop before, so the first is the only one
    // under way and reads every row written until then itself, a reopen's included.
    const first = () => {
      held.opened = true;
      return deliver(held);
    };
    void (settled ? settled.then(first) : first()).finally(firstDelivered);
  };

  /** The claims this runner holds in the store, read back after a commit was answered Unanswered (it may have landed):
   *  bounded tries with a doubling wait; undefined when none answered, and the lease settles it then. */
  const readClaims = async (): Promise<Claim[] | undefined> => {
    for (let attempt = 0; attempt < UNKNOWN_READS && !shutdown.killed && Date.now() < shutdown.recoverBy; attempt++) {
      try {
        return await store.runs.claimsOf(name);
      } catch (error) {
        emit({ type: "error", step: "claim re-read", message: message(error) });
        // Never past the close's window: a recovery cannot hold a shutdown beyond the stop grace.
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(unknownBackoffMs * 2 ** attempt, Math.max(0, shutdown.recoverBy - Date.now()))));
      }
    }
    return undefined;
  };
  /** The claims (`runId:epoch`) an ending with no loop is writing (endRetried): they live in `endings`, not in `runs`, so the
   *  sweep must not take them for claims nothing holds. */
  const endingClaims = new Set<string>();
  /** store.release, but a release answered Unanswered (it may or may not have landed) is read back: a claim still held at
   *  its epoch is released again (fenced on that epoch, as every write is), one gone is done. What that one refused went
   *  unread with its answer, so a park for a message reads it back from the rows. Its release again, if fenced, is read
   *  back too: the first may have landed since the claims were read. */
  const release = async (claim: Claim, options?: Parameters<RunnerStore["release"]>[1]): Promise<readonly number[]> => {
    try {
      return await store.release(claim, options);
    } catch (error) {
      if (!(error instanceof Unanswered)) throw error;
      for (let attempt = 0; attempt < UNKNOWN_READS; attempt++) {
        const mine = await readClaims();
        if (!mine) throw error;
        if (!mine.some((held) => held.runId === claim.runId && held.epoch === claim.epoch)) {
          if (!options?.forMessage) return [];
          // The release is done: a failed read here must not fail the finish.
          const rows = await store.commands(claim.runId, 0).catch((unread: unknown) => {
            emit({ type: "error", runId: claim.runId, step: "release", message: message(unread) });
            return [];
          });
          return rows.filter((row) => row.refused === NEVER_DELIVERED && !wasRefused(claim, row.id)).map((row) => row.id);
        }
        try {
          return await store.release(claim, options);
        } catch (again) {
          if (!(again instanceof Unanswered) && !(options?.forMessage && isFenced(again))) throw again;
        }
      }
      throw error;
    }
  };
  /** A claim answered Unanswered may have landed, its run held under this runner with no loop on it until the lease ran
   *  out: read back, and every claim of this runner's that nothing here holds (nor `known`, claims of this poll not yet
   *  held) is released at once, fenced on its epoch, for any runner to take. */
  const giveBackUnknown = async (known: readonly Claim[]): Promise<void> => {
    // Several passes: the commit may land after a read that found nothing (it can still be pending on its old connection).
    for (let pass = 0; pass < UNKNOWN_SWEEPS; pass++) {
      if (pass > 0) {
        if (shutdown.closed) return;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(unknownBackoffMs * 2 ** pass, Math.max(0, shutdown.recoverBy - Date.now()))));
      }
      const mine = await readClaims();
      if (!mine) return;
      for (const claim of mine) {
        if (runs.get(claim.runId)?.claim.epoch === claim.epoch || endingClaims.has(`${claim.runId}:${claim.epoch}`) || known.some((k) => k.runId === claim.runId && k.epoch === claim.epoch)) continue;
        emit({ type: "error", runId: claim.runId, step: "claim", message: `run ${claim.runId}: a claim answered Unanswered had landed (epoch ${claim.epoch}); given back` });
        // Cut drain: the claim read back carries no count of its turn's deaths, store faults or self-closes (claimsOf), so
        // the turn is kept whatever it carries, as keepsDeaths keeps one that carries any: a lost answer never starts the
        // run's next turn at none of them. A claim that had started a turn (a queued or parked run's) leaves that new turn,
        // with none yet, to be worked again.
        await release(claim, { cut: "drain" }).then(
          () => emit({ type: "handed-back", runId: claim.runId, epoch: claim.epoch, cause: "give_back" }),
          (error: unknown) => emit({ type: "error", runId: claim.runId, step: "claim give-back", message: message(error) }),
        );
      }
    }
  };

  /** A hold of a run whose claim this runner still has: not lost, its end not landed. A claim of its run by this runner's
   *  own poll can only be given back. */
  const liveHold = (held: Held | undefined): boolean => held !== undefined && !held.fence.state.lost && !held.fence.state.landed;
  const pausedIdle = async (runId: string): Promise<boolean> => (await store.runs.get?.(runId))?.summary === IDLE_PAUSED_WORDS;
  /** The paused runs (idle-pause.ts) a person stopped or cancelled, claimed by a full runner too: each only ends, with no
   *  loop, so its stop never waits for a slot. */
  const claimPausedStops = async (): Promise<Claim[]> => {
    const claims: Claim[] = [];
    for (const runId of await store.runs.claimable({ parkedStops: true })) {
      // One that throws ends this poll's, keeping those that landed (as claimByMemory): they are ended below, never left
      // claimed until their lease runs out.
      try {
        if (runs.has(runId) || !(await pausedIdle(runId))) continue;
        const claim = await store.claim(runId, name, { leaseMs });
        if (claim) claims.push(claim);
      } catch (error) {
        emit({ type: "error", runId, step: "claim", message: message(error) });
        if (error instanceof Unanswered) await giveBackUnknown(claims);
        break;
      }
    }
    return claims;
  };
  /** Whether `value`, a run's kept row, keeps its computer here (computer-kept.ts keptBy) at `at`, nobody taking or ending it. */
  const keepsHere = (value: unknown, at: number): boolean => {
    const kept = keptOf(value);
    return kept !== undefined && kept.until > at && !kept.ending && !kept.ended && kept.taking === undefined && incarnation !== undefined && keptBy(kept, { runner: name, incarnation });
  };
  const storeClock = async (): Promise<number> => (store.sealedKeys ? await store.sealedKeys.clock() : Date.now());
  /** Whether a claim that a poll begun before the close made goes on in the drain all the same: a parked run, or one opened
   *  again, whose computer is kept here. Given back, no pin holds it, and the next runner would take it on a new computer.
   *  A read that fails says no: it is given back. */
  const goesOnHere = async (claim: Claim): Promise<boolean> => {
    if (!shutdown.closed || !drainClaims() || (claim.from !== "parked" && claim.from !== "running") || !store.settings) return false;
    try {
      return keepsHere(await store.settings.get(`${KEPT_PREFIX}${claim.runId}`), await storeClock());
    } catch {
      return false;
    }
  };
  /** The runs only this process can go on with on their own computer: parked or opened again, kept here (keepsHere), and
   *  claimable now (answered, woken, sent a message, stopped), its time to be kept not over. What a runner still claims
   *  while it drains, and nothing else: the claim rule leaves them to it until that time, and to any runner after it. */
  const keptHere = async (): Promise<string[]> => {
    if (!store.settings || !incarnation) return [];
    const rows = await store.settings.all({ prefix: KEPT_PREFIX });
    const at = await storeClock();
    const mine = rows.filter((row) => keepsHere(row.value, at)).map((row) => row.key.slice(KEPT_PREFIX.length));
    if (mine.length === 0) return [];
    const waiting = new Set(await store.runs.claimable({ runner: name }));
    return mine.filter((runId) => waiting.has(runId) && !liveHold(runs.get(runId)));
  };
  /** Up to `free` of `runIds`, each claimed on its own; one another runner took meanwhile is passed over. */
  const claimEach = async (runIds: readonly string[], free: number): Promise<Claim[]> => {
    const claims: Claim[] = [];
    for (const runId of runIds) {
      if (claims.length >= free || !drainClaims()) break;
      try {
        const claim = await store.claim(runId, name, { leaseMs });
        if (claim) claims.push(claim);
      } catch (error) {
        emit({ type: "error", runId, step: "claim", message: message(error) });
        if (error instanceof Unanswered) await giveBackUnknown(claims);
        break;
      }
    }
    return claims;
  };
  /** Until when a draining runner still claims the runs kept here (Date.now()): DRAIN_CLAIM_LEFT_MS before its drain ends. */
  let drainClaimsUntil = 0;
  /** The runs the drain held, each by its newest hold (its `drained` event): those it began with, and those claimed in it. */
  const heldInDrain = new Map<string, Held>();
  const drainClaims = (): boolean => shutdown.draining && Date.now() < drainClaimsUntil;
  /** Told as a held run comes to rest with a client attached (LoopDeps.heldForClients): nothing to do until a close drains. */
  let cameToRest: (held: Held) => void = () => {};
  const claimMore = async () => {
    // A poll begun before the close gives back what it claimed, but for a run the drain goes on with (goesOnHere); one begun
    // in the drain claims the runs kept here alone, and gives them back once the drain is over.
    const inDrain = shutdown.closed;
    const claimsOver = () => (inDrain ? !shutdown.draining : shutdown.closed);
    if (polling || (inDrain && !drainClaims())) return;
    if (inDrain) shutdown.recoverUntil(Date.now() + leaseMs - stopMarginMs);
    polling = true;
    // Each claimed run's `runner.claim` step runs from here: the gate's read, then the claim's.
    const polledAt = stepNow();
    // The batch's claims not yet taken up by the loop below, renewed with the held ones (renewAll) as claims that only end
    // their run are: the batch's reads before any loop starts (its commands, deadlines and lost runners) never let a later
    // claim's lease run out before it starts.
    const waiting = new Map<Claim, EndOnly>();
    try {
      const free = loops - runs.size - replaced.size - endings.size;
      if (free > 0 && !(await gateOpen(false))) return;
      // By count alone, one store call claims the batch, each run at its own epoch + 1 (store.runs.claimMany): filling 300
      // loops, or taking a dead runner's runs over, is one transaction, not 300. By memory, each run that fits is claimed
      // on its own (claimByMemory).
      // Neither ever claims a run this runner still holds, read at the claim's send: a poll (one begun before, or one
      // that waited on the gate, a read or the store's lock while this process was held) may find such a run's lease run
      // out with its late deadline's renew still to go out or on its way, and a claim would move the epoch past that
      // renew's. Every other run stays claimable meanwhile.
      const sentAt = clock.now();
      const weights = new Map<string, number>();
      let claims: Claim[];
      try {
        const except = memory ? [] : [...runs.values()].filter(liveHold).map((held) => held.claim.runId);
        if (inDrain) {
          const kept = free > 0 ? await keptHere() : [];
          claims = kept.length === 0 ? [] : memory ? await claimByMemory(memory, free, weights, kept) : await claimEach(kept, free);
        } else claims = free <= 0 ? await claimPausedStops() : memory ? await claimByMemory(memory, free, weights) : await store.runs.claimMany(name, free, { leaseMs, ...(except.length > 0 ? { except } : {}) });
      } catch (error) {
        if (error instanceof Unanswered) await giveBackUnknown([]);
        throw error;
      }
      for (const claim of claims) stepped(claim.runId, "runner.claim", polledAt, { from: claim.from, epoch: claim.epoch });
      for (const claim of claims) {
        const only: EndOnly = { claim, landed: false, renewing: false };
        waiting.set(claim, only);
        endOnly.add(only);
      }
      const claimedAt = stepNow();
      // Asked again, fresh, before any loop starts on what this poll claimed: a run claimed as the gate's answer changed is
      // given back untouched (released at its epoch, as a closing runner gives back a batch), for a runner that can serve it.
      if (claims.length > 0 && !(await gateOpen(true))) {
        for (const claim of claims) await release(claim, keepsDeaths(claim)).catch((error: unknown) => emit({ type: "error", runId: claim.runId, step: "claim give-back", message: message(error) }));
        return;
      }
      // A claim whose run must only end, with no loop (endRetried), so no turn, model request or tool runs on it:
      // - a run stopped or cancelled while it had not started: claimed from queued, or claimed from running when an earlier
      //   claim was lost before the run's journal had anything (its runner gone before it wrote a word). Nothing of it
      //   starts now, not even its first input: a loop started first would send that input before the stop reached it;
      // - a run whose untaken stop row has tries, which failed to apply that stop before. Either source of tries counts: a
      //   refused stopped end (endRefused, released running) or a failed resume (resumeFailed's store.retry, released
      //   parked);
      // - a run paused idle (idle-pause.ts) stopped or cancelled: nothing of it is waiting to be finished;
      // - a parked run stopped or cancelled whose computer its park kept pinned to another runner, or whose kept row can't
      //   be read (keptElsewhere): the store gives a stop to any runner at once, never waiting on the pin, and this
      //   runner can't reach that machine.
      //   A loop would take the kept row (takeKept) and try to attach it, orphaning it on that runner's host. Ending here,
      //   the run's end marks the row ending (run-end-computers.ts endingKept) before it deletes what its provider lists,
      //   so no follow-up claim takes that machine back; that runner's own timer at its time, or its janitor, ends the row.
      // - a run parked at its cap stopped by a person: a loop would take its kept computer back and let it go at its end.
      //   Ended here, the computer stays for the raise (run-end-computers.ts, computer-kept.ts keptPastEnd).
      // One read of those claims' rows, made only when the batch has a queued or a released run.
      const reread = claims.filter((claim) => claim.from === "queued" || claim.from === "running" || claim.from === "parked");
      const rows = reread.length ? await store.commandsOf(reread.map((claim) => ({ runId: claim.runId, after: 0 }))) : new Map<string, Command[]>();
      // The learning children's deadlines among the batch, one read for all of it (learningDeadlinesOf), before any loop
      // starts on one: a batch whose read failed is given back whole, for a later claim to read again; a child at or past
      // its deadline on the learning clock only ends, cancelled as a person's cancel ends an unstarted run, so nothing of it
      // spends past the bound its run's caller was promised (learning_work.deadline_at).
      const liveUsage = new Set<string>();
      const deadlines = await learningDeadlinesOf(claims, liveUsage);
      const lostRunners = await lostRunnersOf(claims);
      for (const claimed of claims) {
        // Taken up here: from now on its hold, its ending or its release renews it, or nothing does. A renew while the
        // batch was read moved its lease on: the claim is that renewed one, its deadline reckoned from that renew.
        const only = waiting.get(claimed);
        if (only) {
          endOnly.delete(only);
          waiting.delete(claimed);
          // A renew of it still out answers first: its claim and its time are the ones the hold takes (or it was fenced).
          if (only.renewing) await only.answered;
        }
        const claim = only?.claim ?? claimed;
        const leaseFrom = only?.renewedAt ?? sentAt;
        if (only?.fenced) {
          // Lost while the batch was read: another runner holds the run now, so nothing of it starts or is released here.
          emit({ type: "error", runId: claim.runId, step: "claim", message: "claim lost before its loop started" });
          continue;
        }
        // A turn that lost runners keeps its count of them (lostInARow) only while no claim of it is given back with nothing
        // cut: a release starts the run's next claim on a new turn, its count at 0 again. So such a claim is never given
        // back before its loop starts (a read that failed, a cancel not written): at maxLostRunners it ends the turn as the
        // guard below does; short of that it lapses, one more lost runner, as a claim whose count could not be read does.
        const lost = lostRunners.get(claim.runId);
        const keepsLost = (lost === "unread" || (typeof lost === "number" && lost > 0)) && !liveHold(runs.get(claim.runId));
        /** Whether a person's stop or cancel waits: an end it asked for is not named a lost runner's. */
        const stopWaits = () => endingRow((rows.get(claim.runId) ?? []).filter((row) => row.takenAt === null)) !== undefined;
        const giveBack = async (said: boolean) => {
          if (!keepsLost) {
            await release(claim, keepsDeaths(claim)).then(() => {
              if (said) emit({ type: "handed-back", runId: claim.runId, epoch: claim.epoch, cause: "give_back" });
            }, () => {});
            return;
          }
          if (typeof lost === "number" && lost >= maxLostRunners && !claimsOver()) endLost(claim, lost, stopWaits());
        };
        if (!(deadlines instanceof Map)) {
          emit({ type: "error", runId: claim.runId, step: "learning deadline", message: deadlines.unread });
          await giveBack(true);
          continue;
        }
        const deadline = deadlines.get(claim.runId);
        const overdue = deadline !== undefined && learningClock() >= deadline;
        let stop = endingRow((rows.get(claim.runId) ?? []).filter((row) => row.takenAt === null));
        if (overdue && stop?.kind !== "cancel") {
          emit({ type: "learning-deadline", runId: claim.runId });
          const cancelled = await sendCommand(store as CommandSink, claim.runId, { kind: "cancel", body: {} }).then(() => true, (error: unknown) => {
            emit({ type: "error", runId: claim.runId, step: "learning deadline", message: message(error) });
            return false;
          });
          if (!cancelled) {
            await giveBack(false);
            continue;
          }
          stop = endingRow((await store.commands(claim.runId, 0)).filter((row) => row.takenAt === null));
          if (!stop) {
            await giveBack(false);
            continue;
          }
        }
        // A worker whose start was on its way when its lead was stopped ends before its first turn (team-stop.ts).
        // Asked on each claim while no input of it went out, since a read that failed gives the claim back. Once: a stop
        // taken before is this one, or the person's, and their later message opens the run. The claim brings the labels:
        // a read for each claim would wait behind every held run's writes (runner-batched-traffic.test.mjs).
        if (!stop && claim.labels && store.triggers && store.runs.workspace) {
          try {
            if ((await stoppedOnItsWay(store as unknown as Parameters<typeof stoppedOnItsWay>[0], claim.runId, claim.labels)) && (await noInputYet(claim)) && !(await store.commands(claim.runId, 0)).some((row) => row.kind === "stop" && row.takenAt !== null)) {
              await sendCommand(store as CommandSink, claim.runId, { kind: "stop", body: BY_TEAM });
              stop = endingRow((await store.commands(claim.runId, 0)).filter((row) => row.takenAt === null));
            }
          } catch (error) {
            emit({ type: "error", runId: claim.runId, step: "claim", message: message(error) });
            await giveBack(false);
            continue;
          }
        }
        // A waiting message precedes the stop in the mailbox. No loop can take
        // that message until the save lands, so end under this claim directly.
        const waitingOnSave = stop && claim.from === "running" &&
          (await store.settings?.get(olderComputerKeyOf(claim.runId)).catch(() => undefined) as { unsaved?: boolean } | undefined)?.unsaved;
        const endsOnly = stop !== undefined && (waitingOnSave || overdue || claim.from === "queued" || stop.tries > 0 || (claim.from === "running" && (await neverStarted(claim))) || (claim.from === "parked" && ((await pausedIdle(claim.runId)) || (await keptElsewhere(claim)) || (stop.kind === "stop" && (await keptAtCap(claim))))));
        const goesOn = await goesOnHere(claim);
        // Check intake after the last read, before choosing an end, a give-back or a loop.
        const { killed } = shutdown;
        const closed = claimsOver() && !(goesOn && drainClaims());
        if (stop && endsOnly && !closed && !killed && !runs.has(claim.runId)) {
          const key = `${claim.runId}:${claim.epoch}`;
          endingClaims.add(key);
          keepRefused(claim, rows.get(claim.runId) ?? []);
          const ending = endRetried(claim, stop, overdue, liveUsage.has(claim.runId));
          endings.add(ending);
          void ending.finally(() => {
            endings.delete(ending);
            endingClaims.delete(key);
            refusedBefore.delete(key);
          });
          continue;
        }
        // A turn that lost its runner maxLostRunners times in a row (each died, or could not renew, while it held the
        // run) is not resumed again: what in it takes a runner down (a turn that fills the runner's memory) would take
        // this one down too, and every run held beside it. The claim ends this turn without starting its loop.
        // A claim whose lost runners could not be read is not started either, nor given back: a release would leave the run
        // running with no cut, and the next claim would start it as a new turn. It lapses, and the runner that takes the
        // run over next reads again, this claim one more lost runner.
        if (lost === "unread" && !liveHold(runs.get(claim.runId))) continue;
        if (typeof lost === "number" && !liveHold(runs.get(claim.runId)) && lost >= maxLostRunners && !closed && !killed) {
          endLost(claim, lost, stop !== undefined);
          continue;
        }
        const before = runs.get(claim.runId);
        // A hold whose end landed holds nothing: that end commit released the run, and a message may have reopened it since.
        const holding = liveHold(before);
        if (closed || killed || holding) {
          // Closed while the batch was claimed (or a run this runner still holds, which a claim cannot be): given back.
          if (holding) emit({ type: "error", runId: claim.runId, step: "claim", message: "claimed a run this runner still holds" });
          await release(claim, keepsDeaths(claim)).then(() => emit({ type: "handed-back", runId: claim.runId, epoch: claim.epoch, cause: "give_back" }), () => {});
          continue;
        }
        stepped(claim.runId, "runner.claim.reads", claimedAt);
        try {
          // An earlier hold of the run still settling (a lost claim's loop, or an end that landed before a reopen) keeps its
          // place until it settles, and this claim's loop starts only then: its process's cleanup of the run's folders
          // (a slot's reap, its scratch swept) never runs under the next one's.
          if (before?.done) {
            replaced.add(before);
            void before.done.finally(() => replaced.delete(before));
          }
          hold(claim, leaseFrom, weights.get(claim.runId) ?? 0, deadline, before?.done, liveUsage.has(claim.runId));
          // After hold, which throws when no loop can be made: its end, which drops the entry, then never runs.
          keepRefused(claim, rows.get(claim.runId) ?? []);
          const held = runs.get(claim.runId);
          if (held && shutdown.draining) heldInDrain.set(claim.runId, held);
        } catch (error) {
          // The loop could not be made: the run fails here, so it is not claimed again and again.
          emit({ type: "error", runId: claim.runId, step: "create loop", message: message(error) });
          await store.runs.update(claim, { state: "failed", summary: headCut(redact, message(error), SHOWN_HEAD_CHARS), ...(await censusFor(claim)) }).catch(() => {});
          await store.flush().catch(() => {});
          await release(claim, {}).catch(() => {});
        }
      }
    } catch (error) {
      emit({ type: "error", step: "poll", message: message(error) });
    } finally {
      for (const only of waiting.values()) endOnly.delete(only);
      polling = false;
    }
  };
  /** Up to `free` waiting runs, oldest first, while they fit `memory`'s budget beside what this runner holds (a lost
   *  claim's loop still running holds its weight too): each claimed on its own, its weight put in `weights`. The first that
   *  does not fit ends the claim, unless the runner holds nothing: then it is claimed alone. */
  const claimByMemory = async (budget: RunnerMemory, free: number, weights: Map<string, number>, kept?: readonly string[]): Promise<Claim[]> => {
    // As this runner's claimer: a run whose computer is kept for another runner still there is not among them.
    // `kept`: those a draining runner may still claim (keptHere).
    const waiting = kept?.slice(0, free) ?? await store.runs.claimable({ limit: free, runner: name });
    if (waiting.length === 0) return [];
    const weighed = await budget.weigh(waiting);
    let heldMib = [...runs.values(), ...replaced].reduce((sum, held) => sum + held.mib, 0);
    let holding = runs.size + replaced.size;
    // What its container may still take, the runs it claimed lately counted at what they have still to grow to their
    // weight: a burst of claims made before any of them grew never takes it past the claim pause's line once they do. A run
    // claimed again while its earlier hold still settles is read by its new hold (put last, so it wins): the earlier one
    // asked long ago, and the new claim's process starts only once that hold settles.
    let room = budget.room?.(new Map([...replaced, ...runs.values()].map((held) => [held.claim.runId, { root: held.loop.processRoot?.(), asked: held.asked() }])));
    const claims: Claim[] = [];
    for (const runId of waiting) {
      const mib = weighed.get(runId) ?? 0;
      // A run this runner still holds, its lease run out while this process was held (claimMore): never claimed here.
      if (liveHold(runs.get(runId))) continue;
      if (holding > 0 && heldMib + mib > budget.budgetMib) break;
      if (holding > 0 && room !== undefined && mib > room) break;
      if (kept ? !drainClaims() : shutdown.closed) break;
      // Another runner may have taken it since the read: then it is not this one's, and the next is tried. A claim that
      // throws ends this poll's claims, keeping those that landed: they are held below, never left claimed and unstarted.
      let claim: Claim | null;
      try {
        claim = await store.claim(runId, name, { leaseMs });
      } catch (error) {
        emit({ type: "error", runId, step: "claim", message: message(error) });
        if (error instanceof Unanswered) await giveBackUnknown(claims);
        break;
      }
      if (!claim) continue;
      claims.push(claim);
      weights.set(runId, mib);
      heldMib += mib;
      holding += 1;
      if (room !== undefined) room -= mib;
      budget.claimed?.(runId, mib);
    }
    return claims;
  };
  /** The claim gate's last answer (RunnerOptions.claimGate): null while it lets this runner claim. */
  let refusing: string | null = null;
  /** Whether this runner may claim now (claimGate), its presence row and its lines told at each change of answer. A gate
   *  that throws is said, and claims nothing this poll; its last answer stands. */
  /** The claim pause's last answer (RunnerOptions.claimPause): null while it lets this runner claim. */
  let pausing: string | null = null;
  /** Whether the claim pause lets this runner claim now, its lines told at each change of answer; never its presence. */
  const pauseOpen = async (fresh: boolean): Promise<boolean> => {
    if (!options.claimPause) return true;
    let words: string | undefined;
    try {
      words = await options.claimPause(fresh);
    } catch (error) {
      emit({ type: "error", step: "claim pause", message: message(error) });
      return false;
    }
    const now = words ?? null;
    if (now !== pausing) {
      pausing = now;
      emit({ type: "pausing", reason: now });
    }
    return now === null;
  };
  /** Whether this runner may claim now: the claim pause lets it (pauseOpen) and its claim gate does. The gate is asked
   *  during a pause too, so a refusal whose cause cleared (its disk settings saved) leaves its presence row then, not
   *  once the pause ends. */
  const gateOpen = async (fresh: boolean): Promise<boolean> => {
    const unpaused = await pauseOpen(fresh);
    return (await refusalOpen(fresh)) && unpaused;
  };
  /** Whether the claim gate lets this runner claim now, its presence row and its lines told at each change of answer. */
  const refusalOpen = async (fresh: boolean): Promise<boolean> => {
    if (!options.claimGate) return true;
    let words: string | undefined;
    try {
      words = await options.claimGate(fresh);
    } catch (error) {
      emit({ type: "error", step: "claim gate", message: message(error) });
      return false;
    }
    const now = words ?? null;
    if (now !== refusing) {
      refusing = now;
      emit({ type: "refusing", reason: now });
      await (options.presence ?? presence)?.refuse(now).catch(() => undefined);
    }
    return now === null;
  };
  /** The poll's claim in flight, if any: close() waits for it, so a runner whose close resolved claims nothing after it. */
  let claiming: Promise<void> | undefined;
  /** A run was queued while a poll was in flight (claimNow): one more poll follows that poll's end, after a wake's wait. */
  let pollAgain = false;
  /** The learning deadlines of the learning children among a poll's `claims` (a check's replay, an audit's shadow: each
   *  its launch's, learning-work.ts LEARNING_CHILD_MS), in one read for the whole batch (store.runs.learningDeadlines),
   *  before any loop starts on one: a run that is no learning child is absent, and a store without that read or without
   *  commands (a test's) has none. `{ unread }` when the read failed: the batch is given back for a later claim to read
   *  again. */
  const learningDeadlinesOf = async (claims: readonly Claim[], liveUsage: Set<string>): Promise<Map<string, number> | { unread: string }> => {
    if (claims.length === 0 || !store.runs.learningDeadlines || !store.command) return new Map();
    try {
      return await store.runs.learningDeadlines(claims.map((claim) => claim.runId), liveUsage);
    } catch (error) {
      return { unread: message(error) };
    }
  };
  /** Held learning child `held` at its deadline on the learning clock: its loop sends no model request more (its
   *  pastDeadline signal, which its request gate reads before each), and it is cancelled as a person's cancel is (a cancel
   *  row, its loop's ordinary stop: its spend booked once at its end, its copy of a key erased by that end's write), that
   *  row handed to its loop at once, never at the next command tick. Serve has no run deadline, so this is what bounds a
   *  learning child's spend on its run's key (learning_work.deadline_at). A cancel not written is tried again at the next
   *  poll (endOverdue); its gate stays shut meanwhile. */
  const cancelOverdue = (held: Held) => {
    if (held.overdue || held.fence.state.ending || held.fence.state.lost) return;
    held.overdue = true;
    held.pastDeadline?.abort();
    emit({ type: "learning-deadline", runId: held.claim.runId });
    if (!store.command) return;
    void sendCommand(store as CommandSink, held.claim.runId, { kind: "cancel", body: {} }).then(
      () => {
        if (held.fence.state.sealed || !shutdown.delivering) return;
        if (held.delivering) held.deliverAgain = true;
        else void deliver(held);
      },
      (error: unknown) => {
        // Final already: it ended on its own.
        if (error instanceof RunFinal) return;
        held.overdue = false;
        emit({ type: "error", runId: held.claim.runId, step: "learning deadline", message: message(error) });
      },
    );
  };
  /** Held learning child `held`'s deadline, on the learning clock: cancelOverdue at it, by a timer on its own (re-armed
   *  while the deadline is past a timer's longest wait), so neither waits for a poll. */
  const armLearningDeadline = (held: Held) => {
    if (held.learningDeadline === undefined || held.fence.state.ending || held.fence.state.sealed) return;
    const wait = held.learningDeadline - learningClock();
    if (wait <= 0) return cancelOverdue(held);
    // Unref'd: a runner killed with the child held (a crash) leaves nothing that keeps its process up.
    held.learningTimer = setTimeout(() => armLearningDeadline(held), Math.min(wait, MAX_TIMER_MS)).unref();
  };
  /** Every held learning child at its deadline on the learning clock (cancelOverdue), swept at each poll: the timer's
   *  backstop, and a cancel that was not written tried again. */
  const endOverdue = () => {
    const at = learningClock();
    for (const held of runs.values()) if (held.learningDeadline !== undefined && at >= held.learningDeadline) cancelOverdue(held);
  };
  const poll = () => {
    if (shutdown.closed && !drainClaims()) return;
    clearTimeout(pollTimer);
    pollAgain = false;
    beat();
    endOverdue();
    const claimed = claimMore();
    claiming = claimed;
    void claimed.finally(() => {
      if (claiming === claimed) claiming = undefined;
      if (shutdown.closed && !drainClaims()) return;
      pollIn(pollAgain ? wakeWait(load(), random) : pollWait(pollMs, load(), random));
    });
  };
  /** The next poll, `ms` from now; `pollAt`, when it is due. */
  let pollAt = Infinity;
  const pollIn = (ms: number) => {
    clearTimeout(pollTimer);
    pollAt = Date.now() + ms;
    pollTimer = setTimeout(poll, ms);
  };
  /** This runner's share of its capacity held (0 to 1): of its loops, or of its memory budget, whichever is more. */
  const load = (): number => {
    const bySlots = (runs.size + replaced.size + endings.size) / loops;
    const byMemory = memory ? [...runs.values(), ...replaced].reduce((sum, held) => sum + held.mib, 0) / memory.budgetMib : 0;
    return Math.min(1, Math.max(bySlots, byMemory));
  };
  /** A run queued through a store in this process, or told queued by any process (store.watchCommands' "queued"):
   *  claimed after its wake's wait (wakeWait), not up to a whole poll later. A poll in flight may have read the runs
   *  before it was queued, so one more follows that poll's end, after the same wait. */
  const claimNow = () => {
    if (shutdown.closed && !drainClaims()) return;
    if (claiming) pollAgain = true;
    else {
      const ms = wakeWait(load(), random);
      if (Date.now() + ms < pollAt) pollIn(ms);
    }
  };

  // Its word in the store that a runner that claims is here (presence.ts), for as long as it runs: a server reads a
  // refusal left by an earlier runner as over once this is there. One its caller keeps is its caller's to close.
  const presence = options.presence ? undefined : store.runners ? keepPresence(store.runners, name, null, { warn: (line) => emit({ type: "error", step: "presence", message: line }), slots: loops, settings: store.settings, isolation: options.runsAs, ...(options.incarnation ? { incarnation: options.incarnation } : {}) }) : undefined;
  // Its incarnation, read once here before the first poll: each claim's computer and the stop's kept-row check use it.
  const incarnation = (options.presence ?? presence)?.incarnation;
  poll();
  commandTimer = setTimeout(deliverAll, commandPollMs);
  // A run queued in this process is claimed now (claimNow). A command written for a run this runner holds is handed on
  // now, not at the next poll. A delivery already in flight marks the run, and one more delivery follows its end, so a row
  // written mid-delivery is never left to the next poll.
  unwatchCommands = store.watchCommands(({ runId, what }) => {
    if (what === "queued") {
      const woke = stepNow();
      stepped(runId, "runner.wake", woke, undefined, woke);
      return claimNow();
    }
    if (what !== "written" || !shutdown.delivering) return;
    const held = runs.get(runId);
    if (held === undefined) return;
    if (held.delivering) held.deliverAgain = true;
    else void deliver(held);
  });

  /** The untaken stop or cancel row each of `going` ends on (endingRow: a cancel before a stop), past its cursor, by run id:
   *  the close's one read of their rows (store.commandsOf), after the deliveries in flight. The whole of it is bounded by
   *  the stop margin, so a store that stalls never holds the shutdown: a read that fails or runs past it is said, and those
   *  runs are released for a shutdown as before, their rows untaken for the next claim. */
  const closingEnds = async (going: readonly Held[]): Promise<Map<string, Command>> => {
    const ends = new Map<string, Command>();
    if (going.length === 0) return ends;
    const read = async (): Promise<Map<string, Command>> => {
      // A delivery in flight finishes first: it may be handing on that same row.
      await Promise.all(going.map((held) => held.inFlight?.catch(() => undefined)));
      const still = going.filter((held) => !held.fence.state.stopping && !held.fence.state.ending && !held.fence.state.lost);
      if (still.length === 0) return ends;
      const rows = await store.commandsOf(still.map((held) => ({ runId: held.claim.runId, after: held.cursor })));
      const found = new Map<string, Command>();
      for (const held of still) {
        const end = endingRow((rows.get(held.claim.runId) ?? []).filter((row) => row.takenAt === null));
        if (end) found.set(held.claim.runId, end);
      }
      return found;
    };
    let bound: NodeJS.Timeout | undefined;
    // Within the close's stop window (the lease less its margin), whatever the margin.
    const boundMs = Math.min(stopMarginMs, leaseMs - stopMarginMs);
    const late = new Promise<"late">((resolve) => (bound = setTimeout(() => resolve("late"), boundMs)));
    // A read that fails after the bound is never an unhandled rejection: the close has moved on without it.
    const reading = read();
    reading.catch(() => undefined);
    try {
      const found = await Promise.race([reading, late]);
      if (found !== "late") return found;
      for (const held of going) emit({ type: "error", runId: held.claim.runId, step: "commands", message: `the close's read of its stop rows took longer than ${boundMs} ms: released for the next claim` });
    } catch (error) {
      for (const held of going) emit({ type: "error", runId: held.claim.runId, step: "commands", message: message(error) });
    } finally {
      clearTimeout(bound);
    }
    return ends;
  };

  const stopTimers = () => {
    clearTimeout(pollTimer);
    clearTimeout(commandTimer);
    unwatchCommands?.();
    clearInterval(renewTimer);
    stopTimeWatch();
    stopSampling.abort();
    for (const held of runs.values()) clock.clearTimeout(held.deadline);
  };

  return {
    name,
    ...(incarnation ? { incarnation } : {}),
    held: () => [...runs.values()].filter((held) => !held.fence.state.lost && !held.fence.state.ending).map((held) => held.claim),
    heldValueCount: () => redact.heldCount(),
    endable: () =>
      [...runs.values()]
        .filter((held) => !held.fence.state.lost && !held.fence.state.ending && !held.fence.state.stopping && held.loop.processes && held.loop.endFor)
        .map((held) => ({
          runId: held.claim.runId,
          processes: () => held.loop.processes!(),
          end: async (cause: string) => {
            await held.loop.endFor!(cause);
            await held.done;
            return held.platformEnded ?? false;
          },
        })),
    async close(loopsStopping?: (by: number) => void) {
      if (!shutdown.begin()) return;
      closeBegan();
      (options.presence ?? presence)?.drain?.();
      const closedAt = Date.now();
      // What its caller stops when told (a ChatGPT renewal) is served RUNNER_RENEWALS_SERVED_MS at most, or to the drain's
      // end: a renewal sent then is over inside every shipped grace, whatever the drain (the CLI's is 30 s).
      let told = false;
      const tell = (by: number) => {
        if (told) return;
        told = true;
        clearTimeout(servedTimer);
        loopsStopping?.(by);
      };
      const servedTimer = setTimeout(() => tell(Date.now() + leaseMs - stopMarginMs), RUNNER_RENEWALS_SERVED_MS);
      clearTimeout(pollTimer);
      // `what`, or `ms` from now, whichever comes first; at once when there is nothing to wait for.
      const within = async (ms: number, what: Promise<unknown> | undefined): Promise<void> => {
        if (!what) return;
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([what, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, ms))))]);
        clearTimeout(timer);
      };
      // `what`, or the time `at` (ms since the epoch), whichever comes first.
      const until = (at: number, what: Promise<unknown> | undefined): Promise<void> => within(at - Date.now(), what);
      // `what`, or the end of the stop's window, whichever comes first: what is left of it on the monotonic clock it was
      // fixed on at beginStop (ProcessClose.stopLeftMs), the one each claim's ledger flush reads too, so the two end at the
      // same instant however the wall clock steps after the stop begins (a read below may stall across a step).
      const stopWithin = (what: Promise<unknown> | undefined): Promise<void> => within(shutdown.stopLeftMs() ?? 0, what);
      // A claim the poll has in flight lands while the runner closes: one it makes now is given back at once (claimMore,
      // closed), and close waits for it before it resolves, so nothing is claimed by this runner after it (a raise sent
      // then wakes no claim here). A claim recovery under way (re-reads after an Unanswered commit) is bound by the close's
      // own window (claimBy: the lease less its margin from the close's start), past which the lease settles what the
      // recovery had not. That wait runs beside the drain and the loops' stop, never ahead of them: runnerCloseBoundMs
      // counts the drain and one window, and a wait of its own before the drain would add a window to the close.
      const claimBy = shutdown.beginDrain(drainMs, closedAt + leaseMs - stopMarginMs);
      // The drain: each held run goes on to its own end (an answer, a park, a person's stop: their commands still reach
      // them), its claims renewed, for up to drainMs from the close's start; a turn in flight then finishes, never cut
      // and paid again on the resume. Whatever is still going at the bound is stopped below, for a shutdown, where it can
      // resume.
      // A run at rest that its clients hold (a TUI's session, no turn working) ends only when they let it go, so a drain
      // would hold it to its bound and its clients on a runner going away: it is stopped for the shutdown now instead, its
      // computer kept for the next claim (spec-holds.ts), which its clients reconnect to. One whose turn works is drained as
      // any other, so the turn ends here, and is handed on the same way when it then comes to rest (cameToRest).
      const going = [...runs.values()].filter((held) => !held.fence.state.lost && !held.fence.state.ending);
      const handedOn = shutdown.draining ? going.filter((held) => !held.fence.state.stopping && held.loop.heldForClients?.() === true) : [];
      /** The runs handOn is reading the rows of. */
      const reading = new Set<Held>();
      // Hands on each of `resting`, and answers what the drain still waits for of them.
      // A stop or cancel a person sent that no delivery has handed on yet is such a run's end, never a hand-back: read first,
      // beside the drain and inside its bound (a read still out there is left to the one after it).
      // Its end is waited for as a drained run's is, so a stop that keeps the computer for its owner is not cut by a shutdown
      // before that end is written.
      const handOn = async (resting: readonly Held[]): Promise<(Promise<void> | undefined)[]> => {
        for (const held of resting) reading.add(held);
        const ends = await closingEnds(resting);
        const ended: (Promise<void> | undefined)[] = [];
        for (const held of resting) {
          reading.delete(held);
          if (!shutdown.draining || held.fence.state.stopping || held.fence.state.ending || held.fence.state.lost) continue;
          const end = ends.get(held.claim.runId);
          if (end) {
            // Handed on once, the cursor left where it is: a row before it (its owner's release of the computer a stop
            // keeps) is still to be handed on.
            held.passed.add(end.id);
            stopLoop(held, stopOf(end));
            ended.push(held.done);
            continue;
          }
          // A turn began while its rows were read, or its last client left: one more run of the drain, handed on once it
          // rests with a client again.
          if (held.loop.heldForClients?.() !== true) {
            heldInDrain.set(held.claim.runId, held);
            ended.push(held.done);
            continue;
          }
          held.handedOnBy = monotonicAt(runnerStopBy(closedAt, Date.now(), leaseMs, stopMarginMs, cleanupMs, releaseMarginMs) - runnerReserveMs(stopMarginMs, releaseMarginMs));
          stopLoop(held, { kind: "shutdown" });
        }
        return ended;
      };
      const handingOn = handOn(handedOn).then((ended) => Promise.all(ended));
      cameToRest = (held) => {
        if (shutdown.draining && !reading.has(held) && !held.fence.state.stopping && !held.fence.state.ending && !held.fence.state.lost) void handOn([held]);
      };
      const drained = going.filter((held) => !handedOn.includes(held));
      for (const held of drained) heldInDrain.set(held.claim.runId, held);
      const drainFrom = Date.now();
      if (shutdown.draining && going.length > 0) {
        // A run parked with its computer kept here and answered before the drain ends goes on here: no other runner
        // reaches that computer, and none may claim the run while this one is there (the claim rule's pin). It is one more
        // run of the drain, inside the same bound. A parked run nobody answered holds nothing up: once no run is held, one
        // last read finds none to go on with, and the drain is over.
        drainClaimsUntil = drainFrom + drainMs - drainClaimLeftMs;
        const settledAll = async (): Promise<void> => {
          const waited = new Set(going);
          await Promise.all([handingOn, ...drained.map((held) => held.done)]);
          while (shutdown.draining) {
            await claiming;
            let more = [...runs.values()].filter((held) => !waited.has(held));
            if (more.length === 0 && drainClaims()) {
              if (!claiming) poll();
              await claiming;
              more = [...runs.values()].filter((held) => !waited.has(held));
            }
            if (more.length === 0 && endings.size === 0) return;
            for (const held of more) waited.add(held);
            await Promise.all([...more.map((held) => held.done), ...endings]);
          }
        };
        // A poll the close found in flight goes on by itself (poll's end).
        if (!claiming) poll();
        let bound: NodeJS.Timeout | undefined;
        await Promise.race([settledAll(), new Promise<void>((resolve) => (bound = setTimeout(resolve, drainMs)))]);
        clearTimeout(bound);
      }
      clearTimeout(pollTimer);
      shutdown.endDrain();
      // How long the drain took, and what it left for the shutdown to hand back (the runner's metrics: runner-metrics.ts).
      if (heldInDrain.size > 0) emit({ type: "drained", ms: Date.now() - drainFrom, held: heldInDrain.size, left: [...heldInDrain.values()].filter((held) => !held.fence.state.ending && !held.fence.state.lost).length });
      clearTimeout(commandTimer);
      const live = [...runs.values()].filter((held) => !held.fence.state.lost);
      // One window for the stop after the drain, the one runnerCloseBoundMs counts (runnerStopBy): the read below and
      // the loops' stop, their tool hosts' release included, share it, so the close is never longer than a deployment's
      // stop grace allows for.
      const stopBy = shutdown.beginStop(closedAt, Date.now(), leaseMs, stopMarginMs, cleanupMs, releaseMarginMs);
      // A stop in a command may outlive the runner. Start one write before even the stop-row read,
      // alongside the loops' shutdown and within its single window. A crash during the drain says nothing.
      const markDrained = async () => {
        if (shutdown.killed || !store.runAttempts?.drained) return;
        const claims = live.filter(held => !held.fence.state.ending).map(held => held.claim);
        if (claims.length) await store.runAttempts.drained(claims);
      };
      const marking = markDrained().catch(error => emit({ type: "error", step: "drain", message: message(error) }));
      // A stop or cancel a person sent before the close is the run's end, never a resume: one no delivery has handed on
      // yet (the command poll's tick had not come) is read here, once, for every run still going, and stops its loop as
      // its delivery would. Its end is in the store when the close is done, and the next start never resumes the turn.
      const ends = await closingEnds(live.filter((held) => !held.fence.state.ending && !held.fence.state.stopping));
      for (const held of live) {
        if (held.fence.state.ending) continue;
        const end = ends.get(held.claim.runId);
        if (end && !held.fence.state.stopping) {
          held.cursor = Math.max(held.cursor, end.id);
          stopLoop(held, stopOf(end));
        }
        // A loop a stop or cancel already stops writes that end: it is never cut for the close, but its release under way
        // is cut by the close's window (releaseBy), as a shutdown's would be.
        if (held.fence.state.stopping) {
          held.loop.closing?.();
          continue;
        }
        stopLoop(held, { kind: "shutdown" });
        held.abort.abort(new RunnerClosing());
      }
      // The drain is over and every loop left is stopping, for a shutdown that resumes: what a drained run might need
      // until now can stop (unless RUNNER_RENEWALS_SERVED_MS stopped it already). What its caller waits for from here gets
      // a whole window, so a renewal sent while the read above stalled still has its full wait; the tell is never later
      // than RUNNER_RENEWALS_SERVED_MS, so that wait ends inside RUNNER_RENEWAL_BOUND_MS.
      tell(Date.now() + leaseMs - stopMarginMs);
      // Which loops have ended by the window's end: any other still has a process (its own, stopped or hung, or its stop's
      // kill still walking its tree), killed below before the close is done.
      const over = new Set<Held>();
      for (const held of runs.values()) void held.done?.then(() => over.add(held));
      // Claims are renewed while the loops stop; a loop that never stops is given up at the end of the window the read
      // above began (runnerStopBy). A claim still in flight is waited for up to claimBy, inside that window.
      // One the drain began has the stop's own window: its time began later than the close's.
      await stopWithin(Promise.all([closeCommands(store.settings, stopBy), marking, ...live.map((held) => held.done), ...endings, drainClaimsUntil > closedAt ? claiming : until(claimBy, claiming)]));
      // Nothing of a run outlives its runner: every run's processes still alive at the window's end are killed now, at once.
      // So are those of an earlier hold of a run claimed again, kept beside its new hold until it settles (`replaced`: a
      // lost claim's loop still cleaning up), which leaves that set once it has.
      for (const held of runs.values()) if (!over.has(held)) held.loop.killNow?.();
      for (const held of replaced) held.loop.killNow?.();
      // A lost create's recovery in this process (one under way at the close's start, or one a create the stop cut began)
      // ends before the close does, so the browser it finds is released before the process goes: each waited for to
      // its own bound from the close's start, or the drain, whichever is later, and its margin, within the window: its end
      // read off the close's monotonic clock as stopWithin's is, so a wall clock stepped back never holds the claim past it.
      await recoveriesDone(closedAt, drainMs, Date.now() + (shutdown.stopLeftMs() ?? stopBy - Date.now()), releaseMarginMs);
      // A loop still going at the window's end (one a stop row stops, whose signal was kept whole for its end) has its
      // signal aborted before its claim is given up: no request of it outlives the close.
      for (const held of live) if (!held.fence.state.ending && !held.abort.signal.aborted) held.abort.abort(new RunnerClosing());
      // The window is over: no claim's keys outlive it, whatever its release is still doing.
      for (const held of [...runs.values(), ...replaced]) held.gone.abort();
      for (const held of runs.values()) advance(held.fence, { type: "invalidate" });
      stopTimers();
      // Its end repairs stop at once, each still pending in the store, for this runner's next start to take up (resume):
      // every wait of theirs (a pause, a read, a write, a mark's write) lets go at the stop, and the close waits for them
      // no later than the end of its window (stopBy).
      repairs.stop();
      await stopWithin(repairs.idle());
      // The live view's last tick, once every loop has ended or been given up: a draining run kept its live view to the
      // end of its loop.
      await ticker?.close();
      // It claims no more: its word that it is here goes.
      await presence?.close();
      // Its runs' trace spans still waiting in the batch are sent, at most FLUSH_MS (nothing when tracing is off).
      await flushTraces();
    },
    kill() {
      shutdown.kill();
      for (const held of [...runs.values(), ...replaced]) held.gone.abort();
      stopTimers();
      repairs.stop();
      // A crash says nothing more: its word goes stale, as a dead runner's does.
      presence?.stop();
      // A crash writes nothing more: the live view's ticker stops at once, beside a new holder of its runs.
      ticker?.stop();
    },
  };
}
