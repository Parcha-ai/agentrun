// The caller supplies its own server identity and the key it observed. The proposed row may
// replace only that key. Which actor can ask for which state is outside this storage operation.
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { StoreConstraint } from "./store.js";

/** A machine of one run, an agent's single slot (empty resource), or a disk of one run. */
interface ComputerLeaseKey {
  readonly serverId: string;
  readonly subject: "run" | "agent" | "mount";
  readonly ownerId: string;
  readonly resourceId: string;
}

/** A create expects absence. Every replacement names the revision it observed. */
interface ComputerLeaseMatch {
  readonly key: ComputerLeaseKey;
  readonly revision: number | null;
}

interface ComputerLeaseWrite {
  readonly key: ComputerLeaseKey;
  readonly state: string;
  readonly deadlineMs: number | null;
  readonly record: Readonly<Record<string, unknown>>;
}

type ComputerLeaseResult =
  | { readonly kind: "written"; readonly revision: number }
  | { readonly kind: "wrong_server" }
  | { readonly kind: "wrong_key" }
  | { readonly kind: "conflict" };

// Kept separate from Store, which is visible to callers through ServeOptions.openStore.
export interface LeaseStore {
  /** Create at revision one or replace at the next revision. A stale match or a second selected
   *  keeper for the same run returns a conflict. The caller supplies its server ID independently. */
  moveComputerLease(serverId: string, expected: ComputerLeaseMatch, next: ComputerLeaseWrite): Promise<ComputerLeaseResult>;
}

function sameKey(a: ComputerLeaseKey, b: ComputerLeaseKey): boolean {
  return a.serverId === b.serverId && a.subject === b.subject && a.ownerId === b.ownerId && a.resourceId === b.resourceId;
}

// Postgres names the partial index. SQLite identifies it by its table and ordered columns.
// Only this violation is a competing keeper. Anything else must reach the caller.
export function keeperConflict(error: unknown): boolean {
  if (!(error instanceof StoreConstraint) || error.rule !== "unique") return false;
  if (error.index !== undefined) return error.index === "computer_leases_keeper";
  const { unique } = error;
  return unique?.table === "computer_leases" && unique.columns.length === 2 &&
    unique.columns[0] === "server_id" && unique.columns[1] === "owner_id";
}

// Capture caller-owned data before queuing the transaction. Imports already holding a
// source row can apply the same guarded statement on their existing transaction.
export function prepareLeaseWrite(serverId: string, expected: ComputerLeaseMatch, next: ComputerLeaseWrite):
  ComputerLeaseResult | ((tx: Tx) => Promise<ComputerLeaseResult>) {
  const { key, revision } = expected;
  if (!serverId || serverId !== key.serverId) return { kind: "wrong_server" };
  if (!sameKey(key, next.key)) return { kind: "wrong_key" };

  // Both connections replace NULs and cannot represent lone surrogates. Never let a
  // lossy conversion address a different lease. Capture all inputs before queuing.
  const identity = [serverId, key.subject, key.ownerId, key.resourceId];
  if (identity.some((part) => /[\u0000\ud800-\udfff]/u.test(part))) return { kind: "wrong_key" };
  if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER)) {
    return { kind: "conflict" };
  }
  const values = [next.state, next.deadlineMs, JSON.stringify(next.record)];

  return async (tx) => {
    // The comparison and write are a single statement on both databases. A missing row
    // can only be created explicitly, never by a replacement that lost its target.
    const changed = revision === null
      ? await tx.runCounted(
          `INSERT INTO computer_leases (server_id, subject, owner_id, resource_id, revision, state, deadline_ms, record)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT (server_id, subject, owner_id, resource_id) DO NOTHING`,
          ...identity, ...values,
        )
      : await tx.runCounted(
          `UPDATE computer_leases SET revision = revision + 1, state = ?, deadline_ms = ?, record = ?
           WHERE server_id = ? AND subject = ? AND owner_id = ? AND resource_id = ? AND revision = ?`,
          ...values, ...identity, revision,
        );
    if (changed === 0) return { kind: "conflict" };
    return { kind: "written", revision: (revision ?? 0) + 1 };
  };
}

export function computerLeaseWriter(db: StoreConnection): LeaseStore["moveComputerLease"] {
  return async (serverId, expected, next) => {
    const write = prepareLeaseWrite(serverId, expected, next);
    if (typeof write !== "function") return write;
    try {
      return await db.transaction(write);
    } catch (error) {
      // A failed statement aborts the transaction on Postgres. Translate after rollback.
      if (keeperConflict(error)) return { kind: "conflict" };
      throw error;
    }
  };
}
