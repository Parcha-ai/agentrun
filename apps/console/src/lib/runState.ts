import { when } from "./format";
import type { Run, RunMachine, RunState, RunStatus } from "./v2";

export type Tone = "active" | "success" | "warning" | "error" | "muted";
export type MessageMode = "steer" | "answer" | "follow_up";
/** The server's `features.messages` (GET /v2/capabilities): which modes it takes. */
export type MessageFeatures = { steer: boolean; answer: boolean; follow_up: boolean; steer_workflow_runs: boolean };
/** Whether a harness steers mid-turn: the server's own `capabilities.harnesses[].steer` when it says, and otherwise pi
 *  alone (serve's harness table: each entry's steer). An unnamed harness is the default, pi. On one that does not, a message to a working run
 *  waits for the turn's end: the server answers `follow_up`, so the console offers that, not a steer. */
export function harnessSteers(harness: string | undefined, harnesses: { id: string; available?: boolean; steer?: boolean }[]): boolean {
  const id = harness ?? "pi";
  const said = harnesses.find((h) => h.id === id)?.steer;
  return typeof said === "boolean" ? said : id === "pi";
}

/** For views that show a run's status but send it no message. */
export const NO_MESSAGES: MessageFeatures = { steer: false, answer: false, follow_up: false, steer_workflow_runs: false };

export type RunView = {
  label: string;
  tone: Tone;
  /** The server is moving it: queued, working, or working with no live turn (relaunched on its own after a restart). */
  live: boolean;
  /** It waits for a person: an `ask_person` question (input required) or a stopped turn. */
  needsYou: boolean;
  final: boolean;
  canStop: boolean;
  canCancel: boolean;
  canMessage: boolean;
  messageMode: MessageMode | null;
};

const FINAL = new Set<RunStatus>(["completed", "failed", "cancelled"]);

/** The mode `POST /v2/runs/{id}/messages` takes for a run, by the contract's table: `steer` while queued or working with a
 *  live turn, `answer` when it waits on a question, `follow_up` after a stop, while parked (working, idle) or once
 *  completed; none once failed or cancelled. A mode the server turned off is not offered; a workflow run only steers,
 *  and only where `steer_workflow_runs` is on. */
function modeFor(status: RunStatus, state: RunState, kind: Run["kind"], on: MessageFeatures, steers: boolean): MessageMode | null {
  const midTurn = status === "queued" || (status === "working" && state === "working");
  const mode: MessageMode | null =
    // A harness that does not steer mid-turn takes the message after the turn: the server answers follow_up.
    midTurn ? (steers || kind === "workflow" ? "steer" : "follow_up")
    : status === "input_required" && state === "waiting" ? "answer"
    : status === "input_required" || status === "working" || status === "completed" ? "follow_up"
    : null;
  if (!mode || !on[mode]) return null;
  if (kind === "workflow") return mode === "steer" && on.steer_workflow_runs ? mode : null;
  return mode;
}

/** A run that ended escalated: /v2 says `failed`, and its error's code says `escalated` (a person takes it from here). */
export const isEscalated = (status: RunStatus, error?: { code: string } | null) => status === "failed" && error?.code === "escalated";

/** A workflow run that completed escalated: it waits for a person to review it (its `review`), never reads as done. */
export const needsReview = (status: RunStatus, review?: unknown) => status === "completed" && !!review;

/** How the console shows a run: serve's status and state, by its contract table and its guards (runs.ts message, stop,
 *  cancel). Stopped (input_required, idle), input required (input_required, waiting) and cancelled stay distinct, and so
 *  does a run that ended escalated (`error`'s code), which reads Escalated, never Failed, and a completed run with a
 *  `review`, which reads Needs review, never Completed. A queued run whose desktop or phone is starting (the run read's
 *  `computer`: the run's claim makes it before the agent starts) reads Starting, never Queued: it isn't waiting in line.
 *  An agentic run working with no live turn (working, idle) reads Between turns, never Working: nothing runs until its
 *  next turn. */
export function runState(status: RunStatus, state: RunState, kind: Run["kind"], messages: MessageFeatures, steers: boolean, error?: { code: string } | null, review?: unknown, computer?: Pick<RunMachine, "kind" | "state"> | null): RunView {
  const final = FINAL.has(status);
  const agentic = kind === "agentic";
  const escalated = isEscalated(status, error);
  const reviewing = needsReview(status, review);
  const starting = status === "queued" && computer?.state === "starting" && (computer.kind === "desktop" || computer.kind === "phone");
  const label =
    escalated ? "Escalated"
    : reviewing ? "Needs review"
    : starting ? "Starting"
    : status === "input_required" ? (state === "waiting" ? "Input required" : "Stopped")
    // An agentic run working with no live turn: a pane between its person's turns, or a run its server relaunched that
    // starts its next. A workflow run takes no turns: its nodes are its work.
    : agentic && status === "working" && state === "idle" ? "Between turns"
    : { queued: "Queued", working: "Working", completed: "Completed", failed: "Failed", cancelled: "Cancelled", paused: "Paused" }[status];
  const tone: Tone =
    escalated || reviewing ? "warning"
    : status === "completed" ? "success" : status === "failed" ? "error" : status === "cancelled" ? "muted"
    : status === "input_required" || status === "paused" ? "warning" : "active";
  const messageMode = modeFor(status, state, kind, messages, steers);
  return {
    label,
    tone,
    live: status === "queued" || status === "working",
    needsYou: status === "input_required",
    final,
    canStop: agentic && status === "working" && state === "working",
    canCancel: !final,
    canMessage: messageMode !== null,
    messageMode,
  };
}

/** Why a queued run has not started, from its read's `queued_for` (sent by a backend that holds a start, never by
 *  serve): the badge's label and the Report tab's words, or null for a run nothing holds. */
export function heldStart(run: Pick<Run, "status" | "queued_for">): { label: string; title: string; note: string } | null {
  const held = run.status === "queued" ? run.queued_for : null;
  if (!held) return null;
  return {
    label: "Usage limit",
    title: "Waiting for the usage limit",
    note: `The usage limit holds its start until ${when(held.retry_at)}, then it starts on its own. Nothing is charged while it waits.`,
  };
}

/** How long past its `retry_at` a held run is read again: the backend tries the start then, and a start it holds again
 *  reads a later `retry_at`, with the run's status and state unchanged, so no timeline page moves it. */
export const HELD_REREAD_SLACK_MS = 15_000;

/** In how many milliseconds to read a held queued run again (its `queued_for.retry_at` plus the slack, at once when that
 *  has passed), or null for a run nothing holds. A read that finds it held still, at the same time, waits the slack
 *  again. */
export function heldRereadIn(run: Pick<Run, "status" | "queued_for"> | null, now: number): number | null {
  const retryAt = run?.status === "queued" ? Date.parse(run.queued_for?.retry_at ?? "") : NaN;
  return Number.isNaN(retryAt) ? null : Math.max(retryAt - now, 0) + HELD_REREAD_SLACK_MS;
}
