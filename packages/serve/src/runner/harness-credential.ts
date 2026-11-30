/** The trusted runner opens a native key for its captured claim, never an identity chosen by its child. */
import { canonical } from "../store/agent-body.js";
import { openRunLaunch } from "../store/seal.js";
import type { Claim, Store } from "../store/store.js";
import { sourceSyncOf } from "../source-sync/types.js";
import { sourceKey, type SourceRecord } from "../source-sync/registry.js";
import { readLaunchBody, type RunLaunch } from "../run-launch.js";
import { HOST_HARNESS_CREDENTIALS_ENV, NativeHarnessCredentials, NATIVE_CREDENTIAL_KEYS, harnessCredentialGrant } from "../harness-credential.js";
import { nativeCredentialInstallation } from "../harness-credential-install.js";
import { nativeCredentialVerified } from "../harness-credential-verification.js";
import { ClaimRefused } from "./loop-contract.js";
import { NativeProviderAccounts } from "../native-provider-accounts.js";
import { switchFrom } from "../env-switch.js";

const refused = (): ClaimRefused => new ClaimRefused("This native provider authorization is missing, changed, revoked or no longer held by this run.");

/** A live process retains authority only while its immutable generation is current. */
export async function nativeCredentialCurrent(store: Store, launch: RunLaunch): Promise<void> {
  const grant = harnessCredentialGrant(launch.harnessCredential);
  if (!grant) throw refused();
  const row = await new NativeHarnessCredentials(store, Buffer.alloc(0)).record(grant.agentId);
  if (!row || row.revoked || row.binding_id !== grant.binding_id || row.generation !== grant.generation
    || row.runtime !== grant.runtime || row.fingerprint !== grant.fingerprint) throw refused();
  if (row.account_id) {
    if (row.account_id !== grant.account_id || row.workspace_id !== grant.workspace_id || !grant.account_generation) throw refused();
    try { await new NativeProviderAccounts(store, Buffer.alloc(0)).current(row.workspace_id!,
      { account_id: grant.account_id, account_generation: grant.account_generation }, grant.runtime); }
    catch { throw refused(); }
  } else if (grant.account_id !== undefined) throw refused();
}

export async function verifyNativeCredentialClaim(store: Store, claim: Pick<Claim, "runId" | "runner" | "epoch">, launch: RunLaunch,
  options: { data: string; env: NodeJS.ProcessEnv; sealKey: Buffer }, verifyInstall = true) {
  const grant = harnessCredentialGrant(launch.harnessCredential);
  if (!grant || !switchFrom(HOST_HARNESS_CREDENTIALS_ENV, options.env) || grant.runId !== claim.runId) throw refused();
  const fence = async () => {
    const run = await store.runs.get(claim.runId);
    if (!run || run.state !== "running" || run.epoch !== claim.epoch || run.runner !== claim.runner || run.agentId !== grant.agentId
      || run.revisionId !== grant.revision || await store.runs.heldAt(claim.runId) !== claim.epoch) throw refused();
    const revision = await store.agents.revision(run.revisionId), source = sourceSyncOf(revision?.body);
    const record = await store.settings.get(sourceKey(grant.agentId)) as SourceRecord | undefined;
    const held = await store.runs.launch(claim.runId), pinned = readLaunchBody(held.body);
    const sealed = openRunLaunch(options.sealKey, claim.runId, held.sealed ?? null);
    if (!revision || !source || source.id !== grant.sourceId || source.snapshot !== grant.snapshot
      || record?.id !== grant.sourceId || record.snapshot !== grant.snapshot || !record.enabled
      || !pinned?.model || `${pinned.model.provider}/${pinned.model.modelId}` !== grant.model || pinned.harness !== grant.runtime
      || canonical(pinned.harnessCredential) !== canonical(grant) || canonical(sealed?.harness) !== canonical(grant)) throw refused();
  };
  await fence();
  if (grant.runtime === "antigravity" && !await nativeCredentialVerified(store, grant, grant, grant.model)) throw refused();
  if (verifyInstall) {
    const installed = await nativeCredentialInstallation(grant.runtime, options.data, options.env);
    if (!("fingerprint" in installed) || !installed.checked || installed.fingerprint !== grant.fingerprint) throw refused();
  }
  await nativeCredentialCurrent(store, launch);
  await fence();
  return { grant, fence };
}

export async function claimNativeCredential(store: Store, claim: Claim, launch: RunLaunch,
  options: { data: string; env: NodeJS.ProcessEnv; sealKey: Buffer }, verifyInstall = true): Promise<Record<string, string>> {
  const { grant, fence } = await verifyNativeCredentialClaim(store, claim, launch, options, verifyInstall);
  const { key } = await new NativeHarnessCredentials(store, options.sealKey).open(grant, grant, fence);
  return { [NATIVE_CREDENTIAL_KEYS[grant.runtime]]: key };
}
