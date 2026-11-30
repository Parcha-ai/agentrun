/** A shared account check authorizes one generation, installation and model, never another provider charge. */
import { createHash, randomUUID } from "node:crypto";
import { canonical, isObject } from "./store/agent-body.js";
import type { Store } from "./store/store.js";
import type { CredentialHarness } from "./harness-credential.js";
import { NativeProviderAccounts, nativeAccountConflict, nativeAccountInvalid, nativeScope, NATIVE_ACCOUNT_UUID } from "./native-provider-accounts.js";

const SHA = /^[a-f0-9]{64}$/;
export type NativeAccountVerificationMutation = {
  readonly workspace_id: string; readonly expected_generation: number; readonly request_id: string;
  readonly agent_id: string; readonly snapshot: string; readonly revision: string;
  readonly expected_binding_id: string; readonly expected_binding_generation: number;
  readonly model: string; readonly accept_external_provider_billing: true;
};
export type NativeAccountVerificationIdentity = {
  readonly account_id: string; readonly workspace_id: string; readonly generation: number; readonly runtime: CredentialHarness;
  readonly installation_fingerprint: string; readonly model: string;
};
export type NativeAccountVerification = NativeAccountVerificationIdentity & {
  readonly request_id: string; readonly state: "pending" | "passed" | "failed";
  readonly reason?: "verification_failed" | "verification_interrupted" | "credential_changed";
};
type VerificationRecord = NativeAccountVerification & {
  readonly version: 1; readonly owner: string; readonly authorizer: string;
  readonly request: NativeAccountVerificationMutation;
};
const prefix = (id: string) => `native-provider.account-check.${id}.`;
const recordKey = (identity: NativeAccountVerificationIdentity) => prefix(identity.account_id)
  + createHash("sha256").update(canonical([identity.workspace_id, identity.generation, identity.runtime, identity.installation_fingerprint, identity.model])).digest("hex");
const lastKey = (id: string) => `native-provider.account-last-check.${id}`;
export function nativeAccountVerificationMutation(value: unknown): NativeAccountVerificationMutation {
  if (!isObject(value) || Object.keys(value).sort().join() !== "accept_external_provider_billing,agent_id,expected_binding_generation,expected_binding_id,expected_generation,model,request_id,revision,snapshot,workspace_id"
    || !nativeScope(value.workspace_id) || !nativeScope(value.agent_id) || !nativeScope(value.revision) || !nativeScope(value.model)
    || typeof value.snapshot !== "string" || !SHA.test(value.snapshot) || value.accept_external_provider_billing !== true
    || typeof value.request_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.request_id)
    || typeof value.expected_binding_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.expected_binding_id)
    || !Number.isSafeInteger(value.expected_generation) || Number(value.expected_generation) < 1
    || !Number.isSafeInteger(value.expected_binding_generation) || Number(value.expected_binding_generation) < 1) throw nativeAccountInvalid();
  return value as NativeAccountVerificationMutation;
}
function recordOf(value: unknown): VerificationRecord | undefined {
  if (value === undefined) return undefined;
  const fields = ["version", "owner", "authorizer", "request", "account_id", "workspace_id", "generation", "runtime", "installation_fingerprint", "model", "request_id", "state", "reason"];
  if (!isObject(value) || Object.keys(value).some(key => !fields.includes(key)) || value.version !== 1 || !nativeScope(value.owner) || !nativeScope(value.authorizer)
    || typeof value.account_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.account_id) || !nativeScope(value.workspace_id)
    || !Number.isSafeInteger(value.generation) || Number(value.generation) < 1 || value.runtime !== "antigravity"
    || typeof value.installation_fingerprint !== "string" || !SHA.test(value.installation_fingerprint) || !nativeScope(value.model)
    || typeof value.request_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.request_id) || !["pending", "passed", "failed"].includes(String(value.state))
    || value.reason !== undefined && !["verification_failed", "verification_interrupted", "credential_changed"].includes(String(value.reason))) throw nativeAccountConflict();
  nativeAccountVerificationMutation(value.request);
  const request = value.request as NativeAccountVerificationMutation;
  if (request.workspace_id !== value.workspace_id || request.expected_generation !== value.generation || request.model !== value.model || request.request_id !== value.request_id) throw nativeAccountConflict();
  return value as VerificationRecord;
}
function shown(record: VerificationRecord, owner?: string): NativeAccountVerification {
  const { version: _version, owner: worker, authorizer: _authorizer, request: _request, ...view } = record;
  return record.state === "pending" && owner !== undefined && worker !== owner
    ? { ...view, state: "failed", reason: "verification_interrupted" } : view;
}
export async function nativeAccountVerified(store: Pick<Store, "settings">, identity: NativeAccountVerificationIdentity): Promise<boolean> {
  const record = recordOf(await store.settings.get(recordKey(identity)));
  return record?.state === "passed" && Object.entries(identity).every(([key, value]) => record[key as keyof VerificationRecord] === value);
}
export class NativeProviderVerifications {
  constructor(readonly store: Store, readonly accounts: NativeProviderAccounts, readonly owner: string) {}
  async views(id: string, workspace: string, generation: number): Promise<NativeAccountVerification[]> {
    const rows = await this.store.settings.all({ prefix: prefix(id) });
    return rows.map(row => recordOf(row.value)).filter((record): record is VerificationRecord => Boolean(record
      && record.account_id === id && record.workspace_id === workspace && record.generation === generation)).map(record => shown(record, this.owner));
  }
  async latest(id: string, workspace: string, generation: number): Promise<NativeAccountVerification | undefined> {
    const value = recordOf(await this.store.settings.get(lastKey(id)));
    if (!value || value.account_id !== id || value.workspace_id !== workspace || value.generation !== generation) return undefined;
    const current = recordOf(await this.store.settings.get(recordKey(value)));
    return current?.request_id === value.request_id ? shown(current, this.owner) : shown(value, this.owner);
  }
  async begin(identity: NativeAccountVerificationIdentity, value: NativeAccountVerificationMutation, authorizer: string,
    fence: () => Promise<void>): Promise<VerificationRecord | undefined> {
    nativeAccountVerificationMutation(value);
    if (identity.runtime !== "antigravity" || identity.workspace_id !== value.workspace_id || identity.generation !== value.expected_generation || identity.model !== value.model
      || !nativeScope(authorizer) || !SHA.test(identity.installation_fingerprint)) throw nativeAccountConflict();
    await fence();
    await this.accounts.current(identity.workspace_id, { account_id: identity.account_id, account_generation: identity.generation }, identity.runtime);
    const key = recordKey(identity), before = recordOf(await this.store.settings.get(key));
    const record: VerificationRecord = { ...identity, version: 1, request: value, request_id: value.request_id, state: "pending", owner: this.owner, authorizer };
    const reservationKey = `native-provider.account-request.${identity.account_id}.${value.request_id}`;
    const held = await this.store.settings.get(reservationKey);
    const commitment = createHash("sha256").update(canonical({ ...identity, value, authorizer })).digest("hex");
    if (held !== undefined) {
      if (!isObject(held) || held.commitment !== commitment || held.kind !== "verify") throw nativeAccountConflict();
      if (before?.request_id === value.request_id) return undefined;
      throw nativeAccountConflict();
    }
    const latest = recordOf(await this.store.settings.get(lastKey(identity.account_id)));
    if (latest?.state === "pending" && latest.owner === this.owner) {
      const result = recordOf(await this.store.settings.get(recordKey(latest)));
      if (result?.state === "pending") throw nativeAccountConflict();
    }
    const reservation = { commitment, kind: "verify", nonce: randomUUID() };
    if (canonical(await this.store.settings.putIfAbsent(reservationKey, reservation)) !== canonical(reservation)) throw nativeAccountConflict();
    await this.store.flush();
    // One account-wide slot prevents concurrently consented checks from consuming the same generation in parallel.
    const last = lastKey(identity.account_id), saved = latest ? await this.store.settings.replaceIf(last, latest, record)
      : canonical(await this.store.settings.putIfAbsent(last, record)) === canonical(record);
    if (!saved) throw nativeAccountConflict();
    const replaced = before ? await this.store.settings.replaceIf(key, before, record)
      : canonical(await this.store.settings.putIfAbsent(key, record)) === canonical(record);
    if (!replaced) throw nativeAccountConflict();
    await this.store.flush();
    try { await fence(); }
    catch (error) {
      await this.store.settings.replaceIf(key, record, { ...record, state: "failed", reason: "credential_changed" });
      await this.store.flush();
      throw error;
    }
    return record;
  }
  async execute(record: VerificationRecord, options: { signal: AbortSignal; fence(): Promise<void>; execute(signal: AbortSignal): Promise<boolean>; pollMs?: number; timeoutMs?: number }): Promise<void> {
    const controller = new AbortController(), signal = AbortSignal.any([controller.signal, options.signal]);
    let reading: Promise<void> | undefined, stopped = false, ok = false;
    const current = async () => {
      await options.fence();
      await this.accounts.current(record.workspace_id, { account_id: record.account_id, account_generation: record.generation }, record.runtime);
    };
    const watch = () => {
      if (!reading && !stopped) reading = current().catch(() => controller.abort()).finally(() => { reading = undefined; });
    };
    const interval = setInterval(watch, options.pollMs ?? 1000), timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 240_000);
    try { signal.throwIfAborted(); await current(); signal.throwIfAborted(); ok = await options.execute(signal); await current(); }
    catch { ok = false; }
    finally { stopped = true; clearInterval(interval); clearTimeout(timeout); await reading; }
    const account = await this.accounts.read(record.account_id, record.workspace_id);
    const changed = !account || account.revoked || account.generation !== record.generation;
    const reason = changed ? "credential_changed" as const : signal.aborted ? "verification_interrupted" as const : !ok ? "verification_failed" as const : undefined;
    await this.store.settings.replaceIf(recordKey(record), record, { ...record, state: reason ? "failed" : "passed", ...(reason ? { reason } : {}) });
    await this.store.flush();
  }
}
