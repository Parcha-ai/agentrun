// A computer that dials this server, while a runner of an earlier build is there. Such a computer runs only the daemon
// file its runner names by sha256, and it fetches that file from the server. A deploy that rolls the server before its
// runners leaves, for a few minutes, earlier runners whose daemon the new server does not hold: a computer one of them
// starts then ends without dialing. So a run with such a computer, started or continued while one is there, waits for a
// runner of this build (store/new-runner-wait.ts). Here: which runners are earlier, and which computers dial.
import { connectOf, DAEMON_VERSION, PROVIDERS, serves } from "@parcha/agentrun-computer";
import { settingOptions } from "./computer-keys.js";
import { type ComputerSetting, computerOfPlace, type Definition, type PlaceView, settingOfDefinition } from "./computer-setting.js";
import { knowsSince, RUNNER_VERSION } from "./runner/presence.js";

/** Whether a runner whose row says `version` runs computers with the daemon a server of build `server` holds: the server's
 *  own build, or a release that carries this daemon version or a later one (knowsSince). DAEMON_VERSION rises with every
 *  change to the daemon's source, and is set above any release cut before that change, so the next raise is covered here. */
export const runsDaemon = (version: string | null, server: string = RUNNER_VERSION, daemon: string = DAEMON_VERSION): boolean =>
  version === server || knowsSince(daemon, version, server);

/** Whether a computer of `setting` dials the server: connectOf, over the options its provider is made with (the settings'
 *  defaults under its configuration's own). A provider or a connect unknown here reads as no: its claim refuses it in its
 *  own words. A paired computer is no provider's, and brings its own daemon. */
export function computerDials(setting: ComputerSetting | undefined): boolean {
  if (setting === undefined || setting.kind === "none" || setting.kind === "embedded") return false;
  const { kind, provider } = setting;
  const entry = PROVIDERS.find((one) => one.id === provider);
  try {
    return entry !== undefined && entry.capabilities.some((one) => serves(one, kind) && connectOf(entry, { ...settingOptions(entry.id), ...one.options }) === "dial");
  } catch {
    return false;
  }
}

/** Whether the computer of a run dials the server: the one its revision (`definition`) says, else its launch's place. */
export function runDials(definition: unknown, launch: unknown): boolean {
  const said = settingOfDefinition((definition ?? {}) as Definition)?.computer;
  const place = (launch as { place?: PlaceView } | null | undefined)?.place;
  return computerDials(said ?? (place ? computerOfPlace(place) : undefined));
}
