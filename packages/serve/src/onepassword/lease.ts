// A claim's lease on the operator's 1Password: the values its run was granted, read once and held in the runner's
// memory for the claim alone, never written to the journal, a disk or a log. One lease per claim, dropped with it.
//
//   - Read: the `op://` references asked are resolved in one request; an Environment (`op-env://`) is read whole once,
//     and every variable no reference of this claim names is dropped at once.
//   - Refresh: a value older than the TTL is read again at its next ask; a reference not yet read is read at its ask.
//     Concurrent asks share one read.
//   - Connection: the token is the run's own when it carries one (onepassword/run-token.ts), opened once per claim and
//     shared with its commands (claimRunToken); else the server's (OP_SERVICE_ACCOUNT_TOKEN where
//     it starts, else the one saved in Settings), read again at every ask. A run's own token wins over both: on a
//     server that hosts many workspaces, the runner's token is the whole install's, and a run of one workspace reads
//     with that workspace's alone. On an API-only server (AGENTRUN_API_ONLY=1, which the
//     store holds for its runners: mcp-api-only-origins.ts API_ONLY_MCP_ORIGINS_KEY) the server's token is never read:
//     a run that carries none of its own reads no 1Password, and a listing reads none. A self-hosted server keeps its
//     own. A run's launch that does not open is a failure of the connection, never a fallback to the server's. A token
//     removed or replaced since the lease read with it purges what it read.
//   - Failure, closed: any failure of the connection (a token 1Password refuses, revoked or expired, 1Password out of
//     reach) purges every value the lease holds, and each ask is refused by name until a read succeeds again. A rate
//     limit refuses what is not held and keeps what is.
//   - Cut: a value shorter than MIN_SECRET is refused: the run's redactor could not cut it from what the run writes.
import { createHash } from "node:crypto";
import { MIN_SECRET } from "../redact/secrets.js";
import { heldApiOnlyMcpOrigins } from "../mcp-api-only-origins.js";
import { getSealedKey } from "../server-keys.js";
import type { SealedKeys } from "../store/store.js";
import { parseRef, type VaultRef } from "./refs.js";
import { openRunOnePassword, type RunLaunchReader } from "./run-token.js";
import { type ClientMaker, failureOf, makerFor, TOKEN_ENV, VaultFailure, type VaultReader, vaultReader } from "./vault.js";

/** How long a value read is served before the next ask reads it again: the longest a revoked token's value is served. */
export const LEASE_TTL_MS = 5 * 60_000;

/** One reference's answer to a claim: its value, or why it has none, in words that never hold a value. */
export type Granted = { value: string } | { refused: string };

export interface LeaseDeps {
  /** The store's sealed keys (the saved token's row), its runs' launches (a run's own token), its settings (whether the
   *  server is API-only, hostsWorkspaces), and the seal key the first two open under. */
  readonly store: { readonly sealedKeys: Pick<SealedKeys, "get">; readonly runs?: RunLaunchReader; readonly settings?: { get(key: string): Promise<unknown> } };
  readonly sealKey: Buffer | undefined;
  /** The runner's environment: its own OP_SERVICE_ACCOUNT_TOKEN wins over the saved one, and AGENTRUN_1PASSWORD_FAKE. */
  readonly env: NodeJS.ProcessEnv;
  /** The claim's run, whose own token (its launch's, run-token.ts) wins over the runner's and the saved one. */
  readonly runId?: string;
  /** The claim's epoch (leaseFor's): the run's token is then the one its claim opened for its commands (claimRunToken). */
  readonly epoch?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** A test's client maker, in place of makerFor(env)'s. */
  readonly maker?: ClientMaker;
}

/** The connection a lease read with: its token and which version of it (the saved row's time, or the environment's). */
type Connection = { token: string; version: string; reader: VaultReader };

/** Why no value is granted while no token is set. */
export const NOT_CONNECTED = "this server has no 1Password connected (Settings → API Keys → 1Password)";

/** Why no value is granted to a run that carries no token of its own on a server that hosts many workspaces. */
export const NO_RUN_TOKEN = "this run was handed no 1Password token of its own, and this server hosts many workspaces: it never reads with its own";

/** Whether the store's server hosts many workspaces: it serves the API-only profile (AGENTRUN_API_ONLY=1), which it holds
 *  in the store for its runners at start (mcp-api-only-origins.ts holdApiOnlyMcpOrigins). A store with no settings is
 *  a self-hosted one's; a read that fails is taken as hosting many, so it never falls back to the server's token. */
export async function hostsWorkspaces(store: LeaseDeps["store"]): Promise<boolean> {
  if (!store.settings) return false;
  return heldApiOnlyMcpOrigins({ settings: store.settings }).then((held) => held !== undefined, () => true);
}

export class VaultLease {
  private readonly ttl: number;
  private readonly now: () => number;
  private connection: Connection | undefined;
  private readonly held = new Map<string, { value: string; at: number }>();
  private failed: string | undefined;
  private reading: Promise<void> | undefined;
  /** The connection being made, shared: callers that come while it is made get the same one. */
  private connecting: Promise<Connection | undefined> | undefined;
  private dropped = false;

  constructor(private readonly deps: LeaseDeps) {
    this.ttl = deps.ttlMs ?? LEASE_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  /** Every reference this claim was asked for so far: the only ones it reads, and an Environment's variables kept are
   *  those these name. Whoever asks decides it may (an owner-written slot, a grant); the lease reads nothing else. */
  private readonly asked = new Map<string, VaultRef>();

  /** References the claim will ask for (every server it opens names them), told before any is read: an Environment
   *  read for one of them keeps the variables each of these names too, so two servers that share it read it once. Reads
   *  nothing, and grants nothing until asked. One that does not parse is left out. */
  expect(refs: readonly string[]): void {
    if (this.dropped) return;
    for (const text of refs) {
      const ref = parseRef(text);
      if (!("error" in ref)) this.asked.set(text, ref);
    }
  }

  /** The answer for each of `refs`, by its text. One that does not parse is refused unread. */
  async grant(refs: readonly string[]): Promise<Map<string, Granted>> {
    const out = new Map<string, Granted>();
    if (this.dropped) {
      for (const ref of refs) out.set(ref, { refused: "the run's claim has ended" });
      return out;
    }
    for (const text of refs) {
      const ref = parseRef(text);
      if ("error" in ref) out.set(text, { refused: `not a 1Password reference: ${ref.error}` });
      else this.asked.set(text, ref);
    }
    const known = refs.filter((ref) => !out.has(ref));
    if (!known.length) return out;
    // No token set: refused as not connected. The client maker itself failing (it never reads 1Password) is a failure.
    const connection = await this.connect().catch((error: unknown) => (this.purge(failureOf(error)), undefined));
    if (!connection) {
      for (const ref of known) out.set(ref, { refused: this.failed ?? NOT_CONNECTED });
      return out;
    }
    const stale = (ref: string) => {
      const one = this.held.get(ref);
      return !one || this.now() - one.at >= this.ttl;
    };
    if (known.some(stale)) {
      // One read at a time: an ask that comes while one runs waits for it, then reads what is still stale.
      while (this.reading) await this.reading.catch(() => undefined);
      const wanted = known.filter(stale);
      // The connection as it is now: one made again while this ask waited (a token saved, a purge) is the one to read
      // with; none left, the ask is refused below with why.
      const current = this.connection;
      if (wanted.length && current) {
        this.reading = this.read(current, wanted);
        try {
          await this.reading;
        } finally {
          this.reading = undefined;
        }
      }
    }
    for (const ref of known) {
      const one = this.held.get(ref);
      out.set(ref, one && !stale(ref) ? { value: one.value } : { refused: this.refusals.get(ref) ?? this.failed ?? "1Password did not answer for it" });
    }
    return out;
  }

  /** Why each reference read last had no value (1Password's per-reference answer, or this lease's own rule). */
  private readonly refusals = new Map<string, string>();

  /** `wanted` read from 1Password: the items in one request, each Environment once. */
  private async read(connection: Connection, wanted: readonly string[]): Promise<void> {
    const at = this.now();
    const refs = wanted.map((text) => this.asked.get(text)!);
    try {
      const got = await connection.reader.resolve(refs);
      // Each Environment on its own: one the token can't read (not shared, gone) refuses its own references only. The
      // SDK raises the same Error for that as for a revoked token, so a failed Environment is followed by a check of the
      // connection itself (its vaults listed): when that fails too, the connection is what failed, and the lease purges.
      const environments = new Map<string, Map<string, string> | VaultFailure>();
      for (const id of new Set(refs.flatMap((ref) => (ref.kind === "environment" ? [ref.environment] : [])))) {
        const all = await connection.reader.environment(id).catch(async (error: unknown) => {
          const failure = failureOf(error);
          if (failure.kind === "refused") throw failure;
          if (failure.kind !== "rate_limited") await connection.reader.check();
          return failure;
        });
        if (all instanceof VaultFailure) {
          environments.set(id, all);
          continue;
        }
        // Only the variables this claim names are kept; the rest of the Environment is dropped here.
        const named = new Map<string, string>();
        for (const ref of this.asked.values()) if (ref.kind === "environment" && ref.environment === id && all.has(ref.variable)) named.set(ref.variable, all.get(ref.variable)!);
        environments.set(id, named);
      }
      if (this.dropped || this.connection !== connection) return;
      this.failed = undefined;
      // Each Environment read answers every reference of it the claim named (told ahead or asked before), not only the
      // ones this read was for: the next ask of one is served without reading it again.
      const answered = new Set(refs.map((ref) => ref.ref));
      const also = [...this.asked.values()].filter((ref) => ref.kind === "environment" && environments.get(ref.environment) instanceof Map && !answered.has(ref.ref));
      for (const ref of [...refs, ...also]) {
        const environment = ref.kind === "environment" ? environments.get(ref.environment) : undefined;
        const answer: Granted =
          ref.kind === "item" ? (got.get(ref.ref) ?? { refused: "1Password did not answer for it" })
          : environment instanceof VaultFailure ? { refused: environment.kind === "rate_limited" ? `1Password's rate limit (${environment.message})` : `1Password refused the Environment (${environment.message})` }
          : environment?.has(ref.variable) ? { value: environment.get(ref.variable)! }
          : { refused: "no variable of that name in the Environment" };
        if (environment instanceof VaultFailure && environment.kind === "rate_limited") {
          // As for items: what is held stays.
          this.refusals.set(ref.ref, (answer as { refused: string }).refused);
        } else if ("value" in answer && answer.value.length < MIN_SECRET) {
          this.held.delete(ref.ref);
          this.refusals.set(ref.ref, `its value is shorter than ${MIN_SECRET} characters, too short to cut from what the run writes`);
        } else if ("value" in answer) {
          this.held.set(ref.ref, { value: answer.value, at });
          this.refusals.delete(ref.ref);
        } else {
          this.held.delete(ref.ref);
          this.refusals.set(ref.ref, answer.refused);
        }
      }
    } catch (error) {
      const failure = failureOf(error);
      if (failure.kind === "rate_limited") {
        for (const ref of refs) this.refusals.set(ref.ref, `1Password's rate limit (${failure.message})`);
        return;
      }
      this.purge(failure);
    }
  }

  /** The connection to read with: the token read again (the environment's, else the saved row's), and the reader kept
   *  while it is the same token. A token removed purges the lease; one replaced starts it again. */
  private connect(): Promise<Connection | undefined> {
    // One at a time: two asks that both find the token changed make one connection, never one each, the second
    // replacing the first while its read runs.
    this.connecting ??= this.connectOnce().finally(() => (this.connecting = undefined));
    return this.connecting;
  }

  /** The claim's run's own token, opened once and kept for the claim (runToken). */
  private runTokenRead: Promise<string | undefined> | undefined;

  /** The run's own token as the claim first opened it from its launch, the same for every later ask of the claim. A
   *  claim's lease (leaseFor) reads the one open its commands read (claimRunToken), whichever asks first; a lease made
   *  apart opens it once itself. A read that throws is not kept: the next ask opens the launch again. */
  private runToken(): Promise<string | undefined> {
    const { runId, epoch, store, sealKey } = this.deps;
    if (runId === undefined || !store.runs || !sealKey) return Promise.resolve(undefined);
    const runs = store.runs;
    if (epoch !== undefined) return claimRunToken({ runId, epoch }, { runs, sealKey });
    this.runTokenRead ??= openRunOnePassword({ runs, sealKey }, runId).catch((error: unknown) => {
      this.runTokenRead = undefined;
      throw error;
    });
    return this.runTokenRead;
  }

  private async connectOnce(): Promise<Connection | undefined> {
    const carried = await this.runToken();
    if (!carried && (await hostsWorkspaces(this.deps.store))) {
      this.purge(undefined, NO_RUN_TOKEN);
      return undefined;
    }
    const own = this.deps.env[TOKEN_ENV];
    let token: string | undefined;
    let version: string;
    if (carried) {
      token = carried;
      version = "run";
    } else if (own) {
      token = own;
      version = "env";
    } else {
      const row = await this.deps.store.sealedKeys.get(TOKEN_ENV);
      token = row && this.deps.sealKey ? await getSealedKey(this.deps.store, this.deps.sealKey, TOKEN_ENV) : undefined;
      // Which saved token: a hash of its sealed bytes, which a save makes new (a fresh IV), so a token saved again or
      // replaced is a new version. The hash is of the ciphertext alone.
      version = row ? createHash("sha256").update(row).digest("hex") : "none";
    }
    if (!token) {
      this.purge(undefined, NOT_CONNECTED);
      return undefined;
    }
    if (this.connection && this.connection.version === version && this.connection.token === token) return this.connection;
    // A token saved since (or the first read): nothing read with another token stays.
    this.held.clear();
    this.refusals.clear();
    this.connection = { token, version, reader: vaultReader(token, this.deps.maker ?? (await makerFor(this.deps.env))) };
    return this.connection;
  }

  /** Every value dropped, and why each ask is refused until a read succeeds. */
  private purge(failure: VaultFailure | undefined, words?: string): void {
    this.held.clear();
    this.refusals.clear();
    this.connection = undefined;
    this.failed = words ?? (failure ? `1Password refused the connection (${failure.message})` : NOT_CONNECTED);
  }

  /** The claim's end: every value forgotten, and every later ask refused. */
  drop(): void {
    this.dropped = true;
    this.runTokenRead = undefined;
    this.held.clear();
    this.refusals.clear();
    this.connection = undefined;
  }
}

/** The store a claim is of, by its runs' launches where it has them, else by the store itself: one process may hold claims
 *  of several stores (servers apart, a test's), and a run id and an epoch are only one store's. */
type StoreScope = object;

/** Each scope's entry for `runId` in `map`, made empty at the first ask. */
function inScope<T>(map: Map<string, Map<StoreScope, T>>, runId: string): Map<StoreScope, T> {
  let scoped = map.get(runId);
  if (!scoped) map.set(runId, (scoped = new Map()));
  return scoped;
}

/** `scope`'s entry for `runId` in `map` forgotten when it is still `entry`, and the run's emptied map with it. */
function forget<T>(map: Map<string, Map<StoreScope, T>>, runId: string, scope: StoreScope, entry: T): void {
  const scoped = map.get(runId);
  if (scoped?.get(scope) !== entry) return;
  scoped.delete(scope);
  if (scoped.size === 0) map.delete(runId);
}

/** The runner's leases, one per run it holds a claim of in each store, each with its claim's epoch. */
const leases = new Map<string, Map<StoreScope, { epoch: number; lease: VaultLease }>>();

/** The run's own token per claim this runner holds, by run and store, with its claim's epoch (claimRunToken). */
const runTokens = new Map<string, Map<StoreScope, { epoch: number; read: Promise<string | undefined> }>>();

/** `claim`'s run's own token, opened from its launch once for the claim and shared by its commands
 *  (runner/claim-secrets.ts claimOnePasswordToken) and its lease: a message that replaces the token between the two
 *  reaches both at the run's next claim, never one of them in this one. Kept by the store the launch is read from
 *  (`deps.runs`): a claim of the same run id and epoch in another store opens its own. An open that throws is not kept;
 *  an earlier claim's ask opens it unkept. Forgotten at the claim's release (dropLease). `launch`: the claim's launch as
 *  a read already asked for it (the runner's claim read, run-child-host.ts), opened in place of a read of its own when
 *  this is the claim's first ask. */
export function claimRunToken(claim: { readonly runId: string; readonly epoch: number }, deps: { readonly runs: RunLaunchReader; readonly sealKey: Buffer }, launch?: Promise<{ readonly sealed: Uint8Array | null }>): Promise<string | undefined> {
  const scoped = inScope(runTokens, claim.runId);
  const had = scoped.get(deps.runs);
  if (had?.epoch === claim.epoch) return had.read;
  if (had && had.epoch > claim.epoch) return openRunOnePassword(deps, claim.runId);
  const kept = { epoch: claim.epoch, read: openRunOnePassword(deps, claim.runId, launch) };
  kept.read.catch(() => forget(runTokens, claim.runId, deps.runs, kept));
  scoped.set(deps.runs, kept);
  return kept.read;
}

/** The lease of `claim` while this runner holds it: made at its first ask, shared by every consumer of the claim (an MCP
 *  server's headers, a pane's commands), so an Environment is read once for all of them. A claim of the run taken again
 *  (a later epoch) gets a new lease, and the earlier one is dropped: no value read for one claim serves another. An
 *  earlier claim still asking gets a lease that refuses everything. Kept by store (`deps.store`, by its runs' launches
 *  where it has them): a claim of the same run id and epoch in another store gets its own lease. */
export function leaseFor(claim: { readonly runId: string; readonly epoch: number }, deps: LeaseDeps): VaultLease {
  const scope: StoreScope = deps.store.runs ?? deps.store;
  const scoped = inScope(leases, claim.runId);
  const had = scoped.get(scope);
  if (had?.epoch === claim.epoch) return had.lease;
  const lease = new VaultLease({ ...deps, runId: claim.runId, epoch: claim.epoch });
  if (had && had.epoch > claim.epoch) {
    lease.drop();
    return lease;
  }
  had?.lease.drop();
  scoped.set(scope, { epoch: claim.epoch, lease });
  return lease;
}

/** `claim` let go (runner.ts, beside its carried values): its lease forgets every value, and a consumer still holding it
 *  is refused from here on. A later claim's lease is not touched. The release names no store, so a claim of the same run
 *  id and epoch in another store of this process is let go too: what it read is forgotten, never served to this one. */
export function dropLease(claim: { readonly runId: string; readonly epoch: number }): void {
  for (const [scope, kept] of [...(runTokens.get(claim.runId) ?? [])]) if (kept.epoch === claim.epoch) forget(runTokens, claim.runId, scope, kept);
  for (const [scope, had] of [...(leases.get(claim.runId) ?? [])]) {
    if (had.epoch !== claim.epoch) continue;
    had.lease.drop();
    forget(leases, claim.runId, scope, had);
  }
}
