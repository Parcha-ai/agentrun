// Archil mode (Mode 2) as the owner configured it: the account key's region, the region's S3 URL and an optional pinned
// exec image (absent: DEFAULT_ARCHIL_EXEC_IMAGE), kept as one row in store.settings. The one kept credential is the account key (the file API, exec and the
// control plane), a sealed key (server-keys.ts) under the name below. No disk token is kept: a computer's mount
// credential is minted per run from the account key. Mode 2 = these settings present; absent, the server is in Mode 1 (a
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
import type { Runs, Settings } from "./store/index.js";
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
  /** The account key's region: the control plane every disk is made, read and minted on. */
  readonly region: string;
  /** The region's S3 endpoint (the disks' file API): the one given, else the region's (regionS3Url). */
  readonly s3Url: string;
  /** A pinned image for the disk's exec, when the owner set one; absent, DEFAULT_ARCHIL_EXEC_IMAGE. */
  readonly image?: string;
}

/** The S3 endpoint of each region serve knows: its control plane's host (ARCHIL_CONTROL_URLS, Archil's SDK's own table)
 *  with its leading `control.` made `s3.`, as the SDK derives it (`disk` 1.12.0, src/regions.ts deriveS3BaseUrl). */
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

/** The Archil settings in the server's environment are not whole or not right: the start stops, in these words. */
export class ArchilSettingsEnvInvalid extends Error {
  override readonly name = "ArchilSettingsEnvInvalid";
}

/** The saved Archil settings row is there but does not read as settings: every reader of the mode says so in these words
 *  (503 on a route), and no claim reads it as Mode 1. Saving the settings again, or removing them, mends it. */
export class ArchilSettingsRowInvalid extends ApiError {
  override readonly name = "ArchilSettingsRowInvalid";
  /** What is wrong with the row, in words naming its fields, never a value. */
  readonly what: string;
  constructor(what: string) {
    super("unavailable", `This server's saved Archil settings do not read as settings (${what}). Save them again (PUT /v2/workspace/archil) or remove them (DELETE /v2/workspace/archil); until then no run starts, since a broken row is never read as Mode 1 (a local run folder).`);
    this.what = what;
  }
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
 *  ArchilSettingsEnvInvalid naming each variable, never a half-configured Mode 2. A blank variable is unset: on an API-only
 *  server that is no settings, which refuses (runner/local-run-folders.ts), never Mode 1. The environment is
 *  passed in: process.env is never read here. */
export function archilSettingsFromEnv(env: KeyEnv): ArchilSettings | undefined {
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
 *  row the owner saved. A row that is there but not the expected shape is ArchilSettingsRowInvalid, never a
 *  half-configured Mode 2 and never Mode 1; a field it no longer keeps (an old row's `diskId`) is dropped. */
export async function loadArchilSettings(store: { settings: Pick<Settings, "get"> }, env: KeyEnv = {}): Promise<ArchilSettings | undefined> {
  const fromEnv = archilSettingsFromEnv(env);
  if (fromEnv !== undefined) return fromEnv;
  const read = await store.settings.get(ARCHIL_SETTINGS_KEY);
  if (read === undefined || read === null) return undefined;
  if (typeof read !== "object" || Array.isArray(read)) throw new ArchilSettingsRowInvalid(`the row is ${Array.isArray(read) ? "a list" : `a ${typeof read}`}, not an object`);
  const { region, s3Url, image } = read as Record<string, unknown>;
  const wrong = [
    ...(nonEmpty(region) ? [] : ["region is not a non-empty string"]),
    ...(nonEmpty(s3Url) ? [] : ["s3Url is not a non-empty string"]),
    ...(image === undefined || typeof image === "string" ? [] : ["image is not a string"]),
  ];
  if (wrong.length) throw new ArchilSettingsRowInvalid(wrong.join("; "));
  return { region: region as string, s3Url: s3Url as string, ...(image !== undefined ? { image: image as string } : {}) };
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

/** The computer providers' settings (computer-keys.ts ProviderSettings) a Mode 2 server's Archil settings `archil` name:
 *  Archil's sandboxes in the account key's region, the one its disks mount in. None in Mode 1 (`archil` undefined), and
 *  none in a region with no serverless exec (noExecRegionOf: gcp-us-central1), so Archil's sandbox is not set up there:
 *  its sandboxes are proven live in aws-us-east-1 alone (12-03), and a region without Archil's exec is taken to have no
 *  sandboxes either until one is proven there. */
export const archilProviderSettings = (archil: { readonly region: string } | undefined): Readonly<Record<string, string>> =>
  archil === undefined || noExecRegionOf(archil) !== undefined ? {} : { archilRegion: archil.region };

/** The server's provider settings `given` with Archil's region over them (archilProviderSettings): what every maker of
 *  a provider passes providerOptions, so a sandbox can be ended the way it was made. */
export const withArchilRegion = (given: Readonly<Record<string, string | undefined>> | undefined, archil: { readonly region: string } | undefined): Readonly<Record<string, string | undefined>> =>
  ({ ...given, ...archilProviderSettings(archil) });

/** The server's provider settings `given` with Archil's region over them (withArchilRegion), read now from the
 *  store's row or the environment (loadArchilSettings): what every maker of a provider outside a claim (the janitor's
 *  sweeps, a run's end) hands providerOptions, so an Archil sandbox a claim made can be ended the way it was made. A
 *  store with no settings, or one that can't be read, adds none. */
export async function providerSettingsNow(given: Readonly<Record<string, string | undefined>> | undefined, store: { readonly settings?: Pick<Settings, "get"> | undefined }, env: KeyEnv = {}): Promise<Readonly<Record<string, string | undefined>>> {
  const archil = store.settings ? await loadArchilSettings({ settings: store.settings }, env).catch(() => undefined) : archilSettingsFromEnv(env);
  return withArchilRegion(given, archil);
}

/** Why a run with no computer has no shell on a Mode 2 server whose Archil region `region` has no serverless exec
 *  (noExecRegionOf), in the words each refusal and note of it starts from. */
export const noExecWords = (region: string): string => `this server's Archil region ${region} has no serverless exec`;

/** Whether the server is in Mode 2 (the Archil settings are set, in `env` or saved). */
export async function inArchilMode(store: { settings: Pick<Settings, "get"> }, env: KeyEnv = {}): Promise<boolean> {
  return (await loadArchilSettings(store, env)) !== undefined;
}

// ---- the agent's own disk -----------------------------------------------------------------------------------------

/** An Archil disk id as Archil's API returns and addresses them: dsk-<16 hex digits>. */
export const ARCHIL_DISK_ID = /^dsk-[0-9a-f]{16}$/;

/** The disk agentrun made for an agent, stored on the agent (never its revision: a rollback moves no files). `removing`:
 *  DELETE /v2/agents/{id}/archil has begun removing it, so no launch takes it and no claim mounts it. */
export interface AgentDisk {
  readonly diskId: string;
  readonly removing?: true;
  /** Made, and not yet read `available` at Archil: a claim that finds it waits for it before it mounts. */
  readonly pending?: true;
}

/** The settings key agent `agentId`'s disk is stored under. */
export const agentDiskKey = (agentId: string): string => `${ARCHIL_SETTINGS_KEY}.agent.${agentId}`;

/** The disk stored on agent `agentId`, or undefined when it has none yet (made on its first run that uses it). */
export async function agentDiskOf(store: { settings: Pick<Settings, "get"> }, agentId: string): Promise<AgentDisk | undefined> {
  const read = await store.settings.get(agentDiskKey(agentId));
  const row = typeof read === "object" && read !== null ? (read as Record<string, unknown>) : {};
  if (typeof row.diskId !== "string" || !ARCHIL_DISK_ID.test(row.diskId)) return undefined;
  return { diskId: row.diskId, ...(row.removing === true ? { removing: true as const } : {}), ...(row.pending === true ? { pending: true as const } : {}) };
}

/** The agents whose own disk (agentDiskOf) is `diskId`, read from every agent's disk row. */
export async function agentsOnDisk(store: { settings: Pick<Settings, "all"> }, diskId: string): Promise<string[]> {
  const prefix = agentDiskKey("");
  const rows = await store.settings.all({ prefix });
  return rows.filter((row) => typeof row.value === "object" && row.value !== null && (row.value as Record<string, unknown>).diskId === diskId).map((row) => row.key.slice(prefix.length));
}

/** Stores `disk` on agent `agentId`, as removing when it says so. */
export async function storeAgentDisk(store: { settings: Pick<Settings, "put"> }, agentId: string, disk: AgentDisk): Promise<void> {
  await store.settings.put(agentDiskKey(agentId), { diskId: disk.diskId, ...(disk.removing ? { removing: true } : {}), ...(disk.pending ? { pending: true } : {}) });
}

/** The settings key of the agent disk run `runId` first resolved to (its launch record is written once, before any disk). */
export const runDiskKey = (runId: string): string => `${ARCHIL_SETTINGS_KEY}.run.${runId}`;

/** The agent disk run `runId` first resolved to, or undefined when none is kept: a later claim of the same run (a reopened
 *  one) uses that disk or is refused, never another. */
export async function runDiskKept(store: { settings: Pick<Settings, "get"> }, runId: string): Promise<string | undefined> {
  const read = await store.settings.get(runDiskKey(runId));
  const id = typeof read === "object" && read !== null ? (read as Record<string, unknown>).diskId : undefined;
  return typeof id === "string" && ARCHIL_DISK_ID.test(id) ? id : undefined;
}

/** Keeps disk `diskId` as the one run `runId` mounts. */
export async function keepRunDisk(store: { settings: Pick<Settings, "put"> }, runId: string, diskId: string): Promise<void> {
  await store.settings.put(runDiskKey(runId), { diskId });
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
export async function forgetAgentDisk(store: { settings: Pick<Settings, "get" | "remove"> }, agentId: string, diskId: string): Promise<void> {
  if ((await agentDiskOf(store, agentId))?.diskId === diskId) await store.settings.remove(agentDiskKey(agentId));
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
