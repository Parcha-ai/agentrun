// Whether a process has no child left, for the one question Codex's words leave open: its code-mode host is app-server's
// child, and Codex answers a script the same way when that host has exited and when it lives and answered badly. Only a
// proof counts: a list that cannot be read whole, a process that is gone itself, or any child still running is "not known".
import { readdir, readFile } from "node:fs/promises";

/** How long a child that is ending is waited for: its pipes close, which Codex reads, before /proc says it has exited. */
export const CHILDLESS_WAIT_MS = 1_000;

/** Where processes are read (a test's seam): /proc. */
export interface ProcessTable {
  pids(): Promise<number[]>;
  /** The text of /proc/<pid>/stat; it rejects with ENOENT or ESRCH once the process is gone. */
  stat(pid: number): Promise<string>;
  /** The children the kernel lists for `pid`, where it keeps such a list. It can miss one while others end, so it says only
   *  that a child is there, never that none is. */
  listed?(pid: number): Promise<number[]>;
}
const PROC: ProcessTable = {
  pids: async () => (await readdir("/proc")).filter((name) => /^\d+$/.test(name)).map(Number),
  stat: (pid) => readFile(`/proc/${pid}/stat`, "utf8"),
  listed: async (pid) => {
    const lists = await Promise.all((await readdir(`/proc/${pid}/task`)).map((tid) => readFile(`/proc/${pid}/task/${tid}/children`, "utf8").catch(() => "")));
    return lists.flatMap((list) => list.split(" ").filter(Boolean).map(Number));
  },
};

interface Stat { state: string; ppid: number; start: string }
/** The fields after the command's name, which may hold spaces and parentheses: read after its last `)`. */
function parsed(text: string): Stat {
  const [state, ppid, ...rest] = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const start = rest[17];
  if (!state || !Number.isInteger(Number(ppid)) || start === undefined) throw new Error("a process's stat could not be read");
  return { state, ppid: Number(ppid), start };
}
const ended = (state: string): boolean => state === "Z" || state === "X";
const gone = (error: unknown): boolean => ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/** Whether `parent`, running all the while, has a child that runs now. Throws when that cannot be told. */
async function hasLiveChild(parent: number, table: ProcessTable): Promise<boolean> {
  const before = parsed(await table.stat(parent));
  if (ended(before.state)) throw new Error("the parent has exited");
  const stats = await Promise.all((await table.pids()).map((pid) => table.stat(pid).then(parsed, (error) => {
    if (gone(error)) return undefined;
    throw error;
  })));
  const after = parsed(await table.stat(parent));
  if (after.start !== before.start || ended(after.state)) throw new Error("the parent has exited");
  return stats.some((stat) => stat !== undefined && stat.ppid === parent && !ended(stat.state));
}

/** Whether a child of `parent`'s is plainly there still, from the kernel's own list: a few reads, where the proof that none is
 *  reads every process of the machine. False: look whole. */
async function listsLiveChild(parent: number, table: ProcessTable): Promise<boolean> {
  const pids = (await table.listed?.(parent).catch(() => [])) ?? [];
  const live = await Promise.all(pids.map((pid) => table.stat(pid).then(parsed).then((stat) => stat.ppid === parent && !ended(stat.state), () => false)));
  return live.includes(true);
}

/** True once `parent` is known to have no running child, looked at for up to `waitMs`. False: one still runs, or it cannot be told. */
export async function childless(parent: number, waitMs = CHILDLESS_WAIT_MS, table: ProcessTable = PROC): Promise<boolean> {
  const end = performance.now() + waitMs;
  try {
    for (let pause = 5; ; pause = Math.min(pause * 2, 100)) {
      if (!(await listsLiveChild(parent, table)) && !(await hasLiveChild(parent, table))) return true;
      if (performance.now() >= end) return false;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  } catch {
    return false;
  }
}
