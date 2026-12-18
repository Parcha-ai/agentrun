import { checkRaise, parkOf, type CapRefused } from "@parcha/agentrun-kernel/kernel/cap";
import type { Store } from "../store/store.js";
import type { RunLaunch } from "../run-launch.js";
import { GUARD_USD } from "../turn-limits.js";
import { held } from "./held.js";

export function turnAdmission(launch: RunLaunch | undefined, store: Pick<Store, "runs">, claim: { runId: string; epoch?: number }) {
  if (!launch?.features?.turn_budget_v1) return {};
  return { turnBudget: () => {
    const host = held();
    if (host) return host.turnBudget();
    if (claim.epoch === undefined) throw new Error("Missing turn claim.");
    return store.runs.turnBudget({ runId: claim.runId, epoch: claim.epoch });
  } };
}

/** The words a step gets when it doesn't fit what its run may still spend and no raise can lift that: the turn's guard
 *  (a run with no cap of its own), or a cap already at its definition's ceiling. They name no raise. */
export const BUDGET_EXHAUSTED = "This step exceeds the available budget.";

/** Supply the park rule without inventing an explicit cap. Recheck the
 * immutable definition when applying a command on a later claim. */
export function turnPolicy(launch: RunLaunch, revision: unknown): {
  capUsd: number;
  checkRaise: typeof checkRaise;
  park(refusal: { message: string; forGood: boolean; figures?: unknown }, cap: number): ReturnType<typeof parkOf>;
} {
  const limit = launch.maxCostUsd === undefined ? "guard" : "user";
  const ceiling = Math.min(GUARD_USD, (revision as { maxCostUsd?: number }).maxCostUsd ?? GUARD_USD);
  return {
    capUsd: launch.maxCostUsd ?? GUARD_USD,
    checkRaise(state, usd) {
      if (limit === "guard" || usd > ceiling || Math.round(usd * 1e6) / 1e6 !== usd) return { refused: "The run cannot raise this limit." };
      return checkRaise(state, usd);
    },
    park(refusal, cap) {
      const result = parkOf(refusal as CapRefused, cap);
      if (result.outcome === "failed") return result;
      const pending = { ...result.pending, limit, ceiling };
      const fixed = limit === "guard" || pending.least_cap_usd > ceiling || cap >= ceiling;
      return { ...result, pending, words: fixed ? BUDGET_EXHAUSTED : result.words };
    },
  };
}
