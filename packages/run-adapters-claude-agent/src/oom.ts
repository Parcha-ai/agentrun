// Whether the kernel's OOM kill ended the CLI. Written for AgentRun.
//
// A runner's run processes score above it for the kernel's OOM kill (packages/serve/src/runner/oom-score.ts), and the
// CLI inherits its run's score, so where a container runs out of memory the kernel may take a run's CLI while the run's own process
// lives on. A CLI that exits mid-turn is restarted from the log (harness.ts cliExited), which would bring its memory
// back while the container is still short. One the kernel's OOM kill ended is not: its turn fails in those words. The
// kernel tells no process which process it killed, so it is read from two facts: the CLI died of SIGKILL that the drive
// didn't send, and its cgroup's count of OOM kills (memory.events oom_kill, cgroup v2) rose while it ran.
import { readFileSync } from 'node:fs';

/** Where the cgroup v2 hierarchy is mounted. */
const CGROUP_ROOT = '/sys/fs/cgroup';

/** The failure a CLI the OOM kill ended gives its turn (not restarted). */
export const CLI_OOM_KILLED = "claude was ended by the kernel's OOM kill: the machine it runs on ran out of memory, so it is not restarted in this turn";

/**
 * The OOM kills counted for this process's cgroup (cgroup v2 memory.events oom_kill, which counts its descendants'),
 * or undefined where there is none to read (cgroup v1, not Linux).
 */
export function cgroupOomKills(read: (path: string) => string = (path) => readFileSync(path, 'utf8'), membership: () => string = () => readFileSync('/proc/self/cgroup', 'utf8')): number | undefined {
  try {
    const path = /^0::(\/.*)$/m.exec(membership())?.[1];
    if (path === undefined) return undefined;
    const kills = /^oom_kill (\d+)$/m.exec(read(`${CGROUP_ROOT}${path === '/' ? '' : path}/memory.events`))?.[1];
    return kills === undefined ? undefined : Number(kills);
  } catch {
    return undefined;
  }
}

/**
 * Whether a CLI's exit was the kernel's OOM kill: it died of SIGKILL, the drive didn't stop it (`stopped`: its signal,
 * or the machine's link lost, both of which kill it with SIGKILL), and the cgroup's OOM kills rose from `before` (read at
 * its spawn) to `after`. Unknown counts are no.
 */
export function oomKilledCli({ signal, stopped, before, after }: { signal: string | null | undefined; stopped: boolean; before: number | undefined; after: number | undefined }): boolean {
  return signal === 'SIGKILL' && !stopped && before !== undefined && after !== undefined && after > before;
}
