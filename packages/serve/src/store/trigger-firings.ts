import type { Tx } from "./sqlite/connection.js";

export const RUN_DELETED = "its run was deleted";

/** The caller holds the recipient's run lock. Retire its pending deliveries before the recipient is cleared, while the
 *  run still identifies them as deliveries. This write takes no trigger lock. */
export async function retireDeliveriesTo(tx: Tx, runId: string): Promise<void> {
  await tx.run(
    "UPDATE trigger_firings SET status = 'skipped', reason = ?, run_id = NULL, retry_at = NULL, payload = NULL, attrs = NULL WHERE run_id = ? AND status = 'sent' AND retry_at IS NOT NULL",
    RUN_DELETED, runId,
  );
}
