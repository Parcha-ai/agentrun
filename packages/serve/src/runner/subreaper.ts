// A run's process is the subreaper of its own tree (prctl PR_SET_CHILD_SUBREAPER): a process whose parent exits is
// reparented to the run's process, never to init, so the run's processes are found by parent (memory-pressure.ts
// processesOf) though a daemon forked twice, or a tool's shell exited and left its job behind in a group with no leader.
// The kernel keeps it: no process of the run can take itself out of the tree, nor put itself into another run's (an
// env var or a file would be the run's own to write, and every run in process isolation shares the server's uid).
//
// Node can't call prctl, so the run's argv starts under a shim that sets it and execs the run's program in its place
// (the attribute holds across execve): perl's `syscall`, perl-base being in every Debian image (Essential) and on the
// CI and dev machines. Same pid, same process group and session, same file descriptors: nothing of the run changes but
// where its orphans go. An orphan that exits stays a zombie of the run's process until that exits (node waits for its
// own children alone): it holds no memory and is no ProcRow (procRows reads none for it).
import { accessSync, constants } from "node:fs";

/** The perl the shim runs under. */
export const SUBREAPER_PERL = "/usr/bin/perl";

/** prctl's syscall number on each architecture the runner runs on (asm/unistd.h; arm64's is asm-generic's). */
const PRCTL_SYSCALL: Readonly<Record<string, number>> = { x64: 157, arm64: 167 };

/** prctl's option that makes the caller its descendants' subreaper (linux/prctl.h). */
const PR_SET_CHILD_SUBREAPER = 36;

/** The shim: prctl(PR_SET_CHILD_SUBREAPER, 1) by its syscall number (the first argument), then exec of the rest (the
 *  program by its path, its argv[0] as given); either failing ends it before the run starts, in its words. */
const SHIM = `syscall(shift @ARGV, ${PR_SET_CHILD_SUBREAPER}, 1, 0, 0, 0) == 0 or die "agentrun: the run's process could not be made its tree's subreaper: $!\\n"; exec { $ARGV[0] } @ARGV or die "agentrun: could not start the run's process: $!\\n";`;

/** The argv in front of a run's own (process isolation) that makes its process its tree's subreaper; undefined where
 *  there is none to make (not Linux, an architecture with no known prctl number, or no perl here), the run then started
 *  as it is (its orphans init's). */
export function subreaperPrefix({ platform = process.platform, arch = process.arch, perl = SUBREAPER_PERL, runnable = (path: string) => accessSync(path, constants.X_OK) }: { platform?: string; arch?: string; perl?: string; runnable?: (path: string) => void } = {}): string[] | undefined {
  const prctl = PRCTL_SYSCALL[arch];
  if (platform !== "linux" || prctl === undefined) return undefined;
  try {
    runnable(perl);
  } catch {
    return undefined;
  }
  return [perl, "-e", SHIM, String(prctl)];
}
