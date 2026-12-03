// The processes an agent started, read from Linux's /proc: what ownTools "refused" watches for (recipe.ts). Each task's
// `children` file lists the processes that task forked; their own children are walked in turn. Written for AgentRun.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** One process the agent started (a child, or a child's child): its pid, its parent's, the file it runs
 *  (/proc/<pid>/exe), its arguments, and whether it is still a copy of its parent (`forked`). A process that ended
 *  while it was read is left out. */
export interface OwnProcess {
  readonly pid: number;
  readonly parent: number;
  readonly exe: string | undefined;
  readonly argv: readonly string[];
  /** Forked and not yet run a program of its own (the kernel's PF_FORKNOEXEC): its exe and arguments are still its
   *  parent's, so they say nothing about what it will run. Optional: a process read without it is taken as run. */
  readonly forked?: boolean;
}

/** The kernel's per-task flag for a process forked that has not yet exec'd (include/linux/sched.h): set by fork, cleared
 *  by exec. Field 9 of /proc/<pid>/stat. */
const PF_FORKNOEXEC = 0x40;

/** Whether `pid` is forked and not yet exec'd, from its /proc stat flags; false when they cannot be read. */
const forkedOf = (proc: string, pid: number): boolean => {
  let stat: string;
  try {
    stat = readFileSync(join(proc, String(pid), "stat"), "utf8");
  } catch {
    return false;
  }
  // The name (field 2) is in parentheses and may hold spaces or parentheses: the fields after the last ")" are 3 on.
  const flags = Number(stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/)[6]);
  return Number.isInteger(flags) && (flags & PF_FORKNOEXEC) !== 0;
};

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
    out.push({ pid: child, parent, exe, argv, forked: forkedOf(proc, child) });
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

/** The most arguments an interpreter puts before a script's path in its process's arguments: `node` for a script run
 *  by its `#!` line, and `/usr/bin/env node` while env has not yet run it. */
export const INTERPRETER_ARGS = 2;

/** The launch's way down to the agent's own process: `root` (the process spawned), then each launch layer the adapter
 *  itself started it through, by their exact arguments (`layers`: the confinement's command, the parent watch's), then
 *  the agent, whose arguments are `agent` (its command and arguments), with at most INTERPRETER_ARGS before them. A
 *  layer that execs in place (setpriv) leaves no process of its own; one that forks (the parent-watch shim, a
 *  confinement that forks) is a process on the way. The walk goes only through a layer: a process it cannot name (a
 *  launcher that runs another program) ends it with no agent found, so a process the agent started, whatever its
 *  arguments, is never taken for the agent. Undefined until the agent is found (its launch still starting, or a command
 *  that runs another program). */
export function agentWay(root: number, rootArgv: readonly string[], below: readonly OwnProcess[], layers: readonly (readonly string[])[], agent: readonly string[]): ReadonlySet<number> | undefined {
  const isLayer = (argv: readonly string[]) => layers.some((layer) => layer.length === argv.length && layer.every((arg, i) => arg === argv[i]));
  const isAgent = (argv: readonly string[]) => {
    const before = argv.length - agent.length;
    return before >= 0 && before <= INTERPRETER_ARGS && agent.every((arg, i) => arg === argv[before + i]);
  };
  const children = new Map<number, OwnProcess[]>();
  for (const p of below) children.set(p.parent, [...(children.get(p.parent) ?? []), p]);
  const way = new Set<number>();
  let at: { pid: number; argv: readonly string[] } | undefined = { pid: root, argv: rootArgv };
  for (let depth = 0; at && depth <= layers.length; depth += 1) {
    way.add(at.pid);
    if (!isLayer(at.argv)) return isAgent(at.argv) ? way : undefined;
    at = (children.get(at.pid) ?? []).find((child) => isLayer(child.argv) || isAgent(child.argv));
  }
  return undefined;
}

/** The first process below the launch that is neither on the way down to the agent (agentWay: the launch's own layers
 *  and the agent) nor `allowed` (our MCP bridge, for a recipe on MCP over stdio): one the agent started. A layer of the
 *  launch that forks is on the way, and never a stray; anything else below is, whatever it runs.
 *  A process forked that has not yet exec'd is judged once it has: until then it shows its parent's file and arguments,
 *  so our bridge, read between its fork and its exec, would show the agent's. It runs only its parent's code meanwhile,
 *  and whatever it execs, or starts, is read on a later look. */
export function strayOf(below: readonly OwnProcess[], way: ReadonlySet<number>, allowed: (p: OwnProcess) => boolean): OwnProcess | undefined {
  return below.find((p) => !way.has(p.pid) && !p.forked && !allowed(p));
}
