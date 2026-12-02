// The processes an agent started, read from Linux's /proc: what ownTools "refused" watches for (recipe.ts). Each task's
// `children` file lists the processes that task forked; their own children are walked in turn. Written for AgentRun.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** One process the agent started (a child, or a child's child): its pid, the file it runs (/proc/<pid>/exe) and its
 *  arguments. A process that ended while it was read is left out. */
export interface OwnProcess {
  readonly pid: number;
  readonly exe: string | undefined;
  readonly argv: readonly string[];
}

/** Whether this host's /proc lists a process's children (Linux with CONFIG_PROC_CHILDREN): only then are an agent's
 *  processes read. */
export function childrenListed(proc = "/proc"): boolean {
  try {
    readFileSync(join(proc, String(process.pid), "task", String(process.pid), "children"), "utf8");
    return true;
  } catch {
    return false;
  }
}

const childrenOf = (proc: string, pid: number): number[] => {
  let tasks: string[];
  try {
    tasks = readdirSync(join(proc, String(pid), "task"));
  } catch {
    return [];
  }
  const out: number[] = [];
  for (const task of tasks) {
    let listed = "";
    try {
      listed = readFileSync(join(proc, String(pid), "task", task, "children"), "utf8");
    } catch {
      continue;
    }
    for (const each of listed.split(/\s+/)) if (/^\d+$/.test(each)) out.push(Number(each));
  }
  return out;
};

/** Every process below `pid` (its children, theirs, and so on; not `pid` itself), at most `cap` of them. */
export function ownProcesses(pid: number, { proc = "/proc", cap = 256 }: { proc?: string; cap?: number } = {}): OwnProcess[] {
  const seen = new Set<number>([pid]);
  const queue = childrenOf(proc, pid);
  const out: OwnProcess[] = [];
  while (queue.length && out.length < cap) {
    const child = queue.shift()!;
    if (seen.has(child)) continue;
    seen.add(child);
    let exe: string | undefined;
    try {
      exe = readlinkSync(join(proc, String(child), "exe"));
    } catch {
      exe = undefined;
    }
    let argv: string[] = [];
    try {
      argv = readFileSync(join(proc, String(child), "cmdline"), "utf8").split("\0").filter((arg, i, all) => i < all.length - 1 || arg !== "");
    } catch {
      continue;
    }
    out.push({ pid: child, exe, argv });
    queue.push(...childrenOf(proc, child));
  }
  return out;
}
