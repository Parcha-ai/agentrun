// The server's pass over the lost computers (lost-computers.ts): each one's end is asked for again. One that answers is
// saved first and then ended, and one whose save fails stands for its save like any other. One whose shared mount is
// gone is ended with no save. A row goes once its computer is read back as ended, or stands; and where this server
// has not been able to make its provider for UNMADE_GIVE_UP_MS, once the run's disk users are read back as gone.
// Every time here is the store's clock's, never this process's.
import { type ComputerInfo, type ComputerProvider, RUN_LABEL, RUN_SERVER_LABEL } from "@parcha/agentrun-computer";
import { lostNote } from "../runner/final-sync.js";
import { runDiskKept } from "../archil-settings.js";
import { readLaunchBody } from "../run-launch.js";
import { type Store, StoreLaunchMissing } from "../store/index.js";
import { type Lost, LOST_PREFIX } from "./lost-computers.js";
import { mountRevokesDue } from "./mount-revoke-left.js";
import { foundAgain, releaseMode, withFolderRelease } from "./release-folder.js";

/** How long this server may be unable to make a lost computer's provider before it takes the run's disk users away. */
export const UNMADE_GIVE_UP_MS = 3_600_000;

export interface LostSweepDeps {
  readonly store: Pick<Store, "runs" | "settings" | "sealedKeys"> & Partial<Pick<Store, "commands" | "computerIntervals">>;
  /** Takes away run `runId`'s users of `disk` up to claim epoch `epoch`, and reads back that they are gone. */
  readonly takeUsers: (runId: string, left: { readonly epoch: number; readonly disk: string; readonly region?: string }) => Promise<void>;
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
      const skew = await deps.store.sealedKeys.clock() - Date.now(), now = () => Date.now() + skew;
      const run = await runs.get(row.runId);
      // A stop at once or a deletion takes the disk user back at once, whether or not the computer answers.
      if (!run || (await releaseMode(deps.store, run)) !== undefined) await mountRevokesDue(settings, row.runId, now());
      const provider = await deps.providerOf(row.provider, undefined, true).catch(() => undefined);
      if (!provider) {
        await unmade(deps, key, row, now());
        continue;
      }
      // Made again within the hour: the usual way holds, and a later failure has an hour of its own.
      const { unmadeSince, ...made } = row;
      if (unmadeSince !== undefined) await settings.replaceIf(key, row, made);
      const labels = { [RUN_SERVER_LABEL]: await deps.server(), [RUN_LABEL]: row.runId };
      const there = async (): Promise<ComputerInfo | undefined | "unread"> => {
        const listed = await provider.list(labels, { signal: AbortSignal.timeout(deps.saveMs), starting: true });
        return listed.ok ? listed.value.find((one) => one.ref.id === row.id) : "unread";
      };
      const found = await there();
      if (found === "unread") continue;
      if (found) {
        const watched = withFolderRelease(provider, row.provider, deps.store, { runId: row.runId, startedAt: row.startedAt },
          { mounted: true, now, deleting: !run || run.purgedAt != null, ...(deps.log ? { log: deps.log } : {}) });
        const ended = await watched.release(found.ref, "delete", { signal: AbortSignal.timeout(deps.saveMs), ...(row.gone ? { withoutSave: true } : {}) });
        // It answered and its save failed: it stands for its save now, and holds up its own run alone.
        const stands = !ended.ok && ended.error.left === true;
        if (!stands && (await there()) !== undefined) continue;
      }
      await foundAgain(settings, key, row.runId, now());
    } catch (error) {
      deps.log?.(`the lost computer of run ${row.runId} could not be asked to end: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** One look at a lost computer whose provider this server can't make. It may still write while its disk user stands, and
 *  that user's time being over is not known to have ended it: the row stays until the users are read back as gone. */
async function unmade(deps: LostSweepDeps, key: string, row: Lost, now: number): Promise<void> {
  const { settings, runs } = deps.store;
  if (row.unmadeSince === undefined) {
    deps.log?.(`the lost computer of run ${row.runId} can't be asked to end: this server can't make its provider ${row.provider}; after an hour of that, the run's disk users are taken away`);
    await settings.replaceIf(key, row, { ...row, unmadeSince: now });
    return;
  }
  if (now - row.unmadeSince < UNMADE_GIVE_UP_MS) return;
  const launch = await runs.launch(row.runId).then(({ body }) => readLaunchBody(body), (error) => (error instanceof StoreLaunchMissing ? undefined : Promise.reject(error)));
  const disk = await runDiskKept(deps.store, row.runId, launch);
  if (!disk) throw new Error("no disk is on record for the run");
  await deps.takeUsers(row.runId, { epoch: row.epoch, disk: disk.diskId, ...(disk.region ? { region: disk.region } : {}) });
  // The run says that files may be missing before the row goes: one it can't take yet is written at a later look.
  const run = await runs.get(row.runId);
  if (run && run.purgedAt == null) {
    const held = run.runner != null;
    const note = { ...lostNote({ code: "unreachable" }, row.provider, 0, String, row.id), at: now };
    if (!await runs.releaseNote({ runId: row.runId, epoch: held ? run.epoch : run.epoch - 1 }, note, held)) return;
  }
  await foundAgain(settings, key, row.runId, now);
}
