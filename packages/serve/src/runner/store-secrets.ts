// Every secret the server keeps sealed, opened with the runner's seal key at each claim, for the run's one redactor
// (redact.ts HeldRedact): the runner's write-time cut (the secrets decision's rule three: no journal entry or row a run
// writes carries a secret value) holds its environment's secrets and all of these, not only the keys a claim hands its
// run (claim-secrets.ts). A run's text may quote a server secret it was never handed: a person pastes it, a provider
// echoes it back. One read of the store across all its planes (store.sealedSecrets): tool, model, computer and Archil keys,
// the email account's password alone (its row holds the account whole), and the ChatGPT sign-in's access and refresh tokens each alone, renewed by whichever process holds the store (sealed_keys); MCP credentials, their headers' values and OAuth tokens and client secret (mcp_servers), and a sign-in in
// flight (mcp_oauth_pending); each trigger source's settings, a webhook trigger's signing secret and the GitHub App's key
// and webhook secret among them, the outbound webhook's signing secret and Slack's incoming-webhook URL (whole and its
// token alone, slack-url.ts), each it held before too (trigger_settings), but a field its source marks public; browser sign-in pointers, live and forgotten; live viewer tokens; a launch's sealed
// part (a run's handed MCP credentials, its own model key and its own tool keys). Beside the store, what the data directory keeps where the runner shares it (server-secrets.ts besideTheStore: the
// owner's API token and the sign-in session secret). Each value in every spelling the server's list has
// (standard-webhooks.ts secretForms), a PEM key whole and line by line. A value that does not open under the runner's key
// is left out: the store never holds one in the clear, and nothing of this runner can be handed it.
import { CHATGPT_PLAN_ROW } from "../chatgpt-plan.js";
import { calendarRowSecrets } from "../calendar/address.js";
import { CALENDAR_ROW } from "../calendar/names.js";
import { accountRowSecrets, EMAIL_ACCOUNT_ROW } from "../email/account.js";
import { MIN_SECRET } from "../redact/secrets.js";
import { GATEWAY_KEY_ROW, gatewayKeyRowSecrets } from "../model-gateway.js";
import { unseal } from "../sealing.js";
import { besideTheStore, ServerSecrets } from "../server-secrets.js";
import { SLACK_CHANNEL, slackUrlForms } from "../slack-url.js";
import type { SealedSecretRow, Store } from "../store/index.js";
import type { RunLaunchSecrets } from "../store/seal.js";
import type { TriggerAdapter } from "../trigger-adapter.js";
import { TRIGGER_ADAPTERS } from "../trigger-adapters.js";
import type { HeldRedact } from "./redact.js";

/** The store slice the read needs. */
export type StoreSecretsStore = Pick<Store, "sealedSecrets">;

/** The keys of a sealed JSON value that hold secrets: OAuth tokens, a client's secret, a PKCE verifier. */
const JSON_SECRETS = ["access_token", "refresh_token", "id_token", "client_secret", "verifier"];

/** The authorization schemes whose header value is the scheme's word then its credential (`Bearer <token>`), in any case.
 *  Their second word is listed alone whatever its shape. */
const CREDENTIAL_SCHEMES = new Set(["bearer", "basic", "token", "digest", "apikey", "key"]);

/** Whether the second word of a two-word header value in a scheme CREDENTIAL_SCHEMES doesn't name (Okta's `SSWS`,
 *  Discord's `Bot`, `OAuth`, `Splunk`, `Klaviyo-API-Key`) is shaped like a credential: it has a digit, or is 20
 *  characters or more, or is base64 at MIN_SECRET or more with its punctuation (`+`, `/`, `=`) or with both cases past
 *  its first letter, or is hex at MIN_SECRET or more. A client's name (`Acme Integration`, `Acme integration-service`)
 *  is none of these and is not split: a word of it is no credential, and listed alone it would be cut from every run
 *  and refused in every learned draft. */
function credentialShaped(word: string): boolean {
  if (/\d/.test(word) || word.length >= 20) return true;
  if (word.length < MIN_SECRET) return false;
  if (/^[0-9a-f]+$/i.test(word)) return true;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(word)) return false;
  return /[+/=]/.test(word) || (/[a-z]/.test(word.slice(1)) && /[A-Z]/.test(word.slice(1)));
}

/** The secret strings of an opened JSON value: each header's value, and its credential alone where it is one of
 *  CREDENTIAL_SCHEMES' or credentialShaped (`Bearer <token>`, `Basic <credential>`, `SSWS <token>`: a value with a
 *  space is never listed whole, server-secrets.ts); a Basic credential's `user:password`, its password, and its user
 *  when the password is too short to be the secret (a key sent as the user, `-u KEY:`); and every string under one of
 *  JSON_SECRETS, wherever nested. */
function jsonSecrets(text: string): string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return [text];
  }
  const out: string[] = [];
  const walk = (node: unknown, key?: string): void => {
    if (typeof node === "string") {
      if (key !== undefined && JSON_SECRETS.includes(key)) out.push(node);
      return;
    }
    if (node && typeof node === "object") for (const [inner, child] of Object.entries(node)) walk(child, inner);
  };
  const headers = (value as { headers?: unknown } | null)?.headers;
  if (headers && typeof headers === "object") {
    for (const header of Object.values(headers as Record<string, unknown>)) {
      if (typeof header !== "string") continue;
      out.push(header);
      const scheme = /^([A-Za-z][\w.-]*)\s+(\S+)\s*$/.exec(header);
      if (!scheme || !(CREDENTIAL_SCHEMES.has(scheme[1]!.toLowerCase()) || credentialShaped(scheme[2]!))) continue;
      out.push(scheme[2]!);
      if (scheme[1]!.toLowerCase() !== "basic") continue;
      const pair = Buffer.from(scheme[2]!, "base64").toString("utf8");
      const colon = pair.indexOf(":");
      if (colon < 0 || /[\u0000-\u001f\ufffd]/.test(pair)) continue;
      const user = pair.slice(0, colon);
      const password = pair.slice(colon + 1);
      out.push(pair, password);
      if (password.length < MIN_SECRET) out.push(user);
    }
  }
  walk(value);
  return out;
}

/** The credential in `value`: what follows the scheme of an authorization header (`Bearer <token>`), else `value`. */
export const credentialOf = (value: string): string => {
  const scheme = /^([A-Za-z][\w.-]*)\s+(\S+)\s*$/.exec(value);
  return scheme && CREDENTIAL_SCHEMES.has(scheme[1]!.toLowerCase()) ? scheme[2]! : value;
};

/** The field of what the person of an earlier run typed (RunLaunchSecrets.said): one entry a run, with no value. */
export const SAID_FIELD = "said";
/** The field of a value the turn itself was not handed (RunLaunchSecrets.cover). */
export const COVER_FIELD = "cover";

/** Each value a launch's sealed part `launch` holds, by the field it was handed in: `model_key`, `keys.<NAME>`,
 *  `onepassword_token`, `mcp_auth.<server>.<header>` (its credential alone), `mcp_auth.<server>.composio_user_id` and
 *  `.connected_account_id`, `retired` for one a message replaced, SAID_FIELD, and COVER_FIELD. One launchSecrets lists that has no field here is
 *  "?" with no value. */
export function launchFields(launch: RunLaunchSecrets): { readonly field: string; readonly value?: string; readonly run?: string }[] {
  const out: { field: string; value?: string; run?: string }[] = [];
  const named = new Set<string>();
  const add = (field: string, value: unknown): void => {
    if (typeof value !== "string" || value.length < MIN_SECRET) return;
    out.push({ field, value: credentialOf(value) });
    for (const listed of launchSecrets(JSON.stringify({ headers: { [field]: value } }))) named.add(listed);
    named.add(value);
  };
  for (const [server, entry] of Object.entries(launch.mcp ?? {})) {
    if ("headers" in entry) for (const [header, value] of Object.entries(entry.headers)) add(`mcp_auth.${server}.${header.toLowerCase()}`, value);
    else {
      add(`mcp_auth.${server}.composio_user_id`, entry.composio.user_id);
      add(`mcp_auth.${server}.connected_account_id`, entry.composio.connected_account_id);
    }
  }
  add("model_key", launch.model?.key);
  for (const [name, value] of Object.entries(launch.keys ?? {})) add(`keys.${name}`, value);
  add("onepassword_token", launch.onepassword);
  for (const value of launch.cover ?? []) add(COVER_FIELD, value);
  const said = new Set(Object.values(launch.said ?? {}).flat());
  for (const value of launch.retired ?? []) {
    if (!said.has(value)) add("retired", value);
    else for (const listed of [value, ...launchSecrets(JSON.stringify({ retired: [value] }))]) named.add(listed);
  }
  for (const [run, values] of Object.entries(launch.said ?? {})) if (values.length) out.push({ field: SAID_FIELD, run });
  if (launchSecrets(JSON.stringify(launch)).some((value) => value.length >= MIN_SECRET && !named.has(value))) out.push({ field: "?" });
  return out;
}

/** A launch's sealed JSON: its own listed values (jsonSecrets), each handed MCP credential's headers (store/seal.ts
 *  sealRunLaunch: `{"mcp": {"<server>": {"headers": {...}}}}`), as a saved server's are listed, each per-run Composio
 *  binding's user and account (`{"mcp": {"<server>": {"composio": {"user_id", "connected_account_id"}}}}`), the run's
 *  own model key (`{"model": {"key": "..."}}`), each of its own tool keys (`{"keys": {"<NAME>": "..."}}`) and each value a
 *  message replaced since its turn began (`{"retired": ["..."]}`). */
export function launchSecrets(text: string): string[] {
  const out = jsonSecrets(text);
  let opened: { mcp?: unknown; model?: { key?: unknown }; keys?: unknown } | null;
  try {
    opened = JSON.parse(text) as typeof opened;
  } catch {
    return out;
  }
  const mcp = opened?.mcp;
  if (mcp && typeof mcp === "object") {
    for (const entry of Object.values(mcp)) {
      out.push(...jsonSecrets(JSON.stringify(entry)));
      const binding = (entry as { composio?: { user_id?: unknown; connected_account_id?: unknown } } | null)?.composio;
      for (const value of [binding?.user_id, binding?.connected_account_id]) if (typeof value === "string") out.push(value);
    }
  }
  if (typeof opened?.model?.key === "string") out.push(opened.model.key);
  if (opened?.keys && typeof opened.keys === "object") for (const value of Object.values(opened.keys)) if (typeof value === "string") out.push(value);
  // The run's own 1Password service account token (onepassword/run-token.ts).
  if (typeof (opened as { onepassword?: unknown } | null)?.onepassword === "string") out.push((opened as { onepassword: string }).onepassword);
  // Each value a message replaced since the turn began (store/seal.ts RunLaunchSecrets.retired): cut, never used.
  if (Array.isArray((opened as { retired?: unknown } | null)?.retired)) for (const value of (opened as { retired: unknown[] }).retired) if (typeof value === "string") out.push(value);
  // What earlier turns were handed (RunLaunchSecrets.cover): cut, never used, each as a header holds it and its credential alone.
  if (Array.isArray((opened as { cover?: unknown } | null)?.cover)) for (const value of (opened as { cover: unknown[] }).cover) if (typeof value === "string") out.push(value, credentialOf(value));
  return out;
}

/** The ChatGPT sign-in's sealed row (chatgpt-plan.ts): its access and refresh tokens, each alone, as a renewal in any
 *  process that holds the store writes them; the row's JSON whole beside them. */
function planSecrets(text: string): string[] {
  try {
    const credential = (JSON.parse(text) as { credential?: { access?: unknown; refresh?: unknown } } | null)?.credential;
    return [text, ...[credential?.access, credential?.refresh].filter((token): token is string => typeof token === "string")];
  } catch {
    return [text];
  }
}

/** A PEM key whole, and each of its base64 lines (the short last one too), as the server lists one (sealed-settings-store.ts). */
const pemForms = (value: string): string[] => [value, ...value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("-----"))];

/** What of one opened sealed value is a secret to hold, by its plane: `listed` with the server list's floor and spellings,
 *  `whole` as it is (a PEM key's lines). */
function secretsOf(row: SealedSecretRow, plain: string, adapters: readonly TriggerAdapter[]): { listed: string[]; whole: string[] } {
  switch (row.plane) {
    case "trigger_settings": {
      // Slack's URL (live or retired): the URL whole and its token alone, as the server lists it.
      if (row.where.adapter === SLACK_CHANNEL) return { listed: slackUrlForms(plain), whole: [] };
      const spec = adapters.find((adapter) => adapter.id === row.where.adapter)?.settings?.fields[row.where.field ?? ""];
      if (spec?.public) return { listed: [], whole: [] };
      return spec?.format === "pem" ? { listed: [], whole: pemForms(plain) } : { listed: [plain], whole: [] };
    }
    case "mcp_servers":
    case "mcp_oauth_pending":
      return { listed: jsonSecrets(plain), whole: [] };
    case "run_launch":
      return { listed: plain.trimStart().startsWith("{") ? launchSecrets(plain) : [plain], whole: [] };
    case "sealed_keys":
      return { listed: row.where.name === CHATGPT_PLAN_ROW ? planSecrets(plain) : row.where.name === EMAIL_ACCOUNT_ROW ? accountRowSecrets(plain) : row.where.name === CALENDAR_ROW ? calendarRowSecrets(plain) : row.where.name === GATEWAY_KEY_ROW ? gatewayKeyRowSecrets(plain) : [plain], whole: [] };
    default:
      return { listed: [plain], whole: [] };
  }
}

/** Every secret the server keeps sealed that `sealKey` opens: the store's (one read across its planes) and, where the runner
 *  shares the server's data directory `data`, what it keeps beside the store. With no key (a run's own process, which
 *  never holds the server's secrets, so has none of them to write), none: its runner cuts what crosses to it from what
 *  the runner holds (run-child-host.ts). */
export async function storeSecrets(store: StoreSecretsStore, sealKey: Buffer | undefined, data?: string, adapters: readonly TriggerAdapter[] = TRIGGER_ADAPTERS): Promise<string[]> {
  if (!sealKey) return [];
  const listed: string[] = [];
  const whole: string[] = [];
  for (const row of await store.sealedSecrets.all()) {
    let plain: string;
    try {
      plain = unseal(sealKey, Buffer.from(row.sealed), row.aad).toString("utf8");
    } catch {
      continue;
    }
    const found = secretsOf(row, plain, adapters);
    listed.push(...found.listed);
    whole.push(...found.whole);
  }
  const list = new ServerSecrets();
  list.add("store", () => listed);
  list.add("store-whole", () => whole, { whole: true });
  const beside = data ? besideTheStore(data).values() : [];
  return [...list.values(), ...beside];
}

/** The server's sealed secrets (storeSecrets) held by `redact`, the run's one redactor, before any of the run's text is
 *  written. */
export async function holdStored(redact: HeldRedact, store: StoreSecretsStore, sealKey: Buffer | undefined, data?: string): Promise<void> {
  redact.hold(await storeSecrets(store, sealKey, data));
}
