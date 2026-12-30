// A run's learning end, from the one store: what its end-of-run turn kept beside the run's end (learning_proposals:
// merged with the commit it wrote, or dropped with its reason), as runner/reflect-hook.ts writes it in the run's end
// commit. It gives the run's learning (learning.ts Learning) to the run's view, its whole learning, /v2/usage and /v2/stats:
// how it ended and why, in a person's words, what it merged and held for the owner's OK, what the checks left out, and
// what its compile turn cost. What the server keeps on a run before its end (its seed, its answer's time and costs) is
// the run's launch's and journal's, not this.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { compileKept, currentLearning, holdsForOk, type ItemStatus, type Learning, LEARNING_LABEL, LEARNING_REASONS, type Shown } from "../learning.js";
import { runLearningBody } from "../learning-routes.js";
import { learningStartOf, learningStartOfStored, readLaunchBody, type RunLaunch, seedFailed } from "../run-launch.js";
import { appliesKept, said, seedStopped } from "../learning-words.js";
import { type Impact, type ImpactLearning, learningImpact } from "../learning-run.js";
import { type Bill, type BillHold, COST_WINDOW, type CostReplay, type CostRun, type CostSummary, JOB_PATHS, noiseOff, RUN_PATHS, type RunPath, SERVED_PATHS, type WorkflowCall, workflowCallsIn } from "../learning-cost.js";
import { type Answered, answeredOf, figuresOf, type LedgerRead, type LedgerRow, ownCheck, record, type RevisionAt, roundsLooked, roundsSpentIn, type RunEnd, runEndOfLaunch, type RunFigures, type Shadow, shadowCostOf, type SpendRow, spendByRun, summarize, type Summarized } from "../learn/ledger.js";
import { learningChildrenOf } from "../learning-work.js";
import { COMPILE_AFTER_DEFAULT } from "../learning-setting.js";
import { modelsOwn, runPathOf } from "../runner/learning-end.js";
import { feedbackStatus } from "../runner/feedback-round.js";
import { costStopOf, FIRST_REASONS, type FirstReason, meanOf, PAST_RUNS, type PastRuns, pathMetrics, servedAnswerOf, servedAnswerStands, servedOf, workflowCostsOf } from "../runner/workflow-first.js";
import { workflowCallsOf } from "../runner/workflow-calls.js";
import { CORRECTIONS_ITEM, type Withheld, withheldOf } from "../runner/learning-served.js";
import { type Reflect, reflects } from "../reflect-range.js";
import { correctionCount } from "../learn/corrections.js";
import type { RunRow } from "../agent-rows.js";
import { type EntryLike, isMessageRow, type TimelineEvent } from "../timeline/index.js";
import { inLogOrder, runEntries, runReflect, runTimeline, SERVED_JOURNAL, withoutFeedbackRounds } from "./journal.js";
import { journalRecords } from "../runner/journal-reader.js";
import { FINAL_STATES, type PurgeKept, StoreLaunchMissing } from "../store/store.js";
import type { AnalyticsFilter } from "./analytics.js";
import { KINDS } from "../runner/journal-kinds.js";
import type { LoopRow } from "../learned-nodes.js";
import { promotedOf, sinceReset } from "../learn/compile.js";
import { isShadowRun, shadowRunId } from "../learn/audit.js";
import { championOf, checkShares, type CostStop, gradesOf, gradeView, type PromotionRecord, promotionsOf, type ResetRevision, resetLedgerOf } from "../learn/promote.js";
import type { LearningProposal, Store } from "../store/store.js";

/** A run's learning end: the Learning fields its end sets. */
export type RunLearningEnd = Learning;

/** The kept row as the end-of-run hook writes it (runner/reflect-hook.ts), read as untrusted. */
type KeptRow = {
  readonly state?: unknown; readonly reason?: unknown; readonly detail?: unknown; readonly problems?: Learning["problems"]; readonly merged?: unknown;
  readonly workflows?: Learning["workflows"]; readonly corrections?: unknown; readonly dropped_lines?: unknown; readonly correction_applies?: unknown; readonly compiled?: unknown; readonly draft_errors?: unknown;
  readonly compile?: unknown; readonly answered_at?: unknown; readonly job_cost_usd?: unknown; readonly look_back_usd?: unknown;
};

const timeOf = (ms: number) => new Date(ms).toISOString();
const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/** The reads of a run's records a learning read makes: its launch, a round of its kept learning, a run's row. The
 *  store's own reads, one a run, or an agent's read at once (agentRecordsOf). */
export type RunRecords = {
  /** `learningStart`: a run's learning start read from the agent's one narrow read (agentRecordsOf), when it was; absent, the run's launch is read. */
  readonly runs: Pick<Store["runs"], "launch" | "get"> & { readonly learningStart?: (runId: string) => Promise<RunLaunch["learning"]> };
  readonly learning: Pick<Store["learning"], "proposal">;
};

/** Agent `agentId`'s runs' records read at once, whatever their number: its runs' launches (Store.runs.learningStarts)
 *  and every round its runs' learning kept (Store.learning.kept), two reads beside `listed` (its runs, as runs.list read
 *  them). Each answers as the store's per-run read does: a run of `listed` with no launch row is StoreLaunchMissing, one
 *  that kept no learning has no round. A run not of `listed` is read from the store, but for an audit's shadow run:
 *  `listed` is every run of the agent, its shadows among them. */
export async function agentRecordsOf(store: Store, agentId: string, listed: readonly RunRecord[]): Promise<RunRecords> {
  const [starts, kept] = await Promise.all([store.runs.learningStarts(agentId), store.learning.kept(agentId)]);
  const ours = new Set(listed.map((run) => run.id));
  const startOf = new Map(starts.map((row) => [row.runId, row.learning]));
  // Each run's rounds, oldest first (the store reads them so).
  const rounds = new Map<string, LearningProposal[]>();
  for (const one of kept.proposals) rounds.set(one.runId, [...(rounds.get(one.runId) ?? []), one]);
  const rows = new Map(listed.map((run) => [run.id, run]));
  return {
    runs: {
      launch: (runId) => store.runs.launch(runId),
      learningStart: async (runId) => {
        if (!ours.has(runId)) return learningStartOfRun(store, runId);
        if (!startOf.has(runId)) throw new StoreLaunchMissing(runId);
        return learningStartOfStored(startOf.get(runId));
      },
      // An audit's shadow run is the agent's: one not among `listed` (every run of the agent) was never started, so a
      // run's shadow is no read a run.
      get: async (id) => rows.get(id) ?? (isShadowRun(id) ? undefined : store.runs.get(id)),
    },
    learning: {
      proposal: async (runId, round) => {
        if (!ours.has(runId)) return store.learning.proposal(runId, round);
        const list = rounds.get(runId);
        return round === undefined ? list?.at(-1) : list?.find((one) => one.round === round);
      },
    },
  };
}

/** Run `runId`'s learning end (its newest round's, or round `round`'s); null when the run kept no learning. `records`:
 *  where its rows are read (the store's per-run reads by default). */
export async function runLearningEnd(store: Pick<RunRecords, "learning">, runId: string, round?: number, records: Pick<RunRecords, "learning"> = store): Promise<RunLearningEnd | null> {
  const kept = await records.learning.proposal(runId, round);
  if (!kept) return null;
  const row = (kept.proposal ?? {}) as KeptRow;
  return { ...endOfKept(kept.createdAt, row), ...answeredOf(row), ...compiledOf(row) };
}

/** What a kept row says of its compile turn (runner/reflect-hook.ts): the record, a failed draft's errors, and what
 *  became of the compile it could ask (`compile`); read as untrusted, an entry out of shape left out. */
function compiledOf(row: KeptRow): Pick<Learning, "compiled" | "draft_errors" | "compile"> {
  const texts = (list: unknown): string[] => (Array.isArray(list) ? list.filter((one): one is string => typeof one === "string") : []);
  const errors = texts(row.draft_errors);
  const compile = compileKept(row.compile);
  const out: Pick<Learning, "compiled" | "draft_errors" | "compile"> = { ...(errors.length ? { draft_errors: errors } : {}), ...(compile ? { compile } : {}) };
  const record = row.compiled;
  if (record && typeof record === "object" && typeof (record as { workflow?: unknown }).workflow === "string") {
    const { workflow, attempts, digest, stopped, repick } = record as { workflow: string; attempts?: unknown; digest?: unknown; stopped?: unknown; repick?: unknown };
    const tries = Array.isArray(attempts) ? attempts.filter((one) => one && typeof one === "object" && typeof (one as { ok?: unknown }).ok === "boolean").map((one) => ({ ok: (one as { ok: boolean }).ok, errors: texts((one as { errors?: unknown }).errors) })) : [];
    // `promoted` is never kept: runLearningOverStore reads it from the agent's promotion records (promotedOf).
    const said = repickKept(repick);
    out.compiled = { workflow, attempts: tries, ...(typeof digest === "string" && /^[0-9a-f]{16}$/.test(digest) ? { digest } : {}), ...(stopped === "learning_bound" ? { stopped } : {}), ...(said ? { repick: said } : {}) };
  }
  return out;
}

/** A kept compile record's `repick` (learn/compile.ts DraftRepick), read as untrusted: undefined when out of shape. */
function repickKept(value: unknown): NonNullable<Learning["compiled"]>["repick"] {
  const { outcome, rules } = (value ?? {}) as { outcome?: unknown; rules?: unknown };
  if (outcome === "rewritten" || outcome === "unreached") return { outcome };
  return outcome === "refused" && Array.isArray(rules) && rules.every((rule) => typeof rule === "string") ? { outcome, rules: rules as string[] } : undefined;
}

/** The learning end a kept row says, at the time it was kept: merged with its commit, else dropped with its reason. */
function endOfKept(createdAt: number, row: KeptRow): RunLearningEnd {
  const at = timeOf(createdAt);
  const problems = Array.isArray(row.problems) && row.problems.length ? { problems: row.problems } : {};
  if (row.state === "merged" && typeof row.merged === "string") {
    const corrections = typeof row.corrections === "number" && row.corrections > 0 ? { corrections: row.corrections } : {};
    const dropped = typeof row.dropped_lines === "number" && Number.isInteger(row.dropped_lines) && row.dropped_lines > 0 ? { dropped_lines: row.dropped_lines } : {};
    const workflows = Array.isArray(row.workflows) && row.workflows.length ? { workflows: row.workflows } : {};
    const applies = corrections.corrections ? appliesKept(row.correction_applies) : undefined;
    return { state: "merged", reason: null, detail: textOrNull(row.detail), at, merged: row.merged, ...workflows, ...corrections, ...dropped, ...(applies ? { correction_applies: applies } : {}), ...problems };
  }
  return { state: "dropped", reason: textOrNull(row.reason) as Learning["reason"], detail: textOrNull(row.detail), at, ...problems };
}

/** How the runs that tried to learn fared (GET /stats's `learning`): `runs` with a learning end, `merged`, `dropped` by
 *  reason, and `in_progress` (any other state). */
export type LearningCounts = { runs: number; merged: number; dropped: Record<string, number>; in_progress: number };

/** GET /stats's learning counts from the one store, over the runs `filter` picks as the analytics pick them (not archived,
 *  their own or their agent's; started in [from, to); of `agent`): an agentic run with a learning end counts, its end
 *  read as the run's view reads it (runLearningEnd). A workflow's run, and one with no learning, is not counted; nor is
 *  one whose reason this server does not give. An imported run keeps no learning in the store. Each agent's runs'
 *  records are read at once (agentRecordsOf; `records`, already read for `filter.agent`), never a read a run. */
export async function learningCountsOverStore(store: Store, filter: AnalyticsFilter, records?: RunRecords): Promise<LearningCounts> {
  const from = filter.from === undefined ? -Infinity : Date.parse(filter.from);
  const to = filter.to === undefined ? Infinity : Date.parse(filter.to);
  const out: LearningCounts = { runs: 0, merged: 0, dropped: {}, in_progress: 0 };
  const agentArchived = new Map<string, boolean>();
  const workflow = new Map<string, boolean>();
  // Purged runs too: a tombstone keeps how its learning ended (PurgeKept.learning), which these counts read as before.
  const listed = await store.runs.list({ purged: true, ...(filter.agent !== undefined ? { agentId: filter.agent } : {}) });
  const byAgent = new Map<string, RunRecord[]>();
  for (const run of listed) {
    if (run.purgedAt !== null) continue;
    const runs = byAgent.get(run.agentId);
    if (runs) runs.push(run);
    else byAgent.set(run.agentId, [run]);
  }
  const read = new Map<string, Promise<RunRecords>>();
  const recordsOf = (agentId: string): Promise<RunRecords> => {
    if (records && agentId === filter.agent) return Promise.resolve(records);
    let one = read.get(agentId);
    if (!one) read.set(agentId, (one = agentRecordsOf(store, agentId, byAgent.get(agentId) ?? [])));
    return one;
  };
  for (const run of listed) {
    if (filter.agent !== undefined && run.agentId !== filter.agent) continue;
    if (run.importedFrom || run.archivedAt !== null || !(run.startedAt >= from && run.startedAt < to)) continue;
    if (!agentArchived.has(run.agentId)) agentArchived.set(run.agentId, ((await store.agents.get(run.agentId))?.archivedAt ?? null) !== null);
    if (agentArchived.get(run.agentId)) continue;
    if (!workflow.has(run.revisionId)) workflow.set(run.revisionId, (await store.agents.revision(run.revisionId))?.kind === "workflow");
    if (workflow.get(run.revisionId)) continue;
    const learning = run.purgedAt !== null ? (run.metrics as { purged?: PurgeKept } | null)?.purged?.learning : await runLearningEnd(store, run.id, undefined, await recordsOf(run.agentId));
    // A reason this server does not give is not counted.
    if (!learning || (learning.reason !== null && !(LEARNING_REASONS as readonly string[]).includes(learning.reason))) continue;
    out.runs += 1;
    if (learning.state === "merged") out.merged += 1;
    else if (learning.state === "dropped") out.dropped[learning.reason ?? "unknown"] = (out.dropped[learning.reason ?? "unknown"] ?? 0) + 1;
    else out.in_progress += 1;
  }
  return out;
}

/** What learning spent outside any run (GET /usage's `learning` meter) in [from, to) (ms), one entry per run whose
 *  learning ended then: its agent, when its learning ended, and what it spent outside the run. One read of the store
 *  (Learning.spend), whatever the number of runs. */
export async function learningSpendOverStore(store: Store, window: { from: number; to: number }): Promise<{ agent: string; at: string; cost: number | null }[]> {
  return (await store.learning.spend(window)).map((one) => ({ agent: one.agentId, at: timeOf(one.at), cost: one.costUsd }));
}

/** An agent's learning counts as its learning view gives them (GET /agents/{id}/learning): how its runs that tried to
 *  learn fared, less `runs`, from the one store. */
export async function agentLearningCountsOverStore(store: Store, agentId: string, records?: RunRecords): Promise<Omit<LearningCounts, "runs">> {
  const { runs: _, ...counts } = await learningCountsOverStore(store, { agent: agentId }, records);
  return counts;
}

/** Agent `agentId`'s learning view from the one store (GET /agents/{id}/learning): its counts (agentLearningCountsOverStore)
 *  and what learning changed (learningImpact), never a run's files. Each run's part is read from its launch (the
 *  corrections and workflows it started from), its journal (the workflows its claims laid) and its learning end (when its
 *  job answered and what it and looking back cost). Its runs' launches and learning are read at once (agentRecordsOf),
 *  and a settled run's journal once a server (settledCache). */
export async function agentLearningOverStore(store: Store, agentId: string): Promise<{ counts: Omit<LearningCounts, "runs">; impact: Impact }> {
  const listed = (await store.runs.list({ agentId })).filter((run) => run.agentId === agentId);
  const records = await agentRecordsOf(store, agentId, listed);
  const counts = await agentLearningCountsOverStore(store, agentId, records);
  const kinds = new Map<string, string | undefined>();
  const rows: RunRow[] = [];
  const learnings = new Map<string, ImpactLearning | null>();
  for (const run of listed) {
    if (!kinds.has(run.revisionId)) kinds.set(run.revisionId, (await store.agents.revision(run.revisionId))?.kind);
    const final = FINAL_STATES.includes(run.state);
    const started = await learningStartOfRun(records, run.id);
    // A run that only uses what its agent learned keeps no proposal: its end is its start's (usedOnly), as its run reads give it.
    const end = (await runLearningEnd(store, run.id, undefined, records)) ?? (started?.use ? usedOnly(started, final, timeOf(run.endedAt ?? run.startedAt)) : null);
    // The row learningImpact reads (the file path's RunRow): an ended run is a completed one.
    rows.push({
      id: run.id, kind: kinds.get(run.revisionId) === "workflow" ? "workflow" : "agentic", state: run.state === "ended" ? "completed" : run.state,
      startedAt: new Date(run.startedAt).toISOString(), endedAt: run.endedAt === null ? null : new Date(run.endedAt).toISOString(),
      costUsd: run.costUsd, importedFrom: run.importedFrom, archivedAt: run.archivedAt === null ? null : new Date(run.archivedAt).toISOString(),
    } as unknown as RunRow);
    // The workflows its claims laid of those it was offered (every learningLaid entry, laidOf): the run started from those alone.
    const laid = end && started?.workflows?.length ? await journalLaidOf(store, run) : undefined;
    learnings.set(run.id, end ? impactLearningOf(end, started, laid, await roundsSpendOf(records, run.id), run.costUsd, await laterRoundsOf(store, records, run)) : null);
  }
  return { counts, impact: learningImpact(rows, (row) => learnings.get(row.id) ?? null) };
}

/** Agent `agentId`'s cost per run from the one store (GET /agents/{id}/learning/cost, learning-cost.ts): what its ledger
 *  says (learn/ledger.ts summarize, agentLedgerOverStore): each of its agentic runs that ended (ended, stopped or
 *  failed), oldest first, each run that does a job numbered from 1 (a replay none: the bill's numbering), with its own
 *  cost and what learning added for it, the path it took and the learned workflow it ran, the revision of that workflow
 *  and whether an audit's shadow ran for it; what the series shows (costSummary); and each learned workflow against the
 *  money rule (workflowCostsOf over the same figures, pastRunsOf). A run still at work, an imported or archived one and a
 *  workflow revision's run are left out. A run that learns whose end named no path is left out too and counted
 *  (`unknown_path_runs`): its path and cost are not known, never `agent` at $0. `limit`: the latest runs shown, each
 *  keeping its number; the summary is over every run; `bill` is the owner's bill over all of them. */
export async function agentCostOverStore(store: Store, agentId: string, limit = Infinity): Promise<{ runs: CostRun[]; summary: CostSummary; total_runs: number; unknown_cost_runs: number; unknown_path_runs: number; workflows: ReturnType<typeof workflowCostsOf>; bill: Bill }> {
  const { out, promotions, listed } = await agentLedgerOverStore(store, agentId);
  const { runs } = out;
  // Each learned workflow that ran first, where it stands against the money rule, over the figures this series shows: a
  // workflow over the line shows `needs_revision` with its two numbers, so the page and the launch's decision agree.
  const workflows = workflowCostsOf(await pastRunsRead(store, agentId, out, listed));
  const summary: CostSummary = { ...out.summary, replay: servingReplayOf(promotions, runs) };
  const bill: Bill = { ...out.bill, holds: holdsOf(promotions, runs) };
  return { runs: runs.slice(Math.max(0, runs.length - limit)), summary, total_runs: runs.length, unknown_cost_runs: runs.filter((run) => run.total_usd === null).length, unknown_path_runs: out.unknown_path_runs, workflows, bill };
}

/** The agent's ledger read over the one store and summed (learn/ledger.ts summarize): its runs (as runs.list reads
 *  them), each one's ledger row and spend rows (Learning.ledger), its promotion records (the revisions' K and state,
 *  revisionsOf; learning records, Learning.records) and its audits' shadow runs. `records`: where a run's launch and
 *  rounds are read (the agent's at once by default, agentRecordsOf). */
export async function agentLedgerOverStore(store: Store, agentId: string, records?: RunRecords): Promise<{ out: Summarized; promotions: PromotionRecord[]; listed: RunRecord[] }> {
  const listed = (await store.runs.list({ agentId })).filter((run) => run.agentId === agentId);
  const read = await ledgerReadOf(store, agentId, listed, records ?? (await agentRecordsOf(store, agentId, listed)));
  const promotions = await promotionsOf(store.learning, agentId);
  const revisions = revisionsOf(promotions, await resetLedgerOf(store.settings, agentId));
  return { out: summarize({ ...read, revisions }), promotions, listed };
}

/** How many runs a ledger read reads at once (ledgerReadOf: a run's rounds, its launch, its revision). */
const READS_AT_ONCE = 16;

/** `each` of `items`, READS_AT_ONCE at a time, in their order. */
async function inBatches<T, R>(items: readonly T[], each: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let at = 0; at < items.length; at += READS_AT_ONCE) out.push(...(await Promise.all(items.slice(at, at + READS_AT_ONCE).map(each))));
  return out;
}

/** `keys` paired with `values`, by place. */
const zipWith = <K, V>(keys: readonly K[], values: readonly V[]): [K, V][] => keys.map((key, at) => [key, values[at]!]);

/** What summarize reads of agent `agentId` (LedgerRead, its revisions aside), over `listed` (its runs, as runs.list read
 *  them): the ledger rows of its ended runs that do a job or check one (neither imported nor archived, no workflow
 *  revision's run, no shadow), each on the path its end wrote, each with the workflow name its launch
 *  offered; every spend row; each run's audit shadow (open or ended); the runs whose own-key check has a replay still at
 *  work (`openChecks`, one launch read per run of `listed` not yet final); and the runs on no named disk (learn/learning-of.ts:
 *  one on a named disk learns nothing and serves nothing). Each ended run has its row: its end wrote it, or the server's
 *  open (run-patch.ts backfillLedger) for one an earlier build ended; none is recorded here. `runIds`: the runs whose
 *  ledger is read (Learning.ledger), the agent's every run when absent. `named` false: no workflow name is read for the
 *  series' rows (no launch is read). */
async function ledgerReadOf(store: Store, agentId: string, listed: readonly RunRecord[], records: RunRecords, { runIds, named = true }: { readonly runIds?: readonly string[]; readonly named?: boolean } = {}): Promise<Omit<LedgerRead, "revisions">> {
  const byId = new Map(listed.map((run) => [run.id, run]));
  const { recorded, spend } = await ledgerRowsOf(store, agentId, runIds);
  const ended = listed.filter((run) => FINAL_STATES.includes(run.state) && recorded.has(run.id) && !run.importedFrom && run.archivedAt === null && !isShadowRun(run.id));
  const revisionIds = [...new Set(ended.map((run) => run.revisionId))];
  const kinds = new Map(zipWith(revisionIds, await inBatches(revisionIds, async (id) => (await store.agents.revision(id))?.kind)));
  const jobs = ended.filter((run) => kinds.get(run.revisionId) !== "workflow");
  // Its launch's learning start: the workflow names it offered. A row's path is as its end wrote it (learn/ledger.ts
  // record: a run that does not learn and names none is the agent's), the one by-hand rule Learning.byHandBefore reads too.
  const starts = await inBatches(jobs, async (run) => (named ? learningStartOfRun(records, run.id) : undefined));
  const offered = new Map<string, readonly string[] | undefined>();
  const rows: LedgerRow[] = [];
  const shadows = new Map<string, Shadow>();
  const learning = new Set<string>();
  for (const [run, started] of zipWith(jobs, starts)) {
    rows.push(recorded.get(run.id)!);
    if (named) offered.set(run.id, started?.workflows);
    if (run.disk === null) learning.add(run.id);
    const shadow = shadowOf(byId, run.id);
    if (shadow) shadows.set(run.id, shadow);
  }
  // The runs whose own-key check still runs: each replay not yet final names the run that pays it (its launch's
  // `replay.paid_by`), whose check stays unknown until it ends, as that run's own read says (runFiguresOf). A replay's end
  // writes its spend row with its ledger row, so one that ended is counted there.
  const openChecks = new Set<string>();
  for (const run of listed) {
    if (FINAL_STATES.includes(run.state)) continue;
    // A run with no launch row was started by no check (a replay's launch is written with it).
    const launch = await records.runs.launch(run.id).catch((error: unknown) => {
      if (error instanceof StoreLaunchMissing) return undefined;
      throw error;
    });
    const paidBy = readLaunchBody(launch?.body)?.replay?.paidBy;
    if (paidBy) openChecks.add(paidBy);
  }
  // Only a name the launch offered is shown.
  return { rows, spend, shadows, openChecks, learning, compileAfter: COMPILE_AFTER_DEFAULT, ...(named ? { named: (row: LedgerRow) => offeredName(row.workflow, offered.get(row.runId)) } : {}) };
}

/** Run `runId`'s audit shadow among `byId` (open while queued or running, ended once final), undefined with none. */
const shadowOf = (byId: ReadonlyMap<string, RunRecord>, runId: string): Shadow | undefined => {
  const shadow = byId.get(shadowRunId(runId));
  return shadow ? (FINAL_STATES.includes(shadow.state) ? "ended" : "open") : undefined;
};

/** The ledger rows (by run) and spend rows of `runIds` (Learning.ledger; the agent's every run when absent). */
async function ledgerRowsOf(store: Store, agentId: string, runIds?: readonly string[]): Promise<{ recorded: Map<string, LedgerRow>; spend: readonly SpendRow[] }> {
  const ledger = await store.learning.ledger(agentId, runIds);
  return { recorded: new Map(ledger.rows.map((row) => [row.runId, row])), spend: ledger.spend };
}

/** What record() reads of an ended run: its row, every round its learning kept and its launch, as its end's ledger write
 *  reads them (learn/ledger.ts runEndOfLaunch). */
async function runEndOf(records: RunRecords, run: RunRecord): Promise<RunEnd> {
  const rounds = (await roundsOf(records, run.id)).map((one) => ({ round: one.round, proposal: one.proposal }));
  return runEndOfLaunch(run, rounds, (await records.runs.launch(run.id).catch(() => undefined))?.body);
}

/** Each hold of the agent's learned workflows (its promotion records that say hold), placed on the series: at the first
 *  run that does a job from it on, by its number among them (the points' `n`), null when none has run since. */
function holdsOf(records: readonly PromotionRecord[], runs: readonly CostRun[]): BillHold[] {
  const jobs = runs.filter((run) => JOB_PATHS.includes(run.path));
  return records.filter((one) => one.decided === "hold").map((one) => {
    const at = jobs.findIndex((run) => run.started_at >= one.at);
    return { n: at < 0 ? null : at + 1, at: one.at, workflow: one.workflow, by: one.audit ? "audit" : one.check ? "check" : "dsl", reason: one.reason };
  });
}

/** The revision a run ran (metrics.workflow and metrics.workflow_digest, workflow-first.ts pathMetrics), undefined when it
 *  names none: two workflows of the same text share a digest, so a revision is never its digest alone. */
const revisionOfRow = (row: Pick<RunRecord, "metrics">): { workflow: string; digest: string } | undefined => {
  const { workflow, workflow_digest: digest } = (row.metrics ?? {}) as { workflow?: unknown; workflow_digest?: unknown };
  return typeof workflow === "string" && typeof digest === "string" ? { workflow, digest } : undefined;
};

/** Each revision of the agent's learned workflows its promotion records name (one per workflow and digest, in the order
 *  they were first recorded), with the served runs its spend is spread over (K, its check's compile_after) and `state`
 *  from its newest record: `checking` while its check replays, `serving` for the champion (championOf: a purged run's
 *  records are gone with it, so its revision is never said to serve), else `stopped`. A revision an
 *  earlier reset of the agent's learning deleted (`reset`, learn/promote.ts keepResetLedger), or a run's purge deleted
 *  while other runs still carry its spend (store/sqlite/learning-rows.ts dropRunLearning), comes first, stopped, at the
 *  K it was kept with, unless the records name it again. What each one spent is the ledger's (learn/ledger.ts summarize),
 *  whatever the records say. */
export function revisionsOf(records: readonly PromotionRecord[], reset: readonly ResetRevision[] = []): RevisionAt[] {
  const newest = new Map<string, PromotionRecord>();
  for (const one of records) newest.set(`${one.workflow}\0${one.digest}`, one);
  return [
    ...reset.filter((one) => !newest.has(`${one.workflow}\0${one.digest}`)).map((one): RevisionAt => ({ workflow: one.workflow, digest: one.digest, k: one.k ?? COMPILE_AFTER_DEFAULT, state: "stopped" })),
    ...[...newest.values()].map((one): RevisionAt => ({
      workflow: one.workflow, digest: one.digest, k: one.check?.compile_after ?? COMPILE_AFTER_DEFAULT,
      state: one.decided === "replaying" ? "checking" : championOf(records, one.workflow)?.digest === one.digest ? "serving" : "stopped",
    })),
  ];
}

/** A run's costs as GET /runs/{id} shows them (RunAllIn, runAllInOverStore). */
export type RunAllIn = { path: RunPath | null } & Pick<RunFigures, "usd" | "learning_usd" | "all_in_usd" | "compile_usd" | "followup_usd" | "shadow_usd" | "check_usd" | "share_usd">;

/** Run `runId`'s path and its costs as GET /runs/{id} shows them (A8), the figures GET .../learning/cost reads for it
 *  (learn/ledger.ts figuresOf over its ledger row: one formula): `path` its record's (metrics.path, RUN_PATHS: `agent`
 *  for a run that does not learn; null while it has not ended, for a workflow revision's run, and for a run that learns
 *  whose end named none); `usd` its own spend, the job's (its look-back left out); `learning_usd` what learning spent for
 *  it: its follow-up rounds' turns, its audit shadow's cost, the replays of a check it started on its own model key
 *  (`check_usd`, null while one runs), and its share of its revision's compile and check (its own compile turns are its
 *  revision's: `compile_usd`); `all_in_usd` the two; and `learning_usd`'s parts. A replay or a
 *  shadow run carries none: its spend is on the runs it serves, so its `learning_usd` and `all_in_usd` are 0, and the sum
 *  of every run's `all_in_usd` and the bill's `unattributed_usd` is the booked total. `rowUsd`: the cost its view reads
 *  (its row's when absent); one other than its row's (an imported run's estimate, a booking where its end stored none)
 *  is its job's, less its look-back. While the run is at work `usd` is `rowUsd` and the rest null; null while unknown (its shadow still at work, a compile's or
 *  a check's cost unknown), never $0. Undefined for an unknown run. A served run's share is the agent's ledger's
 *  (agentLedgerOverStore). The run's own reads (runOwnOverStore) and its agent's ledger (runAllInOf) in turn. */
export async function runAllInOverStore(store: Store, runId: string, rowUsd?: number | null): Promise<RunAllIn | undefined> {
  const own = await runOwnOverStore(store, runId, rowUsd);
  return own && (await runAllInOf(store, own));
}

/** What runOwnOverStore reads of a run: its costs as GET /runs/{id} shows them with no share of its revision's (`all`),
 *  and, for a served run, what its share is read with outside (runAllInOf): its agent, its ledger row as its view prices
 *  it, and whether a replay of its own-key check still runs (`open`). */
export type RunOwn = { all: RunAllIn; served?: { agentId: string; runId: string; row: LedgerRow; open: boolean } };

/** Run `runId`'s own reads of runAllInOverStore (A8): its record, its revision's kind, its launch, its ledger row and its
 *  shadow's, its own-key check's replays; never its agent's other runs, so the reads are the same whatever their number
 *  (store-view.ts runCostOverStore holds a snapshot over them alone). Undefined for an unknown run. */
export async function runOwnOverStore(store: Store, runId: string, rowUsd?: number | null): Promise<RunOwn | undefined> {
  const run = await store.runs.get(runId);
  if (!run) return undefined;
  const ended = FINAL_STATES.includes(run.state);
  const kind = (await store.agents.revision(run.revisionId))?.kind;
  const started = kind === "workflow" ? undefined : await learningStartOfRun(store, run.id).catch(() => undefined);
  const path = !ended || kind === "workflow" ? null : (pathOfRow(run.metrics, started)?.path ?? null);
  if (!ended) {
    const row = rowUsd === undefined ? (typeof run.costAtMostUsd === "number" ? null : run.costUsd) : rowUsd;
    return { all: { path, usd: row, learning_usd: null, all_in_usd: null, compile_usd: null, followup_usd: null, shadow_usd: null, check_usd: null, share_usd: null } };
  }
  const own = await runFiguresOf(store, run);
  // The run's view priced it other than its row does (`rowUsd`: an imported run's catalog estimate, or its booking where
  // its end stored none): its job is that figure, as its end would have recorded it at that cost (record: less its
  // look-back), its learning's parts the ledger's.
  const row = typeof rowUsd === "number" && rowUsd !== run.costUsd ? record(await runEndOf(store, { ...run, costUsd: rowUsd, costAtMostUsd: null })).row : own.row;
  const all = allInOf(path, row === own.row ? own.figures : figuresOf(row, partsOf(own.figures)));
  const served = path !== null && SERVED_PATHS.includes(path) && revisionOfRow(run) !== undefined;
  return served ? { all, served: { agentId: run.agentId, runId: run.id, row, open: own.open } } : { all };
}

/** A run's costs as GET /runs/{id} shows them from its own reads (runOwnOverStore): a served run carries a share of its
 *  revision's spend, so its figures are its row's with the series' parts, over the agent's ledger (summarize reads them
 *  so), its own-key check unknown while a replay of it runs; its own figures while the series holds it not. */
export async function runAllInOf(store: Store, own: RunOwn): Promise<RunAllIn> {
  if (!own.served) return own.all;
  const { agentId, runId, row, open } = own.served;
  const series = (await agentLedgerOverStore(store, agentId)).out.figures.get(runId);
  if (!series) return own.all;
  const figures = figuresOf(row, partsOf(series));
  return allInOf(own.all.path, open ? checkOpen(figures) : figures);
}

/** `figures`' learning parts, as figuresOf reads them. */
const partsOf = (figures: RunFigures) => ({ compile: figures.compile_usd, shadow: figures.shadow_usd, check: figures.check_usd, share: figures.share_usd });

/** `figures` as GET /runs/{id} shows them, on `path`. */
const allInOf = (path: RunPath | null, { usd, learning_usd, all_in_usd, compile_usd, followup_usd, shadow_usd, check_usd, share_usd }: RunFigures): RunAllIn => ({ path, usd, learning_usd, all_in_usd, compile_usd, followup_usd, shadow_usd, check_usd, share_usd });

/** The replay runs of a check run `runId` started on its own model key (learning-work.ts names them), each with whether
 *  it has ended: what they spent is its learning (learn/ledger.ts `check_usd`), unknown while one runs. */
async function ownCheckOf(store: Store, runId: string): Promise<{ row: RunRecord; ended: boolean }[]> {
  const out: { row: RunRecord; ended: boolean }[] = [];
  for (const child of await learningChildrenOf(store.settings, runId)) {
    if (!child.keyed || child.kind !== "replay" || child.run === null) continue;
    const row = await store.runs.get(child.run);
    if (row) out.push({ row, ended: FINAL_STATES.includes(row.state) });
  }
  return out;
}

/** Whether run `runId` named a shadow or an own-key replay as its learning work that no run is there for: one named and not
 *  made yet, or never made. One that dropped before its start (`dropped`) spends nothing and is not one. */
export async function learningUnmade(store: Store, runId: string): Promise<boolean> {
  for (const child of await learningChildrenOf(store.settings, runId)) {
    if (child.dropped || (child.kind === "replay" && !child.keyed)) continue;
    if (child.run === null || !(await store.runs.get(child.run))) return true;
  }
  return false;
}

/** The runs that make up run `runId`'s `shadow_usd` and `check_usd` (`part`), each once: its audit's shadow and the replays
 *  of its own-key check, at the cost the ledger or its row has for it, null with neither. A ledger row's `usd` is never a
 *  bound: its one writer (learn/ledger.ts record) keeps null for a run whose row holds one. Undefined while one is at work,
 *  or named and not there. */
export async function learningRunsOf(store: Store, runId: string): Promise<{ runId: string; part: "shadow" | "check"; usd: number | null }[] | undefined> {
  const run = await store.runs.get(runId);
  if (!run || (await learningUnmade(store, runId))) return undefined;
  const shadow = isShadowRun(runId) ? undefined : await store.runs.get(shadowRunId(runId));
  const rows = [...(shadow ? [{ row: shadow, part: "shadow" as const }] : []), ...(await ownCheckOf(store, runId)).map(({ row }) => ({ row, part: "check" as const }))];
  if (rows.some(({ row }) => !FINAL_STATES.includes(row.state))) return undefined;
  const { spend } = await ledgerRowsOf(store, run.agentId, [runId, ...(shadow ? [shadow.id] : [])]);
  const runs = new Map(spend.filter((one) => one.ofRun === runId && (one.kind === "audit" || ownCheck(one)))
    .map((one) => [one.runId, { runId: one.runId, part: one.kind === "audit" ? "shadow" as const : "check" as const, usd: one.usd }]));
  for (const { row, part } of rows) runs.set(row.id, { runId: row.id, part, usd: runs.get(row.id)?.usd ?? row.costUsd });
  return [...runs.values()];
}

/** `figures` with its own-key check unknown (a replay of it still running): its learning and all-in with it, never $0. */
const checkOpen = (figures: RunFigures): RunFigures => ({ ...figures, check_usd: null, learning_usd: null, all_in_usd: null, series_learning_usd: null, series_total_usd: null });

/** One run's figures (learn/ledger.ts figuresOf) with no share of its revision's (a run that carries none: not served, or
 *  out of the series), over the ledger of it and its audit's shadow (ledgerRowsOf), as summarize reads them. Its own-key
 *  check's replays are read as summarize reads them (their check rows of it, `ofRun`): unknown while one runs, and one
 *  that ended with no row of its own yet at its row's cost. With its ledger row (`row`) and whether a replay of its
 *  own-key check still runs (`open`). */
async function runFiguresOf(store: Store, run: RunRecord): Promise<{ row: LedgerRow; figures: RunFigures; open: boolean }> {
  const shadow = isShadowRun(run.id) ? undefined : await store.runs.get(shadowRunId(run.id));
  const listed = shadow ? [run, shadow] : [run];
  const { recorded, spend } = await ledgerRowsOf(store, run.agentId, listed.map((one) => one.id));
  // Every ended run has its row (its end's, or backfillLedger's at the server's open); one read without it reads as its
  // end records it, never as nothing.
  const row = recorded.get(run.id) ?? record(await runEndOf(store, run)).row;
  const replays = await ownCheckOf(store, run.id);
  const unbooked = replays.flatMap(({ row: replay, ended }): SpendRow[] =>
    ended && !spend.some((one) => ownCheck(one) && one.runId === replay.id)
      ? [{ runId: replay.id, agentId: replay.agentId, round: 0, kind: "check", ofRun: run.id, workflow: null, digest: null, usd: typeof replay.costAtMostUsd === "number" ? null : replay.costUsd }]
      : []);
  const { compile, audit, check } = spendByRun([...spend, ...unbooked]);
  const shadows = new Map<string, Shadow>();
  const state = shadowOf(new Map(listed.map((one) => [one.id, one])), run.id);
  if (state) shadows.set(run.id, state);
  const open = replays.some((one) => !one.ended);
  const checked = open ? null : check.has(run.id) ? check.get(run.id)! : 0;
  return { row, figures: figuresOf(row, { compile: compile.has(run.id) ? compile.get(run.id)! : 0, shadow: shadowCostOf(run.id, audit, shadows), check: checked, share: 0 }), open };
}

/** The check the serving promotion was decided on, as the cost summary says it: the champion (championOf) of the learned
 *  workflow the newest run a learned workflow ran first on ran (`workflow` or `handed_back`), its record's check numbers
 *  (the share of the inputs it answered alone that were right on every field, and the agent's share on the same inputs
 *  against the same known answers: `agent_agreed`), each over the inputs it answered alone that could be compared (`alone`
 *  less `check.unread`). `cleared`: the joint
 *  floor's verdict as the check decided it (`check.joint`, learn/field-check.ts), which every promotion passed. Null when
 *  no run was served, nothing serves now (held, or never promoted), or it was promoted on no input (a dry run). */
export function servingReplayOf(records: readonly PromotionRecord[], runs: readonly CostRun[]): CostReplay | null {
  const name = runs.findLast((run) => (run.path === "workflow" || run.path === "handed_back") && run.workflow !== null)?.workflow;
  const check = name ? championOf(records, name)?.check : undefined;
  if (!check?.n) return null;
  // An input whose grader's verdict could not be read is out of both shares, as the check left it out (CheckRecord.unread).
  const agreed = check.agreed ?? 0, alone = (check.alone ?? 0) - (check.unread ?? 0);
  const agreement = checkShares({ n: check.n, agreed, alone }).agreement;
  const agent = alone ? (check.agent_agreed ?? 0) / alone : 1;
  return { n: check.n, workflow_pct: Math.round(agreement * 1000) / 10, agent_pct: Math.round(agent * 1000) / 10, cleared: check.joint === true, agreed, alone, agree_min: check.agree_min };
}

/** Every round run `runId` kept (one a follow-up opened again is a round past its first), oldest first: none when it kept
 *  no learning. The store's proposal(runId) is the newest round alone; a read of what the run's learning did or spent
 *  reads them all. */
export async function roundsOf(store: Pick<RunRecords, "learning">, runId: string): Promise<LearningProposal[]> {
  const newest = await store.learning.proposal(runId);
  if (!newest) return [];
  const out: LearningProposal[] = [];
  for (let round = 1; round < newest.round; round++) {
    const kept = await store.learning.proposal(runId, round);
    if (kept) out.push(kept);
  }
  out.push(newest);
  return out;
}

type RunRecord = NonNullable<Awaited<ReturnType<Store["runs"]["get"]>>>;

/** What the money rule reads of the agent (runner/workflow-first.ts PastRuns) off its summed ledger (`out`, a
 *  summarize over `listed`, its runs as runs.list read them, newest first): of its newest PAST_RUNS runs on no named disk
 *  (learn/learning-of.ts: one on a named disk learns nothing), those since its learning's reset (`since`,
 *  learn/compile.ts sinceReset: a workflow before it is not the one it learned after, whatever its name), each series
 *  run among them with what serving it cost (RunFigures.serving_usd: the series' all-in less its audit shadow and its
 *  check replays, costs of checking a workflow, never of serving the run; a served run cut at its cap, at its bound),
 *  and the by-hand
 *  side over
 *  those same runs: the mean job's own $ (RunFigures.usd: no compile turn, follow-up or shadow) of the ones on the
 *  `agent` path, with the ones its mean left out (cost unknown or only a bound). The served side and the by-hand side
 *  read one set of runs: the cost page and a run's launch read the same window (pastRunsOverStore). */
export function pastRunsOf(out: Summarized, listed: readonly RunRecord[], since: (row: Pick<RunRecord, "id" | "startedAt">) => boolean): PastRuns {
  const scope = listed.filter((run) => run.disk === null).slice(0, PAST_RUNS).filter(since);
  const runs = scope.flatMap((run) => {
    const figures = out.figures.get(run.id);
    if (!figures) return [];
    // A served run cut at its cap reads at its bound: it can only overstate the side that stops.
    const served = SERVED_PATHS.includes((run.metrics as { path?: RunPath } | null)?.path as RunPath);
    const bound = served && typeof run.costAtMostUsd === "number" ? noiseOff(run.costAtMostUsd) : null;
    return [{ metrics: run.metrics, startedAt: run.startedAt, servingUsd: figures.serving_usd ?? bound }];
  });
  const ids = new Set(scope.map((run) => run.id));
  const byHand = out.runs.filter((run) => ids.has(run.run_id) && run.path === "agent");
  const known = byHand.flatMap((run) => (run.cost_usd !== null && !run.cost_upper_bound ? [run.cost_usd] : []));
  return { runs, by_hand: meanOf(known), by_hand_unknown: byHand.length - known.length };
}

/** pastRunsOf over the store: when the window is full and holds no run by hand of known cost (a workflow that serves well
 *  serves every run, so none is left in it), the by-hand side is the job's own $ of the newest COST_WINDOW runs by hand
 *  of known cost before it, since the reset (Learning.byHandBefore, one bounded read); null only when there are none. */
async function pastRunsRead(store: Store, agentId: string, out: Summarized, listed: readonly RunRecord[]): Promise<PastRuns> {
  const since = await sinceReset(store, agentId);
  const past = pastRunsOf(out, listed, since);
  const window = listed.filter((run) => run.disk === null).slice(0, PAST_RUNS);
  const oldest = window.at(-1);
  if (past.by_hand !== null || window.length < PAST_RUNS || !oldest || !since(oldest)) return past;
  const before = (await store.learning.byHandBefore(agentId, oldest, COST_WINDOW)).filter(since);
  return { ...past, by_hand: meanOf(before.map((row) => row.jobUsd)) };
}

/** What the money rule reads for agent `agentId` at a run's launch (pastRunsOf), bounded whatever the agent's history:
 *  its newest PAST_RUNS runs on no named disk (one runs.list page), the ledger of those runs alone (Learning.ledger with
 *  their ids), and each one's launch or rounds read only where its row needs them (no ledger row, a stale one, or no
 *  path). Summed with no revision records: the money rule reads what serving each run cost and its job $, never a revision's
 *  share. The cost page reads the same window of the same figures (agentCostOverStore). */
export async function pastRunsOverStore(store: Store, agentId: string): Promise<PastRuns> {
  const listed = (await store.runs.list({ agentId, disk: null, limit: PAST_RUNS })).filter((run) => run.agentId === agentId);
  const read = await ledgerReadOf(store, agentId, listed, store, { runIds: listed.map((run) => run.id), named: false });
  return pastRunsRead(store, agentId, summarize({ ...read, revisions: [] }), listed);
}

/** The money rule's decision for agent `agentId` (runner/workflow-first.ts costStopOf) over the runs a run's launch reads
 *  (pastRunsOverStore), as the launch reads them. Runs it can't read stop every workflow, as a launch then leaves the run
 *  to the agent (firstChoice past_unread: it fails closed): the view never says serving when it can't tell. What the
 *  promotions read and the learning view fold into each workflow's state (learn/promote.ts servingStateOf). */
export const costStopOverStore = async (store: Store, agentId: string): Promise<CostStop> => pastRunsOverStore(store, agentId).then(costStopOf, () => () => true);

/** The path run `runId` took and the learned workflow it ran, the one classifier its run record keeps (metrics.path,
 *  metrics.workflow, metrics.workflow_digest: workflow-first.ts pathMetrics, written at the run's end) and its cost per run
 *  reads (pathOfRow). A run its learned workflow served first (its WORKFLOW_FIRST entry, servedOf): `workflow` when it
 *  answered and its answer is still the run's last (servedAnswerStands), `handed_back` when it handed back or a follow-up's
 *  new answer is the agent's, with its digest. Else, for a run its launch offered a learned workflow, its timeline
 *  (runner/learning-end.ts runPathOf, the agent calling the tool itself): `workflow` when its job did only that,
 *  `handed_back` when the agent went on, with the workflow it called last that ran and that call's digest (its call's
 *  record, runner/workflow-calls.ts workflowCallsOf). Any other run's path is `agent`, one whose learned calls were all refused
 *  included. Both read the run's rows less its feedback rounds' (withoutFeedbackRounds): a grade's
 *  round never moves the path. `cut` on a hand-back a restart cut (servedOf: the workflow's call ended `interrupted`),
 *  never one the workflow made itself. `entries`: the run's (runEntries), when the caller read them already. */
export async function runPathOverStore(store: Store, runId: string, started: RunLaunch["learning"], redact: (text: string) => string, entries?: readonly EntryLike[]): Promise<{ path: RunPath; workflow: string | null; digest?: string; promotion?: number; cut?: true }> {
  entries ??= await runEntries(store, runId, BACKGROUND_CONTEXT);
  // A platform call refused before it ran anything (at its gate, or by the tool: its record's `refused`) served nothing:
  // the run is classified as the agent's own calls say.
  const calls = workflowCallsOf(entries);
  const served = calls.some((call) => call.caller === "platform" && call.outcome === "refused") ? undefined : servedOf(entries);
  // A run offered no workflow, or whose every learned call was refused (none ran a node), is the agent's, whatever its
  // timeline shows of the refused calls (runPathOf reads a call and the agent going on after it as a hand-back).
  if (!served && (!started?.workflows?.length || (calls.length > 0 && calls.every((call) => call.outcome === "refused")))) return { path: "agent", workflow: null };
  // The path is who wrote the run's final answer, read on the job's own rows: a grade's feedback round asks the agent no
  // turn of the job's, so its words and its rows never change it (withoutFeedbackRounds).
  const rows = withoutFeedbackRounds(await runTimeline(store, runId, BACKGROUND_CONTEXT, { settled: false, caps: { text: Number.POSITIVE_INFINITY } }));
  // One the workflow answered stays `workflow` while that answer is the run's last (servedAnswerStands): a follow-up that
  // ended with no new answer of the agent's keeps it; one the agent answered anew is `handed_back`.
  if (served) {
    // The workflow's answer as it produced it (its journal's), and as a follow-up showed it to the agent (cut by the
    // runner's `redact`, adapter-loop.ts servedAnswerText): an agent that says it again leaves the path the workflow's.
    const answer = servedAnswerOf(entries)?.answer ?? "";
    const alone = served.outcome === "answered" && servedAnswerStands(answer, rows, redact(answer));
    return { path: alone ? "workflow" : "handed_back", workflow: served.workflow, ...(served.digest ? { digest: served.digest } : {}), ...(served.promotion !== undefined ? { promotion: served.promotion } : {}), ...(served.cut ? { cut: true as const } : {}) };
  }
  const path = runPathOf(rows);
  if (path === "agent") return { path, workflow: null };
  // The workflow its agent called last that ran (its call's record), and only a name the launch offered (offeredName),
  // as every view of the run names it; none for a call that ran no workflow (a name it does not have, a gate's refusal).
  // That call served the run as the platform's would have: the run carries its record's digest, so the ledger counts it
  // a served run of that revision (a share of its spend, its took-over mark) and the money rule and the audits read it
  // at that digest.
  if (calls.length) {
    const call = calls.filter((one) => one.caller === "agent" && one.outcome !== "refused").at(-1);
    const workflow = offeredName(call?.workflow ?? null, started?.workflows);
    return { path, workflow, ...(workflow !== null && call ? { digest: call.digest } : {}) };
  }
  // A run that keeps no call record at all (a connected agent's: its SDK runs the workflow, the server keeps its events)
  // names the one its last learned_workflow call asked for by name (callArgsOf), and no digest: its events never say
  // which revision ran.
  const asked = [...callArgsOf(entries).values()].findLast((call) => WORKFLOW_CALLS.has(call.tool) && typeof call.args.name === "string")?.args.name;
  return { path, workflow: offeredName(typeof asked === "string" ? asked : null, started?.workflows) };
}

/** The run-record fields run `runId`'s end writes for its path (runner/workflow-first.ts pathMetrics), the one writer
 *  every harness's end calls: the run's entries read once (runEntries, every conversation: a call's booking is read),
 *  classified (runPathOverStore, for a run that learns) and kept with its calls (`workflow_calls`) and why its ending
 *  claim's first choice did or did not serve (`choice`, firstChoice's reason). `redact`: the run's cut, as its
 *  follow-up showed a served answer. */
export async function runPathMetricsOverStore(store: Store, runId: string, launch: RunLaunch, { redact, choice }: { readonly redact: (text: string) => string; readonly choice?: FirstReason }): Promise<ReturnType<typeof pathMetrics>> {
  if (!launch.learning && !launch.audit) return {};
  const entries = await runEntries(store, runId, BACKGROUND_CONTEXT);
  const classified = launch.learning ? await runPathOverStore(store, runId, launch.learning, redact, entries) : undefined;
  return pathMetrics(launch, classified, entries, choice);
}

/** A run's path and learned workflow as its record keeps them (`metrics`: runPathOverStore at its end); `agent` for a run
 *  that does not learn (its launch has no learning start: its record names none). Undefined for a run that learns whose
 *  record names none: its end wrote no path (its patch was late or failed, or no runner wrote its end), and what it took
 *  is not known. Only a workflow its launch offered is named. */
function pathOfRow(metrics: unknown, started: RunLaunch["learning"]): { path: RunPath; workflow: string | null } | undefined {
  const m = (metrics ?? {}) as { path?: unknown; workflow?: unknown };
  const named = RUN_PATHS.includes(m.path as RunPath);
  if (!named && started) return undefined;
  const path = named ? (m.path as RunPath) : "agent";
  return { path, workflow: path === "agent" || typeof m.workflow !== "string" ? null : offeredName(m.workflow, started?.workflows) };
}

/** The path a run's views say it took (GET /runs/{id} and each runs list row: `path`, and `workflow`), read off its record
 *  as the cost per run reads it (pathOfRow, revisionOfRow: the ledger read's own, so the run views and GET
 *  .../learning/cost never disagree). `path` is null for a run not ended, a workflow revision's run, and a run that learns
 *  whose record names none; `workflow` names the learned workflow and its revision only on a run it served (path
 *  `workflow` or `handed_back`; the name only when its launch offered one, the digest null when its record names none,
 *  and whether its answer re-picked, repickOfRow), else null. `workflow_calls`: every learned workflow call its record
 *  keeps (learning-cost.ts workflowCallsIn: the platform's and the agent's, each with its digest, caller, outcome and
 *  booked $), none when it made none, null where `path` is; `first_choice`: why its ending claim's first choice served
 *  or did not (runner/workflow-first.ts FIRST_REASONS), null where its record names none. */
export function pathViewOf(run: Pick<RunRecord, "metrics" | "state">, kind: string, started: RunLaunch["learning"]): { path: RunPath | null; workflow: { name: string | null; digest: string | null; repick: Repick | null } | null; workflow_calls: WorkflowCall[] | null; first_choice: FirstReason | null } {
  const placed = kind === "workflow" || !FINAL_STATES.includes(run.state) ? undefined : pathOfRow(run.metrics, started);
  const served = placed && SERVED_PATHS.includes(placed.path);
  const chose = (run.metrics as { first_choice?: unknown } | null | undefined)?.first_choice;
  return {
    path: placed?.path ?? null,
    workflow: served ? { name: placed.workflow, digest: revisionOfRow(run)?.digest ?? null, repick: repickOfRow(run) } : null,
    workflow_calls: placed ? workflowCallsIn(run.metrics) : null,
    first_choice: placed && FIRST_REASONS.includes(chose as FirstReason) ? (chose as FirstReason) : null,
  };
}

/** How a served run's answer re-picked (learn/check.ts: a quote miss re-picks it once before it hands back): `found` when
 *  its second pass found its quotes, `missed` when it still missed them. */
export type Repick = "found" | "missed";
/** Whether the workflow a run's record names re-picked its answer, from its metrics' loop rows (workflow-first.ts
 *  pathMetrics `loops`, LoopRow): its last re-pick loop (marked `repick`, learn/check.ts repickLabels) of that workflow
 *  that ran a second pass, found when its `until` held. Null when none did: an ordinary loop that ran twice is no
 *  re-pick, nor is a loop of another workflow the run called. */
function repickOfRow(row: Pick<RunRecord, "metrics">): Repick | null {
  const { workflow, loops } = (row.metrics ?? {}) as { workflow?: unknown; loops?: unknown };
  if (typeof workflow !== "string" || !Array.isArray(loops)) return null;
  const last = (loops as Partial<LoopRow>[]).findLast((loop) => loop?.repick === true && loop.workflow === workflow && typeof loop.iterations === "number" && loop.iterations >= 2);
  return last ? (last.met === true ? "found" : "missed") : null;
}

/** What a run's claims laid of the workflows it was offered (laidOf over its journal): read once for a settled run and kept
 *  by its epoch (settledLaid), else read now. */
async function journalLaidOf(store: Store, run: { readonly id: string; readonly state: string; readonly epoch: number }): Promise<Laid> {
  const read = async () => laidOf(await runEntries(store, run.id, BACKGROUND_CONTEXT));
  return FINAL_STATES.includes(run.state as never) ? settledLaid(store, run.id, run.epoch, read) : read();
}

/** What a run's rounds past its first say of its time to the answer; undefined for a run with one round, or none.
 *  `reopened`: a message opened it again after its first end. A grade's round (runner/feedback-round.ts) does no work of
 *  the job's, so a run with those alone keeps `answered_at`, its first round's (absent when that round kept none). */
type LaterRounds = { readonly reopened: boolean; readonly answered_at?: string };
async function laterRoundsOf(store: Store, records: RunRecords, run: { readonly id: string; readonly state: string; readonly epoch: number }): Promise<LaterRounds | undefined> {
  if (((await records.learning.proposal(run.id))?.round ?? 1) < 2) return undefined;
  const read = () => journalReopened(store, run.id);
  const reopened = await (FINAL_STATES.includes(run.state as never) ? settledReopened(store, run.id, run.epoch, read) : read());
  const first = answeredOf((await records.learning.proposal(run.id, 1))?.proposal);
  return { reopened, ...(first ? { answered_at: first.answered_at } : {}) };
}
/** Whether a run's job took a message after the run's first end, by its journal: a grade's words are a FEEDBACK entry, and
 *  no message (withoutFeedbackRounds), nor are the end-of-run turn's asks or a subagent's task. */
async function journalReopened(store: Store, runId: string): Promise<boolean> {
  const records = await journalRecords(store.readJournal(runId, SERVED_JOURNAL), BACKGROUND_CONTEXT);
  const ended = inLogOrder(records.entries).find((entry) => entry.kind === KINDS.end)?.id;
  if (ended === undefined) return false;
  const rows = withoutFeedbackRounds(await runTimeline(store, runId, BACKGROUND_CONTEXT, {}, records));
  return rows.some((row) => row.agent_label !== LEARNING_LABEL && !row.parent_tool_use_id && isMessageRow(row) && Number(row.id.split(":")[1]) > ended);
}

/** `name` when it is one of the learned workflows the run's launch offered, else null. */
const offeredName = (name: string | null, offered: readonly string[] | undefined) => (name !== null && offered?.includes(name) ? name : null);

const SETTLED_READS_MAX = 4096;
/** A cache of what a settled run's journal says, by store and run id with the run's epoch: a claim and a run's end each
 *  move the epoch, and only a claim writes to its journal, so a settled run's reads hold until the next claim of it. At
 *  most SETTLED_READS_MAX runs a store, the oldest read dropped first. A read in flight is kept too, so two reads of the
 *  agent at once (its page and its tab) walk a run's journal once; one that fails is dropped, for the next to read. */
function settledCache<T>(): (store: Store, runId: string, epoch: number, read: () => Promise<T>) => Promise<T> {
  const byStore = new WeakMap<Store, Map<string, { readonly epoch: number; readonly value: Promise<T> }>>();
  return (store, runId, epoch, read) => {
    const runs = byStore.get(store) ?? new Map<string, { readonly epoch: number; readonly value: Promise<T> }>();
    byStore.set(store, runs);
    const kept = runs.get(runId);
    if (kept && kept.epoch === epoch) return kept.value;
    const value = read();
    const entry = { epoch, value };
    runs.delete(runId);
    runs.set(runId, entry);
    if (runs.size > SETTLED_READS_MAX) runs.delete(runs.keys().next().value!);
    value.catch(() => { if (runs.get(runId) === entry) runs.delete(runId); });
    return value;
  };
}
const settledLaid = settledCache<Laid>();
const settledReopened = settledCache<boolean>();

/** What a run's claim laid of its learning seed: the learned workflows it was given, by name. */
type Laid = { readonly workflows: readonly string[]; readonly withheld: readonly Withheld[] };
/** What every claim of a run laid, from its learningLaid entries, each name once, and what the launch hook's host
 *  withheld at any of them (runner/learning-served.ts), each item once, `refused` where any claim's host refused it. None
 *  laid when it has no entry. */
export function laidOf(entries: readonly Pick<EntryLike, "kind" | "data">[]): Laid {
  const workflows = new Set<string>();
  for (const entry of entries) {
    if (entry.kind !== KINDS.learningLaid) continue;
    const data = (entry.data ?? {}) as { workflows?: unknown };
    for (const name of Array.isArray(data.workflows) ? data.workflows : []) if (typeof name === "string") workflows.add(name);
  }
  return { workflows: [...workflows], withheld: withheldOf(entries) };
}

/** What every round of run `runId` spent when a follow-up opened it again (learn/ledger.ts roundsSpentIn): when its first
 *  round's job answered and what the job cost to then, and the look-backs of every round added up (null once one is
 *  unknown); undefined for a run with one round, or none that answered. */
export async function roundsSpendOf(store: Pick<RunRecords, "learning">, runId: string): Promise<Answered | undefined> {
  return roundsSpentIn((await roundsOf(store, runId)).map((one) => one.proposal));
}

/** What a run's learning end tells its impact: how it ended and when, the corrections and workflows it started from, when
 *  its job answered and its costs once it looked back (a look-back of 0 for an ended one that did not). `later`: what
 *  its rounds past the first say of that time (laterRoundsOf): none for a run a message opened again (null: learning-run.ts
 *  secondsOf), the first round's for one with grades' rounds alone. */
export function impactLearningOf(end: RunLearningEnd, started: RunLaunch["learning"], laid: Laid | undefined, rounds?: Answered, rowUsd: number | null = null, later?: LaterRounds): ImpactLearning {
  const over = end.state === "merged" || end.state === "dropped";
  // A run a follow-up opened again: its job is all its row spent but every round's look-back (a follow-up's turns are the
  // job's), as its cost per run reads it (roundsLooked).
  const { answered_at: lookedAt, ...costs }: Partial<Answered> = rounds ? roundsLooked(rounds, rowUsd) : end.answered_at !== undefined ? { answered_at: end.answered_at, job_cost_usd: end.job_cost_usd ?? null, look_back_usd: end.look_back_usd ?? null } : over ? { look_back_usd: 0 } : {};
  const answeredAt = later ? (later.reopened ? null : later.answered_at) : lookedAt;
  const corrections = started ? correctionCount(started.section) : 0;
  return {
    state: end.state, reason: end.reason, at: end.at,
    ...(corrections ? { seed_corrections: corrections } : {}), ...(laid?.workflows.length ? { seed_workflows: laid.workflows.length } : {}), ...costs, ...(answeredAt !== undefined ? { answered_at: answeredAt } : {}),
  };
}

/** What a run's job did with the learned workflows its launch offered it (GET /runs/{id}/learning `used`): each learned
 *  workflow the job called, by the call's `name` (callArgsOf), how many calls and how many failed. The end-of-run turn's
 *  rows are left out. */
export type LearnedUse = { readonly workflows: readonly { readonly name: string; readonly calls: number; readonly failed: number }[] };
/** learned_workflow by every name a harness calls it (runner/learning-end.ts LEARNED_NAMES). */
const WORKFLOW_CALLS = new Set(["learned_workflow", "mcp__hands__learned_workflow"]);
/** Each tool call of a run's journal, by its call's id: its tool and the arguments it was called with, as recorded (pi's
 *  call in its assistant entry, a CLI harness's in its record's call start). A timeline row's input preview is cut and
 *  for some tools absent, so what a call ran is read from these. */
export function callArgsOf(entries: readonly EntryLike[]): Map<string, { tool: string; args: Record<string, unknown> }> {
  const out = new Map<string, { tool: string; args: Record<string, unknown> }>();
  const argsOf = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
  for (const entry of entries) {
    if (entry.kind === "pi.assistant") {
      for (const part of ((entry.model?.[0] as { content?: unknown } | undefined)?.content ?? []) as { type?: string; id?: string; name?: string; arguments?: unknown }[]) {
        if (part?.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") out.set(part.id, { tool: part.name, args: argsOf(part.arguments) });
      }
    } else if (entry.kind === KINDS.callStart) {
      const data = (entry.data ?? {}) as { callId?: unknown; tool?: unknown; input?: unknown; workflow?: unknown };
      // An SDK learned_workflow start stored withheld names its workflow apart from its input (CallStartData.workflow).
      if (typeof data.callId === "string" && typeof data.tool === "string") out.set(data.callId, { tool: data.tool, args: typeof data.workflow === "string" ? { name: data.workflow } : argsOf(data.input) });
    }
  }
  return out;
}

/** The learned workflows a run's job called (LearnedUse), over its timeline rows less the end-of-run turn's (`reflect`). */
export function learnedUseOf(reflect: Pick<Reflect, "after" | "until"> | undefined, rows: readonly TimelineEvent[], args: ReadonlyMap<string, { tool: string; args: Record<string, unknown> }> = new Map()): LearnedUse {
  const job = rows.filter((row) => !reflects(reflect as Reflect | undefined, row.id));
  const results = new Map(job.flatMap((row) => (row.kind === "tool_result" && row.tool_use_id ? [[row.tool_use_id, row.tool_status] as const] : [])));
  const models = modelsOwn(job);
  const workflows = new Map<string, { calls: number; failed: number }>();
  for (const row of job) {
    if (row.kind !== "tool_use" || !models(row) || !row.tool_use_id) continue;
    const call = args.get(row.tool_use_id);
    if (!call || !WORKFLOW_CALLS.has(call.tool) || typeof call.args.name !== "string") continue;
    const seen = workflows.get(call.args.name) ?? { calls: 0, failed: 0 };
    seen.calls += 1;
    // Only a result that says so: a call with no result yet (one still running) is no failure.
    if (results.get(row.tool_use_id) === "failed") seen.failed += 1;
    workflows.set(call.args.name, seen);
  }
  return { workflows: [...workflows].map(([name, seen]) => ({ name, ...seen })) };
}

/** Run `runId`'s learning start as its launch records it (run-launch.ts learningStartOf, the one reader): its seed sha,
 *  its # Learned section and its workflows; undefined when the run does not learn or has no launch. */
async function learningStartOfRun(store: Pick<RunRecords, "runs">, runId: string): Promise<RunLaunch["learning"]> {
  // The agent's narrow read (agentRecordsOf) answers when the run is in it; a missing launch reads as a run that does not learn.
  if (store.runs.learningStart) return store.runs.learningStart(runId).catch(() => undefined);
  const row = await store.runs.launch(runId).catch(() => undefined);
  const launch = row ? readLaunchBody(row.body) : undefined;
  return launch ? learningStartOf(launch) : undefined;
}

/** The learning of a run that only uses what its agent learned (`learning: "use"`): seeded while it runs, as a run that
 *  learns is; dropped `use` once it ended, since it is never asked what to keep. */
export function usedOnly(started: NonNullable<RunLaunch["learning"]>, terminal: boolean, at: string): RunLearningEnd {
  // A start that could not be made (a folder unreadable) handed the run nothing: said so from its start, as the end hook
  // says it for a run that learns, never "seeded" and then `use`. No proposal is written for it.
  if (seedFailed(started)) {
    return { state: "dropped", reason: "seed_failed", detail: said.stopped(seedStopped(started.seedFailed)), at };
  }
  return terminal ? { state: "dropped", reason: "use", detail: said.use, at } : { state: "seeded", reason: null, detail: said.seeded(correctionCount(started.section), started.workflows?.length ?? 0), at };
}

/** GET /runs/{id}/learning from the one store, in the shape the route gives (learning-routes.ts runLearningBody): the
 *  run's learning end (runLearningEnd) and the seed it started from as its launch records it, what it held for its
 *  owner's OK as it stands at its agent's newest save (`statuses`, learning-routes.ts statusesOf, read only when it held
 *  something; none: as the merge wrote it), settled once the run is final. Null when the run kept no learning. */
export async function runLearningOverStore(store: Store, runId: string, shown: Shown, secrets: readonly string[], statuses?: (agentId: string) => Promise<ReadonlyMap<string, ItemStatus> | undefined>) {
  const started = await learningStartOfRun(store, runId);
  const row = await store.runs.get(runId);
  const settled = row !== undefined && FINAL_STATES.includes(row.state);
  // A run that only uses what its agent learned keeps no proposal: its learning is its start (seeded, then dropped `use`
  // once it ended), the same words its run view gives.
  const end = (await runLearningEnd(store, runId)) ?? (started?.use && row ? usedOnly(started, settled, timeOf(row.endedAt ?? row.startedAt)) : null);
  if (!end) return null;
  // A kept compile's promotion (learn/promote.ts), as the agent's records say now: unread, it stays undecided.
  if (end.compiled?.digest && row) {
    const promoted = promotedOf(await promotionsOf(store.learning, row.agentId).catch(() => []), end.compiled.workflow, end.compiled.digest);
    if (promoted !== undefined) end.compiled = { ...end.compiled, promoted };
  }
  const used = !!started?.workflows?.length;
  const [reflect, rows, entries] = used ? await Promise.all([runReflect(store, runId, BACKGROUND_CONTEXT), runTimeline(store, runId, BACKGROUND_CONTEXT, { settled }), runEntries(store, runId, BACKGROUND_CONTEXT)]) : [undefined, [], []];
  const current = holdsForOk(end) && row && statuses ? currentLearning(end, await statuses(row.agentId)) : end;
  // What the launch hook's host withheld of what the run would have been given (runner/learning-served.ts), at any claim.
  const { withheld } = used ? laidOf(entries) : started && row ? await journalLaidOf(store, row) : { withheld: [] };
  const learnedChars = withheld.some(({ item }) => item === CORRECTIONS_ITEM) ? 0 : (started?.section.length ?? 0);
  const body = runLearningBody({ id: runId, learning: current, seed: started?.seed ?? null, seedFailed: started?.seedFailed ?? null, seedWaited: started?.waited ?? null, learnedChars, settled, used: learnedUseOf(reflect, rows, callArgsOf(entries)), withheld }, shown, secrets);
  // The run's own grade (PUT /runs/{id}/grade), as its agent keeps it and the PUT answered it, with the round it opened.
  // Never its `expected` (a person's words, uncut), nor its label (not kept). Its workflow's name is cut as every other
  // learning name is (`shown.name`): a secret registered after the grade never shows here.
  const grade = row ? (await gradesOf(store.learning, row.agentId).catch(() => [])).find((one) => one.run === runId) : undefined;
  if (!grade) return body;
  const { expected: _, ...graded } = gradeView(grade);
  // How that round stands, from the run's journal and its steer's row (feedbackStatus: its words taken, then the run's
  // end; or the steer refused by an end that came first), never the API server's `graded_at` against the runner's
  // `ended_at`. A journal or a row that can't be read fails the read (the console retries it), never says running.
  // null for a grade that opened none.
  const command = grade.feedback ? grade.feedbackCommand : undefined;
  const status = command === undefined ? null : feedbackStatus(
    used ? entries : await runEntries(store, runId, BACKGROUND_CONTEXT),
    await store.commands(runId, command - 1).then((rows) => rows.find((one) => one.id === command)),
  );
  return { ...body, graded: { ...graded, workflow: graded.workflow === null ? null : shown.name(graded.workflow), feedback_status: status } };
}
