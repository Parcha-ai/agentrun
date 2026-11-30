/** A hosted native provider credential belongs to one agent and one immutable generation. */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";
import { canonical, isObject } from "./store/agent-body.js";
import { sealColumn, sealedAt, unsealColumn } from "./store/seal.js";
import type { SettingsGuard, Store } from "./store/store.js";
import { NativeProviderAccounts, nativeAccountConflict, nativeAccountKey, nativeScope, NATIVE_ACCOUNT_UUID } from "./native-provider-accounts.js";

export { HOST_HARNESS_CREDENTIALS_ENV } from "./env-switch.js";
export const NATIVE_CREDENTIAL_KEYS = { cursor: "CURSOR_API_KEY", antigravity: "ANTIGRAVITY_GEMINI_API_KEY" } as const;
export type CredentialHarness = keyof typeof NATIVE_CREDENTIAL_KEYS;
export type HarnessCredentialReference = { readonly binding_id: string; readonly generation: number;
  readonly account_id?: string; readonly account_generation?: number };
export type HarnessCredentialTarget = {
  readonly agentId: string; readonly runtime: CredentialHarness; readonly snapshot: string;
  readonly sourceId: string; readonly revision: string; readonly fingerprint: string;
};
export type HarnessCredentialGrant = HarnessCredentialReference & HarnessCredentialTarget & {
  readonly version: 1; readonly runId: string; readonly model: string; readonly model_payment: "external_provider"; readonly workspace_id?: string;
};
export type HarnessCredentialReason = "credential_missing" | "credential_revoked" | "credential_unreadable" | "harness_changed"
  | "installation_missing" | "installation_unchecked" | "host_credentials_disabled" | "credential_unverified";
export type HarnessCredentialStatus = {
  readonly version: 1; readonly runtime: CredentialHarness; readonly billing: "external_provider";
  readonly state: "missing" | "configured" | "revoked" | "requires_reentry" | "unavailable";
  readonly binding_id: string | null; readonly generation: number | null; readonly revision: string;
  readonly request_id?: string; readonly reason?: HarnessCredentialReason;
  readonly account_id?: string; readonly account_generation?: number; readonly workspace_id?: string; readonly label?: string;
  readonly verification?: { readonly request_id: string; readonly state: "pending" | "passed" | "failed"; readonly reason?: "verification_failed" | "verification_interrupted" | "credential_changed" };
};
type CredentialRecord = HarnessCredentialReference & {
  readonly version: 1; readonly agentId: string; readonly runtime: CredentialHarness; readonly fingerprint: string;
  readonly revoked: boolean; readonly keyRow: string; readonly ciphertext: string; readonly request_id: string;
  readonly requestCommitment: string; readonly authorizer: string;
  readonly workspace_id?: string; readonly account_id?: string;
};
export type HarnessCredentialMutation = {
  readonly snapshot: string; readonly revision: string; readonly expected_binding_id: string | null;
  readonly expected_generation: number | null; readonly request_id: string;
  readonly key?: string; readonly accept_external_provider_billing?: true;
};
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const hash = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
export const harnessCredentialKey = (agentId: string): string => `native-provider.agent.${agentId}`;
const keyRow = (target: HarnessCredentialTarget, binding: string, generation: number, request: string): string =>
  `native-provider:${hash(canonical([target.agentId, target.runtime, binding, generation, request, randomUUID()]))}`;
const refused = () => new ApiError("agent_not_runnable", "This agent's native provider credential is missing, changed or revoked. Review Model & runtime before running it.");
const conflict = () => new ApiError("precondition_failed", "This agent or its native provider credential changed. Read its current setup before trying again.");
const invalid = () => new ApiError("input_invalid", "Provide the current setup, exact credential generation, a fresh request ID and the write-only native provider key.");
export const credentialHarness = (value: unknown): value is CredentialHarness => value === "cursor" || value === "antigravity";
export function harnessCredentialReference(value: unknown): HarnessCredentialReference | undefined {
  return isObject(value) && (Object.keys(value).length === 2 && value.account_id === undefined && value.account_generation === undefined
      || Object.keys(value).length === 4 && typeof value.account_id === "string" && UUID.test(value.account_id)
      && Number.isSafeInteger(value.account_generation) && Number(value.account_generation) > 0) && typeof value.binding_id === "string" && UUID.test(value.binding_id)
    && Number.isSafeInteger(value.generation) && Number(value.generation) > 0 ? value as HarnessCredentialReference : undefined;
}
/** Only server-created launch records carry this provenance; admission seals the same exact grant. */
export function harnessCredentialGrant(value: unknown): HarnessCredentialGrant | undefined {
  if (!isObject(value) || !(Object.keys(value).length === 12 && value.account_id === undefined && value.account_generation === undefined && value.workspace_id === undefined
      || Object.keys(value).length === 15 && nativeScope(value.workspace_id)
      && harnessCredentialReference({ binding_id: value.binding_id, generation: value.generation, account_id: value.account_id, account_generation: value.account_generation })) || value.version !== 1 || value.model_payment !== "external_provider"
    || !credentialHarness(value.runtime) || !harnessCredentialReference({ binding_id: value.binding_id, generation: value.generation })) return undefined;
  for (const field of ["agentId", "runId", "revision", "model"]) {
    const part = value[field];
    if (typeof part !== "string" || !part || part.length > 200 || /[\x00-\x1f\x7f]/.test(part)) return undefined;
  }
  for (const field of ["snapshot", "sourceId", "fingerprint"]) if (typeof value[field] !== "string" || !SHA.test(value[field])) return undefined;
  return value as HarnessCredentialGrant;
}
export function hasExternalModelPayment(launch: unknown): boolean {
  return isObject(launch) && harnessCredentialGrant(launch.harnessCredential) !== undefined;
}
function recordOf(value: unknown): CredentialRecord | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || value.version !== 1 || typeof value.agentId !== "string" || !credentialHarness(value.runtime)
    || !harnessCredentialReference({ binding_id: value.binding_id, generation: value.generation })
    || typeof value.fingerprint !== "string" || !SHA.test(value.fingerprint) || typeof value.revoked !== "boolean"
    || (value.account_id !== undefined || value.workspace_id !== undefined) && !(nativeScope(value.workspace_id)
      && (typeof value.account_id === "string" && UUID.test(value.account_id) || value.revoked === true && value.account_id === undefined))
    || !((value.revoked || value.account_id !== undefined) && value.keyRow === "" && value.ciphertext === ""
      || typeof value.keyRow === "string" && /^native-provider:[a-f0-9]{64}$/.test(value.keyRow)
      && typeof value.ciphertext === "string" && SHA.test(value.ciphertext))
    || typeof value.request_id !== "string" || !UUID.test(value.request_id)
    || typeof value.requestCommitment !== "string" || !SHA.test(value.requestCommitment) || typeof value.authorizer !== "string") throw refused();
  return value as CredentialRecord;
}
export function harnessCredentialMutation(value: unknown, revoke = false): HarnessCredentialMutation {
  const fields = ["snapshot", "revision", "expected_binding_id", "expected_generation", "request_id", ...(revoke ? [] : ["key", "accept_external_provider_billing"])];
  if (!isObject(value) || Object.keys(value).some(key => !fields.includes(key)) || Object.keys(value).length !== fields.length
    || typeof value.snapshot !== "string" || !SHA.test(value.snapshot) || typeof value.revision !== "string" || !value.revision || value.revision.length > 200
    || typeof value.request_id !== "string" || !UUID.test(value.request_id)
    || !(value.expected_binding_id === null && value.expected_generation === null || harnessCredentialReference({ binding_id: value.expected_binding_id, generation: value.expected_generation }))
    || !revoke && (value.accept_external_provider_billing !== true || typeof value.key !== "string" || Buffer.byteLength(value.key) < 8
      || Buffer.byteLength(value.key) > 4096 || /[\s\x00-\x1f\x7f-\x9f]/.test(value.key))) throw invalid();
  return value as HarnessCredentialMutation;
}

export class NativeHarnessCredentials {
  constructor(readonly store: Pick<Store, "settings" | "sealedKeys">, readonly sealKey: Buffer) {}
  async record(agentId: string): Promise<CredentialRecord | undefined> {
    const record = recordOf(await this.store.settings.get(harnessCredentialKey(agentId)));
    if (record && record.agentId !== agentId) throw refused();
    return record;
  }
  async status(target: HarnessCredentialTarget, unavailable?: HarnessCredentialReason): Promise<HarnessCredentialStatus> {
    const row = await this.record(target.agentId);
    let base: Omit<HarnessCredentialStatus, "state"> = { version: 1 as const, runtime: target.runtime, billing: "external_provider" as const, revision: target.revision,
      binding_id: row?.binding_id ?? null, generation: row?.generation ?? null, ...(row ? { request_id: row.request_id } : {}), ...(row?.workspace_id ? { workspace_id: row.workspace_id } : {}) };
    if (row?.account_id) {
      const accounts = new NativeProviderAccounts(this.store, this.sealKey), account = await accounts.read(row.account_id, row.workspace_id!);
      if (!account) throw refused();
      if (row.revoked) return { ...base, workspace_id: account.workspace_id, state: "revoked", reason: "credential_revoked" };
      base = { ...base, account_id: account.account_id, account_generation: account.generation, workspace_id: account.workspace_id, label: account.label };
      if (account.revoked) return { ...base, state: "revoked", reason: "credential_revoked" };
      if (unavailable) return { ...base, state: "unavailable", reason: unavailable };
      if (row.runtime !== target.runtime || row.fingerprint !== target.fingerprint || account.runtime !== target.runtime) return { ...base, state: "requires_reentry", reason: "harness_changed" };
      try { await this.open(target, { ...row, account_generation: account.generation }); }
      catch { return { ...base, state: "requires_reentry", reason: "credential_unreadable" }; }
      return { ...base, state: "configured" };
    }
    if (unavailable) return { ...base, state: "unavailable", reason: unavailable };
    if (!row) return { ...base, state: "missing", reason: "credential_missing" };
    if (row.revoked) return { ...base, state: "revoked", reason: "credential_revoked" };
    if (row.runtime !== target.runtime || row.fingerprint !== target.fingerprint) return { ...base, state: "requires_reentry", reason: "harness_changed" };
    try { await this.open(target, row); }
    catch { return { ...base, state: "requires_reentry", reason: "credential_unreadable" }; }
    return { ...base, state: "configured" };
  }
  /** Raw values are sealed separately, so the existing secret census holds each whole key. */
  async mutate(target: HarnessCredentialTarget, value: HarnessCredentialMutation, authorizer: string, fence: () => Promise<void>, revoke = false): Promise<HarnessCredentialStatus> {
    harnessCredentialMutation(value, revoke);
    if (target.snapshot !== value.snapshot || target.revision !== value.revision || !authorizer) throw conflict();
    await fence();
    const previous = await this.record(target.agentId), setting = harnessCredentialKey(target.agentId);
    if (previous?.workspace_id) throw conflict();
    // A keyed commitment is private metadata, never a public verifier for a provider key.
    const commitment = createHmac("sha256", this.sealKey).update("agentrun.native-provider.request.v1\0")
      .update(canonical([target.agentId, target.runtime, target.fingerprint, value, authorizer, revoke])).digest("hex");
    if (previous?.request_id === value.request_id) {
      if (previous.requestCommitment !== commitment) throw conflict();
      await fence(); return this.status(target);
    }
    if ((previous?.binding_id ?? null) !== value.expected_binding_id || (previous?.generation ?? null) !== value.expected_generation) throw conflict();
    const binding_id = previous?.binding_id ?? randomUUID(), generation = (previous?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation)) throw conflict();
    let row = previous?.keyRow ?? "", ciphertext = previous?.ciphertext ?? "";
    if (!revoke) {
      row = keyRow(target, binding_id, generation, value.request_id);
      const sealed = sealColumn(this.sealKey, sealedAt.sealedKey(row), value.key!);
      ciphertext = hash(sealed);
      // The unique request row cannot replace any active generation's ciphertext.
      await this.store.sealedKeys.put(row, sealed);
    }
    const next: CredentialRecord = { version: 1, agentId: target.agentId, runtime: target.runtime, fingerprint: target.fingerprint,
      binding_id, generation, revoked: revoke, keyRow: row, ciphertext, request_id: value.request_id, requestCommitment: commitment, authorizer };
    await fence();
    const saved = previous ? await this.store.settings.replaceIf(setting, previous, next)
      : canonical(await this.store.settings.putIfAbsent(setting, next)) === canonical(next);
    if (!saved) throw conflict();
    await fence();
    return this.status(target);
  }
  async open(target: HarnessCredentialTarget, reference: HarnessCredentialReference, fence: () => Promise<void> = async () => {}): Promise<{ key: string; guards: SettingsGuard[] }> {
    await fence();
    const row = await this.record(target.agentId);
    if (!row || row.revoked || row.binding_id !== reference.binding_id || row.generation !== reference.generation
      || row.runtime !== target.runtime || row.fingerprint !== target.fingerprint) throw refused();
    if (row.account_id) {
      if (reference.account_id !== row.account_id || !Number.isSafeInteger(reference.account_generation)) throw refused();
      const opened = await new NativeProviderAccounts(this.store, this.sealKey).open(row.workspace_id!,
        { account_id: row.account_id, account_generation: reference.account_generation! }, target.runtime);
      if (canonical(await this.record(target.agentId)) !== canonical(row)) throw refused();
      await fence();
      return { key: opened.key, guards: [{ key: harnessCredentialKey(target.agentId), fields: { ...row } }, ...opened.guards] };
    }
    if (reference.account_id !== undefined || reference.account_generation !== undefined) throw refused();
    const sealed = await this.store.sealedKeys.get(row.keyRow);
    if (!sealed || hash(sealed) !== row.ciphertext) throw refused();
    let key: string;
    try { key = unsealColumn(this.sealKey, sealedAt.sealedKey(row.keyRow), sealed).toString("utf8"); }
    catch { throw refused(); }
    if (!key || canonical(await this.record(target.agentId)) !== canonical(row)) throw refused();
    await fence();
    return { key, guards: [{ key: harnessCredentialKey(target.agentId), fields: { ...row } }] };
  }
  async bindAccount(target: HarnessCredentialTarget, value: HarnessAccountBindingMutation, authorizer: string, fence: () => Promise<void>, revoke = false): Promise<HarnessCredentialStatus> {
    harnessAccountBindingMutation(value, revoke);
    if (target.snapshot !== value.snapshot || target.revision !== value.revision || !nativeScope(authorizer)) throw conflict();
    await fence();
    const previous = await this.record(target.agentId), key = harnessCredentialKey(target.agentId);
    if (previous?.workspace_id !== undefined && previous.workspace_id !== value.workspace_id) throw conflict();
    const accounts = new NativeProviderAccounts(this.store, this.sealKey);
    const account = revoke ? undefined : await accounts.current(value.workspace_id,
      { account_id: value.account_id!, account_generation: value.account_generation! }, target.runtime);
    const scopeKey = `native-provider.agent-scope.${target.agentId}`, scope = { workspace_id: value.workspace_id };
    if (canonical(await this.store.settings.putIfAbsent(scopeKey, scope)) !== canonical(scope)) throw conflict();
    const commitment = createHmac("sha256", this.sealKey).update("agentrun.native-provider.binding-request.v1\0")
      .update(canonical([target, value, authorizer, revoke])).digest("hex");
    if (previous?.request_id === value.request_id) {
      if (previous.requestCommitment !== commitment) throw conflict();
      await fence(); return this.status(target);
    }
    if ((previous?.binding_id ?? null) !== value.expected_binding_id || (previous?.generation ?? null) !== value.expected_generation) throw conflict();
    const requestKey = `native-provider.binding-request.${target.agentId}.${value.request_id}`, reservation = { commitment, nonce: randomUUID() };
    if (canonical(await this.store.settings.putIfAbsent(requestKey, reservation)) !== canonical(reservation)) throw conflict();
    const accountId = account?.account_id ?? previous?.account_id;
    const next: CredentialRecord = { version: 1, agentId: target.agentId, runtime: target.runtime, fingerprint: target.fingerprint,
      binding_id: previous?.binding_id ?? randomUUID(), generation: (previous?.generation ?? 0) + 1, revoked: revoke,
      keyRow: "", ciphertext: "", request_id: value.request_id, requestCommitment: commitment, authorizer,
      ...(accountId ? { account_id: accountId } : {}), workspace_id: value.workspace_id };
    if (!Number.isSafeInteger(next.generation)) throw conflict();
    // A first binding starts inert, then becomes usable in the same guarded CAS as an existing binding.
    const before = previous ?? { ...next, revoked: true, request_id: randomUUID() };
    if (!previous && canonical(await this.store.settings.putIfAbsent(key, before)) !== canonical(before)) throw conflict();
    await fence();
    const guards: SettingsGuard[] = [{ key: scopeKey, fields: scope }, ...(account ? [{ key: nativeAccountKey(account.account_id), fields: { ...account } }] : [])];
    if (!await this.store.settings.replaceIf(key, before, next, undefined, guards)) throw conflict();
    await fence();
    return this.status(target);
  }
}

export type HarnessAccountBindingMutation = HarnessCredentialMutation & { readonly workspace_id: string; readonly account_id?: string; readonly account_generation?: number };
export function harnessAccountBindingMutation(value: unknown, revoke = false): HarnessAccountBindingMutation {
  if (!isObject(value) || !nativeScope(value.workspace_id)) throw invalid();
  const { workspace_id: _workspace, account_id, account_generation, accept_external_provider_billing, ...base } = value;
  harnessCredentialMutation(base, true);
  if (revoke ? account_id !== undefined || account_generation !== undefined || accept_external_provider_billing !== undefined
    : typeof account_id !== "string" || !NATIVE_ACCOUNT_UUID.test(account_id) || !Number.isSafeInteger(account_generation) || Number(account_generation) < 1 || accept_external_provider_billing !== true) throw invalid();
  return value as HarnessAccountBindingMutation;
}
