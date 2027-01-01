// A run's `team` (runteam/1): how many workers it started, how many of them its person alone can move on while none is at
// work, or whose worker it is, so that a page tells a run that leads from one that works alone, one that rests from one
// that needs its person, and a worker from a run whose labels only say so.
import type { Store } from "./store/index.js";
import { onlyWaiting, type Workers } from "./team-workers.js";
import { startRowId, WORKER_LABEL } from "./team.js";
import { STARTED_BY } from "./wake-run.js";

export type TeamShown = { readonly team: { readonly workers?: number; readonly waiting?: number; readonly lead?: string; readonly name?: string } };
/** `team` of each of `runs` that leads workers or is one, by run id: read once for them all, beside their listings, which no
 *  worker's start builds again. A worker is of its lead's workspace, so whoever may read the one may read the other. */
export async function teamsOf(store: Workers, runs: readonly Record<string, unknown>[]): Promise<Map<string, TeamShown>> {
  const ids = runs.map((run) => String(run.run_id));
  const starts = runs.flatMap((run) => {
    const { [STARTED_BY]: lead, [WORKER_LABEL]: name } = (run.labels ?? {}) as Record<string, string>;
    return lead === undefined || name === undefined ? [] : [startRowId(lead, name)];
  });
  const [led, leads] = await Promise.all([store.triggers.workersOf(ids), store.triggers.leadsOf(ids, starts)]);
  const missionLeads = new Set(runs.filter((run) => run.mission != null).map((run) => String(run.run_id)));
  // A lead at work goes on by itself. Of the others only one with a worker that may wait is read, by the rule that wakes it.
  const resting = runs.filter((run) => led.has(String(run.run_id)) && run.status !== "working" && run.status !== "queued").map((run) => String(run.run_id));
  const waiting = new Map(await Promise.all([...(await store.triggers.mayWait(resting))].map(async (id) => [id, await onlyWaiting(store, id, Date.now()).then((all) => all.length, () => 0)] as const)));
  return new Map([...new Set([...led.keys(), ...leads.keys(), ...missionLeads])].map((id) => [id, { team: { ...(led.has(id) ? { workers: led.get(id)! } : missionLeads.has(id) ? { workers: 0 } : {}), ...(waiting.get(id) ? { waiting: waiting.get(id)! } : {}), ...leads.get(id) } }]));
}
