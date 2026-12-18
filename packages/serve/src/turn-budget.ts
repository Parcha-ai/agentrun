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
 * The figures count every line (gross: the guard's). `billable` leaves out what the
 * sampling server absorbs (a line it marked, an exposure charged by a provider in its
 * set): the run cap's figures. With no such line the two are the same. */
export function ratedTurn(cut: PinnedUsageCut, limits: RunLimits | undefined) {
  const rate: Rate | undefined = cut.turnBudgetV1 ? turnRate(cut.turnRates, cut.runId) : rateOfLimits(limits);
  // Keep the decimal rate as written until the entire amount is rated. For
  // example, ceil(100 * 1.1) in binary floating point would charge 111.
  type Sums = { spent: bigint; held: bigint; earlier: bigint; earlierHeld: bigint };
  const gross: Sums = { spent: 0n, held: 0n, earlier: 0n, earlierHeld: 0n };
  const bill: Sums = { spent: 0n, held: 0n, earlier: 0n, earlierHeld: 0n };
  let scale = 1n;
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
      for (const sums of [gross, bill]) {
        sums.spent *= by;
        sums.held *= by;
        sums.earlier *= by;
        sums.earlierHeld *= by;
      }
      scale = denominator;
    }
    rates.set(value, { numerator, denominator });
    return { numerator, denominator };
  }
  function add(turn: string, charger: string | null, amount: number | null, pending: boolean, meter: Parameters<typeof channel>[0], absorbed: boolean) {
    if (!turn || amount === null || !Number.isSafeInteger(amount) || amount < 0) throw new UsageCutUnavailable(cut.runId);
    const { numerator, denominator } = ratio(rate?.(charger ?? undefined, channel(meter)) ?? 1);
    const rated = BigInt(amount) * numerator * (scale / denominator);
    for (const sums of absorbed ? [gross] : [gross, bill]) {
      if (turn !== cut.turnId) {
        if (pending) sums.earlierHeld += rated;
        else sums.earlier += rated;
      } else if (pending) sums.held += rated;
      else sums.spent += rated;
    }
  }
  const absorbedBy = new Set(cut.absorbedProviders ?? []);
  for (const line of cut.lines) {
    if (!line.billable || line.absorbed) continue;
    // An on-key tool still draws on the cap once. Its gateway attribution
    // affects settlement only.
    add(line.turnId, line.charged_by ?? line.provider, line.providerMicros, false, line.meter, line.hostAbsorbed === true);
  }
  for (const one of cut.unmatched) {
    const charger = one.charged_by ?? one.provider;
    // A pending model request's deployment is its gateway's pick, known only from its answer: until then its hold is the
    // cap's, whatever provider it names. A paid call's names its charger.
    add(one.turnId, charger, one.reservedProviderMicros, true, one.meter, one.meter !== "tokens" && charger !== null && absorbedBy.has(charger));
  }
  if (cut.reservations) {
    const { reserved } = cut.reservations;
    if (!Number.isSafeInteger(reserved) || reserved <= 0) throw new UsageCutUnavailable(cut.runId);
    // A kept reservation names no provider here: the cap holds it as the guard does.
    gross.held += BigInt(reserved) * scale;
    bill.held += BigInt(reserved) * scale;
  }
  const ceiling = (amount: bigint) => Number((amount + scale - 1n) / scale);
  const figures = (sums: Sums) => {
    const runMicros = ceiling(sums.earlier + sums.earlierHeld + sums.spent + sums.held);
    if (!Number.isSafeInteger(runMicros)) throw new UsageCutUnavailable(cut.runId);
    return {
      runMicros, turnMicros: ceiling(sums.spent + sums.held), spentMicros: ceiling(sums.spent),
      earlierMicros: Number(sums.earlier / scale), earlierHeldMicros: ceiling(sums.earlierHeld),
    };
  };
  return { ...figures(gross), billable: figures(bill) };
}

export function turnBudget(cut: PinnedUsageCut, capUsd: number | undefined, limits: RunLimits | undefined) {
  const { turnMicros, spentMicros, billable } = ratedTurn(cut, limits);
  return {
    host_scope: cut.hostScope,
    turn_budget: {
      turn_id: cut.turnId,
      baseline_sequence: cut.baselineSequence,
      usage_sequence: cut.sequence,
      turn_spent_micros: cut.reservations ? null : spentMicros,
      guard_remaining_micros: cut.complete ? Math.max(0, TURN_GUARD_MICROS - turnMicros) : 0,
      cap_remaining_micros: capUsd === undefined ? null : cut.complete ? Math.max(0, Math.round(capUsd * 1e6) - billable.runMicros) : 0,
    },
  };
}
