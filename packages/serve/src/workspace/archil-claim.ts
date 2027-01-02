// The Archil claim step: once per claim in Mode 2, before the run's loop starts, the claim's Archil disk is made from the
// server's Archil settings (archil-settings.ts, the store's one settings row) on the run's own disk (run-disk.ts: the one
// its launch names, else its agent's, made on its first run). Its account key comes from that region's environment
// variable or, for the default account, the saved key. A saved exec image must be pinned
// by digest (`<name>@sha256:<64 hex>`): any other refuses the claim before a key is read. With none saved, the exec runs
// in DEFAULT_ARCHIL_EXEC_IMAGE, never Archil's own default (its git is older than a bash policy's floor).
//
// One row: "archil.api_key", the account API key the disk's file API and serverless exec take (archil-disk.ts asks for
// it on every call, and gets it from this step's memory). The disk token a computer's mount takes
// (ArchilWorkspace.mountSpec) is no saved row: it is minted per run, at Archil's control plane with that key, the first
// time a mount asks (archil-mount-credential.ts), so a run with no computer never has one; revoke() removes it at the
// computer's release and the run's end, a remove that fails there is left for the janitor (leave, mount-revoke-left.ts),
// and its ttl (the run's lifetime bound) ends it if no remove ever comes.
//
// The values live in this step's memory only: never in the environment, the journal, a command row or a log line. Both
// go in `secrets`, for the redaction set. release(), or the claim's signal aborting, drops them (an abort removes the
// credential too, once the claim's computer has let the folder go, unless that computer may be left for its runner's next
// claim: leftAtLoss); a call after that is refused. An older computer saves the run's folder under its own credential as
// it is let go, so that one goes only once the new computer has the folder mounted, or after OLDER_CREDENTIAL_MS. One abort keeps them a while: a runner's own close (RunnerClosing) with a computer it keeps, whose park still
// writes the run's folder; they go at the claim's release, or at claimGone. A row that is missing, or that does not open under the seal key (sealed under another key, or for another
// row), refuses in words that name the row and never hold a value. Nothing here reads the environment: the settings,
// the store's sealed keys and the seal key are handed in.
import { ARCHIL_API_KEY_ROW, ArchilClaimRefused, archilPlacementEnabled, archilRegionsEnabled, type ArchilSettings, DEFAULT_ARCHIL_EXEC_IMAGE, runDiskRegion } from "../archil-settings.js";
import type { KeyEnv } from "../key-meta.js";
import type { SealedKeys, Settings } from "../store/store.js";
import { folderHeld, type FolderTakeover, takeOverFolder } from "./folder-takeover.js";
import { leaveMountRevoke, leaveMountRevokeAfter, leaveMountRevokeWhileStands } from "./mount-revoke-left.js";
import { standsUntil } from "./release-folder.js";
import { stderrLog } from "./computer-intervals.js";
import { archilAccount } from "./archil-key.js";
import { serverFilesOn } from "../store/server-files.js";
import { type ArchilDisk, type ArchilDiskOptions, type ArchilImage, archilDisk, pinnedImage } from "./archil-disk.js";
import { type ArchilMountCredentialOptions, type MountCredential, mintMountToken, nicknameOf, removeClaimMountTokens, removeMountToken, removeOlderMountTokens, removeRunMountTokens } from "./archil-mount-credential.js";
import { COMPUTER_LIFETIME_MS } from "./computer-deps.js";
import { heldOrThrow } from "../runner/held.js";
import { piecedWorkspace } from "./pieced.js";
import type { Workspace } from "./workspace.js";
import { type RunDisk, type RunDiskOptions, runDiskOf } from "./run-disk.js";

export { ARCHIL_API_KEY_ROW, ArchilClaimRefused, type ArchilSettings };

/** The credential's safety net: no longer than its computer can live (COMPUTER_LIFETIME_MS). It's removed at the
 *  computer's release, the run's end, a lost claim and a reclaim; the ttl only ends one whose removal never ran (a
 *  crashed server, or a reclaim's list read that missed it). By then its only holder, the computer, has reached its own
 *  lifetime's end, which nothing here takes as read: a lost computer's row goes only once it is read back as ended, or
 *  once its users are read back as gone (lost-sweep.ts). */
export const MOUNT_TTL_MS = COMPUTER_LIFETIME_MS;

export interface ArchilClaimOptions {
  /** The server's Archil settings (loadArchilSettings); undefined when they are not set up. */
  readonly settings: ArchilSettings | undefined;
  /** The store's sealed_keys rows (store.sealedKeys): a row's sealed bytes, or undefined when none is saved; and the
   *  store's clock, which stamps a remove left for the janitor (leave). */
  readonly keys: Pick<SealedKeys, "get" | "clock">;
  /** The runner's seal key (the server's): undefined when it was started without one. */
  readonly sealKey: Buffer | undefined;
  /** The claim's signal: aborted when the claim is lost or the runner stops. */
  readonly signal: AbortSignal;
  /** A prefetch may read the disk before the runner admits its use at inputs. */
  readonly beforeDiskUse?: () => Promise<void>;
  /** Asked at the signal's abort: whether the claim's computer may be left running for its runner's next claim of the run
   *  (a computer a leave keeps, and the runner's word that it lost the claim while it goes on: LoopDeps.claimLost), or is
   *  kept for another runner's claim at a shutdown (AdapterRun.shutDown). Then
   *  the credential is not removed at the abort: that computer's mount carries it, and the next claim takes it on when it
   *  takes the computer back (inherit), or its release or the left computer's drop (computer-left.ts) removes it. The
   *  values are dropped all the same, but for a RunnerClosing abort (claimGone). Absent: removed at the abort. */
  readonly leftAtLoss?: () => boolean;
  /** Default OLDER_CREDENTIAL_MS. */
  readonly olderMs?: number;
  /** Aborted when keys a runner's close left for a park must go: the claim lost since, or the close's window over. None:
   *  the keys go at the signal's abort. */
  readonly claimGone?: AbortSignal;
  /** Makes the disk (default archilDisk): a test's capture. */
  readonly makeDisk?: (options: ArchilDiskOptions) => ArchilDisk;
  /** The run's mount credential, minted when a mount first asks: the run and this claim's epoch (its token user's
   *  nickname, agentrun:<run>:<epoch>, so a reclaim finds an earlier claim's) and its ttl (the run's lifetime
   *  bound, the safety net if the remove never comes). Absent: a mount is refused in words. */
  readonly mount?: { readonly runId: string; readonly epoch: number; readonly ttlMs: number };
  /** Archil's control plane, where the run's disk is read (and made) and its mount credential minted: a loopback fake
   *  and its fetch in a test. Absent: the region's own. */
  readonly control?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
  /** The server's environment, passed in (never read here): an ARCHIL_API_KEY variable overrides the saved key. */
  readonly env?: KeyEnv;
  /** The run whose disk the claim resolves (run-disk.ts runDiskOf): its agent, the disk its launch record names, and the
   *  store the agent's disk and the server's id are kept in, where a remove left for the janitor is written (leave), with
   *  the runs and agents a launch disk's workspace is read from. */
  readonly run: Pick<RunDiskOptions, "agentId" | "launch" | "claim" | "untold"> & { readonly store: RunDiskOptions["store"] & { readonly settings: Pick<Settings, "removeIf"> } };
  /** Where a remove the claim's end could not leave for the janitor is said (its release's, a lost claim's). Default: the
   *  runner's stderr. */
  readonly log?: (line: string) => void;
}

export interface ArchilClaim {
  readonly serverFiles?: boolean;
  /** The claim's disk: its key is this step's, asked for on every call. */
  readonly disk: ArchilDisk;
  /** Whether the disk belongs to the caller, the agent or the workspace. */
  readonly diskKind: RunDisk["kind"];
  /** The disk's region (a computer's mount names it). */
  readonly region: string;
  /** Only the runner's claim holds the provider key. The channel to a run carries the region alone. */
  readonly providerKey?: () => string;
  /** The exec image, pinned by digest: the saved one, else DEFAULT_ARCHIL_EXEC_IMAGE. */
  readonly image: ArchilImage;
  /** The run's mount credential's token, minted the first time a mount asks (once per claim), held in memory only. */
  token(): Promise<string>;
  /** EXPERIMENTAL. The workspace view's credential (a pane's /ws; its client mounts the disk read-only where root alone reaches): a read-only token user of
   *  its own (agentrun:<run>:<epoch>:view), minted the first time a view asks (once per claim), with the same ttl as the
   *  run's, held in memory only, and removed with the run's at every revoke. Never the run's own token. */
  viewToken(): Promise<string>;
  /** EXPERIMENTAL. A pane's folder on this disk (wt/<pane>) handed over from a dead box (folder-takeover.ts): FolderHeld
   *  when its holder is live or its box is not confirmed gone, and nothing is revoked. Optional: a claim of another
   *  making has none. */
  takeOverFolder?(folder: string, boxGone: () => Promise<boolean>, signal?: AbortSignal): Promise<FolderTakeover>;
  /** Whether a client holds a folder on this disk now, read for the log alone (ForcedMount.held). Optional, as above. */
  folderHeld?(folder: string, signal?: AbortSignal): Promise<boolean>;
  /** The run's folder is mounted in a computer under this claim's credential, so the computer it replaces has saved and
   *  let go (or was let go of): the credentials of the run's earlier claims, and any this claim replaced, are removed.
   *  Nothing waits for it. A claim that minted none (it took a kept computer back) removes none. */
  mounted?(): void;
  /** The computer this claim's credential is mounted in is to be replaced: the next token() mints a new one, and this one
   *  goes once that is mounted, or after OLDER_CREDENTIAL_MS. */
  renew?(): void;
  /** The computer the last credential was minted for failed to start and has ended: that credential, and any replaced
   *  before it, is removed now, and the next token() mints a new one. Rejects in Archil's words where one was not
   *  removed: it stays to be removed, and nothing is to be minted beside it. */
  renewEnded?(): Promise<void>;
  /** Removes the run's mount credential at Archil by its identifier (the computer's release, the run's end). Idempotent:
   *  none minted, or removed already, is nothing to do. */
  revoke(): Promise<void>;
  /** Takes on the credential an earlier claim of the run minted, the one in the computer that claim kept at the run's
   *  park (computer-kept.ts) and this claim attached again: nothing is minted, and this claim's revoke removes it. */
  inherit(): void;
  /** The claim's end with its last revoke failed: the remove left for the janitor (mount-revoke-left.ts), written once; a
   *  write that failed is tried again by the next leave. Nothing owed, nothing written. The release does it too, and so
   *  does a revoke that fails after the release (a lost claim's), each saying on the log a write that failed. Never
   *  before the claim's end: until then it may mint again under its own epoch. */
  leave(): Promise<void>;
  /** Every value held, for the redaction set. */
  readonly secrets: ReadonlySet<string>;
  /** Drops every value held: the loop ended, or the claim is lost. */
  release(): void;
}

/** What the computer composer needs for an Archil mount. The account key stays in the runner,
 *  behind the claim's lifetime check. Only the separately minted mount tokens reach a computer. */
export function archilMount(claim: ArchilClaim) {
  return { mountDisk: () => claim.disk.id, folderMounted: () => claim.mounted?.(), renewMount: () => claim.renew?.(), ...(claim.renewEnded ? { renewEndedMount: claim.renewEnded } : {}), ...(claim.folderHeld ? { mountHeld: claim.folderHeld } : {}), ...(claim.providerKey ? { mountRegion: claim.region, archilKey: claim.providerKey } : {}) };
}

/** The reason a runner's own close aborts a claim's signal with: the run goes on at a later claim, so a computer it keeps
 *  is still to be parked. A lost claim's reason is its own (runner.ts ClaimLost). */
export class RunnerClosing extends Error {
  constructor() {
    super("the runner is closing");
  }
}

const RELEASED = "the run's Archil keys were released (its loop ended or its claim was lost)";
/** The longest a credential whose computer is being replaced or let go outlives that: a computer's longest start, 240 s of
 *  tries (LAUNCH_RETRY) and a mount's three steps of 120 s. An older computer saves the folder under its own credential
 *  while the next one starts; one that never answers loses it here. */
export const OLDER_CREDENTIAL_MS = 600_000;
/** How long a revoke waits to read the users list again for a mint it never heard of: past Archil's list lag (mint-4). */
const LOST_MINT_REREAD_MS = 2_000;

/** The Archil step of a claim: its disk made, its API key opened; the run's mount credential minted when a mount asks. */
/** The run's folder on its disk where its runner opened it (held.ts archil), by the claim that stands for it in a run's own
 *  process: openRunWorkspace opens this Workspace for it. */
export const HELD_ARCHIL = new WeakMap<object, Workspace>();

/** archilClaim where the run is: with the runner's seal key, its own; in a run's own process, its runner's (held.ts), as
 *  a claim that holds no key, whose revoke, inherit and release its runner makes. */
export async function archilWhereHeld(options: ArchilClaimOptions): Promise<ArchilClaim> {
  if (options.sealKey) return archilClaim(options);
  const given = await heldOrThrow("a Mode 2 run's disk").archil();
  if (!given) throw new Error("the runner opened no Archil disk for this Mode 2 run");
  const none = (what: string): never => {
    throw new Error(`a Mode 2 run's ${what} is its runner's, not its own process's`);
  };
  const claim = {
    get disk(): never { return none("disk"); },
    get diskKind(): never { return none("disk"); },
    // A single-account runner sends the original handle. The run already has the server's
    // settings for deciding whether its disk has exec.
    get region(): string { return given.region ?? options.settings?.region ?? none("region"); },
    get image(): never { return none("image"); },
    token: async (): Promise<never> => none("mount credential"),
    revoke: () => given.revoke(),
    inherit: () => void given.inherit().catch(() => undefined),
    // Its runner's claim leaves the remove at its release.
    leave: async () => undefined,
    secrets: new Set<string>(),
    release: () => void given.release().catch(() => undefined),
  } as unknown as ArchilClaim;
  // A write bigger than a piece crosses in pieces its runner pulls, and is written there once (runner/big-writes.ts): one
  // call would not fit the channel's frame.
  HELD_ARCHIL.set(claim, piecedWorkspace(given.workspace, given.pieces, options.signal));
  return claim;
}

export async function archilClaim(options: ArchilClaimOptions): Promise<ArchilClaim> {
  const { settings: defaults, sealKey, run, env } = options;
  if (defaults === undefined) {
    throw new ArchilClaimRefused("This server's Archil disk is not set up (its key's region and S3 endpoint): Mode 2 keeps a run's folder on an Archil disk, so the run can't start.");
  }
  let image: ArchilImage;
  try {
    image = pinnedImage({ baseImage: defaults.image ?? DEFAULT_ARCHIL_EXEC_IMAGE });
  } catch (error) {
    throw new ArchilClaimRefused(`This server's Archil exec image ${JSON.stringify(defaults.image)} can't be used: ${(error as Error).message}`, { cause: error });
  }
  const regional = archilRegionsEnabled(env);
  const region = await runDiskRegion(run.store, run.agentId, run.launch, defaults, env);
  const settings = await archilAccount(region, { defaults, store: { sealedKeys: options.keys }, env, sealKey, control: options.control });
  const held = new Set<string>();
  let released = false;
  const { control } = settings;
  const apiKey = control.key();
  held.add(apiKey);
  // The run's disk first (run-disk.ts): its launch's, else its agent's, made now when it has none; every call below is on
  // it alone, the run's mount credential minted, revoked and reclaimed there.
  let chosen: RunDisk;
  try {
    const { claim, ...target } = run;
    chosen = await runDiskOf({ ...target, defaultRegion: defaults.region, placement: archilPlacementEnabled(env),
      ...(options.mount ? { runId: options.mount.runId } : {}), ...(regional && claim ? { claim } : {}), control, signal: options.signal, ...(options.beforeDiskUse ? { beforeDiskUse: options.beforeDiskUse } : {}) });
  } catch (error) {
    held.clear();
    throw error;
  }
  let disk: ArchilDisk;
  try {
    disk = (options.makeDisk ?? archilDisk)({
      disk: chosen.diskId,
      region: settings.region,
      s3BaseUrl: settings.s3Url,
      key: () => {
        if (released) throw new Error(RELEASED);
        return apiKey;
      },
    });
  } catch (error) {
    held.clear();
    throw new ArchilClaimRefused(`This server's Archil settings can't make its disk: ${(error as Error).message}`, { cause: error });
  }
  const credentialOptions: ArchilMountCredentialOptions = { ...control, disk: chosen.diskId };
  let minted: Promise<MountCredential> | undefined;
  /** A mint was asked for since the last revoke: its user may stand at Archil though no answer said so. */
  let asked = false;
  /** An earlier claim's credential was taken on (inherit) since the last revoke: its user stands at Archil, long listed. */
  let inherited = false;
  /** The identifier and token of the credential minted, until it is removed. */
  let live: MountCredential | undefined;
  /** The credentials of computers this claim replaced (renew), until they are removed. */
  const replaced = new Set<MountCredential>();
  /** The claim's folder is mounted in a computer under its own credential. */
  let mountedOwn = false;
  /** Earlier claims' credentials, or a replaced one, may still be in use by the computer they were minted for. */
  let olderStand = false;
  let olderTimer: NodeJS.Timeout | undefined;
  const olderMs = options.olderMs ?? OLDER_CREDENTIAL_MS;
  const after = (ms: number, then: () => void): NodeJS.Timeout => {
    const timer = setTimeout(then, ms);
    timer.unref?.();
    return timer;
  };
  const removeReplaced = async (): Promise<void> => {
    for (const one of [...replaced]) {
      await removeMountToken(credentialOptions, one.identifier, { token: one.token });
      replaced.delete(one);
      held.delete(one.token);
    }
  };
  /** The earlier claims' credentials and the replaced ones removed. The claim's signal does not cut it. */
  const removeOlder = async (): Promise<void> => {
    await removeReplaced();
    if (options.mount) await removeOlderMountTokens(credentialOptions, options.mount.runId, options.mount.epoch);
  };
  /** The credentials up to `epoch` left for the janitor to remove once olderMs is over, should this runner be gone by
   *  then: written now, beside the claim, and taken away by what it answers. */
  const leaveAfter = (epoch: number, first: Promise<void> = Promise.resolve()): (() => Promise<void>) => {
    const mount = options.mount;
    if (mount === undefined || epoch < 1) return () => first;
    const written = first.then(() => options.keys.clock()).then((now) => leaveMountRevokeAfter(options.run.store.settings, mount.runId, { epoch, disk: chosen.diskId, ...(regional ? { region: settings.region } : {}), until: now + olderMs }));
    written.catch((error: unknown) => (options.log ?? stderrLog)(`run ${mount.runId}'s older Archil mount credentials could not be left for the janitor, so they lapse at their ttl if this runner ends first: ${error instanceof Error ? error.message : String(error)}`));
    return () => written.then((take) => take()).catch(() => undefined);
  };
  let takeOlder: (() => Promise<void>) | undefined;
  let takeOwn: (() => Promise<void>) | undefined;
  /** Moves that row's time on while the claim lives and none is mounted: a start asked for again mounts under the
   *  credential it had, however long after. */
  let ownWait: NodeJS.Timeout | undefined;
  const ownStands = (): void => {
    clearInterval(ownWait);
    void takeOwn?.();
    takeOwn = undefined;
  };
  /** The last credential's computer is to be replaced: the next token() mints another. Until that one is mounted, this
   *  claim's are left for the janitor too, counted from when the claim last was there, so a runner that ends between two
   *  starts leaves none. */
  const replace = (): void => {
    if (live !== undefined) replaced.add(live);
    live = undefined;
    minted = undefined;
    const wait = (): void => {
      takeOwn = leaveAfter(options.mount?.epoch ?? 0, takeOwn?.());
    };
    wait();
    clearInterval(ownWait);
    // A claim that has ended leaves the row to lapse.
    if (released || options.signal.aborted) return;
    ownWait = setInterval(wait, olderMs / 3);
    ownWait.unref?.();
  };
  const olderGone = (): void => {
    void takeOlder?.();
    takeOlder = undefined;
  };
  /** The older credentials' longest wait is over: removed now, whatever the computers they are for have done. One Archil
   *  refuses is the janitor's, by the row left as the wait began. */
  const olderOver = (): void => {
    olderStand = false;
    olderTimer = undefined;
    void removeOlder().then(olderGone, () => undefined);
  };
  const noOlderWait = (): void => {
    if (olderStand) return;
    clearTimeout(olderTimer);
    olderTimer = undefined;
    olderGone();
  };
  const olderWait = (): void => {
    olderStand = true;
    takeOlder ??= leaveAfter((options.mount?.epoch ?? 1) - 1);
    olderTimer ??= after(olderMs, olderOver);
  };
  /** The view's read-only credential: its mint, and the credential until it is removed. */
  let mintedView: Promise<MountCredential> | undefined;
  let liveView: MountCredential | undefined;
  /** A view mint was asked for since the last revoke: its user may stand at Archil though no answer said so. */
  let askedView = false;
  /** The last revoke failed: a credential of this claim may stand at Archil, its remove owed. */
  let owed = false;
  /** The remove left for the janitor, once written (or being written): at most one per claim. A write that failed is
   *  forgotten, so the next leave tries again. */
  let left: Promise<void> | undefined;
  /** The claim's end with a remove owed: the remove left for the janitor (mount-revoke-left.ts), by this claim's epoch on
   *  its disk, stamped on the store's clock. */
  const leave = (): Promise<void> => {
    const mount = options.mount;
    if (!owed || mount === undefined) return Promise.resolve();
    const writing = (left ??= options.keys.clock().then((until) => leaveMountRevoke(options.run.store.settings, mount.runId, { epoch: mount.epoch, disk: chosen.diskId, ...(regional ? { region: settings.region } : {}), until })));
    void writing.catch(() => {
      if (left === writing) left = undefined;
    });
    return writing;
  };
  /** A leave at the claim's end, whose failure no caller hears: said on the log, as the credential then lapses at its ttl. */
  const leaveSaid = (): Promise<void> =>
    leave().catch((error: unknown) => (options.log ?? stderrLog)(`run ${options.mount?.runId}'s Archil mount credential remove could not be left for the janitor, so it lapses at its ttl: ${error instanceof Error ? error.message : String(error)}`));
  const release = (): void => {
    released = true;
    clearInterval(ownWait);
    held.clear();
    void leaveSaid();
  };
  /** Removes the credential minted, by its identifier: idempotent. Then the run's users of this claim's epoch and earlier,
   *  by their names, once per mint asked for: a mint whose answer was lost (Archil made the user, this claim never heard
   *  of it) is found there; and Archil's list, read right after another caller's mint, may not hold that user yet
   *  (mint-4), so the reclaim before this claim's mint can miss an earlier claim's, which by the run's end the list holds.
   *  A mint never heard of always gets one more read 2 s later, past that lag. A remove by name that fails (the last
   *  read's, where there are two) rejects the revoke in Archil's words, and the next revoke tries again: a kept row's
   *  end is left ending for the janitor (computer-kept.ts). A user the list never showed still ends at its ttl. */
  const revoke = async (): Promise<void> => {
    try {
      // A computer that stands for a failed save needs its disk user for the next try. A read that fails throws: not
      // known is never "none stands".
      const mount = options.mount;
      const stands = mount && (asked || inherited || live !== undefined) ? await standsUntil(options.run.store.settings, mount.runId, await options.keys.clock()) : undefined;
      if (mount && stands !== undefined) return await leaveMountRevokeWhileStands(options.run.store.settings, mount.runId, { epoch: mount.epoch, disk: chosen.diskId, ...(regional ? { region: settings.region } : {}), until: stands });
      await removeOwn();
      owed = false;
      ownStands();
      noOlderWait();
    } catch (error) {
      owed = true;
      // After the release (a lost claim's, or a run's process's revoke its runner made last) nothing revokes again.
      if (released) await leaveSaid();
      throw error;
    }
  };
  const removeOwn = async (): Promise<void> => {
    await removeReplaced();
    const view = liveView ?? (await mintedView?.catch(() => undefined));
    const viewUnheard = askedView && view === undefined;
    askedView = false;
    if (view !== undefined) {
      await removeMountToken(credentialOptions, view.identifier, { token: view.token });
      if (liveView === view) liveView = undefined;
      mintedView = undefined;
      held.delete(view.token);
    }
    const credential = live ?? (await minted?.catch(() => undefined));
    if (credential !== undefined) {
      await removeMountToken(credentialOptions, credential.identifier, { token: credential.token });
      if (live === credential) live = undefined;
      minted = undefined;
      held.delete(credential.token);
    }
    const mount = options.mount;
    if (!(asked || inherited) || mount === undefined) return;
    const minting = asked;
    const taken = inherited;
    asked = false;
    inherited = false;
    // No signal: a lost claim's is aborted already, and this remove is what its loss asks for.
    const removed = (): Promise<{ readonly error: unknown } | undefined> =>
      // While an earlier claim's computer may still save the folder, its credential is left to its wait (olderWait).
      (olderStand ? removeClaimMountTokens : removeRunMountTokens)(credentialOptions, mount.runId, mount.epoch).then(() => undefined, (error: unknown) => ({ error }));
    let failed = await removed();
    // A mint never heard of: its user may not be in the list yet, whatever this read found (another epoch's user it
    // removed is not this mint's), so the list is read once more past Archil's lag, and every match then removed too.
    if ((credential === undefined || viewUnheard) && minting) {
      await new Promise((done) => setTimeout(done, LOST_MINT_REREAD_MS));
      failed = await removed();
    }
    if (failed !== undefined) {
      asked ||= minting;
      askedView ||= viewUnheard;
      inherited ||= taken;
      throw failed.error;
    }
  };
  // A lost claim (or a stopped runner): the values dropped, and the credential removed at once, not left for the ttl, where
  // no computer holds the folder under it. One that does saves it at its release, which removes the credential after
  // that (spec-holds.ts); a release that never comes loses it olderMs later. But where the claim's computer may be left
  // for the runner's next claim (leftAtLoss), its mount keeps it, and whatever
  // becomes of that computer removes it (its release, its left drop, or the next claim's revoke once it took it on).
  const lost = (): void => {
    clearInterval(ownWait);
    const left = options.leftAtLoss?.() === true;
    const gone = options.claimGone;
    // The runner's own close, with a computer it keeps: the park still writes the run's folder and asks its provider for
    // the pause, so the keys stay until the claim's release, or claimGone (the claim lost, or the close's window over).
    // No mint, mount or takeover is made with them (the signal is aborted).
    if (left && options.signal.reason instanceof RunnerClosing && gone && !gone.aborted) gone.addEventListener("abort", release, { once: true });
    else release();
    if (left) return;
    if (!mountedOwn && !inherited) return void revoke().catch(() => undefined);
    for (const one of [live, liveView]) if (one) held.add(one.token);
    takeOwn = leaveAfter(options.mount?.epoch ?? 0, takeOwn?.());
    after(olderMs, () => void revoke().catch(() => undefined));
  };
  options.signal.addEventListener("abort", lost, { once: true });
  if (options.signal.aborted) lost();
  // The takeover's calls ask for the key as every other call does: none once the claim's keys are released.
  const takeOverControl = { ...control, key: () => {
    if (released) throw new Error(RELEASED);
    return apiKey;
  } };
  return {
    takeOverFolder: async (folder: string, boxGone: () => Promise<boolean>, signal?: AbortSignal) => {
      if (options.signal.aborted) throw new Error(RELEASED);
      return takeOverFolder({ control: takeOverControl, diskId: chosen.diskId, folder, boxGone, ...(signal ? { signal } : {}) });
    },
    folderHeld: async (folder: string, signal?: AbortSignal) => {
      if (options.signal.aborted) throw new Error(RELEASED);
      return folderHeld(takeOverControl, chosen.diskId, folder, signal ? { signal } : {});
    },
    disk,
    diskKind: chosen.kind,
    serverFiles: await serverFilesOn(run.store, chosen.diskId),
    region: settings.region,
    ...(regional ? { providerKey: takeOverControl.key } : {}),
    image,
    secrets: held,
    token: async () => {
      if (released || options.signal.aborted) throw new Error(RELEASED);
      const mount = options.mount;
      if (mount === undefined) throw new ArchilClaimRefused("This run's Archil claim was made without a mount credential to mint (its run's label and lifetime), so no computer can mount its folder.");
      // An earlier claim's credential stays until this one's is mounted (mounted): its computer saves the folder under it
      // as it is let go.
      asked = true;
      if (minted === undefined && !mountedOwn) olderWait();
      minted ??= mintMountToken(credentialOptions, { nickname: nicknameOf(mount.runId, mount.epoch), ttlMs: mount.ttlMs, signal: options.signal }).then(
        (credential) => {
          held.add(credential.token);
          live = credential;
          return credential;
        },
        (error: unknown) => {
          throw new ArchilClaimRefused(`This run's folder can't be mounted in its computer: ${(error as Error).message}`, { cause: error });
        },
      );
      // A refused mint is not kept: the next mount asks again.
      minted.catch(() => { minted = undefined; });
      const credential = await minted;
      if (released) throw new Error(RELEASED);
      return credential.token;
    },
    viewToken: async () => {
      if (released || options.signal.aborted) throw new Error(RELEASED);
      const mount = options.mount;
      if (mount === undefined) throw new ArchilClaimRefused("This run's Archil claim was made without a mount credential to mint (its run's label and lifetime), so no computer can mount the workspace view.");
      asked = true;
      askedView = true;
      mintedView ??= mintMountToken(credentialOptions, { nickname: nicknameOf(mount.runId, mount.epoch, true), ttlMs: mount.ttlMs, readOnly: true, signal: options.signal }).then(
        (credential) => {
          held.add(credential.token);
          liveView = credential;
          return credential;
        },
        (error: unknown) => {
          throw new ArchilClaimRefused(`This run's workspace view can't be mounted in its computer: ${(error as Error).message}`, { cause: error });
        },
      );
      mintedView.catch(() => { mintedView = undefined; });
      const credential = await mintedView;
      if (released) throw new Error(RELEASED);
      return credential.token;
    },
    revoke,
    inherit: () => {
      inherited = true;
    },
    mounted: () => {
      if (live === undefined) return;
      mountedOwn = true;
      ownStands();
      if (!olderStand) return;
      olderStand = false;
      // One that fails is asked again by the claim's revoke, or by the wait's end.
      void removeOlder().then(noOlderWait, () => undefined);
    },
    renew: () => {
      replace();
      olderWait();
    },
    renewEnded: async () => {
      replace();
      await removeReplaced();
    },
    leave,
    release,
  };
}
