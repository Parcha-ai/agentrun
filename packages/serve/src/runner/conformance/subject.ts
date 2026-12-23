// What a harness hands the conformance suite (kernel page: "One conformance suite proves every adapter durable"). The
// suite owns the store, the runners, the tools, the crash and the checks; a harness brings loops whose model plays the
// suite's script through the kernel, and the kernel's two hook points. Its journal is read with the kernel's one reader
// (runner/journal-reader.ts), the same for every harness.
import type { Context } from "@earendil-works/chord/context";
import type { CallRecord } from "../journal-reader.js";
import type { EndOfRunTurn, Journal, LoopFactory } from "../loop-contract.js";

/** One step of the model's script: call a tool, say a text, or say the text of the last steer it was given. */
export type ScriptStep =
  | { readonly call: ToolName | MetaToolName; readonly args?: Record<string, unknown> }
  /** `cut`: the model stops at its output limit as it says it (stopReason "length"): the text is unfinished. */
  | { readonly say: string; readonly cut?: true }
  | { readonly sayLastSteer: true }
  /** Says the newest tool result the model was given (a denied call's refusal among them), whole. */
  | { readonly sayLastResult: true };

/** The suite's tools. effect changes something outside the run; read does not; slow runs until the suite lets it go
 *  (or its signal is aborted); asked is one the gate asks a person about. */
export type ToolName = "effect" | "read" | "slow" | "asked";
/** The host's tools over the suite's (runner/meta-tools.ts), which the adapter loop gives every session beside them. */
export type MetaToolName = "tools_search" | "tools_call" | "codemode";

export interface SuiteTool {
  readonly name: string;
  /** May run again after a crash: it changes nothing outside the run. */
  readonly replaySafe: boolean;
  /** The gate asks a person before it runs: the run parks. */
  readonly ask: boolean;
  /** Runs the tool. `signal`: the turn's (a stop or a lost claim aborts it). */
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}

export interface ToolCall {
  readonly callId: string;
  readonly tool: ToolName;
  readonly args: Record<string, unknown>;
}

/** The kernel's two points in the rule every edge follows (intent, flush, route, result). Both are awaited. A hook that
 *  throws is a fault in the task (the process lives on): the kernel's restart rule decides what happens next, and a
 *  call that is not replay-safe never runs again. */
export interface KernelHooks {
  /** Just before journal.intent(call). */
  beforeIntent(call: ToolCall): Promise<void>;
  /** After route() returned, just before journal.result(call, result). */
  beforeResult(call: ToolCall, result: unknown): Promise<void>;
  /** A paid request answered, just before its booking (the adapter loop's model port). */
  beforeBooking?(): Promise<void>;
  /** The adapter loop waits for its session's paid requests to be booked (bookingsSettled, with one still unbooked). */
  awaitingBookings?(): void;
  /** A message taken mid-turn was sent as a turn of its own (the adapter loop's sendAfterTurn): the session holds it, and
   *  the commit that records it and takes its row has not run yet. */
  afterMessageSent?(): Promise<void>;
  /** A message steered into the turn in flight was placed (the session holds it under the row's request id), and the
   *  commit that takes its row has not run yet: a CLI's waits for its model to take it (the adapter loop's steerCli). */
  afterSteerPlaced?(): Promise<void>;
}

export interface ConformanceSetup {
  readonly script: readonly ScriptStep[];
  readonly tools: Readonly<Record<string, SuiteTool>>;
  readonly hooks: KernelHooks;
  /** The run's agent, for the subject's spec to name (AdapterRunSpec.agentId): the end-of-run step is asked with it. */
  readonly agentId?: string;
  /** The run's end-of-run step, for the subject's spec to carry (AdapterRunSpec.endOfRun), where every run's step comes
   *  from: a loop's deps carry none. */
  readonly endOfRun?: EndOfRunTurn;
  /** Called with each message the subject's model is handed, when the subject can see it (a stand-in's fake reports what
   *  it consumed and at what priority): for a case's failure message to name, never asserted on. */
  readonly received?: (message: { readonly text: string; readonly priority?: string }) => void;
}

export type ConformanceCase =
  | "crash-before-intent"
  | "crash-after-intent"
  | "crash-before-intent-process"
  | "crash-after-intent-process"
  | "stalled-past-lease-process"
  | "replay-safe-rerun"
  | "steer-mid-turn"
  | "message-mid-turn-kept"
  | "messages-waiting-together"
  | "message-resent-after-crash"
  | "steer-placed-crash"
  | "cancel-ends-for-good"
  | "cancel-parked"
  | "deny-note"
  | "steer-origin"
  | "stop-ends-turn"
  | "park-on-ask"
  | "approval-names-its-call"
  | "approval-double-click"
  | "approval-race"
  | "message-never-answers"
  | "end-of-run-answer"
  | "fault-effects-once"
  | "fault-restarts-bounded"
  | "length-ends-completed"
  | "length-mid-run"
  | "meta-search"
  | "meta-call-park"
  | "meta-call-deny"
  | "meta-codemode-park"
  | "meta-codemode-stop"
  | "meta-codemode-crash";

export interface ConformanceSubject {
  /** The harness's name, as the suite's tests are titled. */
  readonly name: string;
  /** Loops for runs whose model plays `setup.script`, calling `setup.tools` through the kernel with `setup.hooks`. */
  createLoop(setup: ConformanceSetup): LoopFactory;
  /** Where a runner process finds this subject (an importable module and its export), for the cases whose crash is a real
   *  process's death. Without it those cases are skipped, saying so. */
  readonly process?: { readonly module: string; readonly export: string };
  /** The facts its adapter declares (AdapterFacts), the cases they rule out derived from them (harness.ts, `factsRuleOut`):
   *  a fact the adapter changes moves its cases with it, never a list kept by hand. */
  readonly facts?: { readonly id: string; readonly steer: boolean; readonly rerunsStarted?: false; readonly recoversCutAnswers?: number; readonly ownCodemode?: true; readonly ownToolSearch?: true };
  /** For a harness whose facts give it a code mode of its own: whether it runs the subject's sessions' scripts there, its
   *  adapter's `ownCodemode` for the subject's model (Codex's runs on a code-mode model only). False: the host's codemode
   *  is offered, and its cases run. Absent: the facts say alone. */
  readonly ownCodemode?: boolean;
  /** True for a harness whose run keeps a CLI's record (the loop writes a steer's entry, and takes its row, once the model
   *  took it): a runner can be lost between the steer's placement and that take, so steer-placed-crash runs for it whatever
   *  its rerunsStarted says. */
  readonly cliRecord?: true;
  /** False for a loop that gives its sessions no tools_search, tools_call or codemode (they are the adapter loop's,
   *  runner/meta-tools.ts): their cases are skipped, saying so. */
  readonly metaTools?: false;
  /** Cases this harness cannot model yet, each with why: reported as skipped with that reason, never as passed. */
  readonly unsupported?: Partial<Record<ConformanceCase, string>>;
  /** How the suite reads this subject's calls, when they are not the kernel's call records: a workflow's calls are the DSL
   *  engine's effect records (agentrun.effects), which the kernel's one reader (callsOf) passes over. Reads them from the
   *  run's journal. Absent: the kernel's one reader. */
  readCalls?(journal: Journal, context: Context): Promise<CallRecord[]>;
}
