// List a source through the synced folder's file API. No destination or move journal is opened.
import { folderPathProblem } from "@parcha/agentrun-computer";
import { ApiError } from "../errors.js";
import { archilWorkspace } from "./archil.js";
import { answeredStatus } from "./archil-again.js";
import { ArchilDiskMissing, type ArchilDisk } from "./archil-disk.js";
import { combineImportPage, emptyImportPage, importUnknown, withinImportDeadline, type RunReason } from "./disk-import.js";
import { importNames } from "./import-command.js";
import type { ImportSources } from "./import-sources.js";
import type { FolderStore } from "./synced-folder.js";
import { serverKey } from "./paths.js";
import { agentFolderKey } from "./workspace-disk.js";

type Open = { disk: ArchilDisk; serverFiles: boolean };
type Preview = {
  fromAgent: string; sources: ImportSources; automatic: boolean; part?: string; run?: string; cursor: string; why: string[];
  openDisk(id: string, region: string): Promise<Open>;
  runReason(id: string): Promise<RunReason | undefined>;
};
function page(why: string[], reason?: RunReason) {
  return { ...emptyImportPage(reason), compared: false, why, same: false, overlap: { count: 0, same: false } };
}
type Page = ReturnType<typeof page> & { source_absent?: true };
type Source = { disk_id: string; parts: (Page & { part: string; run_id?: string })[]; source_absent?: true };
const badCursor = () => new ApiError("bad_request", "Supply the last path returned for this import.");
function count(left: Record<string, number>, name: string) {
  left[name] = (Object.hasOwn(left, name) ? left[name] : 0) + 1;
}

function unreachable(error: unknown) {
  return error instanceof ArchilDiskMissing || (error instanceof Error && error.cause instanceof ArchilDiskMissing)
    || [401, 403].includes(answeredStatus(error) ?? 0);
}

// Only the parent listings distinguish an absent folder from an empty one.
async function children(disk: ArchilDisk, prefix: string, deadline: number) {
  const names = new Set<string>(), seen = new Set<string>();
  let token: string | undefined;
  do {
    const list = await withinImportDeadline(deadline, () => disk.listPage(prefix, { recursive: false, token }));
    for (const key of [...list.commonPrefixes, ...list.objects.map(o => o.key)]) {
      if (!key.startsWith(prefix)) throw importUnknown();
      names.add(key.slice(prefix.length).replace(/\/$/, ""));
    }
    token = list.next;
    if (token && seen.has(token)) throw importUnknown();
    if (token) seen.add(token);
  } while (token);
  return names;
}

// A link made on a mount and an empty file both list as zero bytes.
async function probe(store: FolderStore, path: string, signal: AbortSignal) {
  try {
    for await (const chunk of store.read(path, 1, signal)) if (chunk.length) return "unreadable";
  } catch (error) {
    if (unreachable(error) || signal.aborted) throw error;
    const status = answeredStatus(error);
    if (status === 501) return "link_unrecorded";
    if (status !== 416) return "unreadable";
  }
}

type Walk = { deadline: number; signal: AbortSignal; reads: number; last: string };

function pause(result: Page, walk: Walk) {
  if (!walk.last) throw importUnknown();
  result.done = false;
  result.next = walk.last;
}

async function tree(store: FolderStore, root: string, present: boolean, inferred: boolean, cursor: string,
    result: Page, walk: Walk) {
  const { signal, deadline } = walk;
  const meta = await store.readMeta(signal).catch(error => {
    if (unreachable(error) || signal.aborted) throw error;
    // Each page needs the record for links with no listed object. Missing or empty records return undefined.
    count(result.left_out, "unreadable");
    return null;
  });
  if (Date.now() >= deadline - 5000) return pause(result, walk);
  const links = new Map(Object.entries(meta?.links ?? {}).filter(([name]) => !folderPathProblem(name)));
  const { folder, file, link } = result.counts;
  const addFile = (path: string, size: number) => {
    file.count++;
    file.bytes += size;
    if ((meta?.modes[path] ?? 0) & 0o111) result.programs++;
  };
  const pending: string[] = [];
  const flush = async () => {
    await Promise.all(pending.splice(0).map(async path => {
      const why = await probe(store, path, signal);
      if (why) count(result.left_out, why);
      else addFile(path, 0);
    }));
  };
  // Replay the listing to the last path without probing or charging earlier entries.
  // A recorded link may have no object. Visit those after the listed names.
  async function* entries() {
    for await (const entry of store.entries()) {
      const target = entry.type === "file" && entry.size === 0 ? links.get(entry.path) : undefined;
      links.delete(entry.path);
      yield { ...entry, target };
    }
    for (const [path, target] of links) yield { path, type: "file", size: 0, target };
  }
  let after = cursor === root ? "" : cursor, any = false, sawFile = false;
  if (!cursor && present) {
    folder.count++;
    walk.last = root;
  }
  for await (const { path, type, size, target } of entries()) {
    any = true;
    const full = root + "/" + path;
    if (full.startsWith(importNames.privateFolder + "/") || importNames.logins.some(name => full.startsWith(name + "/"))) continue;
    const skip = importNames.logins.includes(full) ? "sign_in" : full === importNames.privateFolder ? ".model-logins" : undefined;
    const firstFile = !sawFile && !skip && target === undefined && type === "file";
    if (firstFile) sawFile = true;
    if (after) {
      if (full === after) after = "";
      continue;
    }
    const needsRead = !skip && target === undefined && type === "file" && size === 0;
    if ((needsRead && walk.reads >= 200) || Date.now() >= deadline - 5000) {
      pause(result, walk);
      break;
    }
    walk.last = full;
    if (skip) count(result.left_out, skip);
    else if (target !== undefined) {
      link.count++;
      link.bytes += Buffer.byteLength(target);
    } else if (type === "dir") folder.count++;
    else {
      if (meta === undefined && firstFile) count(result.left_out, "no_link_record");
      if (needsRead) {
        walk.reads++;
        pending.push(path);
        if (pending.length === 32) await flush();
      } else addFile(path, size);
    }
  }
  if (after) throw badCursor();
  await flush();
  if (inferred && !any && meta === undefined) {
    folder.count = 0;
    result.left_out.fallback_missing = 1;
  }
}

export async function previewImport(job: Preview) {
  const { groups, omitted, noted } = job.sources;
  const { why, automatic, part, run } = job;
  const deadline = Date.now() + 115_000, signal = AbortSignal.timeout(115_000);
  const base = agentFolderKey(job.fromAgent) + "/";
  const sources: Source[] = [];
  const total = { ...page(why), ...(automatic ? { sources } : {}) };
  if (!job.cursor) Object.assign(total.left_out, omitted, noted);
  const reasons = new Map<string, RunReason>();
  for (const group of groups) for (const id of group.runs) {
    if ((part && part !== "run") || (run && run !== id)) continue;
    const reason = await withinImportDeadline(deadline, () => job.runReason(id));
    if (reason) reasons.set(id, reason);
  }
  if (!automatic && run && reasons.has(run)) return page(why, reasons.get(run));
  const roots = new Set<string>();
  const scans = [];
  for (const group of groups) {
    const ids = part && part !== "run" ? [] : group.runs.filter(id => !run || run === id);
    const source: Source = { disk_id: group.diskId, parts: [] };
    if (part === "run" && ids.every(id => reasons.has(id))) {
      if (job.cursor) continue;
      for (const id of ids) {
        const result = page(why, reasons.get(id));
        source.parts.push({ part, run_id: id, ...result });
        combineImportPage(total, result);
      }
      if (ids.length) sources.push(source);
      continue;
    }
    try {
      const opened = await withinImportDeadline(deadline, () => job.openDisk(group.diskId, group.region));
      const names = await children(opened.disk, base, deadline);
      const records = opened.serverFiles ? await children(opened.disk, serverKey(base, true), deadline) : names;
      if (!names.size && !records.size) source.source_absent = true;
      sources.push(source);
      const tasks: { path: string; id?: string }[] = [];
      for (const path of ["home", "workspace"]) {
        if (!names.has(path) && !records.has(path + ".sync.json")) continue;
        if (roots.has(path)) total.left_out["ambiguous_" + path] = 1;
        roots.add(path);
        if (!part || part === path) tasks.push({ path });
      }
      for (const id of ids) tasks.push({ path: "runs/" + id + "/work", id });
      scans.push({ ...opened, source, group, names, tasks });
    } catch (error) {
      if (!unreachable(error) && answeredStatus(error) !== 404 && !(error instanceof ApiError && error.code === "unavailable")) throw importUnknown();
      // Keep the disk in order until we know which page reaches it.
      scans.push({ ids });
    }
  }
  if (total.left_out.ambiguous_home || total.left_out.ambiguous_workspace) return total;
  if (sources.length === groups.length && sources.length && sources.every(s => s.source_absent)) Object.assign(total, { source_absent: true });
  const walk = { deadline, signal, reads: 0, last: "" };
  const lostAfter: string[] = [];
  let cursor = job.cursor, missingCursorDisk = false;
  for (const scan of scans) {
    if (!cursor && Date.now() >= deadline - 5000) {
      pause(total, walk);
      break;
    }
    if (scan.ids) {
      if (!cursor) lostAfter.push(walk.last);
      else {
        // A shared root may still turn up on a later disk. Runs have a known owner.
        const path = cursor.replace(/^start:/, "");
        missingCursorDisk ||= ["home", "workspace", ...scan.ids.map(id => "runs/" + id + "/work")]
          .some(root => path === root || path.startsWith(root + "/"));
      }
      continue;
    }
    const { disk, serverFiles, source, group, names, tasks } = scan;
    const subtotal = page(why);
    const before = walk.last;
    // Only a disk already counted in part needs a retry if it becomes unreachable.
    if (tasks[0] && cursor === "start:" + tasks[0].path) cursor = "";
    const resuming = !!cursor;
    try {
      // A disk's summary belongs to its first page, even when an earlier disk used a whole page.
      if (!cursor) {
        for (const name of names) if (name && !importNames.agent.includes(name)) count(subtotal.left_out, name);
        if (names.has("runs")) {
          const listed = new Set(group.runs);
          for (const id of await children(disk, base + "runs/", deadline)) if (id && !listed.has(id)) count(subtotal.left_out, "unlisted");
        }
      }
      for (const { path, id } of tasks) {
        if (cursor === "start:" + path) cursor = "";
        if (cursor && cursor !== path && !cursor.startsWith(path + "/")) continue;
        if (Date.now() >= deadline - 5000) {
          pause(subtotal, walk);
          break;
        }
        const reason = id ? reasons.get(id) : undefined;
        const result: Page = page(why, reason);
        if (!reason && source.source_absent) {
          if (id && group.inferred.has(id)) result.left_out.fallback_missing = 1;
          else result.source_absent = true;
        } else if (!reason) {
          const parent = id ? await children(disk, base + "runs/" + id + "/", deadline) : names;
          if (id && !cursor) for (const name of parent) if (name && !importNames.run.includes(name)) count(result.left_out, name);
          // A zero-byte record reads as undefined. Its listing still identifies an inferred run.
          const inferred = !!id && group.inferred.has(id);
          const records = inferred && serverFiles
            ? await children(disk, serverKey(base + "runs/" + id + "/", true), deadline) : parent;
          const store = archilWorkspace(disk, base + path, { serverFiles }).syncStore();
          await withinImportDeadline(deadline, () => tree(store, path, parent.has(id ? "work" : path),
            inferred && !records.has("sync.json"), cursor, result, walk));
        }
        cursor = "";
        source.parts.push({ part: id ? "run" : path, ...(id ? { run_id: id } : {}), ...result });
        combineImportPage(subtotal, result);
        if (!result.done) break;
      }
      if (!subtotal.done && walk.last === before) {
        // This disk's summary belongs with its first counted path on the next page.
        pause(total, walk);
        break;
      }
      combineImportPage(total, subtotal);
      if (!total.done) break;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (!unreachable(error) || resuming) throw importUnknown();
      sources.splice(sources.indexOf(source), 1);
      walk.last = before;
      lostAfter.push(before);
    }
  }
  if (cursor) throw missingCursorDisk ? importUnknown() : badCursor();
  // If time ran out before the next path, the next page will visit that lost disk again.
  for (const path of lostAfter) if (total.done || path !== total.next) count(total.left_out, "not_reachable");
  return total;
}
