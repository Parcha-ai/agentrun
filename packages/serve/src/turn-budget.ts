import { channel, turnRate, type Rate } from "./turn-rates.js";
import { ApiError } from "./errors.js";
import { rateOfLimits, type RunLimits } from "./run-limits.js";
import { type PinnedUsageCut, UsageCutUnavailable } from "./store/usage-snapshots.js";

export const TURN_GUARD_MICROS = 1_000_000_000;

export function staleTurn(): ApiError {
  return new ApiError("not_continuable", "Read the run again before starting another turn.", { details: { reason: "stale_turn" } });
}

export function usageUnavailable(): ApiError {
  return new ApiError("unavailable", "The run's usage is not ready. Retry with the same key.");
}

/** Amounts in the snapshot are cumulative. A correction to an earlier turn still
 * counts against the run cap. Only the active turn draws on this turn's guard.
 * `absorbed`: providers the host pays itself, whose lines count toward neither (the runner's own read, readClaimBudget). */
export function ratedTurn(cut: PinnedUsageCut, limits: RunLimits | undefined, absorbed?: ReadonlySet<string>) {
  const rate: Rate | undefined = cut.turnBudgetV1 ? turnRate(cut.turnRates, cut.runId) : rateOfLimits(limits);
  // Keep the decimal rate as written until the entire amount is rated. For
  // example, ceil(100 * 1.1) in binary floating point would charge 111.
  let spent = 0n, held = 0n, earlier = 0n, earlierHeld = 0n, scale = 1n;
  const rates = new Map<number, { numerator: bigint; denominator: bigint }>();
  function ratio(value: number) {
    const known = rates.get(value);
    if (known) return known;
    const [mantissa, exponent = "0"] = String(value).split("e");
    const [whole, fraction = ""] = mantissa!.split(".");
    const power = Number(exponent) - fraction.length;
    const numerator = BigInt(whole + fraction) * 10n ** BigInt(Math.max(0, power));
    const denominator = 10n ** BigInt(Math.max(0, -power));
    if (denominator > scale) {
      const by = denominator / scale;
      spent *= by;
      held *= by;
      earlier *= by;
      earlierHeld *= by;
      scale = denominator;
    }
    rates.set(value, { numerator, denominator });
    return { numerator, denominator };
  }
  function add(turn: string, charger: string | null, amount: number | null, pending: boolean, meter: Parameters<typeof channel>[0]) {
    if (!turn || amount === null || !Number.isSafeInteger(amount) || amount < 0) throw new UsageCutUnavailable(cut.runId);
    const { numerator, denominator } = ratio(rate?.(charger ?? undefined, channel(meter)) ?? 1);
    const rated = BigInt(amount) * numerator * (scale / denominator);
    if (turn !== cut.turnId) {
      if (pending) earlierHeld += rated;
      else earlier += rated;
    } else if (pending) held += rated;
    else spent += rated;
  }
  for (const line of cut.lines) {
    if (!line.billable || line.absorbed) continue;
    const charger = line.charged_by ?? line.provider;
    if (charger && absorbed?.has(charger)) continue;
    // An on-key tool still draws on the cap once. Its gateway attribution
    // affects settlement only.
    add(line.turnId, line.charged_by ?? line.provider, line.providerMicros, false, line.meter);
  }
  for (const one of cut.unmatched) {
    // A pending call of an absorbed provider holds none of the room either.
    const charger = one.charged_by ?? one.provider;
    if (charger && absorbed?.has(charger)) continue;
    add(one.turnId, charger, one.reservedProviderMicros, true, one.meter);
  }
  if (cut.reservations) {
    // Zero when the projection bridged only an absorbed model request (run-usage.ts boundedJournal), which holds nothing.
    const { reserved } = cut.reservations;
    if (!Number.isSafeInteger(reserved) || reserved < 0) throw new UsageCutUnavailable(cut.runId);
    held += BigInt(reserved) * scale;
  }
  const ceiling = (amount: bigint) => Number((amount + scale - 1n) / scale);
  const runMicros = ceiling(earlier + earlierHeld + spent + held);
  if (!Number.isSafeInteger(runMicros)) throw new UsageCutUnavailable(cut.runId);
  return {
    runMicros, turnMicros: ceiling(spent + held), spentMicros: ceiling(spent),
    earlierMicros: Number(earlier / scale), earlierHeldMicros: ceiling(earlierHeld),
  };
}

export function turnBudget(cut: PinnedUsageCut, capUsd: number | undefined, limits: RunLimits | undefined) {
  const { runMicros, turnMicros, spentMicros } = ratedTurn(cut, limits);
  return {
    host_scope: cut.hostScope,
    turn_budget: {
      turn_id: cut.turnId,
      baseline_sequence: cut.baselineSequence,
      usage_sequence: cut.sequence,
      turn_spent_micros: cut.reservations ? null : spentMicros,
      guard_remaining_micros: cut.complete ? Math.max(0, TURN_GUARD_MICROS - turnMicros) : 0,
      cap_remaining_micros: capUsd === undefined ? null : cut.complete ? Math.max(0, Math.round(capUsd * 1e6) - runMicros) : 0,
    },
  };
}
