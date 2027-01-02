// Observe a provider's releases at the boundary shared by the claim, its end and the sweeps.
// The answer to a delete alone says nothing about the save (the machine may already have gone).
import { RUN_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL, RUN_ROLE_LABEL, OWNER_LABEL, type ComputerProvider, type ReleaseContext } from "@parcha/agentrun-computer";
import { logLine } from "../print.js";
import { lostNote } from "../runner/final-sync.js";
import { atOnceKey, type RunRow, type Store, type Settings } from "../store/store.js";
import { stderrLog } from "./computer-intervals.js";

type Missing = Parameters<NonNullable<ReleaseContext["onUnsaved"]>>[0];
type ReleaseStore = {
  runs?: Pick<Store["runs"], "get"> & Partial<Pick<Store["runs"], "releaseNote">>;
  settings?: Pick<Settings, "get" | "putIfAbsent" | "removeIf" | "all">;
  computerIntervals?: Store["computerIntervals"];
};
type Owner = { runId: string; startedAt: number; epoch?: number };
type Options = { mountLost?: (id: string) => boolean; log?: ((line: string) => void) | undefined; now?: (() => number) | undefined; deleting?: boolean; bookedUntil?: (provider: string, id: string) => number | undefined };

/** The mark lasts through replacement claims. Reopening clears it in the same transaction. */
export async function releaseMode(store: { settings?: Pick<Settings, "get"> }, run: RunRow): Promise<"delete" | "stopped_at_once" | undefined> {
  if (run.purgedAt != null || (run.agentId && await store.settings?.get(`agent.purging.${run.agentId}`))) return "delete";
  const mark = await store.settings?.get(atOnceKey(run.id)) as { started?: number; asked?: boolean } | undefined;
  return mark?.started === run.startedAt && mark?.asked === true ? "stopped_at_once" : undefined;
}

const prefix = (owner: Owner, provider: string) => `standing_computer:${owner.runId}:${owner.startedAt}:${provider}:`;
export const standingKey = (owner: Owner, provider: string, id: string) => prefix(owner, provider) + id;
type Standing = Owner & { provider: string; since: number; id: string; deadline?: number; mountLost?: true };

/** Only the observer that removes the row logs the duration, across claims and sweeps. */
async function finished(store: ReleaseStore, owner: Owner, provider: string, id: string, at: number, log: (line: string) => void) {
  const key = standingKey(owner, provider, id);
  const row = await store.settings?.get(key) as Standing | undefined;
  if (row && await store.settings?.removeIf(key, row) && !row.mountLost) {
    const until = Math.min(at, row.deadline ?? at);
    log(logLine("unsaved_computer_ended", { run: owner.runId, provider, computer: id, seconds: Math.max(0, Math.round((until - row.since) / 1000)) }));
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
    const result = await provider.release(ref, how, {
      ...context, ...(withoutSave ? { withoutSave: true } : {}), ...(mountLost ? { mountLost: true } : {}),
      onUnsaved(note, deadline) {
        missed = note;
        if (deadline) deadlines.set(ref.id, deadline.getTime());
        context?.onUnsaved?.(note, deadline);
      },
      onSaved() { saved = true; context?.onSaved?.(); },
    });
    if (!result.ok && result.error.left) missed ??= { code: result.error.code, left: true };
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
          { runId, startedAt, provider: entry, id, since, deadline: deadlines.get(id) }) as Standing | undefined;
        if (row && standing) await store.computerIntervals?.ended(entry, id, Math.max(row.startedAt, standing.since));
      } else if (how === "delete" && (result.ok || result.error.code === "gone" || result.error.code === "not_found")) await finished(store, owner, entry, id, at, log);
    } catch { log(`run ${runId}: the time its computer stood for a save could not be recorded`); }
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
