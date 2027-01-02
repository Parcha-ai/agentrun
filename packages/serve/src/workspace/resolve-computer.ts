// The claim's resolver: an agent's computer setting {kind, provider, image?, gpu?}, in the server's mode, read against the computer
// module's kind registry (its setting kinds and provider entries), gives how to start the computer for the run, whether
// it mounts the run's folder, and which of the kernel's ports it fills; or a refusal in words that name the setting
// (Settings → Computers). The runner's harness start calls it at the claim, starts the computer, and hands it to
// runTools (run-tools.ts), which follows the mount decided here. Pure until start: the registry, the saved keys and the
// launch of a vendor's computer are passed in, so a new provider is one entry in the registry and changes nothing here.
//
// The run's folder is mounted only when the kind has files and exec AND the provider takes the mode's folder (folderKindOf):
// Mode 1's is a folder of this machine (a bind); Mode 2's is on Archil, an archil mount where the provider takes one and
// Archil's image is here, else a synced folder, which the runner pushes in at the claim and keeps on the disk after each
// change (synced-folder.ts). A sandbox must hold it: Mode 1 refuses a sandbox that is not Docker's (only a bind reaches
// this machine), Mode 2 refuses Docker's (it takes neither). A desktop, a phone and a browser are allowed in both modes:
// a desktop mounts only where its provider takes the mode's folder and it offers files and exec; a phone and a browser
// never do. A provider whose required keys are not all saved, or whose required settings are not all named, is refused
// here, before anything starts; start hands the
// provider its declared keys alone. A sandbox's GPUs are held to what its provider declares, with the mode's folder as their mount (the kind its GPU computers take, where the
// provider takes more than one), in the computer package's checkGpu words, and go into the computer's spec.
//
// A computer held with no agent (noFolder: POST /v2/computers/held, run-launch.ts hold.agent false) holds no run's
// folder in either mode, Docker's included: nothing of this machine is in it, so any sandbox, desktop or phone whose
// keys and daemon are ready serves one, and its GPUs are checked for themselves alone.
//
// Where the run's shell is follows the mount (shellPlaceOf): in the computer that mounts the folder; with none, Archil's
// serverless exec in Mode 2 (bash only), where the server's Archil region has it; in Mode 1 none at all, since the folder
// is one of this server's own and a command there would run on the server itself, and none in Mode 2 on a region with no
// serverless exec. runShellOf reads it off a setting before anything starts (the tool plane shows bash unavailable by
// it), and the claim's runTools takes the same rule over the computer it started.
import { NO_SHELL_WORDS } from "../archil-settings.js";
import { missingSettings, missingSettingsWords, type ProviderSettings, settingOptions } from "../computer-keys.js";
import { hostToolDefs, type ShellPlace } from "@parcha/agentrun-kernel/kernel";
import { archilSync, asksSize, type BrowserFeatures, type BrowserFile, type BrowserSessionUsage, type BrowserSpec, type CallerImage, callerImageKey, type CdpTarget, type ComputerClient, type ComputerSettingKind, connectOf, dialImages, dialVolumes, type GpuSpec, type Group, type HelloResult, imageChoice, imageChoicesOf, type KindCapabilities, type MountKind, type MountReadBack, type MountSpec, mountsOf, offerOf, type ProviderEntry, type Result, type SettingKindSpec, type SizeAsk, type SizeFit, type SyncAsked, startingImage, syncingClient, withConfiguredImage, WORKSPACE } from "@parcha/agentrun-computer";

/** A sandbox's or a desktop's size as its create takes it (ComputerSpec.cpus, ComputerSpec.memoryMb). */
export type ComputerSize = { readonly cpus?: number; readonly memoryMb?: number };
import { CapacityRefused, capacityEnd, isRateLimited, RateLimited, rateLimitedEnd, startRefusedEnd, unreachedEnd } from "../computer-capacity.js";
import { ServerCantDial, unofferedEnd } from "../computer-unoffered.js";
import { type DockerDaemon, noDockerWords } from "../docker-daemon.js";
import { gpuRefused } from "../gpu-words.js";
import { recordedClient, TripwireRefused } from "../computer-calls.js";
import type { Recording, RecordWatch } from "../computer-record.js";
import type { MountCheck, ReadBackOptions } from "./attach.js";
import type { AgentComputer, LazySandbox, RunComputer } from "./run-tools.js";
import { within } from "./computer-reconnect.js";
import { makeMeta } from "./copy-folder.js";
import { COPY_SAY_MS, type SyncHow, type CopyLost, emptyMeta, FINAL_SYNC_MS, finalSyncFailedLine, finalSyncWords, folderSaveFailedLine, type FolderStore, earlyAnswers, finalGuarded, type HeldFolder, lostOf, notingStore, type PushFigures, recordMeta, recordMetaOnDisk, recordWords, releaseCopy, savedBeside, type ReleaseCopyBounds, type StoredFolder, storedFolder, syncOf } from "./synced-folder.js";
import { folderBack, holdFolder } from "./shared-copy.js";
import { type Workspace, WorkspaceError } from "./workspace.js";
import { ArchilClaimRefused } from "./archil-claim.js";
import { openCommands, type OpenCommands, type RunnerClose } from "./open-commands.js";
import { stderrLog } from "./computer-intervals.js";
import { isOwnWords, providerFailed, type ProviderTell } from "./provider-error-words.js";
import { openStep } from "../open-steps.js";
import { PACK_UNREADABLE, type PackedFolder } from "./packed-folder.js";
import { stepMarks, stepNow } from "../step-marks.js";
import { logLine } from "../print.js";

/** The setting kind (what an agent is given, not a computer's capabilities().kind), a machine's kind and groups, and one
 *  provider of the kind registry: the computer module's own types. Where a run's shell is: the kernel registry's. */
export type { ComputerSettingKind, KindCapabilities, ProviderEntry, ShellPlace };

/** An agent's computer setting. `image`: the one of the provider's configurations it selects; absent, the default; a
 *  sandbox's own image by name, or a spec built for it, where its provider takes them (imageChoice). A
 *  sandbox's may ask for GPUs. `persistent`: the agent keeps its own computer between runs (agent-computer.ts). A
 *  desktop's or a phone's `surface` and `exec` go to the run's tools on the RunComputer (run-tools.ts); `exec: false`
 *  also gives the run no shell, and leaves the run's folder mounted where the computer mounts it (the mount is serve's
 *  own calls). A desktop's, a phone's or a browser's `record`: the claim
 *  records its screen (computer-for-claim.ts, computer-record.ts). */
export type ComputerSetting = { readonly kind: string; readonly provider?: string | null; readonly image?: CallerImage; readonly gpu?: GpuSpec; readonly volumes?: Readonly<Record<string, string>>; readonly cpus?: number; readonly memory_mb?: number; readonly persistent?: boolean; readonly surface?: "code" | "tools"; readonly exec?: boolean; readonly record?: boolean; readonly needs?: readonly string[] };

/** Whether a computer (or its setting) takes its agent's programs away: `exec: false`. Only a desktop or a phone takes
 *  `exec` (computer-setting.ts refuses it on any other kind at save), so a computer without programs is one of those. */
export const noPrograms = <C extends { readonly kind: string; readonly exec?: boolean }>(computer: C | undefined): computer is Extract<C, { readonly kind: "desktop" | "phone" }> => computer?.exec === false;

/** The computer module's kind registry (packages/computer/src/kinds.ts), by its own names: the setting kinds, why a machine does not serve
 *  one (servingRefusals, whose words a refusal here carries), and the providers. */
export type KindRegistry = {
  readonly SETTING_KINDS: Readonly<Record<ComputerSettingKind, SettingKindSpec>>;
  servingRefusals(capabilities: Pick<KindCapabilities, "kind" | "groups">, kind: ComputerSettingKind): string[];
  readonly PROVIDERS: readonly ProviderEntry[];
};

/** A computer a provider started for the run: its ref, its computerd client and what it offers (sandbox, desktop,
 *  phone), the hello it answered when the claim connected it (a desktop's or a phone's ports read its groups), the
 *  read-back of its mount (when mounted), and its release. A browser is started by none: the claim gives the run's
 *  browser tool its provider (`browser`), which opens each session at the tool's first call, and the release lets go
 *  of any the tool left open. */
export type LaunchedComputer = {
  readonly id: string;
  readonly groups: readonly (Group | string)[];
  readonly client?: ComputerClient;
  /** The client of the machine `client` reaches now, where `client` may go on to a new one in its place (a sandbox
   *  started again once its provider lost it: computer-for-claim.ts lostAware). A synced folder's sync lists through it,
   *  so a sync never starts the new one and reads it against the lost one's manifest; a loss it finds is marked, so the
   *  run's next call starts the new one. Absent where `client` is it. */
  readonly own?: ComputerClient;
  readonly hello?: HelloResult;
  readBack?(options?: ReadBackOptions): Promise<Result<MountReadBack>>;
  readonly browser?: ClaimBrowser;
  /** A sandbox made at the run's first call of it, not yet made at the claim (ClaimSide.launch's `lazy`): whether it is
   *  made, and its making. Until then it has no id or hello. */
  readonly lazy?: LazySandbox;
  /** Whether its connection is cut and being made again (computer-for-claim.ts lostAware). */
  readonly cut?: () => boolean;
  /** Whether it is gone for good (computer-for-claim.ts lostAware). */
  readonly lost?: () => boolean;
  release(): Promise<void>;
};

/** The starts that failed because their computer stopped answering while the run's folder was pushed into it: no answer
 *  in time, or its stream lost. Nothing of the run's ran there, so another computer may be pushed the folder instead
 *  (computer-for-claim.ts lazyLaunch). */
const unansweredPushes = new WeakSet<object>();
export const pushUnanswered = (error: unknown): boolean => typeof error === "object" && error !== null && unansweredPushes.has(error);
/** The codes such a push fails with: a call past its bound, and every call of a stream that failed (DaemonClient). An
 *  abort, a refusal (a tripwire's, a cap's, the daemon's own) and a source that failed have other codes. */
const UNANSWERED: ReadonlySet<unknown> = new Set(["gone", "timeout", "unreachable"]);

/** What a sandbox made at the run's first call of it runs then, of the start's own steps (ResolvedComputer.start), in a
 *  start's order: the run's folder made ready for it (`mount`: a synced folder's disk read whole, an Archil mount's
 *  credential minted; its words thrown, the start's), a launch's failure in the start's words (`failure`), and the folder
 *  held in it once it is up (`hold`: a synced folder pushed in through its own client; its words thrown, the start's).
 *  `folder`: the kind of the run's folder in it, as a new one in place of a lost one holds it too. */
export type LazyStart = {
  readonly folder?: MountKind;
  mount(): Promise<MountSpec | undefined>;
  failure(error: unknown): Promise<Error>;
  hold(own: ComputerClient): Promise<void>;
};

/** What the run's browser holds as its claim lets the run go: the ids of every session its custody held (still holds, or
 *  released itself, which a vendor may list as running a moment longer), and the tags of its sessions whose id it does
 *  not know (a create whose answer was lost), any session of which it may hold. */
export type BrowserHolds = { readonly ids: ReadonlySet<string>; readonly tags: ReadonlySet<string> };

/** The sessions released that a create race left running and nothing held (ClaimBrowser.releaseUnheld, or a release by a
 *  session's tag that ended others beside it): each with its tag's label (null where it carries none) and when its vendor
 *  made it (an ISO time; null where the vendor does not say); each release that failed, in words; and each session left
 *  to a create of this claim still in flight, by id. */
/** A released session as a host books it (UnheldSessions' `released`). */
export type UnheldSession = UnheldSessions["released"][number];

/** What ClaimBrowser.releaseUnheld is called with beside the holds: its abort, and what the host records around each
 *  release (the janitor's UnheldHooks, each session as UnheldSession). */
export type UnheldOptions = { readonly signal?: AbortSignal; readonly releasing?: (session: UnheldSession) => Promise<void>; readonly released?: (session: UnheldSession) => Promise<void> };

export type UnheldSessions = {
  readonly released: ReadonlyArray<{ readonly id: string; readonly tag: string | null; readonly createdAt: string | null }>;
  readonly failed: readonly string[];
  readonly creating: readonly string[];
};

/** A browser computer's provider as the run's browser tool opens its sessions through it: each session one computer of
 *  the provider's, made under the run's labels and the tool's tag (so a create whose answer was lost is found again),
 *  its CDP target read through the provider's connect at each attach (a secret: it goes only to the driver), and released
 *  when the tool lets it go. Errors carry the provider's words, and its code. So the session's time is the time the
 *  tool holds it, which is what the run's spend books. */
export type ClaimBrowser = {
  /** The provider's id: the session's price and its name. */
  readonly provider: string;
  /** The longest a session lives, in seconds. */
  readonly maxLifetimeS: number;
  /** What its sessions offer beyond the protocol (the provider's capabilities().browser), which `open` may ask for. */
  readonly features: BrowserFeatures;
  /** Makes a session for `tag`, to live at most `lifetimeS`, with its own options (spec.browser): its computer's id.
   *  `lifetimeS` is what the provider is asked: a wall-clock vendor ends the session that long after its create, one that
   *  ends sessions on idle time alone (features.timeout "inactivity") after that long with no client. `endS`: for the
   *  latter, when the claim deletes the session whatever its use (the browser's session timeout), at most `maxLifetimeS`;
   *  absent, at `lifetimeS`. */
  open(tag: string, lifetimeS: number, browser?: BrowserSpec, signal?: AbortSignal, endS?: number): Promise<string>;
  /** The sessions made for `tag`, by id. */
  find(tag: string, signal?: AbortSignal): Promise<string[]>;
  /** Whether the session runs: false once it has ended or its provider no longer knows it. */
  running(id: string, signal?: AbortSignal): Promise<boolean>;
  /** The session's CDP target now: its URL, with the headers and the message limit its provider gives, where it does. */
  cdp(id: string): Promise<CdpTarget>;
  /** Ends the session; one already gone is ended. */
  close(id: string): Promise<void>;
  /** Where the agent's setting asks for it (computer.record), records session `id`'s screen through `watch` (its live
   *  view's, computer-record.ts browserWatch) until the caller stops it at the session's release, or the claim's release
   *  stops it. Absent: nothing is recorded. Only its stop is the caller's: a run's process gets it across the channel,
   *  where record answers a promise (run-child-deps.ts recordHere makes a stop of it), and the claim keeps the rest. */
  readonly record?: (id: string, watch: RecordWatch) => Pick<Recording, "stop">;
  /** The run's sessions of a lower claim epoch that this claim's sweep released as it opened (the janitor's releaseOlder:
   *  releaseOlderBrowsers, or a browser computer's releaseOlderClaims), by id, each with when that sweep answered (an ISO
   *  time): such a session ran until then at the latest. Absent where the sweep released none. */
  readonly sweptOlder?: ReadonlyMap<string, string>;
  /** The provider's own record of session `id` (BrowserComputerProvider.sessionUsage), read once as it is let go: when it
   *  says the session started and ended, and its proxy bytes, each null where it does not say; undefined for a session it
   *  does not know. Absent where the provider keeps no such record. A failed read throws. */
  readonly usage?: (id: string, signal?: AbortSignal) => Promise<BrowserSessionUsage | undefined>;
  /** When the claim lets the run go: releases every session made under the run's labels (its run and this claim's epoch)
   *  that `holds` does not keep (the janitor's releaseUnheld): a create whose reply was lost can leave one nobody holds,
   *  which a vendor that ends its sessions itself runs to its lifetime otherwise. A session another run's labels, another
   *  epoch's or no readable epoch carry is never touched. Each released one, with its tag's label and when its vendor made
   *  it (null where it does not say), and each release that failed, in words. `holds` is read once the vendor's list has
   *  answered, so a session listed was made after its custody's record (pi-browser's create waits for that record): the
   *  record holds it. A session whose create this claim still has in flight is held too, and named (creating). A list
   *  that fails throws its words. Absent where the run's labels name no run and epoch (a browser no claim opened).
   *  `releasing` runs before each release is sent, with the session as `released` names it (the janitor's UnheldHooks: one
   *  that throws holds that session back, named in `failed`); `released` once its release answered, before the next is
   *  sent. */
  readonly releaseUnheld?: (holds: () => BrowserHolds | Promise<BrowserHolds>, options?: UnheldOptions) => Promise<UnheldSessions>;
  /** When the vendor's listing said session `id` was made (an ISO time), for one a find listed; null otherwise. */
  readonly madeAt?: (id: string) => string | null;
  /** The files a session downloaded, kept by the provider: where its features declare downloads. */
  readonly downloads?: {
    list(id: string): Promise<BrowserFile[]>;
    /** The file's bytes, streamed; the stream fails in words once it passes maxBytes. */
    read(id: string, name: string, maxBytes: number): Promise<AsyncIterable<Uint8Array>>;
  };
};

/** The claim's side: the keys saved for a provider (Settings → Computers; values, never shown), and the launch of one
 *  computer of the kind, with the run's folder as its mount when it mounts it. A launch that fails throws its words. */
export type ClaimSide = {
  keysOf(provider: string): Promise<Readonly<Record<string, string>>>;
  /** The server's settings that are no key (computer-keys.ts ProviderSettings): a provider whose required setting it
   *  names no value for is refused. Absent: none named. */
  readonly settings?: ProviderSettings;
  /** Whether a provider that binds a folder of this machine (Docker) answers here now: the Mode 1 default asks it. */
  answers(provider: string): Promise<boolean>;
  /** Its daemon's answer (docker-daemon.ts), asked when a launch on such a provider fails: none answering is refused in
   *  the one wording a run's start and Settings → Computers say (noDockerWords). Absent: the launch's own words. */
  daemon?(provider: string): Promise<DockerDaemon>;
  /** `configuration`: the provider's configuration the setting selected; its options go to the provider with the keys,
   *  and its image, when it names one, is the computer's. `gpu`: a sandbox's GPUs, held to that configuration.
   *  `persistent`: the agent's own computer, which that configuration keeps (and which mounts no run's folder). `lazy`: a
   *  sandbox made at the run's first call of it, not now (LazyStart: no `mount` is given then); the launched one says
   *  so (LaunchedComputer.lazy). `image`: a sandbox's own image (kinds.ts imageChoice), a name or a spec its provider
   *  builds, which it starts from in place of the configuration's. */
  launch(entry: ProviderEntry, spec: { readonly kind: ComputerSettingKind; readonly keys: Readonly<Record<string, string>>; readonly configuration: KindCapabilities; readonly image?: CallerImage; readonly mount?: MountSpec; readonly gpu?: GpuSpec; readonly volumes?: Readonly<Record<string, string>>; readonly size?: ComputerSize; readonly persistent?: true; readonly lazy?: LazyStart; readonly signal?: AbortSignal }): Promise<LaunchedComputer>;
  /** The computer an earlier claim of the run kept at its park (computer-kept.ts), attached again in place of a launch,
   *  or undefined to launch one. Asked first: a computer attached again mounts what it mounted, so no mount is made for
   *  it, and its mount reads back under `epoch`, the claim epoch its labels carry. `folder`: the kind of the run's folder
   *  in it, where it holds one: only a computer kept holding the folder so is taken back (computer-kept.ts Kept.folder),
   *  and a new one in place of it, once its provider loses it, holds the same. `saving`: told each time the copy of the run's
   *  folder out of it got further, so it is kept for as long as that goes on; `saved`: told once the run's
   *  folder is saved whole out of it, and false where a later claim has it by then; `putBack`: for a claim that could not
   *  save it, the computer left to the run's next claim, or to the run's end where there is none. `beside`: that copy
   *  is made while the turn goes on in the computer (synced-folder.ts savedBeside). All absent where the
   *  folder is not copied out of it. Never throws. Absent: always a launch. */
  reattach?(entry: ProviderEntry, spec: { readonly kind: ComputerSettingKind; readonly keys: Readonly<Record<string, string>>; readonly configuration: KindCapabilities; readonly image?: CallerImage; readonly folder?: MountKind; readonly gpu?: GpuSpec; readonly volumes?: Readonly<Record<string, string>>; readonly size?: ComputerSize; readonly persistent?: true; readonly signal?: AbortSignal }): Promise<(LaunchedComputer & { readonly epoch: number; readonly sharedMount?: true; beside?: true; readonly left?: ReadonlySet<string>; readonly removed?: ReadonlySet<string>; saving?(): void; saved?(): Promise<boolean>; putBack?(): Promise<void> }) | undefined>;
};

/** A narrow port of the kernel's hands a computer fills: files, exec and processes where the folder is mounted; a
 *  desktop's screen and input; a phone; a browser. */
export type Port = "files" | "exec" | "processes" | "screen" | "input" | "phone" | "browser";

/** A provider's keys as the claim reads them: each key its registry entry declares, by `keyOf` (the server's reader:
 *  key-meta.ts keyReader, the environment's value, else the saved one); a key with no value is left out. */
export const providerKeys = (registry: Pick<KindRegistry, "PROVIDERS">, keyOf: (name: string) => Promise<string | undefined>): ClaimSide["keysOf"] =>
  async (provider) => {
    const keys: Record<string, string> = {};
    for (const key of registry.PROVIDERS.find((one) => one.id === provider)?.keys ?? []) {
      const value = await keyOf(key.name);
      if (value !== undefined) keys[key.name] = value;
    }
    return keys;
  };

/** What a provider is on this server beside its descriptor: the mounts the operator's keys turn on, and whether the
 *  operator names its image here. */
type HereFields = {
  readonly label?: string;
  /** Whether its machines dial this server: always, or as its connect option says (the computer package's connectOf). */
  readonly connect?: "dial" | "either";
  readonly mounts: readonly string[];
  readonly unmounted?: Readonly<Partial<Record<string, string>>>;
  readonly mountsWith?: Readonly<Partial<Record<string, string>>>;
  readonly imageEnv?: string;
  readonly prepareImage?: boolean;
  /** Its descriptor's imageEnv has a value here: the operator names the image every computer of it starts from. */
  readonly imageNamed?: true;
  /** That image, where the reader had the value (registryHere): a setting that names it selects as one that names none. */
  readonly namedImage?: string;
};

/** `entry` as this server has it, by `set` (whether a key, or a setting of this server, has a value here): with the
 *  mounts the operator's keys turn on (its descriptor's mountsWith, by the computer package's mountsOf: Daytona's Archil
 *  mount where DAYTONA_ARCHIL_EGRESS names a self-hosted target's Archil egress relay), and imageNamed where its
 *  descriptor's imageEnv names its image here (Daytona's AGENTRUN_DAYTONA_SNAPSHOT). Any other entry as it is. Every
 *  reader of an entry's mounts (Settings → Computers, the claim, a run's start, its shell) reads this, so the
 *  provider made with those keys and the server agree on what it mounts. `options`: the create() options its server
 *  settings give (computer-keys.ts settingOptions): where its machines dial this server by them, mountsOf leaves out
 *  the Archil mount, so its folder is synced where Archil's would be, and its caller images and named volumes are
 *  refused (dialImages, dialVolumes). */
export function entryHere<Entry extends HereFields>(entry: Entry, set: (name: string) => boolean, options: Readonly<Record<string, unknown>> = {}): Entry {
  const named = entry.imageEnv !== undefined && set(entry.imageEnv);
  const dial = dials(entry, options);
  if (entry.mountsWith === undefined && !named && !dial) return entry;
  // A machine that dials runs the box image's agentrun-dial: no caller's image is taken (dialImages), and it runs nothing
  // as root to make a named volume the computer user's (dialVolumes).
  return { ...entry, ...mountsOf(entry as unknown as Parameters<typeof mountsOf>[0], set, dial), ...(dial ? { ...dialImages(entry as unknown as Parameters<typeof dialImages>[0]), ...dialVolumes(entry as unknown as Parameters<typeof dialVolumes>[0]) } : {}),...(named ? { imageNamed: true as const } : {}) };
}

/** Whether a computer of `entry` made with `options` dials this server (the computer package's connectOf). A connect it
 *  doesn't know reads as exec here: the provider refuses it in its own words when it is made, and no other provider's
 *  listing or run fails on it. */
function dials(entry: HereFields, options: Readonly<Record<string, unknown>>): boolean {
  try {
    return connectOf(entry as unknown as Parameters<typeof connectOf>[0], options) === "dial";
  } catch {
    return false;
  }
}

/** Whether a computer of `entry`, holding the run's folder by `folder` and made with `options`, can mount an Archil disk
 *  itself, shared: the hosted provider's own rule for its `sharedMount` option. */
export const mountsDisk = (entry: HereFields & { readonly sharedMount?: boolean }, folder: MountKind | undefined, options: Readonly<Record<string, unknown>>): boolean =>
  folder === "archil" && entry.sharedMount === true && options.arch !== "arm64" && !dials(entry, options);

/** The names entryHere reads of `entry`: the keys of its mountsWith, and its imageEnv. */
const hereNames = (entry: HereFields): string[] => [...Object.values(entry.mountsWith ?? {}).filter((name): name is string => typeof name === "string"), ...(entry.imageEnv === undefined ? [] : [entry.imageEnv])];

/** `registry` with each provider as this server has it (entryHere), reading only the names an entry's mountsWith or
 *  imageEnv names, by `valueOf` (key-meta.ts keyReader: the environment's value, else the saved key), and the options
 *  its server settings give, by `optionsOf` (settingOptions; absent: none), and the image its imageEnv names here, trimmed
 *  (namedImage: E2B's AGENTRUN_E2B_TEMPLATE). A value of whitespace alone is none. */
export async function registryHere<Registry extends { readonly PROVIDERS: readonly ProviderEntry[] }>(registry: Registry, valueOf: (name: string) => Promise<string | undefined>, optionsOf?: (provider: string) => Readonly<Record<string, unknown>>): Promise<Registry> {
  const names = [...new Set(registry.PROVIDERS.flatMap(hereNames))];
  const values = new Map((await Promise.all(names.map(async (name) => [name, (await valueOf(name))?.trim() ?? ""] as const))).filter(([, value]) => value !== ""));
  return {
    ...registry,
    PROVIDERS: registry.PROVIDERS.map((entry) => {
      const here = entryHere(entry, (name) => values.has(name), optionsOf?.(entry.id));
      const image = entry.imageEnv === undefined ? undefined : values.get(entry.imageEnv);
      return image === undefined ? here : withConfiguredImage(here, image);
    }),
  };
}

/** Whether a computer of `entry` that mounts the owner's Archil disk has Archil's image in the owner's vendor account:
 *  its provider prepares it (prepareImage), or the operator names it here (imageNamed, entryHere). */
const archilImageHere = (entry: HereFields): boolean => entry.prepareImage === true || entry.imageNamed === true;

/** The kind of the run's folder a sandbox or a desktop of `entry` with files and exec holds in `mode`, or undefined for
 *  none. Mode 1: a bind of this machine. Mode 2: an Archil mount where the provider takes one and Archil's image is here
 *  (archilImageHere), else a synced folder where it takes one (the runner keeps the folder on the disk: no Archil image
 *  or client is needed in the computer). `gpuMounts`: what its GPU computers take, where the setting asks for GPUs: a
 *  kind they leave out is not picked, unless they leave out every one, and then the kind with no GPU is (so the GPU's
 *  refusal says why). Settings (computers.ts) and the claim read this one rule. */
export function folderKindOf(entry: HereFields, mode: 1 | 2, gpuMounts?: readonly string[]): MountKind | undefined {
  const pick = (takes: (kind: MountKind) => boolean): MountKind | undefined => {
    if (mode === 1) return takes("bind") ? "bind" : undefined;
    if (takes("archil") && archilImageHere(entry)) return "archil";
    return takes("sync") ? "sync" : undefined;
  };
  const taken = (kind: MountKind) => entry.mounts.includes(kind);
  return pick((kind) => taken(kind) && (gpuMounts?.includes(kind) ?? true)) ?? pick(taken);
}

/** Why `entry` takes none of Mode 2's folders, in words joined by "; " (empty when none says): its descriptor's reasons
 *  for the Archil mount and the synced folder (unmounted). */
export const unmountedWhy = (entry: HereFields): string => [entry.unmounted?.archil, entry.unmounted?.sync].filter((one) => one !== undefined).join("; ");

/** Whether a provider's computers run only on the vendor's own network: the network forms it declares (its
 *  descriptor's, its capabilities().network) are "open" alone, as a cloud phone's and a hosted browser's are. */
export const vendorNetworkOnly = (network: readonly string[] | undefined): boolean => network !== undefined && network.length > 0 && network.every((one) => one === "open");

/** Whether a provider's computers can't have no network: it declares its network forms and "none" isn't one (a cloud
 *  phone, a hosted browser, Local Chrome). */
export const needsNetwork = (network: readonly string[] | undefined): boolean => network !== undefined && network.length > 0 && !network.includes("none");

/** A provider's label after its article, as it is said: "a Modal", "an E2B" (every label is said by its first letter's
 *  sound). `start`: at a sentence's start, "A"/"An". */
export const aLabel = (label: string, start = false): string => `${start ? "A" : "a"}${/^[AEIOU]/i.test(label) ? "n" : ""} ${label}`;

/** An open-only provider cannot enforce an operator list, even when it equals the default list. */
export function networkConflict(forms: readonly string[] | undefined, allow: readonly string[] | "none", explicit: boolean): boolean {
  return allow === "none" ? needsNetwork(forms) : explicit && vendorNetworkOnly(forms);
}

export const networkRefusal = (label: string, kind: string, allow: readonly string[] | "none"): string =>
  allow === "none"
    ? `This agent's computer is ${aLabel(label)} ${kind}, which needs a network (the vendor's own, or public addresses from this machine), and this server's AGENTRUN_BOX_ALLOW is none (no network): pick a computer that runs with no network in ${SETTINGS}.`
    : `${label} cannot enforce the AGENTRUN_BOX_ALLOW host list on its open network. Pick a computer that supports a host list or no network in ${SETTINGS}.`;

/** Whether an agent's computer `setting` can be had in `mode` now, by the answers the claim gives (resolveComputer: the
 *  kind, the provider and what it serves, the mode's mount, the provider's keys by `keyOf`): ok, or its refusal in words
 *  that name the fix. Nothing starts. A run's start asks it before the run is made (runnable.ts).
 *
 *  `answers`: whether a provider that binds a folder of this machine (Docker) answers here now, or why not (the server's
 *  daemon check, docker-daemon.ts). Any computer on such a provider, a sandbox or a desktop in either mode, is refused
 *  here, at the start, where the claim would only fail to launch it: no daemon at all in the one wording Settings →
 *  Computers and the claim say (noDockerWords), another reason in its own words. Asked here, not in resolveComputer: the
 *  claim launches it, and asks only once its launch fails (ClaimSide.daemon). Absent: not asked.
 *
 *  `boxAllow`: this server's allow setting. `explicitNetwork` distinguishes the operator's list from the default.
 *
 *  `hostWhy`: why this machine cannot run a provider's computers, in words that say how to fix it (computers.ts
 *  hostCommandRefusals, read at the server's start: the phone's adb not on PATH), or undefined. Absent: not asked.
 *
 *  `settings`: the server's settings that are no key (ClaimSide.settings: Archil's region in Mode 2), as the claim is
 *  given them. Absent: none named.
 *
 *  `noFolder`: resolveComputer's, a computer held with no agent. */
export async function computerReadiness(setting: ComputerSetting, mode: 1 | 2, given: KindRegistry, keyOf: (name: string) => Promise<string | undefined>, answers?: (provider: string) => DockerDaemon | Promise<DockerDaemon>, boxAllow?: readonly string[] | "none", hostWhy?: (provider: string) => string | undefined, settings?: ProviderSettings, { noFolder = false, explicitNetwork = false }: { readonly noFolder?: boolean; readonly explicitNetwork?: boolean } = {}): Promise<{ readonly ok: true } | { readonly refused: string; readonly box?: string }> {
  // Each provider as this server has it: the mounts its keys turn on, and whether the operator names its image.
  const registry = await registryHere(given, keyOf);
  const resolved = await resolveComputer(setting, mode, registry, {
    keysOf: providerKeys(registry, keyOf),
    ...(settings ? { settings } : {}),
    // A setting is given, so the Mode 1 default (the only asker) is never read; and nothing is launched.
    answers: async () => false,
    launch: async () => { throw new Error("a readiness check starts no computer"); },
  }, { noFolder });
  if ("refused" in resolved) return { refused: resolved.refused };
  const entry = registry.PROVIDERS.find((one) => one.id === resolved.provider);
  if (entry && entry.mounts.includes("bind") && answers) {
    const said = await answers(entry.id);
    // It names the box whose probe said no (a refusal's details.box), as the box check did.
    if (!said.up && said.absent) return { refused: noDockerWords(resolved.kind, registry.PROVIDERS, mode, { noFolder }), box: entry.id };
    if (!said.up) return { refused: `This agent's computer is ${aLabel(entry.label)} ${resolved.kind}, and this server cannot run it: ${said.reason.replace(/[.!?]+$/, "")}.`, box: entry.id };
  }
  const host = entry ? hostWhy?.(entry.id) : undefined;
  if (host) return { refused: `This agent's computer is a ${entry!.label} ${resolved.kind}, and this server cannot run it: ${host.replace(/[.!?]+$/, "")}.` };
  if (entry && boxAllow !== undefined && networkConflict(entry.network, boxAllow, explicitNetwork)) return { refused: networkRefusal(entry.label, resolved.kind, boxAllow) };
  return { ok: true };
}

/** Whether a run's computer of `setting` can mount an Archil disk itself here, by computerReadiness's own resolve. */
export async function computerMountsDisk(setting: ComputerSetting, given: KindRegistry, keyOf: (name: string) => Promise<string | undefined>, settings?: ProviderSettings): Promise<boolean> {
  const registry = await registryHere(given, keyOf);
  const resolved = await resolveComputer(setting, 2, registry, { keysOf: providerKeys(registry, keyOf), ...(settings ? { settings } : {}), answers: async () => false, launch: async () => { throw new Error("a readiness check starts no computer"); } });
  if ("refused" in resolved) return false;
  const entry = registry.PROVIDERS.find((one) => one.id === resolved.provider);
  return entry !== undefined && mountsDisk(entry, resolved.folder, settingOptions(entry.id, settings ?? {}));
}

/** The run's computer started: what runTools takes (none for kind none), and its release, after the run's end. */
export type StartedComputer = {
  readonly sharedMount?: boolean;
  readonly computer: RunComputer | undefined;
  release(): Promise<void>;
  /** What the run's disk keeps of the folder beyond what the computer wrote, now (a park lands it before the computer is
   *  kept): a synced folder's delta, or an Archil mount's modes and links in sync.json (recordMeta). */
  readonly sync?: (signal?: AbortSignal) => Promise<Result<void>>;
  /** The folder's final sync, made before the run's end or park is written (runner/final-sync.ts, the spec's
   *  beforeRelease, under the live claim). A synced folder's delta: made once, its answer the same to every caller, and the
   *  release makes none after it and says nothing of it (its caller said what it answered). An Archil mount's own save, at
   *  the run's end alone (`how.last`). Absent: neither. */
  readonly final?: (how?: SyncHow) => Promise<Result<void>>;
  /** A synced folder's delta before the run's look-back, bounded by its caller: a `sync` asked while it runs waits for
   *  it, and fails once it is past that bound (finalGuarded). `final` is still to come. */
  readonly copy?: () => Promise<Result<void>>;
  /** Its caller gave the last `copy`, or `final`, up: a `sync` not answered yet, or asked before it answers, fails from
   *  now (finalGuarded). */
  readonly copyLeft?: () => void;
  /** Answers once no command answered early has its end or its sync open (synced-folder.ts earlyAnswers): waited for
   *  before `copy` and `final` by a run's end or park. */
  readonly open?: () => Promise<void>;
  /** How often the folder's syncs got further so far (HeldFolder.moves), for a caller that waits on `copy` or `final`. */
  readonly moves?: () => number;
  /** Ends the commands the run's calls have running in it as its runner closes (open-commands.ts), before `final` and
   *  before a park, neither of which then waits on what they still write. Absent: its calls run through no client. */
  readonly endCommands?: OpenCommands["end"];
  /** ClaimComputer.lookAtLeft. */
  readonly lookAtLeft?: OpenCommands["look"];
  /** Ends every program in it and says whether each has ended (open-commands.ts OpenCommands.quiet). Absent as `endCommands`. */
  readonly quiet?: OpenCommands["quiet"];
  readonly untouched?: OpenCommands["untouched"];
};

/** A setting resolved: its kind and provider, the run's folder in it where it mounts one, the ports, and how to start it. */
export type ResolvedComputer = {
  readonly kind: ComputerSettingKind;
  readonly provider: string | null;
  /** The kind of the run's folder in it, where it mounts: a bind, an Archil mount or a synced folder (folderKindOf). */
  readonly folder?: MountKind;
  readonly ports: readonly Port[];
  /** Starts the computer, mounting `workspace`'s folder when it mounts (a synced folder pushed in from `store` before
   *  the computer is handed on); `check` is the mount check attach runs (the claim's epoch bound in); `store`: the run's
   *  disk as the claim writes the folder on it, each write fenced by the claim (computer-for-claim.ts, fencedStore),
   *  absent where this runner keeps none; `held`: the claim's synced folder, set here and again by a new sandbox in place
   *  of a lost one (computer-for-claim.ts renewalOf). A computer that cannot be had throws with code
   *  computer_unavailable and the words: serve's own as they are, a provider's failure in serve's sentence for its class
   *  (provider-error-words.ts), its own words on one log line through `tell` (the run's; absent, the runner's stderr).
   *  `lazy`: a sandbox not taken back from the park is made at the run's first call of it (ClaimSide.launch's `lazy`),
   *  its folder's steps then, in the same words; until it is made, its sync and release do nothing. `metaOnDisk`: the
   *  disk runs commands (a Mode 2 region with serverless exec), so an Archil mount's release records the folder's modes
   *  and links on the disk once the computer is let go (recordMetaOnDisk), not through the computer before.
   *  `copyBounds`: how long the release waits for a last copy it makes itself (default releaseCopy's), and how long
   *  the syncs behind an early answer may stand still (`openStillMs`, default earlyAnswers'). `copyLost`: told of
   *  one that did not land. `redact`: the run's redactor, for the names a save's answer says (syncOf). `close`: the runner's close, as the claim's commands are ended by it. */
  start(run: { readonly withoutSave?: () => Promise<boolean>; readonly packed?: PackedFolder; readonly workspace: Workspace; readonly check: MountCheck; readonly store?: FolderStore; readonly held: HeldFolder; readonly tell?: ProviderTell; readonly lazy?: true; readonly metaOnDisk?: true; readonly signal?: AbortSignal; readonly copyBounds?: ReleaseCopyBounds; readonly copyLost?: CopyLost; readonly redact?: (text: string) => string; readonly close?: RunnerClose; /** The folder holds links and modes in sync.json alone (earlier-folder-row.ts folderUnmade): a computer that mounts it makes them before anything else runs there, then this is told. */ readonly unmade?: () => Promise<void>; /** Told once a new computer has the run's folder mounted (an Archil mount). */ readonly mounted?: () => void }): Promise<StartedComputer>;
};

const SETTINGS = "Settings → Computers";
const FOLDER_PORTS: readonly Port[] = ["files", "exec", "processes"];

const unavailable = (words: string): Error => Object.assign(new Error(words), { code: "computer_unavailable" });
const nothing = async (): Promise<void> => {};

/**
 * Where a run's shell is, from whether a computer mounts its folder and the server's mode:
 * - "computer": a computer mounts the folder (a sandbox, or a desktop with files and exec whose provider mounts it);
 *   bash and the background tools run there;
 * - "local": none does, in Mode 2: the folder is on Archil, and a command runs on Archil's serverless exec, a fresh
 *   container holding the run's folder alone, never a process of this server; bash only;
 * - "none": none does, in Mode 1: the folder is one of this server's own, and a command there would run on the server
 *   itself, able to read its data and its keys; no bash family at all, the file tools alone (confined to the folder).
 *   Nor in Mode 2 where the server's Archil region has no serverless exec (`noExec`, that region: archil-settings.ts
 *   noExecRegionOf), whose every exec answers "Exec is not enabled".
 */
export function shellPlaceOf(mounts: boolean, mode: 1 | 2, noExec: string | undefined): ShellPlace {
  if (mounts) return "computer";
  return mode === 2 && noExec === undefined ? "local" : "none";
}

/** The kind of the run's folder a computer of `kind` on `entry` holds in `mode` (folderKindOf), or undefined for none:
 *  the kind has files and exec (a configuration of the provider that serves the kind offers both) and the provider takes
 *  the mode's folder. A phone and a browser never do. `gpuMounts`: folderKindOf's. */
function folderOf(kind: ComputerSettingKind, entry: ProviderEntry, serving: readonly KindCapabilities[], mode: 1 | 2, gpuMounts?: readonly string[], callerImage = false): MountKind | undefined {
  const shell = serving.some((one) => one.groups.includes("files") && one.groups.includes("exec"));
  if (!((kind === "sandbox" || kind === "desktop") && shell)) return undefined;
  // Configurations made on dial by their own options take no Archil mount either (mountsOf), as entryHere's settings'
  // dial. `entry` holds its keyed mounts already: no key is read again.
  const dialed = serving.every((one) => dials(entry, one.options ?? {}));
  const here = dialed ? { ...entry, ...mountsOf(entry, () => false, true) } : entry;
  // A caller's own image (by name, or built from a spec) has no Archil client or root helper (box/Dockerfile's): no
  // Archil mount in it, a synced folder where the provider takes one.
  return folderKindOf(callerImage ? { mounts: here.mounts } : here, mode, gpuMounts);
}

/** The configurations of `entry` that serve `kind`: none for a kind its descriptor says it gives no agent (unserved). */
const servingOf = (registry: Pick<KindRegistry, "servingRefusals">, entry: ProviderEntry, kind: ComputerSettingKind): KindCapabilities[] =>
  entry.unserved?.[kind] === undefined ? entry.capabilities.filter((one) => registry.servingRefusals(one, kind).length === 0) : [];

/** What computer `setting` selects before anything starts, as the claim picks it (resolveComputer): its kind, its
 *  provider's entry, and the configuration serving the kind that its image selects (imageChoice). Undefined for kind
 *  none, an unknown kind or provider, or no such configuration. `registry` is as this server has it (registryHere). */
function selectedFor(setting: ComputerSetting, registry: Pick<KindRegistry, "SETTING_KINDS" | "servingRefusals" | "PROVIDERS">): { kind: ComputerSettingKind; entry: ProviderEntry; configuration: KindCapabilities; callerImage: boolean } | undefined {
  const kind = setting.kind as ComputerSettingKind;
  if (kind === "none" || !Object.hasOwn(registry.SETTING_KINDS, kind)) return undefined;
  const entry = registry.PROVIDERS.find((one) => one.id === setting.provider);
  const chosen = entry && imageChoice(entry, servingOf(registry, entry, kind), setting.image, kind);
  return entry && chosen && "configuration" in chosen ? { kind, entry, configuration: chosen.configuration, callerImage: chosen.caller !== undefined } : undefined;
}

/** The kind of the run's folder a computer of `setting` on `entry`'s `configuration` holds in `mode` (folderOf), or
 *  undefined for none: of the kinds its GPU computers take, where a sandbox's setting asks for GPUs; never Archil's in
 *  a caller's own image (`callerImage`). By what the computer is, whatever its agent may run there (`exec`): the mount
 *  is serve's own calls. resolveComputer's folder, and runFolderOf's. */
const settingFolderOf = (setting: ComputerSetting, kind: ComputerSettingKind, entry: ProviderEntry, configuration: KindCapabilities, mode: 1 | 2, callerImage: boolean): MountKind | undefined =>
  folderOf(kind, entry, [configuration], mode, kind === "sandbox" && setting.gpu ? configuration.gpu?.mounts : undefined, callerImage);

/** The kind of the run's folder a run of an agent with computer `setting` holds in `mode`, read off the setting and the
 *  kind registry before anything starts (selectedFor, settingFolderOf): a bind, an Archil mount or a synced folder, or
 *  undefined for none (kind none, a computer that holds no folder, or a setting the claim refuses). */
export function runFolderOf(setting: ComputerSetting, mode: 1 | 2, registry: Pick<KindRegistry, "SETTING_KINDS" | "servingRefusals" | "PROVIDERS">): MountKind | undefined {
  const selected = selectedFor(setting, registry);
  return selected && settingFolderOf(setting, selected.kind, selected.entry, selected.configuration, mode, selected.callerImage);
}

/**
 * Where a run of an agent with computer `setting` has its shell in `mode` (shellPlaceOf), read off the setting and the
 * kind registry before anything starts: what the claim's runTools gives the run once its computer is started. "computer"
 * for a sandbox, or a desktop whose provider mounts the folder and offers files and exec; for kind none, a phone, a
 * browser or a desktop that does not mount, Archil's exec in Mode 2 ("local", bash only) and no shell at all in Mode 1
 * or on a Mode 2 region with no exec (`noExec`, shellPlaceOf) ("none"). A setting this server refuses (an unknown kind
 * or provider, a sandbox that cannot mount the mode's folder) runs nothing: "none". The setting is the agent's as
 * saved; where it has none, the caller gives the server's default.
 */
export function runShellOf(setting: ComputerSetting, mode: 1 | 2, registry: Pick<KindRegistry, "SETTING_KINDS" | "servingRefusals" | "PROVIDERS">, noExec: string | undefined): ShellPlace {
  if (setting.kind === "none") return shellPlaceOf(false, mode, noExec);
  const selected = selectedFor(setting, registry);
  // An agent whose computer runs no programs of its own has no shell anywhere: not its computer's, not Archil's exec.
  if (!selected || noPrograms(setting)) return "none";
  const mounts = folderOf(selected.kind, selected.entry, [selected.configuration], mode, undefined, selected.callerImage) !== undefined;
  if (selected.kind === "sandbox" && !mounts) return "none";
  return shellPlaceOf(mounts, mode, noExec);
}

/** What a choice of no computer leaves out of the shell, in plain words: shown beside it (GET /v2/computers shell_note).
 *  A computer that mounts the folder leaves nothing out; one that doesn't says so in its own words (APART_SHELL_NOTES). */
export const SHELL_NOTES: Readonly<Record<Exclude<ShellPlace, "computer">, string>> = Object.freeze({
  local: "No computer: bash runs in a fresh container on the folder's own storage; background commands need a computer.",
  none: "No computer on this server: the agent gets the file tools only, no shell. Pick a computer to run commands.",
});

/** What a computer that gives the run no shell of its own leaves out (it doesn't mount the run's folder, or runs no
 *  programs): a computer all the same, so never "no computer". */
export const APART_SHELL_NOTES: Readonly<Record<Exclude<ShellPlace, "computer">, string>> = Object.freeze({
  local: "This computer doesn't mount the run's folder: bash runs in a fresh container on the folder's own storage; background commands need a computer that mounts it.",
  none: "This computer gives the run no shell: the agent gets the file tools only. Pick a computer that mounts the run's folder to run commands.",
});

/** The host tools a run with its shell at `shell` gets, by name: the kernel registry's own list (hostToolDefs), never a
 *  second one: the file tools always, grep where the folder is on Archil in a region with its serverless calls
 *  (`grep`, grepOn), bash with a shell, the five background tools on a computer. */
export const hostToolsOf = (shell: ShellPlace, grep = false): string[] => hostToolDefs({ maxExecS: 600, shell, grep }).map((def) => def.name);

/** Whether a run gets grep: its folder is on Archil (Mode 2) in a region that runs Archil's serverless calls (no
 *  `noExec`: grep runs where exec does), and it is an agent's run, not a computer held with no agent. */
export const grepOn = (mode: 1 | 2, noExec: string | undefined, agentless = false): boolean => mode === 2 && noExec === undefined && !agentless;

/** The choice of no computer on a Mode 2 server whose Archil region has no serverless exec (shellPlaceOf's `noExec`):
 *  no shell, why, and the fix, in place of SHELL_NOTES.none, in its owner's words, not the infrastructure's. */
export const NO_EXEC_SHELL_NOTE = `No computer: the agent gets the file tools only, since ${NO_SHELL_WORDS}. Give it a sandbox computer to use bash, or leave bash out of its tools.`;

/** A computer choice as an agent's settings show it: where its runs have their shell (runShellOf), the host tools that
 *  gives, and what it leaves out, in words (none for a computer that mounts the folder). */
export function shellChoiceOf(setting: ComputerSetting, mode: 1 | 2, registry: Pick<KindRegistry, "SETTING_KINDS" | "servingRefusals" | "PROVIDERS">, noExec: string | undefined): { shell: ShellPlace; host_tools: string[]; shell_note?: string } {
  const shell = runShellOf(setting, mode, registry, noExec);
  const note = (): string => (setting.kind !== "none" ? APART_SHELL_NOTES[shell as Exclude<ShellPlace, "computer">] : shell === "none" && mode === 2 && noExec !== undefined ? NO_EXEC_SHELL_NOTE : SHELL_NOTES[shell as Exclude<ShellPlace, "computer">]);
  return { shell, host_tools: hostToolsOf(shell, grepOn(mode, noExec)), ...(shell === "computer" ? {} : { shell_note: note() }) };
}

/** The server's default where an agent has no computer setting: in Mode 1 a sandbox on the first provider that binds a
 *  folder of this machine and answers here (Docker), else none; in Mode 2 none. */
async function defaultSetting(mode: 1 | 2, registry: KindRegistry, side: ClaimSide): Promise<ComputerSetting> {
  if (mode === 1) {
    for (const entry of registry.PROVIDERS) {
      if (entry.kinds.includes("sandbox") && entry.mounts.includes("bind") && (await side.answers(entry.id))) return { kind: "sandbox", provider: entry.id };
    }
  }
  return { kind: "none" };
}

/** Use the same dimensions for the held setting and its claim. A GPU shape is a catalog
 *  estimate: the host chooses from live capacity, constrained by the caller's minimums alone. */
export function sizeForCreate(entry: ProviderEntry, fit: SizeFit | undefined, ask: SizeAsk): ComputerSize | undefined {
  const size = fit?.via === "range" || fit?.via === "type" ? fit
    : fit?.via === "default" && entry.gpuShapes ? ask : undefined;
  if (size?.cpus === undefined && size?.memoryGb === undefined) return undefined;
  return {
    ...(size.cpus === undefined ? {} : { cpus: size.cpus }),
    ...(size.memoryGb === undefined ? {} : { memoryMb: Math.ceil(size.memoryGb * 1024) }),
  };
}

/** The setting resolved for `mode` (none given: the server's default), or a refusal in words that name the setting. A
 *  workflow runs with no computer: its caller gives kind none. `noFolder`: a computer held with no agent (run-launch.ts
 *  hold.agent false), which holds no run's folder in either mode on any provider, so no sandbox is refused for the
 *  folder and its GPUs are checked for themselves alone. */
export async function resolveComputer(given: ComputerSetting | undefined, mode: 1 | 2, registry: KindRegistry, side: ClaimSide, { noFolder = false, servesOwner }: { readonly noFolder?: boolean; readonly servesOwner?: () => Promise<boolean> } = {}): Promise<ResolvedComputer | { readonly refused: string }> {
  const setting = given ?? (await defaultSetting(mode, registry, side));
  const kind = setting.kind as ComputerSettingKind;
  if (!Object.hasOwn(registry.SETTING_KINDS, kind)) {
    const [why] = registry.servingRefusals({ kind: "linux", groups: [] }, kind);
    return { refused: `This agent's computer: ${why}. Set it in ${SETTINGS}.` };
  }
  if (kind === "none") return { kind, provider: null, ports: [], start: async () => ({ computer: undefined, release: nothing }) };

  const offered = registry.PROVIDERS.filter((entry) => entry.kinds.includes(kind));
  const pick = `one of ${offered.map((entry) => entry.label).join(", ")} for this agent's computer in ${SETTINGS}.`;
  if (offered.length === 0) return { refused: `No provider gives a ${kind} computer on this server: pick another kind for this agent's computer in ${SETTINGS}.` };
  if (!setting.provider) return { refused: `A ${kind} computer needs a provider: pick ${pick}` };
  // `registry` is as this server has it (registryHere, by its caller): the mounts its keys turn on, and whether the
  // operator names its image, so the folder it holds is the one the start and the readiness check said.
  const entry = registry.PROVIDERS.find((one) => one.id === setting.provider);
  if (!entry) return { refused: `${JSON.stringify(setting.provider)} is no computer provider this server knows: pick ${pick}` };
  // The configurations of the provider that serve the kind; none, and its own why (unserved: its descriptor's, a paired
  // computer's), else the registry's, by its closest one.
  const serving = servingOf(registry, entry, kind);
  if (serving.length === 0) {
    const unserved = entry.unserved?.[kind];
    const why = unserved !== undefined ? [unserved] : (entry.capabilities.map((one) => registry.servingRefusals(one, kind)).sort((a, b) => a.length - b.length)[0] ?? []);
    return { refused: `${entry.label} gives no ${kind} computer${why.length > 0 ? `: ${why.join("; ")}` : ""}. Pick ${pick}` };
  }
  // The configuration the setting's image selects (imageChoice): one the provider does not offer for the kind is refused,
  // naming those it does, the operator's image here first (namedImage: one that names it selects as one that names
  // none). A sandbox's own image by name, or a spec, where its provider takes them, is the caller's (`caller`), started
  // from in place of the configuration's.
  const chosen = imageChoice(entry, serving, setting.image, kind);
  if (chosen !== undefined && "reason" in chosen) return { refused: `${chosen.reason}: change the image for this agent's computer in ${SETTINGS}.` };
  const configuration = chosen?.configuration;
  const caller = chosen?.caller;
  if (!configuration) {
    const images = imageChoicesOf(entry, serving, kind);
    const offers = images.length === 0 ? `offers no ${kind} image to choose: remove the image` : `offers the ${kind} image${images.length === 1 ? "" : "s"} ${images.join(", ")}: pick one`;
    // A configuration its descriptor parks (built, not offered yet): refused saying so, never as an unknown image.
    const parked = entry.parked?.find((one) => one.image === setting.image);
    if (parked) return { refused: `${parked.why}, so this agent's ${JSON.stringify(setting.image)} ${kind} is parked. It ${offers} for this agent's computer in ${SETTINGS}.` };
    return { refused: `${entry.label} has no ${kind} image ${JSON.stringify(setting.image)}. It ${offers} for this agent's computer in ${SETTINGS}.` };
  }

  // The run's folder: held where the selected configuration has files and exec and the provider takes the mode's folder
  // (of the kinds its GPU computers take, where the setting asks for GPUs), whatever its agent may run there: a desktop
  // whose agent has exec off holds it too, so what it writes at /workspace is in the run's files. None at all where it is
  // held with no agent (noFolder).
  const gpu = kind === "sandbox" && setting.gpu ? setting.gpu : undefined;
  const folder = noFolder ? undefined : settingFolderOf(setting, kind, entry, configuration, mode, caller !== undefined);
  const mounts = folder !== undefined;
  if (kind === "sandbox" && folder === undefined && !noFolder) {
    // Archil's client and root helper are in the provider's own image alone: a caller's image holds no Archil mount.
    if (mode === 2 && caller !== undefined && settingFolderOf(setting, kind, entry, configuration, mode, false) === "archil") return { refused: `${aLabel(entry.label, true)} sandbox holds the run's folder through an Archil mount, whose client is in ${entry.label}'s own image alone: one started from this agent's own image can't hold it. Remove the image for this agent's computer in ${SETTINGS}, or pick a sandbox that syncs the folder.` };
    if (mode === 1) return { refused: `Mode 1 runs a sandbox only on Docker: ${aLabel(entry.label)} sandbox can't reach the run's folder on this machine. Pick Docker for this agent's computer in ${SETTINGS}, or another kind of computer.` };
    if (entry.mounts.includes("bind")) return { refused: `Mode 2 keeps workspaces on Archil; a local Docker computer can't mount them. Pick a remote sandbox for this agent's computer in ${SETTINGS}, or no computer.` };
    const why = unmountedWhy(entry);
    return { refused: `${aLabel(entry.label, true)} sandbox can't hold the run's folder from Archil${why ? ` (${why})` : ""}: pick another sandbox for this agent's computer in ${SETTINGS}.` };
  }

  // Its GPUs, a sandbox's alone: in gpuRefused's words, against what the configuration the setting selected declares,
  // with the run's folder as the mount it takes (a sandbox here holds it, unless it is held with no agent: then the GPU
  // itself alone). A GPU computer that can't take the folder is told so, and what to use instead.
  if (gpu) {
    const refused = gpuRefused(gpu, configuration.gpu, folder ? { kind: folder } : undefined, entry.label);
    if (refused?.folder) return { refused: refused.words };
    if (refused) return { refused: `${aLabel(entry.label, true)} sandbox can't have this agent's GPUs: ${refused.words}. Change the GPUs or the provider for this agent's computer in ${SETTINGS}.` };
    // A setting that names an image its GPUs never start from (Daytona's box snapshot) is refused here, in the router's
    // words, before the claim's spec puts the provider's own GPU image in place of one named none (gpuStartingImage).
    const images = configuration.gpu?.images;
    const starting = setting.image === undefined ? undefined : caller !== undefined ? callerImageKey(caller) : startingImage(entry, configuration, kind);
    if (images !== undefined && starting !== undefined && !images.includes(starting)) return { refused: `${aLabel(entry.label, true)} sandbox can't have this agent's GPUs: a GPU computer here starts from ${images.join(" or ")} alone, not ${JSON.stringify(starting)}. Change the image or the provider for this agent's computer in ${SETTINGS}.` };
  }

  // Its named volumes, a sandbox's alone: only where the configuration the setting selected mounts them.
  const volumes = kind === "sandbox" && setting.volumes ? { ...setting.volumes } : undefined;
  if (volumes && configuration.volumes === undefined) return { refused: `${aLabel(entry.label, true)} sandbox mounts no named volumes: remove them, or pick a provider that mounts them (GET /v2/computers/providers says which), for this agent's computer in ${SETTINGS}.` };

  // Its size, a sandbox's or a desktop's: fitted as the router fits it (offerOf), against the configuration the setting's
  // image and GPUs select: an exact type's own size where its image names one, a GPU's where the provider fixes it, else
  // its catalog's (the range's, or the smallest named size that holds the CPUs and memory). sizeForCreate keeps the
  // minimums for a live GPU choice and omits sizes fixed by an image or a GPU count.
  // One that can't be had is refused in the router's words. An exact type's size comes with its own image
  // alone: a fit that is another type than the one the setting selected is refused, naming the image to set.
  const asked = setting.kind === "sandbox" || setting.kind === "desktop" ? { ...(setting.cpus === undefined ? {} : { cpus: setting.cpus }), ...(setting.memory_mb === undefined ? {} : { memoryGb: setting.memory_mb / 1024 }) } : {};
  let size: ComputerSize | undefined;
  if (asksSize(asked)) {
    const offered = offerOf({ kind, ...(setting.image === undefined ? {} : { image: setting.image }), ...(gpu ? { gpu: { type: gpu.type, count: gpu.count } } : {}), ...asked }, entry);
    if ("reason" in offered) return { refused: `${aLabel(entry.label, true)} ${kind} can't have this agent's size: ${offered.reason}. Change the size or the provider for this agent's computer in ${SETTINGS}.` };
    const { setting: typed, size: fit } = offered;
    if (typed?.type !== undefined && typed.type !== configuration.type) return { refused: `${aLabel(entry.label, true)} ${kind} of this agent's size is its ${typed.type} type, which starts from its own image: set image ${JSON.stringify(typed.image)}, or change the size, for this agent's computer in ${SETTINGS}.` };
    size = sizeForCreate(entry, fit, asked);
  }

  // The agent's own computer, kept between its runs: only where the configuration keeps one, and never one that mounts
  // the run's folder (a later run would find an earlier run's folder in it).
  const persistent = setting.persistent === true;
  if (persistent && configuration.persistence === undefined) return { refused: `${aLabel(entry.label, true)} ${kind} keeps no computer for an agent between runs (it declares no persistence): turn persistent off, or pick a computer that keeps one, for this agent's computer in ${SETTINGS}.` };
  if (persistent && mounts) return { refused: `${aLabel(entry.label, true)} ${kind} mounts each run's folder, so it can't be kept between runs: turn persistent off for this agent's computer in ${SETTINGS}.` };

  // Its keys: every required one saved, before anything starts; only declared names go to the provider.
  const saved = await side.keysOf(entry.id);
  const has = (name: string) => typeof saved[name] === "string" && saved[name] !== "";
  const missing = entry.keys.filter((key) => key.required && !has(key.name)).map((key) => key.name);
  if (missing.length > 0) {
    return { refused: `${entry.label} needs its key${missing.length === 1 ? "" : "s"} ${missing.join(", ")} saved: add ${missing.length === 1 ? "it" : "them"} in ${SETTINGS}.` };
  }
  const unset = missingSettings(entry.settings, side.settings);
  if (unset.length > 0) return { refused: `${missingSettingsWords(entry.label, unset)}: pick another provider for this agent's computer in ${SETTINGS}.` };
  const keys = Object.fromEntries(entry.keys.filter((key) => has(key.name)).map((key) => [key.name, saved[key.name]!]));

  const ports: readonly Port[] = kind === "sandbox" ? FOLDER_PORTS
    : kind === "desktop" ? [...(mounts ? FOLDER_PORTS : []), "screen", "input"]
    : kind === "phone" ? ["phone"] : kind === "browser" ? ["browser"] : [];

  return {
    kind,
    provider: entry.id,
    ...(folder ? { folder } : {}),
    ports,
    async start({ workspace, check, withoutSave, packed, store: disk, held, tell, lazy, metaOnDisk, signal, copyBounds, copyLost, redact, close, unmade: metaUnmade, mounted: folderMounted }) {
      // A failure at the start, after `lead`: serve's own words as they are; a provider's (the computer's, or the run's
      // disk's, Archil) in serve's sentence for its class, the provider's own words on one log line with the run's id and
      // `site`, the provider's keys cut from it.
      const told: ProviderTell = { runId: tell?.runId ?? "(unknown)", log: tell?.log ?? stderrLog, secrets: [...(tell?.secrets ?? []), ...Object.values(keys)] };
      const failure = (error: unknown, lead: string, site: string, provider = entry.label, what: string = kind): Error =>
        unavailable(`${lead}: ${isOwnWords(error) ? error.message : providerFailed(error, { provider, kind: what, site }, told).words}`);
      // A computer kept at the run's park, attached again: it mounts what it mounted, read back under its own epoch.
      const again = await side.reattach?.(entry, { kind, keys, configuration, ...(caller === undefined ? {} : { image: caller }), ...(folder ? { folder } : {}), ...(gpu ? { gpu: { type: gpu.type, count: gpu.count } } : {}), ...(volumes ? { volumes } : {}), ...(size ? { size } : {}), ...(persistent ? { persistent: true as const } : {}), ...(signal ? { signal } : {}) });
      // The run's disk as the claim keeps the folder on it. A synced folder's store: for a new computer, listed and held
      // to the caps before it is rented. Under an Archil mount, its sync.json emptied here and written again at the park
      // and release.
      const store = folder === "sync" ? disk : undefined;
      if (folder === "sync" && store === undefined) {
        await again?.release().catch(() => undefined);
        throw unavailable(`${entry.label} could not start a ${kind} computer: this run's folder can't be synced into a computer here`);
      }
      // An Archil mount's sync.json emptied, for a computer about to write the folder.
      const emptied = async (): Promise<void> => {
        if (folder !== "archil" || !disk || metaUnmade) return;
        try {
          await emptyMeta(disk);
        } catch (error) {
          await again?.release().catch(() => undefined);
          throw failure(error, `${entry.label} could not start a ${kind} computer`, "claim-disk", "Archil", "disk");
        }
      };
      // What sync.json alone has of the folder made in the mount, then sync.json emptied.
      const madeInMount = async (own: ComputerClient | undefined): Promise<void> => {
        if (folder !== "archil" || !disk || !metaUnmade || !own) return;
        try {
          const meta = await (disk.shared?.own ?? disk).readMeta(signal);
          if (meta) await makeMeta(meta, async (argv) => {
            const ran = await own.call("exec.run", { argv, cwd: WORKSPACE, timeoutMs: 60_000 }, signal ? { signal } : undefined);
            return ran.ok && ran.value.exitCode === 0;
          });
          await emptyMeta(disk);
          await metaUnmade();
        } catch (error) {
          throw unavailable(`${entry.label} could not start a ${kind} computer: the links and modes of the files this run was started with could not be made in its folder: ${(error as Error)?.message ?? error}`);
        }
      };
      // The start's step marks (step-marks.ts) on the claim's log, where it was told one.
      const mark = stepMarks(told.runId, tell?.log);
      let stored: StoredFolder | undefined;
      // The run's folder made ready for a new computer: a synced folder's store read whole (held to the caps before
      // anything is rented), and its mount (an Archil mount's credential minted).
      let sharedMount = again?.sharedMount === true;
      const readied = async (): Promise<MountSpec | undefined> => {
        await emptied();
        if (store && !packed) {
          try {
            const storedAt = stepNow();
            stored = await storedFolder(store, (listing) => mark("computer.stored", storedAt, listing), signal);
          } catch (error) {
            // A folder over a cap is serve's own words (synced-folder.ts storedFolder), as is a key no synced folder takes;
            // the disk's listing or sync.json read failing is said on the disk's side already (archil.ts syncStore), and
            // passes too. Anything else is Archil's.
            throw isOwnWords(error) ? unavailable(`${aLabel(entry.label, true)} ${kind} can't hold this run's folder: ${error.message.replace(/\.$/, "")}.`) : failure(error, `${aLabel(entry.label, true)} ${kind} can't hold this run's folder`, "claim-disk", "Archil", "disk");
          }
        }
        const at = stepNow();
        try {
          const mount: MountSpec | undefined = !mounts ? undefined : folder === "sync" ? { kind: "sync" } : await workspace.mountSpec();
          // Its mount's spec: an Archil folder's mount credential minted here.
          if (mount?.kind === "archil") {
            sharedMount = mount.shared === true;
            mark("computer.mount_spec", at);
          }
          return mount;
        } catch (error) {
          // The run's mount credential, minted at Archil's control API (archil-claim.ts): a refused mint or token-user
          // listing is Archil's, carried as the claim's refusal's cause; the claim's own refusal, and a workspace that
          // can't be mounted, are serve's words.
          const lead = `${entry.label} could not start a ${kind} computer: the run's folder can't be mounted in it`;
          if (error instanceof ArchilClaimRefused && error.cause !== undefined) throw failure(error.cause, lead, "claim-disk", "Archil", "disk");
          throw error instanceof ArchilClaimRefused || error instanceof WorkspaceError ? unavailable(`${lead}: ${error.message}`) : failure(error, lead, "claim-disk", "Archil", "disk");
        }
      };
      const launchFailure = async (error: unknown): Promise<Error> => {
        // A capacity refusal uses the server's words. The vendor's went to the log where it was thrown.
        if (error instanceof CapacityRefused) return unavailable(capacityEnd(entry.label, kind, error));
        // Its provider's rate limit past the waits, at the create or a launch's call (ComputerError.rateLimited): the
        // server's words too, so no reader takes it for capacity or a refused start; a provider's own went to the log.
        if (error instanceof RateLimited) return unavailable(rateLimitedEnd(entry.label, kind));
        if (!isOwnWords(error) && isRateLimited(error)) {
          providerFailed(error, { provider: entry.label, kind, site: "claim" }, told);
          return unavailable(rateLimitedEnd(entry.label, kind));
        }
        // A computer this server can't offer (its machines' dial it can't take): the fact, and its fix only where every
        // reader is the server's owner (computer-unoffered.ts); the fix went to the runner's log either way.
        if (error instanceof ServerCantDial) {
          const owner = (await servesOwner?.().catch(() => false)) === true;
          return unavailable(unofferedEnd(entry.label, kind, owner ? error.fix : undefined));
        }
        // Its tripwire's failure (network none's) under the start: the tripwire's words as they are, the run's end already.
        if (error instanceof TripwireRefused) return error;
        // A provider that binds a folder of this machine (Docker) whose daemon does not answer: the one wording.
        const said = entry.mounts.includes("bind") && side.daemon ? await side.daemon(entry.id).catch(() => undefined) : undefined;
        if (said && !said.up && said.absent) return unavailable(noDockerWords(kind, registry.PROVIDERS, mode, { noFolder }));
        // A provider not reached past the launch's tries (its class down), or its computer not ready in time (unready): computer_unavailable, retryable, in the same
        // sentence (computer-capacity.ts unreachedEnd), so no reader takes it for the run's own failure.
        // Any other: computer_unavailable too, reason start_refused (computer-capacity.ts startRefusedEnd), in serve's words.
        if (!isOwnWords(error)) {
          const said = providerFailed(error, { provider: entry.label, kind, site: "claim" }, told);
          return unavailable(said.class === "down" || said.class === "unready" ? unreachedEnd(entry.label, kind, said.words) : startRefusedEnd(entry.label, kind, said.words));
        }
        return unavailable(startRefusedEnd(entry.label, kind, error.message));
      };
      // A synced folder, before any tool runs there: pushed into a new computer, or pulled whole from a kept one (whose
      // copy may be newer than the disk's), through the machine's own client. Its failure thrown in the start's words.
      let computerGone = false;
      const holds = async (store: FolderStore, own: ComputerClient): Promise<void> => {
        // A failure on the disk's side (a write, a read, the listing a kept computer's pull starts with) is said already,
        // in serve's words (notingStore); the computer's is sorted here.
        if (packed) {
          try { await packed.hold(own, store, !!again, signal); }
          catch { throw unavailable(PACK_UNREADABLE); }
          return;
        }
        let diskSaid: string | undefined;
        const noted = notingStore(store, (words) => { diskSaid ??= words; });
        // Open while it runs, for a runner's stall profile.
        const open = openStep(told.runId, "computer.folder");
        try {
          const at = stepNow();
          let pushed: PushFigures | undefined;
          if (again) {
            const pulled = await folderBack(noted, own, signal, () => {
              held.moves = (held.moves ?? 0) + 1;
              held.moved?.();
              again.saving?.();
            }, again.removed);
            if (again.left?.size && !pulled.whole && !pulled.leftOut) throw unavailable("The run's folder could not be saved before starting.");
            // One saved beside the turn may have been lost, and another computer hold the folder by now.
            if (!again.beside || held.folder === undefined) Object.assign(held, pulled);
          }
          else held.folder = await holdFolder(noted, own, stored!, signal, (figures) => (pushed = figures));
          mark("computer.folder", at, { vendor: entry.id, ...(pushed ? { files: pushed.files, bytes: pushed.bytes, largest: pushed.largest, disk_ms: pushed.diskMs, computer_ms: pushed.computerMs } : {}) });
        } catch (error) {
          computerGone = (error as { code?: unknown } | null)?.code === "gone";
          const lead = `${entry.label} could not start a ${kind} computer`;
          if (diskSaid !== undefined) throw unavailable(`${lead}: the run's folder could not be kept on its disk: ${diskSaid}`);
          const thrown = failure(error, lead, "claim-sync");
          if (!again && !isOwnWords(error) && UNANSWERED.has((error as { code?: unknown } | null)?.code)) unansweredPushes.add(thrown);
          throw thrown;
        } finally {
          open.close();
        }
      };
      // A sandbox the claim asks to start at the run's first call of it: its folder's steps run then (LazyStart), none now.
      // One that holds no run's folder is made now: nothing of a folder waits for its first call.
      const later: LazyStart | undefined = lazy && !again && kind === "sandbox" && folder !== undefined
        ? { ...(folder ? { folder } : {}), mount: readied, failure: launchFailure, hold: async (own) => { if (folder === "archil") folderMounted?.(); await madeInMount(own); if (store) await holds(store, own); } }
        : undefined;
      let launched: LaunchedComputer;
      if (again) {
        await emptied();
        launched = again;
        mark("computer.launch", stepNow(), { vendor: entry.id, kept: 1 });
      } else {
        const mount = later ? undefined : await readied();
        try {
          const at = stepNow();
          launched = await side.launch(entry, { kind, keys, configuration, ...(caller === undefined ? {} : { image: caller }), ...(mount ? { mount } : {}), ...(gpu ? { gpu: { type: gpu.type, count: gpu.count } } : {}), ...(volumes ? { volumes } : {}), ...(size ? { size } : {}), ...(persistent ? { persistent: true as const } : {}), ...(later ? { lazy: later } : {}), ...(signal ? { signal } : {}) });
          // The whole launch (image, vendor, connect): its parts are the computer.* marks inside it. A lazy sandbox's
          // launch makes nothing: its parts are marked at the run's first call of it.
          mark("computer.launch", at, { vendor: entry.id, ...(later ? { lazy: 1 } : {}) });
        } catch (error) {
          throw await launchFailure(error);
        }
        if (mount?.kind === "archil") folderMounted?.();
      }
      // Not made yet (a lazy sandbox): its folder is neither recorded nor synced, and nothing of it is let go.
      const unmade = async (): Promise<boolean> => launched.lazy !== undefined && !(await launched.lazy.made());
      // One that can't hold the folder lets the computer go.
      let sync: ((asked?: SyncAsked, how?: SyncHow) => Promise<Result<void>>) | undefined;
      let besideTurn: ReturnType<typeof savedBeside> | undefined;
      const own = launched.own ?? launched.client;
      if (!launched.lazy) {
        try {
          await madeInMount(own);
        } catch (error) {
          await (again?.putBack ? again.putBack() : launched.release()).catch(() => undefined);
          throw error;
        }
      }
      if (store && own) {
        if (!launched.lazy && !again?.beside) {
          try {
            await holds(store, own);
            if (again?.saved && !(await again.saved())) throw unavailable(`${entry.label} could not start a ${kind} computer: the run's computer is in use by a later claim of it`);
          } catch (error) {
            // A kept computer may hold the only copy of the run's files until they are saved whole: whatever cut or failed
            // that but the computer itself, it is left to the run's next claim, never let go here.
            if (again?.putBack && (signal?.aborted || !computerGone)) await again.putBack();
            else {
              await launched.release().catch(() => undefined);
              await again?.saved?.().catch(() => false);
            }
            throw error;
          }
        }
        // Each sync a step mark (computer.sync), with the call that asked it.
        const synced = packed ? packed.observe : syncOf(held, mark, told.runId, (code) => told.log(folderSaveFailedLine({ run: told.runId, provider: entry.id, code })), undefined, redact);
        // Its first save is made beside the turn: one that fails is said on the log as any sync's is, and made again. The
        // computer's row is over with the first, whatever came of it: from there on it is this claim's as any other.
        besideTurn = again?.beside ? savedBeside(synced, held, async () => {
          try {
            await holds(store, own);
          } catch (error) {
            told.log(folderSaveFailedLine({ run: told.runId, provider: entry.id, code: String((error as { code?: unknown } | null)?.code ?? "failed") }));
            throw error;
          } finally {
            await again.saved?.().catch(() => false);
          }
        }) : undefined;
        sync = launched.lazy ? async (asked, how) => ((await unmade()) ? { ok: true, value: undefined } : synced(asked, how)) : besideTurn?.sync ?? synced;
      }
      // The final delta and every sync after it (synced-folder.ts finalGuarded): a sync asked while the final one has not
      // answered, or a copy before a look-back is past its deadline, fails at once, never queued behind one its hook left.
      const guarded = sync && !packed ? finalGuarded(sync) : undefined;
      const early = guarded && folder === "sync" ? earlyAnswers(guarded.sync, held, copyBounds?.openStillMs) : undefined;
      sync = packed?.observe ?? early?.sync ?? guarded?.sync;
      // The run's end and park wait for it as for the files of a command answered early.
      if (besideTurn) early!.behind(besideTurn.save);
      const checked = mounts ? { ...check, ...(packed ? { packed: true as const } : {}), ...(again ? { epoch: again.epoch } : {}), ...(folder === "sync" ? { sync: true as const } : {}) } : undefined;
      // The commands the run's calls start in it, noted under the folder's sync: ending them waits for no copy.
      const commands = launched.client && close ? openCommands(launched.client, () => launched.id, close) : undefined;
      const endCommands = commands ? { endCommands: commands.end, lookAtLeft: commands.look, quiet: commands.quiet, untouched: commands.untouched } : {};
      const computer = runComputerOf(kind, launched, checked, { ...(setting.surface ? { surface: setting.surface } : {}), ...(noPrograms(setting) ? { exec: false as const } : {}) }, sync, signal, early, commands?.client);
      if (typeof computer === "string") {
        await launched.release();
        throw unavailable(`${entry.label} could not start a ${kind} computer: ${computer}`);
      }
      if (folder === "archil" && disk && own) {
        // An Archil mount's park and release: its modes and links recorded in sync.json first (recordMeta), read through
        // the machine's own client as it is then (a lost one's replacement, never the lost one; asking it starts none),
        // for a later claim that syncs the folder; the computer goes whatever that answered, and a failed one is said.
        // Where the disk runs commands, the release lets the computer go first and records them on the disk
        // (recordMetaOnDisk): a listing through the computer pays a round trip to Archil per entry. A park that keeps
        // the computer still lists through it, since the computer holds the folder.
        const record = async (cut?: AbortSignal): Promise<Result<void>> => ((await unmade()) ? { ok: true, value: undefined } : recordMeta(disk, launched.own ?? own, cut));
        // Its last save at the run's end, made before the end is written, so one that failed is said on the run as a
        // synced folder's is; once more where it failed, unless nobody waits for it any more (copyLeft): the release's
        // own save comes next then. A park makes none: the computer it keeps holds the folder, and one let go is saved
        // by its release (archilRelease). A save answers once and tells nothing of how far it is, so it counts as moving
        // until then.
        const skip = async () => sharedMount && await withoutSave?.().catch(() => false);
        const saved = async (): Promise<Result<void>> => ((await skip()) || (await unmade()) ? { ok: true, value: undefined } : archilSync(launched.own ?? own)());
        let last: Promise<Result<void>> | undefined;
        let left = false;
        let looks = 0;
        return {
          computer,
          ...endCommands,
          get sharedMount() { return sharedMount; },
          sync: record,
          final: async (how) => (how?.last ? (last ??= saved().then((first) => (first.ok || left ? first : saved())).then((made) => {
            if (made.ok) return made;
            try {
              told.log(folderSaveFailedLine({ run: told.runId, provider: entry.id, code: String(made.error.code) }));
            } catch {
              // The save's own answer stands, whatever became of its line.
            }
            return made;
          })) : last ?? { ok: true, value: undefined }),
          copyLeft: () => void (left = true),
          moves: () => (looks += 1),
          async release() {
            if (await skip()) return launched.release();
            if (metaOnDisk) {
              const made = !(await unmade());
              await launched.release();
              if (!made) return;
              const recorded = await recordMetaOnDisk(disk, workspace);
              if (!recorded.ok) throw new Error(recordWords(recorded.error.message));
              return;
            }
            const recorded = await record();
            await launched.release();
            if (!recorded.ok) throw new Error(recordWords(recorded.error.message));
          },
        };
      }
      if (packed) {
        let made: Promise<Result<void>> | undefined;
        let began: number | undefined;
        const finish = () => {
          if (began !== undefined) mark("computer.sync", began, { why: "claim" });
          began = undefined;
        };
        const save = (how?: SyncHow, stop?: AbortSignal) => {
          began = stepNow();
          return packed.save(how?.cancelled, stop).finally(finish);
        };
        return {
          computer, ...endCommands, sync: stop => save(undefined, stop),
          final: how => made ??= close?.closing() ? Promise.resolve({ ok: true, value: undefined }) : save(how),
          copyLeft: () => { packed.stop(); finish(); },
          moves: () => held.moves ?? 0,
          release: () => launched.release(),
        };
      }
      if (!guarded) return { computer, ...endCommands, release: () => launched.release() };
      // A synced folder's release: a final delta (what a background program wrote since the last change), then the
      // computer goes, whatever the delta answered; a failed one is said in archilRelease's words. One made before the
      // release (the run's end or park, under its claim) is not made again: the computer goes without waiting on it, so
      // one that hung past its deadline holds nothing.
      return {
        computer,
        ...endCommands,
        sync: () => guarded.sync(),
        final: guarded.final,
        copy: guarded.copy,
        copyLeft: guarded.left,
        ...(early ? { open: early.open } : {}),
        moves: () => held.moves ?? 0,
        async release() {
          if (guarded.made()) return launched.release();
          // Waited for as the hook's copy is (releaseCopy): one that stands still, or never ends, is given up. The tries
          // it makes of files not saved (ReleaseCopyBounds.last) have one such stand-still in all.
          const { synced, lateMs } = await releaseCopy(guarded.final(copyBounds?.last?.() ? { last: true, quiet: true } : undefined), () => held.moves ?? 0, () => launched.cut?.() === true, copyBounds);
          // Said on the runner's log as an alert before the computer goes, so a delete that fails too still leaves it: the
          // run's end may be written before this release, so the run reads as ended while writes since its last sync may be
          // lost. Ids and a code alone. Said on the run too, where the caller can (copyLost); the delete never waits on it.
          const lost = synced.ok ? undefined : lostOf(synced.error);
          if (lost) told.log(finalSyncFailedLine({ run: told.runId, provider: entry.id, code: lost.code, ...(lateMs === undefined ? {} : { deadlineMs: lateMs }), ...(lost.leftOut === undefined ? {} : { leftOut: lost.leftOut }), ...(lost.changing ? { changing: true } : {}) }));
          const said = !lost || !copyLost ? undefined : Promise.resolve().then(() => copyLost({ ...lost, ...(lateMs === undefined ? {} : { late: true as const }) }, entry.id, lateMs ?? FINAL_SYNC_MS)).catch(() => told.log(logLine("final_sync_note_failed", { run: told.runId, level: "warn" })));
          try {
            await launched.release();
          } finally {
            if (said) await within(said, [], copyBounds?.sayMs ?? COPY_SAY_MS);
          }
          // Its words may go to a log line, where no name of the folder's does: such entries are counted there.
          if (!synced.ok) throw new Error(finalSyncWords(lost?.unkept ? `${lost.unkept.entries} of its entries can't be kept` : synced.error.message));
        },
      };
    },
  };
}

/** The started computer as runTools takes it, or what it lacks, in words. `agent`: a desktop's or a phone's surface and
 *  exec, as its agent's setting says them. `sync`: a synced folder's delta, which lands on the disk after every call
 *  that may change the folder, before it answers (syncingClient); the tools, the attached Workspace and the owner's door
 *  share the one client, and each call's recorded time holds its sync. `stopping`: the claim's signal, fired once the run
 *  is stopping, from when ending its programs waits for no sync (its last copy comes after them). `early`: a synced
 *  folder's early answers (synced-folder.ts earlyAnswers), which its calls and its commands tell and ask. `under`: the
 *  client all of that is laid over (open-commands.ts', where the claim's commands are noted). */
function runComputerOf(kind: Exclude<ComputerSettingKind, "none">, launched: LaunchedComputer, check: MountCheck | undefined, agent: AgentComputer, sync?: (asked?: SyncAsked) => Promise<Result<void>>, stopping?: AbortSignal, early?: Pick<ReturnType<typeof earlyAnswers>, "behind" | "client">, under: ComputerClient | undefined = launched.client): RunComputer | string {
  // The run's browser tool opens a browser's sessions through its provider.
  if (kind === "browser") return launched.browser ? { kind, browser: launched.browser } : "it gave no CDP connection";
  const { hello } = launched;
  if (!under) return "it gave no computer protocol client";
  // Each call the agent's tools make is recorded on the tool call's row (computer-calls.ts): the run's one client.
  const syncing = (to: ComputerClient): ComputerClient => (sync ? syncingClient(to, sync, stopping) : to);
  const client = recordedClient(early ? early.client(under, syncing) : syncing(under));
  const behind = early?.behind;
  if (kind === "embedded") return hello ? { kind, computer: { client }, hello } : "it gave no hello";
  if (kind === "phone") return hello ? { kind, computer: { client, ...(launched.lost ? { lost: launched.lost } : {}) }, hello, ...agent } : "it gave no hello";
  if (check && !launched.readBack) return "it gave no read-back of its mount";
  const readBack = launched.readBack ? (options?: ReadBackOptions) => launched.readBack!(options) : async (): Promise<Result<MountReadBack>> => ({ ok: false, error: { code: "unsupported", message: "nothing is mounted in this computer" } });
  // A sandbox made at the run's first call of it has its id from then: read when asked.
  const computer = launched.lazy ? { get id() { return launched.id; }, client, readBack } : { id: launched.id, client, readBack };
  // A sandbox with no check holds no run's folder: only a computer held with no agent (resolveComputer's noFolder) is
  // one, since resolveComputer refuses every other sandbox that holds none.
  if (kind === "sandbox") return { kind, computer, ...(check ? { check } : {}), ...(behind ? { behind } : {}), ...(launched.lazy ? { lazy: launched.lazy } : {}) };
  return hello ? { kind, computer, hello, ...(check ? { check } : {}), ...(behind ? { behind } : {}), ...agent } : "it gave no hello";
}
