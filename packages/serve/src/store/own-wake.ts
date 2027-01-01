// Which wake that a run set on itself (run-wakes.ts) may open it at an end that is no completed one, and which needs a model
// key brought: read in the write that opens the run, under its locks.
import { needsOwnKey, wakeOf } from "../run-wakes.js";
import { IDLE_PAUSED_WORDS, idlePaused } from "../idle-pause.js";
import { KINDS } from "../runner/journal-kinds.js";
import { HOST_PHASE } from "../timeline/timeline.js";
import type { Dialect } from "./dialect.js";
import { isFinalRunState } from "./run-states.js";
import type { SqliteExecutor } from "./sqlite/connection.js";
import { readableJson } from "./sqlite/run-launch.js";

type Tx = Pick<SqliteExecutor, "get" | "all">;

/** Whether run `runId` was last asked to stop, nothing having gone on with it since: no message or raise after it, nor one
 *  that waited at it (`went_on`, run-patch.ts refuseLeftovers). */
const askedToStop = async (tx: Pick<Tx, "all">, runId: string, byPerson = false): Promise<boolean> =>
  (await tx.all<{ body: string | null }>(`SELECT body FROM commands WHERE run_id = ? AND kind IN ('stop', 'cancel') AND ((taken_at IS NULL AND refused IS NULL)
    OR id > COALESCE((SELECT MAX(id) FROM commands WHERE run_id = ? AND kind IN ('steer', 'raise') AND refused IS NULL), 0))`, runId, runId)).some(({ body }) => {
    const said = JSON.parse(body ?? "null") as { went_on?: unknown; by_host?: unknown } | null;
    return said?.went_on !== true && !(byPerson && said?.by_host === true);
  });

/** Whether trigger `id`, a wake that run `runId` set itself and that stands, may open the run: it opens a turn that its own
 *  claim saw break off (EndData.brokeOff), unless the run was asked to stop. So does it a run paused idle after a turn that completed (pauseOpens), with nothing waiting for it.
 *  A lead's message opens its worker at one such end: no computer could be started for it (EndData.noComputer). */
export async function opensAt(tx: Tx & { readonly dialect: Dialect }, id: string, runId: string): Promise<boolean> {
  const row = await tx.get<{ target: string }>("SELECT target FROM triggers WHERE id = ? AND disabled IS NULL", id);
  const target = row && (JSON.parse(row.target) as { run_id?: unknown; team?: { from?: unknown } });
  const wake = target?.run_id === runId ? wakeOf(target) : undefined;
  const led = target?.run_id === runId && target.team?.from === "lead";
  const end = wake || led ? await endOf(tx, runId) : undefined;
  if (wake?.goal || !end || (led && idlePaused(end))) return false;
  if (idlePaused(end)) {
    const waits = await tx.get(`SELECT 1 AS waits FROM commands WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL LIMIT 1`, runId);
    return !waits && !(await askedToStop(tx, runId)) && (await tx.get(`SELECT 1 AS opens FROM runs WHERE id = ? AND ${pauseOpens(tx.dialect, "runs.id")}`, runId)) !== undefined;
  }
  if (end.state !== "stopped" || end.outcome !== "stopped" || (await askedToStop(tx, runId))) return false;
  const { brokeOff, noComputer } = await endMarks(tx, runId);
  return (led ? noComputer : brokeOff) === true;
}

/** Whether run `runId` is held: its last turn broke off by itself and no wake of its own may open it (no `brokeOff` on that
 *  end), and no person asked it to stop, cancelled or archived it since: its host's stop (`by_host`) leaves it held. Only a
 *  person's message goes on with it, so a wake of its own that comes due waits for that turn. */
export async function heldBackAt(tx: Tx & { readonly dialect: Dialect }, runId: string): Promise<boolean> {
  const stopped = await tx.get("SELECT 1 AS stopped FROM runs WHERE id = ? AND state = 'stopped' AND outcome = 'stopped' AND archived_at IS NULL", runId);
  if (!stopped || (await askedToStop(tx, runId, true))) return false;
  const { byItself, brokeOff } = await endMarks(tx, runId);
  return byItself === true && brokeOff !== true;
}

/** Whether it is run `runId`'s host that says if a wake of its own goes on with it: the run is stopped, or asked to stop and
 *  its runner has not taken the stop yet, and either its host stopped it (a stop's `by_host`) or, `waitsOnKey`, its spent model key did, with nothing having gone on since and no
 *  person's stop kept. */
export async function hostSays(tx: Tx, runId: string, waitsOnKey: () => Promise<boolean>): Promise<boolean> {
  const end = await endOf(tx, runId);
  const over = end !== undefined && isFinalRunState(end.state);
  if (!end || (over && (end.state !== "stopped" || end.outcome !== "stopped"))) return false;
  const asked = await tx.all<{ kind: string; body: string | null; refused: string | null; taken_at: number | string | null }>("SELECT kind, body, refused, taken_at FROM commands WHERE run_id = ? AND kind IN ('stop', 'cancel', 'steer') ORDER BY id DESC", runId);
  const last = asked.map((row) => ({ ...row, said: JSON.parse(row.body ?? "null") as { went_on?: unknown; by_host?: unknown } | null }))
    .find(({ kind, refused, said }) => (kind === "stop" || kind === "cancel" ? said?.went_on !== true : refused === null));
  if (last?.kind === "stop" || last?.kind === "cancel") return last.kind === "stop" && last.said?.by_host === true && (over || (last.taken_at === null && last.refused === null));
  return over && (await waitsOnKey());
}

/** What run `runId`'s newest end says of a turn that nobody stopped (EndData.brokeOff, byItself). */
export async function endMarks(tx: Pick<Tx, "get"> & { readonly dialect: Dialect }, runId: string): Promise<{ readonly brokeOff?: unknown; readonly byItself?: unknown; readonly noComputer?: unknown }> {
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
