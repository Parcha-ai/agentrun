// A runner's change to its run's row under its claim, and the rows that ride in the same commit (the `also` rows: a post
// the run's moment owes a channel, what a channel was told; a command consumed is the journal's Staged.take). One code path for the store's own
// runs.update and for the journal's commit (store/journal), which stages the patch and calls this inside its own
// transaction: the run's end and its outbox rows commit with the journal's last entry, or none of them do. The fence is
// the first statement: `WHERE id = ? AND epoch = ?` changing no row throws Fenced, and the caller's transaction rolls back.
import { olderComputerKeyOf } from "../older-computer-key.js";
import { olderUnsavedEnd } from "../../computer-lost.js";
import { endsLive, forgetsRead } from "../live-place-keys.js";
import { atOnceKey, CapFenced, CENSUS_UNSCANNED, endedReason, Fenced, lastMessageId, NEVER_DELIVERED, RUNNER_STALE_MS, STOPPED_WHILE_SENDING, TOLD_AT_NEXT_OPENING, UNANSWERED_AT_CANCEL, WAKE_OPENS, WITHDRAWN_BY_STOP, type AlsoRow, type Claim, type ImportedFrom, type RunOutcome, type RunLabels, type RunPatch, type RunRow, type RunState } from "../store.js";
import { machineFailed, NOT_A_LEARNING_RUN, openableRun, reopenableRun } from "../run-life-sql.js";
import { FINAL_SQL, isFinalRunState } from "../run-states.js";
import { type Dialect, settledBody, SQLITE } from "../dialect.js";
import type { SqliteExecutor, SqliteValue, StoreConnection } from "./connection.js";
import { enqueueChannelPostForRun, recordChannelTold } from "../channel-outbox.js";
import { claimFence, storeNow, type StoreNow } from "../fence.js";
import { personSteer, restoreWorkerStart } from "./team-start.js";
import { readableJson, readLaunch, writeLaunch } from "./run-launch.js";
import { record, runEndOfLaunch } from "../../learn/ledger.js";
import { logLine } from "../../print.js";
import { wakeToldWith } from "../../run-wakes.js";
import { HOLD_TURN, KINDS, TURN_FIGURE_FIELD } from "../../runner/journal-kinds.js";
import { endRepairKey, pendingEndRepairMark } from "../end-repair-mark.js";
import { answersToOpenQuestion } from "./answer-at-stop.js";

/** Learning.byHandBefore on both stores (agent, the window's oldest run's start and id, how many): the agent's newest
 *  rows on the `agent` path (the one by-hand rule, learn/ledger.ts record) before that run, of a known cost, on no named
 *  disk, neither imported, archived, purged, a learning run nor a workflow revision's run (a standalone workflow's row is
 *  on the `agent` path, and the window, store-reads/learning.ts ledgerReadOf, leaves those runs out too). It walks
 *  schema.ts LEARNING_LEDGER_BY_HAND newest first and stops at `limit`: no sort of the agent's ledger. */
export const BY_HAND_BEFORE = `SELECT l.run_id, l.started_at, l.job_usd FROM learning_ledger l JOIN runs ON runs.id = l.run_id
  WHERE l.agent_id = ? AND l.path = 'agent' AND (l.started_at, l.run_id) < (?, ?) AND l.cost = 'known' AND l.job_usd IS NOT NULL
    AND runs.${NOT_A_LEARNING_RUN} AND runs.disk IS NULL AND runs.imported_from IS NULL AND runs.archived_at IS NULL AND runs.purged_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM revisions WHERE revisions.id = runs.revision_id AND revisions.kind = 'workflow')
  ORDER BY l.started_at DESC, l.run_id DESC LIMIT ?`;


/** The lock a write of a run's sign_in_handed and a sign-in's forget both take (Dialect.lockKey): the forget's check of
 *  the running runs' hashes and a launch's write of them are serialized, as SQLite's one writer serializes them. */
export const SIGN_IN_HANDED_LOCK = "sign_in_handed";

export type RunRecord = {
  id: string; agent_id: string; revision_id: string; state: RunState; epoch: number; runner: string | null; claimed_until: number | null;
  wake_at: number | null; backoff_until: number | null; cost_usd: number | null; cost_upper_bound: number; metrics: string | null; summary: string | null;
  outcome: string | null; archived_at: number | null; imported_from: string | null; sign_in_handed: string | null; labels: string | null; disk: string | null; started_at: number; ended_at: number | null;
  purged_at: number | null;
};

export const RUN_COLUMNS = "id, agent_id, revision_id, state, epoch, runner, claimed_until, wake_at, backoff_until, cost_usd, cost_upper_bound, metrics, summary, outcome, archived_at, imported_from, sign_in_handed, labels, disk, started_at, ended_at, purged_at";

/** A run's exact cost in SQL, for a query that reads runs.cost_usd itself (`alias`: its runs table's): NULL when the
 *  stored figure is only the most the run can have cost, as runOf reads it. Every raw read of the column goes through it. */
export const EXACT_COST_USD = (alias: string): string => `CASE WHEN ${alias}.cost_upper_bound = 1 THEN NULL ELSE ${alias}.cost_usd END`;

const costOf = (usd: number | null, bound: unknown): Pick<RunRow, "costUsd" | "costAtMostUsd"> =>
  usd !== null && Number(bound) === 1 ? { costUsd: null, costAtMostUsd: usd } : { costUsd: usd, costAtMostUsd: null };

/** The run row from its record. The stored cost splits here, once, for every reader: an exact cost (or null) is `costUsd`;
 *  a cost stored as the most the run can have cost (cost_upper_bound 1) is `costAtMostUsd` alone, and `costUsd` reads null,
 *  as for a cost no one knows. So a reader that sums or shows spend never reads a bound, with no check of its own. */
export const runOf = (r: RunRecord): RunRow => ({
  id: r.id, agentId: r.agent_id, revisionId: r.revision_id, state: r.state, epoch: r.epoch, runner: r.runner, claimedUntil: r.claimed_until,
  wakeAt: r.wake_at, backoffUntil: r.backoff_until, ...costOf(r.cost_usd, r.cost_upper_bound), metrics: r.metrics === null ? null : JSON.parse(r.metrics), summary: r.summary,
  outcome: (r.outcome as RunOutcome | null) ?? null, archivedAt: r.archived_at, importedFrom: r.imported_from === null ? null : (JSON.parse(r.imported_from) as ImportedFrom),
  signInHanded: r.sign_in_handed === null ? null : (JSON.parse(r.sign_in_handed) as string[]), labels: r.labels === null ? {} : (JSON.parse(r.labels) as RunLabels),
  disk: r.disk, startedAt: r.started_at, endedAt: r.ended_at, purgedAt: r.purged_at ?? null,
});

/** Applies `patch` to the claim's run, then writes `also`, through `tx` (an open transaction's handle). Fenced, with nothing
 *  of it written once the caller rolls back, when the run's epoch is not the claim's or the claim's lease ran out before
 *  `now` (the store's clock, read in the transaction). A final state with no `endedAt` is stamped `now`, and releases the
 *  run in the same statement. `dialect`: the connection's (store/dialect.ts), SQLite's by default. `clock`: the deadlines'
 *  clock (fence.ts storeNow) the fence and left_running_at read; `now` bound by default. */
export async function applyRunPatch(tx: Pick<SqliteExecutor, "run" | "get" | "all">, claim: Pick<Claim, "runId" | "epoch">, patch: RunPatch, also: readonly AlsoRow[], now: number, dialect: Dialect = SQLITE, clock: StoreNow = storeNow(dialect, () => now)): Promise<RunRow> {
  const sets: string[] = [];
  const params: SqliteValue[] = [];
  const set = (column: string, value: SqliteValue) => (sets.push(`${column} = ?`), params.push(value));
  if (patch.state !== undefined) set("state", patch.state);
  // The bound beside the cost goes with it: a cost written without one is exact (or unknown), never a bound left from an
  // earlier end of the run.
  if (patch.costUsd !== undefined) {
    set("cost_usd", patch.costUsd);
    set("cost_upper_bound", patch.costUsd !== null && patch.costUpperBound === true ? 1 : 0);
  }
  if (patch.metrics !== undefined) set("metrics", patch.metrics === null ? null : JSON.stringify(patch.metrics));
  if (patch.summary !== undefined) set("summary", patch.summary);
  if (patch.outcome !== undefined) set("outcome", patch.outcome);
  // The runner writes the handed sign-in hashes at its claim, under the epoch fence: an array (never the pointers), or null.
  if (patch.signInHanded !== undefined) set("sign_in_handed", patch.signInHanded === null ? null : JSON.stringify([...patch.signInHanded]));
  if (patch.endedAt !== undefined) set("ended_at", patch.endedAt);
  else if (isFinalRunState(patch.state)) set("ended_at", now);
  // When the run leaves 'running' (parks or ends), stamp when: a Browserbase sign-in it held keeps its save lease for the
  // settle window after this (runs.update's save decision reads left_running_at). Queued is never set through a patch.
  if (patch.state !== undefined && patch.state !== "running" && patch.state !== "queued") sets.push(`left_running_at = ${clock.sql}`), params.push(...clock.params);
  // A write that makes the run final is its release, in the same statement: no runner, no lease, the epoch moved on by one
  // as release() moves it. From this commit the run reads ended and released at once, and a later release is a no-op.
  const ending = isFinalRunState(patch.state);
  if (ending) sets.push("runner = NULL", "claimed_until = NULL", "epoch = epoch + 1");
  // Nothing to change still proves the claim: the row comes back only under it, its epoch the claim's and its lease not
  // run out (claimed_until on this store's clock, the one that set it).
  const assignments = sets.length ? sets.join(", ") : "epoch = epoch";
  const fence = claimFence(claim, clock);
  // A write of the handed hashes and a sign-in's forget (which checks them) never interleave (SIGN_IN_HANDED_LOCK).
  if (patch.signInHanded !== undefined) await dialect.lockKey(tx, SIGN_IN_HANDED_LOCK);
  const row = await tx.get<RunRecord>(`UPDATE runs SET ${assignments} WHERE ${fence.where} RETURNING ${RUN_COLUMNS}`, ...params, ...fence.params);
  if (!row) throw new Fenced(claim.runId, claim.epoch);
  // The turn finished during shutdown. A final commit releases the claim itself, so no later
  // release can clear the provisional drain. A park can likewise outlive its runner.
  if (ending || patch.state === "parked") {
    await tx.run("UPDATE run_attempts SET cut = NULL WHERE run_id = ? AND epoch = ? AND cut = 'drain'", claim.runId, claim.epoch);
  }
  // Released, the run holds nothing a runner showed: its run_live row goes in the same transaction, so a run read ended
  // never shows a running tool or a partial answer beside it.
  if (ending) await tx.run("DELETE FROM run_live WHERE run_id = ?", claim.runId);
  // And the place its person shared while it worked (live-place.ts), which a park ends too, unless it says otherwise.
  if (ending || (patch.state === "parked" && !patch.sharesOn)) await tx.run(...endsLive(claim.runId, ending ? "done" : "other"));
  // And its computer sessions' viewer hand-overs, every kind: a run read ended never names a viewer.
  if (ending) await tx.run("DELETE FROM computer_viewers WHERE run_id = ?", claim.runId);
  // And its agent sessions' hand-overs (agent-attach.ts): a run read ended takes no attach.
  if (ending) await tx.run("DELETE FROM agent_attaches WHERE run_id = ?", claim.runId);
  for (const each of also) {
    switch (each.table) {
      case "channel_posts":
        await enqueueChannelPostForRun(tx, claim.runId, each.row, now);
        break;
      case "channel_told":
        await recordChannelTold(tx, each.row.channel, claim.runId, each.row.marker, now);
        break;
      // The run's kept learning of one round, of the run's own agent; kept once a round (an end replayed after a crash
      // keeps the first). A compile spend or a job it keeps pending (learn/ledger.ts lookBackSettledOf, jobSettledOf) is
      // stamped with this end's epoch (the row's as this patch left it): it settles from this end's cost alone, never a
      // later end's.
      case "learning_proposals": {
        const proposal = each.row.proposal as Record<string, unknown> | null | undefined;
        const marked = proposal && typeof proposal === "object" ? proposal : undefined;
        const kept = marked ? { ...marked, ...(marked.look_back_pending === true ? { look_back_epoch: Number(row.epoch) } : {}), ...(marked.job_pending === true ? { job_epoch: Number(row.epoch) } : {}) } : proposal;
        await tx.run(
          "INSERT INTO learning_proposals (run_id, round, agent_id, turn, proposal, created_at) SELECT id, ?, agent_id, ?, ?, ? FROM runs WHERE id = ? ON CONFLICT (run_id, round) DO NOTHING",
          each.row.round ?? 1, JSON.stringify(each.row.turn ?? null), JSON.stringify(kept ?? null), now, claim.runId,
        );
        break;
      }
    }
  }
  const run = runOf(row);
  // A run this patch leaves ended has its ledger row and spend rows (learn/ledger.ts record) in this same commit, over
  // every round its learning kept, this patch's included: an end, a later end after a follow-up and a patch of an ended
  // run's metrics each write them whole again.
  if (isFinalRunState(run.state)) await recordLedger(tx, run, now);
  // An end written with its cost or metrics unknown for want of an answer: its repair's mark, pending, in this same commit
  // (RunPatch.endRepair), at the ended row's epoch. A mark an earlier end of the run left is replaced.
  if (ending && patch.endRepair) {
    const { runner, cost, metrics, forMs } = patch.endRepair;
    const mark = JSON.stringify(pendingEndRepairMark(run.epoch, runner, cost, metrics, now, now + forMs));
    await tx.run("INSERT INTO settings (key, value, connector_id, updated_at) VALUES (?, ?, NULL, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, connector_id = excluded.connector_id, updated_at = excluded.updated_at", endRepairKey(claim.runId), mark, now);
  }
  return run;
}

/** Writes run `run`'s ledger row and spend rows (learn/ledger.ts record) through `tx`, from its row and every round its
 *  learning kept, in place of any it had: the one writer of learning_ledger and learning_spend (a run's end, a heal of
 *  its cost, an import, and the server's open: backfillLedger). */
export async function recordLedger(tx: Pick<SqliteExecutor, "run" | "all" | "get">, run: RunRow, now: number): Promise<void> {
  const rounds = (await tx.all<{ round: number; proposal: string }>("SELECT round, proposal FROM learning_proposals WHERE run_id = ? ORDER BY round", run.id))
    .map((one) => ({ round: Number(one.round), proposal: JSON.parse(one.proposal) as unknown }));
  // An audit's shadow is booked on the run its launch audits, whatever its end named (one that failed first names none);
  // a check's replay is its revision's check (on the key its launch names) whatever its end named; a run whose end named
  // no path is the agent's when its launch does not learn (learn/ledger.ts runEndOfLaunch).
  const body = (await readLaunch(tx, run.id).catch(() => undefined))?.body;
  const { row, spend, settled, lookBack } = record(runEndOfLaunch(run, rounds, body));
  // The newest round's compile spend or job its step left pending, settled by the run's cost at this end: kept on the
  // round now, so a later end of the run (whose cost is no longer this round's) reads the figure, never the pending mark.
  if (lookBack) await tx.run("UPDATE learning_proposals SET proposal = ? WHERE run_id = ? AND round = ?", JSON.stringify(lookBack.proposal), run.id, lookBack.round);
  // A job its round kept unknown (a request not metered yet when it answered) that the run's cost settles now: said once,
  // when no row of the run held a job's figure before (its end's, or the heal of an unknown cost after it). A write of it
  // again (a later end, a pass of the server's open) holds one already and says nothing.
  const before = settled ? await tx.get<{ job_usd: number | null }>("SELECT job_usd FROM learning_ledger WHERE run_id = ?", run.id) : undefined;
  if (settled && (before?.job_usd ?? null) === null) console.log(logLine("ledger_settled", { run: run.id, agent: run.agentId, job_usd: row.jobUsd! }));
  await tx.run(
    `INSERT INTO learning_ledger (run_id, agent_id, started_at, path, workflow, digest, not_served, job_usd, look_back_usd, cost, workflow_calls) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (run_id) DO UPDATE SET agent_id = excluded.agent_id, started_at = excluded.started_at, path = excluded.path, workflow = excluded.workflow, digest = excluded.digest,
        not_served = excluded.not_served, job_usd = excluded.job_usd, look_back_usd = excluded.look_back_usd, cost = excluded.cost, workflow_calls = excluded.workflow_calls`,
    row.runId, row.agentId, row.startedAt, row.path, row.workflow, row.digest, row.notServed, row.jobUsd, row.lookBackUsd, row.cost, JSON.stringify(row.workflowCalls),
  );
  await tx.run("DELETE FROM learning_spend WHERE run_id = ?", run.id);
  for (const one of spend) {
    await tx.run(
      "INSERT INTO learning_spend (run_id, kind, round, agent_id, of_run, workflow, digest, usd, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      one.runId, one.kind, one.round, one.agentId, one.ofRun, one.workflow, one.digest, one.usd, now,
    );
  }
}

/** A final run, not purged (its purge took its row). */
const FINAL_KEPT = `state IN (${FINAL_SQL}) AND purged_at IS NULL`;

/** A final run with no ledger row, not purged: one an earlier build ended. */
const UNRECORDED = `${FINAL_KEPT} AND NOT EXISTS (SELECT 1 FROM learning_ledger WHERE learning_ledger.run_id = runs.id)`;

/** How many runs backfillLedger records in one transaction. */
const BACKFILL_PAGE = 64;

/** The next page of runs with no ledger row (UNRECORDED), by id after `?`. */
const UNRECORDED_PAGE = `SELECT id FROM runs WHERE id > ? AND ${UNRECORDED} ORDER BY id LIMIT ${BACKFILL_PAGE}`;

/** The next page of runs whose learning kept more than one round (a follow-up opened them again), by id after `?`: a walk
 *  of learning_proposals' primary key (run_id, round) alone, one entry a kept round of a run that learned, so no run that
 *  never kept a second round, and no journal, is read. Whether each is final and not purged is read again in its page. */
const REOPENED_PAGE = `SELECT DISTINCT run_id AS id FROM learning_proposals WHERE run_id > ? AND round > 1 ORDER BY run_id LIMIT ${BACKFILL_PAGE}`;

/** A ledger row of an unknown job beside a known cost and a known look-back: one an earlier build wrote for a job its
 *  round kept unknown (a request not metered yet when it answered) whose run's cost settled after (learn/ledger.ts
 *  settledOf). This build's record never writes one (a known cost and look-back settle the job), so a pass that records
 *  these again leaves none, and the next pass reads none. */
const UNSETTLED_ROW = "cost = 'known' AND job_usd IS NULL AND look_back_usd IS NOT NULL";

/** The next page of runs whose row is UNSETTLED_ROW, by id after `?`, and the run's read again in its page. */
const UNSETTLED_PAGE = `SELECT run_id AS id FROM learning_ledger WHERE run_id > ? AND ${UNSETTLED_ROW} ORDER BY run_id LIMIT ${BACKFILL_PAGE}`;
const UNSETTLED = `${FINAL_KEPT} AND EXISTS (SELECT 1 FROM learning_ledger WHERE learning_ledger.run_id = runs.id AND ${UNSETTLED_ROW})`;

/** Whether a runner of an earlier build is there now: a runners row seen within RUNNER_STALE_MS on the deadlines' clock
 *  (fence.ts storeNow, as Runners.live reads it) that says no schema version it knows (a build before runners.knows) or
 *  one below `floor`, the store's runner floor. Such a runner still ends runs until its floor read stops it. */
async function earlierRunnerThere(connection: Pick<StoreConnection, "all" | "dialect">, now: () => number, floor: number): Promise<boolean> {
  const d = connection.dialect;
  const n = storeNow(d, now);
  const there = await connection.all(`SELECT 1 AS there FROM runners WHERE seen_at >= ${n.sql} - ${d.bigintParam} AND (knows IS NULL OR knows < ${d.bigintParam}) LIMIT 1`, ...n.params, RUNNER_STALE_MS, floor);
  return there.length > 0;
}

/** Whether a run is held now by a claim taken before `before` on the store's clock (its attempt row's claimed_at for the
 *  run's epoch), or by one with no attempt row to say when (a claim before run_attempts, or its row gone). A runner of an
 *  earlier build stops claiming at its first floor read after the floor rose (every RUNNER_RENEW_EVERY_MS), so every
 *  claim it holds was taken before the server's open and RUNNER_STALE_MS: this finds it even when a rolling restart's
 *  runner of this build took its name, and its row is no longer the earlier build's. */
async function claimHeldFrom(connection: Pick<StoreConnection, "all" | "dialect">, now: () => number, before: number): Promise<boolean> {
  const d = connection.dialect;
  const n = storeNow(d, now);
  const held = await connection.all(
    `SELECT 1 AS held FROM runs LEFT JOIN run_attempts ON run_attempts.run_id = runs.id AND run_attempts.epoch = runs.epoch WHERE runs.runner IS NOT NULL AND runs.claimed_until >= ${n.sql} AND (run_attempts.claimed_at IS NULL OR run_attempts.claimed_at < ${d.bigintParam}) LIMIT 1`,
    ...n.params,
    before,
  );
  return held.length > 0;
}

/** The server's pass over the ledger on either store (backfillLedger), from its store's open on: reads the store's clock
 *  now, the open's time, and answers the pass that holds the reopened runs' mark on the claims taken before it and
 *  RUNNER_STALE_MS. The open runs it once, and the server's timer until it answers true (Store.rerecordReopened). */
export async function ledgerPasses(connection: Pick<StoreConnection, "all" | "dialect" | "get" | "transaction">, now: () => number, floor: () => Promise<number>): Promise<() => Promise<boolean>> {
  const n = storeNow(connection.dialect, now);
  const opened = Number((await connection.get<{ at: number | string }>(`SELECT ${n.sql} AS at`, ...n.params))?.at);
  return () => backfillLedger(connection, now, floor, opened + RUNNER_STALE_MS);
}

/** The server's pass over the ledger on either store, at its open and on its timer until it answers true (server.ts):
 *  records every final run that has no ledger row (UNRECORDED), as its end would have (recordLedger), then marks the
 *  ledger whole (store_meta.ledger_backfilled), after which no pass reads those runs again; records again, at each try,
 *  every final run whose row an earlier build left with a settled job unknown (UNSETTLED); and records again every
 *  final run, not purged, whose learning kept more than one round (REOPENED_PAGE), whose row a build before this split
 *  (learn/ledger.ts roundsLooked) wrote with its job at its first round's figure. The row is the journal's, so it is
 *  recorded again, never read two ways. That second pass reads, before it starts, whether a runner of an earlier build
 *  may still end a run: one is there (earlierRunnerThere, against `floor()`, the store's runner floor), or a run is held
 *  by a claim taken before `claimedBefore`, the server's open and RUNNER_STALE_MS (claimHeldFrom), which finds an
 *  earlier runner whose name a rolling restart's runner of this build took. Such a runner, ending its in-flight runs
 *  until its floor read stops it, writes a reopened run's row under the split before after any pass, so while either
 *  holds each try records every such run again and leaves the mark (store_meta.ledger_rerecorded) unset, and the first
 *  try that starts with neither marks it. Answers whether the mark is
 *  set. Once it is, no pass reads those runs again: each end, heal and import writes its own row, and no reader records
 *  one. Each pass goes by id, BACKFILL_PAGE runs a transaction, each read again in it; a mark is set only after the last
 *  page of a pass that may set it, so a stop partway keeps each page it committed and the next try walks again from the
 *  first id (a run recorded again gets the same row). Each run's row is locked before it is read again (a no-op on
 *  SQLite's one writer): on Postgres another server's heal or end of it in flight commits first and the read sees its
 *  row, so a pass never writes over it with what it read before, and two servers trying at once write the same row. */
export async function backfillLedger(connection: Pick<StoreConnection, "all" | "dialect" | "get" | "transaction">, now: () => number, floor: () => Promise<number>, claimedBefore: number): Promise<boolean> {
  const marks = await connection.get<{ whole: number; split: number }>("SELECT ledger_backfilled AS whole, ledger_rerecorded AS split FROM store_meta WHERE singleton = 1");
  if (Number(marks?.whole) !== 1) await recordEach(connection, now, UNRECORDED_PAGE, UNRECORDED, "ledger_backfilled");
  // Every try records again the rows an earlier build left with a settled job unknown (UNSETTLED): no mark, as this build
  // writes none, so a try after the first reads none, and one an earlier runner still ending runs left is read at the next.
  await recordEach(connection, now, UNSETTLED_PAGE, UNSETTLED, undefined);
  if (Number(marks?.split) === 1) return true;
  const held = (await earlierRunnerThere(connection, now, await floor())) || (await claimHeldFrom(connection, now, claimedBefore));
  await recordEach(connection, now, REOPENED_PAGE, FINAL_KEPT, held ? undefined : "ledger_rerecorded");
  return !held;
}

/** One pass of backfillLedger: each page `pick` lists (by id after its one parameter), each run locked, read again where
 *  `where` still holds and recorded, a transaction a page; then `mark`, when given, set in store_meta. */
async function recordEach(connection: Pick<StoreConnection, "all" | "dialect" | "transaction">, now: () => number, pick: string, where: string, mark: "ledger_backfilled" | "ledger_rerecorded" | undefined): Promise<void> {
  for (let after = ""; ;) {
    const page = await connection.all<{ id: string }>(pick, after);
    if (page.length === 0) break;
    await connection.transaction(async (tx) => {
      for (const { id } of page) {
        await connection.dialect.lockRow(tx, "runs", "id", id);
        const row = await tx.get<RunRecord>(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ? AND ${where}`, id);
        if (row) await recordLedger(tx, runOf(row), now());
      }
    });
    after = page.at(-1)!.id;
  }
  if (mark) await connection.transaction((tx) => tx.run(`UPDATE store_meta SET ${mark} = 1 WHERE singleton = 1`).then(() => undefined));
}

/** The check of what a message or a raise names as `after_message_id`, under the run's row lock. A raise that names none
 *  is held to it too once a message lowered the run's cap (its steer marked `cap_fence`). */
export async function refuseMovedOn(tx: Pick<SqliteExecutor, "all">, runId: string, named: unknown, raise?: true): Promise<void> {
  const rows = await tx.all<{ kind: string; body: string; refused: string | null }>("SELECT kind, body, refused FROM commands WHERE run_id = ? AND kind IN ('steer', 'deny') ORDER BY id", runId);
  const commands = rows.map((row) => ({ kind: row.kind, refused: row.refused, body: JSON.parse(row.body) as { cap_fence?: unknown } | null }));
  if (named === undefined && !(raise && commands.some((command) => command.body?.cap_fence === true))) return;
  if (named !== lastMessageId(commands)) throw new CapFenced();
}

/** The one reopen a run that ended may take (runs.reopen, and a run's end with a person's message waiting): back to running
 *  with no runner (released: a runner claims it at once), its end's own fields cleared, its epoch, journal, cost and
 *  metrics kept. `where` holds only for an agentic run that ended completed or that a person stopped (state 'stopped',
 *  outcome 'stopped': its turn ended, never the run, as main's stop leaves one), not imported and not a learning run. A
 *  cancelled run, a failed one and a workflow run are over for good; runs.reopen alone takes a failed one too (`orFailed`). */
export const REOPEN_SET = "state = 'running', runner = NULL, claimed_until = NULL, wake_at = NULL, backoff_until = NULL, ended_at = NULL, summary = NULL, outcome = NULL";
/** `orFailed`: of a run that failed, runs.reopen takes one whose machine could not be had (machineFailed). Never the end
 *  itself: a message that waited while the run waited for its machine would start that wait again, for ever. */
export const reopenableWhere = (d: Dialect, orFailed = false): string =>
  reopenableRun(launchHarness(d), orFailed ? ` OR ${machineFailed}` : "");
const launchHarness = (d: Dialect): string => d.jsonText(readableJson(d, "run_launch.body"), ["harness"]);

// Which messages open a stopped run again, over `commands`: the pieces its end (refuseLeftovers) and the read made before
// that end (opensAfterStop) both decide by.

/** Not sent as one alone (`reopens: false`). */
const opensRun = (d: Dialect): string => d.jsonNotFalse(readableJson(d, "commands.body"), ["reopens"]);

/** A message of one of the run's own wakes, or a team's: a stop refuses it. The run may have deleted the wake's row since:
 *  then a deleted trigger's message in the server's own words is one. Binds WAKE_OPENS. */
const wakeOrTeamMessage = (d: Dialect): string => {
  const body = readableJson(d, "commands.body");
  const trigger = d.jsonText(body, ["origin", "trigger_id"]);
  return `(EXISTS (SELECT 1 FROM triggers WHERE triggers.id = ${trigger} AND (${d.jsonText("triggers.target", ["wake", "by"])} = 'run' OR ${d.jsonText("triggers.target", ["team", "lead"])} IS NOT NULL))
      OR (${trigger} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM triggers WHERE triggers.id = ${trigger}) AND substr(${d.jsonText(body, ["text"])}, 1, ${WAKE_OPENS.length}) = ?))`;
};

/** A person's message: a steer naming no origin and no feedback. */
const personsMessage = (d: Dialect): string => {
  const body = readableJson(d, "commands.body");
  return `${d.jsonText(body, ["origin"])} IS NULL AND ${d.jsonText(body, ["feedback"])} IS NULL`;
};

/** A stop at rest withdraws a person's message still waiting for the next opening. */
export async function withdrawHeldMessages(tx: Pick<SqliteExecutor, "run"> & { dialect: Dialect }, runId: string): Promise<void> {
  await tx.run(`UPDATE commands SET refused = ?, ${settledBody(tx.dialect)} WHERE run_id = ? AND refused = ? AND kind = 'steer' AND ${personsMessage(tx.dialect)}`,
    WITHDRAWN_BY_STOP, runId, TOLD_AT_NEXT_OPENING);
}

/** The pauses before a run is opened again for a message its last end left untaken too: the first such end opens it at once
 *  (the message came as the run was ending), and the end after the last pause refuses the message. */
const MESSAGE_WAITS_MS: readonly number[] = [0, 5_000, 15_000, 45_000, 120_000];

/** How long the run waits before the claim that tries its oldest waiting message again, that message counted (its row's
 *  `tries`) in the end's own transaction: only an end that left it counts, never a claim a runner lost or handed back. One
 *  past its tries is refused here (NEVER_DELIVERED), and the message behind it is the oldest, on a count of its own.
 *  No `wait`: none is left. `refused`: the ones it refused. `opens`: which rows open the run, over `commands`, with its `binds`. */
async function messageWait(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, now: number, opens: string, ...binds: string[]): Promise<{ readonly wait?: number; readonly refused: readonly number[] }> {
  const refused: number[] = [];
  for (;;) {
    const oldest = await tx.get<{ id: number; tries: number }>(`SELECT id, tries FROM commands WHERE run_id = ? AND taken_at IS NULL AND ${opens} ORDER BY id LIMIT 1`, runId, ...binds);
    if (!oldest) return { refused };
    const wait = MESSAGE_WAITS_MS[Number(oldest.tries)];
    if (wait !== undefined) {
      await tx.run("UPDATE commands SET tries = tries + 1 WHERE id = ?", oldest.id);
      return { wait, refused };
    }
    await tx.run("UPDATE commands SET taken_at = ?, refused = ? WHERE id = ?", now, NEVER_DELIVERED, oldest.id);
    refused.push(oldest.id);
  }
}

/** The same at a park that waits for a message (release `forMessage`): the one that would wake the run at once, left untaken
 *  by the claim that parks, wakes it after its pause, and past its tries it is refused and the run stays parked as it was.
 *  `wakes`: which rows wake a parked run, over `commands` (store.ts claimableIn). */
export async function waitAtPark(tx: Pick<SqliteExecutor, "run" | "get">, runId: string, now: number, wakes: string, ...binds: string[]): Promise<readonly number[]> {
  const { wait, refused } = await messageWait(tx, runId, now, `kind = 'steer' AND ${wakes}`, ...binds);
  if (wait) await tx.run("UPDATE runs SET backoff_until = ? WHERE id = ?", now + wait, runId);
  return refused;
}

/** After a write that made the run final has taken its own rows: every command row of the run still untaken is refused
 *  with the end's reason, in that same transaction. The store takes no new row on a final run (RunFinal), so a row the
 *  end left untaken would stay so for good, as it would if the runner died right after the end.
 *  But a person's message (a steer row) that came while the run was ending, after its turn's answer (its end-of-run turn,
 *  or before its end: the adapter loop leaves it untaken), opens a run that ended completed again, in this same
 *  transaction, as main answers such a message once the end is in (runs.ts message: a completed run opens again, its
 *  message the next turn): the run is back to running and released (REOPEN_SET), the message waits untaken for the next
 *  claim (after a pause when the end before left it too: messageWait), which runs it as a new turn, and only the run's
 *  other rows are refused. Every message so lands on one path: in
 *  before the end, it opens the run here; after it, the store refuses a new row (RunFinal) and runs.reopen takes it.
 *  A person's stop is the same (reopenableWhere): a message waiting at it is the run's next turn, as main's stop leaves one
 *  submitted before it to run, but not when the stop came before the turn began (turnBegan): then the person's messages
 *  sent before that stop are refused with WITHDRAWN_BY_STOP, and one sent after it still opens the run. An answer to
 *  the question that turn stands at is refused so too, though the turn began. A cancel's refuses it.
 *  A person's stop refuses the messages of the run's own wakes, whenever they came: it ended those wakes. A team's too.
 *  A run left final here has its launch secrets erased (its
 *  launch row's `sealed`); a run opened again keeps the ones its waiting message wrote.
 *  An end that keeps its job's end (`keepsEnd`: a look-back's, RunPatch.keepsEnd) is that end, which every reader served
 *  while the run looked back: a cancel at it cut the look-back alone and is refused with the rest. Only with a person's
 *  message waiting (the run read as going on from it, as a completed run a message opens again) is a cancel, waiting or
 *  taken in this commit, that message's run's: it ends cancelled, at this commit's time. Returns `cancelled` when a
 *  cancel changed the staged end, so its journal commit can record that decision. */
export async function refuseLeftovers(tx: Pick<SqliteExecutor, "run" | "get" | "all" | "runCounted">, runId: string, state: RunState | undefined, now: number, dialect: Dialect = SQLITE, keepsEnd = false, census?: RunPatch["census"], endEntry?: number, takes: readonly number[] = []): Promise<"cancelled" | void> {
  if (!isFinalRunState(state)) return;
  // A cancel the API accepted (202, not refused) promised a cancelled run, and the view reads cancelled from that 202 on.
  // A normal end that commits with it still waiting is the cancel's: the run is stopped with outcome 'cancelled' (stopEnd's
  // words) and the cancel is taken, so a read never goes cancelled, then completed. Its message waiting is refused below.
  // A stop's end is the same (state 'stopped', outcome 'stopped': a CLI turn its harness interrupted on its own, or a
  // person's stop): it would leave the run open to a message, so the cancel wins it too, and the run takes no more.
  if (state === "ended" || state === "stopped") {
    const cancel = keepsEnd
      ? `EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.refused IS NULL AND commands.kind = 'cancel' AND (commands.taken_at IS NULL OR commands.taken_at = ?))
        AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind = 'steer')`
      : "EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.refused IS NULL AND commands.kind = 'cancel')";
    const won = await tx.get<{ id: string }>(
      `UPDATE runs SET state = 'stopped', outcome = 'cancelled', summary = 'cancelled'${keepsEnd ? ", ended_at = ?" : ""} WHERE id = ? AND (state = 'ended' OR (state = 'stopped' AND outcome = 'stopped'))
        AND ${cancel} RETURNING id`,
      ...(keepsEnd ? [now, runId, now] : [runId]),
    );
    if (won) {
      await tx.run("UPDATE commands SET taken_at = ? WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind = 'cancel'", now, runId);
      await nameUntaken(tx, runId, now);
      await tx.run("UPDATE commands SET taken_at = ?, refused = ? WHERE run_id = ? AND taken_at IS NULL", now, endedReason("stopped"), runId);
      await tx.run(...forgetsRead(runId));
      await eraseLaunchSecrets(tx, runId, census);
      return "cancelled";
    }
  }
  if (state === "stopped") await withdrawBeforeTurn(tx, runId, now, dialect, endEntry, takes);
  if (state === "stopped") await nameUntaken(tx, runId, now);
  // A run that rests since no computer could be started (EndData.noComputer) has tried as long as it may for the messages
  // waiting here: none starts those tries again. Its own wakes and its team's messages wait for its next opening; any other
  // message is refused.
  if (state === "stopped" && endEntry !== undefined) {
    const end = await tx.get<{ record: string }>("SELECT record FROM pi_entries WHERE run_id = ? AND id = ?", runId, endEntry);
    const data = end && (JSON.parse(end.record) as { data?: { noComputer?: unknown; summary?: unknown } }).data;
    if (data?.noComputer === true) {
      await holdWakes(tx, runId, now, dialect);
      // A turn waiting on a save never tried to start a computer. Keep its original
      // messages and raises in order. The stop already withdrew pending tool calls.
      if (data.summary === olderUnsavedEnd) {
        await tx.run("UPDATE commands SET taken_at = ?, refused = ? WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind IN ('steer', 'raise')", now, TOLD_AT_NEXT_OPENING, runId);
      }
      await tx.run("UPDATE commands SET taken_at = ?, refused = ? WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind = 'steer'", now, NEVER_DELIVERED, runId);
    }
  }
  // A steer sent as one alone (`reopens: false`: its host held no turn for it) never opens the run again: it is refused
  // with the rest, unless another message's row opens the run, which it then joins.
  if (state === "ended" || state === "stopped") {
    const opens = opensRun(dialect);
    const { wait } = await messageWait(tx, runId, now, `kind = 'steer' AND ${opens}`);
    const reopened = await tx.get<{ id: string }>(
      `UPDATE runs SET ${REOPEN_SET} WHERE id = ? AND ${reopenableWhere(dialect)}
        AND EXISTS (SELECT 1 FROM commands WHERE commands.run_id = runs.id AND commands.taken_at IS NULL AND commands.kind = 'steer'
          AND ${opens}) RETURNING id`,
      runId,
    );
    if (reopened) {
      await tx.run("DELETE FROM settings WHERE key IN (?, ?)", atOnceKey(runId), olderComputerKeyOf(runId));
      if (wait) await tx.run("UPDATE runs SET backoff_until = ? WHERE id = ?", now + wait, runId);
      await tx.run(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(dialect)} WHERE run_id = ? AND taken_at IS NULL AND kind <> 'steer'`, now, endedReason(state), runId);
      // A message already waiting as the stop arrived opens the worker here, after withdrawn messages are gone.
      const waiting = await tx.all<{ body: string }>("SELECT body FROM commands WHERE run_id = ? AND kind = 'steer' AND taken_at IS NULL AND refused IS NULL", runId);
      if (waiting.some(({ body }) => personSteer("steer", JSON.parse(body)))) await restoreWorkerStart(tx, dialect, runId, now);
      // The run goes on after every stop it had, though the message's row is older than the last one's (team.ts stoppedByTeam).
      for (const { id, body } of await tx.all<{ id: number; body: string }>("SELECT id, body FROM commands WHERE run_id = ? AND kind = 'stop'", runId)) {
        await tx.run("UPDATE commands SET body = ? WHERE id = ? AND run_id = ?", JSON.stringify({ ...(JSON.parse(body) as object | null), went_on: true }), id, runId);
      }
      return;
    }
  }
  if (state === "stopped") await refuseTurnOnly(tx, runId, now, dialect);
  await tx.run(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(dialect)} WHERE run_id = ? AND taken_at IS NULL`, now, endedReason(state), runId);
  await tx.run(...forgetsRead(runId));
  // The run is over: the secrets its launch held for its life go with this same commit. A message that opens it again
  // hands its own (runs.reopen).
  await eraseLaunchSecrets(tx, runId, census);
}

/** The stopped turn left these messages unread. A person's message is
 *  withdrawn, a trigger's keeps the ordinary end reason. */
export async function refuseTurnOnly(tx: Pick<SqliteExecutor, "run">, runId: string, now: number, dialect: Dialect): Promise<void> {
  await tx.run(`UPDATE commands SET taken_at = ?, refused = CASE WHEN ${personsMessage(dialect)} THEN ? ELSE ? END, ${settledBody(dialect)}
    WHERE run_id = ? AND taken_at IS NULL AND kind = 'steer' AND NOT (${opensRun(dialect)})`,
    now, WITHDRAWN_BY_STOP, endedReason("stopped"), runId);
}

/** A kept message and the firing that brought it, by trigger and key (the message's id). */
const readWake = (body: string) => {
  const message = JSON.parse(body) as { message_id?: string; origin?: { trigger_id?: string }; [TURN_FIGURE_FIELD]?: number | null };
  return { message, firing: [message.origin?.trigger_id ?? "", message.message_id ?? ""] as const };
};

/** A wake taken without reaching the model. The delivery cleared the firings' attrs.
 *  Keep when the message was given up, including for news gathered into it. */
export async function missWake(tx: Pick<SqliteExecutor, "get" | "run" | "runCounted">, dialect: Dialect, runId: string, id: number, now: number, reason: string): Promise<void> {
  const row = await tx.get<{ body: string }>(`SELECT body FROM commands WHERE run_id = ? AND id = ? AND kind = 'steer' AND ${wakeOrTeamMessage(dialect)}`, runId, id, WAKE_OPENS);
  if (!row) return;
  const [trigger, key] = readWake(row.body).firing;
  const attrs = JSON.stringify({ over_at: now });
  const changed = await tx.runCounted("UPDATE trigger_firings SET status = 'skipped', reason = ?, attrs = ? WHERE trigger_id = ? AND key = ? AND status = 'sent' AND run_id = ?", reason, attrs, trigger, key, runId);
  await tx.run("UPDATE commands SET refused = ? WHERE id = ? AND run_id = ? AND refused IS NULL", reason, id, runId);
  if (changed) await tx.run(`UPDATE trigger_firings SET reason = ?, attrs = ? WHERE status = 'skipped' AND reason = ?
    AND trigger_id IN (SELECT id FROM triggers WHERE ${dialect.jsonText("target", ["run_id"])} = ?)`, reason, attrs, wakeToldWith(key), runId);
}

/** Whether the message that firing `key` brought tells the run of another of its wakes too; `standing`: of one that is on. */
const tellsOfAnother = async (tx: Pick<SqliteExecutor, "get">, dialect: Dialect, runId: string, key: string, standing = false): Promise<boolean> =>
  (await tx.get(`SELECT 1 AS there FROM trigger_firings f JOIN triggers t ON t.id = f.trigger_id WHERE ${dialect.jsonText("t.target", ["run_id"])} = ? AND f.status = 'skipped' AND f.reason = ?${standing ? " AND t.disabled IS NULL" : ""} LIMIT 1`, runId, wakeToldWith(key))) !== undefined;

/** The untaken messages of the run's own wakes, and its team's, kept for its next opening (tellHeld): each one's firing says
 *  that the run was not told. Of a wake that comes by the clock only the newest is kept, however long the run rests, but for
 *  one that tells of other wakes too. */
async function holdWakes(tx: Pick<SqliteExecutor, "run" | "get" | "all">, runId: string, now: number, dialect: Dialect): Promise<void> {
  const waiting = await tx.all<{ id: number; body: string }>(`SELECT id, body FROM commands WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind = 'steer' AND ${wakeOrTeamMessage(dialect)} ORDER BY id`, runId, WAKE_OPENS);
  if (!waiting.length) return;
  for (const { id, body } of waiting) {
    await tx.run("UPDATE commands SET taken_at = ?, refused = ? WHERE id = ? AND run_id = ?", now, TOLD_AT_NEXT_OPENING, id, runId);
    await tx.run("UPDATE trigger_firings SET status = 'skipped', reason = ? WHERE trigger_id = ? AND key = ? AND status = 'sent'", TOLD_AT_NEXT_OPENING, ...readWake(body).firing);
  }
  const newest = new Set<string>();
  for (const { id, body } of await tx.all<{ id: number; body: string }>("SELECT id, body FROM commands WHERE run_id = ? AND refused = ? ORDER BY id DESC", runId, TOLD_AT_NEXT_OPENING)) {
    const [trigger, key] = readWake(body).firing;
    const source = await tx.get<{ source: string }>("SELECT source FROM triggers WHERE id = ?", trigger);
    if (!source || (JSON.parse(source.source) as { kind?: unknown }).kind !== "schedule") continue;
    if (newest.has(trigger) && !(await tellsOfAnother(tx, dialect, runId, key))) await dropHeld(tx, runId, id, [trigger, key], NEVER_DELIVERED);
    newest.add(trigger);
  }
}

/** A message kept for the run is told no more, for `reason`: its row and its firing's say so. */
async function dropHeld(tx: Pick<SqliteExecutor, "run">, runId: string, id: number, firing: readonly [string, string], reason: string): Promise<void> {
  await tx.run("UPDATE commands SET refused = ? WHERE id = ? AND run_id = ?", reason, id, runId);
  await tx.run("UPDATE trigger_firings SET reason = ? WHERE trigger_id = ? AND key = ? AND status = 'skipped' AND reason = ?", reason, ...firing, TOLD_AT_NEXT_OPENING);
}

/** The run goes on: the messages kept for it (holdWakes) wait untaken again, before the one that opens it. One whose wake was
 *  put to rest meanwhile (a person's stop) or removed is told no more, unless it tells of another wake that is on. */
export async function tellHeld(tx: Pick<SqliteExecutor, "run" | "get" | "all"> & { readonly dialect: Dialect }, runId: string): Promise<void> {
  for (const { id, body } of await tx.all<{ id: number; body: string }>("SELECT id, body FROM commands WHERE run_id = ? AND refused = ? ORDER BY id", runId, TOLD_AT_NEXT_OPENING)) {
    const { message, firing } = readWake(body);
    if (firing[0] && !(await tx.get("SELECT 1 AS there FROM triggers WHERE id = ? AND disabled IS NULL", firing[0])) && !(await tellsOfAnother(tx, tx.dialect, runId, firing[1], true))) {
      await dropHeld(tx, runId, id, firing, endedReason("stopped"));
      continue;
    }
    // The opener sets the figure. Edit the message here since Postgres JSON functions reject escaped NULs and lone surrogates.
    const hasFigure = TURN_FIGURE_FIELD in message;
    if (hasFigure) delete message[TURN_FIGURE_FIELD];
    await tx.run(`UPDATE commands SET taken_at = NULL, refused = NULL, tries = 0${hasFigure ? ", body = ?" : ""} WHERE id = ? AND run_id = ?`, ...(hasFigure ? [JSON.stringify(message)] : []), id, runId);
    await tx.run("UPDATE trigger_firings SET status = 'sent', reason = NULL WHERE trigger_id = ? AND key = ? AND status = 'skipped' AND reason = ?", ...firing, TOLD_AT_NEXT_OPENING);
  }
}

/** The messages no one took before a person's cancel ended the run, refused in the words of one it took and never answered
 *  (nameUnanswered): the run takes no more, so each goes in a new run. A run a stop ended, and a row of any other kind, is
 *  left to the end's own words. */
async function nameUntaken(tx: Pick<SqliteExecutor, "run">, runId: string, now: number): Promise<void> {
  await tx.run(`UPDATE commands SET taken_at = ?, refused = ? WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind = 'steer'
    AND EXISTS (SELECT 1 FROM runs WHERE runs.id = commands.run_id AND runs.state = 'stopped' AND runs.outcome = 'cancelled')
    AND EXISTS (SELECT 1 FROM commands AS ended WHERE ended.run_id = commands.run_id AND ended.kind = 'cancel' AND ended.refused IS NULL)`, now, UNANSWERED_AT_CANCEL, runId);
}

/** The messages a cancelled run took and never answered (EndData.unanswered of its newest end) refused by name, once, in
 *  the write that makes it cancelled. */
export async function nameUnanswered(tx: Pick<SqliteExecutor, "run" | "all">, runId: string, unanswered: unknown, now: number): Promise<void> {
  if (!Array.isArray(unanswered) || unanswered.length === 0) return;
  const rows = await tx.all<{ id: number; body: string }>("SELECT id, body FROM commands WHERE run_id = ? AND kind = 'steer' AND taken_at IS NOT NULL AND refused IS NULL", runId);
  for (const { id, body } of rows) {
    const sent = (JSON.parse(body) as { message_id?: unknown } | null)?.message_id;
    if (!unanswered.includes(Number(id)) && !(typeof sent === "string" && unanswered.includes(sent))) continue;
    await tx.run("UPDATE commands SET taken_at = ?, refused = ? WHERE id = ? AND run_id = ? AND refused IS NULL", now, UNANSWERED_AT_CANCEL, id, runId);
  }
}

/** A final run's launch secrets erased, in its end's commit, and what that end knew of where they sat written in their
 *  place: `census` when it was made under the sealed bytes erased here, else CENSUS_UNSCANNED (an end with none, or one
 *  whose launch a message sealed anew after the census read it). A launch with no sealed bytes is left as it is: its
 *  census, if any, is the end's that erased them. */
async function eraseLaunchSecrets(tx: Pick<SqliteExecutor, "run">, runId: string, census: RunPatch["census"] | undefined): Promise<void> {
  if (census) await tx.run("UPDATE run_launch SET census = ?, sealed = NULL WHERE run_id = ? AND sealed = ?", census.json, runId, census.sealed);
  await tx.run("UPDATE run_launch SET census = ?, sealed = NULL WHERE run_id = ? AND sealed IS NOT NULL", CENSUS_UNSCANNED, runId);
}

// The newest stop governs sends and turns that have yet to begin. Only a stop without by_host withdraws an answer.
// Both ids come from the same set of stops, including the ones taken by this end alone when writing the end.
type Stops = { id: number | string | null; answers: number | string | null };
const stopIds = (d: Dialect): string =>
  `MAX(commands.id) AS id, MAX(CASE WHEN ${d.jsonValue(readableJson(d, "commands.body"), ["by_host"])} = 'true' THEN NULL ELSE commands.id END) AS answers`;

/** Withdraw the person's untaken messages before the turn begins, or their unused answers to the open question
 *  once it begins. A message after the relevant stop is left to the end's usual handling. */
async function withdrawBeforeTurn(tx: Pick<SqliteExecutor, "run" | "get" | "all" | "runCounted">, runId: string, now: number, dialect: Dialect, endEntry: number | undefined, takes: readonly number[]): Promise<void> {
  const stop = await tx.get<Stops>(`SELECT ${stopIds(dialect)} FROM commands, runs WHERE commands.run_id = ? AND runs.id = commands.run_id AND runs.state = 'stopped' AND runs.outcome = 'stopped' AND commands.kind = 'stop' AND commands.refused IS NULL AND (commands.taken_at IS NULL${takes.length ? ` OR commands.id IN (${takes.map(() => "?").join(", ")})` : ""})`, runId, ...takes);
  if (stop?.id === null || stop?.id === undefined) return;
  // A stop ends the run's own wakes (triggers.ts restWakes), so one whose message no turn took is refused with them, whether
  // a turn had begun or not, and one that came between the stop and this end too: none opens the run after a stop.
  // A team's message is refused so too: a stopped worker waits for its person, and no other agent's words open it.
  const unread = await tx.all<{ id: number | string }>(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(dialect)} WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind = 'steer'
    AND ${wakeOrTeamMessage(dialect)} RETURNING id`, now, endedReason("stopped"), runId, WAKE_OPENS);
  // The host's stop ends no wake, so one of these reads as missed. A person's stop ends them instead.
  if (stop.answers === null) for (const { id } of unread) await missWake(tx, dialect, runId, Number(id), now, endedReason("stopped"));
  const before = await sentBeforeStop(tx, runId, stop, dialect, endEntry);
  if (!before) return;
  if (before.sending.length > 0) {
    await tx.run(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(dialect)} WHERE id IN (${before.sending.map(() => "?").join(", ")}) AND run_id = ? AND taken_at IS NULL`, now, STOPPED_WHILE_SENDING, ...before.sending, runId);
  }
  if (before.answers.length > 0) {
    await tx.run(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(dialect)} WHERE id IN (${before.answers.map(() => "?").join(", ")}) AND run_id = ? AND taken_at IS NULL`, now, WITHDRAWN_BY_STOP, ...before.answers, runId);
  }
  if (before.began) return;
  await tx.run(`UPDATE commands SET taken_at = ?, refused = ?, ${settledBody(dialect)} WHERE ${sentBefore(dialect)} AND ${opensRun(dialect)}`, now, WITHDRAWN_BY_STOP, runId, stop.id);
}

/** A person's untaken message before stop `?` of run `?`. One that says `reopens: false` is one too, but only a
 *  marked send or a question it answers refuses it (withdrawBeforeTurn); the others are the end's usual handling. */
const sentBefore = (d: Dialect): string => `commands.run_id = ? AND commands.id < ? AND commands.taken_at IS NULL AND commands.refused IS NULL AND commands.kind = 'steer'
    AND ${personsMessage(d)}`;

/** Of the person's messages sent before stop `stop` (sentBefore): those caught being sent (`sending`), the others that
 *  answer the question the turn stands at (`answers`), and whether their turn had begun (`began`), so the rest are not withdrawn. Undefined when there is none. */
async function sentBeforeStop(tx: Pick<SqliteExecutor, "get" | "all">, runId: string, stop: Stops, dialect: Dialect, endEntry: number | undefined): Promise<{ readonly sending: readonly number[]; readonly answers: readonly number[]; readonly began: boolean } | undefined> {
  const rows = await tx.all<{ id: number | string; body: string }>(`SELECT commands.id AS id, commands.body AS body FROM commands WHERE ${sentBefore(dialect)}`, runId, stop.id);
  if (rows.length === 0) return undefined;
  // A message whose send was marked on the root (KINDS.messageSending, written and flushed before the send) and whose row is
  // still untaken may be in the tool already: refused, never run a second time. Such a mark means the message was handed over, so the turn began.
  const marked = await sendingMarks(tx, runId, dialect);
  const sending = rows.map((row) => Number(row.id)).filter((id) => marked.has(id));
  const candidates = rows.filter(({ id }) => stop.answers !== null && Number(id) < Number(stop.answers) && !marked.has(Number(id)));
  const answers = await answersToOpenQuestion(tx, runId, candidates, endEntry, dialect);
  return { sending, answers, began: sending.length > 0 || (await turnBegan(tx, runId, dialect, endEntry)) };
}

/** The untaken messages a person's stop of run `runId`, asked and not yet ended, will open it again for, by id: what its
 *  end (refuseLeftovers, with withdrawBeforeTurn) will leave waiting on a running run, asked before it writes. None for a
 *  run no end opens, or with no stop waiting. A cancel, which wins over a stop, is the caller's to read. */
export async function opensAfterStop(tx: Pick<SqliteExecutor, "get" | "all">, runId: string, dialect: Dialect): Promise<readonly number[]> {
  if (!(await tx.get(`SELECT 1 AS opens FROM runs WHERE id = ? AND ${openableRun(launchHarness(dialect))}`, runId))) return [];
  const stop = await tx.get<Stops>(`SELECT ${stopIds(dialect)} FROM commands WHERE run_id = ? AND kind = 'stop' AND taken_at IS NULL AND refused IS NULL`, runId);
  if (stop?.id === null || stop?.id === undefined) return [];
  const rows = await tx.all<{ id: number | string; withdrawable: number | string }>(`SELECT commands.id AS id, CASE WHEN commands.id < ? AND ${personsMessage(dialect)} THEN 1 ELSE 0 END AS withdrawable
    FROM commands WHERE commands.run_id = ? AND commands.taken_at IS NULL AND commands.refused IS NULL AND commands.kind = 'steer' AND commands.tries < ?
    AND ${opensRun(dialect)} AND NOT COALESCE(${wakeOrTeamMessage(dialect)}, FALSE) ORDER BY commands.id`, stop.id, runId, MESSAGE_WAITS_MS.length, WAKE_OPENS);
  const before = await sentBeforeStop(tx, runId, stop, dialect, undefined);
  return rows
    .filter((row) => !before || Number(row.withdrawable) !== 1 || (before.began && !before.sending.includes(Number(row.id)) && !before.answers.includes(Number(row.id))))
    .map((row) => Number(row.id));
}

/** The command ids the root's send marks name: a row whose id is here and still untaken was being sent when the run stopped. */
async function sendingMarks(tx: Pick<SqliteExecutor, "all">, runId: string, dialect: Dialect): Promise<Set<number>> {
  const rows = await tx.all<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${dialect.jsonText(readableJson(dialect, "record"), ["kind"])} = ?`, runId, KINDS.messageSending);
  const ids = rows.map((row) => JSON.parse(row.record) as { kind?: string; data?: { commandId?: unknown } }).filter((entry) => entry.kind === KINDS.messageSending).map((entry) => Number(entry.data?.commandId));
  return new Set(ids);
}

/** Whether a turn began since the run's last end, read in the end's own transaction (nothing is kept of it elsewhere): the
 *  newest root entry that starts a turn (a turn's start, a host's input, a message, pi's user entry) or marks that none is
 *  under way (an end, past this end's own entry `endEntry`, by id; or the mark a turn's hold writes after its answer, HOLD_TURN,
 *  for a run woken from an idle pause). No such entry, or an end or a hold first, is a turn not begun; any other kind of entry
 *  is neither, so a kind this reads does not know withdraws the message and says so. */
async function turnBegan(tx: Pick<SqliteExecutor, "get">, runId: string, dialect: Dialect, endEntry: number | undefined): Promise<boolean> {
  const kind = dialect.jsonText(readableJson(dialect, "record"), ["kind"]);
  const starts = [KINDS.turnStart, KINDS.input, KINDS.message, "pi.user"];
  const marks = [...starts, KINDS.end, HOLD_TURN];
  const last = await tx.get<{ kind: string }>(
    `SELECT ${kind} AS kind FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND id <> ? AND ${kind} IN (${marks.map(() => "?").join(", ")}) ORDER BY id DESC LIMIT 1`,
    runId, endEntry ?? -1, ...marks,
  );
  return last !== undefined && starts.includes(last.kind);
}
