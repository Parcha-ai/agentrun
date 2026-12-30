// The runner's half of a start's `files_from_run` (earlier-run.ts): the earlier run's whole folder copied into the run's
// own (workspace/copy-folder.ts) at its claim, before anything of the run is laid there and so before its agent's first
// step. The copy is the claim's: each write to the disk is fenced by it (fencedStore), and what it says of itself, one
// settings row (earlier-folder-row.ts), is written under it. `done` goes into that row last. A claim that finds the row without
// it copies again from the start; no claim starts an agent before it reads `done`. A copy that can't be finished fails the
// run in words.
//
// What stays behind belongs to the earlier run alone (staysBehind): its look back over itself (.learning), its opening
// message, and this server's own files of a claim (.agentrun). Its recordings and its folder's other neighbours are beside
// the folder, not in it.
//
// The earlier run is only read. It has ended and stays as it ended: its row is read before the copy and after it, and a
// run that went on or was deleted meanwhile is said so, never copied in part.
import type { RunLaunch } from "../run-launch.js";
import { folderGone, notAtRest } from "../earlier-run.js";
import { noExecRegionOf } from "../archil-settings.js";
import { logLine } from "../print.js";
import { withSecrets } from "../secrets.js";
import type { Claim, Store } from "../store/index.js";
import { holdsPlace, holdsToo } from "../given-place.js";
import { stepMarks, stepNow } from "../step-marks.js";
import { copyRunFiles, filesToCopy } from "../uploads.js";
import type { ArchilClaim } from "../workspace/archil-claim.js";
import { archilWorkspace } from "../workspace/archil.js";
import { clearLocalCopy, copyFolder, FolderNotCopied, type FolderTarget, localFolderStore, makeMeta } from "../workspace/copy-folder.js";
import { localWorkspace } from "../workspace/local.js";
import { earlierFolderKey, folderFinished } from "../workspace/earlier-folder-row.js";
import { folderMarks, runFolderMounted } from "../workspace/folder-mounted.js";
import { runFolder, runKey } from "../workspace/paths.js";
import { runFolderSource, serverRunWorkspace, type ServerRunWorkspaceOptions } from "../workspace/server-run-workspace.js";
import { claimHolds, fencedStore } from "../workspace/synced-folder.js";
import type { Workspace } from "../workspace/workspace.js";

/** The paths of a run's folder that are that run's alone: .learning is what its look back wrote (adapter-loop.ts,
 *  cli-run-spec.ts), inputs/message.md its opening message (uploads.ts MESSAGE_FILE), and under .agentrun its commands'
 *  temporary files (run-tools.ts TMP_DIR) and output (attach.ts OUTPUT_DIR), its computer's program (computer-deps.ts
 *  DAEMON_CACHE_IN_VOLUME) and its computer's size (computers-held.ts SIZE_FILE). */
const ALONE = [".learning", "inputs/message.md", ".agentrun/tmp", ".agentrun/output", ".agentrun/computerd", ".agentrun/size"] as const;
export const staysBehind = (path: string): boolean => ALONE.some((one) => path === one || path.startsWith(`${one}/`));

type Row = { readonly v: 1; readonly from: string; readonly epoch: number; readonly own: readonly string[]; /** How many claims began the copy. */ readonly tries?: number; readonly done?: true; readonly unmade?: true };
const rowOf = (value: unknown): Row | undefined => {
  const row = value as Row | undefined;
  return row?.v === 1 && Array.isArray(row.own) ? row : undefined;
};

export type EarlierFolderDeps = {
  readonly store: Pick<Store, "runs" | "settings" | "sealedKeys" | "triggers" | "runOfOrigin" | "commands" | "computerIntervals">;
  readonly data: string;
  readonly sealKey: Buffer | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly makeArchilDisk?: ServerRunWorkspaceOptions["makeDisk"] | undefined;
  readonly log?: ((line: string) => void) | undefined;
};

/** Puts the folder of the run `launch` names into the claimed run's, once for the run (this module's header). Nothing for
 *  a run started without one. The run's own folder is there already (openRunWorkspace). `archil`: the claim's, in Mode 2. */
export async function takeEarlierFolder(deps: EarlierFolderDeps, claim: Claim, agentId: string, launch: Pick<RunLaunch, "filesFromRun" | "files" | "filesPlaced">, archil: Pick<ArchilClaim, "disk" | "region"> | undefined, options: { readonly signal?: AbortSignal; readonly pauseMs?: (tries: number) => number } = {}): Promise<void> {
  const from = launch.filesFromRun;
  if (!from) return;
  const { store } = deps;
  const { signal } = options;
  const key = earlierFolderKey(claim.runId);
  const before = await store.settings.get(key);
  if (folderFinished(before)) return;
  const log = deps.log ?? (() => undefined);
  const at = stepNow();
  const not = (why: string, cause?: unknown): Error => new Error(`This run starts with the files of run ${from.run}, and they could not all be copied: ${why}. Its agent was not started.`, ...(cause === undefined ? [] : [{ cause }]));
  /** The earlier run is there, at rest, as it was when this run was started, and one that can be started from. */
  const stands = async (): Promise<void> => {
    const run = await store.runs.get(from.run);
    if (!run || (await folderGone(store, run))) throw not("that run was deleted");
    // Some of its files may be here already: this run can't be exported either.
    const kind = await holdsPlace(store, from.run);
    if (kind) {
      await holdsToo(store, claim.runId, kind);
      throw not("that run can't be exported, so no run can be started from it");
    }
    if (run.epoch !== from.epoch || (await notAtRest(store, run)) !== undefined) throw not("that run went on after this one was started");
  };
  await stands();

  /** How the earlier run's folder is found and read. */
  const there: ServerRunWorkspaceOptions = { data: deps.data, sealKey: deps.sealKey, env: withSecrets(deps.env ?? {}, "own"), log, ...(deps.makeArchilDisk ? { makeDisk: deps.makeArchilDisk } : {}) };
  const folder = runFolder(deps.data, agentId, claim.runId);
  const disk: Workspace & { syncStore(): Parameters<typeof fencedStore>[0] } | undefined = archil && archilWorkspace(archil.disk, runKey(agentId, claim.runId), { region: archil.region, tell: { runId: claim.runId, log } });
  // The start's own uploads first, where its claim places them (uploads.ts placeRunInputs, which then finds inputs/ there):
  // each at a name the earlier run's folder leaves free.
  const uploads = filesToCopy(launch);
  if (uploads.length && before === undefined) {
    const taken = await serverRunWorkspace(store, from.run, there);
    await copyRunFiles(deps.data, claim.runId, disk ?? localWorkspace(folder, { under: deps.data }), uploads, taken ?? undefined);
  }
  const to = (disk ? fencedStore(disk.syncStore(), claimHolds((id) => store.runs.get(id), claim)) : localFolderStore(folder, deps.data)) as FolderTarget;
  // What the folder held before any copy (the start's uploads): never written over, by this claim or a later one.
  const held = rowOf(before);
  const own: string[] = held ? [...held.own] : [];
  if (!held) for await (const entry of to.entries()) own.push(entry.type === "dir" ? `${entry.path}/` : entry.path);
  const tries = held ? (held.tries ?? 1) + 1 : 1;
  const begun: Row = { v: 1, from: from.run, epoch: claim.epoch, own, tries };
  const gone = () => new Error("this runner no longer holds the run's claim, so the earlier run's files were not copied by it");
  if (before === undefined) {
    const row = rowOf(await store.settings.putIfAbsent(key, begun, undefined, claim));
    if (row?.epoch !== claim.epoch) throw gone();
  } else if (!(await store.settings.replaceIf(key, before, begun, claim))) throw gone();
  if (!disk) await clearLocalCopy(folder, new Set(own), deps.data);
  // The earlier run's files are read here as they are read there: where its folder was mounted, this run is marked as one
  // whose folder was, before any of them is in it.
  if (await runFolderMounted(store, from.run)) await folderMarks(store.settings, claim.runId, claim.epoch).exec();

  const source = await runFolderSource(store, from.run, there);
  if (!source) {
    await stands();
    throw not("its folder is not there");
  }
  let made = true;
  let copied: Awaited<ReturnType<typeof copyFolder>>;
  try {
    copied = await copyFolder(source, to, { leave: staysBehind, own: new Set(own), ...options, ...(tries > 1 ? { listed: ({ files, bytes }) => log(logLine("earlier_folder_again", { run: claim.runId, try: tries, files, bytes })) } : {}) });
    if (disk) made = await madeOnDisk(disk, to, archil!, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    await stands();
    throw not(error instanceof FolderNotCopied ? error.message : "the storage did not take or give a file", error);
  }
  await stands();
  if (!(await store.settings.replaceIf(key, begun, { ...begun, done: true, ...(made ? {} : { unmade: true }) }, claim))) throw gone();
  stepMarks(claim.runId, log)("runner.earlier_folder", at, { files: copied.files, bytes: copied.bytes, links: copied.links });
}

/** The folder's links and modes made on the disk itself, for a computer that mounts it. False on a region with no
 *  serverless exec: sync.json alone has them, for a synced folder, and the first computer that mounts it makes them. */
async function madeOnDisk(disk: Pick<Workspace, "exec">, to: Pick<FolderTarget, "readMeta">, archil: Pick<ArchilClaim, "region">, signal?: AbortSignal): Promise<boolean> {
  const meta = (await to.readMeta(signal)) ?? { links: {}, modes: {} };
  if (!Object.keys(meta.links).length && !Object.keys(meta.modes).length) return true;
  if (noExecRegionOf(archil) !== undefined) return false;
  await makeMeta(meta, async (argv) => (await disk.exec(argv, { env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeoutMs: 60_000, ...(signal ? { signal } : {}) })).code === 0);
  return true;
}
