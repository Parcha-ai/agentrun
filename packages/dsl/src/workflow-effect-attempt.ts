import type { EffectOutcomeUnknownError, EffectSettlement } from "./workflow.js";

export type InterruptedAttempt =
  | { status: "unknown"; error: EffectOutcomeUnknownError }
  | { status: "abandoned"; interruption: "deadline" | "cancelled"; error: unknown };

export type EffectAttempt =
  | { status: "pending" }
  | { status: "settled"; settlement: EffectSettlement }
  | InterruptedAttempt
  | { status: "late-settled"; cut: InterruptedAttempt; settlement: EffectSettlement };

export type EffectAttemptEvent =
  | { type: "settle"; settlement: EffectSettlement }
  | { type: "drain"; interrupted: () => InterruptedAttempt };

type AttemptMove =
  | { status: "moved"; state: Exclude<EffectAttempt, { status: "pending" }> }
  | { status: "ignored" }
  | { status: "invalid" };

export function interruptionOf(state: EffectAttempt): InterruptedAttempt | undefined {
  if (state.status === "late-settled") return state.cut;
  if (state.status === "unknown" || state.status === "abandoned") return state;
}

/** The caller owns the abort and drain. Decide the cut only if the adapter is still pending. */
export function moveEffectAttempt(state: EffectAttempt, event: EffectAttemptEvent): AttemptMove {
  if (event.type === "drain") {
    if (state.status !== "pending") return { status: "ignored" };
    return { status: "moved", state: event.interrupted() };
  }
  switch (state.status) {
    case "pending":
      return { status: "moved", state: { status: "settled", settlement: event.settlement } };
    case "unknown":
    case "abandoned":
      return { status: "moved", state: { status: "late-settled", cut: state, settlement: event.settlement } };
    case "settled":
    case "late-settled":
      return { status: "invalid" };
  }
}
