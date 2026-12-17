import { createHash, randomUUID } from "node:crypto";
import type { EntryLike } from "../timeline/index.js";
import { claimFence, storeNow } from "./fence.js";
import { readableJson } from "./sqlite/run-launch.js";
import type { Claim, OwedPrice } from "./store.js";
import type { Dialect } from "./dialect.js";
import type { SqliteExecutor, StoreConnection } from "./sqlite/connection.js";
import type { TimeSource } from "./usage-snapshots.js";

const runKey = (runId: string) => createHash("sha256").update(runId).digest("hex");
const pending = (runId: string, source: TimeSource) => `usage-release.${runKey(runId)}.${source}`;
const prefix = (runId: string) => `usage-entry.${runKey(runId)}.`;
// Bound the whole hexadecimal suffix for both reads and purge.
function custodyRange(runId: string) {
  const prefix = `usage-custody.${runKey(runId)}.`;
  return [prefix, prefix + "g"] as const;
}
export interface ComputeHold {
  provider: string;
  providerId: string;
  epoch: number;
  from: number;
  to?: number;
  prices?: readonly OwedPrice[];
}

// One immutable start per meter attachment, including reattachment to a kept
// computer. A late stop may only close its own start, never a new claim's.
export async function recordCustody(db: StoreConnection, now: () => number, claim: Claim,
  provider: string, providerId: string, from: number, to?: number, prices?: readonly OwedPrice[]) {
  const { runId, epoch } = claim;
  const identity = { provider, providerId, epoch, from };
  const start = JSON.stringify({ ...identity, prices });
  const key = custodyRange(runId)[0] + runKey(JSON.stringify(identity));
  if (to !== undefined) {
    await db.write([{ sql: "UPDATE settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?",
      params: [JSON.stringify({ ...identity, prices, to }), to, key, start] }], { full: true });
    return;
  }
  return db.transaction(async tx => {
    await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
    const fence = claimFence(claim, storeNow(tx.dialect, now));
    return !!await tx.get(`INSERT INTO settings (key, value, updated_at)
      SELECT ?, ?, ? FROM runs WHERE ${fence.where} AND EXISTS
      (SELECT 1 FROM run_launch WHERE run_id = ? AND ${tx.dialect.jsonText(readableJson(tx.dialect, "body"), ["features", "live_usage_v1"])} IS NOT NULL)
      ON CONFLICT (key) DO NOTHING RETURNING key`, key, start, from, ...fence.params, runId);
  }, { full: true });
}

type Writer = Pick<SqliteExecutor, "run">;

// This write commits with the resource close. A newer close replaces the
// token, so an older observation cannot retire work it never saw.
export async function requireTimeSample(tx: Writer, dialect: Dialect, runId: string, source: TimeSource, at: number) {
  await tx.run(`INSERT INTO settings (key, value, updated_at)
    SELECT ?, ?, ? FROM run_launch WHERE run_id = ? AND ${dialect.jsonText(readableJson(dialect, "body"), ["features", "live_usage_v1"])} IS NOT NULL
    ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    pending(runId, source), JSON.stringify({ runId, token: randomUUID() }), at, runId);
}

export function hasPendingTime(tx: Pick<SqliteExecutor, "get">, runId: string) {
  return tx.get("SELECT 1 FROM settings WHERE key IN (?, ?)", pending(runId, "compute_time"), pending(runId, "browser_time"));
}

export function acknowledgeTime(tx: Writer, runId: string, source: TimeSource, token: string) {
  return tx.run("DELETE FROM settings WHERE key = ? AND value = ?", pending(runId, source), token);
}

// Only pointers are indexed. The journal owns each browser record and its order.
export async function indexBrowser(tx: Writer, dialect: Dialect, runId: string, id: number, at: number) {
  await tx.run(`INSERT INTO settings (key, value, updated_at)
    SELECT ?, ?, ? FROM run_launch WHERE run_id = ? AND ${dialect.jsonText(readableJson(dialect, "body"), ["features", "live_usage_v1"])} IS NOT NULL
    ON CONFLICT (key) DO NOTHING`, prefix(runId) + id, String(id), at, runId);
}

export function startBrowserIndex(tx: Writer, runId: string) {
  return tx.run("INSERT INTO settings (key, value, updated_at) VALUES (?, '0', 0) ON CONFLICT (key) DO NOTHING", prefix(runId));
}

export function timeEvidence(db: StoreConnection) {
  return {
    async computeHolds(runId: string): Promise<ComputeHold[]> {
      const rows = await db.all<{ value: string }>("SELECT value FROM settings WHERE key > ? AND key < ?", ...custodyRange(runId));
      return rows.map(row => JSON.parse(row.value));
    },
    pendingTime: async (runId: string, source: TimeSource) =>
      (await db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", pending(runId, source)))?.value,
    // Runs already in progress at upgrade may predate the index. Cover them once.
    async prepareBrowser(runId: string, at: number) {
      const key = prefix(runId);
      if (await db.get("SELECT 1 FROM settings WHERE key = ?", key)) return;
      await db.transaction(async tx => {
        await tx.dialect.lockRow(tx, "runs", "id", runId, "update");
        if (!await tx.get("SELECT 1 FROM run_launch WHERE run_id = ?", runId)) return;
        await tx.run(`INSERT INTO settings (key, value, updated_at)
          SELECT ? || CAST(id AS TEXT), CAST(id AS TEXT), ? FROM pi_entries
          WHERE run_id = ? AND conversation_id = 1 AND ${tx.dialect.jsonText(readableJson(tx.dialect, "record"), ["kind"])} LIKE 'agentrun.browser%'
          ON CONFLICT (key) DO NOTHING`, key, at, runId);
        await startBrowserIndex(tx, runId);
      });
    },
    async browserEntries(runId: string): Promise<EntryLike[]> {
      const key = prefix(runId);
      const rows = await db.all<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1
        AND id IN (SELECT CAST(value AS BIGINT) FROM settings WHERE key > ? AND key < ?) ORDER BY id`, runId, key, key + ":");
      return rows.map(row => JSON.parse(row.record));
    },
  };
}

export async function dropTimeEvidence(tx: Writer, runId: string) {
  const key = prefix(runId);
  await tx.run("DELETE FROM settings WHERE key > ? AND key < ?", ...custodyRange(runId));
  await tx.run("DELETE FROM settings WHERE (key >= ? AND key < ?) OR key IN (?, ?)",
    key, key + ":", pending(runId, "compute_time"), pending(runId, "browser_time"));
}
