// The server's Archil proxy for runners in remote mode (design D3a): Archil's account key opens every disk of the
// account, so it never leaves the server. A claim of a Mode 2 run has its Archil claim made here (workspace/archil-claim.ts
// archilClaim: the server's Archil settings, its key, and the run's own disk, resolved by run-disk.ts from the claim's run,
// never from what the runner names), and the runner's ArchilDisk (runner/remote-archil.ts) calls the disk's file API and
// serverless exec through the claim's routes:
//  - each call names the disk it is for, and is refused unless that is the claim's own disk; a write bigger than one
//    request crosses in staged pieces (`archil:stage`) and is made on the disk in one call, so a create stays atomic;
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
import { BIG_WRITE_MAX, BIG_WRITES } from "../runner/big-writes.js";
import { claimLapsed, HELD_SWEEP_MS } from "./held-claims.js";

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

/** The most bytes one staged piece of a write carries across the runner API (archil:stage): well under its 32 MiB body
 *  bound once base64 and JSON are added. A write past it crosses in pieces and is made on the disk in one call. */
export const STAGE_PIECE_BYTES = 8 * 1024 * 1024;
/** The most uploads one claim stages at once: the most big writes its runner assembles at once (big-writes.ts BIG_WRITES),
 *  so the runner's own gate never lets more reach here. */
export const STAGED_UPLOADS_MAX = BIG_WRITES;
/** The most bytes one upload stages: the biggest write a run's process makes (big-writes.ts BIG_WRITE_MAX). */
export const STAGED_UPLOAD_MAX_BYTES = BIG_WRITE_MAX;
/** The calls whose second argument is the bytes written, which may be staged ({ staged: <upload> }). */
const WRITES: ReadonlySet<string> = new Set(["putObject", "createObject", "appendObject"]);
const UPLOAD = /^[A-Za-z0-9_-]{8,64}$/;

/** The Archil claim of each claim the server answers for, by run and epoch: made at the claim's first Archil call, its
 *  values let go at its release, at a later claim of its run, or at the first sweep after its lease ran out with no
 *  release (ArchilClaim.release, which leaves an owed remove for the janitor). */
export class ServedArchil {
  readonly #deps: ArchilProxyDeps;
  readonly #claims = new Map<string, { readonly claim: Claim; readonly made: Promise<ArchilClaim | undefined> }>();
  /** Each claim's staged writes, by its key and the upload's name, each with its size. */
  readonly #staged = new Map<string, Map<string, { readonly pieces: Buffer[]; size: number }>>();
  readonly #sweep: NodeJS.Timeout;
  constructor(deps: ArchilProxyDeps, sweepMs = HELD_SWEEP_MS) {
    this.#deps = deps;
    this.#sweep = setInterval(() => void this.#lapsed(), sweepMs);
    this.#sweep.unref();
  }

  /** How many claims it holds: for tests. */
  get size(): number {
    return this.#claims.size;
  }

  /** The claim's disk as the runner is told it; null when the server keeps no Archil disk (Mode 1). */
  async open(claim: Claim): Promise<ArchilOpened | null> {
    const made = await this.#of(claim);
    return made ? { disk: made.disk.id, region: made.region, image: made.image, diskKind: made.diskKind } : null;
  }

  /** One ArchilDisk call of the claim's own disk: `disk`, the one the runner names, must be it. A write whose bytes were
   *  staged (`{ staged }`) is made from them, whole, in this one call. */
  async call(claim: Claim, disk: unknown, method: string, args: readonly unknown[]): Promise<unknown> {
    if (!ARCHIL_CALLS.has(method)) throw new ArchilProxyRefused(400, "bad_request", `the runner API makes no Archil call ${JSON.stringify(method)}`);
    const made = await this.#made(claim);
    if (disk !== made.disk.id) {
      this.#deps.log(`run ${claim.runId}: its runner named the Archil disk ${JSON.stringify(disk)}, which is not its run's`);
      throw new ArchilProxyRefused(403, "archil_disk", `run ${claim.runId}'s runner may call its own run's Archil disk alone, not ${JSON.stringify(disk)}`);
    }
    const given = WRITES.has(method) ? [args[0], this.#bytesOf(claim, args[1])] : [...args];
    const fn = (made.disk as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
    try {
      return await fn.apply(made.disk, given);
    } catch (error) {
      throw cutOf(error, made.secrets);
    }
  }

  /** A piece of a write's bytes kept for the claim under `upload`, until the write that names it or its discard: its size
   *  so far. Bounded per claim: at most STAGED_UPLOADS_MAX uploads, each at most STAGED_UPLOAD_MAX_BYTES, each piece at
   *  most STAGE_PIECE_BYTES and never empty. */
  async stage(claim: Claim, upload: unknown, bytes: unknown): Promise<number> {
    await this.#made(claim);
    if (typeof upload !== "string" || !UPLOAD.test(upload) || !Buffer.isBuffer(bytes) || bytes.byteLength === 0) throw new ArchilProxyRefused(400, "bad_request", "archil:stage takes { upload, bytes }, its bytes not empty");
    if (bytes.byteLength > STAGE_PIECE_BYTES) throw new ArchilProxyRefused(413, "too_large", `a staged piece holds at most ${STAGE_PIECE_BYTES} bytes`);
    const key = keyOf(claim);
    const uploads = this.#staged.get(key) ?? new Map<string, { readonly pieces: Buffer[]; size: number }>();
    const staged = uploads.get(upload) ?? { pieces: [], size: 0 };
    if (!uploads.has(upload) && uploads.size >= STAGED_UPLOADS_MAX) throw new ArchilProxyRefused(429, "too_many", `a claim stages at most ${STAGED_UPLOADS_MAX} writes at once`);
    if (staged.size + bytes.byteLength > STAGED_UPLOAD_MAX_BYTES) {
      uploads.delete(upload);
      throw new ArchilProxyRefused(413, "too_large", `a staged write holds at most ${STAGED_UPLOAD_MAX_BYTES} bytes`);
    }
    staged.pieces.push(bytes);
    staged.size += bytes.byteLength;
    uploads.set(upload, staged);
    this.#staged.set(key, uploads);
    return staged.size;
  }

  /** A staged write let go before its write named it (its staging failed partway). */
  async unstage(claim: Claim, upload: unknown): Promise<void> {
    if (typeof upload === "string") this.#staged.get(keyOf(claim))?.delete(upload);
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
    for (const key of [...this.#claims.keys()]) if (key.startsWith(`${runId}:`) && key !== `${runId}:${epoch}`) this.#drop(key);
  }

  /** Lets go of the claim held under `key`: its staged writes, its values. */
  #drop(key: string): void {
    const held = this.#claims.get(key);
    this.#claims.delete(key);
    this.#staged.delete(key);
    void held?.made.then((made) => made?.release(), () => undefined);
  }

  /** Lets go of every claim: the API closes. */
  close(): void {
    clearInterval(this.#sweep);
    for (const key of [...this.#claims.keys()]) this.forget(key.slice(0, key.indexOf(":")));
  }

  /** A write's bytes: given, or staged under the upload it names (taken, so they are made once). */
  #bytesOf(claim: Claim, given: unknown): unknown {
    if (typeof given !== "object" || given === null || Buffer.isBuffer(given) || !("staged" in given)) return given;
    const upload = (given as { staged: unknown }).staged;
    const uploads = this.#staged.get(keyOf(claim));
    const staged = typeof upload === "string" ? uploads?.get(upload) : undefined;
    if (!staged) throw new ArchilProxyRefused(400, "bad_request", `no write is staged as ${JSON.stringify(upload)} for this claim`);
    uploads!.delete(upload as string);
    return Buffer.concat(staged.pieces);
  }

  /** Lets go of each claim whose lease ran out with no release. */
  async #lapsed(): Promise<void> {
    for (const [key, held] of [...this.#claims]) {
      if (this.#claims.get(key) === held && (await claimLapsed(this.#deps.store, held.claim)) && this.#claims.get(key) === held) this.#drop(key);
    }
  }

  async #made(claim: Claim): Promise<ArchilClaim> {
    const made = await this.#of(claim);
    if (!made) throw new ArchilProxyRefused(409, "no_archil", "this server keeps no Archil disk (its Archil settings are not set up), so a run has none to call");
    return made;
  }

  #of(claim: Claim): Promise<ArchilClaim | undefined> {
    const key = keyOf(claim);
    let held = this.#claims.get(key);
    if (!held) {
      this.forget(claim.runId, claim.epoch);
      const made = this.#open(claim);
      held = { claim, made };
      const kept = held;
      made.catch(() => this.#claims.get(key) === kept && this.#claims.delete(key));
      this.#claims.set(key, held);
    }
    return held.made;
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
    return archilClaim({
      settings, keys: store.sealedKeys, sealKey: this.#deps.sealKey, signal: new AbortController().signal, env, log: this.#deps.log,
      mount: { runId: claim.runId, epoch: claim.epoch, ttlMs: MOUNT_TTL_MS },
      run: { agentId: run.agentId, ...(launch?.archilDisk ? { launch: launch.archilDisk } : {}), store },
      ...(this.#deps.control ? { control: this.#deps.control } : {}),
      ...(this.#deps.makeDisk ? { makeDisk: this.#deps.makeDisk } : {}),
    });
  }
}

const keyOf = (claim: Pick<Claim, "runId" | "epoch">): string => `${claim.runId}:${claim.epoch}`;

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
