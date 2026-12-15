// A derived copy only. Neither claim selection nor cleanup may use this as evidence
// of ownership. A deleted setting or a competing keeper needs reconciliation at cutover.
import { keeperConflict, prepareLeaseWrite } from "./computer-leases.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import { agentComputerHoldKey, agentComputerRecordKey, KEPT_PREFIX } from "./store.js";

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
  // Both pages and future writers lock settings in family order (hold then record,
  // or the single run setting), then server_id, then the lease.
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

type Project = (hold: string | null, record: string | null) =>
  { state: string; deadlineMs: number | null; record: Record<string, unknown> } | undefined;

async function copyAgent(tx: Tx, ownerId: string, serverKey: string, identity: string, serverId: string, project: Project) {
  if (!ownerId) return "invalid";
  const lock = tx.dialect.claimOneLock;
  const h = agentComputerHoldKey(ownerId), r = agentComputerRecordKey(ownerId);
  const hold = await tx.get<Value>(`SELECT value FROM settings WHERE key = ?${lock}`, h);
  const record = await tx.get<Value>(`SELECT value FROM settings WHERE key = ?${lock}`, r);
  // Postgres cannot lock an absent sibling. Check the pair in one snapshot after
  // waiting for either lock. A later insert will be seen on the next scan.
  const pair = await tx.all<Value & { key: string }>("SELECT key, value FROM settings WHERE key IN (?, ?)", h, r);
  if (pair.find(row => row.key === h)?.value !== hold?.value ||
      pair.find(row => row.key === r)?.value !== record?.value) return "conflict";
  if (!hold && !record) return "unchanged";
  if (!await tx.get(`SELECT 1 FROM settings WHERE key = ? AND value = ?${lock}`, serverKey, identity)) return "conflict";
  const next = project(hold?.value ?? null, record?.value ?? null);
  if (!next) return "invalid";
  const old = await tx.get<Existing>(
    `SELECT revision, state, deadline_ms, record FROM computer_leases
     WHERE server_id = ? AND subject = 'agent' AND owner_id = ? AND resource_id = ''${lock}`, serverId, ownerId);
  if (old) {
    // Only replace an exact copy this importer could have made.
    const { hold, record } = (parse(old.record) as { imported?: { hold?: unknown; record?: unknown } } | null)?.imported ?? {};
    if ((hold !== null && typeof hold !== "string") || (record !== null && typeof record !== "string")) return "conflict";
    const prior = project(hold, record);
    if (!prior || prior.state !== old.state || prior.deadlineMs !== old.deadline_ms ||
        JSON.stringify(prior.record) !== old.record) return "conflict";
    if (old.record === JSON.stringify(next.record)) return "unchanged";
  }
  const key = { serverId, subject: "agent" as const, ownerId, resourceId: "" };
  const write = prepareLeaseWrite(serverId, { key, revision: old?.revision ?? null }, { key, ...next });
  return (typeof write === "function" ? await write(tx) : write).kind;
}

type Range = { clause: string; params: string[] };
type Copy = (tx: Tx, key: string, identity: string, serverId: string) => Promise<string>;

type Counts = { written: number; invalid: number; conflict: number; failed: number };
const empty = (): Counts => ({ written: 0, invalid: 0, conflict: 0, failed: 0 });

async function copyRows(db: StoreConnection, keys: string[], signal: AbortSignal, serverKey: string, copy: Copy,
  tally: (key: string) => Counts) {
  if (!keys.length) return "";
  const identity = await db.get<Value>("SELECT value FROM settings WHERE key = ?", serverKey);
  const serverId = identity && (parse(identity.value) as { id?: unknown } | null)?.id;
  if (!identity || typeof serverId !== "string" || !/^[0-9a-f]{12}$/.test(serverId)) {
    for (const key of keys) tally(key).invalid++;
    return "";
  }
  let last = "";
  for (const key of keys) {
    if (signal.aborted) break;
    const counts = tally(key);
    try {
      const result = await db.transaction(tx => copy(tx, key, identity.value, serverId));
      if (result === "written" || result === "invalid" || result === "conflict") counts[result]++;
      else if (result !== "unchanged") counts.failed++;
    } catch (error) {
      // A unique-index failure must leave the transaction before it can be counted.
      if (keeperConflict(error)) counts.conflict++;
      else counts.failed++;
    }
    last = key;
  }
  return last;
}

export function keeperImporter(db: StoreConnection, range: Range) {
  return async (after: string, signal: AbortSignal, serverKey: string, decode: Decode) => {
    const counts = empty();
    if (signal.aborted) return { after, ...counts };
    const keys = await db.all<{ key: string }>(
      `SELECT key FROM settings WHERE ${range.clause} AND key > ? ORDER BY key LIMIT ?`, ...range.params, after, PAGE);
    const last = await copyRows(db, keys.map(row => row.key), signal, serverKey,
      (tx, key, identity, id) => copyKeeper(tx, key, serverKey, identity, id, decode), () => counts);
    return { after: signal.aborted ? last || after : keys.length === PAGE ? last : "", ...counts };
  };
}

const PER_FAMILY = 16;
export function agentImporter(db: StoreConnection, range: (prefix: string) => Range) {
  const h = agentComputerHoldKey(""), r = agentComputerRecordKey("");
  const holds = range(h), records = range(r);
  const select = ({ clause }: Range) =>
    `SELECT key FROM (SELECT key FROM settings WHERE ${clause} AND key > ? ORDER BY key LIMIT ?) AS page`;
  const sql = `${select(holds)} UNION ALL ${select(records)} ORDER BY key`;
  return async (after: { hold: string; record: string }, signal: AbortSignal, serverKey: string, project: Project) => {
    const keys = signal.aborted ? [] : await db.all<{ key: string }>(sql,
      ...holds.params, after.hold, PER_FAMILY, ...records.params, after.record, PER_FAMILY);
    // If both ranges name an agent on this page, import it once and count
    // the result with the record. Each range still advances its own cursor.
    const owners = new Map<string, Counts>();
    function family(prefix: string) {
      const counts = empty();
      const found = keys.filter(row => row.key.startsWith(prefix));
      for (const { key } of found) owners.set(key.slice(prefix.length), counts);
      return { counts, after: found.length === PER_FAMILY ? found.at(-1)!.key : "" };
    }
    const hold = family(h), record = family(r);
    await copyRows(db, [...owners.keys()], signal, serverKey,
      (tx, key, identity, id) => copyAgent(tx, key, serverKey, identity, id, project), key => owners.get(key)!);
    return { hold: hold.counts, record: record.counts, after: signal.aborted ? after : { hold: hold.after, record: record.after } };
  };
}
