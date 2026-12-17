import type { Tx } from "./sqlite/connection.js";

export class BalancePauseActive extends Error {}

function control(body: string): { pause_id: string; turn_id: string } {
  const value = JSON.parse(body);
  if (typeof value?.pause_id !== "string" || !value.pause_id ||
      typeof value.turn_id !== "string" || !value.turn_id) {
    throw new Error("Invalid balance control in the run's commands.");
  }
  return value;
}

/** The caller holds the run lock. An accepted stop blocks even before the runner takes it.
 * Only an applied, matching funded resume after the newest stop can clear it. */
export async function hasActiveBalanceStop(tx: Tx, runId: string): Promise<boolean> {
  const rows = await tx.all<{ body: string }>(
    `SELECT body FROM commands
     WHERE run_id = ? AND refused IS NULL
       AND id >= (SELECT MAX(id) FROM commands WHERE run_id = ? AND kind = 'balance_pause' AND refused IS NULL)
       AND (kind = 'balance_pause' OR (kind = 'balance_resume' AND taken_at IS NOT NULL))
     ORDER BY id`,
    runId, runId,
  );
  if (!rows.length) return false;
  const [pause, ...resumes] = rows.map(row => control(row.body));
  return !resumes.some(resume => resume.pause_id === pause.pause_id && resume.turn_id === pause.turn_id);
}
