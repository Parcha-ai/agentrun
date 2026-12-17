// The workflow loop on the runner (design: "Runners carry many loops"; the lead's ruling, workflow agents keep running
// after the cutover). A run of a workflow revision, which the runner claims like any run: this loop is its driver, so the
// claim, the fence, a cancel and the end commit are its. The DSL's durable runner (workflow-run.ts
// startWorkflowRevision over the workflow task, workflow/task.ts) runs the revision's workflow UNCHANGED — the same nodes,
// decisions, call tools and cap it ran with in the per-run process — on the run's journal in the one store (A,
// deps.journal(claim)) in place of a per-run store file. The interpreter's host (model nodes on the run's models, call
// nodes on the tool table, decisions, the cap) is built by the caller (WorkflowRunSpec.build), exactly as the per-run
// process built it; this loop knows only the engine and the journal.
//
// How a run ends is the workflow's outcome, read back from the journal by workflowCarry (the engine's own, over a pi
// Storage): a complete run ends `ended`, an escalated one `ended` with outcome `escalated`, a refused or failed one
// `failed`, a cancelled one `stopped`. The end commit writes that state, its summary, and the end's cost and metrics
// (WorkflowRunSpec.endPatch, the pi loop's shape) on the run's row, with the stop row it takes.
//
// A step the spend cap holds for a raise parks the run the same way the pi adapter does (the kernel cap's parkOf, handed
// in via the spec — the loop never imports the cap): the run's row goes parked in the cap's words with an `agentrun.budget`
// entry, which the existing readers show as the run's pending; a raise command, checked by the cap's rule, takes with an
// `agentrun.raise` entry and the next claim resumes the workflow from its journal with the raised cap. A lost claim or a
// shutdown writes nothing more and the next claim resumes.
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord/context";
import { createRegistry, type EntryRecord, type Extension, Harness, ROOT_CONVERSATION_ID, type StorageWrite } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai";
import type { Workflow } from "@parcha/agentrun-dsl";
import { createWorkflowExtension, type WorkflowTaskHost } from "../workflow/task.js";
import { readWorkflowRun, reservedNamesNote, startWorkflowRevision, workflowCarry } from "../workflow-run.js";
import { HOST_PHASE } from "../timeline/index.js";
import { raisedAllowancesOf } from "../run-limits.js";
import { type BudgetData, type EndData, type EndReview, KINDS, type RaiseData } from "./journal-kinds.js";
import { type EndCost, endCloseOf } from "./metrics.js";
import { foldCapRaiseState } from "./cap-raise-state.js";
import { LoopStop } from "./loop/loop-stop.js";
import { type Claim, type Command, type CommandOutcome, type EndRepair, type Journal, type Loop, type LoopDeps, type LoopEnd, type LoopFactory, stopEnd, type StopReason } from "./loop-contract.js";
import { type HeldRedact, mustHold } from "./redact.js";
import type { RunOutcome, RunPatch } from "../store/store.js";
import { END_PATCH_MS, END_PATCH_UNKNOWN, endRepairMs, readAgain } from "./loop.js";
import { type CodeNodeEndCode, codeNodeEnd } from "./code-nodes-off.js";
import { type SpecTrace, tracedOwner } from "../otel/genai.js";
import type { RunTrace } from "../otel/tracer.js";
import { claimTrace, endingTrace, type LoopTracing } from "./loop-trace.js";
import { moveWorkflowTask, type TaskAction, type TaskAttempt, type TaskFailureStage, workflowTaskState } from "./workflow-task-state.js";


/** A cap refusal, as the kernel cap hands one to parkOf/checkRaise (the loop never imports the cap; its rule is handed in
 *  via the spec, so flat or tiered pricing is the cap's, not this loop's). */
/** `node`: the label of the workflow node whose step the cap held (a model node's request, a call node's call, a
 *  decision), which the run's pending budget names; absent when the step's node is not known. */
export type CapRefusal = { readonly message: string; readonly forGood: boolean; readonly figures?: unknown; readonly node?: string };
/** A raise's state as the cap's checkRaise reads it (the kernel cap's RaiseState). */
export type RaiseState = { capUsd?: number; final?: boolean; pause?: string; lastRaise?: { to: number; pause?: string } };
/** What the cap's checkRaise says (the kernel cap's RaiseCheck). */
export type RaiseCheck = { raised: true; resumes: boolean; pause?: string; refused?: undefined } | { retry: true; resumed: boolean; refused?: undefined } | { refused: string };
/** The cap's rule for a run, handed in via the spec (the kernel cap's parkOf/checkRaise/followUpOf): the loop uses it to
 *  park the run and take raises, never importing the cap itself. */
export interface WorkflowCapRule {
  /** The kernel cap's parkOf: a refusal a raise can fix parks the run with a pending budget; else it fails in its words. */
  park(refusal: CapRefusal): { outcome: "parked"; pending: BudgetData["pending"]; words: string } | { outcome: "failed"; error: string };
  /** The kernel cap's checkRaise. Absent: a raise is refused (the run has no cap). */
  checkRaise?(state: RaiseState, raiseUsd: number): RaiseCheck;
  /** The kernel cap's followUpOf (parity with the pi adapter; a workflow needs no follow-up message). */
  followUpOf?(capUsd: number): { readonly text: string };
}

/** What one run's workflow loop runs: the revision's workflow and its input, the run's models, and the interpreter's host.
 *  The caller (the runner's dispatch) reads the launch and the revision and builds this at the claim, as it builds a pi
 *  run's spec — the model proxy, the tool table, the cap and the decision providers live there, not here. */
export interface WorkflowRunSpec {
  /** The run's models (the model proxy under the run's cap), as the per-run process chose them for the workflow's tiers. */
  readonly models: Models;
  /** The revision's workflow, as authored. */
  readonly workflow: Workflow;
  /** The run's input: the start request's body, checked against the workflow's input schema by the engine. */
  readonly input: Record<string, unknown>;
  /** The tools the workflow may call, which the host registers (inspectWorkflow(workflow).requires.tools). */
  readonly tools: readonly string[];
  readonly agentId: string;
  readonly revisionId: string;
  /** Builds the interpreter's host and the extensions to install before the Harness opens, exactly as the per-run process
   *  did: model nodes on the run's models, call nodes on the tool table, decisions, the cap. `hooks.park` parks the run
   *  for a raise: a step the cap holds calls it with the refusal and then lets its node's signal (which the loop aborts)
   *  end its wait, and the loop parks the run for a later claim. Called once per start, so a resume builds a fresh host
   *  over the resumed journal with the raised cap. */
  readonly build: (hooks: WorkflowHostHooks) => { readonly extensions: readonly Extension[]; readonly host: WorkflowTaskHost };
  /** The cap's rule (the kernel cap's parkOf/checkRaise/followUpOf), handed in: the loop parks and takes raises with it,
   *  never importing the cap. Absent: the run has no cap, so nothing parks and a raise is refused. */
  readonly cap?: WorkflowCapRule;
  /** The end's cost and metrics beside its state, read when the end is written (the pi loop's endPatch, bounded the same).
   *  The outcome (completed or escalated) is the workflow's own, read from the journal, not this. */
  readonly endPatch?: (end: EndData) => Promise<Pick<EndData, "costUsd" | "costUpperBound" | "keyMetered" | "metrics">>;
  /** pi-durable's restart limit for the run's Harness. Absent: pi's own default. */
  readonly restartLimit?: number;
  /** Called once the run's Harness is open, before the workflow runs: the spec wires anything that needs the Harness here
   *  (the run's model booking over the journal's sessions, which the model proxy's requests go through — the booking's
   *  writer is the Harness's, not available at build()). Absent: nothing to wire. A resume calls it afresh on the reopened
   *  Harness. */
  readonly harnessReady?: (harness: Harness, context: Context) => void | Promise<void>;
  /** Lets the spec's per-claim resources go once the loop is done with the claim (the model proxies it started): called
   *  once, however the run ended (ended, stopped, failed, parked or interrupted), so a parked or resumed run starts fresh
   *  proxies on its next claim. Never throws out. Absent: nothing to let go. */
  readonly release?: () => Promise<void>;
  /** Resolves once every model request the spec admitted has been booked, or a bound has passed (then a request left
   *  unbooked reads at its hold and bound). A request its node let go of (a stop) is booked only once the provider's side
   *  ends, which can be after the node ended: once the workflow's task is over, the loop waits for this before it closes
   *  the Harness the bookings are written through. Not on a park or a lost claim: the next claim books a request left
   *  open there as cut. Absent: nothing to wait for. */
  readonly settle?: () => Promise<void>;
  /** Called once the run's end is committed (ended, failed, stopped or cancelled, escalated), never on a park, a pause, an
   *  interruption or a lost claim: the spec lets go of what it kept for the run across its claims (its folder under the
   *  machine's temporary folder). Never throws out. Absent: nothing kept. */
  readonly ended?: () => Promise<void>;
  /** What the run's GenAI trace names (otel/genai.ts SpecTrace): its default tier's route, each tier's route by the name
   *  its requests carry, the agent it is a run of, and its caller. Absent, its spans name none of them. */
  readonly trace?: SpecTrace;
}

/** The harness a workflow run's trace names (agentrun.harness), as analytics files a workflow revision's run. */
export const WORKFLOW_HARNESS = "workflow";

/** What the interpreter's host may ask of the loop while it runs. */
export interface WorkflowHostHooks {
  /** A step the cap holds for a raise lets go here, with the cap's refusal: the loop parks the run (parkOf's pending
   *  budget, in the cap's words) and a later claim resumes the workflow from its journal (the held step was never admitted,
   *  or ended held with nothing sent, so nothing is half done), with the raised cap. The caller must let the node's signal, which the loop aborts, end the
   *  step's wait. */
  park(refusal: CapRefusal): void;
  /** Whether a person's pause is in force (POST /runs/{id}/pause: a `pause` command taken with no `resume` after it). The
   *  host asks where the cap is asked, before each model request, decision and call node's effect; a pause in force is
   *  handed to the workflow there (pause()) and that step is never sent. */
  paused(): boolean;
  /** Hands the pause to the workflow's engine (its task's stop, "pause"), once a claim: the engine starts no new work, waits
   *  for the work in flight (its effects, its decisions, and what the host holds for it: a model node's request) to end
   *  and commit, then takes the pause. The loop then closes the Harness, writes the pause entry and lets the claim go, and
   *  the resume's claim goes on from the journal. The caller waits at the engine's seam (it ends in the pause), never on
   *  its own. Resolves once the claim's Harness is closed, whatever closed it. */
  pause(): Promise<void>;
  /** A code node that stopped short of an outcome in its engine (`code_node_failed`: past its time or its memory, too
   *  large a state or result), in its words. Once the workflow fails, the run ends with the first one's code, in its
   *  words (codeNodeEnd). */
  codeNodeFailed(code: CodeNodeEndCode, words: string): void;
  /** The claim's GenAI trace (loop-trace.ts), none when tracing is off: the host's model requests are its chat spans,
   *  and its call nodes and its model nodes' tool calls its execute_tool spans. */
  readonly trace?: RunTrace;
}

/** A paused run's words, its row's summary while it waits for a resume. */
export const PAUSED_WORDS = "Paused.";

// Whether a revision runs on this loop is the dispatch switch's to say (harness-loops.ts isWorkflowRevision), which
// imports this module only for a run that does.

/** What a claim's spec is built from beside the claim: the runner's one redactor (LoopDeps.redact), which holds the keys
 *  the claim opens from the store (redact.ts holdClaimed). */
export interface WorkflowSpecRun {
  readonly redact: HeldRedact;
  /** A fresh journal of the claim, for what the spec reads from the run's records at its end (its decisions' booked
   *  cost): a fresh one, since the Harness closes its own before the end is written. */
  readonly journal?: () => Journal;
  /** The claim's signal and LoopDeps.handBack: a renewal of the plan refused because the runner is closing hands the
   *  run back to resume (claim-secrets.ts). */
  readonly signal?: AbortSignal;
  readonly handBack?: () => Promise<void>;
}

/** How long a person's pause or cancel keeps asking a workflow task that is not live in this process to take it, before
 *  the claim lets the run go without the engine (requestPause, requestCancel). */
export const STOP_HANDOVER_MS = 60_000;
/** The longest wait between two asks of a hand-over (it starts at 10 ms and doubles). */
const STOP_ASK_GAP_MS = 250;

/** What a workflow loop takes beside its specs: its claims' tracing, the workflow extension each claim runs its revision
 *  on (createWorkflowExtension over the spec's host; a test may wrap it), and the hand-over bound of a person's pause or
 *  cancel (STOP_HANDOVER_MS). */
export interface WorkflowLoopOptions extends LoopTracing {
  readonly workflowsOf?: (host: WorkflowTaskHost) => ReturnType<typeof createWorkflowExtension>;
  readonly stopHandOverMs?: number;
}

/** Loops for workflow runs: `spec(claim)` gives each claim's run what it runs (its workflow, input, models and host).
 *  `options.tracing`: the runs' GenAI tracing (loop-trace.ts), each claim's trace of its run ended with the claim. */

export function createWorkflowLoop(specOf: (claim: Claim, run: WorkflowSpecRun) => WorkflowRunSpec | Promise<WorkflowRunSpec>, options: WorkflowLoopOptions = {}): LoopFactory {
  return (deps) => workflowLoop(specOf, deps, options);
}

function workflowLoop(specOf: (claim: Claim, run: WorkflowSpecRun) => WorkflowRunSpec | Promise<WorkflowRunSpec>, deps: LoopDeps, options: WorkflowLoopOptions): Loop {
  mustHold(deps.redact, "A workflow loop");
  /** This claim's trace of its run, open once its spec is read; ended with the claim (start). */
  let trace: RunTrace | undefined;
  let harness: Harness | undefined;
  let workflows: ReturnType<typeof createWorkflowExtension> | undefined;
  let runId: string | undefined;
  const stop = new LoopStop("first");
  let taskState = workflowTaskState();
  const moveTask = (event: Parameters<typeof moveWorkflowTask>[1]): void => { taskState = moveWorkflowTask(taskState, event); };
  const taskFailed = (stage: TaskFailureStage, error: unknown): void => {
    const alreadyReported = taskState.failures.includes(stage);
    moveTask({ type: "failed", stage });
    if (alreadyReported) return;
    const raw = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code : error instanceof Error ? error.name : "UNKNOWN";
    const code = deps.redact(raw).replace(/[\r\n]/g, " ").slice(0, 120);
    console.warn(`[runner] ${runId}: workflow task failed stage=${stage} code=${code}`);
  };
  const attempted = (action: TaskAction, result: TaskAttempt): void => {
    if (taskState.handovers[action] !== undefined) moveTask({ type: "attempt", action, result });
  };
  /** The claimed run's spec, once read: writeEnd reads the end's patch and the cap's rule from it. */
  let spec: WorkflowRunSpec | undefined;
  let harnessClosed = false;
  /** The raises this claim has: the rows to take in the raise entry's commit, whether any resumes the paused run, and the
   *  state the ones before it left (the kernel cap's reading, checked in arrival order). Recorded by command() as the
   *  runner delivers each row (returning at once, never blocking the delivery), then committed before the workflow runs. */
  const raising: { state?: RaiseState; takes: number[]; resumes: boolean; capUsd?: number; allowances?: RaiseData["allowances"] } = { takes: [], resumes: false };
  let takingDone = false;
  /** The pause and resume rows this claim has, in the order the runner handed them over: the newest says whether a pause
   *  is in force (with none, the journal says: `journalPaused`); each is taken in the commit that applies it (the pause
   *  entry, the resume entry, or the run's end). */
  const pausing: { kind: "pause" | "resume"; id: number }[] = [];
  /** The run was paused when this claim read its journal: its newest pause entry has no resume entry after it. */
  let journalPaused = false;
  const pauseInForce = (): boolean => (pausing.length > 0 ? pausing[pausing.length - 1]!.kind === "pause" : journalPaused);
  /** This claim, once run() has it: a raise command reads the run's raise state from its journal. */
  let claimNow: Claim | undefined;
  /** Resolves once this claim's spec is read, so a raise delivered before the workflow starts checks against its cap rule. */
  let specReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (specReady = resolve));

  /** The Harness's close, one for every caller: a pause's close and the claim's end both wait on it. */
  let closing: Promise<void> | undefined;
  /** Resolves once the claim's Harness is closed (hooks.pause). */
  let closedNow: () => void = () => {};
  const closed = new Promise<void>((resolve) => (closedNow = resolve));
  const closeHarness = async (): Promise<void> => {
    if (!harness) return;
    if (!harnessClosed) {
      harnessClosed = true;
      closing = harness.close(BACKGROUND_CONTEXT).catch((error) => taskFailed("harness_close", error)).finally(closedNow);
    }
    await closing;
  };

  /** A person's cancel, handed to the workflow's task once its Harness is open (its stop, "cancel"): pi marks the task and
   *  ends its invocation, a paused one too, then commits the cancelled outcome, so startWorkflowRevision's wait resolves
   *  and the run ends stopped with the stop row taken in its end commit. A stop that came before the Harness opened is
   *  handed over once it has (run). A task not made yet is asked again, less often each time, until it answers or the
   *  Harness closes. One still not made past the bound (stopHandOverMs) closes the Harness: the claim lets the run go as
   *  a lost claim does, and the next claim is given the stop row again. A pause the engine took while a stop is on
   *  record does not park the claim, nor does a pause the run was parked at (takePauses), so the stop's outcome or the
   *  Harness's close is what ends it. */
  const requestCancel = (): void => {
    if (taskState.handovers.cancel !== undefined || harnessClosed || !(workflows && harness && runId)) return;
    moveTask({ type: "handover", action: "cancel" });
    void handCancelOver(workflows, harness, runId);
  };
  const handCancelOver = async (on: NonNullable<typeof workflows>, opened: Harness, key: string): Promise<void> => {
    const bound = options.stopHandOverMs ?? STOP_HANDOVER_MS;
    const from = Date.now();
    for (let gap = 10; !harnessClosed; gap = Math.min(gap * 2, STOP_ASK_GAP_MS)) {
      let stopped;
      try {
        stopped = await on.stop(opened, key, "cancel", BACKGROUND_CONTEXT, "a person");
        attempted("cancel", stopped === "not-live" ? "absent" : "answered");
      } catch (error) {
        attempted("cancel", "failed");
        taskFailed("stop_handover", error);
        stopped = "not-live" as const;
      }
      if (stopped !== "not-live") return;
      if (Date.now() - from >= bound) {
        console.warn(`[runner] ${key}: its workflow's task was not made here to take a person's stop within ${bound / 1000} s; the claim lets the run go, and the next claim takes the stop`);
        await closeHarness();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, gap));
    }
  };

  /** A person's pause, handed to the workflow's task once (its stop, "pause"): the engine refuses new work at once and takes
   *  the pause when nothing it counts in flight is left. Once it has ("paused"), the Harness closes, which ends the task's
   *  invocation with the task still pending, and the loop parks the run (parkPaused). A run that ended first ("ended") is
   *  written as it ended. The stop's first call reaches the engine synchronously when its task is live here, so a step
   *  that asked waits at the engine's seam for the pause it asked for. A task not live here yet is asked again, less
   *  often each time, until it answers or the Harness closes; one still not live past the bound (stopHandOverMs) parks
   *  the run without the engine, as a claim's abort does, so the run parks instead of waiting on a pause nobody takes.
   *  Every way out of it ends in the Harness closing, which is what the steps that asked wait for (`closed`). */
  const requestPause = (): Promise<void> => {
    const asked = taskState.pause !== "clear";
    moveTask({ type: "pause_requested" });
    if (asked) return closed;
    moveTask({ type: "handover", action: "pause" });
    void handPauseOver();
    return closed;
  };
  const handPauseOver = async (): Promise<void> => {
    const bound = options.stopHandOverMs ?? STOP_HANDOVER_MS;
    const from = Date.now();
    for (let gap = 10; !harnessClosed; gap = Math.min(gap * 2, STOP_ASK_GAP_MS)) {
      if (workflows && harness && runId) {
        let stopped;
        try {
          stopped = await workflows.stop(harness, runId, "pause", BACKGROUND_CONTEXT, "a person");
          attempted("pause", stopped === "not-live" ? "absent" : "answered");
        } catch (error) {
          attempted("pause", "failed");
          taskFailed("pause_handover", error);
          stopped = "not-live" as const;
        }
        if (stopped === "paused") { moveTask({ type: "pause_taken" }); pauseTaken?.(); return; }
        if (stopped === "ended") return;
      }
      if (Date.now() - from >= bound) {
        console.warn(`[runner] ${runId}: its workflow's task was not live here to take a person's pause within ${bound / 1000} s; the run parks without it, as a lost claim stops: any work in flight is cut, and the resume's claim goes on from the journal`);
        parkWithout?.();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, gap));
    }
  };
  /** Told once the engine has taken the pause: the claim closes its Harness and parks (run). */
  let pauseTaken: (() => void) | undefined;
  /** The claim's park without the engine (its context's abort, as the cap's park), for a pause no task took (run). */
  let parkWithout: (() => void) | undefined;

  /** The run's root conversation entries, oldest first (the budget and raise entries this reads). */
  const rootEntries = async (journal: Journal, context: Context): Promise<EntryRecord[]> => {
    const out: EntryRecord[] = [];
    for (let cursor: unknown = undefined; ; ) {
      const page = await journal.scanEntries({ conversationId: ROOT_CONVERSATION_ID, order: "ascending" } as never, 500, cursor as never, context);
      out.push(...page.items);
      if (page.next === undefined) return out;
      cursor = page.next;
    }
  };

  /** One entry on the run's root, committed; `staged.run` stages the run row's patch with it (keyed to this entry, its
   *  effect), and `staged.take` the command rows it applies. The workflow task made the root; a resume finds it. */
  const append = async (journal: Journal, context: Context, kind: string, data: unknown, staged?: { run?: RunPatch; take?: readonly number[] }): Promise<void> => {
    const writes: StorageWrite[] = [];
    if (!(await journal.conversation(ROOT_CONVERSATION_ID, context))) writes.push({ type: "conversation", value: { id: ROOT_CONVERSATION_ID } } as StorageWrite);
    const id = await journal.mintId();
    writes.push({ type: "entry", value: { id, conversationId: ROOT_CONVERSATION_ID, kind, data } } as StorageWrite);
    if (staged?.run || staged?.take?.length) {
      journal.stage({ ...(staged.run ? { run: staged.run, effect: id } : {}), ...(staged.take?.length ? { take: staged.take.map((command) => ({ command, effect: id })) } : {}) });
    }
    const result = await journal.commit([writes], () => {}, context);
    if (result.kind === "refused" && result.stored === 0) throw result.refused;
  };

  /** The run's one warning of its workflow's reserved names (reservedNamesNote), a phase row on its root (HOST_PHASE): the
   *  first claim that runs it writes it, and every later claim, a resume's among them, finds it there and writes none. */
  const noteReservedNames = async (journal: Journal, context: Context, workflow: Workflow): Promise<void> => {
    const note = await reservedNamesNote(workflow);
    if (note === undefined) return;
    if (await journal.conversation(ROOT_CONVERSATION_ID, context)) {
      for (const entry of await rootEntries(journal, context)) if (entry.kind === HOST_PHASE && (entry.data as { summary?: unknown } | undefined)?.summary === note) return;
    }
    await append(journal, context, HOST_PHASE, { summary: note, at: Date.now() });
  };

  /** The run's raise history supplies the cap and pause for the kernel's check. */
  const raiseStateOf = async (journal: Journal, context: Context): Promise<RaiseState> => {
    const { budget, lastRaise } = foldCapRaiseState(await rootEntries(journal, context));
    const capUsd = budget ? budget.data.pending.cap_usd : lastRaise?.to;
    return { ...(capUsd !== undefined ? { capUsd } : {}), ...(budget ? { pause: budget.id } : {}), ...(lastRaise ? { lastRaise } : {}) };
  };

  /** Commits the raises this claim recorded (command() checked each against the cap's rule): one `agentrun.raise` entry
   *  taking their rows, which clears the run's paused words when a raise resumes the pause. Run before the workflow does, so
   *  the resumed run reads the raised cap. */
  const takeRaises = async (journal: Journal, context: Context): Promise<void> => {
    takingDone = true;
    if (raising.takes.length === 0) return;
    // The pause the raises answered: the one the newest raise was checked against (lastRaise), as the agentic loop records
    // it. A retry of a raise taken before changes nothing, so it names that raise's pause, never a pause the run stands at
    // since, which would read as answered and let the held step run into the same cap again.
    const data: RaiseData & { pause?: string } = { capUsd: raising.capUsd ?? raising.state?.capUsd ?? 0, takes: raising.takes, ...(raising.allowances ? { allowances: raising.allowances } : {}), ...(raising.state?.lastRaise?.pause ? { pause: raising.state.lastRaise.pause } : {}) };
    await append(journal, context, KINDS.raise, data, { ...(raising.resumes ? { run: { summary: null } } : {}), take: raising.takes });
  };

  /** Whether the run is paused by its journal: its newest pause entry has no resume entry after it. */
  const pausedByJournal = async (journal: Journal, context: Context): Promise<boolean> => {
    // A run that never ran has no root yet (the workflow task makes it): nothing paused it.
    if (!(await journal.conversation(ROOT_CONVERSATION_ID, context))) return false;
    let paused = false;
    for (const entry of await rootEntries(journal, context)) {
      if (entry.kind === KINDS.pause) paused = true;
      if (entry.kind === KINDS.resume) paused = false;
    }
    return paused;
  };

  /** The pause and resume rows this claim found waiting, applied before the workflow runs, as raises are: the newest
   *  decides. A pause in force (one taken now, or the journal's with no resume) parks the run again without running a
   *  step, whatever woke it (a raise, any other row), unless a person's stop is on record; a resume is taken in a resume
   *  entry, which clears the paused words, and the workflow goes on from its journal. True when the run parks. */
  const takePauses = async (claim: Claim, journal: Journal, context: Context): Promise<boolean> => {
    const rows = pausing.splice(0);
    // Only a run coming back from parked can be paused by its journal: a fresh run with no pause or resume row is not read.
    if (rows.length === 0 && claim.from !== "parked") return false;
    journalPaused = await pausedByJournal(journal, context);
    const take = rows.map((row) => row.id);
    const inForce = rows.length > 0 ? rows[rows.length - 1]!.kind === "pause" : journalPaused;
    if (inForce && stop.snapshot.reason?.kind === "command") {
      // A person's stop (the claim's first delivery hands it over before this) ends the run, never parks it again: parked,
      // its row would stay untaken and wake the run at the runner's next poll, and every claim would write one more pause
      // entry. The pause stays in force, so no step sends anything while the stop's cancel ends the workflow's task, and
      // the rows are taken in the stopped end's commit.
      pausing.unshift(...rows);
      journalPaused = true;
      return false;
    }
    if (inForce) {
      // Written each time, so the run's row goes back to parked in the pause's words whatever woke it (the claim made it
      // running, and the runner's release keeps the state the loop committed).
      await append(journal, context, KINDS.pause, { takes: take }, { run: { state: "parked", summary: PAUSED_WORDS }, ...(take.length > 0 ? { take } : {}) });
      journalPaused = true;
      return true;
    }
    if (take.length > 0) await append(journal, context, KINDS.resume, { takes: take }, { ...(journalPaused ? { run: { summary: null } } : {}), take });
    journalPaused = false;
    return false;
  };

  /** The engine took a pause this claim handed it (hooks.pause): the run parks in a pause entry taking the rows that asked
   *  for it, in the pause's words, and the claim is let go. A resume's claim goes on from the journal: the work in flight
   *  finished and committed, and the steps that waited were never sent. A row after the newest pause (a resume that came
   *  while the engine waited for its work in flight) is left untaken: it wakes the parked run, and its claim applies it. */
  async function parkPaused(claim: Claim): Promise<LoopEnd> {
    const through = pausing.map((row) => row.kind).lastIndexOf("pause");
    const take = pausing.splice(0, through + 1).map((row) => row.id);
    await append(deps.journal(claim), BACKGROUND_CONTEXT, KINDS.pause, { takes: take }, { run: { state: "parked", summary: PAUSED_WORDS }, take });
    return { state: "parked" };
  }

  /** The end's cost and metrics from the spec, bounded as the adapter loop's (END_PATCH_MS): late or failing, the end
   *  says both are unknown (END_PATCH_UNKNOWN), and its runner reads the cost again after the end (end-repair.ts). The
   *  spec's patch is its cost alone (workflow-spec.ts endPatchOf), so only the cost is read again. */
  const endPatchOf = async (spec: WorkflowRunSpec, data: EndData): Promise<Pick<EndData, "costUsd" | "costUpperBound" | "keyMetered" | "metrics"> & { readonly repair?: EndRepair }> => {
    if (!spec.endPatch) return {};
    const repair: EndRepair = { cost: true, metrics: false };
    const endPatch = spec.endPatch;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => (timer = setTimeout(() => resolve("late"), END_PATCH_MS)));
    try {
      // A read that fails is read again within the same bound (loop.ts readAgain), as the adapter loop's cost: the stored
      // cost is every reader's answer for the ended run, so a null there stays only when no read could be made.
      const patch = await readAgain(() => endPatch(data), late, (error, tries, last) => {
        // Cut of every secret the runner holds (LoopDeps.redact): an error's text may echo one.
        const text = (error as Error)?.message ?? String(error);
        const cut = deps.redact(text);
        console.warn(last ? `[runner] ${runId}: its end's patch failed ${tries} times, last: ${cut}; the end is written with its cost and metrics unknown` : `[runner] ${runId}: its end's patch failed: ${cut}; read again`);
      });
      if (patch === "late") {
        console.warn(`[runner] ${runId}: its end's patch gave no answer within ${END_PATCH_MS / 1000} s; the end is written with its cost and metrics unknown`);
        return { ...END_PATCH_UNKNOWN, repair };
      }
      if (patch === "failed") return { ...END_PATCH_UNKNOWN, repair };
      return patch ?? {};
    } finally {
      clearTimeout(timer);
    }
  };

  async function run(claim: Claim): Promise<LoopEnd> {
    runId = claim.runId;
    const claimedAt = Date.now();
    try {
    // A step the cap holds parks the run: `park` keeps the refusal and aborts this controller, which ends the held step's
    // wait (its node's signal) and the workflow's invocation, leaving the task pending for a later claim; the loop then
    // writes the run parked instead of interrupted. The claim's own signal (a lost claim, a shutdown) aborts it too.
    const parkController = new AbortController();
    parkWithout = () => parkController.abort();
    let heldRefusal: CapRefusal | undefined;
    let codeFailed: { readonly code: CodeNodeEndCode; readonly words: string } | undefined;
    const context = withAbortSignal(AbortSignal.any([deps.signal, parkController.signal]), BACKGROUND_CONTEXT);
    spec = await specOf(claim, { redact: deps.redact, journal: () => deps.journal(claim), signal: deps.signal, ...(deps.handBack ? { handBack: deps.handBack } : {}) });
    claimNow = claim;
    specReady();
    // The run's trace, from its claim's start, once its spec says what the run is of and the routes its requests take.
    trace = await claimTrace(options, claimedAt);
    const { agent, caller, ...route } = spec.trace ?? {};
    trace?.known({ runId: claim.runId, ...tracedOwner({ agent, caller }, deps.redact), harness: WORKFLOW_HARNESS, ...route });
    const revision = { id: spec.revisionId, kind: "workflow" as const, body: { workflow: spec.workflow, tools: [...spec.tools] } };

    // The claim's first delivery hands over any raises that woke a parked run: take them before the workflow runs, so the
    // resumed run reads the raised cap and the run's row no longer shows the budget pause.
    await (deps.delivered ?? Promise.resolve());
    await takeRaises(deps.journal(claim), BACKGROUND_CONTEXT);
    // A paused run (or one a pause row woke) parks again here, before any step runs; a resume goes on.
    if (await takePauses(claim, deps.journal(claim), BACKGROUND_CONTEXT)) return { state: "parked" };
    // Paused at its cap by its journal, and no raise of this claim resumed it (each refused, or a retry of one before): its
    // pause stands, its budget entry unanswered, so it parks again on that entry with nothing written, before any step
    // runs. Run, the held step would meet the same cap and write a second budget entry at it. Whatever the row said at the
    // claim: a woken claim lost before its release leaves the row running with the pause unanswered. A person's stop goes
    // on to end the run. A run whose root is not made yet (its first claim) has no pause to read, and a run with no cap
    // never wrote a budget entry: neither is read.
    const paused = async (journal: Journal): Promise<boolean> =>
      Boolean(await journal.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)) && (await raiseStateOf(journal, BACKGROUND_CONTEXT)).pause !== undefined;
    if (spec?.cap !== undefined && !raising.resumes && stop.snapshot.reason === undefined && (await paused(deps.journal(claim)))) {
      return { state: "parked", again: true };
    }
    // The workflow runs now: one with reserved names runs as stored, and the run says so once.
    await noteReservedNames(deps.journal(claim), BACKGROUND_CONTEXT, spec.workflow);

    const hooks: WorkflowHostHooks = {
      park: (refusal) => { heldRefusal ??= refusal; parkController.abort(); },
      paused: pauseInForce,
      pause: requestPause,
      codeNodeFailed: (code, words) => { codeFailed ??= { code, words }; },
      ...(trace ? { trace } : {}),
    };
    const { extensions, host } = spec.build(hooks);
    workflows = (options.workflowsOf ?? createWorkflowExtension)(host);
    const registry = createRegistry();
    for (const extension of extensions) registry.install(extension);
    registry.install(workflows.extension);
    harness = await Harness.open(deps.journal(claim), { models: spec.models, registry, onReport: () => {}, ...(spec.restartLimit !== undefined ? { settings: { restartLimit: spec.restartLimit } } : {}) }, context);
    harnessClosed = false;
    // The run's model booking lives on the Harness (the journal's sessions), so it is wired now, before the workflow's
    // first model request goes through the proxy. A resume rebuilds it on the reopened Harness.
    await spec.harnessReady?.(harness, context);

    // A cancel the runner handed over before the Harness opened: take it now the workflow is about to run.
    if (stop.snapshot.reason?.kind === "command") requestCancel();

    // The engine took this claim's pause: the task stays pending, so its wait never answers; the claim closes its Harness
    // and parks paused, unless a stop is on record by then (below).
    const pausedHere = new Promise<"paused">((resolve) => { pauseTaken = () => resolve("paused"); });
    let outcome;
    try {
      const running = startWorkflowRevision({
        harness, workflows, context,
        run: { runId: claim.runId, agentId: spec.agentId, revision },
        input: spec.input, tools: spec.tools,
      });
      // Its wait ends once the Harness closes; a paused claim is no longer waiting on it.
      running.catch(() => undefined);
      let ran = await Promise.race([running, pausedHere]);
      if (ran === "paused") {
        // Its model requests booked first, as the end's are: one that answered just before the engine took the pause may
        // still be booking, and closing the Harness under it would leave its booking to the resume's claim.
        await spec.settle?.().catch((error) => taskFailed("settle", error));
        // A stop on record by now, whether it came before the engine took the pause or while the bookings settled, ends
        // the run instead: a person's stop through the task's outcome (its cancel ends the paused task), a lost claim or a
        // shutdown through the Harness's close. Parked, a person's stop would be left untaken for another claim.
        if (stop.snapshot.reason === undefined) {
          await closeHarness();
          return await parkPaused(claim);
        }
        ran = await running;
      }
      outcome = ran;
    } catch (error) {
      await closeHarness();
      // A pause handed to the workflow whose run stopped short of it (no task took it within the hand-over's bound, the
      // claim lost meanwhile, the Session failed): it parks paused all the same, and the resume's claim goes on from the
      // journal (a refusal the same step met waits for the resume's claim to meet again). Not with a person's stop on
      // record (its cancel not taken within its bound): the claim lets the run go, and the next claim takes the stop.
      if (taskState.pause !== "clear" && stop.snapshot.reason?.kind !== "command") return await parkPaused(claim);
      if (heldRefusal) return await parkAtCap(claim, heldRefusal);
      // The Session failed at a storage error, or the claim's context aborted (a lost claim, a shutdown): nothing more is
      // written, and the next claim resumes the workflow from its journal.
      void error;
      return { state: "interrupted" };
    }

    // The task is terminal. Its model requests booked (a stopped one books once its provider's side ends, after the node
    // let go of it), close the Harness, then read the run's view from its journal and write the end, both on a fresh
    // journal of the same claim (the Harness closed its own).
    await spec.settle?.().catch((error) => taskFailed("settle", error));
    await closeHarness();
    const endJournal = deps.journal(claim);
    // A person stopped or cancelled: the run ends stopped whatever the workflow's own outcome (its last node may have
    // completed as the stop landed, since the engine cancels by aborting the task), in the words and the outcome that say
    // which (stopEnd), with the stop row taken in the end commit. A workflow run is never reopened, either way.
    if (stop.snapshot.reason?.kind === "command") return await writeEnd(endJournal, context, stopEnd(stop.snapshot.reason.cancel));
    const carry = await workflowCarry({ runId: claim.runId, storage: endJournal, revision }, outcome, { context });
    // A run failed where a code node stopped short of an outcome ends in that node's words: which step, and which limit
    // stopped it. A run that went on past one (a map that collects its items' failures) ends as its workflow did.
    if (carry.state === "failed" && codeFailed !== undefined) return await writeEnd(endJournal, context, { state: "failed", summary: codeNodeEnd(codeFailed.code, codeFailed.words) });
    // A completed run's output, read as main's server read it once the workflow completed (runs.ts workflowEnd:
    // readWorkflowRun's `output`, null when it has none), kept on its end for result.output.
    if (carry.state === "completed") {
      const { output } = await readWorkflowRun({ runId: claim.runId, storage: endJournal, revision }, { context });
      return await writeEnd(endJournal, context, { ...carry, output: output ?? null });
    }
    // An escalated run's review, as main's server kept it (runs.ts): the escalation's kind, the escalate node's label (else
    // the node it escalated at), and its summary (else the run's), kept on its end for the run's `review`.
    if (carry.state === "escalated") {
      const { escalation, escalatedAt } = await readWorkflowRun({ runId: claim.runId, storage: endJournal, revision }, { context });
      return await writeEnd(endJournal, context, { ...carry, review: { kind: escalation?.kind ?? null, node: escalation?.label ?? escalatedAt?.label ?? null, reason: escalation?.summary ?? carry.summary } });
    }
    return await writeEnd(endJournal, context, carry);
    } finally {
      // The claim is done however it ended (ended, stopped, failed, parked, interrupted): its Harness is closed (once: every
      // path closed it already but a throw before the workflow ran), which is what a step that asked for a pause waits
      // for (hooks.pause), and the spec's per-claim resources go, the model proxies it started. A parked or resumed run
      // starts fresh ones on its next claim.
      await closeHarness();
      await spec?.release?.().catch((error) => taskFailed("release", error));
    }
  }

  /** A step's spend cap held it: the run parks with the cap's pending budget (an `agentrun.budget` entry, the run's row in
   *  the cap's words), or fails when no raise could fix it (parkOf). A later claim's raise resumes the workflow. A run with
   *  no dollar cap (no cap rule) refused for good, at its limit on free-model requests, fails the same way, in the
   *  refusal's words: handed back for another claim, it would meet the same refusal again. */
  async function parkAtCap(claim: Claim, refusal: CapRefusal): Promise<LoopEnd> {
    const journal = deps.journal(claim);
    const parked = spec?.cap ? spec.cap.park(refusal) : spec && refusal.forGood ? { outcome: "failed" as const, error: refusal.message } : undefined;
    if (!parked) return { state: "interrupted" };
    if (parked.outcome === "failed") return await writeEnd(journal, BACKGROUND_CONTEXT, { state: "failed", summary: parked.error });
    // A workflow's pause names the node whose step waits at the cap (null when it is not known), as its pending budget shows.
    const budget: BudgetData = { pending: parked.pending, words: parked.words, node: refusal.node ?? null };
    await append(journal, BACKGROUND_CONTEXT, KINDS.budget, budget, { run: { state: "parked", summary: parked.words } });
    return { state: "parked" };
  }

  type Carry = { state: "completed" | "failed" | "stopped" | "escalated"; summary: string; output?: unknown; review?: EndReview; outcome?: "stopped" | "cancelled" };
  const endOf = (carry: Carry) => {
    const state: EndData["state"] = carry.state === "failed" ? "failed" : carry.state === "stopped" ? "stopped" : "ended";
    const outcome: RunOutcome | undefined = carry.state === "escalated" ? "escalated" : carry.state === "stopped" ? carry.outcome : undefined;
    const base: EndData = { state, summary: carry.summary, ...(outcome ? { outcome } : {}), ...(carry.output !== undefined ? { output: carry.output } : {}), ...(carry.review ? { review: carry.review } : {}) };
    return { state, outcome, base };
  };

  async function writeEnd(journal: Journal, context: Context, ended: Carry): Promise<LoopEnd> {
    const patch = await endPatchOf(spec!, endOf(ended).base);
    // A person's stop that came while the end waited on its patch (up to END_PATCH_MS on a busy store) is this end's, as a
    // stop before it is: the run ends stopped whatever the workflow's own outcome, never completed with the stop taken.
    const carry: Carry = stop.snapshot.reason?.kind === "command" && ended.state !== "stopped" ? stopEnd(stop.snapshot.reason.cancel) : ended;
    const { state, outcome, base } = endOf(carry);
    // Its mark (EndData.keyMetered) with the cost it was read with, never beside a cost written unknown for want of a read.
    // A workflow's stop is final, a person's too, so it keeps its mark as any final close does (metrics.ts endCloseOf).
    const kept = patch.costUsd !== undefined && patch.keyMetered && !patch.repair
      ? endCloseOf({ costUsd: patch.costUsd, costUpperBound: patch.costUpperBound === true, keyMetered: patch.keyMetered, unmarked: (patch as { readonly unmarked?: EndCost }).unmarked }, base, "workflow")
      : undefined;
    const cost = kept ?? { costUsd: patch.costUsd, costUpperBound: patch.costUpperBound };
    const data: EndData = { ...base, ...(patch.costUsd !== undefined ? { costUsd: cost.costUsd, ...(cost.costUpperBound ? { costUpperBound: true } : {}), ...(kept?.keyMetered ? { keyMetered: kept.keyMetered } : {}) } : {}), ...(patch.metrics !== undefined ? { metrics: patch.metrics } : {}), ...(patch.repair?.cost === true && patch.costUsd === null ? { costUnread: true as const } : {}) };
    // An end written with its cost unknown for want of an answer: its runner reads it again (end-repair.ts), its repair's
    // mark pending in the end's own commit (RunPatch.endRepair).
    const repair = patch.repair && data.costUsd === null ? patch.repair : undefined;
    const runPatch: RunPatch = {
      ...(repair && claimNow ? { endRepair: { runner: claimNow.runner, cost: repair.cost, metrics: repair.metrics, forMs: endRepairMs() } } : {}),
      state, summary: carry.summary,
      ...(outcome !== undefined ? { outcome } : {}),
      ...(data.costUsd !== undefined ? { costUsd: data.costUsd, costUpperBound: data.costUpperBound === true } : {}),
      ...(data.metrics !== undefined ? { metrics: data.metrics } : {}),
    };
    // The stop row, and any pause or resume rows the run ended before applying (a pause after its last step): taken here.
    const take = [...(stop.snapshot.reason?.kind === "command" ? [stop.snapshot.reason.commandId] : []), ...pausing.splice(0).map((row) => row.id)];
    await append(journal, context, KINDS.end, data, { run: runPatch, ...(take.length > 0 ? { take } : {}) });
    await spec?.ended?.().catch(() => undefined);
    const endRepair = repair ? { endRepair: repair } : {};
    return state === "failed" ? { state: "failed", error: { code: "workflow-failed", message: carry.summary }, ...endRepair } : { state, ...endRepair };
  }

  return {
    start(claim) {
      // The claim's trace ends with it: every span still open ends, and the claim's failure is its run's span's.
      const finished = endingTrace(() => trace, run(claim)).finally(() => (trace = undefined));
      stop.move({ type: "attach", settled: finished });
      return finished;
    },
    async command(command: Command): Promise<CommandOutcome> {
      // A pause or resume is recorded at once (never blocking the delivery): one before the workflow runs is applied
      // there (takePauses), one after it by the host's next model request or decision (hooks.paused), and taken in the
      // commit that applies it.
      if (command.kind === "pause" || command.kind === "resume") {
        pausing.push({ kind: command.kind, id: command.id });
        return { taken: true };
      }
      if (command.kind !== "raise") return { refused: "a workflow run takes no messages or answers" };
      // A raise is checked and recorded here, at once (never blocking the runner's delivery), and committed before the
      // workflow runs (takeRaises); one that comes after that waits for the run's next claim. Checked by the cap's rule
      // against the state the raises before it left, so raises taken together resume the run once, at the latest cap.
      await ready;
      if (takingDone) return { later: "the raise waits for the run's next claim" };
      const check = spec?.cap?.checkRaise;
      if (!check) return { refused: "This run has no cap to raise: a cap is named when a run starts." };
      raising.state ??= await raiseStateOf(deps.journal(claimNow!), BACKGROUND_CONTEXT);
      const usd = (command.body as { capUsd?: unknown } | null)?.capUsd;
      const answer = check(raising.state, typeof usd === "number" ? usd : Number.NaN);
      if (answer.refused !== undefined) return { refused: answer.refused };
      raising.takes.push(command.id);
      if ("raised" in answer && answer.raised) {
        raising.resumes ||= answer.resumes;
        raising.capUsd = usd as number;
        // A raise of the run's budgets carries them whole: its allowances, when it names any, hold with its cap.
        raising.allowances = raisedAllowancesOf(command.body) ?? raising.allowances;
        raising.state = { ...raising.state, capUsd: usd as number, lastRaise: { to: usd as number, ...(raising.state.pause ? { pause: raising.state.pause } : {}) } };
      }
      return { taken: true };
    },
    async stop(reason: StopReason): Promise<void> {
      // The first reason owns the end. Each arriving reason still asks for cancellation or close.
      stop.move({ type: "stop", reason });
      if (reason.kind === "command") {
        // The run ends stopped when the cancel lands; requestCancel asks until the task is made, so a stop that beat the
        // task's creation still takes. One that beat the Harness's open is handed over once it has (run).
        requestCancel();
      } else {
        // A lost claim or a shutdown: wind the run down where it can resume. The claim's signal aborts the in-flight work;
        // closing the Harness ends the task invocation, which stays pending for the next claim.
        await closeHarness();
      }
      const { settled: finished } = stop.snapshot;
      await finished?.catch(() => undefined);
    },
  };
}
