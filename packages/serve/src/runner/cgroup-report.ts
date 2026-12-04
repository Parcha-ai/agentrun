// What the runner's own cgroup lets it do, said once at its start: whether each run could have a cgroup of its own (its
// memory read and capped per run, its processes ended at once by cgroup.kill). That takes cgroup v2, the runner's
// cgroup writable (a child made in it), its cgroup.subtree_control writable (the memory controller handed down) and the
// memory controller there. A container runtime that mounts /sys/fs/cgroup read-only, as unprivileged Kubernetes
// containers have it, allows none of it. Read only: nothing is made, written or moved, and a fact that cannot be read
// is said as false.
import { accessSync, constants, readFileSync } from "node:fs";
import { CGROUP_ROOT, cgroupDirs, cgroupPaths, SELF_CGROUP } from "./memory-pressure.js";

/** The runner's cgroup, as its start reads it. `delegable`: each run could have a cgroup of its own below the runner's. */
export interface CgroupReport {
  readonly version: "v2" | "v1" | "none";
  /** The runner's own cgroup directory under the mount ("/" for the mount itself, a cgroup namespace's root). */
  readonly dir: string;
  readonly writable: boolean;
  readonly subtreeControl: boolean;
  readonly controllers: readonly string[];
  readonly delegable: boolean;
}

/** The report under the mount `root`, from `membership` (/proc/self/cgroup). `writable` asks access(2) with W_OK, never a
 *  write: a read-only mount answers EROFS, a directory of another user EACCES. */
export function cgroupReport(
  root: string = CGROUP_ROOT,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
  writable: (path: string) => boolean = (path) => {
    try {
      accessSync(path, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  },
  membership: () => string = () => readFileSync(SELF_CGROUP, "utf8"),
): CgroupReport {
  let paths: { v2?: string; v1?: string } = {};
  try {
    paths = cgroupPaths(membership());
  } catch {
    // No membership to read: no cgroup said.
  }
  const of = (path: string): string | undefined => {
    try {
      return read(path);
    } catch {
      return undefined;
    }
  };
  const below = cgroupDirs(paths.v2)[0] ?? "";
  const at = `${root}${below}`;
  const controllers = paths.v2 === undefined ? undefined : of(`${at}/cgroup.controllers`);
  if (controllers === undefined) {
    const version = paths.v1 !== undefined ? "v1" : "none";
    return { version, dir: cgroupDirs(paths.v1)[0] || "/", writable: false, subtreeControl: false, controllers: [], delegable: false };
  }
  const list = controllers.split(/\s+/).filter(Boolean);
  const dirWritable = writable(at);
  const subtreeControl = writable(`${at}/cgroup.subtree_control`);
  return { version: "v2", dir: below || "/", writable: dirWritable, subtreeControl, controllers: list, delegable: dirWritable && subtreeControl && list.includes("memory") };
}

/** The report's fields for its log line (`event=runner_cgroup`). */
export const cgroupFields = (report: CgroupReport): Record<string, string> => ({
  version: report.version,
  dir: report.dir,
  writable: String(report.writable),
  subtree_control: String(report.subtreeControl),
  controllers: report.controllers.join(",") || "none",
  delegable: String(report.delegable),
});
