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

/** The most a run's process's young generation holds, in MiB per semi-space (V8's --max-semi-space-size, run-child-host.ts
 *  childArgv). V8 sizes it from the heap limit, 32 MiB a semi-space on a 2 GB host, and grows it to that while the process
 *  loads its modules, then keeps it: about 58 MiB of a pi run's 150 MiB of private memory at its first turn, empty between
 *  collections. At 4 MiB that is about 55 MiB less, its start about the same, a light step's cpu the same and a step that
 *  allocates a lot (16 KiB of streamed text) about 11% more (measured on the faux model in a 2 GB, 1 vCPU scope).
 *  AGENTRUN_RUN_SEMI_SPACE_MIB on the runner (a whole number, 1 to 64) sets another size. */
export const RUN_SEMI_SPACE_MIB = 4;
export const RUN_SEMI_SPACE_ENV = "AGENTRUN_RUN_SEMI_SPACE_MIB";

/** The semi-space size `env` names (RUN_SEMI_SPACE_ENV), else RUN_SEMI_SPACE_MIB: a value that is not a whole number from 1
 *  to 64 is not read. */
export function runSemiSpaceMib(env: NodeJS.ProcessEnv = process.env): number {
  const given = env[RUN_SEMI_SPACE_ENV]?.trim();
  return given && /^\d+$/.test(given) && Number(given) >= 1 && Number(given) <= 64 ? Number(given) : RUN_SEMI_SPACE_MIB;
}

/** What a run's own process weighs under `env`'s young generation (runSemiSpaceMib): RUN_PROCESS_MIB, measured at
 *  RUN_SEMI_SPACE_MIB, and two semi-spaces' more for each MiB of a larger one (a young generation holds two: at V8's own
 *  32 on a 2 GB host it committed ~60 MiB, at 4 MiB 8). A smaller one weighs the same: nothing measured it lighter. */
export const runProcessMib = (env: NodeJS.ProcessEnv = process.env): number => RUN_PROCESS_MIB + 2 * Math.max(0, runSemiSpaceMib(env) - RUN_SEMI_SPACE_MIB);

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
