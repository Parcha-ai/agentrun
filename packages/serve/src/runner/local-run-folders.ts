// Where a run's files may be. On Archil (Mode 2), on any server. On the server's own disk (Mode 1, a local run folder),
// on any server that is not API-only. An API-only server is the hosted, multi-tenant one: it keeps every run's files on
// its agent's Archil workspace, does not start without the Archil settings (none set, a saved row that does not read, a
// variable set blank), and a claim for it that can't load them is refused in words, never a local folder. No setting
// brings local run folders back to an API-only server. A server that is not API-only keeps Mode 1 as its default; where it
// serves others (server.ts servesOthersOf: a public URL, or an address past loopback) on local run folders, its start says
// so on its log and GET /health says so (`run_folders`).
//
// A runner can't read the server's options, so the server says at each start, in the store, whether it serves others and
// whether it is API-only (SERVES_OTHERS_KEY), as it says its data root (disk-free.ts). Every pick of a run's mode reads it
// (runArchilSettings), and so does each runner's claim gate (localRunFolderRefusal). A store where no server has said it
// yet (its server is older than this) is the gate's to refuse, on Postgres, where a runner apart may meet one: a claim
// there reads it as before, a local run folder where no Archil settings are set.
import { ARCHIL_SETTINGS_ENV, type ArchilSettings, ArchilSettingsEnvInvalid, ArchilSettingsRowInvalid, loadArchilSettings } from "../archil-settings.js";
import type { KeyEnv } from "../key-meta.js";
import type { Settings } from "../store/store.js";
import { ClaimRefused } from "./loop-contract.js";

/** The setting each server start says, replacing the last start's: `{ v: 1, serves_others, api_only }`. The key and
 *  `serves_others` are the ones the guard on agents with their own host tools reads too. */
export const SERVES_OTHERS_KEY = "server.serves_others";

/** Says in the store whether the server starting now serves others, and whether it is API-only (its runs' files on
 *  Archil alone). */
export async function recordServesOthers(store: { readonly settings: Pick<Settings, "put"> }, servesOthers: boolean, apiOnly: boolean): Promise<void> {
  await store.settings.put(SERVES_OTHERS_KEY, { v: 1, serves_others: servesOthers, api_only: apiOnly });
}

/** Whether the server said at its last start that it is API-only, or undefined when no server said it in this store. */
async function apiOnlySaid(store: { readonly settings: Pick<Settings, "get"> }): Promise<boolean | undefined> {
  const said = await store.settings.get(SERVES_OTHERS_KEY);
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

const UNSAID = `No server has said in this store whether it is API-only (its server is older than this runner), and this runner has no Archil settings, so it claims no run: an API-only server's runs keep their files on Archil, never this machine's disk. Start the server at this release, or ${FIX}.`;

/** The Archil settings a run's folder is opened with: the settings (Mode 2), or undefined where a local run folder is
 *  allowed (Mode 1: a server that is not API-only). Anything else is LocalRunFolderRefused, in words: settings that don't
 *  load (a saved row that does not read, a variable set without the region) on any server; none set on an API-only
 *  server; or, with `unsaid: "refuse"`, none set where no server has said whether it is API-only (the claim gate's, on
 *  Postgres). The one pick of a run's mode on every claim path (the pi and CLI specs, a run's own process's host, a
 *  workflow run, a moved project's placement) and the server's read of a run's folder. */
export async function runArchilSettings(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv = {}, unsaid: "local" | "refuse" = "local"): Promise<ArchilSettings | undefined> {
  let settings: ArchilSettings | undefined;
  try {
    settings = await loadArchilSettings(store, env);
  } catch (error) {
    if (error instanceof ArchilSettingsRowInvalid) throw new LocalRunFolderRefused(rowWords(error.what));
    if (error instanceof ArchilSettingsEnvInvalid) throw new LocalRunFolderRefused(error.message);
    throw error;
  }
  if (settings !== undefined) return settings;
  const apiOnly = await apiOnlySaid(store);
  if (apiOnly === true) throw new LocalRunFolderRefused(apiOnlyWords(noneWhy(env)));
  if (apiOnly === false || unsaid === "local") return undefined;
  throw new LocalRunFolderRefused(UNSAID);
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
export const LOCAL_RUN_FOLDERS_WARNING = `WARNING: this server serves others (a public URL, or an address past loopback) and keeps its runs' files on its own disk (local run folders): every run's files sit on this machine. To keep them on each agent's Archil workspace, ${FIX}. GET /health says run_folders "local" while this holds.`;

/** Whether a server keeps its runs' folders on its own disk now (no Archil settings load): what the start of one that
 *  serves others warns of and its GET /health says. Settings that don't load are no local folder (each claim is refused
 *  in words). */
export async function runFoldersLocal(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv): Promise<boolean> {
  return (await loadArchilSettings(store, env).catch(() => null)) === undefined;
}

/** Why a runner can't claim now because a claim would be refused a local run folder (runArchilSettings), or undefined
 *  while it can: its claim gate's words (runner.ts claimGate), so queued runs wait, and fail, in them. `unsaid`: what a
 *  store no server has said whether it is API-only in is (default refused: a runner meets one only beside an older
 *  server). */
export async function localRunFolderRefusal(store: { readonly settings: Pick<Settings, "get"> }, env: KeyEnv = {}, unsaid: "local" | "refuse" = "refuse"): Promise<string | undefined> {
  try {
    await runArchilSettings(store, env, unsaid);
    return undefined;
  } catch (error) {
    if (error instanceof LocalRunFolderRefused) return error.message;
    throw error;
  }
}
