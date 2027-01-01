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

export type Tokens = { input: number; cacheRead: number; cacheWrite: number; output: number };
export type Clamp = { tokens: number; leftUsd: number; capUsd: number };

/** A journal row decoded for the meter. A missing charge is unknown, while a pending charge has its own event. */
export type RequestCostEvent =
  | { kind: "paid_hold"; call: string | undefined }
  | { kind: "paid_cost"; call: string | undefined; tag: string | undefined; usd: number | undefined; perJob: boolean; compute: boolean }
  | { kind: "unmetered_tool" | "pending_price" | "compaction" | "continuation_mark" | "continued" | "recorded_call" }
  | { kind: "late_price" | "side_cost"; usd: number | undefined; tokens: Tokens | undefined }
  | { kind: "side_start"; summary: boolean }
  | { kind: "side_end"; unsent: boolean }
  | { kind: "refusal_mark"; category: "cap" | "unsent" }
  | { kind: "refusal_answer"; category: "cap" | "unsent" | "proxy_cap" | "closed" }
  | { kind: "proxy_unsent_mark"; status: number | undefined; words: string }
  | { kind: "proxy_unsent_answer"; at: number }
  | { kind: "model_start"; clamp: Clamp | undefined }
  | { kind: "model_end"; unsent: boolean; price: RequestPrice }
  | { kind: "assistant_answer"; aborted: boolean; usd: number | undefined; tokens: Tokens | undefined; model: string | undefined };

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
