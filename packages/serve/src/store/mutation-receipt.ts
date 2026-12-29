// A receipt belongs in the transaction that changes the resource. No separate "pending" commit:
// a crash leaves either the result and its mutation, or neither. The scope names the resource so
// purge can erase every answer without reading a response or retaining the request.
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { storeNow } from "./fence.js";

export interface MutationKey {
  readonly scope: string;
  readonly key: string;
  readonly fingerprint: string;
  /** null keeps a turn command until the run is purged. */
  readonly lifetimeMs: number | null;
}

export interface MutationResult {
  readonly fingerprint: string;
  readonly commandId: number | null;
  readonly answer: { status: number; body: unknown };
}

export interface CommandReceipt extends MutationKey {
  readonly answer: MutationResult["answer"];
}

export const turnScope = (runId: string): string => "turn." + runId;
export const messageScope = (runId: string): string => "messages." + runId;
/** The scopes of what a keyed create made, one receipt per key, naming its id alone. */
export const AGENT_CREATES = "agents.create";
export const TRIGGER_CREATES = "triggers.create";

/** The first write of a create's transaction: refused (AlreadyCommitted) when its key already made one, and written in
 *  the same commit as what it makes. The key is locked first, so two servers that make under one key at once take turns. */
export async function claimCreate(tx: Tx, slot: MutationKey, id: string, now: () => number): Promise<void> {
  await tx.dialect.lockKey(tx, `${slot.scope}|${slot.key}`);
  await reserveReceipt(tx, slot, now);
  await commitReceipt(tx, { ...slot, answer: { status: 201, body: { id } } }, null, now);
}

export async function readReceipt(db: Pick<StoreConnection, "dialect" | "get">, slot: MutationKey, now: () => number): Promise<MutationResult | undefined> {
  const clock = storeNow(db.dialect, now);
  const row = await db.get<{ response: string }>(
    `SELECT response FROM idempotency WHERE scope = ? AND key = ? ${slot.lifetimeMs === null ? "" : `AND at >= ${clock.sql} - ?`}`,
    slot.scope, slot.key, ...(slot.lifetimeMs === null ? [] : [...clock.params, slot.lifetimeMs]),
  );
  return row && JSON.parse(row.response);
}

export class AlreadyCommitted extends Error {
  constructor(readonly result: MutationResult) { super("the mutation already committed"); }
}

/** Run under the domain's resource lock. The primary key is a second line of defence. */
export async function reserveReceipt(tx: Tx, slot: MutationKey, now: () => number): Promise<void> {
  const existing = await readReceipt(tx, slot, now);
  if (existing) throw new AlreadyCommitted(existing);
  if (slot.lifetimeMs === null) return;
  // Amortize cleanup over writes to this resource. Purge also erases the entire scope.
  const clock = storeNow(tx.dialect, now);
  await tx.run(`DELETE FROM idempotency WHERE scope = ? AND at < ${clock.sql} - ?`,
    slot.scope, ...clock.params, slot.lifetimeMs);
}

export async function commitReceipt(tx: Tx, slot: CommandReceipt, commandId: number | null, now: () => number): Promise<void> {
  const clock = storeNow(tx.dialect, now);
  const result: MutationResult = { fingerprint: slot.fingerprint, commandId, answer: slot.answer };
  await tx.run(`INSERT INTO idempotency (scope, key, response, at) VALUES (?, ?, ?, ${clock.sql})`,
    slot.scope, slot.key, JSON.stringify(result), ...clock.params);
}
