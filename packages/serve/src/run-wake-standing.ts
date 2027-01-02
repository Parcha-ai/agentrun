// Shared by the runs list and agent standing. A wake can change without moving its run's listing.
import { lastOf, wakeOf } from "./run-wakes.js";
import type { FiringRow, Store, TriggerRow } from "./store/store.js";

/** Whether the wake `row` has a time or an event to come, or one that came and is not told yet (`due`). */
export const stands = (row: TriggerRow, due: boolean): boolean => row.disabled === null && (due || (row.enabled && lastOf(wakeOf(row.target)!) > Date.now()));
export const runOf = (row: TriggerRow) => (row.target as { run_id: string }).run_id;

// Still to come too: one a launch hook's host took and has not brought to the run yet.
export async function dueWakes(store: Pick<Store, "triggers">, row?: TriggerRow) {
  const [pending, atHost] = await Promise.all([store.triggers.pending(row?.id), store.triggers.wakesAtHost(row && runOf(row))]);
  return [...pending.filter((firing) => firing.status === "due"), ...atHost];
}

/** Whether a wake is still to come, those that came due and are not told yet (`waiting`) among them. */
export function toCome(waiting: readonly FiringRow[]): (row: TriggerRow) => boolean {
  const due = new Set(waiting.map((firing) => firing.triggerId));
  return (row) => row.disabled === null && (row.enabled || due.has(row.id));
}

/** Only a wake still to come can open a stopped turn. */
export async function opensTurn(store: Pick<Store, "triggers">, row: TriggerRow, comes: (row: TriggerRow) => boolean) {
  return comes(row) && await store.triggers.opensEnd(row.id, runOf(row));
}

/** Agent standing needs only the runs with a next wake, without the reasons or missed wake histories. */
export async function wakingStops(store: Pick<Store, "triggers">, stops: ReadonlyMap<string, string>): Promise<Set<string>> {
  const waking = new Set<string>();
  if (!stops.size) return waking;
  const agents = [...new Set(stops.values())];
  const wakes = (await store.triggers.ofAgents(agents)).filter((row) => {
    const wake = wakeOf(row.target);
    return wake && !wake.goal && stops.has(runOf(row));
  });
  await Promise.all(wakes.map(async (row) => {
    // A live wake already stands. A spent one can still have a firing on its way to this run.
    if (row.disabled !== null) return;
    const due = stands(row, false) ? [] : await dueWakes(store, row);
    if (!stands(row, due.some((firing) => firing.triggerId === row.id))) return;
    if (await opensTurn(store, row, toCome(due))) waking.add(runOf(row));
  }));
  return waking;
}
