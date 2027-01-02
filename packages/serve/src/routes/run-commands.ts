import { commandWake, stopCommands } from "../workspace/command-watch.js";
import { callerNow } from "../run-caller.js";
import { liveRows, takesLive } from "../live-place.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { givesWhatStays } from "../device-kinds/index.js";
import { decodeRouteParam } from "../http-request.js";
import type { RunOrigin } from "../agent-rows.js";
import { commandConflict, BODY_FIELDS, MESSAGE_FIELDS, PASSED_OVER } from "../body-fields.js";
import { ApiError, type InputIssue, invalid, unsupported } from "../errors.js";
import { cutHanded, handedSecretValues } from "../handed-values.js";
import { furtherCut, messageRefusal, UNCHECKED_TEXT } from "../message-check.js";
import { answerText, answerWords, readAnswers, toldWhereAsked, validateAnswers } from "../question-answers.js";
import type { Answer as QuestionAnswer } from "../questions.js";
import { DEFAULT_HARNESS } from "../harness.js";
import type { createIdempotency } from "../idempotency.js";
import type { MessageGuards } from "../message-guards.js";
import { type ModelAccess, MODEL_ACCESS_CODES, MODEL_ACCESS_FIELD, modelAccessOf } from "../model-access.js";
import { type AccessMove, moveBodyIssues } from "../model-access-move.js";
import type { ModelKeyTarget } from "../run-model-key.js";
import { SAID_MAX } from "../learning.js";
import { type BesideRunner, MESSAGE_FILES_ENV } from "../runner/presence.js";
import type { RunMoment, State, Status } from "../run-view.js";
import { approve, archiveRun, cancel, cancelStart, type EndRequest, type HostDriven, hostDrivenOf, type LowerCap, lowerCapOf, message, MESSAGE_MODES, type MessageMode, type MessageUploads, modeNotExpected, modeOf, NO_MESSAGE, pause as pauseRunOverStore, refuseSuperseded, resume as resumeRunOverStore, type RunsStore, stop as stopRunOverStore, takesAs, sentUnder, turnCostOf } from "../runs-over-store.js";
import { CommandRaced, lastMessageId as newestMessageId, type LaunchSealed, type Store } from "../store/index.js";
import { staleTurn } from "../turn-budget.js";
import { reasoned, type RevisionMove, revisionBodyIssues } from "../run-revision-move.js";
import type { Revision } from "../agent-rows.js";
import type { TriggerTargets } from "../trigger-targets.js";
import type { Triggers } from "../triggers.js";
import { isPause, PAUSES } from "../host-pause.js";
import { endTeam } from "../team-stop.js";
import { RUN_STOPPED, WAKE_ARCHIVED, WAKE_CANCELLED, WAKE_WORDS, wakeOf } from "../run-wakes.js";
import { keepsUnsaved, runTeams, runWakes } from "../env-switch.js";
import { givePlace } from "../given-place.js";
import { dayWithMessage, takeZone } from "../person-zone.js";
import { ID, isObject, type Json, unknownFields } from "../validate.js";
import { workspaceNow } from "../workspace-scope.js";
import { MAX_MESSAGE, messageTooLong } from "../message-limit.js";

export { MAX_MESSAGE };
/** Whether each turn of a run, by its launch, has a budget of its own. */
const turnBudgets = ({ body }: { readonly body: unknown }): boolean => (body as { features?: { turn_budget_v1?: boolean } } | null)?.features?.turn_budget_v1 === true;
/** Why MessageCreate's `trigger_firing` is refused from any caller but the launch hook's host (403 forbidden). */
/** Why an approval's answer with a note is refused on a run that is its host's to drive (answerApproval). */
const NOTE_REFUSED: Readonly<Record<HostDriven, string>> = {
  open_egress: "Notes aren't passed to the agent of a run whose computer has open egress, so nothing was answered. Answer again without a note: a Deny then tells the agent only that you declined.",
  existing_computer: "Notes aren't passed to the agent of a run on a computer its host named, so nothing was answered. Answer again without a note: a Deny then tells the agent only that you declined.",
};
const HOST_FIRING_ONLY = "trigger_firing is taken only from the launch hook's host: a request a server token (AGENTRUN_TOKENS) opened, naming no person (no AgentRun-Caller). A key made in the console, a console or owner session, or a server token sent for a person can't deliver a trigger's message.";

const PAUSE_HOST_ONLY = "pause is taken only from the launch hook's host: a request a server token (AGENTRUN_TOKENS) opened, naming no person (no AgentRun-Caller). Nothing was stopped.";
const HOST_AT_ONCE_ONLY = "at_once is taken only from this server's own token, sent for no person: cancel the run without it, and its computer goes once its files are saved";
const HOST_REVISION_ONLY = "revision and effort are taken only from the launch hook's host: a request a server token (AGENTRUN_TOKENS) opened, naming no person (no AgentRun-Caller). It decides which version of its agent a run goes on with.";

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

interface RunCommandDeps<Handed> extends MessageGuards {
  readonly store: Store;
  readonly beside: BesideRunner;
  serverSecrets(): readonly string[];
  readonly keyedMessage: ReturnType<typeof createIdempotency>["keyedMessage"];
  apiOnly(): boolean | undefined;
  readonly triggers: Pick<Triggers, "handedMessage" | "restWakes" | "personWrote">;
  readonly targets: Pick<TriggerTargets, "message">;
  bodyOf(req: IncomingMessage): Promise<Json>;
  byHost(req: IncomingMessage): boolean;
  /** This server takes `by_host` (the capability host_stop): it has a launch hook, and its runs set wakes. */
  readonly hostStop: boolean;
  handedBy(req: IncomingMessage): "token" | "owner";
  handedLaunchSecrets(body: Json, by: "token" | "owner"): { body: Json; handed(workspace?: string | null): Promise<Handed> };
  messageSeal(run: RunMoment, handed: Handed, moved?: ModelKeyTarget, on?: Revision): Promise<LaunchSealed | undefined>;
  byServerToken(req: IncomingMessage): boolean;
  /** The run's move from its host's model login to the model key and tool keys (by name) a message hands
   *  (model-access-move.ts keyMoveOf); throws its refusal, nothing written. */
  keyMove(run: RunMoment, key: string, keys: readonly string[]): Promise<AccessMove>;
  /** The run's move to `access`, a newer sign-in of its connection (signInMoveOf), checked as a start on it is. */
  signInMove(run: RunMoment, access: ModelAccess): Promise<AccessMove>;
  /** The run's move to the version of its agent a message names (run-revision-move.ts revisionMoveOf), checked as a start on
   *  that version is; throws its refusal, nothing written. `keys` and `ownModelKey`: what the message hands. */
  revisionMove(run: RunMoment, asked: { readonly revision: string; readonly content: string; readonly effort?: string; readonly keys: readonly string[]; readonly ownModelKey: boolean }): Promise<RevisionMove>;
  beforeSubmit(): ((runId: string, content: string) => Promise<void> | void) | undefined;
  /** For the cut of a worker's stop, as its lead's is made (team-stop.ts). */
  readonly sealKey: Buffer | undefined;
  /** The server's environment: whose harness table says what a run weighs. */
  readonly env: NodeJS.ProcessEnv;
  /** A person's message put to the launch hook's host before it is written (message-check.ts): throws its refusal. Nothing
   *  is asked for a server token's message, or on a server that checks none. `text`: the message as it would be written,
   *  read only when it is asked. Answers whether it was asked. */
  checkMessage(req: IncomingMessage, run: RunMoment, text: () => Promise<string>): Promise<boolean>;
  /** Whether this server takes `file_ids` on a message at all (MESSAGE_FILES_ENV). */
  messageFilesOn: boolean;
  /** Whether `req`'s message is one the message check asks its host about, which reads its text and none of its files. */
  filesUnchecked(req: IncomingMessage): boolean;
  /** A message's `file_ids` checked as a start's are, 422 at the field, for run `runId`. */
  messageFiles(runId: string, ids: readonly unknown[]): Promise<MessageUploads>;
  /** Whether an answer may give something from the person's device here (device-answers.ts). */
  deviceAnswersOn: boolean;
  needRun(id: string): Promise<RunMoment>;
  runStatusState(id: string): Promise<{ status: Status; state: State }>;
  /** `copies`: the DELETE says that the copies an import made of the run go too. */
  purgeInTurn(agentId: string, id: string, copies: boolean): Promise<void>;
  readView(req: IncomingMessage, id: string): Promise<Record<string, unknown> | undefined>;
  idempotent(req: IncomingMessage, path: string, body: Json, work: (origin?: RunOrigin) => Promise<Answer>): Promise<Answer>;
  send(res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void;
}

/** A body's answers, and where they give something from the person's device while that is off, the refusal of any unknown
 *  field (`off`), to be thrown once a repeat of an answer taken while it was on has been answered. */
function readGiven(body: Record<string, unknown>, on: boolean): { answers: QuestionAnswer[] | undefined; off?: unknown } {
  try {
    return { answers: readAnswers(body, MAX_MESSAGE, on) };
  } catch (off) {
    if (on) throw off;
    let answers: QuestionAnswer[] | undefined;
    try {
      answers = readAnswers(body, MAX_MESSAGE, true);
    } catch {
      throw off;
    }
    return { answers, off };
  }
}

function messageBody(runId: string, messageId: string, mode: MessageMode, status: Status, state: State) {
  return { run_id: runId, message_id: messageId, mode, status, state, poll_after_ms: 1000 };
}

export function runCommandRoutes<Handed extends Parameters<typeof handedSecretValues>[0]>({
  store, beside, needRun, runStatusState, readView, idempotent, keyedMessage, apiOnly, send,
  bodyOf, refuseHarness, handedBy, handedLaunchSecrets, byHost, hostStop, byServerToken, messageSeal, keyMove, signInMove, revisionMove,
  triggers, targets, runWrite, cutHeld, heldValues, serverSecrets, beforeSubmit, env, sealKey, purgeInTurn, checkMessage, messageFilesOn, filesUnchecked, messageFiles, deviceAnswersOn,
}: RunCommandDeps<Handed>) {
  function atOnceIn(req: IncomingMessage, url: URL): boolean {
    const asked = url.searchParams.get("at_once");
    if (asked === null || asked === "false") return false;
    if (asked !== "true") throw invalid([{ field: "at_once", reason: "wrong_type", message: "at_once is true or false" }]);
    if (!byHost(req)) throw new ApiError("forbidden", HOST_AT_ONCE_ONLY, { fields: [{ field: "at_once", reason: "forbidden", message: HOST_AT_ONCE_ONLY }] });
    return true;
  }
  /** A stop or a cancel, once under its Idempotency-Key. The key's origin is kept on the command itself (sendEnd), so a
   *  retry after a restart, or on another server on the store, finds it there and never ends a turn started since. */
  async function endOnce(req: IncomingMessage, res: ServerResponse, url: URL, run: RunMoment, kind: "stop" | "cancel", end: (request: EndRequest) => Promise<Answer & { replayed?: { readonly sentAt: number } }>) {
    const lastMessageId = url.searchParams.get("last_message_id") ?? undefined;
    if (lastMessageId === "") throw invalid([{ field: "last_message_id", reason: "empty", message: "last_message_id is a message's id, or none for a run that has taken no message since its start" }]);
    const pause = kind === "stop" ? url.searchParams.get("pause") : null;
    if (pause !== null && !byHost(req)) throw new ApiError("forbidden", PAUSE_HOST_ONLY, { fields: [{ field: "pause", reason: "forbidden", message: PAUSE_HOST_ONLY }] });
    if (pause !== null && !isPause(pause)) throw invalid([{ field: "pause", reason: "invalid", message: `pause is what the run waits for: ${PAUSES.join(", ")}. Nothing was stopped.` }]);
    const atOnce = kind === "cancel" && atOnceIn(req, url);
    const target = { ...(atOnce ? { at_once: true } : {}), ...(lastMessageId === undefined ? {} : { last_message_id: lastMessageId }), ...(kind === "stop" && url.searchParams.get("by_host") === "true" ? { by_host: true } : {}), ...(pause === null ? {} : { pause }) };
    const answer = await idempotent(req, `/runs/${run.id}/${kind}`, target, async (origin) => {
      const { replayed, ...ended } = await end({ ...(origin ? { key: origin.key } : {}), ...(lastMessageId !== undefined ? { lastMessageId } : {}), ...("by_host" in target && hostStop && byHost(req) ? { byHost: true as const } : {}), ...(pause === null ? {} : { pause }), ...(atOnce ? { atOnce: "asked" as const } : kind === "cancel" && !keepsUnsaved(env) ? { atOnce: "off" as const } : {}) });
      return { ...ended, ...(replayed ? { headers: { "idempotent-replayed": "true" } } : {}) };
    });
    return send(res, answer.status, answer.body, answer.headers);
  }

  /** A run's own wake, including the one that brings its workers' news. Only when its row is gone do we
   *  recognize a trigger's message by the server's words (runner/wake-rows.ts). */
  async function wakeMessage(body: unknown, commandsOnly = false): Promise<boolean> {
    if (!isObject(body) || !isObject(body.origin) || body.origin.kind !== "trigger" || typeof body.origin.trigger_id !== "string") return false;
    const trigger = await store.triggers.get(body.origin.trigger_id);
    if (commandsOnly) return commandWake(trigger?.target);
    return trigger ? wakeOf(trigger.target) !== undefined : typeof body.text === "string" && body.text.startsWith(WAKE_WORDS);
  }

  /** A refused message still marks the place its sender saw. Only messages that count for sendEnd
   *  after that place must be wakes. Return the newest id from this same read, even if it predates the refusal. */
  async function onlyWakesSince(runId: string, lastMessageId: string): Promise<string | undefined> {
    const commands = await store.commands(runId, 0);
    const named = lastMessageId === NO_MESSAGE ? -1 : commands.findLastIndex(({ kind, body }) =>
      (kind === "steer" || kind === "deny") && isObject(body) && body.message_id === lastMessageId);
    if (named < 0 && lastMessageId !== NO_MESSAGE) return undefined;
    for (let i = commands.length - 1; i > named; i--) {
      const command = commands[i]!;
      if (newestMessageId([command]) !== null && !(await wakeMessage(command.body))) return undefined;
    }
    return newestMessageId(commands) ?? NO_MESSAGE;
  }

  /** Try once more for a sleeping run that only its own wakes have reached. The store checks for a
   *  message that landed during the wake reads and ends the computer's keep only if the request still holds. */
  async function endAfterWakes<Ended extends { stale?: true }>(run: RunMoment, request: EndRequest, end: (store: Store, run: RunMoment, request: EndRequest) => Promise<Ended>) {
    const first = await end(store, run, request);
    if (first.stale && run.terminal && request.lastMessageId !== undefined) {
      const lastMessageId = await onlyWakesSince(run.id, request.lastMessageId);
      if (lastMessageId !== undefined) {
        const asked = { ...request, lastMessageId };
        return { ...await end(store, run, asked), asked };
      }
    }
    return { ...first, asked: request };
  }

  /** Ends the turn a wake of `run`'s own opened just before its wakes were ended, `run` read as asleep: the stop or cancel
   *  that found nothing to end is for that turn too. Sent only while that wake's message is the newest the run holds, so
   *  what a person sent it since goes on. A request that names the last message it knew is held to that one (412). */
  async function endWoken<Ended>(run: RunMoment, request: EndRequest, end: (moment: RunMoment, request: EndRequest) => Promise<Ended>): Promise<Ended | undefined> {
    if (!run.terminal || run.importedSource !== undefined || (!runWakes(env) && !run.commandSeconds)) return undefined;
    const now = await needRun(run.id);
    if (now.terminal) return undefined;
    const newest = (await store.commands(run.id, 0)).findLast((command) => command.refused === null && isObject(command.body) && typeof command.body.message_id === "string");
    const messageId = (newest?.body as { message_id?: string } | undefined)?.message_id;
    if (messageId === undefined || !(await wakeMessage(newest?.body, !runWakes(env)))) return undefined;
    if (request.lastMessageId !== undefined) return end(now, request);
    try {
      return await end(now, { ...request, lastMessageId: messageId });
    } catch (error) {
      if (error instanceof ApiError && error.code === "precondition_failed") return undefined; // A person's message came since.
      throw error;
    }
  }

  /** Ends `run`'s turn and its wakes, for the person who asked. A host's pause ends the turn alone: the run goes on later,
   *  so its wakes stand and its workers work on. Its host's stop (`byHost`) leaves both: each wake asks the host as it
   *  comes due, and what its team sends waits (triggers.ts). */
  async function stopRun(run: RunMoment, request: EndRequest) {
    if (request.pause !== undefined) return { ...(await pauseFor(run.id, request)), wakesEnded: 0 };
    let { stopped, replayed, stale, asked } = await endAfterWakes(run, request, stopRunOverStore);
    if (stale) return { stopped, replayed, wakesEnded: 0 };
    // The run may be asleep, completed until a wake of its own: a person's stop ends those too. Sent again, it ends the
    // ones a try that broke off left, and none set since.
    if (!replayed && run.commandSeconds) await stopCommands(store, run.id, request.byHost ? "host" : "stop");
    const wakesEnded = request.byHost ? 0 : await triggers.restWakes(run.agentId, run.id, RUN_STOPPED, replayed?.sentAt);
    // A lead's workers end with it (team-stop.ts).
    if (!request.byHost) await endTeam(store, run.id, Date.now(), sealKey, replayed?.sentAt);
    if (!stopped) ({ stopped, replayed } = (await endWoken(run, asked, (now, next) => stopRunOverStore(store, now, next))) ?? { stopped, replayed });
    return { stopped, replayed, wakesEnded };
  }

  /** A host's pause of a run that waits at its question. One at work, one that waits for anything else and one whose turns
   *  have budgets of their own (the answer is a new turn, which such a run takes with its own alone) is left as it is:
   *  nothing stopped. So is one whose answer comes meanwhile: the pause is for the newest message the run held before it
   *  was read. */
  async function pauseFor(id: string, request: EndRequest) {
    const commands = await store.commands(id, 0);
    const held = newestMessageId(commands) ?? NO_MESSAGE;
    const replayed = sentUnder(commands, "stop", request.key);
    if (replayed) return { stopped: true, replayed };
    const run = await needRun(id);
    if (run.pausedFor === undefined && (run.questionAskedAt === undefined || turnBudgets(await store.runs.launch(id)))) return { stopped: false };
    try {
      return await stopRunOverStore(store, run, { lastMessageId: held, ...request });
    } catch (error) {
      if (request.lastMessageId === undefined && error instanceof ApiError && error.code === "precondition_failed") return { stopped: false };
      throw error;
    }
  }

  /** A Stop pressed at the computer run `id` holds (computer-attach.ts personStopped): the page's own stop, with no request.
   *  `held` false: the run lost the computer as its runner went, and is stopped only if it is still at work. `pressedAt`:
   *  its person pressed it there, told then; absent where the computer was removed from its account. */
  async function stopAtComputer(id: string, held: boolean, pressedAt?: number): Promise<void> {
    const run = await needRun(id);
    if (held || (await runStatusState(id)).state === "working") await stopRun(run, pressedAt === undefined ? {} : { pressedAt });
  }

  async function stop(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
    const run = await needRun(id);
    return endOnce(req, res, url, run, "stop", async (request) => {
      const { stopped, replayed, wakesEnded } = await stopRun(run, request);
      const { status, state } = await runStatusState(run.id);
      return { status: 200, body: { run_id: run.id, stopped, status, state, ...(wakesEnded > 0 ? { wakes_ended: wakesEnded } : {}) }, replayed };
    });
  }

  async function pauseOrResume(req: IncomingMessage, res: ServerResponse, id: string, operation: "pauseRun" | "resumeRun") {
    // A workflow run's pause or resume is a command its runner reads and applies (runs-over-store.pauseOrResume): an
    // agentic run has none (501, its turn is stopped instead), an ended or cancelling one takes none (409). The route
    // adds the run's status from its view.
    // Under an Idempotency-Key a retry answers as the first did and writes no second command: a resume retried after a
    // newer pause would otherwise undo that pause, and a pause retried after a newer resume would undo that resume. The
    // routes take no body, so the key's fingerprint is its path alone.
    const run = await needRun(id);
    const verb = operation === "pauseRun" ? "pause" : "resume";
    // The key's origin is kept on the command itself (runs-over-store.pauseOrResume): a retry after a restart lost the
    // kept answer, or one sent to another server on the store, finds it there and writes nothing.
    const answer = await idempotent(req, `/runs/${run.id}/${verb}`, {}, async (origin) => {
      const { paused, replayed } = await (verb === "pause" ? pauseRunOverStore : resumeRunOverStore)(store, run, origin?.key);
      const { status } = await runStatusState(run.id);
      return { status: 200, body: { run_id: run.id, paused, status }, ...(replayed ? { headers: { "idempotent-replayed": "true" } } : {}) };
    });
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function archive(req: IncomingMessage, res: ServerResponse, id: string, operation: "archiveRun" | "unarchiveRun") {
    const run = await needRun(id);
    await archiveRun(store, run.id, operation === "archiveRun");
    if (operation === "archiveRun" && run.commandSeconds) await stopCommands(store, run.id, "stop");
    if (operation === "archiveRun") await (await import("../workspace/keep-computer.js")).requestEnd(store.settings, run.id, "archived");
    if (operation === "archiveRun") await triggers.restWakes(run.agentId, run.id, WAKE_ARCHIVED);
    return send(res, 200, await readView(req, run.id));
  }

  function empty(res: ServerResponse) {
    res.writeHead(204, { "cache-control": "no-store", "x-content-type-options": "nosniff" });
    return void res.end();
  }

  async function deleteRun(res: ServerResponse, id: string, copies: boolean) {
    // In its agent's delete turn (an agent's delete or purge, or another purge of one of its runs, finishes first), the
    // run read in that turn, so a DELETE after one that finished is 204 again (purgeRun: a purged run's only work is
    // its learning rows' delete, again).
    const row = ID.test(id) ? await store.runs.get(id) : undefined;
    if (!row) throw new ApiError("not_found", `no run ${id}`);
    // API-only (api-only.ts) purges a run wherever its token may delete the run's whole agent, which is any agent:
    // another system's, and one made here once archived. One run is less than all of them, so it is served alike.
    await purgeInTurn(row.agentId, id, copies);
    return empty(res);
  }

  async function cancelRun(req: IncomingMessage, res: ServerResponse, url: URL, id: string) {
    const run = await needRun(id).catch(async (error: unknown) => {
      // No run yet: a start under this id that is still copying its files stops, and makes none. Read again after, for a
      // start that made its run meanwhile.
      if (!(error instanceof ApiError) || error.code !== "not_found" || !ID.test(id) || !(await cancelStart(store, id, workspaceNow()))) throw error;
      return needRun(id);
    });
    return endOnce(req, res, url, run, "cancel", async (request) => {
      let { requested, replayed, stale, asked } = await endAfterWakes(run, request, cancel);
      if (!stale) {
        if (!replayed && run.commandSeconds) await stopCommands(store, run.id, "cancel");
        await triggers.restWakes(run.agentId, run.id, WAKE_CANCELLED, replayed?.sentAt);
        await endTeam(store, run.id, Date.now(), sealKey, replayed?.sentAt);
        if (!requested) ({ requested, replayed } = (await endWoken(run, asked, (now, next) => cancel(store, now, next))) ?? { requested, replayed });
      }
      return { status: 202, body: { run_id: run.id, cancel_requested: requested, already_terminal: !requested, status: (await runStatusState(run.id)).status }, replayed };
    });
  }

  async function sendMessage(req: IncomingMessage, res: ServerResponse, id: string) {
    const run = await needRun(id);
    if (run.kind === "workflow") throw unsupported("messages.steer_workflow_runs", "A workflow run takes no messages here: its workflow runs to its end, or a cancel ends it.");
    // A run on a harness this server does not offer (harness-allow.ts) takes no message: it would start a turn.
    await refuseHarness(run.harness ?? DEFAULT_HARNESS);
    const { body: sent, zone } = takeZone(await bodyOf(req));
    const conflict = commandConflict(sent);
    if (conflict) throw invalid([conflict]);
    const arrived = new Date();
    const { body, handed } = handedLaunchSecrets(sent, handedBy(req));
    // The host's message for a firing the launch hook handed it (triggers.ts handedMessage): the firing is its key, so
    // it takes no Idempotency-Key, and it is the trigger's, so it carries no person's words for learning.
    const hostFiring = body.trigger_firing !== undefined;
    // Only the host's own request carries it (byHost): the message is written as the trigger's, into a run the caller
    // need not own, so a key a person made, their session, or a token sent for a person never does.
    if (hostFiring && !byHost(req)) throw new ApiError("forbidden", HOST_FIRING_ONLY, { fields: [{ field: "trigger_firing", reason: "forbidden", message: HOST_FIRING_ONLY }] });
    if (hostFiring && req.headers["idempotency-key"] !== undefined) throw invalid([{ field: "trigger_firing", reason: "not_allowed", message: "A message for a trigger firing is keyed by the firing, and a second delivery answers its message: send it without Idempotency-Key." }]);
    // Resolution may fence an absent key without entering the write callback. Check the
    // message shape first, leaving turn eligibility and launch secrets to a fresh write.
    const extra = [...unknownFields(body, [...MESSAGE_FIELDS, ...PASSED_OVER, "trigger_firing", ...(byHost(req) ? ["expected_turn_id"] : [])]), ...(hostFiring ? (["said", "learn"] as const).filter((field) => body[field] !== undefined).map((field) => ({ field, reason: "not_allowed", message: `A message for a trigger firing is the trigger's, and learning keeps it as the trigger's: send it without ${field}.` })) : [])];
    if (extra.length) throw invalid(extra);
    // `revision`: the run goes on with that version of its agent, the host's decision alone.
    const versioned = body.revision !== undefined;
    if ((versioned || body.effort !== undefined) && !byHost(req)) throw new ApiError("forbidden", HOST_REVISION_ONLY, { fields: [{ field: versioned ? "revision" : "effort", reason: "forbidden", message: HOST_REVISION_ONLY }] });
    const versionIssues = revisionBodyIssues(body);
    if (versionIssues.length) throw invalid(versionIssues);
    // `model_access`: the run leaves its host's model login for the key this message hands, or goes on at a newer sign-in
    // of it, the host's decision alone, as the login was at its start (routes/run-create.ts).
    const moves = body[MODEL_ACCESS_FIELD] !== undefined;
    if (moves && !byServerToken(req)) throw new ApiError("forbidden", "Only a server token can set model_access: the run's host decides who pays for its model.", { details: { reason: MODEL_ACCESS_CODES.serverToken, field: MODEL_ACCESS_FIELD } });
    const signIn = modelAccessOf(body[MODEL_ACCESS_FIELD]);
    const moveIssues = moveBodyIssues(body, sent.model_key !== undefined);
    if (moveIssues.length) throw invalid(moveIssues);
    // Off, a `given` is refused as any unknown field. Only a repeat of an answer taken while it was on is answered first.
    const { answers, off } = readGiven(body, deviceAnswersOn);
    const structured = answers !== undefined;
    const given = structured ? answerWords(answers) : body.content;
    if (typeof given !== "string" || (!structured && !/\S/.test(given))) throw invalid([{ field: "content", reason: given === undefined ? "missing" : "wrong_type", message: "content is a non-empty string" }]);
    if (!structured && messageTooLong(given)) throw invalid([{ field: "content", reason: "too_long", message: `content is at most ${MAX_MESSAGE} characters` }]);
    const fileIds = body.file_ids;
    if (fileIds !== undefined && !Array.isArray(fileIds)) throw invalid([{ field: "file_ids", reason: "wrong_type", message: "file_ids is a list of file ids" }]);
    if (fileIds !== undefined && hostFiring) throw invalid([{ field: "file_ids", reason: "not_allowed", message: "A message for a trigger firing carries no files: send it without file_ids." }]);
    // The person's own words, when `content` is a host's text around them: what the run's learning keeps of the
    // message (runner/learning-end.ts ownerWords); the model gets `content`. It need not be inside `content`; text
    // shaped like a secret is the learning checker's to refuse, as any correction's is.
    const words = body.said;
    if (words !== undefined && typeof words !== "string") throw invalid([{ field: "said", reason: "wrong_type", message: "said is a string when sent: the person's own words" }]);
    if (typeof words === "string" && !words.trim()) throw invalid([{ field: "said", reason: "empty", message: "said is not empty when sent: the person's own words" }]);
    // Counted in code points, as its schema's maxLength and a host's len() count it: an emoji is one, not two.
    if (typeof words === "string" && [...words].length > SAID_MAX) throw invalid([{ field: "said", reason: "too_long", message: `said is at most ${SAID_MAX} characters (code points)` }]);
    // `learn: false`: the run's learning keeps nothing of the message, for a host that cannot send `said` (the
    // person's words past SAID_MAX); the model still gets `content`. `said` is what learning keeps, so the two
    // exclude each other. `true` is as absent.
    const learn = body.learn;
    if (learn !== undefined && typeof learn !== "boolean") throw invalid([{ field: "learn", reason: "wrong_type", message: "learn is a boolean when sent: false keeps nothing of this message in the run's learning" }]);
    if (learn === false && words !== undefined) throw invalid([{ field: "learn", reason: "not_allowed", message: "learn: false and said exclude each other: said is what learning keeps of the message, learn: false keeps nothing; send one" }]);
    // `question_asked_at`: the message is the answer to the question the run asked then (pending.asked_at), or
    // nothing. Checked in the write's turn below, against the run read there.
    const asked = body.question_asked_at;
    if (asked !== undefined && (typeof asked !== "string" || !asked)) throw invalid([{ field: "question_asked_at", reason: "wrong_type", message: "question_asked_at is a non-empty string when sent: the asked_at of the question the run waits on" }]);
    if (asked !== undefined && hostFiring) throw invalid([{ field: "question_asked_at", reason: "not_allowed", message: "A message for a trigger firing is the trigger's, never a person's answer: send it without question_asked_at." }]);
    // `expect_mode`: the message is written only as that mode (steer, answer, follow_up), read again in the write's
    // turn below; a steer or an answer never reopens a run that ended meanwhile (message's steerOnly).
    const expected = body.expect_mode;
    if (expected !== undefined && !MESSAGE_MODES.has(expected as string)) throw invalid([{ field: "expect_mode", reason: "not_an_option", message: "expect_mode is steer, answer or follow_up when sent: the mode the message is written as" }]);
    const token = body.follow_up_after;
    const target = typeof token === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(token) ? token.split(".").map(Number) : undefined;
    if (token !== undefined && (!target?.every(Number.isSafeInteger) || expected !== "follow_up" || asked !== undefined || hostFiring)) {
      throw invalid([{ field: "follow_up_after", reason: "not_allowed", message: "Use a completed_turn with expect_mode follow_up, without a question or firing." }]);
    }
    const turn = body.expected_turn_id;
    if (turn !== undefined && (typeof turn !== "string" || !turn.trim() || !target)) {
      throw invalid([{ field: "expected_turn_id", reason: "invalid", message: "Send a turn ID with a guarded follow-up." }]);
    }
    if (turn !== undefined) {
      if (!turnBudgets(await store.runs.launch(run.id))) {
        throw invalid([{ field: "expected_turn_id", reason: "not_allowed", message: "This run does not use turn budgets." }]);
      }
    }
    // `max_cost_usd`: the run's new, lower whole-run cap, written with the message (lowerCapOf).
    const lowerTo = body.max_cost_usd;
    if (lowerTo !== undefined && !(typeof lowerTo === "number" && Number.isFinite(lowerTo) && lowerTo > 0)) throw invalid([{ field: "max_cost_usd", reason: "wrong_type", message: "max_cost_usd is a number above 0 when sent" }]);
    if (lowerTo !== undefined && (expected === "steer" || expected === "answer" || asked !== undefined || hostFiring || token !== undefined)) throw invalid([{ field: "max_cost_usd", reason: "not_allowed", message: "max_cost_usd goes with the message that continues a stopped or waiting run: send it without expect_mode steer or answer, question_asked_at, follow_up_after or a firing." }]);
    // `max_turn_cost_usd`: what the turn this message opens may cost beside the run's cap (runs-over-store.ts message).
    const turnCost = turnCostOf(body.max_turn_cost_usd);
    // What the sender last read as the run's `after_message_id`: an older one is refused, checked again in the write.
    const after = body.after_message_id;
    if (after !== undefined && after !== null && typeof after !== "string") throw invalid([{ field: "after_message_id", reason: "wrong_type", message: "after_message_id is a message id, or null, when sent" }]);
    if (after !== undefined && hostFiring) throw invalid([{ field: "after_message_id", reason: "not_allowed", message: "after_message_id does not go with a firing." }]);
    const answer = await keyedMessage(store, req, id, body, Boolean(apiOnly()), async (key) => {
      // Before anything is read, sent or written for it. A repeat of a message taken while the setting was on is answered above.
      if (off) throw off;
      if (fileIds?.length && !messageFilesOn) throw unsupported("messages.files", `Files on a message are off on this server: its operator turns them on by starting it with ${MESSAGE_FILES_ENV}=1.`);
      if (fileIds?.length && filesUnchecked(req)) throw unsupported("messages.files", "This server checks each message's text before it is sent, and takes files only from its own backend: send the message without file_ids.");
      if (structured) validateAnswers(run, asked, answers);
      // Checked against the servers the run calls: its workspace's (its own, else its agent's), whoever sends it.
      const secrets = await handed((await store.runs.workspace(run.id)) ?? null);
      const toVersion = (now: RunMoment): Promise<RevisionMove> => revisionMove(now, { revision: body.revision as string, content: given, ...(body.effort !== undefined ? { effort: body.effort as string } : {}), keys: Object.keys(secrets.keys ?? {}), ownModelKey: secrets.model !== undefined });
      // Between two turns alone: a run that works, waits or ended otherwise is on the version its turn has.
      if (versioned && !hostFiring && run.terminalKind !== "completed") throw modeNotExpected(modeOf(run));
      const version = versioned && !hostFiring ? await toVersion(run) : undefined;
      const move = version ?? (signIn ? await signInMove(run, signIn) : moves ? await keyMove(run, secrets.model!, Object.keys(secrets.keys ?? {})) : undefined);
      const seal = versioned && hostFiring ? undefined : await messageSeal(run, secrets, move?.target, version?.on);
      const files = fileIds?.length ? await messageFiles(run.id, fileIds) : undefined;
      if (hostFiring) {
        // Written by the trigger's own door (trigger-targets.ts message) as the trigger's (its origin, its bound, its
        // conversation), never the caller's, the firing marked sent in the same write; a repeat writes nothing and
        // answers the same id, the firing's. Its launch secrets ride as a message's do.
        const mode = modeOf(run);
        const { key, replayed } = await triggers.handedMessage(body.trigger_firing, run.id, async (firing) => {
          // Read and checked as the firing's own, so a version the run can't go on with ends it as any refusal does.
          const now = versioned ? await needRun(run.id) : run;
          const to = versioned ? (now.terminalKind === "completed" ? await toVersion(now) : null) : undefined;
          const sealed = to ? await messageSeal(now, secrets, to.target, to.on) : seal;
          return targets.message({ kind: "message_run", run_id: run.id, input: {}, ...(firing.team ? { team: firing.team } : {}) }, { content: given }, firing.key, firing.from, firing.bound, { ...(firing.conversation !== undefined ? { conversation: firing.conversation } : {}), ...(firing.wake !== undefined ? { wake: firing.wake } : {}), handed: { admittedAt: firing.admittedAt, ...(sealed ? { sealed } : {}), ...(turnCost !== undefined ? { turnCost, beside } : {}), values: handedSecretValues(secrets), ...(secrets.model !== undefined ? { newKey: { beside } } : {}) }, ...(expected !== undefined ? { expectMode: expected as MessageMode } : {}), ...(to !== undefined ? { move: to } : {}) });
        });
        const { status, state } = await runStatusState(run.id);
        return { status: 202, body: { ...messageBody(run.id, key, mode, status, state), ...(versioned ? { agent_version: (await readView(req, run.id))?.agent_version } : {}) }, ...(replayed ? { headers: { "idempotent-replayed": "true" } } : {}) };
      }
      // A console key's or session's message is put to the launch hook's host first (message-check.ts), as it would be
      // written: refused, or unanswered, nothing is written.
      // What the message hands and what the run holds before the check waits on the host: the text the host checks is cut
      // of these, and what is written (its content and its said, which the run's learning keeps) of these and of what the
      // run holds when it is written, both. An end that erases the run's values while the host answers, or a message that
      // hands the run another meanwhile, leaves neither in it.
      // The host's text is cut as it is made, of these and of what the run holds then (`cutFor`, read again: another
      // message may hand the run one while the check reads the run); what is written is cut of `cutFor` too, and shows
      // nothing the host's text did not (furtherCut).
      const heldNow = async () => [...(structured ? serverSecrets() : []), ...(await heldValues(run.id))];
      let cutFor = [...handedSecretValues(secrets), ...(await heldNow())];
      let hostText: string | undefined;
      const checked = await checkMessage(req, run, async () => {
        cutFor = [...cutFor, ...(await heldNow())];
        const text = structured ? answerWords(cutHanded(answers, cutFor)) : given;
        return (hostText = cutHanded(text, cutFor));
      });
      // Its mcp_auth and model_key replace the run's in the steer's own write, so the turn it starts uses them.
      // In its agent's delete turn (runWrite): a message that may open the run again never lands under its purge.
      // Its text is cut of what it hands and of what the run holds, read in that turn (cutHeld).
      // The store checks the version of the view that identified the question before writing the command.
      // A keyed steer never opens another turn. Record its acknowledgement with the
      // command, before the runner can move on or the connection can lose the reply.
      const snapshot = target || move ? { status: "queued", state: "working" } as const
        : key && asked !== undefined && (expected === undefined || expected === "answer") ? { status: "working", state: "working" } as const
        : key && expected === "steer" ? await runStatusState(run.id) : undefined;
      // A keyed message that names no mode keeps its acknowledgement with the command too. Its mode is known only at the
      // write, so what a retry reads is the run as it was before it, and a run it opened again as queued.
      const before = key && !snapshot ? await runStatusState(run.id) : undefined;
      const acknowledge = (mode: MessageMode, messageId: string, view: { status: Status; state: State }) =>
        ({ status: 202, body: { ...messageBody(run.id, messageId, mode, view.status, view.state), ...(lowerTo !== undefined ? { max_cost_usd: lowerTo } : {}), ...(version ? { agent_version: version.version } : {}) } });
      const liveBy = callerNow();
      const write = (attempt: number): ReturnType<typeof message> => runWrite(run.agentId, run.id, async () => {
        // Capture the view version before reading the question. A second replica can
        // enter its own runWrite while this one is preparing the command.
        const question = asked ?? (expected === "answer" ? run.questionAskedAt : undefined);
        // A figure for the turn is written only to the run as read here, under the same mark: never into a turn another
        // message opened meanwhile.
        const mark = question === undefined && expected !== "answer" && turnCost === undefined ? undefined : await store.runs.listMark(run.id);
        // The run as it is now when the host was asked: it may have moved on (ended, its agent archived, waiting on an
        // approval) while it answered, and the message goes to the run it finds, answered as what it became.
        const now = question === undefined && expected === undefined && !checked && turnCost === undefined ? run : await needRun(run.id);
        const questions = structured ? validateAnswers(now, asked, answers) : undefined;
        if (target && now.terminalKind !== "completed" && !now.loginStopped) throw turn ? staleTurn() : modeNotExpected(modeOf(now));
        if (expected !== undefined && !takesAs(now, expected as MessageMode)) throw modeNotExpected(modeOf(now));
        if (question !== undefined && (mark === undefined || now.questionAskedAt !== question || now.ambiguousQuestion)) {
          const why = now.ambiguousQuestion ? "the question timestamp is ambiguous" : now.questionAskedAt === undefined ? "the run waits on no question now (answered meanwhile, or it went on)" : `the run waits on another question, asked at ${now.questionAskedAt}`;
          throw new ApiError("precondition_failed", `Not sent: ${why}. Read the run again.`, { details: { reason: "question_not_pending", question_asked_at: now.questionAskedAt ?? null } });
        }
        let content: string;
        let said: string | undefined;
        let forget = learn === false;
        let kept: typeof answers;
        if (structured && questions) {
          const values = [...cutFor, ...(await heldNow())];
          kept = toldWhereAsked(questions, cutHanded(answers, values));
          validateAnswers(now, asked, kept);
          const own = answerWords(kept);
          if (cutHanded(own, values) !== own || (hostText !== undefined && !furtherCut(own, hostText))) throw messageRefusal(UNCHECKED_TEXT)!;
          const shares = kept.some((one) => one.given?.live);
          const wrong = shares && (liveBy === undefined || !(await takesLive(store, run.id))) ? kept.findIndex((one) => one.given?.live) : -1;
          if (wrong >= 0) throw invalid([{ field: `answers[${wrong}].given.live`, reason: "not_allowed", message: "This run reads no place as it changes: give the place once, without live." }]);
          if (!own || [...own].length > SAID_MAX || givesWhatStays(kept)) forget = true;
          if (!forget) said = own;
          content = cutHanded(answerText(questions, kept), values);
        } else {
          content = await cutHeld(run.id, given, cutFor);
          if (hostText !== undefined && !furtherCut(content, hostText)) throw messageRefusal(UNCHECKED_TEXT)!;
          said = typeof words === "string" ? await cutHeld(run.id, words, cutFor) : undefined;
        }
        if (after !== undefined) await refuseSuperseded(store, run.id, after as string | null);
        let lower: LowerCap | undefined;
        if (lowerTo !== undefined) {
          // The row first: a view read after it is no older than the stop the write is fenced on.
          const row = (await store.runs.get(run.id))!;
          lower = await lowerCapOf(store, row, await readView(req, run.id) as Record<string, any>, lowerTo as number);
        }
        // The place shared from now on (live-place.ts), in the message's own write. Such an answer always has its question's
        // mark: readAnswers and validateAnswers refuse one that names no open question.
        const shared = kept?.find((one) => one.given?.live)?.given;
        const settings = shared && liveBy !== undefined ? await liveRows(store, run.id, liveBy, shared, Date.now()) : undefined;
        const alone = kept?.map((one) => (one.given?.live ? { ...one, given: Object.fromEntries(Object.entries(one.given).filter(([name]) => name !== "live")) } : one));
        const unshared = settings && { content: cutHanded(answerText(questions!, alone!), [...cutFor, ...(await heldNow())]), answers: alone! };
        const personDay = zone === undefined ? undefined : await dayWithMessage(store, run.id, zone, arrived);
        const sent = () => message(store, now, content, {
          env, by: liveBy, ...(personDay !== undefined ? { personDay } : {}),
          ...(lower ? { lower, beside } : {}),
          ...(turnCost !== undefined ? { turnCost, beside } : {}),
          ...(files ? { files, beside } : {}),
          ...(secrets.model !== undefined ? { newKey: { beside } } : {}),
          ...(after !== undefined ? { afterMessageId: after as string | null } : {}),
          ...(mark !== undefined && now.questionAskedAt ? { questionMark: mark, beside, ...(settings ? { settings, unshared } : {}) } : {}),
          ...(mark !== undefined && turnCost !== undefined && !now.terminal && !now.questionAskedAt ? { turnMark: mark } : {}),
          ...(target ? { completed: { epoch: target[0]!, endedAt: target[1]!, expectedTurnId: turn } } : {}),
          ...(move ? { relaunch: move.relaunch } : {}), ...(version ? { revision: version.revision } : {}),
          ...(key && snapshot ? { receipt: (mode: MessageMode, messageId: string) => ({ ...key, answer: acknowledge(mode, messageId, snapshot) }) } : {}),
          ...(key && before ? { anyMode: true, receipt: (mode: MessageMode, messageId: string) => ({ ...key, answer: acknowledge(mode, messageId, mode === "follow_up" ? { status: "queued", state: "working" } : before) }) } : {}),
          ...(kept !== undefined ? { questionAnswers: kept, answers: "question" as const } : {}),
          ...(said !== undefined ? { said } : {}), ...(forget ? { learn: false as const } : {}), ...(seal ? { launchSealed: seal } : {}), ...(beforeSubmit() ? { beforeSubmit: beforeSubmit() } : {}), ...(!structured && (expected === "steer" || expected === "answer") ? { steerOnly: true } : {}) });
        const stays = givesWhatStays(kept);
        return stays ? givePlace(store, run.id, stays, sent) : sent();
      }).catch(async (error: unknown) => {
        if (!(error instanceof CommandRaced)) throw error;
        if (turnCost !== undefined && asked === undefined && run.questionAskedAt === undefined) {
          if (attempt < 3) return write(attempt + 1);
          throw new ApiError("unavailable", "The run changed while this message was written, so it was not. Send it again with its original key.");
        }
        const current = await needRun(run.id);
        if (current.questionAskedAt && !current.ambiguousQuestion && current.questionAskedAt === (asked ?? run.questionAskedAt)) {
          // Releasing the runner's claim can move the mark without changing the question.
          // CommandRaced rolled back the write. Recheck the run and text under a fresh mark.
          if (attempt < 3) return write(attempt + 1);
          throw new ApiError("unavailable", "The run changed while answering. Retry the same answer with its original key.");
        }
        throw new ApiError("precondition_failed", "The question is no longer pending.", { details: { reason: "question_not_pending", question_asked_at: current.questionAskedAt ?? null } });
      });
      const { mode, messageId, acknowledgement } = await write(1);
      // Written, and by a person: a trigger's or a wake's went its own way above.
      await triggers.personWrote(run.agentId, run.id, runTeams(env));
      return acknowledgement ?? acknowledge(mode, messageId, snapshot ?? await runStatusState(run.id));
    }, turn === undefined ? undefined : "message").catch((error: unknown) => { throw versioned ? reasoned(error) : error; });
    return send(res, answer.status, answer.body, answer.headers);
  }

  async function answerApproval(req: IncomingMessage, res: ServerResponse, id: string, second: string | undefined) {
    // The owner's answer to a tool call that waits for approval (tool-gate.ts): the first answer wins.
    const run = await needRun(id);
    const body = await bodyOf(req);
    const issues: InputIssue[] = unknownFields(body, BODY_FIELDS.answerApproval);
    if (body.confirm_destructive !== undefined && body.confirm_destructive !== true) issues.push({ field: "confirm_destructive", reason: "wrong_type", message: "confirm_destructive is true when sent: the second confirm of a destructive call's allow" });
    if (body.decision !== "allow" && body.decision !== "deny") issues.push({ field: "decision", reason: body.decision === undefined ? "missing" : "not_an_option", message: "decision is allow or deny" });
    if (body.note !== undefined && (typeof body.note !== "string" || body.note.length > 2000)) issues.push({ field: "note", reason: "wrong_type", message: "note is a string of at most 2000 characters" });
    if (issues.length) throw invalid(issues);
    // A note is cut as a message is, in the turn that writes it (cutHeld): refused when the seal does not open here.
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim() : undefined;
    // A note is words the run's model reads (a deny's: tool-gate.ts refusedText), so it is sent only to a run that is
    // not its host's to drive (hostDrivenOf), or by the host of one on a computer it named. Any other answer with a note
    // is refused, nothing written, so its owner knows and answers again without one; a launch that
    // cannot be read just now to say is a retryable 503 (hostDrivenOf), nothing written. An answer with no note reads none.
    const driven = note === undefined ? undefined : await hostDrivenOf(store.runs, run.id, `Run ${run.id}'s launch could not be read just now, so whether its agent may read a note is unknown. Nothing was answered: send it again.`);
    if (driven && !(driven === "existing_computer" && byServerToken(req))) throw new ApiError("not_continuable", NOTE_REFUSED[driven], { details: { reason: driven } });
    await runWrite(run.agentId, run.id, async () => approve(store, run, decodeRouteParam(second!, "answerApproval"), body.decision as "allow" | "deny", note === undefined ? undefined : await cutHeld(run.id, note), body.confirm_destructive === true, callerNow()));
    return empty(res);
  }

  return { stop, stopRun, stopAtComputer, pauseOrResume, archive, deleteRun, cancelRun, sendMessage, answerApproval };
}
