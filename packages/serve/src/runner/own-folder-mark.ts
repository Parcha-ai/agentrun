// The mark of a workflow run that works in a folder of its own: a session document on the run's journal, committed by
// the claim that first gives the run one, through the claim's Harness once it is open and before the workflow begins
// (workflow-spec.ts harnessReady). The workflow's driver document (workflow/store.ts, agentrun.driver) is written through
// the same Harness after it, so a run's journal never says it began without saying whether it was marked, whether the
// claim ran in the runner's process or in a process of its own (whose Harness commits to the run's journal as the
// runner's does). It is the run's wherever it is claimed next: another machine, a restart, a folder cleared meanwhile.
// A run whose workflow began unmarked began before runs had folders of their own (workflow-spec.ts workFolderOf).
// On a server that keeps runs' folders on Archil, `disk` says the folder is the run's folder on its disk (workflow-spec.ts
// diskFolderOf). A run marked without it works in a folder of its own on the machine that claims it, as runs on Archil
// did before their folders were on the disk, and keeps that folder.
// A stored format: its kind and version are read by every later build.
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import type { Store } from "../store/index.js";

const OWN_FOLDER_KIND = "agentrun.own-folder";
const OwnFolderDoc = defineDoc<{ own: boolean; disk?: boolean }>({ kind: OWN_FOLDER_KIND, version: 1, scope: "session", initial: () => ({ own: false }), checkpointWhen: () => false });

/** What run `runId`'s journal says of its folder: whether its workflow has begun (its driver document is there), whether
 *  a claim marked it as working in a folder of its own, and whether that folder is its folder on the run's Archil disk.
 *  Read-only: it takes no claim. */
export async function readOwnFolderMark(store: Pick<Store, "readJournal">, runId: string): Promise<{ begun: boolean; marked: boolean; onDisk: boolean }> {
  const reads = store.readJournal(runId);
  try {
    const driver = await reads.findDocument({ kind: "agentrun.driver", scope: { kind: "session" }, key: runId } as never, "current", BACKGROUND_CONTEXT);
    const mark = await reads.findDocument({ kind: OWN_FOLDER_KIND, scope: { kind: "session" } } as never, "current", BACKGROUND_CONTEXT);
    const value = mark ? ((await reads.document(mark.id, "current", BACKGROUND_CONTEXT))?.value as { disk?: unknown } | undefined) : undefined;
    return { begun: Boolean(driver), marked: Boolean(mark), onDisk: value?.disk === true };
  } finally {
    await reads.close(BACKGROUND_CONTEXT);
  }
}

/** Marks the run whose journal `harness` writes as working in a folder of its own (`onDisk`: its folder on the run's
 *  Archil disk), in a commit of its own, fenced by the claim as the Harness's every commit is. Before the workflow begins. */
export async function writeOwnFolderMark(harness: Pick<Harness, "commit">, context: Context, where: { readonly onDisk?: true } = {}): Promise<void> {
  await harness.commit(async (tx) => {
    const mark = await tx.doc(OwnFolderDoc);
    mark.own = true;
    if (where.onDisk) mark.disk = true;
  }, context);
}
