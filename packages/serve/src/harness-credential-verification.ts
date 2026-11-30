/** A paid native verification request runs once; interrupted requests remain observable and are never replayed. */
import { ApiError } from "./errors.js";
import { randomUUID } from "node:crypto";
import { canonical, isObject } from "./store/agent-body.js";
import type { Store } from "./store/store.js";
import { NativeHarnessCredentials, harnessCredentialGrant, harnessCredentialMutation, type HarnessCredentialMutation, type HarnessCredentialReference, type HarnessCredentialStatus, type HarnessCredentialTarget } from "./harness-credential.js";
import { nativeAccountVerified } from "./native-provider-verification.js";
import { NativeProviderAccounts } from "./native-provider-accounts.js";

type Outcome = NonNullable<HarnessCredentialStatus["verification"]>;
type Record = HarnessCredentialTarget & HarnessCredentialReference & Outcome & { readonly version: 1; readonly owner: string; readonly authorizer: string; readonly model?: string };
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const fields = new Set(["agentId", "runtime", "sourceId", "snapshot", "revision", "fingerprint", "binding_id", "generation", "request_id", "state", "reason", "version", "owner", "authorizer", "model"]);
function recordOf(value: unknown): Record | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || Object.keys(value).some(key => !fields.has(key)) || value.version !== 1
    || typeof value.request_id !== "string" || !UUID.test(value.request_id)
    || !["pending", "passed", "failed"].includes(String(value.state))
    || value.reason !== undefined && !["verification_failed", "verification_interrupted", "credential_changed"].includes(String(value.reason))) throw conflict();
  for (const key of ["owner", "authorizer"]) if (typeof value[key] !== "string" || !value[key] || value[key].length > 200 || /[\x00-\x1f\x7f]/.test(value[key])) throw conflict();
  const { request_id: _request, state: _state, reason: _reason, owner: _owner, authorizer: _authorizer, ...target } = value;
  if (!harnessCredentialGrant({ ...target, runId: "verification", model: value.model === undefined ? `${value.runtime}/verification` : value.model, model_payment: "external_provider" })) throw conflict();
  return value as Record;
}
export const harnessVerificationKey = (agentId: string) => `native-provider.verification.${agentId}`;
const recordKey = harnessVerificationKey;
const requestKey = (agentId: string, requestId: string) => `native-provider.verification-request.${agentId}.${requestId}`;
const identityOf = ({ state: _state, reason: _reason, owner: _owner, ...identity }: Record) => identity;
function reservationOf(value: unknown): { record: Record; nonce: string } | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || Object.keys(value).length !== 2 || typeof value.nonce !== "string" || !UUID.test(value.nonce)) throw conflict();
  const record = recordOf(value.record);
  if (!record) throw conflict();
  return { record, nonce: value.nonce };
}
export async function nativeCredentialVerified(store: Pick<Store, "settings" | "sealedKeys">, target: HarnessCredentialTarget, reference: HarnessCredentialReference, model?: string): Promise<boolean> {
  if (reference.account_id) {
    const binding = await new NativeHarnessCredentials(store, Buffer.alloc(0)).record(target.agentId);
    if (!binding || binding.revoked || binding.account_id !== reference.account_id || binding.binding_id !== reference.binding_id
      || binding.generation !== reference.generation || !binding.workspace_id || !reference.account_generation || !model) return false;
    try { await new NativeProviderAccounts(store, Buffer.alloc(0)).current(binding.workspace_id,
      { account_id: reference.account_id, account_generation: reference.account_generation }, target.runtime); }
    catch { return false; }
    return nativeAccountVerified(store, { account_id: reference.account_id, workspace_id: binding.workspace_id,
      generation: reference.account_generation, runtime: target.runtime, installation_fingerprint: target.fingerprint, model });
  }
  const record = recordOf(await store.settings.get(recordKey(target.agentId)));
  return !!model && record?.model === model && record.state === "passed" && record.runtime === target.runtime && record.agentId === target.agentId
    && record.sourceId === target.sourceId && record.snapshot === target.snapshot
    && record.binding_id === reference.binding_id && record.generation === reference.generation && record.fingerprint === target.fingerprint;
}
const conflict = () => new ApiError("precondition_failed", "This native verification request or credential changed. Read the current setup before continuing.");
export function harnessVerificationMutation(value: unknown): HarnessCredentialMutation {
  if (!isObject(value) || value.accept_external_provider_billing !== true) throw new ApiError("input_invalid", "Confirm separate provider billing before verifying this native setup.");
  const { accept_external_provider_billing: _accept, ...rest } = value;
  harnessCredentialMutation(rest, true);
  if (rest.expected_binding_id === null || rest.expected_generation === null) throw conflict();
  return value as HarnessCredentialMutation;
}

export class NativeCredentialVerifications {
  constructor(readonly store: Store, readonly keys: NativeHarnessCredentials, readonly owner: string) {}
  async status(target: HarnessCredentialTarget, credential: HarnessCredentialStatus, model?: string): Promise<HarnessCredentialStatus> {
    if (credential.account_id) return credential;
    const record = recordOf(await this.store.settings.get(recordKey(target.agentId)));
    if (!model || !record || record.model !== model || record.agentId !== target.agentId || record.binding_id !== credential.binding_id || record.generation !== credential.generation
      || record.fingerprint !== target.fingerprint || record.sourceId !== target.sourceId || record.snapshot !== target.snapshot) return credential;
    const interrupted = record.state === "pending" && record.owner !== this.owner;
    const verification: Outcome = { request_id: record.request_id, state: interrupted ? "failed" : record.state,
      ...(interrupted ? { reason: "verification_interrupted" as const } : record.reason ? { reason: record.reason } : {}) };
    return { ...credential, request_id: record.request_id, verification };
  }
  async begin(target: HarnessCredentialTarget, value: HarnessCredentialMutation, authorizer: string, fence: () => Promise<void>, model: string): Promise<Record | undefined> {
    harnessVerificationMutation(value);
    if (target.runtime !== "antigravity" || target.snapshot !== value.snapshot || target.revision !== value.revision
      || typeof model !== "string" || !model.startsWith("antigravity/") || model === "antigravity/default") throw conflict();
    const reference = { binding_id: value.expected_binding_id!, generation: value.expected_generation! };
    await this.keys.open(target, reference, fence);
    const key = recordKey(target.agentId), before = recordOf(await this.store.settings.get(key));
    const identity = { ...target, ...reference, version: 1 as const, request_id: value.request_id, authorizer, model };
    const request = requestKey(target.agentId, value.request_id), reserved = reservationOf(await this.store.settings.get(request));
    if (reserved) {
      if (canonical(identityOf(reserved.record)) !== canonical(identity)) throw conflict();
      return undefined;
    }
    if (before?.request_id === value.request_id) {
      if (canonical(identity) !== canonical(identityOf(before))) throw conflict();
      return undefined;
    }
    if (before?.state === "pending" && before.owner === this.owner) throw conflict();
    const record: Record = { ...identity, owner: this.owner, state: "pending" };
    recordOf(record);
    // Reserve every request before dispatch. A later visible outcome never makes an older paid request reusable.
    const reservation = { record, nonce: randomUUID() };
    const winner = reservationOf(await this.store.settings.putIfAbsent(request, reservation));
    if (!winner || canonical(identityOf(winner.record)) !== canonical(identity)) throw conflict();
    if (winner.nonce !== reservation.nonce) return undefined;
    await this.store.flush();
    const saved = before ? await this.store.settings.replaceIf(key, before, record)
      : canonical(await this.store.settings.putIfAbsent(key, record)) === canonical(record);
    if (!saved) throw conflict();
    await this.store.flush();
    return record;
  }
  async finish(record: Record, ok: boolean, interrupted = false): Promise<void> {
    const current = await this.keys.record(record.agentId), changed = !current || current.revoked || current.binding_id !== record.binding_id || current.generation !== record.generation || current.fingerprint !== record.fingerprint;
    const reason = changed ? "credential_changed" as const : interrupted ? "verification_interrupted" as const : !ok ? "verification_failed" as const : undefined;
    await this.store.settings.replaceIf(recordKey(record.agentId), record, { ...record, state: reason ? "failed" : "passed", ...(reason ? { reason } : {}) });
    await this.store.flush();
  }
}

/** Host-owned checks stop and drain before a generation replacement or revocation is acknowledged. */
export class NativeCredentialWorkers {
  private readonly active = new Map<string, { agentId: string; binding_id: string; generation: number; subject?: string; controller: AbortController; done: Promise<void> }>();
  start(record: Pick<Record, "agentId" | "binding_id" | "generation" | "request_id"> & { subject?: string }, execute: (signal: AbortSignal) => Promise<void>): void {
    const identity = `${record.agentId}:${record.request_id}`;
    if (this.active.has(identity)) throw conflict();
    const controller = new AbortController();
    const done = Promise.resolve().then(() => execute(controller.signal)).catch(() => undefined)
      .finally(() => { this.active.delete(identity); });
    this.active.set(identity, { ...record, controller, done });
  }
  async drainOlder(agentId: string, binding: string | null, generation: number | null): Promise<void> {
    const active = [...this.active.values()].filter(check => check.agentId === agentId
      && (check.binding_id !== binding || generation !== null && check.generation < generation));
    for (const check of active) check.controller.abort();
    await Promise.allSettled(active.map(check => check.done));
  }
  async drainSubject(subject: string): Promise<void> {
    const active = [...this.active.values()].filter(check => check.subject === subject);
    for (const check of active) check.controller.abort();
    await Promise.allSettled(active.map(check => check.done));
  }
  async close(): Promise<void> {
    const active = [...this.active.values()];
    for (const check of active) check.controller.abort();
    await Promise.allSettled(active.map(check => check.done));
  }
}

/** A verification drains its executor before publishing an outcome, including revocation and server shutdown. */
export async function runNativeCredentialVerification(checks: NativeCredentialVerifications, record: Record, options: {
  readonly signal: AbortSignal; readonly fence: () => Promise<void>; readonly execute: (signal: AbortSignal) => Promise<boolean>;
  readonly timeoutMs?: number; readonly pollMs?: number;
}): Promise<void> {
  const canceled = new AbortController(), signal = AbortSignal.any([options.signal, canceled.signal]);
  const timeout = setTimeout(() => canceled.abort(), options.timeoutMs ?? 240_000);
  let reading: Promise<void> | undefined, stopped = false;
  const currentGeneration = async () => {
    const current = await checks.keys.record(record.agentId);
    if (!current || current.revoked || current.binding_id !== record.binding_id || current.generation !== record.generation || current.fingerprint !== record.fingerprint) canceled.abort();
  };
  const watch = () => {
    if (reading || stopped || signal.aborted) return;
    reading = (async () => {
      await options.fence();
      await currentGeneration();
    })().catch(() => canceled.abort()).finally(() => { reading = undefined; });
  };
  const interval = setInterval(watch, options.pollMs ?? 1000);
  let ok = false;
  try {
    signal.throwIfAborted();
    await options.fence();
    await currentGeneration();
    signal.throwIfAborted();
    ok = await options.execute(signal);
    await options.fence();
  } catch { ok = false; }
  finally {
    stopped = true;
    clearTimeout(timeout);
    clearInterval(interval);
    await reading;
  }
  await checks.finish(record, ok && !signal.aborted, signal.aborted);
}
