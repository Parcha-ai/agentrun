// What a runner's memory holds of runs (RunnerOptions.memory): the budget is the host's memory less the server's own
// (host.ts runsMemoryMib, of the container's limit when it has one), and each waiting run weighs what a run of its
// harness reserves (its table entry's runMib: pi 128 MiB, codex 256, claude-agent 288, opencode 704). The count alone
// (--max-runs, by default as many pi runs as fit) would let a 2 GB host take 15 claude-agent runs, about 3.2 GB as
// measured, and the host's OOM kill would take every run on it; by weight it holds 6 and the rest wait queued.
import { DEFAULT_HARNESS, harnessOfBody } from "../harness.js";
import { builtinHarness, ownerHarness } from "../harness-table.js";
import { hostMemory, runsMemoryMib } from "../host.js";
import type { Store } from "../store/store.js";
import type { RunnerMemory } from "./runner.js";

/** What a run launched on `harness` weighs: its entry's run size on the owner's table of `env` (harness-table.ts
 *  ownerHarness: a built-in's, or what a harness module declares; a test's stand-in weighs as the built-in it stands in
 *  for), or a pi run's for a run on no harness of that table (a learning run, whose loop is a pi run's). */
export function claimMibOf(harness: string, env: NodeJS.ProcessEnv = {}): number {
  return (ownerHarness(env, harness) ?? builtinHarness(DEFAULT_HARNESS)!).runMib;
}

/** What a run's own process weighs beside its harness's run (run-child-host.ts: a runner whose runs are each a process of
 *  their own): a Node with the server's modules loaded, which a run in the runner's own process shared with every other.
 *  As measured: a run's process at its first turn, its resident set (224 MiB on the faux model, test/run-isolation.test.mjs
 *  says it) less the harness's own (pi's 128). */
export const RUN_PROCESS_MIB = 96;

/** The setting that says how many run processes a runner whose runs are each a process of their own keeps spawned ahead
 *  of their claims (run-child-host.ts WarmChildren): a whole number from 0 to WARM_CHILDREN_MAX, default 1. */
export const WARM_CHILDREN_ENV = "AGENTRUN_WARM_CHILDREN";
export const WARM_CHILDREN_MAX = 16;

/** The run processes `env` says a runner keeps spawned ahead (WARM_CHILDREN_ENV): 1 when it says none; a value that is
 *  not a whole number from 0 to WARM_CHILDREN_MAX is refused, in words. */
export function warmChildrenOf(env: NodeJS.ProcessEnv): number {
  const said = env[WARM_CHILDREN_ENV];
  if (said === undefined || said === "") return 1;
  if (!/^\d{1,2}$/.test(said) || Number(said) > WARM_CHILDREN_MAX) throw new Error(`${WARM_CHILDREN_ENV}=${said}: say how many run processes this runner keeps ready, a whole number from 0 to ${WARM_CHILDREN_MAX}`);
  return Number(said);
}

/** What a run process waiting for its claim holds, as measured: its resident set once its imports and preloads ended,
 *  245-260 MiB on Node 24 (the server's modules loaded, pi's providers and the codex harness preloaded). Each one a runner
 *  keeps ready comes off its memory budget (runnerMemory). */
export const WARM_CHILD_MIB = 256;

/** The runner's memory budget over `store`: `memory` bytes (default the host's, hostMemory) less the server's own, each
 *  waiting run weighed by the harness its launch names (store.runs.launch) on the owner's table of `env` (the runner's run
 *  environment, which names its harness modules), and `processMib` more for a run that is a process of its own
 *  (RUN_PROCESS_MIB; 0 for a runner whose runs share its process). A run whose launch cannot be read weighs a pi run: its
 *  claim fails it at once (dispatch.ts), holding nothing for long. Where runs are processes of their own, the processes
 *  kept ready for claims (warmChildrenOf `env`, WARM_CHILD_MIB each) come off the budget first. */
export function runnerMemory(store: Pick<Store, "runs">, memory: number = hostMemory(), env: NodeJS.ProcessEnv = {}, processMib = 0): RunnerMemory {
  const warm = processMib > 0 ? warmChildrenOf(env) * WARM_CHILD_MIB : 0;
  return {
    budgetMib: Math.max(0, runsMemoryMib(memory) - warm),
    weigh: async (runIds) =>
      new Map(
        await Promise.all(
          runIds.map(async (runId): Promise<[string, number]> => {
            const harness = await store.runs.launch(runId).then(
              (row) => harnessOfBody((row.body ?? {}) as { harness?: string }),
              () => DEFAULT_HARNESS,
            );
            // A learning run stays in the runner's process (run-child-host.ts childLoops): no process of its own.
            return [runId, claimMibOf(harness, env) + (harness === "learning" ? 0 : processMib)];
          }),
        ),
      ),
  };
}
