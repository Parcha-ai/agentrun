// Whom the kernel's OOM kill takes when a runner's container runs out of memory: a run, never the runner. The kernel
// takes the process with the highest badness, its memory plus its oom_score_adj in thousandths of the memory it may use
// (proc(5)), one process at a time. A runner holds more than any one process of its runs (its store, its channels, every
// run's journal), so with equal scores it was the one taken, and every run it held ended with it. So each run's process
// raises its own score above the runner's as it starts (RUN_OOM_SCORE_ENV, written by the runner at its spawn where it can
// and by the run's process at its first line, run-child.ts), and every process it starts (its harness's CLI, the tools
// that CLI runs, a jailed script) inherits it. Raising a score needs no privilege. Lowering one below the score its
// process was started with needs CAP_SYS_RESOURCE, which no run holds: a run can take its own back down to the runner's,
// never under it. Two limits: a process that starts non-dumpable (a program its user can't read, as the image's node is)
// has root's /proc files, so neither it nor its runner can write its score, and the runner says so once
// (run-child-host.ts checkOomScore); and a container whose OOM kill takes every process at once (memory.oom.group 1)
// heeds no score. There the runner's end at 92% of the limit (memory-pressure.ts) is what keeps it.
import { readFileSync, writeFileSync } from "node:fs";

/** How much higher than its runner's a run's processes score (oom_score_adj, -1000..1000): half the container's memory
 *  in the kernel's sum, so a run's process of any size is taken before the runner. */
export const RUN_OOM_SCORE_RAISE = 500;

/** The highest oom_score_adj there is. */
export const OOM_SCORE_MAX = 1000;

/** The variable the runner hands each run's process: the oom_score_adj it raises itself to as it starts. */
export const RUN_OOM_SCORE_ENV = "AGENTRUN_RUN_OOM_SCORE_ADJ";

/** Process `pid`'s oom_score_adj ("self": this process's), or undefined where there is none to read (not Linux, gone). */
export function oomScoreOf(pid: number | "self" = "self", read: (path: string) => string = (path) => readFileSync(path, "utf8")): number | undefined {
  try {
    const value = Number(read(`/proc/${pid}/oom_score_adj`).trim());
    return Number.isInteger(value) && value >= -OOM_SCORE_MAX && value <= OOM_SCORE_MAX ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The score a run's processes take beside a runner scoring `runner`: RUN_OOM_SCORE_RAISE more, at most OOM_SCORE_MAX. */
export const runOomScore = (runner: number): number => Math.min(OOM_SCORE_MAX, runner + RUN_OOM_SCORE_RAISE);

/** Raises process `pid` ("self": this process) to `score` when it scores less: true once it scores at least that. A score
 *  already as high is left alone (a run never lowers its own); a write the kernel refuses (another uid's process, one
 *  that exec'd a program with file capabilities) is false, never thrown. */
export function raiseOomScore(score: number, pid: number | "self" = "self", { read, write }: { read?: (path: string) => string; write?: (path: string, text: string) => void } = {}): boolean {
  const now = oomScoreOf(pid, read);
  if (now === undefined) return false;
  if (now >= score) return true;
  try {
    (write ?? ((path, text) => writeFileSync(path, text)))(`/proc/${pid}/oom_score_adj`, String(score));
    return true;
  } catch {
    return false;
  }
}

/** The score `env` (a run's process's environment) asks for (RUN_OOM_SCORE_ENV), or undefined for none or one out of range. */
export function askedOomScore(env: NodeJS.ProcessEnv): number | undefined {
  const text = env[RUN_OOM_SCORE_ENV];
  if (text === undefined || !/^-?\d+$/.test(text)) return undefined;
  const value = Number(text);
  return value >= -OOM_SCORE_MAX && value <= OOM_SCORE_MAX ? value : undefined;
}
