// What a run's model requests learned of the server's own model key: its provider refused it (401), or the account it
// belongs to is out of credit (Anthropic's 400 "Your credit balance is too low", OpenAI's 429 insufficient_quota, a 402).
// A key's check (key-check.ts) is a call that costs nothing, so it cannot see credit, and it is made only when the key is
// saved or the server starts: a key revoked since, or an account drained since, still reads "accepted". A run's model
// proxy hears the provider's answer itself (ModelProxyOptions.providerError and onResponse), so this is where the server
// learns it.
//
// The latest refusal of each key (model.ts MODEL_KEYS' id) is kept in one store.settings row, KEY_REFUSALS_KEY, written
// by a runner alone: one that runs a run in its own process writes it for the run's process, which tells it over the run's
// channel (run-child-host.ts `keyHeard`), held to the claim's own run and to these fields, so a run's process writes no
// row of the server's. The server reads the row for GET /v2/settings/tool-keys (tool-keys-store.ts view), never a key,
// a body, or more of the provider's words than its harness was sent (the credential cut, the runner's redactor). The key's
// next request the provider takes (a 2xx) clears it, as a new key saved hides an older refusal.
import type { ProviderError } from "@parcha/agentrun-kernel/host";
import { MODEL_KEYS } from "./model.js";
import type { Settings } from "./store/index.js";
import { isObject } from "./validate.js";

/** The store.settings row of the keys' latest refusals. */
export const KEY_REFUSALS_KEY = "model-key-refusals";
/** The most of a provider's words kept: its first sentence or two, as the harness was sent them. */
export const REFUSAL_WORDS_MAX = 300;

export type RefusalKind = "refused" | "no_credit";
/** A key's latest refusal: what the provider said (`kind`, its `status`, its `words`), when, and on which run's request. */
export type KeyRefusal = { kind: RefusalKind; status: number; words: string; at: string; run_id: string };
/** What a run's proxy heard of the server's key `key`: a refusal, or a request the provider took. */
export type Heard = { taken: true } | { refused: RefusalKind; status: number; words: string };
/** Where a run's proxies tell what they heard of a server key (`key`: a MODEL_KEYS id). Never throws, never waits. */
export type KeyHeard = (key: string, heard: Heard) => void;
/** What a run's model proxy is given for a route on the server's own key (ModelProxyOptions' callbacks). */
export type KeyWatch = { providerError(error: ProviderError): void; onResponse(response: { free: boolean; status: number }): void };

const KINDS: readonly RefusalKind[] = ["refused", "no_credit"];
const KEY_IDS: ReadonlySet<string> = new Set(MODEL_KEYS.map((row) => row.id));

/** What a provider's error answer says of the key it was sent with: refused, out of credit, or nothing (undefined: a rate
 *  limit, an overload, a request it would not take, which say nothing of the key). Anthropic answers an organization out
 *  of credit with a 400 `invalid_request_error`, so there its words alone tell it from any other 400. */
export function refusalOf(error: ProviderError): RefusalKind | undefined {
  if (error.status === 401) return "refused";
  if (error.status === 402) return "no_credit";
  if (error.status === 429 && error.type === "insufficient_quota") return "no_credit";
  if (error.status === 400 && /\bcredit balance is too low\b/i.test(error.words)) return "no_credit";
  return undefined;
}

/** The proxy's callbacks for a route on the server's key `key`, telling `heard`: a refusal its provider's error answer
 *  says (refusalOf), and the first request the provider takes after none or after a refusal (so a run's every answer
 *  does not write the store). */
export function keyWatchOf(heard: KeyHeard, key: string): KeyWatch {
  let told = false;
  return {
    providerError(error) {
      const kind = refusalOf(error);
      if (!kind) return;
      told = false;
      heard(key, { refused: kind, status: error.status, words: error.words.slice(0, REFUSAL_WORDS_MAX) });
    },
    onResponse({ free, status }) {
      if (free || status < 200 || status >= 300 || told) return;
      told = true;
      heard(key, { taken: true });
    },
  };
}

/** A Heard as a run's process sends it over its channel, else undefined: a MODEL_KEYS id, and a refusal's fields of their
 *  own types, its words at most REFUSAL_WORDS_MAX characters. Anything else is not the run's to say. */
export function heardOf(key: unknown, heard: unknown): { key: string; heard: Heard } | undefined {
  if (typeof key !== "string" || !KEY_IDS.has(key) || !isObject(heard)) return undefined;
  if (heard.taken === true && Object.keys(heard).length === 1) return { key, heard: { taken: true } };
  const { refused, status, words } = heard;
  if (Object.keys(heard).length !== 3 || !KINDS.includes(refused as RefusalKind) || !Number.isSafeInteger(status) || (status as number) < 400 || (status as number) > 599) return undefined;
  if (typeof words !== "string" || words.length > REFUSAL_WORDS_MAX) return undefined;
  return { key, heard: { refused: refused as RefusalKind, status: status as number, words } };
}

/** The row's refusals, by key id, failing closed (an unreadable row, or an entry not of this shape, reads as none). */
export function keyRefusalsOf(read: unknown): Map<string, KeyRefusal> {
  const refusals = new Map<string, KeyRefusal>();
  if (!isObject(read) || read.v !== 1 || !isObject(read.keys)) return refusals;
  for (const [id, entry] of Object.entries(read.keys)) {
    if (!KEY_IDS.has(id) || !isObject(entry)) continue;
    const { kind, status, words, at, run_id } = entry;
    if (KINDS.includes(kind as RefusalKind) && typeof status === "number" && typeof words === "string" && typeof at === "string" && typeof run_id === "string") refusals.set(id, { kind: kind as RefusalKind, status, words, at, run_id });
  }
  return refusals;
}

/** A runner's writer of the row for the run `runId`: a refusal it is told is kept as the key's latest; a request taken
 *  clears the key's refusal when one older than it is kept (a later one, another run's, stays). Each write is the row
 *  read, changed and put back, one after another; one that fails is said on `log` and dropped, never the request's. */
export function keyRefusalsWriter(settings: Pick<Settings, "get" | "put">, runId: string, log: (line: string) => void): KeyHeard {
  let chain: Promise<void> = Promise.resolve();
  return (key, heard) => {
    const at = new Date().toISOString();
    chain = chain.then(async () => {
      const refusals = keyRefusalsOf(await settings.get(KEY_REFUSALS_KEY));
      if ("taken" in heard) {
        const kept = refusals.get(key);
        if (!kept || kept.at > at) return;
        refusals.delete(key);
      } else {
        refusals.set(key, { kind: heard.refused, status: heard.status, words: heard.words, at, run_id: runId });
      }
      await settings.put(KEY_REFUSALS_KEY, { v: 1, keys: Object.fromEntries(refusals) });
    }).catch((error: unknown) => log(`run ${runId}: what its provider said of the ${key} key was not kept: ${(error as Error)?.message ?? String(error)}`));
  };
}
