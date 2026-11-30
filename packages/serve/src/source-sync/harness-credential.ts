/** An imported agent's native credential context is derived entirely from owned source state. */
import { getAgent, type AgentEntry } from "../agents-store.js";
import { ApiError } from "../errors.js";
import { credentialHarness, NativeHarnessCredentials, NATIVE_CREDENTIAL_KEYS, type CredentialHarness, type HarnessCredentialReference, type HarnessCredentialStatus, type HarnessCredentialTarget } from "../harness-credential.js";
import { nativeCredentialInstallation, type NativeCredentialInstall } from "../harness-credential-install.js";
import { layHarnessKeys } from "../harness-keys.js";
import type { SourceSnapshot } from "../native/source-snapshot-types.js";
import type { Store } from "../store/store.js";
import type { AgenticBody } from "../store/agent-body.js";
import type { SourceSync } from "./registry.js";
import { sourceSyncOf } from "./types.js";

/** The host's tool environment with only the selected agent's native provider key. */
export function nativeCredentialEnvironment(env: NodeJS.ProcessEnv, runtime: CredentialHarness, key: string): NodeJS.ProcessEnv {
  const descriptors = Object.getOwnPropertyDescriptors(env);
  for (const name of [...Object.values(NATIVE_CREDENTIAL_KEYS), "GEMINI_API_KEY"]) delete descriptors[name];
  const scoped: NodeJS.ProcessEnv = Object.create(Object.getPrototypeOf(env), descriptors);
  layHarnessKeys(scoped, { [NATIVE_CREDENTIAL_KEYS[runtime]]: key });
  return scoped;
}

/** The model checked for this source operation, qualified as the native launch names it. */
export function sourceCredentialModel(entry: AgentEntry, snapshot: SourceSnapshot, runtime: CredentialHarness, preparing = false): string | null {
  const body = entry.revision?.kind === "agentic" ? entry.revision.body as AgenticBody : undefined;
  const nativeModel = !preparing && sourceSyncOf(body)?.snapshot === snapshot.digest ? body?.model ?? null : snapshot.configuration.model;
  return nativeModel && runtime === "antigravity" && !nativeModel.includes("/") ? `antigravity/${nativeModel}` : nativeModel;
}

export interface SourceCredentialContext {
  readonly target: HarnessCredentialTarget;
  readonly installation?: NativeCredentialInstall;
  readonly status: HarnessCredentialStatus;
  fence(): Promise<void>;
  open(reference: HarnessCredentialReference, checked?: boolean): Promise<{ env: NodeJS.ProcessEnv; guards: Awaited<ReturnType<NativeHarnessCredentials["open"]>>["guards"] }>;
}

export async function sourceCredentialContext(store: Store, sync: SourceSync, entry: AgentEntry, snapshot: SourceSnapshot,
  options: { data: string; env: NodeJS.ProcessEnv; sealKey: Buffer; enabled: boolean }): Promise<SourceCredentialContext | undefined> {
  const runtime = snapshot.source.runtime;
  if (!credentialHarness(runtime)) return undefined;
  const source = await sync.get(entry.agent.id), revision = entry.revision;
  if (!source || !revision || source.snapshot !== snapshot.digest) throw new ApiError("precondition_failed", "Read this agent's current imported setup before changing its native credentials.");
  const keys = new NativeHarnessCredentials(store, options.sealKey);
  const found = options.enabled ? await nativeCredentialInstallation(runtime, options.data, options.env) : { reason: "host_credentials_disabled" as const };
  const installation = "fingerprint" in found ? found : undefined;
  const target: HarnessCredentialTarget = { agentId: entry.agent.id, runtime, sourceId: source.id, snapshot: snapshot.digest, revision: revision.id,
    fingerprint: installation?.fingerprint ?? "0".repeat(64) };
  const initial = await keys.status(target, "reason" in found ? found.reason : undefined);
  const status = installation && !installation.checked && ["missing", "configured"].includes(initial.state) ? { ...initial, reason: "installation_unchecked" as const } : initial;
  const fence = async () => {
    const now = await getAgent(store, target.agentId), current = await sync.get(target.agentId);
    if (!now || now.agent.archivedAt || now.agent.purgedAt || now.agent.currentRevision !== target.revision
      || current?.id !== source.id || current.snapshot !== source.snapshot || current.generation !== source.generation || current.sequence !== source.sequence)
      throw new ApiError("precondition_failed", "This agent or its imported setup changed. Read the current setup before continuing.");
  };
  return { target, installation, status, fence, open: async (reference, checked = true) => {
    if (!installation || checked && !installation.checked) throw new ApiError("agent_not_runnable", "Complete this agent's native harness installation verification before running it.");
    const { key, guards } = await keys.open(target, reference, fence);
    return { env: nativeCredentialEnvironment(options.env, runtime, key), guards };
  } };
}
