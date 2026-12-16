import type { Amounts, Candidate, Observation, ToolDecision, ToolItem, ToolKey } from "./store/tool-admission.js";

export type MediaToolKey = ToolKey & { call_id: string; claim_epoch: number };
export type MediaCandidate = Candidate & ToolItem;
export type MediaDecision = ToolDecision & Amounts & { call_id: string; decision: "allow" };

/** Only preflight receives the normalized inputs. The trusted sender binds them
 * to the quote and verifies the exact approved terms again before forwarding.
 * Lookup can recover observations after a restart but cannot forward a call. */
export interface MediaToolAdapter {
  preflight(key: MediaToolKey, model: string, input: Record<string, unknown>, signal: AbortSignal): Promise<ToolItem>;
  dispatchTool(candidate: MediaCandidate, decision: MediaDecision, signal: AbortSignal): Promise<readonly Observation[]>;
  lookup(candidate: MediaCandidate, signal: AbortSignal): Promise<readonly Observation[]>;
}
