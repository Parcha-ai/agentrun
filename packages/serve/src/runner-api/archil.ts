// The server's Archil proxy for runners in remote mode (design D3a): Archil's account key opens every disk of the
// account, so it never leaves the server. A claim of a Mode 2 run has its Archil claim made here (workspace/archil-claim.ts
// archilClaim: the server's Archil settings, its key, and the run's own disk, resolved by run-disk.ts from the claim's run,
// never from what the runner names), and the runner's ArchilDisk (runner/remote-archil.ts) calls the disk's file API and
// serverless exec through the claim's routes:
//  - each call names the disk it is for, and is refused unless that is the claim's own disk;
//  - only the ArchilDisk calls a run's Workspace makes are taken (ARCHIL_CALLS), their answers and errors data alone, an
//    error's words cut of the key;
//  - the run's mount credential is minted, revoked and taken on here (`archil:mount`, `archil:revoke`, `archil:inherit`),
//    under the claim's epoch, as a runner on the store mints it; its token goes to the runner, whose computer mounts the
//    run's folder with it (it opens that disk alone, and ends at its ttl);
//  - a run's census (run-census.ts) reads its files here, with the key and the seal key;
//  - the removes a claim left for the janitor (mount-revoke-left.ts) are asked here, every JANITOR_EVERY_MS.
import { loadArchilSettings } from "../archil-settings.js";
import { readLaunchBody, launchOnItsDisk } from "../run-launch.js";
import { runCensus } from "../run-census.js";
import type { Claim, Store } from "../store/store.js";
import { ClaimRefused } from "../runner/loop-contract.js";
import { type ArchilClaim, archilClaim, MOUNT_TTL_MS } from "../workspace/archil-claim.js";
import type { ArchilDisk, ArchilDiskOptions } from "../workspace/archil-disk.js";
import { JANITOR_EVERY_MS, keptMountRevoke } from "../workspace/computer-janitor.js";
import { type MountRevokeStart, sweepMountRevokes } from "../workspace/mount-revoke-left.js";
import { scrub } from "../mcp-wire.js";

/** The ArchilDisk calls a runner's Workspace makes on its run's disk, and whether each one writes (sent once, never again). */
export const ARCHIL_CALLS: ReadonlyMap<string, { readonly write: boolean }> = new Map([
  ["getRange", { write: false }],
  ["putObject", { write: true }],
  ["createObject", { write: true }],
  ["appendObject", { write: true }],
  ["deleteObject", { write: true }],
  ["deleteObjects", { write: true }],
  ["listPage", { write: false }],
  ["grep", { write: false }],
  ["exec", { write: true }],
]);

/** A refusal of the proxy's, with the status and code the runner API answers it with. */
export class ArchilProxyRefused extends Error {
  override readonly name = "ArchilProxyRefused";
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

/** What the proxy opens a claim's disk with: the server's store, seal key, environment and data directory; a test's disk
 *  and Archil's control plane. */
export interface ArchilProxyDeps {
  readonly store: Store;
  readonly sealKey: Buffer;
  readonly env: NodeJS.ProcessEnv;
  readonly data: string;
  readonly log: (line: string) => void;
  readonly makeDisk?: (options: ArchilDiskOptions) => ArchilDisk;
  readonly control?: { readonly baseUrl?: string; readonly fetch?: typeof fetch };
}

/** What the runner is told of the claim's disk: never its key. */
export type ArchilOpened = { readonly disk: string; readonly region: string; readonly image: ArchilClaim["image"]; readonly diskKind: ArchilClaim["diskKind"] };

/** The Archil claim of each claim the server answers for, by run and epoch: made at the claim's first Archil call, its
 *  values let go at its release or at a later claim of its run (ArchilClaim.release, which leaves an owed remove for the
 *  janitor). */
export class ServedArchil {
  readonly #deps: ArchilProxyDeps;
  readonly #claims = new Map<string, Promise<ArchilClaim | undefined>>();
  /** Each disk the server holds open for a claim, by its id: a call reaches the one it names, once that is its claim's. */
  readonly #disks = new Map<string, ArchilDisk>();
  constructor(deps: ArchilProxyDeps) {
    this.#deps = deps;
  }

  /** The claim's disk as the runner is told it; null when the server keeps no Archil disk (Mode 1). */
  async open(claim: Claim): Promise<ArchilOpened | null> {
    const made = await this.#of(claim);
    return made ? { disk: made.disk.id, region: made.region, image: made.image, diskKind: made.diskKind } : null;
  }

  /** One ArchilDisk call of the claim's own disk: `disk`, the one the runner names, must be it. */
  async call(claim: Claim, disk: unknown, method: string, args: readonly unknown[]): Promise<unknown> {
    if (!ARCHIL_CALLS.has(method)) throw new ArchilProxyRefused(400, "bad_request", `the runner API makes no Archil call ${JSON.stringify(method)}`);
    const made = await this.#made(claim);
    const named = typeof disk === "string" ? this.#disks.get(disk) : undefined;
    if (named === undefined || disk !== made.disk.id) {
      this.#deps.log(`run ${claim.runId}: its runner named the Archil disk ${JSON.stringify(disk)}, which is not its run's`);
      throw new ArchilProxyRefused(403, "archil_disk", `run ${claim.runId}'s runner may call its own run's Archil disk alone, not ${JSON.stringify(disk)}`);
    }
    const fn = (named as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
    try {
      return await fn.apply(named, [...args]);
    } catch (error) {
      throw cutOf(error, made.secrets);
    }
  }

  /** The run's mount credential's token, minted for the claim (ArchilClaim.token). */
  async mount(claim: Claim): Promise<string> {
    const made = await this.#made(claim);
    try {
      return await made.token();
    } catch (error) {
      throw cutOf(error, made.secrets);
    }
  }

  /** The run's mount credentials of this claim and earlier removed (ArchilClaim.revoke). */
  async revoke(claim: Claim): Promise<void> {
    const made = await this.#made(claim);
    try {
      await made.revoke();
    } catch (error) {
      throw cutOf(error, made.secrets);
    }
  }

  /** An earlier claim's credential taken on (ArchilClaim.inherit). */
  async inherit(claim: Claim): Promise<void> {
    (await this.#made(claim)).inherit();
  }

  /** Lets go of the Archil claim of every claim of `runId` but the one at `epoch` (none: all of them). */
  forget(runId: string, epoch?: number): void {
    for (const [key, made] of this.#claims) {
      if (!key.startsWith(`${runId}:`) || key === `${runId}:${epoch}`) continue;
      this.#claims.delete(key);
      void made.then((claim) => {
        if (claim && this.#disks.get(claim.disk.id) === claim.disk) this.#disks.delete(claim.disk.id);
        claim?.release();
      }, () => undefined);
    }
  }

  async #made(claim: Claim): Promise<ArchilClaim> {
    const made = await this.#of(claim);
    if (!made) throw new ArchilProxyRefused(409, "no_archil", "this server keeps no Archil disk (its Archil settings are not set up), so a run has none to call");
    return made;
  }

  #of(claim: Claim): Promise<ArchilClaim | undefined> {
    const key = `${claim.runId}:${claim.epoch}`;
    let made = this.#claims.get(key);
    if (!made) {
      this.forget(claim.runId, claim.epoch);
      made = this.#open(claim);
      made.catch(() => this.#claims.get(key) === made && this.#claims.delete(key));
      this.#claims.set(key, made);
    }
    return made;
  }

  async #open(claim: Claim): Promise<ArchilClaim | undefined> {
    const { store, env } = this.#deps;
    const settings = await loadArchilSettings(store, env);
    if (settings === undefined) return undefined;
    const run = await store.runs.get(claim.runId);
    if (!run) throw new ClaimRefused(`run ${claim.runId}: its row is gone from the store`);
    const read = readLaunchBody((await store.runs.launch(claim.runId)).body);
    const launch = read && launchOnItsDisk(read);
    // The run's own disk (run-disk.ts): its launch's, else its agent's. Never one the runner names.
    const made = await archilClaim({
      settings, keys: store.sealedKeys, sealKey: this.#deps.sealKey, signal: new AbortController().signal, env, log: this.#deps.log,
      mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS },
      run: { agentId: run.agentId, ...(launch?.archilDisk ? { launch: launch.archilDisk } : {}), store },
      ...(this.#deps.control ? { control: this.#deps.control } : {}),
      ...(this.#deps.makeDisk ? { makeDisk: this.#deps.makeDisk } : {}),
    });
    this.#disks.set(made.disk.id, made.disk);
    return made;
  }
}

/** `error` as the runner is told it: its words and its `message` cut of every value the claim holds (the account key, a
 *  minted token), its other fields (an HTTP `status`, a code, a disk and region) kept. */
function cutOf(error: unknown, held: ReadonlySet<string>): unknown {
  if (!(error instanceof Error) || held.size === 0) return error;
  const cut = Object.assign(new Error(scrub(error.message, held)), Object.fromEntries(Object.entries(error).filter(([, value]) => typeof value !== "string" || ![...held].some((one) => value.includes(one)))));
  cut.name = error.name;
  return cut;
}

/** A run's census, made by the server (run-census.ts): its files read with the server's Archil key and seal key. */
export const censusOf = (deps: ArchilProxyDeps): ((runId: string) => ReturnType<ReturnType<typeof runCensus>>) =>
  runCensus(deps.store, { data: deps.data, sealKey: deps.sealKey, env: deps.env, log: deps.log, ...(deps.makeDisk ? { makeDisk: deps.makeDisk } : {}) });

/** The janitor's Archil part on the server: the mount credential removes a claim left at its end (mount-revoke-left.ts),
 *  each asked with the server's key, now and every `everyMs`. A runner in remote mode holds no key to ask them with. */
export function startArchilJanitor(deps: ArchilProxyDeps, everyMs = JANITOR_EVERY_MS): { readonly first: Promise<void>; close(): void } {
  const start: MountRevokeStart = {};
  const settings = deps.store.settings;
  const revoke = keptMountRevoke({ settings, sealedKeys: deps.store.sealedKeys, env: deps.env, sealKey: deps.sealKey, log: deps.log, ...(deps.control ? { mountControl: deps.control } : {}) }, () => deps.store.sealedKeys.clock());
  let running: Promise<void> | undefined;
  const once = (): Promise<void> => (running ??= sweepMountRevokes({ settings, revoke, start })
    .then(({ failed }) => {
      for (const words of failed) deps.log(`the server's Archil janitor could not remove a left mount credential: ${words}`);
    }, (error: unknown) => deps.log(`the server's Archil janitor failed: ${error instanceof Error ? error.message : String(error)}`))
    .finally(() => (running = undefined)));
  const first = once();
  const timer = setInterval(() => void once(), everyMs);
  timer.unref();
  return { first, close: () => clearInterval(timer) };
}
