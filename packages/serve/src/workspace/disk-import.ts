// EXPERIMENTAL. The server keeps the move journal outside both agent folders.
// Only an open page keeps names. Completed writes keep hashes of the path and the kind-qualified identity.
import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "../errors.js";
import type { Settings } from "../store/index.js";
import { SYNC_META_MAX, syncMetaOf } from "./archil.js";
import type { ArchilDisk } from "./archil-disk.js";
import { importCommand } from "./import-command.js";
import { agentFolderKey } from "./workspace-disk.js";

/** The settings key of the agent id reserved for external reference `ref` ("<source>:<kind>:<id>") by an import. */
export const importAgentKey = (ref: string): string => `archil.import-agent.${ref}`;

type Reserved = { readonly agentId: string; readonly workspace: string };
const reservedOf = (row: unknown): Reserved | undefined => {
  const { agentId, workspace } = (typeof row === "object" && row !== null ? row : {}) as { agentId?: unknown; workspace?: unknown };
  return typeof agentId === "string" && typeof workspace === "string" ? { agentId, workspace } : undefined;
};

/** The agent id an import in `workspace` reserved for `ref`, or undefined (none, or another workspace's). */
export async function importedAgentId(settings: Pick<Settings, "get">, ref: string, workspace: string | null | undefined): Promise<string | undefined> {
  const held = reservedOf(await settings.get(importAgentKey(ref)));
  return held !== undefined && held.workspace === workspace ? held.agentId : undefined;
}

/** The agent id for `ref`'s folder in `workspace`: the one reserved before (two imports at once keep the first one
 *  written), else `fresh`; undefined when another workspace's import holds `ref`. */
export async function reserveImportAgent(settings: Pick<Settings, "putIfAbsent">, ref: string, workspace: string, fresh: string): Promise<string | undefined> {
  const held = reservedOf(await settings.putIfAbsent(importAgentKey(ref), { agentId: fresh, workspace })) ?? { agentId: fresh, workspace };
  return held.workspace === workspace ? held.agentId : undefined;
}

export type RunReason =
  | { kind: "for_now"; reason: "working" | "saving" | "unreadable" }
  | { kind: "for_good"; reason: "removed" | "holds_place" };

type Import = {
  disk: ArchilDisk;
  fromDisk: string;
  fromAgent: string;
  agentId: string;
  workspace: string;
  settings: Settings;
  part: string;
  runs: string[];
  move: string;
  cursor: string;
  dry: boolean;
  close: boolean;
  reserve(): Promise<void>;
  runReason(): Promise<RunReason | undefined>;
};

type Plan = [path: string, wanted: string, existing: string | null][];
type Permit = [wanted: string, existing: string | null, temporary: string];
type Journal = { held: Record<string, string | [string, string]>; pending?: Record<string, Permit>; cleanup?: string[] };
type Report = {
  counts: Record<string, { count: number; bytes: number }>;
  programs: number;
  left_out: Record<string, number>;
  same: boolean;
  different: string[];
  extra: number;
  overlap: { count: number; same: boolean };
  refused: { count: number; paths: string[] };
  written: string[];
  done: boolean;
  next: string | null;
};

const JOURNAL_MAX = 8 * 1024 * 1024;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const shortHash = (text: string) => hash(text).slice(0, 16);
const unknown = () => new ApiError("upstream_failed", "The import result is not known. Try again with the same part and move.", { retryable: true });
const unsupported = () => new ApiError("precondition_failed", "Import requires disk exec with two folder mounts.");
const busy = () => new ApiError("upstream_failed", "The folder is in use, try again.", { retryable: true });
class MissingMount extends Error {}

function diskMessage(error: unknown): string {
  const message = (error as { message?: unknown })?.message;
  return typeof message === "string" ? message : "";
}

function diskFailure(error: unknown): never {
  const status = (error as { status?: number })?.status;
  const message = diskMessage(error);
  if (/queued for the root delegation/i.test(message)) throw busy();
  if (status === 501 || /(?:mounts?|exec).*(?:not supported|unsupported|not implemented)|(?:unsupported|does not support).*(?:mounts?|exec)/i.test(message)) throw unsupported();
  throw unknown();
}

async function withinDeadline<T>(deadline: number, operation: () => Promise<T>): Promise<T> {
  const budget = deadline - Date.now();
  if (budget < 1000) throw unknown();
  let timer: NodeJS.Timeout | undefined;
  try {
    const limit = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(unknown()), budget);
    });
    return await Promise.race([limit, operation()]);
  } finally {
    clearTimeout(timer);
  }
}

async function execute(job: Import, deadline: number, step: object, sourceOnly = false) {
  const marker = randomUUID();
  const budget = deadline - Date.now();
  const command = importCommand({
    sync: syncMetaOf(job.part), syncMax: SYNC_META_MAX,
    marker, part: job.part, cursor: job.cursor, dry: job.dry, sourceOnly, budget, until: deadline - 3000, ...step,
  });
  if (!job.disk.importExec) throw unsupported();
  if (Buffer.byteLength(command) >= 80_000) throw unknown();
  const target = { disk: job.disk.id, subdirectory: agentFolderKey(job.agentId), readOnly: false, queueMs: 10000 } as const;
  let result;
  try {
    result = await withinDeadline(deadline, () => job.disk.importExec!({
      command,
      disks: {
        source: { disk: job.fromDisk, subdirectory: agentFolderKey(job.fromAgent), readOnly: true },
        ...(sourceOnly ? {} : { target }),
      },
    }));
  } catch (error) {
    if (!("allow" in step) && /configured subdirectory does not exist/i.test(diskMessage(error))) {
      throw new MissingMount();
    }
    diskFailure(error);
  }
  if (result?.exitCode !== 0 || !result.stdout) throw unknown();
  let reply;
  try {
    reply = JSON.parse(result.stdout);
  } catch {
    throw unknown();
  }
  if (reply?.marker !== marker) throw unknown();
  return reply;
}

function empty(run_reason?: RunReason) {
  const none = { count: 0, bytes: 0 };
  const left_out: Record<string, number> = {};
  if (run_reason) left_out.unexportable = 1;
  return { counts: { folder: none, link: none, file: none }, programs: 0, left_out, same: !run_reason,
    different: [], extra: 0, overlap: { count: 0, same: !run_reason }, refused: { count: 0, paths: [] }, written: 0, done: true, next: null,
    ...(run_reason ? { run_reason } : {}) };
}

type Inventory = {
  plan: Plan;
  last: string | null;
  more: boolean;
  failed: Record<string, string>;
  omitted: Record<string, number>;
};

export async function copyAgentFolder(job: Import) {
  const deadline = Date.now() + 115_000;
  const { settings, disk, fromDisk, fromAgent, agentId, workspace, move } = job;
  const key = "archil.import-move." + hash(JSON.stringify([workspace, disk.id, agentId, fromDisk, fromAgent, move]));
  const previous = await settings.get(key) as Journal | undefined;
  if (job.close) {
    if (previous && !(await settings.removeIf(key, previous))) throw busy();
    return { ...empty(), closed: true };
  }
  const reason = await job.runReason();
  if (reason) return empty(reason);

  // A restart can visit earlier pages before it reaches the interrupted writes.
  // The destination can still hold either side of each pending rename.
  const held = { ...previous?.held };
  const cleanup = new Set(previous?.cleanup);
  for (const [path, [wanted, , temp]] of Object.entries(previous?.pending ?? {})) {
    const pathHash = shortHash(path);
    const known = held[pathHash];
    const earlier = Array.isArray(known) ? known[1] : known;
    const candidate = shortHash(wanted);
    held[pathHash] = earlier && earlier !== candidate ? [earlier, candidate] : candidate;
    cleanup.add(path.slice(0, path.lastIndexOf("/") + 1) + temp);
  }

  // Try both mounts first. A source-only plan confirms that the missing folder is the target.
  const read = { cleanup: [...cleanup], runs: job.cursor ? [] : job.runs.map((id) => hash(id).slice(0, 24)) };
  let missing = false;
  let inventory: Inventory;
  try {
    inventory = await execute(job, deadline, read);
  } catch (error) {
    if (!(error instanceof MissingMount)) throw error;
    missing = true;
    try {
      inventory = await execute(job, deadline, read, true);
    } catch (sourceError) {
      if (sourceError instanceof MissingMount) return { ...empty(), source_absent: true };
      throw sourceError;
    }
  }
  const { plan, last, more, failed, omitted } = inventory;
  if (!Array.isArray(plan)) throw unknown();
  const allow: Record<string, Permit> = {};
  const sync = syncMetaOf(job.part);
  for (const [path, wanted, old] of plan) {
    const prior = previous?.pending?.[path];
    const pathHash = shortHash(path);
    if (old !== null) {
      const known = held[pathHash];
      const observed = shortHash(old);
      if (Array.isArray(known) ? !known.includes(observed) : known !== observed) continue;
      held[pathHash] = observed;
    }
    if (wanted === old) continue;
    allow[path] = [wanted, old, prior?.[2] ?? ".import-" + randomUUID()];
  }

  const changed = await job.runReason();
  if (changed) return empty(changed);
  const pending = { held, pending: allow, cleanup: [...cleanup] };
  if (!job.dry) {
    // An interrupted page still needs its staging names for cleanup.
    if (previous?.pending === undefined && Buffer.byteLength(JSON.stringify(pending)) > JOURNAL_MAX) {
      throw new ApiError("precondition_failed", "The import move record is full. Close this move, then continue with a new move_id and the same cursor.", {
        details: { reason: "import_move_full" },
      });
    }
    await job.reserve();
    if (missing) {
      await withinDeadline(deadline, () => disk.createObject(agentFolderKey(agentId) + "/", new Uint8Array(0))).catch(diskFailure);
    }
    if (!await settings.replaceManyIf([{ key, was: previous, value: pending }])) throw busy();
  }

  // Recheck both identities under the write hold and verify each installed file.
  const step = { allow, cleanup: pending.cleanup, last, more, failed };
  const report = await execute(job, deadline, step, missing && job.dry) as Report;
  if (!Array.isArray(report.written) || typeof report.done !== "boolean") throw unknown();
  if (!job.dry) {
    const saved = { ...held };
    for (const path of report.written) saved[shortHash(path)] = shortHash(allow[path]![0]);
    if (!await settings.replaceIf(key, pending, { held: saved })) throw busy();
  }
  const { counts, programs, same, different, extra, overlap, refused, written, done, next } = report;
  const left_out = { ...omitted };
  for (const [name, count] of Object.entries(report.left_out)) left_out[name] = (Object.hasOwn(left_out, name) ? left_out[name] : 0) + count;
  return { counts, programs, left_out, same, different, extra, overlap, refused, written: written.filter(path => path !== sync).length, done, next };
}
