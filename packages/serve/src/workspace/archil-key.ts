// The default Archil account uses ARCHIL_API_KEY, then the sealed "archil.api_key" row.
// Each additional account uses its own environment variable and the region's published endpoints.
import { ARCHIL_API_KEY_ENV, ARCHIL_API_KEY_ROW, archilKeyEnv, type ArchilSettings, regionS3Url } from "../archil-settings.js";
import { envValue, type KeyEnv } from "../key-meta.js";
import { sealedAt, unsealColumn } from "../store/seal.js";
import type { SealedKeys } from "../store/store.js";
import { ArchilClaimRefused } from "./archil-claim.js";
import { type ArchilControlOptions, archilHasExec } from "./archil-mount-credential.js";

export { ARCHIL_API_KEY_ENV, archilKeyEnv };

/** Only a provider asking for the Archil account key gets the disk account. All other
 *  provider keys continue through their own reader. */
export function withArchilKey(read: (name: string) => Promise<string | undefined>, key: (() => string) | undefined) {
  return key === undefined ? read : async (name: string) => name === ARCHIL_API_KEY_ENV ? key() : read(name);
}

/** The key of an additional account, including one that used to be the default. */
export function regionalArchilKey(region: string, env: KeyEnv = {}): string {
  if (regionS3Url(region) === undefined) throw new ArchilClaimRefused(`Unknown Archil region ${region}.`);
  const name = archilKeyEnv(region);
  const key = envValue(env, name);
  if (key === undefined) throw new ArchilClaimRefused(`Set ${name} for Archil region ${region}.`);
  return key.trim();
}

/** A provider's keys, by this server's own reader `read`, for a machine in `region`: one account's key opens one region, so
 *  a region other than that of the server's disks (`disks`) has a key of its own, as its disks have (archilAccount). A
 *  server with no Archil disks has one account. */
export const machineKeys = (read: (name: string) => Promise<string | undefined>, region: string, disks: { readonly region: string } | undefined, env: KeyEnv) =>
  disks === undefined || disks.region === region ? read : withArchilKey(read, () => regionalArchilKey(region, env));

export interface ArchilKeyOptions {
  /** The server's environment. */
  readonly env?: KeyEnv;
  /** The store's sealed_keys rows. */
  readonly keys: Pick<SealedKeys, "get">;
  /** The server's seal key; undefined when it was started without one. */
  readonly sealKey: Buffer | undefined;
}

/** The account key and where it came from. */
export async function archilApiKey(options: ArchilKeyOptions): Promise<{ value: string; source: "env" | "console" }> {
  const fromEnv = envValue(options.env ?? {}, ARCHIL_API_KEY_ENV);
  if (fromEnv !== undefined) return { value: fromEnv.trim(), source: "env" };
  const { sealKey } = options;
  if (sealKey === undefined) {
    throw new ArchilClaimRefused(`This server was started without its seal key, so it can't open the saved ${ARCHIL_API_KEY_ROW} key: start it with the key it keeps, or set ${ARCHIL_API_KEY_ENV}.`);
  }
  const sealed = await options.keys.get(ARCHIL_API_KEY_ROW);
  if (sealed === undefined) throw new ArchilClaimRefused(`no ${ARCHIL_API_KEY_ROW} key is saved on this server: save ${ARCHIL_API_KEY_ENV} in the server's Archil settings (PUT /v2/workspace/archil), or set it in the server's environment.`);
  try {
    return { value: unsealColumn(sealKey, sealedAt.sealedKey(ARCHIL_API_KEY_ROW), sealed).toString("utf8").trim(), source: "console" };
  } catch {
    throw new ArchilClaimRefused(`the saved ${ARCHIL_API_KEY_ROW} key does not open under this server's seal key (it was saved under another key, or for another row): save it again.`);
  }
}

export interface ArchilAccountOptions {
  readonly defaults: ArchilSettings;
  readonly store: { readonly sealedKeys: Pick<SealedKeys, "get"> };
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
  const home = region === defaults.region;
  const s3Url = home ? defaults.s3Url : regionS3Url(region);
  if (s3Url === undefined) throw new ArchilClaimRefused(`Unknown Archil region ${region}.`);
  const value = home ? (await archilApiKey({ env, keys: store.sealedKeys, sealKey })).value : regionalArchilKey(region, env);
  const control = { region, key: () => value, ...(options.control?.baseUrl ? { baseUrl: options.control.baseUrl } : {}), ...(options.control?.fetch ? { fetch: options.control.fetch } : {}) };
  return { ...defaults, region, s3Url, control, hasExec: archilHasExec(region) };
}
