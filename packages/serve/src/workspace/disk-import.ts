// EXPERIMENTAL. The server keeps the move journal outside both agent folders.
// Only an open page keeps names. Completed writes keep hashes of the path and the kind-qualified identity.
import { createHash, randomUUID } from "node:crypto";
import { ApiError } from "../errors.js";
import type { Settings } from "../store/index.js";
import { SYNC_META_MAX, syncMetaOf } from "./archil.js";
import type { ArchilDisk } from "./archil-disk.js";
import type { ImportSources } from "./import-sources.js";
import { importCommand } from "./import-command.js";
import { openCopyPage } from "./run-copies.js";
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
  /** The region of `disk`. */
  region: string;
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
  /** Installed, but the page ended before the read-back. */
  unverified: string[];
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

async function execute(job: Import, deadline: number, step: object, only?: "source" | "target") {
  const marker = randomUUID();
  const budget = deadline - Date.now();
  const command = importCommand({
    sync: syncMetaOf(job.part), syncMax: SYNC_META_MAX,
    marker, part: job.part, cursor: job.cursor, dry: job.dry, sourceOnly: only === "source", budget, until: deadline - 3000, ...step,
  });
  if (!job.disk.importExec) throw unsupported();
  if (Buffer.byteLength(command) >= 80_000) throw unknown();
  const target = { disk: job.disk.id, subdirectory: agentFolderKey(job.agentId), readOnly: false, queueMs: 10000 } as const;
  let result;
  try {
    result = await withinDeadline(deadline, () => job.disk.importExec!({
      command,
      disks: {
        ...(only === "target" ? {} : { source: { disk: job.fromDisk, subdirectory: agentFolderKey(job.fromAgent), readOnly: true } }),
        ...(only === "source" ? {} : { target }),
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
  const none = () => ({ count: 0, bytes: 0 });
  const left_out: Record<string, number> = {};
  if (run_reason) left_out.unexportable = 1;
  return { counts: { folder: none(), link: none(), file: none() }, programs: 0, left_out, same: !run_reason,
    different: [] as string[], extra: 0, overlap: { count: 0, same: !run_reason }, refused: { count: 0, paths: [] as string[] }, written: 0, done: true, next: null as string | null,
    ...(run_reason ? { run_reason } : {}) };
}

type Inventory = {
  plan: Plan;
  last: string | null;
  more: boolean;
  failed: Record<string, string>;
  omitted: Record<string, number>;
};

function missingFallback() {
  const page = empty();
  page.same = page.overlap.same = false;
  page.left_out.fallback_missing = 1;
  return page;
}

/** What the destination can hold at a path whose write was begun and not confirmed: either side of its rename. */
function eitherSide(known: string | [string, string] | undefined, wanted: string): string | [string, string] {
  const earlier = Array.isArray(known) ? known[1] : known;
  const candidate = shortHash(wanted);
  return earlier && earlier !== candidate ? [earlier, candidate] : candidate;
}

const stagedAt = (path: string, temporary: string) => path.slice(0, path.lastIndexOf("/") + 1) + temporary;

/** The staging files an interrupted page may have left. The journal alone names them, so they go before it does. */
async function removeStaged(job: Import, deadline: number, previous: Journal) {
  const cleanup = new Set(previous.cleanup);
  for (const [path, [, , temporary]] of Object.entries(previous.pending ?? {})) cleanup.add(stagedAt(path, temporary));
  if (!cleanup.size) return;
  try {
    const reply = await execute({ ...job, part: "home", cursor: "" }, deadline, { clean: true, cleanup: [...cleanup] }, "target");
    if (reply.cleaned !== true) throw unknown();
  } catch (error) {
    // No destination folder holds no staging file.
    if (!(error instanceof MissingMount)) throw error;
  }
}

type PageOptions = { deadline?: number; inferred?: boolean; skipSummary?: boolean };

export async function copyAgentFolder(job: Import, options: PageOptions = {}) {
  const { deadline = Date.now() + 115_000, inferred, skipSummary } = options;
  const { settings, disk, fromDisk, fromAgent, agentId, workspace, move } = job;
  const key = "archil.import-move." + hash(JSON.stringify([workspace, disk.id, agentId, fromDisk, fromAgent, move]));
  const previous = await settings.get(key) as Journal | undefined;
  if (job.close) {
    if (previous) await removeStaged(job, deadline, previous);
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
    held[pathHash] = eitherSide(held[pathHash], wanted);
    cleanup.add(stagedAt(path, temp));
  }

  // Try both mounts first. A source-only plan confirms that the missing folder is the target.
  const read = { inferred, skipSummary, cleanup: [...cleanup], runs: job.cursor ? [] : job.runs.map((id) => hash(id).slice(0, 24)) };
  let missing = false;
  let inventory: Inventory;
  try {
    inventory = await execute(job, deadline, read);
  } catch (error) {
    if (!(error instanceof MissingMount)) throw error;
    missing = true;
    try {
      inventory = await execute(job, deadline, read, "source");
    } catch (sourceError) {
      if (sourceError instanceof MissingMount) return inferred ? missingFallback() : { ...empty(), source_absent: true };
      throw sourceError;
    }
  }
  if (inferred && "missing" in inventory && inventory.missing) return missingFallback();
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

  // A run's part is on record before its first file, and the run is asked about after (run-copies.ts).
  const run = /^runs\/([^/]+)\/work$/.exec(job.part)?.[1];
  const changed = await job.runReason();
  if (changed) return empty(changed);
  const pending = { held, pending: allow, cleanup: [...cleanup] };
  let copying;
  if (!job.dry) {
    // An interrupted page still needs its staging names for cleanup.
    if (previous?.pending === undefined && Buffer.byteLength(JSON.stringify(pending)) > JOURNAL_MAX) {
      throw new ApiError("precondition_failed", "The import move record is full. Close this move, then continue with a new move_id and the same cursor.", {
        details: { reason: "import_move_full" },
      });
    }
    await job.reserve();
    if (run !== undefined) {
      copying = await openCopyPage(settings, run, { diskId: disk.id, region: job.region, agentId }, deadline);
      if (!copying) throw busy();
      const late = await job.runReason();
      if (late) {
        await copying.undo();
        return empty(late);
      }
    }
    if (missing) {
      await withinDeadline(deadline, () => disk.createObject(agentFolderKey(agentId) + "/", new Uint8Array(0))).catch(diskFailure);
    }
    if (!await settings.replaceManyIf([{ key, was: previous, value: pending }])) throw busy();
  }

  // Recheck both identities under the write hold and verify each installed file.
  const step = { allow, cleanup: pending.cleanup, last, more, failed };
  const report = await execute(job, deadline, step, missing && job.dry ? "source" : undefined) as Report;
  await copying?.over();
  if (!Array.isArray(report.written) || !Array.isArray(report.unverified) || typeof report.done !== "boolean") throw unknown();
  if (!job.dry) {
    const saved = { ...held };
    for (const path of report.written) saved[shortHash(path)] = shortHash(allow[path]![0]);
    for (const path of report.unverified) saved[shortHash(path)] = eitherSide(saved[shortHash(path)], allow[path]![0]);
    if (!await settings.replaceIf(key, pending, { held: saved })) throw busy();
  }
  const { counts, programs, same, different, extra, overlap, refused, written, done, next } = report;
  const left_out = { ...omitted };
  for (const [name, count] of Object.entries(report.left_out)) left_out[name] = (Object.hasOwn(left_out, name) ? left_out[name] : 0) + count;
  return { counts, programs, left_out, same, different, extra, overlap, refused, written: written.filter(path => path !== sync).length, done, next };
}

type Page = Awaited<ReturnType<typeof copyAgentFolder>>;
type SourceReport = { disk_id: string; parts: (Page & { part: string; run_id?: string })[]; closed?: boolean; source_absent?: boolean };

function combine(total: ReturnType<typeof empty>, page: Page) {
  for (const kind of ["file", "folder", "link"] as const) {
    total.counts[kind].count += page.counts[kind].count;
    total.counts[kind].bytes += page.counts[kind].bytes;
  }
  for (const [name, count] of Object.entries(page.left_out)) {
    total.left_out[name] = (Object.hasOwn(total.left_out, name) ? total.left_out[name] : 0) + count;
  }
  total.programs += page.programs;
  total.extra += page.extra;
  total.written += page.written;
  total.same &&= page.same && !("source_absent" in page);
  total.overlap.count += page.overlap.count;
  total.overlap.same &&= page.overlap.same;
  total.refused.count += page.refused.count;
  total.refused.paths.push(...page.refused.paths.slice(0, 20 - total.refused.paths.length));
  total.different.push(...page.different.slice(0, 20 - total.different.length));
  total.done = page.done;
  total.next = page.next;
}

// The listing path shares the page format, aggregation and request deadline.
export { empty as emptyImportPage, combine as combineImportPage, withinDeadline as withinImportDeadline, unknown as importUnknown };

type Common = Omit<Import, "fromDisk" | "part" | "runs" | "runReason">;

export async function copyAgentSources(job: Common, { groups, omitted, noted }: ImportSources, part: string | undefined,
    run: string | undefined, reason: (id?: string) => Promise<RunReason | undefined>) {
  const deadline = Date.now() + 115_000;
  const sources: SourceReport[] = [];
  const total = { ...empty(), sources, left_out: { ...omitted, ...(job.close ? {} : noted) } };
  if (Object.keys(omitted).length) total.same = false;
  if (!groups.length) return total;
  const roots = new Map<string, string>();
  const jobs = groups.map(group => ({
    ...job, fromDisk: group.diskId, runs: group.runs, part: "home", runReason: () => reason(),
  }));
  if (job.close) {
    for (const source of jobs) {
      await copyAgentFolder(source, { deadline });
      sources.push({ disk_id: source.fromDisk, parts: [], closed: true });
    }
    return { ...total, closed: true };
  }
  if (part === "run" && !groups.some(group => group.runs.length)) return total;
  if (job.agentId === job.fromAgent && groups.some(group => group.diskId === job.disk.id)) {
    throw new ApiError("bad_request", "The source and destination are the same agent folder.");
  }

  // Discover both shared roots, including metadata-only roots, before reserving
  // an agent or starting any part. Never use the destination for discovery.
  for (const source of jobs) {
    const report: SourceReport = { disk_id: source.fromDisk, parts: [] };
    sources.push(report);
    let found;
    try {
      found = await execute(source, deadline, { probe: true }, "source");
    } catch (error) {
      if (!(error instanceof MissingMount)) throw error;
      report.source_absent = true;
      continue;
    }
    if (!Array.isArray(found.roots)) throw unknown();
    for (const root of found.roots) {
      if (root !== "home" && root !== "workspace") throw unknown();
      if (roots.has(root)) {
        total.same = false;
        total.left_out["ambiguous_" + root] = 1;
      }
      roots.set(root, source.fromDisk);
    }
  }
  if (total.left_out.ambiguous_home || total.left_out.ambiguous_workspace) return total;
  if (sources.every(source => source.source_absent)) {
    total.same = false;
    Object.assign(total, { source_absent: true });
  }

  const tasks: { index: number; path: string; id?: string }[] = [];
  for (const [index, group] of groups.entries()) {
    for (const [path, disk] of roots) {
      if (disk === group.diskId && (!part || part === path)) tasks.push({ index, path });
    }
    if (!part || part === "run") {
      for (const id of group.runs) if (!run || id === run) tasks.push({ index, path: `runs/${id}/work`, id });
    }
  }

  // A normal continuation names the last path. At a boundary between parts,
  // start the next part at its first entry. Only server-selected roots qualify.
  let cursor = job.cursor;
  let start = 0;
  if (cursor) {
    const path = cursor.startsWith("bytes:") ? Buffer.from(cursor.slice(6), "hex").toString() : cursor;
    start = tasks.findIndex(task => path === "start:" + task.path || path === task.path || path.startsWith(task.path + "/"));
    if (start < 0 || (cursor.startsWith("bytes:") && !/^bytes:(?:[a-f0-9]{2})+$/.test(cursor)) ||
        path.split("/").some(name => !name || name === ".." || name === "." || name.includes("\0"))) {
      throw new ApiError("bad_request", "Supply the last path returned for this import.");
    }
    if (cursor.startsWith("start:")) cursor = "";
  }
  const summarized = new Set<number>();
  for (const { index, path, id } of tasks.slice(start)) {
    if (Date.now() >= deadline - 5000) {
      total.done = false;
      total.next = cursor || "start:" + path;
      break;
    }
    const source = jobs[index];
    const page = await copyAgentFolder({ ...source, cursor, part: path, runReason: () => reason(id) },
      { deadline, inferred: !!id && groups[index].inferred.has(id), skipSummary: summarized.has(index) });
    sources[index].parts.push({ part: id ? "run" : path, ...(id ? { run_id: id } : {}), ...page });
    combine(total, page);
    if (!page.done) break;
    summarized.add(index);
    cursor = "";
  }
  return total;
}
