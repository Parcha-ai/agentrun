import { PROVIDERS } from "@parcha/agentrun-computer";
import type { HostScope } from "./host-scope.js";

export type GpuRoomRequest = {
  /** Recompute net room for this set. Return a strictly newer revision or unavailable. */
  refresh_after_revision?: number;
  host_scope: HostScope; run_id: string; turn_id: string; claim_epoch: number; usage_sequence: number;
  resources: { resource_id: string; generation: number; class: string; provider: string; state: "starting" | "open" }[];
};
/** The host atomically reserves room for this admission across the payer's runs and prevents other runs from spending it. */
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

export const gpuAliasesOf = (provider: string) => PROVIDERS.find(p => p.id === provider)?.gpuAliases;

export function gpuVariants(provider: string, model: string) {
  const alias = gpuAliasesOf(provider)?.find(a => a.type.toLowerCase() === model.trim().toLowerCase());
  return alias && [alias.type, ...alias.variants].map(type => type.toLowerCase());
}

function term(rate: string) {
  if (typeof rate !== "string" || !/^\d+(?:\.\d+)?$/.test(rate)) throw new Error("Invalid GPU rate.");
  const [whole, fraction = ""] = rate.split(".");
  return { amount: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
}

// All possible substitutions must be priced before create. Compare the
// exact decimals, including prices less than one micro per second.
function aliasRate(reading: Extract<GpuRoomReading, { status: "ok" }>, variants: string[]) {
  const prices = variants.map(model => {
    const matches = reading.rates.filter(rate => rate.class.trim().toLowerCase() === model);
    if (matches.length !== 1) throw new Error("Missing or ambiguous GPU variant price.");
    const price = term(matches[0]!.rated_micros_per_second);
    if (!price.amount) throw new Error("Unpriced GPU variant.");
    return price;
  });
  return prices.reduce((a, b) => a.amount * b.scale >= b.amount * a.scale ? a : b);
}

// Align the decimal rates once. Both the alarm and the admission hold
// use the same funded interval, including the release window. A previously
// substituted device can impose an earlier deadline on the combined set.
function funded(observedAt: number, room: number, rates: ReturnType<typeof term>[], other: string, ceiling = Infinity,
  aliases: ReturnType<typeof term>[] = []) {
  const terms = [...rates, term(other)];
  if (!micros(observedAt) || !micros(room) || !rates.length || rates.some(t => !t.amount)) {
    throw new Error("Unpriced GPU deadline.");
  }
  const scale = terms.reduce((max, t) => t.scale > max ? t.scale : max, 1n);
  const burn = (items: typeof terms) => items.reduce((sum, t) => sum + t.amount * (scale / t.scale), 0n);
  const seconds = BigInt(room) * scale / burn(terms);
  const at = Math.min(ceiling, Number(BigInt(observedAt) + 1000n * (seconds - BigInt(WINDOW_SECONDS))));
  if (!Number.isSafeInteger(at)) throw new Error("GPU deadline outside clock range.");
  const fundedMs = BigInt(at) - BigInt(observedAt) + BigInt(1000 * WINDOW_SECONDS);
  return { at, holdMicros: Number(burn(aliases) * fundedMs / (1000n * scale)) };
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
    const aliases: ReturnType<typeof term>[] = [];
    const rates = request.resources.map(r => {
      const variants = r.state === "starting" && gpuVariants(r.provider, r.class);
      if (!variants) return term(byClass.get(r.class) ?? "");
      const max = aliasRate(reading, variants);
      aliases.push(max);
      return max;
    });
    const { at, holdMicros } = funded(cut.observedAt, room, rates, reading.other_runs_rated_micros_per_second, cut.substitutionDeadline, aliases);
    if (start) return { action: at > cut.now ? "allow" : "refuse_step", at, changed: at > cut.now,
      ...(aliases.length && { holdMicros }) };
    return { action: at > cut.now ? "keep" : "release", at, changed: true };
  } catch {
    return unchanged;
  }
}
