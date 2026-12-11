/** Storage for source authority. Each guarded write still runs in the caller's existing store operation. */
import { createHash } from "node:crypto";
import { canonical } from "../store/agent-body.js";
import type { McpServerRow, SettingRow, Settings, SettingsGuard } from "../store/store.js";
import type { ProjectIssue } from "./checkpoint-gate.js";
import type { SourceIdentity, SourceRecord } from "./registry.js";

export const sourceKey = (agentId: string): string => `source-sync.agent.${agentId}`;
export const readSource = (settings: Settings, agentId: string) => settings.get(sourceKey(agentId)) as Promise<SourceRecord | undefined>;
export const insertSource = (settings: Settings, agentId: string, row: SourceRecord) => settings.putIfAbsent(sourceKey(agentId), row) as Promise<SourceRecord>;
export const replaceSource = (settings: Settings, agentId: string, before: SourceRecord, after: SourceRecord, guards?: readonly SettingsGuard[]) =>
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
const localPrefix = "source-sync.local.";
export const sourceLocalKey = (agentId: string): string => localPrefix + agentId;
export const readLocal = (settings: Settings, agentId: string) => settings.get(sourceLocalKey(agentId)) as Promise<LocalRecord | undefined>;
export const readLocalRows = (settings: Settings) => settings.all({ prefix: localPrefix }) as Promise<(SettingRow & { value: LocalRecord })[]>;
export const insertLocal = (settings: Settings, agentId: string, row: LocalRecord) => settings.putIfAbsent(sourceLocalKey(agentId), row) as Promise<LocalRecord>;
// Revoke passes three CAS arguments. Reauthorization passes a claim placeholder and the original guards.
export const replaceLocal = (settings: Settings, agentId: string, before: LocalRecord, after: LocalRecord, guards?: readonly SettingsGuard[]) =>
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
export const readToolBinding = (settings: Settings, agentId: string, name: string) => settings.get(toolKey(agentId, name)) as Promise<ToolBinding | undefined>;
export const writeToolBinding = (settings: Settings, agentId: string, name: string, row: ToolBinding) => settings.put(toolKey(agentId, name), row);
export const toolBindingGuard = (agentId: string, name: string, row: ToolBinding): SettingsGuard => ({ key: toolKey(agentId, name), fields: {
  requirement: row.requirement, server: row.server, stamp: row.stamp,
} });

export const checkpointAckPrefix = (agentId: string): string => `source-sync.checkpoint.${agentId}.`;
const checkpointKey = (agentId: string, runId: string): string => checkpointAckPrefix(agentId) + sha(runId);
export const readCheckpointAck = (settings: Settings, agentId: string, runId: string) => settings.get(checkpointKey(agentId, runId)) as Promise<ProjectIssue | undefined>;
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
