import { FalCostLost } from "./paid-receipts.js";
import { rateOfLimits } from "../run-limits.js";
import { turnRate, UsageCutUnavailable } from "../turn-rates.js";
import { checkRaise, parkOf, type CapRefused } from "@parcha/agentrun-kernel/kernel/cap";
import type { Claim, Store } from "../store/store.js";
import type { RunLaunch } from "../run-launch.js";
import { GUARD_USD } from "../turn-limits.js";
import { held } from "./held.js";

import type { TurnAsk, TurnReservations } from "./runner-ledger.js";
import type { TurnLedgerReads } from "./learning-end.js";

export function turnAdmission(launch: RunLaunch | undefined, store: Pick<Store, "runs" | "settings" | "commands">, claim: Claim | { runId: string; epoch?: number }) {
  if (!launch?.features?.turn_budget_v1) return {};
  const rateOf = turnRate(launch.turnRates, claim.runId);
  const reserving = turnRate(launch.turnRates, claim.runId, true);
  const read = () => {
    if (claim.epoch === undefined) throw new Error("Missing turn claim.");
    return store.runs.turnBudget({ runId: claim.runId, epoch: claim.epoch });
  };
  if (held()) throw new Error("An isolated runner cannot enforce a protected turn budget.");
  // An in-process claim owns just one ledger across all its sessions.
  let local: Promise<TurnReservations> | undefined;
  const owner = () => local ??= import("./runner-ledger.js").then(({ protectedLedger }) => {
    if (!("until" in claim)) throw new Error("Missing turn claim.");
    return protectedLedger(store, claim, launch);
  });
  const recoverReservation = async (id: string, usd: number | null, servedBy?: string) =>
    (await owner()).settleTurn(id, usd, servedBy, true);
  const amendReservation = async (id: string, usd: number, unpriced?: boolean) => (await owner()).amendSettled(id, usd, unpriced);
  return { rateOf, keyRateOf: rateOfLimits(launch.limits) ?? (() => 1), recoverReservation, amendReservation, turnBudget: async () => {
    const budget = await read().catch(async error => {
      if (error instanceof UsageCutUnavailable && await (await import("./runner-ledger.js"))
          .lostFalReceipt(store, claim.runId).catch(() => false)) throw new FalCostLost();
      throw error;
    });
    const { routedTokenRate } = await import("./runner-ledger.js");
    const routedRate = (provider?: string) => routedTokenRate(reserving, provider);
    const reserve = async (ask: TurnAsk, compiling?: () => boolean) => {
      const ledger = await owner();
      const answer = await ledger.reserveTurn(ask, compiling);
      if ("shared" in answer) return;
      if ("refuse" in answer) return answer;
      return { id: answer.id, settle: (usd: number | null, servedBy?: string, amendable?: boolean) =>
        ledger.settleTurn(answer.id, usd, servedBy, false, amendable) };
    };
    return { ...budget, routedRate, reserve };
  } };
}

/** The turn's own ledger as a learning room reads it in an in-process claim (learning-end.ts roomReadsOf): the one its
 *  admissions and protected tool calls book on (runner-ledger.ts protectedLedger), what it holds open and what it settled
 *  that the turn's cut doesn't count yet. None without the turn budget. A ledger that can't be read throws: no room. */
export function turnLedgerReads(launch: RunLaunch | undefined, store: Pick<Store, "runs" | "settings" | "commands">, claim: Claim | { runId: string; epoch?: number }): TurnLedgerReads | undefined {
  if (!launch?.features?.turn_budget_v1) return undefined;
  const ledger = async () => {
    if (!("until" in claim)) throw new Error("Missing turn claim.");
    const { protectedLedger } = await import("./runner-ledger.js");
    const own = protectedLedger(store, claim, launch);
    if (!own.heldRead || !own.settledSinceCutRead || !own.settledRead) throw new Error("Missing turn ledger reads.");
    return { heldRead: own.heldRead, settledSinceCutRead: own.settledSinceCutRead, settledRead: own.settledRead };
  };
  return {
    heldRead: async () => (await ledger()).heldRead(),
    settledSinceCutRead: async (turn) => (await ledger()).settledSinceCutRead(turn),
    settledRead: async () => (await ledger()).settledRead(),
  };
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
  const limit: "guard" | "user" = launch.maxCostUsd === undefined ? "guard" : "user";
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
