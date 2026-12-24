// The thread that watches the server's event loop for stall-profile.ts, and profiles the server's thread while its loop is
// held. It reads the count the server's thread keeps; a count that stands still is a held loop.
import { readFileSync, writeSync } from "node:fs";
import { Session } from "node:inspector/promises";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";
import { heldLine, STALL_UNANSWERED_MS, stallProfileFields, type StallProfileWatch } from "./stall-profile.js";

const LOOK_MS = 100;
/** How often V8 samples the thread (µs): a hold of a second is 200 samples. */
const SAMPLE_US = 5_000;

const watch = workerData as StallProfileWatch;
const { beat, afterMs, forMs, everyMs, heldFd } = watch;

/** The line of a hold still under way written to `heldFd` at once, whole, then handed to the held thread for its log
 *  exporter, which it reaches once its loop comes back: true when it was written. A stream with no room (EAGAIN: its
 *  reader is behind) is tried again until it has some, for as long as the hold goes on: the line is wanted most then. */
async function said(own: Record<string, string | number>, heldMs: number, stillHeld: () => boolean): Promise<boolean> {
  if (heldFd === undefined) return false;
  const line = heldLine(watch, own, heldMs);
  let left = Buffer.from(`${line}\n`);
  for (let begun = false, full = false; left.length; ) {
    try {
      const wrote = writeSync(heldFd, left);
      if (wrote > 0) begun = true;
      left = left.subarray(wrote);
    } catch (error) {
      // A line it could not write never stops the watch.
      if ((error as NodeJS.ErrnoException).code !== "EAGAIN") return false;
      // The loop is back before any of it was written: the thread says the hold itself. One begun is written to its end.
      if (!begun && !stillHeld()) return false;
      // The stream may have stopped in the middle of the held thread's own line: this one then starts on a line of its own.
      if (!begun && !full) (full = true), (left = Buffer.from(`\n${line}\n`));
      await sleep(LOOK_MS);
    }
  }
  parentPort!.postMessage({ written: line });
  return true;
}

/** Where the kernel has the held thread (Linux alone; `unknown` where it can't be read): its state (S asleep, D in a disk
 *  wait, R running), the kernel function it waits in and the number of the system call it is in, as this machine's CPU
 *  numbers them. For a hold V8 can't see into: a thread asleep on a lock reads otherwise than one waiting on a disk, a
 *  socket or a child. The call's arguments, addresses, are left out. */
function kernelWait(): Record<string, string> {
  if (process.platform !== "linux") return {};
  // The process's first thread, the one watched, has the process's own id.
  const read = (name: string, found: RegExp): string => {
    try {
      return found.exec(readFileSync(`/proc/self/task/${process.pid}/${name}`, "utf8").trim())?.[1] ?? "unknown";
    } catch {
      return "unknown";
    }
  };
  // The state follows the thread's name, which is in brackets and may hold any character.
  return { thread_state: read("stat", /^.*\) (\w) /s), thread_wait: read("wchan", /^([A-Za-z_][\w.]*)$/), thread_syscall: read("syscall", /^(\d+)(?: |$)/) };
}

/** The server's thread profiled for `forMs`. V8 answers each of these on that thread, between two steps of its JavaScript. */
async function profiled() {
  const session = new Session();
  session.connectToMainThread();
  try {
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: SAMPLE_US });
    await session.post("Profiler.start");
    await sleep(forMs);
    return (await session.post("Profiler.stop")).profile;
  } finally {
    session.disconnect();
  }
}

// A session's answer still to come does not keep this thread going, and without this timer it would end at the first one.
setInterval(() => undefined, 60_000);
let count = Atomics.load(beat, 0);
let turned = performance.now();
let looked = turned;
for (;;) {
  await sleep(LOOK_MS);
  const now = performance.now();
  const at = Atomics.load(beat, 0);
  // A look that came late itself: the whole machine stood still (asleep, or out of CPU), not the loop alone.
  if (at !== count || now - looked > afterMs) (count = at), (turned = now);
  looked = now;
  if (now - turned < afterMs) continue;
  // The line's fields are made here, so the thread that was held is handed a few words and not the profile.
  const held = count;
  const stillHeld = () => Atomics.load(beat, 0) === held;
  const profile = profiled();
  // A profile the held thread has not answered well past its end: it holds the thread in a native call, out of V8's
  // reach. Said while the hold is under way, as the hold may end only with the process.
  const late = await Promise.race([profile.then(() => false, () => false), sleep(forMs + STALL_UNANSWERED_MS).then(() => true)]);
  let written = late && stillHeld() && (await said({ started_after_ms: Math.round(now - turned), profile: "unanswered", ...kernelWait() }, performance.now() - turned, stillHeld));
  const own = stallProfileFields(await profile, now - turned);
  if (own && !written && stillHeld()) written = await said(own, performance.now() - turned, stillHeld);
  // A hold already said here is written once: the thread, its loop back, is handed only that line, for its exporter.
  if (own && !written) parentPort!.postMessage(own);
  await sleep(Math.max(0, everyMs - (performance.now() - now)));
  (count = Atomics.load(beat, 0)), (turned = looked = performance.now());
}
