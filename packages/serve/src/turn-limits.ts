import { invalid } from "./errors.js";
import { runLimitsOf, type RunLimits } from "./run-limits.js";
import { TURN_GUARD_MICROS } from "./turn-budget.js";
import type { Json } from "./validate.js";

export const GUARD_USD = TURN_GUARD_MICROS / 1e6;

export function checkTurnAmount(value: number | undefined, field: string, maximum = GUARD_USD): void {
  if (value === undefined) return;
  const micros = Math.round(value * 1e6);
  if (micros <= 0 || micros / 1e6 !== value || value > maximum) {
    throw invalid([{ field, reason: "invalid", message: `Send a positive whole number of micros no greater than ${Math.round(maximum * 1e6)}.` }]);
  }
}

export function splitCap(split: RunLimits): number {
  let total = 0;
  for (const usd of [split.timeUsd, split.otherUsd, ...split.allowances.map(one => one.usd)]) {
    if (usd === 0) continue;
    checkTurnAmount(usd, "limits");
    total += Math.round(usd * 1e6);
  }
  return total / 1e6;
}

/** A definition is a ceiling even when the launch supplies its own cap.
 * Split budgets must describe an amount the run can actually spend. */
export function turnLaunchCap(body: Json, definition: number | undefined): number | undefined {
  const split = runLimitsOf(body.limits);
  const sum = split && splitCap(split);
  const cap = typeof body.max_cost_usd === "number" ? body.max_cost_usd : sum;
  checkTurnAmount(definition, "definition.max_cost_usd");
  checkTurnAmount(cap, "max_cost_usd");
  checkTurnAmount(sum, "limits", definition);
  if (typeof body.ceiling_usd === "number") checkTurnAmount(body.ceiling_usd, "ceiling_usd", definition);
  return definition === undefined ? cap : Math.min(definition, cap ?? definition);
}

/** Keep the public pending view in dollars. Only the pinned host read also
 * reports the amounts the host can pass back in a turn command. */
export function privateBudget(value: unknown) {
  const pending = value as import("./run-view.js").Pending;
  if (pending?.kind !== "budget") return {};
  if (!pending.limit) return { pending };
  const { cap_usd, spent_usd, suggested_cap_usd, limit } = pending;
  return { pending: {
    ...pending,
    cap_micros: Math.round(cap_usd * 1e6),
    ...(spent_usd !== undefined && { spent_micros: Math.round(spent_usd * 1e6) }),
    ...(limit === "user" && suggested_cap_usd !== undefined && { suggested_cap_micros: Math.round(suggested_cap_usd * 1e6) }),
  } };
}
