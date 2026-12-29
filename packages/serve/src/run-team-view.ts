// A run's `team` (runteam/1): how many workers it started, or whose worker it is, so that a page tells a run that leads
// from one that works alone, and a worker from a run whose labels only say so.
import type { Store } from "./store/index.js";
import { startRowId, WORKER_LABEL } from "./team.js";
import { teamWakeId } from "./team-workers.js";
import { STARTED_BY } from "./wake-run.js";

export type TeamShown = { readonly team: { readonly workers?: number; readonly lead?: string; readonly name?: string } };
/** `team` of each of `runs` that leads workers or is one, by run id: read once for them all, beside their listings, which no
 *  worker's start builds again. A worker is of its lead's workspace, so whoever may read the one may read the other. */
export async function teamsOf(store: { readonly triggers: Pick<Store["triggers"], "workersOf" | "leadsOf"> }, runs: readonly Record<string, unknown>[]): Promise<Map<string, TeamShown>> {
  const ids = runs.map((run) => String(run.run_id));
  const starts = runs.flatMap((run) => {
    const { [STARTED_BY]: lead, [WORKER_LABEL]: name } = (run.labels ?? {}) as Record<string, string>;
    return lead === undefined || name === undefined ? [] : [startRowId(lead, name)];
  });
  const [led, leads] = await Promise.all([store.triggers.workersOf(ids, ids.map(teamWakeId)), store.triggers.leadsOf(ids, starts)]);
  return new Map([...new Set([...led.keys(), ...leads.keys()])].map((id) => [id, { team: { ...(led.has(id) ? { workers: led.get(id)! } : {}), ...leads.get(id) } }]));
}
