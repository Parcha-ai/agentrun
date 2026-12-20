// Whether a host-scoped start can be held to a turn budget now. The turn switch (AGENTRUN_TURN_BUDGET_V1) is the
// operator's intent; this is the readiness the switch alone never gives (start-switches.ts runFeatures). A turn's usage
// cut is complete only with every source's evidence (store/usage-snapshots.ts): tools and gateway come from the
// operator's usage adapters, and compute and browser time are measured only for a live_usage_v1 launch
// (usage-sampler.ts). The runner holds each step to the pin, so every live runner must be a release that knows it.
// Read at each start and each capabilities read, never kept: a runner of an earlier release that comes up makes the
// next start wait.

import { ApiError } from "./errors.js";
import type { RunFeatures } from "./run-launch.js";
import { type BesideRunner, knowsTurnBudget, RUNNER_VERSION, TURN_BUDGET_FLOOR } from "./runner/presence.js";
import { RUNNER_STALE_MS, type Runners } from "./store/store.js";

/** What a ready host-scoped start pins: a turn budget needs live usage, so the two go together. */
export const TURN_FEATURES = { live_usage_v1: true, turn_budget_v1: true } as const satisfies RunFeatures;

export type ScopedReadiness = {
  /** The operator's usage adapters run (ServeOptions.usageAdapters, on a server that is not a share host). */
  readonly coverage: boolean;
  readonly switches: { readonly live_usage_v1: boolean; readonly turn_budget_v1: boolean };
  readonly runners: Pick<Runners, "live">;
  /** The runner in the server's own process: at the server's build it knows what its server knows. */
  readonly beside?: () => BesideRunner | undefined;
  readonly build?: string;
};

/** Why a host-scoped start can't be held to a turn budget now, in words; undefined when it can. */
export async function turnBudgetUnready(ready: ScopedReadiness): Promise<string | undefined> {
  if (!ready.switches.live_usage_v1) return "Turn budgets need live usage, and this server was started without it (AGENTRUN_LIVE_USAGE_V1).";
  if (!ready.coverage) return "Turn budgets need the operator's usage adapters, and none are running on this server.";
  const build = ready.build ?? RUNNER_VERSION;
  const beside = ready.beside?.();
  const live = await ready.runners.live(RUNNER_STALE_MS);
  if (!live.some((row) => row.refused === null)) return "No runner that claims runs is there to hold a turn budget.";
  const own = (row: (typeof live)[number]) => beside !== undefined && row.version === build && row.runner === beside.runner && row.incarnation === beside.incarnation;
  const earlier = live.filter((row) => !knowsTurnBudget(row.version, build) && !own(row));
  if (earlier.length === 0) return undefined;
  const which = earlier.map((row) => `${row.runner} at ${row.version || "no version"}`).join(", ");
  return `A runner of an earlier release is there (${which}), and it doesn't hold turn budgets (a release ${TURN_BUDGET_FLOOR} or later does).`;
}

/** The features a host-scoped start pins, read at the start: both, or 503 and nothing started. Undefined with the turn
 *  switch off, so a start reads nothing here and stays as it was. */
export function scopedRunFeatures(ready: ScopedReadiness): (() => Promise<RunFeatures>) | undefined {
  if (!ready.switches.turn_budget_v1) return undefined;
  return async () => {
    const why = await turnBudgetUnready(ready);
    if (why !== undefined) throw new ApiError("unavailable", `${why} Nothing was started; retry once it is ready.`, { details: { reason: "turn_budget_not_ready" } });
    return TURN_FEATURES;
  };
}
