// A key a person saves (tool-keys.ts) is checked against its provider before it is kept: one authenticated call that
// costs nothing, given CHECK_MS to answer. A 401 is the provider refusing the key, and the save is refused with nothing
// kept; a 2xx is the key accepted. A 403 is the provider knowing the key and not answering this call: a key scoped away
// from it (an OpenAI restricted key without the Models permission) may still do its tools' work, so it is never refused.
// That, no such call for the provider, a base URL the key may not go to (never sent one), no answer in time, the network, a redirect (never followed: Node's fetch carries
// a key's own header, x-api-key or x-bb-api-key, to wherever one points), or any other status keeps the key as not
// checked, saying why: an answer that does not say whether a key works never stops a save.
// Never a paid request: each call below cites the provider's pages that show it is not billed. No outcome holds the
// key: the provider's first sentence is quoted only when it holds no KEY_PIECE characters of the key in a row.
import { httpsBase } from "@parcha/agentrun-computer";
import { typesafeBase } from "./decisions.js";
import { MONID_API } from "./monid.js";
import { ANTHROPIC_ORIGIN, gatewayBase } from "./provider.js";
import { isObject } from "./validate.js";

/** How long a provider has to answer a check. */
export const CHECK_MS = 5_000;
/** The fewest characters of a key in a row that keep a provider's words from being quoted. */
const KEY_PIECE = 6;
/** The most characters of a provider's words quoted. */
const QUOTE = 200;

/** What a saved key's row says of its check (GET /settings/tool-keys' `check`): accepted by its provider, or kept not
 *  checked and why. `at` is when it was checked; a key kept before this server checked keys has none. */
export type KeyCheck = { state: "accepted"; at: string } | { state: "not_checked"; reason: string; at?: string };
/** A check's outcome: a KeyCheck to keep with the key, or the provider's refusal, in its words, when it is not kept. */
export type CheckOutcome = KeyCheck | { state: "refused"; message: string };

type Call = { url: string; headers: Record<string, string> };
/** The base a vendor's calls go to: `set`, the server's variable `name`, else the vendor's own, held to the rule for a URL a
 *  key goes to (httpsBase), which throws in words naming the variable and the URL's origin alone. */
const base = (set: string | undefined, fallback: string, name: string) => httpsBase(set?.trim() || fallback, name);

/** Each provider's check, by key id (tool-keys.ts' TOOL_KEYS, and a model provider's key where the server keeps one),
 *  made with the key and the server's environment, at the base this server sends that provider's calls to. */
export const KEY_CHECKS: Record<string, (key: string, env: NodeJS.ProcessEnv) => Call> = {
  // One endpoint of monid's listing, the read a save pins grants from (monid.ts pinMonid): monid prices running an
  // endpoint, never its listing (https://docs.monid.ai/guide/pricing.html).
  monid: (key) => ({ url: `${MONID_API}/v1/endpoints?limit=1`, headers: { authorization: `Bearer ${key}` } }),
  // The team's credit usage: Firecrawl bills a scrape, search, crawl or extract in credits, never a read of its usage
  // (https://docs.firecrawl.dev/api-reference/endpoint/credit-usage, https://www.firecrawl.dev/pricing).
  firecrawl: (key) => ({ url: "https://api.firecrawl.dev/v2/team/credit-usage", headers: { authorization: `Bearer ${key}` } }),
  // A list of the key's monitors: Parallel prices searches, extracts, decisions, task runs and a monitor's executions,
  // never a list (https://docs.parallel.ai/api-reference/monitor/list-monitors, https://docs.parallel.ai/getting-started/pricing).
  parallel: (key) => ({ url: "https://api.parallel.ai/v1/monitors?limit=1", headers: { "x-api-key": key } }),
  // A list of the key's projects: Browserbase bills a session's browser time and proxy bandwidth, and this opens no
  // session (https://docs.browserbase.com/reference/api/list-projects, https://docs.browserbase.com/account/billing/plans).
  browserbase: (key, env) => ({ url: `${base(env.BROWSERBASE_BASE_URL, "https://api.browserbase.com", "BROWSERBASE_BASE_URL")}/v1/projects`, headers: { "x-bb-api-key": key } }),
  // A list of the key's browser sessions, one at most: Kernel bills a browser's running time, and this starts none
  // (https://www.kernel.sh/docs/api-reference/browsers/list-browser-sessions, https://www.kernel.sh/docs/info/pricing).
  kernel: (key, env) => ({ url: `${base(env.KERNEL_BASE_URL, "https://api.onkernel.com", "KERNEL_BASE_URL")}/browsers?limit=1`, headers: { authorization: `Bearer ${key}` } }),
  // A list of the account's models: TypeSafe prices a System One request's input tokens
  // (https://docs.typesafe.ai/api/list-models, https://docs.typesafe.ai/models).
  typesafe: (key, env) => ({ url: `${typesafeBase(env)}/v1/models`, headers: { authorization: `Bearer ${key}` } }),
  // fal's price of one model, a platform read that makes no job and bills nothing; it answers 401 to a key fal does not
  // know (https://docs.fal.ai/platform-apis/v1/models/pricing).
  fal: (key) => ({ url: "https://api.fal.ai/v1/models/pricing?endpoint_id=fal-ai/flux/schnell", headers: { authorization: `Key ${key}` } }),
  // A model provider's key: its list of models, or OpenRouter's record of the key; each prices tokens, and these use none
  // (https://platform.claude.com/docs/en/api/models/list, https://openrouter.ai/docs/api-reference/limits). OpenAI's is
  // in NOT_CHECKED. ANTHROPIC_BASE_URL is the gateway the model path sends Anthropic's key to, under that path's rule
  // (gatewayBase: plain http to this machine alone, one trailing /v1 off), so the check goes where the runs go.
  anthropic: (key, env) => ({ url: `${env.ANTHROPIC_BASE_URL ? gatewayBase("ANTHROPIC_BASE_URL", env.ANTHROPIC_BASE_URL) : ANTHROPIC_ORIGIN}/v1/models?limit=1`, headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } }),
  openrouter: (key) => ({ url: "https://openrouter.ai/api/v1/key", headers: { authorization: `Bearer ${key}` } }),
  // Particle bills inference tokens; its authenticated model listing performs no generation
  // (https://docs.particle.ai/models, https://docs.particle.ai/pricing).
  particle: (key) => ({ url: "https://api.particle.ai/v1/models", headers: { authorization: `Bearer ${key}` } }),
  // TrustedRouter's record of the key, as OpenRouter's: TrustedRouter bills tokens, never this read
  // (https://trustedrouter.com/docs/agentrun).
  trustedrouter: (key) => ({ url: "https://api.trustedrouter.com/v1/key", headers: { authorization: `Bearer ${key}` } }),
};

/** A key not checked, by key id, and why: OpenAI answers 401 (missing_scope) to a restricted key that works but may not
 *  list models, which the 401 rule would refuse. */
export const NOT_CHECKED: Record<string, string> = {
  openai: "OpenAI keys aren't checked here: a restricted key can work without listing models",
};

/** The provider's words in an answer's `text`: its JSON error's message, else plain text (never a page), its first
 *  sentence, at most QUOTE characters; empty when they hold KEY_PIECE characters of `key` in a row, or there are none. */
function quoted(text: string, key: string): string {
  let words = text.trim();
  try {
    const json: unknown = JSON.parse(words);
    const error = isObject(json) ? json.error : undefined;
    const said = isObject(json) ? [isObject(error) ? error.message : error, json.message, json.detail].find((item) => typeof item === "string") : undefined;
    words = typeof said === "string" ? said : "";
  } catch {
    if (words.startsWith("<")) words = "";
  }
  const sentence = words.replace(/\s+/g, " ").trim().split(/(?<=[.!?]) /)[0].replace(/\.$/, "").slice(0, QUOTE);
  const piece = Math.min(KEY_PIECE, key.length);
  for (let at = 0; at + piece <= key.length; at++) if (sentence.includes(key.slice(at, at + piece))) return "";
  return sentence;
}

/** `row`'s key checked against its provider through `fetcher` (undefined: a faux server with no fake for it, so no call
 *  is made), in at most `ms`, and no longer than `stop` (the server closing) lets it wait. A refusal names the key as
 *  `name` (the server's own key, by its variable), else "this key" (the one a PUT sends). */
export async function checkKey(row: { id: string; label: string }, key: string, env: NodeJS.ProcessEnv, fetcher: typeof fetch | undefined | null, ms = CHECK_MS, stop?: AbortSignal, name = "this key"): Promise<CheckOutcome> {
  const at = new Date().toISOString();
  const notChecked = (reason: string): KeyCheck => ({ state: "not_checked", reason, at });
  if (Object.hasOwn(NOT_CHECKED, row.id)) return notChecked(NOT_CHECKED[row.id]);
  const check = Object.hasOwn(KEY_CHECKS, row.id) ? KEY_CHECKS[row.id] : undefined;
  if (!check) return notChecked(`${row.label} has no call that costs nothing to check a key with`);
  if (!fetcher) return notChecked(`This server runs on faux providers and has no fake ${row.label} to check the key with`);
  let call: Call;
  try {
    call = check(key, env);
  } catch (error) {
    // A base URL the key may not go to, refused by the variable's name in words that give its origin at most: nothing is sent.
    return notChecked(`${row.label} was not checked: ${(error as Error).message}`);
  }
  const { url, ...init } = call;
  let res: Response;
  try {
    res = await fetcher(url, { ...init, redirect: "manual", signal: stop ? AbortSignal.any([AbortSignal.timeout(ms), stop]) : AbortSignal.timeout(ms) });
  } catch (error) {
    if ((error as Error)?.name === "TimeoutError") return notChecked(`${row.label} did not answer in ${ms / 1000} s`);
    const cause = (error as { cause?: { code?: unknown } })?.cause?.code;
    const why = quoted(typeof cause === "string" ? cause : String((error as Error)?.message ?? error), key);
    return notChecked(`${row.label} could not be reached${why ? ` (${why})` : ""}`);
  }
  const { status } = res;
  if (status >= 200 && status < 300) {
    await res.body?.cancel().catch(() => undefined);
    return { state: "accepted", at };
  }
  if (status >= 300 && status < 400) {
    await res.body?.cancel().catch(() => undefined);
    return notChecked(`${row.label} answered ${status} (a redirect, not followed)`);
  }
  // The status decides. The provider's words only add to it: quoted when its body reads in time, else not at all, so a
  // 401 whose body is cut off or stalls past the deadline still refuses the key.
  const said = quoted(await res.text().catch(() => ""), key);
  if (status === 401) return { state: "refused", message: `${row.label} refused ${name} (401${said ? `: ${said}` : ""})` };
  if (status === 403) return notChecked(`${row.label} would not answer the check (403${said ? `: ${said}` : ""}); the key may still work for its tools`);
  return notChecked(`${row.label} answered ${status}${said ? ` (${said})` : ""}`);
}
