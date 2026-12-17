import type { HostScope } from "./host-scope.js";

export type GpuRoomRequest = {
  /** Recompute net room for this set. Return a strictly newer revision or unavailable. */
  refresh_after_revision?: number;
  host_scope: HostScope; run_id: string; turn_id: string; claim_epoch: number; usage_sequence: number;
  resources: { resource_id: string; generation: number; class: string; provider: string; state: "starting" | "open" }[];
};
export type GpuRoomReading =
  | { status: "ok"; room_revision: number; valid_until: string; available_rated_micros: number;
      rates: { class: string; rated_micros_per_second: string }[];
      other_runs_rated_micros_per_second: string }
  | { status: "unpriced"; classes: string[] }
  | { status: "unavailable" };

type Limits = {
  now: number; observedAt: number; sequence: number; complete: boolean; validUntil: number;
  cap: number | null; guard?: number | null;
  committedStart?: boolean;
  substitutionDeadline?: number;
  previous?: { at: number; revision: number; sequence: number };
};

// Sampling, staleness, host backstop, stop delivery, provider release.
// The final term needs a measured provider p99 before activation.
const WINDOW_SECONDS = 5 + 15 + 15 + 5 + 10;

const micros = (v: number) => Number.isSafeInteger(v) && v >= 0;

export const lambdaH100 = (provider: string, model: string) => provider === "lambda" && model.trim().toLowerCase() === "h100";
export const h100Variants = ["h100", "h100-sxm", "h100-pcie"];

function term(rate: string) {
  if (typeof rate !== "string" || !/^\d+(?:\.\d+)?$/.test(rate)) throw new Error("Invalid GPU rate.");
  const [whole, fraction = ""] = rate.split(".");
  return { amount: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
}

// All possible substitutions must be priced before create. Compare the
// exact decimals, including prices less than one micro per second.
function aliasRate(reading: Extract<GpuRoomReading, { status: "ok" }>) {
  const prices = h100Variants.map(model => {
    const matches = reading.rates.filter(rate => rate.class.trim().toLowerCase() === model);
    if (matches.length !== 1) throw new Error("Missing or ambiguous Lambda GPU price.");
    const price = term(matches[0]!.rated_micros_per_second);
    if (!price.amount) throw new Error("Unpriced Lambda GPU.");
    return price;
  });
  return prices.reduce((a, b) => a.amount * b.scale >= b.amount * a.scale ? a : b);
}

// Align the decimal rates once. Both the alarm and the admission hold
// use the same funded interval, including the release window. A previously
// substituted device can impose an earlier deadline on the combined set.
function funded(observedAt: number, room: number, rates: ReturnType<typeof term>[], other: string, ceiling = Infinity) {
  const terms = [...rates, term(other)];
  if (!micros(observedAt) || !micros(room) || !rates.length || rates.some(t => !t.amount)) {
    throw new Error("Unpriced GPU deadline.");
  }
  const scale = terms.reduce((max, t) => t.scale > max ? t.scale : max, 1n);
  const burn = terms.reduce((sum, t) => sum + t.amount * (scale / t.scale), 0n);
  const seconds = BigInt(room) * scale / burn;
  const at = Math.min(ceiling, Number(BigInt(observedAt) + 1000n * (seconds - BigInt(WINDOW_SECONDS))));
  if (!Number.isSafeInteger(at)) throw new Error("GPU deadline outside clock range.");
  return { at, fundedMs: BigInt(at) - BigInt(observedAt) + BigInt(1000 * WINDOW_SECONDS) };
}

export function gpuDeadline(observedAt: number, room: number, rates: readonly string[], other = "0"): number {
  return funded(observedAt, room, rates.map(term), other).at;
}

type Decision = { action: "allow" | "refuse_step" | "keep" | "release"; at?: number; changed: boolean; holdMicros?: number };

export function gpuDecision(request: GpuRoomRequest, reading: GpuRoomReading, cut: Limits): Decision {
  const start = !cut.committedStart && request.resources.some(r => r.state === "starting");
  const previous = cut.previous;
  const unchanged: Decision = start || !previous ? { action: "refuse_step", changed: false }
    : { action: cut.now >= previous.at ? "release" : "keep", changed: false, at: previous.at };
  if (reading.status !== "ok" || !cut.complete || request.usage_sequence !== cut.sequence ||
      !(cut.observedAt <= cut.now && cut.now < cut.validUntil && cut.now < Date.parse(reading.valid_until)) ||
      !micros(reading.room_revision) || !micros(reading.available_rated_micros) ||
      (previous && (cut.now >= previous.at || reading.room_revision <= previous.revision || cut.sequence < previous.sequence))) {
    return unchanged;
  }
  const room = Math.min(reading.available_rated_micros, cut.cap ?? Infinity, cut.guard ?? Infinity);
  try {
    const byClass = new Map(reading.rates.map(r => [r.class, r.rated_micros_per_second]));
    if (byClass.size !== reading.rates.length || typeof reading.other_runs_rated_micros_per_second !== "string") return unchanged;
    const aliases = request.resources.filter(r => r.state === "starting" && lambdaH100(r.provider, r.class));
    const max = aliases.length ? aliasRate(reading) : undefined;
    const rates = request.resources.map(r => max && aliases.includes(r) ? max : term(byClass.get(r.class) ?? ""));
    const { at, fundedMs } = funded(cut.observedAt, room, rates, reading.other_runs_rated_micros_per_second, cut.substitutionDeadline);
    if (start) return { action: at > cut.now ? "allow" : "refuse_step", at, changed: at > cut.now,
      ...(max && { holdMicros: Number(max.amount * BigInt(aliases.length) * fundedMs / (1000n * max.scale)) }) };
    return { action: at > cut.now ? "keep" : "release", at, changed: true };
  } catch {
    return unchanged;
  }
}
