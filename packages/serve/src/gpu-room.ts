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
  previous?: { at: number; revision: number; sequence: number };
};

// Sampling, staleness, host backstop, stop delivery, provider release.
// The final term needs a measured provider p99 before activation.
const WINDOW_SECONDS = 5 + 15 + 15 + 5 + 10;

const micros = (v: number) => Number.isSafeInteger(v) && v >= 0;

// Align all decimal rates to a common denominator. Divide and floor once,
// including the other runs drawing against this payer's room.
export function gpuDeadline(observedAt: number, room: number, rates: readonly string[], other = "0"): number {
  const terms = [...rates, other].map(rate => {
    if (typeof rate !== "string" || !/^\d+(?:\.\d+)?$/.test(rate)) throw new Error("Invalid GPU rate.");
    const [whole, fraction = ""] = rate.split(".");
    return { amount: BigInt(whole + fraction), scale: 10n ** BigInt(fraction.length) };
  });
  if (!micros(observedAt) || !micros(room) || !rates.length || terms.slice(0, -1).some(t => !t.amount)) {
    throw new Error("Unpriced GPU deadline.");
  }
  const scale = terms.reduce((max, t) => t.scale > max ? t.scale : max, 1n);
  const burn = terms.reduce((sum, t) => sum + t.amount * (scale / t.scale), 0n);
  const at = Number(BigInt(observedAt) + 1000n * (BigInt(room) * scale / burn - BigInt(WINDOW_SECONDS)));
  if (!Number.isSafeInteger(at)) throw new Error("GPU deadline outside clock range.");
  return at;
}

type Decision = { action: "allow" | "refuse_step" | "keep" | "release"; at?: number; changed: boolean };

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
    const rates = request.resources.map(r => byClass.get(r.class) ?? "");
    const at = gpuDeadline(cut.observedAt, room, rates, reading.other_runs_rated_micros_per_second);
    if (start) return { action: at > cut.now ? "allow" : "refuse_step", at, changed: at > cut.now };
    return { action: at > cut.now ? "keep" : "release", at, changed: true };
  } catch {
    return unchanged;
  }
}
