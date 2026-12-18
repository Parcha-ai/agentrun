/** Claim-time moved-project checks. No seeding, no restoration of task edits, and no private control handle reaches
 * the harness. A missing placement refuses before inputs, skills, computer allocation or model dispatch. */
import type { SourceSnapshot } from "../native/source-snapshot-types.js";
import type { RunLaunch } from "../run-launch.js";
import type { SkillTexts } from "../skills.js";
import type { RevisionRow, RunRow, Store } from "../store/store.js";
import { layOwnSkills, RUN_SKILLS_DIR, type SkillModes } from "../workspace/revision-skills.js";
import type { Workspace } from "../workspace/workspace.js";
import { verifySourceProject } from "./projects.js";
import { readSourceSnapshot, seedEntries, SnapshotError } from "./snapshots.js";
import { sourceSyncOf } from "./types.js";
import { runModes, sourceRunControl, sourceSnapshotReader, type SourceWorkspaceOptions } from "./workspace.js";

export async function verifyPlacedProject(store: Store, run: RunRow, revision: RevisionRow, launch: RunLaunch, options: SourceWorkspaceOptions): Promise<boolean> {
  const binding = sourceSyncOf(revision.body), placed = launch.sourceProject;
  if (!binding && !placed) return false;
  if (!binding || !placed || placed.sourceId !== binding.id || placed.digest !== binding.project || placed.baselineRevision !== revision.id || revision.id !== run.revisionId)
    throw new SnapshotError("prerequisite", "This moved project needs normal project placement before it can run. Auxiliary runs must prepare their own project and completion receipt.");
  const control = await sourceRunControl(store, { agentId: run.agentId, runId: run.id, launch }, options);
  try { await verifySourceProject(control.workspace, placed); } finally { await control.end(); }
  return true;
}

/** A moved project's skills at a claim, by path under .agents/skills/: each file its pinned snapshot seeds there, as its
 * bytes, and each folder, an empty one included, read from the immutable, digest-checked snapshot store, never from the run's folder, which the run's computer
 * can write. They are laid there again exactly at every claim (layOwnSkills), with the host's computer-kind guidance
 * beside them unless an authored skill took that name, and the run's read answers a path there from them. A moved run
 * reads its skills on demand, so its prompt names each by its SKILL.md alone. A file or folder there the lay makes
 * afresh gets the snapshot's mode again, as the seed gave it (workspace.ts runModes): a script stays executable. */
export async function movedSkills(store: Store, run: RunRow, launch: RunLaunch, work: Workspace, options: SourceWorkspaceOptions, computer?: string, browser?: boolean): Promise<SkillTexts> {
  const reader = await sourceSnapshotReader(store, run.agentId, options);
  let snapshot: SourceSnapshot;
  try { snapshot = await readSourceSnapshot(reader.workspace, launch.sourceProject!.digest); } finally { await reader.end(); }
  const root = `${RUN_SKILLS_DIR}/`;
  const skills = new Map(seedEntries(snapshot).filter(entry => entry.path.startsWith(root)).map(entry => [entry.path.slice(root.length), entry] as const));
  const files = [...skills].filter(([, entry]) => entry.type === "file")
    .map(([path, entry]) => [path, textOrBytes(Buffer.from(snapshot.blobs[entry.sha256!]!, "base64"))] as const);
  // Its folders too, so one with no file in it (a skill's output/) is laid, and listed, as the seed made it.
  const folders = [...skills].filter(([path, entry]) => entry.type === "directory" && path !== "").map(([path]) => path);
  const modes: SkillModes = { has: path => skills.has(path), set: paths => runModes(reader.mode, options, run.agentId, run.id)(work, paths.map(path => skills.get(path)!)) };
  return layOwnSkills(work, Object.fromEntries(files), { computer, ...(browser ? { browser } : {}), modes, folders });
}

/** A skill file as its text when its bytes are UTF-8, and as its bytes when they are not (an image, a binary asset). */
function textOrBytes(bytes: Buffer): string | Uint8Array {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return bytes;
  }
}
