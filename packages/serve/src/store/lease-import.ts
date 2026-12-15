// A derived copy only. Neither claim selection nor cleanup may use this as evidence
// of ownership. A deleted setting or a competing keeper needs reconciliation at cutover.
import { keeperConflict, prepareLeaseWrite } from "./computer-leases.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { KEPT_PREFIX } from "./store.js";

const PAGE = 32;
type Keeper = {
  provider: string; id: string; started?: number; until: number;
  taking?: number; ending?: true; ended?: true;
};
type Decode = (value: unknown) => Keeper | undefined;
type Value = { value: string };
type Existing = { revision: number; state: string; deadline_ms: number | null; record: string };

function parse(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

const resourceOf = (kept: Keeper): string => JSON.stringify([kept.started ?? null, kept.provider, kept.id]);

async function copyKeeper(tx: Tx, key: string, serverKey: string, identity: string, serverId: string, decode: Decode) {
  // Lock order for both import and future writers: source setting first, then lease.
  // SQLite holds its writer lock already. Postgres waits for the current row.
  const lock = tx.dialect.claimOneLock;
  const source = await tx.get<Value>(`SELECT value FROM settings WHERE key = ?${lock}`, key);
  if (!source) return "unchanged";
  if (!await tx.get(`SELECT 1 FROM settings WHERE key = ? AND value = ?${lock}`, serverKey, identity)) return "conflict";
  const kept = decode(parse(source.value));
  const ownerId = key.slice(KEPT_PREFIX.length);
  if (!kept || !ownerId || !Number.isSafeInteger(kept.until)) return "invalid";
  const resourceId = resourceOf(kept);
  const target = { serverId, subject: "run" as const, ownerId, resourceId };
  const state = kept.ended ? "ended" : kept.ending ? "ending" : kept.taking !== undefined ? "taking" : "kept";
  const record = { imported: kept };
  const old = await tx.get<Existing>(
    `SELECT revision, state, deadline_ms, record FROM computer_leases
     WHERE server_id = ? AND subject = 'run' AND owner_id = ? AND resource_id = ?${lock}`,
    serverId, ownerId, resourceId,
  );
  if (old) {
    const previous = parse(old.record);
    if (!previous || typeof previous !== "object" || !("imported" in previous) || Object.keys(previous).length !== 1) return "conflict";
    const imported = decode(previous.imported);
    if (!imported || resourceOf(imported) !== resourceId) return "conflict";
    if (old.state === state && old.deadline_ms === kept.until && old.record === JSON.stringify(record)) return "unchanged";
  }
  const write = prepareLeaseWrite(serverId, { key: target, revision: old?.revision ?? null },
    { key: target, state, deadlineMs: kept.until, record });
  return (typeof write === "function" ? await write(tx) : write).kind;
}

export function keeperImporter(db: StoreConnection, range: { clause: string; params: string[] }) {
  return async (after: string, signal: AbortSignal, serverKey: string, decode: Decode) => {
    const counts = { written: 0, invalid: 0, conflict: 0, failed: 0 };
    if (signal.aborted) return { after, ...counts };
    const keys = await db.all<{ key: string }>(
      `SELECT key FROM settings WHERE ${range.clause} AND key > ? ORDER BY key LIMIT ?`, ...range.params, after, PAGE);
    if (!keys.length) return { after: "", ...counts };
    const identity = await db.get<Value>("SELECT value FROM settings WHERE key = ?", serverKey);
    const serverId = identity && (parse(identity.value) as { id?: unknown } | null)?.id;
    if (!identity || typeof serverId !== "string" || !/^[0-9a-f]{12}$/.test(serverId)) {
      return { after: "", ...counts, invalid: keys.length };
    }
    for (const { key } of keys) {
      if (signal.aborted) return { after, ...counts };
      try {
        const result = await db.transaction(tx => copyKeeper(tx, key, serverKey, identity.value, serverId, decode));
        if (result === "written" || result === "invalid" || result === "conflict") counts[result]++;
        else if (result !== "unchanged") counts.failed++;
      } catch (error) {
        // A unique-index failure must leave the transaction before it can be counted.
        if (keeperConflict(error)) counts.conflict++;
        else counts.failed++;
      }
      after = key;
    }
    return { after: keys.length === PAGE ? after : "", ...counts };
  };
}
