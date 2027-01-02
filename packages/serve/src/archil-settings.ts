// The default Archil account (Mode 2): the account key's region, the region's S3 URL and an optional pinned
// exec image (absent: DEFAULT_ARCHIL_EXEC_IMAGE), kept as one row in store.settings. Only this account can use a
// saved key (server-keys.ts). Additional accounts use environment keys and share the pinned exec image.
// A computer's mount credential is minted per run from the account key. No disk token is kept.
// Mode 2 = these settings present; absent, the server is in Mode 1 (a
// local folder). The owner sets them through the Archil routes (archil-routes.ts), or the operator in the server's
// environment (ARCHIL_SETTINGS_ENV), which wins over a saved row as ARCHIL_API_KEY wins over the saved key, and is never
// written to the store: unset again, the saved row (or Mode 1) is back.
//
// There is no server-wide disk: every agent has its own (agentDiskOf), made on its first run that needs it, and a run's
// launch may name another (a disk per customer: run-launch.ts archilDisk), which belongs to the first workspace whose
// run names it (launchDiskHolder). A row saved before that still names a
// `diskId`: it is dropped on read, and no agent uses that disk.
import { createHash, randomBytes } from "node:crypto";
import { ApiError, type InputIssue } from "./errors.js";
import { ARCHIL_API_KEY_ROW, envValue, type KeyEnv } from "./key-meta.js";
import { errLine } from "./line-out.js";
import { logLine } from "./print.js";
import type { Claim, Runs, Settings } from "./store/index.js";
import type { LaunchDisk } from "./run-launch.js";
import { pinnedImage } from "./workspace/archil-disk.js";
import { ARCHIL_CONTROL_URLS, archilHasExec } from "./workspace/archil-mount-credential.js";

/** The settings key the Archil configuration lives under in store.settings. */
export const ARCHIL_SETTINGS_KEY = "archil";
export { ARCHIL_API_KEY_ROW };
/** The exec image a Mode 2 server runs commands in when the owner saved none: Docker's official
 *  `buildpack-deps:trixie-scm` (Debian 13 with git 2.47.3, GNU coreutils, perl-base, grep, sed, mawk, diffutils and
 *  findutils; no ripgrep), pinned to the multi-arch index digest Docker Hub served for that tag on 2026-11-11. Archil's
 *  own default exec image has git 2.34.1, and a shell under a bash policy runs git only at 2.43 or later (bash-read-only.ts
 *  POLICY_GIT_FLOOR), so a read-only agent there would get no git. Its git was read from the top layer's
 *  /var/lib/dpkg/status for amd64 and arm64 alike (`git 1:2.47.3-0+deb13u1`). To move it, read the tag's index digest
 *  again (an anonymous pull token from auth.docker.io for `repository:library/buildpack-deps:pull`, then a HEAD of
 *  registry-1.docker.io/v2/library/buildpack-deps/manifests/trixie-scm accepting an OCI index: its
 *  `docker-content-digest`), check the git its layers hold, and put it here. An image the owner saved replaces it. */
export const DEFAULT_ARCHIL_EXEC_IMAGE = "buildpack-deps@sha256:4f34e1d673fdb65371de9f88bdd32c4e30152fe692b35604aef5c0b3c0e6da10";

export interface ArchilSettings {
  /** The account key's region determines the control plane for this account's disks. */
  readonly region: string;
  /** The region's S3 endpoint (the disks' file API): the one given, else the region's (regionS3Url). */
  readonly s3Url: string;
  /** A pinned image for the disk's exec, when the owner set one; absent, DEFAULT_ARCHIL_EXEC_IMAGE. */
  readonly image?: string;
}

/** The S3 endpoint of each region Serve knows. As in the Archil SDK (`disk` 1.12.0), replace the control-plane host's leading
 *  `control.` with `s3.`. */
export const ARCHIL_S3_URLS: Readonly<Record<string, string>> = Object.freeze(Object.fromEntries(
  Object.entries(ARCHIL_CONTROL_URLS).map(([region, control]) => [region, control.replace(/^https:\/\/control\./, "https://s3.")])));

/** Region `region`'s S3 endpoint, or undefined when serve doesn't know the region. */
export const regionS3Url = (region: string): string | undefined => (Object.hasOwn(ARCHIL_S3_URLS, region) ? ARCHIL_S3_URLS[region] : undefined);

/** The known regions, as a refusal names them: "a, b and c". */
const KNOWN_REGIONS = Object.keys(ARCHIL_S3_URLS).join(", ").replace(/, ([^,]+)$/, " and $1");

/** The environment variable that sets each field, for a server whose operator sets Mode 2 where it is started (a headless
 *  deploy, where no owner's session can save it). The region is required; the S3 URL only for a region serve doesn't know
 *  (regionS3Url), and one given for a known region is used over the region's; the image is optional. */
export const ARCHIL_SETTINGS_ENV = { region: "AGENTRUN_ARCHIL_REGION", s3Url: "AGENTRUN_ARCHIL_S3_URL", image: "AGENTRUN_ARCHIL_IMAGE" } as const;
export const ARCHIL_API_KEY_ENV = "ARCHIL_API_KEY";
export const archilKeyEnv = (region: string): string => `${ARCHIL_API_KEY_ENV}_${region.toUpperCase().replaceAll("-", "_")}`;
export const ARCHIL_PLACEMENT_ENV = "AGENTRUN_ARCHIL_PLACEMENT";
/** Placement opts the server and runner into writing regional disk records. A default account alone doesn't. */
export const archilPlacementEnabled = (env: KeyEnv = {}): boolean => envValue(env, ARCHIL_PLACEMENT_ENV) !== undefined;

/** Deleting an agent also deletes its folder, agents/<agent>, on its workspace's disk (archil-routes.ts removeAgentFolder).
 *  Off unless set to 1: the folder stays, and the log names it. */
export const DELETE_AGENT_FOLDERS_ENV = "AGENTRUN_WORKSPACE_DISK_DELETE_AGENT_FOLDERS";
export const deletesAgentFolders = (env: KeyEnv = {}): boolean => envValue(env, DELETE_AGENT_FOLDERS_ENV)?.trim() === "1";

/** A disk or box can outlive a placement change. Keep its account while any regional key is configured.
 *  Look up the known names directly because the launcher can supply non-enumerable keys. */
export function archilRegionsEnabled(env: KeyEnv = {}): boolean {
  return archilPlacementEnabled(env) || Object.keys(ARCHIL_S3_URLS).some(region => envValue(env, archilKeyEnv(region)) !== undefined);
}

/** The Archil settings in the server's environment are not whole or not right: the start stops, in these words. */
export class ArchilSettingsEnvInvalid extends Error {
  override readonly name = "ArchilSettingsEnvInvalid";
}

/** A refusal the runner can report on the run, including a disk change while a claim waited. */
export class ArchilClaimRefused extends Error {
  override name = "ArchilClaimRefused";
}

/** Only new disks use placement. A typo must not silently put a disk in the default region. */
export function archilPlacement(env: KeyEnv): Partial<Record<DiskKind, string>> {
  const value = envValue(env, ARCHIL_PLACEMENT_ENV);
  const rules: Partial<Record<DiskKind, string>> = {};
  if (value === undefined) return rules;
  for (const part of value.split(",")) {
    const [kind, region, extra] = part.split("=").map((item) => item.trim());
    if ((kind !== "workspace" && kind !== "agent" && kind !== "user" && kind !== "team") ||
        !region || !regionS3Url(region) || extra !== undefined || Object.hasOwn(rules, kind)) {
      throw new ArchilSettingsEnvInvalid(`${ARCHIL_PLACEMENT_ENV} takes comma-separated kind=region pairs, once per kind (workspace, agent, user or team), with a region from ${KNOWN_REGIONS}.`);
    }
    rules[kind] = region;
  }
  return rules;
}

const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** What is wrong with each settings field given, by the one rule the PUT and the environment share: a region, an https
 *  S3 URL (left out, the region's, for a region serve knows), and an image, when given, pinned by digest. Empty when every
 *  field is right. */
export function archilSettingsIssues(given: Readonly<Record<string, unknown>>): InputIssue[] {
  const issues: InputIssue[] = [];
  const region = nonEmpty(given.region) ? given.region.trim() : undefined;
  if (region === undefined) issues.push({ field: "region", reason: "required", message: "region is the account key's Archil region, a non-empty string" });
  const known = region === undefined ? undefined : regionS3Url(region);
  if (given.s3Url === undefined) {
    if (region !== undefined && known === undefined) issues.push({ field: "s3Url", reason: "required", message: `s3Url is needed for the region ${region}: serve knows the S3 URL of ${KNOWN_REGIONS} only, so give this region's https S3 URL` });
  } else if (!nonEmpty(given.s3Url) || !URL.canParse(given.s3Url) || new URL(given.s3Url).protocol !== "https:") {
    issues.push({ field: "s3Url", reason: "invalid", message: `s3Url is the region's S3 endpoint, an https URL${known === undefined ? "" : `: for ${region} it is ${known}`}` });
  }
  if (given.image !== undefined) {
    try {
      pinnedImage({ baseImage: given.image });
    } catch {
      issues.push({ field: "image", reason: "invalid", message: "image is pinned by digest: <name>@sha256:<64 hex>" });
    }
  }
  return issues;
}

/** The settings of fields archilSettingsIssues found right: an S3 URL left out is the region's. */
export function archilSettingsOf(given: Readonly<Record<string, unknown>>): ArchilSettings {
  const region = (given.region as string).trim();
  return { region, s3Url: given.s3Url !== undefined ? (given.s3Url as string) : regionS3Url(region)!, ...(given.image !== undefined ? { image: given.image as string } : {}) };
}

/** Where settings' S3 URL came from: "region" when it is the region's own (regionS3Url), else "given". */
export const s3UrlFromOf = (settings: ArchilSettings): "region" | "given" => (settings.s3Url === regionS3Url(settings.region) ? "region" : "given");

/** The Archil settings the server's environment sets, or undefined when it sets none of ARCHIL_SETTINGS_ENV. A variable
 *  set without the region, or a value the PUT would refuse (no S3 URL for a region serve doesn't know), is
 *  ArchilSettingsEnvInvalid naming each variable, never a half-configured Mode 2. The environment is passed in:
 *  process.env is never read here. */
export function archilSettingsFromEnv(env: KeyEnv): ArchilSettings | undefined {
  archilPlacement(env);
  const given: Record<string, string> = {};
  for (const [field, name] of Object.entries(ARCHIL_SETTINGS_ENV)) {
    const value = envValue(env, name);
    if (value !== undefined) given[field] = value.trim();
  }
  const set = Object.keys(given);
  if (set.length === 0) return undefined;
  const named = set.map((field) => ARCHIL_SETTINGS_ENV[field as keyof typeof ARCHIL_SETTINGS_ENV]);
  if (given.region === undefined) throw new ArchilSettingsEnvInvalid(`This server is started with ${named.join(", ")} but not ${ARCHIL_SETTINGS_ENV.region}: set ${ARCHIL_SETTINGS_ENV.region} (and ${ARCHIL_SETTINGS_ENV.s3Url} for a region other than ${KNOWN_REGIONS}) to keep run folders on Archil (Mode 2), or none of them.`);
  const issues = archilSettingsIssues(given);
  if (issues.length) throw new ArchilSettingsEnvInvalid(`This server's Archil settings in its environment are not right: ${issues.map((issue) => issue.message.replace(/^\w+/, ARCHIL_SETTINGS_ENV[issue.field as keyof typeof ARCHIL_SETTINGS_ENV])).join("; ")}.`);
  return archilSettingsOf(given);
}

/** The Archil settings in force, or undefined when there are none (Mode 1): the server's environment's (`env`), else the
 *  row the owner saved. A row that is not the expected shape reads as undefined, never a half-configured Mode 2; a field
 *  it no longer keeps (an old row's `diskId`) is dropped. */
export async function loadArchilSettings(store: { settings: Pick<Settings, "get"> }, env: KeyEnv = {}): Promise<ArchilSettings | undefined> {
  const fromEnv = archilSettingsFromEnv(env);
  if (fromEnv !== undefined) return fromEnv;
  const read = await store.settings.get(ARCHIL_SETTINGS_KEY);
  if (typeof read !== "object" || read === null) return undefined;
  const { region, s3Url, image } = read as Record<string, unknown>;
  if (typeof region !== "string" || typeof s3Url !== "string" || (image !== undefined && typeof image !== "string")) return undefined;
  return { region, s3Url, ...(image !== undefined ? { image } : {}) };
}

/** Saves the Archil settings (Mode 2), replacing any kept. */
export async function saveArchilSettings(store: { settings: Pick<Settings, "put"> }, settings: ArchilSettings): Promise<void> {
  await store.settings.put(ARCHIL_SETTINGS_KEY, {
    region: settings.region,
    s3Url: settings.s3Url,
    ...(settings.image !== undefined ? { image: settings.image } : {}),
  });
}

/** Removes the Archil settings (back to Mode 1). */
export async function clearArchilSettings(store: { settings: Pick<Settings, "remove"> }): Promise<void> {
  await store.settings.remove(ARCHIL_SETTINGS_KEY);
}

/** The Archil region of a Mode 2 server (its settings, `archil`) where the region has no serverless exec
 *  (archil-mount-credential.ts archilHasExec): a run there with no computer that mounts its folder has no shell
 *  (resolve-computer.ts shellPlaceOf). Undefined in Mode 1 (`archil` undefined) and where the region has exec. */
export const noExecRegionOf = (archil: { readonly region: string } | undefined): string | undefined => (archil !== undefined && !archilHasExec(archil.region) ? archil.region : undefined);

/** A stand-alone sandbox's region does not switch the server's folders to Archil. In disk mode the account key
 *  belongs to the disk region, so that region always wins. Unknown or exec-less stand-alone regions offer nothing. */
export const ARCHIL_COMPUTER_REGION_ENV = "AGENTRUN_COMPUTER_ARCHIL_REGION";
export function archilProviderSettings(archil: { readonly region: string } | undefined, env: KeyEnv = process.env): Readonly<Record<string, string>> {
  if (archil) return noExecRegionOf(archil) === undefined ? { archilRegion: archil.region } : {};
  const region = envValue(env, ARCHIL_COMPUTER_REGION_ENV)?.trim();
  return region && regionS3Url(region) && archilHasExec(region) ? { archilRegion: region } : {};
}

/** The region of the computers that exist already which this server opens (RunCreate `computer`): the operator's for
 *  computers (ARCHIL_COMPUTER_REGION_ENV), also where the runs' folders are on Archil disks in another region, else those
 *  disks' own (`disks`). Undefined where there is neither. A start alone asks it: the run's launch keeps the answer.
 *  Throws ArchilSettingsEnvInvalid on a region no sandbox can be in. */
export function existingMachineRegion(disks: { readonly region: string } | undefined, env: KeyEnv): string | undefined {
  const named = envValue(env, ARCHIL_COMPUTER_REGION_ENV)?.trim();
  const region = named ?? disks?.region;
  if (region === undefined) return undefined;
  const known = named === undefined || regionS3Url(named) !== undefined;
  if (known && archilHasExec(region)) return region;
  const why = !known ? `${ARCHIL_COMPUTER_REGION_ENV} is ${region}, which is no Archil region this server knows` : `${named === undefined ? "this server's disks are" : `${ARCHIL_COMPUTER_REGION_ENV} is`} in ${region}, where Archil has no sandboxes`;
  throw new ArchilSettingsEnvInvalid(`Computers that exist already can't be opened: ${why}. Set ${ARCHIL_COMPUTER_REGION_ENV} to the region they are in: ${Object.keys(ARCHIL_S3_URLS).filter(archilHasExec).join(", ")}.`);
}

/** The server's provider settings `given`, for a machine in `region`, whatever region the run's own folder gave them. */
export const machineRegionSettings = (given: Readonly<Record<string, string | undefined>> | undefined, region: string): Readonly<Record<string, string | undefined>> => ({ ...given, archilRegion: region });

/** The server's provider settings `given` with Archil's region over them (archilProviderSettings): what every maker of
 *  a provider passes providerOptions, so a sandbox can be ended the way it was made. */
export function withArchilRegion(given: Readonly<Record<string, string | undefined>> | undefined, disk: { readonly region: string } | undefined, env: KeyEnv = process.env): Readonly<Record<string, string | undefined>> {
  const settings = { ...given };
  // An exec-less disk must also cancel a region carried over from the server's offers.
  if (disk && archilRegionsEnabled(env)) delete settings.archilRegion;
  return { ...settings, ...archilProviderSettings(disk, env) };
}

/** Stand-alone claims have always read their computer region from the runner process. Only
 *  a regional deployment selects the account from the environment supplied to the claim. */
export const claimArchilEnv = (env: KeyEnv = process.env): KeyEnv => archilRegionsEnabled(env) ? env : process.env;

/** A stand-alone Archil box also needs its own region kept across a change to the server's settings. */
export const archilBoxRegion = (settings?: Readonly<Record<string, string | undefined>>): string | undefined => settings?.archilRegion;

/** The server's provider settings `given` with Archil's region over them (withArchilRegion), read now from the
 *  store's row or the environment (loadArchilSettings): what every maker of a provider outside a claim (the janitor's
 *  sweeps, a run's end) hands providerOptions, so an Archil sandbox a claim made can be ended the way it was made. A
 *  store with no settings, or one that can't be read, adds none. */
export async function providerSettingsNow(given: Readonly<Record<string, string | undefined>> | undefined, store: { readonly settings?: Pick<Settings, "get"> | undefined }, env: KeyEnv = {}): Promise<Readonly<Record<string, string | undefined>>> {
  const archil = store.settings ? await loadArchilSettings({ settings: store.settings }, env).catch(() => undefined) : archilSettingsFromEnv(env);
  return withArchilRegion(given, archil, env);
}

/** Why a run with no computer has no shell on a Mode 2 server whose Archil region `region` has no serverless exec
 *  (noExecRegionOf), in the words each refusal and note of it starts from. */
export const noExecWords = (region: string): string => `this server's Archil region ${region} has no serverless exec`;

/** What an agent's owner, or its run, is told for the same thing: what it means for the agent, with no word of the
 *  infrastructure behind it (the region is the operator's, said in the start banner by noExecWords). */
export const NO_SHELL_WORDS = "agents without a computer have no shell on this server";

/** Whether the server is in Mode 2 (the Archil settings are set, in `env` or saved). */
export async function inArchilMode(store: { settings: Pick<Settings, "get"> }, env: KeyEnv = {}): Promise<boolean> {
  return (await loadArchilSettings(store, env)) !== undefined;
}

// ---- the agent's own disk -----------------------------------------------------------------------------------------

/** An Archil disk id as Archil's API returns and addresses them: dsk-<16 hex digits>. */
export const ARCHIL_DISK_ID = /^dsk-[0-9a-f]{16}$/;

export type DiskKind = "agent" | "workspace" | "user" | "team";
export interface ArchilDiskRecord<K extends DiskKind = DiskKind> {
  readonly diskId: string;
  readonly region: string;
  /** Requests with no workspace share the workspace whose id is null. */
  readonly scope: { readonly kind: K; readonly id: K extends "workspace" ? string | null : string };
  /** Archil has not yet reported this disk available. */
  readonly pending?: true;
}

/** The settings row's disk id, after checking that the row belongs to `scope`. Resolves no region. */
async function savedDisk(store: { settings: Pick<Settings, "get"> }, key: string, scope: ArchilDiskRecord["scope"]) {
  const read = await store.settings.get(key);
  const row = typeof read === "object" && read !== null ? read as Record<string, unknown> : {};
  if (typeof row.diskId !== "string" || !ARCHIL_DISK_ID.test(row.diskId)) return undefined;
  const saved = row.scope as { kind?: unknown; id?: unknown } | undefined;
  if (saved !== undefined && (saved?.kind !== scope.kind || saved.id !== scope.id)) throw new ApiError("unavailable", `The saved Archil disk has a different scope from its settings row ${key}.`);
  return { read, row, diskId: row.diskId };
}

/** The settings key determines ownership. Keep track of whether the row actually named a region.
 *  Updating a flag must preserve that binding even after placement has been turned off, while
 *  legacy rows still use the default region without writing it back. */
export async function storedDiskRow<K extends DiskKind>(
  store: { settings: Pick<Settings, "get"> }, key: string, scope: ArchilDiskRecord<K>["scope"], defaultRegion?: string, placement = false,
) {
  const saved = await savedDisk(store, key, scope);
  if (!saved) return undefined;
  const { read, row, diskId } = saved;
  const region = row.region === undefined || (!placement && !nonEmpty(row.region)) ? defaultRegion ?? (await loadArchilSettings(store))?.region : row.region;
  if (!nonEmpty(region)) throw new ApiError("unavailable", `The Archil disk in settings row ${key} has no usable region.`);
  const disk: ArchilDiskRecord<K> & { readonly removing?: true } = {
    diskId, region, scope, ...(row.pending === true ? { pending: true } : {}), ...(row.removing === true ? { removing: true } : {}),
  };
  return { disk, regional: nonEmpty(row.region), value: read };
}

/** The disk agentrun made for an agent, stored on the agent (never its revision: a rollback moves no files). `removing`:
 *  DELETE /v2/agents/{id}/archil has begun removing it, so no launch takes it and no claim mounts it. */
export interface AgentDisk extends ArchilDiskRecord<"agent"> {
  readonly removing?: true;
}

/** The settings key agent `agentId`'s disk is stored under. */
export const agentDiskKey = (agentId: string): string => `${ARCHIL_SETTINGS_KEY}.agent.${agentId}`;

export function agentDiskRow(store: { settings: Pick<Settings, "get"> }, agentId: string, defaultRegion?: string, placement = false) {
  return storedDiskRow(store, agentDiskKey(agentId), { kind: "agent", id: agentId }, defaultRegion, placement);
}

/** The id of the disk stored on agent `agentId`, without resolving its region. A legacy row names no region and the
 *  default region can live only in the runner's environment, so a reader that needs the identity alone must not ask. */
export async function agentDiskIdOf(store: { settings: Pick<Settings, "get"> }, agentId: string): Promise<string | undefined> {
  return (await savedDisk(store, agentDiskKey(agentId), { kind: "agent", id: agentId }))?.diskId;
}

/** The disk stored on agent `agentId`, or undefined when it has none yet (made on its first run that uses it). */
export async function agentDiskOf(store: { settings: Pick<Settings, "get"> }, agentId: string, defaultRegion?: string, placement = false): Promise<AgentDisk | undefined> {
  return (await agentDiskRow(store, agentId, defaultRegion, placement))?.disk;
}

/** Readiness and creation use the same account. A recorded disk, including a legacy disk
 *  resolved in the default account, stays put when a placement rule changes. */
export function placedDiskRegion(kind: "agent" | "workspace", recorded: string | undefined, defaults: ArchilSettings, env: KeyEnv): string {
  return recorded ?? archilPlacement(env)[kind] ?? defaults.region;
}

/** A pinned launch keeps its region. Only a new agent disk consults placement. An external disk
 *  named by id alone belongs to the default account. */
export async function runDiskRegion(store: { settings: Pick<Settings, "get"> }, agentId: string, launch: LaunchDisk | undefined, defaults: ArchilSettings, env: KeyEnv = {}): Promise<string> {
  if (launch && launch.kind !== "agent") return launch.region ?? defaults.region;
  const stored = await agentDiskOf(store, agentId, defaults.region, archilPlacementEnabled(env));
  return placedDiskRegion("agent", stored?.region ?? launch?.region, defaults, env);
}

/** The agents whose own disk (agentDiskOf) is `diskId`, in settings key order. */
export async function agentsOnDisk(store: { settings: Pick<Settings, "all"> }, diskId: string): Promise<string[]> {
  const prefix = agentDiskKey("");
  const rows = await store.settings.all({ prefix, diskId });
  return rows.filter((row) => typeof row.value === "object" && row.value !== null && (row.value as Record<string, unknown>).diskId === diskId).map((row) => row.key.slice(prefix.length));
}

/** Stores `disk` on agent `agentId`, as removing when it says so. */
export async function storeAgentDisk(store: { settings: Pick<Settings, "put"> }, agentId: string, disk: Omit<AgentDisk, "scope">, placement = false): Promise<void> {
  await store.settings.put(agentDiskKey(agentId), {
    diskId: disk.diskId, ...(placement ? { region: disk.region, scope: { kind: "agent", id: agentId } } : {}),
    ...(disk.removing ? { removing: true } : {}), ...(disk.pending ? { pending: true } : {}),
  });
}

/** A disk selected at claim time, after the run's immutable launch was written. */
export const runDiskKey = (runId: string): string => `${ARCHIL_SETTINGS_KEY}.run.${runId}`;

export const UNUSED_DISK_PREFIX = `${ARCHIL_SETTINGS_KEY}.unused-disk.`;
const unusedDiskKey = (region: string, diskId: string) => `${UNUSED_DISK_PREFIX}${region}.${diskId}`;

/** A launch can claim a disk by id before its creator finishes placement. As in launchDiskHolder,
 *  runs from before bindings were recorded count too, including purged runs. Never bind a disk here. */
async function launchUsesDisk(store: { settings: Pick<Settings, "get">; runs: Pick<Runs, "list"> }, diskId: string): Promise<boolean> {
  return await store.settings.get(launchDiskKey(diskId)) !== undefined ||
    (await store.runs.list({ disk: diskId, purged: true, limit: 1 })).length > 0;
}

/** A published disk cancels cleanup. A missing owner leaves only the cleanup record eligible
 *  for expiry. Only a different disk in the owner row permits deletion. */
export async function unusedDiskOf(store: { settings: Pick<Settings, "get">; runs: Pick<Runs, "list"> }, key: string, value: unknown, defaultRegion?: string) {
  const { diskId, region, scope } = (value ?? {}) as Partial<ArchilDiskRecord>;
  const owner = scope?.kind === "agent" && nonEmpty(scope.id) ? agentDiskKey(scope.id)
    : scope?.kind === "workspace" && (scope.id === null || nonEmpty(scope.id)) ? workspaceDiskKey(scope.id) : undefined;
  if (!owner || !scope || !nonEmpty(diskId) || !ARCHIL_DISK_ID.test(diskId) || !nonEmpty(region) ||
      key !== unusedDiskKey(region, diskId)) throw new Error("invalid unused disk record");
  if (await launchUsesDisk(store, diskId)) return undefined;
  const current = await storedDiskRow(store, owner, scope, defaultRegion, true);
  if (!current) {
    // An unreadable id also gives undefined. Keep that record for repair.
    if (await store.settings.get(owner) === undefined) return "missing" as const;
    throw new Error(`cannot confirm a different disk in ${owner}`);
  }
  return current.disk.diskId === diskId ? undefined : { diskId, region, owner };
}

/** Archil's delete and the settings read cannot be atomic. Flag an owner that now points at the
 *  deleted disk, even if the new row has no region. A read failure cannot undo a confirmed delete. */
export async function checkDeletedDisk(
  settings: Pick<Settings, "get">, { diskId, region, owner }: { diskId: string; region: string; owner: string },
  log: (line: string) => void = line => errLine(line, "error"),
): Promise<void> {
  let row: unknown;
  try {
    row = await settings.get(owner);
  } catch {
    log(logLine("archil_disk_delete_check_failed", { diskId, region, level: "error" }));
    return;
  }
  if ((row as { diskId?: unknown } | undefined)?.diskId === diskId) {
    log(logLine("archil_published_disk_deleted", { diskId, region, level: "error" }));
  }
}

/** Publish a new disk before waiting for availability. Concurrent creators normally get the same
 *  disk by name. An older writer can win with just the id and pending flag. Fill in its metadata
 *  only while it still names the same disk and has not started removing it. Discard a disk
 *  only on a confirmed loss to a different disk. A failed write may have committed. */
export async function storePendingDisk(
  store: { settings: Pick<Settings, "get" | "putIfAbsent" | "replaceIf">; runs: Pick<Runs, "list"> },
  disk: ArchilDiskRecord<"agent"> | ArchilDiskRecord<"workspace">, defaultRegion = disk.region,
  discard?: () => Promise<void>,
): Promise<void> {
  const { scope } = disk;
  const key = scope.kind === "agent" ? agentDiskKey(scope.id) : workspaceDiskKey(scope.id);
  const conflict = `The ${scope.kind} already has another disk or is removing it. Check its Archil disk before retrying.`;
  let row = await store.settings.putIfAbsent(key, { ...disk, pending: true });
  for (;;) {
    const kept = row as Partial<ArchilDiskRecord> & { removing?: boolean };
    const region = kept?.region === undefined ? defaultRegion : kept.region;
    if (typeof kept?.diskId !== "string" || !ARCHIL_DISK_ID.test(kept.diskId) || !nonEmpty(region) ||
        (kept.scope !== undefined && (kept.scope?.kind !== scope.kind || kept.scope.id !== scope.id))) throw new Error(conflict);
    // Writers can disagree on a legacy row's default region. An equal id may already
    // be published in this very account, so a region mismatch alone forbids deletion.
    const other = kept.diskId !== disk.diskId;
    if (other && discard) {
      const unused = unusedDiskKey(disk.region, disk.diskId);
      try {
        const loser = await unusedDiskOf(store, unused, disk, defaultRegion);
        if (loser === "missing") throw new Error(`the owner row ${key} is missing`);
        if (loser) {
          await discard();
          await checkDeletedDisk(store.settings, loser);
        }
      } catch (error) {
        // A retry of the original request sees the winner. Leave the losing disk for the janitor.
        const failed = `The ${scope.kind} already has another disk. Cleanup of ${unused} failed: ${(error as Error).message}`;
        try {
          await store.settings.putIfAbsent(unused, disk);
        } catch (writeError) {
          throw new Error(`${failed}. Could not record it for cleanup: ${(writeError as Error).message}`, { cause: error });
        }
        throw new Error(failed, { cause: error });
      }
    }
    if (other || region !== disk.region || kept.removing) throw new Error(conflict);
    if (kept.region !== undefined && kept.scope !== undefined) return;
    // An older runner has already published this disk. Losing the metadata update cannot undo that.
    discard = undefined;
    if (await store.settings.replaceIf(key, kept, { ...kept, region: disk.region, scope })) return;
    row = await store.settings.get(key);
  }
}

/** The disk a run used. A pane may have found a ready workspace disk after admission picked
 *  the agent's disk. Every other named disk remains pinned by the launch. */
export async function runDiskKept(store: { settings: Pick<Settings, "get"> }, runId: string,
    launch?: { archilDisk?: LaunchDisk; pane?: string | boolean }, record?: { kept: unknown }): Promise<LaunchDisk | undefined> {
  const named = launch?.archilDisk;
  if (named && (!launch?.pane || named.kind !== "agent")) return named;
  const read = record ? record.kept : await store.settings.get(runDiskKey(runId));
  const { diskId, region, kind } = typeof read === "object" && read !== null ? read as Record<string, unknown> : {};
  if (typeof diskId !== "string" || !ARCHIL_DISK_ID.test(diskId)) return named;
  if (kind === "workspace" && nonEmpty(region)) return { diskId, region, kind };
  return named ?? { diskId, kind: "agent", ...(nonEmpty(region) ? { region } : {}) };
}

/** Publish the first agent pin. A claim that waited on Archil may have lost its lease
 *  or a pane may already have published a workspace pin. Never replace that decision. */
export async function keepRunDisk(store: { settings: Pick<Settings, "put" | "putIfAbsent"> }, run: string | Claim, diskId: string, region?: string): Promise<void> {
  const pin = { diskId, ...(region ? { region } : {}) };
  // A single-account run has no competing workspace pin. Keep its original id-only write.
  if (typeof run === "string" && !region) return store.settings.put(runDiskKey(run), pin);
  const key = runDiskKey(typeof run === "string" ? run : run.runId);
  const held = await store.settings.putIfAbsent(key, pin, undefined, typeof run === "string" ? undefined : run) as Partial<LaunchDisk> | null;
  if (held?.diskId !== diskId || held.kind === "workspace" || held.region !== region) {
    throw new ArchilClaimRefused("The run's disk changed before its agent disk was ready.");
  }
}

/** Record a workspace disk that became ready after admission. Fence the write so an old pane
 *  claim cannot redirect the cleanup of a newer one. An earlier claim may have used an agent disk. */
export async function keepPaneDisk(settings: Pick<Settings, "putIfAbsent" | "replaceIf">, claim: Claim, disk: ArchilDiskRecord<"workspace">): Promise<void> {
  const key = runDiskKey(claim.runId);
  const pin = { diskId: disk.diskId, region: disk.region, kind: "workspace" };
  const was = await settings.putIfAbsent(key, pin, undefined, claim) as Partial<LaunchDisk> | null;
  if (was?.kind === pin.kind && was.diskId === pin.diskId && was.region === pin.region) return;
  if (!await settings.replaceIf(key, was, pin, claim)) throw new ApiError("unavailable", "The pane's disk changed before its computer could start.");
}

/** Drop the pin after folder cleanup. Until then a retried DELETE still needs the disk id. */
export function forgetRunDisk(settings: Pick<Settings, "remove">, runId: string): Promise<void> {
  return settings.remove(runDiskKey(runId));
}

/** The settings key of the workspace launch disk `diskId` belongs to (launchDiskHolder). */
export const launchDiskKey = (diskId: string): string => `${ARCHIL_SETTINGS_KEY}.launch.${diskId}`;

/** A launch disk's row under launchDiskKey: the workspace it is bound to, or `shared` (runs of more than one workspace,
 *  or of a workspace and of none, used it before it was bound: no one's). */
type LaunchDiskRow = { readonly workspace: string } | { readonly shared: true };

const launchDiskRowOf = (read: unknown): LaunchDiskRow | undefined => {
  if (typeof read !== "object" || read === null) return undefined;
  const row = read as Record<string, unknown>;
  if (row.shared === true) return { shared: true };
  return typeof row.workspace === "string" ? { workspace: row.workspace } : undefined;
};

/** The settings key workspace `workspace`'s own disk is stored under (workspace/workspace-disk.ts; null: the server's
 *  requests that carry no workspace). */
export const workspaceDiskKey = (workspace: string | null): string => `${ARCHIL_SETTINGS_KEY}.workspace-disk${workspace === null ? "" : `.${workspace}`}`;

/** The workspace whose own disk `diskId` is (null: the requests with no workspace), or undefined when it is no
 *  workspace's disk. Read from every workspace's disk row. */
export async function workspaceOfDisk(store: { settings: Pick<Settings, "all"> }, diskId: string): Promise<string | null | undefined> {
  const bare = workspaceDiskKey(null);
  for (const row of await store.settings.all({ prefix: bare })) {
    if (row.key !== bare && !row.key.startsWith(`${bare}.`)) continue;
    if (typeof row.value !== "object" || row.value === null || (row.value as Record<string, unknown>).diskId !== diskId) continue;
    return row.key === bare ? null : row.key.slice(bare.length + 1);
  }
  return undefined;
}

/** Launch disk `diskId` to a caller in `workspace` (null: in none): `yours` when it may name or mount it, `theirs` when
 *  another holds it, `shared` when runs of more than one workspace (or of a workspace and of none) used it. */
export type LaunchDiskHold = "yours" | "theirs" | "shared";

/** Whose launch disk `diskId` is, to a caller in `workspace` (null: none). A disk is the first workspace's whose run
 *  names it, and that counts the runs that named it before the binding row was kept: the runs whose launch named it
 *  (Runs.list `disk`, purged and archived ones too), each in its own workspace else its agent's (Runs.workspace).
 *  - A row kept: the disk is its workspace's, or no one's (`shared`).
 *  - No row, and runs of one workspace used it: bound to that workspace (one write, the first writer wins a race).
 *  - No row, and runs of two workspaces, or of one and of none, used it: kept as `shared`, refused to every caller.
 *  - No row, and only runs in no workspace used it: a caller in none names it, and no workspace binds it.
 *  - No row and no run: a caller in a workspace binds it; one in none names it and binds nothing.
 *  A workspace's own disk (workspaceOfDisk) is its workspace's, whatever runs named it: `yours` to it, `theirs` to all else.
 *  A run's mount credential is minted disk-wide, so a run of another caller on it would reach the holder's folders, and a
 *  delete of the disk for one would take the other's. Read at the launch (archil-routes.ts checkLaunchDisk) and at every
 *  claim (workspace/run-disk.ts runDiskOf). */
export async function launchDiskHolder(store: { settings: Pick<Settings, "get" | "putIfAbsent" | "all">; runs: Pick<Runs, "list" | "workspace"> }, diskId: string, workspace: string | null): Promise<LaunchDiskHold> {
  // A workspace's own disk (stored on it before its id is ever answered) is that workspace's alone: no other caller binds
  // it by naming it first.
  const owner = await workspaceOfDisk(store, diskId);
  if (owner !== undefined) return owner === workspace ? "yours" : "theirs";
  let row = launchDiskRowOf(await store.settings.get(launchDiskKey(diskId)));
  if (row === undefined) {
    const used = new Set<string | null>();
    for (const run of await store.runs.list({ disk: diskId, purged: true })) used.add((await store.runs.workspace(run.id)) ?? null);
    const named = [...used].filter((one): one is string => one !== null);
    if (named.length === 0) {
      if (workspace === null) return "yours";
      if (used.has(null)) return "theirs";
    }
    const first: LaunchDiskRow = named.length > 1 || (named.length === 1 && used.has(null)) ? { shared: true } : { workspace: named[0] ?? workspace! };
    row = launchDiskRowOf(await store.settings.putIfAbsent(launchDiskKey(diskId), first));
  }
  if (row === undefined || "shared" in row) return "shared";
  return row.workspace === workspace ? "yours" : "theirs";
}

/** The words of a launch disk kept as shared (launchDiskHolder), naming no workspace. */
export const sharedLaunchDiskWords = (diskId: string): string =>
  `The Archil disk ${diskId} was named by runs of more than one workspace (or of a workspace and of none) before this server kept each launch disk's workspace: a run's mount credential reaches the whole disk, so no run names it now. Give each workspace a disk of its own.`;

/** Forgets agent `agentId`'s disk `diskId`, only while the agent's stored disk is still that one: its next run that uses
 *  it makes a new one, and a disk stored since (a run's, after an earlier removal) is kept. */
export async function forgetAgentDisk(
  store: { settings: Pick<Settings, "get" | "remove" | "removeIf"> }, agentId: string, diskId: string,
  region?: string, regional = false, defaultRegion = region,
): Promise<void> {
  const row = await agentDiskRow(store, agentId, defaultRegion, regional);
  if (row?.disk.diskId !== diskId || (region !== undefined && row.disk.region !== region)) return;
  // A 404 confirms absence only in the queried account. A replacement, even with the
  // same id, may have arrived between that answer, our last read and this removal.
  if (regional) await store.settings.removeIf(agentDiskKey(agentId), row.value);
  else await store.settings.remove(agentDiskKey(agentId));
}

/** The settings key of this server's id. */
export const SERVER_ID_KEY = "server_id";

/** This server's id: 12 hex digits, made once and kept in its store (the first writer wins a race), so its agents' disk
 *  names stay the same across restarts and tell its disks from another server's on one Archil account. */
export async function serverIdOf(store: { settings: Pick<Settings, "putIfAbsent"> }): Promise<string> {
  const kept = await store.settings.putIfAbsent(SERVER_ID_KEY, { v: 1, id: randomBytes(6).toString("hex") });
  const id = (kept as { id?: unknown } | null)?.id;
  if (typeof id !== "string" || !/^[0-9a-f]{12}$/.test(id)) throw new Error(`this server's store keeps a ${SERVER_ID_KEY} that does not read as one`);
  return id;
}

/** The name of agent `agentId`'s own disk on server `serverId`: agentrun-<server id>-<part>, its part at most 48
 *  characters. Archil takes letters, digits, dashes and underscores. An id of those alone, at most 46 of them, is
 *  `i-<id>`; any other (a dot, or longer) is `h-<its first 21 such characters>-<24 hex digits of its SHA-256>`. The two
 *  forms start with different letters, so no id's name is another's. */
export function diskNameOf(serverId: string, agentId: string): string {
  const plain = /^[A-Za-z0-9_-]{1,46}$/.test(agentId);
  const part = plain ? `i-${agentId}` : `h-${agentId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 21)}-${createHash("sha256").update(agentId).digest("hex").slice(0, 24)}`;
  return `agentrun-${serverId}-${part}`;
}
