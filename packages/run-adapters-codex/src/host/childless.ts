// Whether a process has no child left, for the one question Codex's words leave open: its code-mode host is app-server's
// child, and Codex answers a script the same way when that host has exited and when it lives and answered badly. Only a
// proof counts: a list that cannot be read whole, a process that is gone itself, or any child still running is "not known".
import { readdir, readFile } from "node:fs/promises";

/** How long a child that is ending is waited for: its pipes close, which Codex reads, before /proc says it has exited. */
export const CHILDLESS_WAIT_MS = 1_000;
/** How long the question may take in all. A look that begins as the wait ends may read every process of a busy machine, a few
 *  seconds; one that does not come back by then is "not known". */
export const CHILDLESS_LIMIT_MS = 15_000;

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

/** "none" is a proof; "running" was seen; "unknown" is a look that failed or did not come back in `limitMs`. */
export type Child = "none" | "running" | "unknown";
/** Whether `parent` has a running child: looked at until none is there, and once more after `waitMs`. A look that began before
 *  then may come back later with a child that has ended meanwhile, so it is no last word. */
export async function childOf(parent: number, waitMs = CHILDLESS_WAIT_MS, table: ProcessTable = PROC, limitMs = CHILDLESS_LIMIT_MS): Promise<Child> {
  const end = performance.now() + waitMs;
  const looks = async (): Promise<Child> => {
    for (let pause = 5; ; pause = Math.min(pause * 2, 100)) {
      const last = performance.now() >= end;
      if (!(await listsLiveChild(parent, table)) && !(await hasLiveChild(parent, table))) return "none";
      if (last) return "running";
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<Child>((resolve) => (timer = setTimeout(resolve, limitMs, "unknown")));
  try {
    return await Promise.race([looks().catch((): Child => "unknown"), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** True once `parent` is known to have no running child (childOf). False: one still runs, or it cannot be told. */
export const childless = async (...of: Parameters<typeof childOf>): Promise<boolean> => (await childOf(...of)) === "none";
