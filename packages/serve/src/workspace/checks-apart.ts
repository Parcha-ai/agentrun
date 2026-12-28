// The check of a big file for what the runner keeps secret (held-files.ts), in a process of its own beside the runner,
// one at a time over all the runner's runs. The runner's own worker keeps the small ones: a small file never waits behind
// a big one, and what a big check takes in memory is not the runner's.
//
// - Turns: the next check is of the run whose last one started longest ago, so a run with many big files does not keep
//   the others' waiting for all of them.
// - Room: a check starts only while the memory it shares is held below MEMORY_REFUSE_PCT, the mark at which the runner
//   takes no more runs, and is ended at that mark; that is read every APART_READ_MS. One that has waited half its time
//   starts below MEMORY_END_PCT, and is ended there: a runner that stays between the two still saves files. No size is
//   refused for its size.
// - The runner's end at MEMORY_END_PCT (memory-pressure.ts memoryEnder) ends the check before any run (endCheckApart).
//   That and the marks above are what keep the runner: the process asks to be the kernel's first for an OOM kill
//   (held-cut-worker.ts), but where its user can't read node, as in the image, it can't raise its score (oom-score.ts).
// - The process is handed the values and the file over its channel alone, never as an argument, in its environment (it has
//   none) or in a file.
// - Fail closed: a check ended, late, failed, or whose process went without a whole answer is refused. Refusing says
//   nothing of the file: the run goes on, told its file was not written.
import { type ChildProcess, fork } from "node:child_process";
import { freemem, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { type ContainerMemory, containerMemory, MEMORY_END_PCT, MEMORY_REFUSE_PCT, memoryPct } from "../runner/memory-pressure.js";
import { serveFile } from "../serve-file.js";
import { syncTally } from "./sync-tally.js";

/** The longest file, in bytes (or characters), the runner's own worker checks. A longer one is checked apart. */
export const APART_BYTES = 1024 * 1024;
/** How often the container's memory is read while a check runs, or waits for room, ms: a few small files. */
export const APART_READ_MS = 100;
/** How long the runner's end for memory waits for an ended check's process to be gone, ms, before it may end a run. */
export const APART_GONE_MS = 5_000;

/** The machine's memory, read on Linux alone: its figure counts what it can take back from its caches. Undefined elsewhere. */
export const machineMemory = (): ContainerMemory | undefined => (process.platform === "linux" ? { usedBytes: totalmem() - freemem(), limitBytes: totalmem() } : undefined);

/** The memory a check shares: its container's where that has a limit of its own, below what the machine has. The machine's
 *  else, never beside such a limit: what others hold of it is not the runner's to wait for. With neither to read a check
 *  runs without the marks. */
export const sharedMemory = (container: ContainerMemory | undefined, machine: ContainerMemory | undefined): ContainerMemory | undefined =>
  container !== undefined && (machine === undefined || container.limitBytes < machine.limitBytes) ? container : machine;

/** The memory a check shares and the check's file, as read here (a test sets others). */
export const apartWith: { memory: () => ContainerMemory | undefined; file: () => URL } = {
  memory: () => sharedMemory(containerMemory(), machineMemory()),
  file: () => serveFile("dist/workspace/held-cut-worker.js"),
};

type Waiting = {
  readonly owner: object;
  readonly job: object;
  /** When it has waited half its time, ms since the epoch: it no longer waits for MEMORY_REFUSE_PCT. */
  readonly half: number;
  readonly resolve: (reply: unknown) => void;
  readonly reject: (why: string, own?: boolean) => void;
  /** As it was asked no other check was at work or waiting, and there was room. */
  atOnce?: true;
  /** When its process was started (performance.now()); none while it waits. */
  begunAt?: number;
  timer?: NodeJS.Timeout;
};
type Running = { readonly check: Waiting; readonly child: ChildProcess; watch?: NodeJS.Timeout; endedAt?: number; settled?: true };

const waiting: Waiting[] = [];
let running: Running | undefined;
let roomTimer: NodeJS.Timeout | undefined;
/** When each run's last check started, as a count: the run with the least is next. */
const started = new WeakMap<object, number>();
let starts = 0;

/** How much of the memory a check shares is held, percent; 0 where it can't be read, as the runner's claims have it. */
function heldPct(): number {
  try {
    const memory = apartWith.memory();
    return memory === undefined ? 0 : memoryPct(memory);
  } catch {
    return 0;
  }
}

/** `run`'s check settled once, and its process ended: the next starts when that process is gone. */
function settle(run: Running, reply: { value: unknown } | { why: string; spent?: true }): void {
  if (run.settled) return;
  run.settled = true;
  clearInterval(run.watch);
  clearTimeout(run.check.timer);
  run.endedAt = Date.now();
  run.child.kill("SIGKILL");
  if ("why" in reply) run.check.reject(reply.why, reply.spent === true && run.check.atOnce === true);
  else run.check.resolve(reply.value);
}

function pump(): void {
  if (running || waiting.length === 0) return;
  const pct = heldPct();
  const ready = pct < MEMORY_REFUSE_PCT ? waiting : pct < MEMORY_END_PCT ? waiting.filter((check) => Date.now() >= check.half) : [];
  if (ready.length === 0) {
    roomTimer ??= setTimeout(() => {
      roomTimer = undefined;
      pump();
    }, APART_READ_MS);
    return;
  }
  const next = ready.reduce((least, one) => ((started.get(one.owner) ?? 0) < (started.get(least.owner) ?? 0) ? one : least));
  waiting.splice(waiting.indexOf(next), 1);
  started.set(next.owner, ++starts);
  let child: ChildProcess;
  try {
    // No environment and none of the runner's flags: it needs none, and either could hold what is the runner's.
    child = fork(fileURLToPath(apartWith.file()), [], { execArgv: [], env: {}, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] });
  } catch (error) {
    clearTimeout(next.timer);
    next.reject(`its process could not be started (${error instanceof Error ? error.name : "error"})`);
    return pump();
  }
  next.begunAt = performance.now();
  const run: Running = (running = { check: next, child });
  const gone = (why: string): void => {
    settle(run, { why });
    if (running !== run) return;
    running = undefined;
    pump();
  };
  child.on("message", (reply) => settle(run, { value: reply }));
  child.on("exit", () => gone("its process stopped"));
  child.on("error", () => (child.pid === undefined ? gone("its process could not be started") : settle(run, { why: "its process failed" })));
  child.send(next.job as never, (error) => void (error && settle(run, { why: "its process could not take it" })));
  const mark = pct < MEMORY_REFUSE_PCT ? MEMORY_REFUSE_PCT : MEMORY_END_PCT;
  run.watch = setInterval(() => void (heldPct() < mark || settle(run, { why: "the runner's memory ran short", spent: true })), APART_READ_MS);
}

/** `job`, of `bytes`, answered by a process of its own in `owner`'s turn, or rejected with why it was not, within `ms`, its wait for
 *  its turn and for room included. The answer is as the process sent it: its caller reads whether it is whole. `own`: the
 *  check started as it was asked and used up its time, or the memory there was, itself. */
export function checkApart(owner: object, job: object, bytes: number, ms: number, unserved: (why: string, own: boolean) => Error): Promise<unknown> {
  const askedAt = performance.now();
  syncTally.getStore()?.check();
  let check: Waiting;
  return new Promise((resolve, reject) => {
    check = { owner, job, half: Date.now() + ms / 2, resolve, reject: (why, own = false) => reject(unserved(why, own)) };
    check.timer = setTimeout(() => {
      const why = `it did not finish within ${ms} ms`;
      const at = waiting.indexOf(check);
      if (at >= 0) {
        waiting.splice(at, 1);
        check.reject(why);
      } else if (running?.check === check) settle(running, { why, spent: true });
    }, ms);
    // An ended check whose process is still going is no wait: only another check at work or waiting is, or no room.
    if (waiting.length === 0 && (running === undefined || running.settled) && heldPct() < MEMORY_REFUSE_PCT) check.atOnce = true;
    waiting.push(check);
    pump();
  }).finally(() => {
    const now = performance.now();
    const { begunAt } = check;
    syncTally.getStore()?.checked(bytes, (begunAt ?? now) - askedAt, begunAt === undefined ? undefined : now - begunAt);
  });
}

/** Ends the check running now for the runner's end at MEMORY_END_PCT, before any run is ended: true while its process is
 *  still there (at most APART_GONE_MS), since the memory it held may not be free yet. False when there is none. */
export function endCheckApart(): boolean {
  if (!running) return false;
  settle(running, { why: "the runner's memory ran short", spent: true });
  return Date.now() - running.endedAt! < APART_GONE_MS;
}

// A runner that exits takes the check with it.
process.once("exit", () => running?.child.kill("SIGKILL"));
