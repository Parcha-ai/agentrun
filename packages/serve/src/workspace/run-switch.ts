// EXPERIMENTAL. Read the placement twice. The potentially long mounted reads take no claim or store lock.
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { archilPlacementEnabled, type ArchilSettings, loadArchilSettings, noExecRegionOf } from "../archil-settings.js";
import { BODY_FIELDS } from "../body-fields.js";
import { ApiError, invalid } from "../errors.js";
import type { KeyEnv } from "../key-meta.js";
import { DiskBusy } from "../store/server-files.js";
import type { DiskComparison, DiskSwitch, Store, SwitchStatus } from "../store/store.js";
import { ID, isObject, unknownFields } from "../validate.js";
import { archilWorkspace } from "./archil.js";
import type { ArchilDisk } from "./archil-disk.js";
import { compareAgentPart, IMPORT_PAGE_MS, withImportPage, withinImportDeadline } from "./disk-import.js";
import { importNames } from "./import-command.js";
import { copiedPlaces } from "./run-places.js";
import { WorkspaceError } from "./workspace.js";
import { agentKey, agentWorkspaceKey, homeKey, recordingsKey, runKey, serverKey } from "./paths.js";

const COMPARE_MS = 240_000;

type Records = Pick<Store, "settings" | "runs">;
type Open = (settings: ArchilSettings, disk: string, region: string) => Promise<ArchilDisk>;
type Answer = { run_id: string; status: SwitchStatus; left_out: Record<string, number> };

// A computer copying the agent folder reads shared modes and links from agent.sync.json.
// Read that view too, restricting it to the two shared roots and the names an import takes.
async function sharedMeta(disk: ArchilDisk, serverFiles: boolean, agentId: string, runId: string) {
  const copies = { key: agentKey(agentId), runId, places: copiedPlaces(agentId, runId) };
  const meta = await archilWorkspace(disk, runKey(agentId, runId), { copies, serverFiles }).syncStore().readMeta();
  const omitted = [...importNames.logins, importNames.privateFolder];
  const shared = (record?: Record<string, string | number>) => Object.fromEntries(Object.entries(record ?? {}).filter(([path]) =>
    /^(home|workspace)(\/|$)/.test(path) && !omitted.some(name => path === name || path.startsWith(name + "/"))));
  return { modes: shared(meta?.modes), links: shared(meta?.links) };
}

// A directory marker alone is harmless. A partial listing cannot establish that the folder is empty.
async function checkRecordings(open: () => Promise<ArchilDisk>, root: string, deadline: number) {
  const disk = await withinImportDeadline(deadline, open);
  const seen = new Set<string>();
  let token: string | undefined;
  for (;;) {
    const list = await withinImportDeadline(deadline, () => disk.listPage(root + "/", { recursive: true, token }));
    if (list.objects.some(file => !file.key.endsWith("/"))) return "unsupported" as const;
    token = list.next;
    if (token === undefined) return;
    if (seen.has(token)) return "unreadable" as const;
    seen.add(token);
  }
}

async function compare(store: Records, open: Open, settings: ArchilSettings, { agentId, runId }: DiskSwitch,
    { source, target, region, compareHome }: DiskComparison, omitted: Record<string, number>): Promise<SwitchStatus | undefined> {
  if (noExecRegionOf({ region })) return "unsupported";
  const end = performance.now() + COMPARE_MS;
  const disk = await open(settings, target, region);
  if (!disk.importExec) return "unsupported";
  const work = runKey(agentId, runId);
  const roots = compareHome ? [homeKey(agentId), agentWorkspaceKey(agentId), work] : [work];
  for (const root of roots) {
    const part = posix.relative(agentKey(agentId), root);
    const difference = root === work ? "difference" : "home_differs";
    let cursor = "";
    let folders = 0;
    for (;;) {
      // Each read-only page gets a fresh layout and a full import budget, including continuations.
      if (end - performance.now() < IMPORT_PAGE_MS) return "unreadable";
      const result = await withImportPage(store, [source, target], true, id => open(settings, id, region), async page => {
        if (root === roots[0] && !cursor) {
          const recordings = serverKey(recordingsKey(agentId, runId), page.switched.has(source));
          const reason = await checkRecordings(() => page.openSource(source), recordings, page.deadline).catch(() => "unreadable" as const);
          if (reason) return reason;
        }
        const report = await compareAgentPart({ page, disk, fromDisk: source, agentId, fromAgent: agentId, part, cursor });
        if (performance.now() > end || Date.now() >= page.deadline) return "unreadable" as const;
        for (const [name, count] of Object.entries(report.left_out)) omitted[name] = (omitted[name] ?? 0) + count;
        if (!report.same || report.extra || report.refused.count) return difference;
        if (compareHome && root === work && report.done) {
          const same = await withinImportDeadline(page.deadline, async () => {
            const from = await sharedMeta(await page.openSource(source), page.switched.has(source), agentId, runId);
            const to = await sharedMeta(disk, page.switched.has(target), agentId, runId);
            return isDeepStrictEqual(from, to);
          });
          if (!same) return "home_differs" as const;
        }
        return report;
      });
      if (performance.now() > end) return "unreadable";
      if (typeof result === "string") return result;
      folders += result.counts.folder.count;
      if (result.done) break;
      if (!result.next || cursor === result.next) return "unreadable";
      cursor = result.next;
    }
    if (root === work && !folders) return "difference";
  }
}

export async function switchRunsOnDisk(store: Records, workspace: string, body: unknown, env: KeyEnv, open: Open) {
  const given = isObject(body) ? body : {};
  const issues = unknownFields(given, BODY_FIELDS.switchWorkspaceDiskRuns);
  const { agent_id: agentId, run_ids: ids, since, back, dry } = given;
  if (typeof agentId !== "string" || !ID.test(agentId)) issues.push({ field: "agent_id", reason: "invalid", message: "Supply an agent id." });
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 50 || !ids.every(id => typeof id === "string" && ID.test(id))) {
    issues.push({ field: "run_ids", reason: "invalid", message: "Supply 1 to 50 run ids." });
  }
  for (const field of ["back", "dry"]) if (given[field] !== undefined && given[field] !== true) {
    issues.push({ field, reason: "invalid", message: "Supply true or omit this field." });
  }
  const start = typeof since === "string" ? Date.parse(since) : NaN;
  if (since !== undefined && (!Number.isFinite(start) || start > Date.now() || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/i.test(String(since)))) {
    issues.push({ field: "since", reason: "invalid", message: "Supply the import start time with a time zone." });
  }
  if (issues.length) throw invalid(issues);
  const settings = await loadArchilSettings(store, env);
  if (!settings) throw new ApiError("precondition_failed", "This operation requires an Archil workspace disk.");
  const runs: Answer[] = [];
  let homeChanged = false;
  for (const runId of ids as string[]) {
    const request: DiskSwitch = { agentId: agentId as string, workspace, runId, defaultRegion: settings.region,
      placement: archilPlacementEnabled(env), since: since === undefined ? undefined : start, back: back === true, dry: dry === true };
    const left_out: Record<string, number> = Object.create(null);
    const read = await store.runs.switchRunDisk(request);
    let status: SwitchStatus;
    if (read.status !== "ready") status = read.status;
    else if (homeChanged) status = "home_differs";
    else {
      const reason = request.back ? undefined : await withinImportDeadline(Date.now() + COMPARE_MS,
        () => compare(store, open, settings, request, read, left_out)).catch((error: unknown) => {
        if (error instanceof WorkspaceError) return "unreadable" as const;
        if (error instanceof DiskBusy) return "busy" as const;
        if (error instanceof ApiError && error.code === "precondition_failed") return "unsupported" as const;
        if (error instanceof ApiError && error.code === "upstream_failed") return "unreadable" as const;
        throw error;
      });
      const checked = reason ?? (await store.runs.switchRunDisk(request, read)).status;
      status = checked === "ready" ? "busy" : checked;
    }
    if (status === "home_differs") homeChanged = true;
    runs.push({ run_id: runId, status, left_out });
  }
  return { runs };
}
