/** Which horizon a Timeline usage projection reads. A turn cut and a settled run
 * both count open work; keeping the names distinct stops callers from
 * encoding that decision in an adjacent boolean. */
export type UsageRead = { kind: "estimate" } | { kind: "turn_cut" } | { kind: "settled" };

export const usageRead = (settled: boolean, turnCut: boolean): UsageRead =>
  settled ? { kind: "settled" } : turnCut ? { kind: "turn_cut" } : { kind: "estimate" };

export type RequestPrice =
  | { kind: "unknown" }
  | { kind: "free" }
  | { kind: "bounded"; usd: number }
  | { kind: "exact"; usd: number };

/** The newest marked generation request. Older requests have already become
 * aggregate counts; this value alone owns whether the newest one is omitted
 * from an estimate, or is an ended free, bounded, exact, or unknown request. */
export type RequestUsageState =
  | { kind: "idle" }
  | { kind: "open" }
  | { kind: "ended"; price: RequestPrice };

export type RequestUsageEvent =
  | { kind: "start" }
  | { kind: "end"; price: RequestPrice }
  | { kind: "answer" };

/** The complete state × event table. Unknown stored values are refused instead
 * of being folded into one of the accounting states. */
export function moveRequestUsage(state: RequestUsageState, event: RequestUsageEvent): RequestUsageState {
  switch (state.kind) {
    case "idle":
    case "open":
    case "ended":
      break;
    default:
      throw new Error(`unknown request usage state: ${String((state as { kind?: unknown }).kind)}`);
  }
  switch (event.kind) {
    case "start": return { kind: "open" };
    case "end": return { kind: "ended", price: event.price };
    // Answers close the oldest marked request. A newer request may still be open.
    case "answer": return state.kind === "open" ? state : { kind: "idle" };
    default:
      throw new Error(`unknown request usage event: ${String((event as { kind?: unknown }).kind)}`);
  }
}
