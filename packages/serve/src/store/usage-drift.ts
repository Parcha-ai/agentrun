import { canonical, sha256 } from "./agent-body.js";
import type { StoreNow } from "./fence.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import type { UsageDrift } from "./usage-snapshots.js";

export interface DriftApproval {
  /** Echo the exact evidence accepted by the host. */
  digest: string;
  operator: string;
  acknowledgement: string;
  evidence: string;
  /** The host attests shutdown or continued responsibility for reconciliation. */
  custody: "stopped" | "transferred";
}

export interface DriftRecord {
  item: UsageDrift;
  approval: DriftApproval;
  recordedAt: number;
  purgedAt?: number;
}

const prefix = (id: string) => "usage-drift." + sha256(id) + ".";
const key = (id: string, digest: string) => prefix(id) + digest;

// Like the cuts, the audit survives purge but not removal of the run itself.
export async function removeDrift(tx: Tx, id: string) {
  await tx.run("DELETE FROM settings WHERE key > ? AND key < ?", prefix(id), prefix(id) + "g");
}

async function read(tx: Tx, id: string, digest: string): Promise<DriftRecord | undefined> {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid usage digest.");
  const row = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key(id, digest));
  return row ? JSON.parse(row.value) : undefined;
}

type Inspect = (tx: Tx, id: string) => Promise<UsageDrift | undefined>;
async function checked(tx: Tx, inspect: Inspect, id: string, digest: string) {
  const item = await inspect(tx, id);
  if (!item || item.digest !== digest) throw new Error("Usage evidence changed. Inspect the run again.");
  return item;
}

function approvalFor(input: DriftApproval, expected: string): DriftApproval {
  const { digest, operator, acknowledgement, evidence, custody } = input;
  if (digest !== expected || ![operator, acknowledgement, evidence].every(ref =>
    typeof ref === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(ref)) ||
    (custody !== "stopped" && custody !== "transferred")) throw new Error("Incomplete usage acknowledgement.");
  return { digest, operator, acknowledgement, evidence, custody };
}

export function usageDrift(db: StoreConnection, clock: () => StoreNow, inspect: Inspect) {
  return {
    inspectDrift: (id: string) => db.transaction(tx => inspect(tx, id), { read: true }),
    driftAudit: (id: string, digest: string) => db.transaction(tx => read(tx, id, digest), { read: true }),
    // Commit before any file, learning record or journal can be removed. A crash here
    // leaves a retryable acknowledgement, never permission for a subsequent cut.
    recordDrift: (id: string, digest: string, input: DriftApproval) => db.transaction(async tx => {
      await tx.dialect.lockRow(tx, "runs", "id", id, "update");
      const approval = approvalFor(input, digest);
      const prior = await read(tx, id, digest);
      if (prior && canonical(prior.approval) !== canonical(approval)) throw new Error("Conflicting usage acknowledgement.");
      if (prior?.purgedAt !== undefined) return prior;
      const item = await checked(tx, inspect, id, digest);
      if (prior) return prior;
      const at = clock();
      const time = await tx.get<{ stamp: number }>(`SELECT ${at.sql} AS stamp`, ...at.params);
      const record: DriftRecord = { item, approval, recordedAt: time!.stamp };
      await tx.run("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
        key(id, digest), JSON.stringify(record), record.recordedAt);
      return record;
    }, { full: true }),
  };
}

// Caller holds the run lock. A price, new turn or other change after acknowledgement
// invalidates the operation. The audit's completion and tombstone commit together.
export async function finishDrift(tx: Tx, inspect: Inspect, id: string, digest: string, at: number) {
  const record = await read(tx, id, digest);
  if (!record) throw new Error("Missing usage acknowledgement.");
  await checked(tx, inspect, id, digest);
  await tx.run("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?",
    JSON.stringify({ ...record, purgedAt: at }), at, key(id, digest));
}
