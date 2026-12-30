import { isPersonWaitStatus, isQueuedOrWorking, isTerminalStatus } from "./run-status";
import type { Run, RunMachine, RunState, RunStatus } from "./v2";
import { isPast, missedWakeOf, missedWords, sleepWords, stuckWakeOf, type Wakes, wakeOf } from "./wake";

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

/** What a run came to, for the icon beside its word. */
export type RunCause = "asks" | "failed" | "broke_off" | "login" | "goes_on" | "not_woken" | "team_waits" | "escalated" | "review" | "ended" | "between" | "stopped" | "queued" | "starting" | "working" | "cancelled" | "paused";
/** The word a person reads for it: an agent works, rests, or needs somebody. One whose turn failed or broke off rests too
 *  while a wake of its own opens it again (`goes_on`): nobody has to act. A turn that ended is a rest, whatever ended
 *  it, for a message or a wake goes on from there. Only what is none of the three keeps a word of its own. */
export const CAUSE_WORDS: Record<RunCause, string> = {
  asks: "Needs you", failed: "Needs you", broke_off: "Needs you", login: "Needs you", not_woken: "Needs you", team_waits: "Needs you", escalated: "Needs you", review: "Needs you",
  ended: "Resting", between: "Resting", stopped: "Resting", goes_on: "Resting",
  working: "Working", queued: "Working", starting: "Working", cancelled: "Resting", paused: "Needs you",
};

export type RunView = {
  cause: RunCause;
  /** CAUSE_WORDS of `cause`. */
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
 *  cancel), and the word for it (CAUSE_WORDS). The run read calls the computer of every queued run starting, also while
 *  the run waits for a place: `starting` says that a queued run has a desktop or a phone, no more. An agentic
 *  run working with no live turn (working, idle) rests: nothing runs until its next turn. */
export function runState(status: RunStatus, state: RunState, kind: Run["kind"], messages: MessageFeatures, steers: boolean, error?: { code: string } | null, review?: unknown, computer?: Pick<RunMachine, "kind" | "state"> | null, pending?: Run["pending"], wakes: Wakes = {}): RunView {
  const final = isTerminalStatus(status);
  const agentic = kind === "agentic";
  const escalated = isEscalated(status, error);
  const reviewing = needsReview(status, review);
  const starting = status === "queued" && computer?.state === "starting" && (computer.kind === "desktop" || computer.kind === "phone");
  const cause: RunCause =
    escalated ? "escalated"
    : reviewing ? "review"
    : status !== "completed" && wakeOf({ status, error, review, pending, wake: wakes.wake }) ? "goes_on"
    : status === "completed" && !wakes.archived_at && (wakes.team?.waiting ?? 0) > 0 ? "team_waits"
    : stuckWakeOf({ status, error, review, pending, ...wakes }) ? "not_woken"
    : starting ? "starting"
    : status === "input_required" ? (state === "waiting" ? "asks" : pending?.kind === "stopped" ? (pending.broke_off ? "broke_off" : pending.reason ? "login" : "stopped") : pending ? "asks" : "stopped")
    // An agentic run working with no live turn: a pane between its person's turns, or a run its server relaunched that
    // starts its next. A workflow run takes no turns: its nodes are its work.
    : agentic && status === "working" && state === "idle" ? "between"
    : status === "completed" ? "ended" : status;
  const label = CAUSE_WORDS[cause];
  const tone: Tone = cause === "failed" || cause === "broke_off" ? "error" : label === "Needs you" ? "warning" : label === "Resting" ? "muted" : "active";
  const messageMode = modeFor(status, state, kind, messages, steers);
  return {
    cause,
    label,
    tone,
    live: isQueuedOrWorking(status),
    needsYou: status === "input_required",
    final,
    canStop: agentic && status === "working" && state === "working",
    canCancel: !final,
    canMessage: messageMode !== null,
    messageMode,
  };
}

/** What went wrong in the last turn of a run that goes on by itself; null for any other. */
export function setbackWords(run: Pick<Run, "status" | "state" | "kind" | "pending"> & Wakes & { error?: Run["error"]; review?: Run["review"] }): string | null {
  if (runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, null, run.pending, run).cause !== "goes_on") return null;
  const failed = run.status === "failed", said = (failed ? run.error?.message : run.pending?.kind === "stopped" ? run.pending.message : null)?.trim();
  const words = failed ? "Its last turn failed" : "Its last turn broke off";
  return said ? `${words}: ${/[.!?]$/.test(said) ? said : `${said}.`}` : `${words}, and gave no reason.`;
}

type Runtime = Pick<Run, "native" | "sdk" | "cli_learning">;
/** Whether a message can set a run going again: none can where its runtime takes a task per run (a native session), or
 *  runs in a person's own backend or CLI. */
const takesMessages = (run: Runtime) => !run.native && !run.sdk && !run.cli_learning;
const UNBEGUN = "It hasn't begun yet.", BY_KEY = "It goes on once a message brings a new model key.";

/** What stands in place of an archived run's message box: the server takes no message there until it is unarchived (409
 *  not_continuable). `archived_at` is the run's own archiving or its agent's, and doesn't say which. */
export const ARCHIVED = "It is archived and takes no message.";
/** What stands in place of the message box of a run that spends only its caller's model keys (`on_model_key_spent`
 *  "wait"), once its turn has ended: the server erases its key with that end, so a message needs a new `model_key` (422
 *  model_key_required), which the console sends none of. Null while the run is open and holds its key (at work, held
 *  between turns, put away with nothing to do, asking), for a run that takes no messages, and for one without the option. */
export const keyOnlyWords = (run: Pick<Run, "status" | "state" | "on_model_key_spent">): string | null =>
  run.on_model_key_spent === "wait" && run.state === "idle" && (run.status === "completed" || run.status === "input_required")
    ? "It takes a message only with a new model key. Send it through the API, with model_key." : null;

/** Why a run stands as it does, in one sentence: until when it rests, who stopped it, or what went wrong. Null where the
 *  word alone says it, and for what is asked, which stands beside its answer. */
export function stateWords(run: Pick<Run, "status" | "state" | "kind" | "pending" | "on_model_key_spent"> & Runtime & Wakes & { error?: Run["error"]; review?: Run["review"]; computer?: Pick<RunMachine, "kind" | "state"> | null; idle_paused?: boolean; pane?: string }): string | null {
  const { cause } = runState(run.status, run.state, run.kind, NO_MESSAGES, true, run.error, run.review, run.computer, run.pending, run);
  // What a person can do to have it go on: writing to a run that spends only its caller's keys takes a new one.
  const write = run.archived_at || !takesMessages(run) ? "" : run.on_model_key_spent === "wait" ? BY_KEY : "Write to it to go on.";
  // As the hosted console says them. With a computer it may wait for a place or start that computer: the read can't tell.
  if (cause === "queued") return run.computer ? UNBEGUN : "Waits for a free place.";
  if (cause === "starting") return UNBEGUN;
  if (cause === "cancelled") return "It was cancelled.";
  if (cause === "paused") return "It was paused. No new step starts until somebody resumes it.";
  const wake = wakeOf(run), stop = run.pending?.kind === "stopped" ? run.pending : null;
  if (cause === "review") return run.review!.reason;
  if (cause === "goes_on") return `${setbackWords(run)} ${sleepWords(wake!)}`;
  if (cause === "failed" || cause === "escalated") return run.error?.message?.trim() || "It failed, and gave no reason.";
  if (cause === "broke_off") return stop?.message?.trim() || "Its turn broke off, and gave no reason.";
  if (cause === "login") return stop?.message?.trim() || "Its model login could not go on.";
  // A pane takes its messages in its CLI alone; one of a CLI that is no longer supported takes none.
  if (cause === "stopped" && run.pane) return run.pane === "codex" ? "Its session goes on once somebody attaches to it in Codex." : "Its session rests.";
  if (cause === "stopped" && run.wake_held) return `This run was interrupted, so it won't wake by itself. ${write}`.trim();
  // The server names a lead's stop and no person's: a stop it says no more of may be a turn another runner took up.
  if (cause === "stopped") return `${stop?.by_team ? "Stopped by its lead" : "It was stopped"}. ${write || (run.archived_at ? "" : "It takes no more messages.")}`.trim();
  if (run.pending?.kind === "model_key_spent") return run.archived_at ? run.pending.said : `${run.pending.said} ${BY_KEY}`;
  if (cause === "between" && run.idle_paused && !run.archived_at) return "A message wakes it.";
  if (cause === "team_waits") return run.team!.waiting === 1 ? "One of its workers waits for you." : `${run.team!.waiting} of its workers wait for you.`;
  const missed = missedWakeOf(run);
  if (cause === "not_woken") return missedWords(missed!, write);
  // Beside one that was missed, a wake whose time is past as well says nothing more.
  if (missed) return wake && !isPast(wake) ? `${missedWords(missed)} ${sleepWords(wake)}` : missedWords(missed);
  return wake && sleepWords(wake);
}

/** stateWords for a run as a list holds it: its rows don't name a run's computer, so of one that hasn't begun they say
 *  that alone. */
export const listedWords = (run: Parameters<typeof stateWords>[0]): string | null =>
  run.status === "queued" && run.computer === undefined && stateWords(run) !== null ? UNBEGUN : stateWords(run);
