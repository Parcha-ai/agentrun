import { pendingDeliveryFor, startable, undelivered } from "./trigger-firing-state.js";
import { type DeviceAdmission, type Firing, FiringMoved, type MessageFiring, type NewFiring } from "./store.js";
import type { Tx } from "./sqlite/connection.js";

export const RUN_DELETED = "its run was deleted";

/** The caller holds the recipient's run lock. Retire its pending deliveries before the recipient is cleared, while the
 *  run still identifies them as deliveries. This write takes no trigger lock. */
export async function retireDeliveriesTo(tx: Tx, runId: string): Promise<void> {
  await tx.run(
    `UPDATE trigger_firings SET status = 'skipped', reason = ?, run_id = NULL, retry_at = NULL, payload = NULL, attrs = NULL WHERE ${pendingDeliveryFor}`,
    RUN_DELETED, runId,
  );
}

/** The trigger is already locked. Return false when its key is already recorded. */
export async function recordFiring(tx: Tx, triggerId: string, firing: NewFiring, at: number): Promise<boolean> {
  const { key, by, nominalAt, status, reason, count, catchUp, payload, attrs, shown } = firing;
  return (await tx.runCounted(
    `INSERT INTO trigger_firings (trigger_id, key, by, nominal_at, status, at, reason, count, catch_up, payload, attrs, shown) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (trigger_id, key) DO NOTHING`,
    triggerId, key, by, nominalAt, status, at, reason ?? null, count ?? null, catchUp ? 1 : null, status === "due" ? (payload ?? null) : null,
    attrs === undefined ? null : JSON.stringify(attrs ?? null), shown === false ? 0 : 1,
  )) === 1;
}

/** A local fire with no prior row. A settled key conflicts and rolls back its staged run. */
export function recordStartedFiring(tx: Tx, firing: Firing, runId: string, at: number): Promise<void> {
  return tx.run(
    "INSERT INTO trigger_firings (trigger_id, key, by, nominal_at, status, at, run_id, catch_up) VALUES (?, ?, ?, ?, 'started', ?, ?, ?)",
    firing.triggerId, firing.key, firing.by ?? null, firing.nominalAt ?? null, at, runId, firing.catchUp === undefined ? null : firing.catchUp ? 1 : 0,
  );
}

// A private cursor, never part of the source the API shows. The trigger lock serializes its
// reads and writes with activation changes, duplicate detection and the due queue in both stores.
export const deviceKey = (id: string) => "trigger.device.v1." + id;
type DeviceCursor = { activation: string; reading?: DeviceAdmission["reading"] };
export async function deviceCursor(db: Pick<Tx, "get">, id: string): Promise<DeviceCursor | undefined> {
  const row = await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", deviceKey(id));
  return row && JSON.parse(row.value);
}

type StartCheck = { readonly kind: "local" } | { readonly kind: "host"; readonly admittedAt: number };

/** The caller holds the trigger lock. A host request checked in its window can commit after the deadline. */
export async function startRecordedFiring(tx: Tx, { triggerId, key }: Pick<Firing, "triggerId" | "key">, runId: string, at: number, check: StartCheck): Promise<boolean> {
  const filter = check.kind === "local" ? "status = 'due'" : `${startable} AND (status = 'due' OR retry_at >= ?)`;
  const params = check.kind === "local" ? [] : [check.admittedAt];
  const row = await tx.get<{ attrs: unknown }>(`SELECT attrs FROM trigger_firings WHERE trigger_id = ? AND key = ? AND ${filter}`, triggerId, key, ...params);
  if (!row) return false;
  const attrs = typeof row.attrs === "string" ? JSON.parse(row.attrs) : row.attrs;
  if (attrs?._activation !== undefined) {
    if (attrs._activation !== (await deviceCursor(tx, triggerId))?.activation) return false;
    // Hold the source and any action device through commit. Revocation updates these rows.
    const devices = new Set<string>([attrs.computer]);
    if (attrs._output) devices.add(attrs._output);
    for (const id of [...devices].sort()) {
      if (!await tx.get(`SELECT id FROM paired_computers WHERE id = ? AND revoked_at IS NULL${tx.dialect.claimOneLock}`, id)) return false;
    }
  }
  await linkConversation(tx, triggerId, key, attrs, runId, at);
  return (await tx.runCounted(
    `UPDATE trigger_firings SET status = 'started', run_id = ?, retry_at = NULL, waits_on = NULL, payload = NULL, attrs = NULL, reason = NULL, attempts = 0 WHERE trigger_id = ? AND key = ? AND ${filter}`,
    runId, triggerId, key, ...params,
  )) === 1;
}

/** Firing `key`, whose attrs (`attrs`, as the row holds them) name a conversation, started with run `runId`: the
 *  conversation's run from now on, its opener cleared, so a restart never finds the conversation without its run.
 *  Only while no other firing is opening it (a firing that ended with no run gave its place to another). Made at `at`
 *  when new; an existing one's last_at is left to the engine's own clock. */
export async function linkConversation(tx: Tx, triggerId: string, key: string, attrs: unknown, runId: string, at: number): Promise<void> {
  const parsed: unknown = typeof attrs === "string" ? JSON.parse(attrs) : attrs;
  const conversation = parsed !== null && typeof parsed === "object" ? (parsed as { conversation?: unknown }).conversation : undefined;
  if (typeof conversation !== "string") return;
  // Only a run of the trigger's agent as it is now: a start that read the trigger before its move (a host's) never
  // makes a run of the agent it left the conversation's.
  await tx.run(
    `INSERT INTO trigger_conversations (trigger_id, key, run_id, opener, created_at, last_at)
     SELECT t.id, ?, r.id, NULL, ?, ? FROM triggers t JOIN runs r ON r.agent_id = t.agent_id WHERE t.id = ? AND r.id = ?
     ON CONFLICT (trigger_id, key) DO UPDATE SET run_id = excluded.run_id, opener = NULL
     WHERE trigger_conversations.opener IS NULL OR trigger_conversations.opener = ?`,
    conversation, at, at, triggerId, runId, key,
  );
}

/** A due event, or a host delivery for the same recipient within its admitted window. */
export const deliverable = `${undelivered} AND (status = 'due' OR retry_at >= ?)`;
export const DELIVERY_CLEARED = "retry_at = NULL, waits_on = NULL, payload = NULL, attrs = NULL, attempts = 0";

/** A queue-bound delivery skips under the trigger lock, before any command is written. */
export function skipDelivery(tx: Tx, { triggerId, key }: MessageFiring, reason: string): Promise<void> {
  return tx.run(`UPDATE trigger_firings SET status = 'skipped', reason = ?, ${DELIVERY_CLEARED} WHERE trigger_id = ? AND key = ?`, reason, triggerId, key);
}

/** The other firings one message tells of (MessageFiring.told), settled with it: only those still due. */
export async function skipTold(tx: Tx, { told = [] }: MessageFiring): Promise<void> {
  for (const { triggerId, key, reason } of told) await tx.run(`UPDATE trigger_firings SET status = 'skipped', reason = ?, ${DELIVERY_CLEARED} WHERE trigger_id = ? AND key = ? AND status = 'due'`, reason, triggerId, key);
}

/** The command and receipt share a transaction. A moved receipt rolls back the command and any reopen. */
export async function writeDelivery(tx: Tx, { triggerId, key }: MessageFiring, runId: string, admittedAt: number): Promise<void> {
  const sent = await tx.runCounted(
    `UPDATE trigger_firings SET status = 'sent', run_id = ?, reason = NULL, ${DELIVERY_CLEARED} WHERE trigger_id = ? AND key = ? AND ${deliverable}`,
    runId, triggerId, key, runId, admittedAt,
  );
  if (sent === 0) throw new FiringMoved(triggerId, key);
}
