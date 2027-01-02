// Observe a provider's releases at the boundary shared by the claim, its end and the sweeps.
// The answer to a delete alone says nothing about the save (the machine may already have gone).
import { RUN_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL, RUN_ROLE_LABEL, OWNER_LABEL, type ComputerProvider, type ReleaseContext } from "@parcha/agentrun-computer";
import { logLine } from "../print.js";
import { lostNote } from "../runner/final-sync.js";
import { atOnceKey, type RunRow, type Store, type Settings } from "../store/store.js";
import { stderrLog } from "./computer-intervals.js";
import { mountRevokesDue } from "./mount-revoke-left.js";
import { type Lost, LOST_PREFIX, lostKeyOf, NO_ANSWER, noteLost } from "./lost-computers.js";

type Missing = Parameters<NonNullable<ReleaseContext["onUnsaved"]>>[0];
type ReleaseStore = {
  runs?: Pick<Store["runs"], "get"> & Partial<Pick<Store["runs"], "releaseNote">>;
  settings?: Pick<Settings, "get" | "putIfAbsent" | "removeIf" | "replaceIf" | "all">;
  commands?: Store["commands"];
  computerIntervals?: Store["computerIntervals"];
};
type Owner = { runId: string; startedAt: number; epoch?: number };
type Options = { mountLost?: (id: string) => boolean; log?: ((line: string) => void) | undefined; now?: (() => number) | undefined; deleting?: boolean; bookedUntil?: (provider: string, id: string) => number | undefined; /** Its computers have the disk mounted: one whose delete gets no answer is lost (lost-computers.ts). */ mounted?: boolean };

/** The mark lasts through replacement claims. Reopening clears it in the same transaction. */
export async function releaseMode(store: { settings?: Pick<Settings, "get"> }, run: RunRow): Promise<"delete" | "stopped_at_once" | undefined> {
  if (run.purgedAt != null || (run.agentId && await store.settings?.get(`agent.purging.${run.agentId}`))) return "delete";
  const mark = await store.settings?.get(atOnceKey(run.id)) as { started?: number; asked?: boolean } | undefined;
  return mark?.started === run.startedAt && mark?.asked === true ? "stopped_at_once" : undefined;
}

const prefix = (owner: Owner, provider: string) => `standing_computer:${owner.runId}:${owner.startedAt}:${provider}:`;
export const standingKey = (owner: Owner, provider: string, id: string) => prefix(owner, provider) + id;
/** `mounted`: it stands with the disk mounted (the one way a delete is left for a save), which the deletion of its run
 *  ends first (end-before-delete.ts). */
type Standing = Owner & { provider: string; since: number; id: string; deadline?: number; mounted?: true; mountLost?: true };

const ofRun = (runId: string) => `standing_computer:${runId}:`;

/** Until when a computer of run `runId` may still save to the disk, so its disk user stays: one that stands for its save,
 *  until its deadline, or one that is lost and may answer again (but not one whose mount is gone). Undefined where none,
 *  and after a stop at once or for a lost one whose agent is being deleted: the user goes at once then. */
export async function standsUntil(settings: Pick<Settings, "all" | "get">, runId: string, now: number): Promise<number | undefined> {
  if (((await settings.get(atOnceKey(runId))) as { asked?: boolean } | undefined)?.asked === true) return undefined;
  let until: number | undefined;
  for (const { value } of await settings.all({ prefix: ofRun(runId) })) {
    const row = value as Standing;
    // One that lost its mount can save nothing: none that stands, as a lost one whose mount is gone.
    if (row.mountLost) continue;
    const deadline = row.deadline ?? row.since + 86_400_000;
    if (deadline > now && (until === undefined || deadline > until)) until = deadline;
  }
  for (const { value } of await settings.all({ prefix: LOST_PREFIX })) {
    const lost = value as Lost;
    const deadline = lost.since + 86_400_000;
    if (lost.runId !== runId || lost.gone || deadline <= now || (await settings.get(`agent.purging.${lost.agentId}`))) continue;
    if (until === undefined || deadline > until) until = deadline;
  }
  return until;
}

/** Takes a lost computer's row away, read back as ended or standing; and with none left that may still save, the disk
 *  user kept for it goes at the janitor's next pass. */
export async function foundAgain(settings: Pick<Settings, "get" | "removeIf" | "replaceIf" | "all">, key: string, runId: string, now: number): Promise<void> {
  const was = await settings.get(key);
  if (was === undefined) return;
  await settings.removeIf(key, was);
  if ((await standsUntil(settings, runId, now)) === undefined) await mountRevokesDue(settings, runId, now);
}

/** Whether turn of `run` was cancelled: after a cancel a computer's folder has one try to be saved. */
export async function cancelled(store: Pick<ReleaseStore, "commands">, run: RunRow): Promise<boolean> {
  if (run.outcome === "cancelled") return true;
  return (await store.commands?.(run.id, 0))?.some((one) => one.kind === "cancel" && one.refused === null && one.createdAt >= run.startedAt) ?? false;
}

/** Only the observer that removes the row logs the duration, across claims and sweeps. */
async function finished(store: ReleaseStore, owner: Owner, provider: string, id: string, at: number, log: (line: string) => void) {
  const key = standingKey(owner, provider, id);
  const row = await store.settings?.get(key) as Standing | undefined;
  if (row && await store.settings?.removeIf(key, row) && !row.mountLost) {
    const until = Math.min(at, row.deadline ?? at);
    log(logLine("unsaved_computer_ended", { run: owner.runId, provider, computer: id, seconds: Math.max(0, Math.round((until - row.since) / 1000)) }));
    // None stands any longer: the disk user kept for its save goes at the janitor's next pass.
    const settings = store.settings!;
    if ((await standsUntil(settings, owner.runId, at)) === undefined) await mountRevokesDue(settings, owner.runId, at);
  }
}

export function withFolderRelease(provider: ComputerProvider, entry: string, store: ReleaseStore, owner: Owner, options: Options = {}): ComputerProvider {
  const { runId, startedAt } = owner;
  const { log = stderrLog, now = Date.now } = options;
  const failed = () => log(`run ${runId}: the computer's folder save could not be recorded`);
  const deadlines = new Map<string, number>();
  const list: ComputerProvider["list"] = async (labels, context) => {
    const listed = await provider.list(labels, context);
    if (!listed.ok) return listed;
    for (const one of listed.value) if (one.deadline) deadlines.set(one.ref.id, one.deadline.getTime());
    // Only a complete list for this run proves that its earlier machine has gone.
    if (labels?.[RUN_LABEL] === runId && context?.starting && store.settings?.all) {
      try {
        for (const row of await store.settings.all({ prefix: prefix(owner, entry) })) {
          const { id } = row.value as Standing;
          if (!listed.value.some(one => one.ref.id === id)) await finished(store, owner, entry, id, now(), log);
        }
      } catch { failed(); }
    }
    return listed;
  };
  const release: ComputerProvider["release"] = async (ref, how, context) => {
    if (how === "detach") return provider.release(ref, how, context);
    // Bookkeeping never stands in the way of the delete: whatever fails here leaves the run unknown.
    let run: RunRow | undefined;
    try {
      run = await store.runs?.get(runId);
    } catch {
      log(`run ${runId}: it could not be read before its computer was released`);
    }
    const current = run && run.startedAt === startedAt ? run : undefined;
    const mode = options.deleting ? "delete" : current && await releaseMode(store, current).catch(() => undefined);
    const withoutSave = !!mode || !!context?.withoutSave;
    // Keep the decision with this exact machine until deletion is confirmed.
    // A park or end can hand a failed delete to another runner.
    let mountLost = how === "delete" && options.mountLost?.(ref.id);
    if (how === "delete" && store.settings) {
      const key = standingKey(owner, entry, ref.id);
      try {
        if (mountLost) {
          await store.settings.putIfAbsent(key, { runId, startedAt, provider: entry, id: ref.id, since: now(), mountLost: true });
        } else {
          mountLost = (await store.settings.get(key) as Standing | undefined)?.mountLost;
        }
      } catch { failed(); }
    }
    let missed: Missing | undefined;
    let saved = false;
    let result = await provider.release(ref, how, {
      ...context, ...(withoutSave ? { withoutSave: true } : {}), ...(mountLost ? { mountLost: true } : {}),
      onUnsaved(note, deadline) {
        missed = note;
        if (deadline) deadlines.set(ref.id, deadline.getTime());
        context?.onUnsaved?.(note, deadline);
      },
      onSaved() { saved = true; context?.onSaved?.(); },
    });
    if (!result.ok && result.error.left) missed ??= { code: result.error.code, left: true };
    // After a cancel that was the one try: the computer is ended too, and what it did not save is said.
    if (!result.ok && result.error.left && how === "delete" && current && !withoutSave && await cancelled(store, current).catch(() => false)) {
      const ended = await provider.release(ref, how, { ...context, withoutSave: true });
      if (ended.ok) result = ended;
    }
    const at = now();
    const id = ref.id;
    try {
      if (!result.ok && result.error.left && current && !mode && !mountLost) {
        const latest = await store.runs?.get(runId);
        if (!latest || latest.startedAt !== startedAt || await releaseMode(store, latest)) return result;
        const row = (await store.computerIntervals?.forRun(runId))?.find(one => one.provider === entry && one.providerId === id);
        const since = row?.endedAt ?? options.bookedUntil?.(entry, id)
          ?? (row && !row.kept && row.bookedMs > 0 ? row.startedAt + row.bookedMs : current.endedAt ?? at);
        // Keep the reference for cleanup before closing the interval. A retry uses the original settlement.
        const standing = await store.settings?.putIfAbsent(standingKey(owner, entry, id),
          { runId, startedAt, provider: entry, id, since, deadline: deadlines.get(id), mounted: true }) as Standing | undefined;
        if (row && standing) await store.computerIntervals?.ended(entry, id, Math.max(row.startedAt, standing.since));
      } else if (how === "delete" && (result.ok || result.error.code === "gone" || result.error.code === "not_found")) await finished(store, owner, entry, id, at, log);
    } catch { log(`run ${runId}: the time its computer stood for a save could not be recorded`); }
    if (options.mounted && how === "delete" && current && store.settings) {
      const agentId = current.agentId;
      try {
        if (result.ok || result.error.left || result.error.code === "gone" || result.error.code === "not_found") {
          await foundAgain(store.settings, lostKeyOf(agentId, entry, id), runId, at);
        } else if (NO_ANSWER.has(result.error.code)) await noteLost(store.settings, { agentId, runId, startedAt, provider: entry, id, since: at, epoch: owner.epoch ?? (current.runner == null ? current.epoch - 1 : current.epoch) });
      } catch { log(`run ${runId}: its computer that did not answer could not be recorded`); }
    }
    if ((!missed && !saved) || mode === "delete") return result;
    try {
      if (!current || !store.runs?.releaseNote) throw new Error();
      const latest = await store.runs.get(runId);
      if (!latest || latest.startedAt !== startedAt || latest.purgedAt != null) return result;
      if (!withoutSave && await releaseMode(store, latest)) return result;
      const held = latest.runner != null;
      // A late answer is tied to the epoch observed before the call, even if the run has moved on.
      const epoch = owner.epoch ?? (current.runner == null ? current.epoch - 1 : current.epoch);
      const note = missed ? { ...lostNote({ code: missed.code }, entry, 0, String, id), at }
        : { words: "The run's folder is saved.", computer: id, at };
      if (!await store.runs.releaseNote({ runId, epoch }, note, held)) failed();
    } catch { failed(); }
    return result;
  };
  return new Proxy(provider, {
    get(target, key) {
      if (key === "release") return release;
      if (key === "list") return list;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A purge can remove the launch and even the run before the next sweep. The reference
 * alone never authorizes a delete. List under all three labels and check the exact id.
 * For an expired machine this also observes a vendor that ended it on its own. */
export async function sweepStanding(store: ReleaseStore, provider: ComputerProvider, entry: string, readServer: () => Promise<string | undefined>, at: number, signal: AbortSignal, log = stderrLog) {
  for (const { value } of await store.settings?.all({ prefix: "standing_computer:" }) ?? []) {
    const row = value as Standing;
    if (row?.provider !== entry || !row.runId || !row.id || signal.aborted) continue;
    const { runId, startedAt, id } = row;
    const current = await store.runs?.get(runId);
    const deleting = !current || current.startedAt !== startedAt || current.purgedAt != null;
    const immediate = deleting || await releaseMode(store, current);
    if (!immediate && !row.mountLost && (row.deadline === undefined || row.deadline > at)) continue;
    const server = await readServer();
    if (!server) return;
    const labels = { [RUN_SERVER_LABEL]: server, [RUN_LABEL]: runId, [RUN_START_LABEL]: String(startedAt) };
    const watched = withFolderRelease(provider, entry, store, row, { deleting, now: () => at, log });
    const listed = await provider.list(labels, { signal, starting: true });
    if (!listed.ok || signal.aborted) continue;
    const found = listed.value.find(one => one.ref.id === id);
    if (!found) {
      if (row.mountLost || (row.deadline !== undefined && row.deadline <= at)) await finished(store, row, entry, id, at, log);
      continue;
    }
    if (found.owned || found.labels[OWNER_LABEL] || found.labels[RUN_ROLE_LABEL] ||
        !Object.entries(labels).every(([key, value]) => found.labels[key] === value)) continue;
    if (!immediate) continue;
    if (!deleting) {
      const latest = await store.runs?.get(runId);
      if (!latest || latest.startedAt !== startedAt || !await releaseMode(store, latest)) continue;
    }
    await watched.release(found.ref, "delete", { signal });
  }
}
