import { type TeamBounds, TEAM_USUAL } from "./env-switch.js";
import { createHash } from "node:crypto";
import type { Mounts } from "./workspace/run-places.js";
import { openToOutsiders } from "./workspace/outsiders.js";
import { deviceKindsOf } from "./device-answers.js";
import { forOneFolder, LIVE, type Offer, stays } from "./device-kinds/index.js";
import { namesPaired } from "./workspace/attached-computers.js";
import { turnRatesOf } from "./turn-rates.js";
import { dayAtStart, type Starter } from "./person-zone.js";
import { subagentsSettingOf, type SubagentsSetting } from "./subagents-setting.js";
import { turnLaunchCap } from "./turn-limits.js";
import { type CommandWrite, type RevisionChange, RevisionMovedOn, TurnConflict } from "./store/store.js";
import { UsageCutUnavailable } from "./store/usage-snapshots.js";
import { staleTurn, turnBudget, usageUnavailable } from "./turn-budget.js";
import { boxAllowBoth } from "./box-settings.js";
import type { EarlierRuns } from "./earlier-run.js";
import { existingMachineOf, type NamedMachine, refuseForExisting } from "./existing-computer-start.js";
import type { ExistingMachine } from "./workspace/existing-for-claim.js";
import { egressUnread, RUN_EGRESS_NONE, RUN_EGRESS_OPEN, type RunEgress, runEgressOf } from "./run-egress.js";
import { reconcileProjectCheckpoints } from "./source-sync/checkpoints.js";
import { requireSavedProject } from "./source-sync/checkpoint-gate.js";
import type { SourceIOReceipt } from "./source-sync/io.js";
import { NATIVE_RUN_OVERRIDES_UNSUPPORTED, nativeOf, nativeRunOverrides } from "./native/binding.js";
import { launchNative } from "./native/connection.js";
import { CLI_UNCONFINED, strictProcesses } from "./process-confinement.js";
// The write half of the run's server cut (design 2.1, "the runner takes every run"): the functions the v2 routes call to
// start a run and to act on one (message, stop, raise, approve, archive), over the one store (A). The old per-run-process
// model (runs.ts: a child process, an HTTP door, serve.json, carry-back) is gone; the server only writes rows. A start is an
// INSERT of a queued run plus its launch body (run-launch.ts), which a runner reads at its claim; every other act is a
// command row (runner/commands.ts: stop, steer, approve, deny, raise), which the run's runner reads and applies. The
// acceptance checks and the words a refusal answers with are the old runs.ts ones, kept verbatim; only where the behaviour
// lived moves (to the runner), not what a person or a model sees.
//
// A run's live moment — whether it is working, waiting on a person, paused at its cap, which tool call waits for approval —
// is the run view's to read from the journal (the server's view layer, run-view.ts). These writers take it as `RunMoment`
// and never recompute it; the coarse facts a row already holds (its state, its launch cap) they read from the store.
import { randomBytes, randomUUID } from "node:crypto";
import type { Revision } from "./agent-rows.js";
import type { McpPin } from "./mcp-gateway.js";
import type { MessageOrigin } from "./timeline/index.js";
import { type AgentEntry, type ExternalRef, externalKey, getAgent, ownedElsewhere } from "./agents-store.js";
import { CAP_TOLERANCE, money } from "./cap.js";
import { type HostCap, hostCapOf } from "./host-cap.js";
import { capOfBody, ceilingIssues, type KnownProviders, limitsAfterRaisesOf, limitsBody, paneRaiseIssue, raisedLimits, rateOfLimits, runLimitsOf, type RunLimits } from "./run-limits.js";
import { toolQuotasOf } from "./tool-quotas.js";
import { deniesNotHeld, paneDeniesRefusal, runToolSettingsOf } from "./run-tool-settings.js";
import type { BrowserSendLimits } from "./browser-sends.js";
import type { AgentlessStart } from "./in-process.js";
import { heldRefused, holdOf, NO_AGENT } from "./computer-held.js";
import { type AttachCli, paneCliRefusal, paneHarnessOf, paneMessageRefusal, paneOf, runAttachCliOf } from "./attach-clis.js";
import { computerOfPlace, type ComputerSetting, filesAreWorkspaces, outlastsRun, settingOfDefinition } from "./computer-setting.js";
import { ApiError, type InputIssue, invalid, unsupported } from "./errors.js";
import { labelsOf } from "./run-labels.js";
import { STARTED_BY } from "./wake-run.js";
import { DEFAULT_HARNESS, harnessOfBody } from "./harness.js";
import { hostMemory, neverFits } from "./host.js";
import { NOT_SET_UP } from "./runnable.js";
import { uuidv7 } from "./ids.js";
import { importedAgentId } from "./workspace/disk-import.js";
import { redacted, redactedOutput, redactedOutputWhole } from "./key-refusal.js";
import { chooseWorkflows, learnedSection, type LearningMode, learnsOf, RUN_LEARNING_USE, type Seed, type Shown } from "./learning.js";
import { MODEL_PROVIDER, thinkingLevel } from "./model.js";
import { hostLoginModelOf, modelAccessOf, modelAccessRunIssues, planModelNamed } from "./model-access.js";
import { type AccessMove, alreadyMoved } from "./model-access-move.js";
import { heldAccess } from "./runner/login-egress.js";
import { type Place, resolvePlace } from "./place.js";
import { githubTargetOf } from "./github.js";
import { type RepoBinding, repoOf } from "./run-repo.js";
import { type LaunchDisk, hostScopeOf, launchBody, mediaLaunch, type MissionLaunch, type ProjectLaunch, readLaunchBody, RUN_TITLE_CHARS, sourceProjectOf, type RunLaunch, type StartCheck } from "./run-launch.js";
import { learningDiskOf } from "./learn/learning-of.js";
import { type LearningLoop, RUN_LEARNING_NEEDS_CAP, runLearningSettingsOf, triggerLearningIssue, workflowLearningIssue } from "./learning-setting.js";
import { noteRunLearning } from "./agent-run-learning.js";
import { keyTargetOf, type ModelKeyTarget, modelKeyRequired, serverKeyMissing } from "./run-model-key.js";
import { type ApprovalDecision, raiseFollowUpId, type RunMoment } from "./run-view.js";
import { TURN_FIGURE_FIELD, turnFigureDue } from "./runner/journal-kinds.js";
import { sendCommand } from "./runner/commands.js";
import { refuseRunKeyWaitWhileEarlierRunner, type BesideRunner, PRESENCE_RENEW_MS, refuseExpectModeWhileEarlierRunner, refuseHarnessSharingUser, refuseHarnessWhileEarlierRunner, refuseLearnWhileEarlierRunner, refuseTurnWhileEarlierRunner, refuseLowerCapWhileEarlierRunner, refuseMessageFilesWhileEarlierRunner, refuseSaidWhileEarlierRunner, refuseTurnCostWhileEarlierRunner, refuseWhileNoRunner } from "./runner/presence.js";
import { type RunLaunchInput, RevisionMoved, PaneLimit, PaneLive, PaneStopping, FINAL_STATES, stoppedByPerson, AgentDeleting, AgentPurged, AgentArchived, AnswerTaken, CapFenced, RunKeyNeeded, lastMessageId as newestMessageId, CommandRaced, ExternalBodyConflict, ExternalWorkspaceConflict, FiringMoved, type LaunchSealed, type MessageFiring, type NewRevision, type RevisionRow, RunFinal, type RunOrigin, type Relaunch, type RunRow, type Store, StoreConstraint, StoreLaunchMissing } from "./store/index.js";
import { canonical } from "./store/agent-body.js";
import type { CommandReceipt } from "./store/mutation-receipt.js";
import type { FiringStart, TriggerRow } from "./store/store.js";
import { sourceSyncOf } from "./source-sync/types.js";
import { toolingOf } from "./tools.js";
import { defaultTools, runRevision, runTools } from "./default-tools.js";
import { WEB_TOOLS } from "./web-search.js";
import { type Plane, planeFor, type ToolSettingsMap } from "./tool-plane.js";
import { declaredKeys, undeclaredKeys, withCarried } from "./run-keys.js";
import type { RunTrigger } from "./triggers.js";
import type { ShareShort } from "./cap-short.js";
import { callerNow, triggerCaller } from "./run-caller.js";
import type { PlaceOptions } from "./uploads-archil.js";
import { workspaceNow } from "./workspace-scope.js";
import type { WorkspaceDisk } from "./workspace/workspace-disk.js";
import { askAtOnce, endUnsavedNow } from "./workspace/computer-kept.js";
import { paneDiskRefusal } from "./workspace/pane-folder.js";
import { paneLimitRefusal, paneMaxOf } from "./pane-names.js";
import { clip } from "@parcha/agentrun-web/server";
import { plainOtherwise } from "./question-answers.js";
import { atComputer, BY_TEAM, TEAM_TOOL } from "./team.js";
import { type PausedFor, pausedRun } from "./host-pause.js";
import { teamListOf } from "./team-list.js";
import { blankInputIssue, IDEMPOTENCY_TTL_S, inputIssues, isObject, type Json } from "./validate.js";
import { KEY_BROUGHT } from "./run-wakes.js";

/** The store slice these writers need: the run rows, its commands, and the origin read a retry makes. */
export type RunsStore = Pick<Store, "runs" | "command" | "commands" | "runOfOrigin">;

/** The run view (run-view.ts) owns a run's live moment and how an approval was answered (statusOf and the predicates it
 *  folds from the journal). The write half reads the moment and never recomputes it; both types are re-exported here so the
 *  writers and their callers (trigger-targets.ts) import them from one place. */
export type { ApprovalDecision, RunMoment };

/** Why a message that may not answer a person's question is not sent (runs.ts WAITS_ON_A_PERSON). */
export const WAITS_ON_A_PERSON = "The run is waiting on a person.";
/** `details.reason` of a start refused because the run's budget for model requests cannot pay for one request at the
 *  least output its harness sends (cap-short.ts shareShortOf), beside `model_budget_usd` and `least_usd`. */
export const MODEL_BUDGET_SHORT = "model_budget_short";

/** A run that may not take this act because it waits on a person (runs.ts waitingRefusal). */
const waitingRefusal = (): ApiError => new ApiError("not_continuable", WAITS_ON_A_PERSON, { details: { reason: "waiting" } });

/** An imported run takes no message: it is history, not run here (runs.ts importedRefusal). */
function importedRefusal(moment: RunMoment): ApiError {
  const source = moment.importedSource;
  return new ApiError("not_continuable", `This run was imported from ${source}: it is history, not run here, so it takes no message. Start a new run of the agent.`, {
    details: { reason: "imported", imported_from: source },
    next_action: { type: "request", method: "POST", path: `/agents/${moment.agentId}/runs`, caller_supplies: ["input", "Idempotency-Key"] },
  });
}

/** Archiving closes a run: it, or a run of its archived agent, takes no message (nor a person's `!command`: attachCheck),
 *  said as archived (never as finished). Another system's agent is archived only by its delete: said so, as every run of
 *  it is refused (AgentDeleting). */
export async function refuseArchived(store: Pick<Store, "agents">, moment: RunMoment): Promise<void> {
  const archivedAgent = moment.archived === "agent" ? await store.agents.get(moment.agentId) : null;
  if (archivedAgent && ownedElsewhere(archivedAgent)) throw new AgentDeleting(moment.agentId);
  if (moment.archived !== undefined) throw archivedRefusal(moment);
}

/** An archived run, or a run of an archived agent, takes no message: archiving closes it. Said as archived, never as
 *  finished, with the way back: unarchive it (or its agent), or start a new run. */
function archivedRefusal(moment: RunMoment): ApiError {
  const own = moment.archived === "run";
  const why = own ? "This run is archived" : "This run's agent is archived";
  const back = own ? `unarchive it (POST /runs/${moment.id}/unarchive)` : `unarchive the agent (POST /agents/${moment.agentId}/unarchive)`;
  return new ApiError("not_continuable", `${why}, so it takes no message: ${back} to go on, or start a new run of the agent.`, {
    details: { reason: "archived", archived: moment.archived },
    next_action: own
      ? { type: "request", method: "POST", path: `/runs/${moment.id}/unarchive`, caller_supplies: [] }
      : { type: "request", method: "POST", path: `/agents/${moment.agentId}/unarchive`, caller_supplies: [] },
  });
}

/** A run that has ended takes no further act: start a new run (runs.ts finished). */
function finished(moment: RunMoment): ApiError {
  const status = moment.cancelled ? "cancelled" : moment.terminalKind;
  const why = status === "completed" ? "This run is finished." : `This run ${status === "failed" ? "failed" : "was cancelled"}.`;
  return new ApiError("not_continuable", `${why} Start a new run of the agent.`, {
    next_action: { type: "request", method: "POST", path: `/agents/${moment.agentId}/runs`, caller_supplies: ["input", "Idempotency-Key"] },
  });
}

/** A cancelled run takes no message (nor a person's `!command`: attachCheck), whether or not its end is written yet. */
export function refuseCancelled(moment: RunMoment): void {
  if (moment.cancelled) throw finished(moment);
}

/** A new message id, as runs.ts minted one for a message with no caller id. */
const newMessageId = (): string => `m${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;

/** Archives the run, or unarchives it (store.runs.archive): the run's own archive time, idempotent. Replaces the old
 *  agents.setArchived("run", …) and the run sweep it triggered (the runner reads an archived run's rows, no sweep needed). */
export async function archiveRun(store: RunsStore, runId: string, archived: boolean): Promise<void> {
  await store.runs.archive(runId, archived);
}

/** What a stop or a cancel was sent with. `key`: its Idempotency-Key as its origin (hashed, never the key itself).
 *  `lastMessageId`: the newest message its sender knew the run to hold ("none": none since its start). */
export interface EndRequest {
  readonly key?: string;
  /** The run is a worker that its lead stops, or that stops with its lead (team-stop.ts). No request says so. */
  readonly byTeam?: true;
  /** The run's host stops it, and no person (`by_host`): its own wakes stay, for the host to say if they go on with it. */
  readonly byHost?: true;
  /** Its person pressed Stop at the run's paired computer, told then (ms: computer-attach.ts). No request says so. */
  readonly pressedAt?: number;
  readonly lastMessageId?: string;
  /** Its host pauses the run for this (host-pause.ts): its turn ends, and nobody stopped it. */
  readonly pause?: PausedFor;
  readonly atOnce?: "asked" | "off";
}

/** The body of the stop or the cancel that `request` asks for. */
const endBody = ({ key, byTeam, byHost, pressedAt, pause }: EndRequest) => ({ ...(key === undefined ? {} : { key }), ...(byTeam ? BY_TEAM : {}), ...(byHost ? { by_host: true } : {}), ...(pressedAt === undefined ? {} : atComputer(pressedAt)), ...(pause === undefined ? {} : { pause }) });

/** When a stop or a cancel under `key` was written, if a repeat of it is still one: an older one's key asks anew. */
export function sentUnder(commands: Awaited<ReturnType<RunsStore["commands"]>>, kind: "stop" | "cancel", key: string | undefined, now = Date.now()): { readonly sentAt: number } | undefined {
  const sent = key === undefined ? undefined : commands.find((command) => command.kind === kind && isObject(command.body) && command.body.key === key && now - command.createdAt <= IDEMPOTENCY_TTL_S * 1000);
  return sent && { sentAt: sent.createdAt };
}

/** Writes a stop or a cancel, once for its key and only for the turn its sender saw. `sentAt`: a command of this kind
 *  under the key is in the store already, written then by a try whose answer was lost; a second one would stop whatever turn
 *  runs by then. "final": the run is over, so nothing was written. A newer message is 412 for live turns and explicit immediate cancels, nothing
 *  written. The key is looked up before the run's state, so a retry after the run ended or opened again still finds its
 *  command. Written only while no command it was judged on has a newer one (CommandRaced), else read again. */
async function sendEnd(store: RunsStore, moment: RunMoment, kind: "stop" | "cancel", request: EndRequest, settings?: Record<string, unknown>, now = Date.now()): Promise<"written" | "final" | "ended" | "stale" | { readonly sentAt: number }> {
  const { key, lastMessageId } = request;
  const terminal = moment.terminal || (kind === "cancel" && moment.cancelled);
  const row = terminal ? await store.runs.get(moment.id) : undefined;
  for (let tries = 1; ; tries++) {
    const commands = key === undefined && lastMessageId === undefined ? [] : await store.commands(moment.id, 0);
    const newest = (of: string): number => commands.findLast((command) => command.kind === of)?.id ?? 0;
    const sent = sentUnder(commands, kind, key, now);
    if (sent) return sent;
    if (lastMessageId !== undefined) {
      // The same message the run read gives as `after_message_id`.
      const held = newestMessageId(commands) ?? NO_MESSAGE;
      if (held !== lastMessageId) {
        if (terminal && request.atOnce !== "asked") return "stale";
        throw newerMessage(kind, held);
      }
    }
    if (terminal) {
      if (row && FINAL_STATES.includes(row.state)) await store.runs.endKeepReasons(row, kind, request.atOnce === "asked");
      return "ended";
    }
    const after = [...(key !== undefined ? [{ kind, id: newest(kind) }] : []), ...(lastMessageId !== undefined ? ["steer", "deny"].map(kind => ({ kind, id: newest(kind) })) : [])];
    try {
      await sendCommand(store, moment.id, { kind, body: endBody(request) }, settings || after.length ? { after, ...(settings ? { settings } : {}) } : undefined);
      return "written";
    } catch (error) {
      if (error instanceof RunFinal) return "final";
      if (!(error instanceof CommandRaced) || tries >= PAUSE_TRIES) throw error;
    }
  }
}

/** Stops the run: one stop command row, which the run's runner reads and applies (it aborts the turn in flight, withdraws a
 *  tool call waiting for approval, and ends the run stopped). A stop always lands — one command, no second path. An imported
 *  run, or one that reads ended (`moment.terminal`: one looking back after its job's end among them, whose end its
 *  look-back never undoes), has none to stop: `stopped` false, nothing written (and store.command refuses a final run,
 *  RunFinal). `request`: its key and the message it was sent after (sendEnd). `replayed`: when an earlier try under the
 *  key wrote it. `atRest`: the run had ended, so no command of it says that it was stopped. */
export async function stop(store: RunsStore, moment: RunMoment, request: EndRequest = {}): Promise<{ stopped: boolean; stale?: true; atRest?: true; replayed?: { readonly sentAt: number } }> {
  if (moment.importedSource !== undefined) return { stopped: false };
  await refuseSdkStop(store, moment.id);
  for (let tries = 1; ; tries++) {
    // The newest message before the stop's condition is checked (sendEnd): a later one makes the write below write nothing.
    const after = (await store.commands(moment.id, 0)).findLast((command) => command.kind === "steer")?.id ?? 0;
    const sent = await sendEnd(store, moment, "stop", request);
    if (sent === "stale") return { stopped: false, stale: true };
    // A run that waits on its spent key, whose turn broke off or that its host paused is final, so no command reaches it: the store keeps the
    // stop on it (stopKeyWait), which judges that itself, since the end may have come after `moment` was read.
    if (sent === "final") {
      // A pause only ends a turn. Asked again of the run it paused, it answers as the first time.
      if (request.pause !== undefined) {
        const row = await store.runs.get(moment.id);
        return { stopped: row !== undefined && pausedRun(row, await store.commands(moment.id, 0)) === request.pause, atRest: true };
      }
      const kept = await store.runs.stopKeyWait(moment.id, endBody(request), after);
      // A message opened it between the two writes: this stop comes after that message, and ends its turn.
      if (kept === undefined && tries < PAUSE_TRIES) continue;
      return { stopped: kept === true, atRest: true };
    }
    return typeof sent === "object" ? { stopped: true, replayed: sent } : { stopped: sent === "written" };
  }
}

/** Cancels the run: one cancel command row, which the run's runner reads and applies (it ends the run cancelled, aborting
 *  the turn in flight and cancelling a tool call waiting for approval). Returns whether a cancel was requested — the old
 *  cancel's checks and their result, verbatim: an imported run, or one already ended or ending, has none to cancel (false,
 *  nothing written). A run's first end is its last, so a cancel that races the end is the runner's to drop. `request`: its
 *  key and the message it was sent after (sendEnd). */
export async function cancel(store: RunsStore & Pick<Store, "settings">, moment: RunMoment, request: EndRequest = {}): Promise<{ requested: boolean; stale?: true; replayed?: { readonly sentAt: number } }> {
  if (moment.importedSource !== undefined) return { requested: false };
  await refuseSdkStop(store, moment.id);
  const was = request.atOnce && await store.runs.get(moment.id);
  const marker = was && !FINAL_STATES.includes(was.state) ? askAtOnce(was, request.atOnce === "asked") : undefined;
  const sent = await sendEnd(store, moment, "cancel", request, marker);
  if (sent === "stale") return { requested: false, stale: true };
  if (typeof sent === "object") return { requested: true, replayed: sent };
  // A person's stop that still stands reads idle, not ended, yet its row is final: no command can be written for it, so
  // the cancel ends it in the store itself (cancelStopped). Any other final run was already ended: false.
  const requested = sent === "final" ? await store.runs.cancelStopped(moment.id, request.lastMessageId).catch(async error => {
    if (!(error instanceof CapFenced)) throw error;
    throw newerMessage("cancel", newestMessageId(await store.commands(moment.id, 0)) ?? NO_MESSAGE);
  }) : sent !== "ended";
  const run = was && await store.runs.get(moment.id);
  if (sent === "final" && request.atOnce === "asked" && run && run.startedAt === was?.startedAt) {
    await store.runs.endKeepReasons(run, "cancel", true);
  }
  if (was && run && run.startedAt === was.startedAt) {
    const stands = FINAL_STATES.includes(run.state) && (FINAL_STATES.includes(was.state) ? run.epoch === was.epoch : !moment.terminal && run.epoch === was.epoch + 1);
    if (stands || (sent === "written" && run.epoch === was.epoch)) await endUnsavedNow(store.settings, run);
  }
  return { requested };
}

/** Older rows can lack launch metadata. Only that typed absence leaves their controls unchanged; a failed read
 * must still fail the command, since it could be hiding native or SDK execution constraints. */
async function controlLaunchBody(store: RunsStore, runId: string): Promise<unknown> {
  try {
    return (await store.runs.launch(runId)).body;
  } catch (error) {
    if (error instanceof StoreLaunchMissing) return undefined;
    throw error;
  }
}

/** Only the application can abort its SDK and tools. An HTTP acknowledgement must not pretend that it did. */
async function refuseSdkStop(store: RunsStore, runId: string): Promise<void> {
  const launch = await controlLaunchBody(store, runId);
  if (isObject(launch) && launch.cli_learning) throw new ApiError("not_continuable", "This run belongs to your existing CLI session. Stop it in that session; AgentRun does not control its execution.");
  if (isObject(launch) && launch.sdk) throw new ApiError("not_continuable", "This agent runs in your backend SDK. Cancel it using the original application's cancellation signal; its wrapper will report that outcome here.");
}

/** What `last_message_id` names for a run that has taken no message since its start. */
export const NO_MESSAGE = "none";
const newerMessage = (kind: string, held: string) => new ApiError("precondition_failed", `The run holds a newer message than the one this ${kind} names, so nothing was sent to it. Read the run and send the ${kind} again if it still should end.`, { details: { reason: "newer_message", last_message_id: held } });

/** How many times a keyed pause or resume is read and written when another command of its kind keeps landing between its
 *  read and its write (CommandRaced): each try reads the run's commands again. */
const PAUSE_TRIES = 3;

/** Pauses a workflow run, or resumes it (pauseRun/resumeRun): a pause or resume command the run's runner reads and applies.
 *  Verbatim from runs.ts pause: an agentic run has no pause here (501, a turn is stopped instead), an ended or cancelling one
 *  takes none (409). Returns the run id and whether it is paused; the route adds the run's status from its view. The runner
 *  acks the command in an agentrun.pause or agentrun.resume entry's commit (runner/commands.ts COMMAND_KINDS).
 *  `key`: the request's Idempotency-Key as its origin (server.ts originOf: hashed, never the key itself), kept on the
 *  command in the same write. A command of its kind under that key already in the store is the request's, written by an
 *  earlier try whose answer was lost (a restart before its key was kept, or another server on the store): nothing is
 *  written, and `replayed` says so. Written only while the newest command of its kind is still the one read (CommandRaced),
 *  so two tries at once write it once. A command older than the key's window (IDEMPOTENCY_TTL_S, at `now`) is no match.
 *  The key is looked up before the run's state, so a retry after the run ended still replays the command it found. A run
 *  that ends between its moment's read and the command's write is refused as ended (409, endedSince), never a 500.
 */
async function pauseOrResume(store: RunsStore, moment: RunMoment, paused: boolean, key?: string, now = Date.now()): Promise<{ run_id: string; paused: boolean; replayed?: true }> {
  if (moment.kind !== "workflow") throw unsupported("runs.pause", "Only a workflow run pauses here: an agentic run's turn is stopped with POST /runs/{id}/stop.");
  const kind = paused ? "pause" : "resume";
  if (key === undefined) {
    if (moment.terminal || moment.cancelled) throw finished(moment);
    try { await sendCommand(store, moment.id, { kind, body: {} }); }
    catch (error) { throw error instanceof RunFinal ? await endedSince(store, moment) : error; }
    return { run_id: moment.id, paused };
  }
  for (let tries = 1; ; tries++) {
    const commands = (await store.commands(moment.id, 0)).filter((command) => command.kind === kind);
    // Only within the key's window (IDEMPOTENCY_TTL_S), as idempotent() keeps a key's answer: past it, the same key is a
    // new request, so a long run's reused key writes its command again. Read before the run's state: a retry of a request
    // that was taken before the run ended is that request, replayed, never refused as a new one.
    if (commands.some((command) => isObject(command.body) && command.body.key === key && now - command.createdAt <= IDEMPOTENCY_TTL_S * 1000)) return { run_id: moment.id, paused, replayed: true };
    if (moment.terminal || moment.cancelled) throw finished(moment);
    try {
      await sendCommand(store, moment.id, { kind, body: { key } }, { after: { kind, id: commands.at(-1)?.id ?? 0 } });
      return { run_id: moment.id, paused };
    } catch (error) {
      if (error instanceof RunFinal) throw await endedSince(store, moment);
      if (!(error instanceof CommandRaced) || tries >= PAUSE_TRIES) throw error;
    }
  }
}

/** The refusal of a pause or resume whose run ended after its moment was read: the store refuses the command (RunFinal), and
 *  the run is told as ended (409, `finished`), in the words of the end its row holds now. A stopped row reads cancelled, as
 *  the run's view reads it (store-view STATUS_OF). */
async function endedSince(store: RunsStore, moment: RunMoment): Promise<ApiError> {
  const row = await store.runs.get(moment.id);
  const cancelled = row?.state === "stopped";
  return finished({ ...moment, terminal: true, cancelled, terminalKind: cancelled ? "cancelled" : row?.state === "failed" ? "failed" : "completed" });
}

/** Pauses a workflow run (pauseRun), under the request's key's origin when it sent one. */
export const pause = (store: RunsStore, moment: RunMoment, key?: string, now?: number): Promise<{ run_id: string; paused: boolean; replayed?: true }> => pauseOrResume(store, moment, true, key, now);

/** Resumes a paused workflow run (resumeRun), under the request's key's origin when it sent one. */
export const resume = (store: RunsStore, moment: RunMoment, key?: string, now?: number): Promise<{ run_id: string; paused: boolean; replayed?: true }> => pauseOrResume(store, moment, false, key, now);

/** The mode a message takes, as the old contract's table named it: a steer into the turn in flight, an answer to a question
 *  the run asked, or a follow-up turn of its own. The runner delivers a steer command as the right one from the run's state;
 *  this is the label the v2 answer reports. */
export type MessageMode = "steer" | "answer" | "follow_up";
/** The mode a message to the run at `moment` takes (message's label). */
/** The message modes a caller may expect (POST /runs/{run_id}/messages `expect_mode`). */
export const MESSAGE_MODES: ReadonlySet<string> = new Set(["steer", "answer", "follow_up"]);

/** A message sent as a mode the run would not take it as now: 412, nothing written. */
export const modeNotExpected = (mode: MessageMode): ApiError =>
  new ApiError("precondition_failed", `Not sent: the run would take this message as a ${mode.replace("_", "-")} now. Read the run again.`, { details: { reason: "mode_not_expected", mode } });

/** Whether a message sent as `expected` (expect_mode) may be written to the run as `moment` reads: a `steer` while the run
 *  is working, whatever its harness does with it (the turn in flight takes it, or one that takes no message mid-turn runs
 *  it right after, in the same run: never a reopen), or while it is held live between turns (heldIdle: its next turn in
 *  the same run, under its cap, taken on whichever claim of it comes next if this one is released first); `answer` and `follow_up` when the run would take it as that. */
export const takesAs = (moment: Pick<RunMoment, "working" | "steers" | "awaitingAnswer" | "heldIdle" | "turnPaused">, expected: MessageMode): boolean =>
  expected === "steer" ? moment.working === true || moment.heldIdle === true : modeOf(moment) === expected;

export const modeOf = (moment: Pick<RunMoment, "working" | "steers" | "awaitingAnswer" | "turnPaused">): MessageMode => (moment.working ? (moment.steers ? "steer" : "follow_up") : moment.awaitingAnswer && !moment.turnPaused ? "answer" : "follow_up");

/** A refusal of a message's or a raise's `max_turn_cost_usd`: 422, nothing written. */
const turnCostRefused = (message: string): ApiError => invalid([{ field: TURN_FIGURE_FIELD, reason: "not_allowed", message }]);

/** A sent `max_turn_cost_usd`, or undefined when none is: a number above 0, as a run's cap is. */
export function turnCostOf(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  throw invalid([{ field: TURN_FIGURE_FIELD, reason: "wrong_type", message: `${TURN_FIGURE_FIELD} is a number above 0 when sent` }]);
}

/** Whether the run's turn is held to a figure now: the newest row that says one gives a number. */
const heldToFigure = async (store: RunsStore, runId: string): Promise<boolean> => typeof turnFigureDue(await store.commands(runId, 0), [])?.usd === "number";

/** Refuses a message's figure for a turn that this run can't hold. */
function refuseTurnCost(moment: RunMoment, launch: unknown): void {
  if (moment.working) throw turnCostRefused(`This run's turn is at work, and ${TURN_FIGURE_FIELD} goes with a message that opens a turn: send the message without it, or again once the turn is over.`);
  if (moment.kind === "workflow") throw turnCostRefused(`A workflow run takes no ${TURN_FIGURE_FIELD}.`);
  if (isObject(launch) && ((launch.features as { turn_budget_v1?: boolean } | undefined)?.turn_budget_v1 || launch.media_program)) throw turnCostRefused(`This run's spend is held by a budget of its own, so it takes no ${TURN_FIGURE_FIELD}.`);
  if (moment.maxCostUsd === undefined) throw turnCostRefused(`This run has no cap for a turn's figure to be held beside: a run takes ${TURN_FIGURE_FIELD} when it was started with max_cost_usd.`);
}

/** One message to an agentic run: a command row the run's runner reads and delivers. A person's message that declines a tool
 *  call waiting for approval is a deny with the person's words as the reason (as runs.ts declineBy did); every other message
 *  is a steer, which the runner places into the turn in flight, answers a question with, or runs as a follow-up turn, by the
 *  run's state. `answers: false` is a trigger's message, which never answers a person: refused while the run waits on one,
 *  and never a deny of an approval. `answers: "question"` is a conversation's message (a trigger's, triggers.ts converse):
 *  it steers and answers the run's question as a person's message does, and is refused while the run waits on anything
 *  else (an approval, its cap), never a deny of an approval. The mode is the label the v2 answer reports, from the run's moment. `queue`: the steer's
 *  write when it is not this run's own (a trigger's: its firing marked with it, within its bound, store.triggers.message),
 *  which may skip it, in words. A runner applies every message, so while every runner here refused to claim, any message
 *  (a person's or a trigger's) is refused in their words first, as a start is (prepareLaunch, runner/presence.ts).
 *  `said`: the person's own words, when `content` is a host's text around them (POST /runs/{id}/messages `said`): kept on
 *  the row beside its text, for the run's learning alone (runner/learning-end.ts messagesOf); the run takes `content`.
 *  Refused, nothing written, while a runner that does not know it is there (runner/presence.ts
 *  refuseSaidWhileEarlierRunner): it would keep the whole `content`.
 *  `learn: false` (POST /runs/{id}/messages `learn`): kept on the row in its place, so the run's learning keeps nothing of
 *  the message; the run takes `content` all the same. Refused, nothing written, while a runner of an earlier build is
 *  there (runner/presence.ts refuseLearnWhileEarlierRunner): it would keep the message's content. `firing`: a
 *  conversation's follow-up to a run that ended (trigger-targets.ts conversationMessage): the firing is marked sent in the
 *  write that opens the run again (store.runs.reopen `firing`), so a firing driven again never opens it twice; with
 *  `queue` beside it, a steer to the run running (one opened again meanwhile) goes through `queue` too, so every write of
 *  it reads its conversation again (MessageFiring). */
export async function message(
  store: RunsStore & Pick<Store, "agents" | "runners" | "settings">,
  moment: RunMoment,
  content: string,
  { by, unshared, requestId, answers = true, midTurn, own, turnCost, turnMark, questionAnswers, origin, said, learn, personDay, files, queue, launchSealed, beforeSubmit, firing, steerOnly, receipt, anyMode, completed, lower, questionMark, settings, beside, endsHere, newKey, afterMessageId, relaunch, revision, env }: { /** `max_turn_cost_usd`: what the turn this message opens may cost beside the run's cap, kept on its row. */ turnCost?: number; /** With `turnCost` on a run not ended: the run's list mark as `moment` was read under it; the write is refused once it moved (CommandRaced). */ turnMark?: number; /** The run's own message (a wake, a worker's news): without `turnCost` it leaves the turn's figure as it is. */ own?: true; /** The person who sent it, as run-caller.ts names a caller. None: a trigger's, or not known. */ by?: string; /** The answer as it is told where the place it gives can't be shared (CommandWrite.unshared). */ unshared?: { readonly content: string; readonly answers: readonly import("./questions.js").Answer[] }; /** With `answers: false`: read at the run's next step, not at its turn's end (a team's message; adapter-loop.ts steer). */ midTurn?: true; /** The day it is for the person who wrote it, and whether their words before it had another (person-zone.ts dayWithMessage). */ personDay?: { readonly day: string; readonly changed: boolean }; /** The message hands a new model key (and the runner beside this server, if any). */ newKey?: NewKey; /** The run moves with this message from the model login it is on (model-access-move.ts): its launch as the message leaves it. */ relaunch?: AccessMove["relaunch"]; /** With `relaunch`: the run moves to another version of its agent (run-revision-move.ts), and only once it completed. */ revision?: RevisionChange; /** What the message names as `after_message_id`, checked in its write. */ afterMessageId?: string | null; /** A lower cap (lowerCapOf), written with the steer as the run opens again from the stop it was read at. */ lower?: LowerCap; beside?: BesideRunner; questionMark?: number; /** With questionMark: CommandWrite.settings. */ settings?: CommandWrite["settings"]; completed?: { epoch: number; endedAt: number; expectedTurnId?: string }; receipt?: (mode: MessageMode, messageId: string) => CommandReceipt; /** The sender named no mode, so the message is sent as whatever the run takes. */ anyMode?: boolean; requestId?: string; answers?: boolean | "question"; questionAnswers?: import("./questions.js").Answer[]; origin?: unknown; said?: string; learn?: false; /** Its uploads, checked ready (`file_ids`): their ids go on its row, and the runner puts them in the run's inputs/ before it delivers it (runner/message-files.ts). `keep` keeps them from retention, asked once nothing but the write itself can refuse the message. */ files?: MessageUploads; queue?: (command: SteerCommand) => Promise<{ skipped: string } | void>; launchSealed?: LaunchSealed; beforeSubmit?: (runId: string, content: string) => Promise<void> | void; firing?: MessageFiring; steerOnly?: boolean; /** With `steerOnly`: the caller is the runner that holds the run, whose own end refuses the message, so no other runner's build is asked. One of a build before EXPECT_MODE_FLOOR that takes the run over before the message is read treats it as any message. */ endsHere?: boolean; /** The server's: whose harness table says what a run weighs (refuseNeverFits). */ env?: NodeJS.ProcessEnv } = {},
): Promise<{ mode: MessageMode; messageId: string; skipped?: string; acknowledgement?: CommandReceipt["answer"] }> {
  await refuseWhileNoRunner(store.runners);
  // Before anything is written: a runner of an earlier build would keep what learn: false keeps nothing of.
  if (learn === false) await refuseLearnWhileEarlierRunner(store.runners);
  if ((steerOnly && !endsHere) || questionMark !== undefined) await refuseExpectModeWhileEarlierRunner(store.runners, steerOnly ? undefined : beside);
  // And a runner that does not know said would keep the whole content in its place.
  if (said !== undefined) await refuseSaidWhileEarlierRunner(store.runners);
  if (lower) await refuseLowerCapWhileEarlierRunner(store.runners, beside);
  if (files) await refuseMessageFilesWhileEarlierRunner(store.runners, beside);
  if (turnCost !== undefined) await refuseTurnCostWhileEarlierRunner(store.runners, beside);
  const fileIds = files ? { file_ids: [...files.ids] } : {};
  // And a runner of an earlier build that does not run the run's harness would claim its turn and fail the run for good.
  if (moment.harness !== undefined) await refuseHarnessWhileEarlierRunner(store.runners, moment.harness);
  // And one that can't read the run's launch would claim its turn, and fail it or give it another computer.
  await refuseTurnWhileEarlierRunner(store.runners, moment);
  if (moment.harness !== undefined) await refuseHarnessSharingUser(store.runners, store.settings, moment.harness);
  if (moment.importedSource !== undefined) throw importedRefusal(moment);
  const launchBody = await controlLaunchBody(store, moment.id);
  if (isObject(launchBody) && launchBody.cli_learning) throw new ApiError("not_continuable", "Continue in the original CLI session.");
  if (isObject(launchBody) && launchBody.sdk) throw new ApiError("not_continuable", "Backend SDK runs are single-task sessions. Start a new SDK call for another task.");
  if (nativeOf(launchBody)) throw new ApiError("input_invalid", "Native jobs do not support in-session steering or follow-up messages. Start a new native run.");
  if (isObject(launchBody) && launchBody.pane !== undefined) throw new ApiError("not_continuable", paneMessageRefusal(launchBody.pane));
  // A held run its model kept from running at its create never runs its agent: a message would be its first turn (taken at
  // a start, or opening it again once it ended), so it is refused as its start is (computer-held.ts).
  const heldModel = readLaunchBody(launchBody)?.hold?.refused;
  if (heldModel) throw heldRefused(heldModel);
  await refuseArchived(store, moment);
  refuseCancelled(moment);
  if (turnCost !== undefined) refuseTurnCost(moment, launchBody);
  // A pause at a turn's figure is opened by a person's message, or by any that brings a figure of its own.
  const opensTurnPause = moment.turnPaused === true && (answers === true || turnCost !== undefined);
  // What the row says the turn may cost: the message's figure; null where the run is held to one and this message, from
  // outside, opens a turn without one. Absent: the figure stays as it is.
  const plain = turnCost === undefined && !own;
  const figure = turnCost ?? (plain && !moment.working && (await heldToFigure(store, moment.id)) ? null : undefined);
  const expectSteer = steerOnly && !anyMode && !moment.awaitingAnswer;
  if (expectSteer && figure === null) throw modeNotExpected("follow_up");
  const costs = figure === undefined ? {} : { [TURN_FIGURE_FIELD]: figure };
  // A successful reopen opens its own turn atomically. On every other path the store checks the pause
  // at the write, even for a message that saw the run at work and brought no clear.
  const clear = !plain ? {} : {
    plainMessage: true as const,
    ...(figure === null ? { clearTurnAfter: moment.lastCommandId } : {}),
  };
  // Asked before anything is written here, and again before a reopen: the run may have ended or begun to wait since `moment`
  // was read.
  const refuseReopen = async (): Promise<void> => {
    if (newKey) await refuseNewKeyOnReopen(store, moment.id, launchBody, newKey.beside);
  };
  await refuseReopen();
  // A message that may not answer a person (a trigger's) is refused while the run waits on one, before anything else, as the
  // old door refused it (WAITING): it never declines a parked approval, nor answers a question or a cap's pause.
  if (answers === false && (moment.pausedFor || (moment.waitsOnPerson && !opensTurnPause))) throw waitingRefusal();
  // A conversation's message answers a question alone: refused while the run waits on an approval or its cap.
  if (answers === "question" && moment.waitsOnPerson && !opensTurnPause && !(moment.awaitingAnswer && moment.waitingApprovalId === undefined && !moment.paused)) throw waitingRefusal();
  // A person's message while a tool call waits for approval declines it, with the message as the reason: a deny the run's
  // gate acts on as any deny, resuming the session with the refusal and the person's words in one turn. A trigger's never
  // does (answers false, refused above). Marked as the person's message (`by`), so its approval reads "Declined by your
  // message", as main's declineBy kept it. A person's answer to that call written first (not taken yet) stands, and the store refuses this deny (one answer per
  // approval): the message is then a message like any other, below.
  if (answers === true && moment.kind === "agentic" && moment.waitingApprovalId !== undefined && !relaunch) {
    // A working run can already have an outstanding approval. A guarded steer cannot decline it.
    if (receipt && !anyMode) throw modeNotExpected("answer");
    const messageId = newMessageId();
    await files?.keep();
    // Its id kept on its row as a steer's is: a cancel that wins the run refuses the deny, and the run read lists it.
    const declined = await sendCommand(store, moment.id, { kind: "deny", body: { approval: moment.waitingApprovalId, note: content, by: "message", message_id: messageId, ...(newKey ? KEY_BROUGHT : {}), ...costs, ...fileIds, ...(personDay !== undefined ? { person_day: personDay.day, ...(personDay.changed ? { person_day_changed: true } : {}) } : {}), ...(said !== undefined ? { said } : {}), ...(learn === false ? { learn } : {}) } }, receipt ? { ...clear, by, receipt: receipt("answer", messageId), wakesParked: true, ...(launchSealed ? { launchSealed } : {}), ...(afterMessageId === undefined ? {} : { afterMessageId }) } : { ...clear, by, ...(launchSealed ? { launchSealed } : {}), ...(afterMessageId === undefined ? {} : { afterMessageId }) }).then(
      () => true,
      (error: unknown) => {
        if (error instanceof AnswerTaken) return false;
        throw error;
      },
    );
    if (declined) return { mode: "answer", messageId };
  }
  // A person's message puts no check of the run's end in front of its steer: the store's reopen alone says whether an ended
  // run opens again with it (steerOrReopen). A trigger's message to an ended run is refused here, as before.
  if (queue && moment.terminal && !firing) throw finished(moment);
  // Paused at its cap: a message would be refused for the same room, so the cap is raised first.
  if (moment.pausedWords !== undefined && !opensTurnPause) {
    throw new ApiError("budget_reached", `The run is paused at its ${money(moment.maxCostUsd ?? 0)} cap: raise the cap first. ${moment.pausedWords}`, { details: { cap_usd: moment.maxCostUsd ?? null } });
  }
  const mode = modeOf(moment);
  // A message that may not answer (a trigger's): one that would is refused here, past every wait, before it is sent.
  if (mode === "answer" && answers === false) throw waitingRefusal();
  // Words, from whichever door, to a question that words don't answer: the agent is told so after them. Kept on the row beside
  // its text (`added`), so a person's row and the run's learning are their words alone.
  const added = mode === "answer" && questionAnswers === undefined ? plainOtherwise(moment.questions) : "";
  const messageId = requestId ?? newMessageId();
  // A message sent as a steer or an answer alone (steerOnly) never opens the run again, nor does its row when the run ends
  // with it untaken: the end refuses it (`reopens: false`, refuseLeftovers) where it would open a completed run again.
  // But one to a run its host paused at its question is its next turn, however far the pause's end is.
  // Its id kept on its row (`message_id`), the one its 202 answers: a steer the run refuses after that 202 (its end, a cancel
  // that wins it) is read back by it (store-view.ts refusedMessagesOf), so its host can say it was never taken.
  const body: Record<string, unknown> = { text: content + added, message_id: messageId, ...(newKey ? KEY_BROUGHT : {}), ...costs, ...fileIds, ...(personDay !== undefined ? { person_day: personDay.day, ...(personDay.changed ? { person_day_changed: true } : {}) } : {}), ...(questionAnswers ? { answers: questionAnswers } : {}), ...(added ? { added } : {}), ...(said !== undefined ? { said } : {}), ...(learn === false ? { learn } : {}), ...(answers === false ? { answers: false, ...(midTurn ? { mid_turn: true } : {}) } : {}), ...(origin !== undefined ? { origin } : {}), ...((steerOnly || questionMark !== undefined) && moment.pausedFor === undefined ? { reopens: false } : {}) };
  // A test's seam (ServeOptions.beforeSubmit): every check above read `moment`; the write below is the run's door.
  await beforeSubmit?.(moment.id, content);
  // Refused before its files are kept: a refused message leaves them to retention. Each write below asks again.
  if (files && !steerOnly) await refuseNeverFits(store, moment, env);
  await files?.keep();
  const named = afterMessageId === undefined ? {} : { afterMessageId };
  if (lower) {
    const { capUsd, endedAt } = lower;
    await refuseNeverFits(store, moment, env);
    // Never the steer path: the cap is written with the reopen of the stop it was checked against, or not at all.
    await store.runs.reopen(moment.id, { kind: "steer", body: { ...body, max_cost_usd: capUsd, cap_fence: true } }, { endedAt, launchSealed, receipt: receipt?.("follow_up", messageId), ...named }).catch((error: unknown) => {
      if (error instanceof RunFinal) throw new ApiError("not_continuable", "The run moved on while this message was written, so nothing was: read the run again.");
      throw error;
    });
    return { mode: "follow_up", messageId };
  }
  const moves = relaunch && { relaunch: ((launch, end) => relaunch(launch, { messageId, afterTurn: `${end.epoch}.${end.endedAt}`, at: end.now })) satisfies Relaunch, ...(revision ? { revision } : {}) };
  // A move is the first write of a turn that has not begun, so it only ever opens the run again: never a steer into a turn
  // that runs on the login, nor an answer to one that waits.
  if (moves && !completed) {
    await refuseNeverFits(store, moment, env);
    await refuseReopen();
    try {
      await askedAnew(() => store.runs.reopen(moment.id, { kind: "steer", body }, { ...moves, ...named, ...(firing ? { firing } : {}), ...(launchSealed ? { launchSealed } : {}), ...(receipt ? { receipt: receipt("follow_up", messageId) } : {}) }));
      return { mode: "follow_up", messageId };
    } catch (error) {
      if (error instanceof TurnConflict) throw staleTurn();
      if (error instanceof RevisionMovedOn) throw revisionMovedOn();
      if (error instanceof RunKeyNeeded) throw keyNeeded(error);
      // A firing's own door reads the run again (trigger-targets.ts openingMessage).
      if (firing || !(error instanceof RunFinal)) throw error;
      if (revision) throw modeNotExpected(modeOf(moment));
      const current = readLaunchBody((await store.runs.launch(moment.id)).body);
      if (current?.modelAccessMoved && !current.modelAccessMoves) throw alreadyMoved();
      const state = (await store.runs.get(moment.id))?.state;
      if (state === undefined || !(FINAL_STATES as readonly string[]).includes(state)) throw new ApiError("precondition_failed", "Not sent: the run's turn has not ended, and model_access moves a run between turns alone. Send it once the run waits for a message or is done.", { details: { reason: "mode_not_expected", mode: modeOf(moment) } });
      throw finished({ ...moment, terminal: true, terminalKind: state === "failed" ? "failed" : state === "stopped" ? "cancelled" : "completed" });
    }
  }
  if (completed) {
    // A working harness can also report follow_up. Never send this as a steer.
    if (!receipt || mode !== "follow_up") throw modeNotExpected(mode);
    await refuseNeverFits(store, moment, env);
    try {
      const { epoch, endedAt, expectedTurnId } = completed;
      const saved = receipt(mode, messageId);
      const result = await store.runs.reopen(moment.id, { kind: "steer", body }, {
        epoch, endedAt, receipt: saved, launchSealed, ...named, ...moves,
        turn: expectedTurnId === undefined ? undefined : {
          expectedTurnId,
          acknowledge: (cut) => ({
            ...saved.answer,
            body: { ...(saved.answer.body as Json), ...turnBudget(cut, moment.maxCostUsd, moment.limits) },
          }),
        },
      });
      return { mode, messageId, ...(result.acknowledgement ? { acknowledgement: result.acknowledgement } : {}) };
    } catch (error) {
      if (error instanceof UsageCutUnavailable) {
        if (completed.expectedTurnId && await (await import("./runner/runner-ledger.js"))
            .lostFalReceipt(store, moment.id, completed.expectedTurnId).catch(() => false)) {
          throw new ApiError("not_continuable",
            "This run ended before the cost of a fal job could be confirmed. Start a new run to continue.", {
              details: { reason: "fal_receipt_lost" },
              next_action: { type: "request", method: "POST", path: `/agents/${moment.agentId}/runs`, caller_supplies: ["input", "Idempotency-Key"] },
            });
        }
        if (error.reason === "fal_cost_unknown") {
          throw new ApiError("not_continuable",
            "This run cannot continue while its fal cost is unknown. Start a new run or wait for the cost to be confirmed.",
            { details: { reason: error.reason } });
        }
        throw usageUnavailable();
      }
      if (error instanceof RevisionMovedOn) throw revisionMovedOn();
      if (error instanceof TurnConflict || (completed.expectedTurnId && error instanceof RunFinal)) throw staleTurn();
      if (error instanceof RunFinal) throw modeNotExpected(mode);
      throw error;
    }
  }
  const command: SteerCommand = { kind: "steer", body, ...clear, ...(expectSteer ? { expectSteer: true } : {}) };
  if (queue && !firing) {
    const queued = await queue(command);
    return { mode, messageId, ...(queued ? { skipped: queued.skipped } : {}) };
  }
  // Answered as what happened: a steer whose run had ended since `moment` was read opened it again, a follow-up.
  const { skipped, reopened } = await steerOrReopen(store, moment, command, launchSealed, firing, queue, steerOnly, receipt && ((as) => receipt(as ?? mode, messageId)), questionMark, anyMode, afterMessageId, env, refuseReopen, turnMark, settings, by, unshared && { ...body, text: unshared.content, answers: unshared.answers });
  return { mode: reopened && moment.pausedFor === undefined ? "follow_up" : mode, messageId, ...(skipped !== undefined ? { skipped } : {}) };
}

/** A turn of the run ended since its move was asked, so nothing was written. `again` asks up to that end: it throws the
 *  move's refusal, or lets it be written. */
export class TurnSince extends Error {
  constructor(readonly again: () => Promise<void>) { super("a turn ended since the move was asked"); }
}

/** Writes a move with `write`, asked again by itself where a turn ended meanwhile: whoever sent it sees nothing of that. */
async function askedAnew(write: () => Promise<unknown>): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await write();
      return;
    } catch (error) {
      if (!(error instanceof TurnSince)) throw error;
      if (attempt === 3) throw new ApiError("unavailable", "The run moved on while this message was written, so nothing was: send it again.", { retry_after_ms: 1000 });
      await error.again();
    }
  }
}

const revisionMovedOn = (): ApiError => new ApiError("unavailable", "Not sent: the run moved to another version of its agent while this message was written. Send it again.", { retry_after_ms: 1000 });

/** A message's uploads, checked ready, and what keeps them for its run from retention. */
export type MessageUploads = { readonly ids: readonly string[]; readonly keep: () => Promise<void> };

const keyNeeded = ({ message }: RunKeyNeeded): ApiError => new ApiError("model_key_required", message, { fields: [{ field: "model_key", reason: "missing", message }] });

/** A message that hands a new model key: `beside`, the runner beside this server, when there is one. */
export type NewKey = { readonly beside?: BesideRunner };

/** A new key opens a run that was started to wait on a spent one again, one that completed or one that stands stopped
 *  (its wait among them), so the message asks what such a start asks (runner/presence.ts
 *  refuseRunKeyWaitWhileEarlierRunner). Refused, nothing is written: the key is not kept and the run stays as it is. */
async function refuseNewKeyOnReopen(store: RunsStore & Pick<Store, "runners">, runId: string, launchBody: unknown, beside: BesideRunner | undefined): Promise<void> {
  if (readLaunchBody(launchBody)?.onModelKeySpent !== "wait") return;
  const state = (await store.runs.get(runId))?.state;
  if (state !== "stopped" && state !== "ended") return;
  await refuseRunKeyWaitWhileEarlierRunner(store.runners, beside);
}

/** A lower cap and the stopped end it was checked against. */
export type LowerCap = { readonly capUsd: number; readonly endedAt: number };

/** Checks a message's `max_cost_usd` against the run as it stands, `row` read before `view`: only a run a stop or a spent
 *  key left waiting, only below its cap, and only over a spend that is final (no bound, nothing unpriced or still held),
 *  so no later booking leaves more room than the new cap was chosen for. A read says stopped before the stop's end is
 *  written; until it is there is no end to fence on, so that is a retryable 503, nothing written. */
export async function lowerCapOf(store: Pick<Store, "runs" | "toolAdmissions">, row: { readonly id: string; readonly state: string; readonly endedAt: number | null }, view: Record<string, any>, capUsd: number): Promise<LowerCap> {
  const refuse = (message: string) => invalid([{ field: "max_cost_usd", reason: "not_allowed", message }]);
  const launch = (await store.runs.launch(row.id)).body as { limits?: unknown; media_program?: unknown; features?: { turn_budget_v1?: boolean } } | null;
  if (launch?.limits !== undefined) throw refuse("This run was started with budgets (limits): a message cannot lower them.");
  if (launch?.features?.turn_budget_v1 || launch?.media_program) throw refuse("This run's cap cannot be lowered with a message.");
  const waits = view.status === "input_required" && view.state === "idle" && (view.pending?.kind === "stopped" || view.pending?.kind === "model_key_spent");
  if (!waits) throw new ApiError("not_continuable", "A cap is lowered only with a message to a run that is stopped or waiting on a spent key.");
  if (row.state !== "stopped" || row.endedAt === null) throw new ApiError("unavailable", "The run's stop is still being written. Send the message again with its Idempotency-Key.");
  const { cap_usd: cap, usd, upper_bound, unknown, unpriced, repair } = view.cost ?? {};
  if (typeof cap !== "number") throw refuse("This run has no cap to lower.");
  if (typeof usd !== "number" || upper_bound || unknown || unpriced || repair || await store.toolAdmissions.hasUnsettledTools(row.id)) {
    throw refuse("What this run has spent is not final yet (an unknown cost, or a call still held), so its cap cannot be lowered.");
  }
  if (!(capUsd < cap - CAP_TOLERANCE)) throw invalid([{ field: "max_cost_usd", reason: "invalid", message: `A message only lowers the cap: name less than the run's ${money(cap)}, or raise it with PATCH.` }]);
  if (capUsd < usd - CAP_TOLERANCE) throw invalid([{ field: "max_cost_usd", reason: "invalid", message: `The run has already spent ${money(usd)}: a cap cannot be below it.` }]);
  return { capUsd, endedAt: row.endedAt };
}

/** Refuses the message that would open an ended run again where no run of its harness ever fits this host's memory, as its
 *  start is refused (runnable.ts), nothing written: its claim would only fail it (harness-loops.ts NeverFits). A run that
 *  is open, or that no message opens again, is not refused here. */
async function refuseNeverFits(store: RunsStore, moment: RunMoment, env?: NodeJS.ProcessEnv): Promise<void> {
  const harness = moment.harness ?? DEFAULT_HARNESS;
  const why = neverFits(harness, hostMemory(), env);
  if (why === undefined) return;
  const state = (await store.runs.get(moment.id))?.state;
  if (state !== "ended" && state !== "stopped") return;
  throw new ApiError("agent_not_runnable", why, { fields: [{ field: "definition.harness", reason: NOT_SET_UP, message: why }], details: { unbound: [], missing: {}, harness } });
}

/** A steer command row, as message() writes it. */
export type SteerCommand = { kind: "steer"; body: Record<string, unknown> } & Pick<CommandWrite, "plainMessage" | "clearTurnAfter" | "expectSteer">;

/** The message's steer row: one door. A run the store holds final takes no new row (RunFinal); the message then goes
 *  through runs.reopen, which opens the run again with the steer in one transaction when the store says it may
 *  (reopenableWhere: an agentic run that completed, or that a person stopped, as the console offers a follow-up to both; or
 *  one that failed since the machine it was given could not be had).
 *  Any other (cancelled, failed, a workflow's, an imported or a learning run) answers 409 finished, nothing written.
 *  `firing`: marked sent in the reopen's own write (message `firing`). `queue`: the steer's write to a run that has not
 *  ended, in sendCommand's place (a conversation's: store.triggers.message, which may skip it, in words: answered).
 *  `receipt`: a keyed message's receipt, for the mode it is written as (none: the moment's; follow_up where the reopen
 *  took it). Answers whether the reopen took it (`reopened`). */
async function steerOrReopen(store: RunsStore, moment: RunMoment, command: SteerCommand, launchSealed?: LaunchSealed, firing?: MessageFiring, queue?: (command: SteerCommand) => Promise<{ skipped: string } | void>, steerOnly = false, receipt?: (mode?: MessageMode) => CommandReceipt, questionMark?: number, anyMode = false, afterMessageId?: string | null, env?: NodeJS.ProcessEnv, refuseReopen?: () => Promise<void>, turnMark?: number, settings?: CommandWrite["settings"], by?: string, unshared?: Record<string, unknown>): Promise<{ skipped?: string; reopened?: true }> {
  // The message's launch secrets (its mcp_auth and model_key, sealed) ride in the same write as its steer, whichever door takes it.
  const named = afterMessageId === undefined ? {} : { afterMessageId };
  const sealedAs = (mode?: MessageMode) => (receipt ? { receipt: receipt(mode), ...(launchSealed ? { launchSealed } : {}), ...named } : launchSealed || afterMessageId !== undefined ? { ...(launchSealed ? { launchSealed } : {}), ...named } : undefined);
  const sealed = receipt && anyMode ? { ...sealedAs(), wakesParked: true as const } : sealedAs();
  const fence = questionMark ?? turnMark;
  const sent = async (): Promise<{ skipped?: string }> => {
    const { plainMessage, clearTurnAfter, expectSteer } = command;
    const options = { ...sealed, by, plainMessage, clearTurnAfter, expectSteer };
    const skipped = queue ? (await queue(command))?.skipped : void (await sendCommand(store, moment.id, command, fence === undefined ? options : { ...options, questionMark: fence, ...(settings ? { settings, unshared } : {}) }));
    return skipped === undefined ? {} : { skipped };
  };
  try {
    return await sent();
  } catch (error) {
    if (!(error instanceof RunFinal)) throw error;
    // The answer to the question its host paused the run at opens its next turn, while the run is as it was read.
    const paused = moment.pausedFor !== undefined;
    if (questionMark !== undefined && !paused) throw new CommandRaced(moment.id, command.kind);
    // A person's stop reads as idle but is final in the store. Keep the same mark through reopen
    // so another message opening the turn first sends this caller back to read the run again.
    if (turnMark !== undefined) {
      const row = await store.runs.get(moment.id);
      if (!row || !stoppedByPerson(row, moment.kind)) throw new CommandRaced(moment.id, command.kind);
    }
    // A message sent as a steer alone (expect_mode steer) never opens again a run that ended since it was read.
    if (steerOnly && !paused) throw modeNotExpected("follow_up");
    await refuseNeverFits(store, moment, env);
    await refuseReopen?.();
    try {
      await store.runs.reopen(moment.id, command, { ...sealedAs(paused ? "answer" : "follow_up"), ...(firing ? { firing } : {}), ...(fence === undefined ? {} : { questionMark: fence, by, ...(settings ? { settings, unshared } : {}) }) });
      return { reopened: true };
    } catch (again) {
      if (again instanceof TurnConflict) throw staleTurn();
      if (again instanceof RunKeyNeeded) throw keyNeeded(again);
      if (!(again instanceof RunFinal)) throw again;
      if (fence !== undefined) throw new CommandRaced(moment.id, command.kind);
      // Another message opened it meanwhile: a figure for a turn never joins that one.
      const opened = (await store.runs.get(moment.id))?.state;
      if (typeof command.body[TURN_FIGURE_FIELD] === "number" && opened !== undefined && !(FINAL_STATES as readonly string[]).includes(opened)) throw new CommandRaced(moment.id, command.kind);
      // Refused: another message may have opened the run again meanwhile, so the steer is sent once more, to the run now
      // running. Refused that too, the run takes no message.
      try {
        return await sent();
      } catch (last) {
        if (!(last instanceof RunFinal)) throw last;
        // Worded by the run's end as the store holds it now: the moment may have been read before that end (a race).
        const state = (await store.runs.get(moment.id))?.state;
        const terminalKind = state === "failed" ? "failed" : state === "stopped" ? "cancelled" : "completed";
        throw finished({ ...moment, terminal: true, terminalKind });
      }
    }
  }
}

/** The store's check of `after_message_id`, read ahead of the write so its refusal is the one answered. */
export async function refuseSuperseded(store: Pick<RunsStore, "commands">, runId: string, named: string | null | undefined, raise?: true): Promise<void> {
  const commands = await store.commands(runId, 0);
  if (named === undefined && !(raise && commands.some((row) => (row.body as { cap_fence?: unknown } | null)?.cap_fence === true))) return;
  if (named !== newestMessageId(commands)) throw new CapFenced();
}

/** The last raise for the retry check. On a pane with a ceiling, account for earlier raises even before the runner
 *  takes them. A queued raise can tighten the ceiling, so the next write must still follow the row we read. */
async function raiseState(store: RunsStore, moment: RunMoment) {
  let last: { capUsd: number; taken: boolean; turnCost: unknown } | undefined;
  let boundUsd = moment.paneCeilingUsd;
  let newest = 0;
  for (const row of await store.commands(moment.id, 0)) {
    if (row.kind !== "raise") continue;
    newest = row.id;
    const body = row.body as { capUsd?: unknown; ceilingUsd?: unknown; [TURN_FIGURE_FIELD]?: unknown } | null;
    const capUsd = Number(body?.capUsd);
    if (!Number.isFinite(capUsd)) continue;
    if (boundUsd !== undefined) {
      if (row.refused !== null || typeof body?.capUsd !== "number" || capUsd <= 0) continue;
      if (paneRaiseIssue(boundUsd, capUsd, body.ceilingUsd)) continue;
      if (last && capUsd <= last.capUsd + CAP_TOLERANCE) continue;
      if (typeof body.ceilingUsd === "number") boundUsd = body.ceilingUsd;
    }
    last = { capUsd, taken: row.takenAt !== null, turnCost: body?.[TURN_FIGURE_FIELD] };
  }
  return { last, boundUsd, newest };
}

/** Raises the cap of an agentic or workflow run that names one, to `cap`: above its own (by more than CAP_TOLERANCE), or the
 *  same as its newest raise (a retry, which changes nothing). A raise command row the run's runner reads: it resumes a run
 *  paused at its cap and sends its continuation, or (for a run working now) holds the raised cap from the run's next
 *  step. The answer reports whether the run resumed; the runner owns the resume itself. `after`: the id of the newest raise
 *  row `limits` or a pane's ceiling were built on (0: none). Write only while it is still the newest (CommandRaced). */
export async function raiseCap(store: RunsStore & Pick<Store, "runners">, moment: RunMoment, cap: number, limits?: RunLimits, after?: number, ceilingUsd?: number, afterMessageId?: string | null, hostCap?: HostCap, turnCost?: number, beside?: BesideRunner): Promise<{ resumed: boolean; messageId?: string; note?: string }> {
  if (moment.importedSource !== undefined) throw importedRefusal(moment);
  if (moment.cancelled || moment.terminal) throw finished(moment);
  // Before the retry check below, which answers an older raise of the same figure as done. The store checks again in the write.
  await refuseSuperseded(store, moment.id, afterMessageId, true);
  let from = moment.maxCostUsd;
  if (from === undefined) throw invalid([{ field: "max_cost_usd", reason: "not_allowed", message: "This run has no cap to raise: a cap is named when a run starts." }]);
  // A run whose cap is split into budgets is raised by its budgets (raiseBudgets): a cap alone would not say which. The
  // fix says the body to send: the same cap, as a raise of the run's other budget.
  if (limits === undefined && moment.limits !== undefined) {
    const other = moment.limits.otherUsd;
    const sent = Number((other + cap - from).toFixed(9));
    const body = cap > from ? `Send {"limits":{"other_usd":${sent}}}: the run's other budget raised by ${money(cap - from)}, its cap then ${money(cap)}.` : `Send {"limits":{"other_usd":<more than ${other}>}}.`;
    throw invalid([{ field: "max_cost_usd", reason: "not_allowed", message: "This run's cap is split into budgets (limits): a cap alone does not say which of them to raise.", fix: `${body} Or raise time_usd or an allowance the same way: a budget left out keeps its own, and the cap is their new sum.` }]);
  }
  const { last, boundUsd, newest } = await raiseState(store, moment);
  if (boundUsd !== undefined) {
    const issue = paneRaiseIssue(boundUsd, cap, ceilingUsd);
    if (issue) throw invalid([issue]);
    ceilingUsd ??= boundUsd;
    after = newest;
    if (last) from = Math.max(from, last.capUsd);
  }
  // An agentic run paused at its cap goes on with one follow-up turn the runner sends under its pause's id
  // (raiseFollowUpId): the answer names it, so every raise of this pause (a retry, two sent at once) names the same message.
  // A workflow run sends none (the step that waits is judged again), so its answer names no message.
  const resumed = (): { resumed: true; messageId?: string } => ({ resumed: true, ...(moment.kind === "agentic" && moment.pause !== undefined ? { messageId: raiseFollowUpId(moment.pause) } : {}) });
  // A replacement figure can already be queued while the card still shows the previous cap.
  if (last && !last.taken && last.turnCost !== undefined) from = Math.max(from, last.capUsd);
  // The same raise again (a retry): what the first one did stands, no second row. It resumes the run only while that raise
  // is still on its way (its row untaken): once taken, a pause the run stands at now is a new one, under the raised cap,
  // which this retry does not raise (it answers resumed false, and the run stays paused).
  if (Math.abs(cap - from) <= CAP_TOLERANCE && last !== undefined && last.turnCost === turnCost && Math.abs(last.capUsd - cap) <= CAP_TOLERANCE) {
    return moment.paused && (!moment.turnPaused || turnCost !== undefined) && !last.taken ? resumed() : { resumed: false };
  }
  if (!(cap > from + CAP_TOLERANCE)) throw invalid([limits ? { field: "limits", reason: "invalid", message: `A raise raises a budget: the run's budgets add up to ${money(from)}, and these to no more.`, fix: "Send a higher figure for at least one budget." } : { field: "max_cost_usd", reason: "invalid", message: `A cap is only raised: name more than the run's ${money(from)}.` }]);
  await refuseTurnWhileEarlierRunner(store.runners, moment);
  // Only a new figure changes the turn limit or answers a pause at it.
  if (turnCost !== undefined) {
    const launch = await controlLaunchBody(store, moment.id);
    if (isObject(launch) && launch.pane !== undefined) throw turnCostRefused(`A pane's session takes no ${TURN_FIGURE_FIELD}.`);
    if (!moment.paused) throw turnCostRefused(`${TURN_FIGURE_FIELD} goes with a raise of a run that waits at its cap, or with a message that opens a turn.`);
    if (moment.kind === "workflow") throw turnCostRefused(`A workflow run takes no ${TURN_FIGURE_FIELD}.`);
    await refuseTurnCostWhileEarlierRunner(store.runners, beside);
  }
  try {
    // A pane with a ceiling carries it on every raise, even when the caller omitted it.
    await sendCommand(store, moment.id, { kind: "raise", body: { capUsd: cap, ...(limits ? { limits: limitsBody(limits) } : {}), ...(ceilingUsd !== undefined ? { ceilingUsd } : {}), ...(hostCap ? { host_cap: hostCap } : {}), ...(afterMessageId !== undefined ? { after_message_id: afterMessageId } : {}), ...(turnCost === undefined ? {} : { [TURN_FIGURE_FIELD]: turnCost }) } }, after === undefined ? undefined : { after: { kind: "raise", id: after } });
  } catch (error) {
    if (error instanceof CommandRaced && boundUsd !== undefined) throw new ApiError("precondition_failed", "Another raise changed the pane's budget. Read the run and retry the raise.");
    // A run a person stopped reads waiting on its next message (its moment is not terminal), but its row takes no command
    // until a message reopens it: refused in words, nothing written. (Main took the raise and held it for the run's next
    // process; that waits for a stopped run's reopen here.)
    if (error instanceof RunFinal && (await store.runs.get(moment.id))?.state === "stopped") throw new ApiError("not_continuable", "This run was stopped: send it a message to go on, then raise its cap.");
    throw error;
  }
  // A run paused at its cap is brought back by the raise (its runner claims it and sends its continuation).
  if (moment.paused && (!moment.turnPaused || turnCost !== undefined)) return resumed();
  if (moment.live && boundUsd !== undefined) return { resumed: false, note: `The $${cap} cap applies to new requests once the pane takes the raise. Requests already in flight keep their original holds.` };
  // A run its runner holds takes the raise as its next command: its next step is admitted under the raised cap (the
  // runner's loop holds the run to its newest raise), and a step already under way keeps the cap it was admitted at.
  return { resumed: false, ...(moment.live ? { note: `The ${money(cap)} cap holds from the run's next step; a step already under way keeps the ${money(from)} cap it was admitted at.` } : {}) };
}

/** How many times a raise of budgets is built and written when other raises of the run keep landing between its read and
 *  its write (CommandRaced): each try reads the newest again. */
const RAISE_TRIES = 3;

/** Raises the budgets of a run started with them (PATCH /runs/{run_id} `limits`, raisedLimits): each figure only rises,
 *  and the cap rises to their new sum, as raiseCap raises it, the budgets on its raise row. Built on the newest raise
 *  written, taken or not (limitsAfterRaisesOf), and written only while that raise is still the newest, so a raise its
 *  runner has not taken yet, or one written at the same moment, is never lost. A run started without budgets gains none.
 *  `known`: the providers an allowance may name. `afterMessageId`: as raiseCap takes it. */
export async function raiseBudgets(store: RunsStore & Pick<Store, "runners">, moment: RunMoment, body: { readonly limits?: unknown; readonly max_cost_usd?: unknown; readonly ceiling_usd?: unknown; readonly host_cap?: unknown }, known: KnownProviders, afterMessageId?: string | null, turnCost?: number, beside?: BesideRunner): Promise<{ resumed: boolean; messageId?: string; note?: string; capUsd: number; limits: RunLimits }> {
  if (moment.importedSource !== undefined) throw importedRefusal(moment);
  if (moment.cancelled || moment.terminal) throw finished(moment);
  if (moment.limits === undefined) throw invalid([{ field: "limits", reason: "not_allowed", message: "This run was started without budgets: a raise names none.", fix: moment.maxCostUsd === undefined ? "Remove limits." : "Send max_cost_usd alone, the cap to raise." }]);
  for (let tries = 1; ; tries++) {
    const commands = await store.commands(moment.id, 0);
    const newest = commands.findLast((command) => command.kind === "raise")?.id ?? 0;
    const raised = raisedLimits(limitsAfterRaisesOf(moment.limits, commands), body, known);
    if ("issues" in raised) throw invalid(raised.issues);
    // Its ceiling (ceiling/1), at or above the cap the budgets add up to.
    const ceilingIssued = ceilingIssues(body, raised.capUsd);
    if (ceilingIssued.length) throw invalid(ceilingIssued);
    try {
      return { ...(await raiseCap(store, moment, raised.capUsd, raised.limits, newest, typeof body.ceiling_usd === "number" ? body.ceiling_usd : undefined, afterMessageId, hostCapOf(body.host_cap), turnCost, beside)), capUsd: raised.capUsd, limits: raised.limits };
    } catch (error) {
      if (!(error instanceof CommandRaced)) throw error;
      if (tries >= RAISE_TRIES) throw new ApiError("precondition_failed", "Other raises of this run kept landing while this one was written, so it was not: read the run's limits and send it again.");
    }
  }
}

/** The refusal for a tool call already answered, in the old runs.ts words, by how it was answered; a withdrawal by a run
 *  that ended (completed or failed, `ended`) says its run ended, never that it was stopped. */
function alreadyAnswered(id: string, decision: ApprovalDecision, ended = false): ApiError {
  const how = decision === "canceled" ? "canceled with its run" : decision === "withdrawn" ? (ended ? "withdrawn when its run ended" : "withdrawn when its run was stopped") : `answered: ${decision}`;
  return new ApiError("not_continuable", `The tool call ${id} was already ${how}.`, { details: { reason: "already_answered", decision } });
}

/** The answer to approval `id` of run `runId` already written as a command, taken by its runner or not: the first approve or
 *  deny naming it that the runner has not refused (the store keeps one, schema.ts COMMANDS_ONE_ANSWER). A refused one (its
 *  run could not resume) answers nothing, so the person may answer again. */
async function sentAnswer(store: RunsStore, runId: string, id: string): Promise<{ decision: "allow" | "deny"; at: number } | undefined> {
  const row = (await store.commands(runId, 0)).find((command) => (command.kind === "approve" || command.kind === "deny") && command.refused === null && isObject(command.body) && command.body.approval === id);
  return row && { decision: row.kind === "approve" ? "allow" : "deny", at: row.id };
}

/** How a stop or cancel written to run `runId` before `before` (a command id; absent, any) answers every call still waiting:
 *  the runner reads commands in the order they were written, so it applies the stop first and withdraws (or, on a cancel,
 *  cancels) the call, and refuses every answer written after it. An answer written then is told so at once, the same 409
 *  the call's withdrawal gives, never 204 for a call that will not run. Read by the rows' order, so a stop that lands
 *  between this read and the answer's write is caught once the answer is written (approve). Untaken rows only, unless
 *  `taken` (a run already final: the end its runner applied). */
async function endBefore(store: RunsStore, runId: string, { before = Number.POSITIVE_INFINITY, taken = false }: { before?: number; taken?: boolean } = {}): Promise<{ decision: "withdrawn" | "canceled" } | undefined> {
  // The first: the runner applies the first stop or cancel it reads and stops reading there.
  const row = (await store.commands(runId, 0)).find((command) => (command.kind === "stop" || command.kind === "cancel") && command.id < before && command.refused === null && (taken || command.takenAt === null));
  return row && { decision: row.kind === "cancel" ? "canceled" : "withdrawn" };
}

/** A person's answer to the tool call `id` that waits for approval (tool-gate.ts): an approve or deny command row the run's
 *  runner reads and acts on. The first answer wins from the moment it is written, before the runner takes it — the same one
 *  again changes nothing, another is 409 already-answered — and a run with no such waiting call is 404. Two answers at once
 *  each write or lose to the store's one-answer index, and the one that loses reads the one that won. The note is the
 *  person's words, carried on the command for the run's gate. */
export async function approve(store: RunsStore & Pick<Store, "runners">, moment: RunMoment, id: string, decision: "allow" | "deny", note?: string, confirmed = false, by?: string): Promise<void> {
  const settle = (given: { decision: ApprovalDecision; ended?: true }): void => {
    if (given.decision !== decision) throw alreadyAnswered(id, given.decision, given.ended === true);
  };
  const answered = moment.answeredApprovals?.[id];
  if (answered) return settle(answered);
  const given = await sentAnswer(store, moment.id, id);
  if (given) {
    // The answer written before (this one's retry, or another) sits behind a stop or cancel the runner has not taken yet:
    // it never runs, so it is told as any answer behind that stop is, never settled as taken.
    const behind = await endBefore(store, moment.id, { before: given.at });
    if (behind) throw alreadyAnswered(id, behind.decision);
    return settle(given);
  }
  if (!(moment.approvalIds?.has(id) ?? false)) throw new ApiError("not_found", `The run ${moment.id} has no tool call ${id} waiting for approval.`);
  // A call its run's pin marks destructive takes a second, explicit confirm to allow: nothing is written without it. The
  // issue carries its own example, so the 422's telling (explain.ts) adds none to a sentence that already says what to send.
  if (decision === "allow" && !confirmed && moment.destructiveIds?.has(id)) throw invalid([{ field: "confirm_destructive", reason: "missing", message: `The tool call ${id} is one its MCP server marks destructive. To allow it, confirm a second time and send the allow again with confirm_destructive: true.`, example: true }]);
  const ending = await endBefore(store, moment.id);
  if (ending) throw alreadyAnswered(id, ending.decision);
  // The card the person answered, as this view shows it (approval-card.ts): a runner lets the call go only with the tool
  // and arguments that card names, whatever the run writes in its journal after.
  const card = moment.approvalCards?.get(id);
  const body: Record<string, unknown> = { approval: id, ...(note !== undefined ? { note } : {}), ...(card !== undefined ? { card } : {}) };
  await refuseTurnWhileEarlierRunner(store.runners, moment);
  let sent: { id: number };
  try {
    sent = await sendCommand(store, moment.id, { kind: decision === "allow" ? "approve" : "deny", body }, { by });
  } catch (error) {
    // The run went final since it was read (its runner took a stop or a cancel, or it ended): its calls were answered by
    // that end, so the answer is told how, never a 500.
    if (error instanceof RunFinal) {
      const end = await endBefore(store, moment.id, { taken: true });
      throw alreadyAnswered(id, end?.decision ?? "withdrawn", end === undefined);
    }
    // Lost to an answer written first (the store's AnswerTaken, from its one-answer index alone): read the winner.
    const won = error instanceof AnswerTaken ? await sentAnswer(store, moment.id, id) : undefined;
    if (!won) throw error;
    return settle(won);
  }
  // A stop or cancel written between the read above and this answer comes first in the runner's order: the answer will be
  // refused at that end, so the person is told now.
  const raced = await endBefore(store, moment.id, { before: sent.id });
  if (raced) throw alreadyAnswered(id, raced.decision);
  // That stop's end may already be written by this read: its runner took the stop and refused this answer in the same
  // commit. Read the answer back: refused behind a stop or cancel, it never runs either.
  const mine = (await store.commands(moment.id, 0)).find((command) => command.id === sent.id);
  if (mine?.refused != null) {
    const end = await endBefore(store, moment.id, { before: sent.id, taken: true });
    if (end) throw alreadyAnswered(id, end.decision);
  }
}

// ---- start -----------------------------------------------------------------------------------------------------------

/** The revision's body fields a start reads: its default cap, its place, and (agentic) its tools, for the place
 *  fallback. Read with the shapes the old start read them with. */
type StartBody = { readonly maxCostUsd?: number; readonly place?: unknown; readonly tools?: readonly unknown[]; readonly model?: unknown; readonly learning?: import("./learning-setting.js").LearningSetting; readonly thinking?: unknown };

/** The pieces a start needs that live in the server's request layer, not here: the leaf validators (the create body's field
 *  issues, the revision a run pins, a run's input against its schema, the hint told from the revision, a revision this host
 *  cannot run), the uploads check, the place fallback, the title's redaction, the plane's settings and key environment, and
 *  the per-server run choices (approvers, documents, box reach). The switch wires the server's own to each; a start calls
 *  them in the old order, with the old words. */
export interface StartDeps {
  /** What a start with `files_from_run` asks and takes of the run it names (earlier-run.ts). */
  readonly earlierRuns?: EarlierRuns;
  readonly runFeatures?: RunLaunch["features"];
  readonly deviceAnswers?: RunLaunch["deviceAnswers"];
  /** The server's sub-agents default (subagents-setting.ts serverSubagents), written on each run's launch. */
  readonly subagentsDefault?: SubagentsSetting;
  /** Whether the server lets a run on this harness start sub-agents of its own (subagents-setting.ts harnessSubagents),
   *  written on each run's launch. */
  readonly subagentsOffered?: (harness: string) => boolean;
  /** The one file system: `gives`, what a run started here is given of it (env-switch.ts oneFileSystemOn), written on its
   *  launch; `takes`, whether agent `agentId`'s runs can have it at all, asked for a worker's agent too. */
  readonly oneFileSystem?: { readonly gives?: Mounts; takes(agentId: string): Promise<boolean>; triggers(agentId: string): Promise<readonly TriggerRow[]> };
  /** The server's team numbers (env-switch.ts teamBoundsFrom), written on the launch of a run whose agent leads a team. */
  readonly teamBounds?: TeamBounds;
  /** A new run id; defaults to a UUIDv7. */
  readonly newRunId?: () => string;
  /** newRunId names an id the caller chose (a create's `run_id`), which another start may be asking for at once: the start
   *  reserves it in the store (reserveRunId) before it prepares anything under it. Absent for an id the start mints. */
  readonly callerRunId?: boolean;
  /** Why no runner here can take a run, in their words, while every runner there refused to claim (runner/presence.ts
   *  runnersRefused); undefined while one can, or none is there yet. prepareLaunch, which holds no store, refuses a start
   *  with it (runner_refused); a reader that holds the store calls refuseWhileNoRunner on its runners instead. */
  runnersRefused?(): Promise<string | undefined>;
  /** Why a run of `harness` would fail on a runner here now, a runner of an earlier build that does not run it being
   *  there (runner/presence.ts harnessBehind); undefined while every one runs it. prepareLaunch refuses a start with it
   *  (503 unavailable, retryable). */
  harnessBehind?(harness: string): Promise<string | undefined>;
  /** Why a run of `harness` with computer `setting` can't be held to egress "none" (run-egress.ts noNetworkRefusal), in
   *  words, or undefined where it can. Absent: this server starts no such run. */
  noNetworkRefusal?(setting: ComputerSetting, harness: string): Promise<string | undefined>;
  /** Refuses a start of a harness that needs a user of its own for each run where runs here share one
   *  (runner/presence.ts refuseHarnessSharingUser). */
  refuseSharedUser?(harness: string): Promise<void>;
  /** Refuses a start that carries the run's own denies (RunCreate `tool_settings`) while a runner of an earlier build that
   *  does not know them is there (runner/presence.ts refuseRunToolDeniesWhileEarlierRunner): such a runner could claim the
   *  run and run the tools its start denied. 503 unavailable, retryable. */
  refuseRunToolDenies?(): Promise<void>;
  /** Refuses a start with `on_model_key_spent: "wait"` while a runner that would fail such a run is there. */
  refuseRunKeyWait?(): Promise<void>;
  mediaReady?(): Promise<boolean>;
  /** The create body's field issues, before the agent is read (server.ts runBodyIssues). */
  runBodyIssues(body: Json): InputIssue[];
  /** The revision a run starts on (routes/run-input.ts pinnedOf): the body's pin, else the agent's current; undefined when none. */
  pinnedOf(entry: AgentEntry, body: Json): Promise<{ revision: Revision; version: number } | undefined>;
  /** A run's input against its revision's input schema (routes/run-input.ts inputIssuesOf). */
  inputIssuesOf(revision: Revision, input: Json, options?: { readonly awaitsEvent?: boolean }): Promise<InputIssue[]>;
  /** The issues told from the revision they would start on, with its hints (server.ts explainRun). */
  explainRun(issues: InputIssue[], body: Json, revision: Revision | null | undefined): Promise<InputIssue[]>;
  /** Marks an input refusal as told from a revision (server.ts told). */
  told(error: ApiError): ApiError;
  /** Refuses a revision this host cannot run, by field (server.ts runnable), each tool key the run carries (`carried`, by
   *  name) read as one the host holds. `held`: the run holds its computer (hold: true), so a refusal for its model alone
   *  is returned for its launch instead of thrown (computer-held.ts). `noFolder`: a computer held with no agent
   *  (StartOptions.agentless), its computer checked as one that holds no run's folder. Answers, where it does not refuse
   *  it, the tools the revision names that its run starts without (`leftOut`) and that held run's refusal (`refused`). `hostLogin`: the run is on a model login its host supplies (model-access.ts), so its model
   *  needs no key here. */
  runnable(revision: Revision, place: Place, options: { capped: boolean; carried?: readonly string[]; held?: boolean; mediaOnly?: boolean; hostLogin?: boolean; noFolder?: boolean; agent?: string; pane?: AttachCli; diskRegion?: string; namedDisk?: string; /** The provider of the computer that exists already, which the run works on in place of its agent's own: existingMachine found that it opens here. */ existing?: string }): Promise<StartCheck | undefined>;
  /** The computer that exists already, as the run's launch keeps it: with the region it is in, `kept` where a launch says
   *  it already. Refused (409 agent_not_runnable) where this server can't open one there (server.ts). */
  existingMachine(named: NamedMachine, kept?: string): Promise<ExistingMachine>;
  /** Why an agentic revision's run cannot start under `capUsd` (and its own model key's budget under `limits`, when it
   *  brings one) with `input`: its
   *  harness sends each request with room for an output its model budget cannot pay for once (cap-short.ts
   *  shareShortOf, its words and its figures); undefined when it can, or when that cannot be said. `rateOf`: on a run with
   *  rates (its limits' rateOfLimits), whether or not it brings a key, its budget is the host's dollars and the request is
   *  priced at its provider's rate. `pane`: the CLI a pane run runs (attach-clis.ts), whose first request is priced as its
   *  pane sends it. */
  shareShort?(revision: Revision, capUsd: number, limits: RunLimits | undefined, input: Json, rateOf?: (provider: string | undefined) => number, pane?: string): Promise<ShareShort | undefined>;
  /** The revision a run starts on, its MCP tools pinned: one that grants an MCP tool and was saved with no pin (before
   *  pins were made at save, or an inline agent's version stored then) is pinned once, at its first run (server.ts
   *  pinFirst), from the servers its agent's (`agent`) workspace reaches; any other as it is. */
  pinFirst?(revision: Revision, agent: string): Promise<Revision>;
  /** Resolve a pane start's extra servers in its agent's workspace, without changing the revision. */
  pinPaneMcp(revision: Revision, agent: string, grants: unknown): Promise<McpPin | undefined>;
  /** The uploaded files named by file_ids, ready to copy; throws when one is not ready (server.ts uploads.readyFiles). The
   *  copy into the run's work/ is the runner's at its claim; this only checks they are ready before the run starts. */
  readyFiles(ids: readonly unknown[]): Promise<unknown>;
  /** Holds the run's files for it (uploads.ts Uploads.hold) before its row is written, so a file deleted after the start
   *  is still the run's at its claim; `release` lets go of a hold whose run was never written (or was another's). */
  readonly files?: {
    hold(runId: string, ids: readonly string[]): Promise<void>;
    release(runId: string): Promise<void>;
    /** In Mode 2, the run's files copied into its folder before its row is written (uploads-archil.ts placeRunFiles):
     *  its launch, saying so and naming its disk, and how to undo it when the row is not written. Undefined in Mode 1:
     *  the files are held (hold) for the claim to copy. */
    place?(runId: string, agentId: string, launch: RunLaunch, options?: PlaceOptions): Promise<{ readonly launch: RunLaunch; undo(): Promise<void> } | undefined>;
  };
  /** Complete a moved project's placement before admission. Upload placement has already pinned its destination disk.
   *  `undo` may remove only this exclusively prepared run and must await outstanding writes. The caller invokes it only
   *  after a definite admission refusal; unknown admission keeps the preparation for explicit reconciliation. */
  readonly project?: {
    hold?(input: { runId: string; agentId: string }): Promise<SourceIOReceipt>;
    place(input: { hold?: SourceIOReceipt; runId: string; agentId: string; revision: Pick<NewRevision, "id" | "kind" | "body">; launch: RunLaunch }): Promise<{ readonly launch: RunLaunch; undo(): Promise<void>; admitted?(): Promise<void> } | undefined>;
  };
  /** Where a revision naming these tools and no place runs here, in the folder mode of now (server.ts fallbackPlace). */
  fallbackPlace(kind: "agentic" | "workflow", tools: readonly unknown[]): Promise<Place>;
  /** The Archil disk the run's launch record keeps (server.ts launchDiskOf): the one its body's `archil_disk` names, else
   *  its agent's when it has one now; undefined for neither, or in Mode 1. A disk named in Mode 1 is refused. Absent, no
   *  disk is kept. */
  launchDiskOf?(agentId: string, named: string | undefined, paneDisk?: WorkspaceDisk): Promise<LaunchDisk | undefined>;
  /** Whether a run whose launch names no disk is given one at its claim. Absent, never. */
  keepsOnDisks?(): Promise<boolean>;
  /** Match the pane loop's account selection while placement or any regional key is set. */
  readonly archilRegions?: boolean;
  /** EXPERIMENTAL: the disk a pane of agent `agentId` started now keeps its work on (workspace/pane-folder.ts
   *  paneDiskOf): its workspace's, made and available; undefined when there is none, or the server is in Mode 1. */
  paneDiskOf?(agentId: string): Promise<WorkspaceDisk | undefined>;
  /** A run's title from its input (server.ts workflowTitle), for a workflow run's title. */
  workflowTitle(name: string, input: Record<string, unknown>): string;
  /** Every secret this server never shows, for the title's redaction (server.ts serverSecrets). */
  serverSecrets(): string[];
  /** The server's tool settings, for the plane (runs.ts toolSettings). */
  toolSettings(): ToolSettingsMap;
  /** The environment the plane reads to pick each tool's provider: the server's keys as it holds them (runs.ts storedKeys
   *  merged into the environment). */
  planeEnv(): NodeJS.ProcessEnv;
  /** Whether anyone can answer a tool call's approval here (RunsOptions.approvers). */
  readonly approvers?: boolean;
  /** The documents directory a workflow's reads are rooted at, when the server gives one. */
  readonly documents?: string;
  /** What a run's box may reach, as the server resolved it, or "none". */
  readonly boxAllow?: readonly string[] | "none";
  /** The operator set that (run-launch.ts boxAllowSet). */
  readonly boxAllowSet?: true;
  readonly heldNetwork?: (kind: string, provider: string, rule: Pick<RunLaunch, "boxAllow" | "boxAllowSet">) => RunLaunch["heldNetwork"];
  /** Resolve the run's model from the agent and revision at start, a pane's for its CLI (`pane`). The runner reads the
   *  pinned model from the launch record. */
  modelOf(entry: AgentEntry, revision: Revision, pane?: string): Promise<{ provider: string; modelId: string } | undefined>;
  /** The server's learning switch (learning.ts LearningMode): a run learns only when it is not "off" and its revision says
   *  so. Absent, no run learns. */
  readonly learning?: LearningMode;
  /** The agent's learning seed, read now (learning-run.ts seedFor): the learning commit a run starts from, or a reason it
   *  could not be read. Only read for a run that learns. */
  seedFor?(agentId: string): Promise<{ seed: Seed } | { failed: string }>;
  /** The agent's runs whose learning round is open now (learning-rounds.ts openRoundsOf), read just before its seed (learningStartFor `rounds`): a run started while one is
   *  open names them in its learning start (`after`), and its claim reads its seed again once they end. Absent: none. */
  openRounds?(agentId: string): Promise<readonly string[]>;
  /** What the agent's GitHub triggers and its own repository (`own`, its current definition's `repo`) bind it to
   *  (run-repo.ts bindingOf), read when a person's start names or defaults a repository. Absent: the agent is bound to
   *  none. */
  boundRepos?(agentId: string, own?: string): Promise<RepoBinding>;
  /** Named local project lookup for `project_id` on run start; undefined when absent. */
  projectOf?(projectId: string): Promise<ProjectLaunch | undefined>;
  /** The host's secrets as they are shown now (learning-run.ts shown), for cutting the corrections a run is given. */
  shown?(): Shown;
}

/** How a run is asked to start, beyond its create body: a trigger and its firing, an idempotency or firing origin, and who
 *  its first message is from when the person did not write it. */
export interface StartOptions {
  readonly trigger?: RunTrigger;
  /** Labels this server writes on the run, over the body's: a worker's started_by and name (team.ts). */
  readonly labels?: Readonly<Record<string, string>>;
  /** A trigger's run whose repository is its revision's `repo`, and never one its first message names: a lead's worker. */
  readonly ownRepo?: boolean;
  /** What a lead's worker is given of the one file system (RunLaunch's), where its own agent's runs can have it: what its
   *  lead was, whatever the server is set to since. */
  readonly oneFileSystem?: Mounts | false;
  /** The run's launch secrets, sealed for its id once it has one (the create body's mcp_auth and model_key, server.ts),
   *  given the launch the start prepared and where its model requests go (run-model-key.ts keyTargetOf), which the sealer
   *  may refuse (a model key where the run's model takes none). */
  readonly sealed?: (runId: string, launch: RunLaunch, target: ModelKeyTarget) => Uint8Array | null;
  /** The run's title when its starter names one (a trigger's: "<Source> <name>"), else it is made from its input. */
  readonly title?: string;
  readonly origin?: RunOrigin;
  readonly from?: MessageOrigin;
  /** The names of the tool keys the run carries (`keys`, run-keys.ts; their values go only into `sealed`). */
  readonly keys?: readonly string[];
  /** The start hands the run its own model key (model_key): a gateway's, whose budget under the run's limits is what its
   *  models may spend there (run-limits.ts modelKeyUsdOf), so the start's check reads that budget beside the cap. */
  readonly ownModelKey?: boolean;
  /** A direct start's learning object named no cap on a server whose turn switch is on, with a host scope
   *  (routes/run-create.ts): taken only when the start is held to its turn's guard, which is then its learning's bound
   *  (learning-end.ts learningRoomOf), never stored as a cap; else learning_needs_cap, as the route says it. */
  readonly learningNeedsCap?: true;
  /** The firing the run starts, in the run's own write (store.runs.create `firing`): a launch hook's host's start. */
  readonly firing?: FiringStart;
  /** The fetch group the start's AgentRun-Fetch-Group header named (fetch-group.ts), written with the run
   *  (store.runs.create `fetchGroup`): its web_fetch reads are counted under it with other runs' when it is in no workspace. */
  readonly fetchGroup?: string;
  /** The operator's limits on the run's browser sends, as the start's AgentRun-Browser-Sends header named them
   *  (browser-sends.ts), kept with its launch (RunLaunch.browserSends). */
  readonly browserSends?: BrowserSendLimits;
  /** The person who starts it, for the day their first message is read with (person-zone.ts). */
  readonly person?: Starter;
  /** Set by a route's own start (in-process.ts AGENTLESS), never a create body. A media program makes an ordinary
   *  paid launch. A held computer (hold: true) has no run folder, refuses agent starts and messages (NO_AGENT),
   *  and keeps its optional lifetime cap in hold.cap. */
  readonly agentless?: AgentlessStart;
  /** An ordinary inline start creates its agent in this workspace. For a server-built media run
   *  or held computer only the run belongs to the workspace. */
  readonly workspace?: string;
  /** A server token sent the start (routes/run-create.ts byServerToken): only such a start joins a live pane whose computer
   *  has open egress (RunCreate `egress`), as only it can open one. Absent: any other caller, and every start of the
   *  server's own. */
  readonly serverToken?: true;
  /** The named local project this run works in, resolved ahead of launch (missions or worker inheritance). */
  readonly project?: ProjectLaunch;
  /** Mission metadata attached to a native team-lead run started through /v2/missions. */
  readonly mission?: MissionLaunch;
  /** Why the start's request may start no run any more, or undefined: read while the run's files are copied and before
   *  its run is written, since the copy can take a minute (copyingWith). */
  readonly still?: () => ApiError | undefined;
}

/** A no-op redactor, when the server gives none: no secret is cut (the switch wires the real shown for a learning run). */
const noShown: Shown = { text: (text) => text, name: (name) => name, holds: () => false };

/** The run's learning start: undefined when the run does not learn (the server's learning off, a workflow revision, or
 *  its revision does not say learning), else the seed sha it starts from, its # Learned text (its owner's corrections,
 *  learnedSection: the one text the runner puts in the prompt) and the learned workflows it may be answered by — or seed
 *  null when its seed cannot be read (a learning fault never refuses a run). `use`: the run's start said `learning:
 *  "use"`, so it starts from what its agent learned, its revision's own learning aside, and keeps nothing. `noWorkflows`:
 *  a run never answered by a learned workflow nor asked to draft one (a native run's, an SDK run's with no workflow
 *  binding). `model`: an SDK run's compile model. `disk`: the disk the run's launch names as its own (learn/learning-of.ts
 *  learningDiskOf), null for the default disk: a run on a named disk learns nothing, so it is never started from the
 *  folder seedFor reads (seedFailed `other_disk`: it starts with nothing learned). `rounds`: a run's start reads its agent's
 *  open rounds (StartDeps.openRounds) first and names them (`after`). `denies`: the start denies tools of its own
 *  (RunCreate tool_settings), so the run is outside learning, as with the server's learning off (see below). */
export async function learningStartFor(deps: StartDeps, entry: AgentEntry, revision: Revision, rbody: StartBody, { use = false, settings, noWorkflows = false, model, disk, rounds = false, denies = false }: { use?: boolean; settings?: LearningLoop; noWorkflows?: boolean; model?: string; disk: string | null; rounds?: boolean; denies?: boolean }): Promise<NonNullable<RunLaunch["learning"]> | undefined> {
  // A run started with `learning: "use"` starts from what its agent learned whatever its revision says, and keeps
  // nothing; one started with `learning: {settings}` learns for its agent with those loop numbers whatever its revision
  // says. The server's learning off still gives either nothing, and so does a start that denies tools of its own: one
  // caller's denies for one run never shape what every run of the agent learns or is served. With no learning start the
  // run is served by no learned workflow (none is laid), so never audited; it starts no check, compiles nothing, opens no
  // round and is named among no asking runs. Learning's reads of the agent's runs pass over it too (learn/compile.ts
  // learningReadsRun): it is no check's input, no compile's trace, and counts toward no serve_after.
  const learns = !denies && deps.learning !== undefined && deps.learning !== "off" && revision.kind === "agentic" && (learnsOf(rbody.learning) || use || settings !== undefined);
  if (!learns || !deps.seedFor) return undefined;
  const flows = noWorkflows || nativeOf(revision.body) ? { noWorkflows: true as const } : {};
  const own = { ...flows, ...(use ? { use: true as const } : {}), ...(settings ? { settings } : {}), ...(model ? { model } : {}) };
  // Another disk's learning is never read for it: not its corrections, not its workflows.
  if (disk !== null) return { seed: null, section: "", seedFailed: "other_disk", ...own };
  // `rounds` (a run's start, prepareLaunch): its agent's open rounds (`after`), read BEFORE the seed. A round open at this
  // read and merged before the seed read is in the seed and named (its claim's wait ends at once); a round not open here
  // merged already (in the seed) or opens after this start. Read the other way round, a round that merged and ended
  // between the two reads would be in neither. A read that fails names none: the run starts from the seed read here.
  const after = rounds && deps.openRounds ? await deps.openRounds(entry.agent.id).catch(() => []) : [];
  const seeded = await deps.seedFor(entry.agent.id);
  // The folder could not be read (main's STOPPED.unreadable), or what it read could not be made into the start (main's
  // copy that threw, STOPPED.notCopied): the run starts with nothing learned, and its learning end says which.
  if (!("seed" in seeded)) return { seed: null, section: "", seedFailed: "unreadable", ...own };
  try {
    const start = startOfSeed(seeded.seed, deps.shown ? deps.shown() : noShown, own);
    return after.length ? { ...start, after: [...after] } : start;
  } catch {
    return { seed: null, section: "", seedFailed: "not_copied", ...own };
  }
}

/** A run's learning start from seed `seed`, as read: its sha, its # Learned text (learnedSection, cut of `shown`), the
 *  learned workflows it may be answered by (none for `noWorkflows`) and when it was read, with `own` (what the run's start
 *  said of its learning: use, its loop numbers, noWorkflows, its compile model) kept. The one build of it, at a run's start
 *  (learningStartFor) and at a claim that reads its seed again (runner/learning-reseed.ts). Throws when the seed cannot be
 *  made into a start (main's copy that threw). */
export function startOfSeed(seed: Seed, shown: Shown, own: Pick<NonNullable<RunLaunch["learning"]>, "use" | "settings" | "noWorkflows" | "model">): NonNullable<RunLaunch["learning"]> {
  const workflows = own.noWorkflows ? [] : chooseWorkflows(seed, shown).flows.map(({ name }) => name);
  return { seed: seed.sha, section: learnedSection(seed, shown), ...(workflows.length ? { workflows } : {}), ...(seed.at !== undefined ? { seededAt: seed.at } : {}), ...own };
}

/** 409 idempotency_mismatch: an Idempotency-Key used with another body (server.ts answers it in the same words). */
export const idempotencyMismatch = (): ApiError => new ApiError("idempotency_mismatch", "this Idempotency-Key was used with another body");

/** 409 run_exists: a create whose `run_id` names a run already made, under another Idempotency-Key or none. */
export const runExists = (runId: string): ApiError =>
  new ApiError("run_exists", `There is already a run ${runId}: a run id names one run. Mint another for a new run, or send no run_id and the server makes one.`);

/** A start whose run the store refused (StoreConstraint), told from what is there now. Under `origin`, a key that already
 *  started a run gets that run when it was asked with the same fingerprint (another writer of the store started it first:
 *  a replay), and 409 idempotency_mismatch when with another, never a run made for a different body. Else a run already
 *  under `runId` (a caller's id another start took) is 409 run_exists. Undefined when neither explains the refusal. */
async function refusedStart(store: Pick<Store, "runs" | "runOfOrigin">, runId: string, origin: RunOrigin | undefined): Promise<RunRow | undefined> {
  if (origin) {
    const existing = await store.runOfOrigin(origin.key);
    if (existing) {
      if (existing.fingerprint !== (origin.fingerprint ?? null)) throw idempotencyMismatch();
      const row = await store.runs.get(existing.runId);
      if (row) return row;
    }
  }
  if (await store.runs.get(runId)) throw runExists(runId);
  return undefined;
}

/** The settings key that reserves a caller's run id (reserveRunId) while one start prepares its run. */
const RUN_ID_RESERVED = "run.id_reserved.";
/** A reservation older than this was left by a start that never finished (its process went down mid-start): another start
 *  takes it over. Longer than any start's preparation: a Mode 2 copy of the run's files is cut at 65 s (uploads-archil.ts
 *  PLACE_TIMEOUT_MS), and a refused one's removal tried for 20 s more. */
export const RUN_ID_RESERVATION_STALE_MS = 10 * 60_000;

/** The settings key a cancel of a reserved run id writes (cancelStart): the start that holds the id stops its copy. */
const START_CANCELLED = "run.start_cancelled.";
/** How often a start copying its run's files reads whether its id was cancelled. */
const CANCEL_READ_MS = 1_000;

interface RunIdReservation {
  readonly token: string;
  readonly at: number;
  /** The origin key and fingerprint of the start that holds it, to tell a retry of that start from another. */
  readonly origin: string | null;
  readonly fingerprint: string | null;
  /** The workspace the start's run would be in (its request's, else its agent's; null: none), the only one whose scoped
   *  cancel stops it. Absent on a server older than cancelStart. */
  readonly workspace?: string | null;
}

/** A run id held by the start that prepares its run. */
interface ReservedRunId {
  /** Lets the id go: the start calls it once it ends. */
  release(): Promise<void>;
  /** Whether the id was cancelled while held (cancelStart). */
  cancelled(): Promise<boolean>;
  /** Holds the id until `removal`, of what a refused copy wrote, settles, though the start has answered by then. */
  settling(removal: Promise<void>): void;
}

const isReservation = (value: unknown): value is RunIdReservation =>
  typeof value === "object" && value !== null && typeof (value as RunIdReservation).token === "string" && typeof (value as RunIdReservation).at === "number";

/**
 * Reserves a caller's run id for one start before it prepares anything under the id: the run's held files (uploads.ts
 * hold), its Mode 2 folder (uploads-archil.ts place), its learning name. Each is keyed by the run id, and each start's undo
 * removes all of it, so two starts preparing one id at once would remove each other's. The reservation is one settings row
 * written only when absent (Settings.putIfAbsent, one row across store handles), so one start holds it:
 *   - another start under the same origin key and fingerprint is 409 idempotency_in_progress (retryable), as a second
 *     request under an Idempotency-Key in flight is; under that key with another fingerprint, 409 idempotency_mismatch;
 *     any other, 409 run_exists. None of them prepares anything.
 *   - the holder then reads the run under the id: one made before (its reservation since let go) answers as refusedStart
 *     does (the first create's replay, idempotency_mismatch or run_exists), the reservation let go.
 * A reservation older than RUN_ID_RESERVATION_STALE_MS is taken over (compare-and-set), so a start that died holding one
 * does not keep the id. Answers `{ row }` for a replay, else the reservation (ReservedRunId).
 */
async function reserveRunId(store: Pick<Store, "settings" | "runs" | "runOfOrigin" | "agents">, runId: string, agentId: string, origin: RunOrigin | undefined): Promise<{ readonly row: RunRow } | ReservedRunId> {
  const key = RUN_ID_RESERVED + runId;
  const mine: RunIdReservation = { token: randomUUID(), at: Date.now(), origin: origin?.key ?? null, fingerprint: origin?.fingerprint ?? null, workspace: workspaceNow() ?? (await store.agents.workspace(agentId)) ?? null };
  const saved = await store.settings.putIfAbsent(key, mine);
  const held = isReservation(saved) && saved.token === mine.token;
  if (!held && !(isReservation(saved) && Date.now() - saved.at > RUN_ID_RESERVATION_STALE_MS && (await store.settings.replaceIf(key, saved, mine)))) {
    const row = await refusedStart(store, runId, origin);
    if (row) return { row };
    if (origin && isReservation(saved) && saved.origin === origin.key) {
      if (saved.fingerprint !== (origin.fingerprint ?? null)) throw idempotencyMismatch();
      throw new ApiError("idempotency_in_progress", "the first request with this Idempotency-Key is still in flight", { retry_after_ms: 500 });
    }
    throw runExists(runId);
  }
  const cancelKey = START_CANCELLED + runId;
  const cancelled = async (): Promise<boolean> => {
    const mark = await store.settings.get(cancelKey).catch(() => undefined);
    return isObject(mark) && mark.token === mine.token;
  };
  const letGo = async (): Promise<void> => {
    await store.settings.removeIf(key, mine).catch(() => false);
    await store.settings.removeIf(cancelKey, { token: mine.token }).catch(() => false);
  };
  const removals: Promise<void>[] = [];
  try {
    const row = await refusedStart(store, runId, origin);
    if (row) { await letGo(); return { row }; }
  } catch (error) {
    await letGo();
    throw error;
  }
  return {
    // Let go once the start ends with its run made, or with none made; kept (until it is stale) while that is unknown, so
    // no other start prepares under an id whose run may yet be there.
    release: async () => {
      const settle = async (): Promise<void> => {
        if (await store.runs.get(runId).then(() => true, () => false)) await letGo();
      };
      if (removals.length) void Promise.allSettled(removals).then(settle).catch(() => undefined);
      else await settle();
    },
    cancelled,
    settling: (removal) => void removals.push(removal),
  };
}

/** `deps` with a start's copy of its files (uploads-archil.ts place) stopped, and no run made, once its id is cancelled
 *  (`reserved`, reserveRunId) or its request may start none any more (`still`, StartOptions). Both are read every
 *  CANCEL_READ_MS while the copy runs and once more after it, before the run is written. */
function copyingWith<D extends Pick<StartDeps, "files">>(deps: D, reserved: ReservedRunId | undefined, still: StartOptions["still"]): D {
  const { files } = deps;
  if (!files?.place || (!reserved && !still)) return deps;
  const place = async (runId: string, agentId: string, launch: RunLaunch) => {
    const stop = new AbortController();
    const read = async (): Promise<void> => {
      const refusal = still?.() ?? ((await reserved?.cancelled()) ? new ApiError("agent_not_runnable", "This run was cancelled while its files were being copied, so it was not started.") : undefined);
      if (refusal && !stop.signal.aborted) stop.abort(refusal);
    };
    const timer = setInterval(() => void read(), CANCEL_READ_MS);
    try {
      const placed = await files.place!(runId, agentId, launch, { signal: stop.signal, ...(reserved ? { settling: reserved.settling } : {}) });
      await read();
      if (placed && stop.signal.aborted) {
        await placed.undo().catch(() => undefined);
        throw stop.signal.reason;
      }
      return placed;
    } finally {
      clearInterval(timer);
    }
  };
  return { ...deps, files: { hold: files.hold, release: files.release, place } };
}

/** A cancel of run id `runId`, which has no run: when a start of a run in `workspace` (undefined: an unscoped request, any)
 *  holds the id, it is told to stop copying its files, and makes no run. Answers whether one was told. The cancel
 *  itself is answered as before: there is no run. */
export async function cancelStart(store: Pick<Store, "settings">, runId: string, workspace: string | undefined): Promise<boolean> {
  const saved = await store.settings.get(RUN_ID_RESERVED + runId);
  if (!isReservation(saved) || (workspace !== undefined && saved.workspace !== workspace)) return false;
  const mark = { token: saved.token };
  await store.settings.put(START_CANCELLED + runId, mark);
  // The start ended meanwhile: nothing reads the mark, or removes it.
  const now = await store.settings.get(RUN_ID_RESERVED + runId);
  if (!isReservation(now) || now.token !== saved.token) await store.settings.removeIf(START_CANCELLED + runId, mark);
  return true;
}

/** Starts a run of `entry`'s agent from a create body, as POST /agents/{id}/runs starts it: every check the old start made
 *  before a run started (prepareLaunch), then an INSERT — a queued run and its launch body in one transaction
 *  (store.runs.create), which a runner reads at its claim. No process, no door, no setup file: where the run runs is the
 *  runner's. Under `origin`, a key that already started a run gets that run (the store's one-run-per-key), so a retry never
 *  starts a second. */
/** A start's run: `existing` when it is the agent's live pane a pane start found (Runs.create `pane`, PaneLive), never
 *  a run this start made. */
export type StartedRun = RunRow & { existing?: true };

/** The fields of a pane start that may join the agent's live pane before prepareLaunch (startRun): what a pane command
 *  sends, each about the run a start would make, none naming anything of the caller's that a check guards. */
const JOIN_FIELDS: ReadonlySet<string> = new Set(["input", "pane", "pane_name", "effort", "max_cost_usd"]);

/** The live pane of agent `agentId` a pane start joins: the one named `name`, else the newest (Runs.livePane); one asked
 *  to stop or cancel is none to join. */
async function paneToJoin(store: Store, agentId: string, name: string | undefined): Promise<string | undefined> {
  if (name === undefined) return store.runs.livePane(agentId);
  return (await store.runs.livePanes(agentId)).find((one) => one.name === name && !one.stopping)?.runId;
}

/** Run `runId` is its host's to drive (hostDrivenOf: a server token's start alone): a caller other than a server
 *  token is refused 409 and gets nothing of it, neither a join of the live pane nor a replayed answer naming the run, as it
 *  could not have opened it. A launch that cannot be read now refuses it too, retryably: what it holds is unknown. */
export async function refuseOpenRun(runs: Pick<Store["runs"], "launch">, runId: string): Promise<void> {
  const held = await hostDrivenOf(runs, runId, `Run ${runId}'s launch could not be read just now, so whether its computer has open egress is unknown: send it again.`);
  if (held) throw new ApiError("agent_not_runnable", hostDrivenRefusal[held](runId));
}

/** refuseOpenRun as an upgrade's HTTP status line, for a socket that takes no JSON answer: "409 Conflict" for a run that is
 *  its host's to drive, "503 Service Unavailable" while its launch cannot be read, undefined otherwise. */
export async function openRunStatus(runs: Pick<Store["runs"], "launch">, runId: string): Promise<string | undefined> {
  try {
    await refuseOpenRun(runs, runId);
    return undefined;
  } catch (error) {
    if (error instanceof ApiError && error.code === "agent_not_runnable") return "409 Conflict";
    if (error instanceof ApiError && error.code === "unavailable") return "503 Service Unavailable";
    throw error;
  }
}

/** A replayed answer to a run create (`idempotent-replayed`: a key's kept answer, the run the store started under the key,
 *  or a replay-only read of either) handed to a caller other than a server token: refused when the run it names is its
 *  host's to drive (refuseOpenRun), since under the same key it is a server token's start or join, which this caller could not
 *  have made. Any other answer is the caller's own, and passes. */
export async function refuseReplayedOpenRun(runs: Pick<Store["runs"], "launch">, answer: { body: unknown; headers?: Record<string, string> }): Promise<void> {
  if (answer.headers?.["idempotent-replayed"] !== "true" || !isObject(answer.body) || typeof answer.body.run_id !== "string") return;
  await refuseOpenRun(runs, answer.body.run_id);
}

/** The egress run `runId`'s launch holds: undefined when it holds none, or when the run has no launch kept. A launch that
 *  cannot be read just now, or is kept but does not read as one (a damaged row, or one written by a later server), is never
 *  taken for one without egress: it is a retryable 503 (`unavailable`), `unreadable` its message. So is one whose `egress`
 *  is there but is no value this server reads (egressUnread): readLaunchBody would read it as none, and every check on it
 *  would pass. */
export const heldEgressOf = async (runs: Pick<Store["runs"], "launch">, runId: string, unreadable: string): Promise<RunEgress | undefined> => (await heldLaunchOf(runs, runId, unreadable))?.egress;

/** Why run `runId` is its host's to drive: only a server token starts one with its computer on the open network
 *  (`open_egress`) or on a computer that exists already (`existing_computer`), and so only one messages it, raises it or
 *  opens its computer. Undefined for any other run; a launch that cannot be read as heldEgressOf's. */
export type HostDriven = "open_egress" | "existing_computer";
export async function hostDrivenOf(runs: Pick<Store["runs"], "launch">, runId: string, unreadable: string): Promise<HostDriven | undefined> {
  const launch = await heldLaunchOf(runs, runId, unreadable);
  return launch?.existingComputer ? "existing_computer" : launch?.egress === RUN_EGRESS_OPEN ? "open_egress" : undefined;
}

async function heldLaunchOf(runs: Pick<Store["runs"], "launch">, runId: string, unreadable: string): Promise<RunLaunch | undefined> {
  let kept: { body: unknown };
  try {
    kept = await runs.launch(runId);
  } catch (error) {
    if (error instanceof StoreLaunchMissing) return undefined;
    throw new ApiError("unavailable", unreadable);
  }
  const launch = readLaunchBody(kept.body);
  if (!launch || egressUnread(kept.body)) throw new ApiError("unavailable", unreadable);
  return launch;
}

/** Why a caller other than a server token gets nothing of a run that is its host's to drive. */
const hostDrivenRefusal: Readonly<Record<HostDriven, (runId: string) => string>> = {
  open_egress: (runId) => `Run ${runId}'s computer has open egress, which only this server's token starts, joins or attaches to. Ask its host to open it, or end it and start one held to this server's list.`,
  existing_computer: (runId) => `Run ${runId} works on a computer its host named, so only this server's token drives it. Ask its host to.`,
};

/** Both join paths need a readable launch, even for a server token. A live pane must have one.
 *  Use the same checked snapshot for its CLI, grants, egress and start settings. */
async function heldPane(store: Store, runId: string): Promise<RunLaunch> {
  const unreadable = `The live pane's launch (run ${runId}) could not be read just now to check its egress: start again.`;
  const launch = await heldLaunchOf(store.runs, runId, unreadable);
  if (!launch) throw new ApiError("unavailable", unreadable);
  return launch;
}

function refuseUnaskedOfflinePane(held: RunLaunch, runId: string): void {
  if (held.egress !== RUN_EGRESS_NONE) return;
  throw new ApiError("agent_not_runnable", `The live pane's computer has no network (egress "none"), and this start does not ask for that. Start it with egress "none", or end the pane (run ${runId}) first.`);
}

/** A new start must not pick up another person's connected apps or silently drop its own.
 *  Even matching tool names can have different credentials. A retry by Idempotency-Key already
 *  answered its original run before reaching either live-pane join path. */
function joinablePaneCli(held: RunLaunch, requested?: McpPin): string | undefined {
  if (requested || held.paneMcpPin !== undefined) {
    throw new ApiError("agent_not_runnable", "A new start cannot join the live pane when either start adds MCP grants. End the live pane first, or retry the original start with its Idempotency-Key.");
  }
  return held.pane;
}

/** Live pane `runId` answered to a start of a `cli` pane (`existing`), when it is a session of that CLI and has not ended;
 *  else undefined, for the start to go on as one. */
async function liveOfCli(store: Store, runId: string, cli: string): Promise<StartedRun | undefined> {
  const live = await store.runs.get(runId);
  if (!live || FINAL_STATES.includes(live.state)) return undefined;
  const held = await heldPane(store, runId);
  if (joinablePaneCli(held) !== cli) return undefined;
  // The early join accepts only JOIN_FIELDS, which contain no egress.
  refuseUnaskedOfflinePane(held, runId);
  return { ...live, existing: true };
}

export async function startRun(store: Store, deps: StartDeps, entry: AgentEntry, body: Json, { trigger, origin, from, title, sealed, keys, firing, ownModelKey, learningNeedsCap, fetchGroup, browserSends, person, serverToken, still, labels: own, ownRepo, oneFileSystem, project, mission }: StartOptions = {}): Promise<StartedRun> {
  if (sourceSyncOf(entry.revision?.body)) {
    // Re-delivery of a firing that already admitted a run is not a new start and needs no new project preparation.
    if (origin) {
      const found = await store.runOfOrigin(origin.key);
      const existing = found && found.fingerprint === (origin.fingerprint ?? null) ? await store.runs.get(found.runId) : undefined;
      if (existing?.agentId === entry.agent.id) return existing;
    }
    await reconcileProjectCheckpoints(store, entry.agent.id);
    const current = await getAgent(store, entry.agent.id);
    if (!current) throw new ApiError("not_found", "The agent no longer exists.");
    // The body still pins any explicitly requested revision; refresh the current pointer used by admission's CAS.
    entry = current;
    await requireSavedProject(store, entry.agent.id);
  }
  if ((entry.revision?.body as {cli_learning?:unknown})?.cli_learning) throw new ApiError("agent_not_runnable", "Start the next prompt in your existing CLI session. AgentRun records its learning; it does not launch this connection.");
  if ((entry.revision?.body as {sdk?:unknown})?.sdk) throw new ApiError("agent_not_runnable", "This agent runs in your backend SDK. Start it through its SDK learning wrapper; AgentRun does not launch its tools or credentials.");
  // EXPERIMENTAL: a pane start of an agent whose pane of the same CLI and name (none: its newest live pane) is live
  // answers that pane (as create's PaneLive does below), before any check of a new run's. The live run keeps its own cap, model and runner, so a start's checks
  // (its cap against its harness's first request, the runners' presence) are not its, and a join is never refused by
  // them. A pane of another CLI, or none live, starts as before: create decides under its lock.
  // Only a start that names nothing a check guards joins here: a body of JOIN_FIELDS alone that reads right
  // (runBodyIssues), with no key, seal, trigger or firing handed. Any other (a file, a disk, a repo, a revision, a key the
  // caller hands) goes through prepareLaunch, whose checks of those are never skipped, and joins at create as before.
  // Who may start the agent's runs at all (the caller's token, its workspace, the agent in it, its archive) is checked by
  // the route before this (server.ts needRunnableAgent), and the agent's own checks above still run.
  const joinable = isObject(body) && typeof body.pane === "string" && Object.keys(body).every((field) => JOIN_FIELDS.has(field)) && !keys?.length && !sealed && !trigger && !firing && !from && !ownModelKey && deps.runBodyIssues(body).length === 0;
  const asked = joinable ? (body.pane as string) : undefined;
  const livePane = asked !== undefined ? await paneToJoin(store, entry.agent.id, typeof body.pane_name === "string" ? body.pane_name : undefined) : undefined;
  if (livePane !== undefined && asked !== undefined) {
    const joined = await liveOfCli(store, livePane, asked);
    // A pane whose computer has open egress is joined by a server token's start alone: a caller that could not open it
    // drives no open computer (refuseOpenRun).
    if (joined) {
      if (!serverToken) await refuseOpenRun(store.runs, livePane);
      return joined;
    }
  }
  const { launch: prepared, revision } = await prepareLaunch(deps, entry, body, { ...(trigger ? { trigger } : {}), ...(from ? { from } : {}), ...(title !== undefined ? { title } : {}), ...(keys ? { keys } : {}), ...(ownModelKey ? { ownModelKey } : {}), ...(learningNeedsCap ? { learningNeedsCap } : {}), ...(ownRepo ? { ownRepo } : {}), ...(oneFileSystem !== undefined ? { oneFileSystem } : {}), ...(project ? { project } : {}), ...(mission ? { mission } : {}) });
  const launch: RunLaunch = { ...prepared, ...(browserSends ? { browserSends } : {}), ...(ownRepo && prepared.deviceAnswers ? await asLeadIs(store, own?.[STARTED_BY], prepared) : {}), ...dayAtStart(prepared, revision.kind, person) };
  const target = keyTargetOf(launch, revision);
  keyedOrRefused(deps, target, sealed);
  const runId = (deps.newRunId ?? uuidv7)();
  const reserved = deps.callerRunId ? await reserveRunId(store, runId, entry.agent.id, origin) : undefined;
  if (reserved && "row" in reserved) return reserved.row;
  // A run that asks to learn is named among its agent's that did, whose newest that is there its agent-level reads take
  // the settings of (agent-run-learning.ts), BEFORE it is made: its own settings key, no other start's read or written,
  // so starts never contend. The store writes no settings row in the run's own transaction, so a name that fails to
  // write refuses the start (the error answers, nothing made), never a run its agent reads nothing of. A start that then
  // makes no run of this id removes its own key; a reader passes over a name whose run is not there.
  let named: Awaited<ReturnType<typeof noteRunLearning>> | undefined;
  try {
    named = launch.learning?.settings ? await noteRunLearning(store, entry.agent.id, runId, Date.now()) : undefined;
  } catch (error) {
    // Nothing of the run is written: its id's reservation goes with the refusal.
    await reserved?.release();
    throw error;
  }
  // How many of the agent's panes may be live at once (pane-names.ts): the operator's, held at 1 while every pane mounts
  // the agent's one folder.
  const paneMax = paneMaxOf(deps.planeEnv());
  try {
    const projectLabels = launch.project ? { project_id: launch.project.id } : undefined;
    const baseLabels = labelsOf(body.labels);
    const labels = own || projectLabels ? { ...baseLabels, ...projectLabels, ...own } : baseLabels;
    return await withHeldFiles(store, copyingWith(deps, reserved, still), runId, entry.agent.id, revision, launch, async (launch) => store.runs.create({ id: runId, agentId: entry.agent.id, revisionId: revision.id, expectedCurrent: entry.agent.currentRevision, ...(origin ? { origin } : {}), ...(labels ? { labels } : {}), ...(firing ? { firing } : {}), ...(launch.pane ? { pane: { ...(launch.paneName ? { name: launch.paneName } : {}), max: paneMax } } : {}), ...(fetchGroup !== undefined ? { fetchGroup } : {}) }, await launchRowFor(deps, runId, launch, sealed ? { sealed: sealed(runId, launch, target) } : {})));
  } catch (error) {
    // A used origin key never makes a second run: the store refuses it (StoreConstraint) and writes nothing, so an
    // origin retry lands here too. Its name is taken back only when no run of this id was made (an answer lost after its
    // commit keeps its name).
    if (named && (await store.runs.get(runId).then((row) => row === undefined, () => false))) await named.undo().catch(() => undefined);
    if (error instanceof RevisionMoved) throw new ApiError("precondition_failed", "The agent changed while this run was prepared. Start again using its current setup.");
    // EXPERIMENTAL: the agent has a pane of the name asked (none: its newest) that has not ended. A pane start answers it,
    // as it is now. A start of a pane of another CLI is refused: the live one is not the session it asked for.
    // Its pane asked to stop and not ended (claimed once: a queued one never claimed the store ended for this start): refused
    // until it has, said in a line, the pane still listed. Retryable, unlike the code's other refusals.
    if (error instanceof PaneStopping) throw new ApiError("agent_not_runnable", `This agent's pane (run ${error.runId}) is still stopping: start again once it has ended (agentrun runs get ${error.runId} shows it).`, { retryable: true, details: { reason: "pane_stopping", run_id: error.runId } });
    // Past the agent's maximum of live panes, none of the name asked: refused, naming each live one and how to join it.
    if (error instanceof PaneLimit) {
      const live = (await store.runs.livePanes(entry.agent.id).catch(() => [])).filter((one) => error.runIds.includes(one.runId));
      const panes = live.length ? live : error.runIds.map((runId) => ({ name: "?", runId }));
      throw new ApiError("pane_limit", paneLimitRefusal(error.max, panes), { details: { max_panes: error.max, panes: panes.map((one) => ({ name: one.name, run_id: one.runId })) } });
    }
    if (error instanceof PaneLive) {
      const live = await store.runs.get(error.runId);
      if (live) {
        // An explicit egress must match. An offline pane also requires an explicit request.
        const heldLaunch = await heldPane(store, error.runId);
        if (launch.egress !== undefined && heldLaunch.egress !== launch.egress) {
          const asked = launch.egress === RUN_EGRESS_OPEN ? "open egress" : `egress "${launch.egress}"`;
          throw new ApiError("agent_not_runnable", `The live pane's computer did not record ${asked}, and this start asks for it. End it (run ${error.runId}) before starting a pane with egress "${launch.egress}".`);
        }
        if (!serverToken) await refuseOpenRun(store.runs, error.runId);
        if (launch.egress === undefined) refuseUnaskedOfflinePane(heldLaunch, error.runId);
        const cli = joinablePaneCli(heldLaunch, launch.paneMcpPin);
        if (cli !== launch.pane) throw new ApiError("agent_not_runnable", paneCliRefusal(cli, error.runId, launch.pane));
        // A start's own denies (RunCreate tool_settings) join only a pane that holds them all: the live pane runs as it
        // was started, so one started without them would run the tools this start denies. Held by its own start's denies
        // or its revision's own (the revision it runs, as its gate reads it: runRevision). An unreadable revision holds none.
        if (launch.hostScope && (!heldLaunch.hostScope || canonical(launch.hostScope) !== canonical(heldLaunch.hostScope))) {
          throw new ApiError("agent_not_runnable", "The live pane has a different host scope.");
        }
        if (launch.operatorSystem && launch.operatorSystem !== heldLaunch.operatorSystem) {
          throw new ApiError("agent_not_runnable", "The live pane has different operator instructions. End it before starting a pane with this section.");
        }
        const heldRevision = await store.agents.revision(live.revisionId).catch(() => undefined);
        const missing = deniesNotHeld(launch.toolSettings, heldRevision ? (runRevision(heldRevision, heldLaunch).body as { toolSettings?: unknown }).toolSettings : undefined);
        if (missing.length) throw new ApiError("agent_not_runnable", paneDeniesRefusal(error.runId, missing));
        return { ...live, existing: true };
      }
    }
    // Another writer of the store got here first: under the same origin key and body its run is the one asked for, under
    // another body or with this run's id, the start is refused (refusedStart).
    if (error instanceof StoreConstraint) {
      const row = await refusedStart(store, runId, origin);
      if (row) return row;
    }
    throw error;
  } finally {
    await reserved?.release();
  }
}

/** Run `runId`'s launch row: its body and what its start sealed, with what cuts the files of the run it starts with
 *  (earlier-run.ts carried), so its reads cut them from its first. */
async function launchRowFor(deps: Pick<StartDeps, "earlierRuns">, runId: string, launch: RunLaunch, { sealed }: { readonly sealed?: Uint8Array | null }): Promise<RunLaunchInput> {
  const row = { body: launchBody(launch), ...(sealed ? { sealed } : {}) };
  return launch.filesFromRun ? { ...row, ...(await deps.earlierRuns!.carried(runId, launch.filesFromRun, sealed)) } : row;
}

/** A start with no launch secrets (`sealed`: a trigger's firing, a learning batch's row) whose route goes to the model
 *  gateway, on a server that holds no key for it (run-model-key.ts serverKeyMissing): 422 model_key_required, nothing
 *  written, never a failure at its first model call. A start with them (the API's) is the sealer's to check. `target`:
 *  the run's (run-model-key.ts keyTargetOf). */
function keyedOrRefused(deps: StartDeps, target: ModelKeyTarget, sealed: StartOptions["sealed"]): void {
  if (!sealed && serverKeyMissing(deps.planeEnv(), target)) throw modelKeyRequired(false, deps.planeEnv());
}

/** Writes run `runId` of agent `agentId` with `write`, its files (launch.files) held for it first (StartDeps.files): a
 *  hold that fails part way, a write that fails, or one that answers another run (an origin key's run started before),
 *  lets go of the hold. In Mode 2 they are placed in the run's folder instead (StartDeps.files.place), and the run is
 *  written with the launch that says so; the same failures undo the placing. */
export async function withHeldFiles(store: Pick<Store, "runs">, deps: Pick<StartDeps, "files" | "project">, runId: string, agentId: string, revision: Pick<NewRevision, "id" | "kind" | "body">, launch: RunLaunch, write: (launch: RunLaunch) => Promise<RunRow>): Promise<RunRow> {
  const source = sourceSyncOf(revision.body);
  if (!source) return withUploads(deps, runId, agentId, launch, write);
  if (!deps.project) throw new ApiError("agent_not_runnable", "This project must be prepared before its run can start.");
  const ownership = await deps.project.hold?.({ runId, agentId });
  let projectSettled = false;
  const preparationOwnership = ownership ? { settled: async () => { projectSettled = true; } } : undefined;
  const undos: (() => Promise<void>)[] = [];
  const undo = async (settled = false): Promise<void> => {
    let complete = true;
    for (const release of [...undos].reverse()) try { await release(); } catch { complete = false; }
    if ((settled || projectSettled) && complete) await ownership?.settled();
  };
  let prepared = launch, admitted: (() => Promise<void>) | undefined;
  try {
    const ids = launch.files ?? [];
    if (ids.length && deps.files) {
      const uploaded = await deps.files.place?.(runId, agentId, prepared);
      if (uploaded) { prepared = uploaded.launch; undos.push(() => uploaded.undo()); }
      else { undos.push(() => deps.files!.release(runId)); await deps.files.hold(runId, ids); }
    }
    const placed = await deps.project.place({ runId, agentId, revision, launch: prepared, ...(preparationOwnership ? { hold: preparationOwnership } : {}) });
    if (!placed) throw new ApiError("agent_not_runnable", "This project has no completed placement for its run.");
    undos.push(() => placed.undo());
    admitted = placed.admitted;
    prepared = placed.launch;
    const receipt = sourceProjectOf(prepared.sourceProject);
    if (!receipt || receipt.sourceId !== source.id || receipt.digest !== source.project || receipt.baselineRevision !== revision.id)
      throw new ApiError("agent_not_runnable", "The prepared project does not match this run's pinned revision.");
  } catch (error) { await undo(); throw error; }
  try {
    const row = await write(prepared);
    if (row.id !== runId) await undo(true);
    else { if (ownership) await ownership.settled(); else await admitted?.(); }
    return row;
  } catch (error) {
    // A transport/COMMIT answer can be lost after admission. Never erase a runner's files on that evidence. Even a
    // successful absent-row read does not prove an in-flight commit cannot land later: unknown admissions stay retained.
    let knownAbsent = false;
    try {
      const row = await store.runs.get(runId);
      if (row) {
        const kept = await store.runs.launch(runId);
        if (row.agentId === agentId && row.revisionId === revision.id && kept && canonical(kept.body) === canonical(launchBody(prepared))) { if (ownership) await ownership.settled(); else await admitted?.(); return row; }
      } else knownAbsent = true;
    } catch { /* preserve preparation until the admission can be resolved */ }
    // A refusal the store gave in the run's own transaction (a host start whose firing was released meanwhile: FiringMoved)
    // wrote nothing, so the run never exists and its preparation goes.
    if (knownAbsent && (error instanceof StoreConstraint || error instanceof RevisionMoved || error instanceof AgentDeleting
      || error instanceof AgentPurged || error instanceof AgentArchived || error instanceof ExternalBodyConflict || error instanceof FiringMoved || error instanceof ApiError)) await undo(true);
    throw error;
  }
}

async function withUploads(deps: Pick<StartDeps, "files">, runId: string, agentId: string, launch: RunLaunch, write: (launch: RunLaunch) => Promise<RunRow>): Promise<RunRow> {
  const ids = launch.files ?? [];
  if (!ids.length || !deps.files) return await write(launch);
  const placed = await deps.files.place?.(runId, agentId, launch);
  if (placed) {
    try {
      const row = await write(placed.launch);
      if (row.id !== runId) await placed.undo();
      return row;
    } catch (error) {
      await placed.undo().catch(() => undefined);
      throw error;
    }
  }
  try {
    await deps.files.hold(runId, ids);
    const row = await write(launch);
    if (row.id !== runId) await deps.files.release(runId);
    return row;
  } catch (error) {
    await deps.files.release(runId).catch(() => undefined);
    throw error;
  }
}

/** An agent given inline (POST /runs): its reference in its source with the version, its name and description, and the
 *  revision its checked definition makes (agents-store makeRevision), not yet stored. */
export interface InlineAgent {
  readonly external: ExternalRef & { readonly version: string };
  readonly name: string;
  readonly description: string | null;
  readonly revision: NewRevision & { readonly note?: string };
  /** The revision its version already has here (Agents.externalRevision), when this is not the version's first run: the
   *  run starts on it, as a run of a stored agent starts on its revision. */
  readonly stored?: RevisionRow;
}

const missingInlineAgent = (): ApiError => new ApiError("not_found", "no agent for this external reference");

/** Check before reading a version on the request and again before preparing the launch, in case a first start raced it. */
/** `workspace`: the one the agent must be in (null: none, a held computer's shared agent); undefined, any. */
export async function inlineAgentOf(store: Pick<Store, "agents">, ref: string, workspace?: string | null) {
  const mapped = await store.agents.byExternal(ref);
  if (mapped && workspace !== undefined && ((await store.agents.workspace(mapped.id)) ?? null) !== workspace) throw missingInlineAgent();
  return mapped;
}

/** 409 external_body_conflict: a version that already ran here, given with a different definition. */
const bodyConflict = ({ source, kind, id, version }: InlineAgent["external"]): ApiError =>
  new ApiError("external_body_conflict", `${source} ${kind} ${id} version ${version} already ran here with a different definition. A version's definition never changes here: publish a new version and run that.`, { details: { external: { source, kind, id, version } } });

/** Starts a run of an agent given inline, as POST /agents/{id}/runs starts a run of a stored one: the same checks over the
 *  revision the definition makes (prepareLaunch), then ONE transaction (store.runs.createInline) that writes the agent on
 *  its reference's first run and the revision on its version's first run, or reads them, then the run and its launch. The
 *  agent already mapped to the reference is the run's (its id, its learning), so a run of a later version learns from the
 *  earlier ones. A different definition under a version already run is 409 external_body_conflict, nothing written; under
 *  `origin`, a key that already started a run gets that run, as startRun's. */
export async function startInline(store: Pick<Store, "runs" | "runOfOrigin" | "agents" | "settings">, deps: StartDeps, inline: InlineAgent, body: Json, options: Pick<StartOptions, "origin" | "sealed" | "keys" | "fetchGroup" | "browserSends" | "person" | "agentless" | "workspace" | "still"> = {}): Promise<RunRow> {
  const ref = externalKey(inline.external);
  // A reference's first starts that overlap, on any server of the store, share one agent id: each prepares its launch, and
  // in Mode 2 places its files (uploads-archil.ts place), under the id the agent is written with, whichever start's
  // transaction writes it (createInline writes the agent once per reference and reads it back). They run at once; none
  // waits on another.
  // A reference whose folder an import already copied (workspace/disk-import.ts) is made under the id it copied to.
  const imported = await importedAgentId(store.settings, ref, options.agentless ? null : options.workspace);
  const agentWorkspace = options.agentless ? null : options.workspace;
  const key = firstAgentKey(ref, agentWorkspace);
  const fresh = { agentId: imported ?? uuidv7() };
  let taken: Json | undefined;
  /** The agent's id when the store has none for the reference: undefined once another start has written the agent. */
  const firstId = async (): Promise<string | undefined> => {
    if (imported) return imported;
    taken = await store.settings.putIfAbsent(key, fresh) as Json;
    // A start that wrote the agent lets the id go after it, so an id taken since is told by the agent there.
    return (await inlineAgentOf(store, ref, agentWorkspace)) ? undefined : String(taken.agentId);
  };
  let written = false;
  try {
    const row = await startInlineOnce(store, deps, inline, body, options, firstId);
    written = true;
    return row;
  } finally {
    // A first start that failed keeps the id for its reference: what it made under it (in Mode 2, the agent's disk, made
    // before the agent is written) is found again by the next start, never made anew. Once a start is written, the
    // reference maps to its agent and the id is let go.
    if (taken && written) await store.settings.removeIf(key, taken).catch(() => undefined);
  }
}

/** The setting that holds the agent id the first starts of reference `ref` in `workspace` share (startInline). */
export const firstAgentKey = (ref: string, workspace: string | null | undefined): string => `inline.agent.${createHash("sha256").update(JSON.stringify([ref, workspace ?? null])).digest("hex")}`;

async function startInlineOnce(store: Pick<Store, "runs" | "runOfOrigin" | "agents" | "settings">, deps: StartDeps, inline: InlineAgent, body: Json, { origin, sealed, keys, ownModelKey, fetchGroup, browserSends, person, agentless, workspace, still }: Pick<StartOptions, "origin" | "sealed" | "keys" | "ownModelKey" | "fetchGroup" | "browserSends" | "person" | "agentless" | "workspace" | "still">, firstId: () => Promise<string | undefined>): Promise<RunRow> {
  const { external, revision, stored: storedRevision } = inline;
  const ref = externalKey(external);
  // A version's body never changes here: a different one is refused before anything else is read or written.
  if (storedRevision && canonical(storedRevision.body) !== canonical(revision.body)) throw bodyConflict(external);
  const agentWorkspace = agentless ? null : workspace;
  let mapped = await inlineAgentOf(store, ref, agentWorkspace);
  const newAgentId = mapped ? undefined : await firstId();
  if (!mapped && newAgentId === undefined) mapped = await inlineAgentOf(store, ref, agentWorkspace);
  const stored = mapped ? await getAgent(store, mapped.id) : null;
  // Another system's agent is archived only by its delete (its archive route is refused): it starts nothing more, before
  // anything is prepared. The store refuses it again in the run's own transaction (AgentDeleting), for a delete since.
  if (stored?.agent.archivedAt) throw new AgentDeleting(stored.agent.id);
  // A version's first run brings the agent's name and description up to it, in the start's own transaction (createInline),
  // so its launch is prepared under them: a workflow run's title names the version it runs. A run of a version already
  // stored keeps the agent's as they are, as a run of any agent's earlier revision does.
  const firstOfVersion = !stored || !(await store.agents.hasExternalVersion(stored.agent.id, external.version));
  const entry: AgentEntry = stored
    ? firstOfVersion ? { ...stored, agent: { ...stored.agent, name: inline.name, description: inline.description } } : stored
    : {
        agent: { id: newAgentId!, name: inline.name, description: inline.description, currentRevision: null, createdAt: Date.now(), archivedAt: null, externalRef: ref, purgedAt: null },
        revision: null, version: 0, revisions: 0, sizes: new Map(),
      };
  // A store revision is the revision the run path reads as a pi Revision (its body is the revision body), as pinnedOf hands
  // one across.
  const { launch: prepared } = await prepareLaunch(deps, entry, body, { revision: (storedRevision ?? revision) as unknown as Revision, ...(keys ? { keys } : {}), ...(ownModelKey ? { ownModelKey } : {}), ...(agentless ? { agentless } : {}) });
  const launch: RunLaunch = { ...prepared, ...(browserSends ? { browserSends } : {}), ...dayAtStart(prepared, (storedRevision ?? revision).kind, person) };
  // A pane mounts its agent's one workspace, held by one live pane at a time (Runs.create `pane`, PaneLive): an inline
  // agent's start takes no such hold, so two of its panes would share one checkout. A pane starts on a saved agent.
  if (launch.pane) throw invalid([{ field: "pane", reason: "not_an_option", message: "a pane starts on a saved agent (POST /agents/{agent_id}/runs): an inline agent's run is no pane." }]);
  const target = keyTargetOf(launch, storedRevision ?? revision);
  keyedOrRefused(deps, target, sealed);
  const runId = (deps.newRunId ?? uuidv7)();
  const reserved = deps.callerRunId ? await reserveRunId(store, runId, entry.agent.id, origin) : undefined;
  if (reserved && "row" in reserved) return reserved.row;
  const baseLabels = labelsOf(body.labels);
  const labels = launch.project ? { ...baseLabels, project_id: launch.project.id } : baseLabels;
  try {
    return await withHeldFiles(store, copyingWith(deps, reserved, still), runId, entry.agent.id, revision, launch, async (launch) => store.runs.createInline({
      agent: { id: entry.agent.id, name: inline.name, description: inline.description, ref, ...(agentWorkspace !== undefined ? { workspace: agentWorkspace } : {}) },
      revision: { id: revision.id, version: external.version, kind: revision.kind, body: revision.body, skills: revision.skills, ...(revision.note !== undefined ? { note: revision.note } : {}), ...(revision.mcpPin !== undefined ? { mcpPin: revision.mcpPin } : {}), ...(revision.monidPin !== undefined ? { monidPin: revision.monidPin } : {}) },
      run: { id: runId, ...(origin ? { origin } : {}), ...(labels ? { labels } : {}), ...(fetchGroup !== undefined ? { fetchGroup } : {}), ...(workspace !== undefined ? { workspace } : {}) },
      launch: await launchRowFor(deps, runId, launch, sealed ? { sealed: sealed(runId, launch, target) } : {}),
    }));
  } catch (error) {
    if (error instanceof ExternalWorkspaceConflict) throw missingInlineAgent();
    if (error instanceof ExternalBodyConflict) throw bodyConflict(external);
    if (error instanceof StoreConstraint) {
      const row = await refusedStart(store, runId, origin);
      if (row) return row;
    }
    throw error;
  } finally {
    await reserved?.release();
  }
}

/** What a worker of run `lead` is offered, of what its own start would be (`worker`): its lead reads what it answers, so
 *  nothing that stays with a run unless the lead was offered it too, and with the word on files where either's outlast it.
 *  A lead that does not read was offered none. */
async function asLeadIs(store: Store, lead: string | undefined, { deviceAnswers = [], toldAnswers = [] }: RunLaunch): Promise<Pick<RunLaunch, "deviceAnswers" | "toldAnswers">> {
  const leads = lead === undefined ? undefined : await store.runs.launch(lead).then((one) => readLaunchBody(one.body), () => undefined);
  const plain = (offer: Offer): boolean => !stays(offer) || leads?.deviceAnswers?.includes(offer) === true;
  return {
    deviceAnswers: deviceAnswers.filter(plain),
    toldAnswers: deviceKindsOf([...deviceAnswers, ...toldAnswers]).filter((kind) => stays(kind) && (toldAnswers.includes(kind) ? plain(kind) || leads?.toldAnswers?.includes(kind) : leads?.toldAnswers?.includes(kind))),
  };
}

/** Whether a run of `revision` leads a team, and `bounds` are not the usual numbers, which no launch needs to say. */
const leadsOtherThanUsual = (revision: Revision, { open, starts }: TeamBounds): boolean => {
  const body = revision.body as { tools?: string[]; toolSettings?: unknown };
  return (open !== TEAM_USUAL.open || starts !== TEAM_USUAL.starts) && body.tools?.includes(TEAM_TOOL) === true && teamListOf(body.toolSettings).length > 0;
};

/** Why a start that would be given the workspace's whole disk is refused, naming the computer that can't mount it. */
const wholeDiskRefusal = (computer: { readonly kind: string; readonly provider?: string }, existing: boolean): string =>
  `This run can't have the whole workspace's disk: ${existing ? "its computer, which was there before the run," : computer.kind === "none" ? "the runner, where this agent's runs work with no computer of their own," : `its computer (a ${computer.provider} ${computer.kind})`} can't mount it.`;

/** A run's launch from its create body, with every check the old start made before a run started, in the same order and
 *  words: the body's fields, the revision it pins, the input against its schema, the cap rules, the plane this host
 *  resolves, whether the revision can run here; then its title, plane, model and learning start. Nothing is written: the
 *  caller INSERTs the run with it (startRun; an inline agent's run, which writes its agent and revision in the same
 *  transaction). `revision`: the revision the run starts on, given (an inline agent's, not yet stored), in place of the
 *  one the body pins or the agent's current (deps.pinnedOf). */
export async function prepareLaunch(deps: StartDeps, entry: AgentEntry, body: Json, { trigger, from, title: given, revision: onRevision, keys, ownModelKey, learningNeedsCap, ownRepo, oneFileSystem, agentless: internal, project: givenProject, mission }: Omit<StartOptions, "origin"> & { readonly revision?: Revision } = {}): Promise<{ launch: RunLaunch; revision: Revision }> {
  const pinnedOf = onRevision ? async () => ({ revision: onRevision, version: entry.version }) : () => deps.pinnedOf(entry, body);
  const issues = deps.runBodyIssues(body);
  if (issues.length) {
    // Told from the revision the run would start on (a pinned one, else the current), once it reads as one: a pin that is
    // malformed or names no revision gets the refusal alone, no hint.
    const on = issues.some((issue) => issue.field === "revision") ? undefined : await pinnedOf();
    throw deps.told(invalid(on ? await deps.explainRun(issues, body, on.revision) : issues));
  }
  if (body.quote_id !== undefined) throw unsupported("quotes", "This server has no billing, so it takes no quotes.");
  // A learning object (`learning: {settings}`) is the direct run create's alone: a trigger's run learns as its revision
  // says, and a workflow's learns nothing. Refused at `learning` before anything is made, never dropped after a 202.
  if (isObject(body.learning) && trigger) throw invalid([triggerLearningIssue()]);
  // Each a ready file, before anything starts: checked ready here, then named in the launch (in order) for the runner to
  // copy into the run's work/inputs/ at its claim.
  const fileIds = Array.isArray(body.file_ids) ? (body.file_ids as string[]) : [];
  const pinned = await pinnedOf();
  if (!pinned) throw invalid([{ field: "revision", reason: "not_an_option", message: typeof body.revision === "string" ? `${body.revision} is not a revision of the agent ${entry.agent.id}` : `the agent ${entry.agent.id} has no current revision` }]);
  const { revision } = pinned;
  const heldUsage = internal && !("media" in internal) ? internal.heldUsage : undefined;
  const hostScope = heldUsage?.hostScope ?? hostScopeOf(body.host_scope);
  if (body.host_scope !== undefined && !hostScope) {
    throw invalid([{ field: "host_scope", reason: "wrong_type", message: "Send only source and kind names, an id (1–255 characters) and a text version (1–128 characters)." }]);
  }
  const mediaProgram = mediaLaunch(body.media_program);
  // A server-built media program has structured input, and still needs an ordinary paid run.
  // Unlike a held computer it still needs a workspace and a paid gateway route.
  const inlineMedia = internal && "media" in internal;
  if (inlineMedia && !mediaProgram) throw new Error("A media start requires a program.");
  const agentless = internal && !("media" in internal) ? internal : undefined;
  if (body.media_program !== undefined && (!mediaProgram || revision.kind !== "agentic" || nativeOf(revision.body) ||
      trigger || body.learning !== undefined || body.pane !== undefined || body.hold !== undefined || body.tool_quotas !== undefined ||
      !(revision.body as { tools?: string[] }).tools?.includes("fal"))) {
    throw invalid([{ field: "media_program", reason: "not_allowed", message: "Use a media program on an agentic revision with the built-in fal tool and no other execution mode." }]);
  }
  if (isObject(body.learning) && revision.kind !== "agentic") throw invalid([workflowLearningIssue()]);
  const native = nativeOf(revision.body);
  if (native && !nativeOf(entry.revision?.body)?.connected) throw new ApiError("agent_not_runnable", "This native connection is disconnected. Reconnect its source project before starting any revision.");
  if (native && nativeRunOverrides(body).length) throw new ApiError("input_invalid", NATIVE_RUN_OVERRIDES_UNSUPPORTED);
  // A native job's tool calls are its source's own, past this server's gate: its quotas could be kept by nothing.
  if (native && body.tool_quotas !== undefined) throw invalid([{ field: "tool_quotas", reason: "not_allowed", message: "A native job's tool calls are made by its source, which this server's gate does not hold, so it takes no tool_quotas.", fix: "Remove tool_quotas." }]);
  // Its source's own session runs it, on its own machine: no computer of this server's, so no network to open. Nor has a
  // workflow run a computer (runner/workflow-spec.ts).
  if (native && body.egress !== undefined) throw invalid([{ field: "egress", reason: "not_allowed", message: "A native job runs in its source's own session, on its machine, with no computer of this server's, so it takes no egress.", fix: "Remove egress." }]);
  if (revision.kind === "workflow" && body.egress !== undefined) throw invalid([{ field: "egress", reason: "not_allowed", message: "A workflow run has no computer, so it takes no egress: egress is the network of an agent's run's computer.", fix: "Remove egress." }]);
  // Nor its own denies: they would be kept by nothing.
  if (native && runToolSettingsOf(body.tool_settings) !== undefined) throw invalid([{ field: "tool_settings", reason: "not_allowed", message: "A native job's tool calls are made by its source, which this server's gate does not hold, so it takes no tool_settings.", fix: "Remove tool_settings." }]);
  if (fileIds.length) await deps.readyFiles(fileIds);
  const projectId = givenProject?.id ?? (typeof body.project_id === "string" ? body.project_id : undefined);
  const resolvedProject = givenProject ?? (projectId !== undefined ? await deps.projectOf?.(projectId) : undefined);
  if (projectId !== undefined && !resolvedProject) throw new ApiError("not_found", `no project ${projectId}`);
  const rbody = revision.body as StartBody;
  const input = body.input as Json;
  const wrong = inlineMedia
    ? inputIssues(input, { type: "object", properties: { content: { type: "string" } } })
    : await deps.inputIssuesOf(revision, input);
  if (wrong.length) throw deps.told(invalid(await deps.explainRun(wrong, body, revision)));
  // The run's place: where its computer is when its revision says neither a computer nor a place (the claim reads it from
  // the launch: workspace/computer-for-claim.ts settingOf).
  // On a computer that exists already (RunCreate `computer`): there, whatever its agent's definition says.
  const machine = existingMachineOf(body.computer);
  const existing = machine && await deps.existingMachine(machine);
  if (existing) refuseForExisting(revision, { ...(body.repo !== undefined ? { repo: String(body.repo) } : {}), ...(body.github === "operator" ? { github: "operator" } : {}), ...(body.hold === true ? { hold: { minutes: 0 } } : {}), ...(body.pane !== undefined ? { pane: body.pane as AttachCli } : {}) }, body);
  const place: Place = existing ? { mode: "sandbox", box: existing.provider } : resolvePlace(rbody.place as Place | undefined, await deps.fallbackPlace(revision.kind, revision.kind === "agentic" ? (rbody.tools ?? []) : []));
  // A run a caller starts with an input that says nothing and no file has no message to work on (blankInputIssue): refused
  // before anything is held or launched. A trigger's firing adds its own line to its content, and a pane, or a run whose
  // session takes a TUI (attach-clis.ts runAttachCliOf: a codex or claude-agent run, a pi run on a sandbox; its first turn
  // is its first client's message, runner/codex-run-front.ts), is a session a person types into; a native job on one of
  // those harnesses is not (its source's own session runs it, native-loop, with no front a terminal attaches to). A
  // server-built media run already has its program, so even an empty input object is useful.
  const typedInto = body.pane !== undefined || (!native && runAttachCliOf(harnessOfBody(revision.body as { harness?: string }), revision.body, place, existing !== undefined) !== undefined);
  const blank = !inlineMedia && revision.kind === "agentic" && trigger === undefined && !typedInto && fileIds.length === 0 ? blankInputIssue(input) : undefined;
  if (blank) throw deps.told(invalid([blank]));
  // The tool keys the run carries (run-keys.ts), by name: each one a tool of its revision reads, or its template declared.
  const carried = keys ?? [];
  const undeclared = carried.length ? undeclaredKeys(carried, await declaredKeys(revision)) : [];
  if (undeclared.length) throw invalid(undeclared);
  // The run's own cap, else the agent's default: the caller chose its own.
  // Its budgets, when it names them, split that cap: without a max_cost_usd of its own, the cap is their sum (capOfBody).
  const protectedTurn = !!hostScope && deps.runFeatures?.turn_budget_v1 === true;
  const turnRates = turnRatesOf(body.turn_rates);
  if (protectedTurn && !heldUsage) {
    if (!turnRates) throw invalid([{ field: "turn_rates", reason: body.turn_rates === undefined ? "missing" : "wrong_type",
      message: "Send a nonempty map of positive, finite turn rates." }]);
  } else if (body.turn_rates !== undefined) {
    throw invalid([{ field: "turn_rates", reason: "not_allowed", message: "Turn rates require a protected turn." }]);
  }
  if (native && protectedTurn) throw new ApiError("agent_not_runnable", "Native connections cannot enforce turn budgets.");
  const cap = protectedTurn ? turnLaunchCap(body, rbody.maxCostUsd) : capOfBody(body) ?? rbody.maxCostUsd;
  // A learning object with no cap of its own learns under its turn's guard, or not at all (routes/run-create.ts).
  if (learningNeedsCap && !protectedTurn) throw new ApiError("learning_needs_cap", RUN_LEARNING_NEEDS_CAP);
  if (mediaProgram) {
    if (!ownModelKey || (cap === undefined && !protectedTurn)) {
      throw invalid([{ field: "media_program", reason: "not_allowed", message: "A media program requires a run key and a spending cap." }]);
    }
    if (!await deps.mediaReady?.()) throw new ApiError("unavailable", "Media programs require live runners on this build with a working script jail.");
  }
  const limits = runLimitsOf(body.limits);
  // The run's tool quotas (tool-quotas.ts), checked with the body's fields (runBodyIssues): kept in its launch for its gate.
  const toolQuotas = toolQuotasOf(body.tool_quotas);
  // The run's own denies (run-tool-settings.ts), checked with the body's fields: kept in its launch, and read from here on
  // as if its definition denied each (default-tools.ts runRevision), never written into the definition.
  const runSettings = runToolSettingsOf(body.tool_settings);
  // A run no runner here can claim is never taken to wait for good: refused in the runners' words, once the request reads
  // right and before anything is pinned or made for it (runner/presence.ts).
  const refused = await deps.runnersRefused?.();
  if (refused !== undefined) throw new ApiError("runner_refused", refused);
  // Nor one a runner of an earlier build would claim and fail for good, for a harness its build does not run: refused for
  // now, retryable, while such a runner is there (a deploy that rolls the server before its runners).
  const harness = harnessOfBody(revision.body);
  const behind = await deps.harnessBehind?.(harness);
  if (behind !== undefined) throw new ApiError("unavailable", behind, { retry_after_ms: PRESENCE_RENEW_MS });
  await deps.refuseSharedUser?.(harness);
  // Nor one whose own denies a runner of an earlier build would read the launch without, running the tools they deny.
  if (runSettings) await deps.refuseRunToolDenies?.();
  if (body.on_model_key_spent === "wait") await deps.refuseRunKeyWait?.();
  // A held computer (computer-held.ts): only one that speaks the protocol, its kind as the claim reads it (the
  // revision's computer, else its place's). Read before the run's check, which defers a held run's model refusal.
  const setting = (existing ? undefined : settingOfDefinition(rbody as { computer?: unknown; place?: unknown })?.computer) ?? computerOfPlace(place);
  // Nor has an agent whose computer resolves to none (its definition's, else its place's): egress "open" opens a
  // computer's network, and its claim makes none.
  if (body.egress === RUN_EGRESS_OPEN && setting.kind === "none") throw invalid([{ field: "egress", reason: "not_allowed", message: "This agent's run has no computer (its computer resolves to none), so egress opens nothing: egress opens the run's computer's network.", fix: "Remove egress, or give the agent a computer." }]);
  // A run with no network is refused where it can't be held to that, never started on the list (its claim asks again).
  if (body.egress === RUN_EGRESS_NONE) {
    const why = deps.noNetworkRefusal ? await deps.noNetworkRefusal(setting, harness) : "This server can't start a run with no network (egress \"none\").";
    if (why !== undefined) throw invalid([{ field: "egress", reason: "not_allowed", message: why }]);
  }
  const hold = holdOf(body, setting.kind);
  // A held computer's later attempt keeps the network rule its start began with, or a stricter one.
  const began = agentless?.startedWith;
  const boxAllow = began === undefined ? deps.boxAllow : boxAllowBoth(began.boxAllow, deps.boxAllow ?? began.boxAllow);
  const boxRule = {
    ...(boxAllow !== undefined ? { boxAllow } : {}),
    ...(deps.boxAllowSet || began?.set ? { boxAllowSet: true as const } : {}),
  };
  const heldNetwork = agentless && setting.kind !== "none" ? deps.heldNetwork?.(setting.kind, setting.provider, boxRule) : undefined;
  if (hold !== undefined && "field" in hold) throw invalid([hold]);
  // A workflow's loop opens no held computer and takes no start or release: its run holds nothing.
  if (hold !== undefined && revision.kind === "workflow") throw invalid([{ field: "hold", reason: "not_an_option", message: "hold is for an agent's run: a workflow run does not hold its computer for its owner." }]);
  // A computer held with no agent (POST /v2/computers/held's own create) holds its computer: never one that holds none.
  if (agentless && hold === undefined) throw new Error("a computer held with no agent is created with hold: true");
  // A pane (attach-clis.ts): an agent's run whose computer is a sandbox, every command of its session run there.
  const pane = paneOf(body, setting.kind);
  if (pane !== undefined && typeof pane !== "string") throw invalid([pane]);
  if (pane !== undefined && revision.kind === "workflow") throw invalid([{ field: "pane", reason: "not_an_option", message: "pane is for an agent's run: a workflow run is no CLI session." }]);
  // An earlier run's whole folder to start with (RunCreate `files_from_run`, earlier-run.ts): for an agent's run in a folder
  // of its own, which its claim puts it in.
  const ownFolder = revision.kind === "agentic" && !native && !internal && !mediaProgram && !trigger && !existing && pane === undefined && !sourceSyncOf(revision.body);
  if (body.files_from_run !== undefined && (!ownFolder || !deps.earlierRuns)) {
    throw invalid([{ field: "files_from_run", reason: "not_allowed", message: "An earlier run's files go to an agent's run in a folder of its own: not a pane's, a workflow's, a native agent's, a media program's, a trigger's, one on a computer that exists already, nor a synced project's.", fix: "Remove files_from_run." }]);
  }
  const filesFromRun = body.files_from_run !== undefined ? await deps.earlierRuns!.named(entry.agent.id, body.files_from_run as string) : undefined;
  const paneMcpPin = pane && body.mcp_grants !== undefined ? await deps.pinPaneMcp(revision, entry.agent.id, body.mcp_grants) : undefined;
  const runToolsGiven = { ...(runSettings ? { toolSettings: runSettings } : {}), ...(paneMcpPin ? { paneMcpPin } : {}) };
  const asRun = (one: Revision): Revision => runRevision(one, runToolsGiven);
  // Checked as pinned: an earlier revision with no pin is pinned now, once (StartDeps.pinFirst); one that could not be, as
  // its server could not be listed, is refused with the rest (runnable). A held run kept from running by its model alone
  // is not refused: those words ride its hold, for its start to answer (computer-held.ts).
  // A run whose model budget (its cap, and no more than its own model key holds under its limits) cannot pay for one of its
  // harness's requests at the least output it is sent with: refused at its start, never at its first step.
  // On a run with rates, at its provider's rate, on the server's keys as on its own.
  // A computer held with no agent sends no model request: its cap holds its computer's time alone.
  const short = cap !== undefined && revision.kind === "agentic" && !agentless && !mediaProgram ? await deps.shareShort?.(revision, cap, ownModelKey ? limits : undefined, input, rateOfLimits(limits), pane) : undefined;
  // Its details name the refusal (MODEL_BUDGET_SHORT) and its figures as numbers, so a caller says what to change in
  // its own words without reading these.
  if (short !== undefined) {
    const details = { reason: MODEL_BUDGET_SHORT, model_budget_usd: short.modelUsd, least_usd: short.leastUsd };
    throw new ApiError("input_invalid", short.message, { fields: [{ field: body.limits === undefined ? "max_cost_usd" : "limits", reason: "invalid", message: short.message }], details });
  }
  // The readiness check needs the same disk as the claim. Checking an explicit disk with Archil
  // and binding it to this workspace still wait until the run has passed its other checks.
  const named = isObject(body.archil_disk) && typeof body.archil_disk.disk_id === "string" ? body.archil_disk.disk_id : undefined;
  const pinWorkspace = deps.archilRegions && pane !== undefined && !agentless;
  const workspaceDisk = pinWorkspace ? await deps.paneDiskOf?.(entry.agent.id) : undefined;
  // A computer held with no agent is checked as one that holds no run's folder (computer-held.ts NO_AGENT).
  const checked = await deps.runnable(asRun(deps.pinFirst ? await deps.pinFirst(revision, entry.agent.id) : revision), place, { capped: cap !== undefined, carried, held: hold !== undefined, ...(inlineMedia ? { mediaOnly: true } : {}), ...(modelAccessOf(body.model_access) ? { hostLogin: true } : {}), ...(agentless ? { noFolder: true } : {}), agent: entry.agent.id, ...(pane !== undefined ? { pane } : {}), ...(existing ? { existing: existing.provider } : {}), ...(workspaceDisk ? { diskRegion: workspaceDisk.region } : {}), ...(named !== undefined ? { namedDisk: named } : {}) });
  // The title shows on the run's page, the runs list and Mission Control: built from its input as shown, each held value
  // redacted before a long one is cut (a cut key could no longer be found). Read whole first (redactedOutputWhole): an input
  // a held value is split across two fields of is "[redacted]", so a workflow's title is made of none of it. Only that
  // title reads it: an agent's is its first message, cut below, and a whole read of a long input takes a second.
  const shown = given === undefined && revision.kind === "workflow" ? redactedOutputWhole(input, deps.serverSecrets()) : undefined;
  // A starter's title (a trigger's "<Source> <name>") is shown words too: cut as the input is, then as every title is below.
  const title = given !== undefined ? String(redactedOutput(given, deps.serverSecrets())) : revision.kind === "workflow" ? deps.workflowTitle(entry.agent.name || entry.agent.id, isObject(shown) ? shown : {}) : typeof input.content === "string" ? input.content : (Object.values(input).find((v): v is string => typeof v === "string") ?? JSON.stringify(input));
  // Its tools' providers, resolved before the run exists (tool-plane.ts) and kept in its launch body, so a claim reads them
  // back, never the settings of that moment. (The old start wrote them to serve.json; now they ride the launch row.) A key
  // the run carries resolves a tool as one the host holds would.
  // A pane offers the server's own web_search and web_fetch whatever its agent grants (runner/pane-mcp.ts), so its plane
  // resolves them as a run granted them would.
  // The tools it gets by default (default-tools.ts: the browser), decided here once, in the place the run's check above
  // was made in, on the same keys and settings as its plane, and kept in its launch: each is granted where an explicit
  // grant would run, else left out with why, never refused. A native run's tools are its source's, a pane's its CLI's, and
  // a computer held with no agent runs none: none of them gets any.
  const planeEnv = withCarried(deps.planeEnv(), carried);
  const defaults = native || pane !== undefined || internal ? undefined : defaultTools(planeEnv, revision, place, deps.toolSettings(), { capped: cap !== undefined, ...(runSettings ? { runSettings } : {}), ...(existing ? { existing: true as const } : {}) });
  const own = await toolingOf(asRun(revision));
  // A tool it names that its check above left out (runnable.ts Blocker.leftOut, a pane's too) is left out as a default
  // is: an agent's run is never granted it. A workflow's model nodes keep it on their plane, and each call of it answers
  // why it does not run here (default-tools.ts runRevision).
  const modelRefused = checked?.refused;
  const leftOut = [...(defaults?.leftOut ?? []), ...(checked?.leftOut ?? [])];
  const granted = revision.kind === "agentic" && (defaults?.granted.length || leftOut.length) ? { ...own, tools: runTools(own.tools, { defaultTools: defaults?.granted ?? [], toolsLeftOut: leftOut }) } : own;
  const tooling = pane !== undefined ? { ...granted, tools: [...new Set([...granted.tools, ...WEB_TOOLS])] } : granted;
  const plane: Plane = tooling ? planeFor(planeEnv, tooling, deps.toolSettings(), { capped: cap !== undefined, run: true, hostLogin: body.model_access !== undefined }) : {};
  // The run's model, resolved once, at start (the runner reads launch.model only). None for a held run whose model was
  // refused: resolving it would throw those words, and its claim takes the stand-in on its revision's model (computer-held.ts).
  // A computer held with no agent has no model to resolve either.
  // On its host's ChatGPT or OpenCode Go login its model is the one its agent names, read from that name alone (planModelNamed): this
  // server's keys, gateway and own ChatGPT sign-in choose none for it.
  const modelAccess = modelAccessOf(body.model_access);
  const model = modelRefused || internal ? undefined : modelAccess && modelAccess.provider !== "claude" ? planModelNamed(modelAccess.provider, rbody.model) : await deps.modelOf(entry, revision, pane);
  // The run's Archil disk, chosen now and kept in its launch (run-launch.ts archilDisk): the one the body names (a disk per
  // customer), else its agent's when it has one; with neither, its claim makes the agent's.
  if (named !== undefined && !deps.launchDiskOf) throw invalid([{ field: "archil_disk", reason: "not_allowed", message: "This server keeps no run on an Archil disk." }]);
  // A computer held with no agent keeps no run's folder, so it is on no disk.
  // Pin a pane's workspace disk before placing any files. A disk named explicitly still goes
  // through the caller's scope and availability checks and must match the workspace's disk.
  const chosen = !agentless && (named !== undefined || !workspaceDisk) ? await deps.launchDiskOf?.(entry.agent.id, named, workspaceDisk) : undefined;
  if (pane !== undefined && chosen?.kind === "launch") {
    // With a single account, only a named disk needs the workspace check. Keep the launch as named.
    const required = pinWorkspace ? workspaceDisk : await deps.paneDiskOf?.(entry.agent.id);
    if (required && required.diskId !== chosen.diskId) throw invalid([{ field: "archil_disk", reason: "not_an_option", message: paneDiskRefusal(chosen.diskId, required.diskId), fix: "Remove archil_disk." }]);
  }
  const archilDisk: LaunchDisk | undefined = workspaceDisk ? { kind: "workspace", diskId: workspaceDisk.diskId, region: workspaceDisk.region } : chosen;
  // The run's learning start, decided here: a run learns when the server's learning is on and its revision says so; then
  // its seed is read now and its # Learned text pinned in the launch for the runner to put in the prompt. A seed that
  // cannot be read starts it with nothing (seed null); the end state is the runner's. Its learning is its disk's: a run on
  // a disk its launch names is never started from the default disk's.
  // A round of its agent's still open (a follow-up being answered or kept): the run names it (`rounds`), and its claim
  // reads the seed again once it ends, so a correction that merges a moment after this start is the run's too.
  // On a computer that exists already it learns nothing: its work there is its owner's, and no folder here holds it.
  const learning = agentless || mediaProgram || existing ? undefined : await learningStartFor(deps, entry, revision, rbody, { use: body.learning === RUN_LEARNING_USE, ...(isObject(body.learning) ? { settings: runLearningSettingsOf(body.learning) } : {}), disk: archilDisk ? learningDiskOf({ archilDisk }) : null, rounds: true, denies: runSettings !== undefined });
  // Resolve precedence before checking support. An incompatible override must not fall through to a higher saved level.
  const requestedEffort = thinkingLevel(body.effort);
  const selectedEffort = native ? undefined : requestedEffort ?? thinkingLevel(rbody.thinking) ?? thinkingLevel(deps.planeEnv().AGENT_THINKING);
  const modelRef = model ? `${model.provider}/${model.modelId}` : undefined;
  const effortHarness = pane === undefined ? harness : paneHarnessOf(pane);
  const checkEffort = revision.kind === "agentic" && !native;
  // Older v2 clients and stored triggers send these three levels even on models that do not list them.
  // Keep passing them to the harness for its native mapping (e.g. Pi maps Particle medium to high).
  // A harness that cannot take the request keeps its own default. Never substitute its highest level.
  const legacy = requestedEffort === "low" || requestedEffort === "medium" || requestedEffort === "high";
  const advertised = checkEffort && selectedEffort
    ? (await import("./native-effort.js")).nativeEffortLevels(deps.planeEnv(), effortHarness, legacy ? undefined : modelRef, { saved: !requestedEffort })
    : undefined;
  if (checkEffort && requestedEffort && !legacy && !advertised?.includes(requestedEffort)) {
    throw deps.told(invalid([{ field: "effort", reason: "not_an_option", message: advertised?.length
      ? `Effort for this model and harness is one of ${advertised.join(", ")}.`
      : "This model and harness only support default reasoning. Omit effort." }]));
  }
  const effort = selectedEffort && advertised && !advertised.includes(selectedEffort) ? undefined : selectedEffort;
  if (native && !native.remote && strictProcesses(deps.planeEnv())) throw new ApiError("agent_not_runnable", CLI_UNCONFINED);
  const nativeLaunch = native?.remote ? native : native ? await launchNative(native) : undefined;
  // The repository a person's run reaches (run-repo.ts): the one the body names when the agent is bound to it, else the
  // agent's one repository when the first message names none. A trigger's run takes its repository from its event.
  const namedRepo = typeof body.repo === "string" ? body.repo : undefined;
  if (trigger && namedRepo !== undefined) throw invalid([{ field: "repo", reason: "not_allowed", message: "A run a trigger starts takes its repository from the event that fired it.", fix: "Remove repo." }]);
  const agentRepo = (entry.revision?.body as { repo?: unknown } | undefined)?.repo;
  // A worker reads no place as it changes (live-place.ts): it is never offered one below.
  // A lead's worker (`ownRepo`) is held to its revision's repository, never one read from its lead's words.
  const bound: { repo?: string; refused?: string } = ownRepo && typeof (revision.body as { repo?: unknown }).repo === "string" ? { repo: (revision.body as { repo: string }).repo } : {};
  const picked = trigger ? bound : repoOf(await (deps.boundRepos?.(entry.agent.id, typeof agentRepo === "string" ? agentRepo : undefined) ?? { repos: [], open: false }), namedRepo, githubTargetOf(typeof input.content === "string" ? input.content : undefined) !== undefined);
  if (picked.refused) throw invalid([{ field: "repo", reason: "not_allowed", message: picked.refused }]);
  // A model login its host supplies (RunCreate `model_access`, model-access.ts): its body's fields were checked with the
  // rest; here what the run became, before anything is written. On a Claude login its model is pinned to Anthropic's own
  // Claude model, one the gateway names included, so no request of it is ever routed to the gateway (provider.ts
  // providerFor); on a ChatGPT or OpenCode Go login it is the plan's model its agent names.
  if (modelAccess) {
    const mode = native ? "native run" : trigger ? "trigger's run" : mediaProgram ? "media program" : agentless ? "computer held with no agent" : hold !== undefined ? "held run" : pane !== undefined ? "pane" : undefined;
    const accessIssues = modelAccessRunIssues({ provider: modelAccess.provider, kind: revision.kind, harness: harnessOfBody(revision.body), model, ownModelKey: ownModelKey === true, mode, learns: learning !== undefined, tools: tooling?.tools ?? [] }, MODEL_PROVIDER);
    if (accessIssues.length) throw invalid(accessIssues);
  }
  const pinnedModel = modelAccess ? hostLoginModelOf(modelAccess.provider, model, MODEL_PROVIDER) : model;
  // Who it is started for (run-caller.ts): a trigger's run is its trigger's, whoever fired it; any other the request's.
  const startedFor = trigger ? triggerCaller(trigger.id) : callerNow();
  const caller = startedFor !== undefined ? { caller: startedFor } : {};
  // On its agent's one folder: an agent's run on a computer this server makes. A host's caller may be a stranger to the
  // agent's workspace, which this server can't tell, so such a run keeps to its own folder. A synced project's run has
  // copies of its project beside its folder, which no computer is to be given.
  // `askedWhole`: the start's own body asks for the workspace's whole disk (RunCreate `one_file_system`).
  const askedWhole = body.one_file_system === "workspace";
  const folderGiven = askedWhole ? "workspace" : oneFileSystem ?? deps.oneFileSystem?.gives;
  const asked = folderGiven && revision.kind === "agentic" && !native && !internal && !agentless && !mediaProgram && !existing && pane === undefined && !hostScope && !sourceSyncOf(revision.body) && (await deps.oneFileSystem?.takes(entry.agent.id)) ? folderGiven : undefined;
  // The whole disk holds every agent's folder: a run somebody outside can reach has its agent's alone. Triggers that
  // can't be read just now may be such a way in.
  const reached = (askedWhole || asked === "workspace") && await (async () => {
    const triggers = await deps.oneFileSystem?.triggers(entry.agent.id).catch(() => undefined);
    return triggers === undefined || openToOutsiders({ ...(trigger ? { trigger } : {}), ...(hostScope ? { hostScope } : {}) }, triggers);
  })();
  // No computer here mounts the workspace's disk itself yet, so a start that would be given the whole of it is refused.
  if (askedWhole && !reached) throw invalid([{ field: "one_file_system", reason: "not_allowed", message: wholeDiskRefusal(setting, existing !== undefined), fix: "Remove one_file_system: the run then starts without the whole disk." }]);
  const oneFolder = asked === "workspace" && reached ? "agent" : asked;
  // Where a person is, a contact, when they are free: where what the run writes may outlast it, for others to read, the
  // question says so first. On a computer that is a person's own, or that was there before the run, none is asked for, nor on its agent's one
  // folder, where the agent's other runs read what it is given. A run with no computer works in a folder of its own.
  const persons = pane !== undefined || existing !== undefined || namesPaired(setting);
  // A run's folder stays on its disk, whatever its computer does; one with none yet is given its agent's at its claim.
  const onDisk = !agentless && (archilDisk !== undefined || await deps.keepsOnDisks?.() === true);
  const shared = oneFolder !== undefined && setting?.kind !== "none";
  const outlasts = persons || onDisk || shared || outlastsRun(rbody as { computer?: unknown });
  const deviceAnswers = (deps.deviceAnswers ?? []).filter((offer) => !(ownRepo && offer === LIVE) && !(outlasts && stays(offer)) && !(shared && !forOneFolder(offer)));
  const toldAnswers = outlasts && !persons && !shared && filesAreWorkspaces(rbody as { computer?: unknown; place?: unknown }) ? (deps.deviceAnswers ?? []).filter((offer) => stays(offer) && !(ownRepo && offer === LIVE)) : [];
  const launch: RunLaunch = {
    ...(nativeLaunch ? { native: nativeLaunch } : {}),
    ...(turnRates && { turnRates }),
    ...(hostScope ? { hostScope, initialTurnId: randomUUID() } : {}),
    ...(heldUsage ? { features: { live_usage_v1: true as const }, heldUsageDigest: heldUsage.digest }
      : hostScope && deps.runFeatures && Object.keys(deps.runFeatures).length ? { features: deps.runFeatures } : {}),
    ...(mediaProgram ? { mediaProgram } : {}),
    // Said too where it is nothing, for a run that must not be asked for more once the server offers it.
    ...((deviceAnswers.length || outlasts || ownRepo) && revision.kind === "agentic" ? { deviceAnswers, ...(toldAnswers.length ? { toldAnswers } : {}) } : {}),
    input,
    ...(picked.repo !== undefined ? { repo: picked.repo } : {}),
    title: clip(redacted(title.trim().replace(/\s+/g, " "), deps.serverSecrets()), RUN_TITLE_CHARS),
    place,
    harness: harnessOfBody(revision.body),
    ...(effort !== undefined ? { effort } : {}),
    ...(cap !== undefined ? { maxCostUsd: cap } : {}),
    ...(limits ? { limits } : {}),
    // Its host never raises it (RunCreate `raises`, checked with the body's fields): a paid tool call its cap refuses for
    // room answers the agent, and the run goes on.
    ...(!protectedTurn && body.raises === "never" ? { raises: "never" as const } : {}),
    // It waits, not ends, when the gateway refuses its own model key (RunCreate `on_model_key_spent`, checked with the fields),
    // kept only where the run will: an agentic run with its own model_key, on a harness whose requests the model proxy
    // sends. Its read says it (`on_model_key_spent`), so a host that asked knows when it was not taken.
    ...(!protectedTurn && body.on_model_key_spent === "wait" && ownModelKey === true && revision.kind === "agentic" && !native && !mediaProgram && !pane && !hold && !agentless && harnessOfBody(revision.body) !== "cursor" ? { onModelKeySpent: "wait" as const } : {}),
    ...(ownModelKey === true ? { ownKey: true as const } : {}),
    // Its cap prices its model requests at what their cache is expected to make them cost (RunCreate `cap_pricing`,
    // checked with the body's fields).
    ...(body.cap_pricing === "expected" ? { capPricing: "expected" as const } : {}),
    // Its GitHub token from its operator's launch hook (RunCreate `github`, checked with the body's fields): every claim
    // and turn of the run reads it here (runner/operator-github.ts).
    ...(body.github === "operator" ? { github: "operator" as const } : {}),
    // Its sub-agents setting (RunCreate `subagents`, checked with the body's fields), over its revision's at each claim.
    ...(subagentsSettingOf(body.subagents) ? { subagents: subagentsSettingOf(body.subagents)! } : {}),
    ...(deps.subagentsDefault ? { subagentsDefault: deps.subagentsDefault } : {}),
    ...(pane === undefined && deps.subagentsOffered?.(harnessOfBody(revision.body)) ? { subagentsOffered: true as const } : {}),
    ...(oneFolder ? { oneFileSystem: oneFolder } : {}),
    // A worker (`ownRepo`) leads nobody.
    ...(deps.teamBounds && !ownRepo && leadsOtherThanUsual(revision, deps.teamBounds) ? { teamBounds: deps.teamBounds } : {}),
    // How far its host may raise its cap (RunCreate `ceiling_usd`, checked with the body's fields: at or above the cap).
    ...(typeof body.ceiling_usd === "number" ? { ceilingUsd: body.ceiling_usd } : {}),
    // The cap in its host's dollars (RunCreate `host_cap`, checked with the body's fields).
    ...(hostCapOf(body.host_cap) ? { hostCap: hostCapOf(body.host_cap)! } : {}),
    ...(Object.keys(plane).length ? { plane } : {}),
    ...(defaults?.granted.length ? { defaultTools: defaults.granted } : {}),
    ...(leftOut.length ? { toolsLeftOut: leftOut } : {}),
    ...(deps.approvers !== undefined ? { approvers: deps.approvers } : {}),
    ...(deps.documents !== undefined ? { documents: deps.documents } : {}),
    ...(heldNetwork ? { heldNetwork } : {}),
    ...boxRule,
    // Its computer's egress (RunCreate `egress`, run-egress.ts). "open": only a server token's start carries it here (the
    // route's check), and a trigger's run only when the launch hook's host sent it on the firing's start.
    ...(runEgressOf(body.egress) ? { egress: runEgressOf(body.egress)! } : {}),
    ...(existing ? { existingComputer: existing } : {}),
    ...(typeof body.command_seconds === "number" ? { commandSeconds: body.command_seconds } : {}),
    ...(filesFromRun ? { filesFromRun } : {}),
    ...(fileIds.length ? { files: fileIds } : {}),
    ...(learning ? { learning } : {}),
    ...(body.workflow_first === false ? { workflowFirst: false as const } : {}),
    ...(trigger ? { trigger } : {}),
    ...caller,
    ...(from ? { inputOrigin: from } : {}),
    ...(pinnedModel ? { model: pinnedModel } : {}),
    // Held at every claim as this server holds it now: the runner that claims it may not be there yet, or be set otherwise.
    ...(modelAccess ? { modelAccess: heldAccess(modelAccess, deps.planeEnv()) } : {}),
    ...(archilDisk ? { archilDisk } : {}),
    ...(pinWorkspace && checked?.paneDiskRegion && checked.paneDiskRegion !== archilDisk?.region ? { paneDiskRegion: checked.paneDiskRegion } : {}),
    // With no agent, refused in NO_AGENT's words whatever its model would say: its agent never starts (computer-held.ts).
    ...(hold ? { hold: agentless ? { ...hold, agent: false as const, refused: NO_AGENT, ...(agentless.cap ? { cap: agentless.cap } : {}) } : modelRefused ? { ...hold, refused: modelRefused } : hold } : {}),
    ...(toolQuotas ? { toolQuotas } : {}),
    ...(typeof body.operator_system === "string" ? { operatorSystem: body.operator_system } : {}),
    ...runToolsGiven,
    ...(pane ? { pane } : {}),
    ...(pane && typeof body.pane_name === "string" ? { paneName: body.pane_name } : {}),
    ...(resolvedProject ? { project: resolvedProject } : {}),
    ...(mission ? { mission } : {}),
  };
  // By the rules its claim holds it to, over what its run will be: its agent's own repository and default tools too.
  if (existing) refuseForExisting(runRevision(revision, launch), launch, body);
  return { launch, revision };
}

/** For tests and the switch: the issue list an input refusal carries. */
export type { InputIssue };
