/** Source HTTP operations share one registry and the same private storage as managed run placement. */
import { getAgent, type AgentEntry } from "../agents-store.js";
import { ApiError } from "../errors.js";
import { nativeOf } from "../native/binding.js";
import { RemoteConnectors } from "../native/remote.js";
import type { SourceSnapshot, SourceSnapshotBlocker } from "../native/source-snapshot-types.js";
import type { Store } from "../store/store.js";
import { SourcePreparationError } from "./prepare.js";
import { sourceRepository, type RepositoryStatus } from "./repository.js";
import { sourceNativeToolMapping, sourceToolConnections, sourceToolSelectionStatus, validateSourceToolSelection } from "./destination.js";
import { readToolSelection, selectionForSnapshot, toolSelectionDigest, toolSelectionRefusal } from "./tool-selection.js";
import { canonical } from "../store/agent-body.js";
import { SourceSync, type SourcePreparation, type SourceSyncOptions } from "./registry.js";
import { commitSourceSnapshot, readSourceSnapshot, validateSourceSnapshot, SnapshotError } from "./snapshots.js";
import { sourceDeploymentOf, sourceSyncOf } from "./types.js";
import { sourceSnapshotReader, sourceWorkspace, type SourceWorkspaceOptions } from "./workspace.js";
import { projectReviewStatus, type ProjectReviewStatus } from "./project-review.js";
import { unresolvedProjects, type ProjectIssue } from "./checkpoint-gate.js";
import { withSourceIO } from "./io.js";

import type { HarnessCredentialStatus } from "../harness-credential.js";

export const SOURCE_BODY_BYTES = 128 * 1024 * 1024;
export interface SourceStatus {
  readonly harness_credential?: HarnessCredentialStatus;
  readonly project_review?: ProjectReviewStatus;
  readonly enabled: boolean;
  readonly moved: boolean;
  readonly state: "needs_connection" | "paused" | "syncing" | "needs_attention" | "ready" | "moved" | "conflict";
  readonly blockers: readonly SourceSnapshotBlocker[];
  readonly snapshot?: string;
  readonly scope?: "setup" | "project";
  readonly exclusions?: SourceSnapshot["exclusions"];
  readonly current_snapshot?: string;
  /** Current managed skills checkpoint, independently pinned from the imported source configuration. */
  readonly current_project?: string;
  readonly connection?: { readonly connector_id: string; readonly target_id: string };
  readonly files?: number;
  readonly bytes?: number;
  readonly skills?: number;
  readonly tools?: number;
  readonly tool_connections?: Awaited<ReturnType<typeof sourceToolConnections>>;
  readonly tool_selection?: Awaited<ReturnType<typeof sourceToolSelectionStatus>>;
  readonly repository?: RepositoryStatus;
  readonly project_issues?: readonly ProjectIssue[];
}

export function sourceService(store: Store, workspace: SourceWorkspaceOptions,
  prepare: (entry: AgentEntry, snapshot: SourceSnapshot) => Promise<SourcePreparation>, verifyDestination?: SourceSyncOptions["verifyDestination"], localAuthorize?: SourceSyncOptions["authorize"],
  managedReadiness?: (entry: AgentEntry, snapshot: SourceSnapshot) => Promise<void>) {
  const withWorkspace = async <T>(agentId: string, call: (work: Awaited<ReturnType<typeof sourceWorkspace>>["workspace"]) => Promise<T>): Promise<T> => {
    const opened = await sourceWorkspace(store, agentId, workspace);
    try { return await call(opened.workspace); } finally { await opened.end(); }
  };
  const sync = new SourceSync(store, {
    authorize: async (agentId) => {
      const record = await sync.get(agentId), entry = await getAgent(store, agentId);
      const connection = record?.connection ?? sourceDeploymentOf(entry?.revision?.body) ?? nativeOf(entry?.revision?.body)?.remote;
      if (!connection) {
        if (localAuthorize) return localAuthorize(agentId, "move");
        throw new ApiError("agent_not_runnable", "Enable source sync from this agent's connector before moving it.");
      }
      const found = await new RemoteConnectors(store).syncAuthority(connection.connector_id, connection.target_id);
      if (found.agentId !== agentId) throw new ApiError("forbidden", "This connector belongs to another agent.");
      return found.authority;
    },
    persist: async (agentId, snapshot) => {
      validateSourceSnapshot(snapshot);
      if (snapshot.complete && !snapshot.blockers.length) await withSourceIO(store, agentId, "snapshot", () => withWorkspace(agentId, async work => { await commitSourceSnapshot(work, snapshot); }));
    },
    read: async (agentId, digest) => {
      const opened = await sourceSnapshotReader(store, agentId, workspace);
      try { return await readSourceSnapshot(opened.workspace, digest); } finally { await opened.end(); }
    },
    prepare,
    verifyDestination,
    verifyReadiness: managedReadiness,
  });
  return {
    sync,
    forConnector(broker: RemoteConnectors, connectorId: string, targetId: string) {
      // An adopted CLI profile has no native binding. Its first grant uses the signed, durable target association;
      // subsequent operations resolve the same connection from the stored source row.
      return new SourceSync(store, { ...sync.options, authorize: async agentId => {
        const current = await broker.syncAuthority(connectorId, targetId);
        if (current.agentId !== agentId) throw new ApiError("forbidden", "This source target changed its agent association.");
        return current.authority;
      } });
    },
    async status(agentId: string, read: SourceSyncOptions["read"] = sync.options.read): Promise<SourceStatus> {
      const entry = await getAgent(store, agentId);
      if (!entry?.revision || entry.agent.purgedAt || entry.agent.archivedAt) throw new ApiError("not_found", "Choose an active connected agent.");
      const record = await sync.get(agentId), binding = sourceSyncOf(entry.revision.body);
      const pendingConnection = sourceDeploymentOf(entry.revision.body) ?? nativeOf(entry.revision.body)?.remote;
      if (!record) return { enabled: false, moved: false, state: "needs_connection", ...(pendingConnection ? { connection: pendingConnection } : {}), blockers: [{ code: "source_consent", message: "Enable sync on this agent's source connection to bring its setup to AgentRun." }] };
      const moved = binding?.id === record.id;
      let common: { project_review?: ProjectReviewStatus; tool_selection?: SourceStatus["tool_selection"]; repository?: RepositoryStatus; enabled: boolean; moved: boolean; snapshot?: string; scope?: "setup" | "project"; exclusions?: SourceSnapshot["exclusions"]; current_project?: string; current_snapshot?: string; connection?: { connector_id: string; target_id: string } } = { enabled: record.enabled, moved, ...(record.snapshot ? { snapshot: record.snapshot } : {}),
        ...(binding ? { current_snapshot: binding.snapshot } : {}), ...(record.connection ? { connection: record.connection } : {}) };
      const repository = await sourceRepository(store, agentId);
      if (repository) common.repository = repository;
      let snapshot: SourceSnapshot | undefined;
      try { if (record.snapshot) { snapshot = await read(agentId, record.snapshot); common = { ...common, scope: snapshot.scope ?? "project", ...(snapshot.exclusions ? { exclusions: snapshot.exclusions } : {}), ...(snapshot.scope === "setup" && binding ? { current_project: binding.project } : {}) }; } }
      catch (error) {
        if (error instanceof SnapshotError) return { ...common, state: "needs_attention", blockers: [{ code: `snapshot_${error.code}`, message: error.message }] };
        throw error;
      }
      if (snapshot) common.tool_selection = await sourceToolSelectionStatus(store, agentId, snapshot, entry.revision.id);
      if (moved && snapshot?.scope === "setup") common.project_review = await projectReviewStatus(store, agentId);
      const projectIssues = moved ? await unresolvedProjects(store, agentId) : [];
      if (projectIssues.length) return { ...common, tool_connections: snapshot ? await sourceToolConnections(store, agentId, snapshot) : [], state: "needs_attention", project_issues: projectIssues,
        blockers: [{ code: "project_not_saved", message: "A run’s project changes need review before another run can start. Its files and receipts are retained." }] };
      if (!record.enabled) return { ...common, state: "paused", blockers: [] };
      if (record.attempt?.blockers.length) return { ...common, state: "needs_attention", blockers: record.attempt.blockers };
      if (!record.snapshot || !snapshot) return { ...common, state: "syncing", blockers: [] };
      if (moved && await sync.conflicts(entry, record)) {
        return { ...common, state: "conflict", blockers: [{ code: "managed_changes", message: "Files or settings changed on both the source and AgentRun. Choose which version to keep before applying this update." }] };
      }
      const sizes = { files: snapshot.entries.filter(item => item.type === "file").length, bytes: snapshot.entries.reduce((sum, item) => sum + item.bytes, 0), skills: snapshot.skills.length, tools: snapshot.configuration.tools.length,
        tool_connections: await sourceToolConnections(store, agentId, snapshot) };
      try {
        await sync.options.authorize(agentId, "move");
        const selection = await readToolSelection(store, agentId);
        const choice = selectionForSnapshot(selection, snapshot);
        if (selection.stage) throw toolSelectionRefusal();
        // Known native incompatibilities remain visible while destination accounts still need setup.
        if (snapshot.configuration.native_tools?.complete) {
          const native = sourceNativeToolMapping(snapshot, choice.native_exclusions);
          if ("blockers" in native) throw new SourcePreparationError(native.blockers);
        }
        if (repository && repository.state !== "ready") return { ...common, ...sizes, state: "needs_attention", blockers: [{ code: "repository_connection", message: "Complete the optional repository connection you selected, or explicitly remove it before finishing setup." }] };
        const checked = await validateSourceToolSelection(store, agentId, snapshot, choice);
        if (selection.selection && canonical(checked.catalog) !== canonical(selection.catalog ?? {})) throw toolSelectionRefusal();
        if (moved && binding.snapshot === record.snapshot) {
          if (binding.toolSelection !== toolSelectionDigest(selection)) throw toolSelectionRefusal();
          // Check the current managed revision and host configuration without reapplying source settings or seeding files.
          await managedReadiness?.(entry, snapshot);
          return sizes.tool_connections.some(tool => !tool.ready)
            ? { ...common, ...sizes, state: "needs_attention", blockers: [{ code: "tool_connection", message: "Verify and apply this agent's required destination connections before continuing." }] }
            : { ...common, ...sizes, state: "moved", blockers: [] };
        }
        await prepare(entry, snapshot);
        return { ...common, ...sizes, state: moved ? "moved" : "ready", blockers: [] };
      } catch (error) {
        if (error instanceof SourcePreparationError) return { ...common, ...sizes, state: "needs_attention", blockers: error.blockers };
        if (error instanceof ApiError && error.status < 500) return { ...common, ...sizes, state: "needs_attention", blockers: [{ code: error.code, message: error.message }] };
        throw error;
      }
    },
  };
}
