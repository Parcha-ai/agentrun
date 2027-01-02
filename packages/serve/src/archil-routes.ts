// The owner's Archil routes: what turns Mode 2 on and off, and each agent's disk. Mode 2 is the Archil settings row
// present (archil-settings.ts): the account key's region, its S3 URL and an optional exec image. There is no server-wide
// disk: each agent has its own, made on its first run that needs one (workspace/run-disk.ts), and a run's launch may
// name another. The one kept credential is the account key, sealed under the claim's row name ("archil.api_key"). No
// disk token is kept: a computer's mount credential is minted per run from the account key.
//   GET    /v2/workspace/archil       on or off, the settings and where from (the server's environment, else saved), the
//                                     S3 URL's (the region's, or given), each region serve knows with its S3 URL, and
//                                     the account key as the shared secret shape: set or not, where from, when changed
//                                     (never a value)
//   PUT    /v2/workspace/archil       the settings row replaced, and the account key sealed when given (null removes it);
//                                     the S3 URL, left out, the region's (one serve knows); the exec image, when given,
//                                     pinned by digest
//   DELETE /v2/workspace/archil       off (the settings row removed; the key is kept, for turning it on again)
//   POST   /v2/workspace/archil/test  one listing of the account's disks at the region's control plane, with the
//                                     account key opened as a claim opens it: { ok, detail } or { ok: false, why }
//   GET    /v2/agents/{id}/archil     the agent's disk: its id, or none yet
//   DELETE /v2/agents/{id}/archil     an archived agent's (or an agent its source manages): its disk removed at Archil and
//                                     forgotten, with no live run of any agent on it; a disk a launch named is a
//                                     customer's and never touched here
//   GET    /v2/workspace/disk         EXPERIMENTAL: the request's workspace's own disk (workspace/workspace-disk.ts):
//                                     its id and, with placement enabled, its region, or none yet
//   POST   /v2/workspace/disk         EXPERIMENTAL: that disk made when there is none, and laid out (wt/, repos/,
//                                     desk/AGENTS.md, agents/<agent>/AGENTS.md), keeping every file already there
//   DELETE /v2/workspace/disk         EXPERIMENTAL: that disk deleted at Archil and then forgotten, with no agent left in
//                                     the workspace, no live run on it and no computer holding a folder of it. `removed`
//                                     is in every 200; Archil off with no disk stored is one
//   GET    /v2/workspace/disk/files   EXPERIMENTAL: its files (workspace-disk-files.ts), read anywhere on it, and
//   GET|PUT|DELETE .../files/{path}   written or deleted under desk/ and agents/<agent>/ alone; the dispatch serves them over
//                                     workspaceDiskFiles
//   GET|PUT|DELETE /v2/workspace/disk/model-logins/{connection_id}   EXPERIMENTAL: a host's sealed model login at its
//                                     reserved place on that disk (model-login-store.ts), over workspaceDiskFiles too
// And a launch's archil_disk is read here once before its run is made (checkLaunchDisk), and bound to the workspace of
// the first scoped run that names it: refused from then on to every other caller, a request with no workspace too.
// While the server's environment sets the settings (ARCHIL_SETTINGS_ENV), PUT and DELETE /v2/workspace/archil are 409
// key_set_by_server: they are changed where the server is started, as a tool key its launcher sets is, never saved here
// to no effect.
// archilRoute holds the routes' rules, so serve's dispatch only calls it and sends the answer, or the ApiError's status.
import { noExecRegionOf, ARCHIL_DISK_ID, launchDiskKey, type AgentDisk, agentDiskOf, agentDiskRow, agentsOnDisk, ARCHIL_API_KEY_ROW, ARCHIL_S3_URLS, ARCHIL_SETTINGS_ENV, type ArchilSettings, archilPlacementEnabled, placedDiskRegion, archilRegionsEnabled, deletesAgentFolders, archilSettingsFromEnv, archilSettingsIssues, archilSettingsOf, clearArchilSettings, forgetAgentDisk, launchDiskHolder, loadArchilSettings, s3UrlFromOf, saveArchilSettings, serverIdOf, sharedLaunchDiskWords, storeAgentDisk, storedDiskRow, workspaceDiskKey, workspaceOfDisk } from "./archil-settings.js";
import { ApiError, type InputIssue, invalid } from "./errors.js";
import { envValue, type KeyEnv, type KeyMeta, keyMetaOf } from "./key-meta.js";
import { errLine } from "./line-out.js";
import { logLine } from "./log-line.js";
import { registerNotSecretWrite, registerSecretPage, registerSecretWrite, secretName } from "./secret-writes.js";
import { type LaunchDisk, readLaunchBody } from "./run-launch.js";
import { putSealedKey, removeSealedKey } from "./server-keys.js";
import { clearLastStart } from "./workspace/provider-last-start.js";
import type { RunState, Store } from "./store/index.js";
import { ID, unknownFields } from "./validate.js";
import { switchRunsOnDisk } from "./workspace/run-switch.js";
import type { RunCopyPlace } from "./workspace/run-copies.js";
import { externalKey } from "./agents-store.js";
import { uuidv7 } from "./ids.js";
import { stands } from "./run-wake-view.js";
import { wakeOf } from "./run-wakes.js";
import { runCutValues } from "./run-cut.js";
import type { SignInReader } from "./run-view.js";
import { folderGone, filesUnfinished, notAtRest } from "./earlier-run.js";
import { holdsPlace } from "./given-place.js";
import { previewImport } from "./workspace/import-preview.js";
import { packRecorded } from "./workspace/packed-folder.js";
import { importRunDisk, importSources } from "./workspace/import-sources.js";
import { emptyImportPage, importTargetKey, refuseImportTarget, withImportPage, copyAgentSources, copyAgentFolder, importedAgentId, importAgentKey, reserveImportAgent, type RunReason } from "./workspace/disk-import.js";
import { ArchilClaimRefused } from "./workspace/archil-claim.js";
import { type ArchilDisk, type ArchilDiskOptions, archilDisk } from "./workspace/archil-disk.js";
import { deleteDisk, diskNamed, getDisk, listOneDisk } from "./workspace/archil-disks.js";
import { listDelegations } from "./workspace/folder-takeover.js";
import { archilWorkspace, spillFolderOf, syncMetaOf } from "./workspace/archil.js";
import { DiskBusy, serverFilesKey, type DiskState } from "./store/server-files.js";
import { agentDirName, serverKey } from "./workspace/paths.js";
import { WorkspaceError } from "./workspace/workspace.js";
import { ARCHIL_API_KEY_ENV, type ArchilAccount, archilAccount } from "./workspace/archil-key.js";
import { launchDiskProblem, noDiskWords } from "./workspace/run-disk.js";
import { agentFolderKey, agentInstructionsKey, DESK_INSTRUCTIONS, ensureWorkspaceDisk, WORKSPACE_FOLDERS, WorkspaceDiskRefused, workspaceDiskDeletingWords, workspaceDiskNameOf, workspaceDiskOf } from "./workspace/workspace-disk.js";
import type { Workspace } from "./workspace/workspace.js";
import { BODY_FIELDS } from "./body-fields.js";

/** The routes, by their operation names. */
export const ARCHIL_ROUTES: ReadonlySet<string> = new Set(["getWorkspaceArchil", "putWorkspaceArchil", "deleteWorkspaceArchil", "testWorkspaceArchil", "getAgentArchil", "deleteAgentArchil", "getWorkspaceDisk", "ensureWorkspaceDisk", "deleteWorkspaceDisk"]);

/** The key the owner gives, by the name the API takes, and the sealed-key row it is kept in. */
const KEYS: readonly { readonly name: string; readonly row: string }[] = [{ name: ARCHIL_API_KEY_ENV, row: ARCHIL_API_KEY_ROW }];
/** The key names the Archil settings take, as the document names them. */
export const ARCHIL_KEY_NAMES: readonly string[] = KEYS.map((key) => key.name);

// Every PUT of the Archil settings is a secret write (secret-writes.ts), whatever its body: the account key, and the
// region and S3 URL too, which say where every run's files go, so a token never re-points them. The server's one dispatch
// check keeps it to the owner's session. Turning Archil off keeps the key, so it is not registered.
registerSecretWrite("putWorkspaceArchil", () => true);
registerSecretPage("putWorkspaceArchil", "/#/settings/workspace");
registerNotSecretWrite("deleteWorkspaceArchil", "Turning Archil off keeps its key: no secret is dropped or replaced.");
registerNotSecretWrite("testWorkspaceArchil", "A connection test reads the saved key and writes none.");
registerNotSecretWrite("writeWorkspaceDiskFile", "A file people write on the workspace's disk (desk/, agents/<agent>/) is no secret, and the disk keeps no token.");
registerNotSecretWrite("deleteWorkspaceDiskFile", "A file people delete on the workspace's disk (desk/, agents/<agent>/) is no secret, and the disk keeps no token.");
/** The most runs one import names. */
const IMPORT_RUNS_MAX = 1000;

registerNotSecretWrite("switchWorkspaceDiskRuns", "The switch reads the saved key and updates only run placement records.");
registerNotSecretWrite("importWorkspaceDiskFolder", "An import copies an agent's files between disks and reads the saved key: no secret is written.");
registerNotSecretWrite("ensureWorkspaceDisk", "Making the workspace's disk reads the saved key and writes none: the disk keeps no token.");
registerNotSecretWrite("deleteWorkspaceDisk", "Deleting the workspace's disk reads the saved key and writes none: the disk keeps no token.");

/** The account key as its one SecretMeta: named "workspace:archil", set by ARCHIL_API_KEY or its sealed row. */
const SECRET = { secret: secretName("workspace", "archil"), env: ARCHIL_API_KEY_ENV, row: ARCHIL_API_KEY_ROW };

/** The Archil settings as the owner reads them, with `source` while on (the server's environment, or saved through the
 *  PUT, "console") and `s3UrlFrom` (the region's own S3 URL, or one given): the account key as `secret`, its SecretMeta,
 *  never a value. `regions`: each region serve knows, with its S3 URL, which a PUT naming it may leave out. */
export type ArchilView = { on: boolean; source?: "env" | "console"; region?: string; s3Url?: string; s3UrlFrom?: "region" | "given"; image?: string; regions: Readonly<Record<string, string>>; secret: KeyMeta };
export type ArchilTest = { ok: true; detail: string } | { ok: false; why: string };
/** An agent's disk as GET /v2/agents/{id}/archil answers it: the one agentrun made for it (diskNameOf:
 *  agentrun-<server id>-i-<agent id>), or none until its first run that uses it. */
export type AgentArchilView = { on: boolean; archil_disk: { disk_id: string } | null };
type LaunchDiskScope = { readonly owner?: string; readonly unseen?: boolean; readonly launch?: { readonly workspace: string | undefined } };
/** A workspace's own disk as GET /v2/workspace/disk answers it: its id, whether Archil has yet to read it available, its
 *  root folders and the workspace's instructions file; null until POST /v2/workspace/disk makes it. */
export type WorkspaceDiskView = { on: boolean; workspace_disk: { disk_id: string; region?: string; pending: boolean; folders: readonly string[]; desk: string; agents: readonly { agent_id: string; folder: string; instructions: string }[] } | null };
/** The agent an agent's Archil route acts on, as the dispatch reads it: whether it is archived, whether its source
 *  manages it (an inline run's agent), and how many live runs, of any agent, are on a disk (liveRunsOnDisk). */
export type RemovingAgent = { readonly id: string; readonly archived: boolean; readonly external: boolean; readonly liveOn: (diskId: string) => Promise<number> };

/** The states of a run that may still mount its disk: every one but the final ones. */
const LIVE: readonly RunState[] = ["queued", "running", "parked"];

/** How long Archil is asked, after a workspace disk's delete, whether the disk is gone. */
const GONE_MS = 10_000;
/** How long a workspace disk's delete takes to answer at most: the wait for its turn and every call to Archil. */
const ANSWER_MS = 35_000;

/** What DELETE /v2/workspace/disk answers. */
type DeletedWorkspaceDisk = { readonly on: boolean; readonly workspace_disk: null; readonly removed: { readonly disk_id: string } | null };

/** How many live runs, of any agent, are on agent `agentId`'s disk `diskId`: a run whose launch names that disk (a run of
 *  another agent may name it in its archil_disk), or a run of the agent whose launch names none (its claim takes the
 *  agent's disk). A live run whose launch can't be read is counted: the disk is kept while a run might be on it. */
export async function liveRunsOnDisk(runs: Pick<Store["runs"], "list" | "launch">, agentId: string, diskId: string): Promise<number> {
  let count = 0;
  // One read of every run, so a run that changes state meanwhile (parked to running) cannot fall between two reads.
  for (const run of await runs.list({})) {
    if (!LIVE.includes(run.state)) continue;
    const read = await runs.launch(run.id).then((row) => ({ disk: readLaunchBody(row.body)?.archilDisk }), () => undefined);
    if (read === undefined || (read.disk === undefined ? run.agentId === agentId : read.disk.diskId === diskId)) count += 1;
  }
  return count;
}

export interface ArchilRoutesOptions {
  /** The server's settings and sealed keys, and the runs and agents that used a disk. */
  readonly store: Pick<Store, "settings" | "sealedKeys" | "runs" | "agents" | "commands" | "triggers" | "runOfOrigin" | "readJournal">;
  /** The server's seal key: there is always one (seal-key.ts bootSealKey, at the start). */
  readonly sealKey: Buffer;
  /** Reads back the sign-ins a run was handed. A run handed one is not importable without it. */
  readonly signIns?: () => SignInReader;
  /** Another control plane than the region's, and its fetch, another maker of a disk's file API than archilDisk, and
   *  other waits than GONE_MS and ANSWER_MS: a test's fakes. */
  readonly control?: { readonly baseUrl?: string; readonly fetch?: typeof fetch; readonly makeDisk?: (options: ArchilDiskOptions) => ArchilDisk; readonly goneMs?: number; readonly answerMs?: number };
  /** The server's environment: an ARCHIL_API_KEY variable overrides the saved key, and ARCHIL_SETTINGS_ENV the saved
   *  settings (source "env"). */
  readonly env?: KeyEnv;
}

const OFF = `Archil is off on this server: save its region and account key (PUT /v2/workspace/archil), or start the server with ${ARCHIL_SETTINGS_ENV.region} and ARCHIL_API_KEY; a region serve doesn't know needs its S3 URL too (s3Url, ${ARCHIL_SETTINGS_ENV.s3Url})`;
const nonEmpty = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const describe = (error: unknown): string => String((error as Error)?.message ?? error).replace(/\s+/g, " ").slice(0, 300);
const statusOf = (error: unknown): number | undefined => {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
};

export function createArchilRoutes(options: ArchilRoutesOptions) {
  const { store, sealKey, env = {} } = options;
  /** Each agent's disk removal, and each workspace's disk ensure or delete, in flight, settled either way: the next
   *  one of that agent or workspace waits for it. */
  const turns = new Map<string, Promise<void>>();

  function inTurn<T>(key: string, call: () => Promise<T>): Promise<T> {
    const turn = (turns.get(key) ?? Promise.resolve()).then(call);
    const settled = turn.then(
      () => undefined,
      () => undefined,
    );
    turns.set(key, settled);
    void settled.then(() => {
      if (turns.get(key) === settled) turns.delete(key);
    });
    return turn;
  }

  async function view(): Promise<ArchilView> {
    const settings = await loadArchilSettings(store, env);
    const shown = settings === undefined ? {} : { source: archilSettingsFromEnv(env) ? "env" as const : "console" as const, region: settings.region, s3Url: settings.s3Url, s3UrlFrom: s3UrlFromOf(settings), ...(settings.image !== undefined ? { image: settings.image } : {}) };
    return { on: settings !== undefined, ...shown, regions: ARCHIL_S3_URLS, secret: (await keyMetaOf(store, [SECRET], env))[0]! };
  }

  /** A change refused while the server's environment sets the settings: nothing saved would take effect. */
  function refuseWhileEnv(): void {
    if (archilSettingsFromEnv(env) === undefined) return;
    const held = Object.values(ARCHIL_SETTINGS_ENV).filter((name) => envValue(env, name) !== undefined);
    throw new ApiError("key_set_by_server", `This server is started with ${held.join(", ")}: its Archil settings are changed where the server is started, not here.`, { details: { fields: held } });
  }

  /** The settings row replaced and the keys given sealed, once every field is right; nothing is saved when one is not. */
  async function save(body: unknown): Promise<ArchilView> {
    refuseWhileEnv();
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new ApiError("input_invalid", "the body is a JSON object: { region, s3Url?, image?, keys? }");
    const given = body as Record<string, unknown>;
    const issues: InputIssue[] = unknownFields(given, BODY_FIELDS.putWorkspaceArchil).map((issue) =>
      issue.field === "diskId" ? { ...issue, message: "There is no server-wide disk: each agent has its own, made on its first run, and a run may name another (archil_disk on its start)." } : issue);
    issues.push(...archilSettingsIssues(given));
    const keys = given.keys ?? {};
    if (typeof keys !== "object" || keys === null || Array.isArray(keys)) issues.push({ field: "keys", reason: "wrong_type", message: "keys is an object of ARCHIL_API_KEY" });
    const entries = typeof keys === "object" && keys !== null ? Object.entries(keys as Record<string, unknown>) : [];
    for (const [name, value] of entries) {
      if (!KEYS.some((key) => key.name === name)) issues.push({ field: `keys.${name}`, reason: "not_allowed", message: `Archil takes ARCHIL_API_KEY alone, not ${name}: no disk token is kept, a computer's mount credential is minted per run from the account key` });
      else if (value !== null && !nonEmpty(value)) issues.push({ field: `keys.${name}`, reason: "wrong_type", message: `${name} is a non-empty string, or null to remove it` });
    }
    if (issues.length) throw invalid(issues);
    const settings = archilSettingsOf(given);
    for (const [name, value] of entries) {
      const row = KEYS.find((key) => key.name === name)!.row;
      if (value === null) await removeSealedKey(store, row);
      else await putSealedKey(store, sealKey, row, value as string);
    }
    // Archil's last start (provider-last-start.ts) under the key before is another setup's, as a key saved in Settings →
    // Computers clears it (computers.ts); one the environment's key wins over changes nothing a run reads.
    if (entries.some(([name]) => envValue(env, name) === undefined)) await clearLastStart(store.settings, "archil", "keys");
    await saveArchilSettings(store, settings);
    return view();
  }

  async function off(): Promise<ArchilView> {
    refuseWhileEnv();
    await clearArchilSettings(store);
    return view();
  }

  /** One listing of the account's disks at the region's control plane, with the account key by the one resolver
   *  (archil-key.ts: the environment's, else the sealed row). The key is dropped after. */
  async function test(signal?: AbortSignal): Promise<ArchilTest> {
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) return { ok: false, why: OFF };
    let account;
    try {
      account = await archilAccount(settings.region, { defaults: settings, store, env, sealKey, control: options.control });
    } catch (error) {
      if (error instanceof ArchilClaimRefused) return { ok: false, why: error.message };
      return { ok: false, why: `This server's Archil key can't be read: ${describe(error)}` };
    }
    const scrub = (text: string): string => text.split(account.control.key()).join("[the key]");
    try {
      if (signal?.aborted) return { ok: false, why: "The test of Archil was cancelled." };
      const count = await listOneDisk(account.control, signal ? { signal } : {});
      return { ok: true, detail: `Archil's ${settings.region} control plane listed the account's disks (${count} so far)` };
    } catch (error) {
      const status = statusOf(error);
      if (status === 401 || status === 403) return { ok: false, why: `Archil refused the key: check ARCHIL_API_KEY in the server's Archil settings, then test again. (Archil said: ${scrub(describe(error))})` };
      return { ok: false, why: `Archil could not be reached: check the region and the network, then test again. (${scrub(describe(error))})` };
    }
  }

  /** Agent `agentId`'s disk: none until its first run that uses it. */
  async function agentView(agentId: string): Promise<AgentArchilView> {
    const settings = await loadArchilSettings(store, env);
    const disk = settings && await agentDiskOf(store, agentId, settings.region, archilPlacementEnabled(env));
    return { on: settings !== undefined, archil_disk: disk ? { disk_id: disk.diskId } : null };
  }

  /** Open just the account a disk needs. Keep failures at the same API boundary as the default key. */
  async function accountFor(defaults: ArchilSettings, region: string, what: string) {
    try {
      return await archilAccount(region, { defaults, store, env, sealKey, control: options.control });
    } catch (error) {
      throw new ApiError("unavailable", `${what}: ${describe(error)}`);
    }
  }

  /** Agent `agentId`'s disk removed, with no live run of any agent on it (its folders, home and learning go with the
   *  disk), deleted at Archil, then forgotten: its next run makes a new one. An agent of this server must be archived
   *  first; an agent its source manages (an inline run's, which is never archived here) needs no archive, since its source
   *  decides when it is done. A launch's disk is never stored on the agent, so it is never reached here.
   *  The disk is marked removing before its live runs are counted: from then on no launch takes it and no claim mounts it
   *  (server.ts launchDiskOf, run-disk.ts runDiskOf), so a run launched while the count runs is refused, never started on
   *  a disk being deleted. A refusal, or a delete Archil does not do, leaves the disk the agent's as it was.
   *  One agent's removals are taken in turn, and each changes the agent's stored row only while it still names the disk
   *  that removal is deleting, so a disk a run stored since is never forgotten. */
  function removeAgentDisk(agent: RemovingAgent, signal?: AbortSignal): Promise<AgentArchilView & { removed: { disk_id: string } | null }> {
    return inTurn(agent.id, () => removeAgentDiskNow(agent, signal));
  }

  /** The disk row put back as the agent's, when it is still this removal's (marked removing, naming `diskId`). */
  async function giveBack(agentId: string, disk: AgentDisk, defaultRegion: string): Promise<void> {
    const now = await agentDiskRow(store, agentId, defaultRegion, archilRegionsEnabled(env));
    if (now?.disk.diskId === disk.diskId && now.disk.region === disk.region && now.disk.removing) {
      await storeAgentDisk(store, agentId, { ...now.disk, removing: undefined }, now.regional || archilPlacementEnabled(env));
    }
  }

  async function removeAgentDiskNow(agent: RemovingAgent, signal?: AbortSignal): Promise<AgentArchilView & { removed: { disk_id: string } | null }> {
    const settings = await loadArchilSettings(store, env);
    const row = settings && await agentDiskRow(store, agent.id, settings.region, archilRegionsEnabled(env));
    if (!settings || !row) return { ...(await agentView(agent.id)), removed: null };
    const { disk } = row;
    if (!agent.archived && !agent.external) throw new ApiError("precondition_failed", `the agent ${agent.id} is not archived: archive it first (POST /v2/agents/${agent.id}/archive), then remove its disk`);
    await storeAgentDisk(store, agent.id, { ...disk, removing: true }, row.regional || archilPlacementEnabled(env));
    try {
      const live = await agent.liveOn(disk.diskId);
      if (live > 0) throw new ApiError("precondition_failed", `${live} live run${live === 1 ? " is" : "s are"} on the agent ${agent.id}'s disk ${disk.diskId}: stop ${live === 1 ? "it" : "them"} first`);
      const account = await accountFor(settings, disk.region, `the agent's disk ${disk.diskId} can't be removed`);
      try {
        await deleteDisk(account.control, disk.diskId, signal ? { signal } : {});
      } catch (error) {
        throw new ApiError("upstream_failed", `Archil did not remove the agent's disk ${disk.diskId}: ${describe(error).split(account.control.key()).join("[the key]")}`);
      }
    } catch (error) {
      await giveBack(agent.id, disk, settings.region);
      throw error;
    }
    await forgetAgentDisk(store, agent.id, disk.diskId, disk.region, archilRegionsEnabled(env), settings.region);
    return { ...(await agentView(agent.id)), removed: { disk_id: disk.diskId } };
  }

  /** Resolve a managed id within the caller's scope, without contacting Archil or binding a
   *  launch disk. Readiness and the later availability check must select the same account. */
  async function launchDiskRegion(diskId: string, defaultRegion: string, { unseen, owner, launch }: LaunchDiskScope): Promise<string | undefined> {
    if (unseen || !archilRegionsEnabled(env)) return undefined;
    const managed = owner !== undefined ? await agentDiskOf(store, owner, defaultRegion, true)
      : launch && await workspaceDiskOf(store, launch.workspace ?? null, defaultRegion, true);
    return managed?.diskId === diskId ? managed.region : undefined;
  }

  /** A launch's `archil_disk`, read once at Archil before the run is made (run-disk.ts launchDiskProblem): a disk that is
   *  not there, or not in the key's region, is 422 at `archil_disk.disk_id` in words naming the region; Mode 1, or no key,
   *  is 422 at `archil_disk`; Archil not reached (or refusing the key) is 503. The claim reads it again, for a disk
   *  removed in between. `unseen`: the caller may not name it (another workspace's agent's own disk). `launch`: the disk
   *  is no agent's, so it is a launch disk, bound to a workspace (launchDiskHolder): a disk Archil has is bound here to
   *  the scoped request's `workspace` unless another workspace has it or its earlier runs were another's, and a request
   *  with no workspace binds none. A pane can name its own workspace disk through its agent, but other bound
   *  disks are unseen to a request with no workspace. A disk used by runs in two
   *  workspaces gives 422 at `archil_disk.disk_id`, reason `disk_shared`, to every caller. This is before the run is
   *  made, so before any mount credential is minted on it. */
  async function checkLaunchDisk(diskId: string, scope: LaunchDiskScope & { readonly signal?: AbortSignal } = {}): Promise<string | undefined> {
    const { signal, unseen = false, launch } = scope;
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) throw invalid([{ field: "archil_disk", reason: "not_allowed", message: "This server keeps run folders on its own disk (Mode 1): a run names an Archil disk only in Archil mode (PUT /v2/workspace/archil).", fix: "Remove archil_disk." }]);
    // The caller's own workspace disk, while DELETE /v2/workspace/disk has it marked, takes no run.
    if (launch && !unseen && await workspaceOfDisk(store, diskId) === (launch.workspace ?? null) && (await workspaceDiskOf(store, launch.workspace ?? null, settings.region))?.removing) {
      throw new ApiError("agent_not_runnable", workspaceDiskDeletingWords(diskId));
    }
    const region = await launchDiskRegion(diskId, settings.region, scope);
    let on: ArchilAccount["control"];
    try {
      on = (await archilAccount(region ?? settings.region, { defaults: settings, store, env, sealKey, control: options.control })).control;
    } catch (error) {
      throw invalid([{ field: "archil_disk", reason: "not_set_up_here", message: `This server's Archil key can't be read to check the run's disk: ${describe(error)}` }]);
    }
    let problem: string | undefined;
    try {
      problem = await launchDiskProblem(on, diskId, signal ? { signal } : {});
    } catch (error) {
      throw new ApiError("unavailable", `Archil could not be asked about the disk ${diskId}: ${describe(error).split(on.key()).join("[the key]")}`);
    }
    // A disk the caller may not name reads as one Archil does not have, asked all the same, so neither the words nor the
    // wait tell it from a missing one. So does a launch disk a workspace's run named first, to every other caller: the
    // words never name that workspace.
    const hold = unseen || problem !== undefined || launch === undefined ? undefined : await launchDiskHolder(store, diskId, launch.workspace ?? null);
    if (hold === "shared") throw invalid([{ field: "archil_disk.disk_id", reason: "disk_shared", message: sharedLaunchDiskWords(diskId) }]);
    if (unseen || hold === "theirs") problem = noDiskWords(diskId, on.region);
    if (problem !== undefined) throw invalid([{ field: "archil_disk.disk_id", reason: "not_an_option", message: problem }]);
    return region;
  }

  // Only "own" records that preparation created the server folder. An
  // attempted switch may instead have found the caller's folder there.
  const filesState = async (diskId: string) =>
    await store.settings.get(serverFilesKey(diskId)) as DiskState | undefined;

  /** Delete agents/<agent>/runs/<run> and everything under it (the work folder and exec spill).
   *  On a workspace disk the rest belongs to the users. Elsewhere remove empty parent folders too,
   *  and on a caller's disk scrub legacy learning. A missing folder or a disk Archil confirms
   *  is gone needs no more work. Another workspace's agent disk gives 403 on a named launch.
   *  Archil off or a missing key gives 503. An upstream failure gives 424 so the next DELETE can finish the job. */
  async function removeRunFolder(agentId: string, runId: string, { diskId, region }: Pick<LaunchDisk, "diskId" | "region">, whose: LaunchDisk["kind"] = "launch", deletingAgent = false): Promise<void> {
    const regional = archilRegionsEnabled(env);
    const dir = agentDirName(agentId);
    // A legacy launch can name an agent disk explicitly, too. A 404 in the default
    // account says nothing about a disk whose owner row names another region.
    async function folderRegion(defaultRegion: string): Promise<string> {
      if (!regional) return region ?? defaultRegion;
      let owner = whose === "agent" ? agentId : undefined;
      if (whose === "launch") {
        // A region identifies the account, not who may delete files there. Check every
        // owner before using a pin. Prefer a live owner's row over a removed agent's.
        const owners = await agentsOnDisk(store, diskId);
        const workspace = owners.length ? await store.runs.workspace(runId) : undefined;
        for (const id of owners) {
          const held = await store.agents.workspace(id);
          if (held === undefined) {
            owner ??= id;
            continue;
          }
          if (held !== workspace) {
            throw new ApiError("forbidden", `Cannot delete agent ${agentId} or purge run ${runId}. The Archil disk ${diskId} belongs to an agent in another workspace. Ask the server operator to verify disk ownership and correct the workspace assignment before retrying.`);
          }
          owner = id;
        }
      }
      if (region) return region;
      const managed = owner !== undefined ? await agentDiskOf(store, owner, defaultRegion, true)
        : await workspaceDiskOf(store, (await store.runs.workspace(runId)) ?? null, defaultRegion, true);
      return managed?.diskId === diskId ? managed.region : defaultRegion;
    }
    // With a single account, purge the run and legacy learning in their original order, each with its
    // own account lookup and failure message. A refused cleanup can be retried on the next DELETE.
    const remove = (what: string, action: (on: (root: string) => Workspace) => Promise<void>) => removeOnDisk(what, diskId, folderRegion, action);
    const what = `The run ${runId}'s folder on the Archil disk ${diskId}, ${whose === "agent" ? "its agent's own" : "which its launch named"},`;
    const workspace = whose === "workspace" || await workspaceOfDisk(store, diskId) !== undefined;
    await remove(what, async (on) => {
      await on(`agents/${dir}/runs`).remove(runId, { recursive: true, force: true });
      const state = await filesState(diskId);
      if (state?.owned === true) {
        await on(serverKey(`agents/${dir}/runs`, true)).remove(runId, { recursive: true, force: true });
        if (deletingAgent) await on(serverKey("agents", true)).remove(dir, { recursive: true, force: true });
      }
      // This path keeps the workspace folder, even if a launch named its
      // disk directly. Only the run and the server's own files go.
      if (workspace) return;
      if (deletingAgent && !state?.switched) {
        const agent = on(`agents/${dir}`);
        for (const name of ["source-snapshots", ...["source-snapshots", "learning", "workspace", "home"].flatMap(root => [spillFolderOf(root), syncMetaOf(root)])]) {
          await agent.remove(name, { recursive: true, force: true });
        }
      }
      if (regional && whose === "launch") await removeLearningFolder(on, dir, state);
      for (const [root, name] of [[`agents/${dir}`, "runs"], ["agents", dir]] as const) {
        try {
          await on(root).remove(name, { force: true });
        } catch (error) {
          // Not empty: another of its runs' folders, or something else of the agent, is still there.
          if (error instanceof WorkspaceError && error.code === "REFUSED") break;
          throw error;
        }
      }
    });
    if (!regional && whose === "launch" && !workspace) {
      await remove(`The agent ${agentId}'s learning folder on the Archil disk ${diskId}`, async on => removeLearningFolder(on, dir, await filesState(diskId)));
    }
  }

  /** Delete the copy of run `runId`'s folder that an import made at `place` (workspace/run-copies.ts), and nothing else of
   *  that agent's. It is refused and retried as removeRunFolder's; a disk that is gone needs no more work. */
  async function removeRunCopy(runId: string, { diskId, region, agentId }: RunCopyPlace): Promise<void> {
    await removeOnDisk(`The copy of the run ${runId}'s folder on the Archil disk ${diskId}`, diskId, async () => region,
      async on => {
        const runs = `agents/${agentDirName(agentId)}/runs`;
        await on(runs).remove(runId, { recursive: true, force: true });
        // A switch can take ownership while the ordinary folder is being removed.
        const state = await filesState(diskId);
        if (state?.owned === true) await on(serverKey(runs, true)).remove(runId, { recursive: true, force: true });
      });
  }

  /** Delete agents/<agent> and everything under it on a workspace's disk: `named` (a run's launch recorded it), else the
   *  disk of the agent's workspace, when it has one. A computer that still holds a folder in it is never forced off: the
   *  delete is refused, as an unreachable disk's is, and the next DELETE finishes it. Only on a server set to
   *  (deletesAgentFolders): else nothing asks the disk, the folder stays and the log names it. Answers whether the server
   *  is set to. */
  async function removeAgentFolder(agentId: string, named?: Pick<LaunchDisk, "diskId" | "region">): Promise<boolean> {
    // The delete has archived the agent now. A page admitted after the
    // delete's first check is either visible here or will see the archive.
    await refuseImportTarget(store.settings, agentId);
    const deletes = deletesAgentFolders(env);
    const settings = await loadArchilSettings(store, env);
    const disk = named ?? await workspaceDiskOf(store, (await store.agents.workspace(agentId)) ?? null, settings?.region, archilRegionsEnabled(env));
    if (disk === undefined) return deletes;
    if (!deletes) {
      errLine(logLine("workspace_disk_agent_folder_kept", { agent: agentId, disk: disk.diskId }));
      return false;
    }
    await removeOnDisk(`The agent ${agentId}'s folder on its workspace's Archil disk ${disk.diskId}`, disk.diskId, async (defaultRegion) => disk.region ?? defaultRegion,
      async (on) => {
        await on("agents").remove(agentDirName(agentId), { recursive: true, force: true });
        const state = await filesState(disk.diskId);
        if (state?.owned === true) await on(serverKey("agents", true)).remove(agentDirName(agentId), { recursive: true, force: true });
      });
    return true;
  }

  /** Runs `action` over disk `diskId`'s file API, `what` naming what it deletes there. A disk Archil confirms is gone needs
   *  no more work; Archil off or a missing key is 503, any other failure 424. */
  async function removeOnDisk(what: string, diskId: string, regionOf: (defaultRegion: string) => Promise<string>, action: (on: (root: string) => Workspace) => Promise<void>): Promise<void> {
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) throw new ApiError("unavailable", `${what} is not deleted yet: Archil is off on this server, so it can't be reached. Turn Archil on again (PUT /v2/workspace/archil)`);
    const account = await accountFor(settings, await regionOf(settings.region), `${what} can't be deleted`);
    const disk = (options.control?.makeDisk ?? archilDisk)({ disk: diskId, region: account.region, s3BaseUrl: account.s3Url, key: account.control.key });
    // A hold another client has on a path (a computer's mount) is waited on this long, not a run's 60 s.
    const on = (root: string) => archilWorkspace(disk, root, { queueMs: 5_000 });
    try {
      await action(on);
    } catch (error) {
      if (await diskGone(account.control, diskId)) return;
      throw new ApiError("upstream_failed", `${what} is not deleted there yet: ${describe(error).split(account.control.key()).join("[the key]")}`);
    }
  }

  /** Before learning moved to the store, a run on a caller's disk wrote its correction and exec spill here. */
  async function removeLearningFolder(on: (root: string) => Workspace, dir: string, state: DiskState | undefined): Promise<void> {
    const agent = on(`agents/${dir}`);
    if (state?.owned === true) await on(serverKey(`agents/${dir}`, true)).remove(spillFolderOf("learning"), { recursive: true, force: true });
    if (state?.switched) return;
    for (const name of ["learning", spillFolderOf("learning")]) await agent.remove(name, { recursive: true, force: true });
  }

  /** Whether Archil's control plane says disk `diskId` is gone: its read answers that the account has no such disk (404,
   *  getDisk's undefined) or reads it as deleted. Only Archil's word counts: a read that fails (not reached, a 5xx, the key
   *  refused) says nothing, so the disk is taken as still there. */
  async function diskGone(control: ArchilAccount["control"], diskId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const disk = await getDisk(control, diskId, signal ? { signal } : {});
      return disk === undefined || disk.status === "deleted";
    } catch {
      return false;
    }
  }

  /** The request's workspace's own disk (workspace/workspace-disk.ts): none until POST /v2/workspace/disk makes it. With
   *  `agents`, each agent's folder and instructions file on it, by the agent's id. */
  async function workspaceDiskView(workspace: string | null, agents: readonly string[] = []): Promise<WorkspaceDiskView> {
    const settings = await loadArchilSettings(store, env);
    const showRegion = archilPlacementEnabled(env);
    const disk = settings && await workspaceDiskOf(store, workspace, settings.region, showRegion);
    if (!disk) return { on: settings !== undefined, workspace_disk: null };
    const folders = [...new Set(agents)].sort().map((agentId) => ({ agent_id: agentId, folder: `${agentFolderKey(agentId)}/`, instructions: agentInstructionsKey(agentId) }));
    return { on: true, workspace_disk: {
      disk_id: disk.diskId, ...(showRegion ? { region: disk.region } : {}), pending: disk.pending === true,
      folders: WORKSPACE_FOLDERS.map((folder) => `${folder}/`), desk: DESK_INSTRUCTIONS, agents: folders,
    } };
  }

  /** Resolve one disk and account per request, even when listing several folders. A missing disk
   *  or Archil off gives 404. An unavailable account gives 503. */
  async function workspaceDiskFiles(workspace: string | null) {
    const settings = await loadArchilSettings(store, env);
    const disk = settings && await workspaceDiskOf(store, workspace, settings.region, archilPlacementEnabled(env));
    if (settings === undefined || disk === undefined) throw new ApiError("not_found", "This workspace has no disk yet: make it with POST /v2/workspace/disk (agentrun fs setup).", { details: { reason: "no_workspace_disk" } });
    if (disk.removing) throw new ApiError("unavailable", workspaceDiskDeletingWords(disk.diskId));
    const account = await accountFor(settings, disk.region, "The workspace's Archil disk can't be read");
    const files = (options.control?.makeDisk ?? archilDisk)({ disk: disk.diskId, region: disk.region, s3BaseUrl: account.s3Url, key: account.control.key });
    const folder = (root: string) => archilWorkspace(files, root, { region: disk.region });
    // Check the resolved disk again immediately before a mutation, even after a slow upload.
    const checkWrite = async () => {
      const state = await filesState(disk.diskId);
      if (state && ((state.switched && !state.done) || (state.holder && state.until! > await store.sealedKeys.clock()))) {
        throw new DiskBusy();
      }
    };
    return Object.assign(folder, { checkWrite });
  }

  /** The request's workspace's own disk made (or found, for a workspace whose ensure was cut off) and laid out, with a
   *  folder and an AGENTS.md for each of `agents`, keeping every file people wrote there. Archil off is 412; the plan's
   *  disk limit 412 too; anything else Archil refuses is 424, in words with no secret. */
  async function ensureWorkspaceDiskNow(workspace: string | null, agents: readonly string[], signal?: AbortSignal): Promise<WorkspaceDiskView & { made: boolean; created: readonly string[] }> {
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) throw new ApiError("precondition_failed", `A workspace disk is on Archil, and ${OFF}`);
    const stored = await workspaceDiskOf(store, workspace, settings.region, archilPlacementEnabled(env));
    const region = placedDiskRegion("workspace", stored?.region, settings, env);
    const account = await accountFor(settings, region, "The workspace's Archil disk can't be made");
    let ensured;
    try {
      ensured = await ensureWorkspaceDisk({
        store, workspace, agents, control: account.control, defaultRegion: settings.region, placement: archilPlacementEnabled(env), ...(signal ? { signal } : {}),
        disk: (diskId) => (options.control?.makeDisk ?? archilDisk)({ disk: diskId, region, s3BaseUrl: account.s3Url, key: account.control.key }),
      });
    } catch (error) {
      const words = describe(error).split(account.control.key()).join("[the key]");
      if (error instanceof WorkspaceDiskRefused && (error.limit || error.deleting)) throw new ApiError("precondition_failed", words);
      throw new ApiError("upstream_failed", words);
    }
    return { ...(await workspaceDiskView(workspace, agents)), made: ensured.made, created: ensured.created };
  }

  /** A refused delete's mark taken off, while the row still names `diskId` and no delete of it was sent. A row this
   *  delete `added` for a disk found by its name is removed, so the refusal changes nothing. */
  async function unmarkWorkspaceDisk(key: string, diskId: string, added: boolean): Promise<void> {
    const now = await store.settings.get(key) as Record<string, unknown> | null | undefined;
    if (now?.diskId !== diskId || now.removing !== true || now.deleteSent === true) return;
    if (added) return void await store.settings.removeIf(key, now);
    const { removing: _, ...kept } = now;
    await store.settings.replaceIf(key, now, kept);
  }

  /** The workspace's disk row, marked `removing`, with its disk. A create cut off before its row was stored leaves a
   *  disk under the workspace's name, in the region an ensure makes it or in the default one: it is stored here, marked
   *  (`added`). Undefined when there is neither a row nor such a disk. */
  async function markWorkspaceDisk(workspace: string | null, settings: ArchilSettings, signal?: AbortSignal) {
    const key = workspaceDiskKey(workspace);
    const scope = { kind: "workspace", id: workspace } as const;
    let added = false;
    for (;;) {
      const row = await storedDiskRow(store, key, scope, settings.region, archilRegionsEnabled(env));
      if (row) {
        const marked: Record<string, unknown> = { ...row.value as Record<string, unknown>, removing: true };
        if (!await store.settings.replaceIf(key, row.value, marked)) continue;
        return { key, disk: row.disk, marked, added };
      }
      if (added) throw new ApiError("unavailable", `The settings row ${key} names no Archil disk that can be read.`);
      const name = workspaceDiskNameOf(await serverIdOf(store), workspace);
      for (const region of new Set([placedDiskRegion("workspace", undefined, settings, env), settings.region])) {
        const account = await accountFor(settings, region, "The workspace's Archil disk can't be looked for");
        const found = await diskNamed(account.control, name, signal ? { signal } : {}).catch((error: unknown) => {
          throw new ApiError("upstream_failed", `Archil could not be asked for the workspace's disk ${name}: ${describe(error).split(account.control.key()).join("[the key]")}`);
        });
        if (found === undefined || found.status === "deleted") continue;
        await store.settings.putIfAbsent(key, { diskId: found.id, region, scope, pending: true, removing: true });
        added = true;
        break;
      }
      if (!added) return undefined;
    }
  }

  /** The request's workspace's own disk deleted at Archil, then forgotten (DELETE /v2/workspace/disk). Its row is marked
   *  `removing` before anything is checked (workspace-disk.ts: nothing uses a marked disk). Refused while the workspace
   *  has any agent (`agents`), a live run is on the disk, or a computer holds a folder of it; a refusal takes the mark
   *  off. `deleteSent` is written before Archil is asked to delete: from then on the mark stays until Archil itself
   *  answers the disk is gone, and the next call goes on from there. */
  async function deleteWorkspaceDiskNow(workspace: string | null, agents: (all: boolean) => Promise<readonly string[]>, signal: AbortSignal): Promise<DeletedWorkspaceDisk> {
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) {
      // Nothing was ever made, so a caller that is cleaning up passes.
      if (!await store.settings.get(workspaceDiskKey(workspace))) return { on: false, workspace_disk: null, removed: null };
      throw new ApiError("precondition_failed", `A workspace disk is on Archil, and ${OFF}`);
    }
    const found = await markWorkspaceDisk(workspace, settings, signal);
    if (found === undefined) return { on: true, workspace_disk: null, removed: null };
    const { key, disk: { diskId, region }, marked, added } = found;
    const context = { signal };
    let account: Awaited<ReturnType<typeof accountFor>>;
    let scrub: (error: unknown) => string;
    /** Archil's word that the disk is gone already, after a delete sent earlier: nothing is left to check or keep. */
    let gone = false;
    /** When a delete of this disk was first sent. */
    const since = typeof marked.deleteSentAt === "string" ? marked.deleteSentAt : new Date().toISOString();
    try {
      account = await accountFor(settings, region, `the workspace's disk ${diskId} can't be deleted`);
      const { control } = account;
      scrub = (error) => describe(error).split(control.key()).join("[the key]");
      gone = marked.deleteSent === true && await diskGone(control, diskId, signal);
      if (!gone) {
        const ids = await agents(true);
        if (ids.length > 0) throw new ApiError("precondition_failed", `the workspace has ${ids.length} agent${ids.length === 1 ? "" : "s"}, archived ones counted: delete ${ids.length === 1 ? "it" : "them"} first (DELETE /v2/agents/{id}), then delete its disk ${diskId}`);
        // No agent's run is left to count by agent: the runs whose launch names the disk, or can't be read.
        const live = await liveRunsOnDisk(store.runs, "", diskId);
        if (live > 0) throw new ApiError("precondition_failed", `${live} live run${live === 1 ? " is" : "s are"} on the workspace's disk ${diskId}: stop ${live === 1 ? "it" : "them"} first`);
        // Archil lists exclusive holds alone: a computer that mounted only a folder many share (--conditional) is not seen
        // here. A run's computer is, by the agent's own folder, which it always holds. A mount without one needs its own check.
        const held = await listDelegations(control, diskId, context).catch(async (error: unknown) => {
          if (await diskGone(control, diskId, signal)) return [];
          throw new ApiError("upstream_failed", `Archil could not be asked who holds a folder of the workspace's disk ${diskId}: ${scrub(error)}`);
        });
        if (held.some((one) => !one.isOrphaned)) throw new ApiError("precondition_failed", `a computer holds a folder of the workspace's disk ${diskId}: end its pane first`);
        if (!await store.settings.replaceIf(key, marked, { ...marked, deleteSent: true, deleteSentAt: since })) throw new ApiError("unavailable", `The workspace's disk ${diskId} changed while it was checked: call the delete again.`);
      }
    } catch (error) {
      await unmarkWorkspaceDisk(key, diskId, added);
      throw error;
    }
    if (!gone) {
      let refused: unknown;
      await deleteDisk(account.control, diskId, context).catch((error: unknown) => { refused = error; });
      const wait = options.control?.goneMs ?? GONE_MS;
      const until = Date.now() + wait;
      // A delete Archil refused, or did not answer, is asked about once: it may have been done all the same.
      while (!await diskGone(account.control, diskId, AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, until - Date.now()))]))) {
        if (refused !== undefined || signal.aborted || Date.now() >= until) {
          // Nobody can use the disk or make another until it is gone, so each try that leaves it is in the log.
          errLine(logLine("workspace_disk_delete_unconfirmed", { workspace: workspace ?? "none", disk: diskId, since, level: "warn" }), "warn");
          throw new ApiError("upstream_failed", `The delete of the workspace's disk ${diskId} is not confirmed${refused === undefined ? "" : ` (${scrub(refused)})`}: it stays unused, so call the delete again.`);
        }
        await new Promise((done) => setTimeout(done, Math.min(500, wait / 4)));
      }
    }
    const now = await store.settings.get(key) as { diskId?: unknown } | null | undefined;
    if (now?.diskId === diskId) await store.settings.removeIf(key, now);
    return { on: true, workspace_disk: null, removed: { disk_id: diskId } };
  }

  /** `deleteWorkspaceDiskNow` in the workspace's turn, answered within ANSWER_MS: its calls to Archil stop then, and a
   *  delete still waiting for its turn then changes nothing. */
  function deleteWorkspaceDisk(workspace: string | null, agents: (all: boolean) => Promise<readonly string[]>, signal?: AbortSignal): Promise<DeletedWorkspaceDisk> {
    const limit = AbortSignal.timeout(options.control?.answerMs ?? ANSWER_MS);
    const until = signal ? AbortSignal.any([signal, limit]) : limit;
    return new Promise((resolve, reject) => {
      const giveUp = (): void => reject(new ApiError("unavailable", "Another call for this workspace's disk is still running: call the delete again."));
      until.addEventListener("abort", giveUp, { once: true });
      inTurn(workspaceDiskKey(workspace), async () => {
        until.removeEventListener("abort", giveUp);
        until.throwIfAborted();
        return deleteWorkspaceDiskNow(workspace, agents, until);
      }).then(resolve, reject);
    });
  }

  /** With no from_disk, resolve sources from the run records and check ownership before discovery.
   *  With from_disk, copy that disk's selected part onto the workspace's own disk, into the folder
   *  of the workspace's agent named by `external` or `to_agent_id` (workspace/disk-import.ts). Only a request in a
   *  workspace, and only from a disk that is no workspace's own, no other workspace's agent's own and no other workspace's
   *  launch disk, of an agent in no workspace or this one none of whose runs is another workspace's. `runs` are the runs
   *  the caller attests are this workspace's: each must be a run of the agent, in this workspace or none, that named the
   *  disk. For the same agent, listed runs already on the workspace disk are counted and left out. */
  async function importAgentFolder(workspace: string | null, body: unknown) {
    if (workspace === null) throw new ApiError("forbidden", "An import copies into a workspace's disk: send it in a workspace (AgentRun-Workspace).");
    const given = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
    const issues: InputIssue[] = unknownFields(given, BODY_FIELDS.importWorkspaceDiskFolder);
    const { from_disk: fromDisk, from_agent_id: fromAgent, from_region: fromRegion, to_agent_id: toAgent, external, runs } = given;
    const ref = external as Record<string, unknown> | undefined;
    if (fromDisk === undefined && fromRegion !== undefined) issues.push({ field: "from_region", reason: "invalid", message: "Only an explicit disk takes a region." });
    if (fromDisk !== undefined && (typeof fromDisk !== "string" || !ARCHIL_DISK_ID.test(fromDisk))) issues.push({ field: "from_disk", reason: "invalid", message: "an Archil disk id, dsk-<16 hex digits>" });
    if (fromRegion !== undefined && (typeof fromRegion !== "string" || !Object.hasOwn(ARCHIL_S3_URLS, fromRegion))) issues.push({ field: "from_region", reason: "invalid", message: `one of ${Object.keys(ARCHIL_S3_URLS).join(", ")}` });
    if (typeof fromAgent !== "string" || !ID.test(fromAgent)) issues.push({ field: "from_agent_id", reason: "invalid", message: "an agent id of this server" });
    if ((toAgent === undefined && external === undefined) ||
        (toAgent !== undefined && (external !== undefined || typeof toAgent !== "string" || !ID.test(toAgent)))) {
      const message = "Supply exactly one of external or a valid to_agent_id.";
      throw new ApiError("bad_request", message, { fields: [{ field: "to_agent_id", reason: "invalid", message }] });
    }
    if (toAgent === undefined && (typeof ref !== "object" || ref === null || !["source", "kind", "id"].every((field) => typeof ref[field] === "string" && ref[field] !== "") || /:/.test(`${ref.source}${ref.kind}`))) {
      issues.push({ field: "external", reason: "invalid", message: "{ source, kind, id }: the reference of the workspace's agent the folder is copied to" });
    }
    if (!Array.isArray(runs) || runs.length === 0 || runs.length > IMPORT_RUNS_MAX || !runs.every((run) => typeof run === "string" && ID.test(run))) {
      issues.push({ field: "runs", reason: "invalid", message: `the ids of the agent's runs this workspace's caller vouches for, 1 to ${IMPORT_RUNS_MAX}` });
    }
    if (issues.length) throw invalid(issues);
    const listed = new Set(runs as string[]);
    const fromAgentId = fromAgent as string;
    const missing = () => new ApiError("not_found", "no agent for this external reference");
    const checkTarget = async () => {
      if (toAgent === undefined) return;
      const agent = await store.agents.get(toAgent);
      if (!agent || agent.archivedAt !== null || agent.purgedAt !== null || await store.agents.workspace(toAgent) !== workspace) throw missing();
    };
    await checkTarget();
    const refKey = toAgent === undefined ? externalKey(ref as { source: string; kind: string; id: string }) : undefined;
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) throw new ApiError("precondition_failed", `An import is onto a workspace's Archil disk, and ${OFF}`);
    const target = await workspaceDiskOf(store, workspace, settings.region, archilPlacementEnabled(env));
    if (target?.removing) throw new ApiError("precondition_failed", workspaceDiskDeletingWords(target.diskId));
    if (target?.pending || (!target && given.dry !== true)) throw new ApiError("not_found", "This workspace has no disk yet: make it with POST /v2/workspace/disk.");
    const skipDisk = toAgent === fromAgentId ? target?.diskId : undefined;
    const workspaceRuns = new Set<string>();
    const sources = fromDisk === undefined
      ? await importSources(store, workspace, fromAgentId, listed, settings.region, given.dry === true ? undefined : target?.region, archilPlacementEnabled(env), skipDisk)
      : undefined;
    if (typeof fromDisk === "string") {
      const fromDiskId = fromDisk;
      if (fromDiskId === target?.diskId) throw new ApiError("bad_request", "from_disk is this workspace's own disk: there is nothing to copy.");
      const refuse = (why: string): never => { throw new ApiError("forbidden", `${fromAgentId}'s folder on ${fromDiskId} can't be imported here: ${why}.`); };
      if (await workspaceOfDisk(store, fromDiskId) !== undefined) refuse("the disk is a workspace's own disk");
      for (const owner of await agentsOnDisk(store, fromDiskId)) {
        const ownerWorkspace = await store.agents.workspace(owner);
        if (ownerWorkspace != null && ownerWorkspace !== workspace) refuse("the disk is another workspace's agent's own disk");
      }
      const launch = await store.settings.get(launchDiskKey(fromDiskId)) as { workspace?: unknown; shared?: unknown } | null | undefined;
      if (launch && (launch.shared === true || (launch.workspace !== undefined && launch.workspace !== workspace))) refuse("the disk is held by another workspace");
      if (await store.agents.get(fromAgentId) === undefined) refuse("no such agent");
      const agentWorkspace = await store.agents.workspace(fromAgentId);
      if (agentWorkspace !== null && agentWorkspace !== workspace) refuse("the agent is another workspace's");
      if ((await store.runs.list({ agentId: fromAgentId, disk: fromDiskId, purged: true, limit: 1 })).length === 0) refuse("no run of the agent used that disk");
      // The runs listed are the agent's, in this workspace or none (the caller vouches for those), on the disk; and no run of
      // the agent at all is another workspace's or another tenant's, so the agent's home/ and workspace/ hold no other
      // workspace's work.
      const ofAgent = new Map((await store.runs.list({ agentId: fromAgentId, purged: true })).map((run) => [run.id, run]));
      const ranIn = new Map<string, string | null>();
      // A run's tenant: its workspace, else the fetch group a backend named for it (fetch-group.ts). A backend's shared agent
      // of no workspace runs every tenant's starts, and the fetch group is the only tenant name the server holds for those.
      for (const id of ofAgent.keys()) ranIn.set(id, (await store.runs.fetchScope(id))?.name ?? null);
      for (const id of listed) {
        if (!ofAgent.has(id)) refuse(`listed run ${id} is not a run of the agent`);
        if (ranIn.get(id) !== null && ranIn.get(id) !== workspace) refuse(`listed run ${id} is another workspace's`);
        if (skipDisk && (await importRunDisk(store, id, true))?.diskId === skipDisk) {
          workspaceRuns.add(id);
          continue;
        }
        if (ofAgent.get(id)!.disk !== fromDiskId) refuse(`listed run ${id} never named the disk`);
      }
      for (const ran of ranIn.values()) if (ran !== null && ran !== workspace) refuse("a run of the agent is another workspace's");
    }
    const selected = [...listed].filter(id => !workspaceRuns.has(id));
    const mapped = refKey === undefined ? undefined : await store.agents.byExternal(refKey);
    if (mapped && (await store.agents.workspace(mapped.id)) !== workspace) throw missing();
    const { part, run_id: run, move_id: move, dry = false, close = false, cursor: supplied = "" } = given;
    // External imports keep their path cursors. Qualify every continuation
    // returned for an id, including those inside individual source parts.
    const prefix = toAgent === undefined ? "" : `agent:${toAgent}:`;
    if (typeof supplied === "string" && supplied &&
        (prefix ? !supplied.startsWith(prefix) || supplied === prefix : supplied.startsWith("agent:"))) {
      throw new ApiError("bad_request", "Supply the last path returned for this import.");
    }
    const cursor = typeof supplied === "string" ? supplied.slice(prefix.length) : supplied;
    function qualify(result: { next: string | null; sources?: { parts: { next: string | null }[] }[] }) {
      if (!prefix) return;
      if (result.next) result.next = prefix + result.next;
      for (const source of result.sources ?? []) for (const part of source.parts) {
        if (part.next) part.next = prefix + part.next;
      }
    }
    if (part !== "home" && part !== "workspace" && part !== "run" && !((close === true || sources) && part === undefined)) {
      issues.push({ field: "part", reason: "invalid", message: "Choose home, workspace or run." });
    }
    const listedRun = typeof run === "string" && listed.has(run);
    if (part === "run" ? !listedRun && !(sources && run === undefined) : run !== undefined) {
      issues.push({ field: "run_id", reason: "invalid", message: "Only a run part takes an id from runs." });
    }
    if (typeof move !== "string" || !ID.test(move)) issues.push({ field: "move_id", reason: "invalid", message: "Supply an id for the move." });
    if (typeof dry !== "boolean") issues.push({ field: "dry", reason: "invalid", message: "Supply a boolean." });
    if (typeof close !== "boolean" || (close && dry)) issues.push({ field: "close", reason: "invalid", message: "Close a move separately from a preview." });
    const root = part === "run" && typeof run === "string" ? `runs/${run}/work` : part;
    if (typeof cursor !== "string" || Buffer.byteLength(cursor) > 8192 || (!sources && cursor && (typeof root !== "string" ||
        !(cursor === root || cursor.startsWith(root + "/") || /^bytes:(?:[a-f0-9]{2})+$/.test(cursor)) ||
        cursor.split("/").some((name) => !name || name === "." || name === ".." || name.includes("\0"))))) {
      issues.push({ field: "cursor", reason: "invalid", message: "Supply the last path returned for this part." });
    }
    if (issues.length) throw invalid(issues);

    const region = (fromRegion as string | undefined) ?? settings.region;
    const destination = placedDiskRegion("workspace", target?.region, settings, env);
    const crossRegion = sources ? sources.groups.some(group => group.region !== destination) : region !== destination;
    if (!dry && crossRegion) throw new ApiError("precondition_failed", "Import requires disks in the same region.");
    const openDisk = async (disk: string, region: string, preview = false) => {
      const account = await accountFor(settings, region, "The disks can't be opened for import");
      return (options.control?.makeDisk ?? archilDisk)({ disk, region, s3BaseUrl: account.s3Url, key: account.control.key,
        ...(preview ? { singleStreamAttempt: true } : {}) });
    };
    let disk: ArchilDisk | undefined;
    if (target && !crossRegion) {
      if (noExecRegionOf(target)) throw new ApiError("precondition_failed", "This region has no disk exec for imports.");
      disk = await openDisk(target.diskId, target.region);
      if (!disk.importExec) throw new ApiError("precondition_failed", "Import requires disk exec with two folder mounts.");
    }

    const runReason = async (run: unknown): Promise<RunReason | undefined> => {
      if (typeof run !== "string") return;
      const unreadable = { kind: "for_now", reason: "unreadable" } as const;
      try {
        const row = await store.runs.get(run);
        if (!row) return unreadable;
        if (await folderGone(store, row)) return { kind: "for_good", reason: "removed" };
        if (await holdsPlace(store, run)) return { kind: "for_good", reason: "holds_place" };
        const rest = await notAtRest(store, row);
        if (rest) return { kind: "for_now", reason: rest === "earlier_run_busy" ? "working" : "saving" };
        if (await packRecorded(store.settings, run)) return unreadable;
        const launch = readLaunchBody((await store.runs.launch(run)).body);
        if (!launch) return unreadable;
        if (await filesUnfinished(store, run, launch)) return { kind: "for_now", reason: "saving" };
        const cut = await runCutValues({ serverSecrets: () => [], signIns: options.signIns?.(), sealKey }, store, run);
        if (cut === "unreadable") return unreadable;
      } catch {
        return unreadable;
      }
    };
    async function wakeSet() {
      for (const row of await store.triggers.list(fromAgentId)) {
        const wake = wakeOf(row.target);
        if (!wake || wake.goal || row.disabled !== null) continue;
        if (stands(row, false)) return true;
        const pending = await store.triggers.pending(row.id);
        if (stands(row, pending.some((firing) => firing.status === "due"))) return true;
        const atHost = await store.triggers.wakesAtHost((row.target as { run_id: string }).run_id);
        if (stands(row, atHost.some((firing) => firing.triggerId === row.id))) return true;
      }
      return false;
    }
    const disks = sources ? sources.groups.map(group => group.diskId) : [fromDisk as string];
    if (target) disks.push(target.diskId);
    const targetId = toAgent ?? mapped?.id;
    const turn = targetId === undefined ? importAgentKey(refKey!) : importTargetKey(targetId);
    return inTurn(turn, () => withImportPage(store, disks, dry === true, id => openDisk(id, destination), async page => {
      await checkTarget();
      let existing = targetId;
      if (existing === undefined && refKey !== undefined) {
        existing = await importedAgentId(store.settings, refKey, workspace);
        if (!existing && await store.settings.get(importAgentKey(refKey)) !== undefined) throw missing();
      }
      const hasWake = !close && (!sources || sources.groups.length > 0) && await wakeSet();
      if (!target || !disk) {
        if (existing === fromAgentId && sources?.groups.some(group => group.diskId === target?.diskId)) {
          throw new ApiError("bad_request", "The source and destination are the same agent folder.");
        }
        const result = await previewImport({
          fromAgent: fromAgentId, runReason, cursor: cursor as string,
          why: [...(!target ? ["no_workspace_disk"] : []), ...(crossRegion ? ["other_region"] : [])],
          openDisk: async (id, region) => ({ disk: await openDisk(id, region, true), serverFiles: page.switched.has(id) }),
          part: part as string | undefined, run: run as string | undefined,
          sources: sources ?? { groups: [{ diskId: fromDisk as string, region, runs: selected, inferred: new Set() }], omitted: {} },
          automatic: !!sources,
        });
        if (workspaceRuns.size && !cursor) result.left_out.workspace_disk = workspaceRuns.size;
        if (hasWake && !cursor) result.left_out.wake_set = 1;
        qualify(result);
        return { agent_id: existing ?? null, disk_id: target?.diskId ?? null, ...result };
      }
      const agentId = existing ?? uuidv7();
      const job = {
        page, disk, region: target.region, fromAgent: fromAgentId, agentId, workspace, settings: store.settings,
        move: move as string, dry: dry === true, close: close === true, cursor: cursor as string,
        checkTarget,
        reserve: async () => {
          if (refKey !== undefined && !mapped && await reserveImportAgent(store.settings, refKey, workspace, agentId) !== agentId) throw missing();
        },
      };
      const result = sources
        ? await copyAgentSources(job, sources, part as string | undefined, run as string | undefined, runReason)
        : !close && typeof run === "string" && workspaceRuns.has(run) ? emptyImportPage()
        : await copyAgentFolder({ ...job, fromDisk: fromDisk as string, part: root as string, runs: selected, runReason: () => runReason(run) });
      if (workspaceRuns.size && !close) result.left_out.workspace_disk = workspaceRuns.size;
      if (hasWake) result.left_out.wake_set = 1;
      qualify(result);
      return { agent_id: agentId, disk_id: target.diskId, ...result };
    }, targetId));
  }

  return { view, save, off, test, agentView, removeAgentDisk, launchDiskRegion, checkLaunchDisk, removeRunFolder, removeRunCopy, removeAgentFolder, workspaceDiskView,
    ensureWorkspaceDisk: (workspace: string | null, agents: readonly string[], signal?: AbortSignal) => inTurn(workspaceDiskKey(workspace), () => ensureWorkspaceDiskNow(workspace, agents, signal)),
    deleteWorkspaceDisk, workspaceDiskFiles, importAgentFolder,
    switchRuns: (workspace: string, body: unknown) => switchRunsOnDisk(store, workspace, body, env, async (settings, disk, region) => {
      const account = await accountFor(settings, region, "The disks can't be opened for comparison");
      return (options.control?.makeDisk ?? archilDisk)({ disk, region, s3BaseUrl: account.s3Url, key: account.control.key });
    }),
  };
}

export type ArchilRoutes = ReturnType<typeof createArchilRoutes>;

/** One of the owner's Archil routes at its handler: its answer (sent 200), or an ApiError (sent with its status). An
 *  agent's route takes the agent as the dispatch read it. */
export async function archilRoute(routes: ArchilRoutes, name: string, request: { readonly body?: unknown; readonly signal?: AbortSignal; readonly agent?: RemovingAgent; readonly workspace?: { readonly name: string | null; readonly agents: (all?: boolean) => Promise<readonly string[]> } }): Promise<unknown> {
  if ((name === "getWorkspaceDisk" || name === "ensureWorkspaceDisk" || name === "deleteWorkspaceDisk") && request.workspace === undefined) throw new ApiError("not_found", "no workspace");
  if (name === "getWorkspaceDisk") return routes.workspaceDiskView(request.workspace!.name, await request.workspace!.agents());
  if (name === "ensureWorkspaceDisk") return routes.ensureWorkspaceDisk(request.workspace!.name, await request.workspace!.agents(), request.signal);
  if (name === "deleteWorkspaceDisk") return routes.deleteWorkspaceDisk(request.workspace!.name, request.workspace!.agents, request.signal);
  if (name === "getWorkspaceArchil") return routes.view();
  if (name === "putWorkspaceArchil") return routes.save(request.body);
  if (name === "deleteWorkspaceArchil") return routes.off();
  if (name === "testWorkspaceArchil") return routes.test(request.signal);
  if ((name === "getAgentArchil" || name === "deleteAgentArchil") && request.agent === undefined) throw new ApiError("not_found", "no agent");
  if (name === "getAgentArchil") return routes.agentView(request.agent!.id);
  if (name === "deleteAgentArchil") return routes.removeAgentDisk(request.agent!, request.signal);
  throw new ApiError("not_found", `no Archil route ${name}`);
}
