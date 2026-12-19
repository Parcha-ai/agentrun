import { AsyncLocalStorage } from "node:async_hooks";

export type DecisionTicket = { decisionId: string; entry: number; turn: number; ledgerId?: string };
export type LocalReceipt = DecisionTicket & { runId: string; epoch: number; usd: number; operatorUsd?: number | null };

// Scope admission and its provider invocation together. Concurrent decisions can share a price or even a label.
export const admittingDecision = new AsyncLocalStorage<{ decisionId: string; ticket?: DecisionTicket }>();
