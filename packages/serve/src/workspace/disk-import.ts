// EXPERIMENTAL. The server keeps the move journal outside both agent folders.
// Only an open page keeps names. Completed writes keep hashes of the path and the kind-qualified identity.
// The journal's row is its current part. Full parts lie in rows of their own, which only a close changes.
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname } from "node:path";
import { ApiError } from "../errors.js";
import { serverFilesOn } from "../store/server-files.js";
import type { Settings, Store } from "../store/index.js";
import { SYNC_META_MAX, syncMetaOf } from "./archil.js";
import type { ArchilDisk } from "./archil-disk.js";
import type { ImportSources } from "./import-sources.js";
import { importCommand } from "./import-command.js";
import { CLOCKS_MS, openCopyPage } from "./run-copies.js";
import { serverKey } from "./paths.js";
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

export const IMPORT_PAGE_MS = 115_000;

type ImportPage = {
  deadline: number;
  outstanding: boolean;
  switched: Set<string>;
  openSource(id: string): Promise<ArchilDisk>;
};

// Imports share a turn by destination, independent of the turn for messages
// and deletes. A lost write answer keeps the folder held until its deadline.
export const importTargetKey = (id: string) => "archil.import-target." + id;
type TargetHold = { page: string; until: number };

export async function refuseImportTarget(settings: Pick<Settings, "get">, id: string) {
  const hold = await settings.get(importTargetKey(id)) as TargetHold | undefined;
  if (hold && hold.until > Date.now()) throw new ApiError("unavailable", "The agent's folder is being imported. Try deleting it again after the page finishes.", { retry_after_ms: 2000 });
}

async function holdTarget(settings: Settings, id: string, deadline: number) {
  const key = importTargetKey(id);
  const value = { page: randomUUID(), until: deadline + CLOCKS_MS };
  while (Date.now() < deadline - 1000) {
    const was = await settings.get(key) as TargetHold | undefined;
    if ((!was || was.until <= Date.now()) && await settings.replaceManyIf([{ key, was, value }])) {
      return () => settings.removeIf(key, value);
    }
    await sleep(100);
  }
  throw busy();
}

// Discovery and all parts of an automatic request share the same hold and budget.
export async function withImportPage<T>(store: Pick<Store, "runs" | "settings">, disks: string[], dry: boolean,
    openSource: ImportPage["openSource"], run: (page: ImportPage) => Promise<T>, targetId?: string): Promise<T> {
  const page = { deadline: Date.now() + IMPORT_PAGE_MS, outstanding: false, openSource, switched: new Set<string>() };
  const release = await store.runs.openImportPage(disks, dry ? undefined : page.deadline);
  let releaseTarget;
  try {
    if (!dry && targetId) releaseTarget = await holdTarget(store.settings, targetId, page.deadline);
    for (const id of new Set(disks)) if (await serverFilesOn(store, id)) page.switched.add(id);
    return await run(page);
  } finally {
    // With no answer from a writing command, let its deadline release the disks.
    if (!page.outstanding) await Promise.all([release(), releaseTarget?.()]);
  }
}

type Import = {
  page: ImportPage;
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
  checkTarget?(): Promise<void>;
  reserve(): Promise<void>;
  runReason(): Promise<RunReason | undefined>;
};

type Plan = ([path: string, wanted: string, existing: string | null] | [path: string, wanted: null, failure: string])[];
type Permit = [wanted: string, existing: string | null, temporary: string];
type Held = Record<string, string | [string, string]>;
type Journal = { held: Held; parts?: number; afterSwitch?: Held; pending?: Record<string, Permit>; cleanup?: string[] };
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
  not_read?: number;
  /** Installed, but the page ended before the read-back. */
  unverified: string[];
  done: boolean;
  next: string | null;
};

/** Over this size, the current row's list goes into a part before the next page is saved. */
const ROW_MAX = 1024 * 1024;
const PARTS_MAX = 16;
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

const COMMAND_LIMIT = 80_000;

// Freeze the payload we measure, including its marker and deadline. A separate
// record mount is longest when present, even if the tree turns out to be absent.
function prepare(job: Import, deadline: number, step: object, only?: "source" | "target") {
  const input = {
    sync: syncMetaOf(job.part), syncMax: SYNC_META_MAX, marker: randomUUID(), part: job.part,
    cursor: job.cursor, dry: job.dry, sourceOnly: only === "source", budget: deadline - Date.now(), until: deadline - 3000, ...step,
  };
  return {
    fits: (reserve = 0) => Buffer.byteLength(importCommand(input, {
      source: only !== "target" && job.page?.switched.has(job.fromDisk) ? true : undefined,
      target: job.page?.switched.has(job.disk.id) ? true : undefined,
    })) + reserve < COMMAND_LIMIT,
    run: () => execute(job, deadline, input, only),
  };
}

type Comparison = Pick<Import, "page" | "disk" | "fromAgent" | "agentId" | "fromDisk" | "part" | "cursor">;

/** Read both trees with the same inventory and fingerprints as an import. Neither mount permits writes. */
export async function compareAgentPart(job: Comparison) {
  const { deadline } = job.page;
  const step = { marker: randomUUID(), part: job.part, sync: syncMetaOf(job.part), syncMax: SYNC_META_MAX,
    dry: true, compare: true, cursor: job.cursor, sourceOnly: false, skipSummary: true, cleanup: [],
    budget: deadline - Date.now(), until: deadline - 3000 };
  try {
    const report: Report = await execute({ ...job, dry: true }, deadline, step);
    checkReport(report);
    return pageReport(report, {}, step.sync);
  } catch (error) {
    if (error instanceof MissingMount) return { ...empty(), same: false };
    throw error;
  }
}

async function execute(job: Comparison & { dry: boolean }, deadline: number, step: { marker: string; compare?: boolean }, only?: "source" | "target") {
  const source = { disk: job.fromDisk, subdirectory: agentFolderKey(job.fromAgent), readOnly: true } as const;
  const target = { disk: job.disk.id, subdirectory: agentFolderKey(job.agentId), readOnly: step.compare === true, queueMs: 10000 } as const;
  const fromServer = only !== "target" && job.page?.switched.has(source.disk);
  // A source-only retry omits the missing destination tree. Its separate
  // record can still be there. Discovery alone never consults the target.
  const toServer = !("probe" in step) && job.page?.switched.has(target.disk);
  const writing = !job.dry && "allow" in step;
  // A record directory can be absent independently of the tree. Never mount a
  // missing directory or fall back to a record in the tree on a switched disk.
  async function records(disk: ArchilDisk, folder: string, create: boolean) {
    const subdirectory = serverKey(folder, true);
    const prefix = subdirectory + "/";
    const list = await withinDeadline(deadline, () => disk.listPage(prefix, { recursive: false })).catch(diskFailure);
    if (!list.objects.length && !list.commonPrefixes.length && !list.next) {
      if (!create) return;
      await makeFolder(disk, subdirectory).catch(diskFailure);
    }
    return subdirectory;
  }
  // The disk answers 404 for a folder whose own parent is missing.
  async function makeFolder(disk: ArchilDisk, folder: string): Promise<void> {
    const make = () => withinDeadline(deadline, () => disk.createObject(folder + "/", new Uint8Array(0)));
    try {
      await make();
    } catch (error) {
      const above = dirname(folder);
      if ((error as { status?: number })?.status !== 404 || above === ".") throw error;
      await makeFolder(disk, above);
      await make();
    }
  }
  const from = fromServer && await records(await withinDeadline(deadline, () => job.page.openSource(source.disk)), source.subdirectory, false);
  const to = toServer && await records(job.disk, target.subdirectory, writing);
  const command = importCommand(step, { source: fromServer ? !!from : undefined, target: toServer ? !!to : undefined });
  if (!job.disk.importExec) throw unsupported();
  if (Buffer.byteLength(command) >= COMMAND_LIMIT) throw unknown();
  let result;
  try {
    result = await withinDeadline(deadline, async () => {
      if (job.page) job.page.outstanding = writing || "clean" in step;
      const answer = await job.disk.importExec!({
        command,
        disks: {
          ...(only === "target" ? {} : { source }),
          ...(only === "source" ? {} : { target }),
          ...(from ? { record_source: { ...source, subdirectory: from } } : {}),
          ...(to ? { record_target: { ...target, subdirectory: to } } : {}),
        },
      });
      if (job.page) job.page.outstanding = false;
      return answer;
    });
  } catch (error) {
    const missing = /configured subdirectory does not exist/i.test(diskMessage(error));
    if (job.page && (missing || /queued for the root delegation/i.test(diskMessage(error)))) job.page.outstanding = false;
    if (!("allow" in step) && missing) {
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
  if (reply?.marker !== step.marker) throw unknown();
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
  omitted: Record<string, number>;
};

function checkReport(report: Report) {
  if (!Array.isArray(report.written) || !Array.isArray(report.unverified) || typeof report.done !== "boolean") throw unknown();
}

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

/** What a move knows of a path: the entry of the first list that has one, the lists newest first. */
const heldAt = (record: readonly Held[], pathHash: string) => record.find(held => Object.hasOwn(held, pathHash))?.[pathHash];

/** The keys of a move's full parts, the oldest first. */
const partKeys = (key: string, parts = 0) => Array.from({ length: parts }, (_, i) => key + "." + (i + 1));

const stagedAt = (path: string, temporary: string) => path.slice(0, path.lastIndexOf("/") + 1) + temporary;

// Keep a nonempty prefix if the complete command is too large. Measure
// each candidate with its own last path and continuation flag.
function fitPrefix<T extends { command: ReturnType<typeof prepare> }>(length: number, build: (n: number) => T): T {
  const whole = build(length);
  if (whole.command.fits()) return whole;
  let low = 1, high = length - 1;
  let best: T | undefined;
  while (low <= high) {
    const n = Math.floor((low + high) / 2);
    const candidate = build(n);
    if (candidate.command.fits()) {
      best = candidate;
      low = n + 1;
    } else high = n - 1;
  }
  if (!best) throw unknown();
  return best;
}

/** Keep every staging name on record until all batches have succeeded. */
async function removeStaged(job: Import, deadline: number, cleanup: string[]) {
  const target = { ...job, part: "home", cursor: "" };
  try {
    for (let i = 0; i < cleanup.length;) {
      const batch = fitPrefix(cleanup.length - i, n => ({
        n, command: prepare(target, deadline, { clean: true, cleanup: cleanup.slice(i, i + n) }, "target"),
      }));
      const reply = await batch.command.run();
      if (reply.cleaned !== true) throw unknown();
      i += batch.n;
    }
  } catch (error) {
    // No destination folder holds no staging file.
    if (!(error instanceof MissingMount)) throw error;
  }
}

type PageOptions = { inferred?: boolean; skipSummary?: boolean };

export async function copyAgentFolder(job: Import, options: PageOptions = {}) {
  const { inferred, skipSummary } = options;
  const deadline = job.page?.deadline ?? Date.now() + IMPORT_PAGE_MS;
  const { settings, disk, fromDisk, fromAgent, agentId, workspace, move } = job;
  const key = "archil.import-move." + hash(JSON.stringify([workspace, disk.id, agentId, fromDisk, fromAgent, move]));
  const previous = await settings.get(key) as Journal | undefined;
  const cleanup = new Set(previous?.cleanup);
  for (const [path, [, , temp]] of Object.entries(previous?.pending ?? {})) cleanup.add(stagedAt(path, temp));
  if (job.close) {
    if (previous) await job.checkTarget?.();
    if (previous) {
      await removeStaged(job, deadline, [...cleanup]);
      // Every list is emptied in one step before a row goes.
      const emptied = { held: {}, ...(previous.parts ? { parts: previous.parts } : {}) };
      const parts = await Promise.all(partKeys(key, previous.parts).map(async part => ({ key: part, was: await settings.get(part), value: { held: {} } })));
      if (!await settings.replaceManyIf([{ key, was: previous, value: emptied }, ...parts])) throw busy();
      for (const part of parts) if (!await settings.removeIf(part.key, part.value)) throw busy();
      if (!await settings.removeIf(key, emptied)) throw busy();
    }
    return { ...empty(), closed: true };
  }
  const reason = await job.runReason();
  if (reason) return empty(reason);

  // A restart can visit earlier pages before it reaches the interrupted writes.
  // The destination can still hold either side of each pending rename.
  // The switch preserves a record's bytes but creates its file with mode 0600.
  // Keep that identity only for records this move can already replace, under
  // the same path hash. Tree files keep their exact mode across the switch.
  const switched = job.page?.switched.has(disk.id);
  const parts = previous?.parts ?? 0;
  const full = await Promise.all(partKeys(key, parts).reverse().map(async part => (await settings.get(part) as Journal | undefined)?.held ?? {}));
  // This page's entries stay apart from the list it read.
  const added: Held = {};
  const record = [added, previous?.held ?? {}, ...full];
  const note = (pathHash: string, entry: Held[string]) => {
    if (String(heldAt(record, pathHash)) !== String(entry)) added[pathHash] = entry;
  };
  const afterSwitch = { ...previous?.afterSwitch };
  const switchedIdentity = (wanted: string) => wanted.replace(/^file:[0-7]+:/, "file:600:");
  const isRecord = (path: string) => !path.includes("/") || /^runs\/[^/]+\/sync\.json$/.test(path);
  for (const [path, [wanted]] of Object.entries(previous?.pending ?? {})) {
    const pathHash = shortHash(path);
    note(pathHash, eitherSide(heldAt(record, pathHash), wanted));
    if (isRecord(path) && previous?.afterSwitch) {
      afterSwitch[pathHash] = eitherSide(afterSwitch[pathHash], switchedIdentity(wanted));
    }
  }

  if (switched) for (const [pathHash, entry] of Object.entries(afterSwitch)) note(pathHash, entry);

  // Try both mounts first. A source-only plan confirms that the missing folder is the target.
  const runs = job.cursor ? [] : job.runs.map((id) => hash(id).slice(0, 24));
  const read = { inferred, skipSummary, cleanup: [...cleanup], runs, hidden: undefined as string | undefined };
  // Leave room for a long first path, both identities and its staging name.
  // A preview only needs membership tests and never removes a file.
  if (cleanup.size && !prepare(job, deadline, read).fits(8192)) {
    if (job.dry) {
      // Only tree children can count as extra. Pack their path hashes
      // together so a dry page can ignore even several interrupted pages.
      read.hidden = read.cleanup.filter(path => path.startsWith(job.part + "/")).map(shortHash).join("");
      read.cleanup = [];
    } else {
      await job.checkTarget?.();
      await removeStaged(job, deadline, read.cleanup);
      read.cleanup = [];
    }
  }
  let missing = false;
  let inventory: Inventory | Report;
  try {
    inventory = await prepare(job, deadline, read).run();
  } catch (error) {
    if (!(error instanceof MissingMount)) throw error;
    missing = true;
    try {
      inventory = await prepare(job, deadline, read, "source").run();
    } catch (sourceError) {
      if (sourceError instanceof MissingMount) {
        const changed = await job.runReason();
        if (changed) return empty(changed);
        return inferred ? missingFallback() : { ...empty(), source_absent: true };
      }
      throw sourceError;
    }
  }
  const changed = await job.runReason();
  if (changed) return empty(changed);
  if (inferred && "missing" in inventory && inventory.missing) return missingFallback();
  const sync = syncMetaOf(job.part);
  if (job.dry && "done" in inventory) {
    checkReport(inventory);
    return pageReport(inventory, {}, sync);
  }
  if (!("plan" in inventory) || !Array.isArray(inventory.plan)) throw unknown();
  const { plan, last, more, omitted } = inventory;
  const permits = new Map<string, Permit>();
  const observed = new Map<string, string>();
  for (const [path, wanted, old] of plan) {
    if (wanted === null) continue;
    if (old !== null) {
      const known = heldAt(record, shortHash(path));
      const id = shortHash(old);
      if (Array.isArray(known) ? !known.includes(id) : known !== id) continue;
      observed.set(path, id);
    }
    if (wanted !== old) permits.set(path, [wanted, old, ".import-" + randomUUID()]);
  }

  const { command, allow, n } = fitPrefix(plan.length, n => {
    const allow: Record<string, Permit> = {};
    const failed: Record<string, string> = {};
    for (let i = 0; i < n; i++) {
      const [path, wanted, old] = plan[i];
      const permit = permits.get(path);
      if (wanted === null) failed[path] = old;
      else if (permit) allow[path] = permit;
    }
    const cut = n < plan.length;
    const step = { allow, cleanup: read.cleanup, hidden: read.hidden, last: cut ? plan[n - 1][0] : last, more: cut || more, failed };
    return { command: prepare(job, deadline, step, missing && job.dry ? "source" : undefined), allow, n };
  });
  // Narrow interrupted renames only within the prefix we will recheck.
  for (let i = 0; i < n; i++) {
    const [path, , old] = plan[i];
    const id = observed.get(path);
    if (id === undefined || old === null) continue;
    const pathHash = shortHash(path);
    note(pathHash, id);
    if (!switched && path === sync) afterSwitch[pathHash] = shortHash(switchedIdentity(old));
  }

  // A run's part is on record before its first file, and the run is asked about after (run-copies.ts).
  const run = /^runs\/([^/]+)\/work$/.exec(job.part)?.[1];
  const trackSwitch = !switched && (allow[sync] !== undefined || Object.keys(afterSwitch).length > 0);
  let pending: Journal = { held: { ...previous?.held, ...added }, ...(parts ? { parts } : {}), pending: allow, cleanup: read.cleanup, ...(trackSwitch ? { afterSwitch } : {}) };
  // A page writes the record when it installs something, has an interrupted page to finish or has something new to
  // note. With no page pending, every part in use and the current row full, a page that would write it is refused, also
  // one that installs nothing and only narrows; a page with nothing to install and nothing new to note is not.
  const noted = Object.keys(added).length > 0 ||
    Object.entries(afterSwitch).some(([pathHash, entry]) => String(previous?.afterSwitch?.[pathHash]) !== String(entry));
  const saves = Object.keys(allow).length > 0 || previous?.pending !== undefined || cleanup.size > 0 || noted;
  const rolls = saves && previous?.pending === undefined && Object.keys(previous?.held ?? {}).length > 0 &&
    Buffer.byteLength(JSON.stringify(pending)) > ROW_MAX;
  let copying;
  if (!job.dry) {
    if (rolls && parts === PARTS_MAX) {
      throw new ApiError("precondition_failed", "The import move record is full. Close this move, then continue with a new move_id and the same cursor.", {
        details: { reason: "import_move_full" },
      });
    }
    await job.checkTarget?.();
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
    if (saves) {
      let was = previous;
      if (rolls) {
        const part = key + "." + (parts + 1);
        was = { ...previous!, held: {}, parts: parts + 1 };
        // The part takes the place of whatever lies under its key.
        if (!await settings.replaceManyIf([
          { key, was: previous, value: was },
          { key: part, was: await settings.get(part), value: { held: previous!.held } },
        ])) throw busy();
        pending = { ...pending, held: { ...added }, parts: was.parts };
      }
      if (!await settings.replaceManyIf([{ key, was, value: pending }])) throw busy();
    }
  }

  // Recheck both identities under the write hold and verify each installed file.
  const report = await command.run() as Report;
  await copying?.over();
  checkReport(report);
  if (!job.dry && saves) {
    for (const path of report.written) note(shortHash(path), shortHash(allow[path]![0]));
    for (const path of report.unverified) note(shortHash(path), eitherSide(heldAt(record, shortHash(path)), allow[path]![0]));
    const confirmed = { ...afterSwitch };
    if (trackSwitch && allow[sync]) {
      const next = switchedIdentity(allow[sync][0]);
      const id = shortHash(sync);
      if (report.written.includes(sync)) confirmed[id] = shortHash(next);
      if (report.unverified.includes(sync)) confirmed[id] = eitherSide(confirmed[id], next);
    }
    const saved: Journal = { held: { ...pending.held, ...added }, ...(pending.parts ? { parts: pending.parts } : {}), ...(trackSwitch ? { afterSwitch: confirmed } : {}) };
    if (!await settings.replaceIf(key, pending, saved)) throw busy();
  }
  return pageReport(report, omitted, sync);
}

function pageReport(report: Report, omitted: Record<string, number>, sync: string) {
  const { counts, programs, same, different, extra, overlap, refused, written, done, next } = report;
  const left_out = { ...omitted };
  for (const [name, count] of Object.entries(report.left_out)) left_out[name] = (Object.hasOwn(left_out, name) ? left_out[name] : 0) + count;
  return { counts, programs, left_out, same, different, extra, overlap, refused, written: written.filter(path => path !== sync).length,
    ...(report.not_read ? { not_read: report.not_read } : {}), done, next };
}

type Page = Awaited<ReturnType<typeof copyAgentFolder>>;
type SourceReport = { disk_id: string; parts: (Page & { part: string; run_id?: string })[]; closed?: boolean; source_absent?: boolean };

function combine(total: ReturnType<typeof empty> & Pick<Report, "not_read">, page: Page) {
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
  if ("not_read" in page && page.not_read) total.not_read = (total.not_read ?? 0) + page.not_read;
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
  const { deadline } = job.page;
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
      await copyAgentFolder(source);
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
      found = await prepare(source, deadline, { probe: true }, "source").run();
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
      { inferred: !!id && groups[index].inferred.has(id), skipSummary: summarized.has(index) });
    sources[index].parts.push({ part: id ? "run" : path, ...(id ? { run_id: id } : {}), ...page });
    combine(total, page);
    if (!page.done) break;
    summarized.add(index);
    cursor = "";
  }
  return total;
}
