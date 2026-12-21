// The processes an agent started, read from Linux's /proc: what ownTools "refused" watches for (recipe.ts). Each task's
// `children` file lists the processes that task forked; their own children are walked in turn. Written for AgentRun.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/** One process the agent started (a child, or a child's child): its pid, its parent's, the file it runs
 *  (/proc/<pid>/exe), its arguments, and whether what it runs cannot be read yet (`pending`). A process that ended
 *  while it was read is left out. */
export interface OwnProcess {
  readonly pid: number;
  readonly parent: number;
  readonly exe: string | undefined;
  readonly argv: readonly string[];
  /** What it runs cannot be read yet: forked and not yet exec'd (the kernel's PF_FORKNOEXEC), so its exe and arguments
   *  are still its parent's, or in its exec with no arguments set yet. Optional: a process read without it is taken
   *  as read. */
  readonly pending?: boolean;
  /** How long ago it started, in ms (/proc/<pid>/stat's start time against /proc/uptime); undefined when unreadable. */
  readonly ageMs?: number;
  /** Its process group (/proc/<pid>/stat's field 5): its own pid when it leads one (setsid, setpgid). */
  readonly group?: number;
  /** When it started, in clock ticks since boot (field 22): with its pid, which process this is. */
  readonly start?: number;
}

/** The kernel's per-task flag for a process forked that has not yet exec'd (include/linux/sched.h): set by fork, cleared
 *  by exec. Field 9 of /proc/<pid>/stat. */
const PF_FORKNOEXEC = 0x40;
/** The unit of /proc/<pid>/stat's start time (field 22): USER_HZ, 100 on Linux, fixed for userspace. */
const USER_HZ = 100;
/** How long a process whose program cannot be read yet (pending) is let be: a fork reaches its exec in far less, even on
 *  a loaded host. One still pending after this is judged as it reads (strayOf), so a forked copy of the agent that never
 *  execs, and works on its own, is found. */
export const EXEC_GRACE_MS = 1_000;

/** /proc/<pid>/stat's flags, process group and start time; undefined when it cannot be read. */
const statOf = (read: (path: string) => string, proc: string, pid: number): { forked: boolean; group: number; start: number } | undefined => {
  let stat: string;
  try {
    stat = read(join(proc, String(pid), "stat"));
  } catch {
    return undefined;
  }
  // The name (field 2) is in parentheses and may hold spaces or parentheses: the fields after the last ")" are 3 on.
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  const flags = Number(fields[6]);
  return { forked: Number.isInteger(flags) && (flags & PF_FORKNOEXEC) !== 0, group: Number(fields[2]), start: Number(fields[19]) };
};

const uptimeMs = (read: (path: string) => string, proc: string): number | undefined => {
  try {
    const seconds = Number(read(join(proc, "uptime")).split(/\s+/)[0]);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  } catch {
    return undefined;
  }
};

const readText = (path: string) => readFileSync(path, "utf8");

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
export function ownProcesses(pid: number, { proc = "/proc", cap = 256, read = readText }: { proc?: string; cap?: number; read?: (path: string) => string } = {}): OwnProcess[] {
  const seen = new Set<number>([pid]);
  const queue: [number, number][] = childrenOf(proc, pid).map((child) => [child, pid]);
  const out: OwnProcess[] = [];
  const now = uptimeMs(read, proc);
  while (queue.length && out.length < cap) {
    const [child, parent] = queue.shift()!;
    if (seen.has(child)) continue;
    seen.add(child);
    // Its flags are read before and after its file and arguments: a process that exec'd between those reads, read
    // with only one of them, would pair its parent's arguments with a cleared fork flag.
    const before = statOf(read, proc, child);
    let exe: string | undefined;
    try {
      exe = readlinkSync(join(proc, String(child), "exe"));
    } catch {
      exe = undefined;
    }
    let argv: string[] = [];
    try {
      argv = read(join(proc, String(child), "cmdline")).split("\0").filter((arg, i, all) => i < all.length - 1 || arg !== "");
    } catch {
      continue;
    }
    const after = statOf(read, proc, child);
    const pending = Boolean(before?.forked || after?.forked) || argv.length === 0;
    const start = after?.start ?? before?.start;
    const group = after?.group ?? before?.group;
    const ageMs = now !== undefined && start !== undefined && Number.isFinite(start) ? Math.max(0, now - (start * 1000) / USER_HZ) : undefined;
    out.push({ pid: child, parent, exe, argv, pending, ...(ageMs !== undefined ? { ageMs } : {}), ...(Number.isInteger(group) ? { group } : {}), ...(start !== undefined && Number.isFinite(start) ? { start } : {}) });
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
 *  A process whose program cannot be read yet (pending: forked and not exec'd, or in its exec) is let be for its first
 *  `graceMs`: until it execs it shows its parent's file and arguments, so our bridge, read between its fork and its
 *  exec, would show the agent's. Past that, or with no age read, it is judged as it reads, so a copy that never execs is
 *  still found. */
export function strayOf(below: readonly OwnProcess[], way: ReadonlySet<number>, allowed: (p: OwnProcess) => boolean, graceMs = EXEC_GRACE_MS): OwnProcess | undefined {
  return below.find((p) => !way.has(p.pid) && !(p.pending && p.ageMs !== undefined && p.ageMs < graceMs) && !allowed(p));
}

/** The process groups led by a process below the launch (one that called setsid or setpgid: a helper's supervisor, or a
 *  process of the agent's own), each by its id and its leader's start: what a trip or a stop ends with the agent's own
 *  group, which they left. Added to as each look reads them. */
export function groupsLed(below: readonly OwnProcess[], groups: Map<number, number>): void {
  for (const p of below) if (p.group === p.pid && p.start !== undefined) groups.set(p.pid, p.start);
}

/** End every group in `groups` (groupsLed) with SIGKILL, and forget it. One whose leader is not the process read (its
 *  start differs: the id was freed and taken again) is left alone; one whose leader has ended is ended all the same,
 *  since the kernel holds a group's id while any process of it lives. */
export function endGroups(groups: Map<number, number>, { proc = "/proc", read = readText, kill = (pid: number, signal: NodeJS.Signals) => void process.kill(pid, signal) }: { proc?: string; read?: (path: string) => string; kill?: (pid: number, signal: NodeJS.Signals) => void } = {}): void {
  for (const [group, start] of groups) {
    groups.delete(group);
    if (!Number.isInteger(group) || group <= 1 || group === process.pid) continue;
    const leader = statOf(read, proc, group);
    if (leader !== undefined && leader.start !== start) continue;
    try {
      kill(-group, "SIGKILL");
    } catch {
      // Ended already.
    }
  }
}
