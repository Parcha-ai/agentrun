import { randomUUID } from "node:crypto";
import { type ComputerClient, type ComputerProvider, RUN_LABEL } from "@parcha/agentrun-computer";
import { workspaceDiskKey } from "../archil-settings.js";
import { MOUNT_TTL_MS } from "./archil-claim.js";
import { leaveMountRevoke } from "./mount-revoke-left.js";
import { wakeOf } from "../run-wakes.js";
import { logLine } from "../print.js";
import { lostNote } from "../runner/final-sync.js";
import type { Redact } from "../runner/redact.js";
import { FINAL_STATES, KEEP_FOR, RUNNER_STALE_MS, type RunRow, type Store } from "../store/store.js";
import type { CopyLostNote } from "../store/journal/storage.js";
import { bounded, deleteKept, dropUnsaved, endedOrRevoked, endingSave, endKept, type Kept, KEPT_DELETE_MS, KEPT_METHODS, keptBy, keptKeyOf, type sweepKept, type KeptHolder, type KeptMountRevoke, type KeptSettings, keptPastEnd, leftPaths, ownUntil, readKept, recordedDaemon, savedByRunner, stillKept, takeForSave, type UnsavedNote, unsavedKeepKeyOf, unsavedKeepOver, unsavedRuns, unsavedSealed, unsavedSince, untakeKept } from "./computer-kept.js";
import { heldFolderStore } from "./held-files.js";
import { UnreadableFolderLaunch } from "./server-run-workspace.js";
import { folderBack } from "./shared-copy.js";
import { fencedStore, FINAL_SYNC_MS, type FolderStore } from "./synced-folder.js";
export type KeptSaved = "saved" | "not_saved" | "taken_back" | "none";
export interface KeptSaveDeps {
  readonly store: { readonly agents?: Pick<Store["agents"], "get">; readonly settings: KeptSettings; readonly triggers?: Pick<Store["triggers"], "list" | "pending" | "wakesAtHost">; readonly runs: Pick<Store["runs"], "get" | "folderSavedAfterEnd" | "endKeptSave">; readonly sealedKeys: Pick<Store["sealedKeys"], "clock">; readonly runners?: Pick<Store["runners"], "live"> };
  readonly providerOf: (id: string, region?: string) => Promise<ComputerProvider | undefined>;
  readonly folderOf: (run: RunRow) => Promise<FolderStore | undefined>;
  readonly redactFor: (runId: string, sealed: Uint8Array | null) => Promise<Redact | undefined>;
  readonly revokeMount?: KeptMountRevoke;
  readonly deleted?: (provider: string, id: string) => Promise<void>;
  readonly self?: KeptHolder;
  readonly log: (line: string) => void;
}
export const SAVE_NOW_MS = 70_000, SAVE_STILL_MS = 60_000;
const END_ROOM_MS = 5_000, LOOK_MS = 250;
export type SaveBounds = { readonly withinMs?: number; readonly stillMs?: number; readonly signal?: AbortSignal; readonly wait?: boolean };
const gone = (run: RunRow | undefined): run is undefined => !run || run.purgedAt != null;
const over = (run: RunRow | undefined): run is RunRow => !gone(run) && run.runner === null && (FINAL_STATES.includes(run.state) || run.state === "parked");
async function wakeDue({ triggers, sealedKeys }: KeptSaveDeps["store"], run: RunRow): Promise<boolean> {
  const now = await sealedKeys.clock();
  if (run.wakeAt !== null && run.wakeAt <= now && run.state === "parked") return true;
  if (!triggers) return false;
  const wakes = (await triggers.list(run.agentId)).filter(({ target, disabled }) => {
    const wake = wakeOf(target);
    return disabled === null && wake && !wake.goal && (target as { run_id: string }).run_id === run.id;
  });
  if (!wakes.length) return false;
  if (wakes.some(row => row.enabled && row.nextAt !== null && row.nextAt <= now)) return true;
  for (const row of wakes) if ((await triggers.pending(row.id)).some(f => f.status === "due" && f.nominalAt <= now)) return true;
  return (await triggers.wakesAtHost(run.id)).length > 0;
}
export async function saveKeptNow(deps: KeptSaveDeps, runId: string, { withinMs = SAVE_NOW_MS, stillMs = SAVE_STILL_MS, signal, wait = true }: SaveBounds = {}): Promise<KeptSaved> {
  const began = Date.now();
  let provider = "none", why: string | undefined, outcome: KeptSaved;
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
async function saverGone(deps: KeptSaveDeps, kept: Kept): Promise<boolean> {
  const by = kept.taker?.by, { runners } = deps.store;
  if (!savedByRunner(kept) || by === undefined || !runners || keptBy(by, deps.self)) return false;
  return runners.live(RUNNER_STALE_MS).then((live) => !live.some((one) => keptBy(one, by)), () => false);
}
async function saveKept(deps: KeptSaveDeps, runId: string, bounds: Bounds, of: (kept: Kept) => void, why: (words: string) => void): Promise<KeptSaved> {
  const { settings, runs, sealedKeys } = deps.store;
  let waited: { readonly epoch: number; readonly until: number } | undefined;
  for (;;) {
    const [run, kept] = await Promise.all([runs.get(runId), readKept(settings, runId)]);
    if (kept?.mountSave && !kept.ended) {
      of(kept);
      const result = await mountedSave({ ...deps, settings, runs, now: await sealedKeys.clock() }, runId, kept, run, "retry", bounds);
      if (result === "edited") why("changed_on_disk");
      if (result === "busy") why("another_saves");
      return result === "saved" ? "saved" : result === "none" ? "none" : "not_saved";
    }
    if (gone(run)) return "none";
    if (!over(run) || (waited && run.epoch !== waited.epoch)) return kept || waited ? "taken_back" : "none";
    const now = await sealedKeys.clock(), stay = kept && await keptPastEnd(settings, run, runId, kept, now);
    if (!kept || !stay?.files) {
      if (!waited) return "none";
      return !kept?.ending && (await sealedKeys.clock()) < waited.until ? "saved" : (why("gone"), "not_saved");
    }
    of(kept);
    if (kept.folder === "archil" && (await settings.get(unsavedKeepKeyOf(run.agentId, runId)) as UnsavedNote | undefined)?.edited) return "none";
    const left = Math.min(bounds.deadline - Date.now(), stay.files - END_ROOM_MS - now);
    if (left <= 0) return why("time"), "not_saved";
    if (kept.taking === undefined || (await saverGone(deps, kept))) return saveOut(deps, run, kept, left, stay.files, bounds, why);
    if (!bounds.wait) return why("another_saves"), "not_saved";
    waited = { epoch: run.epoch, until: kept.until };
    await new Promise((resolve) => setTimeout(resolve, Math.min(LOOK_MS, left)));
  }
}
async function saveOut(deps: KeptSaveDeps, run: RunRow, kept: Kept, withinMs: number, filesUntil: number, bounds: Bounds, why: (words: string) => void): Promise<KeptSaved> {
  const { settings, runs, sealedKeys } = deps.store, { id: runId, agentId, epoch } = run;
  if (kept.runner !== undefined && !keptBy(kept, deps.self)) return why("another_runner"), "not_saved";
  const made = await deps.providerOf(kept.provider, kept.region);
  if (!made) return why("no_provider"), "not_saved";
  const provider = recordedDaemon(made, kept.id, kept.methods === KEPT_METHODS ? kept.daemon : undefined);
  const until = ownUntil(kept), row = await takeForSave(settings, runId, kept, deps.self);
  if (!row) return saveKept(deps, runId, bounds, () => {}, why);
  const cut = new AbortController(), stopped = (): void => cut.abort(new Error("the save was given up"));
  const timer = setTimeout(stopped, withinMs);
  let still: NodeJS.Timeout | undefined;
  const moved = (): void => {
    clearTimeout(still);
    if (kept.folder !== "archil") still = setTimeout(stopped, bounds.stillMs);
  };
  moved();
  if (bounds.signal?.aborted) stopped();
  bounds.signal?.addEventListener("abort", stopped, { once: true });
  let open: Promise<unknown> | undefined;
  const back = async (words?: string): Promise<KeptSaved> => {
    const untaken = Promise.resolve(open).then(() => untakeKept(settings, runId, row, undefined, until)).catch(() => false);
    if (!open) await untaken;
    if (!words) return "none";
    const now = await runs.get(runId);
    if (!over(now)) return gone(now) ? "none" : "taken_back";
    why(words);
    return "not_saved";
  };
  try {
    const deleted = new Set<string>(), note = unsavedKeepKeyOf(agentId, runId);
    const left = await leftPaths(settings, runId, { now: await sealedKeys.clock(), until: filesUntil }, deleted);
    if (kept.folder === "archil" && left.size) {
      const was = await settings.get(note) as UnsavedNote | undefined;
      const first = was?.id === row.id && was.epoch === row.epoch && !was.edited && await settings.replaceIf(note, was, { ...was, edited: true });
      return await back(first ? "changed_on_disk" : undefined);
    }
    const disk = kept.folder === "archil" ? undefined : await deps.folderOf(run);
    if (cut.signal.aborted) return await back(bounds.signal?.aborted ? "handed_on" : "time");
    if (!disk && kept.folder !== "archil") return await back("no_disk");
    const out = await copied(deps, run, row, provider, disk, { signal: cut.signal, moved, deleted }, (rest) => (open = rest));
    if (typeof out === "string") return await back(bounds.signal?.aborted ? "handed_on" : out);
    const noted = await runs.folderSavedAfterEnd({ runId, epoch: epoch - 1 }, { words: "The run's folder is saved.", computer: kept.id, at: Date.now(), parked: run.state === "parked" }, out);
    if (!noted) return await back("run_moved_on");
    const ending = endingSave(row);
    const completed = await runs.endKeptSave(run, row, ending, { ...row, taking: undefined, taker: undefined, until }, await wakeDue(deps.store, run));
    if (!completed) {
      await untakeKept(settings, runId, row, undefined, until);
      return gone(await runs.get(runId)) ? "none" : "taken_back";
    }
    const ended = completed === "waiting" || await endKept(settings, runId, ending, () => endedOrRevoked(
      () => bounded(KEPT_DELETE_MS, (async () => {
        if (await deleteKept(provider, kept)) await deps.deleted?.(kept.provider, kept.id);
      })()),
      async () => (kept.folder === "archil" ? deps.revokeMount?.(runId, kept) : undefined),
    )).catch(() => undefined);
    if (ended === false) return "taken_back";
    if (ended) {
      deps.log(unsavedKeepOver(runId, kept, "saved", { since: await unsavedSince(settings, note, kept), now: await sealedKeys.clock().catch(() => Date.now()) }));
      await dropUnsaved(settings, runId, note, kept).catch(() => undefined);
    }
    return "saved";
  } catch (error) {
    return await back(error instanceof UnreadableFolderLaunch ? "launch_unreadable" : "failed");
  } finally {
    clearTimeout(timer);
    clearTimeout(still);
    bounds.signal?.removeEventListener("abort", stopped);
  }
}
async function copied(deps: KeptSaveDeps | undefined, run: RunRow, kept: Kept, provider: ComputerProvider, disk: FolderStore | undefined, { signal, moved, deleted }: { readonly deleted: ReadonlySet<string>; readonly signal: AbortSignal; readonly moved: () => void }, late: (rest: Promise<unknown>) => void): Promise<string | CopyLostNote | undefined> {
  const cut = new Promise<"time">((resolve) => (signal.aborted ? resolve("time") : signal.addEventListener("abort", () => resolve("time"), { once: true })));
  const found = await Promise.race([cut, provider.attach({ id: kept.id }, { signal })]);
  if (found === "time" || !found.ok) return found === "time" ? "time" : "no_computer";
  const connecting = provider.connect({ id: kept.id, name: kept.name }), connected = await Promise.race([cut, connecting]);
  if (connected === "time") {
    void connecting.then((late) => (late.ok ? late.value.close() : undefined)).catch(() => undefined);
    return "time";
  }
  if (!connected.ok) return "no_computer";
  try {
    const { client } = connected.value;
    if (!disk) {
      const synced = await client.call("mount.sync", {}, { signal });
      return synced.ok && synced.value.exitCode === 0 ? undefined : signal.aborted ? "time" : "sync_failed";
    }
    if (!deps) return "no_disk";
    const { runs, settings } = deps.store;
    const sealed = await unsavedSealed(settings, unsavedKeepKeyOf(run.agentId, run.id));
    const redact = sealed === undefined ? undefined : await deps.redactFor(run.id, sealed);
    if (!redact) return "held_unknown";
    const holds = async (): Promise<boolean> => {
      const [now, ours] = await Promise.all([runs.get(run.id), stillKept(settings, run.id, kept)]);
      return ours && over(now) && now.epoch === run.epoch && now.startedAt === run.startedAt;
    };
    const { shared, putStream } = disk;
    const undo = async (path: string | undefined, type: "file" | "dir") => {
      if (shared && !path?.startsWith(`runs/${run.id}/`)) {
        const { agents } = deps.store;
        if (!agents) return;
        const agent = await agents.get(run.agentId);
        if (agent && agent.purgedAt == null) return;
      }
      if (path !== undefined) await disk.remove(path, type);
      else if (shared) await disk.removeMeta?.();
    };
    const sent = async <T extends { readonly ok: boolean } | void>(write: Promise<T>, path?: string, type: "file" | "dir" = "file"): Promise<T> => {
      const result = await write;
      if (result?.ok === false || !gone(await runs.get(run.id))) return result;
      const removed = await Promise.allSettled([undo(path, type), (shared?.own ?? disk).removeMeta?.(), shared?.list.remove?.()]);
      const failed = removed.find(one => one.status === "rejected");
      if (failed) throw failed.reason;
      return result;
    };
    const guarded: FolderStore = {
      entries: (page) => disk.entries(page), read: (...args) => disk.read(...args), readMeta: signal => disk.readMeta(signal),
      ...(shared ? { shared: { ...shared, list: { read: shared.list.read, write: (list: string) => sent(shared.list.write(list)) } } } : {}),
      put: (path, body) => sent(disk.put(path, body), path),
      ...(putStream && { putStream: (path, size, chunks) => sent(putStream.call(disk, path, size, chunks), path) }),
      mkdir: path => sent(disk.mkdir(path), path, "dir"),
      remove: (path, type) => disk.remove(path, type),
      meta: meta => sent(disk.meta(meta)),
    };
    // Reconciling a shared copy can change the computer too. A new turn may already be working there.
    const computer: ComputerClient = disk.shared ? {
      call: async (method, params, options) => {
        if ((method === "files.move" || method === "files.remove" || method.startsWith("tar.push.")) && !await holds()) throw new Error("The save no longer holds the computer.");
        return client.call(method, params, options);
      },
      close: () => client.close(),
    } : client;
    const pulling = folderBack(heldFolderStore(fencedStore(guarded, holds), redact, deps.log), computer, signal, moved, deleted);
    const pulled = await Promise.race([cut, pulling]);
    if (pulled === "time") return late(pulling.catch(() => undefined)), "time";
    if (!pulled.whole && !pulled.leftOut) return signal.aborted ? "time" : "sync_failed";
    return pulled.leftOut && lostNote(pulled.leftOut, kept.provider, FINAL_SYNC_MS, redact);
  } catch {
    return signal.aborted ? "time" : "sync_failed";
  } finally {
    await connected.value.close().catch(() => undefined);
  }
}
export const SAVES_EVERY_MS = 10_000, SAVES_AT_ONCE = 2, SAVE_AGAIN_MS = 30_000, SAVES_CLOSE_MS = 5_000;
export interface KeptSavesDeps extends KeptSaveDeps { readonly sweep: (runId: string) => Promise<unknown>; readonly everyMs?: number; readonly atOnce?: number; readonly againMs?: number }
export function startKeptSaves(deps: KeptSavesDeps): { look(): Promise<void>; close(): Promise<void> } {
  const { everyMs = SAVES_EVERY_MS, atOnce = SAVES_AT_ONCE, againMs = SAVE_AGAIN_MS, store: { settings } } = deps;
  const cut = new AbortController(), under = new Map<string, Promise<unknown>>(), again = new Map<string, number>();
  let looking: Promise<void> | undefined;
  const begin = (runId: string) => under.set(runId, saveKeptNow(deps, runId, { withinMs: Number.MAX_SAFE_INTEGER, signal: cut.signal, wait: false })
    .then((outcome) => void (outcome === "not_saved" && again.set(runId, Date.now() + againMs)))
    .finally(() => under.delete(runId)));
  const pass = async (): Promise<void> => {
    const runs = await unsavedRuns(settings);
    for (const runId of again.keys()) if (!runs.has(runId)) again.delete(runId);
    for (const [runId, edited] of runs) {
      if (cut.signal.aborted) return;
      // A purge clears the reasons even during a save. A pickup-only keep also lacks them, so check the run.
      if (!await settings.get(KEEP_FOR + runId) && gone(await deps.store.runs.get(runId))) { await deps.sweep(runId); continue; }
      const kept = await readKept(settings, runId);
      if (kept?.mountSave) {
        const now = await deps.store.sealedKeys.clock();
        if (kept.ended || kept.ending || kept.until <= now || await locked(settings, kept)) await deps.sweep(runId);
        else if (!under.has(runId) && !edited && under.size < atOnce && kept.mountSave.next <= now) begin(runId);
      } else if (under.has(runId)) continue;
      else if (kept && (kept.ending || kept.until <= await deps.store.sealedKeys.clock())) await deps.sweep(runId);
      else if (kept && !edited && under.size < atOnce && (again.get(runId) ?? 0) <= Date.now() && (kept.taking === undefined || (await saverGone(deps, kept)))) begin(runId);
    }
  };
  const look = (): Promise<void> => (looking ??= pass().catch(() => undefined).finally(() => void (looking = undefined)));
  const timer = setInterval(() => void look(), everyMs).unref();
  async function close() {
    cut.abort();
    clearInterval(timer);
    await bounded(SAVES_CLOSE_MS, Promise.all([looking, ...under.values()]).then(() => {})).catch(() => undefined);
  }
  return { look, close };
}

type MountedDeps = Parameters<typeof sweepKept>[0];
const MINUTE = 60_000;
async function locked(settings: KeptSettings, kept: Kept) {
  const disk = await settings.get(workspaceDiskKey(kept.mountSave!.workspace)) as { diskId?: string; removing?: boolean } | undefined;
  return disk?.removing === true && disk.diskId === kept.disk;
}

const nextSave = (since: number, now: number) => {
  const minutes = (now - since) / MINUTE;
  return since + MINUTE * (minutes < 1 ? 1 : minutes < 2 ? 2 : minutes < 5 ? 5 : 15 + 10 * Math.floor((minutes - 5) / 10));
};

export async function sweepMounted(deps: MountedDeps, runId: string, kept: Kept, run: RunRow | undefined) {
  if (!kept.ending && !gone(run) && run.startedAt === kept.started && deps.now < kept.until && !await locked(deps.settings, kept))
    return kept.until;
  const result = await mountedSave(deps, runId, kept, run, "sweep");
  return result === "busy" ? deps.now + 1000 : result === "saved" ? "ended" : result;
}

async function within<T>(ms: number, work: (signal: AbortSignal) => Promise<T>, stop?: AbortSignal): Promise<T | undefined> {
  const cut = new AbortController();
  let value: T | undefined;
  try {
    await bounded(Math.max(1, ms), work(cut.signal).then(found => { value = found; }), stop);
    return value;
  } catch {
    return undefined;
  } finally {
    cut.abort();
  }
}

/** A folder is mounted again once the computer kept for it has ended. */
async function endedAtProvider(provider: ComputerProvider, runId: string, kept: Kept, signal: AbortSignal) {
  const result = provider.gone
    ? await provider.gone({ id: kept.id, name: kept.name }, { signal })
    : await provider.list({ [RUN_LABEL]: runId }, { signal, starting: true });
  if (!result.ok) {
    if (result.error.code === "refused") return "refused" as const;
    return result.error.code === "gone" || result.error.code === "not_found" ? true : undefined;
  }
  return typeof result.value === "boolean" ? result.value : !result.value.some(one => one.ref.id === kept.id);
}

type Purpose = "retry" | "sweep" | "message" | "another_run";
export async function mountedSave(deps: MountedDeps, runId: string, kept: Kept, run: RunRow | undefined, purpose: Purpose, bounds?: Bounds) {
  const { settings, now } = deps, key = keptKeyOf(runId), save = kept.mountSave!;
  const began = Date.now();
  const note = unsavedKeepKeyOf(save.agent, runId);
  const discard = gone(run) || run.startedAt !== kept.started || await locked(settings, kept) || kept.ending && !save.how;
  const how = save.how ?? (discard ? "deleted" : now >= kept.until ? "expired" : purpose === "message" || purpose === "another_run" ? purpose : undefined);
  if (!how && (!over(run) || purpose === "sweep")) return "none";
  if ((save.busyUntil ?? 0) > now && !(discard && !save.how)) return "busy";
  const provider = await within(5000, () => deps.providerOf(kept.provider, kept.region));
  const bound = Math.min(deps.deleteMs ?? 5000, 5000);
  const owner = randomUUID();
  let row = kept;
  const write = async (next: Kept) => {
    if (!await settings.replaceIf(key, row, next)) return false;
    row = next;
    return true;
  };
  const hasDeadline = typeof save.deadline === "number" && Number.isFinite(save.deadline) && save.deadline > 0;
  const busy = { ...save, owner, busyUntil: now + 90_000, ...(!hasDeadline && { warned: true as const }), ...(discard && { how: "deleted" as const }) };
  if (!await write({ ...kept, mountSave: busy })) return "busy";
  if (!hasDeadline && !save.warned) deps.log?.(logLine("unsaved_files_no_deadline", { level: "warn", run: runId, provider: kept.provider }));
  const wait = async (why: string) => {
    const { busyUntil, owner: _owner, ...rest } = row.mountSave!;
    await write({ ...row, mountSave: { ...rest, next: nextSave(save.since, now) } });
    return why;
  };
  if (!provider && !how) return wait("unreachable");
  let saved = save.saved;
  if (provider && !discard && !kept.ending && run) {
    const was = await settings.get(note) as UnsavedNote | undefined;
    if (was?.edited && !how) return wait("none");
    const left = await leftPaths(settings, runId, "pickup");
    if (left.size || was?.edited) {
      if (was && !was.edited) await settings.replaceIf(note, was, { ...was, edited: true });
      if (!how) return wait("edited");
    } else {
      const max = Math.min(MINUTE, (bounds?.deadline ?? Infinity) - Date.now(), how ? MINUTE : kept.until - now);
      if (max <= 0 || bounds?.signal?.aborted) return wait("not_saved");
      const made = recordedDaemon(provider, kept.id, kept.methods === KEPT_METHODS ? kept.daemon : undefined);
      saved = await within(max, async signal => {
        if (!await stillKept(settings, runId, row) || signal.aborted || gone(await deps.runs.get(runId)) || await locked(settings, row)) return false;
        return await copied(undefined, run, row, made, undefined, { signal, moved() {}, deleted: new Set() }, () => {}) === undefined;
      }, bounds?.signal) || undefined;
      if (!saved && !how) return wait("not_saved");
    }
  }
  const reason = how ?? "saved";
  if (!await write(endingSave({ ...row, mountSave: { ...busy, how: reason, ...(saved && { saved: true }) } }))) return "busy";
  let revoked = save.revoked || (now >= save.since + MOUNT_TTL_MS ? true as const : undefined);
  if (!revoked && deps.revokeMount) {
    revoked = await within(bound, async signal => { await deps.revokeMount!(runId, kept, signal); return true as const; });
    if (revoked && !await write({ ...row, mountSave: { ...row.mountSave!, revoked } })) return "busy";
  }
  let retryRevoke = false;
  if (!revoked) {
    await leaveMountRevoke(settings, runId, { disk: kept.disk!, epoch: kept.epoch, until: now, ...(kept.region && { region: kept.region }) })
      .catch(() => {
        retryRevoke = true;
        deps.log?.(logLine("unsaved_files_revoke_failed", { level: "warn", run: runId }));
      });
  }
  let goneAtHost = !provider ? undefined : save.released ? await within(bound, signal => endedAtProvider(provider, runId, kept, signal)) : false;
  if (provider && goneAtHost === false) {
    const released = await within(bound, signal => provider.release({ id: kept.id, name: kept.name }, "delete",
      { signal, discardUnsaved: true }));
    if (!released?.ok && released?.error.code === "refused") {
      const absent = await within(bound, signal => endedAtProvider(provider, runId, kept, signal));
      goneAtHost = absent === true ? true : "refused";
    } else {
      if (!await write({ ...row, mountSave: { ...row.mountSave!, released: true } })) return "busy";
      goneAtHost = released && !released.ok && (released.error.code === "not_found" || released.error.code === "gone")
        || await within(bound, signal => endedAtProvider(provider, runId, kept, signal));
    }
  }
  if (goneAtHost !== true) {
    if (!revoked || !hasDeadline || now < save.deadline! + 5 * MINUTE)
      return wait(goneAtHost === "refused" ? "refused" : "unconfirmed");
    saved = undefined;
  }
  if (retryRevoke) return wait("revoke_pending");
  if (saved && over(run)) await deps.runs.folderSavedAfterEnd?.({ runId, epoch: run.epoch - 1 },
    { words: "The run's folder is saved.", computer: kept.id, at: Date.now(), parked: run.state === "parked" });
  const { ending, ...rest } = row;
  if (!await write({ ...rest, mountSave: { ...rest.mountSave!, saved }, ended: true })) return "busy";
  deps.log?.(logLine("unsaved_files_keep_over", { run: runId, provider: kept.provider, how: goneAtHost === true ? reason : "not_confirmed",
    seconds: Math.max(0, Math.round((now - save.since + (Date.now() - began)) / 1000)), ...(save.overlap && { overlap: "yes" }), ...(!revoked && { key_left: "yes" }) }));
  await deps.deleted?.(kept.provider, kept.id);
  await dropUnsaved(settings, runId, note, kept);
  return goneAtHost !== true ? "not_confirmed" : saved ? "saved" : "ended";
}
