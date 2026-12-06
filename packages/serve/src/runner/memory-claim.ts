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
 *  their own): a Node with the server's modules loaded, its young generation capped (RUN_SEMI_SPACE_MIB), which a run in
 *  the runner's own process shared with every other.
 *
 *  The rule: the smallest multiple of 8 MiB for which every built-in harness's weight (its runMib plus this) is at least
 *  1.25 times what one more run of it holds under load, the margin the harness table keeps (harness-table.ts) for a run
 *  that grows past the measured one. "Holds under load" is the cgroup's: (the most memory.current with n runs going less
 *  the idle runner's) / n, at the most runs of that harness that all completed when only the cgroup's limit held them.
 *  Measured 2026-12-06 (pi on the faux model, claude-agent and codex on their pinned CLIs against a loopback model; each
 *  run 4 writes and 4 reads over 9 turns, 2 s a turn; a 2 GB, 1 vCPU user scope; runner and runs both capped):
 *    pi            16 runs, 108 MiB a run, x1.25 = 136 (128 + 8): 14 runs in a 2 GB host's 1920 MiB
 *    codex         10 runs, 175 MiB a run, x1.25 = 219 (256 + 8 = 264): 7 runs
 *    claude-agent   8 runs, 224 MiB a run, x1.25 = 280 (288 + 8 = 296): 6 runs
 *  pi binds. codex's and claude-agent's runMib keep the room their table entries measured for a long conversation
 *  (codex's app-server grows by ~80 MiB with a 2.5 MB thread), which a short faux run does not reach. The 85% claim gate
 *  and the 92% run ender (memory-pressure.ts) catch a run that grows past its weight; they are not the plan.
 *  Before the cap this was 96: a run's process's resident set at its first turn (224 MiB) less pi's 128, its RSS counting
 *  node's ~58 MiB of shared text pages again for each run. */
export const RUN_PROCESS_MIB = 8;

/** The runner's memory budget over `store`: `memory` bytes (default the host's, hostMemory) less the server's own, each
 *  waiting run weighed by the harness its launch names (store.runs.launch) on the owner's table of `env` (the runner's run
 *  environment, which names its harness modules), and `processMib` more for a run that is a process of its own
 *  (RUN_PROCESS_MIB; 0 for a runner whose runs share its process). A run whose launch cannot be read weighs a pi run: its
 *  claim fails it at once (dispatch.ts), holding nothing for long. */
export function runnerMemory(store: Pick<Store, "runs">, memory: number = hostMemory(), env: NodeJS.ProcessEnv = {}, processMib = 0): RunnerMemory {
  return {
    budgetMib: runsMemoryMib(memory),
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
