/** Claim-time moved-project checks. No seeding, no restoration of task edits, and no private control handle reaches
 * the harness. A missing placement refuses before inputs, skills, computer allocation or model dispatch. */
import type { SourceSnapshot } from "../native/source-snapshot-types.js";
import type { RunLaunch } from "../run-launch.js";
import type { SkillTexts } from "../skills.js";
import type { RevisionRow, RunRow, Store } from "../store/store.js";
import { kindSkillOf } from "../workspace/kind-skills.js";
import { layOwnSkills, RUN_SKILLS_DIR } from "../workspace/revision-skills.js";
import type { Workspace } from "../workspace/workspace.js";
import { verifySourceProject } from "./projects.js";
import { readSourceSnapshot, seedEntries, SnapshotError } from "./snapshots.js";
import { sourceSyncOf } from "./types.js";
import { sourceRunControl, sourceSnapshotReader, type SourceWorkspaceOptions } from "./workspace.js";

export async function verifyPlacedProject(store: Store, run: RunRow, revision: RevisionRow, launch: RunLaunch, options: SourceWorkspaceOptions): Promise<boolean> {
  const binding = sourceSyncOf(revision.body), placed = launch.sourceProject;
  if (!binding && !placed) return false;
  if (!binding || !placed || placed.sourceId !== binding.id || placed.digest !== binding.project || placed.baselineRevision !== revision.id || revision.id !== run.revisionId)
    throw new SnapshotError("prerequisite", "This moved project needs normal project placement before it can run. Auxiliary runs must prepare their own project and completion receipt.");
  const control = await sourceRunControl(store, { agentId: run.agentId, runId: run.id, launch }, options);
  try { await verifySourceProject(control.workspace, placed); } finally { await control.end(); }
  return true;
}

/** A moved project's skills at a claim, by path under .agents/skills/: each SKILL.md its pinned snapshot seeds there,
 * read from the immutable, digest-checked snapshot store, never from the run's folder, which the run's computer can
 * write. A moved run reads its skills on demand, so its prompt names each by its SKILL.md alone. The host's
 * computer-kind guidance is laid add-only beside them and held with them, unless an authored skill took that name. */
export async function movedSkills(store: Store, run: RunRow, launch: RunLaunch, work: Workspace, options: SourceWorkspaceOptions, computer?: string): Promise<SkillTexts> {
  const reader = await sourceSnapshotReader(store, run.agentId, options);
  let snapshot: SourceSnapshot;
  try { snapshot = await readSourceSnapshot(reader.workspace, launch.sourceProject!.digest); } finally { await reader.end(); }
  const root = `${RUN_SKILLS_DIR}/`;
  const files = seedEntries(snapshot).filter(entry => entry.type === "file" && entry.path.startsWith(root) && entry.path.endsWith("/SKILL.md"))
    .map(entry => [entry.path.slice(root.length), Buffer.from(snapshot.blobs[entry.sha256!]!, "base64").toString("utf8")] as const);
  const kind = kindSkillOf(computer), authoredNames = new Set(files.map(([path]) => path.split("/")[0]));
  const laid = kind && !authoredNames.has(kind.name) ? await layOwnSkills(work, {}, { computer }) : {};
  return { ...Object.fromEntries(files), ...laid };
}
