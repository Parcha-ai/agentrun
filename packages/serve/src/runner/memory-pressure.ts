// What a runner's container holds of its memory limit, and the claim pause that keeps a claim from taking it to its OOM
// kill. A runner budgets its claims by what each run's harness reserves (memory-claim.ts), but runs grow past that, and the
// container's OOM kill ends every run on it at once. So the runner reads what its container holds, as the kernel reads it
// for the OOM kill: its cgroup's usage less the page cache it can drop (inactive files), of its cgroup's limit. That is on
// its gauge line (runner-metrics.ts gaugeLine: mem_mib, mem_limit_mib, mem_pct), and from MEMORY_REFUSE_PCT of the limit
// the runner claims nothing until it is below MEMORY_RECLAIM_PCT: the runs it holds keep running, and the runs waiting wait
// for a runner with room. It is a pause, not a refusal (runner.ts claimPause): nothing goes on the runner's presence row,
// so the server never fails the runs queued or refuses a launch for it.
import { readFileSync } from "node:fs";

/** A container's memory as its OOM kill reads it: what it holds (usage less inactive page cache) and its limit, bytes. */
export interface ContainerMemory {
  readonly usedBytes: number;
  readonly limitBytes: number;
}

/** Where the cgroup filesystem is mounted: the container's own cgroup under a cgroup namespace of its own, else the host's
 *  hierarchy, the process's cgroup below it (cgroupDirs). */
export const CGROUP_ROOT = "/sys/fs/cgroup";

/** Which cgroups this process is in (cgroups(7)): one line per hierarchy, `id:controllers:path`. */
export const SELF_CGROUP = "/proc/self/cgroup";

/** A cgroup v1 limit at or past this is no limit: the kernel's "unlimited" is the largest page-aligned 64-bit value. */
const V1_UNLIMITED = 2 ** 60;

/** From this share of its limit, in percent, a runner claims nothing (memoryGate). */
export const MEMORY_REFUSE_PCT = 85;

/** A runner that stopped claiming at MEMORY_REFUSE_PCT claims again only below this share of its limit, in percent: a
 *  runner near the line says one change, not one each poll. */
export const MEMORY_RECLAIM_PCT = 80;

/** A runner's words while its memory gate refuses (memoryGate). The same words for as long as it refuses, so the runner
 *  says the change once (runner.ts gateOpen): the figures are on its gauge line. */
export const MEMORY_HIGH = `this runner's container holds ${MEMORY_REFUSE_PCT}% or more of its memory limit, so it claims no run until it holds less than ${MEMORY_RECLAIM_PCT}%: a run claimed now could take the container to its OOM kill, and every run on it with it. The runs it holds keep running; the runs waiting stay queued for a runner with room.`;

const bytesOf = (text: string): number | undefined => {
  const value = text.trim();
  return /^\d+$/.test(value) ? Number(value) : undefined;
};

/** `key`'s figure in a cgroup memory.stat, or 0 when it has none. */
const statOf = (stat: string, key: string): number => {
  const line = stat.split("\n").find((row) => row.startsWith(`${key} `));
  return (line && bytesOf(line.slice(key.length + 1))) || 0;
};

const held = (usage: number, inactive: number, limit: number): ContainerMemory => ({ usedBytes: Math.max(0, usage - inactive), limitBytes: limit });

/** The directories to read a cgroup's memory in, under the mount: the process's own cgroup (`path`, its line of
 *  /proc/self/cgroup), then each of its parents up to the mount. Under a cgroup namespace of its own the path is "/", the
 *  mount alone; under the host's (Docker's --cgroupns=host), the limit is the container's cgroup's, or a parent's (a
 *  Kubernetes pod's). A path that is not one under the mount (unknown, or "/.." outside a namespace's root) is the mount. */
export function cgroupDirs(path: string | undefined): string[] {
  const parts = path?.startsWith("/") ? path.split("/").filter(Boolean) : [];
  if (parts.includes("..") || parts.includes(".")) return [""];
  return parts.map((_, end) => parts.slice(0, parts.length - end).map((part) => `/${part}`).join("")).concat("");
}

/** This process's cgroup paths from `membership` (its /proc/self/cgroup): the unified one (`0::path`) and cgroup v1's
 *  memory controller's. */
const cgroupPaths = (membership: string): { v2?: string; v1?: string } => {
  const paths: { v2?: string; v1?: string } = {};
  for (const line of membership.split("\n")) {
    const [id, controllers, ...rest] = line.split(":");
    const path = rest.join(":");
    if (id === "0" && controllers === "") paths.v2 = path;
    else if (controllers?.split(",").includes("memory")) paths.v1 = path;
  }
  return paths;
};

/** The fullest of `levels`, by the share of its limit it holds: undefined when there are none. */
const fullest = (levels: readonly ContainerMemory[]): ContainerMemory | undefined =>
  levels.reduce<ContainerMemory | undefined>((most, level) => (most === undefined || level.usedBytes * most.limitBytes > most.usedBytes * level.limitBytes ? level : most), undefined);

/** The container's memory under the cgroup mount `root` (cgroup v2, else v1), or undefined when it has no limit or none
 *  can be read. Read in the process's own cgroup (`membership`, its /proc/self/cgroup) and each parent up to the mount
 *  (cgroupDirs): of every level with a limit, the fullest, since the OOM kill comes at whichever limit is reached first (a
 *  container well under its own limit can fill a pod's). v2: memory.current less memory.stat's inactive_file, of
 *  memory.max ("max": none). v1: memory/memory.usage_in_bytes less memory.stat's total_inactive_file, of
 *  memory/memory.limit_in_bytes. */
export function containerMemory(root: string = CGROUP_ROOT, read: (path: string) => string = (path) => readFileSync(path, "utf8"), membership: () => string = () => readFileSync(SELF_CGROUP, "utf8")): ContainerMemory | undefined {
  const of = (name: string): string | undefined => {
    try {
      return read(`${root}${name}`);
    } catch {
      return undefined;
    }
  };
  let paths: { v2?: string; v1?: string } = {};
  try {
    paths = cgroupPaths(membership());
  } catch {
    // No membership to read: the mount alone.
  }
  let unified = false;
  const v2: ContainerMemory[] = [];
  for (const dir of cgroupDirs(paths.v2)) {
    const max = of(`${dir}/memory.max`);
    if (max === undefined) continue;
    unified = true;
    const limit = bytesOf(max);
    const usage = bytesOf(of(`${dir}/memory.current`) ?? "");
    if (limit === undefined || limit <= 0 || usage === undefined) continue;
    v2.push(held(usage, statOf(of(`${dir}/memory.stat`) ?? "", "inactive_file"), limit));
  }
  if (unified) return fullest(v2);
  const v1: ContainerMemory[] = [];
  for (const dir of cgroupDirs(paths.v1)) {
    const limit = bytesOf(of(`/memory${dir}/memory.limit_in_bytes`) ?? "");
    const usage = bytesOf(of(`/memory${dir}/memory.usage_in_bytes`) ?? "");
    if (limit === undefined || limit <= 0 || limit >= V1_UNLIMITED || usage === undefined) continue;
    v1.push(held(usage, statOf(of(`/memory${dir}/memory.stat`) ?? "", "total_inactive_file"), limit));
  }
  return fullest(v1);
}

/** What `memory` holds of its limit, in percent. */
export const memoryPct = (memory: ContainerMemory): number => (100 * memory.usedBytes) / memory.limitBytes;

/** The runner's memory gate (runner.ts claimPause): MEMORY_HIGH from MEMORY_REFUSE_PCT of the container's limit until it is
 *  below MEMORY_RECLAIM_PCT, read at each poll (three small files). A container whose memory cannot be read is never refused
 *  here. */
export function memoryGate(read: () => ContainerMemory | undefined = containerMemory): (fresh: boolean) => Promise<string | undefined> {
  let refusing = false;
  return async () => {
    let memory: ContainerMemory | undefined;
    try {
      memory = read();
    } catch {
      memory = undefined;
    }
    if (memory === undefined) {
      refusing = false;
      return undefined;
    }
    const pct = memoryPct(memory);
    refusing = refusing ? pct >= MEMORY_RECLAIM_PCT : pct >= MEMORY_REFUSE_PCT;
    return refusing ? MEMORY_HIGH : undefined;
  };
}
