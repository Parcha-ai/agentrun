// The model gateway's refusal of a run's request (run-adapters proxy.ts gatewayKeyRefusalOf), for a run whose starter
// asked for it: the run's end or wait says one fixed sentence in place of the gateway's words, and the facts in them are
// kept apart, served as `gateway_refusal` on that starter's read of the run alone.
import { isNoAnswerEnd } from "./runner/loop-contract.js";
import { type GatewayRefusal, GATEWAY_REFUSAL_NAME_CHARS, gatewayRefusalAskedKey, gatewayRefusalFieldsOf, gatewayRefusalKey } from "./store/gateway-refusal-mark.js";
import type { Store } from "./store/store.js";

export type { GatewayRefusal };

export const REFUSAL_OVER = "Budget has been exceeded! The model gateway refused this request. (gateway_refusal)";
export const REFUSAL_BLOCKED = "The model gateway refused this request: it is paused for this account. (gateway_refusal)";

export const refusalSentence = (refusal: GatewayRefusal): string => (refusal.state === "over" ? REFUSAL_OVER : REFUSAL_BLOCKED);

/** Where the gateway's next part starts after a name it says. */
const NEXT_PART = /,? (?:\(sk-|Current cost\b|Max budget\b|is blocked\b|over budget\b|[A-Za-z_]+=)/;
/** Another budget's label than a key's or a team's. */
const OTHER_LABEL = /^(?:[a-z]+_)?(?:user|member|organi[sz]ation|org|project|tag|provider)(?:_id)?$/i;

/** The name the gateway says after `label=`, whole, or null where it has no next part to end at; undefined with no label. */
function named(words: string, label: "Key" | "Team"): string | null | undefined {
  const start = new RegExp(`\\b${label}=`).exec(words);
  if (!start) return undefined;
  const rest = words.slice(start.index + start[0].length);
  const end = rest.search(NEXT_PART);
  return end > 0 ? rest.slice(0, end) : end < 0 && /^\S+$/.test(rest) ? rest : null;
}

/** The facts in the gateway's own words. A user's, a member's or any other budget than a key's or a team's is "other",
 *  told by the gateway's own labels alone: a name never says whose budget it is. */
export function gatewayRefusalOf(words: string, now = new Date()): GatewayRefusal {
  const state = /\bis blocked\b/i.test(words) && !/budget has been exceeded/i.test(words) ? "blocked" : "over";
  const key = named(words, "Key"), team = named(words, "Team");
  let labels = words;
  for (const [label, value] of [["Key", key], ["Team", team]] as const) if (value) labels = labels.replace(`${label}=${value}`, `${label}=`);
  const other = [...labels.matchAll(/([A-Za-z_]+)=/g)].some(([, label]) => OTHER_LABEL.test(label!));
  const owner = other ? "other" : key !== undefined || /\bkey is blocked\b/i.test(words) ? "key" : team !== undefined ? "team" : "other";
  const stated = /\bMax budget:\s*\$?([0-9]+(?:\.[0-9]+)?(?:e[-+]?[0-9]+)?)/i.exec(words);
  const max = stated && Number.isFinite(Number(stated[1])) ? Number(stated[1]) : null;
  const said = owner === "key" ? key : owner === "team" ? team : undefined;
  const name = said && said.length <= GATEWAY_REFUSAL_NAME_CHARS ? said : null;
  return { owner, state, name, max, at: `${now.toISOString().slice(0, 16)}Z` };
}

/** The refusals one claim of a turn hears, each held for the conversation it was said to until a later request of that
 *  conversation is sent: a sub-agent's request never takes back the main conversation's. */
export function refusalsOfTurn() {
  const held = new Map<string, GatewayRefusal>();
  let heardAny = false;
  return {
    sent(conversation = ""): void {
      held.delete(conversation);
    },
    heard(refusal: GatewayRefusal, conversation = ""): void {
      heardAny = true;
      held.delete(conversation);
      held.set(conversation, refusal);
    },
    /** What the end's commit records: the newest held refusal the end or wait says; else null, "the turn was refused
     *  nothing that ends it", for a turn seen whole that either heard none or ends in words that say no refusal; else
     *  nothing. */
    record(end: { readonly state: string; readonly summary?: string; readonly modelKeySpent?: { readonly said: string } }, sawWholeTurn: boolean): { refusal: GatewayRefusal | null } | undefined {
      // A completed end says no refusal: a run that completes and quotes the sentence was not ended by one.
      const says = (sentence: string) => end.state !== "ended" && !!(end.summary?.includes(sentence) || end.modelKeySpent?.said.includes(sentence));
      const kept = [...held.values()].reverse().find((refusal) => says(refusalSentence(refusal)));
      if (kept) return { refusal: kept };
      // A turn that heard one and ended with no words may have ended on it: not known.
      const wordless = end.state === "failed" && (!end.summary || isNoAnswerEnd(end.summary));
      // Nor may one no later request passed: a harness that words a failed end itself may mean it.
      const unpassed = end.state === "failed" && held.size > 0;
      if (!sawWholeTurn || unpassed || (heardAny && (wordless || says(REFUSAL_OVER) || says(REFUSAL_BLOCKED)))) return undefined;
      return { refusal: null };
    },
  };
}

/** `refusals`' record of an end, judged on the words the run read shows for it: `why` reads them where the end's summary
 *  does not say them. A read that fails makes no record, so the field stays absent, never null. */
export async function refusalRecordOf(refusals: ReturnType<typeof refusalsOfTurn>, end: Parameters<ReturnType<typeof refusalsOfTurn>["record"]>[0], sawWholeTurn: boolean, why?: () => Promise<string | undefined>): Promise<{ refusal: GatewayRefusal | null } | undefined> {
  if (!why) return refusals.record(end, sawWholeTurn);
  try {
    const said = await why();
    return refusals.record(said === undefined ? end : { ...end, summary: said }, sawWholeTurn);
  } catch {
    return undefined;
  }
}

/** Whether the run's mark is set. A read that fails leaves the run as any other. */
export async function keepsRefusalOf(settings: Store["settings"], runId: string): Promise<boolean> {
  try {
    return (await settings.get(gatewayRefusalAskedKey(runId))) === true;
  } catch {
    return false;
  }
}

/** The time of the run's end or wait as it stands: a read takes it before it builds the body its facts go on. */
export const shownEndOf = (store: Store, runId: string): Promise<number | undefined> => store.runs.get(runId).then((run) => run?.endedAt ?? undefined, () => undefined);

/** What to serve beside the run: the refusal that is the end or wait it shows; null when that end was recorded as saying
 *  none; undefined (no field) when there is no record of this end, or none that reads. */
export async function shownGatewayRefusal(store: Store, runId: string, before: number | undefined): Promise<GatewayRefusal | null | undefined> {
  try {
    const ended = (await store.runs.get(runId))?.endedAt;
    const kept = (await store.settings.get(gatewayRefusalKey(runId))) as { endedAt?: unknown; refusal?: unknown } | undefined;
    // An end that landed since `before` is not the one the body shows.
    if (before === undefined || ended !== before || kept?.endedAt !== ended) return undefined;
    return kept.refusal === null ? null : gatewayRefusalFieldsOf(kept.refusal);
  } catch {
    return undefined;
  }
}
