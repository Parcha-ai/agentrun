/** Storage for source authority. Each guarded write still runs in the caller's existing store operation. */
import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "../errors.js";
import { resourceToolOperation } from "../mcp-resources.js";
import { isNativeRuntime } from "../native/runtimes.js";
import { missingMcpTools, selectedMcpTool, sourceMcpSelection } from "../native/source-mcp-selection.js";
import type { SourceSnapshot, SourceSnapshotTool } from "../native/source-snapshot-types.js";
import { canonical, isObject } from "../store/agent-body.js";
import type { McpServerRow, Settings, SettingsGuard } from "../store/store.js";
import type { ProjectIssue, ProjectReceipt } from "./checkpoint-gate.js";
import type { SourceAuthority, SourceIdentity, SourceRecord } from "./registry.js";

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
export const sourceOwnerMismatch = (): ApiError => new ApiError("forbidden", "This source does not own the agent's sync connection.");
export const sourceChanged = (): ApiError => new ApiError("precondition_failed", "The source or agent changed while syncing. Read its current status and try again.");
export const sameSource = (a: SourceIdentity, b: SourceIdentity): boolean => canonical(a) === canonical(b);
const generation = (): string => randomBytes(24).toString("base64url");
const hashValue = (value: unknown): string => sha(canonical(value));

type Publication = { generation: string; sequence: number; snapshot: SourceSnapshot };
type Failure = { generation: string; sequence: number; code: SourceFailureCode };
type GrantSource = { kind: "grant"; authority: SourceAuthority };
type ToggleSource = { kind: "toggle"; stored: StoredAuthority<SourceRecord>; enabled: boolean; guards?: readonly SettingsGuard[] };
type RecordSource = { stored: StoredAuthority<SourceRecord>; guards: readonly SettingsGuard[] } & (
  { kind: "publish"; input: Publication } | { kind: "failed"; input: Failure });

/** Check before saving a snapshot and again when a CAS retry sees a newer source row. */
export function checkSourcePublish(row: SourceRecord, input: Publication): void {
  if (!row.enabled || row.generation !== input.generation) throw new ApiError("forbidden", "Source sync is off or its grant changed.");
  if (!sameSource(row.source, input.snapshot.source)) throw new ApiError("forbidden", "The snapshot belongs to a different source target.");
  if (input.sequence < row.sequence || input.sequence === row.sequence && row.attempt?.digest !== input.snapshot.digest) throw sourceChanged();
}

export function transitionSource(settings: Settings, agentId: string, event: GrantSource): Promise<SourceRecord>;
export function transitionSource(settings: Settings, agentId: string, event: RecordSource): Promise<SourceRecord | undefined>;
export function transitionSource(settings: Settings, agentId: string, event: ToggleSource): Promise<SourceRecord | Record<string, unknown> | undefined>;
export async function transitionSource(settings: Settings, agentId: string, event: GrantSource | ToggleSource | RecordSource): Promise<SourceRecord | Record<string, unknown> | undefined> {
  const key = sourceKey(agentId);
  if (event.kind === "grant") {
    const { authority } = event;
    const candidate: SourceRecord = { version: 1, id: hashValue({ agentId, source: authority.source }), agent_id: agentId,
      source: authority.source, ...(authority.connection ? { connection: authority.connection } : {}), capture_revision: authority.captureRevision, generation: generation(), enabled: true, sequence: -1 };
    const saved = decodeSource(agentId, await settings.putIfAbsent(key, candidate));
    if (saved.status !== "valid" || !sameSource(saved.row.source, authority.source) || canonical(saved.row.connection ?? null) !== canonical(authority.connection ?? null))
      throw new ApiError("forbidden", "This agent already has a different authorized source.");
    return saved.row;
  }
  const { stored } = event;
  if (event.kind === "toggle") {
    if (stored.status === "absent" || stored.status === "invalid" && !stored.raw)
      throw new ApiError("not_found", "Connect this agent's source before enabling sync.");
    if (stored.status === "invalid" && event.enabled) throw sourceOwnerMismatch();
    // Only turn-off can clone an invalid row. A CAS always compares the exact raw observation.
    const row = stored.status === "valid" ? stored.row : Object(stored.raw) as Record<string, unknown>;
    if (row.enabled === event.enabled) return row;
    if (event.enabled && !event.guards?.length) throw new TypeError("source authority requires a durable revocation guard");
    const next = { ...row, enabled: event.enabled, generation: generation(), sequence: -1 };
    return await settings.replaceIf(key, stored.raw, next, undefined, event.guards) ? next : undefined;
  }
  if (stored.status === "invalid") throw sourceOwnerMismatch();
  if (stored.status === "absent" || !stored.row.enabled || stored.row.generation !== event.input.generation)
    throw new ApiError("forbidden", "Source sync is off or its grant changed.");
  const row = stored.row;
  let next: SourceRecord;
  if (event.kind === "publish") {
    const { sequence, snapshot } = event.input;
    checkSourcePublish(row, event.input);
    if (sequence === row.sequence) return row;
    next = { ...row, sequence, ...(snapshot.complete && !snapshot.blockers.length ? { snapshot: snapshot.digest } : {}),
      attempt: { digest: snapshot.digest, blockers: snapshot.blockers } };
  } else {
    const { sequence, code } = event.input;
    if (sequence < row.sequence || sequence === row.sequence && row.attempt?.code !== code) throw sourceChanged();
    if (sequence === row.sequence) return row;
    next = { ...row, sequence, attempt: { digest: hashValue(event.input), code, blockers: [{ code, message: SOURCE_FAILURES[code] }] } };
  }
  return await settings.replaceIf(key, stored.raw, next, undefined, event.guards) ? next : undefined;
}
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
export const localSourceDenied = (message = "Enable sync from this agent's original source machine and user profile."): ApiError => new ApiError("forbidden", message);
export const localSourceChanged = (): ApiError => new ApiError("precondition_failed", "The local source connection changed. Enable sync again from its source.");
type LocalTransition = { stored: StoredAuthority<LocalRecord> } & ({ kind: "revoke" }
  | { kind: "grant"; consent: Pick<LocalRecord, "scope" | "source" | "capture_revision" | "cli">; guards: readonly SettingsGuard[] });

export async function transitionLocal(settings: Settings, agentId: string, event: LocalTransition): Promise<boolean> {
  const key = sourceLocalKey(agentId), { stored } = event;
  if (event.kind === "revoke") {
    if (stored.status === "absent") return true;
    const row = stored.status === "valid" ? stored.row : isObject(stored.raw) ? stored.raw : undefined;
    if (!row?.active) return true;
    // Revoke keeps the three-argument CAS, including for a malformed row.
    return settings.replaceIf(key, stored.raw, { ...row, active: false, generation: generation() });
  }
  const { scope, source, capture_revision, cli } = event.consent;
  const candidate: LocalRecord = { version: 1, agent_id: agentId, active: true, generation: generation(), scope,
    source, capture_revision, ...(cli ? { cli } : {}) };
  if (stored.status === "invalid") throw localSourceDenied();
  if (stored.status === "valid") {
    const previous = stored.row;
    if (!sameSource(previous.source, candidate.source)) throw localSourceDenied();
    if (previous.active && previous.scope === candidate.scope && canonical(previous.cli ?? null) === canonical(candidate.cli ?? null)) return true;
    if (!await settings.replaceIf(key, stored.raw, candidate, undefined, event.guards)) throw localSourceChanged();
  } else {
    const saved = decodeLocal(agentId, await settings.putIfAbsent(key, candidate));
    if (saved.status !== "valid" || saved.row.generation !== candidate.generation) throw localSourceChanged();
  }
  return true;
}
export const localGuard = (agentId: string, row: LocalRecord): SettingsGuard => ({ key: sourceLocalKey(agentId), fields: {
  active: true, generation: row.generation, scope: row.scope,
} });

const sha = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
export const toolDigest = hashValue;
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
export function selectedTools(source: SourceSnapshotTool, row: McpServerRow): string[] {
  if (!sourceMcpSelection(source.selection) || !Array.isArray(source.resources)
    || source.resources.some(op => !["list", "templates", "read"].includes(op)))
    throw new ApiError("input_invalid", "Sync this source's complete MCP tool and resource selection before choosing its destination.");
  if (!Array.isArray(row.tools)) throw new ApiError("input_invalid", "Refresh the destination MCP catalog first.");
  const selected: string[] = [], ordinary: string[] = [];
  for (const tool of row.tools) {
    if (!isObject(tool) || typeof tool.name !== "string" || !isObject(tool.input_schema)) throw new ApiError("input_invalid", "The destination MCP catalog is incomplete.");
    const resource = resourceToolOperation(tool);
    if (tool.resource !== undefined && !resource) throw new ApiError("input_invalid", "The destination resource capability is invalid; refresh its catalog.");
    if (resource) {
      if (source.resources.includes(resource)) selected.push(`mcp:${row.name}/${tool.name}`);
    } else {
      ordinary.push(tool.name);
      if (selectedMcpTool(source.selection, source.name, tool.name)) selected.push(`mcp:${row.name}/${tool.name}`);
    }
  }
  if (missingMcpTools(source.selection, source.name, ordinary).length) throw new ApiError("input_invalid", "A required source tool is missing from the destination MCP catalog.");
  // Empty is meaningful: an explicit zero-tool source may point at a tools-only server whose
  // native resource listing is empty. Preserve zero grants; never replace them with all tools.
  return selected;
}
export const needsSignIn = (source: SourceSnapshotTool, row: McpServerRow): boolean => source.credentials.length > 0 && row.auth === "none"
  || row.auth !== "none" && (!row.sealed || row.tokenLeftMs !== null && row.tokenLeftMs <= 0);
export async function transitionToolBinding(settings: Settings, agentId: string, source: SourceSnapshotTool, server: string, row: McpServerRow | undefined): Promise<void> {
  if (!row) throw new ApiError("input_invalid", "Connect and verify the destination tool server first.");
  if (needsSignIn(source, row)) throw new ApiError("auth_required", "Sign in to this destination tool server first.");
  if (source.transport !== "http" || source.url !== row.url) throw new ApiError("input_invalid", "This source tool needs a verified destination equivalent before it can move.");
  selectedTools(source, row);
  await settings.put(toolKey(agentId, source.name), { requirement: toolDigest(source), server, stamp: toolStamp(row) } satisfies ToolBinding);
}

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
export const checkpointReceiptId = (row: ProjectReceipt): string => canonical([row.run_id, row.entry_id, row.attempt_epoch ?? null]);
export async function transitionCheckpointAcks(settings: Settings, agentId: string, wanted: ReadonlySet<string>, issues: readonly ProjectIssue[]): Promise<void> {
  const selected = issues.filter(row => wanted.has(checkpointReceiptId(row)));
  if (selected.length !== wanted.size || selected.some(row => row.status === "pending"))
    throw new ApiError("precondition_failed", "The project receipts changed. Refresh and review them before continuing.");
  for (const issue of selected) await settings.put(checkpointKey(agentId, issue.run_id), issue);
}

/** Remove the exact agent's settings. A dotted sibling can share a scan prefix, but its suffix includes a dot. */
export async function forgetSourceAuthority(settings: Settings, agentId: string): Promise<void> {
  for (const key of [sourceKey(agentId), sourceLocalKey(agentId)]) await settings.remove(key);
  for (const prefix of [toolPrefix(agentId), checkpointAckPrefix(agentId)]) {
    for (const row of await settings.all({ prefix })) {
      if (/^[a-f0-9]{64}$/.test(row.key.slice(prefix.length))) await settings.remove(row.key);
    }
  }
}
