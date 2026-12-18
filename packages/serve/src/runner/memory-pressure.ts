// What a runner's container holds of its memory limit, and the claim pause that keeps a claim from taking it to its OOM
// kill. A runner budgets its claims by what each run's harness reserves (memory-claim.ts), but runs grow past that, and the
// container's OOM kill ends every run on it at once. So the runner reads what its container holds, as the kernel reads it
// for the OOM kill: its cgroup's usage less the page cache it can drop (inactive files), of its cgroup's limit. That is on
// its gauge line (runner-metrics.ts gaugeLine: mem_mib, mem_limit_mib, mem_pct), and from MEMORY_REFUSE_PCT of the limit
// the runner claims nothing until it is below MEMORY_RECLAIM_PCT: the runs it holds keep running, and the runs waiting wait
// for a runner with room. It is a pause, not a refusal (runner.ts claimPause): nothing goes on the runner's presence row,
// so the server never fails the runs queued or refuses a launch for it.
import { type FSWatcher, readdirSync, readFileSync, watch } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { logLine } from "../print.js";

/** A container's memory as its OOM kill reads it: what it holds (usage less inactive page cache) and its limit, bytes. */
export interface ContainerMemory {
  readonly usedBytes: number;
  readonly limitBytes: number;
  /** The cgroup level read ("v2:<dir>" or "v1:<dir>"), when read from one. */
  readonly level?: string;
  /** What every level read with it holds (bytes), by level: what an end freed is read at the level it was chosen at. */
  readonly usedAt?: ReadonlyMap<string, number>;
  /** Every such level's limit (bytes), by level: the claim reserve's room is the least any of them has (claimReserve). */
  readonly limitAt?: ReadonlyMap<string, number>;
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

const held = (usage: number, inactive: number, limit: number, level: string): ContainerMemory => ({ usedBytes: Math.max(0, usage - inactive), limitBytes: limit, level });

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
export const cgroupPaths = (membership: string): { v2?: string; v1?: string } => {
  const paths: { v2?: string; v1?: string } = {};
  for (const line of membership.split("\n")) {
    const [id, controllers, ...rest] = line.split(":");
    const path = rest.join(":");
    if (id === "0" && controllers === "") paths.v2 = path;
    else if (controllers?.split(",").includes("memory")) paths.v1 = path;
  }
  return paths;
};

/** The fullest of `levels`, by the share of its limit it holds, with what each of them holds (`usedAt`): undefined when
 *  there are none. */
const fullest = (levels: readonly ContainerMemory[]): ContainerMemory | undefined => {
  const most = levels.reduce<ContainerMemory | undefined>((most, level) => (most === undefined || level.usedBytes * most.limitBytes > most.usedBytes * level.limitBytes ? level : most), undefined);
  return most && { ...most, usedAt: new Map(levels.map((level) => [level.level!, level.usedBytes])), limitAt: new Map(levels.map((level) => [level.level!, level.limitBytes])) };
};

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
    v2.push(held(usage, statOf(of(`${dir}/memory.stat`) ?? "", "inactive_file"), limit, `v2:${dir || "/"}`));
  }
  if (unified) return fullest(v2);
  const v1: ContainerMemory[] = [];
  for (const dir of cgroupDirs(paths.v1)) {
    const limit = bytesOf(of(`/memory${dir}/memory.limit_in_bytes`) ?? "");
    const usage = bytesOf(of(`/memory${dir}/memory.usage_in_bytes`) ?? "");
    if (limit === undefined || limit <= 0 || limit >= V1_UNLIMITED || usage === undefined) continue;
    v1.push(held(usage, statOf(of(`/memory${dir}/memory.stat`) ?? "", "total_inactive_file"), limit, `v1:${dir || "/"}`));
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

// ---------------------------------------------------------------------------------------------------------------------
// The claim reserve. The gate above reads what the container holds now, and a run holds little of what it will as its
// claim lands: its process, its harness's CLI and its first turn come seconds later. A burst of claims made before any of
// them grew (a batch queued at once) all pass the gate, and grow together past the limit. So each run claimed reserves
// what it has not grown into yet of its weight (what its harness reserves, memory-claim.ts), and a claim is made only
// while what the container holds, with what the runs still starting will grow by, stays under MEMORY_REFUSE_PCT. A run
// stops reserving once it has sent its first model request (its process, its CLI and its session are up by then) or
// MEMORY_RESERVE_MS after its claim, whichever is first: a full weight held a fixed minute after every claim kept about
// three weights reserved under steady arrival (a replacement every 17-20 s) and left a third of a 2 GB runner unused.

/** The longest a claimed run reserves against the container's memory, ms, when it sends no model request before: its
 *  process's start, its harness's CLI and its first turn, slow on a runner of one CPU starting several at once. */
export const MEMORY_RESERVE_MS = 60_000;

/** What the claim reserve reads of a run its runner holds: its process's pid while it runs (`root`, Loop.processRoot: the
 *  tree it grows in, whatever its isolation), and whether it has sent its first model request (`asked`,
 *  LoopDeps.modelAsked). */
export interface StartingRun {
  readonly root?: number | undefined;
  readonly asked?: boolean;
}

/** The most processes treeBytes reads under one root: a run's tree is its process, its CLI and their tools. */
const TREE_MOST = 256;

/** What the processes under `root` hold (by parent, `root` among them), bytes: each one's anonymous and shared memory as
 *  its status says it (memKbOf: RssAnon + RssShmem; a page two of them share counts in each, so it reads high, never
 *  low), its children from /proc/<pid>/task/<tid>/children. The tree alone is read, never every process on the machine
 *  (procRows, treeRows): a few small files a process, cheap where a host runs thousands. A run's process is its tree's
 *  subreaper (subreaper.ts), so what its tools left behind stays under it. Undefined when none of it can be read. */
export function treeBytes(root: number, proc: string = "/proc", read: (path: string) => string = (path) => readFileSync(path, "utf8"), list: (path: string) => readonly string[] = (path) => readdirSync(path)): number | undefined {
  let total: number | undefined;
  const seen = new Set<number>();
  const next = [root];
  for (let pid = next.pop(); pid !== undefined && seen.size < TREE_MOST; pid = next.pop()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    let status: string;
    try {
      status = read(`${proc}/${pid}/status`);
    } catch {
      continue;
    }
    const kb = memKbOf(undefined, status);
    if (kb !== undefined && Number.isFinite(kb)) total = (total ?? 0) + kb * 1024;
    let tasks: readonly string[];
    try {
      tasks = list(`${proc}/${pid}/task`);
    } catch {
      continue;
    }
    for (const tid of tasks) {
      try {
        for (const child of read(`${proc}/${pid}/task/${tid}/children`).split(/\s+/)) if (/^\d+$/.test(child)) next.push(Number(child));
      } catch {
        // The thread ended while read: its children are gone, or another thread's.
      }
    }
  }
  return total;
}

/** The claim reserve (runner.ts claimByMemory): `room` reads the container's memory (`read`) and answers how many MiB the
 *  runner may still claim before MEMORY_REFUSE_PCT of its limit (the least of every limited level's: a container's own, a
 *  pod's), once the runs still starting grew to their weight;
 *  `claimed` reserves a run's weight as its claim lands. A run still starting is one claimed in the last `holdMs` that its
 *  runner still holds (`held`, by run id) and that has not sent its first model request (StartingRun.asked). Each reserves
 *  what it has not grown into: its weight less what its tree holds now (`grown`, treeBytes of its process; nothing before
 *  its process runs), since what it holds already is in the container's memory. The trees are read before the container,
 *  so what they grow by between the two reads is counted once, never left out. Undefined (no reserve) when the memory
 *  cannot be read. */
export function claimReserve({ read = containerMemory, now = Date.now, holdMs = MEMORY_RESERVE_MS, grown = (root) => treeBytes(root) }: { read?: () => ContainerMemory | undefined; now?: () => number; holdMs?: number; grown?: (root: number) => number | undefined } = {}): {
  room(held: ReadonlyMap<string, StartingRun | undefined>): number | undefined;
  claimed(runId: string, mib: number): void;
} {
  /** Each run still starting: its weight (bytes) and when it was claimed. */
  const starting = new Map<string, { bytes: number; at: number }>();
  /** Whether the last room read the container's memory: no run reserves where it can't be read. */
  let readable = false;
  return {
    room(held) {
      const cutoff = now() - holdMs;
      let reserved = 0;
      for (const [runId, run] of starting) {
        const state = held.get(runId);
        if (run.at <= cutoff || !held.has(runId) || state?.asked === true) {
          starting.delete(runId);
          continue;
        }
        let has = 0;
        if (state?.root !== undefined) {
          try {
            has = grown(state.root) ?? 0;
          } catch {
            has = 0;
          }
        }
        reserved += Math.max(0, run.bytes - has);
      }
      let memory: ContainerMemory | undefined;
      try {
        memory = read();
      } catch {
        memory = undefined;
      }
      readable = memory !== undefined;
      if (memory === undefined) return undefined;
      // The least room of every level with a limit (ContainerMemory.limitAt): the fullest by share may be a pod's with
      // more bytes to spare than its container has under its own limit, and a run's growth is charged to both.
      const share = MEMORY_REFUSE_PCT / 100;
      let room = share * memory.limitBytes - memory.usedBytes;
      for (const [level, used] of memory.usedAt ?? []) {
        const limit = memory.limitAt?.get(level);
        if (limit !== undefined) room = Math.min(room, share * limit - used);
      }
      return (room - reserved) / MIB;
    },
    claimed(runId, mib) {
      if (!readable || !(mib > 0)) return;
      starting.set(runId, { bytes: mib * MIB, at: now() });
    },
  };
}

/** The cgroup v2 memory.events files the runner's memory is told in, under the mount `root`: its own cgroup's (oom_kill
 *  counts a process of its own killed by the OOM kill, wherever its limit was reached) and each parent's with a limit of
 *  its own (max counts each time a charge reached that limit). None under cgroup v1. */
export function memoryEventFiles(root: string = CGROUP_ROOT, read: (path: string) => string = (path) => readFileSync(path, "utf8"), membership: () => string = () => readFileSync(SELF_CGROUP, "utf8")): string[] {
  let path: string | undefined;
  try {
    path = cgroupPaths(membership()).v2;
  } catch {
    return [];
  }
  if (path === undefined) return [];
  const files: string[] = [];
  for (const [i, dir] of cgroupDirs(path).entries()) {
    try {
      read(`${root}${dir}/memory.events`);
      if (i === 0 || bytesOf(read(`${root}${dir}/memory.max`)) !== undefined) files.push(`${root}${dir}/memory.events`);
    } catch {
      // No such file at this level: none to watch there.
    }
  }
  return files;
}

/** How many of its own processes the OOM kill has ended in the runner's cgroup: memory.events' oom_kill (cgroup v2, its
 *  cgroup's and below), else memory.oom_control's (cgroup v1); undefined where neither can be read. */
export function oomKills(root: string = CGROUP_ROOT, read: (path: string) => string = (path) => readFileSync(path, "utf8"), membership: () => string = () => readFileSync(SELF_CGROUP, "utf8")): number | undefined {
  let paths: { v2?: string; v1?: string } = {};
  try {
    paths = cgroupPaths(membership());
  } catch {
    // No membership: the mount alone.
  }
  const field = (file: string): number | undefined => {
    try {
      const value = /^oom_kill (\d+)$/m.exec(read(file))?.[1];
      return value === undefined ? undefined : Number(value);
    } catch {
      return undefined;
    }
  };
  if (paths.v2 !== undefined || paths.v1 === undefined) {
    const v2 = field(`${root}${cgroupDirs(paths.v2)[0]}/memory.events`);
    if (v2 !== undefined) return v2;
  }
  return field(`${root}/memory${cgroupDirs(paths.v1)[0]}/memory.oom_control`);
}

/** Whether the OOM kill at the runner's limit ends every process of its cgroup at once (cgroup v2 memory.oom.group 1 at
 *  its own cgroup or a parent's with a limit; Kubernetes sets it on each container since 1.28): then no score keeps the
 *  runner, and only the claim reserve and the end at MEMORY_END_PCT do. Undefined where it cannot be read. */
export function oomGroup(root: string = CGROUP_ROOT, read: (path: string) => string = (path) => readFileSync(path, "utf8"), membership: () => string = () => readFileSync(SELF_CGROUP, "utf8")): boolean | undefined {
  let path: string | undefined;
  try {
    path = cgroupPaths(membership()).v2;
  } catch {
    return undefined;
  }
  if (path === undefined) return undefined;
  let seen: boolean | undefined;
  for (const dir of cgroupDirs(path)) {
    try {
      const group = read(`${root}${dir}/memory.oom.group`).trim() === "1";
      seen = (seen ?? false) || group;
    } catch {
      // None at this level.
    }
  }
  return seen;
}

// ---------------------------------------------------------------------------------------------------------------------
// The end at MEMORY_END_PCT. The claim pause keeps new runs off a full runner, but the runs it holds still grow, and at its
// limit the container's OOM kill ends every one of them at once. From MEMORY_END_PCT the runner ends one run itself, the
// one whose harness holds the most memory, so the rest go on: never while the last one ended is still going (its
// processes exiting, their memory being freed), and only on a fresh read of the container's memory after it; the next
// once that read saw the last end's memory freed, else MEMORY_END_PACE_MS after it.

/** From this share of its limit, in percent, a runner ends the run using the most memory (memoryEnder). */
export const MEMORY_END_PCT = 92;

/** At most one run ended for memory in this long, ms, unless the last end's memory was seen freed (memoryEnder): the
 *  memory a run's end frees takes time to show in the cgroup. */
export const MEMORY_END_PACE_MS = 60_000;

/** How often a runner reads its container's memory for the end while it holds less than MEMORY_WATCH_PCT, ms. */
export const MEMORY_END_EVERY_MS = 5_000;

/** From this share of its limit, in percent, a runner reads its container's memory for the end every
 *  MEMORY_WATCH_EVERY_MS: a harness's CLI grows by hundreds of MiB in a few seconds as it starts, faster than the
 *  MEMORY_END_EVERY_MS poll sees it from 75% to the limit. */
export const MEMORY_WATCH_PCT = 75;

/** How often a runner reads its container's memory for the end from MEMORY_WATCH_PCT, ms: three small files a read. */
export const MEMORY_WATCH_EVERY_MS = 250;

/** The least time between two reads a memory.events change starts (startMemoryEnder), ms: at its limit the kernel
 *  changes the file at each charge it reclaims for. */
export const MEMORY_EVENT_GAP_MS = 100;

/** A process on this machine as its runner reads it for a run's memory (procRows): its pid, its parent's, its process
 *  group, its uid, and the memory it holds that a run's end frees, bytes (`memBytes`: its anonymous and shared memory, as
 *  its status says them; memOf reads its share of them for the processes of a run). */
/** A process's place in the tree: its pid, its parent's, its group's. */
export interface TreeRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

export interface ProcRow extends TreeRow {
  readonly uid: number;
  readonly memBytes: number;
}

/** A process's memory as a run's (memOf), kB, from /proc/<pid>/smaps_rollup's `Pss_Anon` and `Pss_Shmem`: its
 *  anonymous memory and its share of the shared memory it maps, a page N processes share counted 1/N in each, so a tree's
 *  sum counts each page once (a browser's renderers sharing memory, never N times). A file it maps (model weights, a big
 *  tree read) is the page cache's, not counted: the container's memory leaves out what the kernel can drop, and an end
 *  frees none of it. Where smaps_rollup can't be read (another user's process, or a kernel without those fields), its
 *  status's `RssAnon` and `RssShmem`. Undefined for a process with neither (a kernel thread, a zombie). */
export function memKbOf(rollup: string | undefined, status: string): number | undefined {
  const field = (text: string | undefined, name: string) => {
    const kb = text === undefined ? undefined : new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, "m").exec(text)?.[1];
    return kb === undefined ? undefined : Number(kb);
  };
  const pssAnon = field(rollup, "Pss_Anon");
  const pssShmem = field(rollup, "Pss_Shmem");
  if (pssAnon !== undefined && pssShmem !== undefined) return pssAnon + pssShmem;
  const anon = field(status, "RssAnon");
  const shmem = field(status, "RssShmem");
  return anon === undefined ? undefined : anon + (shmem ?? 0);
}

/** Every process under `root` (procfs) the runner can read: /proc/<pid>/stat's parent and process group (the two fields
 *  after the state, past the command's closing parenthesis, which may hold spaces), and /proc/<pid>/status's real uid and
 *  memory (memKbOf of its status alone: smaps_rollup walks a process's every mapping, seconds over a machine's processes,
 *  so memOf reads it for a run's processes alone). A process gone while it is read, or one with no memory of its own (a
 *  kernel thread, a zombie), is left out. A machine with no procfs
 *  to list (macOS) has none. */
export function procRows(root: string = "/proc", read: (path: string) => string = (path) => readFileSync(path, "utf8"), list: () => readonly string[] = () => readdirSync(root)): ProcRow[] {
  const rows: ProcRow[] = [];
  let names: readonly string[];
  try {
    names = list();
  } catch {
    return rows;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = read(`${root}/${name}/stat`);
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(after[1]);
      const pgid = Number(after[2]);
      const status = read(`${root}/${name}/status`);
      const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
      const memKb = memKbOf(undefined, status);
      if (!Number.isInteger(ppid) || !Number.isInteger(pgid) || !Number.isInteger(uid) || memKb === undefined || !Number.isFinite(memKb)) continue;
      rows.push({ pid: Number(name), ppid, pgid, uid, memBytes: memKb * 1024 });
    } catch {
      // Gone while read, or not readable: not one of a run's.
    }
  }
  return rows;
}

/** A run's process's memory, bytes: its share of its anonymous and shared memory (memKbOf of its smaps_rollup), else
 *  procRows' figure from its status (another user's process, or a kernel without the fields). Read for the processes of a
 *  run alone, as its end is chosen. */
export function memOf(row: ProcRow, root: string = "/proc", read: (path: string) => string = (path) => readFileSync(path, "utf8")): number {
  let rollup: string | undefined;
  try {
    rollup = read(`${root}/${row.pid}/smaps_rollup`);
  } catch {
    return row.memBytes;
  }
  const kb = memKbOf(rollup, "");
  return kb === undefined || !Number.isFinite(kb) ? row.memBytes : kb * 1024;
}

/** Where a run's processes are, as its loop knows them (Loop.processes): the tree under its own process, `root` (process
 *  isolation), or every process of its slot's uid while it holds the slot (uid isolation). */
export type RunProcesses = { readonly root: number } | { readonly uid: number };

/** The processes of `rows` that are `scope`'s: every process of its uid; or its root, every process descended from it
 *  (by parent), and every process in a group one of those leads. A harness host starts its CLI in a session of its own
 *  (setsid), and the tools that CLI starts stay in that CLI's group: they are the run's though they left the root's group.
 *  A process whose parent exited is the root's child (the run's process is its tree's subreaper, subreaper.ts), so a
 *  daemon that forked twice, or a tool left behind by a shell that exited with its group, is still found by parent. Once
 *  the root itself has exited, its orphans are init's: only those in a group of a process still found are reached. */
export function processesOf(scope: RunProcesses, rows: readonly ProcRow[]): ProcRow[] {
  if ("uid" in scope) return rows.filter((row) => row.uid === scope.uid);
  return treeUnder(scope.root, rows);
}

/** The tree under `root`, `root` among it (processesOf's): each process by its parent, a group's members under its leader
 *  unless the leader is their parent already. */
export function treeUnder<R extends TreeRow>(root: number, rows: readonly R[]): R[] {
  const byPid = new Map<number, R>();
  const under = new Map<number, R[]>();
  const add = (key: number, row: R) => under.set(key, [...(under.get(key) ?? []), row]);
  for (const row of rows) {
    byPid.set(row.pid, row);
    add(row.ppid, row);
    if (row.pgid !== row.ppid && row.pgid !== row.pid) add(row.pgid, row);
  }
  const mine = new Map<number, R>();
  const top = byPid.get(root);
  if (top) mine.set(top.pid, top);
  const next = [root];
  for (let pid = next.pop(); pid !== undefined; pid = next.pop()) {
    for (const row of under.get(pid) ?? []) {
      if (mine.has(row.pid)) continue;
      mine.set(row.pid, row);
      next.push(row.pid);
    }
  }
  return [...mine.values()];
}

/** How many /proc/<pid>/stat files treeRows reads at once. */
const TREE_READS = 64;

/** The read errors that mean the process is gone: any other (EMFILE, ENFILE, EACCES, EIO) leaves a live process unread. */
const GONE = new Set(["ENOENT", "ESRCH"]);

/** Every live process's parent and group, from its /proc/<pid>/stat alone, read off the event loop (a batch at a time):
 *  what a kill needs of the tree (treeUnder), where procRows reads each process's status too and blocks the loop the
 *  while (a second or so on a host of 3,000 processes). A vanished process is left out, and a zombie (state Z or X): it
 *  is dead, and its parent (a run's process holds the orphans of its tree, never reaping them) may hold it for good. A
 *  read refused for another reason (out of file descriptors) is tried once more after the rest; what still fails, and a
 *  /proc that can't be listed, is said once in `warn`, as a kill that reads this may miss those processes. */
export async function treeRows(
  root: string = "/proc",
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
  list: () => Promise<readonly string[]> = () => readdir(root),
  warn: (line: string) => void = () => {},
): Promise<TreeRow[]> {
  let names: readonly string[];
  try {
    names = (await list()).filter((name) => /^\d+$/.test(name));
  } catch (error) {
    warn(`could not list ${root}: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
  const rows: TreeRow[] = [];
  const refused = new Map<string, string>();
  const one = async (name: string): Promise<void> => {
    try {
      const stat = await read(`${root}/${name}/stat`);
      const after = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(after[1]);
      const pgid = Number(after[2]);
      refused.delete(name);
      if (after[0] === "Z" || after[0] === "X") return;
      if (Number.isInteger(ppid) && Number.isInteger(pgid)) rows.push({ pid: Number(name), ppid, pgid });
    } catch (error) {
      const code = String((error as { code?: unknown }).code ?? "");
      if (GONE.has(code)) refused.delete(name);
      else refused.set(name, code || (error instanceof Error ? error.message : String(error)));
    }
  };
  for (let at = 0; at < names.length; at += TREE_READS) await Promise.all(names.slice(at, at + TREE_READS).map(one));
  for (const name of [...refused.keys()]) await one(name);
  if (refused.size > 0) warn(`${refused.size} of ${names.length} processes' /proc stat could not be read (${[...new Set(refused.values())].join(", ")})`);
  return rows.sort((a, b) => a.pid - b.pid);
}

/** How a run its runner ended for memory ended (EndableRun.end): `failed`, in the cause's words; `stopped` or
 *  `cancelled`, its processes killed for memory but its end a person's stop or cancel that was waiting (theirs, never
 *  retried); false, on its own terms before the end took (its processes not killed for it). */
export type MemoryEndAs = "failed" | "stopped" | "cancelled" | false;

/** A run its runner may end for memory (Runner.endable): `processes`, where its processes are (undefined while it has
 *  none of its own: not started, exited, or a loop in the runner's process), and `end`, which ends the run in `cause`'s
 *  words and resolves once it is gone, with how it ended (MemoryEndAs). */
export interface EndableRun {
  readonly runId: string;
  processes(): RunProcesses | undefined;
  end(cause: string): Promise<MemoryEndAs>;
}

const MIB = 1024 * 1024;

/** The words a run ended for memory ends in, on its timeline: by whom, why, and the figures that chose it. */
export const memoryEndCause = (memPct: number, memBytes: number): string =>
  `ended by the platform: this run's machine reached ${memPct}% of its memory limit, and this run was using the most of it (${Math.round(memBytes / MIB)} MiB), so it was ended before the machine ran out of memory and every run on it ended with it.`;

/** After an end, the memory read next must have fallen by at least this share of what the ended run held, or the runner
 *  ends no more until its memory is below MEMORY_END_PCT: what holds it is not the runs' (memoryEnder). */
export const MEMORY_END_FREED_SHARE = 0.5;

/** What an end freed is the least of this many reads after it (memoryEnder): the first, read once its processes are gone,
 *  and one more for memory the cgroup counts late. A dip later in the pace (another run ending on its own) is not the
 *  end's. */
export const MEMORY_END_FREED_READS = 2;

/** Why the runner holds its end while its memory is at MEMORY_END_PCT or more, each said once (`runner_memory_end_held`)
 *  from the memory reaching MEMORY_END_PCT or an end, until the memory is below it or the next end:
 *  - `not_freed`: the last end did not free the memory its run held, so what holds it is not a run's;
 *  - `none_covers`: no run holds as much as the memory over MEMORY_END_PCT, so no one end brings it back below;
 *  - `none_seen`: runs with processes of their own are held, but none of their processes can be read (a /proc that hides
 *    other users' processes). */
export type MemoryEndHeld = "not_freed" | "none_covers" | "none_seen";

type EndBaseline = Pick<ContainerMemory, "usedBytes" | "level"> & { readonly memBytes: number };
type WalkHold = { readonly why: Exclude<MemoryEndHeld, "not_freed">; readonly at: number; readonly most: number };

/** The end timestamp survives ordinary expiry in case the clock moves back. Two samples with a large enough drop release it early. */
type MemoryEndState = { readonly lastEndAt?: number } & (
  | { readonly kind: "selecting" }
  | { readonly kind: "ending"; readonly baseline: EndBaseline }
  | { readonly kind: "measuring"; readonly baseline: EndBaseline; readonly reads: number; readonly lowest?: number }
  | { readonly kind: "blocked" }
  | { readonly kind: "cooling"; readonly hold?: WalkHold }
);

type MemoryEndEvent =
  | { readonly kind: "chosen"; readonly baseline: EndBaseline }
  | { readonly kind: "settled"; readonly baseline: EndBaseline; readonly as: MemoryEndAs; readonly at: number }
  | { readonly kind: "sample"; readonly used: number | undefined }
  | { readonly kind: "release-pace" }
  | { readonly kind: "selection"; readonly low: boolean; readonly keepWalk: boolean }
  | { readonly kind: "walk-held"; readonly hold: WalkHold };

const freedBytes = (baseline: EndBaseline, lowest: number): number => baseline.usedBytes - lowest;

/** Undefined refuses a move. The caller installs a chosen end before invoking its callback. */
export function moveMemoryEnd(state: MemoryEndState, event: MemoryEndEvent): MemoryEndState | undefined {
  const history = state.lastEndAt === undefined ? {} : { lastEndAt: state.lastEndAt };
  switch (event.kind) {
    case "chosen":
      return state.kind === "selecting" ? { kind: "ending", baseline: event.baseline } : undefined;
    case "settled":
      if (state.kind !== "ending" || state.baseline !== event.baseline) return undefined;
      return event.as === false
        ? { kind: "cooling", lastEndAt: event.at }
        : { kind: "measuring", lastEndAt: event.at, baseline: state.baseline, reads: 0 };
    case "sample": {
      if (state.kind !== "measuring") return undefined;
      if (state.reads >= MEMORY_END_FREED_READS) return state;
      const { used } = event;
      const lowest = used !== undefined && (state.lowest === undefined || used < state.lowest) ? used : state.lowest;
      return { ...state, reads: state.reads + 1, ...(lowest === undefined ? {} : { lowest }) };
    }
    case "release-pace": {
      if (state.kind !== "measuring" || state.lastEndAt === undefined || state.reads < MEMORY_END_FREED_READS || state.lowest === undefined) return undefined;
      const { baseline, lowest } = state;
      if (!(freedBytes(baseline, lowest) >= MEMORY_END_FREED_SHARE * baseline.memBytes)) return undefined;
      const { lastEndAt: _released, ...measured } = state;
      return measured;
    }
    case "selection":
      if (state.kind === "ending") return undefined;
      if (event.low) return { kind: "selecting", ...history };
      if (state.kind === "blocked" || (state.kind === "cooling" && state.hold && event.keepWalk)) return state;
      if (state.kind === "measuring" && state.lowest !== undefined &&
          freedBytes(state.baseline, state.lowest) < MEMORY_END_FREED_SHARE * state.baseline.memBytes) return { kind: "blocked", ...history };
      return { kind: "selecting", ...history };
    case "walk-held":
      return state.kind === "selecting" ? { kind: "cooling", hold: event.hold, ...history } : undefined;
  }
}

/** The runner's end at MEMORY_END_PCT: `check` reads the container's memory (`read`) and, from MEMORY_END_PCT, ends the
 *  run among `runs` whose processes (`procs`, processesOf each run's) hold the most, when that is at least the memory over
 *  MEMORY_END_PCT; a `runner_memory_end` line once its processes were killed so (`as`: failed, or the person's stop or
 *  cancel that took its end; none when it ended on its own terms first), and `ends`, how many ended failed so. It ends
 *  none while the last one is still ending; none within `paceMs` of the last one's end until the first
 *  MEMORY_END_FREED_READS reads after it saw MEMORY_END_FREED_SHARE of its run's memory freed (the pace is over then);
 *  and none once an end freed less than that, until the memory is below MEMORY_END_PCT again; a
 *  `runner_memory_end_held` line says why it holds, once per reason. It reads no process while no run has processes of
 *  its own, while an end that freed nothing holds it, and at most once each `paceMs` while no run's processes can be read
 *  or none covers the memory over MEMORY_END_PCT. A read that throws ends nothing. `last` is the memory it read last
 *  (startMemoryEnder's pace). */
export function memoryEnder({ read, runs, procs = () => procRows(), mem = (row) => memOf(row), write, runner, now = Date.now, paceMs = MEMORY_END_PACE_MS }: { read: () => ContainerMemory | undefined; runs: () => readonly EndableRun[]; procs?: () => readonly ProcRow[]; mem?: (row: ProcRow) => number; write: (line: string) => void; runner: string; now?: () => number; paceMs?: number }): { check(): Promise<void>; ends(): number; last(): ContainerMemory | undefined } {
  let lastRead: ContainerMemory | undefined;
  const fresh = (): ContainerMemory | undefined => (lastRead = read());
  let state: MemoryEndState = { kind: "selecting" };
  const move = (event: MemoryEndEvent): MemoryEndState | undefined => {
    const next = moveMemoryEnd(state, event);
    if (next !== undefined) state = next;
    return next;
  };
  let ended = 0;
  /** The reason last said since the memory reached MEMORY_END_PCT or the last end. */
  let said: MemoryEndHeld | undefined;
  const say = (line: string) => {
    try {
      write(line);
    } catch {
      // A line it could not write never holds the end back.
    }
  };
  const held = (why: MemoryEndHeld, memory: ContainerMemory, most = 0): undefined => {
    if (said !== why) say(logLine("runner_memory_end_held", { runner, why, mem_mib: Math.round(memory.usedBytes / MIB), mem_limit_mib: Math.round(memory.limitBytes / MIB), mem_pct: Math.round(memoryPct(memory)), most_mib: Math.round(most / MIB) }));
    said = why;
    return undefined;
  };
  /** What `memory` reads at `last`'s cgroup level: the fullest level now may be another (a pod's, once its container's end
   *  freed it), and a level not read again tells nothing. */
  const usedAtLevel = (last: EndBaseline, memory: ContainerMemory): number | undefined =>
    last.level === memory.level ? memory.usedBytes : last.level === undefined ? undefined : memory.usedAt?.get(last.level);
  const keepFreed = (memory: ContainerMemory | undefined) => {
    if (state.kind === "measuring" && memory && state.reads < MEMORY_END_FREED_READS) {
      move({ kind: "sample", used: usedAtLevel(state.baseline, memory) });
    }
  };
  const pick = (): { run: EndableRun; memBytes: number; memory: ContainerMemory } | undefined => {
    const memory = fresh();
    if (memory === undefined) return undefined;
    keepFreed(memory);
    const low = memoryPct(memory) < MEMORY_END_PCT;
    const keepWalk = !low && state.kind === "cooling" && state.hold !== undefined && now() - state.hold.at < paceMs;
    const next = move({ kind: "selection", low, keepWalk });
    if (low) {
      said = undefined;
      return undefined;
    }
    if (next?.kind === "blocked") return held("not_freed", memory);
    if (next?.kind === "cooling" && next.hold) return held(next.hold.why, memory, next.hold.most);
    if (next?.kind !== "selecting") return undefined;
    const scoped = runs().flatMap((run) => {
      const scope = run.processes();
      return scope ? [{ run, scope }] : [];
    });
    if (scoped.length === 0) return undefined;
    const rows = procs();
    let most: { run: EndableRun; memBytes: number; memory: ContainerMemory } | undefined;
    for (const { run, scope } of scoped) {
      const memBytes = processesOf(scope, rows).reduce((sum, row) => sum + mem(row), 0);
      if (memBytes > 0 && (most === undefined || memBytes > most.memBytes)) most = { run, memBytes, memory };
    }
    if (!most) {
      move({ kind: "walk-held", hold: { why: "none_seen", at: now(), most: 0 } });
      return held("none_seen", memory);
    }
    const over = memory.usedBytes - (MEMORY_END_PCT / 100) * memory.limitBytes;
    if (most.memBytes < over) {
      move({ kind: "walk-held", hold: { why: "none_covers", at: now(), most: most.memBytes } });
      return held("none_covers", memory, most.memBytes);
    }
    return most;
  };
  return {
    ends: () => ended,
    last: () => lastRead,
    check() {
      if (state.kind === "ending") return Promise.resolve();
      if (state.lastEndAt !== undefined && now() - state.lastEndAt < paceMs) {
        try {
          if (state.kind === "measuring" && state.reads < MEMORY_END_FREED_READS) keepFreed(fresh());
        } catch {
          // A read that failed keeps nothing.
        }
        // With enough freed in the first two reads, a burst can get the next end without waiting a minute.
        if (!move({ kind: "release-pace" })) return Promise.resolve();
      }
      let most: ReturnType<typeof pick>;
      try {
        most = pick();
      } catch {
        most = undefined;
      }
      if (!most) return Promise.resolve();
      const { run, memBytes, memory } = most;
      const pct = Math.round(memoryPct(memory));
      const baseline: EndBaseline = { usedBytes: memory.usedBytes, level: memory.level, memBytes };
      if (!move({ kind: "chosen", baseline })) return Promise.resolve();
      let as: MemoryEndAs = false;
      return (async () => {
        as = await run.end(memoryEndCause(pct, memBytes));
        if (as === false) return;
        if (as === "failed") ended += 1;
        said = undefined;
        say(logLine("runner_memory_end", { runner, run: run.runId, as, run_mib: Math.round(memBytes / MIB), mem_mib: Math.round(memory.usedBytes / MIB), mem_limit_mib: Math.round(memory.limitBytes / MIB), mem_pct: pct }));
      })()
        .catch(() => undefined)
        // The pace starts when the end settles, once its processes are gone.
        .finally(() => { move({ kind: "settled", baseline, as, at: now() }); });
    },
  };
}

/** A watch of `files` (memoryEventFiles) that calls `changed` at each change the kernel tells (inotify: cgroup v2 tells a
 *  memory.events change as a modification). A file that can't be watched is left out: the poll still reads it. */
export type WatchFiles = (files: readonly string[], changed: () => void) => { close(): void };

const watchFiles: WatchFiles = (files, changed) => {
  const watchers: FSWatcher[] = [];
  for (const file of files) {
    try {
      const watcher = watch(file, { persistent: false }, () => changed());
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      // Not watchable here (no inotify, a cgroup v1 file): polled alone.
    }
  }
  return { close: () => watchers.forEach((watcher) => watcher.close()) };
};

/** A hook for startMemoryEnder's onRead: says each OOM kill the kernel made in the runner's cgroup since the last read
 *  (oomKills: memory.events oom_kill under cgroup v2, memory.oom_control under v1), as a runner_oom_kill line (warn) with
 *  what the container held, so a run that died of it is seen on the runner's log. Silent where the count can't be read. */
export function oomKillTeller({ runner, write, read = containerMemory, count = () => oomKills() }: { runner: string; write: (line: string) => void; read?: () => ContainerMemory | undefined; count?: () => number | undefined }): () => void {
  let kills = count();
  return () => {
    const now = count();
    if (now === undefined) return;
    if (kills !== undefined && now > kills) {
      const memory = read();
      write(logLine("runner_oom_kill", { runner, oom_kills: now, killed: now - kills, ...(memory ? { mem_mib: Math.round(memory.usedBytes / MIB), mem_limit_mib: Math.round(memory.limitBytes / MIB), mem_pct: Math.round(memoryPct(memory)) } : {}) }));
    }
    kills = now;
  };
}

/** memoryEnder, checked every `everyMs` while the container holds less than MEMORY_WATCH_PCT of its limit (or its memory
 *  can't be read) and every `watchMs` from it; and at once (at most once each MEMORY_EVENT_GAP_MS) when the kernel changes
 *  one of `events` (memoryEventFiles: a charge that reached a limit, an OOM kill), until stopped. One check at a time:
 *  the next is timed from the last one's close. `onRead`: called at each check and each change told, before the check
 *  (oomKillTeller's), so what it reads is read on every poll even where no file is watched (cgroup v1, no inotify). */
export function startMemoryEnder(options: Parameters<typeof memoryEnder>[0] & { everyMs?: number; watchMs?: number; events?: readonly string[]; watcher?: WatchFiles; onRead?: () => void }): { stop(): void; ends(): number } {
  const ender = memoryEnder(options);
  const everyMs = options.everyMs ?? MEMORY_END_EVERY_MS;
  const watchMs = options.watchMs ?? MEMORY_WATCH_EVERY_MS;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let lastEventAt = -Infinity;
  const next = () => {
    if (stopped) return;
    const last = ender.last();
    const fast = last !== undefined && memoryPct(last) >= MEMORY_WATCH_PCT;
    clearTimeout(timer);
    timer = setTimeout(run, fast ? watchMs : everyMs);
    timer.unref?.();
  };
  const told = () => {
    try {
      options.onRead?.();
    } catch {
      // A caller's hook never holds the check back.
    }
  };
  function run(): void {
    if (stopped || running) return;
    told();
    running = ender
      .check()
      .catch(() => undefined)
      .finally(() => {
        running = undefined;
        next();
      });
  }
  const watched = (options.watcher ?? watchFiles)(options.events ?? [], () => {
    told();
    const at = Date.now();
    if (at - lastEventAt < MEMORY_EVENT_GAP_MS) return;
    lastEventAt = at;
    run();
  });
  next();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
      watched.close();
    },
    ends: ender.ends,
  };
}
