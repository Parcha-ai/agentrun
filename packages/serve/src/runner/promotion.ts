// Promotion, at a run's claim (champion/challenger, shadow deployment): the learned workflow that fits the run's input
// serves first only when its digest is promoted (learn/promote.ts). Promote once: a digest with no record yet, the learning
// folder's newest revision, is checked once (startCheck): a replay run of it (RunLaunch.replay, at workflow cost) on the
// input of each of the agent's last compile_after completed runs of its own (its definition's `learning`,
// learning-setting.ts), the agent taking the runs meanwhile. A later claim that finds every check run ended judges each
// field (agree_on's, else the whole answer) against its best known answer, the agent run's grade's expected answer, else
// the agent's own recorded answer (learn/field-check.ts check), and promotes the digest when, of the inputs it ran on, it
// answered at least alone_min alone and every field passes; else it is held, its record naming the failing fields and
// keeping the inputs it disagreed on, which the agent's next run's compile
// turn reads to write its one recompile (learn/compile.ts); that revision is checked the same way, once, and a hold of
// it stops (nothing compiles again). A check-promoted digest is never checked again: no grade, no refit, no queue, no
// second replay. Every reserved input counts: one whose replay run was never created, or never ended, by the check's
// deadline is a failed input. With nothing to check it on (no input of the agent's it takes, or every input skipped at a
// write) it is never promoted: it stops, its record naming why (stopUnchecked), and asks no recompile.
//
// The champion keeps serving meanwhile: while the folder's revision (the challenger) is checked, or once it is held, the
// digest promoted last (learn/promote.ts championOf) serves the run, read from the learning commit its record names. Only
// the money rule (workflow-first.ts) stops it. Who serves is the champion alone, read at every run's claim, a queued run's
// included (servingNow): a digest's own promote record never serves it once another digest was promoted after it. A run
// already executing (an earlier claim of it served a workflow first) keeps that revision (keptFor). A serving revision
// this release's workflow DSL refuses (a key an older release took, say) is held at the claim that finds it, once per
// digest, its reason the DSL's (holdRefused): the run hands back as before, and the hold asks the one recompile. A
// serving revision its owner corrected after its promotion (a correction merged since: learning-end.ts correctedSince) is
// held the same way at the first claim of a run it would serve (holdCorrected): that run is the agent's, which reads the
// correction under # Learned, and its end asks the hold's one revise; the revision serves once its own check passes.
// One check at a time: a check at work finishes (a revision newer than it waits, and decides it first: settleAhead). The
// check is reserved before any of its replay runs starts: its replaying record, naming the runs it will start, is kept
// only while no other revision of the workflow replays (the rival check in the same guarded write), so two claims of two
// revisions at once start one check. A reserved run not created yet is pending, never ended: a claim between the
// reservation and the creates decides nothing, and a launch interrupted there (a crash, a failed create) is finished by a
// claim REPLAY_LAUNCH_GRACE_MS on, each run under its reserved id on the input its record names (relaunch), with the
// launch its record chose when it was reserved (PromotionRecord.launch: model, revision, credentials), never the finishing
// claim's. Every decision is acted on (replay runs started, runs cancelled) only by the claim whose write kept it
// (learn/promote.ts Recorded.won). A check decided with runs still at work (its deadline passed) cancels them. A replay
// run's claim refuses it unless its revision still replays (replayClaimed), so a cancel lost to a crash or a failed write
// never leaves one running.
// A replay never repeats a side effect and runs with what a served run of the agent has (learn/replay-calls.ts, SPEC B4):
// each call node's tool is a read or a write; a read runs live through a cache seeded from the agent's recorded calls, a
// write is answered only from that recording (same tool, same canonical arguments) and is never sent, and an input whose
// workflow needs a write the recording does not have is skipped (counted in the record's check.outcomes, never scored); a
// check whose every input was skipped holds the revision in those words, or, when the tool that stopped them is an MCP
// tool its server listed with no readOnlyHint, naming it (check.skipped_tools). Its credentials resolve at its claim as
// any run's of the agent do: saved ones from the server's store, and the per_run MCP credentials the run whose claim
// reserved it was handed (its record's launch.handed_from), sealed anew for the replay run alone (startReplay), never
// opened outside the claim.
// Its owner may start one too (askReplay, POST .../revisions/{digest}/replays): a held revision re-checked, or an edited
// one, on the inputs it was last checked on or the agent's newest, decided by the same settleCheck, at a claim that lays
// it or at its read (replayView), so its records are a claim-started check's.
// With learning.answer_step_down (learn/step-down.ts), a claim that finds its laid revision promoted and serving an
// auditable run writes that revision with its answering step on the fast tier as the agent's newest (stepDownAfter),
// which the next claim checks as any revision is (its records marked `step_down`, its inputs the agent's own answers
// alone); its champion meanwhile, and once it is held, is the revision it stepped down from, whose text then goes back
// to the folder. A step-down serves no run its audit can't rebuild, nor any once the setting is off: the revision it
// stepped down from serves those (servingNow's pick).
import { sdkSourceProblem } from "../sdk/sources.js";
import { sourceSyncOf } from "../source-sync/types.js";
import type { AuxiliaryAdmitter } from "../source-sync/auxiliary.js";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { LearnedWorkflow } from "../learning.js";
import { LEARNING_LABEL } from "../learning.js";
import { answerStepDownOf, type CheckLoop, draftsEarly, loopOf, runLearningOf } from "../learning-setting.js";
import { STEP_DOWN_BACK, STEP_DOWN_GONE, stepBackKey, stepDownBar, stepDownKey, stepDownText } from "../learn/step-down.js";
import { learningOfAgentNow } from "../agent-run-learning.js";
import { LEARNED_WORKFLOW_TOOL } from "../learned-workflow.js";
import { launchBody, readLaunchBody, type RunLaunch } from "../run-launch.js";
import { uuidv7 } from "../ids.js";
import { FINAL_STATES, RunFinal, RunPurged, type RunRow, type Store, StoreConstraint } from "../store/store.js";
import { openRunLaunch, sealHandedLaunch } from "../store/seal.js";
import { type AtRunEnd, LEARNING_CHILD_MS, learningChildrenOf, noteLearningChild, RUN_CAP_MIN_USD } from "../learning-work.js";
import { correctedSince, learningRoomOf, type RoomReads } from "./learning-end.js";
import { workflowCallsIn } from "../learning-cost.js";
import { WORKFLOWS_DIR } from "../learn/workflow-draft.js";
import { isCliRecord, piShaped, runEntries, runTimeline } from "../store-reads/journal.js";
import { rootAnswerRow } from "../timeline/index.js";
import type { McpPin } from "../mcp-gateway.js";
import { wireName } from "../catalog.js";
import { AUDIT_READ_TOOLS } from "../learn/audit.js";
import { runRevision } from "../default-tools.js";
import { runDiskKept } from "../archil-settings.js";
import { type ReplayActions, pinAnnotations, type Recorded, recordedCalls, type ReplayCalls, replayCalls, type Skipped, SKIPPED_WRITE, toolClassOf, toolWord, unmarkedWords } from "../learn/replay-calls.js";
import { listed } from "../learning-words.js";
import { isObject, type Json } from "../validate.js";
import { builtinHarness } from "../harness-table.js";
import { settingOfDefinition } from "../computer-setting.js";
import type { AgenticBody, RevisionRow } from "../store/index.js";
import { holdsPlace } from "../given-place.js";
import { agentRun, completedRun, deniedInLaunch, lastOwnRuns, lastRunsOf, newCompileAttempt, ownPageSize, sinceReset, STOP_RESTARTS, stoppedRecord, stopsOf } from "../learn/compile.js";
import { agentDigest, answerAt, answerValue, type CheckBar, type CheckDisagreement, type CheckKnown, type CheckRecord, type CheckTurns, checkShares, CHECK_TEXT_MAX, championOf, compareAnswers, type Compared, comparedGrade, comparedOf, correctionCounts, gradesOf, knownAnswerText, type PromotionRecord, promotionOf, promotionStartOf, promotionsOf, recordPromotion, servedLastOf, type ReplayLaunch, type ReplayOutcomes, type ReplayScore, replayingOf, sameAnswer, type SkippedTool, skippedToolsOf, valueAtPath } from "../learn/promote.js";
import { CORRECTIONS_CAP, correctionWords } from "../learn/corrections.js";
import { check as checkFields, type CheckInput, type CheckTally, type FieldAnswers, jointSaid, KNOWN, READABLE_MIN, tallyOf, unreadWords } from "../learn/field-check.js";
import { sendCommand } from "./commands.js";
import { ClaimRefused } from "./loop-contract.js";
import { LearningMerged, readView, learningOf, writeLearning } from "../learn/rows.js";
import { type FirstChoice, fits, laidFor, type Promoted, type ReplayOutcome, servedOf, type Serving, workflowDigest, workflowFirstOf } from "./workflow-first.js";
import { excerptShown } from "../redact/secrets.js";
import { dslRefusalOf } from "../learn/workflow-draft.js";
import type { Shown } from "../learning.js";
import { workflowsAt } from "./learning-seed.js";
import { held } from "./held.js";
import { endRepairPending } from "./end-repair.js";

/** A replay run still not ended this long after its replay started counts as failed (no evidence), and is cancelled once
 *  the replay is decided without it. */
export const REPLAY_DEADLINE_MS = 60 * 60 * 1000;
/** A reserved replay run still not created this long after its record was reserved is a launch that was interrupted (the
 *  reserving claim crashed, or its create failed): the next claim creates it (relaunch). Before then it is pending. */
export const REPLAY_LAUNCH_GRACE_MS = 5 * 60 * 1000;

export interface PromotionDeps {
  readonly store: Store;
  readonly admitAuxiliary?: AuxiliaryAdmitter;
  /** Why model spend beside the claimed run is skipped (claim-secrets.ts claimSpendOff). Absent: it runs. */
  readonly spendOff?: (what: string) => string | undefined;
  /** Whether the claim holds its run's own model key now (claim-secrets.ts keyedNow): its check's replay runs then spend
   *  on that key, started at the run's end (`atEnd`) out of what its cap leaves. Absent: never. */
  readonly keyed?: () => boolean;
  /** Where the claim queues what starts at its run's end (learning-work.ts atRunEnd). */
  readonly atEnd?: AtRunEnd;
  /** The claim's own reads for its learning work's room under its turn's guard (learning-end.ts RoomReads, guardRoomOf):
   *  its fenced turn budget, and what its paid steps and computers hold open now. Absent: no room under the guard. */
  readonly roomReads?: RoomReads;
  /** Set on a check started from `atEnd`: it is not queued again. */
  readonly ending?: true;
  /** Set on the check of a revision the claimed run wrote at its own end (checkWritten): that run, its answer given, is
   *  one of the check's inputs and counts toward the runs the check waits for. */
  readonly own?: true;
  readonly agentId: string;
  /** The run being claimed: never one of its own check's inputs. Absent: no run is claimed (a person's replay, and its
   *  read): no run served first to keep, none whose per_run MCP credentials a replay is handed. */
  readonly runId?: string;
  /** The revision the claimed run runs: its replay runs run it too. */
  readonly revisionId: string;
  /** The claimed run's launch: a replay run's is this one with the agent run's input. */
  readonly launch: RunLaunch;
  readonly context: Context;
  readonly log: (line: string) => void;
  /** The learned workflow `name` as the agent's learning held it active at save `commit` (a champion's text), read now,
   *  or undefined when it holds none by that name: a purged run's text went with its rows (learning.ts seedAt), so it is
   *  never served. Absent: no champion serves. */
  readonly champion?: (name: string, commit: string) => Promise<LearnedWorkflow | undefined>;
  /** The digest of the learned workflow `name` the agent's newest save holds (the newest revision), or undefined
   *  when it holds none by that name. Absent: every revision is the newest. */
  readonly newest?: (name: string) => Promise<string | undefined>;
  /** The learned workflow an earlier claim of this run served first (its WORKFLOW_FIRST entry, answered or handed back:
   *  workflow-first.ts servedOf), or undefined for a run no claim served yet: a run already executing keeps its revision
   *  (keptFor). Absent: none kept. */
  readonly kept?: () => Promise<{ readonly workflow: string; readonly digest?: string } | undefined>;
  /** The server's seal key: a replay run is handed the per_run MCP credentials the claimed run was handed, sealed for it
   *  (startReplay). Absent: a replay run is handed none (a per_run server's calls are refused unsent, the input failed). */
  readonly sealKey?: Buffer;
  readonly now?: () => number;
  /** The host's secrets as a reader cuts them (learning.ts secretsShown): a check's texts are cut of them whole, before
   *  they are shortened (decideCheck). */
  readonly shown: () => Promise<Shown>;
  /** The model the host runs a learned workflow's fast-tier nodes on (model.ts tierModelOf: AGENT_MODEL_FAST), read
   *  where the claim is held. Absent: they run on the run's own model, so no answer steps down (learn/step-down.ts). */
  readonly fastModel?: string;
}

/** What deciding a check needs (decideCheck, stopUnchecked): a claim's ports, or those of a connected agent's start or
 *  run end, whose record names its commit (no claimed launch to read a seed from). */
type DecideDeps = Pick<PromotionDeps, "store" | "agentId" | "log" | "shown"> & Partial<Pick<PromotionDeps, "launch" | "now">>;

/** The claim's promotion ports: a champion read from the agent's learning at its record's save, cut of the server's
 *  secrets (`shown`) as the claim's lay is; and the workflow an earlier claim of this run served (`kept`, from its
 *  journal: none on a first claim). */
export function claimPromotion(deps: Omit<PromotionDeps, "champion" | "kept">): PromotionDeps {
  return {
    ...deps,
    kept: async () => (deps.runId ? servedOf(await runEntries(deps.store, deps.runId, deps.context).catch(() => [])) : undefined),
    champion: async (name, commit) => (await workflowsAt(deps, commit)).find((one) => one.name === name),
    newest: async (name) => {
      const main = (await readView(learningOf(deps.store, deps.agentId)))?.main;
      const text = main ? (await workflowsAt(deps, main)).find((one) => one.name === name) : undefined;
      return text ? workflowDigest(text) : undefined;
    },
  };
}

/** A replay run's claim (launch.replay) of run `runId`, once its first choice is made: refused (ClaimRefused: the run ends
 *  failed, no agent turn, nothing sent) unless its revision's record still says replaying and names it among its runs (it
 *  is reserved before its runs are created), or has none (trimmed), and the claim laid that revision to serve it. A
 *  promoted or held revision's replay run never runs (a cancel that never reached it included), nor an older
 *  replay's leftover once its revision replays again; one whose workflow is not laid at its digest (the seed could not be
 *  read, the folder moved on) never falls to the agent's path. Any other run: nothing to check. */
export async function replayClaimed(store: Pick<Store, "learning">, agentId: string, runId: string, launch: RunLaunch, choice: FirstChoice): Promise<void> {
  if (!launch.replay) return;
  const { workflow, digest } = launch.replay;
  const record = promotionOf(await promotionsOf(store.learning, agentId), workflow, digest);
  if (record && record.decided !== "replaying") throw new ClaimRefused(`This replay of ${workflow} at ${digest} did not run: that revision is ${record.decided === "promote" ? "promoted already" : "held already"}.`);
  if (record && !record.runs?.includes(runId)) throw new ClaimRefused(`This replay of ${workflow} at ${digest} did not run: that revision replays again${record.replay_id ? ` (replay ${record.replay_id})` : ""}, and this run is not one of its runs.`);
  if (choice.serve?.replay !== true || choice.serve.name !== workflow) throw new ClaimRefused(`This replay of ${workflow} at ${digest} did not run: its claim laid no workflow by that name at that digest. The agent was not asked.`);
}

/** The workflows a replay run's claim lays (`laid`, the seed lay's): the one it replays, or none by that name when the
 *  laid one is not the digest it replays (the replay then fails, never scoring another revision). Any other run's, as laid. */
export function replayLaid(launch: RunLaunch, laid: readonly LearnedWorkflow[]): LearnedWorkflow[] {
  if (!launch.replay) return [...laid];
  const { workflow, digest } = launch.replay;
  return laid.filter((one) => one.name !== workflow || workflowDigest(one) === digest);
}

/** The learned workflows a run's learned_workflow tool runs, once its first choice is made: what serves, never a
 *  revision its promotion has not promoted. The one its first choice served (laidFor: its champion in place of the laid
 *  revision) as chosen; any other the records name, its champion (championOf: the laid text when that is the champion,
 *  else its text at its record's commit), and none while nothing of it serves (none promoted yet, or the champion
 *  held): a revision replaying, held or never decided is never handed to the agent to run in its place. Only for an agent
 *  that drafts early (learning-setting.ts draftsEarly: draft_after set under serve_after), with no champion at all, one
 *  the records never named (its check waits for serve_after runs) or whose check replays is an unchecked draft: offered
 *  marked `draft` (its description says so: learned-workflow.ts), unless a correction merged after it (draftOffered); a
 *  held one is not. A replay run's as laid (replayLaid). The records unread: only
 *  the one served first, as the gate leaves a run to its agent. The money rule over what this hands the tool, the one
 *  its first choice stopped included, is runner/learned-first.ts's (workflow-first.ts toolStopsOf). A champion that is a
 *  step-down the run may not be served (stepDownWhy) is the revision it stepped down from here too (stepBack). */
export async function toolFlowsFor(deps: Pick<PromotionDeps, "store" | "agentId" | "champion" | "log"> & Partial<Pick<PromotionDeps, "revisionId" | "fastModel" | "runId">>, launch: RunLaunch, laid: readonly LearnedWorkflow[], choice: FirstChoice): Promise<LearnedWorkflow[]> {
  const chosen = laidFor(laid, choice);
  if (launch.replay || !chosen.length) return chosen;
  const name = choice.serve?.name;
  let records: PromotionRecord[];
  let expected: string;
  let canAct: boolean;
  try {
    const revision = await checkedRevision(deps);
    expected = agentDigest(revision, launch);
    canAct = await acts(revision, launch, deps.store, deps.runId);
    records = await promotionsOf(deps.store.learning, deps.agentId);
  } catch (error) {
    deps.log(`workflow-first: the promotions could not be read (${(error as Error)?.message ?? error}); the learned_workflow tool runs only the workflow chosen first`);
    return chosen.filter((one) => one.name === name);
  }
  // Whether the run's `learning` drafts early (its start's settings, else its revision's), read once and only for a
  // workflow nothing of serves; a read that fails offers no draft.
  let drafts: Promise<boolean> | undefined;
  const early = () => (drafts ??= learningOfRevision(deps, launch).then(draftsEarly, () => false));
  // Why the run is served no step-down, read once and only for a champion that is one.
  let barred: Promise<string | undefined> | undefined;
  const bar = () => (barred ??= stepDownWhy(deps, launch));
  const out: LearnedWorkflow[] = [];
  for (const one of chosen) {
    if (one.name === name) {
      out.push(one);
      continue;
    }
    const digest = workflowDigest(one);
    const why = championOf(records, one.name)?.step_down ? await bar() : undefined;
    const { champion, text } = await championTextOf(records, one, expected, deps.champion, why === undefined ? undefined : stepBack(deps, why));
    if (text === one) out.push(one);
    else if (text) {
      deps.log(`workflow-first: the learned_workflow tool runs ${one.name}'s champion at ${champion!.digest}, not ${digest}, which is not promoted`);
      out.push(text);
    } else if (!champion && !canAct && (await early()) && (await draftOffered(deps, records, one, digest))) {
      deps.log(`workflow-first: the learned_workflow tool offers ${one.name} at ${digest} as an unchecked draft: nothing serves it first until its check promotes it`);
      out.push({ ...one, draft: true });
    } else deps.log(`workflow-first: the learned_workflow tool leaves out ${one.name}: ${digest} is not promoted, and ${champion ? `its champion at ${champion.digest} could not be read from its learning commit` : "no revision of it serves"}`);
  }
  return out;
}

/** Whether the learned_workflow tool offers `flow` (at `digest`, no revision of it promoted and serving) as an unchecked
 *  draft the agent may call: no record of its digest yet (its check waits for serve_after runs: startCheck) or its check
 *  replaying, never held (a check's, a correction's, an audit's, a stop's: as before, the agent takes the job), and no
 *  correction merged after the save that wrote its text (a draft never follows a correction it was not compiled with;
 *  learning-end.ts correctedSince, as holdCorrected holds a promoted revision). A read that fails offers nothing. */
async function draftOffered(deps: Pick<PromotionDeps, "store" | "agentId" | "log">, records: readonly PromotionRecord[], flow: LearnedWorkflow, digest: string): Promise<boolean> {
  const own = promotionOf(records, flow.name, digest);
  if (own && (own.decided !== "replaying" || records.some(one => one.workflow === flow.name && one.digest === digest && one.decided === "promote"))) return false;
  try {
    const path = `${WORKFLOWS_DIR}/${flow.name}/workflow.json`;
    const all = await deps.store.learning.versions(deps.agentId, "workflow", flow.name);
    const digestOf = (one: (typeof all)[number]): string | undefined => {
      const text = one.body === null ? undefined : (JSON.parse(one.body) as Record<string, string>)[path];
      return text === undefined ? undefined : workflowDigest({ workflow: text });
    };
    // The save that last changed its workflow text: the oldest of the newest run of versions at this digest (newest
    // first), never a later save that changed only its README (a retire and restore, a description), which would date
    // the text after a correction it was never compiled with.
    const at = all.findIndex((one) => digestOf(one) === digest);
    if (at < 0) return false;
    let wrote = all[at]!;
    for (let i = at + 1; i < all.length && digestOf(all[i]!) === digest; i++) wrote = all[i]!;
    if (await correctedSince(deps.store, deps.agentId, { seed: wrote.save.id })) {
      deps.log(`workflow-first: the learned_workflow tool leaves out the draft ${flow.name} at ${digest}: a correction merged after it was written`);
      return false;
    }
    return true;
  } catch (error) {
    deps.log(`workflow-first: the learned_workflow tool leaves out the draft ${flow.name} at ${digest}: its save could not be read (${(error as Error)?.message ?? error})`);
    return false;
  }
}

/** `flow`'s champion (championOf) and the text it serves from: `flow` itself when it is the champion, else the
 *  champion's text read at its record's commit (`read`), kept only when its digest is the champion's. No text: none is
 *  promoted, or its text cannot be read (a purged run's text went with its rows). The one champion lookup a
 *  claim's gate (servingNow), the learned_workflow tool (toolFlowsFor) and a connected agent's start (sdk/runs.ts) share.
 *  `pick`: who the champion is, championOf but for a correction's words (servingChoiceOf). */
export async function championTextOf(records: readonly PromotionRecord[], flow: LearnedWorkflow, expected: string | null, read?: (name: string, commit: string) => Promise<LearnedWorkflow | undefined>, pick: (records: readonly PromotionRecord[], workflow: string) => PromotionRecord | undefined = championOf): Promise<{ champion?: PromotionRecord; text?: LearnedWorkflow }> {
  const champion = pick(records, flow.name);
  // Historical lookups and the text to re-check pass null. Every delivery checks the selected record, including a step back.
  if (!champion || (expected !== null && champion.agent_digest !== expected)) return {};
  if (champion.digest === workflowDigest(flow)) return { champion, text: flow };
  const text = champion.commit && read ? await read(flow.name, champion.commit).catch(() => undefined) : undefined;
  return text && workflowDigest(text) === champion.digest ? { champion, text } : { champion };
}

const iso = (ms: number) => new Date(ms).toISOString();
/** The claim's seed as a record's `commit`: the learning commit the laid workflow's text was read from. */
const seedOf = (deps: Partial<Pick<PromotionDeps, "launch">>): { commit?: string } => (deps.launch?.learning?.seed ? { commit: deps.launch.learning.seed } : {});
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** The gate workflowFirstOf asks (its `promoted`), at every run's claim, a queued run's included: the workflow that serves
 *  this run first. A run already executing keeps the revision an earlier claim of it served (keptFor). Else the laid
 *  revision (`workflow` at `digest`, the folder's revision as the run's seed holds it) has its check moved on (decide:
 *  started, or settled once its runs ended), and then servingNow alone says who serves: the champion (championOf), the
 *  laid text when it is the champion, its own text read from its record's commit when not; undefined when none serves
 *  (the agent takes the run). A digest's own record never says it serves. */
export const promotionGate = (deps: PromotionDeps): Promoted => {
  const failed = (workflow: LearnedWorkflow, error: unknown) => {
    // A promotion that could not be read or written leaves the run to its agent: never a workflow served unchecked.
    deps.log(`workflow-first: ${workflow.name}'s promotion could not be read (${(error as Error)?.message ?? error}); the agent takes this run`);
    return undefined;
  };
  // Why this run is served no step-down (stepDownWhy), read once and only where one is in question.
  let barred: Promise<string | undefined> | undefined;
  const why = () => (barred ??= stepDownWhy(deps, deps.launch));
  const gate = async (workflow: LearnedWorkflow, digest: string): Promise<Serving | undefined> => {
    try {
      const kept = await keptFor(deps, workflow, digest);
      if (kept) return { workflow: kept };
      await decide(deps, workflow, digest, why);
      const read = await servingNow(deps, workflow, digest, true, why);
      const serving = await holdRefused(deps, await holdCorrected(deps, read));
      await stepDownAfter(deps, workflow, digest, serving !== undefined && read.serving === serving && read.champion?.digest === digest ? read.champion : undefined, why);
      return serving;
    } catch (error) {
      return failed(workflow, error);
    }
  };
  // The champion alone, for a laid revision that does not take the run's input (workflowFirstOf): nothing is checked.
  const champion = async (workflow: LearnedWorkflow, digest: string): Promise<Serving | undefined> => {
    try {
      const kept = await keptFor(deps, workflow, digest);
      if (kept) return { workflow: kept };
      const serving = await holdRefused(deps, await holdCorrected(deps, await servingNow(deps, workflow, digest, false, why)));
      await stepDownAfter(deps, workflow, digest, undefined, why);
      return serving;
    } catch (error) {
      return failed(workflow, error);
    }
  };
  return Object.assign(gate, { champion });
};

/** A missing revision cannot establish what the check covered. */
async function checkedRevision(deps: Pick<PromotionDeps, "store"> & { revisionId?: string }) {
  const revision = deps.revisionId && await deps.store.agents.revision(deps.revisionId);
  if (!revision) throw new Error("Missing agent revision");
  return revision;
}

function actionSurface(body: AgenticBody, launch: RunLaunch) {
  const computer = settingOfDefinition({ place: launch.place, ...body })?.computer;
  const harness = launch.harness ?? body.harness;
  return { computer, acts: !!launch.existingComputer || (!!computer && computer.kind !== "none") || !builtinHarness(harness)?.namedToolsOnly };
}

/** Unchecked draft delivery and missing replay recordings retain the narrower live-read policy.
 *  A missing recording affords neither the default browser nor the private edit exception. */
async function acts(revision: Awaited<ReturnType<typeof checkedRevision>>, launch: RunLaunch, store?: Store, runId?: string): Promise<boolean> {
  const effective = runRevision(revision, launch);
  const body = effective.body as AgenticBody;
  const annotations = pinAnnotations(effective.mcpPin as McpPin | null);
  if (actionSurface(body, launch).acts) return true;
  const saved = (revision.body as { tools?: string[] }).tools;
  for (const tool of body.tools ?? []) {
    if (toolClassOf(tool, annotations) === "read") continue;
    if (store && tool === "browser" && !saved?.includes(tool) && launch.defaultTools?.includes(tool)) continue;
    if (store && (tool === "write" || tool === "edit")) {
      const disk = runId ? await runDiskKept(store, runId, launch).catch(() => undefined) : launch.archilDisk;
      if (disk?.kind === "agent") continue;
    }
    return true;
  }
  return false;
}

/** Use the same exclusions to decide whether an example is required and which matches can supply it.
 *  Recovery reads this decision from the reservation, even if the run's disk has changed since. */
async function checkedStart(revision: Awaited<ReturnType<typeof checkedRevision>>, launch: RunLaunch, store: Store, runId?: string, callTools: readonly string[] = []): Promise<NonNullable<PromotionRecord["required"]>> {
  const effective = runRevision(revision, launch);
  const { tools = [] } = effective.body as AgenticBody;
  const { computer, acts } = actionSurface(effective.body as AgenticBody, launch);
  const annotations = pinAnnotations(effective.mcpPin as McpPin | null);
  // A replay may need the original recording even for a read. The audit list describes
  // effects, while READ_TOOLS decides which calls a replay can run live.
  const excluded = new Set([...AUDIT_READ_TOOLS, "grep", "glob", "find", "ls", "ask_person"]);
  const named = (revision.body as { tools?: string[] }).tools;
  if (computer?.kind !== "browser" && !named?.includes("browser") && launch.defaultTools?.includes("browser")) excluded.add("browser");
  if (tools.includes("write") || tools.includes("edit")) {
    const disk = runId ? await runDiskKept(store, runId, launch).catch(() => undefined) : launch.archilDisk;
    if (disk?.kind === "agent") {
      excluded.add("write");
      excluded.add("edit");
    }
  }
  // A draft sees the individual tools granted by a wildcard. A read cannot supply a matched action.
  for (const tool of [...tools, ...callTools]) if (tool.startsWith("mcp:") && toolClassOf(tool, annotations) === "read") excluded.add(tool);
  const action = acts || tools.some(tool => !excluded.has(tool));
  return { action, question: !action && tools.includes("ask_person"), excluded: [...excluded] };
}

type ServingRead = { readonly serving?: Serving; readonly champion?: PromotionRecord };

/** Who serves `workflow` now, the one answer every serving path asks: servingOf over the records read fresh. A champion
 *  that is a step-down serves only a run that may be served one (`why`, stepDownWhy: undefined): any other is served the
 *  revision it stepped down from (stepBack). */
async function servingNow(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, laid: boolean, why: () => Promise<string | undefined>): Promise<ServingRead> {
  const expected = agentDigest(await checkedRevision(deps), deps.launch);
  let records = await promotionsOf(deps.store.learning, deps.agentId);
  // A champion can live at a different save from the laid revision. Finish its re-check there too.
  const pending = replayingOf(records, workflow.name, digest).find(one => one.via !== "sdk" &&
    records.some(old => old.workflow === one.workflow && old.digest === one.digest && old.decided === "promote"));
  if (pending) {
    await settleAhead(deps, workflow.name, pending);
    records = await promotionsOf(deps.store.learning, deps.agentId);
  }
  const bar = championOf(records, workflow.name)?.step_down ? await why() : undefined;
  const pick = bar === undefined ? championOf : stepBack(deps, bar);
  const prior = pick(records, workflow.name);
  if (prior && prior.agent_digest !== expected) {
    if (forDefinition(records, workflow.name, prior.digest, expected)?.decided === "promote") return {};
    const { text } = await championTextOf(records, workflow, null, deps.champion, () => prior);
    if (text && (laid || prior.digest !== digest) && deps.launch.learning) {
      const launch = prior.commit ? { ...deps.launch, learning: { ...deps.launch.learning, seed: prior.commit } } : deps.launch;
      await startCheck({ ...deps, launch }, text, prior.digest, prior.step_down?.from, prior);
    }
    return {};
  }
  return servingOf(records, workflow, digest, laid, deps, expected, () => prior);
}

/** Why run `launch` is served no step-down, nor has one written or checked at its claim, in words (learn/step-down.ts
 *  stepDownBar: `off` when learning.answer_step_down is off, said nowhere); undefined when it may. Its `learning` as its
 *  check reads it (learningOfRevision), its revision's tools as its audit reads them. A read that fails bars it. */
async function stepDownWhy(deps: Pick<PromotionDeps, "store"> & Partial<Pick<PromotionDeps, "revisionId" | "fastModel">>, launch: RunLaunch): Promise<string | undefined> {
  try {
    const revision = deps.revisionId === undefined ? undefined : await deps.store.agents.revision(deps.revisionId);
    const setting = launch.learning?.settings ? runLearningOf(launch, undefined) : runLearningOf(launch, revision?.body);
    return stepDownBar({ on: answerStepDownOf(setting), fast: deps.fastModel, launch, revision });
  } catch (error) {
    return `its agent's settings could not be read (${(error as Error)?.message ?? error})`;
  }
}

/** Who serves a run barred from a step-down (`why`): championOf, but in place of a champion that is a step-down the
 *  revision it stepped down from, while that one's newest record still says promote (else none: the agent takes it). */
const stepBack = (deps: Pick<PromotionDeps, "log">, why: string) => (records: readonly PromotionRecord[], workflow: string): PromotionRecord | undefined => {
  const champion = championOf(records, workflow);
  const from = champion?.step_down?.from;
  if (from === undefined) return champion;
  const back = promotionOf(records, workflow, from);
  const served = back?.decided === "promote" ? back : undefined;
  deps.log(`workflow-first: ${workflow}'s fast-answer revision at ${champion!.digest} does not serve this run (${why === "off" ? "learning.answer_step_down is off" : `answer_step_down: ${why}`}); ${served ? `${from}, which answers on the agent's model, does` : `${from}, which it stepped down from, is not promoted, so the agent takes it`}`);
  return served;
};

/** The digest a revision of `name` at `digest` that no record names yet stepped down from (written by stepDownAfter: its
 *  save's merge key, stepDownKey), else undefined: a compiled revision. */
async function stepDownFrom(deps: Pick<PromotionDeps, "store" | "agentId">, name: string, digest: string): Promise<string | undefined> {
  const prefix = stepDownKey(name, "");
  const key = (await deps.store.learning.versions(deps.agentId, "workflow", name)).find((one) => one.digest === digest && one.save.mergeKey?.startsWith(prefix))?.save.mergeKey;
  return key?.slice(prefix.length);
}

/** After a claim's gate, with learning.answer_step_down (learn/step-down.ts). The laid revision, a step-down held (at its
 *  check, by its audits, a correction, or the revision it stepped down from no longer serving), has that revision's text
 *  written back to main (as the run that wrote main's, once per hold: stepBackKey), so what compiles next revises what
 *  serves. Else, when the laid revision is the champion that serves this run (`served`, its record) and this run may be
 *  served a step-down (`why`), and no record names it the `from` of one (each revision steps down once), its step-down
 *  (stepDownText) is written as main's newest revision (once ever: stepDownKey), which the next claim that lays it checks.
 *  Nothing here changes who serves this run; a failure is logged. */
async function stepDownAfter(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, served: PromotionRecord | undefined, why: () => Promise<string | undefined>): Promise<void> {
  const { name } = workflow;
  try {
    const records = await promotionsOf(deps.store.learning, deps.agentId);
    const own = promotionOf(records, name, digest);
    if (own?.decided === "hold" && own.step_down) {
      const from = own.step_down.from;
      const body = (await deps.store.learning.versions(deps.agentId, "workflow", name)).find((one) => one.digest === from && one.body !== null)?.body;
      const text = body ? (JSON.parse(body) as Record<string, string | undefined>)[`${WORKFLOWS_DIR}/${name}/workflow.json`] : undefined;
      const done = text === undefined ? "its text could not be read" : await writeWorkflowText(deps, name, digest, () => text, stepBackKey(name, digest), `answer_step_down: ${name}'s fast-answer revision ${digest} is held; ${from}, which answers on the agent's model, is its text again`);
      deps.log(`workflow-first: answer_step_down: ${name} at ${digest} is held; ${typeof done === "object" ? `the folder holds ${from} again` : `the folder still holds it, not ${from}: ${done}`}`);
      return;
    }
    if (!served || served.step_down || served.decided !== "promote") return;
    const bar = await why();
    if (bar !== undefined) {
      if (bar !== "off") deps.log(`workflow-first: answer_step_down: ${name} at ${digest} serves this run, and is not stepped down on it: ${bar}`);
      return;
    }
    if (records.some((one) => one.workflow === name && one.step_down?.from === digest)) return;
    const done = await writeWorkflowText(deps, name, digest, stepDownText, stepDownKey(name, digest), `answer_step_down: ${name} at ${digest} with its answering step on the fast tier, checked before it serves`);
    deps.log(`workflow-first: answer_step_down: ${name} at ${digest} serves this run; ${typeof done === "object" ? `its fast-answer revision ${done.digest} is the agent's newest, checked on the agent's own answers before it serves` : `it is not stepped down: ${done}`}`);
  } catch (error) {
    deps.log(`workflow-first: answer_step_down: ${name} at ${digest}: the folder could not be written (${(error as Error)?.message ?? error}); a later claim tries again`);
  }
}

/** Writes `textOf(main's)` as `name`'s workflow.json, the rest of its folder as main holds it, as the run that wrote main's
 *  workflow.json (LearnedItem.run: that run's purge takes it back), under merge key `key` (once ever), only while main
 *  holds `name` active at `digest`. The new text's digest; else why nothing was written. */
async function writeWorkflowText(deps: Pick<PromotionDeps, "store" | "agentId">, name: string, digest: string, textOf: (text: string) => string | undefined, key: string, reason: string): Promise<{ digest: string } | string> {
  const path = `${WORKFLOWS_DIR}/${name}/workflow.json`;
  try {
    return (await writeLearning<{ digest: string } | string>(learningOf(deps.store, deps.agentId), async ({ view, text }) => {
      const item = view?.workflows.find((one) => one.name === name);
      const now = text(path);
      if (item?.status !== "active" || now === undefined || workflowDigest({ workflow: now }) !== digest) return { result: "the folder holds another revision of it now" };
      if (item.run === null) return { result: "a person wrote it, so it is no run's text" };
      const next = textOf(now);
      if (next === undefined) return { result: "nothing to step down: no step writes its answer off the fast tier" };
      const writes = item.files.map((file) => ({ path: file.path, text: file.path === path ? next : (text(file.path) ?? "") }));
      return { result: { digest: workflowDigest({ workflow: next }) }, change: { by: { run: item.run, reason, key }, writes } };
    })).result;
  } catch (error) {
    if (error instanceof LearningMerged) return "it was written once already";
    throw error;
  }
}

/** Who serves `workflow` over `records`: its champion (championOf), never a digest's own record, so a revision promoted
 *  before another was (or before the champion was held) never serves again. The laid revision at `digest` when it is the
 *  champion; `laid` false: it is not asked (the laid text does not take the input). Another champion: its text at its
 *  record's commit (its digest checked). No `serving` when none serves: none promoted, the champion held, or its text
 *  cannot be read (the agent takes the run). `champion`: the record it serves on. `pick`: as championTextOf's. */
async function servingOf(records: readonly PromotionRecord[], workflow: LearnedWorkflow, digest: string, laid: boolean, deps: Pick<PromotionDeps, "champion" | "log">, expected: string | null, pick?: (records: readonly PromotionRecord[], workflow: string) => PromotionRecord | undefined): Promise<ServingRead> {
  const { champion, text } = await championTextOf(records, workflow, expected, deps.champion, pick);
  const own = promotionOf(records, workflow.name, digest);
  if (!champion) {
    if (own?.decided === "promote") deps.log(`workflow-first: ${workflow.name} at ${digest} was promoted, but the revision promoted after it is held; no revision serves, the agent takes this run`);
    return {};
  }
  if (champion.digest === digest) return laid ? { serving: { workflow }, champion } : {};
  if (!deps.champion) return {};
  if (!text) {
    deps.log(`workflow-first: ${workflow.name}'s champion at ${champion.digest} could not be read from its learning commit; the agent takes this run`);
    return {};
  }
  deps.log(`workflow-first: ${workflow.name}'s champion at ${champion.digest} serves this run while ${digest} ${own?.decided === "promote" ? "is a revision promoted before it" : "is not promoted"}`);
  return { serving: { workflow: text }, champion };
}

/** The first choice a claim of a run of `launch` would make now (workflow-first.ts workflowFirstOf), read alone: the
 *  active workflows at main as a claim lays them (learning-seed.ts workflowsAt, over `read.shown`), each verdict and
 *  champion as servingOf answers it over `records`, and nothing settled, started or held, no money rule asked. A champion
 *  its own newest record held since stands as the champion (learn/promote.ts servedLastOf): it served until that hold,
 *  and the hold's revise is what serves next. What a correction's words read (learning-end.ts correctionAppliesOf), with
 *  the workflows it laid (`laid`: main's, which a revise rewrites). */
export async function servingChoiceOf(read: { readonly store: Store; readonly agentId: string; readonly shown: () => Promise<Shown> }, records: readonly PromotionRecord[], launch: RunLaunch): Promise<{ choice: FirstChoice; laid: readonly LearnedWorkflow[] }> {
  const main = (await readView(learningOf(read.store, read.agentId)))?.main;
  const laid = main ? await workflowsAt(read, main) : [];
  const deps = { champion: async (name: string, commit: string) => (await workflowsAt(read, commit)).find((one) => one.name === name), log: () => undefined };
  const promoted: Promoted = Object.assign(async (workflow: LearnedWorkflow, digest: string) => (await servingOf(records, workflow, digest, true, deps, null, servedLastOf)).serving, {
    champion: async (workflow: LearnedWorkflow, digest: string) => (await servingOf(records, workflow, digest, false, deps, null, servedLastOf)).serving,
  });
  const { replay: _replay, audit: _audit, workflowFirst: _off, ...asked } = launch;
  const choice = await workflowFirstOf("agentic", laid, { ...asked, learning: { seed: main ?? null, section: "" } }, undefined, undefined, promoted);
  return { choice, laid };
}

/** The words a hold of a serving revision this release's workflow DSL refuses starts with (holdRefused). */
export const DSL_REFUSES = "this release's workflow DSL refuses it";

/** `serving` as it serves this run, once a serving revision this release's workflow DSL refuses is held. The refusal is of
 *  the text alone (learn/workflow-draft.ts dslRefusalOf: the DSL's own validation, no tool list), never of a host setting (a tool
 *  gated, denied or missing, no adapter), which the run's own check still refuses as before. The hold is a promotion
 *  record of its digest, `hold` by its reason alone ("this release's workflow DSL refuses it: <code> at <path>: <its
 *  words>", cut of the host's secrets as a check's texts are), written only while the digest's newest record is still the
 *  promotion this claim read: of two claims at once one writes it, and a later claim finds it (nothing serves). The run
 *  still runs it, refused before any node runs, and hands back as before: the agent answers. The hold follows compile
 *  once as a check's does: the agent's next due run asks the one recompile with the reason as data (learn/compile.ts
 *  heldNamesOf), and that revision's check is the compile's second (attemptOf). */
async function holdRefused(deps: PromotionDeps, serving: Serving | undefined): Promise<Serving | undefined> {
  if (!serving) return serving;
  const refused = dslRefusalOf(await import("@parcha/agentrun-dsl"), serving.workflow.workflow);
  if (refused === undefined) return serving;
  const { name } = serving.workflow;
  const digest = workflowDigest(serving.workflow);
  const current = promotionOf(await promotionsOf(deps.store.learning, deps.agentId), name, digest);
  if (current?.decided !== "promote") return serving;
  const reason = excerptShown(`${DSL_REFUSES}: ${refused}`, await deps.shown(), CHECK_TEXT_MAX);
  const record: PromotionRecord = { workflow: name, digest, at: iso((deps.now ?? Date.now)()), decided: "hold", reason, ...(current.commit ? { commit: current.commit } : {}) };
  const kept = await recordPromotion(deps.store.learning, deps.agentId, record, (was) => was?.decided === "promote" && was.at === current.at);
  if (kept.won) deps.log(`workflow-first: ${name} at ${digest} is held: ${reason}; the agent's next run recompiles it once`);
  return serving;
}

/** The words a hold of a serving revision its owner corrected after its promotion starts with (holdCorrected). */
export const CORRECTED_HOLD = "a correction merged after it was promoted";

/** What `read` serves this run (servingNow), or none once a correction merged after its promotion holds it. The
 *  promotion read first is read again: when the digest's newest record is no longer the one servingNow read (another
 *  claim held it meanwhile, this hold included), nothing serves this run either. Its promotion is the
 *  start of its digest's newest run of promote records (learn/promote.ts promotionStartOf: an owner's replay that
 *  promotes it again starts a new one); a correction merged at or before it was there when it was checked, and holds
 *  nothing. Which came first is the saves' own order: the promotion names the newest save its decision read
 *  (PromotionRecord.decided_save), and a correction saved after that one holds it, whatever the clocks said. A save it
 *  names that is no longer there cannot say, so it holds too. A record that names none (written before the field was) is
 *  judged by its time. A correction is a run's or a person's save that changed corrections.md (learning-end.ts
 *  correctedSince). The hold is a promotion record of its digest, `hold` by its reason alone (CORRECTED_HOLD), written as
 *  holdRefused writes its own: only while the digest's newest record is still the promotion this claim read, so of two
 *  claims at once one writes it and a later claim finds it. Nothing serves this run: the agent takes it and reads the
 *  correction under # Learned, its learned_workflow tool runs none of it (toolFlowsFor: no champion), and the run's end
 *  asks the hold's one revise (learn/compile.ts heldNamesOf, runner/learning-end.ts compileAskOf) under the run's own cap;
 *  a run whose cap can't cover the revise asks none, and the hold stays for the next. The revision is checked before it
 *  serves, as the compile's second check (attemptOf). A correction is the only evidence this hold reads: it asks no
 *  person's OK. */
async function holdCorrected(deps: PromotionDeps, read: ServingRead): Promise<Serving | undefined> {
  const { serving, champion } = read;
  if (!serving || !champion) return serving;
  const { name } = serving.workflow;
  const digest = workflowDigest(serving.workflow);
  const records = await promotionsOf(deps.store.learning, deps.agentId);
  const current = promotionOf(records, name, digest);
  if (current?.decided !== "promote" || current.at !== champion.at || current.agent_digest !== champion.agent_digest) {
    deps.log(`workflow-first: ${name} at ${digest} moved on after this claim read it promoted (its newest record ${current ? `says ${current.decided}` : "is gone"}); nothing serves this run, the agent takes it`);
    return undefined;
  }
  const promoted = promotionStartOf(records, name, digest);
  if (!promoted) return serving;
  const { decided_save: save } = promoted;
  // By the named save's version, not its id: a purge of the run that made it hides it from the saves read, its place kept.
  const since = save === undefined ? Date.parse(promoted.at) : save === null ? { version: 0 } : await deps.store.learning.saveOf(deps.agentId, { id: save });
  if (since !== undefined && !(await correctedSince(deps.store, deps.agentId, since))) return serving;
  const why = since === undefined ? `${CORRECTED_HOLD} cannot be ruled out: the learning save it was decided on is no longer there` : CORRECTED_HOLD;
  const reason = `${why}; change it so it follows every one of your owner's corrections under # Learned that applies to it`;
  const record: PromotionRecord = { workflow: name, digest, at: iso((deps.now ?? Date.now)()), decided: "hold", reason, ...(current.commit ? { commit: current.commit } : {}) };
  const kept = await recordPromotion(deps.store.learning, deps.agentId, record, (was) => was?.decided === "promote" && was.at === current.at);
  deps.log(`workflow-first: ${name} at ${digest} ${kept.won ? "is held" : "was held by another claim"}: ${why}; the agent takes this run, and its end asks the revise`);
  return undefined;
}

/** A run already executing keeps its revision: when an earlier claim of it served `workflow` first (its WORKFLOW_FIRST
 *  entry, answered or handed back: `deps.kept`), a re-claim serves the same digest, whoever the champion is now (the loop
 *  recovers that outcome as it is, never runs it again). The laid text at that digest, else its text at its record's
 *  commit; the laid one stands in when that cannot be read (the kept outcome is recovered all the same). Undefined for a
 *  run no claim served yet. */
async function keptFor(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string): Promise<LearnedWorkflow | undefined> {
  const kept = deps.kept ? await deps.kept().catch(() => undefined) : undefined;
  if (!kept || kept.workflow !== workflow.name || !kept.digest) return undefined;
  if (kept.digest !== digest) {
    // Its newest record naming a commit.
    const record = (await promotionsOf(deps.store.learning, deps.agentId)).findLast((one) => one.workflow === workflow.name && one.digest === kept.digest && one.commit);
    const text = record?.commit && deps.champion ? await deps.champion(workflow.name, record.commit).catch(() => undefined) : undefined;
    if (text && workflowDigest(text) === kept.digest) {
      deps.log(`workflow-first: ${workflow.name} at ${kept.digest} served this run on an earlier claim; it keeps that revision`);
      return text;
    }
  }
  deps.log(`workflow-first: ${workflow.name} at ${kept.digest} served this run on an earlier claim; it keeps that revision${kept.digest === digest ? "" : ` (its text could not be read: the laid ${digest} stands in, the kept outcome recovered as it is)`}`);
  return workflow;
}

/** Moves the laid revision's check on: a new digest is checked (startCheck), a replaying one settled once its runs ended
 *  (after finishing a launch that was interrupted). It decides nothing about who serves (servingNow does). A new digest
 *  that is a step-down (stepDownFrom) is checked only at a claim that may be served one (`why`), and while the revision
 *  it stepped down from is the champion; else, that one gone, it is held, never checked (learn/step-down.ts). */
async function decide(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, why: () => Promise<string | undefined>): Promise<void> {
  const { store, agentId, log } = deps;
  const records = await promotionsOf(store.learning, agentId);
  const record = promotionOf(records, workflow.name, digest);
  if (record?.decided === "promote") return;
  if (record?.decided === "hold") {
    log(`workflow-first: ${workflow.name} at ${digest} is held (${record.reason}); it does not serve this run`);
    return;
  }
  if (record?.decided === "replaying") {
    await relaunch(deps, workflow, digest, record);
    if (!(await settleCheck(deps, workflow, digest, record))) log(`workflow-first: ${workflow.name} at ${digest} is being checked on ${record.runs?.length ?? 0} of the agent's inputs; it does not serve this run`);
    return;
  }
  const from = record ? undefined : await stepDownFrom(deps, workflow.name, digest);
  if (from === undefined) return startCheck(deps, workflow, digest);
  if (championOf(records, workflow.name)?.digest !== from) {
    const bar: CheckBar = { ...await loopOfRevision(deps), attempt: 1 };
    await holdUnchecked(deps, workflow.name, digest, bar, `${STEP_DOWN_GONE}: it is never checked`, (was) => was === undefined, { extra: { step_down: { from } } });
    return;
  }
  const bar = await why();
  if (bar !== undefined) {
    if (bar !== "off") log(`workflow-first: answer_step_down: ${workflow.name} at ${digest}, a fast-answer revision of ${from}, is not checked on this claim: ${bar}`);
    return;
  }
  return startCheck(deps, workflow, digest, from);
}

/** Read the loop settings from the run's launch or, if the launch specifies none, its revision. Omitted values use
 *  their defaults. The `agree_on` setting selects the answer paths to compare. If the read fails, leave the run to its
 *  agent and retry on a later claim. Saving a check on defaults could make it compare the whole answer for its lifetime. */
async function loopOfRevision(deps: Pick<PromotionDeps, "store" | "revisionId"> & Partial<Pick<PromotionDeps, "launch">>): Promise<CheckLoop> {
  const setting = await learningOfRevision(deps, deps.launch);
  return loopOf(setting);
}

/** The `learning` run `launch` reads (runLearningOf): its start's settings, else its revision's definition's. */
async function learningOfRevision(deps: Pick<PromotionDeps, "store"> & Partial<Pick<PromotionDeps, "revisionId">>, launch: RunLaunch | undefined): Promise<unknown> {
  if (launch?.learning?.settings) return runLearningOf(launch, undefined);
  const revision = deps.revisionId === undefined ? undefined : await deps.store.agents.revision(deps.revisionId);
  return runLearningOf(launch, revision?.body);
}

/** Which check of a compile a new revision's is: 2 when the workflow's newest record of another revision is a first
 *  check's hold, an audit's hold or a hold by its reason alone (holdRefused: the DSL refuses a serving revision;
 *  holdCorrected: a correction merged after its promotion), or a first compile's failed draft (this revision is its one
 *  recompile), else 1. A stop with nothing checked
 *  (stopUnchecked) is no first check's hold: it spends no recompile, and neither does a connected agent's hold on its
 *  give-backs (heldOnGiveBacks: the revision after it is the same attempt). A workflow's first revision after a first
 *  compile whose drafts failed under another name (learn/compile.ts newCompileAttempt) is that compile's recompile too.
 *  A step-down's records (PromotionRecord.step_down) are no compile's: never read. */
export function attemptOf(records: readonly PromotionRecord[], name: string, digest: string): 1 | 2 {
  const before = records.findLast((one) => one.workflow === name && one.digest !== digest && !one.step_down);
  if (!before) return newCompileAttempt(records.filter((one) => one.digest !== digest));
  if (before.decided !== "hold") return 1;
  if (before.audit) return before.audit.stopped ? 1 : 2;
  if (before.check && heldOnGiveBacks(before.check)) return before.check.attempt;
  return !before.check || (before.check.attempt === 1 && !before.check.stopped) ? 2 : 1;
}

/** The shadow runs a recompile's check runs on beside the agent's last runs: the disagreeing audit rows the workflow's
 *  newest audit hold names (a grade's row has no answer of the agent's to check against), when that hold is the
 *  workflow's newest record of another revision (a step-down's never read: its hold asks no recompile). */
function auditInputsOf(records: readonly PromotionRecord[], name: string, digest?: string): string[] {
  const before = records.findLast((one) => one.workflow === name && one.digest !== digest && !one.step_down);
  if (before?.decided !== "hold" || !before.audit || before.audit.stopped) return [];
  return before.audit.disagreements.filter((one) => !one.graded && one.agent !== null).map((one) => one.run);
}

/** A workflow answer carries the start settings for a definition lookup. Only the agent's own answers supply check inputs. */
const checkable = (deps: Pick<PromotionDeps, "runId">, row: RunRow, definitionOnly = false): boolean =>
  row.id !== deps.runId && row.archivedAt === null && !row.importedFrom &&
  (agentRun(row) || (definitionOnly && metricsOf(row).path === "workflow" && completedRun(row)));

type CheckPick = { of: readonly string[]; n: number; self?: string; saved: string; matching: string | undefined; owner?: true; recheck?: boolean };

/** Filter before cutting the window. Only a recheck requires independent, fitting answers to fill it.
 *  A writing run counts first, even before its end commits. Audit disagreements supplement a full window. */
async function checkRunsOf(deps: Pick<PromotionDeps, "store" | "agentId" | "runId">, pick: CheckPick, of: CheckCallers,
  audited: readonly string[], fitsRecheck?: (launch: RunLaunch) => boolean) {
  const { store, agentId } = deps;
  const since = await sinceReset(store, agentId);
  const learns = (row: RunRow) => row.agentId === agentId && (row.disk ?? null) === null && since(row);
  const revisions = new Map<string, RevisionRow | undefined>();
  const own: { row: RunRow; launch: RunLaunch }[] = [];
  let remaining = pick.owner ? Infinity : ownPageSize(pick.n);
  let unread = 0;
  const read = async (row: RunRow) => {
    if (!row.revisionId || (fitsRecheck && workflowCallsIn(row.metrics).some(call => call.outcome === "answered"))) return false;
    if (!revisions.has(row.revisionId)) revisions.set(row.revisionId, await store.agents.revision(row.revisionId)
      .then(one => one && agentDigest(one) === pick.saved ? one : undefined).catch(() => undefined));
    const revision = revisions.get(row.revisionId);
    if (!revision) return false;
    remaining--;
    const body = await store.runs.launch(row.id).then(one => one.body, () => undefined);
    const launch = readLaunchBody(body);
    if (!launch || !isObject(body) || launch.replay || deniedInLaunch(body) || ("caller" in of && launch.caller !== of.caller)) return false;
    if (body.harness !== undefined && !launch.harness) return false;
    if ((body.tools_left_out !== undefined && !launch.toolsLeftOut) || (body.operator_system !== undefined && launch.operatorSystem === undefined)) return false;
    try {
      const digest = agentDigest(revision, launch);
      if (pick.matching !== undefined && digest !== pick.matching) return false;
    } catch { return false; }
    if (await holdsPlace(store, row.id).catch(() => true)) return false;
    if (launch.unreadEgress !== undefined) { unread++; return false; }
    if (fitsRecheck && !fitsRecheck(launch)) return false;
    own.push({ row, launch });
    return true;
  };
  for (const id of pick.self ? [pick.self] : pick.of) {
    const row = await store.runs.get(id);
    if (row && learns(row) && (id === pick.self ? row.archivedAt === null && !row.importedFrom : checkable(deps, row))) await read(row);
  }
  if (pick.n > own.length) await lastRunsOf(store, agentId, pick.n - own.length,
    row => checkable(deps, row, pick.matching === undefined) && learns(row) && row.id !== pick.self,
    { state: "ended", archived: false, ...("caller" in of ? of : {}), firstPageOnly: !!fitsRecheck || pick.matching === undefined }, read, () => remaining <= 0);
  const counted = own.length;
  for (const id of audited) {
    const row = await store.runs.get(id);
    if (row && row.state === "ended" && learns(row) && !own.some(one => one.row.id === id)) await read(row);
  }
  return { own, counted, unread };
}

/** A draft has no schema yet. Use the check's window before schema matching, including the writing
 *  run and any audit disagreements. One run must cover the requirement with no missing calls.
 *  Read every eligible recording even after a match, since an unreadable input can hold the check. */
export async function hasDraftEvidence(store: Store, start: { revision: RevisionRow; launch: RunLaunch },
  draft: { agentId: string; runId: string; caller: string; tools: readonly string[]; window: number; held?: string },
  records: readonly PromotionRecord[]): Promise<boolean> {
  const { revision, launch } = start;
  const { agentId, runId, caller, tools, window, held } = draft;
  const required = await checkedStart(revision, launch, store, runId, tools);
  // A call node cannot ask a person.
  if (required.question) return false;
  const excluded = new Set(required.excluded);
  if (required.action && tools.every(tool => excluded.has(tool))) return false;
  const allowed = new Map(tools.map(tool => [wireName(tool), tool]));
  const { own } = await checkRunsOf({ store, agentId, runId },
    { of: [], self: runId, saved: agentDigest(revision), matching: agentDigest(revision, launch), n: window },
    { caller }, held ? auditInputsOf(records, held) : []);
  let matched = false;
  for (const { row, launch } of own) {
    if (launch.files?.length || launch.filesFromRun) continue;
    const calls = await recordingOf(store, row.id, BACKGROUND_CONTEXT).catch(() => undefined);
    if (!calls) return false;
    if (matched) continue;
    let qualifies = !required.action;
    for (const [key, first] of calls) {
      if (first.isError && !first.more?.some(result => !result.isError)) continue;
      const wire = key.slice(0, key.indexOf("\n"));
      if (wire === "llm") continue;
      const tool = allowed.get(wire);
      if (!tool) {
        qualifies = false;
        break;
      }
      if (!excluded.has(tool)) qualifies = true;
    }
    matched = qualifies;
  }
  return matched;
}

async function checkInputs(deps: Pick<PromotionDeps, "store" | "agentId" | "runId">, workflow: LearnedWorkflow, pick: CheckPick,
  audited: readonly string[], of: CheckCallers, on?: readonly string[], anyRevision = false) {
  const { resolveSchemaForWorkflow } = await import("@parcha/agentrun-dsl");
  const takes = (launch: RunLaunch) =>
    !launch.files?.length && !launch.filesFromRun && !launch.replay && fits(workflow, launch.input, resolveSchemaForWorkflow as never);
  const { own, counted, unread } = await checkRunsOf(deps, pick, of, audited, pick.recheck ? takes : undefined);
  // A run whose agent answered through this very revision (its learned_workflow call ran it and answered: an unchecked
  // draft the agent may call, toolFlowsFor) holds the draft's own answer, so the draft would agree with itself there: no
  // input, unless its newest grade gives the owner's known answer for what the check compares (trustedGrade). A grade
  // that only said it was wrong names no field under agree_on, so the draft's own answer would stand as the known one.
  const digest = workflowDigest(workflow);
  const throughIt = own.filter(({ row }) => workflowCallsIn(row.metrics).some((call) => call.caller === "agent" && call.outcome === "answered" && call.workflow === workflow.name && (anyRevision || call.digest === digest)));
  // The newest grade of each run (gradesOf keeps them oldest first).
  const grades = throughIt.length ? new Map((await gradesOf(deps.store.learning, deps.agentId)).map((grade) => [grade.run, grade] as const)) : new Map();
  const self = new Set(throughIt.filter(({ row }) => !trustedGrade(grades.get(row.id), on)).map(({ row }) => row.id));
  const out: ReplayInput[] = [];
  let files = 0;
  for (const { row, launch } of own) {
    if (launch?.files?.length || launch?.filesFromRun) files += 1;
    if (self.has(row.id) || !takes(launch)) continue;
    out.push({ run: row.id, launch });
  }
  const selfCounted = own.filter(({ row, launch }) => self.has(row.id) && !launch?.files?.length && !launch?.filesFromRun).length;
  return { inputs: out, counted, looked: own.length, unfit: own.length - out.length - files - selfCounted, files, own: selfCounted, unread };
}

/** Whether a run's newest grade gives the owner's known answer for everything a check compares on it (checkInputOf):
 *  the answer marked right, or an expected answer with a value at every agree_on path (`on`; none, any expected answer,
 *  written over the whole answer). A grade that only marked it wrong is none: under agree_on it names no field, and the
 *  run's own answer would stand as the known one. */
const trustedGrade = (grade: Parameters<typeof comparedGrade>[0], on: readonly string[] | undefined): boolean => {
  const known = comparedGrade(grade);
  if (!known) return false;
  if (known.correct) return true;
  return known.expected !== undefined && (!on?.length || on.every((path) => valueAtPath(known.expected!, path) !== undefined));
};

/** Whose runs a check reads its inputs from (checkInputs): the caller of the run whose claim starts it (run-caller.ts),
 *  or every caller's, for its owner's replay (askReplay), which no run of anyone's asked. */
type CheckCallers = { readonly caller: string } | { readonly everyCaller: true };

/** Starts a new revision's one check: a replay run of it on each input of the agent's last compile_after completed runs
 *  (checkInputs), at workflow cost, the agent taking the runs meanwhile; reserved with the bar its definition says now
 *  (CheckBar) and only while no other revision of the workflow is replaying (one at a time). A later claim, or the
 *  replay's read, decides it once its runs ended (settleCheck). A short window waits. With a full window but no
 *  input it takes, it is decided at once: never promoted, it stops with nothing checked (stopUnchecked). A step-down's (`from`,
 *  the digest it stepped down from: learn/step-down.ts) is the same check at the same bar, a first attempt, on the
 *  agent's last runs alone (no audit hold's), never one the agent answered through any revision of the workflow unless
 *  graded; every record of it names `step_down`, and with nothing to check it on it is held, not stopped. */
async function startCheck(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, from?: string, prior?: PromotionRecord): Promise<void> {
  const { store, agentId, log } = deps;
  if ((deps.launch.sourceProject || sourceSyncOf((await store.agents.revision(deps.revisionId))?.body)) && !deps.admitAuxiliary) {
    log(`workflow-first: ${PROJECT_REPLAY_REFUSED}`);
    return;
  }
  const loop = await loopOfRevision(deps);
  // Its replay runs are runs the runner starts: on the claimed run's own key while its claim holds it, else on the
  // server's; skipped where the run's key was erased, or the server holds none (claimSpendOff).
  const off = deps.spendOff?.("A learned workflow's replay check");
  if (off) return void log(`workflow-first: ${off} ${workflow.name} at ${digest} is not checked and does not serve this run`);
  // On the run's own key it starts at the run's end, out of what learning's bound for the run leaves then (keyedCapOf): never beside
  // the run's own turn, which it would leave no room. Only where the runner can seal the key for its runs.
  const keyed = deps.keyed?.() === true;
  if (keyed && !deps.ending) {
    if (!deps.atEnd || !deps.sealKey || !deps.runId) return void log(`workflow-first: ${workflow.name} at ${digest} is not checked on this claim: its runs would spend on this run's own key, which this claim cannot hand them; it does not serve this run`);
    deps.atEnd.later(() => startCheck({ ...deps, ending: true }, workflow, digest, from, prior));
    return void log(`workflow-first: ${workflow.name} at ${digest} is new: it is checked at this run's end, on this run's own key, out of what its cap leaves then; it does not serve this run`);
  }
  // Its inputs are runs of this run's caller alone (run-caller.ts): a run no caller started has none, and checks nothing.
  const { caller } = deps.launch;
  if (caller === undefined) return void log(`workflow-first: ${workflow.name} at ${digest} is not checked on this claim: this run names no caller, so no earlier run is its own to check it against; it does not serve this run`);
  // Only the agent's newest revision is checked: a run pinned to an older save lays an older text.
  const newest = deps.newest ? await deps.newest(workflow.name) : undefined;
  if (!prior && newest !== undefined && newest !== digest) {
    log(`workflow-first: ${workflow.name} at ${digest} is not the agent's newest revision of it (${newest}); it is not checked and does not serve this run`);
    return;
  }
  // One check at a time, and one at work finishes: decided here once its runs ended (its verdict stands), never
  // cancelled. While it runs, this revision waits, recording nothing: the claim after it is decided starts this one.
  for (const ahead of replayingOf(await promotionsOf(store.learning, agentId), workflow.name, digest)) await settleAhead(deps, workflow.name, ahead);
  const records = await promotionsOf(store.learning, agentId);
  const rival = replayingOf(records, workflow.name, digest)[0];
  if (rival) {
    log(`workflow-first: ${workflow.name} at ${digest} waits: ${rival.digest} is being checked (one check at a time); it does not serve this run`);
    return;
  }
  const down = from === undefined ? undefined : { step_down: { from } };
  const bar: CheckBar = { ...loop, attempt: down ? 1 : attemptOf(records, workflow.name, digest) };
  const self = deps.own && deps.runId !== undefined ? deps.runId : undefined;
  const revision = await checkedRevision(deps);
  const { inputs, counted: has, looked, unfit, files, own, unread } = await checkInputs(deps, workflow,
    { of: [], saved: agentDigest(revision), matching: agentDigest(revision, deps.launch), n: loop.compile_after, recheck: !!prior, ...(self ? { self } : {}) },
    down || prior ? [] : auditInputsOf(records, workflow.name, digest), { caller }, loop.agree_on, down !== undefined);
  if (prior && inputs.length < loop.compile_after) return void log(`workflow-first: ${workflow.name} at ${digest} waits for a recheck with ${inputs.length} of ${loop.compile_after} fitting inputs under this definition`);
  if (has < loop.compile_after) return void log(`workflow-first: ${workflow.name} at ${digest} is ${deps.own ? "new" : "a draft"}: its check waits for ${plural(loop.compile_after, "completed run")} of the agent's own (serve_after; ${has} of ${loop.compile_after} so far: it needs ${plural(loop.compile_after - has, "more run")}); it does not serve this run`);
  const through = own ? `${own} answered through ${down ? "a revision of it" : "this revision itself"}, never counted as the agent's own answer unless graded` : "";
  // No input it takes, and a run it could be checked on keeps an egress this server does not read (a newer server's,
  // mid-deploy), whatever the others held: no verdict, no stop and no hold, nothing recorded, as that run may hold the
  // input it takes. A later claim, once a server that reads them runs or they read again, checks it then.
  if (!inputs.length && unread) {
    log(`workflow-first: ${workflow.name} at ${digest} is not checked on this claim: ${plural(unread, "run")} it could be checked on ${unread === 1 ? "keeps" : "keep"} an egress this server does not read, and no other has an input it takes; a later claim checks it, and it does not serve this run`);
    return;
  }
  if (!inputs.length && down) {
    const why = !looked ? "the agent has no completed run of its own to check it against" : `none of the agent's last ${plural(looked, "completed run")} has an input it takes${through ? ` (${through})` : ""}`;
    await holdUnchecked(deps, workflow.name, digest, bar, `${NOTHING_TO_CHECK}: ${why}; ${STEP_DOWN_BACK}`, (was) => was === undefined, { extra: down });
    return;
  }
  if (!inputs.length) {
    // Nothing of the agent's to check it on (a workflow landed before any run it fits): never promoted unchecked. It
    // stops, its record naming why (the compile's draft error), and asks no recompile: a revision would have nothing to be
    // checked on either.
    const why = !looked
      ? "the agent has no completed run of its own to check it against"
      : `none of the agent's last ${plural(looked, "completed run")} has an input it takes${files || own ? ` (${[...(files ? [`${files} came with an uploaded file, which a check never replays`] : []), ...(through ? [through] : []), ...(unfit ? [`${unfit} do not fit its input`] : [])].join("; ")})` : ""}`;
    await stopUnchecked(deps, workflow.name, digest, bar, why, (was) => was === undefined);
    return;
  }
  // Each keyed replay's share of what the run's learning bound leaves (never what its cap leaves: the cap bounds its
  // agent's work, not its learning); too little for each, it drops (`learning_bound`), named as the run's learning work
  // so its learning_work reads ended and says why, and nothing is reserved: a later claim checks it.
  const capUsd = keyed ? await keyedCapOf(deps, inputs.length) : undefined;
  if (capUsd === null) {
    await noteLearningChild(store.settings, deps.runId!, { run: null, kind: "replay", at: (deps.now ?? Date.now)(), keyed: true, dropped: "learning_bound" });
    return void log(`workflow-first: ${workflow.name} at ${digest} is not checked: what this run's learning bound (its cap and learning's runaway bound past it) leaves is too little for ${plural(inputs.length, "replay run")} on its own key (learning_bound); it does not serve this run`);
  }
  const said = `checking ${down ? `its answer on the fast tier (a step-down of ${from})` : "it"} on ${plural(inputs.length, "input")} of the agent's last ${plural(bar.compile_after, "completed run")} against its own answers${through ? ` (${through})` : ""}`;
  const reserved = await reserve(deps, workflow, digest, inputs, said, (was) => prior ? was?.decided === "promote" && was.at === prior.at && was.agent_digest === prior.agent_digest : was === undefined, bar, keyed ? { capUsd } : undefined, down);
  if (!reserved.won) {
    log(`workflow-first: ${workflow.name} at ${digest}: another claim's decision on it came first; it does not serve this run`);
    return;
  }
  log(`workflow-first: ${workflow.name} at ${digest} is new: ${said} before it serves`);
  // The check of what the run wrote at its own end is decided as soon as its replays end: nothing else would until the
  // agent's next run. A check a claim started is decided at a later claim, as before.
  if (deps.own) settleWhenEnded(deps, workflow, digest);
}

/** How long a reserved check's watcher waits between reads of its replay runs: the first reads soon (a replay runs one
 *  learned workflow on one input, seconds), then less often, never more than the last. */
const SETTLE_WAITS_MS = [250, 500, 1_000, 2_000, 5_000] as const;

/** Decides a check a run's end reserved (checkWritten) as soon as its replay runs ended (settleCheck), never waiting for
 *  another claim: a passing check promotes the revision at once, so the agent's very next run is served by it. Runs beside the claim
 *  in the runner's process, reading the check's record and runs until it is decided (here, by a claim, or by a read)
 *  or its deadline passed (REPLAY_DEADLINE_MS: settleCheck decides it then, the runs not ended failed); a read that
 *  fails ends it, and a later claim decides the check as before. Its reads take no claim's context (the claim ended). */
function settleWhenEnded(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string): void {
  const ports: PromotionDeps = { ...deps, context: BACKGROUND_CONTEXT };
  const now = deps.now ?? Date.now;
  const until = now() + REPLAY_DEADLINE_MS + SETTLE_WAITS_MS.at(-1)!;
  void (async () => {
    for (let i = 0; now() <= until; i++) {
      await new Promise((resolve) => setTimeout(resolve, SETTLE_WAITS_MS[Math.min(i, SETTLE_WAITS_MS.length - 1)]).unref());
      const record = promotionOf(await promotionsOf(ports.store.learning, ports.agentId), workflow.name, digest);
      if (record?.decided !== "replaying") return;
      if (await settleCheck(ports, workflow, digest, record)) return;
    }
  })().catch((error: unknown) => deps.log(`workflow-first: ${workflow.name} at ${digest}: its check is decided at a later claim (${(error as Error)?.message ?? error})`));
}

/** At the end of a run that wrote a learned workflow's revision (its compile turn, a recompile or a revise kept one:
 *  main's text of it is this run's, LearnedItem.run), that revision's check starts at once (startCheck, `own`): on this
 *  run's inputs and the agent's last runs before it, never waiting for the agent's next run to start it. With fewer of
 *  the agent's completed runs than the check waits for (serve_after; this one counted), it starts on a later claim, as
 *  before, and the reads say how many more it needs (checkWaitsOf). A revision any record names already (a claim checked
 *  it) or a step-down (written at a claim, never a compile) is left as it is. Queued at the claim (learned-first.ts) to run
 *  at the run's end; nothing here fails the run: a failure is logged, and the next claim starts the check. */
export async function checkWritten(deps: PromotionDeps): Promise<void> {
  const { store, agentId, runId, log } = deps;
  if (runId === undefined) return;
  try {
    const view = await readView(learningOf(store, agentId));
    const written = view?.workflows.filter((one) => one.status === "active" && one.run === runId) ?? [];
    if (!view || !written.length) return;
    const texts = await workflowsAt(deps, view.main);
    // Its replay runs lay the save that holds what this run wrote (its record's commit), never the seed this run
    // started from, which holds none of it.
    const launch: RunLaunch = deps.launch.learning ? { ...deps.launch, learning: { ...deps.launch.learning, seed: view.main } } : deps.launch;
    for (const item of written) {
      const text = texts.find((one) => one.name === item.name);
      if (!text) continue;
      const digest = workflowDigest(text);
      if (promotionOf(await promotionsOf(store.learning, agentId), item.name, digest)) continue;
      if ((await stepDownFrom(deps, item.name, digest)) !== undefined) continue;
      await startCheck({ ...deps, launch, ending: true, own: true }, text, digest);
    }
  } catch (error) {
    log(`workflow-first: the check of what this run wrote did not start at its end (${(error as Error)?.message ?? error}); the next claim starts it`);
  }
}

/** The newest readable start under the saved definition, within the first page of completed runs. */
export async function checkDefinition(store: Store, agentId: string, revision: RevisionRow) {
  const saved = agentDigest(revision);
  const { own: [latest] } = await checkRunsOf({ store, agentId }, { saved, matching: undefined, of: [], n: 1 }, { everyCaller: true }, []);
  return { saved, launch: latest?.launch, matching: agentDigest(revision, latest?.launch) };
}

/** Use the same window as the claim, including the fitting-input rule for a stale champion. */
export async function checkWaitsOf(read: { readonly store: Store; readonly agentId: string; readonly shown: () => Promise<Shown>; revision?: RevisionRow | null; expected?: string }, records: readonly PromotionRecord[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    const view = await readView(learningOf(read.store, read.agentId));
    if (!view) return out;
    const texts = await workflowsAt(read, view.main);
    const expected = "expected" in read || !read.revision ? read.expected : (await checkDefinition(read.store, read.agentId, read.revision)).matching;
    for (const item of view.workflows) {
      const text = item.status === "active" ? texts.find((one) => one.name === item.name) : undefined;
      if (!text) continue;
      const record = promotionOf(records, item.name, workflowDigest(text));
      if (record && (record.decided !== "promote" || record.via === "sdk" || !read.revision || record.agent_digest === expected)) continue;
      const needs = await checkNeedsOf(read.store, read.agentId, item.run, read.revision, record && text, expected);
      if (needs > 0) out.set(item.name, needs);
    }
  } catch {
    // Said nowhere: the read says the state alone.
  }
  return out;
}

/** The writer identifies the caller. The current definition determines which answers count. */
export async function checkNeedsOf(store: Store, agentId: string, run: string | null, current?: RevisionRow | null, recheck?: LearnedWorkflow, expected?: string): Promise<number> {
  const row = run === null ? undefined : await store.runs.get(run);
  const launch = row ? await store.runs.launch(row.id).then((one) => readLaunchBody(one.body), () => undefined) : undefined;
  if (row && launch?.caller === undefined) return 0;
  const id = current?.id ?? (await store.agents.get(agentId))?.currentRevision;
  if (!current && !id) return 0;
  const revision = current ?? await checkedRevision({ store, revisionId: id! });
  const body = revision.body as AgenticBody;
  if (body.sdk || body.native || body.cli_learning) {
    const setting = runLearningOf(launch, row?.revisionId ? (await store.agents.revision(row.revisionId))?.body : body);
    const n = loopOf(setting).compile_after;
    return draftsEarly(setting) ? n - (await lastOwnRuns(store, agentId, n, undefined, launch?.caller)).length : 0;
  }
  const { compile_after: n } = loopOf(await learningOfAgentNow(store, agentId, revision));
  const pick = { of: [], n, saved: agentDigest(revision), matching: expected ?? (await checkDefinition(store, agentId, revision)).matching, recheck: !!recheck };
  const of: CheckCallers = launch?.caller ? { caller: launch.caller } : { everyCaller: true };
  const window = recheck ? await checkInputs({ store, agentId }, recheck, pick, [], of) : await checkRunsOf({ store, agentId }, pick, of, []);
  return n - window.counted;
}

/** The words a stopped check's record starts with when it had nothing to check its draft on. */
export const NOTHING_TO_CHECK = "nothing to check it on";
/** What a held check compared on the whole answer says when it answered some inputs alone and agreed on none: only a
 *  check no grader compared (no agree_on, and no model's verdict was kept: its route could not be made, or its run kept
 *  none). */
export const NEVER_WORD_FOR_WORD = "its answers never matched the agent's word for word, and no model compared their decisions (the replays kept no grader's verdict); name the fields that carry the decision (learning.agree_on)";
export { unreadWords };
/** Why a check with an unread comparison decided nothing: `readable` of the `alone` inputs it answered alone could be
 *  compared, under READABLE_MIN, `unread` of them unread (learn/field-check.ts CheckVerdict.undecided). */
export const notDecidedWords = (readable: number, alone: number, unread: number): string =>
  `not decided: ${readable} of ${alone} answered alone could be compared, and a check decides on ${READABLE_MIN} at least (${unreadWords(unread)})`;
/** What a held check the grader compared says of the inputs it disagreed on: k of n, with one of the decisions. */
export const differentDecisionWords = (k: number, n: number, example: string | undefined): string => `its answers reached a different decision from the agent's on ${k} of ${n}${example ? ` (for example: ${example})` : ""}`;

/** The one writer of a hold with nothing checked (n 0): `name` at `digest` held for `reason`, never promoted, its check
 *  the bar it was held at (`check`: what else the record keeps of it), `stopped` when nothing compiles again until it
 *  restarts (STOP_RESTARTS), and `extra` on the record (a connected agent's check: what its reservation carries). Kept only while
 *  `still` holds of the digest's record (the one write), and logged. */
async function holdUnchecked(deps: DecideDeps, name: string, digest: string, bar: CheckBar, reason: string, still: Parameters<typeof recordPromotion>[3], { stopped = false, check = {}, extra = {} }: { stopped?: boolean; check?: Partial<CheckRecord>; extra?: Partial<PromotionRecord> } = {}) {
  const decided = await recordPromotion(deps.store.learning, deps.agentId, { workflow: name, digest, at: iso((deps.now ?? Date.now)()), decided: "hold", reason, check: { ...bar, n: 0, agreed: 0, alone: 0, agent_agreed: 0, of: [], ...check, ...(stopped ? { stopped: true } : {}) }, ...seedOf(deps), ...extra }, still);
  if (decided.won) deps.log(`workflow-first: ${name} at ${digest} ${stopped ? "stopped" : "held"}: ${reason}`);
  return decided;
}

/** Stops a draft its check had nothing to run on (`why`: no input of the agent's it takes, or every input skipped at a
 *  write): held, never promoted unchecked, its record `stopped` (nothing compiles again until it restarts: STOP_RESTARTS)
 *  and naming the cause, which the compile's draft errors show (store-reads/loop.ts). It asks no recompile: a revision
 *  would have nothing to be checked on either, and a stop with nothing checked never counts as a compile's first check
 *  (attemptOf). */
const stopUnchecked = (deps: DecideDeps, name: string, digest: string, bar: CheckBar, why: string, still: Parameters<typeof recordPromotion>[3], check: Partial<CheckRecord> = {}, extra: Partial<PromotionRecord> = {}) =>
  holdUnchecked(deps, name, digest, bar, `${NOTHING_TO_CHECK}: ${why}. It is not promoted, and it stops: ${STOP_RESTARTS}`, still, { stopped: true, check, extra });

/** One input a check ran its draft on: the agent's run (`of`) and its input, the agent's recorded answer, and what the
 *  draft did: its answer when it answered alone, why it handed the input back, or failed (or skipped a write). A
 *  reserved input whose replay run was never created, or never ended, by the check's deadline failed (`unstarted` for
 *  the first). `expected` and `correct`: the agent run's newest grade (learn/promote.ts Grade), when it has one: its
 *  expected answer is the known answer (written over the agent's, or at each agree_on path it holds); and whether
 *  the agent's answer was right. `corrected`: the owner's correction that run took by message (correctionOf), in their
 *  words, when no grade's expected answer stands (learn/promote.ts correctionCounts): the known answer is the agent's
 *  as the correction changes it, the agent's own known wrong. */
export type CheckRow = { readonly of: string; readonly input: string; readonly agent: string | null; readonly outcome: ReplayOutcome; readonly answer: string | null; readonly escalated?: string; readonly skipped?: Skipped; readonly actions?: ReplayActions; readonly unstarted?: true; readonly compared?: Compared; readonly expected?: Readonly<Record<string, unknown>>; readonly correct?: boolean; readonly corrected?: string };

/** The field a check judges a whole answer as, with no agree_on. */
export const WHOLE_ANSWER = "answer";

/** A check row as learn/field-check.ts judges it, the one comparison a check and an audit make: an input answered alone
 *  with one field per agree_on path (the draft's, the agent's and the grade's value there, compared as values: a path
 *  that does not resolve on a side is never right), else one field, the whole answer (`answer`), right as compareAnswers
 *  says (`compared`, answered with it: equal, or the same decision by the grader's verdict its run kept) against its
 *  best known answer: a grade's expected answer written over the agent's (learn/promote.ts knownAnswerText), the grade
 *  saying whether the agent's was right; else, when its owner corrected the run by message (`corrected`), the agent's
 *  answer as that correction changes it: the agent's known wrong, and the draft right only as a grader's verdict asked
 *  with the correction says (only that verdict counts, equal answers or not). With no such verdict kept (no fast model, a
 *  request that failed) the input is unjudged, neither right nor wrong: a message's words are not known to correct
 *  anything (an owner's question or thanks is taken as one too) until a model reads them beside the answer, so its
 *  disagreement names the correction unjudged (FieldAnswers.unasked), never a grade; else the agent's
 *  answer, known wrong when a grade with no expected answer said so. The field's `grade` is the grade's own expected
 *  answer, the part its owner gave, and its `correction` the owner's words, which a disagreement shows the recompile
 *  (and a purge blanks). Field names are never taken from a grade: its keys are a person's data, which a run's purge
 *  must leave nowhere. Under agree_on a grade that said the answer was wrong, with no expected answer, names no field,
 *  so it changes nothing there, nor does a correction, whose words name no field either. */
function checkInputOf(row: CheckRow, on: readonly string[] | undefined): { readonly input: CheckInput; readonly compared?: Compared } {
  const outcome = row.outcome === "skipped_write" ? "skipped" : row.outcome;
  if (outcome !== "answered") return { input: { input_id: row.of, outcome } };
  if (on?.length) {
    return { input: { input_id: row.of, outcome, fields: Object.fromEntries(on.map((path): [string, FieldAnswers] => {
      const grade = row.expected ? valueAtPath(row.expected, path) : undefined;
      return [path, { workflow: answerAt(row.answer, path), agent: answerAt(row.agent, path), ...(grade !== undefined ? { grade } : {}) }];
    })) } };
  }
  // A grade that marked the agent's answer wrong, yet whose expected answer written over it is that answer, contradicts
  // itself: no known answer there, neither right nor wrong (unjudged).
  const contradicts = row.correct === false && row.expected !== undefined && row.agent !== null && sameAnswer(knownAnswerText(row.agent, row.expected), row.agent);
  const corrected = row.expected === undefined ? row.corrected : undefined;
  const graded = contradicts ? { no_known: true as const } : row.expected ? { grade: row.expected, ...(row.correct !== undefined ? { agent_correct: row.correct } : {}) } : corrected !== undefined ? (row.compared?.corrected !== undefined ? { correction: corrected, agent_correct: false } : { correction: corrected, agent_correct: false, unasked: true as const }) : row.correct === false ? { agent_correct: false } : {};
  const compared = compareAnswers(row.answer, row.expected ? knownAnswerText(row.agent, row.expected) : row.agent, row.compared, corrected !== undefined);
  // The answers as sameAnswer reads them, so a draft that says the agent's answer in another dress repeats it. A verdict
  // that could not be read counts neither way (FieldAnswers.unread).
  return { input: { input_id: row.of, outcome, fields: { [WHOLE_ANSWER]: { workflow: answerValue(row.answer), agent: answerValue(row.agent), agrees: compared.same, ...graded, ...(compared.unread ? { unread: true as const } : {}) } } }, compared };
}

/** One answer judged as the check judges an input it answered alone (checkInputOf, learn/field-check.ts): `answer`
 *  against its known answer, a grade's expected answer (`expected`, written over `agent`'s, whose rightness `correct`
 *  says) where one exists, else `agent`'s. True: right on every field. False: wrong on one. Null: a field had no known
 *  answer and none was wrong (a grade that contradicts itself). The audit's one verdict (runner/audit.ts). */
export function answerJudged(row: Pick<CheckRow, "agent" | "answer" | "compared" | "expected" | "correct">, on: readonly string[] | undefined): boolean | null {
  const { agreed, fields } = tallyOf([checkInputOf({ of: "", input: "", outcome: "answered", ...row }, on).input]);
  if (agreed) return true;
  return Object.values(fields).some((by) => KNOWN.some((known) => (by[known]?.workflow_right ?? 0) < (by[known]?.n ?? 0))) ? false : null;
}

/** Decides `ahead`, the check at work for a revision older than the laid (newest) one, as a claim laying it would
 *  (relaunch, then settleCheck) once its runs ended: its text read at its record's commit, its verdict standing (promote
 *  or hold) though a newer revision waits. Left replaying while a run of it is at work, or when its text cannot be read
 *  (its read, replayView, decides it then). */
async function settleAhead(deps: PromotionDeps, name: string, ahead: PromotionRecord): Promise<void> {
  const text = ahead.commit && deps.champion ? await deps.champion(name, ahead.commit).catch(() => undefined) : undefined;
  if (text === undefined || workflowDigest(text) !== ahead.digest) {
    deps.log(`workflow-first: ${name} at ${ahead.digest} is being checked, and its text could not be read from its learning commit to decide it at this claim`);
    return;
  }
  await relaunch(deps, text, ahead.digest, ahead);
  await settleCheck(deps, text, ahead.digest, ahead);
}

/** A check's rows, once every replay run ended (or REPLAY_DEADLINE_MS passed); undefined while one is at work or not
 *  created yet. One row per reserved input, so every one counts: a run not ended by the deadline failed, and so did one
 *  never created by then (`unstarted`: the server stopped after reserving it, say), its input read from the agent's run
 *  the record names for it. With what its runs cost, the rows' outcomes (one per row, the never created failed), and how
 *  many were never created by the deadline. Each row carries its agent run's newest grade's expected answer (when not
 *  empty) and whether it was right (CheckRow.expected, correct), and the owner's correction it took by message
 *  (CheckRow.corrected). */
async function checkRows(deps: Pick<PromotionDeps, "store" | "agentId" | "context" | "now">, record: PromotionRecord): Promise<{ rows: CheckRow[]; cost: number | null; outcomes: ReplayOutcomes; unstarted: number } | undefined> {
  const { store, context } = deps;
  const runs = await Promise.all((record.runs ?? []).map((id) => store.runs.get(id)));
  const late = (deps.now ?? Date.now)() - Date.parse(record.at) > REPLAY_DEADLINE_MS;
  if (!late && runs.some((row) => !row || !FINAL_STATES.includes(row.state))) return undefined;
  // A replay whose end was written with its cost or metrics unknown for want of an answer, its runner still reading them
  // again (end-repair.ts): waited for as one at work, so the decision never keeps an unknown cost, nor reads an outcome
  // from metrics about to be written. Past the deadline it is read as it stands.
  const at = (deps.now ?? Date.now)();
  if (!late && (await Promise.all(runs.map((row) => endRepairPending(store.settings, row!, at)))).some(Boolean)) return undefined;
  // The newest grade of each run (gradesOf keeps them oldest first): a re-grade replaces what an earlier one said.
  const grades = new Map((await gradesOf(store.learning, deps.agentId)).map((grade) => [grade.run, grade] as const));
  // An input whose grader was asked is judged on the grade and the correction it was asked against (Compared.graded,
  // corrected): one given after that is not the verdict's, so it counts from the next check, never makes this verdict
  // stale. With no verdict kept, on the run's newest grade and the correction it took (correctionOf), when that grade
  // leaves room for one (correctionCounts): an answered input's alone, which is all the check judges on them.
  const graded = async (of: string, compared: Compared | undefined, answered: boolean): Promise<Pick<CheckRow, "expected" | "correct" | "corrected">> => {
    if (compared?.graded !== undefined) return { ...(compared.graded ?? {}), ...(compared.corrected !== undefined ? { corrected: compared.corrected } : {}) };
    const grade = comparedGrade(grades.get(of));
    const corrected = answered && correctionCounts(grade) ? await correctionOf(store, of) : undefined;
    return { ...(grade ?? {}), ...(corrected !== undefined ? { corrected } : {}) };
  };
  const rows: CheckRow[] = [];
  for (const [i, run] of runs.entries()) {
    const reservedOf = record.inputs?.[i];
    const launch = run ? await store.runs.launch(run.id).then((one) => readLaunchBody(one.body), () => undefined) : undefined;
    const replayed = launch?.replay?.of;
    if (!run || !launch || !replayed) {
      // Never created (or its launch unreadable): a failed input, never left out of n.
      const of = reservedOf;
      const from = of ? await store.runs.launch(of).then((one) => readLaunchBody(one.body), () => undefined) : undefined;
      rows.push({ of: of ?? record.runs![i]!, input: from ? inputText(from.input) : "", agent: of ? await answerOf(store, of, context) : null, outcome: "failed", answer: null, ...(run ? {} : { unstarted: true as const }) });
      continue;
    }
    const outcome = outcomeOf(run);
    const actions = metricsOf(run).replay?.actions ?? (record.agent_digest && outcome === "answered"
      ? { unreadable: true as const, matched: [], missing: [] } : undefined);
    const stoppedAt = outcome === "skipped_write" ? metricsOf(run).replay?.skipped : undefined;
    // The grader's verdict on this pair, asked at the replay run's end (runner/compare-end.ts).
    const compared = outcome === "answered" ? comparedOf(metricsOf(run).replay?.compared) : undefined;
    rows.push({
      ...(compared ? { compared } : {}),
      of: replayed, input: inputText(launch.input), agent: await answerOf(store, replayed, context), outcome,
      answer: outcome === "answered" ? await answerOf(store, run.id, context) : null,
      ...(outcome === "handed_back" ? { escalated: (await handedBackOf(store, run.id, context)) ?? "" } : {}),
      ...(stoppedAt ? { skipped: stoppedAt } : {}),
      ...(actions ? { actions } : {}),
      ...(await graded(replayed, compared, outcome === "answered")),
    });
  }
  // The outcomes are the rows', so they add up to its n: a reserved run never created is a failed input there too.
  const outcomes = { ...NO_OUTCOMES };
  for (const row of rows) outcomes[row.outcome] += 1;
  return { rows, cost: replayCost(runs, late), outcomes, unstarted: rows.filter((row) => row.unstarted).length };
}

/** A run's input as a check's disagreement shows it: its text, else its JSON. */
const inputText = (input: unknown): string => (typeof input === "string" ? input : JSON.stringify(input) ?? "");

/** What a replay run's workflow said when it handed its input back: its learned_workflow call's result. */
async function handedBackOf(store: PromotionDeps["store"], runId: string, context: Context): Promise<string | undefined> {
  try {
    const rows = await runTimeline(store, runId, context, { settled: true, caps: { text: Number.POSITIVE_INFINITY } });
    return rows.findLast((row) => row.kind === "tool_result" && row.tool_name === LEARNED_WORKFLOW_TOOL)?.tool_result_preview ?? undefined;
  } catch {
    return undefined;
  }
}

/** A replaying check's decision, once its replay runs ended (checkRows); undefined while one is at work. */
async function settleCheck(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, record: PromotionRecord): Promise<PromotionRecord | undefined> {
  const { name } = workflow;
  // Before any row is read: a correction saved while they are read, or judged, is after this save.
  const newest = await newestSaveOf(deps);
  const read = await checkRows(deps, record);
  if (!read) return undefined;
  const bar: CheckBar = record.check ?? { ...await loopOfRevision(deps), attempt: 1 };
  const decided = await decideCheck(deps, name, digest, bar, { ...read, newest }, (was) => sameReplay(was, record), { ...(record.required ? { required: record.required } : {}), ...(record.agent_digest ? { agent_digest: record.agent_digest } : {}), ...(record.runs ? { runs: record.runs } : {}), ...(record.replay_id ? { replay_id: record.replay_id } : {}), ...(record.commit ? { commit: record.commit } : {}), ...(record.step_down ? { step_down: record.step_down } : {}) });
  if (decided.won) {
    const cancelled = await cancelUnended(deps, record);
    if (cancelled) deps.log(`workflow-first: ${name} at ${digest}: ${plural(cancelled, "replay run")} still at work past the check's deadline cancelled`);
  }
  return decided.record?.decided === "replaying" ? undefined : decided.record;
}

/** A check's rows judged field by field (learn/field-check.ts check) on its bar, added to `before` (a connected agent's
 *  turns checked so far): each field of agree_on, else the whole answer (checkInputOf), against its best known answer;
 *  the inputs it did not agree on (not answered alone, or a field wrong), each naming the fields it had wrong, each text
 *  cut of the host's secrets whole, then shortened (redact/secrets.ts excerptShown); and the model that compared, when it
 *  read any input's answers: the fast model, else the agent's own (`own`). */
async function judgeRows(deps: Pick<DecideDeps, "shown">, bar: CheckBar, rows: readonly CheckRow[], before: CheckTurns | undefined) {
  const ran = rows.filter((row) => row.outcome !== "skipped_write");
  // With no agree_on, the draft's answer is compared whole with its known answer: equal, else the grader's verdict on
  // that pair, which its replay run asked (with no verdict, they differ). Under agree_on, fields and
  // grades are compared as values (checkInputOf).
  const on = bar.agree_on?.length ? bar.agree_on : undefined;
  const judged = new Map(rows.map((row) => [row, checkInputOf(row, on)]));
  const verdict = checkFields([...judged.values()].map((one) => one.input), bar, before);
  const missed = new Map<string, string[]>();
  for (const miss of verdict.misses) missed.set(miss.input_id, [...(missed.get(miss.input_id) ?? []), miss.field]);
  const by = [...judged.values()].find((one) => one.compared?.grader !== undefined)?.compared;
  const grader = by?.grader;
  const own = by?.own === true;
  const shown = await deps.shown();
  const cut = (text: string) => excerptShown(text, shown, CHECK_TEXT_MAX);
  // The known answers (a grade's, or the owner's correction in their words) each input's draft missed, for the
  // recompile: never the agent's own (shown); where a grade marked the agent's answer wrong without the right one
  // ("unknown") or contradicts itself ("contradicts"), that it did, no value made up.
  const known = new Map<string, CheckKnown[]>();
  for (const miss of verdict.misses) {
    if (miss.known === "agent") continue;
    const value = miss.known !== "grade" && miss.known !== "correction" ? undefined : cut(typeof miss.expected === "string" ? miss.expected : JSON.stringify(miss.expected) ?? "");
    known.set(miss.input_id, [...(known.get(miss.input_id) ?? []), { field: miss.field, known: miss.known, ...(value !== undefined ? { value } : {}) }]);
  }
  const disagreements: CheckDisagreement[] = [...(before?.disagreements ?? []), ...ran.filter((row) => row.outcome !== "answered" || row.actions?.missing.length || missed.has(row.of)).map((row) => {
    const differs = judged.get(row)!.compared?.differs_on;
    const fields = row.outcome === "answered" ? missed.get(row.of) : undefined;
    const expected = row.outcome === "answered" ? known.get(row.of) : undefined;
    return {
      run: row.of, input: cut(row.input), agent: row.agent === null ? null : cut(row.agent),
      ...(row.outcome === "answered" ? { draft: cut(row.answer ?? "") } : row.outcome === "handed_back" ? { escalated: cut(row.escalated ?? "") } : { failed: true as const }),
      ...(differs ? { differs_on: cut(differs) } : {}),
      ...(fields ? { fields } : {}),
      ...(expected ? { expected } : {}),
    };
  })];
  return { verdict, disagreements, grader, own };
}

/** Hand-backs leave the action to the agent. Only an answered input demonstrates a recorded call. */
function actionProblem(rows: readonly CheckRow[], sdk: boolean, required: PromotionRecord["required"]): string | undefined {
  if (sdk) {
    const actions = rows.flatMap(row => row.actions?.missing ?? []);
    if (actions.length) return `the connected agent acted through ${listed(actions.map(toolWord))} and the shadow report cannot verify those calls`;
  }
  const answered = rows.filter(row => row.outcome === "answered");
  const missing = [...new Set(answered.flatMap(row => row.actions?.missing ?? []))];
  if (missing.length) return `it answered without making the recorded calls to ${listed(missing.map(toolWord))}`;
  if (rows.some(row => row.actions?.unreadable)) return "the recording of an agent run could not be read";
  const matched = new Set(answered.flatMap(row => row.actions?.matched ?? []));
  if (required?.question && !matched.has("ask_person")) return "no answered input matched a recorded ask_person question";
  if (required?.action && ![...matched].some(tool => !required.excluded.includes(tool)))
    return "no answered input matched a recorded action";
  const unsupported = skippedToolsOf(rows).filter(one => !matched.has(one.tool));
  if (unsupported.length) return `no answered input made a recorded call to ${listed(unsupported.map(one => toolWord(one.tool)))}`;
  if (rows.some(row => row.outcome === "skipped_write" && !row.skipped)) return "the skipped tool could not be identified";
  return undefined;
}

/** The newest learning save before the decision reads its evidence. */
const newestSaveOf = async (deps: Pick<DecideDeps, "store" | "agentId">): Promise<string | null> =>
  (await deps.store.learning.saves(deps.agentId, { limit: 1 })).saves[0]?.id ?? null;

/** Two outcome counts added. */
const outcomesAdded = (a: ReplayOutcomes, b: ReplayOutcomes | undefined): ReplayOutcomes =>
  b ? { answered: a.answered + b.answered, handed_back: a.handed_back + b.handed_back, failed: a.failed + b.failed, skipped_write: a.skipped_write + b.skipped_write } : a;

/** Decides a check on its rows, with a connected agent's turns checked before them (`before`), judged field by field on
 *  its bar (judgeRows). Promoted when it serves (learn/field-check.ts: enough answered alone, every field passes); else
 *  held on its failing fields with the inputs it did not agree on, which the agent's next run's compile turn reads as
 *  data (its one recompile); a recompile's check that holds it too stops: nothing compiles again. No refit, queue or
 *  second replay. Kept only while `still` holds of the digest's record (the one write: of two claims at once, one
 *  decides). A step-down's (`extra.step_down`, learn/step-down.ts) is decided on the same bar, promoted only while the
 *  revision it stepped down from is the champion (read in the same write), and held, never stopped and asking no
 *  recompile: that revision serves again. A promote names `read.newest`, the agent's newest learning save when the caller
 *  began to read what it decides on (PromotionRecord.decided_save). */
export async function decideCheck(deps: DecideDeps, name: string, digest: string, bar: CheckBar, read: { rows: readonly CheckRow[]; cost: number | null; outcomes: ReplayOutcomes; unstarted: number; exactMismatchReason?: string; fresh_reads?: number; before?: CheckTurns; newest: string | null }, still: Parameters<typeof recordPromotion>[3], extra: Partial<PromotionRecord>) {
  const now = deps.now ?? Date.now;
  const { before } = read;
  const down = extra.step_down;
  const { verdict, disagreements, grader, own } = await judgeRows(deps, bar, read.rows, before);
  const { tally, fields, failing, joint, undecided } = verdict;
  const unread = tally.unread ?? 0;
  const score = { n: tally.n, agreed: tally.agreed, alone: tally.alone };
  const fieldCount = Object.keys(fields).length;
  const saysJoint = jointSaid(Object.values(fields).map((one) => one.pass), joint.pass);
  // A step-down that would serve, once the revision it stepped down from serves no more (a correction held it, say), is
  // held instead: never promoted over it.
  const serves = (records: readonly PromotionRecord[]) => !down || championOf(records, name)?.digest === down.from ||
    (promotionOf(records, name, digest)?.decided === "replaying" && records.findLast(one => one.workflow === name && one.decided === "promote")?.digest === digest &&
      promotionOf(records, name, down.from)?.decided === "promote");
  const gone = verdict.verdict === "serve" && !serves(await promotionsOf(deps.store.learning, deps.agentId));
  const actionHold = actionProblem(read.rows, extra.via === "sdk", extra.required);
  const ok = verdict.verdict === "serve" && !gone && !actionHold;
  const stopped = !ok && bar.attempt === 2 && !down;
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const shares = checkShares(score);
  // Inputs stopped at a write the recording lacks are no evidence either way; one stopped at an MCP tool its server listed
  // with no readOnlyHint names that tool (skipWordsOf), never a data problem.
  const tools = skippedToolsOf(read.rows);
  const outcomes = outcomesAdded(read.outcomes, before?.outcomes);
  const { skipped_write: skipped, failed } = outcomes;
  const { hint, why: skipWhy } = skipWordsOf(tools, skipped);
  const fresh = (read.fresh_reads ?? 0) + (before?.fresh_reads ?? 0);
  const numbers = { of: [...read.rows.map((row) => row.of), ...(before?.of ?? [])], cost_usd: read.cost, outcomes, ...(read.unstarted ? { unstarted: read.unstarted } : {}), ...(tools.length ? { skipped_tools: tools } : {}), ...(fresh ? { fresh_reads: fresh } : {}) };
  // Every input skipped at a write (each reserved input counts: one never created or never ended failed, so this is the
  // only way to none): nothing to check it on, so it stops, never promoted unchecked, and asks no recompile.
  if (!score.n) {
    const why = skipped ? `${plural(skipped, "input")} skipped because ${hint ? skipWhy : `each ${SKIPPED_WRITE} (a check never runs a write)`}` : "it ran on no input";
    if (down) return holdUnchecked(deps, name, digest, bar, `${NOTHING_TO_CHECK}: ${why}; ${STEP_DOWN_BACK}`, still, { check: numbers, extra });
    return stopUnchecked(deps, name, digest, bar, why, still, numbers, extra);
  }
  // A run never created is a failed outcome too, said once: as never started.
  const ranFailed = failed - read.unstarted;
  const aside = [...(ranFailed ? [`${ranFailed} failed: a step failed, or it was still at work at the check's deadline`] : []), ...(skipped ? [`${skipped} skipped: ${skipWhy}`] : []), ...(read.unstarted ? [`${read.unstarted} never started by the check's deadline (the server stopped after reserving it, say), each a failed input`] : [])].join("; ");
  // Every input reserved and none started (a launch interrupted before its first run existed): each counts failed in n,
  // and the words say none ran.
  const said = read.unstarted === score.n
    ? `none of its ${plural(score.n, "check run")} started by the check's deadline (its launch was interrupted: the server stopped after reserving it, say): nothing was checked`
    : `checked on ${score.n} of the agent's inputs: answered ${score.alone} alone (${pct(shares.alone)}, the bar ${pct(bar.alone_min)})${Object.keys(fields).length ? `; ${Object.values(fields).map((one) => one.reason).join("; ")}` : ""}${saysJoint ? `; right on every field at once: ${joint.agreed} of ${joint.alone} (${pct(joint.alone ? joint.agreed / joint.alone : 0)}, the bar ${pct(bar.agree_min)})` : ""}${grader ? (own ? `; compared by the agent's own model (${grader}; no fast model is set)` : `; compared by the fast model (${grader})`) : ""}${aside ? ` (${aside})` : ""}`;
  // The whole answer compared with the agent's: with the grader, how many answered alone reached another decision, with
  // one it named; never once the same and no grader: free text two runs never repeat, most likely, so the owner is told
  // what to set.
  const whole = bar.agree_on?.length ? undefined : fields[WHOLE_ANSWER]?.by.agent;
  const differed = whole ? whole.n - whole.workflow_right : 0;
  const example = disagreements.find((one) => one.differs_on !== undefined)?.differs_on;
  // Too few comparisons read to decide: the hold says that, never that the workflow decided otherwise.
  const verbatim = ok ? "" : undecided ? `; ${notDecidedWords(joint.alone, tally.alone, unread)}` : !whole ? "" : grader ? (differed > 0 ? `; ${differentDecisionWords(differed, whole.n, example)}` : "") : whole.workflow_right === 0 ? `; ${read.exactMismatchReason ?? NEVER_WORD_FOR_WORD}` : "";
  const heldOn = actionHold ? `held because ${actionHold}` : `held${failing.length ? ` on ${listed(failing)}` : !joint.pass && fieldCount ? " on its fields together" : ""}${verbatim}`;
  const reason = down
    ? ok ? `${said}: promoted, its answer on the fast tier serving in place of ${down.from}` : gone ? `${said}, but ${STEP_DOWN_GONE}: held, never promoted in its place` : `${said}: ${heldOn}; ${STEP_DOWN_BACK}`
    : ok ? `${said}: promoted` : stopped ? `${said}: ${heldOn}, and this was the recompile's check, so it stops: ${STOP_RESTARTS}` : `${said}: ${heldOn}; the agent's next run recompiles it once with the inputs it did not agree on`;
  const check: CheckRecord = { ...bar, ...score, agent_agreed: tally.agent_agreed, joint: joint.pass, ...(fieldCount ? { fields } : {}), ...numbers, ...(disagreements.length ? { disagreements } : {}), ...(unread ? { unread } : {}), ...(undecided ? { undecided: true as const } : {}), ...(stopped ? { stopped: true as const } : {}), ...(grader ? { grader } : {}) };
  const record: PromotionRecord = { workflow: name, digest, at: iso(now()), decided: ok ? "promote" : "hold", reason, check, ...seedOf(deps), ...extra, ...(ok ? { decided_save: read.newest } : {}) };
  // A check that outlives its revision's run: the run's purge never stops it (it replays other runs' inputs), and the
  // purge deletes the revision's rows and records. No version of the workflow holds the digest then: nothing is written
  // (recordPromotion), no hold and no promote of the purged run's text. Read in the record's own write, so no purge goes
  // between.
  const decided = await recordPromotion(deps.store.learning, deps.agentId, record, ok && down ? (was, items) => still(was, items) && serves(items) : still);
  if (decided.won) deps.log(`workflow-first: ${name} at ${digest} ${decided.record?.decided === "promote" ? "promoted" : "held"}: ${decided.record?.reason}`);
  return decided;
}

/** Reserves a check of `workflow` at `digest` on `inputs`, then starts its runs: its replaying record names the replay
 *  runs it will start (their ids, and the replay's own, minted here), kept only when `still` holds of the digest's record
 *  now and no other revision of the workflow replays, in the one guarded write. Only the writer that kept it starts them:
 *  a claim of the same digest, or of another revision, or a person's ask, at once, starts none. A claim's (startCheck) and
 *  a person's (askReplay) are this one reservation. */
async function reserve(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, inputs: readonly ReplayInput[], reason: string, still: (was: PromotionRecord | undefined) => boolean, check: CheckBar, keyed?: { readonly capUsd: number | undefined }, extra: Partial<PromotionRecord> = {}) {
  const now = deps.now ?? Date.now;
  const ids = inputs.map(() => uuidv7());
  const launch = replayLaunchOf(deps, keyed);
  const revision = await checkedRevision(deps);
  const agent_digest = agentDigest(revision, deps.launch);
  const required = await checkedStart(revision, deps.launch, deps.store, deps.runId);
  const reserved = await recordPromotion(deps.store.learning, deps.agentId, { workflow: workflow.name, digest, agent_digest, required, at: iso(now()), decided: "replaying", reason, runs: ids, inputs: inputs.map((one) => one.run), replay_id: uuidv7(), launch, ...seedOf(deps), check, ...extra },
    (was, items) => still(was) && replayingOf(items, workflow.name, digest).length === 0);
  if (reserved.won) for (const [i, one] of inputs.entries()) await startReplay(deps, workflow, digest, one.run, one.launch, ids[i]!, launch, deps.runId);
  return reserved;
}

/** The cap of each of `n` replay runs of a check on the claimed run's own key, at that run's end: what its learning bound
 *  leaves then (learning-end.ts roomAtEndOf: its cap and learning's runaway bound past it, less its turns, its compile
 *  turn, and the learning work it started already; a run that spent its whole cap still leaves that bound), shared among
 *  them to a millionth. A run with no cap that learns under its turn's guard shares what the guard leaves its turn
 *  instead (learning-end.ts learningRoomOf). Undefined for a run bound by neither (its replays have no cap either). Null where that share is under a
 *  run's smallest cap: the check drops (`learning_bound`). */
export async function keyedCapOf(deps: Pick<PromotionDeps, "store" | "runId" | "launch" | "roomReads">, n: number): Promise<number | undefined | null> {
  if (!deps.runId) return undefined;
  // On a run with rates, what its learning bound leaves, given in the replays' dollars (learning-end.ts auditRoomOf); with
  // no cap, under its turn's guard, what the guard leaves its turn (learning-end.ts guardRoomOf).
  const room = await learningRoomOf(deps.store, deps.runId, deps.launch, undefined, deps.roomReads);
  if (room === undefined) return undefined;
  const each = Math.floor((room / n) * 1e6 + 1e-6) / 1e6;
  return each < RUN_CAP_MIN_USD ? null : each;
}

/** An input a replay runs on: the agent run whose input it is, and that run's launch. */
type ReplayInput = { readonly run: string; readonly launch: RunLaunch };

/** How many of a connected agent's reserved native turns its check gives back in a row (failed, a learned workflow or
 *  nested call in it, redacted evidence, no shadow report, or a shadow that did not answer; never a cancel, and a turn
 *  that lands starts the count again) before it holds the draft, never promoted and never stopped for good, for the
 *  agent's next compile after compile_after more of its runs (runner/learning-end.ts compileAskOf) to revise and check
 *  afresh: five in a row say the integration cannot give a baseline now, not that it never will. The one list of the
 *  causes a give-back has: every other mention points here. */
export const SDK_CHECK_RELEASES = 5;
/** Whether a hold's check is a connected agent's held on SDK_CHECK_RELEASES give-backs in a row (releaseSdkCheck): only
 *  a connected agent's check counts give-backs. */
export const heldOnGiveBacks = (check: CheckRecord | undefined): boolean => (check?.released ?? 0) >= SDK_CHECK_RELEASES;

/** Which attempt a revision compile of `held` is when its draft fails its checks (runner/learning-end.ts
 *  recordDraftFailed): 2, the recompile, for any hold but a connected agent's on give-backs, which spends none: its
 *  check's own attempt, until a revise of it has failed once already (the workflow's newest record that failed draft).
 *  A stopped workflow is revised only on its restart (learning-end.ts compileAskOf), a first compile again: 1, until a
 *  revise of that restart has failed once already, then 2 (it stops again). Stopped by `held` itself (a recompile's
 *  check), or by the workflow's newest record (learn/compile.ts stopsOf): a recompile's failed draft stops it under that
 *  run's own digest, `held` still the attempt-1 hold it revised. */
export function reviseAttemptOf(records: readonly PromotionRecord[], held: { readonly workflow: string; readonly decided?: string; readonly check?: CheckRecord; readonly audit?: { readonly stopped?: true } }): 1 | 2 {
  if (stoppedRecord({ decided: "hold", ...held } as PromotionRecord) || stopsOf(records).has(held.workflow)) return newCompileAttempt(records.filter((one) => one.workflow === held.workflow)) === 2 ? 2 : 1;
  if (!held.check || !heldOnGiveBacks(held.check)) return 2;
  return newCompileAttempt(records.filter((one) => one.workflow === held.workflow)) === 2 ? 2 : held.check.attempt;
}

/** A connected agent's draft reserved on one native turn: what its start hands the caller (sdk/runs.ts receipt). */
export type SdkWorkflowCheck = { id: string; revision: string; digest: string; workflow: LearnedWorkflow };

/** A connected agent's check waiting for a native turn (`via` sdk, replaying, no turn reserved). */
const waitingSdk = (record: PromotionRecord | undefined): boolean => record?.decided === "replaying" && record.via === "sdk" && !record.runs?.length;
/** Whether a connected agent's check was overtaken: a record of another revision of its workflow came after its own
 *  newest (a newer revision reserved, held by its owner, or promoted). An overtaken check is given no record of its own
 *  on a release, a deadline or a set-aside, so it never hides that newer record from the compile (learn/compile.ts
 *  heldNamesOf reads the workflow's newest), and it blocks no newer revision's reservation. A report that reached it
 *  still decides it (decideCheck), as an older check's verdict stands. */
const overtaken = (records: readonly PromotionRecord[], record: PromotionRecord): boolean => {
  const own = promotionOf(records, record.workflow, record.digest);
  const at = own ? records.lastIndexOf(own) : -1;
  return at >= 0 && records.slice(at + 1).some((one) => one.workflow === record.workflow && one.digest !== record.digest);
};
/** Earlier definitions keep their check for this text. Only the current champion can serve. */
const forDefinition = (records: readonly PromotionRecord[], name: string, digest: string, definition: string) =>
  records.findLast(one => one.workflow === name && one.digest === digest && one.agent_digest === definition);

/** The checks of `name` other than at `digest` that block reserving it: every replaying one but an overtaken SDK one. */
const blocking = (records: readonly PromotionRecord[], name: string, digest: string) =>
  replayingOf(records, name, digest).filter((one) => one.via !== "sdk" || !overtaken(records, one));
/** What every record of a connected agent's check carries on from its reservation. */
const sdkExtra = (record: PromotionRecord): Partial<PromotionRecord> => ({ via: "sdk", ...(record.agent_digest ? { agent_digest: record.agent_digest } : {}), ...(record.runs ? { runs: record.runs } : {}), ...(record.replay_id ? { replay_id: record.replay_id } : {}), ...(record.commit ? { commit: record.commit } : {}) });
/** A connected agent's run input as a check row quotes it: the task text its start was given. */
export const sdkInputText = (launch: RunLaunch | undefined): string => {
  const input = launch?.input;
  return isObject(input as Json) && typeof (input as { content?: unknown }).content === "string" ? (input as { content: string }).content : inputText(input);
};

/** Reserves one of `flows` (a connected agent's start's candidates, each its folder's newest revision) for a shadow
 *  check on the native turn `runId`: the first the turn takes (`takes`) with no decision yet, or one waiting for a turn,
 *  while no other revision of its workflow is checked; the guarded write keeps one reservation per workflow across
 *  concurrent starts. First each SDK check of a candidate's workflow is moved on: one whose turn is past
 *  REPLAY_DEADLINE_MS is one failed row of its turns (sdkCheckDeadline), and one waiting at a revision the folder moved
 *  past is set aside. A managed replay's record (no `via`) is never touched here. */
export async function reserveSdkCheck(deps: DecideDeps, turn: { readonly runId: string; readonly agentDigest: string; readonly revision: string | null; readonly learning: unknown; readonly flows: readonly LearnedWorkflow[]; readonly writers: Readonly<Record<string, readonly string[]>>; readonly takes: (flow: LearnedWorkflow) => boolean }): Promise<SdkWorkflowCheck | undefined> {
  if (!turn.revision) return;
  const now = deps.now ?? Date.now;
  for (const flow of turn.flows) {
    const digest = workflowDigest(flow);
    const before = await promotionsOf(deps.store.learning, deps.agentId).catch(() => undefined);
    if (!before) return;
    for (const pending of replayingOf(before, flow.name, null)) {
      if (pending.via !== "sdk" || overtaken(before, pending)) continue;
      if (pending.runs?.length) {
        if (now() - Date.parse(pending.at) > REPLAY_DEADLINE_MS) await sdkCheckDeadline(deps, pending);
      } else if (pending.digest !== digest) await setAside(deps, pending);
    }
    if (!turn.takes(flow)) continue;
    const records = await promotionsOf(deps.store.learning, deps.agentId).catch(() => undefined);
    if (!records) return;
    const own = promotionOf(records, flow.name, digest);
    const same = forDefinition(records, flow.name, digest, turn.agentDigest);
    if (same?.decided === "promote") continue;
    const recheck = own?.decided === "promote" && own.agent_digest !== turn.agentDigest && championOf(records, flow.name)?.digest === digest;
    if ((own && !recheck && !waitingSdk(own)) || blocking(records, flow.name, digest).length) continue;
    const id = uuidv7();
    const revision = own?.commit ?? turn.revision;
    // Turns are independent only within the same start definition.
    const previous = waitingSdk(same) ? same?.check : undefined;
    const check = previous ?? { ...loopOf(turn.learning), attempt: attemptOf(records, flow.name, digest) };
    const still = (was: PromotionRecord | undefined, current: readonly PromotionRecord[]) =>
      (recheck ? was?.decided === "promote" && was.at === own.at && was.agent_digest === own.agent_digest : own ? waitingSdk(was) && was!.replay_id === own.replay_id : was === undefined) && blocking(current, flow.name, digest).length === 0;
    const problem = await sdkSourceProblem(deps.store, Object.hasOwn(turn.writers, flow.name) ? turn.writers[flow.name]! : []);
    if (problem) {
      await holdUnchecked(deps, flow.name, digest, check, `Held because ${excerptShown(problem, await deps.shown(), CHECK_TEXT_MAX)}. The agent answers the run.`, still,
        { extra: { via: "sdk", agent_digest: turn.agentDigest, commit: revision } });
      continue;
    }
    const reserved = await recordPromotion(deps.store.learning, deps.agentId, {
      workflow: flow.name, digest, at: iso(now()), decided: "replaying", via: "sdk", agent_digest: turn.agentDigest,
      reason: `Checking it in the connected agent against an independent native turn before it can be reused: ${sdkTurnsWords(check)}.`,
      replay_id: id, runs: [turn.runId], inputs: [turn.runId], commit: revision, check,
    }, still);
    if (reserved.won) return { id, revision, digest, workflow: flow };
  }
}

/** How far a connected agent's check is: its turns checked of the compile_after it decides on. */
const sdkTurnsWords = (check: CheckRecord): string =>
  `${check.turns?.n ?? 0} of ${plural(check.compile_after, "native turn")} checked so far; it decides once on all of them, as a managed check does on the agent's inputs`;

/** One native turn's row of a connected agent's check: its shadow answered or handed back (sdk/check.ts settleSdkCheck),
 *  or the turn did not settle by REPLAY_DEADLINE_MS, a failed row (sdkCheckDeadline). A managed check decides once, on
 *  its compile_after inputs, and so does this one: the turn that makes compile_after decides on every turn collected
 *  (decideCheck, the same bar); a turn before it is scored and kept (check.turns), the record gives back its reserved
 *  turn, and the check waits for the next turn the draft takes, nothing decided or promoted, the agent answering
 *  meanwhile. A native action holds it immediately because the shadow report cannot verify the call. Its rows are never skipped (a shadow stopped
 *  at a write gives its turn back), so each is one of the n. Kept only while `still` holds of the digest's record; a
 *  check a newer revision overtook keeps no turn (it would hide the newer record), as a release does. */
export async function sdkCheckTurn(deps: DecideDeps, record: PromotionRecord & { readonly check: CheckRecord }, row: CheckRow, still: Parameters<typeof recordPromotion>[3], read: { exactMismatchReason?: string; fresh_reads?: number } = {}) {
  // A turn that lands starts the give-back count again (SDK_CHECK_RELEASES counts them in a row).
  const { turns: before, released: _released, ...bar } = record.check;
  const outcomes = { ...NO_OUTCOMES, [row.outcome]: 1 };
  // The turn lands once: its completion and its deadline can both read the reservation, and the first to write takes
  // the turn off it, so the second finds it gone (heldTurn) and never adds the turn twice or replaces the first's row.
  const turnStill: typeof still = (was, current) => still(was, current) && heldTurn(was, record);
  if (row.actions?.missing.length || (before?.n ?? 0) + 1 >= bar.compile_after)
    return decideCheck(deps, record.workflow, record.digest, bar, { rows: [row], cost: null, outcomes, unstarted: 0, newest: await newestSaveOf(deps), ...read, ...(before ? { before } : {}) }, turnStill, sdkExtra(record));
  if (overtaken(await promotionsOf(deps.store.learning, deps.agentId), record)) {
    deps.log(`workflow-first: ${record.workflow} at ${record.digest} checked a native turn; a newer revision has a record since, so it is left as it is`);
    return;
  }
  const { verdict: { tally }, disagreements } = await judgeRows(deps, bar, [row], before);
  const fresh = (before?.fresh_reads ?? 0) + (read.fresh_reads ?? 0);
  const turns: CheckTurns = { n: tally.n, agreed: tally.agreed, alone: tally.alone, agent_agreed: tally.agent_agreed, fields: tally.fields, of: [row.of, ...(before?.of ?? [])], outcomes: outcomesAdded(outcomes, before?.outcomes), ...(disagreements.length ? { disagreements } : {}), ...(fresh ? { fresh_reads: fresh } : {}), ...(tally.unread ? { unread: tally.unread } : {}) };
  const check = { ...bar, turns };
  const kept = await waitAgain(deps, record, check, `Waiting for the next native turn of the connected agent that it takes: ${sdkTurnsWords(check)}. Nothing was promoted.`, still);
  if (kept.won) deps.log(`workflow-first: ${record.workflow} at ${record.digest}: ${sdkTurnsWords(check)}`);
  return kept;
}

/** Puts a connected agent's check back as waiting for the next native turn it takes, nothing decided or promoted: its
 *  reserved turn taken off (runs, inputs), its `check` and `reason` kept. The turn lands once: kept only while `still`
 *  holds and the record still reserves that turn (sameReplay, heldTurn), so a second writer that read the same
 *  reservation finds it gone, and never over a newer revision's record (overtaken). The one writer of a check put back
 *  as waiting: a turn's row (sdkCheckTurn) and a give-back (releaseSdkCheck). */
function waitAgain(deps: DecideDeps, record: PromotionRecord, check: CheckRecord, reason: string, still: Parameters<typeof recordPromotion>[3] = () => true) {
  const { runs: _runs, inputs: _inputs, ...rest } = record;
  return recordPromotion(deps.store.learning, deps.agentId, { ...rest, at: iso((deps.now ?? Date.now)()), check, reason },
    (was, current) => still(was, current) && sameReplay(was, record) && heldTurn(was, record) && !overtaken(current, was!));
}

/** A connected agent's check whose native turn did not settle it by REPLAY_DEADLINE_MS (the backend never completed the
 *  turn, or the server stopped before the run's end): one failed row of its turns (sdkCheckTurn), as a managed check's
 *  replay run not ended by its deadline is a failed input. The hold the turns end in asks the one recompile, and a
 *  recompile's check held so stops (`stopped`): an abandoned check never restarts its budget. */
export async function sdkCheckDeadline(deps: DecideDeps, pending: PromotionRecord) {
  const runId = pending.runs?.[0];
  const { check } = pending;
  if (!runId || !check || overtaken(await promotionsOf(deps.store.learning, deps.agentId), pending)) return;
  const launch = await deps.store.runs.launch(runId).then((one) => readLaunchBody(one.body), () => undefined);
  return sdkCheckTurn(deps, { ...pending, check }, { of: runId, input: sdkInputText(launch), agent: null, outcome: "failed", answer: null },
    (was, current) => sameReplay(was, pending) && !overtaken(current, was!));
}

/** Gives back a connected agent's reserved native turn that cannot be its check's baseline (`cause`): the check waits for
 *  the next turn the draft takes, nothing decided or promoted, the turns it checked kept on the record. A `counted` turn
 *  (not a cancel, not a start that was never admitted) counts toward SDK_CHECK_RELEASES in a row, whose last holds the
 *  draft for a compile after compile_after more runs, whose revision is checked afresh. Kept only while the record is
 *  still this reservation. */
export async function releaseSdkCheck(deps: DecideDeps, record: PromotionRecord, cause: string, counted = true) {
  if (!record.check) return;
  if (overtaken(await promotionsOf(deps.store.learning, deps.agentId), record)) {
    deps.log(`workflow-first: ${record.workflow} at ${record.digest} gave back its native turn (${cause}); a newer revision has a record since, so it is left as it is`);
    return;
  }
  const released = (record.check.released ?? 0) + (counted ? 1 : 0);
  const why = excerptShown(cause, await deps.shown(), CHECK_TEXT_MAX);
  // Overtaken is read again inside the write: a newer revision's record can land while the cause is being cut.
  const still = (was: PromotionRecord | undefined, current: readonly PromotionRecord[]) => sameReplay(was, record) && heldTurn(was, record) && !overtaken(current, was!);
  const bar = { ...record.check, ...(released ? { released } : {}) };
  // A hold, never `stopped`: it asks a compile for a revision (learn/compile.ts heldNamesOf) after compile_after more runs
  // (runner/learning-end.ts compileAskOf), checked afresh.
  if (released >= SDK_CHECK_RELEASES)
    return holdUnchecked(deps, record.workflow, record.digest, bar, `the connected agent gave back ${plural(released, "reserved native turn")} in a row with no answer to check it against (the last: ${why}). It is not promoted; the agent's next compile after ${plural(bar.compile_after, "more run")} revises it, and the revision is checked afresh`, still, { check: bar.turns?.disagreements?.length ? { disagreements: bar.turns.disagreements } : {}, extra: sdkExtra(record) });
  const kept = await waitAgain(deps, record, bar, `Waiting for a native turn of the connected agent that it takes: ${why}, so that turn was given back${counted ? ` (${released} of ${SDK_CHECK_RELEASES} in a row before it is held for a recompile)` : ""}. Nothing was promoted.`);
  if (kept.won) deps.log(`workflow-first: ${record.workflow} at ${record.digest} waits for another native turn: ${why}`);
  return kept;
}

/** A connected agent's check waiting at a revision the folder moved past (an owner's edit landed a newer one): set aside
 *  with nothing decided, never promoted (the turns it checked kept on the record), and `stopped` as any stop with
 *  nothing checked, so it spends no recompile (attemptOf): the newer revision is the one checked next. */
async function setAside(deps: DecideDeps, pending: PromotionRecord) {
  const { workflow, digest, at: _at, decided: _decided, reason: _reason, check, ...extra } = pending;
  if (!check) return;
  await holdUnchecked(deps, workflow, digest, check, `${NOTHING_TO_CHECK}: a newer revision of it landed before the connected agent's native turns finished checking it. It is not promoted; the newer revision is checked instead`,
    (was, current) => waitingSdk(was) && was!.replay_id === pending.replay_id && !overtaken(current, was!), { stopped: true, extra });
}

/** The launch a replay's runs all run with (PromotionRecord.launch), chosen once by the claim or person reserving it:
 *  `deps.launch` as a replay run takes it (a claim's claimed run's; a person's ask makes one now), the revision it runs,
 *  and the claimed run as the one whose per_run MCP credentials its runs are handed, when the server can seal them. A
 *  person's ask claims no run, so an owner's replay runs are handed none. `keyed`: its runs spend on the claimed run's own
 *  model key, each capped at `capUsd` (keyedCapOf; none for a run with no cap), never at the claimed run's whole cap. */
function replayLaunchOf(deps: PromotionDeps, keyed?: { readonly capUsd: number | undefined }): ReplayLaunch {
  const launch: RunLaunch = keyed ? { ...deps.launch, maxCostUsd: keyed.capUsd } : deps.launch;
  const base: RunLaunch = {
    input: null,
    title: "",
    place: launch.place,
    operatorSystem: launch.operatorSystem, toolQuotas: launch.toolQuotas, subagents: launch.subagents,
    ...(launch.harness !== undefined ? { harness: launch.harness } : {}),
    ...(launch.model ? { model: launch.model } : {}),
    ...(launch.effort !== undefined ? { effort: launch.effort } : {}),
    ...(launch.maxCostUsd !== undefined ? { maxCostUsd: launch.maxCostUsd } : {}),
    // The budgets that cap adds up to, with it: a keyed replay's own cap is no split of them.
    ...(launch.limits && !keyed ? { limits: launch.limits } : {}),
    ...(launch.plane ? { plane: launch.plane } : {}),
    ...(launch.approvers !== undefined ? { approvers: launch.approvers } : {}),
    ...(launch.documents !== undefined ? { documents: launch.documents } : {}),
    ...(launch.boxAllow !== undefined ? { boxAllow: launch.boxAllow } : {}),
    ...(launch.boxAllowSet ? { boxAllowSet: true as const } : {}),
    // The claimed run's egress, which only a server token's start set (run-egress.ts); a person's ask makes a launch with none.
    ...(launch.egress ? { egress: launch.egress } : {}),
    ...(launch.unreadEgress !== undefined ? { unreadEgress: launch.unreadEgress } : {}),
    ...(launch.learning ? { learning: launch.learning } : {}),
    ...(launch.archilDisk ? { archilDisk: launch.archilDisk } : {}),
  };
  // Who started it, so a relaunch knows (startReplay): a claim's check the server's, a person's ask (askReplay, which
  // claims no run) the owner's, whose replays take no open egress.
  return { revision: deps.revisionId, body: launchBody(base), ...((deps.sealKey || held()) && deps.runId ? { handed_from: deps.runId } : {}), ...(keyed ? { keyed: true as const } : {}), initiator: deps.runId === undefined ? "owner" : "server" };
}

/** Whether `was`, a digest's newest record now, is still the replay `record` reserved: replaying, under the same replay
 *  id. A replay settled meanwhile, and a newer replay of the same revision its owner started since (a held revision may
 *  be replayed again), are not: an older replay's late decision never lands over a newer one. */
const sameReplay = (was: PromotionRecord | undefined, record: PromotionRecord): boolean => was?.decided === "replaying" && was.replay_id === record.replay_id;
/** Whether `was` still reserves `record`'s native turn (a connected agent's check: one turn reserved at a time, its run
 *  first in `runs`). A turn's row (sdkCheckTurn) and its give-back (releaseSdkCheck) each take the turn off the record, so
 *  a second writer that read the same reservation finds it gone. */
const heldTurn = (was: PromotionRecord | undefined, record: PromotionRecord): boolean => record.runs?.[0] !== undefined && was?.runs?.[0] === record.runs[0];

/** Cancels each of `record`'s replay runs not ended, as a person's cancel is (an in-flight one stops, what it spent booked
 *  on its row): once its check is decided with runs still at work (past its deadline). How many were sent their cancel. The
 *  record is the durable half: a cancel that is lost (a crash after the record, a write that fails) leaves a run whose
 *  claim refuses it (replayClaimed: its revision no longer replays), so each cancel is tried and a failed one only logged. */
async function cancelUnended(deps: PromotionDeps, record: PromotionRecord): Promise<number> {
  const { store, log } = deps;
  let cancelled = 0;
  for (const id of record.runs ?? []) {
    const row = await store.runs.get(id);
    if (!row || FINAL_STATES.includes(row.state)) continue;
    try {
      await sendCommand(store, id, { kind: "cancel", body: {} });
      cancelled += 1;
    } catch (error) {
      if (!(error instanceof RunFinal)) log(`workflow-first: replay run ${id} of ${record.workflow} at ${record.digest} was not sent its cancel (${(error as Error)?.message ?? error}); its claim refuses it`);
    }
  }
  return cancelled;
}

/** The per_run MCP credentials run `launch.handed_from` was handed (its launch's sealed column, opened under the seal
 *  key), and its own model key for a `keyed` replay, sealed for the replay run `id` alone (store/seal.ts
 *  sealHandedLaunch): the replay's claim reads them where any run's claim does (runner/mcp-claim.ts, claim-secrets.ts
 *  claimModelKey), and its end erases them as any run's. None when the replay names no such run (an owner's), that run
 *  was handed none, or they do not open. A keyed replay whose run holds no key now is never started (throws): it would
 *  spend on the server's key. Never written anywhere else, never logged. */
async function handedTo(deps: PromotionDeps, launch: ReplayLaunch, id: string): Promise<Uint8Array | undefined> {
  const from = launch.handed_from;
  if (!from) return undefined;
  const keyed = launch.keyed === true;
  // A run's own process holds no seal key: its runner seals them again, from its own run alone (held.ts handOn).
  const sealed = deps.sealKey
    ? await deps.store.runs.launch(from).then((one) => (one.sealed === null ? undefined : sealHandedLaunch(deps.sealKey!, from, one.sealed, id, keyed)), () => undefined)
    : await held()?.handOn(from, id, keyed);
  if (keyed && (!deps.sealKey || !sealed || !openRunLaunch(deps.sealKey, id, sealed)?.model)) throw new Error(`the replay ${id} is not started: the run whose own model key it would spend on holds none now`);
  return sealed;
}

/** Starts the replay of `workflow` at `digest` on agent run `of` (its launch `from`) as run `id` (the id its reserved
 *  record names), with the replay's chosen `launch` (replayLaunchOf: its run launch, revision and handed credentials,
 *  handedTo), whichever claim creates it. False when a run by that id exists already: another claim created it (a
 *  relaunch and the reserving claim at once), and it is left to that one; false too when run `of` was purged since its
 *  launch was read (the store refuses it, RunPurged, nothing written): the replay never starts, counted so past its
 *  deadline. */
async function startReplay(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, of: string, from: RunLaunch, id: string, launch: ReplayLaunch, parent?: string): Promise<boolean> {
  const { store, agentId } = deps;
  const base = readLaunchBody(launch.body);
  if (!base) throw new Error(`the launch of ${workflow.name} at ${digest}'s replay could not be read`);
  const source = sourceSyncOf((await store.agents.revision(launch.revision))?.body);
  if (base.sourceProject || source && !deps.admitAuxiliary) throw new ReplayRefused("conflict", PROJECT_REPLAY_REFUSED);
  // A keyed replay names the run whose own key it spends on: its cost is that run's learning, never its revision's
  // (learn/ledger.ts record).
  const paidBy = launch.keyed && launch.handed_from ? { paidBy: launch.handed_from } : {};
  // Its start, and its deadline from it (learning-work.ts LEARNING_CHILD_MS): its runner cancels it there.
  const at = (deps.now ?? Date.now)();
  // Its network is the replayed run's own, never the shared launch's (the claimed run's, read later): its list as its start
  // stamped it (box_allow, with whether the operator set it) and its egress, so a run that was open under none replays open
  // under none, and a listed run's input on its list. A launch from before box_allow was stamped keeps the shared list.
  // Open egress is a server token's grant alone (run-egress.ts), so only a replay the server started (`launch.initiator`
  // "server", a claim's check) carries it. One its owner asked for (askReplay) runs without it, on the run's list: the
  // owner's session could not have asked for it. So does one reserved before replays named who started them (no
  // `initiator`): whose it was is unknown, and it fails closed. One this server does not read is
  // carried as it was kept (run-launch.ts unreadEgress), whoever asked, so the replay's claim refuses it.
  const { egress: _claimed, unreadEgress: _claimedUnread, boxAllow: claimedList, boxAllowSet: claimedSet, existingComputer: _theirs, filesFromRun: _files, ...shared } = base;
  const list = from.boxAllow !== undefined ? { boxAllow: from.boxAllow, ...(from.boxAllowSet ? { boxAllowSet: true as const } : {}) } : { ...(claimedList !== undefined ? { boxAllow: claimedList } : {}), ...(claimedSet ? { boxAllowSet: true as const } : {}) };
  const network = { ...list, ...(from.egress && launch.initiator === "server" ? { egress: from.egress } : {}), ...(from.unreadEgress !== undefined ? { unreadEgress: from.unreadEgress } : {}) };
  const replay: RunLaunch = { ...shared, ...network, input: from.input, title: `Replay of ${workflow.name}: ${from.title}`.slice(0, 200), replay: { of, workflow: workflow.name, digest, ...paidBy, deadlineAt: at + LEARNING_CHILD_MS } };
  const sealed = await handedTo(deps, launch, id);
  // The reserving claim's run names it as its learning work before it exists (learning-work.ts), so no replay runs that
  // its run's learning_work does not list; the same write moves that run's learning deadline to this one's.
  if (parent) await noteLearningChild(store.settings, parent, { run: id, kind: "replay", at, ...(launch.keyed ? { keyed: true as const } : {}) });
  try {
    if (source) return (await deps.admitAuxiliary!({ runId: id, agentId, revisionId: launch.revision, launch: replay, ...(sealed ? { sealed } : {}) })).created;
    await store.runs.create({ id, agentId, revisionId: launch.revision }, { body: launchBody(replay) as Json, ...(sealed ? { sealed } : {}) });
    return true;
  } catch (error) {
    if (error instanceof StoreConstraint && (await store.runs.get(id))) return false;
    if (error instanceof RunPurged) {
      deps.log(`workflow-first: ${workflow.name} at ${digest}: the replay ${id} is not started: the run it replays was purged`);
      return false;
    }
    throw error;
  }
}

/** Finishes a launch that was interrupted: `record`'s reserved replay runs still not created REPLAY_LAUNCH_GRACE_MS after
 *  its reservation (and before its deadline) are created now, each under its reserved id on the agent run its record
 *  names for it (`inputs`), with the launch the record chose when it was reserved (`launch`: its model, revision and
 *  handed credentials, an owner's replay none), never this claim's: one check runs on one set of settings. One whose
 *  agent run's launch can no longer be read stays missing: past the deadline it is counted as never started. How many
 *  this claim created. */
async function relaunch(deps: PromotionDeps, workflow: LearnedWorkflow, digest: string, record: PromotionRecord): Promise<number> {
  const { store } = deps;
  // Its runs spend on the server's key: a claim on its run's own key starts none of them, and a check on another run's
  // key (`keyed`) is never created again, that key being erased with its run's claim.
  if (deps.spendOff?.("A replay") || deps.keyed?.()) return 0;
  const since = (deps.now ?? Date.now)() - Date.parse(record.at);
  const launch = record.launch;
  if (!launch || launch.keyed || since <= REPLAY_LAUNCH_GRACE_MS || since > REPLAY_DEADLINE_MS) return 0;
  // A run the reserving claim named as its learning work and did not create (it crashed between the two) stays missing,
  // counted as never started: that run's learning_work read it ended, and never reads it running again.
  const named = launch.handed_from ? new Set((await learningChildrenOf(store.settings, launch.handed_from)).map((one) => one.run)) : new Set<string | null>();
  let made = 0;
  for (const [i, id] of (record.runs ?? []).entries()) {
    const of = record.inputs?.[i];
    if (!of || named.has(id) || (await store.runs.get(id))) continue;
    const from = await store.runs.launch(of).then((one) => readLaunchBody(one.body), () => undefined);
    if (from && (await startReplay(deps, workflow, digest, of, from, id, launch))) made += 1;
  }
  if (made) deps.log(`workflow-first: ${workflow.name} at ${digest}: its check's launch was interrupted; ${plural(made, "replay run")} it reserved started now`);
  return made;
}

/** A run's final answer row, its text whole (its root's last final answer row, rootAnswerRow, that is not its end-of-run
 *  turn's), or null: none,
 *  or its record could not be read. `turn`: the row of that id instead (the answer an audit is of, runner/audit.ts), so an
 *  answer a follow-up gave since is never read for it. */
export async function answerRowOf(store: PromotionDeps["store"], runId: string, context: Context, turn?: string): Promise<{ id: string; text: string } | null> {
  try {
    const rows = await runTimeline(store, runId, context, { settled: true, caps: { text: Number.POSITIVE_INFINITY } });
    const row = rootAnswerRow(rows, (one) => one.agent_label !== LEARNING_LABEL && (turn === undefined || one.id === turn));
    return typeof row?.text === "string" ? { id: row.id, text: row.text } : null;
  } catch {
    return null;
  }
}

/** A run's final answer, whole (answerRowOf's text; `turn`: that row's), or null. */
export const answerOf = async (store: PromotionDeps["store"], runId: string, context: Context, turn?: string): Promise<string | null> => (await answerRowOf(store, runId, context, turn))?.text ?? null;

/** The owner's correction run `runId` took by message: what each round's end-of-run step took (runner/reflect-hook.ts
 *  `taken`: past the refuse list and the checks, merged into corrections.md, cut of what the run must never learn), as
 *  its kept row holds it (merged, with `corrections` and the words in `correction`), oldest round first, one line each,
 *  its whitespace folded as corrections.md's line holds it (correctionWords),
 *  the oldest dropped past CORRECTIONS_CAP bytes all told (corrections.md's own cap). Undefined when it took none: a correction refused or dropped is none, and a purged run's rows keep no words. */
export async function correctionOf(store: Pick<Store, "learning">, runId: string): Promise<string | undefined> {
  const newest = await store.learning.proposal(runId);
  if (!newest) return undefined;
  const rounds = [];
  for (let round = 1; round < newest.round; round++) rounds.push(await store.learning.proposal(runId, round));
  rounds.push(newest);
  const words = rounds.flatMap((kept) => {
    const row = (kept?.proposal ?? null) as { state?: unknown; corrections?: unknown; correction?: unknown } | null;
    return row?.state === "merged" && typeof row.corrections === "number" && row.corrections >= 1 && typeof row.correction === "string" && correctionWords(row.correction) ? [correctionWords(row.correction)] : [];
  });
  // Within corrections.md's own cap all told, the newest kept first: one round's alone always fits, folded as its merge
  // measured it (correctionLine).
  const kept: string[] = [];
  let bytes = 0;
  for (const line of words.reverse()) {
    bytes += Buffer.byteLength(line, "utf8") + (kept.length ? 1 : 0);
    if (bytes > CORRECTIONS_CAP) break;
    kept.unshift(line);
  }
  return kept.length ? kept.join("\n") : undefined;
}

const metricsOf = (row: RunRow | undefined) => (isObject(row?.metrics as Json) ? (row!.metrics as { replay?: { outcome?: unknown; skipped?: Skipped; actions?: ReplayActions; compared?: unknown }; path?: unknown; workflow?: unknown; workflow_digest?: unknown }) : {});

/** What a replay run did, read from its row alone: answered, handed back or skipped at a write once it ended as such; any
 *  other end, or one not ended (past the check's deadline), failed: no evidence either way. */
const outcomeOf = (run: RunRow): ReplayOutcome => {
  const m = metricsOf(run);
  return run.state === "ended" && (m.replay?.outcome === "answered" || m.replay?.outcome === "handed_back" || m.replay?.outcome === "skipped_write") ? m.replay.outcome : "failed";
};

const NO_OUTCOMES: ReplayOutcomes = { answered: 0, handed_back: 0, failed: 0, skipped_write: 0 };

/** How many of a check's runs ended each way so far (ReplayOutcomes): one not ended counts only past the deadline
 *  (`late`), as failed; one never created, nothing. */
function outcomesOf(runs: readonly (RunRow | undefined)[], late: boolean): ReplayOutcomes {
  const counts = { ...NO_OUTCOMES };
  for (const run of runs) if (run && (late || FINAL_STATES.includes(run.state))) counts[outcomeOf(run)] += 1;
  return counts;
}

/** What `record`'s replay runs cost together, at `now`: null while one's is unknown (one not created yet before the
 *  deadline, one not ended, one ended with no cost); a run never created by the deadline spent nothing. */
function replayCost(runs: readonly (RunRow | undefined)[], late: boolean): number | null {
  let cost = 0;
  for (const run of runs) {
    if (!run) {
      if (!late) return null;
      continue;
    }
    if (!FINAL_STATES.includes(run.state) || run.costUsd === null) return null;
    cost += run.costUsd;
  }
  return Math.round(cost * 1e6) / 1e6;
}

/** Why `skipped` inputs of a replay were skipped, in one phrase (`why`): the MCP tools among `tools` its server listed
 *  with no readOnlyHint, named (`hint`: the server may only lack the hint), with the rest in the recording's words;
 *  with none of those, the recording's words alone (SKIPPED_WRITE). */
function skipWordsOf(tools: readonly SkippedTool[], skipped: number): { hint: string | undefined; why: string } {
  const unmarked = tools.filter((one) => one.no_read_only_hint);
  const writes = skipped - unmarked.reduce((sum, one) => sum + one.inputs, 0);
  const hint = unmarked.length ? unmarkedWords(unmarked.map((one) => toolWord(one.tool))) : undefined;
  return { hint, why: !hint ? SKIPPED_WRITE : writes ? `${hint} (${writes} more ${writes === 1 ? "needs" : "need"} a write the recording doesn't have)` : hint };
}

/** Why a replay a person asked for (askReplay) or read (replayView) was refused: `missing`, no such workflow, revision or
 *  replay of the agent (404); `conflict`, the revision cannot replay now (409), in words that say why. */
const PROJECT_REPLAY_REFUSED = "An auxiliary replay requires its own project placement for this moved agent; nothing was started. Start a normal run to use the saved project.";
export class ReplayRefused extends Error {
  constructor(readonly kind: "missing" | "conflict", message: string) {
    super(message);
  }
}

/** What a person's replay reads and writes through (POST and GET .../revisions/{digest}/replays): the claim's ports, with
 *  no claimed run. `launchOf`: a run's launch of the agent on `input` as its start makes one now, and the revision it runs
 *  on: a replay run's is this one with its agent run's input (startReplay), at the revision's learning commit. */
export interface ReplayAsk {
  readonly store: Store;
  readonly admitAuxiliary?: AuxiliaryAdmitter;
  readonly agentId: string;
  readonly context: Context;
  readonly log: (line: string) => void;
  readonly shown: () => Promise<Shown>;
  readonly launchOf: (input: Json) => Promise<{ readonly launch: RunLaunch; readonly revisionId: string }>;
  readonly now?: () => number;
}

/** The text of `name` at `digest` and the learning commit it is read from: a commit a record of that digest names (newest
 *  first), else the folder's main. When neither holds it, whether the agent has a workflow by that name at all (`named`:
 *  a record names it, or main holds it). */
async function revisionOf(ask: Pick<ReplayAsk, "store" | "agentId" | "shown">, records: readonly PromotionRecord[], name: string, digest: string): Promise<{ workflow: LearnedWorkflow; commit: string } | { named: boolean }> {
  const main = (await readView(learningOf(ask.store, ask.agentId)))?.main;
  const named = records.filter((one) => one.workflow === name && one.digest === digest && one.commit).map((one) => one.commit!).reverse();
  let onMain = false;
  for (const commit of new Set([...named, ...(main ? [main] : [])])) {
    const workflow = (await workflowsAt(ask, commit).catch(() => [])).find((one) => one.name === name);
    if (workflow && workflowDigest(workflow) === digest) return { workflow, commit };
    if (commit === main) onMain = workflow !== undefined;
  }
  return { named: onMain || records.some((one) => one.workflow === name) };
}

/** The agent runs `name` at `digest` was last checked on: its newest record that names them, a decided
 *  check's `check.of` or a reservation's `inputs`, the decision's own list read first. Undefined when no record names any. */
function heldInputsOf(records: readonly PromotionRecord[], name: string, digest: string): readonly string[] | undefined {
  const checked = (one: PromotionRecord) => (one.decided !== "replaying" && one.check?.of?.length ? one.check.of : undefined);
  const last = records.findLast((one) => one.workflow === name && one.digest === digest && (checked(one) ?? one.inputs)?.length);
  return last && (checked(last) ?? last.inputs);
}

/** A check of `name` at `digest` a person asked for: the claim path's check (reserve, startReplay), on `inputs`: `held`,
 *  the agent runs its last check ran on (else, with none, the agent's last compile_after completed runs), or a number,
 *  the agent's newest that many (each a completed run of its own the workflow fits). Its runs end as a claim's do, and it
 *  is decided by settleCheck: at a claim that lays the revision, or at its read (replayView). Refused (ReplayRefused): no
 *  such workflow or revision; one replaying already, or another revision of it replaying (one at a time); a promoted one
 *  (it serves already); a fast-answer revision (learn/step-down.ts: checked only at a claim, whose run says whether it
 *  may be, never retried once held); no input it fits (nothing is reserved); an agent that does not learn here. The
 *  replay's id and its inputs. */
export async function askReplay(ask: ReplayAsk, name: string, digest: string, inputs: "held" | number): Promise<{ replay: string; inputs: number }> {
  const records = await promotionsOf(ask.store.learning, ask.agentId);
  const found = await revisionOf(ask, records, name, digest);
  if ("named" in found) throw new ReplayRefused("missing", found.named ? `The learned workflow ${name} has no revision ${digest}: no promotion record names it, and the newest learning save holds another.` : `The agent has no learned workflow ${name}.`);
  const own = promotionOf(records, name, digest);
  if (own?.decided === "replaying") throw new ReplayRefused("conflict", `${name} at ${digest} is replaying already: read that replay, or wait for it to end.`);
  if (own?.decided === "promote") throw new ReplayRefused("conflict", `${name} at ${digest} is promoted: it serves already. A replay checks a revision that does not serve yet, or was held.`);
  const from = own ? own.step_down?.from : await stepDownFrom(ask, name, digest);
  if (from !== undefined) throw new ReplayRefused("conflict", `${name} at ${digest} is the fast-answer revision of ${from} (learning.answer_step_down): it is checked only at a claim of the agent, and once held it is not checked again. A new revision of the workflow, once promoted, steps down in turn.`);
  const rival = replayingOf(records, name, digest)[0];
  if (rival) throw new ReplayRefused("conflict", `${name} at ${rival.digest} is replaying: one revision of a workflow is checked at a time, and a running check finishes. Ask again once it ends.`);
  const last = inputs === "held" ? heldInputsOf(records, name, digest) : undefined;
  // The agent's own numbers as its agent-level readers take them (agent-run-learning.ts: the newer of its newest run that
  // asked to learn's settings, the ones its replay runs launch with, and its current revision's definition's): with no
  // earlier check, its last compile_after completed runs, as the claim's check picks them (startCheck), never the default's.
  const current = (await ask.store.agents.get(ask.agentId).catch(() => undefined))?.currentRevision;
  const revision = current && await ask.store.agents.revision(current);
  if (!revision) throw new ReplayRefused("conflict", "The current agent definition is unavailable.");
  const { saved, matching, launch: recent } = await checkDefinition(ask.store, ask.agentId, revision);
  const loop = loopOf(await learningOfAgentNow(ask.store, ask.agentId, revision));
  const { inputs: picked } = await checkInputs({ store: ask.store, agentId: ask.agentId }, found.workflow, { saved, matching, owner: true, of: last ?? [], n: typeof inputs === "number" ? inputs : last ? 0 : loop.compile_after }, [], { everyCaller: true }, loop.agree_on);
  if (!picked.length) throw new ReplayRefused("conflict", `${name} at ${digest} has no input to replay on under the current definition: none of ${typeof inputs === "number" ? `the agent's newest ${plural(inputs, "completed run")}` : last ? "the runs it was last checked on" : "the agent's last completed runs"} has an input it fits. Nothing was started.`);
  const { launch: prepared, revisionId } = await ask.launchOf(picked[0]!.launch.input as Json);
  const launch = { ...prepared, operatorSystem: prepared.operatorSystem ?? recent?.operatorSystem,
    toolQuotas: prepared.toolQuotas ?? recent?.toolQuotas, subagents: prepared.subagents ?? recent?.subagents };
  if (revisionId !== current || launch.existingComputer || launch.revisionMoves?.length || agentDigest(revision, launch) !== matching)
    throw new ReplayRefused("conflict", "This replay cannot start with the same settings as the agent's latest run.");
  if (launch.sourceProject || sourceSyncOf((await ask.store.agents.revision(revisionId))?.body) && !ask.admitAuxiliary) throw new ReplayRefused("conflict", PROJECT_REPLAY_REFUSED);
  if (!launch.learning || launch.learning.noWorkflows) throw new ReplayRefused("conflict", `A replay runs ${name} as a run of the agent that learns does, and the agent's runs do not take learned workflows here (its learning is off, it takes no workflows, or this server's is off).`);
  const deps: PromotionDeps = { store: ask.store, agentId: ask.agentId, revisionId, launch: { ...launch, learning: { ...launch.learning, seed: found.commit } }, context: ask.context, log: ask.log, shown: ask.shown, ...(ask.admitAuxiliary ? { admitAuxiliary: ask.admitAuxiliary } : {}), ...(ask.now ? { now: ask.now } : {}) };
  const bar: CheckBar = { ...loop, attempt: attemptOf(records, name, digest) };
  const said = `checking it on ${plural(picked.length, "input")} of the agent's own runs, as its owner asked`;
  // Kept only while the revision's newest record is still the one read here: each record write stamps a new `at`.
  const reserved = await reserve(deps, found.workflow, digest, picked, said, (was) => was?.at === own?.at && was?.decided === own?.decided, bar);
  if (!reserved.won || !reserved.record?.replay_id) throw new ReplayRefused("conflict", `${name} at ${digest} changed while this replay was asked for (another replay or decision came first): read its promotions and ask again.`);
  ask.log(`workflow-first: ${name} at ${digest}: ${said}`);
  return { replay: reserved.record.replay_id, inputs: picked.length };
}

/** A replay as its read answers it (GET .../replays/{replay_id}). `status`: `running` while its record says replaying,
 *  `done` once promoted or held, `failed` when none of its runs started by its deadline (nothing was replayed; held, its
 *  `reason` says so). `outcomes`: what its own runs did (outcomesOf), so far while it runs, and once decided as its
 *  record kept them. `score`: the decided check's numbers in the replay's shape with the agent's own answers as the label
 *  (`agree` the inputs the draft answered alone as the agent did, `agent_acc` 1, `wf_acc` those plus the ones handed back,
 *  a hand-back being the agent's answer, over the inputs it ran on), zero while it runs. `cost_usd` the decided record's,
 *  else the runs ended so far, and null while a run's cost is unknown (replayCost). */
type ReplayView = {
  readonly replay: string; readonly workflow: string; readonly digest: string;
  readonly status: "running" | "done" | "failed"; readonly inputs: number;
  readonly outcomes: ReplayOutcomes; readonly score: ReplayScore; readonly cost_usd: number | null;
  readonly decided?: "promote" | "hold"; readonly reason?: string;
};

const NO_SCORE: ReplayScore = { n: 0, agree: 0, agent_acc: 0, wf_acc: 0, delta: 0, handed_back: 0 };

/** A decided check's score as its replay's read answers it (checkView): on the inputs it was decided on, `n` less those
 *  whose grader's verdict could not be read (CheckRecord.unread, counted on neither side), the workflow's accuracy (its
 *  `agreed` plus its hand-backs) and the agent's (its misses counted where the workflow's are, on the inputs it answered
 *  alone that could be compared: `agent_agreed`). */
export function checkScoreOf(check: CheckRecord): ReplayScore {
  const unread = check.unread ?? 0;
  const n = (check.n ?? 0) - unread;
  const handedBack = check.outcomes?.handed_back ?? 0;
  const wf = n ? Math.round(((check.agreed ?? 0) + handedBack) / n * 1e4) / 1e4 : 0;
  const alone = (check.alone ?? 0) - unread;
  const agent = n ? Math.round((n - (alone - (check.agent_agreed ?? 0))) / n * 1e4) / 1e4 : 0;
  return { n, agree: check.agreed ?? 0, agent_acc: agent, wf_acc: wf, delta: n ? Math.round((wf - agent) * 1e4) / 1e4 : 0, handed_back: handedBack };
}

/** A check's replay as its read answers it (replayView): decided, its record's numbers (CheckRecord), else its runs ended
 *  so far. */
async function checkView(ask: ReplayAsk, record: PromotionRecord, id: string, name: string, digest: string): Promise<ReplayView> {
  const inputs = record.runs?.length ?? 0;
  const decided = record.decided === "promote" || record.decided === "hold" ? record.decided : undefined;
  const check = record.check;
  if (decided && check?.outcomes) {
    const neverStarted = inputs > 0 && check.unstarted === inputs;
    return { replay: id, workflow: name, digest, status: neverStarted ? "failed" : "done", inputs, outcomes: check.outcomes, score: checkScoreOf(check), cost_usd: check.cost_usd ?? null, decided, reason: record.reason };
  }
  const runs = await Promise.all((record.runs ?? []).map((run) => ask.store.runs.get(run)));
  return { replay: id, workflow: name, digest, status: decided ? "done" : "running", inputs, outcomes: outcomesOf(runs, false), score: NO_SCORE, cost_usd: replayCost(runs, false), ...(decided ? { decided, reason: record.reason } : {}) };
}

/** The claim's ports a replay's read settles it through (replayView), with the launch its record chose when it was
 *  reserved (PromotionRecord.launch, the one every replay run of it runs with): its revision, and its learning commit.
 *  Undefined when that launch cannot be read. */
function readPorts(ask: ReplayAsk, launch: ReplayLaunch): PromotionDeps | undefined {
  const body = readLaunchBody(launch.body);
  return body ? claimPromotion({ ...ask, revisionId: launch.revision, launch: body }) : undefined;
}

/** Reads replay `id` of `name` at `digest`, settling it first as a claim of its revision would (settleCheck) once its runs
 *  ended or its deadline passed: it writes only the decision. A read never starts a run: a replay whose launch was
 *  interrupted (reserved runs never created) reads running until its deadline, then is decided held, read as failed, its
 *  reason saying none of its runs started and to start it again with POST. So a replay of a revision no claim lays (an
 *  older, held one) is decided too, and never running forever. Once decided, it reads only its record. Refused
 *  (missing) when the agent has no such replay. */
export async function replayView(ask: ReplayAsk, name: string, digest: string, id: string): Promise<ReplayView> {
  const find = async () => (await promotionsOf(ask.store.learning, ask.agentId)).findLast((one) => one.workflow === name && one.digest === digest && one.replay_id === id);
  let record = await find();
  if (!record) throw new ReplayRefused("missing", `${name} at ${digest} has no replay ${id}.`);
  if (record.decided === "replaying" && record.commit && record.launch) {
    const text = (await workflowsAt(ask, record.commit).catch(() => [])).find((one) => one.name === name && workflowDigest(one) === digest);
    const ports = text ? readPorts(ask, record.launch) : undefined;
    if (ports && text) {
      // Read back by its id: whatever settled it (this read, a claim, another read), never another replay's record.
      await settleCheck(ports, text, digest, record);
      record = (await find()) ?? record;
    }
  }
  return checkView(ask, record, id, name, digest);
}

async function recordingOf(store: Store, runId: string, context: Context) {
  const entries = await runEntries(store, runId, context);
  return recordedCalls(isCliRecord(entries) ? piShaped(entries) : entries);
}

/** A replay run's recording (launch.replay; learn/replay-calls.ts): the agent run's recorded calls, read from its journal
 *  (a CLI's record shaped as pi's; another run's, which only a runner reads: learned-first.ts). Undefined for any other
 *  run. Null means the recording could not be read and the run can act. */
export async function replayRecordedFor(store: Store, launch: RunLaunch, context: Context, revisionId: string): Promise<Map<string, Recorded> | null | undefined> {
  if (!launch.replay) return undefined;
  try {
    return await recordingOf(store, launch.replay.of, context);
  } catch {
    const revision = await store.agents.revision(revisionId).catch(() => undefined);
    if (!revision || await acts(revision, launch)) return null;
    // The replay launch does not inherit the original run's pane grants.
    const original = await store.runs.launch(launch.replay.of).then(one => readLaunchBody(one.body), () => undefined);
    return !original || await acts(revision, original) ? null : new Map();
  }
}

/** The replay's call nodes over `recorded`, each tool classed by run `runId`'s own MCP pin (its servers' annotations as
 *  they listed them) or the built-in list. */
export async function replayCallsOver(store: Pick<Store, "mcp">, runId: string, recorded: ReadonlyMap<string, Recorded> | null): Promise<ReplayCalls> {
  const pin = (await store.mcp.pin(runId).catch(() => undefined))?.body as McpPin | undefined;
  const annotations = pinAnnotations(pin);
  const catalog = new Map<string, string>();
  for (const [server, listing] of Object.entries(pin ?? {})) for (const { name } of listing.tools) {
    const tool = `mcp:${server}/${name}`;
    catalog.set(wireName(tool), tool);
  }
  return replayCalls(recorded, (tool) => toolClassOf(tool, annotations), catalog);
}
