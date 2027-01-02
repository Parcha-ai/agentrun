// The server's pass over the lost computers (lost-computers.ts): each one's end is asked for again. One that answers is
// saved first and then ended, and one whose save fails stands for its save like any other. One whose shared mount is
// gone is ended with no save. A row goes only once its computer is read back as ended, or stands.
import { type ComputerInfo, type ComputerProvider, RUN_LABEL, RUN_SERVER_LABEL } from "@parcha/agentrun-computer";
import type { Store } from "../store/index.js";
import { type Lost, LOST_PREFIX } from "./lost-computers.js";
import { mountRevokesDue } from "./mount-revoke-left.js";
import { foundAgain, releaseMode, withFolderRelease } from "./release-folder.js";

export interface LostSweepDeps {
  readonly store: Pick<Store, "runs" | "settings"> & Partial<Pick<Store, "commands" | "computerIntervals">>;
  /** The provider a row names, made with this server's keys for a computer that mounts a shared disk. */
  readonly providerOf: (id: string, region: string | undefined, shared: true) => Promise<ComputerProvider | undefined>;
  readonly server: () => Promise<string>;
  /** The time limit a save has. */
  readonly saveMs: number;
  readonly log?: (line: string) => void;
}

export async function sweepLostComputers(deps: LostSweepDeps): Promise<void> {
  const { settings, runs } = deps.store;
  for (const { key, value } of await settings.all({ prefix: LOST_PREFIX })) {
    const row = value as Lost;
    try {
      const run = await runs.get(row.runId);
      // A stop at once or a deletion takes the disk user back at once, whether or not the computer answers.
      if (!run || (await releaseMode(deps.store, run)) !== undefined) await mountRevokesDue(settings, row.runId, Date.now());
      const provider = await deps.providerOf(row.provider, undefined, true);
      if (!provider) continue;
      const labels = { [RUN_SERVER_LABEL]: await deps.server(), [RUN_LABEL]: row.runId };
      const there = async (): Promise<ComputerInfo | undefined | "unread"> => {
        const listed = await provider.list(labels, { signal: AbortSignal.timeout(deps.saveMs), starting: true });
        return listed.ok ? listed.value.find((one) => one.ref.id === row.id) : "unread";
      };
      const found = await there();
      if (found === "unread") continue;
      if (found) {
        const watched = withFolderRelease(provider, row.provider, deps.store, { runId: row.runId, startedAt: row.startedAt },
          { mounted: true, deleting: !run || run.purgedAt != null, ...(deps.log ? { log: deps.log } : {}) });
        const ended = await watched.release(found.ref, "delete", { signal: AbortSignal.timeout(deps.saveMs), ...(row.gone ? { withoutSave: true } : {}) });
        // It answered and its save failed: it stands for its save now, and holds up its own run alone.
        const stands = !ended.ok && ended.error.left === true;
        if (!stands && (await there()) !== undefined) continue;
      }
      await foundAgain(settings, key, row.runId, Date.now());
    } catch (error) {
      deps.log?.(`the lost computer of run ${row.runId} could not be asked to end: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
