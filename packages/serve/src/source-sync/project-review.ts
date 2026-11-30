/** Guarded acknowledgment retains failed work and continues from the exact already saved setup. */
import { ApiError } from "../errors.js";
import { canonical, isObject } from "../store/agent-body.js";
import { ActiveRuns, AgentArchived, AgentDeleting, AgentPurged, RevisionMoved, StoreConstraint, type Store } from "../store/store.js";
import { unresolvedProjects, type ProjectReceipt } from "./checkpoint-gate.js";
import { projectCheckpointStatuses } from "./checkpoints.js";
import { sourceKey, type SourceRecord, type SourceSyncOptions } from "./registry.js";
import { sourceSyncOf } from "./types.js";

export interface ProjectReview {
  snapshot: string; revision: string; current_project: string; receipts: ProjectReceipt[]; request_id: string;
}
export interface ProjectReviewStatus {
  version: 1; snapshot: string; revision: string; current_project: string; can_continue: boolean;
  receipts: ProjectReceipt[]; last_review?: ProjectReview;
}
const reviewKey = (agentId: string): string => `source-sync.project-review.${agentId}`;
const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const changed = (): ApiError => new ApiError("precondition_failed", "The saved setup or run receipts changed. Refresh and review them before continuing.");
const selector = (row: ProjectReceipt): ProjectReceipt => row.entry_id === null
  ? { run_id: row.run_id, entry_id: null, attempt_epoch: row.attempt_epoch }
  : { run_id: row.run_id, entry_id: row.entry_id };
const ordered = (rows: readonly ProjectReceipt[]): ProjectReceipt[] => rows.map(selector).sort((a, b) => canonical(a).localeCompare(canonical(b)));
export function projectReviewInput(value: unknown): ProjectReview {
  const invalid = () => new ApiError("input_invalid", "Review the exact saved setup and unresolved run receipts before continuing.");
  if (!isObject(value) || Object.keys(value).sort().join() !== "current_project,receipts,request_id,revision,snapshot"
    || !hex(value.snapshot) || !hex(value.current_project) || typeof value.revision !== "string" || !value.revision.length || value.revision.length > 200
    || typeof value.request_id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value.request_id)
    || !Array.isArray(value.receipts) || !value.receipts.length || value.receipts.length > 1000) throw invalid();
  for (const row of value.receipts) {
    if (!isObject(row) || typeof row.run_id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(row.run_id)
      || (row.entry_id === null ? Object.keys(row).sort().join() !== "attempt_epoch,entry_id,run_id" || !Number.isSafeInteger(row.attempt_epoch) || Number(row.attempt_epoch) < 1
        : Object.keys(row).sort().join() !== "entry_id,run_id" || !Number.isSafeInteger(row.entry_id) || Number(row.entry_id) < 1)) throw invalid();
  }
  const receipts = ordered(value.receipts as ProjectReceipt[]);
  if (new Set(receipts.map(canonical)).size !== receipts.length) throw invalid();
  return { snapshot: value.snapshot, revision: value.revision, current_project: value.current_project, receipts, request_id: value.request_id };
}
async function identity(store: Store, agentId: string) {
  const agent = await store.agents.get(agentId), record = await store.settings.get(sourceKey(agentId)) as SourceRecord | undefined;
  const revision = agent?.currentRevision ? await store.agents.revision(agent.currentRevision) : undefined;
  const binding = sourceSyncOf(revision?.body);
  if (!agent || agent.archivedAt !== null || agent.purgedAt !== null || !revision || !record || !binding || record.id !== binding.id || !record.snapshot) return;
  return { agent, record, revision, binding };
}
async function active(store: Store, agentId: string): Promise<boolean> {
  for (const state of ["queued", "running", "parked"] as const)
    if ((await store.runs.list({ agentId, state, scope: "active", limit: 1 })).length) return true;
  return false;
}
export async function projectReviewStatus(store: Store, agentId: string): Promise<ProjectReviewStatus | undefined> {
  const current = await identity(store, agentId); if (!current) return;
  const { record, revision, binding } = current;
  const statuses = await projectCheckpointStatuses(store, agentId);
  const issues = await unresolvedProjects(store, agentId, async () => statuses);
  const last = await store.settings.get(reviewKey(agentId));
  let lastReview: ProjectReview | undefined;
  if (last !== undefined) { try { lastReview = projectReviewInput(last); } catch { /* Unrecognized metadata is not a confirmation. */ } }
  return { version: 1, snapshot: record.snapshot!, revision: revision.id, current_project: binding.project,
    receipts: ordered(issues), can_continue: record.enabled && binding.snapshot === record.snapshot && binding.project === record.snapshot
      && issues.length > 0 && !statuses.some(row => row.status === "pending") && !await active(store, agentId),
    ...(lastReview ? { last_review: lastReview } : {}) };
}
export async function guardedProjectReview(store: Store, agentId: string, value: unknown, read: SourceSyncOptions["read"]): Promise<void> {
  const input = projectReviewInput(value), current = await identity(store, agentId);
  if (!current) throw changed();
  const { record, revision, binding } = current;
  if (!record.enabled || input.revision !== revision.id || input.snapshot !== record.snapshot || input.snapshot !== binding.snapshot
    || input.current_project !== binding.project || input.snapshot !== input.current_project) throw changed();
  const previous = await store.settings.get(reviewKey(agentId));
  if (canonical(previous ?? null) === canonical(input)) return;
  if (isObject(previous) && previous.request_id === input.request_id) throw changed();
  const snapshot = await read(agentId, input.snapshot);
  if (snapshot.scope !== "setup" || snapshot.digest !== input.snapshot) throw changed();
  const checkpoints = await store.runs.projectCheckpoints({ agentId });
  const statuses = await projectCheckpointStatuses(store, agentId);
  const issues = await unresolvedProjects(store, agentId, async () => statuses);
  if (statuses.some(row => row.status === "pending") || canonical(ordered(issues)) !== canonical(input.receipts)) throw changed();
  try {
    await store.runs.reviewProject({ agentId, revisionId: revision.id,
      source: { key: sourceKey(agentId), fields: { ...record, attempt: record.attempt, connection: record.connection } }, checkpoints,
      acknowledgments: issues.map(issue => ({ runId: issue.run_id, value: issue })), review: input });
    await store.flush();
  } catch (error) {
    if (error instanceof ActiveRuns || error instanceof RevisionMoved || error instanceof StoreConstraint
      || error instanceof AgentArchived || error instanceof AgentDeleting || error instanceof AgentPurged) throw changed();
    throw error;
  }
}
