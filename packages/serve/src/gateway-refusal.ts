// The model gateway's refusal of a run's request (run-adapters proxy.ts gatewayKeyRefusalOf), for a run whose starter
// asked for it: the run's end or wait says one fixed sentence in place of the gateway's words, and the facts in them are
// kept apart, served as `gateway_refusal` on that starter's read of the run alone.
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { KINDS } from "./runner/journal-kinds.js";
import { journalEntries } from "./runner/journal-reader.js";
import { gatewayRefusalAskedKey, gatewayRefusalKey } from "./store/gateway-refusal-mark.js";
import type { Store } from "./store/store.js";

export const REFUSAL_OVER = "Budget has been exceeded! The model gateway refused this request. (gateway_refusal)";
export const REFUSAL_BLOCKED = "The model gateway refused this request: it is paused for this account. (gateway_refusal)";

export interface GatewayRefusal {
  readonly owner: "key" | "team" | "other";
  readonly state: "over" | "blocked";
  /** The key's alias or the team's id, as the gateway names it. */
  readonly name: string | null;
  /** The budget the refusal states, in dollars; null when it states none that reads. */
  readonly max: number | null;
  readonly at: string;
}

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
  const name = owner === "key" ? (key?.[1] ?? null) : owner === "team" ? (team?.[1] ?? null) : null;
  return { owner, state, name, max, at: `${now.toISOString().slice(0, 16)}Z` };
}

/** The record kept for an end: the facts, and which of the run's ends it is (a later claim moves the run's epoch with no
 *  new end, so the epoch can't name one). */
export interface KeptRefusal extends GatewayRefusal {
  readonly turn: number;
}

/** What keeps an end's facts for a claim of a run whose starter asked for them; undefined for any other run. */
export async function refusalKeeperOf(settings: Store["settings"], claim: { readonly runId: string }): Promise<((kept: GatewayRefusal & { readonly turn: number }) => Promise<void>) | undefined> {
  if ((await settings.get(gatewayRefusalAskedKey(claim.runId))) !== true) return undefined;
  return (kept) => settings.put(gatewayRefusalKey(claim.runId), kept);
}

/** The facts to serve beside `run` (the run as it reads now): those of the end or wait it shows, only when that one says
 *  the refusal; an earlier turn's, or an end for any other reason, has none. */
export async function shownGatewayRefusal(store: Store, runId: string, run: unknown): Promise<GatewayRefusal | undefined> {
  const shown = run as { error?: { message?: unknown } | null; pending?: { said?: unknown } | null };
  const said = [shown.error?.message, shown.pending?.said].filter((text): text is string => typeof text === "string");
  if (!said.some((text) => text.includes(REFUSAL_OVER) || text.includes(REFUSAL_BLOCKED))) return undefined;
  const kept = (await store.settings.get(gatewayRefusalKey(runId))) as KeptRefusal | undefined;
  if (!kept || !said.some((text) => text.includes(refusalSentence(kept)))) return undefined;
  const entries = await journalEntries(store.readJournal(runId), BACKGROUND_CONTEXT);
  if (kept.turn !== entries.filter((entry) => entry.kind === KINDS.end).length) return undefined;
  // These five alone: a run's own process wrote the record.
  const { owner, state, name, max, at } = kept;
  return { owner, state, name, max, at };
}
