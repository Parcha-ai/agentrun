import { cancelled, withFolderRelease, releaseMode, standingKey } from "./release-folder.js";
import { hasLost, noteLost } from "./lost-computers.js";
import { watchMount } from "./mount-watch.js";
import { agentKey } from "./paths.js";
import { cantMountWords } from "./run-places.js";
import { commandResultKey } from "../store/command-keys.js";
import { carriedCommands, lostCommands, clearReasons, LEASE, noteReason, runningCommands, sendPending, watchKeptCommands, type Commands } from "./command-watch.js";
import { heldFolderStore } from "./held-files.js";
// The run's computer at its claim, the one call both runner specs make (the adapter loop's and the CLI's): the agent's
// computer setting, resolved in the server's mode against the computer module's kind registry (resolveComputer), started
// for this run under this claim (labels agentrun.run and agentrun.epoch, the run's folder mounted only where the provider
// mounts it), with a hold and its live view when it is a desktop or a phone, and released once at the run's end. The hold
// goes back to the spec (`held`), whose adapter loop journals it and applies the owner's take-over and hand-back rows to it
// (runner/computer-journal.ts); the live view (computer-live.ts openClaimView) drives the same hold. Where the setting
// asks for it (computer.record), the screen is recorded too (computer-record.ts), until the release or a park. A computer that cannot
// be had is refused in words with code computer_unavailable; kind none, or no setting where the server's default is none,
// is no computer.
//
// A run's own computer does not outlive its claim: a later claim (a runner lost, a crash, a server's stop) makes a new
// one. A park is one exception: the claim that parks keeps a desktop, a phone or a sandbox it has for KEEP_MS
// (`park`, computer-kept.ts), its live view closed saying what the run waits for and that the computer is kept
// (ParkedEnd), and the claim that resumes within that time attaches it again (`reattach`): the same machine, never said
// to be replaced. A claim its runner lost while the runner goes on is the other: it leaves such a computer running in
// this process for LEFT_MS (`leave`, computer-left.ts), and the same runner's next claim of the run, under the same
// incarnation, attaches it again the same way, with what runs on it; any other claim makes a new one, the left one
// deleted as an earlier claim's. The claim that makes one tells its kind (`onMade`), which the run's journal records.
// When a later claim's replaces an earlier claim's (`replaced`: one this claim let go of, or one the run's
// journal says an earlier claim made, hadComputer), the ready line says so (and that the kept one's time had passed,
// `lapsed`), and the run's tools and model are told (run-tools.ts, the adapter loop's computer note). A kept one only
// the runner that kept it can reach again (a Docker container, a machine that dials that runner: computer-kept.ts
// pinnedOf) names that runner and its incarnation on its row (`ClaimLaunch.holder`), and the store's claim rule lets no
// other runner claim the run while that runner is live and the keep lasts; one taken after it is gone and not reached
// here is said to be lost with it (`lost`), and one taken while it is there but not claiming, and not reached here, is
// given back for it to end and said so (`elsewhere`).
//
// A sandbox the claim made can be lost mid-run (its vendor deleted it, or no longer has it): the call that finds it lost
// fails, saying so and that it was not run again (code gone, computer-lost.ts lostInCallWords), and is never sent to the
// new one; the next call of the run's tools starts a new one in its place under this claim (lostAware), its folder
// mounted again (Mode 2: a new mount credential, the lost one's removed), said on the run's timeline, up to `recreates`
// times a claim; the loss after that ends the run, code computer_unavailable. A provider error that is not a loss (a 5xx,
// a timeout) starts nothing. A desktop, a phone, a paired computer and the agent's own are never started again so.
//
// A sandbox starts at the run's first tool call that uses it, not at the claim (lazyLaunch): a run whose model never
// calls it rents none. Its first call made inside one of the run's tool calls makes it, as lostAware starts a new one
// in place of a lost one (one start however many calls ask); its starting and ready lines land inside that call, its
// folder is held in it then (a synced folder pushed in, an Archil mount minted), and a start that fails ends the run in
// the words and code a claim's failed start has. A call outside a tool call (the run's end, an owner's computer channel)
// starts nothing and answers that there is no computer yet. Until it is made, the run's end and a park let nothing go
// and keep nothing. It starts at the claim, as every other kind does, where something needs it then: the run's hold or
// a checkout (`startNow`), programs to check in it (computer.needs), the agent's own (persistent), a paired computer,
// the server's own launch (--faux), or a computer an earlier claim kept at the park.
//
// A provider is made with its keys (the server's environment's, else the store's sealed keys, through the composer's
// keyOf: computer-deps.ts), by the names the registry declares, through serve's own
// map of key names to options (computer-keys.ts providerOptions); a provider that keeps sessions with no labels of their
// own (the phone's) is given the store's computer ledger. Nothing here knows a vendor: the registry, the providers' create
// and a test's stand-ins are passed in.
//
// A paired computer (a person's own, attached-computers.ts) is one more provider of the registry for the claim, by its
// id: claimed through the hub of the server's process (the computer package's attachedProvider), or through a runner's
// relay hub once the server moved the box's socket there (dial-relay.ts), released by ending the run's hold, never made
// or deleted.
//
// A persistent setting (the agent's own computer, agent-computer.ts) is made once under the agent's owner (this server's
// id and the agent's), found again by its owner at each later claim and attached under the new claim, and detached, not
// deleted, at the run's end. A run that finds it held by another run still going is refused, naming that run.
import { denial, type ComputerPolicy, type SandboxReport } from "../sandbox-policy.js";
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isObject } from "../validate.js";
import { takeChoice } from "../computer-availability.js";
import { WORKSPACE } from "@parcha/agentrun-computer";
import type { ArchilForce, ArchilTakeOver, AttachContext, AttachedComputer, BrowserComputerProvider, BrowserSpec, CallerImage, CapacityChoice, CdpTarget, ComputerClient, ComputerConnection, ComputerError, ComputerInfo, ComputerOwner, ComputerProvider, ComputerRef, ComputerSpec, CreateContext, Undeleted, DaemonMethod, DaemonMethods, HelloResult, ImageSpec, MountKind, MountReadBack, PortOpen, Result, ScreenWatch, ScreenWatchHandlers, WatchOptions } from "@parcha/agentrun-computer";
import { accountOf, dropPin, keepStartedImage, type PinnedImage, pinImage, pinnedImage } from "../image-builds.js";
import { archilSync, BOX_DEV_IMAGE, boxDevImageRef, boxImageRef, PROVIDERS, EPOCH_LABEL, epochOf, gpuStartingImage, isBrowserProvider, OWNER_LABEL, ownerFilter, ownerOf, releaseOlder, releaseUnheld, requestEnded, RUN_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL, runLabels } from "@parcha/agentrun-computer";
import { type RecordInput, type Recording, type RecordWatch, startRecording } from "../computer-record.js";
import { computerOfPlace, type ComputerSetting as RevisionComputer, type PlaceView } from "../computer-setting.js";
import { KEY_TABLE, type KeyTable, type ProviderSettings, providerOptions, settingOptions } from "../computer-keys.js";
import { capacityEndMessage, createRefusal, NO_SCREEN_LEFT_WORDS, NO_SCREEN_WORDS, type PassingRefusal, passingRefusal, startRefusedEnd, startRefusedEndMessage, unreachedEndMessage } from "../computer-capacity.js";
import { backLookAgainWords, CONNECTION_BACK, connectionCutWords, connectionLostWords, cutInCallWords, FILES_MAY_MISS, FOLDER_UNREAD_WORDS, MOUNT_LOST_WORDS, FOREIGN_MOUNTED_WORDS, FOREIGN_STAYS_WORDS, FOREIGN_WORDS, gaveUpWords, keptWords, LOST_ONE_STAYS_LONG_WORDS, LOST_ONE_STAYS_WORDS, LOST_ONE_UNSAVED_LONG_WORDS, LOST_ONE_UNSAVED_WORDS, LOST_RECREATES, lostBeforeCallWords, lostEnd, lostInCallWords, lostRecreatedWords, noneInPlaceWords, noNewOneWords, OLDER_UNSAVED_WORDS, OLDER_WAITS_WORDS, olderWaitsEnd, RESTARTED_WORDS, UNASKED_LOSS_WORDS, UNSAVED_MOUNTED_WORDS, UNSAVED_STAYS_WORDS, waitingWords, unansweredInCallWords } from "../computer-lost.js";
import { missingNeeds, needsNoSandboxWords, needsWords } from "../computer-needs.js";
import { answerRead, callConversation, callExecution, inToolCall, paidCallId, stopRun } from "../paid-calls.js";
import { archilBoxRegion, archilRegionsEnabled } from "../archil-settings.js";
import { withArchilKey } from "./archil-key.js";
import { cleanupProviderOptions, type JanitorDeps, keptMountRevoke } from "./computer-janitor.js";
import { getSealedKey } from "../server-keys.js";
import { type Claim, Fenced, type Store } from "../store/store.js";
import { type AgentComputerHold, agentComputerOf, type AgentComputerSize, agentComputerSize, holdAgentComputer, liveHolderOf, prepareAgentComputerForget, reconcileAgentComputer, serverIdOf } from "./agent-computer.js";
import { claimCutClient, tripwireHeld, TripwireRefused, type TripwireWatch, tripwireWatch } from "../computer-calls.js";
import { type AttachableComputer, type AttachCaller, MOUNT_AT, type MountCheck, type ReadBackOptions } from "./attach.js";
import { type EmbeddedGrants, grantedDevice, grantsEmbedded } from "./embedded-grant.js";
import { notOwnedWords, ownedFor, personOf } from "./owned-computers.js";
import { type AttachedComputers, namesPaired, pairedProvider, scopedPairedWords, withPaired } from "./attached-computers.js";
import { computerHold, type HeldComputer, heldHands } from "./computer-hold.js";
import { launchFields, launchResult } from "./claim-launch-result.js";
import type { Json } from "../validate.js";
import { endingDeletes, figuresOf, type IntervalWrites, intervalWrites, keptSize, stderrLog } from "./computer-intervals.js";
import { byProvider, noteStart, type StartNote } from "./provider-last-start.js";
import { bookOwed, type ComputeLedger, type ComputeMeter, computeMeter, type ComputeMeterOptions, keptTimeApart, teeMeter, unsized } from "../compute-cost.js";
import { type OwnedComputerRow, StoreLaunchMissing } from "../store/index.js";
import { readLaunchBody } from "../run-launch.js";
import { KEEP_FOR, SAVE_TIME, type KeepReasons, type SaveTime } from "../store/store.js";
import { rowOf, keptKeyOf, bounded, capKeepKeyOf, capKeepOf, deleteKept, dropUnsaved, endedOrRevoked, endKept, endsAtOnce, finishedKept, HANDOVER_KEEP_MS, heldElsewhere, KEEP_MS, keepKept, keepWithdrawn, type Kept, KEPT_DELETE_MS, KEPT_METHODS, keptBy, type KeptHolder, keptTaken, keptUnsaved, leftPaths, recordedDaemon, noteUnsaved, ownUntil, type ParkCause, type ParkedEnd, pinnedOf, readKept, restampKept, restoreKept, returningWords, SAVE_KEPT_MS, SAVE_STAMP_MS, savingKept, stillKept, TAKE_PAUSED_MS, takeHandedOver, takeKept, takenOver, UNSAVED_GPU_KEEP_MS, unsavedKeepKeyOf, unsavedKeepOver, unsavedSince, untakeKept, type Untold, waitingKept, wakingKept } from "./computer-kept.js";
import { expiryResult, keeperResult, type KeptResult, noKeptReason, provesReplacement, replacementOf, restoredResult } from "./kept-result.js";
import { type ProviderLedger, storeLedger } from "./computer-ledger.js";
import { type Left, leaveComputer, takeLeft } from "./computer-left.js";
import { NetworkRefused } from "../computer-network.js";
import { harnessOfBody } from "../harness.js";
import { type BrowserHolds, type ClaimBrowser, type ClaimSide, type ComputerSetting, type ComputerSettingKind, type ComputerSize, type KindCapabilities, type KindRegistry, type LaunchedComputer, type LazyStart, type ProviderEntry, providerKeys, pushUnanswered, registryHere, resolveComputer, mountsDisk, runShellOf, shellPlaceOf, vendorNetworkOnly, type ShellPlace, type UnheldOptions, type UnheldSession } from "./resolve-computer.js";
import { computerDenied } from "../tool-gate.js";
import { type RunToolSettings, withRunToolSettings } from "../run-tool-settings.js";
import { ClaimRelease, type Reservation } from "./claim-release.js";
import { loadToolSettings } from "../tool-plane.js";
import { computerDeniedWords, computerStillOffWords } from "../refusal-words.js";
import { LET_GO_ASK_MS } from "../runner/loop-contract.js";
import type { LazySandbox, RunComputer, RunHold } from "./run-tools.js";
import { logLine } from "../print.js";
import type { DialHandover } from "../dial-handover.js";
import { comeBack, dialedBack, type Ended, type Line, lineOf, LOST_STAYS, RECONNECT, type ReconnectBounds, type Renewed, type Tried, within } from "./computer-reconnect.js";
import type { CutCommand, LeftCommand, LeftEnd, RunnerClose } from "./open-commands.js";
import { earlierFolderKey, folderUnmade } from "./earlier-folder-row.js";
import { lostNote } from "../runner/final-sync.js";
import { packedFolder, type PackedFolder, PACK_UNREADABLE, packRecorded } from "./packed-folder.js";
import { claimHolds, releaseCopy, FINAL_SYNC_MAX_MS, type CopyLost, FINAL_SYNC_MS, fencedStore, folderSaveFailedLine, type FolderStore, type HeldFolder, type StoredFolder, storedFolder, finalSyncFailedLine, type LostCopy, lostOf, lostWithin, type ReleaseCopyBounds, type SyncHow } from "./synced-folder.js";
import { holdFolder } from "./shared-copy.js";
import { lostStarts } from "./lost-starts.js";
import { olderComputerKeyOf } from "../store/older-computer-key.js";
import { olderWait, waitsFor } from "./older-computer.js";
import { asOwnWords, downAnswered, isOwnWords, isProviderError, ownWords, providerError, type ProviderAt, providerErrorClass, providerErrorWords, providerFailed, type ProviderTell, redactedProviderText, reworded } from "./provider-error-words.js";
import { distanceLine, stepFrom, stepLine, stepMarks, stepNow } from "../step-marks.js";
import { redactSecrets } from "../redact/secrets.js";
import type { Workspace } from "./workspace.js";
import { BOX_ALLOW_ENV } from "../box-settings.js";
import { ownerTag, ownedVolumes, type VolumeOwner } from "../volume-owner.js";
import { initialRenewal, move, type RenewalEvent, superseded } from "./computer-renewal.js";
import { noNetworkRefusal, RUN_EGRESS_NONE, type RunEgress } from "../run-egress.js";
import type { ComputerAsk } from "../learning-judge.js";
import type { ExistingBounds } from "./existing-for-claim.js";

/** Whose claim a run's computer is made for: the run, the claim's epoch, the server whose run it is (its id, serverIdOf:
 *  a run id is a caller's, one run's within one server's store alone), and when the run's row was made (its started_at,
 *  the store's clock at its insert), which a run made again under a freed id (its agent deleted with it) never shares. */
export interface ClaimIdentity {
  readonly runId: string;
  readonly epoch: number;
  readonly server: string;
  readonly startedAt: number;
  /** Which sandbox this start is within the same claim after the first (0 or absent: the first). A later sandbox in
   *  one claim gets its own create request (`...#again-<n>`) so a provider that refuses a spent request id serves it;
   *  its labels stay the claim's own. */
  readonly again?: number;
}

/** What the claim knows of the run: its identity (ClaimIdentity), and where its computer setting is (the launch's own,
 *  else the revision's, else the launch's place, its v2 view). */
export interface ClaimLaunch extends ClaimIdentity {
  readonly packedFolder?: true;
  readonly commandSeconds?: number;
  /** The run's agent: the owner of its own computer where its setting is persistent (agent-computer.ts). */
  readonly agentId?: string;
  /** The claim itself, as the live view's registration fences on it (absent: its run and epoch). */
  readonly claim?: unknown;
  readonly revisionId?: string;
  /** The run's own denies (RunCreate tool_settings, run-launch.ts toolSettings), read over its revision's tool settings as
   *  its gate reads them (deniedKind). */
  readonly toolSettings?: RunToolSettings;
  readonly computer?: ComputerSetting;
  readonly place?: PlaceView;
  /** What the run's computer may reach, as its launch resolved it (run-launch.ts boxAllow): "none" or absent is no
   *  network, a list an allow-list. The computer's spec takes it. */
  readonly boxAllow?: readonly string[] | "none";
  /** The operator set that (run-launch.ts boxAllowSet), not the default. */
  readonly boxAllowSet?: true;
  /** The run's egress (run-launch.ts egress). "none": no computer but one with no network is made. "open" (a server
   *  token's start alone): the spec takes an open network in place of `boxAllow` where the provider makes one. */
  readonly egress?: RunEgress;
  /** The harness the run's launch names, where it says one and has an egress; absent, its revision's. */
  readonly harness?: string;
  /** The runner this claim runs in: its name and its process's presence incarnation (runner/presence.ts). A park that
   *  keeps a computer only this runner can reach again (computer-kept.ts pinnedOf) names both on its row, so the claim
   *  rule gives the run back to this runner while it is there. Absent: nothing kept is pinned. */
  readonly holder?: KeptHolder;
}

/** What of the run a computer's spec is made from, besides its kind and provider: what it may reach, and whether the
 *  operator set that; and what the provider declares it makes (its capabilities()): its networks and its longest
 *  lifetime. Absent, the spec asks as the run allows. */
export interface ComputerRun {
  /** The held start's stored lifetime cap, including a server default. */
  readonly holdSeconds?: number;
  readonly boxAllow?: readonly string[] | "none";
  readonly boxAllowSet?: true;
  readonly egress?: RunEgress;
  readonly networkRequired?: () => void;
  readonly networks?: readonly ("none" | "open" | "allow")[];
  readonly maxLifetimeMs?: number;
}

/** A provider module's create(), by provider id: its options from the saved keys, and the store's ledger for a provider
 *  that keeps one (the phone's `ledger` option); for a claim, what its run's computer may reach (`boxAllow`, the
 *  launch's box_allow), which no provider option carries. The computer package's providers, or a test's stand-in. */
export type ProviderMakers = Readonly<Partial<Record<string, (options: Readonly<Record<string, unknown>>, extras: ProviderExtras) => ComputerProvider | Promise<ComputerProvider>>>>;
/** What a provider is made with beside its options: the store's ledger, and the claim's box_allow when a claim makes it. */
export type ProviderExtras = { readonly ledger: ProviderLedger; readonly boxAllow?: readonly string[] | "none"; /** The claim that makes the provider, for a provider whose calls the server makes (phone-calls.ts): its run and epoch. */ readonly claim?: { readonly runId: string; readonly epoch: number } };

/** Why a live view ends: the computer was released, the run ended, or the run parked with its computer kept (ParkedEnd:
 *  why it parked, and until when it is kept). */
export type ViewEnd = "released" | "ended" | ParkedEnd;

/** A computer's live frames and input: its provider's watch on the computer's ref (ComputerProvider.watch). */
export type WatchOf = (handlers: ScreenWatchHandlers, options: WatchOptions) => Promise<Result<ScreenWatch>>;

/** The live view of a desktop or a phone, proxy-only, as its registration (computer-live.ts openClaimView, which the
 *  runner composes in) opens it at the claim: fenced on the claim, tagged with the computer's ref id, fed by the
 *  provider's watch, and held by the run's take-over hold. */
export type OpenComputerView = (args: {
  readonly store: unknown;
  readonly sealKey: Buffer | undefined;
  readonly claim: unknown;
  readonly kind: "desktop" | "phone";
  /** How the viewer's input is made into actions: a desktop's, or the phone's platform (its machine kind). */
  readonly input: "desktop" | "android" | "ios";
  readonly tag: string;
  /** The launched computer's watch, bound to its ref: the opener gives the handlers and the signal. */
  readonly watch: WatchOf;
  /** The run's hold (computer-hold.ts ComputerHold). */
  readonly hold: unknown;
  /** Whether the computer is gone now, its provider no longer having it (goneOf): asked when its watch ends gone. */
  readonly gone?: () => Promise<boolean>;
}) => Promise<{ readonly ok: true; readonly view: { close(why: ViewEnd): unknown } } | { readonly ok: false; readonly refused: "fenced" | "bad_tag" | "kind" | "failed"; readonly message: string }>;

export interface ComputerForClaimDeps {
  readonly embeddedGrant?: EmbeddedGrants;
  /** The run has the workspace's disk (run-launch.ts oneFileSystem "workspace"): this claim's computer mounts it itself,
   *  all of it or the agent's folder alone (run-workspace.ts RunWorkspace.wholeDisk). */
  readonly wholeDisk?: "whole" | "alone";
  /** The server's folder mode: 1, a folder of this machine; 2, Archil. */
  readonly mode: 1 | 2;
  /** Whether this server serves its owner alone (serves-others.ts), read only when a claim's end could name the
   *  operator's fix: a computer this server can't offer (computer-unoffered.ts). None: it serves others, and the fix
   *  goes to the runner's log alone. */
  readonly servesOwner?: () => Promise<boolean>;
  /** In Mode 2, the server's Archil region where it has no serverless exec (archil-settings.ts noExecRegionOf): a run
   *  with no computer that mounts its folder has no shell there (resolve-computer.ts shellPlaceOf). */
  readonly noExec: string | undefined;
  /** The computer module's kind registry (or --faux's). */
  readonly kinds: KindRegistry;
  /** The runner's own close, as the claim's running commands are ended by it (open-commands.ts). Absent: they are not. */
  readonly close?: RunnerClose;
  /** The server's seal key: absent, no key is opened, so a provider that needs one is refused in words. */
  readonly sealKey: Buffer | undefined;
  readonly providers: ProviderMakers;
  /** What a computer of `kind` is made with, besides its labels and its mount: image, lifetime, network (from `run`).
   *  `image`: the one the setting's configuration names, over the kind's default. No image: a provider that prepares
   *  its own (prepareImage), which the claim starts from. */
  readonly spec: (entry: ProviderEntry, kind: Exclude<ComputerSettingKind, "none">, run: ComputerRun, image?: string) => Omit<ComputerSpec, "labels" | "mount" | "image"> & { readonly image?: string };
  /** Whether a harness runs programs of its own on this server (harness-table.ts runsOwnPrograms), which a run with no
   *  network may not. Absent: every harness is taken to. */
  readonly ownPrograms?: (harness: string | undefined) => boolean;
  /** A provider key's value by its name, as the server reads it (key-meta.ts keyReader: the environment's, else the
   *  saved one). Absent: the saved one alone, opened with `sealKey`. */
  readonly keyOf?: (name: string) => Promise<string | undefined>;
  /** The map from key names to options: serve's own unless given (--faux's). */
  readonly keyTable?: KeyTable;
  readonly settings?: ProviderSettings;
  /** Whether a provider that binds a folder of this machine answers here now (Docker): the Mode 1 default asks it. */
  readonly answers?: (provider: string) => Promise<boolean>;
  /** Its daemon's answer (docker-daemon.ts), asked when a launch on such a provider fails (ClaimSide.daemon). */
  readonly daemon?: ClaimSide["daemon"];
  /** A launch of the server's own in place of the providers' (--faux's desktop), for the providers `launches` takes (by
   *  id; absent, every one): any other is made by its provider, as with no launch. Given the claim's run (`run`), as a
   *  provider's create is given it in its labels. */
  readonly launch?: (entry: ProviderEntry, spec: Parameters<ClaimSide["launch"]>[1] & { readonly run?: string }) => ReturnType<ClaimSide["launch"]>;
  readonly launches?: (provider: string) => boolean;
  /** The run's folder (mounted only where the provider mounts it) and the mount check attach runs. */
  readonly workspace: Workspace;
  readonly check: MountCheck;
  /** Removes the run's Archil mount credential (the Archil claim's revoke): called once the computer is released, and
   *  when a start fails after a mount was minted. Absent: nothing was minted (Mode 1). */
  readonly revokeMount?: () => Promise<void>;
  /** The Archil disk this claim's mount credential is on (the Archil claim's disk id), asked only at a park: written into
   *  the row of a computer kept holding the run's folder on Archil, so the janitor that ends the row removes the credential
   *  there with no run lookup (computer-kept.ts Kept.disk). A computer taken back keeps the disk its row named. Absent:
   *  nothing was minted (Mode 1). */
  readonly mountDisk?: () => string;
  readonly packDisk?: import("./archil-disk.js").ArchilDisk;
  /** Whether a client holds a folder of that disk now (the Archil claim's folderHeld), for the line a forced mount
   *  writes on the log. */
  readonly mountHeld?: (folder: string, signal?: AbortSignal) => Promise<boolean>;
  /** The mounted disk's account. Only the runner can open its key for the Archil provider. */
  readonly mountRegion?: string;
  readonly archilKey?: () => string;
  /** The runner's account configuration for a parked computer in a different region. */
  readonly archilCleanup?: () => Pick<JanitorDeps, "env" | "mountControl">;
  /** EXPERIMENTAL. A pane's folder on its workspace disk found held at the mount: the server's takeover of a dead box's
   *  hold (pane-folder.ts paneTakeOver), given to each create of the claim's sandbox. */
  readonly archilTakeOver?: ArchilTakeOver;
  /** The live view's registration for a desktop or a phone (proxy-only). Absent: no view is opened. */
  readonly openComputerView?: OpenComputerView;
  /** Where the agent's setting asks for a video of its computer's screen (computer.record): the run's
   *  recordings folder on this machine (paths.ts recordingsFolder) and where its lines on the run's timeline go
   *  (computer-record.ts startRecording; for tests, the program in ffmpeg's place and the bounds). The desktop or phone
   *  this claim attaches is recorded through a watch of its own, with or without a viewer, until its release, the run's
   *  end or its park; a browser's sessions each by the run's browser tool, through its ClaimBrowser's `record`. Absent:
   *  nothing is recorded. */
  readonly recordings?: Pick<RecordInput, "folder" | "say" | "keep" | "ffmpeg" | "limits">;
  /** Told once, before the claim waits on its computer's image (a provider that makes its own: Docker's recipe built on
   *  a host that lacks it, or a named image pulled); never when the host has it. The run's caller says it on the run's
   *  timeline. Absent: nothing is said. */
  readonly onImageWait?: ImageWait;
  readonly onSandbox?: SandboxReport;
  /** Told once a computer the claim made through its provider is connected, with what it says it is (its hello's OS,
   *  the OS's version and its architecture): the run's caller says it on the run's timeline. A browser session, made
   *  by the run's tool, is never told. Absent: nothing is said. */
  readonly onConnected?: (said: ComputerSaid) => void;
  /** Told once, as the claim asks its provider for a new computer (never for a browser, or an agent's own computer,
   *  whose claim says what became of it in onComputerNote): the run's caller says it on the run's timeline, which
   *  otherwise shows nothing while a phone boots. Absent: nothing is said. */
  readonly onStarting?: (said: Pick<ComputerSaid, "provider" | "kind">) => void;
  /** Why this machine cannot run a provider's computers, by its provider id (computers.ts hostCommandRefusals: the
   *  phone's adb not on PATH), in words that say how to fix it, or undefined: refused with code computer_unavailable
   *  before anything is rented. Absent: not asked. */
  readonly hostWhy?: (provider: string) => string | undefined;
  /** The paired computers (attached-computers.ts): each one more provider of `kinds` for this claim, claimed through the
   *  hub of this process. Absent: none is. */
  readonly attached?: AttachedComputers;
  /** Told what became of the agent's own computer at the claim (a persistent setting): made, attached from an earlier
   *  run, or made again because the one this server kept is gone; and when a sandbox the claim made was lost mid-run and
   *  a new one started in its place (computer-lost.ts lostRecreatedWords). The run's caller says it on the run's
   *  timeline. */
  readonly onComputerNote?: (words: string) => void;
  /** Told as the claim begins to wait for the pause of the run's kept computer to end (true), and as that wait is over,
   *  before the computer is sent anything (false). Meanwhile the claim holds nothing that is at work, so a runner that
   *  drains hands the run on (LoopDeps.heldForClients). Absent: nothing is told. */
  readonly onPauseWait?: (waiting: boolean) => void;
  /** Told since when (ms, its last answer) the claim's computer gives no sign of life while it is tried again, once that is
   *  SILENT_SAID_MS, and undefined once it answers, or another takes its place, or it is given up. Absent: nothing is told. */
  readonly onComputerSilent?: (since: number | undefined) => void;
  /** Told each time the claim's current sandbox is found lost, with serve's words for the loss (never the provider's).
   *  A caller whose calls come from outside the run's tool calls, where no new one is started in its place (lostAware), lets
   *  the claim go here and makes another: a Codex pane's sandbox (pane-loop.ts). Absent: nothing is told. */
  readonly onLost?: (words: string) => void;
  /** Ends the run's background commands when the sandbox is lost. */
  readonly onSandboxLost?: () => void;
  /** The most new sandboxes the claim starts in place of ones its provider lost mid-run (lostAware); the next loss past
   *  them ends the run, code computer_unavailable. Default LOST_RECREATES (2). */
  readonly recreates?: number;
  /** How a launch whose provider could not be reached is tried again (providerLaunch). Default LAUNCH_RETRY. A paired
   *  computer, the same one at every claim, is never tried again under another request. */
  readonly launchRetry?: LaunchRetry;
  /** How a new phone's screen is looked at before its start is done. Default: SCREEN_LOOK. */
  readonly screenLook?: ScreenLook;
  /** How long a sandbox whose connection died is waited for before it is given up (computer-reconnect.ts). Default
   *  RECONNECT. */
  readonly reconnect?: ReconnectBounds;
  /** This runner's part in handing a dialing computer from a runner that stops to the run's next one (dial-handover.ts).
   *  Absent: such a computer ends with its runner's stop. */
  readonly dialHandover?: DialHandover;
  /** A run whose folder's last save failed keeps its sandbox for its next message (AGENTRUN_KEEP_UNSAVED_FILES). Absent: it
   *  goes with the run's end. */
  readonly keepsUnsaved?: boolean;
  /** A test's seam: how far apart the looks at a shared mount are (mount-watch.ts MOUNT_LOOK_MS). */
  readonly mountLookMs?: number;
  /** How long the release waits for a last copy of a synced folder it makes itself, and how long the syncs behind a
   *  command answered early may stand still (`openStillMs`). Default releaseCopy's and earlyAnswers' (synced-folder.ts). */
  readonly releaseCopy?: ReleaseCopyBounds;
  /** Told of such a copy that did not land (synced-folder.ts CopyLost). Absent: the log line alone says it. */
  readonly onCopyLost?: CopyLost;
  /** The run's redactor, through which a save's answer names the entries of a synced folder it can't keep (synced-folder.ts
   *  unkeptWords). Absent: they are only counted. */
  readonly redact?: (text: string) => string;
  /** Stops the run for good in `words`, from any caller (paid-calls.ts stopRunWith over the run's ledger's pause): how a
   *  loss past `recreates` ends the run, whoever's call found it (the owner's computer channel too). Absent: the ledger
   *  of the tool call that found it (stopRun), and a loss found outside one stops nothing. */
  readonly stopRun?: (words: string) => Promise<void>;
  /** Hands the run back for a runner of another build (loop-contract.ts LoopDeps.passOn): told when a create is refused
   *  since the server serves another daemon than this runner's (code daemon_mismatch). True: the run is handed back, or
   *  ends for a stop sent before, and that create answers as one the claim's signal cut. Absent, or false: it is refused. */
  readonly passOn?: () => Promise<boolean>;
  /** Hands the run back to ask for its computer again after a wait (loop-contract.ts LoopDeps.waitForComputer): told when
   *  the start at the run's first call is refused for its provider's moment (computer-capacity.ts passingRefusal). True: the
   *  run is handed back, or ends for a stop sent before, and the call answers as one the claim's signal cut. */
  readonly waitForComputer?: () => Promise<boolean>;
  /** Told in place of onComputerNote, in its `words`, that a start was refused for its provider's moment, before the run is
   *  handed back or ended for it. `calls`: the run's tool calls that waited for it, none of which reached a computer. */
  readonly onRefused?: (words: string, reason: PassingRefusal, calls: readonly string[]) => Promise<void> | void;
  /** Whether the run was refused a computer and has had none since (computer-journal.ts refusedLast): a sandbox is then
   *  started at the claim, before any model is asked, never at its first call. Asked at a later claim only. */
  readonly refusedLast?: () => Promise<boolean>;
  /** Whether the run's journal says an earlier claim made the run a computer of its own (`onMade`, recorded by the
   *  adapter loop: computer-journal.ts hadComputer): asked at a later claim that makes a fresh one, before anything
   *  is rented (a sandbox made at the run's first call of it: at the claim), so a claim that finds no older computer of the run to let go (the earlier claim let its own go at its
   *  end: a server's stop, a park) still knows it replaces one. Absent: not asked. */
  readonly hadComputer?: () => Promise<boolean>;
  /** Told the kind of a computer of the run's own once the claim has it (made, or taken back from a park or a lost claim):
   *  the adapter loop records it in the run's journal (KINDS.computerMade), which is how a later claim knows the run had
   *  one (hadComputer). For a sandbox made at the run's first call of it, that is then, inside that call, which waits for
   *  it. Never told for the agent's own computer, a paired one, --faux's launch or a browser. Absent: not told. */
  readonly onMade?: (kind: MadeKind) => Promise<void> | void;
  /** The run needs its computer at the claim (a held run, whose owner calls it before the agent starts; a checkout made
   *  through it): a sandbox is started then, never at its first call. */
  readonly startNow?: true;
  /** False for a caller whose failed start is not handed back to be tried again (a pane): it fails as any refused start. */
  readonly waitsForOlder?: false;
  /** The run is a computer held with no agent (run-launch.ts hold.agent false, POST /v2/computers/held): its computer
   *  holds no run's folder, in either mode, on any provider (resolve-computer.ts resolveComputer noFolder), so nothing of
   *  this machine or the run's disk is mounted in it. */
  readonly noFolder?: true;
  /** Mode 1: the run's folder was on this machine before this claim (run-workspace.ts folderFound), so a new sandbox that
   *  binds it holds what the earlier one left there. Absent: not known, and nothing is said of the folder. */
  readonly folderFound?: true;
  /** Told when the claim attaches a computer an earlier claim kept at its park, whose run folder is mounted under that
   *  claim's Archil mount credential (Mode 2): the credential is this claim's to remove now (archil-claim.ts inherit),
   *  since this claim mints none. Absent: nothing was minted (Mode 1). */
  readonly inheritMount?: () => void;
  /** Told before a sandbox its provider lost is made again with the run's folder mounted: the new one mounts under a
   *  credential of its own, and the lost one's goes once it has (archil-claim.ts renew). Absent: revokeMount. */
  readonly renewMount?: () => void;
  /** Told before that new sandbox is asked for again under another request, the one before it having ended: its credential
   *  removed first (archil-claim.ts renewEnded). Rejects where it was not: no sandbox is asked for then. Absent: revokeMount. */
  readonly renewEndedMount?: () => Promise<void>;
  /** The waits between failed starts of it in a row (lost-starts.ts LOST_START_PAUSES_MS unless given). */
  readonly lostStartPausesMs?: readonly number[];
  /** Told once a new computer has the run's folder mounted (Mode 2): archil-claim.ts mounted. */
  readonly folderMounted?: () => void;
  /** The kind of the run's computer an earlier claim's deny turned off for the run (runner/computer-journal.ts
   *  computerTurnedOff): this claim starts none, says so, and ends at once the one a park kept, its mount with it.
   *  Absent: the computer is on. */
  readonly turnedOff?: string;
  /** The caller runs nothing where this claim gives it no computer (a pane's box, pane-loop.ts): no shell of its run
   *  goes elsewhere, so a deny turns its computer off under egress "none" too. */
  readonly commandsHereOnly?: true;
  /** Asks the server's host for a machine it made that a run needs and that does not run (existing-for-claim.ts). Absent:
   *  there is no host to ask. */
  readonly askComputer?: ComputerAsk;
  /** How long such a machine is waited for, and how often its answers are said. Default: existing-computer.ts's and
   *  existing-for-claim.ts's. */
  readonly existingBounds?: ExistingBounds;
  /** The clock a kept computer's time is read by (computer-kept.ts), and its computers' intervals are written on
   *  (computer-intervals.ts). Default Date.now. */
  readonly now?: () => number;
  /** Where a computer interval that could not be written is said (computer-intervals.ts). Default the runner's stderr. */
  readonly log?: (line: string) => void;
  /** The run's one ledger and the server's environment, for its computers' time (compute-cost.ts): each computer the
   *  claim makes or takes back is metered there, priced by the operator's per-resource settings, its next stretch held
   *  under the run's cap. Absent (a runner of its own with no ledger here), nothing is held or booked: its time is on the
   *  usage read alone. */
  /** `runner`: a ledger the runner keeps itself for a run in a process of its own (runner/runner-ledger.ts), metered
   *  beside `ledger` (the process's) by a meter of its own (compute-cost.ts teeMeter). */
  readonly compute?: { readonly ledger: ComputeLedger; readonly env: NodeJS.ProcessEnv; readonly every?: ComputeMeterOptions["every"]; readonly runner?: ComputeLedger };
  readonly signal?: AbortSignal;
}

/** The run's computer at its claim: what runTools takes, the person's hold on a desktop's or phone's ports, the hold
 *  itself with the computer's kind (`held`, what the adapter loop takes as AdapterRunSpec.computer: it commits the hold's
 *  changes to the run's journal and applies the person's take-over and hand-back to it), and its release (idempotent):
 *  the live view closed ("released" when the computer goes before the run's end, "ended" at the run's end), the
 *  owner's view let go, then the computer. */
export interface ClaimComputer {
  /** The run has the whole disk, and for this turn its computer mounts the agent's folder alone. */
  readonly alone?: true;
  readonly packed?: { missing: boolean };
  /** End every writer before a cancellation pack, unless this claim has no pack to make. */
  quietBeforePack?(): Promise<boolean>;
  copyAfterCommands?(): Promise<boolean | "abandoned" | { recovered: string }>;
  keepCommands?(told: readonly string[]): Promise<boolean>;
  readonly carriedCommands?: () => Promise<{ expired: string[]; told: string[] }>;
  readonly missed?: { commands: string[]; words: string }[];
  /** Commands of the run's that still ran in a kept computer this claim ended without waiting for them, by key: its
   *  computer mounted the disk the other way than this turn's may (ComputerForClaimDeps.wholeDisk). */
  readonly cutCommands?: readonly string[];
  readonly computer?: RunComputer;
  /** The agent's computer was not started: every tool it serves the run is set to deny (tool-gate.ts computerDenied), or
   *  an earlier claim's deny turned it off for the run (ComputerForClaimDeps.turnedOff). The run goes on without it, and
   *  its kind's skill is not named to the model. */
  readonly off?: true;
  readonly hold?: RunHold;
  readonly held?: HeldComputer;
  /** The computer is a new one that replaced an earlier claim's (Replaced): nothing on that one comes with it. Absent: the
   *  run's first, or the agent's own or a paired computer, which are the same computer at every claim. A sandbox made at
   *  the run's first call of it says so where the run had one before (its journal says an earlier claim made one, or this
   *  claim let an older claim's machine go): known at the claim, so the model is told before that call. */
  readonly replaced?: Replaced;
  /** This claim started the computer (a vendor's launch, or --faux's), so nothing has run in it but what the claim runs:
   *  never one an earlier claim kept at its park and this claim took back, the agent's own (a persistent setting, even
   *  made new: every run of the agent shares it) or a paired computer. Only such a computer gets a checkout with the
   *  server's GitHub token (pr-checkout.ts checkoutWhereNoExec). */
  readonly fresh?: true;
  /** The computer outlives the run: a person's paired computer or the agent's own (a persistent setting), never deleted
   *  when the run ends, so the model is never told it is (computerFilesNote). */
  readonly outlives?: true;
  /** The computer is a person's own, paired with this server: nothing of it goes to another computer (offload). */
  readonly paired?: true;
  /** Where the run's sandbox, desktop or phone reaches, where that is less than the internet (its spec's network,
   *  computer-deps.ts networkOf): "none", nowhere; a list, those hosts alone. The model is told so once
   *  (computerReachNote). Absent: an open network, a paired computer (a person's own, whose network is theirs), a
   *  browser, or a computer --faux's launch made. */
  readonly reach?: Reach;
  /** The kind of computer a park of this claim keeps (`park`): a desktop, a phone or a sandbox the claim made through its
   *  provider, or took back from an earlier claim's park. A sandbox made at the run's first call of it is kept only once
   *  made: before, its park keeps nothing (keepRow answers false). Absent: a park lets the computer go as the run's end
   *  does. */
  readonly keeps?: KeptKind;
  /** The computer's size as its row in the store has it now (computer-size.ts sizeEnv's shape), asked as each command
   *  starts; null while no computer is made or its row says none. Absent where this claim makes none through a
   *  provider. */
  size?(): Promise<Json | null>;
  /** Books the time of every computer this claim holds up to now on the run's ledger, its holds let go, its meter
   *  stopped (compute-cost.ts): run before the run's end or park is written (the spec's lifecycle's settle,
   *  runner/final-sync.ts), so the end's cost holds it; at the run's end, after its project capture. Absent where
   *  nothing is metered. */
  settle?(): Promise<void>;
  /** The run is ending (its settle comes after its project capture): the meter's stretches stop, so none is held again
   *  and a refused one never pauses the run; the settle books the time since the last booking (ComputeMeter.ending).
   *  Absent where nothing is metered, as `settle` is. */
  ending?(): void;
  /** Ends the commands the run's calls have running in this computer, and sees them ended, as the runner that holds the
   *  claim closes (open-commands.ts): asked before the folder's final sync, and again by the park. What became of each, in
   *  5 s at most, once a claim; nothing where the runner isn't closing, or the claim is lost. Absent: a claim with no
   *  computer of its own that runs any. */
  endCommands?(): Promise<readonly CutCommand[]>;
  /** What became of the commands an earlier claim's runner did not see end (open-commands.ts OpenCommands.look): one still
   *  running in this computer is ended. Asked once, before the run's model is told of their calls. Absent as `endCommands`. */
  lookAtLeft?(left: readonly LeftCommand[]): Promise<readonly LeftEnd[]>;
  /** Strict durable folder sync for project checkpoints; distinct from metering settlement. */
  syncProject?(signal?: AbortSignal): Promise<void>;
  /** A synced folder's final sync (`provider`: the computer's), made once before the run's end or park is written (the
   *  spec's beforeRelease, runner/final-sync.ts), under the live claim: what it wrote after that claim was lost is refused
   *  by the fence, as any write. Its answer; undefined when the claim's computer was let go already (nothing to sync).
   *  The release after it makes none. Absent: the claim's computer holds no synced folder. `copy`: the folder's delta
   *  landed now, the computer still in use and the final sync still to come (made before a job's end is kept for the
   *  run's look-back, from when readers serve the run as ended); undefined as for `sync`. `copyLeft`: its caller stopped waiting for
   *  `copy`, or for the final sync, so nothing that syncs waits behind it any longer. `open`: answers once no command
   *  answered early has its end or its sync open (synced-folder.ts earlyAnswers), at once without one. `moves`: how often either got
   *  further so far, so a copy still working is told from one that stands still. `lostAtKeep`: why the copy
   *  `keepRow` made for the park did not land, when that is why it answered false; undefined when it landed, or when
   *  something else kept nothing (the final sync's own failure among them, said already). `computer`: the id of the
   *  computer that holds the folder, so the claim that takes it back can take back a note that it did not land.
   *  `keepUnsaved`: asked at the run's end where that final sync failed, before the end is written: every program in the
   *  computer is ended, and the computer kept KEEP_MS for the run's next message, which takes it back and saves the
   *  folder (`parkUnsaved`). True when it is; false, said on the log with why, and it goes with the run's end.
   *  `mounted`: the folder is mounted in the computer, not copied out of it. `lostMount`: the last computer
   *  that lost that mount under this claim, even after the replacement saved its own changes. */
  readonly finalSync?: { readonly provider: string; lostMount?(): Promise<{ id: string; replaced: boolean } | undefined>; readonly mounted?: true; sync(how?: SyncHow): Promise<Result<void> | undefined>; copy(): Promise<Result<void> | undefined>; copyLeft?(): void; open?(): Promise<void>; moves?(): number | Promise<number>; lostAtKeep(): Promise<LostCopy | undefined>; computer?(): Promise<string | undefined>; keepUnsaved?(): Promise<boolean> };
  /** The id of the kept computer this claim took back, its synced folder pulled whole at the claim's start: a note that a
   *  copy out of that computer did not land holds no longer (runner/final-sync.ts landedNote). */
  readonly savedWhole?: string;
  /** The id of the kept computer this claim took back for the files the run's last save left, its folder saved while the
   *  turn goes on in it (an Archil mount's by its last save at the run's end): that note holds until a final sync out of the same computer lands (runner/final-sync.ts). */
  readonly savedBeside?: string;
  /** Opens `port` of the claim's computer through its provider's own tunnel (ComputerProvider.port): its URL and how the
   *  provider guards it. Only a desktop, a phone or a sandbox this claim made or took back through its provider opens one;
   *  a sandbox not made yet, or one whose provider opens no port, is refused unsupported in words. Absent: the claim's
   *  computer is none a provider made here (none, a browser, a paired computer, --faux's), and opens none. The port
   *  closes with the computer. */
  port?(port: number, signal?: AbortSignal): Promise<Result<PortOpen>>;
  /** `beforeLetGo`: as park's, for a caller that ran that step already, where the computer may not be kept. */
  release(why?: ViewEnd, beforeLetGo?: BeforeLetGo): Promise<void>;
  /** The claim's release at the run's park, for `cause`: a computer it `keeps` is kept for KEEP_MS (computer-kept.ts),
   *  its live view closed with the park's cause and the keep's time (ParkedEnd) and its hold ended, but the machine left
   *  running and its mount credential left in place, and true is answered; any other is released as `release` does, once
   *  `beforeLetGo` is done, and false. A synced folder's delta lands first: one that does not keeps nothing, and the park
   *  throws as `release` does. A shutdown's (`shutdown`) keeps it for another runner's claim, so one only this runner
   *  reaches (pinnedOf) is released as `release` does, and one whose last sync failed or has not answered is kept: that
   *  claim pulls its folder whole. `cut` ends the shutdown park's wait for the folder. Idempotent with `release`. */
  park?(cause: ParkCause, beforeLetGo?: BeforeLetGo, cut?: AbortSignal): Promise<boolean>;
  /** The claim's release at the run's end where `finalSync.keepUnsaved` kept its computer: true, and nothing goes but the
   *  claim's hold on it. False where it kept none: nothing is done, and `release` is still to come. */
  parkUnsaved?(): Promise<boolean>;
  /** The claim's release at a claim its runner lost while it goes on claiming (LoopDeps.claimLost): a computer it `keeps`
   *  is left running for LEFT_MS for the same runner's next claim of the run (computer-left.ts), its live view and hold
   *  ended, its connection closed and its meter stopped, but the machine and its mount credential left as they are, and
   *  true is answered; with no runner named on the claim (ClaimLaunch.holder), it is released as `release` does, once
   *  `beforeLetGo` is done, and false. One no claim takes back is deleted at LEFT_MS, its interval ended and its
   *  credential removed. Idempotent with `release`. */
  leave?(beforeLetGo?: BeforeLetGo): Promise<boolean>;
  /** The park's keep written ahead of the park, before the run's timeline says it (adapter-loop.ts keepAtPark): the
   *  folder's delta landed, then the row (computer-kept.ts keepKept), once; true when the park will keep the computer.
   *  False: the park keeps nothing (nothing to keep, a delta that did not land, no clock read, another runner's row still
   *  there, a write that failed), and nothing should say it is kept. The park uses this row; a `release` with no park
   *  after it takes the row off. Absent: the park writes the row itself. `deadline`: kept no later than this, on this
   *  host's clock (`now`: a fal delivery's park, its own end); absent, KEEP_MS from the stamp, and never longer. */
  keepRow?(deadline?: number): Promise<boolean>;
}

/** What a park or a leave that keeps nothing runs while the computer still answers, before it is let go: the run's
 *  tools' end and checkout removal (spec-holds.ts; a `release` given one already ran it), which reject past
 *  BEFORE_LET_GO_MS (loop-contract.ts), or a little before the close's releaseBy, so the folder's last save, the delete
 *  and the booking still have their time. It answers what it found of the computer (LetGoFound), and a rejection of its
 *  own holds that as `found`. Not run where another release is letting the computer go already, nor where the run's next
 *  claim has it. */
export type BeforeLetGo = () => Promise<LetGoFound | void>;

/** What that step found of the computer, for the sign of life its release asks it for to book its time (silentFor).
 *  `silent`: a call of the step, or of the run's end before it, ran out of its own time or found its connection gone, so
 *  none is asked for and, unless it answered within the last FRESH_MS, its time is booked to its last answer. `askMs`: in
 *  a close, how long at most that sign of life is waited for. */
export type LetGoFound = { readonly silent?: boolean; readonly askMs?: number };

/** Where a computer reaches, where that is less than the internet: "none", nowhere; a list, those hosts alone. */
export type Reach = "none" | { readonly allow: readonly string[] };

/** Where a computer made with `network` reaches (Reach): none for an open network, or none named. */
const reachOf = (network: ComputerSpec["network"] | undefined): Reach | undefined =>
  network === "none" ? "none" : typeof network === "object" && network !== null ? { allow: [...network.allow] } : undefined;

/** The kinds of computer a claim makes the run fresh. */
export type MadeKind = "desktop" | "sandbox" | "phone";
/** The kinds of computer a park keeps. */
export type KeptKind = Kept["kind"];

/** A computer the claim made fresh in place of an earlier claim's: its kind, and `folder`, how it holds the run's folder,
 *  where the folder is known to outlive the earlier one (folderAfter): bound or mounted, it is the same folder; synced, it
 *  is the folder as it was last saved. `found`: the folder is bound from this machine and was found here
 *  (Mode 1), so it may be older than work done on another machine since. `lapsed`: the earlier one was kept at a park, and its time
 *  (KEEP_MS) passed before this claim. `lost`: the earlier one was kept at a park pinned to another runner (or another
 *  process of this runner's name), that runner was gone by this claim, and this claim could not reach it. `elsewhere`:
 *  the same, but that runner was still there (refusing claims, or its word late), so this claim gave the row back for
 *  that runner to end the machine (restoreKept). `refused`: the earlier one was kept at a park, and its provider refused
 *  to attach it again (a Docker computer made before its egress bridge, or bound from another runner's home); the
 *  provider's words went to the runner's log alone. `unsaved`: the earlier one was still being paused as this one took
 *  the run's mounted folder, so what it had not saved is lost; all it had saved is there. */
export type Replaced = { readonly kind: MadeKind; readonly folder?: MountKind; readonly found?: true; readonly lapsed?: true; readonly lost?: true; readonly elsewhere?: true; readonly refused?: true; readonly unsaved?: true };

/** Said on the run's timeline where a computer started in place of a lost one took the folder from one still being
 *  paused: a first one says it as it is ready (Replaced.unsaved). */
const MOUNT_UNSAVED = "The run folder is as it was last saved; the newest changes made on the computer before may be missing.";

/** What hears of a mount of the run's folder by force: a line on the log, and `unsaved` where an older computer of the
 *  run was still being paused, whose unsaved changes the force leaves out. */
const forcedMount = (deps: Pick<ComputerForClaimDeps, "mountHeld" | "log">, runId: string, provider: string, unsaved: () => void): ArchilForce => ({
  ...(deps.mountHeld ? { held: deps.mountHeld } : {}),
  told: ({ pausing, released, held, mounted }) => {
    (deps.log ?? stderrLog)(logLine("archil_forced_mount", { run: runId, provider, held: held === undefined ? "unknown" : held ? "yes" : "no", pausing: pausing.map((ref) => ref.name).join(",") || "none", released: released.map((ref) => ref.name).join(",") || "none", mounted: mounted ? "yes" : "no" }));
    if (mounted && pausing.length > 0) unsaved();
  },
});

/** A computer that cannot be had, with the code the run fails with and the server's words. */
const unavailable = (words: string): Error => Object.assign(new Error(words), { code: "computer_unavailable" });

/** A claim resumes a cut turn when its `from` is running and its `attempt` is past 1, or when `attempt` is absent.
 *  A follow-up on an ended run starts a fresh turn (`attempt` 1) with `from` running, so it is not a resume. */
const resumedClaim = (launch: ClaimLaunch): boolean => {
  const claim = launch.claim as { from?: unknown; attempt?: unknown } | undefined;
  return claim?.from === "running" && (typeof claim.attempt !== "number" || claim.attempt > 1);
};

/** The workspace of the claim's run (null: none), as Runs.workspace reads it: the run's own, else its agent's. A held
 *  computer (POST /computers/held) is a run of one agent every held computer of its kind and provider shares, in no
 *  workspace, and its claim carries that agent as every claim does (adapter-run-spec.ts runRow.agentId): its run's own
 *  workspace, the one its start was made in, is what says whose it is. A store with no runs reads the agent's alone.
 *  Undefined when the store has no such run, or no such agent. */
async function claimWorkspaceOf(launch: ClaimLaunch, store: Pick<Store, "agents"> & { readonly runs?: Pick<Store["runs"], "workspace"> }): Promise<string | null | undefined> {
  if (store.runs) return store.runs.workspace(launch.runId);
  return launch.agentId === undefined ? undefined : store.agents.workspace(launch.agentId);
}

/** The owner of the run's named volumes: its run's workspace (claimWorkspaceOf: its own, else its agent's), null for
 *  none. A held computer's is the workspace its start was made in, whose volume row the held routes keyed
 *  (computers-held.ts ownerNow), never its shared agent's. A run or an agent the store no longer has is refused: whose
 *  volumes they are can't be told, and none is mounted as anyone's. */
export async function volumeOwnerOf(launch: ClaimLaunch, store: Pick<Store, "agents"> & { readonly runs?: Pick<Store["runs"], "workspace"> }): Promise<VolumeOwner> {
  const workspace = await claimWorkspaceOf(launch, store);
  if (workspace !== undefined) return workspace;
  throw unavailable(launch.agentId === undefined
    ? `This computer names volumes, and its run ${launch.runId} can't be read here, so whose they are can't be told: none is mounted.`
    : `This agent's computer names volumes, and its agent ${launch.agentId} is gone, so whose they are can't be told: none is mounted.`);
}
/** The claim was lost (its live view's registration was fenced): the run's process holds it no more. */
const claimLost = (words: string): Error => Object.assign(new Error(words), { code: "claim_lost" });
/** What a call of a sandbox not made yet answers outside a tool call (the run's end, an owner's computer call): it starts
 *  nothing (lostAware). */
export const NO_COMPUTER_YET = "there is no computer yet: the run's sandbox starts at its first tool call that uses it";
const noop = async (): Promise<void> => {};

/** A claim's create request: <server>:<run's start>:<run>#<epoch>, so a retry of the claim's create finds the computer
 *  it made. Each claim takes the run's next epoch, so two claims of one run never share a request, and so never a
 *  computer's name: a dial machine's token and hub socket go by that name.
 *  A provider finds a create's computer by that name across its whole vendor account, so the server's id and the run's
 *  start are in it too: another server's run of the same id, or a run made again under a freed id, never has this
 *  request, and so is never handed this claim's computer. An identity without both is a caller's mistake: it throws. */
export const claimRequestId = (claim: ClaimIdentity): string => {
  if (typeof claim.server !== "string" || !/^[0-9a-f]{12}$/.test(claim.server)) throw new TypeError(`a claim's server must be this server's id (12 hex digits), not ${JSON.stringify(claim.server)}`);
  if (!Number.isSafeInteger(claim.startedAt) || claim.startedAt < 0) throw new TypeError(`a claim's startedAt must be its run's start in whole milliseconds, not ${JSON.stringify(claim.startedAt)}`);
  const base = `${claim.server}:${claim.startedAt}:${claim.runId}#${claim.epoch}`;
  if (claim.again === undefined || claim.again === 0) return base;
  if (!Number.isSafeInteger(claim.again) || claim.again < 0) throw new TypeError(`a claim's again must be a non-negative integer, not ${JSON.stringify(claim.again)}`);
  return `${base}#again-${claim.again}`;
};

/** The create request of the claim's `times`th sandbox made after a loss: the claim's own, then the count, then how many
 *  made for it before had ended, where any had. */
export const lostRequestId = (claim: ClaimIdentity, times: number, ended = 0) => `${claimRequestId(claim)}#lost-${times}${ended === 0 ? "" : `.${ended}`}`;

/** The labels of a computer of this claim: its run's, its epoch's (`epoch`, the claim's unless given: a computer kept or
 *  left by an earlier one), its server's and its run's start (runLabels). */
const claimLabels = (claim: ClaimIdentity, epoch = claim.epoch) => runLabels(claim.runId, epoch, claim.server, claim.startedAt);

/** A kept machine (its provider's `id`) a claim gave back, and what marks its row ended once it is gone. */
type KeptGone = { readonly id: string; readonly gone: () => Promise<void> };

/** `provider` that calls `kept.gone` once its delete of the kept machine answers it gone: ok, or not_found or gone (its
 *  vendor ended it already). A gone that throws is the store's: the row stays ending, for the janitor. */
function keptDeletes(provider: ComputerProvider, kept: KeptGone): ComputerProvider {
  return new Proxy(provider, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key !== "release") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: Parameters<ComputerProvider["release"]>) => {
        const released = await target.release(...args);
        const [ref, how] = args;
        if (ref.id === kept.id && how === "delete" && (released.ok || released.error.code === "not_found" || released.error.code === "gone")) await kept.gone().catch(() => undefined);
        return released;
      };
    },
  });
}

/** `provider` whose release of a computer (an older claim's, releaseOlderClaims) first asks the store whether `claim` still
 *  holds its run (claimHolds): one the run moved past throws Fenced and lets nothing go. A later claim may drive that
 *  computer by then: one it took back from a keep still carries the keeping claim's epoch label, below this claim's. */
function fencedReleases(provider: ComputerProvider, claim: ClaimIdentity, runs: Pick<Store["runs"], "get">): ComputerProvider {
  const holds = claimHolds((runId) => runs.get(runId), claim);
  return new Proxy(provider, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (key !== "release") return typeof value === "function" ? value.bind(target) : value;
      return async (...args: Parameters<ComputerProvider["release"]>) => {
        if (!(await holds())) throw new Fenced(claim.runId, claim.epoch);
        return target.release(...args);
      };
    },
  });
}

/** The run's computers of a lower claim epoch released (the janitor's releaseOlder: one claim's computer at a time), its
 *  failure thrown in its words; the ones it deleted, each an earlier claim's computer its runner never let go (a runner
 *  lost, a crash). A run's first claim is epoch 1 (a queued run is epoch 0; each claim and release moves it up one): no
 *  claim came before it to leave a computer, so the provider is not asked (its list is a vendor round trip before the
 *  create). Only the computers of this server's run of this start (its server and start labels, `claim.server` and
 *  `claim.startedAt`) are: another server's run of the same id is never touched, and nor is an earlier run of the id on
 *  this server (its run removed and made again), whose computer a failed delete left at any epoch, which neither fences
 *  this claim nor is released by it: the computer janitor ends it at its deadline (computer-janitor.ts). A browser's
 *  sessions carry both labels as every computer of the claim does (claimLabels), and are held to them alike. */
async function releaseOlderClaims(given: ComputerProvider, claim: ClaimIdentity, signal: AbortSignal | undefined, ending?: { readonly entry: string; readonly writes: IntervalWrites; readonly keptGone?: KeptGone; readonly retry?: LaunchRetry; readonly log?: (line: string) => void; /** Told which could not be deleted, before the failure is thrown. */ readonly undeleted?: (left: readonly Undeleted[], entry: string) => void; /** Told where one is still being paused. */ readonly pausing?: () => void }, runs?: Pick<Store["runs"], "get">): Promise<readonly ComputerRef[]> {
  if (claim.epoch <= 1) return [];
  // Each release asks the store first, where it is given: never one by a claim the run moved past (fencedReleases).
  const provider = runs ? fencedReleases(given, claim, runs) : given;
  // Each delete that answers ok ends its interval as it answers (computer-intervals.ts endingDeletes), so one deleted
  // before another failed, or before the call was cut, keeps its end; one detached or not let go is left open.
  const releasing = ending ? endingDeletes(provider, ending.entry, ending.writes) : provider;
  const labels = { [RUN_SERVER_LABEL]: claim.server, [RUN_START_LABEL]: String(claim.startedAt) };
  const letting = ending?.keptGone ? keptDeletes(releasing, ending.keptGone) : releasing;
  const older = await releaseOlder(letting, claim.runId, claim.epoch, { labels, leaveParking: true, leaveStarting: true, ...(signal ? { signal } : {}) });
  if (!older.ok) {
    if (older.error.undeleted) ending?.undeleted?.(older.error.undeleted, ending.entry);
    const why = failed(older.error);
    if (!older.error.undeleted?.some((one) => one.left)) throw why;
    (ending?.log ?? stderrLog)(`run ${claim.runId}: ${redactedProviderText(why)}`);
    throw ownWords(OLDER_UNSAVED_WORDS);
  }
  for (const ref of older.value.parking ?? []) stderrLog(`run ${claim.runId}'s computer ${ref.name} is still being paused, so this claim goes on without it and leaves it for the janitor`);
  if (older.value.parking?.length) ending?.pausing?.();
  // One still starting whose delete was refused holds nothing up. It may never have run, or be a kept one being woken with
  // the run's files in it, which a later claim may take back: so it is asked again beside this claim's work only through
  // the same releases as the first time, each fenced by the claim. With no run row to ask, it is left as it is.
  const log = ending?.log ?? stderrLog;
  const entry = ending?.entry ?? provider.id;
  for (const ref of older.value.starting ?? []) {
    if (runs) void letGoStarting(letting, ref, { runId: claim.runId, entry, pauseMs: ending?.retry?.clearPauseMs ?? CLEAR_PAUSE_MS, forMs: ending?.retry?.letGoMs ?? LET_GO_MS, log });
    else log(computerLeft(claim.runId, entry, ref, 0, "refused"));
  }
  return older.value.released;
}

/** The agent's computer setting: the launch's, else its revision's (computer, else place), else the launch's place. The
 *  run's end reads it the same way (run-end-computers.ts). */
export async function settingOf(launch: Pick<ClaimLaunch, "computer" | "revisionId" | "place">, store: Pick<Store, "agents">): Promise<ComputerSetting | undefined> {
  if (launch.computer) return launch.computer;
  const body = launch.revisionId ? ((await store.agents.revision(launch.revisionId))?.body as { computer?: RevisionComputer; place?: PlaceView } | undefined) : undefined;
  if (body?.computer) return body.computer;
  if (body?.place) return computerOfPlace(body.place);
  return launch.place ? computerOfPlace(launch.place) : undefined;
}

/** The kind of the claim's computer `setting` when every tool it serves the run is set to deny (tool-gate.ts
 *  computerDenied): the revision's grants and tool settings (with the run's own denies over them) over the server's, as
 *  the run's gate reads them. `shell`: where
 *  the run's shell would be with it. An embedded device requires a readable grant before acquisition. */
export async function deniedKind(launch: ClaimLaunch, setting: ComputerSetting, store: Pick<Store, "agents"> & { readonly settings?: Store["settings"] }, shell: ShellPlace): Promise<string | undefined> {
  const unavailable = setting.kind === "embedded" ? setting.kind : undefined;
  if (setting.kind === "none" || !store.settings || !launch.revisionId) return unavailable;
  const revision = await store.agents.revision(launch.revisionId);
  if (!revision || revision.kind !== "agentic") return unavailable;
  const server = await loadToolSettings({ settings: store.settings }).catch(() => undefined);
  if (!server || server.unreadable) return unavailable;
  const toolSettings = withRunToolSettings((revision.body as { toolSettings?: unknown }).toolSettings, launch.toolSettings);
  return computerDenied({ kind: revision.kind, body: { ...(revision.body as object), ...(toolSettings !== undefined ? { toolSettings } : {}), computer: setting } }, shell, server);
}

/** A phone's platform: what the phone says it is, else its provider's phone configuration's machine kind; android when
 *  neither says ios. */
function phonePlatform(machine: string | undefined, entry: ProviderEntry | undefined): "android" | "ios" {
  const said = machine ?? entry?.capabilities.find((one) => one.kind === "android" || one.kind === "ios")?.kind;
  return said === "ios" ? "ios" : "android";
}

/** Told once, before the claim waits on its computer's image being built or pulled; never when the host has it. */
export type ImageWait = (making: "build" | "pull", tag: string) => void;
/** What a computer the claim made says it is, once it is connected: the provider's name in words, the agent's setting
 *  kind, and its hello's own facts (its OS, the OS's version where it says one, its architecture). */
export type ComputerSaid = {
  readonly provider: string;
  readonly kind: Exclude<ComputerSettingKind, "none">;
  readonly hello: Pick<HelloResult, "os" | "osVersion" | "arch">;
  /** It replaced an earlier claim's computer (ClaimComputer.replaced). */
  readonly replaced?: Replaced;
  /** It is the computer an earlier claim kept at the run's park, attached again as it was. */
  readonly kept?: true;
};
/** The image `provider` made ready, when its descriptor declares it prepares its image (`entry.prepareImage`): its
 *  prepareImage(), its recipe built when the engine lacks it or its image by name pulled, answering the tag to start
 *  from; undefined for any other provider, which starts from its spec's image. A provider whose descriptor declares it
 *  and that has none breaks the contract, in words. A failure is the provider's words. `onWait`: told once if the claim
 *  waits on a build or a pull. */
async function readyImage(entry: ProviderEntry, provider: ComputerProvider, signal: AbortSignal | undefined, onWait: ImageWait | undefined): Promise<string | undefined> {
  if (!entry.prepareImage) return undefined;
  if (provider.prepareImage === undefined) throw ownWords(`${entry.label}'s descriptor says it prepares its image, but its provider has no prepareImage()`);
  const ready = await provider.prepareImage({ ...(signal ? { signal } : {}), ...(onWait ? { onWait } : {}) });
  if (!ready.ok) throw failed(ready.error);
  return ready.value;
}

/** The provider's watch of a computer's screen on `ref` (ComputerProvider.watch), where it has one. */
const watchOf = (provider: ComputerProvider, ref: { readonly id: string; readonly name: string }): WatchOf | undefined =>
  typeof provider.watch === "function" ? (handlers, options) => provider.watch!(ref, handlers, options) : undefined;

/** Whether the computer `id` is gone now: its provider's listing under `labels` (the run's, or its owner's for the
 *  agent's own) no longer shows it, deleted under the run (by the vendor's own API, say) or going. The listing is the
 *  janitor's read: it starts nothing and leaves out a machine on its way out. A listing that failed is not gone. A
 *  desktop listed stopped is still there. A phone is never stopped and kept (a phone provider has no stop), so one
 *  listed stopped is ending (the phone harness lists a closing or errored session so) and counts as gone. */
const goneOf = (provider: ComputerProvider, id: string, labels: Record<string, string>, kind: "desktop" | "phone") => async (): Promise<boolean> => {
  const listed = await provider.list(labels);
  return listed.ok && !listed.value.some((info) => info.ref.id === id && (kind === "desktop" || info.state === "running"));
};

/** The browser computer `ref`'s CDP target now: the provider's connect (its signed URL, and what it is dialled with), its
 *  words and code when the session has ended. The connection itself is let go once read. */
async function cdpTargetOf(provider: ComputerProvider, ref: { readonly id: string; readonly name: string }): Promise<CdpTarget> {
  const connected = await provider.connect(ref);
  if (!connected.ok) throw Object.assign(new Error(connected.error.message), { code: connected.error.code });
  const { cdp } = connected.value;
  await connected.value.close().catch(() => undefined);
  if (!cdp?.url) throw new Error(`the ${provider.id} computer ${ref.id} gave no CDP connection`);
  return cdp;
}

/** The label a browser session's computer carries its browser tool's tag in. */
const SESSION_TAG = "agentrun.session";
/** A label value of letters, digits and `_.:-` alone, as every provider takes one. */
const labelValue = (value: string) => value.replace(/[^A-Za-z0-9_.:-]+/g, "_").slice(0, 63);
/** A provider failure as an error with the provider's words and code, marked as the provider's (providerError). */
const failed = providerError;

export type BrowserRecovery = {
  readonly sweptOlder?: ReadonlyMap<string, string>;
  readonly savedUsage?: ReadonlySet<string>;
  readonly savedTags?: ReadonlySet<string>;
};

/** Snapshot the runner's inventory before reconciliation removes released rows. Only
 *  usage can consult these ids. They never become open or closing sessions. */
export async function savedBrowserUsage(store: Partial<Pick<Store, "readJournal">> | undefined, run: Pick<ClaimIdentity, "runId" | "epoch">, provider: ComputerProvider): Promise<ReadonlySet<string> | undefined> {
  if (!store?.readJournal || run.epoch <= 1 || !isBrowserProvider(provider) || !provider.sessionUsage) return;
  const journal = store.readJournal(run.runId);
  try {
    const doc = await journal.findDocument({ kind: "browser.inventory", scope: { kind: "session" } }, "current", BACKGROUND_CONTEXT);
    const rows = doc && (await journal.document(doc.id, "current", BACKGROUND_CONTEXT))?.value?.rows;
    if (!isObject(rows)) return;
    const ids = new Set<string>();
    for (const [tag, row] of Object.entries(rows)) {
      if (isObject(row) && row.tag === tag && row.provider === provider.id && typeof row.resourceId === "string" && row.resourceId) ids.add(row.resourceId);
    }
    return ids;
  } finally {
    await journal.close(BACKGROUND_CONTEXT);
  }
}

/** A browser computer's provider as the run's browser tool opens its sessions through it (ClaimBrowser): nothing is made
 *  at the claim. A session's computer is made at the tool's call, under the run's labels (`spec`'s) and the tool's tag,
 *  with the session's own options (spec.browser) where the provider declares them (capabilities().browser); its release
 *  lets go of every one the tool left open. A session of a provider whose sessions end on idle time alone is deleted at
 *  its hard end (open's `endS`, the browser's session timeout), never at the idle time the vendor is asked. The claim's
 *  browser (the agent's computer) and the tool plane's vendor's (browser-computer.ts planeBrowser) are each one of these. */
export function claimBrowser(provider: ComputerProvider, spec: ComputerSpec, serverId?: string, note?: StartNote, { sweptOlder, savedUsage, savedTags }: BrowserRecovery = {}): { readonly browser: ClaimBrowser; release(): Promise<void> } {
  // A run's browser: the claim's spec always carries its lifetime (computerSpecOf); an agent's computer (owner) has none.
  const lifetime = spec.lifetimeMs;
  if (lifetime === undefined) throw new TypeError("a run's browser needs lifetimeMs: the claim's spec carries none");
  // A provider of kind browser that declares no session features is opened as one that ends its sessions on a wall clock
  // and takes no option but a viewport.
  const capabilities = provider.capabilities();
  const features = capabilities.browser ?? { timeout: "wall-clock" as const };
  const kept = isBrowserProvider(provider) ? provider.downloads : undefined;
  const open = new Set<string>();
  // Stop interactive use before sending a delete. Custody still needs to confirm the
  // vendor stopped and may need to retry, even after a successful delete request.
  const closing = new Set<string>();
  let closed = false;
  const unavailable = () => failed({ code: "not_found", message: "no session of this run has that id" });
  const live = (id: string) => !closed && !closing.has(id) && !sweptOlder?.has(id);
  // A provider whose sessions end on idle time alone (features.timeout "inactivity": Kernel's) sets them no wall clock: a
  // holder of a session's CDP URL that keeps connecting keeps it, and its bill, alive past any lifetime. Each one the
  // claim makes is deleted here at its hard end (the browser's session timeout, open's `endS`), as a wall-clock vendor
  // ends its own at that lifetime; the timer holds no process open.
  const ends = new Map<string, ReturnType<typeof setTimeout>>();
  const ended = (id: string) => {
    clearTimeout(ends.get(id));
    ends.delete(id);
  };
  const release = async (id: string) => {
    closing.add(id);
    const released = await provider.release({ id, name: id }, "delete");
    if (!released.ok) throw failed(released.error);
    open.delete(id);
    ended(id);
  };
  const valueOf = async <T>(result: Promise<Result<T>>): Promise<T> => {
    const answered = await result;
    if (!answered.ok) throw failed(answered.error);
    return answered.value;
  };
  // When the vendor's listing said each session a find listed was made (madeAt): a session a release by its tag ended beside
  // the one it was for is charged from then.
  const made = new Map<string, string>();
  // The tag labels of the sessions this claim is opening now, how many opens each: a let-go never releases one whose
  // create is still in flight (releaseUnheld), which its create answers.
  const creating = new Map<string, number>();
  // Outside a run, a create can succeed without returning its id. Remember the
  // attempted tag even when the reply is lost. A restart has the saved tags instead.
  const unclaimedTags = new Set<string>();
  // The run and claim epoch its sessions are made under, with its server and its run's start: what a let-go releases the
  // unheld ones of (releaseUnheld), never another server's run of the id or an earlier run of the id on this server.
  const run = spec.labels?.[RUN_LABEL];
  const epoch = spec.labels ? epochOf(spec.labels) : undefined;
  const createLabels = run !== undefined && epoch?.ok && capabilities.lifetime === "vendor"
    ? { ...spec.labels, ...runLabels(run, epoch.value, serverId) }
    : spec.labels;
  const whose: Record<string, string> = {};
  for (const key of [RUN_SERVER_LABEL, RUN_START_LABEL]) {
    const value = createLabels?.[key];
    if (value !== undefined) whose[key] = value;
  }
  // A resumed session must carry the entire assignment, including this claim's epoch.
  // Treat the provider's filters as a hint and check its returned labels locally.
  const listedFor = async (tag?: string, signal?: AbortSignal) => {
    if (closed) return [];
    if (run === undefined) {
      if (!tag || (!unclaimedTags.has(tag) && !savedTags?.has(tag))) return [];
    } else if (!run || !epoch?.ok) return [];
    const labels = { ...createLabels, ...(tag === undefined ? {} : { [SESSION_TAG]: labelValue(tag) }) };
    const listed = await valueOf(provider.list(labels, { signal }));
    return listed.filter((one) => {
      if (closed || sweptOlder?.has(one.ref.id)) return false;
      if (run === undefined && [RUN_LABEL, EPOCH_LABEL, RUN_SERVER_LABEL, RUN_START_LABEL].some((key) => one.labels?.[key] !== undefined)) return false;
      return Object.entries(labels).every(([key, value]) => one.labels?.[key] === value);
    });
  };
  const assigned = async (id: string, signal?: AbortSignal) => {
    if (typeof id !== "string" || !id || !live(id)) return false;
    if (open.has(id)) return true;
    if (!(await listedFor(undefined, signal)).some((one) => one.ref.id === id) || !live(id)) return false;
    open.add(id);
    return true;
  };
  const withSession = async <T>(id: string, read: () => Promise<T>): Promise<T> => {
    if (!(await assigned(id)) || !live(id)) throw unavailable();
    const result = await read();
    if (!live(id)) throw unavailable();
    return result;
  };
  const unheld = run !== undefined && epoch?.ok
    ? {
        async releaseUnheld(holds: () => BrowserHolds | Promise<BrowserHolds>, { signal, releasing, released }: UnheldOptions = {}) {
          if (closed) throw unavailable();
          // Read once, at the first computer of the run and epoch the list gave (after the list).
          let read: Promise<{ ids: ReadonlySet<string>; tags: Set<string> }> | undefined;
          const held = () => (read ??= Promise.resolve(holds()).then((got) => ({ ids: got.ids, tags: new Set([...got.tags].map(labelValue)) })));
          const left: string[] = [];
          const session = (one: { ref: { id: string }; labels: Record<string, string>; createdAt?: Date }): UnheldSession => ({ id: one.ref.id, tag: one.labels[SESSION_TAG] ?? null, createdAt: one.createdAt?.toISOString() ?? null });
          const swept = await valueOf(
            releaseUnheld(
              provider,
              run,
              epoch.value,
              async (info) => {
                if (Object.entries(whose).some(([key, value]) => info.labels[key] !== value)) return true;
                const tag = info.labels[SESSION_TAG] ?? "";
                if (creating.has(tag)) {
                  left.push(info.ref.id);
                  return true;
                }
                const { ids, tags } = await held();
                return ids.has(info.ref.id) || tags.has(tag);
              },
              {
                labels: whose,
                ...(signal ? { signal } : {}),
                async releasing(one) {
                  await releasing?.(session(one));
                  closing.add(one.ref.id);
                  open.add(one.ref.id);
                },
                async released(one) {
                  open.delete(one.ref.id);
                  ended(one.ref.id);
                  await released?.(session(one));
                },
              },
            ),
          );
          return {
            released: swept.released.map(session),
            failed: swept.failed.map((one) => `${one.ref.id}: ${one.problem}`),
            creating: left,
          };
        },
      }
    : {};
  return {
    browser: {
      ...unheld,
      ...(sweptOlder?.size ? { sweptOlder } : {}),
      provider: provider.id,
      maxLifetimeS: Math.floor(lifetime / 1000),
      features: structuredClone(features),
      async open(tag, lifetimeS, browser?: BrowserSpec, signal?: AbortSignal, endS?: number) {
        if (closed) throw unavailable();
        const lifetimeMs = Math.min(lifetime, Math.max(1, Math.round(lifetimeS)) * 1000);
        // An idle-ended session's hard end: the one asked (the session timeout), never past the claim's longest.
        const endMs = endS === undefined || !Number.isFinite(endS) ? lifetimeMs : Math.min(lifetime, Math.max(1, Math.round(endS)) * 1000);
        const label = labelValue(tag);
        if (run === undefined) unclaimedTags.add(tag);
        creating.set(label, (creating.get(label) ?? 0) + 1);
        // Each open is its own request: a session closed and opened again under one tag is a new one. Each is a start of the
        // provider's, kept as its last start where the claim gave a note (provider-last-start.ts); one this open's or the
        // claim's signal cut is no start of the provider's.
        const cut = signal && note?.signal ? AbortSignal.any([signal, note.signal]) : (signal ?? note?.signal);
        const opened = await noteStart(
          (async () => {
            const created = await byProvider(() => provider.create({ ...spec, lifetimeMs, labels: { ...createLabels, [SESSION_TAG]: label }, ...(browser ? { browser } : {}) }, { requestId: randomUUID(), ...(signal ? { signal } : {}) }));
            if (!created.ok) throw failed(created.error);
            return created.value;
          })(),
          note && { ...note, ...(cut ? { signal: cut } : {}) },
        ).finally(() => {
          const left = (creating.get(label) ?? 1) - 1;
          if (left > 0) creating.set(label, left);
          else creating.delete(label);
        });
        const id = opened.id;
        if (!live(id)) {
          await release(id);
          throw unavailable();
        }
        open.add(id);
        if (features.timeout === "inactivity" && !ends.has(id)) {
          const end = setTimeout(() => void release(id).catch(() => undefined), endMs);
          end.unref?.();
          ends.set(id, end);
        }
        return id;
      },
      async find(tag, signal) {
        // Release retries look up by tag too. A closing id can be found for cleanup,
        // but withSession never returns its address or downloads.
        const own = await listedFor(tag, signal);
        if (closed) return [];
        for (const one of own) {
          open.add(one.ref.id);
          if (one.createdAt instanceof Date) made.set(one.ref.id, one.createdAt.toISOString());
        }
        return own.map((one) => one.ref.id);
      },
      madeAt: (id) => made.get(id) ?? null,
      async running(id, signal) {
        if ((!closing.has(id) && !(await assigned(id, signal))) || closed) return false;
        const found = await provider.attach({ id }, signal ? { signal } : {});
        if (found.ok) return !closed;
        if (found.error.code === "not_found" || found.error.code === "gone") {
          open.delete(id);
          ended(id);
          closing.add(id);
          return false;
        }
        throw failed(found.error);
      },
      cdp: (id) => withSession(id, () => cdpTargetOf(provider, { id, name: id })),
      async close(id) {
        if ((closing.has(id) || await assigned(id)) && !closed) await release(id);
      },
      ...(isBrowserProvider(provider) && typeof provider.sessionUsage === "function"
        ? {
            // Billing reads the provider's final usage after deletion. This grants no browser access.
            async usage(id: string, signal?: AbortSignal) {
              if (!savedUsage?.has(id) && !sweptOlder?.has(id) && !closing.has(id) && !(await assigned(id, signal))) return undefined;
              return valueOf((provider as Required<Pick<BrowserComputerProvider, "sessionUsage">>).sessionUsage({ id, name: id }, signal ? { signal } : {}));
            },
          }
        : {}),
      ...(kept && features.downloads
        ? {
            downloads: {
              list: (id: string) => withSession(id, () => valueOf(kept.list({ id, name: id }))),
              read: (id: string, name: string, maxBytes: number) => withSession(id, () => valueOf(kept.read({ id, name: id }, name, maxBytes))),
            },
          }
        : {}),
    },
    async release() {
      closed = true;
      for (const id of [...open]) await release(id).catch(() => undefined);
      for (const id of [...ends.keys()]) ended(id);
    },
  };
}

/** A run's computer of `provider` the claim holds, connected: its groups from its hello, its read-back the provider's
 *  own, its connection's `close` (a park keeps the machine), and its release, which deletes it. */
type EndInterval = (confirm?: () => void) => Promise<void>;
type ProviderComputer = LaunchedComputer & { readonly line: Omit<Line, "client" | "close">; readonly lost?: () => boolean; readonly untold?: () => readonly Untold[]; readonly keep?: (nextHasIt?: true) => void; release: EndInterval; readonly client: ComputerClient; readBack(options?: ReadBackOptions): Promise<Result<MountReadBack>>; machine: string; hello: ComputerSaid["hello"]; watch?: WatchOf; ref: { readonly id: string; readonly name: string }; stands?(signal?: AbortSignal): Promise<ComputerError | undefined>; close(): Promise<void> };

/** What the next claim is handed with a computer this one keeps: who is still to be told of a loss before it. */
const stillUntold = ({ untold }: ProviderComputer): Pick<Kept, "untold"> => {
  const left = untold?.() ?? [];
  return left.length === 0 ? {} : { untold: left };
};

/** The computer `ref` just made, whose connect failed, let go (its interval ended once its delete answered ok): whether
 *  that delete answered ok (`released`), and its tripwire's refusal (`refused`). With a tripwire (`tripwire`, watched since
 *  its create answered), it is let go once that settled, as a release is: one that failed, before or while the connect was
 *  out, deleted the computer under it, so the connect's gone is its refusal (TripwireRefused, the run stopped in its
 *  words already), never a provider not reached. */
async function unconnectedLetGo(provider: ComputerProvider, ref: ComputerRef, ended: () => Promise<void>, tripwire: TripwireWatch | undefined): Promise<{ readonly released: boolean; readonly refused: TripwireRefused | undefined }> {
  const failure = await tripwire?.settled;
  const released = await provider.release(ref, "delete").catch(() => undefined);
  if (released?.ok) await ended();
  return { released: released?.ok === true, refused: failure ? new TripwireRefused(failure.message) : undefined };
}

/** Why a connect to the computer `ref` just made failed (`error`), as its start throws it, once `ref` is let go
 *  (unconnectedLetGo): its tripwire's refusal where that failed, else the connect's own failure. */
async function connectFailed(provider: ComputerProvider, ref: ComputerRef, ended: () => Promise<void>, error: ComputerError, tripwire: TripwireWatch | undefined): Promise<Error> {
  const { refused } = await unconnectedLetGo(provider, ref, ended, tripwire);
  return refused ?? failed(error);
}

/** How a new phone's screen is looked at before its start is done (screenShown): each look's bound, and the pause before
 *  the second, for a phone that still starts. */
export type ScreenLook = { readonly withinMs: number; readonly pauseMs: number };
export const SCREEN_LOOK: ScreenLook = { withinMs: 15_000, pauseMs: 5_000 };
/** The connection to the new phone `ref`, once a look at its screen brought a picture; undefined when two did not. No app
 *  opens on such a phone. The picture is dropped unread. A failed look may have cut the connection (`first`), so the
 *  second has one of its own. A phone a run uses already is never looked at. */
async function screenShown(provider: ComputerProvider, ref: ComputerRef, first: ComputerConnection, look: ScreenLook, signal: AbortSignal | undefined): Promise<ComputerConnection | undefined> {
  const shows = async ({ client }: ComputerConnection): Promise<boolean> => {
    const bound = AbortSignal.timeout(look.withinMs);
    const shot = await client.call("screen.shot", { region: [0, 0, 16, 16] }, { signal: signal ? AbortSignal.any([signal, bound]) : bound });
    // denied: a window on it forbids pictures (daemon-android Shots), so the screen itself answers.
    return shot.ok ? shot.value.size > 0 : shot.error.code === "denied";
  };
  if (await shows(first)) return first;
  await first.close().catch(() => undefined);
  await launchPause(look.pauseMs, signal);
  if (signal?.aborted) return undefined;
  const second = await provider.connect(ref);
  if (!second.ok) return undefined;
  if (await shows(second.value)) return second.value;
  await second.value.close().catch(() => undefined);
  return undefined;
}

/** How many times a phone let go is asked after until its vendor says it is gone, a pause apart. */
const GONE_ASKS = 6;

/** Whether the vendor says that `ref`, let go, is gone: asked every `pauseMs`, a few times at most and only while another
 *  try could still begin (`roomMs`). A vendor that doesn't say, a read that fails to the end, or a stop is false. */
async function vendorGone(provider: ComputerProvider, ref: ComputerRef, pauseMs: number, roomMs: (wait: number) => number, signal: AbortSignal | undefined): Promise<boolean> {
  if (provider.gone === undefined) return false;
  for (let asked = 1; ; asked++) {
    if (signal?.aborted || roomMs(0) < 0) return false;
    const bound = AbortSignal.timeout(Math.max(1, Math.min(pauseMs * 2, roomMs(0))));
    const answer = await provider.gone(ref, { signal: signal ? AbortSignal.any([signal, bound]) : bound }).catch(() => undefined);
    if (answer?.ok && answer.value) return true;
    if (asked === GONE_ASKS || roomMs(pauseMs) < 0) return false;
    await launchPause(pauseMs, signal);
  }
}

/** The run's computer `ref` of `provider`, connected (`connection`), as the claim holds it (ProviderComputer). `ended`:
 *  told once its delete answered ok (its interval's end, computer-intervals.ts). `tripwire`: its create's (network
 *  none's), watched since the create answered (computer-calls.ts tripwireWatch), before the connect, so one that fails
 *  under the connect still stops the run in its words; it holds each answer until it settles (tripwireHeld), and its
 *  release waits for it. `attaches`: the claim's marks of each read of its machine (AttachMarks). `ahead`: the provider's
 *  read of it its create began (CreatedComputer.attached): `stands` waits for it, before anything is put in the computer,
 *  and answers why it failed; the set-up's read-back after it is answered from it, once, and every other reads again. */
function providerComputer(provider: ComputerProvider, ref: { readonly id: string; readonly name: string }, connection: ComputerConnection, ended?: EndInterval, tripwire?: TripwireWatch, attaches?: AttachMarks, ahead?: Promise<Result<AttachedComputer>>): ProviderComputer {
  const { hello } = connection;
  const line = lineOf(provider, ref, connection);
  const client = tripwire ? tripwireHeld(line.client, tripwire) : line.client;
  const watch = watchOf(provider, ref);
  const { close } = line;
  /** One read of the machine by its provider, marked as `caller`'s (`begun`: its create's, waited for). */
  const read = async (caller: AttachCaller | undefined, signal: AbortSignal | undefined, begun?: Promise<Result<AttachedComputer>>): Promise<Result<AttachedComputer>> => {
    const said = attaches?.(caller);
    let attached = await begun;
    // Cut with its create's own time while the claim goes on: read again, as if none had begun.
    if (attached === undefined || (!attached.ok && attached.error.code === "aborted" && signal?.aborted !== true)) attached = await provider.attach({ id: ref.id }, signal ? { signal } : {});
    said?.(attached.ok ? attached.value.spec : undefined);
    return attached;
  };
  /** What `stands` read, for the set-up's read-back alone. */
  let stood: Result<AttachedComputer> | undefined;
  return {
    id: ref.id,
    ref,
    groups: hello.groups,
    // What the machine says it is (a phone's android or ios): its live view's input platform.
    machine: hello.kind,
    hello,
    line,
    client,
    async readBack(options: ReadBackOptions = {}): Promise<Result<MountReadBack>> {
      const before = options.caller === "setup" ? stood : undefined;
      stood = undefined;
      const attached = before ?? (await read(options.caller, options.signal));
      if (!attached.ok) return attached;
      if (attached.value.spec.mount) line.readAs(attached.value.spec.mount);
      return attached.value.spec.mount ? { ok: true, value: attached.value.spec.mount } : { ok: false, error: { code: "not_found", message: "nothing is mounted in this computer" } };
    },
    ...(ahead
      ? {
          async stands(signal?: AbortSignal): Promise<ComputerError | undefined> {
            stood = await read("setup", signal, ahead);
            if (!stood.ok) return stood.error;
            return stood.value.spec.mount ? undefined : { code: "not_found", message: "nothing is mounted in this computer" };
          },
        }
      : {}),
    // The provider's watch of the screen (provider.watch), which feeds the run's proxied live view.
    ...(watch ? { watch } : {}),
    close,
    async release(confirm?: () => void) {
      // Let go once its tripwire ended: a delete under its probe would fail it, and end the run in its words.
      await tripwire?.settled;
      await close();
      const released = await provider.release(ref, "delete");
      if (!released.ok) throw failed(released.error);
      await ended?.(confirm);
    },
  };
}

/** Why a computer made with no network opens no port (portOf), on every provider: a port's answers would leave a computer
 *  that reaches nowhere, which is what its network setting promised. */
export const NO_NETWORK_PORT_WORDS =
  `This computer was made with no network (its network is none: this server's ${BOX_ALLOW_ENV} is none, or its provider makes no other), so it opens no port: a port would carry its programs' answers out of a computer that reaches nowhere. To open one, start the computer on a server whose ${BOX_ALLOW_ENV} is a host list, or unset for the default list, on a provider that makes a network.`;

/** Port `port` of the computer `keeps` holds, through its provider's tunnel (ClaimComputer.port): refused unsupported in
 *  words while there is none yet (a sandbox made at the run's first call of it, not made) and for a provider that opens
 *  no port; refused denied, before its provider is asked, for a computer made with no network (`reach` none). */
async function portOf(keeps: { readonly provider: ComputerProvider; readonly entry: string; readonly computer: { readonly ref: ComputerRef } } | undefined, reach: Reach | undefined, port: number, signal?: AbortSignal, report?: SandboxReport): Promise<Result<PortOpen>> {
  if (!keeps) return { ok: false, error: { code: "unsupported", message: "The run's sandbox is not made yet: it starts at the run's first call of it, and its ports open once it is." } };
  if (reach === "none") {
    report?.(denial("network_disabled"));
    return { ok: false, error: { code: "denied", message: NO_NETWORK_PORT_WORDS } };
  }
  if (typeof keeps.provider.port !== "function") return { ok: false, error: { code: "unsupported", message: `A computer of ${keeps.entry} opens no port: the provider has no tunnel this server uses (computers_providers shows ports: null for it).` } };
  return keeps.provider.port(keeps.computer.ref, port, signal ? { signal } : {});
}

type NetworkRead = { network: ComputerInfo["network"]; deadline?: Date };

/** A claim's marks of each read of its machine by its provider (provider.attach under a read-back, step-marks.ts
 *  computer.provider_attach): one begun takes the claim's next ordinal, and is said with it and its caller (AttachCaller,
 *  none where its caller named none) once the provider answered. */
type AttachMarks = (caller: AttachCaller | undefined) => (read?: NetworkRead) => void;

function networkMode(network: ComputerInfo["network"]): ComputerPolicy["enforced"] {
  if (network === "none" || network === "open") return network;
  return network && typeof network === "object" && "allow" in network && Array.isArray(network.allow) ? "allow" : "unknown";
}

/** Run `runId`'s AttachMarks on `log`, numbered from 1. */
function attachMarks(runId: string, log: (line: string) => void): AttachMarks {
  const mark = stepMarks(runId, log);
  let ordinal = 0;
  return (caller) => {
    const at = stepNow();
    const fields = { ordinal: (ordinal += 1), ...(caller ? { caller } : {}) };
    return () => mark("computer.provider_attach", at, fields);
  };
}

/** How a launch whose provider could not be reached is tried again (providerLaunch): the pause before each new try (one
 *  try more for each), the budget of the whole launch from the first try's start (`totalMs`), which cuts a later try's
 *  create where it runs past it, how much of that budget must be left, after the pause, for a new try to begin
 *  (`leastMs`), and the pause between two deletes of what a failed try left (`clearPauseMs`, default 5 s).
 *  `secondAfterMs`: how long a run's first sandbox may take to start, from its create's send, before it is given up and one
 *  second is made beside it (absent: never); `letGoMs`: how long the delete of the one given up is asked again (default
 *  LET_GO_MS). */
export type LaunchRetry = { readonly pausesMs: readonly number[]; readonly leastMs: number; readonly totalMs: number; readonly clearPauseMs?: number; readonly secondAfterMs?: number; readonly letGoMs?: number };

/** The pause between two deletes of what a failed try left, while the launch's budget has room (providerLaunch). */
const CLEAR_PAUSE_MS = 5_000;

/** How long a run's first sandbox may take to start, from its create's send, before a second is made (LaunchRetry.secondAfterMs). */
const SECOND_AFTER_MS = 60_000;

/** How long the delete of a sandbox given up before it started is asked again (letGoStarting). */
const LET_GO_MS = 600_000;

/** The line of a computer still starting whose delete was refused for as long as it was asked. */
const computerLeft = (runId: string, entry: string, ref: ComputerRef, askedMs: number, code: string): string =>
  logLine("starting_computer_left", { run: runId, provider: entry, computer: ref.id, asked_ms: askedMs, code, level: "warn" });

/** Deletes `ref`, a computer still starting, beside the run's work: one this start made and gave up
 *  (ComputerError.unstarted), or an older claim's (releaseOlderClaims). Asked again until its provider answers that it is
 *  gone, a refusal (a vendor's 409 while the machine changes state) being no such answer. A release fenced by a claim that
 *  has lost the run ends the asking: the computer is the later claim's to keep or delete. One still there after `forMs` is
 *  one line on `log`, with its id. What this process does not live to see through, the run's next claim or its end deletes
 *  by the run's labels. Never throws. */
async function letGoStarting(provider: ComputerProvider, ref: ComputerRef, { runId, entry, pauseMs, forMs, log }: { readonly runId: string; readonly entry: string; readonly pauseMs: number; readonly forMs: number; readonly log: (line: string) => void }): Promise<void> {
  const until = Date.now() + forMs;
  for (;;) {
    const code = await provider.release(ref, "delete").then((gone) => (gone.ok ? "gone" : gone.error.code), (error: unknown) => (error instanceof Fenced ? "fenced" : "vendor"));
    if (code === "gone" || code === "not_found" || code === "fenced") return;
    if (Date.now() + pauseMs >= until) return log(computerLeft(runId, entry, ref, forMs, code));
    await new Promise<void>((resolve) => void setTimeout(resolve, pauseMs).unref());
  }
}

/** Two tries more, 3 s and then 10 s after a failed one; the whole launch held to 240 s, and no try begun with less than
 *  30 s of it left. A provider down for a few seconds (a 5xx, a connection reset) gets all three tries in about 15 s. One
 *  whose create hung to its 120 s bound (createMs, which holds the status poll and the daemon's read-back) and then took
 *  its delete's wait on top gets one more, cut where the launch reaches 4 min: a vendor's slow start is often one
 *  sandbox's, and the next one starts in seconds. Never more than 4 min, since the run's first tool call waits on it and
 *  a person past that is better told to try again. */
export const LAUNCH_RETRY: LaunchRetry = { pausesMs: [3_000, 10_000], leastMs: 30_000, totalMs: 240_000, secondAfterMs: SECOND_AFTER_MS };
const NO_LAUNCH_RETRY: LaunchRetry = { pausesMs: [], leastMs: 0, totalMs: 0 };

/** The create request of a claim's launch, tried again for the `times`th time after its provider was not reached: the
 *  launch's own (`request`: the claim's, or pushRequestId's), then the count. A fresh request, so a provider that ended
 *  the failed try's request (a create past its bound) makes the new one, and never under the failed try's name. */
export const retryRequestId = (claim: ClaimIdentity, times: number, request = claimRequestId(claim)) => `${request}#retry-${times}`;

/** The create request of the claim's second sandbox, made once the first stopped answering while the run's folder was
 *  pushed into it (lazyLaunch): the claim's own would answer the sandbox just let go. Its launch's later tries add
 *  their count to it, as the first launch's do to the claim's. */
export const pushRequestId = (claim: ClaimIdentity) => `${claimRequestId(claim)}#push-2`;

/** Whether a launch's failure `error` is its provider not reached: no answer within its bound (code timeout), a vendor not
 *  reached (unreachable), or the vendor's own failure that reads as down (a 5xx, a connection refused or reset;
 *  provider-error-words.ts); or its machine made and not ready in time (not_ready). Never a
 *  refused key, quota or capacity, a 4xx, a machine refused or gone, or an abort. */
export function launchUnreached(error: ComputerError): boolean {
  // A machine the try made and could not delete (left) was reached: another try would run beside it.
  if (error.left === true) return false;
  if (error.code === "not_ready") return true;
  return (error.code === "timeout" || error.code === "unreachable" || error.code === "vendor") && providerErrorClass(error) === "down";
}

/** Whether a create's failure `error` is its vendor's answer that the machine is gone or was refused: code gone, not_found
 *  or stale, or refused with the status the vendor answered with. Never a refusal of the spec itself (ComputerError.spec)
 *  or of this server's setup (serverLacks), which no new machine answers otherwise. */
export function launchMachineGone(error: ComputerError): boolean {
  if (error.spec === true || error.serverLacks !== undefined || error.left === true) return false;
  return error.code === "gone" || error.code === "not_found" || error.code === "stale" || (error.code === "refused" && typeof error.status === "number");
}

/** Waits `ms`, or less once `signal` aborts. */
const launchPause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

/** `entry`'s computer started through its provider: the run's computers of a lower claim epoch released first
 *  (releaseOlderClaims; none at a run's first claim; `releasedOlder`, whether it deleted one), then made with the run's
 *  labels (and the run's folder, when it mounts), connected (providerComputer); its release deletes it. Its interval
 *  (computer-intervals.ts) is opened under `entry` (the provider's registry id) once the create answers, of `kind`, and
 *  ended by each delete that answers ok. A create refused for capacity is said on `log` (createRefusal). `olderGone`: the
 *  claim released the older ones already (a sandbox made at the run's first call of it, lazyLaunch), so none are here.
 *  A create or connect whose provider was not reached (launchUnreached) is tried again as `retry` says, each try a new
 *  request (retryRequestId), and only once the failed try left nothing up: after a failed create, every computer the
 *  provider lists under the claim's labels is deleted first if its server marker matches or is absent. A listing that
 *  fails ends the tries; a delete that fails is tried again while the budget has room for a new try, then ends them, and
 *  a listing or delete still unanswered when no new try could begin ends them too, never waited on past the budget. A create it never answered that lands later is deleted by the provider as it lands. A
 *  computer that was made but did not connect is tried again only once its delete answered ok. A later try's create is
 *  cut where the launch's budget (`retry.totalMs`) ends, and none begins with less than `retry.leastMs` of it left. Each try that is tried again is one line on `log`, `secrets` (the provider's keys) cut from it.
 *  A run's first sandbox that has not started `retry.secondAfterMs` after its create was sent, and that its provider says
 *  nothing was put in (ComputerError.unstarted), is given up for good and one second is made at once, a request of its
 *  own, while the first is deleted beside it (letGoStarting): the one case where a machine of the claim's may be up
 *  beside another. No third is made, whatever the second comes to. Only the one that came up is metered.
 *  `request`: the first create's request, the claim's own unless given (pushRequestId). `heal`: a create refused, the
 *  image it answers started from instead, once (ImageHeal), under the launch's whole budget again. `look`: how the
 *  screen of the phone made is looked at before its connection counts (screenShown); one that shows none is deleted, never
 *  connected to as its interval says it, and once its vendor says it is gone one other is made, and no third. */
async function providerLaunch(
  provider: ComputerProvider,
  claim: ClaimIdentity,
  spec: ComputerSpec,
  signal: AbortSignal | undefined,
  interval: { readonly choice?: CapacityChoice; readonly writes: IntervalWrites; readonly entry: string; readonly kind: string; readonly meter?: ComputeMeter; readonly keptGone?: KeptGone; readonly olderGone?: true; readonly undeleted?: (left: readonly Undeleted[], entry: string) => void; readonly runs?: Pick<Store["runs"], "get"> },
  log: (line: string) => void,
  stop: (words: string) => Promise<void>,
  { request = claimRequestId(claim), retry = LAUNCH_RETRY, secrets = [], attaches, takeOver, force, heal, onProgress, attachAhead, look, distance }: { readonly distance?: CreateContext["mountDistance"]; readonly look?: ScreenLook; readonly onProgress?: (words: string) => void; readonly attachAhead?: true; readonly request?: string; readonly retry?: LaunchRetry; readonly secrets?: readonly string[]; readonly attaches?: AttachMarks; readonly takeOver?: ArchilTakeOver; readonly force?: ArchilForce; readonly heal?: ImageHeal } = {},
): Promise<ProviderComputer & { releasedOlder: boolean; startedFrom: string | undefined }> {
  // The spec a try creates from: the one given, or, once healed, the same with its rebuilt image (`startedFrom`, which a
  // new one in place of a lost one is made from).
  let creating = spec;
  let healed = false;
  // A create its vendor answered with a machine gone or refused (launchMachineGone) is tried once more on a new machine.
  let machineRetried = false;
  // A phone that gave no picture (screenShown) is given back and one other asked for, where it was the start's first
  // (computersMade). That other one is the last: whatever it fails of is the start's failure, so a third is never made.
  let screenRetried = false, computersMade = 0;
  // The second sandbox, asked for beside a first that never started: from when, and how long the first was waited for.
  let second: { readonly at: number; readonly waitedMs: number } | undefined;
  // The first stretch a failed try held on the run's ledger, being given back: the next try's hold waits for it, so a run
  // with room for one stretch has that room again for the next try.
  let givingBack: Promise<void> | undefined;
  // The last try's failure: what a start stopped before its next try ends with, as a stop during a pause does.
  let lastFailure: ComputerError | undefined;
  const { writes, entry, keptGone } = interval;
  // The launch's step marks (step-marks.ts) on the runner's log; the provider's own steps of its create as
  // computer.vendor.<step>, under the provider's registry id.
  const mark = stepMarks(claim.runId, log);
  let at = stepNow();
  const releasedOlder = !interval.olderGone && (await releaseOlderClaims(provider, claim, signal, { entry, writes, retry, log, ...(keptGone ? { keptGone } : {}), ...(interval.undeleted ? { undeleted: interval.undeleted } : {}) }, interval.runs)).length > 0;
  if (!interval.olderGone) mark("computer.release_older", at);
  const vendor = { vendor: entry };
  const told = (step: string, ms: number) => log(stepLine(claim.runId, `computer.vendor.${step}`, ms, vendor));
  let began = Date.now();
  const aborted = (): boolean => signal?.aborted === true;
  const budgetLeft = (): number => began + retry.totalMs - Date.now();
  // Whether `work` settles (answered or refused) within `ms` and while the claim holds: false at once when either ends
  // first; the work itself goes on.
  const settlesInTime = (work: Promise<unknown>, ms: number): Promise<boolean> =>
    aborted() || ms < 0
      ? Promise.resolve(false)
      : new Promise<boolean>((resolve) => {
          const done = (answer: boolean): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", stopped);
            resolve(answer);
          };
          const stopped = (): void => done(false);
          const timer = setTimeout(() => done(false), ms);
          signal?.addEventListener("abort", stopped, { once: true });
          void work.then(() => done(true), () => done(true));
        });
  // What a failed create left under the claim's labels, deleted: "nothing" only once the provider's listing answers and
  // every eligible computer it lists is deleted. A listing failure gives "kept", since a computer it could not list may
  // still be up. A delete that fails (a vendor busy with the sandbox's own state change answers 409 until it ends) is
  // tried again every clearPauseMs while a new try could still begin after the wait, then gives "kept". Each listing and
  // delete is waited on only while a new try could still begin (`roomMs`, the ms left before it no longer could): one
  // that answers later gives "kept", and the delete goes on unwaited, so the cleanup never holds the start past its
  // budget. A create the provider never answered and makes later is deleted by the provider as it lands (the computer
  // package's hosted adapter).
  const cleared = async (roomMs: (wait: number) => number): Promise<"nothing" | "kept"> => {
    const pauseMs = retry.clearPauseMs ?? CLEAR_PAUSE_MS;
    const TOO_LATE = Symbol("too late");
    const inTime = <T>(work: Promise<T>): Promise<T | typeof TOO_LATE> => {
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<typeof TOO_LATE>((resolve) => (timer = setTimeout(resolve, Math.max(0, roomMs(0)), TOO_LATE)));
      return Promise.race([work, late]).finally(() => clearTimeout(timer));
    };
    try {
      for (;;) {
        const listed = await inTime(provider.list(claimLabels(claim), { starting: true, ...(signal ? { signal } : {}) }));
        if (listed === TOO_LATE || !listed.ok) return "kept";
        let left = false;
        for (const one of listed.value) {
          if (Object.entries(claimLabels(claim)).some(([key, value]) => one.labels[key] !== value)) continue;
          // An agent's own computer coming up is no try's of this launch.
          if (one.state === "starting" && (one.owned === true || one.labels[OWNER_LABEL] !== undefined)) continue;
          const gone = await inTime(provider.release(one.ref, "delete"));
          if (gone === TOO_LATE) return "kept";
          if (!gone.ok && gone.error.code !== "not_found" && gone.error.code !== "gone") left = true;
        }
        if (!left) return "nothing";
        if (aborted() || roomMs(pauseMs) <= 0) return "kept";
        await launchPause(pauseMs, signal);
      }
    } catch {
      return "kept";
    }
  };
  // The start's refusal in serve's words: a line it logs of the provider's words is cut of the provider's saved keys.
  const refusal = (error: ComputerError): Error => createRefusal(error, claim.runId, entry, log, secrets);
  for (let times = 0; ; times++) {
    // A failed try's error, tried again where its provider was not reached, there are tries left, the claim still holds
    // and enough of the budget is left; else what the launch throws.
    const again = async (error: ComputerError, left: (roomMs: (wait: number) => number) => Promise<"nothing" | "kept">): Promise<boolean> => {
      const pauseMs = retry.pausesMs[times];
      // The budget read before the cleanup and again after it and the pause, so no try begins with less than leastMs left.
      const roomMs = (wait: number): number => budgetLeft() - wait - Math.max(1, retry.leastMs);
      const inBounds = (wait: number): boolean => roomMs(wait) >= 0;
      if (second !== undefined || pauseMs === undefined || !launchUnreached(error) || aborted() || !inBounds(pauseMs)) return false;
      if ((await left((wait) => roomMs(wait + pauseMs))) !== "nothing" || !inBounds(pauseMs)) return false;
      // The last try's failure is said where the launch's caller says it (one line, provider-error-words.ts); each one
      // tried again is said here, on a line of its own.
      log(`run ${claim.runId}: ${entry}'s computer start, try ${times + 1} of ${retry.pausesMs.length + 1}, ${error.code === "not_ready" ? "was not ready in time" : downAnswered(error) ? "was answered with its server's error" : "was not reached"} (${error.code}); trying again in ${Math.round(pauseMs / 100) / 10} s: ${redactSecrets(error.message, secrets, Number.POSITIVE_INFINITY)}`);
      await launchPause(pauseMs, signal);
      return !aborted() && inBounds(0);
    };
    // Its first stretch held under the run's cap at what the create asks for, before anything is made: refused, nothing is.
    // A later try's hold waits for the failed try's to be given back, so a run with room for one stretch has it again;
    // that wait and the hold itself last only while a try could still begin with leastMs of the budget left (roomMs, read
    // again once both are done) and while the claim holds. A give-back or a hold that answers later goes on unwaited (a
    // hold then given back as it lands). A stop ends the start with the last try's refusal, as a stop during a pause
    // does; too little time left ends it in serve's words. Either way no other computer is started.
    at = stepNow();
    let ahead: Awaited<ReturnType<ComputeMeter["before"]>>;
    // A stop while the hold is out ends the start with the last try's refusal (none for the first try's), as a stop during
    // a pause does: the meter has let go what it held (compute-cost.ts teeMeter).
    const stoppedHolding = (error: unknown): never => {
      throw aborted() ? refusal(lastFailure ?? { code: "aborted", message: "the run was stopped before its computer started" }) : error;
    };
    if (times === 0) ahead = await interval.meter?.before(entry, figuresOf(creating), signal)?.catch(stoppedHolding);
    else {
      const roomMs = (): number => budgetLeft() - Math.max(1, retry.leastMs);
      const endTry = (words: string): never => {
        throw aborted() ? refusal(lastFailure ?? { code: "aborted", message: "the run was stopped before its computer started" }) : ownWords(words);
      };
      const back = givingBack;
      givingBack = undefined;
      if (back !== undefined && !(await settlesInTime(back, roomMs()))) endTry("the run's spend held for its computer's try that failed was not given back in time for another try within the start's budget, so no other computer was started");
      // Given up with the claim, or once the start has no room left for it: the meter then lets go what it held.
      const outOfTime = new AbortController();
      const holding = interval.meter?.before(entry, figuresOf(creating), signal ? AbortSignal.any([signal, outOfTime.signal]) : outOfTime.signal);
      if (holding !== undefined && !(await settlesInTime(holding, roomMs()))) {
        // Given up, a meter that waits on another's ledger lets go of what it held (compute-cost.ts teeMeter); a hold that
        // lands later is given back as it lands. Never waited for: a meter on one ledger may never answer at all.
        outOfTime.abort(new Error("the start's budget left no room for this try's hold"));
        void holding.then((hold) => hold?.drop(), () => undefined);
        endTry("the run's spend for another try of its computer was not held in time within the start's budget, so no other computer was started");
      }
      ahead = await holding?.catch(stoppedHolding);
      if (aborted() || roomMs() < 0) {
        void ahead?.drop();
        endTry("too little of the start's budget was left for another try of its computer once its spend was held, so no other computer was started");
      }
    }
    mark("computer.meter", at);
    // The claim is the request: a retry of this launch under the same epoch gets the computer it made, never a second. A
    // try after one whose provider was not reached is a request of its own (retryRequestId).
    // A later try's create is cut where the launch's budget ends: the provider deletes a computer that lands after it.
    const budget = times === 0 ? undefined : AbortSignal.timeout(Math.max(1, budgetLeft()));
    const cut = budget ? (signal ? AbortSignal.any([signal, budget]) : budget) : signal;
    at = stepNow();
    const sentAt = Date.now();
    const startWithinMs = times === 0 && interval.kind === "sandbox" ? retry.secondAfterMs : undefined;
    const created = await byProvider(() => provider.create(creating, { ...(startWithinMs !== undefined ? { startWithinMs } : {}), ...(onProgress ? { onProgress } : {}), ...(times === 0 && interval.choice ? { choice: interval.choice } : {}), requestId: times === 0 ? request : retryRequestId(claim, times, request), mark: told, ...(cut ? { signal: cut } : {}), ...(takeOver ? { archilTakeOver: takeOver } : {}), ...(force ? { archilForce: force } : {}), ...(attachAhead ? { attachAhead } : {}), ...(distance ? { mountDistance: distance } : {}) }));
    mark("computer.create", at, vendor);
    if (!created.ok) {
      const back = ahead?.drop();
      // Cut by the budget, not the claim: a provider not reached in time.
      const error: ComputerError = created.error.code === "aborted" && budget?.aborted && !aborted() ? { code: "timeout", message: `${created.error.message}; the computer's start ran past its ${Math.round(retry.totalMs / 1000)} s budget` } : created.error;
      givingBack = back;
      lastFailure = error;
      if (error.unstarted !== undefined) void letGoStarting(provider, error.unstarted, { runId: claim.runId, entry, pauseMs: retry.clearPauseMs ?? CLEAR_PAUSE_MS, forMs: retry.letGoMs ?? LET_GO_MS, log });
      if (screenRetried) throw refusal(error);
      // Never a third computer: the second's failure is the start's.
      if (second !== undefined) {
        log(logLine("second_computer", { run: claim.runId, provider: entry, first_waited_ms: second.waitedMs, second_took_ms: Date.now() - second.at, up: "none", code: error.code }));
        throw refusal(error);
      }
      if (error.unstarted !== undefined) {
        if (aborted() || budgetLeft() < retry.leastMs) throw refusal(error);
        second = { at: Date.now(), waitedMs: Date.now() - sentAt };
        log(logLine("second_computer_asked", { run: claim.runId, provider: entry, first: error.unstarted.id, first_waited_ms: second.waitedMs }));
        continue;
      }
      if (await again(error, cleared)) continue;
      // A create from an image this server built and pinned whose image the vendor no longer holds: built again once from
      // its spec, then started from the new one (heal). Anything else is the create's own refusal.
      // Never past a machine the failed create could not delete (left): the rebuilt image's try would run beside it.
      if (heal && !healed && creating.image !== undefined && error.left !== true) {
        const fresh = await heal(creating.image, signal);
        // Only a rebuilt image starts the budget over: the rebuild's time is not the start's, so the try from the new image
        // has the launch's whole budget, and what the refused create left is cleared within it as a retry's is. With no
        // new image, or a cleanup that kept something, the launch keeps the deadline its first create began under.
        if (fresh !== undefined) {
          const first = began;
          began = Date.now();
          if (!aborted() && (await cleared((wait) => budgetLeft() - wait - Math.max(1, retry.leastMs))) === "nothing") {
            healed = true;
            creating = { ...creating, image: fresh };
            continue;
          }
          began = first;
        }
      }
      // A machine its vendor said is gone or refused: one more try, a request of its own, once what the failed one left is
      // cleared, under the same deadline as the first create (the budget read before the cleanup and again after it, so
      // the try begins with at least leastMs left, and its create is cut where the budget ends). A refusal of the spec
      // itself is never tried again (launchMachineGone).
      const machineRoom = (wait: number): number => budgetLeft() - wait - Math.max(1, retry.leastMs);
      if (!machineRetried && launchMachineGone(error) && !aborted() && machineRoom(0) >= 0 && (await cleared(machineRoom)) === "nothing" && !aborted() && machineRoom(0) >= 0) {
        machineRetried = true;
        log(`run ${claim.runId}: ${entry}'s computer start, try ${times + 1}, was answered that its machine is gone or refused (${error.code}); trying once more on a new one: ${redactSecrets(error.message, secrets, Number.POSITIVE_INFINITY)}`);
        continue;
      }
      throw refusal(error);
    }
    const ref = { id: created.value.id, name: created.value.name };
    const made = Date.now();
    computersMade++;
    // Its tripwire watched from here, before the connect: one that fails fast deletes it under the connect.
    const tripwire = created.value.tripwire ? tripwireWatch(created.value.tripwire, stop) : undefined;
    // What it was made with: its provider's figures where it said them, else what was asked. Metered from here.
    const figures = figuresOf(creating, created.value.resources);
    at = stepNow();
    await writes.opened(entry, ref.id, claim.runId, interval.kind, figures);
    mark("computer.interval", at);
    await interval.meter?.start(entry, ref.id, figures, ahead);
    const ended: EndInterval = (confirm) => writes.ended(entry, ref.id, confirm);
    at = stepNow();
    const connected = await byProvider(() => provider.connect(ref));
    mark("computer.connect", at, vendor);
    if (second !== undefined) log(logLine("second_computer", { run: claim.runId, provider: entry, first_waited_ms: second.waitedMs, second_took_ms: Date.now() - second.at, up: connected.ok ? ref.id : "none", ...(connected.ok ? {} : { code: connected.error.code }) }));
    if (!connected.ok) {
      const { released, refused } = await unconnectedLetGo(provider, ref, ended, tripwire);
      if (released) await interval.meter?.stop(entry, ref.id);
      // A tripwire that failed is its refusal, never a provider not reached: no try again.
      if (refused) throw refused;
      lastFailure = connected.error;
      if (!screenRetried && (await again(connected.error, async () => (released ? "nothing" : "kept")))) continue;
      throw failed(connected.error);
    }
    let connection: ComputerConnection | undefined = connected.value;
    if (look && connection.hello.groups.includes("screen")) {
      at = stepNow();
      connection = await screenShown(provider, ref, connection, look, signal);
      mark("computer.screen", at, vendor);
    }
    if (connection === undefined) {
      let gone = await unconnectedLetGo(provider, ref, ended, tripwire);
      // One its vendor did not end is rented on: asked again here, and by the janitor once the run is over.
      for (let more = 0; !gone.released && more < 2; more++) {
        await launchPause(look!.pauseMs, undefined);
        gone = await unconnectedLetGo(provider, ref, ended, undefined);
      }
      if (gone.released) await interval.meter?.stop(entry, ref.id);
      if (aborted()) throw refusal({ code: "aborted", message: "the run was stopped before its computer started" });
      log(logLine("phone_no_picture", { run: claim.runId, provider: entry, seconds: Math.round((Date.now() - made) / 1000), ended: String(gone.released) }));
      // One other phone, a request of its own, under the first create's deadline: only once the vendor itself says that
      // the first is gone (vendorGone) and lists no other of this claim's, so two are never up for one start.
      const screenRoom = (wait: number): number => budgetLeft() - wait - Math.max(1, retry.leastMs);
      if (computersMade === 1 && gone.released && (await vendorGone(provider, ref, look!.pauseMs, screenRoom, signal)) && (await cleared(screenRoom)) === "nothing" && !aborted() && screenRoom(0) >= 0) {
        screenRetried = true;
        log(`run ${claim.runId}: ${entry}'s phone, try ${times + 1}, gave no picture and is gone; trying once more on a new one`);
        continue;
      }
      if (aborted()) throw refusal({ code: "aborted", message: "the run was stopped before its computer started" });
      throw ownWords(gone.released ? NO_SCREEN_WORDS : NO_SCREEN_LEFT_WORDS);
    }
    await writes.connected(entry, ref.id);
    return { ...providerComputer(provider, ref, connection, ended, tripwire, attaches, created.value.attached), releasedOlder, startedFrom: creating.image };
  }
}

/** A create refused from `image`, healed: the image to start from instead (the spec it was built from, built again once
 *  the vendor no longer holds it), or undefined where the refusal stands. A rebuild that fails throws its words. */
type ImageHeal = (image: string, signal: AbortSignal | undefined) => Promise<string | undefined>;

/** `spec` with the image a launch started from (providerLaunch's startedFrom), where it says one. */
const withImage = (spec: ComputerSpec, image: string | undefined): ComputerSpec => (image === undefined ? spec : { ...spec, image });

/** Whether the claim waits for a computer of `kind` when its connection dies (lostAware): a sandbox, and a desktop or a
 *  phone that runs commands, by which it shows that it did not start again. */
const waitedFor = (kind: string, computer: { readonly groups?: readonly string[] | undefined }): kind is MadeKind => kind === "sandbox" || ((kind === "desktop" || kind === "phone") && computer.groups?.includes("exec") === true);

/** How often one call may find that its machine dialed in again before it was sent, each time checked anew first. */
const MAX_REFUSED = 5;

/** What a sandbox the claim made needs to be started again once its provider lost it (lostAware). */
type Renewal = {
  readonly provider: ComputerProvider;
  /** The most new ones this claim starts (ComputerForClaimDeps.recreates). */
  readonly max: number;
  /** A new sandbox in place of the lost one, the claim's `times`th, connected and its mount read back: what the lost one
   *  was made with, under the same claim's labels. A synced folder is held in it through `own` of it (lostAware's
   *  ownOf). Its words, thrown, when it can't be had. */
  remake(times: number, own: (held: ProviderComputer) => ComputerClient): Promise<ProviderComputer>;
  /** The claim's first sandbox, where the claim made none at its start (one made at the run's first call of it: the
   *  claim's lazy launch), made as a start at the claim makes it, its folder held through `own` of it. Its words, thrown,
   *  when it can't be had: the run ends in them (`stop`), as a start at the claim that fails ends it. `setUp`: the run's
   *  own steps on it once it is up (lostAware's, lazy.setUp: the run's folder attached, its scratch folder made), part of
   *  its start, as the runner's attach is part of a start at the claim: its calls reach it while they run. `may`:
   *  whether another may still be made in place of one that failed (renewal.may, and the claim not released since).
   *  Absent: lostAware is handed the first one made. */
  first?(own: (held: ProviderComputer) => ComputerClient, setUp: (fresh: ProviderComputer) => Promise<void>, may: () => boolean, /** The run's tool calls that wait for it. */ waiting: ReadonlySet<string>): Promise<ProviderComputer>;
  /** Told once, as the run's process's first ask to make the first one (lazy.make) reaches here, when it asked (epoch ms,
   *  step-marks.ts stepEpoch): the hop's mark (computer.hop). */
  hop?(askedAt: number): void;
  /** Told once a new one is up, with its name: the run's Timeline row. */
  started(name: string): void;
  /** The run's end in `words`, once a lost sandbox is past the bound: the run's own stop (ComputerForClaimDeps.stopRun). */
  stop(words: string): Promise<void>;
  /** Whether a lost sandbox may be started again now: inside a tool call of the run's, and the claim still held. */
  may(): boolean;
  /** The provider's failure `error` at `site`, said: its words on one runner log line, and serve's sentence for its class
   *  answered (provider-error-words.ts providerFailed). */
  said(error: unknown, site: string): string;
  /** Serve's sentence for `error`'s class, with nothing logged: a call cut by a loss another call said already. */
  words(error: unknown): string;
  /** Told once per loss, its words serve's (ComputerForClaimDeps.onLost). */
  lost?(words: string): void;
  sandboxLost?(): void;
  /** Whether a lost one is replaced. A desktop or a phone is waited for as a sandbox is, and never replaced: a new
   *  one has none of its windows and logins, so once it is lost every later call answers so and the run goes on without
   *  it. */
  readonly replaces: boolean;
  /** How long a dead connection is waited for (computer-reconnect.ts). */
  readonly bounds: ReconnectBounds;
  /** Whether the run's folder is mounted in it, so none starts before the lost one is known to have ended. */
  readonly mounts: boolean;
  readonly now: () => number;
  diskAnswers(): Promise<boolean>;
  mountLost(id: string): void;
  /** Whether the claim still holds its run: a store that does not say is a no. */
  readonly holds: () => Promise<boolean>;
  /** Whether the run's folder is copied from the computer, so a loss may miss what was written since the last copy. */
  readonly copies: boolean;
  /** Who is still to be told of a loss an earlier claim had, where this one took back the computer that came after it. */
  readonly untold?: readonly Untold[];
  /** The claim's signal: its stop ends every call's wait for a connection. */
  readonly signal?: AbortSignal;
  /** A row on the run's Timeline. */
  note(words: string): void;
  /** Told each answer to "is it still there": one runner log line, with no word of the vendor's. */
  asked(held: ProviderComputer, tried: Tried, ms: number): void;
  /** Told what asking for a new way in to it came to (ComputerProvider.renewLine): one runner log line, the same. */
  renewed(held: ProviderComputer, how: Renewed, ms: number): void;
  /** Told `held` is the claim's current one, and how to ask how long it has been silent (0 while it answers). */
  timed(held: ProviderComputer, silentFor: () => Promise<number>): void;
  /** What the step before the claim's computer was let go found of it: nothing before it ran, or where none does. */
  letGoFound(): LetGoFound;
  /** Told a call of `held`'s has gone unanswered for two asks of the computer, once for all unanswered at the same time,
   *  and whether it answered them, which touch no file (silentFor); then the same call's end, `then`. */
  quiet(held: ProviderComputer, said: Quiet): void;
  /** `held`'s time ended, at that last answer. */
  untimed(held: ProviderComputer): Promise<void>;
  /** `held` left a second connection unanswered too, as it does at each try until it answers. None: the claim lets go of
   *  its computer, so nobody waits for it any more. */
  silent(held: ProviderComputer | undefined): void;
};

/** A computer that gave no sign of life for this long is told as silent (ComputerForClaimDeps.onComputerSilent). */
export const SILENT_SAID_MS = 60_000;
/** How often a computer told as silent is looked at for an answer that came meanwhile. */
const SILENCE_LOOK_MS = 1_000;
/** An answer this recent is a sign of life by itself: the computer is not asked for another. */
const FRESH_MS = 2_000;
/** A call unanswered for `seconds`, by its method: `box`, whether the computer itself answered then; or `then`, its end:
 *  reconnected, a second connection took the first one's place. */
type Quiet = { readonly call: string; readonly seconds: number } & ({ readonly box: "answers" | "silent" } | { readonly then: "answered" | "failed" | "reconnected"; readonly code?: string });
/** The calls that change nothing, so one whose connection went silent is asked again on the next: a program's output is
 *  read from its offset and its end from its id, so a command goes on and is never run twice. */
const ASKED_AGAIN: ReadonlySet<string> = new Set<DaemonMethod>(["ping", "files.stat", "files.list", "files.read", "process.read", "process.list", "process.wait"]);
/** Calls made for the screen as it was last seen: one that waited for a desktop's connection is not run after it. */
const FOR_THE_SCREEN = /^(?:input|ui|apps)\./;
/** How long an unanswered ask for a sign of life stands before the computer is asked again. */
const SIGN_MS = 30_000;

/** `work` within a call's time, and no longer than `ms`: undefined once either passed, or the claim is over. */
type InTime = <T>(work: Promise<T>, ms?: number) => Promise<T | undefined>;

/**
 * `first`, a sandbox the claim made through its provider (or took back from the run's park), held so its loss is not the
 * run's. A gone answer with reason provider_deleted marks it lost at once. Any other gone answer is a dead connection, and
 * the computer may still be there: the claim connects to the same one again (computer-reconnect.ts comeBack), one wait
 * shared by every call. While it lasts, the call it cut answers that it was cut (cutInCallWords) and is never sent again,
 * and a call that was not sent waits, then runs. The computer is lost once its provider says so, once it started again,
 * or once its time passed: it is let go then, at once in that last case. One that is no longer this claim's is left as it
 * is, never deleted.
 * That call fails with code gone and lostInCallWords to prevent replay. A caller that retries not_found for a missing
 * program or file (such as the shell falling back from bash to sh) would repeat the interrupted call on the replacement. The
 * next call made inside one of the run's tool calls starts a new one in its place (`renewal.remake`, one at a time
 * however many calls ask) and goes to it: the lost one let go, the run's Timeline told (`started`). Each new one is the
 * claim's, under its epoch: a later claim lets it go as it lets any of the run's older computers go. A start that fails
 * answers its words and is none of the new ones counted: the next call tries again under the same request, so a retry
 * finds what an earlier try made, or under another once that one is known to have ended. Starts that fail in a row wait
 * longer each time, up to a most per turn (lost-starts.ts). Where the folder is mounted, none starts before the lost one's
 * delete answered ok. A call in flight on one another call found lost (or already replaced) is cut by the
 * same loss: an answer that says gone fails in lostInCallWords too, and any other answer stands; neither marks the new
 * one lost. A loss once `renewal.max` new ones were started ends the run at once (`renewal.stop`, computer-lost.ts
 * lostEnd's words, code computer_unavailable), the call that found it answering those words, as every later call does.
 * A call outside a tool call (the run's end sweeping its scratch, the owner's computer channel) gets the loss's own
 * code and starts nothing. Every answer says the loss, and a new one's failed start, in serve's words
 * (provider-error-words.ts); the provider's own words go to the runner's log, once each (`renewal.said`).
 *
 * With no `first` (the claim's lazy launch), nothing is made yet, and the same rule makes the first one: the first call
 * made inside one of the run's tool calls makes it (`renewal.first`, one at a time however many calls ask) and goes to
 * it; a call outside one starts nothing and answers that there is no computer yet (NO_COMPUTER_YET). A first start that
 * fails ends the run in its words (`renewal.stop`), as a start at the claim that fails does, and every later call answers
 * them. The run's own steps on it (`lazy.setUp`: its folder attached, its scratch folder made) are part of that start: one
 * that fails lets it go and ends the run the same way, and a call that asks while they run waits for them. Its release
 * lets nothing go while nothing is made. Its `lazy` says whether it is made, makes it as a call does, and waits for a
 * start already underway (`starting`) (run-tools.ts LazySandbox). Until it is made it has no id, hello, groups or
 * machine: nothing reads them before.
 */
function lostAware(first: ProviderComputer | undefined, renewal: Renewal): ProviderComputer {
  let state = initialRenewal(first);
  const record = (event: RenewalEvent<ProviderComputer>): void => {
    state = move(state, event);
  };
  const share = (pending: Promise<ComputerError | undefined>) => {
    record({ type: "pending", pending });
    return pending;
  };
  /** What makes the first one ready for the run once it is up (run-tools.ts: the run's folder attached to it and its
   *  scratch folder made), each part of its start (lazy.setUp). */
  const setUps: ((computer: AttachableComputer) => Promise<void>)[] = [];
  /** `fresh`, the first one up, set up (setUps) through a computer of its own handed to the set-up alone: it is current
   *  only once the set-up is done, so any other call waits for the start (or, outside a tool call, has none yet), as it
   *  does while it is created. That computer reaches `fresh` while the set-up runs, and the claim's after (the current
   *  one, through `client`). */
  const setUpIn = async (fresh: ProviderComputer): Promise<void> => {
    let running = true;
    const own: AttachableComputer = {
      id: fresh.id,
      client: {
        call: ((method, params, options) => (running ? fresh.client : client).call(method, params, options)) as ComputerClient["call"],
        close() {},
      },
      readBack: (options) => (running ? fresh.readBack(options) : readBack(options)),
    };
    try {
      for (const setUp of setUps) await setUp(own);
    } finally {
      running = false;
    }
  };
  /** Serve's words for each lost one, where the loss was not its provider's to explain (gaveUpWords and the like). */
  const lossWords = new WeakMap<ProviderComputer, string>();
  /** The words each lost one's loss was recorded in. */
  const lostIn = new WeakMap<ProviderComputer, string>();
  /** The computers this claim is done with whose delete failed: tried again every bounds.deleteAgainMs while the claim
   *  goes on, at the next new one and at the release. */
  const unfreed = new Set<ProviderComputer>();
  /** Those whose provider's delete answered ok, whether or not their interval's end could be written. */
  const deleted = new WeakSet<ProviderComputer>();
  /** Those whose provider kept them from their delete, as files in them are not saved yet (ComputerError.left). */
  const holding = new WeakSet<ProviderComputer>();
  const lettingGo = new WeakMap<ProviderComputer, Promise<boolean>>();
  /** `gone` let go: whether its delete answered ok and its interval ended. One delete at a time. */
  const letGoOf = (gone: ProviderComputer, asked?: true): Promise<boolean> => {
    let going = lettingGo.get(gone);
    if (!going) {
      going = (async () => {
        // `asked`: whose it is was read just now.
        if (!asked && (await leftToOthers(gone))) {
          unfreed.delete(gone);
          lettingGo.delete(gone);
          return false;
        }
        // An overlapping release can still win the race to end the interval. Publish the receipt only after the delete,
        // meter stop and store write have finished.
        let ended = false;
        await gone.release(() => { ended = true; }).then(() => void deleted.add(gone), (error: unknown) => void ((error as ComputerError).left && holding.add(gone)));
        if (ended) unfreed.delete(gone);
        else unfreed.add(gone);
        lettingGo.delete(gone);
        if (!ended) askAgain();
        return ended;
      })();
      lettingGo.set(gone, going);
    }
    return going;
  };
  /** `gone` let go with no call waiting for it. A new one may be the current one by then, with a loss of its own, which
   *  this says nothing of. */
  const letGoAside = async (gone: ProviderComputer, asked?: true): Promise<void> => {
    if ((await letGoOf(gone, asked)) && state.current === gone) record({ type: "let-go", ended: gone });
  };
  /** The wait before the failed deletes are asked again: one for all, and none once the claim ends or leaves its
   *  computer, which the release or a later claim takes on from there. */
  let again: NodeJS.Timeout | undefined;
  const askAgain = (): void => {
    if (again || kept || state.released) return;
    again = setTimeout(() => {
      again = undefined;
      for (const gone of unfreed) void letGoAside(gone);
    }, renewal.bounds.deleteAgainMs);
    again.unref?.();
  };
  const askNoMore = (): void => {
    clearTimeout(again);
    again = undefined;
  };
  /** The answer of a call in flight on `held` when it was lost, `why` its own, in serve's words for it (renewal.words,
   *  never the provider's): inside one of the run's tool calls, gone in lostInCallWords; outside one (the run's end, the
   *  owner's computer channel), its own code in those words, as every later call outside one answers the loss. */
  const cutBy = (held: ProviderComputer, why: ComputerError): ComputerError => {
    const words = lossWords.get(held) ?? ofLoss(renewal.words(why));
    return renewal.may() ? { code: "gone", message: missing(held, lostInCallWords(renewal.replaces, stays(held))) } : { code: why.code, message: words };
  };
  /** Why `held` was left standing with the run's folder mounted in it, so that none starts in its place: whoever has it
   *  now, or files in it that are not saved. undefined for any other. */
  const stays = (held: ProviderComputer): string | undefined => (!renewal.mounts || !foreign.has(held) ? undefined : unsaved.has(held) ? UNSAVED_STAYS_WORDS : FOREIGN_STAYS_WORDS);
  /** `words`, with what a loss may miss of the run's folder. */
  const missing = (held: ProviderComputer, words: string): string => (renewal.copies || mountLost.has(held) ? `${words} ${FILES_MAY_MISS}` : words);
  const cutError = (): ComputerError => ({ code: "gone", message: cutInCallWords(renewal.replaces) });
  /** A loss in words, saying for one that is not replaced that no new one comes. */
  const ofLoss = (words: string): string => (renewal.replaces ? words : noNewOneWords(words));
  /** `held`, the current one, lost (`end`), its cut call's own answer `why`: its time ended, and past the bound the run's
   *  end, at once. The provider's words go to the runner's log once, here (renewal.said); every answer is serve's. */
  const lose = async (held: ProviderComputer, why: ComputerError, end: Ended & { readonly is: "lost" | "foreign" }): Promise<void> => {
    // Read before anything waits: from here every other call sees the loss.
    const told = mountLost.has(held) ? MOUNT_LOST_WORDS : end.is === "foreign" && unsaved.has(held) ? UNSAVED_MOUNTED_WORDS : end.is === "foreign" ? (renewal.mounts ? FOREIGN_MOUNTED_WORDS : FOREIGN_WORDS) : end.error.folderOnly ? FOLDER_UNREAD_WORDS : end.gaveUp ? gaveUpWords(renewal.bounds.withinMs) : end.error.code === "stale" ? RESTARTED_WORDS : undefined;
    // Lost over lines nobody asked for: no new one, and the run goes on without a computer.
    const refused = why.unasked === true || end.error.unasked === true || held.line.over();
    const own = refused ? UNASKED_LOSS_WORDS : told === undefined ? undefined : ofLoss(told);
    if (own !== undefined) lossWords.set(held, own);
    const words = own ?? ofLoss(renewal.said(why, "lost"));
    lostIn.set(held, words);
    lost.add(held);
    const spent = renewal.replaces && state.made >= renewal.max;
    // The loss is recorded too, so the let go below is, and the release asks for no second delete.
    if (refused) record({ type: "lost", error: { code: why.code, message: words } });
    if (refused) record({ type: "spent", error: { code: "gone", message: `The computer was lost: ${words}` } });
    else if (spent) record({ type: "spent", error: { code: "gone", message: lostEnd(renewal.max, words) } });
    else record({ type: "lost", error: { code: why.code, message: words } });
    // Never this claim's to delete: excused from every let go.
    if (end.is === "foreign") {
      foreign.add(held);
      record({ type: "let-go", ended: held });
    }
    if (own !== undefined) renewal.note(connectionLostWords(missing(held, own)));
    else if (renewal.copies) renewal.note(FILES_MAY_MISS);
    renewal.lost?.(words);
    renewal.sandboxLost?.();
    await renewal.untimed(held).catch(() => undefined);
    // Given up with no word of what became of it: it may run on, so it goes now, not at the next call. One that is not
    // replaced has no next call to let it go, whatever its provider said of it.
    if (end.is === "lost" && (end.gaveUp || !renewal.replaces || refused)) void letGoAside(held, true);
    if (spent && !refused) await renewal.stop(state.spent!.message);
  };
  const lost = new WeakSet<ProviderComputer>();
  const mountLost = new WeakSet<ProviderComputer>();
  const foreign = new WeakSet<ProviderComputer>();
  /** Those a try of the wait for them found unable to save the run's folder (ComputerError.left), until one is back: this
   *  claim ends none of them. */
  const unsaved = new WeakSet<ProviderComputer>();
  /** Those whose folder alone did not read back at a try to reach them again, until one is back. */
  const unread = new WeakSet<ProviderComputer>();
  /** Told each answer of a try to reach `held` again. */
  const answeredTry = (held: ProviderComputer, tried: Tried, ms: number): void => {
    if (tried.is === "back") unsaved.delete(held);
    if (tried.is === "back") unread.delete(held);
    else if (tried.error.folderOnly) unread.add(held);
    renewal.asked(held, tried, ms);
  };
  /** Whether `held` is not this claim's to end. One that could not save is left to the next claim, whose delete saves
   *  first. One whose folder alone did not read back is ended by the claim that made or took it, and by no other: a later
   *  claim of the run may have mounted the folder in it anew. */
  const leftToOthers = async (held: ProviderComputer): Promise<boolean> => {
    if (!foreign.has(held) && unread.has(held) && !(await renewal.holds())) foreign.add(held);
    return foreign.has(held) || unsaved.has(held);
  };
  /** Those whose wait ended without the connection back: never shown to be the machine they were. */
  const unproven = new WeakSet<ProviderComputer>();
  /** The wait for the current one's connection, while one goes on: `done` settles once it is back (true), or the claim
   *  has gone on without it. `told`: a call of the run's was answered that it was cut, never yet that it was lost. */
  type Cut = { readonly held: ProviderComputer; readonly stop: AbortController; readonly done: Promise<boolean>; told: "nothing" | "cut" | "lost" };
  /** A call was answered `how` of `one`. An answer nobody reads tells nobody: the next tool call is told then. Outside the
   *  run's tool calls only a pane reads the loss itself (ComputerForClaimDeps.onLost). */
  const tell = (one: Cut | undefined, how: "cut" | "lost"): void => {
    if (one && how === "lost") hear(one.held);
    if (one && one.told !== "lost" && answerRead(renewal.lost !== undefined)) one.told = how;
  };
  /** The conversations of the run (its sub-agents by id; undefined, the main one) answered that this computer was lost. */
  const heardIn = new WeakMap<ProviderComputer, Set<string | undefined>>();
  const hear = (held: ProviderComputer): void => {
    if (answerRead(renewal.lost !== undefined)) heardIn.set(held, (heardIn.get(held) ?? new Set()).add(callConversation()));
  };
  /** The computer each of them last sent a call to. */
  const workedOn = new Map<string | undefined, ProviderComputer>();
  for (const { conversation, words } of renewal.untold ?? []) {
    // Stands for the lost one, which this claim never had.
    const gone = {} as ProviderComputer;
    workedOn.set(conversation, gone);
    lostIn.set(gone, words);
    heardIn.set(gone, new Set());
  }
  let cut: Cut | undefined;
  /** The claim keeps its computer for a later one, or closed its line: a dead connection is its own doing from here, or
   *  the next claim's to find. Nothing waits for the computer, calls it lost or deletes it. */
  let kept = false;
  /** The run's next claim has it already (leftToNext): nothing is asked of it, not even whether it answers. */
  let theirs = false;
  /** Aborted as the claim lets its computer go or leaves it: a call that waits for the lost one's end waits no more. */
  const leaving = new AbortController();
  const keep = (nextHasIt?: true): void => {
    kept = true;
    if (nextHasIt) theirs = true;
    leaving.abort();
    askNoMore();
    cut?.stop.abort();
  };
  /** The last loss no call of the run's was answered yet: the next one is, before anything runs on a new computer. */
  let untold: Cut | undefined;
  /** How many calls each of the run's tool calls, by id, sent to each computer: counted before the send, so one whose
   *  answer never came is among them. A tool call that sent any never hears that it did not run. */
  const sentBy = new WeakMap<ProviderComputer, Map<string, number>>();
  /** The run's tool calls, by execution, answered that this computer was cut off or lost while they ran. What such a call still
   *  sends is its own cleaning up, whose answer nobody reads: for that computer alone, and no new one is started for it. */
  const cutOn = new Map<string, ProviderComputer>();
  const over = (held: ProviderComputer): void => {
    const execution = callExecution();
    if (execution !== undefined) cutOn.set(execution, held);
  };
  /** The answer of a tool call's step that is not sent, because `held` was lost (`why`, serve's words). It tells the run
   *  of the loss `of`, but for a call answered already while it ran: the next tool call is told then. */
  const unsentAnswer = (held: ProviderComputer, why: string, of?: Cut): ComputerError => {
    const id = paidCallId();
    if (!cutOn.has(callExecution() ?? "")) tell(of, "lost");
    // With no id, whether it sent something is not known.
    const none = id !== undefined && !sentBy.get(held)?.get(id);
    if (!none) over(held);
    return { code: "gone", message: missing(held, none ? lostBeforeCallWords(why, renewal.replaces && !stays(held)) : lostInCallWords(renewal.replaces, stays(held))) };
  };
  const cutOf = (held: ProviderComputer): Cut | undefined => (cut?.held === held ? cut : undefined);
  /** The wait for `held`, whose call answered `why`: the one going on, or a new one. */
  const recover = (held: ProviderComputer, why: ComputerError): Cut => {
    const going = cutOf(held);
    if (going) return going;
    const { bounds } = renewal;
    const stop = new AbortController();
    if (state.released) stop.abort();
    let noted: NodeJS.Timeout | undefined;
    const run = async (): Promise<boolean> => {
      await Promise.resolve();
      if (why.goneReason !== "provider_deleted") noted = setTimeout(() => renewal.note(connectionCutWords(bounds.withinMs)), bounds.sayMs);
      const refused = held.line.over();
      const found: Ended = why.goneReason === "provider_deleted" || refused
        ? { is: "lost", error: why }
        : await comeBack(held.line, { bounds, signal: stop.signal, resume: (signal) => renewal.provider.attach({ id: held.ref.id }, { signal }), asked: (tried, ms) => { if (tried.is !== "back" && tried.error.left) unsaved.add(held); answeredTry(held, tried, ms); }, renewed: (how, ms) => renewal.renewed(held, how, ms) });
      clearTimeout(noted);
      // Told what became of it: it ended, its folder is not mounted in it any more, or it is another's.
      if ((found.is === "lost" || found.is === "foreign") && !found.gaveUp) unsaved.delete(held);
      // Also where the wait was stopped: the release that stopped it deletes no other's.
      const theirsNow = found.is !== "back" && !kept && (await leftToOthers(held));
      const end: Ended = found.is === "lost" && theirsNow ? { is: "foreign", error: found.error } : found;
      if (end.is !== "back") unproven.add(held);
      if (kept) {
        cut = undefined;
        return false;
      }
      if (end.is === "back") renewal.note(CONNECTION_BACK);
      if (end.is === "lost" || end.is === "foreign") {
        untold = mine;
        await lose(held, why, end as Ended & { readonly is: "lost" | "foreign" });
      }
      cut = undefined;
      return end.is === "back";
    };
    const mine: Cut = { held, stop, done: run(), told: "nothing" };
    return (cut = mine);
  };
  /** What a call in flight on `held` answers once its connection died: the loss, where it is known within a moment, else
   *  that it was cut. `why`: its own answer. */
  const cutAnswer = async (held: ProviderComputer, going: Cut, why: ComputerError, signal?: AbortSignal): Promise<ComputerError> => {
    const back = await within(going.done, [signal], renewal.bounds.sayMs);
    if (state.spent) return state.spent;
    if (back === false && lost.has(held)) {
      tell(going, "lost");
      return cutBy(held, why);
    }
    tell(going, "cut");
    return cutError();
  };
  /** How long `held` has been silent, in ms: 0 while it answers, asked with a call of its own, so a quiet connection or a
   *  long command never reads as dead; else since its last answer. Its time is booked up to then and no further. After the
   *  step before the let go (LetGoFound): one found silent is not asked, and in a close the answer is waited for a shorter
   *  time. */
  const silentFor = async (held: ProviderComputer): Promise<number> => {
    const { line } = held;
    const since = (): number => Math.max(0, Date.now() - line.answeredAt());
    if (letGoAlive.has(held)) return 0;
    if (lost.has(held) || cutOf(held)) return since();
    if (since() < FRESH_MS) return 0;
    // One the next claim has isn't asked: its time runs to now, as where it answers.
    if (theirs) return 0;
    const { silent, askMs } = renewal.letGoFound();
    if (silent) return since();
    const turn = line.turn();
    // One ask serves all who ask at once, or soon after it went unanswered: the run's end asks more than once.
    let sign = signs.get(held);
    if (!sign || sign.heard !== line.answeredAt() || Date.now() - sign.at >= (renewal.bounds.quietMs ?? SIGN_MS)) {
      sign = { at: Date.now(), heard: line.answeredAt(), answer: within(held.client.call("ping", {}).catch(() => undefined), [], renewal.bounds.pingMs) };
      signs.set(held, sign);
    }
    // A shorter wait after that step in a close, kept with the ask, so no later one waits for it again.
    if (askMs !== undefined) signs.set(held, (sign = { ...sign, answer: within(sign.answer, [], askMs) }));
    const answered = await sign.answer;
    if (answered?.ok || line.turn() !== turn || since() < FRESH_MS) return 0;
    if (answered && !answered.ok && answered.error.code === "gone" && !kept && !state.released && !state.spent && !superseded(state, held)) recover(held, answered.error);
    return since();
  };
  /** Those a call of has been told quiet, until that call ends. */
  const quiet = new WeakSet<ProviderComputer>();
  /** The calls under way, each with what ends its wait once a second connection took the place of the one it was sent on. */
  const flying = new Set<{ readonly held: ProviderComputer; readonly turn: number; readonly cut: () => void }>();
  /** The second connection being made to each silent computer: whether it took the first one's place. */
  const relinks = new WeakMap<ProviderComputer, Promise<boolean>>();
  /** `held`, whose connection stands and answers nothing: a second connection to the same computer is tried, once, and
   *  takes the first one's place only when the computer answers on it, held to all that one that comes back is
   *  (Line.reconnect). Otherwise nothing changes: silence alone never loses a computer. What its provider says of it
   *  meanwhile, gone or another's, is its loss as ever (recover). */
  const relink = (held: ProviderComputer): Promise<boolean> => {
    const mayStill = (): boolean => !kept && !state.released && !state.spent && !superseded(state, held) && !cutOf(held);
    const going = relinks.get(held);
    if (going) return going;
    const work = (async (): Promise<boolean> => {
      if (!mayStill() || held.line.over()) return false;
      const at = Date.now();
      const bound = AbortSignal.timeout(renewal.bounds.quietMs ?? SIGN_MS);
      const signal = renewal.signal ? AbortSignal.any([renewal.signal, bound]) : bound;
      const tried = await within(held.line.reconnect(signal).catch((error: unknown): Tried => ({ is: "again", error: { code: "unreachable", message: String(error) } })), [signal]);
      if (tried === undefined) return false;
      answeredTry(held, tried, Date.now() - at);
      if (tried.is === "back") {
        for (const one of [...flying]) if (one.held === held && one.turn !== held.line.turn()) one.cut();
        return true;
      }
      if (tried.is !== "again" && mayStill()) recover(held, tried.error);
      return false;
    })().catch(() => false).finally(() => relinks.delete(held));
    relinks.set(held, work);
    return work;
  };
  /** `sent`, a call under way on `held`, and undefined once a second connection took the place of the one it was sent on
   *  while it went unanswered. While it does, the computer is asked for a sign of life every SIGN_MS. At the second ask
   *  the log is told once, with whether it answers; one that gave no answer of any kind since the call was sent is
   *  connected to a second time then (relink), and at each ask after. A computer that answers is left alone. */
  const watched = async <T extends Result<unknown>>(held: ProviderComputer, method: string, sent: Promise<T>): Promise<T | undefined> => {
    const at = Date.now();
    const turn = held.line.turn();
    const everyMs = renewal.bounds.quietMs ?? SIGN_MS;
    const seconds = (): number => Math.round((Date.now() - at) / 1000);
    let ended = false;
    let told = false;
    let silent = 0;
    let heard = held.line.answeredAt();
    let timer: NodeJS.Timeout | undefined;
    let cut: () => void = () => {};
    const replaced = new Promise<undefined>((resolve) => (cut = () => resolve(undefined)));
    const mine = { held, turn, cut };
    flying.add(mine);
    const look = async (n: number): Promise<void> => {
      if (lost.has(held) || cutOf(held)) return;
      const quietNow = (await silentFor(held)) > 0;
      // An answer that came late, to this ask or the one before, is a sign of life: a busy computer is not a silent one.
      const last = held.line.answeredAt();
      silent = !quietNow ? 0 : last === heard ? silent + 1 : 1;
      heard = last;
      if (ended) return;
      if (n >= 2 && !told && !quiet.has(held)) {
        told = true;
        quiet.add(held);
        renewal.quiet(held, { call: method, seconds: seconds(), box: silent >= 2 ? "silent" : "answers" });
      }
      if (silent >= 2 && !(await relink(held)) && !ended) renewal.silent(held);
      if (!ended) next(n + 1);
    };
    const next = (n: number): void => {
      timer = setTimeout(() => void look(n).catch(() => undefined), everyMs);
      timer.unref?.();
    };
    next(1);
    const end = (then: "answered" | "failed" | "reconnected", code?: string): void => {
      ended = true;
      clearTimeout(timer);
      flying.delete(mine);
      if (!told) return;
      quiet.delete(held);
      renewal.quiet(held, { call: method, seconds: seconds(), then, ...(code === undefined ? {} : { code }) });
    };
    let answer: T | undefined;
    try {
      answer = await Promise.race([sent, replaced]);
      // The first connection is closed as the second takes its place, so its calls may hear that before `cut` does.
      if (answer && !answer.ok && answer.error.code === "gone" && (await relinks.get(held))) answer = undefined;
    } catch (error) {
      end("failed");
      throw error;
    }
    if (answer === undefined) end("reconnected");
    else if (answer.ok) end("answered");
    else end("failed", answer.error.code);
    return answer;
  };
  /** The last sign of life each was asked for: when, its last answer before that, and what came. */
  const signs = new WeakMap<ProviderComputer, { readonly at: number; readonly heard: number; readonly answer: Promise<Result<unknown> | undefined> }>();
  /** Those that still answered when the claim let them go: their time runs up to their delete. */
  const letGoAlive = new WeakSet<ProviderComputer>();
  /** `held` is the claim's current one: its time runs, and it is reached on its checked connection alone. */
  const take = (held: ProviderComputer): void => {
    held.line.stay();
    renewal.timed(held, () => silentFor(held));
    if (!renewal.mounts || !renewal.replaces) return;
    // syncingClient serializes saves. Evidence belongs to this computer and this
    // connection alone. A save that lands or a check that cannot confirm loss resets it.
    let next = 0;
    let suspect: number | undefined;
    let checking = false;
    held.line.watchMount(async look => {
      const turn = held.line.turn();
      const current = () => !claimOver() && !superseded(state, held) && !cutOf(held) && held.line.turn() === turn;
      if (!look) {
        suspect = undefined;
        return;
      }
      const at = renewal.now();
      if (checking || at < next || !current()) return;
      checking = true;
      next = at + 15_000;
      const again = suspect === turn;
      suspect = undefined;
      try {
        const signals = [leaving.signal, ...(renewal.signal ? [renewal.signal] : [])];
        const signal = AbortSignal.any([...signals, AbortSignal.timeout(renewal.bounds.pingMs)]);
        if (!await within(look(signal), [signal]) || !current()) return;
        suspect = turn;
        if (!again) return;
        // A disk outage looks the same inside the computer. Read independently
        // through the runner, and fence the loss as well as the eventual delete.
        const confirmed = renewal.diskAnswers().then(ok => ok && renewal.holds());
        if (!await within(confirmed, signals, renewal.bounds.pingMs) || !current()) return;
        unread.add(held);
        unproven.add(held);
        mountLost.add(held);
        renewal.mountLost(held.ref.id);
        const error: ComputerError = { code: "gone", message: MOUNT_LOST_WORDS };
        await lose(held, error, { is: "lost", error });
      } finally {
        checking = false;
      }
    });
  };
  if (first) take(first);
  /** `held`'s own client, for a synced folder's sync, which stays on the machine it holds and starts nothing: a loss it
   *  finds while `held` is the current one marks it lost as any call's does (lose), so the run's next call starts the new
   *  one before it runs. A dead connection is waited for before a call of its own is sent, never while one was in flight:
   *  that one fails, and the sync is made again whole (synced-folder.ts syncOf). Nothing is sent to one that was lost, or
   *  whose connection was not made again: a machine that dials in is reached on whatever connection it made since, and one
   *  that started again may hold an empty folder, which a sync would read as every file removed. */
  const ownOf = (held: ProviderComputer): ComputerClient => ({
    async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
      // A claim stopped before this began is ending: its last copy waits all the same, inside its own bound.
      const signals = [options?.signal, renewal.signal?.aborted ? undefined : renewal.signal];
      // One still being set up is not the claim's current one yet (take): it is held to its connection from here.
      held.line.stay();
      for (let tries = 0; ; tries += 1) {
        if (unproven.has(held)) return { ok: false, error: lost.has(held) ? cutBy(held, { code: "gone", message: "" }) : { code: "gone", message: waitingWords(held.ref.name) } };
        const waiting = cutOf(held);
        if (waiting && !(await within(waiting.done, signals))) {
          if (lost.has(held) && waiting.told === "nothing") tell(waiting, "lost");
          return { ok: false, error: lost.has(held) ? cutBy(held, { code: "gone", message: "" }) : { code: "gone", message: waitingWords(held.ref.name) } };
        }
        const turn = held.line.turn();
        const answered = await watched(held, method, held.client.call(method, params, options));
        // Its connection was replaced while it went unanswered: no step of a sync is asked again alone, the sync is made
        // again whole.
        if (answered === undefined) return { ok: false, error: state.spent ?? { code: "gone", message: unansweredInCallWords(renewal.replaces) } };
        if (answered.ok || state.spent || superseded(state, held) || answered.error.code !== "gone") return answered;
        if (kept) return { ok: false, error: { code: "gone", message: keptWords(held.ref.name) } };
        const unsent = answered.error.goneReason === "not_connected";
        const going = held.line.turn() === turn ? recover(held, answered.error) : undefined;
        if (unsent && tries < 2) continue;
        if (going) await within(going.done, signals, renewal.bounds.sayMs);
        if (state.spent) return { ok: false, error: state.spent };
        if (!lost.has(held)) return answered;
        if (going?.told === "nothing") tell(going, "lost");
        return { ok: false, error: cutBy(held, answered.error) };
      }
    },
    close() {
      held.client.close();
    },
  });
  /** The tool calls that asked for the first one (firstMade). */
  const waitingFirst = new Set<string>();
  /** The first one, where the claim made none: made, or the run ended in why not. */
  const begin = async (): Promise<ComputerError | undefined> => {
    let fresh: ProviderComputer;
    try {
      fresh = await renewal.first!(ownOf, setUpIn, () => !state.released && renewal.may(), waitingFirst);
    } catch (error) {
      const refusal: ComputerError = { code: "refused", message: error instanceof Error ? error.message : String(error) };
      record({ type: "start-failed", cause: error, error: refusal });
      // A tripwire's refusal stopped the run in its words already, once.
      if (!(error instanceof TripwireRefused)) await renewal.stop(refusal.message);
      return state.spent!;
    }
    record({ type: "started", computer: fresh });
    take(fresh);
    if (state.released) {
      await fresh.release().catch(() => undefined);
      return { code: "refused", message: NO_COMPUTER_YET };
    }
    return undefined;
  };
  /** For each lost one that had not ended: since when the run's calls wait for it, and how many did. */
  const stayed = new WeakMap<ProviderComputer, { readonly since: number; readonly calls: number }>();
  /** Whether nothing may be started any more: the run was stopped, or the claim is done with its computer. */
  const claimOver = (): boolean => renewal.signal?.aborted === true || leaving.signal.aborted;
  /** `gone`'s delete has no answer, and no new one may start beside it: the call that began at `from` waits, longer than the
   *  one before, and asks for the delete once more; then its words, where it still stands. Each such answer is a turn of
   *  the model's, so it never comes at once. Calls made meanwhile share the wait (share), and a stop ends it. */
  const stayedOut = async (gone: ProviderComputer, from: number, inTime: InTime): Promise<string> => {
    const { pausesMs, longMs } = renewal.bounds.stays ?? LOST_STAYS;
    const { since, calls } = stayed.get(gone) ?? { since: from, calls: 0 };
    stayed.set(gone, { since, calls: calls + 1 });
    await inTime(new Promise<never>(() => {}), pausesMs[Math.min(calls, pausesMs.length - 1)]);
    if (!claimOver()) await inTime(letGoAside(gone));
    const long = performance.now() - since >= longMs;
    if (holding.has(gone)) return long ? LOST_ONE_UNSAVED_LONG_WORDS : LOST_ONE_UNSAVED_WORDS;
    return long ? LOST_ONE_STAYS_LONG_WORDS : LOST_ONE_STAYS_WORDS;
  };
  /** A new one in place of the lost one, or why the run has none now. */
  const renew = async (why: ComputerError, gone: ProviderComputer): Promise<ComputerError | undefined> => {
    const from = performance.now();
    /** `work` for as long as the call may wait for the lost one's end. A delete it leaves goes on behind it. */
    const inTime: InTime = (work, ms = Infinity) =>
      renewal.mounts ? within(work, [renewal.signal, leaving.signal], Math.max(0, Math.min(ms, from + (renewal.bounds.stays ?? LOST_STAYS).answerMs - performance.now()))) : work;
    // The lost one's resources go first: a vendor's delete of one it no longer has is done already.
    if (!state.loss?.letGo) await inTime(letGoOf(gone).then((ended) => void (state.current === gone && record({ type: "let-go", ended: ended ? gone : undefined }))));
    // One whose delete failed is tried again before another is made beside it.
    else await inTime(Promise.all([...unfreed].map((one) => letGoOf(one))));
    if (renewal.mounts && (!deleted.has(gone) || claimOver())) {
      const waited = stays(gone) === undefined ? await stayedOut(gone, from, inTime) : "";
      // Nothing is started for a call whose wait ended with the claim, whether or not the lost one ended with it.
      if (!deleted.has(gone) || claimOver()) return { code: "gone", message: noneInPlaceWords(stays(gone) ?? waited) };
    }
    let fresh: ProviderComputer;
    try {
      fresh = await renewal.remake(state.made + 1, ownOf);
    } catch (error) {
      // The new one's tripwire failed: no loss, so nothing more is made; the run was stopped in its words already, and
      // every later call answers them.
      if (error instanceof TripwireRefused) {
        const refusal: ComputerError = { code: "refused", message: error.message };
        record({ type: "spent", error: refusal });
        return refusal;
      }
      // Serve's own refusal (a folder over a cap, the run's spend cap) stands as it is; a provider's is said in serve's words.
      return { code: "gone", message: noneInPlaceWords(isOwnWords(error) ? error.message : renewal.said(error, "lost-start")) };
    }
    record({ type: "replaced", computer: fresh });
    take(fresh);
    if (state.released) {
      await fresh.release().catch(() => undefined);
      return why;
    }
    renewal.started(fresh.ref.name);
    return undefined;
  };
  /** The first one made, inside one of the run's tool calls, or why there is none: outside one, none yet. */
  const firstMade = (): Promise<ComputerError | undefined> => {
    const id = paidCallId();
    if (id !== undefined && renewal.may()) waitingFirst.add(id);
    return renewal.may() ? (state.pending ?? share(begin().finally(() => record({ type: "settled" })))) : Promise.resolve({ code: "refused", message: NO_COMPUTER_YET });
  };
  const readBack = (options?: ReadBackOptions): Promise<Result<MountReadBack>> =>
    state.current ? state.current.readBack(options) : Promise.resolve({ ok: false, error: { code: "refused", message: NO_COMPUTER_YET } });
  /** The hop of the run's process's first ask to make the first one was marked (renewal.hop). */
  let hopped = false;
  const client: ComputerClient = {
    async call<M extends DaemonMethod>(method: M, params: DaemonMethods[M]["params"], options?: { signal?: AbortSignal }): Promise<Result<DaemonMethods[M]["result"]>> {
      // How often this call was refused as never sent: its machine dialed in again each time.
      let refused = 0;
      for (;;) {
        if (state.spent) return { ok: false, error: state.spent };
        if (state.current === undefined) {
          const failed = await firstMade();
          if (failed) return { ok: false, error: failed };
        }
        // The connection is dead and being made again: nothing is sent on it. A call of the run's waits, its own time
        // limit not begun, since the computer counts that; one outside a tool call answers at once.
        const waiting = state.loss ? undefined : cutOf(state.current!);
        if (waiting) {
          const { held } = waiting;
          if (!renewal.may()) return { ok: false, error: { code: "gone", goneReason: "not_connected", message: waitingWords(held.ref.name) } };
          const back = await within(waiting.done, [options?.signal, renewal.signal]);
          if (back === undefined) return { ok: false, error: { code: "aborted", message: `${method} was aborted while it waited for the connection to the computer` } };
          if (state.spent) return { ok: false, error: state.spent };
          if (!back) {
            if (!lost.has(held)) return { ok: false, error: { code: "gone", message: waitingWords(held.ref.name) } };
            return { ok: false, error: unsentAnswer(held, state.loss?.error.message ?? lossWords.get(held) ?? "", waiting) };
          }
          if (!renewal.replaces && FOR_THE_SCREEN.test(method)) return { ok: false, error: { code: "gone", goneReason: "not_connected", message: backLookAgainWords(held.ref.name) } };
          continue;
        }
        const cutHere = renewal.may() ? cutOn.get(callExecution() ?? "") : undefined;
        if (cutHere && (state.loss || cutHere !== state.current)) return { ok: false, error: unsentAnswer(cutHere, state.loss?.error.message ?? lossWords.get(cutHere) ?? "") };
        if (state.loss) {
          if (!renewal.may()) return { ok: false, error: state.loss.error };
          const [why, gone] = [state.loss.error, state.current!];
          // A loss no call was answered (found between two, or after the cut call had answered) is this one's to say.
          if (untold?.held === gone && untold.told !== "lost") return { ok: false, error: unsentAnswer(gone, why.message, untold) };
          if (!renewal.replaces) return { ok: false, error: unsentAnswer(gone, why.message) };
          // A call that is stopped while it waits answers at once; the new one comes for the others and the next call.
          const stopped = { ok: false, error: { code: "aborted", message: `${method} was aborted while it waited for a new computer. It did not run.` } } as const;
          if (options?.signal?.aborted) return stopped;
          const failed = await within(state.pending ?? share(renew(why, gone).finally(() => record({ type: "settled" }))), [options?.signal]);
          if (options?.signal?.aborted) return stopped;
          if (failed) return { ok: false, error: failed };
          continue;
        }
        const held = state.current!;
        // One that worked on a computer whose loss only another conversation was answered hears of it before it runs anything here.
        const whose = callConversation();
        const before = workedOn.get(whose);
        if (renewal.may() && before && before !== held && heardIn.has(before) && !heardIn.get(before)!.has(whose)) {
          hear(before);
          return { ok: false, error: unsentAnswer(before, lostIn.get(before) ?? "") };
        }
        if (renewal.may()) workedOn.set(whose, held);
        const turn = held.line.turn();
        const id = paidCallId();
        const sent = sentBy.get(held) ?? new Map<string, number>();
        sentBy.set(held, sent);
        const count = (by: 1 | -1): void => void (id !== undefined && sent.set(id, (sent.get(id) ?? 0) + by));
        count(1);
        const answered = await watched(held, method, held.client.call(method, params, options));
        if (answered === undefined) {
          // The same computer on a new connection: what only reads is asked there, and nothing else is sent again.
          if (ASKED_AGAIN.has(method) && !options?.signal?.aborted) {
            count(-1);
            continue;
          }
          if (!state.spent) over(held);
          return { ok: false, error: state.spent ?? { code: "gone", message: unansweredInCallWords(renewal.replaces) } };
        }
        if (mountLost.has(held)) {
          hear(held);
          over(held);
          return { ok: false, error: state.spent ?? cutBy(held, { code: "gone", message: MOUNT_LOST_WORDS }) };
        }
        if (answered.ok || state.spent) return answered;
        // Another call found `held` lost, or replaced it, while this one was in flight on it (a command's stdout and stderr
        // read side by side): an answer that says gone is this call's cut by the same loss, never sent again either. Any
        // other answer stands, and starts nothing.
        if (superseded(state, held)) {
          if (answered.error.code !== "gone") return answered;
          if (untold?.held === held) tell(untold, "lost");
          else hear(held);
          over(held);
          return { ok: false, error: cutBy(held, answered.error) };
        }
        if (answered.error.code !== "gone") return answered;
        if (kept) return { ok: false, error: { code: "gone", message: keptWords(held.ref.name) } };
        const going = held.line.turn() === turn ? recover(held, answered.error) : undefined;
        // Never sent: it waits with the rest, and is sent once the connection is back.
        const unsent = answered.error.goneReason === "not_connected";
        if (unsent) count(-1);
        if (unsent && renewal.may() && refused < MAX_REFUSED) {
          refused += 1;
          continue;
        }
        // Back already on a connection made since: this call was cut with the one before.
        const said = going ? await cutAnswer(held, going, answered.error, options?.signal) : cutError();
        if (!state.spent) over(held);
        // One never sent did not run, whatever became of the connection: it never says that it may have.
        return { ok: false, error: unsent && !state.spent && !lost.has(held) ? { code: "gone", goneReason: "not_connected", message: waitingWords(held.ref.name) } : said };
      }
    },
    close() {
      state.current?.client.close();
    },
  };
  // Read only once it is made: before, there is nothing to say (undefined).
  return {
    get id() {
      return state.current?.id as string;
    },
    get ref() {
      return state.current?.ref as ProviderComputer["ref"];
    },
    get groups() {
      return state.current?.groups as ProviderComputer["groups"];
    },
    get machine() {
      return state.current?.machine as string;
    },
    get hello() {
      return state.current?.hello as ProviderComputer["hello"];
    },
    client,
    // The current one's own (ownOf): a synced folder's sync through it marks a loss it finds and starts nothing.
    get own() {
      return state.current ? ownOf(state.current) : client;
    },
    readBack,
    close: async () => {
      // Asked before its line closes: one that still answers is booked up to when it is left, as at its delete.
      const held = state.current;
      keep();
      if (held && !lost.has(held) && (await silentFor(held)) === 0) letGoAlive.add(held);
      await held?.close();
    },
    keep,
    lost: () => state.current !== undefined && lost.has(state.current),
    untold: () => [...workedOn].flatMap(([conversation, on]) => {
      const words = lostIn.get(on);
      return words === undefined || heardIn.get(on)?.has(conversation) ? [] : [{ ...(conversation === undefined ? {} : { conversation }), words }];
    }),
    cut: () => state.current !== undefined && cutOf(state.current) !== undefined,
    // A desktop's live view, which is the one machine's for the whole claim.
    ...(!renewal.replaces && first?.watch ? { watch: ((handlers, options) => first.watch!(handlers, { ...options, stay: true })) satisfies WatchOf } : {}),
    get line() {
      return state.current?.line as ProviderComputer["line"];
    },
    async release() {
      const held = state.current;
      const starting = held === undefined ? state.pending : undefined;
      const waiting = held && cutOf(held);
      record({ type: "released" });
      leaving.abort();
      askNoMore();
      renewal.silent(undefined);
      // The wait ends with the claim: nothing connects to the computer again, and its delete goes out now.
      waiting?.stop.abort();
      if (held && !waiting && !lost.has(held) && (await silentFor(held)) === 0) letGoAlive.add(held);
      await waiting?.done;
      // A first start still under way lets its computer go and ends its interval before release returns.
      await starting?.catch(() => undefined);
      // Let an overlapping delete whose answer is already in finish its bookkeeping: with its interval's end written it is
      // not asked for again. Without that end it is, as the release writes it.
      // Never wait on the provider here. Stopping at once can overtake a pending save.
      if (held && lettingGo.has(held)) await new Promise<void>(resolve => setImmediate(resolve));
      const others = [...unfreed].filter((one) => one !== held).map(async (one) => ((await leftToOthers(one)) ? undefined : one.release().catch(() => undefined)));
      await (held === undefined || (state.loss && state.loss.ended === held) || (await leftToOthers(held)) || (deleted.has(held) && !unfreed.has(held)) ? undefined : held.release());
      await Promise.all(others);
    },
    ...(first === undefined
      ? {
          lazy: {
            made: () => state.current !== undefined,
            async make(askedAt) {
              if (askedAt !== undefined && !hopped) {
                hopped = true;
                renewal.hop?.(askedAt);
              }
              const failed = state.spent ?? (state.current === undefined ? await firstMade() : undefined);
              if (state.startError !== undefined) throw state.startError;
              if (failed) throw ownWords(failed.message);
              return state.current!.id;
            },
            async starting() {
              if (state.current === undefined) await state.pending;
            },
            setUp(step) {
              setUps.push(step);
            },
          } satisfies LazySandbox,
        }
      : {}),
  };
}

/** The computer an earlier claim of the run kept at its park (`kept`), attached again through `provider` and connected;
 *  `refused`, the provider's words, when it refuses to attach it or reads it gone though there (a vendor's stop); or undefined when its provider no longer has it or it
 *  does not connect (one that does not is deleted). */
async function keptLaunch(provider: ComputerProvider, kept: Pick<Kept, "id" | "name">, signal: AbortSignal | undefined, ended: EndInterval, attaches?: AttachMarks, wait?: Pick<AttachContext, "onParking" | "onParkingRead" | "onWake">, handed?: { readonly withinMs: number; readonly awayMs: () => number; readonly bounds: ReconnectBounds }): Promise<ProviderComputer | { readonly refused: string } | undefined> {
  const ref = { id: kept.id, name: kept.name };
  // Handed over by a runner that stopped: it dials here once its daemon tries again, so it is waited for, then held to
  // what any computer that comes back is (comeBack): the provider still has it, and it did not start again meanwhile.
  if (handed) {
    const { withinMs, awayMs, bounds } = handed;
    const came = await comeBack({ reconnect: (cut) => dialedBack(provider, ref, awayMs, cut) }, { bounds: { ...bounds, withinMs }, signal: signal ?? new AbortController().signal, resume: (cut) => provider.attach({ id: ref.id }, { signal: cut }) });
    if (came.is === "stopped") signal!.throwIfAborted();
    if (came.is !== "back") return { refused: "error" in came ? came.error.message : "it did not dial back" };
  }
  const found = await provider.attach({ id: ref.id }, { ...(signal ? { signal } : {}), ...wait });
  if (!found.ok) return found.error.code === "refused" || found.error.code === "gone" || found.error.code === "not_ready" ? { refused: found.error.message } : undefined;
  const connected = await provider.connect(ref);
  if (!connected.ok) {
    const released = await provider.release(ref, "delete").catch(() => undefined);
    if (released?.ok) await ended();
    return undefined;
  }
  return providerComputer(provider, ref, connected.value, ended, undefined, attaches);
}

/** `provider`, whose every connect tells `failed` the code of each save of a mounted folder that failed. */
function savesTold(provider: ComputerProvider, failed: (code: string) => void): ComputerProvider {
  const connect: ComputerProvider["connect"] = (ref, context) => provider.connect(ref, { ...context, onSaveFailed: failed });
  return new Proxy(provider, {
    get(target, name) {
      if (name === "connect") return connect;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** How long a claim waits for a computer's pause to end before the log says that it still does, and what was read last. */
const LONG_PAUSE_SECONDS = 60;

/** How long a closing runner waits for the row that keeps its computer before it goes on to end the run's commands. */
const KEEP_FIRST_MS = 2_000;
/** A shutdown leaves the mounted folder on the computer. Spend at most this long recording its modes and links. */
const SHUTDOWN_RECORD_MS = 3_000;

/** How long a create whose run was passed on waits for the claim's signal: a run's own process is told it a hop later. */
const PASSED_ON_CUT_MS = 10_000;

/** Waits until the claim's `signal` cuts the call whose run was handed back. */
async function cutOff(signal: AbortSignal | undefined): Promise<void> {
  if (!signal || signal.aborted) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, PASSED_ON_CUT_MS);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** `provider`, a create of it refused for the server's daemon (daemon_mismatch) told to `passOn` first
 *  (ComputerForClaimDeps.passOn): once that hands the run back, the create answers aborted, after the claim's `signal` is. */
function passingOn(provider: ComputerProvider, passOn: ComputerForClaimDeps["passOn"], signal: AbortSignal | undefined): ComputerProvider {
  if (passOn === undefined) return provider;
  const create: ComputerProvider["create"] = async (spec, context) => {
    const made = await provider.create(spec, context);
    if (made.ok || made.error.code !== "daemon_mismatch" || !(await passOn())) return made;
    await cutOff(signal);
    return { ok: false, error: { code: "aborted", message: "the run was handed back for a runner that has the server's daemon" } };
  };
  return new Proxy(provider, {
    get(target, name) {
      if (name === "create") return create;
      const value: unknown = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A run state in which the run still holds what it claimed. */
const LIVE_RUN = new Set(["queued", "running", "parked"]);

/** What the owned launch needs beside the provider: the store (the agent's record, the holder's run row), who owns the
 *  computer, where it was made (provider id and the configuration's image), and where its notes go. */
type OwnedContext = {
  readonly store: Pick<Store, "settings" | "agents"> & { readonly runs?: Pick<Store["runs"], "get"> };
  readonly agentId: string;
  readonly owner: ComputerOwner;
  readonly provider: string;
  readonly image: string | undefined;
  /** The size its setting asked for (agentComputerSize): recorded beside the image, so a saved change of either makes a
   *  new computer (reconcileAgentComputer). */
  readonly size: AgentComputerSize;
  readonly note: (words: string) => void;
  /** Where the provider's own words go, the keys it was made with cut from them: a create refused for capacity
   *  (createRefusal), and a failed launch's cleanup its provider failed too (ownedStart's abandon). */
  readonly tell: ProviderTell;
  /** The provider and the kind of computer as a person reads them ("Orgo", "desktop"). */
  readonly said: Pick<ProviderAt, "provider" | "kind">;
  /** Told how far a computer made here is from the folder it mounts (CreateContext.mountDistance). */
  readonly distance: NonNullable<CreateContext["mountDistance"]>;
};

/**
 * The agent's own computer for this claim (a persistent setting): the one its owner's listing finds, attached under this
 * claim, else one made with `spec` (its owner, no lifetime). The record this server keeps names it, held by this run. A
 * computer whose listing names another run that is still going is refused in words naming that run; one a run that ended
 * left running is taken over. Its release detaches it (Orgo's suspend, say), keeping its state for the agent's next run;
 * then the agent's record is reconciled, so an agent that was archived or turned persistent off while the run went has
 * its computer deleted.
 */
async function ownedLaunch(
  provider: ComputerProvider,
  claim: ClaimIdentity,
  spec: ComputerSpec,
  context: OwnedContext,
  signal: AbortSignal | undefined,
): Promise<LaunchedComputer & { machine: string; hello: HelloResult; watch?: WatchOf }> {
  const { store, agentId } = context;
  // One run at a time, taken in the store before anything is listed or made (agent-computer.ts holdAgentComputer): two
  // runs of the agent that claim at once never both make a computer. With no run rows to read, a holder is still going.
  // The hold is this claim's (its epoch): a later claim of the run takes it over, and this one's end then does nothing.
  const hold = await holdAgentComputer(store, agentId, claim.runId, liveHolderOf(store), { epoch: claim.epoch, started: claim.startedAt });
  let launched: Awaited<ReturnType<typeof ownedStart>>;
  try {
    launched = await ownedStart(provider, claim, spec, context, hold, signal);
  } catch (error) {
    await hold.letGo().catch(() => undefined);
    throw error;
  }
  return {
    ...launched,
    async release() {
      try {
        await launched.release();
      } finally {
        await hold.letGo();
      }
    },
  };
}

/** Whether a listed computer is `owner`'s: its owner (the provider's own read, else its owner labels) names the same
 *  agent and the same server. One with no owner, or labels that don't read as one, is no agent's. */
function ownedBy(info: ComputerInfo, owner: ComputerOwner): boolean {
  const label = ownerOf(info.labels);
  const read = info.owner ?? (label.ok ? label.value : undefined);
  return read !== undefined && read.agent === owner.agent && read.server === owner.server;
}

/** The owned launch once the run holds the agent's computer (ownedLaunch): found and attached, or made; connected. */
async function ownedStart(
  provider: ComputerProvider,
  claim: ClaimIdentity,
  spec: ComputerSpec,
  context: OwnedContext,
  hold: AgentComputerHold,
  signal: AbortSignal | undefined,
): Promise<LaunchedComputer & { machine: string; hello: HelloResult; watch?: WatchOf }> {
  const call = signal ? { signal } : {};
  const { store, agentId, note } = context;
  await releaseOlderClaims(provider, claim, signal);
  const listed = await byProvider(() => provider.list(ownerFilter(context.owner), call));
  if (!listed.ok) throw failed(listed.error);
  // The vendor's filter is not trusted: a list that ignores it answers other agents' computers, and other servers'.
  const mine = listed.value.filter((info) => ownedBy(info, context.owner));
  const record = await agentComputerOf(store, agentId);
  const found = mine.find((info) => info.ref.id === record?.id) ?? mine[0];
  let ref: { readonly id: string; readonly name: string };
  /** Whether this claim made the computer, or attached the one the agent had. */
  let made: boolean;
  if (found) {
    const holder = found.labels[RUN_LABEL];
    if (found.state === "running" && holder !== undefined && holder !== claim.runId) {
      const row = store.runs ? await store.runs.get(holder) : undefined;
      // With no run rows to read, a holder is taken as still going: never two runs on one agent's computer.
      if (!store.runs || (row !== undefined && LIVE_RUN.has(row.state))) {
        throw ownWords(`this agent's computer ${found.ref.name} is held by run ${holder}, which is still ${row?.state ?? "going"}: an agent's own computer serves one run at a time. Start this run again once that one ends`);
      }
    }
    const attached = await byProvider(() => provider.attach({ id: found.ref.id }, { claim: { run: claim.runId, epoch: claim.epoch, start: claim.startedAt }, ...call }));
    if (!attached.ok) throw failed(attached.error);
    ref = { id: found.ref.id, name: found.ref.name };
    made = false;
    note(`Attached this agent's computer ${ref.name}, kept from its last run.`);
  } else {
    const created = await byProvider(() => provider.create(spec, { ...call, requestId: claimRequestId(claim), mountDistance: context.distance }));
    if (!created.ok) throw createRefusal(created.error, claim.runId, context.provider, context.tell.log, context.tell.secrets);
    ref = { id: created.value.id, name: created.value.name };
    made = true;
    note(record
      ? `This agent's computer ${record.name} is gone (deleted outside this server): made a new one, ${ref.name}, which later runs get back.`
      : `Made this agent's own computer ${ref.name}: later runs get it back.`);
  }
  // The computer is acquired: its cleanup is in place before anything else is awaited, and whatever fails from here (the
  // hold lost to a later claim included) lets go of exactly what this claim acquired.
  const computer = { provider: context.provider, image: context.image, ...context.size, ...ref };
  // The hold is marked letting go first, so no claim takes it over while the computer is detached. A claim that took it
  // over since (a later claim of this run, resumed, or another run once this one's row ended) has the computer now: it
  // is left as it is.
  const detach = async () => {
    const releasing = await hold.releasing();
    if (!releasing) return;
    const released = await provider.release(ref, "detach");
    if (!released.ok) throw failed(released.error);
    if (!(await releasing.recordDetached(computer))) return;
    await reconcileAgentComputer(store, agentId, async () => provider, releasing.write);
  };
  // A launch that fails: a computer this claim made is deleted under its claim, so one a later claim has taken since (a
  // resume whose owner's listing found it) is left to that claim, and the record goes where it names it; one it attached
  // is detached as at the run's end, where the hold is still this claim's. Throws `error`, with what was let go.
  // What failed is the provider's (marked, and said in serve's words at the claim) or serve's own (the record's save,
  // the hold), kept in its words; a provider's failure to let go is named, never quoted, beside serve's own, and its own
  // words go to one runner log line (`claim-delete`, `claim-detach`), its keys cut.
  const abandon = async (error: unknown): Promise<never> => {
    const words = error instanceof Error ? error.message : String(error);
    // Its cause the error itself, so the provider list's last start reads a provider's raw throw under the new words
    // (provider-last-start.ts).
    const over = (again: Error): Error => Object.defineProperty(again, "cause", { value: error, configurable: true, writable: true });
    const whyOf = (site: string) => (failed: unknown): string => {
      if (!isProviderError(failed)) return failed instanceof Error ? failed.message : String(failed);
      providerFailed(failed, { ...context.said, site }, context.tell);
      return "its provider failed";
    };
    if (!made) {
      const undone = await detach().then(() => undefined, whyOf("claim-detach"));
      throw over(reworded(error, undone === undefined ? words : `${words}; and ${ref.name} could not be detached: ${undone}`, true));
    }
    const forget = await prepareAgentComputerForget(store, agentId, ref.id, hold.recordWriter()).catch(() => undefined);
    const deleted = await provider.release(ref, "delete", { claim: { run: claim.runId, epoch: claim.epoch, start: claim.startedAt } });
    if (deleted.ok) await forget?.().catch(() => undefined);
    throw over(reworded(error, `${words}; ${ref.name}, which this claim made, ${deleted.ok ? "was deleted" : `was not deleted: ${whyOf("claim-delete")(failed(deleted.error))}`}`, true));
  };
  let connected: ComputerConnection;
  try {
    // A later claim of this run (or another run, this one's row ended) that took the hold over while this one attached
    // or made the computer has it now: its record is that claim's to write.
    if (!(await hold.recordHeld(computer))) throw ownWords(`fenced: this agent's computer ${ref.name} was taken over by a later claim while run ${claim.runId}'s claim at epoch ${claim.epoch} ${made ? "made" : "attached"} it; it is left to that claim`);
    const opened = await byProvider(() => provider.connect(ref));
    if (!opened.ok) throw failed(opened.error);
    connected = opened.value;
  } catch (error) {
    return abandon(error);
  }
  const { client, hello } = connected;
  return {
    id: ref.id,
    groups: hello.groups,
    machine: hello.kind,
    hello,
    client,
    // An agent's own computer mounts no run's folder (resolve-computer.ts refuses one that would).
    async readBack(): Promise<Result<MountReadBack>> {
      return { ok: false, error: { code: "not_found", message: "an agent's own computer mounts no run's folder" } };
    },
    // The provider's watch of the screen, which feeds the run's proxied live view, as a made computer's.
    ...(watchOf(provider, ref) ? { watch: watchOf(provider, ref)! } : {}),
    async release() {
      await connected.close().catch(() => undefined);
      await detach();
    },
  };
}

/** The person's computer this claim's setting names, where the run may have it: its own workspace and its agent's are the
 *  owner's, and the owner started it (its launch's caller). Undefined for any other run, and for a held computer. */
async function ownedForClaim(launch: ClaimLaunch, store: Pick<Store, "agents"> & { readonly runs?: Pick<Store["runs"], "workspace" | "launch"> }, deps: ComputerForClaimDeps): Promise<OwnedComputerRow | undefined> {
  const owned = deps.attached?.owned;
  if (owned === undefined || deps.noFolder || store.runs === undefined || launch.agentId === undefined) return undefined;
  const setting = await settingOf(launch, store);
  if (!setting || !namesPaired(setting)) return undefined;
  const [workspace, agentWorkspace, { body }] = await Promise.all([store.runs.workspace(launch.runId), store.agents.workspace(launch.agentId), store.runs.launch(launch.runId)]);
  return ownedFor(owned, setting.provider, { workspace, agentWorkspace, person: personOf((body as { caller?: string }).caller) });
}

/** The run's computer for this claim, started and registered; `{ computer: undefined }` for none. Throws with code
 *  computer_unavailable and the server's words when the agent's computer cannot be had here. */
export async function computerForClaim(
  launch: ClaimLaunch,
  // `settings` and `runs`: the agent's own computer's record and its holder's run row, for a persistent setting; and the
  // run's own row, whose epoch and runner fence every write of the run's folder to its disk.
  // `computerIntervals`: where each computer the claim makes is written, from its create to its proven delete
  // (computer-intervals.ts); absent, none is. `runners`: who is there now, read when this claim took a kept row pinned to
  // another runner and could not reach its machine (reattach): the row goes back to a runner still there.
  store: Pick<Store, "agents" | "sealedKeys" | "computerLedger"> & Partial<Pick<Store, "readJournal" | "commands">> & { readonly settings?: Store["settings"]; readonly runs?: Pick<Store["runs"], "get" | "workspace" | "launch">; readonly computerIntervals?: Store["computerIntervals"]; readonly runners?: Pick<Store["runners"], "live"> },
  deps: ComputerForClaimDeps,
): Promise<ClaimComputer> {
  // The run's disk as this claim writes the folder on it: each write refused once a later claim has taken the run (Q1).
  const runs = store.runs;
  const holds = runs ? claimHolds((runId) => runs.get(runId), launch) : undefined;
  const fence = (launch.claim ?? { runId: launch.runId, epoch: launch.epoch }) as Claim;
  let copying: string | undefined;
  const mayWrite = async () => {
    if (!copying || !store.settings || !runs) return holds!();
    const kept = await readKept(store.settings, launch.runId);
    if (kept?.commands?.owner !== copying || !kept.commands.saving || kept.commands.finishing ||
        kept.taking !== undefined || kept.until <= await store.sealedKeys.clock()) return false;
    // A claim which could not attach can explicitly wait for this copy.
    const waiting = kept.commands.waiting;
    return waiting === undefined ? holds!() : (await runs.get(launch.runId))?.epoch === waiting;
  };
  const diskOf = (): FolderStore | undefined => {
    const disk = deps.workspace.syncStore?.();
    const target = disk && launch.commandSeconds && deps.redact ? heldFolderStore(disk, deps.redact) : disk;
    return target && holds ? fencedStore(target, mayWrite) : target;
  };
  /** The claim's synced folder, held at the start and again by each new sandbox in place of a lost one. */
  let packed: PackedFolder | undefined;
  const folderHeld: HeldFolder = { cut: new AbortController() };
  const table = deps.keyTable ?? KEY_TABLE;
  // The paired computers, each one more provider of the registry (attached-computers.ts): a setting names one by its id.
  // One that belongs to a person is there for that person's own run alone (owned-computers.ts), its row read at each claim.
  const own = await ownedForClaim(launch, store, deps);
  const paired = [...(deps.attached ? await deps.attached.rows() : []), ...(own ? [own] : [])];
  const readKey = deps.keyOf ?? (async (name: string) => (deps.sealKey ? await getSealedKey(store, deps.sealKey, name) : undefined));
  const keyOf = withArchilKey(readKey, deps.archilKey);
  const regionOf = (provider: string, folder?: string) => {
    if (deps.mountRegion && (provider === "archil" || folder === "archil")) return deps.mountRegion;
    if (provider === "archil" && archilRegionsEnabled(deps.archilCleanup?.().env)) return archilBoxRegion(deps.settings);
    return undefined;
  };
  // Each provider as this server has it (registryHere: the mounts its keys turn on, whether the operator names its
  // image, and no Archil mount where its settings make its machines dial this server), as a run's start reads it, so the
  // claim holds the folder the start said it would.
  const kinds = await registryHere(withPaired(deps.kinds, paired), keyOf, (provider) => settingOptions(provider, deps.settings ?? {}, table));
  /** The computer this claim started (one per claim): its ref id tags its live view, and its watch feeds it. */
  let made: { readonly id: string; readonly machine?: string; readonly watch?: WatchOf; readonly gone?: () => Promise<boolean> } | undefined;
  /** The provider entry it was started from: a phone's platform where the computer did not say it. */
  let madeBy: ProviderEntry | undefined;
  let outcome = launchResult({ source: "none" });
  const now = deps.now ?? Date.now;
  // Each create's end, kept for the provider list beside its `ready` (provider-last-start.ts); a paired computer's none:
  // it is no provider's computer (no interval either).
  // When this claim first read each provider's keys (side.keysOf): a start began with them, whenever it is made (a lazy
  // sandbox at its first call, a lost one made again later), so a key saved since is not undone by it (provider-last-start.ts).
  const keysReadAt = new Map<string, number>();
  const startNote = (entry: ProviderEntry, kind: string, signal: AbortSignal | undefined): StartNote => {
    const keysAt = keysReadAt.get(entry.id);
    return { ...(store.settings ? { settings: store.settings } : {}), provider: entry.id, label: entry.label, kind, ...(signal ? { signal } : {}), now, ...(keysAt === undefined ? {} : { keysAt }), ...(deps.log ? { log: deps.log } : {}) };
  };
  /** Where a provider's failure this claim says in serve's words leaves the provider's own: one runner log line each. */
  const tell: ProviderTell = { runId: launch.runId, log: deps.log ?? stderrLog };
  /** A mounted folder's save that failed, said on the runner's log as a synced folder's is (folderSaveFailedLine). */
  const saveFailed = (provider: string) => (code: string): void => tell.log(folderSaveFailedLine({ run: launch.runId, provider, code }));
  /** Each read of the claim's machine by its provider, numbered in the claim (AttachMarks), whichever computer it reads. */
  const markAttach = attachMarks(launch.runId, tell.log);
  let policy: ComputerPolicy | undefined;
  const attaches: AttachMarks = (caller) => {
    const mark = markAttach(caller);
    const snapshot = policy;
    return (read) => {
      mark();
      if (!read || !snapshot) return;
      const deadline = read.deadline;
      deps.onSandbox?.({ ...snapshot, phase: "attach", evidence: "provider_readback",
        enforced: networkMode(read.network), expires_at: deadline instanceof Date && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : null });
    };
  };
  /** The synced folder's listing on the disk (storedFolder), marked with its pages and entries (computer.stored). */
  const storedMarked = (store: FolderStore): Promise<StoredFolder> => {
    const at = stepNow();
    return storedFolder(store, (listing) => stepMarks(launch.runId, tell.log)("computer.stored", at, listing), deps.signal);
  };
  /** The store's clock (the deadlines': the database's on Postgres), the one a kept computer's `until` is stamped and
   *  judged by everywhere (computer-kept.ts Kept.until), never this runner's own. */
  const storeClock = (): Promise<number> => store.sealedKeys.clock();
  /** Each computer this claim makes through its provider, from its create to its proven delete. */
  // How an older claim's computer still starting is asked again to go (releaseOlderClaims).
  const asking = { ...(deps.launchRetry ? { retry: deps.launchRetry } : {}), ...(deps.log ? { log: deps.log } : {}), undeleted: (left: readonly Undeleted[], entry: string) => void (olderLeft = { left, entry }) };
  /** The run's computers of earlier claims that this claim's start could not delete, once it failed of that. */
  let olderLeft: { readonly left: readonly Undeleted[]; readonly entry: string } | undefined;
  const written = intervalWrites(store, deps.log, now, fence);
  /** How long each sandbox has been silent (lostAware's silentFor), by provider and id: one with none here is booked up
   *  to now, as any computer is. */
  const signs = new Map<string, () => Promise<number>>();
  /** What the step before this claim's computer was let go found of it (BeforeLetGo). */
  let letGoFound: LetGoFound = {};
  const signOf = (provider: string, providerId: string): string => `${provider}\u0000${providerId}`;
  /** When each lost one last answered, for a provider that never says a computer's size: no meter prices its time, so its
   *  interval is the one measure of it, and ends there, never at the delete that came after the wait for it. */
  const lastHeard = new Map<string, number>();
  // A kept computer's total booked time omits the gap between its turns.
  const lastBooking = new Map<string, number>();
  const bookedUntil = (provider: string, id: string) => lastBooking.get(signOf(provider, id));
  /** Up to when time this claim's ledger refused, run to `to`, is owed: `to` itself until a keep can be written. */
  let owedTo = async (_providerId: string, to: number): Promise<number> => to;
  const owed: IntervalWrites["owed"] = async (provider, providerId, from, to, priced) => {
    const until = await owedTo(providerId, to);
    if (until > from) await written.owed(provider, providerId, from, until, priced);
  };
  /** Its time on the run's ledger (compute-cost.ts), while this claim holds it; none with no ledger here. */
  const meterOn = (ledger: ComputeLedger, intervals?: Pick<IntervalWrites, "booked" | "owed" | "custody">) => computeMeter({ env: deps.compute!.env, ledger, runId: launch.runId, ...(intervals ? { booked: (provider, id, ms, to) => {
    lastBooking.set(signOf(provider, id), to);
    return intervals.booked(provider, id, ms);
  }, owed, custody: intervals.custody } : {}), now, silentFor: async (provider, providerId) => signs.get(signOf(provider, providerId))?.(), ...(deps.compute!.every ? { every: deps.compute!.every } : {}), ...(deps.log ? { log: deps.log } : {}) });
  // The interval's booked and owed time is the run's ledger's meter's to write, as it was; the runner's own meter books on
  // its ledger alone.
  const meter = deps.compute ? (deps.compute.runner ? teeMeter(meterOn(deps.compute.runner), meterOn(deps.compute.ledger, written)) : meterOn(deps.compute.ledger, written)) : undefined;
  /** The time an earlier claim of the run held and its ledger refused (compute-cost.ts bookOwed), booked on the run's
   *  ledger by this claim: once its cap judges, and again at its settle (owed written since, by a claim lost late), one
   *  booking at a time, so no stretch is asked of the ledger twice at once. */
  let owedBooking: Promise<void> = Promise.resolve();
  const bookOwedTime = (wait: boolean): Promise<void> => {
    const compute = deps.compute;
    if (!compute) return Promise.resolve();
    owedBooking = owedBooking.then(() => bookOwed({ ledger: compute.ledger, intervals: store.computerIntervals, runId: launch.runId, wait, ...(deps.log ? { log: deps.log } : {}) }));
    return owedBooking;
  };
  if (launch.epoch > 1) void bookOwedTime(true);
  /** The writes, each computer's meter stopped (its time booked up to now) before it is kept or its end written. */
  const writes: IntervalWrites = meter
    ? {
        ...written,
        kept: async (provider, providerId) => {
          await meter.stop(provider, providerId);
          await written.kept(provider, providerId);
        },
        ended: async (provider, providerId, confirm) => {
          await meter.stop(provider, providerId);
          await written.ended(provider, providerId, confirm, lastHeard.get(signOf(provider, providerId)));
        },
      }
    : written;
  /** The kept computer's row could not be read or taken, so a later claim may still take that machine back, even while a
   *  delete this claim issued is on its way: this claim lets no earlier claim's computer go. */
  let keptUnsure = false;
  const unsureOfKept = (): void => {
    keptUnsure = true;
    deps.log?.(`run ${launch.runId}'s kept computer could not be read or taken, so this claim lets no earlier claim's computer go`);
  };
  /** The computer an earlier claim of the run kept at its park (computer-kept.ts), read once: attached again when it is
   *  the setting's and its time is not over (reattach), else left to the launch's releaseOlderClaims. A run's first claim
   *  follows no park. */
  let kept = store.settings && launch.epoch > 1 ? await readKept(store.settings, launch.runId).catch(() => void unsureOfKept()) : undefined;
  if (kept?.started !== launch.startedAt) kept = undefined;
  // The copy is still takeable. Only deletion, including a mounted
  // folder's checkin, excludes a replacement. Never mount over that row.
  const mountGone = (row: Kept) => async () => {
    const { env, mountControl } = deps.archilCleanup?.() ?? { env: {} };
    await keptMountRevoke({ settings: store.settings!, sealedKeys: store.sealedKeys, env, sealKey: deps.sealKey, mountControl }, storeClock)(launch.runId, row);
  };
  const waitForCommand = async (record: Kept) => {
    const settings = store.settings!;
    const limit = Date.now() + FINAL_SYNC_MAX_MS + KEPT_DELETE_MS;
    let row: Kept | undefined = record;
    while (row?.commands && row.commands.owner === record.commands!.owner) {
      deps.signal?.throwIfAborted();
      if (Date.now() >= limit || row.until <= await storeClock())
        throw unavailable("The previous computer is still releasing the run's folder.");
      if (!row.commands.finishing && row.commands.waiting !== launch.epoch) {
        const next = rowOf({ ...row, commands: { ...row.commands, waiting: launch.epoch } });
        await settings.replaceIf(keptKeyOf(launch.runId), row, next, fence);
      }
      await new Promise(resolve => setTimeout(resolve, 40));
      row = await readKept(settings, launch.runId);
    }
    return row;
  };
  if (kept?.commands?.finishing) kept = await waitForCommand(kept);
  const original = kept;
  /** Whether a computer recorded so has the disk mounted otherwise than this turn's computer is to. */
  const otherMount = (had: { readonly sharedMount?: true; readonly alone?: true }): boolean => had.sharedMount === true && (had.alone === true) !== (deps.wholeDisk === "alone");
  /** What the record of a computer of this claim's says of its shared mount. */
  const mountedAs = () => ({ sharedMount: true as const, ...(deps.wholeDisk === "alone" ? { alone: true as const } : {}) });
  let previousCommands = kept?.commands;
  let interrupted: ClaimComputer["missed"];
  let carried: ReturnType<typeof carriedCommands> | undefined;
  /** The kept computer's time passed before this claim: the new one says so (Replaced.lapsed). */
  const expiredAt = (record: Kept) => (at: number) => at >= record.until;
  let keptResult: KeptResult = noKeptReason;
  /** The kept computer this claim took back, by its id. */
  let takenBack: string | undefined;
  /** Its row, where an earlier end of the run kept it for files its last save left. */
  let takenUnsaved: Kept | undefined;
  /** That computer's row while its folder is saved beside the turn. `off`: the row taken off, once, as the save is over or
   *  this claim keeps the computer or lets it go; false where a later claim has it. `putBack`: a start undone before
   *  that, the computer left to the run's next claim; false where the row is off. */
  let beside: { off(): Promise<boolean>; putBack(): Promise<boolean> } | undefined;
  /** Starts its meter. */
  let meterTakenBack: (() => Promise<void>) | undefined;
  /** What a park of this claim keeps (ClaimComputer.park): a desktop, a phone or a sandbox it made through its provider, or took
   *  back, with its provider, its connection's close and the claim epoch its labels carry; `pinned`: only this runner can
   *  reach it again (computer-kept.ts pinnedOf), so the park names this claim's holder on its row. `disk`: the Archil disk
   *  of the mount credential a computer taken back carries (its row's); absent, this claim's (mountDisk). */
  /** The daemon version recorded for each computer this claim took back (Kept.daemon), which its next keep carries on. */
  const daemons = new Map<string, string>();
  let keepable: { readonly provider: ComputerProvider; readonly entry: string; readonly kind: KeptKind; readonly computer: ProviderComputer; readonly pinned: boolean; readonly dials: boolean; epoch: number; disk: string | undefined } | undefined;
  /** Whether a computer of `entry` made with `configuration` is reachable again only by this runner: its options as
   *  vendorProvider makes it (the settings' options under the configuration's). */
  const pinnedHere = (entry: ProviderEntry, configuration: { readonly options?: Readonly<Record<string, unknown>> }): boolean =>
    pinnedOf(entry, { ...settingOptions(entry.id, deps.settings ?? {}, table), ...configuration.options });
  /** Whether it is one that dials (never this host's own). */
  const dialsHere = (entry: ProviderEntry, configuration: { readonly options?: Readonly<Record<string, unknown>> }): boolean => entry.local !== true && pinnedHere(entry, configuration);
  /** How long this claim waits for a computer handed over to it: a dead connection's wait, never past the row's end; and
   *  how long the computer has been away by then, from when its runner wrote the row. */
  const handedWait = async (record: Kept) => {
    const bounds = deps.reconnect ?? RECONNECT;
    const at = await storeClock();
    const from = now();
    const away = Math.max(0, at - (record.until - HANDOVER_KEEP_MS));
    return { bounds, withinMs: Math.min(bounds.withinMs, Math.max(0, record.until - at)), awayMs: () => away + now() - from };
  };
  /** A vendor's provider (or a local one's), made with the keys and the configuration the setting selected: that
   *  configuration is built by its own create() options (Orgo's Windows: { os: "windows" }), beside the keys'. */
  const vendorProvider = async (entry: ProviderEntry, keys: Readonly<Record<string, string>>, configuration: { readonly options?: Readonly<Record<string, unknown>> }): Promise<ComputerProvider> => {
    const make = Object.hasOwn(deps.providers, entry.id) ? deps.providers[entry.id] : undefined;
    if (!make) throw ownWords(`this server has no ${entry.label} provider to start one with`);
    const options = providerOptions(entry.id, keys, deps.settings ?? {}, table);
    // The key table's own words (computer-keys.ts): serve's, naming the setting.
    if (!options.ok) throw ownWords(options.error.message);
    // The provider's shared mount, for a run with the disk and what was kept of one, and for no other.
    const shared = deps.wholeDisk !== undefined || original?.sharedMount ? { sharedMount: true } : {};
    return withFolderRelease(passingOn(await make({ ...options.options, ...configuration.options, ...shared }, { ledger: storeLedger(store.computerLedger, entry.id), claim: { runId: launch.runId, epoch: launch.epoch }, ...(launch.boxAllow === undefined ? {} : { boxAllow: launch.boxAllow }) }), deps.passOn, deps.signal), entry.id, store, launch, { log: deps.log, now, bookedUntil, mountLost: id => lostMount?.id === id, mounted: "sharedMount" in shared });
  };
  /** What a computer of `kind` from `entry` is made with under this claim, but its mount: the deps' spec, within what
   *  `provider` declares it makes, from the image it prepares (readyImage) or the spec's, under the claim's labels. */
  /** What the run asks of a computer from `provider`: what the launch allows, within what the provider declares it makes
   *  (its networks, its lifetime: computer-deps.ts computerSpecOf). */
  const runOf = (provider: ComputerProvider): ComputerRun => {
    const { network: networks, maxLifetimeMs } = provider.capabilities();
    return {
      ...(launch.boxAllow === undefined ? {} : { boxAllow: launch.boxAllow }),
      ...(launch.boxAllowSet ? { boxAllowSet: true as const } : {}),
      ...(launch.egress ? { egress: launch.egress } : {}),
      ...(networks ? { networks } : {}),
      ...(typeof maxLifetimeMs === "number" ? { maxLifetimeMs } : {}),
    };
  };
  // A lazy or resumed computer has a selection before (or without) a provider read-back.
  // Only public registry ids may leave the runner. A paired machine owns its network.
  const selection = (entry: ProviderEntry, run: ComputerRun, network?: ComputerSpec["network"]) => {
    if (!deps.onSandbox) return;
    const personal = paired.some(row => row.id === entry.id);
    const provider = personal ? "paired" : PROVIDERS.find(one => one.id === entry.id)?.id ?? "unknown";
    policy = {
      surface: "computer", phase: "claim", provider, layer: "computer", evidence: "spec",
      requested: run.egress ?? (run.boxAllow === "none" ? "none" : run.boxAllow ? "allow" : "unknown"),
      selected: personal || !network ? "unknown" : networkMode(network), enforced: "unknown", expires_at: null,
      managed_by: personal || !network || !run.networks?.length ? "unknown" : vendorNetworkOnly(run.networks) ? "vendor" : "server",
    };
    deps.onSandbox(policy);
  };
  /** Where a computer of `kind` from `provider` made under this launch reaches (ClaimComputer.reach): the spec's network,
   *  checked before attach can wake a machine. Other spec errors (such as an unavailable image) concern creation. */
  const reachSpec = (entry: ProviderEntry, provider: ComputerProvider, kind: MadeKind, configuration: KindCapabilities): Reach | undefined => {
    const run = runOf(provider);
    try {
      const { network } = deps.spec(entry, kind, run, configuration.image);
      selection(entry, run, network);
      return reachOf(network);
    } catch (error) {
      if (error instanceof NetworkRefused) {
        selection(entry, run);
        deps.onSandbox?.(denial("network_required"));
        throw error;
      }
      return undefined;
    }
  };
  /** The images this claim started from as a pin answered them (builtImage), by image: what a create refused from one heals from. */
  const fromPins = new Map<string, { readonly spec: ImageSpec; readonly pin: PinnedImage }>();
  /** The image `spec` builds on `entry` (ComputerProvider.buildImage), as this server pins it (image-builds.ts): a pin of
   *  this account's is the answer with no vendor call; else the provider builds it (the vendor finds one it holds by the
   *  spec's digest), the build said (onImageWait, then its progress as notes), and the first pin put for it kept. */
  const builtImage = async (entry: ProviderEntry, provider: ComputerProvider, spec: ImageSpec, keys: Readonly<Record<string, string>>, signal: AbortSignal | undefined): Promise<string> => {
    const settings = store.settings;
    const account = accountOf(entry.id, keys);
    // A provider that builds no spec here now (its machines dial this server) starts from no earlier build of one either.
    const refused = provider.buildImage === undefined ? `${entry.label} builds no image from a spec` : provider.buildRefusal?.();
    if (refused !== undefined) throw ownWords(refused);
    const had = settings ? await pinnedImage(settings, entry.id, spec) : undefined;
    if (had?.account === account) {
      fromPins.set(had.id, { spec, pin: had });
      return keptStarted(had.id);
    }
    return keptStarted(await buildPinned(entry, provider, spec, account, had, signal));
  };
  /** `id`, the image this claim starts its computer from, kept by run for a held computer's read (image-builds.ts
   *  keepStartedImage; computers-held.ts imageOf), where the computer is one held with no agent (`noFolder`). */
  const keptStarted = async (id: string): Promise<string> => {
    const settings = store.settings;
    if (deps.noFolder && settings) await keepStartedImage(settings, launch.runId, id);
    return id;
  };
  /** The spec built on `entry` and pinned, the first pin put for it kept: replacing `had` where that was a pin. */
  const buildPinned = async (entry: ProviderEntry, provider: ComputerProvider, spec: ImageSpec, account: string, had: PinnedImage | undefined, signal: AbortSignal | undefined): Promise<string> => {
    if (provider.buildImage === undefined) throw ownWords(`${entry.label} builds no image from a spec`);
    deps.onImageWait?.("build", spec.from);
    const built = await byProvider(() => provider.buildImage!(spec, { ...(signal ? { signal } : {}), ...(deps.onComputerNote ? { onProgress: deps.onComputerNote } : {}) }));
    if (!built.ok) throw failed(built.error);
    const settings = store.settings;
    return settings ? (await pinImage(settings, entry.id, spec, { id: built.value, account }, had)).id : built.value;
  };
  /** A create from a pinned image refused (providerLaunch's heal): where the vendor says it no longer holds that image
   *  (ComputerProvider.hasImage false), its pin is dropped and the spec built once more, the new image answered. An image
   *  no pin answered, one the vendor still holds or one it can't say of: undefined, the create's refusal stands. A
   *  rebuild that fails: its words, thrown. */
  const healOf = (entry: ProviderEntry, provider: ComputerProvider, keys: Readonly<Record<string, string>>): ImageHeal => async (image, signal) => {
    const pinned = fromPins.get(image);
    if (pinned === undefined || provider.hasImage === undefined) return undefined;
    const held = await byProvider(() => provider.hasImage!(image, signal ? { signal } : {}));
    if (!held.ok || held.value) return undefined;
    fromPins.delete(image);
    tell.log(`run ${launch.runId}: ${entry.label}'s image ${image} built for this spec is gone; built again from the spec`);
    const settings = store.settings;
    if (settings) await dropPin(settings, entry.id, pinned.spec, pinned.pin);
    let rebuilt: string;
    try {
      rebuilt = await buildPinned(entry, provider, pinned.spec, accountOf(entry.id, keys), undefined, signal);
    } catch (error) {
      // Its cause the rebuild's failure, so the provider list's last start keeps the provider's failure (provider-last-start.ts).
      throw Object.assign(ownWords(`${entry.label} no longer has the image ${image} built for this spec, and building it again failed: ${error instanceof Error ? error.message : String(error)}`), { cause: error });
    }
    return keptStarted(rebuilt);
  };
  const specOf = async (entry: ProviderEntry, provider: ComputerProvider, kind: ComputerSettingKind, configuration: KindCapabilities, signal: AbortSignal | undefined, { gpu, size, image, keys, volumes }: { readonly gpu?: ComputerSpec["gpu"]; readonly size?: ComputerSize; readonly image?: CallerImage; readonly keys: Readonly<Record<string, string>>; readonly volumes?: Readonly<Record<string, string>> }): Promise<ComputerSpec> => {
    // A provider that declares it prepares its own image (its prepareImage(): its recipe built when the engine lacks it,
    // an image by name pulled) does so first, and the computer starts from the tag it answers: the recipe's tag is in no
    // registry, so a run of it unbuilt would be refused. The spec comes first, so a setting it refuses builds nothing. A
    // configuration that names its image starts from it, else the kind's default. A sandbox's own image (`image`,
    // kinds.ts imageChoice) is in place of all of it: a name as it is, a spec as its pinned build (builtImage).
    const run = runOf(provider);
    const networkRequired = () => {
      selection(entry, run);
      deps.onSandbox?.(denial("network_required"));
    };
    const asked = deps.spec(entry, kind as Exclude<ComputerSettingKind, "none">,
      deps.onSandbox ? { ...run, networkRequired } : run,
      typeof image === "string" ? image : configuration.image);
    selection(entry, run, asked.network);
    // A GPU computer whose caller names no image, where its provider makes GPU computers from some images alone and the
    // one it would start from is not among them, starts from the provider's own GPU image (gpuStartingImage: Daytona's
    // GPU snapshot), as the router judged it; the operator's image (its box snapshot) is neither prepared nor sent.
    const gpuImage = gpu !== undefined && image === undefined && configuration.image === undefined ? gpuStartingImage(configuration, asked.image) : undefined;
    const ownGpu = gpuImage !== asked.image ? gpuImage : undefined;
    const at = stepNow();
    const ready = ownGpu ?? (image === undefined ? await readyImage(entry, provider, signal, deps.onImageWait) : typeof image === "string" ? undefined : await builtImage(entry, provider, image, keys, signal));
    stepMarks(launch.runId, tell.log)("computer.image", at, { vendor: entry.id });
    const from = ready ?? asked.image;
    if (from === undefined) throw ownWords(`${entry.label} names no image for its ${kind} computer and prepares none`);
    if (image === undefined) await keptStarted(from);
    // The run's own size (its setting's, resolve-computer.ts) over the operator's for every computer (dockerLimitsOf).
    return { ...asked, image: from, labels: labelsOfLaunch(), ...(gpu ? { gpu } : {}), ...(volumes ? { volumes: { ...volumes } } : {}), ...(size?.cpus === undefined ? {} : { cpus: size.cpus }), ...(size?.memoryMb === undefined ? {} : { memoryMb: size.memoryMb }) };
  };
  /** What a create of `spec` is given to say how far its computer is from the run's mounted folder: one step line,
   *  `computer.mount_distance` (step-marks.ts distanceLine). `image`: `box` for this release's box images, `own` for one
   *  the run's setting names, left out where the claim can't tell. `named`: the setting's image. */
  const distanceOf = (entry: ProviderEntry, spec: ComputerSpec, named: CallerImage | undefined): NonNullable<CreateContext["mountDistance"]> => (measured) => {
    const box = spec.image === boxImageRef() || spec.image === boxDevImageRef() || (entry.id === "archil" && named === BOX_DEV_IMAGE);
    const image = box ? "box" : named === undefined ? undefined : "own";
    try {
      (deps.log ?? stderrLog)(distanceLine(launch.runId, "ms" in measured ? measured.ms : undefined, { provider: entry.id, ...(image ? { image } : {}), ..."why" in measured ? { why: measured.why } : {} }));
    } catch {}
  };
  /** How a sandbox of `provider` this claim holds is started again once its provider lost it (lostAware): made from
   *  `specNow` (the lost one's spec, or for one taken back from the park this claim's own, read when it is needed), under
   *  this claim's labels and its own request (the claim's, then which new one), so a retry of it under this epoch finds
   *  the one it made. Where it holds the run's folder (`folder`), the new one holds it too, read back before it serves a
   *  call: a mount's credential of the lost one removed (Mode 2) and a new one asked for; a synced folder pushed in again
   *  from the disk and held (synced-folder.ts holdSynced), so the claim's sync goes on from the new one's manifest. The
   *  provider's own words its loss leaves on the runner log are cut of its `keys` (the ones it was made with), as the
   *  claim's start cuts them (resolve-computer.ts). */
  const starts = lostStarts({ settings: store.settings, runId: launch.runId, resumed: resumedClaim(launch), turn: (launch.claim as { turn?: number } | undefined)?.turn, pausesMs: deps.lostStartPausesMs, now });
  /** The claim lets its computer go. */
  let lettingGo = false;
  /** A start of a new one that failed, thrown again once it is counted; one the claim's own end cut is no failure. */
  const failedStart = async (error: unknown): Promise<never> => {
    if (deps.signal?.aborted !== true && !(error instanceof TripwireRefused)) await starts.failed();
    throw error;
  };
  /** The new one being asked for: the claim's `times`th, how many made for it had ended, and whether the request it is
   *  asked for under now has a mount credential of its own. */
  let renewing = { times: 0, ended: 0, keyed: false };
  /** The silence told now (ComputerForClaimDeps.onComputerSilent), and the look that ends it at the computer's next answer. */
  let silence: { readonly held: ProviderComputer; readonly since: number; readonly look: NodeJS.Timeout } | undefined;
  /** Ends the silence told of `held`, or of whichever one, when none is given. */
  const silenceOver = (held?: ProviderComputer): void => {
    if (!silence || (held && silence.held !== held)) return;
    clearInterval(silence.look);
    silence = undefined;
    deps.onComputerSilent?.(undefined);
  };
  /** Tells that `held` gives no sign of life, once its last answer is SILENT_SAID_MS ago. */
  const saySilent = (held: ProviderComputer): void => {
    const since = held.line.answeredAt();
    if (!deps.onComputerSilent || Date.now() - since < SILENT_SAID_MS || (silence?.held === held && silence.since === since)) return;
    if (silence) clearInterval(silence.look);
    const look = setInterval(() => {
      if (held.line.answeredAt() !== since) silenceOver(held);
    }, SILENCE_LOOK_MS);
    look.unref?.();
    silence = { held, since, look };
    deps.onComputerSilent(since);
  };
  let lostMount: { id: string; replaced: boolean } | undefined;
  const renewalOf = (provider: ComputerProvider, entry: ProviderEntry, keys: Readonly<Record<string, string>>, specNow: () => Promise<ComputerSpec>, folder: MountKind | undefined, kind: MadeKind = "sandbox", untold?: readonly Untold[]): Renewal => ({
    provider,
    ...(untold ? { untold } : {}),
    replaces: kind === "sandbox",
    max: deps.recreates ?? LOST_RECREATES,
    async remake(times, own) {
      await starts.may();
      if (renewing.times !== times) renewing = { times, ended: 0, keyed: false };
      const one = renewing;
      const under = one.ended;
      /** The sandbox made for this request has ended: the next one is asked for under another. Said late, once that one is
       *  asked for, it says nothing of it. */
      const over = (): void => {
        if (one.ended === under) ((one.ended += 1), (one.keyed = false));
      };
      deps.onStarting?.({ provider: entry.label, kind: "sandbox" });
      const spec = await specNow();
      let mount: ComputerSpec["mount"];
      // The store is read whole before anything is made, so a folder over a cap rents nothing.
      const store = folder === "sync" ? diskOf() : undefined;
      if (folder === "sync" && !store) throw ownWords("this runner keeps no synced folder for the run");
      const stored = store && !packed ? await storedMarked(store) : undefined;
      if (folder === "sync") mount = { kind: "sync" };
      else if (folder !== undefined) {
        // One credential to a request: the same request asked again mounts under the one it had.
        if (!renewing.keyed) {
          if (renewing.ended === 0 && deps.renewMount) deps.renewMount();
          else if (renewing.ended > 0 && deps.renewEndedMount) await deps.renewEndedMount().catch(failedStart);
          else await deps.revokeMount?.();
          renewing.keyed = true;
        }
        mount = await deps.workspace.mountSpec().catch(failedStart);
      }
      let sent = false;
      let ahead: Awaited<ReturnType<ComputeMeter["before"]>>;
      const call = deps.signal ? { signal: deps.signal } : {};
      const labels = labelsOfLaunch();
      // Its create through its connect is the provider's start, kept as its last start (provider-last-start.ts).
      const { ref, connected, ended, tripwire, stood } = await noteStart((async () => {
        // A stop while the hold is out ends this start as a stopped create does; the meter has let go what it held.
        ahead = await meter?.before(entry.id, figuresOf(spec), deps.signal)?.catch((error: unknown) => {
          throw deps.signal?.aborted ? createRefusal({ code: "aborted", message: "the run was stopped before its computer started" }, launch.runId, entry.id, deps.log ?? stderrLog, Object.values(keys)) : error;
        });
        sent = true;
        const created = await byProvider(() => provider.create({ ...spec, labels, ...(mount ? { mount } : {}) }, { requestId: lostRequestId(launch, times, under), ...call, ...(deps.archilTakeOver ? { archilTakeOver: deps.archilTakeOver } : {}), archilForce: forcedMount(deps, launch.runId, entry.id, () => deps.onComputerNote?.(MOUNT_UNSAVED)), mountDistance: distanceOf(entry, spec, undefined) }));
        if (!created.ok) {
          if (requestEnded(created.error)) over();
          throw createRefusal(created.error, launch.runId, entry.id, deps.log ?? stderrLog, Object.values(keys));
        }
        const ref = { id: created.value.id, name: created.value.name };
        // Its tripwire watched from here, before the connect, as a launch's is (providerLaunch).
        const tripwire = created.value.tripwire ? tripwireWatch(created.value.tripwire, (words) => (deps.stopRun ?? stopRun)(words)) : undefined;
        const figures = figuresOf(spec, created.value.resources);
        const made = now();
        await writes.opened(entry.id, ref.id, launch.runId, "sandbox", figures);
        let stands = false;
        const ended: EndInterval = (confirm) => {
          if (!stands) over();
          return writes.ended(entry.id, ref.id, confirm);
        };
        const connected = await byProvider(() => provider.connect(ref));
        if (!connected.ok) throw await connectFailed(provider, ref, ended, connected.error, tripwire);
        await writes.connected(entry.id, ref.id);
        // Held by the claim, from when it was made, only once it stands: one that never served a call is no time of the run's,
        // nor is one that stands only after the claim let go.
        const stood = async (): Promise<void> => {
          stands = true;
          if (lettingGo || deps.signal?.aborted) void ahead?.drop();
          else await meter?.start(entry.id, ref.id, figures, ahead, made);
        };
        return { ref, connected: connected.value, ended, tripwire, stood };
      })(), startNote(entry, "sandbox", deps.signal)).catch((error: unknown) => {
        void ahead?.drop();
        return sent ? failedStart(error) : Promise.reject(error);
      });
      const again = providerComputer(provider, ref, connected, ended, tripwire, attaches);
      if (mount) {
        try {
          if (store && packed) await packed.hold(own(again), store, false, deps.signal);
          else if (store && stored) folderHeld.folder = await holdFolder(store, own(again), stored, deps.signal);
          // Its read-back cut by the claim's signal, as the create and the synced folder above are.
          await deps.workspace.attach({ id: ref.id, client: again.client, readBack: () => again.readBack({ caller: "remake", ...(deps.signal ? { signal: deps.signal } : {}) }) },{ ...deps.check, ...(packed ? { packed: true as const } : {}), epoch: deps.check.epoch ?? launch.epoch, ...(store ? { sync: true as const } : {}) });
        } catch (error) {
          void ahead?.drop();
          await again.release().catch(() => undefined);
          return failedStart(error);
        }
      }
      if (mount?.kind === "archil") deps.folderMounted?.();
      await stood();
      await starts.done();
      return again;
    },
    started: (name) => {
      if (lostMount) lostMount.replaced = true;
      silenceOver();
      // A park after this keeps the new one, whose labels and mount are this claim's epoch's and disk's (a kept one taken
      // back carried its park's).
      if (keepable) {
        keepable.epoch = launch.epoch;
        keepable.disk = undefined;
      }
      deps.onComputerNote?.(lostRecreatedWords(name));
    },
    stop: (words) => (deps.stopRun ?? stopRun)(words),
    may: () => inToolCall() && deps.signal?.aborted !== true,
    said: (error, site) => providerFailed(error, { provider: entry.label, kind, site }, { ...tell, secrets: [...(tell.secrets ?? []), ...Object.values(keys)] }).words,
    words: (error) => providerErrorWords(error, { provider: entry.label, kind }).words,
    ...(deps.onLost ? { lost: deps.onLost } : {}),
    ...(deps.onSandboxLost ? { sandboxLost: deps.onSandboxLost } : {}),
    bounds: deps.reconnect ?? RECONNECT,
    copies: folder === "sync",
    mounts: folder === "archil",
    now,
    mountLost: id => { lostMount = { id, replaced: false }; },
    async diskAnswers() {
      // Root stat is synthetic. One shallow page of the original, unattached
      // workspace reaches the file API even when the folder is empty.
      const disk = deps.workspace;
      if (!disk.listDeep) return Array.isArray(await disk.list(""));
      for await (const page of disk.listDeep("", { shallow: true })) return Array.isArray(page);
      return false;
    },
    holds: async () => (await holds?.().catch(() => false)) ?? true,
    ...(deps.signal ? { signal: deps.signal } : {}),
    note: (words) => deps.onComputerNote?.(words),
    asked: (held, tried, ms) => {
      if (tried.is === "again") saySilent(held);
      else silenceOver(held);
      (deps.log ?? stderrLog)(logLine("computer_reconnect", { run: launch.runId, provider: entry.id, computer: held.ref.name, found: tried.is, ...(held.line.endedBy() ? { ended: held.line.endedBy() } : {}), ...(tried.is === "back" ? {} : { code: tried.error.code, ...(tried.error.standing ? { standing: tried.error.standing } : {}), ...(tried.error.goneReason ? { reason: tried.error.goneReason } : {}), ...(tried.error.refusal ? { refusal: tried.error.refusal } : {}), ...(tried.unsaid ? { unsaid: "started_again" } : {}) }), ms }));
    },
    renewed: (held, how, ms) => (deps.log ?? stderrLog)(logLine("computer_line_renewed", { run: launch.runId, provider: entry.id, computer: held.ref.name, line: how, ms })),
    quiet: (held, said) => {
      if ("then" in said) silenceOver(held);
      else if (said.box === "silent") saySilent(held);
      (deps.log ?? stderrLog)(logLine("then" in said ? "computer_silent_over" : "computer_silent", { run: launch.runId, provider: entry.id, computer: held.ref.name, ...said, ...("box" in said && said.box === "silent" ? { level: "warn" } : {}) }));
    },
    timed: (held, silentFor) => {
      signs.set(signOf(entry.id, held.ref.id), silentFor);
      held.line.marking((read) => (deps.log ?? stderrLog)(logLine("computer_marked", { run: launch.runId, provider: entry.id, computer: held.ref.name, read: read ? "yes" : "no", ...(read ? {} : { level: "warn" }) })));
    },
    letGoFound: () => letGoFound,
    silent: (held) => (held ? saySilent(held) : silenceOver()),
    untimed: async (held) => {
      silenceOver(held);
      if (unsized(entry.id)) lastHeard.set(signOf(entry.id, held.ref.id), now() - Math.max(0, Date.now() - held.line.answeredAt()));
      await meter?.stop(entry.id, held.ref.id);
    },
  });
  /** Cuts a lazy sandbox's start still under way at the claim's release, as the claim's own signal cuts it at a stop: a
   *  stopped command leaves its start going on, and a create or a set-up that never answers would hold the release. */
  const startCut = new AbortController();
  /** A start that failed, at the claim or at a lazy sandbox's first call: a computer made before it failed is the claim's
   *  no more (its time booked up to now), the run's mount credential (Mode 2) is removed, and a create refused for
   *  capacity, whose provider was not reached, or that its provider would not start for another reason, is said on the
   *  run's timeline in the run's error's words. A start cut by the claim's own signal (a stop, a cancel, the claim given
   *  up) is no failure of its provider's: nothing is said of it. */
  const startFailed = async (error: unknown, waiting: ReadonlySet<string> = new Set()): Promise<void> => {
    await meter?.stopAll().catch(() => undefined);
    await Promise.resolve(deps.revokeMount?.()).catch(() => undefined);
    const message = (error as Error | null)?.message;
    const said = capacityEndMessage(message) ?? unreachedEndMessage(message) ?? startRefusedEndMessage(message);
    if (said === undefined || deps.signal?.aborted || startCut.signal.aborted) return;
    const passing = passingRefusal(message);
    if (passing !== undefined && deps.onRefused) await deps.onRefused(said, passing, [...waiting]);
    else deps.onComputerNote?.(said);
  };
  /** What a new `kind` computer that holds the run's folder as `folder` is said to have of it (Replaced.folder). A folder on
   *  the run's disk (Mode 2) outlives every computer. One bound from this machine is said only of a sandbox, and only where
   *  the claim found it here: a runner on another machine makes an empty one. */
  const folderAfter = (kind: MadeKind, folder: MountKind | undefined): Pick<Replaced, "folder" | "found"> =>
    folder !== undefined && (deps.mode === 2 || (kind === "sandbox" && deps.folderFound === true))
      ? { folder, ...(deps.mode !== 2 && folder === "bind" ? { found: true as const } : {}) }
      : {};
  /** Whether the run's journal says an earlier claim made it a computer of its own (deps.hadComputer), read once a claim.
   *  The journal is serve's own store: a read that fails is said in its words, never as the provider's. */
  let hadRead: Promise<boolean> | undefined;
  const hadOne = (): Promise<boolean> =>
    (hadRead ??= Promise.resolve(deps.hadComputer?.()).then(
      (had) => had === true,
      (error: unknown) => {
        throw asOwnWords(error instanceof Error ? error : new Error(String(error)));
      },
    ));
  /**
   * The claim's sandbox made at the run's first call of it (`lazy`, resolve-computer.ts LazyStart), not now: what the claim
   * says of it is known here (where it reaches; that it replaces an earlier claim's, by the run's journal or a machine of
   * an older claim this claim let go now, as the launch would), and nothing is made. The first call made inside one of the
   * run's tool calls makes it (lostAware's never-made state, through `first`), as a start at the claim makes one: the
   * run's folder made ready for it (`lazy.mount`), its spec read (its image prepared), the Timeline's starting line, the
   * provider's launch (providerLaunch), its connected line, the folder held in it (`lazy.hold`), then the claim's own
   * (its kind made, keepable at a park) and the run's journal told (ComputerForClaimDeps.onMade). A failure is the start's
   * (`lazy.failure`'s words), and its cleanup the claim's (startFailed). A loss of it after that is any made sandbox's.
   * One failure is tried again, once, on a new sandbox: the first stopped answering while the folder was pushed into it
   * (pushUnanswered), before any command of the run's. It is never sent the push again (its bytes may have landed). The
   * new one is made only once the first one's delete answered ok and the run's row still has this claim's epoch.
   */
  const lazyLaunch = async (entry: ProviderEntry, provider: ComputerProvider, { keys, configuration, image, gpu, size, volumes, signal, lazy }: { readonly keys: Readonly<Record<string, string>>; readonly configuration: KindCapabilities; readonly image?: CallerImage; readonly gpu?: ComputerSpec["gpu"]; readonly size?: ComputerSize; readonly volumes?: Readonly<Record<string, string>>; readonly signal?: AbortSignal; readonly lazy: LazyStart }): Promise<ProviderComputer> => {
    const reach = reachSpec(entry, provider, "sandbox", configuration);
    const journalSays = launch.epoch > 1 && (await hadOne());
    // An older claim's machine (its runner lost, a crash) goes now, as the launch would let it go: never left running for
    // a run that may make none.
    const releaseAt = stepNow();
    let pausing = false;
    /** One was still being paused as a computer made here took the folder by force: true from then on, for a second start too. */
    let unsaved = false;
    const releasedOlder = !keptUnsure && (await releaseOlderClaims(provider, launch, signal, { entry: entry.id, writes, ...asking, pausing: () => (pausing = true) }, runs)).length > 0;
    stepMarks(launch.runId, deps.log ?? stderrLog)("computer.release_older", releaseAt);
    const replaced = releasedOlder || journalSays || pausing ? { kind: "sandbox" as const, ...folderAfter("sandbox", lazy.folder) } : undefined;
    // Said to the model now, before the new one is made: it may still be asked for a save as that one takes the folder.
    outcome = launchResult({ source: "lazy", previous: outcome, reach, replaced: pausing && replaced ? { ...replaced, unsaved: true } : replaced });
    /** Whether the run's row still has this claim's epoch: one a later claim took, or that ended, has another, and a row
     *  that can't be read is no proof. */
    const stillOurs = async (): Promise<boolean> => runs === undefined || (await runs.get(launch.runId).catch(() => undefined))?.epoch === launch.epoch;
    /** What it was made with: a new one in place of a lost one is made from it. */
    let madeWith: ComputerSpec | undefined;
    const renewal = renewalOf(provider, entry, keys, async () => madeWith!, lazy.folder);
    /** The run is handed back to ask for its computer again. */
    let waits = false;
    const sandbox: ProviderComputer = lostAware(undefined, {
      ...renewal,
      hop: (askedAt) => stepMarks(launch.runId, tell.log)("computer.hop", stepFrom(askedAt)),
      // A start the release cut ends no run: the claim is over, or goes on with a computer of its next pass. Nor does one
      // the run was handed back for.
      stop: (words) => (startCut.signal.aborted || waits ? Promise.resolve() : renewal.stop(words)),
      async first(own, setUp, may, waiting) {
        const start = async (request?: string): Promise<ProviderComputer> => {
          const mount = await lazy.mount();
          let fresh: ProviderComputer;
          let spec: ComputerSpec;
          try {
            spec = { ...(await specOf(entry, provider, "sandbox", configuration, signal, { gpu, size, image, keys, volumes })), ...(mount ? { mount } : {}) };
            deps.onStarting?.({ provider: entry.label, kind: "sandbox" });
            const launched = await noteStart(providerLaunch(provider, launch, { ...spec, labels: labelsOfLaunch() }, signal, { writes, entry: entry.id, kind: "sandbox", olderGone: true, ...(meter ? { meter } : {}) }, deps.log ?? stderrLog, (words) => (deps.stopRun ?? stopRun)(words), { distance: distanceOf(entry, spec, image), ...(request ? { request } : {}), ...(deps.launchRetry ? { retry: deps.launchRetry } : {}), secrets: [...(tell.secrets ?? []), ...Object.values(keys)], attaches, heal: healOf(entry, provider, keys), ...(mount ? { attachAhead: true } : {}), ...(deps.onComputerNote ? { onProgress: deps.onComputerNote } : {}), ...(deps.archilTakeOver ? { takeOver: deps.archilTakeOver } : {}), force: forcedMount(deps, launch.runId, entry.id, () => (unsaved = true)) }), startNote(entry, "sandbox", signal));
            fresh = launched;
            // The image it started from, a stale pin's rebuild where the start healed one: a new one in its place too.
            spec = withImage(spec, launched.startedFrom);
          } catch (error) {
            throw await lazy.failure(error);
          }
          const { os, osVersion, arch } = fresh.hello;
          deps.onConnected?.({ provider: entry.label, kind: "sandbox", hello: { os, ...(osVersion ? { osVersion } : {}), arch }, ...(unsaved ? { replaced: { kind: "sandbox", ...folderAfter("sandbox", lazy.folder), ...replaced, unsaved: true } } : replaced ? { replaced } : {}) });
          // The provider's read of it, begun by its create, answered before any file of the run's goes in (the set-up's
          // read-back is then answered from it): a failure is the set-up's own.
          const refused = await fresh.stands?.(signal);
          if (refused) {
            await fresh.release().catch(() => undefined);
            throw unavailable(startRefusedEnd(entry.label, "sandbox", `the computer ${fresh.id} did not say what it mounts at ${MOUNT_AT}: ${refused.message}`));
          }
          try {
            await lazy.hold(own(fresh));
          } catch (error) {
            const letGo = await fresh.release().then(() => true, () => false);
            if (request !== undefined || !letGo || !pushUnanswered(error) || !(await stillOurs()) || !may()) throw error;
            (deps.log ?? stderrLog)(`run ${launch.runId}: the sandbox ${fresh.ref.name} stopped answering while the run's folder was pushed into it, and was let go; starting a new one`);
            return start(pushRequestId(launch));
          }
          try {
            // The run's own steps on it (its folder attached and read back, its scratch folder made): a failure is the
            // start's, said as one at the claim is (code computer_unavailable), never a tool's error on a sandbox kept.
            // Its calls cut by the claim's signal, as the create's are: a daemon that never answers holds no runner's close.
            const cut = signal ? claimCutClient(fresh.client, signal) : undefined;
            const cutFresh: ProviderComputer = cut ? { ...fresh, client: cut.client, readBack: (options) => fresh.readBack({ ...options, signal: options?.signal ? AbortSignal.any([options.signal, cut.signal]) : cut.signal }) } : fresh;
            try {
              await setUp(cutFresh);
            } catch (error) {
              throw unavailable(startRefusedEnd(entry.label, "sandbox", error instanceof Error ? error.message : String(error)));
            } finally {
              cut?.release();
            }
            await deps.onMade?.("sandbox");
          } catch (error) {
            await fresh.release().catch(() => undefined);
            throw error;
          }
          madeWith = spec;
          outcome = { ...outcome, ownKind: "sandbox" };
          keepable = { provider, entry: entry.id, kind: "sandbox", computer: sandbox, pinned: pinnedHere(entry, configuration), dials: dialsHere(entry, configuration), epoch: launch.epoch, disk: undefined };
          made = { id: fresh.id, machine: fresh.machine };
          madeBy = entry;
          return fresh;
        };
        try {
          return await start();
        } catch (error) {
          await startFailed(error, waiting);
          if (passingRefusal((error as Error | null)?.message) !== undefined && !startCut.signal.aborted && (await deps.waitForComputer?.())) {
            waits = true;
            await cutOff(deps.signal);
          }
          throw error;
        }
      },
    });
    return sandbox;
  };
  /** The computer this runner's lost claim left (`back`, taken from computer-left.ts), attached and connected again as a
   *  park's kept one is (keptLaunch): metered again from its interval, its mount credential this claim's from here
   *  (inheritMount), started again when lost if a sandbox (lostAware), and kept at a later park. Never said to be new or
   *  kept: to the run it is the computer it had. Not reached (its provider no longer has it, refuses it, or it does not
   *  connect): dropped (deleted where it is still there, its interval ended, its credential removed), and the claim goes
   *  on to make a new one, said replaced as any is. */
  const leftBack = async (entry: ProviderEntry, back: Left, { kind, keys, configuration, image, folder, gpu, size, volumes, signal }: { readonly kind: ComputerSettingKind; readonly keys: Readonly<Record<string, string>>; readonly configuration: KindCapabilities; readonly image?: CallerImage; readonly folder?: MountKind; readonly gpu?: ComputerSpec["gpu"]; readonly size?: ComputerSize; readonly volumes?: Readonly<Record<string, string>>; readonly signal?: AbortSignal }): Promise<(ProviderComputer & { readonly epoch: number }) | undefined> => {
    try {
      if (back.daemon !== undefined) daemons.set(back.id, back.daemon);
      const provider = recordedDaemon(savesTold(await vendorProvider(entry, keys, configuration), saveFailed(entry.id)), back.id, back.daemon);
      const reach = reachSpec(entry, provider, back.kind, configuration);
      const taken = await keptLaunch(provider, back, signal, (confirm) => writes.ended(entry.id, back.id, confirm), attaches);
      if (!taken || "refused" in taken) {
        if (taken) (deps.log ?? stderrLog)(`run ${launch.runId}'s ${back.kind} ${back.name}, left by this runner's lost claim, could not be taken back, so the claim goes on on a new one: ${taken.refused}`);
        await back.drop();
        return undefined;
      }
      const row = meter ? (await store.computerIntervals?.forRun(launch.runId).catch(() => undefined))?.find((one) => one.provider === entry.id && one.providerId === back.id) : undefined;
      if (row) await meter?.start(entry.id, back.id, row);
      deps.inheritMount?.();
      const again = waitedFor(back.kind, taken) ? lostAware(taken, renewalOf(provider, entry, keys, () => specOf(entry, provider, kind, configuration, deps.signal, { gpu, size, image, keys, volumes }), folder, back.kind, back.untold)) : taken;
      keepable = { provider, entry: entry.id, kind: back.kind, computer: again, pinned: pinnedHere(entry, configuration), dials: dialsHere(entry, configuration), epoch: back.epoch, disk: back.disk };
      outcome = launchResult({ source: "left", kind: back.kind, reach });
      const screen = back.kind === "sandbox" ? undefined : back.kind;
      made = { id: again.id, machine: again.machine, ...(again.watch && screen ? { watch: again.watch, gone: goneOf(provider, again.id, claimLabels(launch, back.epoch), screen) } : {}) };
      madeBy = entry;
      const { os, osVersion, arch } = again.hello;
      deps.onConnected?.({ provider: entry.label, kind: back.kind, hello: { os, ...(osVersion ? { osVersion } : {}), arch } });
      return { ...again, ...(back.sharedMount ? { sharedMount: true as const } : {}), epoch: back.epoch };
    } catch (error) {
      await back.drop().catch(() => undefined);
      if (error instanceof NetworkRefused) throw error;
      return undefined;
    }
  };
  const readKeys = providerKeys(kinds, keyOf);
  const side: ClaimSide = {
    keysOf: async (provider) => {
      const at = now();
      const keys = await readKeys(provider);
      if (!keysReadAt.has(provider)) keysReadAt.set(provider, at);
      return keys;
    },
    ...(deps.settings ? { settings: deps.settings } : {}),
    answers: deps.answers ?? (async () => false),
    ...(deps.daemon ? { daemon: deps.daemon } : {}),
    // The computer an earlier claim kept at the run's park, when it is this setting's (its provider and kind, holding the
    // run's folder the same way) and its time is not over: marked taking on its row first (computer-kept.ts takeKept),
    // then attached and connected again, then the mark taken off (keptTaken), so its end and this claim never both have
    // it and the row is there until this claim holds the machine. Its mount, where it has one, stays the
    // one it was made with: its credential is this claim's from here (inheritMount). Never the agent's own computer, a
    // paired one or --faux's. One that isn't this setting's is left to the launch's releaseOlderClaims and its keep's end.
    // Before it, the computer this runner's lost claim of the run left in this process (computer-left.ts): taken only by
    // this runner under the same incarnation, of this setting's provider and kind, holding the run's folder the same way.
    async reattach(entry, { kind, keys, configuration, image, folder, gpu, size, volumes, persistent, signal }) {
      const ours = !persistent && !paired.some((row) => row.id === entry.id) && !(deps.launch && (deps.launches?.(entry.id) ?? true));
      const back = ours ? takeLeft(launch, launch.holder, { provider: entry.id, kind, region: regionOf(entry.id, folder), ...(folder ? { folder } : {}) }) : undefined;
      if (back && otherMount(back)) await back.drop().catch(() => undefined);
      else if (back) {
        const again = await leftBack(entry, back, { kind, keys, configuration, ...(image === undefined ? {} : { image }), folder, gpu, size, ...(volumes ? { volumes } : {}), signal });
        if (again) return again;
      }
      const found = kept;
      kept = undefined;
      if (!found || !store.settings) return undefined;
      let record: Kept = found;
      if (!ours || record.provider !== entry.id || record.kind !== kind || record.folder !== folder) {
        if (record.commands?.saving) await waitForCommand(record);
        else if (record.commands && record.folder === "archil") await endKeptNow(undefined, record);
        return undefined;
      }
      // Kept pinned to another runner (or another process of this runner's name): the claim rule let this claim have the
      // run only once that runner was gone, or no longer claiming. Taken off its row, it is tried here all the same (a
      // runner on the same host, sharing its Docker engine, finds it); one this claim cannot reach is lost to this claim,
      // said so.
      const elsewhere = record.runner !== undefined && !keptBy(record, launch.holder);
      const settings = store.settings;
      if (await settings.get(standingKey(launch, entry.id, record.id))) {
        // A failed pause left the computer awake. Only its delete may retry the save.
        return undefined;
      }
      // While a copy is in flight, find out whether we can use its machine
      // before fencing the writer. A failed connection leaves the copy alone.
      let connected: ProviderComputer | undefined;
      if (record.commands && (record.commands.saving || record.folder === "archil")) {
        if (record.ending || record.ended || record.taking !== undefined || record.until <= await storeClock()) {
          if (!record.ended) throw unavailable("The previous computer is still releasing the run's folder.");
          return undefined;
        }
        const provider = recordedDaemon(savesTold(await vendorProvider(entry, keys, configuration), saveFailed(entry.id)), record.id, record.daemon);
        const ref = { id: record.id, name: record.name };
        const attached = await provider.attach({ id: ref.id }, signal ? { signal } : {});
        const connection = attached.ok && await provider.connect(ref);
        if (!connection || !connection.ok) {
          if (record.commands.saving) await waitForCommand(record);
          else await endKeptNow(undefined, record);
          return undefined;
        }
        connected = providerComputer(provider, ref, connection.value, (confirm) => writes.ended(entry.id, record.id, confirm), undefined, attaches);
      }
      /** The row as this claim marked it taking (takeKept), until this claim gave it back. */
      let taking: Kept | undefined;
      /** Whether this claim ever marked the row: until it has, a later claim may take it. */
      let marked = false;
      /** The machine, once reached: closed here when this claim goes on without it. */
      let reached: ProviderComputer | undefined;
      let vendor: ComputerProvider | undefined;
      /** When the wait for a pause still under way began, and its end said on the log: the same machine, a new one, or
       *  the wait cut by the claim's signal. */
      let pausedAt: number | undefined;
      /** What the last read of that wait said (AttachContext.onParkingRead), and whether the log was told it goes on. */
      let lastRead: string | undefined;
      let toldLong = false;
      /** The write that says on the row that this claim waits, while it is under way; the claim found lost by it or by
       *  the one before the wake-up; and whether the row was no longer this claim's then, so the machine was sent nothing. */
      let saidWaiting: Promise<void> | undefined;
      let lost: Fenced | undefined;
      let overtaken = false;
      /** Whether this claim began to take the mark off its row (keptTaken). */
      let tookOff = false;
      /** Told once each way (ComputerForClaimDeps.onPauseWait). */
      let toldWait = false;
      const tellWait = (waiting: boolean): void => {
        if (toldWait === waiting) return;
        toldWait = waiting;
        deps.onPauseWait?.(waiting);
      };
      const waited = (then: "same" | "new" | "stopped") => {
        tellWait(false);
        if (pausedAt === undefined) return;
        (deps.log ?? stderrLog)(logLine("paused_computer_waited", { run: launch.runId, provider: entry.id, seconds: Math.round((Date.now() - pausedAt) / 1000), then, ...(lastRead === undefined ? {} : { last: lastRead }), ...(then === "new" ? { level: "warn" } : {}) }));
        pausedAt = undefined;
      };
      // Taken and not used here: the row turns ending (restoreKept), whoever is there: this claim goes on on a new
      // machine, so no claim takes that one back as the run's. A runner still there (refusing claims or not, or one whose
      // word was only late) ends it at its time (endKept finishes a row so marked) or at its janitor's pass; once it is
      // gone, or where any runner reaches it, any janitor's pass does. A give-back the store fails every try leaves the
      // row marked taking, ended at its time all the same, and is said on the log. The keeper read is only for
      // the replacement's words. A failed read counts as present, but only a restored row can be left for that
      // runner to end. A keeper we never looked up is unknown.
      const giveBack = async (): Promise<boolean | undefined> => {
        const row = taking;
        if (!row) return undefined;
        taking = undefined;
        await reached?.close().catch(() => undefined);
        const restored = await restoreKept(settings, launch.runId, row, tookOff);
        if (restored) keptResult = restoredResult(keptResult, row);
        if (!restored) deps.log?.(`run ${launch.runId}'s kept ${record.kind} ${record.name} could not be marked ending: the store did not take the write, so its row stays marked taking and it ends at its time`);
        if (!elsewhere) return undefined;
        const there = await heldElsewhere({ ...(store.runners ? { runners: store.runners } : {}), ...(launch.holder ? { self: launch.holder } : {}) })(record);
        return there;
      };
      try {
        // Its end begun before its time: a claim that could not reach it went on on a new machine and gave its row back so,
        // or a park that kept nothing or a stop marked it so (restoreKept, keepKept, endingKept); or another claim is
        // taking it back (taking). It is the run's no more, and it did not lapse: a new one, said as any replaced one is.
        // Once its time passed (a clock that can't be read counts so): it lapsed, said so.
        // One that still waits for the machine's pause, or whose runner is gone, is taken over (takenOver).
        if (record.ending || record.ended || (record.taking !== undefined && !(await takenOver(record, { ...(store.runners ? { runners: store.runners } : {}), ...(launch.holder ? { self: launch.holder } : {}) })))) {
          keptResult = expiryResult(await storeClock().then(expiredAt(record), () => true));
          return undefined;
        }
        // Its time over (on the store's clock, which stamped it): a new one, said lapsed. Marked under this claim's fence,
        // so a claim that lost the run takes nothing.
        const at = await storeClock();
        if (at >= record.until) {
          keptResult = expiryResult(true);
          return undefined;
        }
        // Its row changed since this claim read it: its end began first (its keeper's at its time, or a stop's end that
        // marked it ending between its two reads of the run, run-end-computers.ts), or another claim marked it. Said as
        // a row read ending is: lapsed only once its time passed, else a new one said as any replaced one is.
        const handover = record.from === undefined ? undefined : deps.dialHandover;
        while (!(taking = handover && fence ? await takeHandedOver(handover, launch.runId, record, fence) : await takeKept(settings, launch.runId, record, launch.epoch, fence, record.provider === "archil" ? at + TAKE_PAUSED_MS : undefined, launch.holder))) {
          const current = record.commands && await readKept(settings, launch.runId);
          if (current?.commands && current.commands.owner === record.commands?.owner && current.taking === undefined && !current.ending && !current.ended) {
            if (current.commands.finishing) await waitForCommand(current);
            else if (current.until > await storeClock()) { record = current; continue; }
          }
          keptResult = expiryResult(await storeClock().then(expiredAt(record), () => true));
          return undefined;
        }
        marked = true;
        if (taking.commands) {
          previousCommands = taking.commands;
          await sendPending(store as Store, launch.runId, taking, at);
        }
        const recorded = record.kind === "sandbox" && record.methods === KEPT_METHODS ? record.daemon : undefined;
        if (recorded !== undefined) daemons.set(record.id, recorded);
        const provider = recordedDaemon(savesTold(await vendorProvider(entry, keys, configuration), saveFailed(entry.id)), record.id, recorded);
        vendor = provider;
        const reach = reachSpec(entry, provider, record.kind, configuration);
        const taken = connected ?? await keptLaunch(provider, record, signal, (confirm) => writes.ended(entry.id, record.id, confirm), attaches, { onParking: () => {
          pausedAt = Date.now();
          const mark = taking!;
          saidWaiting = waitingKept(settings, launch.runId, mark, fence).then((row) => void (taking = row), (error: unknown) => void (lost = error instanceof Fenced ? error : undefined));
          (deps.log ?? stderrLog)(logLine("paused_computer_wait", { run: launch.runId, provider: entry.id }));
          deps.onComputerNote?.(returningWords(record.kind));
          tellWait(true);
        }, onParkingRead: (last) => {
          lastRead = last;
          const seconds = Math.floor((Date.now() - pausedAt!) / 1000);
          if (toldLong || seconds < LONG_PAUSE_SECONDS) return;
          toldLong = true;
          (deps.log ?? stderrLog)(logLine("paused_computer_waiting", { run: launch.runId, provider: entry.id, seconds, last, level: "warn" }));
        }, onWake: async () => {
          tellWait(false);
          await saidWaiting;
          saidWaiting = undefined;
          if (!lost && taking) {
            const woken = await wakingKept(settings, launch.runId, taking, fence).catch((error: unknown) => {
              if (error instanceof Fenced) lost = error;
              return undefined;
            });
            if (woken) return ((taking = woken), true);
          }
          overtaken = true;
          return false;
        } }, handover ? await handedWait(record) : undefined);
        if (lost) throw lost;
        // Its row changed while this claim waited: said as a row changed before its mark came off is, below.
        if (overtaken) {
          waited("new");
          taking = undefined;
          keptResult = expiryResult(await storeClock().then(expiredAt(record), () => true));
          return undefined;
        }
        if (!taken) signal?.throwIfAborted();
        if (!taken || "refused" in taken) {
          waited("new");
          // The provider's words name host paths and its settings: the runner's log alone hears them.
          if (taken) {
            keptResult = { reason: "unknown", refused: true };
            (deps.log ?? stderrLog)(`run ${launch.runId}'s kept ${record.kind} ${record.name} could not be taken back, so the claim goes on on a new one: ${taken.refused}`);
          }
          const there = await giveBack();
          keptResult = keeperResult(keptResult, there);
          return undefined;
        }
        reached = taken;
        connected = undefined;
        // Reached: the mark taken off, only while it still reads so. A row changed since is its end begun (at its time,
        // or a park or a stop marked it ending): the machine goes, so this claim never uses it, and goes on on a new one.
        // Where the run's folder is copied out of it, that copy may be all there is of its last files: the mark stays, as
        // saving, until the folder is saved whole (`saved`), so a claim cut before that leaves it to the next one. Not one
        // that only its keeper reaches, or that was handed over to this runner.
        const saves = folder === "sync" && record.from === undefined && record.runner === undefined;
        const saving = saves ? await savingKept(settings, launch.runId, taking, (await storeClock()) + SAVE_KEPT_MS, fence, launch.holder) : undefined;
        if (saving) taking = saving;
        else tookOff = !saves;
        if (!saving && (saves || !(await keptTaken(settings, launch.runId, taking)))) {
          waited("new");
          taking = undefined;
          await taken.close().catch(() => undefined);
          keptResult = expiryResult(await storeClock().then(expiredAt(record), () => true));
          return undefined;
        }
        waited("same");
        // Metered again once this claim holds its folder (after start), with what its interval says it was made with: the
        // time it was kept, and the pull that saves its folder again, are no claim's.
        const row = meter ? (await store.computerIntervals?.forRun(launch.runId).catch(() => undefined))?.find((one) => one.provider === entry.id && one.providerId === record.id) : undefined;
        const reasons = await settings.get(KEEP_FOR + launch.runId) as KeepReasons | undefined;
        const wake = reasons && reasons.id === record.id && reasons.epoch === record.epoch && reasons.for.wake;
        meterTakenBack = async () => {
          if (row) await meter?.start(entry.id, record.id, row);
          if (wake) await settings.removeIf(KEEP_FOR + launch.runId, reasons);
          const key = SAVE_TIME + launch.runId, times = await settings.get(key) as SaveTime[] | undefined;
          const last = times?.at(-1);
          if (times && last?.id === record.id && last.provider === entry.id && last.resumed === undefined) {
            const resumed = await storeClock();
            if (!await settings.replaceIf(key, times, [...times.slice(0, -1), { ...last, resumed }], fence)) throw new Error("The interval changed.");
          }
        };
        takenBack = record.id;
        if (record.commands && holds) {
          carried = carriedCommands(taken.own ?? taken.client, record.commands, await storeClock(), holds);
        }
        takenUnsaved = launch.agentId !== undefined && (await keptUnsaved(settings, { agentId: launch.agentId, runId: launch.runId }, record)) ? record : undefined;
        const removed = new Set<string>(), left = takenUnsaved ? await leftPaths(settings, launch.runId, "pickup", removed) : new Set<string>();
        deps.inheritMount?.();
        // A sandbox taken back is started again when it is lost as one this claim made (lostAware): the new one is this
        // claim's, made from this claim's spec, its folder mounted.
        const again = waitedFor(record.kind, taken) ? lostAware(taken, renewalOf(provider, entry, keys, () => specOf(entry, provider, kind, configuration, deps.signal, { gpu, size, image, keys, volumes }), folder, record.kind, record.untold)) : taken;
        keepable = { provider, entry: entry.id, kind: record.kind, computer: again, pinned: pinnedHere(entry, configuration), dials: dialsHere(entry, configuration), epoch: record.epoch, disk: record.disk };
        // Use this claim's requested network even though the parked computer carries its earlier epoch.
        outcome = launchResult({ source: "kept", kind: record.kind, reach });
        const screen = record.kind === "sandbox" ? undefined : record.kind;
        made = { id: again.id, machine: again.machine, ...(again.watch && screen ? { watch: again.watch, gone: goneOf(provider, again.id, claimLabels(launch, record.epoch), screen) } : {}) };
        madeBy = entry;
        const { os, osVersion, arch } = again.hello;
        deps.onConnected?.({ provider: entry.label, kind: record.kind, hello: { os, ...(osVersion ? { osVersion } : {}), arch }, kept: true });
        let mark = saving;
        let [stampedAt, stamping] = [now(), Promise.resolve()];
        const stampAgain = async (): Promise<void> => void (mark = await restampKept(settings, launch.runId, mark!, (await storeClock()) + SAVE_KEPT_MS, fence));
        // Apply workspace edits before the turn can reuse their paths.
        let off: Promise<boolean> | undefined;
        const savedRow = (): Promise<boolean> => (off ??= stamping.then(() => keptTaken(settings, launch.runId, mark!)));
        const putRowBack = async (): Promise<void> => {
          await stamping;
          await untakeKept(settings, launch.runId, mark!, fence, (await storeClock()) + KEEP_MS).catch(() => false);
          await taken.close().catch(() => undefined);
        };
        if (!packed && mark && !left.size && (takenUnsaved || wake)) {
          beside = {
            off: () => savedRow().catch(() => false),
            putBack: async () => {
              if (off) return false;
              folderHeld.cut?.abort(new Error("the claim's start was undone"));
              await putRowBack();
              return true;
            },
          };
        }
        return { ...again, ...(record.sharedMount ? { sharedMount: true as const } : {}), epoch: record.epoch, left, removed, ...(beside ? { beside: true as const } : {}), ...(mark ? {
          saving: () => {
            if (now() - stampedAt < SAVE_STAMP_MS) return;
            stampedAt = now();
            stamping = stamping.then(stampAgain).catch(() => undefined);
          },
          saved: savedRow,
          putBack: putRowBack,
        } : {}) };
      } catch (error) {
        await saidWaiting;
        waited(signal?.aborted ? "stopped" : "new");
        // A claim the run moved past (its take refused by its fence) makes nothing and lets nothing go: the kept machine is
        // the newest claim's to take back, never deleted here as an older claim's.
        if (error instanceof Fenced || (record.commands && !marked)) throw error;
        // A shutdown or a stop cut the wait: the box is still the run's, so its row goes back as the park wrote it. The cut can
        // come after attach resumed the box, so it is paused again first, while the row still reads taking and no claim
        // takes it. A box never resumed reads paused already, and nothing is sent.
        // One this claim still waited for was sent nothing, so there is nothing to pause; one whose row no longer reads as
        // this claim wrote it is a later claim's, and is sent nothing.
        if (signal?.aborted && taking) {
          if (vendor?.capabilities().parks === "pause" && !taking.taker?.waiting && (await stillKept(settings, launch.runId, taking))) {
            const paused = await vendor.release({ id: record.id, name: record.name }, "stop").catch((failed: unknown) => ({ ok: false as const, error: { message: failed instanceof Error ? failed.message : String(failed) } }));
            if (!paused.ok) (deps.log ?? stderrLog)(`the ${record.kind} kept for run ${launch.runId} was left running, as its pause failed: ${paused.error.message}`);
          }
          // One held past its own end while this claim took it (takeKept) has at least a whole keep from now, for the run's
          // next claim: its own end may be long over.
          const own = ownUntil(record);
          const until = taking.taker === undefined ? own : await storeClock().then((at) => Math.max(own, at + KEEP_MS), () => own);
          await untakeKept(settings, launch.runId, taking, fence, until).catch(() => false);
          // The row names this runner's listener now: let go, so its next claim is dialed and not this one.
          if (taking.from !== undefined) deps.dialHandover?.letGo(record.name);
          throw error;
        }
        // Never marked taking (its clock read or its take threw): its row may still be taken by a later claim.
        if (!marked) unsureOfKept();
        // Taken off its row, and not reached here: lost to this claim where it was pinned to another runner, its row given
        // back while that runner is there, said so. Never taken (its clock read or its take threw): who is there was never
        // read, so the new one says neither.
        const there = await giveBack().catch(() => undefined);
        if (error instanceof NetworkRefused) throw error;
        keptResult = keeperResult(keptResult, there);
        return undefined;
      } finally {
        await connected?.close().catch(() => undefined);
      }
    },
    async launch(entry, { kind, keys, configuration, image, mount, gpu, size, volumes, persistent, lazy, signal }) {
      const ownLaunch = deps.launch && (deps.launches?.(entry.id) ?? true) ? deps.launch : undefined;
      // An agent's own computer needs its agent and the store's record of it; the server's launch (--faux) keeps none.
      if (persistent && (ownLaunch || launch.agentId === undefined || store.settings === undefined)) throw ownWords("this run can't keep its agent's own computer here: start it again with persistent off");
      // A paired computer is claimed through the hub of this process (attachedProvider), never made: --faux's launch,
      // which stands in for the vendors', is not its.
      const pairedRow = paired.find((row) => row.id === entry.id);
      if (ownLaunch && !pairedRow) {
        const own = await ownLaunch(entry, { kind, keys, configuration, run: launch.runId, ...(mount ? { mount } : {}), ...(gpu ? { gpu } : {}), ...(volumes ? { volumes } : {}), ...(size ? { size } : {}), ...(signal ? { signal } : {}) });
        const ownWatch = (own as unknown as { watch?: WatchOf }).watch;
        made = { id: own.id, ...(ownWatch ? { watch: ownWatch } : {}) };
        madeBy = entry;
        outcome = launchResult({ source: "injected", previous: outcome });
        return own;
      }
      // Under a runner of its own process, through its relay: the box is routed under the run's claim (launch.claim, a
      // store Claim from each claim's launch), so a claim another runner superseded is Fenced at the route.
      const provider = pairedRow ? pairedProvider(pairedRow, deps.attached?.hub, deps.attached?.relay, launch.claim as Claim | undefined) : savesTold(await vendorProvider(entry, keys, configuration), saveFailed(entry.id));
      const outlives = pairedRow !== undefined || persistent === true;
      // A paired computer's refusals are serve's own (the attach hub's and computerd's, on the person's own machine, in
      // words that name the fix): no vendor's text, so they pass as they are.
      const saying = <T>(step: Promise<T>): Promise<T> => (pairedRow ? step.catch((error: unknown) => { throw asOwnWords(error instanceof Error ? error : new Error(String(error))); }) : step);
      if (lazy && kind === "sandbox" && !pairedRow && !persistent) return lazyLaunch(entry, provider, { keys, configuration, ...(image === undefined ? {} : { image }), gpu, size, ...(volumes ? { volumes } : {}), signal, lazy });
      // A kept machine this claim gave back (it could not take it) that the release of the older claims' computers
      // deletes has its row marked ended there: no janitor's pass is left to wait for, and the run's end removes the row
      // (forgetEnded). A paired computer is no computer of the run's own: it has no interval.
      const ended = keptResult.receipt;
      const keptGone = !pairedRow && ended && store.settings ? { id: ended.id, gone: async () => void (await finishedKept(store.settings!, launch.runId, ended)) } : undefined;
      // A resumed claim's sandbox started at the claim (resumedWithOne): the older claims' machines go first, before its
      // image, as a lazy start lets them go at the claim, so a start that fails (its image, its provider's refusal) leaves
      // none of them running while the run is handed back to try again. Whether it deleted one, else undefined.
      const releaseAt = stepNow();
      const sweptFirst = resumedWithOne && kind === "sandbox" && !pairedRow && !persistent && !keptUnsure ? (await releaseOlderClaims(provider, launch, signal, { entry: entry.id, writes, ...asking, ...(keptGone ? { keptGone } : {}) }, runs)).length > 0 : undefined;
      if (sweptFirst !== undefined) stepMarks(launch.runId, deps.log ?? stderrLog)("computer.release_older", releaseAt);
      const spec: ComputerSpec = { ...(await saying(specOf(entry, provider, kind, configuration, signal, { gpu, size, image, keys, volumes }))), ...(mount ? { mount } : {}) };
      // A paired computer is a person's own, its network theirs: the spec's network says nothing of it.
      const reach = !pairedRow && kind !== "browser" ? reachOf(spec.network) : undefined;
      // A browser makes nothing here: the run's browser tool opens each session through it, so a session lives (and is
      // booked) only while the tool holds it.
      if (kind === "browser") {
        // The run's sessions of a lower claim epoch go first, as a computer's do (the janitor's releaseOlder); the ones it
        // released, by id and when, are the browser's sweptOlder. Its sessions carry the claim's labels (specOf), so only
        // this server's run of this start's are swept.
        const serverId = launch.server;
        const swept = await saying(releaseOlderClaims(provider, launch, signal, { entry: entry.id, writes, ...asking }, runs));
        const sweptAt = new Date().toISOString();
        const sweptOlder = new Map(swept.map((ref) => [ref.id, sweptAt]));
        const savedUsage = await savedBrowserUsage(store, launch, provider);
        const opened = claimBrowser(provider, spec, serverId, startNote(entry, "browser", signal), { sweptOlder, savedUsage });
        outcome = launchResult({ source: "browser", outlives });
        madeBy = entry;
        return { id: entry.id, groups: ["cdp"], browser: opened.browser, release: opened.release };
      }
      let replaced: Replaced | undefined;
      let launched: Awaited<ReturnType<typeof ownedLaunch>> | ProviderComputer;
      /** The labels the provider lists this computer under: its owner's for the agent's own, else the run's. */
      let listedUnder = spec.labels ?? {};
      if (persistent) {
        // The agent's own: its owner (this server and the agent), and no run deadline (it outlives the run).
        const owner: ComputerOwner = { agent: launch.agentId!, server: await serverIdOf({ settings: store.settings! }) };
        listedUnder = ownerFilter(owner);
        const { lifetimeMs: _, ...owned } = spec;
        // Found and attached, or made, and connected: the provider's start, kept as its last start (provider-last-start.ts).
        launched = await noteStart(ownedLaunch(provider, launch, { ...owned, owner }, {
          store: { settings: store.settings!, agents: store.agents, ...(store.runs ? { runs: store.runs } : {}) },
          agentId: launch.agentId!,
          owner,
          provider: entry.id,
          image: configuration.image,
          size: setting ? agentComputerSize(setting) : {},
          note: deps.onComputerNote ?? (() => {}),
          tell: { ...tell, secrets: [...(tell.secrets ?? []), ...Object.values(keys)] },
          said: { provider: entry.label, kind },
          distance: distanceOf(entry, spec, image),
        }, signal), startNote(entry, kind, signal));
      } else {
        deps.onStarting?.({ provider: entry.label, kind: kind as Exclude<ComputerSettingKind, "none"> });
        // A fresh computer in place of an earlier claim's: one this claim let go of (its runner lost, a crash, a park's
        // kept one whose time passed), or one the run's journal says an earlier claim made (that claim let it go at its
        // end: a server's stop). The journal is read before anything is rented, so a read that fails leaves nothing to let
        // go. A paired computer is the same one at every claim, and is no computer of the run's own.
        const journalSays = !pairedRow && launch.epoch > 1 && (await hadOne());
        let unsaved = false;
        const creating = pairedRow ? spec : { ...spec, labels: labelsOfLaunch() };
        const choice = entry.gpuShapes && store.settings && !pairedRow ? await takeChoice(store.settings, launch.runId, entry.id) : undefined;
        const fresh = await saying(noteStart(providerLaunch(provider, launch, creating, signal, pairedRow ? { writes: intervalWrites(undefined), entry: entry.id, kind } : { writes, entry: entry.id, kind, undeleted: asking.undeleted, ...(choice ? { choice } : {}), ...(meter ? { meter } : {}), ...(runs ? { runs } : {}), ...(sweptFirst !== undefined || keptUnsure ? { olderGone: true as const } : keptGone ? { keptGone } : {}) }, deps.log ?? stderrLog, (words) => (deps.stopRun ?? stopRun)(words), { distance: distanceOf(entry, spec, image), ...(kind === "phone" && !pairedRow ? { look: deps.screenLook ?? SCREEN_LOOK } : {}), ...(pairedRow ? { retry: NO_LAUNCH_RETRY } : deps.launchRetry ? { retry: deps.launchRetry } : {}), secrets: [...(tell.secrets ?? []), ...Object.values(keys)], attaches, heal: healOf(entry, provider, keys), ...(deps.onComputerNote ? { onProgress: deps.onComputerNote } : {}), ...(deps.archilTakeOver ? { takeOver: deps.archilTakeOver } : {}), force: forcedMount(deps, launch.runId, entry.id, () => (unsaved = true)) }), pairedRow ? undefined : startNote(entry, kind, signal)));
        // A sandbox the claim made is started again when its provider loses it mid-run (lostAware): never a paired
        // computer, nor a desktop or a phone (a person may hold or watch it), nor the agent's own (persistent, above). Each
        // is waited for all the same when its connection dies.
        const releasedOlder = sweptFirst === true || fresh.releasedOlder;
        // A new one in place of a lost one starts from the image this one did (a stale pin's rebuild, where it healed one).
        const startedWith = withImage(spec, fresh.startedFrom);
        const held = !pairedRow && waitedFor(kind, fresh) ? lostAware(fresh, renewalOf(provider, entry, keys, async () => startedWith, mount?.kind, kind)) : fresh;
        launched = held;
        if (!pairedRow && (kind === "desktop" || kind === "phone" || kind === "sandbox")) keepable = { provider, entry: entry.id, kind, computer: held, pinned: pinnedHere(entry, configuration), dials: dialsHere(entry, configuration), epoch: launch.epoch, disk: undefined };
        if (!pairedRow && (releasedOlder || journalSays || unsaved || provesReplacement(keptResult))) {
          const { folder: heldAs, ...found } = folderAfter(kind as MadeKind, mount?.kind);
          replaced = { ...replacementOf(keptResult, kind as MadeKind, heldAs), ...found, ...(unsaved ? { unsaved: true } : {}) };
        }
      }
      outcome = persistent
        ? launchResult({ source: "persistent", reach })
        : pairedRow
          ? launchResult({ source: "paired" })
          : launchResult({ source: "fresh", kind: kind as MadeKind, reach, replaced });
      made = { id: launched.id, machine: launched.machine, ...(launched.watch ? { watch: launched.watch, ...(kind === "desktop" || kind === "phone" ? { gone: goneOf(provider, launched.id, listedUnder, kind) } : {}) } : {}) };
      madeBy = entry;
      const { os, osVersion, arch } = launched.hello;
      deps.onConnected?.({ provider: entry.label, kind: kind as Exclude<ComputerSettingKind, "none">, hello: { os, ...(osVersion ? { osVersion } : {}), arch }, ...(replaced ? { replaced } : {}) });
      return launched;
    },
  };

  /** A park the claim cannot use because the computer is off or the account changed. Only
   *  endKept's compare-and-set lets us delete the box and remove its mount. A failed or
   *  timed-out delete or revoke leaves the row ending for the janitor. */
  const endKeptNow = async (oldRegion?: string, record = kept): Promise<void> => {
    kept = undefined;
    const settings = store.settings;
    const entry = record && kinds.PROVIDERS.find((one) => one.id === record.provider);
    if (!record || record.ended || !settings || !entry) return;
    const secrets = new Set<string>();
    const mountedCommand = record.commands !== undefined && record.folder === "archil";
    if (record.commands?.saving) {
      await waitForCommand(record);
      return;
    }
    const remove = async () => {
      if (oldRegion !== undefined) {
        // The new claim cannot inherit this mount. Use the janitor's account and revocation
        // paths with the disk and epoch saved by the old claim.
        const { env, mountControl } = deps.archilCleanup?.() ?? { env: {} };
        const { sealKey } = deps;
        const computers = { ...deps, keyOf: readKey };
        const options = await cleanupProviderOptions(entry.id, oldRegion, { store, computers, env, sealKey }, key => secrets.add(key));
        if (!options.ok) throw new Error(options.error.message);
        const make = Object.hasOwn(deps.providers, entry.id) ? deps.providers[entry.id] : undefined;
        if (!make) throw new Error(`No provider for ${entry.id}`);
        const provider = withFolderRelease(await make(options.options, { ledger: storeLedger(store.computerLedger, entry.id) }), entry.id, store, launch, { log: deps.log, now, bookedUntil, mounted: record.sharedMount === true });
        if (await deleteKept(provider, record, mountedCommand ? mountGone(record) : undefined)) await writes.ended(entry.id, record.id);
        if (!mountedCommand && record.folder === "archil") {
          const revoke = keptMountRevoke({ verify: deps.keepsUnsaved, settings, sealedKeys: store.sealedKeys, env, sealKey, mountControl }, storeClock, secrets);
          await revoke(launch.runId, record, deps.signal);
        }
        return;
      }
      if (record.commands) {
        const provider = await vendorProvider(entry, await side.keysOf(entry.id), {});
        if (await deleteKept(provider, record, mountedCommand ? mountGone(record) : undefined)) await writes.ended(entry.id, record.id);
        return;
      }
      deps.inheritMount?.();
      try {
        const provider = await vendorProvider(entry, await side.keysOf(entry.id), {});
        if (await deleteKept(provider, record)) await writes.ended(entry.id, record.id);
      } finally {
        await deps.revokeMount?.();
      }
    };
    try {
      const ended = await endKept(settings, launch.runId, record, () => bounded(KEPT_DELETE_MS, remove(), deps.signal), fence, mountedCommand || oldRegion !== undefined);
      if (ended && record.commands && !mountedCommand) await clearReasons(settings, launch.runId, record);
      if (mountedCommand) {
        if (!ended) throw unavailable("The previous computer is still releasing the run's folder.");
        await clearReasons(settings, launch.runId, record);
      }
    } catch (error) {
      if (error instanceof Fenced) throw error;
      if (mountedCommand) throw unavailable("The previous computer is still releasing the run's folder.");
      const why = redactedProviderText(error instanceof Error ? error : String(error), [...secrets]);
      (deps.log ?? stderrLog)(`the ${record.kind} kept for run ${launch.runId} was left for the janitor's next pass: ${why}`);
    }
  };
  // "computer" is the release-only claim (lettingKeptGo), never a denied kind. It runs no tools.
  const checkNetwork = launch.egress === RUN_EGRESS_NONE && deps.turnedOff !== "computer";
  const setting = deps.turnedOff && !checkNetwork ? undefined : await settingOf(launch, store);
  const asked: ComputerSetting = setting ?? { kind: "none" };
  const configured = runShellOf(asked, deps.mode, kinds, deps.noExec);
  // A pane and an agentless hold have no shell elsewhere. Otherwise dropping the computer can move bash
  // to serverless exec. Keep the offline computer in that case, with the tool denials still enforced by the gate.
  const without: ShellPlace = deps.commandsHereOnly || deps.noFolder ? "none" : shellPlaceOf(false, deps.mode, deps.noExec);
  const denied = deps.turnedOff ?? (setting && (await deniedKind(launch, setting, store, configured)));
  const off = checkNetwork && without === "local" ? undefined : denied;
  if (checkNetwork) {
    const harness = launch.harness ?? harnessOfBody((launch.revisionId ? (await store.agents.revision(launch.revisionId))?.body : undefined) ?? {});
    const why = noNetworkRefusal({ harness, ownPrograms: deps.ownPrograms?.(harness) ?? true, setting: asked, entry: kinds.PROVIDERS.find((one) => one.id === asked.provider), shell: off ? without : configured });
    if (why !== undefined) throw new NetworkRefused(why);
  }
  // A denial can leave the offline computer running. Check the pack before releasing any kept computer.
  const recorded = launch.packedFolder && store.settings && await packRecorded(store.settings, launch.runId);
  const packedOff = "This run's computer is turned off. Its files are kept, but the run can't go on without it.";
  if (recorded && off) throw unavailable(packedOff);
  if (recorded && !deps.packDisk) throw unavailable(PACK_UNREADABLE);
  if (kept?.region !== undefined && kept.region !== regionOf(kept.provider, kept.folder)) await endKeptNow(kept.region);
  if (deps.turnedOff && off) {
    deps.onComputerNote?.(computerStillOffWords(deps.turnedOff));
    await endKeptNow();
    return { computer: undefined, off: true, release: noop };
  }
  // The run row is authoritative even when all tenants share the same inline agent. Never send its raw workspace
  // name to a vendor. The claim's existing unique identity still controls recovery and release on every adapter.
  const owner = deps.noFolder && store.runs ? await store.runs.workspace(launch.runId) : null;
  if (owner === undefined) throw unavailable("The held computer's owner could not be read. No computer was started.");
  const labelsOfLaunch = () => ({ ...claimLabels(launch), ...(owner === null ? {} : { "agentrun.workspace": ownerTag(owner) }) });
  if (setting && namesPaired(setting) && setting.provider !== own?.id) {
    const workspace = await claimWorkspaceOf(launch, store);
    // A held computer can have a workspace of its own. A grant requires the run and agent to share the owner.
    const agentOwner = launch.agentId === undefined ? undefined : await store.agents.workspace(launch.agentId);
    if ((typeof workspace === "string" || typeof agentOwner === "string" || (store.runs && workspace === undefined)) &&
        (deps.noFolder || agentOwner !== workspace || !grantsEmbedded(deps.embeddedGrant, workspace, setting) ||
         !grantedDevice(deps.embeddedGrant, paired.find(row => row.id === setting.provider)))) {
      throw unavailable((deps.attached?.owned ? notOwnedWords : scopedPairedWords)(setting.provider));
    }
  }
  // Programs it needs (computer.needs) are checked in a sandbox's box alone: a setting that needs them and is any other
  // kind is refused before anything is rented, never run without them.
  const needs = (setting as { needs?: readonly string[] } | undefined)?.needs;
  if (needs?.length && setting?.kind !== "sandbox") {
    const label = setting?.provider ? kinds.PROVIDERS.find((one) => one.id === setting.provider)?.label ?? setting.provider : undefined;
    throw unavailable(needsNoSandboxWords(needs, setting?.kind === "none" || !setting ? "none" : `a ${setting.kind}${label ? ` on ${label}` : ""}`));
  }
  // A computer every tool of which is set to deny (tool-gate.ts computerDenied) serves the run nothing: none is started,
  // nothing is rented or checked, and the run goes on without it, its timeline saying why.
  if (off) {
    deps.onSandbox?.(denial("computer_denied"));
    deps.onComputerNote?.(computerDeniedWords(off));
    await endKeptNow();
    return { computer: undefined, off: true, release: noop };
  }
  // Its named volumes as their owner's at the provider (volume-owner.ts): another owner's volume of a name is never its.
  const owned = setting?.volumes === undefined ? setting : { ...setting, volumes: ownedVolumes(setting.volumes, await volumeOwnerOf(launch, store)) };
  const resolved = await resolveComputer(owned, deps.mode, kinds, side, { noFolder: deps.noFolder === true, ...(deps.servesOwner ? { servesOwner: deps.servesOwner } : {}) });
  if ("refused" in resolved) throw unavailable(resolved.refused);
  if (recorded && resolved.folder !== "sync") throw unavailable(PACK_UNREADABLE);
  // The new provider cannot read the previous computer's uncopied bytes.
  // Wait for a copy already under way. Otherwise tell this turn what was lost.
  if (kept?.commands && kept.folder === "sync" &&
      (kept.kind !== resolved.kind || kept.provider !== resolved.provider || kept.folder !== resolved.folder)) {
    if (!kept.commands.saving) interrupted = [lostCommands(kept.commands)];
    await endKeptNow();
  }
  // A computer of the agent's that is lost may still write its folder: no other one starts until it has ended.
  if (store.settings && launch.agentId !== undefined && resolved.kind !== "none" && (await hasLost(store.settings, launch.agentId))) {
    if (deps.waitsForOlder === false) throw unavailable(olderWaitsEnd);
    const wait = await olderWait(store.settings, { runId: launch.runId, turn: (launch.claim as { turn?: number } | undefined)?.turn, now: now(), lost: true });
    if (wait.first) deps.onComputerNote?.(OLDER_WAITS_WORDS);
    // `lostWait`: past its time even a run that never worked rests (adapter-loop.ts).
    throw Object.assign(unavailable(wait.words), { lostWait: true as const });
  }
  if (deps.wholeDisk) {
    const entry = kinds.PROVIDERS.find((one) => one.id === resolved.provider);
    if (!entry || !mountsDisk(entry, resolved.folder, settingOptions(entry.id, deps.settings ?? {}, table))) {
      throw unavailable(cantMountWords(resolved.kind === "none" ? "the runner, with no computer of the run's own," : `its computer (a ${resolved.provider} ${resolved.kind})`));
    }
  }
  // A computer kept with the other mount isn't used: it ends, saved first, and is gone before another starts. What still
  // runs in it is ended with it, and said as any command is whose computer was lost.
  let cutCommands: readonly string[] | undefined;
  if (kept && otherMount(kept)) {
    const old = kept;
    if (old.commands && !old.commands.saving) cutCommands = lostCommands(old.commands).commands;
    await endKeptNow();
    const row = await readKept(store.settings!, launch.runId);
    if (row?.id === old.id && !row.ended) throw unavailable("The previous computer is still releasing the run's folder.");
  }
  if (resolved.kind === "none") return { computer: undefined, release: noop, ...(interrupted ? { missed: interrupted } : {}) };
  // The program its provider runs on this machine (the phone's adb) is checked before anything is rented.
  const hostRefusal = resolved.provider ? deps.hostWhy?.(resolved.provider) : undefined;
  if (hostRefusal) throw unavailable(`This agent's computer is a ${resolved.kind} on ${resolved.provider}, and this runner cannot run it: ${hostRefusal.replace(/[.!?]+$/, "")}.`);

  // The run's mount credential (Mode 2), minted when the mount was made: removed with the computer, or at once when the
  // start fails after it was minted.
  const revoke = async (): Promise<void> => { await deps.revokeMount?.(); };
  // A sandbox starts at the run's first call of it (lazyLaunch), unless something needs it now: the run's hold or a
  // checkout (startNow), programs to check in it (needs), the agent's own kept between runs (persistent), a paired
  // computer, the server's own launch (--faux), or a computer an earlier claim kept at the park (taken back, or let go
  // by this claim's launch). Any other kind starts now (a browser makes nothing until its tool opens a session).
  const provider = resolved.provider;
  // A run whose turn was cut and is resumed here (its claim taken over from a lost runner, or handed back: from running,
  // a later epoch) whose journal says an earlier claim made it a sandbox needs one again, so it starts at the claim: a
  // provider that refuses it then refuses before anything of the turn runs on this claim, and the run is handed back to
  // try again later (runner.ts computerRefusedBack) rather than failed at a tool call mid-turn.
  const resumedWithOne = resolved.kind === "sandbox" && launch.epoch > 1 && resumedClaim(launch) && (await hadOne());
  if (launch.packedFolder && resolved.folder === "sync" && deps.packDisk) {
    if (!store.settings || !runs || !launch.agentId || !deps.redact) throw unavailable("The run cannot open its packed folder.");
    packed = packedFolder({
      disk: deps.packDisk, store: store as Store, agent: launch.agentId, claim: fence, redact: deps.redact,
      note: deps.onComputerNote, moved: () => { folderHeld.moves = (folderHeld.moves ?? 0) + 1; },
      watching: () => copying, holds: mayWrite,
    });
  }
  const lazy = !packed && resolved.kind === "sandbox" && provider !== null && !resumedWithOne && !deps.startNow && !needs?.length && setting?.persistent !== true && kept === undefined && !paired.some((row) => row.id === provider) && !(deps.launch && (deps.launches?.(provider) ?? true)) && !(launch.epoch > 1 && (await deps.refusedLast?.()));
  let started: Awaited<ReturnType<typeof resolved.start>>;
  try {
    // The mount check carries the claim's epoch (a disk read-back under another epoch is refused) unless it names one.
    const disk = diskOf();
    if (packed && !disk) throw unavailable(PACK_UNREADABLE);
    // Links and modes an earlier run's folder brought that this disk could not make itself (runner/earlier-folder.ts).
    const { settings } = store;
    const copied = settings && deps.mode === 2 && deps.noExec !== undefined ? await settings.get(earlierFolderKey(launch.runId)) : undefined;
    const unmade = settings && folderUnmade(copied) ? async () => { await settings.replaceIf(earlierFolderKey(launch.runId), copied, { ...(copied as object), unmade: false }, fence); } : undefined;
    const withoutSave = async () => {
      const row = await runs?.get(launch.runId);
      return !!row && row.startedAt === launch.startedAt && !!(await releaseMode(store, row));
    };
    started = await resolved.start({ withoutSave, ...(packed ? { packed } : {}), ...(unmade ? { unmade } : {}), ...(deps.folderMounted ? { mounted: deps.folderMounted } : {}), workspace: deps.workspace, check: { ...deps.check, epoch: deps.check.epoch ?? launch.epoch }, ...(disk ? { store: disk } : {}), held: folderHeld, tell, ...(lazy ? { lazy: true as const } : {}), ...(deps.mode === 2 && deps.noExec === undefined ? { metaOnDisk: true as const } : {}), ...(lazy ? { signal: deps.signal ? AbortSignal.any([deps.signal, startCut.signal]) : startCut.signal } : deps.signal ? { signal: deps.signal } : {}), ...(deps.releaseCopy ? { copyBounds: deps.releaseCopy } : {}), ...(deps.onCopyLost ? { copyLost: deps.onCopyLost } : {}), ...(deps.redact ? { redact: deps.redact } : {}), ...(deps.close ? { close: deps.close } : {}) });
  } catch (error) {
    await startFailed(error);
    const { left, entry } = olderLeft ?? { left: [], entry: "" };
    if (!store.settings || deps.waitsForOlder === false || deps.signal?.aborted || !waitsFor(left, entry)) throw error;
    const wait = await olderWait(store.settings, { unsaved: left.some(one => one.left), runId: launch.runId, turn: (launch.claim as { turn?: number } | undefined)?.turn, now: now() });
    if (wait.first) deps.onComputerNote?.(OLDER_WAITS_WORDS);
    throw unavailable(wait.words);
  }
  // The run has its computer: its next wait, in this turn too, has its own time.
  if (started.computer && launch.epoch > 1) await store.settings?.remove(olderComputerKeyOf(launch.runId)).catch(() => undefined);
  /** A start that fails once its computer is there: the computer goes, but for one whose folder is still to be saved. */
  const undone = async (): Promise<void> => {
    if (!(await beside?.putBack())) await started.release().catch(() => undefined);
  };
  try {
    await meterTakenBack?.();
  } catch (error) {
    await undone();
    await meter?.stopAll().catch(() => undefined);
    await revoke().catch(() => undefined);
    throw error;
  }
  const computer = started.computer;
  let unwatch: (() => void) | undefined;
  // A run whose computer mounts the disk: one whose mount is gone is lost, its disk user taken back and it ended.
  if (deps.wholeDisk && launch.agentId !== undefined && store.settings) {
    const agentId = launch.agentId, settings = store.settings, cwd = `${WORKSPACE}/${agentKey(agentId)}`;
    unwatch = watchMount({
      ...(deps.mountLookMs === undefined ? {} : { everyMs: deps.mountLookMs }),
      look: async () => {
        if (keepable?.kind !== "sandbox" || lettingGo) return undefined;
        const answer = await (keepable.computer as ProviderComputer & { readonly client: ComputerClient }).client.call("files.stat", { path: cwd }, { signal: AbortSignal.timeout(10_000) });
        return answer.ok ? true : answer.error.code === "stale" ? false : undefined;
      },
      reaches: async () => deps.workspace.list(".").then(() => true, () => false),
      gone: async () => {
        const lost = keepable;
        if (!lost || lettingGo) return;
        const ref = lost.computer.ref;
        await noteLost(settings, { agentId, runId: launch.runId, startedAt: launch.startedAt, provider: lost.entry, id: ref.id, since: now(), epoch: launch.epoch, gone: true });
        await deps.revokeMount?.().catch(() => undefined);
        (deps.log ?? stderrLog)(`run ${launch.runId}: the shared disk is no longer mounted in its computer ${ref.name}, so it is ended with no save`);
        await lost.provider.release(ref, "delete", { withoutSave: true });
      },
    });
  }
  // What the agent needs its sandbox to have (computer.needs): asked of the box it started, before anything of the run
  // reaches a model. A box that lacks one, or that could not be asked, is let go and the run ends in words: never a run on
  // a box without what its work needs.
  if (needs?.length) {
    // A sandbox setting whose start gave no sandbox is no box to check: refused as one that could not be asked.
    const answer = computer?.kind === "sandbox" ? await missingNeeds(computer.computer.client, needs, deps.signal) : { unchecked: "its start gave no sandbox" };
    if ("unchecked" in answer || answer.missing.length > 0) {
      await undone();
      await meter?.stopAll().catch(() => undefined);
      await revoke().catch(() => undefined);
      throw unavailable(needsWords(answer, needs, kinds.PROVIDERS.find((one) => one.id === resolved.provider)));
    }
  }
  // A desktop's or a phone's: its hold, parking the run's ports while a person holds it, and its live view, proxy-only (no
  // vendor's URL reaches a person), opened under this claim. A fenced open is a lost claim. The release ends the hold.
  let endHold: () => void = () => {};
  let hold: RunHold | undefined;
  let held: HeldComputer | undefined;
  let view: { close(why: ViewEnd): unknown } | undefined;
  // The agent asks for a video of the screen (computer.record): the desktop's or phone's, through a watch of the
  // recorder's own while this claim holds it; each browser session's, through its live view's (the run's browser tool).
  const recordings: Recording[] = [];
  const record = deps.recordings && setting?.record === true
    ? (watch: RecordWatch, tag: string, kind: RecordInput["kind"]): Recording => {
        const one = startRecording({ ...deps.recordings!, watch, tag, kind });
        recordings.push(one);
        return one;
      }
    : undefined;
  const runComputer = computer?.kind === "browser" && record ? { ...computer, browser: { ...computer.browser, record: (id: string, watch: RecordWatch) => record(watch, id, "browser") } } : computer;
  if (computer && (computer.kind === "desktop" || computer.kind === "phone")) {
    const theHold = computerHold();
    if (deps.openComputerView && made?.watch) {
      const watch = made.watch;
      const input = computer.kind === "desktop" ? "desktop" : phonePlatform(made.machine, madeBy);
      const opened = await deps.openComputerView({ store, sealKey: deps.sealKey, claim: launch.claim ?? { runId: launch.runId, epoch: launch.epoch }, kind: computer.kind, input, tag: made.id, watch, hold: theHold, ...(made.gone ? { gone: made.gone } : {}) });
      if (!opened.ok) {
        await started.release().catch(() => undefined);
        await meter?.stopAll().catch(() => undefined);
        await revoke().catch(() => undefined);
        if (opened.refused === "fenced") throw claimLost(`run ${launch.runId}'s claim (epoch ${launch.epoch}) is no longer this runner's, so its ${computer.kind} was released: ${opened.message}`);
        throw unavailable(`the ${computer.kind}'s live view could not be opened: ${opened.message}`);
      }
      view = opened.view;
    }
    if (record && made?.watch) record(made.watch, made.id, computer.kind);
    // The run's end closes the hold (workspace/computer-hold.ts close()): a take in force ends `released` (the computer
    // goes; the composer's `ended` ViewEnd maps onto it), the agent's open ask is let go at once, and nothing is taken after.
    endHold = () => theHold.close();
    hold = (ports) => heldHands(ports as never, theHold);
    held = { kind: computer.kind, hold: theHold };
  }
  // Keep the work with its caller. Release can join a pending reservation, and
  // a caller arriving after a leave or park has published its close joins that
  // same promise, including a failure.
  const closing = new ClaimRelease();
  /** The final sync made before the run's end or park (finalSync), once asked: whether it has answered, and how. */
  let finalTaken: FinalTaken | undefined;
  /** Why the park's keep's own copy of the folder did not land (keepRow), once it did not. */
  let lostAtKeep: LostCopy | undefined;
  /** This claim's end where the run's next claim has its computer already (keepWithdrawn): the live view, the hold and the
   *  connection end and the time is booked, and the machine, its mount credential and its folder are left as they are.
   *  Nothing is asked of the machine from here. */
  const leftToNext = async (why: ViewEnd): Promise<void> => {
    folderHeld.cut?.abort(new Error("the run's computer is its next claim's"));
    await Promise.all(recordings.map((one) => one.stop(typeof why === "object" ? "parked" : why)));
    await Promise.resolve(view?.close(why)).catch(() => undefined);
    endHold();
    keepable?.computer.keep?.(true);
    await Promise.resolve(keepable?.computer.close()).catch(() => undefined);
    await meter?.stopAll();
    await Promise.all(recordings.map((one) => one.kept()));
  };
  /** This claim took its keep's row off itself: no later claim has the computer. */
  let withdrawn = false;
  const nextHasIt = async (row: Kept): Promise<boolean> => !(withdrawn = await keepWithdrawn(store.settings!, launch.runId, row));
  // A later claim that took the kept computer back counts its time from there. What this one's ledger refused is owed up
  // to when its row was last written, while it held the run: each second of the computer is one claim's.
  owedTo = async (providerId, to) => {
    const reserved = await closing.reserved();
    if (reserved?.row.id !== providerId || !store.settings || withdrawn) return to;
    const row = await readKept(store.settings, launch.runId).catch(() => undefined);
    const own = row?.id === reserved.row.id && row.until === reserved.row.until && row.taking === undefined;
    return own ? to : Math.min(to, reserved.stamped);
  };
  let watching: (() => Promise<void>) | undefined;
  const letGo = (why: ViewEnd, beforeLetGo?: BeforeLetGo): Promise<void> => {
    lettingGo = true;
    return closing.release(async () => {
      // A row written for a park that never followed (the run's timeline refused its keep line: a lost claim) is taken
      // off, only while it reads as written: its machine goes here, and a row naming this live runner would keep a later
      // claim's park from keeping anything (keepKept).
      // One no longer this claim's (the next claim has the machine) lets nothing go.
      const reserved = await closing.reserved();
      if (watching && reserved && store.settings && await stillKept(store.settings, launch.runId, reserved.row)) {
        const run = await runs?.get(launch.runId);
        if (run?.state === "ended" && (run.outcome === null || run.outcome === "completed")) return watching();
      }
      if (reserved && store.settings && (await nextHasIt(reserved.row))) return leftToNext(why);
      if (!reserved && beside && !(await beside.off())) return leftToNext(why);
      // Here, and no sooner: the computer is this release's to let go, and still answers. A step that fails (one past its
      // limit, a run's process that is gone) never keeps it.
      if (typeof beforeLetGo === "function") {
        letGoFound = (await beforeLetGo().catch((error: unknown) => {
          (deps.log ?? stderrLog)(`run ${launch.runId}'s step before its computer was let go failed: ${error instanceof Error ? error.message : String(error)}`);
          // One that failed with no word of the computer (a run's process that is gone): its sign of life says.
          return (error as { found?: LetGoFound } | undefined)?.found ?? (deps.close?.closing() ? { askMs: LET_GO_ASK_MS } : {});
        })) ?? {};
      }
      await Promise.all(recordings.map((one) => one.stop(typeof why === "object" ? "parked" : why)));
      await Promise.resolve(view?.close(why)).catch(() => undefined);
      endHold();
      if (settings && reserved && watching) await clearReasons(settings, launch.runId, reserved.row);
      if ((unsavedKeep || leftAtPark) && settings) await dropUnsaved(settings, launch.runId, unsavedKeepKeyOf(launch.agentId!, launch.runId)).catch(() => undefined);
      if (made === undefined) startCut.abort(new Error("the claim let its computer go"));
      try {
        await started.release();
      } finally {
        // A computer whose delete failed is held by no claim from here: its time is booked up to now, and no more.
        await meter?.stopAll();
        // The turn's count of failed starts ends with it, not with a runner that closes or has lost the run.
        if (!deps.close?.closing() && (await holds?.().catch(() => false)) !== false) await starts.done();
        await revoke();
        // Its recordings' files put on the run's disk (Mode 2) after the computer went, so neither the computer nor its
        // time waits on an upload; the claim's release still does, so the runner never goes before they are there.
        await Promise.all(recordings.map((one) => one.kept()));
      }
    });
  };
  const release = (why: ViewEnd = "released", beforeLetGo?: BeforeLetGo): Promise<void> => {
    carried?.stop();
    unwatch?.();
    return letGo(why, beforeLetGo);
  };
  // A park keeps the desktop, phone or sandbox this claim made or took back, while the claim still holds it (park(): one its
  // release already let go is not). A sandbox made at the run's first call of it is keepable once made: before, a park
  // keeps nothing, and the run's next claim starts its sandbox at its first call again. One that was lost, or is not this
  // claim's any more, is never kept: a kept one is deleted at its keep's end.
  const keepsNow = () => (computer && keepable && store.settings && !keepable.computer.lost?.() ? keepable : undefined);
  const settings = store.settings;
  /** This runner's hand-over for what this claim would keep, where it is a machine that dials (never this host's). */
  const handoverOf = (keeps: ReturnType<typeof keepsNow>): DialHandover | undefined => (keeps?.pinned === true && keeps.dials ? deps.dialHandover : undefined);
  /** Whether the folder a park for `cause` would keep is on its disk, its last copy made here where none was before, once.
   *  Always true at a runner's shutdown, which keeps the computer whatever that copy answered. */
  let landing: Promise<boolean> | undefined;
  const landed = (cause?: ParkCause | "unsaved", closeCut?: AbortSignal): Promise<boolean> =>
    (landing ??= (async () => {
      // A final sync made before this park (finalSync, the spec's beforeRelease) that failed, or that has not answered
      // (its hook gave up at its deadline): the folder it would keep did not land, and a sync now would queue behind the
      // hung one (syncOf), so the park keeps nothing and lets the computer go, never waiting on it. A runner's shutdown
      // keeps it, whether that sync failed or has not answered: the computer holds what did not land, and the claim that
      // takes it back pulls the folder whole (pullFolder).
      // One kept for what that sync left (keepUnsaved) is kept as it is.
      if (cause === "unsaved") return true;
      if (packed) return cause === "shutdown" || finalTaken?.answered === "ok" || finalTaken?.over === true;
      // Nor is one taken back for such files let go before they are saved.
      if (beside && folderHeld.folder === undefined) return true;
      const cut = cause === "shutdown" && finalTaken !== undefined && finalTaken.answered !== "ok";
      if (finalTaken && finalTaken.answered !== "ok" && !cut) return leftToSave(finalTaken.over === true);
      // Only a shutdown bounds the mount's listing more tightly. Both passes then yield to the close's cut.
      // The computer still holds the folder, and a later claim can record the mount or pull the synced folder whole.
      // One that did not land is logged here, whoever asked for the keep (a shutdown's park comes after its journal's
      // seal, where the run can be told nothing), and answered to the loop's park, which says it on the run
      // (finalSync.lostAtKeep).
      if (cut) {
        // Nothing to wait for: the final sync had its time.
      } else if (resolved.folder !== "archil" && started.final && started.sync) {
        lostAtKeep = await lostWithin(started.sync, FINAL_SYNC_MS, closeCut);
        if (lostAtKeep) {
          (deps.log ?? stderrLog)(finalSyncFailedLine({ run: launch.runId, provider: resolved.provider ?? "none", code: lostAtKeep.code, deadlineMs: FINAL_SYNC_MS, ...(lostAtKeep.leftOut === undefined ? {} : { leftOut: lostAtKeep.leftOut }), ...(lostAtKeep.changing ? { changing: true } : {}) }));
          if (cause !== "shutdown") return leftToSave(lostAtKeep.leftOut !== undefined);
        }
      } else if (started.sync) {
        if (cause !== "shutdown") return (await started.sync()).ok;
        const lost = await lostWithin(started.sync, SHUTDOWN_RECORD_MS, closeCut);
        if (lost) (deps.log ?? stderrLog)(logLine("mount_kept_unrecorded", { run: launch.runId, provider: resolved.provider ?? "none", level: "warn", code: lost.code }));
      }
      return true;
    })());
  let leftAtPark = false;
  const leftToSave = async (over: boolean): Promise<boolean> => {
    if (!deps.keepsUnsaved || over) return false;
    const why = await unsavedRefused(true).catch(() => "store_failed");
    if (why !== undefined) sayUnsaved(why);
    return (leftAtPark = why === undefined);
  };
  /** The park's row written, once: a synced folder's delta landed first (an Archil mount's modes and links recorded; one
   *  that does not land keeps nothing), but at a runner's shutdown, where the row comes first and the park lands the
   *  delta after it; then the keep's end stamped on the store's clock (the one the claim rule's pin,
   *  every claim's take-back and every janitor judge it by: a runner whose clock is off from the store's never moves it)
   *  and the row written, never over a row pinned to another runner still there (keepKept: that runner's end compares
   *  it). What is written in the folder after the delta landed is the disk's only if a claim takes it back (pullFolder).
   *  Every write is under this claim (keepKept's claim, the store's fence): one that lost the run by now (its lease ran
   *  out, another claim may have parked and kept since) writes and marks nothing. No clock read, no row, a row this park
   *  may not write over, or a claim fenced: undefined, and the park keeps nothing. */
  const keepRow = (deadline?: number, handover?: DialHandover, cause?: ParkCause | "unsaved", commands?: Commands): Promise<Reservation | undefined> =>
    closing.reserve(async () => {
      if (!closing.available(keepsNow()) || !settings) return undefined;
      // A shutdown's row waits for no copy: the computer is kept whatever that answers, and a runner ended before it
      // answers has the row written.
      if (cause !== "shutdown" && !(await landed(cause))) return undefined;
      const keeps = closing.available(keepsNow());
      if (!keeps) return undefined;
      // Its own row, where the folder's save beside the turn is still to come, makes way for the keep's.
      if (beside && !(await beside.off())) return undefined;
      try {
        const at = await storeClock();
        const stamped = now();
        // What is left of the deadline, reckoned now, after the awaits above, on the clock it was given on (`now`; the
        // runner's, across the run's child too). The row's `until` is on the store's clock: `at` was read just before
        // `stamped`, so a deadline D on this host's clock is at + (D - stamped) on the store's, whatever their skew.
        const most = handover ? HANDOVER_KEEP_MS : KEEP_MS;
        const ms = commands ? Math.min(LEASE, ...commands.items.map(p => p.until - at))
          : Math.min(most, deadline === undefined ? most : Math.max(0, deadline - stamped), leftAtPark && gpuKept ? UNSAVED_GPU_KEEP_MS : most);
        const ref = keeps.computer.ref;
        const disk = resolved.folder === "archil" ? keeps.disk ?? deps.mountDisk?.() : undefined;
        if (commands && resolved.folder === "archil" && !disk) return undefined;
        const region = regionOf(keeps.entry, resolved.folder);
        const row = await keepKept(settings, launch.runId, { commands, provider: keeps.entry, kind: keeps.kind, id: ref.id, name: ref.name, epoch: keeps.epoch, until: at + ms, ...(started.sharedMount ? mountedAs() : {}), ...(resolved.folder ? { folder: resolved.folder } : {}), ...(disk ? { disk } : {}), ...(region ? { region } : {}), ...(keeps.kind === "sandbox" ? { daemon: daemons.get(ref.id) ?? keeps.provider.version, methods: KEPT_METHODS } : {}), ...(handover ? { from: handover.holder } : keeps.pinned && launch.holder ? { runner: launch.holder.runner, incarnation: launch.holder.incarnation } : {}), started: launch.startedAt, ...stillUntold(keeps.computer) }, { ...(store.runners ? { runners: store.runners } : {}), ...(launch.holder ? { self: launch.holder } : {}) }, fence);
        if (row && leftAtPark) {
          const why = await noteLeft(row).catch(() => "store_failed");
          sayUnsaved(why);
          if (why !== undefined) {
            leftAtPark = false;
            await dropUnsaved(settings, launch.runId, unsavedKeepKeyOf(launch.agentId!, launch.runId)).catch(() => undefined);
            await keepWithdrawn(settings, launch.runId, row);
            return undefined;
          }
        }
        return row ? { row, stamped, keepMs: ms } : undefined;
      } catch {
        return undefined;
      }
    });
  /** Whether the row was written as the runner began to close, before the folder's last copy. */
  let ahead = false;
  /** `kept`, a row written before the folder's last copy, once that copy was made or given up: its time counted again
   *  from now, or no later than `deadline`. The computer is kept whatever the copy answered, for the runner closes. Any
   *  other row comes after its copy, and stands as it is. */
  const landedAfter = async (kept: Reservation | undefined, cause: ParkCause, deadline?: number, cut?: AbortSignal): Promise<Reservation | undefined> => {
    if (!kept || !settings || !(ahead || cause === "shutdown")) return kept;
    await landed(ahead ? "shutdown" : cause, cause === "shutdown" ? cut : undefined);
    if (!ahead || (stampedAfter && deadline === undefined)) return kept;
    stampedAfter = true;
    try {
      const at = await storeClock();
      const stamped = now();
      const keepMs = deadline === undefined ? KEEP_MS : Math.min(KEEP_MS, Math.max(0, deadline - stamped));
      const row = await restampKept(settings, launch.runId, kept.row, at + keepMs, fence);
      return row === kept.row ? kept : closing.rewritten({ row, stamped, keepMs });
    } catch {
      return kept;
    }
  };
  let stampedAfter = false;
  const liveUsage = async (): Promise<boolean> =>
    (await store.runs?.launch(launch.runId).then((found) => readLaunchBody(found.body)?.features?.live_usage_v1 === true, (error: unknown) => !(error instanceof StoreLaunchMissing))) ?? false;
  /** Why the computer is not kept for the files its folder's final sync left, or undefined where it is: its programs
   *  ended, its row written, and the note beside it that has the run's end leave it (computer-kept.ts keptPastEnd), all
   *  under this claim and before the end is. */
  const keptForUnsaved = async (): Promise<string | undefined> => {
    const why = await unsavedRefused();
    if (why !== undefined && why !== "no_price") return why;
    const kept = await keepRow(gpuKept ? now() + UNSAVED_GPU_KEEP_MS : undefined, undefined, "unsaved");
    return kept ? noteLeft(kept.row, why === "no_price") : "no_row";
  };
  let gpuKept = false;
  const unsavedRefused = async (atPark = false): Promise<string | undefined> => {
    const keeps = closing.available(keepsNow());
    if (!settings || !keeps || launch.agentId === undefined) return "nothing_to_keep";
    if (keeps.kind !== "sandbox" || resolved.folder === undefined || resolved.folder === "bind") return "not_a_sandbox";
    // A cancelled run whose computer mounts the disk has one try to save, made as the computer is let go.
    const row = started.sharedMount ? await runs?.get(launch.runId) : undefined;
    if (row && (await cancelled(store, row))) return "cancelled";
    // Its usage is final only once its computers have ended, and its next message waits for that.
    if (await liveUsage()) return "live_usage";
    const made = (await store.computerIntervals?.forRun(launch.runId))?.find((one) => one.provider === keeps.entry && one.providerId === keeps.computer.ref.id);
    if ((!launch.commandSeconds || atPark) && !(await started.quiet?.())) return "programs_not_ended";
    gpuKept = !made || made.gpuType != null || (made.gpuCount ?? 0) > 0;
    return deps.compute && made && keptTimeApart(keeps.entry, made, deps.compute.env) ? undefined : "no_price";
  };
  const noteLeft = async (row: Kept, pickupOnly = false): Promise<string | undefined> => {
    const run = { agentId: launch.agentId!, runId: launch.runId };
    if (await endsAtOnce(settings!, run.runId, launch.startedAt)) return "told_to";
    const workspace = (await store.runs?.workspace(run.runId)) ?? null;
    const sealed = pickupOnly ? undefined : store.runs ? (await store.runs.launch(run.runId)).sealed : null;
    const full = await noteUnsaved(settings!, { ...run, workspace, sealed }, row, await storeClock(), fence);
    if (full !== undefined) return full === "agent" ? "too_many" : "too_many_in_workspace";
    if (!(await endsAtOnce(settings!, run.runId, launch.startedAt))) return undefined;
    await dropUnsaved(settings!, run.runId, unsavedKeepKeyOf(run.agentId, run.runId));
    return "told_to";
  };
  const sayUnsaved = (why: string | undefined): void =>
    (deps.log ?? stderrLog)(logLine("unsaved_files_keep", { level: "warn", run: launch.runId, provider: resolved.provider ?? "none", outcome: why ?? "kept" }));
  let unsavedKeep: Promise<boolean> | undefined;
  const keepUnsaved = (): Promise<boolean> =>
    (unsavedKeep ??= keptForUnsaved().catch(() => "store_failed").then((why) => {
      sayUnsaved(why);
      return why === undefined;
    }));
  type Keeps = NonNullable<ReturnType<typeof keepsNow>>;
  /** Lets the computer `keeps` go into its row `kept`, its live view closed with `ends`: the machine and its mount
   *  stay, and this process ends it at the row's time unless the saver owns its deadline. */
  const intoRow = async (keeps: Keeps, kept: Reservation, ends: ViewEnd, handover?: DialHandover, bySaver = false): Promise<void> => {
    carried?.stop();
    const ref = keeps.computer.ref;
    await writes.kept(keeps.entry, ref.id);
    // The live view ends (its frames and any take-over), saying what the run waits for and until when the computer is
    // kept, never that it ended; the hold with it; the machine and its mount stay. A provider that parks by pause
    // (capabilities.parks) pauses it then (release stop): its memory, processes and mount kept, no compute while the
    // run waits, and the resume's attach runs it again. A pause that fails leaves it running, kept as any other is.
    const close = closing.publish((async () => {
      // The recording pauses: the claim that resumes the run goes on in a new file.
      await Promise.all(recordings.map((one) => one.stop(typeof ends === "object" ? "parked" : ends)));
      await Promise.resolve(view?.close(ends)).catch(() => undefined);
      endHold();
      await keeps.computer.close();
      handover?.letGo(ref.name);
      // Its recordings' files on the run's disk before the claim lets its disk go: a resumed run may be another runner's.
      await Promise.all(recordings.map((one) => one.kept()));
      if (keeps.provider.capabilities().parks === "pause") {
        const paused = await keeps.provider.release(ref, "stop").catch((error: unknown) => ({ ok: false as const, error: { message: error instanceof Error ? error.message : String(error) } }));
        if (!paused.ok) (deps.log ?? stderrLog)(`the ${keeps.kind} kept for run ${launch.runId} was left running, as its pause failed: ${paused.error.message}`);
      }
    })());
    await close;
    // Its end at its time, by this process (KEEP_MS after the stamp, counted on its own clock, so the store's clock
    // being off from it changes nothing); the janitor's (computer-kept.ts sweepKept) whatever becomes of it. Either
    // deletes it, a synced folder with no read-back. A delete or a mount revoke that fails leaves the row ending, said
    // here: the janitor's next pass ends it again, the credential's remove with it.
    if (bySaver) return;
    const timer = setTimeout(() => {
      void endKept(settings!, launch.runId, kept.row, () => endedOrRevoked(async () => {
        if (await deleteKept(keeps.provider, ref)) await writes.ended(keeps.entry, ref.id);
      }, revoke)).catch((error: unknown) => (deps.log ?? stderrLog)(`the ${keeps.kind} kept for run ${launch.runId} was left for the janitor's next pass: ${error instanceof Error ? error.message : String(error)}`));
    }, Math.max(0, kept.stamped + kept.keepMs - now()));
    timer.unref?.();
  };
  if (settings && takenBack && previousCommands && original) await clearReasons(settings, launch.runId, original);
  if (takenUnsaved && settings) {
    // Taken back: the note has said what it had to.
    const note = unsavedKeepKeyOf(launch.agentId!, launch.runId);
    (deps.log ?? stderrLog)(unsavedKeepOver(launch.runId, takenUnsaved, "taken_back", { since: await unsavedSince(settings, note, takenUnsaved), now: await storeClock().catch(() => now()) }));
    await dropUnsaved(settings, launch.runId, note, takenUnsaved).catch(() => undefined);
  }
  const copyAfterCommands = async (began = performance.now(), client?: ComputerClient) => {
    const maxMs = (deps.releaseCopy?.maxMs ?? FINAL_SYNC_MAX_MS) - (performance.now() - began);
    if (maxMs <= 0) return false;
    const copy = async (): Promise<Result<void>> => {
      if (client && resolved.folder === "archil") {
        const synced = await archilSync(client)();
        if (!synced.ok) return synced;
      }
      return started.sync ? started.sync() : { ok: true, value: undefined };
    };
    const result = await releaseCopy(copy(), started.moves ?? (() => 0), undefined, { ...deps.releaseCopy, maxMs });
    if (packed && result.lateMs !== undefined) {
      packed.stop();
      started.copyLeft?.();
    }
    if (packed && copying && !result.synced.ok && deps.redact && resolved.provider && await mayWrite()) {
      const lost = result.lateMs === undefined ? lostOf(result.synced.error) : { code: "timeout", late: true as const };
      await (store as Store).runs.copyLostAfterEnd(fence, lostNote(lost, resolved.provider, result.lateMs ?? maxMs, deps.redact, keepsNow()?.computer.ref.id));
    }
    return result.lateMs === undefined ? result.synced.ok : "abandoned" as const;
  };
  const keepCommands = async (told: readonly string[]) => {
    const keeps = closing.available(keepsNow());
    const { runId, commandSeconds } = launch;
    if (!keeps || !commandSeconds || !settings || !deps.redact || !runs) return false;
    const client = keeps.computer.own ?? keeps.computer.client;
    const items = await runningCommands(client, await storeClock(), commandSeconds, previousCommands);
    if (!items.length) return false;
    const commands = { items, turn: launch.epoch, ...(finalTaken?.answered === "failed" ? { retry: true } : {}), owner: randomUUID(), told: [...new Set([...previousCommands?.told ?? [], ...told])] };
    let reserved = await keepRow(undefined, undefined, "unsaved", commands);
    if (reserved && !reserved.row.commands) {
      if ((reserved.row.folder === "archil" && !reserved.row.disk) || !await unsavedKeep) return false;
      const at = await storeClock();
      const until = Math.min(at + LEASE, ...items.map(item => item.until));
      const row = rowOf({ ...reserved.row, commands, until });
      if (!await settings.replaceIf(keptKeyOf(runId), reserved.row, row, fence)) return false;
      reserved = closing.rewritten({ row, stamped: now(), keepMs: until - at });
    }
    if (!reserved || !await noteReason(settings, runId, reserved.row, "command", Math.max(...items.map(p => p.until)), fence)) return false;
    const { row } = reserved;
    watching = async () => {
      keeps.computer.keep?.();
      await writes.kept(keeps.entry, row.id);
      await Promise.all(recordings.map(one => one.stop("ended")));
      await Promise.all(recordings.map(one => one.kept()));
      await meter?.stopAll();
      endHold();
      await Promise.resolve(view?.close("ended")).catch(() => {});
      watchKeptCommands({ packed: !!packed, store: store as Store, id: runId, row, client, redact: deps.redact!, log: deps.log,
        save: began => {
          copying = commands.owner;
          return copyAfterCommands(began, client);
        },
        close: async () => {
          folderHeld.cut?.abort();
          await keeps.computer.close();
        },
        destroy: async () => {
          if (await deleteKept(keeps.provider, row, row.folder === "archil" ? mountGone(row) : undefined)) await writes.ended(keeps.entry, row.id);
        },
      }, await storeClock());
    };
    return true;
  };
  const result = launch.commandSeconds && launch.epoch > 1 && settings
    ? await settings.get(commandResultKey(launch.runId)) as { started: number; commands: string[]; words: string } | undefined : undefined;
  // The run's journal told of the computer this claim made or took back (a lazy sandbox's, once made).
  if (outcome.ownKind) await deps.onMade?.(outcome.ownKind);
  const keepsKind = keepsNow()?.kind ?? (lazy && computer && store.settings ? "sandbox" : undefined);
  return {
    ...(runComputer ? { computer: runComputer } : {}),
    ...(hold ? { hold } : {}),
    ...(held ? { held } : {}),
    ...launchFields(outcome, runComputer),
    ...(packed ? {
      packed: { missing: packed.missing() },
      quietBeforePack: async () => {
        if (!await packed.allowed() || deps.close?.closing()) return true;
        return await started.quiet?.() ?? false;
      },
    } : {}),
    ...(paired.some((row) => row.id === resolved.provider) ? { paired: true as const } : {}),
    ...(deps.wholeDisk === "alone" ? { alone: true as const } : {}),
    ...(keepsKind ? { keeps: keepsKind } : {}),
    ...(takenBack === undefined ? {} : beside || (takenUnsaved && resolved.folder === "archil") ? { savedBeside: takenBack } : folderHeld.whole ? { savedWhole: takenBack } : {}),
    ...(meter ? { settle: async () => {
      await meter.stopAll();
      await bookOwedTime(false);
    }, ending: () => meter.ending() } : {}),
    // A computer this claim made, or took back, through its provider (keepable, once a lazy sandbox is made): that
    // provider's tunnel to its port. A browser, a paired computer and --faux's open none.
    ...(lazy || keepable ? { size: keptSize(store, launch.runId, () => keepable && { entry: keepable.entry, id: keepable.computer.ref?.id }) } : {}),
    ...(lazy || keepable ? { port: (port: number, signal?: AbortSignal): Promise<Result<PortOpen>> => portOf(keepable, outcome.reach, port, signal, deps.onSandbox) } : {}),
    release,
    ...(cutCommands ? { cutCommands } : {}),
    ...(interrupted ? { missed: interrupted } : result && result.started === launch.startedAt ? { missed: [{ commands: result.commands, words: result.words }] } : {}),
    ...(launch.commandSeconds ? { keepCommands } : {}),
    ...(launch.commandSeconds && resolved.folder === "sync" ? { copyAfterCommands: async () => {
      const keeps = keepsNow();
      if (!keeps) return made === undefined;
      if (packed && (finalTaken?.answered !== "ok" || deps.close?.closing())) return true;
      const quiet = await started.quiet?.();
      // A resumed computer can have writers from before this claim's first call.
      if (quiet && outcome.startedHere && resolved.kind === "sandbox" && finalTaken?.answered === "ok" && started.untouched?.()) return true;
      const saved = await copyAfterCommands();
      if (quiet === false) return false;
      if (saved === true && finalTaken?.answered === "failed") {
        // Release the reservation for unsaved files along with this claim.
        if (unsavedKeep) unsavedKeep = Promise.resolve(false);
        return { recovered: keeps.computer.ref.id };
      }
      return saved;
    } } : {}),
    ...(previousCommands ? { carriedCommands: async () => carried?.state() ?? { expired: [], told: previousCommands?.told ?? [] } } : {}),
    ...(started.endCommands ? { endCommands: async () => {
      // The release's first step, before the folder's last copy: that copy may take all the time the closing runner has.
      // A store that doesn't answer holds up the commands' end by KEEP_FIRST_MS at most, and the row is still written once
      // it does. Not where the run needs its computer at the claim: a checkout made through it needs a new one
      // (spec-holds.ts), and the park alone knows.
      if (resolved.folder === "sync" && deps.close?.closing() && !deps.startNow && !closing.available(keepsNow())?.pinned) {
        ahead = true;
        await bounded(KEEP_FIRST_MS, keepRow(undefined, undefined, "shutdown").then(() => undefined)).catch(() => undefined);
      }
      return started.endCommands!();
    } } : {}),
    ...(started.lookAtLeft ? { lookAtLeft: started.lookAtLeft } : {}),
    ...(started.final && resolved.provider ? { finalSync: {
      ...(resolved.folder === "archil" ? { lostMount: async () => lostMount } : {}),
      ...finalSyncOf({
        final: started.final, copy: started.copy, copyLeft: started.copyLeft, open: started.open, moves: started.moves,
        lostAtKeep: () => lostAtKeep, computer: () => keepable?.computer.ref.id, mounted: resolved.folder === "archil",
      }, resolved.provider, closing, (taken) => void (finalTaken = taken), deps.keepsUnsaved && !packed ? keepUnsaved : undefined),
    } } : {}),
    async syncProject(signal) {
      const cancellation = signal && deps.signal ? AbortSignal.any([signal, deps.signal]) : signal ?? deps.signal;
      cancellation?.throwIfAborted();
      if (packed) return;
      if (started.sync) { if (!(await started.sync()).ok) throw new Error("The project folder could not be durably synchronized."); }
      else if (resolved.folder === "bind") {
        // A bind is already this Workspace's filesystem, so there is no remote folder delta to pull. File tools
        // fsync their own writes, but arbitrary shell edits need this final syncfs after dispatch has settled.
        // Use the supplied host Workspace, never the lost-aware computer client (which could recreate a machine).
        const flushed = await deps.workspace.exec(["/usr/bin/sync", "-f", "."], {
          env: { PATH: "/usr/bin:/bin", LANG: "C", LC_ALL: "C" }, timeoutMs: 30_000, maxOutput: 1024,
          ...(cancellation ? { signal: cancellation } : {}),
        });
        if (flushed.code !== 0 || flushed.signal || flushed.timedOut || flushed.truncated)
          throw new Error("The bound project folder could not be durably synchronized.");
      }
      else if (runComputer && "check" in runComputer && runComputer.check) throw new Error("This mounted project has no verified synchronization capability.");
      cancellation?.throwIfAborted();
    },
    async keepRow(deadline?: number): Promise<boolean> {
      return (await landedAfter(await keepRow(deadline), "shutdown", deadline)) !== undefined;
    },
    async leave(beforeLetGo?: BeforeLetGo): Promise<boolean> {
      const holder = launch.holder;
      const keeps = closing.available(keepsNow());
      if (!keeps || !holder) {
        await letGo("released", beforeLetGo);
        return false;
      }
      keeps.computer.keep?.();
      const ref = keeps.computer.ref;
      const disk = resolved.folder === "archil" ? keeps.disk ?? deps.mountDisk?.() : undefined;
      const region = regionOf(keeps.entry, resolved.folder);
      let gone = false;
      const close = closing.publish((async () => {
        // A park row written ahead of a park that never followed (keepRow) is taken off, as the release does.
        const reserved = await closing.reserved();
        if ((reserved && settings && (await nextHasIt(reserved.row))) || (!reserved && beside && !(await beside.off()))) {
          gone = true;
          return leftToNext("released");
        }
        await writes.kept(keeps.entry, ref.id);
        await Promise.all(recordings.map((one) => one.stop("released")));
        await Promise.resolve(view?.close("released")).catch(() => undefined);
        endHold();
        await keeps.computer.close();
        await meter?.stopAll();
        // Its recordings' files on the run's disk before the claim lets its disk go, as the release waits for them.
        await Promise.all(recordings.map((one) => one.kept()));
      })());
      await close;
      if (gone) return false;
      // Its delete, its interval's end and its mount credential's remove, where no claim takes it back.
      const drop = async (): Promise<void> => {
        try {
          if (await deleteKept(keeps.provider, ref)) await writes.ended(keeps.entry, ref.id);
        } finally {
          await revoke();
        }
      };
      leaveComputer({ runId: launch.runId, server: launch.server, startedAt: launch.startedAt, holder, epoch: keeps.epoch, provider: keeps.entry, kind: keeps.kind, id: ref.id, name: ref.name, ...(started.sharedMount ? mountedAs() : {}), ...(resolved.folder ? { folder: resolved.folder } : {}), ...(disk ? { disk } : {}), ...(region ? { region } : {}), ...(daemons.has(ref.id) ? { daemon: daemons.get(ref.id)! } : {}), ...stillUntold(keeps.computer), drop }, undefined, deps.log ?? stderrLog);
      return true;
    },
    async park(cause: ParkCause, beforeLetGo?: BeforeLetGo, cut?: AbortSignal): Promise<boolean> {
      // A shutdown hands the run to another runner: a computer only this one reaches is no use to that claim.
      // One that dials is handed over instead, where this runner does so (dial-handover.ts).
      const handover = cause === "shutdown" ? handoverOf(closing.available(keepsNow())) : undefined;
      if (cause === "shutdown" && closing.available(keepsNow())?.pinned && !handover) {
        await letGo("released", beforeLetGo);
        return false;
      }
      // A command still running would go on in the kept computer behind the run's next claim: ended already by the release's
      // own step (endCommands, runner/final-sync.ts), or here, where that step was cut or never came.
      if (cause === "shutdown") await started.endCommands?.();
      // The row keepRow wrote before the run's timeline said the keep, or written here now. None (nothing to keep, a
      // delta that did not land, no clock read, a row this park may not write over): nothing to find it by, so it goes as
      // at the run's end.
      const kept = await landedAfter(await keepRow(undefined, handover, cause), cause, undefined, cut);
      const keeps = closing.available(keepsNow());
      // A row an earlier keep of this claim wrote pins it to this runner, which is no use to the next one.
      if (!kept || !keeps || !settings || (handover && !kept.row.from)) {
        await letGo("released", beforeLetGo);
        return false;
      }
      // Another runner saves the folder from here on, once this claim is let go: what this one still has out is cut first.
      if (cause === "shutdown" || leftAtPark) folderHeld.cut?.abort(new Error("the run's computer was handed to its next runner"));
      keeps.computer.keep?.();
      // A stop of a run parked at its cap leaves the keep for the raise (keptPastEnd). One not written ends it then, as
      // does a run with live usage: its delete and its follow-up wait on final usage, which needs the computer ended.
      // A failed read of the launch counts as live usage.
      if ((cause === "cap" || cause === "refusal") && !(await liveUsage())) await settings.put(capKeepKeyOf(launch.runId), capKeepOf(kept.row)).catch(() => undefined);
      // The viewer counts down on this process's clock, so it is told the end on it.
      await intoRow(keeps, kept, { parked: cause, until: kept.stamped + kept.keepMs }, handover, leftAtPark);
      return true;
    },
    ...(deps.keepsUnsaved || launch.commandSeconds ? { parkUnsaved: async (): Promise<boolean> => {
      if (watching) {
        await release("ended");
        return true;
      }
      const kept = (await unsavedKeep) ? await closing.reserved() : undefined;
      if (kept && launch.commandSeconds && !await started.quiet?.()) return false;
      const keeps = closing.available(keepsNow());
      if (!kept || !keeps || !settings) return false;
      folderHeld.cut?.abort(new Error("the run's folder is saved by a runner from here on"));
      keeps.computer.keep?.();
      await intoRow(keeps, kept, "ended", undefined, true);
      return true;
    } } : {}),
  };
}

/** A final sync made before the run's end or park, as a park reads it: "pending" until it answers. */
type FinalTaken = { answered: "pending" | "ok" | "failed"; /** It left out what no save can take. */ over?: boolean };

/** A claim's final sync of its synced folder (ClaimComputer.finalSync): made unless its release began already (its
 *  computer let go, or going: nothing to sync). `mounted`: an Archil mount's, saved at the run's end alone, so one made at a
 *  park answers undefined too: nothing was saved. `taken`: told once it is made, its answer filled in when it comes. */
function finalSyncOf({ final, copy, copyLeft, open, moves, lostAtKeep, computer, mounted }: { mounted: boolean; final(how?: SyncHow): Promise<Result<void>>; copy: (() => Promise<Result<void>>) | undefined; copyLeft: (() => void) | undefined; open: (() => Promise<void>) | undefined; moves: (() => number) | undefined; lostAtKeep(): LostCopy | undefined; computer(): string | undefined }, provider: string, closing: ClaimRelease, taken: (made: FinalTaken) => void, keepUnsaved: (() => Promise<boolean>) | undefined): NonNullable<ClaimComputer["finalSync"]> {
  let made: FinalTaken | undefined;
  return {
    provider,
    ...(mounted ? { mounted: true as const } : {}),
    async sync(how) {
      if (!closing.available(final)) return undefined;
      if (!made) {
        const state: FinalTaken = (made = { answered: "pending" });
        taken(state);
        void final(how).then((synced) => {
          const lost = synced.ok ? undefined : lostOf(synced.error);
          if (lost) state.over = lost.leftOut !== undefined;
          state.answered = synced.ok ? "ok" : "failed";
        }, () => void (state.answered = "failed"));
      }
      const answered = await final();
      return mounted && !how?.last && answered.ok ? undefined : answered;
    },
    copy: async () => closing.available(copy)?.(),
    ...(copyLeft ? { copyLeft } : {}),
    ...(open ? { open: async () => closing.available(open)?.() } : {}),
    ...(moves ? { moves } : {}),
    lostAtKeep: async () => lostAtKeep(),
    computer: async () => computer(),
    ...(keepUnsaved ? { keepUnsaved: async () => (made ? keepUnsaved() : false) } : {}),
  };
}
