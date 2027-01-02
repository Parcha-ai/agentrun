// Which runs somebody outside the workspace reaches. Such a run is never given the whole disk (run-places.ts Mounts),
// which holds every agent's folder: runs-over-store.ts asks this where a start would give it, and triggers.ts and
// runner/wake-rows.ts where a wake or a message would reach a run that has it.
import { readLaunchBody, type RunLaunch } from "../run-launch.js";
import { type Store, StoreLaunchMissing, type TriggerRow } from "../store/store.js";
import { teamWakeId } from "../team-workers.js";

/** The one trigger source only the workspace fires: its clock. Any other counts as one somebody outside the workspace may
 *  reach, a run's end and a source added later too. */
const INSIDE_SOURCES: ReadonlySet<unknown> = new Set(["schedule"]);

/** Whether `row` is a lead's wake for its workers' news: the server writes it (ensureTeamWake), under an id it makes from
 *  the lead's run, which nobody chooses. */
const isTeamWake = ({ id, target }: Pick<TriggerRow, "id" | "target">): boolean => {
  const to = target as { readonly kind?: unknown; readonly run_id?: unknown } | null;
  return to?.kind === "message_run" && typeof to.run_id === "string" && id === teamWakeId(to.run_id);
};

/** Whether somebody outside the workspace can start this run, or wake it later: such a run is never given the whole
 *  disk. `triggers`: every one of its agent's, on or off, whatever it does. */
export function openToOutsiders(launch: Pick<RunLaunch, "trigger" | "hostScope">, triggers: readonly Pick<TriggerRow, "id" | "source" | "target">[]): boolean {
  // A host's own caller may be a stranger to the workspace, which this server can't tell.
  if (launch.hostScope) return true;
  // The trigger that started it is gone: what it was can't be told.
  if (launch.trigger && !triggers.some((row) => row.id === launch.trigger!.id)) return true;
  // One outside source opens every run of the agent: they all write the folder this run reads.
  return triggers.some((row) => !INSIDE_SOURCES.has((row.source as { readonly kind?: unknown } | null)?.kind) && !isTeamWake(row));
}

/** How many times a claim reads its agent's triggers, and the pause between reads. */
const TRIGGER_READS = 3;
const TRIGGER_PAUSE_MS = 100;

/** openToOutsiders as a claim asks it, before it starts or uses a computer for a run that has the whole disk: the turn's
 *  computer mounts the agent's folder alone where the answer is yes, or where the triggers can't be read, each read that
 *  fails made again first. */
export async function reachedNow(store: { readonly triggers: Pick<Store["triggers"], "list"> }, agentId: string, launch: Pick<RunLaunch, "trigger" | "hostScope">): Promise<boolean> {
  for (let read = 1; ; read += 1) {
    try {
      return openToOutsiders(launch, await store.triggers.list(agentId));
    } catch {
      if (read >= TRIGGER_READS) return true;
      await new Promise((resolve) => setTimeout(resolve, TRIGGER_PAUSE_MS));
    }
  }
}

/** Whether run `runId` has the workspace's whole disk: its launch says so. A launch the store can't give just now is
 *  thrown, never read as a no. */
export async function hasWholeDisk(store: Pick<Store, "runs">, runId: string): Promise<boolean> {
  const row = await store.runs.launch(runId).catch((error: unknown) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  return row !== undefined && readLaunchBody(row.body)?.oneFileSystem === "workspace";
}
