// The run-row reads the server makes, over the one store (design 2.1): the same answers the old per-run store gave — list
// the runs, read a run, a run by its origin key — from A's runs, agents, revisions and origins. The row's shape is the one
// the v2 API serves, nothing renamed: a run's state from A's state and an ended run's outcome, times ISO in UTC, a run's
// archive its own or its agent's, and where an imported run came from. A run that has not ended shows the spend booked so
// far (read from its journal, the same figure the cap holds it to), since cost_usd is written only at the end; an ended run
// shows its stored cost. These reads carry no secret text; the server's view layer cuts what it serves (an error, a review,
// the rows) by the run's handed sign-ins.
import type { Context } from "@earendil-works/chord/context";
import { decodeRunLife } from "../store/run-life.js";
import { type ImportedFrom, type RunLabels, type RunRow, stoppedByPerson, type Store } from "../store/store.js";
import { metersOverStore, type SpendJournal, spendOverStore, spendReads } from "./cap.js";
import { type CostBasis, storedBasisOf } from "../runner/metrics.js";

/** A revision's kind, as the row names it. */
export type RevisionKind = "agentic" | "workflow";
/** The run state the v2 API serves, as the old store kept it: a non-terminal run is 'running' (the live view refines its
 *  status); an escalated run finished its work and waits for a person. */
export type RunReadState = "running" | "completed" | "failed" | "stopped" | "escalated";

/** A run as the list and the read answer it (the old RunRow): an unset optional field is absent, never null. */
export interface RunRowView {
  readonly id: string;
  readonly agent: string;
  readonly revision: string;
  readonly kind: RevisionKind;
  readonly state: RunReadState;
  readonly startedAt: string;
  readonly endedAt?: string;
  /** What the run cost (a run still going: its booked-so-far spend); absent when unknown, and absent when an ended run's
   *  stored cost is only the most it can have cost (`costAtMostUsd`), as the store's row reads it (RunRow.costUsd). */
  readonly costUsd?: number;
  /** An ended run's stored cost when that is the most it can have cost, not its cost (RunRow.costAtMostUsd): said "at
   *  most", never summed as spend. Absent otherwise. */
  readonly costAtMostUsd?: number;
  /** How its cost was reached (metrics.ts CostBasis): a run still going, by its booking so far; an ended one, as its end
   *  stored it (storedBasisOf). */
  readonly costBasis: CostBasis;
  readonly summary?: string;
  readonly archivedAt?: string;
  readonly importedFrom?: ImportedFrom;
}

const isoOf = (ms: number): string => new Date(ms).toISOString();

/** A run's v2 state from A's state and its outcome: an escalation reads 'escalated', a plain completion 'completed';
 *  stopped and failed are their own; queued, running and parked read 'running', and so does an agentic run a person
 *  stopped (`kind`: its revision's), whose turn ended and never the run, as main's stop leaves one (runs.ts statusOf: a
 *  stopped run is input_required and idle). A cancel, a workflow's stop and an imported run's read 'stopped'. */
export function runReadState(run: RunRow, kind: RevisionKind): RunReadState {
  const life = decodeRunLife(run, kind);
  switch (life.tag) {
    case "ended":
      return life.row.outcome === "escalated" ? "escalated" : "completed";
    case "cancelled":
      return "stopped";
    case "failed":
      return "failed";
    case "queued":
    case "ready":
    case "running":
    case "parked":
    case "idle":
      return "running";
  }
}

/** An ended run's cost as every reader shows it (its read, the list, its usage row, the stats, analytics and usage report):
 *  its stored cost, else the catalog's estimate an import kept beside it (import.ts `metrics.costUsdEst`, basis catalog)
 *  for a session its source did not price. The stored column stays unknown, since no one recorded that amount; the
 *  estimate reads as the server's own figures do, an estimate. A recorded cost always wins; with neither, null. */
export function costOfRun(run: Pick<RunRow, "costUsd" | "metrics">): number | null {
  if (run.costUsd !== null) return run.costUsd;
  const est = (run.metrics as { costUsdEst?: unknown } | null)?.costUsdEst;
  return typeof est === "number" && Number.isFinite(est) && est >= 0 ? est : null;
}

/** A run row as the server serves it, with its agent's archive time (for the coalesce), its revision's kind, and its cost
 *  (the booked-so-far spend for a run not ended, else costOfRun). */
function viewOf(run: RunRow, agentArchivedAt: number | null, kind: RevisionKind, state: RunReadState, cost: number | null, basis: CostBasis | undefined): RunRowView {
  const archivedAt = run.archivedAt ?? agentArchivedAt;
  // A run that reads running has no end to show: a person's stop keeps its time and words in the store, for its reopen
  // to clear, and the run is not over.
  const over = state !== "running";
  return {
    id: run.id,
    agent: run.agentId,
    revision: run.revisionId,
    kind,
    state,
    startedAt: isoOf(run.startedAt),
    ...(over && run.endedAt !== null ? { endedAt: isoOf(run.endedAt) } : {}),
    ...(cost !== null ? { costUsd: cost } : {}),
    ...(over && run.costAtMostUsd !== null ? { costAtMostUsd: run.costAtMostUsd } : {}),
    costBasis: basis ?? storedBasisOf(over ? run.metrics : undefined, cost ?? run.costAtMostUsd),
    ...(over && run.summary !== null ? { summary: run.summary } : {}),
    ...(archivedAt !== null ? { archivedAt: isoOf(archivedAt) } : {}),
    ...(run.importedFrom !== null ? { importedFrom: { source: run.importedFrom.source, session: run.importedFrom.session } } : {}),
  };
}

/** A per-call reader of agents' archive times and revisions' kinds (each looked up once) and a run's cost. */
function joins(store: Store, context: Context, journal?: SpendJournal) {
  const agentArchived = new Map<string, number | null>();
  const kinds = new Map<string, RevisionKind>();
  return {
    async of(run: RunRow): Promise<RunRowView> {
      if (!agentArchived.has(run.agentId)) agentArchived.set(run.agentId, (await store.agents.get(run.agentId))?.archivedAt ?? null);
      if (!kinds.has(run.revisionId)) kinds.set(run.revisionId, ((await store.agents.revision(run.revisionId))?.kind as RevisionKind) ?? "agentic");
      // A run that has not ended shows what it has spent so far over the journal (spentOverStore: never the hold of a step
      // still running), since cost_usd is written only at the end; an ended run shows its stored cost (costOfRun), its
      // basis as its end stored it (an imported run's catalog estimate reads as an estimate: storedBasisOf).
      const kind = kinds.get(run.revisionId)!;
      const state = runReadState(run, kind);
      const spend = state === "running" ? await spendOverStore(store, run.id, context, journal, stoppedByPerson(run, kind)) : { usd: costOfRun(run), basis: undefined };
      return viewOf(run, agentArchived.get(run.agentId)!, kind, state, spend.usd, spend.basis);
    },
  };
}

/** The runs, newest first; `agent`, `revision` and `labels` (every one held) narrow it. Archived runs are listed too (the
 *  server filters them), with the archive time coalesced onto each row, and a not-ended run's cost its booked-so-far spend. */
export async function listRuns(store: Store, filter: { agent?: string; revision?: string; labels?: RunLabels }, context: Context): Promise<RunRowView[]> {
  // Purged runs too: /usage sums their cost from their tombstones, as before their purge.
  const runs = await store.runs.list({
    purged: true,
    ...(filter.agent !== undefined ? { agentId: filter.agent } : {}),
    ...(filter.revision !== undefined ? { revisionId: filter.revision } : {}),
    ...(filter.labels !== undefined ? { labels: filter.labels } : {}),
  });
  const join = joins(store, context);
  const views: RunRowView[] = [];
  for (const run of runs) views.push(await join.of(run));
  return views;
}

/** One run with its agent's name; undefined for an unknown run. `journal`: how a running run's spend reads its journal
 *  (cap.ts SpendJournal; the fixed floor's light read when not given). */
export async function readRun(store: Store, runId: string, context: Context, journal?: SpendJournal): Promise<(RunRowView & { agentName: string }) | undefined> {
  const run = await store.runs.get(runId);
  if (!run) return undefined;
  const agent = await store.agents.get(run.agentId);
  const view = await joins(store, context, journal).of(run);
  return { ...view, agentName: agent?.name ?? run.agentId };
}

/** The reads readRun makes of run `runId`, made and nothing summed: its row, its agent, its revision, and a running run's
 *  spend's reads (spendReads), for a read-ahead (read-ahead.ts outsideSnapshot) whose build calls readRun, so the build
 *  finds each kept and a running run's spend is summed after the snapshot commits, never inside it. */
export async function readRunReads(store: Store, runId: string, context: Context, journal?: SpendJournal): Promise<{ agent: string; revision: string } | undefined> {
  const run = await store.runs.get(runId);
  if (!run) return undefined;
  await store.agents.get(run.agentId);
  const kind = ((await store.agents.revision(run.revisionId))?.kind as RevisionKind) ?? "agentic";
  if (runReadState(run, kind) === "running") await spendReads(store, runId, context, journal);
  return { agent: run.agentId, revision: run.revisionId };
}

/** Run `runId`'s revision kind and read state, as readRun reads them, from its row and its revision alone: a reader that
 *  needs no more of the run reads no spend (a running run's spend is its whole journal's). */
export async function runKindAndState(store: Store, runId: string): Promise<{ kind: RevisionKind; state: RunReadState } | undefined> {
  const run = await store.runs.get(runId);
  if (!run) return undefined;
  const kind = ((await store.agents.revision(run.revisionId))?.kind as RevisionKind) ?? "agentic";
  return { kind, state: runReadState(run, kind) };
}

/** Whether a run in read state `state` rests in a final one: any but running (an escalated run finished its work too).
 *  Absent, its state unknown: not final. */
export const finalReadState = (state: RunReadState | undefined): boolean => state !== undefined && state !== "running";

/** Run `runId`'s /usage meters as a purge keeps them on its tombstone (PurgeKept.meters): metersOverStore's, its final
 *  end's key-metered mark read when it rests in a final read state (finalReadState), as GET /usage reads it. */
export async function keptMetersOverStore(store: Store, runId: string, context: Context): ReturnType<typeof metersOverStore> {
  return metersOverStore(store, runId, context, { ended: finalReadState((await runKindAndState(store, runId))?.state) });
}

/** The run started under origin `key`, with the fingerprint recorded then (as the old runOfOrigin answered it); undefined
 *  when no run was started under the key. */
export async function runOfOrigin(store: Store, key: string): Promise<{ runId: string; existing: { fingerprint?: string } } | undefined> {
  const found = await store.runOfOrigin(key);
  if (!found) return undefined;
  return { runId: found.runId, existing: found.fingerprint === null ? {} : { fingerprint: found.fingerprint } };
}
