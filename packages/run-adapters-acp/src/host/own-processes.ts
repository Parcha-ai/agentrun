// The processes an agent started, read from Linux's /proc: what ownTools "refused" watches for (recipe.ts). Each task's
// `children` file lists the processes that task forked; their own children are walked in turn. Written for AgentRun.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** One process the agent started (a child, or a child's child): its pid, its parent's, the file it runs
 *  (/proc/<pid>/exe) and its arguments. A process that ended while it was read is left out. */
export interface OwnProcess {
  readonly pid: number;
  readonly parent: number;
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
  const queue: [number, number][] = childrenOf(proc, pid).map((child) => [child, pid]);
  const out: OwnProcess[] = [];
  while (queue.length && out.length < cap) {
    const [child, parent] = queue.shift()!;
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
    out.push({ pid: child, parent, exe, argv });
    queue.push(...childrenOf(proc, child).map((grandchild): [number, number] => [grandchild, child]));
  }
  return out;
}

/** The arguments a process was started with, read from /proc (`[]` when it has ended or cannot be read). */
export function argvOf(pid: number, proc = "/proc"): string[] {
  try {
    return readFileSync(join(proc, String(pid), "cmdline"), "utf8").split("\0").filter((arg, i, all) => i < all.length - 1 || arg !== "");
  } catch {
    return [];
  }
}

/** Of the processes below a launch (`root`, the process spawned, and `below`, ownProcesses(root)), those the agent
 *  started: every one below the agent's own process, and any beside the launch's way down to it. The agent's process is
 *  the first, root first and then breadth first, whose arguments are `agent` exactly (its command and arguments): a
 *  launcher that execs in place (setpriv) leaves root the agent, one that forks it (the parent-watch shim, a
 *  confinement that forks) leaves the agent its child. Undefined while no process is the agent yet (a launch still
 *  starting): nothing can be told apart. */
export function strayProcesses(rootArgv: readonly string[], root: number, below: readonly OwnProcess[], agent: readonly string[]): OwnProcess[] | undefined {
  const same = (argv: readonly string[]) => argv.length === agent.length && argv.every((arg, i) => arg === agent[i]);
  if (same(rootArgv)) return [...below];
  const found = below.find((p) => same(p.argv));
  if (!found) return undefined;
  // The launch's way down: the agent and each process above it, up to root.
  const parents = new Map(below.map((p) => [p.pid, p.parent]));
  const way = new Set<number>([root]);
  for (let at: number | undefined = found.pid; at !== undefined && !way.has(at); at = parents.get(at)) way.add(at);
  return below.filter((p) => !way.has(p.pid));
}
