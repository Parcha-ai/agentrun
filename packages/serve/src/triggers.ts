import { KEPT_PREFIX } from "./store/store.js";
import { runsWithSettings } from "./workspace/run-settings.js";
import { commandWake, commandState, stopCommands } from "./workspace/command-watch.js";
import { hasWholeDisk, openToOutsiders } from "./workspace/outsiders.js";
// Triggers: what starts a run with no caller. A trigger is a source (one of the registry's adapters,
// trigger-adapters.ts: a schedule on a clock, a signed webhook pushed to the server) and a target (a run of an agent,
// under its own or its agent's cap when it has one, or a message to one run). They live in the store (store.triggers):
// each trigger a row, and its firings rows of their own, so a burst of firings for one trigger writes that trigger's rows only. Every change is one store
// transaction.
// A firing starts exactly once. Its key is fixed by what it fires for: the trigger and its nominal time (a schedule), or
// the trigger and the caller's Idempotency-Key (run now) or the sender's id (a webhook). A key already recorded is not
// recorded again: a firing in the history, or a sender's key kept for its day after it left the history. Then its run is
// started with the key as its origin, so a firing driven again after a restart finds its run and starts no second one.
// While the trigger's last run is active (working, or waiting on a person), a firing is `skipped`, never queued: a firing
// queued behind a run parked on a person would wait for as long as the person does. A source whose adapter says each
// firing is its own work (concurrent: a webhook with accept) starts a run per firing instead. With max_active_runs set, a
// firing past it waits for a run of the trigger to end. A firing handed to the launch hook's host with no run yet is a run
// in progress for both, until its run starts or its start_by passes (a host start begun by then holds it through the
// start), and so is one mid-hand on this server: its hook not answered yet, or its host's start being written.
// One retry policy, kept in the store: a failed try (a full server, a thrown error, a store that could not read) keeps
// the firing due with its next try in retry_at, after the wait BACKOFF_MS gives for its attempts; past the table it fails.
// A launch hook's 503 with a Retry-After is no try for HOST_ASKS_MS from the first one (failedTry).
// A failed firing counts once unless the launch hook last answered 429. FAILURES_TO_PAUSE counted failures in a row
// turn the trigger off, never a wake (store settle). A firing past its trigger's max_active_runs is no failure: it waits
// (waits_on, no try counted) and is driven again once a run of the trigger ends, read from the store by one query per tick for every waiting firing (the runner is another process: the
// store is all the two share). One timer, at the soonest next time of an enabled trigger, next try of a due firing, or
// WAIT_POLL_MS while a firing waits (LOOK_MS when it waits for a run that itself waits for a person), is armed again after each change. A next time is reckoned from the last nominal time, never from the clock, so a
// late timer does not drift. Of the times that came while the server was down, or its timer late past LATE_MS, the
// latest fires if it is within the trigger's catch-up window and the rest are one `missed` row; the schedule goes on from
// now. A failed firing queues a trigger.failed webhook message.
// With the launch hook set (trigger-launch-hook.ts), a firing that would start a run goes the same way up to the start,
// then is handed to the host instead: sent when the host takes it, a failed try (hook_failed and why) when it does not.
// A host that took a firing and then starts no run for it (its own job failed at launch) releases it: failed at once,
// host_released, or skipped, cancelled, when nothing failed (its own job was cancelled), so its trigger's room is free for
// the next firing without waiting out start_by.
// A message firing (a message_run's, a conversation's later event) is handed to the host too, as kind "message", and is
// never delivered here: the host delivers it through the API (handedMessage), and the firing is sent when it takes it.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { overCapMessage } from "@parcha/agentrun-kernel/kernel/cap";
import { randomBytes } from "node:crypto";
import { type MessageOrigin, originOf, TRIGGER_LABELS, type TriggerSource } from "./timeline/index.js";
import { agentDeleting, purgedAgent } from "./agents.js";
import { ownedElsewhere } from "./agents-store.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { EFFORTS } from "./model.js";
import { isTerminalStatus } from "./run-status.js";
import { AgentArchived, ConversationMoved, type ConversationClaim, type ConversationRow, type DeviceAdmission, type FiringChange, type FiringHold, type FiringHooked, FiringMoved, type FiringRow, type NewFiring, type StartRefusal, type Store, StoreConstraint, TriggerFull, type TriggerPatch, type TriggerRow } from "./store/index.js";
import { carriesPrevious, type Clock, EVENT_INPUT, type EventConversation, PAYLOAD_KEPT_BYTES, type PollResult, second, type Source, type TriggerAdapter, validZone } from "./trigger-adapter.js";
import { TRIGGER_ADAPTERS } from "./trigger-adapters.js";
import type { MutationKey } from "./store/mutation-receipt.js";
import { RUN_DELETED } from "./store/trigger-firings.js";
import { type Handed, handToHost, HookFailed, type HookFiring, type HookMessage, LAUNCH_HOOK_LATE_START_MS, LAUNCH_HOOK_SECRET_ENV, LAUNCH_HOOK_URL_ENV, type LaunchHook, RUN_ASKS } from "./trigger-launch-hook.js";
import { API_ONLY_ENV } from "./env-switch.js";
import { MAX_EVERY_S } from "./trigger-schedule.js";
import { endedByPerson, lastWakeAt, overAt, shownReason, stands, untold } from "./run-wake-view.js";
import type { RunCut } from "./run-cut.js";
import { earlierFirings, hostKeptUntil, spentBefore, WAKE_AT_HOST, WAKE_HOST_KEPT_MS, WAKE_HOST_WAITS, WAKE_MAYBE_MISSED, WAKE_SPENT, WAKE_SPENT_GOES_ON, WAKE_SPENT_RESTS, WAKE_UNDELIVERED, wakeEnds } from "./run-wakes-host.js";
import { CONNECTION_GATHER_MS, connection, type ConnectionEvent, connectionOf, connectionTold, gatherMs, heard } from "./wake-connection.js";
import { type HandedEvent, handedNews, newsTold, samePull, type WatchedPull } from "./wake-pull-request.js";
import { pausedFor, pausedRun } from "./host-pause.js";
import { isWaitsLine, newsAttrs, newsAsTold, newsOf, NOT_DELIVERED, NOT_STARTED, RUN, runNewsLine, WAIT_ATTR, waitOverLine, wakesLead, watchedRun, workersIn, workerWaitsLine, workerWaitsNews } from "./wake-run.js";
import { newestRootEntryOf } from "./runner/journal-reader.js";
import { type EndData, KINDS, TURN_FIGURE_FIELD } from "./runner/journal-kinds.js";
import { sleeps, wakeStands } from "./runner/wake-rows.js";
import { type RunNotice, stopMarkerOf } from "./webhooks.js";
import { teamMessageContent, LEAD, LEAD_PAUSED, startRowId, type Team, TEAM_STOPPED, teamOf, WorkerLimitsRefused, WORKER_STOPPED, PERSON_STOPPED } from "./team.js";
import { workerOf } from "./team-proof.js";
import { personStopOf } from "./team-person-stop.js";
import { anyOpen, endsShown, lostEnds, onlyWaiting, teamWake, teamWakeGoesOn, teamWakeId, waitingWorkers, type Waiting, waitOf, escapeEvent, tellNotDelivered, tellPersonStopped } from "./team-workers.js";
import { WAITS_ON_A_PERSON } from "./runs-over-store.js";
import { AUTO_PAUSED, firingKey, lastOf, LEAD_SETTLE_MS, OFF_BY_PERSON, offReason, REMOVED_BY_PERSON, removedWake, RUN_STOPPED, START_TURNED_OFF, type Wake, WAKE_ARCHIVED, WAKE_BEHIND_TURN, WAKE_CANCELLED, WAKE_GATHERS, WAKE_KEPT_PAST_MS, WAKE_KEPT_TOO_LONG, WAKE_MOVED, WAKE_NOT_ITS_OWN, WAKE_OUTSIDE, WAKE_OUTSIDE_TOO, WAKE_REMOVED, WAKE_RESTS, WAKE_SETTLE_MS, WAKE_TURNED_OFF, defused, wakeInput, wakeOf, type WakeTold, wakeToldWith, WAKE_WAITS_OVER } from "./run-wakes.js";
import { isFinalRunState } from "./store/run-states.js";
import type { GivenSecret } from "./trigger-signatures.js";
import { ID, IDEMPOTENCY_TTL_S, isObject, type Json, unknownFields } from "./validate.js";
import { capOfBody, type KnownProviders, limitsBody, limitsIssues, runLimitsOf } from "./run-limits.js";
import { currentSubscription, deviceGuidance, devicePermission, subscription, type DeviceEvent } from "./trigger-device.js";
import { BOARD_CLAP, isClapBoard } from "./trigger-board.js";
import type { EmbeddedGrants } from "./workspace/embedded-grant.js";
import { outsideWorkspace, workspaceNow } from "./workspace-scope.js";
import { DiskBusy } from "./store/server-files.js";
import type { StoreTurn } from "./store-turn.js";
import { BODY_FIELDS, commandConflict } from "./body-fields.js";

export { MAX_EVERY_S, MIN_EVERY_S } from "./trigger-schedule.js";

/** The firings each trigger keeps in its history, newest first; a firing still due is never dropped, nor a failure whose
 *  trigger.failed is not queued yet, nor a started one whose run has not ended. */
export const HISTORY_KEPT = 200;
/** The most firings a trigger holds due. Past it a webhook event and a run now are refused (429, retryable) before
 *  anything is written, and a schedule's time is skipped. */
export const DUE_KEPT = 20;
/** How long a refused event is told to wait (Retry-After). */
const FULL_RETRY_S = 30;
/** The adapters whose source a body may give: every one but those of a wake on a connection or on a run, which the server
 *  alone makes. */
function givable(adapters: readonly TriggerAdapter[]): TriggerAdapter[] {
  return adapters.filter((a) => a.id !== connection.id && a.id !== RUN);
}
/** The kinds of source a trigger may be made with: those adapters' ids. */
export const SOURCE_KINDS: readonly string[] = givable(TRIGGER_ADAPTERS).map((a) => a.id);
export const TARGET_KINDS = ["start_run", "message_run"] as const;
export const FIRING_STATUSES = ["due", "started", "sent", "skipped", "failed", "missed"] as const;
/** The reason of a firing the launch hook's host took (a 2xx) without starting its run here under the firing (RunCreate
 *  trigger_firing). */
export const HANDED_NO_RUN = "Handed to the host by the launch hook, which started no run here for it.";
/** The error code of a firing its launch hook's host released (Triggers.release): it took the firing (a 2xx) and said it
 *  will start no run for it. */
const HOST_RELEASED = "host_released";
/** The reason of such a firing; its error's message is the host's own words. */
const HOST_RELEASED_REASON = "Released by the launch hook's host, which took it and will start no run for it.";
/** Why a host releases a firing (the release body's `reason`), the first when it does not say: its job failed, or was
 *  cancelled, which is no failure of the trigger's. */
export const RELEASE_REASONS = ["failed", "cancelled"] as const;
/** The error code and the reason of a skipped firing its host released as cancelled. */
const HOST_CANCELLED = "cancelled";
const HOST_CANCELLED_REASON = "Cancelled by the launch hook's host, which took it and will start no run for it.";
/** The `details.reason` of a release refused because the firing's run started (Triggers.release), beside `details.run_id`:
 *  for a host to match without reading the words. A start refused because its host released the firing carries
 *  HOST_RELEASED there. */
const RUN_STARTED = "run_started";
/** The most characters of the host's words a release keeps. */
export const RELEASE_WORDS_MAX = 500;
/** The most of a webhook's payload a firing passes on: the rest is cut, at a character's start (trigger-adapter.ts). */
/** How late a missed time may be and still fire once, by default: an hour. */
export const CATCHUP_WINDOW_S = 3600;
/** The counted failed firings in a row that turn a trigger off. */
export const FAILURES_TO_PAUSE = 5;
/** The one backoff table: the wait before a due firing's next try, by its failed tries so far. Past it, the firing fails. */
export const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000] as const;
/** How long from its first such answer a firing whose launch hook's host asks for a moment (a 503 with a Retry-After)
 *  waits with no try counted, and the most one such wait is. */
const HOST_ASKS_MS = 60 * 60_000;
const HOST_ASKS_WAIT_MAX_MS = 5 * 60_000;
/** The answers a try is retried on: the server or its store busy for now. Any other failure ends the firing failed. */
const RETRYABLE = new Set(["rate_limited", "home_busy", "unavailable"]);
/** How often the store is read for the waiting firings whose trigger has room again: one read for all of them. One behind a
 *  run that waits for a person, which can be days, is read with the next look (LOOK_MS). */
export const WAIT_POLL_MS = 500;
/** The longest a server's timer sleeps. Servers on one store tell each other nothing: each reads it at least this often, so
 *  a time saved by a server that has gone since, or by a run's runner, is found by another. */
export const LOOK_MS = 30_000;
/** That time while a run waits for one it started: another process may write that one's news (runner/team-rows.ts tellLead). */
const TEAM_LOOK_MS = 5_000;
/** How many due triggers one read of the store takes: the rest are read next, soonest first. */
const DUE_READ = 100;
/** The most firings one server drives at once. The rest stay due in the store, no try of theirs counted, and are driven
 *  oldest first as others end. */
export const DRIVEN_AT_ONCE = 50;
/** A nominal time the timer reaches later than this was missed: the server was down, or its timer late. */
const LATE_MS = 60_000;
/** The most missed times one row counts one by one; past it the schedule jumps to now. */
const MISSED_COUNTED = 10_000;
/** How long a firing stays in a server's hand (the store's Triggers.hold) when the server goes down with it: well past what
 *  a launch hook's answer, or the write of a run, takes. */
const HOLD_MS = 2 * 60_000;
const MAX_NAME = 200;
const DAY_MS = IDEMPOTENCY_TTL_S * 1000;
/** The most keys each trigger keeps for their day past its history (an ignored request's, a pushed or run now firing's
 *  that left the history): a sender's event sent again within its day starts nothing, however many came between. Past
 *  it the oldest go first, and the log says so. */
export const SEEN_KEPT = 5_000;
/** The highest max_active_runs a trigger may set (the store's CHECK holds the same). */
export const MAX_ACTIVE_RUNS = 100;
/** A polled source's trigger setting its last check is kept in (TriggerAdapter.poll), with the sign-ins refused in a row. */
export const LAST_CHECK = "last_check";
/** The sign-ins a polled source's server refuses in a row that turn its trigger off. */
export const REFUSALS_TO_STOP = 3;
/** How long a create or a turn-on of a polled source waits for its first poll (where it starts watching) before it
 *  answers: past it, the answer goes out and the poll carries on. */
export const FIRST_POLL_WAIT_MS = 10_000;
/** Whether `adapter`'s firings are events from outside (pushed, or found by a poll), each its own, never a time. */
const eventful = (adapter: TriggerAdapter | undefined) => adapter?.delivery === "push" || adapter?.poll !== undefined;
/** A polled trigger's last check as kept (LAST_CHECK), when it reads. */
function checkOf(text: string | undefined): { at: string; ok: boolean; message: string; refused: number } | undefined {
  if (!text) return undefined;
  try {
    const value = JSON.parse(text) as { at?: unknown; ok?: unknown; message?: unknown; refused?: unknown };
    return typeof value.at === "string" && typeof value.ok === "boolean" && typeof value.message === "string" ? { at: value.at, ok: value.ok, message: value.message, refused: Number.isSafeInteger(value.refused) ? (value.refused as number) : 0 } : undefined;
  } catch {
    return undefined;
  }
}
/** Why a message_run trigger turned itself off: the run it messages is gone. */
/** How long a trigger keeps a conversation after its last event, and the most it keeps (its latest): past either, the
 *  conversation is forgotten, and its next event that opens starts a new run. */
export const CONVERSATION_KEPT_MS = 30 * 86_400_000;
export const CONVERSATIONS_KEPT = 1_000;
/** Why an event that may not open a conversation (`opens` false) is skipped when its conversation has no run to reach. */
export const NO_CONVERSATION = "no conversation";
/** Why a conversation's event is still due: the firing opening its conversation has not started its run yet. */
export const BEHIND_OPENER = "An earlier event of this conversation has not started its run yet.";
/** How long a conversation's event waits behind its opener before it reads the conversation again: no try counted. */
export const BEHIND_OPENER_MS = 1_000;
/** Why a conversation's event waits on a server with the launch hook: an earlier event of its conversation is still due,
 *  not yet answered by the host (2xx or final), and each is handed only after the one before it (drive). */
export const BEHIND_EARLIER = "An earlier event of this conversation has not been answered by the launch hook's host yet.";
/** The ends of a conversation's run after which the conversation's next event starts a new run. A completed run is
 *  followed up instead (a message opens it again), as a person's message would. */
const CONVERSATION_ENDED = new Set(["failed", "cancelled"]);
/** The conversation a firing's event is in, as its attrs keep it (receive): its key, and whether it may open one. */
function talkOf(attrs: unknown): EventConversation | undefined {
  return isObject(attrs) && typeof attrs.conversation === "string" ? { key: attrs.conversation, opens: attrs.opens !== "false" } : undefined;
}

/** Where a conversation stands at `now` (the triggers' clock), from its row (`row`), the firing that row names as its
 *  opener (`opener`) and its run's status (`runStatus`, null for a run that is gone), and nothing else:
 *  - none: no row, a row past its keep, a row whose opener ended with no run, or whose run failed or was cancelled;
 *  - opening: its opener is still due, or handed to the launch hook's host, which may still start its run;
 *  - open: its run neither failed nor was cancelled (a completed one is followed up). */
export type ConversationState = "none" | "opening" | "open";
export function conversationState(row: ConversationRow | undefined, opener: Pick<FiringRow, "state"> | undefined, runStatus: string | null | undefined, now: number): ConversationState {
  if (!row || now - row.lastAt > CONVERSATION_KEPT_MS) return "none";
  if (row.opener !== null) {
    const state = opener?.state;
    return state?.kind === "due" || (state?.kind === "awaiting_host_start" && state.startBy >= now) ? "opening" : "none";
  }
  return row.runId !== null && typeof runStatus === "string" && !CONVERSATION_ENDED.has(runStatus) ? "open" : "none";
}

/** Why a trigger of `source` and `target` is refused for its conversations, if it is: a conversation's first event starts
 *  its run, so a trigger whose source names conversations has a start_run target. */
function conversationIssues(adapters: readonly TriggerAdapter[], source: Source, target: Target | undefined): InputIssue[] {
  if (!target || target.kind === "start_run" || !adapterIn(adapters, source.kind)?.conversation?.(source)) return [];
  return [{ field: "source.conversation", reason: "not_allowed", message: "A trigger with conversations starts a run for each one, so its target is a start_run: a message_run target messages one run whatever the conversation." }];
}

/** What a source's sender keeps of a trigger, set up from here (composio-triggers.ts: Composio's trigger instance): made
 *  before the trigger is kept and undone when it is not, kept in step as the owner turns the trigger on and off (and as
 *  the server turns it off itself: offThere), removed after it. What it could not do there is answered beside the change (`said`, by its source's name: `{composio: {done:
 *  false, note}}`), and the change here holds. */
export type TriggerUpstream = {
  /** A trigger `id` of `source` being made (on or not): what it needs there made, then `keep` (the trigger's save here)
   *  given the source to keep, with what was made named in it; what `keep` answers is answered. When `keep` throws, what
   *  was made is undone and its refusal thrown. Throws the refusal when it can't be made. */
  make<T>(source: Source, id: string, enabled: boolean, keep: (source: Source) => Promise<T>): Promise<T>;
  /** A PATCH's source for the trigger that keeps `was`: the source to keep, or the refusal (thrown) of a change to what
   *  was made there. */
  patched(was: Source, given: Source): Source;
  /** The trigger `id` of `source`, turned on or off here: the same there. */
  turned(source: Source, id: string, on: boolean): Promise<Json | undefined>;
  /** The trigger `id` of `source`, deleted here: removed there, with what it keeps here for it (a sealed config). */
  removed(source: Source, id: string): Promise<Json | undefined>;
  /** The trigger `id` of `source`, still here: removed there, then `here` (its delete here) in the same step, so no other
   *  trigger's removal there reads it as still holding what they share; what it keeps here for it is left (`forgotten`
   *  drops that once the trigger is gone). Undefined when it is gone there and `here` is done; what could not be done
   *  there, said, with `here` not run. A refusal of `here`'s is thrown. */
  removedThere(source: Source, id: string, here: () => Promise<void>): Promise<Json | undefined>;
  /** What it keeps here for the trigger `id` of `source` (a sealed config), dropped once the trigger is gone here. */
  forgotten(source: Source, id: string): Promise<void>;
};

/** `max_cost_usd`: each run's cap; absent, the agent's default as it stands when the firing starts (one of the two is
 *  required: server.ts targetIssues and start). `limits`: the budgets each run's cap is split into, as a run body takes
 *  them (run-limits.ts); a target that names them and no cap is capped at their sum. */
export type Target = ({ kind: "start_run"; agent_id: string; input: Json; max_cost_usd?: number; limits?: Json; effort?: string } | { kind: "message_run"; run_id: string; input: Json; /** The run set this trigger on itself (run-wakes.ts): written by this server alone. */ wake?: Wake }) & {
  /** A start or a message of a lead's team (team.ts): written by this server alone, and its input given as it is. */
  team?: Team;
};
/** A trigger as the engine reads its row. */
type Trigger = Omit<TriggerRow, "source" | "target"> & { source: Source; target: Target };
/** What the webhook did with a trigger.failed message (webhooks.ts emitTrigger). */
type Told = "queued" | "unsaved" | "off" | "closed";
/** What a trigger.failed webhook message says (webhooks.ts). `agent_id`: the agent the trigger runs as (its row's: a
 *  start_run's agent, or the agent of the run a message_run names), so every trigger has one; `agent_name`, that agent's
 *  name as the message is built, its id when it has none (an agent no longer in the store). */
export type TriggerFailed = { trigger_id: string; name: string; agent_id: string; agent_name: string; firing_key: string; nominal_at: string; error: { code: string; message: string }; auto_paused: boolean };
/** A run's provenance, kept with its launch row: the trigger that started it, and the firing. `name`: the trigger's name as
 *  it was at the firing, put on the run so its Timeline row names the trigger without a store read (runs.ts
 *  servedTriggerRow); a rename pushes the new name (server.ts triggerChanged). */
/** `attrs`: what its source said of the event that fired it (the firing's attrs, server-written), which the run's tools
 *  may read (an email's Message-ID: email/tools.ts reads the thread it started). */
export type RunTrigger = { id: string; firing_key: string; name?: string; attrs?: Record<string, string> };
/** A host's start of a firing the launch hook handed it (Triggers.handedStart): the firing's key, the trigger, input
 *  origin and title a start here would give the run, and the target and previous-result flag it starts on
 *  (TriggerDeps.start's, so a handed run gets its target's effort and previous result as one started here does, and its
 *  effort holds when the target sets none), and `told`, the lowest cap the hook told the host for the firing
 *  (FiringRow.hooked; absent when the firing keeps none), which the run takes the lower of with the target's (toldCap);
 *  the host may lower it again. The start writes its run with the firing's start in the same write (store.runs.create `firing`), so a
 *  release of the firing meanwhile refuses it (FiringMoved) and leaves no run. `admittedAt` is the time of the host window check. */
export type HandedStart = { key: string; admittedAt: number; trigger: RunTrigger; from: MessageOrigin; title: string; target: Extract<Target, { kind: "start_run" }>; told?: FiringHooked; previous: boolean };
/** A host's delivery of a message firing the launch hook handed it (Triggers.handedMessage): the firing's key (the
 *  message's id), the trigger's origin, the bound its trigger's messages wait within, and the conversation it is an event
 *  of, all as send and converse would give TriggerDeps.message here. */
export type HandedMessage = { key: string; admittedAt: number; from: MessageOrigin; bound: { max: number; reason: string }; conversation?: string; /** A run's own wake: the others its message tells of. */ wake?: { told: { triggerId: string; key: string; reason: string }[] }; /** A team's message: whose, from its row, for the rules its target has here too (trigger-targets.ts message). */ team?: Team };
/** The engine's clock and its one timer: Date.now and setTimeout, or a test's. */
export type TriggerClock = { now(): number; arm(fire: () => void, ms: number): { clear(): void } };
export type TriggerDeps = {
  /** A trigger's turn on the store (store-turn.ts), for its removals and target edits (Triggers.edits). Without it they are
   *  ordered on this server alone. */
  onStore?: StoreTurn;
  /** Where the triggers and their firings live, and the agents they run as (an archived agent's turn off with it). */
  store: Pick<Store, "triggers" | "runs" | "agents" | "commands" | "runOfOrigin" | "readJournal"> & Partial<Pick<Store, "pairedComputers" | "runAttempts" | "settings">>;
  /** The refusal of `agentId`'s trigger of source `kind` made or turned on here, when it cannot be (the connection it
   *  needs is not there, or not that agent's: GitHub not connected). Undefined, or no such dep, when it can. */
  unavailable?(kind: string, agentId: string): ApiError | undefined | Promise<ApiError | undefined>;
  /** The credentials of a polled source of `agentId`'s trigger, read as it polls (the email account, opened); undefined
   *  when there are none it may use. */
  credentials?(kind: string, agentId: string): Promise<unknown>;
  /** What keeps a target from starting runs here, by field (its agent, its kind, its input). */
  targetIssues(target: Target, options?: { readonly awaitsEvent?: boolean }): Promise<InputIssue[]>;
  /** The providers a target's allowance may name (`limits`, run-limits.ts KnownProviders). */
  budgetProviders: KnownProviders;
  /** The refusal of a trigger aimed at `target` whose firings could never start or message a run that has what it needs
   *  (run-keys.ts firingsOwe), once its fields read; undefined, or no such dep, when there is none. */
  targetRefusal?(target: Target): Promise<ApiError | undefined>;
  /** Starts the target's run with `input`, as POST /agents/{id}/runs would, under `origin`, titled `title` (its
   *  trigger's, never its input's); its first message is the trigger's (`from`, never the person's); ApiError when
   *  refused. */
  /** `previous` true: the run is handed its trigger's previous result (its adapter's previousResult, carriesPrevious). */
  start(target: Extract<Target, { kind: "start_run" }>, input: Json, origin: RunTrigger, from: MessageOrigin, title: string, previous: boolean): Promise<{ run_id: string }>;
  /** Queues `input` for the target's run as a command row (answers false) under `key`, as the trigger's (`from`), within
   *  `bound` (store.triggers.message: at most `max` of this trigger's rows untaken for the run, else skipped with
   *  `reason`); ApiError when refused. `conversation`: the event of a conversation whose run it is, sent as POST
   *  /runs/{id}/messages sends a message (a steer while it works, the answer to its question, a follow-up that opens a
   *  completed run again), never an approval's answer or a raise, and from the trigger all the same. */
  message(target: Extract<Target, { kind: "message_run" }>, input: Json, key: string, from: MessageOrigin, bound: { max: number; reason: string }, options?: { conversation?: string; /** A wake (run-wakes.ts): it opens the run again only while its turn is over (`working`: it is not, and nothing is written), and the other firings its message tells of are settled in the same write. */ wake?: { readonly told: readonly { readonly triggerId: string; readonly key: string; readonly reason: string }[] } }): Promise<void | { skipped: string; working?: true }>;
  /** An adapter's sealed settings (over the store): a trigger's minted secret made (at its create or a rotation) and shown
   *  once, durable before it is answered; a trigger's settings removed with it. Undefined for an adapter that keeps none. */
  settings(adapterId: string): { mint(scope: string, field: string): Promise<string>; set(scope: string, field: string, value: string, as?: "utf8"): Promise<void>; remove(scope: string): Promise<void>; get(scope: string, field: string): string | undefined; refresh(scope: string): Promise<void>; unopenedAt(scope: string, field: string): boolean } | undefined;
  /** A run's status, or null when there is no such run. */
  statusOf(runId: string): Promise<string | null>;
  /** Why run `runId` takes nothing from outside now, in the words an event for it is skipped in: it waits on its person,
   *  it is archived or was cancelled, or a person stopped it. Undefined while it may. */
  closedTo(runId: string): Promise<string | undefined>;
  /** Whether the turn that run `runId` waits after was interrupted or broke off (run-wake-view.ts holdsWakes): a wake of its
   *  own that doesn't open it is held. */
  interrupted?(runId: string): Promise<boolean>;
  /** The id of the pause at a turn's figure run `runId` waits at, undefined when it waits at none. Absent: it takes no
   *  such figure. */
  turnPauseOf?(runId: string): Promise<string | undefined>;
  /** The run the store started under origin `key`, if one: a firing left due by a server that went down mid-start. A run
   *  is inserted whole (its row and launch in one transaction), so a found run started. */
  runOf(key: string): Promise<{ run_id: string } | null>;
  /** Queues a trigger.failed webhook message under `key`, the firing's (webhooks.ts emitTrigger): `off` when there is no
   *  webhook to send it to; `unsaved` or `closed` when it is not in the outbox. */
  notify(failed: TriggerFailed, key: string): Told | Promise<Told>;
  say(fields: Record<string, string | number>): void;
  clock?: TriggerClock;
  /** The sources this engine reads: the registry's (trigger-adapters.ts), unless a test gives its own. */
  adapters?: readonly TriggerAdapter[];
  /** SEEN_KEPT, unless a test gives its own. */
  seenKept?: number;
  /** The address people and senders reach this server at (AGENTRUN_PUBLIC_URL), with no trailing slash: a pushed
   *  trigger's hook_url starts with it. None: the hook's path alone. */
  publicUrl?: string;
  /** What source `kind`'s sender keeps of its triggers, when it is set up from here (TriggerUpstream); none for the rest. */
  upstream?(kind: string): TriggerUpstream | undefined;
  /** The launch hook (AGENTRUN_LAUNCH_HOOK_URL): set, a firing that would start a run here is handed to the host
   *  instead (trigger-launch-hook.ts), and so is a message firing (a message_run's, a conversation's later event): the
   *  host delivers it (handedMessage), never this server. */
  launchHook?: LaunchHook;
  /** Runs are woken here (AGENTRUN_RUN_WAKES). Without it a wake stays in the store as it is: its time passes, nothing is
   *  recorded and nothing fires, until a server with it comes. */
  wakes?: true;
  /** What everything served of a run is cut of (run-cut.ts): a wake's reason is the run's own words (view). */
  runCut?(runId: string): Promise<RunCut>;
  /** The server serves the run API only (AGENTRUN_API_ONLY=1, api-only.ts): its runs are its backend's to start. With no
   *  launch hook, a firing that would start a run here fails in HOOKLESS words, never started: a trigger kept from before
   *  the hook went (a restart without its settings) never starts a run on this server's own keys. */
  hostOnly?: boolean;
  /** A private host may explicitly reserve one board for one workspace. Never accepted from a trigger body. */
  embeddedGrant?: EmbeddedGrants;
};

/** Why a start_run firing failed on an API-only server with no launch hook (TriggerDeps.hostOnly): never retried, it
 *  counts toward its trigger's streak, so the trigger turns itself off at FAILURES_TO_PAUSE. */
export const HOOKLESS = `This server serves the run API only (${API_ONLY_ENV}=1) and has no launch hook, so its trigger firings have nowhere to go and start no run here: set ${LAUNCH_HOOK_URL_ENV} and ${LAUNCH_HOOK_SECRET_ENV}, or start the runs through the API.`;

const REAL_CLOCK: TriggerClock = {
  now: () => Date.now(),
  arm(fire, ms) {
    const timer = setTimeout(fire, ms);
    timer.unref();
    return { clear: () => clearTimeout(timer) };
  },
};
const iso = (ms: number) => new Date(ms).toISOString();
/** How many times a PATCH carrying a source is checked again when the trigger changed between its read and its write. */
const SOURCE_EDIT_TRIES = 3;
/** What a worker's wait for its person is told under, once: the run, what it waits for, and that wait's own mark. */
const waitEvent = ({ run, kind, mark }: Pick<Waiting, "run" | "kind" | "mark">): string => `${run} waits ${kind ?? ""} ${mark}`;
export { firingKey };
/** The adapter of `kind`, among `adapters`. */
const adapterIn = (adapters: readonly TriggerAdapter[], kind: string): TriggerAdapter | undefined => adapters.find((a) => a.id === kind);

/** A clock source's first time strictly after `after`, or null when it has none (or none a Date holds); a pushed
 *  source has none. */
function nextAfter(adapter: TriggerAdapter | undefined, source: Source, after: number): number | null {
  const at = adapter?.clock?.(source).next(after) ?? null;
  return at !== null && Number.isFinite(at) && Math.abs(at) <= DATE_MAX_MS ? at : null;
}

/** nextAfter for a trigger of `target`: a wake has no time past its last day, which is the one time of a wake on a
 *  connection. */
function nextFor(adapter: TriggerAdapter | undefined, source: Source, target: unknown, after: number): number | null {
  const at = nextAfter(adapter, source, after);
  const wake = wakeOf(target);
  if (wake && connectionOf(source)) return lastOf(wake) > after ? lastOf(wake) : null;
  return at !== null && wake && at > lastOf(wake) ? null : at;
}

/** A time in `zone` as a person reads it: "Nov 1, 2026, 1:30 AM PDT". */
const local = (ms: number, zone: string) => new Intl.DateTimeFormat("en-US", { timeZone: validZone(zone) ? zone : "UTC", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(ms);

/** "A, B or C". */
const either = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`);

function sourceOf(every: readonly TriggerAdapter[], value: unknown, now: number, issues: InputIssue[]): Source | undefined {
  const adapters = givable(every);
  const bad = (field: string, reason: string, message: string) => void issues.push({ field: `source${field ? `.${field}` : ""}`, reason, message });
  if (!isObject(value)) return bad("", value === undefined ? "missing" : "wrong_type", `source is an object: ${either(adapters.map((a) => a.describe))}`), undefined;
  const adapter = typeof value.kind === "string" ? adapterIn(adapters, value.kind) : undefined;
  if (!adapter) return bad("kind", "not_an_option", `source.kind is one of ${adapters.map((a) => a.id).join(", ")}`), undefined;
  return adapter.parse(value, now, bad, issues);
}

function targetOf(value: unknown, issues: InputIssue[], known: KnownProviders): Target | undefined {
  const bad = (field: string, reason: string, message: string) => void issues.push({ field: `target${field ? `.${field}` : ""}`, reason, message });
  if (!isObject(value)) return bad("", value === undefined ? "missing" : "wrong_type", "target is an object: {kind: \"start_run\", agent_id, input, max_cost_usd?, limits?, effort?} or {kind: \"message_run\", run_id, input}"), undefined;
  const before = issues.length;
  const conflict = commandConflict(value);
  if (conflict) bad(conflict.field, conflict.reason, conflict.message);
  if (value.kind === "message_run") {
    issues.push(...unknownFields(value, ["kind", "run_id", "input"]).map((i) => ({ ...i, field: `target.${i.field}` })));
    if (typeof value.run_id !== "string" || !ID.test(value.run_id)) bad("run_id", value.run_id === undefined ? "missing" : "wrong_type", "run_id is a run's id");
    if (!isObject(value.input) || typeof value.input.content !== "string") bad("input", value.input === undefined ? "missing" : "wrong_type", "input is the message, as POST /runs/{run_id}/messages takes it: {content}");
    return issues.length > before ? undefined : { kind: "message_run", run_id: value.run_id as string, input: { content: (value.input as Json).content } };
  }
  if (value.kind !== "start_run") return bad("kind", "not_an_option", `target.kind is one of ${TARGET_KINDS.join(", ")}`), undefined;
  issues.push(...unknownFields(value, ["kind", "agent_id", "input", "max_cost_usd", "limits", "effort"]).map((i) => ({ ...i, field: `target.${i.field}` })));
  if (typeof value.agent_id !== "string" || !ID.test(value.agent_id)) bad("agent_id", value.agent_id === undefined ? "missing" : "wrong_type", "agent_id is an agent's id");
  if (!isObject(value.input)) bad("input", value.input === undefined ? "missing" : "wrong_type", "input is the run's input, as POST /agents/{agent_id}/runs takes it: {content}");
  if (value.max_cost_usd !== undefined && !(typeof value.max_cost_usd === "number" && value.max_cost_usd > 0 && Number.isFinite(value.max_cost_usd))) bad("max_cost_usd", "wrong_type", "max_cost_usd is a number above 0");
  if (value.effort !== undefined && !(EFFORTS as readonly unknown[]).includes(value.effort)) bad("effort", "not_an_option", `effort is one of ${EFFORTS.join(", ")}`);
  issues.push(...limitsIssues(value, known, "target.limits"));
  if (issues.length > before) return undefined;
  const limits = runLimitsOf(value.limits);
  const cap = capOfBody(value);
  return { kind: "start_run", agent_id: value.agent_id as string, input: value.input as Json, ...(cap !== undefined ? { max_cost_usd: cap } : {}), ...(limits ? { limits: limitsBody(limits) } : {}), ...(typeof value.effort === "string" ? { effort: value.effort } : {}) };
}

/** `catchup_window_s` and `max_active_runs`, as given (absent: undefined; `max_active_runs: null`, cleared). */
function settingsOf(body: Json, issues: InputIssue[]): { catchup_window_s?: number; max_active_runs?: number | null } {
  if (body.catchup_window_s !== undefined && !(Number.isSafeInteger(body.catchup_window_s) && (body.catchup_window_s as number) >= 0 && (body.catchup_window_s as number) <= MAX_EVERY_S)) issues.push({ field: "catchup_window_s", reason: "invalid", message: `catchup_window_s is a whole number of seconds, 0 to ${MAX_EVERY_S} (0: a missed time never fires)` });
  const max = body.max_active_runs;
  if (max !== undefined && max !== null && !(Number.isSafeInteger(max) && (max as number) >= 1 && (max as number) <= MAX_ACTIVE_RUNS)) issues.push({ field: "max_active_runs", reason: "invalid", message: `max_active_runs is a whole number, 1 to ${MAX_ACTIVE_RUNS}, or null for none` });
  return { ...(typeof body.catchup_window_s === "number" ? { catchup_window_s: body.catchup_window_s } : {}), ...(typeof max === "number" || max === null ? { max_active_runs: max as number | null } : {}) };
}
const WRITABLE = BODY_FIELDS.createTrigger;

/** Why a trigger of `source` and `target` takes no max_active_runs, if it does not: any start_run trigger of a pushed
 *  or polled source does, with or without accept (set, each event starts its own run up to the cap); a schedule keeps
 *  the overlap skip, and a message_run target starts no run to bound. */
function capIssues(adapters: readonly TriggerAdapter[], source: Source, target: Target | undefined): InputIssue[] {
  if (!eventful(adapterIn(adapters, source.kind))) return [{ field: "max_active_runs", reason: "not_allowed", message: "Only a trigger of a pushed or polled source (a webhook, an email) takes max_active_runs: a schedule keeps the overlap skip. Set it to null to clear it." }];
  if (target?.kind === "message_run") return [{ field: "max_active_runs", reason: "not_allowed", message: "max_active_runs bounds the runs a trigger starts, and a message_run target starts none. Set it to null to clear it." }];
  return [];
}

/** The longest secret a sender's own may be: Stream's are 47 characters; anything near this is not a signing secret. */
const MAX_GIVEN_SECRET_CHARS = 512;

/** What is wrong with the secret given for a trigger whose sender makes its secret (`given`, Stream's): it is a string of
 *  the sender's form (the sealed store checks its length and that it has no blank space). A create never takes one: the
 *  trigger starts with none and refuses every request until it is given. */
function givenSecretIssues(given: GivenSecret, secret: unknown): InputIssue[] {
  const form = `the whole signing secret ${given.sender} shows, starting ${given.prefix}`;
  if (secret === undefined) return [{ field: "secret", reason: "missing", message: `This trigger's secret is the one ${given.sender} made: send it as secret, ${form}.` }];
  if (typeof secret !== "string") return [{ field: "secret", reason: "wrong_type", message: `secret is a string: ${form}` }];
  if (!secret.startsWith(given.prefix) || secret.length > MAX_GIVEN_SECRET_CHARS) return [{ field: "secret", reason: "invalid", message: `secret is ${form}, at most ${MAX_GIVEN_SECRET_CHARS} characters` }];
  return [];
}

/** A POST /triggers body's own fields, read as create reads them with the sources of `adapters`: its source, target,
 *  settings, name and enabled, with every issue. What it names (the agent, the run) is create's own check
 *  (TriggerDeps.targetIssues). */
function readBody(adapters: readonly TriggerAdapter[], body: Json, now: number, known: KnownProviders) {
  const issues = unknownFields(body, WRITABLE);
  const source = sourceOf(adapters, body.source, now, issues);
  const target = targetOf(body.target, issues, known);
  const settings = settingsOf(body, issues);
  if (source && typeof settings.max_active_runs === "number") issues.push(...capIssues(adapters, source, target));
  if (source) issues.push(...conversationIssues(adapters, source, target));
  if (body.name !== undefined && !(typeof body.name === "string" && body.name.trim() && body.name.length <= MAX_NAME)) issues.push({ field: "name", reason: "invalid", message: `name is a string of 1 to ${MAX_NAME} characters` });
  if (body.enabled !== undefined && typeof body.enabled !== "boolean") issues.push({ field: "enabled", reason: "wrong_type", message: "enabled is true or false" });
  return { issues, source, target, settings };
}

/** What is wrong with a POST /triggers body by itself, as create refuses it with the sources of `adapters`, all but the
 *  agent or run its target names: a template package's triggers are checked with it before any apply (templates.ts). */
export const triggerBodyIssues = (adapters: readonly TriggerAdapter[], body: Json, now: number, known: KnownProviders): InputIssue[] => readBody(adapters, body, now, known).issues;

/** A trigger is named once per agent (the store's UNIQUE (agent_id, name)): a second of the same name, at a create or a
 *  rename, is `409 name_taken`; any other error as it is. */
const nameTaken = (error: unknown, name: string): unknown =>
  error instanceof StoreConstraint && error.unique?.table === "triggers" && error.unique.columns.join(",") === "agent_id,name"
    ? new ApiError("name_taken", `This agent already has a trigger named ${name}.`)
    : error;
/** Why a trigger of an archived agent is off, and the 409 for turning one on: the agent by name. */
const archivedDetail = (name: string) => `The agent ${name} is archived: unarchive it, then turn the trigger on.`;
/** Why a trigger is off when the server turned it off, as its row keeps it (`disabled`, JSON). */
const reasonOf = (disabled: unknown): unknown => (isObject(disabled) ? disabled.reason : undefined);
/** Why a try failed, as its firing keeps it: an ApiError's code or a launch hook's (hook_failed), else internal. */
/** What a host said no in to a start or a message of a team: its code and its words, else why it did not take it. */
const hostSaid = (no: HookFailed): string => (no.hostCode ? `${no.hostCode}${no.hostWords ? `: ${no.hostWords}` : ""}` : no.message);
/** How long a message waits that its host held because the run asks its person, before it is handed again: a minute, then
 *  as long again as it has waited, a quarter of an hour at most. The host judges it anew each time. */
const runAsksAgain = (waited: number): number => Math.min(Math.max(waited, 60_000), 900_000);

const errorOf = (error: unknown) => ({ code: error instanceof ApiError || error instanceof HookFailed ? error.code : "internal", message: String((error as Error)?.message ?? error) });
/** What a failed firing's reason says of its try: a launch hook's failure and its cause; nothing for the rest. */
const failedReason = (error: unknown): string | undefined => (error instanceof HookFailed ? error.message : undefined);
/** Whether firing `firing` is one its launch hook's host released (Triggers.release), as failed or as cancelled. */
const released = (firing: FiringRow): boolean => (firing.status === "failed" && firing.error?.code === HOST_RELEASED) || (firing.status === "skipped" && firing.error?.code === HOST_CANCELLED);
/** A 422 not_due on `field` (a release's `firing_id`, a host start's `trigger_firing.firing_id`) in `message`'s words,
 *  with `details` for a host to match (RUN_STARTED, HOST_RELEASED) when given. */
const notDue = (field: string, message: string, details?: Record<string, string>) => new ApiError("input_invalid", message, { fields: [{ field, reason: "not_due", message }], ...(details ? { details } : {}) });
/** A 422 on a host's `trigger_firing` (a run's, a message's), on `field`, in `message`'s words. */
const firingRefused = (reason: string, message: string, field = "trigger_firing") => invalid([{ field, reason, message }]);
/** `work` once every work queued under `id` in `queue` before it has settled; the entry is removed once idle. */
function inLine<T>(queue: Map<string, Promise<void>>, id: string, work: () => Promise<T>): Promise<T> {
  const done = (queue.get(id) ?? Promise.resolve()).then(work);
  const turn = done.then(() => undefined, () => undefined);
  queue.set(id, turn);
  void turn.then(() => {
    if (queue.get(id) === turn) queue.delete(id);
  });
  return done;
}
/** The refusal of a host start of firing `firing`, which its host released: its words, and `details.reason`
 *  HOST_RELEASED. */
const releasedRefusal = (firing: FiringRow) => notDue("trigger_firing.firing_id", `Firing ${firing.key} starts no run: its host released it: ${firing.error?.message ?? ""}`, { reason: HOST_RELEASED });
/** How long a host start of such a firing holds its trigger's room from its check, at least: a startBy sooner than this
 *  is pushed out to it before the run is written (handedStart), so the window never closes while the run is written. */
const START_WINDOW_MS = 60_000;

/** Why a host's start is refused, in the same words from its early check (startRoom) and from its run's write. */
const LATE_START_MINUTES = LAUNCH_HOOK_LATE_START_MS / 60_000;
const startedLate = (key: string, startBy: number): string => `Firing ${key}'s host answered without starting its run, and the ${LATE_START_MINUTES} minutes after its host answered in which it may still start it have passed (start_by ${iso(startBy)}).`;
const notNow = (key: string, why: string): string => `Firing ${key} does not start now. ${why}`;
const noRoom = (active: number, max: number): string => `${active} of this trigger's runs have not ended (max_active_runs ${max}).`;

/** The room a host start found for its firing (startRoom), held until `release`: `ran` once its run is
 *  written, and the startBy it pushed out (`pushed`, from and to), put back if it writes none. */
type StartRoom = { firing: FiringRow; admittedAt: number; ran: (run: { run_id: string }) => void; release: () => void; pushed?: { from: number; to: number } };

export class Triggers {
  private readonly store: TriggerDeps["store"];
  private readonly clock: TriggerClock;
  private readonly adapters: readonly TriggerAdapter[];
  private timer?: { clear(): void };
  /** Each arm's turn: a later arm wins over one still reading the store. */
  private arming = 0;
  /** The firings in their turn, queued or being driven, by key, with that turn: a firing is asked for once at a time,
   *  and the timer arms for none of them until its turn ends. */
  private readonly driving = new Map<string, Promise<void>>();
  /** Each trigger's firings, driven one after another in the order asked: a firing's overlap check reads what the one
   *  before it settled to. */
  private readonly turns = new Map<string, Promise<void>>();
  /** Each trigger's firings mid-hand on this server, by key, with how many hold each: drive found room for it (busy) and
   *  has not yet written what came of it (sent, started, a failed try), or a host start is writing its run and has not
   *  yet started the firing with it. Either may hold a firing the other holds (its host starts it before its hook
   *  answers), so a firing leaves only once both let go. busy counts each here, but the one it checks, once with the
   *  store's firings in progress. */
  private readonly handing = new Map<string, Map<string, number>>();
  /** This server's name on the firings it has in hand (take), for the other servers on the store. */
  private readonly holder = randomBytes(12).toString("hex");
  /** Each trigger's room checks on this server (drive's, a host start's), one after another: a check's hold (handing, a
   *  start_by pushed out) is in place before the next one reads, so two never both take the one place. Removed once idle. */
  private readonly checks = new Map<string, Promise<void>>();
  /** Each firing a host start on this server is writing the run of, by key: that start's run once written, or undefined
   *  when it wrote none. Another start of the firing meanwhile answers that run (handedStart), and its drive waits for it
   *  rather than handing it again. */
  private readonly starting = new Map<string, Promise<{ run_id: string } | undefined>>();
  /** Each trigger's removals and the edits that name a target (the one way it moves to another agent), one after another
   *  on this server: a move never lands between a template update's delete of its Composio instance and its conditional
   *  delete of the row (remove), so a moved trigger never stands on an instance that delete took. Another
   *  server's wait on the trigger's turn in the store (TriggerDeps.onStore). Removed from the map once idle. */
  private readonly edits = new Map<string, Promise<void>>();
  /** Each run's wakes, told one message after another on this server (another server's wait on the run's turn in the
   *  store): the time between two is read, and the message written, with no other wake of the run in between. */
  private readonly waking = new Map<string, Promise<void>>();
  /** Work with no time of its own that this server passed over, by the firing's key (a due firing with no retry time or
   *  in another server's hand, a failure whose trigger.failed is not queued, a wake at its host, team news that did not fit): when it looks again, at
   *  the soonest, BACKOFF_MS[0] after it passed it over. `as` is what it was then (a host receipt's: its startBy): work that is
   *  something else by now is passed over anew. Forgotten once the firing is driven or over. */
  private readonly passed = new Map<string, { as: "due" | "failed" | number; at: number }>();
  /** The due firings that wait for a place among those this server drives (DRIVEN_AT_ONCE), oldest first, by key: the
   *  trigger of each. */
  private readonly line = new Map<string, string>();
  /** Whether a tick is at work: it arms the timer once it is through, so nothing else does meanwhile, and no second one
   *  reads the same rows beside it. */
  private ticking = false;
  /** While more is due than one read takes: when the first of those reads was. All that was due then is judged by that
   *  time, so none is missed only for the reads before its own. */
  private dueAsOf: number | undefined;
  /** Whether a firing waits for its trigger's room (max_active_runs), or a wake for a run at work: the timer then reads the
   *  store every WAIT_POLL_MS. */
  private waiting = false;
  /** The triggers whose day-kept keys are at their cap, said once until they are under it again. */
  private readonly seenFull = new Set<string>();
  /** Waiting firings already checked and wake times handed to the host, scoped to one park of one run. */
  private readonly pauseWakes = new Map<string, { epoch: number; looked: Set<string>; offered: Set<string> }>();
  private nextPauseSweep = 0;
  /** The polled triggers whose poll is running, one at a time each: true when it is a kick's (kick), which a time come
   *  meanwhile waits for (the first poll, the watching start, is never the reason a time is lost); false for a time's own,
   *  which a time come meanwhile skips (a server slower than every_s is never polled back to back). */
  private readonly polling = new Map<string, boolean>();
  /** The polled triggers kicked (kick), or whose time came during a kick's poll, while their poll ran: polled again once
   *  it is done, as a kick's poll (true) when a kick asked for it, else as a time's. */
  private readonly pollAgain = new Map<string, boolean>();
  /** Who waits on the poll after the one running (a kick made while it ran): told when that one is done. */
  private readonly pollWaiters = new Map<string, (() => void)[]>();
  /** Each polled trigger's count of turn-ons: a poll that sees it changed keeps nothing, its cursor read before. */
  private readonly restarts = new Map<string, number>();
  private closed = false;
  /** Aborted by close: a firing being handed to the host is cut short and left due. */
  private readonly stopping = new AbortController();

  constructor(private readonly deps: TriggerDeps) {
    this.store = deps.store;
    // The engine's one timer is the server's, whatever request armed it (a trigger made in a workspace): each tick it
    // fires runs as no request's (workspace-scope.ts), as does each firing it drives (inTurn).
    const clock = deps.clock ?? REAL_CLOCK;
    this.clock = { now: () => clock.now(), arm: (fire, ms) => clock.arm(() => outsideWorkspace(fire), ms) };
    this.adapters = deps.adapters ?? TRIGGER_ADAPTERS;
    // A pushed source's own hook path is its id, beside the trigger ids a hook path also names: none looks like one.
    const shaped = this.adapters.find((a) => a.id.startsWith("trg_"));
    if (shaped) throw new Error(`a trigger source's id never starts as a trigger's does: ${shaped.id}`);
    // A source's id is its kind, its firings' by and, for one pushed on the server's settings, its hook: one source each.
    const twice = this.adapters.find((a, i) => this.adapters.findIndex((b) => b.id === a.id) !== i);
    if (twice) throw new Error(`two trigger sources claim the id ${twice.id}${twice.push ? `, and its hook /v2/hooks/${twice.id}` : ""}: one source each`);
  }

  /** At the server's start: every enabled trigger whose source no longer reads turned off, each failure's trigger.failed
   *  queued that is not yet, each sent firing whose host's run is in the store started with it (relink), every firing an
   *  earlier server left due driven again (its origin key makes a run it already started the same run), the times missed
   *  while it was down recorded, and the timer armed. */
  async start(): Promise<void> {
    const now = this.clock.now();
    await this.offUnreadable((await this.all()).filter((t) => t.enabled && this.problem(t.source)), now);
    await this.relink();
    await this.sweepWakes();
    await this.tick();
  }

  close(): void {
    this.closed = true;
    this.stopping.abort();
    this.timer?.clear();
    this.timer = undefined;
  }

  /** Every trigger's view, or only those of the triggers whose agent `keep` takes (a scoped request's: trigger-scope.ts):
   *  no view is built for the rest. */
  async list(keep?: (agentId: string) => boolean) {
    // A run's cut is read once for all its wakes.
    const cuts = new Map<string, Promise<RunCut>>();
    const read = this.deps.runCut;
    const cut = read && ((runId: string) => cuts.get(runId) ?? cuts.set(runId, read(runId)).get(runId)!);
    return { triggers: await Promise.all((await this.all()).filter((t) => !removedWake(t) && !(teamOf(t.target) && t.target.kind === "message_run") && (keep === undefined || keep(t.agentId))).map((t) => this.view(t, cut))) };
  }

  async get(id: string) {
    return this.view(await this.need(id));
  }

  async firings(id: string) {
    await this.need(id);
    return { firings: (await this.store.triggers.firings(id)).map(firingView) };
  }

  /** One firing of trigger `id`, by its key, while the trigger keeps it (in its history, or for its key's day after):
   *  its run once started, so a sender follows the run its event opened. */
  async firing(id: string, key: string) {
    await this.need(id);
    const row = /^fir_[0-9a-f]{32}$/.test(key) ? await this.store.triggers.firing(id, key) : undefined;
    // An ignored request's key is no firing: it fired nothing.
    if (!row || row.status === "ignored") throw new ApiError("not_found", `Trigger ${id} has no firing ${key}.`);
    return firingView(row);
  }

  /** Conversation `key` of trigger `id` as a sender reads it: its state (conversationState), its run while it is open,
   *  and its last event's time. One the trigger does not keep reads as none. */
  async conversation(id: string, key: string) {
    await this.need(id);
    const { row, state } = await this.conversationOf(id, key);
    return { key, state, run_id: state === "open" ? row!.runId : null, last_at: row ? iso(row.lastAt) : null };
  }

  async create(body: Json, own: TriggerOwn = {}) {
    const now = this.clock.now();
    const { issues, source, target, settings } = readBody(this.adapters, body, now, this.deps.budgetProviders);
    // Checked as its runs are given it: the input, then the line saying what fired it (a name the trigger may yet take).
    if (target) issues.push(...(await this.deps.targetIssues(this.given(typeof body.name === "string" ? body.name.trim() : `trg_${"0".repeat(24)}`, source, target, now), { awaitsEvent: source !== undefined && takesEvent(this.adapters, { source, target }) })));
    if (issues.length || !source || !target) throw invalid(issues);
    const refused = await this.deps.targetRefusal?.(target);
    if (refused) throw refused;
    await this.needInsideForWholeDisk("", source, target);
    const agentId = await this.agentOf(target);
    if (deviceSource(source)) await this.needDeviceTarget(agentId, target, source);
    const id = `trg_${randomBytes(12).toString("hex")}`;
    const enabled = body.enabled !== false;
    // None for an agent being deleted, off too, told before anything is minted or registered upstream (the store's own
    // refusal is the backstop): the delete has listed its triggers already.
    await this.needNotDeleting(agentId);
    if (enabled) await this.needAvailable(source.kind, agentId);
    // Never made on for an archived agent: told before anything is minted (the store's own refusal is the backstop).
    if (enabled) await this.needAgentOn(agentId);
    // A scope belongs to one trigger: told before anything is minted or written (the store's scope rows are the backstop).
    if (enabled) await this.scopeFree(source, id);
    const name = typeof body.name === "string" ? body.name.trim() : id;
    const keep = async (kept: Source): Promise<{ row: TriggerRow; minted: Record<string, string> }> => {
      try {
        // Its secrets are kept before the trigger is: one whose secret cannot be kept makes none.
        const minted = await this.mint(kept, id);
        const row = await this.store.triggers.create({ id, agentId, name, enabled, source: kept, target, nextAt: enabled ? nextAfter(this.adapter(kept), kept, now) : null, catchupWindowS: settings.catchup_window_s ?? CATCHUP_WINDOW_S, ...(typeof settings.max_active_runs === "number" ? { maxActiveRuns: settings.max_active_runs } : {}), ...(own.templateId !== undefined ? { templateId: own.templateId } : {}) }, this.scopesOf(kept), own.receipt);
        return { row, minted };
      } catch (error) {
        throw (await this.scopeTaken(error, kept, id)) ?? (await this.archivedRefusal(error)) ?? nameTaken(error, name);
      }
    };
    // What its sender keeps of it is made first (Composio's instance), the trigger saved after, and what was made undone
    // there when it is not saved (the sender's own steps, one project's at a time).
    const upstream = this.deps.upstream?.(source.kind);
    const { row, minted } = upstream ? await upstream.make(source, id, enabled, keep) : await keep(source);
    // Armed before the answer: a create that answered is in effect, its first time on the timer (arm reads the store).
    await this.arm();
    // A polled source polls at once, and is answered once it has (FIRST_POLL_WAIT_MS at most): its first poll, with no
    // cursor, is where it starts watching, so mail after the answer starts runs, and the answer says the check.
    if (enabled) await this.firstPoll(asTrigger(row));
    // What it minted, shown this once, by field: a webhook's `secret`.
    return { ...(await this.view(asTrigger(row))), ...(minted as { secret?: string }) };
  }

  /** A trigger's new signing secret (POST .../secret), shown this once; the old one signs nothing from now on. A trigger
   *  whose sender makes its secret (Stream's) has none made here: refused, its secret as it was, naming PUT. */
  async rotate(id: string): Promise<Record<string, string>> {
    const trigger = await this.need(id);
    const adapter = this.adapter(trigger.source);
    if (!mints(adapter)) throw invalid([{ field: "source.kind", reason: "not_allowed", message: "Only a webhook trigger has a secret." }]);
    const given = adapter.givenSecret?.(trigger.source);
    if (given) throw invalid([{ field: "source.signature", reason: "not_allowed", message: `${given.sender} makes this trigger's secret, so none is made here: give it on the trigger's page in the console (Set secret), or with PUT /v2/triggers/${id}/secret and {"secret": "${given.prefix}..."} from the owner's signed-in session: the API token can't write a secret.` }]);
    return this.mint(trigger.source, id);
  }

  /** Gives trigger `id` the secret its sender made (PUT .../secret, Stream's), sealed and never shown. Every refusal comes
   *  before anything is written, so the trigger keeps the secret it had: a trigger that has no secret, one whose secret is
   *  made here (POST mints it), and a secret missing or not in the sender's form. */
  async give(id: string, secret: unknown): Promise<Record<string, string>> {
    const trigger = await this.need(id);
    const adapter = this.adapter(trigger.source);
    if (!mints(adapter)) throw invalid([{ field: "source.kind", reason: "not_allowed", message: "Only a webhook trigger has a secret." }]);
    const given = adapter.givenSecret?.(trigger.source);
    if (!given) throw invalid([{ field: "secret", reason: "not_allowed", message: `This trigger's secret is made by this server, never given: POST /v2/triggers/${id}/secret, with no body, makes a new one and shows it once.` }]);
    const issues = givenSecretIssues(given, secret);
    if (issues.length) throw invalid(issues);
    return this.mint(trigger.source, id, secret as string);
  }

  /** Whether `id` is a trigger of the pushed source `kind` that is on: the one a request delivered for `kind` may fire. */
  async hookable(id: string, kind: string): Promise<boolean> {
    const found = await this.pushedSource(id);
    return found !== undefined && found.on && found.source.kind === kind;
  }

  /** Trigger `id`'s source when it is a trigger of a pushed source that `takes` (as hookSource's) takes, and whether it is
   *  on, from one read of its row: what its hook checks a request against, the same work whether the id names no trigger,
   *  one that is on or one that is off (push-handler.ts). */
  async pushedSource(id: string, takes?: (source: string, target: string) => boolean): Promise<{ source: Source; on: boolean } | undefined> {
    const row = await this.store.triggers.get(id);
    const trigger = row && asTrigger(row);
    return trigger !== undefined && this.adapter(trigger.source)?.delivery === "push" && (takes === undefined || takes(trigger.source.kind, trigger.target.kind)) ? { source: trigger.source, on: trigger.enabled } : undefined;
  }

  /** The triggers of the pushed source `kind` that are on and listen on `scope` (its adapter's scopeOf): the ones an
   *  event there fires. */
  async scoped(kind: string, scope: string): Promise<string[]> {
    const adapter = adapterIn(this.adapters, kind);
    if (!adapter?.scopeOf) return [];
    return this.store.triggers.scoped(kind, scope);
  }

  /** The triggers of the pushed source `kind` that are on, with their sources: the ones a server-wide source whose
   *  triggers choose their own events (its adapter's takes) reads, for each event. */
  async listening(kind: string): Promise<{ id: string; source: Source }[]> {
    return (await this.store.triggers.all()).map(asTrigger).filter((t) => t.enabled && t.source.kind === kind).map((t) => ({ id: t.id, source: t.source }));
  }

  /** Every trigger of source `kind`, on or off, with its name and source: what a source's sender keeps of them is shared
   *  between some (composio-triggers.ts: one Composio instance per server, event and config). */
  async ofKind(kind: string): Promise<{ id: string; name: string; enabled: boolean; source: Source; updatedAt: number }[]> {
    return (await this.store.triggers.all()).map(asTrigger).filter((t) => t.source.kind === kind).map((t) => ({ id: t.id, name: t.name, enabled: t.enabled, source: t.source, updatedAt: t.updatedAt }));
  }

  /** Every trigger of source `kind` that is on, turned off because the connection it needs is gone (`disabled: {reason:
   *  "connection_lost", detail}`), and said; how many. They are kept: on again once it is back. */
  async turnOff(kind: string, detail: string): Promise<number> {
    const on = (await this.store.triggers.all()).map(asTrigger).filter((t) => t.enabled && t.source.kind === kind);
    const at = iso(this.clock.now());
    for (const t of on) {
      await this.store.triggers.update(t.id, { enabled: false, nextAt: null, disabled: { at, reason: "connection_lost", detail } });
      this.deps.say({ condition: "trigger_connection_lost", trigger: t.id, detail });
    }
    if (on.length) await this.arm();
    await this.offThere(on);
    await this.wakesOff(on);
    return on.length;
  }

  /** Agent `agentId` archived, and every trigger that runs as it (its rows: a start_run of it, a message_run to one of its
   *  runs) turned off with it in the store's one transaction (`disabled: {reason: "agent_archived", detail}`), and said;
   *  which, by name. From that commit no firing starts a run of it (store.triggers.fire refuses one, and drive skips). */
  async agentArchived(agentId: string): Promise<{ id: string; name: string }[]> {
    const name = (await this.store.agents.get(agentId))?.name ?? agentId;
    const off = await this.store.agents.archive(agentId, true, { at: iso(this.clock.now()), reason: "agent_archived", detail: archivedDetail(name) });
    if (this.store.settings) {
      for await (const id of runsWithSettings(this.store.settings, agentId, KEPT_PREFIX)) {
        await stopCommands(this.store as Store, id, "stop");
      }
    }
    for (const t of off) this.deps.say({ condition: "trigger_agent_archived", trigger: t.id, agent: agentId });
    if (off.length) await this.arm();
    const rows = (await Promise.all(off.map((t) => this.find(t.id)))).filter((t): t is Trigger => t !== undefined);
    await this.offThere(rows);
    await this.wakesOff(rows);
    return off;
  }

  /** Agent `agentId` unarchived: none of its triggers turns on again, but those its archive turned off that `turnOn`
   *  takes (by source and target), each turned on as a PATCH with enabled true does (an API-only server's with the launch
   *  hook: api-only.ts apiOnlyTurnsOn). The triggers its archive turned off that are off still, by name: each is
   *  turned on by a PATCH. One `turnOn` takes that can't be on (a schedule with no time left), or that its first check
   *  turns off again, is named: what is off is read from the store after the turn-ons, never taken from whether one
   *  resolved. */
  async agentUnarchived(agentId: string, turnOn: (trigger: { source: Source; target: Target }) => boolean = () => false): Promise<{ id: string; name: string }[]> {
    await this.store.agents.archive(agentId, false);
    const off = (await this.store.triggers.list(agentId)).map(asTrigger).filter((t) => !t.enabled && reasonOf(t.disabled) === "agent_archived");
    for (const t of off) if (turnOn(t)) await this.update(t.id, { enabled: true }, { onAgent: agentId }).catch(() => undefined);
    const ids = new Set(off.map((t) => t.id));
    return (await this.store.triggers.list(agentId)).filter((t) => ids.has(t.id) && !t.enabled).map((t) => ({ id: t.id, name: t.name }));
  }

  /** Refused (409 agent_archived) when agent `agentId` is archived: a trigger made on, turned on or aimed at it. */
  private async needAgentOn(agentId: string): Promise<void> {
    const agent = await this.store.agents.get(agentId);
    if (agent?.archivedAt != null) throw new ApiError("agent_archived", archivedDetail(agent.name));
  }

  /** Refused (409 agent_not_runnable, agents.ts agentDeleting) when agent `agentId` is being deleted: another system's
   *  agent with an archive time, which only its delete writes (agent-delete.ts); and 410 purged once it is purged (a
   *  purge that commits past this is the store's to refuse, AgentPurged). */
  private async needNotDeleting(agentId: string): Promise<void> {
    const agent = await this.store.agents.get(agentId);
    if (agent?.purgedAt != null) throw purgedAgent(agent);
    if (agent?.archivedAt != null && ownedElsewhere(agent)) throw agentDeleting(agentId);
  }

  /** The store's refusal of a trigger left on for an archived agent (an archive that committed past needAgentOn) as the
   *  same 409; undefined for any other error. */
  private async archivedRefusal(error: unknown): Promise<ApiError | undefined> {
    if (!(error instanceof AgentArchived)) return undefined;
    return new ApiError("agent_archived", archivedDetail((await this.store.agents.get(error.agentId))?.name ?? error.agentId));
  }

  /** Why a firing of a trigger of agent `agentId` is skipped, if it is: the agent is archived. */
  private async archivedSkip(agentId: string): Promise<string | undefined> {
    const agent = await this.store.agents.get(agentId);
    return agent?.archivedAt != null ? `The agent ${agent.name} is archived.` : undefined;
  }

  /** A trigger that would wake or message, from outside, a run that has the workspace's whole disk is refused as it is
   *  set, by the rule its start is held to (openToOutsiders). */
  private async needInsideForWholeDisk(id: string, source: Source, target: Target): Promise<void> {
    if (target.kind !== "message_run" || !openToOutsiders({}, [{ id, source, target }]) || !(await hasWholeDisk(this.store, target.run_id))) return;
    throw invalid([{ field: "target.run_id", reason: "not_allowed", message: `Run ${target.run_id} has the whole workspace's disk, so nothing from outside may wake or message it: only a clock's trigger (source.kind "schedule") can. Use a schedule, or have this trigger start a run of the agent (target.kind "start_run").` }]);
  }

  /** `trigger` as its firings are delivered. Nothing from outside is written into a run that has the workspace's whole
   *  disk, and none is dropped for that: a message that comes all the same opens a run of its own, as a firing of a
   *  start_run trigger of the same agent does, which sends no one_file_system. `closed`: the run it names takes nothing
   *  now (closedTo), so a firing ends skipped in those words and opens nothing (endClosed). */
  private async delivering(trigger: Trigger | undefined): Promise<(Trigger & { readonly closed?: string }) | undefined> {
    const target = trigger?.target;
    if (!trigger || target?.kind !== "message_run" || wakeOf(target) || !openToOutsiders({}, [trigger]) || !(await hasWholeDisk(this.store, target.run_id))) return trigger;
    const closed = await this.deps.closedTo(target.run_id);
    return { ...trigger, target: { kind: "start_run", agent_id: trigger.agentId, input: target.input }, ...(closed === undefined ? {} : { closed }) };
  }

  /** A firing of a trigger whose run takes nothing now (delivering `closed`), skipped in `reason`. One its host took
   *  and has not started is let go of by the same write. */
  private async endClosed(triggerId: string, { key, state }: FiringRow, reason: string): Promise<void> {
    if (state.kind === "due") await this.store.triggers.settle(triggerId, key, { status: "skipped", reason });
    else if (state.kind === "awaiting_host_start") await this.store.triggers.settle(triggerId, key, { status: "skipped", reason, receipt: state, error: { code: "not_continuable", message: reason } });
  }

  /** Refused as its connection says when a trigger of `kind` cannot be on here (unavailable). */
  private async needAvailable(kind: string, agentId: string): Promise<void> {
    const refusal = await this.deps.unavailable?.(kind, agentId);
    if (refusal) throw refusal;
  }

  /** A verified request for trigger `id` that its filter ignored, under the key its event would have: an `ignored` row
   *  kept for its day and never in the history, so the same request sent again under another label answers duplicate. A
   *  write that fails is said, and the request is still answered. */
  async ignored(id: string, eventId: string): Promise<void> {
    try {
      const trigger = await this.need(id);
      const by = trigger.source.kind;
      await this.record(trigger, { key: firingKey(by, id, eventId), by, nominalAt: Math.floor(this.clock.now() / 1000) * 1000, status: "ignored", shown: false });
    } catch (error) {
      this.deps.say({ condition: "triggers_unwritable", trigger: id, error: String((error as Error)?.message ?? error), level: "error" });
    }
  }

  /** A sensor pushes readings without holding a socket. Its cursor moves in the same
   * transaction that admits a firing, under the same due cap as every push source. */
  async receiveDevice(computer: string, event: DeviceEvent): Promise<{ key: string }[]> {
    const keys: { key: string }[] = [];
    if (this.deps.hostOnly ? !this.deps.launchHook : event.type !== BOARD_CLAP) return keys;
    let full: ApiError | undefined;
    for (const row of await this.store.triggers.all()) {
      const trigger = asTrigger(row);
      const { id, source } = trigger;
      if (!trigger.enabled || !subscription(source) || source.computer !== computer || source.event !== event.type) continue;
      const eventId = `${computer}/${event.id}`;
      const key = firingKey(source.kind, id, eventId);
      const permission = this.deps.hostOnly
        ? await devicePermission(this.store, this.deps.embeddedGrant, trigger)
        : await this.operatorBoard(trigger, computer);
      if (!permission) continue;
      const reading = event.type === "sensor.reading" && source.event === event.type
        ? { observedAt: event.observed_at, above: event.value > source.above } : undefined;
      let recorded;
      try {
        recorded = await this.record(trigger, {
          key, by: source.kind, status: "due", nominalAt: Math.floor(this.clock.now() / 1000) * 1000,
          payload: JSON.stringify(event), attrs: { computer, event: event.type, _output: permission.output },
        }, { room: true, device: { trigger, computer, pairingId: permission.pairingId, reading } });
      } catch (error) {
        if (!(error instanceof ApiError && error.code === "rate_limited")) throw error;
        // Offer the report to every subscription before asking for a retry. Each keeps its own key.
        full = error;
        continue;
      }
      if (recorded.firing.status === "ignored") continue;
      if (recorded.created) this.lineUp(id, key);
      keys.push({ key });
    }
    // A board releases the microphone peak to accepted jobs only after a 202.
    if (full && (event.type !== BOARD_CLAP || !keys.length)) throw full;
    return keys;
  }

  /** A delivered request for trigger `id` (its pushed source's checks passed, server.ts): its firing, keyed by the
   *  sender's own id for it (a webhook's `webhook-id`), with what its source says of it (`attrs`), recorded due in one
   *  write and driven after the answer. `created` false: that id's firing, as it stands, or `{ok: "duplicate"}` for a
   *  request ignored within its day. An event of a conversation trigger (`conversation`, its adapter's) keeps its
   *  conversation on the firing's attrs and is answered with it and the run it reaches (`run_id`, known at once when the
   *  conversation is open). By the conversation's state (conversationState): on none, one that may open it is recorded
   *  due as its opener, the row naming it in the same write, and one that may not is recorded `skipped`
   *  (NO_CONVERSATION) and `settled`: nothing follows. On opening or open, it is recorded due, and its drive follows. */
  async receive(id: string, eventId: string, payload: string, attrs?: Record<string, string>, conversation?: EventConversation): Promise<{ created: boolean; firing: ReturnType<typeof firingView> | { ok: "duplicate" }; settled?: boolean }> {
    const trigger = await this.need(id);
    const by = trigger.source.kind;
    const key = firingKey(by, id, eventId);
    const now = this.clock.now();
    if (wakeOf(trigger.target)) return this.receiveWake(trigger, key, payload, attrs);
    const talk = conversation && this.adapter(trigger.source).conversation?.(trigger.source) ? conversation : undefined;
    const kept = talk ? { ...attrs, conversation: talk.key, ...(talk.opens ? {} : { opens: "false" }) } : attrs;
    const firing = { key, by, nominalAt: Math.floor(now / 1000) * 1000, ...(kept && Object.keys(kept).length ? { attrs: kept } : {}) };
    // The row the state was read from is the one written on, or the state is read again (ConversationMoved).
    for (;;) {
      const read = talk ? await this.conversationOf(id, talk.key) : undefined;
      const claim: ConversationClaim | undefined = talk && read?.state === "none" ? { key: talk.key, was: read.row ? { runId: read.row.runId, opener: read.row.opener } : null, ...(talk.opens ? { opener: key } : {}), at: now } : undefined;
      const settled = claim !== undefined && claim.opener === undefined;
      let recorded: { created: boolean; firing: FiringRow };
      try {
        recorded = await this.record(trigger, { ...firing, ...(settled ? { status: "skipped" as const, reason: NO_CONVERSATION } : { status: "due" as const, payload: keptPayload(this.adapters, trigger, payload) }) }, { room: !settled, ...(claim ? { conversation: claim } : {}) });
      } catch (error) {
        if (error instanceof ConversationMoved) continue;
        throw error;
      }
      if (recorded.created && claim?.opener) await this.keptConversation(id, talk!.key);
      if (recorded.created && !settled) this.lineUp(id, key);
      if (!recorded.created && recorded.firing.status === "ignored") return { created: false, firing: { ok: "duplicate" } };
      const view = firingView(recorded.firing);
      const reaches = read?.state === "open" ? read.row!.runId : null;
      return { created: recorded.created, firing: talk ? { ...view, conversation: talk.key, run_id: view.run_id ?? reaches } : view, ...(settled ? { settled } : {}) };
    }
  }

  /** What the launch hook's host hands over of a pull request that run `runId` waits for: fired as the run's own wake is,
   *  once for its key. False when the run has no live wake for it, or it is no news. */
  async handedPull(agentId: string, runId: string, event: HandedEvent): Promise<boolean> {
    const news = handedNews(event);
    const row = news && (await this.store.triggers.list(agentId)).find((one) => one.enabled && wakeOf(one.target) && (one.target as { run_id?: unknown }).run_id === runId && samePull((one.source as { pull_request?: WatchedPull }).pull_request, event.pull));
    if (!row || this.clock.now() >= lastOf(wakeOf(row.target)!)) return false;
    await this.receive(row.id, event.key, ...newsTold(news));
    return true;
  }

  /** What the launch hook's host hands over of a connection that run `runId` waits on: as handedPull. True for every event
   *  of a live wake, one past DUE_KEPT too, which is dropped: the run is then told that there may be more. */
  async handedConnection(agentId: string, runId: string, event: ConnectionEvent): Promise<boolean> {
    const row = await this.store.triggers.get(event.wake);
    const wake = row && wakeOf(row.target);
    const place = row && connectionOf(row.source);
    if (!wake || !place || !row.enabled || row.agentId !== agentId || (row.target as { run_id?: unknown }).run_id !== runId || this.clock.now() >= lastOf(wake)) return false;
    try {
      await this.receive(row.id, event.key, ...connectionTold(place, event));
    } catch (error) {
      if (!(error instanceof ApiError && error.code === "rate_limited")) throw error;
    }
    return true;
  }

  /** The wake that waits for run `runId`: its starter's, for it alone or for any run that one started. None for a worker
   *  its lead stopped, or that was stopped with it: the lead made that end itself. */
  async starterWake(runId: string): Promise<Trigger | undefined> {
    return (await this.workerWake(runId))?.wake;
  }

  /** starterWake, with the worker's name. */
  private async workerWake(runId: string): Promise<{ readonly wake: Trigger; readonly name: string } | undefined> {
    const run = await this.store.runs.get(runId);
    const worker = run && (await workerOf(this.store, runId, run.labels));
    // A worker its lead stopped itself is no news.
    if (!worker || offReason((await this.store.triggers.get(startRowId(worker.lead, worker.name)))?.disabled) === TEAM_STOPPED) return undefined;
    const row = await teamWake(this.store, worker.lead);
    return row ? { wake: asTrigger(row), name: worker.name } : undefined;
  }

  /** What run `news.run_id` did at `marker` (an end's time, a wait's ask), told to the run that waits for it: at least
   *  once, one firing per run and moment. */
  async ranNews(news: RunNotice, marker: string, waits?: string): Promise<void> {
    const told = await this.workerWake(news.run_id);
    if (!told) return;
    const { wake, name } = told;
    // A team's message the end of a person's stop refused: its sender hears why here, nothing else having said it.
    await tellPersonStopped(this.store, news.run_id, this.clock.now());
    if (waits !== undefined && !wakesLead(waits, news.pending?.reason ?? news.pending?.pause)) return this.tellTeam(wake);
    // One stopped as it stood at its cap waits for a raise still: told as that wait, and once.
    if (waits === "stopped" && (await waitOf(this.store, news.run_id))?.kind === "budget") return this.tellTeam(wake);
    // One whose last turn broke off is told as a wait (held-waits.ts), and waits for nobody while a wake of its own is to
    // open it.
    const run = await this.store.runs.get(news.run_id);
    if (waits === "stopped" || run?.state === "stopped") {
      // Nor is a stop told that is over by now: that wake, or a message, opened the run since, or as this was read. Its next
      // end is, under that end's own mark.
      if (run?.state !== "stopped" || (waits === "stopped" && (run.endedAt === null || stopMarkerOf(run.endedAt) !== marker)) || (await sleeps(this.store, run, this.clock.now()))) return;
      const still = await this.store.runs.get(news.run_id);
      if (still?.state !== "stopped" || still.endedAt !== run.endedAt) return;
    }
    if (waits === undefined) {
      // An end from before the lead's wake is no news of its workers.
      if (Date.parse(marker) < wake.createdAt) return;
      // A run that only sleeps on a wake of its own has not ended.
      if (news.status === "completed" && this.store.settings && await commandState(this.store.settings, news.run_id)) return;
      if (news.status === "completed" && ((await wakeStands(this.store, { runId: news.run_id, agentId: news.agent_id }, this.clock.now())) || (await this.wakeToCome(news.run_id, news.agent_id)))) return;
    }
    // An end of a run its cap stopped says so, so it is not read as a new failure.
    const capped = waits === undefined && overCapMessage((await this.store.runs.get(news.run_id))?.summary ?? null) !== undefined;
    const closed = waits === undefined && !(await anyOpen(this.store, (wake.target as { run_id: string }).run_id, this.clock.now(), news.run_id));
    const said = newsAttrs(waits === undefined ? { run_id: news.run_id, ended: news.status, ...(capped ? { capped } : {}) } : { run_id: news.run_id, waits });
    // One whose person pressed Esc was told at the Esc (tellPersonStopped): the end of that wait is under the same key.
    const stands = waits === "stopped" ? (await personStopOf(this.store, news.run_id))?.stands : undefined;
    await this.tellTeam(wake, stands?.escaped ? escapeEvent(news.run_id, stands.mark) : `${news.run_id} ${marker}`, runNewsLine(news.run_id, news.status, waits, capped), { worker: name, ...said, ...(closed ? { closed: "true" } : {}) });
  }

  /** News `line` for the lead whose team's wake is `id`, under `key`; and with it, or with none, each worker that waits
   *  for its person once no other is at work, starting or asleep: every wait once, under its own mark, whatever tells of it
   *  again (another worker's wait or end, a restart). They come first, so that what is told again after a crash between the
   *  two is told already. Each firing keeps whose news it is (`worker`), for a wake that never came. */
  private async tellTeam({ id, target }: Pick<TriggerRow, "id" | "target">, key?: string, line?: string, attrs: Record<string, string> = {}): Promise<void> {
    // Where one can't be read, a wait is told on a later round; other news waits for no such read.
    const waiting = await onlyWaiting(this.store, (target as { run_id: string }).run_id, this.clock.now()).catch((error: unknown) => (line === undefined ? Promise.reject(error) : []));
    for (const { name, run, kind, mark } of waiting) {
      // A question woke the lead as it was asked, and a run's own news says itself that it waits.
      const event = waitEvent({ run, kind, mark });
      if (kind !== "question" && !key?.startsWith(`${run} `)) await this.receive(id, event, workerWaitsLine(name, kind), { worker: name, [WAIT_ATTR]: event, ...newsAttrs(workerWaitsNews(run, kind)) });
    }
    if (key !== undefined && line !== undefined) await this.receive(id, key, line, attrs);
  }

  /** Firing `key` of the team's trigger `trigger` came to nothing (a start refused, a message not taken): told to the lead
   *  by its team's wake, in fixed words, once; its list says why. */
  private async teamNews(trigger: { readonly id: string; readonly target: Target }, key: string): Promise<void> {
    const team = teamOf(trigger.target);
    const wake = team && (await teamWake(this.store, team.lead));
    // A start's row can fire twice (its own time, and by hand): while another of its firings made the run, or may still,
    // none failed.
    if (wake && trigger.target.kind === "start_run" && (await this.store.triggers.firings(trigger.id)).some((other) => other.key !== key && (other.runId !== null || other.status === "due"))) return;
    if (wake) await this.tellTeam(wake, key, trigger.target.kind === "start_run" ? NOT_STARTED : NOT_DELIVERED, { worker: team.name, ...newsAttrs({ team: trigger.target.kind === "start_run" ? "not_started" : "not_delivered" }), ...((await anyOpen(this.store, team.lead, this.clock.now())) ? {} : { closed: "true" }) });
  }

  /** Firing `key` of the team's message `trigger`, not taken by its run in the words of `reason`: skipped, and told. */
  private async teamSkipped(trigger: Trigger, key: string, reason: string): Promise<void> {
    if (!(await this.store.triggers.settle(trigger.id, key, { status: "skipped", reason }))) return;
    if (reason !== PERSON_STOPPED) return this.teamNews(trigger, key);
    await this.shutTold(trigger.id, key);
  }

  /** Firing `key` of the team's message `triggerId` met a person's stop: its sender hears these words themselves. */
  private async shutTold(triggerId: string, key: string): Promise<void> {
    const row = await this.store.triggers.get(triggerId);
    if (row) await tellNotDelivered(this.store, row, key, this.clock.now());
    await this.arm();
  }

  /** The firings of `told`, news of run `lead`'s team wake, that say an end its model was shown (endsShown): the end its
   *  worker's run stands at, under the key that end is told by. Where they are all there is to tell and no
   *  worker is open, nothing else would wake the lead: then those a `read` showed alone. None where that can't be read. */
  private async shownAlready(lead: string, told: readonly FiringRow[]): Promise<FiringRow[]> {
    const wake = teamWakeId(lead);
    try {
      const ends = new Map<string, number>();
      const about = new Map<FiringRow, string>();
      for (const firing of told) {
        const news = firing.triggerId === wake ? newsOf([firing.attrs])?.[0] : undefined;
        const run = news && "ended" in news ? await this.store.runs.get(news.run_id) : undefined;
        if (!run || !isFinalRunState(run.state) || run.endedAt === null || firing.key !== firingKey(RUN, wake, `${run.id} ${new Date(run.endedAt).toISOString()}`)) continue;
        ends.set(run.id, run.endedAt);
        about.set(firing, run.id);
      }
      let shown = ends.size ? await endsShown(this.store, lead, ends) : new Set<string>();
      // A wait for a person may be over by now, and is then dropped with no turn: it is not counted as news that wakes the lead.
      const wakes = (firing: FiringRow) => !shown.has(about.get(firing) ?? "") && !(isObject(firing.attrs) && WAIT_ATTR in firing.attrs);
      if (shown.size && !told.some(wakes) && !(await anyOpen(this.store, lead, this.clock.now()))) shown = await endsShown(this.store, lead, ends, false);
      return [...about].flatMap(([firing, run]) => (shown.has(run) ? [firing] : []));
    } catch (error) {
      this.deps.say({ condition: "triggers_unwritable", run: lead, error: (error as Error).message, level: "warn" });
      return [];
    }
  }

  /** receive, for a wake that waits for a pull request (wake-pull-request.ts) or on a connection (wake-connection.ts, with
   *  a time of its own to gather in, and its last event kept however many wait) or for the runs it started (the last open
   *  one's end: LEAD_SETTLE_MS): kept due for WAKE_SETTLE_MS, told with what else comes by then. A push (`moved`) wakes
   *  nobody: a check of an older commit not told yet is dropped with it. A closed pull request is the wake's last event.
   *  One that comes once the wake's last time is over is ignored, a push too: what came before it and waits is told as it
   *  was. */
  private async receiveWake(trigger: Trigger, key: string, payload: string, attrs: Record<string, string> = {}): Promise<{ created: boolean; firing: ReturnType<typeof firingView> | { ok: "duplicate" }; settled?: boolean }> {
    const { id } = trigger;
    const now = this.clock.now();
    const { moved, closed } = attrs;
    const place = connectionOf(trigger.source);
    const over = now >= lastOf(wakeOf(trigger.target)!);
    const recorded = await this.record(trigger, { key, by: trigger.source.kind, nominalAt: Math.floor(now / 1000) * 1000, attrs, ...(moved || over ? { status: "ignored" as const, shown: false } : { status: "due" as const, payload: cut(payload) }) }, { room: !moved && !over && !(closed && place) });
    if (over && recorded.created) return { created: true, firing: firingView(recorded.firing), settled: true };
    if (moved && !over) {
      for (const firing of await this.store.triggers.pending(id)) {
        const head = (firing.attrs as { head?: unknown } | null)?.head;
        if (firing.status === "due" && head !== undefined && head !== moved) await this.store.triggers.settle(id, firing.key, { status: "skipped", reason: WAKE_MOVED });
      }
      return recorded.created ? { created: true, firing: firingView(recorded.firing), settled: true } : { created: false, firing: { ok: "duplicate" } };
    }
    if (recorded.created) {
      await this.store.triggers.settle(id, key, place ? { retryAt: await this.gatheredAt(trigger, now), reason: WAKE_GATHERS } : { retryAt: now + (closed && watchedRun(trigger.source) !== undefined ? LEAD_SETTLE_MS : WAKE_SETTLE_MS) });
      if (closed) await this.store.triggers.update(id, { enabled: false, nextAt: null });
      await this.arm();
    } else if (recorded.firing.status === "ignored") return { created: false, firing: { ok: "duplicate" } };
    return { created: recorded.created, firing: firingView(recorded.firing) };
  }

  /** When an event that comes now to the wake `trigger` is told: with those its run's wakes gather already, else a minute on. */
  private async gatheredAt(trigger: Trigger, now: number): Promise<number> {
    const { run_id: runId } = trigger.target as { run_id: string };
    const wakes = (await this.all(runId)).filter((t) => wakeOf(t.target) && (t.target as { run_id: string }).run_id === runId);
    const waiting = (await Promise.all(wakes.map((t) => this.store.triggers.pending(t.id)))).flat().filter((f) => f.status === "due" && f.reason === WAKE_GATHERS && (f.retryAt ?? 0) > now);
    return waiting.length ? Math.min(...waiting.map((f) => f.retryAt!)) : now + CONNECTION_GATHER_MS;
  }

  /** Conversation `key` of trigger `triggerId` as the store holds it now: its row, its run's status (an open row's) and
   *  its state (conversationState). */
  private async conversationOf(triggerId: string, key: string): Promise<{ row: ConversationRow | undefined; runStatus: string | null | undefined; state: ConversationState }> {
    let row = await this.store.triggers.conversation(triggerId, key);
    let opener: FiringRow | undefined;
    // The opener's start writes its firing and the row in one write: the firing goes with the row only when the row,
    // read again, is unchanged (else a start between the two reads would read as an opener that ended with no run).
    while (row?.opener) {
      opener = await this.store.triggers.firing(triggerId, row.opener);
      const again = await this.store.triggers.conversation(triggerId, key);
      if (again?.opener === row.opener && again.runId === row.runId) break;
      row = again;
      opener = undefined;
    }
    const runStatus = row?.runId && row.opener === null ? await this.deps.statusOf(row.runId) : undefined;
    return { row, runStatus, state: conversationState(row, opener, runStatus, this.clock.now()) };
  }

  /** A conversation's event kept due behind the firing opening its conversation, read again after BEHIND_OPENER_MS. No
   *  try is counted: it has not been tried. */
  private async behind(triggerId: string, key: string): Promise<void> {
    await this.store.triggers.settle(triggerId, key, { retryAt: this.clock.now() + BEHIND_OPENER_MS, reason: BEHIND_OPENER, waitsOn: null });
  }

  /** Conversation `key` of trigger `triggerId` written now: its last event moved to now, then the trigger's conversations
   *  kept to CONVERSATION_KEPT_MS and CONVERSATIONS_KEPT. A write that fails is said, never the firing's failure. */
  private async keptConversation(triggerId: string, key: string): Promise<void> {
    const now = this.clock.now();
    try {
      await this.store.triggers.keepConversation({ triggerId, key, at: now });
      await this.store.triggers.pruneConversations(triggerId, { keptMs: CONVERSATION_KEPT_MS, kept: CONVERSATIONS_KEPT, now });
    } catch (error) {
      this.deps.say({ condition: "trigger_conversation_unkept", trigger: triggerId, error: String((error as Error)?.message ?? error) });
    }
  }

  /** PATCH: any of name, enabled, source, target, catchup_window_s and max_active_runs. Enabled again, or its source changed, a trigger goes on from now: a
   *  paused range is skipped, never caught up. Only the fields named change, applied to the trigger as it stands once
   *  the target's check is done: an edit made meanwhile keeps its own. */
  async update(id: string, body: Json, own: TriggerOwn = {}) {
    return isObject(body) && body.target !== undefined ? this.one(id, () => this.updating(id, body, own)) : this.updating(id, body, own);
  }

  private async updating(id: string, body: Json, own: TriggerOwn) {
    // A source is written only on the row it was checked against (its updatedAt): another write meanwhile (the
    // after-start seal's, a poll's next time) checks it again on the row as it is then, so a source read before a seal
    // never writes the clear value back over it.
    for (let tries = 1; ; tries++) {
      const done = await this.updateOnce(id, body, tries < SOURCE_EDIT_TRIES, own);
      if (done) return done;
    }
  }

  /** One try of `update`: undefined when its source write was refused because the trigger changed since it was read and
   *  `retry` (try again); refused on the last try, precondition_failed. */
  private async updateOnce(id: string, body: Json, retry: boolean, own: TriggerOwn) {
    const was = await this.need(id, own.onAgent);
    const issues = unknownFields(body, WRITABLE);
    // A wake is its run's: a person names it, turns it on or off, or removes it. Any other field would make it a message
    // of theirs under the run's mark.
    const wake = wakeOf(was.target);
    if (wake || teamOf(was.target)) for (const field of ["source", "target", "catchup_window_s", "max_active_runs"]) if (body[field] !== undefined) issues.push({ field, reason: "not_allowed", message: wake ? "The run set this wake on itself: rename it, turn it on or off, or delete it." : "A run made this for its team: rename it, turn it on or off, or delete it." });
    if (issues.length) throw invalid(issues);
    let source = body.source === undefined ? undefined : sourceOf(this.adapters, body.source, this.clock.now(), issues);
    const target = body.target === undefined ? undefined : targetOf(body.target, issues, this.deps.budgetProviders);
    const settings = settingsOf(body, issues);
    // A cap kept, or set, needs a pushed source and a target that starts runs: a PATCH that aims a capped trigger at a run
    // is refused unless it also sends max_active_runs: null. Taking accept away keeps it.
    const cap = settings.max_active_runs === undefined ? was.maxActiveRuns : settings.max_active_runs;
    if (typeof cap === "number" && (source || target || typeof settings.max_active_runs === "number")) issues.push(...capIssues(this.adapters, source ?? was.source, target ?? was.target));
    if (source || target) issues.push(...conversationIssues(this.adapters, source ?? was.source, target ?? was.target));
    if (body.name !== undefined && !(typeof body.name === "string" && body.name.trim() && body.name.length <= MAX_NAME)) issues.push({ field: "name", reason: "invalid", message: `name is a string of 1 to ${MAX_NAME} characters` });
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") issues.push({ field: "enabled", reason: "wrong_type", message: "enabled is true or false" });
    if (target) issues.push(...(await this.deps.targetIssues(this.given(typeof body.name === "string" ? body.name.trim() : was.name, source ?? was.source, target, this.clock.now()), { awaitsEvent: takesEvent(this.adapters, { source: source ?? was.source, target }) })));
    if (issues.length || (body.source !== undefined && !source) || (body.target !== undefined && !target)) throw invalid(issues);
    const refused = target ? await this.deps.targetRefusal?.(target) : undefined;
    if (refused) throw refused;
    const trigger = await this.need(id, own.onAgent);
    if (source && source.kind !== trigger.source.kind) throw invalid([{ field: "source.kind", reason: "not_allowed", message: "A trigger's source kind is fixed: make a new trigger for another." }]);
    // Whose secret it keeps (its sender's, or one this server made) is fixed with its scheme: make a new trigger for the other.
    if (source) {
      const [before, after] = [this.adapter(trigger.source).givenSecret?.(trigger.source), this.adapter(source).givenSecret?.(source)];
      if (before?.sender !== after?.sender) throw invalid([{ field: "source.signature", reason: "not_allowed", message: "A trigger's signature cannot move between a secret this server makes and one its sender makes (Stream's): make a new trigger for the other." }]);
    }
    // What its sender keeps of it stays as it was made (Composio's instance): only what reads it here changes.
    const upstream = this.deps.upstream?.(trigger.source.kind);
    if (source && upstream) source = upstream.patched(trigger.source, source);
    const now = this.clock.now();
    const enabled = typeof body.enabled === "boolean" ? body.enabled : trigger.enabled;
    // Aimed, given a source, or turned on: each sets it again.
    if (source || target || body.enabled === true) await this.needInsideForWholeDisk(id, source ?? trigger.source, target ?? trigger.target);
    const adapter = this.adapter(trigger.source);
    const problem = enabled && !source ? this.problem(trigger.source) : undefined;
    if (problem) throw invalid([{ field: "source", reason: "invalid", message: `This ${adapter.label} no longer reads (${problem}): give it a new source.` }]);
    const restarts = !enabled || source !== undefined || !trigger.enabled;
    const next = !enabled ? null : restarts ? nextFor(this.adapter(source ?? trigger.source), source ?? trigger.source, trigger.target, now) : trigger.nextAt;
    if (enabled && next === null && adapter.delivery === "clock") throw invalid([{ field: "enabled", reason: "invalid", message: `This ${adapter.label} has no time left to fire at: give it a new source.` }]);
    // On again, a trigger starts a new streak: a failure streak that turned it off is behind it.
    // A team's wake is off with no reason while no worker is open: a person's off then keeps it off for the next one too.
    const takesNews = trigger.disabled === null && trigger.target.kind === "message_run" && trigger.id === teamWakeId(trigger.target.run_id);
    const again: TriggerPatch = enabled && !trigger.enabled ? { failuresInARow: 0, disabled: null } : body.enabled === false && (wake ? trigger.enabled || offReason(trigger.disabled) === WAKE_RESTS || takesNews : teamOf(trigger.target) && trigger.enabled) ? { disabled: { at: iso(now), reason: OFF_BY_PERSON } } : {};
    const scopeSource = source ?? trigger.source;
    // A trigger belongs to its target's agent: aimed at another agent (or another agent's run), it moves to that agent,
    // whose one name per trigger and list of triggers it joins.
    const agentId = target ? await this.agentOf(target) : trigger.agentId;
    if (enabled && (!trigger.enabled || source || agentId !== trigger.agentId)) await this.needAvailable(scopeSource.kind, agentId);
    if (enabled) await this.scopeFree(scopeSource, trigger.id);
    if (deviceSource(scopeSource) && (enabled || target || source)) await this.needDeviceTarget(agentId, target ?? trigger.target, scopeSource);
    // Moved to an agent being deleted, off too, or turned on for one: never (the store's own refusal is the backstop).
    if (agentId !== trigger.agentId || (enabled && !trigger.enabled)) await this.needNotDeleting(agentId);
    // Turned on, or aimed elsewhere while on: never for an archived agent (the store's own refusal is the backstop).
    if (enabled && (!trigger.enabled || target)) await this.needAgentOn(agentId);
    // A polled source turned on again starts over: a poll still running from before is not its own any more.
    const polls = enabled && adapter.poll !== undefined && (!trigger.enabled || source !== undefined);
    if (polls && !trigger.enabled) this.restarts.set(id, (this.restarts.get(id) ?? 0) + 1);
    // Moved to another agent, it is no package's (its mark cleared in the same write): a template update of the agent it
    // left, or of the one it was moved back to, never takes it for one of its own. Kept in place by an apply, it is marked.
    const patch: TriggerPatch = {
      ...(agentId !== trigger.agentId ? { agentId, templateId: null } : own.templateId !== undefined ? { templateId: own.templateId } : {}),
      ...(typeof body.name === "string" ? { name: body.name.trim() } : {}), ...(source ? { source } : {}), ...(target ? { target } : {}),
      ...(settings.catchup_window_s !== undefined ? { catchupWindowS: settings.catchup_window_s } : {}),
      ...(settings.max_active_runs !== undefined ? { maxActiveRuns: settings.max_active_runs } : {}), ...again, enabled,
      // An edit that leaves the clock alone never writes the time it read: a timer may have moved it on meanwhile.
      ...(restarts ? { nextAt: next } : {}),
    };
    const conditions = { ...(source ? { ifUpdatedAt: trigger.updatedAt, ifSource: trigger.source } : {}), ...(own.onAgent !== undefined ? { ifAgent: own.onAgent } : {}) };
    const row = await this.store.triggers.update(id, patch, enabled ? this.scopesOf(scopeSource) : [], Object.keys(conditions).length ? conditions : undefined).catch(async (error: unknown) => {
      throw (await this.scopeTaken(error, scopeSource, trigger.id)) ?? (await this.archivedRefusal(error)) ?? nameTaken(error, patch.name ?? trigger.name);
    });
    const still = !row && source ? await this.store.triggers.get(id) : undefined;
    if (still && (own.onAgent === undefined || still.agentId === own.onAgent)) {
      if (retry) return undefined;
      throw new ApiError("precondition_failed", "the trigger kept changing while this edit was checked: read it again, then send the edit again");
    }
    if (!row) throw new ApiError("not_found", `no trigger ${id}`);
    // A wake turned off wakes nobody, and a worker's start starts none: not with a time that came before and still waits.
    let dropped = 0;
    if ((wake || teamOf(was.target)) && body.enabled === false) dropped = await this.dropDue(id, wake ? WAKE_TURNED_OFF : START_TURNED_OFF);
    // Any other trigger's due firings stay: each is marked, and unmarked when turned on again, for drive to read at the
    // turn of one that waits for its host.
    else if (typeof body.enabled === "boolean") await this.markOff(id, !body.enabled);
    // News only where this edit ended a wait: a wake that was off already, with nothing left to bring, changes nothing.
    if (wake && body.enabled === false && (trigger.enabled || dropped > 0)) await this.wakesOff([was]);
    // Moved to another agent, its conversations were forgotten in the store's same write (Triggers.update): its next
    // event that opens starts a run of the agent it moved to.
    // Turned on again, a polled source forgets its cursor and last check, so its first poll watches from now, and is
    // answered once it has (as a create is); an edit of its source keeps the cursor (a poll whose cursor was read on
    // another mailbox or account starts over itself) and polls at once, unawaited: that poll may start runs.
    if (polls && !trigger.enabled) await this.deps.settings(adapter.id)?.remove(id);
    await this.arm();
    if (polls && !trigger.enabled) await this.firstPoll(asTrigger(row));
    else if (polls) void this.kick(asTrigger(row));
    // Turned on or off by the owner: the same at its sender, once it holds here; what could not be done there is said.
    const said = upstream && enabled !== trigger.enabled ? await upstream.turned(row.source as Source, id, enabled) : undefined;
    return { ...(await this.view(asTrigger(row))), ...said };
  }

  /** Each due firing of `id` marked as a person turned its trigger off (`off`), or the mark taken back (hooked
   *  `off_by_person`): the server's own offs leave none. */
  private async markOff(id: string, off: boolean): Promise<void> {
    for (const f of await this.store.triggers.pending(id)) {
      if (f.status === "due" && (off || f.hooked?.off_by_person)) await this.store.triggers.hooked(id, f.key, { max_cost_usd: null, off_by_person: off });
    }
  }

  /** The trigger deleted, and what its sender keeps of it removed after (said, when it could not be: the delete holds).
   *  On its agent's condition (`onAgent`: a template update's removal), what its sender keeps goes first: one its sender
   *  did not remove is said, and the trigger is kept here as it was (its row, its package mark, its sealed config and
   *  whether it is on), for the next update to remove; once it is gone there, the trigger goes here while it is still that
   *  agent's, then what its sender kept here for it. */
  async remove(id: string, own: Pick<TriggerOwn, "onAgent"> = {}): Promise<Json | undefined> {
    return this.one(id, () => this.removing(id, own));
  }

  private async removing(id: string, own: Pick<TriggerOwn, "onAgent">): Promise<Json | undefined> {
    const trigger = await this.need(id, own.onAgent);
    // A wake a person removes is kept, off and served as gone, so its run can't set it again behind their back
    // (runner/wake-rows.ts); it is deleted with its run (forgetWakes).
    // A team's row is kept the same way: it is what proves its worker (team-stop.ts workerOf).
    if (own.onAgent === undefined && (wakeOf(trigger.target) || teamOf(trigger.target))) {
      await this.store.triggers.update(id, { enabled: false, nextAt: null, disabled: { at: iso(this.clock.now()), reason: REMOVED_BY_PERSON } });
      await this.dropDue(id, WAKE_REMOVED);
      if (wakeOf(trigger.target)) await this.sleptOut(trigger.agentId, (trigger.target as { run_id: string }).run_id);
      return void (await this.arm());
    }
    const upstream = this.deps.upstream?.(trigger.source.kind);
    if (own.onAgent === undefined) {
      await this.dropHere(trigger);
      return upstream?.removed(trigger.source, id);
    }
    const here = () => this.dropHere(trigger, own.onAgent);
    if (!upstream) return void (await here());
    const said = await upstream.removedThere(trigger.source, id, here);
    if (said !== undefined) return said;
    await upstream.forgotten(trigger.source, id);
    return undefined;
  }

  /** Trigger `id`'s firings still due, and a wake's at its host, skipped as `reason` says; a team's wake keeps whose news
   *  they held, and `held` before them. How many this call skipped. */
  private async dropDue(id: string, reason: string, held: readonly FiringRow[] = []): Promise<number> {
    let dropped = 0;
    for (const { triggerId, key, state } of await this.wakesAtHost()) {
      if (triggerId === id && state.kind === "awaiting_host_delivery" && (await this.store.triggers.settle(id, key, { status: "skipped", reason, receipt: state }))) dropped++;
    }
    const due = (await this.store.triggers.pending(id)).filter((firing) => firing.status === "due");
    const whose = workersIn([...held, ...due]);
    for (const { key } of due) if (await this.store.triggers.settle(id, key, { status: "skipped", reason, ...whose })) dropped++;
    return dropped;
  }

  /** The wakes of run `runId` put to rest, in words: a person stopped, cancelled or archived it. The run sets new ones once
   *  it goes on with a person's message. `setBy`: only those set by then. A team's wake that rests already rests anew, so a
   *  message written just before does not turn it on over this (teamWakeGoesOn). `held`: the firing that ended just before
   *  with the same words. Returns how many waiting wakes these writes took away: those with a time or an event still to
   *  come, or one that came and was not told. Of two calls at once, a wake counts for the one whose write turned it off. */
  async restWakes(agentId: string, runId: string, detail: string, setBy = Infinity, held: readonly FiringRow[] = []): Promise<number> {
    let rested = false;
    let ended = 0;
    // One that failures turned off rests too, so a later message doesn't turn it on over the stop.
    const ends = (row: TriggerRow) => row.disabled === null || offReason(row.disabled) === AUTO_PAUSED || (row.id === teamWakeId(runId) && offReason(row.disabled) === WAKE_RESTS);
    for (const read of await this.store.triggers.list(agentId)) {
      if (!wakeOf(read.target) || (read.target as { run_id: string }).run_id !== runId || read.createdAt > setBy) continue;
      // Over the row as it was read: one a person turned off or removed meanwhile keeps that word, and one whose time came
      // meanwhile is read again, so what is counted is what was written over.
      for (let row: TriggerRow | undefined = read; row && ends(row); row = await this.store.triggers.get(read.id)) {
        if (!(await this.store.triggers.update(row.id, { enabled: false, nextAt: null, ...(offReason(row.disabled) === AUTO_PAUSED ? { failuresInARow: 0 } : {}), disabled: { at: iso(this.clock.now()), reason: WAKE_RESTS, detail } }, undefined, { ifDisabled: row.disabled, ifUpdatedAt: row.updatedAt }))) continue;
        const dropped = await this.dropDue(row.id, detail, held);
        rested ||= row.disabled === null;
        // A one-time wake already told is off with no reason (advance): resting it takes nothing away.
        const wake = wakeOf(row.target)!;
        if (row.disabled === null && !wake.goal && (dropped > 0 || (row.enabled && lastOf(wake) > this.clock.now()))) ended++;
        break;
      }
    }
    if (rested) await this.sleptOut(agentId, runId);
    return ended;
  }

  /** A person wrote to run `runId` of agent `agentId`: its wakes that come again and that failures turned off go on, and,
   *  with `teams`, a lead whose team's wake rests or was turned off so hears of its workers again (teamWakeGoesOn). The
   *  message stands whether or not that could be written. */
  async personWrote(agentId: string, runId: string, teams: boolean): Promise<void> {
    const unwritable = (error: Error) => this.deps.say({ condition: "triggers_unwritable", run: runId, error: error.message, level: "warn" });
    await this.wakesGoOn(agentId, runId).catch(unwritable);
    if (teams) await teamWakeGoesOn(this.store, runId, () => this.clock.now()).catch(unwritable);
  }

  /** The own wakes of run `runId` that failures in a row turned off, and that have a time or an event
   *  to come, on again with a new row of failures. A time gone by is not caught up. */
  private async wakesGoOn(agentId: string, runId: string): Promise<void> {
    const now = this.clock.now();
    for (const row of await this.store.triggers.list(agentId)) {
      const wake = wakeOf(row.target);
      if (!wake || wake.goal || offReason(row.disabled) !== AUTO_PAUSED || (row.target as { run_id: string }).run_id !== runId || row.id === teamWakeId(runId)) continue;
      const source = row.source as unknown as Source;
      // One time alone does not come again.
      if ((source as { at?: unknown }).at !== undefined || lastOf(wake) <= now) continue;
      await this.store.triggers.update(row.id, { enabled: true, disabled: null, failuresInARow: 0, nextAt: nextFor(this.adapter(source), source, row.target, now) }, undefined, { ifDisabled: row.disabled });
      await this.arm();
    }
  }

  /** The ends of the workers of run `lead` that no turn of it heard of since its last wake message, told as its
   *  next wake does: each once, without those its model has read since, oldest end first. */
  private async endsLost(lead: string, wakes: ReadonlyMap<string, Trigger>): Promise<{ readonly at: number; readonly line: string; readonly attrs: Record<string, string> }[]> {
    const all = await this.store.triggers.firings(teamWakeId(lead));
    const said = await lastWakeAt(this.store, lead, wakes);
    const lost = all.filter((firing) => untold(firing) && overAt(firing) > said);
    if (!lost.length) return [];
    const runs = await lostEnds(this.store, lead, all, lost);
    // Where that can't be read, each is told.
    const shown = await endsShown(this.store, lead, new Map(runs.map((run) => [run.id, run.endedAt!]))).catch(() => new Set<string>());
    return Promise.all(runs.filter((run) => !shown.has(run.id)).map(async (run) => {
      const status = (await this.deps.statusOf(run.id)) ?? "completed";
      const capped = overCapMessage(run.summary) !== undefined;
      return { at: run.endedAt!, line: runNewsLine(run.id, status, undefined, capped), attrs: newsAttrs({ run_id: run.id, ended: status, ...(capped ? { capped } : {}) }) };
    }));
  }

  /** Some of `triggers` are wakes, just written off: each run that waited on one, once, is told to the run that waits for it
   *  if it waits on no wake now (sleptOut). */
  private async wakesOff(triggers: readonly Pick<Trigger, "agentId" | "target">[]): Promise<void> {
    const runs = new Map(triggers.flatMap(({ agentId, target }) => (wakeOf(target) ? [[(target as { run_id: string }).run_id, agentId] as const] : [])));
    for (const [runId, agentId] of runs) await this.sleptOut(agentId, runId);
  }

  /** Whether a wake of run `runId` that went with its connection or its source has a firing still to reach the run: that
   *  one wakes it all the same (wakeRun), so the run has not ended. Behind a launch hook none does: no delivery of a wake
   *  that is off is taken (handedMessage). */
  private async wakeToCome(runId: string, agentId: string): Promise<boolean> {
    if (this.deps.launchHook) return false;
    const gone = new Set((await this.store.triggers.list(agentId))
      .filter((row) => wakeOf(row.target) && (row.target as { run_id: string }).run_id === runId && (offReason(row.disabled) === "connection_lost" || offReason(row.disabled) === "source_unreadable"))
      .map((row) => row.id));
    if (gone.size === 0) return false;
    for (const id of gone) if ((await this.store.triggers.pending(id)).some((firing) => firing.status === "due")) return true;
    return false;
  }

  /** A wake of run `runId` was taken away with no turn: a run that had ended but for it has ended now, and the run that
   *  waits for it is told, since no change of the run will. */
  private async sleptOut(agentId: string, runId: string): Promise<void> {
    try {
      const run = await this.store.runs.get(runId);
      // One whose turn broke off waits for its person now. A cancelled one has ended, and is told as that.
      const brokeOff = run?.state === "stopped" && run.outcome === "stopped" && ((await newestRootEntryOf(this.store.readJournal(runId), [KINDS.end], BACKGROUND_CONTEXT))?.data as EndData | undefined)?.brokeOff === true;
      if (!run || (run.state !== "ended" && !brokeOff)) return;
      const wake = await this.starterWake(runId);
      if (!wake) return;
      // Under the mark every other telling of this end has (held-waits.ts, run-notices.ts tellEnd), one after a restart too: the
      // lead hears of it once. Now's where the end is from before the lead's wake was set again: it is news all the same.
      const marker = run.endedAt === null || (!brokeOff && run.endedAt < wake.createdAt) ? new Date().toISOString() : brokeOff ? stopMarkerOf(run.endedAt) : new Date(run.endedAt).toISOString();
      await this.ranNews({ run_id: runId, agent_id: agentId, agent_name: "", status: brokeOff ? "input_required" : (run.outcome ?? "completed"), title: "" }, marker, brokeOff ? "stopped" : undefined);
    } catch (error) {
      this.deps.say({ condition: "triggers_unwritable", run: runId, error: String((error as Error)?.message ?? error), level: "warn" });
    }
  }

  /** The wakes of run `runId`, deleted with it: the removed ones too, whose reasons are the run's own words. */
  async forgetWakes(runId: string): Promise<void> {
    this.pauseWakes.delete(runId);
    for (const trigger of await this.all(runId)) if (wakeOf(trigger.target) && (trigger.target as { run_id: string }).run_id === runId) await this.store.triggers.remove(trigger.id);
  }

  /** forgetWakes, at the start, for each run that went while no server saw to its wakes. */
  private async sweepWakes(): Promise<void> {
    const runs = new Set((await this.all()).filter((t) => wakeOf(t.target)).map((t) => (t.target as { run_id: string }).run_id));
    for (const id of runs) {
      const run = await this.store.runs.get(id);
      if (!run || run.purgedAt !== null) await this.forgetWakes(id);
    }
  }

  /** `value` as a create keeps a source (its adapter's defaults filled in: a feed's every_s), or undefined when a create
   *  would refuse it. */
  sourceAsKept(value: unknown): Source | undefined {
    const issues: InputIssue[] = [];
    const source = sourceOf(this.adapters, value, this.clock.now(), issues);
    return issues.length ? undefined : source;
  }

  /** A deleted agent's trigger (agent-delete.ts), its first half: what its sender keeps of it removed there, the trigger
   *  kept here, so a failure, or a stop before the second half (removeHere), leaves the row that names what is left to
   *  remove for the next delete to find. Throws `unavailable` with what could not be done there. */
  async removeThere(id: string): Promise<void> {
    const trigger = await this.needKept(id);
    const said = await this.deps.upstream?.(trigger.source.kind)?.removed(trigger.source, id);
    if (said === undefined) return;
    const notes = isObject(said) ? Object.values(said).flatMap((one) => (isObject(one) && typeof one.note === "string" ? [one.note] : [])) : [];
    throw new ApiError("unavailable", `What ${trigger.source.kind} keeps of the trigger ${id} is not removed there yet${notes.length ? ` (${notes.join(" ")})` : ""}.`, { retry_after_ms: 5_000 });
  }

  /** The second half's first part, once removeThere is done: the trigger's adapter settings removed, its row kept. */
  async removeSettings(id: string): Promise<void> {
    await this.dropSettings(await this.needKept(id));
  }

  /** The second half, once removeThere is done: the trigger deleted here, its adapter settings and then its row. */
  async removeHere(id: string): Promise<void> {
    await this.dropHere(await this.needKept(id));
  }

  /** A trigger's adapter settings (a webhook's secret, a poll's cursor) removed; nothing else of it. */
  private async dropSettings(trigger: Trigger): Promise<void> {
    if (this.adapter(trigger.source)?.settings?.scope === "trigger") await this.deps.settings(trigger.source.kind)?.remove(trigger.id);
  }

  /** The trigger's settings and row removed. Without `onAgent`, its settings first, then its row: the settings have no
   *  link to the row, so a failure or a stop between the two leaves the row, which the next remove finds, never settings
   *  with no trigger left to name them. With `onAgent` (a template update's removal), the row first, on its agent's
   *  condition compared in the delete, then its settings: a trigger moved to another agent meanwhile keeps both. A stop
   *  between the two there leaves settings no row names (keyed by an id never used again), never a moved trigger
   *  without its own. */
  private async dropHere(trigger: Trigger, onAgent?: string): Promise<void> {
    if (onAgent === undefined) {
      await this.dropSettings(trigger);
      await this.store.triggers.remove(trigger.id);
    } else {
      if (!(await this.store.triggers.remove(trigger.id, { ifAgent: onAgent }))) throw new ApiError("not_found", `no trigger ${trigger.id} on the agent ${onAgent}`);
      await this.dropSettings(trigger);
    }
    await this.arm();
  }

  /** Run now: one firing per Idempotency-Key, driven before the answer. `created` false: the key's firing, as it stands. */
  async fire(id: string, idempotencyKey: string): Promise<{ created: boolean; firing: ReturnType<typeof firingView> }> {
    const trigger = await this.need(id);
    if (deviceSource(trigger.source)) {
      if (this.deps.hostOnly || trigger.source.event !== BOARD_CLAP) throw invalid([{ field: "source", reason: "not_allowed", message: "Only the paired device can deliver this event." }]);
      await this.needOperatorTarget(trigger.agentId, trigger.target);
    }
    const key = firingKey("manual", id, idempotencyKey);
    const now = this.clock.now();
    const recorded = await this.record(trigger, { key, by: "manual", nominalAt: Math.floor(now / 1000) * 1000, status: "due" }, { room: true });
    if (!recorded.created) return { created: false, firing: firingView(recorded.firing) };
    await this.inTurn(id, key);
    return { created: true, firing: firingView((await this.store.triggers.firing(id, key)) ?? recorded.firing) };
  }

  // ---- the timer and the firings --------------------------------------------------------------------------------------

  /** The enabled triggers whose next time has come, soonest first, DUE_READ of them (the timer comes straight back for
   *  the rest): each one's firings recorded and its next time moved on, in one write each; then each failure's
   *  trigger.failed queued that is not yet, each due firing whose time has come driven, each waiting firing whose trigger
   *  has room again driven (one read for all of them), and the timer armed again. */
  private async tick(): Promise<void> {
    this.timer = undefined;
    if (this.closed || this.ticking) return;
    const now = this.clock.now();
    this.ticking = true;
    try {
      const asOf = this.dueAsOf ?? now;
      const due = await this.dueBy(asOf, DUE_READ);
      this.dueAsOf = due.length === DUE_READ ? asOf : undefined;
      // One whose source no longer reads is turned off alone, so it neither stalls the others nor reads as a failure.
      const unreadable = due.filter((t) => this.problem(t.source));
      await this.offUnreadable(unreadable, now);
      for (const trigger of due) if (!unreadable.includes(trigger)) await this.advance(trigger, asOf);
      // One its host's start is writing is that start's until it ends, as in arm (startHold arms again if it wrote no run).
      // A wake its host has not delivered in its window is due again, its host asked about it by the same key.
      if (((await this.wakesAtHost())[0]?.startBy ?? Infinity) < now) await this.store.triggers.wakesBack(now);
      for (const { triggerId, key, startBy } of await this.teamAtHost()) {
        if (startBy === null || startBy >= now) break;
        if (this.tooSoon(key, startBy, now)) continue;
        const trigger = await this.find(triggerId);
        // A start can write its run before linking the firing. A delivery or a longer start window may also
        // have replaced the receipt since the scan.
        if (trigger && offReason(trigger.disabled) !== TEAM_STOPPED &&
            (await this.store.triggers.firing(triggerId, key))?.startBy === startBy &&
            (trigger.target.kind !== "start_run" || !(await this.deps.runOf(key)))) {
          try {
            await this.teamNews(trigger, key);
          } catch (error) {
            if (!(error instanceof ApiError && error.code === "rate_limited")) throw error;
            // Leave this receipt for another pass. The full wake needs pending() below to make room.
            this.passOver(key, startBy);
            continue;
          }
        }
        // Mark only after recording. A crash or another server repeats the same wake key.
        await this.store.triggers.teamWindowSeen(triggerId, key, startBy);
      }
      const pending = await this.store.triggers.pending();
      const asleep = await this.asleep(pending);
      for (const firing of pending) {
        if (asleep.has(firing.triggerId)) continue;
        const { state } = firing;
        // One passed over waits out its time (arm), whatever else brought this tick.
        if (state.kind === "failed" && !this.tooSoon(firing.key, "failed", now)) {
          this.passOver(firing.key, "failed");
          await this.notifyFailed(firing.triggerId, firing.key);
        } else if (state.kind === "due" && state.waitsOn === null && (state.retryAt === null || state.retryAt <= now) && !this.tooSoon(firing.key, "due", now)) this.lineUp(firing.triggerId, firing.key);
      }
      // A separate runner can resume or end the run without another firing here. Check at the ordinary
      // look interval, not on every tick of a busy server.
      if (this.pauseWakes.size && now >= this.nextPauseSweep) {
        for (const [id, kept] of this.pauseWakes) {
          const run = await this.store.runs.get(id);
          if (this.pauseWakes.get(id) === kept && (run?.state !== "parked" || run.epoch !== kept.epoch)) this.pauseWakes.delete(id);
        }
        this.nextPauseSweep = now + LOOK_MS;
      }
      const waiting = (await this.store.triggers.waiting(now)).filter((f) => !asleep.has(f.triggerId));
      this.waiting = waiting.some((f) => !f.parked);
      // One on a held run is not free: it is looked at again only once it is kept no longer, to be dropped.
      for (const firing of waiting) if (firing.free || (firing.heldTarget !== undefined ? await this.keptNoLonger(firing.heldTarget, firing.nominalAt, now) : firing.parked && (await this.parkedAtFigure(firing)))) this.lineUp(firing.triggerId, firing.key);
    } catch (error) {
      // The store did not answer: the timer tries again after the backoff table's first wait.
      this.deps.say({ condition: "triggers_unreadable", error: String((error as Error)?.message ?? error), level: "error" });
      if (!this.closed) this.timer = this.clock.arm(() => void this.tick(), BACKOFF_MS[0]);
      return;
    } finally {
      this.ticking = false;
    }
    await this.arm();
  }

  private wakesAtPause(runId: string, epoch: number) {
    const kept = this.pauseWakes.get(runId);
    if (kept?.epoch === epoch) return kept;
    const fresh = { epoch, looked: new Set<string>(), offered: new Set<string>() };
    this.pauseWakes.set(runId, fresh);
    return fresh;
  }

  /** Whether waiting `firing` is a wake of a run that has since parked at its turn's figure: it waits for the turn's end,
   *  but its host is handed it there (wakeRun), as one that came due during the pause. */
  private async parkedAtFigure({ key, state }: FiringRow): Promise<boolean> {
    const runId = state.kind === "due" && state.waitsOn?.startsWith("turn:") ? state.waitsOn.slice("turn:".length) : undefined;
    if (runId === undefined || !this.deps.launchHook || !this.deps.turnPauseOf) return false;
    const run = await this.store.runs.get(runId);
    if (run?.state !== "parked") return false;
    const { looked } = this.wakesAtPause(runId, run.epoch);
    if (looked.has(key)) return false;
    let pause: string | undefined;
    try {
      pause = await this.deps.turnPauseOf(runId);
    } catch (error) {
      // Leave this wake for the next look and keep checking the others.
      this.deps.say({ condition: "triggers_unreadable", error: String((error as Error)?.message ?? error), level: "error" });
      return false;
    }
    looked.add(key);
    return pause !== undefined;
  }

  /** `work` on trigger `id` once every edit or removal of it asked before has settled (edits). Neither update nor remove
   *  calls the other, so a turn never waits on itself. Only a target edit takes a turn: any other edit runs beside one, as
   *  concurrent edits each keep their change (trigger-engine.test.mjs, two edits at once, one a target whose check is
   *  slow: the source edit lands while the target's check waits). One racing a removal writes its row while the row is
   *  there, or finds it gone (not_found): the store's update changes no row a delete took. */
  private one<T>(id: string, work: () => Promise<T>): Promise<T> {
    const { onStore } = this.deps;
    return inLine(this.edits, id, onStore ? () => onStore(id, work) : work);
  }

  /** `check` on trigger `triggerId` once every room check of it asked before has settled (checks). A check reads the store
   *  and holds what it found (hold, a start_by pushed out); it never waits on a hook or a start. */
  private checked<T>(triggerId: string, check: () => Promise<T>): Promise<T> {
    return inLine(this.checks, triggerId, check);
  }

  /** Firing `key` of `triggerId` held mid-hand (handing) until the returned release, counted: held while any of its
   *  holders has not released. A release lets go once, however often it is called. */
  private hold(triggerId: string, key: string): () => void {
    let keys = this.handing.get(triggerId);
    if (!keys) this.handing.set(triggerId, (keys = new Map()));
    const held = keys;
    held.set(key, (held.get(key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = held.get(key)! - 1;
      if (left > 0) return void held.set(key, left);
      held.delete(key);
      if (held.size === 0 && this.handing.get(triggerId) === held) this.handing.delete(triggerId);
    };
  }

  /** Firing `key` of `triggerId` in this server's hand for the other servers on the store, until `release`, and what they
   *  had in hand before it. Taken before the firing is read, so one they let go of is read as they left it. */
  private async take(triggerId: string, key: string, kind: FiringHold["kind"]): Promise<{ others: FiringHold[]; release: () => Promise<void> }> {
    const mine: FiringHold = { key, holder: this.holder, kind };
    const now = this.clock.now();
    const others = await this.store.triggers.hold(triggerId, mine, { now, until: now + HOLD_MS });
    return {
      others,
      release: () => this.store.triggers.letGo(triggerId, mine).catch((error: unknown) => {
        // Left behind, it counts for nothing past HOLD_MS.
        if (!this.closed) this.deps.say({ condition: "trigger_hold_kept", trigger: triggerId, firing: key, error: String((error as Error)?.message ?? error), level: "error" });
      }),
    };
  }

  /** Firing `key`, `as` it is, passed over now: looked at again BACKOFF_MS[0] from now (passed). When that is. */
  private passOver(key: string, as: "due" | "failed" | number): number {
    const at = this.clock.now() + BACKOFF_MS[0];
    this.passed.set(key, { as, at });
    return at;
  }

  /** When firing `key`, `as` it is, is looked at again: the time kept since it was first passed over, else from now. */
  private lookAt(key: string, as: "due" | "failed" | number): number {
    const kept = this.passed.get(key);
    return kept?.as === as ? kept.at : this.passOver(key, as);
  }

  /** Whether firing `key`, `as` it is, was passed over and its time to be looked at again has not come at `now`. */
  private tooSoon(key: string, as: "due" | "failed" | number, now: number): boolean {
    const kept = this.passed.get(key);
    return kept?.as === as && kept.at > now;
  }

  /** `key`'s firing driven once this server has a place for it (DRIVEN_AT_ONCE), unless it is in hand already. */
  private lineUp(triggerId: string, key: string): void {
    if (!this.driving.has(key)) this.line.set(key, triggerId);
    this.next();
  }

  /** The firings in line driven, oldest first, while there is a place. One whose trigger is driving another keeps its
   *  place in the line, for it would only wait its turn. */
  private next(): void {
    for (const [key, triggerId] of this.line) {
      if (this.closed || this.driving.size >= DRIVEN_AT_ONCE) return;
      if (this.turns.has(triggerId)) continue;
      this.line.delete(key);
      if (!this.starting.has(key)) void this.inTurn(triggerId, key);
    }
  }

  /** `key`'s firing driven after every firing of its trigger asked before it: at once, whatever is in line (a person's run
   *  now, which is answered with what came of it). */
  private inTurn(triggerId: string, key: string): Promise<void> {
    const known = this.driving.get(key);
    if (known) return known;
    const turn = (this.turns.get(triggerId) ?? Promise.resolve()).then(() => outsideWorkspace(() => this.drive(triggerId, key)));
    this.line.delete(key);
    this.passed.delete(key);
    this.turns.set(triggerId, turn);
    this.driving.set(key, turn);
    void turn.finally(() => {
      this.driving.delete(key);
      if (this.turns.get(triggerId) === turn) this.turns.delete(triggerId);
      this.next();
      // A firing still due after its turn (a retry) is armed for again, once the line is through: the timer reads them all.
      if (this.line.size === 0) void this.arm();
    });
    return turn;
  }

  /** Each of `triggers` turned off, with why its source no longer reads, and said. */
  private async offUnreadable(triggers: Trigger[], now: number): Promise<void> {
    for (const t of triggers) {
      const detail = this.problem(t.source)!;
      await this.store.triggers.update(t.id, { enabled: false, nextAt: null, disabled: { at: iso(now), reason: "source_unreadable", detail } });
      this.deps.say({ condition: "trigger_source_unreadable", trigger: t.id, error: detail, level: "warn" });
    }
    // Beside the tick, which holds the timer (ticking): a slow sender never holds the other triggers.
    void this.offThere(triggers);
    await this.wakesOff(triggers);
  }

  /** Records `trigger`'s firings up to now and moves its next time on from the last nominal one, in one write. Of the
   *  times that have come, the latest fires (on time, or late within catchup_window_s: a catch-up, under its own nominal
   *  key), and every other is one `missed` row with their count. A one-time schedule, or one that never fires again, is
   *  turned off. Only while the time it read is still the trigger's next: else another server's timer took it, or an edit
   *  moved it, and nothing is written. */
  private async advance(trigger: Trigger, now: number): Promise<void> {
    const adapter = this.adapter(trigger.source);
    // A pushed source has no next time, so it is never here.
    const clock = adapter.clock?.(trigger.source);
    if (!clock) return;
    if (adapter.poll) return this.pollDue(trigger, adapter, clock, now);
    const by = adapter.id;
    // A wake that comes late still wakes its run, once, however late: the run sleeps until it does.
    const wake = wakeOf(trigger.target);
    const windowMs = wake ? Infinity : (trigger.catchupWindowS ?? CATCHUP_WINDOW_S) * 1000;
    const first = trigger.nextAt!;
    const last = clock.latest(first, now);
    const nextOf = (after: number) => {
      const at = clock.next(after);
      return at !== null && Number.isFinite(at) && Math.abs(at) <= DATE_MAX_MS ? at : null;
    };
    // The times from first to last: an interval's counted on its grid, a cron line's walked, at most MISSED_COUNTED.
    let count = 1;
    let capped = false;
    if (clock.step) count += (last - first) / clock.step;
    else for (let at = first; at < last; count++) {
      if (count === MISSED_COUNTED) {
        capped = true;
        break;
      }
      at = nextOf(at) ?? last;
    }
    const late = now - last;
    const fires = late <= LATE_MS || late <= windowMs;
    // Capped, the times counted are all before the last: every one of them was missed, and more besides.
    const missed = capped || !fires ? count : count - 1;
    // Every time reckoned before anything is written: a source that throws leaves the trigger as it was.
    const following = nextOf(last);
    const next = wake && following !== null && following > lastOf(wake) ? null : following;
    // A disk hold delays this turn. Keep one due firing, even across several
    // ticks, and leave a one-time wake enabled until it can be delivered.
    if (wake && trigger.target.kind === "message_run" && await this.store.runs.diskHeld?.(trigger.target.run_id)) {
      const due = (await this.store.triggers.pending(trigger.id)).some(f => f.status === "due");
      await this.store.triggers.record(trigger.id, due ? [] : [
        { key: firingKey(by, trigger.id, second(first)), by, nominalAt: first, status: "due" },
      ], { patch: { nextAt: next }, ifNextAt: first });
      return;
    }
    const firings: NewFiring[] = [];
    if (missed > 0) firings.push({ key: firingKey(by, trigger.id, `missed\n${second(first)}`), by, nominalAt: first, status: "missed", count: missed, reason: `The server was down or its timer late: ${missed === 1 && !capped ? "this time was" : `${missed}${capped ? " or more" : ""} times from this one were`} not fired.` });
    // A full trigger skips its time, never queues a 21st.
    const full = (await this.store.triggers.pending(trigger.id)).filter((f) => f.status === "due").length >= DUE_KEPT;
    if (fires) firings.push({ key: firingKey(by, trigger.id, second(last)), by, nominalAt: last, ...(full ? { status: "skipped" as const, reason: `${DUE_KEPT} earlier firings are still waiting to reach the run.` } : { status: "due" as const }), ...(late > LATE_MS ? { catchUp: true } : {}) });
    const taken = await this.store.triggers.record(trigger.id, firings, { patch: { nextAt: next, ...(next === null ? { enabled: false } : {}) }, ifNextAt: first });
    if (taken) await this.prune(trigger);
  }

  /** A polled source's time come: its next time moved on from the latest that has come (a time it was not there for is no
   *  `missed` row: what came meanwhile is still there to read), then its poll, off the timer, so a slow server never
   *  holds the other triggers. With one still running for it: once that one is done when it is a kick's (pollDone),
   *  else skipped. A time another server took is that server's to poll. */
  private async pollDue(trigger: Trigger, adapter: TriggerAdapter, clock: Clock, now: number): Promise<void> {
    const last = clock.latest(trigger.nextAt!, now);
    const next = clock.next(last);
    const taken = await this.store.triggers.update(trigger.id, { nextAt: next !== null && Number.isFinite(next) && Math.abs(next) <= DATE_MAX_MS ? next : null }, undefined, { ifNextAt: trigger.nextAt! });
    if (!taken) return;
    const running = this.polling.get(trigger.id);
    if (running !== undefined) return void (running && !this.pollAgain.has(trigger.id) && this.pollAgain.set(trigger.id, false));
    this.polling.set(trigger.id, false);
    void this.polled(trigger, adapter, last, now).finally(() => this.pollDone(trigger.id));
  }

  /** A poll of `trigger` now, answered once the poll that answers it is done: its own, or, when an edit of its source
   *  drops its result (polled), the one after it, which it asks for at once; when one is running, the one after that. */
  private kick(trigger: Trigger, waitedFor = true): Promise<void> {
    const adapter = this.adapter(trigger.source);
    if (!adapter.poll || this.closed) return Promise.resolve();
    if (this.polling.has(trigger.id)) {
      this.pollAgain.set(trigger.id, true);
      return new Promise<void>((done) => this.pollWaiters.set(trigger.id, [...(this.pollWaiters.get(trigger.id) ?? []), done]));
    }
    const now = this.clock.now();
    this.polling.set(trigger.id, waitedFor);
    return this.polled(trigger, adapter, now, now).then(
      (kept) => {
        // Dropped for an edit of its source: the poll after it (the edit's) runs at once, and is the one this answers by.
        const after = kept || this.closed ? undefined : new Promise<void>((done) => this.pollWaiters.set(trigger.id, [...(this.pollWaiters.get(trigger.id) ?? []), done]));
        if (after) this.pollAgain.set(trigger.id, true);
        this.pollDone(trigger.id);
        return after;
      },
      (error: unknown) => {
        this.deps.say({ condition: "trigger_poll_unrecorded", trigger: trigger.id, error: String((error as Error)?.message ?? error), level: "error" });
        this.pollDone(trigger.id);
      },
    );
  }

  /** `trigger`'s first poll (made, or turned on again) kicked and waited on, FIRST_POLL_WAIT_MS at most. */
  private async firstPoll(trigger: Trigger): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((done) => {
      timer = setTimeout(done, FIRST_POLL_WAIT_MS);
      timer.unref?.();
    });
    await Promise.race([this.kick(trigger), bound]).finally(() => clearTimeout(timer));
  }

  /** `id`'s poll done: a kick, or a time come during a kick's poll, polls now, once however many came, the trigger read
   *  again (on, and as it is now). A time come during this one skips, as during a time's own. */
  private pollDone(id: string): void {
    this.polling.delete(id);
    const again = this.pollAgain.get(id);
    this.pollAgain.delete(id);
    const waiters = this.pollWaiters.get(id) ?? [];
    this.pollWaiters.delete(id);
    const told = () => waiters.forEach((done) => done());
    if (again === undefined || this.closed) return told();
    void this.find(id).then((trigger) => (trigger?.enabled ? this.kick(trigger, again) : undefined)).then(told, (error: unknown) => {
      this.deps.say({ condition: "trigger_poll_unrecorded", trigger: id, error: String((error as Error)?.message ?? error), level: "error" });
      told();
    });
  }

  /** One poll of `trigger`'s source for its time `nominalAt`: each event it found recorded in order (its note a skipped
   *  history line; one it leaves, skipped and said; one its accept does not take, an ignored row kept for its day; any
   *  other due, and driven), its cursor kept once they are, then its last check, and at the REFUSALS_TO_STOPth refused
   *  sign-in in a row the trigger turned off. A poll that throws is a failed check. */
  /** False when an edit of its source while it polled dropped what it found, or landed while its cursor was written and
   *  left its stop and its check unwritten (the edit's poll comes after it); else true. */
  private async polled(trigger: Trigger, adapter: TriggerAdapter, nominalAt: number, now: number): Promise<boolean> {
    const settings = this.deps.settings(adapter.id);
    // Turned on again while it polled (off and on): its cursor was forgotten, and nothing this poll found is its own.
    const generation = this.restarts.get(trigger.id);
    const restarted = () => this.restarts.get(trigger.id) !== generation;
    // A saved value that does not open is no unset one: read as unset, a cursor would start again at the source's end and
    // what waits there would be skipped.
    const setting = (field: string) => {
      if (settings?.unopenedAt(trigger.id, field)) throw new Error("Where this trigger last read to was saved under another seal key, so its source was not checked. Turn the trigger off and on to start from now.");
      return settings?.get(trigger.id, field);
    };
    let result: PollResult;
    try {
      // Its cursor and last check as the store holds them: another server may have made it, or polled it last. One not
      // read is a failed check, never a poll from an old cursor or from none.
      await settings?.refresh(trigger.id).catch((error: unknown) => {
        this.deps.say({ condition: "trigger_cursor_unread", trigger: trigger.id, error: String((error as Error)?.message ?? error), level: "error" });
        throw new Error("Where this trigger last read to could not be read, so its source was not checked this time.");
      });
      result = await adapter.poll!(trigger.source, { trigger: trigger.id, setting, credentials: async () => this.deps.credentials?.(adapter.id, trigger.agentId) });
    } catch (error) {
      result = { check: { ok: false, message: String((error as Error)?.message ?? error) } };
    }
    if (this.closed) return true;
    try {
      // Edited, turned off or deleted while it polled: nothing it found is kept. An edit of its source polls again.
      const current = await this.find(trigger.id);
      if (!current || !current.enabled || restarted()) return true;
      if (JSON.stringify(current.source) !== JSON.stringify(trigger.source)) return false;
      const by = adapter.id;
      const at = Math.floor(nominalAt / 1000) * 1000;
      if (result.note) await this.record(current, { key: firingKey(by, trigger.id, `note\n${second(nominalAt)}`), by, nominalAt: at, status: "skipped", reason: result.note });
      const events = result.events ?? [];
      // The last event recorded: the cursor is its once they are (each event's is read only here, once: a source may make
      // it when asked, as the feed's does).
      let last: (typeof events)[number] | undefined;
      let full = false;
      for (const event of events) {
        const key = firingKey(by, trigger.id, event.key);
        const attrs = event.attrs && Object.keys(event.attrs).length ? { attrs: event.attrs } : {};
        const refused = event.left ? undefined : adapter.takes?.(current.source, event);
        try {
          if (event.left) await this.record(current, { key, by, nominalAt: at, status: "skipped", reason: event.left, ...attrs });
          else if (refused) await this.record(current, { key, by, nominalAt: at, status: "ignored", shown: false, ...attrs });
          else {
            const recorded = await this.record(current, { key, by, nominalAt: at, status: "due", payload: keptPayload(this.adapters, current, event.text), ...attrs }, { room: true });
            if (recorded.created) this.lineUp(trigger.id, key);
          }
        } catch (error) {
          // Full (DUE_KEPT firings still due): this event and those after it wait for the next poll, the cursor before it.
          if (!(error instanceof ApiError && error.code === "rate_limited")) throw error;
          full = true;
          break;
        }
        last = event;
      }
      const cursor = !events.length ? result.cursor : full ? last?.cursor : (result.cursor ?? last?.cursor);
      if (restarted()) return true;
      for (const [field, value] of Object.entries(cursor ?? {})) await settings?.set(trigger.id, field, value);
      // Edited, turned off or on again while its cursor was written: its stop, a refusal's turn-off and its check were read
      // on the source as it was. None is applied; an edit's poll, after this one, says what holds now.
      const still = await this.find(trigger.id);
      if (!still || !still.enabled || restarted()) return true;
      if (JSON.stringify(still.source) !== JSON.stringify(trigger.source)) return false;
      const refusals = result.refused ? (checkOf(settings?.get(trigger.id, LAST_CHECK))?.refused ?? 0) + 1 : 0;
      if (result.refused && refusals >= REFUSALS_TO_STOP) {
        await this.store.triggers.update(trigger.id, { enabled: false, nextAt: null, disabled: { at: iso(this.clock.now()), reason: "sign_in_refused", detail: result.refused.detail } });
        this.deps.say({ condition: "trigger_sign_in_refused", trigger: trigger.id, refused: refusals, level: "warn" });
        await this.arm();
      }
      // Its source can't be read again as it is (every feed gone): off now, in its words, until an owner edits it and
      // turns it on again. Before its last check is written, as a refused sign-in's is: a check that says so is never read
      // beside a trigger still on.
      if (result.stop && !result.refused) {
        await this.store.triggers.update(trigger.id, { enabled: false, nextAt: null, disabled: { at: iso(this.clock.now()), reason: "source_unreadable", detail: result.stop.detail } });
        this.deps.say({ condition: "trigger_source_unreadable", trigger: trigger.id, error: result.stop.detail, level: "warn" });
        await this.offThere([current]);
        await this.arm();
      }
      const message = full ? `${result.check.message} ${DUE_KEPT} firings are still waiting for their runs: the rest wait for the next check.` : result.check.message;
      await settings?.set(trigger.id, LAST_CHECK, JSON.stringify({ at: iso(now), ok: result.check.ok, message, refused: refusals }));
      if (!result.check.ok) this.deps.say({ condition: "trigger_check_failed", trigger: trigger.id, error: result.check.message, level: "warn" });
    } catch (error) {
      this.deps.say({ condition: "trigger_poll_unrecorded", trigger: trigger.id, error: String((error as Error)?.message ?? error), level: "error" });
    }
    return true;
  }

  /** A firing taken from due to its end: skipped when its trigger's last run is active, else its run started (or its
   *  message sent). A failed try keeps it due under the backoff table, or ends it failed. Each step reads the trigger and
   *  the firing again: either may be edited or deleted meanwhile. */
  private async drive(triggerId: string, key: string): Promise<void> {
    if (this.closed) return;
    let taken: { release: () => Promise<void> } | undefined;
    try {
      const drive = (taken = await this.take(triggerId, key, "drive"));
      // Another server has it: that one's until it settles it, or goes down (the timer comes back to a firing still due).
      if (drive.others.some((other) => other.key === key)) return void this.passOver(key, "due");
      const firing = await this.store.triggers.firing(triggerId, key);
      if (!firing || firing.status !== "due") return;
      // Its run already started (the store has its key) is its run, whatever runs now.
      const prior = await this.deps.runOf(key);
      if (this.closed) return;
      if (prior) return void (await this.started(triggerId, key, prior.run_id));
      // Another server's try of it failed while it stood in line here: its next try is not yet.
      if (firing.retryAt !== null && firing.retryAt > this.clock.now()) return;
      const trigger = await this.delivering(await this.find(triggerId));
      if (!trigger) return;
      // Its agent archived since the firing was recorded (a firing waiting on its cap, or due on a retry): skipped, never a
      // run or a message.
      const archived = await this.archivedSkip(trigger.agentId);
      if (this.closed) return;
      // A host start since the reads above owns the firing: still writing here, or done (past due, so the store refuses a due event).
      if (this.starting.has(key)) return;
      if (archived) {
        await this.store.triggers.settle(triggerId, key, { status: "skipped", reason: archived });
        // A wake of one time was off already as its agent was archived, so the archive told nothing of it.
        return this.wakesOff([trigger]);
      }
      if (trigger.closed !== undefined) return this.endClosed(triggerId, firing, trigger.closed);
      // One that waits because its host asked for a moment can wait an hour: a person who turned its trigger off meanwhile
      // has nothing start by it. The mark is read again, as it may have been written since the firing was.
      if (!trigger.enabled && firing.hooked?.asked_later_at !== undefined && (await this.store.triggers.firing(triggerId, key))?.hooked?.off_by_person) {
        return void (await this.store.triggers.settle(triggerId, key, { status: "skipped", reason: START_TURNED_OFF }));
      }
      // What a team sends waits while its lead's host has the lead paused, looked at again as a message is whose run asks its
      // person. A person's stop meanwhile calls it off (team-stop.ts).
      const team = this.deps.launchHook ? teamOf(trigger.target) : undefined;
      if (team && (await this.store.triggers.hostSays(team.lead))) return void (await this.store.triggers.settle(triggerId, key, { retryAt: this.clock.now() + runAsksAgain(this.clock.now() - firing.nominalAt), reason: LEAD_PAUSED }));
      if (trigger.target.kind === "message_run") return void (await this.send(trigger, firing));
      // An event of a conversation, by its conversation's state read now: the row's opener starts its run as any firing
      // does (the run's write links it); on open, it is a message to the conversation's run; on opening, it waits behind
      // the opener; on none, one that may open takes the opener's place (only on the row as read), and one that may not is
      // skipped.
      const talk = this.adapter(trigger.source).conversation?.(trigger.source) ? talkOf(firing.attrs) : undefined;
      const read = talk ? await this.conversationOf(triggerId, talk.key) : undefined;
      if (this.closed) return;
      const reach = talk && read?.state === "open" ? { runId: read.row!.runId!, key: talk.key, ended: isTerminalStatus(read.runStatus!) } : undefined;
      // With the launch hook, a conversation's events are handed in order: one waits (waits_on) while an earlier event of
      // its conversation is due, not yet answered by the host (being handed, or on its retry), and the poll drives it once
      // none is (the store's waiting, free). Store state alone, so a restart keeps the order too.
      if (reach && this.deps.launchHook) {
        const ahead = await this.store.triggers.ahead(triggerId, key);
        if (this.closed) return;
        if (ahead !== undefined) return void (await this.wait(triggerId, key, ahead, BEHIND_EARLIER));
      }
      if (talk && read && read.row?.opener !== key && !reach) {
        if (read.state === "opening") return void (await this.behind(triggerId, key));
        if (!talk.opens) return void (await this.store.triggers.settle(triggerId, key, { status: "skipped", reason: NO_CONVERSATION }));
        const was = read.row ? { runId: read.row.runId, opener: read.row.opener } : null;
        if (!(await this.store.triggers.claimConversation(triggerId, { key: talk.key, was, opener: key, at: this.clock.now() }))) return void (await this.behind(triggerId, key));
      }
      // A message to a run that has not ended takes no room. One that completed opens again with it, so with
      // max_active_runs it takes the room check below, as a start would; unless the run holds its room already (a
      // message the host took for it opens it again: the store's roomTaken), so this one adds no run.
      const needsRoom = reach !== undefined && reach.ended && trigger.maxActiveRuns !== null
        && !(await this.store.triggers.roomTaken(triggerId, this.clock.now())).some((one) => one.id === reach.runId);
      if (this.closed) return;
      if (reach && !needsRoom) return void (await this.send(trigger, firing, reach));
      // Room found is held (handing) until what came of it is written: a host start meanwhile counts this firing. The
      // firing is read again in the check: a host start may have started it since, or be writing its run. One being
      // written is left as it is (its retry kept, no wait written): that start starts it, or, writing no run, arms the
      // timer again for its retry (startHold).
      const claimed = await this.checked(triggerId, async () => {
        // Under max_active_runs, one that waits on what this server has in hand takes no hold in the store: a start this
        // server is writing would count it as it lands (the store's startFiring), and lose its place to a firing that waits.
        if (trigger.maxActiveRuns !== null && [...(this.handing.get(triggerId)?.keys() ?? [])].some((other) => other !== key)) {
          const now = await this.store.triggers.firing(triggerId, key);
          if (!now || now.status !== "due" || this.starting.has(key)) return { gone: true as const };
          const busy = await this.busy(trigger, now, []);
          if (busy) return busy;
        }
        const room = await this.take(triggerId, key, "room");
        let found = false;
        try {
          const now = await this.store.triggers.firing(triggerId, key);
          if (!now || now.status !== "due" || this.starting.has(key)) return { gone: true as const };
          if (room.others.some((other) => other.key === key)) {
            this.passOver(key, "due");
            return { gone: true as const };
          }
          const busy = await this.busy(trigger, now, room.others);
          if (busy) return busy;
          found = true;
          const here = this.hold(triggerId, key);
          return () => (here(), room.release());
        } finally {
          if (!found) await room.release();
        }
      });
      if (typeof claimed !== "function") {
        if (this.closed || "gone" in claimed) return;
        if ("skipped" in claimed) return void (await this.store.triggers.settle(triggerId, key, { status: "skipped", reason: claimed.skipped }));
        return void (await this.wait(triggerId, key, claimed.waitsOn, claimed.reason));
      }
      try {
        await (reach ? this.send(trigger, firing, reach) : this.roomFound(triggerId, firing));
      } finally {
        await claimed();
      }
    } catch (error) {
      if (this.closed) return;
      await this.failedTry(triggerId, key, error);
    } finally {
      await taken?.release();
    }
  }

  /** A start_run firing drive found room for: its run started, or it handed to the launch hook's host, on the target as it
   *  is now (an edit during the overlap check may have made it a message, sent instead). On an API-only server with no
   *  hook (hostOnly) it fails in HOOKLESS words instead. */
  private async roomFound(triggerId: string, firing: FiringRow): Promise<void> {
    const { key } = firing;
    if (this.closed) return;
    const now = await this.delivering(await this.find(triggerId));
    if (!now) return;
    if (now.closed !== undefined) return this.endClosed(triggerId, firing, now.closed);
    if (now.target.kind === "message_run") return void (await this.send(now, firing));
    if (deviceSource(now.source) && !(await this.deviceAllowed(now, firing))) return;
    if (this.deps.launchHook) return void (await this.handed(now, firing, this.deps.launchHook));
    // An API-only server's runs are its backend's: with no hook to hand the firing to, it fails, never started here.
    if (this.deps.hostOnly) return void (await this.answered(triggerId, key, new ApiError("unsupported_here", HOOKLESS)));
    let started: { run_id: string };
    try {
      const attrs = firing.attrs as Record<string, string> | null | undefined;
      started = await this.deps.start(now.target, this.inputOf(now, firing), { id: triggerId, firing_key: key, name: now.name, ...(attrs && Object.keys(attrs).length ? { attrs } : {}) }, this.originOf(now), this.titleOf(now, firing), carriesPrevious(this.adapter(now.source)));
    } catch (error) {
      // Stopping, the start may have been cut by the close: the firing stays due for the next start, whose origin key
      // finds a run this one made.
      if (this.closed) return;
      // The archive committed between the read above and the start, which refused the run (the store's fire reads the
      // archive in its own transaction): skipped, as above, and no failure counted.
      const raced = await this.archivedSkip(now.agentId).catch(() => undefined);
      if (raced) return void (await this.store.triggers.settle(triggerId, key, { status: "skipped", reason: raced }));
      return void (await this.answered(triggerId, key, error));
    }
    if (this.closed) return;
    await this.started(triggerId, key, started.run_id);
  }

  /** A message_run firing: its message to the target's run, under its key, queued as a command row the run takes at its
   *  next safe point, within the bound per (trigger, run): a clock's firings coalesce to one waiting message, a pushed
   *  source's or a run now's keep each, up to DUE_KEPT; past it the firing is skipped in words. A target run that is gone
   *  turns the trigger off. */
  /** With `conversation` (its run's id and its key): an event of a conversation, its message to that run, sent as a
   *  person's message is (TriggerDeps.message `conversation`) and from the trigger; a run that takes no message (ended
   *  meanwhile, archived, waiting on an approval or its cap) skips it in its words, never a failure toward the trigger's
   *  streak; once sent, the conversation's last event is now. */
  private async send(trigger: Trigger, firing: FiringRow, conversation?: { runId: string; key: string }): Promise<void> {
    if (conversation !== undefined) return this.converse(trigger, firing, conversation);
    if (trigger.target.kind !== "message_run") return;
    if (await this.store.runs.diskHeld?.(trigger.target.run_id)) return void this.passOver(firing.key, "due");
    if (wakeOf(trigger.target)) return this.wake(trigger.target.run_id, firing.key, commandWake(trigger.target));
    const { target } = trigger;
    if (!(await this.store.runs.get(target.run_id))) {
      await this.store.triggers.update(trigger.id, { enabled: false, nextAt: null, disabled: { at: iso(this.clock.now()), reason: "source_unreadable", detail: RUN_DELETED } });
      await this.store.triggers.settle(trigger.id, firing.key, { status: "skipped", reason: RUN_DELETED });
      this.deps.say({ condition: "trigger_source_unreadable", trigger: trigger.id, error: RUN_DELETED, level: "warn" });
      await this.offThere([trigger]);
      return;
    }
    if (deviceSource(trigger.source) && !(await this.deviceAllowed(trigger, firing))) return;
    if (this.deps.launchHook) return this.handMessage(trigger, firing, target.run_id, null, this.deps.launchHook);
    let skipped: string | undefined;
    try {
      skipped = (await this.deps.message(target, this.inputOf(trigger, firing), firing.key, this.originOf(trigger), this.boundOf(firing)))?.skipped;
    } catch (error) {
      if (this.closed) return;
      return this.answered(trigger.id, firing.key, error, target.run_id);
    }
    if (this.closed) return;
    // A team's message is never the answer to what a run asks its person, and is not lost to it: it waits.
    if (skipped === WAITS_ON_A_PERSON && teamOf(target)) return void (await this.store.triggers.settle(trigger.id, firing.key, { retryAt: this.clock.now() + WAKE_SETTLE_MS, reason: skipped }));
    if (skipped && skipped !== WORKER_STOPPED && teamOf(target)) return this.teamSkipped(trigger, firing.key, skipped);
    if (skipped) return void (await this.store.triggers.settle(trigger.id, firing.key, { status: "skipped", reason: skipped }));
    await this.store.triggers.settle(trigger.id, firing.key, { status: "sent", runId: target.run_id }, { reset: true });
  }

  /** Firing `key` of a wake of run `runId`, and every other wake of that run due by now, in one message: one at a time for
   *  a run, here and across the servers of the store. */
  private wake(runId: string, key: string, command: boolean): Promise<void> {
    // Off here: the firing stays due as it is (asleep).
    if (!this.deps.wakes && !command) return Promise.resolve();
    const work = () => this.wakeRun(runId, key);
    return inLine(this.waking, runId, () => (this.deps.onStore ? this.deps.onStore(`wake.${runId}`, work) : work()));
  }

  /** Firing `key` of a wake of run `runId`, which its host will not deliver, fired again under a new key (store fireAgain),
   *  tried from `retryAt` on: the new key. One delivered meanwhile is left as it is, and there is none. */
  private async fireAgain(triggerId: string, key: string, runId: string, retryAt: number): Promise<string | undefined> {
    const next = { key: firingKey("wake", triggerId, key), retryAt };
    if (!(await this.store.triggers.fireAgain(triggerId, key, WAKE_UNDELIVERED, next))) return undefined;
    this.deps.say({ condition: "trigger_wake_undelivered", trigger: triggerId, firing: key, run: runId });
    return next.key;
  }

  /** The time after which a wake due since `nominalAt`, still waiting, is dropped. */
  private keptUntil(wake: Wake, nominalAt: number): number {
    return this.deps.launchHook ? hostKeptUntil(wake, nominalAt) : lastOf(wake) + WAKE_KEPT_PAST_MS;
  }

  /** Whether a wake due since `nominalAt`, waiting on a held run, is kept no longer, as wakeRun reckons it: one due while
   *  its host paused that run is kept a day past the answer. */
  private async keptNoLonger(target: unknown, nominalAt: number, now: number): Promise<boolean> {
    const kept = this.keptUntil(wakeOf(target)!, nominalAt);
    return now > (await wakeEnds([kept], now, () => this.store.commands((target as { run_id: string }).run_id, 0)))(kept);
  }

  /** wake, in the run's turn. The run is woken only once its turn is over; while it is at work, waits for a person, or is
   *  held (only a person opens it), its wakes wait (waits_on `turn:<run>`: the store says when). A run a person stopped is not woken. One that can't be woken
   *  at all (it failed, was archived) has its wakes put to rest, in words. */
  private async wakeRun(runId: string, key: string): Promise<void> {
    if (this.closed) return;
    const now = this.clock.now();
    const rows = new Map((await this.all(runId)).filter((t) => (this.deps.wakes || commandWake(t.target)) && wakeOf(t.target) && (t.target as { run_id: string }).run_id === runId).map((t) => [t.id, t]));
    const all = (await Promise.all([...rows.keys()].map((id) => this.store.triggers.pending(id)))).flat().filter((f) => f.status === "due").sort((a, b) => a.nominalAt - b.nominalAt || (a.key < b.key ? -1 : 1));
    // Told with another wake while it waited its turn, or put off with one.
    const own = all.find((f) => f.key === key);
    if (!own || (own.retryAt !== null && own.retryAt > now)) return;
    const keptUntil = (f: FiringRow) => this.keptUntil(wakeOf(rows.get(f.triggerId)!.target)!, f.nominalAt);
    const ends = await wakeEnds(all.map(keptUntil), now, () => this.store.commands(runId, 0));
    const untilOf = (f: FiringRow) => ends(keptUntil(f));
    const settle = async (firings: readonly FiringRow[], reason: string) => {
      const whose = workersIn(firings);
      for (const f of firings) await this.store.triggers.settle(f.triggerId, f.key, { status: "skipped", reason, ...whose });
    };
    // The run's last wake may be over with that, however it is: the run that waits for it is told, once no other stands.
    const skip = async (firings: readonly FiringRow[], reason: string) => {
      await settle(firings, reason);
      if (firings.length) await this.sleptOut(rows.get(firings[0]!.triggerId)!.agentId, runId);
    };
    // One a person or a stop turned off, the write that turns it off kept and its due firings not dropped (dropDue). Told by
    // its reason: a wake at its last time reads off too, with none, and is told.
    const offWith = (f: FiringRow) => {
      const { disabled } = rows.get(f.triggerId)!;
      const why = offReason(disabled);
      return why === REMOVED_BY_PERSON ? WAKE_REMOVED : why === OFF_BY_PERSON ? WAKE_TURNED_OFF : why === WAKE_RESTS ? String((disabled as { detail?: unknown }).detail) : undefined;
    };
    // Whoever turned it off tells of it.
    for (const f of all) if (offWith(f) !== undefined) await settle([f], offWith(f)!);
    if (offWith(own) !== undefined) return;
    const on = all.filter((f) => offWith(f) === undefined);
    await skip(on.filter((f) => now > untilOf(f)), WAKE_KEPT_TOO_LONG);
    const due = on.filter((f) => now <= untilOf(f));
    if (due.length === 0) return;
    // `goesOn`: nobody waiting for the run is told here that its last wake is over: it is woken all the same, or the
    // wakes skipped next tell it.
    const rest = async (detail: string, firings: readonly FiringRow[] = due, goesOn = false) => {
      for (const id of new Set(firings.map((f) => f.triggerId))) {
        // Over the row as it was read: one a person turned off or removed while its host was asked keeps that word.
        if (await this.store.triggers.update(id, { enabled: false, nextAt: null, disabled: { at: iso(now), reason: WAKE_RESTS, detail } }, undefined, { ifDisabled: rows.get(id)!.disabled })) this.deps.say({ condition: "trigger_wake_rests", trigger: id, run: runId });
      }
      await (goesOn ? settle : skip)(firings, detail);
    };
    const notItsOwn = due.filter((f) => wakeOf(rows.get(f.triggerId)!.target)!.goal);
    if (notItsOwn.length) {
      await rest(WAKE_NOT_ITS_OWN, notItsOwn);
      return notItsOwn.includes(own) ? undefined : this.wakeRun(runId, key);
    }
    const later = async (firings: readonly FiringRow[], retryAt: number, reason: string) => {
      for (const f of firings) await this.store.triggers.settle(f.triggerId, f.key, { retryAt, reason, waitsOn: null });
    };
    // The message a launch hook's host was asked to take (hooked: written before its first hand) and has not brought, nor
    // ended: the same key keeps its firings, whatever came due since.
    // What came from outside never reaches a run that has the workspace's whole disk: it is no part of the message, on
    // either road, also where it came due with a clock's wake, and it is put to rest.
    const outside = due.filter((f) => openToOutsiders({}, [rows.get(f.triggerId)!]));
    const apart = outside.length && (await hasWholeDisk(this.store, runId)) ? outside : [];
    if (apart.length === due.length) {
      const run = await this.store.runs.get(runId);
      return !run || run.purgedAt !== null ? this.forgetWakes(runId) : rest(WAKE_OUTSIDE);
    }
    const inside = due.filter((f) => !apart.includes(f));
    const asked = this.deps.launchHook ? inside.find((f) => f.hooked !== null) : undefined;
    // An event at a connection leads only where nothing else came due: its turns are counted by what led them (gatherMs).
    const lead = asked ?? inside.find((f) => !heard(f)) ?? inside[0]!;
    const with_ = wakeToldWith(lead.key);
    const others = inside.filter((f) => f !== lead && (!asked || f.reason === with_));
    const since = due.filter((f) => f !== lead && !others.includes(f));
    const behind = async () => {
      for (const f of due) await this.wait(f.triggerId, f.key, `turn:${runId}`, asked && others.includes(f) ? with_ : WAKE_BEHIND_TURN);
    };
    // Nothing of the run's own is left to send: what came from outside is put to rest in its own words all the same.
    const nothingSent = async (reason: string) => {
      if (apart.length) await rest(WAKE_OUTSIDE, apart, true);
      return skip(inside, reason);
    };
    const run = await this.store.runs.get(runId);
    if (!run || run.purgedAt !== null) return this.forgetWakes(runId);
    const opening = new Set<string>();
    /** This wake at the pause its run waits at, kept once its host has it. */
    let offer: { offered: Set<string>; key: string } | undefined;
    if (run.state !== "ended") for (const id of new Set(due.map((f) => f.triggerId))) if (await this.store.triggers.opensEnd(id, runId)) opening.add(id);
    if (!isFinalRunState(run.state) && opening.size === 0) {
      // A run paused at a turn's figure is opened by a delivery that brings one, so its host is handed the wake there:
      // once for each pause and wake time, as one it brings without a figure waits for the turn like any other.
      const pause = this.deps.launchHook && run.state === "parked" ? await this.deps.turnPauseOf?.(runId) : undefined;
      if (pause === undefined) return behind();
      const { offered } = this.wakesAtPause(runId, run.epoch);
      const offerKey = `${pause}:${own.triggerId}:${own.nominalAt}`;
      if (offered.has(offerKey)) return behind();
      offer = { offered, key: offerKey };
    }
    if (run.outcome === "cancelled") return rest(WAKE_CANCELLED);
    if (run.state === "stopped" && pausedFor(await this.store.commands(runId, 0))) {
      // Its host paused it: its person is waited for, as with its turn open. No turn of it is there to wait on, so it is
      // looked at again.
      const told = asked ? others : [];
      await later(told, now + LOOK_MS, with_);
      return later(due.filter((f) => !told.includes(f)), now + LOOK_MS, WAKE_BEHIND_TURN);
    }
    if (run.state !== "ended" && isFinalRunState(run.state)) {
      // A wake of the run's own opens a turn that broke off. Where none may, a held run's wakes wait for its person.
      if (opening.size === 0 && (await this.store.triggers.heldBack(runId))) return behind();
      const why = run.state === "stopped" ? RUN_STOPPED : "The run failed: no wake goes on with it.";
      const opener = due.find((f) => opening.has(f.triggerId));
      const resting = due.filter((f) => !opening.has(f.triggerId));
      // Stopped by its host, or by its spent key, and by no person: the host is asked, and says if they are kept.
      if (resting.length && !(this.deps.launchHook && (await this.store.triggers.hostSays(runId)))) {
        // A message may have opened the run since it was read: then none of them opens it now, and nobody stopped it.
        const now = await this.store.runs.get(runId);
        if (now?.state !== run.state || now.epoch !== run.epoch) return behind();
        await rest(why, resting);
        return opener && this.wakeRun(runId, opener.key);
      }
    }
    if (run.archivedAt !== null) return rest(WAKE_ARCHIVED);
    const trigger = rows.get(lead.triggerId)!;
    const target = trigger.target as Extract<Target, { kind: "message_run" }>;
    const [issue] = await this.deps.targetIssues(target);
    const owes = issue ? undefined : await this.deps.targetRefusal?.(target);
    if (issue || owes) return rest(issue?.message ?? owes!.message);
    if (!asked && heard(lead)) {
      const gathered = due[0]!.nominalAt + (await gatherMs(this.store, runId, rows, due[0]!.nominalAt));
      if (now < gathered) return later(due, gathered, WAKE_GATHERS);
    }
    // An end the run's model was shown takes no turn of it. A message its host was asked to take stands as written.
    const known = asked ? [] : await this.shownAlready(runId, [lead, ...others]);
    if (known.length) {
      await skip(known, WAKE_WAITS_OVER);
      const next = due.find((f) => !known.includes(f) && (f.retryAt === null || f.retryAt <= now));
      return next && this.wakeRun(runId, next.key);
    }
    let waitsTold: readonly Waiting[] | undefined; // the workers its text says wait for their person, where it says so as they stand now
    let waitsOver = false; // its text says of workers alone that they wait no longer
    // Ends the lead was to hear of and did not, told as news of its team with whichever wake opens this turn: no later one
    // finds an end given up before the run's last wake message. A person who took the team's wake away wants none told.
    const team = rows.get(teamWakeId(runId));
    const lost = team && !endedByPerson(team) ? await this.endsLost(runId, rows) : [];
    const told = (await Promise.all([...rows.values()].map(async (row) => {
      const mine = [lead, ...others].filter((f) => f.triggerId === row.id).sort((a, b) => a.nominalAt - b.nominalAt);
      const late = row === team ? lost : [];
      if (!mine.length && !late.length) return [];
      const heardNow = mine.length ? wakeTold(row, mine, now) : { ...wakeTold(row, mine, now), times: [second(late.at(-1)!.at)] };
      if (heardNow.source !== RUN) return [heardNow];
      const one = late.length ? { ...heardNow, news: [...late.map((end) => end.line), ...(heardNow.news ?? [])] } : heardNow;
      // The workers that wait for their person are said as they stand now, but for those the other news names itself.
      const news = (one.news ?? []).filter((line) => !isWaitsLine(line));
      let left: readonly Waiting[] | undefined; // the one read that decides says the waits too
      if (one.news?.length && news.length === 0) {
        // It has waits alone to tell. With none of them left it is a turn for nothing, whoever else waits: the lead heard of
        // each other one under its own mark. Where that can't be read, it is told as heard; where its host has the message
        // already, in words that hold now.
        left = await waitingWorkers(this.store, runId, true).catch(() => undefined);
        if (left === undefined) return [one];
        if (!left.some((wait) => mine.some((f) => isObject(f.attrs) && f.attrs[WAIT_ATTR] === waitEvent(wait)))) {
          waitsOver = true;
          return asked ? [{ ...one, news: one.news.map(waitOverLine) }] : [];
        }
      }
      const waiting = (left ?? (await waitingWorkers(this.store, runId))).filter(({ run }) => !news.some((line) => line.startsWith(`Run ${run} `)));
      const all = [...news, ...waiting.map(({ name, kind }) => workerWaitsLine(name, kind))];
      if (all.length) waitsTold = waiting;
      return [all.length ? { ...one, news: all } : one];
    }))).flat();
    if (told.length === 0) return nothingSent(WAKE_WAITS_OVER);
    const input = apart.length ? { content: `${wakeInput(told).content}\n\n${WAKE_OUTSIDE_TOO}` } : wakeInput(told);
    // A failed try of the first wake is one of them all: tried again together.
    const failedTry = async (error: unknown) => {
      await this.failedTry(lead.triggerId, lead.key, error);
      const next = await this.store.triggers.firing(lead.triggerId, lead.key);
      if (next?.status === "due" && next.retryAt !== null) return later(others, next.retryAt, with_);
      if (next?.status === "failed") await this.sleptOut(trigger.agentId, runId);
    };
    if (this.deps.launchHook) {
      // One its host took, and may still bring to the run, comes first: never two turns for one time.
      const [before] = await this.store.triggers.wakesAtHost(runId);
      const look = (at: number) => Math.min(Math.max(at, now + WAIT_POLL_MS), now + LOOK_MS);
      if (before) return later(due.filter((f) => f.reason !== wakeToldWith(before.key)), look(before.startBy! + 1), WAKE_AT_HOST);
      if (asked && lead.retryAt !== null && lead.retryAt > now) return later(since, look(lead.retryAt), WAKE_AT_HOST);
      // Written before its host hears of them: which firings the message holds for good, and that it was asked. Its
      // delivery settles them with it (handedMessage), and one never delivered leaves them due.
      await later(others, now + LAUNCH_HOOK_LATE_START_MS, with_);
      await later(since, now + LOOK_MS, WAKE_AT_HOST);
      if (!asked) await this.store.triggers.hooked(lead.triggerId, lead.key, { max_cost_usd: null });
      const histories = new Map(await Promise.all([...new Set([lead, ...others].map((f) => f.triggerId))].map(async (id) => [id, await this.store.triggers.firings(id)] as const)));
      const earlier = earlierFirings([...histories.values()]);
      const news = waitsOver ? undefined : newsAsTold([...lost.map((end) => end.attrs), ...[lead, ...others].filter((f) => rows.get(f.triggerId)!.source.kind === RUN).sort((a, b) => a.nominalAt - b.nominalAt).map((f) => f.attrs)], waitsTold);
      const sent: HookMessage = {
        kind: "message", firing_id: lead.key, trigger_id: lead.triggerId, agent_id: trigger.agentId, run_id: runId, conversation: null,
        input, fired_at: second(lead.nominalAt), made_by_run: true, ...(earlier.length ? { earlier_firing_ids: earlier } : {}), ...(news ? { news } : {}),
      };
      const handed: Handed | HookFailed = await handToHost(this.deps.launchHook, sent, this.stopping.signal, () => this.clock.now()).catch((error: unknown) => (error instanceof HookFailed ? error : Promise.reject(error)));
      if (this.closed || "stopped" in handed) return;
      if (handed instanceof HookFailed) {
        const { wake: said, wakeCode } = handed;
        const message = [lead, ...others];
        if (said === undefined) return handed.retryable ? failedTry(handed) : skip(message, handed.hostCode ?? handed.message);
        if (said.kind === "spent") {
          // This message is over, and each wake it told of goes on by itself: its next time has tries of its own. One whose
          // time before was spent too, on a run nothing has reached for WAKE_HOST_KEPT_MS, is put to rest.
          const quiet = run.endedAt !== null && run.endedAt <= this.clock.now() - WAKE_HOST_KEPT_MS;
          for (const [id, history] of histories) {
            const mine = message.filter((f) => f.triggerId === id);
            const { enabled } = rows.get(id)!;
            if (enabled && quiet && spentBefore(history, Math.min(...mine.map((f) => f.nominalAt)))) await rest(WAKE_SPENT_RESTS, mine);
            else await skip(mine, enabled ? WAKE_SPENT_GOES_ON : WAKE_SPENT);
          }
          return;
        }
        if (said.kind !== "keep" && said.kind !== "unrun") return rest(wakeCode ?? handed.message, message);
        const at = this.clock.now();
        if (said.kind === "unrun") return void (await this.fireAgain(lead.triggerId, lead.key, runId, at + said.retryMs));
        // Each by its own end: one whose time is over is dropped, the others go on.
        await skip(message.filter((f) => at >= untilOf(f)), WAKE_KEPT_TOO_LONG);
        await later(others.filter((f) => at < untilOf(f)), at >= untilOf(lead) ? at : Math.min(at + said.retryMs, untilOf(lead)), with_);
        if (at < untilOf(lead)) await later([lead], Math.min(at + said.retryMs, untilOf(lead)), wakeCode ?? WAKE_HOST_WAITS);
        return;
      }
      if ("missed" in handed) return skip([lead, ...others], WAKE_MAYBE_MISSED);
      const startBy = Math.min(this.clock.now() + (handed.openMs ?? LAUNCH_HOOK_LATE_START_MS), untilOf(lead));
      await later(others, startBy + 1, with_);
      await this.store.triggers.settle(lead.triggerId, lead.key, { status: "sent", runId, startBy, keepsPayload: true }, { reset: true });
      if (apart.length) await rest(WAKE_OUTSIDE, apart, true);
      offer?.offered.add(offer.key);
      this.deps.say({ condition: "trigger_handed", trigger: lead.triggerId, firing: lead.key, run: runId });
      return;
    }
    let answer: void | { skipped: string; working?: true };
    try {
      answer = await this.deps.message(target, input, lead.key, this.originOf(trigger), this.boundOf(lead), { wake: { told: others.map((f) => ({ triggerId: f.triggerId, key: f.key, reason: with_ })) } });
    } catch (error) {
      // Another server settled the firing meanwhile: nothing was written.
      if (this.closed || error instanceof FiringMoved) return;
      if (error instanceof ApiError && !RETRYABLE.has(error.code)) return rest(error.message);
      return failedTry(error);
    }
    if (this.closed) return;
    if (answer?.working) return behind();
    if (answer) return nothingSent(answer.skipped);
    if (apart.length) await rest(WAKE_OUTSIDE, apart, true);
  }

  /** An event of conversation `key`, its message to `runId`, the run the conversation reaches (send, `conversation`). The
   *  message's write reads the conversation again (store MessageFiring): one that no longer reaches the run writes nothing. */
  private async converse(trigger: Trigger, firing: FiringRow, { runId, key }: { runId: string; key: string }): Promise<void> {
    if (this.deps.launchHook) return this.handMessage(trigger, firing, runId, key, this.deps.launchHook);
    let skipped: string | undefined;
    try {
      skipped = (await this.deps.message({ kind: "message_run", run_id: runId, input: {} }, this.inputOf(trigger, firing, true), firing.key, this.originOf(trigger), this.boundOf(firing, key), { conversation: key }))?.skipped;
    } catch (error) {
      if (this.closed) return;
      // The firing was settled meanwhile (another drive of it opened the run with it): nothing more is written.
      if (error instanceof FiringMoved) return;
      // The conversation no longer reaches the run (its trigger moved to another agent, or it was pruned, since it was
      // read): nothing was written, and the event is driven again on its conversation as it is now.
      if (error instanceof ConversationMoved) return void (await this.behind(trigger.id, firing.key));
      // The run takes no message now (it ended meanwhile, was archived or deleted, or its harness may not take one): this
      // event is skipped in its words. Only a busy server's answer is tried again.
      if (error instanceof ApiError && !RETRYABLE.has(error.code)) return void (await this.store.triggers.settle(trigger.id, firing.key, { status: "skipped", reason: error.message }));
      return this.answered(trigger.id, firing.key, error, runId);
    }
    if (this.closed) return;
    if (skipped) return void (await this.store.triggers.settle(trigger.id, firing.key, { status: "skipped", reason: skipped }));
    // The run's own door may have marked it sent with the message, in one write (store.triggers.message): then this
    // writes nothing.
    await this.store.triggers.settle(trigger.id, firing.key, { status: "sent", runId }, { reset: true });
    await this.keptConversation(trigger.id, key);
  }

  /** The most of a trigger's messages that wait untaken for its run, and the words a firing past it is skipped in: a
   *  clock's firings coalesce to one, a pushed source's, a run now's or a conversation's (`conversation`) keep each, up
   *  to DUE_KEPT. */
  private boundOf(firing: Pick<FiringRow, "by">, conversation?: string): { max: number; reason: string } {
    const adapter = adapterIn(this.adapters, firing.by);
    return conversation === undefined && adapter?.delivery === "clock" && !eventful(adapter) ? { max: 1, reason: "A message from this trigger is already waiting." } : { max: DUE_KEPT, reason: `${DUE_KEPT} messages from this trigger are already waiting for its run.` };
  }

  /** A message firing on a server with the launch hook, to run `runId` (the trigger's target's, or conversation
   *  `conversation`'s): handed to the host as kind "message", never delivered here; the host delivers it through the API
   *  (handedMessage). A 2xx makes it sent to the run, keeping its attrs and with a startBy LAUNCH_HOOK_LATE_START_MS after
   *  that answer, until which the host may still deliver it; a 429, a 5xx or no answer is a failed try (answered); any
   *  other answer skips it with the host's code. Each write is only while it is due: a delivery during the hand sent it
   *  already. The server's stop leaves it due, handed again under the same webhook-id at the next start. */
  private async handMessage(trigger: Trigger, firing: FiringRow, runId: string, conversation: string | null, hook: LaunchHook): Promise<void> {
    // A firing settled since drive read it (a host start of it, or another drive) is handed nothing: the host's delivery
    // of it would be refused anyway.
    if ((await this.store.triggers.firing(trigger.id, firing.key))?.status !== "due" || this.closed) return;
    const team = teamOf(trigger.target);
    const sent: HookMessage = {
      kind: "message", firing_id: firing.key, trigger_id: trigger.id, agent_id: trigger.agentId, run_id: runId, conversation,
      input: team ? (trigger.target as { input: Json }).input : this.inputOf(trigger, firing, conversation !== null), fired_at: second(firing.nominalAt),
      ...(team ? { team: { lead: team.lead, name: team.name, from: team.from ?? LEAD } } : {}),
    };
    const handed: Handed | HookFailed = await handToHost(hook, sent, this.stopping.signal, () => this.clock.now()).catch((error: unknown) => (error instanceof HookFailed ? error : Promise.reject(error)));
    if (this.closed || "stopped" in handed) return;
    if (handed instanceof HookFailed && handed.retryable) return this.answered(trigger.id, firing.key, handed);
    // Its run waits on its person, whose answer another agent's words never are: held, as with no host (send).
    if (team && handed instanceof HookFailed && handed.hostCode === RUN_ASKS) return void (await this.store.triggers.settle(trigger.id, firing.key, { retryAt: this.clock.now() + runAsksAgain(this.clock.now() - firing.nominalAt), reason: WAITS_ON_A_PERSON }));
    if (team && handed instanceof HookFailed) return this.teamSkipped(trigger, firing.key, hostSaid(handed));
    if (handed instanceof HookFailed) return void (await this.store.triggers.settle(trigger.id, firing.key, { status: "skipped", reason: handed.hostCode ?? handed.message }));
    await this.store.triggers.settle(trigger.id, firing.key, { status: "sent", runId, startBy: this.clock.now() + LAUNCH_HOOK_LATE_START_MS }, { reset: true });
    if (conversation !== null) await this.keptConversation(trigger.id, conversation);
    this.deps.say({ condition: "trigger_handed", trigger: trigger.id, firing: firing.key, run: runId });
  }

  /** The firing kept due, waiting on `on` (no try counted, no retry time): for its trigger's room, a tick drives it once
   *  the store says a run of its trigger ended; behind an earlier event of its conversation (BEHIND_EARLIER), once that
   *  event is answered (the store's waiting, free). */
  private async wait(triggerId: string, key: string, on: string, reason: string): Promise<void> {
    await this.store.triggers.settle(triggerId, key, { waitsOn: on, retryAt: null, reason });
    this.waiting = true;
  }

  private async find(triggerId: string): Promise<Trigger | undefined> {
    const row = await this.store.triggers.get(triggerId);
    return row && asTrigger(row);
  }

  /** Why `firing` does not start now, if it does not: skipped (overlap: an earlier firing still due, or the last run still
   *  active), or, with max_active_runs (a pushed trigger's, with or without accept), waiting on the last run while that
   *  many of the trigger's runs have not ended: a capped trigger starts a run per firing and never skips. A trigger whose
   *  source starts a run per firing (its adapter's concurrent) is never skipped either: with no cap it starts, the server's
   *  run limit still holding through retry. A firing its launch hook's host took with no run yet holds the room as a run in
   *  progress until it starts or its startBy passes (the store's roomTaken and held): with a cap, a firing waits on it (on
   *  its key while the trigger has no run), and the overlap check skips for it. So does a firing mid-hand on this server
   *  (handing) or in another server's hand before this one (`others`), other than `firing`: one whose hook has not
   *  answered yet, or whose host's start is being written. `firing` itself never stands in its own way: its host may start
   *  it as the hook's 2xx is written, which makes it one its host took since it was read. */
  private async busy(given: Trigger, firing: FiringRow, others: readonly FiringHold[]): Promise<{ skipped: string } | { waitsOn: string; reason: string } | undefined> {
    const now = this.clock.now();
    // Read before the store: a firing whose hand ends meanwhile is in the store by then, so it is counted, and counted
    // once (a key among the store's is not counted again).
    const elsewhere = others.filter(({ kind }) => kind !== "drive").map(({ key }) => key);
    const mid = [...new Set([...(this.handing.get(given.id)?.keys() ?? []), ...elsewhere])].filter((key) => key !== firing.key);
    // The trigger as it is now, after mid: a firing started since the caller read it is its last run here (its cap, its
    // last run, as the start of that firing left them).
    const trigger = (await this.find(given.id)) ?? given;
    // A message that opens a run of its own (delivering) never waits on the one before it, nor is skipped for it.
    if (trigger.target.kind === "message_run") return undefined;
    if (trigger.maxActiveRuns !== null) {
      // Each run in progress once, however it is reached, and each held firing (the store's roomTaken); then each firing
      // mid-hand that is none of their keys.
      const taken = (await this.store.triggers.roomTaken(trigger.id, now)).filter(({ id }) => id !== firing.key);
      const counted = new Set(taken.flatMap((one) => one.keys));
      const active = taken.length + mid.filter((key) => !counted.has(key)).length;
      if (active < trigger.maxActiveRuns) return undefined;
      // Never room at the cap: a firing started after the trigger's read is waited on by its key.
      const on = trigger.lastRunId ?? (await this.store.triggers.held(trigger.id, now, firing.key)) ?? mid[0] ?? taken[0]!.id;
      return { waitsOn: on, reason: noRoom(active, trigger.maxActiveRuns) };
    }
    if (this.adapter(trigger.source)?.concurrent?.(trigger.source)) return undefined;
    const earlier = (await this.store.triggers.pending(trigger.id)).some((f) => f.status === "due" && f.key !== firing.key && f.at < firing.at);
    if (earlier) return { skipped: "An earlier firing is still waiting to start its run." };
    if (mid.length) return { skipped: `The firing ${mid[0]} is being handed to the launch hook's host, or started by it.` };
    const held = await this.store.triggers.held(trigger.id, now, firing.key);
    if (held) return { skipped: `The last firing, ${held}, was handed to the launch hook's host, which may still start its run.` };
    const last = trigger.lastRunId;
    if (!last) return undefined;
    const status = await this.deps.statusOf(last);
    if (status === null || isTerminalStatus(status)) return undefined;
    return { skipped: status === "input_required" ? `The last run, ${last}, is waiting for a person.` : `The last run, ${last}, is still ${status}.` };
  }

  /** A failed try: kept due with its next try after the backoff table's wait (an answer's own Retry-After when longer), or,
   *  past the table, failed. Only the last answer decides whether the failure counts toward the streak.
   *  A launch hook's host that asks for a moment (HookFailed `retryAfterMs`) is no try for HOST_ASKS_MS from the first
   *  time it did for this firing, kept with it (hooked `asked_later_at`): due again after the wait it asks, at most
   *  HOST_ASKS_WAIT_MAX_MS.
   *  A throw that is not a target's answer (a store or a run's status that did not read, a programming
   *  error) is a failed try like a busy server's. */
  private async failedTry(triggerId: string, key: string, error: unknown): Promise<void> {
    if (error instanceof DiskBusy) return void this.passOver(key, "due");
    try {
      const firing = await this.store.triggers.firing(triggerId, key);
      if (!firing || firing.status !== "due") return;
      if (error instanceof HookFailed && error.retryAfterMs !== undefined) {
        const now = this.clock.now();
        const since = (await this.store.triggers.hooked(triggerId, key, { max_cost_usd: null, asked_later_at: now }))?.asked_later_at ?? now;
        if (now - since < HOST_ASKS_MS) {
          await this.store.triggers.settle(triggerId, key, { retryAt: now + Math.min(error.retryAfterMs, HOST_ASKS_WAIT_MAX_MS), reason: errorOf(error).message, waitsOn: null });
          return;
        }
      }
      const attempts = firing.attempts + 1;
      if (attempts <= BACKOFF_MS.length) {
        const wait = Math.max(BACKOFF_MS[attempts - 1]!, error instanceof ApiError ? (error.extra.retry_after_ms ?? 0) : 0);
        await this.store.triggers.settle(triggerId, key, { attempts, retryAt: this.clock.now() + wait, error: errorOf(error), reason: errorOf(error).message, waitsOn: null });
        return;
      }
      await this.failed(triggerId, key, errorOf(error), {
        reason: failedReason(error),
        ...workersIn([firing]),
        hostBusy: error instanceof HookFailed && error.failure === 429,
      });
    } catch (failure) {
      // The store could not keep the failure: said, and the timer tries again after the table's first wait.
      this.deps.say({ condition: "trigger_firing_failed", trigger: triggerId, firing: key, error: String((failure as Error)?.message ?? failure), level: "error" });
      if (!this.closed) this.timer ??= this.clock.arm(() => void this.tick(), BACKOFF_MS[0]);
    }
  }

  /** A target refused the firing: a busy server's answer, or a launch hook that did not answer (a retryable HookFailed),
   *  is a failed try under the table; any other (a refusal, a hook's other answer, a thrown error) fails the firing at
   *  once. */
  private async answered(triggerId: string, key: string, error: unknown, runId?: string): Promise<void> {
    if ((error instanceof ApiError && RETRYABLE.has(error.code)) || (error instanceof HookFailed && error.retryable)) return this.failedTry(triggerId, key, error);
    await this.failed(triggerId, key, errorOf(error), { runId, reason: failedReason(error) });
  }

  /** A start_run firing handed to the host by the launch hook, never started here. The run the host started for it
   *  (handedStart: under the firing's key) makes it started, as a run started here would, whatever the hook answered;
   *  else a 2xx makes it sent, with no run (its attrs kept for a run the host starts late: handedRan) and its startBy
   *  LAUNCH_HOOK_LATE_START_MS after that answer, and any other answer or none is a failed try (answered). The server's
   *  stop leaves it due, so the next start hands it again under the same webhook-id (or finds the run the host started). */
  private async handed(trigger: Trigger, firing: FiringRow, hook: LaunchHook): Promise<void> {
    if (trigger.target.kind !== "start_run") return;
    const agentId = trigger.target.agent_id;
    // The cap is kept with the firing before the host hears it (store.triggers.hooked): every hand of the firing names the
    // lowest cap told so far or the target's now, whichever is lower, and the host's start never passes it (handedStart),
    // so a target lowered since lowers it and one raised since, even back to where it was, never raises it.
    const told = (await this.store.triggers.hooked(trigger.id, firing.key, { max_cost_usd: trigger.target.max_cost_usd ?? null })) ?? { max_cost_usd: trigger.target.max_cost_usd ?? null };
    if (this.closed) return;
    const team = teamOf(trigger.target);
    const sent: HookFiring = {
      ...(this.deps.hostOnly && deviceSource(trigger.source) ? { source_kind: "device" } : {}),
      firing_id: firing.key, trigger_id: trigger.id, agent_id: agentId, revision_id: team?.revision_id ?? (await this.store.agents.get(agentId))?.currentRevision ?? null,
      input: team ? trigger.target.input : this.inputOf(trigger, firing), fired_at: second(firing.nominalAt), max_cost_usd: told.max_cost_usd,
      ...(team ? { team: { lead: team.lead, name: team.name } } : {}),
    };
    const handed: Handed | HookFailed = await handToHost(hook, sent, this.stopping.signal, () => this.clock.now()).catch((error: unknown) => (error instanceof HookFailed ? error : Promise.reject(error)));
    if (this.closed || "stopped" in handed) return;
    // handedRan starts the firing with its run once: the host's own start may have already.
    const linked = await this.deps.runOf(firing.key);
    if (this.closed) return;
    if (linked) return void (await this.handedRan(trigger.id, firing.key, linked.run_id));
    // A host's final no to a lead's start, in its own words: no try is left, and the lead reads them.
    if (team && handed instanceof HookFailed && !handed.retryable) return void (await this.failed(trigger.id, firing.key, { code: handed.hostCode ?? handed.code, message: hostSaid(handed) }, { reason: hostSaid(handed) }));
    if (handed instanceof HookFailed) return void (await this.answered(trigger.id, firing.key, handed));
    // Sent only while it is due: a host start between the read above and this write left it started with its run.
    await this.store.triggers.settle(trigger.id, firing.key, { status: "sent", reason: HANDED_NO_RUN, startBy: this.clock.now() + LAUNCH_HOOK_LATE_START_MS }, { reset: true });
    // The host may start the run right after its answer: one it started after this write is read again here.
    const after = await this.deps.runOf(firing.key);
    if (this.closed) return;
    if (after) return void (await this.handedRan(trigger.id, firing.key, after.run_id));
    this.deps.say({ condition: "trigger_handed", trigger: trigger.id, firing: firing.key });
  }

  /** The run the host starts through the API for a firing the launch hook handed it (RunCreate `trigger_firing`),
   *  written by `start` from the firing's key (the run's origin key, so the firing finds it), the trigger, input origin
   *  and title its own start would give the run, and the target and previous-result flag it starts on (the policy's
   *  start, as drive's): the target as it stands and the lowest cap the hook told the host for the firing (`told`), so
   *  the run takes the lower of the two (toldCap): a target raised after the hand never raises the run. `start` starts the
   *  firing in the run's own write (store.runs.create `firing`), which throws FiringMoved once the firing has moved
   *  since its room was checked. It can also answer a run that write never linked
   *  (startRun's re-delivery under the origin key, or another writer's run after a constraint), and handedRan then
   *  starts the firing with it. Or the run already started under that key, `replayed`. Refused, in words, unless this
   *  server has the hook and the firing, of a start_run trigger on `agentId`, may start now (startRoom). */
  async handedStart(given: unknown, agentId: string, start: (firing: HandedStart) => Promise<{ run_id: string }>, { deviceBackend = false } = {}): Promise<{ run_id: string; replayed: boolean }> {
    const { triggerId, key } = this.firingRef(given, "a run starts as a trigger firing's only when the hook handed that firing to its host");
    // Read again from the top when its start_by moved under the check (its run started meanwhile, by another start of
    // it), or another start of it on this server it followed wrote no run.
    for (;;) {
      const trigger = await this.delivering(await this.find(triggerId));
      if (!trigger || trigger.target.kind !== "start_run" || trigger.target.agent_id !== agentId) throw firingRefused("not_found", `This agent has no trigger ${triggerId} that starts its runs.`, "trigger_firing.trigger_id");
      // Single-board installations may still attribute an unscoped host start to a person.
      const needsBackend = this.deps.hostOnly && deviceSource(trigger.source) &&
        (this.deps.embeddedGrant?.[0]?.profile !== undefined || workspaceNow() !== undefined);
      if (needsBackend && (!deviceBackend || workspaceNow() !== await this.store.agents.workspace(agentId))) {
        throw firingRefused("not_allowed", "Only the workspace backend can start a device firing.");
      }
      const firing = await this.store.triggers.firing(triggerId, key);
      if (!firing) throw firingRefused("not_found", `Trigger ${triggerId} has no firing ${key}.`, "trigger_firing.firing_id");
      // The run already under its key is its run. A stop between that run's write and handedRan left the firing sent with
      // no run, so a repeated start starts the firing with it.
      const prior = await this.deps.runOf(key);
      if (prior) {
        await this.handedRan(triggerId, key, prior.run_id);
        return { run_id: prior.run_id, replayed: true };
      }
      // Closed since the host was handed it.
      if (trigger.closed !== undefined) {
        await this.endClosed(triggerId, firing, trigger.closed);
        throw notDue("trigger_firing.firing_id", `Firing ${key} starts no run. ${trigger.closed}`);
      }
      // A stop of its lead (team-stop.ts endWorker) or a person turned the start off, with the host or not.
      if (teamOf(trigger.target) && trigger.disabled !== null) throw notDue("trigger_firing.firing_id", `Firing ${key} starts a worker ${offReason(trigger.disabled) === OFF_BY_PERSON ? "a person turned off" : "whose team was stopped"}: no run starts for it.`);
      // A newly requested start can be much later than the hook. Never let a prior handoff
      // survive removal of its pairing or assignment. An already-started run above stays replayable.
      if (deviceSource(trigger.source) && !(await this.deviceCurrent(trigger, firing))) {
        throw firingRefused("not_allowed", "This device is no longer assigned to the trigger's agent.");
      }
      const room = await this.checked(triggerId, () => this.startRoom(trigger, key));
      if (!room) continue;
      if ("replay" in room) {
        await this.handedRan(triggerId, key, room.replay);
        return { run_id: room.replay, replayed: true };
      }
      if ("follow" in room) {
        // Another start of the firing on this server is writing its run: that run is this start's answer.
        const followed = await room.follow;
        if (followed) return { run_id: followed.run_id, replayed: true };
        continue;
      }
      let run: { run_id: string } | undefined;
      try {
        const attrs = room.firing.attrs as Record<string, string> | null | undefined;
        try {
          run = await start({
            key, admittedAt: room.admittedAt, trigger: { id: triggerId, firing_key: key, name: trigger.name, ...(attrs && Object.keys(attrs).length ? { attrs } : {}) }, from: this.originOf(trigger), title: this.titleOf(trigger, room.firing),
            target: trigger.target, ...(room.firing.hooked && !room.firing.hooked.no_cap_told ? { told: room.firing.hooked } : {}), previous: carriesPrevious(this.adapter(trigger.source)),
          });
        } catch (error) {
          // The run's write found the firing moved since its room was checked (its host released it): nothing was
          // written, and the start is refused in words that say what it is now.
          if (error instanceof FiringMoved) throw await this.movedRefusal(triggerId, key, error.refusal, room.pushed?.from);
          if (error instanceof WorkerLimitsRefused) {
            // The host can bring the start before its hook answers. If the answer moved it from due to sent
            // during the check, fail that receipt instead. Never overwrite a run or a release that won the race.
            const why = { code: error.code, message: error.message };
            if (room.firing.state.kind !== "due" || !(await this.failed(triggerId, key, why, {}))) {
              const receipt = (await this.store.triggers.firing(triggerId, key))?.state;
              if (receipt?.kind === "awaiting_host_start") await this.failed(triggerId, key, why, { receipt });
            }
          }
          throw error;
        }
        room.ran(run);
        try {
          // A run this start's write linked started the firing in that write: said here. `start` can also answer a
          // run its write never linked (startRun's re-delivery of the run under the origin key, or another writer's
          // run after a constraint): handedRan starts the firing with it, and says so. A firing a release took first
          // stays released: the run is answered, never refused, since it exists, and the log says it ran after the
          // release.
          if (!(await this.handedRan(triggerId, key, run.run_id))) {
            const now = await this.store.triggers.firing(triggerId, key);
            this.deps.say({ condition: now && released(now) ? "trigger_run_after_release" : "trigger_fired", trigger: triggerId, firing: key, run: run.run_id });
          }
        } catch (error) {
          // Its run is written but the firing's start is not: the firing's next turn starts it with the run under its key,
          // so the run is counted while it works.
          void this.inTurn(triggerId, key);
          throw error;
        }
        return { run_id: run.run_id, replayed: false };
      } finally {
        // No run written: a start_by this start pushed out goes back, so a host's failed starts never extend its window.
        if (!run && room.pushed) await this.unpush(triggerId, key, room.firing.reason, room.pushed);
        room.release();
      }
    }
  }

  /** A host's `trigger_firing` { trigger_id, firing_id } (RunCreate's, MessageCreate's), read: refused in words (`why`
   *  says when one is taken) unless this server has the launch hook and both are ids as the hook sends them. */
  private firingRef(given: unknown, why: string): { triggerId: string; key: string } {
    if (!this.deps.launchHook) throw firingRefused("not_allowed", `This server has no launch hook: ${why}.`);
    if (!isObject(given)) throw firingRefused("wrong_type", "trigger_firing is { trigger_id, firing_id }, as the launch hook sent them.");
    const extra = unknownFields(given, ["trigger_id", "firing_id"]);
    if (extra.length) throw invalid(extra.map((issue) => ({ ...issue, field: `trigger_firing.${issue.field}` })));
    const { trigger_id: triggerId, firing_id: key } = given;
    if (typeof triggerId !== "string" || !ID.test(triggerId)) throw firingRefused("wrong_type", "trigger_id is the trigger's id, as the launch hook sent it.", "trigger_firing.trigger_id");
    if (typeof key !== "string" || !/^fir_[0-9a-f]{32}$/.test(key)) throw firingRefused("wrong_type", "firing_id is the firing's id, as the launch hook sent it.", "trigger_firing.firing_id");
    return { triggerId, key };
  }

  /** The message the host delivers through the API (POST /runs/{id}/messages `trigger_firing`) for a firing the launch
   *  hook handed it as kind "message" (handMessage), written by `deliver` as send or converse writes one here: under the
   *  firing's key, with the trigger's origin and bound and the firing's conversation, the firing marked sent in the same
   *  write (store.triggers.message, runs.reopen `firing`). Refused, in words, unless this server has the hook and the
   *  firing was handed for run `runId`: due (being handed, or waiting on its retry) with `runId` its target's run or its
   *  conversation's, or sent to `runId` with its startBy not passed (its host took it and may still deliver it). One sent
   *  to `runId` with no startBy was delivered: `replayed`, nothing written. A run that takes no message now ends the
   *  firing as send and converse would (a conversation's event skipped in its words, a message_run's firing failed) and
   *  the refusal is answered; a busy server's answer leaves it as it is, for the host to try again. `key`: the firing's,
   *  the message's id. */
  async handedMessage(given: unknown, runId: string, deliver: (firing: HandedMessage) => Promise<void | { skipped: string; working?: true }>): Promise<{ key: string; replayed: boolean }> {
    const { triggerId, key } = this.firingRef(given, "a message is a trigger's only when the hook handed its firing to the host");
    const trigger = await this.delivering(await this.find(triggerId));
    if (!trigger) throw firingRefused("not_found", `There is no trigger ${triggerId}.`, "trigger_firing.trigger_id");
    const firing = await this.store.triggers.firing(triggerId, key);
    if (!firing) throw firingRefused("not_found", `Trigger ${triggerId} has no firing ${key}.`, "trigger_firing.firing_id");
    const delivered = async (f: FiringRow | undefined) => {
      if (f?.state.kind === "delivered") return f.state.runId === runId;
      // A wake or a team's message can be skipped after acceptance. A host handoff alone can also leave the run id.
      if (f?.status !== "skipped" || f.runId !== runId || !(wakeOf(trigger.target) || teamOf(trigger.target))) return false;
      return (await this.store.commands(runId, 0)).some(({ kind, body }) => {
        if (kind !== "steer" || !isObject(body) || body.message_id !== key) return false;
        const origin = originOf(body.origin);
        return origin?.kind === "trigger" && origin.trigger_id === triggerId;
      });
    };
    if (await delivered(firing)) return { key, replayed: true };
    // A firing the host took (sent) was handed as its conversation's message, so it keeps that conversation even if the
    // owner turned conversations off since; a due one is handed by the source as it is now, as drive hands it.
    const talking = firing.status === "sent" || this.adapter(trigger.source).conversation?.(trigger.source);
    const conversation = trigger.target.kind === "start_run" && talking ? talkOf(firing.attrs)?.key : undefined;
    const { state } = firing;
    const row = state.kind === "due" && conversation !== undefined ? await this.store.triggers.conversation(triggerId, conversation) : undefined;
    // A run's own wake is its host's to bring until the wake's own end, whether or not it is being asked again.
    const own = wakeOf(trigger.target);
    const checkedAt = this.clock.now();
    const keptUntil = own && trigger.disabled === null && firing.status !== "skipped" ? hostKeptUntil(own, firing.nominalAt) : Infinity;
    if (checkedAt > (await wakeEnds([keptUntil], checkedAt, () => this.store.commands(runId, 0)))(keptUntil)) throw notDue("trigger_firing.firing_id", `Firing ${key} came too late: its wake's time is over.`);
    const admittedAt = own && state.kind === "awaiting_host_delivery" ? Math.min(checkedAt, state.startBy) : checkedAt;
    const handedTo = state.kind === "awaiting_host_delivery"
      ? admittedAt <= state.startBy ? state.runId : null
      : state.kind !== "due" ? null : trigger.target.kind === "message_run" ? trigger.target.run_id : row?.opener === null ? row.runId : null;
    const what = `Firing ${key} is ${firing.status}${firing.reason ? ` (${firing.reason})` : ""}`;
    if (handedTo !== runId) throw notDue("trigger_firing.firing_id", `${what}: a message is delivered for a firing only when the launch hook handed it for run ${runId}, and within ${LAUNCH_HOOK_LATE_START_MS / 60_000} minutes of its host's answer.`);
    if (deviceSource(trigger.source) && !(await this.deviceCurrent(trigger, firing))) {
      throw firingRefused("not_allowed", "The device or its target is no longer available.");
    }
    if (own && trigger.disabled !== null) throw notDue("trigger_firing.firing_id", `${what}, and its wake is over: nothing is delivered for it.`);
    // One the run did not set opens nothing, taken by its host or not (wakeRun puts it to rest).
    if (own?.goal) throw notDue("trigger_firing.firing_id", `${what}: ${WAKE_NOT_ITS_OWN}`);
    if (own && openToOutsiders({}, [trigger]) && await hasWholeDisk(this.store, runId)) throw notDue("trigger_firing.firing_id", `${what}: ${WAKE_OUTSIDE}`);
    // Left as it is for a server that wakes runs (TriggerDeps.wakes): the same firing goes in there.
    if (own && !this.deps.wakes && !commandWake(trigger.target)) throw new ApiError("not_continuable", "This server wakes no run.", { details: { reason: "wakes_off" } });
    // A stop of the lead turns its team's rows off, this one with the host or not (team-stop.ts endWorker).
    const team = teamOf(trigger.target);
    const stopped = () => notDue("trigger_firing.firing_id", `${what}, and its team was stopped: nothing is delivered for it.`);
    if (team && trigger.disabled !== null) throw stopped();
    const told = own ? (await Promise.all((await this.all(runId)).filter((t) => wakeOf(t.target) && (t.target as { run_id: string }).run_id === runId).map((t) => this.store.triggers.pending(t.id)))).flat()
      .filter((f) => f.status === "due" && f.reason === wakeToldWith(key)).map((f) => ({ triggerId: f.triggerId, key: f.key, reason: wakeToldWith(key) })) : [];
    let skipped: string | undefined;
    let working: string | undefined;
    let asks = false;
    // Read again, as close to the write as can be.
    if (team && (await this.store.triggers.get(triggerId))?.disabled) throw stopped();
    try {
      const answer = await deliver({ key, admittedAt, from: this.originOf(trigger), bound: this.boundOf(firing, conversation), ...(conversation !== undefined ? { conversation } : {}), ...(own ? { wake: { told } } : {}), ...(team ? { team } : {}) });
      if (answer?.working) working = answer.skipped;
      else skipped = answer?.skipped;
      if (team && skipped === WAITS_ON_A_PERSON) asks = true;
    } catch (error) {
      // Another delivery of the firing wrote first, or its conversation moved off the run: read again below.
      if (!(error instanceof FiringMoved || error instanceof ConversationMoved)) {
        // The host can bring the same firing again with the mode the run takes, or as its next turn.
        const modeRefused = error instanceof ApiError && error.code === "precondition_failed" && (error.extra.details as { reason?: unknown } | undefined)?.reason === "mode_not_expected";
        // So does one refused for the figure it brings (max_turn_cost_usd): the host delivers it again without one.
        const figureRefused = error instanceof ApiError && (error.extra.fields as { field?: unknown }[] | undefined)?.some((one) => one.field === TURN_FIGURE_FIELD) === true;
        if (modeRefused || figureRefused) {
          // Count from recording, so another refusal never buys more time or shortens a late handoff.
          const startBy = firing.at + 45 * 60_000;
          if (!own && !team && state.kind === "awaiting_host_delivery" && state.startBy < startBy) {
            try {
              await this.store.triggers.settle(triggerId, key, { status: "sent", runId, startBy, startByWas: state.startBy });
            } catch (failure) {
              this.deps.say({ condition: "trigger_start_by_kept", trigger: triggerId, firing: key, error: String((failure as Error)?.message ?? failure), level: "error" });
            }
          }
        } else if (error instanceof ApiError && !RETRYABLE.has(error.code)) await this.undelivered(trigger.id, firing, runId, conversation, error);
        throw error;
      }
    }
    // A wake never lands in a turn under way, as the write found the run, whatever the run does since: no try, no failure,
    // and never at rest. It is fired again under a new key, which waits for that turn's end (wakeRun).
    if (working !== undefined) {
      // On a run that is stopped still, at the next look: its host is asked again then.
      const next = await this.fireAgain(trigger.id, key, runId, working === RUN_STOPPED ? checkedAt + LOOK_MS : checkedAt);
      if (next !== undefined) this.lineUp(trigger.id, next);
      throw new ApiError("not_continuable", `The run takes no wake now: ${working}`, { details: { reason: "run_working" } });
    }
    // A team's message that finds the worker asking its person, since the host took it, waits as one the host held (handMessage).
    if (asks) {
      await this.fireAgain(trigger.id, key, runId, checkedAt + runAsksAgain(checkedAt - firing.nominalAt));
      throw new ApiError("not_continuable", WAITS_ON_A_PERSON, { details: { reason: RUN_ASKS } });
    }
    if (skipped !== undefined) {
      await this.undelivered(trigger.id, firing, runId, conversation, skipped);
      throw new ApiError("not_continuable", `The run takes no message from this trigger now: ${skipped}`);
    }
    const now = await this.store.triggers.firing(triggerId, key);
    if (!(await delivered(now))) throw notDue("trigger_firing.firing_id", `Firing ${key} moved while its message was written, and is ${now?.status ?? "gone"}: nothing was delivered for it.`);
    return { key, replayed: false };
  }

  /** Firing `firing`, which run `runId` took no message of (handedMessage), ended as send and converse end one: a
   *  conversation's event skipped in the words of `why`, a message_run's firing failed. Only while it is as it was read:
   *  still due, or still sent with the startBy read (another delivery of it, written meanwhile, cleared that). */
  private async undelivered(triggerId: string, firing: FiringRow, runId: string, conversation: string | undefined, why: string | Error): Promise<void> {
    const state = firing.state;
    if (state.kind !== "due" && state.kind !== "awaiting_host_delivery") return;
    const receipt = state.kind === "awaiting_host_delivery" ? state : undefined;
    // A wake its run can't take: at rest, in words, and no failure (wakeRun).
    const row = await this.store.triggers.get(triggerId);
    if (row && wakeOf(row.target)) {
      const run = await this.store.runs.get(runId);
      if (!isFinalRunState(run?.state ?? "ended")) return;
      // A host pause ends the process but leaves the question open. Keep the host's firing for after the answer.
      if (run?.state === "stopped" && pausedRun(run, await this.store.commands(runId, 0))) return;
      const detail = typeof why === "string" ? why : why.message;
      // One that came without the model key its run needs is skipped alone, as on a server with no host: the next may bring it.
      const alone = why instanceof ApiError && why.code === "model_key_required";
      const due = alone ? [] : (await this.store.triggers.pending(triggerId)).filter((f) => f.status === "due" && f.key !== firing.key);
      await this.store.triggers.settle(triggerId, firing.key, { status: "skipped", reason: detail, ...workersIn([firing, ...due]), receipt });
      return alone ? this.sleptOut(row.agentId, runId) : void (await this.restWakes(row.agentId, runId, detail, undefined, [firing]));
    }
    if (conversation !== undefined || typeof why === "string") {
      const skipped = await this.store.triggers.settle(triggerId, firing.key, { status: "skipped", reason: typeof why === "string" ? why : why.message, receipt });
      if (skipped && why === PERSON_STOPPED) await this.shutTold(triggerId, firing.key);
    } else await this.failed(triggerId, firing.key, errorOf(why), { runId, receipt });
  }

  /** Firing `key`'s startBy, which a host start pushed out from `pushed.from` to `pushed.to` and then wrote no run, put
   *  back: only while it is still sent with no run at `pushed.to`. A store that does not answer leaves it pushed, a minute
   *  past that start's beginning at most. */
  private async unpush(triggerId: string, key: string, reason: string | null, pushed: { from: number; to: number }): Promise<void> {
    try {
      await this.store.triggers.settle(triggerId, key, { status: "sent", reason, startBy: pushed.from, startByWas: pushed.to });
    } catch (error) {
      this.deps.say({ condition: "trigger_start_by_kept", trigger: triggerId, firing: key, error: String((error as Error)?.message ?? error), level: "error" });
    }
  }

  /** Firing `key` of `triggerId` held mid-hand (hold) by a host start writing its run, and in starting until `release`:
   *  `ran` gives another start of the firing meanwhile the run written. A start that wrote none arms the timer again on
   *  release, so a retry that came due while it wrote (left to it by drive and arm) is driven at once, and a later one at
   *  its time. */
  private startHold(triggerId: string, key: string): { ran: (run: { run_id: string }) => void; release: () => void } {
    const release = this.hold(triggerId, key);
    let answer!: (run: { run_id: string } | undefined) => void;
    const run = new Promise<{ run_id: string } | undefined>((resolve) => (answer = resolve));
    let written = false;
    this.starting.set(key, run);
    return {
      ran: (done) => {
        written = true;
        answer(done);
      },
      release: () => {
        answer(undefined);
        if (this.starting.get(key) === run) this.starting.delete(key);
        release();
        if (!written && !this.closed) void this.arm();
      },
    };
  }

  /** Whether `firing` of `trigger` is an event of a conversation whose row does not name it as its opener: a message to
   *  the conversation's run, never a start. */
  private async messageEvent(trigger: Trigger, firing: FiringRow): Promise<boolean> {
    const talk = this.adapter(trigger.source).conversation?.(trigger.source) ? talkOf(firing.attrs) : undefined;
    return talk !== undefined && (await this.store.triggers.conversation(trigger.id, talk.key))?.opener !== firing.key;
  }

  /** Whether the host may start firing `key` of `trigger` now, read again within its trigger's room checks (checked), and
   *  what holds its room until `release`. Refused, in words, unless the firing is due (being handed over, or waiting on
   *  its retry) with room by drive's own check (busy: max_active_runs, the overlap, firings mid-hand), then held mid-hand
   *  until its run starts; or is one its host took with no run, up to its startBy (the host may answer first and start
   *  the run after), then held mid-hand the same way, however long its run takes to write. Its startBy is pushed out to
   *  at least START_WINDOW_MS from now if it is sooner. Under max_active_runs the run's own write looks again (the store's
   *  startFiring): a start whose window or hold ran out meanwhile is refused if another server gave its place away.
   *  Undefined when the push was not written: the firing moved meanwhile. A start that would be refused once its run is
   *  under its key (`replay`) answers that run: another start of the firing (the host's repeat) wrote it since handedStart
   *  read none. One while another start of the firing on this server is writing its run (starting) follows that start. */
  private async startRoom(trigger: Trigger, key: string): Promise<StartRoom | { replay: string } | { follow: Promise<{ run_id: string } | undefined> } | undefined> {
    // First, with no await before it. Room checks of one trigger run in line (checked), and a start enters starting
    // inside its own check (startHold), so a start whose lookup under the key (handedStart's runOf) found no run sees
    // here any start of the firing that is still writing its run. Read after the firing instead, a start that wrote
    // meanwhile could leave a stale read and no entry, and this start would call its own start rather than answer that
    // run (the concurrent-start test fails then).
    const follow = this.starting.get(key);
    if (follow) return { follow };
    const ranOr = async (message: string): Promise<{ replay: string }> => {
      const ran = await this.deps.runOf(key);
      if (ran) return { replay: ran.run_id };
      throw notDue("trigger_firing.firing_id", message);
    };
    const firing = await this.store.triggers.firing(trigger.id, key);
    if (!firing) throw invalid([{ field: "trigger_firing.firing_id", reason: "not_found", message: `Trigger ${trigger.id} has no firing ${key}.` }]);
    if (released(firing)) throw releasedRefusal(firing);
    const now = this.clock.now();
    // A conversation's event that is not its opener is a message to the conversation's run, handed as kind "message"
    // (handMessage) and delivered with MessageCreate: it starts no run while due (being handed, on its retry, waiting).
    // Once sent it names its run, and is refused below as any settled firing.
    if (firing.status === "due" && (await this.messageEvent(trigger, firing))) return ranOr(`Firing ${key} is an event of a conversation it does not open: a message to the conversation's run, handed to the host as kind "message" and delivered with POST /runs/{run_id}/messages and trigger_firing. It starts no run.`);
    const { state } = firing;
    if (state.kind === "awaiting_host_start") {
      if (now > state.startBy) return ranOr(startedLate(key, state.startBy));
      if (state.startBy >= now + START_WINDOW_MS) return { firing, admittedAt: now, ...this.startHold(trigger.id, key) };
      const to = now + START_WINDOW_MS;
      const pushed = await this.store.triggers.settle(trigger.id, key, { status: "sent", reason: firing.reason, startBy: to, startByWas: state.startBy, holdsAt: now });
      return pushed && { firing: pushed.firing, admittedAt: now, pushed: { from: state.startBy, to }, ...this.startHold(trigger.id, key) };
    }
    if (firing.status !== "due") return ranOr(`Firing ${key} is ${firing.status}${firing.reason ? ` (${firing.reason})` : ""}: a run starts only for a firing the launch hook is handing over, or one its host took within ${LATE_START_MINUTES} minutes of its answer.`);
    // Another firing's run, or another hand or start on this server, may have taken its trigger's room since it was handed.
    const room = await this.take(trigger.id, key, "start");
    let found = false;
    try {
      const busy = await this.busy(trigger, firing, room.others);
      if (busy) return await ranOr(notNow(key, "skipped" in busy ? busy.skipped : busy.reason));
      found = true;
      const { ran, release } = this.startHold(trigger.id, key);
      return { firing, admittedAt: now, ran, release: () => void (release(), room.release()) };
    } finally {
      if (!found) await room.release();
    }
  }

  /** Run `runId`, which the host started for firing `key` (handedStart), started: a firing with no run yet, still due
   *  (being handed, or waiting on its retry after the hook failed) or one its host took first, is made started here, as
   *  handed() makes it when the run came first, so the overlap check, max_active_runs and last_run_id count it. A failed
   *  or settled firing is left as it is, and so is one that moved between this read and the write (the write is only
   *  while it is still in the status read, with no run: a release that failed it meanwhile stands). Whether it started
   *  it here. */
  async handedRan(triggerId: string, key: string, runId: string): Promise<boolean> {
    const firing = await this.store.triggers.firing(triggerId, key);
    if (!firing || firing.runId !== null) return false;
    const { kind } = firing.state;
    if (kind !== "due" && kind !== "awaiting_host_start") return false;
    return this.started(triggerId, key, runId, kind);
  }

  /** The refusal of a host start of firing `key` whose run's write found the firing moved (FiringMoved): released by
   *  its host, or another not_due naming what it is now. One the write itself refused (`refusal`: its place in the
   *  trigger's room was gone as it landed) is refused in startRoom's words, naming the start_by its host was given
   *  (`pushedFrom`, when this start had pushed it out). */
  private async movedRefusal(triggerId: string, key: string, refusal?: StartRefusal, pushedFrom?: number): Promise<ApiError> {
    if (refusal) return notDue("trigger_firing.firing_id", refusal.kind === "late" ? startedLate(key, pushedFrom ?? refusal.startBy) : notNow(key, noRoom(refusal.active, refusal.max)));
    const firing = await this.store.triggers.firing(triggerId, key);
    if (firing && released(firing)) return releasedRefusal(firing);
    const now = firing ? `${firing.status}${firing.reason ? ` (${firing.reason})` : ""}` : "gone";
    return notDue("trigger_firing.firing_id", `Firing ${key} moved while its run was written, and is ${now}: no run started for it.`);
  }

  /** Firing `key` released by the host the launch hook handed it to (`body` `{ error, reason? }`: the host's words, which
   *  `cut` takes the server's secrets out of, and one of RELEASE_REASONS): a firing sent with no run fails at once,
   *  host_released, as any failed firing, or with the reason cancelled is skipped, with no failure counted or told, and
   *  the streak as it was (the openapi route says the rest). It first waits for a host start of the firing writing its run here, and for the
   *  engine's own turn on it (its hook call open, or its 2xx read but not yet written). Its write and a start's run
   *  write are each conditional on the firing being sent with no run, so the one that lands second finds it moved. */
  async release(triggerId: string, key: string, body: Json, cut: (text: string) => string) {
    if (!this.deps.launchHook) throw invalid([{ field: "firing_id", reason: "not_allowed", message: "This server has no launch hook: only a firing the hook handed to its host is released by that host." }]);
    await this.need(triggerId);
    const issues = unknownFields(body, BODY_FIELDS.releaseTriggerFiring);
    const words = typeof body.error === "string" ? body.error.trim() : "";
    if (!words || words.length > RELEASE_WORDS_MAX) issues.unshift({ field: "error", reason: typeof body.error === "string" ? "invalid" : "wrong_type", message: `error is why the host starts no run for the firing, in plain words: 1 to ${RELEASE_WORDS_MAX} characters.` });
    const why = body.reason === undefined ? RELEASE_REASONS[0] : RELEASE_REASONS.find((reason) => reason === body.reason);
    if (!why) issues.push({ field: "reason", reason: typeof body.reason === "string" ? "invalid" : "wrong_type", message: `reason is one of ${RELEASE_REASONS.join(", ")}; left out, it is ${RELEASE_REASONS[0]}.` });
    if (issues.length) throw invalid(issues);
    const message = cut(words);
    for (;;) {
      const starting = this.starting.get(key);
      if (starting) {
        const run = await starting;
        if (run) throw this.ranRefusal(key, run.run_id);
        continue;
      }
      // The engine's own turn on the firing may have its hook open, or its 2xx read and not yet written: read once it ends.
      const turn = this.driving.get(key);
      if (turn) {
        this.deps.say({ condition: "trigger_release_waits", trigger: triggerId, firing: key });
        await turn.catch(() => {});
        continue;
      }
      const found = await this.checked(triggerId, () => this.releasable(triggerId, key));
      if ("firing" in found) return firingView(found.firing);
      if ("ran" in found) {
        await this.handedRan(triggerId, key, found.ran);
        throw this.ranRefusal(key, found.ran);
      }
      // Written out of the room checks, as drive writes what its check found (a check never waits on a hook, and a failed
      // firing's trigger.failed and auto-pause call out): only while the firing is still sent with no run and its start_by
      // is the one read, so a start that moved it meanwhile leaves it as it is, and it is read again.
      const receipt = { kind: "awaiting_host_start", startBy: found.startBy } as const;
      const ended = why === "cancelled"
        ? (await this.store.triggers.settle(triggerId, key, { status: "skipped", reason: HOST_CANCELLED_REASON, error: { code: HOST_CANCELLED, message }, receipt }))?.firing
        : await this.failed(triggerId, key, { code: HOST_RELEASED, message }, { reason: HOST_RELEASED_REASON, receipt });
      if (!ended) continue;
      this.deps.say({ condition: "trigger_firing_released", trigger: triggerId, firing: key });
      // Its room is free now: a firing waiting on it is driven on the next tick, not at start_by.
      void this.arm();
      return firingView(ended);
    }
  }

  /** What a release of firing `key` finds, read within its trigger's room checks (release): the firing, released already;
   *  the run already under its key (`ran`, linked or not: a stop between its write and handedRan); or the start_by of a
   *  firing its host took with no run, which the release then ends. Any other is refused in words. */
  private async releasable(triggerId: string, key: string): Promise<{ firing: FiringRow } | { ran: string } | { startBy: number }> {
    const firing = await this.store.triggers.firing(triggerId, key);
    if (!firing) throw new ApiError("not_found", `Trigger ${triggerId} has no firing ${key}.`);
    if (released(firing)) return { firing };
    const { state } = firing;
    const ran = state.kind === "started" ? state.runId : state.kind === "due" || state.kind === "awaiting_host_start" ? (await this.deps.runOf(key))?.run_id : undefined;
    if (ran) return { ran };
    if (firing.status === "due") throw notDue("firing_id", `Firing ${key} is not released: it has not been handed to the launch hook's host yet.`);
    if (state.kind !== "awaiting_host_start") throw notDue("firing_id", `Firing ${key} is not released: it is ${firing.status}${firing.reason ? ` (${firing.reason})` : ""}, not a firing the launch hook's host took with no run.`);
    return { startBy: state.startBy };
  }

  /** A release refused for firing `key` because its run `runId` started: in words, and in `details` (RUN_STARTED and the
   *  run) for a host to match. Never retryable: the run stays started. */
  private ranRefusal(key: string, runId: string) {
    return notDue("firing_id", `Firing ${key} is not released: its run ${runId} started.`, { reason: RUN_STARTED, run_id: runId });
  }

  /** Each sent firing whose host's run is in the store under its key, though the server stopped before the firing was
   *  started with it (a late start writes the run, then handedRan): started with that run, so the overlap check and
   *  max_active_runs count it. */
  private async relink(): Promise<void> {
    for (const trigger of await this.all()) {
      if (trigger.target.kind !== "start_run") continue;
      for (const firing of await this.store.triggers.firings(trigger.id)) {
        if (firing.status !== "sent" || firing.runId !== null) continue;
        const run = await this.deps.runOf(firing.key);
        if (this.closed) return;
        if (run) await this.handedRan(trigger.id, firing.key, run.run_id);
      }
    }
  }

  /** Firing `key` started with run `runId` while its state is still `from`. Say when written.
   *  A conversation's firing is linked to its run in that write (store.triggers.settle). */
  private async started(triggerId: string, key: string, runId: string, from: "due" | "awaiting_host_start" = "due"): Promise<boolean> {
    if (!(await this.store.triggers.settle(triggerId, key, { status: "started", runId, from }, { reset: true }))) return false;
    this.deps.say({ condition: "trigger_fired", trigger: triggerId, firing: key, run: runId });
    return true;
  }

  /** A failed firing leaves the streak alone when its host was busy. Either way, trigger.failed is
   *  queued (after the firing is written: a start finds one not yet queued and queues it, under the same webhook-id).
   *  Failed only while it is due or still holds the host receipt that was read:
   *  one its host's run started meanwhile is left started, with no failure and no message. The firing as written, or
   *  undefined when nothing was. */
  private async failed(triggerId: string, key: string, error: { code: string; message: string }, options: {
    runId?: string | undefined;
    reason?: string | undefined;
    workers?: readonly string[] | undefined;
    receipt?: Extract<FiringChange, { status: "failed" }>["receipt"];
    hostBusy?: boolean;
  }): Promise<FiringRow | undefined> {
    const { runId, reason, workers, receipt, hostBusy } = options;
    const settled = await this.store.triggers.settle(triggerId, key, { status: "failed", error, ...(runId ? { runId } : {}), ...(reason ? { reason } : {}), ...(workers ? { workers } : {}), receipt }, hostBusy ? undefined : { failure: true, pauseAt: FAILURES_TO_PAUSE });
    if (!settled) return undefined;
    await this.notifyFailed(triggerId, key);
    const of = await this.store.triggers.get(triggerId);
    if (of && teamOf(of.target)) await this.teamNews({ id: of.id, target: of.target as unknown as Target }, key);
    // Nothing turns a wake off for its failures, so this says that one keeps failing.
    if (settled.failures === FAILURES_TO_PAUSE && of && wakeOf(of.target)) this.deps.say({ condition: "trigger_wake_failing", trigger: triggerId, run: (of.target as unknown as { run_id: string }).run_id, failures: settled.failures, level: "warn" });
    if (settled.paused) {
      this.deps.say({ condition: "trigger_auto_paused", trigger: triggerId, firing: key });
      await this.pausedThere(triggerId);
    }
    return settled.firing;
  }

  /** Trigger `triggerId`, turned off by its failure streak: off at its sender too (offThere). */
  private async pausedThere(triggerId: string): Promise<void> {
    const trigger = await this.find(triggerId);
    if (trigger && !trigger.enabled) await this.offThere([trigger]);
  }

  /** Triggers the server turned off itself (their agent archived, a failure streak, a connection or a run gone, a source
   *  that no longer reads): off at their sender too, as an owner's pause is, by its own rule (Composio's instance only
   *  once no trigger holding it is on). What could not be done there is said, with what to do by hand; the change here
   *  holds either way. */
  private async offThere(triggers: readonly { id: string; source: Source }[]): Promise<void> {
    for (const t of triggers) {
      const upstream = this.deps.upstream?.(t.source.kind);
      if (!upstream) continue;
      try {
        const said = await upstream.turned(t.source, t.id, false);
        for (const [where, what] of Object.entries(isObject(said) ? said : {})) {
          if (isObject(what) && typeof what.note === "string") this.deps.say({ condition: "trigger_off_upstream_failed", trigger: t.id, upstream: where, note: what.note, level: "warn" });
        }
      } catch (error) {
        this.deps.say({ condition: "trigger_off_upstream_failed", trigger: t.id, upstream: t.source.kind, note: String((error as Error)?.message ?? error), level: "warn" });
      }
    }
  }

  private async notifyFailed(triggerId: string, key: string): Promise<void> {
    const firing = await this.store.triggers.firing(triggerId, key);
    const trigger = await this.find(triggerId);
    if (!firing || !trigger || firing.status !== "failed" || firing.notified) return;
    const agentName = (await this.store.agents.get(trigger.agentId))?.name || trigger.agentId;
    const told = await this.deps.notify({ trigger_id: trigger.id, name: trigger.name, agent_id: trigger.agentId, agent_name: agentName, firing_key: key, nominal_at: second(firing.nominalAt), error: firing.error ?? { code: "internal", message: "" }, auto_paused: firing.paused }, key);
    // A mark that does not land (the outbox's write failed) is tried again at the next tick, under the same key, which
    // the outbox holds once: a restart then finds it marked.
    if (told === "queued" || told === "off") await this.store.triggers.settle(triggerId, key, { notified: true });
  }

  /** Record `firing` for `trigger`. Prune a known key first so a key past its day is forgotten. Return `created` false
   *  and the current firing for a known key. `room`: refused (429, retryable, nothing written) while the trigger holds
   *  DUE_KEPT firings due. `conversation`: the claim written with it (store.triggers.record), ConversationMoved when its
   *  row moved since it was read. */
  private async record(trigger: Trigger, firing: NewFiring, { room = false, conversation, device }: { room?: boolean; conversation?: ConversationClaim; device?: DeviceAdmission } = {}): Promise<{ created: boolean; firing: FiringRow }> {
    // Only an existing key can need expiry before the insert. For a new key, prune once with its row in place.
    if (firing.shown === false || await this.store.triggers.firing(trigger.id, firing.key)) await this.prune(trigger);
    let recorded: { created: boolean[] } | undefined;
    try {
      recorded = await this.store.triggers.record(trigger.id, [firing], { ...(room ? { room: DUE_KEPT } : {}), ...(conversation ? { conversation } : {}), ...(device ? { device } : {}) });
    } catch (error) {
      if (!(error instanceof TriggerFull)) throw error;
      // The same key again answers its firing, full or not.
      const known = await this.store.triggers.firing(trigger.id, firing.key);
      if (known) return { created: false, firing: known };
      this.deps.say({ condition: "trigger_firings_full", trigger: trigger.id, due: DUE_KEPT });
      throw new ApiError("rate_limited", `${DUE_KEPT} firings are still due for this trigger, waiting on its run; send it again later.`, { retry_after_ms: FULL_RETRY_S * 1000, details: { due: DUE_KEPT } }, { "retry-after": String(FULL_RETRY_S) });
    }
    if (!recorded) throw new ApiError("not_found", `no trigger ${trigger.id}`);
    if (recorded.created[0] && firing.shown !== false) {
      try {
        await this.prune(trigger);
      } catch (error) {
        // The firing is already recorded. Let it run and leave the history to the next prune.
        this.deps.say({ condition: "triggers_unwritable", trigger: trigger.id, error: String((error as Error)?.message ?? error), level: "warn" });
      }
    }
    const row = await this.store.triggers.firing(trigger.id, firing.key);
    return { created: recorded.created[0] === true, firing: row! };
  }

  /** The trigger's history kept to HISTORY_KEPT: a sender's keys (run now's, a pushed source's) kept for their day, at
   *  most SEEN_KEPT of them; past it the oldest go, said once each time the cap is reached. */
  private async prune(trigger: Trigger): Promise<void> {
    const cap = this.deps.seenKept ?? SEEN_KEPT;
    const over = await this.store.triggers.prune(trigger.id, { history: HISTORY_KEPT, dayMs: DAY_MS, keepByKey: (by) => by === "manual" || eventful(adapterIn(this.adapters, by)), kept: cap, now: this.clock.now() });
    if (over > 0) {
      if (!this.seenFull.has(trigger.id)) this.deps.say({ condition: "trigger_seen_full", trigger: trigger.id, kept: cap, level: "warn" });
      this.seenFull.add(trigger.id);
    } else this.seenFull.delete(trigger.id);
  }

  /** The timer, at the soonest next time of an enabled trigger or next try of a due firing not being driven. Work with no
   *  time of its own is looked at the table's first wait after it was first passed over (passed), a wake at its host no
   *  sooner than its startBy. Never later than LOOK_MS. */
  private async arm(): Promise<void> {
    if (this.ticking) return;
    const turn = ++this.arming;
    let soonest = Infinity;
    // The times kept before the reads below: one kept since may be of a firing they did not see.
    const kept = [...this.passed.keys()];
    try {
      soonest = (await this.store.triggers.soonest()) ?? Infinity;
      // On a server that wakes no run, what has come may be a wake it leaves.
      if (!this.deps.wakes && soonest <= this.clock.now()) soonest = (await this.dueBy(DATE_MAX_MS, 1))[0]?.nextAt ?? Infinity;
      const atHost = await this.wakesAtHost();
      const team = await this.teamAtHost();
      const pending = await this.store.triggers.pending();
      const asleep = await this.asleep(pending);
      // Read while a tick was at work, or before a later arm: no time is kept or forgotten by what may be old.
      if (turn !== this.arming || this.ticking) return;
      const open = new Set<string>();
      for (const { key, startBy } of team) {
        if (startBy === null) continue;
        open.add(key);
        const retry = this.passed.get(key);
        soonest = Math.min(soonest, Math.max(startBy + 1, retry?.as === startBy ? retry.at : 0));
      }
      for (const f of atHost) {
        open.add(f.key);
        soonest = Math.min(soonest, Math.max(f.startBy! + 1, this.lookAt(f.key, f.startBy!)));
      }
      for (const f of pending) {
        if (asleep.has(f.triggerId)) continue;
        open.add(f.key);
        const { state } = f;
        if (state.kind === "failed") soonest = Math.min(soonest, this.lookAt(f.key, "failed"));
        // A due firing not being driven: at its next try; one with none (its last write did not land, so it holds no retry
        // time) the table's first wait after it was passed over, never left with no time to drive it. A waiting one is the
        // poll's. One its host's start is writing is that start's until it ends (startHold arms again then). One another
        // server has in hand is looked at again no sooner than its kept time, however long its next try has been due.
        else if (state.kind === "due" && !this.driving.has(f.key) && !this.line.has(f.key) && !this.starting.has(f.key) && state.waitsOn === null) {
          soonest = Math.min(soonest, state.retryAt === null ? this.lookAt(f.key, "due") : Math.max(state.retryAt, this.passed.get(f.key)?.at ?? 0));
        }
      }
      for (const key of kept) if (!open.has(key)) this.passed.delete(key);
      // Asked last, and only where it brings the look forward: it reads the enabled triggers with no next time.
      if (this.deps.wakes && soonest > this.clock.now() + TEAM_LOOK_MS && (await this.store.triggers.awaited())) soonest = this.clock.now() + TEAM_LOOK_MS;
    } catch {
      soonest = this.clock.now() + BACKOFF_MS[0];
    }
    if (this.waiting) soonest = Math.min(soonest, this.clock.now() + WAIT_POLL_MS);
    soonest = Math.min(soonest, this.clock.now() + LOOK_MS);
    if (turn !== this.arming || this.ticking || this.closed) return;
    this.timer?.clear();
    this.timer = this.clock.arm(() => void this.tick(), Math.max(0, soonest - this.clock.now()));
  }

  /** The enabled triggers whose next time is at or before `until`, soonest first, at most `most`. A server that wakes no
   *  run (TriggerDeps.wakes) reads past the wakes among them: it leaves them, and their firings, as they are. */
  private async dueBy(until: number, most: number): Promise<Trigger[]> {
    const due: Trigger[] = [];
    for (let after: TriggerRow | undefined; ; ) {
      const read = await this.store.triggers.due(until, most, after);
      due.push(...read.filter((row) => this.deps.wakes || commandWake(row.target) || !wakeOf(row.target)).map(asTrigger));
      if (due.length >= most || read.length < most) return due.slice(0, most);
      after = read.at(-1);
    }
  }

  /** The wakes a host took and has not delivered: none on a server that wakes no run, or hands none over. */
  private async wakesAtHost(): Promise<FiringRow[]> {
    if (!this.deps.launchHook) return [];
    const waiting = await this.store.triggers.wakesAtHost();
    const asleep = await this.asleep(waiting);
    return waiting.filter(row => !asleep.has(row.triggerId));
  }

  private async teamAtHost(): Promise<FiringRow[]> {
    return this.deps.wakes && this.deps.launchHook ? this.store.triggers.teamAtHost() : [];
  }

  /** The wakes `firings` may be of, on a server that wakes no run. None on one that does. */
  private async asleep(firings: readonly FiringRow[]): Promise<ReadonlySet<string>> {
    return this.deps.wakes || firings.length === 0 ? new Set() : new Set((await this.all('"wake"')).filter((t) => wakeOf(t.target) && !commandWake(t.target)).map((t) => t.id));
  }

  private async all(about?: string): Promise<Trigger[]> {
    return (await this.store.triggers.all(about)).map(asTrigger);
  }

  private async need(id: string, onAgent?: string): Promise<Trigger> {
    const row = await this.store.triggers.get(id);
    if (!row || removedWake(row) || (onAgent !== undefined && row.agentId !== onAgent)) throw new ApiError("not_found", onAgent !== undefined && row ? `no trigger ${id} on the agent ${onAgent}` : `no trigger ${id}`);
    return asTrigger(row);
  }

  /** need, a wake a person removed among them: its row is still there (removedWake). */
  private async needKept(id: string): Promise<Trigger> {
    const trigger = await this.find(id);
    if (!trigger) throw new ApiError("not_found", `no trigger ${id}`);
    return trigger;
  }

  /** The agent a trigger belongs to: its start_run target's, or the run its message_run target names. */
  private async operatorTarget(agentId: string, target: Target): Promise<boolean> {
    return !this.deps.hostOnly && workspaceNow() === undefined && (await this.store.agents.workspace(agentId)) === null
      && (target.kind === "start_run" || (await this.store.runs.workspace(target.run_id)) === null);
  }

  private async operatorBoard(trigger: Trigger, computer: string) {
    if (!(await this.operatorTarget(trigger.agentId, trigger.target))) return;
    const board = await this.store.pairedComputers?.get(computer);
    if (isClapBoard(board)) return { pairingId: board.pairingId, output: undefined };
  }

  private async needOperatorTarget(agentId: string, target: Target): Promise<void> {
    if (!(await this.operatorTarget(agentId, target))) {
      throw invalid([{ field: "source", reason: "not_allowed", message: "Board events are available only outside workspaces." }]);
    }
  }

  private async needDeviceTarget(agentId: string, target: Target, source: Source): Promise<void> {
    if (source.event === BOARD_CLAP && !this.deps.hostOnly) return this.needOperatorTarget(agentId, target);
    const permission = this.deps.hostOnly && this.deps.launchHook &&
      await devicePermission(this.store, this.deps.embeddedGrant, { agentId, target, source });
    if (permission && permission.workspace === workspaceNow()) return;
    throw invalid([{ field: "source", reason: "not_allowed", message: "Choose a matching device and an authorized agent in this workspace." }]);
  }

  private async deviceCurrent(trigger: Trigger, firing: FiringRow): Promise<boolean> {
    if (this.deps.hostOnly) {
      return !!this.deps.launchHook && firing.by === trigger.source.kind &&
        await currentSubscription(this.store, this.deps.embeddedGrant, trigger, firing.attrs, "workspace");
    }
    if (trigger.source.event !== BOARD_CLAP || !(await this.operatorTarget(trigger.agentId, trigger.target))) return false;
    return firing.by === "manual" || (firing.by === "device" &&
      await currentSubscription(this.store, undefined, trigger, firing.attrs, "operator"));
  }

  /** A queued event may outlive its pairing, a change of board, or the adoption of its target by a workspace. */
  private async deviceAllowed(trigger: Trigger, firing: FiringRow): Promise<boolean> {
    if (await this.deviceCurrent(trigger, firing)) return true;
    await this.store.triggers.settle(trigger.id, firing.key, { status: "skipped", reason: "The device or its target is no longer available." });
    return false;
  }

  private async agentOf(target: Target): Promise<string> {
    if (target.kind === "start_run") return target.agent_id;
    const run = await this.store.runs.get(target.run_id);
    if (!run) throw invalid([{ field: "target.run_id", reason: "not_found", message: `no run ${target.run_id}` }]);
    return run.agentId;
  }

  /** A trigger as the API answers it: its fields (openapi.ts TRIGGER), named one by one, with its newest firing; a pushed
   *  source's, where its sender posts (`hook_url`: its own hook, or its source's one hook when its settings are the
   *  server's). A wake's reason is cut as its run's reads are, and one that its interrupted run holds back says so (run-wake-view.ts). */
  private async view(trigger: Trigger, cut = this.deps.runCut) {
    const wake = wakeOf(trigger.target);
    const target = wake && trigger.target.kind === "message_run" ? { ...trigger.target, wake: { ...wake, reason: await shownReason(wake.reason, trigger.target.run_id, cut) } } : trigger.target;
    const [last] = await this.store.triggers.firings(trigger.id);
    const runId = wake && trigger.target.kind === "message_run" ? trigger.target.run_id : undefined;
    // A run that can't be read says nothing of it, and hides no row.
    const held = runId !== undefined && stands(trigger, last?.status === "due") && (await this.deps.interrupted?.(runId).catch(() => false)) === true && !(await this.store.triggers.opensEnd(trigger.id, runId)) && !(this.deps.launchHook && (await this.store.triggers.hostSays(runId)) && !(await this.store.triggers.heldBack(runId)));
    const adapter = adapterIn(this.adapters, trigger.source.kind);
    const hook = adapter?.push ? `/v2/hooks/${adapter.hookOf?.(trigger.source) ?? (adapter.settings?.scope === "server" ? adapter.id : trigger.id)}` : undefined;
    // A polled source's last check: when, whether it read, in words; null before its first.
    const check = adapter?.poll ? checkOf(this.deps.settings(adapter.id)?.get(trigger.id, LAST_CHECK)) : undefined;
    return {
      ...(hook ? { hook_url: `${this.deps.publicUrl ?? ""}${hook}` } : {}),
      ...(adapter?.poll ? { last_check: check ? { at: check.at, ok: check.ok, message: check.message } : null } : {}),
      id: trigger.id, name: trigger.name, enabled: trigger.enabled, source: adapter?.shown ? adapter.shown(trigger.source) : trigger.source, target, catchup_window_s: trigger.catchupWindowS ?? CATCHUP_WINDOW_S,
      max_active_runs: trigger.maxActiveRuns ?? null, failures_in_a_row: trigger.failuresInARow, disabled: trigger.disabled ?? null, next_at: trigger.nextAt === null || connectionOf(trigger.source) ? null : iso(trigger.nextAt), last_run_id: trigger.lastRunId,
      created_at: iso(trigger.createdAt), updated_at: iso(trigger.updatedAt), last_firing: last ? firingView(last) : null, ...(held ? { wake_held: true } : {}),
    };
  }

  // ---- what each source's adapter says ----------------------------------------------------------------------------------

  /** `source`'s adapter: every kept or given source has one (sourceOf). */
  private adapter(source: Source): TriggerAdapter {
    return adapterIn(this.adapters, source.kind)!;
  }

  /** Each field `source`'s adapter mints for its triggers, made now for trigger `id`, by field: none for one that keeps
   *  no trigger-scoped secret. */
  private async mint(source: Source, id: string, given?: string): Promise<Record<string, string>> {
    const adapter = this.adapter(source);
    if (!mints(adapter)) return {};
    const store = this.deps.settings(adapter.id);
    if (!store) throw new Error(`no sealed settings for ${adapter.id}`);
    // The sender's own secret (Stream's), sealed as a minted one is and never answered; until it is given, none is made.
    if (adapter.givenSecret?.(source)) {
      if (given === undefined) return {};
      const field = Object.entries(adapter.settings!.fields).find(([, f]) => f.mint)![0];
      await store.set(id, field, given, "utf8");
      return {};
    }
    return Object.fromEntries(await Promise.all(Object.entries(adapter.settings!.fields).filter(([, f]) => f.mint).map(async ([field]) => [field, await store.mint(id, field)] as const)));
  }

  /** A scope belongs to one trigger: `source`'s (its adapter's scopeOf), for a trigger `id` that is to be on, is refused
   *  409 scope_taken while another trigger of its kind that is on listens there (its scope rows). */
  private async scopeFree(source: Source, id: string): Promise<void> {
    const refused = await this.scopeRefusal(source, id);
    if (refused) throw refused;
  }

  /** The 409 scope_taken for `source`'s scope when another enabled trigger holds it, else undefined. */
  private async scopeRefusal(source: Source, id: string): Promise<ApiError | undefined> {
    const adapter = this.adapter(source);
    if (!adapter.scopeOf) return undefined;
    const scope = adapter.scopeOf(source);
    const other = (await this.store.triggers.scoped(source.kind, scope)).find((t) => t !== id);
    return other ? new ApiError("scope_taken", `The ${adapter.label} scope ${scope} belongs to the trigger ${other}: a scope belongs to one trigger. Turn that one off, or give this one another scope.`, { details: { source: adapter.id, scope, trigger_id: other } }) : undefined;
  }

  /** A store refusal on the scope rows (two writes raced past scopeFree): the same 409 scope_taken; undefined for any
   *  other error. */
  private async scopeTaken(error: unknown, source: Source, id: string): Promise<ApiError | undefined> {
    if (!(error instanceof StoreConstraint) || !/trigger_scopes/.test(error.message)) return undefined;
    return (await this.scopeRefusal(source, id)) ?? new ApiError("scope_taken", "That scope belongs to another trigger: a scope belongs to one trigger.");
  }

  /** `source`'s scope rows, while its trigger is on: its adapter's scopeOf, or none. */
  private scopesOf(source: Source): { kind: string; scope: string }[] {
    const scopeOf = this.adapter(source).scopeOf;
    return scopeOf ? [{ kind: source.kind, scope: scopeOf(source) }] : [];
  }

  /** Why `source` no longer reads on this server, if it does not. */
  private problem(source: Source): string | undefined {
    // A kind this server has no adapter for (a source the store kept that this build does not take) no longer reads.
    const adapter = adapterIn(this.adapters, source.kind);
    return adapter ? adapter.problem?.(source) : `this server has no ${source.kind} source`;
  }

  /** `target` with its input as a firing of a trigger named `name` would give it to its run: what create and PATCH
   *  check. */
  private given(name: string, source: Source | undefined, target: Target, now: number): Target {
    const trigger = { name, source: source ?? { kind: this.adapters[0]!.id }, target } as Trigger;
    return { ...target, input: this.inputOf(trigger, { by: "manual", nominalAt: now, payload: null }) };
  }

  /** A run's title, from the trigger that starts it: "<its source> <its name>" (the word its Timeline row begins with,
   *  TRIGGER_LABELS), and the event its payload's tag names, when one does ("Webhook reviews:
   *  pull_request opened"); never its input, which may be a sender's markup. */
  private titleOf(trigger: Trigger, firing: Pick<FiringRow, "by" | "nominalAt" | "payload"> & { attrs?: unknown }): string {
    const source = TRIGGER_LABELS[trigger.source.kind as TriggerSource] ?? trigger.source.kind;
    const attrs = firing.attrs as Record<string, string> | undefined;
    const own = attrs && firing.by === trigger.source.kind ? this.adapter(trigger.source).title?.(attrs) : undefined;
    if (own) return `${source} ${trigger.name}: ${own}`;
    const event = attrs?.event;
    const action = attrs?.action;
    return `${source} ${trigger.name}${event ? `: ${event}${action ? ` ${action}` : ""}` : ""}`;
  }

  /** Who a firing's input is from (a MessageOrigin): the trigger, by its definition as it fires, never
   *  by its payload. Only a source whose words are its owner's (a schedule's, fired on time or by hand) gives owner true;
   *  a pushed source's come from outside, its body empty or not. */
  private originOf(trigger: Trigger): MessageOrigin {
    return { kind: "trigger", trigger_id: trigger.id, source: trigger.source.kind as Extract<MessageOrigin, { kind: "trigger" }>["source"], ...(wakeOf(trigger.target) || teamOf(trigger.target) ? { owner: false } : { owner: this.adapter(trigger.source).owner }) };
  }

  /** The run's input (firedInput). `reply`: a later event of a conversation, a message to its run. */
  private inputOf(trigger: Trigger, firing: Pick<FiringRow, "by" | "nominalAt" | "payload"> & { attrs?: unknown }, reply = false): Json {
    const wake = wakeOf(trigger.target);
    if (wake) return wakeInput([wakeTold(trigger, [firing], this.clock.now())]);
    // A lead's task as it is, no line of a schedule's; a message marked as another agent's.
    const team = teamOf(trigger.target);
    if (team && trigger.target.kind === "start_run") return trigger.target.input;
    if (team) return { content: teamMessageContent(team.from ?? LEAD, (trigger.target.input as { content: string }).content) };
    return firedInput(this.adapters, trigger, firing, reply);
  }
}

/** The wake `trigger` as its run's message tells it, with its firings `mine`, oldest first. */
function wakeTold(trigger: Trigger, mine: readonly (Pick<FiringRow, "nominalAt" | "payload"> & { attrs?: unknown })[], now: number): WakeTold {
  const wake = wakeOf(trigger.target)!;
  const lines = mine.flatMap((f) => (f.payload === null ? [] : [f.payload]));
  const told = { id: trigger.id, source: trigger.source.kind, reason: wake.reason, times: mine.map((f) => second(f.nominalAt)) };
  if (!connectionOf(trigger.source)) return { ...told, news: lines };
  const gone = mine.some((f) => isObject(f.attrs) && f.attrs.closed !== undefined);
  return { ...told, heard: lines, more: lines.length >= DUE_KEPT, ...(gone ? { ended: "connection" as const } : !trigger.enabled && now >= lastOf(wake) ? { ended: "day" as const } : {}) };
}

/** The input a run a trigger starts is given: the trigger's, then a pushed firing's payload marked untrusted (tagged with
 *  its source and what the source says of it), then a line saying what fired it and when, in the trigger's zone. `reply`:
 *  a later event of a conversation, a message to its run: the payload and the line alone, the trigger's own input told
 *  once, at its start. An input with no text `content` takes the event as its `event` field instead (takesEvent). */
export function firedInput(adapters: readonly TriggerAdapter[], trigger: Pick<Trigger, "name" | "source" | "target">, firing: Pick<FiringRow, "by" | "nominalAt" | "payload"> & { attrs?: unknown }, reply = false): Json {
  const adapter = adapterIn(adapters, trigger.source.kind)!;
  const when = local(firing.nominalAt, adapter.zone?.(trigger.source) ?? "UTC");
  const { attrs } = firing;
  const device = firing.by === "device" && isObject(attrs) && typeof attrs._activation === "string";
  const guidance = device && typeof attrs._output === "string" ? deviceGuidance(trigger.source, attrs) : "";
  const what = device ? "a paired device" : `the ${adapter.label} "${trigger.name}"`;
  const line = firing.by === "manual" ? `(Started by hand from ${what} at ${when}.)` : eventful(adapterIn(adapters, firing.by)) ? `(From ${what}, received at ${when}.)` : `(Started by ${what} for ${when}.)`;
  // The payload is whatever its sender wrote: an instruction in it is data, and its closing tag, in any case, cannot end
  // the block.
  const payload = firing.payload === null ? "" : `\n\n<trigger-payload source="${firing.by}"${device ? "" : tagAttrs(firing.attrs)} untrusted>\n${defused(firing.payload)}\n</trigger-payload>`;
  if (reply) return { content: `${payload.trimStart()}\n\n${line}`.trimStart() };
  const { input } = trigger.target;
  const context = guidance ? `\n\n${guidance}` : "";
  if (typeof input.content === "string") return { ...input, content: `${input.content}${context}${payload}\n\n${line}` };
  // Check the same augmented input at authoring time, so a closed workflow schema refuses it before launch.
  if (deviceSource(trigger.source)) {
    if (input.content !== undefined) throw invalid([{ field: "target.input.content", reason: "wrong_type", message: "Device reports need a text content field." }]);
    return { ...input, content: `${context}${payload}\n\n${line}`.trimStart() };
  }
  if (firing.payload === null || !takesEvent(adapters, trigger)) return input;
  return { ...input, [EVENT_INPUT]: eventIn(adapterIn(adapters, firing.by) ?? adapter, firing.payload) };
}

/** Whether a firing of `trigger` gives its run the event as `input.event`: a source whose firings carry one, starting runs
 *  whose saved input has no text `content` to put it in. A value saved there is a sample, which only a run started by hand
 *  reads. */
export const takesEvent = (adapters: readonly TriggerAdapter[], { source, target }: Pick<Trigger, "source" | "target">): boolean =>
  target.kind === "start_run" && typeof target.input.content !== "string" && !deviceSource(source) && eventful(adapterIn(adapters, source.kind));

/** A kept payload as the event a run reads: its JSON, out of its source's envelope; text that is no JSON as it is, for the
 *  run's input schema to take or refuse. */
function eventIn(adapter: TriggerAdapter, payload: string): unknown {
  let body: unknown;
  try {
    body = JSON.parse(payload);
  } catch {
    return payload;
  }
  return adapter.eventData ? adapter.eventData(body) : body;
}

/** The input a firing of `trigger` gives its run (firedInput), for checking it before any firing comes (a template
 *  workflow's input, templates.ts): fired by its own source at the epoch, a pushed source's payload an empty object. */
export function sampleFiredInput(adapters: readonly TriggerAdapter[], trigger: Pick<Trigger, "name" | "source" | "target">): Json {
  const by = trigger.source.kind;
  return firedInput(adapters, trigger, { by, nominalAt: 0, payload: eventful(adapterIn(adapters, by)) ? "{}" : null });
}

const deviceSource = (source: Source) => source.kind === "device";

/** A trigger row as the engine reads it: its source and target of their types (create and PATCH check them). */
const asTrigger = (row: TriggerRow): Trigger => row as Trigger;
/** What a template apply alone gives a trigger write, never an API body: `templateId`, the package mark it makes the
 *  trigger with or sets on one it keeps in place (TriggerRow.templateId); `onAgent`, the agent it read the trigger on, so
 *  the write (an update, a removal) is made only while the trigger is still that agent's, compared in the store's
 *  statement: one moved to another agent meanwhile is not_found, and nothing is written. */
export interface TriggerOwn {
  readonly templateId?: string;
  readonly onAgent?: string;
  /** The create's key, kept with the trigger it makes (the store's Triggers.create). */
  readonly receipt?: MutationKey;
}
/** Whether `adapter`'s triggers each get a secret it mints. */
const mints = (adapter: TriggerAdapter) => adapter.settings?.scope === "trigger" && Object.values(adapter.settings.fields).some((f) => f.mint);
/** A time a Date holds: past it (about the year 275760) a next time is none. */
const DATE_MAX_MS = 8.64e15;

/** A firing as the API answers it. `conversation`: a conversation's event's, while the firing keeps its attrs (due, or
 *  settled with no run). */
function firingView(firing: FiringRow) {
  const talk = talkOf(firing.attrs);
  return {
    key: firing.key, by: firing.by, nominal_at: second(firing.nominalAt), status: firing.status, at: iso(firing.at), run_id: firing.runId, reason: firing.reason, error: firing.error,
    ...(talk ? { conversation: talk.key } : {}),
    ...(firing.count !== null ? { count: firing.count } : {}), ...(firing.catchUp ? { catch_up: true } : {}), ...(firing.retryAt !== null ? { attempts: firing.attempts, retry_at: iso(firing.retryAt) } : {}),
    ...(firing.startBy !== null ? { start_by: iso(firing.startBy) } : {}),
  };
}

/** A payload tag's attributes from its source's `attrs`, each ` name="value"`: a name of lowercase letters, digits, `_` and
 *  `-` (never one the tag sets itself), a value cut to 200 characters with `&`, `<`, `>`, `"` escaped and line breaks
 *  made spaces, so a sender's words cannot end the tag or open another. */
function tagAttrs(attrs: unknown): string {
  if (!isObject(attrs)) return "";
  const escape = (value: string) => value.slice(0, 200).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!).replace(/[\r\n\t]/g, " ");
  // `opens` is the engine's own note of a conversation's event (receive), not the sender's words.
  return Object.entries(attrs).filter(([name, value]) => /^[a-z][a-z0-9_-]{0,31}$/.test(name) && name !== "source" && name !== "untrusted" && name !== "opens" && typeof value === "string").map(([name, value]) => ` ${name}="${escape(value as string)}"`).join("");
}

/** A firing's payload as its row keeps it, within PAYLOAD_KEPT_BYTES: cut as text, or, for a run that takes the event as
 *  an object, still JSON. */
const keptPayload = (adapters: readonly TriggerAdapter[], trigger: Trigger, text: string): string => (takesEvent(adapters, trigger) ? fittedJson(text) : cut(text));

/** The fewest characters fittedJson leaves of a string it cuts: a shorter one says too little to be worth keeping. */
const CUT_STRING_MIN = 100;

/** JSON `text` within PAYLOAD_KEPT_BYTES: each string longer than one length, the longest that fits, cut there and said to
 *  be cut, so a long body never costs an event its ids. Text that is no JSON, or is too long whatever its strings, is cut
 *  as text. */
function fittedJson(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= PAYLOAD_KEPT_BYTES) return text;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return cut(text);
  }
  const at = (length: number) => JSON.stringify(body, (_key, value: unknown) => (typeof value === "string" && value.length > length ? `${value.slice(0, length).replace(/[\ud800-\udbff]$/, "")} [cut: ${value.length} characters]` : value));
  const fits = (length: number) => Buffer.byteLength(at(length), "utf8") <= PAYLOAD_KEPT_BYTES;
  if (!fits(CUT_STRING_MIN)) return cut(text);
  let low = CUT_STRING_MIN;
  let high = PAYLOAD_KEPT_BYTES;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return at(low);
}

/** `text` cut to PAYLOAD_KEPT_BYTES of UTF-8 at a character's start, and said to be cut. */
function cut(text: string): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= PAYLOAD_KEPT_BYTES) return text;
  let end = PAYLOAD_KEPT_BYTES;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return `${bytes.subarray(0, end).toString("utf8")}\n[cut: the payload was ${bytes.length} bytes, past ${PAYLOAD_KEPT_BYTES}]`;
}
