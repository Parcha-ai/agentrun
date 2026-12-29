// Whether a run holds where a person is: it was given it (device-kinds `stays`), or a run of its team was. A lead hands
// its workers what it knows and reads what they answer, so what one was given all of them hold.
import { holdsWhatStays } from "./device-kinds/index.js";
import { workerOf } from "./team-proof.js";
import { type Workers, workersOf } from "./team-workers.js";

/** Such a run is not exported, and nothing is learned from it. */
export async function holdsPlace(store: Workers, runId: string): Promise<boolean> {
  let top = runId;
  const seen = new Set<string>();
  while (!seen.has(top)) {
    seen.add(top);
    if (holdsWhatStays(await store.commands(top, 0))) return true;
    top = (await workerOf(store, top, (await store.runs.get(top))?.labels ?? {}))?.lead ?? top;
  }
  const next = [top];
  const down = new Set(next);
  for (let lead = next.pop(); lead !== undefined; lead = next.pop()) {
    for (const { run } of (await workersOf(store, lead)).values()) {
      if (!run || down.has(run.id)) continue;
      if (!seen.has(run.id) && holdsWhatStays(await store.commands(run.id, 0))) return true;
      down.add(run.id);
      next.push(run.id);
    }
  }
  return false;
}
