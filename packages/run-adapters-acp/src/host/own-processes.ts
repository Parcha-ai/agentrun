// The processes an agent started, read from Linux's /proc: what ownTools "refused" watches for (recipe.ts). Each task's
// `children` file lists the processes that task forked; their own children are walked in turn. Written for AgentRun.
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";

/** A file by its device and inode: which file it is, wherever it is named. */
export interface FileId {
  readonly dev: number;
  readonly ino: number;
}

/** One process the agent started (a child, or a child's child): its pid, its parent's, the file it runs
 *  (/proc/<pid>/exe) by path and by device and inode, its arguments, and whether what it runs cannot be read yet
 *  (`pending`), all read in one pass. A process that ended while it was read is left out. */
export interface OwnProcess {
  readonly pid: number;
  readonly parent: number;
  readonly exe: string | undefined;
  /** The file it runs, by device and inode (a stat of /proc/<pid>/exe, read right after `exe`); undefined when it could
   *  not be read. */
  readonly file?: FileId | undefined;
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

/** /proc/<pid>/stat's state, flags, process group and start time; undefined when it cannot be read. */
const statOf = (read: (path: string) => string, proc: string, pid: number): { state: string; forked: boolean; group: number; start: number } | undefined => {
  let stat: string;
  try {
    stat = read(join(proc, String(pid), "stat"));
  } catch {
    return undefined;
  }
  // The name (field 2) is in parentheses and may hold spaces or parentheses: the fields after the last ")" are 3 on.
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  const flags = Number(fields[6]);
  return { state: fields[0] ?? "", forked: Number.isInteger(flags) && (flags & PF_FORKNOEXEC) !== 0, group: Number(fields[2]), start: Number(fields[19]) };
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

/** When `pid` started, in clock ticks since boot (/proc/<pid>/stat's field 22): with its pid, which process it is.
 *  Undefined when it cannot be read. */
export const startOf = (pid: number, proc = "/proc", read = readText): number | undefined => statOf(read, proc, pid)?.start;

/** Whether the process read as started at `start` has ended since: gone, its pid another's, or a zombie its parent has
 *  not reaped. False when `start` was not read: then it cannot be told. */
export const endedSince = (pid: number, start: number | undefined, proc = "/proc", read = readText): boolean => {
  if (start === undefined) return false;
  const now = statOf(read, proc, pid);
  return now === undefined || now.start !== start || now.state === "Z" || now.state === "X";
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

/** The file `pid` runs, by path and by device and inode, and its arguments, read now in that order. */
const filesOf = (proc: string, pid: number): { exe: string | undefined; file: FileId | undefined } => {
  let exe: string | undefined;
  let file: FileId | undefined;
  try {
    exe = readlinkSync(join(proc, String(pid), "exe"));
    const { dev, ino } = statSync(join(proc, String(pid), "exe"));
    file = { dev, ino };
  } catch {
    // Ended, or not ours to read: what was read stands, the rest is undefined.
  }
  return { exe, file };
};
const argvIn = (text: string) => text.split("\0").filter((arg, i, all) => i < all.length - 1 || arg !== "");

/** What the process at `pid` that started at `start` runs, read again now (its file by path and by device and inode,
 *  and its arguments); undefined when its arguments cannot be read or are none, or when `pid` is not that process once
 *  read (its start another, or unread): then what was read may be another's. */
export function readAgain(pid: number, start: number | undefined, proc = "/proc", read = readText): { exe: string | undefined; file: FileId | undefined; argv: string[] } | undefined {
  const { exe, file } = filesOf(proc, pid);
  let argv: string[];
  try {
    argv = argvIn(read(join(proc, String(pid), "cmdline")));
  } catch {
    return undefined;
  }
  return argv.length && start !== undefined && statOf(read, proc, pid)?.start === start ? { exe, file, argv } : undefined;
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
    const { exe, file } = filesOf(proc, child);
    let argv: string[] = [];
    try {
      argv = argvIn(read(join(proc, String(child), "cmdline")));
    } catch {
      continue;
    }
    const after = statOf(read, proc, child);
    const pending = Boolean(before?.forked || after?.forked) || argv.length === 0;
    const start = after?.start ?? before?.start;
    const group = after?.group ?? before?.group;
    const ageMs = now !== undefined && start !== undefined && Number.isFinite(start) ? Math.max(0, now - (start * 1000) / USER_HZ) : undefined;
    out.push({ pid: child, parent, exe, file, argv, pending, ...(ageMs !== undefined ? { ageMs } : {}), ...(Number.isInteger(group) ? { group } : {}), ...(start !== undefined && Number.isFinite(start) ? { start } : {}) });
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

/** The process groups seen below the launch, by id, each with the processes read in it: pid to start. */
export type SeenGroups = Map<number, Map<number, number>>;

type Signal = (pid: number, signal: NodeJS.Signals) => void;
type EndOptions = { proc?: string; read?: (path: string) => string; kill?: Signal; list?: () => number[] };
const killProcess: Signal = (pid, signal) => void process.kill(pid, signal);
const pidsIn = (proc: string) => () => readdirSync(proc).filter((name) => /^\d+$/.test(name)).map(Number);

/** Adds each group a look's processes (`below`) are in to `groups`, each process as a member with its start: what a trip
 *  or a stop ends (endGroups), the agent's own group among them. A member that this look did not reach is kept while it
 *  is still the process read (a helper whose parent ended, which no walk reaches), and dropped once it has ended; a
 *  group with no member left goes. */
export function groupsSeen(below: readonly OwnProcess[], groups: SeenGroups, { proc = "/proc", read = readText }: { proc?: string; read?: (path: string) => string } = {}): void {
  const reached = new Set(below.map((p) => p.pid));
  for (const [group, members] of groups) {
    for (const [pid, start] of members) if (!reached.has(pid) && statOf(read, proc, pid)?.start !== start) members.delete(pid);
    if (members.size === 0) groups.delete(group);
  }
  for (const p of below) {
    if (p.group === undefined || p.start === undefined) continue;
    const members = groups.get(p.group) ?? new Map<number, number>();
    members.set(p.pid, p.start);
    groups.set(p.group, members);
  }
}

/** Signal `pid` only if it is still the process read as started at `start` (read again as it is signalled: a pid that
 *  ended and was taken again is another's). Whether it was signalled. A signal that fails (ended, not ours) is let be. */
function signalIfStill(pid: number, start: number | undefined, signal: NodeJS.Signals, { proc, read, kill }: { proc: string; read: (path: string) => string; kill: Signal }): boolean {
  if (start === undefined || pid <= 1 || pid === process.pid || statOf(read, proc, pid)?.start !== start) return false;
  try {
    kill(pid, signal);
  } catch {
    // Ended already, or not ours to signal.
  }
  return true;
}

/** End every group in `groups` (groupsSeen) with SIGKILL, and forget it. Every process on the host is read once, by the
 *  group it is in now. A group is ended whole (one SIGKILL to its id) only when each process in it now is one read in it
 *  below the launch, by pid and start: its id is still its own and holds nothing else. Else (its id taken by another
 *  group once the processes read in it ended, or a process in it never read below the launch) each member read in it
 *  that is still that process is ended on its own, and nothing else. */
export function endGroups(groups: SeenGroups, { proc = "/proc", read = readText, kill = killProcess, list = pidsIn(proc) }: EndOptions = {}): void {
  const now = new Map<number, { pid: number; start: number }[]>();
  for (const pid of list()) {
    const stat = statOf(read, proc, pid);
    if (stat !== undefined && groups.has(stat.group)) now.set(stat.group, [...(now.get(stat.group) ?? []), { pid, start: stat.start }]);
  }
  for (const [group, members] of groups) {
    groups.delete(group);
    if (!Number.isInteger(group) || group <= 1 || group === process.pid) continue;
    const there = now.get(group) ?? [];
    if (there.length > 0 && there.every((p) => members.get(p.pid) === p.start)) {
      try {
        kill(-group, "SIGKILL");
      } catch {
        // Ended already.
      }
    } else for (const [pid, start] of members) signalIfStill(pid, start, "SIGKILL", { proc, read, kill });
  }
}

/** The most walks the last look below the launch takes (endBelow) before it ends what it stopped. */
const LAST_WALKS = 8;

/** The last look below the launch, at a trip, a stop or the agent's exit, and the end of all it finds. `root` (if it is
 *  still the process that started at `rootStart`) and each process below it are stopped where they stand (SIGSTOP),
 *  and the walk is taken again until it finds none it has not stopped, at most LAST_WALKS times: a stopped process starts
 *  nothing, so a helper started, or gone to a group of its own, since the watch's last look is still found. Their groups
 *  join `groups`; then each group is ended (endGroups), and each process stopped with SIGKILL. Each signal goes only to
 *  a pid that is still the process read (its start read again as it is signalled). Whatever fails on the way, every
 *  process stopped is killed: none is left stopped. */
export function endBelow(root: number, rootStart: number | undefined, groups: SeenGroups, { proc = "/proc", read = readText, kill = killProcess, list = pidsIn(proc) }: EndOptions = {}): void {
  const stopped = new Map<number, number>();
  const stop = (pid: number, start: number | undefined) => {
    if (start !== undefined && !stopped.has(pid) && signalIfStill(pid, start, "SIGSTOP", { proc, read, kill })) stopped.set(pid, start);
  };
  try {
    stop(root, rootStart);
    for (let walk = 0; stopped.has(root) && walk < LAST_WALKS; walk += 1) {
      const below = ownProcesses(root, { proc, read });
      groupsSeen(below, groups, { proc, read });
      const fresh = below.filter((p) => p.start !== undefined && !stopped.has(p.pid));
      if (fresh.length === 0) break;
      for (const p of fresh) stop(p.pid, p.start);
    }
  } finally {
    try {
      endGroups(groups, { proc, read, kill, list });
    } finally {
      for (const [pid, start] of stopped) signalIfStill(pid, start, "SIGKILL", { proc, read, kill });
    }
  }
}
