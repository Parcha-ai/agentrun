// Where a run's files may be. On Archil (Mode 2), on any server. On the server's own disk (Mode 1, a local run folder),
// on any server that is not API-only. An API-only server serves others over the API alone, with no owner on its machine:
// it keeps every run's files on its agent's Archil workspace, does not start without the Archil settings (none set, a
// saved row that does not read, a variable set blank), and a claim for it that can't load them is refused in words, never
// a local folder. No setting brings local run folders back to an API-only server. A server that is not API-only keeps
// Mode 1 as its default; where it serves others (serves-others.ts) on local run folders, its start says so on its log and
// GET /health says so (`run_folders`).
//
// A runner can't read the server's options, so the server says at each start, in the store, whether it is API-only
// (API_ONLY_KEY), as it says its data root (disk-free.ts). Every pick of a run's mode reads it (runArchilSettings), and so
// does each runner's claim gate (localRunFolderRefusal). A store where no server has said it yet (its server is older than
// this) pauses a runner apart on Postgres, where it may meet one, while it has no Archil settings of its own
// (unstampedPause): a pause, never a refusal, so the runs queued wait for the server's upgrade and none fails over it. A
// claim there reads it as before, a local run folder where no Archil settings are set. Whom the server serves is never
// read from this setting: a runner apart proves that only as serves-others.ts says.
import { ARCHIL_SETTINGS_ENV, type ArchilSettings, ArchilSettingsEnvInvalid, ArchilSettingsRowInvalid, loadArchilSettings } from "../archil-settings.js";
import type { KeyEnv } from "../key-meta.js";
import type { Settings } from "../store/store.js";
import { ClaimRefused } from "./loop-contract.js";

/** The setting each server start says, replacing the last start's: `{ v: 1, api_only }`. */
export const API_ONLY_KEY = "server.api_only";

/** Says in the store whether the server starting now is API-only (its runs' files on Archil alone). */
export async function recordApiOnly(store: { readonly settings: Pick<Settings, "put"> }, apiOnly: boolean): Promise<void> {
  await store.settings.put(API_ONLY_KEY, { v: 1, api_only: apiOnly });
}

/** Whether the server said at its last start that it is API-only, or undefined when no server said it in this store. */
async function apiOnlySaid(store: { readonly settings: Pick<Settings, "get"> }): Promise<boolean | undefined> {
  const said = await store.settings.get(API_ONLY_KEY);
  if (typeof said !== "object" || said === null) return undefined;
  const apiOnly = (said as { api_only?: unknown }).api_only;
  return typeof apiOnly === "boolean" ? apiOnly : undefined;
}

/** A claim (or a server's read of a run's folder) refused because the run's files would be on this machine's disk where
 *  the server keeps them on Archil, or its saved settings do not read: the run ends failed in these words, before any
 *  folder is made. */
export class LocalRunFolderRefused extends ClaimRefused {
  override name = "LocalRunFolderRefused";
}

/** The Archil settings variables `env` sets blank, which read as unset (key-meta.ts envValue). */
export const blankArchilEnv = (env: KeyEnv): string[] =>
  Object.values(ARCHIL_SETTINGS_ENV).filter((name) => Object.hasOwn(env, name) && typeof env[name] === "string" && env[name].trim() === "");

const FIX = `set ${ARCHIL_SETTINGS_ENV.region} and ARCHIL_API_KEY where the server and its runners start, or save the settings (PUT /v2/workspace/archil)`;

/** The words of a refusal on an API-only server, `why` the settings could not load. */
export const apiOnlyWords = (why: string): string =>
  `This server is API-only, so every run's files are on its agent's Archil workspace, and it can't load the Archil settings (${why}). It never keeps a run's files on its own disk: ${FIX}.`;

/** Why none load, said once: blank variables named, else none set. */
const noneWhy = (env: KeyEnv): string => {
  const blank = blankArchilEnv(env);
  if (blank.length === 0) return `none are set: no ${ARCHIL_SETTINGS_ENV.region} in this process's environment and none saved`;
  return `${blank.join(", ")} ${blank.length === 1 ? "is" : "are"} set blank, which reads as unset, and none are saved`;
};

/** The words of a saved settings row that does not read, on any server: never read as no settings. */
const rowWords = (what: string): string =>
  `This server's saved Archil settings do not read (${what}). A run never falls back to a local run folder from settings that were saved: save them again (PUT /v2/workspace/archil) or remove them (DELETE /v2/workspace/archil).`;

/** The words of a runner's pause on a store no server has said whether it is API-only in (unstampedPause). */
export const UNSTAMPED_PAUSE = `No server has said in this store whether it is API-only (its server is older than this runner), and this runner has no Archil settings, so it claims nothing for now: an API-only server's runs keep their files on Archil, never this machine's disk. The runs queued wait; it claims once a server of this release starts on the store, or ${FIX}.`;

/** The Archil settings a run's folder is opened with: the settings (Mode 2), or undefined where a local run folder is
 *  allowed (Mode 1: a server that is not API-only, or one older than this, which says nothing). Anything else is
 *  LocalRunFolderRefused, in words: settings that don't load (a saved row that does not read, a variable set without the
 *  region) on any server, or none set on an API-only server. The one pick of a run's mode on every claim path (the pi and
 *  CLI specs, a run's own process's host, a workflow run, a pane, a moved project's placement) and the server's reads of a
 *  run's folder and its uploads. `noFolder`: the claim keeps no run's folder at all (a computer held with no agent), so
 *  having no settings refuses nothing: no run's files reach a local disk either way. Settings that don't load still refuse. */
export async function runArchilSettings(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv = {}, options: { readonly noFolder?: boolean } = {}): Promise<ArchilSettings | undefined> {
  let settings: ArchilSettings | undefined;
  try {
    settings = await loadArchilSettings(store, env);
  } catch (error) {
    if (error instanceof ArchilSettingsRowInvalid) throw new LocalRunFolderRefused(rowWords(error.what));
    if (error instanceof ArchilSettingsEnvInvalid) throw new LocalRunFolderRefused(error.message);
    throw error;
  }
  if (settings !== undefined || options.noFolder === true) return settings;
  if ((await apiOnlySaid(store)) === true) throw new LocalRunFolderRefused(apiOnlyWords(noneWhy(env)));
  return undefined;
}

/** Why a runner pauses its claims now (runner.ts claimPause), or undefined while it need not: a store where no server has
 *  said whether it is API-only (its server is older than this runner) while no Archil settings load here, so a claim
 *  could make a local run folder for an API-only server. A pause, never the claim gate's refusal: a refusal on every live
 *  runner fails the runs queued (server.ts's sweep, an older server's too), where a pause leaves them waiting for the
 *  server's start to say it. Settings that don't load are the gate's to refuse, in their own words. */
export async function unstampedPause(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv = {}): Promise<string | undefined> {
  if ((await apiOnlySaid(store)) !== undefined) return undefined;
  const settings = await loadArchilSettings(store, env).catch(() => null);
  return settings === undefined ? UNSTAMPED_PAUSE : undefined;
}

/** The code an API-only server's start without the Archil settings is refused under. */
export const API_ONLY_NO_ARCHIL = "API_ONLY_NO_ARCHIL";

/** Why an API-only server can't start, in words, or undefined when it can: none are set (a variable set blank, an
 *  unfilled template value, reads as unset, and is named), the environment's settings are half set, or the saved row does
 *  not read. A blank optional variable beside settings that load (an S3 URL a known region gives, an image) stops
 *  nothing: no run's folder falls to the server's disk over it. */
export async function apiOnlyStartRefusal(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv): Promise<string | undefined> {
  let why: string | undefined;
  try {
    if ((await loadArchilSettings(store, env)) === undefined) why = noneWhy(env);
  } catch (error) {
    if (error instanceof ArchilSettingsRowInvalid) why = `its saved row does not read as settings: ${error.what}; save them again or remove them`;
    else if (error instanceof ArchilSettingsEnvInvalid) why = error.message.replace(/\.$/, "");
    else throw error;
  }
  return why === undefined ? undefined : `${API_ONLY_NO_ARCHIL}: ${apiOnlyWords(why)}`;
}

/** The line a server that serves others, and is not API-only, says at its start when its runs' folders are on its own
 *  disk (no Archil settings set). */
export const LOCAL_RUN_FOLDERS_WARNING = `WARNING: this server serves others (a public URL, a listener past loopback, more than one token, or a store in Postgres) and keeps its runs' files on its own disk (local run folders): every run's files sit on this machine. To keep them on each agent's Archil workspace, ${FIX}. GET /health says run_folders "local" while this holds.`;

/** Whether a server keeps its runs' folders on its own disk now (no Archil settings load): what the start of one that
 *  serves others warns of and its GET /health says. Settings that don't load are no local folder (each claim is refused
 *  in words). */
export async function runFoldersLocal(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv): Promise<boolean> {
  return (await loadArchilSettings(store, env).catch(() => null)) === undefined;
}

/** Why a runner can't claim now, or undefined while it can: its claim gate's words (runner.ts claimGate), so queued runs
 *  wait, and fail, in them. Only what refuses every claim: Archil settings that don't load (a saved row that does not
 *  read, a variable set without the region), which even a claim that keeps no run's folder reads. An API-only server
 *  with no settings is no refusal here: each claim that would keep a run's folder is refused at its own pick
 *  (runArchilSettings), before any folder is made, while one that keeps none (a computer held with no agent) still runs.
 *  A gate's refusal would fail every queued run (server.ts's sweep), those too. */
export async function localRunFolderRefusal(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv = {}): Promise<string | undefined> {
  try {
    await runArchilSettings(store, env, { noFolder: true });
    return undefined;
  } catch (error) {
    if (error instanceof LocalRunFolderRefused) return error.message;
    throw error;
  }
}
