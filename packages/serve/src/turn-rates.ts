/** A private host stamp, independent of user budgets and the model key. */
export type TurnRates = Readonly<Record<string, number>>;
export type Meter = "tokens" | "tools" | "compute" | "browser";
export type Rate = (provider: string | undefined, meter?: Meter) => number;

export class UsageCutUnavailable extends Error {
  constructor(readonly runId: string, readonly reason?: "fal_cost_unknown" | "turn_rates_unavailable") {
    super(reason === "turn_rates_unavailable"
      ? "This run was started without valid turn rates, so it can't run under a turn budget. Start a new run to continue."
      : "The run has no usable usage cut at this revision.");
    this.name = "UsageCutUnavailable";
  }
}

export function turnRatesOf(value: unknown): TurnRates | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (!entries.length || !entries.every(([key, n]) =>
    /^(?:\*|[^*/\s]+(?:\/(?:tokens|tools|compute|browser))?)$/.test(key) &&
    typeof n === "number" && Number.isFinite(n) && n > 0)) return;
  return Object.fromEntries(entries);
}

export function turnRate(value: unknown, runId: string, reserving = false): Rate {
  const card = turnRatesOf(value);
  if (!card) throw new UsageCutUnavailable(runId, "turn_rates_unavailable");
  const highest = Object.values(card).reduce((a, b) => Math.max(a, b));
  const fallback = card["*"] ?? highest;
  return (provider, meter) => {
    // An unnamed reservation can later be attributed to any vendor.
    if (!provider) return reserving ? highest : fallback;
    const key = provider + "/" + meter;
    if (meter && Object.hasOwn(card, key)) return card[key]!;
    return !provider.includes("/") && Object.hasOwn(card, provider) ? card[provider]! : fallback;
  };
}

export function channel(meter: "tokens" | "tools" | "compute_time" | "browser_time"): Meter {
  return meter === "compute_time" ? "compute" : meter === "browser_time" ? "browser" : meter;
}
