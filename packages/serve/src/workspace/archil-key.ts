// Archil account resolution for the server and runner. The default keeps ARCHIL_API_KEY and the sealed
// "archil.api_key" row. Each additional region has its own pair. A non-empty environment value wins over
// the corresponding sealed row. A refusal names only what to set. The caller supplies the environment.
import { ARCHIL_API_KEY_ROW, ARCHIL_SETTINGS_KEY, type ArchilSettings, archilSettingsIssues, archilSettingsOf, regionS3Url } from "../archil-settings.js";
import type { KeyEnv } from "../key-meta.js";
import { envValue } from "../key-meta.js";
import { putSealedKey, removeSealedKey } from "../server-keys.js";
import { sealedAt, unsealColumn } from "../store/seal.js";
import type { SealedKeys, Settings } from "../store/store.js";
import { ArchilClaimRefused } from "./archil-claim.js";
import { type ArchilControlOptions, archilHasExec } from "./archil-mount-credential.js";

/** The environment variable that sets the account key. */
export const ARCHIL_API_KEY_ENV = "ARCHIL_API_KEY";

/** Each additional account has its own environment variable and its own sealed row. */
export const archilKeyEnv = (region: string): string => `${ARCHIL_API_KEY_ENV}_${region.toUpperCase().replaceAll("-", "_")}`;
const regionalKeyRow = (region: string): string => `${ARCHIL_API_KEY_ROW}.${region}`;
const regionalSettingsRow = (region: string): string => `${ARCHIL_SETTINGS_KEY}.region.${region}`;

/** Only the published control planes have additional accounts. A bad or mismatched settings row must
 *  never send the regional key to an endpoint borrowed from another account. */
function regionalSettings(region: string, row: unknown): ArchilSettings {
  if (regionS3Url(region) === undefined) throw new ArchilClaimRefused(`Unknown Archil region ${region}.`);
  const given = (row === undefined ? { region } : row) as Record<string, unknown>;
  if (given?.region !== region || archilSettingsIssues(given).length > 0) throw new ArchilClaimRefused(`Invalid Archil settings for region ${region}.`);
  return archilSettingsOf(given);
}

/** Save a second account without changing Mode 2 or its default. Only the sealed row holds the key. */
export async function saveArchilRegion(
  store: { settings: Pick<Settings, "put">; sealedKeys: Pick<SealedKeys, "put" | "remove"> },
  sealKey: Buffer, settings: ArchilSettings, key: string | null,
): Promise<void> {
  const { region } = settings;
  const checked = regionalSettings(region, settings);
  if (key !== null && !key.trim()) throw new ArchilClaimRefused(`Set a non-empty ${archilKeyEnv(region)} or remove it.`);
  if (key === null) await removeSealedKey(store, regionalKeyRow(region));
  else await putSealedKey(store, sealKey, regionalKeyRow(region), key);
  await store.settings.put(regionalSettingsRow(region), checked);
}

export interface ArchilKeyOptions {
  /** The server's environment. */
  readonly env?: KeyEnv;
  /** The store's sealed_keys rows. */
  readonly keys: Pick<SealedKeys, "get">;
  /** The server's seal key; undefined when it was started without one. */
  readonly sealKey: Buffer | undefined;
}

/** The account key and where it came from. */
export async function archilApiKey(options: ArchilKeyOptions, extraRegion?: string): Promise<{ value: string; source: "env" | "console" }> {
  const name = extraRegion === undefined ? ARCHIL_API_KEY_ENV : archilKeyEnv(extraRegion);
  const row = extraRegion === undefined ? ARCHIL_API_KEY_ROW : regionalKeyRow(extraRegion);
  const fromEnv = envValue(options.env ?? {}, name);
  if (fromEnv !== undefined) return { value: fromEnv.trim(), source: "env" };
  const { sealKey } = options;
  if (sealKey === undefined) {
    throw new ArchilClaimRefused(`This server was started without its seal key, so it can't open the saved ${row} key: start it with the key it keeps, or set ${name}.`);
  }
  const sealed = await options.keys.get(row);
  if (sealed === undefined) {
    if (extraRegion !== undefined) throw new ArchilClaimRefused(`no ${row} key is saved on this server: set ${name} for Archil region ${extraRegion}.`);
    throw new ArchilClaimRefused(`no ${row} key is saved on this server: save ${name} in the server's Archil settings (PUT /v2/workspace/archil), or set it in the server's environment.`);
  }
  try {
    return { value: unsealColumn(sealKey, sealedAt.sealedKey(row), sealed).toString("utf8").trim(), source: "console" };
  } catch {
    throw new ArchilClaimRefused(`the saved ${row} key does not open under this server's seal key (it was saved under another key, or for another row): save it again.`);
  }
}

export interface ArchilAccountOptions {
  readonly defaults: ArchilSettings;
  readonly store: { readonly settings: Pick<Settings, "get">; readonly sealedKeys: Pick<SealedKeys, "get"> };
  readonly env?: KeyEnv;
  readonly sealKey: Buffer | undefined;
  readonly control?: Pick<ArchilControlOptions, "baseUrl" | "fetch">;
}

/** One account for all operations on a disk. The key stays behind the control plane's callback. */
export interface ArchilAccount extends ArchilSettings {
  readonly control: Omit<ArchilControlOptions, "key"> & { readonly key: () => string };
  readonly hasExec: boolean;
}

export async function archilAccount(region: string, options: ArchilAccountOptions): Promise<ArchilAccount> {
  const { defaults, store, sealKey, env } = options;
  const extra = region !== defaults.region;
  const settings = extra ? regionalSettings(region, await store.settings.get(regionalSettingsRow(region))) : defaults;
  const { value } = await archilApiKey({ env, keys: store.sealedKeys, sealKey }, extra ? region : undefined);
  const control = { region, key: () => value, ...(options.control?.baseUrl ? { baseUrl: options.control.baseUrl } : {}), ...(options.control?.fetch ? { fetch: options.control.fetch } : {}) };
  return { ...settings, control, hasExec: archilHasExec(region) };
}
