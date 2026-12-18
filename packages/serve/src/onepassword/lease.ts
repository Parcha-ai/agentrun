// A claim's lease on the operator's 1Password: the values its run was granted, read once and held in the runner's
// memory for the claim alone, never written to the journal, a disk or a log. One lease per claim, dropped with it.
//
//   - Read: the `op://` references asked are resolved in one request; an Environment (`op-env://`) is read whole once,
//     and every variable no reference of this claim names is dropped at once.
//   - Refresh: a value older than the TTL is read again at its next ask; a reference not yet read is read at its ask.
//     Concurrent asks share one read.
//   - Connection: the token is the server's (OP_SERVICE_ACCOUNT_TOKEN where it starts, else the one saved in Settings),
//     read again at every ask. A token removed or replaced since the lease read with it purges what it read.
//   - Failure, closed: any failure of the connection (a token 1Password refuses, revoked or expired, 1Password out of
//     reach) purges every value the lease holds, and each ask is refused by name until a read succeeds again. A rate
//     limit refuses what is not held and keeps what is.
//   - Cut: a value shorter than MIN_SECRET is refused: the run's redactor could not cut it from what the run writes.
import { createHash } from "node:crypto";
import { MIN_SECRET } from "../redact/secrets.js";
import { openSealed } from "../server-keys.js";
import type { SealedKeys } from "../store/store.js";
import { parseRef, type VaultRef } from "./refs.js";
import { type ClientMaker, failureOf, makerFor, TOKEN_ENV, VaultFailure, type VaultReader, vaultReader } from "./vault.js";

/** How long a value read is served before the next ask reads it again: the longest a revoked token's value is served. */
export const LEASE_TTL_MS = 5 * 60_000;

/** One reference's answer to a claim: its value, or why it has none, in words that never hold a value. */
export type Granted = { value: string } | { refused: string; replaced?: true };

export interface LeaseDeps {
  /** The store's sealed keys (the saved token's row) and the seal key it opens under. */
  readonly store: { readonly sealedKeys: Pick<SealedKeys, "get"> };
  readonly sealKey: Buffer | undefined;
  /** The runner's environment: its own OP_SERVICE_ACCOUNT_TOKEN wins over the saved one, and AGENTRUN_1PASSWORD_FAKE. */
  readonly env: NodeJS.ProcessEnv;
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** A test's client maker, in place of makerFor(env)'s. */
  readonly maker?: ClientMaker;
}

/** The connection a lease read with: its token and which version of it (the sealed row's digest, or the environment's). */
type Connection = { token: string; version: string; reader: VaultReader; replacedGeneration: number | undefined };
const sealedVersion = (row: Uint8Array) => createHash("sha256").update(row).digest("hex");
const maskableToken = (token: string) => token.length >= MIN_SECRET && /^[\x21-\x7e]+$/.test(token);

/** Why no value is granted while no token is set. */
export const NOT_CONNECTED = "this server has no 1Password connected (Settings → API Keys → 1Password)";

export class VaultLease {
  private readonly ttl: number;
  private readonly now: () => number;
  private connection: Connection | undefined;
  private readonly held = new Map<string, { value: string; at: number }>();
  private failed: string | undefined;
  private reading: Promise<void> | undefined;
  /** A lookup can be shared until it samples the connection. Later requests share the next lookup. */
  private generation = 0;
  private connecting: { generation: number; read: Promise<Connection | undefined> } | undefined;
  private changes = 0;
  private dropped = false;

  constructor(private readonly deps: LeaseDeps) {
    this.ttl = deps.ttlMs ?? LEASE_TTL_MS;
    this.now = deps.now ?? Date.now;
  }

  /** A pane can combine values read across lookups while this stays the same. Sampling the same connection
   *  again closes a lookup for sharing but leaves its values valid. */
  get connectionGeneration(): number {
    return this.changes;
  }

  /** A pane can retry a lookup across one rotation. A reconnect starts fresh after a disconnect. */
  directlyReplaces(generation: number): boolean {
    return this.connection?.replacedGeneration === generation;
  }

  /** A queued command must still belong to this connection. Compare the sealed revision under the bridge's
   *  claim lock, without joining a pending lookup or opening a replacement credential. Check the lease
   *  and environment synchronously at handoff, after the last wait for the claim or another frame. */
  async connectionCheck(generation: number, token: string | undefined, readKey?: SealedKeys["get"]): Promise<() => boolean> {
    const connection = this.connection;
    if (!connection || generation !== this.changes || (token !== undefined && connection.token !== token)) return () => false;
    if (connection.version === "env") return () => this.connection === connection && this.deps.env[TOKEN_ENV] === connection.token;
    const row = await (readKey ? readKey(TOKEN_ENV) : this.deps.store.sealedKeys.get(TOKEN_ENV));
    const same = row !== undefined && sealedVersion(row) === connection.version;
    return () => same && this.connection === connection && !this.deps.env[TOKEN_ENV];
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

  /** A default pane can display a token saved in the workspace. Read it only for masking, without opening a
   *  vault client or making named grants wait behind this lookup. */
  async maskPaneToken(mask: (value: string) => void, deadline: number): Promise<void> {
    if (this.dropped) return;
    const { env: { [TOKEN_ENV]: own }, store, sealKey } = this.deps;
    const row = own || !sealKey ? undefined : await store.sealedKeys.get(TOKEN_ENV).catch(async (error: unknown) => {
      // Retry one failed read within the pane's original startup budget.
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (this.dropped || performance.now() >= deadline) throw error;
      return store.sealedKeys.get(TOKEN_ENV);
    });
    const opened = row && sealKey ? openSealed(sealKey, TOKEN_ENV, row, undefined) : undefined;
    if (opened && "unreadable" in opened) throw new Error(opened.unreadable);
    const token = own || opened?.value;
    if (!this.dropped && token && maskableToken(token)) mask(token);
  }

  /** Only for a pane the host opted in. Recheck the same connection as grant() at every command, even inside the
   *  reference TTL. Never forward a storage error or a value that cannot be masked in command output. */
  async paneToken(): Promise<Granted> {
    const ended = { refused: "the run's claim has ended" };
    if (this.dropped) return ended;
    let connection: Connection | undefined;
    try {
      connection = await this.connect();
    } catch {
      const refused = "the 1Password connection could not be read";
      this.purge(undefined, refused);
      return { refused };
    }
    if (this.dropped) return ended;
    if (!connection || this.connection !== connection) return { refused: NOT_CONNECTED };
    if (!maskableToken(connection.token)) return { refused: "the 1Password connection is not a maskable service account token" };
    return { value: connection.token };
  }

  /** The answer for each of `refs`, by its text. One that does not parse is refused unread. */
  async grant(refs: readonly string[], maskConnection?: (token: string) => void): Promise<Map<string, Granted>> {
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
    // The pane's parallel mask lookup may have sampled an earlier account. Capture this one before any further wait.
    if (maskConnection && maskableToken(connection.token)) maskConnection(connection.token);
    const stale = (ref: string) => {
      const one = this.held.get(ref);
      return !one || this.now() - one.at >= this.ttl;
    };
    let replaced = false;
    if (known.some(stale)) {
      // One read at a time: an ask that comes while one runs waits for it, then reads what is still stale.
      while (this.reading) await this.reading.catch(() => undefined);
      const wanted = known.filter(stale);
      // The connection as it is now: one made again while this ask waited (a token saved, a purge) is the one to read
      // with; none left, the ask is refused below with why.
      const current = this.connection;
      if (maskConnection && current && current !== connection && maskableToken(current.token)) maskConnection(current.token);
      if (wanted.length && current) {
        this.reading = this.read(current, wanted);
        try {
          await this.reading;
          // Another command can install a new account during this read. Distinguish its discarded answer
          // from a real refusal by the account that is still connected.
          replaced = this.connection !== undefined && this.connection !== current;
        } finally {
          this.reading = undefined;
        }
      }
    }
    for (const ref of known) {
      const one = this.held.get(ref);
      if (one && !stale(ref)) out.set(ref, { value: one.value });
      else if (replaced) out.set(ref, { refused: "the 1Password connection changed during the read", replaced: true });
      else out.set(ref, { refused: this.refusals.get(ref) ?? this.failed ?? "1Password did not answer for it" });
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
      // A failed read from the previous connection cannot purge its replacement.
      if (this.dropped || this.connection !== connection) return;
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
    const generation = this.generation;
    const pending = this.connecting;
    if (pending?.generation === generation) return pending.read;
    // Serialize connection changes. Callers behind a sampled row wait for it but take one fresh snapshot,
    // even if the earlier lookup failed. Nothing retries a read that has already started for this caller.
    const lookup = () => this.connectOnce();
    const read = (pending ? pending.read.then(lookup, lookup) : lookup()).finally(() => {
      if (this.connecting?.read === read) this.connecting = undefined;
    });
    this.connecting = { generation, read };
    return read;
  }

  private async connectOnce(): Promise<Connection | undefined> {
    if (this.dropped) return undefined;
    // A different process can disconnect or rotate the saved row without notifying this runner. Close this
    // generation as soon as we start reading it, before anyone can join a snapshot taken before their call.
    this.generation++;
    const own = this.deps.env[TOKEN_ENV];
    let token: string | undefined;
    let version: string;
    if (own) {
      token = own;
      version = "env";
    } else {
      const row = await this.deps.store.sealedKeys.get(TOKEN_ENV);
      // Open the very row we version. A second lookup could see a different token during rotation.
      const opened = row && this.deps.sealKey ? openSealed(this.deps.sealKey, TOKEN_ENV, row, undefined) : undefined;
      token = opened && "value" in opened ? opened.value : undefined;
      // Which saved token: a hash of its sealed bytes, which a save makes new (a fresh IV), so a token saved again or
      // replaced is a new version. The hash is of the ciphertext alone.
      version = row ? sealedVersion(row) : "none";
    }
    if (!token) {
      this.purge(undefined, NOT_CONNECTED);
      return undefined;
    }
    if (this.connection && this.connection.version === version && this.connection.token === token) return this.connection;
    // A token saved since (or the first read): nothing read with another token stays.
    const replacedGeneration = this.connection && this.changes;
    if (this.connection) this.discardConnection();
    const maker = this.deps.maker ?? (await makerFor(this.deps.env));
    // A sealed row or the reader's factory may have answered after the claim ended.
    if (this.dropped) return undefined;
    this.connection = { token, version, reader: vaultReader(token, maker), replacedGeneration };
    return this.connection;
  }

  private discardConnection(): void {
    this.generation++;
    this.changes++;
    this.held.clear();
    this.refusals.clear();
    this.connection = undefined;
  }

  /** Every value dropped, and why each ask is refused until a read succeeds. */
  private purge(failure: VaultFailure | undefined, words?: string): void {
    this.discardConnection();
    this.failed = words ?? (failure ? `1Password refused the connection (${failure.message})` : NOT_CONNECTED);
  }

  /** The claim's end: every value forgotten, and every later ask refused. */
  drop(): void {
    this.dropped = true;
    this.purge(undefined, "the run's claim has ended");
  }
}

/** The runner's leases, one per run it holds a claim of, each with its claim's epoch. */
const leases = new Map<string, { epoch: number; lease: VaultLease }>();

/** The lease of `claim` while this runner holds it: made at its first ask, shared by every consumer of the claim (an MCP
 *  server's headers, a pane's commands), so an Environment is read once for all of them. A claim of the run taken again
 *  (a later epoch) gets a new lease, and the earlier one is dropped: no value read for one claim serves another. An
 *  earlier claim still asking gets a lease that refuses everything. */
export function leaseFor(claim: { readonly runId: string; readonly epoch: number }, deps: LeaseDeps): VaultLease {
  const had = leases.get(claim.runId);
  if (had?.epoch === claim.epoch) return had.lease;
  const lease = new VaultLease(deps);
  if (had && had.epoch > claim.epoch) {
    lease.drop();
    return lease;
  }
  had?.lease.drop();
  leases.set(claim.runId, { epoch: claim.epoch, lease });
  return lease;
}

/** `claim` let go (runner.ts, beside its carried values): its lease forgets every value, and a consumer still holding it
 *  is refused from here on. A later claim's lease is not touched. */
export function dropLease(claim: { readonly runId: string; readonly epoch: number }): void {
  const had = leases.get(claim.runId);
  if (had?.epoch !== claim.epoch) return;
  had.lease.drop();
  leases.delete(claim.runId);
}
