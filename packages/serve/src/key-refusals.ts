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
// row of the server's. Every claim's writer changes the row by compare-and-set, so two runs' writes never lose one
// another's. Each refusal names the key it was of by its version (keyVersion: the runner's environment's key, or a
// saved key by when it was saved; never the key, nor a hash of it), read as its claim opens its keys. The server reads
// the row for GET /v2/settings/tool-keys (tool-keys-store.ts view), showing a refusal of the key in use alone, never a
// key, a body, or more of the provider's words than its harness was sent (the credential cut, the runner's redactor).
// A request the provider takes (a 2xx) on the same version clears it, so a key saved again hides an older refusal and
// a run still on the key it replaced neither shows one on the new key nor clears one, nor puts its own refusal in the
// place of the new key's.
import type { ProviderError } from "@parcha/agentrun-kernel/host";
import { MODEL_KEYS } from "./model.js";
import type { SealedKeys, Settings } from "./store/index.js";
import { isObject } from "./validate.js";

/** The store.settings row of the keys' latest refusals. */
export const KEY_REFUSALS_KEY = "model-key-refusals";
/** The most of a provider's words kept: its first sentence or two, as the harness was sent them. */
export const REFUSAL_WORDS_MAX = 300;

/** The fewest characters of a held value's start that words cut at the limit lose (runnerWords): fewer is no secret. */
const PARTIAL_MIN = 4;

/** A run's process's words as its runner keeps them (run-child-host.ts `keyHeard`): cut by what the runner holds, which
 *  the process did not hold. The process cut its words at REFUSAL_WORDS_MAX before it could know them for a secret, so a
 *  secret that crossed that point reached the runner in part, which the cut (whole values, each also split by blanks)
 *  would miss. Words that came at the limit first lose their last word, the one the limit split, and then any end that
 *  could begin a value the runner holds, blanks aside. */
export function runnerWords(words: string, cut: ((text: string) => string) & { readonly heldValues?: () => readonly string[] }): string {
  let said = words;
  if (words.length >= REFUSAL_WORDS_MAX) {
    said = words.replace(/\S*$/, "").trimEnd();
    const held = (cut.heldValues?.() ?? []).map((value) => value.replace(/\s+/g, "")).filter((value) => value.length >= PARTIAL_MIN);
    // The earliest such end, so the most of it goes: a run of text that begins a held value, its blanks dropped.
    for (let at = 0; at < said.length; at++) {
      const end = said.slice(at).replace(/\s+/g, "");
      if (end.length >= PARTIAL_MIN && held.some((value) => value.startsWith(end))) {
        said = said.slice(0, at).trimEnd();
        break;
      }
    }
  }
  return cut(said).slice(0, REFUSAL_WORDS_MAX);
}

export type RefusalKind = "refused" | "no_credit";
/** A key's latest refusal as GET /v2/settings/tool-keys gives it: what the provider said (`kind`, its `status`, its
 *  `words`), when, and on which run's request. */
export type KeyRefusal = { kind: RefusalKind; status: number; words: string; at: string; run_id: string };
/** A refusal as the row keeps it: with the version of the key it was of (keyVersion), which the API never gives. */
export type KeptRefusal = KeyRefusal & { key_version: string };
/** What a run's proxy heard of the server's key `key`: a refusal, or a request the provider took. */
export type Heard = { taken: true } | { refused: RefusalKind; status: number; words: string };
/** Where a run's proxies tell what they heard of a server key (`key`: a MODEL_KEYS id). Never throws, never waits. */
export type KeyHeard = (key: string, heard: Heard) => void;
/** What a run's model proxy is given for a route on the server's own key (ModelProxyOptions' callbacks). */
export type KeyWatch = { providerError(error: ProviderError): void; onResponse(response: { free: boolean; status: number }): void };

/** At most how often a watch tells a request taken while its requests keep being taken: within this of a run's next
 *  request taken, a refusal another run's request heard of the same key is cleared. */
export const TAKEN_EVERY_MS = 60_000;
/** How many times a writer reads the row again when another wrote it between its read and its write. */
const WRITE_TRIES = 8;

const KINDS: readonly RefusalKind[] = ["refused", "no_credit"];
const KEY_IDS: ReadonlySet<string> = new Set(MODEL_KEYS.map((row) => row.id));

/** Which of a key's values a run sends (`field`, its MODEL_KEYS field): "env" when the environment the claim reads first
 *  holds it (`inEnv`), else the saved key's, by when it was saved (`savedAt`: its sealed_keys row's updated_at, which
 *  only a save of that field writes); none for neither. Never the key, nor a hash of it. tool-keys-store.ts reads the
 *  key in use's the same way. */
export function keyVersion(inEnv: boolean, savedAt: number | undefined): string | undefined {
  return inEnv ? "env" : savedAt === undefined ? undefined : `saved:${savedAt}`;
}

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
 *  says (refusalOf), and a request the provider takes: the first, the first after a refusal, and then one each
 *  TAKEN_EVERY_MS while they keep being taken (so a refusal another run heard since clears, and a run's every answer does
 *  not write the store). `now`: the clock, for a test. */
export function keyWatchOf(heard: KeyHeard, key: string, now: () => number = Date.now): KeyWatch {
  let toldAt: number | undefined;
  return {
    providerError(error) {
      const kind = refusalOf(error);
      if (!kind) return;
      toldAt = undefined;
      heard(key, { refused: kind, status: error.status, words: error.words.slice(0, REFUSAL_WORDS_MAX) });
    },
    onResponse({ free, status }) {
      if (free || status < 200 || status >= 300) return;
      const at = now();
      if (toldAt !== undefined && at - toldAt < TAKEN_EVERY_MS) return;
      toldAt = at;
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
export function keyRefusalsOf(read: unknown): Map<string, KeptRefusal> {
  const refusals = new Map<string, KeptRefusal>();
  if (!isObject(read) || read.v !== 1 || !isObject(read.keys)) return refusals;
  for (const [id, entry] of Object.entries(read.keys)) {
    if (!KEY_IDS.has(id) || !isObject(entry)) continue;
    const { kind, status, words, at, run_id, key_version } = entry;
    if (KINDS.includes(kind as RefusalKind) && typeof status === "number" && typeof words === "string" && typeof at === "string" && typeof run_id === "string" && typeof key_version === "string") refusals.set(id, { kind: kind as RefusalKind, status, words, at, run_id, key_version });
  }
  return refusals;
}

/** The versions (keyVersion) of the keys a claim's runs send, by MODEL_KEYS id, as `env` (the environment the claim reads
 *  first) and the saved keys hold them now: none for a key with neither. */
async function keyVersionsNow(sealedKeys: Pick<SealedKeys, "all">, env: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const saved = MODEL_KEYS.some((row) => !env[row.field]) ? await sealedKeys.all() : [];
  const versions = new Map<string, string>();
  for (const row of MODEL_KEYS) {
    const version = keyVersion(Boolean(env[row.field]), saved.find((one) => one.name === row.field)?.updatedAt);
    if (version) versions.set(row.id, version);
  }
  return versions;
}

/** A runner's writer of the row for the claim of run `runId`, made as the claim begins, before it opens its keys from
 *  `env` (the environment it reads first) and the store: the version of each key (keyVersion) is read then, so what
 *  its runs hear is of the key they send, even when another is saved while they run. A refusal it is told is kept as
 *  the key's latest, with that version, unless the one kept is of another version and that version is the key's in use
 *  now (read again then, from `env` and the saved keys: this claim's key was replaced since, and Settings shows the
 *  key in use's refusal alone; no order of the saves' stamps is read). A request taken clears the key's refusal when
 *  one of the same version, older than it, is kept (another run's as late or later, or one of another key, stays).
 *  Each write is a compare-and-set of the row, read again when another writer changed it first, in the order told; one
 *  that fails is said on `log` and dropped, never the request's. */
export function keyRefusalsWriter(store: { readonly settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">; readonly sealedKeys: Pick<SealedKeys, "all"> }, env: NodeJS.ProcessEnv, runId: string, log: (line: string) => void): KeyHeard {
  const versions = keyVersionsNow(store.sealedKeys, env);
  // Held, so a failed read is said at the first write, never an unhandled rejection of a claim that heard nothing.
  versions.catch(() => undefined);
  let chain: Promise<void> = Promise.resolve();
  return (key, heard) => {
    const at = new Date().toISOString();
    chain = chain.then(async () => {
      const version = (await versions).get(key);
      if (!version) return;
      for (let tries = 0; tries < WRITE_TRIES; tries++) {
        const was = await store.settings.get(KEY_REFUSALS_KEY);
        const refusals = keyRefusalsOf(was);
        const kept = refusals.get(key);
        if ("taken" in heard) {
          if (!kept || kept.key_version !== version || kept.at >= at) return;
          refusals.delete(key);
        } else {
          if (kept && kept.key_version !== version && (await keyVersionsNow(store.sealedKeys, env)).get(key) === kept.key_version) return;
          refusals.set(key, { kind: heard.refused, status: heard.status, words: heard.words, at, run_id: runId, key_version: version });
        }
        const value = { v: 1, keys: Object.fromEntries(refusals) };
        const written = was === undefined ? JSON.stringify(await store.settings.putIfAbsent(KEY_REFUSALS_KEY, value)) === JSON.stringify(value) : await store.settings.replaceIf(KEY_REFUSALS_KEY, was, value);
        if (written) return;
      }
      throw new Error(`the row kept changing under ${WRITE_TRIES} writes`);
    }).catch((error: unknown) => log(`run ${runId}: what its provider said of the ${key} key was not kept: ${(error as Error)?.message ?? String(error)}`));
  };
}
