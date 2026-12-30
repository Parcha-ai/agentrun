// The one wake a server sets for a run whose goal is still open: a trigger row like the wakes a run sets on itself
// (run-wakes.ts), marked `goal`, its id made from the run's alone, so there is never a second. It is written with the run's
// close to messages (Store.closeToMessages), or with a failed or broken-off end (Staged.wake), under that write's locks and
// its claim's fence.
import { createHash } from "node:crypto";
import { endOpens, needsOwnKey, OFF_BY_PERSON, offReason, opensEnd, REMOVED_BY_PERSON, WAKE_GOAL_SETTLED, wakeOf } from "../run-wakes.js";
import { IDLE_PAUSED_WORDS, idlePaused } from "../idle-pause.js";
import { KINDS } from "../runner/journal-kinds.js";
import { HOST_PHASE } from "../timeline/timeline.js";
import type { Dialect } from "./dialect.js";
import type { SqliteExecutor } from "./sqlite/connection.js";
import { readableJson } from "./sqlite/run-launch.js";
import type { GoalWake, ServerWake } from "./store.js";
import { DELIVERY_CLEARED } from "./trigger-firings.js";

type Tx = Pick<SqliteExecutor, "run" | "get" | "all">;

/** The id of run `runId`'s one row. */
export const goalRowId = (runId: string): string => `trg_${createHash("sha256").update(`goal\n${runId}`).digest("hex").slice(0, 24)}`;

/** Holds what a goal's wake is written under, before the run's own locks: its agent's row, then its trigger's, as every
 *  other write of a trigger takes them. */
export async function holdGoalRow(tx: Tx, dialect: Dialect, runId: string): Promise<void> {
  const run = await tx.get<{ agent_id: string }>("SELECT agent_id FROM runs WHERE id = ?", runId);
  if (run) await dialect.lockRow(tx, "agents", "id", run.agent_id);
  await dialect.lockRow(tx, "triggers", "id", goalRowId(runId));
}

/** Writes `wake` with the end of run `runId`, last in its commit: only where the run still stands at an end it opens, which
 *  a cancel or a message that waited may have changed. */
export async function writeEndWake(tx: Tx, runId: string, wake: GoalWake, now: number): Promise<void> {
  const end = await endOf(tx, runId);
  if (end && endOpens(end)) await writeGoalRow(tx, runId, { set: wake }, now, end.epoch);
}

/** Writes `wake` for run `runId`, whose claim is held; `opens`: the epoch of the end it opens. Nothing is set for a run last
 *  asked to stop, for an archived one or an archived agent's, nor where a person took the wake away and has not written to
 *  the run since. */
export async function writeGoalRow(tx: Tx, runId: string, wake: ServerWake, now: number, opens?: number): Promise<void> {
  const id = goalRowId(runId);
  const row = await tx.get<{ source: string; target: string; disabled: string | null }>("SELECT source, target, disabled FROM triggers WHERE id = ?", id);
  const off = row?.disabled ? (JSON.parse(row.disabled) as { reason?: unknown; at: string }) : undefined;
  if ((offReason(off) === REMOVED_BY_PERSON || offReason(off) === OFF_BY_PERSON) && !(await wroteSince(tx, runId, Date.parse(off!.at)))) return;
  if ("clear" in wake) {
    if (!row) return;
    await tx.run("UPDATE triggers SET enabled = 0, next_at = NULL, updated_at = ? WHERE id = ?", now, id);
    return endFirings(tx, id);
  }
  // A stop is the run's until something goes on with it: taken by this end or an earlier claim, or refused by an end that
  // came first.
  if (await askedToStop(tx, runId)) return;
  const run = await tx.get<{ agent_id: string; shelved: number | null }>("SELECT runs.agent_id, COALESCE(runs.archived_at, agents.archived_at) AS shelved FROM runs JOIN agents ON agents.id = runs.agent_id WHERE runs.id = ?", runId);
  if (!run || run.shelved !== null) return;
  const { nextAt } = wake.set;
  // A trigger's one time is told to the second.
  const at = Math.ceil(nextAt / 1000) * 1000;
  const source = JSON.stringify({ kind: "schedule", at: new Date(at).toISOString() });
  const stopped = row && wakeOf(JSON.parse(row.target))?.stopped;
  const target = JSON.stringify({ ...wake.set.target, wake: { ...wake.set.target.wake, ...(stopped ? { stopped } : {}), ...(opens === undefined ? {} : { opens }) } });
  if (!row) {
    // Another trigger of its agent may have the name: then there is no wake, and what it is written with stands.
    await tx.run(`INSERT INTO triggers (id, agent_id, name, enabled, source, target, next_at, catchup_window_s, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, 3600, ?, ?) ON CONFLICT (agent_id, name) DO NOTHING`,
      id, run.agent_id, `wake ${id.slice(4, 16)}`, source, target, at, now, now);
    return;
  }
  // The same wake again (its runner was lost before the run's end): its time may have come already, and comes once.
  if ((JSON.parse(row.source) as { at?: unknown }).at === new Date(at).toISOString() && !off) {
    await tx.run("UPDATE triggers SET target = ?, updated_at = ? WHERE id = ?", target, now, id);
    return;
  }
  await tx.run("UPDATE triggers SET enabled = 1, source = ?, target = ?, next_at = ?, disabled = NULL, failures_in_a_row = 0, created_at = ?, updated_at = ? WHERE id = ?", source, target, at, now, now, id);
  await endFirings(tx, id);
}

/** Whether run `runId` was last asked to stop, nothing having gone on with it since: no message or raise after it, nor one
 *  that waited at it (`went_on`, run-patch.ts refuseLeftovers). */
const askedToStop = async (tx: Pick<Tx, "all">, runId: string): Promise<boolean> =>
  (await tx.all<{ body: string | null }>(`SELECT body FROM commands WHERE run_id = ? AND kind IN ('stop', 'cancel') AND ((taken_at IS NULL AND refused IS NULL)
    OR id > COALESCE((SELECT MAX(id) FROM commands WHERE run_id = ? AND kind IN ('steer', 'raise') AND refused IS NULL), 0))`, runId, runId)).some(({ body }) => (JSON.parse(body ?? "null") as { went_on?: unknown } | null)?.went_on !== true);

/** The epoch of run `runId`'s failed or broken-off turn, where trigger `id` is a wake of it that stands and may open that
 *  end: its goal's names that very turn, and one the run set itself opens a turn that its own claim saw break off
 *  (EndData.brokeOff), unless the run was asked to stop. So does it a run paused idle after a turn that completed
 *  (pauseOpens), with nothing waiting for it. */
export async function opensAt(tx: Pick<Tx, "get" | "all"> & { readonly dialect: Dialect }, id: string, runId: string): Promise<number | undefined> {
  const row = await tx.get<{ target: string }>("SELECT target FROM triggers WHERE id = ? AND disabled IS NULL", id);
  const target = row && (JSON.parse(row.target) as { run_id?: unknown });
  const wake = target?.run_id === runId ? wakeOf(target) : undefined;
  const end = wake && (await endOf(tx, runId));
  if (!wake || !end) return undefined;
  if (wake.goal) return id === goalRowId(runId) && opensEnd(wake, end) ? end.epoch : undefined;
  if (idlePaused(end)) {
    const waits = await tx.get(`SELECT 1 AS waits FROM commands WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL LIMIT 1`, runId);
    return !waits && !(await askedToStop(tx, runId)) && (await tx.get(`SELECT 1 AS opens FROM runs WHERE id = ? AND ${pauseOpens(tx.dialect, "runs.id")}`, runId)) ? end.epoch : undefined;
  }
  if (end.state !== "stopped" || end.outcome !== "stopped" || (await askedToStop(tx, runId))) return undefined;
  return (await endMarks(tx, runId)).brokeOff === true ? end.epoch : undefined;
}

/** What run `runId`'s newest end says of a turn that nobody stopped (EndData.brokeOff, byItself). */
export async function endMarks(tx: Pick<Tx, "get"> & { readonly dialect: Dialect }, runId: string): Promise<{ readonly brokeOff?: unknown; readonly byItself?: unknown }> {
  const kind = tx.dialect.jsonText(readableJson(tx.dialect, "record"), ["kind"]);
  const last = await tx.get<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1 AND ${kind} = ? ORDER BY id DESC LIMIT 1`, runId, KINDS.end);
  return (last && JSON.parse(last.record).data) ?? {};
}

/** Whether the newest idle pause of the run whose id is `run`, a column, says that its own wakes may open it (`takesWakes`). */
export const pauseOpens = (d: Dialect, run: string): string => {
  const record = readableJson(d, "p.record");
  return `COALESCE((SELECT ${d.jsonValue(record, ["data", "takesWakes"])} FROM pi_entries p WHERE p.run_id = ${run} AND p.conversation_id = 1 AND ${d.jsonText(record, ["kind"])} = '${HOST_PHASE}'
    AND ${d.jsonText(record, ["data", "summary"])} = '${IDLE_PAUSED_WORDS}' ORDER BY p.id DESC LIMIT 1), 'false') = 'true'`;
};

/** Whether trigger `id` is a wake of run `runId` that may not open it with no key brought: the run had one of its own. */
export async function wakeNeedsKey(tx: Tx, id: string, runId: string): Promise<boolean> {
  const row = await tx.get<{ target: string }>("SELECT target FROM triggers WHERE id = ?", id);
  if (!row || !wakeOf(JSON.parse(row.target))) return false;
  const launch = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?", runId);
  const commands = await tx.all<{ body: string }>("SELECT body FROM commands WHERE run_id = ?", runId);
  return needsOwnKey(JSON.parse(launch?.body ?? "null"), commands.map(({ body }) => ({ body: JSON.parse(body) as unknown })));
}

async function endOf(tx: Pick<Tx, "get">, runId: string): Promise<{ readonly epoch: number; readonly state: string; readonly outcome: string | null; readonly summary: string | null } | undefined> {
  const run = await tx.get<{ epoch: number | string; state: string; outcome: string | null; summary: string | null }>("SELECT epoch, state, outcome, summary FROM runs WHERE id = ?", runId);
  return run && { ...run, epoch: Number(run.epoch) };
}

/** The wake's firings no turn was opened with, those a host took among them: over, so an earlier answer wakes no one. */
const endFirings = (tx: Tx, id: string): Promise<void> =>
  tx.run(`UPDATE trigger_firings SET status = 'skipped', run_id = NULL, reason = ?, ${DELIVERY_CLEARED} WHERE trigger_id = ? AND (status = 'due' OR (status = 'sent' AND retry_at IS NOT NULL))`, WAKE_GOAL_SETTLED, id);

/** Whether a person wrote to the run after `since`: a message that names no origin, and is not its host's own. */
async function wroteSince(tx: Tx, runId: string, since: number): Promise<boolean> {
  const rows = await tx.all<{ body: string }>("SELECT body FROM commands WHERE run_id = ? AND kind = 'steer' AND created_at > ?", runId, since);
  return rows.some(({ body }) => {
    const sent = JSON.parse(body) as { origin?: unknown; goal?: { by_host?: true } } | null;
    return sent?.origin === undefined && sent?.goal?.by_host !== true;
  });
}
