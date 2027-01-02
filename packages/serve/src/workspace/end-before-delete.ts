// A run deleted by itself whose computer mounts the disk: one try to save, with the time limit a save has, then the
// computer is ended and read back as ended, and only then may the run's own folder be removed. Where the run goes with
// its agent, its workspace or an account this is not asked, and one stopped at once before is ended without the try.
import { type ComputerProvider, type ComputerInfo, OWNER_LABEL, RUN_LABEL, RUN_ROLE_LABEL, RUN_SERVER_LABEL } from "@parcha/agentrun-computer";
import { ApiError } from "../errors.js";
import type { RunRow, Store } from "../store/index.js";
import { readKept } from "./computer-kept.js";
import { type Lost, LOST_PREFIX } from "./lost-computers.js";
import { mountRevokesDue } from "./mount-revoke-left.js";
import { releaseMode } from "./release-folder.js";

export interface EndBeforeDeleteDeps {
  readonly store: Pick<Store, "runs" | "settings">;
  /** The provider a run's computer is on, made with this server's keys for one that mounts a shared disk. */
  readonly providerOf: (id: string, region: string | undefined, shared: true) => Promise<ComputerProvider | undefined>;
  readonly server: () => Promise<string>;
  /** The time limit the one save has. */
  readonly saveMs: number;
  /** Now on the store's clock. */
  readonly now: () => Promise<number>;
}

/** The providers that hold a computer of `runId`'s with the disk mounted, by the rows that name one: kept, standing for
 *  its save, or lost. */
async function holding(settings: Store["settings"], runId: string): Promise<Map<string, string | undefined>> {
  const found = new Map<string, string | undefined>();
  const kept = await readKept(settings, runId);
  if (kept?.sharedMount && !kept.ended) found.set(kept.provider, kept.region);
  for (const { value } of await settings.all({ prefix: `standing_computer:${runId}:` })) {
    const { provider, mounted } = value as { provider?: unknown; mounted?: unknown };
    if (mounted === true && typeof provider === "string" && !found.has(provider)) found.set(provider, undefined);
  }
  for (const { value } of await settings.all({ prefix: LOST_PREFIX })) {
    const lost = value as Lost;
    if (lost.runId === runId && !found.has(lost.provider)) found.set(lost.provider, undefined);
  }
  return found;
}

/** Ends every computer of run `runId` that mounts the disk, saved first. Throws 503 unavailable, the DELETE to be sent
 *  again, while one can't be read back as ended: nothing of the run's folder is touched then. */
export async function endBeforeDelete(deps: EndBeforeDeleteDeps, runId: string, again: string): Promise<void> {
  const run: RunRow | undefined = await deps.store.runs.get(runId);
  if (!run || run.purgedAt != null) return;
  const entries = await holding(deps.store.settings, runId);
  if (!entries.size) return;
  const not = (why: string) => new ApiError("unavailable", `The run's computer has not ended (${why}). Nothing of its folder was touched. ${again}`, { retry_after_ms: 5_000 });
  const labels = { [RUN_SERVER_LABEL]: await deps.server(), [RUN_LABEL]: runId };
  const quiet = (await releaseMode(deps.store, run)) === "stopped_at_once";
  for (const [entry, region] of entries) {
    const provider = await deps.providerOf(entry, region, true);
    if (!provider) throw not(`this server can't reach ${entry}`);
    const there = async (): Promise<ComputerInfo[]> => {
      const listed = await provider.list(labels, { signal: AbortSignal.timeout(deps.saveMs), starting: true });
      if (!listed.ok) throw not(listed.error.message);
      // The agent's own computer, and a person's, are not the run's to end.
      return listed.value.filter((one) => !one.owned && !one.labels[OWNER_LABEL] && !one.labels[RUN_ROLE_LABEL] && Object.entries(labels).every(([name, value]) => one.labels[name] === value));
    };
    for (const one of await there()) {
      const saved = !quiet && (await provider.release(one.ref, "delete", { signal: AbortSignal.timeout(deps.saveMs) })).ok;
      if (!saved) await provider.release(one.ref, "delete", { withoutSave: true, signal: AbortSignal.timeout(deps.saveMs) });
    }
    const left = await there();
    if (left.length) throw not(`${left[0]!.ref.name} still answers`);
  }
  // The rows that said one stood for a save or was lost, and the disk user kept for it.
  for (const { key } of await deps.store.settings.all({ prefix: `standing_computer:${runId}:` })) await deps.store.settings.remove(key);
  for (const { key, value } of await deps.store.settings.all({ prefix: LOST_PREFIX })) if ((value as Lost).runId === runId) await deps.store.settings.remove(key);
  await mountRevokesDue(deps.store.settings, runId, await deps.now());
}
