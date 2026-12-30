import type { Tx } from "./sqlite/connection.js";

/** The command row a claim writes when its run closes: the store's own, in no list of the run's commands (Store.commands,
 *  commandsOf). It holds only for that claim: a run parked, released or claimed again takes messages as before. */
export const CLOSING = "closing";

/** A message that never opens an ended run again (runs-over-store.ts `steerOnly`): the run's end refuses it untaken. */
export const neverReopens = (kind: string, body: unknown): boolean => kind === "steer" && (body as { reopens?: unknown } | null)?.reopens === false;

/** The caller holds the run's commands lock, as every reader and writer of the mark does. */
export async function isClosing(tx: Tx, runId: string): Promise<boolean> {
  const mark = await tx.get<{ body: string }>("SELECT body FROM commands WHERE run_id = ? AND kind = ? ORDER BY id DESC LIMIT 1", runId, CLOSING);
  if (!mark) return false;
  const run = await tx.get<{ epoch: number | string }>("SELECT epoch FROM runs WHERE id = ? AND runner IS NOT NULL", runId);
  return run !== undefined && Number(run.epoch) === (JSON.parse(mark.body) as { epoch: number }).epoch;
}

/** Whether a stop of the run is asked and not taken yet: its end follows. The caller holds the run's commands lock. */
export const stopWaits = async (tx: Tx, runId: string): Promise<boolean> =>
  (await tx.get("SELECT 1 AS waits FROM commands WHERE run_id = ? AND kind = 'stop' AND taken_at IS NULL AND refused IS NULL LIMIT 1", runId)) !== undefined;

/** Whether a message that never opens the run again waits for its loop. The caller holds the run's commands lock. */
export async function messageWaits(tx: Tx, runId: string): Promise<boolean> {
  const rows = await tx.all<{ body: string }>("SELECT body FROM commands WHERE run_id = ? AND kind = 'steer' AND taken_at IS NULL AND refused IS NULL", runId);
  return rows.some((row) => neverReopens("steer", JSON.parse(row.body)));
}
