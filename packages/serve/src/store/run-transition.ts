// The caller selects and locks the runs, reads the clock and owns the transaction.
import { claimFence, storeNow, type StoreNow } from "./fence.js";
import { HAND_BACKS_KEPT_MS } from "./schema.js";
import { writeUnclaimedEnd } from "./journal/storage.js";
import { endsLive } from "../live-place-keys.js";
import type { EndData } from "../runner/journal-kinds.js";
import type { SqliteValue, Statement, Tx } from "./sqlite/connection.js";
import { followableTurn } from "./run-life-sql.js";
import { recordLedger, refuseLeftovers, REOPEN_SET, reopenableWhere, RUN_COLUMNS, runOf, type RunRecord } from "./sqlite/run-patch.js";
import type { Claim, ReleasedState, RunState } from "./store.js";

type ClaimPicked = {
  kind: "claim";
  picked: readonly { id: string }[];
  runner: string;
  stamp: StoreNow;
  leaseMs: number;
};

type ClaimedRow = { id: string; epoch: number; claimed_until: number };

type Release = {
  kind: "release";
  claim: Claim;
  now: StoreNow;
  previous: RunState | undefined;
  state: ReleasedState | undefined;
  wakeAt: number | null;
  backoffUntil: number | null;
};

type Reopen = { kind: "reopen"; runId: string; endedAt?: number; epoch?: number; failedAt?: number };

type FailUnclaimed = { kind: "failUnclaimed"; id: string; summary: string; at: number };
/** A pane never claimed, asked to stop or cancel, ended as a pane's stop ends it (pane-loop.ts paneEnd): for good. */
type StopUnclaimed = { kind: "stopUnclaimed"; id: string; at: number };

/** Whether run `runs.id` provably spent nothing: no computer interval, no booked learning spend (its own or of it), no
 *  admitted tool call and no cut request. A run no runner ever claimed with none of these books a known $0 at its end, as
 *  a runner's end of a turn that sent no request does; one with any of them keeps its cost unknown. */
export const SPENT_NOTHING = `NOT EXISTS (SELECT 1 FROM computer_intervals ci WHERE ci.run_id = runs.id)
        AND NOT EXISTS (SELECT 1 FROM learning_spend ls WHERE ls.run_id = runs.id OR ls.of_run = runs.id)
        AND NOT EXISTS (SELECT 1 FROM tool_intents ti WHERE ti.run_id = runs.id)
        AND NOT EXISTS (SELECT 1 FROM usage_cuts uc WHERE uc.run_id = runs.id)`;

/** What a claim sets: the next epoch, the runner and its lease (from `n`, the deadlines' clock, plus a lease in ms), running,
 *  no backoff. Binds the runner, `n`'s parameters, then the lease. */
const claimSet = (n: StoreNow): string => `epoch = epoch + 1, runner = ?, claimed_until = ${n.sql} + ?, state = 'running', backoff_until = NULL`;

/** A statement under `claim`: one that changes no row means the run's epoch moved on, and the transaction rolls back. */
export function fenced(claim: Claim, sql: string, params: readonly SqliteValue[]): Statement {
  return { sql, params, expect: { kind: "fenced", runId: claim.runId, epoch: claim.epoch } };
}

/** Change a run in the transaction that also writes its attempt, command or ledger.
 *  A batch returns the rows in database order. The caller restores pick order. */
export function transitionRunIn(tx: Tx, change: ClaimPicked): Promise<ClaimedRow[]>;
export function transitionRunIn(tx: Tx, change: Release): Promise<void>;
export function transitionRunIn(tx: Tx, change: Reopen): Promise<number>;
export function transitionRunIn(tx: Tx, change: FailUnclaimed | StopUnclaimed): Promise<boolean>;
export async function transitionRunIn(tx: Tx, change: ClaimPicked | Release | Reopen | FailUnclaimed | StopUnclaimed): Promise<ClaimedRow[] | void | number | boolean> {
  if (change.kind === "reopen") {
    const { runId, endedAt, epoch, failedAt } = change;
    // Back to running, released: the epoch, the journal, cost_usd and metrics stay (its next turn is booked on what it
    // spent); the end's own fields go. Only a run reopenableWhere takes; named by its turn, only at a followableTurn.
    const at = endedAt === undefined ? { sql: "", params: [] } : { sql: " AND ended_at = ?", params: [endedAt] };
    const turn = epoch === undefined ? "" : ` AND epoch = ? AND ${followableTurn}`;
    const reopened = await tx.runCounted(`UPDATE runs SET ${REOPEN_SET} WHERE id = ? AND ${reopenableWhere(tx.dialect, failedAt)}${at.sql}${turn}`, runId, ...at.params, ...(epoch === undefined ? [] : [epoch]));
    // A place shared in the turn before is not shared in this one, whatever ended that turn.
    await tx.run(...endsLive(runId, "other"));
    return reopened;
  }
  if (change.kind === "failUnclaimed") {
    const { id, summary, at } = change;
    const n = storeNow(tx.dialect, () => at);
    const row = await tx.get<RunRecord>(
      `UPDATE runs SET state = 'failed', summary = ?, ended_at = ?, left_running_at = ${n.sql}, epoch = epoch + 1 WHERE id = ? AND state IN ('queued', 'running') AND epoch = 0 AND runner IS NULL RETURNING ${RUN_COLUMNS}`,
      summary, at, ...n.params, id,
    );
    if (!row) return false;
    // Its ledger row, as an end writes one (applyRunPatch).
    await recordLedger(tx, runOf(row), at);
    // As an end does: its untaken commands refused, its launch's secrets erased, in this same commit.
    await refuseLeftovers(tx, id, "failed", at, tx.dialect);
    return true;
  }
  if (change.kind === "stopUnclaimed") {
    // Only a run no runner ever claimed (queued, or waiting for a new runner; epoch 0, no runner): it holds nothing to tear down, no journal, sandbox or
    // folder mounted, so the store ends it in its runner's place. A claim that won the race moved its epoch, and this
    // changes nothing (false). Its stop or cancel is taken, as a runner's end takes it; the end's words are endedBy's
    // (loop-contract.ts), outcome 'cancelled' as every pane's stop (never reopened by a message). Its cost is a known $0
    // where it provably spent nothing (SPENT_NOTHING), which its ledger row then books; otherwise it stays as it was.
    const { id, at } = change;
    const n = storeNow(tx.dialect, () => at);
    const cancel = await tx.get<{ one: number }>("SELECT 1 AS one FROM commands WHERE run_id = ? AND kind = 'cancel' AND refused IS NULL LIMIT 1", id);
    const row = await tx.get<RunRecord>(
      `UPDATE runs SET state = 'stopped', outcome = 'cancelled', summary = ?, ended_at = ?, left_running_at = ${n.sql}, epoch = epoch + 1,
        cost_usd = CASE WHEN cost_usd IS NULL AND ${SPENT_NOTHING} THEN 0 ELSE cost_usd END
        WHERE id = ? AND state IN ('queued', 'running') AND epoch = 0 AND runner IS NULL
        AND EXISTS (SELECT 1 FROM commands c WHERE c.run_id = runs.id AND c.kind IN ('stop', 'cancel') AND c.refused IS NULL) RETURNING ${RUN_COLUMNS}`,
      cancel ? "cancelled" : "stopped by a person", at, ...n.params, id,
    );
    if (!row) return false;
    await tx.run("UPDATE commands SET taken_at = ? WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL AND kind IN ('stop', 'cancel')", at, id);
    // Its journal's end, as a pane's stop writes it (pane-loop.ts paneEnd) and the commit that lands a cancelled end marks it
    // (storage.ts cancelPhase), so its timeline shows "Run cancelled" as any cancelled pane's does. Never claimed, its
    // journal holds nothing to keep.
    await writeUnclaimedEnd(tx, id, { state: "stopped", summary: row.summary ?? undefined, outcome: "cancelled", cancelPhase: true } satisfies EndData as never);
    await recordLedger(tx, runOf(row), at);
    // As an end does: its other untaken commands refused, its launch's secrets erased, in this same commit.
    await refuseLeftovers(tx, id, "stopped", at, tx.dialect);
    return true;
  }
  if (change.kind === "claim") {
    const { picked, runner, stamp, leaseMs } = change;
    const rows = await tx.all<ClaimedRow>(
      `UPDATE runs SET ${claimSet(stamp)} WHERE id IN (${picked.map(() => "?").join(", ")}) RETURNING id, epoch, claimed_until`,
      runner, ...stamp.params, leaseMs, ...picked.map((row) => row.id),
    );
    // A take or reclaim leaves no viewer of an older claim behind: its rows go in this transaction, every kind, in one
    // statement for the whole batch (each run's epoch is the one just moved to), never one round trip a run.
    if (rows.length > 0) await tx.run(
      `DELETE FROM computer_viewers WHERE run_id IN (${rows.map(() => "?").join(", ")}) AND epoch < (SELECT epoch FROM runs WHERE runs.id = computer_viewers.run_id)`,
      ...rows.map((row) => row.id),
    );
    // And no agent session of an older claim (schema.ts AGENT_ATTACHES), the same way.
    if (rows.length > 0) await tx.run(
      `DELETE FROM agent_attaches WHERE run_id IN (${rows.map(() => "?").join(", ")}) AND epoch < (SELECT epoch FROM runs WHERE runs.id = agent_attaches.run_id)`,
      ...rows.map((row) => row.id),
    );
    return rows;
  }

  const { claim, now, previous, state, wakeAt, backoffUntil } = change;
  // A release that gives the run back with no state (or 'running') keeps it running (its runner shut down): it still holds
  // its sign-in. One that parks it leaves 'running', so stamp when — the Browserbase settle window reads left_running_at.
  const leaving = state !== undefined && state !== "running";
  const fence = claimFence(claim, now);
  await tx.step(fenced(
    claim,
    // The epoch moves on at a release: the released claim is dead everywhere (its journal, its run updates, its takes),
    // never live until the next claim. A claim whose lease ran out releases nothing: the run, running with its lease run
    // out, is claimable at once, never stuck.
    `UPDATE runs SET epoch = epoch + 1, runner = NULL, claimed_until = NULL, wake_at = ?, backoff_until = ?, state = coalesce(?, state)${leaving ? `, left_running_at = ${now.sql}` : ""} WHERE ${fence.where} AND runner = ?`,
    [wakeAt, backoffUntil, state ?? null, ...(leaving ? now.params : []), ...fence.params, claim.runner],
  ));
  // A release that leaves the run running is a hand-back (schema.ts HAND_BACKS): kept in this same write for the
  // capacity read, with the rows past HAND_BACKS_KEPT_MS removed. A park, or a release of a parked run, is none.
  if ((state ?? previous) === "running") {
    await tx.run(`DELETE FROM hand_backs WHERE at < ${now.sql} - ${tx.dialect.bigintParam}`, ...now.params, HAND_BACKS_KEPT_MS);
    await tx.run(`INSERT INTO hand_backs (run_id, runner, epoch, at) VALUES (?, ?, ?, ${now.sql})`, claim.runId, claim.runner, claim.epoch, ...now.params);
  }
}
