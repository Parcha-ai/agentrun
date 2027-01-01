// A run's move to another version of its agent, by one message between two turns (MessageCreate `revision`, taken from the
// host's own requests alone: routes/run-commands.ts). The run, its conversation, its folder, its spend and its caps stay.
// What its launch took from the version is read again from the new one, as a start of it is prepared and with a start's
// checks (runs-over-store.ts prepareLaunch): the model, the effort, the tools it is given and their providers. The message,
// the launch, the version and the credentials are one write (Runs.reopen `revision`), so a turn reads all of one version or
// all of the other.
//
// A run stays on its harness and its computer: a conversation is its harness's own, and what a run left on a computer is
// there. Every refusal comes before anything is written, with one of REVISION_CODES in its details.
import type { AgentEntry } from "./agents-store.js";
import type { Revision } from "./agent-rows.js";
import { type ComputerSetting, computerOfPlace, type Definition, outlastsRun, type PlaceView, sameComputer, settingOfDefinition } from "./computer-setting.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { type DeviceKind, stays } from "./device-kinds/index.js";
import { existingComputerBody } from "./existing-computer-start.js";
import { harnessOfBody } from "./harness.js";
import { harnessOf } from "./harness-table.js";
import type { McpPin } from "./mcp-gateway.js";
import type { AccessMove } from "./model-access-move.js";
import { nativeOf } from "./native/binding.js";
import { RUN_EGRESS_NONE } from "./run-egress.js";
import { launchBody, readRevisionMoves, revisionMovesBody, type RunLaunch } from "./run-launch.js";
import { limitsBody } from "./run-limits.js";
import type { ModelKeyTarget } from "./run-model-key.js";
import type { MonidPinBody } from "./store/agent-body.js";
import { prepareLaunch, type StartDeps, TurnSince } from "./runs-over-store.js";
import { sourceSyncOf } from "./source-sync/types.js";
import { isObject, type Json } from "./validate.js";

export const REVISION_FIELD = "revision";
/** The `details.reason` of each refusal of a move. */
export const REVISION_CODES = { unknown: "revision_unknown", harness: "revision_harness", computer: "revision_computer", repo: "revision_repo", kind: "revision_run_kind", run: "revision_run_state" } as const;
/** What a version says that its agent is never told: a change of these alone leaves the conversation as it is. */
const UNTOLD: ReadonlySet<string> = new Set(["model", "thinking", "maxCostUsd", "inputSchema", "learning", "approvals"]);

/** What a move writes with its message. */
export interface RevisionMove extends Pick<AccessMove, "relaunch"> {
  /** Where the run's model requests go from this message on. */
  readonly target: ModelKeyTarget;
  /** The version the run is on when the message is written, and the one it is on after it. */
  readonly revision: { readonly from: string; readonly to: string };
  /** The version it moves to: whose tool keys its credentials are checked against. */
  readonly on: Revision;
  /** That version's number, as the message's answer says it. */
  readonly version: number;
}

const issue = (field: string, message: string, reason = "not_allowed"): InputIssue => ({ field, reason, message });

/** What is wrong with a message body that names a version, before anything is read of the run. */
export function revisionBodyIssues(body: Json): InputIssue[] {
  if (body.revision === undefined) return body.effort === undefined ? [] : [issue("effort", "effort goes with revision: a message alone leaves the run's effort as it is.")];
  const out: InputIssue[] = [];
  if (typeof body.revision !== "string" || !body.revision) out.push(issue(REVISION_FIELD, "revision is the id of a version of the run's agent.", "wrong_type"));
  if (body.effort !== undefined && typeof body.effort !== "string") out.push(issue("effort", "effort is a string when sent.", "wrong_type"));
  if (body.expect_mode !== undefined && body.expect_mode !== "follow_up") out.push(issue("expect_mode", "A message with revision starts the run's next turn: send expect_mode follow_up, or none."));
  for (const field of ["question_asked_at", "answers", "max_cost_usd", "model_access"]) if (body[field] !== undefined) out.push(issue(field, `A message with revision starts the run's next turn on that version, so it takes no ${field}.`));
  return out;
}

/** A message with `revision` refused for what the run is (it was stopped, it has ended, …): every 409 it gets says a
 *  `details.reason`, its own where it has one. */
export function reasoned(error: unknown): unknown {
  if (!(error instanceof ApiError) || error.code !== "not_continuable") return error;
  const details = isObject(error.extra.details) ? error.extra.details : {};
  return typeof details.reason === "string" ? error : new ApiError(error.code, error.message, { ...error.extra, details: { ...details, reason: REVISION_CODES.run } }, error.headers);
}

const refused = (reason: string, message: string, more: Json = {}): ApiError => new ApiError("not_continuable", message, { details: { reason, ...more } });

/** Why a run started so stays on the version it is on, by a word for its kind; undefined for one that moves. */
function keptKind(launch: RunLaunch, from: Revision, to: Revision): { kind: string; words: string } | undefined {
  if (from.kind !== "agentic" || to.kind !== "agentic") return { kind: "workflow", words: "one of the two versions is a workflow" };
  if (launch.native || nativeOf(from.body) || nativeOf(to.body) || launch.sdk || launch.cli_learning) return { kind: "native", words: "its own source runs it" };
  if (launch.pane !== undefined) return { kind: "pane", words: "a person drives it in a terminal" };
  if (launch.hold) return { kind: "held", words: "it holds its computer for its owner" };
  if (launch.mediaProgram) return { kind: "media", words: "it runs a media program" };
  if (launch.sourceProject || sourceSyncOf(from.body) || sourceSyncOf(to.body)) return { kind: "project", words: "its project came with the version it is on" };
  if (launch.modelAccess || launch.modelAccessMoved || launch.modelAccessMoves) return { kind: "model_login", words: "it was started on a model login its host supplies" };
  return undefined;
}

const stable = (value: unknown): string =>
  JSON.stringify(value, (_key, one: unknown) => (isObject(one) ? Object.fromEntries(Object.entries(one).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : one)) ?? "";
/** What a version pinned of its servers' tools when it was saved, as its agent is told them: a save after a server changed
 *  one is another version with an equal body. A server's address and its prices are not told. */
const pinned = (of: Revision): unknown => {
  const { mcpPin, monidPin } = of as { mcpPin?: McpPin | null; monidPin?: MonidPinBody | null };
  return [Object.entries(mcpPin ?? {}).map(([name, { tools }]) => [name, tools]), Object.entries(monidPin ?? {}).map(([name, { description, input }]) => [name, description, input])]
    .map((rows) => rows.sort(([a], [b]) => (a as string < (b as string) ? -1 : 1)));
};
/** What a run on `of` tells its agent: its instructions, tools, skills and all else but UNTOLD, its servers' tools as it
 *  pinned them, and the tools its launch gave it or left out. */
const told = (of: Revision, launch: Pick<RunLaunch, "defaultTools" | "toolsLeftOut">): string =>
  stable([Object.fromEntries(Object.entries(of.body as Json).filter(([key]) => !UNTOLD.has(key))), pinned(of), [...(launch.defaultTools ?? [])].sort(), (launch.toolsLeftOut ?? []).map(({ tool }) => tool).sort()]);

const computerOf = (body: unknown, launch: Pick<RunLaunch, "place">): ComputerSetting =>
  settingOfDefinition(body as Definition)?.computer ?? computerOfPlace(launch.place as PlaceView);
/** Whether a run's next claim finds what the last one left: the same kind of computer at the same provider, and for one kept
 *  between runs the same settings of it, since it is the agent's own. */
function sameMachine(a: ComputerSetting, b: ComputerSetting): boolean {
  if (a.kind !== b.kind || (a.kind !== "none" && b.kind !== "none" && a.provider !== b.provider)) return false;
  const kept = (one: ComputerSetting) => (one as { persistent?: unknown }).persistent === true;
  return !(kept(a) || kept(b)) || sameComputer(a, b);
}

/** The launch fields a version decides, which a move takes from the new version's own preparation; every other is the run's. */
const OF_VERSION = ["model", "effort", "plane", "default_tools", "tools_left_out"] as const;

/** The move of run `run` to version `to` of its agent `entry`, from `from`, the version it is on; `launch` is its launch.
 *  `effort`: the level a person picked for it, else the new version's own holds. `keys` and `ownModelKey`: the tool keys the
 *  message hands, by name, and whether the run goes on on a model key of its caller's. `holds`: what the run, or one of
 *  its team, was given from a person's device that stays with it. */
export async function revisionMoveOf(
  deps: StartDeps, entry: AgentEntry, run: { readonly id: string; readonly epoch: number; readonly endedAt: number | null }, launch: RunLaunch | undefined, from: Revision, to: { readonly revision: Revision; readonly version: number } | undefined,
  { asked, content, effort, keys, ownModelKey, holds }: { readonly asked: string; readonly content: string; readonly effort?: string; readonly keys: readonly string[]; readonly ownModelKey: boolean; readonly holds: () => Promise<DeviceKind | undefined> },
): Promise<RevisionMove> {
  if (!to) throw new ApiError("input_invalid", `${asked} is not a version of the agent ${entry.agent.id}.`, { fields: [issue(REVISION_FIELD, `${asked} is not a version of the agent ${entry.agent.id}.`, "not_an_option")], details: { reason: REVISION_CODES.unknown } });
  if (!launch) throw new ApiError("unavailable", `Run ${run.id}'s launch could not be read just now: send it again.`);
  const { version } = to;
  let next = to.revision;
  const kept = keptKind(launch, from, next);
  if (kept) throw refused(REVISION_CODES.kind, `This run stays on the version it is on: ${kept.words}. Start a new run on the new version.`, { kind: kept.kind });
  const harness = launch.harness ?? harnessOfBody(from.body);
  if (harnessOfBody(next.body) !== harness || !harnessOf(deps.planeEnv(), harness)?.movesRevision) throw refused(REVISION_CODES.harness, harnessOfBody(next.body) !== harness ? `This run stays on the version it is on: it runs on ${harness}, and that version on ${harnessOfBody(next.body)}. Start a new run on the new version.` : `This run stays on the version it is on: a run on ${harness} does not move to another. Start a new run on the new version.`);
  const [ownBody, nextBody] = [from.body as { repo?: string; maxCostUsd?: number }, next.body as { repo?: string; maxCostUsd?: number }];
  if (ownBody.repo !== nextBody.repo) throw refused(REVISION_CODES.repo, "This run stays on the version it is on: its folder holds the other version's repository. Start a new run on the new version.");

  // Pinned as a start pins it, before what the two versions say of their tools is compared.
  if (deps.pinFirst) next = await deps.pinFirst(next, entry.agent.id);
  // A start of the new version as this run would make it, for its checks and what it resolves: its own cap (or none, never
  // the version's), budgets and denies. Its input was checked when it came, its disk and its files are where they are.
  const { maxCostUsd: _cap, ...uncapped } = nextBody;
  const cap = launch.maxCostUsd;
  const disk = launch.archilDisk;
  const { launchDiskOf: _disk, paneDiskOf: _pane, boundRepos: _repos, ...rest } = deps;
  const asRun: StartDeps = {
    ...rest,
    inputIssuesOf: async () => [],
    ...(disk ? { launchDiskOf: async () => disk } : {}),
    // The machine stays in the region its start found, wherever a new one's would be now.
    existingMachine: (named) => deps.existingMachine(named, launch.existingComputer?.region),
  };
  const body: Json = {
    input: { content },
    ...(cap !== undefined ? { max_cost_usd: cap } : {}),
    ...(launch.limits ? { limits: limitsBody(launch.limits) } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(launch.toolSettings ? { tool_settings: launch.toolSettings as Json } : {}),
    ...(disk ? { archil_disk: { disk_id: disk.diskId } } : {}),
    // A run with no network stays held to it: the new version is checked as such a start of it is (run-egress.ts).
    ...(launch.egress === RUN_EGRESS_NONE ? { egress: launch.egress } : {}),
    // It stays on the computer its host named, whatever computer either version has.
    ...(launch.existingComputer ? { computer: existingComputerBody(launch.existingComputer) } : {}),
  };
  const { launch: prepared } = await prepareLaunch(asRun, entry, body, { revision: { ...next, body: cap === undefined ? uncapped : next.body } as Revision, keys, ...(ownModelKey ? { ownModelKey: true as const } : {}) });
  if (!launch.existingComputer && !sameMachine(computerOf(from.body, launch), computerOf(next.body, prepared))) throw refused(REVISION_CODES.computer, "This run stays on the version it is on: that version runs on another computer. Start a new run on the new version.");

  // What the person may have given it from their device stays with this run: never on a computer that outlasts it. One on
  // such a computer already, from before a start looked at that, moves as it did.
  const outlasts = outlastsRun(next.body as Definition) && !outlastsRun(from.body as Definition);
  // A launch that does not say what it was offered may have been read by what the server offered since.
  const unsaid = outlasts && launch.deviceAnswers === undefined;
  // And one that was offered no such thing may hold one all the same: a worker of its team was given it.
  const refuseOutlasting = async (): Promise<void> => {
    if (outlasts && (launch.deviceAnswers?.some(stays) || (await holds()) !== undefined)) throw refused(REVISION_CODES.computer, "This run stays on the version it is on: that version's computer keeps files after a run, and this run may hold, or ask for, things from a person's device that must not outlast it. Go on with the version it has, or start a new run on the new version.");
  };
  await refuseOutlasting();
  // The end that was asked up to: a turn since then may have been given one.
  let askedTo = `${run.epoch}.${run.endedAt}`;

  const moves = from.id !== next.id;
  // What its host asked of its learning at its start is the run's own; any other is its version's, and ends with it. A run
  // that began without learning stays without: learning reads all of a run, and its earlier turns were another version's.
  const learns = prepared.learning !== undefined || launch.learning?.settings !== undefined || launch.learning?.use === true;
  const anew = moves && told(from, launch) !== told(next, prepared);
  const fresh = launchBody(prepared) as Json;
  return {
    revision: { from: from.id, to: next.id }, on: next, version,
    target: { kind: "agentic", model: moves ? prepared.model : launch.model },
    relaunch: (was, { messageId, afterTurn, at }) => {
      if (!isObject(was)) throw new ApiError("unavailable", `Run ${run.id}'s launch could not be read just now: send it again.`);
      if (outlasts && afterTurn !== askedTo) throw new TurnSince(async () => {
        await refuseOutlasting();
        askedTo = afterTurn;
      });
      // The same version again: only the effort a person picked is new.
      if (!moves) return effort === undefined || fresh.effort === undefined ? was : { ...was, effort: fresh.effort };
      const own = Object.fromEntries(Object.entries(was).filter(([key]) => !(OF_VERSION as readonly string[]).includes(key) && !(key === "learning" && !learns)));
      return {
        ...own,
        // It is offered nothing from here on.
        ...(unsaid ? { device_answers: [] } : {}),
        ...Object.fromEntries(OF_VERSION.flatMap((key) => (fresh[key] === undefined ? [] : [[key, fresh[key]]]))),
        revision_moves: revisionMovesBody([...(readRevisionMoves(was.revision_moves) ?? []), { from: from.id, to: next.id, messageId, afterTurn, at, anew }]),
      };
    },
  };
}
