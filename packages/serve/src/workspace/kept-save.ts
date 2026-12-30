// The folder of a run whose claim is over saved out of the computer that claim kept because the last save of it had not
// landed (computer-kept.ts unsavedKeepKeyOf): at the run's end, however it ended, or at a pause. A runner does it
// (startKeptSaves), any of them, so it goes on where the one that kept the computer stops; or a caller that is about to
// read those files. A run's programs ended with its turn, and nothing is started in the computer.
//
// One at a time: the save marks the kept row as a claim's take-back does (takeKept, savingKept), with no claim, since the
// run has none, and never moves the row's end. The run's next message wins over it: a claim takes such a row over
// (takenOver), and another runner does once the one that saves is gone. From then on every write of the save is refused,
// as is one after a purge, a new start, or a cancel that has it end at once (endUnsavedNow).
// A path a person wrote or removed on the disk since the run's end is left as it is (leftToPerson): the rest is saved,
// the answer is "not_saved", and the computer and what the run says of its files stay.
import type { ComputerProvider } from "@parcha/agentrun-computer";
import { logLine } from "../print.js";
import { lostNote } from "../runner/final-sync.js";
import type { Redact } from "../runner/redact.js";
import { FINAL_STATES, RUNNER_STALE_MS, type RunRow, type Store } from "../store/index.js";
import type { CopyLostNote } from "../store/journal/storage.js";
import { bounded, deleteKept, dropUnsaved, endedOrRevoked, endKept, type Kept, KEPT_DELETE_MS, KEPT_METHODS, keptBy, type KeptHolder, type KeptMountRevoke, type KeptSettings, keptUnsaved, leftPaths, readKept, recordedDaemon, savedByRunner, savingKept, stillKept, takeKept, unsavedKeepKeyOf, unsavedKeepOver, unsavedRuns, unsavedSealed, unsavedSince, untakeKept } from "./computer-kept.js";
import { heldFolderStore } from "./held-files.js";
import { fencedStore, FINAL_SYNC_MS, type FolderStore, leavingStore, pullFolder } from "./synced-folder.js";

/** `none`: no computer of this run is kept for its files. `taken_back`: its next message has it, and saves them. */
export type KeptSaved = "saved" | "not_saved" | "taken_back" | "none";

export interface KeptSaveDeps {
  readonly store: { readonly settings: KeptSettings; readonly runs: Pick<Store["runs"], "get" | "folderSavedAfterEnd">; readonly sealedKeys: Pick<Store["sealedKeys"], "clock">; readonly runners?: Pick<Store["runners"], "live"> };
  /** The provider a kept row names, made with this server's keys (computer-janitor.ts keptProviders). */
  readonly providerOf: (id: string, region?: string) => Promise<ComputerProvider | undefined>;
  /** The run's folder on its disk (server-run-workspace.ts runFolderStore). */
  readonly folderOf: (run: RunRow) => Promise<FolderStore | undefined>;
  /** The runner's redactor as the run's own claim held it: over what this server keeps secret and what the run was handed
   *  (`sealed`, computer-kept.ts unsavedSealed); undefined when that can't be read back here. */
  readonly redactFor: (runId: string, sealed: Uint8Array | null) => Promise<Redact | undefined>;
  readonly revokeMount?: KeptMountRevoke;
  /** Told of the kept computer's delete, by its provider and id (its interval's end). Never throws. */
  readonly deleted?: (provider: string, id: string) => Promise<void>;
  readonly self?: KeptHolder;
  readonly log: (line: string) => void;
}

/** How long a caller that waits for a save gives it unless it says otherwise. */
export const SAVE_NOW_MS = 70_000;
/** A save that brought nothing more for this long is given up, and made again later. */
export const SAVE_STILL_MS = 60_000;
/** Left of the keep's time after a save, for the computer's delete. */
const END_ROOM_MS = 5_000;
/** How often one that waits for another's save reads the row. */
const LOOK_MS = 250;

/** How long a save may take, when it is given up before that, and whether one another runner makes is waited for. */
export type SaveBounds = { readonly withinMs?: number; readonly stillMs?: number; readonly signal?: AbortSignal; readonly wait?: boolean };

const gone = (run: RunRow | undefined): run is undefined => !run || run.purgedAt != null;
/** Whether no claim has the run and none is due: it is over, or it waits for a person. */
const over = (run: RunRow | undefined): run is RunRow => !gone(run) && run!.runner === null && (isFinal(run!) || run!.state === "parked");
const isFinal = (run: RunRow): boolean => (FINAL_STATES as readonly string[]).includes(run.state);

/** Saves run `runId`'s folder now, within `withinMs`. Who may ask is the caller's to judge before. Never throws. */
export async function saveKeptNow(deps: KeptSaveDeps, runId: string, { withinMs = SAVE_NOW_MS, stillMs = SAVE_STILL_MS, signal, wait = true }: SaveBounds = {}): Promise<KeptSaved> {
  const began = Date.now();
  let provider = "none";
  let why: string | undefined;
  let outcome: KeptSaved;
  try {
    outcome = await saveKept(deps, runId, { deadline: began + withinMs, stillMs, signal, wait }, (kept) => (provider = kept.provider), (words) => (why = words));
  } catch {
    outcome = "not_saved";
    why ??= "failed";
  }
  if (outcome !== "none" && why !== "another_saves") deps.log(logLine("unsaved_files_save", { ...(outcome === "not_saved" ? { level: "warn" } : {}), run: runId, provider, outcome, ...(why === undefined ? {} : { why }), ms: Date.now() - began }));
  return outcome;
}

type Bounds = { readonly deadline: number; readonly stillMs: number; readonly signal: AbortSignal | undefined; readonly wait: boolean };

/** Whether the runner that saves out of `kept` is there no more. One the row doesn't name, or that can't be read, counts
 *  as there. */
async function saverGone(deps: KeptSaveDeps, kept: Kept): Promise<boolean> {
  const by = kept.taker?.by;
  const { runners } = deps.store;
  if (!savedByRunner(kept) || by === undefined || !runners || keptBy(by, deps.self)) return false;
  return runners.live(RUNNER_STALE_MS).then((live) => !live.some((one) => keptBy(one, by)), () => false);
}

async function saveKept(deps: KeptSaveDeps, runId: string, bounds: Bounds, of: (kept: Kept) => void, why: (words: string) => void): Promise<KeptSaved> {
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
      // The keep of a run nobody went on with is over: before its time only a save that landed ends it, or a cancel.
      return !kept?.ending && (await sealedKeys.clock()) < waited.until ? "saved" : (why("gone"), "not_saved");
    }
    of(kept);
    const left = Math.min(bounds.deadline - Date.now(), kept.until - END_ROOM_MS - (await sealedKeys.clock()));
    if (left <= 0) return why("time"), "not_saved";
    if (kept.taking === undefined || (await saverGone(deps, kept))) return saveOut(deps, run, kept, left, bounds, why);
    if (!bounds.wait) return why("another_saves"), "not_saved";
    // Another save of it is under way: one is enough, and what came of it is this one's answer too.
    waited = { epoch: run.epoch, until: kept.until };
    await new Promise((resolve) => setTimeout(resolve, Math.min(LOOK_MS, left)));
  }
}

async function saveOut(deps: KeptSaveDeps, run: RunRow, kept: Kept, withinMs: number, bounds: Bounds, why: (words: string) => void): Promise<KeptSaved> {
  const { settings, runs, sealedKeys } = deps.store;
  const { id: runId, agentId, epoch } = run;
  if (kept.runner !== undefined && !keptBy(kept, deps.self)) return why("another_runner"), "not_saved";
  const made = await deps.providerOf(kept.provider, kept.region);
  if (!made) return why("no_provider"), "not_saved";
  const provider = recordedDaemon(made, kept.id, kept.methods === KEPT_METHODS ? kept.daemon : undefined);
  const until = kept.taker?.until ?? kept.until;
  const taken = await takeKept(settings, runId, kept, kept.epoch, undefined, until, deps.self);
  const row = taken && (await savingKept(settings, runId, taken, until, undefined, deps.self));
  if (!row) return saveKept(deps, runId, bounds, () => {}, why);
  const cut = new AbortController();
  const stopped = (): void => cut.abort(new Error("the save was given up"));
  const timer = setTimeout(stopped, withinMs);
  // A mount's own sync says nothing of how far it is.
  let still: NodeJS.Timeout | undefined;
  const moved = (): void => {
    clearTimeout(still);
    if (kept.folder !== "archil") still = setTimeout(stopped, bounds.stillMs);
  };
  moved();
  if (bounds.signal?.aborted) stopped();
  bounds.signal?.addEventListener("abort", stopped, { once: true });
  /** What of the copy is still under way when it is given up: a write the disk has not answered. */
  let open: Promise<unknown> | undefined;
  /** The row as it was before, once nothing of this save can land any more: a person's change waits for that. */
  const back = async (words: string): Promise<KeptSaved> => {
    const untaken = Promise.resolve(open).then(() => untakeKept(settings, runId, row, undefined, until)).catch(() => false);
    if (!open) await untaken;
    const now = await runs.get(runId);
    if (!over(now)) return gone(now) ? "none" : "taken_back";
    why(words);
    return "not_saved";
  };
  try {
    const left = await leftPaths(settings, runId);
    const out = await copied(deps, run, row, provider, new Set(left), { signal: cut.signal, moved }, (rest) => (open = rest));
    if (typeof out === "string") return await back(bounds.signal?.aborted ? "handed_on" : out);
    if (left.size > 0) return await back("changed_on_disk");
    // It waits for a person: its computer is kept for the answer as any is, and the next claim takes back what the run
    // says of its files.
    const parked = !isFinal(run);
    const noted = parked || (await runs.folderSavedAfterEnd({ runId, epoch: epoch - 1 }, { words: "The run's folder is saved.", computer: kept.id, at: Date.now() }, out));
    if (!noted) return await back("run_moved_on");
    const note = unsavedKeepKeyOf(agentId, runId);
    const said = async (): Promise<void> => {
      deps.log(unsavedKeepOver(runId, kept, "saved", { since: await unsavedSince(settings, note, kept), now: await sealedKeys.clock().catch(() => Date.now()) }));
      await dropUnsaved(settings, runId, note).catch(() => undefined);
    };
    if (parked) {
      if (!(await untakeKept(settings, runId, row, undefined, until))) return "taken_back";
      await said();
      return "saved";
    }
    // Saved, whatever comes of the computer's end: a delete that fails leaves the row ending, for the janitor.
    const ended = await endKept(settings, runId, row, () => endedOrRevoked(
      () => bounded(KEPT_DELETE_MS, (async () => {
        if (await deleteKept(provider, kept)) await deps.deleted?.(kept.provider, kept.id);
      })()),
      async () => (kept.folder === "archil" ? deps.revokeMount?.(runId, kept) : undefined),
    )).catch(() => undefined);
    if (ended === false) return "taken_back";
    if (ended) await said();
    return "saved";
  } catch {
    return await back("failed");
  } finally {
    clearTimeout(timer);
    clearTimeout(still);
    bounds.signal?.removeEventListener("abort", stopped);
  }
}

/** The folder copied out of the computer: undefined once all of it is on the disk, else why not, in a word; or, once all
 *  of it is but what no save can take, what the run says of that. `late` has the copy that was still under way when its
 *  time was over. */
async function copied(deps: KeptSaveDeps, run: RunRow, kept: Kept, provider: ComputerProvider, left: Set<string>, { signal, moved }: { readonly signal: AbortSignal; readonly moved: () => void }, late: (rest: Promise<unknown>) => void): Promise<string | CopyLostNote | undefined> {
  const { runs, settings } = deps.store;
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
    // What the run was handed is cut from its files as in its claim's own saves; not known, nothing is saved.
    const sealed = await unsavedSealed(settings, unsavedKeepKeyOf(run.agentId, run.id));
    const redact = sealed === undefined ? undefined : await deps.redactFor(run.id, sealed);
    if (!redact) return "held_unknown";
    // The row too: another runner may have taken it, or a cancel have marked it ending.
    const holds = async (): Promise<boolean> => {
      const [now, ours] = await Promise.all([runs.get(run.id), stillKept(settings, run.id, kept)]);
      return ours && over(now) && now.epoch === run.epoch && now.startedAt === run.startedAt;
    };
    const pulling = pullFolder(leavingStore(heldFolderStore(fencedStore(disk, holds), redact, deps.log), left), client, signal, moved);
    const pulled = await Promise.race([cut, pulling]);
    if (pulled === "time") {
      late(pulling.catch(() => undefined));
      return "time";
    }
    if (pulled.whole) return undefined;
    if (pulled.leftOut) return lostNote(pulled.leftOut, kept.provider, FINAL_SYNC_MS, redact);
    return signal.aborted ? "time" : "sync_failed";
  } catch {
    return signal.aborted ? "time" : "sync_failed";
  } finally {
    await connected.value.close().catch(() => undefined);
  }
}

/** How often a runner looks for a computer kept for files that were not saved. */
export const SAVES_EVERY_MS = 10_000;
/** How many of them one runner saves at once. The rest waits, for any runner that has room. */
export const SAVES_AT_ONCE = 2;
/** How long a runner leaves one whose save it could not finish, before it makes another. */
export const SAVE_AGAIN_MS = 30_000;
/** The longest a runner that stops waits for its saves to give their computers back. */
export const SAVES_CLOSE_MS = 5_000;

export interface KeptSavesDeps extends KeptSaveDeps {
  /** The pass over run `runId`'s kept row alone (computer-janitor.ts sweepKeptComputers): it ends one marked ending. */
  readonly sweep: (runId: string) => Promise<unknown>;
  readonly everyMs?: number;
  readonly atOnce?: number;
  readonly againMs?: number;
}

/** A runner's part of these saves: every `everyMs` it reads which computers are kept for files, and saves the folder of
 *  each that no runner saves, up to `atOnce` of them at a time, the one that goes first before the others, each for as
 *  long as it moves and its keep lasts. `close()` gives up the ones under way, each computer given back in the store, so
 *  another runner's next look goes on with it: a runner that stops waits for no save. */
export function startKeptSaves(deps: KeptSavesDeps): { look(): Promise<void>; close(): Promise<void> } {
  const { everyMs = SAVES_EVERY_MS, atOnce = SAVES_AT_ONCE, againMs = SAVE_AGAIN_MS } = deps;
  const { settings } = deps.store;
  const cut = new AbortController();
  const under = new Map<string, Promise<unknown>>();
  /** When this runner may save a run's folder again. */
  const again = new Map<string, number>();
  let looking: Promise<void> | undefined;
  const begin = (runId: string): void => {
    const saving = saveKeptNow(deps, runId, { withinMs: Number.MAX_SAFE_INTEGER, signal: cut.signal, wait: false })
      .then((outcome) => void (outcome === "not_saved" && again.set(runId, Date.now() + againMs)))
      .finally(() => under.delete(runId));
    under.set(runId, saving);
  };
  const pass = async (): Promise<void> => {
    const runs = await unsavedRuns(settings);
    for (const runId of again.keys()) if (!runs.includes(runId)) again.delete(runId);
    for (const runId of runs) {
      if (cut.signal.aborted) return;
      if (under.has(runId)) continue;
      const kept = await readKept(settings, runId);
      if (kept?.ending) await deps.sweep(runId);
      else if (kept && under.size < atOnce && (again.get(runId) ?? 0) <= Date.now() && (kept.taking === undefined || (await saverGone(deps, kept)))) begin(runId);
    }
  };
  // A look that fails is made again at the next: what is kept stays so in the store.
  const look = (): Promise<void> => (looking ??= pass().catch(() => undefined).finally(() => void (looking = undefined)));
  const timer = setInterval(() => void look(), everyMs);
  timer.unref();
  return {
    look,
    async close() {
      cut.abort();
      clearInterval(timer);
      await bounded(SAVES_CLOSE_MS, Promise.all([looking, ...under.values()]).then(() => {})).catch(() => undefined);
    },
  };
}
