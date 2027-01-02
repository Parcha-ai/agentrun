// Both adapters take the agent and its runs in the same order. No disk call is made inside this transaction.
import { createHash } from "node:crypto";
import { agentDiskKey, agentDiskOf, runDiskKey, runDiskKept, workspaceDiskKey } from "../../archil-settings.js";
import { purgingKey } from "../../agent-delete.js";
import { idlePaused } from "../../idle-pause.js";
import { readLaunchBody } from "../../run-launch.js";
import { FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED, unlandedOf } from "../../timeline/timeline.js";
import { earlierFolderKey, folderFinished, folderGoingKey } from "../../workspace/earlier-folder-row.js";
import { COPY_PREFIX, runCopyKey, runCopyPrefix, type RunCopy } from "../../workspace/run-copies.js";
import { workspaceDiskOf } from "../../workspace/workspace-disk.js";
import { missedCopyKey } from "../command-keys.js";
import { folderUnsavedKey } from "../folder-unsaved-mark.js";
import { lostStartsKeyOf } from "../lost-starts-key.js";
import { olderComputerKeyOf } from "../older-computer-key.js";
import { serverFilesKey } from "../server-files.js";
import { agentComputerHoldKey, agentComputerRecordKey, FINAL_STATES, KEPT_PREFIX, PACK_PREFIX, UNSAVED_PREFIX,
  type DiskComparison, type DiskSwitch, type RunState, type SwitchStatus } from "../store.js";
import type { Tx } from "./connection.js";
import { readableJson } from "./run-launch.js";

type Setting = { key: string; value: string; updated_at: number };
type Undo = { epoch: number; disk?: unknown; pin?: Setting; copy: Setting; activeUntil: number | null };
type Copy = RunCopy & { undo?: Undo };
type Row = {
  id: string; workspace: string | null; state: RunState; epoch: number; runner: string | null; summary: string | null;
  wake_at: number | null; disk: string | null; purged_at: number | null; left_running_at: number | null;
};
type Result = DiskComparison | { status: SwitchStatus };

const parsed = (row?: Setting) => row && JSON.parse(row.value);
const digest = (values: unknown) => createHash("sha256").update(JSON.stringify(values)).digest("hex");

export async function switchRunDisk(tx: Tx, request: DiskSwitch, expected: DiskComparison | undefined, started: number, now: () => number,
    lockCommands: (tx: Tx, runId: string) => Promise<void>): Promise<Result> {
  const { agentId, runId, workspace, defaultRegion, placement, since, back } = request;
  const lock = expected ? tx.dialect.claimOneLock : "";
  const refuse = (status: SwitchStatus): Result => ({ status: expected ? "busy" : status });
  const owner = await tx.get<{ deleting: boolean | number }>(
    "SELECT archived_at IS NOT NULL AND external_ref IS NOT NULL AS deleting FROM agents WHERE id = ? AND workspace = ? AND purged_at IS NULL" + lock,
    agentId, workspace);
  if (!owner) return refuse("not_found");
  if (expected) await lockCommands(tx, runId);
  const rows = await tx.all<Row>(`SELECT id, workspace, state, epoch, runner, summary, wake_at, disk, purged_at, left_running_at
    FROM runs WHERE agent_id = ? ORDER BY id${lock}`, agentId);
  const run = rows.find(r => r.id === runId);
  // The agent was scoped above. A run created through its agent inherits that workspace.
  if (!run || (run.workspace ?? workspace) !== workspace) return refuse("not_found");

  const prefix = runCopyPrefix(runId);
  const copies = (await tx.all<Setting>("SELECT key, value, updated_at FROM settings WHERE key >= ? AND key < ? ORDER BY key" + lock,
    prefix, prefix.slice(0, -1) + ";")).map(row => ({ row, place: parsed(row) as Copy }));
  const switched = copies.find(c => c.place.undo);
  if (back ? !switched : switched) return { status: "already" };
  const undo = switched?.place.undo;
  if (undo && Number(run.epoch) !== undo.epoch) return { status: "worked_since" };
  if (expected && Number(run.epoch) !== expected.epoch) return { status: "busy" };
  if (run.disk !== null) return refuse("own_disk_named");

  const key = runDiskKey(runId);
  const keys = [key, workspaceDiskKey(workspace), agentDiskKey(agentId), folderGoingKey(runId), purgingKey(agentId),
    PACK_PREFIX + runId, earlierFolderKey(runId), folderUnsavedKey(runId), missedCopyKey(runId),
    UNSAVED_PREFIX + agentId + ":" + runId, agentComputerRecordKey(agentId), agentComputerHoldKey(agentId)];
  const settings = new Map((await tx.all<Setting>(`SELECT key, value, updated_at FROM settings WHERE key IN (${keys.map(() => "?")}) ORDER BY key${lock}`, ...keys)).map(s => [s.key, s]));
  const store = { settings: { get: async (key: string) => parsed(settings.get(key)) } };
  if (owner.deleting || run.purged_at !== null || settings.has(folderGoingKey(runId)) || settings.has(purgingKey(agentId))) return refuse("deleting");
  if (await tx.get("SELECT 1 FROM commands WHERE run_id = ? AND taken_at IS NULL AND refused IS NULL LIMIT 1", runId)) return refuse("command_waiting");
  if (run.state === "queued") return refuse("queued");
  if (await tx.get("SELECT 1 FROM agent_attaches WHERE run_id = ?", runId)) return refuse("terminal_open");
  if (run.runner !== null || (!FINAL_STATES.includes(run.state) && (!idlePaused(run) || run.wake_at !== null))) return refuse("working");
  if (settings.has(PACK_PREFIX + runId)) return refuse("packed");
  const launched = await tx.get<{ body: string }>("SELECT body FROM run_launch WHERE run_id = ?" + lock, runId);
  const body = launched && JSON.parse(launched.body);
  const launch = readLaunchBody(body);
  if (!launch) return refuse("no_launch");
  // A run with a source project, or with one file system, is not switched.
  if (!back && (launch.sourceProject || launch.oneFileSystem)) return refuse("unsupported");
  if (launch.pane || launch.native || launch.existingComputer || launch.hold?.agent === false || launch.oneFileSystemUnread) return refuse("unsupported");
  const earlier = parsed(settings.get(earlierFolderKey(runId)));
  if ((earlier || launch.filesFromRun) && !folderFinished(earlier)) return refuse("saving");
  if (settings.has(missedCopyKey(runId)) || settings.has(UNSAVED_PREFIX + agentId + ":" + runId)) return refuse("files_unsaved");
  const kind = tx.dialect.jsonText(readableJson(tx.dialect, "record"), ["kind"]);
  const notes = await tx.all<{ record: string }>(`SELECT record FROM pi_entries WHERE run_id = ? AND conversation_id = 1
    AND ${kind} IN (?, ?) ORDER BY id`, runId, FOLDER_SYNC_FAILED, FOLDER_SYNC_LANDED);
  if (unlandedOf(notes.map(note => JSON.parse(note.record))).length || (!notes.length && settings.has(folderUnsavedKey(runId)))) return refuse("files_unsaved");
  if (copies.some(c => c.place.until > Date.now())) return refuse("importing");

  const destination = await workspaceDiskOf(store, workspace, defaultRegion, placement);
  if (!destination || destination.pending || destination.removing) return refuse("no_copy");
  const { diskId: target, region } = destination;
  const agent = await agentDiskOf(store, agentId, defaultRegion, placement);
  if (!agent || agent.removing || agent.pending || agent.region !== region) return refuse("unsupported");
  const source = agent.diskId;
  const pin = settings.get(key);
  const current = await runDiskKept(store, runId, launch);
  if (source === target || (current && (current.diskId !== (back ? target : source) || (current.region ?? defaultRegion) !== region))) return refuse("unsupported");
  const onTarget = copies.filter(c => c.place.diskId === target && c.place.region === region);
  const copy = switched ?? onTarget.find(c => c.place.agentId === agentId);
  if (!copy) return refuse(onTarget.length ? "copied_to_another_agent" : "no_copy");
  if (undo && (switched!.place.diskId !== source || parsed(undo.copy).diskId !== target || onTarget.length)) return refuse("busy");
  const origin = { agentId, diskId: source, region };
  const originKey = runCopyKey(runId, origin);
  if (!back && copies.some(c => c.row.key === originKey)) return refuse("busy");

  // A saved pin can precede a named launch. A deleted run still has a tombstone but lost its attempts and intervals.
  const disk = tx.dialect.jsonText(readableJson(tx.dialect, "l.body"), ["archil_disk", "disk_id"]);
  const history = await tx.all<{
    id: string; named: string | null; pin: string | null; kept: string | null; offload: string | null;
    previous: string | null; standing: boolean | number; start: number | null; ended: number | null; up: number | boolean;
  }>(
    `SELECT r.id, ${disk} AS named, p.value AS pin, k.value AS kept, o.value AS offload, c.value AS previous,
      EXISTS (SELECT 1 FROM settings WHERE (key >= 'standing_computer:' || r.id || ':' AND key < 'standing_computer:' || r.id || ';')
        OR key IN (? || r.id, ? || r.id)) AS standing,
      (SELECT MAX(claimed_at) FROM run_attempts WHERE run_id = r.id) AS start,
      (SELECT MAX(ended_at) FROM computer_intervals WHERE run_id = r.id) AS ended,
      EXISTS (SELECT 1 FROM computer_intervals WHERE run_id = r.id AND ended_at IS NULL) AS up
     FROM runs r LEFT JOIN run_launch l ON l.run_id = r.id
     LEFT JOIN settings p ON p.key = 'archil.run.' || r.id
     LEFT JOIN settings k ON k.key = ? || r.id
     LEFT JOIN settings o ON o.key = 'offload_keep:' || r.id
     LEFT JOIN settings c ON c.key = ? || r.id || ':' || ?
     WHERE r.agent_id = ? ORDER BY r.id`, lostStartsKeyOf(""), olderComputerKeyOf(""), KEPT_PREFIX,
    COPY_PREFIX, originKey.slice(prefix.length), agentId);
  const peers = [];
  let activeUntil: number | null = null;
  let compareHome = since === undefined;
  const held = parsed(settings.get(agentComputerRecordKey(agentId)))?.run;
  const holding = parsed(settings.get(agentComputerHoldKey(agentId)))?.run;
  for (const [index, row] of rows.entries()) {
    const h = history[index];
    if (h?.id !== row.id || history.length !== rows.length) return { status: "home_differs" };
    const kept = h.kept !== null ? JSON.parse(h.kept) : undefined;
    const offload = h.offload !== null ? JSON.parse(h.offload) : undefined;
    const open = h.up || h.standing || holding === row.id || (h.offload !== null && (offload?.state !== "ended" || offload.why === "lost")) || (h.kept !== null && kept?.ended !== true) || held === row.id;
    if (row.id === runId) {
      if (kept?.commands?.items?.length && !kept.ended) return refuse("terminal_open");
      if (kept?.taker?.saving) return refuse("saving");
      if (open) return refuse("computer_open");
    }
    if (row.purged_at !== null) {
      if (since === undefined || row.purged_at >= since) compareHome = true;
      continue;
    }
    if ((row.disk ?? h.named ?? (h.pin && JSON.parse(h.pin)?.diskId) ?? source) !== source) {
      // Switching a sibling must not erase the history of its claims on this disk.
      const prior: Undo | undefined = h.previous && JSON.parse(h.previous).undo;
      if (since !== undefined && prior && (prior.activeUntil == null || prior.activeUntil >= since)) compareHome = true;
      continue;
    }
    if (row.id !== runId && (open || row.runner !== null || row.state === "running")) return { status: "home_differs" };
    peers.push([row.id, row.epoch, h.ended]);
    // A claim begun before since may have held the folder until left_running_at.
    const incomplete = row.epoch > 0 && (h.start === null || row.left_running_at === null || Number(h.start) > Number(row.left_running_at));
    const last = incomplete ? null : Math.max(Number(row.left_running_at), Number(h.ended));
    if (row.id === runId) activeUntil = last;
    if (since !== undefined && (last === null || last >= since)) compareHome = true;
  }

  const layout = [];
  for (const id of [source, target].sort()) {
    const name = serverFilesKey(id);
    if (expected) await tx.dialect.lockKey(tx, name, "shared");
    const state = parsed(await tx.get<Setting>("SELECT value FROM settings WHERE key = ?", name));
    if (state?.holder && state.until > Date.now()) return refuse("busy");
    layout.push(state?.switched === true);
  }
  const observation: DiskComparison = { status: "ready", source, target, region, started, epoch: Number(run.epoch), compareHome,
    guard: digest([run, launched, pin, copies, source, target, region, layout, !!back]), peers: digest(peers) };
  if (!expected) return observation;
  const expired = () => performance.now() - started > 300_000;
  if (expired()) return { status: "unreadable" };
  if (observation.peers !== expected.peers || (compareHome && !expected.compareHome)) return { status: "home_differs" };
  if (observation.guard !== expected.guard) return { status: "busy" };
  if (request.dry) return { status: "would_switch" };

  // Serialize with DELETE's insert even when there was no mark to lock. Hold it only for these writes.
  const going = folderGoingKey(runId);
  const at = now();
  if (!await tx.runCounted("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING", going, "true", at)) {
    return { status: "deleting" };
  }
  const unmark = () => tx.run("DELETE FROM settings WHERE key = ?", going);
  if (expired()) {
    await unmark();
    return { status: "unreadable" };
  }
  // A failed write rolls the mark back with the placement. Send no further statement on failure.
  // Keep only the previous placement fields. The reverse copy is also the undo record and goes with normal copy cleanup.
  const restore: Undo = { epoch: observation.epoch, disk: body.archil_disk, pin, copy: copy.row, activeUntil };
  body.archil_disk = undo ? undo.disk : { disk_id: target, region, kind: "workspace" };
  await tx.run("UPDATE run_launch SET body = ? WHERE run_id = ?", JSON.stringify(body), runId);
  if (pin) await tx.run("UPDATE settings SET value = ?, updated_at = ? WHERE key = ?",
    undo?.pin?.value ?? JSON.stringify({ diskId: target, region, kind: "workspace" }), undo?.pin?.updated_at ?? at, key);
  await tx.run("UPDATE settings SET key = ?, value = ?, updated_at = ? WHERE key = ?",
    undo?.copy.key ?? originKey, undo?.copy.value ?? JSON.stringify({ ...copy.place, ...origin, undo: restore }),
    undo?.copy.updated_at ?? at, copy.row.key);
  await unmark();
  return { status: "switched" };
}
