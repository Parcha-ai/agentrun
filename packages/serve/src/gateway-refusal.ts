// The model gateway's refusal of a run's request (run-adapters proxy.ts gatewayKeyRefusalOf), for a run whose starter
// asked for it: the run's end or wait says one fixed sentence in place of the gateway's words, and the facts in them are
// kept apart, served as `gateway_refusal` on that starter's read of the run alone.
import { type GatewayRefusal, GATEWAY_REFUSAL_NAME_CHARS, gatewayRefusalAskedKey, gatewayRefusalFieldsOf, gatewayRefusalKey } from "./store/gateway-refusal-mark.js";
import type { Store } from "./store/store.js";

export type { GatewayRefusal };

export const REFUSAL_OVER = "Budget has been exceeded! The model gateway refused this request. (gateway_refusal)";
export const REFUSAL_BLOCKED = "The model gateway refused this request: it is paused for this account. (gateway_refusal)";

export const refusalSentence = (refusal: GatewayRefusal): string => (refusal.state === "over" ? REFUSAL_OVER : REFUSAL_BLOCKED);

/** The facts in the gateway's own words. A user's, a member's or any other budget than a key's or a team's is "other". */
export function gatewayRefusalOf(words: string, now = new Date()): GatewayRefusal {
  const state = /\bis blocked\b/i.test(words) && !/budget has been exceeded/i.test(words) ? "blocked" : "over";
  const other = /\b(user|member|organization|project|tag|provider)\b/i.test(words);
  const key = /\bKey=([^\s(]+)/.exec(words);
  const team = /\bTeam=([^\s]+)/.exec(words);
  const owner = other ? "other" : key || /\bkey is blocked\b/i.test(words) ? "key" : team ? "team" : "other";
  const stated = /\bMax budget:\s*\$?([0-9]+(?:\.[0-9]+)?(?:e[-+]?[0-9]+)?)/i.exec(words);
  const max = stated && Number.isFinite(Number(stated[1])) ? Number(stated[1]) : null;
  const named = owner === "key" ? key?.[1] : owner === "team" ? team?.[1] : undefined;
  const name = named !== undefined && named.length <= GATEWAY_REFUSAL_NAME_CHARS ? named : null;
  return { owner, state, name, max, at: `${now.toISOString().slice(0, 16)}Z` };
}

/** Whether the run's mark is set. A read that fails leaves the run as any other. */
export async function keepsRefusalOf(settings: Store["settings"], runId: string): Promise<boolean> {
  try {
    return (await settings.get(gatewayRefusalAskedKey(runId))) === true;
  } catch {
    return false;
  }
}

/** What to serve beside the run: the refusal that is the end or wait it shows; null when that end was recorded as saying
 *  none; undefined (no field) when there is no record of this end, or none that reads. */
export async function shownGatewayRefusal(store: Store, runId: string): Promise<GatewayRefusal | null | undefined> {
  try {
    const ended = (await store.runs.get(runId))?.endedAt;
    const kept = (await store.settings.get(gatewayRefusalKey(runId))) as { endedAt?: unknown; refusal?: unknown } | undefined;
    if (ended === null || ended === undefined || kept?.endedAt !== ended) return undefined;
    return kept.refusal === null ? null : gatewayRefusalFieldsOf(kept.refusal);
  } catch {
    return undefined;
  }
}
