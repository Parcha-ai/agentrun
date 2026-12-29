// The processes an agent started, read from Linux's /proc: what ownTools "refused" watches for (recipe.ts). Each task's
// `children` file lists the processes that task forked; their own children are walked in turn. A kernel built without
// CONFIG_PROC_CHILDREN has no such file: there every process's parent is read instead. Written for AgentRun.
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";

/** A file by its device and inode: which file it is, wherever it is named. */
export interface FileId {
  readonly dev: number;
  readonly ino: number;
}

/** One process the agent started (a child, or a child's child): its pid, its parent's, the file it runs
 *  (/proc/<pid>/exe) by path and by device and inode, its environment, its arguments, and whether what it runs cannot
 *  be read yet (`pending`), all read in one pass. A process that ended while it was read is left out. */
export interface OwnProcess {
  readonly pid: number;
  readonly parent: number;
  readonly exe: string | undefined;
  /** The file it runs, by device and inode (a stat of /proc/<pid>/exe, read right after `exe`); undefined when it could
   *  not be read. */
  readonly file?: FileId | undefined;
  /** The environment it was started with (environOf, read after `file`); undefined when it could not be read. */
  readonly environ?: readonly string[] | undefined;
  /** The kernel refused both reads, its file and its environment, though it runs: so it does for a program its user may
   *  execute but not read. Its arguments are read all the same. */
  readonly sealed?: boolean;
  readonly argv: readonly string[];
  /** What it runs cannot be read yet: forked and not yet exec'd (the kernel's PF_FORKNOEXEC), so its exe and arguments
   *  are still its parent's, or in its exec with no arguments set yet. Optional: a process read without it is taken
   *  as read. */
  readonly pending?: boolean;
  /** How long ago it started, in ms (/proc/<pid>/stat's start time against /proc/uptime); undefined when unreadable. */
  readonly ageMs?: number;
  /** Its process group (/proc/<pid>/stat's field 5): its own pid when it leads one (setsid, setpgid). */
  readonly group?: number;
  /** Its session (field 6): its own pid when it leads one (setsid). */
  readonly session?: number;
  /** When it started, in clock ticks since boot (field 22): with its pid, which process this is. */
  readonly start?: number;
  /** Its first thread has ended or is on its way out (PF_EXITING, a zombie), read after its arguments: "threads" while
   *  another thread of it is still there, "alone" when none is, so it runs nothing more. Such a process has no file and
   *  no arguments left to read, so it is `pending`. */
  readonly leaving?: "alone" | "threads";
  /** The name the kernel shows for it (field 2, at most 15 bytes): for a log, never for a judgment, as a process may name
   *  itself. */
  readonly called?: string;
}

/** The kernel's per-task flag for a process forked that has not yet exec'd (include/linux/sched.h): set by fork, cleared
 *  by exec. Field 9 of /proc/<pid>/stat. */
const PF_FORKNOEXEC = 0x40;
/** The kernel's per-task flag for a thread that is ending: set before its memory goes, and never cleared. */
const PF_EXITING = 0x4;
/** The unit of /proc/<pid>/stat's start time (field 22): USER_HZ, 100 on Linux, fixed for userspace. */
const USER_HZ = 100;
/** How long a process whose program cannot be read yet (pending) is let be: a fork reaches its exec in far less, even on
 *  a loaded host. One still pending after this is judged as it reads (strayOf), so a forked copy of the agent that never
 *  execs, and works on its own, is found. */
export const EXEC_GRACE_MS = 1_000;

type Stat = { called: string; state: string; parent: number; forked: boolean; exiting: boolean; group: number; session: number; threads: number; start: number };

/** /proc/<pid>/stat's name, state, parent, flags, process group, session, count of threads and start time; throws what its
 *  read throws. */
const statRead = (read: (path: string) => string, proc: string, pid: number): Stat => {
  const stat = read(join(proc, String(pid), "stat"));
  // The name (field 2) is in parentheses and may hold spaces or parentheses: the fields after the last ")" are 3 on.
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  const flags = Number(fields[6]);
  return { called: stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")")), state: fields[0] ?? "", parent: Number(fields[1]), forked: Number.isInteger(flags) && (flags & PF_FORKNOEXEC) !== 0, exiting: Number.isInteger(flags) && (flags & PF_EXITING) !== 0, group: Number(fields[2]), session: Number(fields[3]), threads: Number(fields[17]), start: Number(fields[19]) };
};

/** Whether a process has ended and only waits to be reaped (a zombie). One whose first thread has ended while another
 *  runs reads as a zombie too, with more than one thread: it still runs. */
const unreaped = ({ state, threads }: Stat): boolean => (state === "Z" || state === "X") && !(threads > 1);

/** OwnProcess.leaving, of a process read as `stat`. */
const leavingOf = ({ state, exiting, threads }: Stat): OwnProcess["leaving"] => (exiting || state === "Z" || state === "X" ? (threads > 1 ? "threads" : "alone") : undefined);

/** Whether a read of a process's /proc entry failed because the process is gone (ENOENT, ESRCH). Any other failure
 *  (EMFILE, ENFILE, ENOMEM) tells nothing about the process. */
const goneBy = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ESRCH";
};

/** Whether a read failed because the process is not ours to read (EPERM, EACCES): another user's, on a host whose /proc
 *  hides them (hidepid). */
const hidden = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES";
};

/** Whether a read failed for want of a file to open or of memory, here or on the host (EMFILE, ENFILE, ENOMEM): the same
 *  read may succeed later. */
const short = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EMFILE" || code === "ENFILE" || code === "ENOMEM";
};

/** Whether a read below the launch failed though the process may run (short, or hidden). What was read then is not all
 *  that runs. */
const unseen = (error: unknown): boolean => short(error) || hidden(error);

/** statRead, undefined when it cannot be read. */
const statOf = (read: (path: string) => string, proc: string, pid: number): Stat | undefined => {
  try {
    return statRead(read, proc, pid);
  } catch {
    return undefined;
  }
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
 *  not reaped. False when `start` was not read, or its stat cannot be read for any reason but its end (EMFILE): then it
 *  cannot be told. */
export const endedSince = (pid: number, start: number | undefined, proc = "/proc", read = readText): boolean => {
  if (start === undefined) return false;
  let now: Stat;
  try {
    now = statRead(read, proc, pid);
  } catch (error) {
    return goneBy(error);
  }
  return now.start !== start || unreaped(now);
};

/** How this host's /proc tells a process's children: "list", it lists them (Linux with CONFIG_PROC_CHILDREN); "parents",
 *  it has no list but shows every process's parent, another user's too (the first process's is read: a /proc that hides
 *  other users' processes, hidepid, refuses it). Undefined when neither: then no agent's processes can be read. */
export function childrenTold(proc = "/proc"): "list" | "parents" | undefined {
  try {
    readFileSync(join(proc, String(process.pid), "task", String(process.pid), "children"), "utf8");
    return "list";
  } catch {
    return statOf(readText, proc, 1) === undefined ? undefined : "parents";
  }
}

const environIn = (pid: number, proc: string, read: (path: string) => string): string[] => read(join(proc, String(pid), "environ")).split("\0").filter((entry) => entry !== "");

/** The environment `pid` was started with (/proc/<pid>/environ: `NAME=value` entries, a name possibly twice); undefined
 *  when it cannot be read (ended, or not ours to read). */
export function environOf(pid: number, proc = "/proc", read = readText): string[] | undefined {
  try {
    return environIn(pid, proc, read);
  } catch {
    return undefined;
  }
}

/** The file `pid` runs, by path and by device and inode, and its environment, read now in that order. Its arguments are
 *  read after them: a process whose memory is gone (exiting) reads an empty environment and no arguments, so arguments
 *  read whole mean its environment was read whole too. `sealed`: both were refused (OwnProcess). */
const filesOf = (proc: string, pid: number, read: (path: string) => string): Pick<OwnProcess, "sealed"> & { exe: string | undefined; file: FileId | undefined; environ: string[] | undefined } => {
  let exe: string | undefined;
  let file: FileId | undefined;
  let refused = false;
  try {
    exe = readlinkSync(join(proc, String(pid), "exe"));
    const { dev, ino } = statSync(join(proc, String(pid), "exe"));
    file = { dev, ino };
  } catch (error) {
    // Ended, or not ours to read: what was read stands, the rest is undefined.
    refused = exe === undefined && hidden(error);
  }
  let environ: string[] | undefined;
  try {
    environ = environIn(pid, proc, read);
  } catch (error) {
    refused &&= hidden(error);
  }
  return { exe, file, environ, ...(refused && environ === undefined ? { sealed: true } : {}) };
};
const argvIn = (text: string) => text.split("\0").filter((arg, i, all) => i < all.length - 1 || arg !== "");

/** What the process at `pid` that started at `start` runs, read again now (its file by path and by device and inode,
 *  its environment and its arguments); undefined when its arguments cannot be read or are none, or when `pid` is not
 *  that process once read (its start another, or unread): then what was read may be another's. */
export function readAgain(pid: number, start: number | undefined, proc = "/proc", read = readText): Pick<OwnProcess, "sealed"> & { exe: string | undefined; file: FileId | undefined; environ: string[] | undefined; argv: string[] } | undefined {
  const files = filesOf(proc, pid, read);
  let argv: string[];
  try {
    argv = argvIn(read(join(proc, String(pid), "cmdline")));
  } catch {
    return undefined;
  }
  return argv.length && start !== undefined && statOf(read, proc, pid)?.start === start ? { ...files, argv } : undefined;
}

/** A child as found: `at`, when it started, where every process's parent was read to find it (childrenByParent). */
interface Child {
  readonly pid: number;
  readonly at?: number;
}

/** Every process on the host by its parent, each with its start: read once for a whole walk, for a kernel that keeps no
 *  children lists. `failed` is handed each read that fails, and what it throws is thrown. */
const childrenByParent = (proc: string, read: (path: string) => string, failed: (error: unknown) => void): Map<number, Child[]> => {
  const out = new Map<number, Child[]>();
  let pids: number[] = [];
  try {
    pids = pidsIn(proc)();
  } catch (error) {
    failed(error);
  }
  for (const pid of pids) {
    try {
      const { parent, start } = statRead(read, proc, pid);
      const beside = out.get(parent);
      if (beside) beside.push({ pid, at: start });
      else out.set(parent, [{ pid, at: start }]);
    } catch (error) {
      failed(error);
    }
  }
  return out;
};

/** The children of each of `pid`'s tasks, from the kernel's lists, else (it keeps none: the file is not there though the
 *  task is) from `byParent`; `failed` is handed each read that fails, and what it throws is thrown. */
const childrenOf = (proc: string, pid: number, failed: (error: unknown) => void, byParent: () => Map<number, Child[]>): Child[] => {
  let tasks: string[];
  try {
    tasks = readdirSync(join(proc, String(pid), "task"));
  } catch (error) {
    failed(error);
    return [];
  }
  const out: Child[] = [];
  for (const task of tasks) {
    let listed = "";
    try {
      listed = readFileSync(join(proc, String(pid), "task", task, "children"), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && existsSync(join(proc, String(pid), "task", task))) return byParent().get(pid) ?? [];
      failed(error);
      continue;
    }
    for (const each of listed.split(/\s+/)) if (/^\d+$/.test(each)) out.push({ pid: Number(each) });
  }
  return out;
};

/** A process by its pid and its start (/proc/<pid>/stat's field 22). */
export interface Kept {
  readonly pid: number;
  readonly start: number;
}

/** Every process below `pid` (its children, theirs, and so on; not `pid` itself), at most `cap` of them; then each of
 *  `also` that walk did not reach and that is still the process that started then and runs (one whose parent ended), with
 *  the parent it has now, and every process below it. No `pid`: those alone. One that cannot be read is left out;
 *  `strict`, a read that fails though the process may run (unseen), or a process left to read past `cap`, throws
 *  instead, so a watch never takes what it did not read for nothing there. `missed` is called at each read that failed
 *  for want of a file or of memory (short): what is returned is then not all that runs, and a later walk may read it. */
export function ownProcesses(pid: number | undefined, { proc = "/proc", cap = 256, read = readText, strict = false, also = [], missed }: { proc?: string; cap?: number; read?: (path: string) => string; strict?: boolean; also?: readonly Kept[]; missed?: () => void } = {}): OwnProcess[] {
  const failed = (error: unknown): void => {
    if (strict && unseen(error)) throw error;
    if (short(error)) missed?.();
  };
  const seen = new Set<number>(pid === undefined ? [] : [pid]);
  let parents: Map<number, Child[]> | undefined;
  const below = (from: number) => childrenOf(proc, from, failed, () => (parents ??= childrenByParent(proc, read, failed))).map(({ pid: child, at }) => ({ child, from, at }));
  const queue: { child: number; from?: number; start?: number; at?: number | undefined }[] = pid === undefined ? [] : below(pid);
  const rest = also.map(({ pid: child, start }) => ({ child, start }));
  const out: OwnProcess[] = [];
  const now = uptimeMs(read, proc);
  const statIn = (child: number): Stat | undefined => {
    try {
      return statRead(read, proc, child);
    } catch (error) {
      failed(error);
      return undefined;
    }
  };
  // The walk from `pid` first, whole, so a process it reaches is read below its parent; then each one kept.
  for (let next = queue.shift() ?? rest.shift(); next; next = queue.shift() ?? rest.shift()) {
    const { child, from, start: was, at } = next as { child: number; from?: number; start?: number; at?: number };
    if (seen.has(child)) continue;
    seen.add(child);
    // Its flags are read before and after its file and arguments: a process that exec'd between those reads, read
    // with only one of them, would pair its parent's arguments with a cleared fork flag.
    const before = statIn(child);
    if (was !== undefined && (before?.start !== was || unreaped(before))) continue;
    // Its pid another process's since every parent was read: that one is for the next walk to place.
    if (at !== undefined && before !== undefined && before.start !== at) continue;
    // Counted only now: one kept that has ended takes no place.
    if (out.length >= cap) {
      if (strict) throw new Error(`more than ${cap} processes run below it`);
      break;
    }
    const files = filesOf(proc, child, read);
    let argv: string[] = [];
    try {
      argv = argvIn(read(join(proc, String(child), "cmdline")));
    } catch (error) {
      failed(error);
      continue;
    }
    const after = statIn(child);
    if (was !== undefined && (after?.start !== was || unreaped(after))) continue;
    const parent = from ?? after?.parent ?? 0;
    const pending = Boolean(before?.forked || after?.forked) || argv.length === 0;
    const start = after?.start ?? before?.start;
    const group = after?.group ?? before?.group;
    const session = after?.session ?? before?.session;
    const leaving = after && leavingOf(after);
    const called = (after ?? before)?.called;
    const ageMs = now !== undefined && start !== undefined && Number.isFinite(start) ? Math.max(0, now - (start * 1000) / USER_HZ) : undefined;
    out.push({ pid: child, parent, ...files, argv, pending, ...(leaving ? { leaving } : {}), ...(called ? { called } : {}), ...(ageMs !== undefined ? { ageMs } : {}), ...(Number.isInteger(group) ? { group } : {}), ...(Number.isInteger(session) ? { session } : {}), ...(start !== undefined && Number.isFinite(start) ? { start } : {}) });
    queue.push(...below(child));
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

/** A process group seen below the launch: the session it was read in, the processes read in it (pid to start), and when
 *  the process whose pid is its id started, once read. */
export interface SeenGroup {
  readonly session: number;
  readonly members: Map<number, number>;
  leader?: number;
}

/** Whether the group's id is another's now: the process at that pid started at another time than the one read there.
 *  Linux gives out no pid that is still a group's id, so the group read had emptied before. */
const takenAgain = (id: number, group: SeenGroup, proc: string, read: (path: string) => string): boolean => {
  const now = group.leader === undefined ? undefined : statOf(read, proc, id);
  return now !== undefined && now.start !== group.leader;
};

/** What the watch saw below the launch: each process group by id (SeenGroup), and each session made below the launch
 *  (one the launch leads, or one a process read below it is in), by id. `ownSession`: the launch leads its session, so
 *  every other a process below it is in was made below it too. `origins`: what started each process judged below it
 *  (helpersAmong). `heldReadAt`: when groupsSeen last read the
 *  host's processes for a group kept with no member running (its clock, in ms). */
export interface Seen {
  readonly groups: Map<number, SeenGroup>;
  readonly sessions: Set<number>;
  ownSession?: boolean;
  readonly origins?: Map<number, Origin>;
  heldReadAt?: number;
}

/** What started a process below the launch, as read while that one ran: the process (its pid then) and the helpers it
 *  was, or `agent`. `start` with the pid says which process this is of. */
export interface Origin {
  readonly start: number;
  readonly parent: number;
  readonly parents: readonly string[];
  /** The helpers it was itself, once matched. */
  readonly names?: readonly string[];
  /** When a look first read it leaving with other threads still there (performance.now), while it stays so. */
  readonly leftAt?: number;
}

/** Each process in `seen` not known to have ended, once each. */
export const keptIn = (seen: Seen): Kept[] => [...seen.groups.values()].flatMap(({ members }) => [...members].map(([pid, start]) => ({ pid, start })));

/** The least time between two reads of the host's processes for the groups kept with no member running (groupsSeen):
 *  each reads every process's stat, so one each look would cost the runner a share of each look that grows with the
 *  host's processes. */
const HELD_READ_EVERY_MS = 2_000;

type Signal = (pid: number, signal: NodeJS.Signals) => void;
type Reads = { proc?: string; read?: (path: string) => string; list?: () => number[] };
type Looks = Reads & { clock?: () => number; everyMs?: number };
type EndOptions = Reads & { kill?: Signal };
const killProcess: Signal = (pid, signal) => void process.kill(pid, signal);
const pidsIn = (proc: string) => () => readdirSync(proc).filter((name) => /^\d+$/.test(name)).map(Number);

/** The launch at `root` as the watch first sees it: when it started, its group with it as a member, and its session if
 *  it leads one (an agent is started in a session of its own). A session it does not lead is the runner's, never one
 *  made below the launch. */
export function launchSeen(root: number, { proc = "/proc", read = readText }: { proc?: string; read?: (path: string) => string } = {}): { start: number | undefined; seen: Seen } {
  const stat = statOf(read, proc, root);
  const seen: Seen = { groups: new Map(), sessions: new Set(), origins: new Map() };
  if (stat === undefined || !Number.isFinite(stat.start)) return { start: undefined, seen };
  seen.groups.set(stat.group, { session: stat.session, members: new Map([[root, stat.start]]), ...(stat.group === root ? { leader: stat.start } : {}) });
  if (stat.session === root) {
    seen.sessions.add(root);
    seen.ownSession = true;
  }
  return { start: stat.start, seen };
}

/** Adds each group a look's processes (`below`) are in to `seen`, with the session it is in and each process as a
 *  member with its start, and each session made below the launch that one of them is in (it leads it, or the launch leads
 *  its own, so no other was there before): what a trip or a stop ends (endGroups), the agent's own
 *  group among them. A member that this look did not reach is kept while it is still the process read (a helper whose
 *  parent ended, which no walk reaches), and dropped once a read shows it ended (endedSince). A group read again in
 *  another session (its leader left it, then led a session of its own, which gives it its pid as group) keeps its
 *  members: each is still ended by its pid. A group with no member left is kept while a process is in it still, in its
 *  session (a child a supervisor left as it ended, its parent gone, that no walk reaches). In a session made below the
 *  launch the process found there joins the group as its member, so the next look judges it and an end ends it. Linux gives a group's id to
 *  no other group while one process is in it, so a group that holds one from read to read is the same group. The first
 *  read that finds it empty, or its id taken again (takenAgain), forgets it. One read of the host's processes (`list`) tells, taken only while such a group
 *  is kept, at most once each `everyMs` (by `clock`), and done once each is found; a process hidden from us is another user's, and
 *  one that has ended and is not reaped yet holds nothing; between two reads such a
 *  group is kept, and so is each after a read that fails (EMFILE, ENFILE) until one succeeds. Linux gives out pids in
 *  turn, so its id could go to another group in that time only if the host's pids wrapped round in full within it. */
export function groupsSeen(below: readonly OwnProcess[], seen: Seen, { proc = "/proc", read = readText, list = pidsIn(proc), clock = () => performance.now(), everyMs = HELD_READ_EVERY_MS }: Looks = {}): void {
  for (const p of below) {
    if (p.session !== undefined && (p.session === p.pid || seen.ownSession)) seen.sessions.add(p.session);
    if (p.group === undefined || p.session === undefined || p.start === undefined) continue;
    let group = seen.groups.get(p.group);
    if (group === undefined || group.session !== p.session) seen.groups.set(p.group, (group = { session: p.session, members: group?.members ?? new Map() }));
    group.members.set(p.pid, p.start);
    if (p.pid === p.group) group.leader = p.start;
  }
  const reached = new Set(below.map((p) => p.pid));
  for (const { members } of seen.groups.values()) for (const [pid, start] of members) if (!reached.has(pid) && endedSince(pid, start, proc, read)) members.delete(pid);
  for (const [id, group] of seen.groups) if (group.members.size === 0 && takenAgain(id, group, proc, read)) seen.groups.delete(id);
  const emptied = new Set([...seen.groups].filter(([, group]) => group.members.size === 0).map(([id]) => id));
  if (emptied.size === 0) return;
  const at = clock();
  if (seen.heldReadAt !== undefined && at - seen.heldReadAt < everyMs) return;
  seen.heldReadAt = at;
  const held = new Set<number>();
  try {
    for (const pid of list()) {
      let stat: Stat;
      try {
        stat = statRead(read, proc, pid);
      } catch (error) {
        if (goneBy(error) || hidden(error)) continue;
        throw error;
      }
      const group = unreaped(stat) || !emptied.has(stat.group) ? undefined : seen.groups.get(stat.group);
      if (group === undefined || group.session !== stat.session) continue;
      held.add(stat.group);
      if (seen.sessions.has(stat.session)) group.members.set(pid, stat.start);
      if (held.size === emptied.size) break;
    }
  } catch {
    // Read in part, no group is known empty: each is kept.
    return;
  }
  for (const id of emptied) if (!held.has(id)) seen.groups.delete(id);
}

/** Signal `pid` only if it is still the process read as started at `start` (read again as it is signalled: a pid that
 *  ended and was taken again is another's). Whether it was signalled. A signal that fails (ended, not ours) is let be.
 *  A pid this call `stopped` (SIGSTOP) is skipped only when it is gone or its start is another: a stopped process
 *  cannot end and leave its pid to another, so a read that fails otherwise (EMFILE, ENOMEM) still kills it. */
function signalIfStill(pid: number, start: number | undefined, signal: NodeJS.Signals, { proc, read, kill }: { proc: string; read: (path: string) => string; kill: Signal }, stopped = false): boolean {
  if (start === undefined || pid <= 1 || pid === process.pid) return false;
  let now: number;
  try {
    now = statRead(read, proc, pid).start;
  } catch (error) {
    if (!stopped || goneBy(error)) return false;
    now = start;
  }
  if (now !== start) return false;
  try {
    kill(pid, signal);
  } catch {
    // Ended already, or not ours to signal.
  }
  return true;
}

/** End every group in `seen` (groupsSeen) with SIGKILL. None is forgotten here: a signal sent, or a read that failed, does
 *  not show it ended (groupsSeen forgets it once a read does). Every process on the host is read once, by the
 *  group and session it is in now. A group is ended whole (one SIGKILL to its id) when a process is in it still, each in
 *  the session the group was read in, and that session is one made below the launch (seen.sessions). A group is kept
 *  in `seen` only while it holds a process from one read of the host to the next (groupsSeen); Linux lets no process
 *  into a group of another session (setpgid); and all of a session's processes descend from its leader: each process in
 *  such a group is the launch's, read or not (one forked twice, or a child a supervisor left as it ended, its parent
 *  gone, that no walk reaches). Else (another session in it, or a session not made below the launch) nothing is sent to
 *  its id. Either way each member read in it that is still that process is ended on its own too, though the host cannot
 *  be read: one that left for a group of its own in the same session (setpgid) is in no group ended whole. */
export function endGroups(seen: Seen, { proc = "/proc", read = readText, kill = killProcess, list = pidsIn(proc) }: EndOptions = {}): void {
  try {
    const now = new Map<number, number[]>();
    for (const pid of list()) {
      const stat = statOf(read, proc, pid);
      if (stat !== undefined && seen.groups.has(stat.group)) now.set(stat.group, [...(now.get(stat.group) ?? []), stat.session]);
    }
    for (const [id, group] of seen.groups) {
      if (!Number.isInteger(id) || id <= 1 || id === process.pid) continue;
      const sessions = now.get(id) ?? [];
      if (sessions.length > 0 && sessions.every((session) => session === group.session) && seen.sessions.has(group.session) && !takenAgain(id, group, proc, read)) {
        try {
          kill(-id, "SIGKILL");
        } catch {
          // Ended already.
        }
      }
    }
  } finally {
    for (const { members } of seen.groups.values()) for (const [pid, start] of members) signalIfStill(pid, start, "SIGKILL", { proc, read, kill });
  }
}

/** One look of the watch (`look`), as a timer runs it: whatever it throws (a read of /proc that failed, EMFILE or
 *  ENFILE, or any other fault) stays in it, since a throw out of a timer ends the process that serves every run. The
 *  watch cannot see then, so the run ends (fails closed): `trip` is handed why, with the error as `say` says it. A trip
 *  that throws stays in it too. */
export function watchedLook(look: () => void, who: string, trip: (words: string, fields: Record<string, unknown>) => void, say: (error: unknown) => string = (error) => (error instanceof Error ? error.message : String(error))): () => void {
  return () => {
    try {
      look();
    } catch (error) {
      try {
        const said = say(error);
        trip(`the watch of the processes below ${who} failed (${said}), so what it starts cannot be judged`, { error: said });
      } catch {
        // Ending already: nothing more can be done from a timer.
      }
    }
  };
}

/** The most of the time the watch's looks may take where each reads every process on the host (childrenTold "parents").
 *  It bounds the time between two looks too, at four times what one takes: a process whose parent starts it and ends
 *  within that time is not seen below the launch, so a smaller share would let more go unseen. */
const LOOKS_SHARE = 0.25;

/** `look` as the watch's timer runs it where each look reads every process on the host: a tick is passed over while the
 *  looks would take more than `share` of the time, so a host of thousands of processes is looked at less often, and one
 *  of a few hundred at every tick. */
export function pacedLook(look: () => void, { share = LOOKS_SHARE, clock = () => performance.now() }: { share?: number; clock?: () => number } = {}): () => void {
  let next = Number.NEGATIVE_INFINITY;
  return () => {
    const at = clock();
    if (at < next) return;
    look();
    next = at + (clock() - at) / share;
  };
}

/** The most walks the last look below the launch takes (endBelow) before it ends what it stopped. */
const LAST_WALKS = 8;
/** The most processes each walk of the last look reads before it stops what it read: past what one look of the watch
 *  reads, since a process stopped starts nothing more, and bounded so that a stop still ends under a fork bomb. */
const LAST_LOOK_MOST = 4096;

/** The last look below the launch, at a trip, a stop or the agent's exit, and the end of all it finds. `root` (if it is
 *  still the process that started at `rootStart`), each process below it, and each one kept in `seen` whose parent ended,
 *  with all below it, are stopped where they stand (SIGSTOP),
 *  and the walk is taken again until it finds none it has not stopped, at most LAST_WALKS times: a stopped process starts
 *  nothing, so a helper started, or gone to a group of its own, since the watch's last look is still found. Their groups
 *  and the sessions they lead join `seen`; then each group is ended (endGroups), and each process stopped with SIGKILL.
 *  Each signal goes only to a pid that is still the process read (its start read again as it is signalled). Whatever
 *  fails on the way, every process stopped is killed: none is left stopped. Whether nothing in `seen` was left to end as
 *  it looked: false when it signalled anything, or could not read it. What is left stays in `seen`, for the caller to
 *  call this again until it is true.
 *  `hold`: when the last walk missed a read for want of a file or of memory, nothing is killed and "held" is returned.
 *  Killing a parent then would leave a child it could not read to no later walk. What was stopped stays so in `stopped`,
 *  which the caller hands back at its next call; it holds for a bounded time, then calls this without `hold`. */
export function endBelow(root: number, rootStart: number | undefined, seen: Seen, { proc = "/proc", read = readText, kill = killProcess, list = pidsIn(proc), hold = false, stopped = new Map() }: EndOptions & { hold?: boolean; stopped?: Map<number, number> } = {}): boolean | "held" {
  let clear = false;
  let held = false;
  const stop = (pid: number, start: number | undefined) => {
    if (start !== undefined && !stopped.has(pid) && signalIfStill(pid, start, "SIGSTOP", { proc, read, kill })) stopped.set(pid, start);
  };
  try {
    for (let walk = 0; walk < LAST_WALKS; walk += 1) {
      let missed = false;
      const miss = () => void (missed = true);
      // The launch too, unread, is one kept in `seen`: the walk misses it there.
      stop(root, rootStart);
      const below = ownProcesses(stopped.has(root) ? root : undefined, { proc, read, cap: LAST_LOOK_MOST, also: keptIn(seen), missed: miss });
      groupsSeen(below, seen, { proc, read, list, everyMs: 0 });
      const fresh = below.filter((p) => p.start !== undefined && !stopped.has(p.pid));
      for (const p of fresh) stop(p.pid, p.start);
      held = hold && missed;
      if (fresh.length === 0 && !missed) break;
    }
    // A group with no member left in a session not made below the launch is none of ours to end.
    clear = stopped.size === 0 && ![...seen.groups.values()].some((group) => group.members.size > 0 || seen.sessions.has(group.session));
  } catch (error) {
    held = false;
    throw error;
  } finally {
    if (!held) {
      try {
        endGroups(seen, { proc, read, kill, list });
      } finally {
        for (const [pid, start] of stopped) signalIfStill(pid, start, "SIGKILL", { proc, read, kill }, true);
        stopped.clear();
      }
    }
  }
  return held ? "held" : clear;
}
