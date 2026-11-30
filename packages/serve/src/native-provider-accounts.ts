/** Shared provider accounts are private host resources; an account alone grants no agent authority. */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { ApiError } from "./errors.js";
import { canonical, isObject } from "./store/agent-body.js";
import { sealColumn, sealedAt, unsealColumn } from "./store/seal.js";
import type { SettingsGuard, Store } from "./store/store.js";
import type { CredentialHarness } from "./harness-credential.js";

export const NATIVE_ACCOUNT_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
export const nativeAccountKey = (id: string) => `native-provider.account.${id}`;
export const nativeAccountConflict = () => new ApiError("precondition_failed", "This provider account or its authorization changed. Read the current account before continuing.");
export const nativeAccountInvalid = () => new ApiError("input_invalid", "Provide the exact workspace, account generation and unique request ID.");
export const nativeScope = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 200 && !/[\x00-\x20\x7f]/.test(value);
const runtimeOf = (value: unknown): value is CredentialHarness => value === "cursor" || value === "antigravity";
export type NativeAccountReference = { readonly account_id: string; readonly account_generation: number };
export type NativeAccountMutation = {
  readonly workspace_id: string; readonly runtime: CredentialHarness; readonly label?: string;
  readonly expected_generation: number | null; readonly request_id: string;
  readonly key?: string; readonly accept_external_provider_billing?: true;
};
export type NativeAccountRecord = {
  readonly version: 1; readonly account_id: string; readonly workspace_id: string; readonly runtime: CredentialHarness;
  readonly label: string; readonly generation: number; readonly revoked: boolean; readonly request_id: string;
  readonly keyRow: string; readonly ciphertext: string; readonly commitment: string; readonly authorizer: string;
};
export type NativeAccountStatus = Pick<NativeAccountRecord, "version" | "account_id" | "workspace_id" | "runtime" | "label" | "generation" | "request_id"> & {
  readonly billing: "external_provider"; readonly state: "configured" | "revoked" | "requires_reentry";
  readonly reason?: "credential_revoked" | "credential_unreadable";
};
function cipherPrefix(record: Pick<NativeAccountRecord, "account_id" | "workspace_id" | "runtime" | "generation">): string {
  return `native-provider-account:${hash(canonical([record.account_id, record.workspace_id, record.runtime, record.generation]))}:`;
}
export function nativeAccountMutation(value: unknown, revoke = false): NativeAccountMutation {
  if (!isObject(value) || Object.keys(value).some(key => !["workspace_id", "runtime", "label", "expected_generation", "request_id", "key", "accept_external_provider_billing"].includes(key))
    || !nativeScope(value.workspace_id) || !runtimeOf(value.runtime) || typeof value.request_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.request_id)
    || !(value.expected_generation === null || Number.isSafeInteger(value.expected_generation) && Number(value.expected_generation) > 0)) throw nativeAccountInvalid();
  if (revoke) {
    if (value.key !== undefined || value.label !== undefined || value.accept_external_provider_billing !== undefined) throw nativeAccountInvalid();
  } else if (typeof value.label !== "string" || !value.label.trim() || value.label.length > 100 || /[\x00-\x1f\x7f]/.test(value.label)
    || typeof value.key !== "string" || Buffer.byteLength(value.key) < 8 || Buffer.byteLength(value.key) > 4096 || /[\s\x00-\x1f\x7f-\x9f]/.test(value.key)
    || value.accept_external_provider_billing !== true) throw nativeAccountInvalid();
  return value as NativeAccountMutation;
}
function recordOf(value: unknown): NativeAccountRecord | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || Object.keys(value).sort().join() !== "account_id,authorizer,ciphertext,commitment,generation,keyRow,label,request_id,revoked,runtime,version,workspace_id"
    || value.version !== 1 || typeof value.account_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.account_id) || !nativeScope(value.workspace_id)
    || !runtimeOf(value.runtime) || typeof value.label !== "string" || value.label.length > 100 || /[\x00-\x1f\x7f]/.test(value.label)
    || !Number.isSafeInteger(value.generation) || Number(value.generation) < 1 || typeof value.revoked !== "boolean"
    || typeof value.request_id !== "string" || !NATIVE_ACCOUNT_UUID.test(value.request_id) || typeof value.commitment !== "string" || !SHA.test(value.commitment)
    || !nativeScope(value.authorizer) || typeof value.keyRow !== "string" || typeof value.ciphertext !== "string") throw nativeAccountConflict();
  const record = value as NativeAccountRecord;
  if (record.revoked ? record.keyRow !== "" || record.ciphertext !== ""
    : !record.keyRow.startsWith(cipherPrefix(record)) || !NATIVE_ACCOUNT_UUID.test(record.keyRow.slice(cipherPrefix(record).length)) || !SHA.test(record.ciphertext)) throw nativeAccountConflict();
  return record;
}
type AccountStore = Pick<Store, "settings" | "sealedKeys"> & Partial<Pick<Store, "flush">>;
export class NativeProviderAccounts {
  constructor(readonly store: AccountStore, readonly sealKey: Buffer) {}
  async read(id: string, workspace: string): Promise<NativeAccountRecord | undefined> {
    if (!NATIVE_ACCOUNT_UUID.test(id) || !nativeScope(workspace)) throw nativeAccountInvalid();
    const record = recordOf(await this.store.settings.get(nativeAccountKey(id)));
    if (record && (record.account_id !== id || record.workspace_id !== workspace)) throw nativeAccountConflict();
    return record;
  }
  async list(workspace: string): Promise<NativeAccountStatus[]> {
    if (!nativeScope(workspace)) throw nativeAccountInvalid();
    const rows = await this.store.settings.all({ prefix: "native-provider.account." });
    const result: NativeAccountStatus[] = [];
    for (const row of rows) {
      const account = recordOf(row.value);
      if (account?.workspace_id === workspace) result.push(await this.status(account));
    }
    return result;
  }
  async status(record: NativeAccountRecord): Promise<NativeAccountStatus> {
    const { version, account_id, workspace_id, runtime, label, generation, request_id } = record;
    const base = { version, account_id, workspace_id, runtime, label, generation, request_id, billing: "external_provider" as const };
    if (record.revoked) return { ...base, state: "revoked", reason: "credential_revoked" };
    try { await this.open(workspace_id, { account_id, account_generation: generation }, runtime); }
    catch { return { ...base, state: "requires_reentry", reason: "credential_unreadable" }; }
    return { ...base, state: "configured" };
  }
  async mutate(id: string, given: NativeAccountMutation, authorizer: string, revoke = false): Promise<NativeAccountStatus> {
    const value = nativeAccountMutation(given, revoke);
    if (!nativeScope(authorizer)) throw nativeAccountInvalid();
    const previous = await this.read(id, value.workspace_id);
    if (previous && previous.runtime !== value.runtime) throw nativeAccountConflict();
    const commitment = createHmac("sha256", this.sealKey).update("agentrun.native-provider.account-request.v1\0")
      .update(canonical([id, value, authorizer, revoke])).digest("hex");
    if (previous?.request_id === value.request_id) {
      if (previous.commitment !== commitment) throw nativeAccountConflict();
      return this.status(previous);
    }
    if ((previous?.generation ?? null) !== value.expected_generation) throw nativeAccountConflict();
    const requestKey = `native-provider.account-request.${id}.${value.request_id}`, nonce = randomUUID();
    const reservation = { commitment, nonce };
    if (canonical(await this.store.settings.putIfAbsent(requestKey, reservation)) !== canonical(reservation)) throw nativeAccountConflict();
    await this.store.flush?.();
    const generation = (previous?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation)) throw nativeAccountConflict();
    let keyRow = "", ciphertext = "";
    if (!revoke) {
      keyRow = cipherPrefix({ account_id: id, workspace_id: value.workspace_id, runtime: value.runtime, generation }) + nonce;
      const sealed = sealColumn(this.sealKey, sealedAt.sealedKey(keyRow), value.key!);
      ciphertext = hash(sealed); await this.store.sealedKeys.put(keyRow, sealed);
    }
    const next: NativeAccountRecord = { version: 1, account_id: id, workspace_id: value.workspace_id, runtime: value.runtime,
      label: value.label ?? previous?.label ?? value.runtime, generation, revoked: revoke, request_id: value.request_id,
      keyRow, ciphertext, commitment, authorizer };
    const setting = nativeAccountKey(id);
    const saved = previous ? await this.store.settings.replaceIf(setting, previous, next)
      : canonical(await this.store.settings.putIfAbsent(setting, next)) === canonical(next);
    if (!saved) throw nativeAccountConflict();
    await this.store.flush?.();
    return this.status(next);
  }
  async current(workspace: string, reference: NativeAccountReference, runtime: CredentialHarness): Promise<NativeAccountRecord> {
    const record = await this.read(reference.account_id, workspace);
    if (!record || record.revoked || record.runtime !== runtime || record.generation !== reference.account_generation) throw nativeAccountConflict();
    return record;
  }
  async open(workspace: string, reference: NativeAccountReference, runtime: CredentialHarness): Promise<{ key: string; guards: SettingsGuard[] }> {
    const record = await this.current(workspace, reference, runtime), sealed = await this.store.sealedKeys.get(record.keyRow);
    if (!sealed || hash(sealed) !== record.ciphertext) throw nativeAccountConflict();
    let key: string;
    try { key = unsealColumn(this.sealKey, sealedAt.sealedKey(record.keyRow), sealed).toString("utf8"); }
    catch { throw nativeAccountConflict(); }
    if (!key || canonical(await this.read(reference.account_id, workspace)) !== canonical(record)) throw nativeAccountConflict();
    return { key, guards: [{ key: nativeAccountKey(record.account_id), fields: { ...record } }] };
  }
}
