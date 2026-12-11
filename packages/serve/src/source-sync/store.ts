/** Storage for source authority. Each guarded write still runs in the caller's existing store operation. */
import { createHash } from "node:crypto";
import { isNativeRuntime } from "../native/runtimes.js";
import { canonical, isObject } from "../store/agent-body.js";
import type { McpServerRow, Settings, SettingsGuard } from "../store/store.js";
import type { ProjectIssue } from "./checkpoint-gate.js";
import type { SourceIdentity, SourceRecord } from "./registry.js";

/** Decoding never rewrites a row. An owner disable or local revoke may turn off an invalid row by comparing its raw value. */
export type StoredAuthority<T> = { readonly status: "absent" }
  | { readonly status: "valid"; readonly row: T; readonly raw: T }
  | { readonly status: "invalid"; readonly raw: unknown; readonly reason: "shape" | "identity" };

const invalid = (raw: unknown, reason: "shape" | "identity" = "shape") => ({ status: "invalid", raw, reason }) as const;
const absent = { status: "absent" } as const;
const valid = <T>(raw: T) => ({ status: "valid", row: raw, raw }) as const;
const string = (value: unknown): value is string => typeof value === "string";
const integer = (value: unknown, min: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min;
const sourceIdentity = (raw: unknown): raw is SourceIdentity => isObject(raw) && isNativeRuntime(raw.runtime)
  && string(raw.machine_id) && string(raw.project) && isObject(raw.selector)
  && (raw.selector.kind === "project" || raw.selector.kind === "agent" || raw.selector.kind === "profile")
  && (raw.selector.name === undefined || string(raw.selector.name));

export const SOURCE_FAILURES = {
  unsupported_platform: "This source needs a supported snapshot reader for its operating system.",
  source_changed: "The source changed while it was being read. Sync will retry a complete version.",
  source_unavailable: "The source setup could not be read. Check the source connection and its approved folders.",
  snapshot_too_large: "This project exceeds the supported snapshot size. Select a smaller complete project.",
} as const;
export type SourceFailureCode = keyof typeof SOURCE_FAILURES;
const sourceAttempt = (raw: unknown): raw is NonNullable<SourceRecord["attempt"]> => isObject(raw) && string(raw.digest)
  && (raw.code === undefined || string(raw.code) && Object.hasOwn(SOURCE_FAILURES, raw.code))
  && Array.isArray(raw.blockers) && raw.blockers.every(blocker => isObject(blocker) && string(blocker.code)
    && string(blocker.message) && (blocker.path === undefined || string(blocker.path)));
const sourceRecord = (raw: unknown): raw is SourceRecord => isObject(raw) && raw.version === 1 && string(raw.id)
  && sourceIdentity(raw.source) && string(raw.agent_id) && string(raw.capture_revision) && string(raw.generation)
  && typeof raw.enabled === "boolean" && integer(raw.sequence, -1) && (raw.snapshot === undefined || string(raw.snapshot))
  && (raw.connection === undefined || isObject(raw.connection) && string(raw.connection.connector_id) && string(raw.connection.target_id))
  && (raw.attempt === undefined || sourceAttempt(raw.attempt));
export function decodeSource(agentId: string, raw: unknown): StoredAuthority<SourceRecord> {
  if (raw === undefined) return absent;
  if (!sourceRecord(raw)) return invalid(raw);
  return raw.agent_id === agentId ? valid(raw) : invalid(raw, "identity");
}

export const sourceKey = (agentId: string): string => `source-sync.agent.${agentId}`;
export const readSource = async (settings: Settings, agentId: string) => decodeSource(agentId, await settings.get(sourceKey(agentId)));
export const insertSource = async (settings: Settings, agentId: string, row: SourceRecord) => decodeSource(agentId, await settings.putIfAbsent(sourceKey(agentId), row));
export const replaceSource = (settings: Settings, agentId: string, before: unknown, after: SourceRecord | (Record<string, unknown> & { enabled: false }), guards?: readonly SettingsGuard[]) =>
  settings.replaceIf(sourceKey(agentId), before, after, undefined, guards);
export const sourceGuard = (record: SourceRecord): SettingsGuard => ({ key: sourceKey(record.agent_id), fields: {
  id: record.id, generation: record.generation, enabled: true, snapshot: record.snapshot, sequence: record.sequence,
} });
export const captureRevisionGuard = (agentId: string, record: Pick<SourceRecord, "id" | "capture_revision">): SettingsGuard => ({
  key: sourceKey(agentId), fields: { id: record.id, capture_revision: record.capture_revision },
});

export type LocalRecord = {
  readonly version: 1; readonly agent_id: string; readonly active: boolean; readonly generation: string;
  readonly scope: string; readonly source: SourceIdentity; readonly capture_revision: string;
  readonly cli?: { readonly connection_id: string; readonly generation: string };
};
const localRecord = (raw: unknown): raw is LocalRecord => isObject(raw) && raw.version === 1 && string(raw.agent_id)
  && typeof raw.active === "boolean" && string(raw.generation) && string(raw.scope) && sourceIdentity(raw.source) && string(raw.capture_revision)
  && (raw.cli === undefined || isObject(raw.cli) && string(raw.cli.connection_id) && string(raw.cli.generation));
export function decodeLocal(agentId: string, raw: unknown): StoredAuthority<LocalRecord> {
  if (raw === undefined) return absent;
  if (!localRecord(raw)) return invalid(raw);
  return raw.agent_id === agentId ? valid(raw) : invalid(raw, "identity");
}

export type SourceAuthorityState = { kind: "absent" } | { kind: "local_pending" } | { kind: "local" } | { kind: "connector" } | { kind: "invalid" };
export function sourceAuthorityState(source: StoredAuthority<SourceRecord>, local: StoredAuthority<LocalRecord>): SourceAuthorityState {
  if (source.status === "invalid" || local.status === "invalid") return { kind: "invalid" };
  if (source.status === "valid") return { kind: source.row.connection ? "connector" : "local" };
  return { kind: local.status === "valid" && local.row.active ? "local_pending" : "absent" };
}

const localPrefix = "source-sync.local.";
export const sourceLocalKey = (agentId: string): string => localPrefix + agentId;
export const readLocal = async (settings: Settings, agentId: string) => decodeLocal(agentId, await settings.get(sourceLocalKey(agentId)));
export const readLocalRows = async (settings: Settings) => (await settings.all({ prefix: localPrefix }))
  .map(({ key, value }) => ({ key, value: decodeLocal(key.slice(localPrefix.length), value) }));
export const insertLocal = async (settings: Settings, agentId: string, row: LocalRecord) => decodeLocal(agentId, await settings.putIfAbsent(sourceLocalKey(agentId), row));
// Revoke passes three CAS arguments. Reauthorization passes a claim placeholder and the original guards.
export const replaceLocal = (settings: Settings, agentId: string, before: unknown, after: LocalRecord | (Record<string, unknown> & { active: false }), guards?: readonly SettingsGuard[]) =>
  guards === undefined ? settings.replaceIf(sourceLocalKey(agentId), before, after)
    : settings.replaceIf(sourceLocalKey(agentId), before, after, undefined, guards);
export const localGuard = (agentId: string, row: LocalRecord): SettingsGuard => ({ key: sourceLocalKey(agentId), fields: {
  active: true, generation: row.generation, scope: row.scope,
} });

const sha = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const toolDigest = (value: unknown): string => sha(canonical(value));
const toolPrefix = (agentId: string): string => `source-sync.tool.${agentId}.`;
const toolKey = (agentId: string, name: string): string => toolPrefix(agentId) + toolDigest(name);
export const toolStamp = (row: McpServerRow) => ({ url: row.url, auth: row.auth, credential: row.credentialChangedAt,
  sealedHash: row.sealed ? sha(row.sealed) : null, tools: toolDigest(row.tools) });
type ToolBinding = { requirement: string; server: string; stamp: ReturnType<typeof toolStamp> };
const toolBinding = (raw: unknown): raw is ToolBinding => isObject(raw) && string(raw.requirement) && string(raw.server)
  && isObject(raw.stamp) && string(raw.stamp.url) && string(raw.stamp.auth) && string(raw.stamp.tools)
  && (raw.stamp.credential === null || typeof raw.stamp.credential === "number" && Number.isFinite(raw.stamp.credential))
  && (raw.stamp.sealedHash === null || string(raw.stamp.sealedHash));
export function decodeToolBinding(raw: unknown): StoredAuthority<ToolBinding> {
  if (raw === undefined) return absent;
  return toolBinding(raw) ? valid(raw) : invalid(raw);
}
export const readToolBinding = async (settings: Settings, agentId: string, name: string) => decodeToolBinding(await settings.get(toolKey(agentId, name)));
export const writeToolBinding = (settings: Settings, agentId: string, name: string, row: ToolBinding) => settings.put(toolKey(agentId, name), row);
export const toolBindingGuard = (agentId: string, name: string, row: ToolBinding): SettingsGuard => ({ key: toolKey(agentId, name), fields: {
  requirement: row.requirement, server: row.server, stamp: row.stamp,
} });

export const checkpointAckPrefix = (agentId: string): string => `source-sync.checkpoint.${agentId}.`;
const checkpointKey = (agentId: string, runId: string): string => checkpointAckPrefix(agentId) + sha(runId);
type CheckpointAck = ProjectIssue & { status: "conflict" | "uncertain" };
const checkpointAck = (raw: unknown): raw is CheckpointAck => isObject(raw) && string(raw.run_id)
  && (raw.entry_id === null ? integer(raw.attempt_epoch, 1) : integer(raw.entry_id, 1) && raw.attempt_epoch === undefined)
  && (raw.status === "conflict" || raw.status === "uncertain") && (raw.reason === undefined || string(raw.reason));
export function decodeCheckpointAck(runId: string, raw: unknown): StoredAuthority<CheckpointAck> {
  if (raw === undefined) return absent;
  if (!checkpointAck(raw)) return invalid(raw);
  return raw.run_id === runId ? valid(raw) : invalid(raw, "identity");
}
export const readCheckpointAck = async (settings: Settings, agentId: string, runId: string) => decodeCheckpointAck(runId, await settings.get(checkpointKey(agentId, runId)));
export const writeCheckpointAck = (settings: Settings, agentId: string, issue: ProjectIssue) => settings.put(checkpointKey(agentId, issue.run_id), issue);

/** Remove the exact agent's settings. A dotted sibling can share a scan prefix, but its suffix includes a dot. */
export async function forgetSourceAuthority(settings: Settings, agentId: string): Promise<void> {
  for (const key of [sourceKey(agentId), sourceLocalKey(agentId)]) await settings.remove(key);
  for (const prefix of [toolPrefix(agentId), checkpointAckPrefix(agentId)]) {
    for (const row of await settings.all({ prefix })) {
      if (/^[a-f0-9]{64}$/.test(row.key.slice(prefix.length))) await settings.remove(row.key);
    }
  }
}
