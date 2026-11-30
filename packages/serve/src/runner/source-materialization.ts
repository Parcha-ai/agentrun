/** Initial physical verification for a setup staged through a synced folder. The immutable placement receipt stays
 * staged; a host-private, claim-fenced row records that a computer proved it before any native session was opened.
 * Later claims preserve the run's edits rather than applying or checking the original setup again. */
import type { RunLaunch } from "../run-launch.js";
import { canonical } from "../store/agent-body.js";
import type { Claim, Store } from "../store/store.js";
import { verifyPlacedProject } from "../source-sync/claim.js";
import { readSourceSnapshot, SnapshotError } from "../source-sync/snapshots.js";
import { sourceSyncOf } from "../source-sync/types.js";
import { sourceSnapshotReader, verifyStagedSourceProject, type SourceWorkspaceOptions } from "../source-sync/workspace.js";
import type { ClaimComputer } from "../workspace/computer-for-claim.js";
import { attachedIn } from "../workspace/run-tools.js";
import type { Workspace } from "../workspace/workspace.js";
import { ClaimRefused } from "./loop-contract.js";

export const sourceMaterializationKey = (runId: string): string => `source-project.materialized.${runId}`;
const conflict = (): SnapshotError => new SnapshotError("unsafe_resume", "The run's verified setup does not match its immutable placement receipt.");

async function identity(store: Store, claim: Claim, launch: RunLaunch) {
  const run = await store.runs.get(claim.runId), placed = launch.sourceProject;
  if (!run || run.state !== "running" || run.epoch !== claim.epoch || run.runner !== claim.runner || await store.runs.heldAt(claim.runId) !== claim.epoch)
    throw new ClaimRefused("The setup verification no longer holds its original run claim.");
  const revision = await store.agents.revision(run.revisionId), source = sourceSyncOf(revision?.body);
  if (!placed || placed.materialization !== "sync" || !revision || !source || placed.sourceId !== source.id
    || placed.digest !== source.project || placed.baselineRevision !== revision.id) throw conflict();
  const proof = { version: 1, agentId: run.agentId, runId: run.id, revisionId: revision.id,
    sourceId: placed.sourceId, digest: placed.digest, receipt: placed.receipt, materialization: "sync" };
  return { run, revision, placed, proof };
}

/** Read before resolving/starting the computer. The launch keeps its sync transfer mode on every claim. */
export async function sourceMaterializationPending(store: Store, claim: Claim, launch: RunLaunch): Promise<boolean> {
  if (launch.sourceProject?.materialization !== "sync") return false;
  const { proof } = await identity(store, claim, launch), saved = await store.settings.get(sourceMaterializationKey(claim.runId));
  if (saved !== undefined && canonical(saved) !== canonical(proof)) throw conflict();
  return saved === undefined;
}

/** Called by the trusted host before exposing a computer to an isolated child, or directly by an in-process spec. */
export async function materializeSourceProject(store: Store, claim: Claim, launch: RunLaunch, workspace: Workspace,
  computer: ClaimComputer, options: SourceWorkspaceOptions): Promise<void> {
  if (launch.sourceProject?.materialization !== "sync") return;
  options.signal?.throwIfAborted();
  const { run, revision, placed, proof } = await identity(store, claim, launch);
  await verifyPlacedProject(store, run, revision, launch, options);
  const key = sourceMaterializationKey(claim.runId), saved = await store.settings.get(key);
  if (saved !== undefined && canonical(saved) !== canonical(proof)) throw conflict();
  if (computer.folder !== "sync" || !computer.computer || !("check" in computer.computer) || !computer.computer.check?.sync)
    throw new SnapshotError("prerequisite", "This setup requires its synced computer to preserve the run's files and modes.");
  if (saved === undefined) {
    const actual = await attachedIn(workspace, computer.computer);
    if (!actual) throw new SnapshotError("prerequisite", "The staged setup could not be attached to its computer for verification.");
    // Snapshot custody belongs to the agent cache; an explicitly selected run disk holds only the execution folder
    // and its private placement receipt. The exact digest makes the cache read independent of current source edits.
    const cache = await sourceSnapshotReader(store, run.agentId, options);
    try { await verifyStagedSourceProject(await readSourceSnapshot(cache.workspace, placed.digest), actual, placed, options.signal); }
    finally { await cache.end(); }
    // The private marker remains an independent authority throughout the physical read, never data from the computer.
    await verifyPlacedProject(store, run, revision, launch, options);
  }
  options.signal?.throwIfAborted();
  // Existing rows also cross the current claim's atomic lease fence. A crash before this commit cannot have opened
  // a native session; a later claim repeats verification. A committed proof never resets subsequent run edits.
  if (canonical(await store.settings.putIfAbsent(key, proof, undefined, claim)) !== canonical(proof)) throw conflict();
  await store.flush();
  await identity(store, claim, launch);
}
