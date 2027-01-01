// The end-of-run step of a run that learns, on the runner: the reflect hook (reflect-hook.ts createReflectHook) over the
// run's store, driven by the learning start its launch records (run-launch.ts learningStartOf), which the server decided
// once at the run's start. A spec builder gives the adapter loop `endOfRun: learningEndOfRun(launch, deps)`. Each of the
// hook's reads is the server's own rule, over the store in place of the run's directory:
//   - its cap and its spend so far, read as its gates read them;
//   - its owner's words (ownerWords): a grade's, and each message they sent after the job's first (its `said` when sent,
//     none when marked `learn: false`), one line of corrections.md, its own refusals checked first (learn/commit.ts
//     correctionRefused);
//   - the compile turn's facts (compileAskOf, learn/compile.ts): whether the job is due to be compiled (its completed
//     runs, no learned workflow yet), or a workflow its promotion holds wants a revision (once per hold); its last runs'
//     traces, the tools a workflow may name (draftTools) and the DSL's own language for writing one;
//   - whether the job gave nothing new (onlyLearnedWorkflows over its timeline): a run whose only tool work was its
//     learned workflows, each answering;
//   - each compile draft's checks (checkDraftOf): the workflow checks, its dry run, the secret and hidden-character
//     refusals, against the commit the run started from (a revision's against the commit its text was read at); on an
//     API-only server the host's judge last (learning-judge.ts);
//   - the round's one merge (commitDirect): a passing draft and the owner's line, committed by the run, the line left
//     out where the host's judge refuses corrections.md with it;
//   - what the run must never learn (the server's serverSecrets as far as the runner reads them): every secret the server
//     keeps sealed (store-secrets.ts storeSecrets), the runner's secrets, the keys its claim handed it, and the sign-in
//     pointers its row says it was handed, read back from the store (handed-values.ts handedValuesOf). A run whose
//     pointers can't be read back learns nothing (the hook drops it, saying why), never over a shorter list.
// A run whose seed could not be read keeps that drop. A run whose seed was read at or before a reset of its agent's
// learning learns nothing at all, dropped at its entry with reason `reset`. Every read of the agent's runs here reads
// only those after the reset (learn/compile.ts sinceReset).
import { holdsPlace } from "../given-place.js";
import type { RunLedger } from "./adapter-loop.js";
import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type EntryLike, isMessageRow, isPersonShellRow, rootAnswerRow, type TimelineEvent } from "../timeline/index.js";
import { shownMessage } from "../timeline/timeline.js";
import type { McpPin } from "../mcp-gateway.js";
import type { AgentLearning } from "../learn/rows.js";
import { type CorrectionJudge, correctionRefused, learningCommit, type LearningChange, type LearningCommitResult, purgedSinceRead } from "../learn/commit.js";
import { type LearningJudge, learningJudgeOf, type LearningQuestion, type ServedCheck, servedCheckOf } from "../learning-judge.js";
import { CAPS, type Change, checkDraft, correctionLine, problemWords, type Problem, unstorable } from "../learn/index.js";
import { missingDraftFiles, repickSiteOf } from "../learn/check.js";
import { repickLabelOf, repickRewrite } from "../learn/repick.js";
import { holdsSave, learningOf, type LearningRead, readAt, readLearning, readOf, runMergeOf } from "../learn/rows.js";
import { completedRun, learnedRuns, type CompileAsk, compileStoppedOf, CORRECTED_SAVES, lastOwnRuns, STOP_RESTARTS, stoppedRecord, stopsOf, sinceReset, type CompileTrace, compileDue, compilePrompt, compileReference, COMPILE_TRACES, DRAFT_FAILED, draftFailedOf, type DraftChecked, type DraftRepick, type HeldAsk, heldNamesOf, newCompileAttempt } from "../learn/compile.js";
import { hasDraftEvidence, heldOnGiveBacks, reviseAttemptOf, sdkInputText, servingChoiceOf } from "./promotion.js";
import { draftAfterOf, draftsEarly, loopOf, repickOf, runLearningOf } from "../learning-setting.js";
import { CORRECTIONS_FILE } from "../learn/corrections.js";
import { CHECK_TEXT_MAX, type PromotionRecord, promotionOf, promotionsOf, recordPromotion, resetAtOf } from "../learn/promote.js";
import { draftDryRunApart } from "../learn/dry-run-apart.js";
import { type DraftDecisions, draftDecisionProviders, draftFiles, draftMcpTools, frontMatter, held as heldReadme, isHeld, unpricedCalls, WORKFLOWS_DIR } from "../learn/workflow-draft.js";
import { DECISION_PROVIDER_KEYS } from "../tool-plane.js";
import { handedValuesOf } from "../handed-values.js";
import { excerptShown, MIN_SECRET, redactSecrets } from "../redact/secrets.js";
import { LEARNED_WORKFLOW_TOOL } from "../learned-workflow.js";
import { META_TOOLS } from "../meta-tool-names.js";
import { type CompileSkip, holdsSecret, LEARNING_LABEL, secretsShown } from "../learning.js";
import type { RunPath } from "../learning-cost.js";
import { type CorrectionApplies, said, seedStopped } from "../learning-words.js";
import { learningStartOf, readLaunchBody, type RunLaunch, seedFailed } from "../run-launch.js";
import type { SignInReader } from "../run-view.js";
import { type AlsoRow, type Command, FINAL_STATES, type LearningProposal, type McpServerRow, type RevisionRow, type Store } from "../store/store.js";
import type { RateOf } from "@parcha/agentrun-kernel";
import { rateOfLimits } from "../run-limits.js";
import { turnRate, turnRatesOf } from "../turn-rates.js";
import { shadowRunId } from "../learn/audit.js";
import { keyedBesideOf, learningCeilingOf, learningOverCapOf, noteLearningDeadline } from "../learning-work.js";
import { getMcpServer } from "../mcp-store.js";
import { resolvedMcpKey } from "../mcp-workspace.js";
import { readApprovers } from "../server-approvers.js";
import { inLogOrder, isCliRecord, runEntries, runTimeline, withoutFeedbackRounds } from "../store-reads/journal.js";
import { inReflect, type ReflectRange, reflectRanges } from "./end-of-run.js";
import { attemptTags } from "../run-usage.js";
import { journalEntries, journalSubmissions } from "./journal-reader.js";
import { capNowOf, KINDS } from "./journal-kinds.js";
import { commandRequest } from "./loop.js";
import { bookedCapSpend, bookedSpend, cliModelWorked, type CostApart, endedStretchSpend, journalProvenOf, openRequestsOf, runCostApart, runCostOf, withoutRunnerBookings } from "./metrics.js";
import { fits, sdkTakes, workflowDigest } from "./workflow-first.js";
import { pendingFeedbackOf } from "./feedback-round.js";
import type { EndOfRunTurn } from "./loop-contract.js";
import { type Committed, createReflectHook, type DraftCommit } from "./reflect-hook.js";
import { pinSdkSources, sdkTraceRuns, type SdkCompile } from "../sdk/sources.js";
import { sdkDraftTools, type SdkWorkflowTool } from "../sdk/workflows.js";
import { runnerSecrets } from "./redact.js";
import { mcpNameOf } from "../tool-names.js";
import { held, heldEndOfRun, type ProcessHolds } from "./held.js";
import { revisionWithheld, withheldWorkflowsOf } from "./learning-served.js";

/** What the step reads: the run's store (its agent's learning among it), the data directory (the server's tool settings
 *  a draft's tools are read with), the runner's environment (the host's secrets a draft or
 *  a correction is refused for), and what the run was handed (its claim's keys, its sign-in's pointers through
 *  `signIns`), which it never learns. */
export interface LearningEndDeps {
  readonly sdkCompile?: SdkCompile;
  readonly store: Store;
  readonly data: string;
  readonly env?: NodeJS.ProcessEnv;
  /** The agent's sign-ins, opened (sign-ins-store.ts signInReads over the store and the seal key): the pointers the run's
   *  row says it was handed are read back through them and never learned. Absent, a run marked as handed one learns
   *  nothing (its pointers can't be read back). */
  readonly signIns?: SignInReader;
  /** The secret values the run's claim handed it (claim-secrets.ts: its tool and model keys), never learned. */
  readonly handed?: readonly string[];
  /** Every secret the server keeps sealed, read once at the run's end (store-secrets.ts storeSecrets over the store, the
   *  seal key and the data directory), never learned. A throw is a list that can't be read: the run learns nothing. */
  readonly stored?: () => Promise<readonly string[]>;
  /** The decision providers a draft's decision nodes may ask (LS-07): built on the host's keys (claim-secrets.ts
   *  hostDecisionKeys), host-side, never handed to the run. Read once per check; none: a draft with a decision node is
   *  refused. */
  readonly decisionProviders?: () => Promise<{ readonly providers: Readonly<Record<string, unknown>>; readonly default: string } | undefined>;
  /** The runner's log: what the compile turn left out for holding a secret, by name and count, never a value. */
  readonly log?: (line: string) => void;
  /** The host's judge of what the run keeps (learning-judge.ts): asked last, of a draft every other check passed and of
   *  corrections.md as the merge would save it. Default: the server's, as its row in the store says (learningJudgeOf). */
  readonly judge?: LearningJudge;
  /** The host's check of what a run's model is shown of what its agent learned (learning-judge.ts servedCheckOf): asked
   *  about main's held revision before the revise turn carries it (compileAskOf). Default: the server's, as its row in
   *  the store says. */
  readonly served?: ServedCheck;
}

/** The host's judge of `question`, as the problems it refuses the learned text at `path` with: none when it keeps it or
 *  the server judges nothing; one `host_refused`, or `host_unjudged` (no answer, none in time, no hook), which keeps
 *  nothing either. Never a strike or a stop of the run: what it refuses is left out, and the run stands. */
async function judgedProblems(deps: Pick<LearningEndDeps, "store" | "data" | "judge" | "log">, question: LearningQuestion, path: string): Promise<Problem[]> {
  const judge = deps.judge ?? learningJudgeOf(deps.store.settings, deps.data);
  const verdict = await judge(question).catch(() => ({ unjudged: "the ask failed" }));
  if (!verdict || "keep" in verdict) return [];
  const what = question.kind === "learning_correction" ? "its correction" : `workflow ${question.workflow.name}`;
  if ("refused" in verdict) {
    deps.log?.(`learning: run ${question.run_id}: the host refused ${what}${verdict.category ? ` (${verdict.category})` : ""}; it is not kept`);
    return [{ rule: "host_refused", path, detail: `the host refused ${what}${verdict.category ? ` (${verdict.category})` : ""}` }];
  }
  deps.log?.(`learning: run ${question.run_id}: the host did not judge ${what} (${verdict.unjudged}); it is not kept`);
  return [{ rule: "host_unjudged", path, detail: `the host could not check ${what}: ${verdict.unjudged}` }];
}

/** What the end-of-run step reads of a run's cost (reflect-hook.ts ReflectDeps facts), over `entries` (every conversation
 *  of its journal, in log order) and its `submissions`. Its spend so far by the one rule its end stores its cost by
 *  (metrics.ts runCostOf, as the store view reads an ended run's): its booking, so the job's cost kept is the figure the
 *  end stores when no turn follows it, and what a turn after it spent is that figure less the job's. Never the Timeline's
 *  usage row: it reads pi's answers, and pi answers a compaction's summary with no answer of its own (its cost rides on
 *  the next answer), so each one read there as a request cut with no answer, unknown. A cut request still unknown in the
 *  booking (a pi retry's earlier one) keeps it unknown; one a crash cut booked at its hold is an upper bound, not a spend:
 *  the job's and the compile's figures say no "at most", so they stay unknown, as the run's stored cost reads once it
 *  ends. `open`: its requests still out (admitted, not booked yet), an unknown cost the step waits on, as it may still
 *  land. `apart`: while the round's compile turn is open (its end not written yet), the booking told apart at the turn's
 *  first entry (end-of-run.ts reflectRanges, metrics.ts runCostApart); none for a CLI's model work that booked no model
 *  request at all (runCostOf's `unbooked` rule: its requests went past its model proxy), of which no side can be told. A
 *  CLI run whose requests are booked is told apart as any run is. */
export function stepCostOf(entries: readonly EntryLike[], submissions: Parameters<typeof reflectRanges>[0]): { costUsd: number | null; open: number; apart?: CostApart } {
  const unbooked = isCliRecord(entries) && cliModelWorked(entries);
  const booked = runCostOf(entries, { unbooked });
  const newest = reflectRanges(submissions, entries).at(-1);
  const unread = unbooked && bookedSpend(entries, "model").requests === 0;
  const apart = newest && newest.until === undefined && !unread ? runCostApart(entries, newest.from) : undefined;
  return { costUsd: booked.atMost > 0 ? null : booked.usd, open: openRequestsOf(entries), ...(apart ? { apart } : {}) };
}

/** The end-of-run step for a run launched with `launch`: undefined when its launch records no learning start (a run that
 *  does not learn is asked nothing and keeps nothing), else the reflect hook over the run's store. */
export function learningEndOfRun(launch: RunLaunch, deps: LearningEndDeps): EndOfRunTurn | undefined {
  const start = learningStartOf(launch);
  // A run that only uses what its agent learned (`learning: "use"`) is asked nothing and keeps nothing, at every end.
  if (!start || start.use) return undefined;
  // In a run's own process the step is its runner's (held.ts): what the run must never learn is every secret the runner
  // holds, and a run's process is given none but its own keys.
  if (held()) return heldEndOfRun();
  const env = deps.env ?? process.env;
  const hookFor = (seed: string, round: number, mustHold: string | undefined) => createReflectHook({
    round,
    ...(deps.log ? { log: deps.log } : {}),
    // The run's cost so far, the job's as the step starts. Its cap is never read here: the cap bounds the agent's work,
    // never its learning, so a run that spent its whole cap (or whose spend under it is unknown) is still asked its
    // compile turn, held only by its learning's runaway bound (learning-work.ts learningCeilingOf, which its requests'
    // admissions read: adapter-loop.ts, sdk-loop.ts). A person's stop comes to the hook as its `cut`.
    facts: async (runId) => {
      const journal = deps.store.readJournal(runId);
      const [entries, submissions] = await Promise.all([journalEntries(journal, BACKGROUND_CONTEXT).then(inLogOrder), journalSubmissions(journal, BACKGROUND_CONTEXT)]);
      return { learns: true, ...stepCostOf(entries, submissions) };
    },
    // A grade's feedback round always has something new, the grade's words (feedback-round.ts), whatever the job did.
    nothingNew: async (runId) => !pendingFeedbackOf(await runEntries(deps.store, runId, BACKGROUND_CONTEXT)) && onlyLearnedWorkflows(await runTimeline(deps.store, runId, BACKGROUND_CONTEXT, { settled: false })),
    feedback: async (runId) => {
      // A source hook uploads task dialogue, not owner feedback addressed to AgentRun.
      // CLI corrections are written explicitly through the owner corrections API.
      if (launch.cli_learning) return [];
      if (await holdsPlace(deps.store, runId)) return [];
      const [entries, rows, commands, submissions] = await Promise.all([runEntries(deps.store, runId, BACKGROUND_CONTEXT), runTimeline(deps.store, runId, BACKGROUND_CONTEXT, { settled: false }), deps.store.commands(runId, 0), journalSubmissions(deps.store.readJournal(runId), BACKGROUND_CONTEXT)]);
      return ownerWords(entries, rows, messagesOf(commands), submissions);
    },
    // The line alone: a kept one makes its own room on main (the file's oldest lines dropped), so main is not read here.
    correctionRefused: async ({ text, refuse }) => correctionRefused(text, refuse),
    // A run with no workflow binding (an SDK run's `noWorkflows`) compiles nothing.
    ...(start.noWorkflows ? {} : {
      compileFacts: (input: { runId: string; agentId: string; outcome: "completed" | "failed"; refuse: readonly string[]; round: number; correction?: string; skipped?: (why: CompileSkip) => void }) => compileAskOf(deps, { ...input, input: launch.input, ...(launch.caller !== undefined ? { caller: launch.caller } : {}), ...(launch.sdk ? { sdkTask: sdkInputText(launch) } : {}), seedWorkflows: start.workflows?.length ?? 0, corrections: start.section }),
      compileFailed: (input: { runId: string; agentId: string; compile: CompileAsk; workflow: string; errors: readonly string[] }) => recordDraftFailed(deps, { ...input, round }),
      // A connected agent's run is offered its workflows at its start (sdk/runs.ts), which no correction holds: unsaid.
      ...(launch.sdk ? {} : { correctionApplies: ({ agentId, refuse, compiled }: { runId: string; agentId: string; refuse: readonly string[]; compiled?: "kept" | "revise_unkept" }) => correctionAppliesOf(deps, { agentId, launch, refuse, ...(compiled ? { compiled } : {}) }) }),
      compileStarts: ({ runId, until }: { runId: string; until: number }) => noteLearningDeadline(deps.store.settings, runId, until),
    }),
    // The run's secrets, what the claim handed it, every secret the server keeps sealed, and the sign-in pointers it was
    // handed (each at least MIN_SECRET long, as every cut takes them); `unreadable` when those can't be read back, or the
    // server's secrets can't be read (never a check over a shorter list).
    refuse: async (runId) => {
      const pointers = await handedValuesOf(deps, deps.store, runId);
      if (pointers === "unreadable") return "unreadable";
      let stored: readonly string[];
      try {
        stored = deps.stored ? await deps.stored() : [];
      } catch {
        return "unreadable";
      }
      return runnerSecrets(env, [...(deps.handed ?? []), ...stored, ...pointers.refs.filter((ref) => ref.length >= MIN_SECRET)]);
    },
    // The merge's own question, over the saves `commit` below gives it.
    purgedSinceRead: ({ runId, agentId, round: at, base }) => purgedSinceRead(learningOf(deps.store, agentId), { runId, round: at, seed, ...(mustHold ? { mustHold } : {}), ...(base ? { bases: [base] } : {}) }),
    // A draft is checked against the seed the run was laid from (its conflict base: the merge refuses a file main changed
    // since); a workflow the compile turn revised from main's text (`revised`) against the commit its first ask read it
    // at (kept with that ask, so a restart that replays its answer never reads main again).
    checkDraft: ({ runId, agentId, draft, refuse, revised }) => checkDraftOf(deps, { runId, agentId, round, seed, draft, refuse, ...(revised ? { revised } : {}) }),
    commit: async ({ runId, agentId, round: at, draft, correction, refuse }) => {
      const reason = draft ? `Compiled the job as workflow ${draft.name}${correction !== undefined ? ", with its owner's correction" : ""}.` : "Its owner's correction.";
      // corrections.md as the merge would save it, the host's to judge (judgedProblems) on each try of the save.
      const judge: CorrectionJudge = ({ line, file }) => judgedProblems(deps, { kind: "learning_correction", agent_id: agentId, run_id: runId, round: at, correction: { line, file } }, CORRECTIONS_FILE);
      const done = await commitDirect({ learning: learningOf(deps.store, agentId), log: deps.log ?? (() => undefined), judge }, {
        runId, round: at, reason, seed, ...(mustHold ? { mustHold } : {}), files: draft ? draft.files.map((file) => ({ ...file })) : [],
        ...(draft?.held?.length ? { held: [...draft.held] } : {}), ...(draft?.bases ? { bases: draft.bases } : {}),
        ...(correction !== undefined ? { correction, refuseValues: refuse } : {}),
      });
      return committedOf(done);
    },
  });
  return async (input) => {
    // No seed, no end-of-run step (seedFailed): a run that started from no commit of main has nothing to commit over.
    // Why, as its start recorded it: a folder that could not be read, or a start that could not be made from it; a
    // start that records none names no reason.
    if (seedFailed(start)) {
      const why = seedStopped(start.seedFailed);
      // Every end of it: the first's drop stands for a later one (the store keeps one a round, so it adds nothing new).
      return { also: [{ table: "learning_proposals", row: { turn: null, proposal: { state: "dropped", reason: "seed_failed", detail: said.stopped(why) } } }] };
    }
    // The one check at the entry of a run's learning end, before any merge, look-back, compile, draft check or record: a
    // run whose seed was read at or before a reset of its agent's learning (its watermark, learn/promote.ts resetAtOf; a
    // start that records no time is read as before it) learns nothing, whole. Its corrections and compile would land on
    // what the reset left.
    const reset = await resetAtOf(deps.store.settings, input.agentId);
    if (reset !== undefined && !(start.seededAt !== undefined && start.seededAt > reset)) {
      return { also: [{ table: "learning_proposals", row: { turn: null, proposal: { state: "dropped", reason: "reset", detail: said.reset } } }] };
    }
    // The second wall, once the agent's learning was reset: a seed its learning holds now is one its merge must still
    // find (commit.ts mustHold), so a reset after this check refuses the merge whole in the save's own transaction.
    const mustHold = reset !== undefined && (await holdsSave(learningOf(deps.store, input.agentId), start.seed!)) ? start.seed! : undefined;
    // Which end of the run this is: the round after the newest it kept (a follow-up opened the run again after it), else
    // its first. A replayed end reads the same round: its rows are written only with the end that closes it.
    const prior = await deps.store.learning.proposal(input.runId);
    return hookFor(start.seed!, prior ? prior.round + 1 : 1, mustHold)(input);
  };
}

/** What every cap gate of run `runId` reads as spent beside it on its behalf (adapter-loop.ts RunCapConfig.beside): the
 *  learning work it started (childrenBesideOf), for a run with a learning start bound by its cap or by its turn's guard
 *  (guardBound), the only runs whose claims may start any. A step a grade reopens on the same turn is then admitted
 *  with the replays its end started, never on the room they hold. None for any other, whose gates read only its own
 *  sessions. */
export function spentBesideOf(launch: RunLaunch, store: Pick<Store, "runs" | "settings">, runId: string): (() => Promise<number | null>) | undefined {
  if (!learningStartOf(launch) || (launch.maxCostUsd === undefined && !guardBound(launch))) return undefined;
  if (launch.features?.turn_budget_v1 !== true) return () => childrenBesideOf(store, runId);
  // A protected turn's gates read it at the rate of a charge naming no provider (turn-rates.ts turnRate: the card's "*",
  // else its highest); learning work may have spent on any provider, so it is handed scaled to count at the highest,
  // rounded up to the micro. Rates that can't be read: unknown, never nothing.
  const card = turnRatesOf(launch.turnRates);
  return async () => {
    const usd = card ? await childrenBesideOf(store, runId) : null;
    return usd === null || !card ? null : atHighestRate(usd, card);
  };
}

/** `usd` of learning work as a gate reading it at `card`'s rate for a charge naming no provider (its "*", else its
 *  highest) must be handed so that it counts at the highest: never below `usd` times the highest, up to a micro above. */
export function atHighestRate(usd: number, card: Readonly<Record<string, number>>): number | null {
  const highest = Math.max(...Object.values(card));
  const unnamed = card["*"] ?? highest;
  const atHighest = usd * highest;
  let handed = Math.ceil((atHighest / unnamed) * 1e6) / 1e6;
  // A figure a micro no longer moves (past about 9e9) has no exact micros: unknown, never a figure.
  if (!Number.isFinite(handed) || handed + 1e-6 === handed) return null;
  // A float rounding can leave the micro it rounds up to a hair short once read back at `unnamed`: a micro more at a time,
  // a few times at most; one still short after that is unknown too, never the short figure.
  for (let step = 0; handed * unnamed < atHighest; step++) {
    if (step === 16) return null;
    handed += 1e-6;
  }
  return handed;
}

/** What run `runId`'s learning work took beside it under its cap: its audit's shadow run (shadowBesideOf) and the replay
 *  runs of a check on its own key (learning-work.ts keyedBesideOf; in a run's own process, its runner's read of them,
 *  Held.keyedBeside, as the process's store reads no other run's row). Null when either is unknown. */
export async function childrenBesideOf(store: Pick<Store, "runs" | "settings">, runId: string): Promise<number | null> {
  const shadow = await shadowBesideOf(store, runId);
  const runner = held();
  const keyed = shadow === null ? null : runner ? await runner.keyedBeside() : await keyedBesideOf(store, runId);
  return shadow === null || keyed === null ? null : shadow + keyed;
}

/** What run `runId`'s audit's shadow run took beside it (runner/audit.ts, started at its end with what its cap left): at
 *  its cost once it ended, at its own cap while it has not (the most it may take) or when it ended at a cost not known,
 *  0 when none was started. Null: unknown. */
export async function shadowBesideOf(store: Pick<Store, "runs">, runId: string): Promise<number | null> {
  const id = shadowRunId(runId);
  const shadow = await store.runs.get(id);
  if (!shadow) return 0;
  const figure = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;
  if (FINAL_STATES.includes(shadow.state) && figure(shadow.costUsd)) return shadow.costUsd;
  const cap = readLaunchBody((await store.runs.launch(id)).body)?.maxCostUsd;
  return figure(cap) ? cap : null;
}

/** What run `runId`'s learning bound leaves its audit's shadow run at its end (runner/audit.ts startAudit): never what its
 *  cap leaves, which bounds the agent's work, not its learning, but its learning ceiling (learning-work.ts
 *  learningCeilingOf over the cap it is held to now, capNowOf: its newest raise's, else `launchCapUsd`), less what it
 *  spent under it (capSpendOf over `entries`, its journal: its job, its follow-ups, its compile turns, its learning
 *  work). A run that spent its whole cap still leaves its shadow the runaway bound; one whose spend is unknown leaves it
 *  that bound alone (learningOverCapOf), never nothing: the shadow is never skipped for what the job spent. Never below 0.
 *  On a run with rates (`rateOf`), the cap and its spend are the host's dollars, and what is left is given as the
 *  child's own cap, which carries no rates: its providers' dollars at the highest rate, as the run's cap counts what its
 *  learning work spends beside it (capSpendOf). */
export async function auditRoomOf(store: Pick<Store, "runs" | "settings">, runId: string, launchCapUsd: number, entries: readonly EntryLike[], rateOf?: RateOf, settled?: number | BookingsRead): Promise<number> {
  const capUsd = capNowOf(launchCapUsd, entries)!;
  const spent = await capSpendOf(store, runId, entries, rateOf, settled);
  const left = spent === null ? learningOverCapOf(capUsd) : Math.max(0, learningCeilingOf(capUsd) - spent);
  return rateOf ? left / rateOf(undefined) : left;
}

/** What run `runId`'s learning bound leaves at its end (auditRoomOf over its journal read now): what a check on its own
 *  key shares among its replay runs (runner/promotion.ts keyedCapOf), in their dollars on a run with rates. */
export async function roomAtEndOf(store: Store, runId: string, launchCapUsd: number, rateOf?: RateOf, settled?: number | BookingsRead): Promise<number> {
  return auditRoomOf(store, runId, launchCapUsd, await runEntries(store, runId, BACKGROUND_CONTEXT), rateOf, settled);
}

/** What a learning room reads of the claim that ends its run (guardRoomOf): `turnBudget`, the claim's own read of its
 *  turn's counter (store runs.turnBudget at the claim's epoch, fenced to it: a claim that lost the run reads nothing), and
 *  `openHoldsUsd`, what its paid steps and computers hold open now, in the host's USD. */
export type RoomReads = {
  readonly turnBudget?: () => ReturnType<Store["runs"]["turnBudget"]>;
  /** Given the cut `turn` the room read, so what it reads beside the cut is read against that same cut. A plain number
   *  names no booking it counted, so the room takes none off its journal read. */
  readonly openHoldsUsd?: (turn: TurnCut) => Promise<number | BookingsRead | null>;
  /** On a protected turn, its ledger's settled total with its bookings (settledRead), for a capped room (capSpendOf). */
  readonly settledUsd?: () => Promise<number | BookingsRead>;
};
/** A figure read beside the journal with the bookings it counted (`ids`, each a `ledgerId` with what the read holds of
 *  it in micros, from the same read). */
export type BookingsRead = { readonly usd: number; readonly ids: ReadonlyMap<string, number> };
type TurnCut = Awaited<ReturnType<Store["runs"]["turnBudget"]>>;

/** What a turn's own ledger reads for a learning room (runner-ledger.ts heldRead, settledSinceCutRead): what it holds open,
 *  and what it settled that the turn's cut doesn't count yet, read against that cut. */
export type TurnLedgerReads = {
  heldRead(): Promise<number | BookingsRead>;
  settledSinceCutRead(turn: TurnCut | undefined): Promise<number | BookingsRead | null>;
  /** What it settled for the run in all, with its charges' bookings: for a capped room, which reads no cut. */
  settledRead(): Promise<number | BookingsRead>;
};

/** The room reads of an in-process claim: its turn's counter as its admissions read it (turn-limits.ts turnAdmission),
 *  and the paid steps and computers its own ledger `ledger` (adapter-loop.ts RunLedger) holds open, as its cap reads
 *  them; no holds read without a ledger. On a protected turn, its turn's ledger too (`turn`, turn-limits.ts
 *  turnLedgerReads): a tool call it settled at the host's rating books only its provider's price in the journal, so until
 *  the cut counts it, nothing else counts the rest. Its reads name the bookings they counted, which the room takes off its
 *  journal read; a settled read that can't be made leaves no room. Without one, naming no booking (so the journal read
 *  keeps every request). */
export const roomReadsOf = (ledger: Pick<RunLedger, "paid"> | undefined, turnBudget: RoomReads["turnBudget"], turn?: TurnLedgerReads): { roomReads: RoomReads } =>
  ({ roomReads: { ...(turnBudget ? { turnBudget } : {}), ...(turn ? { settledUsd: () => turn.settledRead() } : {}), ...(ledger ? { openHoldsUsd: async (cut) => {
    const own = ledger.paid.capHeldUsd();
    if (!turn || own === null) return own;
    const heldRead = await turn.heldRead();
    // Settled read after held: a step settled between the two is in one read or both, never in neither.
    const settledRead = await turn.settledSinceCutRead(cut);
    return settledRead === null ? null : withRunnerReads(own, heldRead, settledRead);
  } } : {}) } });

/** `besideUsd` (what another ledger holds open) with a runner ledger's held and settled reads: each below nothing holds
 *  nothing, never room. The bookings the two reads counted are named only when both name theirs, so a read that can't
 *  name its bookings leaves every request in the journal read (counted twice at worst, never in neither); a booking both
 *  read (held at the first, settled by the second) counts at the larger of the two. */
function withRunnerReads(besideUsd: number, heldRead: number | BookingsRead, settledRead: number | BookingsRead): number | BookingsRead {
  const held = typeof heldRead === "number" ? heldRead : heldRead.usd;
  const settled = typeof settledRead === "number" ? settledRead : settledRead.usd;
  const usd = Math.max(0, held) + besideUsd + Math.max(0, settled);
  if (typeof heldRead === "number" || typeof settledRead === "number") return usd;
  const ids = new Map(heldRead.ids);
  for (const [id, micros] of settledRead.ids) ids.set(id, Math.max(micros, ids.get(id) ?? 0));
  return { usd, ids };
}

/** Whether `holds` is what a run's process hands for its ledger's open holds (held.ts ProcessHolds). */
const processHoldsOf = (holds: unknown): ProcessHolds | null => {
  const at = holds as Partial<ProcessHolds> | null | undefined;
  const fine = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;
  return at && typeof at === "object" && fine(at.heldUsd) ? { heldUsd: at.heldUsd } : null;
};

/** The room reads of a claim whose run works in its own process (run-child-host.ts heldFor): `turnBudget`, the claim's
 *  own fenced read; and what is held open both on the runner's ledger (`runnerHeld`, runner-ledger.ts heldRead) and on the
 *  process's own (a browser session's reserve is held there alone), the latter as the process hands it with its end step
 *  (`hand`, held.ts HeldEndOfRunInput.openHolds). Each counted in full: a computer's stretch is metered on both
 *  (compute-cost.ts teeMeter), by two meters that number their holds apart, so nothing ties one ledger's stretch to the
 *  other's and none is taken off. Such a stretch counts twice, so the room reads low by at most one stretch of each live
 *  computer's price, never high. Beside them, what the runner's ledger settled that the turn's cut doesn't count yet
 *  (`runnerSettled`, runner-ledger.ts settledSinceCutRead, read against the room's own cut): a runner-only step, an
 *  operator decision, books nothing in the run's journal, so until the cut catches up nothing else counts it. Each runner
 *  read names the bookings it counted, which the room alone takes off its journal read. A runner's figure below nothing
 *  holds nothing, never room. Before it is handed, or where it can't be read: no room. */
export function processRoomReads(turnBudget: NonNullable<RoomReads["turnBudget"]>, runnerHeld: () => Promise<number | BookingsRead>, runnerSettled: (turn: TurnCut | undefined) => Promise<number | BookingsRead | null>): { readonly roomReads: RoomReads; hand(openHolds: unknown): void } {
  let processHeld: (() => Promise<unknown>) | undefined;
  return {
    roomReads: {
      turnBudget,
      openHoldsUsd: async (turn) => {
        if (!processHeld) return null;
        const [ownRead, handed] = await Promise.all([runnerHeld(), processHeld()]);
        // Settled read after held: a step settled between the two is held at the first read, settled at the second, or
        // both, never in neither.
        const settledRead = await runnerSettled(turn);
        const theirs = processHoldsOf(handed);
        if (theirs === null || settledRead === null) return null;
        return withRunnerReads(theirs.heldUsd, ownRead, settledRead);
      },
    },
    hand: (openHolds) => {
      processHeld = typeof openHolds === "function" ? (openHolds as () => Promise<unknown>) : undefined;
    },
  };
}

/** Whether run `launch` learns under its turn's guard (turn-budget.ts TURN_GUARD_MICROS): it has no cap of its own and
 *  its start pinned the turn budget. Such a run's learning work is bounded by what the guard leaves its turn, never by a
 *  cap stored for it (it has none). */
export const guardBound = (launch: Pick<RunLaunch, "maxCostUsd" | "features">): boolean =>
  launch.maxCostUsd === undefined && launch.features?.turn_budget_v1 === true;

/** What the turn guard leaves run `runId`'s learning work at its end: the guard, less what the turn spent and holds (the
 *  ledger's turn counter, store/turn-limits.ts readClaimBudget, read by the claim's own `reads.turnBudget`, never at the
 *  run's epoch read now, which may be a later claim's; in a run's own process, its runner's read, Held.turnBudget),
 *  what the run booked that the counter's cut does not prove yet (but the bookings `reads.openHoldsUsd` names as counted
 *  there, held or settled), and what its learning work took beside it
 *  (childrenBesideOf), and what its paid steps and computers hold open now (`reads.openHoldsUsd`, its ledger's: newer than the cut, so
 *  the counter holds none of it yet). Never what the run spent over earlier turns. The run's own bookings are read from `entries`, its
 *  journal (read now when not given): a usage refresh may not have caught up with its last requests, so what they booked
 *  past the journal prefix the cut proves (its journalThrough) is counted on top, as an admission counts it (the kernel's
 *  beforeRequestOf), less the compile rounds of earlier turns, which the cut never proves (earlierRoundsOf), and less a
 *  computer's stretches its sampled time already counts (endedStretchSpend, never more than the sample). That can
 *  only count high, never low. On a run with rates (`rateOf`), the guard counts the host's
 *  dollars, and what is left is given in the child's own dollars at the highest rate. No claim's read, a counter that
 *  can't be read (a fenced claim's), a booking of unknown cost, children whose spend is unknown, or open holds that can't
 *  be read leave 0: the work drops. */
export async function guardRoomOf(store: Store, runId: string, rateOf?: RateOf, entries?: readonly EntryLike[], reads?: RoomReads): Promise<number> {
  const rate = rateOf ? rateOf(undefined) : 1;
  try {
    const runner = held();
    const read = runner ? () => runner.turnBudget() : reads?.turnBudget;
    if (!read) return 0;
    const turn = await read();
    // The counter's own figures: one that isn't a figure (a spend left unknown while a reservation answers for it) leaves
    // no room, never counts as nothing.
    const figure = (usd: unknown): usd is number => typeof usd === "number" && Number.isFinite(usd) && usd >= 0;
    if (!figure(turn.guardUsd) || !figure(turn.spentUsd) || !figure(turn.heldUsd)) return 0;
    // What it holds open, read before its journal: a step booked between the two reads is in the journal read, and the
    // holds read names only the bookings it counted, so the room takes only those off the journal read. Each step is
    // counted at least once, twice at worst, never in neither. With no reader of it, no room (never counted as nothing
    // held). Against the same cut as `turn.spentUsd`: a second read could count something the first didn't, and drop it
    // from both.
    if (!reads?.openHoldsUsd) return 0;
    const holds = await reads.openHoldsUsd(turn);
    const open = typeof holds === "number" ? holds : holds?.usd ?? null;
    if (open === null || !Number.isFinite(open) || open < 0) return 0;
    const all = entries ?? await runEntries(store, runId, BACKGROUND_CONTEXT);
    const rounds = reflectRanges(await journalSubmissions(store.readJournal(runId), BACKGROUND_CONTEXT), all);
    const earlier = await earlierRoundsOf(store, runId, turn.turnId, rounds);
    // A request whose booking the holds read named as counted (held or settled on the runner's ledger, until the cut
    // counts it by that booking) is that read's: never counted here too. A read that names none takes none off.
    const own = typeof holds === "number" || holds === null ? all : withoutRunnerBookings(all, holds.ids, rateOf);
    const counted = earlier ? own.filter((entry) => !inReflect(earlier, Number(entry.id))) : own;
    const booked = bookedCapSpend(counted, rateOf);
    if (booked === null) return 0;
    // What the cut proves of those bookings, as the kernel's admission credits it: never a compile round's request (a $0
    // slot in the proof), never more than a proven request holds now, and nothing for a session whose proof also holds a
    // request the holds read took out.
    const unrounded = (from: readonly EntryLike[]) => from.filter((entry) => !inReflect(rounds, Number(entry.id)));
    const proven = journalProvenOf(unrounded(own), turn.journalThrough, rateOf, unrounded(all));
    const beside = await childrenBesideOf(store, runId);
    if (beside === null) return 0;
    // A computer's time the cut sampled (its `compute`, through its newest open computer's `through`) is in the turn's
    // spend, and the stretches it ran in are in `booked`, which no prefix proves: what both hold is taken off once, never
    // more than either holds (the stretches that ended by then, against the sample), as the runner's ledger admits.
    const stretches = endedStretchSpend(counted, turn.compute?.through ?? 0, rateOf);
    if (stretches === null) return 0;
    const sampled = Math.min(stretches, Math.max(0, turn.compute?.turn ?? 0) / 1e6);
    const spent = turn.spentUsd + Math.max(0, booked - proven - sampled);
    const left = Math.max(0, turn.guardUsd - spent - turn.heldUsd - open - beside * rate) / rate;
    return Number.isFinite(left) ? left : 0;
  } catch {
    return 0;
  }
}

/** Of `ranges`, run `runId`'s end-of-run turns (compile rounds), those asked in a turn before `turnId`, its current one. The usage cut never
 *  counts a round (run-usage.ts usageIn reads none, so its journalThrough proves none), so guardRoomOf would count every
 *  earlier turn's rounds against the current guard for good. A round is placed in the turn its claim worked (run-usage.ts
 *  attemptTags over the run's attempts and the turn boundaries its follow-ups wrote): a grader's feedback steer reopens
 *  the run on the same turn, so a round before the newest reopen can still be this turn's. Undefined, every round counted,
 *  where that can't be read: no boundary (one turn so far), a store that keeps no attempts or boundaries, a newest
 *  boundary that isn't `turnId`'s. A round with no attempt to place it stays counted. */
async function earlierRoundsOf(store: Store, runId: string, turnId: string, ranges: readonly ReflectRange[]): Promise<ReflectRange[] | undefined> {
  const turns = await store.usageSnapshots?.turns?.(runId);
  if (!turns?.length || turns.at(-1)!.turnId !== turnId) return undefined;
  const rows = await store.runAttempts?.forRun?.(runId);
  if (!rows?.length) return undefined;
  const tags = attemptTags(rows, turns);
  const earlier = ranges.filter((range) => {
    const tag = tags.atEntry(range.from);
    return tag.attempt !== null && tag.turnId !== turnId;
  });
  return earlier.length ? earlier : undefined;
}

/** What run `runId`'s learning bound leaves at its end: under a cap, learning's ceiling past it (roomAtEndOf, or
 *  auditRoomOf over `entries` already read); with none, under its turn's guard, what the guard leaves (guardRoomOf, less
 *  the claim's `reads`); undefined for a run bound by neither (its learning work carries no cap). */
export async function learningRoomOf(store: Store, runId: string, launch: RunLaunch, entries?: readonly EntryLike[], reads?: RoomReads): Promise<number | undefined> {
  // A protected turn's figures are the host's at its launch's turn rates, as its admissions rate them (turn-limits.ts
  // turnAdmission), never its limits' rates; one naming no provider at the highest of them, so what is left is given in
  // the child's dollars at the highest rate. Rates that can't be read leave no room, as its admissions stop.
  const protectedTurn = launch.features?.turn_budget_v1 === true;
  if (protectedTurn && !turnRatesOf(launch.turnRates)) return 0;
  const rateOf = protectedTurn ? turnRate(launch.turnRates, runId, true) : rateOfLimits(launch.limits);
  // On a protected turn under a cap, its turn's ledger's settled total too; one that can't be read leaves no room.
  const settled = protectedTurn && launch.maxCostUsd !== undefined && reads?.settledUsd ? await reads.settledUsd().catch(() => null) : undefined;
  if (settled === null) return 0;
  const room = launch.maxCostUsd !== undefined
    ? await (entries ? auditRoomOf(store, runId, launch.maxCostUsd, entries, rateOf, settled) : roomAtEndOf(store, runId, launch.maxCostUsd, rateOf, settled))
    // Under the guard, never entries read before its holds (guardRoomOf reads its journal after them).
    : guardBound(launch) ? await guardRoomOf(store, runId, rateOf, undefined, reads) : undefined;
  // On a protected turn, a room its child's cap can't hold in whole micros (a turn rate so small that what is left, in the
  // child's dollars, has no exact figure) is none, under a cap or the guard: a cap that overflows would be written as no
  // cap at all.
  return room === undefined || !protectedTurn || Number.isSafeInteger(Math.round(room * 1e6)) ? room : 0;
}

/** What capped run `runId` has spent under its cap, as every gate of the run reads it: its sessions' booking as the kernel
 *  cap counts it (metrics.ts bookedCapSpend over `entries`, its journal) and what its learning work took beside it
 *  (childrenBesideOf). Null when either is unknown.
 *
 *  The rule for a cost no one knows (a request answered with no price of its own, one cut short or lost): under a cap it
 *  counts at the figure the cap held it at when it was admitted (its worst case at the model's price, and a lost one's
 *  cache-miss bound), as the kernel cap's own admissions count it (sessionSpendOf). Never $0, which could overspend, and
 *  never the whole cap, which reads a run that spent $2 as one with nothing left. The cost a person is shown stays
 *  unknown (a held figure is the cap's, never a charge). Only a request held at no figure (none is, under a cap) leaves
 *  the spend itself unknown: then nothing more is sent under the cap, and the words say the spend is unknown, as the
 *  kernel's unknownSpend refusal does, never "no room". */
export async function capSpendOf(store: Pick<Store, "runs" | "settings">, runId: string, entries: readonly EntryLike[], rateOf?: RateOf, settled?: number | BookingsRead): Promise<number | null> {
  // On a run with rates, the host's dollars: its sessions at their providers' rates, and its learning work, whose cost
  // names no provider, at the highest (the kernel's ratedSessions reads what was spent beside a run the same way). With
  // its turn's ledger's settled total (`settled`, a protected tool call at the host's rating), less the requests it names.
  const own = settled === undefined || typeof settled === "number" ? entries : withoutRunnerBookings(entries, settled.ids, rateOf);
  const spent = bookedCapSpend(own, rateOf);
  if (spent === null) return null;
  const ledger = settled === undefined ? 0 : Math.max(0, typeof settled === "number" ? settled : settled.usd);
  const beside = await childrenBesideOf(store, runId);
  return beside === null ? null : spent + ledger + (rateOf ? beside * rateOf(undefined) : beside);
}

/**
 * A run's merge on the agent's learning, written by the runner directly (learn/commit.ts learningCommit, one save): its
 * compiled draft's files and its owner's correction, saved by `change.runId`. A file changed since the run's seed (or a
 * revision's `bases` save) is a conflict, never written over; a correction that holds what must never be stored, or
 * would take corrections.md past its cap, is refused (past the cap beside a draft, it is left out alone and the draft
 * merges). Any failure is logged by its reason alone.
 */
export async function commitDirect(deps: { readonly learning: AgentLearning; readonly log: (line: string) => void; readonly judge?: CorrectionJudge }, change: LearningChange): Promise<LearningCommitResult> {
  // A save replaces the whole workflow folder. It cannot inherit a missing file from the previous revision.
  const missing = missingDraftFiles(change.files, change.refuseValues);
  const done: LearningCommitResult = missing.length
    ? { ok: false, reason: "refused", problems: missing }
    : await learningCommit(deps.learning, change, deps.judge ? { judge: deps.judge } : {});
  if (!done.ok) deps.log(`learning: run ${change.runId}: its merge could not be written (${done.reason})`);
  return done;
}

/** A merge's result as the hook reads it. */
const committedOf = (done: LearningCommitResult): Committed =>
  done.ok ? { ok: true, commit: done.commit, ...(done.refusedCorrection ? { refusedCorrection: done.refusedCorrection } : {}), ...(done.droppedLines ? { droppedLines: done.droppedLines } : {}) } : done.reason === "unavailable" ? { ok: false, reason: "unavailable", problems: [] } : { ok: false, reason: done.reason, problems: done.problems };

/** A message a person sent that the run took: its whole text, as the run's commands keep it, and their own words beside
 *  it when they sent some (POST /runs/{id}/messages `said`), which its learning keeps in place of that text; `learn`
 *  false when they marked it so (POST /runs/{id}/messages `learn: false`), and its learning keeps nothing of it. `ids`: the
 *  request ids its turn may be under. */
export type TakenMessage = { readonly ids?: readonly string[]; readonly text: string; readonly said?: string; readonly learn?: false };

/** The messages a person sent of a run's command rows `commands`, in the order they were written, each whole with its
 *  `said` when sent with one, or its `learn: false`: a steer's text, or the note of a deny (a message makes one of an
 *  approval it found waiting, runs-over-store.ts message). A refused row took no turn, and a trigger's or the server's
 *  steer (`origin`) and a grade's feedback round's (`feedback`) are no person's message of the job's: all are left out.
 *  The one place a message's whole text, its `said` and its `learn` are read back for learning. A marked message stays in
 *  the list, so its row still pairs with it (personWords), never with a later message of the same text. */
export function messagesOf(commands: readonly Command[]): TakenMessage[] {
  return commands.flatMap((command) => {
    const body = (command.body ?? {}) as { text?: unknown; added?: unknown; note?: unknown; said?: unknown; learn?: unknown; origin?: unknown; feedback?: unknown; message_id?: unknown };
    const text = command.kind === "steer" ? body.text : command.kind === "deny" ? body.note : undefined;
    // A grade's feedback round (its steer's `feedback`, written by the server alone: feedback-round.ts openFeedbackRound)
    // is no message of the job's: its rows are left out (withoutFeedbackRounds), so its command is too, or a later message
    // with its text would pair with it and keep the grade's words in place of its own.
    if (command.refused !== null || typeof text !== "string" || !text.trim() || body.origin !== undefined || body.feedback !== undefined) return [];
    const request = commandRequest(command.id);
    // What the server wrote after their words for the agent alone (runs-over-store.ts message).
    const words = typeof body.said === "string" ? body.said : typeof body.added === "string" && text.endsWith(body.added) ? text.slice(0, -body.added.length).trim() : undefined;
    return [{ ids: [request, ...(typeof body.message_id === "string" ? [body.message_id] : [])], text: text.trim(), ...(words !== undefined ? { said: words } : {}), ...(body.learn === false ? { learn: false as const } : {}) }];
  });
}

const AGAIN = /(?::again)+$/;
/** The request id each message of a run went under, by its row's id: a CLI's entry carries it, pi's submission names its
 *  entry. None for one written before a CLI's every message carried it. */
export function requestsOf(entries: readonly EntryLike[], submissions: readonly { readonly conversationId?: unknown; readonly requestId?: string; readonly entry?: unknown }[]): ReadonlyMap<string, string> {
  const requests = new Map<string, string>();
  for (const entry of entries) {
    const request = (entry.data as { requestId?: unknown } | null | undefined)?.requestId;
    if (typeof request === "string") requests.set(`${entry.conversationId}:${entry.id}`, request);
  }
  for (const one of submissions) if (one.requestId !== undefined && one.entry !== undefined) requests.set(`${one.conversationId}:${one.entry}`, one.requestId);
  return requests;
}

/** A person's words of each of `rows` (their messages after the job's first, in order). A `user_message` row is paired
 *  with its message of `taken` by the request id it went under (`requests`, requestsOf), whatever its text became on the
 *  way (the runner names a message's files after its words). A row no id finds one for is paired with the first message not yet
 *  paired whose text, as the row shows it (timeline.ts shownMessage: cut at CAPS.text), is the row's, so a long message's
 *  cut row still finds its own and the same text sent twice keeps each its own. A paired row's words are the message's
 *  `said` when sent with one, else its whole text, never the row's; null when it was sent with `learn: false` (nothing of
 *  it is kept); a row no message pairs (the job's first input, a sign-in) keeps the row's text. */
function personWords(rows: readonly TimelineEvent[], taken: readonly TakenMessage[], requests: ReadonlyMap<string, string>): Map<TimelineEvent, string | null> {
  const left = [...taken];
  const pairs = new Map<TimelineEvent, TakenMessage>();
  const pair = (of: (row: TimelineEvent, request: string | undefined) => ((one: TakenMessage) => boolean) | undefined): void => {
    for (const row of rows) {
      const is = row.kind === "user_message" && !pairs.has(row) ? of(row, requests.get(row.id)) : undefined;
      const at = is ? left.findIndex(is) : -1;
      if (at >= 0) pairs.set(row, left.splice(at, 1)[0]!);
    }
  };
  // Every id first, so no row's text takes a message another row names. A withdrawn message goes again under its id and
  // AGAIN, once for each time it was withdrawn (turn-messages.ts), so its row is found by the id without them.
  pair((_, request) => (request === undefined ? undefined : (one) => one.ids?.includes(request) === true));
  pair((_, request) => (request === undefined ? undefined : (one) => one.ids?.includes(request.replace(AGAIN, "")) === true));
  pair((row) => (row.text === null ? undefined : (one) => shownMessage(one.text) === row.text));
  return new Map(rows.map((row) => {
    const message = pairs.get(row);
    return [row, !message ? String(row.text ?? row.summary ?? "") : message.learn === false ? null : message.said ?? message.text];
  }));
}

/** What a run's owner said of it, in order, each a line for corrections.md: the grade's words its end closes (a feedback
 *  round, feedback-round.ts pendingFeedbackOf over its root `entries`), and each message a person sent in this round of
 *  its timeline `rows`: after the job's first on its first round, after its previous end on a later one (a follow-up
 *  opened it again). A grade's round's rows, the end-of-run turn's and a subagent's (a child conversation's rows carry
 *  its spawning call, parent_tool_use_id: its task prompt is the job's, not the owner's) are left out. Each message is
 *  read whole from the run's commands (`taken`, messagesOf), never as its row cuts it: one sent with `said` is the
 *  person's own words, its text the host's, so `said` is kept; one without keeps its whole text; one sent with
 *  `learn: false` keeps nothing, no line. */
export function ownerWords(entries: readonly EntryLike[], rows: readonly TimelineEvent[], taken: readonly TakenMessage[] = [], submissions: Parameters<typeof requestsOf>[1] = []): string[] {
  const graded = pendingFeedbackOf(entries)?.text;
  const ended = entries.findLast((entry) => entry.kind === KINDS.end)?.id;
  const messages = withoutFeedbackRounds(rows).filter((row) => row.agent_label !== LEARNING_LABEL && !row.parent_tool_use_id && isMessageRow(row));
  // Read over every round's messages, so an earlier round's row pairs with its own message first.
  const words = personWords(messages.slice(1), taken, requestsOf(entries, submissions));
  const said = ended === undefined ? messages.slice(1) : messages.filter((row) => Number(row.id.split(":")[1]) > ended);
  const kept = said.filter((row) => row.kind === "user_message").map((row) => (words.has(row) ? words.get(row)! : String(row.text ?? row.summary ?? "")));
  return [...(graded ? [graded] : []), ...kept.filter((line): line is string => line !== null)];
}

/** learned_workflow by every name a harness calls it: its own, and claude-agent's host-tool alias (`mcp__hands__<name>`).
 *  A harness that names it another way reads as another tool, so its run is asked as before. */
export const LEARNED_NAMES: ReadonlySet<string> = new Set([LEARNED_WORKFLOW_TOOL, `mcp__hands__${LEARNED_WORKFLOW_TOOL}`]);

/** Over a run's timeline `rows`: whether a row is a call the job's model made, or its result: one at the top, or one a
 *  script or tools_call made for it (a call nested in a META_TOOLS call, by any harness's name for it), never a
 *  subagent's row or a call another tool nested (a learned workflow's own). */
export function modelsOwn(rows: readonly TimelineEvent[]): (row: TimelineEvent) => boolean {
  const named = new Map(rows.flatMap((row) => (row.kind === "tool_use" && row.tool_use_id ? [[row.tool_use_id, row.tool_name ?? ""] as const] : [])));
  return (row) => !row.parent_tool_use_id || META_TOOLS.has((named.get(row.parent_tool_use_id) ?? "").replace(/^(?:mcp__hands__|hands_)/, ""));
}

/** Whether a run's job, by its timeline `rows` (the end-of-run turn's own, labelled LEARNING_LABEL, left out), gave
 *  nothing new: it called tools, every one of them learned_workflow (a workflow's own nested calls are its), each
 *  answering; no tool result failed or was refused; no error, approval or wait; and one message, its first, came in.
 *  Read on the job's turns (withoutFeedbackRounds): a grade's feedback round is no message of the job's. */
export function onlyLearnedWorkflows(rows: readonly TimelineEvent[]): boolean {
  // A person's own command (isPersonShellRow) is neither a call of the job's nor anything it gave.
  const own = withoutFeedbackRounds(rows).filter((row) => row.agent_label !== LEARNING_LABEL && !isPersonShellRow(row));
  if (own.some((row) => row.kind === "error" || row.kind === "tool_approval_requested" || row.kind === "waiting")) return false;
  if (own.filter(isMessageRow).length !== 1) return false;
  const models = modelsOwn(own);
  const calls = own.filter((row) => row.kind === "tool_use" && models(row));
  if (!calls.length || calls.some((row) => !LEARNED_NAMES.has(row.tool_name ?? ""))) return false;
  const results = own.filter((row) => row.kind === "tool_result");
  if (results.some((row) => row.tool_status !== "success")) return false;
  const answered = new Set(results.filter(models).map((row) => row.tool_use_id));
  return calls.every((row) => answered.has(row.tool_use_id));
}

/** The path a run took (learning-cost.ts RunPath), by its timeline `rows` as runTimeline labels them (its end-of-run
 *  turn's rows, LEARNING_LABEL, are the learning's and left out): `workflow` when its job did only what
 *  onlyLearnedWorkflows asks of a run with nothing new, `handed_back` when it called a learned workflow otherwise,
 *  `agent` when it called none. */
export function runPathOf(rows: readonly TimelineEvent[]): RunPath {
  const models = modelsOwn(rows);
  const ran = rows.some((row) => row.agent_label !== LEARNING_LABEL && row.kind === "tool_use" && models(row) && LEARNED_NAMES.has(row.tool_name ?? ""));
  if (!ran) return "agent";
  return onlyLearnedWorkflows(rows) ? "workflow" : "handed_back";
}

/** Whether a draft's workflow.json (`json`) waits for its owner's OK whatever its checks say: a step of it calls an MCP
 *  tool with no declared price (workflow-draft.ts unpricedCalls), from the prices each server's row keeps (mcp-probe.ts
 *  McpPrices), or an SDK run's manifest gives. A server the store can't read gives no price: held. */
/** The saved server `server` is to the run `runId`'s agent: its workspace's own, else the shared one (mcp-workspace.ts). */
async function serverOfRun(store: Pick<Store, "mcp" | "runs">, runId: string, server: string): Promise<McpServerRow | undefined> {
  return getMcpServer(store, await resolvedMcpKey(store.mcp, server, await store.runs.workspace(runId)));
}

async function heldOf(store: Pick<Store, "mcp" | "runs">, runId: string, json: string, manifest?: readonly SdkWorkflowTool[]): Promise<boolean> {
  let doc: unknown;
  try {
    doc = JSON.parse(json);
  } catch {
    return false;
  }
  const rows = new Map<string, Promise<McpServerRow | undefined>>();
  const priced = new Map<string, number | undefined>();
  // Every MCP tool its call nodes run, as the workflow's own read reads them (draftMcpTools over the parsed JSON: an
  // escaped "\/" is a slash there), its price read first (unpricedCalls asks synchronously).
  for (const name of draftMcpTools(doc)) {
    if (manifest) { priced.set(name, manifest.find((tool) => tool.name === name)?.price_usd); continue; }
    const { server, tool } = mcpNameOf(name)!;
    if (!rows.has(server)) rows.set(server, serverOfRun(store, runId, server).catch(() => undefined));
    const price = ((await rows.get(server))?.prices as Record<string, unknown> | undefined)?.[tool];
    priced.set(name, typeof price === "number" && Number.isFinite(price) ? price : undefined);
  }
  return unpricedCalls(doc, (tool) => priced.get(tool)).length > 0;
}

/**
 * One compile draft through the checks (the compile turn's `check`): its two files as the folder would hold them
 * (workflow-draft.ts draftFiles: its workflow.json, and the README.md the host writes from its front matter), against
 * `seed`, the commit the run started from (a revision of main's text, `revised`, against the commit it read that text
 * at). In order: its example, the run's own input, refused for anything that must never be stored; the static checks
 * (check.ts checkDraft: the DSL's validation, caps, the secret and hidden-character refusals, a file a person retired or
 * holds for their OK); then its dry run (workflow-draft.ts draftDryRun: every model and tool answer synthesized, nothing
 * sent, paid or run; in a worker thread held to a deadline and a heap, learn/dry-run-apart.ts) and the checks again
 * with it; last, on an API-only server, the host's judge (judgedProblems), whose refusal is `final`. Its errors, each
 * naming its file; else what is committed: the files
 * whole, the README held when a step calls an unpriced tool, the revision's base, and the workflow.json's digest. A
 * draft that is the very text the commit holds passes nothing and keeps nothing.
 */
export async function checkDraftOf(deps: LearningEndDeps, input: { runId: string; agentId: string; round?: number; seed: string; draft: { name: string; text: string }; refuse: readonly string[]; revised?: { readonly workflow: string; readonly base: string } }): Promise<DraftChecked<DraftCommit>> {
  const { name } = input.draft;
  const { json, readme, example } = draftFiles(name, input.draft.text);
  const jsonPath = `${WORKFLOWS_DIR}/${name}/workflow.json`;
  const readmePath = `${WORKFLOWS_DIR}/${name}/README.md`;
  const revised = input.revised && input.revised.workflow === name && input.revised.base !== input.seed ? input.revised : undefined;
  const base = revised?.base ?? input.seed;
  const at = await readAt(learningOf(deps.store, input.agentId), base);
  if (!at) throw new Error(`the agent's learning has no save ${base}`);
  if (at.text(jsonPath) === json && at.text(readmePath) === readme) return { errors: [] };
  const refused = (problems: readonly Problem[]) => ({ errors: problems.map((problem) => problemWords([problem])), problems });
  const held = new Set((at.view?.workflows ?? []).flatMap((item) => item.files.map(({ path }) => path)));
  const changeOf = (path: string, text: string): Change => ({ path, status: held.has(path) ? "modified" : "added", mode: "100644", bytes: Buffer.from(text) });
  // Its example is the run's own input, read as every text it gave is: one that holds what must never be stored refuses
  // the draft, said at its README, though it is never written there.
  if (example !== undefined) {
    const leaky = unstorable([{ ...changeOf(readmePath, example), status: "added" }], input.refuse);
    if (leaky.length) return refused(leaky);
  }
  const { tools, gated, deniedBy, decisions, outputSchema, workflowAdapters, manifest } = await draftTools(deps, input.runId);
  const dsl = await import("@parcha/agentrun-dsl");
  // The owner's learning.repick (learning-setting.ts), read as the draft is checked: a change reaches the workflows
  // compiled after it, never one main already holds. An SDK bridge's runNode is its own (it picks every model and takes
  // none of the compact state rule), so an SDK agent's drafts are never rewritten.
  const repick = workflowAdapters === undefined ? repickOf(await learningOfRun(deps.store, input.runId)) : undefined;
  // A draft whose text on main has a status is a person's call (retired, or waiting for their OK): never changed.
  const kept = (at.view?.workflows ?? []).filter((item) => item.status !== "active").map((item) => item.file);
  const check = (text: string, dryRuns?: Parameters<typeof checkDraft>[0]["dryRuns"]) => checkDraft({
    changes: [changeOf(jsonPath, text), changeOf(readmePath, readme)], refuseValues: input.refuse, tools, dsl,
    ...(Object.keys(gated).length ? { gated } : {}), ...(Object.keys(deniedBy).length ? { deniedBy } : {}), ...(decisions ? { decisions } : {}),
    ...(workflowAdapters !== undefined ? { workflowAdapters } : {}), ...(kept.length ? { kept } : {}), ...(dryRuns ? { dryRuns } : {}),
    ...(repick?.repick ? { repick: true } : {}),
  });
  const checked = async (text: string): Promise<Problem[]> => {
    const statics = check(text);
    // Off this thread (learn/dry-run-apart.ts): the draft and its example are the run's, and a runner holds other runs.
    return statics.length ? statics : check(text, { [jsonPath]: await draftDryRunApart(text, example, outputSchema) });
  };
  const problems = await checked(json);
  if (problems.length) return refused(problems);
  // With learning.repick on, what is committed is the draft with its answer's re-pick reading the run's pages on its
  // second pass (learn/repick.ts), through the same checks and dry run, so the digest that serves is the doc the
  // promotion check replays. The host's marker is not counted against CAPS.file (check.ts unmarkedBytes): the cap bounds
  // what the compile model wrote. A re-pick the rewrite does not reach, or a rewrite they refuse, leaves the draft as
  // compiled, which the log and the compile's record (`repick`) say (the latter by rule alone).
  let text = json;
  let said: DraftRepick | undefined;
  const doc: unknown = repick?.repick ? JSON.parse(json) : undefined;
  const site = repickSiteOf(doc);
  const rewritten = repick?.repick ? repickRewrite(doc, site, repick.repick_max_chars) : undefined;
  if (site && repick?.repick && !rewritten) {
    said = { outcome: "unreached" };
    deps.log?.(`learning.repick: workflow ${name} is kept as compiled: its re-pick ${JSON.stringify(repickLabelOf(site))} is not one the rewrite reaches`);
  }
  if (rewritten) {
    const marked = workflowText(rewritten);
    const again = marked === json ? [] : await checked(marked);
    const rules = [...new Set(again.map((problem) => problem.rule))];
    said = rules.length ? { outcome: "refused", rules } : { outcome: "rewritten" };
    if (!rules.length) text = marked;
    else deps.log?.(`learning.repick: workflow ${name} is kept as compiled; its re-pick over the run's pages failed the checks (${rules.join(", ")})`);
  }
  if (text !== json && at.text(jsonPath) === text && at.text(readmePath) === readme) return { errors: [] };
  // Held for its owner's OK when a step calls an unpriced tool: its README carries `status: pending` as committed
  // (learn/commit.ts), so the host judges that text.
  const pending = await heldOf(deps.store, input.runId, text, manifest);
  const committed = pending && !isHeld(readme) ? heldReadme(readme) : readme;
  // Last, the host's judge of the draft as it would be committed: one it refuses, or could not judge, is never committed,
  // and no attempt follows (`final`), so the compile model is never asked to write around it.
  const judged = await judgedProblems(deps, { kind: "learning_workflow", agent_id: input.agentId, run_id: input.runId, round: input.round ?? 1, workflow: { name, workflow: text, readme: committed, description: frontMatter(committed)?.get("description") ?? "" } }, jsonPath);
  if (judged.length) return { ...refused(judged), final: true };
  const files = [{ path: jsonPath, text }, { path: readmePath, text: committed }];
  return {
    errors: [],
    kept: { name, files, ...(pending ? { held: [readmePath] } : {}), ...(revised ? { bases: { [jsonPath]: revised.base, [readmePath]: revised.base } } : {}) },
    digest: workflowDigest({ workflow: text }),
    ...(said ? { repick: said } : {}),
  };
}

/** The backend manifest is data describing existing callbacks, not a server MCP connection. */
function sdkDescribed(manifest: readonly SdkWorkflowTool[]): { name: string; does: string }[] {
  return manifest.map((tool) => ({ name: tool.name, does: `${tool.description}. Takes ${JSON.stringify(tool.input_schema)}.${tool.output_schema ? ` Gives ${JSON.stringify(tool.output_schema)}.` : ""}` }));
}

/** What each of `tools` takes and gives a workflow's call node, in the server's own words for it (tools.ts ToolEntry's
 *  summary): the compile ask's `described`. An MCP tool (`mcp:<server>/<tool>`, LS-07) is described by its server's
 *  listing as the store keeps it: what it does, the schema it takes and, when it lists one, the one it gives. A server or
 *  a tool the store does not list is described by none. */
async function describedOf(tools: readonly string[], store: Pick<Store, "mcp" | "runs">, runId: string): Promise<{ name: string; does: string }[]> {
  const { toolOf } = await import("../tools.js");
  const listed = new Map<string, Promise<McpServerRow | undefined>>();
  const out: { name: string; does: string }[] = [];
  for (const name of tools) {
    const mcp = mcpNameOf(name);
    if (!mcp) {
      const does = toolOf(name)?.summary;
      if (does) out.push({ name, does });
      continue;
    }
    const { server, tool } = mcp;
    if (!listed.has(server)) listed.set(server, serverOfRun(store, runId, server).catch(() => undefined));
    const row = await listed.get(server)!;
    const entry = ((row?.tools ?? []) as { name?: unknown; title?: unknown; description?: unknown; input_schema?: unknown; output_schema?: unknown }[]).find((one) => one?.name === tool);
    if (!entry) continue;
    const said = typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : typeof entry.title === "string" ? entry.title.trim() : "";
    const does = [said ? `${said.replace(/[.\s]+$/, "")}.` : "", `Takes ${JSON.stringify(entry.input_schema ?? {})}.`, entry.output_schema !== undefined ? `Gives ${JSON.stringify(entry.output_schema)}.` : ""].filter(Boolean).join(" ");
    out.push({ name, does });
  }
  return out;
}

/** The most of an agent's kept learning, newest first, read for a held workflow's ask since its hold (compileAskOf). */
const HELD_ASKED_READ = 200;

/** The `learning` run `runId`'s loop reads (learning-setting.ts runLearningOf): the settings its start asked to learn
 *  with (its launch's), else its revision's definition's; undefined when neither can be read. */
async function learningOfRun(store: Store, runId: string): Promise<unknown> {
  try {
    const run = await store.runs.get(runId);
    if (!run) return undefined;
    // A launch that can't be read (none kept, or a store that keeps none) is no settings: the revision's are read.
    const launch = await Promise.resolve().then(() => store.runs.launch(runId)).then((one) => readLaunchBody(one.body), () => undefined);
    if (launch?.learning?.settings) return runLearningOf(launch, undefined);
    const revision = await store.agents.revision(run.revisionId);
    return runLearningOf(launch, revision?.body);
  } catch {
    return undefined;
  }
}

/** The loop's numbers (learning-setting.ts loopOf) of the revision run `runId` runs: its definition's `learning`. */
async function loopOfRun(store: Store, runId: string) {
  return loopOf(await learningOfRun(store, runId));
}

/** A rewritten workflow.json's text: indented as JSON.stringify indents when that fits CAPS.file, else on one line (the
 *  checks measure it without the host's marker, check.ts unmarkedBytes: the draft's own bytes on one line). */
const workflowText = (doc: unknown): string => {
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  return Buffer.byteLength(text) <= CAPS.file ? text : `${JSON.stringify(doc)}\n`;
};

/** The digest of the failed-draft record run `runId`'s compile keeps (recordDraftFailed): one per `(runId, round)`
 *  (round 1 keeps the unrounded digest for existing records; a reopened run's later round namespaces by round so it
 *  neither collides with round 1's record nor is ignored as round 1's stop proposal in reviseAskedOf). */
export const draftFailedDigest = (runId: string, round = 1): string => createHash("sha256").update(round > 1 ? `draft-failed\n${runId}\n${round}` : `draft-failed\n${runId}`).digest("hex").slice(0, 16);

/** Compile once: run `runId`'s compile turn whose drafts all failed their checks is the compile's attempt, kept as a
 *  promotion record of the shape a check's stop has (runner/promotion.ts stopUnchecked): a hold with nothing checked,
 *  its reason (DRAFT_FAILED) naming the failed checks. A first compile's earns the one recompile, as a check's hold
 *  does (the agent's next due run compiles once more: learn/compile.ts newCompileAttempt); a recompile's (a revision of
 *  a held workflow, or a new one after a first compile's failed drafts) stops (compileStoppedOf, heldNamesOf): nothing
 *  compiles it again. A revision of a connected agent's hold on give-backs is no recompile (runner/promotion.ts
 *  reviseAttemptOf). One record per `(runId, round)` (its digest is the round's, and the record is the run's: its purge
 *  takes it, and one written after that purge writes nothing), written once: a claim that ends the round again writes none. */
export async function recordDraftFailed(deps: Pick<LearningEndDeps, "store" | "log">, input: { runId: string; agentId: string; compile: CompileAsk; workflow: string; errors: readonly string[]; round?: number }): Promise<void> {
  try {
    const records = await promotionsOf(deps.store.learning, input.agentId);
    const attempt = input.compile.mode === "revise" ? reviseAttemptOf(records, input.compile.held) : newCompileAttempt(records);
    const { compile_after, agree_min, alone_min } = await loopOfRun(deps.store, input.runId);
    const workflow = input.compile.mode === "revise" ? input.compile.workflow : input.workflow;
    const digest = draftFailedDigest(input.runId, input.round ?? 1);
    const failed = input.errors.join("; ").slice(0, CHECK_TEXT_MAX) || "no draft passed";
    const reason = `${DRAFT_FAILED}: ${failed}. ${attempt === 2 ? `It was the recompile, so it stops: ${STOP_RESTARTS}` : "It is not promoted; the next due run compiles it once more"}`;
    const check = { compile_after, agree_min, alone_min, attempt, n: 0, agreed: 0, alone: 0, agent_agreed: 0, of: [], ...(attempt === 2 ? { stopped: true as const } : {}) };
    const kept = await recordPromotion(deps.store.learning, input.agentId, { workflow, digest, at: new Date().toISOString(), decided: "hold", reason, check }, (was) => was === undefined, { anyDigest: true, runId: input.runId });
    if (kept.won) deps.log?.(`learning: run ${input.runId}: the compile of ${workflow} failed its checks (attempt ${attempt}${attempt === 2 ? ", stopped" : ""})`);
  } catch (error) {
    deps.log?.(`learning: run ${input.runId}: the compile's failed drafts were not recorded: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The most tool calls of one run a trace keeps, and the most of a call's input or a message it holds, in characters. */
const TRACE_CALLS = 20;
const TRACE_TEXT = 600;

/** One earlier run as the compile turn reads it (learn/compile.ts CompileTrace), from its timeline (traceFrom). */
export async function traceOf(store: Store, runId: string, refuse: readonly string[]): Promise<CompileTrace> {
  if (await holdsPlace(store, runId)) throw new Error("the run holds where a person is");
  const [timeline, commands, entries, submissions] = await Promise.all([runTimeline(store, runId, BACKGROUND_CONTEXT, { settled: false }), store.commands(runId, 0), runEntries(store, runId, BACKGROUND_CONTEXT), journalSubmissions(store.readJournal(runId), BACKGROUND_CONTEXT)]);
  return traceFrom(timeline, refuse, messagesOf(commands), requestsOf(entries, submissions));
}

/** A run's trace from its timeline rows, the end-of-run turn's (LEARNING_LABEL) left out: its first message (the
 *  person's, or a trigger's firing: what it was asked), each tool call its job made at the top level, its answer, and
 *  each message the person sent after the first (`user_message`: their feedback), never a subagent's task prompt or the server's words (an
 *  approval's resume, which can carry a call's result, a raised cap's follow-up, a hand-back), a trigger's or a grade's
 *  (its feedback round is no turn of the job's: withoutFeedbackRounds); every text cut of `refuse` and every secret's
 *  shape. A person's message is read as ownerWords reads it (`taken`, messagesOf over the run's commands): its `said`
 *  when sent with one, else its whole text; one sent with `learn: false` is left out. */
export function traceFrom(timeline: readonly TimelineEvent[], refuse: readonly string[], taken: readonly TakenMessage[] = [], requests: ReadonlyMap<string, string> = new Map()): CompileTrace {
  // A person's own command (isPersonShellRow) is no call the job made: never the compile turn's to learn from.
  const rows = withoutFeedbackRounds(timeline).filter((row) => row.agent_label !== LEARNING_LABEL && !isPersonShellRow(row));
  const shown = { text: (text: string) => redactSecrets(text, refuse, Number.POSITIVE_INFINITY).replace(/\s+/g, " ").trim() };
  const cut = (text: string | null | undefined) => excerptShown(String(text ?? ""), shown, TRACE_TEXT);
  // A subagent's rows (parent_tool_use_id, its spawning call) are its own: its task prompt is the model's, never the
  // person's, and its answer, however late it came, is never the run's.
  const messages = rows.filter((row) => !row.parent_tool_use_id && isMessageRow(row));
  const failed = new Set(rows.filter((row) => row.kind === "tool_result" && row.tool_status === "failed").map((row) => row.tool_use_id));
  const models = modelsOwn(rows);
  const calls = rows.filter((row) => row.kind === "tool_use" && models(row)).slice(0, TRACE_CALLS).map((row) => ({ tool: cut(row.tool_name), input: cut(row.tool_input_preview), ...(failed.has(row.tool_use_id) ? { failed: true as const } : {}) }));
  const answer = rootAnswerRow(rows)?.text;
  const first = messages[0];
  const words = personWords(messages.slice(1), taken, requests);
  return { input: first ? cut(first.text ?? first.summary) : "", calls, answer: cut(answer), feedback: messages.slice(1).filter((row) => row.kind === "user_message" && words.get(row) !== null).map((row) => cut(words.get(row))) };
}

/** Whether a correction merged into agent `agentId`'s learning after `since`: a time (ms), or a save (`seed`, a run's
 *  start: null, the empty seed before any save), or a save's `version`, which finds its place in the saves' order also
 *  once a purge hid that save (0: before any save). A correction is a run's or a person's save that changed
 *  corrections.md, read newest first, a page of CORRECTED_SAVES at a time, until a save at or before `since` (that save
 *  itself). */
export async function correctedSince(store: Pick<Store, "learning">, agentId: string, since: number | { readonly seed: string | null } | { readonly version: number }): Promise<boolean> {
  const reached = (save: { readonly at: number; readonly id: string; readonly version: number }) =>
    typeof since === "number" ? save.at <= since : "version" in since ? save.version <= since.version : save.id === since.seed;
  for (let before: number | undefined; ;) {
    const { saves, more } = await store.learning.saves(agentId, { limit: CORRECTED_SAVES, ...(before !== undefined ? { before } : {}) });
    for (const save of saves) {
      if (reached(save)) return false;
      if (!("host" in save.by) && save.files.includes(CORRECTIONS_FILE)) return true;
    }
    if (!more || !saves.length) return false;
    before = saves.at(-1)!.version;
  }
}

/** The compile record a run's kept learning holds (learn/compile.ts CompiledRecord): the workflow it drafted, and the
 *  digest of the held revision it revised. */
const compiledOf = (kept: LearningProposal | undefined) => (kept?.proposal as { compiled?: { workflow?: unknown; held?: unknown } } | null | undefined)?.compiled;

/** Whether hold `held` was asked its one revise since `from` (the hold's time, or the stop a restart counts from): a run
 *  whose kept learning since names the held digest as the one it revised, whatever came of it. A draft that failed since,
 *  not stopped (only a revise of a connected agent's hold on give-backs: reviseAttemptOf), asks once more: counted from
 *  it, its own run's kept learning (written after its record, at the run's end) not counted. Likewise, when restarting
 *  from a failed-draft stop (`from === stop.at`), that stop run's own kept learning (written milliseconds after its stop
 *  record, at the run's end) is excluded so it never deadlocks the restart with `revise_asked`. Undefined when the agent's
 *  kept learning can't be read. */
async function reviseAskedOf(store: Pick<Store, "learning">, agentId: string, records: readonly PromotionRecord[], held: PromotionRecord, from: string): Promise<boolean | undefined> {
  const failed = records.findLast((one) => one.workflow === held.workflow && draftFailedOf(one) && !one.check?.stopped && !(one.at < from));
  const stopped = records.findLast((one) => one.workflow === held.workflow && draftFailedOf(one) && Boolean(one.check?.stopped) && one.at === from);
  const since = Date.parse(failed?.at ?? from);
  const kept = await store.learning.proposals(agentId, { limit: HELD_ASKED_READ }).catch(() => undefined);
  if (!kept) return undefined;
  const ownProposalOf = async (rec: PromotionRecord | undefined): Promise<{ runId: string; round: number } | "unreadable" | undefined> => {
    if (!rec) return undefined;
    const at = Date.parse(rec.at);
    const matching = kept.filter((one) => !(one.createdAt < at) && compiledOf(one)?.workflow === held.workflow && compiledOf(one)?.held === held.digest);
    const exact = matching.find((one) => draftFailedDigest(one.runId, one.round) === rec.digest);
    if (exact) return { runId: exact.runId, round: exact.round };
    // Legacy pre-round-namespacing failed-draft records used draftFailedDigest(runId) for round 2+ too: exclude only
    // the earliest matching proposal of that run at/after the record, and only if no earlier round of that run already
    // produced the stop proposal outside the HELD_ASKED_READ window (so a reopened follow-up round still counts as asked).
    let legacy: { runId: string; round: number } | undefined;
    for (const one of matching) {
      if (draftFailedDigest(one.runId) !== rec.digest) continue;
      if (!legacy || one.round < legacy.round) legacy = { runId: one.runId, round: one.round };
    }
    if (!legacy) return undefined;
    for (let r = 1; r < legacy.round; r++) {
      let prior: LearningProposal | undefined;
      try {
        prior = await store.learning.proposal(legacy.runId, r);
      } catch {
        return "unreadable";
      }
      if (prior && !(prior.createdAt < at) && compiledOf(prior)?.workflow === held.workflow && compiledOf(prior)?.held === held.digest) return undefined;
    }
    return legacy;
  };
  const checked = await Promise.all([ownProposalOf(failed), ownProposalOf(stopped)]);
  if (checked.includes("unreadable")) return undefined;
  const ignored = checked.filter((one): one is { runId: string; round: number } => typeof one === "object" && one !== undefined);
  return kept.some((one) => !(one.createdAt < since) && compiledOf(one)?.workflow === held.workflow && compiledOf(one)?.held === held.digest && !ignored.some((skip) => skip.runId === one.runId && skip.round === one.round));
}

/** The revision of main a revise is asked of for a run of this job (compileAskOf): of `active` (main's active workflows
 *  a revise may be asked of, name and text as read), the one that takes the run's input (workflow-first.ts fits; a
 *  connected agent's run, its task: sdkTakes, as its start reserves a check), with its digest. Undefined when none or
 *  more than one does. A correction's words read the same one (correctionAppliesOf). */
function revisedFor(active: readonly { readonly name: string; readonly workflow: string }[], job: { readonly input?: unknown; readonly sdkTask?: string }, resolve: Parameters<typeof fits>[2]): { name: string; workflow: string; digest: string } | undefined {
  const fitting = active.filter((one) => (job.sdkTask !== undefined ? sdkTakes(one as never, job.sdkTask, resolve) : fits(one as never, job.input, resolve)));
  const [one] = fitting;
  return fitting.length === 1 && one ? { name: one.name, workflow: one.workflow, digest: workflowDigest(one) } : undefined;
}

/** When a correction merged now reaches the answers of a run of this job (`launch`'s input), as the person who made it
 *  is told (learning-words.ts said.correctionApplies). It reads what a claim of such a run would serve first, read alone
 *  (runner/promotion.ts servingChoiceOf: the claim's own selection, a champion held since standing as the champion,
 *  over the workflows at main as a claim lays them, `refuse` the secrets a lay cuts), and main's revision that takes
 *  the input (revisedFor, the one compileAskOf revises). `now` when this round kept a draft (`compiled: "kept"`, a new
 *  workflow or a revision, its compile told the correction), and the agent answers until that draft's check passes; or
 *  when the agent answers the job from the next run on and no revise comes: none serves it (none fits, more than one
 *  fits, the champion does not take the input), or only a champion serves it in place of main's revision that does not
 *  take the input (the next claim holds it, runner/promotion.ts holdCorrected, but a revise rewrites main's revision
 *  alone). `after_revise` when main's revision is the promoted one that serves (holdCorrected holds it at the next claim
 *  of a run it fits, and that run's end asks its revise), or is held with its one revise still to ask, promoted before
 *  or never (held at its first check). `waits` when it will not be revised for it on its own: this round asked its
 *  revise and kept none (`compiled: "revise_unkept"`), its hold's one revise was asked since (reviseAskedOf), or it is
 *  not checked yet or still in its check, so its promotion comes after the correction and holds nothing. Undefined when
 *  main or the records can't be read. */
export async function correctionAppliesOf(deps: Pick<LearningEndDeps, "store">, input: { agentId: string; launch: RunLaunch; refuse: readonly string[]; compiled?: "kept" | "revise_unkept" }): Promise<CorrectionApplies | undefined> {
  if (input.compiled === "kept") return "now";
  if (input.compiled === "revise_unkept") return "waits";
  try {
    const records = await promotionsOf(deps.store.learning, input.agentId);
    const shown = secretsShown(input.refuse);
    const { choice, laid } = await servingChoiceOf({ store: deps.store, agentId: input.agentId, shown: async () => shown }, records, input.launch);
    if (!choice.serve && choice.reason !== "not_promoted") return "now";
    const { resolveSchemaForWorkflow } = await import("@parcha/agentrun-dsl");
    const revised = revisedFor(laid, { input: input.launch.input }, resolveSchemaForWorkflow as never);
    if (!revised) return "now";
    const served = choice.serve ? promotionOf(records, choice.serve.name, choice.serve.digest) : undefined;
    if (served?.decided === "promote" && served.workflow === revised.name && served.digest === revised.digest) return "after_revise";
    const record = promotionOf(records, revised.name, revised.digest);
    if (record?.decided !== "hold") return "waits";
    // A stop restarts on a correction merged after it (compileAskOf restartsAfter), this one: its revise counts from it.
    const asked = await reviseAskedOf(deps.store, input.agentId, records, record, stopsOf(records).get(revised.name)?.at ?? record.at);
    return asked === undefined ? undefined : asked ? "waits" : "after_revise";
  } catch {
    return undefined;
  }
}

/** The compile turn's facts for run `runId` of agent `agentId` (learn/compile.ts): a revision of the learned workflow
 *  that fits the run's input and whose promotion holds it at main's digest (runner/promotion.ts: its one check on the
 *  agent's own runs fell under the bar; its champion served the run, or the agent did by hand), its text as main holds
 *  it, with the check's numbers and the inputs it disagreed on, once per hold (none when any run since the hold was asked
 *  its revise, read from the agent's kept learning; a stopped check's none, until new evidence after the stop restarts it; a connected agent's hold on give-backs only once it
 *  is due, as a first compile is, on its runs since the hold); else, when the job is due (compileDue: the run
 *  completed, the agent has no learned workflow active or waiting, and it has its definition's compile_after completed
 *  agent runs), a new one, compiled once: one more after a first compile whose drafts all failed their checks, and none
 *  after a recompile's (recordDraftFailed). A draft that passes is on main at once (a learned workflow then), so nothing
 *  waits on it. Nothing else asks one: a hand-back, a wrong grade of a served answer and the money rule's stop are single
 *  runs, which the hold reads among many. Either way the traces of the agent's last COMPILE_TRACES completed runs before
 *  this one, the tools a call node may run (draftTools) with what each takes and gives, its decision providers, the
 *  run's input (`input`, its fields for the workflow's input schema), the agent's output schema when it has one (its
 *  final output's shape) and the DSL's language with this host's addendum. An SDK run's compile, asked outside its
 *  session, also carries the owner's standing corrections it was laid with (`corrections`, its # Learned section), as an
 *  in-session compile reads them in its session; its held workflow is the one its task fits (`sdkTask`: sdkTakes, as its
 *  start reserves a check). Every compile carries the correction its round takes (`correction`, a grade's words, say:
 *  checked already) as their next line, since no session was laid with it. Undefined when it compiles nothing, or when
 *  the folder can't be read, each said through `skipped` (learning.ts CompileSkip: not due and why, refused, errored). */
export async function compileAskOf(deps: LearningEndDeps, input: { runId: string; agentId: string; outcome: "completed" | "failed"; refuse: readonly string[]; round?: number; input?: unknown; caller?: string; sdkTask?: string; seedWorkflows?: number; corrections?: string; correction?: string; skipped?: (why: CompileSkip) => void }): Promise<CompileAsk | undefined> {
  const { agentId, caller } = input;
  const skip = (why: CompileSkip): undefined => void input.skipped?.(why);
  // Every run it reads is one started for the same caller as this one (run-caller.ts): its traces, the runs it counts
  // and the disagreements a revise is told. A run no caller started reads none, and compiles nothing.
  if (caller === undefined) {
    deps.log?.(`learning: run ${input.runId}: no workflow is compiled: the run names no caller, so no earlier run is its own`);
    return skip({ outcome: "not_due", reason: "no_caller" });
  }
  // A revision is asked only of a workflow its promotion holds, once per hold. The workflows whose newest revision other
  // than their champion (learn/promote.ts championOf: it serves while that one is held) is held: the run's own may be one.
  const records: PromotionRecord[] = await promotionsOf(deps.store.learning, agentId).catch(() => []);
  const heldNames = heldNamesOf(records);
  // The loop's numbers on the agent's definition (the revision this run runs): the first compile (its first draft) waits
  // for draft_after completed agent runs, the ending one counted; a stop's restart and a give-back hold's revise wait for
  // serve_after (compileAfter here: the check's window, learning-setting.ts loopOf), new evidence enough for a check.
  // draft_after is never past serve_after, so the serve_after runs read below hold the draft_after ones.
  const setting = await learningOfRun(deps.store, input.runId);
  const { compile_after: compileAfter } = loopOf(setting);
  const draftAfter = draftAfterOf(setting);
  // The agent's latest runs, newest first: those after the ending one in the list started before it, and after its
  // learning's reset (sinceReset): a run before the reset is never a compile's trace. None on a named disk: it learns
  // nothing (learn/learning-of.ts).
  const listed = await deps.store.runs.list({ agentId, disk: null, caller, limit: Math.max(200, 2 * compileAfter) });
  const at = listed.findIndex((run) => run.id === input.runId);
  const since = await sinceReset(deps.store, agentId);
  const earlier = (at < 0 ? listed : listed.slice(at + 1)).filter((run) => run.agentId === agentId && since(run));
  const done = earlier.filter(completedRun);
  const own = await lastOwnRuns(deps.store, agentId, compileAfter, input.runId, caller);
  // Due on the agent's own completed runs, the ending one counted.
  const ending = input.outcome === "completed" ? 1 : 0;
  const dueWith = (workflows: number) => compileDue({ completed: ending === 1, runs: own.length + ending, workflows, compileAfter: draftAfter });
  // Why a run not due by `workflows` is not (compileDue's three facts), or a stopped compile.
  const notDue = (workflows: number): CompileSkip =>
    stopped ? { outcome: "not_due", reason: "stopped" } : ending === 0 ? { outcome: "not_due", reason: "run_failed" } : workflows > 0 ? { outcome: "not_due", reason: "has_workflow" } : { outcome: "not_due", reason: "runs", runs: own.length + ending, compile_after: draftAfter };
  // A stop restarts on new evidence after it: compile_after own completed runs started after it (the ending one counted),
  // or a correction merged after it (correctedSince). The restart is a first compile again: its revise (or a new compile)
  // is attempt 1 (runner/promotion.ts reviseAttemptOf, newCompileAttempt), its one recompile attempt 2, which stops
  // again; only evidence newer than that stop restarts it once more.
  const restartsAfter = async (stop: PromotionRecord): Promise<boolean> => {
    const stopAt = Date.parse(stop.at);
    const after = (run: { readonly startedAt: number } | undefined) => run !== undefined && run.startedAt > stopAt;
    if (own.filter(after).length + (after(listed[at]) ? ending : 0) >= compileAfter) return true;
    return correctedSince(deps.store, agentId, stopAt).catch(() => false);
  };
  const stops = stopsOf(records);
  const restarted = new Set<string>();
  for (const [name, stop] of stops) if (await restartsAfter(stop)) restarted.add(name);
  for (const name of restarted) heldNames.add(name);
  // A stopped revision is revised on its restart, and once more for that restart's one recompile: its workflow's newest
  // record then that restart's failed draft (newer than the stop, not stopped), which only a restart writes.
  const restarting = (name: string, stop: PromotionRecord): boolean => {
    if (restarted.has(name)) return true;
    const newest = records.findLast((one) => one.workflow === name);
    return newest !== undefined && newest !== stop && draftFailedOf(newest) && !stoppedRecord(newest) && !(newest.at < stop.at);
  };
  // Compile once: a recompile whose drafts failed their checks stopped the agent's new compiles (recordDraftFailed), until
  // it restarts.
  const stopped = compileStoppedOf(records) && !restarted.has(records.at(-1)!.workflow);
  // First by what the run started from (the workflows it was offered): a run not due by them opens no folder, unless one
  // of its workflows is held. Main is read below for the turn itself, and decides again.
  if (!heldNames.size && (stopped || !dueWith(input.seedWorkflows ?? 0))) return skip(notDue(input.seedWorkflows ?? 0));
  // A workflow the launch hook's host withheld from this run, at any of its claims (runner/learning-served.ts, read back
  // from the run's learningLaid entries, which its runner reads as the run's own process wrote them), is never asked its
  // revise here: its text would reach the run's model at its end. When the entries can't be read, nothing is asked.
  let withheld: ReadonlySet<string> = new Set();
  if (heldNames.size) {
    try {
      withheld = withheldWorkflowsOf(await runEntries(deps.store, input.runId, BACKGROUND_CONTEXT));
    } catch {
      return skip({ outcome: "errored", reason: "what the launch hook's host withheld from the run could not be read" });
    }
  }
  const dsl = await import("@parcha/agentrun-dsl");
  // Every text the turn is told passes the check a run's start makes (learning.ts holdsSecret, as chooseWorkflows reads a
  // learned workflow) over what the run must never learn (`refuse`): one that holds a secret is left out whole, never sent
  // cut, and logged by name and count only. A workflow the start left out is never revised from its text either.
  const shown = secretsShown(input.refuse);
  const holds = (value: unknown) => holdsSecret(typeof value === "string" ? value : (JSON.stringify(value) ?? ""), shown);
  const leftOut = { workflows: new Set<string>(), traces: 0, input: false };
  const learning = learningOf(deps.store, input.agentId);
  // `main`: the save the read is at, which `current` was read from.
  let read: { workflows: number; current?: string; description?: string; held?: PromotionRecord; main?: string };
  // Whether the held workflow a revise would be asked of was withheld by a claim's host (`withheld`).
  let withheldAtClaim = false;
  const sdk = input.sdkTask === undefined ? undefined : deps.sdkCompile;
  const pinned = sdk && sdkTraceRuns(sdk);
  if (input.sdkTask !== undefined && (sdk?.claim.runId !== input.runId || pinned === null))
    return skip({ outcome: "errored", reason: "the original compile sources could not be read" });
  const baseSave = sdk?.inbox.compile_base;
  try {
    const readFrom = async ({ view, text: textAt }: LearningRead) => {
      const workflows = (view?.workflows ?? []).filter(({ status }) => status === "active" || status === "pending");
      const textOf = async (name: string) => {
        const file = workflows.find((one) => one.name === name)?.files.find(({ path }) => path.endsWith("/workflow.json"));
        const text = file ? textAt(file.path) : undefined;
        if (text === undefined || !(holds(name) || holds(text))) return text;
        leftOut.workflows.add(shown.name(name));
        return undefined;
      };
      let current: string | undefined;
      let description: string | undefined;
      let held: PromotionRecord | undefined;
      if (heldNames.size) {
        // The one held active workflow that fits the run's input (revisedFor: the one workflow-first would serve; an SDK
        // run's, the one its task fits as its start reserves a check), held at main's digest.
        const active: { name: string; workflow: string }[] = [];
        for (const one of workflows) if (one.status === "active" && heldNames.has(one.name)) { const text = await textOf(one.name); if (text !== undefined) active.push({ name: one.name, workflow: text }); }
        const fitting = revisedFor(active, input, dsl.resolveSchemaForWorkflow as never);
        const record = fitting ? promotionOf(records, fitting.name, fitting.digest) : undefined;
        const revisable = fitting !== undefined && record?.decided === "hold" && (!stoppedRecord(record) || restarting(fitting.name, record));
        if (revisable && !withheld.has(fitting.name)) [held, current, description] = [record, fitting.workflow, workflows.find((one) => one.name === fitting.name)?.description ?? ""];
        // One a claim's host withheld would have been revised: its compile is refused, said so.
        else if (revisable) withheldAtClaim = true;
      }
      return { workflows: workflows.length, ...(current !== undefined ? { current, description } : {}), ...(held ? { held } : {}), ...(view?.main ? { main: view.main } : {}) };
    };
    // A round that merged already (a crash between its save and its end): the newest save holds its own merge, so the
    // turn is decided again as that merge read it (the save before it), and the replayed answer lands on the merge it
    // made (learn/commit.ts learningCommit: a round merges once), never a drop that leaves its save unrecorded.
    const own = await runMergeOf(learning, input.runId, input.round);
    const before = baseSave ? await readAt(learning, baseSave)
      : own ? (own.parent ? await readAt(learning, own.parent) : readOf(undefined)) : undefined;
    if (baseSave && !before) return skip({ outcome: "errored", reason: "the original revision could not be read" });
    read = before ? await readFrom(before) : await readLearning(learning, readFrom);
  } catch (error) {
    return skip({ outcome: "errored", reason: `the agent's learning could not be read: ${error instanceof Error ? error.message : String(error)}` });
  }
  // What it left out, by name and count: said once the facts are gathered, or now when it asks nothing.
  const sayLeftOut = () => {
    const parts = [...[...leftOut.workflows].map((name) => `workflow \`${name}\``), ...(leftOut.traces ? [`${leftOut.traces} earlier run${leftOut.traces === 1 ? "" : "s"}`] : []), ...(leftOut.input ? ["the run's input"] : [])];
    if (parts.length) deps.log?.(`learning: run ${input.runId}: the compile turn left out what holds a secret: ${parts.join(", ")}`);
  };
  let held: HeldAsk | undefined;
  let hookWithheld = false;
  if (read.held) {
    // A give-back hold revises at a first compile's cadence: compile_after own completed runs started after the hold (the turn that wrote it is not one).
    const heldAt = Date.parse(read.held.at);
    const after = (run: { readonly startedAt: number } | undefined) => run !== undefined && run.startedAt > heldAt;
    const sinceHold = own.filter(after).length + (after(listed[at]) ? ending : 0);
    if (heldOnGiveBacks(read.held.check) && !(ending === 1 && sinceHold >= compileAfter)) return sayLeftOut(), skip(ending === 0 ? { outcome: "not_due", reason: "run_failed" } : { outcome: "not_due", reason: "runs", runs: sinceHold, compile_after: compileAfter });
    // Once per hold: a run since it that was asked this hold's revise (its compile record names the held digest) asked
    // already, whatever came of it (its revision is on its way to a replay, or its draft failed its checks), however many
    // runs ago. A new compile asked before the hold (in flight as it was decided) that drafted the same workflow and ended
    // after it is no revise. Read from the agent's kept learning since the hold, never a window of its last runs; one that
    // can't be read asks nothing. A draft that failed since, not stopped (only a revise of a connected agent's hold on
    // give-backs: reviseAttemptOf), asks once more: counted from it, its own run's kept learning (written after its record,
    // at the run's end) not counted.
    // A restarted stop counts from that stop (its restart's revise is asked once), not from the hold it stopped.
    const from = restarted.has(read.held.workflow) ? stops.get(read.held.workflow)!.at : read.held.at;
    const asked = await reviseAskedOf(deps.store, agentId, records, read.held, from);
    if (asked !== false) return sayLeftOut(), skip(asked ? { outcome: "not_due", reason: "revise_asked" } : { outcome: "errored", reason: "the agent's kept learning could not be read" });
    const { workflow, digest, reason, check, audit } = read.held;
    // A check's or an audit's disagreements are the agent's own inputs and answers: only those of runs started for this
    // run's caller (sameCallerRuns; the held revision serves every caller, and its check or audit may have read another's),
    // each cut of the run's secrets as a trace is (traceFrom).
    // An audit's row is by the run its workflow served (`served`; `run` is its shadow).
    const mine = await sameCallerRuns(deps.store, caller, [...(check?.disagreements ?? []).map((one) => one.run), ...(audit?.disagreements ?? []).map((one) => one.served)]);
    const cut = (text: string) => redactSecrets(text, input.refuse, Number.POSITIVE_INFINITY);
    const checked = check ? { ...check, ...(check.disagreements ? { disagreements: check.disagreements.filter((one) => mine.has(one.run)).map((one) => ({ ...one, input: cut(one.input), agent: one.agent === null ? null : cut(one.agent), ...(one.draft !== undefined ? { draft: cut(one.draft) } : {}), ...(one.escalated !== undefined ? { escalated: cut(one.escalated) } : {}) })) } : {}) } : undefined;
    const audited = audit ? { ...audit, disagreements: audit.disagreements.filter((one) => mine.has(one.served)).map((one) => ({ ...one, input: cut(one.input), agent: one.agent === null ? null : cut(one.agent), draft: one.draft === null ? null : cut(one.draft) })) } : undefined;
    // Main's held text is what the turn shows the run's model, and no claim of the run asked the launch hook's host about it
    // (a claim asks about what the run's tool runs: a champion's text in its place, nothing for a workflow with no
    // champion). It is put to the host first (runner/learning-served.ts revisionWithheld): not kept, or the run's row
    // unread, its revise is not asked, as for a workflow a claim withheld. A server whose host judges nothing asks nothing.
    const run = await deps.store.runs.get(input.runId).catch(() => undefined);
    const why = run ? await revisionWithheld(deps.served ?? servedCheckOf(deps.store.settings, deps.data), { agentId, runId: input.runId, labels: run.labels ?? {} }, { name: workflow, description: read.description ?? "", workflow: read.current! }) : "unjudged";
    if (why === undefined) held = { workflow, digest, reason, ...(checked ? { check: checked } : {}), ...(audited ? { audit: audited } : {}) };
    else {
      hookWithheld = true;
      deps.log?.(`learning: run ${input.runId}: workflow \`${shown.name(workflow)}\` is not asked its revise: the launch hook's host did not keep its held text (${why})`);
    }
  }
  // A revise the host did not keep asks nothing else: refused, said so.
  if (!held && (stopped || !dueWith(read.workflows))) return sayLeftOut(), skip(hookWithheld || withheldAtClaim ? { outcome: "refused", reason: "hook_withheld" } : notDue(read.workflows));
  // Its input and its trace are in the ask: a run that holds a person's place is never compiled, nor read by another's (traceOf).
  if (await holdsPlace(deps.store, input.runId)) return sayLeftOut(), skip({ outcome: "not_due" });
  const { tools, decisions, outputSchema, workflowAdapters, described: sdkCatalog, start } = await draftTools(deps, input.runId);
  // SDK checks collect future native turns instead of replaying these runs.
  if (!sdk && (!start || !await hasDraftEvidence(deps.store, start, {
    agentId, runId: input.runId, caller, tools, window: compileAfter, ...(held ? { held: held.workflow } : {}),
  }, records))) return sayLeftOut(), skip({ outcome: "not_due", reason: "no_action" });
  // An earlier run's trace is cut of each value it held (traceFrom); one that still holds a secret (a value in a call's
  // input spelled in JSON escapes, a shape the cut does not take) is left out whole.
  const recent = pinned ?? (await learnedRuns(deps.store, done, COMPILE_TRACES)).reverse().map(run => run.id);
  const traceRuns: string[] = [];
  const traces: CompileTrace[] = [];
  const selected = await Promise.all(recent.map(id => traceOf(deps.store, id, input.refuse).catch(() => undefined)));
  for (const [index, trace] of selected.entries()) {
    if (!trace) {
      if (sdk) return skip({ outcome: "errored", reason: "a compile trace could not be read" });
      continue;
    }
    if (holds(trace)) { leftOut.traces += 1; continue; }
    traceRuns.push(recent[index]!);
    traces.push(trace);
  }
  if (pinned && traces.length !== pinned.length) return skip({ outcome: "errored", reason: "the original compile traces could not be read" });
  const allowed = draftDecisionProviders(decisions);
  const judges = workflowAdapters !== undefined ? workflowAdapters.includes("runJudge") : allowed.length > 0;
  const described = sdkCatalog ?? await describedOf(tools, deps.store, input.runId);
  const object = input.input !== null && typeof input.input === "object" && !Array.isArray(input.input);
  leftOut.input = object && holds(input.input);
  const fields = object && !leftOut.input ? { input: input.input as Record<string, unknown> } : {};
  // An SDK compile is one request outside the run's session: it carries the corrections the session was laid with. Every
  // compile carries the correction its round takes, as corrections.md will keep it, after them: no session was laid
  // with that one.
  const bridge = workflowAdapters !== undefined ? { workflowAdapters } : {};
  const laid = workflowAdapters !== undefined ? input.corrections?.trim() ?? "" : "";
  const taken = input.correction !== undefined ? correctionLine(input.correction).trim() : "";
  const known = [laid, taken].filter(Boolean).join("\n");
  const corrections = known ? { corrections: known } : {};
  const base = { ...bridge, ...corrections, reference: compileReference(dsl, { tools, judges, ...bridge }), traces, tools, described, judges, ...fields, ...(outputSchema !== undefined ? { outputSchema } : {}) };
  // A revision is of main's text as read here, whatever the run started from: that commit is its conflict base (`base`).
  // A first draft of an agent that drafts early is offered to it as a tool until its check passes (DRAFT_LINE).
  const ask: CompileAsk = !held ? { mode: "new", ...(draftsEarly(setting) ? { draft: true as const } : {}), ...base } : { mode: "revise", workflow: held.workflow, current: read.current!, ...(read.main ? { base: read.main } : {}), held, ...base };
  sayLeftOut();
  // Last, the prompt itself, whatever it is told now or later (a tool's description, the agent's output schema): one that
  // still holds a secret asks nothing.
  if (holds(compilePrompt(ask))) {
    deps.log?.(`learning: run ${input.runId}: the compile turn asked nothing: its prompt holds a secret`);
    return skip({ outcome: "refused", reason: "secret_in_prompt" });
  }
  if (sdk) {
    const reason = await pinSdkSources(deps.store, sdk, traceRuns, held ? {
      name: held.workflow, agent: agentId, save: read.main!,
      // Include the whole check even when its disagreements were filtered for this caller.
      rows: [...(read.held?.check?.of ?? []), ...(read.held?.check?.turns?.of ?? []),
        ...(read.held?.check?.disagreements ?? []).map(one => one.run)],
    } : undefined);
    if (reason) return skip({ outcome: "errored", reason: excerptShown(reason, shown, CHECK_TEXT_MAX) });
  }
  return ask;
}

/** Of runs `ids`, those whose launch names `caller` (run-caller.ts): what a compile may be told of a check's or an audit's
 *  rows. A run whose launch can't be read, or that was given where a person is, is none of them. */
async function sameCallerRuns(store: Store, caller: string, ids: readonly string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)];
  const callers = await Promise.all(unique.map((id) => store.runs.launch(id).then((one) => readLaunchBody(one?.body)?.caller, () => undefined)));
  const held = await Promise.all(unique.map((id) => holdsPlace(store, id).catch(() => true)));
  return new Set(unique.filter((_, at) => callers[at] === caller && !held[at]));
}

/** The tools a workflow draft may name: the revision's own, as its run's gate reads them with the server's settings
 *  (from the store) and the agent's, or an SDK run's manifest (`manifest`, its prices with it); none for a workflow
 *  revision. */
async function draftTools(deps: LearningEndDeps, runId: string): Promise<{ start?: { revision: RevisionRow; launch: RunLaunch }; tools: string[]; gated: Record<string, string>; deniedBy: Record<string, "agent" | "server" | "default">; decisions?: DraftDecisions; outputSchema?: unknown; workflowAdapters?: readonly ("runNode" | "runJudge")[]; described?: { name: string; does: string }[]; manifest?: readonly SdkWorkflowTool[] }> {
  const run = await deps.store.runs.get(runId);
  const launch = run ? readLaunchBody((await deps.store.runs.launch(runId)).body) : undefined;
  const revision = run ? await deps.store.agents.revision(run.revisionId) : undefined;
  if (revision?.kind !== "agentic") return { tools: [], gated: {}, deniedBy: {} };
  const body = revision.body as { tools?: string[]; toolSettings?: unknown; approvals?: string; outputSchema?: unknown };
  // The agent's output schema, which a learned workflow's answer is served shaped to (answer-json.ts answerAsServed): the
  // compile turn is told it and a draft's dry run holds its answer to it.
  const shaped = body.outputSchema !== undefined ? { outputSchema: body.outputSchema } : {};
  if (launch?.sdk?.workflow_tools) {
    const catalog = sdkDraftTools(launch.sdk.workflow_tools);
    return { ...catalog, ...shaped, workflowAdapters: launch.sdk.workflow_adapters ?? [], manifest: launch.sdk.workflow_tools, described: sdkDescribed(launch.sdk.workflow_tools.filter(tool => catalog.tools.includes(tool.name))) };
  }
  const [{ learnedDraftTools }, { permissionFrom }, { loadToolSettings }, { expandMcpGrants }] = await Promise.all([import("../tools.js"), import("../tool-gate.js"), import("../tool-plane.js"), import("../mcp-gateway.js")]);
  // The server's settings from the one store, as the run's gate reads them: a stored row that does not read carries
  // SETTINGS_UNREAD, which permissionFrom honours (no ask is lifted over a deny the row may hold).
  const server = (await loadToolSettings(deps.store)).settings;
  const agent = (body.toolSettings ?? {}) as never;
  const approvals = body.approvals === "never" ? "never" : "ask";
  // `deniedBy`: where each deny was set (the agent's tool settings, the server's, a default), which a refused draft's
  // words name.
  const { tools, gated, deniedBy } = learnedDraftTools(expandMcpGrants(body.tools ?? [], (revision as { mcpPin?: McpPin | null }).mcpPin ?? undefined), (name) => permissionFrom(name, server as never, agent, approvals).permission, undefined, (name) => permissionFrom(name, server as never, agent, approvals).from, { mcp: true, approvers: await readApprovers(deps.store.settings) });
  // A draft's decision nodes (LS-07): the host's decision providers, each held to the gate by its bare id as the run's
  // gate holds it (tool-plane.ts DECISION_PROVIDER_KEYS); deny alone refuses one.
  const providers = await deps.decisionProviders?.();
  const start = launch ? { start: { revision, launch } } : {};
  if (!providers) return { tools, gated, deniedBy, ...shaped, ...start };
  const decided: Record<string, string> = {};
  const decisionDeniedBy: Record<string, "agent" | "server" | "default"> = {};
  for (const id of DECISION_PROVIDER_KEYS) {
    const { permission, from } = permissionFrom(id, server as never, agent, approvals);
    if (permission === "allow") continue;
    decided[id] = permission;
    if (permission === "deny") decisionDeniedBy[id] = from as "agent" | "server" | "default";
  }
  return { ...start, tools, gated, deniedBy, decisions: { providers: providers.providers, default: providers.default, gated: decided, deniedBy: decisionDeniedBy }, ...shaped };
}
