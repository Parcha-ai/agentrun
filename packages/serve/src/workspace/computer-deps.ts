import { missedCommands } from "./command-watch.js";
// A run's computer, composed once per process: the runner (runner/main.ts) and the server both take computerForClaim and
// its process-wide deps from computerDepsFrom, so nothing composes them a second time. A spec builder adds only the
// claim's own (its mode, its Workspace, the seal key, the Archil mount's revoke). The computerForClaim it gives
// (claimComputer) reads what the run's launch lets the computer reach (box_allow) from the launch row: none for a runner
// place, Docker for a Mode 1 sandbox place, a vendor's computer by the agent's setting, faux's under --faux. Both runner
// entrypoints (the CLI's runner and the test server's) take it in place of harness-loops.ts's stopgap.
//
// What it composes: the computer package's kind registry; every provider built through the one provider builder
// (computer-providers.ts computerProviderMakers, the package's providerFor); the computer's spec by provider and kind
// (computerSpecOf); the mount check the claim's attach runs (the package's readBackOf); and each provider key read as the
// server reads it (key-meta.ts keyReader: the environment's value, else the saved one opened with the seal key). Settings
// → Computers' factories come from the same makers. Under --faux, faux-computers.ts's registry, key table, launch and
// factories stand in for the package's.
//
// A key goes into the server-side provider call alone (the provider's create() options): the spec a computer is made
// with names no key, no account key and no database or Redis credential, and carries no environment at all.
import type { RunnerDial } from "../dial-handover.js";
import type { HostStep } from "../timeline/index.js";
import { isIP } from "node:net";
import { posix } from "node:path";
import { type AttachHub, type ComputerSpec, DEFAULT_DOCKER_IMAGE, DEFAULT_MAX_TUNNELS, DOCKER_RECIPE, DOCKER_RECIPE_HAS, type DockerVolume, MAX_TUNNELS_CEILING, maxTunnelsOf, PROVIDERS, providerFor, readBackOf, servingRefusals, SETTING_KINDS } from "@parcha/agentrun-computer";
// The local container engine's provider, for its check() of the operator's size settings at the start (dockerLimitsOf).
import { DockerProvider } from "@parcha/agentrun-computer/docker";
import type { DockerPaths } from "../box-paths.js";
import { dockerDaemonCheck } from "../docker-daemon.js";
import { type HostRead, unionOf } from "../docker-host-addresses.js";
import { KEY_TABLE, type ProviderFactories } from "../computer-keys.js";
import { archilRegionsEnabled } from "../archil-settings.js";
import type { FauxComputers } from "../faux-computers.js";
import { envValue, type KeyEnv, keyReader } from "../key-meta.js";
import { boxAllowOf, boxAllowSetIn } from "../box-settings.js";
import { BOX_CPUS_ENV, BOX_MAX_TUNNELS_ENV, BOX_MEMORY_ENV, BOX_PIDS_ENV, DOCKER_IMAGE_ENV, DOCKER_IMAGES_ENV } from "../start-switches.js";
import { computerAskOf } from "../learning-judge.js";
import { readLaunchBody } from "../run-launch.js";
import type { Store } from "../store/index.js";
import { SERVER_NOTE_LABEL } from "@parcha/agentrun-kernel/kernel/cap";
import { serverIdOf } from "./agent-computer.js";
import type { PairedRelay } from "./attached-computers.js";
import type { EmbeddedGrants } from "./embedded-grant.js";
import { type ClaimComputer, type ClaimLaunch, computerForClaim, type ComputerForClaimDeps, type ComputerRun, type ComputerSaid, type KeptKind, type OpenComputerView, type Reach, type Replaced } from "./computer-for-claim.js";
import { computerHeldWords, computerLostWords, computerRefusedWords, KEEP_WORDS, keptExpiredWords } from "./computer-kept.js";
import { storeLedger } from "./computer-ledger.js";
import { PHONE_KEY_PLACEHOLDER, phoneFetchOf, readPhoneCalls } from "../phone-calls.js";
import { existingForClaim } from "./existing-for-claim.js";
import { ownWords } from "./provider-error-words.js";
import { packRecorded, PACK_UNREADABLE } from "./packed-folder.js";
import { existingComputerIssues } from "../existing-computer-rules.js";
import { machineEnd, NOT_FOR_RUN } from "../existing-computer-words.js";
import { computerProviderFactories, computerProviderMakers, type ProviderLoad, providerSecretsOf } from "./computer-providers.js";
import { besideOffload, offloadComputers, type OffloadComputers, withOffload } from "./offload-computer.js";
import { filesKeepWords } from "./own-disk.js";
import type { RunPlaces } from "./run-places.js";
import { servesOthers, type ServesOthersFacts } from "../serves-others.js";
import { claimNetwork, NetworkRefused } from "../computer-network.js";
import { runsOwnPrograms } from "../harness-table.js";
import { egressUnread, noNetworkProviderWords, RUN_EGRESS_NONE, RUN_EGRESS_OPEN } from "../run-egress.js";
import { aLabel, type ComputerSettingKind, type KindRegistry, networkRefusal, type ProviderEntry, vendorNetworkOnly } from "./resolve-computer.js";

type ComputerKindOf = Exclude<ComputerSettingKind, "none">;

/** How long a run's computer lives whatever happens to the server: a bound on a leaked one, never its clean end (the old
 *  box's lifetime). The clean end is the run's release. */
export const COMPUTER_LIFETIME_MS = 24 * 60 * 60_000;

/** A computer this server cannot make here, with the code the run fails with and its words. */
const refused = (words: string): Error => Object.assign(new Error(words), { code: "computer_unavailable" });

/** The settings that size a Docker computer (a sandbox or a desktop): its CPUs, its memory (swap included) and how many
 *  processes and threads it may hold at once. Unset, the Docker provider's own defaults hold. A vendor's computer sizes
 *  itself and is never given them. */
export { BOX_CPUS_ENV, BOX_MAX_TUNNELS_ENV, BOX_MEMORY_ENV, BOX_PIDS_ENV };

/** A Docker computer's size, as the Docker provider takes it on its spec. */
export type DockerLimits = Pick<ComputerSpec, "cpus" | "memoryMb" | "pids">;

/** Each setting's spec field and what it takes, in an operator's words. */
const LIMIT_SETTINGS = [
  { name: BOX_CPUS_ENV, field: "cpus", form: "a number of CPUs, such as 2 or 1.5" },
  { name: BOX_MEMORY_ENV, field: "memoryMb", form: "a size with its unit (b, k, m or g), such as 512m or 4g" },
  { name: BOX_PIDS_ENV, field: "pids", form: "a whole number of processes and threads, such as 1024" },
] as const;

/** A size's units as Docker reads them, each 1024 of the one before, in MiB. */
const SIZE_MIB: Readonly<Record<string, number>> = { b: 1 / (1024 * 1024), k: 1 / 1024, m: 1, g: 1024 };

/** One setting's value as its spec field: a number where it reads as one, else NaN, which the provider's check refuses. */
const LIMIT_VALUE: Readonly<Record<(typeof LIMIT_SETTINGS)[number]["field"], (value: string) => number>> = {
  cpus: (value) => (/^\d+(\.\d+)?$/.test(value) ? Number(value) : Number.NaN),
  // Its MiB, the fraction dropped, as Docker reads a size: 0.5g is 512, 6.5m is 6.
  memoryMb: (value) => {
    const size = /^(\d+(?:\.\d+)?)([bkmg])$/i.exec(value);
    return size ? Math.floor(Number(size[1]) * SIZE_MIB[size[2]!.toLowerCase()]!) : Number.NaN;
  },
  pids: (value) => (/^\d+$/.test(value) ? Number(value) : Number.NaN),
};

/** Asked only check(): its constructor runs nothing and reads no Docker, and check() reads only the spec. */
let checker: DockerProvider | undefined;

/** A Docker computer's size from `env`'s AGENTRUN_BOX_CPUS, _MEMORY and _PIDS: each one set, as its spec field; none set,
 *  none, so the provider's defaults hold. A value the Docker provider would refuse at every create throws, in its own
 *  words, naming the setting and what it takes: the server's start reads them (startServe), so no run meets one. */
export function dockerLimitsOf(env: KeyEnv): DockerLimits {
  const values: Partial<Record<LimitField, string>> = {};
  for (const { name, field } of LIMIT_SETTINGS) {
    const value = envValue(env, name)?.trim();
    if (value !== undefined) values[field] = value;
  }
  const setting = (field: LimitField): string => LIMIT_SETTINGS.find((one) => one.field === field)!.name;
  return limitsFrom(values, (field, value) => [`${setting(field)} ${JSON.stringify(value)}`, setting(field)]);
}

type LimitField = (typeof LIMIT_SETTINGS)[number]["field"];

/** `values` (each a setting's text, by spec field) as a Docker computer's size, each refused as the Docker provider
 *  would refuse it at every create, in its words: `named` gives where the value came from, and the name its form is
 *  told under. */
function limitsFrom(values: Partial<Record<LimitField, string>>, named: (field: LimitField, value: string) => [string, string]): DockerLimits {
  const limits: Record<string, number> = {};
  for (const [field, value] of Object.entries(values) as [LimitField, string][]) limits[field] = LIMIT_VALUE[field](value);
  if (Object.keys(limits).length === 0) return {};
  checker ??= new DockerProvider({ daemonPath: "computerd" });
  const refusals = checker.check({ image: DEFAULT_DOCKER_IMAGE, lifetimeMs: COMPUTER_LIFETIME_MS, network: "none", ...limits });
  for (const { field, form } of LIMIT_SETTINGS) {
    const refusal = refusals.find((one) => one.field === field);
    if (refusal && values[field] !== undefined) {
      const [where, name] = named(field, values[field]!);
      throw new Error(`${where} is refused by the Docker provider: ${refusal.message} (${name} is ${form})`);
    }
  }
  return limits as DockerLimits;
}

/** `env`'s AGENTRUN_BOX_MAX_TUNNELS: the cap on connections a Docker computer's egress proxy holds open at once, or
 *  undefined when unset or empty, so the proxy's default (DEFAULT_MAX_TUNNELS) holds. A value that is not a whole number
 *  from 1 to MAX_TUNNELS_CEILING throws, naming it: the server's start checks the setting, so no run meets one. */
export function boxMaxTunnelsOf(env: KeyEnv): number | undefined {
  const value = envValue(env, BOX_MAX_TUNNELS_ENV)?.trim();
  if (value === undefined || value === "") return undefined;
  const cap = maxTunnelsOf(value);
  if (cap === undefined) throw new Error(`${BOX_MAX_TUNNELS_ENV} ${JSON.stringify(value)} is not a whole number from 1 to ${MAX_TUNNELS_CEILING}: it caps the connections a Docker computer's egress proxy holds open at once (unset, ${DEFAULT_MAX_TUNNELS})`);
  return cap;
}

/** The Docker host's own addresses, for a Docker provider whose interfaces aren't that host's (the server in a
 *  container): a comma list of IP addresses. The Docker provider's egress proxy refuses them as the host's, so a
 *  computer's allow-list never reaches the host itself; without them it refuses any allow-list there. */
export const DOCKER_HOST_ADDRESSES_ENV = "AGENTRUN_DOCKER_HOST_ADDRESSES";

/** `env`'s AGENTRUN_DOCKER_HOST_ADDRESSES: its addresses, each once; undefined when unset or empty, never one made up.
 *  An entry that is not an IP address throws, naming it: the server's start checks the setting, so no run meets one. */
export function dockerHostAddressesOf(env: KeyEnv): string[] | undefined {
  const value = envValue(env, DOCKER_HOST_ADDRESSES_ENV);
  if (value === undefined) return undefined;
  const addresses = [...new Set(value.split(",").map((one) => one.trim()).filter((one) => one !== ""))];
  const bad = addresses.find((one) => isIP(one) === 0);
  if (bad !== undefined) throw new Error(`${DOCKER_HOST_ADDRESSES_ENV} is a comma list of the Docker host's own IP addresses (such as 172.17.0.1): ${JSON.stringify(bad)} is not an IP address`);
  return addresses.length > 0 ? addresses : undefined;
}

/** Where the Docker provider's daemon copy goes on a server in a container: under the named volume's mount, so the
 *  host's Docker reaches it as that volume's subpath, as it reaches the run's folder. */
export const DAEMON_CACHE_IN_VOLUME = ".agentrun/computerd";

/** The Docker provider's options for a server in a container of its Docker's, its data on a named volume: the volume
 *  and where it is mounted here (`root`), under which the run's folder and the daemon copy are mounted as the volume's
 *  subpaths, and that daemon copy's place under it. Undefined on a host, or where no such volume was found (its reason
 *  then refuses a Docker computer before a run, box-paths.ts dockerComputerRefusal). */
export type DockerComputerOptions = { readonly volume: DockerVolume; readonly daemonCache: string };
export function dockerVolumeOf(paths: DockerPaths): DockerComputerOptions | undefined {
  if (!("paths" in paths)) return undefined;
  const root = paths.paths.at;
  return { volume: { name: paths.paths.volume, root }, daemonCache: posix.join(root, DAEMON_CACHE_IN_VOLUME) };
}

/** The deps computerForClaim takes once per process: all but the claim's own. */
export type ComputerDeps = Omit<ComputerForClaimDeps, "mode" | "noExec" | "workspace" | "sealKey" | "revokeMount" | "signal">;

export interface ComputerDepsOptions {
  /** A test's seam: how far apart the looks at a shared mount are (mount-watch.ts). */
  readonly mountLookMs?: number;
  readonly embeddedGrant?: EmbeddedGrants;
  /** The server's environment: a provider key named here wins over its saved one; AGENTRUN_DOCKER_IMAGE names Docker's
   *  image. Passed in, never read here. */
  readonly env: KeyEnv;
  /** What the runner knows of whom its server serves (serves-others.ts): a claim's end names the operator's fix only
   *  where it serves its owner alone (ComputerForClaimDeps.servesOwner). None: it serves others. */
  readonly serverFacts?: () => ServesOthersFacts;
  /** The store: its sealed keys (a provider's saved keys), its computer ledger (the phone provider's) and its paired
   *  computers (a test's stand-in may have none). */
  readonly store: Pick<Store, "sealedKeys" | "computerLedger"> & Partial<Pick<Store, "settings">> & { readonly pairedComputers?: Pick<Store["pairedComputers"], "list">; readonly ownedComputers?: Pick<Store["ownedComputers"], "get"> };
  /** Whether a sandbox is kept for files its run's last save left (env-switch.ts KEEP_UNSAVED_ENV). */
  readonly keepsUnsaved?: boolean;
  /** Whether a person's own computers are served (env-switch.ts OWNED_COMPUTERS_ENV). */
  readonly ownedComputers?: boolean;
  /** The server's AttachHub, where this runner shares the server's process (runner/beside.ts): a paired computer's
   *  socket is there. Absent: a runner of its own process, which reaches a paired computer through its relay
   *  (`pairedRelay`), or refuses one in words where it keeps none. */
  readonly hub?: AttachHub;
  /** The relay of a runner in a process of its own (dial-relay.ts RunnerRelay.paired): the server moves a paired
   *  computer's socket onto its hub for the run. Absent: none. */
  readonly pairedRelay?: PairedRelay;
  /** The server's dial (Serve.dial), where this runner shares the server's process: every remote provider's create
   *  takes it, and one whose host dials the server (facts.connect "dial") mints its machine's token there. Absent: a
   *  runner of its own process, where such a provider's create refuses in words. */
  readonly dial?: RunnerDial;
  /** This runner's name, given with each phone call it asks the server for (phone-calls.ts). */
  readonly runner?: string;
  /** The server's seal key: absent, no saved key is opened (a key from the environment still is). */
  readonly sealKey: Buffer | undefined;
  /** The kind registry: the computer package's unless given (a test's fixture). */
  readonly kinds?: KindRegistry;
  /** How a provider is built from its id and options: the package's providerFor unless given (a test's stand-in). */
  readonly load?: ProviderLoad;
  /** Where this process's Docker has the data directory (box-paths.ts dockerPathsForRuns), read once when a Docker
   *  provider is first built: in a container with a named data volume, the provider mounts by that volume
   *  (dockerVolumeOf). Absent: as on a host. */
  readonly dockerPaths?: () => Promise<DockerPaths>;
  /** The Docker host's own addresses, read through its socket (docker-host-addresses.ts hostAddressesOnce), for a server
   *  in a container of its Docker's: unioned with AGENTRUN_DOCKER_HOST_ADDRESSES. Absent: the operator's alone. */
  readonly hostAddresses?: () => Promise<HostRead>;
  /** Whether a provider that binds a folder of this machine answers here now (Docker), for the Mode 1 default. */
  readonly answers?: ComputerForClaimDeps["answers"];
  /** This machine's Docker daemon, asked when a Docker launch fails (docker-daemon.ts dockerDaemonCheck over `env`
   *  unless given). */
  readonly daemon?: ComputerForClaimDeps["daemon"];
  /** Why this machine cannot run a provider's computers, by its id (computers.ts hostCommandRefusals over this process's
   *  PATH): the claim refuses such a computer before it rents anything. Absent: not asked. */
  readonly hostWhy?: Readonly<Record<string, string>>;
  /** The live view's registration for a desktop or a phone (proxy-only): absent, no view is opened. */
  readonly openComputerView?: OpenComputerView;
  /** The server's data directory, for a claim's asks of the server's host (learning-judge.ts computerAskOf): in this
   *  process where the server runs here, else through the store. */
  readonly data?: string;
  /** --faux's computers (faux-computers.ts), beside the computer package's: their providers in the kind registry, their
   *  keys and factories with the package's, and their launch for their own providers. */
  readonly faux?: FauxComputers;
}

/** One entry of AGENTRUN_DOCKER_IMAGES: an image an agent's own setting may name, and the size a computer started from
 *  it takes over this server's (AGENTRUN_BOX_CPUS, _MEMORY, _PIDS), field by field. */
export type ListedImage = { readonly image: string; readonly limits: DockerLimits };

/** A size word of an entry, as the entry writes it, and its spec field. */
const SIZE_WORDS: Readonly<Record<string, LimitField>> = { cpus: "cpus", memory: "memoryMb", pids: "pids" };

/** The operator's AGENTRUN_DOCKER_IMAGES: comma-separated entries, each an image (a registry ref or a local tag), then
 *  optionally its size as space-separated words, `cpus=8 memory=24g pids=8192` (each as AGENTRUN_BOX_CPUS, _MEMORY and
 *  _PIDS take it), so an agent that names the image is sized for it. None when unset or blank. An entry the Docker
 *  provider would refuse, or a word it doesn't know, throws, naming it: the server's start reads the setting. */
export function listedImagesOf(env: KeyEnv): readonly ListedImage[] {
  return (envValue(env, DOCKER_IMAGES_ENV) ?? "").split(",").map((one) => one.trim()).filter((one) => one !== "").map((entry) => {
    const [image, ...words] = entry.split(/\s+/);
    const values: Partial<Record<LimitField, string>> = {};
    for (const word of words) {
      const [key, value, ...rest] = word.split("=");
      // Own keys alone: `constructor` or `__proto__` would read Object's, pass as a size word, and fail later unnamed.
      const name = key!.toLowerCase();
      const field = Object.hasOwn(SIZE_WORDS, name) ? SIZE_WORDS[name] : undefined;
      if (field === undefined || value === undefined || value === "" || rest.length > 0) throw new Error(`${DOCKER_IMAGES_ENV}: ${JSON.stringify(word)} in ${JSON.stringify(entry)} is not a size: an image's size is words such as cpus=8 memory=24g pids=8192`);
      values[field] = value;
    }
    const word = (field: LimitField): string => Object.keys(SIZE_WORDS).find((k) => SIZE_WORDS[k] === field)!;
    return { image: image!, limits: limitsFrom(values, (field, value) => [`${DOCKER_IMAGES_ENV}'s ${word(field)}=${value} for ${image}`, word(field)]) };
  });
}

/** The images an agent's own setting may name for a computer on this machine's container engine (listedImagesOf). */
export const dockerImagesOf = (env: KeyEnv): readonly string[] => listedImagesOf(env).map((one) => one.image);

/** The spec a computer of `kind` on `entry` is made with, besides its labels and its mount: its image (a computer on
 *  this machine's container engine, its descriptor's `local`, Docker's: the owner's AGENTRUN_DOCKER_IMAGE when set, else
 *  for a sandbox the package's recipe, which its prepareImage() builds, and a desktop refused in words, needing an image
 *  with an X server, which the recipe lacks; a provider whose descriptor declares imageEnv (Daytona's
 *  AGENTRUN_DAYTONA_SNAPSHOT, E2B's AGENTRUN_E2B_TEMPLATE): that variable's value in `env` when set (E2B's provider is
 *  made with it too, and its prepareImage() answers it); any other provider's, and such a one's while it
 *  is unset: its descriptor's defaultImage for the kind, the computer package's PROVIDERS[].defaultImage; none for a
 *  vendor that prepares its own image and names no default (Agent37's), which the claim starts from what its
 *  prepareImage() answers; a kind with none otherwise refused in words), the leak bound for its lifetime (its clean end is the run's release), and its
 *  network (networkOf): the run's box_allow, or this server's own (AGENTRUN_BOX_ALLOW, read from `env`) for a launch
 *  that names none; and the size of a computer on this machine's container engine (its descriptor's `local`),
 *  AGENTRUN_BOX_CPUS, _MEMORY and _PIDS (dockerLimitsOf, read once here): a vendor's computer sizes itself. No key and
 *  no environment. */
export function computerSpecOf(env: KeyEnv): ComputerForClaimDeps["spec"] {
  const named = envValue(env, DOCKER_IMAGE_ENV);
  // This server's allow setting, as a launch is stamped with it (box-settings.ts boxAllowOf; its start checks the setting).
  const current = (): readonly string[] | "none" => boxAllowOf(env as NodeJS.ProcessEnv);
  const currentSet = (): boolean => boxAllowSetIn(env as NodeJS.ProcessEnv);
  const imageOf = (entry: ProviderEntry, kind: ComputerKindOf): string | undefined => {
    // A computer on this machine's container engine (Docker's): the owner's AGENTRUN_DOCKER_IMAGE, else for a sandbox
    // the package's own recipe, which its prepareImage() builds; a desktop needs an image with an X server.
    if (entry.local) {
      if (named !== undefined) return named;
      if (kind === "sandbox") return DEFAULT_DOCKER_IMAGE;
      throw refused(`${aLabel(entry.label, true)} desktop needs an image with an X server; set one for desktops.`);
    }
    const chosen = entry.imageEnv === undefined ? undefined : envValue(env, entry.imageEnv)?.trim();
    if (chosen !== undefined) return chosen;
    const image = entry.defaultImage?.[kind];
    if (image !== undefined) return image;
    // A vendor that prepares its image (Agent37's box template): the claim starts it from what prepareImage() answers.
    if (entry.prepareImage) return undefined;
    throw refused(`${entry.label} has no image for a ${kind} computer here: pick another provider for this agent's computer in Settings → Computers.`);
  };
  const limits = dockerLimitsOf(env);
  const entries = listedImagesOf(env);
  const listed = entries.map((one) => one.image);
  return (entry, kind, run, configured) => {
    // Check this before creation-only options. A returning computer can reuse its image, never a refused network.
    const network = networkOf(entry, kind, run, current, currentSet);
    // A computer on this machine's container engine names no image in its configurations: one given is an agent's own
    // (kinds.ts imageChoice), started only when the operator lists it (AGENTRUN_DOCKER_IMAGES), by exact match. The
    // refusal never names the listed images: anyone who can author a run reads it, and a list may hold private registry
    // references.
    if (entry.local && configured !== undefined && !listed.includes(configured)) {
      throw refused(listed.length === 0
        ? `${aLabel(entry.label, true)} sandbox starts from this server's image alone: its operator lists the images an agent may name in ${DOCKER_IMAGES_ENV}, and lists none.`
        : `${aLabel(entry.label, true)} sandbox may not start from ${configured}: this server's operator does not allow that image (${DOCKER_IMAGES_ENV}).`);
    }
    // The setting's configuration's image (Orgo's `windows`), else the kind's; none for a vendor that prepares its own.
    const image = configured ?? imageOf(entry, kind);
    // Give the runner a minute to release a hosted phone before its provider ends it.
    const lifetimeMs = kind === "phone" && entry.calls && run.holdSeconds !== undefined
      ? Math.min(run.holdSeconds + 60, entry.calls.maxSessionSeconds) * 1000
      : COMPUTER_LIFETIME_MS;
    return {
      ...(image === undefined ? {} : { image }),
      // The leak bound, within the longest the provider makes (E2B's is an hour): a longer one it refuses at create.
      lifetimeMs: Math.min(lifetimeMs, run.maxLifetimeMs ?? COMPUTER_LIFETIME_MS),
      network,
      // The size of a computer on this machine's container engine, the operator's (dockerLimitsOf), with an agent's own
      // listed image's size over it (listedImagesOf); a vendor's sizes itself.
      ...(entry.local ? { ...limits, ...(entries.find((one) => one.image === configured)?.limits ?? {}) } : {}),
    };
  };
}

/** Keep the launch's network, including the offline default for an unstamped sandbox. A provider with only
 *  an open network must satisfy both the saved request and the current operator setting, even on resume. */
function networkOf(entry: ProviderEntry, kind: ComputerKindOf, run: ComputerRun, current: () => readonly string[] | "none", currentSet: () => boolean): ComputerSpec["network"] {
  // Either the descriptor or the live provider can rule out a host list. The provider may omit its forms.
  const forms = vendorNetworkOnly(entry.network) ? entry.network : run.networks;
  const vendorOnly = vendorNetworkOnly(forms);
  // A run that asked for no network (run-egress.ts), whatever the list is and for every kind: none, where the registry's
  // provider makes it and the live one doesn't say otherwise; else no computer, never the list.
  if (run.egress === RUN_EGRESS_NONE) {
    if (entry.network?.includes("none") && (run.networks?.includes("none") ?? true)) return "none";
    run.networkRequired?.();
    throw new NetworkRefused(noNetworkProviderWords(entry.label));
  }
  const saved = run.boxAllow ?? (kind === "sandbox" ? "none" : current());
  const allow = vendorOnly && current() === "none" ? "none" : saved;
  const explicit = run.boxAllowSet === true || ((run.boxAllow === undefined || vendorOnly) && currentSet());
  const network = claimNetwork(kind, forms, allow, explicit);
  if (network === undefined) {
    run.networkRequired?.();
    throw new NetworkRefused(networkRefusal(entry.label, kind, allow));
  }
  // A server-authorized open run can widen a proxy list, never override a refusal or an offline computer.
  if (allow !== "none" && run.egress === RUN_EGRESS_OPEN && forms?.includes("open")) return "open";
  return network;
}

/** The run's timeline phase while its claim waits on its computer's image (computerForClaim's onImageWait): main's box
 *  image row, the computer's noun for the box's. */
export const imageWaitWords = (making: "build" | "pull", image: string): string =>
  making === "build" ? `Preparing the computer's image: building it (${DOCKER_RECIPE_HAS})…` : `Preparing the computer's image: pulling ${image}…`;

/** An OS as people write its name. */
const OS_NAMES: Readonly<Record<string, string>> = { linux: "Linux", windows: "Windows", macos: "macOS", android: "Android", ios: "iOS" };

/** The run's timeline phase as its claim starts making its computer (computerForClaim's onStarting): a phone takes
 *  tens of seconds to boot, and until it is up the run's timeline has nothing else to say. */
export const computerStartingWords = ({ provider, kind }: Pick<ComputerSaid, "provider" | "kind">): string =>
  kind === "embedded" ? `Connecting to ${provider}…` : `Starting a ${kind} from ${provider}…`;

/** Whether a new sandbox holds a copy of the run's folder (synced): it starts with what was last saved, so its words never
 *  say the folder was kept. A desktop's or a phone's say it as they always have. */
const savedCopy = ({ kind, folder }: Replaced): boolean => kind === "sandbox" && folder === "sync";

/** The run's folder where the computer before was still being paused as the new one took it (Replaced.unsaved). */
const KEPT_AS_SAVED = "The run folder is kept as it was last saved; the newest changes made on the one before may be missing.";
/** What a mounted folder may miss: it is let go of before its computer is ended, and a program at work there wrote on. */
const LAST_WRITES = " What a program you had left running wrote last may be missing.";

/** The run's timeline phase once its claim's computer is connected (computerForClaim's onConnected): what it says it
 *  is, in its hello's own facts, such as "The phone is ready: Android 15 (arm64), from Phone harness." A computer that
 *  replaced an earlier claim's (`replaced`) says it is a new one and the one before is gone with what was on it, never
 *  why the old one went (a lost runner, a crash, a server's stop, a park: the words fit each), and, where it is known
 *  (`replaced.folder`), what became of the run's folder. The one kept through the run's park
 *  (`kept`) says it is the same; a new one after a kept one's time passed (`replaced.lapsed`) says why first, as does
 *  one after a kept one pinned to a runner that was gone by the resume (`replaced.lost`, computerLostWords), or still
 *  there and ending it itself (`replaced.elsewhere`, computerHeldWords), and one after the kept one's provider refused
 *  to attach it again (`replaced.refused`, computerRefusedWords: serve's words, never the provider's, which name host
 *  paths). A runner gone or still there says why first, though its provider refused too: that is why no runner that
 *  could reach the machine took the run. Where that runner is still there, the one before runs until its end, so the
 *  words say only that nothing on it comes with the new one, never that it is gone. */
export const computerReadyWords = ({ provider, kind, hello, replaced, kept }: ComputerSaid): string => {
  if (kind === "embedded") return `${provider} is ready to run WebAssembly.`;
  const ready = `The ${kind} is ready: ${[OS_NAMES[hello.os] ?? hello.os, hello.osVersion].filter(Boolean).join(" ")} (${hello.arch}), from ${provider}.`;
  if (kept) return `${ready} It's the same ${kind}, as the wait left it.`;
  if (!replaced) return ready;
  const why = replaced.lost
    ? ` ${computerLostWords(kind)}`
    : replaced.elsewhere
      ? ` ${computerHeldWords(kind)}`
      : replaced.refused
        ? ` ${computerRefusedWords(kind)}`
        : replaced.lapsed
          ? ` ${keptExpiredWords(kind)}`
          : "";
  // Another runner still holds the one before and ends it: still there for now, so never said gone.
  const before = replaced.elsewhere ? "; nothing on the one before comes with it." : ": the one before is gone, with what was on it.";
  const folder = !replaced.folder ? "" : savedCopy(replaced) ? " It starts with the run folder as it was last saved." : replaced.unsaved ? ` ${KEPT_AS_SAVED}` : " The run folder is kept.";
  return `${ready}${why} It's a new ${kind}${before}${folder}`;
};

/** What computerReadyWords' row tells (HostStep): the computer is ready; where the words say more, that it is the one kept,
 *  or replaced an earlier one, with or without the run's folder. */
export const computerReadyTells = ({ replaced, kept }: ComputerSaid): HostStep =>
  kept ? "computer_kept" : !replaced ? "computer_ready" : replaced.folder ? "computer_replaced_folder_kept" : "computer_replaced";

/** The run's timeline phase as its run parks with its computer kept (ClaimComputer.keeps), such as "The desktop is kept
 *  for up to 10 minutes while the run waits.": true of every park, and of a run ended early. */
export const computerKeptWords = (kind: KeptKind): string => `The ${kind} is kept for up to ${KEEP_WORDS} while the run waits.`;

/** What the run's model is told, once, on its next request after its claim gave it a computer that replaced an earlier
 *  claim's (the adapter loop's computer note), labelled as the server's (SERVER_NOTE_LABEL): a desktop's or a phone's
 *  screen and refs are gone, so it looks again; a sandbox's files and processes are gone, so it checks its files again.
 *  `folder`: how the new one holds the run's folder, where that is known: a sandbox's note then says what is in it, and
 *  of one found on this machine (`found`), which may be older than work done elsewhere since, to check its files.
 *  `places`: a run on its agent's one folder, where more than the run's own folder is kept. */
export const computerReplacedNote = (replaced: Replaced, places?: RunPlaces): string => {
  const { kind, folder } = replaced;
  const gone = `${SERVER_NOTE_LABEL}your computer was replaced. The earlier one is gone, with its`;
  if (kind !== "sandbox") return `${gone} screen and refs. Look at the screen again before acting.${folder ? ` ${replaced.unsaved ? KEPT_AS_SAVED : `The run folder is kept.${folder === "archil" ? LAST_WRITES : ""}`}` : ""}`;
  const left = !folder
    ? "Check its files again before relying on them."
    : savedCopy(replaced)
      ? "The new one starts with the run folder as it was last saved; anything outside it is gone."
      : replaced.unsaved
        ? `${KEPT_AS_SAVED} Anything outside it is gone. Check its files again before relying on them.`
        : `${places ? `Everything under ${places.root} is kept` : "The run folder is kept"}; anything outside it is gone.${folder === "archil" ? LAST_WRITES : ""}${replaced.found ? " Check its files again before relying on them." : ""}`;
  return `${gone} files and processes. ${left}`;
};

/** What the run's model is told, once in its run, when its desktop or phone holds none of the run's files (no folder of
 *  the run's is mounted in it: RunTools.apart), labelled as the server's (SERVER_NOTE_LABEL): what it saves on the
 *  computer never reaches the user and goes with the computer, so it keeps what the user should get in the run's files;
 *  `screenshot`, the run has computer_screenshot, whose save_as saves the screen there. `writes`: the run's gate lets it
 *  write a file (RunGate.writeBar: write given, not denied, and not an ask no one can approve); without it the run is
 *  told a screenshot can't be saved to its files, and no save_as
 *  or file tool is promised (bash may still be offered, so nothing more is claimed). `outlives`: the computer is a
 *  person's paired one or the agent's own (ClaimComputer.outlives), never deleted when the run ends, so what is saved on
 *  it stays there. What it should do instead is filesKeepWords', which each file its computer writes there is told too
 *  (own-disk.ts). */
export const computerFilesNote = ({ kind, screenshot, writes, outlives }: { readonly kind: "desktop" | "phone"; readonly screenshot: boolean; readonly writes: boolean; readonly outlives?: boolean }): string =>
  `${SERVER_NOTE_LABEL}this ${kind}'s own disk is not this run's files: nothing saved on the ${kind} reaches the user, and ${outlives ? `it stays on the ${kind} after the run ends` : "it is deleted when the run ends"}. ${filesKeepWords({ screenshot, writes })}`;

/** The requested limit, even before a lazy computer starts. Never put the operator's host list in the prompt. */
export const computerReachNote = ({ kind, reach }: { readonly kind: "sandbox" | "desktop" | "phone"; readonly reach: Reach }): string => {
  const limit = reach === "none" ? "no internet access" : "internet access limited to approved hosts on ports 80 and 443";
  return `${SERVER_NOTE_LABEL}this ${kind} is configured for ${limit}. If blocked, report what access you need instead of retrying. Tools outside the ${kind} have their own policies.`;
};

/** The claim's computer as the runner's specs call it: whose run it is read from the store (this server's id, serverIdOf,
 *  and the run row's start: ClaimIdentity), what the run's launch lets the computer reach (its box_allow) read from the
 *  launch row when the claim does not say, then computerForClaim. A run whose row is gone has no computer. */
export const claimComputer = async (
  launch: Omit<ClaimLaunch, "server" | "startedAt">,
  store: Parameters<typeof computerForClaim>[1] & { readonly settings: Store["settings"]; readonly runs: Pick<Store["runs"], "get" | "launch" | "workspace"> },
  deps: ComputerForClaimDeps,
): Promise<ClaimComputer & { readonly offload?: OffloadComputers }> => {
  // The run's second computer (offload-computer.ts) beside its own: what an earlier claim left of one is let go from here on.
  let second: OffloadComputers | undefined;
  // The run's own computer alone is made with its hold's duration (below).
  let claimDeps: ComputerForClaimDeps = deps;
  const beside = async (own: ClaimLaunch) => {
    second = offloadComputers(own, store, deps);
    const got = await computerForClaim({ ...own, ...(named?.packedFolder ? { packedFolder: true as const } : {}), commandSeconds: named?.commandSeconds }, store, besideOffload(claimDeps, () => second));
    return withOffload(missed?.length ? { ...got, missed: [...got.missed ?? [], ...missed] } : got, second);
  };
  const row = await store.runs.get(launch.runId);
  if (!row) throw new Error(`run ${launch.runId}: its row is gone from the store, so no computer is made for it`);
  const identified: ClaimLaunch = { ...launch, server: await serverIdOf(store), startedAt: row.startedAt };
  const kept = (await store.runs.launch(launch.runId)).body;
  // An egress there that this server does not read (a later server's value, or a damaged field: run-egress.ts
  // egressUnread) makes no computer: readLaunchBody reads it as none, and the list in its place is not what the run asked.
  if (egressUnread(kept)) throw refused(`Run ${launch.runId}'s launch names an egress this server does not read, so no computer is made for it: a server that reads it can run it.`);
  // A machine somebody else made, in place of the agent's own setting, and with no second computer beside it (offload).
  // A launch that names one this server can't read gets no computer: never another in its place.
  const named = readLaunchBody(kept);
  const missed = named?.commandSeconds && launch.epoch > 1
    ? await missedCommands(store as Store, row.agentId, launch.runId) : undefined;
  if (named?.existingComputer) {
    if (named.packedFolder && await packRecorded(store.settings, launch.runId)) throw refused(PACK_UNREADABLE);
    const revision = await store.agents.revision(row.revisionId);
    if (!revision) throw new Error(`run ${launch.runId}: its revision is gone from the store, so its computer is not opened`);
    // Its start refuses these first: a launch outlives the server that wrote it. Loaded here, since default-tools reads the
    // tool table, which loads this module.
    const { runRevision } = await import("../default-tools.js");
    const [issue] = existingComputerIssues(runRevision(revision, named), named);
    if (issue) throw Object.assign(ownWords(machineEnd(`${NOT_FOR_RUN}${issue.message}`)), { code: "computer_unavailable" });
    return existingForClaim(identified, named.existingComputer, row, store, deps);
  }
  if ((kept as { existing_computer?: unknown } | null)?.existing_computer !== undefined) throw refused(`Run ${launch.runId}'s launch names a computer this server can't read, so no computer is made for it.`);
  // Use the original duration on every retry of a create, even when its deadline is close.
  const holdSeconds = named?.hold?.cap?.seconds;
  if (holdSeconds !== undefined) claimDeps = {
    ...deps,
    spec: (entry, kind, run, image) => deps.spec(entry, kind, { ...run, holdSeconds }, image),
  };
  // Its egress is read from the launch (run-launch.ts egress), whatever the claim says of its list: "open" only where a
  // server token's start set it. With it, the harness the launch names, which a run with no network is judged by.
  const egress = named?.egress ? { egress: named.egress, ...(named.harness === undefined ? {} : { harness: named.harness }) } : {};
  if (identified.boxAllow !== undefined) return beside({ ...identified, ...egress });
  const boxAllow = named?.boxAllow;
  return beside(boxAllow === undefined ? { ...identified, ...egress } : { ...identified, boxAllow, ...(named?.boxAllowSet ? { boxAllowSet: true as const } : {}), ...egress });
};

/** The kind registry a claim composed with `options` resolves a setting against: a test's own, else the computer
 *  package's; given faux, with --faux's providers beside them (so a --faux run takes the faux desktop, and a run on a
 *  provider a test loads still gets it). The one choice: computerDepsFrom makes it, and the server's start check
 *  (server.ts computerReady) asks it with what the runner composes with, so a run's start and its claim answer alike. */
export function claimKinds(options: Pick<ComputerDepsOptions, "faux" | "kinds">): KindRegistry {
  const base = options.kinds ?? { SETTING_KINDS, PROVIDERS, servingRefusals };
  if (!options.faux) return base;
  return { ...base, PROVIDERS: [...base.PROVIDERS, ...options.faux.kinds.PROVIDERS] };
}

/** This machine's Docker daemon as the claim asks it once a Docker launch fails: one check per process (its answer
 *  kept a while, docker-daemon.ts), in `env`. */
const dockerDaemonOf = (env: KeyEnv): NonNullable<ComputerForClaimDeps["daemon"]> => {
  const check = dockerDaemonCheck({ env: { ...env } });
  return () => check();
};

/** computerForClaim and its process-wide deps, composed once; and Settings → Computers' factories from the same makers. */
export function computerDepsFrom(options: ComputerDepsOptions): { computerForClaim: typeof claimComputer; computerDeps: ComputerDeps; factories: ProviderFactories } {
  const { env, store, sealKey, faux } = options;
  const kinds = claimKinds(options);
  // A provider on this machine's container engine (its descriptor's `local`, Docker's) is given its image's source,
  // which its prepareImage() makes ready (built from the recipe when the engine lacks it, or pulled by name): the
  // owner's AGENTRUN_DOCKER_IMAGE, else the package's recipe. Never the recipe's bare tag, which no registry has. A
  // vendor that prepares its image (Agent37's) knows its own.
  const named = envValue(env, DOCKER_IMAGE_ENV);
  const preparedImage = named !== undefined ? { image: named } : { recipe: DOCKER_RECIPE };
  // The operator's Docker host addresses (AGENTRUN_DOCKER_HOST_ADDRESSES) and egress proxy cap (AGENTRUN_BOX_MAX_TUNNELS),
  // checked once here.
  const namedAddresses = dockerHostAddressesOf(env);
  const maxTunnels = boxMaxTunnelsOf(env);
  // Where this process's Docker has the data, read once, when a Docker provider is first built.
  let paths: Promise<DockerPaths> | undefined;
  /** A local provider's host options (its descriptor's `local`: its computers run on this machine's container engine):
   *  for a server in a container of that engine's, the named volume that holds its data and the daemon copy's place
   *  under it (dockerVolumeOf), and the host's own addresses for its egress proxy, the union of the read through the
   *  socket (`hostAddresses`) and the operator's; on a host, the operator's alone (the provider reads its own
   *  interfaces). With none, none are given, and the provider refuses an allow-list where it isn't on the host, in its
   *  words. The read is made only for a claim whose run's computer has an allow-list (`boxAllow`, the claim's own
   *  launch's box_allow, a list): a run launched under a list keeps it across a restart, whatever this process's
   *  AGENTRUN_BOX_ALLOW says now; one with none, or no claim, reads nothing. The read itself is once per process
   *  (`hostAddresses`). */
  const localHostOptions = async (boxAllow: readonly string[] | "none" | undefined): Promise<Record<string, unknown>> => {
    const where = options.dockerPaths ? await (paths ??= options.dockerPaths()) : ({ here: true } as const);
    const volume = dockerVolumeOf(where);
    // A launch that names no box_allow (a row from before every launch was stamped) allows what this server allows now,
    // as its computer's network does (networkOf), so the provider's options follow the same setting.
    const allow = boxAllow ?? boxAllowOf(env as NodeJS.ProcessEnv);
    const read = volume && Array.isArray(allow) && options.hostAddresses ? await options.hostAddresses() : undefined;
    const addresses = read ? unionOf(read, namedAddresses).addresses : (namedAddresses ?? []);
    const egress = { ...(addresses.length > 0 ? { hostAddresses: addresses } : {}), ...(maxTunnels === undefined ? {} : { maxTunnels }) };
    return { ...(volume ?? {}), ...(Object.keys(egress).length > 0 ? { egress } : {}) };
  };
  /** The options a provider takes beside its keys, by what its descriptor declares, never by its id: for a local one,
   *  its image source and its host options; for a remote one, the server's dial; for one that makes secrets of its own
   *  (its `secrets`), the server's sealed store of them, with a seal key (without one, it keeps them for its process).
   *  The host environment it reads is the makers' (computerProviderMakers' `env`). */
  const declaredOptions = async (id: string, boxAllow: readonly string[] | "none" | undefined): Promise<Record<string, unknown>> => {
    const entry = kinds.PROVIDERS.find((one) => one.id === id);
    return {
      ...(entry?.local ? { image: preparedImage, ...(await localHostOptions(boxAllow)) } : options.dial ? { dial: options.dial } : {}),
      ...(entry?.secrets && sealKey ? { [entry.secrets.option]: providerSecretsOf(store, sealKey, id) } : {}),
    };
  };
  const load = options.load ?? (providerFor as unknown as ProviderLoad);
  // The claim and Settings → Computers' test alike.
  // Where the server makes a provider's calls (its descriptor's `calls`, phone-calls.ts), by its row read at each use: the
  // provider is given a fetch that asks the server, and a placeholder for its key, whatever key this runner holds.
  const calling = kinds.PROVIDERS.filter((one) => one.calls !== undefined);
  const serverMakes = async (): Promise<boolean> => {
    const row = calling.length === 0 || !store.settings ? "off" : await readPhoneCalls(store.settings);
    if (row === "unreadable") throw refused("whether this server makes a phone's calls could not be read, so no phone was started or ended");
    return row === "on";
  };
  const through = async (id: string, claim?: { readonly runId: string; readonly epoch: number }): Promise<typeof fetch | undefined> => {
    if (!(await serverMakes())) return undefined;
    if (!sealKey) throw refused("this runner has no seal key to open the server's answers to a phone's calls with");
    return phoneFetchOf({ settings: store.settings!, sealKey, provider: id, calls: calling.find((one) => one.id === id)!.calls!, ...(claim ? { claim } : {}), ...(options.runner ? { runner: options.runner } : {}) });
  };
  const providers = computerProviderMakers({ env: env as NodeJS.ProcessEnv, through, load: async (id, given, claim) => load(id, { ...given, ...(await declaredOptions(id, claim?.boxAllow)) }) });
  const computerDeps: ComputerDeps = {
    embeddedGrant: options.embeddedGrant,
    kinds,
    providers,
    spec: computerSpecOf(env),
    ownPrograms: (harness) => runsOwnPrograms(env as NodeJS.ProcessEnv, harness),
    check: { readBackOf },
    keyOf: callingKeyOf(keyReader(store, sealKey, env), new Set(calling.flatMap((one) => one.keys.map((key) => key.name))), serverMakes),
    archilCleanup: () => ({ env }),
    ...(options.keepsUnsaved ? { keepsUnsaved: true } : {}),
    ...(options.mountLookMs === undefined ? {} : { mountLookMs: options.mountLookMs }),
    ...(store.settings ? { askComputer: computerAskOf(store.settings, options.data) } : {}),
    // Under --faux, its launch makes a faux provider's computer, its keys beside the package's: any other provider's is
    // made as without it.
    ...(faux ? {
      keyTable: {
        keys: { ...KEY_TABLE.keys, ...faux.keyTable.keys },
        labels: { ...KEY_TABLE.labels, ...faux.keyTable.labels },
        // The original faux table has no settings. A regional box needs the disk's account.
        ...(archilRegionsEnabled(env) ? { settings: { ...KEY_TABLE.settings, ...faux.keyTable.settings } } : {}),
      },
      launch: (entry, spec) => faux.launch(entry as never, spec, options.dial ? { dial: options.dial } : {}),
      launches: (provider) => faux.owns(provider),
    } satisfies Pick<ComputerDeps, "keyTable" | "launch" | "launches"> : {}),
    ...(options.answers ? { answers: options.answers } : {}),
    ...(options.dial?.handover ? { dialHandover: options.dial.handover } : {}),
    ...(options.serverFacts ? { servesOwner: async () => !(await servesOthers(options.serverFacts!())) } : {}),
    ...(options.hostWhy ? { hostWhy: (provider: string): string | undefined => (Object.hasOwn(options.hostWhy!, provider) ? options.hostWhy![provider] : undefined) } : {}),
    ...(options.daemon ? { daemon: options.daemon } : { daemon: dockerDaemonOf(env) }),
    ...(options.openComputerView ? { openComputerView: options.openComputerView } : {}),
    ...(store.pairedComputers ? { attached: { rows: () => store.pairedComputers!.list(), ...(options.ownedComputers && store.ownedComputers ? { owned: store.ownedComputers } : {}), ...(options.hub ? { hub: options.hub } : {}), ...(options.pairedRelay ? { relay: options.pairedRelay } : {}) } } : {}),
  };
  const factories = { ...computerProviderFactories(providers, (id) => storeLedger(store.computerLedger, id)), ...faux?.factories };
  return { computerForClaim: claimComputer, computerDeps, factories };
}

/** `keyOf` where the server makes a provider's calls: that provider's key reads as the placeholder (no secret), whatever this runner holds. */
const callingKeyOf = (keyOf: (name: string) => Promise<string | undefined>, names: ReadonlySet<string>, serverMakes: () => Promise<boolean>) => async (name: string): Promise<string | undefined> =>
  names.has(name) && (await serverMakes()) ? PHONE_KEY_PLACEHOLDER : keyOf(name);
