// What code held a process's event loop: a `server_stall_profile` line (a runner's: `runner_stall_profile`, with its name) with the busiest functions of a CPU profile taken
// while the loop was held. A stall's own line (server.ts, server_loop_stall) names the requests and builds under way, and
// on a busy server most of those only waited behind the one that held the loop.
//
// The loop cannot profile itself while it is held, so a worker thread watches it (stall-profile-worker.ts): this thread
// counts up a shared number, and once the count stands still for STALL_PROFILE_AFTER_MS the worker starts V8's CPU
// profiler on this thread, through an inspector session inside the process. No port is opened. The profiler goes on for
// STALL_PROFILE_FOR_MS and then at most one more is taken each STALL_PROFILE_EVERY_MS, so a server whose loop turns
// never runs it. V8 starts the profiler between two steps of JavaScript: one long native call (a JSON.parse of a huge text)
// is over before it starts, and only a second one within the profile's time is seen. A function whose one call has looped
// since before the profiler started may read as its caller, since V8 does not name code it compiled mid-loop.
//
// A profile holds function names, files and line numbers, never a value. AGENTRUN_STALL_PROFILE=0 turns it off.
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { logLine } from "./print.js";
import { serveFile } from "./serve-file.js";

/** The variable that turns the profile off ("0"). */
export const STALL_PROFILE_ENV = "AGENTRUN_STALL_PROFILE";
/** How long the loop is held before it is profiled (ms): past a busy server's ordinary holds, and soon enough that a hold
 *  of 2 s (liveness.ts DEFAULT_LIVE_STALL_MS) is mostly seen. */
export const STALL_PROFILE_AFTER_MS = 500;
/** How long a profile goes on (ms): stalls come in runs, and the ones after the first are seen whole. */
export const STALL_PROFILE_FOR_MS = 10_000;
/** The least time from one profile's start to the next one's (ms). */
export const STALL_PROFILE_EVERY_MS = 10 * 60_000;
/** How often this thread counts up (ms). */
const BEAT_MS = 100;
/** How many functions a line names, and how many callers of each. */
const NAMED = 3;
const CALLERS = 4;
/** How many open steps a runner's line names. */
const STEPS_NAMED = 5;
const MIB = 1024 * 1024;

/** A step open on this thread (a computer's folder sync): its run, its name, and the bytes it has taken so far. */
export interface OpenStep {
  readonly run: string;
  readonly step: string;
  bytes: number;
}
/** The steps open now, oldest first, for a runner's line: what was under way when its loop was held. */
const openSteps = new Set<OpenStep>();

/** Opens `step` of run `run` until its close(). */
export function openStep(run: string, step: string): OpenStep & { close(): void } {
  const open = { run, step, bytes: 0, close: () => void openSteps.delete(open) };
  openSteps.add(open);
  return open;
}

/** This thread at one moment, for a runner's line: its open steps (the oldest STEPS_NAMED, each `run:step:bytes`), how
 *  many are open, and its memory (resident, the JavaScript heap's used, and outside the heap: buffers). */
export function heldSnapshot(): Record<string, string | number> {
  const steps: string[] = [];
  for (const { run, step, bytes } of openSteps) if (steps.push(`${run}:${step}:${bytes}`) >= STEPS_NAMED) break;
  const { rss, heapUsed, external } = process.memoryUsage();
  return { steps: steps.join(",") || "none", open: openSteps.size, rss_mib: Math.round(rss / MIB), heap_mib: Math.round(heapUsed / MIB), external_mib: Math.round(external / MIB) };
}

/** A CPU profile, as far as a line reads it (V8's Profiler.Profile). */
export interface StallProfile {
  readonly nodes: readonly { readonly id: number; readonly callFrame: { readonly functionName: string; readonly url: string; readonly lineNumber: number }; readonly children?: readonly number[] }[];
  readonly samples?: readonly number[];
}

/** The worker's settings. */
export interface StallProfileWatch {
  readonly beat: Int32Array;
  readonly afterMs: number;
  readonly forMs: number;
  readonly everyMs: number;
}

/** The event a server's profile line has. */
export const SERVER_STALL_PROFILE = "server_stall_profile";

/** V8's own names for time in no function. */
const NO_WORK = new Set(["(root)", "(idle)", "(program)"]);

/** The functions a profile's busy samples were in, busiest first: each with its share of them (a whole percent), its file
 *  and line, and the functions that called it, nearest first. `busy`: how many samples were not idle. */
export function busiest(profile: StallProfile): { busy: number; top: { percent: number; path: string }[] } {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
  const parents = new Map(profile.nodes.flatMap((node) => (node.children ?? []).map((child) => [child, node.id] as const)));
  const place = ({ callFrame: at }: StallProfile["nodes"][number]) => {
    const file = at.url.split("/").at(-1);
    return `${at.functionName || "(anonymous)"}${file ? ` ${file}:${at.lineNumber + 1}` : ""}`;
  };
  const counts = new Map<string, number>();
  let busy = 0;
  for (const sample of profile.samples ?? []) {
    const node = nodes.get(sample);
    if (!node || NO_WORK.has(node.callFrame.functionName)) continue;
    busy++;
    const path = [place(node)];
    for (let id = parents.get(sample); id !== undefined && path.length <= CALLERS; id = parents.get(id)) {
      const caller = nodes.get(id)!;
      // A function that calls itself is named once, and node's own frames say nothing of the server's work.
      if (NO_WORK.has(caller.callFrame.functionName) || caller.callFrame.url.startsWith("node:") || path.at(-1) === place(caller)) continue;
      path.push(place(caller));
    }
    const key = path.join(" < ");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, NAMED);
  return { busy, top: top.map(([path, count]) => ({ percent: Math.round((count * 100) / busy), path })) };
}

/** The fields of a profile that started once the loop was held `heldMs`; undefined for one that saw no work. */
export function stallProfileFields(profile: StallProfile, heldMs: number): Record<string, string | number> | undefined {
  const { busy, top } = busiest(profile);
  if (!busy) return undefined;
  return { started_after_ms: Math.round(heldMs), samples: busy, ...Object.fromEntries(top.map(({ percent, path }, at) => [`top${at + 1}`, `${percent}% ${path}`])) };
}

/** The line of a profile that started once the loop was held `heldMs`; undefined for one that saw no work. */
export function stallProfileLine(profile: StallProfile, heldMs: number, event = SERVER_STALL_PROFILE, fields: Readonly<Record<string, string>> = {}): string | undefined {
  const own = stallProfileFields(profile, heldMs);
  return own && logLine(event, { ...fields, ...own, level: "warn" });
}

/** `fields` with each name after `prefix_`. */
const prefixed = (prefix: string, fields: Record<string, string | number>) => Object.fromEntries(Object.entries(fields).map(([name, value]) => [`${prefix}_${name}`, value]));

/** Watches this thread's event loop from a worker, and says a line through `write` for each profile, until stop(). Neither
 *  the worker nor the timer holds the process up. A worker that fails or can't start ends the watch alone, and says so in
 *  one `<event>_off` line. `event` and `fields` name the line (a runner's: `runner_stall_profile`, `runner`). `snapshot`
 *  (a runner's: heldSnapshot) is taken on this thread at each beat, and a line carries the hold's length and two of them:
 *  the last one before the hold (`before_`) and the first after it (`after_`), of the latest hold before the line. A
 *  snapshot can't be taken while the loop is held, nor by the worker, which sees none of this thread's state. `workerUrl`
 *  is a test's to set. */
export function startStallProfile({ write, afterMs = STALL_PROFILE_AFTER_MS, forMs = STALL_PROFILE_FOR_MS, everyMs = STALL_PROFILE_EVERY_MS, workerUrl = serveFile("dist/stall-profile-worker.js"), event = SERVER_STALL_PROFILE, fields = {}, snapshot }: { write: (line: string) => void; afterMs?: number; forMs?: number; everyMs?: number; workerUrl?: URL; event?: string; fields?: Readonly<Record<string, string>>; snapshot?: () => Record<string, string | number> }): { stop: () => Promise<void> } {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  let last = performance.now();
  let before = snapshot?.();
  let held: Record<string, string | number> | undefined;
  /** A beat, or a line come in before the beat after a hold: a gap of `afterMs` since the last is a hold. */
  const look = () => {
    if (!snapshot) return;
    const now = performance.now();
    const after = snapshot();
    if (now - last >= afterMs) held = { held_ms: Math.round(now - last), ...prefixed("before", before!), ...prefixed("after", after) };
    (before = after), (last = now);
  };
  const timer = setInterval(() => {
    Atomics.add(beat, 0, 1);
    look();
  }, BEAT_MS);
  timer.unref();
  /** The watch over, its reason named by its code or its name, never its message. */
  const off = (error: unknown) => {
    clearInterval(timer);
    const { code, name } = error as { code?: unknown; name?: unknown };
    said(logLine(`${event}_off`, { ...fields, why: String(code ?? name ?? "unknown"), level: "warn" }));
  };
  const said = (line: string) => {
    try {
      write(line);
    } catch {
      // A line it could not write never stops the server.
    }
  };
  let worker: Worker | undefined;
  try {
    // No process flags and none of its environment: it needs neither, and the environment holds keys.
    worker = new Worker(workerUrl, { execArgv: [], env: {}, workerData: { beat, afterMs, forMs, everyMs } satisfies StallProfileWatch, resourceLimits: { maxOldGenerationSizeMb: 64 } });
    worker.on("message", (own: Record<string, string | number>) => {
      look();
      said(logLine(event, { ...fields, ...own, ...held, level: "warn" }));
      held = undefined;
    });
    worker.on("error", off);
    worker.unref();
  } catch (error) {
    // No thread to start: the server goes on without its profile.
    off(error);
  }
  return {
    stop: async () => {
      clearInterval(timer);
      await worker?.terminate();
    },
  };
}
