// The contract between a runner and the loop that runs one claimed run (design: "Runners carry many loops"). The runner
// claims, renews, delivers command rows and releases; the loop runs the harness on the run's journal. B2's loop.ts
// implements `Loop` for pi and the CLI adapters; the runner knows nothing about harnesses.

import type { CapCut } from "@parcha/agentrun-kernel";
import { RECOVER_MS, recoveriesInFlight } from "@parcha/agentrun-computer";
import { money } from "@parcha/agentrun-kernel/kernel/cap";
import { refusedText } from "../refusal-words.js";
import type { AlsoRow, AttemptDeath, Claim, Command, Journal } from "../store/store.js";
import type { HeldRedact } from "./redact.js";
import type { RunProcesses } from "./memory-pressure.js";
import type { Compared, GraderReply } from "../learn/promote.js";
import type { FailureCause } from "./failure-cause.js";

// The store's own: a claim (its epoch fences every write made under it; `until` in epoch ms) and a command row (taken_at
// set once, by the loop's journal commit that applies it or by the runner's refusal, with `refused` its reason).
export type { AlsoRow, Claim, Command, Journal };

/** The words a subagent's cut answer is refused to its caller in (subagent.ts), and that a run cut at the model's output
 *  limit failed in before such a run ended on its answer (cutNote): the answer is unfinished. `tokens`: what the cut
 *  answer used, when its harness says. */
export const cutAtLimit = (tokens?: number): string =>
  `the model stopped at its output limit${tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 ? ` (${tokens} tokens)` : ""} before finishing its answer`;

/** That the answer a run ended on was cut at the model's output limit (loop.ts cutOf `limit`), read from the answer's stop,
 *  never from words: kept on its end (EndData.stop) and served as its result's `cut.reason`. A run that failed on such an
 *  answer before cut answers ended runs serves it as its error's `details.reason`. */
export const OUTPUT_LIMIT = "output_limit";

/** What a run's read says of the answer it ended on when the model's output limit cut it (result.cut's message):
 *  `tokens`, what the cut answer used, when its harness says. */
export const cutNote = (tokens?: number): string =>
  `The answer was cut at the model's output limit${tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 ? ` (${tokens} tokens)` : ""}.`;

/** Why a run ends failed when the answer it would end on was cut at the output its cap limited it to (a CLI's turn_end
 *  capCut): the cap stopped it, not the model, so the words name the cap and the least cap that lets it finish. */
export const cutByCap = (cut: CapCut, tokens?: number): string =>
  `the run's ${money(cut.capUsd)} cap stopped the model${tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0 ? ` at ${tokens} tokens` : ""} before it finished its answer: raise the cap to at least $${cut.raiseToUsd.toFixed(2)} to let it finish`;

/** That the answer a run would end on was cut at the output its cap limited it to (loop.ts cutOf `cap`), read from the
 *  answer's stop, never from words: kept on its failed end (EndData.stop) and served as its error's `details.reason`,
 *  beside the cap's words (cutByCap) and the code run_failed. */
export const CAP_CUT = "cap_cut";

/** Answer stops in the order served by RunError.details.reason. */
export const ANSWER_CUT_REASONS = [OUTPUT_LIMIT, CAP_CUT] as const;

/** The words of a run cut at the model's output limit (cutAtLimit), and of one its cap cut (cutByCap, the cap as money
 *  says it). */
export const CUT_AT_LIMIT = /^the model stopped at its output limit( \(\d+ tokens\))? before finishing its answer$/;
export const CUT_BY_CAP = /^the run's \$\d+(\.\d+)? cap stopped the model( at \d+ tokens)? before it finished its answer: raise the cap to at least \$\d+\.\d{2} to let it finish$/;

/** Whether a failed run's summary says its answer was cut (cutAtLimit or cutByCap): the run ended on text the model wrote
 *  and never finished, which its read serves as the answer, cut as it came. */
export const cutAnswerEnd = (summary: string | null | undefined): boolean => typeof summary === "string" && (CUT_AT_LIMIT.test(summary) || CUT_BY_CAP.test(summary));

/** A run's failed end when its turn gave no answer and no error of its own (pi's, whose model error is its journal's
 *  alone): it says nothing of why, so the run's read serves the model error the run ended on (store-view.ts). */
export const noAnswerEnd = (status: "failed" | "interrupted"): string => `the run gave no answer (${status})`;
const NO_ANSWER_ENDS: ReadonlySet<string> = new Set([noAnswerEnd("failed"), noAnswerEnd("interrupted")]);
export const isNoAnswerEnd = (summary: string): boolean => NO_ANSWER_ENDS.has(summary);

/** The server's one message to a model whose turn ended of its own accord with no answer (no text after its last call):
 *  sent once a run, in the same session, as a turn of its own. Only once the turn is over, every call's result in the
 *  session's history, so "finish it with your tools first" asks for work not yet done, never again for a call it made. */
export const CONTINUE_WORDS = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";
/** The same message to a run told to wrap up near its spend cap that has room for one more step and an answer: it asks for
 *  the answer alone, no new work. */
export const CONTINUE_NEAR_CAP_WORDS = "Your last turn ended without an answer, and this run is near its spend cap. Don't start new work or sub-agents. Reply now with your final answer: what is done, and what is not.";
/** A run's failed end (cause `no_answer`) when the turn after CONTINUE_WORDS gave no answer either. */
export const NO_ANSWER_WORDS = "The model ended its turn without an answer, and again when asked to go on.";

/** What the step keeps with its end-of-run turn as the turn is first asked (EndOfRunTurn ask's `keep`): written with the
 *  turn's prompt, durable before the turn's first request leaves. */
export type EndOfRunKept = Readonly<Record<string, string | number | boolean | null>>;

/** How an end-of-run turn the loop asked ended: its answer's text, its deadline passed (the turn is aborted), or it
 *  failed. `kept`: what the turn's first ask kept (its `keep`), an earlier claim's when that claim asked it first. */
export type EndOfRunAnswer = ({ readonly ended: true; readonly answer: string } | { readonly timedOut: true } | { readonly failed: { readonly code: string; readonly message: string } }) & { readonly kept?: EndOfRunKept };

/**
 * The end-of-run step (the learning lane's end-of-run turn): asked once, after the job's last turn ended and before the
 * loop writes the run's end. `ask` sends one more turn through the run's own session (the compile turn's attempts),
 * its origin `reflect`, aborted at `deadlineMs`. The rows it returns are staged into the end commit, so they land in that commit's one transaction or not
 * at all. A stop or a lost claim aborts `signal`: no end is written, and the next claim asks again (the turn's request
 * id is one per run, so its model is asked once).
 */
export type EndOfRunTurn = (input: {
  readonly runId: string;
  readonly agentId: string;
  readonly claim: Claim;
  /** How the job ended. */
  readonly outcome: "completed" | "failed";
  /** When the job's end was kept (the run's `ended_at`, kept before the step looks back), in epoch milliseconds: the
   *  time the job answered. Absent from a loop that keeps none. */
  readonly endedAt?: number;
  /** The run was cut before it could look back: by a person's stop (`stopped`), by one during the end-of-run turn
   *  (`stopped-looking`), or by a fault (`faulted`). The step must not call `ask`: it returns only what a cut run keeps. */
  readonly cut?: "stopped" | "stopped-looking" | "faulted";
  /** `again`: the turn asked once more in the same session (its first answer out of format), as its own request.
   *  `round`: which end of the run this is (1, its first, when absent): an end after a follow-up opened the run again is
   *  a later round, asked of the model anew under a request of its own. `step`: a turn of its own after the look-back,
   *  in the same session (the compile turn's attempts, `compile-<n>`, learn/compile.ts), each its own request, answered
   *  from its submission on a later claim as the turn is. `keep`: what the step keeps with the turn as it
   *  is first asked (the run's spend and time as it starts), written with its prompt before its first request leaves; a
   *  turn an earlier claim asked answers with that claim's (`kept`), never this one's, so a restart mid-turn never moves
   *  what the earlier attempt spent into the job's. A loop that keeps no record of its own (pi's) keeps none. */
  ask(prompt: string, opts: { readonly origin: "reflect"; readonly deadlineMs: number; readonly again?: true; readonly round?: number; readonly step?: string; readonly keep?: EndOfRunKept }): Promise<EndOfRunAnswer>;
  /** What round `round`'s turn kept as it was first asked (its ask's `keep`), when it was asked already: a look-back an
   *  earlier claim (or this one) started, readable before `ask`, so a step that skips or is cut never asks, and still
   *  closes that look-back with its first ask's figures. Undefined when none asked it, or the loop keeps no record (pi's). */
  keptOf?(round: number): EndOfRunKept | undefined;
  /** A replay run's or an audit shadow's grader (learn/promote.ts): its model's name (`grader`: the fast model, else the
   *  run's own, `graderOwn`), and one request to it (`grade`), sent through the run's own session on its one cap, booked
   *  as the run's spend; a refusal of that cap never parks the run (`refused`). Absent when the run has no grader route
   *  (agree_on named, or no route could be made). */
  readonly grader?: string;
  readonly graderOwn?: boolean;
  grade?(request: { readonly system: string; readonly user: string }): Promise<GraderReply>;
  readonly signal: AbortSignal;
}) => Promise<{ readonly also: readonly AlsoRow[]; readonly compared?: Compared } | undefined>;

/** What an end wrote unknown because its read ran past its bound (loop.ts END_PATCH_MS) or failed every time, never
 *  because the booking's rule says unknown: its cost (`cost`), its metrics (`metrics`). Its runner reads them again after
 *  the end, from the same journal and store, and writes them in place (end-repair.ts). `metricsRead`: the end's own read
 *  of its metrics (the run's spec, as the end read them), given only where the loop runs in its runner's process: a run
 *  in a process of its own hands none over its channel (run-child.ts), and its runner says its metrics stay unknown. */
export interface EndRepair {
  readonly cost: boolean;
  readonly metrics: boolean;
  readonly metricsRead?: () => Promise<unknown>;
}

/** How a loop's start() ended. The run's own outcome (state, cost) is already in the journal's last commit. `endRepair`:
 *  an end written with its cost or metrics unknown because their read was late or failed (EndRepair). */
export type LoopEnd =
  | { readonly state: "ended" | "stopped"; readonly endRepair?: EndRepair }
  /** Stopped on claim-lost or shutdown with no end written: the run stays running, and the next claim resumes it. `died`:
   *  ended so because the run's own process died (run-child-host.ts), which its release says on the claim's attempt
   *  (store AttemptDeath), so the next claim counts it. `byStop`: that death is one a machine's stop makes (run-death.ts
   *  stopDeath), which the runner counts as its close's, not the run's, while it closes (runner.ts closesUnder).
   *  `unstarted`: handed back before the run's harness started, for its runner's own cause (run-child-host.ts: no free
   *  slot, a slot whose reap did not hold): released cut drain, never counted as a Session that closed itself (runner.ts
   *  selfClosed). `computerRefused`: handed back because its computer could not be started on a claim that resumes a
   *  cut turn (adapter-loop.ts, run-failure.ts computerStartRefused), in the run's end's words were it ended so: the
   *  runner hands it back under the turn's budget, or ends it in those words past it (runner.ts computerRefusedBack). `uncut`: told to stop before its
   *  session opened, and the turn left open could not be cut, so no end was written over it: handed back under the budget
   *  of a Session that closed itself, and past it the run ends stopped on its row alone (runner.ts selfClosed). */
  | { readonly state: "interrupted"; readonly died?: AttemptDeath; readonly byStop?: boolean; readonly unstarted?: true; readonly computerRefused?: string; readonly uncut?: true }
  /** `cause`: the failure's class (failure-cause.ts), when the loop knows it. */
  | { readonly state: "failed"; readonly error: { readonly code: string; readonly message: string; readonly cause?: FailureCause }; readonly endRepair?: EndRepair }
  /** Parked on a person (an approval, a raise): the runner flushes and releases; a command row (or `wakeAt`, ms since
   *  the epoch) makes the run claimable again, and the next claim's start() resumes it from the journal. `again`: parked
   *  where it stood with nothing written (a run woken at its cap by raises that were all refused), so the release itself
   *  parks the row again; else the loop's last commit parked it. `messagesWait`: parked for what no message
   *  answers, so one still untaken waits for the wake that does (store release `messagesWait`). `forMessage`: parked for a
   *  message, so one left untaken is tried again after a pause (store release `forMessage`). `sharesOn`, with `again`: the
   *  run goes on by itself at `wakeAt`, and so does a place its person shares (store release `sharesOn`). */
  | { readonly state: "parked"; readonly wakeAt?: number; readonly again?: true; readonly sharesOn?: true; readonly messagesWait?: true; readonly forMessage?: true };

export type StopReason =
  /** A stop or cancel row: the loop stages that row's take in the commit that ends the run as stopped (`cancel`: a cancel
   *  row, whose end says so, in main's words; `notByPerson`: a stop the run's host or its lead sent). */
  | { readonly kind: "command"; readonly commandId: number; readonly cancel?: true; readonly notByPerson?: true }
  /** The runner could not renew before the claim ran out (or was fenced): the loop must write nothing more. */
  | { readonly kind: "claim-lost" }
  /** The runner is closing: the loop stops where it can resume, and the run is released to another runner. */
  | { readonly kind: "shutdown" };

export { ClaimRefused } from "./claim-refused.js";

/** A pane's CLI that could not be put in place on its runner before its session (PaneDriver.prepare: Codex's pinned
 *  build fetched, Claude Code installed, agy found): the run never reached its model, so it ends failed as the harness
 *  not available here (failure-of.ts: harness_install), never as an error of the CLI's or its model's. Its message is
 *  the step's own; `cause` is what the step threw. */
export class PaneUnprepared extends Error {
  override name = "PaneUnprepared";
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** A pane's CLI whose start failed before it returned its session (PaneDriver.start: its jail's probe, its spawn, its
 *  initialize): the run never reached its model, so it ends failed as what the run needs before its harness starts
 *  (failure-of.ts: setup), never as an error of the CLI's or its model's. Its message is the start's own; `cause` is what
 *  the start threw. */
export class PaneUnstarted extends Error {
  override name = "PaneUnstarted";
  constructor(error: unknown) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

/** A run its runner ended itself for a cause of the machine's, not the run's (its container near its memory limit:
 *  memory-pressure.ts memoryEnder): its loop throws this once its processes are gone, and the run ends failed in these
 *  words, for good (never a parked run's resume to try again). Its message is the run's timeline's words. */
export class PlatformEnded extends Error {
  override name = "PlatformEnded";
}

/** A run whose process died once more than its runner resumes it (run-death.ts RUN_DEATH_RESUMES: killed, crashed or
 *  hung): its loop throws this, and the run ends failed for good in its words, which name the cause, never a parked run's
 *  resume to try again. An OOM kill past that budget ends as PlatformEnded instead, in the machine's words
 *  (run-child-host.ts OOM_KILLED). `byStop`: its last death is one a machine's stop makes (run-death.ts stopDeath), which
 *  the runner counts as its close's, not the run's, while it closes (runner.ts closesUnder). */
export class RunProcessDied extends Error {
  override name = "RunProcessDied";
  constructor(message: string, readonly byStop: boolean = false) {
    super(message);
  }
}

/** A run whose process is gone before its loop ended (it exited, or broke its channel), with no end of its own written:
 *  its loop throws this, in the process's words. The runner ends the run failed in them, unless the runner is closing:
 *  a machine that stops may signal every process in it, the run's beside its runner's, and then the run is handed back
 *  for the next claim to resume, as a run its close stopped is (runner.ts). */
export class RunProcessGone extends Error {
  override name = "RunProcessGone";
  /** `died`: the process exited (its class is child_exit); else it broke its channel or closed it alive (protocol). */
  constructor(message: string, readonly died: boolean = false) {
    super(message);
  }
}

/** Whether the runner may still hand `error`'s run back for its own close (runner.ts closesUnder) rather than end it
 *  failed: a run's process gone with no end, or dead past its turn's budget by a signal a machine's stop sends. */
export const closeMayHandBack = (error: unknown): boolean => error instanceof RunProcessGone || (error instanceof RunProcessDied && error.byStop);

/** The end of a claim's trace its loop left to its runner, by the error it threw (traceEndsAfter): a throw the runner
 *  may yet hand back for its close (closeMayHandBack) is a failed run only once the runner has decided. */
const traceEnds = new WeakMap<object, (failed?: string) => Promise<void>>();

/** Leaves the end of the trace of the claim that threw `error` to its runner's decision (endTraceAfter). */
export function traceEndsAfter(error: object, end: (failed?: string) => Promise<void>): void {
  traceEnds.set(error, end);
}

/** Ends the trace the claim that threw `error` left to its runner (traceEndsAfter), with `failed` (none: the run was
 *  handed back); a no-op for any other error. */
export async function endTraceAfter(error: unknown, failed: string | undefined): Promise<void> {
  if (typeof error !== "object" || error === null) return;
  const end = traceEnds.get(error);
  traceEnds.delete(error);
  await end?.(failed);
}

/** The end a person's stop or cancel writes: stopped, in words that say which. A cancel's are main's ("cancelled"). */
export function endedBy(cancel: boolean | undefined): string {
  return cancel ? "cancelled" : "stopped by a person";
}

/** The run's end on a person's stop or a cancel, as every loop and the runner write it: state 'stopped', words that say
 *  which (endedBy), and the outcome the store tells them apart by: 'stopped' (the turn is over, never the run, as main's
 *  stop leaves a run: a message reopens it) or 'cancelled' (over for good). */
export function stopEnd(cancel: boolean | undefined): { readonly state: "stopped"; readonly summary: string; readonly outcome: "stopped" | "cancelled" } {
  return { state: "stopped", summary: endedBy(cancel), outcome: cancel ? "cancelled" : "stopped" };
}

/** Whether `end` is a person's stop (stopEnd), not another end that stands as stopped and waits for a message (a turn its
 *  harness interrupted on its own, a model login or key at its limit). */
export function stoppedByPerson(end: { readonly state: string; readonly summary?: string; readonly outcome?: string }): boolean {
  const stop = stopEnd(false);
  return end.state === stop.state && end.outcome === stop.outcome && end.summary === stop.summary;
}

/** The refusal a denied call's model reads: serve's own words for a call a person denied (refusal-words.ts refusedText,
 *  one copy with the tool gate's), the person's note with it. Asked before its intent, the call never ran. */
export function deniedText(tool: string, note?: string): string {
  return refusedText(tool, note?.trim() ? note : undefined, "no");
}

/** An approve's or deny's note (body.note, the person's words), as its answer entry keeps it: absent when blank. */
export function noteOf(command: Command): { note?: string } {
  const note = (command.body as { note?: unknown } | null)?.note;
  return typeof note === "string" && note.trim() !== "" ? { note } : {};
}

/** A command handed to a loop: "taken" means its take is staged in the journal commit that applies it. */
/** A command's outcome: `taken` (the loop's own commit took it, with its effect), `refused` (the runner takes it as
 *  refused, saying why), or `later` (neither: the row stays untaken for the run's next claim, which hands it on again;
 *  a steer that comes as the run parks is its resume's, never refused). */
export type CommandOutcome = { readonly taken: true } | { readonly refused: string } | { readonly later: string };

export interface Loop {
  /** Runs the claimed run until it ends, parks or is stopped. A run's own failure resolves as `failed`; a throw is a
   *  bug the runner records as the run failing. */
  start(claim: Claim): Promise<LoopEnd>;
  /** steer, approve, deny, raise. Never stop: that comes as stop(). */
  command(command: Command): Promise<CommandOutcome>;
  /** Whether the claim's session is open. Until it is, command() may answer only once it is or the claim is over, so the
   *  dispatch holds the run's rows itself and a stop behind one still reaches the loop. Absent: always. */
  opened?(): boolean;
  /** Aborts the in-flight turn; resolves once the loop will write nothing more. */
  stop(reason: StopReason): Promise<void>;
  /** Whether a person's stop `reason` ends only the agent, the run keeping its computer for its owner (a held computer,
   *  computer-held.ts): the runner then goes on handing it rows (the owner's calls and release) until it ends. Absent:
   *  never. */
  keepsComputer?(reason: StopReason): boolean;
  /** Whether the run is at rest and only its clients hold it: one is attached to its front (a TUI's, codex-run-front.ts)
   *  and no turn is working, a turn that waits only for the person's answer counted as none. Such a run ends only when
   *  its clients let it go, so a runner that closes never waits for it: it stops it for its shutdown as soon as this is
   *  true, at its close or in its drain, the computer kept for the next claim. False while a turn works, whoever is
   *  attached: the run is drained as any other. True also while the claim only waits for the pause of the run's kept
   *  computer to end, before any turn of it: the next claim waits for the same computer. LoopDeps.heldForClients tells
   *  each change. Absent: never. */
  heldForClients?(): boolean;
  /** Where this run's own processes are, the ones its kill ends (run-child-host.ts: the tree under its process, or every
   *  process of its slot's uid while it holds the slot): what its runner sums for the run's memory (memory-pressure.ts
   *  memoryEnder). Undefined while it has none (not started, or exited). Absent from a loop that runs in the runner's own
   *  process, whose memory is not the run's alone. */
  processes?(): RunProcesses | undefined;
  /** Ends the run for a cause of the machine's (`cause`, its timeline's words): its processes killed, and its start()
   *  throws PlatformEnded in those words. Resolves once the kill is sent. Absent where `processes` is. */
  endFor?(cause: string): Promise<void>;
  /** The run's own process's pid while it runs, whatever its isolation (run-child-host.ts): the tree the run grows in, which
   *  its runner's claim reserve reads as it starts (memory-pressure.ts claimReserve). Undefined while it has none (not
   *  started, or exited). Absent from a loop that runs in the runner's own process. */
  processRoot?(): number | undefined;
  /** The runner's close set LoopDeps.releaseBy while this loop was already stopping (a person's stop, which stays its
   *  stop and its end): a tool hosts' release under way is cut by it from now, as a shutdown's stop would cut it. Absent:
   *  the loop reads releaseBy only when its release begins. */
  closing?(): void;
  /** The runner's close reached the end of its window with this loop not ended (its process stopped, hung, or its stop's
   *  kill still under way): every process of the run is sent SIGKILL now, synchronously where the runner can, so nothing
   *  of it outlives the runner. Absent from a loop with no processes of its own. */
  killNow?(): void;
}

/** What a claim's tool hosts get beyond a provider's own cleanup bound to let the run go, and what a cut's booking gets,
 *  unless the runner is told otherwise (RunnerOptions.releaseMarginMs, LoopDeps.releaseMarginMs). */
export const RELEASE_MARGIN_MS = 5_000;
/** How long the run's tools' end and its checkout's removal are waited for before a computer that a park or a lost claim
 *  does not keep is let go (spec-holds.ts), at most: a close cuts them sooner where its releaseBy is near
 *  (loop/release.ts letGoCut). The folder's last save, the delete and the booking come after them, then the checkout's
 *  removal tried once more where it did not land, waited for as long at most. */
export const BEFORE_LET_GO_MS = 5_000;
/** How long at most a closing runner waits for that computer's sign of life after the step, where its release asks for
 *  one to book its time (computer-for-claim.ts silentFor), in place of the claim's usual bound. */
export const LET_GO_ASK_MS = 1_000;
/** How long a loop waits for its claim's tool hosts to let the run go (their beforeRelease), at its end, park or shutdown:
 *  a computer provider's cleanup bound (`cleanupMs`, the providers' default RECOVER_MS: a lost create's recovery may take
 *  all of it) and the release's margin (`marginMs`, default RELEASE_MARGIN_MS). Past it the loop goes on without them and
 *  says so on the run (KINDS.releaseCut). */
export const releaseBoundMs = (cleanupMs: number = RECOVER_MS, marginMs: number = RELEASE_MARGIN_MS): number => cleanupMs + marginMs;

/** Waits for each lost create's recovery under way in this process (recoveriesInFlight) to end: until its own bound, or
 *  the close's drain from `closedAt` when that is later, and the release's margin (`marginMs`, default RELEASE_MARGIN_MS)
 *  for the release it books, never past `stopBy`. One that has not ended by then is left to its own bound and the lease. */
export async function recoveriesDone(closedAt: number, drainMs: number, stopBy: number, marginMs: number = RELEASE_MARGIN_MS): Promise<void> {
  await Promise.all(
    recoveriesInFlight().map(async (recovery) => {
      const until = Math.min(Math.max(closedAt + drainMs, recovery.by) + marginMs, stopBy);
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([recovery.done, new Promise<void>((resolve) => (timer = setTimeout(resolve, Math.max(0, until - Date.now()))))]);
      clearTimeout(timer);
    }),
  );
}

export interface LoopDeps {
  /** Only the runner can persist a refused booking. A child can ask it to drain its own records without supplying data. */
  readonly modelReports?: (key: string) => NonNullable<import("@parcha/agentrun-kernel").ModelPortOptions["modelReports"]>;
  readonly drainModelReports?: () => Promise<void>;
  /** The run's journal (store.journal(claim)) behind the runner's own fence: after a claim-lost stop, a commit is
   *  refused (ClaimLost) before it reaches the store. */
  journal(claim: Claim): Journal;
  /** One durable commit for every earlier one: before a call that must not run twice. */
  flush(): Promise<void>;
  /** Aborted on claim loss, self-stop or shutdown: in-flight model and tool calls are cut at once. */
  signal: AbortSignal;
  /** Whether this runner still holds the claim, by its own fence (lost on a Fenced answer or at the claim's deadline
   *  unrenewed, a shutdown's included): the run's end sweeps its scratch only while it does (spec-holds.ts), since a lost
   *  claim's run folder may be a later claim's. Never the signal's reason, which a shutdown sets before a loss can.
   *  Absent: unknown, and nothing is swept. */
  stillHolds?: () => boolean | Promise<boolean>;
  /** Waits for the runner's own ledger of the claim's paid steps (runner-ledger.ts) to write what it holds, up to the
   *  release's margin: asked by the run's end before it reads its cost and a person's stop that came meanwhile, so a stop
   *  that arrives while those writes land is this end's. Set by a run in a process of its own (run-child.ts), whose
   *  runner's ledger is across the channel; absent in the runner's own process, where nothing is waited for. */
  ledgerSettled?: () => Promise<unknown>;
  /** Whether this runner lost the claim (its fence, as stillHolds reads it) while it goes on claiming, never once it is
   *  closing: its next poll may claim the run again, so the run's spec leaves its computer running for that claim
   *  (spec-holds.ts, computer-left.ts). Absent: no, and a lost claim's computer goes as before. */
  claimLost?: () => boolean;
  /** ArchilClaimOptions.claimGone: aborted when the claim is lost, or the runner's close window is over. */
  claimGone?: AbortSignal;
  /** Told each time what Loop.heldForClients answers changes: the run came to rest with a client attached (true), or a
   *  turn began or the last client left (false). In a run's own process it is across the channel, and its runner's host
   *  answers Loop.heldForClients by it and tells it on. A loop in the runner's own process answers no heldForClients, so
   *  what it tells changes nothing. */
  heldForClients?: (held: boolean) => void;
  /** Told once a client's Esc has ended a turn and the record says so: it writes no command row, and ends no run, so
   *  nothing else would tell a lead that its worker waits (team-workers.ts tellPersonStopped). */
  turnEscaped?: () => void;
  /** A learning child's (a check's replay run, an audit's shadow run): aborted at its deadline (runner.ts
   *  cancelOverdue), after which its loop sends no model request; the runner's cancel then stops it. Absent for any other
   *  run. */
  pastDeadline?: AbortSignal;
  /** Resolves once the claim's first delivery has handed every untaken row it read to command() (each call returned),
   *  or at once when there were none: a resumed ask with no answer row waits for it before it parks again, so an
   *  approve already on its way is never raced. Never rejects. */
  delivered?: Promise<void>;
  /** Reads the run's untaken stop or cancel now and hands it to stop(), before a claim opens again a turn an earlier claim
   *  left open: the claim's first delivery runs beside the loop, so it may come after that turn has started. Answers whether
   *  the loop is told to stop (in a run's own process stop() may still be on its way); rejects when the store did not
   *  answer, in a few bounded tries. Absent: nothing to read. */
  stopFirst?: () => Promise<boolean>;
  /** Hands the run's command rows the runner has not handed on yet to command() now, not at its next poll (up to its
   *  command poll away), and resolves once each call returned: a turn that ends asks it before the run may end, so a
   *  message sent while the turn worked is answered, never refused by the run's end. Absent: nothing to hand on. */
  deliverNow?: () => Promise<void>;
  /** Closes the run to messages its end would refuse (Store.closeToMessages), once its last turn is over. False: one waits, which the
   *  loop takes first (deliverNow). `wake`: the wake the server sets on the run in the same write, or takes away. Never rejects. Absent: nothing to close. */
  closeToMessages?: () => Promise<boolean>;
  /** Writes command row `commandId` refused in `reason`'s words, under this claim, as the runner writes a refusal its loop
   *  answered: for a row the loop said it took for now and refused later (the dispatch's buffered rows, replayed once its
   *  inner loop is chosen). Throws as the store does (a fenced claim). Absent: such a refusal is not written. */
  refuse?: (commandId: number, reason: string) => Promise<void>;
  /** Writes command row `commandId` taken, under this claim, as `refuse` does: for a message a turn before this claim
   *  has had, which this claim sends nothing of, so no commit of its loop's takes the row. */
  take?: (commandId: number) => Promise<void>;
  /** Where the loop reports what its run shows before it is stored (a running tool, a partial answer), as it changes: a
   *  reader of the newest held state (`undefined` once there is nothing held), called once per tick by the runner's live
   *  ticker (runner/live-ticker.ts), never on every change, so a change costs the same however long the answer has grown.
   *  The ticker writes it to the run's run_live row, one store transaction per tick for all its loops, never into the
   *  journal. Absent: not reported. */
  live?: (read: () => HeldState | undefined) => void;
  /** Told as the run's session sends its first model request of the claim (adapter-loop.ts; from a run's own process,
   *  through its runner's host, run-child-host.ts): its process, its CLI and its session are up, so its runner's claim
   *  reserve lets go of it (memory-pressure.ts claimReserve). Absent: not told. */
  modelAsked?: () => void;
  /** The runner's one redactor (redact.ts), the same instance for every loop: an error's text the loop writes to its run's
   *  end goes through it, so no secret the runner holds is stored, its values cut the run's live view (live-ticker.ts),
   *  and a claim carries the run's own tool keys into it (claim-secrets.ts). */
  redact: HeldRedact;
  /** Hands the run back to resume on the next start, never failed: told when a request the run needs can't be served
   *  because the runner is closing (a ChatGPT renewal refused as PlanStopping, after RUNNER_RENEWALS_SERVED_MS). A closing
   *  runner stops the loop for a shutdown and aborts `signal`, as the drain's end does; else it does nothing. Absent:
   *  the request fails as it would. */
  handBack?: () => Promise<void>;
  /** Hands the run back for a runner of another build, never failed: told when the server serves its dialing computer
   *  another daemon than this runner's (ComputerForClaimDeps.passOn). A stop or cancel already sent ends the run first.
   *  False, with nothing done, for a run a runner of this build passed on before: its computer's refusal then stands. */
  passOn?: () => Promise<boolean>;
  /** Hands the run back to ask for its computer again after a wait, its turn going on then: told at the run's first call of
   *  a computer its provider refused for the moment, with nothing sent to it (ComputerForClaimDeps.waitForComputer). A stop
   *  or cancel already sent ends the run first. False, with nothing done, once the turn's tries are used up. */
  waitForComputer?: () => Promise<boolean>;
  /** Whether the run is handed back for its runner's close (runner.ts closesUnder): the runner closes, or begins to within
   *  RUN_GONE_CLOSE_WAIT_MS, and the claim is neither lost nor stopped by any stop but the shutdown's, before that wait or
   *  in it; if so it is marked stopped for the shutdown, so its release cuts it drain. Asked by a loop whose CLI ended or
   *  failed with nobody stopping it (a pane's, a hosted run's): a machine's stop may signal that CLI and its runner at
   *  once, and the CLI's end be heard first. Absent: no. */
  closesUnder?: () => Promise<boolean>;
  /** Whether the runner closes, or begins to within RUN_GONE_CLOSE_WAIT_MS: closesUnder's question with nothing marked,
   *  for the words of a call its agent left. Absent: no. */
  closing?: () => Promise<boolean>;
  /** The incarnation of the runner's word in the store (runner/presence.ts), the claim's runner being the claim's own
   *  `runner`: a park that keeps a computer only this runner can reach again pins it to both (workspace/computer-kept.ts
   *  pinnedOf), so the claim rule gives the run back to this runner while it is there. Absent: nothing is pinned. */
  incarnation?: string;
  /** How long the loop waits for its claim's tool hosts to let the run go (releaseBoundMs). Absent: releaseBoundMs(). */
  releaseBoundMs?: number;
  /** How long a cut's booking (each host's releaseCut) may take before the cut is written, the margin releaseBoundMs
   *  adds to the cleanup bound. Absent: RELEASE_MARGIN_MS. */
  releaseMarginMs?: number;
  /** Told `ms` more each time a tool host's release that still works took them past its share of the bound (loop/release.ts
   *  ReleaseRoom.extend): the release's bound has moved by them, and what ends a stopped run's process waits as much longer. */
  releaseHeld?: (ms: number) => void;
  /** While its runner closes: when the loop's release must have ended (ms since the epoch), so the cut and its record land
   *  inside the close's window (Runner.close). Undefined: not closing, and the release has its own bound alone. */
  releaseBy?: () => number | undefined;
  /** While its runner closes: what is left of the close's window in ms (ProcessClose.stopLeftMs, on the monotonic clock
   *  the runner's own wait for the window's end runs on), past which its claims are no longer renewed. The claim's ledger
   *  flush keeps its margin but ends there, never a whole margin after a cut's booking: the booking and the flush share
   *  the one deadline. Undefined: not closing, the margin alone. */
  stopLeftMs?: () => number | undefined;
}

/** A run's in-flight tool state and partial answer. The ticker writes this state to run_live, where the timeline wake
 *  (live/timeline-wake.ts) can detect changes. */
export interface HeldState {
  readonly tools: readonly { readonly callId: string; readonly name: string; readonly args?: unknown; readonly output?: string }[];
  readonly partial?: { readonly text: string };
  /** The last sign of life of the claim's computer, in ms, while it gives none and is tried again
   *  (ComputerForClaimDeps.onComputerSilent). Said by the runner alone, never a loop. */
  readonly computerSilentSince?: number;
  /** When the loop itself last said its state, in ms, on a row written for the runner's word alone: that word is no progress
   *  of the run's turn (store-view.ts lastProgressAt). */
  readonly toldAt?: number;
}

export type LoopFactory = (deps: LoopDeps) => Loop;
