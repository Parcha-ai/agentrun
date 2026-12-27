// A run's `wake` (runwake/1): the next wake a completed run set on itself, so a reader tells a run that sleeps from one
// that is done. Read from the triggers at each answer, never kept with the run's view or its listing: a wake is set,
// removed or spent with no change of the run.
import type { Json } from "./validate.js";
import type { RunCut } from "./run-cut.js";
import { redacted } from "./key-refusal.js";
import { wakeOf } from "./run-wakes.js";
import type { Store } from "./store/index.js";

export type NextWake = { trigger_id: string; why: string; /** When it comes; null for one that waits on an event. */ at: string | null };
/** What a wake's reason reads as while this server can't read back what to cut from it. */
const WHY_WITHHELD = "Its reason is withheld: this server can't read back a sign-in the run was handed.";

/** The reason of a wake of run `runId` as any read shows it: cut as everything served of that run is, or withheld while
 *  what to cut can't be read back. Never a refusal: one wake that can't be read hides no other. */
export async function shownReason(reason: string, runId: string, cut: ((runId: string) => Promise<RunCut>) | undefined): Promise<string> {
  const read = await cut?.(runId).catch(() => "unreadable" as const);
  return read === undefined || read === "unreadable" ? WHY_WITHHELD : redacted(reason, read.values);
}

type Shown = { readonly run_id?: unknown; readonly agent_id?: unknown; readonly status?: unknown; readonly archived_at?: unknown };
/** `wake` of each of `runs` that is completed and has one still to come, by run id: the soonest by time, else one that waits
 *  on an event. One whose time has come and that has not reached the run yet counts, at that time. */
export async function nextWakes(store: Pick<Store, "triggers">, runs: readonly Json[], cut: (runId: string) => Promise<RunCut>): Promise<Map<string, NextWake>> {
  const asleep = new Map((runs as readonly Shown[]).filter((run) => run.status === "completed" && !run.archived_at).map((run) => [String(run.run_id), String(run.agent_id)]));
  const next = new Map<string, NextWake>();
  if (asleep.size === 0) return next;
  const agents = [...new Set(asleep.values())];
  const rows = (agents.length === 1 ? await store.triggers.list(agents[0]!) : await store.triggers.all())
    .filter((row) => row.disabled === null && wakeOf(row.target) && asleep.has((row.target as { run_id: string }).run_id));
  if (rows.length === 0) return next;
  const now = Date.now();
  const due = new Map<string, number>();
  for (const firing of await store.triggers.pending()) {
    if (firing.status === "due") due.set(firing.triggerId, Math.min(due.get(firing.triggerId) ?? Infinity, firing.nominalAt));
  }
  const soonest = new Map<string, { id: string; why: string; at: number }>();
  for (const row of rows) {
    const at = due.get(row.id) ?? (row.enabled && Date.parse(wakeOf(row.target)!.until) > now ? (row.nextAt ?? Infinity) : undefined);
    if (at === undefined) continue;
    const runId = (row.target as { run_id: string }).run_id;
    if (!soonest.has(runId) || at < soonest.get(runId)!.at) soonest.set(runId, { id: row.id, why: wakeOf(row.target)!.reason, at });
  }
  for (const [runId, { id, why, at }] of soonest) {
    next.set(runId, { trigger_id: id, why: await shownReason(why, runId, cut), at: at === Infinity ? null : new Date(at).toISOString() });
  }
  return next;
}
