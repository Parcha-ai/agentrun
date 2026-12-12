// The caller selects and locks the runs, reads the clock and owns the transaction.
import { claimFence, type StoreNow } from "./fence.js";
import { HAND_BACKS_KEPT_MS } from "./schema.js";
import type { SqliteValue, Statement, Tx } from "./sqlite/connection.js";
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

/** What a claim sets: the next epoch, the runner and its lease (from `n`, the deadlines' clock, plus a lease in ms), running,
 *  no backoff. Binds the runner, `n`'s parameters, then the lease. */
const claimSet = (n: StoreNow): string => `epoch = epoch + 1, runner = ?, claimed_until = ${n.sql} + ?, state = 'running', backoff_until = NULL`;

/** A statement under `claim`: one that changes no row means the run's epoch moved on, and the transaction rolls back. */
export function fenced(claim: Claim, sql: string, params: readonly SqliteValue[]): Statement {
  return { sql, params, expect: { kind: "fenced", runId: claim.runId, epoch: claim.epoch } };
}

/** Move ownership in the transaction that also records the attempt or its cut.
 *  A batch returns the rows in database order. The caller restores pick order. */
export function transitionRunIn(tx: Tx, change: ClaimPicked): Promise<ClaimedRow[]>;
export function transitionRunIn(tx: Tx, change: Release): Promise<void>;
export async function transitionRunIn(tx: Tx, change: ClaimPicked | Release): Promise<ClaimedRow[] | void> {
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
