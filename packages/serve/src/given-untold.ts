// What stays with a run (a place, a contact, free times) is asked for in a word that says so where the run's files outlast it,
// as its launch tells. A run can get its disk after its start all the same: the server's disks were set up since, or its
// runner knows of them and the server does not. It is then asked for nothing that stays without that word, and one that was
// already given something so is put on no disk.
import { loadArchilSettings, runDiskKept } from "./archil-settings.js";
import { givesWhatStays, stays } from "./device-kinds/index.js";
import { teamOf } from "./given-place.js";
import type { RunLaunch } from "./run-launch.js";
import type { Store } from "./store/index.js";
import type { Workers } from "./team-workers.js";

/** Run `runId`'s launch as its questions are read and asked by now: on a disk since, without what its start did not know
 *  it had to say. `env`: the environment that names the disks, the server's or its runner's. */
export async function launchNow<L extends Pick<RunLaunch, "deviceAnswers" | "archilDisk" | "hold">>(store: Pick<Store, "settings">, runId: string, launch: L, env: NodeJS.ProcessEnv): Promise<L> {
  // A computer held with no agent keeps no folder of a run.
  if (!launch.deviceAnswers?.some(stays) || launch.hold?.agent === false) return launch;
  const onDisk = launch.archilDisk !== undefined || (await loadArchilSettings(store, env)) !== undefined || (await runDiskKept(store, runId)) !== undefined;
  return onDisk ? { ...launch, deviceAnswers: launch.deviceAnswers.filter((offer) => !stays(offer)) } : launch;
}

/** Whether run `runId` or one of its team was given something that stays with it by a person who was not told of files. */
export async function givenUntold(store: Workers, runId: string): Promise<boolean> {
  for await (const id of teamOf(store, runId)) {
    for (const { body } of await store.commands(id, 0)) {
      const answers = (body as { answers?: unknown } | null | undefined)?.answers;
      if (Array.isArray(answers) && answers.some((one) => one?.told === undefined && givesWhatStays([one]) !== undefined)) return true;
    }
  }
  return false;
}
