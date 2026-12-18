// A claim's lease on the operator's 1Password: the values its run was granted, read once and held in the runner's
// memory for the claim alone, never written to the journal, a disk or a log. One lease per claim, dropped with it.
//
//   - Read: the `op://` references asked are resolved in one request; an Environment (`op-env://`) is read whole once,
//     and every variable no reference of this claim names is dropped at once.
//   - Refresh: a value older than the TTL is read again at its next ask; a reference not yet read is read at its ask.
//     Concurrent asks share one read.
//   - Connection: the token is the server's (OP_SERVICE_ACCOUNT_TOKEN where it starts, else the one saved in Settings),
//     read again at every ask. A token removed or replaced since the lease read with it purges what it read.
//   - Host-keys mode (secret-hook.ts): with a secret hook, no token is read, from the environment or from Settings. The
//     claim's references are resolved by the host behind the hook, for this run, its agent and its claim's epoch, and the
//     answer holds values alone. An Environment (`op-env://`) is refused there. A lease made outside a run's claim (a
//     server's listing) refuses every reference in this mode.
//   - Failure, closed: any failure of the connection (a token 1Password refuses, revoked or expired, 1Password out of
//     reach) purges every value the lease holds, and each ask is refused by name until a read succeeds again. A rate
//     limit refuses what is not held and keeps what is.
//   - Cut: a value shorter than MIN_SECRET is refused: the run's redactor could not cut it from what the run writes.
import { createHash } from "node:crypto";
import { MIN_SECRET } from "../redact/secrets.js";
import { getSealedKey } from "../server-keys.js";
import type { SealedKeys } from "../store/store.js";
import { parseRef, type VaultRef } from "./refs.js";
import { askHost, hostKeysOn, processSecretHook, type SecretClaim, type SecretHook, SECRET_ASK_MAX_ITEMS, valuesOf } from "../secret-hook.js";
import { type ClientMaker, failureOf, makerFor, type Resolved, TOKEN_ENV, VaultFailure, type VaultReader, vaultReader } from "./vault.js";

/** How long a value read is served before the next ask reads it again: the longest a revoked token's value is served. */
export const LEASE_TTL_MS = 5 * 60_000;

/** One reference's answer to a claim: its value, or why it has none, in words that never hold a value. */
export type Granted = { value: string } | { refused: string };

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
  /** Host-keys mode: the hook the claim's references are resolved through (secret-hook.ts). Absent, this process's own
   *  hook (processSecretHook) when its environment sets one; the mode still holds when neither is set but `env` sets the
   *  hook's URL, and no token is read then either. */
  readonly host?: SecretHook;
  /** The run's agent, which the host checks a reference's grant against. */
  readonly agentId?: string | (() => Promise<string | undefined>);
}

/** Why a reference is refused in host-keys mode outside a run's claim. */
export const HOST_ONLY = "1Password values come from this server's host, per run: a reference resolves only in a run";
/** Why an Environment reference is refused in host-keys mode. */
export const HOST_NO_ENVIRONMENT = "an Environment reference (op-env://) is not resolved through the host: use an op:// item reference";

/** A reader over the host's secret hook for one claim: references resolved for this run alone, values only. A failed
 *  ask is a failure of the connection (the lease fails closed); a reference the host refuses is refused by name. */
export function hostReader(hook: SecretHook, claim: { readonly runId: string; readonly epoch: number }, agentId: () => Promise<string | undefined>): VaultReader {
  return {
    async resolve(refs) {
      const out = new Map<string, Resolved>();
      const items = [...new Set(refs.filter((ref) => ref.kind === "item").map((ref) => ref.ref))];
      const agent = items.length ? await agentId() : undefined;
      if (items.length && !agent) throw new VaultFailure("unreachable", "the run's agent could not be read");
      const asker: SecretClaim = { runId: claim.runId, epoch: claim.epoch, agentId: agent ?? "" };
      for (let at = 0; at < items.length; at += SECRET_ASK_MAX_ITEMS / 2) {
        const part = items.slice(at, at + SECRET_ASK_MAX_ITEMS / 2);
        const got = await askHost(hook, asker, { kind: "secret_values", purpose: "command", names: [], refs: part });
        if ("failed" in got) throw new VaultFailure("unreachable", got.failed);
        const read = valuesOf(got.answer, { names: [], refs: part });
        for (const ref of part) out.set(ref, ref in read.refs ? { value: read.refs[ref]! } : { refused: read.refused[ref] ?? "the host did not answer for it" });
      }
      return out;
    },
    async environment() {
      throw new VaultFailure("unreachable", HOST_NO_ENVIRONMENT);
    },
    async check() {},
  };
}

/** The connection a lease read with: its token and which version of it (the saved row's time, or the environment's). */
type Connection = { token: string; version: string; reader: VaultReader };

/** The version of the host's connection: one per claim, never a token's. */
const HOST_VERSION = "host";

/** Why no value is granted while no token is set. */
export const NOT_CONNECTED = "this server has no 1Password connected (Settings → API Keys → 1Password)";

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

  /** `claim`: the run's claim this lease is for (leaseFor's); none for a lease of a server's own. */
  constructor(private readonly deps: LeaseDeps, private readonly claim?: { readonly runId: string; readonly epoch: number }) {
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
    const host = this.hostMode();
    for (const text of refs) {
      const ref = parseRef(text);
      if ("error" in ref) out.set(text, { refused: `not a 1Password reference: ${ref.error}` });
      else if (host && ref.kind === "environment") out.set(text, { refused: HOST_NO_ENVIRONMENT });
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

  /** Whether this lease is in host-keys mode: given a hook, or in a process whose environment sets one. */
  private hostMode(): boolean {
    return this.deps.host !== undefined || hostKeysOn(this.deps.env) || hostKeysOn(process.env);
  }

  /** Host-keys mode's connection: the host's reader for this claim, never a token. None outside a run's claim. */
  private hostConnection(): Connection | undefined {
    const hook = this.deps.host ?? processSecretHook();
    const { agentId } = this.deps;
    if (!hook || !this.claim || agentId === undefined) {
      this.purge(undefined, HOST_ONLY);
      return undefined;
    }
    if (this.connection?.version === HOST_VERSION) return this.connection;
    this.held.clear();
    this.refusals.clear();
    this.connection = { token: "", version: HOST_VERSION, reader: hostReader(hook, this.claim, typeof agentId === "string" ? async () => agentId : agentId) };
    return this.connection;
  }

  private async connectOnce(): Promise<Connection | undefined> {
    // Host-keys mode reads no token: not the environment's, not the one saved in Settings.
    if (this.hostMode()) return this.hostConnection();
    const own = this.deps.env[TOKEN_ENV];
    let token: string | undefined;
    let version: string;
    if (own) {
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
    this.failed = words ?? (failure ? (this.hostMode() ? `the host did not resolve it (${failure.message})` : `1Password refused the connection (${failure.message})`) : NOT_CONNECTED);
  }

  /** The claim's end: every value forgotten, and every later ask refused. */
  drop(): void {
    this.dropped = true;
    this.held.clear();
    this.refusals.clear();
    this.connection = undefined;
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
  const lease = new VaultLease(deps, claim);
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
