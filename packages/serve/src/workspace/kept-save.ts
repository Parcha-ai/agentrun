// The folder of a run that is over saved out of the computer its end kept because the last save of it had not landed
// (computer-kept.ts unsavedKeepKeyOf). A server does it: the janitor at its tries (UNSAVED_TRIES_MS), or a caller that
// is about to read those files. The run's programs ended with its turn, and nothing is started in the computer.
//
// One at a time: the save marks the kept row as a claim's take-back does (takeKept, savingKept), with no claim, since the
// run has none, and never moves the row's end. The run's next message wins over it: a claim takes such a row over
// (takenOver), and from then on every write of the save is refused, as is one after a purge, a cancel or a new start.
// A path a person wrote or removed on the disk since the run's end is left as it is (leftToPerson): the rest is saved,
// the answer is "not_saved", and the computer and what the run says of its files stay.
import { randomUUID } from "node:crypto";
import type { ComputerProvider } from "@parcha/agentrun-computer";
import { logLine } from "../print.js";
import { FINAL_STATES, type RunRow, type Store } from "../store/index.js";
import { beginsTry, bounded, deleteKept, dropUnsaved, endedOrRevoked, endKept, type Kept, KEPT_DELETE_MS, KEPT_METHODS, keptBy, type KeptHolder, type KeptMountRevoke, type KeptSettings, keptUnsaved, leftPaths, readKept, recordedDaemon, savingKept, takeKept, unsavedKeepKeyOf, unsavedKeepOver, untakeKept } from "./computer-kept.js";
import { fencedStore, type FolderStore, leavingStore, pullFolder } from "./synced-folder.js";

/** `none`: no computer of this run is kept for its files. `taken_back`: its next message has it, and saves them. */
export type KeptSaved = "saved" | "not_saved" | "taken_back" | "none";

export interface KeptSaveDeps {
  readonly store: { readonly settings: KeptSettings; readonly runs: Pick<Store["runs"], "get" | "folderSavedAfterEnd">; readonly sealedKeys: Pick<Store["sealedKeys"], "clock"> };
  /** The provider a kept row names, made with this server's keys (computer-janitor.ts keptProviders). */
  readonly providerOf: (id: string, region?: string) => Promise<ComputerProvider | undefined>;
  /** The run's folder on its disk (server-run-workspace.ts runFolderStore). */
  readonly folderOf: (run: RunRow) => Promise<FolderStore | undefined>;
  readonly revokeMount?: KeptMountRevoke;
  /** Told of the kept computer's delete, by its provider and id (its interval's end). Never throws. */
  readonly deleted?: (provider: string, id: string) => Promise<void>;
  readonly self?: KeptHolder;
  readonly log: (line: string) => void;
}

/** The longest one save takes unless its caller gives it less. */
export const SAVE_NOW_MS = 70_000;
/** Left of the keep's time after a save, for the computer's delete. */
const END_ROOM_MS = 5_000;
/** How often one that waits for another's save reads the row. */
const LOOK_MS = 250;

const gone = (run: RunRow | undefined): run is undefined => !run || run.purgedAt != null || run.outcome === "cancelled";
const over = (run: RunRow | undefined): run is RunRow => !gone(run) && run!.runner === null && (FINAL_STATES as readonly string[]).includes(run.state);

/** Saves run `runId`'s folder now, within `withinMs`. Who may ask is the caller's to judge before. Never throws. */
export async function saveKeptNow(deps: KeptSaveDeps, runId: string, { withinMs = SAVE_NOW_MS }: { readonly withinMs?: number } = {}): Promise<KeptSaved> {
  const began = Date.now();
  let provider = "none";
  let why: string | undefined;
  let outcome: KeptSaved;
  try {
    outcome = await saveKept(deps, runId, began + withinMs, (kept) => (provider = kept.provider), (words) => (why = words));
  } catch {
    outcome = "not_saved";
    why ??= "failed";
  }
  if (outcome !== "none") deps.log(logLine("unsaved_files_save", { ...(outcome === "not_saved" ? { level: "warn" } : {}), run: runId, provider, outcome, ...(why === undefined ? {} : { why }), ms: Date.now() - began }));
  return outcome;
}

async function saveKept(deps: KeptSaveDeps, runId: string, deadline: number, of: (kept: Kept) => void, why: (words: string) => void): Promise<KeptSaved> {
  const { settings, runs, sealedKeys } = deps.store;
  /** The save of another waited for: the epoch of its run, and the time its keep ends. */
  let waited: { readonly epoch: number; readonly until: number } | undefined;
  for (;;) {
    const run = await runs.get(runId);
    const kept = await readKept(settings, runId);
    if (gone(run)) return "none";
    if (!over(run) || (waited && run.epoch !== waited.epoch)) return kept || waited ? "taken_back" : "none";
    const stands = kept !== undefined && kept.started === run.startedAt && (await keptUnsaved(settings, { agentId: run.agentId, runId }, kept));
    if (!stands || kept.ending || kept.ended) {
      if (!waited) return "none";
      // The keep of a run nobody went on with is over: before its time only a save that landed ends it.
      return (await sealedKeys.clock()) < waited.until ? "saved" : (why("gone"), "not_saved");
    }
    of(kept);
    const left = Math.min(deadline - Date.now(), kept.until - END_ROOM_MS - (await sealedKeys.clock()));
    if (left <= 0) return why("time"), "not_saved";
    if (kept.taking === undefined) return saveOut(deps, run, kept, left, why);
    // Another save of it is under way: one is enough, and what came of it is this one's answer too.
    waited = { epoch: run.epoch, until: kept.until };
    await new Promise((resolve) => setTimeout(resolve, Math.min(LOOK_MS, left)));
  }
}

async function saveOut(deps: KeptSaveDeps, run: RunRow, kept: Kept, withinMs: number, why: (words: string) => void): Promise<KeptSaved> {
  const { settings, runs, sealedKeys } = deps.store;
  const { id: runId, agentId, epoch } = run;
  if (kept.runner !== undefined && !keptBy(kept, deps.self)) return why("another_runner"), "not_saved";
  const made = await deps.providerOf(kept.provider, kept.region);
  if (!made) return why("no_provider"), "not_saved";
  const provider = recordedDaemon(made, kept.id, kept.methods === KEPT_METHODS ? kept.daemon : undefined);
  const taken = await takeKept(settings, runId, kept, kept.epoch, undefined, kept.until, deps.self);
  const row = taken && (await savingKept(settings, runId, taken, kept.until, undefined, deps.self));
  if (!row) return saveKept(deps, runId, Date.now() + withinMs, () => {}, why);
  const cut = new AbortController();
  const timer = setTimeout(() => cut.abort(new Error("the save's time is over")), withinMs);
  /** What of the copy is still under way when it is given up: a write the disk has not answered. */
  let open: Promise<unknown> | undefined;
  /** The row as it was before, once nothing of this save can land any more: a person's change waits for that. */
  const back = async (words: string): Promise<KeptSaved> => {
    const untaken = Promise.resolve(open).then(() => untakeKept(settings, runId, row, undefined, kept.until)).catch(() => false);
    if (!open) await untaken;
    const now = await runs.get(runId);
    if (!over(now)) return gone(now) ? "none" : "taken_back";
    why(words);
    return "not_saved";
  };
  try {
    const left = await leftPaths(settings, runId);
    const out = await copied(deps, run, kept, provider, new Set(left), cut.signal, (rest) => (open = rest));
    if (out !== undefined) return await back(out);
    if (left.size > 0) return await back("changed_on_disk");
    const noted = await runs.folderSavedAfterEnd({ runId, epoch: epoch - 1 }, { words: "The run's folder is saved.", computer: kept.id, at: Date.now() });
    if (!noted) return await back("run_moved_on");
    // Saved, whatever comes of the computer's end: a delete that fails leaves the row ending, for the janitor.
    const ended = await endKept(settings, runId, row, () => endedOrRevoked(
      () => bounded(KEPT_DELETE_MS, (async () => {
        if (await deleteKept(provider, kept)) await deps.deleted?.(kept.provider, kept.id);
      })()),
      async () => (kept.folder === "archil" ? deps.revokeMount?.(runId, kept) : undefined),
    )).catch(() => undefined);
    if (ended === false) return "taken_back";
    if (ended) {
      deps.log(unsavedKeepOver(runId, kept, "saved", await sealedKeys.clock().catch(() => Date.now())));
      await dropUnsaved(settings, runId, unsavedKeepKeyOf(agentId, runId)).catch(() => undefined);
    }
    return "saved";
  } catch {
    return await back("failed");
  } finally {
    clearTimeout(timer);
  }
}

/** The folder copied out of the computer: undefined once all of it is on the disk, else why not. `late` has the copy
 *  that was still under way when its time was over. */
async function copied(deps: KeptSaveDeps, run: RunRow, kept: Kept, provider: ComputerProvider, left: Set<string>, signal: AbortSignal, late: (rest: Promise<unknown>) => void): Promise<string | undefined> {
  const { runs } = deps.store;
  const ref = { id: kept.id, name: kept.name };
  const cut = new Promise<"time">((resolve) => (signal.aborted ? resolve("time") : signal.addEventListener("abort", () => resolve("time"), { once: true })));
  const found = await Promise.race([cut, provider.attach({ id: kept.id }, { signal })]);
  if (found === "time") return "time";
  if (!found.ok) return "no_computer";
  const connecting = provider.connect(ref);
  const connected = await Promise.race([cut, connecting]);
  if (connected === "time") {
    void connecting.then((late) => (late.ok ? late.value.close() : undefined)).catch(() => undefined);
    return "time";
  }
  if (!connected.ok) return "no_computer";
  try {
    const { client } = connected.value;
    if (kept.folder === "archil") {
      // A mount syncs whole, so it can't leave one path as a person has it: nothing of it is sent then.
      if (left.size > 0) return "changed_on_disk";
      const synced = await client.call("mount.sync", {}, { signal });
      return synced.ok && synced.value.exitCode === 0 ? undefined : signal.aborted ? "time" : "sync_failed";
    }
    const disk = await deps.folderOf(run);
    if (!disk) return "no_disk";
    const holds = async (): Promise<boolean> => {
      const now = await runs.get(run.id);
      return over(now) && now.epoch === run.epoch && now.startedAt === run.startedAt;
    };
    const pulling = pullFolder(leavingStore(fencedStore(disk, holds), left), client, signal);
    const pulled = await Promise.race([cut, pulling]);
    if (pulled === "time") {
      late(pulling.catch(() => undefined));
      return "time";
    }
    return pulled.whole ? undefined : signal.aborted ? "time" : "sync_failed";
  } catch {
    return signal.aborted ? "time" : "sync_failed";
  } finally {
    await connected.value.close().catch(() => undefined);
  }
}

/** The janitor's try `n` (sweepKept's `save`): made once, by whichever server begins it. */
export const saveTries = (deps: KeptSaveDeps, making = new Set<string>()) => (runId: string, n: number): void => {
  const key = `${runId} ${n}`;
  if (making.has(key)) return;
  making.add(key);
  void beginsTry(deps.store.settings, runId, n, randomUUID())
    .then((ours) => (ours ? saveKeptNow(deps, runId) : undefined))
    .catch(() => undefined)
    .finally(() => making.delete(key));
};
