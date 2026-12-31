// The disk is the unit of exclusion. A transaction that admits or claims a run takes the
// key shared with other runs. Only a disk step takes it exclusively.
import { ApiError } from "../errors.js";
import { randomUUID } from "node:crypto";
import { CLOCKS_MS } from "../workspace/run-copies.js";
import type { StoreConnection, Tx } from "./sqlite/connection.js";
import type { StoreNow } from "./fence.js";
import { KEPT_PREFIX, RUNNER_STALE_MS, type Settings } from "./store.js";
import { readableJson } from "./sqlite/run-launch.js";

export const serverFilesKey = (disk: string) => "archil.server-files." + disk;
export const HOLD_MS = 30_000;
export type DiskState = {
  owner?: string;
  owned?: true;
  switched?: true;
  done?: true;
  holder?: string;
  until?: number;
  deadline?: number;
};
export type DiskStep = "begin" | "renew" | "own" | "switch" | "done" | "release";

type Reader = { settings: Pick<Settings, "get"> };
export async function serverFilesOn(store: Reader, disk: string): Promise<boolean> {
  return (await store.settings.get(serverFilesKey(disk)) as DiskState | undefined)?.switched === true;
}

export class DiskBusy extends ApiError {
  constructor() {
    super("unavailable", "The disk is busy. Please try again shortly.", { retry_after_ms: 1_000 });
  }
}

const current = async (tx: Tx, n: StoreNow) =>
  Number((await tx.get<{ at: number }>(`SELECT ${n.sql} AS at`, ...n.params))!.at);

async function stateOf(tx: Tx, key: string): Promise<DiskState> {
  const row = await tx.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
  return row ? JSON.parse(row.value) as DiskState : {};
}

// A launch can name a disk even before its first claim. A pane may also take its
// workspace's disk at claim time. Include that disk while the choice is still open.
async function disksOf(tx: Tx, ids?: string[]): Promise<Map<string, Set<string>>> {
  const field = (value: string, ...path: string[]) => tx.dialect.jsonText(readableJson(tx.dialect, value), path);
  const rows = await tx.all<{ id: string; disk: string | null; named: string | null; pinned: string | null; own: string | null; pane: string | null; kept: string | null; record: string | null; state: string; up: boolean | number }>(
    `SELECT r.id, r.disk, r.state, ${field("l.body", "archil_disk", "disk_id")} AS named,
      ${field("p.value", "diskId")} AS pinned, ${field("a.value", "diskId")} AS own,
      CASE WHEN ${field("l.body", "pane")} IS NOT NULL THEN ${field("w.value", "diskId")} END AS pane,
      k.value AS record, ${field("k.value", "disk")} AS kept,
      EXISTS (SELECT 1 FROM computer_intervals i WHERE i.run_id = r.id AND i.ended_at IS NULL) AS up
     FROM runs r LEFT JOIN run_launch l ON l.run_id = r.id
     LEFT JOIN settings p ON p.key = 'archil.run.' || r.id
     LEFT JOIN settings a ON a.key = 'archil.agent.' || r.agent_id
     LEFT JOIN settings w ON w.key = 'archil.workspace-disk' || COALESCE('.' || r.workspace, '')
     LEFT JOIN settings k ON k.key = '${KEPT_PREFIX}' || r.id
     WHERE ${ids ? `r.id IN (${ids.map(() => "?").join(", ")})` :
      "r.state IN ('queued','running') OR k.key IS NOT NULL OR EXISTS (SELECT 1 FROM computer_intervals c WHERE c.run_id = r.id AND c.ended_at IS NULL)"}`,
    ...(ids ?? []));
  const disks = new Map<string, Set<string>>();
  for (const row of rows) {
    const kept = row.record !== null && JSON.parse(row.record)?.ended !== true;
    if (!ids && !kept && !row.up && row.state !== "queued" && row.state !== "running") continue;
    for (const id of [row.disk ?? row.named ?? row.pinned ?? row.own, row.pane, row.pinned, kept && row.kept]) {
      if (!id) continue;
      if (!disks.has(id)) disks.set(id, new Set());
      disks.get(id)!.add(row.id);
    }
  }
  return disks;
}

async function earlier(tx: Tx, n: StoreNow, runner?: string): Promise<boolean> {
  const { knowsServerFiles } = await import("../runner/presence.js");
  const rows = await tx.all<{ runner: string; incarnation: string; version: string | null }>(
    "SELECT runner, incarnation, version FROM runners WHERE " + (runner === undefined
      ? `seen_at >= ${n.sql} - ${tx.dialect.bigintParam}` : "runner = ?"),
    ...(runner === undefined ? [...n.params, RUNNER_STALE_MS] : [runner]));
  return (runner !== undefined && !rows.length) || rows.some(row => !knowsServerFiles(row));
}

async function requireRunners(tx: Tx, n: StoreNow): Promise<void> {
  if (await earlier(tx, n)) throw new ApiError("unavailable", "Once a disk is switched, an engine without this piece can't serve it.", { retry_after_ms: 10_000 });
}

/** Check in the transaction that just wrote the launch or command, or locked the rows to claim.
 * A poll leaves busy rows alone. Admission rolls back the entire write. */
export async function blockedRuns(tx: Tx, clock: () => StoreNow, ids: string[], runner?: string): Promise<Set<string>> {
  const blocked = new Set<string>();
  const disks = await disksOf(tx, ids);
  for (const disk of [...disks.keys()].sort()) {
    const key = serverFilesKey(disk);
    await tx.dialect.lockKey(tx, key, "shared");
    const state = await stateOf(tx, key);
    if (!state.switched && !state.holder) continue;
    if (!state.switched && state.until! > await current(tx, clock())) {
      if (runner === undefined) throw new DiskBusy();
    } else if (state.switched) {
      if (runner === undefined) {
        await requireRunners(tx, clock());
        continue;
      }
      if (!await earlier(tx, clock(), runner)) continue;
    } else continue;
    for (const id of disks.get(disk)!) blocked.add(id);
  }
  return blocked;
}

export class DiskHoldLost extends Error {
  constructor() { super("The disk hold expired."); }
}

const pagePrefix = (disk: string) => "archil.import-page." + disk + ".";

// The shared locks last through admission. Each writer then has its own expiring
// row on each disk, so completing one page cannot release another page's hold.
export async function openImportPage(db: StoreConnection, clock: () => StoreNow, disks: readonly string[], deadline?: number) {
  const page = randomUUID();
  const rows: string[] = [];
  await db.transaction(async tx => {
    for (const disk of [...new Set(disks)].sort()) {
      const key = serverFilesKey(disk);
      await tx.dialect.lockKey(tx, key, "shared");
      const state = await stateOf(tx, key);
      if (state.holder && state.until! > await current(tx, clock())) throw new DiskBusy();
      if (deadline === undefined) continue;
      const row = pagePrefix(disk) + page;
      const n = clock();
      await tx.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ${n.sql})`,
        row, JSON.stringify(deadline + CLOCKS_MS), ...n.params);
      rows.push(row);
    }
  });
  return async () => {
    if (rows.length) await db.transaction(async tx => {
      for (const key of rows) await tx.run("DELETE FROM settings WHERE key = ?", key);
    });
  };
}

async function requireIdle(tx: Tx, disk: string, now: number): Promise<void> {
  const prefix = pagePrefix(disk);
  const pages = await tx.all<{ key: string; value: string }>(
    `SELECT key, value FROM settings WHERE substr(key, 1, ${prefix.length}) = ?`, prefix);
  for (const page of pages) {
    if (Number(page.value) > now) throw new DiskBusy();
    await tx.run("DELETE FROM settings WHERE key = ?", page.key);
  }
  if ((await disksOf(tx)).has(disk)) throw new DiskBusy();
  // A kept computer can outlive the run's rows until the janitor ends it.
  const kept = await tx.all<{ value: string }>(
    `SELECT value FROM settings WHERE substr(key, 1, ${KEPT_PREFIX.length}) = ?
      AND ${tx.dialect.jsonText(readableJson(tx.dialect, "value"), ["disk"])} = ?`, KEPT_PREFIX, disk);
  if (kept.some(row => JSON.parse(row.value)?.ended !== true)) throw new DiskBusy();
  const agent = await tx.get(`SELECT 1 FROM settings c JOIN settings a ON c.key = 'agent_computer:' || substr(a.key, 14)
    WHERE a.key LIKE 'archil.agent.%' AND ${tx.dialect.jsonText(readableJson(tx.dialect, "a.value"), ["diskId"])} = ? LIMIT 1`, disk);
  if (agent) throw new DiskBusy();
}

export async function diskStep(tx: Tx, clock: () => StoreNow, disk: string, holder: string, step: DiskStep, budget?: number): Promise<DiskState> {
  const key = serverFilesKey(disk);
  await tx.dialect.lockKey(tx, key);
  const old = await stateOf(tx, key);
  const now = await current(tx, clock());
  const state = { ...old };
  if (step === "begin") {
    if (old.done) return old;
    if (old.holder && old.until! > now) throw new DiskBusy();
    if (!Number.isSafeInteger(budget) || budget! <= 0) throw new RangeError("A positive time limit is required.");
    await requireIdle(tx, disk, now);
    await requireRunners(tx, clock());
    state.owner ??= holder;
    state.holder = holder;
    state.deadline = now + budget!;
  } else {
    if (old.holder !== holder || old.until! <= now) throw new DiskHoldLost();
    if (step === "own") state.owned = true;
    if (step === "switch") {
      if (!old.owned) throw new DiskHoldLost();
      await requireIdle(tx, disk, now);
      await requireRunners(tx, clock());
      state.switched = true;
    }
    if (step === "done") {
      if (!old.switched) throw new DiskHoldLost();
      state.done = true;
    }
  }
  if (step === "done" || step === "release") {
    delete state.holder;
    delete state.deadline;
    delete state.until;
  } else state.until = Math.min(state.deadline!, now + HOLD_MS);
  const n = clock();
  if (step === "begin") {
    await tx.run(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ${n.sql})
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`, key, JSON.stringify(state), ...n.params);
  } else {
    // Compare both the exact lease and its expiry in the write that publishes the mark.
    const changed = await tx.runCounted(`UPDATE settings SET value = ?, updated_at = ${n.sql}
      WHERE key = ? AND value = ? AND ${n.sql} < ${tx.dialect.bigintParam}`,
      JSON.stringify(state), ...n.params, key, JSON.stringify(old), ...n.params, old.until!);
    if (!changed) throw new DiskHoldLost();
  }
  return state;
}
