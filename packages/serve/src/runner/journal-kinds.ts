// The entry kinds the kernel writes into a run's journal for what a run did (its tool calls and messages), shared by the
// loops that write them (runner/loop.ts for the CLI harnesses), the one reader (runner/journal-reader.ts) and the
// conformance suite. A pi run's calls are pi's own tool tasks and its messages pi's entries; a CLI run's are these.
//
// The resume log: a CLI adapter's session (runner/sessions.ts) lives in a conversation of its own, named by an
// `agentrun.session.key` entry on the run's root conversation. Every entry inside a session's conversation is resume log
// only (kernel.submission, kernel.start, kernel.end, kernel.retry, kernel.blob, runner.response, runner.submit,
// runner.accepted, …): the reader skips every one of them, whatever its kind, and never reads it as a call or a message.
import type { FinalRunState } from "../store/run-states.js";
import type { MessageOrigin } from "../timeline/index.js";
import type { CapCut, PlanLimit } from "@parcha/agentrun-kernel";
import { INTERRUPTED_TEXT } from "@parcha/agentrun-kernel/kernel";
import { CAP_TOLERANCE } from "@parcha/agentrun-kernel/kernel/cap";
import type { ChildEvent } from "@parcha/agentrun-kernel";
import type { FailureCause } from "./failure-cause.js";

/** A pane's turn (pane-loop.ts): `{busy: true}` when its session's work starts (a model request, a call in its sandbox, a
 *  person's command), `{busy: false}` once nothing has worked for the pane's settle time. The run's view reads the newest
 *  one of a live pane (store-view.ts): working while busy, between turns once idle. */
export const PANE_TURN = "agentrun.pane.turn";

/** A CLI run's turn is over and the run holds for a client attached to its session (adapter-loop.ts holdForClients): written
 *  once as the hold starts, on the root, never for a run no client holds, and never before a client's first message. The run's
 *  view serves the turn's answer as its result while no turn started and no end came since (store-view.ts). Data only
 *  (`{at, takesWakes?}`): neither a call nor a message, so readers pass over it. `takesWakes`, in a run
 *  that ever set one or started a worker: whether its own wakes may open it once it pauses (going-on.ts restTakesWakes); a
 *  client's stop of a turn that is over writes the hold anew with `false`. */
export const HOLD_TURN = "agentrun.turn.held";

/** The workspace disk's instruction layers an open-egress pane started with (pane-loop.ts): `{workspace?, agent?}` as
 *  its first claim read them (workspace/pane-folder.ts instructionLayers). Every later claim of that pane (a wake, a move)
 *  is told these, never the disk's files again, so nothing written there after its start reaches it. */
export const PANE_LAYERS = "agentrun.pane.layers";

/** A claim of an open-egress pane whose start could not read a workspace disk instruction layer, or not in time, or
 *  could not read a key granted to its agent to cut from them (pane-loop.ts): `{unread, keys?}`, the folders and the keys
 *  it missed. The pane keeps no layers and starts no CLI on that claim; its count bounds the claims handed back so
 *  (LAYER_READ_RETRIES). */
export const PANE_LAYERS_UNREAD = "agentrun.pane.layers_unread";

/** The session (sessions.ts journalSessions) a workflow run's call nodes log their effects on (KINDS.nodeEffect). */
export const NODE_LOG_SESSION = "node-log";

/** The phase row before a message a CLI run sends again (runner/loop/cli-record.ts CliRecord.sending): its runner was lost after
 *  sending it, before the message was recorded, so the model may read it twice, and the turn it starts is paid like any
 *  other. */
export const MESSAGE_SENT_AGAIN = "Your message was sent again after the runner restarted: it may have reached the model before, and this turn is paid again.";

export const KINDS = {
  /** A tool call about to run: written before it runs (and before the flush that precedes a side effect). */
  callStart: "agentrun.call.start",
  /** A call whose start was written at its park (CallStartData.parked) is about to be sent: committed and flushed before
   *  the send, once. Only a parked call with this mark may have been sent; one without it never left. */
  callSent: "agentrun.call.sent",
  /** How it ended: written after it ran, or by recovery for a start with no end (replay-safe reruns and ends done;
   *  any other ends interrupted, and the model is told). */
  callEnd: "agentrun.call.end",
  /** A message: the person's, a steer, or the model's. */
  message: "agentrun.message",
  /** A message a CLI run took mid-turn is about to be sent as a turn of its own (adapter-loop.ts sendAfterTurn): its
   *  command row's id, committed and flushed before the send. Its row is taken only after the send, so a runner lost in
   *  between leaves this mark with the row untaken: the next claim sends it again and says so (MESSAGE_SENT_AGAIN). Neither
   *  a call nor a message, so the reader passes over it. */
  messageSending: "agentrun.message.sending",
  /** A pi input the person did not type (a trigger's message): pi's user entry under the host's kind, its `data.origin`
   *  the Timeline's attribution (the timeline reads a host's user entry's own origin). The model
   *  reads it as any message. */
  input: "agentrun.input",
  /** A CLI run's turn opens: written in the same commit as the message that starts it (the person's, a trigger's or a
   *  follow-up's), so the run reads as working from that commit on, as pi's open input does. Data only: the reader passes
   *  over it, and turns.ts reads it. */
  turnStart: "agentrun.turn.start",
  /** How a turn ended (`TurnRecordData`), so a runner taking over can go on or end the run as that turn did. */
  turnEnd: "agentrun.turn.end",
  /** A tool call the gate asked a person about: the run parks on it. */
  ask: "agentrun.ask",
  /** The person's answer to an ask, written by the commit that takes the approve or deny row. */
  answer: "agentrun.answer",
  /** On the root conversation: a CLI adapter's session key and the conversation that holds its resume log. */
  sessionKey: "agentrun.session.key",
  /** On the root conversation: a sub-agent a CLI harness started itself (ChildData), as it started and at each change of
   *  its state, its newest entry standing. Its own messages and calls are entries of its own conversation, which this
   *  names, so nothing it says or does reads as the run's own. Neither a call nor a message: the reader passes over it. */
  child: "agentrun.child",
  /** The loop's end commit: how the run ended (ended, stopped, failed). Its commit carries the run row's patch and any
   *  command it takes; neither a call nor a message, so the reader passes over it. */
  end: "agentrun.end",
  /** A run parked at its cap: the cap refused a request for room (a raise would let it fit). Its data is the pending
   *  budget the run waits on a raise with; its commit carries the run parked, in the cap's words. Neither a call nor a
   *  message, so the reader passes over it. */
  budget: "agentrun.budget",
  /** A raise of the run's cap, taken: the cap it raised to, and the raise rows its commit takes (the kernel cap's
   *  takeRaises, all a claim found at once). A budget entry with a raise entry after it is answered. Neither a call nor a
   *  message, so the reader passes over it. */
  raise: "agentrun.raise",
  /** What the run's turn may cost beside its cap, as a message, a raise or a delivery said it (TurnFigureData): written
   *  on the root from that command row before anything runs under it, and in force until the next one. Neither a call nor
   *  a message, so the reader passes over it. */
  turnFigure: "agentrun.turn.figure",
  /** A workflow run paused by its person (a `pause` row): its commit takes the pause rows and carries the run parked in
   *  the pause's words; a step a pause held was never sent. A pause entry with no resume entry after it is in force.
   *  Neither a call nor a message, so the reader passes over it. */
  pause: "agentrun.pause",
  /** The resume of a paused workflow run (a `resume` row), taken: the workflow goes on from its journal. Neither a call nor
   *  a message, so the reader passes over it. */
  resume: "agentrun.resume",
  /** A paid call the cap refused for room, kept at its refusal (the Refusal): its pause lands at the model's next request
   *  (adapter-loop.ts pauseFor), and a claim lost before that restores it from here (pendingPauseOf). No run patch, and
   *  neither a call nor a message, so the reader passes over it. */
  pausePending: "agentrun.pause.pending",
  /** A workflow call node's effect, as it starts and as it ends (pause.ts NodeLine: its path, item, tool, label, input,
   *  then its status and output or error), on the run's node-log session (NODE_LOG_SESSION): the run's graph lists its
   *  effects from these. Written as the effect runs, never for one the driver answers from its receipt. */
  nodeEffect: "agentrun.node.effect",
  /** A CLI run's end-of-run turn (the loop's record): its prompt (`role: "person"`) and its answer (`role: "model"`, the
   *  text in `model` as pi's answer carries it), the entry and the answer of the submission its request id names, the
   *  same submission pi's adapter writes, so the step reads both alike. Neither a call nor a message: the reader passes
   *  over it, and the turn is never on the run's visible record. */
  endOfRunTurn: "agentrun.end-of-run.turn",
  /** What an end-of-run turn kept as it was first asked (its `keep`, by its `requestId`), for a harness that keeps its own
   *  record (pi; a CLI's record keeps it on its endOfRunTurn prompt): written once, before the turn's first request, so a
   *  later claim that asks the same turn again reads the first ask's (the commit of main a compile turn was asked at among
   *  them), never its own. Neither a call nor a message: the reader passes over it. */
  endOfRunKept: "agentrun.end-of-run.kept",
  /** A replay run's or an audit shadow's grader verdict (learn/promote.ts Compared), from its end-of-run step, written on
   *  the root before its end: its metrics carry it (`replay.compared`, `audit.compared`). Neither a call nor a message. */
  compared: "agentrun.learning.compared",
  /** How the run's job's own turn ended (JobEndData: the end it gives the run, a CLI's error answer), as the claim that
   *  read it decided, written on the root before the end-of-run step asks its first turn. A claim that finds that turn
   *  open ends the run on the newest one, never working the job's end out again. Neither a call nor a message. */
  jobEnd: "agentrun.end-of-run.job",
  /** What a learning run's claim laid of its seed: the learned workflows its learned_workflow tool runs (`workflows`, by
   *  name). Written once per claim, on the root; the newest is what the run was given. Neither a call nor a message. */
  learningLaid: "agentrun.learning.laid",
  /** The claim made the run a computer of its own (`computer`: its kind, desktop, sandbox or phone; computer-for-claim.ts
   *  ComputerForClaimDeps.onMade): written on the root once per claim (adapter-loop.ts AdapterRun.computerMade), at the
   *  claim, or when a sandbox made at the run's first call of it is made. A later claim's computer is a new one, and this
   *  entry is how that claim knows the run had one when nothing of the earlier claim's is left to let go (a server's
   *  stop, a park): computer-journal.ts hadComputer. Neither a call nor a message, and never on the Timeline. */
  computerMade: "agentrun.computer.made",
  /** The run's computer is off for the rest of the run (`computer`: its kind): written on the root by the claim's gate at
   *  the first deny of a call of that computer's own tools (tool-gate.ts RunGate.computerOff), whose refusal said so. A
   *  later claim of the run starts no computer and refuses each call of its tools short: computer-journal.ts
   *  computerTurnedOff. Neither a call nor a message, and never on the Timeline. */
  computerOff: "agentrun.computer.off",
  /** A person stopped a background command of the run's (`key`: which, background.ts BackgroundEnd; `ranMs`), written on
   *  the root by the runner's look that found it ended so, never with the command's words. The model is told with the next
   *  message (loop/computer-notes.ts). Neither a call nor a message, and never on the Timeline. */
  backgroundStopped: "agentrun.background.stopped",
  /** A command of a call's that the run's runner ended in the run's computer as it stopped, with what became of it
   *  (loop/cut-commands.ts CutCommandData), on the root: what a later claim tells the model of that call. Neither a call nor
   *  a message, and never on the Timeline. */
  commandCut: "agentrun.command.cut",
  /** A grade's feedback round (runner/feedback-round.ts): the run opened again on a grade's words, asked no turn of the
   *  job's; its next end's end-of-run turn reads them (`text`, the `round`, whether the grade said right, the workflow a
   *  revision is asked of). Written on the root by the commit that takes the round's steer row. Neither a call nor a
   *  message: pi never reads it, and the Timeline shows its words as the reviewer's. */
  feedback: "agentrun.feedback",
  /** A workflow run's model node's execution, as the runner kept it before running it (workflow-spec.ts onModelNode):
   *  `{ path, tier?, model }`, its execution path, the tier it asked for (absent for none) and the model id the run's route
   *  sent it to. On the node log (NODE_LOG_SESSION), for GET /runs/{id}/graph's nodes' `model` (graph-view.ts). Neither a
   *  call nor a message. */
  nodeModel: "agentrun.node.model",
  /** A learning run's grade: the verdict and what it spent, written before its merge (a resumed run never asks again). */
  learningGraded: "agentrun.learning.graded",
  /** A learning run's merge: the new main and its commit, with the run's end. */
  learningMerged: "agentrun.learning.merged",
  /** Why a learning run merged nothing, with the run's end. */
  learningDropped: "agentrun.learning.dropped",
  /** The learning could not be reached: the run parks and tries again after a backoff. */
  learningUnavailable: "agentrun.learning.unavailable",
  /** A browser hand-over (pi-browser's browser_request_handoff), on the root. The run's browser host commits the ask, the
   *  whole of it (HandoverAsked); its answer is an entry too (HandoverAnswered): the person's (a browser_hand_back row
   *  the loop applies, taking the row in that commit), or the ask's expiry. The first answer for an ask is its answer. */
  handover: "agent.handover",
  /** A run waiting on the person: ask_person ended its turn. Its data is the ask_person call's id; its commit carries the
   *  run parked. A person's message after it answers it. Neither a call nor a message, so the reader passes over it.
   *  `inClaim: true` with `at` (ms): the run waits for the answer in its claim instead (adapter-loop waitInClaim), from
   *  `at`, its commit carrying the row's ASK_PERSON_WAITING summary; `answered: true` clears that summary. */
  personAsked: "agentrun.person.asked",
  /** A claim's tool hosts did not finish letting the run go (their beforeRelease) within its bound (loop-contract.ts
   *  releaseBoundMs), on the root: `bound_ms`, `after_ms`, how many hooks there were and how many finished. What they had
   *  booked by then stands; what they had not is left to the next claim (a browser session's reserve stays held, and its
   *  reopen books it). Neither a call nor a message, so the reader passes over it. */
  releaseCut: "agentrun.release.cut",
} as const;

/** The run row's summary while it waits on the person's answer to its question (ask_person), parked or in its claim: the
 *  view reads the question from the call, never from here, so the model's text is never copied into the row. The server
 *  tells run.needs_input for a run held in its claim by this summary (server.ts readEnds). */
export const ASK_PERSON_WAITING = "Waiting for your reply";
/** The run row's summary while its agent's browser hand-over (browser_request_handoff) waits on the person, its claim
 *  held: set by the ask's waiting entry's commit, cleared by its answer's (tools.ts, through AdapterRun.rowSummaryOn). */
export const HANDOVER_WAITING = "Waiting for you in the browser";
/** The summaries of a run held in its claim while it waits on its person: the server tells run.needs_input by them. */
export const HELD_WAITS: ReadonlySet<string> = new Set([ASK_PERSON_WAITING, HANDOVER_WAITING]);

/** How a browser hand-over ended: the person's two answers, or its expiry. */
export type HandoverOutcome = "done" | "cancelled" | "expired";

/** A browser hand-over asked (KINDS.handover): the whole ask, as the server's reader needs it, the instruction again as
 *  `reason` (the timeline's words). */
export interface HandoverAsked {
  readonly state: "waiting";
  readonly id: string;
  readonly session: string;
  readonly instruction: string;
  readonly completion_condition: string;
  readonly asked_at: string;
  readonly expires_at: string;
  readonly reason?: string;
}

/** A browser hand-over answered (KINDS.handover): how, and when: the person's own time (their row's), or the expiry's
 *  when it lapsed first. `reason`: why, for the agent, when the run's cap ended it. */
export interface HandoverAnswered {
  readonly state: HandoverOutcome;
  readonly id: string;
  readonly session?: string;
  readonly at: string;
  readonly reason?: string;
}

/** A raise taken (KINDS.raise): the cap the run goes on under, and the raise rows taken with it. `allowances`: a raise of a
 *  run's budgets that names allowances, those it goes on under (each provider's at its raised figure): absent for a run
 *  with none. `ceilingUsd`: the ceiling its newest row named (ceiling/1), how far its host may raise the cap from here;
 *  absent, the cap alone. `keyUsd`: what the run's own model key holds after a raise of its budgets whose host grew the
 *  key with it (a row that names a ceiling), by the launch's rule (run-limits.ts modelKeyUsdOf); absent, the key is as
 *  it was. */
export interface RaiseData {
  readonly capUsd: number;
  readonly takes: readonly number[];
  readonly allowances?: readonly { readonly provider: string; readonly usd: number }[];
  readonly ceilingUsd?: number;
  readonly keyUsd?: number;
  /** A LOWER cap a message carried: the id of that message's steer command. It takes no raise row. */
  readonly lowers?: number;
}

/** The lower cap a message set (its steer row's `max_cost_usd`, marked `cap_fence`) that no entry has journaled yet. */
export function loweringOf(commands: readonly { readonly id: number; readonly kind: string; readonly body?: unknown }[], entries: readonly { readonly kind: string; readonly data?: unknown }[]): { readonly id: number; readonly capUsd: number } | undefined {
  const message = commands.findLast((command) => {
    const body = command.body as { cap_fence?: unknown; max_cost_usd?: unknown } | null | undefined;
    return command.kind === "steer" && body?.cap_fence === true && typeof body.max_cost_usd === "number";
  });
  if (!message || entries.some((entry) => entry.kind === KINDS.raise && (entry.data as RaiseData | undefined)?.lowers === message.id)) return undefined;
  return { id: message.id, capUsd: (message.body as { max_cost_usd: number }).max_cost_usd };
}

/** The field of a message's, a raise's or a delivery's command row that says what a turn may cost: a number, or null where
 *  it opens a turn without one, the run held to its cap alone. Absent: the figure stays as it is. */
export const TURN_FIGURE_FIELD = "max_turn_cost_usd";

export interface TurnFigureData {
  /** The command row that said it. */
  readonly command: number;
  /** What the turn may cost, and what the run had spent when the row was taken. Absent: the run's cap alone. */
  readonly usd?: number;
  readonly fromUsd?: number;
  /** The pause at an earlier figure that its message went past: that budget entry's id. */
  readonly opens?: string;
}

/** A figure is journaled before placement. A refusal voids that entry, including the pause it opened.
 *  Keep the other entries in order so a later raise wins and earlier spend is never rebased. */
export function figuresFor(rows: readonly { readonly id: number; readonly refused?: unknown }[], refused: Set<number> = new Set()) {
  for (const row of rows) if (row.refused) refused.add(row.id);
  return <T extends { readonly kind: string; readonly data?: unknown }>(entries: readonly T[]) =>
    refused.size ? entries.filter((entry) => entry.kind !== KINDS.turnFigure || !refused.has((entry.data as TurnFigureData).command)) : entries;
}

const turnFigureData = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): TurnFigureData | undefined => entries.findLast((entry) => entry.kind === KINDS.turnFigure)?.data as TurnFigureData | undefined;

/** The figure a run's turn is held to now, from its journal. */
export function turnFigureOf(entries: readonly { readonly kind?: string; readonly data?: unknown }[]): { readonly usd: number; readonly fromUsd: number; readonly command: number } | undefined {
  const said = turnFigureData(entries);
  return said?.usd === undefined ? undefined : { usd: said.usd, fromUsd: said.fromUsd ?? 0, command: said.command };
}

/** The newest command row that says what a turn may cost and that no entry holds yet. */
export function turnFigureDue(commands: readonly { readonly id: number; readonly kind: string; readonly body?: unknown; readonly refused?: unknown }[], entries: readonly { readonly kind?: string; readonly data?: unknown }[]): { readonly id: number; readonly kind: string; readonly usd: number | null } | undefined {
  const row = commands.findLast((command) => (command.kind === "steer" || command.kind === "deny" || command.kind === "raise") && !command.refused && typeof command.body === "object" && command.body !== null && TURN_FIGURE_FIELD in command.body);
  if (!row || row.id <= (turnFigureData(entries)?.command ?? 0)) return undefined;
  const usd = (row.body as Record<string, unknown>)[TURN_FIGURE_FIELD];
  return { id: row.id, kind: row.kind, usd: typeof usd === "number" ? usd : null };
}

/** A tie is a turn pause, as in the kernel's beforeRequestOf, so only a raise with a figure resumes it. */
export const turnBinds = (capUsd: number | undefined, turn: { readonly usd: number; readonly fromUsd: number }): boolean =>
  capUsd !== undefined && turn.fromUsd + turn.usd <= capUsd + CAP_TOLERANCE;

/** A KINDS.raise entry that raised the cap (above 0). */
const raisedEntry = (entry: { readonly kind: string; readonly data?: unknown }): boolean => entry.kind === KINDS.raise && typeof (entry.data as { capUsd?: unknown } | undefined)?.capUsd === "number" && (entry.data as RaiseData).capUsd > 0;
const figure = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** The ceiling a run goes on under from its journal (ceiling/1): its newest raise's, none when that raise named none (a
 *  raise by a host that no longer grows the cap leaves the run its cap alone); with no raise, its launch's. Read beside
 *  capNowOf, from the same raise. */
export function ceilingNowOf(launchCeilingUsd: number | undefined, entries: readonly { readonly kind: string; readonly data?: unknown }[]): number | undefined {
  const raised = entries.findLast(raisedEntry);
  if (!raised) return launchCeilingUsd;
  const ceiling = (raised.data as RaiseData).ceilingUsd;
  return figure(ceiling) ? ceiling : undefined;
}

/** A pane's runner and its run view restore the same funded cap. Only a launch can opt into a ceiling, and no
 *  later entry can lift it, including a cap-only entry left by an older runner. */
export function paneBudgetNowOf(launch: { readonly maxCostUsd?: number; readonly ceilingUsd?: number }, entries: readonly { readonly kind: string; readonly data?: unknown }[]) {
  const capUsd = capNowOf(launch.maxCostUsd, entries);
  let ceilingUsd = launch.ceilingUsd;
  if (ceilingUsd === undefined) return { capUsd, ceilingUsd };
  for (const entry of entries) {
    if (!raisedEntry(entry)) continue;
    const ceiling = (entry.data as RaiseData).ceilingUsd;
    if (figure(ceiling)) ceilingUsd = Math.min(ceilingUsd, ceiling);
  }
  return { capUsd: capUsd === undefined ? undefined : Math.min(capUsd, ceilingUsd), ceilingUsd };
}

/** What the run's own model key holds from its journal: the newest raise whose host grew it (RaiseData.keyUsd), else none
 *  (its launch's figure holds). */
export function keyNowOf(entries: readonly { readonly kind: string; readonly data?: unknown }[]): number | undefined {
  // A lowered cap drops what an earlier raise's host grew the key to.
  const grown = entries.findLast((entry) => raisedEntry(entry) && (figure((entry.data as RaiseData).keyUsd) || (entry.data as RaiseData).lowers !== undefined));
  return grown ? (grown.data as RaiseData).keyUsd : undefined;
}

/** The allowances a run goes on under from its journal: those of its newest raise that names any (a KINDS.raise entry
 *  above 0), else none (its launch's hold, from its spec). A raise that names none leaves the run's as they stand. Read
 *  beside capNowOf, which reads the newest raise's cap. */
export function allowancesNowOf(entries: readonly { readonly kind: string; readonly data?: unknown }[]): RaiseData["allowances"] {
  const named = (entry: { readonly data?: unknown }): RaiseData["allowances"] => {
    const given = (entry.data as RaiseData).allowances;
    return Array.isArray(given) && given.length > 0 ? given : undefined;
  };
  const raised = entries.findLast((entry) => raisedEntry(entry) && named(entry) !== undefined);
  return raised && named(raised);
}

/** The cap a run is held to now, from its journal: its newest raise's (a KINDS.raise entry above 0), else its launch's;
 *  none for a run launched with no cap. The one figure every reader of the run's cap takes: each request's admission
 *  (adapter-loop.ts capNow), the run's view, and its end-of-run look back (learning-end.ts). */
export function capNowOf(launchCapUsd: number | undefined, entries: readonly { readonly kind: string; readonly data?: unknown }[]): number | undefined {
  if (launchCapUsd === undefined) return undefined;
  const raised = entries.findLast((entry) => entry.kind === KINDS.raise && typeof (entry.data as { capUsd?: unknown } | undefined)?.capUsd === "number" && (entry.data as RaiseData).capUsd > 0);
  return raised ? (raised.data as RaiseData).capUsd : launchCapUsd;
}

/** What a run parked at its cap waits on (the kernel cap's parkOf): its cap, what it had spent, what it held for steps
 *  still running, the least the refused request needs, the least cap that sends it and the raise offered, in the run's
 *  money units (dollars). */
export interface BudgetData {
  readonly pending: { readonly kind: "budget"; readonly limit?: "turn" | "run" | "user" | "guard"; readonly cap_usd: number; readonly spent_usd: number; readonly held_usd: number; readonly needs_usd: number; readonly fresh_needs_usd?: number; readonly work_needs_usd?: number; readonly least_cap_usd: number; readonly suggested_cap_usd: number; readonly allowance?: { readonly provider: string | null; readonly allowance_left_usd: number | null; readonly pool_left_usd: number }; readonly whole_ask?: true };
  /** The cap's words, as the run row's summary says them. */
  readonly words: string;
  /** A workflow run's: the label of the node whose step waits at the cap, null when it is not known. Absent on an agentic
   *  run's pause. */
  readonly node?: string | null;
}

/** A sub-agent of a CLI harness's own on the run's record (KINDS.child): the harness's id for it, the run's conversation
 *  that holds what it said and did, and what the harness said of it (ChildEvent). */
export interface ChildData extends Omit<ChildEvent, "type"> {
  readonly conversation: number;
  /** On one the run's end left `unknown`: a stop or a cancel of the run cut its work. */
  readonly stopped?: true;
  readonly at?: number;
}

export interface CallStartData {
  readonly callId: string;
  /** The program's main request whose answer holds this call, by its turn in the run's booking: the calls of one request
   *  are one round. Absent where the loop saw no such request, and on a sub-agent's call. */
  readonly request?: number;
  /** A checked SDK workflow callback's owning learned_workflow invocation. */
  readonly parentCallId?: string;
  readonly tool: string;
  readonly input: unknown;
  /** An SDK learned_workflow start whose input is stored withheld: the workflow it names, one the run was given, as the
   *  server kept it apart from the input (sdk/runs.ts SdkInbox.workflow_calls). Never the caller's text otherwise. */
  readonly workflow?: string;
  /** May run again after a crash (it changes nothing outside the run): the tool registry's own flag. */
  readonly replaySafe: boolean;
  /** Written as its CLI's tool bridge's gate asked about it (adapter-loop.ts bridgeGate), before any answer: nothing is sent
   *  until its agentrun.call.sent mark (KINDS.callSent). The bridge holds the call and hands the CLI nothing while it waits,
   *  so no waiting result shows for it, as on pi. */
  readonly parked?: true;
  /** A tool that only nests calls (tools_call, codemode; HostTool.nests): its calls start after it, each its own, and it
   *  runs again whole after a crash, so a start a crash left open is never ended interrupted (adapter-loop.ts). A call of
   *  a harness's own that calls nest in (Codex's code-mode `exec`, SessionIO.ownCalls) is marked so too: its harness ends
   *  it after the resume, from its CLI's answer to it. */
  readonly nests?: true;
  /** The call of the harness's own this one runs inside (Codex's code-mode `exec`, SessionIO.ownCalls): its rows sit under
   *  that call's, as a call a host tool that `nests` made sits under it by its id (`<callId>/<key>`). */
  readonly parent?: string;
  /** The harness's working directory (a CLI's), which an absolute path in `input` is built from: the run's rows name a
   *  path under it by its name in the workspace (store-reads/journal.ts runTimeline). */
  readonly cwd?: string;
  /** When it was written (ms, the loop's clock): the Timeline dates the call's row by it. */
  readonly at?: number;
}

export type CallStatus = "done" | "failed" | "refused" | "interrupted";

export interface CallEndData {
  readonly callId: string;
  readonly status: CallStatus;
  readonly output?: unknown;
  /** On an `interrupted` end the run's own end wrote (a CLI's call still open: adapter-loop.ts openCalls):
   *  nothing ended it, so it has no outcome. Its row reads interrupted, never failed (CALL_ENDED_WITH_RUN). */
  readonly withRun?: true;
  /** On an `interrupted` end: a stop or a cancel of the run cut the call, never a lost process or a restart. */
  readonly stopped?: true;
  /** When it was written (ms, the loop's clock): the Timeline dates the result's row by it. */
  readonly at?: number;
}

/** What a call that already ended answers when it is asked for again (a parked call's resume, a CLI's re-issue of its id):
 *  its recorded output; for one a crash cut with none, the kernel's words for an outcome not known (INTERRUPTED_TEXT);
 *  else that `tool`'s call ended so. An error unless it ended done. */
export function endedAnswer(tool: string, end: { status: CallStatus; output?: unknown }): { text: string; isError: boolean } {
  const text = typeof end.output === "string" ? end.output : end.status === "interrupted" ? INTERRUPTED_TEXT : `The ${tool} call ended ${end.status}.`;
  return { text, isError: end.status !== "done" };
}

export type MessageRole = "person" | "steer" | "model";

/** Why a CLI turn stopped with no answer of its model's: the host refused the model's request. `kind` is the refusal's
 *  code (a spend cap's `spend_cap_reached`; `refused` for one with none), with the cap's figures when it gave them:
 *  fields only, never words. The sentence a person reads is the host's (a pause's, the run's end), and what the harness
 *  wrote after the refusal (Claude Code's "API Error: 400 …") is no model's, so it is on no row. */
export interface TurnStop {
  readonly kind: string;
  /** True when a raise cannot send the refused request. */
  readonly forGood: boolean;
  /** The limit the refusal reached. Absent on stops written before this field existed. */
  readonly limit?: "usd" | "requests";
  readonly spentUsd?: number;
  readonly heldUsd?: number;
  readonly needsUsd?: number;
  readonly leastCapUsd?: number;
}

/** What a turn's end (KINDS.turnEnd) says: how the adapter ended it, and its error when it failed with one. A turn the
 *  host stopped by refusing its model's request carries `stop` in place of an error: the harness's error is its own words
 *  for that refusal. */
export interface TurnRecordData {
  readonly status: "completed" | "failed" | "interrupted";
  readonly error?: string;
  /** Present on every current writer: its structured stop, or null when no host refusal ended the turn. Absent on old rows. */
  readonly stop?: TurnStop | null;
  /** On an `interrupted` turn: a person's stop ended it (a client's Esc, or a stop or cancel of the run), never the
   *  harness on its own. What it had written is told the model with its next message (loop/computer-notes.ts). */
  readonly byPerson?: true;
  /** Beside `byPerson`: no person sent that stop, the run's host or its lead did, or the host paused the run. The first mark
   *  then says only that a stop ended the turn, as a runner of an earlier build reads it. */
  readonly byOthers?: true;
  /** The messages in the conversation, by the ids their session holds them under, that no request had carried as a stop
   *  ended this turn: each is a turn of its own, for a claim that comes after the one that saw the stop too. */
  readonly givenBack?: readonly string[];
  /** On an `interrupted` turn a client's Esc ended: when it was pressed (team-person-stop.ts). An Esc writes no command
   *  row, so this is what tells it from a turn the harness cut on its own. The row the press itself writes
   *  (HELD_FOR_CLIENTS) has it too, for a turn whose end has no such time: one that a claim which saw no press wrote, or
   *  pi's with none. */
  readonly escapedAt?: number;
  /** "length" when its adapter's turn_end said the model's output limit cut the turn: kept here as well as on the turn's
   *  last model message, since a turn cut before it said anything has none. Absent otherwise. */
  readonly cut?: "length";
  /** With `cut`: what the cut answer used, when its adapter's turn_end said, and the run's cap when the cap's output limit
   *  made the cut (turn_end's capCut), kept here since a turn cut before it said anything has no model message to carry
   *  them. Absent otherwise. */
  readonly outputTokens?: number;
  readonly capCut?: Readonly<CapCut>;
  /** Where the plan the turn's model requests ran on stands, when its adapter's turn_end said (a run on its host's model
   *  login): what the run's read serves as `plan_limit`. */
  readonly planLimit?: PlanLimit;
  /** On a `completed` turn: the background processes whose end an answer of one of its calls gave the model (HostTool's
   *  `endsRead`), as keys. */
  readonly endsRead?: readonly string[];
  /** The gateway's refusal of the run's model key that this turn ended on, as the run's end keeps it (EndData.modelKeySpent):
   *  here too, for a claim that finds this end and no end of the run. */
  readonly keySpent?: { readonly said: string; readonly at: string };
  /** The run's usage could not be read afresh while this turn, which did not complete, ran: the run pauses at its end.
   *  Here too, for a claim that finds this end and no pause. */
  readonly usageStale?: true;
}

/** The newest plan standing a turn's end on the run's own conversation kept (TurnRecordData.planLimit). */
export const planLimitNowOf = (entries: readonly { readonly kind?: string; readonly data?: unknown }[]): PlanLimit | undefined =>
  (entries.findLast((entry) => entry.kind === KINDS.turnEnd && (entry.data as TurnRecordData | undefined)?.planLimit !== undefined)?.data as TurnRecordData | undefined)?.planLimit;

export interface MessageData {
  /** The command that delivered a person message after the previous turn. */
  readonly commandId?: number;
  readonly role: MessageRole;
  readonly text: string;
  /** Who wrote a message the person did not type (a trigger's): the steer row's body.origin. */
  readonly origin?: MessageOrigin;
  /** A model message that ends a CLI turn its model's output limit cut (its adapter's turn_end): "length", with the cut
   *  answer's output tokens when known. The loop reads it as pi's stopReason (loop.ts cutLast). */
  readonly stopReason?: "length";
  readonly outputTokens?: number;
  /** The limit it was cut at was the run's cap's (turn_end's capCut): the cap, and the least cap that finishes it. */
  readonly capCut?: Readonly<CapCut>;
  /** When it was written (ms, the loop's clock): the Timeline dates the message's row by it. */
  readonly at?: number;
}

/** What an approval costs, as main's card shows it (tool-gate.ts ApprovalPrice): dollars, "not metered", or "priced by
 *  usage" for a monid endpoint priced by usage. */
export type ApprovalPrice = number | "not metered" | "priced by usage";

/** A call the gate asked a person about: what main's approval card shows (tool-gate.ts ApprovalRequest). A parked call
 *  has no call.start yet, so its input is here. Optional for an ask written before these fields. */
export interface AskData {
  readonly callId: string;
  readonly tool: string;
  /** The sub-agent whose call it is, by its harness's id for it; absent, the run's own. */
  readonly conversation?: string;
  /** The call's input as the gate saw it; null when it had none. */
  readonly args?: unknown;
  /** Why a call its setting allows asks a person anyway (a tool's own ask, tools.ts ToolEntry.asks): the gate's alone,
   *  never one of the call's arguments. */
  readonly because?: string;
  /** When it was asked (ISO), from the loop's clock; a re-ask on a resume keeps the first. */
  readonly requestedAt?: string;
  /** Its approval price (a catalog tool's, the spec's mcp priceOf); null when it has none. */
  readonly price?: ApprovalPrice | null;
  /** An MCP tool its run's pin marks destructive (tool-gate.ts toolEffect): an allow of it needs confirm_destructive. */
  readonly destructive?: true;
}

/** How an ask was answered: approved, denied, withdrawn (a stop while the call waited) or canceled (a cancel). */
export type AnswerDecision = "allow" | "deny" | "withdrawn" | "canceled";

export interface AnswerData {
  readonly callId: string;
  readonly approved: boolean;
  /** allow, deny, withdrawn or canceled: main's resolved entry. Optional for an answer written before it. */
  readonly decision?: AnswerDecision;
  /** When it was answered (ISO), from the loop's clock (or the runner's, for an end it writes itself). */
  readonly answeredAt?: string;
  /** The person's words with their answer (a decline's reason): the model reads it with the refusal, and the resume row
   *  shows it. Absent when they gave none. */
  readonly note?: string;
  /** "message": a deny a person's message gave while the call waited (the message route's deny row), which its approval
   *  row reads as "Declined by your message". Absent for an answer given directly. */
  readonly by?: "message" | "setting";
  /** The allow a stop overrode (main's ApprovalAnswer.superseded): the call was approved but had not finished when its
   *  run was stopped, so the stop withdrew it. Kept as it was given. */
  readonly superseded?: { readonly decision: "allow"; readonly answeredAt?: string };
}

/** The calls of a tool a run's journal shows (toolCalls): `ran`, the ids run to a good end, and `unnamed`, those pi
 *  recorded with no id; `ended`, every id with a result of any kind (done, an error, a refusal or a deny); `args`, each
 *  call's arguments by its id, for the calls run to a good end: those its start (a CLI's) or its model's tool call (pi's)
 *  wrote last before that end, never a later one reusing the id. */
export type ToolCalls = { readonly ran: ReadonlySet<string>; readonly unnamed: number; readonly ended: ReadonlySet<string>; readonly args: ReadonlyMap<string, unknown> };

/** The calls of `tool` `entries` show: a CLI's (agentrun.call.start and its end) and pi's (a pi.tool-result of it), each
 *  call id once, however many records say it. Run to a good end: a CLI's end done, a pi result that is no error. `tool`
 *  is a name, or a test of the name a record gives and the call's arguments (a run's tool quota, tool-quotas.ts: every
 *  call of the tools it covers, counted together, a script's computer op by the tool its arguments hold it to): a CLI's
 *  start's input, pi's model's tool call's arguments (none for a result whose call is not on the record). */
export function toolCalls(entries: readonly { readonly kind: string; readonly data?: unknown; readonly model?: unknown }[], tool: string | ((name: string, args: unknown) => boolean)): ToolCalls {
  const named = typeof tool === "string" ? (name: unknown) => name === tool : (name: unknown, args?: unknown) => typeof name === "string" && tool(name, args);
  const started = new Set<string>();
  const ran = new Set<string>();
  const ended = new Set<string>();
  const args = new Map<string, unknown>();
  // Each id's latest arguments not yet run: those a good end then fixes as the call's own. A call reusing an id that
  // already ran changes nothing, and one whose id a refused or denied call had reads its own.
  const asked = new Map<string, unknown>();
  // Each pi tool call's arguments by its id, whatever its tool: what its result is tested with.
  const piArgs = new Map<string, unknown>();
  const done = (id: string) => {
    ran.add(id);
    if (!args.has(id) && asked.has(id)) args.set(id, asked.get(id));
  };
  let unnamed = 0;
  for (const entry of entries) {
    if (entry.kind === KINDS.callStart && named((entry.data as CallStartData).tool, (entry.data as CallStartData).input)) {
      started.add((entry.data as CallStartData).callId);
      asked.set((entry.data as CallStartData).callId, (entry.data as CallStartData).input);
    } else if (entry.kind === "pi.assistant") {
      const content = (entry.model as { content?: unknown }[] | undefined)?.[0]?.content;
      for (const block of Array.isArray(content) ? (content as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }[]) : []) {
        if (block?.type !== "toolCall" || typeof block.id !== "string" || !block.id) continue;
        piArgs.set(block.id, block.arguments);
        if (named(block.name, block.arguments)) asked.set(block.id, block.arguments);
      }
    } else if (entry.kind === KINDS.callEnd && started.has((entry.data as CallEndData).callId)) {
      ended.add((entry.data as CallEndData).callId);
      if ((entry.data as CallEndData).status === "done") done((entry.data as CallEndData).callId);
    } else if (entry.kind === "pi.tool-result") {
      const result = (entry.model as { toolName?: unknown; toolCallId?: unknown; isError?: unknown }[] | undefined)?.[0];
      const id = typeof result?.toolCallId === "string" && result.toolCallId ? result.toolCallId : undefined;
      if (!result || !named(result.toolName, id === undefined ? undefined : piArgs.get(id))) continue;
      if (id) ended.add(id);
      if (result.isError === true) continue;
      if (id) done(id);
      else unnamed++;
    }
  }
  return { ran, unnamed, ended, args };
}

/** How many calls of `tool` `entries` show run to a good end (toolCalls): a call refused, denied, failed or not ended is
 *  not counted. What a tool's own ask counts (tools.ts AskContext.ran), with the calls its gate let through and that
 *  have no result yet (adapterRunGate). */
export function ranCalls(entries: readonly { readonly kind: string; readonly data?: unknown; readonly model?: unknown }[], tool: string): number {
  const calls = toolCalls(entries, tool);
  return calls.ran.size + calls.unnamed;
}

/** Whether `entries` hold a call's finished result: an agentrun.call.end not cut (a CLI's call), or a pi.tool-result
 *  for it that pi did not write for an abort (pi's diagnostics code `aborted`). */
function finished(entries: readonly { readonly kind: string; readonly data?: unknown; readonly model?: unknown }[], callId: string): boolean {
  return entries.some((entry) => {
    if (entry.kind === KINDS.callEnd) return (entry.data as CallEndData).callId === callId && (entry.data as CallEndData).status !== "interrupted";
    if (entry.kind !== "pi.tool-result") return false;
    const result = (entry.model as { toolCallId?: unknown }[] | undefined)?.[0];
    const diagnostics = (entry.data as { diagnostics?: { code?: string }[] } | undefined)?.diagnostics ?? [];
    return result?.toolCallId === callId && !diagnostics.some((diagnostic) => diagnostic.code === "aborted");
  });
}

/** The withdrawn answers a stopped end writes in `entries`: for every call still waiting (an ask with no answer), and
 *  for every approved call that had not finished (no result, or one its abort wrote), which the stop overrides, keeping
 *  the allow it was given (main's supersede: an answer the run had not acted on to the end is withdrawn by the stop). A
 *  call that finished before the stop keeps its allow and its result. `decision`: "canceled" for a cancel's end, whose
 *  calls read cancelled with their run; "withdrawn" for a stop's. */
export function withdrawnAnswers(entries: readonly { readonly kind: string; readonly data?: unknown; readonly model?: unknown }[], answeredAt: string, decision: "withdrawn" | "canceled" = "withdrawn"): AnswerData[] {
  const answers = new Map<string, AnswerData>();
  for (const entry of entries) if (entry.kind === KINDS.answer) answers.set((entry.data as AnswerData).callId, entry.data as AnswerData);
  const out: AnswerData[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== KINDS.ask) continue;
    const { callId } = entry.data as AskData;
    if (seen.has(callId)) continue;
    seen.add(callId);
    const given = answers.get(callId);
    if (!given) out.push({ callId, approved: false, decision, answeredAt });
    else if (given.approved && given.decision !== "withdrawn" && given.decision !== "canceled" && !finished(entries, callId)) {
      out.push({ callId, approved: false, decision, answeredAt, superseded: { decision: "allow", ...(given.answeredAt ? { answeredAt: given.answeredAt } : {}) } });
    }
  }
  return out;
}

export interface EndData {
  /** A stop or a cancel of the run made this end, so the calls an abort cut since the end before were cut by it. pi's
   *  results say only that they were aborted. */
  readonly stopped?: true;
  /** On a stopped end: a person sent the stop, not the run's host or its lead. Absent: not known. */
  readonly byPerson?: true;
  /** On the same ends, a cancel's never: the run was at work when it was stopped, so its open turn is over. Absent: it rested, by its
   *  record (turn-messages.ts restsAtPause), or it is not known; what stood in its conversation then stays as it was. */
  readonly atWork?: true;
  /** Show the cancellation on the timeline if this end's committed outcome is cancelled, including a later
   *  cancel of a stopped turn. Older ends keep their original timeline. */
  readonly cancelPhase?: true;
  readonly mediaFailure?: import("./media-failure.js").MediaFailure;
  /** Immutable moved-project candidate or explicit uncertainty, committed atomically with this run end. */
  readonly projectCheckpoint?: import("../source-sync/checkpoints.js").ProjectCheckpoint;
  readonly state: FinalRunState;
  readonly summary?: string;
  /** A stopped end that waits on the run's model key: the gateway refused it for a spent budget or a block, in these
   *  words, at this time. The run reads `pending` kind model_key_spent until a message continues it. */
  readonly modelKeySpent?: { readonly said: string; readonly at: string };
  /** On a stopped end: the messages the run took that no answered request held (loop/unanswered.ts), by their command
   *  rows' ids or their client's own. A cancel, this end's or one after it, names them (store nameUnanswered). */
  readonly unanswered?: readonly (number | string)[];
  /** A failed end's class (failure-cause.ts FailureCause): which part of the run failed, beside its words (`summary`).
   *  Served as the run's error's details.reason, said on the runner's run_ended line as `cause`. Absent on an end of a run that did
   *  not fail, and on one written before it was kept. */
  readonly cause?: FailureCause;
  /** The runner loss guard ended this turn. On a failed run this also supplies error.details.runner_lost. */
  readonly runnerLost?: true;
  /** Session request that opened the lost turn. Settle it without carrying it into the next prompt. */
  readonly lostInput?: string;
  /** `output_limit` (loop-contract's OUTPUT_LIMIT): the answer the run ended on was cut at the model's output limit
   *  (loop.ts cutOf), an ended end's (a failed one's, written before such a run ended on its answer). `cap_cut`
   *  (CAP_CUT): the answer the run would end on was cut at the output its cap left it (cutOf `cap`), a failed end's, in
   *  the cap's words. Absent on every other end. */
  readonly stop?: "output_limit" | "cap_cut";
  /** With `stop`: the output the cut answer used, when its harness said. */
  readonly outputTokens?: number;
  /** How the run ended beside its state (the store's RunOutcome): an escalation's 'escalated'; a stopped end's 'stopped'
   *  (a person's stop: the turn is over, not the run) or 'cancelled' (stopEnd). */
  readonly outcome?: "completed" | "escalated" | "stopped" | "cancelled";
  /** On a stopped end: the turn broke off by itself, or reached its model login's plan limit, seen by the claim that ran it,
   *  and nobody stopped it: a wake the run set on itself may open it (store/own-wake.ts opensAt). Absent: not known, so none. */
  readonly brokeOff?: true;
  /** On a stopped end: the turn ended as its computer could not be started, past its tries. It is no wake that got no answer. */
  readonly noComputer?: true;
  /** On a stopped end: the turn broke off by itself, seen by the claim that ran it, and nobody stopped it, whether or not a wake
   *  may open it (`brokeOff`): what the run's read says (store-view.ts). Absent: not known. */
  readonly byItself?: true;
  /** What the run cost, as its end knows it: null when unknown, which clears a cost an earlier end of the run stored (a
   *  follow-up's end). Absent: the stored cost is left as it is. */
  readonly costUsd?: number | null;
  /** Whether `costUsd` is the most the run can have cost, not its cost (RunPatch.costUpperBound; the row reads it back
   *  as RunRow.costAtMostUsd, its costUsd then null): it counts a
   *  request cut with no answer at what its cap held for it. Written with the cost; absent, false. */
  readonly costUpperBound?: boolean;
  /** The run's metrics (the old StoredMetrics JSON). */
  readonly metrics?: unknown;
  /** A completed workflow run's output: the value at its workflow's output path (readWorkflowRun's `output`, null when it
   *  has none), kept at its end as main's server kept it on the run (runs.ts workflowEnd), and served as result.output. */
  readonly output?: unknown;
  /** Why the run waits for a person (outcome escalated; a failed end keeps one too), as a workflow's escalate node said it,
   *  or an agentic run's output schema (landed.ts x-landed, kind `not_landed`). */
  readonly review?: EndReview;
}

/** How a run's job's own turn ended (KINDS.jobEnd): the end it gives the run (its summary cut of every secret the runner
 *  holds), a CLI's error answer the end writes as its error row (`failedWith`), and the end's time (`endedAt`): the run
 *  reads that end while it looks back, and its end is written at that time (feedback-round.ts KeptEnd). */
export interface JobEndData {
  readonly end: EndData;
  readonly failedWith?: string;
  readonly endedAt: number;
}

/** An escalated run's review as its end keeps it. A workflow's: the escalation's kind, the escalate node's label (else the node
 *  it escalated at), and its summary (else the run's). Served as the run's `review`, `at` its end. */
export interface EndReview {
  readonly kind: string | null;
  readonly node: string | null;
  readonly reason: string;
}

export interface SessionKeyData {
  readonly key: string;
  /** The conversation whose entries are this session's resume log. */
  readonly conversation: number;
}

/** The session a workflow's model requests are booked under, in its run's journal. */
export const WORKFLOW_SESSION = "workflow";

/** The phase row (HOST_PHASE) a run's loop writes as a client stops a CLI's turn (an Esc), else just before the end of a turn
 *  that ended interrupted, when its attached clients hold it: until the next turn starts the run reads between turns (store-view heldForClients). */
export const HELD_FOR_CLIENTS = "Held for its terminal: the turn was stopped";
