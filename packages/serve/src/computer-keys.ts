// Settings → Computers' keys, serve side: a provider's saved keys, by the names its descriptor declares (the computer
// package's PROVIDERS, derived from each provider's descriptor), as that provider's create() options, and Settings' "test
// connection" over them (the registry's TestConnection: one account-level read that never makes a computer), its coded
// errors in plain words.
//
// Serve knows no vendor here: each key's name and the option it fills, each setting that is no key (its name in the
// server's settings, its option and its default), and each provider's label all come from the descriptor. A name a
// provider does not declare is never passed on; an empty optional key is left out; a required one not saved refuses in
// words naming what to save, before anything is made. The provider modules themselves (each one's create()) are passed
// in (workspace/computer-providers.ts makes the computer package's; a test gives stand-ins): a provider with no module
// here answers that its test is not available. No key is ever in an answer: each value is scrubbed from the provider's
// words, and the words this module adds name keys only by their names.
import { type ComputerProvider, PROVIDERS, type ProviderEntry, providerFor, SDK_MISSING } from "@parcha/agentrun-computer";
import { MIN_SECRET, valueMatcher } from "./redact/secrets.js";
import { keyShaped } from "./secret-name.js";
import { hostEnvOf } from "./workspace/computer-providers.js";

/** One key a provider takes: its name in its descriptor, the create() option it fills, and whether it is needed. */
export interface ProviderKey {
  readonly name: string;
  readonly option: string;
  readonly required: boolean;
  /** A person picks its value from the vendor's list (keyChoices), not types it. */
  readonly picked?: boolean;
}

/** A setting that is no key but fills a create() option: its name in the server's settings, and its default. */
export interface ProviderSetting {
  readonly name: string;
  readonly option: string;
  readonly default?: string;
  /** No default, and the provider can't be made without it: a server that names none has it not set up. */
  readonly required?: true;
}

/** The server's settings that are no key, by their names in the descriptors (modalApp): what fills each setting. */
export type ProviderSettings = Readonly<Record<string, string | undefined>>;

/** An answer in the registry's shape: a value, or an error with its code and words. */
export type KeyResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };
/** The options answer: `options`, or why there are none. */
export type OptionsAnswer = { ok: true; options: Record<string, string> } | { ok: false; error: { code: string; message: string } };
/** testConnection's answer: the registry's own (TestConnection's Result<{ detail }>). */
export type TestAnswer = KeyResult<{ detail: string }>;

/** One value Settings offers for a picked key: the value saved, and the words a person picks it by. */
export type KeyChoice = { value: string; label: string };

/** A provider as testConnection and keyChoices use it: its one account-level read, and a picked key's choices. */
export interface TestableProvider {
  testConnection?(context?: { signal?: AbortSignal }): Promise<KeyResult<{ detail: string }>>;
  keyChoices?(option: string, context?: { signal?: AbortSignal }): Promise<KeyResult<KeyChoice[]>>;
}
/** A provider module's create(), by provider id: the computer package's, or a test's stand-in. */
export type ProviderFactories = Readonly<Partial<Record<string, (options: Record<string, string>) => TestableProvider | Promise<TestableProvider>>>>;

/** The table the map reads: each provider's keys, settings and name in words, by id. Serve's own (KEY_TABLE, the
 *  computer package's descriptors), or --faux's (keyTableOf its entries). */
export interface KeyTable {
  readonly keys: Readonly<Record<string, readonly ProviderKey[]>>;
  readonly labels: Readonly<Record<string, string>>;
  readonly settings?: Readonly<Record<string, readonly ProviderSetting[]>>;
}

/** The key table of `entries` (the kind registry's PROVIDERS, each from its descriptor). */
export function keyTableOf(entries: readonly Pick<ProviderEntry, "id" | "label" | "keys" | "settings">[]): KeyTable {
  return {
    keys: Object.fromEntries(entries.map((entry) => [entry.id, entry.keys.map(({ name, option, required, picked }) => ({ name, option, required, ...(picked ? { picked } : {}) }))])),
    labels: Object.fromEntries(entries.map((entry) => [entry.id, entry.label])),
    settings: Object.fromEntries(entries.map((entry) => [entry.id, (entry.settings ?? []).map(({ name, option, default: fallback, required }) => ({ name, option, ...(fallback === undefined ? {} : { default: fallback }), ...(required ? { required } : {}) }))])),
  };
}

/** The names of `settings`' required ones (a descriptor's, ProviderSetting.required) that the server's `given` names no
 *  value for: each one leaves its provider not set up. */
export const missingSettings = (settings: readonly ProviderSetting[] | undefined, given: ProviderSettings = {}): string[] =>
  (settings ?? []).filter((setting) => setting.required && !(Object.prototype.hasOwnProperty.call(given, setting.name) && given[setting.name]?.trim())).map((setting) => setting.name);

/** Why a provider with required settings unset is not set up, in words naming them (the region of Archil's sandboxes). */
export const missingSettingsWords = (label: string, missing: readonly string[]): string =>
  `${label} needs its ${missing.join(" and ")} setting${missing.length > 1 ? "s" : ""}, and this server names none`;

/** Serve's table: every provider the computer package declares. */
export const KEY_TABLE: KeyTable = keyTableOf(PROVIDERS);

/** The computer providers' keys that are secrets: each name a descriptor declares that is named like a key (keyShaped:
 *  DAYTONA_API_KEY, MODAL_TOKEN_ID, AGENT37_SSH_KEY; not DAYTONA_API_URL or ORGO_WORKSPACE_ID). Each is on the launcher's
 *  list, so a key set where the server starts is held in memory (secrets.ts), never left in its environment. */
export const COMPUTER_KEY_NAMES: readonly string[] = [...new Set(PROVIDERS.flatMap((entry) => entry.keys.map((key) => key.name)).filter(keyShaped))];

const has = (record: object, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);
const labelOf = (providerId: string, table: KeyTable): string => (has(table.labels, providerId) ? table.labels[providerId]! : providerId);
const refused = (code: string, message: string): { ok: false; error: { code: string; message: string } } => ({ ok: false, error: { code, message } });

/** Why provider `providerId` is not set up, in words naming each required setting the server's `settings` give no value
 *  for (missingSettingsWords), or undefined: what providerOptions refuses it for, and what GET /v2/computers and the
 *  boxes say of it, so no view shows ready a provider no computer can be made of. */
export function unsetSettingsWhy(providerId: string, settings: ProviderSettings = {}, table: KeyTable = KEY_TABLE): string | undefined {
  const unset = missingSettings(table.settings && has(table.settings, providerId) ? table.settings[providerId] : undefined, settings);
  return unset.length > 0 ? missingSettingsWords(labelOf(providerId, table), unset) : undefined;
}

/**
 * Provider `providerId`'s create() options from its saved keys (by its descriptor's names) and the server's settings
 * (each of its descriptor's settings, by name, else its default). An id the table does not list is refused, naming the
 * providers it does.
 */
export function providerOptions(providerId: string, keys: Readonly<Record<string, string>>, settings: ProviderSettings = {}, table: KeyTable = KEY_TABLE): OptionsAnswer {
  // The table is every descriptor's (keyTableOf(PROVIDERS)), so an id it does not list is no provider at all.
  if (!has(table.keys, providerId)) return refused("unsupported", `${providerId} is not a computer provider: ${Object.keys(table.keys).join(", ")}`);
  const label = labelOf(providerId, table);
  const options: Record<string, string> = {};
  const missing: string[] = [];
  for (const key of table.keys[providerId]!) {
    const value = has(keys, key.name) ? keys[key.name] : undefined;
    if (typeof value === "string" && value.trim() !== "") options[key.option] = value;
    else if (key.required) missing.push(key.name);
  }
  if (missing.length > 0) {
    return refused("missing_key", `${label} needs ${missing.join(" and ")} saved: save ${missing.length > 1 ? "them" : "it"} in Settings → Computers (PUT /v2/computers/${providerId}/keys)`);
  }
  const unset = unsetSettingsWhy(providerId, settings, table);
  if (unset !== undefined) return refused("missing_setting", unset);
  return { ok: true, options: { ...options, ...settingOptions(providerId, settings, table) } };
}

/** The create() options provider `providerId`'s settings fill from the server's settings (each of its descriptor's
 *  settings, by name, else its default), with no key: what a provider is made with that is no secret (its connect). */
export function settingOptions(providerId: string, settings: ProviderSettings = {}, table: KeyTable = KEY_TABLE): Record<string, string> {
  const options: Record<string, string> = {};
  for (const setting of table.settings && has(table.settings, providerId) ? table.settings[providerId]! : []) {
    const given = has(settings, setting.name) ? settings[setting.name]?.trim() : undefined;
    const value = given || setting.default;
    if (value !== undefined && value !== "") options[setting.option] = value;
  }
  return options;
}

/**
 * Provider `providerId` of the registry, made from what `env` holds by its descriptor's names: its keys (KEY_TABLE, as
 * providerOptions takes them) and the server's own variables it reads (hostEnv: the gateway a server behind one reaches
 * the vendor through), as the claim's providers get them (workspace/computer-deps.ts). `fetch` stands in for the
 * provider's own where it takes one (the tests' fakes under faux). Refused, in words naming what to save, when a required
 * key is missing; `invalid`, in the provider's words, when it cannot be made from them.
 */
export async function providerFromEnv(providerId: string, env: NodeJS.ProcessEnv, { fetch: fetcher }: { fetch?: typeof fetch } = {}): Promise<KeyResult<ComputerProvider>> {
  const keys = Object.fromEntries((KEY_TABLE.keys[providerId] ?? []).flatMap((key) => (typeof env[key.name] === "string" && env[key.name] !== "" ? [[key.name, env[key.name] as string]] : [])));
  const options = providerOptions(providerId, keys);
  if (!options.ok) return options;
  const names = PROVIDERS.find((one) => one.id === providerId)?.hostEnv;
  const hostEnv = names ? { env: hostEnvOf(env, names) } : {};
  try {
    return { ok: true, value: await providerFor(providerId as never, { ...options.options, ...hostEnv, ...(fetcher ? { fetch: fetcher } : {}) } as never) };
  } catch (error) {
    return refused("invalid", scrub(messageOf(error), Object.values(keys)));
  }
}

/** `text` with every key value in `values` replaced by "[the key]", or "[the key]" whole where it still holds one of
 *  MIN_SECRET characters or more in a form no cut in place finds (split by a control character, a terminal sequence, a
 *  character that shows as a box: the redaction matcher, valueMatcher). */
function scrub(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of values) if (value.length >= 4) out = out.split(value).join("[the key]");
  const held = values.filter((value) => value.length >= MIN_SECRET);
  return held.length > 0 && valueMatcher(held)(out) ? "[the key]" : out;
}

/** A coded error of a provider's test in plain words: what happened, what to do, and the vendor's own words after. */
function wordsFor(code: string, providerId: string, said: string, table: KeyTable): string {
  const label = labelOf(providerId, table);
  const names = (table.keys[providerId] ?? []).filter((key) => key.required).map((key) => key.name).join(" and ");
  const vendor = said.trim() === "" ? "" : ` (the vendor said: ${said.trim()})`;
  switch (code) {
    case "unauthorized":
      return `${label} refused the saved key: check ${names || "its keys"} in Settings → Computers.${vendor}`;
    case "unreachable":
    case "timeout":
      return `${label} could not be reached: try again in a moment.${vendor}`;
    case "aborted":
      return `The test of ${label} was cancelled.`;
    case "refused":
    case "denied":
      return `${label} refused the request.${vendor}`;
    case "limit":
      return `${label} says the account is at a limit.${vendor}`;
    case "invalid":
      return `${label}'s settings are not valid.${vendor}`;
    case "unsupported":
      return `${label} can't be tested here.${vendor}`;
    // The computer package's one code for a vendor's own failure (ComputerErrorCode "vendor"), whatever the vendor.
    case "vendor":
      return `${label} answered with an error.${vendor}`;
    default:
      return `The test of ${label} failed.${vendor}`;
  }
}

const messageOf = (error: unknown): string => String((error as Error)?.message ?? error).replace(/\s+/g, " ").slice(0, 500);

/** Provider `providerId` made from its saved keys by its module's create(), with its label and the key values to scrub
 *  from its words; refused before anything is made when a required key is missing or it has no module here (`what`
 *  names the feature that isn't available). */
async function builtFrom(providerId: string, keys: Readonly<Record<string, string>>, factories: ProviderFactories, settings: ProviderSettings, table: KeyTable, what: string): Promise<KeyResult<{ provider: TestableProvider; label: string; values: string[] }>> {
  const made = providerOptions(providerId, keys, settings, table);
  if (!made.ok) return made;
  const label = labelOf(providerId, table);
  const values = Object.values(keys).filter((value): value is string => typeof value === "string");
  const create = has(factories, providerId) ? factories[providerId] : undefined;
  if (typeof create !== "function") return refused("unsupported", `${label}'s ${what} isn't available on this server yet.`);
  try {
    return { ok: true, value: { provider: await create(made.options), label, values } };
  } catch (error) {
    // The vendor's SDK is not installed here: its words name the package and the install step, and nothing else is wrong.
    if ((error as { code?: unknown } | null)?.code === SDK_MISSING) return refused(SDK_MISSING, scrub(messageOf(error), values));
    return refused("invalid", wordsFor("invalid", providerId, scrub(messageOf(error), values), table));
  }
}

/**
 * The values Settings offers for provider `providerId`'s picked key `keyName` (its descriptor key's picked), read by the
 * provider made from its saved keys (its keyChoices, by the option the key fills), never making a computer. ok with each
 * value and its words; else the provider's words (a key the vendor refused says which key to check), its code kept.
 * Nothing is made when a required key is missing; a key that is not picked is refused naming the ones that are.
 */
export async function keyChoices(
  providerId: string,
  keyName: string,
  { keys, signal }: { keys: Readonly<Record<string, string>>; signal?: AbortSignal },
  factories: ProviderFactories,
  settings: ProviderSettings = {},
  table: KeyTable = KEY_TABLE,
): Promise<KeyResult<KeyChoice[]>> {
  const key = (has(table.keys, providerId) ? table.keys[providerId]! : []).find((one) => one.name === keyName);
  const label = labelOf(providerId, table);
  if (!key?.picked) return refused("unsupported", `${label} offers no choices for ${keyName}`);
  // The key being picked is left out, so the provider reads the vendor's list rather than the value saved.
  const { [keyName]: _picked, ...others } = keys;
  const built = await builtFrom(providerId, others, factories, settings, table, "choices");
  if (!built.ok) return built;
  const { provider, values } = built.value;
  if (typeof provider?.keyChoices !== "function") return refused("unsupported", `${label}'s choices for ${keyName} aren't available on this server yet.`);
  let answer: KeyResult<KeyChoice[]>;
  try {
    answer = await provider.keyChoices(key.option, signal ? { signal } : {});
  } catch (error) {
    return refused("unreachable", wordsFor("unreachable", providerId, scrub(messageOf(error), values), table));
  }
  if (answer?.ok === true && Array.isArray(answer.value)) {
    return { ok: true, value: answer.value.filter((one) => typeof one?.value === "string" && typeof one.label === "string").map((one) => ({ value: one.value, label: scrub(one.label, values) })) };
  }
  const error = (answer as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  const code = typeof error?.code === "string" ? error.code : "error";
  const said = scrub(String(error?.message ?? ""), values);
  return refused(code, code === "denied" || code === "unauthorized" ? wordsFor("unauthorized", providerId, said, table) : said || wordsFor(code, providerId, "", table));
}

/**
 * Settings' "test connection" for `providerId` (the kind registry's TestConnection, and serve's ComputerRegistry.test):
 * the provider made from its saved keys by its module's create(), then its one account-level read. ok with the
 * provider's words on what it read; else its code kept and the words plain. Nothing is made when a required key is
 * missing or the provider has no module here.
 */
export async function testConnection(
  providerId: string,
  { keys, signal }: { keys: Readonly<Record<string, string>>; signal?: AbortSignal },
  factories: ProviderFactories,
  settings: ProviderSettings = {},
  table: KeyTable = KEY_TABLE,
): Promise<TestAnswer> {
  const built = await builtFrom(providerId, keys, factories, settings, table, "connection test");
  if (!built.ok) return built;
  const { provider, label, values } = built.value;
  if (typeof provider?.testConnection !== "function") return refused("unsupported", `${label}'s connection test isn't available on this server yet.`);
  let answer: KeyResult<{ detail: string }>;
  try {
    answer = await provider.testConnection(signal ? { signal } : {});
  } catch (error) {
    return refused("unreachable", wordsFor("unreachable", providerId, scrub(messageOf(error), values), table));
  }
  if (answer?.ok === true) return { ok: true, value: { detail: scrub(String(answer.value?.detail ?? ""), values) } };
  const code = typeof answer?.error?.code === "string" ? answer.error.code : "error";
  return refused(code, wordsFor(code, providerId, scrub(String(answer?.error?.message ?? ""), values), table));
}
