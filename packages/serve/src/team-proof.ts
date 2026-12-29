// What proves a run is a worker. A module of its own: the stop, the tool, the wake tool and the engine all ask.
import type { Store } from "./store/index.js";
import { startRowId, teamOf, WORKER_LABEL } from "./team.js";
import { STARTED_BY } from "./wake-run.js";

/** What tells a worker from a run that only carries a worker's labels. */
export type WorkerStore = { readonly runs: Pick<Store["runs"], "get" | "workspace">; readonly triggers: Pick<Store["triggers"], "get" | "firings">; readonly runOfOrigin: Store["runOfOrigin"] };
export type Labels = Readonly<Record<string, string>> | undefined;

/** Whose worker run `runId` is, or undefined. Its labels name a start row; the row this server wrote for that lead and
 *  name, having started this very run in the lead's workspace, is the proof. A label a caller wrote proves nothing. */
export async function workerOf(store: WorkerStore, runId: string, labels: Labels): Promise<{ lead: string; name: string } | undefined> {
  const lead = labels?.[STARTED_BY];
  const name = labels?.[WORKER_LABEL];
  if (lead === undefined || name === undefined) return undefined;
  const row = await store.triggers.get(startRowId(lead, name));
  const team = row && teamOf(row.target);
  if (!row || team?.lead !== lead || team.name !== name || (row.target as { kind?: unknown }).kind !== "start_run") return undefined;
  let started = false;
  for (const firing of await store.triggers.firings(row.id)) started ||= (await store.runOfOrigin(firing.key))?.runId === runId;
  if (!started || (await store.runs.workspace(runId)) !== (await store.runs.workspace(lead))) return undefined;
  return { lead, name };
}
